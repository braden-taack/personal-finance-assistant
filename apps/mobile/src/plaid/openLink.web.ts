interface PlaidHandler { open(): void; destroy(): void }
interface PlaidGlobal { create(cfg: { token: string; onSuccess: (publicToken: string, meta?: { institution?: { name?: string } }) => void; onExit: () => void }): PlaidHandler }

const SCRIPT = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";

/** Plaid's script is fetched only now, when the owner asks to connect a bank; with Plaid off nothing from Plaid is ever loaded. */
function loadScript(): Promise<PlaidGlobal> {
  const w = window as unknown as { Plaid?: PlaidGlobal };
  if (w.Plaid) return Promise.resolve(w.Plaid);
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = SCRIPT;
    el.async = true;
    el.onload = () => (w.Plaid ? resolve(w.Plaid) : reject(new Error("Plaid's script loaded but isn't available.")));
    el.onerror = () => reject(new Error("Couldn't load Plaid's login window (are you online?)."));
    document.head.appendChild(el);
  });
}

export async function openPlaidLink(linkToken: string): Promise<{ publicToken: string; institution: string } | null> {
  const Plaid = await loadScript();
  return new Promise((resolve) => {
    const handler = Plaid.create({
      token: linkToken,
      onSuccess: (publicToken, meta) => { resolve({ publicToken, institution: meta?.institution?.name ?? "" }); handler.destroy(); },
      onExit: () => { resolve(null); handler.destroy(); },
    });
    handler.open();
  });
}
