// Expo's own Metro defaults (monorepo aware), plus two changes.
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// @sentry/react-native looks for Expo Router's old internal store (a guarded require, for route names
// on performance traces, which the app doesn't collect). Expo Router 58 no longer has that file, so
// Metro warned about it on every start; resolve it to nothing, which is what Sentry falls back to.
const MISSING = new Set(["expo-router/build/global-state/router-store"]);
const resolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (MISSING.has(moduleName)) return { type: "empty" };
  return resolveRequest ? resolveRequest(context, moduleName, platform) : context.resolveRequest(context, moduleName, platform);
};

// Run a module the first time something in it is used, not when the file that imports it loads. Otherwise
// opening the app runs nearly the whole bundle (every icon, all of Sentry, each tab) before the first frame.
config.transformer.getTransformOptions = async () => ({ transform: { experimentalImportSupport: true, inlineRequires: true } });

module.exports = config;
