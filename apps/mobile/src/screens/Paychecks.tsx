import { useEffect, useState } from "react";
import { paycheckTotals, type PaycheckPeriodName } from "@ft/core";
import { money, parseAmount } from "../format";
import { useApp, useLoad } from "../state";
import { Button, Card, Field, Loading, Notice, Row, Screen, Select, Txt } from "../ui/components";

const LABEL: Record<PaycheckPeriodName, string> = { mid: "Mid Month Paycheck", end: "End of Month Paycheck", commission: "Commission Paycheck" };
type Line = { category: string; subcategory: string; amount: string };

export default function Paychecks() {
  const { api, meta, bump, refreshMeta } = useApp();
  const [month, setMonth] = useState(meta.thisMonth);
  const [custom, setCustom] = useState("");
  const p = useLoad((a) => a.paychecks(month), [month]);
  const [periods, setPeriods] = useState<Array<{ period: PaycheckPeriodName; lines: Line[] }>>([]);
  const [msg, setMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState("");

  useEffect(() => {
    if (p.data) setPeriods(p.data.periods.map((x) => ({ period: x.period, lines: x.lines.map((l) => ({ category: l.category, subcategory: l.subcategory, amount: String(l.amount) })) })));
  }, [p.data]);
  const months = [...new Set([month, ...meta.months])].sort().reverse();
  const valid = (m: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
  const edit = (pi: number, li: number, patch: Partial<Line>) => setPeriods(periods.map((x, i) => (i !== pi ? x : { ...x, lines: x.lines.map((l, j) => (j === li ? { ...l, ...patch } : l)) })));

  const save = async () => {
    try {
      await api.savePaychecks(month, periods.flatMap((x) => x.lines.map((l) => ({ period: x.period, category: l.category.trim(), subcategory: l.subcategory.trim(), amount: parseAmount(l.amount) || 0 }))));
      setMsg({ kind: "success", text: `Saved paychecks for ${month}.` });
      bump(); void refreshMeta();
    } catch (e) { setMsg({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
  };

  return (
    <Screen title="Paychecks" right={<Row><Select value={month} options={months} onChange={setMonth} width={130} /><Field value={custom} onChangeText={setCustom} placeholder="YYYY-MM" width={110} /><Button small kind="secondary" title="Go" disabled={!valid(custom)} onPress={() => { setMonth(custom); setCustom(""); }} /></Row>}>
      <Txt sub>Two regular paychecks per month plus an optional commission paycheck (all 0 until you fill it). A month without saved paychecks uses the most recent earlier month. Put a commission in the Income / Commission line of the Commission Paycheck and enter its taxes; that paycheck is not carried forward to later months.</Txt>
      {msg ? <Notice kind={msg.kind}>{msg.text}</Notice> : null}
      {!p.data ? <Loading /> : (
        <>
          {p.data.prefilledFrom ? <Notice>No paychecks saved for {month}. Prefilled from {p.data.prefilledFrom}; saving makes them this month's paychecks.</Notice> : null}
          {periods.map((x, pi) => {
            const totals = paycheckTotals(x.lines.map((l) => ({ category: l.category, subcategory: l.subcategory, amount: parseAmount(l.amount) || 0 })));
            return (
              <Card key={x.period} title={LABEL[x.period]}>
                {x.lines.map((l, li) => (
                  <Row key={li} style={{ alignItems: "flex-end" }} wrap>
                    <Field label={li === 0 ? "Category" : undefined} value={l.category} onChangeText={(v) => edit(pi, li, { category: v })} width={140} />
                    <Field label={li === 0 ? "Subcategory" : undefined} value={l.subcategory} onChangeText={(v) => edit(pi, li, { subcategory: v })} width={150} />
                    <Field label={li === 0 ? "Amount" : undefined} value={l.amount} onChangeText={(v) => edit(pi, li, { amount: v })} keyboardType="decimal-pad" width={110} />
                    <Button small kind="secondary" title="✕" onPress={() => setPeriods(periods.map((y, i) => (i === pi ? { ...y, lines: y.lines.filter((_, j) => j !== li) } : y)))} />
                  </Row>
                ))}
                <Row style={{ justifyContent: "space-between" }}>
                  <Button small kind="secondary" title="+ Add line" onPress={() => setPeriods(periods.map((y, i) => (i === pi ? { ...y, lines: [...y.lines, { category: "Other", subcategory: "", amount: "0" }] } : y)))} />
                  <Txt bold>Take-home {money(totals.take_home)} · Gross {money(totals.gross)} · Taxes {money(totals.taxes)}</Txt>
                </Row>
              </Card>
            );
          })}
          <Row><Button title="Save paychecks for this month" onPress={save} /></Row>
        </>
      )}
      <Card title="Copy a month's paychecks forward">
        <Row style={{ alignItems: "flex-end" }}>
          <Select label="From" value={from} options={meta.months} onChange={setFrom} width={130} />
          <Field label="To (YYYY-MM)" value={to} onChangeText={setTo} width={130} />
          <Button title="Copy" disabled={!from || !valid(to)} onPress={async () => {
            const n = await api.copyPaychecks(from!, to);
            setMsg({ kind: "success", text: `Copied ${n} lines (the commission paycheck starts at 0).` });
            bump(); void refreshMeta();
          }} />
        </Row>
      </Card>
    </Screen>
  );
}
