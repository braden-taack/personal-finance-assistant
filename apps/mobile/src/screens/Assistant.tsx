import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import type { AssistantState } from "@ft/core";
import { useApp, useLoad } from "../state";
import { Button, Card, Field, Loading, Notice, Row, Screen, Table, Txt } from "../ui/components";
import { useTheme } from "../ui/theme";

type Msg = AssistantState["log"][number];

export default function Assistant() {
  const { api, bump, refreshMeta } = useApp();
  const t = useTheme();
  const first = useLoad((a) => a.assistantState(), []);
  const [state, setState] = useState<AssistantState | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<number, boolean>>({});
  const bottom = useRef<ScrollView>(null);

  useEffect(() => { if (first.data) setState(first.data); }, [first.data]);
  const s = state;

  const run = async (label: string, fn: () => Promise<AssistantState>, changed = false) => {
    setErr(null); setBusy(label);
    try {
      setState(await fn());
      if (changed) { bump(); void refreshMeta(); }
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(null);
  };
  const send = () => {
    const q = text.trim();
    if (!q || busy) return;
    setText("");
    setState((cur) => (cur ? { ...cur, log: [...cur.log, { role: "user", content: q }] } : cur)); // show the question right away
    void run("Looking at your data…", () => api.assistantAsk(q));
  };

  return (
    <Screen title="Assistant" right={<Button title="New conversation" kind="secondary" small onPress={() => run("Resetting…", () => api.assistantReset())} />}>
      {!s ? <Loading /> : (
        <>
          <Txt sub small>{s.model ? `${s.model} · temperature 0` : ""}</Txt>
          {s.unavailable ? <Notice kind="error">{s.unavailable}</Notice> : null}
          {err ? <Notice kind="error">{err}</Notice> : null}
          <Txt sub>Ask about your money or ask for changes. It answers only from your database and never changes anything until you approve. Try: “How much did I spend on groceries each month this year?” or “Am I over budget this month?”</Txt>

          {s.log.map((m, i) => <Bubble key={i} m={m} open={!!open[i]} toggle={() => setOpen({ ...open, [i]: !open[i] })} />)}
          {busy ? <Card><Txt sub>{busy}</Txt></Card> : null}

          {s.pending.map((a) => (
            <Card key={a.id} title={`Pending: ${a.summary}`} style={{ borderColor: t.primary }}>
              {a.preview.length ? (
                <Table
                  rowKey={(_r, i) => String(i)}
                  rows={a.preview}
                  columns={Object.keys(a.preview[0]!).map((k) => ({ key: k, title: k, width: 170, value: (r: Record<string, unknown>) => String(r[k] ?? "") }))}
                />
              ) : null}
              {a.rows_affected && a.rows_affected > a.preview.length ? <Txt small sub>Showing {a.preview.length} of {a.rows_affected} rows.</Txt> : null}
              <Row>
                <Button title="Approve" onPress={() => run("Applying…", () => api.assistantApprove(a.id), true)} />
                <Button title="Reject" kind="secondary" onPress={() => run("Rejecting…", () => api.assistantReject(a.id))} />
              </Row>
            </Card>
          ))}

          <Card>
            <Row style={{ alignItems: "flex-end" }}>
              <View style={{ flexGrow: 1, flexBasis: 260 }}><Field label="Ask about your finances" value={text} onChangeText={setText} placeholder="e.g. What did I spend on restaurants last month?" /></View>
              <Button title="Send" onPress={send} disabled={!text.trim() || !!s.unavailable} busy={!!busy} />
            </Row>
          </Card>
        </>
      )}
    </Screen>
  );
}

function Bubble({ m, open, toggle }: { m: Msg; open: boolean; toggle: () => void }) {
  const t = useTheme();
  const mine = m.role === "user";
  return (
    <View style={{ alignSelf: mine ? "flex-end" : "flex-start", maxWidth: "92%", backgroundColor: mine ? t.primary : t.card, borderWidth: mine ? 0 : 1, borderColor: t.line, borderRadius: 14, padding: 12, gap: 6 }}>
      <Txt selectable color={mine ? t.primaryText : t.text}>{m.content}</Txt>
      {m.staged?.length ? <Txt small color={t.warn}>Proposed only. Nothing has changed until you approve it under Pending actions.</Txt> : null}
      {m.events?.length ? <Txt small sub>Checks: {m.events.join(" ")}</Txt> : null}
      {m.ungrounded?.length ? <Notice kind="warn">Couldn't verify these figures against the database: {m.ungrounded.join(", ")}</Notice> : null}
      {m.calls?.length ? (
        <View style={{ gap: 4 }}>
          <Button small kind="secondary" title={`${open ? "Hide" : "Show"} data used (${m.calls.length} tool call${m.calls.length === 1 ? "" : "s"})`} onPress={toggle} />
          {open ? m.calls.map((c, i) => (
            <View key={i} style={{ gap: 2 }}>
              <Txt bold small>{c.name} <Txt small sub>{JSON.stringify(c.args)}</Txt></Txt>
              <Txt small sub selectable style={{ fontFamily: "monospace" }}>{JSON.stringify(c.result, null, 1).slice(0, 4000)}</Txt>
            </View>
          )) : null}
        </View>
      ) : null}
    </View>
  );
}
