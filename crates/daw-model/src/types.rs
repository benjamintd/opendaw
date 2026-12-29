//! Core value types, IDs, finite float wrapper, fractional-index `Rank`,
//! and frozen `#[repr(u8)]` wire discriminants (ADR 0001 §2.2–2.3).

use crate::limits::MAX_RANK_BYTES;
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use std::cmp::Ordering;
use std::fmt;
use std::hash::{Hash, Hasher};
use std::str::FromStr;

/// Persisted unsigned musical timeline coordinate (`PPQ = 960`, `0..=MAX_SONG_TICKS`).
pub type Tick = u64;

/// Persisted unsigned canonical audio sample frame (`48_000 Hz`, `0..=MAX_SONG_SAMPLES`).
pub type SampleFrame = u64;

/// Ephemeral signed tick delta / pre-roll offset.
pub type TickOffset = i64;

/// Ephemeral signed sample delta / pre-roll offset.
pub type SampleOffset = i64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IdParseError {
    InvalidLength { expected: usize, got: usize },
    InvalidFormat,
    InvalidHex,
}

impl fmt::Display for IdParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidLength { expected, got } => {
                write!(f, "invalid id length: expected {expected}, got {got}")
            }
            Self::InvalidFormat => write!(f, "invalid UUID hyphen format"),
            Self::InvalidHex => write!(f, "invalid hex digit"),
        }
    }
}

impl std::error::Error for IdParseError {}

fn hex_nibble(b: u8) -> Result<u8, IdParseError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(IdParseError::InvalidHex),
    }
}

fn parse_uuid_bytes(s: &str) -> Result<[u8; 16], IdParseError> {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return Err(IdParseError::InvalidLength {
            expected: 36,
            got: bytes.len(),
        });
    }
    if bytes[8] != b'-' || bytes[13] != b'-' || bytes[18] != b'-' || bytes[23] != b'-' {
        return Err(IdParseError::InvalidFormat);
    }
    let mut out = [0u8; 16];
    let mut idx = 0usize;
    let mut i = 0usize;
    while i < 36 {
        if i == 8 || i == 13 || i == 18 || i == 23 {
            i += 1;
            continue;
        }
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out[idx] = (hi << 4) | lo;
        idx += 1;
        i += 2;
    }
    Ok(out)
}

fn format_uuid_bytes(bytes: &[u8; 16], f: &mut fmt::Formatter<'_>) -> fmt::Result {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut buf = [0u8; 36];
    let mut pos = 0usize;
    for (idx, &b) in bytes.iter().enumerate() {
        if idx == 4 || idx == 6 || idx == 8 || idx == 10 {
            buf[pos] = b'-';
            pos += 1;
        }
        buf[pos] = HEX[(b >> 4) as usize];
        buf[pos + 1] = HEX[(b & 0x0f) as usize];
        pos += 2;
    }
    let s = std::str::from_utf8(&buf).expect("ASCII UUID buffer is valid UTF-8");
    f.write_str(s)
}

fn parse_hex32(s: &str) -> Result<[u8; 32], IdParseError> {
    let bytes = s.as_bytes();
    if bytes.len() != 64 {
        return Err(IdParseError::InvalidLength {
            expected: 64,
            got: bytes.len(),
        });
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = hex_nibble(bytes[2 * i])?;
        let lo = hex_nibble(bytes[2 * i + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}

fn format_hex32(bytes: &[u8; 32], f: &mut fmt::Formatter<'_>) -> fmt::Result {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut buf = [0u8; 64];
    for (i, &b) in bytes.iter().enumerate() {
        buf[2 * i] = HEX[(b >> 4) as usize];
        buf[2 * i + 1] = HEX[(b & 0x0f) as usize];
    }
    let s = std::str::from_utf8(&buf).expect("ASCII hex buffer is valid UTF-8");
    f.write_str(s)
}

/// 16-byte entity identifier (UUIDv7). Ordered by unsigned byte lexicographic order.
#[derive(Copy, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct EntityId(pub [u8; 16]);

impl EntityId {
    /// All-zero sentinel entity ID (used as `SongMeta` key in ADR 0002).
    pub const NIL: Self = Self([0u8; 16]);

    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }
}

impl fmt::Display for EntityId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        format_uuid_bytes(&self.0, f)
    }
}

impl fmt::Debug for EntityId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "EntityId({self})")
    }
}

impl FromStr for EntityId {
    type Err = IdParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        parse_uuid_bytes(s).map(Self)
    }
}

impl Serialize for EntityId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if serializer.is_human_readable() {
            serializer.serialize_str(&self.to_string())
        } else {
            self.0.serialize(serializer)
        }
    }
}

impl<'de> Deserialize<'de> for EntityId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        if deserializer.is_human_readable() {
            let s = String::deserialize(deserializer)?;
            Self::from_str(&s).map_err(de::Error::custom)
        } else {
            <[u8; 16]>::deserialize(deserializer).map(Self)
        }
    }
}

/// 16-byte actor identifier (per-session / per-agent UUIDv4/v7).
#[derive(Copy, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct ActorId(pub [u8; 16]);

impl ActorId {
    pub const NIL: Self = Self([0u8; 16]);

    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }
}

impl fmt::Display for ActorId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        format_uuid_bytes(&self.0, f)
    }
}

impl fmt::Debug for ActorId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ActorId({self})")
    }
}

impl FromStr for ActorId {
    type Err = IdParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        parse_uuid_bytes(s).map(Self)
    }
}

impl Serialize for ActorId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if serializer.is_human_readable() {
            serializer.serialize_str(&self.to_string())
        } else {
            self.0.serialize(serializer)
        }
    }
}

impl<'de> Deserialize<'de> for ActorId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        if deserializer.is_human_readable() {
            let s = String::deserialize(deserializer)?;
            Self::from_str(&s).map_err(de::Error::custom)
        } else {
            <[u8; 16]>::deserialize(deserializer).map(Self)
        }
    }
}

/// 32-byte BLAKE3 content hash (64-char lowercase hex in human-readable formats,
/// raw `[u8; 32]` in binary).
#[derive(Copy, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct AssetHash(pub [u8; 32]);

impl AssetHash {
    pub const ZERO: Self = Self([0u8; 32]);

    pub const fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Display for AssetHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        format_hex32(&self.0, f)
    }
}

impl fmt::Debug for AssetHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "AssetHash({self})")
    }
}

impl FromStr for AssetHash {
    type Err = IdParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        parse_hex32(s).map(Self)
    }
}

impl Serialize for AssetHash {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if serializer.is_human_readable() {
            serializer.serialize_str(&self.to_string())
        } else {
            self.0.serialize(serializer)
        }
    }
}

impl<'de> Deserialize<'de> for AssetHash {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        if deserializer.is_human_readable() {
            let s = String::deserialize(deserializer)?;
            Self::from_str(&s).map_err(de::Error::custom)
        } else {
            <[u8; 32]>::deserialize(deserializer).map(Self)
        }
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FiniteF32Error;

impl fmt::Display for FiniteF32Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "float value must be finite (no NaN or +/-Infinity)")
    }
}

impl std::error::Error for FiniteF32Error {}

/// Canonical finite `f32` wrapper: rejects `NaN` and `±Inf`, and canonicalizes `-0.0 -> 0.0`.
#[derive(Copy, Clone, Debug, Default)]
pub struct FiniteF32(f32);

impl FiniteF32 {
    pub const ZERO: Self = Self(0.0);

    pub fn new(value: f32) -> Result<Self, FiniteF32Error> {
        if !value.is_finite() {
            return Err(FiniteF32Error);
        }
        let canonical = if value == 0.0 { 0.0 } else { value };
        Ok(Self(canonical))
    }

    pub const fn get(self) -> f32 {
        self.0
    }
}

impl PartialEq for FiniteF32 {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

impl Eq for FiniteF32 {}

impl PartialOrd for FiniteF32 {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for FiniteF32 {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

impl Hash for FiniteF32 {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.to_bits().hash(state);
    }
}

impl Serialize for FiniteF32 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_f32(self.0)
    }
}

impl<'de> Deserialize<'de> for FiniteF32 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let v = f32::deserialize(deserializer)?;
        Self::new(v).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RankError {
    Empty,
    TooLong { len: usize, max: usize },
    InvalidChar(u8),
    TrailingZero,
}

impl fmt::Display for RankError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(f, "rank must be non-empty"),
            Self::TooLong { len, max } => write!(f, "rank length {len} exceeds max {max}"),
            Self::InvalidChar(b) => write!(f, "invalid base-62 rank byte 0x{b:02x}"),
            Self::TrailingZero => write!(f, "rank must not end with '0'"),
        }
    }
}

impl std::error::Error for RankError {}

const BASE62: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

fn base62_to_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'A'..=b'Z' => Some(b - b'A' + 10),
        b'a'..=b'z' => Some(b - b'a' + 36),
        _ => None,
    }
}

/// Lexicographic fractional-index key (`1..=MAX_RANK_BYTES`, ASCII base-62,
/// never ending with `'0'`, ADR 0001 §2.3).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Rank(String);

impl Rank {
    /// Canonical initial midpoint rank `"V"` (base-62 index 31).
    pub fn first() -> Self {
        Self("V".to_string())
    }

    pub fn new(s: impl Into<String>) -> Result<Self, RankError> {
        let s = s.into();
        Self::validate_str(&s)?;
        Ok(Self(s))
    }

    pub fn validate_str(s: &str) -> Result<(), RankError> {
        let bytes = s.as_bytes();
        if bytes.is_empty() {
            return Err(RankError::Empty);
        }
        if bytes.len() > MAX_RANK_BYTES {
            return Err(RankError::TooLong {
                len: bytes.len(),
                max: MAX_RANK_BYTES,
            });
        }
        for &b in bytes {
            if base62_to_digit(b).is_none() {
                return Err(RankError::InvalidChar(b));
            }
        }
        if *bytes.last().expect("checked non-empty") == b'0' {
            return Err(RankError::TrailingZero);
        }
        Ok(())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn digit_at(&self, idx: usize) -> u8 {
        self.0
            .as_bytes()
            .get(idx)
            .and_then(|&b| base62_to_digit(b))
            .unwrap_or(0)
    }

    /// Returns a strictly smaller valid rank (`res < self`), or `None` on 64-byte overflow.
    pub fn before(&self) -> Option<Self> {
        let bytes = self.0.as_bytes();
        let first_nz = bytes.iter().position(|&b| b != b'0')?;
        let d = base62_to_digit(bytes[first_nz])?;
        if d >= 2 {
            let mut out = vec![b'0'; first_nz + 1];
            out[first_nz] = BASE62[(d / 2) as usize];
            return Some(Self(String::from_utf8(out).expect("ASCII")));
        }
        // d == 1: need "0"*(first_nz + 1) + "V"
        if first_nz + 2 > MAX_RANK_BYTES {
            return None;
        }
        let mut out = vec![b'0'; first_nz + 2];
        out[first_nz + 1] = b'V';
        Some(Self(String::from_utf8(out).expect("ASCII")))
    }

    /// Returns a strictly greater valid rank (`res > self`), or `None` on 64-byte overflow.
    pub fn after(&self) -> Option<Self> {
        let mut out = Vec::with_capacity(self.0.len().saturating_add(1).min(MAX_RANK_BYTES));
        for i in 0..MAX_RANK_BYTES {
            let d = self.digit_at(i);
            if d < 61 {
                let mid = d + (62 - d) / 2;
                out.push(BASE62[mid as usize]);
                return Some(Self(String::from_utf8(out).expect("ASCII")));
            }
            out.push(b'z');
        }
        None
    }

    /// Returns a strictly intermediate valid rank (`a < mid < b`), or `None` if
    /// `a >= b` or no valid rank fits within `MAX_RANK_BYTES`.
    pub fn between(a: &Self, b: &Self) -> Option<Self> {
        if a >= b {
            return None;
        }
        let mut out = Vec::with_capacity(MAX_RANK_BYTES);
        for i in 0..MAX_RANK_BYTES {
            let da = a.digit_at(i);
            let db = b.digit_at(i);
            if da == db {
                out.push(BASE62[da as usize]);
                continue;
            }
            debug_assert!(da < db);
            if db - da >= 2 {
                let mid = da + (db - da) / 2;
                debug_assert!(mid > 0);
                out.push(BASE62[mid as usize]);
                return Some(Self(String::from_utf8(out).expect("ASCII")));
            }
            // db - da == 1: keep da and extend strictly above `a` (automatically < `b`).
            out.push(BASE62[da as usize]);
            for j in (i + 1)..MAX_RANK_BYTES {
                let aj = a.digit_at(j);
                if aj < 61 {
                    let mid = aj + (62 - aj) / 2;
                    debug_assert!(mid > 0);
                    out.push(BASE62[mid as usize]);
                    return Some(Self(String::from_utf8(out).expect("ASCII")));
                }
                out.push(b'z');
            }
            return None;
        }
        None
    }
}

impl fmt::Display for Rank {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for Rank {
    type Err = RankError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::new(s)
    }
}

impl Serialize for Rank {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Rank {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Self::new(s).map_err(de::Error::custom)
    }
}

/// Persisted clip anchor on the timeline (ADR 0001 §2.2, canonical JSON tagging per ADR 0002 §2.1).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum TimelinePos {
    Ticks(Tick),
    Samples(SampleFrame),
}

/// Frozen `#[repr(u8)]` track kind discriminants (ADR 0001 §2.3).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
#[serde(rename_all = "snake_case")]
pub enum TrackKind {
    Audio = 0,
    Bus = 1,
    Master = 2,
    /// Plays its MIDI clips through the first active instrument in its plugin chain.
    Midi = 3,
}

impl TrackKind {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Audio),
            1 => Some(Self::Bus),
            2 => Some(Self::Master),
            3 => Some(Self::Midi),
            _ => None,
        }
    }
}

/// Frozen `#[repr(u8)]` audio asset codec discriminants (ADR 0001 §2.3, ADR 0002 §2.1).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
#[serde(rename_all = "snake_case")]
pub enum AudioCodec {
    Flac = 0,
    PcmF32Le = 1,
}

impl AudioCodec {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Flac),
            1 => Some(Self::PcmF32Le),
            _ => None,
        }
    }
}

/// Frozen `#[repr(u8)]` automation curve discriminants (ADR 0001 §2.3).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
#[serde(rename_all = "snake_case")]
pub enum AutomationCurve {
    Linear = 0,
    Step = 1,
    /// Slow start, fast end.
    Exponential = 2,
    /// Fast start, slow end.
    Logarithmic = 3,
    /// Slow start and end.
    Smooth = 4,
}

impl AutomationCurve {
    pub const ALL: [Self; 5] = [
        Self::Linear,
        Self::Step,
        Self::Exponential,
        Self::Logarithmic,
        Self::Smooth,
    ];

    /// How far the value has moved to the next point, `0..=1`, at `t` in `0..1` of the way.
    /// Cubic, with only `+ - *`, so that Rust, WASM and TypeScript agree to the bit.
    pub fn shape(self, t: f64) -> f64 {
        match self {
            Self::Linear => t,
            Self::Step => 0.0,
            Self::Exponential => t * t * t,
            Self::Logarithmic => {
                let u = 1.0 - t;
                1.0 - u * u * u
            }
            Self::Smooth => t * t * (3.0 - 2.0 * t),
        }
    }

    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Linear),
            1 => Some(Self::Step),
            2 => Some(Self::Exponential),
            3 => Some(Self::Logarithmic),
            4 => Some(Self::Smooth),
            _ => None,
        }
    }
}
