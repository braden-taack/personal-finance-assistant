import { useState, type ReactNode } from "react";
import { ActivityIndicator, FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { useTheme } from "./theme";

export function Txt({ children, style, bold, sub, small, color, selectable }: { children?: ReactNode; style?: StyleProp<TextStyle>; bold?: boolean; sub?: boolean; small?: boolean; color?: string; selectable?: boolean }) {
  const t = useTheme();
  return (
    <Text selectable={selectable} style={[{ color: color ?? (sub ? t.sub : t.text), fontSize: small ? 12 : 14, lineHeight: small ? 17 : 20 }, bold && { fontWeight: "600" }, style]}>
      {children}
    </Text>
  );
}

export const H1 = ({ children }: { children: ReactNode }) => <Txt style={{ fontSize: 24, lineHeight: 30, fontWeight: "700", marginBottom: 4 }}>{children}</Txt>;
export const H2 = ({ children }: { children: ReactNode }) => <Txt style={{ fontSize: 17, lineHeight: 24, fontWeight: "600", marginTop: 8 }}>{children}</Txt>;

export function Screen({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  const t = useTheme();
  return (
    <ScrollView style={{ flex: 1, backgroundColor: t.bg }} contentContainerStyle={{ padding: 16, gap: 12, maxWidth: 1200, width: "100%", alignSelf: "center" }} keyboardShouldPersistTaps="handled">
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <H1>{title}</H1>
        {right}
      </View>
      {children}
    </ScrollView>
  );
}

export function Card({ children, style, title }: { children: ReactNode; style?: StyleProp<ViewStyle>; title?: string }) {
  const t = useTheme();
  return (
    <View style={[{ backgroundColor: t.card, borderRadius: 12, borderWidth: 1, borderColor: t.line, padding: 14, gap: 8 }, style]}>
      {title ? <Txt bold style={{ fontSize: 15 }}>{title}</Txt> : null}
      {children}
    </View>
  );
}

export function Row({ children, style, wrap = true }: { children: ReactNode; style?: StyleProp<ViewStyle>; wrap?: boolean }) {
  return <View style={[{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: wrap ? "wrap" : "nowrap" }, style]}>{children}</View>;
}

export function Button({ title, onPress, kind = "primary", disabled, busy, small }: { title: string; onPress: () => void; kind?: "primary" | "secondary" | "danger"; disabled?: boolean; busy?: boolean; small?: boolean }) {
  const t = useTheme();
  const bg = kind === "primary" ? t.primary : kind === "danger" ? t.bad : t.chip;
  const fg = kind === "secondary" ? t.text : t.primaryText;
  return (
    <Pressable accessibilityRole="button" disabled={disabled || busy} onPress={onPress} style={({ pressed }) => [{ backgroundColor: bg, borderRadius: 8, paddingVertical: small ? 6 : 10, paddingHorizontal: small ? 10 : 16, opacity: disabled ? 0.45 : pressed ? 0.8 : 1, flexDirection: "row", gap: 6, alignItems: "center" }]}>
      {busy ? <ActivityIndicator size="small" color={fg} /> : null}
      <Text style={{ color: fg, fontWeight: "600", fontSize: small ? 13 : 14 }}>{title}</Text>
    </Pressable>
  );
}

export function Field({ label, value, onChangeText, placeholder, keyboardType, width, multiline, secureTextEntry, onSubmit }: { onSubmit?: () => void; label?: string; value: string; onChangeText: (v: string) => void; placeholder?: string; keyboardType?: "default" | "numeric" | "decimal-pad"; width?: number; multiline?: boolean; secureTextEntry?: boolean }) {
  const t = useTheme();
  return (
    <View style={{ gap: 3, width }}>
      {label ? <Txt small sub>{label}</Txt> : null}
      <TextInput
        value={value} onChangeText={onChangeText} placeholder={placeholder} placeholderTextColor={t.sub} keyboardType={keyboardType} multiline={multiline} secureTextEntry={secureTextEntry} onSubmitEditing={onSubmit} autoCapitalize="none" autoCorrect={false}
        style={{ borderWidth: 1, borderColor: t.line, backgroundColor: t.input, color: t.text, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, minWidth: 90, fontSize: 14, minHeight: multiline ? 80 : undefined }}
      />
    </View>
  );
}

export function Checkbox({ value, onChange, label, disabled }: { value: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  const t = useTheme();
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: value, disabled }} disabled={disabled} onPress={() => onChange(!value)} style={{ flexDirection: "row", alignItems: "center", gap: 8, opacity: disabled ? 0.5 : 1 }}>
      <View style={{ width: 20, height: 20, borderRadius: 5, borderWidth: 1.5, borderColor: value ? t.primary : t.sub, backgroundColor: value ? t.primary : "transparent", alignItems: "center", justifyContent: "center" }}>
        {value ? <Text style={{ color: t.primaryText, fontSize: 13, fontWeight: "700", lineHeight: 15 }}>✓</Text> : null}
      </View>
      {label ? <Txt>{label}</Txt> : null}
    </Pressable>
  );
}

/** A dropdown: shows the current value and opens a list. Works the same on web and native. */
export function Select<T extends string>({ label, value, options, onChange, placeholder = "Choose…", width, allowClear }: { label?: string; value: T | null; options: readonly T[]; onChange: (v: T) => void; placeholder?: string; width?: number; allowClear?: boolean }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 3, width }}>
      {label ? <Txt small sub>{label}</Txt> : null}
      <Pressable accessibilityRole="button" onPress={() => setOpen(true)} style={{ borderWidth: 1, borderColor: t.line, backgroundColor: t.input, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 9, minWidth: 120, flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
        <Txt color={value ? t.text : t.sub}>{value ?? placeholder}</Txt>
        <Txt sub>▾</Txt>
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={{ flex: 1, backgroundColor: "#0008", justifyContent: "center", padding: 24 }} onPress={() => setOpen(false)}>
          <View style={{ backgroundColor: t.card, borderRadius: 12, maxHeight: "75%", maxWidth: 480, width: "100%", alignSelf: "center", overflow: "hidden" }}>
            <FlatList
              data={allowClear ? (["" as T, ...options]) : [...options]}
              keyExtractor={(o, i) => `${o}-${i}`}
              renderItem={({ item }) => (
                <Pressable accessibilityRole="menuitem" onPress={() => { onChange(item); setOpen(false); }} style={{ padding: 14, borderBottomWidth: 1, borderBottomColor: t.line, backgroundColor: item === value ? t.chip : undefined }}>
                  <Txt bold={item === value}>{item === "" ? "(none)" : item}</Txt>
                </Pressable>
              )}
            />
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T | null; options: readonly T[]; onChange: (v: T) => void }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", backgroundColor: t.chip, borderRadius: 8, padding: 2 }}>
      {options.map((o) => (
        <Pressable key={o} accessibilityRole="button" accessibilityState={{ selected: o === value }} onPress={() => onChange(o)} style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 6, backgroundColor: o === value ? t.card : "transparent" }}>
          <Txt bold={o === value}>{o}</Txt>
        </Pressable>
      ))}
    </View>
  );
}

export function Chip({ label, selected, onPress }: { label: string; selected?: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: !!selected }} style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: 14, backgroundColor: selected ? t.primary : t.chip }}>
      <Text style={{ color: selected ? t.primaryText : t.text, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

export function Metric({ label, value, color }: { label: string; value: string; color?: string }) {
  const t = useTheme();
  return (
    <View style={{ flexGrow: 1, flexBasis: 140, backgroundColor: t.card, borderWidth: 1, borderColor: t.line, borderRadius: 12, padding: 12 }}>
      <Txt small sub>{label}</Txt>
      <Txt style={{ fontSize: 20, lineHeight: 26, fontWeight: "700" }} color={color}>{value}</Txt>
    </View>
  );
}

export function Notice({ kind = "info", children }: { kind?: "info" | "error" | "success" | "warn"; children: ReactNode }) {
  const t = useTheme();
  const c = kind === "error" ? t.bad : kind === "success" ? t.good : kind === "warn" ? t.warn : t.primary;
  return (
    <View style={{ borderLeftWidth: 4, borderLeftColor: c, backgroundColor: t.card, borderRadius: 6, padding: 10, borderWidth: 1, borderColor: t.line }}>
      <Txt>{children}</Txt>
    </View>
  );
}

export const Loading = () => (
  <View style={{ padding: 24, alignItems: "center" }}>
    <ActivityIndicator />
  </View>
);

export interface Column<R> {
  key: string;
  title: string;
  width?: number;
  align?: "left" | "right";
  render?: (row: R, index: number) => ReactNode;
  value?: (row: R) => string | number | null | undefined;
  color?: (row: R) => string | undefined;
}

/** A simple table that scrolls sideways when it doesn't fit (phones). */
export function Table<R>({ columns, rows, rowKey, bold, onRowPress, empty = "Nothing here." }: { columns: Column<R>[]; rows: R[]; rowKey: (r: R, i: number) => string; bold?: (r: R) => boolean; onRowPress?: (r: R) => void; empty?: string }) {
  const t = useTheme();
  if (!rows.length) return <Txt sub>{empty}</Txt>;
  const w = (c: Column<R>) => c.width ?? 110;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ minWidth: "100%" }}>
      <View style={{ minWidth: "100%" }}>
        <View style={{ flexDirection: "row", borderBottomWidth: 1, borderBottomColor: t.line, paddingBottom: 6 }}>
          {columns.map((c) => (
            <View key={c.key} style={{ width: w(c), paddingHorizontal: 6 }}>
              <Txt small sub bold style={{ textAlign: c.align === "right" ? "right" : "left" }}>{c.title}</Txt>
            </View>
          ))}
        </View>
        {rows.map((r, i) => (
          <Pressable key={rowKey(r, i)} disabled={!onRowPress} onPress={() => onRowPress?.(r)} style={(state) => ({ flexDirection: "row", alignItems: "center", paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: t.line, backgroundColor: (state as { hovered?: boolean }).hovered && onRowPress ? t.chip : undefined })}>
            {columns.map((c) => (
              <View key={c.key} style={{ width: w(c), paddingHorizontal: 6 }}>
                {c.render ? c.render(r, i) : <Txt bold={bold?.(r)} color={c.color?.(r)} style={{ textAlign: c.align === "right" ? "right" : "left" }}>{String(c.value?.(r) ?? "")}</Txt>}
              </View>
            ))}
          </Pressable>
        ))}
      </View>
    </ScrollView>
  );
}

export const styles = StyleSheet.create({ flex1: { flex: 1 } });

export interface ListField {
  key: string;
  label: string;
  width?: number;
  options?: readonly string[];
}

/** A list of rows the user can add to and remove from. Values are kept as strings; the server cleans them up. */
export function ListEditor({ items, onChange, fields, blank, addLabel }: { items: Array<Record<string, string>>; onChange: (items: Array<Record<string, string>>) => void; fields: ListField[]; blank: Record<string, string>; addLabel: string }) {
  return (
    <View style={{ gap: 8 }}>
      {items.map((it, i) => (
        <Row key={i} style={{ alignItems: "flex-end" }}>
          {fields.map((f) =>
            f.options ? (
              <Select key={f.key} label={i === 0 ? f.label : undefined} value={it[f.key] || null} options={f.options} width={f.width ?? 130} onChange={(v) => onChange(items.map((x, j) => (j === i ? { ...x, [f.key]: v } : x)))} />
            ) : (
              <Field key={f.key} label={i === 0 ? f.label : undefined} value={it[f.key] ?? ""} width={f.width ?? 110} onChangeText={(v) => onChange(items.map((x, j) => (j === i ? { ...x, [f.key]: v } : x)))} />
            ),
          )}
          <Button small kind="secondary" title="✕" onPress={() => onChange(items.filter((_, j) => j !== i))} />
        </Row>
      ))}
      <Row><Button small kind="secondary" title={`+ ${addLabel}`} onPress={() => onChange([...items, { ...blank }])} /></Row>
    </View>
  );
}
