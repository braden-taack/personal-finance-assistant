import { useEffect, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { money } from "../format";
import { useApp, useLoad } from "../state";
import { Button, Card, Chip, Field, H2, ListEditor, Loading, Metric, Notice, Row, Screen, Select, Table, Txt } from "../ui/components";
import { useTheme } from "../ui/theme";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type D = Record<string, any>;
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const HOUSEHOLD = ["single", "partner", "irregular"] as const;
const HOUSEHOLD_LABEL: Record<string, string> = { single: "single (3 months)", partner: "partner or dependents (6 months)", irregular: "sole or irregular earner (9 months)" };

export default function Planning() {
  const { api, bump } = useApp();
  const t = useTheme();
  const ov = useLoad((a) => a.planningOverview(), []);
  const pr = useLoad((a) => a.planningProfile(), []);
  const [draft, setDraft] = useState<D | null>(null);
  const [msg, setMsg] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!pr.data) return;
    const p = pr.data.profile as D;
    setDraft({
      ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "object" ? v : s(v)])),
      accounts: p.accounts.map((a: D) => ({ name: a.name, kind: a.kind, balance: s(a.balance), apyPct: s(a.apyPct) })),
      debts: p.debts.map((d: D) => ({ name: d.name, kind: d.kind, balance: s(d.balance), aprPct: s(d.aprPct), minPayment: s(d.minPayment), limit: s(d.limit) })),
      holdings: p.holdings.map((h: D) => ({ name: h.name, assetClass: h.assetClass, value: s(h.value), expenseRatioPct: s(h.expenseRatioPct) })),
      alloc: Object.entries(p.targetAllocation).map(([assetClass, pct]) => ({ assetClass, pct: s(pct) })),
      goals: p.goals.map((g: D) => ({ name: g.name, target: s(g.target), byDate: g.byDate, saved: s(g.saved), apyPct: s(g.apyPct) })),
      sinkingFunds: p.sinkingFunds.map((f: D) => ({ name: f.name, amount: s(f.amount), dueMonth: s(f.dueMonth) })),
      ytd: { contrib401k: s(p.ytd.contrib401k), ira: s(p.ytd.ira), hsa: s(p.ytd.hsa) },
    });
  }, [pr.data]);

  if (!draft || !pr.data) return <Screen title="Planning"><Loading /></Screen>;
  const set = (k: string, v: unknown) => setDraft({ ...draft, [k]: v });
  const steps = pr.data.steps;

  const save = async () => {
    try {
      await api.savePlanningProfile({ ...draft, targetAllocation: Object.fromEntries((draft.alloc as D[]).filter((a) => a.assetClass.trim()).map((a) => [a.assetClass, a.pct])) });
      setMsg({ kind: "success", text: "Saved. The figures above are updated." });
      bump();
    } catch (e) { setMsg({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
  };
  const move = (i: number, d: number) => {
    const o = [...draft.planOrder]; const j = i + d;
    if (j < 0 || j >= o.length) return;
    [o[i], o[j]] = [o[j], o[i]];
    set("planOrder", o);
  };
  const label = (id: string) => steps.find((x: D) => x.id === id)?.label ?? id;
  const o = ov.data as D | null;
  const wf = o?.waterfall;

  return (
    <Screen title="Planning" right={<Button title="Save inputs" onPress={save} />}>
      <Notice>Informational only, based on the numbers you enter and the assumptions shown. It isn't financial, tax or investment advice, and it can't know your whole situation.</Notice>
      {msg ? <Notice kind={msg.kind}>{msg.text}</Notice> : null}
      {ov.error ? <Notice kind="error">{ov.error}</Notice> : null}

      {o ? (
        <>
          <Row style={{ alignItems: "stretch" }}>
            <Metric label="Surplus this month (take-home − budget)" value={money(wf.surplus)} color={wf.surplus < 0 ? t.bad : t.good} />
            <Metric label="Months of spending covered" value={o.runway.months_covered_all_spending == null ? "—" : String(o.runway.months_covered_all_spending)} />
            <Metric label="Net worth" value={money(o.netWorth.net_worth)} />
            <Metric label="Match left on the table / yr" value={o.matchGap.match_left_on_table_yearly == null ? "—" : money(o.matchGap.match_left_on_table_yearly)} />
            <Metric label="Subscriptions / month" value={money(o.subscriptions.monthly_cost)} />
          </Row>

          <Card title="Where this month's surplus goes">
            <Txt small sub>The surplus goes to the first unfinished step. Reorder the steps to match your priorities (published guides differ, for example on the match versus high-interest debt).</Txt>
            <Table
              rowKey={(r: D) => r.step}
              rows={wf.steps as D[]}
              columns={[
                { key: "n", title: "#", width: 40, render: (_r: D, i: number) => <Txt>{i + 1}</Txt> },
                { key: "mv", title: "Order", width: 90, render: (r: D, i: number) => <Row wrap={false}><Button small kind="secondary" title="↑" onPress={() => move(i, -1)} /><Button small kind="secondary" title="↓" onPress={() => move(i, 1)} /></Row> },
                { key: "l", title: "Step", width: 250, value: (r: D) => r.label },
                { key: "st", title: "Status", width: 130, value: (r: D) => r.status },
                { key: "rem", title: "Still needed", width: 110, align: "right", value: (r: D) => (r.remaining_to_goal == null ? "—" : money(r.remaining_to_goal)) },
                { key: "al", title: "This month", width: 110, align: "right", value: (r: D) => money(r.allocation_this_month) },
                { key: "w", title: "Detail", width: 360, value: (r: D) => r.what },
              ]}
            />
            <Txt small sub>Change the order, then Save inputs. Unallocated this month: {money(wf.unallocated)}.</Txt>
            {(wf.assumptions as string[]).map((a, i) => <Txt key={i} small sub>• {a}</Txt>)}
          </Card>

          {o.missing.length ? (
            <Card title="Needed to complete the picture">
              {(o.missing as D[]).map((m) => <Txt key={m.field}><Txt bold>{m.field}</Txt>: {m.why}</Txt>)}
              <Txt small sub>Fill these in under "Your inputs" below. Nothing is guessed in their place.</Txt>
            </Card>
          ) : null}

          <Card title="Safety net and cash flow">
            <Table rowKey={(r: D) => r.k} rows={[
              { k: "e", name: "Monthly essentials", v: money(o.emergency.monthly_essentials) },
              { k: "s", name: "Starter fund target / still needed", v: o.emergency.starter_fund.target == null ? "—" : `${money(o.emergency.starter_fund.target)} / ${money(o.emergency.starter_fund.gap)}` },
              { k: "f", name: `Full fund target (${o.emergency.full_fund.months_of_essentials ?? "?"} months) / still needed`, v: o.emergency.full_fund.target == null ? "—" : `${money(o.emergency.full_fund.target)} / ${money(o.emergency.full_fund.gap)}` },
              { k: "r", name: "Months of essentials covered", v: o.runway.months_covered_essentials == null ? "—" : String(o.runway.months_covered_essentials) },
              { k: "c", name: "Projected month-end cash (budget / run-rate)", v: o.forecast.budget_based.projected_month_end_balance == null ? `change ${money(o.forecast.budget_based.net_change)} / ${money(o.forecast.run_rate_based.net_change)}` : `${money(o.forecast.budget_based.projected_month_end_balance)} / ${money(o.forecast.run_rate_based.projected_month_end_balance)}` },
              { k: "sr", name: "Savings rate (of take-home / of gross incl. match)", v: o.savingsRate.rate_of_take_home_pct == null ? "—" : `${o.savingsRate.rate_of_take_home_pct}% / ${o.savingsRate.rate_of_gross_pct_with_employer_match}%` },
            ]} columns={[{ key: "n", title: "", width: 380, value: (r: D) => r.name }, { key: "v", title: "", width: 260, align: "right", value: (r: D) => r.v }]} />
          </Card>

          <Card title={`Retirement accounts (limits for ${pr.data.limitsYear}, as of ${pr.data.limitsAsOf})`}>
            {o.room.limits_stale ? <Notice kind="warn">These limits are for an earlier year. Update the limits file.</Notice> : null}
            <Table rowKey={(r: D) => r.account} empty="Add your age and details below." rows={o.room.accounts as D[]} columns={[
              { key: "a", title: "Account", width: 300, value: (r: D) => r.account },
              { key: "l", title: "Limit", width: 100, align: "right", value: (r: D) => money(r.annual_limit) },
              { key: "y", title: "This year", width: 100, align: "right", value: (r: D) => money(r.contributed_ytd) },
              { key: "r", title: "Room left", width: 100, align: "right", value: (r: D) => money(r.room_left) },
              { key: "m", title: "Per month to max", width: 130, align: "right", value: (r: D) => money(r.per_month_to_max) },
            ]} />
            {(o.room.assumptions as string[]).map((a, i) => <Txt key={i} small sub>• {a}</Txt>)}
          </Card>

          <Card title="Rates, bonds and cards (dated catalog)">
            <Notice kind={o.catalog.status.stale.length ? "warn" : "info"}>
              {o.catalog.status.stale.length ? `${o.catalog.status.stale.length} of ${o.catalog.status.entries} entries are older than ${o.catalog.status.stale_after_days} days. Re-check them at the source before acting. ` : ""}
              These are dated facts with a source, not rankings or recommendations. Rates change and often carry conditions.
            </Notice>
            <Table
              rowKey={(r: D) => r.id}
              rows={o.catalog.entries as D[]}
              columns={[
                { key: "n", title: "Entry", width: 300, value: (r: D) => r.name },
                { key: "f", title: "Key figure", width: 220, value: (r: D) => (r.kind === "ibond" ? `fixed ${r.fixedRatePct}% · composite ${r.compositeRatePct}% · limit ${money(r.purchaseLimitPerYear)}/yr` : r.kind === "card" ? (r.incomplete ? `fee ${money(r.annualFee)} · rates not captured` : `fee ${money(r.annualFee)} · ${Object.entries(r.rewardsPct ?? {}).map(([k, v]) => `${k} ${v}%`).join(", ")}`) : `${r.apyPct}% APY${r.promo ? " (promo)" : ""}${r.minimum ? ` · min ${money(r.minimum)}` : ""}`) },
                { key: "a", title: "As of", width: 130, render: (r: D) => <Txt color={r.stale ? t.bad : undefined}>{r.as_of}{r.stale ? " (stale)" : ""}</Txt> },
                { key: "s", title: "Source", width: 100, render: (r: D) => <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(r.source)}><Txt color={t.primary}>open ↗</Txt></Pressable> },
              ]}
            />
            {o.idle.accounts.length ? (
              <>
                <Txt bold>Cash earning less than the best non-promotional rate listed: about {money(o.idle.total_yearly_cost)} a year</Txt>
                {(o.idle.accounts as D[]).map((a) => <Txt key={a.account} small sub>• {a.account}: {money(a.balance)} at {a.current_apy_pct ?? "?"}% → about {money(a.yearly_cost_vs_reference)} a year vs {o.idle.inputs.reference_apy_pct}% ({o.idle.inputs.reference.name}, as of {o.idle.inputs.reference.as_of}){a.meets_reference_minimum ? "" : `; that listing needs a ${money(a.reference_minimum)} minimum`}</Txt>)}
                <Txt small sub>{(o.idle.assumptions as string[])[1]}</Txt>
              </>
            ) : <Txt small sub>Add your cash and savings accounts (with APY) under Your inputs to see what the rates above would mean for you.</Txt>}
            {o.cards.cards.length ? (
              <>
                <Txt bold>Card rewards on your last 12 months of spending (arithmetic, not a recommendation)</Txt>
                <Table rowKey={(r: D) => r.id} rows={o.cards.cards as D[]} columns={[
                  { key: "n", title: "Card", width: 230, value: (r: D) => r.name },
                  { key: "r", title: "Rewards / yr", width: 120, align: "right", value: (r: D) => money(r.annual_rewards) },
                  { key: "f", title: "Annual fee", width: 110, align: "right", value: (r: D) => money(r.annual_fee) },
                  { key: "x", title: "Net / yr", width: 110, align: "right", value: (r: D) => money(r.net_of_annual_fee) },
                  { key: "d", title: "As of", width: 120, value: (r: D) => `${r.as_of}${r.stale ? " (stale)" : ""}` },
                ]} />
                {(o.cards.skipped_incomplete as D[]).map((c) => <Txt key={c.id} small sub>• Not compared: {c.name}. {c.why}</Txt>)}
                {(o.cards.assumptions as string[]).slice(1, 3).map((a, i) => <Txt key={i} small sub>• {a}</Txt>)}
              </>
            ) : null}
          </Card>

          <Card title="Paychecks">
            <Table rowKey={(r: D) => r.k} rows={[
              { k: "g", name: "Gross per month", v: money(o.paycheck.gross_monthly) }, { k: "t", name: "Effective tax rate", v: o.paycheck.effective_tax_rate_pct == null ? "—" : `${o.paycheck.effective_tax_rate_pct}%` },
              { k: "r", name: "Pre-tax retirement (share of gross)", v: o.paycheck.retirement_pretax_pct == null ? "—" : `${o.paycheck.retirement_pretax_pct}%` }, { k: "h", name: "Take-home (share of gross)", v: o.paycheck.take_home_pct == null ? "—" : `${o.paycheck.take_home_pct}%` },
            ]} columns={[{ key: "n", title: "", width: 380, value: (r: D) => r.name }, { key: "v", title: "", width: 200, align: "right", value: (r: D) => r.v }]} />
            {(o.paycheck.flags as string[]).map((f, i) => <Notice key={i} kind="warn">{f}</Notice>)}
          </Card>
        </>
      ) : <Loading />}

      <H2>Your inputs</H2>
      <Txt sub>Only you know these. Leave anything blank to skip it; the tools say what they need.</Txt>
      <Card title="About you">
        <Row style={{ alignItems: "flex-end" }}>
          <Field label="Age" value={draft.age} onChangeText={(v) => set("age", v)} width={80} keyboardType="numeric" />
          <Field label="Retirement age" value={draft.retirementAge} onChangeText={(v) => set("retirementAge", v)} width={120} keyboardType="numeric" />
          <Select label="Household (sets the emergency fund)" value={draft.household ? HOUSEHOLD_LABEL[draft.household] : null} options={HOUSEHOLD.map((h) => HOUSEHOLD_LABEL[h]!)} width={290} onChange={(v) => set("household", HOUSEHOLD.find((h) => HOUSEHOLD_LABEL[h] === v))} />
          <Select label="Tax filing status" value={draft.filing || null} options={["single", "mfj"]} width={120} onChange={(v) => set("filing", v)} />
          <Field label="Income for Roth limit (MAGI)" value={draft.magi} onChangeText={(v) => set("magi", v)} width={170} keyboardType="numeric" />
          <Select label="HSA coverage" value={draft.hsaCoverage || null} options={["self", "family", "none"]} width={120} onChange={(v) => set("hsaCoverage", v)} />
        </Row>
      </Card>
      <Card title="Employer match and emergency fund">
        <Row style={{ alignItems: "flex-end" }}>
          <Field label="Employer adds this % of your contribution" value={draft.matchRatePct} onChangeText={(v) => set("matchRatePct", v)} width={230} keyboardType="decimal-pad" />
          <Field label="…on contributions up to this % of salary" value={draft.matchCapPct} onChangeText={(v) => set("matchCapPct", v)} width={240} keyboardType="decimal-pad" />
          <Select label="Starter emergency fund is" value={draft.starterBasis === "deductible" ? "your highest insurance deductible" : "one month of essentials"} options={["one month of essentials", "your highest insurance deductible"]} width={250} onChange={(v) => set("starterBasis", v.includes("deductible") ? "deductible" : "one_month")} />
          <Field label="Highest deductible" value={draft.deductible} onChangeText={(v) => set("deductible", v)} width={130} keyboardType="decimal-pad" />
          <Field label="High-interest debt starts at APR %" value={draft.highInterestAprPct} onChangeText={(v) => set("highInterestAprPct", v)} width={220} keyboardType="decimal-pad" />
          <Field label="Expected return % (scenarios)" value={draft.expectedReturnPct} onChangeText={(v) => set("expectedReturnPct", v)} width={200} keyboardType="decimal-pad" />
        </Row>
        <Row style={{ alignItems: "flex-end" }}>
          <Field label="401(k) paid so far this year (override)" value={draft.ytd.contrib401k} onChangeText={(v) => set("ytd", { ...draft.ytd, contrib401k: v })} width={250} keyboardType="decimal-pad" />
          <Field label="IRA paid so far this year" value={draft.ytd.ira} onChangeText={(v) => set("ytd", { ...draft.ytd, ira: v })} width={190} keyboardType="decimal-pad" />
          <Field label="HSA paid so far this year (override)" value={draft.ytd.hsa} onChangeText={(v) => set("ytd", { ...draft.ytd, hsa: v })} width={240} keyboardType="decimal-pad" />
        </Row>
      </Card>
      <Card title="Essential categories (for the emergency fund and runway)">
        <Row>{pr.data.categories.map((c) => <Chip key={c} label={c} selected={draft.essentialCategories.includes(c)} onPress={() => set("essentialCategories", draft.essentialCategories.includes(c) ? draft.essentialCategories.filter((x: string) => x !== c) : [...draft.essentialCategories, c])} />)}</Row>
      </Card>
      <Card title="Accounts">
        <ListEditor addLabel="Add account" items={draft.accounts} onChange={(v) => set("accounts", v)} blank={{ name: "", kind: "cash", balance: "", apyPct: "" }} fields={[{ key: "name", label: "Name", width: 160 }, { key: "kind", label: "Kind", options: pr.data.accountKinds, width: 130 }, { key: "balance", label: "Balance" }, { key: "apyPct", label: "APY %", width: 80 }]} />
      </Card>
      <Card title="Debts and credit cards">
        <ListEditor addLabel="Add debt" items={draft.debts} onChange={(v) => set("debts", v)} blank={{ name: "", kind: "card", balance: "", aprPct: "", minPayment: "", limit: "" }} fields={[{ key: "name", label: "Name", width: 150 }, { key: "kind", label: "Kind", options: ["card", "loan"], width: 90 }, { key: "balance", label: "Balance" }, { key: "aprPct", label: "APR %", width: 80 }, { key: "minPayment", label: "Min payment", width: 110 }, { key: "limit", label: "Card limit", width: 100 }]} />
      </Card>
      <Card title="Investments (for allocation and fees)">
        <ListEditor addLabel="Add holding" items={draft.holdings} onChange={(v) => set("holdings", v)} blank={{ name: "", assetClass: "", value: "", expenseRatioPct: "" }} fields={[{ key: "name", label: "Fund", width: 160 }, { key: "assetClass", label: "Asset class", width: 120 }, { key: "value", label: "Value" }, { key: "expenseRatioPct", label: "Expense ratio %", width: 130 }]} />
        <Txt bold>Target allocation (must add to 100)</Txt>
        <ListEditor addLabel="Add class" items={draft.alloc} onChange={(v) => set("alloc", v)} blank={{ assetClass: "", pct: "" }} fields={[{ key: "assetClass", label: "Asset class", width: 140 }, { key: "pct", label: "Target %", width: 90 }]} />
      </Card>
      <Card title="Goals and yearly expenses">
        <ListEditor addLabel="Add goal" items={draft.goals} onChange={(v) => set("goals", v)} blank={{ name: "", target: "", byDate: "", saved: "", apyPct: "" }} fields={[{ key: "name", label: "Goal", width: 140 }, { key: "target", label: "Target" }, { key: "byDate", label: "By (YYYY-MM-DD)", width: 140 }, { key: "saved", label: "Saved so far" }, { key: "apyPct", label: "APY %", width: 80 }]} />
        <ListEditor addLabel="Add yearly expense" items={draft.sinkingFunds} onChange={(v) => set("sinkingFunds", v)} blank={{ name: "", amount: "", dueMonth: "" }} fields={[{ key: "name", label: "Expense", width: 160 }, { key: "amount", label: "Amount" }, { key: "dueMonth", label: "Due month (1-12)", width: 130 }]} />
      </Card>
      <View style={{ height: 12 }} />
      <Row><Button title="Save inputs" onPress={save} /></Row>
      {draft.planOrder ? <Txt small sub>Order of steps: {(draft.planOrder as string[]).map(label).join(" → ")}</Txt> : null}
    </Screen>
  );
}
