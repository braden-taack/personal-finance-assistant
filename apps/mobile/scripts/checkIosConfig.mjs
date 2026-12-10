// Verifies the generated native iOS project carries what the app needs. Run after `npx expo prebuild --platform ios --no-install`.
//   node scripts/checkIosConfig.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../ios", import.meta.url).pathname;
if (!existsSync(root)) { console.error("No ios/ folder: run `npx expo prebuild --platform ios --no-install` first."); process.exit(2); }
const app = readdirSync(root).find((d) => existsSync(join(root, d, "Info.plist")));
if (!app) { console.error("Info.plist not found."); process.exit(2); }
const plist = readFileSync(join(root, app, "Info.plist"), "utf8");
const has = (key, check = () => true) => { const m = plist.match(new RegExp(`<key>${key}</key>\\s*([\\s\\S]*?)(?=<key>|</dict>\\s*</plist>)`)); return !!m && check(m[1]); };

const checks = [
  ["Face ID usage text (NSFaceIDUsageDescription)", has("NSFaceIDUsageDescription", (v) => /Face ID/.test(v))],
  ["Local network usage text, for reaching LM Studio", has("NSLocalNetworkUsageDescription", (v) => /LM Studio/.test(v))],
  ["App Transport Security allows local networking", /NSAllowsLocalNetworking<\/key>\s*<true\/>/.test(plist)],
  ["No blanket ATS exemption (NSAllowsArbitraryLoads)", !/NSAllowsArbitraryLoads<\/key>\s*<true\/>/.test(plist)],
  ["Export compliance declared (ITSAppUsesNonExemptEncryption = false)", has("ITSAppUsesNonExemptEncryption", (v) => /<false\/>/.test(v))],
  ["Display name is Finance Tracker", has("CFBundleDisplayName", (v) => /Finance Tracker/.test(v))],
  ["Supports iPad and iPhone orientations", /UISupportedInterfaceOrientations~ipad/.test(plist)],
];
let bad = 0;
for (const [name, ok] of checks) { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) bad++; }
const pbx = readdirSync(root).filter((d) => d.endsWith(".xcodeproj"));
console.log(`${pbx.length ? "ok  " : "FAIL"} Xcode project generated (${pbx.join(", ") || "none"})`);
process.exit(bad || !pbx.length ? 1 : 0);
