/**
 * Version-sensitive iOS data. Every entry records its source and the date it was checked; update
 * both together. Do not add rows from memory.
 */

/**
 * React Native 0.87 ships its iOS headers in header-only XCFrameworks, so a React Native header
 * imported without its namespace no longer resolves. Observed on 2026-10-20 with React Native 0.87.0
 * (prebuilt core), Xcode 26.6, and a pod in node_modules: both `#import "RCTBridge.h"` and
 * `#import <RCTBridge.h>` fail with "'RCTBridge.h' file not found", and `#import <React/RCTBridge.h>`
 * compiles.
 */
export const RN_NAMESPACED_HEADERS = {
  source: "https://reactnative.dev/blog/2026/08/11/react-native-0.87#headers-breaking-changes",
  lastVerified: "2026-10-20",
  minReactNative: "0.87.0",
  namespace: "React",
};

/**
 * expo-modules-autolinking's precompiled-modules hook broke React header lookup for pods built as
 * frameworks (`useFrameworks`), surfacing as "'React/RCTBridge.h' file not found (in target
 * 'EXUpdates' from project 'Pods')" or "'React/RCTSurfaceTouchHandler.h' file not found" in @expo/ui.
 * Two bugs: a dynamic-framework linkage guard (fixed by #48869) and corrupted HEADER_SEARCH_PATHS
 * (fixed by #48665). Checked on 2026-10-25 by inspecting the published
 * scripts/ios/precompiled_modules.rb: the guard is in 57.0.9 and 56.0.21 and gone in 57.0.10 and
 * 56.0.22; the search-path fix is in 57.0.10+ and 58.x but in no 56.x release up to 56.0.24.
 */
export const EXPO_AUTOLINKING_FRAMEWORK_HEADERS = {
  sources: [
    "https://github.com/expo/expo/issues/48781",
    "https://github.com/expo/expo/issues/48664",
    "https://github.com/expo/expo/pull/48869",
    "https://github.com/expo/expo/pull/48665",
  ],
  lastVerified: "2026-10-25",
  /** First release with both fixes, per SDK major. */
  fixedIn: { 57: "57.0.10" } as Record<number, string>,
  /** SDK majors where only the linkage-guard fix shipped, and from which release. */
  partialFixIn: { 56: "56.0.22" } as Record<number, string>,
  checkedThrough: { 56: "56.0.24" } as Record<number, string>,
};

/**
 * Xcode 27 replaces Simulator.app with DeviceHub.app (com.apple.dt.Devices), so tools that look up
 * the "Simulator" app fail with "Can't determine id of Simulator app". Checked on 2026-10-25:
 * @expo/cli 56.1.27, 57.0.32 and 58.1.15 contain DeviceHub support (expo/expo#46757); 54.0.28 and
 * 55.0.37 (the latest of those lines) don't. EAS CLI fixed it in 24.4.2 (expo/eas-cli#4403).
 */
export const XCODE27_DEVICEHUB = {
  sources: [
    "https://github.com/expo/expo/pull/46757",
    "https://github.com/expo/eas-cli/issues/4403",
    "https://github.com/expo/expo/issues/52063",
  ],
  lastVerified: "2026-10-25",
  expoCliFirstSupportedMajor: 56,
  easCliFixedIn: "24.4.2",
};

/**
 * Under Xcode 27, the "[CP-User] Build ExpoModulesJSI xcframework" phase fails archives with
 * "error: the following command failed with exit code 0 but produced no further output" although
 * the nested build succeeds. Xcode 27 turns a compiler warning on a successful SwiftCompile task
 * into that error line; expo/expo#50587 removed the warning that caused it (changelog entry in
 * expo-modules-jsi 58.0.4+, not in 57.1.1 or 57.1.2; checked 2026-10-25). It came back with
 * expo-modules-jsi 58.0.23 and Xcode 27.1 (expo/expo#54187, closed for a missing reproduction).
 * Checked on 2026-11-30: apple/scripts/build-xcframework.sh is identical in 58.0.23 and 58.0.24,
 * and the 58.0.24 changelog has no fix for it.
 */
export const EXPO_JSI_XCODE27_ARCHIVE = {
  sources: [
    "https://github.com/expo/expo/issues/50482",
    "https://github.com/expo/expo/pull/50587",
    "https://github.com/expo/expo/issues/54187",
  ],
  lastVerified: "2026-11-30",
  fixedIn: "58.0.4",
  notFixedThrough57: "57.1.2",
  regressedIn: "58.0.23",
  regressionCheckedThrough: "58.0.24",
};

/**
 * Precompiled ExpoModulesCore in expo 58.0.8 imports _swift_allocateMetadataPack and
 * _swift_allocateWitnessTablePack from an ExpoModulesJSI that, built with Xcode 27, doesn't export
 * them, so dyld stops the app at launch (expo/expo#51454). Maintainer: fixed by expo/expo#51463;
 * update to expo 58.0.9 and run `npx expo install --fix`.
 */
export const EXPO_SWIFT_PACK_SYMBOLS = {
  sources: ["https://github.com/expo/expo/issues/51454", "https://github.com/expo/expo/pull/51463"],
  lastVerified: "2026-10-25",
  symbols: ["_swift_allocateMetadataPack", "_swift_allocateWitnessTablePack"],
  fixedInExpo: "58.0.9",
};

/**
 * Apps built with the iOS 27 SDK (Xcode 27) must adopt the UIScene life cycle or they fail to
 * launch. React Native 0.88's template and Expo SDK 58's prebuild adopt it; SDK 57 has an opt-in
 * `ios.enableSceneSupport` flag in expo-build-properties. Checked on 2026-10-25.
 */
export const IOS27_UISCENE = {
  sources: [
    "https://reactnative.dev/blog/2026/10/19/react-native-0.88",
    "https://expo.dev/changelog/sdk-58",
    "https://github.com/expo/fyi/blob/main/ios-scene-lifecycle.md",
  ],
  lastVerified: "2026-10-25",
  minReactNative: "0.88.0",
  minExpoSdk: 58,
};

/**
 * Minimum Xcode per Expo SDK ("Support for Android and iOS versions" table, checked on 2026-10-25).
 * Older Xcode versions fail to compile Expo's Swift sources (for example expo-modules-jsi's
 * "type of expression is ambiguous" on Xcode 26.3; expo/expo#48802: "sdk 57 requires xcode 26.4+").
 */
export const EXPO_SDK_MIN_XCODE = {
  sources: ["https://docs.expo.dev/versions/latest/", "https://github.com/expo/expo/issues/48802"],
  lastVerified: "2026-10-25",
  table: { 56: "26.4", 57: "26.4", 58: "26.4" } as Record<number, string>,
};

/**
 * EAS CLI names the iOS scheme and target of a managed project with the `sanitizedName` of the
 * @expo/config-plugins it bundles (55.0.7, checked in eas-cli 27.10.0 by the reporters), which drops
 * every character outside [A-Za-z0-9] (`name.replace(/[\W_]+/g, "")`, read in the published
 * 55.0.7 build on 2026-11-30). Since @expo/config-plugins 58.0.x (expo/expo#49143), prebuild keeps
 * the base letter instead (`ó` → `o`, `ı` → `i`). An SDK 58 app whose name has such a letter fails
 * with "Could not find target 'X' in project.pbxproj" or fastlane's "scheme 'X' does not exist".
 * expo/eas-cli#4802 (open on 2026-11-30) fixes it; the workaround confirmed in expo/eas-cli#4715 is
 * an ASCII `name` with the accented one as the displayed name.
 */
export const EAS_SANITIZED_TARGET_NAME = {
  sources: [
    "https://github.com/expo/eas-cli/issues/4715",
    "https://github.com/expo/eas-cli/issues/4921",
    "https://github.com/expo/eas-cli/pull/4802",
    "https://github.com/expo/expo/pull/49143",
  ],
  lastVerified: "2026-11-30",
  easCliBundledConfigPlugins: "55.0.7",
  changedInExpoSdk: 58,
};

/** EAS CLI's (config-plugins 55.0.7) target name for an app name. */
export function easCliSanitizedName(name: string): string {
  return (
    name
      .replace(/[\W_]+/g, "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "") || "app"
  );
}

/**
 * Two config plugins (expo-sharing's share extension and expo-widgets) each add a group-relative
 * Info.plist with the `xcode` package, which reuses the first file reference with the same path, so
 * both groups list one reference and Xcode 27 refuses the project: "The reference "Info.plist" is a
 * member of more than one group, which is not allowed." (expo/expo#52987). The expo-widgets fix
 * (expo/expo#53206) was merged into a feature branch; checked on 2026-11-30 that the published
 * expo-widgets 58.0.30 still has the old addPbxGroup.
 */
export const XCODE27_SHARED_GROUP_REFERENCE = {
  sources: ["https://github.com/expo/expo/issues/52987", "https://github.com/expo/expo/pull/53206"],
  lastVerified: "2026-11-30",
  checkedExpoWidgets: "58.0.30",
};

/**
 * Compile errors inside a dependency whose cause and fix are known from the issue tracker. Each
 * entry was checked against the published package on the date given.
 */
export const KNOWN_IOS_DEPENDENCY_ERRORS: {
  pkg: string;
  message: RegExp;
  explanation: string;
  steps: string[];
  sources: string[];
  lastVerified: string;
}[] = [
  {
    // expo/expo#53666: the guard checks the Swift compiler (6.4 in both Xcode 27.0 and 27.1), but
    // axisBehavior is only in the iOS 27.1 SDK. Fixed on main by expo/expo#53668 (merged
    // 2026-11-17); checked on 2026-11-30 that expo-dev-launcher 58.1.0 (latest) still has
    // `compiler(>=6.4)`.
    pkg: "expo-dev-launcher",
    message: /cannot find 'axisBehavior' in scope/,
    explanation:
      "expo-dev-launcher calls axisBehavior, an API of the iOS 27.1 SDK, behind a check for the Swift 6.4 compiler. Xcode 27.0 has Swift 6.4 but only the iOS 27.0 SDK, so the check passes and the call doesn't compile (expo/expo#53666). The fix (expo/expo#53668) is merged on main; expo-dev-launcher 58.1.0 doesn't have it yet.",
    steps: [
      "Build with Xcode 27.1 or later, whose iOS 27.1 SDK has axisBehavior (on EAS, pick an Xcode 27.1 image).",
      "Or update expo-dev-launcher (through `npx expo install expo-dev-client`) once a release includes expo/expo#53668.",
    ],
    sources: [
      "https://github.com/expo/expo/issues/53666",
      "https://github.com/expo/expo/pull/53668",
    ],
    lastVerified: "2026-11-30",
  },
  {
    // expo/expo#53481: the vendored sqlite3.h is copied in by `pod install`; a build before it
    // compiles ExpoSQLite against the SDK's sqlite3.h, and the shared Clang module cache keeps it.
    pkg: "expo-sqlite",
    message: /cannot find 'exsqlite3_\w+' in scope/,
    explanation:
      "expo-sqlite's vendored sqlite3.h (which declares the exsqlite3_* functions) is copied into place by `pod install`. A build that ran before `pod install`, for example right after `npm ci`, compiled ExpoSQLite against the iOS SDK's own sqlite3.h, and Xcode's shared module cache keeps that result, so later builds keep failing even after `pod install` (expo/expo#53481). Deleting the project's DerivedData folder doesn't clear the shared module cache.",
    steps: [
      "Run `cd ios && pod install` (Expo: `npx pod-install`).",
      "Delete Xcode's shared module cache: `rm -rf ~/Library/Developer/Xcode/DerivedData/ModuleCache.noindex`, then build again.",
      "In CI, run `pod install` before the first Xcode build.",
    ],
    sources: ["https://github.com/expo/expo/issues/53481"],
    lastVerified: "2026-11-30",
  },
];

/**
 * With Xcode 27.2 (macOS 27.2), AppleScript's `id of app "Simulator"` returns com.apple.dt.Xcode, so
 * @expo/cli's lookup (Simulator first, DeviceHub second) stops with "Device Hub or Simulator is
 * installed but is identified as 'com.apple.dt.Xcode'". Reported with @expo/cli 58.1.18
 * (expo/expo#52721, closed for a missing reproduction without a fix; no fix PR found on 2026-11-05).
 */
export const XCODE272_SIMULATOR_ID = {
  sources: ["https://github.com/expo/expo/issues/52721"],
  lastVerified: "2026-11-05",
  reportedWithExpoCli: "58.1.18",
};
