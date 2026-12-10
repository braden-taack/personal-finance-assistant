import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { DEFAULT_CATEGORIES } from "@ft/core";
import { loadStatus } from "./src/storage/loadStatus";
import type { AppStatus } from "./src/storage/status";

export default function App() {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadStatus().then(setStatus, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Finance Tracker</Text>
      <View style={styles.card}>
        <Text style={styles.label}>Database</Text>
        {status && (
          <Text testID="status">
            Schema v{status.schemaVersion} via {status.mode === "server" ? "local server" : "on-device SQLite"}
          </Text>
        )}
        {error && <Text style={styles.error}>Not connected: {error}. Start the server with `npm run dev`.</Text>}
        {!status && !error && <Text>Connecting…</Text>}
      </View>
      <View style={styles.card}>
        <Text style={styles.label}>Budget categories (from @ft/core)</Text>
        <Text>{DEFAULT_CATEGORIES.length} categories</Text>
      </View>
      <StatusBar style="auto" />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 24, paddingTop: 64, backgroundColor: "#fff", gap: 16 },
  title: { fontSize: 28, fontWeight: "700" },
  card: { padding: 16, borderRadius: 12, borderWidth: 1, borderColor: "#ddd", gap: 4 },
  label: { fontWeight: "600" },
  error: { color: "#b00020" },
});
