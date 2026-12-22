use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn write_canonical(val: &Value, out: &mut String) {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => out.push_str(&serde_json::to_string(s).unwrap()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap());
                out.push(':');
                write_canonical(&map[*k], out);
            }
            out.push('}');
        }
    }
}

pub fn canonicalize_json(val: &Value) -> String {
    let mut out = String::new();
    write_canonical(val, &mut out);
    out
}

pub fn config_digest(domain: &str, val: &Value) -> String {
    let canon = canonicalize_json(val);
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    hasher.update(b"\n");
    hasher.update(canon.as_bytes());
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SecretFinding {
    pub path: String,
    pub pattern: String,
}

const SECRET_PREFIXES: &[(&str, &str)] = &[
    ("sk_live_", "stripe_live_key"),
    ("sk_test_", "stripe_test_key"),
    ("re_", "resend_api_key"),
    ("AKIA", "aws_access_key_id"),
    ("ghp_", "github_pat"),
    ("gho_", "github_oauth_token"),
    ("xoxb-", "slack_bot_token"),
    ("xoxp-", "slack_user_token"),
    ("pat-na1-", "hubspot_pat"),
    ("al_live_", "action_ledger_key"),
    ("mcp_", "connect_bot_key"),
    ("-----BEGIN PRIVATE KEY-----", "pem_private_key"),
    ("-----BEGIN RSA PRIVATE KEY-----", "pem_rsa_key"),
];

fn looks_like_secret_string(s: &str) -> Option<&'static str> {
    if s.starts_with("connect:") || s.starts_with("env:") || s.starts_with("vault:") {
        return None;
    }
    for (prefix, label) in SECRET_PREFIXES {
        if s.contains(prefix) && s.len() >= prefix.len() + 8 {
            return Some(label);
        }
    }
    None
}

fn scan_value(val: &Value, path: &str, out: &mut Vec<SecretFinding>) {
    match val {
        Value::String(s) => {
            if let Some(pat) = looks_like_secret_string(s) {
                out.push(SecretFinding {
                    path: path.to_string(),
                    pattern: pat.to_string(),
                });
            }
        }
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                scan_value(item, &format!("{path}[{i}]"), out);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                if k == "$secretRef" {
                    continue;
                }
                scan_value(v, &format!("{path}.{k}"), out);
            }
        }
        _ => {}
    }
}

pub fn scan_raw_secrets(val: &Value) -> Vec<SecretFinding> {
    let mut out = Vec::new();
    scan_value(val, "$", &mut out);
    out
}
