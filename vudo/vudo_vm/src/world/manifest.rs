//! The `dol.capabilities.v1` custom section (RFC 0008 §7, roadmap V4).
//!
//! DOL compiles a module's `permit spirit to use …` clause into this
//! section: deterministic CBOR (RFC 8949 §4.2.1) holding
//!
//! ```text
//! { "host_caps": [family name…, sorted, deduplicated],
//!   "fuel_max": uint,            (omitted when not given)
//!   "nbf": uint, "exp": uint }   (Unix seconds; omitted when not given)
//! ```
//!
//! The section sits inside the module bytes, so it is covered by the signed
//! package hash. The parser is strict: anything but that exact shape, in
//! canonical form, is refused, so one module never has two readings.

use super::capability::Family;

/// Name of the custom section.
pub const SECTION: &str = "dol.capabilities.v1";

/// Longest section the parser accepts. A manifest names at most a few
/// families; anything larger is not one.
pub const MAX_SECTION_BYTES: usize = 4096;

/// A parsed `dol.capabilities.v1` manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityManifest {
    /// Family names as written (`world.time.v1`), sorted and unique.
    pub host_caps: Vec<String>,
    /// Fuel ceiling (RFC 0005 §9 rule 3).
    pub fuel_max: Option<u64>,
    /// Not valid before (Unix seconds).
    pub nbf: Option<u64>,
    /// Not valid after (Unix seconds).
    pub exp: Option<u64>,
}

impl CapabilityManifest {
    /// The families the VM knows among `host_caps`. A name the VM does not
    /// know (a family from a later ABI) grants nothing here.
    pub fn families(&self) -> Vec<Family> {
        self.host_caps
            .iter()
            .filter_map(|n| Family::from_name(n))
            .collect()
    }

    /// Whether `now` (Unix seconds) is inside `[nbf, exp]`.
    pub fn valid_at(&self, now: u64) -> bool {
        self.nbf.is_none_or(|nbf| now >= nbf) && self.exp.is_none_or(|exp| now <= exp)
    }

    /// Parses the section's content.
    ///
    /// # Errors
    ///
    /// A description of the first problem: not a definite map, an unknown,
    /// repeated or out-of-order key, a non-shortest integer, unsorted or
    /// repeated families, a malformed family name, an empty window,
    /// trailing bytes, or more than [`MAX_SECTION_BYTES`].
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_SECTION_BYTES {
            return Err(format!(
                "{SECTION} is {} bytes (limit {MAX_SECTION_BYTES})",
                bytes.len()
            ));
        }
        let mut r = Reader { bytes, at: 0 };
        let entries = r.head(5)?;
        let mut out = Self {
            host_caps: Vec::new(),
            fuel_max: None,
            nbf: None,
            exp: None,
        };
        let mut seen_caps = false;
        let mut last_key: Option<&[u8]> = None;
        for _ in 0..entries {
            let start = r.at;
            let key = r.text()?;
            let encoded = &bytes[start..r.at];
            // Canonical order: encoded keys strictly increasing (§4.2.1).
            if last_key.is_some_and(|k| k >= encoded) {
                return Err(format!(
                    "{SECTION}: key {key:?} is out of order or repeated"
                ));
            }
            last_key = Some(encoded);
            match key {
                "host_caps" => {
                    seen_caps = true;
                    let n = r.head(4)?;
                    for _ in 0..n {
                        let name = r.text()?;
                        if !is_family_name(name) {
                            return Err(format!("{SECTION}: {name:?} is not a family name"));
                        }
                        if out.host_caps.last().is_some_and(|p| p.as_str() >= name) {
                            return Err(format!(
                                "{SECTION}: host_caps is not sorted and unique at {name:?}"
                            ));
                        }
                        out.host_caps.push(name.to_string());
                    }
                }
                "fuel_max" => out.fuel_max = Some(r.head(0)?),
                "nbf" => out.nbf = Some(r.head(0)?),
                "exp" => out.exp = Some(r.head(0)?),
                other => return Err(format!("{SECTION}: unknown key {other:?}")),
            }
        }
        if r.at != bytes.len() {
            return Err(format!("{SECTION}: trailing bytes"));
        }
        if !seen_caps {
            return Err(format!("{SECTION}: missing host_caps"));
        }
        match (out.nbf, out.exp) {
            (Some(nbf), Some(exp)) if nbf >= exp => {
                return Err(format!("{SECTION}: window [{nbf}, {exp}] is empty"))
            }
            (Some(_), None) | (None, Some(_)) => {
                return Err(format!("{SECTION}: nbf and exp come together"))
            }
            _ => {}
        }
        Ok(out)
    }
}

/// `world.<name>.v1`, lowercase ASCII letters in the name.
fn is_family_name(s: &str) -> bool {
    s.strip_prefix("world.")
        .and_then(|r| r.strip_suffix(".v1"))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_lowercase()))
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn byte(&mut self) -> Result<u8, String> {
        let b = *self
            .bytes
            .get(self.at)
            .ok_or_else(|| format!("{SECTION}: truncated"))?;
        self.at += 1;
        Ok(b)
    }

    /// A definite-length head of `major` type, in shortest form.
    fn head(&mut self, major: u8) -> Result<u64, String> {
        let b = self.byte()?;
        if b >> 5 != major {
            return Err(format!(
                "{SECTION}: expected CBOR major type {major}, found {}",
                b >> 5
            ));
        }
        let (len, min) = match b & 0x1f {
            v @ 0..=23 => return Ok(u64::from(v)),
            24 => (1, 24),
            25 => (2, 1 << 8),
            26 => (4, 1 << 16),
            27 => (8, 1 << 32),
            _ => return Err(format!("{SECTION}: indefinite or reserved length")),
        };
        let mut v = 0u64;
        for _ in 0..len {
            v = (v << 8) | u64::from(self.byte()?);
        }
        if v < min {
            return Err(format!("{SECTION}: integer {v} not in shortest form"));
        }
        Ok(v)
    }

    fn text(&mut self) -> Result<&'a str, String> {
        let n = usize::try_from(self.head(3)?).map_err(|_| format!("{SECTION}: text too long"))?;
        let end = self
            .at
            .checked_add(n)
            .filter(|e| *e <= self.bytes.len())
            .ok_or_else(|| format!("{SECTION}: truncated"))?;
        let s = std::str::from_utf8(&self.bytes[self.at..end])
            .map_err(|_| format!("{SECTION}: text is not UTF-8"))?;
        self.at = end;
        Ok(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    /// The section univrs-dol add4b9c2 writes into commons.wasm.
    const COMMONS: &str =
        "a2686675656c5f6d61781a02faf08069686f73745f63617073816d776f726c642e74696d652e7631";

    #[test]
    fn reads_the_commons_world_manifest() {
        let m = CapabilityManifest::parse(&hex(COMMONS)).unwrap();
        assert_eq!(m.host_caps, ["world.time.v1"]);
        assert_eq!(m.fuel_max, Some(50_000_000));
        assert_eq!((m.nbf, m.exp), (None, None));
        assert_eq!(m.families(), [Family::Time]);
        assert!(m.valid_at(0));
    }

    /// The bytes dol's `manifest_window_keys_sort_before_longer_keys` pins.
    #[test]
    fn reads_a_window() {
        let mut b = vec![0xa3, 0x63];
        b.extend(b"exp");
        b.push(0x14);
        b.push(0x63);
        b.extend(b"nbf");
        b.push(0x0a);
        b.push(0x69);
        b.extend(b"host_caps");
        b.push(0x81);
        b.push(0x6d);
        b.extend(b"world.core.v1");
        let m = CapabilityManifest::parse(&b).unwrap();
        assert_eq!((m.nbf, m.exp), (Some(10), Some(20)));
        assert!(!m.valid_at(9) && m.valid_at(10) && m.valid_at(20) && !m.valid_at(21));
        assert_eq!(m.families(), [Family::Core]);
    }

    #[test]
    fn unknown_families_grant_nothing() {
        let mut b = vec![0xa1, 0x69];
        b.extend(b"host_caps");
        b.push(0x82);
        b.push(0x6e);
        b.extend(b"world.smell.v1");
        b.push(0x6d);
        b.extend(b"world.time.v1");
        let m = CapabilityManifest::parse(&b).unwrap();
        assert_eq!(m.host_caps.len(), 2);
        assert_eq!(m.families(), [Family::Time]);
    }

    #[test]
    fn refuses_every_other_shape() {
        let ok = hex(COMMONS);
        let mut cases: Vec<(&str, Vec<u8>)> = vec![
            ("empty", vec![]),
            ("trailing byte", [ok.clone(), vec![0]].concat()),
            (
                "indefinite map",
                [vec![0xbf], ok[1..].to_vec(), vec![0xff]].concat(),
            ),
            ("array, not map", vec![0x80]),
            ("missing host_caps", vec![0xa0]),
        ];
        // fuel_max 0 written as a one-byte head: not shortest form.
        let mut long = vec![0xa2, 0x68];
        long.extend(b"fuel_max");
        long.extend([0x18, 0x05, 0x69]);
        long.extend(b"host_caps");
        long.push(0x80);
        cases.push(("non-shortest integer", long));
        // Keys swapped.
        let mut swapped = vec![0xa2, 0x69];
        swapped.extend(b"host_caps");
        swapped.push(0x80);
        swapped.push(0x68);
        swapped.extend(b"fuel_max");
        swapped.push(0x01);
        cases.push(("keys out of order", swapped));
        let mut unknown = vec![0xa2, 0x63];
        unknown.extend(b"cap");
        unknown.push(0x01);
        unknown.push(0x69);
        unknown.extend(b"host_caps");
        unknown.push(0x80);
        cases.push(("unknown key", unknown));
        let caps = |names: &[&str]| {
            let mut b = vec![0xa1, 0x69];
            b.extend(b"host_caps");
            b.push(0x80 | names.len() as u8);
            for n in names {
                b.push(0x60 | n.len() as u8);
                b.extend(n.as_bytes());
            }
            b
        };
        cases.push(("unsorted", caps(&["world.time.v1", "world.input.v1"])));
        cases.push(("repeated", caps(&["world.time.v1", "world.time.v1"])));
        cases.push(("not a family", caps(&["network.v1"])));
        cases.push(("upper case", caps(&["world.Time.v1"])));
        cases.push(("too large", vec![0; MAX_SECTION_BYTES + 1]));
        let mut empty_window = vec![0xa3, 0x63];
        empty_window.extend(b"exp");
        empty_window.push(0x05);
        empty_window.push(0x63);
        empty_window.extend(b"nbf");
        empty_window.push(0x05);
        empty_window.push(0x69);
        empty_window.extend(b"host_caps");
        empty_window.push(0x80);
        cases.push(("empty window", empty_window));
        let mut half_window = vec![0xa2, 0x63];
        half_window.extend(b"nbf");
        half_window.push(0x05);
        half_window.push(0x69);
        half_window.extend(b"host_caps");
        half_window.push(0x80);
        cases.push(("nbf without exp", half_window));
        for (what, bytes) in cases {
            assert!(
                CapabilityManifest::parse(&bytes).is_err(),
                "{what} was accepted"
            );
        }
    }
}
