//! Held keys → the kernel's velocity command (Profile A input).
//!
//! Movement is world-axis aligned, not camera-relative: the cube's camera is
//! presentation state and must not reach authoritative input. (The orrery
//! Spirit shows the other option: a quantized heading carried in the
//! logged command.)

use spirit_runtime::input::hid;
use spirit_runtime::Keys;

use crate::sim::SPEED_RAW;

/// Quantized velocity (Q16.16 raw): ±[`SPEED_RAW`] per axis. D/→ = +x,
/// A/← = −x, W/↑ = −z (forward), S/↓ = +z. y is always 0. Opposite keys
/// cancel.
pub fn velocity(keys: &Keys) -> [i32; 3] {
    let x = keys.any(&[hid::D, hid::RIGHT]) - keys.any(&[hid::A, hid::LEFT]);
    let z = keys.any(&[hid::S, hid::DOWN]) - keys.any(&[hid::W, hid::UP]);
    [x * SPEED_RAW, 0, z * SPEED_RAW]
}
