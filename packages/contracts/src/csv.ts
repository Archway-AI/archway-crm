import {
  extractContactEmailIdentitiesFromRow,
  isConsentImportColumn,
  isExcludedOrAmbiguousEmailColumn,
  isOwnerAttributionEmailColumn,
  isRecognizedEmailColumn,
  parseImportDate,
  resolveConsentEntries,
  type MigrationDateFormat,
} from './importers.js';
import {
  normalizeIsoCurrency,
  parseCanonicalMoney,
} from './money.js';

export interface ParsedCsvCellEntry {
  columnIndex: number;
  rawHeader: string;
  normalizedHeader: string;
  targetField: string;
  value: string;
}

export interface NormalizedHeaderCollision {
  normalizedHeader: string;
  rawHeaders: string[];
  columnIndices: number[];
  warning: string;
}

export class CsvMalformedError extends Error {
  readonly code = 'MALFORMED_CSV';
  readonly line: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, line: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CsvMalformedError';
    this.line = line;
    this.details = details;
  }
}

export interface CsvParseRowError {
  rowIndex: number;
  /** Physical 1-based data row number (row 1 = first data row after header). */
  sourceRowNumber?: number;
  line?: number;
  code?: string;
  column: string;
  value: string;
  message: string;
}

export interface ParsedCsvResult {
  headers: string[];
  rawHeaders: string[];
  rows: Record<string, unknown>[];
  rawRows: ParsedCsvCellEntry[][];
  /** Physical 1-based data row number parallel to `rows`. */
  rowSourceNumbers: number[];
  /** Physical 1-based file line number parallel to `rows`. */
  rowLineNumbers: number[];
  rawRowCount: number;
  headerCollisions: NormalizedHeaderCollision[];
  warnings: string[];
  errors: CsvParseRowError[];
  fatalError?: CsvMalformedError;
}

const DEFAULT_COLUMN_ALIASES: Record<string, Record<string, string>> = {
  company: {
    name: 'name',
    company: 'name',
    company_name: 'name',
    account: 'name',
    account_name: 'name',
    domain: 'domain_norm',
    domain_norm: 'domain_norm',
    website: 'domain_norm',
    url: 'domain_norm',
    industry: 'industry',
    arr: 'arr_cents',
    customer_arr: 'arr_cents',
    contracted_arr: 'arr_cents',
    arr_cents: 'arr_cents',
    annual_revenue: 'annual_revenue_cents',
    annualrevenue: 'annual_revenue_cents',
    estimated_annual_revenue: 'annual_revenue_cents',
    estimated_arr: 'estimated_arr_cents',
    estimated_arr_usd: 'estimated_arr_cents',
    currency: 'currency',
    company_currency: 'currency',
    company_currency_code: 'currency',
    hs_company_currency_code: 'currency',
    owner: 'owner_id',
    owner_id: 'owner_id',
    stage: 'lifecycle_stage',
    lifecycle_stage: 'lifecycle_stage',
    lifecyclestage: 'lifecycle_stage',
  },
  person: {
    first_name: 'first_name',
    firstname: 'first_name',
    first: 'first_name',
    last_name: 'last_name',
    lastname: 'last_name',
    last: 'last_name',
    email: 'primary_email_norm',
    work_email: 'primary_email_norm',
    work_email_address: 'primary_email_norm',
    email_address: 'primary_email_norm',
    primary_email: 'primary_email_norm',
    primary_email_address: 'primary_email_norm',
    primary_email_norm: 'primary_email_norm',
    title: 'title',
    job_title: 'title',
    jobtitle: 'title',
    role: 'title',
    owner: 'owner_id',
    owner_id: 'owner_id',
    relationship_score: 'relationship_score',
  },
  deal: {
    title: 'title',
    deal: 'title',
    deal_name: 'title',
    dealname: 'title',
    opportunity_name: 'title',
    opportunityname: 'title',
    name: 'title',
    pipeline: 'pipeline_slug',
    pipeline_slug: 'pipeline_slug',
    stage: 'stage_slug',
    deal_stage: 'stage_slug',
    dealstage: 'stage_slug',
    stagename: 'stage_slug',
    stage_slug: 'stage_slug',
    amount: 'amount_cents',
    deal_value: 'amount_cents',
    estimated_value: 'amount_cents',
    deal_amount: 'amount_cents',
    value: 'amount_cents',
    amount_cents: 'amount_cents',
    currency: 'currency',
    deal_currency: 'currency',
    deal_currency_code: 'currency',
    hs_deal_currency_code: 'currency',
    close_date: 'close_date',
    closedate: 'close_date',
    expected_close_date: 'close_date',
    owner: 'owner_id',
    owner_id: 'owner_id',
    external_id: 'external_id',
    hs_object_id: 'external_id',
    record_id: 'external_id',
    deal_id: 'external_id',
    opportunity_id: 'external_id',
  },
  quote: {
    title: 'title',
    deal_id: 'deal_id',
    version_num: 'version_num',
    status: 'status',
    total: 'total_cents',
    total_cents: 'total_cents',
    currency: 'currency',
    expires_at: 'expires_at',
  },
};

export interface ParsedCsvPhysicalRow {
  line: number;
  cells: string[];
}

export interface StrictCsvMatrixResult {
  rows: ParsedCsvPhysicalRow[];
  fatalError?: CsvMalformedError;
}

/**
 * Strict RFC-4180 CSV parser shared across generic CSV imports, incumbent CRM migrations,
 * and UI previews. Rejects unterminated quoted fields, trailing characters after closing
 * quotes (e.g. `"Quoted"junk`), and unescaped quotes inside unquoted fields.
 */
export function parseStrictCsvMatrix(rawText: string): StrictCsvMatrixResult {
  const text = rawText.replace(/^\uFEFF/, '');
  const rows: ParsedCsvPhysicalRow[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let quoteClosed = false;
  let lineNum = 1;
  let rowStartLine = 1;
  let rowHasContent = false;
  let quoteStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          quoteClosed = true;
        }
      } else {
        if (ch === '\r') {
          if (text[i + 1] === '\n') {
            field += '\r\n';
            i += 1;
          } else {
            field += '\r';
          }
          lineNum += 1;
        } else {
          if (ch === '\n') lineNum += 1;
          field += ch;
        }
      }
      continue;
    }

    if (quoteClosed) {
      if (ch === ',') {
        row.push(field);
        field = '';
        quoteClosed = false;
        continue;
      }
      if (ch === '\r') {
        if (text[i + 1] === '\n') i += 1;
        row.push(field);
        if (row.some((c) => c.length > 0)) {
          rows.push({ line: rowStartLine, cells: row });
        }
        row = [];
        field = '';
        rowHasContent = false;
        quoteClosed = false;
        lineNum += 1;
        continue;
      }
      if (ch === '\n') {
        row.push(field);
        if (row.some((c) => c.length > 0)) {
          rows.push({ line: rowStartLine, cells: row });
        }
        row = [];
        field = '';
        rowHasContent = false;
        quoteClosed = false;
        lineNum += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        continue;
      }
      const message = `Malformed CSV on line ${lineNum}: unexpected character "${ch}" after closing quote`;
      return {
        rows: rows.length > 0 ? [rows[0]!] : [],
        fatalError: new CsvMalformedError(message, lineNum, {
          kind: 'trailing_chars_after_quote',
          line: lineNum,
          character: ch,
        }),
      };
    }

    if (!rowHasContent && ch !== '\r' && ch !== '\n') {
      rowStartLine = lineNum;
      rowHasContent = true;
    }

    if (ch === '"') {
      if (field.trim().length === 0) {
        field = '';
        inQuotes = true;
        quoteStartLine = lineNum;
      } else {
        const message = `Malformed CSV on line ${lineNum}: unexpected quote inside unquoted field`;
        return {
          rows: rows.length > 0 ? [rows[0]!] : [],
          fatalError: new CsvMalformedError(message, lineNum, {
            kind: 'unescaped_quote_in_field',
            line: lineNum,
          }),
        };
      }
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) {
        rows.push({ line: rowStartLine, cells: row });
      }
      row = [];
      field = '';
      rowHasContent = false;
      lineNum += 1;
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) {
        rows.push({ line: rowStartLine, cells: row });
      }
      row = [];
      field = '';
      rowHasContent = false;
      lineNum += 1;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    const message = `Malformed CSV: unterminated quoted field starting on line ${quoteStartLine}`;
    return {
      rows: rows.length > 0 ? [rows[0]!] : [],
      fatalError: new CsvMalformedError(message, quoteStartLine, {
        kind: 'unterminated_quote',
        line: quoteStartLine,
      }),
    };
  }

  row.push(quoteClosed ? field : field.trim());
  if (row.some((c) => c.length > 0)) {
    rows.push({ line: rowStartLine, cells: row });
  }
  return { rows };
}

export function normalizeCsvHeader(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function detectNormalizedHeaderCollisions(rawHeaders: readonly string[]): NormalizedHeaderCollision[] {
  const byNorm = new Map<string, { rawHeaders: string[]; columnIndices: number[] }>();
  for (let idx = 0; idx < rawHeaders.length; idx++) {
    const rawHeader = rawHeaders[idx] ?? '';
    const norm = normalizeCsvHeader(rawHeader);
    if (!norm) continue;
    const group = byNorm.get(norm) ?? { rawHeaders: [], columnIndices: [] };
    group.rawHeaders.push(rawHeader);
    group.columnIndices.push(idx);
    byNorm.set(norm, group);
  }
  const collisions: NormalizedHeaderCollision[] = [];
  for (const [normalizedHeader, group] of byNorm.entries()) {
    if (group.columnIndices.length <= 1) continue;
    const uniqueRaw = [...new Set(group.rawHeaders)];
    const warning =
      uniqueRaw.length === 1
        ? `Normalized header collision: duplicate header "${uniqueRaw[0]}" (columns ${group.columnIndices.map((i) => i + 1).join(', ')} normalize to "${normalizedHeader}")`
        : uniqueRaw.length === 2
          ? `Normalized header collision: "${uniqueRaw[0]}" and "${uniqueRaw[1]}" (both normalize to "${normalizedHeader}")`
          : `Normalized header collision: ${uniqueRaw.slice(0, -1).map((h) => `"${h}"`).join(', ')}, and "${uniqueRaw[uniqueRaw.length - 1]}" (all normalize to "${normalizedHeader}")`;
    collisions.push({
      normalizedHeader,
      rawHeaders: group.rawHeaders,
      columnIndices: group.columnIndices,
      warning,
    });
  }
  return collisions;
}

const MONEY_COERCE_FIELDS = new Set([
  'amount_cents',
  'arr_cents',
  'annual_revenue_cents',
  'estimated_arr_cents',
  'total_cents',
]);

function isMoneyTarget(targetField: string, rawHeader: string): boolean {
  return MONEY_COERCE_FIELDS.has(targetField) || rawHeader.endsWith('_cents') || targetField.endsWith('_cents');
}

const STANDARD_OBJECT_COLUMNS: Record<string, ReadonlySet<string>> = {
  company: new Set([
    'name',
    'domain',
    'domain_norm',
    'parent_company_id',
    'industry',
    'arr_cents',
    'currency',
    'owner_id',
    'team_id',
    'visibility_scope',
    'lifecycle_stage',
    'commerce_company_id',
    'cdp_account_id',
    'custom_fields',
  ]),
  person: new Set([
    'first_name',
    'last_name',
    'email',
    'primary_email',
    'primary_email_norm',
    'emails_json',
    'title',
    'company_id',
    'owner_id',
    'team_id',
    'visibility_scope',
    'relationship_score',
    'cdp_profile_id',
    'consent_state',
    'custom_fields',
  ]),
  deal: new Set([
    'title',
    'pipeline_slug',
    'stage_slug',
    'status',
    'amount_cents',
    'currency',
    'probability_bps',
    'close_date',
    'loss_reason_code',
    'company_id',
    'primary_person_id',
    'owner_id',
    'team_id',
    'visibility_scope',
    'store_id',
    'forecast_category',
    'external_id',
    'custom_fields',
  ]),
  quote: new Set([
    'deal_id',
    'version_num',
    'title',
    'status',
    'total_cents',
    'currency',
    'expires_at',
    'custom_fields',
  ]),
};

const FORBIDDEN_CUSTOM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CSV_ROW_MONEY_META_SYMBOL = Symbol.for('archway.csvRowMoneyMeta');

export interface CsvRawMoneyField {
  rawText: string;
  alreadyMinorUnits: boolean;
  location: 'top' | 'custom_fields';
  fieldKey: string;
  deferredError?: {
    code: string;
    message: string;
  };
}

export interface CsvRowMoneyMeta {
  currencyExplicit: boolean;
  fields: Record<string, CsvRawMoneyField>;
}

export function getCsvRowMoneyMeta(row: Record<string, unknown> | undefined | null): CsvRowMoneyMeta | undefined {
  if (!row || typeof row !== 'object') return undefined;
  return (row as Record<symbol, CsvRowMoneyMeta | undefined>)[CSV_ROW_MONEY_META_SYMBOL];
}

export function setCsvRowMoneyMeta(row: Record<string, unknown>, meta: CsvRowMoneyMeta): void {
  Object.defineProperty(row, CSV_ROW_MONEY_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

export function mergeCsvRowMoneyMeta(
  prev: CsvRowMoneyMeta | undefined,
  next: CsvRowMoneyMeta | undefined,
): CsvRowMoneyMeta | undefined {
  if (!prev && !next) return undefined;
  return {
    currencyExplicit: Boolean(prev?.currencyExplicit || next?.currencyExplicit),
    fields: {
      ...(prev?.fields ?? {}),
      ...(next?.fields ?? {}),
    },
  };
}

export function parseCsvRecords(
  csvText: string,
  objectSlug: string,
  columnMap?: Record<string, string>,
  opts?: { dateFormat?: MigrationDateFormat },
): ParsedCsvResult {
  const dateFormat: MigrationDateFormat = opts?.dateFormat ?? 'auto';
  const { rows: matrix, fatalError } = parseStrictCsvMatrix(csvText);
  if (fatalError) {
    const rawHeaders = matrix[0]?.cells ?? [];
    const headerCollisions = detectNormalizedHeaderCollisions(rawHeaders);
    return {
      headers: rawHeaders,
      rawHeaders,
      rows: [],
      rawRows: [],
      rowSourceNumbers: [],
      rowLineNumbers: [],
      rawRowCount: 0,
      headerCollisions,
      warnings: [...headerCollisions.map((c) => c.warning), fatalError.message],
      errors: [
        {
          rowIndex: 0,
          sourceRowNumber: 1,
          line: fatalError.line,
          code: 'MALFORMED_CSV',
          column: '',
          value: '',
          message: fatalError.message,
        },
      ],
      fatalError,
    };
  }

  if (matrix.length < 2) {
    const rawHeaders = matrix[0]?.cells ?? [];
    const headerCollisions = detectNormalizedHeaderCollisions(rawHeaders);
    return {
      headers: rawHeaders,
      rawHeaders,
      rows: [],
      rawRows: [],
      rowSourceNumbers: [],
      rowLineNumbers: [],
      rawRowCount: 0,
      headerCollisions,
      warnings: headerCollisions.map((c) => c.warning),
      errors: [],
    };
  }

  const rawHeaders = matrix[0]!.cells.map((c) => c.trim());
  const expectedColumns = rawHeaders.length;
  const isRawImport = objectSlug === 'raw_import';
  const aliases = DEFAULT_COLUMN_ALIASES[objectSlug] ?? {};
  const standardCols = STANDARD_OBJECT_COLUMNS[objectSlug];
  const mappedHeaders = rawHeaders.map((h) => {
    const norm = normalizeCsvHeader(h);
    return columnMap?.[h] ?? columnMap?.[norm] ?? aliases[norm] ?? norm;
  });
  const hasExplicitMapping = rawHeaders.map((h) => {
    const norm = normalizeCsvHeader(h);
    return Boolean(
      columnMap &&
        ((Object.hasOwn(columnMap, h) && columnMap[h] !== undefined) ||
          (Object.hasOwn(columnMap, norm) && columnMap[norm] !== undefined)),
    );
  });

  const headerCollisions = detectNormalizedHeaderCollisions(rawHeaders);
  const warnings: string[] = headerCollisions.map((c) => c.warning);
  if (!isRawImport && objectSlug === 'person') {
    const warnedExcludedCols = new Set<string>();
    for (let c = 0; c < rawHeaders.length; c++) {
      if (hasExplicitMapping[c]) continue;
      const rawH = rawHeaders[c] ?? '';
      const normH = normalizeCsvHeader(rawH);
      if (!normH || warnedExcludedCols.has(normH)) continue;
      if (isExcludedOrAmbiguousEmailColumn(normH)) {
        warnedExcludedCols.add(normH);
        warnings.push(
          isOwnerAttributionEmailColumn(normH)
            ? `Column "${rawH}" excluded from customer email identities (owner attribution column; map explicitly via column_maps to import as contact email)`
            : `Column "${rawH}" excluded from customer email identities (non-contact role or unsupported email column; map explicitly via column_maps to import as contact email)`,
        );
      }
    }
  }
  const errors: CsvParseRowError[] = [];

  const rows: Record<string, unknown>[] = [];
  const rawRows: ParsedCsvCellEntry[][] = [];
  const rowSourceNumbers: number[] = [];
  const rowLineNumbers: number[] = [];

  for (let i = 1; i < matrix.length; i++) {
    const sourceRowNumber = i;
    const physicalRow = matrix[i]!;
    const cells = physicalRow.cells;
    if (cells.length !== expectedColumns) {
      const message = `Malformed CSV row ${physicalRow.line}: expected ${expectedColumns} columns, found ${cells.length}`;
      warnings.push(message);
      errors.push({
        rowIndex: i - 1,
        sourceRowNumber,
        line: physicalRow.line,
        code: 'INCONSISTENT_ROW_WIDTH',
        column: '',
        value: cells.join(','),
        message,
      });
      continue;
    }

    const rec: Record<string, unknown> = {};
    const customFields: Record<string, unknown> = {};
    const rawEntries: ParsedCsvCellEntry[] = [];
    const rawConsentEntries: Array<readonly [string, unknown]> = [];
    const personEmailEntries: Array<{
      rawHeader?: string;
      normalizedHeader: string;
      targetField: string;
      value: string;
      explicitPrimary?: boolean;
    }> = [];
    const rawMoneyFields: Record<string, CsvRawMoneyField> = {};
    const rowErrors: Array<{ code?: string; column: string; value: string; message: string }> = [];

    // Pre-pass: resolve explicit currency cell first so monetary cells validate & scale with exact currency precision.
    let explicitRowCurrency: string | undefined;
    let currencyInvalid = false;
    if (!isRawImport) {
      for (let c = 0; c < mappedHeaders.length; c++) {
        if (mappedHeaders[c] !== 'currency') continue;
        const rawCell = cells[c] ?? '';
        if (!rawCell) continue;
        const normCcy = normalizeIsoCurrency(rawCell);
        if (!normCcy.ok) {
          currencyInvalid = true;
          rowErrors.push({
            code: normCcy.code,
            column: rawHeaders[c] || 'currency',
            value: rawCell,
            message: normCcy.message,
          });
          warnings.push(`Row ${physicalRow.line}: column "${rawHeaders[c] || 'currency'}" — ${normCcy.message}`);
        } else if (normCcy.currency) {
          if (explicitRowCurrency && explicitRowCurrency !== normCcy.currency) {
            currencyInvalid = true;
            const msg = `Conflicting currency columns "${explicitRowCurrency}" and "${normCcy.currency}"`;
            rowErrors.push({
              code: 'CURRENCY_CONFLICT',
              column: rawHeaders[c] || 'currency',
              value: rawCell,
              message: msg,
            });
            warnings.push(`Row ${physicalRow.line}: column "${rawHeaders[c] || 'currency'}" — ${msg}`);
          } else {
            explicitRowCurrency = normCcy.currency;
          }
        }
      }
    }

    let inferredRowCurrency: string | undefined;

    for (let c = 0; c < mappedHeaders.length; c++) {
      const rawHeaderOriginal = rawHeaders[c] ?? '';
      const targetField = mappedHeaders[c]!;
      const rawHeader = normalizeCsvHeader(rawHeaderOriginal);
      const rawCell = cells[c] ?? '';
      rawEntries.push({
        columnIndex: c,
        rawHeader: rawHeaderOriginal,
        normalizedHeader: rawHeader,
        targetField,
        value: rawCell,
      });

      if (!isRawImport && objectSlug === 'person' && (isConsentImportColumn(rawHeader) || targetField === 'consent_state')) {
        if (rawCell !== '') {
          rawConsentEntries.push([isConsentImportColumn(rawHeader) ? rawHeader : 'consent_state', rawCell]);
        }
        continue;
      }

      const explicitMapped = hasExplicitMapping[c]!;
      if (
        !isRawImport &&
        objectSlug === 'person' &&
        (explicitMapped
          ? targetField === 'primary_email_norm' || targetField === 'emails_json'
          : isRecognizedEmailColumn(rawHeader) || targetField === 'primary_email_norm' || targetField === 'emails_json')
      ) {
        if (rawCell !== '') {
          personEmailEntries.push({
            rawHeader: rawHeaderOriginal,
            normalizedHeader: rawHeader,
            targetField,
            value: rawCell,
            ...(explicitMapped && targetField === 'primary_email_norm' ? { explicitPrimary: true } : {}),
          });
        }
        continue;
      }

      if (!isRawImport && targetField === 'currency') {
        if (!currencyInvalid && explicitRowCurrency) {
          rec.currency = explicitRowCurrency;
        }
        continue;
      }

      let val: unknown;
      if (isRawImport) {
        val = rawCell === '' ? undefined : rawCell;
      } else if (rawCell === '') {
        val = undefined;
      } else if (isMoneyTarget(targetField, rawHeader)) {
        const alreadyMinorUnits = rawHeader.endsWith('_cents');
        const trackRawMoney = objectSlug === 'deal' || objectSlug === 'company';
        let moneyLocation: 'top' | 'custom_fields' = 'top';
        let moneyFieldKey = targetField;
        if (standardCols) {
          if (targetField.startsWith('custom_fields.')) {
            moneyLocation = 'custom_fields';
            moneyFieldKey = targetField.slice('custom_fields.'.length);
          } else if (!standardCols.has(targetField)) {
            moneyLocation = 'custom_fields';
            moneyFieldKey = targetField;
          }
        }
        const money = parseCanonicalMoney({
          rawAmount: rawCell,
          rawCurrency: currencyInvalid ? undefined : explicitRowCurrency,
          alreadyMinorUnits,
        });
        if (!money.ok) {
          const msg = money.error ?? money.warning ?? `Invalid monetary value "${rawCell}"`;
          const canDeferPrecision =
            trackRawMoney &&
            !explicitRowCurrency &&
            !currencyInvalid &&
            !alreadyMinorUnits &&
            (money.errorCode === 'AMBIGUOUS_NUMBER_FORMAT' || money.errorCode === 'EXCESS_FRACTIONAL_DIGITS');
          if (canDeferPrecision && moneyFieldKey && !FORBIDDEN_CUSTOM_KEYS.has(moneyFieldKey)) {
            rawMoneyFields[`${moneyLocation}:${moneyFieldKey}`] = {
              rawText: rawCell,
              alreadyMinorUnits,
              location: moneyLocation,
              fieldKey: moneyFieldKey,
              deferredError: {
                code: money.errorCode ?? 'INVALID_AMOUNT',
                message: msg,
              },
            };
            continue;
          }
          rowErrors.push({
            code: money.errorCode ?? 'INVALID_AMOUNT',
            column: rawHeaderOriginal || targetField,
            value: rawCell,
            message: msg,
          });
          warnings.push(`Row ${physicalRow.line}: column "${rawHeaderOriginal || targetField}" — ${msg}`);
          continue;
        }
        val = money.minorUnits;
        if (trackRawMoney && moneyFieldKey && !FORBIDDEN_CUSTOM_KEYS.has(moneyFieldKey)) {
          rawMoneyFields[`${moneyLocation}:${moneyFieldKey}`] = {
            rawText: rawCell,
            alreadyMinorUnits,
            location: moneyLocation,
            fieldKey: moneyFieldKey,
          };
        }
        if (money.warning) {
          warnings.push(`Row ${physicalRow.line}: column "${rawHeaderOriginal || targetField}" — ${money.warning}`);
        }
        if (!explicitRowCurrency && !currencyInvalid && money.currency) {
          if (inferredRowCurrency && inferredRowCurrency !== money.currency) {
            const msg = `Conflicting embedded currencies "${inferredRowCurrency}" and "${money.currency}" in the same row`;
            rowErrors.push({
              code: 'CURRENCY_CONFLICT',
              column: rawHeaderOriginal || targetField,
              value: rawCell,
              message: msg,
            });
            warnings.push(`Row ${physicalRow.line}: column "${rawHeaderOriginal || targetField}" — ${msg}`);
            continue;
          }
          inferredRowCurrency = money.currency;
        }
      } else if (targetField === 'close_date' && objectSlug === 'deal') {
        const parsedDate = parseImportDate(rawCell, dateFormat);
        if (!parsedDate.ok) {
          const msg = parsedDate.message ?? `Invalid close date "${rawCell}"`;
          rowErrors.push({
            code: parsedDate.code ?? 'INVALID_DATE',
            column: rawHeaderOriginal || 'close_date',
            value: rawCell,
            message: msg,
          });
          warnings.push(`Row ${physicalRow.line}: column "${rawHeaderOriginal || 'close_date'}" — ${msg}`);
          continue;
        }
        val = parsedDate.date;
      } else if (targetField === 'relationship_score' || targetField === 'probability_bps') {
        const num = Number(rawCell);
        val = Number.isFinite(num) ? Math.round(num) : undefined;
      } else {
        val = rawCell;
      }

      if (val === undefined || !targetField) continue;
      if (standardCols) {
        if (targetField === 'custom_fields') {
          if (typeof val === 'string' && val.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(val) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                  if (k && !FORBIDDEN_CUSTOM_KEYS.has(k)) customFields[k] = v;
                }
              }
            } catch {
              // Ignore malformed JSON in explicit custom_fields column
            }
          }
          continue;
        }
        if (targetField.startsWith('custom_fields.')) {
          const cfKey = targetField.slice('custom_fields.'.length);
          if (cfKey && !FORBIDDEN_CUSTOM_KEYS.has(cfKey)) customFields[cfKey] = val;
          continue;
        }
        if (!standardCols.has(targetField)) {
          if (!FORBIDDEN_CUSTOM_KEYS.has(targetField)) customFields[targetField] = val;
          continue;
        }
      }
      if (!FORBIDDEN_CUSTOM_KEYS.has(targetField)) {
        rec[targetField] = val;
      }
    }

    if (!isRawImport && !explicitRowCurrency && !currencyInvalid && inferredRowCurrency) {
      if (!standardCols || standardCols.has('currency')) {
        rec.currency = inferredRowCurrency;
      }
    }

    if (
      !isRawImport &&
      (objectSlug === 'deal' || objectSlug === 'company') &&
      (Object.keys(rawMoneyFields).length > 0 || Boolean(!currencyInvalid && (explicitRowCurrency || inferredRowCurrency)))
    ) {
      setCsvRowMoneyMeta(rec, {
        currencyExplicit: Boolean(!currencyInvalid && (explicitRowCurrency || inferredRowCurrency)),
        fields: rawMoneyFields,
      });
    }

    if (!isRawImport && objectSlug === 'person' && personEmailEntries.length > 0) {
      const identities = extractContactEmailIdentitiesFromRow({}, personEmailEntries);
      if (identities.primaryEmail) {
        rec.primary_email_norm = identities.primaryEmail;
        if (identities.secondaryEmails.length > 0) {
          rec.emails_json = identities.allEmails;
          customFields.secondary_emails = identities.secondaryEmails;
        }
      } else {
        const rawPrimary =
          personEmailEntries.find((e) => e.explicitPrimary) ??
          personEmailEntries.find((e) => e.targetField === 'primary_email_norm') ??
          personEmailEntries[0];
        if (rawPrimary?.value) {
          rec.primary_email_norm = rawPrimary.value;
        }
      }
    }

    if (!isRawImport && objectSlug === 'person' && rawConsentEntries.length > 0) {
      const resolvedConsent = resolveConsentEntries(
        rawConsentEntries,
        'csv',
        String(rec.primary_email_norm ?? 'contact'),
        warnings,
      );
      if (resolvedConsent) {
        rec.consent_state = resolvedConsent;
      } else if (rawConsentEntries.some(([k, v]) => k === 'consent_state' && String(v).trim().toLowerCase() === 'unknown')) {
        rec.consent_state = 'unknown';
      }
    }
    if (Object.keys(customFields).length > 0) {
      rec.custom_fields = customFields;
    }
    if (Object.keys(rec).length > 0 || Object.keys(rawMoneyFields).length > 0 || rowErrors.length > 0) {
      const rowIndex = rows.length;
      rows.push(rec);
      rawRows.push(rawEntries);
      rowSourceNumbers.push(sourceRowNumber);
      rowLineNumbers.push(physicalRow.line);
      for (const re of rowErrors) {
        errors.push({ rowIndex, sourceRowNumber, line: physicalRow.line, ...re });
      }
    }
  }

  return {
    headers: mappedHeaders,
    rawHeaders,
    rows,
    rawRows,
    rowSourceNumbers,
    rowLineNumbers,
    rawRowCount: rows.length,
    headerCollisions,
    warnings,
    errors,
  };
}

function encodeCsvCellRfc4180(cell: string): string {
  if (/^[ \t]|[ \t]$|[",\r\n]/.test(cell)) {
    return `"${cell.replaceAll('"', '""')}"`;
  }
  return cell;
}

function encodeCsvRowRfc4180(cells: readonly string[]): string {
  return cells.map(encodeCsvCellRfc4180).join(',');
}

export const MAX_MIGRATION_V2_CHUNK_CSV_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS = 500;
export const DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES = 2_500_000;

export class CsvChunkRowTooLargeError extends Error {
  readonly code = 'CSV_ROW_TOO_LARGE';
  readonly rowNumber: number;
  readonly byteLength: number;
  readonly maxBytes: number;
  readonly details: Record<string, unknown>;

  constructor(rowNumber: number, byteLength: number, maxBytes: number) {
    super(
      rowNumber === 0
        ? `CSV header row alone is ${byteLength} UTF-8 bytes, exceeding the ${maxBytes}-byte chunk limit`
        : `CSV data row ${rowNumber} with header is ${byteLength} UTF-8 bytes, exceeding the ${maxBytes}-byte chunk limit`,
    );
    this.name = 'CsvChunkRowTooLargeError';
    this.rowNumber = rowNumber;
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
    this.details = {
      code: 'CSV_ROW_TOO_LARGE',
      row_number: rowNumber,
      byte_length: byteLength,
      max_bytes: maxBytes,
    };
  }
}

export interface SplitCsvChunk {
  chunkIndex: number;
  rowStart: number;
  rowCount: number;
  byteLength: number;
  csvText: string;
}

export interface SplitCsvChunksOptions {
  maxRowsPerChunk?: number;
  maxBytesPerChunk?: number;
}

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Splits an RFC-4180 CSV document into header-preserving chunks bounded by BOTH
 * `maxRowsPerChunk` (default 500) AND `maxBytesPerChunk` (default 2,500,000 UTF-8 bytes,
 * keeping every chunk strictly below the 4 MiB API chunk payload limit) without
 * breaking quoted multi-line fields. Throws `CsvChunkRowTooLargeError` if the header
 * or any single data row cannot fit within `maxBytesPerChunk`.
 */
export function splitCsvIntoChunks(
  csvText: string,
  maxRowsOrOptions: number | SplitCsvChunksOptions = DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS,
): SplitCsvChunk[] {
  const opts: SplitCsvChunksOptions =
    typeof maxRowsOrOptions === 'number' ? { maxRowsPerChunk: maxRowsOrOptions } : maxRowsOrOptions;
  const rowLimit = Math.max(1, Math.trunc(opts.maxRowsPerChunk ?? DEFAULT_MIGRATION_V2_CHUNK_MAX_ROWS));
  const rawByteLimit = opts.maxBytesPerChunk ?? DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES;
  if (!Number.isFinite(rawByteLimit) || rawByteLimit < 1) {
    throw new RangeError(`maxBytesPerChunk must be a positive integer (received ${rawByteLimit})`);
  }
  const byteLimit = Math.min(MAX_MIGRATION_V2_CHUNK_CSV_BYTES, Math.trunc(rawByteLimit));

  const { rows: matrix, fatalError } = parseStrictCsvMatrix(csvText);
  if (fatalError) {
    throw new CsvMalformedError(fatalError.message, fatalError.line, fatalError.details);
  }
  if (matrix.length === 0) return [];
  const headerLine = encodeCsvRowRfc4180(matrix[0]!.cells);
  const headerBytesWithNewline = utf8ByteLength(headerLine) + 1;
  if (headerBytesWithNewline > byteLimit) {
    throw new CsvChunkRowTooLargeError(0, headerBytesWithNewline, byteLimit);
  }

  const dataRows = matrix.slice(1);
  if (dataRows.length === 0) {
    const onlyHeader = `${headerLine}\n`;
    return [
      {
        chunkIndex: 0,
        rowStart: 0,
        rowCount: 0,
        byteLength: headerBytesWithNewline,
        csvText: onlyHeader,
      },
    ];
  }

  const totalInputBytes = utf8ByteLength(csvText);
  if (dataRows.length <= rowLimit && totalInputBytes <= byteLimit) {
    return [
      {
        chunkIndex: 0,
        rowStart: 0,
        rowCount: dataRows.length,
        byteLength: totalInputBytes,
        csvText,
      },
    ];
  }

  const chunks: SplitCsvChunk[] = [];
  let currentLines: string[] = [];
  let currentBytes = headerBytesWithNewline;
  let chunkRowStart = 0;

  const flushChunk = (): void => {
    if (currentLines.length === 0) return;
    const chunkCsv = `${[headerLine, ...currentLines].join('\n')}\n`;
    chunks.push({
      chunkIndex: chunks.length,
      rowStart: chunkRowStart,
      rowCount: currentLines.length,
      byteLength: currentBytes,
      csvText: chunkCsv,
    });
    currentLines = [];
    currentBytes = headerBytesWithNewline;
  };

  for (let i = 0; i < dataRows.length; i += 1) {
    const encodedRow = encodeCsvRowRfc4180(dataRows[i]!.cells);
    const rowBytesWithNewline = utf8ByteLength(encodedRow) + 1;
    if (headerBytesWithNewline + rowBytesWithNewline > byteLimit) {
      throw new CsvChunkRowTooLargeError(i + 1, headerBytesWithNewline + rowBytesWithNewline, byteLimit);
    }

    if (
      currentLines.length > 0 &&
      (currentLines.length >= rowLimit || currentBytes + rowBytesWithNewline > byteLimit)
    ) {
      flushChunk();
      chunkRowStart = i;
    }

    currentLines.push(encodedRow);
    currentBytes += rowBytesWithNewline;
  }

  flushChunk();
  return chunks;
}

export interface CombinedCsvRowOrigin {
  chunkIndex: number;
  chunkRowNumber: number;
  globalRowNumber: number;
}

/**
 * Reassembles ordered CSV chunks (each carrying the header row, or continuation data rows)
 * into a single canonical RFC-4180 CSV document for deterministic parsing and planning.
 */
export function combineCsvChunks(
  chunks: ReadonlyArray<{ chunkIndex: number; csvText: string; rowStart?: number }>,
  opts: { requireMatchingHeaders?: boolean } = {},
): { csvText: string; totalDataRows: number; headers: string[]; rowOrigins: CombinedCsvRowOrigin[] } {
  if (chunks.length === 0) return { csvText: '', totalDataRows: 0, headers: [], rowOrigins: [] };
  const ordered = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  if (ordered.length === 1) {
    const only = ordered[0]!;
    const { rows: matrix, fatalError } = parseStrictCsvMatrix(only.csvText);
    if (fatalError) {
      throw new CsvMalformedError(fatalError.message, fatalError.line, fatalError.details);
    }
    const headers = matrix.length > 0 ? matrix[0]!.cells.map((c) => c.trim()) : [];
    const dataCount = Math.max(0, matrix.length - 1);
    const rowStart = Math.max(0, Math.trunc(only.rowStart ?? 0));
    const rowOrigins: CombinedCsvRowOrigin[] = [];
    for (let i = 0; i < dataCount; i += 1) {
      rowOrigins.push({
        chunkIndex: only.chunkIndex,
        chunkRowNumber: i + 1,
        globalRowNumber: rowStart + i + 1,
      });
    }
    return {
      csvText: only.csvText,
      totalDataRows: dataCount,
      headers,
      rowOrigins,
    };
  }

  let headerCells: string[] | null = null;
  let normalizedHeaderSig = '';
  let normalizedHeaders: string[] = [];
  const allDataLines: string[] = [];
  const rowOrigins: CombinedCsvRowOrigin[] = [];

  for (const chunk of ordered) {
    const { rows: matrix, fatalError } = parseStrictCsvMatrix(chunk.csvText);
    if (fatalError) {
      throw new CsvMalformedError(fatalError.message, fatalError.line, {
        ...(fatalError.details ?? {}),
        chunk_index: chunk.chunkIndex,
      });
    }
    if (matrix.length === 0) continue;
    const firstRow = matrix[0]!.cells;
    const firstNorm = firstRow.map((c) => c.trim().toLowerCase());
    const firstSig = firstNorm.join('\u0000');
    let startIdx = 0;
    if (headerCells === null) {
      headerCells = firstRow;
      normalizedHeaders = firstNorm;
      normalizedHeaderSig = firstSig;
      startIdx = 1;
    } else if (firstSig === normalizedHeaderSig) {
      startIdx = 1;
    } else if (opts.requireMatchingHeaders) {
      throw new CsvMalformedError(
        `Chunk ${chunk.chunkIndex} has incompatible CSV headers (${firstRow.map((c) => c.trim()).join(', ')}) compared to chunk ${ordered[0]!.chunkIndex} (${headerCells.map((c) => c.trim()).join(', ')})`,
        1,
        {
          code: 'INCOMPATIBLE_CHUNK_HEADERS',
          chunk_index: chunk.chunkIndex,
          expected_headers: normalizedHeaders,
          actual_headers: firstNorm,
        },
      );
    }
    const rowStart = Math.max(0, Math.trunc(chunk.rowStart ?? allDataLines.length));
    let localRow = 0;
    for (let i = startIdx; i < matrix.length; i += 1) {
      localRow += 1;
      allDataLines.push(encodeCsvRowRfc4180(matrix[i]!.cells));
      rowOrigins.push({
        chunkIndex: chunk.chunkIndex,
        chunkRowNumber: localRow,
        globalRowNumber: rowStart + localRow,
      });
    }
  }

  if (!headerCells) return { csvText: '', totalDataRows: 0, headers: [], rowOrigins: [] };
  const csvText = `${[encodeCsvRowRfc4180(headerCells), ...allDataLines].join('\n')}\n`;
  return {
    csvText,
    totalDataRows: allDataLines.length,
    headers: headerCells.map((c) => c.trim()),
    rowOrigins,
  };
}
