import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { useEffect, useState, type ComponentType } from "react";
import { Platform, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { AppProvider } from "./src/state";
import Dashboard from "./src/screens/Dashboard";
import Assistant from "./src/screens/Assistant";
import Budget from "./src/screens/Budget";
import Import from "./src/screens/Import";
import Paychecks from "./src/screens/Paychecks";
import Planning from "./src/screens/Planning";
import Review from "./src/screens/Review";
import Settings from "./src/screens/Settings";
import Shared from "./src/screens/Shared";
import Transactions from "./src/screens/Transactions";
import LockGate from "./src/security/LockGate";
import { Button, Notice, Txt } from "./src/ui/components";
import { useTheme } from "./src/ui/theme";

interface Page {
  key: string;
  label: string;
  Component: ComponentType;
}

const PAGES: Page[] = [
  { key: "dashboard", label: "Dashboard", Component: Dashboard },
  { key: "transactions", label: "Transactions", Component: Transactions },
  { key: "import", label: "Import", Component: Import },
  { key: "review", label: "Review", Component: Review },
  { key: "assistant", label: "Assistant", Component: Assistant },
  { key: "budget", label: "Budget", Component: Budget },
  { key: "paychecks", label: "Paychecks", Component: Paychecks },
  { key: "planning", label: "Planning", Component: Planning },
  { key: "shared", label: "Shared", Component: Shared },
  { key: "settings", label: "Settings", Component: Settings },
];

function Shell() {
  const t = useTheme();
  const insets = useSafeAreaInsets(); // notch / Dynamic Island on top, home indicator at the bottom (all 0 on the web)
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const [key, setKey] = useState(() => (Platform.OS === "web" && typeof location !== "undefined" ? location.hash.slice(1) : "") || "dashboard");
  useEffect(() => {
    if (Platform.OS === "web" && typeof location !== "undefined") location.hash = key;
  }, [key]);
  const page = PAGES.find((p) => p.key === key) ?? PAGES[0]!;
  const Active = page.Component;

  const nav = (
    <>
      {PAGES.map((p) => {
        const active = p.key === page.key;
        return (
          <Pressable key={p.key} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => setKey(p.key)}
            style={{ paddingVertical: wide ? 10 : 12, paddingHorizontal: 14, borderRadius: 8, backgroundColor: active ? t.chip : "transparent", borderBottomWidth: !wide && active ? 2 : 0, borderBottomColor: t.primary }}>
            <Txt bold={active} color={active ? t.primary : t.text}>{p.label}</Txt>
          </Pressable>
        );
      })}
    </>
  );

  return (
    <View style={{ flex: 1, backgroundColor: t.bg, flexDirection: wide ? "row" : "column", paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }}>
      {wide ? (
        <View style={{ width: 200, padding: 12, gap: 4, backgroundColor: t.card, borderRightWidth: 1, borderRightColor: t.line }}>
          <Txt bold style={{ fontSize: 17, paddingHorizontal: 14, paddingVertical: 10 }}>Finance Tracker</Txt>
          {nav}
        </View>
      ) : (
        <View style={{ backgroundColor: t.card, borderBottomWidth: 1, borderBottomColor: t.line }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 8 }}>{nav}</ScrollView>
        </View>
      )}
      <View style={{ flex: 1 }}>
        <Active />
      </View>
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
    <LockGate>
    <AppProvider
      fallback={(error, retry) => (
        <View style={{ flex: 1, padding: 24, justifyContent: "center", gap: 12, maxWidth: 560, alignSelf: "center" }}>
          <Txt bold style={{ fontSize: 22 }}>Finance Tracker</Txt>
          {error ? (
            <>
              <Notice kind="error">{error}</Notice>
              <Button title="Try again" onPress={retry} />
            </>
          ) : (
            <Txt sub>Connecting…</Txt>
          )}
        </View>
      )}
    >
      <Shell />
      <StatusBar style="auto" />
    </AppProvider>
    </LockGate>
    </SafeAreaProvider>
  );
}
