export interface LockState {
  enabled: boolean;
  /** True when the app is enabled for locking and is currently locked. */
  locked: boolean;
  /** "passphrase": enforced by the local server (web). "device": Face ID / fingerprint / device passcode (Android). */
  kind: "passphrase" | "device";
  /** Device lock only: whether this device can authenticate at all. */
  supported?: boolean;
}
export declare function lockStatus(): Promise<LockState>;
export declare function unlock(passphrase?: string): Promise<void>;
export declare function lockNow(): Promise<void>;
/** Web: set the passphrase (or change it, with `current`). */
export declare function setPassphrase(passphrase: string, current?: string): Promise<void>;
/** Web: remove the passphrase lock. */
export declare function removePassphrase(current: string): Promise<void>;
/** Android: require device authentication to open the app. */
export declare function setDeviceLock(on: boolean): Promise<void>;
