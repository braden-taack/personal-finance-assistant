/**
 * The only runtime globals core relies on. They exist in browsers, Node 18+ and React Native/Hermes, but core is
 * compiled without DOM or Node typings so that platform-specific APIs can't creep in. Anything else must be injected.
 */
declare class AbortSignal {}
declare class AbortController {
  readonly signal: AbortSignal;
  abort(): void;
}
declare function setTimeout(fn: (...args: never[]) => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;
declare function fetch(
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>;
