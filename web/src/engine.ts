// Loads the sorograft engine (web/public/sorograft.wasm, a plain C-ABI
// WebAssembly module built from engine/) and wraps its exports.
// See engine/src/lib.rs for the calling convention.

interface Exports {
  memory: WebAssembly.Memory;
  sg_alloc(len: number): number;
  sg_free(ptr: number, len: number): void;
  sg_out(): number;
  sg_check(a: number, al: number, b: number, bl: number): number;
  sg_check_specs(a: number, al: number, b: number, bl: number): number;
  sg_explain(a: number, al: number): number;
  sg_version(): number;
  sg_inspect(side: number, a: number, al: number): number;
  sg_instance_key(a: number, al: number): number;
  sg_code_key(a: number, al: number): number;
  sg_code_key_from_hash(a: number, al: number): number;
  sg_code_wasm(a: number, al: number): number;
}

type Fn =
  | "sg_check"
  | "sg_check_specs"
  | "sg_explain"
  | "sg_version"
  | "sg_inspect"
  | "sg_instance_key"
  | "sg_code_key"
  | "sg_code_key_from_hash"
  | "sg_code_wasm";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Mirrors `MAX_WASM_BYTES` in engine/src/lib.rs. */
export const MAX_WASM_BYTES = 16 * 1024 * 1024;

export class Engine {
  private constructor(private readonly e: Exports) {}

  static async load(url = "sorograft.wasm"): Promise<Engine> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not load the sorograft engine (${res.status})`);
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
    return new Engine(instance.exports as unknown as Exports);
  }

  private call(fn: Fn, inputs: Uint8Array[], lead: number[] = []): Uint8Array {
    const ptrs = inputs.map((b) => {
      const p = this.e.sg_alloc(b.length);
      new Uint8Array(this.e.memory.buffer, p, b.length).set(b);
      return [p, b.length] as const;
    });
    try {
      const n = (this.e[fn] as (...a: number[]) => number)(...lead, ...ptrs.flat());
      const out = new Uint8Array(this.e.memory.buffer, this.e.sg_out(), Math.abs(n)).slice();
      if (n < 0) throw new Error(dec.decode(out));
      return out;
    } finally {
      for (const [p, l] of ptrs) this.e.sg_free(p, l);
    }
  }

  check(oldWasm: Uint8Array, newWasm: Uint8Array): Report {
    return JSON.parse(dec.decode(this.call("sg_check", [oldWasm, newWasm]))) as Report;
  }

  /** Like `check`, for two base64 contract specs (no wasm). */
  checkSpecs(oldSpecB64: string, newSpecB64: string): Report {
    return JSON.parse(dec.decode(this.call("sg_check_specs", [enc.encode(oldSpecB64), enc.encode(newSpecB64)]))) as Report;
  }

  /** `sorograft-engine <version> (sorograft <rev>)`. */
  version(): string {
    return dec.decode(this.call("sg_version", []));
  }

  /** A rule's section of sorograft's docs/rules.md, as Markdown, or null. */
  explain(rule: string): string | null {
    try {
      return dec.decode(this.call("sg_explain", [enc.encode(rule)]));
    } catch {
      return null;
    }
  }

  inspect(side: "old" | "new", wasm: Uint8Array): Interface {
    return JSON.parse(dec.decode(this.call("sg_inspect", [wasm], [side === "old" ? 0 : 1]))) as Interface;
  }

  instanceKey(contractId: string): string {
    return dec.decode(this.call("sg_instance_key", [enc.encode(contractId)]));
  }

  codeKey(instanceEntryXdr: string): string {
    return dec.decode(this.call("sg_code_key", [enc.encode(instanceEntryXdr)]));
  }

  codeKeyFromHash(wasmHashHex: string): string {
    return dec.decode(this.call("sg_code_key_from_hash", [enc.encode(wasmHashHex)]));
  }

  codeWasm(codeEntryXdr: string): Uint8Array {
    return this.call("sg_code_wasm", [enc.encode(codeEntryXdr)]);
  }
}

/** sorograft's JSON report (format_version 1). */
export interface Report {
  format_version: number;
  verdict: "compatible" | "needs-attention" | "breaking";
  breaking: number;
  warnings: number;
  info: number;
  findings: Finding[];
}

export interface Finding {
  rule: string;
  severity: "breaking" | "warning" | "info";
  area: "storage" | "interface" | "errors" | "events";
  subject: string;
  message: string;
  /** Set by sorograft's allow-lists; the web app doesn't use them yet. */
  allowed?: boolean;
}

/** The parts of sorograft's `Interface` the app shows. */
export interface Interface {
  sdk_version: string | null;
  /** How the spec may have been shaken: types no function uses removed. */
  spec_shaking: "references" | "markers" | "none";
  functions: Record<string, unknown>;
  structs: Record<string, unknown>;
  unions: Record<string, unknown>;
  enums: Record<string, unknown>;
  errors: Record<string, unknown>;
  events: Record<string, unknown>;
}
