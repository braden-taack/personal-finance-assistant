import { useEffect, useState } from "react";
import { View } from "react-native";
import { Platform } from "react-native";
import { lockNow, lockStatus, removePassphrase, setDeviceLock, setPassphrase, type LockState } from "../security/lock";
import { useApp, useLoad } from "../state";
import type { categorize } from "@ft/core";
type EngineScore = categorize.EngineScore;
import { Button, Card, Checkbox, Field, Loading, Notice, Row, Screen, Select, Table, Txt } from "../ui/components";

export default function Settings() {
  const { api, meta, bump, refreshMeta } = useApp();
  const s = useLoad((a) => a.settings(), []);
  const [model, setModel] = useState<string | null>(null);
  const [parallel, setParallel] = useState("4");
  const [msg, setMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [newCat, setNewCat] = useState("");
  const [newSavings, setNewSavings] = useState(false);
  const [rename, setRename] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const sec = useLoad((a) => a.secretStatus(), []);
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

  useEffect(() => { if (s.data) { setModel(s.data.llmModel); setParallel(String(s.data.llmParallel)); } }, [s.data]);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); setMsg({ kind: "success", text: ok }); bump(); await refreshMeta(); }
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
            <Row style={{ alignItems: "flex-end" }}>
              <Select label="Model" value={model} options={modelOptions} onChange={setModel} width={300} />
              <Field label="Parallel requests" value={parallel} onChangeText={setParallel} keyboardType="numeric" width={130} />
              <Button title="Save" onPress={() => act(() => api.saveLlmSettings({ llmModel: model ?? undefined, llmParallel: Number(parallel) || 1 }), "Saved LLM settings.")} />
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

          <Card title="About">
            <Txt sub>Database schema v{meta.schemaVersion}. Data stays on this device; the only network call is to your LM Studio server.</Txt>
          </Card>
        </>
      )}
    </Screen>
  );
}
