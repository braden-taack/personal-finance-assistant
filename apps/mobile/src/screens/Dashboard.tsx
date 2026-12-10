import { useState } from "react";
import { View } from "react-native";
import { compactMoney, money } from "../format";
import { useApp, useLoad } from "../state";
import { Card, Chip, Column, H2, Loading, Metric, Notice, Row, Screen, Segmented, Select, Table, Txt } from "../ui/components";
import { Donut, GroupedBars, LineChart, Sankey } from "../ui/charts";
import { SERIES, useTheme } from "../ui/theme";

const PERIOD_LABEL = { mid: "Mid Month Paycheck", end: "End of Month Paycheck", commission: "Commission Paycheck" } as const;

export default function Dashboard() {
  const { meta } = useApp();
  const t = useTheme();
  const [mode, setMode] = useState<"Month" | "Year">("Month");
  const [month, setMonth] = useState(meta.thisMonth);
  const years = [...new Set(meta.months.map((m) => m.slice(0, 4)))].sort().reverse();
  const [year, setYear] = useState(meta.thisMonth.slice(0, 4));
  const [picked, setPicked] = useState<string[] | null>(null);

  const dash = useLoad((api) => api.dashboard(mode === "Month" ? { mode: "month", month } : { mode: "year", year: +year }), [mode, month, year]);
  const trend = useLoad((api) => api.trend(), []);
  const sankey = useLoad((api) => api.sankey(mode === "Month" ? +month.slice(0, 4) : +year), [mode, month, year]);
  const d = dash.data;
  const savings = new Set(meta.savingsCategories);
  const diffColor = (cat: string, v: number) => {
    const x = savings.has(cat) ? -v : v; // for savings, spending more than budgeted is good
    return x > 0.005 ? t.good : x < -0.005 ? t.bad : undefined;
  };

  const allCats = [...new Set((trend.data?.byCategory ?? []).map((r) => r.category))];
  const ordered = [...meta.categories.filter((c) => allCats.includes(c)), ...allCats.filter((c) => !meta.categories.includes(c)).sort()];
  const chosen = picked ?? ordered.slice(0, 5);

  return (
    <Screen
      title="Dashboard"
      right={
        <Row>
          <Segmented value={mode} options={["Month", "Year"] as const} onChange={setMode} />
          {mode === "Month" ? <Select value={month} options={meta.months} onChange={setMonth} width={130} /> : <Select value={year} options={years} onChange={setYear} width={110} />}
        </Row>
      }
    >
      {dash.error ? <Notice kind="error">{dash.error}</Notice> : null}
      {!d ? <Loading /> : (
        <>
          <Row style={{ alignItems: "stretch" }}>
            <Metric label="Take-home pay" value={money(d.pay.take_home)} />
            <Metric label="Commission (gross)" value={money(d.pay.commission)} />
            <Metric label="Spent (my share)" value={money(d.summary.at(-1)!.actual)} />
            <Metric label="Net Leftover" value={money(d.table1.actual.netLeftover)} color={d.table1.actual.netLeftover < 0 ? t.bad : t.good} />
            <Metric label="Transactions" value={String(d.transactionCount)} />
          </Row>

          <Card title={`Summary by category — ${d.label}`}>
            <Table
              rowKey={(r) => r.category}
              bold={(r) => r.category === "Total"}
              rows={d.summary}
              columns={[
                { key: "c", title: "Category", width: 150, value: (r) => r.category },
                { key: "b", title: "Budget", align: "right", value: (r) => money(r.budget) },
                { key: "a", title: "Actual", align: "right", value: (r) => money(r.actual) },
                { key: "d", title: "Difference", align: "right", value: (r) => money(r.difference), color: (r) => (r.category === "Total" ? diffColor("", r.difference) : diffColor(r.category, r.difference)) },
              ] satisfies Column<(typeof d.summary)[number]>[]}
            />
            <Txt small sub>Actual counts shared transactions at {Math.round(meta.sharedSplit * 100)}% (my share).</Txt>
          </Card>

          <Card title="Table 1">
            <Table
              rowKey={(r) => r.name}
              rows={[{ name: "Budgeted", ...d.table1.budgeted }, { name: "Actual", ...d.table1.actual }]}
              columns={[
                { key: "n", title: "", width: 90, value: (r) => r.name },
                { key: "k", title: "401k Saved", align: "right", value: (r) => money(r.k401Saved) },
                { key: "l", title: "Liquid Saved", align: "right", value: (r) => money(r.liquidSaved) },
                { key: "n2", title: "Net Leftover", align: "right", value: (r) => money(r.netLeftover), color: (r) => (r.netLeftover < 0 ? t.bad : undefined) },
              ]}
            />
            <Txt small sub>Net Leftover = take-home of all paychecks − all categories (incl. Investing & Savings). Liquid Saved = Investing + Savings. 401k Saved = employee 401K + employer match.</Txt>
          </Card>

          <Card title="Spending by category">
            <Donut slices={d.summary.filter((r) => r.category !== "Total" && r.actual > 0).map((r) => ({ label: r.category, value: r.actual }))} />
          </Card>

          {d.paychecks.map((p) => (
            <Card key={p.period} title={PERIOD_LABEL[p.period] + (mode === "Year" ? ` (${d.months.length} months)` : "")}>
              <Table
                rowKey={(_r, i) => String(i)}
                rows={[...p.lines, { category: "Total", subcategory: "Take-home", amount: p.totals.take_home }]}
                bold={(r) => r.category === "Total"}
                columns={[
                  { key: "c", title: "Category", width: 130, value: (r) => r.category },
                  { key: "s", title: "Subcategory", width: 130, value: (r) => r.subcategory },
                  { key: "a", title: "Amount", align: "right", value: (r) => money(r.amount) },
                ]}
              />
              <Txt small sub>Employer lines are not part of take-home; they only count toward 401k Saved.</Txt>
            </Card>
          ))}

          <Card title={`Budget vs actual — ${d.label}`}>
            <GroupedBars rows={d.summary.filter((r) => r.category !== "Total" && (r.budget !== 0 || r.actual !== 0)).map((r) => ({ label: r.category, a: r.budget, b: r.actual }))} />
          </Card>

          <Card title={`Transactions — ${d.label}`}>
            <Table
              rowKey={(r) => String(r.id)}
              empty="No transactions in this period. Use Import to add some."
              rows={d.transactions.slice(0, 100)}
              columns={[
                { key: "d", title: "Date", width: 95, value: (r) => r.date },
                { key: "b", title: "Bank", width: 100, value: (r) => r.bank },
                { key: "x", title: "Description", width: 220, value: (r) => r.description },
                { key: "c", title: "Category", width: 130, value: (r) => r.category ?? "—" },
                { key: "a", title: "Amount", align: "right", value: (r) => money(r.amount) },
                { key: "e", title: "My share", align: "right", value: (r) => money(r.effective) },
              ]}
            />
            {d.transactions.length > 100 ? <Txt small sub>Showing the first 100 of {d.transactions.length}. See Transactions for all.</Txt> : null}
          </Card>
        </>
      )}

      <H2>Trends</H2>
      {trend.data && trend.data.byCategory.length ? (
        <>
          <Card title="Monthly trend (my share)">
            <Row>
              {ordered.map((c) => <Chip key={c} label={c} selected={chosen.includes(c)} onPress={() => setPicked(chosen.includes(c) ? chosen.filter((x) => x !== c) : [...chosen, c])} />)}
            </Row>
            <LineChart series={chosen.map((c, i) => ({ name: c, color: SERIES[i % SERIES.length]!, points: trend.data!.byCategory.filter((r) => r.category === c).map((r) => ({ x: r.month, y: r.effective })) }))} />
          </Card>
          <Card title="Take-home vs spending">
            <LineChart series={[
              { name: "Spent (my share)", color: SERIES[1]!, points: trend.data.totals.map((r) => ({ x: r.month, y: r.spent })) },
              { name: "Take-home", color: SERIES[0]!, points: trend.data.totals.map((r) => ({ x: r.month, y: r.takeHome })) },
            ]} />
          </Card>
        </>
      ) : <Txt sub>No transactions yet.</Txt>}

      <Card title={`Money flow — ${mode === "Month" ? month.slice(0, 4) : year}`}>
        {sankey.data ? <Sankey data={sankey.data} /> : <Txt sub>No paycheck or spending data for this year.</Txt>}
        <Txt small sub>Gross pay → taxes, other deductions, 401k and take-home; take-home → categories (my share) and whatever is left over. Percentages are of gross income. {compactMoney(sankey.data?.gross ?? 0)} gross.</Txt>
      </Card>
      <View style={{ height: 24 }} />
    </Screen>
  );
}
