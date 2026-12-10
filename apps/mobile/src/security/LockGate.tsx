import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Field, Notice, Txt } from "../ui/components";
import { lockNow, lockStatus, unlock, type LockState } from "./lock";
import { onLocked } from "./lockBus";

/** Shows the lock screen instead of the app while the app is locked. Children (and so all data loading) mount only after unlock. */
export default function LockGate({ children }: { children: ReactNode }) {
  const [st, setSt] = useState<LockState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const leftAt = useRef(0);
  const insets = useSafeAreaInsets();

  const refresh = useCallback(() => {
    setErr(null);
    lockStatus().then(setSt, (e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => { refresh(); return onLocked(() => setSt((s) => (s ? { ...s, enabled: true, locked: true } : s))); }, [refresh]);

  // Android: lock again after the app has been in the background for a while
  useEffect(() => {
    if (Platform.OS === "web") return;
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background") leftAt.current = Date.now();
      else if (next === "active" && leftAt.current && Date.now() - leftAt.current > 30_000) void lockNow().then(refresh);
    });
    return () => sub.remove();
  }, [refresh]);

  const doUnlock = useCallback(async () => {
    setBusy(true); setErr(null);
    try { await unlock(pass); setPass(""); refresh(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  }, [pass, refresh]);

  // on a phone the prompt is the whole interaction, so open it straight away
  const asked = useRef(false);
  useEffect(() => {
    if (Platform.OS !== "web" && st?.enabled && st.locked && !asked.current) { asked.current = true; void doUnlock(); }
    if (st && !st.locked) asked.current = false;
  }, [st, doUnlock]);

  if (!st) return (
    <View style={{ flex: 1, padding: 24, paddingTop: 24 + insets.top, justifyContent: "center", gap: 12, maxWidth: 520, alignSelf: "center", width: "100%" }}>
      <Txt bold style={{ fontSize: 22 }}>Finance Tracker</Txt>
      {err ? <><Notice kind="error">{err}</Notice><Button title="Try again" onPress={refresh} /></> : <Txt sub>Connecting…</Txt>}
    </View>
  );
  if (!(st.enabled && st.locked)) return <>{children}</>;
  return (
    <View style={{ flex: 1, padding: 24, paddingTop: 24 + insets.top, paddingBottom: 24 + insets.bottom, justifyContent: "center", gap: 12, maxWidth: 420, alignSelf: "center", width: "100%" }}>
      <Txt bold style={{ fontSize: 22 }}>Finance Tracker is locked</Txt>
      {st.kind === "passphrase" ? <Field label="Passphrase" value={pass} onChangeText={setPass} secureTextEntry onSubmit={doUnlock} /> : <Txt sub>Use your fingerprint, face or device passcode.</Txt>}
      {err ? <Notice kind="error">{err}</Notice> : null}
      <Button title="Unlock" onPress={doUnlock} busy={busy} disabled={st.kind === "passphrase" && !pass} />
    </View>
  );
}
