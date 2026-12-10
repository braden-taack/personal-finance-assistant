export async function openPlaidLink(): Promise<never> {
  throw new Error("Connecting a bank is done in the web app (it needs the local server, which keeps Plaid's secret).");
}
