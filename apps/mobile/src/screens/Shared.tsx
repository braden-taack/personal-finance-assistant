import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { money } from "../format";
import { useApp, useLoad } from "../state";
import { Button, Card, Checkbox, Loading, Metric, Notice, Row, Screen, Segmented, Select, Table, Txt } from "../ui/components";

export default function Shared() {
  const { api, meta, bump } = useApp();
  const [month, setMonth] = useState(meta.thisMonth);
  const [year, setYear] = useState(meta.thisMonth.slice(0, 4));
  const [view, setView] = useState<"Month" | "Year">("Month");
  const years = [...new Set(meta.months.map((m) => m.slice(0, 4)))].sort().reverse();
  const m = useLoad((a) => a.shared(month), [month]);
  const y = useLoad((a) => a.sharedYear(+year), [year]);
  const [copied, setCopied] = useState(false);
  const total = m.data?.byCategory.at(-1);

  return (
    <Screen title="Shared expenses" right={<Row><Segmented value={view} options={["Month", "Year"] as const} onChange={setView} />{view === "Month" ? <Select value={month} options={meta.months} onChange={setMonth} width={130} /> : <Select value={year} options={years} onChange={setYear} width={110} />}</Row>}>
      <Txt sub>Transactions marked shared are split {Math.round(meta.sharedSplit * 100)}/{Math.round(100 - meta.sharedSplit * 100)} with your roommate: only your share counts toward budgets. Mark rows shared on the Transactions page or in the import preview.</Txt>
      {view === "Month" ? (
        !m.data ? <Loading /> : (
          <>
            <Row style={{ alignItems: "stretch" }}>
              <Metric label="Roommate owes this month" value={money(total?.roommateOwes ?? 0)} />
              <Metric label="Settled" value={money(total?.settled ?? 0)} />
              <Metric label="Still owed this month" value={money(total?.stillOwed ?? 0)} />
              <Metric label="Still owed, all months" value={money(m.data.stillOwedAll)} />
            </Row>
            <Card title="By category">
              <Table
                rowKey={(r) => r.category}
                bold={(r) => r.category === "Total"}
                empty="Nothing shared this month."
                rows={m.data.byCategory.length > 1 ? m.data.byCategory : []}
                columns={[
                  { key: "c", title: "Category", width: 150, value: (r) => r.category },
                  { key: "s", title: "Shared total", align: "right", value: (r) => money(r.sharedTotal) },
                  { key: "o", title: "Roommate owes", align: "right", width: 130, value: (r) => money(r.roommateOwes) },
                  { key: "t", title: "Settled", align: "right", value: (r) => money(r.settled) },
                  { key: "w", title: "Still owed", align: "right", value: (r) => money(r.stillOwed) },
                ]}
              />
            </Card>
            <Card title="Itemized">
              <Table
                rowKey={(r) => String(r.id)}
                empty="No shared transactions."
                rows={m.data.itemized}
                columns={[
                  { key: "ok", title: "Settled", width: 70, render: (r) => <Checkbox value={r.settled} onChange={async (v) => { await api.setSettled([r.id], v); bump(); }} /> },
                  { key: "d", title: "Date", width: 95, value: (r) => r.date },
                  { key: "b", title: "Bank", width: 100, value: (r) => r.bank },
                  { key: "x", title: "Description", width: 220, value: (r) => r.description },
                  { key: "c", title: "Category", width: 130, value: (r) => r.category },
                  { key: "a", title: "Amount", align: "right", value: (r) => money(r.amount) },
                  { key: "r", title: "Roommate's half", width: 120, align: "right", value: (r) => money(r.roommate) },
                  { key: "so", title: "Settled on", width: 100, value: (r) => r.settled_on },
                ]}
              />
              <Row>
                <Button small kind="secondary" title="Mark all settled" disabled={!m.data.itemized.some((r) => !r.settled)} onPress={async () => { await api.setSettled(m.data!.itemized.filter((r) => !r.settled).map((r) => r.id), true); bump(); }} />
              </Row>
            </Card>
            <Card title="Message to send">
              <Txt selectable style={{ fontFamily: "monospace" }}>{m.data.message}</Txt>
              <Row><Button small title={copied ? "Copied ✓" : "Copy message"} onPress={async () => { await Clipboard.setStringAsync(m.data!.message); setCopied(true); setTimeout(() => setCopied(false), 1500); }} /></Row>
            </Card>
          </>
        )
      ) : !y.data ? <Loading /> : (
        <>
          <Card title={`${year} by month`}>
            <Table
              rowKey={(r) => r.month}
              rows={y.data.byMonth}
              columns={[
                { key: "m", title: "Month", width: 80, value: (r) => r.month },
                { key: "s", title: "Shared total", align: "right", value: (r) => money(r.sharedTotal) },
                { key: "o", title: "Roommate owes", width: 130, align: "right", value: (r) => money(r.roommateOwes) },
                { key: "t", title: "Settled", align: "right", value: (r) => money(r.settled) },
                { key: "w", title: "Still owed", align: "right", value: (r) => money(r.stillOwed) },
                { key: "r", title: "Running still owed", width: 140, align: "right", value: (r) => money(r.runningStillOwed) },
              ]}
            />
          </Card>
          <Card title="Breakdown by month and category">
            <Table
              rowKey={(r) => `${r.month}-${r.category}`}
              empty="Nothing shared this year."
              rows={y.data.breakdown}
              columns={[
                { key: "m", title: "Month", width: 80, value: (r) => r.month },
                { key: "c", title: "Category", width: 140, value: (r) => r.category },
                { key: "s", title: "Shared total", align: "right", value: (r) => money(r.sharedTotal) },
                { key: "o", title: "Roommate owes", width: 130, align: "right", value: (r) => money(r.roommateOwes) },
                { key: "t", title: "Settled", align: "right", value: (r) => money(r.settled) },
                { key: "w", title: "Still owed", align: "right", value: (r) => money(r.stillOwed) },
              ]}
            />
          </Card>
        </>
      )}
      {m.error ? <Notice kind="error">{m.error}</Notice> : null}
    </Screen>
  );
}
