/** SecretStore over the Android Keystore (expo-secure-store). Not covered by automated tests: it needs a device. */
import * as SecureStore from "expo-secure-store";
import type { SecretStore } from "@ft/core";

const INDEX = "ft_secret_names";
/** iOS Keychain: readable only while the device is unlocked, and never copied to iCloud Keychain or another device or backup. */
const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const key = (n: string) => `ft_secret_${n}`;

export class SecureStoreSecrets implements SecretStore {
  async names(): Promise<string[]> {
    try { return JSON.parse((await SecureStore.getItemAsync(INDEX)) ?? "[]") as string[]; } catch { return []; }
  }
  async get(name: string) { return SecureStore.getItemAsync(key(name)); }
  async set(name: string, value: string) {
    await SecureStore.setItemAsync(key(name), value, OPTS);
    const names = new Set(await this.names());
    names.add(name);
    await SecureStore.setItemAsync(INDEX, JSON.stringify([...names].sort()), OPTS);
  }
  async delete(name: string) {
    await SecureStore.deleteItemAsync(key(name));
    await SecureStore.setItemAsync(INDEX, JSON.stringify((await this.names()).filter((n) => n !== name)), OPTS);
  }
}
