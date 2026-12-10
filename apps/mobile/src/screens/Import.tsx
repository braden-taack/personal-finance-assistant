import * as DocumentPicker from "expo-document-picker";
import { useState } from "react";
import { View } from "react-native";
import type { ImportAnalysis, ImportResult, PreviewRow } from "@ft/core";
import { money } from "../format";
import { useApp } from "../state";
import { Button, Card, Checkbox, Field, H2, Notice, Row, Screen, Segmented, Select, Table, Txt } from "../ui/components";
import { useTheme } from "../ui/theme";

type Mapping = Record<"date" | "description" | "amount" | "debit" | "credit" | "category" | "bank" | "shared" | "settled", string | null>;
type Decision = { skip?: boolean; shared?: boolean; date?: string };

export default function Import() {
  const { api, meta, bump, refreshMeta } = useApp();
  const t = useTheme();
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [a, setA] = useState<ImportAnalysis | null>(null);
  const [bank, setBank] = useState<string | null>(null);
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [split, setSplit] = useState(false);
  const [negative, setNegative] = useState(false);
  const [remember, setRemember] = useState(true);
  const [useLlm, setUseLlm] = useState(true);
  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [dec, setDec] = useState<Record<number, Decision>>({});
  const [dupChoice, setDupChoice] = useState<Record<number, "skip" | "import">>({});
  const [result, setResult] = useState<ImportResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const guard = async (fn: () => Promise<void>) => {
    setErr(null); setBusy(true);
    try { await fn(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  };

  const pick = () => guard(async () => {
    const r = await DocumentPicker.getDocumentAsync({ type: ["text/csv", "text/comma-separated-values", "text/plain", "application/vnd.ms-excel", "*/*"], copyToCacheDirectory: true });
    if (r.canceled || !r.assets[0]) return;
    const asset = r.assets[0];
    const text = await (await fetch(asset.uri)).text();
    const analysis = await api.importAnalyze({ filename: asset.name, csvText: text });
    setFile({ name: asset.name, text }); setA(analysis); setRows(null); setResult(null); setDec({}); setDupChoice({});
    chooseBank(analysis.bank, analysis);
  });

  /** Defaults: a bank's saved mapping when it fits this file, plus optional columns found in the headers. */
  const chooseBank = async (name: string | null, an: ImportAnalysis = a!) => {
    setBank(name);
    if (!name) return setMapping(an.mapping);
    const s = (await api.settings()).banks.find((b) => b.name === name);
    const saved = s && Object.values(s.mapping).filter(Boolean).every((c) => an.columns.includes(c as string)) && Object.values(s.mapping).some(Boolean) ? s.mapping : null;
    const base = (k: keyof Mapping) => (saved ? (saved[k] ?? (["category", "bank", "shared", "settled"].includes(k) ? an.mapping[k] : null)) : an.mapping[k]);
    const m = Object.fromEntries((["date", "description", "amount", "debit", "credit", "category", "bank", "shared", "settled"] as const).map((k) => [k, base(k) ?? null])) as Mapping;
    setMapping(m);
    setSplit(!!(m.debit && m.credit && !m.amount));
    setNegative(s?.charges_negative ?? false);
    setRemember(!saved);
  };

  const analyze = () => guard(async () => {
    const m = { ...mapping! };
    if (split) m.amount = null; else { m.debit = null; m.credit = null; }
    const preview = await api.importPreview({ csvText: file!.text, bank: bank!, mapping: m, chargesNegative: !split && negative, remember });
    setRows(preview); setDec({}); setDupChoice({}); setResult(null);
    if (remember) void refreshMeta();
  });

  const action = (r: PreviewRow): "import" | "skip" | "pending" => {
    const d = dec[r.index];
    if (d?.skip !== undefined) return d.skip ? "skip" : "import";
    if (r.duplicate) { const c = dupChoice[r.index] ?? (r.duplicate.exact ? "skip" : undefined); return c ?? "pending"; }
    if (r.isTransfer) return "skip";
    return "import";
  };
  const dateOf = (r: PreviewRow) => dec[r.index]?.date ?? r.date ?? "";
  const pending = rows?.filter((r) => action(r) === "pending") ?? [];
  const undated = rows?.filter((r) => action(r) === "import" && !dateOf(r).trim()) ?? [];
  const keep = rows?.filter((r) => action(r) === "import") ?? [];
  const blocked = pending.length > 0 || undated.length > 0 || keep.length === 0;

  const commit = () => guard(async () => {
    const res = await api.importCommit({
      rows: rows!, useLlm,
      decisions: rows!.map((r) => ({ index: r.index, action: action(r) === "import" ? "import" as const : "skip" as const, date: dateOf(r) || null, shared: dec[r.index]?.shared ?? !!r.shared })),
    });
    setResult(res); setRows(null); bump(); void refreshMeta();
  });

  const cols = a?.columns ?? [];
  const sel = (label: string, key: keyof Mapping) => (
    <Select key={key} label={label} value={mapping?.[key] ?? null} options={cols} allowClear width={170} onChange={(v) => setMapping({ ...mapping!, [key]: v || null })} placeholder="(none)" />
  );
  const amountOk = mapping && mapping.date && mapping.description && (split ? mapping.debit && mapping.credit : mapping.amount);
  const counts = rows && { dup: rows.filter((r) => r.duplicate).length, tr: rows.filter((r) => r.isTransfer).length, miss: rows.filter((r) => r.date_missing).length, shared: rows.filter((r) => r.shared).length };

  return (
    <Screen title="Import CSV">
      {err ? <Notice kind="error">{err}</Notice> : null}
      {result ? (
        <Notice kind="success">
          Imported {result.imported} rows ({result.skipped} skipped). Sources: {Object.entries(result.sources).map(([k, v]) => `${k} ${v}`).join(", ")}. {result.needsReview} need review.{result.llmModel ? ` LLM: ${result.llmModel}.` : ""}
        </Notice>
      ) : null}

      <Card>
        <Txt sub>Required columns: date, description and amount (or separate Debit/Credit). Duplicates are checked against your database and within the file before anything is saved.</Txt>
        <Row><Button title={file ? "Choose a different file" : "Choose CSV file"} onPress={pick} busy={busy && !rows} />{file ? <Txt sub>{file.name} · {a?.rowCount} rows</Txt> : null}</Row>
      </Card>

      {a && mapping ? (
        <Card title="Bank and columns">
          <Select label="Bank — applies to every row" value={bank} options={meta.banks} onChange={(b) => chooseBank(b)} width={220} />
          <Txt small sub>{bank && a.bank === bank ? `Pre-selected from: ${a.bankWhy}.` : bank ? "" : "Couldn't detect the bank — please choose."}</Txt>
          {bank ? (
            <>
              <Segmented value={split ? "Debit and Credit columns" : "One amount column"} options={["One amount column", "Debit and Credit columns"] as const} onChange={(v) => setSplit(v.startsWith("Debit"))} />
              <Row style={{ alignItems: "flex-end" }}>
                {sel("Date column", "date")}
                {sel("Description column", "description")}
                {split ? <>{sel("Debit (charges)", "debit")}{sel("Credit (refunds/payments)", "credit")}</> : sel("Amount column", "amount")}
              </Row>
              <Row style={{ alignItems: "flex-end" }}>
                {sel("Category (optional)", "category")}
                {sel("Bank column (optional)", "bank")}
                {sel("Shared (optional)", "shared")}
                {sel("Settled (optional)", "settled")}
              </Row>
              {split ? <Txt small sub>Amount = Debit − Credit, so charges are positive and refunds negative.</Txt> : <Checkbox value={negative} onChange={setNegative} label={`${bank} exports charges as negative numbers`} />}
              <Checkbox value={remember} onChange={setRemember} label={`Remember this mapping and sign convention for ${bank}`} />
              <Checkbox value={useLlm} onChange={setUseLlm} label="Use LM Studio fallback to categorize" />
              {!amountOk ? <Notice kind="warn">Pick date, description and amount (or debit + credit) columns.</Notice> : null}
              <Row><Button title="Analyze file" disabled={!amountOk} busy={busy && !!rows === false} onPress={analyze} /></Row>
            </>
          ) : null}
        </Card>
      ) : null}

      {rows && counts ? (
        <>
          <Notice kind="success">{rows.length} rows · {counts.dup} possible duplicate(s) · {counts.tr} payment/transfer(s) · {counts.miss} missing date(s) · {counts.shared} shared</Notice>
          <Card title="Preview — choose what to import">
            <Txt small sub>Exact duplicates and card payments/transfers default to Skip. Matches with a different date or description need your decision. Tick Shared to split a row with the roommate.</Txt>
            <Table
              rowKey={(r) => String(r.index)}
              rows={rows}
              columns={[
                { key: "act", title: "Action", width: 170, render: (r) => {
                  const act = action(r);
                  const set = (v: "Import" | "Skip") => { setDec({ ...dec, [r.index]: { ...dec[r.index], skip: v === "Skip" } }); };
                  return <Segmented value={act === "pending" ? null : act === "import" ? "Import" : "Skip"} options={["Import", "Skip"] as const} onChange={set} />;
                } },
                { key: "sh", title: "Shared", width: 70, render: (r) => <Checkbox value={dec[r.index]?.shared ?? !!r.shared} onChange={(v) => setDec({ ...dec, [r.index]: { ...dec[r.index], shared: v } })} /> },
                { key: "flag", title: "Flag", width: 240, render: (r) => (
                  <View style={{ gap: 2 }}>
                    {r.date_missing ? <Txt small color={t.warn}>missing date</Txt> : null}
                    {r.isTransfer ? <Txt small color={t.warn}>payment/transfer</Txt> : null}
                    {r.duplicate ? <Txt small color={r.duplicate.exact ? t.sub : t.bad}>{r.duplicate.exact ? "exact duplicate" : `possible duplicate (${r.duplicate.daysApart}d apart, ${Math.round(r.duplicate.score * 100)}%)`} of {r.duplicate.match.date} · {r.duplicate.match.description} · {money(r.duplicate.match.amount)} {r.duplicate.source === "file" ? "(earlier in file)" : ""}</Txt> : null}
                  </View>
                ) },
                { key: "d", title: "Date", width: 130, render: (r) => (r.date_missing ? <Field value={dec[r.index]?.date ?? ""} onChangeText={(v) => setDec({ ...dec, [r.index]: { ...dec[r.index], date: v } })} placeholder={r.date_raw || "YYYY-MM-DD"} /> : <Txt>{r.date}</Txt>) },
                { key: "b", title: "Bank", width: 80, value: (r) => r.bank },
                { key: "x", title: "Description", width: 240, value: (r) => r.description },
                { key: "a", title: "Amount", width: 95, align: "right", value: (r) => money(r.amount) },
              ]}
            />
            {pending.length ? <Notice kind="warn">{pending.length} possible duplicate(s) still need a decision (choose Import or Skip).</Notice> : null}
            {undated.length ? <Notice kind="warn">{undated.length} row(s) to import still need a date (or choose Skip).</Notice> : null}
            <Row><Button title={`Categorize & import ${keep.length} row(s)`} disabled={blocked} busy={busy} onPress={commit} /></Row>
          </Card>
        </>
      ) : null}
      <H2>{" "}</H2>
    </Screen>
  );
}
