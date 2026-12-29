// Loads the built engine with Node and checks it gives the expected verdicts
// on the example contracts. Usage: node scripts/smoke.mjs <engine.wasm> <fixtures dir>
import fs from "node:fs";
import path from "node:path";

const [enginePath, dir] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(fs.readFileSync(enginePath), {});
const e = instance.exports;

function check(oldFile, newFile) {
  const put = (buf) => {
    const p = e.sg_alloc(buf.length);
    new Uint8Array(e.memory.buffer, p, buf.length).set(buf);
    return [p, buf.length];
  };
  const a = put(fs.readFileSync(path.join(dir, oldFile)));
  const b = put(fs.readFileSync(path.join(dir, newFile)));
  const n = e.sg_check(...a, ...b);
  const out = new TextDecoder().decode(new Uint8Array(e.memory.buffer, e.sg_out(), Math.abs(n)));
  if (n < 0) throw new Error(out);
  return JSON.parse(out).verdict;
}

const cases = [
  ["vault-v1.wasm", "vault-v2-safe.wasm", "compatible"],
  ["vault-v1.wasm", "vault-v2-breaking.wasm", "breaking"],
];
for (const [o, n, want] of cases) {
  const got = check(o, n);
  console.log(`${o} -> ${n}: ${got}`);
  if (got !== want) {
    console.error(`expected ${want}`);
    process.exit(1);
  }
}

// Fetch-by-hash: the engine builds a ContractCode key from a wasm hash.
{
  const hex = new TextEncoder().encode("ab".repeat(32));
  const p = e.sg_alloc(hex.length);
  new Uint8Array(e.memory.buffer, p, hex.length).set(hex);
  const n = e.sg_code_key_from_hash(p, hex.length);
  e.sg_free(p, hex.length);
  if (n <= 0) {
    console.error("sg_code_key_from_hash failed on a valid hash");
    process.exit(1);
  }
  console.log("code key from hash: ok");
}

// check_specs: two base64 specs. The spec is the contractspecv0 section.
{
  const spec = (file) => {
    const m = new WebAssembly.Module(fs.readFileSync(path.join(dir, file)));
    const parts = WebAssembly.Module.customSections(m, "contractspecv0");
    return new TextEncoder().encode(Buffer.from(parts[0]).toString("base64"));
  };
  const put = (buf) => {
    const p = e.sg_alloc(buf.length);
    new Uint8Array(e.memory.buffer, p, buf.length).set(buf);
    return [p, buf.length];
  };
  const n = e.sg_check_specs(...put(spec("vault-v1.wasm")), ...put(spec("vault-v2-breaking.wasm")));
  const out = new TextDecoder().decode(new Uint8Array(e.memory.buffer, e.sg_out(), Math.abs(n)));
  if (n < 0 || JSON.parse(out).verdict !== "breaking") {
    console.error(`check_specs: ${out}`);
    process.exit(1);
  }
  console.log("check_specs: breaking");
}

// docs/embedding.md lists every function export, and only real ones.
{
  const n = e.sg_version();
  const v = new TextDecoder().decode(new Uint8Array(e.memory.buffer, e.sg_out(), n));
  if (!/^sorograft-engine \S+ \(sorograft [0-9a-f]{7}\)$/.test(v)) {
    console.error(`sg_version gave ${JSON.stringify(v)}; was the engine built with scripts/build-engine.sh?`);
    process.exit(1);
  }
  console.log(v);
}

{
  const doc = fs.readFileSync(new URL("../docs/embedding.md", import.meta.url), "utf8");
  const documented = new Set([...doc.matchAll(/^\| `(sg_\w+)` \|/gm)].map((m) => m[1]));
  const exported = Object.keys(e).filter((k) => k.startsWith("sg_") && !["sg_alloc", "sg_free", "sg_out"].includes(k));
  const missing = exported.filter((k) => !documented.has(k));
  const stale = [...documented].filter((k) => !exported.includes(k));
  if (missing.length || stale.length) {
    console.error(`docs/embedding.md is out of date: missing ${missing.join(", ") || "none"}, stale ${stale.join(", ") || "none"}`);
    process.exit(1);
  }
  console.log(`docs/embedding.md: ${documented.size} exports documented`);
}
