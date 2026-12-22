pub mod canonical;
pub mod dedupe;
pub mod formula;
pub mod query;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
use std::slice;

#[derive(Serialize)]
#[serde(untagged)]
enum Envelope<T: Serialize> {
    Ok { ok: bool, value: T },
    Err { ok: bool, error: ErrorBody },
}

#[derive(Serialize)]
struct ErrorBody {
    code: String,
    message: String,
}

fn ok_json<T: Serialize>(value: T) -> String {
    serde_json::to_string(&Envelope::Ok { ok: true, value }).unwrap()
}

fn err_json(code: &str, message: impl Into<String>) -> String {
    serde_json::to_string(&Envelope::<Value>::Err {
        ok: false,
        error: ErrorBody {
            code: code.to_string(),
            message: message.into(),
        },
    })
    .unwrap()
}

// ============================================================================
// RAW LINEAR MEMORY WASM ABI (matching archway-flows/crates/flows-kernel)
// ============================================================================

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::dangling_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    unsafe { std_alloc(layout) }
}

/// # Safety
/// `ptr` must have been allocated by `alloc(len)` and not yet freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        unsafe { std_dealloc(ptr, layout) }
    }
}

unsafe fn read_input(ptr: *const u8, len: usize) -> Result<String, String> {
    if len == 0 {
        return Ok(String::new());
    }
    if ptr.is_null() {
        return Err("null input pointer".to_string());
    }
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes)
        .map(|s| s.to_string())
        .map_err(|e| format!("invalid utf-8: {e}"))
}

fn write_output(json: String) -> u64 {
    let bytes = json.into_bytes();
    let len = bytes.len();
    let ptr = alloc(len);
    if ptr.is_null() {
        return 0;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, len);
    }
    ((ptr as u64) << 32) | (len as u64)
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn compile_view_query_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<query::ViewQueryRequest>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(req) => match query::compile_view_query(&req) {
                Ok(compiled) => ok_json(compiled),
                Err(e) => err_json("QUERY_ERROR", e.to_string()),
            },
        },
    };
    write_output(out)
}

#[derive(Deserialize)]
struct EvalFormulaReq {
    expr: String,
    ctx: Map<String, Value>,
    #[serde(default)]
    link_roles: Vec<String>,
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn eval_formula_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<EvalFormulaReq>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(req) => match formula::eval_formula_with_links(&req.expr, &req.ctx, &req.link_roles)
            {
                Ok(val) => ok_json(val),
                Err(e) => err_json("FORMULA_ERROR", e.to_string()),
            },
        },
    };
    write_output(out)
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn evaluate_stage_gate_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<formula::StageGateEvalRequest>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(req) => ok_json(formula::evaluate_stage_gate(&req)),
        },
    };
    write_output(out)
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn score_dedupe_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<dedupe::DedupePairInput>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(req) => ok_json(dedupe::score_dedupe(&req)),
        },
    };
    write_output(out)
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn score_relationship_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<Vec<dedupe::InteractionEvent>>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(events) => ok_json(dedupe::score_relationship(&events)),
        },
    };
    write_output(out)
}

#[derive(Deserialize)]
struct DigestReq {
    domain: String,
    value: Value,
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn config_digest_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<DigestReq>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(req) => ok_json(canonical::config_digest(&req.domain, &req.value)),
        },
    };
    write_output(out)
}

/// # Safety
/// `ptr` must point to `len` readable UTF-8 bytes inside WASM linear memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn scan_raw_secrets_json(ptr: *const u8, len: usize) -> u64 {
    let out = match unsafe { read_input(ptr, len) } {
        Err(e) => err_json("INVALID_UTF8", e),
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Err(e) => err_json("INVALID_JSON", e.to_string()),
            Ok(val) => ok_json(canonical::scan_raw_secrets(&val)),
        },
    };
    write_output(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use formula::*;
    use query::*;
    use serde_json::json;

    fn sample_custom_schema() -> ObjectSchema {
        ObjectSchema {
            slug: "wholesale_contract".to_string(),
            kind: ObjectKind::Custom {
                object_id: "01944444-1111-7222-8333-444444444444".to_string(),
            },
            fields: vec![
                FieldSchema {
                    slug: "tier".to_string(),
                    field_type: FieldType::Select,
                    storage: FieldStorage::IndexedCustom {
                        field_id: "01944444-aaaa-7bbb-8ccc-111111111111".to_string(),
                    },
                },
                FieldSchema {
                    slug: "annual_contract_value".to_string(),
                    field_type: FieldType::Money,
                    storage: FieldStorage::IndexedCustom {
                        field_id: "01944444-aaaa-7bbb-8ccc-222222222222".to_string(),
                    },
                },
                FieldSchema {
                    slug: "is_active".to_string(),
                    field_type: FieldType::Boolean,
                    storage: FieldStorage::IndexedCustom {
                        field_id: "01944444-aaaa-7bbb-8ccc-333333333333".to_string(),
                    },
                },
                FieldSchema {
                    slug: "region".to_string(),
                    field_type: FieldType::Text,
                    storage: FieldStorage::JsonbCustom,
                },
            ],
        }
    }

    #[test]
    fn compiles_hybrid_query_with_team_visibility_scoping() {
        let req = ViewQueryRequest {
            schema: sample_custom_schema(),
            filter: Some(FilterNode::And {
                children: vec![
                    FilterNode::In {
                        field: "tier".to_string(),
                        values: vec![json!("enterprise"), json!("strategic")],
                    },
                    FilterNode::Gte {
                        field: "annual_contract_value".to_string(),
                        value: json!(150000),
                    },
                    FilterNode::Eq {
                        field: "region".to_string(),
                        value: json!("NA"),
                    },
                ],
            }),
            sort: Some(SortSpec {
                field: "annual_contract_value".to_string(),
                dir: SortDir::Desc,
            }),
            cursor: None,
            visibility: Some(VisibilityContext {
                actor_id: "rep_01".to_string(),
                role: ActorRole::Rep,
                team_ids: vec!["01944444-dddd-7eee-8fff-111111111111".to_string()],
            }),
            limit: 50,
        };
        let compiled = compile_view_query(&req).expect("valid query compiles");
        assert!(
            compiled
                .sql
                .contains("r.visibility_scope = 'org' OR r.owner_id =")
        );
        assert!(compiled.sql.contains("r.team_id = ANY("));
        assert!(compiled.sql.contains("r.values_json @>"));
    }

    #[test]
    fn rejects_adversarial_sqli_prototype_and_dos() {
        let mut schema = sample_custom_schema();
        assert!(matches!(
            compile_view_query(&ViewQueryRequest {
                schema: schema.clone(),
                filter: Some(FilterNode::Eq {
                    field: "tier'; DROP TABLE crm_deals--".to_string(),
                    value: json!("x"),
                }),
                sort: None,
                cursor: None,
                visibility: None,
                limit: 10,
            }),
            Err(QueryError::InvalidIdentifier(_))
        ));
        assert!(matches!(
            compile_view_query(&ViewQueryRequest {
                schema: schema.clone(),
                filter: Some(FilterNode::Eq {
                    field: "__proto__".to_string(),
                    value: json!("x"),
                }),
                sort: None,
                cursor: None,
                visibility: None,
                limit: 10,
            }),
            Err(QueryError::BlockedKey(_))
        ));
        let mut deep = FilterNode::Eq {
            field: "tier".to_string(),
            value: json!("enterprise"),
        };
        for _ in 0..12 {
            deep = FilterNode::Not {
                child: Box::new(deep),
            };
        }
        assert!(matches!(
            compile_view_query(&ViewQueryRequest {
                schema: schema.clone(),
                filter: Some(deep),
                sort: None,
                cursor: None,
                visibility: None,
                limit: 10,
            }),
            Err(QueryError::DepthExceeded(10))
        ));
        schema.kind = ObjectKind::Standard {
            table: "crm_deals; DROP TABLE crm_people".to_string(),
        };
        assert!(matches!(
            compile_view_query(&ViewQueryRequest {
                schema,
                filter: None,
                sort: None,
                cursor: None,
                visibility: None,
                limit: 10,
            }),
            Err(QueryError::UnsupportedTable(_))
        ));
    }

    #[test]
    fn enforces_stage_gate_blueprints_and_validation_rules() {
        let gate = StageGateSpec {
            required_fields: vec!["close_date".to_string(), "company_id".to_string()],
            required_link_roles: vec!["champion".to_string()],
            rules: vec![ValidationRuleSpec {
                id: "positive_deal_value".to_string(),
                field: Some("amount_cents".to_string()),
                expr: "amount_cents >= 100000 && has_link_role('champion')".to_string(),
                message: "Proposal stage requires deal value >= $1,000 and a linked champion"
                    .to_string(),
            }],
            requires_approval: true,
        };

        // Missing close_date, champion, and low amount -> fails closed with 3 violations
        let bad_rec: Map<String, Value> = serde_json::from_value(json!({
            "amount_cents": 50000,
            "company_id": "01944444-1111-7222-8333-444444444444"
        }))
        .unwrap();
        let bad = evaluate_stage_gate(&StageGateEvalRequest {
            gate: gate.clone(),
            record: bad_rec,
            link_roles: vec![],
        });
        assert!(!bad.allowed);
        assert_eq!(bad.violations.len(), 3);

        // Complete record + champion link -> allowed (with requires_approval flagged)
        let good_rec: Map<String, Value> = serde_json::from_value(json!({
            "amount_cents": 4800000,
            "close_date": "2027-01-31",
            "company_id": "01944444-1111-7222-8333-444444444444"
        }))
        .unwrap();
        let good = evaluate_stage_gate(&StageGateEvalRequest {
            gate,
            record: good_rec,
            link_roles: vec!["champion".to_string()],
        });
        assert!(good.allowed);
        assert!(good.requires_approval);
        assert!(good.violations.is_empty());
    }

    #[test]
    fn scans_raw_secrets_and_allows_secret_refs() {
        let cfg = json!({
            "mail": { "api_key": { "$secretRef": "connect:primary/resend" } },
            "bad": "re_1234567890abcdef123456"
        });
        let findings = canonical::scan_raw_secrets(&cfg);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].path, "$.bad");
        assert_eq!(findings[0].pattern, "resend_api_key");
    }
}
