//! sorograft for the browser.
//!
//! To embed the engine in another host, see `docs/embedding.md`.
//!
//! The web app loads this crate as a plain WebAssembly module, with no
//! wasm-bindgen and no JavaScript glue package. Every export has a C ABI:
//!
//! 1. JS asks for memory with [`sg_alloc`] and copies its input there.
//! 2. JS calls a function. A non-negative return is the length of the
//!    result; a negative return `-n` means the result is an error message of
//!    `n` bytes.
//! 3. JS reads the result from [`sg_out`] and frees its inputs with
//!    [`sg_free`].
//!
//! The logic lives in plain Rust functions ([`check`], [`check_specs`],
//! [`inspect`], [`spec_shaking`], [`explain`], [`instance_key`], [`code_key`],
//! [`code_key_from_hash`], [`code_wasm`]) so it can be unit-tested
//! natively; each has a doc-tested example.

use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;
use std::str::FromStr;

use stellar_xdr::{
    ContractDataDurability, ContractExecutable, ContractId, LedgerEntryData, LedgerKey,
    LedgerKeyContractCode, LedgerKeyContractData, Limits, ReadXdr, ScAddress, ScVal, WriteXdr,
};

/// The largest build the engine accepts. Soroban limits contract code far
/// below this; the cap only stops a dropped file from exhausting the tab.
pub const MAX_WASM_BYTES: usize = 16 * 1024 * 1024;

fn read(side: &str, wasm: &[u8]) -> Result<sorograft::model::Interface, String> {
    if wasm.len() > MAX_WASM_BYTES {
        return Err(format!(
            "{side}: {} MB is larger than any Soroban contract can be",
            wasm.len() / (1024 * 1024)
        ));
    }
    sorograft::spec::from_wasm(wasm).map_err(|e| format!("{side}: {e}"))
}

/// Compares two contract builds and returns sorograft's JSON report.
///
/// ```
/// # let fixture = |n: &str| std::fs::read(format!("{}/../fixtures/{n}", env!("CARGO_MANIFEST_DIR"))).unwrap();
/// let report = sorograft_engine::check(&fixture("vault-v1.wasm"), &fixture("vault-v2-breaking.wasm")).unwrap();
/// let report: serde_json::Value = serde_json::from_slice(&report).unwrap();
/// assert_eq!(report["verdict"], "breaking");
/// ```
pub fn check(old: &[u8], new: &[u8]) -> Result<Vec<u8>, String> {
    let old = read("deployed build", old)?;
    let new = read("new build", new)?;
    Ok(sorograft::report::json(&sorograft::compare::compare(&old, &new)).into_bytes())
}

/// A contract spec given as base64 XDR (what explorers and
/// `stellar contract info interface --output xdr-base64` print), as an
/// interface. There is no wasm, so the soroban-sdk version is unknown.
fn read_spec(side: &str, b64: &[u8]) -> Result<sorograft::model::Interface, String> {
    let trimmed: Vec<u8> = b64
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    let entries = soroban_spec::read::parse_base64(&trimmed)
        .map_err(|e| format!("{side}: not a base64 contract spec ({e})"))?;
    Ok(sorograft::spec::from_entries(&entries))
}

/// [`check`] for two base64 contract specs instead of two wasm builds.
/// Without the wasm the SDK version is unknown, so struct rules assume
/// the strict (pre-29) decoding.
///
/// ```
/// # let fixture = |n: &str| std::fs::read(format!("{}/../fixtures/{n}", env!("CARGO_MANIFEST_DIR"))).unwrap();
/// let spec = |n: &str| soroban_spec::read::base64_from_wasm(&fixture(n)).unwrap();
/// let report = sorograft_engine::check_specs(spec("vault-v1.wasm").as_bytes(), spec("vault-v2-breaking.wasm").as_bytes()).unwrap();
/// let report: serde_json::Value = serde_json::from_slice(&report).unwrap();
/// assert_eq!(report["verdict"], "breaking");
/// ```
pub fn check_specs(old_b64: &[u8], new_b64: &[u8]) -> Result<Vec<u8>, String> {
    let old = read_spec("deployed spec", old_b64)?;
    let new = read_spec("new spec", new_b64)?;
    Ok(sorograft::report::json(&sorograft::compare::compare(&old, &new)).into_bytes())
}

/// The documentation of one sorograft rule (case-insensitive id), from
/// sorograft's docs/rules.md as compiled into the engine: heading,
/// severity, what breaks and what to do, as Markdown.
///
/// ```
/// let doc = String::from_utf8(sorograft_engine::explain("sg001").unwrap()).unwrap();
/// assert!(doc.starts_with("## SG001:"));
/// assert!(sorograft_engine::explain("SG999").is_err());
/// ```
pub fn explain(rule: &str) -> Result<Vec<u8>, String> {
    sorograft::compare::explain(rule)
        .map(|s| s.as_bytes().to_vec())
        .ok_or_else(|| format!("`{}` is not a sorograft rule id", rule.trim()))
}

/// How the build's spec may have been shaken (types it doesn't use
/// removed), from its `contractmetav0` entries, as soroban-spec decides:
/// `"references"` (soroban-sdk 30 and later), `"markers"` or `"none"`.
///
/// ```
/// # let fixture = |n: &str| std::fs::read(format!("{}/../fixtures/{n}", env!("CARGO_MANIFEST_DIR"))).unwrap();
/// assert_eq!(sorograft_engine::spec_shaking(&fixture("vault-v1.wasm")), "references");
/// assert_eq!(sorograft_engine::spec_shaking(b"\0asm\x01\0\0\0"), "none");
/// ```
pub fn spec_shaking(wasm: &[u8]) -> &'static str {
    use soroban_spec::shaking::{model_for_meta, Model, META_KEY, SDK_VERSION_META_KEY};
    use stellar_xdr::{ScMetaEntry, ScMetaV0, StringM};
    let meta: Vec<ScMetaEntry> = [SDK_VERSION_META_KEY, META_KEY]
        .into_iter()
        .filter_map(|key| {
            let val = sorograft::spec::meta(wasm, key)?;
            Some(ScMetaEntry::ScMetaV0(ScMetaV0 {
                key: StringM::try_from(key).ok()?,
                val: StringM::try_from(val).ok()?,
            }))
        })
        .collect();
    match model_for_meta(&meta) {
        Model::References => "references",
        Model::Markers => "markers",
        Model::None => "none",
    }
}

/// The interface sorograft reads from one build, as JSON, plus
/// `spec_shaking` (see [`spec_shaking`]). `side` names the build in error
/// messages ("deployed build", "new build").
///
/// ```
/// # let fixture = |n: &str| std::fs::read(format!("{}/../fixtures/{n}", env!("CARGO_MANIFEST_DIR"))).unwrap();
/// let iface = sorograft_engine::inspect("new build", &fixture("vault-v1.wasm")).unwrap();
/// let iface: serde_json::Value = serde_json::from_slice(&iface).unwrap();
/// assert!(iface["functions"]["deposit"].is_object());
/// assert!(sorograft_engine::inspect("new build", b"not wasm").unwrap_err().starts_with("new build:"));
/// ```
pub fn inspect(side: &str, wasm: &[u8]) -> Result<Vec<u8>, String> {
    let mut value = serde_json::to_value(read(side, wasm)?).map_err(|e| e.to_string())?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("spec_shaking".into(), spec_shaking(wasm).into());
    }
    serde_json::to_vec(&value).map_err(|e| e.to_string())
}

/// The base64 `LedgerKey` of a contract's instance entry, for the RPC
/// `getLedgerEntries` method.
///
/// ```
/// use stellar_xdr::{LedgerKey, Limits, ReadXdr};
/// let key = sorograft_engine::instance_key("CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF").unwrap();
/// let key = LedgerKey::from_xdr_base64(String::from_utf8(key).unwrap(), Limits::none()).unwrap();
/// assert!(matches!(key, LedgerKey::ContractData(_)));
/// assert!(sorograft_engine::instance_key("GABC").is_err());
/// ```
pub fn instance_key(contract_id: &str) -> Result<Vec<u8>, String> {
    let id = ContractId::from_str(contract_id.trim())
        .map_err(|_| format!("`{contract_id}` is not a contract ID (C...)"))?;
    let key = LedgerKey::ContractData(LedgerKeyContractData {
        contract: ScAddress::Contract(id),
        key: ScVal::LedgerKeyContractInstance,
        durability: ContractDataDurability::Persistent,
    });
    key.to_xdr_base64(Limits::none())
        .map(String::into_bytes)
        .map_err(|e| e.to_string())
}

/// Given the base64 `LedgerEntryData` of a contract instance (the `xdr`
/// field `getLedgerEntries` returns), the base64 `LedgerKey` of its code.
///
/// ```
/// // Anything but a contract instance is refused with a readable message.
/// let err = sorograft_engine::code_key("AAAA").unwrap_err();
/// assert!(err.contains("contract instance"), "{err}");
/// ```
pub fn code_key(instance_entry: &str) -> Result<Vec<u8>, String> {
    let data = LedgerEntryData::from_xdr_base64(instance_entry.trim(), Limits::len(1 << 20))
        .map_err(|e| format!("reading the contract instance: {e}"))?;
    let LedgerEntryData::ContractData(d) = data else {
        return Err("the RPC returned something other than a contract instance".into());
    };
    let ScVal::ContractInstance(instance) = d.val else {
        return Err("the RPC returned something other than a contract instance".into());
    };
    let hash = match instance.executable {
        ContractExecutable::Wasm(hash) => hash,
        ContractExecutable::StellarAsset => {
            return Err("this is a Stellar Asset Contract: it has no wasm of its own".into())
        }
        ContractExecutable::ExternalRef(_) => {
            return Err(
                "this contract's code is an external reference, not wasm sorograft can read".into(),
            )
        }
    };
    LedgerKey::ContractCode(LedgerKeyContractCode { hash })
        .to_xdr_base64(Limits::none())
        .map(String::into_bytes)
        .map_err(|e| e.to_string())
}

/// The base64 `LedgerKey` of the code with this wasm hash (64 hex
/// characters), as upgrade proposals reference it.
///
/// ```
/// use stellar_xdr::{LedgerKey, Limits, ReadXdr};
/// let key = sorograft_engine::code_key_from_hash(&"ab".repeat(32)).unwrap();
/// let key = LedgerKey::from_xdr_base64(String::from_utf8(key).unwrap(), Limits::none()).unwrap();
/// let LedgerKey::ContractCode(code) = key else { panic!() };
/// assert_eq!(code.hash.0, [0xab; 32]);
/// assert!(sorograft_engine::code_key_from_hash("abc").is_err());
/// ```
pub fn code_key_from_hash(hash: &str) -> Result<Vec<u8>, String> {
    let hex = hash.trim();
    let bad = || format!("`{hex}` is not a wasm hash (64 hex characters)");
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad());
    }
    let mut bytes = [0u8; 32];
    for (i, b) in bytes.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).map_err(|_| bad())?;
    }
    LedgerKey::ContractCode(LedgerKeyContractCode {
        hash: stellar_xdr::Hash(bytes),
    })
    .to_xdr_base64(Limits::none())
    .map(String::into_bytes)
    .map_err(|e| e.to_string())
}

/// Given the base64 `LedgerEntryData` of a contract code entry, the wasm.
///
/// ```
/// let err = sorograft_engine::code_wasm("not base64").unwrap_err();
/// assert!(err.starts_with("reading the contract code"), "{err}");
/// ```
pub fn code_wasm(code_entry: &str) -> Result<Vec<u8>, String> {
    let data = LedgerEntryData::from_xdr_base64(code_entry.trim(), Limits::len(1 << 26))
        .map_err(|e| format!("reading the contract code: {e}"))?;
    match data {
        LedgerEntryData::ContractCode(c) => Ok(c.code.to_vec()),
        _ => Err("the RPC returned something other than contract code".into()),
    }
}

// ---------------------------------------------------------------------------
// C ABI for the browser.

thread_local! {
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn finish(result: Result<Vec<u8>, String>) -> isize {
    let (bytes, ok) = match result {
        Ok(b) => (b, true),
        Err(e) => (e.into_bytes(), false),
    };
    let len = bytes.len() as isize;
    OUT.with(|o| *o.borrow_mut() = bytes);
    if ok {
        len
    } else {
        -len
    }
}

/// # Safety
/// `ptr..ptr+len` must be memory from [`sg_alloc`] that the caller filled.
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

/// Allocates `len` bytes for the caller to write an input into.
#[no_mangle]
pub extern "C" fn sg_alloc(len: usize) -> *mut u8 {
    // SAFETY: the layout has a non-zero size.
    unsafe { alloc(Layout::from_size_align(len.max(1), 1).expect("layout")) }
}

/// Frees memory from [`sg_alloc`].
///
/// # Safety
/// `ptr` and `len` must come from one [`sg_alloc`] call.
#[no_mangle]
pub unsafe extern "C" fn sg_free(ptr: *mut u8, len: usize) {
    dealloc(ptr, Layout::from_size_align(len.max(1), 1).expect("layout"))
}

/// The last result. Valid until the next call.
#[no_mangle]
pub extern "C" fn sg_out() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

/// # Safety
/// Both ranges must be filled [`sg_alloc`] memory.
#[no_mangle]
pub unsafe extern "C" fn sg_check(a: *const u8, al: usize, b: *const u8, bl: usize) -> isize {
    finish(check(bytes(a, al), bytes(b, bl)))
}

/// `side` is 0 for the deployed build and 1 for the new one; it only
/// changes the wording of errors.
///
/// # Safety
/// The range must be filled [`sg_alloc`] memory.
#[no_mangle]
pub unsafe extern "C" fn sg_inspect(side: u32, a: *const u8, al: usize) -> isize {
    let side = if side == 0 {
        "deployed build"
    } else {
        "new build"
    };
    finish(inspect(side, bytes(a, al)))
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> Result<&'a str, String> {
    std::str::from_utf8(bytes(ptr, len)).map_err(|e| e.to_string())
}

/// # Safety
/// Both ranges must be filled [`sg_alloc`] memory.
#[no_mangle]
pub unsafe extern "C" fn sg_check_specs(a: *const u8, al: usize, b: *const u8, bl: usize) -> isize {
    finish(check_specs(bytes(a, al), bytes(b, bl)))
}

/// `sorograft-engine <version> (sorograft <rev>)`. The rev is the
/// sorograft commit the engine was built from, passed in by
/// `scripts/build-engine.sh` as `SOROGRAFT_REV`; plain `cargo build` gives
/// `unknown`.
///
/// ```
/// assert!(sorograft_engine::version().starts_with("sorograft-engine "));
/// ```
pub fn version() -> String {
    format!(
        "sorograft-engine {} (sorograft {})",
        env!("CARGO_PKG_VERSION"),
        option_env!("SOROGRAFT_REV").unwrap_or("unknown")
    )
}

/// The [`version`] string; takes no input.
#[no_mangle]
pub extern "C" fn sg_version() -> isize {
    finish(Ok(version().into_bytes()))
}

/// # Safety
/// The range must be filled [`sg_alloc`] memory holding UTF-8.
#[no_mangle]
pub unsafe extern "C" fn sg_explain(a: *const u8, al: usize) -> isize {
    finish(text(a, al).and_then(explain))
}

/// # Safety
/// The range must be filled [`sg_alloc`] memory holding UTF-8.
#[no_mangle]
pub unsafe extern "C" fn sg_instance_key(a: *const u8, al: usize) -> isize {
    finish(text(a, al).and_then(instance_key))
}

/// # Safety
/// The range must be filled [`sg_alloc`] memory holding UTF-8.
#[no_mangle]
pub unsafe extern "C" fn sg_code_key(a: *const u8, al: usize) -> isize {
    finish(text(a, al).and_then(code_key))
}

/// # Safety
/// The range must be filled [`sg_alloc`] memory holding UTF-8.
#[no_mangle]
pub unsafe extern "C" fn sg_code_key_from_hash(a: *const u8, al: usize) -> isize {
    finish(text(a, al).and_then(code_key_from_hash))
}

/// # Safety
/// The range must be filled [`sg_alloc`] memory holding UTF-8.
#[no_mangle]
pub unsafe extern "C" fn sg_code_wasm(a: *const u8, al: usize) -> isize {
    finish(text(a, al).and_then(code_wasm))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../fixtures/");

    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(format!("{FIX}{name}")).unwrap()
    }

    #[test]
    fn check_reports_breaking_changes() {
        let out = check(
            &fixture("vault-v1.wasm"),
            &fixture("vault-v2-breaking.wasm"),
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(v["verdict"], "breaking");
    }

    #[test]
    fn check_names_the_bad_input() {
        let err = check(b"nope", &fixture("vault-v1.wasm")).unwrap_err();
        assert!(err.starts_with("deployed build"), "{err}");
    }

    #[test]
    fn oversized_and_unreadable_inputs_name_the_side() {
        let big = vec![0u8; MAX_WASM_BYTES + 1];
        let err = check(&fixture("vault-v1.wasm"), &big).unwrap_err();
        assert!(
            err.starts_with("new build:") && err.contains("larger"),
            "{err}"
        );
        let err = inspect("deployed build", b"nope").unwrap_err();
        assert!(err.starts_with("deployed build:"), "{err}");
    }

    #[test]
    fn instance_key_round_trips() {
        // The native USDC-style example ID from the Stellar docs is not needed:
        // any valid C... strkey works. This is the all-zero contract.
        let id = stellar_xdr::ContractId(stellar_xdr::Hash([0; 32])).to_string();
        let key = String::from_utf8(instance_key(&id).unwrap()).unwrap();
        let parsed = LedgerKey::from_xdr_base64(&key, Limits::none()).unwrap();
        assert!(matches!(parsed, LedgerKey::ContractData(_)));
        assert!(instance_key("GABC").is_err());
    }

    #[test]
    fn code_wasm_rejects_non_code() {
        assert!(code_wasm("AAAA").is_err());
    }

    #[test]
    fn code_key_from_hash_matches_the_code_entry() {
        let hex = "ab".repeat(32);
        let key = String::from_utf8(code_key_from_hash(&hex).unwrap()).unwrap();
        let LedgerKey::ContractCode(c) = LedgerKey::from_xdr_base64(&key, Limits::none()).unwrap()
        else {
            panic!("not a code key");
        };
        assert_eq!(c.hash.0, [0xab; 32]);
        assert!(code_key_from_hash(&format!(" {} ", hex.to_uppercase())).is_ok());
        assert!(code_key_from_hash("abc").unwrap_err().contains("64 hex"));
        assert!(code_key_from_hash(&"zz".repeat(32)).is_err());
    }

    #[test]
    fn inspect_reports_the_spec_shaking_model() {
        // The fixtures are built with soroban-sdk 30.
        let out = inspect("new build", &fixture("vault-v1.wasm")).unwrap();
        let v: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(v["spec_shaking"], "references");
        assert!(v["functions"].is_object());
    }

    #[test]
    fn check_specs_matches_check() {
        let spec = |name: &str| {
            soroban_spec::read::base64_from_wasm(&fixture(name))
                .unwrap()
                .into_bytes()
        };
        let report = |out: Vec<u8>| -> serde_json::Value { serde_json::from_slice(&out).unwrap() };
        let r =
            report(check_specs(&spec("vault-v1.wasm"), &spec("vault-v2-breaking.wasm")).unwrap());
        assert_eq!(r["verdict"], "breaking");
        let w = report(
            check(
                &fixture("vault-v1.wasm"),
                &fixture("vault-v2-breaking.wasm"),
            )
            .unwrap(),
        );
        assert_eq!(r["breaking"], w["breaking"]);
        let mut wrapped = spec("vault-v1.wasm");
        wrapped.insert(10, b'\n');
        assert!(check_specs(&wrapped, &spec("vault-v2-safe.wasm")).is_ok());
        assert!(check_specs(b"not base64!", &spec("vault-v1.wasm"))
            .unwrap_err()
            .starts_with("deployed spec:"));
    }
}
