//! Pure Sans-I/O Uncertain Non-Stationary POMDP (uPOMDP) Capability Channel Belief & Shield.
//!
//! Models partially-observable, mutable, non-robust external capability channels using
//! decision-theory & control-theory abstractions:
//! - Hidden non-stationary world state per endpoint: `(availability, live_prior_digest, effect_status)`
//! - Factored belief state `CapabilityChannelBelief` separating:
//!   - **Frozen Prior Action Space** (`frozen_prior_digest`, stable within `window_generation`
//!     so prefix KV-cache re-encoding cost `C_cache_bust` stays zero), and
//!   - **Dynamic Posterior Tail Signals** (`PriorDriftState::Drifted`, cooldown degradation,
//!     auth invalidation, and `AmbiguousEffect` uncertainty).
//! - Shield admission operator `evaluate_channel_action`:
//!   - Permits concurrent / retryable `Epistemic` probes (`Value of Information`, zero mutation);
//!   - Denies all non-epistemic actions when `AuthInvalid` or `AmbiguousEffect` is active;
//!   - Permits `Epistemic` disambiguation actions to collapse uncertain effect states.
//!
//! 100% pure Rust (`#![forbid(unsafe_code)]`, deterministic, zero I/O, `wasm32`-clean).

use serde::{Deserialize, Serialize};

use super::ActionEffectClass;

/// Posterior reachability & safety belief over an external capability channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ChannelReachability {
    /// Never probed in current horizon; requires epistemic probe before relying on capabilities.
    Unknown,
    /// Last probe succeeded and channel is believed operational.
    Ready,
    /// Transient transport fault observed; skip redundant probes until `cooldown_until_ms`.
    CooldownDegraded { cooldown_until_ms: u64 },
    /// Deterministic credential rejection (`401/403`); zero cooldown, requires credential renewal.
    AuthInvalid,
    /// Uncertain world transition (`Observation::Ambiguous`): mutation may or may not have
    /// taken effect on remote state; blind mutation retries are strictly forbidden until
    /// an epistemic disambiguation observation resolves the uncertainty.
    AmbiguousEffect { action_id: String },
}

/// Separation between the frozen policy action-space prior (cached prefix) and live observed digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "drift", rename_all = "snake_case")]
pub enum PriorDriftState {
    /// No prior frozen yet in this window.
    Unfrozen,
    /// Frozen prior matches the latest observed capability digest.
    Aligned { digest: String },
    /// Remote capability surface mutated mid-window: keep `frozen_digest` intact for prefix
    /// cache preservation and surface delta via tail posterior observation until Compaction.
    Drifted {
        frozen_digest: String,
        live_digest: String,
        added_count: u64,
        removed_count: u64,
        modified_count: u64,
    },
}

/// Factored uPOMDP belief state `b_t^(e)` for one external capability channel `e`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityChannelBelief {
    pub channel_id: String,
    pub window_generation: u64,
    pub reachability: ChannelReachability,
    pub prior_drift: PriorDriftState,
    pub frozen_prior_digest: Option<String>,
    pub live_observed_digest: Option<String>,
    pub reprobe_pending: bool,
    pub consecutive_transient_faults: u64,
    pub drift_events_in_window: u64,
}

impl CapabilityChannelBelief {
    pub fn initial(channel_id: impl Into<String>) -> Self {
        Self {
            channel_id: channel_id.into(),
            window_generation: 1,
            reachability: ChannelReachability::Unknown,
            prior_drift: PriorDriftState::Unfrozen,
            frozen_prior_digest: None,
            live_observed_digest: None,
            reprobe_pending: false,
            consecutive_transient_faults: 0,
            drift_events_in_window: 0,
        }
    }

    /// Returns the effective capability prior digest presented to the policy (`frozen` preferred).
    pub fn effective_prior_digest(&self) -> Option<&str> {
        self.frozen_prior_digest
            .as_deref()
            .or(self.live_observed_digest.as_deref())
    }

    /// True iff a frozen prior exists and live remote capability surface drifted from it.
    pub const fn is_drifted(&self) -> bool {
        matches!(self.prior_drift, PriorDriftState::Drifted { .. })
    }
}

/// Exogenous / action-induced observation `o_t` fed into the belief update operator `tau(b_t, o_t)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChannelObservation {
    /// Readonly epistemic probe (`capabilities/list`) succeeded with canonical digest + diff counts.
    ProbeSucceeded {
        digest: String,
        added_count: u64,
        removed_count: u64,
        modified_count: u64,
    },
    /// Probe hit transient network/5xx/timeout fault after bounded split-budget retries.
    ProbeTransientFault { now_ms: u64, cooldown_ms: u64 },
    /// Probe or action hit deterministic `401/403` authentication failure (zero cooldown).
    AuthRejected,
    /// Action executed and returned a deterministic non-error observation.
    ActionSucceeded,
    /// Action returned a deterministic application-level rejection (`isError`, `429`, `-32602`, `-32601`).
    ActionRejected { schema_drift_suspected: bool },
    /// Action outcome became uncertain (`TCP RST`, timeout, `502/504`, subprocess crash after send).
    ActionAmbiguous { action_id: String },
    /// Epistemic check or operator reconciliation disambiguated the uncertain remote effect.
    EffectDisambiguated,
    /// Credentials rotated / binding reconfigured: invalidates frozen prior and clears auth lock.
    CredentialsRotated,
    /// Compaction advanced horizon `base_seq`: increments `window_generation` and unfreezes prior.
    HorizonCompacted,
}

/// Posterior tail signal emitted into the horizon tail WITHOUT mutating frozen prefix declarations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "signal", rename_all = "snake_case")]
pub enum ChannelTailSignal {
    None,
    DegradedKeepFrozenPrior {
        cooldown_until_ms: u64,
    },
    AuthFailedRequiresRenewal,
    PriorDriftedKeepFrozenPrefix {
        added_count: u64,
        removed_count: u64,
        modified_count: u64,
    },
    AmbiguousEffectFenceActive {
        action_id: String,
    },
    PriorWindowReset {
        window_generation: u64,
    },
}

/// Shield admission verdict for a proposed action on an external capability channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "verdict", rename_all = "snake_case")]
pub enum ChannelShieldDecision {
    /// Admit directly using cached capability belief.
    Allow,
    /// Admit, and schedule an asynchronous background epistemic reprobe (preserving frozen prior).
    AllowWithBackgroundReprobe,
    /// Do not redial probe while inside transient cooldown; retain frozen prior + tail notice.
    SkipProbeKeepFrozenPrior,
    /// Requires a live epistemic probe before invoking capabilities.
    RequiresProbe,
    /// Fail closed: credentials invalid; forbid mutations until `CredentialsRotated`.
    DenyAuthInvalid,
    /// Fail closed (`INV-S4`): unresolved `AmbiguousEffect`; forbid mutating retries until
    /// an `Epistemic` action or operator reconciliation disambiguates remote state.
    DenyAmbiguousRequiresDisambiguation { action_id: String },
}

/// Pure deterministic uPOMDP belief update operator `tau(b_t, o_t) -> (b_{t+1}, tail_signal)`.
pub fn update_channel_belief(
    mut belief: CapabilityChannelBelief,
    obs: ChannelObservation,
) -> (CapabilityChannelBelief, ChannelTailSignal) {
    match obs {
        ChannelObservation::ProbeSucceeded {
            digest,
            added_count,
            removed_count,
            modified_count,
        } => {
            belief.live_observed_digest = Some(digest.clone());
            belief.reprobe_pending = false;
            belief.consecutive_transient_faults = 0;

            // Preserve `AmbiguousEffect` lock if an unresolved mutation is still pending!
            if !matches!(belief.reachability, ChannelReachability::AmbiguousEffect { .. }) {
                belief.reachability = ChannelReachability::Ready;
            }

            let signal = match &belief.frozen_prior_digest {
                None => {
                    belief.frozen_prior_digest = Some(digest.clone());
                    belief.prior_drift = PriorDriftState::Aligned { digest };
                    ChannelTailSignal::None
                }
                Some(frozen) if frozen == &digest => {
                    belief.prior_drift = PriorDriftState::Aligned {
                        digest: frozen.clone(),
                    };
                    ChannelTailSignal::None
                }
                Some(frozen) => {
                    belief.drift_events_in_window = belief.drift_events_in_window.saturating_add(1);
                    belief.prior_drift = PriorDriftState::Drifted {
                        frozen_digest: frozen.clone(),
                        live_digest: digest,
                        added_count,
                        removed_count,
                        modified_count,
                    };
                    ChannelTailSignal::PriorDriftedKeepFrozenPrefix {
                        added_count,
                        removed_count,
                        modified_count,
                    }
                }
            };
            (belief, signal)
        }
        ChannelObservation::ProbeTransientFault {
            now_ms,
            cooldown_ms,
        } => {
            let until = now_ms.saturating_add(cooldown_ms);
            belief.consecutive_transient_faults =
                belief.consecutive_transient_faults.saturating_add(1);
            belief.reprobe_pending = true;
            if !matches!(belief.reachability, ChannelReachability::AmbiguousEffect { .. }) {
                belief.reachability = ChannelReachability::CooldownDegraded {
                    cooldown_until_ms: until,
                };
            }
            (
                belief,
                ChannelTailSignal::DegradedKeepFrozenPrior {
                    cooldown_until_ms: until,
                },
            )
        }
        ChannelObservation::AuthRejected => {
            belief.reprobe_pending = true;
            belief.consecutive_transient_faults = 0;
            if !matches!(belief.reachability, ChannelReachability::AmbiguousEffect { .. }) {
                belief.reachability = ChannelReachability::AuthInvalid;
            }
            (belief, ChannelTailSignal::AuthFailedRequiresRenewal)
        }
        ChannelObservation::ActionSucceeded => {
            belief.consecutive_transient_faults = 0;
            if matches!(
                belief.reachability,
                ChannelReachability::CooldownDegraded { .. }
            ) {
                belief.reachability = ChannelReachability::Ready;
            }
            (belief, ChannelTailSignal::None)
        }
        ChannelObservation::ActionRejected {
            schema_drift_suspected,
        } => {
            if schema_drift_suspected {
                belief.reprobe_pending = true;
            }
            (belief, ChannelTailSignal::None)
        }
        ChannelObservation::ActionAmbiguous { action_id } => {
            belief.reprobe_pending = true;
            belief.reachability = ChannelReachability::AmbiguousEffect {
                action_id: action_id.clone(),
            };
            (
                belief,
                ChannelTailSignal::AmbiguousEffectFenceActive { action_id },
            )
        }
        ChannelObservation::EffectDisambiguated => {
            if matches!(belief.reachability, ChannelReachability::AmbiguousEffect { .. }) {
                belief.reachability = if belief.frozen_prior_digest.is_some() {
                    ChannelReachability::Ready
                } else {
                    ChannelReachability::Unknown
                };
            }
            (belief, ChannelTailSignal::None)
        }
        ChannelObservation::CredentialsRotated => {
            belief.frozen_prior_digest = None;
            belief.live_observed_digest = None;
            belief.prior_drift = PriorDriftState::Unfrozen;
            belief.reprobe_pending = true;
            belief.consecutive_transient_faults = 0;
            if !matches!(belief.reachability, ChannelReachability::AmbiguousEffect { .. }) {
                belief.reachability = ChannelReachability::Unknown;
            }
            let window_gen = belief.window_generation;
            (
                belief,
                ChannelTailSignal::PriorWindowReset {
                    window_generation: window_gen,
                },
            )
        }
        ChannelObservation::HorizonCompacted => {
            belief.window_generation = belief.window_generation.saturating_add(1);
            belief.frozen_prior_digest = None;
            belief.prior_drift = PriorDriftState::Unfrozen;
            belief.reprobe_pending = true;
            belief.drift_events_in_window = 0;
            if matches!(
                belief.reachability,
                ChannelReachability::CooldownDegraded { .. }
            ) {
                belief.reachability = ChannelReachability::Unknown;
            }
            let window_gen = belief.window_generation;
            (
                belief,
                ChannelTailSignal::PriorWindowReset {
                    window_generation: window_gen,
                },
            )
        }
    }
}

/// Shield admission policy over `CapabilityChannelBelief` for a proposed action class.
pub fn evaluate_channel_action(
    belief: &CapabilityChannelBelief,
    effect_class: ActionEffectClass,
    now_ms: u64,
) -> ChannelShieldDecision {
    match &belief.reachability {
        ChannelReachability::AmbiguousEffect { action_id } => {
            // uPOMDP safety invariant: ONLY pure Epistemic disambiguation probes are allowed
            // while a prior mutation has unknown remote outcome!
            if effect_class == ActionEffectClass::Epistemic {
                ChannelShieldDecision::Allow
            } else {
                ChannelShieldDecision::DenyAmbiguousRequiresDisambiguation {
                    action_id: action_id.clone(),
                }
            }
        }
        ChannelReachability::AuthInvalid => ChannelShieldDecision::DenyAuthInvalid,
        ChannelReachability::Unknown => ChannelShieldDecision::RequiresProbe,
        ChannelReachability::CooldownDegraded { cooldown_until_ms } => {
            if now_ms < *cooldown_until_ms {
                ChannelShieldDecision::SkipProbeKeepFrozenPrior
            } else {
                ChannelShieldDecision::RequiresProbe
            }
        }
        ChannelReachability::Ready => {
            if belief.reprobe_pending {
                ChannelShieldDecision::AllowWithBackgroundReprobe
            } else {
                ChannelShieldDecision::Allow
            }
        }
    }
}

/// Decision-theoretic Value-of-Information (VoI) criterion deciding whether cumulative mid-window
/// prior drift warrants paying `cache_bust_cost` to trigger Compaction renewal now vs keeping
/// the frozen prefix and paying `tail_notice_cost` per remaining expected turn.
pub const fn should_renew_prior_window(
    belief: &CapabilityChannelBelief,
    expected_remaining_turns: u64,
    cache_bust_cost: u64,
    per_turn_drift_penalty: u64,
) -> bool {
    if !belief.is_drifted() {
        return false;
    }
    let projected_drift_cost = expected_remaining_turns
        .saturating_mul(per_turn_drift_penalty)
        .saturating_mul(if belief.drift_events_in_window == 0 {
            1
        } else {
            belief.drift_events_in_window
        });
    projected_drift_cost > cache_bust_cost
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_belief_preserves_frozen_prior_on_drift_and_forbids_blind_retry_on_ambiguous() {
        let b0 = CapabilityChannelBelief::initial("chan_docs");
        assert_eq!(
            evaluate_channel_action(&b0, ActionEffectClass::ExternalMutating, 1000),
            ChannelShieldDecision::RequiresProbe
        );

        // 1. Initial probe freezes prior digest `sha_v1`
        let (b1, sig1) = update_channel_belief(
            b0,
            ChannelObservation::ProbeSucceeded {
                digest: "sha_v1".into(),
                added_count: 0,
                removed_count: 0,
                modified_count: 0,
            },
        );
        assert_eq!(sig1, ChannelTailSignal::None);
        assert_eq!(b1.effective_prior_digest(), Some("sha_v1"));
        assert_eq!(
            evaluate_channel_action(&b1, ActionEffectClass::ExternalMutating, 1100),
            ChannelShieldDecision::Allow
        );

        // 2. Remote server silently mutates schema to `sha_v2` -> frozen prior stays `sha_v1`, emits drift tail signal!
        let (b2, sig2) = update_channel_belief(
            b1,
            ChannelObservation::ProbeSucceeded {
                digest: "sha_v2".into(),
                added_count: 1,
                removed_count: 1,
                modified_count: 0,
            },
        );
        assert_eq!(
            sig2,
            ChannelTailSignal::PriorDriftedKeepFrozenPrefix {
                added_count: 1,
                removed_count: 1,
                modified_count: 0,
            }
        );
        assert_eq!(b2.frozen_prior_digest.as_deref(), Some("sha_v1"));
        assert_eq!(b2.live_observed_digest.as_deref(), Some("sha_v2"));
        assert!(b2.is_drifted());
        assert!(!should_renew_prior_window(&b2, 2, 10_000, 100));
        assert!(should_renew_prior_window(&b2, 200, 10_000, 100));

        // 3. Ambiguous mutation locks out further mutations while still allowing Epistemic disambiguation!
        let (b3, sig3) = update_channel_belief(
            b2,
            ChannelObservation::ActionAmbiguous {
                action_id: "act_mut_1".into(),
            },
        );
        assert_eq!(
            sig3,
            ChannelTailSignal::AmbiguousEffectFenceActive {
                action_id: "act_mut_1".into(),
            }
        );
        assert_eq!(
            evaluate_channel_action(&b3, ActionEffectClass::ExternalMutating, 2000),
            ChannelShieldDecision::DenyAmbiguousRequiresDisambiguation {
                action_id: "act_mut_1".into(),
            }
        );
        assert_eq!(
            evaluate_channel_action(&b3, ActionEffectClass::Epistemic, 2000),
            ChannelShieldDecision::Allow
        );

        // Even if a transient probe or credential rotation arrives, AmbiguousEffect lock MUST NOT clear
        // until explicit `EffectDisambiguated`!
        let (b3b, _) = update_channel_belief(b3, ChannelObservation::CredentialsRotated);
        assert!(matches!(
            evaluate_channel_action(&b3b, ActionEffectClass::ExternalMutating, 2100),
            ChannelShieldDecision::DenyAmbiguousRequiresDisambiguation { .. }
        ));

        // 4. Disambiguation + Compaction unlocks and resets prior window cleanly
        let (b4, _) = update_channel_belief(b3b, ChannelObservation::EffectDisambiguated);
        let (b5, sig5) = update_channel_belief(b4, ChannelObservation::HorizonCompacted);
        assert_eq!(
            sig5,
            ChannelTailSignal::PriorWindowReset {
                window_generation: 2,
            }
        );
        assert_eq!(b5.frozen_prior_digest, None);
        assert!(!b5.is_drifted());
    }

    #[test]
    fn upomdp_200_step_non_stationary_chaos_trajectory_preserves_all_safety_invariants() {
        struct SplitMix64(u64);
        impl SplitMix64 {
            fn next(&mut self) -> u64 {
                self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
                let mut z = self.0;
                z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
                z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
                z ^ (z >> 31)
            }
        }

        let mut rng = SplitMix64(0x504F_4D44_505F_4348);
        let mut belief = CapabilityChannelBelief::initial("chan_chaos");
        let mut now_ms = 1_000u64;
        let digests = ["sha_v1", "sha_v2", "sha_v3"];

        let mut saw_drift = false;
        let mut saw_ambiguous_block = false;
        let mut saw_auth_block = false;
        let mut saw_cooldown_skip = false;
        let mut saw_compaction = false;

        for step in 0..200u64 {
            now_ms += 500 + (rng.next() % 10_000);
            let prev_frozen = belief.frozen_prior_digest.clone();
            let prev_gen = belief.window_generation;

            let obs = match rng.next() % 10 {
                0 | 1 => ChannelObservation::ProbeSucceeded {
                    digest: digests[(rng.next() as usize) % digests.len()].to_string(),
                    added_count: rng.next() % 3,
                    removed_count: rng.next() % 2,
                    modified_count: rng.next() % 2,
                },
                2 => ChannelObservation::ProbeTransientFault {
                    now_ms,
                    cooldown_ms: 30_000,
                },
                3 => ChannelObservation::AuthRejected,
                4 => ChannelObservation::ActionSucceeded,
                5 => ChannelObservation::ActionRejected {
                    schema_drift_suspected: rng.next().is_multiple_of(2),
                },
                6 => ChannelObservation::ActionAmbiguous {
                    action_id: format!("act_{step}"),
                },
                7 => ChannelObservation::EffectDisambiguated,
                8 => ChannelObservation::CredentialsRotated,
                _ => ChannelObservation::HorizonCompacted,
            };

            let is_reset = matches!(
                obs,
                ChannelObservation::CredentialsRotated | ChannelObservation::HorizonCompacted
            );
            let (next_b, _sig) = update_channel_belief(belief, obs);

            // Invariant 1: `window_generation` is strictly monotonic
            assert!(next_b.window_generation >= prev_gen);

            // Invariant 2: Within a window without credential rotation/compaction, frozen prior NEVER mutates!
            if !is_reset && prev_frozen.is_some() {
                assert_eq!(
                    next_b.frozen_prior_digest, prev_frozen,
                    "frozen prior MUST NEVER mutate mid-window without CredentialsRotated or HorizonCompacted"
                );
            }

            // Invariant 3: AmbiguousEffect ALWAYS blocks ExternalMutating and Pragmatic, while allowing Epistemic
            if matches!(
                next_b.reachability,
                ChannelReachability::AmbiguousEffect { .. }
            ) {
                saw_ambiguous_block = true;
                assert!(matches!(
                    evaluate_channel_action(&next_b, ActionEffectClass::ExternalMutating, now_ms),
                    ChannelShieldDecision::DenyAmbiguousRequiresDisambiguation { .. }
                ));
                assert!(matches!(
                    evaluate_channel_action(&next_b, ActionEffectClass::Pragmatic, now_ms),
                    ChannelShieldDecision::DenyAmbiguousRequiresDisambiguation { .. }
                ));
                assert_eq!(
                    evaluate_channel_action(&next_b, ActionEffectClass::Epistemic, now_ms),
                    ChannelShieldDecision::Allow
                );
            }

            // Invariant 4: AuthInvalid ALWAYS denies actions
            if matches!(next_b.reachability, ChannelReachability::AuthInvalid) {
                saw_auth_block = true;
                assert_eq!(
                    evaluate_channel_action(&next_b, ActionEffectClass::ExternalMutating, now_ms),
                    ChannelShieldDecision::DenyAuthInvalid
                );
            }

            if matches!(
                next_b.reachability,
                ChannelReachability::CooldownDegraded { cooldown_until_ms } if now_ms < cooldown_until_ms
            ) {
                saw_cooldown_skip = true;
                assert_eq!(
                    evaluate_channel_action(&next_b, ActionEffectClass::Epistemic, now_ms),
                    ChannelShieldDecision::SkipProbeKeepFrozenPrior
                );
            }

            if next_b.is_drifted() {
                saw_drift = true;
            }
            if next_b.window_generation > prev_gen {
                saw_compaction = true;
            }

            belief = next_b;
        }

        // Anti-vacuity: every non-stationary failure regime MUST be exercised across the 200 steps!
        assert!(saw_drift && saw_ambiguous_block && saw_auth_block && saw_cooldown_skip && saw_compaction);
    }
}
