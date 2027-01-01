import "./style.css";
import { Engine, MAX_WASM_BYTES, type Report } from "./engine";
import { NETWORKS, fetchWasm, isWasmHash, rememberRpc, rememberedRpc, rpcHost } from "./rpc";
import { renderEmptyState, renderError, renderReport, setEngineVersion } from "./render";

type Side = "old" | "new";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const builds: Record<Side, { bytes: Uint8Array; label: string } | null> = { old: null, new: null };
let lastReport: Report | null = null;

// Controls that need the engine stay disabled until it has loaded.
const engineControls = () =>
  document.querySelectorAll<HTMLButtonElement>("[data-example], .fetch button");
engineControls().forEach((b) => (b.disabled = true));
$("#engine-status").textContent = "Loading the sorograft engine…";

const enginePromise = Engine.load().then(
  (engine) => {
    engineControls().forEach((b) => (b.disabled = false));
    $("#engine-status").textContent = "";
    setEngineVersion(engine.version());
    return engine;
  },
  (e: Error) => {
    $("#engine-status").textContent = "";
    renderError($("#result"), e.message);
    throw e;
  },
);

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]; // "\0asm"

/** Why a file can't be a contract build, or null if it might be one. */
function rejectReason(bytes: Uint8Array): string | null {
  if (bytes.length > MAX_WASM_BYTES) return "too large to be a Soroban contract";
  if (bytes.length < 8 || WASM_MAGIC.some((b, i) => bytes[i] !== b)) return "not a wasm file";
  return null;
}

/** Contract IDs are upper-case strkeys and wasm hashes lower-case hex;
 * pasted ones often carry whitespace. */
export function normaliseContractId(raw: string): string {
  const s = raw.replace(/\s+/g, "");
  return isWasmHash(s) ? s.toLowerCase() : s.toUpperCase();
}

/** Decodes base64 (standard or URL-safe, whitespace ignored) to bytes. */
export function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(clean);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Extra facts about a fetched build, shown after its size. */
interface Detail {
  hash?: string;
  host?: string;
}

function setBuild(side: Side, bytes: Uint8Array, label: string, detail: Detail = {}): void {
  const reason = rejectReason(bytes);
  if (reason) {
    $(`#${side}-status`).textContent = `${label}: ${reason}`;
    return;
  }
  builds[side] = { bytes, label };
  const status = $(`#${side}-status`);
  const parts = [label, `${(bytes.length / 1024).toFixed(1)} KB`];
  if (detail.hash) parts.push(`wasm ${detail.hash.slice(0, 12)}…`);
  if (detail.host) parts.push(`from ${detail.host}`);
  status.textContent = parts.join(" · ");
  // The full hash, to compare with an explorer or an upgrade proposal.
  status.title = detail.hash ? `wasm hash ${detail.hash}` : "";
  $(`#${side}-panel`).classList.add("loaded");
  $(`#${side}-clear`).hidden = false;
  void run();
}

/** Unloads one side: its status, its inputs and the result go back to empty. */
function clearBuild(side: Side): void {
  builds[side] = null;
  $<HTMLButtonElement>("#swap").disabled = true;
  const status = $(`#${side}-status`);
  status.textContent = "";
  status.title = "";
  $(`#${side}-panel`).classList.remove("loaded");
  $(`#${side}-clear`).hidden = true;
  $<HTMLInputElement>(`#${side}-file`).value = "";
  $<HTMLInputElement>(`#${side}-id`).value = "";
  $<HTMLTextAreaElement>(`#${side}-b64`).value = "";
  lastReport = null;
  $("#download").hidden = true;
  renderEmptyState($("#result"));
  // The button just vanished; keep keyboard users in the same panel.
  $<HTMLInputElement>(`#${side}-file`).focus();
}

async function run(): Promise<void> {
  const out = $("#result");
  $<HTMLButtonElement>("#swap").disabled = !builds.old || !builds.new;
  if (!builds.old || !builds.new) return;
  const engine = await enginePromise;
  try {
    const old = engine.inspect("old", builds.old.bytes);
    const nw = engine.inspect("new", builds.new.bytes);
    lastReport = engine.check(builds.old.bytes, builds.new.bytes);
    renderReport(out, lastReport, { old, new: nw }, $<HTMLInputElement>("#show-info").checked, (rule) =>
      engine.explain(rule),
    );
    $("#download").hidden = false;
  } catch (e) {
    lastReport = null;
    $("#download").hidden = true;
    renderError(out, (e as Error).message);
  }
}

function wireSide(side: Side): void {
  const panel = $(`#${side}-panel`);
  const file = $<HTMLInputElement>(`#${side}-file`);
  file.addEventListener("change", async () => {
    const f = file.files?.[0];
    if (f) setBuild(side, new Uint8Array(await f.arrayBuffer()), f.name);
  });
  panel.addEventListener("dragover", (e) => {
    e.preventDefault();
    panel.classList.add("drag");
  });
  panel.addEventListener("dragleave", () => panel.classList.remove("drag"));
  panel.addEventListener("drop", async (e) => {
    e.preventDefault();
    panel.classList.remove("drag");
    const f = e.dataTransfer?.files[0];
    if (f) setBuild(side, new Uint8Array(await f.arrayBuffer()), f.name);
  });

  $(`#${side}-fetch`).addEventListener("submit", async (e) => {
    e.preventDefault();
    const idInput = $<HTMLInputElement>(`#${side}-id`);
    const id = normaliseContractId(idInput.value);
    idInput.value = id;
    const net = $<HTMLSelectElement>(`#${side}-net`).value;
    const rpc = net === "custom" ? $<HTMLInputElement>(`#${side}-rpc`).value.trim() : NETWORKS[net];
    const status = $(`#${side}-status`);
    if (!id || !rpc) return;
    try {
      const engine = await enginePromise;
      const what = isWasmHash(id) ? `code ${id.slice(0, 8)}…` : `${id.slice(0, 6)}…${id.slice(-4)}`;
      status.textContent = `Fetching from ${rpcHost(rpc)}…`;
      const fetched = await fetchWasm(engine, id, rpc);
      if (net === "custom") rememberRpc(rpc);
      setBuild(side, fetched.wasm, `${what} (${net})`, { hash: fetched.hash, host: fetched.host });
    } catch (err) {
      status.textContent = (err as Error).message;
    }
  });
  $(`#${side}-clear`).addEventListener("click", () => clearBuild(side));
  $(`#${side}-paste`).addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $<HTMLTextAreaElement>(`#${side}-b64`).value;
    if (!text.trim()) return;
    try {
      setBuild(side, decodeBase64(text), "pasted base64");
    } catch {
      $(`#${side}-status`).textContent = "pasted text: not valid base64";
    }
  });
  $<HTMLSelectElement>(`#${side}-net`).addEventListener("change", (e) => {
    const rpcInput = $<HTMLInputElement>(`#${side}-rpc`);
    rpcInput.hidden = (e.target as HTMLSelectElement).value !== "custom";
    // Prefill the URL that last worked, on either side.
    if (!rpcInput.hidden && !rpcInput.value) rpcInput.value = rememberedRpc();
  });
}

async function loadExample(name: string): Promise<Uint8Array> {
  const res = await fetch(`examples/${name}.wasm`);
  if (!res.ok) throw new Error(`could not load the example ${name}`);
  return new Uint8Array(await res.arrayBuffer());
}

for (const side of ["old", "new"] as const) wireSide(side);
renderEmptyState($("#result"));

async function showExample(name: string): Promise<void> {
  try {
    setBuild("old", await loadExample("vault-v1"), "vault-v1.wasm (example)");
    setBuild("new", await loadExample(name), `${name}.wasm (example)`);
  } catch (e) {
    renderError($("#result"), (e as Error).message);
  }
}

document.querySelectorAll<HTMLButtonElement>("[data-example]").forEach((b) =>
  b.addEventListener("click", () => void showExample(b.dataset.example!)),
);

// Deep links for docs and demos: #example=safe or #example=breaking.
const linked = /^#example=(safe|breaking)$/.exec(location.hash)?.[1];
if (linked) void showExample(`vault-v2-${linked}`);

$<HTMLInputElement>("#show-info").addEventListener("change", () => void run());

$("#download").addEventListener("click", () => {
  if (!lastReport) return;
  const blob = new Blob([JSON.stringify(lastReport, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "sorograft-report.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

// Collapsed sections don't print; open them for the printout and restore after.
let closedForPrint: HTMLDetailsElement[] = [];
window.addEventListener("beforeprint", () => {
  closedForPrint = Array.from(document.querySelectorAll<HTMLDetailsElement>("#result details:not([open])"));
  closedForPrint.forEach((d) => (d.open = true));
});
window.addEventListener("afterprint", () => {
  closedForPrint.forEach((d) => (d.open = false));
  closedForPrint = [];
});

/** Exchanges the two loaded builds, with their status lines, and re-runs. */
function swapBuilds(): void {
  if (!builds.old || !builds.new) return;
  [builds.old, builds.new] = [builds.new, builds.old];
  const a = $("#old-status");
  const b = $("#new-status");
  [a.textContent, b.textContent] = [b.textContent, a.textContent];
  [a.title, b.title] = [b.title, a.title];
  void run();
}

$("#swap").addEventListener("click", swapBuilds);

// Theme: follows the system until the toggle is used, then remembered.
const THEME_KEY = "sorograft.theme";
function applyTheme(theme: "light" | "dark"): void {
  document.documentElement.dataset.theme = theme;
  $("#theme-toggle").textContent = theme === "dark" ? "Light theme" : "Dark theme";
}
{
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    // Storage blocked: follow the system theme.
  }
  const systemDark = matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved === "light" || saved === "dark" ? saved : systemDark ? "dark" : "light");
  $("#theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // Works for this visit only.
    }
  });
}
