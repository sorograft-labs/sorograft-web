# Embedding the engine

`sorograft.wasm` is a plain WebAssembly module with a C ABI. It has no wasm-bindgen, no imports and no JavaScript glue, so any host that can instantiate wasm can use it: a VS Code extension, a Stellar Lab plugin, a Node script or another language's wasm runtime.

## Getting the module

Build it with `npm run engine` (or `bash scripts/build-engine.sh`). The output is `web/public/sorograft.wasm`, about 350 KB. Pin the commit you built from: the exports below are stable within a release, but this repository has no releases yet.

## Calling convention

Every function takes its inputs as `(pointer, length)` pairs in the module's memory and returns an `isize`:

1. Allocate input memory with `sg_alloc(len) -> ptr` and copy the bytes there.
2. Call the function.
3. A return of `n >= 0` means success: the result is `n` bytes at `sg_out()`. A return of `-n` means failure: `n` bytes at `sg_out()` are a UTF-8 error message.
4. Copy the result out before the next call, since the next call overwrites it. Then free each input with `sg_free(ptr, len)`.

| Export | Inputs | Result |
|---|---|---|
| `sg_check` | old wasm, new wasm | sorograft's JSON report ([format](https://github.com/sorograft-labs/sorograft/blob/main/docs/configuration.md)) |
| `sg_check_specs` | old spec, new spec (base64 XDR text) | the same JSON report |
| `sg_version` | nothing | `sorograft-engine <version> (sorograft <rev>)`, the engine and the sorograft commit it was built from |
| `sg_explain` | rule id, e.g. `SG102` | that rule's section of sorograft's docs/rules.md, as Markdown |
| `sg_inspect` | `side` (0 = deployed, 1 = new, a plain integer argument first), wasm | the interface as JSON, plus `spec_shaking` |
| `sg_instance_key` | contract ID (`C…`) | base64 `LedgerKey` of the contract instance |
| `sg_code_key` | base64 instance `LedgerEntryData` | base64 `LedgerKey` of its code |
| `sg_code_key_from_hash` | wasm hash (64 hex) | base64 `LedgerKey` of that code |
| `sg_code_wasm` | base64 code `LedgerEntryData` | the contract's wasm bytes |

Text inputs are UTF-8. Inputs larger than 16 MiB are rejected.

## Minimal JavaScript host

This works in Node 18+ and, with `fetch` in place of `readFileSync`, in browsers. It is the core of `scripts/smoke.mjs`.

```js
import fs from "node:fs";

const { instance } = await WebAssembly.instantiate(fs.readFileSync("sorograft.wasm"), {});
const e = instance.exports;

function call(fn, ...inputs) {
  const ptrs = inputs.map((buf) => {
    const p = e.sg_alloc(buf.length);
    new Uint8Array(e.memory.buffer, p, buf.length).set(buf);
    return [p, buf.length];
  });
  try {
    const n = e[fn](...ptrs.flat());
    const out = new Uint8Array(e.memory.buffer, e.sg_out(), Math.abs(n)).slice();
    if (n < 0) throw new Error(new TextDecoder().decode(out));
    return out;
  } finally {
    for (const [p, len] of ptrs) e.sg_free(p, len);
  }
}

const report = JSON.parse(
  new TextDecoder().decode(call("sg_check", fs.readFileSync("deployed.wasm"), fs.readFileSync("new.wasm"))),
);
console.log(report.verdict, report.findings.length);
```

`web/src/engine.ts` is the same wrapper in TypeScript, with a method per export.

## Fetching from the network

The engine never touches the network. To compare against a deployed contract, use the key helpers with Stellar RPC's `getLedgerEntries`:

1. `sg_instance_key(contractId)`, then fetch that key. The entry's `xdr` is the instance.
2. `sg_code_key(instanceXdr)`, then fetch that key. The entry's `xdr` is the code.
3. `sg_code_wasm(codeXdr)` gives the wasm for `sg_check`.

`web/src/rpc.ts` does exactly this, with error messages and a retry.
