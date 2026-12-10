import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { FinanceService } from "@ft/core";
import { createApi } from "./api/createApi";

export type Meta = Awaited<ReturnType<FinanceService["meta"]>>;

interface AppState {
  api: FinanceService;
  meta: Meta;
  /** Re-read categories, banks and month lists after something changed them. */
  refreshMeta: () => Promise<void>;
  /** Increments whenever data changes, so open screens know to reload. */
  version: number;
  bump: () => void;
}

const Ctx = createContext<AppState | null>(null);

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp outside AppProvider");
  return v;
}

export function AppProvider({ children, fallback }: { children: ReactNode; fallback: (error: string | null, retry: () => void) => ReactNode }) {
  const [state, setState] = useState<{ api: FinanceService; meta: Meta } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setError(null);
    createApi()
      .then(async (api) => ({ api, meta: await api.meta() }))
      .then((s) => live && setState(s), (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => void (live = false);
  }, [attempt]);

  const refreshMeta = useCallback(async () => {
    setState((s) => s);
    const api = stateRef.current?.api;
    if (api) setState({ api, meta: await api.meta() });
  }, []);
  const stateRef = useRef(state);
  stateRef.current = state;
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  if (!state) return <>{fallback(error, () => setAttempt((a) => a + 1))}</>;
  return <Ctx.Provider value={{ ...state, refreshMeta, version, bump }}>{children}</Ctx.Provider>;
}

/** Load data; reloads when `deps` or the app's data version change. Keeps the previous value while reloading. */
export function useLoad<T>(fn: (api: FinanceService) => Promise<T>, deps: readonly unknown[] = []) {
  const { api, version } = useApp();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setLoading(true);
    fn(api).then(
      (d) => my === seq.current && (setData(d), setError(null), setLoading(false)),
      (e: unknown) => my === seq.current && (setError(e instanceof Error ? e.message : String(e)), setLoading(false)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, version, tick, ...deps]);
  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}
