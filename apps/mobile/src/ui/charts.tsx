import { useState, type ReactNode } from "react";
import { Platform, View } from "react-native";
import Svg, { G, Line, Path, Rect, Text as SvgTextBase, Circle, type TextProps } from "react-native-svg";
import { compactMoney, money } from "../format";
import { Row, Txt } from "./components";
import { FLOW_COLORS, SERIES, useTheme } from "./theme";

/** SVG text with the platform's UI font (the browser would otherwise fall back to a serif font). */
const SvgText = (props: TextProps) => <SvgTextBase fontFamily={Platform.select({ web: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif", default: undefined })} {...props} />;

/** Measures its width and hands it to `children`. */
function Measured({ children, height }: { children: (w: number) => ReactNode; height?: number }) {
  const [w, setW] = useState(0);
  return (
    <View style={{ width: "100%", height }} onLayout={(e) => setW(Math.floor(e.nativeEvent.layout.width))}>
      {w > 0 ? children(w) : null}
    </View>
  );
}

export function Legend({ items }: { items: Array<{ label: string; color: string }> }) {
  return (
    <Row style={{ gap: 12 }}>
      {items.map((i) => (
        <Row key={i.label} style={{ gap: 5 }} wrap={false}>
          <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: i.color }} />
          <Txt small>{i.label}</Txt>
        </Row>
      ))}
    </Row>
  );
}

/** Budget vs actual per category, as grouped horizontal bars. */
export function GroupedBars({ rows }: { rows: Array<{ label: string; a: number; b: number }>; }) {
  const t = useTheme();
  const rowH = 30;
  const max = Math.max(1, ...rows.flatMap((r) => [r.a, r.b]));
  return (
    <View style={{ gap: 6 }}>
      <Legend items={[{ label: "Budget", color: SERIES[0]! }, { label: "Actual", color: SERIES[1]! }]} />
      <Measured height={rows.length * rowH + 4}>
        {(w) => {
          const labelW = Math.min(130, w * 0.32);
          const plotW = w - labelW - 70;
          return (
            <Svg width={w} height={rows.length * rowH + 4}>
              {rows.map((r, i) => (
                <G key={r.label} y={i * rowH}>
                  <SvgText x={0} y={14} fontSize={12} fill={t.text}>{r.label.length > 18 ? `${r.label.slice(0, 17)}…` : r.label}</SvgText>
                  <Rect x={labelW} y={3} width={Math.max(1, (Math.max(0, r.a) / max) * plotW)} height={9} rx={2} fill={SERIES[0]} />
                  <Rect x={labelW} y={14} width={Math.max(1, (Math.max(0, r.b) / max) * plotW)} height={9} rx={2} fill={SERIES[1]} />
                  <SvgText x={labelW + Math.max(1, (Math.max(0, Math.max(r.a, r.b)) / max) * plotW) + 6} y={20} fontSize={11} fill={t.sub}>{compactMoney(r.b)}</SvgText>
                </G>
              ))}
            </Svg>
          );
        }}
      </Measured>
    </View>
  );
}

export interface LineSeries {
  name: string;
  color: string;
  points: Array<{ x: string; y: number }>;
}

export function LineChart({ series, height = 220 }: { series: LineSeries[]; height?: number }) {
  const t = useTheme();
  const xs = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort();
  const ys = series.flatMap((s) => s.points.map((p) => p.y));
  const maxY = Math.max(1, ...ys);
  const minY = Math.min(0, ...ys);
  return (
    <View style={{ gap: 6 }}>
      <Legend items={series.map((s) => ({ label: s.name, color: s.color }))} />
      <Measured height={height}>
        {(w) => {
          const L = 52, B = 22, T = 6, R = 10;
          const pw = w - L - R, ph = height - B - T;
          const X = (i: number) => L + (xs.length <= 1 ? pw / 2 : (i / (xs.length - 1)) * pw);
          const Y = (v: number) => T + ph - ((v - minY) / (maxY - minY || 1)) * ph;
          const step = Math.max(1, Math.ceil(xs.length / Math.max(2, Math.floor(pw / 60))));
          return (
            <Svg width={w} height={height}>
              {[0, 0.25, 0.5, 0.75, 1].map((f) => {
                const v = minY + (maxY - minY) * f;
                return (
                  <G key={f}>
                    <Line x1={L} x2={w - R} y1={Y(v)} y2={Y(v)} stroke={t.line} strokeWidth={1} />
                    <SvgText x={L - 6} y={Y(v) + 4} fontSize={10} fill={t.sub} textAnchor="end">{compactMoney(v)}</SvgText>
                  </G>
                );
              })}
              {xs.map((x, i) => (i % step === 0 ? <SvgText key={x} x={X(i)} y={height - 6} fontSize={10} fill={t.sub} textAnchor="middle">{x}</SvgText> : null))}
              {series.map((s) => {
                const pts = s.points.map((p) => ({ x: X(xs.indexOf(p.x)), y: Y(p.y) })).sort((a, b) => a.x - b.x);
                return (
                  <G key={s.name}>
                    <Path d={pts.map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join(" ")} stroke={s.color} strokeWidth={2} fill="none" />
                    {pts.length < 40 ? pts.map((p, i) => <Circle key={i} cx={p.x} cy={p.y} r={2.5} fill={s.color} />) : null}
                  </G>
                );
              })}
            </Svg>
          );
        }}
      </Measured>
    </View>
  );
}

export function Donut({ slices }: { slices: Array<{ label: string; value: number }> }) {
  const t = useTheme();
  const total = slices.reduce((a, s) => a + s.value, 0);
  if (total <= 0) return <Txt sub>No spending to show.</Txt>;
  const size = 200, r = 80, inner = 50, c = size / 2;
  let angle = -Math.PI / 2;
  const arcs = slices.map((s, i) => {
    const a0 = angle;
    const a1 = angle + (s.value / total) * Math.PI * 2;
    angle = a1;
    const big = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad: number, a: number) => `${c + rad * Math.cos(a)},${c + rad * Math.sin(a)}`;
    const full = a1 - a0 >= Math.PI * 2 - 1e-6;
    const d = full
      ? `M${c - r},${c} a${r},${r} 0 1,0 ${2 * r},0 a${r},${r} 0 1,0 ${-2 * r},0 M${c - inner},${c} a${inner},${inner} 0 1,1 ${2 * inner},0 a${inner},${inner} 0 1,1 ${-2 * inner},0`
      : `M${p(r, a0)} A${r},${r} 0 ${big} 1 ${p(r, a1)} L${p(inner, a1)} A${inner},${inner} 0 ${big} 0 ${p(inner, a0)} Z`;
    return { d, color: SERIES[i % SERIES.length]!, ...s };
  });
  return (
    <View style={{ alignItems: "center", gap: 8 }}>
      <Svg width={size} height={size}>
        {arcs.map((a) => <Path key={a.label} d={a.d} fill={a.color} fillRule="evenodd" />)}
        <SvgText x={c} y={c + 4} textAnchor="middle" fontSize={13} fontWeight="600" fill={t.text}>{compactMoney(total)}</SvgText>
      </Svg>
      <View style={{ alignSelf: "stretch", gap: 3 }}>
        {arcs.map((a) => (
          <Row key={a.label} style={{ justifyContent: "space-between" }} wrap={false}>
            <Row wrap={false} style={{ gap: 6 }}>
              <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: a.color }} />
              <Txt small>{a.label}</Txt>
            </Row>
            <Txt small sub>{money(a.value)} · {Math.round((a.value / total) * 100)}%</Txt>
          </Row>
        ))}
      </View>
    </View>
  );
}

export interface SankeyData {
  labels: string[];
  source: number[];
  target: number[];
  value: number[];
  gross: number;
}

/** Gross income -> deductions / take-home -> spending categories. Percentages are of gross income. */
export function Sankey({ data }: { data: SankeyData }) {
  const t = useTheme();
  const n = data.labels.length;
  const depth = new Array<number>(n).fill(0);
  for (let pass = 0; pass < n; pass++) data.source.forEach((s, i) => (depth[data.target[i]!] = Math.max(depth[data.target[i]!]!, depth[s]! + 1)));
  const cols = Math.max(...depth) + 1;
  const inV = new Array<number>(n).fill(0), outV = new Array<number>(n).fill(0);
  data.value.forEach((v, i) => { outV[data.source[i]!]! += v; inV[data.target[i]!]! += v; });
  const nodeV = data.labels.map((_, i) => Math.max(inV[i]!, outV[i]!));
  const colNodes = Array.from({ length: cols }, (_, c) => data.labels.map((_, i) => i).filter((i) => depth[i] === c));
  const height = Math.max(320, Math.max(...colNodes.map((c) => c.length)) * 30);
  return (
    <Measured height={height}>
      {(w) => {
        const nodeW = 12, padY = 14, labelW = Math.min(170, w * 0.28);
        const usableW = w - labelW - nodeW;
        const colX = (c: number) => (cols === 1 ? 0 : (c / (cols - 1)) * usableW);
        // one scale for all columns, the tallest one fills the height
        const need = (c: number) => colNodes[c]!.reduce((a, i) => a + nodeV[i]!, 0);
        const scale = Math.min(...colNodes.map((nodes, c) => (height - 4 - (nodes.length - 1) * padY) / Math.max(1e-9, need(c))));
        const pos = new Map<number, { x: number; y: number; h: number }>();
        colNodes.forEach((nodes, c) => {
          const total = need(c) * scale + (nodes.length - 1) * padY;
          let y = (height - total) / 2;
          for (const i of nodes) {
            pos.set(i, { x: colX(c), y, h: Math.max(2, nodeV[i]! * scale) });
            y += nodeV[i]! * scale + padY;
          }
        });
        const outOff = new Array<number>(n).fill(0), inOff = new Array<number>(n).fill(0);
        const color = (i: number) => FLOW_COLORS[data.labels[i]!] ?? SERIES[(i + 2) % SERIES.length]!;
        const links = data.value.map((v, k) => {
          const s = data.source[k]!, d = data.target[k]!;
          const a = pos.get(s)!, b = pos.get(d)!;
          const y0 = a.y + outOff[s]! + (v * scale) / 2, y1 = b.y + inOff[d]! + (v * scale) / 2;
          outOff[s]! += v * scale;
          inOff[d]! += v * scale;
          const x0 = a.x + nodeW, x1 = b.x, mx = (x0 + x1) / 2;
          return { d: `M${x0},${y0} C${mx},${y0} ${mx},${y1} ${x1},${y1}`, width: Math.max(1, v * scale), color: color(s), key: k };
        });
        return (
          <Svg width={w} height={height}>
            {links.map((l) => <Path key={l.key} d={l.d} stroke={l.color} strokeOpacity={0.35} strokeWidth={l.width} fill="none" />)}
            {data.labels.map((label, i) => {
              const p = pos.get(i)!;
              const right = depth[i] === cols - 1 && cols > 1;
              const pct = data.gross > 0 ? ` · ${Math.round((nodeV[i]! / data.gross) * 100)}%` : "";
              return (
                <G key={label}>
                  <Rect x={p.x} y={p.y} width={nodeW} height={p.h} fill={color(i)} rx={2} />
                  <SvgText x={right ? p.x + nodeW + 6 : p.x + nodeW + 6} y={p.y + p.h / 2 + 4} fontSize={11} fill={t.text}>{`${label.length > 22 ? `${label.slice(0, 21)}…` : label} ${compactMoney(nodeV[i]!)}${pct}`}</SvgText>
                </G>
              );
            })}
          </Svg>
        );
      }}
    </Measured>
  );
}
