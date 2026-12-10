const { getDefaultConfig } = require("expo/metro-config");

// Expo's default config already understands npm workspaces (it watches the monorepo root and resolves hoisted
// packages). Kept as a file so sharing @ft/core from TypeScript source stays an explicit, documented choice.
module.exports = getDefaultConfig(__dirname);
