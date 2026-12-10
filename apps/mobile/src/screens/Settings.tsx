import { useEffect, useState } from "react";
import { View } from "react-native";
import { Platform } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { saveBackupFile } from "../backup/saveBackup";
import { openPlaidLink } from "../plaid/openLink";
import { lockNow, lockStatus, removePassphrase, setDeviceLock, setPassphrase, type LockState } from "../security/lock";
import { useApp, useLoad } from "../state";
import type { backup as backupNs, categorize } from "@ft/core";
type BackupSummary = backupNs.BackupSummary;
type EngineScore = categorize.EngineScore;
import { Button, Card, Checkbox, Field, Loading, Notice, Row, Screen, Select, Table, Txt } from "../ui/components";

export default function Settings() {
  const { api, meta, bump, refreshMeta } = useApp();
  const s = useLoad((a) => a.settings(), []);
  const [model, setModel] = useState<string | null>(null);
  const [parallel, setParallel] = useState("4");
  const [llmUrl, setLlmUrl] = useState("");
  const [msg, setMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [newCat, setNewCat] = useState("");
  const [newSavings, setNewSavings] = useState(false);
  const [rename, setRename] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const sec = useLoad((a) => a.secretStatus(), []);
  const [bk, setBk] = useState<{ text: string; name: string; backup: BackupSummary; current: BackupSummary } | null>(null);
  const [bkConfirm, setBkConfirm] = useState(false);
  const [bkBusy, setBkBusy] = useState<string | null>(null);
  const pl = useLoad((a) => a.plaidStatus(), []);
  const [plId, setPlId] = useState("");
  const [plSecret, setPlSecret] = useState("");
  const [plBusy, setPlBusy] = useState<string | null>(null);
  const [plConfirm, setPlConfirm] = useState<string | null>(null);
  const [lock, setLock] = useState<LockState | null>(null);
  const [newPass, setNewPass] = useState("");
  const [confirmPass, setConfirmPass] = useState("");
  const [curPass, setCurPass] = useState("");
  const [apiKey, setApiKey] = useState("");
  useEffect(() => { void lockStatus().then(setLock, () => undefined); }, []);
  const refreshLock = () => void lockStatus().then(setLock, () => undefined);
  const cz = useLoad((a) => a.categorizerSettings(), []);
  const [engine, setEngine] = useState<string | null>(null);
  const [threshold, setThreshold] = useState("0.9");
  const [decUrl, setDecUrl] = useState("");
  const [decOn, setDecOn] = useState(false);
  const [scores, setScores] = useState<{ labeledRows: number; threshold: number; scores: EngineScore[] } | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => { if (cz.data) { setEngine(cz.data.engines.find((e) => e.id === cz.data!.engine)?.label ?? null); setThreshold(String(cz.data.threshold)); setDecUrl(cz.data.decisionUrl); setDecOn(cz.data.decisionEnabled); } }, [cz.data]);

  useEffect(() => { if (s.data) { setModel(s.data.llmModel); setParallel(String(s.data.llmParallel)); setLlmUrl(s.data.llmUrl); } }, [s.data]);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); if (ok) setMsg({ kind: "success", text: ok }); bump(); await refreshMeta(); } // an empty ok means fn set its own message
    catch (e) { setMsg({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
  };
  const d = s.data;
  const modelOptions = d ? [...new Set([d.llmModel, ...d.models.map((m) => m.id)])] : [];

  return (
    <Screen title="Settings">
      {msg ? <Notice kind={msg.kind}>{msg.text}</Notice> : null}
      {!d ? <Loading /> : (
        <>
          <Card title="LM Studio (categorization fallback)">
            <Txt>{d.llmReachable ? `🟢 Reachable at ${d.llmUrl}` : `🔴 Not reachable at ${d.llmUrl}. Rows the model is unsure about go to the review queue instead.`}</Txt>
            <Field label="Server address (on a phone: your computer's network address, not localhost)" value={llmUrl} onChangeText={setLlmUrl} placeholder="http://192.168.1.20:1234/v1" />
            <Row style={{ alignItems: "flex-end" }}>
              <Select label="Model" value={model} options={modelOptions} onChange={setModel} width={300} />
              <Field label="Parallel requests" value={parallel} onChangeText={setParallel} keyboardType="numeric" width={130} />
              <Button title="Save" onPress={() => act(() => api.saveLlmSettings({ llmModel: model ?? undefined, llmParallel: Number(parallel) || 1, llmUrl }), "Saved LLM settings.")} />
            </Row>
            <Txt small sub>If the chosen model isn't offered by the server, whichever model is loaded is used. LM Studio only runs requests in parallel when its "Max Concurrent Predictions" is above 1.</Txt>
          </Card>

          {cz.data ? (
            <Card title="How rows get categorized">
              <Txt small sub>Each imported row goes through: savings-transfer rules, then the engine below, then LM Studio, then your review queue. A guess is accepted without review only at or above the threshold.</Txt>
              <Row style={{ alignItems: "flex-end" }}>
                <Select label="Engine" value={engine} options={cz.data.engines.map((e) => e.label)} onChange={setEngine} width={420} />
                <Field label="Auto-accept threshold (0–1)" value={threshold} onChangeText={setThreshold} keyboardType="decimal-pad" width={170} />
              </Row>
              <Checkbox value={decOn} onChange={setDecOn} label="Allow the external decision model (off by default)" />
              <Field label="Decision model URL (POST {text, labels} → {probabilities})" value={decUrl} onChangeText={setDecUrl} placeholder="http://localhost:9000/classify" />
              {decOn ? <Notice kind="warn">With this on and the decision-model engine chosen, each transaction description is sent to that URL. A hosted service means the text leaves this computer. Test it on your own history before relying on it.</Notice> : null}
              <Row>
                <Button title="Save" onPress={() => act(() => api.saveCategorizerSettings({ engine: (cz.data!.engines.find((e) => e.label === engine)?.id ?? "logreg") as never, threshold: Number(threshold), decisionUrl: decUrl, decisionEnabled: decOn }), "Saved categorization settings.")} />
                <Button title="Test on my history" kind="secondary" busy={testing} onPress={async () => {
                  setTesting(true);
                  await act(async () => { setScores(await api.evaluateCategorizers({ includeDecision: decOn })); }, "Test finished. Scores are on held-out rows (every fifth labeled row) only.");
                  setTesting(false);
                }} />
              </Row>
              {scores ? (
                <>
                  <Txt small sub>{scores.labeledRows} labeled rows; threshold {scores.threshold}. “Right when auto-accepted” is the number to watch.</Txt>
                  <Table
                    rowKey={(r) => r.engine}
                    rows={scores.scores}
                    columns={[
                      { key: "e", title: "Engine", width: 150, value: (r) => r.engine },
                      { key: "a", title: "Top guess right", width: 120, align: "right", value: (r) => `${(r.accuracy * 100).toFixed(1)}%` },
                      { key: "r", title: "Auto-accepted", width: 120, align: "right", value: (r) => `${(r.autoAcceptRate * 100).toFixed(1)}%` },
                      { key: "q", title: "Right when auto-accepted", width: 170, align: "right", value: (r) => (r.autoAcceptAccuracy == null ? "n/a" : `${(r.autoAcceptAccuracy * 100).toFixed(1)}%`) },
                    ]}
                  />
                </>
              ) : null}
            </Card>
          ) : null}

          <Card title="Categorization model">
            <Txt>{d.hasModel ? "A trained model is saved." : "No model trained yet. It needs about 20 labeled rows across two or more categories."}</Txt>
            <Row><Button title="Retrain now" busy={busy} onPress={async () => {
              setBusy(true);
              await act(async () => { const m = await api.retrain(); setMsg({ kind: "success", text: `Retrained on ${m.rows} rows, ${m.categories} categories${m.cv_accuracy != null ? `, cross-validated accuracy ${(m.cv_accuracy * 100).toFixed(0)}%` : ""}.` }); }, "");
              setBusy(false);
            }} /></Row>
          </Card>

          <Card title="Categories">
            {d.categoryRows.filter((c) => c.kind === "expense").map((c) => (
              <Row key={c.name} style={{ justifyContent: "space-between", opacity: c.active ? 1 : 0.5 }}>
                <View style={{ minWidth: 170 }}><Txt bold>{c.name}{c.active ? "" : " (inactive)"}</Txt></View>
                <Checkbox value={!!c.is_savings} onChange={(v) => act(() => api.setCategorySavings(c.name, v), `${c.name} ${v ? "is" : "is not"} a savings category.`)} label="Savings" />
                <Field value={rename[c.name] ?? ""} onChangeText={(v) => setRename({ ...rename, [c.name]: v })} placeholder="Rename to…" width={150} />
                <Button small kind="secondary" title="Rename" disabled={!(rename[c.name] ?? "").trim()} onPress={() => act(() => api.renameCategory(c.name, rename[c.name]!.trim()), `Renamed ${c.name}.`)} />
                {c.active ? <Button small kind="secondary" title="Deactivate" onPress={() => act(() => api.deactivateCategory(c.name), `${c.name} deactivated.`)} /> : null}
              </Row>
            ))}
            <Row style={{ alignItems: "flex-end" }}>
              <Field label="New category" value={newCat} onChangeText={setNewCat} width={200} />
              <Checkbox value={newSavings} onChange={setNewSavings} label="Savings" />
              <Button title="Add" disabled={!newCat.trim()} onPress={() => act(async () => { await api.addCategory(newCat, newSavings); setNewCat(""); }, "Category added.")} />
            </Row>
            <Txt small sub>Renaming updates existing transactions and budgets. After renaming or relabeling, retrain the model.</Txt>
          </Card>

          <Card title="Banks (CSV import settings)">
            {d.banks.map((b) => (
              <View key={b.name} style={{ gap: 4, paddingVertical: 4 }}>
                <Row style={{ justifyContent: "space-between" }}>
                  <Txt bold>{b.name}</Txt>
                  <Checkbox value={b.charges_negative} onChange={(v) => act(() => api.saveBank(b.name, b.mapping, v), `${b.name}: charges are ${v ? "negative" : "positive"}.`)} label="Exports charges as negative numbers" />
                </Row>
                <Txt small sub>{Object.entries(b.mapping).filter(([, v]) => v).map(([k, v]) => `${k} → ${v}`).join(" · ") || "No saved mapping"}</Txt>
              </View>
            ))}
            <Txt small sub>Column mappings are saved from the Import screen ("Remember this mapping").</Txt>
          </Card>

          <Card title="Backup and restore">
            <Txt small sub>One file with all your transactions, budgets, paychecks, categories and planning inputs. Use it to keep a copy, or to move your data between this device and another (for example your computer and your phone). It does not include saved keys, Plaid connections, the app lock or the trained categorization model; retrain the model after restoring.</Txt>
            <Row>
              <Button title="Export backup" busy={bkBusy === "export"} onPress={async () => {
                setBkBusy("export");
                await act(async () => { const b = await api.exportBackup(); setMsg({ kind: "success", text: await saveBackupFile(b.filename, b.text) }); }, "");
                setBkBusy(null);
              }} />
              <Button title="Restore from a backup…" kind="secondary" busy={bkBusy === "pick"} onPress={async () => {
                setBkBusy("pick");
                await act(async () => {
                  const r = await DocumentPicker.getDocumentAsync({ type: ["application/json", "text/plain", "*/*"], copyToCacheDirectory: true });
                  if (r.canceled || !r.assets[0]) return;
                  const text = await (await fetch(r.assets[0].uri)).text();
                  setBk({ text, name: r.assets[0].name, ...(await api.previewBackup(text)) });
                  setBkConfirm(false);
                }, "");
                setBkBusy(null);
              }} />
            </Row>
            {bk ? (
              <View style={{ gap: 8 }}>
                <Txt bold>{bk.name}</Txt>
                <Txt small sub>Written {bk.backup.exportedAt.slice(0, 16).replace("T", " ")} · database schema v{bk.backup.schemaVersion}</Txt>
                <Table
                  rowKey={(r: { k: string; name: string; file: string; now: string }) => r.k}
                  rows={[
                    { k: "t", name: "Transactions", file: String(bk.backup.transactions.count), now: String(bk.current.transactions.count) },
                    { k: "d", name: "Date range", file: `${bk.backup.transactions.firstDate ?? "—"} to ${bk.backup.transactions.lastDate ?? "—"}`, now: `${bk.current.transactions.firstDate ?? "—"} to ${bk.current.transactions.lastDate ?? "—"}` },
                    { k: "b", name: "Budget rows", file: String(bk.backup.counts.budgets), now: String(bk.current.counts.budgets) },
                    { k: "p", name: "Paycheck lines", file: String(bk.backup.counts.paychecks), now: String(bk.current.counts.paychecks) },
                  ]}
                  columns={[{ key: "n", title: "", width: 140, value: (r) => r.name }, { key: "f", title: "In the backup", width: 210, value: (r) => r.file }, { key: "c", title: "In the app now", width: 210, value: (r) => r.now }]}
                />
                <Notice kind="warn">Restoring replaces everything above in this app with the backup. It is all or nothing: if anything is wrong, nothing changes. Export the current data first if you might want it.</Notice>
                <Row>
                  {bkConfirm ? (
                    <Button kind="danger" title={`Yes, replace my ${bk.current.transactions.count} transactions`} busy={bkBusy === "restore"} onPress={async () => {
                      setBkBusy("restore");
                      await act(async () => { const r = await api.restoreBackup(bk.text); setBk(null); setBkConfirm(false); setMsg({ kind: "success", text: `Restored ${r.counts.transactions} transactions, ${r.counts.budgets} budget rows and ${r.counts.paychecks} paycheck lines. Next, retrain the categorization model.` }); }, "");
                      setBkBusy(null);
                    }} />
                  ) : <Button kind="danger" title="Replace my data with this backup" onPress={() => setBkConfirm(true)} />}
                  <Button kind="secondary" title="Cancel" onPress={() => { setBk(null); setBkConfirm(false); }} />
                </Row>
              </View>
            ) : null}
          </Card>

          <Card title="Security">
            {Platform.OS === "web" ? (
              <>
                <Txt>{lock?.enabled ? "🔒 A passphrase protects this app. Your saved keys are encrypted with it." : "No app lock. Anyone who can open this page on this computer can see your finances."}</Txt>
                <Row style={{ alignItems: "flex-end" }}>
                  {lock?.enabled ? <Field label="Current passphrase" value={curPass} onChangeText={setCurPass} secureTextEntry width={200} /> : null}
                  <Field label={lock?.enabled ? "New passphrase (8+ characters)" : "Passphrase (8+ characters)"} value={newPass} onChangeText={setNewPass} secureTextEntry width={220} />
                  <Field label="Repeat it" value={confirmPass} onChangeText={setConfirmPass} secureTextEntry width={200} />
                  <Button title={lock?.enabled ? "Change passphrase" : "Turn on lock"} disabled={newPass.length < 8 || (lock?.enabled === true && !curPass)} onPress={() => act(async () => {
                    if (newPass !== confirmPass) throw new Error("The two passphrases don't match.");
                    await setPassphrase(newPass, curPass || undefined);
                    setNewPass(""); setConfirmPass(""); setCurPass(""); refreshLock();
                  }, lock?.enabled ? "Passphrase changed." : "App lock is on. It locks after 15 minutes idle.")} />
                </Row>
                {lock?.enabled ? (
                  <Row>
                    <Button kind="secondary" title="Lock now" onPress={() => void lockNow()} />
                    <Button kind="danger" title="Remove lock" disabled={!curPass} onPress={() => act(async () => { await removePassphrase(curPass); setCurPass(""); refreshLock(); }, "App lock removed.")} />
                  </Row>
                ) : null}
                <Txt small sub>The lock is enforced by the local server, not just the page: until you unlock, it refuses every request. There is no way to recover a forgotten passphrase except removing the lock files in the data folder (which also loses the saved keys).</Txt>
              </>
            ) : (
              <>
                <Checkbox value={!!lock?.enabled} disabled={lock?.supported === false} onChange={(v) => act(async () => { await setDeviceLock(v); refreshLock(); }, v ? "Device lock is on." : "Device lock is off.")} label="Require fingerprint, face or device passcode to open the app" />
                {lock?.supported === false ? <Notice kind="warn">Set up a screen lock on this device to use this.</Notice> : null}
                <Txt small sub>The app locks again after 30 seconds in the background.</Txt>
              </>
            )}
            <Txt bold>Saved keys</Txt>
            {sec.data && !sec.data.available ? <Txt sub>Secure storage isn't available here.</Txt> : (
              <Row style={{ alignItems: "flex-end" }}>
                <Field label={`Decision model API key ${sec.data?.set.decision_api_key ? "(saved)" : "(not set)"}`} value={apiKey} onChangeText={setApiKey} secureTextEntry width={300} />
                <Button title="Save key" disabled={!apiKey.trim()} onPress={() => act(async () => { await api.saveSecret("decision_api_key", apiKey); setApiKey(""); }, "Key saved.")} />
                <Button kind="secondary" title="Clear" disabled={!sec.data?.set.decision_api_key} onPress={() => act(() => api.clearSecret("decision_api_key"), "Key cleared.")} />
              </Row>
            )}
            <Txt small sub>Keys are kept apart from your transactions (never in the database, a backup or a log) and are never shown again after saving.</Txt>
          </Card>

          {pl.data?.available ? (
            <Card title="Bank connections with Plaid (optional)">
              <Txt small sub>Off by default. When it is off, no Plaid code runs and nothing is sent to Plaid. CSV import keeps working either way. Plaid's secret and your bank access tokens are kept in the encrypted key store on this computer, never in your transaction database.</Txt>
              <Checkbox value={pl.data.enabled} onChange={(v) => act(() => api.plaidConfigure({ enabled: v }), v ? "Plaid is on." : "Plaid is off.")} label="Turn on Plaid" />
              {pl.data.enabled ? (
                <>
                  <Notice kind="warn">Plaid bills each connected bank (Item) monthly while its token is valid, even if you never sync. Disconnecting a bank below ends that. Production access is a separate application with Plaid.</Notice>
                  <Row style={{ alignItems: "flex-end" }}>
                    <Select label="Environment" value={pl.data.env} options={["sandbox", "production"]} width={140} onChange={(v) => act(() => api.plaidConfigure({ env: v as "sandbox" | "production" }), `Plaid environment: ${v}.`)} />
                    <Field label={`Client id ${pl.data.keysSet.clientId ? "(saved)" : "(not set)"}`} value={plId} onChangeText={setPlId} secureTextEntry width={240} />
                    <Field label={`Secret ${pl.data.keysSet.secret ? "(saved)" : "(not set)"}`} value={plSecret} onChangeText={setPlSecret} secureTextEntry width={240} />
                    <Button title="Save keys" disabled={!plId.trim() && !plSecret.trim()} onPress={() => act(async () => { if (plId.trim()) await api.saveSecret("plaid_client_id", plId); if (plSecret.trim()) await api.saveSecret("plaid_secret", plSecret); setPlId(""); setPlSecret(""); }, "Plaid keys saved.")} />
                  </Row>
                  {Platform.OS === "web" ? (
                    <Row><Button title="Connect a bank" busy={plBusy === "connect"} disabled={!pl.data.keysSet.clientId || !pl.data.keysSet.secret} onPress={async () => {
                      setPlBusy("connect");
                      await act(async () => {
                        const { linkToken } = await api.plaidLinkToken();
                        const r = await openPlaidLink(linkToken);
                        if (r) await api.plaidConnect(r);
                      }, "Bank connected. Choose which of your banks each account belongs to, then sync.");
                      setPlBusy(null);
                    }} /></Row>
                  ) : <Txt sub>Connect banks from the web app on your computer.</Txt>}
                  {pl.data.items.map((it) => (
                    <View key={it.itemId} style={{ gap: 6, paddingVertical: 6 }}>
                      <Row style={{ justifyContent: "space-between" }}>
                        <Txt bold>{it.institution} <Txt sub small>{it.lastSync ? `last synced ${it.lastSync}` : "not synced yet"}</Txt></Txt>
                        <Row>
                          <Button small title="Sync now" busy={plBusy === it.itemId} onPress={async () => {
                            setPlBusy(it.itemId);
                            await act(async () => { const r = (await api.plaidSync(it.itemId))[0]!; setMsg({ kind: "success", text: `${r.institution}: ${r.added} new, ${r.modified} changed, ${r.removed} removed, ${r.skippedDuplicates} already had, ${r.needsReview} need review.${r.skippedPendingOrForeign ? ` ${r.skippedPendingOrForeign} pending or non-USD skipped.` : ""}` }); }, "");
                            setPlBusy(null);
                          }} />
                          {plConfirm === it.itemId ? (
                            <>
                              <Button small kind="danger" title="Really disconnect" onPress={() => { setPlConfirm(null); void act(() => api.plaidDisconnect(it.itemId), `${it.institution} disconnected. Imported transactions were kept.`); }} />
                              <Button small kind="secondary" title="Cancel" onPress={() => setPlConfirm(null)} />
                            </>
                          ) : <Button small kind="secondary" title="Disconnect" onPress={() => setPlConfirm(it.itemId)} />}
                        </Row>
                      </Row>
                      {it.accounts.map((a) => (
                        <Row key={a.id} style={{ alignItems: "center" }}>
                          <View style={{ minWidth: 240 }}><Txt small>{a.name}{a.mask ? ` ···${a.mask}` : ""}</Txt></View>
                          <Select value={a.bank} options={meta.banks} allowClear placeholder="Bank for these rows…" width={190} onChange={(v) => act(() => api.plaidSetAccountBank(it.itemId, a.id, v || null), "Saved.")} />
                        </Row>
                      ))}
                    </View>
                  ))}
                </>
              ) : null}
            </Card>
          ) : null}

          <Card title="About">
            <Txt sub>Database schema v{meta.schemaVersion}. Data stays on this device; the only network call is to your LM Studio server.</Txt>
          </Card>
        </>
      )}
    </Screen>
  );
}
