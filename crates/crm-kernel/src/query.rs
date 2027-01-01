use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use thiserror::Error;

pub const MAX_FILTER_DEPTH: usize = 10;
pub const MAX_FILTER_NODES: usize = 64;
pub const MAX_IN_LIST_LEN: usize = 100;
pub const MAX_LIMIT: u32 = 200;

#[derive(Debug, Error, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "code", content = "message")]
pub enum QueryError {
    #[error("invalid identifier '{0}'")]
    InvalidIdentifier(String),
    #[error("blocked prototype key '{0}'")]
    BlockedKey(String),
    #[error("filter depth exceeds limit ({0})")]
    DepthExceeded(usize),
    #[error("filter node count exceeds limit ({0})")]
    NodeLimitExceeded(usize),
    #[error("unknown field '{0}'")]
    UnknownField(String),
    #[error("operator '{op}' incompatible with field '{field}' of type '{field_type}'")]
    IncompatibleOperator {
        op: String,
        field: String,
        field_type: String,
    },
    #[error("invalid value for field '{field}': {reason}")]
    InvalidValue { field: String, reason: String },
    #[error("unsupported storage table '{0}'")]
    UnsupportedTable(String),
    #[error("invalid limit '{0}' (must be 1..={MAX_LIMIT})")]
    InvalidLimit(u32),
    #[error("cannot sort by unindexed custom field '{0}'")]
    UnindexedSortField(String),
    #[error("invalid cursor: {0}")]
    InvalidCursor(String),
    #[error("invalid visibility context: {0}")]
    InvalidVisibility(String),
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FieldType {
    Text,
    Select,
    Number,
    Money,
    Date,
    Timestamptz,
    Boolean,
    Uuid,
    Email,
    Phone,
    Url,
}

impl FieldType {
    pub fn as_str(&self) -> &'static str {
        match self {
            FieldType::Text => "text",
            FieldType::Select => "select",
            FieldType::Number => "number",
            FieldType::Money => "money",
            FieldType::Date => "date",
            FieldType::Timestamptz => "timestamptz",
            FieldType::Boolean => "boolean",
            FieldType::Uuid => "uuid",
            FieldType::Email => "email",
            FieldType::Phone => "phone",
            FieldType::Url => "url",
        }
    }

    pub fn index_column(&self) -> &'static str {
        match self {
            FieldType::Text
            | FieldType::Select
            | FieldType::Email
            | FieldType::Phone
            | FieldType::Url => "val_text",
            FieldType::Number | FieldType::Money => "val_num",
            FieldType::Date | FieldType::Timestamptz => "val_ts",
            FieldType::Boolean => "val_bool",
            FieldType::Uuid => "val_uuid",
        }
    }

    pub fn pg_cast(&self) -> &'static str {
        match self {
            FieldType::Text
            | FieldType::Select
            | FieldType::Email
            | FieldType::Phone
            | FieldType::Url => "text",
            FieldType::Number | FieldType::Money => "numeric",
            FieldType::Date => "date",
            FieldType::Timestamptz => "timestamptz",
            FieldType::Boolean => "boolean",
            FieldType::Uuid => "uuid",
        }
    }

    pub fn is_text_like(&self) -> bool {
        matches!(
            self,
            FieldType::Text
                | FieldType::Select
                | FieldType::Email
                | FieldType::Phone
                | FieldType::Url
        )
    }

    pub fn is_range_comparable(&self) -> bool {
        matches!(
            self,
            FieldType::Number | FieldType::Money | FieldType::Date | FieldType::Timestamptz
        )
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FieldStorage {
    CoreColumn { column: String },
    IndexedCustom { field_id: String },
    JsonbCustom,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FieldSchema {
    pub slug: String,
    pub field_type: FieldType,
    pub storage: FieldStorage,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectKind {
    Standard { table: String },
    Custom { object_id: String },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ObjectSchema {
    pub slug: String,
    pub kind: ObjectKind,
    pub fields: Vec<FieldSchema>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum FilterNode {
    And { children: Vec<FilterNode> },
    Or { children: Vec<FilterNode> },
    Not { child: Box<FilterNode> },
    Eq { field: String, value: Value },
    Neq { field: String, value: Value },
    Gt { field: String, value: Value },
    Gte { field: String, value: Value },
    Lt { field: String, value: Value },
    Lte { field: String, value: Value },
    In { field: String, values: Vec<Value> },
    NotIn { field: String, values: Vec<Value> },
    Contains { field: String, value: String },
    StartsWith { field: String, value: String },
    IsNull { field: String },
    IsNotNull { field: String },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SortDir {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SortSpec {
    pub field: String,
    pub dir: SortDir,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CursorSpec {
    pub sort_value: Value,
    pub record_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorRole {
    Admin,
    Rep,
    ReadOnly,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct VisibilityContext {
    pub actor_id: String,
    pub role: ActorRole,
    #[serde(default)]
    pub team_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ViewQueryRequest {
    pub schema: ObjectSchema,
    pub filter: Option<FilterNode>,
    pub sort: Option<SortSpec>,
    pub cursor: Option<CursorSpec>,
    pub visibility: Option<VisibilityContext>,
    pub limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CompiledQuery {
    pub sql: String,
    pub params: Vec<Value>,
}

const ALLOWED_STANDARD_TABLES: &[&str] = &[
    "crm_companies",
    "crm_people",
    "crm_deals",
    "crm_quotes",
    "crm_activities",
    "crm_tasks",
];

const VISIBILITY_SCOPED_TABLES: &[&str] = &[
    "crm_companies",
    "crm_people",
    "crm_deals",
    "crm_custom_records",
];

const ALLOWED_CORE_COLUMNS: &[&str] = &[
    "id",
    "name",
    "domain_norm",
    "parent_company_id",
    "industry",
    "arr_cents",
    "currency",
    "owner_id",
    "team_id",
    "visibility_scope",
    "lifecycle_stage",
    "first_name",
    "last_name",
    "primary_email_norm",
    "title",
    "company_id",
    "relationship_score",
    "last_contacted_at",
    "pipeline_slug",
    "stage_slug",
    "status",
    "amount_cents",
    "total_cents",
    "probability_bps",
    "close_date",
    "stage_entered_at",
    "deal_id",
    "version_num",
    "expires_at",
    "signed_at",
    "kind",
    "occurred_at",
    "due_at",
    "priority",
    "assignee_id",
    "display_name",
    "created_at",
    "updated_at",
];

const BLOCKED_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];

pub fn validate_identifier(s: &str) -> Result<(), QueryError> {
    if BLOCKED_KEYS.contains(&s) {
        return Err(QueryError::BlockedKey(s.to_string()));
    }
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return Err(QueryError::InvalidIdentifier(s.to_string()));
    }
    if !bytes[0].is_ascii_lowercase() {
        return Err(QueryError::InvalidIdentifier(s.to_string()));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(QueryError::InvalidIdentifier(s.to_string()));
    }
    Ok(())
}

pub fn validate_uuid_like(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_valid_decimal_str(s: &str) -> bool {
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    let bytes = s.as_bytes();
    let rest = if bytes[0] == b'+' || bytes[0] == b'-' {
        &bytes[1..]
    } else {
        bytes
    };
    if rest.is_empty() {
        return false;
    }
    let mut saw_digit = false;
    let mut saw_dot = false;
    for &b in rest {
        if b.is_ascii_digit() {
            saw_digit = true;
        } else if b == b'.' && !saw_dot {
            saw_dot = true;
        } else {
            return false;
        }
    }
    saw_digit
}

fn check_cursor_value_type(field: &FieldSchema, val: &Value) -> Result<(), QueryError> {
    if val.is_null() {
        return Ok(());
    }
    if matches!(field.field_type, FieldType::Number | FieldType::Money)
        && let Value::String(s) = val
        && is_valid_decimal_str(s)
    {
        return Ok(());
    }
    check_value_type(field, val)
}

fn sort_val_projection(sort_expr: &str, sort_cast: &str) -> String {
    match sort_cast {
        "timestamptz" => {
            format!("to_char({sort_expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')")
        }
        "date" => format!("to_char({sort_expr}, 'YYYY-MM-DD')"),
        _ => sort_expr.to_string(),
    }
}

const CUSTOM_RECORD_SELECT_COLS: &str = "r.id, r.display_name, r.owner_id, r.team_id, r.visibility_scope, r.values_json, r.created_at, r.updated_at";

fn check_value_type(field: &FieldSchema, val: &Value) -> Result<(), QueryError> {
    match (&field.field_type, val) {
        (t, Value::String(s)) if t.is_text_like() && s.len() <= 4096 => Ok(()),
        (FieldType::Number | FieldType::Money, Value::Number(n))
            if n.as_f64().is_some_and(|x| x.is_finite()) =>
        {
            Ok(())
        }
        (FieldType::Boolean, Value::Bool(_)) => Ok(()),
        (FieldType::Date | FieldType::Timestamptz, Value::String(s))
            if s.len() >= 10 && s.len() <= 64 =>
        {
            Ok(())
        }
        (FieldType::Uuid, Value::String(s)) if validate_uuid_like(s) => Ok(()),
        _ => Err(QueryError::InvalidValue {
            field: field.slug.clone(),
            reason: format!("expected {}", field.field_type.as_str()),
        }),
    }
}

fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

struct Compiler<'a> {
    schema: &'a ObjectSchema,
    field_map: HashMap<&'a str, &'a FieldSchema>,
    params: Vec<Value>,
    node_count: usize,
    alias_counter: usize,
}

impl<'a> Compiler<'a> {
    fn push_param(&mut self, val: Value) -> usize {
        self.params.push(val);
        self.params.len()
    }

    fn next_alias(&mut self) -> String {
        self.alias_counter += 1;
        format!("fi_{}", self.alias_counter)
    }

    fn lookup_field(&self, slug: &str) -> Result<&'a FieldSchema, QueryError> {
        validate_identifier(slug)?;
        self.field_map
            .get(slug)
            .copied()
            .ok_or_else(|| QueryError::UnknownField(slug.to_string()))
    }

    fn check_core_col(&self, col: &str) -> Result<&'static str, QueryError> {
        ALLOWED_CORE_COLUMNS
            .iter()
            .copied()
            .find(|c| *c == col)
            .ok_or_else(|| QueryError::InvalidIdentifier(col.to_string()))
    }

    fn object_id_for_custom(&self) -> Result<&str, QueryError> {
        match &self.schema.kind {
            ObjectKind::Custom { object_id } => {
                if !validate_uuid_like(object_id) {
                    return Err(QueryError::InvalidIdentifier(object_id.clone()));
                }
                Ok(object_id.as_str())
            }
            ObjectKind::Standard { .. } => {
                Err(QueryError::UnsupportedTable(self.schema.slug.clone()))
            }
        }
    }

    fn compile_filter(&mut self, node: &FilterNode, depth: usize) -> Result<String, QueryError> {
        if depth > MAX_FILTER_DEPTH {
            return Err(QueryError::DepthExceeded(MAX_FILTER_DEPTH));
        }
        self.node_count += 1;
        if self.node_count > MAX_FILTER_NODES {
            return Err(QueryError::NodeLimitExceeded(MAX_FILTER_NODES));
        }

        match node {
            FilterNode::And { children } => {
                if children.is_empty() {
                    return Ok("TRUE".to_string());
                }
                let mut parts = Vec::with_capacity(children.len());
                for c in children {
                    parts.push(self.compile_filter(c, depth + 1)?);
                }
                Ok(format!("({})", parts.join(" AND ")))
            }
            FilterNode::Or { children } => {
                if children.is_empty() {
                    return Ok("FALSE".to_string());
                }
                let mut parts = Vec::with_capacity(children.len());
                for c in children {
                    parts.push(self.compile_filter(c, depth + 1)?);
                }
                Ok(format!("({})", parts.join(" OR ")))
            }
            FilterNode::Not { child } => {
                let inner = self.compile_filter(child, depth + 1)?;
                Ok(format!("(NOT {inner})"))
            }
            FilterNode::Eq { field, value } => self.compile_cmp(field, "=", value),
            FilterNode::Neq { field, value } => self.compile_cmp(field, "<>", value),
            FilterNode::Gt { field, value } => self.compile_range(field, ">", value, "gt"),
            FilterNode::Gte { field, value } => self.compile_range(field, ">=", value, "gte"),
            FilterNode::Lt { field, value } => self.compile_range(field, "<", value, "lt"),
            FilterNode::Lte { field, value } => self.compile_range(field, "<=", value, "lte"),
            FilterNode::In { field, values } => self.compile_in(field, values, false),
            FilterNode::NotIn { field, values } => self.compile_in(field, values, true),
            FilterNode::Contains { field, value } => {
                self.compile_like(field, value, true, "contains")
            }
            FilterNode::StartsWith { field, value } => {
                self.compile_like(field, value, false, "starts_with")
            }
            FilterNode::IsNull { field } => self.compile_null(field, true),
            FilterNode::IsNotNull { field } => self.compile_null(field, false),
        }
    }

    fn compile_range(
        &mut self,
        field_slug: &str,
        sql_op: &str,
        val: &Value,
        op_name: &str,
    ) -> Result<String, QueryError> {
        let field = self.lookup_field(field_slug)?;
        if !field.field_type.is_range_comparable() {
            return Err(QueryError::IncompatibleOperator {
                op: op_name.to_string(),
                field: field.slug.clone(),
                field_type: field.field_type.as_str().to_string(),
            });
        }
        self.compile_cmp(field_slug, sql_op, val)
    }

    fn compile_cmp(
        &mut self,
        field_slug: &str,
        sql_op: &str,
        val: &Value,
    ) -> Result<String, QueryError> {
        let field = self.lookup_field(field_slug)?;
        check_value_type(field, val)?;
        let cast = field.field_type.pg_cast();

        match &field.storage {
            FieldStorage::CoreColumn { column } => {
                let safe_col = self.check_core_col(column)?;
                let p = self.push_param(val.clone());
                Ok(format!("r.{safe_col} {sql_op} ${p}::{cast}"))
            }
            FieldStorage::IndexedCustom { field_id } => {
                if !validate_uuid_like(field_id) {
                    return Err(QueryError::InvalidIdentifier(field_id.clone()));
                }
                let _ = self.object_id_for_custom()?;
                let alias = self.next_alias();
                let col = field.field_type.index_column();
                let idx_cast = if cast == "date" { "timestamptz" } else { cast };
                let p_fid = self.push_param(Value::String(field_id.clone()));
                let p_val = self.push_param(val.clone());
                Ok(format!(
                    "EXISTS (SELECT 1 FROM public.crm_field_index {alias} WHERE {alias}.org_id = r.org_id AND {alias}.object_id = r.object_id AND {alias}.field_id = ${p_fid}::uuid AND {alias}.record_id = r.id AND {alias}.{col} {sql_op} ${p_val}::{idx_cast})"
                ))
            }
            FieldStorage::JsonbCustom => {
                let json_col = match &self.schema.kind {
                    ObjectKind::Custom { .. } => "values_json",
                    ObjectKind::Standard { .. } => "custom_fields",
                };
                if sql_op == "=" {
                    let mut map = serde_json::Map::new();
                    map.insert(field.slug.clone(), val.clone());
                    let p_obj = self.push_param(Value::String(
                        serde_json::to_string(&Value::Object(map)).unwrap(),
                    ));
                    Ok(format!("r.{json_col} @> ${p_obj}::jsonb"))
                } else {
                    let p_key = self.push_param(Value::String(field.slug.clone()));
                    let p_val = self.push_param(val.clone());
                    Ok(format!(
                        "(r.{json_col} ->> ${p_key})::{cast} {sql_op} ${p_val}::{cast}"
                    ))
                }
            }
        }
    }

    fn compile_in(
        &mut self,
        field_slug: &str,
        values: &[Value],
        negated: bool,
    ) -> Result<String, QueryError> {
        let field = self.lookup_field(field_slug)?;
        if values.is_empty() {
            return Ok(if negated { "TRUE" } else { "FALSE" }.to_string());
        }
        if values.len() > MAX_IN_LIST_LEN {
            return Err(QueryError::InvalidValue {
                field: field.slug.clone(),
                reason: format!("in-list exceeds max length {MAX_IN_LIST_LEN}"),
            });
        }
        for v in values {
            check_value_type(field, v)?;
        }
        let cast = field.field_type.pg_cast();
        let arr_param = self.push_param(Value::Array(values.to_vec()));

        match &field.storage {
            FieldStorage::CoreColumn { column } => {
                let safe_col = self.check_core_col(column)?;
                if negated {
                    Ok(format!("NOT (r.{safe_col} = ANY(${arr_param}::{cast}[]))"))
                } else {
                    Ok(format!("r.{safe_col} = ANY(${arr_param}::{cast}[])"))
                }
            }
            FieldStorage::IndexedCustom { field_id } => {
                if !validate_uuid_like(field_id) {
                    return Err(QueryError::InvalidIdentifier(field_id.clone()));
                }
                let _ = self.object_id_for_custom()?;
                let alias = self.next_alias();
                let col = field.field_type.index_column();
                let idx_cast = if cast == "date" { "timestamptz" } else { cast };
                let p_fid = self.push_param(Value::String(field_id.clone()));
                let kw = if negated { "NOT EXISTS" } else { "EXISTS" };
                Ok(format!(
                    "{kw} (SELECT 1 FROM public.crm_field_index {alias} WHERE {alias}.org_id = r.org_id AND {alias}.object_id = r.object_id AND {alias}.field_id = ${p_fid}::uuid AND {alias}.record_id = r.id AND {alias}.{col} = ANY(${arr_param}::{idx_cast}[]))"
                ))
            }
            FieldStorage::JsonbCustom => {
                let json_col = match &self.schema.kind {
                    ObjectKind::Custom { .. } => "values_json",
                    ObjectKind::Standard { .. } => "custom_fields",
                };
                let p_key = self.push_param(Value::String(field.slug.clone()));
                if negated {
                    Ok(format!(
                        "NOT ((r.{json_col} ->> ${p_key})::{cast} = ANY(${arr_param}::{cast}[]))"
                    ))
                } else {
                    Ok(format!(
                        "(r.{json_col} ->> ${p_key})::{cast} = ANY(${arr_param}::{cast}[])"
                    ))
                }
            }
        }
    }

    fn compile_like(
        &mut self,
        field_slug: &str,
        raw: &str,
        contains: bool,
        op_name: &str,
    ) -> Result<String, QueryError> {
        let field = self.lookup_field(field_slug)?;
        if !field.field_type.is_text_like() {
            return Err(QueryError::IncompatibleOperator {
                op: op_name.to_string(),
                field: field.slug.clone(),
                field_type: field.field_type.as_str().to_string(),
            });
        }
        let escaped = escape_like(raw);
        let pattern = if contains {
            format!("%{escaped}%")
        } else {
            format!("{escaped}%")
        };
        let p_pat = self.push_param(Value::String(pattern));

        match &field.storage {
            FieldStorage::CoreColumn { column } => {
                let safe_col = self.check_core_col(column)?;
                Ok(format!("r.{safe_col} ILIKE ${p_pat}::text ESCAPE '\\'"))
            }
            FieldStorage::IndexedCustom { field_id } => {
                if !validate_uuid_like(field_id) {
                    return Err(QueryError::InvalidIdentifier(field_id.clone()));
                }
                let _ = self.object_id_for_custom()?;
                let alias = self.next_alias();
                let p_fid = self.push_param(Value::String(field_id.clone()));
                Ok(format!(
                    "EXISTS (SELECT 1 FROM public.crm_field_index {alias} WHERE {alias}.org_id = r.org_id AND {alias}.object_id = r.object_id AND {alias}.field_id = ${p_fid}::uuid AND {alias}.record_id = r.id AND {alias}.val_text ILIKE ${p_pat}::text ESCAPE '\\')"
                ))
            }
            FieldStorage::JsonbCustom => {
                let json_col = match &self.schema.kind {
                    ObjectKind::Custom { .. } => "values_json",
                    ObjectKind::Standard { .. } => "custom_fields",
                };
                let p_key = self.push_param(Value::String(field.slug.clone()));
                Ok(format!(
                    "(r.{json_col} ->> ${p_key}) ILIKE ${p_pat}::text ESCAPE '\\'"
                ))
            }
        }
    }

    fn compile_null(&mut self, field_slug: &str, is_null: bool) -> Result<String, QueryError> {
        let field = self.lookup_field(field_slug)?;
        let kw = if is_null { "IS NULL" } else { "IS NOT NULL" };
        match &field.storage {
            FieldStorage::CoreColumn { column } => {
                let safe_col = self.check_core_col(column)?;
                Ok(format!("r.{safe_col} {kw}"))
            }
            FieldStorage::IndexedCustom { field_id } => {
                if !validate_uuid_like(field_id) {
                    return Err(QueryError::InvalidIdentifier(field_id.clone()));
                }
                let _ = self.object_id_for_custom()?;
                let alias = self.next_alias();
                let col = field.field_type.index_column();
                let p_fid = self.push_param(Value::String(field_id.clone()));
                let exists_kw = if is_null { "NOT EXISTS" } else { "EXISTS" };
                Ok(format!(
                    "{exists_kw} (SELECT 1 FROM public.crm_field_index {alias} WHERE {alias}.org_id = r.org_id AND {alias}.object_id = r.object_id AND {alias}.field_id = ${p_fid}::uuid AND {alias}.record_id = r.id AND {alias}.{col} IS NOT NULL)"
                ))
            }
            FieldStorage::JsonbCustom => {
                let json_col = match &self.schema.kind {
                    ObjectKind::Custom { .. } => "values_json",
                    ObjectKind::Standard { .. } => "custom_fields",
                };
                let p_key = self.push_param(Value::String(field.slug.clone()));
                Ok(format!("(r.{json_col} ->> ${p_key}) {kw}"))
            }
        }
    }

    fn compile_visibility(
        &mut self,
        vis: &VisibilityContext,
        storage_table: &str,
    ) -> Result<Option<String>, QueryError> {
        if matches!(vis.role, ActorRole::Admin)
            || !VISIBILITY_SCOPED_TABLES.contains(&storage_table)
        {
            return Ok(None);
        }
        if vis.actor_id.is_empty() || vis.actor_id.len() > 128 {
            return Err(QueryError::InvalidVisibility(
                "actor_id must be 1..=128 chars".to_string(),
            ));
        }
        for tid in &vis.team_ids {
            if !validate_uuid_like(tid) {
                return Err(QueryError::InvalidVisibility(format!(
                    "invalid team UUID '{tid}'"
                )));
            }
        }
        let p_actor = self.push_param(Value::String(vis.actor_id.clone()));
        if vis.team_ids.is_empty() {
            Ok(Some(format!(
                "(r.visibility_scope = 'org' OR r.owner_id = ${p_actor}::text)"
            )))
        } else {
            let team_vals: Vec<Value> = vis
                .team_ids
                .iter()
                .map(|t| Value::String(t.clone()))
                .collect();
            let p_teams = self.push_param(Value::Array(team_vals));
            Ok(Some(format!(
                "(r.visibility_scope = 'org' OR r.owner_id = ${p_actor}::text OR (r.visibility_scope = 'team' AND r.team_id = ANY(${p_teams}::uuid[])))"
            )))
        }
    }
}

pub fn compile_view_query(req: &ViewQueryRequest) -> Result<CompiledQuery, QueryError> {
    if req.limit == 0 || req.limit > MAX_LIMIT {
        return Err(QueryError::InvalidLimit(req.limit));
    }
    validate_identifier(&req.schema.slug)?;
    for f in &req.schema.fields {
        validate_identifier(&f.slug)?;
    }

    let field_map: HashMap<&str, &FieldSchema> = req
        .schema
        .fields
        .iter()
        .map(|f| (f.slug.as_str(), f))
        .collect();

    let mut compiler = Compiler {
        schema: &req.schema,
        field_map,
        params: Vec::new(),
        node_count: 0,
        alias_counter: 0,
    };

    let default_sort_field = FieldSchema {
        slug: "created_at".to_string(),
        field_type: FieldType::Timestamptz,
        storage: FieldStorage::CoreColumn {
            column: "created_at".to_string(),
        },
    };
    let mut where_clauses: Vec<String> = Vec::new();
    let (storage_table, select_from, order_by, sort_expr_for_cursor, sort_cast, sort_field) =
        match &req.schema.kind {
            ObjectKind::Standard { table } => {
                let safe_table = ALLOWED_STANDARD_TABLES
                    .iter()
                    .copied()
                    .find(|t| *t == table.as_str())
                    .ok_or_else(|| QueryError::UnsupportedTable(table.clone()))?;

                where_clauses.push("r.org_id = current_setting('app.org_id', true)".to_string());
                if matches!(safe_table, "crm_companies" | "crm_people" | "crm_deals") {
                    where_clauses.push("r.archived_at IS NULL".to_string());
                }

                let (sort_expr, dir_sql, cast, sort_field, order_by) = if let Some(sort) = &req.sort
                {
                    let f = compiler.lookup_field(&sort.field)?;
                    let col = match &f.storage {
                        FieldStorage::CoreColumn { column } => compiler.check_core_col(column)?,
                        _ => return Err(QueryError::UnindexedSortField(f.slug.clone())),
                    };
                    let d = match sort.dir {
                        SortDir::Asc => "ASC",
                        SortDir::Desc => "DESC",
                    };
                    let expr = format!("r.{col}");
                    let ob = format!("ORDER BY {expr} {d} NULLS LAST, r.id {d}");
                    (expr, d, f.field_type.pg_cast(), f, ob)
                } else {
                    (
                        "r.created_at".to_string(),
                        "DESC",
                        "timestamptz",
                        &default_sort_field,
                        "ORDER BY r.created_at DESC, r.id DESC".to_string(),
                    )
                };

                let sort_val_expr = sort_val_projection(&sort_expr, cast);
                (
                    safe_table,
                    format!("SELECT r.*, {sort_val_expr} AS _sort_val FROM public.{safe_table} r"),
                    order_by,
                    (sort_expr, dir_sql),
                    cast,
                    sort_field,
                )
            }
            ObjectKind::Custom { object_id } => {
                if !validate_uuid_like(object_id) {
                    return Err(QueryError::InvalidIdentifier(object_id.clone()));
                }
                let p_obj = compiler.push_param(Value::String(object_id.clone()));
                where_clauses.push("r.org_id = current_setting('app.org_id', true)".to_string());
                where_clauses.push(format!("r.object_id = ${p_obj}::uuid"));
                where_clauses.push("r.archived_at IS NULL".to_string());

                if let Some(sort) = &req.sort {
                    let f = compiler.lookup_field(&sort.field)?;
                    let d = match sort.dir {
                        SortDir::Asc => "ASC",
                        SortDir::Desc => "DESC",
                    };
                    match &f.storage {
                        FieldStorage::IndexedCustom { field_id } => {
                            if !validate_uuid_like(field_id) {
                                return Err(QueryError::InvalidIdentifier(field_id.clone()));
                            }
                            let col = f.field_type.index_column();
                            let p_sfid = compiler.push_param(Value::String(field_id.clone()));
                            let sort_expr = format!("fi_sort.{col}");
                            let cast = if f.field_type.pg_cast() == "date" {
                                "timestamptz"
                            } else {
                                f.field_type.pg_cast()
                            };
                            let sort_val_expr = sort_val_projection(&sort_expr, cast);
                            (
                                "crm_custom_records",
                                format!(
                                    "SELECT {CUSTOM_RECORD_SELECT_COLS}, {sort_val_expr} AS _sort_val FROM public.crm_custom_records r LEFT JOIN public.crm_field_index fi_sort ON fi_sort.org_id = r.org_id AND fi_sort.object_id = r.object_id AND fi_sort.field_id = ${p_sfid}::uuid AND fi_sort.record_id = r.id"
                                ),
                                format!("ORDER BY {sort_expr} {d} NULLS LAST, r.id {d}"),
                                (sort_expr, d),
                                cast,
                                f,
                            )
                        }
                        FieldStorage::CoreColumn { column } => {
                            let safe_col = compiler.check_core_col(column)?;
                            let sort_expr = format!("r.{safe_col}");
                            let cast = f.field_type.pg_cast();
                            let sort_val_expr = sort_val_projection(&sort_expr, cast);
                            (
                                "crm_custom_records",
                                format!(
                                    "SELECT {CUSTOM_RECORD_SELECT_COLS}, {sort_val_expr} AS _sort_val FROM public.crm_custom_records r"
                                ),
                                format!("ORDER BY {sort_expr} {d} NULLS LAST, r.id {d}"),
                                (sort_expr, d),
                                cast,
                                f,
                            )
                        }
                        FieldStorage::JsonbCustom => {
                            return Err(QueryError::UnindexedSortField(f.slug.clone()));
                        }
                    }
                } else {
                    let sort_expr = "r.created_at".to_string();
                    let sort_val_expr = sort_val_projection(&sort_expr, "timestamptz");
                    (
                        "crm_custom_records",
                        format!(
                            "SELECT {CUSTOM_RECORD_SELECT_COLS}, {sort_val_expr} AS _sort_val FROM public.crm_custom_records r"
                        ),
                        "ORDER BY r.created_at DESC, r.id DESC".to_string(),
                        (sort_expr, "DESC"),
                        "timestamptz",
                        &default_sort_field,
                    )
                }
            }
        };

    if let Some(vis) = &req.visibility
        && let Some(vis_sql) = compiler.compile_visibility(vis, storage_table)?
    {
        where_clauses.push(vis_sql);
    }

    if let Some(filter) = &req.filter {
        let compiled_filter = compiler.compile_filter(filter, 1)?;
        where_clauses.push(compiled_filter);
    }

    if let Some(cursor) = &req.cursor {
        if !validate_uuid_like(&cursor.record_id) {
            return Err(QueryError::InvalidCursor(
                "record_id must be UUID".to_string(),
            ));
        }
        check_cursor_value_type(sort_field, &cursor.sort_value)?;
        let cmp = if sort_expr_for_cursor.1 == "DESC" {
            "<"
        } else {
            ">"
        };
        let sort_expr = &sort_expr_for_cursor.0;
        if cursor.sort_value.is_null() {
            let p_id = compiler.push_param(Value::String(cursor.record_id.clone()));
            where_clauses.push(format!(
                "({sort_expr} IS NULL AND r.id {cmp} ${p_id}::uuid)"
            ));
        } else {
            let p_sv = compiler.push_param(cursor.sort_value.clone());
            let p_id = compiler.push_param(Value::String(cursor.record_id.clone()));
            where_clauses.push(format!(
                "(({sort_expr} {cmp} ${p_sv}::{sort_cast}) OR ({sort_expr} = ${p_sv}::{sort_cast} AND r.id {cmp} ${p_id}::uuid) OR ({sort_expr} IS NULL))"
            ));
        }
    }

    let p_limit = compiler.push_param(Value::Number(req.limit.into()));
    let sql = format!(
        "{select_from} WHERE {} {order_by} LIMIT ${p_limit}::integer",
        where_clauses.join(" AND ")
    );

    Ok(CompiledQuery {
        sql,
        params: compiler.params,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const OBJ_ID: &str = "01944444-1111-7222-8333-444444444444";
    const REC_ID: &str = "01944444-1111-7222-8333-555555555555";
    const FIELD_MRR_ID: &str = "01944444-aaaa-7bbb-8ccc-111111111111";
    const FIELD_TIER_ID: &str = "01944444-aaaa-7bbb-8ccc-222222222222";
    const FIELD_RENEWAL_ID: &str = "01944444-aaaa-7bbb-8ccc-333333333333";

    fn custom_schema() -> ObjectSchema {
        ObjectSchema {
            slug: "subscription".to_string(),
            kind: ObjectKind::Custom {
                object_id: OBJ_ID.to_string(),
            },
            fields: vec![
                FieldSchema {
                    slug: "display_name".to_string(),
                    field_type: FieldType::Text,
                    storage: FieldStorage::CoreColumn {
                        column: "display_name".to_string(),
                    },
                },
                FieldSchema {
                    slug: "created_at".to_string(),
                    field_type: FieldType::Timestamptz,
                    storage: FieldStorage::CoreColumn {
                        column: "created_at".to_string(),
                    },
                },
                FieldSchema {
                    slug: "mrr_cents".to_string(),
                    field_type: FieldType::Money,
                    storage: FieldStorage::IndexedCustom {
                        field_id: FIELD_MRR_ID.to_string(),
                    },
                },
                FieldSchema {
                    slug: "plan_tier".to_string(),
                    field_type: FieldType::Select,
                    storage: FieldStorage::IndexedCustom {
                        field_id: FIELD_TIER_ID.to_string(),
                    },
                },
                FieldSchema {
                    slug: "renewal_date".to_string(),
                    field_type: FieldType::Date,
                    storage: FieldStorage::IndexedCustom {
                        field_id: FIELD_RENEWAL_ID.to_string(),
                    },
                },
            ],
        }
    }

    fn standard_deal_schema() -> ObjectSchema {
        ObjectSchema {
            slug: "deal".to_string(),
            kind: ObjectKind::Standard {
                table: "crm_deals".to_string(),
            },
            fields: vec![
                FieldSchema {
                    slug: "amount_cents".to_string(),
                    field_type: FieldType::Money,
                    storage: FieldStorage::CoreColumn {
                        column: "amount_cents".to_string(),
                    },
                },
                FieldSchema {
                    slug: "close_date".to_string(),
                    field_type: FieldType::Date,
                    storage: FieldStorage::CoreColumn {
                        column: "close_date".to_string(),
                    },
                },
                FieldSchema {
                    slug: "created_at".to_string(),
                    field_type: FieldType::Timestamptz,
                    storage: FieldStorage::CoreColumn {
                        column: "created_at".to_string(),
                    },
                },
            ],
        }
    }

    #[test]
    fn custom_default_sort_selects_timestamps_and_canonical_sort_val() {
        let compiled = compile_view_query(&ViewQueryRequest {
            schema: custom_schema(),
            filter: None,
            sort: None,
            cursor: None,
            visibility: None,
            limit: 50,
        })
        .expect("default custom query compiles");

        assert!(compiled.sql.contains("r.created_at, r.updated_at"));
        assert!(
            compiled
                .sql
                .contains("AS _sort_val FROM public.crm_custom_records r")
        );
        assert!(
            compiled
                .sql
                .contains("ORDER BY r.created_at DESC, r.id DESC LIMIT $2::integer")
        );
    }

    #[test]
    fn standard_queries_always_emit_canonical_sort_val_and_nulls_last_on_explicit_sort() {
        let default_q = compile_view_query(&ViewQueryRequest {
            schema: standard_deal_schema(),
            filter: None,
            sort: None,
            cursor: None,
            visibility: None,
            limit: 50,
        })
        .expect("default standard query compiles");
        assert!(
            default_q
                .sql
                .contains("SELECT r.*, to_char(r.created_at AT TIME ZONE 'UTC'")
        );
        assert!(
            default_q
                .sql
                .contains("AS _sort_val FROM public.crm_deals r")
        );
        assert!(
            default_q
                .sql
                .contains("ORDER BY r.created_at DESC, r.id DESC LIMIT $1::integer")
        );

        let date_q = compile_view_query(&ViewQueryRequest {
            schema: standard_deal_schema(),
            filter: None,
            sort: Some(SortSpec {
                field: "close_date".to_string(),
                dir: SortDir::Asc,
            }),
            cursor: Some(CursorSpec {
                sort_value: json!("2027-06-30"),
                record_id: REC_ID.to_string(),
            }),
            visibility: None,
            limit: 25,
        })
        .expect("date sort with cursor compiles");
        assert!(
            date_q
                .sql
                .contains("to_char(r.close_date, 'YYYY-MM-DD') AS _sort_val")
        );
        assert!(
            date_q
                .sql
                .contains("ORDER BY r.close_date ASC NULLS LAST, r.id ASC")
        );
        assert!(date_q.sql.contains(
            "((r.close_date > $1::date) OR (r.close_date = $1::date AND r.id > $2::uuid) OR (r.close_date IS NULL))"
        ));
    }

    #[test]
    fn indexed_custom_sort_uses_left_join_nulls_last_and_supports_asc_desc_and_null_cursors() {
        let desc_non_null = compile_view_query(&ViewQueryRequest {
            schema: custom_schema(),
            filter: None,
            sort: Some(SortSpec {
                field: "mrr_cents".to_string(),
                dir: SortDir::Desc,
            }),
            cursor: Some(CursorSpec {
                sort_value: json!(50000),
                record_id: REC_ID.to_string(),
            }),
            visibility: None,
            limit: 50,
        })
        .expect("indexed custom DESC cursor compiles");

        assert!(
            desc_non_null
                .sql
                .contains("LEFT JOIN public.crm_field_index fi_sort")
        );
        assert!(!desc_non_null.sql.contains("fi_sort.val_num IS NOT NULL"));
        assert!(
            desc_non_null
                .sql
                .contains("r.created_at, r.updated_at, fi_sort.val_num AS _sort_val")
        );
        assert!(
            desc_non_null
                .sql
                .contains("ORDER BY fi_sort.val_num DESC NULLS LAST, r.id DESC")
        );
        assert!(desc_non_null.sql.contains(
            "((fi_sort.val_num < $3::numeric) OR (fi_sort.val_num = $3::numeric AND r.id < $4::uuid) OR (fi_sort.val_num IS NULL))"
        ));

        let asc_non_null = compile_view_query(&ViewQueryRequest {
            schema: custom_schema(),
            filter: None,
            sort: Some(SortSpec {
                field: "plan_tier".to_string(),
                dir: SortDir::Asc,
            }),
            cursor: Some(CursorSpec {
                sort_value: json!("growth"),
                record_id: REC_ID.to_string(),
            }),
            visibility: None,
            limit: 50,
        })
        .expect("indexed custom ASC cursor compiles");
        assert!(
            asc_non_null
                .sql
                .contains("ORDER BY fi_sort.val_text ASC NULLS LAST, r.id ASC")
        );
        assert!(asc_non_null.sql.contains(
            "((fi_sort.val_text > $3::text) OR (fi_sort.val_text = $3::text AND r.id > $4::uuid) OR (fi_sort.val_text IS NULL))"
        ));

        // Null cursor in DESC NULLS LAST tail
        let desc_null = compile_view_query(&ViewQueryRequest {
            schema: custom_schema(),
            filter: None,
            sort: Some(SortSpec {
                field: "mrr_cents".to_string(),
                dir: SortDir::Desc,
            }),
            cursor: Some(CursorSpec {
                sort_value: Value::Null,
                record_id: REC_ID.to_string(),
            }),
            visibility: None,
            limit: 50,
        })
        .expect("indexed custom DESC null cursor compiles");
        assert!(
            desc_null
                .sql
                .contains("(fi_sort.val_num IS NULL AND r.id < $3::uuid)")
        );
        assert_eq!(desc_null.params.len(), 4);

        // Null cursor in ASC NULLS LAST tail
        let asc_null = compile_view_query(&ViewQueryRequest {
            schema: custom_schema(),
            filter: None,
            sort: Some(SortSpec {
                field: "mrr_cents".to_string(),
                dir: SortDir::Asc,
            }),
            cursor: Some(CursorSpec {
                sort_value: Value::Null,
                record_id: REC_ID.to_string(),
            }),
            visibility: None,
            limit: 50,
        })
        .expect("indexed custom ASC null cursor compiles");
        assert!(
            asc_null
                .sql
                .contains("(fi_sort.val_num IS NULL AND r.id > $3::uuid)")
        );
        assert_eq!(asc_null.params.len(), 4);

        // High-precision decimal string cursor accepted for numeric/money; garbage rejected
        assert!(
            compile_view_query(&ViewQueryRequest {
                schema: custom_schema(),
                filter: None,
                sort: Some(SortSpec {
                    field: "mrr_cents".to_string(),
                    dir: SortDir::Desc,
                }),
                cursor: Some(CursorSpec {
                    sort_value: json!("99999999999999999999.123456"),
                    record_id: REC_ID.to_string(),
                }),
                visibility: None,
                limit: 50,
            })
            .is_ok()
        );
        assert!(matches!(
            compile_view_query(&ViewQueryRequest {
                schema: custom_schema(),
                filter: None,
                sort: Some(SortSpec {
                    field: "mrr_cents".to_string(),
                    dir: SortDir::Desc,
                }),
                cursor: Some(CursorSpec {
                    sort_value: json!("12; DROP TABLE crm_deals"),
                    record_id: REC_ID.to_string(),
                }),
                visibility: None,
                limit: 50,
            }),
            Err(QueryError::InvalidValue { .. })
        ));
    }

    #[test]
    fn custom_core_column_sort_emits_sort_val_and_nulls_last() {
        let compiled = compile_view_query(&ViewQueryRequest {
            schema: custom_schema(),
            filter: None,
            sort: Some(SortSpec {
                field: "display_name".to_string(),
                dir: SortDir::Asc,
            }),
            cursor: Some(CursorSpec {
                sort_value: json!("Acme"),
                record_id: REC_ID.to_string(),
            }),
            visibility: None,
            limit: 50,
        })
        .expect("custom core sort compiles");
        assert!(
            compiled
                .sql
                .contains("r.created_at, r.updated_at, r.display_name AS _sort_val")
        );
        assert!(
            compiled
                .sql
                .contains("ORDER BY r.display_name ASC NULLS LAST, r.id ASC")
        );
        assert!(compiled.sql.contains(
            "((r.display_name > $2::text) OR (r.display_name = $2::text AND r.id > $3::uuid) OR (r.display_name IS NULL))"
        ));
    }
}
