//! Brute-force protection: after a few failures, a key (IP or username) is locked
//! for a delay that doubles with each further failure.

use std::{
    collections::HashMap,
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant},
};

/// The address a limiter counts a client under. An IPv6 client usually holds a whole
/// /64 and can pick any address in it, so its failures are counted against the /64.
pub fn ip_bucket(ip: &str) -> String {
    match ip.parse::<IpAddr>() {
        Ok(IpAddr::V6(v6)) if v6.to_ipv4_mapped().is_none() => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
        Ok(IpAddr::V6(v6)) => v6.to_ipv4_mapped().expect("checked").to_string(),
        _ => ip.to_owned(),
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Policy {
    /// Failures allowed before the first lock.
    pub free_failures: u32,
    pub base_lock: Duration,
    pub max_lock: Duration,
    /// A key with no failure for this long is forgotten.
    pub forget_after: Duration,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            free_failures: 5,
            base_lock: Duration::from_secs(30),
            max_lock: Duration::from_secs(15 * 60),
            forget_after: Duration::from_secs(60 * 60),
        }
    }
}

impl Policy {
    /// For a counter that every source shares (one account, from anywhere): roomier,
    /// since each source is already held to the default policy on its own.
    pub fn shared() -> Self {
        Self {
            free_failures: 20,
            ..Self::default()
        }
    }
}

#[derive(Debug)]
struct Entry {
    failures: u32,
    last_failure: Instant,
    locked_until: Option<Instant>,
}

#[derive(Debug, Default)]
pub struct RateLimiter {
    policy: Policy,
    entries: Mutex<HashMap<String, Entry>>,
}

impl RateLimiter {
    pub fn new(policy: Policy) -> Self {
        Self {
            policy,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// `Err(retry_after)` if any of `keys` is currently locked.
    pub fn check(&self, keys: &[&str], now: Instant) -> Result<(), Duration> {
        let entries = self.entries.lock().unwrap();
        let wait = keys
            .iter()
            .filter_map(|key| entries.get(*key)?.locked_until)
            .filter(|until| *until > now)
            .map(|until| until - now)
            .max();
        match wait {
            Some(wait) => Err(wait),
            None => Ok(()),
        }
    }

    /// Checks `keys` and counts the attempt as a failure in one step, so that requests
    /// sent at the same time can't all pass the check before any of them is counted.
    /// A successful attempt takes its count back with `record_success` or `forgive`.
    pub fn attempt(&self, keys: &[&str], now: Instant) -> Result<(), Duration> {
        let mut entries = self.entries.lock().unwrap();
        let wait = keys
            .iter()
            .filter_map(|key| entries.get(*key)?.locked_until)
            .filter(|until| *until > now)
            .map(|until| until - now)
            .max();
        if let Some(wait) = wait {
            return Err(wait);
        }
        self.count(&mut entries, keys, now);
        Ok(())
    }

    pub fn record_failure(&self, keys: &[&str], now: Instant) {
        let mut entries = self.entries.lock().unwrap();
        self.count(&mut entries, keys, now);
    }

    fn count(&self, entries: &mut HashMap<String, Entry>, keys: &[&str], now: Instant) {
        let policy = self.policy;
        entries.retain(|_, e| now.duration_since(e.last_failure) < policy.forget_after);
        for key in keys {
            let entry = entries.entry((*key).to_owned()).or_insert(Entry {
                failures: 0,
                last_failure: now,
                locked_until: None,
            });
            entry.failures += 1;
            entry.last_failure = now;
            if entry.failures >= policy.free_failures {
                let exponent = (entry.failures - policy.free_failures).min(16);
                let lock = policy
                    .base_lock
                    .saturating_mul(1 << exponent)
                    .min(policy.max_lock);
                entry.locked_until = Some(now + lock);
            }
        }
    }

    /// Takes back one counted attempt without forgetting the earlier failures.
    pub fn forgive(&self, keys: &[&str]) {
        let mut entries = self.entries.lock().unwrap();
        for key in keys {
            let Some(entry) = entries.get_mut(*key) else {
                continue;
            };
            entry.failures = entry.failures.saturating_sub(1);
            if entry.failures == 0 {
                entries.remove(*key);
            } else if entry.failures < self.policy.free_failures {
                entry.locked_until = None;
            }
        }
    }

    pub fn record_success(&self, keys: &[&str]) {
        let mut entries = self.entries.lock().unwrap();
        for key in keys {
            entries.remove(*key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limiter() -> RateLimiter {
        RateLimiter::new(Policy {
            free_failures: 3,
            base_lock: Duration::from_secs(10),
            max_lock: Duration::from_secs(60),
            forget_after: Duration::from_secs(3600),
        })
    }

    #[test]
    fn ipv6_clients_are_counted_by_their_64() {
        assert_eq!(ip_bucket("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
        assert_eq!(ip_bucket("2001:db8:1:2:bbbb::9"), "2001:db8:1:2::/64");
        assert_eq!(ip_bucket("::ffff:192.0.2.7"), "192.0.2.7");
        assert_eq!(ip_bucket("192.0.2.7"), "192.0.2.7");
        assert_eq!(ip_bucket("unknown"), "unknown");
    }

    #[test]
    fn allows_free_failures_then_locks() {
        let rl = limiter();
        let t0 = Instant::now();
        for _ in 0..2 {
            rl.record_failure(&["user:bob"], t0);
            assert!(rl.check(&["user:bob"], t0).is_ok());
        }
        rl.record_failure(&["user:bob"], t0);
        assert_eq!(rl.check(&["user:bob"], t0), Err(Duration::from_secs(10)));
        assert!(
            rl.check(&["user:bob"], t0 + Duration::from_secs(11))
                .is_ok()
        );
    }

    #[test]
    fn lock_doubles_and_is_capped() {
        let rl = limiter();
        let t0 = Instant::now();
        for _ in 0..4 {
            rl.record_failure(&["k"], t0);
        }
        assert_eq!(rl.check(&["k"], t0), Err(Duration::from_secs(20)));
        for _ in 0..10 {
            rl.record_failure(&["k"], t0);
        }
        assert_eq!(rl.check(&["k"], t0), Err(Duration::from_secs(60)));
    }

    #[test]
    fn success_clears_and_keys_are_independent() {
        let rl = limiter();
        let t0 = Instant::now();
        for _ in 0..3 {
            rl.record_failure(&["ip:1", "user:a"], t0);
        }
        assert!(rl.check(&["user:b"], t0).is_ok());
        assert!(rl.check(&["ip:1", "user:b"], t0).is_err());
        rl.record_success(&["ip:1", "user:a"]);
        assert!(rl.check(&["ip:1", "user:a"], t0).is_ok());
    }

    #[test]
    fn attempts_are_counted_before_their_outcome() {
        let limiter = limiter();
        let now = Instant::now();
        // Three requests sent together: all counted, so a fourth is refused whatever
        // the first three turn out to be.
        for _ in 0..3 {
            assert!(limiter.attempt(&["ip"], now).is_ok());
        }
        assert!(limiter.attempt(&["ip"], now).is_err());
    }

    #[test]
    fn a_forgiven_attempt_keeps_earlier_failures() {
        let limiter = limiter();
        let now = Instant::now();
        limiter.attempt(&["ip"], now).unwrap();
        limiter.attempt(&["ip"], now).unwrap();
        // The third one succeeds: it lifts its own lock, not the two failures.
        limiter.attempt(&["ip"], now).unwrap();
        limiter.forgive(&["ip"]);
        assert!(limiter.check(&["ip"], now).is_ok());
        limiter.attempt(&["ip"], now).unwrap();
        assert!(limiter.check(&["ip"], now).is_err());
    }
}
