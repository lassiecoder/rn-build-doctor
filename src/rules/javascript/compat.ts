/**
 * Version-sensitive JavaScript tooling data. Every entry records its source and the date it was
 * checked; update both together. Do not add rows from memory.
 */

/**
 * The Hermes compiler (hermesc) that compiles release bundles rejects async arrow functions whose
 * rest parameter is a destructuring pattern (`async (...[a, b]) => {}`) with "invalid destructuring
 * target" (meta/hermes#2260, open). babel-preset-expo stopped transforming the pattern when expo/expo
 * #51687 dropped the Hermes v1 fix-up transforms (merged 2026-10-18, babel-preset-expo 58.0.18 per
 * expo/expo#52983). Workaround from the issue: add @babel/plugin-transform-parameters. Checked
 * 2026-11-05: both issues open.
 */
export const HERMES_ASYNC_REST_DESTRUCTURING = {
  sources: [
    "https://github.com/meta/hermes/issues/2260",
    "https://github.com/expo/expo/issues/52983",
    "https://github.com/expo/expo/pull/51687",
  ],
  lastVerified: "2026-11-05",
  message: "invalid destructuring target",
};

/**
 * npm 11 checks package.json `devEngines` "before install, ci, and run commands"; onFail defaults to
 * error, and a packageManager or runtime name other than npm/node fails within npm (npm docs,
 * package.json > devEngines, v11). eas-cli 27.1.0 runs `npm config get userconfig` at the monorepo
 * root in PREPARE_PROJECT when NPM_TOKEN is set, which fails on a pnpm devEngines.packageManager
 * (expo/eas-cli#4779, open on 2026-11-05; the reporter's builds worked with eas-cli 26.0.0).
 */
export const NPM_DEV_ENGINES = {
  sources: [
    "https://docs.npmjs.com/cli/v11/configuring-npm/package-json#devengines",
    "https://github.com/expo/eas-cli/issues/4779",
  ],
  lastVerified: "2026-11-05",
  easCliRegressionIn: "27.1.0",
};

/**
 * Babel's class-features plugins throw "<Feature> are not enabled. Please add `@babel/plugin-…` to
 * your configuration." (@babel/helper-create-class-features-plugin), and @babel/core reports
 * syntax that needs a parser plugin as "Support for the experimental syntax 'x' isn't currently
 * enabled" (missing-plugin-helper.js); both texts checked in the published 7.29 packages on
 * 2026-11-30. @react-native/babel-preset doesn't include the class static block transform
 * (react/react-native#59853); fixed on main by #59854 (merged 2026-11-27), and checked on
 * 2026-11-30 that @react-native/babel-preset 0.88.1 and 0.89.0-rc.3 don't have it.
 */
export const BABEL_MISSING_PLUGIN = {
  sources: [
    "https://babeljs.io/docs/plugins",
    "https://babeljs.io/docs/babel-plugin-transform-class-static-block",
    "https://github.com/react/react-native/issues/59853",
    "https://github.com/react/react-native/pull/59854",
  ],
  lastVerified: "2026-11-30",
  staticBlocksMissingThroughReactNative: "0.89.0-rc.3",
};

/**
 * React Native codegen rejects a NativeModule spec with "<Name>ParserError: Module <X>: <message>"
 * (@react-native/codegen lib/parsers/errors.js). `Record<string, T>` is refused with "Unrecognized
 * generic type 'Record'" (react/react-native#59981); fixed on main by #60079 (merged 2026-11-19),
 * and checked on 2026-11-30 that @react-native/codegen 0.88.1 and 0.89.0-rc.3 don't parse it.
 */
export const RN_CODEGEN_PARSER = {
  sources: [
    "https://reactnative.dev/docs/the-new-architecture/using-codegen",
    "https://github.com/react/react-native/issues/59981",
    "https://github.com/react/react-native/pull/60079",
  ],
  lastVerified: "2026-11-30",
  recordUnsupportedThrough: "0.89.0-rc.3",
};

/**
 * @expo/image-utils caches resized images in a shared folder and reads and writes them in place, so
 * two plugins (or light and dark splash images from the same file) racing on one cache entry read a
 * half-written file and Jimp fails with "Could not find MIME for Buffer <null>" (expo/expo#53644).
 * The atomic-write fix (expo/expo#53182) was open on 2026-11-30.
 */
export const EXPO_IMAGE_CACHE_RACE = {
  sources: ["https://github.com/expo/expo/issues/53644", "https://github.com/expo/expo/pull/53182"],
  lastVerified: "2026-11-30",
};

/**
 * eas-cli reads CI with getenv 1.0.0's boolish, which only accepts true, false, 1 and 0 and throws
 * "GetEnv.NoBoolean: <value> is not a boolean." at startup for anything else, such as Xcode
 * Cloud's CI=TRUE (expo/eas-cli#4978; fix expo/eas-cli#4983 open on 2026-11-30).
 */
export const EAS_CI_BOOLEAN = {
  sources: [
    "https://github.com/expo/eas-cli/issues/4978",
    "https://github.com/expo/eas-cli/pull/4983",
  ],
  lastVerified: "2026-11-30",
};

/**
 * In SDK 55 and later `eas update` requires --environment and uses only the EAS environment's
 * variables, not .env files; a build profile's env in eas.json applies to builds (Expo docs,
 * EAS environment variables > usage and FAQ, checked 2026-11-05).
 */
export const EAS_UPDATE_ENV = {
  sources: [
    "https://docs.expo.dev/eas/environment-variables/usage/",
    "https://docs.expo.dev/eas/environment-variables/faq/",
  ],
  lastVerified: "2026-11-05",
  requiredFromSdk: 55,
};
