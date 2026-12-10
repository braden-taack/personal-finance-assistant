import { useEffect, useState } from "react";
import { View } from "react-native";
import { useApp, useLoad } from "../state";
import { Button, Card, Checkbox, Field, Loading, Notice, Row, Screen, Select, Txt } from "../ui/components";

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

          <Card title="About">
            <Txt sub>Database schema v{meta.schemaVersion}. Data stays on this device; the only network call is to your LM Studio server.</Txt>
          </Card>
        </>
      )}
    </Screen>
  );
}
