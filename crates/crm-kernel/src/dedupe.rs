use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const FREE_EMAIL_DOMAINS: &[&str] = &[
    "gmail.com",
    "googlemail.com",
    "yahoo.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "icloud.com",
    "me.com",
    "proton.me",
    "protonmail.com",
    "aol.com",
];

pub fn normalize_domain(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_ascii_lowercase();
    for prefix in ["https://", "http://"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.to_string();
        }
    }
    if let Some(host) = s.split(['/', '?', '#']).next() {
        s = host.to_string();
    }
    if let Some(no_port) = s.split(':').next() {
        s = no_port.to_string();
    }
    if let Some(no_www) = s.strip_prefix("www.") {
        s = no_www.to_string();
    }
    let s = s.trim_matches('.');
    if s.len() < 3 || !s.contains('.') {
        return None;
    }
    Some(s.to_string())
}

pub fn is_free_email_domain(domain: &str) -> bool {
    FREE_EMAIL_DOMAINS.contains(&domain)
}

pub fn normalize_email(raw: &str) -> Option<(String, Option<String>)> {
    let cleaned = raw.trim().to_ascii_lowercase();
    let (local, domain) = cleaned.split_once('@')?;
    if local.is_empty() || !domain.contains('.') {
        return None;
    }
    let base_local = local.split('+').next().unwrap_or(local);
    let canonical_local = if domain == "gmail.com" || domain == "googlemail.com" {
        base_local.replace('.', "")
    } else {
        base_local.to_string()
    };
    let canon_domain = if domain == "googlemail.com" {
        "gmail.com"
    } else {
        domain
    };
    let company_domain = if is_free_email_domain(canon_domain) {
        None
    } else {
        Some(canon_domain.to_string())
    };
    Some((format!("{canonical_local}@{canon_domain}"), company_domain))
}

fn trigrams(s: &str) -> HashSet<String> {
    let norm = format!("  {} ", s.trim().to_ascii_lowercase());
    let chars: Vec<char> = norm.chars().collect();
    let mut out = HashSet::new();
    if chars.len() < 3 {
        return out;
    }
    for win in chars.windows(3) {
        out.insert(win.iter().collect());
    }
    out
}

pub fn trigram_jaccard_bps(a: &str, b: &str) -> u16 {
    let sa = trigrams(a);
    let sb = trigrams(b);
    if sa.is_empty() && sb.is_empty() {
        return 10000;
    }
    let inter = sa.intersection(&sb).count();
    let union = sa.union(&sb).count();
    if union == 0 {
        return 0;
    }
    ((inter as f64 / union as f64) * 10000.0).round() as u16
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DedupePairInput {
    pub a_name: String,
    pub b_name: String,
    pub a_domain: Option<String>,
    pub b_domain: Option<String>,
    pub a_email: Option<String>,
    pub b_email: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct DedupeScoreOutput {
    pub score_bps: u16,
    pub match_band: String,
    pub reason: String,
}

pub fn score_dedupe(input: &DedupePairInput) -> DedupeScoreOutput {
    if let (Some(ae), Some(be)) = (&input.a_email, &input.b_email)
        && let (Some((na, _)), Some((nb, _))) = (normalize_email(ae), normalize_email(be))
        && na == nb
    {
        return DedupeScoreOutput {
            score_bps: 10000,
            match_band: "exact".to_string(),
            reason: "canonical_email_match".to_string(),
        };
    }
    if let (Some(ad), Some(bd)) = (&input.a_domain, &input.b_domain)
        && let (Some(na), Some(nb)) = (normalize_domain(ad), normalize_domain(bd))
        && na == nb
        && !is_free_email_domain(&na)
    {
        return DedupeScoreOutput {
            score_bps: 9800,
            match_band: "exact".to_string(),
            reason: "corporate_domain_match".to_string(),
        };
    }
    let sim = trigram_jaccard_bps(&input.a_name, &input.b_name);
    let band = if sim >= 8500 {
        "high"
    } else if sim >= 6000 {
        "possible"
    } else {
        "none"
    };
    DedupeScoreOutput {
        score_bps: sim,
        match_band: band.to_string(),
        reason: "name_trigram_similarity".to_string(),
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct InteractionEvent {
    pub kind: String,
    pub days_ago: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct RelationshipScoreOutput {
    pub score: u8,
    pub band: String,
}

pub fn score_relationship(events: &[InteractionEvent]) -> RelationshipScoreOutput {
    let mut raw = 0.0_f64;
    for ev in events {
        let base = match ev.kind.as_str() {
            "meeting_1on1" => 24.0,
            "email_reply" => 16.0,
            "meeting_group" => 10.0,
            "email_outbound" => 3.0,
            _ => 2.0,
        };
        let decay = 0.5_f64.powf(ev.days_ago as f64 / 45.0);
        raw += base * decay;
    }
    let score = (100.0 * (1.0 - (-raw / 45.0).exp()))
        .round()
        .clamp(0.0, 100.0) as u8;
    let band = if score >= 70 {
        "strong"
    } else if score >= 40 {
        "warm"
    } else if score >= 15 {
        "fading"
    } else {
        "cold"
    };
    RelationshipScoreOutput {
        score,
        band: band.to_string(),
    }
}
