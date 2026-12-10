import { useEffect, useState } from "react";
import { money, parseAmount } from "../format";
import { useApp, useLoad } from "../state";
import { Button, Card, Field, Loading, Notice, Row, Screen, Select, Table, Txt } from "../ui/components";

export default function Budget() {
  const { api, meta, bump, refreshMeta } = useApp();
  const [month, setMonth] = useState(meta.thisMonth);
  const [custom, setCustom] = useState("");
  const b = useLoad((a) => a.budget(month), [month]);
  const hist = useLoad((a) => a.budgetHistory(), []);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState("");

  useEffect(() => { if (b.data) setAmounts(Object.fromEntries(b.data.rows.map((r) => [r.category, String(r.amount)]))); }, [b.data]);
  const total = Object.values(amounts).reduce((a, v) => a + (Number.isFinite(parseAmount(v)) ? parseAmount(v) : 0), 0);
  const months = [...new Set([month, ...meta.months])].sort().reverse();
  const validMonth = (m: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

  const save = async () => {
    try {
      await api.saveBudget(month, Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, parseAmount(v)])));
      setMsg({ kind: "success", text: `Saved budget for ${month}.` });
      bump(); void refreshMeta();
    } catch (e) { setMsg({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
  };

  const pivot = (() => {
    if (!hist.data) return [];
    const byMonth = new Map<string, Map<string, number>>();
    for (const r of hist.data.rows) byMonth.set(r.month, (byMonth.get(r.month) ?? new Map()).set(r.category, r.amount));
    return [...byMonth].map(([m, cats]) => ({ month: m, cats, total: [...cats.values()].reduce((a, v) => a + v, 0) })).sort((x, y) => (x.month < y.month ? 1 : -1));
  })();

  return (
    <Screen title="Budget" right={<Row><Select value={month} options={months} onChange={setMonth} width={130} /><Field value={custom} onChangeText={setCustom} placeholder="YYYY-MM" width={110} /><Button small kind="secondary" title="Go" disabled={!validMonth(custom)} onPress={() => { setMonth(custom); setCustom(""); }} /></Row>}>
      {msg ? <Notice kind={msg.kind}>{msg.text}</Notice> : null}
      {!b.data ? <Loading /> : (
        <Card title={`Budget for ${month}`}>
          {b.data.prefilledFrom ? <Notice>No budget saved for {month}. Prefilled from {b.data.prefilledFrom}; saving makes it this month's budget.</Notice> : null}
          <Row style={{ alignItems: "flex-end" }}>
            {b.data.rows.map((r) => <Field key={r.category} label={r.category} width={150} keyboardType="decimal-pad" value={amounts[r.category] ?? ""} onChangeText={(v) => setAmounts({ ...amounts, [r.category]: v })} />)}
          </Row>
          <Row style={{ justifyContent: "space-between" }}>
            <Txt bold style={{ fontSize: 16 }}>Total monthly budget: {money(total)}</Txt>
            <Button title="Save budget for this month" onPress={save} />
          </Row>
        </Card>
      )}

      <Card title="Budget history">
        {!hist.data ? <Loading /> : (
          <Table
            rowKey={(r) => r.month}
            rows={pivot}
            empty="Nothing saved yet."
            columns={[
              { key: "m", title: "Month", width: 80, value: (r) => r.month },
              ...hist.data.categories.map((c) => ({ key: c, title: c, width: 100, align: "right" as const, value: (r: (typeof pivot)[number]) => (r.cats.has(c) ? money(r.cats.get(c)!) : "—") })),
              { key: "t", title: "TOTAL", width: 100, align: "right", value: (r) => money(r.total) },
            ]}
          />
        )}
      </Card>

      <Card title="Copy a month's budget forward">
        <Row style={{ alignItems: "flex-end" }}>
          <Select label="From" value={from} options={meta.months} onChange={setFrom} width={130} />
          <Field label="To (YYYY-MM)" value={to} onChangeText={setTo} width={130} />
          <Button title="Copy" disabled={!from || !validMonth(to)} onPress={async () => {
            const n = await api.copyBudget(from!, to);
            setMsg({ kind: "success", text: `Copied ${n} rows (existing rows in ${to} left untouched).` });
            bump(); void refreshMeta();
          }} />
        </Row>
      </Card>
    </Screen>
  );
}
