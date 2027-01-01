// Fetches a deployed contract's wasm over Stellar RPC: the contract
// instance gives the wasm hash, the code entry gives the wasm. Ledger keys
// are built and decoded by the engine, so no Stellar JS SDK is needed.

import type { Engine } from "./engine";

export const NETWORKS: Record<string, string> = {
  testnet: "https://soroban-testnet.stellar.org",
};

const CUSTOM_RPC_KEY = "sorograft.customRpc";

/** The last custom RPC URL used, if the browser lets us remember it. */
export function rememberedRpc(): string {
  try {
    return localStorage.getItem(CUSTOM_RPC_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Remembers a custom RPC URL for the next visit; silently a no-op when
 * storage is blocked (private windows, strict settings). */
export function rememberRpc(url: string): void {
  try {
    localStorage.setItem(CUSTOM_RPC_KEY, url);
  } catch {
    // The page works the same without it.
  }
}

/** How long one RPC call may take before the page gives up. */
export const RPC_TIMEOUT_MS = 15_000;

/** Statuses worth one more try: rate limited, or a proxy in trouble. */
const TRANSIENT = new Set([429, 502, 503, 504]);

/**
 * How long to wait before retrying, in ms: the server's `Retry-After`
 * (seconds, or an HTTP date) when present, capped at 5 s, otherwise 1 s.
 */
export function retryDelay(retryAfter: string | null, now = Date.now()): number {
  if (retryAfter) {
    const secs = Number(retryAfter);
    const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(ms)) return Math.min(Math.max(ms, 0), 5000);
  }
  return 1000;
}

async function post(rpcUrl: string, key: string): Promise<Response> {
  try {
    return await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLedgerEntries", params: { keys: [key] } }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "TimeoutError") {
      throw new Error(`the RPC did not answer within ${RPC_TIMEOUT_MS / 1000} s`);
    }
    throw new Error(`could not reach ${rpcUrl} (offline, or the server does not allow browser requests)`);
  }
}

async function getLedgerEntry(rpcUrl: string, key: string): Promise<string> {
  let res = await post(rpcUrl, key);
  if (TRANSIENT.has(res.status)) {
    await new Promise((r) => setTimeout(r, retryDelay(res.headers.get("retry-after"))));
    res = await post(rpcUrl, key);
  }
  if (!res.ok) throw new Error(`${rpcUrl} answered ${res.status}${TRANSIENT.has(res.status) ? " twice" : ""}`);
  const body = (await res.json()) as {
    result?: { entries?: { xdr: string }[] };
    error?: { message?: string };
  };
  if (body.error) throw new Error(`RPC error: ${body.error.message ?? "unknown"}`);
  const entry = body.result?.entries?.[0];
  if (!entry) throw new Error("not found on this network (wrong network, or the entry has been archived)");
  return entry.xdr;
}

/** A wasm hash: 64 hex characters, as upgrade proposals quote it. */
export const isWasmHash = (s: string): boolean => /^[0-9a-f]{64}$/i.test(s);

export async function fetchContractWasm(engine: Engine, contractId: string, rpcUrl: string): Promise<Uint8Array> {
  const instance = await getLedgerEntry(rpcUrl, engine.instanceKey(contractId));
  const code = await getLedgerEntry(rpcUrl, engine.codeKey(instance));
  return engine.codeWasm(code);
}

/** The installed code with this wasm hash, whether or not a contract uses it yet. */
export async function fetchWasmByHash(engine: Engine, wasmHash: string, rpcUrl: string): Promise<Uint8Array> {
  const code = await getLedgerEntry(rpcUrl, engine.codeKeyFromHash(wasmHash));
  return engine.codeWasm(code);
}

/** The wasm hash of a build: SHA-256 of its bytes, as lower-case hex. */
export async function wasmHash(wasm: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", wasm as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface Fetched {
  wasm: Uint8Array;
  /** The wasm hash, which identifies the build on chain. */
  hash: string;
  /** The host of the RPC that answered, e.g. `soroban-testnet.stellar.org`. */
  host: string;
}

/**
 * Why a custom RPC URL can't be used, or null if it can. It must parse and
 * use https, except for a node on this machine (http://localhost or
 * 127.0.0.1), which is handy for a local quickstart container.
 */
export function rpcUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${raw} is not a URL (it should look like https://rpc.example.org)`;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:" || (url.protocol === "http:" && local)) return null;
  return `${url.protocol.replace(":", "")} is not allowed for an RPC URL: use https (http only for localhost)`;
}

/** The host part of an RPC URL, or the URL itself if it doesn't parse. */
export function rpcHost(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).host;
  } catch {
    return rpcUrl;
  }
}

/** Fetches by contract ID or, for 64 hex characters, by wasm hash. */
export async function fetchWasm(engine: Engine, idOrHash: string, rpcUrl: string): Promise<Fetched> {
  // A typo in a custom URL would otherwise surface as a generic fetch error.
  const problem = rpcUrlProblem(rpcUrl);
  if (problem) throw new Error(problem);
  const wasm = isWasmHash(idOrHash)
    ? await fetchWasmByHash(engine, idOrHash, rpcUrl)
    : await fetchContractWasm(engine, idOrHash, rpcUrl);
  return { wasm, hash: await wasmHash(wasm), host: rpcHost(rpcUrl) };
}
