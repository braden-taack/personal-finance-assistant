import { useState } from "react";
import { View } from "react-native";
import { money } from "../format";
import { useApp, useLoad } from "../state";
import { Button, Card, Loading, Notice, Row, Screen, Select, Txt } from "../ui/components";

export default function Review() {
  const { api, meta, bump, refreshMeta } = useApp();
  const q = useLoad((a) => a.reviewQueue(), []);
  const [choice, setChoice] = useState<Record<number, string>>({});
  const [msg, setMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const retrain = async () => {
    setBusy(true);
    try {
      const m = await api.retrain();
      setMsg({ kind: "success", text: `Retrained on ${m.rows} rows across ${m.categories} categories${m.cv_accuracy != null ? ` (cross-validated accuracy ${(m.cv_accuracy * 100).toFixed(0)}%)` : ""}.` });
      bump();
    } catch (e) { setMsg({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
    setBusy(false);
  };

  return (
    <Screen title="Review queue" right={<Button title="Retrain model" kind="secondary" busy={busy} onPress={retrain} />}>
      {msg ? <Notice kind={msg.kind}>{msg.text}</Notice> : null}
      {!q.data ? <Loading /> : q.data.length === 0 ? <Notice kind="success">Nothing to review 🎉</Notice> : (
        <>
          <Txt sub>{q.data.length} item(s). Labels you confirm here become training data. After labeling a batch, retrain the model.</Txt>
          {q.data.map((r) => {
            const guess = r.category && meta.categories.includes(r.category) ? r.category : null;
            const src = r.cat_source === "llm" ? "LLM" : r.cat_source === "ml" ? "ML model" : r.cat_source;
            const value = choice[r.id] ?? guess;
            return (
              <Card key={r.id}>
                <Row style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                  <View style={{ flexGrow: 1, flexBasis: 240, gap: 2 }}>
                    <Txt bold>{r.description}</Txt>
                    <Txt sub small>{r.date} · {r.bank ?? "—"} · {money(r.amount)}</Txt>
                    <Txt sub small>Best guess: {guess ?? "—"}{guess && r.cat_confidence != null ? ` (${src}, ${Math.round(r.cat_confidence * 100)}%)` : ""}</Txt>
                  </View>
                  <Row style={{ alignItems: "center" }}>
                    <Select value={value} options={meta.categories} onChange={(v) => setChoice({ ...choice, [r.id]: v })} width={190} />
                    <Button small title="Save" disabled={!value} onPress={async () => { await api.setCategory(r.id, value!); bump(); }} />
                  </Row>
                </Row>
              </Card>
            );
          })}
        </>
      )}
    </Screen>
  );
}
