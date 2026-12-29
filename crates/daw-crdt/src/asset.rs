//! Content-addressed BLAKE3 `AudioAsset` hashing and join-semilattice merge
//! (`G-Set + max(peaks_hash)`, ADR 0002 §2.1 Primitive B).

use daw_model::{AssetHash, AudioAsset};
use std::fmt;

/// Domain separation prefix frozen in ADR 0002 §2.1.
const ASSET_HASH_DOMAIN: &[u8] = b"daw-asset-v1";

/// Computes the canonical BLAKE3 `AssetHash` over an `AudioAsset`'s immutable fields
/// (explicitly excluding `peaks_hash` so regenerated waveform peaks merge commutatively).
///
/// Exact preimage:
/// `BLAKE3("daw-asset-v1" || sample_rate_hz.to_le_bytes() || [channels] || total_samples.to_le_bytes() || [codec as u8] || (chunk_hashes.len() as u32).to_le_bytes() || chunk_hashes[0..N])`
pub fn compute_asset_hash(asset: &AudioAsset) -> AssetHash {
    let mut hasher = blake3::Hasher::new();
    hasher.update(ASSET_HASH_DOMAIN);
    hasher.update(&asset.sample_rate_hz.to_le_bytes());
    hasher.update(&[asset.channels]);
    hasher.update(&asset.total_samples.to_le_bytes());
    hasher.update(&[asset.codec as u8]);
    let chunk_count =
        u32::try_from(asset.chunk_hashes.len()).expect("chunk_hashes length must fit in u32");
    hasher.update(&chunk_count.to_le_bytes());
    for chunk in &asset.chunk_hashes {
        hasher.update(chunk.as_bytes());
    }
    AssetHash::from_bytes(*hasher.finalize().as_bytes())
}

/// Errors encountered when verifying or merging an `AudioAsset`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AssetMergeError {
    /// `incoming.hash` does not equal `compute_asset_hash(&incoming)`.
    HashMismatch {
        declared: AssetHash,
        computed: AssetHash,
    },
    /// Attempted to merge two assets with different `hash` keys.
    KeyMismatch {
        current: AssetHash,
        incoming: AssetHash,
    },
    /// Hashed fields differed despite equal `AssetHash`.
    ContentMismatch { hash: AssetHash },
}

impl fmt::Display for AssetMergeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::HashMismatch { declared, computed } => {
                write!(
                    f,
                    "audio asset hash mismatch: declared {declared}, computed {computed}"
                )
            }
            Self::KeyMismatch { current, incoming } => {
                write!(
                    f,
                    "cannot merge different audio assets: current {current}, incoming {incoming}"
                )
            }
            Self::ContentMismatch { hash } => {
                write!(
                    f,
                    "audio asset {hash} has conflicting immutable fields on hash collision"
                )
            }
        }
    }
}

impl std::error::Error for AssetMergeError {}

/// Checks that all hashed immutable fields of two `AudioAsset` descriptors match.
pub(crate) fn hashed_fields_equal(a: &AudioAsset, b: &AudioAsset) -> bool {
    a.sample_rate_hz == b.sample_rate_hz
        && a.channels == b.channels
        && a.total_samples == b.total_samples
        && a.codec == b.codec
        && a.chunk_hashes == b.chunk_hashes
}

/// Commutative, associative, idempotent merge on `AudioAsset` collision (ADR 0002 §2.1):
/// 1. Verifies `incoming.hash == compute_asset_hash(&incoming)`.
/// 2. Verifies all hashed immutable fields match `current`.
/// 3. Joins `peaks_hash = max(current.peaks_hash, incoming.peaks_hash)`.
///
/// Returns `Ok(true)` iff `peaks_hash` strictly increased (requiring a `server_seq` bump).
pub fn merge_asset(
    current: &mut AudioAsset,
    incoming: AudioAsset,
) -> Result<bool, AssetMergeError> {
    if current.hash != incoming.hash {
        return Err(AssetMergeError::KeyMismatch {
            current: current.hash,
            incoming: incoming.hash,
        });
    }
    let computed = compute_asset_hash(&incoming);
    if incoming.hash != computed {
        return Err(AssetMergeError::HashMismatch {
            declared: incoming.hash,
            computed,
        });
    }
    if !hashed_fields_equal(current, &incoming) {
        return Err(AssetMergeError::ContentMismatch { hash: current.hash });
    }
    if incoming.peaks_hash > current.peaks_hash {
        current.peaks_hash = incoming.peaks_hash;
        Ok(true)
    } else {
        Ok(false)
    }
}
