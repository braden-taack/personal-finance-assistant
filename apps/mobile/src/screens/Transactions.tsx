import { useEffect, useState } from "react";
import { View } from "react-native";
import type { TxRow } from "@ft/core";
import { money, parseAmount } from "../format";
import { useApp, useLoad } from "../state";
import { Button, Card, Checkbox, Field, Loading, Notice, Row, Screen, Select, Table, Txt } from "../ui/components";
import { useTheme } from "../ui/theme";

const PAGE = 50;
const SOURCES = ["All", "ml", "llm", "manual", "import", "rule"] as const;

export default function Transactions() {
  const { api, meta, bump, refreshMeta } = useApp();
  const t = useTheme();
  const [category, setCategory] = useState("All");
  const [bank, setBank] = useState("All");
  const [source, setSource] = useState<string>("All");
  const [text, setText] = useState("");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [message, setMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [adding, setAdding] = useState(false);
  const [bulkCategory, setBulkCategory] = useState<string | null>(null);

  useEffect(() => { setPage(0); setSelected(new Set()); }, [category, bank, source, text]);
  const list = useLoad((a) => a.transactions({ category, bank, source, text, limit: PAGE, offset: page * PAGE }), [category, bank, source, text, page]);
  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      setMessage({ kind: "success", text: ok });
      setSelected(new Set());
      setConfirmDelete(false);
      bump();
      void refreshMeta();
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
  };
  const ids = [...selected];
  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allOnPage = rows.length > 0 && rows.every((r) => selected.has(r.id));

  return (
    <Screen title="Transactions" right={<Button title={adding ? "Close" : "Add transaction"} kind="secondary" onPress={() => setAdding(!adding)} />}>
      {message ? <Notice kind={message.kind}>{message.text}</Notice> : null}
      {adding ? <AddForm onDone={(m) => { setMessage({ kind: "success", text: m }); setAdding(false); bump(); void refreshMeta(); }} /> : null}

      <Card>
        <Row style={{ alignItems: "flex-end" }}>
          <Select label="Category" value={category} options={["All", "Uncategorized", ...meta.categories]} onChange={setCategory} width={170} />
          <Select label="Bank" value={bank} options={["All", "(none)", ...meta.banks]} onChange={setBank} width={130} />
          <Select label="Source" value={source} options={SOURCES} onChange={setSource} width={110} />
          <View style={{ flexGrow: 1, minWidth: 160 }}><Field label="Search description" value={text} onChangeText={setText} placeholder="e.g. whole foods" /></View>
        </Row>
      </Card>

      {selected.size > 0 ? (
        <Card title={`${selected.size} selected`}>
          <Row style={{ alignItems: "flex-end" }}>
            <Select value={bulkCategory} options={meta.categories} onChange={setBulkCategory} placeholder="Set category…" width={170} />
            <Button small title="Apply category" disabled={!bulkCategory} onPress={() => run(() => api.updateTransactions(ids, { category: bulkCategory }), `Updated ${ids.length} transaction(s).`)} />
            <Button small kind="secondary" title="Mark shared" onPress={() => run(() => api.updateTransactions(ids, { shared: true }), "Marked shared.")} />
            <Button small kind="secondary" title="Not shared" onPress={() => run(() => api.updateTransactions(ids, { shared: false }), "No longer shared.")} />
            <Button small kind="secondary" title="Mark settled" onPress={() => run(() => api.setSettled(ids, true), "Marked settled (shared rows only).")} />
            {confirmDelete ? (
              <>
                <Button small kind="danger" title={`Really delete ${ids.length}?`} onPress={() => run(() => api.deleteTransactions(ids), `Deleted ${ids.length}.`)} />
                <Button small kind="secondary" title="Cancel" onPress={() => setConfirmDelete(false)} />
              </>
            ) : <Button small kind="danger" title="Delete…" onPress={() => setConfirmDelete(true)} />}
          </Row>
          {selected.size === 1 ? <EditOne row={rows.find((r) => r.id === ids[0])} onSaved={(m) => run(async () => undefined, m)} /> : null}
        </Card>
      ) : null}

      <Card>
        {list.error ? <Notice kind="error">{list.error}</Notice> : null}
        {!list.data ? <Loading /> : (
          <>
            <Row style={{ justifyContent: "space-between" }}>
              <Checkbox value={allOnPage} onChange={(v) => setSelected(v ? new Set(rows.map((r) => r.id)) : new Set())} label={`Select this page · ${total} transaction(s)`} />
              <Row>
                <Button small kind="secondary" title="‹ Prev" disabled={page === 0} onPress={() => setPage(page - 1)} />
                <Txt small sub>Page {page + 1} of {pages}</Txt>
                <Button small kind="secondary" title="Next ›" disabled={page + 1 >= pages} onPress={() => setPage(page + 1)} />
              </Row>
            </Row>
            <Table
              rowKey={(r) => String(r.id)}
              rows={rows}
              empty="No transactions match."
              columns={[
                { key: "s", title: "", width: 40, render: (r) => <Checkbox value={selected.has(r.id)} onChange={() => toggle(r.id)} /> },
                { key: "d", title: "Date", width: 95, value: (r) => r.date },
                { key: "b", title: "Bank", width: 100, value: (r) => r.bank },
                { key: "x", title: "Description", width: 230, value: (r) => r.description },
                { key: "c", title: "Category", width: 130, value: (r) => r.category ?? "—", color: (r) => (r.category ? undefined : t.warn) },
                { key: "a", title: "Amount", width: 95, align: "right", value: (r) => money(r.amount) },
                { key: "e", title: "My share", width: 95, align: "right", value: (r) => money(r.effective) },
                { key: "sh", title: "Shared", width: 90, value: (r) => (r.shared ? (r.shared_settled ? "settled" : r.shared_amount != null ? `part ${money(r.shared_amount)}` : "yes") : "") },
                { key: "src", title: "Source", width: 70, value: (r) => r.cat_source },
              ]}
              onRowPress={(r) => toggle(r.id)}
            />
            {list.data.hasIncomeRows ? <Txt small sub>Rows with kind = income were imported before paychecks existed; they are excluded from budgets.</Txt> : null}
          </>
        )}
      </Card>
    </Screen>
  );
}

function EditOne({ row, onSaved }: { row?: TxRow; onSaved: (m: string) => void }) {
  const { api, meta } = useApp();
  const [date, setDate] = useState(row?.date ?? "");
  const [description, setDescription] = useState(row?.description ?? "");
  const [amount, setAmount] = useState(String(row?.amount ?? ""));
  const [bank, setBank] = useState<string | null>(row?.bank ?? null);
  const [sharedAmount, setSharedAmount] = useState(row?.shared_amount == null ? "" : String(row.shared_amount));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setDate(row?.date ?? ""); setDescription(row?.description ?? ""); setAmount(String(row?.amount ?? "")); setBank(row?.bank ?? null);
    setSharedAmount(row?.shared_amount == null ? "" : String(row.shared_amount)); setErr(null);
  }, [row?.id]);
  if (!row) return null;
  const save = async () => {
    try {
      await api.updateTransactions([row.id], { date, description, amount: parseAmount(amount), bank, ...(row.shared ? { shared_amount: sharedAmount.trim() === "" ? null : parseAmount(sharedAmount) } : {}) });
      onSaved("Saved.");
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <View style={{ gap: 8 }}>
      <Txt bold>Edit this transaction</Txt>
      <Row style={{ alignItems: "flex-end" }}>
        <Field label="Date" value={date} onChangeText={setDate} width={120} />
        <Field label="Description" value={description} onChangeText={setDescription} width={220} />
        <Field label="Amount" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" width={100} />
        <Select label="Bank" value={bank} options={meta.banks} onChange={setBank} allowClear width={120} />
        {row.shared ? <Field label="Shared portion (blank = all)" value={sharedAmount} onChangeText={setSharedAmount} keyboardType="decimal-pad" width={170} /> : null}
        <Button small title="Save changes" onPress={save} />
      </Row>
      {err ? <Notice kind="error">{err}</Notice> : null}
    </View>
  );
}

function AddForm({ onDone }: { onDone: (m: string) => void }) {
  const { api, meta } = useApp();
  const [date, setDate] = useState(meta.today);
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [bank, setBank] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [shared, setShared] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Card title="Add a transaction (negative amounts are refunds)">
      <Row style={{ alignItems: "flex-end" }}>
        <Field label="Date" value={date} onChangeText={setDate} width={120} />
        <Field label="Description" value={description} onChangeText={setDescription} width={220} />
        <Field label="Amount" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" width={100} />
        <Select label="Bank" value={bank} options={meta.banks} onChange={setBank} allowClear width={120} />
        <Select label="Category" value={category} options={meta.categories} onChange={setCategory} allowClear width={170} />
        <Checkbox value={shared} onChange={setShared} label="Shared" />
        <Button title="Add" onPress={async () => {
          try { await api.addTransaction({ date, description, amount: parseAmount(amount), bank, category: category || null, shared }); onDone("Added."); }
          catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
        }} />
      </Row>
      {err ? <Notice kind="error">{err}</Notice> : null}
    </Card>
  );
}
