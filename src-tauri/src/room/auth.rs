use argon2::Argon2;
use rand_core::{OsRng, RngCore};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

pub const MAX_PASSWORD_CHARS: usize = 64;
const MAX_CONCURRENT_AUTH: usize = 2;
const AUTH_SEMAPHORE_WAIT: Duration = Duration::from_millis(1500);
const MAX_BACKOFF_SECS: u64 = 60;
const STALE_ENTRY_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthReject {
    InvalidPassword,
    ServerBusy,
}

#[derive(Clone)]
struct PasswordVerifier {
    salt: [u8; 16],
    expected_hash: [u8; 32],
}

/// In-memory room password authenticator using Argon2id + concurrency semaphore.
/// Passwords, salts, and derived hashes are strictly kept in memory and never serialized or logged.
pub struct RoomAuthenticator {
    verifier: Option<PasswordVerifier>,
    semaphore: Arc<Semaphore>,
}

impl RoomAuthenticator {
    pub fn passwordless() -> Self {
        Self {
            verifier: None,
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AUTH)),
        }
    }

    /// Creates a new `RoomAuthenticator`.
    /// If `password` is `None` or whitespace-only, creates a passwordless authenticator.
    /// Otherwise validates length (1..=64 chars) and derives a 32-byte Argon2id verifier in `spawn_blocking`.
    pub async fn new(password: Option<String>) -> Result<Self, String> {
        let Some(raw) = password else {
            return Ok(Self {
                verifier: None,
                semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AUTH)),
            });
        };

        if raw.trim().is_empty() {
            return Ok(Self {
                verifier: None,
                semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AUTH)),
            });
        }

        if raw.chars().count() > MAX_PASSWORD_CHARS {
            return Err(format!("房间密码长度不能超过 {} 个字符", MAX_PASSWORD_CHARS));
        }

        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);

        let expected_hash = tokio::task::spawn_blocking(move || derive_argon2id_key(raw.as_bytes(), &salt))
            .await
            .map_err(|_| "房间密码哈希任务执行失败".to_string())??;

        Ok(Self {
            verifier: Some(PasswordVerifier { salt, expected_hash }),
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AUTH)),
        })
    }

    pub fn is_password_protected(&self) -> bool {
        self.verifier.is_some()
    }

    /// Verifies a candidate password against the in-memory Argon2id verifier.
    /// Never holds any external lock during hashing or `.await`.
    pub async fn verify_password(&self, candidate: Option<&str>) -> Result<(), AuthReject> {
        let Some(verifier) = self.verifier.as_ref() else {
            return Ok(());
        };

        let Some(pwd) = candidate else {
            return Err(AuthReject::InvalidPassword);
        };
        if pwd.is_empty() || pwd.chars().count() > MAX_PASSWORD_CHARS {
            return Err(AuthReject::InvalidPassword);
        }

        let permit = tokio::time::timeout(
            AUTH_SEMAPHORE_WAIT,
            self.semaphore.clone().acquire_owned(),
        )
        .await
        .map_err(|_| AuthReject::ServerBusy)?
        .map_err(|_| AuthReject::ServerBusy)?;

        let salt = verifier.salt;
        let expected_hash = verifier.expected_hash;
        let pwd_bytes = pwd.as_bytes().to_vec();

        let verified = tokio::task::spawn_blocking(move || {
            let _permit_guard = permit;
            match derive_argon2id_key(&pwd_bytes, &salt) {
                Ok(actual_hash) => constant_time_eq(&actual_hash, &expected_hash),
                Err(_) => false,
            }
        })
        .await
        .unwrap_or(false);

        if verified {
            Ok(())
        } else {
            Err(AuthReject::InvalidPassword)
        }
    }
}

fn derive_argon2id_key(password: &[u8], salt: &[u8; 16]) -> Result<[u8; 32], String> {
    let mut output = [0u8; 32];
    Argon2::default()
        .hash_password_into(password, salt, &mut output)
        .map_err(|_| "Argon2id 密钥派生失败".to_string())?;
    Ok(output)
}

#[inline(never)]
fn constant_time_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff: u8 = 0;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    std::hint::black_box(diff) == 0
}

#[derive(Debug, Clone)]
struct IpFailureEntry {
    failures: u32,
    blocked_until: Option<Instant>,
    last_attempt: Instant,
}

/// Per-source-IP exponential backoff rate limiter.
/// Uses a short synchronous `std::sync::Mutex` that is never held across `.await` or Argon2id.
pub struct IpRateLimiter {
    entries: StdMutex<HashMap<IpAddr, IpFailureEntry>>,
    verifying: StdMutex<HashSet<IpAddr>>,
}

pub struct IpAttempt<'a>(&'a IpRateLimiter, IpAddr);

impl Drop for IpAttempt<'_> {
    fn drop(&mut self) {
        self.0.verifying.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
    }
}

impl Default for IpRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl IpRateLimiter {
    pub fn new() -> Self {
        Self {
            entries: StdMutex::new(HashMap::new()),
            verifying: StdMutex::new(HashSet::new()),
        }
    }

    pub fn begin_attempt(&self, ip: IpAddr) -> Result<IpAttempt<'_>, u64> {
        if !self.verifying.lock().unwrap_or_else(|e| e.into_inner()).insert(ip) {
            return Err(1);
        }
        let attempt = IpAttempt(self, ip);
        self.check(ip)?;
        Ok(attempt)
    }

    /// Checks whether `ip` is currently rate-limited.
    /// Returns `Ok(())` if allowed, or `Err(retry_after_secs)` if blocked.
    pub fn check(&self, ip: IpAddr) -> Result<(), u64> {
        self.check_at(ip, Instant::now())
    }

    fn check_at(&self, ip: IpAddr, now: Instant) -> Result<(), u64> {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_stale(&mut guard, ip, now);

        if let Some(entry) = guard.get(&ip) {
            if let Some(until) = entry.blocked_until {
                if until > now {
                    let remaining = until.saturating_duration_since(now);
                    let secs = remaining.as_secs() + if remaining.subsec_nanos() > 0 { 1 } else { 0 };
                    return Err(secs.max(1));
                }
            }
        }
        Ok(())
    }

    /// Records a failed password attempt for `ip`.
    /// First 2 failures allow immediate retry; 3rd+ failure triggers exponential backoff (2s..=60s).
    pub fn record_failure(&self, ip: IpAddr) -> Option<u64> {
        let now = Instant::now();
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune_stale(&mut guard, ip, now);

        let entry = guard.entry(ip).or_insert(IpFailureEntry {
            failures: 0,
            blocked_until: None,
            last_attempt: now,
        });
        entry.failures = entry.failures.saturating_add(1);
        entry.last_attempt = now;

        if entry.failures >= 3 {
            let exp = (entry.failures - 3).min(5);
            let backoff_secs = (2u64 << exp).min(MAX_BACKOFF_SECS);
            entry.blocked_until = Some(now + Duration::from_secs(backoff_secs));
            Some(backoff_secs)
        } else {
            entry.blocked_until = None;
            None
        }
    }

    /// Clears failure history for `ip` after a successful authentication.
    pub fn record_success(&self, ip: IpAddr) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&ip);
    }

    fn prune_stale(map: &mut HashMap<IpAddr, IpFailureEntry>, ip: IpAddr, now: Instant) {
        if map.get(&ip).is_some_and(|entry| now.saturating_duration_since(entry.last_attempt) >= STALE_ENTRY_TTL) {
            map.remove(&ip);
        }
        if map.len() > 64 {
            map.retain(|_, entry| {
                let not_expired = entry.blocked_until.map(|u| u > now).unwrap_or(false);
                let recent = now.saturating_duration_since(entry.last_attempt) < STALE_ENTRY_TTL;
                not_expired || recent
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn concurrent_attempts_are_isolated_by_source() {
        let limiter = IpRateLimiter::new();
        let first = IpAddr::from([127, 0, 0, 1]);
        let second = IpAddr::from([127, 0, 0, 2]);
        let pending = limiter.begin_attempt(first).unwrap();
        assert!(limiter.begin_attempt(first).is_err());
        assert!(limiter.begin_attempt(second).is_ok());
        drop(pending);
        assert!(limiter.begin_attempt(first).is_ok());
    }

    #[tokio::test]
    async fn passwordless_room_allows_empty_password() {
        let auth = RoomAuthenticator::new(None).await.expect("create auth");
        assert!(!auth.is_password_protected());
        assert_eq!(auth.verify_password(None).await, Ok(()));
        assert_eq!(auth.verify_password(Some("")).await, Ok(()));

        let auth_ws = RoomAuthenticator::new(Some("   ".to_string()))
            .await
            .expect("create whitespace auth");
        assert!(!auth_ws.is_password_protected());
        assert_eq!(auth_ws.verify_password(None).await, Ok(()));
    }

    #[tokio::test]
    async fn encrypted_room_verifies_password_correctly() {
        let auth = RoomAuthenticator::new(Some("Secret#2026".to_string()))
            .await
            .expect("create protected auth");
        assert!(auth.is_password_protected());
        assert_eq!(auth.verify_password(Some("Secret#2026")).await, Ok(()));
        assert_eq!(
            auth.verify_password(Some("wrong-pass")).await,
            Err(AuthReject::InvalidPassword)
        );
        assert_eq!(
            auth.verify_password(Some("")).await,
            Err(AuthReject::InvalidPassword)
        );
        assert_eq!(
            auth.verify_password(None).await,
            Err(AuthReject::InvalidPassword)
        );
    }

    #[test]
    fn ip_rate_limiter_applies_exponential_backoff_and_clears_on_success() {
        let limiter = IpRateLimiter::new();
        let ip = IpAddr::V4(Ipv4Addr::new(26, 10, 0, 2));

        assert_eq!(limiter.check(ip), Ok(()));
        assert_eq!(limiter.record_failure(ip), None); // 1st failure: immediate retry
        assert_eq!(limiter.check(ip), Ok(()));
        assert_eq!(limiter.record_failure(ip), None); // 2nd failure: immediate retry
        assert_eq!(limiter.check(ip), Ok(()));

        assert_eq!(limiter.record_failure(ip), Some(2)); // 3rd: 2s
        assert!(matches!(limiter.check(ip), Err(secs) if secs >= 1 && secs <= 2));

        assert_eq!(limiter.record_failure(ip), Some(4)); // 4th: 4s
        assert_eq!(limiter.record_failure(ip), Some(8)); // 5th: 8s
        assert_eq!(limiter.record_failure(ip), Some(16)); // 6th: 16s
        assert_eq!(limiter.record_failure(ip), Some(32)); // 7th: 32s
        assert_eq!(limiter.record_failure(ip), Some(60)); // 8th: capped 60s

        limiter.record_success(ip);
        assert_eq!(limiter.check(ip), Ok(()));
    }

    #[tokio::test]
    async fn concurrency_semaphore_rejects_when_saturated() {
        let auth = Arc::new(
            RoomAuthenticator::new(Some("my-secret".to_string()))
                .await
                .expect("create auth"),
        );
        // Saturate both semaphore permits
        let p1 = auth.semaphore.clone().acquire_owned().await.unwrap();
        let p2 = auth.semaphore.clone().acquire_owned().await.unwrap();

        let res = auth.verify_password(Some("my-secret")).await;
        assert_eq!(res, Err(AuthReject::ServerBusy));

        drop(p1);
        drop(p2);

        // Once released, verification succeeds again
        assert_eq!(auth.verify_password(Some("my-secret")).await, Ok(()));
    }
}
