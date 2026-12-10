import { useColorScheme } from "react-native";

const light = { bg: "#f6f7f9", card: "#ffffff", text: "#1b1f24", sub: "#667085", line: "#e4e7ec", primary: "#2457c5", primaryText: "#ffffff", good: "#1a7f37", bad: "#cf222e", warn: "#b54708", chip: "#eef1f6", input: "#ffffff" };
const dark: typeof light = { bg: "#0f1115", card: "#181b21", text: "#eceff4", sub: "#9aa4b2", line: "#2a2f38", primary: "#6e9bf5", primaryText: "#0f1115", good: "#3fb950", bad: "#ff7b72", warn: "#f0a35e", chip: "#232830", input: "#1f232a" };

export type Theme = typeof light;
export const useTheme = (): Theme => (useColorScheme() === "dark" ? dark : light);

/** Fixed colors for the charts (readable in both themes). */
export const SERIES = ["#3B6FB6", "#E08E2B", "#4DAA7F", "#C0589E", "#7B6DD8", "#D1495B", "#4C9BE8", "#D9A441", "#8A7F72", "#5FB0C9"];
export const FLOW_COLORS: Record<string, string> = {
  "Gross income": "#3B6FB6", "Take-home": "#1F9E89", Taxes: "#D1495B", "Other deductions": "#E08E2B", "401k": "#6A9F3A",
  "Employer 401k match": "#8DB863", Leftover: "#2FB59B", "Shortfall (spent more than take-home)": "#B23A48",
};
