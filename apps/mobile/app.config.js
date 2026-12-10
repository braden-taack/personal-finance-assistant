// Static settings live in app.json. This file only lets the iOS bundle identifier come from the environment, because it must
// be unique to you in Apple's system and isn't something to commit as a real value: set IOS_BUNDLE_ID (for example
// com.yourname.financetracker) before running EAS or prebuild. The placeholder below is only good for local checks.
module.exports = ({ config }) => ({
  ...config,
  ios: { ...config.ios, bundleIdentifier: process.env.IOS_BUNDLE_ID || config.ios.bundleIdentifier },
});
