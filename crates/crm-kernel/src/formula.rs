use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

const MAX_EXPR_DEPTH: usize = 24;
const MAX_EXPR_TOKENS: usize = 160;

#[derive(Debug, Error, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "code", content = "message")]
pub enum FormulaError {
    #[error("formula parse error: {0}")]
    Parse(String),
    #[error("formula complexity exceeded: {0}")]
    Complexity(String),
    #[error("division by zero")]
    DivisionByZero,
    #[error("unknown function '{0}'")]
    UnknownFunction(String),
    #[error("invalid argument count for '{0}'")]
    InvalidArity(String),
    #[error("type error: {0}")]
    TypeError(String),
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Ident(String),
    Bool(bool),
    Null,
    Plus,
    Minus,
    Star,
    Slash,
    LParen,
    RParen,
    Comma,
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    And,
    Or,
    Not,
}

fn tokenize(input: &str) -> Result<Vec<Tok>, FormulaError> {
    let bytes = input.as_bytes();
    let mut i = 0;
    let mut toks = Vec::new();
    while i < bytes.len() {
        if toks.len() >= MAX_EXPR_TOKENS {
            return Err(FormulaError::Complexity("max tokens exceeded".to_string()));
        }
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        match b {
            b'+' => {
                toks.push(Tok::Plus);
                i += 1;
            }
            b'-' => {
                toks.push(Tok::Minus);
                i += 1;
            }
            b'*' => {
                toks.push(Tok::Star);
                i += 1;
            }
            b'/' => {
                toks.push(Tok::Slash);
                i += 1;
            }
            b'(' => {
                toks.push(Tok::LParen);
                i += 1;
            }
            b')' => {
                toks.push(Tok::RParen);
                i += 1;
            }
            b',' => {
                toks.push(Tok::Comma);
                i += 1;
            }
            b'=' if i + 1 < bytes.len() && bytes[i + 1] == b'=' => {
                toks.push(Tok::Eq);
                i += 2;
            }
            b'!' if i + 1 < bytes.len() && bytes[i + 1] == b'=' => {
                toks.push(Tok::Neq);
                i += 2;
            }
            b'!' => {
                toks.push(Tok::Not);
                i += 1;
            }
            b'&' if i + 1 < bytes.len() && bytes[i + 1] == b'&' => {
                toks.push(Tok::And);
                i += 2;
            }
            b'|' if i + 1 < bytes.len() && bytes[i + 1] == b'|' => {
                toks.push(Tok::Or);
                i += 2;
            }
            b'>' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'=' {
                    toks.push(Tok::Gte);
                    i += 2;
                } else {
                    toks.push(Tok::Gt);
                    i += 1;
                }
            }
            b'<' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'=' {
                    toks.push(Tok::Lte);
                    i += 2;
                } else {
                    toks.push(Tok::Lt);
                    i += 1;
                }
            }
            b'\'' | b'"' => {
                let quote = b as char;
                i += 1;
                let mut s = String::new();
                let mut closed = false;
                let mut chars = input[i..].char_indices();
                while let Some((off, ch)) = chars.next() {
                    if ch == quote {
                        i += off + ch.len_utf8();
                        closed = true;
                        break;
                    }
                    if ch == '\\' {
                        if let Some((_, esc)) = chars.next() {
                            s.push(esc);
                        } else {
                            return Err(FormulaError::Parse("unterminated string".to_string()));
                        }
                    } else {
                        s.push(ch);
                    }
                }
                if !closed {
                    return Err(FormulaError::Parse("unterminated string".to_string()));
                }
                toks.push(Tok::Str(s));
            }
            b'0'..=b'9' => {
                let start = i;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                let num: f64 = input[start..i].parse().map_err(|_| {
                    FormulaError::Parse(format!("bad number '{}'", &input[start..i]))
                })?;
                toks.push(Tok::Num(num));
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.')
                {
                    i += 1;
                }
                let word = &input[start..i];
                match word {
                    "true" => toks.push(Tok::Bool(true)),
                    "false" => toks.push(Tok::Bool(false)),
                    "null" => toks.push(Tok::Null),
                    "and" => toks.push(Tok::And),
                    "or" => toks.push(Tok::Or),
                    "not" => toks.push(Tok::Not),
                    _ => toks.push(Tok::Ident(word.to_string())),
                }
            }
            _ => {
                let ch = input[i..].chars().next().unwrap_or(b as char);
                return Err(FormulaError::Parse(format!("unexpected char '{ch}'")));
            }
        }
    }
    Ok(toks)
}

#[derive(Debug, Clone)]
enum FVal {
    Num(f64),
    Str(String),
    Bool(bool),
    Null,
}

impl FVal {
    fn as_num(&self) -> Result<f64, FormulaError> {
        match self {
            FVal::Num(n) => Ok(*n),
            _ => Err(FormulaError::TypeError("expected number".to_string())),
        }
    }
    fn as_bool(&self) -> Result<bool, FormulaError> {
        match self {
            FVal::Bool(b) => Ok(*b),
            _ => Err(FormulaError::TypeError("expected boolean".to_string())),
        }
    }
    fn as_str(&self) -> Result<&str, FormulaError> {
        match self {
            FVal::Str(s) => Ok(s.as_str()),
            _ => Err(FormulaError::TypeError("expected string".to_string())),
        }
    }
    fn into_json(self) -> Value {
        match self {
            FVal::Null => Value::Null,
            FVal::Bool(b) => Value::Bool(b),
            FVal::Str(s) => Value::String(s),
            FVal::Num(n) => {
                if n.fract() == 0.0 && n.abs() < (i64::MAX as f64) {
                    Value::Number((n as i64).into())
                } else {
                    serde_json::Number::from_f64(n)
                        .map(Value::Number)
                        .unwrap_or(Value::Null)
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnaryOp {
    Neg,
    Not,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BinaryOp {
    Or,
    And,
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Add,
    Sub,
    Mul,
    Div,
}

#[derive(Debug, Clone)]
enum Expr {
    Num(f64),
    Str(String),
    Bool(bool),
    Null,
    Path(String),
    Unary {
        op: UnaryOp,
        expr: Box<Expr>,
    },
    Binary {
        op: BinaryOp,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    Call {
        name: String,
        args: Vec<Expr>,
    },
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn parse_or(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_EXPR_DEPTH {
            return Err(FormulaError::Complexity("max depth exceeded".to_string()));
        }
        let mut left = self.parse_and(depth + 1)?;
        while matches!(self.peek(), Some(Tok::Or)) {
            self.pos += 1;
            let right = self.parse_and(depth + 1)?;
            left = Expr::Binary {
                op: BinaryOp::Or,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_and(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        let mut left = self.parse_cmp(depth + 1)?;
        while matches!(self.peek(), Some(Tok::And)) {
            self.pos += 1;
            let right = self.parse_cmp(depth + 1)?;
            left = Expr::Binary {
                op: BinaryOp::And,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_cmp(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_EXPR_DEPTH {
            return Err(FormulaError::Complexity("max depth exceeded".to_string()));
        }
        let left = self.parse_add(depth + 1)?;
        let Some(op) = self.peek().cloned() else {
            return Ok(left);
        };
        let bin_op = match op {
            Tok::Eq => Some(BinaryOp::Eq),
            Tok::Neq => Some(BinaryOp::Neq),
            Tok::Gt => Some(BinaryOp::Gt),
            Tok::Gte => Some(BinaryOp::Gte),
            Tok::Lt => Some(BinaryOp::Lt),
            Tok::Lte => Some(BinaryOp::Lte),
            _ => None,
        };
        if let Some(bin_op) = bin_op {
            self.pos += 1;
            let right = self.parse_add(depth + 1)?;
            Ok(Expr::Binary {
                op: bin_op,
                left: Box::new(left),
                right: Box::new(right),
            })
        } else {
            Ok(left)
        }
    }

    fn parse_add(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        let mut left = self.parse_mul(depth + 1)?;
        while let Some(op @ (Tok::Plus | Tok::Minus)) = self.peek().cloned() {
            self.pos += 1;
            let right = self.parse_mul(depth + 1)?;
            left = Expr::Binary {
                op: if op == Tok::Plus {
                    BinaryOp::Add
                } else {
                    BinaryOp::Sub
                },
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_mul(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        let mut left = self.parse_unary(depth + 1)?;
        while let Some(op @ (Tok::Star | Tok::Slash)) = self.peek().cloned() {
            self.pos += 1;
            let right = self.parse_unary(depth + 1)?;
            left = Expr::Binary {
                op: if op == Tok::Star {
                    BinaryOp::Mul
                } else {
                    BinaryOp::Div
                },
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_unary(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_EXPR_DEPTH {
            return Err(FormulaError::Complexity("max depth exceeded".to_string()));
        }
        match self.peek() {
            Some(Tok::Minus) => {
                self.pos += 1;
                let expr = self.parse_unary(depth + 1)?;
                Ok(Expr::Unary {
                    op: UnaryOp::Neg,
                    expr: Box::new(expr),
                })
            }
            Some(Tok::Not) => {
                self.pos += 1;
                let expr = self.parse_unary(depth + 1)?;
                Ok(Expr::Unary {
                    op: UnaryOp::Not,
                    expr: Box::new(expr),
                })
            }
            _ => self.parse_primary(depth + 1),
        }
    }

    fn parse_primary(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_EXPR_DEPTH {
            return Err(FormulaError::Complexity("max depth exceeded".to_string()));
        }
        let Some(tok) = self.peek().cloned() else {
            return Err(FormulaError::Parse(
                "unexpected end of expression".to_string(),
            ));
        };
        self.pos += 1;
        match tok {
            Tok::Num(n) => Ok(Expr::Num(n)),
            Tok::Str(s) => Ok(Expr::Str(s)),
            Tok::Bool(b) => Ok(Expr::Bool(b)),
            Tok::Null => Ok(Expr::Null),
            Tok::LParen => {
                let expr = self.parse_or(depth + 1)?;
                if self.peek() != Some(&Tok::RParen) {
                    return Err(FormulaError::Parse("expected ')'".to_string()));
                }
                self.pos += 1;
                Ok(expr)
            }
            Tok::Ident(name) => {
                if self.peek() == Some(&Tok::LParen) {
                    self.pos += 1;
                    let mut args = Vec::new();
                    if self.peek() != Some(&Tok::RParen) {
                        loop {
                            args.push(self.parse_or(depth + 1)?);
                            if self.peek() == Some(&Tok::Comma) {
                                self.pos += 1;
                            } else {
                                break;
                            }
                        }
                    }
                    if self.peek() != Some(&Tok::RParen) {
                        return Err(FormulaError::Parse("expected ')' after args".to_string()));
                    }
                    self.pos += 1;
                    Ok(Expr::Call { name, args })
                } else {
                    Ok(Expr::Path(name))
                }
            }
            _ => Err(FormulaError::Parse(format!("unexpected token {tok:?}"))),
        }
    }
}

struct Evaluator<'a> {
    ctx: &'a Map<String, Value>,
    link_roles: &'a [String],
}

impl<'a> Evaluator<'a> {
    fn resolve_path(&self, path: &str) -> Result<FVal, FormulaError> {
        let mut cur: Option<&Value> = None;
        for (idx, seg) in path.split('.').enumerate() {
            if matches!(seg, "__proto__" | "constructor" | "prototype") {
                return Err(FormulaError::Parse(format!("blocked key '{seg}'")));
            }
            cur = if idx == 0 {
                self.ctx.get(seg)
            } else {
                cur.and_then(|v| v.as_object()).and_then(|m| m.get(seg))
            };
        }
        Ok(match cur {
            None | Some(Value::Null) => FVal::Null,
            Some(Value::Bool(b)) => FVal::Bool(*b),
            Some(Value::String(s)) => FVal::Str(s.clone()),
            Some(Value::Number(n)) => FVal::Num(n.as_f64().unwrap_or(0.0)),
            Some(_) => {
                return Err(FormulaError::TypeError(format!(
                    "non-scalar field '{path}'"
                )));
            }
        })
    }

    fn eval(&self, expr: &Expr) -> Result<FVal, FormulaError> {
        match expr {
            Expr::Num(n) => Ok(FVal::Num(*n)),
            Expr::Str(s) => Ok(FVal::Str(s.clone())),
            Expr::Bool(b) => Ok(FVal::Bool(*b)),
            Expr::Null => Ok(FVal::Null),
            Expr::Path(path) => self.resolve_path(path),
            Expr::Unary { op, expr } => match op {
                UnaryOp::Neg => Ok(FVal::Num(-self.eval(expr)?.as_num()?)),
                UnaryOp::Not => Ok(FVal::Bool(!self.eval(expr)?.as_bool()?)),
            },
            Expr::Binary { op, left, right } => match op {
                BinaryOp::Or => {
                    if self.eval(left)?.as_bool()? {
                        return Ok(FVal::Bool(true));
                    }
                    Ok(FVal::Bool(self.eval(right)?.as_bool()?))
                }
                BinaryOp::And => {
                    if !self.eval(left)?.as_bool()? {
                        return Ok(FVal::Bool(false));
                    }
                    Ok(FVal::Bool(self.eval(right)?.as_bool()?))
                }
                BinaryOp::Eq
                | BinaryOp::Neq
                | BinaryOp::Gt
                | BinaryOp::Gte
                | BinaryOp::Lt
                | BinaryOp::Lte => {
                    let lval = self.eval(left)?;
                    let rval = self.eval(right)?;
                    let res = match (&lval, &rval, op) {
                        (FVal::Num(a), FVal::Num(b), BinaryOp::Eq) => (a - b).abs() < 1e-9,
                        (FVal::Num(a), FVal::Num(b), BinaryOp::Neq) => (a - b).abs() >= 1e-9,
                        (FVal::Num(a), FVal::Num(b), BinaryOp::Gt) => a > b,
                        (FVal::Num(a), FVal::Num(b), BinaryOp::Gte) => a >= b,
                        (FVal::Num(a), FVal::Num(b), BinaryOp::Lt) => a < b,
                        (FVal::Num(a), FVal::Num(b), BinaryOp::Lte) => a <= b,
                        (FVal::Str(a), FVal::Str(b), BinaryOp::Eq) => a == b,
                        (FVal::Str(a), FVal::Str(b), BinaryOp::Neq) => a != b,
                        (FVal::Bool(a), FVal::Bool(b), BinaryOp::Eq) => a == b,
                        (FVal::Bool(a), FVal::Bool(b), BinaryOp::Neq) => a != b,
                        (FVal::Null, FVal::Null, BinaryOp::Eq) => true,
                        (FVal::Null, _, BinaryOp::Eq) | (_, FVal::Null, BinaryOp::Eq) => false,
                        (FVal::Null, FVal::Null, BinaryOp::Neq) => false,
                        (FVal::Null, _, BinaryOp::Neq) | (_, FVal::Null, BinaryOp::Neq) => true,
                        _ => {
                            return Err(FormulaError::TypeError(
                                "incompatible comparison".to_string(),
                            ));
                        }
                    };
                    Ok(FVal::Bool(res))
                }
                BinaryOp::Add => Ok(FVal::Num(
                    self.eval(left)?.as_num()? + self.eval(right)?.as_num()?,
                )),
                BinaryOp::Sub => Ok(FVal::Num(
                    self.eval(left)?.as_num()? - self.eval(right)?.as_num()?,
                )),
                BinaryOp::Mul => Ok(FVal::Num(
                    self.eval(left)?.as_num()? * self.eval(right)?.as_num()?,
                )),
                BinaryOp::Div => {
                    let a = self.eval(left)?.as_num()?;
                    let b = self.eval(right)?.as_num()?;
                    if b == 0.0 {
                        return Err(FormulaError::DivisionByZero);
                    }
                    Ok(FVal::Num(a / b))
                }
            },
            Expr::Call { name, args } => self.eval_call(name, args),
        }
    }

    fn eval_call(&self, name: &str, args: &[Expr]) -> Result<FVal, FormulaError> {
        if name == "if" {
            if args.len() != 3 {
                return Err(FormulaError::InvalidArity("if".to_string()));
            }
            return if self.eval(&args[0])?.as_bool()? {
                self.eval(&args[1])
            } else {
                self.eval(&args[2])
            };
        }

        let mut evaluated = Vec::with_capacity(args.len());
        for arg in args {
            evaluated.push(self.eval(arg)?);
        }
        self.eval_fn(name, evaluated)
    }

    fn eval_fn(&self, name: &str, args: Vec<FVal>) -> Result<FVal, FormulaError> {
        match name {
            "coalesce" => {
                if args.is_empty() {
                    return Err(FormulaError::InvalidArity("coalesce".to_string()));
                }
                for a in args {
                    if !matches!(a, FVal::Null) {
                        return Ok(a);
                    }
                }
                Ok(FVal::Null)
            }
            "round" => {
                if args.len() != 1 {
                    return Err(FormulaError::InvalidArity("round".to_string()));
                }
                Ok(FVal::Num(args[0].as_num()?.round()))
            }
            "min" => {
                if args.len() != 2 {
                    return Err(FormulaError::InvalidArity("min".to_string()));
                }
                Ok(FVal::Num(args[0].as_num()?.min(args[1].as_num()?)))
            }
            "max" => {
                if args.len() != 2 {
                    return Err(FormulaError::InvalidArity("max".to_string()));
                }
                Ok(FVal::Num(args[0].as_num()?.max(args[1].as_num()?)))
            }
            "abs" => {
                if args.len() != 1 {
                    return Err(FormulaError::InvalidArity("abs".to_string()));
                }
                Ok(FVal::Num(args[0].as_num()?.abs()))
            }
            "is_empty" => {
                if args.len() != 1 {
                    return Err(FormulaError::InvalidArity("is_empty".to_string()));
                }
                Ok(FVal::Bool(match &args[0] {
                    FVal::Null => true,
                    FVal::Str(s) => s.trim().is_empty(),
                    _ => false,
                }))
            }
            "len" => {
                if args.len() != 1 {
                    return Err(FormulaError::InvalidArity("len".to_string()));
                }
                Ok(FVal::Num(match &args[0] {
                    FVal::Null => 0.0,
                    FVal::Str(s) => s.chars().count() as f64,
                    _ => return Err(FormulaError::TypeError("len expects string".to_string())),
                }))
            }
            "has_link_role" => {
                if args.len() != 1 {
                    return Err(FormulaError::InvalidArity("has_link_role".to_string()));
                }
                let role = args[0].as_str()?;
                Ok(FVal::Bool(self.link_roles.iter().any(|r| r == role)))
            }
            _ => Err(FormulaError::UnknownFunction(name.to_string())),
        }
    }
}

pub fn eval_formula(expr: &str, ctx: &Map<String, Value>) -> Result<Value, FormulaError> {
    eval_formula_with_links(expr, ctx, &[])
}

pub fn eval_formula_with_links(
    expr: &str,
    ctx: &Map<String, Value>,
    link_roles: &[String],
) -> Result<Value, FormulaError> {
    let toks = tokenize(expr)?;
    let mut parser = Parser { toks, pos: 0 };
    let ast = parser.parse_or(0)?;
    if parser.pos != parser.toks.len() {
        return Err(FormulaError::Parse("trailing tokens".to_string()));
    }
    let evaluator = Evaluator { ctx, link_roles };
    Ok(evaluator.eval(&ast)?.into_json())
}

// ============================================================================
// VALIDATION RULES & STAGE-GATE BLUEPRINTS (Salesforce + Zoho Blueprints)
// ============================================================================

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ValidationRuleSpec {
    pub id: String,
    pub field: Option<String>,
    pub expr: String,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct StageGateSpec {
    #[serde(default)]
    pub required_fields: Vec<String>,
    #[serde(default)]
    pub required_link_roles: Vec<String>,
    #[serde(default)]
    pub rules: Vec<ValidationRuleSpec>,
    #[serde(default)]
    pub requires_approval: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct StageGateEvalRequest {
    pub gate: StageGateSpec,
    pub record: Map<String, Value>,
    #[serde(default)]
    pub link_roles: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct GateViolation {
    pub code: String,
    pub field: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct StageGateEvalResult {
    pub allowed: bool,
    pub requires_approval: bool,
    pub violations: Vec<GateViolation>,
}

fn resolve_dot_value<'a>(map: &'a Map<String, Value>, path: &str) -> Option<&'a Value> {
    let mut cur: Option<&Value> = None;
    for (i, seg) in path.split('.').enumerate() {
        cur = if i == 0 {
            map.get(seg)
        } else {
            cur.and_then(|v| v.as_object()).and_then(|m| m.get(seg))
        };
    }
    cur
}

pub fn evaluate_stage_gate(req: &StageGateEvalRequest) -> StageGateEvalResult {
    let mut violations = Vec::new();

    for field in &req.gate.required_fields {
        let missing = match resolve_dot_value(&req.record, field) {
            None | Some(Value::Null) => true,
            Some(Value::String(s)) => s.trim().is_empty(),
            _ => false,
        };
        if missing {
            violations.push(GateViolation {
                code: "REQUIRED_FIELD".to_string(),
                field: Some(field.clone()),
                message: format!("field '{field}' is required for this stage"),
            });
        }
    }

    for role in &req.gate.required_link_roles {
        if !req.link_roles.iter().any(|r| r == role) {
            violations.push(GateViolation {
                code: "REQUIRED_LINK_ROLE".to_string(),
                field: None,
                message: format!("linked record with role '{role}' is required"),
            });
        }
    }

    for rule in &req.gate.rules {
        match eval_formula_with_links(&rule.expr, &req.record, &req.link_roles) {
            Ok(Value::Bool(true)) => {}
            Ok(Value::Bool(false)) => {
                violations.push(GateViolation {
                    code: format!("RULE_FAILED:{}", rule.id),
                    field: rule.field.clone(),
                    message: rule.message.clone(),
                });
            }
            Ok(_) => {
                violations.push(GateViolation {
                    code: format!("RULE_NON_BOOLEAN:{}", rule.id),
                    field: rule.field.clone(),
                    message: format!("validation rule '{}' did not evaluate to boolean", rule.id),
                });
            }
            Err(e) => {
                violations.push(GateViolation {
                    code: format!("RULE_ERROR:{}", rule.id),
                    field: rule.field.clone(),
                    message: format!("validation rule '{}' failed: {e}", rule.id),
                });
            }
        }
    }

    StageGateEvalResult {
        allowed: violations.is_empty(),
        requires_approval: req.gate.requires_approval,
        violations,
    }
}
