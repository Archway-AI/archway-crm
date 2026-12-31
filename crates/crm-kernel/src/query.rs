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

                let (sort_expr, dir_sql, cast, sort_field) = if let Some(sort) = &req.sort {
                    let f = compiler.lookup_field(&sort.field)?;
                    let col = match &f.storage {
                        FieldStorage::CoreColumn { column } => compiler.check_core_col(column)?,
                        _ => return Err(QueryError::UnindexedSortField(f.slug.clone())),
                    };
                    let d = match sort.dir {
                        SortDir::Asc => "ASC",
                        SortDir::Desc => "DESC",
                    };
                    (format!("r.{col}"), d, f.field_type.pg_cast(), f)
                } else {
                    (
                        "r.created_at".to_string(),
                        "DESC",
                        "timestamptz",
                        &default_sort_field,
                    )
                };

                (
                    safe_table,
                    format!("SELECT r.* FROM public.{safe_table} r"),
                    format!("ORDER BY {sort_expr} {dir_sql}, r.id {dir_sql}"),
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
                            where_clauses.push(
                                "fi_sort.org_id = current_setting('app.org_id', true)".to_string(),
                            );
                            where_clauses.push(format!("fi_sort.object_id = ${p_obj}::uuid"));
                            where_clauses.push(format!("fi_sort.field_id = ${p_sfid}::uuid"));
                            where_clauses.push(format!("fi_sort.{col} IS NOT NULL"));
                            where_clauses.push("r.archived_at IS NULL".to_string());
                            (
                                "crm_custom_records",
                                format!(
                                    "SELECT r.id, r.display_name, r.owner_id, r.team_id, r.visibility_scope, r.values_json, fi_sort.{col} AS _sort_val FROM public.crm_field_index fi_sort JOIN public.crm_custom_records r ON r.org_id = fi_sort.org_id AND r.object_id = fi_sort.object_id AND r.id = fi_sort.record_id"
                                ),
                                format!("ORDER BY fi_sort.{col} {d}, fi_sort.record_id {d}"),
                                (format!("fi_sort.{col}"), d),
                                if f.field_type.pg_cast() == "date" {
                                    "timestamptz"
                                } else {
                                    f.field_type.pg_cast()
                                },
                                f,
                            )
                        }
                        FieldStorage::CoreColumn { column } => {
                            let safe_col = compiler.check_core_col(column)?;
                            where_clauses
                                .push("r.org_id = current_setting('app.org_id', true)".to_string());
                            where_clauses.push(format!("r.object_id = ${p_obj}::uuid"));
                            where_clauses.push("r.archived_at IS NULL".to_string());
                            (
                                "crm_custom_records",
                                "SELECT r.id, r.display_name, r.owner_id, r.team_id, r.visibility_scope, r.values_json FROM public.crm_custom_records r".to_string(),
                                format!("ORDER BY r.{safe_col} {d}, r.id {d}"),
                                (format!("r.{safe_col}"), d),
                                f.field_type.pg_cast(),
                                f,
                            )
                        }
                        FieldStorage::JsonbCustom => {
                            return Err(QueryError::UnindexedSortField(f.slug.clone()));
                        }
                    }
                } else {
                    where_clauses
                        .push("r.org_id = current_setting('app.org_id', true)".to_string());
                    where_clauses.push(format!("r.object_id = ${p_obj}::uuid"));
                    where_clauses.push("r.archived_at IS NULL".to_string());
                    (
                        "crm_custom_records",
                        "SELECT r.id, r.display_name, r.owner_id, r.team_id, r.visibility_scope, r.values_json FROM public.crm_custom_records r".to_string(),
                        "ORDER BY r.created_at DESC, r.id DESC".to_string(),
                        ("r.created_at".to_string(), "DESC"),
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
        check_value_type(sort_field, &cursor.sort_value)?;
        let cmp = if sort_expr_for_cursor.1 == "DESC" {
            "<"
        } else {
            ">"
        };
        let id_expr = if sort_expr_for_cursor.0.starts_with("fi_sort.") {
            "fi_sort.record_id"
        } else {
            "r.id"
        };
        let p_sv = compiler.push_param(cursor.sort_value.clone());
        let p_id = compiler.push_param(Value::String(cursor.record_id.clone()));
        where_clauses.push(format!(
            "({}, {id_expr}) {cmp} (${p_sv}::{sort_cast}, ${p_id}::uuid)",
            sort_expr_for_cursor.0
        ));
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
