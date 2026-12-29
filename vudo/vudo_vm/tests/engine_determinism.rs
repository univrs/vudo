//! Roadmap V9 (deterministic execution, so replay holds on any host): the
//! one production engine (`Sandbox::new`) canonicalizes NaNs, refuses
//! relaxed SIMD, and initializes memory without copy-on-write.
//!
//! Oracles: a NaN-producing float op gives the canonical NaN bits, the same
//! in every instance (without canonicalization a NaN's payload propagates,
//! and its bits depend on the host CPU); a module using a relaxed-SIMD op is
//! refused at load, while plain SIMD still loads; instantiation (data
//! segments and a start function) costs the same fuel in every fresh
//! instance, including one created after another instance dirtied its
//! memory.

use std::time::Duration;
use vudo_vm::sandbox::{ResourceLimits, Sandbox, SandboxError};
use wasmtime::Val;

const FUEL: u64 = 10_000_000;
/// The canonical quiet NaNs Cranelift writes when canonicalizing.
const CANON_F32: u32 = 0x7fc0_0000;
const CANON_F64: u64 = 0x7ff8_0000_0000_0000;

fn limits() -> ResourceLimits {
    ResourceLimits {
        memory_bytes: 16 * 65_536,
        cpu_quota: 0.5,
        max_fuel: FUEL,
        max_duration: Duration::from_secs(5),
        ..ResourceLimits::default()
    }
}

fn sandbox(wat: &str) -> Result<Sandbox, SandboxError> {
    let wasm = wat::parse_str(wat).expect("valid WAT");
    let mut sb = Sandbox::new_with_defaults(&wasm, [7u8; 32], limits())?;
    sb.initialize()?;
    Ok(sb)
}

fn call(sb: &mut Sandbox, f: &str) -> Val {
    let r = sb.invoke(f, &[]).expect("invoke");
    assert!(r.success, "{f}: {:?}", r.error);
    r.return_value.expect("a result")[0]
}

const NANS: &str = r#"(module
  ;; A NaN with a payload: without canonicalization, arithmetic on it keeps
  ;; (a quieted copy of) the payload, which differs between hosts.
  (func (export "add_payload_f32") (result i32)
    (i32.reinterpret_f32 (f32.add (f32.reinterpret_i32 (i32.const 0x7fa00001)) (f32.const 1))))
  (func (export "div_zero_f32") (result i32)
    (i32.reinterpret_f32 (f32.div (f32.const 0) (f32.const 0))))
  (func (export "sqrt_neg_f64") (result i64)
    (i64.reinterpret_f64 (f64.sqrt (f64.const -1))))
  (func (export "mul_payload_f64") (result i64)
    (i64.reinterpret_f64 (f64.mul (f64.reinterpret_i64 (i64.const 0x7ff4000000000001)) (f64.const 2)))))"#;

#[test]
fn nan_producing_ops_give_canonical_bits_in_every_instance() {
    let mut seen = Vec::new();
    for _ in 0..3 {
        let mut sb = sandbox(NANS).unwrap();
        let bits = (
            call(&mut sb, "add_payload_f32").unwrap_i32() as u32,
            call(&mut sb, "div_zero_f32").unwrap_i32() as u32,
            call(&mut sb, "sqrt_neg_f64").unwrap_i64() as u64,
            call(&mut sb, "mul_payload_f64").unwrap_i64() as u64,
        );
        assert_eq!(
            bits,
            (CANON_F32, CANON_F32, CANON_F64, CANON_F64),
            "{bits:x?}"
        );
        seen.push(bits);
    }
    assert!(seen.windows(2).all(|w| w[0] == w[1]));
}

#[test]
fn relaxed_simd_is_refused_and_plain_simd_loads() {
    let relaxed = r#"(module (func (export "f") (param v128) (result v128)
        (i32x4.relaxed_trunc_f32x4_s (local.get 0))))"#;
    let err = sandbox(relaxed)
        .err()
        .expect("a relaxed-SIMD module must be refused");
    assert!(
        matches!(err, SandboxError::InvalidModule(_)),
        "refused at load, not at run: {err:?}"
    );

    let plain = r#"(module (func (export "lanes") (result i32)
        (i32x4.extract_lane 2 (i32x4.add (v128.const i32x4 1 2 3 4) (v128.const i32x4 10 20 30 40)))))"#;
    let mut sb = sandbox(plain).expect("plain SIMD still loads");
    assert_eq!(call(&mut sb, "lanes").unwrap_i32(), 33);
}

const INIT: &str = r#"(module
  (memory (export "memory") 4)
  (global $sum (mut i32) (i32.const 0))
  (data (i32.const 0) "the data segment is copied into a fresh memory on every instantiation")
  (data (i32.const 65536) "\01\02\03\04\05\06\07\08")
  ;; The start function reads the initialized memory and dirties it.
  (func $start (local $i i32)
    (loop $l
      (global.set $sum (i32.add (global.get $sum) (i32.load8_u (local.get $i))))
      (i32.store8 (local.get $i) (i32.const 0xff))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l (i32.lt_u (local.get $i) (i32.const 256)))))
  (start $start)
  (func (export "sum") (result i32) (global.get $sum)))"#;

/// Fuel the instantiation took: data segments and the start function.
fn instantiation_fuel() -> (u64, i32) {
    let mut sb = sandbox(INIT).unwrap();
    sb.set_fuel(FUEL).unwrap();
    sb.instantiate().expect("instantiate");
    let used = FUEL - sb.remaining_fuel().expect("fuel metering is on");
    (used, call(&mut sb, "sum").unwrap_i32())
}

#[test]
fn instantiation_costs_the_same_fuel_in_every_fresh_instance() {
    let first = instantiation_fuel();
    assert!(first.0 > 0, "the start function must cost fuel");
    // Every later instance starts from the module's data, not from memory
    // an earlier instance's start function overwrote with 0xff.
    for _ in 0..4 {
        assert_eq!(instantiation_fuel(), first);
    }
}
