import * as LocalAuthentication from "expo-local-authentication";
import * as SecureStore from "expo-secure-store";
import type { LockState } from "./lock";

const FLAG = "ft_app_lock";
const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
let unlockedThisRun = false;

const supported = async () => (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync());
const enabled = async () => (await SecureStore.getItemAsync(FLAG)) === "1";

export async function lockStatus(): Promise<LockState> {
  const on = await enabled();
  return { enabled: on, locked: on && !unlockedThisRun, kind: "device", supported: await supported() };
}
export async function unlock(): Promise<void> {
  const r = await LocalAuthentication.authenticateAsync({ promptMessage: "Unlock Finance Tracker", disableDeviceFallback: false });
  if (!r.success) throw new Error("Couldn't verify it's you. Try again.");
  unlockedThisRun = true;
}
export async function lockNow(): Promise<void> {
  unlockedThisRun = false;
}
export async function setDeviceLock(on: boolean): Promise<void> {
  if (on) {
    if (!(await supported())) throw new Error("Set up a screen lock or fingerprint/face on this device first.");
    await unlock(); // prove it works before it can lock you out
  }
  await SecureStore.setItemAsync(FLAG, on ? "1" : "0", OPTS);
  unlockedThisRun = on;
}
export async function setPassphrase(): Promise<void> {
  throw new Error("The passphrase lock is for the browser. On Android, use the device lock.");
}
export const removePassphrase = setPassphrase;
