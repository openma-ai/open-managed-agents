//! Zero-dependency pure-Rust 5-field Cron parser & next-run planner for OpenMatter Deployments.
//!
//! Supports standard 5-field cron (`minute hour day_of_month month day_of_week`) with `*`, `*/n`,
//! ranges `a-b`, stepped ranges `a-b/n`, comma lists `a,b,c`, and `@hourly`/`@daily`/`@weekly`/
//! `@monthly` aliases, plus UTC, fixed `±HH:MM` / `Etc/GMT±N`, and common IANA timezones.

use openma_core::pomdp::format_iso8601_ms;

#[derive(Debug, Clone)]
pub struct ParsedCron {
    minutes: [bool; 60],
    hours: [bool; 24],
    doms: [bool; 32],
    months: [bool; 13],
    dows: [bool; 7],
    dom_any: bool,
    dow_any: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedCronSchedule {
    pub expression: String,
    pub timezone: String,
    pub next_run_at_ms: i64,
    pub upcoming_runs_at: Vec<String>,
}

fn parse_field(raw: &str, min: usize, max: usize, wrap_seven: bool) -> Result<(Vec<bool>, bool), String> {
    let mut mask = vec![false; max + 1];
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty cron field".to_string());
    }
    let is_any = trimmed == "*";
    for part in trimmed.split(',') {
        let part = part.trim();
        let (range_part, step) = match part.split_once('/') {
            Some((lhs, rhs)) => {
                let s: usize = rhs
                    .trim()
                    .parse()
                    .map_err(|_| format!("invalid cron step `{rhs}`"))?;
                if s == 0 {
                    return Err("cron step must be >= 1".to_string());
                }
                (lhs.trim(), s)
            }
            None => (part, 1usize),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let sa: usize = a
                .trim()
                .parse()
                .map_err(|_| format!("invalid cron range start `{a}`"))?;
            let sb: usize = b
                .trim()
                .parse()
                .map_err(|_| format!("invalid cron range end `{b}`"))?;
            (sa, sb)
        } else {
            let v: usize = range_part
                .parse()
                .map_err(|_| format!("invalid cron value `{range_part}`"))?;
            (v, v)
        };
        let max_allowed = if wrap_seven { max + 1 } else { max };
        if start < min || end > max_allowed || start > end {
            return Err(format!("cron value {start}-{end} out of range {min}..={max_allowed}"));
        }
        let mut cur = start;
        while cur <= end {
            let slot = if wrap_seven && cur == 7 { 0 } else { cur };
            mask[slot] = true;
            cur += step;
        }
    }
    if !mask.iter().any(|&v| v) {
        return Err("cron field matched zero values".to_string());
    }
    Ok((mask, is_any))
}

pub fn parse_cron(expression: &str) -> Result<ParsedCron, String> {
    let trimmed = expression.trim();
    let expanded = match trimmed {
        "@hourly" => "0 * * * *",
        "@daily" | "@midnight" => "0 0 * * *",
        "@weekly" => "0 0 * * 0",
        "@monthly" => "0 0 1 * *",
        other => other,
    };
    let fields: Vec<&str> = expanded.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(format!(
            "cron expression `{expression}` must have 5 fields (minute hour dom month dow)"
        ));
    }
    let (m_v, _) = parse_field(fields[0], 0, 59, false)?;
    let (h_v, _) = parse_field(fields[1], 0, 23, false)?;
    let (dom_v, dom_any) = parse_field(fields[2], 1, 31, false)?;
    let (mon_v, _) = parse_field(fields[3], 1, 12, false)?;
    let (dow_v, dow_any) = parse_field(fields[4], 0, 6, true)?;

    let mut minutes = [false; 60];
    minutes.copy_from_slice(&m_v[..60]);
    let mut hours = [false; 24];
    hours.copy_from_slice(&h_v[..24]);
    let mut doms = [false; 32];
    doms.copy_from_slice(&dom_v[..32]);
    let mut months = [false; 13];
    months.copy_from_slice(&mon_v[..13]);
    let mut dows = [false; 7];
    dows.copy_from_slice(&dow_v[..7]);

    Ok(ParsedCron {
        minutes,
        hours,
        doms,
        months,
        dows,
        dom_any,
        dow_any,
    })
}

/// Resolves standard timezone names or fixed `±HH:MM` offsets into UTC offset minutes.
pub fn parse_timezone_offset_mins(tz: &str) -> Result<i64, String> {
    let t = tz.trim();
    if t.is_empty() {
        return Err("timezone cannot be empty".to_string());
    }
    match t {
        "UTC" | "Etc/UTC" | "Etc/GMT" | "GMT" | "Z" => return Ok(0),
        "Europe/London" => return Ok(0),
        "Europe/Berlin" | "Europe/Paris" | "Europe/Amsterdam" => return Ok(60),
        "Asia/Dubai" => return Ok(240),
        "Asia/Kolkata" => return Ok(330),
        "Asia/Bangkok" => return Ok(420),
        "Asia/Shanghai" | "Asia/Singapore" | "Asia/Hong_Kong" | "Asia/Taipei" => return Ok(480),
        "Asia/Tokyo" | "Asia/Seoul" => return Ok(540),
        "Australia/Sydney" => return Ok(600),
        "America/New_York" | "US/Eastern" => return Ok(-300),
        "America/Chicago" | "US/Central" => return Ok(-360),
        "America/Denver" | "US/Mountain" => return Ok(-420),
        "America/Los_Angeles" | "US/Pacific" => return Ok(-480),
        "America/Sao_Paulo" => return Ok(-180),
        _ => {}
    }
    if let Some(rest) = t.strip_prefix("Etc/GMT") {
        if rest.is_empty() {
            return Ok(0);
        }
        // POSIX Etc/GMT+N means UTC-N
        let n: i64 = rest
            .parse()
            .map_err(|_| format!("unsupported timezone `{tz}`"))?;
        if !(-14..=14).contains(&n) {
            return Err(format!("timezone offset out of range: `{tz}`"));
        }
        return Ok(-n * 60);
    }
    if (t.starts_with('+') || t.starts_with('-')) && t.len() == 6 && &t[3..4] == ":" {
        let sign = if t.starts_with('-') { -1 } else { 1 };
        let hh: i64 = t[1..3]
            .parse()
            .map_err(|_| format!("invalid timezone offset `{tz}`"))?;
        let mm: i64 = t[4..6]
            .parse()
            .map_err(|_| format!("invalid timezone offset `{tz}`"))?;
        if hh > 14 || mm >= 60 {
            return Err(format!("timezone offset out of range: `{tz}`"));
        }
        return Ok(sign * (hh * 60 + mm));
    }
    Err(format!(
        "unsupported timezone `{tz}` (use UTC, ±HH:MM, Etc/GMT±N, or standard IANA zone)"
    ))
}

/// Converts Unix epoch seconds into `(year, month 1..=12, day 1..=31, hour 0..=23, minute 0..=59, dow 0=Sun..=6=Sat)`.
fn civil_from_epoch_secs(epoch_secs: i64) -> (i64, usize, usize, usize, usize, usize) {
    let days = epoch_secs.div_euclid(86_400);
    let secs_of_day = epoch_secs.rem_euclid(86_400) as usize;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    // 1970-01-01 was Thursday (4)
    let dow = (days + 4).rem_euclid(7) as usize;

    // Howard Hinnant civil-from-days algorithm (proleptic Gregorian)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as usize;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as usize;
    if m <= 2 {
        y += 1;
    }
    (y, m, d, hour, minute, dow)
}

impl ParsedCron {
    fn matches_local_secs(&self, local_epoch_secs: i64) -> bool {
        let (_y, mon, dom, hour, minute, dow) = civil_from_epoch_secs(local_epoch_secs);
        if !self.months[mon] || !self.hours[hour] || !self.minutes[minute] {
            return false;
        }
        let dom_ok = self.doms[dom];
        let dow_ok = self.dows[dow];
        if self.dom_any && self.dow_any {
            true
        } else if self.dom_any {
            dow_ok
        } else if self.dow_any {
            dom_ok
        } else {
            // Standard Vixie cron OR semantics when both dom and dow are restricted
            dom_ok || dow_ok
        }
    }
}

/// Computes up to `count` upcoming UTC run timestamps strictly after `after_ms`.
pub fn plan_cron_schedule(
    expression: &str,
    timezone: &str,
    after_ms: i64,
    count: usize,
) -> Result<PlannedCronSchedule, String> {
    let parsed = parse_cron(expression)?;
    let offset_secs = parse_timezone_offset_mins(timezone)? * 60;
    let mut cursor_utc_secs = (after_ms.div_euclid(1000) / 60 + 1) * 60;
    let max_scan_minutes = 60 * 24 * 366 * 4; // up to 4 years (covers leap day Feb 29)

    let mut run_ms_list = Vec::with_capacity(count);
    for _ in 0..max_scan_minutes {
        let local_secs = cursor_utc_secs + offset_secs;
        if parsed.matches_local_secs(local_secs) {
            run_ms_list.push(cursor_utc_secs * 1000);
            if run_ms_list.len() >= count {
                break;
            }
        }
        cursor_utc_secs += 60;
    }

    if run_ms_list.is_empty() {
        return Err(format!(
            "cron expression `{expression}` produced no upcoming runs"
        ));
    }

    let next_run_at_ms = run_ms_list[0];
    let upcoming_runs_at = run_ms_list.into_iter().map(format_iso8601_ms).collect();
    Ok(PlannedCronSchedule {
        expression: expression.trim().to_string(),
        timezone: timezone.trim().to_string(),
        next_run_at_ms,
        upcoming_runs_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_planner_computes_deterministic_upcoming_utc_runs() {
        // 2026-01-01T00:00:00Z = 1767225600000 ms
        let base_ms = 1_767_225_600_000i64;
        let plan = plan_cron_schedule("*/15 * * * *", "UTC", base_ms, 5).expect("valid cron");
        assert_eq!(plan.upcoming_runs_at.len(), 5);
        assert_eq!(plan.upcoming_runs_at[0], "2026-01-01T00:15:00.000Z");
        assert_eq!(plan.upcoming_runs_at[4], "2026-01-01T01:15:00.000Z");
        assert_eq!(plan.next_run_at_ms, base_ms + 15 * 60 * 1000);
    }

    #[test]
    fn cron_planner_respects_timezone_and_rejects_invalid_inputs() {
        // 2026-01-01T00:00:00Z -> in Asia/Shanghai (+08:00) it is 08:00; next 09:00 local is 01:00Z
        let base_ms = 1_767_225_600_000i64;
        let plan = plan_cron_schedule("0 9 * * *", "Asia/Shanghai", base_ms, 2).expect("shanghai");
        assert_eq!(plan.upcoming_runs_at[0], "2026-01-01T01:00:00.000Z");
        assert_eq!(plan.upcoming_runs_at[1], "2026-01-02T01:00:00.000Z");

        assert!(plan_cron_schedule("invalid cron", "UTC", base_ms, 5).is_err());
        assert!(plan_cron_schedule("0 9 * * *", "Mars/Olympus", base_ms, 5).is_err());
    }
}
