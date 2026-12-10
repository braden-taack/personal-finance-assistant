import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";

export async function saveBackupFile(filename: string, text: string): Promise<string> {
  const file = new File(Paths.cache, filename);
  if (file.exists) file.delete();
  file.create();
  file.write(text);
  if (!(await Sharing.isAvailableAsync())) throw new Error("Sharing isn't available on this device.");
  await Sharing.shareAsync(file.uri, { mimeType: "application/json", dialogTitle: "Save your Finance Tracker backup" });
  try { file.delete(); } catch { /* the cache is cleared by the system anyway */ }
  return `Backup ready: ${filename}. Choose Save to Files (or AirDrop it to your computer). It contains your transactions, so keep it private.`;
}
