import { relative } from "node:path";
import { lineNumber, type LogDocument } from "../../collectors/build-logs.js";
import { finding, sentence, type Rule, type RuleContext } from "../../engine/rule.js";
import type { ParsedLog } from "../../parsers/index.js";
import { findIndex, flatten, logEvidence } from "../../parsers/types.js";
import type { DraftFinding, Evidence } from "../../reports/schema.js";
import { readProjectFile } from "../../collectors/project-files.js";
import { findPackageDir } from "../../detection/project-type.js";
import {
  AGP_BUILT_IN_KOTLIN,
  AGP_DEPENDENCY_CONSTRAINTS,
  AGP_JDK_REQUIREMENT,
  GRADLE_MIN_FOR_JAVA,
  PERMGEN_REMOVED,
  RN_GRADLE_PROJECT_NAMES,
  AGP_PROGUARD_ANDROID_TXT,
  compareVersions,
  embeddedKotlinFor,
  GRADLE_EMBEDDED_KOTLIN,
  newestGradleEmbeddingAtMost,
  GRADLE_NULL_PROPERTY_NAME,
  javaFromClassFileMajor,
  NINJA_LONG_PATHS,
  packageCandidatesForGradleProject,
} from "./compat.js";

const VERIFIED = "2026-10-14";

function versionEvidence(ctx: RuleContext, keys: string[]): Evidence[] {
  const versions = ctx.project?.versions ?? {};
  return keys
    .filter((k) => versions[k])
    .map((k) => ({ source: "project" as const, detail: `${k}: ${versions[k]}` }));
}

/** Gradle version printed in the log ("Welcome to Gradle 8.13!" / "Gradle 8.13"). */
function gradleVersionFromLog(doc: LogDocument): string | undefined {
  for (const line of doc.lines) {
    const match = /^(?:Welcome to Gradle|Gradle)\s+(\d+\.\d+(?:\.\d+)?)(?:!|\s*$)/.exec(
      line.trim(),
    );
    if (match) return match[1];
  }
  return undefined;
}

/** The installed npm package behind an autolinked Gradle project (`:scope_name` → `@scope/name`). */
function packageForGradleProject(
  ctx: RuleContext,
  gradleProject: string,
): { name: string; dir: string } | undefined {
  if (!ctx.project) return undefined;
  for (const name of packageCandidatesForGradleProject(gradleProject)) {
    const dir = findPackageDir(ctx.project.root, name);
    if (dir) return { name, dir };
  }
  return undefined;
}

function eachLine(
  log: ParsedLog,
  pattern: RegExp,
  limit = 1,
): { index: number; match: RegExpExecArray }[] {
  const found: { index: number; match: RegExpExecArray }[] = [];
  for (let i = 0; i < log.doc.lines.length && found.length < limit; i++) {
    const match = pattern.exec(log.doc.lines[i]!);
    if (match) found.push({ index: i, match });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------

export const dependencyResolution: Rule = {
  meta: {
    id: "android.dependency-resolution",
    title: "Gradle could not resolve Android dependencies",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A Gradle 'What went wrong' section containing 'Could not resolve all … for configuration' or 'Could not find/resolve <group:artifact:version>'. A coordinate with an empty version ('group:artifact:.') is reported as a dependency declared without a version.",
    evidence:
      "The failure section, the unresolved coordinates, 'Required by' lines (with the npm package behind an autolinked Gradle project), and android.dependency.useConstraints when a version is missing.",
    versionScope:
      "All Gradle versions; versionless dependencies on Android Gradle Plugin 9+ (useConstraints default changed)",
    references: [
      "https://docs.gradle.org/current/userguide/dependency_resolution.html",
      "https://github.com/facebook/react-native/issues/35210",
      ...AGP_DEPENDENCY_CONSTRAINTS.sources,
    ],
    lastVerified: AGP_DEPENDENCY_CONSTRAINTS.lastVerified,
    fixtures: [
      "logs/android-dependency-resolution.log",
      "logs/android-dynamic-react-native.log",
      "logs/real-agp92-versionless-dependency.log",
      "logs/android-gradle-http-403.log",
    ],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const failure of log.gradle.failures) {
        const text = failure.details.join("\n");
        if (
          !/Could not resolve all (?:files|dependencies|artifacts|task dependencies) for configuration|Could not (?:find|resolve) [\w.-]+:[\w.-]+/.test(
            text,
          )
        ) {
          continue;
        }
        const configuration = /for configuration '([^']+)'/.exec(text)?.[1];
        const coordinates = new Set<string>();
        for (const line of failure.details) {
          const m = /Could not (?:find|resolve) ([\w.-]+:[\w.-]+(?::[^\s']+)?)/.exec(line);
          if (m) coordinates.add(m[1]!.replace(/\.$/, ""));
        }
        const requiredBy: string[] = [];
        for (let i = 0; i < failure.details.length; i++) {
          if (/^\s*Required by:\s*$/.test(failure.details[i]!)) {
            const next = failure.details[i + 1]?.trim();
            if (next) requiredBy.push(next);
          }
        }
        const network =
          /Could not (?:GET|HEAD) '|Connection (?:timed out|refused|reset)|Received status code (?:4|5)\d\d|Remote host terminated|No cached version .* available for offline mode|PKIX path building failed|Unknown host/i.test(
            text,
          );
        const coords = [...coordinates];
        const dynamic = coords.filter((c) => /:(?:\+|latest\.\w+|[^:]*\+)$/.test(c));
        const rnDynamic = dynamic.some((c) => c.startsWith("com.facebook.react:react-native:"));
        // "Could not find org.greenrobot:eventbus:." — declared without a version.
        const versionless = coords.filter((c) => c.endsWith(":")).map((c) => c.slice(0, -1));
        const onlyVersionless = versionless.length === coords.length && coords.length > 0;
        const agp = ctx.project?.versions["android gradle plugin"];
        const agp9 = agp
          ? Number.parseInt(agp, 10) >= AGP_DEPENDENCY_CONSTRAINTS.changedInAgpMajor
          : undefined;
        const requestingPackages = [
          ...new Set(
            requiredBy
              .map((r) => /project '?:?([^'\s>]+)'?\s*$/.exec(r)?.[1])
              .filter((p): p is string => p !== undefined && p !== "app")
              .map((p) => packageForGradleProject(ctx, `:${p}`)?.name ?? `:${p}`),
          ),
        ];

        // "Could not GET 'https://host/…'. Received status code 403 from server: Forbidden"
        const statuses = new Map<string, string>();
        for (const m of text.matchAll(
          /Could not (?:GET|HEAD) '(https?:\/\/[^/']+)[^']*'\.\s*Received status code (\d{3}) from server/g,
        ))
          statuses.set(`${m[2]} from ${m[1]!.replace(/^https?:\/\//, "")}`, m[2]!);
        const statusMeaning = (code: string) =>
          code === "401" || code === "403"
            ? "the server refused the request: credentials are missing or wrong, a proxy or firewall blocks it, or the repository blocks this client"
            : code === "404"
              ? "the artifact isn't published at that URL, so this version doesn't exist in that repository"
              : code === "429"
                ? "the repository is rate-limiting this machine"
                : code.startsWith("5")
                  ? "the repository had a server error or outage, which usually passes"
                  : "the repository rejected the request";

        const hypotheses: string[] = [];
        for (const [where, code] of statuses)
          hypotheses.push(`The repository answered HTTP ${where}: ${statusMeaning(code)}.`);
        if (versionless.length) {
          hypotheses.push(
            `${versionless.join(", ")} ${versionless.length === 1 ? "is" : "are"} declared without a version (Gradle prints an empty version after the last ':'). Gradle has to get the version from somewhere else: a BOM (platform(...)), a dependency constraint, or another dependency that requests the same module. None of them reached this configuration.`,
          );
          if (agp9 !== false) {
            hypotheses.push(
              `${agp9 ? `This project uses Android Gradle Plugin ${agp}. ` : ""}Android Gradle Plugin ${AGP_DEPENDENCY_CONSTRAINTS.changedInAgpMajor} changed ${AGP_DEPENDENCY_CONSTRAINTS.property} to false, so a version that only another dependency's runtime scope provides no longer reaches the compile classpath. Builds that worked on AGP 8 fail this way${agp9 ? "" : " (the AGP version isn't visible here, so this applies only if the build uses AGP 9 or later)"}.`,
            );
          }
        }
        if (network && !statuses.size) {
          hypotheses.push(
            "The log shows network or repository errors while downloading, so connectivity, a proxy, or an unavailable repository may be responsible.",
          );
        }
        if (dynamic.length) {
          hypotheses.push(
            `Dynamic version selectors (${dynamic.join(", ")}) resolve to whatever the repositories offer at build time, so a new or removed release can break a previously working build.`,
          );
        }
        if (rnDynamic) {
          hypotheses.push(
            "A dynamic 'com.facebook.react:react-native:+' dependency matches the November 2022 incident where old React Native versions resolved the wrong artifact after React Native started publishing to Maven Central (facebook/react-native#35210).",
          );
        }
        // An HTTP refusal or outage (not a 404) means the version wasn't looked at.
        const refusedOnly = statuses.size > 0 && ![...statuses.values()].includes("404");
        if (!onlyVersionless && !refusedOnly) {
          hypotheses.push(
            `${hypotheses.length ? "Otherwise, the" : "The"} requested version may not exist in any configured repository, or the repository that hosts it may not be declared in android/build.gradle or settings.gradle.`,
          );
        }

        const evidence: Evidence[] = [logEvidence(log.doc, failure)];
        for (const where of statuses.keys())
          evidence.push({ source: "log", file: log.doc.path, detail: `HTTP ${where}` });
        for (const c of coords.slice(0, 10))
          evidence.push({ source: "log", file: log.doc.path, detail: `Unresolved: ${c}` });
        for (const r of requiredBy.slice(0, 5))
          evidence.push({ source: "log", file: log.doc.path, detail: `Required by: ${r}` });
        evidence.push(
          ...versionEvidence(ctx, ["react-native", "android gradle plugin", "gradle (wrapper)"]),
        );
        const props =
          versionless.length && ctx.project?.hasAndroid
            ? readProjectFile(ctx.project.root, "android/gradle.properties")
            : undefined;
        const constraintsProp = props?.ok
          ? gradleProperty(props.text, AGP_DEPENDENCY_CONSTRAINTS.property)
          : undefined;
        if (constraintsProp) {
          evidence.push({
            source: "project",
            file: "android/gradle.properties",
            line: constraintsProp.line,
            detail: `${AGP_DEPENDENCY_CONSTRAINTS.property}=${constraintsProp.value}`,
          });
        }
        const where = requestingPackages.length
          ? requestingPackages.join(", ")
          : "the project named under 'Required by'";

        out.push(
          finding(this.meta, {
            title: onlyVersionless
              ? `Gradle could not resolve ${versionless.length === 1 ? versionless[0] : `${versionless.length} dependencies`}: no version is declared`
              : coords.length
                ? `Gradle could not resolve ${coords.length === 1 ? coords[0] : `${coords.length} dependencies`}`
                : this.meta.title,
            severity: "error",
            confidence: "high",
            explanation: onlyVersionless
              ? `Gradle failed to resolve dependencies${configuration ? ` for configuration '${configuration}'` : ""} because they have no version:\n- ${hypotheses.join("\n- ")}`
              : `Gradle failed to resolve dependencies${configuration ? ` for configuration '${configuration}'` : ""}. The log confirms the failure, but not why resolution failed. Possible explanations, in the order the evidence supports them:\n- ${hypotheses.join("\n- ")}`,
            evidence,
            nextSteps: [
              ...[...statuses].map(([where, code]) =>
                code === "401" || code === "403"
                  ? `Open the failing URL with \`curl -I\` from the same machine and network. If it also returns ${code} there, check the proxy (systemProp.https.proxyHost in gradle.properties), any repository credentials, and whether a firewall or corporate mirror blocks ${where.replace(/^\d+ from /, "")}; if it works elsewhere, the block is specific to this network or CI runner.`
                  : code === "404"
                    ? `Check that the version exists in ${where.replace(/^\d+ from /, "")} (open the folder URL in a browser), and that the repository that publishes it is declared in android/build.gradle or settings.gradle.`
                    : `Retry later; HTTP ${code} from ${where.replace(/^\d+ from /, "")} is a repository-side problem. Gradle's --offline flag only helps if the artifacts are already cached.`,
              ),
              ...(network && !statuses.size
                ? [
                    "Check network access, proxy settings, and whether the repository URLs listed in the log respond.",
                  ]
                : []),
              ...(rnDynamic
                ? [
                    "Upgrade to a React Native patch release that contains the fix for facebook/react-native#35210, or pin the react-native dependency to your installed version.",
                  ]
                : []),
              ...(versionless.length
                ? [
                    `Declare a version for ${versionless.join(", ")} where it's requested: in the build.gradle of ${where}. For a library in node_modules, upgrade it to a release that declares the version, or patch its android/build.gradle with patch-package.`,
                    ...(agp9 !== false && constraintsProp?.value !== "true"
                      ? [
                          `If the build uses AGP ${AGP_DEPENDENCY_CONSTRAINTS.changedInAgpMajor} or later and the version used to come from another dependency (not from a BOM), a workaround until the library is fixed: add \`${AGP_DEPENDENCY_CONSTRAINTS.property}=true\` to android/gradle.properties, which restores the AGP 8.13 behavior.${ctx.project?.kind === "expo" ? " In an Expo project android/ is generated, so set it with a config plugin (withGradleProperties) rather than by hand." : ""}`,
                        ]
                      : []),
                  ]
                : []),
              ...(onlyVersionless || refusedOnly
                ? []
                : [
                    "For each unresolved coordinate, confirm that the version exists in one of the repositories listed under 'Searched in the following locations'.",
                  ]),
              "Run `cd android && ./gradlew " +
                (configuration?.includes(":")
                  ? configuration.slice(0, configuration.lastIndexOf(":")) || ":app"
                  : ":app") +
                ":dependencies --configuration " +
                (configuration?.split(":").pop() ?? "releaseRuntimeClasspath") +
                "` to see which dependency requests the missing artifact.",
              ...(dynamic.length ? ["Replace dynamic versions ('+') with exact versions."] : []),
            ],
            verification: "Re-run the same Gradle task; it should get past dependency resolution.",
          }),
        );
      }
    }
    return out;
  },
};

export const agpRequiresNewerJdk: Rule = {
  meta: {
    id: "android.agp-requires-newer-jdk",
    title: "Android Gradle Plugin requires a newer JDK",
    platforms: ["android"],
    scope: "log",
    trigger:
      "Log line 'Android Gradle plugin requires Java N to run. You are currently using Java M.'",
    evidence: "The error line with required and current Java versions.",
    versionScope: "Android Gradle Plugin 7.0+",
    references: [
      AGP_JDK_REQUIREMENT.source,
      "https://reactnative.dev/docs/set-up-your-environment",
    ],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-agp-jdk.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index, match } of eachLine(
        log,
        /Android Gradle plugin requires Java (\d+) to run\. You are currently using Java (\d+)/,
      )) {
        const [, required, current] = match;
        out.push(
          finding(this.meta, {
            title: `Gradle is running on Java ${current}, but the Android Gradle Plugin requires Java ${required}`,
            severity: "error",
            confidence: "high",
            explanation: `The Android Gradle Plugin stopped the build because the JVM running Gradle is Java ${current}. This build requires Java ${required}. Gradle uses the JDK from org.gradle.java.home, then JAVA_HOME, then the java on PATH. Android Studio uses its own Gradle JDK setting.`,
            evidence: [logEvidence(log.doc, { start: index, end: index + 2 })],
            nextSteps: [
              `Install JDK ${required}. For example, the React Native docs recommend Azul Zulu ${required}.`,
              `Point JAVA_HOME at the JDK ${required} installation, or set org.gradle.java.home in android/gradle.properties.`,
              "If the build runs inside Android Studio, set Settings > Build, Execution, Deployment > Build Tools > Gradle > Gradle JDK.",
              "Stop old daemons with `cd android && ./gradlew --stop`.",
            ],
            verification:
              "`cd android && ./gradlew --version` should report the expected JVM version.",
          }),
        );
      }
    }
    return out;
  },
};

export const unsupportedClassFileVersion: Rule = {
  meta: {
    id: "android.unsupported-class-file-version",
    title: "Gradle is running on a JDK newer than it supports",
    platforms: ["android"],
    scope: "log",
    trigger: "Log line 'Unsupported class file major version N'.",
    evidence:
      "The error line, the derived Java version, and the Gradle version from the log or wrapper.",
    versionScope: "Gradle/Java compatibility table, checked 2026-10-14 (Java 17–27)",
    references: [GRADLE_MIN_FOR_JAVA.source],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-class-file-version.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index, match } of eachLine(log, /Unsupported class file major version (\d+)/)) {
        const java = javaFromClassFileMajor(Number(match[1]));
        const gradle = gradleVersionFromLog(log.doc) ?? ctx.project?.versions["gradle (wrapper)"];
        const minGradle = GRADLE_MIN_FOR_JAVA.table[java];
        const confirmed = gradle && minGradle && compareVersions(gradle, minGradle) < 0;
        const evidence: Evidence[] = [
          logEvidence(
            log.doc,
            { start: index, end: index + 2 },
            `Class file major ${match[1]} = Java ${java}`,
          ),
        ];
        if (gradle)
          evidence.push({
            source: gradleVersionFromLog(log.doc) ? "log" : "project",
            detail: `Gradle ${gradle}`,
          });
        out.push(
          finding(this.meta, {
            title: `Build tooling cannot read Java ${java} class files`,
            severity: "error",
            confidence: confirmed ? "high" : "medium",
            explanation:
              `Something in the build (usually Gradle itself, or a Groovy/Kotlin compiler it runs) was given Java ${java} bytecode and does not support it.` +
              (minGradle
                ? ` Gradle needs version ${minGradle} or later to run on Java ${java} (${GRADLE_MIN_FOR_JAVA.source}).`
                : ` Java ${java} is outside the compatibility table this tool knows about.`) +
              (confirmed
                ? ` This build uses Gradle ${gradle}, which is older than that.`
                : gradle
                  ? ` This build uses Gradle ${gradle}, so the incompatible component may be a plugin rather than Gradle itself.`
                  : " The Gradle version is not visible in the log, so this cannot be confirmed."),
            evidence,
            nextSteps: [
              "Run the build with the JDK version your React Native version documents. Recent versions use JDK 17.",
              minGradle
                ? `If you need Java ${java}, upgrade the Gradle wrapper to ${minGradle} or later and check that your Android Gradle Plugin version supports it.`
                : "Check the Gradle compatibility matrix for your Java version.",
              "Check which JDK Gradle uses with `cd android && ./gradlew --version`.",
            ],
            verification:
              "`./gradlew --version` shows a supported Gradle/JVM pair and the task completes.",
          }),
        );
      }
    }
    return out;
  },
};

export const gradleVersionTooLow: Rule = {
  meta: {
    id: "android.gradle-version-too-low",
    title: "Gradle wrapper is older than the Android Gradle Plugin requires",
    platforms: ["android"],
    scope: "log",
    trigger: "Log line 'Minimum supported Gradle version is X. Current version is Y.'",
    evidence: "The error line with both versions.",
    versionScope: "Android Gradle Plugin 4.0+",
    references: [
      "https://developer.android.com/build/releases/gradle-plugin",
      "https://react-native-community.github.io/upgrade-helper/",
    ],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-gradle-too-low.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index, match } of eachLine(
        log,
        // Versions are captured without the sentence's final period ("Current version is 8.5. If …").
        /Minimum supported Gradle version is (\d+(?:\.\d+)*)\.?\s*Current version is (\d+(?:\.\d+)*)/,
      )) {
        out.push(
          finding(this.meta, {
            title: `Gradle ${match[2]} is below the required minimum ${match[1]}`,
            severity: "error",
            confidence: "high",
            explanation: `The Android Gradle Plugin used by this build requires Gradle ${match[1]} or later, but the build ran Gradle ${match[2]}.`,
            evidence: [
              logEvidence(log.doc, { start: index, end: index + 1 }),
              ...versionEvidence(ctx, ["gradle (wrapper)", "android gradle plugin"]),
            ],
            nextSteps: [
              `Update distributionUrl in android/gradle/wrapper/gradle-wrapper.properties to Gradle ${match[1]} or later.`,
              "React Native CLI projects: compare the wrapper with the template for your React Native version in the Upgrade Helper.",
              "Expo projects with generated native folders: regenerate them with `npx expo prebuild --clean` rather than editing the wrapper by hand.",
            ],
            verification:
              "`cd android && ./gradlew --version` shows the new Gradle version and the build passes configuration.",
          }),
        );
      }
    }
    return out;
  },
};

export const sdkLocationNotFound: Rule = {
  meta: {
    id: "android.sdk-location-not-found",
    title: "Android SDK location not found",
    platforms: ["android"],
    scope: "log",
    trigger: "Log line 'SDK location not found.'",
    evidence: "The error line, which names the expected local.properties path.",
    versionScope: "All Android Gradle Plugin versions",
    references: [
      "https://developer.android.com/tools/variables",
      "https://reactnative.dev/docs/set-up-your-environment",
    ],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-sdk-location.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index } of eachLine(log, /SDK location not found\./)) {
        out.push(
          finding(this.meta, {
            severity: "error",
            confidence: "high",
            explanation:
              "Gradle could not locate the Android SDK. It reads sdk.dir from android/local.properties, then the ANDROID_HOME environment variable. Neither was set for the process that ran the build.",
            evidence: [logEvidence(log.doc, { start: index, end: index + 1 })],
            nextSteps: [
              "Install the Android SDK, for example through Android Studio's SDK Manager.",
              "Set ANDROID_HOME (macOS default: ~/Library/Android/sdk) in the shell or CI environment that runs the build.",
              "Or create android/local.properties with `sdk.dir=/absolute/path/to/Android/sdk`, and don't commit it.",
            ],
            verification: "Re-run the build. It should get past the SDK location check.",
          }),
        );
      }
    }
    return out;
  },
};

export const sdkLicensesNotAccepted: Rule = {
  meta: {
    id: "android.sdk-licenses-not-accepted",
    title: "Android SDK licenses have not been accepted",
    platforms: ["android"],
    scope: "log",
    trigger:
      "Log line 'Failed to install the following Android SDK packages as some licences have not been accepted' or 'You have not accepted the license agreements of the following SDK components'.",
    evidence: "The error line and the listed SDK packages.",
    versionScope: "All Android Gradle Plugin versions",
    references: ["https://developer.android.com/tools/sdkmanager"],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-sdk-licenses.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index } of eachLine(
        log,
        /Failed to install the following Android SDK packages as some licen[cs]es have not been accepted|You have not accepted the license agreements of the following SDK components/,
      )) {
        out.push(
          finding(this.meta, {
            severity: "error",
            confidence: "high",
            explanation:
              "Gradle tried to install missing SDK components automatically. It can't, because their licenses haven't been accepted on this machine.",
            evidence: [logEvidence(log.doc, { start: index, end: index + 6 })],
            nextSteps: [
              "Run `$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager --licenses` and accept the licenses.",
              "On CI, accept licenses during setup (for example `yes | sdkmanager --licenses`) or use an image with the components preinstalled.",
            ],
            verification:
              "Re-run the build. The listed packages should install without the license error.",
          }),
        );
      }
    }
    return out;
  },
};

export const aarMetadataCheck: Rule = {
  meta: {
    id: "android.aar-metadata-check",
    title: "A dependency requires a newer compileSdk or Android Gradle Plugin",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A Gradle failure (typically :app:check*AarMetadata, or :<library>:check*AarMetadata) stating that a dependency requires compiling against API N or later, or requires Android Gradle Plugin X or higher.",
    evidence:
      "The AAR metadata failure section and each dependency/requirement pair. When the failing project is a library: its npm package and the compileSdk lines in its android/build.gradle.",
    versionScope: "Android Gradle Plugin 4.2+ (AAR metadata checks)",
    references: [
      "https://developer.android.com/build/releases/gradle-plugin",
      "https://docs.expo.dev/versions/latest/sdk/build-properties/",
      RN_GRADLE_PROJECT_NAMES.source,
    ],
    lastVerified: RN_GRADLE_PROJECT_NAMES.lastVerified,
    fixtures: ["logs/android-aar-metadata.log", "logs/real-agp92-library-aar-metadata.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const failure of log.gradle.failures) {
        const text = flatten(log.doc, failure);
        const sdk = [
          ...text.matchAll(
            /Dependency '([^']+)' requires libraries and applications that depend on it to compile against version (\d+) or later of the Android APIs\.\s*(:\S+) is currently compiled against android-(\d+)/g,
          ),
        ];
        const agp = [
          ...text.matchAll(
            /Dependency '([^']+)' requires Android Gradle plugin ([\d.]+[\w.-]*) or higher\.\s*This build currently uses Android Gradle plugin ([\d.]+[\w.-]*)/g,
          ),
        ];
        if (!sdk.length && !agp.length) continue;
        const requiredSdk = Math.max(0, ...sdk.map((m) => Number(m[2])));
        const currentSdk = sdk[0]?.[4];
        // The check runs per Gradle project; ":app" is the app, anything else is a library.
        const appSdk = sdk.filter((m) => m[3] === ":app");
        const libraries = [...new Set(sdk.filter((m) => m[3] !== ":app").map((m) => m[3]!))];
        const library = libraries[0];
        const libSdk = sdk.filter((m) => m[3] === library);
        const libRequired = Math.max(0, ...libSdk.map((m) => Number(m[2])));
        const libCurrent = libSdk[0]?.[4];
        const libPackage = library ? packageForGradleProject(ctx, library) : undefined;
        const libLabel = libPackage?.name ?? library;
        const appCompileSdk = ctx.project?.versions["compileSdk"];
        const appAlreadyNewEnough =
          appCompileSdk !== undefined && Number(appCompileSdk) >= libRequired;
        const requiredAgp = agp
          .map((m) => m[2]!)
          .sort(compareVersions)
          .pop();
        const currentAgp = agp[0]?.[3];
        const evidence: Evidence[] = [logEvidence(log.doc, failure)];
        for (const m of sdk.slice(0, 8)) {
          evidence.push({
            source: "log",
            file: log.doc.path,
            detail: `${m[1]} requires compileSdk ${m[2]} (${m[3]} uses ${m[4]})`,
          });
        }
        for (const m of agp.slice(0, 8)) {
          evidence.push({
            source: "log",
            file: log.doc.path,
            detail: `${m[1]} requires AGP ${m[2]} (build uses ${m[3]})`,
          });
        }
        evidence.push(
          ...versionEvidence(ctx, [
            "compileSdk",
            "targetSdk",
            "android gradle plugin",
            "react-native",
            "expo",
          ]),
        );
        if (libPackage && ctx.project) {
          // Show how the library picks its compileSdk (often rootProject.ext with a fallback).
          const base = relative(ctx.project.root, libPackage.dir).replace(/\\/g, "/");
          for (const file of ["android/build.gradle", "android/gradle.properties"]) {
            const read = readProjectFile(ctx.project.root, `${base}/${file}`);
            if (!read.ok) continue;
            read.text.split(/\r?\n/).forEach((line, i) => {
              if (/compileSdk/i.test(line) && evidence.length < 20) {
                evidence.push({
                  source: "project",
                  file: `${base}/${file}`,
                  line: i + 1,
                  detail: line.trim().slice(0, 200),
                });
              }
            });
          }
        }
        const parts: string[] = [];
        if (appSdk.length || (sdk.length && !library))
          parts.push(`compile against Android API ${requiredSdk} (currently ${currentSdk})`);
        if (agp.length)
          parts.push(
            `use Android Gradle Plugin ${requiredAgp} or higher (currently ${currentAgp})`,
          );
        const libraryOnly = library !== undefined && !parts.length;
        const libraryExplanation = library
          ? ` The check failed for ${library}${libPackage ? ` (the npm package ${libPackage.name})` : ""}, which is a library, not your app. A library builds against its own compileSdk, set in its android/build.gradle (here android-${libCurrent}). Many React Native libraries read it from a rootProject.ext key and fall back to a hard-coded value, so raising the app's compileSdk only helps if the library reads that key.${appAlreadyNewEnough ? ` This app already uses compileSdk ${appCompileSdk}, so changing the app's setting won't fix it.` : ""}${libraries.length > 1 ? ` Other libraries with the same problem: ${libraries.slice(1).join(", ")}.` : ""}`
          : "";
        out.push(
          finding(this.meta, {
            title: libraryOnly
              ? `Library ${libLabel} compiles against Android API ${libCurrent}, but its dependencies need ${libRequired}`
              : `Dependencies require the app to ${parts.join(" and ")}${library ? `; library ${libLabel} also compiles against API ${libCurrent}` : ""}`,
            severity: "error",
            confidence: "high",
            explanation:
              "The Android Gradle Plugin checks AAR metadata published by dependencies before building. At least one resolved dependency declares a minimum that this " +
              (libraryOnly ? "library" : "app") +
              " doesn't meet. This often happens when a dependency, or a transitive one, upgrades to a version built for a newer Android API." +
              libraryExplanation,
            evidence,
            nextSteps: [
              ...(library
                ? [
                    `Upgrade ${libLabel} to a release that builds against API ${libRequired} or later. Its changelog or open issues often mention the new React Native or Expo SDK version.`,
                    `Check how ${libPackage ? `node_modules/${libPackage.name}/android/build.gradle` : "the library's android/build.gradle"} sets compileSdk. If it reads a rootProject.ext key, define that key in the ext block of android/build.gradle${ctx.project?.kind === "expo" ? " (in an Expo project android/ is generated, so use a config plugin)" : ""}. If the value is hard-coded, patch it to ${libRequired} or later with patch-package until the library is fixed.`,
                  ]
                : []),
              ...(appSdk.length || (sdk.length && !library)
                ? [
                    `React Native CLI: raise compileSdkVersion to ${requiredSdk} in android/build.gradle (ext block). Expo: set android.compileSdkVersion to ${requiredSdk} with the expo-build-properties config plugin.`,
                    `Check that your Android Gradle Plugin version supports API ${requiredSdk}; newer API levels may require a newer AGP.`,
                  ]
                : []),
              ...(agp.length
                ? [
                    `Upgrade the Android Gradle Plugin to ${requiredAgp} or later, together with a compatible Gradle wrapper.`,
                  ]
                : []),
              ...(libraryOnly
                ? []
                : [
                    "Alternatively, pin the listed dependencies to the last version compatible with your current setup. Run `./gradlew :app:dependencies` to find which library pulls them in.",
                  ]),
            ],
            verification: `Re-run the failing task (for example \`./gradlew ${failure.task ?? ":app:checkReleaseAarMetadata"}\`).`,
          }),
        );
      }
    }
    return out;
  },
};

export const duplicateClass: Rule = {
  meta: {
    id: "android.duplicate-class",
    title: "Duplicate classes found in Android dependencies",
    platforms: ["android"],
    scope: "log",
    trigger: "Log lines 'Duplicate class X found in modules A and B'.",
    evidence: "The duplicate class lines and the module pairs.",
    versionScope: "Android Gradle Plugin 3.5+ (checkDuplicateClasses task)",
    references: [
      "https://developer.android.com/jetpack/androidx/migrate",
      "https://developer.android.com/build/dependencies",
    ],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-duplicate-class.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      const hits = eachLine(
        log,
        /Duplicate class (\S+) found in modules? (.+?) and (.+?)\s*$/,
        500,
      );
      if (!hits.length) continue;
      const pairs = new Map<string, number>();
      for (const { match } of hits) {
        const key = `${match[2]!.trim()} <-> ${match[3]!.trim()}`;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
      const supportVsAndroidx = [...pairs.keys()].some(
        (k) => /com\.android\.support:/.test(k) && /androidx\./.test(k),
      );
      out.push(
        finding(this.meta, {
          title: `${hits.length} duplicate class${hits.length === 1 ? "" : "es"} across ${pairs.size} module pair${pairs.size === 1 ? "" : "s"}`,
          severity: "error",
          confidence: "high",
          explanation:
            "Two dependencies ship the same class, so the build can't produce a single dex." +
            (supportVsAndroidx
              ? " At least one pair mixes the legacy Android Support Library with AndroidX. This usually means a dependency still uses com.android.support artifacts."
              : ""),
          evidence: [
            logEvidence(log.doc, { start: hits[0]!.index, end: hits[0]!.index + 2 }),
            ...[...pairs.entries()].slice(0, 6).map(([k, n]) => ({
              source: "log" as const,
              file: log.doc.path,
              detail: `${n}× ${k}`,
            })),
          ],
          nextSteps: [
            ...(supportVsAndroidx
              ? [
                  "Find the dependency that still uses com.android.support. Upgrade it, or make sure android.useAndroidX=true and android.enableJetifier=true are set in android/gradle.properties.",
                ]
              : []),
            "Run `cd android && ./gradlew :app:dependencies` to find which libraries bring each module in, then exclude or align one of them.",
          ],
          verification:
            "`./gradlew :app:checkReleaseDuplicateClasses` (or the debug variant) succeeds.",
        }),
      );
    }
    return out;
  },
};

export const manifestMergerFailed: Rule = {
  meta: {
    id: "android.manifest-merger-failed",
    title: "Android manifest merger failed",
    platforms: ["android"],
    scope: "log",
    trigger:
      "Log line 'Manifest merger failed', including 'uses-sdk:minSdkVersion N cannot be smaller than version M declared in library'.",
    evidence: "The merger error line and the conflicting attribute or element.",
    versionScope: "All Android Gradle Plugin versions",
    references: [
      "https://developer.android.com/build/manage-manifests",
      "https://developer.android.com/about/versions/12/behavior-changes-12#exported",
    ],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-manifest-exported.log", "logs/real-rn087-gradle-manifest-minsdk.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index, match } of eachLine(
        log,
        /Manifest merger failed\s*(?:with multiple errors)?\s*:?\s*(.*)$/,
      )) {
        const end = Math.min(log.doc.lines.length - 1, index + 6);
        const context = log.doc.lines.slice(index, end + 1).join(" ");
        const minSdk =
          /uses-sdk:minSdkVersion (\d+) cannot be smaller than version (\d+) declared in library \[([^\]]+)\]/.exec(
            context,
          );
        if (minSdk) {
          const [, appMin, libMin, library] = minSdk;
          const coordinate = library!.split(/\s+/)[0]!;
          const evidence: Evidence[] = [logEvidence(log.doc, { start: index, end })];
          const declared = ctx.project?.versions["minSdk"];
          if (declared)
            evidence.push({
              source: "project",
              file: "android/build.gradle",
              detail: `minSdk: ${declared}`,
            });
          out.push(
            finding(this.meta, {
              title: `${coordinate} needs minSdk ${libMin}, but the app's minSdk is ${appMin}`,
              severity: "error",
              confidence: "high",
              explanation: `The library ${coordinate} declares minSdkVersion ${libMin} in its manifest. The app declares ${appMin}, so it would install on devices the library doesn't support, and the manifest merger stops the build.`,
              evidence,
              nextSteps: [
                ctx.project?.kind === "expo"
                  ? `Raise the minimum SDK to ${libMin} with expo-build-properties (\`android.minSdkVersion\` in app config), then rebuild.`
                  : `Raise minSdkVersion to ${libMin} in android/build.gradle (the \`minSdkVersion\` value in \`buildscript.ext\`). This drops support for Android versions below API ${libMin}.`,
                `Or use a version of ${coordinate.split(":").slice(0, 2).join(":")} (or of the package that pulls it in) that supports minSdk ${appMin}. \`cd android && ./gradlew :app:dependencies\` shows which package requires it.`,
                "Only use tools:overrideLibrary if every call into the library is guarded by a runtime API-level check. Otherwise the app crashes on older devices.",
              ],
              verification:
                "`./gradlew :app:processDebugMainManifest` (or the release variant) succeeds.",
            }),
          );
          continue;
        }
        const exported = /android:exported/.test(context);
        const conflict =
          /Attribute ([\w@:.-]+) value=\(([^)]*)\) from .+? is also present at (.+?) value=\(([^)]*)\)/.exec(
            context,
          );
        out.push(
          finding(this.meta, {
            title: exported
              ? "Manifest merger failed: a component is missing android:exported"
              : conflict
                ? `Manifest merger failed: conflicting ${conflict[1]}`
                : this.meta.title,
            severity: "error",
            confidence: exported || conflict ? "high" : "medium",
            explanation: exported
              ? "Apps targeting Android 12 (API 31) or higher must set android:exported explicitly on every activity, service, or receiver that has an intent filter. A manifest in the app or a library doesn't."
              : conflict
                ? `Two manifests set ${conflict[1]} to different values ('${conflict[2]}' and '${conflict[4]}'), and nothing tells the merger which one wins.`
                : `The Android manifest merger reported: ${match[1] || "see excerpt"}.`,
            evidence: [logEvidence(log.doc, { start: index, end })],
            nextSteps: exported
              ? [
                  "Find the component without android:exported in the merged manifest (app/build/intermediates/merged_manifests) or the merger report.",
                  'If it comes from a library, upgrade that library. If it\'s in your manifest, add android:exported="true" or "false".',
                ]
              : [
                  "Open the merger report (app/build/outputs/logs/manifest-merger-*-report.txt) to see where each value comes from.",
                  "Resolve the conflict with tools:replace or tools:remove in android/app/src/main/AndroidManifest.xml, or align the library versions.",
                ],
            verification:
              "`./gradlew :app:processReleaseMainManifest` (or the debug variant) succeeds.",
          }),
        );
      }
    }
    return out;
  },
};

export const nativeMinSdkBelowLibrary: Rule = {
  meta: {
    id: "android.native-min-sdk-below-library",
    title: "minSdkVersion is lower than a native (prefab) library was built for",
    platforms: ["android"],
    scope: "log",
    trigger:
      "Log line '[CXX1214] ... User has minSdkVersion N but library was built for M [//package/module]', printed when a CMake configure task links a prefab native library built for a higher API level.",
    evidence: "The CXX1214 line, the two API levels, the library, and the declared minSdk.",
    versionScope:
      "Android Gradle Plugin with prefab native dependencies (React Native New Architecture, Expo modules)",
    references: [
      "https://developer.android.com/ndk/guides/sdk-versions",
      "https://developer.android.com/build/native-dependencies",
      "https://docs.expo.dev/versions/latest/sdk/build-properties/",
    ],
    lastVerified: "2026-10-19",
    fixtures: ["logs/real-rn087-gradle-cxx-minsdk.log", "logs/real-expo58-gradle-cxx-minsdk.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const { index, match } of eachLine(
        log,
        /\[CXX1214\]\s+(\S+)\s+(\S+)\s*:\s*User has minSdkVersion (\d+) but library was built for (\d+) \[([^\]]+)\]/,
      )) {
        const [, cmakeLists, variant, appMin, libMin, library] = match;
        // Prefab names libraries "//<package>/<module>", e.g. //ReactAndroid/hermestooling.
        const prefab = /^\/\/([^/]+)\/(.+)$/.exec(library!);
        const libraryName = prefab ? `${prefab[2]} from the prefab package ${prefab[1]}` : library!;
        const consumer = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(cmakeLists!)?.[1];
        const task = /configureCMake\w*\[[^\]]+\]/.exec(
          log.doc.lines.slice(Math.max(0, index - 3), index + 1).join(" "),
        )?.[0];
        const evidence: Evidence[] = [
          logEvidence(
            log.doc,
            { start: index, end: index },
            `minSdkVersion ${appMin}; library built for ${libMin}; ${variant}`,
          ),
          ...versionEvidence(ctx, ["minSdk"]),
        ];
        const expo = ctx.project?.kind === "expo";
        out.push(
          finding(this.meta, {
            title: `minSdkVersion ${appMin} is lower than ${library} was built for (${libMin})`,
            severity: "error",
            confidence: "high",
            explanation:
              `The native library ${libraryName} was built for Android API ${libMin}, but the app's minSdkVersion is ${appMin}. ` +
              `The CMake configure step${task ? ` (${task})` : ""}${consumer ? ` in ${consumer}` : ""} refuses to link it, because native code built for a newer API level isn't guaranteed to load on older Android versions. ` +
              "This is a configuration mismatch, not a compile error in your code.",
            evidence,
            nextSteps: [
              expo
                ? `Set \`android.minSdkVersion\` to at least ${libMin} in the expo-build-properties plugin options in your app config (or remove the override to use the SDK default), then run \`npx expo prebuild --clean\`.`
                : `Raise minSdkVersion to at least ${libMin} in android/build.gradle (the \`minSdkVersion\` value in \`buildscript.ext\`). This drops support for Android versions below API ${libMin}.`,
              "If the lower value was set on purpose, check the minimum Android version your React Native or Expo SDK version supports. A native library can't be made to run below the API level it was built for.",
            ],
            verification: expo
              ? "`npx expo prebuild --clean` and then `cd android && ./gradlew assembleRelease` get past the configureCMake tasks."
              : "`cd android && ./gradlew assembleRelease` gets past the configureCMake tasks.",
          }),
        );
      }
    }
    return out;
  },
};

export const jsBundleTaskFailed: Rule = {
  meta: {
    id: "android.js-bundle-task-failed",
    title: "The JavaScript bundling task failed during the Android build",
    platforms: ["android", "javascript"],
    scope: "log",
    trigger: "A Gradle failure for task createBundle<Variant>JsAndAssets.",
    evidence: "The failed task and, when present, the bundler output printed by that task.",
    versionScope: "React Native Gradle plugin (all versions)",
    references: [
      "https://reactnative.dev/docs/signed-apk-android",
      "https://metrobundler.dev/docs/troubleshooting",
    ],
    lastVerified: VERIFIED,
    fixtures: ["logs/android-bundle-unable-to-resolve.log", "logs/android-bundle-no-detail.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      const failure = log.gradle.failures.find(
        (f) => f.task && /createBundle\w*JsAndAssets/.test(f.task),
      );
      if (!failure) continue;
      const metroErrors = log.metro.events.filter((e) => e.kind !== "bundling-failed");
      const evidence: Evidence[] = [
        logEvidence(log.doc, { start: failure.start, end: failure.start + 3 }),
      ];
      if (!metroErrors.length) {
        // Show the output printed by the bundle task so the primary error is visible.
        const taskName = failure.task!.split(":").pop()!;
        const taskStart = findIndex(log.doc, new RegExp(`^> Task :[\\w:-]*${taskName}\\b`));
        if (taskStart >= 0) {
          let end = taskStart + 1;
          while (
            end < log.doc.lines.length &&
            end < taskStart + 40 &&
            !/^(?:> Task |FAILURE:|\* What went wrong)/.test(log.doc.lines[end]!)
          )
            end++;
          if (end > taskStart + 1)
            evidence.push(
              logEvidence(
                log.doc,
                { start: taskStart, end: end - 1 },
                "Output of the bundling task",
              ),
            );
        }
      }
      out.push(
        finding(this.meta, {
          title: metroErrors.length
            ? "JavaScript bundling failed; the Metro error is reported separately"
            : this.meta.title,
          severity: "error",
          confidence: metroErrors.length ? "high" : "medium",
          explanation: metroErrors.length
            ? `Gradle task ${failure.task} failed because Metro couldn't build the JavaScript bundle. The primary error is the Metro finding from line ${logEvidence(log.doc, metroErrors[0]!).line} of this log. The Gradle failure is only the outer symptom.`
            : `Gradle task ${failure.task} failed while bundling JavaScript, but the log doesn't contain a recognized Metro error. The primary error is usually printed just before the task fails. The excerpt shows that output when it's present.`,
          evidence,
          nextSteps: metroErrors.length
            ? ["Fix the Metro error reported in this report first, then re-run the build."]
            : [
                "Reproduce the bundling step directly, for example `npx react-native bundle --platform android --dev false --entry-file index.js --bundle-output /tmp/index.android.bundle`, or `npx expo export --platform android` for Expo projects.",
                "Run the Gradle task with `--info` so the full bundler output is included, and analyze that log again.",
              ],
          verification: "The bundling command completes and the Gradle task succeeds.",
        }),
      );
    }
    return out;
  },
};

// Kotlin 2: `e: file:///path/File.kt:12:5 message`; Kotlin 1: `e: /path/File.kt: (12, 5): message`.
const KOTLIN_ERROR =
  /^e:\s+(?:file:\/\/)?(.+?\.kts?)(?::(\d+):(\d+)\s+|:\s+\((\d+),\s*(\d+)\):\s+)(.+)$/;
const KOTLIN_METADATA = /was compiled with an incompatible version of Kotlin/;
// javac: `/path/File.java:12: error: message`
const JAVA_ERROR = /^(.+?\.java):(\d+):\s+error:\s+(.+)$/;

interface SourceError {
  index: number;
  language: "Kotlin" | "Java";
  file: string;
  line: string;
  column?: string;
  message: string;
}

/** The npm package that owns a path inside node_modules (`node_modules/@scope/pkg/android/...`). */
function nodeModulesPackage(path: string): string | undefined {
  const match = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(path);
  return match?.[1]?.replace(/\\/g, "/");
}

/** "Kotlin", "Java", or "Kotlin and Java", depending on which compilers reported errors. */
function languages(errors: SourceError[]): string {
  const set = new Set(errors.map((e) => e.language));
  return set.size > 1 ? "Kotlin and Java" : [...set][0]!;
}

export const androidCompileError: Rule = {
  meta: {
    id: "android.compile-error",
    title: "Kotlin or Java compilation failed",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A Gradle log with Kotlin compiler errors ('e: <file>:<line>:<col> <message>', Kotlin 1 and 2 formats) or javac errors ('<file>.java:<line>: error: <message>').",
    evidence:
      "The first compiler errors with file and position, the owning npm package when the file is in node_modules, and the installed versions.",
    versionScope: "Kotlin 1.x and 2.x compiler output; javac (all versions)",
    references: [
      "https://kotlinlang.org/docs/gradle-compiler-options.html",
      "https://reactnative.dev/docs/upgrading",
    ],
    lastVerified: "2026-10-15",
    fixtures: [
      "logs/real-rn087-gradle-kotlin-error.log",
      "logs/real-rn087-gradle-java-error.log",
      "logs/android-kotlin-library-error.log",
      "logs/android-kotlin-app-error.log",
      "logs/issue-kotlin-error-wrapped.log",
      "logs/issue-kotlin-unresolved-androidx.log",
      "logs/expo-issue-inline-module-generated.log",
      "projects/rn083-hinge",
    ],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      if (!log.gradle.detected) continue;
      const errors: SourceError[] = [];
      const seen = new Set<string>();
      log.doc.lines.forEach((raw, index, all) => {
        let line = raw.trim();
        // `e: …/File.kt:63:7` with the message wrapped onto the next line (pasted excerpts).
        if (/^e:\s+\S+\.kts?:\d+:\d+$/.test(line) && all[index + 1]?.trim())
          line = `${line} ${all[index + 1]!.trim()}`;
        const kt = KOTLIN_ERROR.exec(line);
        const java = kt ? undefined : JAVA_ERROR.exec(line);
        const error: SourceError | undefined = kt
          ? {
              index,
              language: "Kotlin",
              file: kt[1]!,
              line: kt[2] ?? kt[4]!,
              column: kt[3] ?? kt[5]!,
              message: kt[6]!.trim(),
            }
          : java
            ? { index, language: "Java", file: java[1]!, line: java[2]!, message: java[3]!.trim() }
            : undefined;
        if (!error) return;
        // A Kotlin metadata version mismatch is diagnosed by android.kotlin-metadata-incompatible.
        if (KOTLIN_METADATA.test(error.message)) return;
        const key = `${error.file}:${error.line}:${error.message}`;
        if (seen.has(key)) return;
        seen.add(key);
        errors.push(error);
      });
      if (!errors.length) continue;
      const first = errors[0]!;
      const name = first.file.split(/[\\/]/).pop()!;
      const position = `${first.line}${first.column ? `:${first.column}` : ""}`;
      const task =
        log.gradle.failures.find((f) => /compile\w*(?:Kotlin|JavaWithJavac)/.test(f.task ?? ""))
          ?.task ??
        log.doc.lines
          .map(
            (l) => /^> Task (:\S+:compile\w*(?:Kotlin|JavaWithJavac)) FAILED/.exec(l.trim())?.[1],
          )
          .find(Boolean);
      // When the path is trimmed (`e: .../File.kt`), the failing task still names the library.
      const taskProject = task?.split(":").filter(Boolean).slice(0, -1).join(":");
      const pkg =
        nodeModulesPackage(first.file) ??
        (taskProject && taskProject !== "app"
          ? (packageForGradleProject(ctx, `:${taskProject}`)?.name ??
            (taskProject.includes("_") ? undefined : taskProject))
          : undefined);
      // Generated sources (build/generated/…) aren't the package's code: a generator wrote them.
      const generated = /[\\/]build[\\/]generated[\\/]/.test(first.file);
      const installed = pkg ? ctx.project?.installedVersion(pkg) : undefined;
      const rn = ctx.project?.versions["react-native"];
      // A library calling an API its own pinned androidx dependency is too old for.
      const pinnedAndroidx: Evidence[] = [];
      if (pkg && !generated && /Unresolved reference/.test(first.message) && ctx.project) {
        const dir = findPackageDir(ctx.project.root, pkg);
        const base = dir ? relative(ctx.project.root, dir).replace(/\\/g, "/") : undefined;
        const build = base
          ? readProjectFile(ctx.project.root, `${base}/android/build.gradle`)
          : undefined;
        if (build?.ok)
          build.text.split(/\r?\n/).forEach((line, i) => {
            const m = /["'](androidx\.[\w.]+:[\w.-]+):(\d[\w.-]*)["']/.exec(line);
            if (m && !/^\s*\/\//.test(line) && pinnedAndroidx.length < 5)
              pinnedAndroidx.push({
                source: "project",
                file: `${base}/android/build.gradle`,
                line: i + 1,
                excerpt: line.trim().slice(0, 200),
                detail: `${pkg} pins ${m[1]} to ${m[2]}`,
              });
          });
      }
      const evidence: Evidence[] = errors
        .slice(0, 5)
        .map((e) =>
          logEvidence(
            log.doc,
            { start: e.index, end: e.index + (e.language === "Java" ? 4 : 0) },
            `${e.file}:${e.line}${e.column ? `:${e.column}` : ""}`,
          ),
        );
      if (pkg && !generated)
        evidence.push({
          source: "project",
          detail: `${name} belongs to the npm package ${pkg}${installed ? `@${installed}` : ""}${rn ? `; react-native ${rn}` : ""}`,
        });
      evidence.push(...pinnedAndroidx);
      const missingPackage = /package ([\w.]+) does not exist/.exec(first.message)?.[1];
      out.push(
        finding(this.meta, {
          title: generated
            ? `${first.language} compile error in generated code (${name}): ${first.message.slice(0, 100)}`
            : pkg
              ? `${first.language} compile error in ${pkg}: ${first.message.slice(0, 100)}`
              : `${first.language} compile error in ${name}:${position}: ${first.message.slice(0, 100)}`,
          severity: "error",
          confidence: generated ? "medium" : "high",
          explanation:
            `The ${languages(errors)} compiler reported ${errors.length} error${errors.length === 1 ? "" : "s"}${task ? `, so ${task} failed` : ""}. The first is in ${first.file} at ${position}: ${sentence(first.message)}` +
            (generated
              ? ` ${name} is generated: it's under a build/generated folder, written by a build step${pkg ? ` of ${pkg}` : ""}, so nobody edits it and the ${pkg ?? "package"} version isn't the problem. The generator referenced ${missingPackage ? `the package ${missingPackage}, which isn't on the classpath` : "code that doesn't exist"}: an earlier step that should have produced or copied that source failed or was skipped, the source it points at was moved or deleted, or the generated folder is left over from an older build.`
              : pkg
                ? ` The file belongs to the npm package ${pkg}${installed ? ` (${installed})` : ""}, not to your app code. A library that doesn't compile usually doesn't support the installed React Native${rn ? ` (${rn})` : ""}, Kotlin, or Android Gradle Plugin version.` +
                  (pinnedAndroidx.length
                    ? ` Its android/build.gradle pins ${pinnedAndroidx.map((e) => e.detail!.replace(`${pkg} pins `, "")).join(", ")}; an unresolved reference to an androidx API often means the library calls an API added in a newer release than the version it declares.`
                    : "")
                : ""),
          evidence,
          nextSteps: generated
            ? [
                `Look further up the log for an earlier failed or skipped step that should have produced ${missingPackage ?? "the missing code"} (errors from Node scripts that Gradle runs are easy to miss).`,
                ...(missingPackage
                  ? [
                      `Check that the source for ${missingPackage} still exists in your project with the same package name, and that nothing renamed or moved it.`,
                    ]
                  : []),
                "Delete the stale generated output (`cd android && ./gradlew clean`, or remove android/build and android/app/build) and build again.",
              ]
            : pkg
              ? [
                  ...(pinnedAndroidx.length
                    ? [
                        `Check which version of ${pinnedAndroidx[0]!.detail!.replace(/^.* pins (\S+) to .*$/, "$1")} added the unresolved API (its release notes on developer.android.com/jetpack/androidx), and whether a newer ${pkg} declares it. Until ${pkg} is fixed, a newer version can be patched into its android/build.gradle with patch-package.`,
                      ]
                    : []),
                  `Check which ${pkg} version supports React Native${rn ? ` ${rn}` : ""} (its changelog, README compatibility table, or issues for this error message), and upgrade or downgrade it.`,
                  "If you patched native code in node_modules (patch-package), check that the patch still applies to the installed version.",
                  "Don't edit files in node_modules directly. Changes are lost on the next install.",
                ]
              : [
                  `Open ${first.file} at ${position} and fix the reported error.`,
                  "If the error appeared after an upgrade, compare the file with the React Native Upgrade Helper diff for your versions.",
                ],
          verification: `\`cd android && ./gradlew ${task ?? ":app:compileDebugKotlin"}\` succeeds.`,
        }),
      );
    }
    return out;
  },
};

export const jvmOptionUnrecognized: Rule = {
  meta: {
    id: "android.jvm-option-unrecognized",
    title: "The JVM rejected an option from the Gradle configuration",
    platforms: ["android"],
    scope: "log",
    trigger:
      "Log line 'Unrecognized VM option 'X'' or 'Unrecognized option: X' together with 'Could not create the Java Virtual Machine'.",
    evidence:
      "The rejected option, the java command from the Gradle daemon command line when present, and the android/gradle.properties line that sets it.",
    versionScope: `All Gradle versions; PermGen options (${PERMGEN_REMOVED.options.join(", ")}) are obsolete since JDK ${PERMGEN_REMOVED.removedInJava}`,
    references: [
      "https://docs.gradle.org/current/userguide/build_environment.html#sec:configuring_jvm_memory",
      PERMGEN_REMOVED.source,
    ],
    lastVerified: PERMGEN_REMOVED.lastVerified,
    fixtures: ["logs/real-gradle93-jvm-maxpermsize.log", "projects/rn-cli-old-permgen"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      const index = log.doc.lines.findIndex((l) =>
        /Unrecognized VM option '[^']+'|Unrecognized option: -\S+/.test(l),
      );
      if (index < 0) continue;
      // Other tools also print "Unrecognized option"; require the JVM's own startup failure.
      if (!log.doc.lines.some((l) => /Could not create the Java Virtual Machine/.test(l))) continue;
      const line = log.doc.lines[index]!;
      const raw =
        /Unrecognized VM option '([^']+)'/.exec(line)?.[1] ??
        /Unrecognized option: (-\S+)/.exec(line)![1]!;
      const flag = /Unrecognized VM option/.test(line) ? `-XX:${raw}` : raw;
      const optionName = raw.replace(/^[+-]/, "").split("=")[0]!;
      const permgen = PERMGEN_REMOVED.options.includes(optionName);
      const java = log.doc.lines
        .map((l) => /Process command line:\s+(\S+\/bin\/java)\b/.exec(l)?.[1])
        .find(Boolean);
      const evidence: Evidence[] = [
        logEvidence(log.doc, { start: index, end: Math.min(log.doc.lines.length - 1, index + 2) }),
      ];
      if (java)
        evidence.push({
          source: "log",
          file: log.doc.path,
          detail: `Gradle started the daemon with ${java}`,
        });
      let source: string | undefined;
      if (ctx.project) {
        const props = readProjectFile(ctx.project.root, "android/gradle.properties");
        if (props.ok) {
          const lines = props.text.split(/\r?\n/);
          const at = lines.findIndex((l) => !/^\s*#/.test(l) && l.includes(flag.split("=")[0]!));
          if (at >= 0) {
            evidence.push({
              source: "project",
              file: "android/gradle.properties",
              line: at + 1,
              excerpt: lines[at]!.trim(),
            });
            source = `org.gradle.jvmargs in android/gradle.properties (line ${at + 1})`;
          }
        }
      }
      out.push(
        finding(this.meta, {
          title: `The JVM doesn't accept ${flag}${permgen ? " (removed in JDK 8)" : ""}`,
          severity: "error",
          confidence: "high",
          explanation:
            `Gradle couldn't start its daemon because the JVM rejected the option ${flag}, ${source ? `set by ${source}` : "set by org.gradle.jvmargs (android/gradle.properties or ~/.gradle/gradle.properties), GRADLE_OPTS, or JAVA_OPTS"}.` +
            (permgen
              ? ` JDK ${PERMGEN_REMOVED.removedInJava} removed the permanent generation, so ${optionName} has no effect, and newer JDKs refuse to start with it. Old React Native templates set it by default.`
              : " This JVM version doesn't support the option. It was probably removed from the JDK or is misspelled."),
          evidence,
          nextSteps: [
            permgen
              ? `Remove ${flag} from org.gradle.jvmargs in android/gradle.properties. If you need a metadata limit, use -XX:MaxMetaspaceSize instead.`
              : `Remove or replace ${flag} in org.gradle.jvmargs (android/gradle.properties), GRADLE_OPTS, or JAVA_OPTS.`,
            "Run `cd android && ./gradlew --stop` so no daemon started with the old options is reused.",
          ],
          verification: "`cd android && ./gradlew help` starts the daemon and succeeds.",
        }),
      );
    }
    return out;
  },
};

/** Reads `key=value` from android/gradle.properties text, ignoring comments. */
function gradleProperty(text: string, key: string): { value: string; line: number } | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = new RegExp(`^\\s*${key.replace(/\./g, "\\.")}\\s*=\\s*(\\S*)\\s*$`).exec(
      lines[i]!,
    );
    if (match) return { value: match[1]!, line: i + 1 };
  }
  return undefined;
}

export const builtInKotlinConflict: Rule = {
  meta: {
    id: "android.builtin-kotlin-conflict",
    title: "The Kotlin Android plugin conflicts with AGP 9 built-in Kotlin",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A Gradle 'What went wrong' section with \"Failed to apply plugin 'org.jetbrains.kotlin.android'\" (or 'kotlin-android') followed by \"Cannot add extension with name 'kotlin'\", \"…no longer required for Kotlin support since AGP 9.0\", or a ClassCastException to com.android.build.gradle.BaseExtension.",
    evidence:
      "The failure section, the Gradle project that applies the plugin, and the android.builtInKotlin / android.newDsl values in android/gradle.properties.",
    versionScope: "Android Gradle Plugin 9.x (React Native 0.87+, Expo SDK 58+)",
    references: [AGP_BUILT_IN_KOTLIN.source, ...AGP_BUILT_IN_KOTLIN.templateSources],
    lastVerified: AGP_BUILT_IN_KOTLIN.lastVerified,
    fixtures: [
      "logs/real-rn087-gradle-builtin-kotlin.log",
      "logs/real-rn087-gradle-newdsl-kotlin.log",
    ],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const failure of log.gradle.failures) {
        const text = failure.details.join("\n");
        if (
          !/Failed to apply plugin '(?:org\.jetbrains\.kotlin\.android|kotlin-android)'/.test(text)
        )
          continue;
        const extensionClash =
          /Cannot add extension with name 'kotlin'|no longer required for Kotlin support since AGP 9/.test(
            text,
          );
        const newDsl = /cannot be cast to class com\.android\.build\.gradle\.BaseExtension/.test(
          text,
        );
        if (!extensionClash && !newDsl) continue;

        const gradleProject = /evaluating (?:root )?project '([^']+)'/.exec(text)?.[1];
        const isApp = gradleProject === ":app";
        const evidence: Evidence[] = [logEvidence(log.doc, failure)];
        const props = ctx.project?.hasAndroid
          ? readProjectFile(ctx.project.root, "android/gradle.properties")
          : undefined;
        const flags: string[] = [];
        const unset: string[] = [];
        if (props?.ok) {
          for (const key of ["android.builtInKotlin", "android.newDsl"]) {
            const prop = gradleProperty(props.text, key);
            if (prop) flags.push(`${key}=${prop.value}`);
            else unset.push(key);
            evidence.push({
              source: "project",
              file: "android/gradle.properties",
              ...(prop ? { line: prop.line } : {}),
              detail: prop ? `${key}=${prop.value}` : `${key} is not set (AGP 9 defaults to true)`,
            });
          }
        }
        evidence.push(...versionEvidence(ctx, ["react-native", "android gradle plugin"]));

        const expo = ctx.project?.kind === "expo";
        const missing = newDsl ? "android.newDsl=false" : "android.builtInKotlin=false";
        const where = gradleProject ? `the Gradle project '${gradleProject}'` : "a Gradle project";
        out.push(
          finding(this.meta, {
            title: newDsl
              ? `The Kotlin Android plugin can't run with AGP 9's new DSL${gradleProject ? ` (${gradleProject})` : ""}`
              : `The Kotlin Android plugin clashes with AGP 9 built-in Kotlin${gradleProject ? ` (${gradleProject})` : ""}`,
            severity: "error",
            confidence: "high",
            explanation:
              (newDsl
                ? `Android Gradle Plugin 9 enables a new DSL by default, and the org.jetbrains.kotlin.android plugin applied by ${where} isn't compatible with it, so applying the plugin fails with a ClassCastException.`
                : `Android Gradle Plugin 9 compiles Kotlin itself ("built-in Kotlin") and registers the 'kotlin' extension. ${where[0]!.toUpperCase()}${where.slice(1)} also applies org.jetbrains.kotlin.android, which tries to register the same extension.`) +
              ` The React Native 0.87 and Expo SDK 58 templates opt out with ${AGP_BUILT_IN_KOTLIN.optOutFlags.join(" and ")} in android/gradle.properties` +
              (props?.ok
                ? `; this project's gradle.properties ${[
                    ...(flags.length ? [`has ${flags.join(" and ")}`] : []),
                    ...(unset.length
                      ? [`doesn't set ${unset.join(unset.length === 2 ? " or " : "")}`]
                      : []),
                  ].join(" and ")}.`
                : `, so this usually means ${missing} is missing.`),
            evidence,
            nextSteps: [
              `Add ${AGP_BUILT_IN_KOTLIN.optOutFlags.map((f) => `\`${f}\``).join(" and ")} to android/gradle.properties, as the template does, then run \`cd android && ./gradlew --stop\` and build again.`,
              ...(expo
                ? [
                    "In an Expo project, android/ is generated: `npx expo prebuild --clean` restores the template's gradle.properties. If the flags disappear again, a config plugin is rewriting gradle.properties.",
                  ]
                : []),
              isApp || !gradleProject
                ? 'To migrate instead of opting out, follow the AGP built-in Kotlin migration guide: remove `apply plugin: "org.jetbrains.kotlin.android"` from android/app/build.gradle. Libraries that still apply the plugin need the opt-out until they\'re updated.'
                : `The plugin is applied by ${gradleProject}, a dependency. Update that package to a version that supports AGP 9 built-in Kotlin; keep the opt-out flags until it does.`,
              `The opt-out goes away in AGP ${AGP_BUILT_IN_KOTLIN.optOutRemovedInAgpMajor}. To see which libraries still need updates, search node_modules/*/android/build.gradle for "kotlin-android" or "org.jetbrains.kotlin.android".`,
            ],
            verification:
              "`cd android && ./gradlew help` configures every project without the error.",
          }),
        );
      }
    }
    return out;
  },
};

export const ninjaPathTooLong: Rule = {
  meta: {
    id: "android.ninja-path-too-long",
    title: "Native build path is longer than Windows allows",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A ninja error ending in 'Filename longer than 260 characters' (native CMake build of React Native New Architecture code on Windows).",
    evidence:
      "The ninja error, the failing CMake task, and the ninja executable path (which shows the SDK CMake version).",
    versionScope: `Windows; ninja older than ${NINJA_LONG_PATHS.fixedInNinja} (bundled with Android SDK CMake 3.22.1)`,
    references: NINJA_LONG_PATHS.sources,
    lastVerified: NINJA_LONG_PATHS.lastVerified,
    fixtures: ["logs/android-windows-ninja-long-path.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      const [hit] = eachLine(log, /ninja: error: .*Filename longer than 260 characters/);
      if (!hit) continue;
      const failure = log.gradle.failures.find(
        (f) => f.start <= hit.index && hit.index <= f.end + 1,
      );
      const task = failure?.task;
      const ninjaPath = eachLine(
        log,
        /[\\/]cmake[\\/]+(\d+\.\d+\.\d+)[\\/]+bin[\\/]+ninja(?:\.exe)?/i,
      )[0];
      const cmake = ninjaPath?.match[1];
      const bundled = cmake ? NINJA_LONG_PATHS.sdkCmakeNinja[cmake] : undefined;
      const evidence: Evidence[] = [
        failure
          ? logEvidence(log.doc, failure)
          : logEvidence(log.doc, { start: hit.index, end: hit.index }),
      ];
      if (ninjaPath && cmake)
        evidence.push({
          source: "log",
          file: log.doc.path,
          line: lineNumber(log.doc, ninjaPath.index),
          detail: `ninja from Android SDK CMake ${cmake}${bundled ? ` (bundles ninja ${bundled})` : ""}`,
        });
      const expo = ctx.project?.kind === "expo";
      out.push(
        finding(this.meta, {
          title: "Native build failed: a file path is longer than 260 characters (Windows)",
          severity: "error",
          confidence: "high",
          explanation:
            `ninja couldn't access a file${task ? ` during ${task}` : ""} because its full path is longer than the 260-character Windows limit. ` +
            "React Native New Architecture builds generate deeply nested object files (codegen output for each native library under android/app/.cxx), so a project in a deep folder or a package with a long name crosses the limit. " +
            `Ninja supports longer paths from ${NINJA_LONG_PATHS.fixedInNinja}${bundled ? `, but this build uses ninja ${bundled} from SDK CMake ${cmake}` : ", and the ninja bundled with Android SDK CMake 3.22.1 is 1.10.2"}.`,
          evidence,
          nextSteps: [
            "Move the project to a short path (for example C:\\dev\\app) and rebuild. This is the quickest check that path length is the cause.",
            "Enable Windows long path support (LongPathsEnabled in the registry, see the Microsoft link) and restart. Newer ninja versions only help when this is on.",
            `Use ninja ${NINJA_LONG_PATHS.fixedInNinja} or later: ${expo ? "set `android.cmakeVersion` in the expo-build-properties plugin to a newer CMake installed through the SDK Manager (reported to work with 3.31.6 in expo/expo#51861), or " : ""}replace ninja.exe in <Android SDK>\\cmake\\<version>\\bin with ninja ${NINJA_LONG_PATHS.fixedInNinja}+ from the ninja releases page (reported in expo/expo#36274).`,
            "Delete android/app/.cxx and android/app/build before rebuilding so CMake regenerates its build files.",
          ],
          verification: `${task ? `\`${task}\`` : "The CMake build task"} completes without the ninja error.`,
          limitations: [
            "Windows only. The fix depends on the machine's long path setting and ninja version, which this tool can't inspect from a log.",
          ],
        }),
      );
    }
    return out;
  },
};

/** The "Build file '<path>' line: N" printed in the "* Where:" section just above a failure. */
function buildFileForFailure(
  doc: LogDocument,
  failure: { start: number },
): { path: string; line: number } | undefined {
  for (let i = failure.start - 1; i >= Math.max(0, failure.start - 6); i--) {
    const match = /^\s*Build file '(.+)' line: (\d+)/.exec(doc.lines[i]!);
    if (match) return { path: match[1]!, line: Number(match[2]) };
  }
  return undefined;
}

/**
 * Reads a Gradle build file named in the log from the project: by its path under the project root,
 * by its node_modules/… suffix, or through the npm package behind the Gradle project.
 */
function readBuildFile(
  ctx: RuleContext,
  logPath: string | undefined,
  gradleProject: string | undefined,
): { file: string; lines: string[] } | undefined {
  if (!ctx.project) return undefined;
  const root = ctx.project.root;
  const candidates: string[] = [];
  if (logPath) {
    const normalized = logPath.replace(/\\/g, "/");
    const rootSlash = `${root.replace(/\\/g, "/").replace(/\/$/, "")}/`;
    if (normalized.startsWith(rootSlash)) candidates.push(normalized.slice(rootSlash.length));
    const nodeModules = normalized.lastIndexOf("/node_modules/");
    if (nodeModules >= 0) candidates.push(normalized.slice(nodeModules + 1));
  }
  const pkg = gradleProject ? packageForGradleProject(ctx, gradleProject) : undefined;
  if (pkg) candidates.push(`${relative(root, pkg.dir).replace(/\\/g, "/")}/android/build.gradle`);
  for (const file of candidates) {
    const read = readProjectFile(root, file);
    if (read.ok) return { file, lines: read.text.split(/\r?\n/) };
  }
  return undefined;
}

/** npm package name from a build file path such as …/node_modules/@scope/pkg/android/build.gradle. */
function packageFromBuildPath(path: string | undefined): string | undefined {
  return path
    ? /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]android[\\/]/
        .exec(path)?.[1]
        ?.replace(/\\/g, "/")
    : undefined;
}

const PROGUARD_ANDROID_TXT = /getDefaultProguardFile\(\s*['"]proguard-android\.txt['"]\s*\)/;

export const proguardAndroidTxtUnsupported: Rule = {
  meta: {
    id: "android.proguard-android-txt-unsupported",
    title: "AGP 9 no longer supports proguard-android.txt",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A Gradle 'What went wrong' section stating that `getDefaultProguardFile('proguard-android.txt')` is no longer supported (Android Gradle Plugin 9 while evaluating a module's build.gradle).",
    evidence:
      "The failure section, the build file and line from the '* Where:' section, and, when the project is available, the proguard-android.txt lines in that build file.",
    versionScope: `Android Gradle Plugin ${AGP_PROGUARD_ANDROID_TXT.rejectedFromAgpMajor}+ (React Native 0.87+, Expo SDK 58+)`,
    references: AGP_PROGUARD_ANDROID_TXT.sources,
    lastVerified: AGP_PROGUARD_ANDROID_TXT.lastVerified,
    fixtures: ["logs/real-agp92-proguard-android-txt.log"],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      for (const failure of log.gradle.failures) {
        const text = flatten(log.doc, failure);
        if (
          !/getDefaultProguardFile\('proguard-android\.txt'\)`? is no longer supported/.test(text)
        )
          continue;
        const gradleProject = /evaluating (?:root )?project '([^']+)'/.exec(text)?.[1];
        const isApp = gradleProject === ":app";
        const where = buildFileForFailure(log.doc, failure);
        const pkg =
          gradleProject && !isApp ? packageForGradleProject(ctx, gradleProject) : undefined;
        const evidence: Evidence[] = [logEvidence(log.doc, failure)];
        if (where)
          evidence.push({
            source: "log",
            file: log.doc.path,
            detail: `Build file ${where.path}, line ${where.line}`,
          });
        const build = readBuildFile(ctx, where?.path, gradleProject);
        if (build)
          build.lines.forEach((line, i) => {
            if (PROGUARD_ANDROID_TXT.test(line))
              evidence.push({
                source: "project",
                file: build.file,
                line: i + 1,
                excerpt: line.trim().slice(0, 200),
              });
          });
        evidence.push(...versionEvidence(ctx, ["android gradle plugin", "react-native", "expo"]));

        const pkgName = isApp ? undefined : (pkg?.name ?? packageFromBuildPath(where?.path));
        const label = pkgName ?? gradleProject;
        const file =
          build?.file ??
          (pkgName
            ? `node_modules/${pkgName}/android/build.gradle`
            : isApp
              ? "android/app/build.gradle"
              : "the module's build.gradle");
        const line = where ? ` (line ${where.line})` : "";
        const fixLine = `replace \`getDefaultProguardFile('proguard-android.txt')\` with \`getDefaultProguardFile('${AGP_PROGUARD_ANDROID_TXT.replacement}')\` in ${file}${line}`;
        const nextSteps = isApp
          ? [
              `In your app, ${fixLine}.${ctx.project?.kind === "expo" ? " In an Expo project android/ is generated, so make the change with a config plugin, or check whether `npx expo prebuild --clean` regenerates the file without it." : ""}`,
              "If release builds relied on -dontoptimize, add `-dontoptimize` to android/app/proguard-rules.pro for now and remove it once the release build works with optimization.",
            ]
          : [
              `Upgrade ${label ?? "the library"} to a release that supports Android Gradle Plugin ${AGP_PROGUARD_ANDROID_TXT.rejectedFromAgpMajor}. Check its changelog or open issues for your React Native or Expo SDK version.`,
              `Until then, ${fixLine}, then run \`npx patch-package ${pkgName ?? "<package>"}\` and add \`"postinstall": "patch-package"\` to package.json so the change survives reinstalls.`,
            ];
        nextSteps.push(
          `Temporary opt-out: \`${AGP_PROGUARD_ANDROID_TXT.optOutProperty}\` in android/gradle.properties lets the build pass, but AGP ${AGP_PROGUARD_ANDROID_TXT.rejectedFromAgpMajor} warns that the option is deprecated.`,
        );
        out.push(
          finding(this.meta, {
            title: `${isApp ? "The app" : `Library ${label ?? "module"}`} uses proguard-android.txt, which AGP ${AGP_PROGUARD_ANDROID_TXT.rejectedFromAgpMajor} rejects`,
            severity: "error",
            confidence: "high",
            explanation:
              `Android Gradle Plugin ${AGP_PROGUARD_ANDROID_TXT.rejectedFromAgpMajor} only supports \`getDefaultProguardFile('${AGP_PROGUARD_ANDROID_TXT.replacement}')\`. The old proguard-android.txt contains -dontoptimize, so AGP stops while evaluating ${gradleProject ? `the Gradle project '${gradleProject}'` : "the module"}${pkgName ? ` (the npm package ${pkgName})` : ""} and nothing gets built.` +
              (isApp
                ? ""
                : ` The line is in the library's own build.gradle, so the library needs a fix, not your app. A library's proguardFiles only apply when the library itself is minified, which React Native libraries rarely do, so switching the file name doesn't change how your app is shrunk.`),
            evidence,
            nextSteps,
            verification: `\`cd android && ./gradlew ${gradleProject ? `${gradleProject}:help` : "help"}\` configures the project without the error.`,
          }),
        );
      }
    }
    return out;
  },
};

/** Arguments that are bare identifiers ending in Version or Sdk: `safeExtGet(compileSdkVersion, 31)`. */
const UNQUOTED_PROPERTY_ARG = /\b(\w+)\(\s*([A-Za-z_]\w*(?:Version|Sdk))\s*,/;
const NULL_PROPERTY_NAME =
  /Parameter specified as non-null is null: method \S*onGradlePropertyAccess, parameter propertyName/;
const NO_COMPILE_SDK = /project '([^']+)' does not specify `?compileSdk`? in build\.gradle/;

export const compileSdkNotSpecified: Rule = {
  meta: {
    id: "android.compile-sdk-not-specified",
    title: "A Gradle project doesn't set compileSdk",
    platforms: ["android"],
    scope: "log",
    trigger:
      "A Gradle failure stating that project ':x' 'does not specify compileSdk in build.gradle', and/or a failure evaluating a project with 'Parameter specified as non-null is null: method …onGradlePropertyAccess, parameter propertyName' (a property looked up with a null name).",
    evidence:
      "The failure sections, the build file and line from the '* Where:' section, and, when the project is available, the compileSdk lines and unquoted property-name arguments in that build file.",
    versionScope: `Android Gradle Plugin (all versions); the null property name failure was observed with Gradle ${GRADLE_NULL_PROPERTY_NAME.observedWithGradle}`,
    references: [...GRADLE_NULL_PROPERTY_NAME.sources, RN_GRADLE_PROJECT_NAMES.source],
    lastVerified: GRADLE_NULL_PROPERTY_NAME.lastVerified,
    fixtures: [
      "logs/real-gradle94-null-property-name.log",
      "logs/real-agp92-compile-sdk-not-specified.log",
    ],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      // One finding per Gradle project: the null-name failure explains the compileSdk one.
      const byProject = new Map<
        string,
        {
          nullName?: (typeof log.gradle.failures)[number];
          noSdk?: (typeof log.gradle.failures)[number];
        }
      >();
      for (const failure of log.gradle.failures) {
        const text = flatten(log.doc, failure);
        const evaluated = /evaluating (?:root )?project '([^']+)'/.exec(text)?.[1];
        if (evaluated && NULL_PROPERTY_NAME.test(text)) {
          const entry = byProject.get(evaluated) ?? {};
          entry.nullName ??= failure;
          byProject.set(evaluated, entry);
        }
        const noSdk = NO_COMPILE_SDK.exec(text)?.[1];
        if (noSdk) {
          const entry = byProject.get(noSdk) ?? {};
          entry.noSdk ??= failure;
          byProject.set(noSdk, entry);
        }
      }
      for (const [gradleProject, { nullName, noSdk }] of byProject) {
        const isApp = gradleProject === ":app";
        const pkg = isApp ? undefined : packageForGradleProject(ctx, gradleProject);
        const where = nullName ? buildFileForFailure(log.doc, nullName) : undefined;
        const noSdkPath = noSdk
          ? /does not specify `?compileSdk`? in build\.gradle \(([^)]+)\)/.exec(
              flatten(log.doc, noSdk),
            )?.[1]
          : undefined;
        const pkgName = isApp
          ? undefined
          : (pkg?.name ?? packageFromBuildPath(where?.path ?? noSdkPath));
        const label = pkgName ?? gradleProject;
        const evidence: Evidence[] = [];
        for (const f of [nullName, noSdk]) if (f) evidence.push(logEvidence(log.doc, f));
        if (where)
          evidence.push({
            source: "log",
            file: log.doc.path,
            detail: `Build file ${where.path}, line ${where.line}`,
          });
        const build = readBuildFile(ctx, where?.path ?? noSdkPath, gradleProject);
        const unquoted: { fn: string; name: string }[] = [];
        if (build)
          build.lines.forEach((line, i) => {
            const arg = UNQUOTED_PROPERTY_ARG.exec(line);
            if (nullName && arg && !/^\s*(?:def|\/\/)/.test(line)) {
              unquoted.push({ fn: arg[1]!, name: arg[2]! });
              evidence.push({
                source: "project",
                file: build.file,
                line: i + 1,
                excerpt: line.trim().slice(0, 200),
                detail: `${arg[2]} is passed to ${arg[1]}() unquoted`,
              });
            } else if (/compileSdk/.test(line) && evidence.length < 20) {
              evidence.push({
                source: "project",
                file: build.file,
                line: i + 1,
                excerpt: line.trim().slice(0, 200),
              });
            }
          });
        evidence.push(
          ...versionEvidence(ctx, ["android gradle plugin", "compileSdk", "react-native", "expo"]),
        );

        const file =
          build?.file ??
          (pkgName ? `node_modules/${pkgName}/android/build.gradle` : "the module's build.gradle");
        const patch = isApp
          ? ""
          : ` Then run \`npx patch-package ${pkgName ?? "<package>"}\` and add \`"postinstall": "patch-package"\` to package.json so the change survives reinstalls.`;
        const upgrade = isApp
          ? []
          : [
              `Upgrade ${label} to a release that supports your React Native and Android Gradle Plugin versions. Check its changelog, open issues and unreleased commits: the fix may be merged but not yet published.`,
            ];
        if (nullName) {
          const names = [...new Set(unquoted.map((u) => u.name))];
          const example = names[0] ?? "compileSdkVersion";
          const helper = unquoted[0]?.fn ?? "safeExtGet";
          out.push(
            finding(this.meta, {
              title: `${isApp ? "android/app/build.gradle" : `Library ${label}`} looks up a Gradle property with a null name${names.length ? ` (unquoted ${names.join(", ")})` : ""}`,
              severity: "error",
              confidence: names.length ? "high" : "medium",
              explanation:
                `Gradle stopped evaluating ${gradleProject}${where ? ` at line ${where.line} of its build file` : ""} because the script looked up a project property whose name is null. ` +
                (names.length
                  ? `The build file passes ${names.join(", ")} to a helper without quotes, so Groovy reads a variable whose value is null instead of the string "${example}". `
                  : `The usual cause is a helper such as \`safeExtGet(compileSdkVersion, 31)\` with the property name unquoted, so Groovy passes a null variable instead of the string "compileSdkVersion". `) +
                (noSdk
                  ? "The script stops before compileSdk is set, which is why the Android Gradle Plugin then reports that the project doesn't specify compileSdk. Both errors have the same cause."
                  : ""),
              evidence,
              nextSteps: [
                ...upgrade,
                `${upgrade.length ? "Until then, quote" : "Quote"} the property names in ${file}: \`${helper}("${example}", …)\` instead of \`(${example}, …)\`${names.length > 1 ? `, and the same for ${names.slice(1).join(", ")}` : ""}.${patch}`,
              ],
              verification: `\`cd android && ./gradlew ${gradleProject}:help\` configures the project without the error.`,
              limitations: [
                `Observed with Gradle ${GRADLE_NULL_PROPERTY_NAME.observedWithGradle}; older Gradle versions weren't tested, which may be why the same library built before an upgrade.`,
              ],
            }),
          );
          continue;
        }
        out.push(
          finding(this.meta, {
            title: `${isApp ? "The app" : `Library ${label}`} doesn't set compileSdk`,
            severity: "error",
            confidence: build ? "high" : "medium",
            explanation:
              `The Android Gradle Plugin needs a compileSdk for every Android project, and ${gradleProject}${pkgName ? ` (the npm package ${pkgName})` : ""} ended configuration without one.` +
              (isApp
                ? ""
                : " React Native libraries often read compileSdk from a rootProject.ext key and set nothing when the key is missing, or set it only inside a condition.") +
              (build
                ? ""
                : " The build file isn't available here, so this tool can't show how it sets compileSdk."),
            evidence,
            nextSteps: [
              ...upgrade,
              `Look at how ${file} sets compileSdk (the lines are shown as evidence when the project is available). If it reads a rootProject.ext key, define that key in the ext block of android/build.gradle${ctx.project?.kind === "expo" ? " (in an Expo project android/ is generated, so use a config plugin)" : ""}. Otherwise set \`compileSdk\` explicitly.${patch}`,
            ],
            verification: `\`cd android && ./gradlew ${gradleProject}:help\` configures the project without the error.`,
          }),
        );
      }
    }
    return out;
  },
};

/** The language release before `version` ("2.3.0" → "2.2"), which can still read its binaries. */
function previousMinor(version: string): string {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return minor > 0 ? `${major}.${minor - 1}` : `${major}.0`;
}

const CLASS_METADATA =
  /Class '([^']+)' was compiled with an incompatible version of Kotlin\. The actual metadata version is ([\d.]+), but the compiler version ([\d.]+) can read versions up to ([\d.]+)/;
const MODULE_METADATA =
  /(\S+?\.(?:jar|kotlin_module)\S*) Module was compiled with an incompatible version of Kotlin\. The binary version of its metadata is ([\d.]+), expected version is ([\d.]+)/;

export const kotlinMetadataIncompatible: Rule = {
  meta: {
    id: "android.kotlin-metadata-incompatible",
    title: "A dependency was compiled with a newer Kotlin than this build uses",
    platforms: ["android"],
    scope: "log",
    trigger:
      "Kotlin compiler output \"Class 'X' was compiled with an incompatible version of Kotlin. The actual metadata version is A, but the compiler version B can read versions up to C\" (or the 'Module was compiled with an incompatible version of Kotlin' form).",
    evidence:
      "The compiler error, the jar the class was loaded from, the failing Kotlin compile task, and the Gradle version printed in the log (to look up the Kotlin version Gradle embeds).",
    versionScope: "Kotlin 2.x compiler output; Gradle 9.x embedded Kotlin table",
    references: GRADLE_EMBEDDED_KOTLIN.sources,
    lastVerified: GRADLE_EMBEDDED_KOTLIN.lastVerified,
    fixtures: [
      "logs/real-kotlin21-metadata-incompatible.log",
      "logs/expo-issue-kotlin-metadata-wrapped.log",
    ],
  },
  run(ctx) {
    const out: DraftFinding[] = [];
    for (const log of ctx.logs) {
      const lines = log.doc.lines;
      let hit:
        | { index: number; cls?: string; actual: string; compiler: string; readsUpTo?: string }
        | undefined;
      for (let i = 0; i < lines.length && !hit; i++) {
        // Some reports wrap the message over several lines.
        const text = lines
          .slice(i, i + 3)
          .map((l) => l.trim())
          .join(" ");
        const c = KOTLIN_METADATA.test(lines[i]!) ? CLASS_METADATA.exec(text) : null;
        if (c) hit = { index: i, cls: c[1]!, actual: c[2]!, compiler: c[3]!, readsUpTo: c[4]! };
        else {
          // The literal check keeps MODULE_METADATA's leading \S+? from scanning long lines.
          const m = /Module was compiled with an incompatible version of Kotlin/.test(lines[i]!)
            ? MODULE_METADATA.exec(lines[i]!)
            : null;
          if (m) hit = { index: i, actual: m[2]!, compiler: m[3]! };
        }
      }
      if (!hit) continue;
      let loadedFrom: string | undefined;
      for (let i = hit.index; i < Math.min(lines.length, hit.index + 6) && !loadedFrom; i++)
        loadedFrom = /The class is loaded from (\S+?)(?:!\/\S*)?\s*$/.exec(lines[i]!)?.[1];
      const failedTask =
        [...lines.slice(0, hit.index + 40)]
          .map((l) => /^> Task (:\S*compile\w*Kotlin\w*) FAILED/.exec(l.trim())?.[1])
          .filter(Boolean)
          .pop() ?? log.gradle.failures.find((f) => f.task && /Kotlin/.test(f.task))?.task;
      const gradle = gradleVersionFromLog(log.doc);
      const embedded = gradle ? embeddedKotlinFor(gradle) : undefined;
      const fromGradle =
        loadedFrom !== undefined &&
        /[\\/](?:wrapper[\\/]dists[\\/]gradle-|gradle-[\d.]+[\\/]lib[\\/])/.test(loadedFrom);
      const stdlib = hit.cls?.startsWith("kotlin.") ?? false;
      const buildLogic =
        failedTask !== undefined && /gradle-plugin|plugin:|buildSrc|build-logic/i.test(failedTask);
      const readsUpTo = hit.readsUpTo;
      const maxGradle = readsUpTo ? newestGradleEmbeddingAtMost(readsUpTo) : undefined;
      const evidence: Evidence[] = [
        logEvidence(log.doc, { start: hit.index, end: Math.min(lines.length - 1, hit.index + 2) }),
      ];
      if (loadedFrom)
        evidence.push({
          source: "log",
          file: log.doc.path,
          detail: `Class loaded from ${loadedFrom}`,
        });
      if (failedTask)
        evidence.push({ source: "log", file: log.doc.path, detail: `Failing task: ${failedTask}` });
      if (gradle)
        evidence.push({
          source: "log",
          file: log.doc.path,
          detail: `Gradle ${gradle}${embedded ? ` embeds Kotlin ${embedded}` : ""}`,
        });
      evidence.push(...versionEvidence(ctx, ["kotlin", "react-native", "expo"]));
      const gradleCause = (fromGradle || (stdlib && buildLogic)) && maxGradle;
      const nextSteps = gradleCause
        ? [
            `The newer Kotlin comes from Gradle itself${gradle && embedded ? ` (Gradle ${gradle} embeds Kotlin ${embedded})` : ""}, and ${failedTask ?? "the failing build logic"} is compiled with Kotlin ${hit.compiler}. Use the Gradle version your React Native or Expo template ships (set distributionUrl in android/gradle/wrapper/gradle-wrapper.properties); Gradle ${maxGradle.replace(/\.0$/, ".x")} is the newest whose embedded Kotlin a ${hit.compiler} compiler can read.`,
            `Or upgrade the package that provides ${failedTask ? failedTask.split(":").filter(Boolean)[0] : "that build logic"} to a release compiled with a newer Kotlin. If a newer Android Gradle Plugin is what required the newer Gradle, keep both on the versions your React Native or Expo release documents.`,
          ]
        : [
            `Raise the project's Kotlin version so the compiler can read metadata ${hit.actual}: Kotlin ${previousMinor(hit.actual)} or newer (a compiler reads at most one language release ahead). React Native CLI: kotlinVersion in the ext block of android/build.gradle. Expo: android.kotlinVersion in the expo-build-properties plugin.`,
            `Or keep the current Kotlin and downgrade the dependency that brought ${hit.cls ? `'${hit.cls}'` : "the newer classes"}${loadedFrom ? ` (${loadedFrom.split(/[\\/]/).slice(-3).join("/")})` : ""} to a version built with Kotlin ${hit.compiler.split(".").slice(0, 2).join(".")} or ${readsUpTo ? readsUpTo.split(".").slice(0, 2).join(".") : "older"}.`,
          ];
      out.push(
        finding(this.meta, {
          title: `Kotlin ${hit.compiler} can't read ${hit.cls ? `'${hit.cls}'` : "a dependency"}, compiled with Kotlin ${hit.actual}`,
          severity: "error",
          confidence: "high",
          explanation:
            `The Kotlin compiler in ${failedTask ?? "this build"} is version ${hit.compiler}${readsUpTo ? ` and reads metadata up to ${readsUpTo}` : ""}, but ${hit.cls ? `the class '${hit.cls}'` : "a dependency"} was compiled with Kotlin ${hit.actual}. A Kotlin compiler can read binaries from the next language release at most, so the versions have to be brought closer together.` +
            (gradleCause
              ? ` The class ${fromGradle ? "is loaded from the Gradle distribution" : "is part of the Kotlin standard library, used by build logic"}, so the newer Kotlin comes from the Gradle version, not from an app dependency.`
              : ""),
          evidence,
          nextSteps,
          verification: `\`cd android && ./gradlew ${failedTask ?? "assembleDebug"}\` compiles without the metadata error.`,
        }),
      );
    }
    return out;
  },
};

export const androidLogRules: Rule[] = [
  dependencyResolution,
  agpRequiresNewerJdk,
  unsupportedClassFileVersion,
  gradleVersionTooLow,
  sdkLocationNotFound,
  sdkLicensesNotAccepted,
  aarMetadataCheck,
  duplicateClass,
  manifestMergerFailed,
  nativeMinSdkBelowLibrary,
  jsBundleTaskFailed,
  androidCompileError,
  jvmOptionUnrecognized,
  builtInKotlinConflict,
  ninjaPathTooLong,
  proguardAndroidTxtUnsupported,
  compileSdkNotSpecified,
  kotlinMetadataIncompatible,
];
