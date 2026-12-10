# iOS

The iOS app is the same Expo app as the web and Android builds, plus Apple-specific configuration. It lives on the
`release/ios` branch until you decide to merge it. Everything below marked **needs you** is something only you can do (an Apple
account, a device, a secret). Everything marked **checked here** is verified by `.github/workflows/ios.yml` on every push.

## What's already done (checked here, on Linux)
- The JavaScript bundles for iOS with Hermes (`npx expo export --platform ios`), and `expo-doctor` passes.
- The native project generates (`npx expo prebuild --platform ios`), and `apps/mobile/scripts/checkIosConfig.mjs` confirms the generated
  `Info.plist` carries: the **Face ID** usage text, the **local network** usage text (for LM Studio), App Transport Security
  limited to *local networking* (no blanket exemption), export compliance declared, the app name, and iPad support.
- **Keychain**: secrets and the lock flag use `WHEN_UNLOCKED_THIS_DEVICE_ONLY`: readable only while the phone is unlocked and never
  copied to iCloud Keychain, another device or a backup.
- **Safe areas**: the layout respects the notch/Dynamic Island and the home indicator; iPad uses the sidebar layout at wide widths.
- **LM Studio address**: Settings has a server address. On a phone `localhost` is the phone itself, so enter your computer's
  network address, e.g. `http://192.168.1.20:1234/v1` (see below).

## What it can and can't do on iPhone
| Feature | iPhone |
| --- | --- |
| Data | Stored on the phone (Expo SQLite). Not shared with your computer: see "Sync" |
| Import | CSV through the Files app picker |
| Assistant and categorizing | Through LM Studio on your computer over your network or Tailscale |
| App lock | Face ID / Touch ID / passcode, and again after 30 seconds in the background |
| Plaid | **Not available**: Plaid's secret must never be on a phone, and the bank-login window needs a native SDK. Use CSV import, or connect banks in the web app on your computer |
| Apple's on-device model | **Not built yet** (see below) |

## Needs you, in order
1. **Apple Developer Program** ($99/year) is required for TestFlight and for running on your own iPhone for longer than 7 days.
2. **Choose your bundle identifier**, unique to you (for example `com.yourname.financetracker`). The code uses
   `com.example.financetracker` as a placeholder; set `IOS_BUNDLE_ID` when building (it overrides it).
3. **Build.** Two ways, both fine without owning a Mac:
   - *Expo cloud (EAS)*: `npm i -g eas-cli`, then in `apps/mobile`: `eas login`, `eas credentials` (links your Apple account;
     EAS creates the certificates), `IOS_BUNDLE_ID=com.yourname.financetracker eas build --platform ios --profile preview`.
     Expo's free tier has a limited number of iOS builds a month. The `iOS build (EAS)` GitHub workflow does the same on demand if you add
     the `EXPO_TOKEN` secret and `IOS_BUNDLE_ID` variable.
   - *Your Mac*: `IOS_BUNDLE_ID=... npx expo prebuild --platform ios`, open `apps/mobile/ios/FinanceTracker.xcworkspace` in Xcode, choose your team and run.
4. **TestFlight**: `eas submit --platform ios` (or Xcode's Archive > Distribute), then install from the TestFlight app.
5. **Check on a device** (nothing below has been run on one yet):
   - Face ID prompt appears on launch and after 30 seconds in the background, and a wrong face falls back to the passcode.
   - Import a CSV from Files, then check the Review queue and Dashboard.
   - Settings > LM Studio address: the assistant answers, and the first connection shows iOS's "local network" permission prompt.
   - Rotate and use iPad: layouts, the keyboard covering fields in Planning and Import.

## Reaching LM Studio from the phone
LM Studio must listen on the network (Developer tab: serve on local network). Then either:
- **Same Wi-Fi**: use the computer's address, `http://192.168.x.x:1234/v1`. iOS allows plain HTTP to local-network addresses (that is what
  `NSAllowsLocalNetworking` permits).
- **Tailscale** (away from home): a `100.x.y.z` or `*.ts.net` address is *not* treated as local by iOS, so plain `http://` to it is
  blocked by App Transport Security. Serve LM Studio through Tailscale's HTTPS (`tailscale serve --https=443 localhost:1234`) and enter
  the `https://<machine>.<tailnet>.ts.net/v1` address. This is the supported route; don't loosen ATS globally.

## Moving data between phone and computer: the backup file (decided)
Nothing syncs automatically. Instead, **Settings > Backup and restore** exports everything to one JSON file and restores from one.
- **Export** on the phone opens the share sheet: *Save to Files* (iCloud Drive works), AirDrop it to your Mac, or email it to yourself.
  On the web it downloads `finance-tracker-backup-YYYY-MM-DD.json`.
- **Restore** picks a file, shows what is in it next to what is in the app now, and asks twice before it **replaces** all data. It is all
  or nothing: a damaged, edited or too-new file is rejected before anything changes, and a failure part-way rolls back.
- Included: transactions, categories, budgets, paychecks, banks, import decisions, planning inputs, and a few preferences.
  Not included, on purpose: saved keys, Plaid connections, the app lock, the trained categorization model (retrain after restoring) and
  device-specific settings such as the LM Studio address.
- It is a replace, not a merge: with two devices, whichever you restore last wins, so export from the one that has the newer data.
  A merge could be added later if you want to enter data on both.
- Real-data check: your database exports to a 2 MB file and restores into a fresh database with every row of every table identical.
- iCloud/CloudKit live sync stays out of scope: Expo SQLite can't use CloudKit, so it would need a native module and a conflict policy.

## Apple's on-device model: not built, and why
The plan's idea is Apple's Foundation Models for chat and categorizing with no download. It needs: iOS 26+ and an Apple-Intelligence device,
Xcode to compile a Swift module (React Native has no official binding; a community package exists), and a device to test. None is available
on this Linux machine, so it isn't started. The app is built so it can be added without touching the screens: the assistant and the
categorizer talk to the model through `LlmClient`, and a second implementation can sit beside it. Until then the iPhone uses LM Studio.
