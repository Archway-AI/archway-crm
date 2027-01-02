export type MoneyNumberFormat = 'auto' | 'us' | 'eu';

export type MoneyErrorCode =
  | 'INVALID_CURRENCY'
  | 'CURRENCY_CONFLICT'
  | 'INVALID_AMOUNT'
  | 'FRACTIONAL_MINOR_UNITS'
  | 'EXCESS_FRACTIONAL_DIGITS'
  | 'AMBIGUOUS_NUMBER_FORMAT';

export const KNOWN_ISO_CURRENCIES: ReadonlySet<string> = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY',
  'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP',
  'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD',
  'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HTG', 'HUF', 'IDR', 'ILS', 'INR',
  'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF',
  'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL',
  'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR',
  'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR',
  'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR',
  'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD',
  'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP', 'SZL', 'THB',
  'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX',
  'USD', 'UYU', 'UZS', 'VES', 'VND', 'VUV', 'WST', 'XAF', 'XCD', 'XOF',
  'XPF', 'YER', 'ZAR', 'ZMW', 'ZWL',
]);

/** Explicit ISO-4217 minor-unit exponents for non-2-decimal currencies. */
export const ISO_CURRENCY_NON_DEFAULT_EXPONENTS: Readonly<Record<string, 0 | 3>> = {
  // 0-decimal currencies
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  // 3-decimal currencies
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
};

const EU_DEFAULT_CURRENCIES: ReadonlySet<string> = new Set([
  'EUR', 'DKK', 'NOK', 'SEK', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'ISK', 'TRY', 'BRL', 'ARS', 'CLP', 'COP', 'UYU',
]);

const DOLLAR_SYMBOL_CURRENCIES: ReadonlySet<string> = new Set([
  'USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'MXN', 'TWD', 'ARS', 'CLP', 'COP', 'BRL',
  'BBD', 'BMD', 'BND', 'BSD', 'BZD', 'FJD', 'GYD', 'JMD', 'KYD', 'LRD', 'NAD', 'SBD',
  'SRD', 'TTD', 'XCD', 'ZWL',
]);

const YEN_YUAN_CURRENCIES: ReadonlySet<string> = new Set(['JPY', 'CNY']);

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function isValidIsoCurrency(code: string): boolean {
  return KNOWN_ISO_CURRENCIES.has(code.trim().toUpperCase());
}

export function getCurrencyMinorUnitExponent(currency?: string | null): 0 | 2 | 3 {
  if (!currency) return 2;
  const upper = currency.trim().toUpperCase();
  const custom = ISO_CURRENCY_NON_DEFAULT_EXPONENTS[upper];
  return custom !== undefined ? custom : 2;
}

export type NormalizedCurrencyResult =
  | { ok: true; currency: string | undefined; raw?: string }
  | { ok: false; code: 'INVALID_CURRENCY'; raw: string; message: string };

export function normalizeIsoCurrency(raw: unknown): NormalizedCurrencyResult {
  if (raw === undefined || raw === null) {
    return { ok: true, currency: undefined };
  }
  const text = String(raw).trim();
  if (!text) {
    return { ok: true, currency: undefined };
  }
  const upper = text.toUpperCase();
  if (!KNOWN_ISO_CURRENCIES.has(upper)) {
    return {
      ok: false,
      code: 'INVALID_CURRENCY',
      raw: text,
      message: `Invalid ISO-4217 currency code "${text}"`,
    };
  }
  return { ok: true, currency: upper, raw: text };
}

export type ScaleDecimalResult =
  | { ok: true; minorUnits: number }
  | { ok: false; code: 'EXCESS_FRACTIONAL_DIGITS' | 'INVALID_AMOUNT'; message: string };

/**
 * Exact BigInt decimal-string scaling to integer minor units — zero floating-point drift.
 * Rejects fractional digits exceeding the currency's ISO-4217 minor-unit exponent.
 */
export function scaleDecimalStringToMinorUnits(
  intDigitsRaw: string,
  fracDigitsRaw: string,
  exponent: 0 | 2 | 3,
  rawLabel?: string,
  currencyCode?: string,
): ScaleDecimalResult {
  const label = rawLabel ?? (fracDigitsRaw ? `${intDigitsRaw}.${fracDigitsRaw}` : intDigitsRaw);
  if (!/^\d+$/.test(intDigitsRaw) || (fracDigitsRaw !== '' && !/^\d+$/.test(fracDigitsRaw))) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: `Invalid monetary value "${label}"`,
    };
  }
  if (fracDigitsRaw.length > exponent) {
    const ccyNote = currencyCode ? ` for ${currencyCode}` : '';
    return {
      ok: false,
      code: 'EXCESS_FRACTIONAL_DIGITS',
      message: `Monetary value "${label}" has ${fracDigitsRaw.length} fractional digits, exceeding minor-unit precision (${exponent})${ccyNote}`,
    };
  }
  const scale = 10n ** BigInt(exponent);
  const paddedFrac = exponent === 0 ? '' : fracDigitsRaw.padEnd(exponent, '0');
  const intPart = BigInt(intDigitsRaw);
  const fracPart = paddedFrac ? BigInt(paddedFrac) : 0n;
  const minor = intPart * scale + fracPart;
  if (minor < 0n || minor > MAX_SAFE_BIGINT) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: `Out-of-range monetary value "${label}"`,
    };
  }
  return { ok: true, minorUnits: Number(minor) };
}

export interface CanonicalMoneyInput {
  rawAmount?: unknown;
  rawCurrency?: unknown;
  alreadyMinorUnits?: boolean;
  numberFormat?: MoneyNumberFormat;
}

export interface CanonicalMoneyResult {
  ok: boolean;
  amountOmitted: boolean;
  minorUnits: number | undefined;
  /** Compatibility alias equal to minorUnits. */
  cents: number | undefined;
  /** Resolved unambiguous ISO-4217 currency code (explicit column or unambiguous embedded symbol/ISO). */
  currency: string | undefined;
  /** Embedded currency detected from the amount string (includes 'USD' for bare '$'). */
  detectedCurrency?: string;
  rawAmountText?: string;
  rawCurrencyText?: string;
  ambiguous?: boolean;
  invalid?: boolean;
  errorCode?: MoneyErrorCode;
  error?: string;
  warning?: string;
}

export interface ParsedMoneyResult {
  cents: number | undefined;
  minorUnits?: number | undefined;
  currency?: string;
  detectedCurrency?: string;
  ambiguous?: boolean;
  invalid?: boolean;
  errorCode?: MoneyErrorCode;
  warning?: string;
}

function numberToExactDecimalParts(n: number): { intDigits: string; fracDigits: string } | null {
  if (!Number.isFinite(n) || n < 0) return null;
  if (Number.isInteger(n)) {
    return { intDigits: Math.trunc(n).toString(10), fracDigits: '' };
  }
  const str = n.toString(10);
  if (/[eE]/.test(str)) {
    // Expand small/large scientific notation safely up to 10 fractional digits
    const fixed = n.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
    const [intPart, fracPart = ''] = fixed.split('.');
    return { intDigits: intPart || '0', fracDigits: fracPart };
  }
  const [intPart, fracPart = ''] = str.split('.');
  return { intDigits: intPart || '0', fracDigits: fracPart };
}

function makeErrorResult(
  code: MoneyErrorCode,
  message: string,
  extra: Partial<CanonicalMoneyResult> = {},
): CanonicalMoneyResult {
  return {
    ok: false,
    amountOmitted: false,
    minorUnits: undefined,
    cents: undefined,
    currency: undefined,
    invalid: true,
    errorCode: code,
    error: message,
    warning: message,
    ...extra,
  };
}

/**
 * Single canonical money + ISO-4217 currency parser shared by generic CSV imports,
 * incumbent CRM migrations, REST API write boundaries, and UI import previews.
 */
export function parseCanonicalMoney(input: CanonicalMoneyInput): CanonicalMoneyResult {
  const numberFormat: MoneyNumberFormat = input.numberFormat ?? 'auto';
  const alreadyMinorUnits = Boolean(input.alreadyMinorUnits);

  const rawCurrencyText =
    input.rawCurrency === undefined || input.rawCurrency === null
      ? undefined
      : String(input.rawCurrency).trim() || undefined;
  const currencyCheck = normalizeIsoCurrency(input.rawCurrency);
  if (!currencyCheck.ok) {
    return makeErrorResult('INVALID_CURRENCY', currencyCheck.message, {
      amountOmitted:
        input.rawAmount === undefined ||
        input.rawAmount === null ||
        (typeof input.rawAmount === 'string' && input.rawAmount.trim() === ''),
      rawAmountText:
        input.rawAmount === undefined || input.rawAmount === null ? undefined : String(input.rawAmount).trim(),
      rawCurrencyText,
    });
  }
  const explicitCurrency = currencyCheck.currency;

  const rejectFractionalMinorUnits = (valueText: string): CanonicalMoneyResult =>
    makeErrorResult(
      'FRACTIONAL_MINOR_UNITS',
      `Fractional value "${valueText}" is invalid for integer *_cents column; use integer cents or rename column to "amount"`,
      { rawAmountText: valueText, rawCurrencyText },
    );

  if (input.rawAmount === undefined || input.rawAmount === null) {
    return {
      ok: true,
      amountOmitted: true,
      minorUnits: undefined,
      cents: undefined,
      currency: explicitCurrency,
      rawCurrencyText,
    };
  }

  if (typeof input.rawAmount === 'number') {
    const rawLabel = String(input.rawAmount);
    if (!Number.isFinite(input.rawAmount) || input.rawAmount < 0) {
      return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawLabel}"`, {
        rawAmountText: rawLabel,
        rawCurrencyText,
      });
    }
    if (alreadyMinorUnits) {
      if (!Number.isInteger(input.rawAmount)) {
        return rejectFractionalMinorUnits(rawLabel);
      }
      if (!Number.isSafeInteger(input.rawAmount)) {
        return makeErrorResult('INVALID_AMOUNT', `Out-of-range monetary value "${rawLabel}"`, {
          rawAmountText: rawLabel,
          rawCurrencyText,
        });
      }
      const minor = Math.trunc(input.rawAmount);
      return {
        ok: true,
        amountOmitted: false,
        minorUnits: minor,
        cents: minor,
        currency: explicitCurrency,
        rawAmountText: rawLabel,
        rawCurrencyText,
      };
    }
    const parts = numberToExactDecimalParts(input.rawAmount);
    if (!parts) {
      return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawLabel}"`, {
        rawAmountText: rawLabel,
        rawCurrencyText,
      });
    }
    const exponent = getCurrencyMinorUnitExponent(explicitCurrency);
    const scaled = scaleDecimalStringToMinorUnits(parts.intDigits, parts.fracDigits, exponent, rawLabel, explicitCurrency);
    if (!scaled.ok) {
      return makeErrorResult(scaled.code, scaled.message, { rawAmountText: rawLabel, rawCurrencyText });
    }
    return {
      ok: true,
      amountOmitted: false,
      minorUnits: scaled.minorUnits,
      cents: scaled.minorUnits,
      currency: explicitCurrency,
      rawAmountText: rawLabel,
      rawCurrencyText,
    };
  }

  const rawStr = String(input.rawAmount).trim();
  if (!rawStr) {
    return {
      ok: true,
      amountOmitted: true,
      minorUnits: undefined,
      cents: undefined,
      currency: explicitCurrency,
      rawCurrencyText,
    };
  }

  if (rawStr.startsWith('-') || /^\(.*\)$/.test(rawStr)) {
    return makeErrorResult('INVALID_AMOUNT', `Invalid negative monetary value "${rawStr}"`, {
      rawAmountText: rawStr,
      rawCurrencyText,
    });
  }

  // Extract embedded symbols and check for multiple conflicting symbols
  const foundSymbols = new Set<string>();
  if (rawStr.includes('€')) foundSymbols.add('€');
  if (rawStr.includes('£')) foundSymbols.add('£');
  if (rawStr.includes('₹')) foundSymbols.add('₹');
  if (rawStr.includes('¥')) foundSymbols.add('¥');
  if (rawStr.includes('$')) foundSymbols.add('$');

  if (foundSymbols.size > 1) {
    return makeErrorResult('CURRENCY_CONFLICT', `Conflicting currency symbols in monetary value "${rawStr}"`, {
      rawAmountText: rawStr,
      rawCurrencyText,
    });
  }

  const symbol = [...foundSymbols][0];
  let symbolHint: string | undefined;
  let symbolStrictCurrency: string | undefined;
  if (symbol === '€') {
    symbolHint = 'EUR';
    symbolStrictCurrency = 'EUR';
  } else if (symbol === '£') {
    symbolHint = 'GBP';
    symbolStrictCurrency = 'GBP';
  } else if (symbol === '₹') {
    symbolHint = 'INR';
    symbolStrictCurrency = 'INR';
  } else if (symbol === '$') {
    symbolHint = 'USD';
  } else if (symbol === '¥') {
    symbolHint = 'JPY';
  }

  let s = rawStr.replace(/^[$€£¥₹\s]+|[$€£¥₹\s]+$/g, '');
  let isoHint: string | undefined;

  const leadIso = /^([A-Za-z]{3})[\s$€£¥₹]+(.+)$/.exec(s);
  if (leadIso) {
    const leadCode = leadIso[1]!.toUpperCase();
    if (!KNOWN_ISO_CURRENCIES.has(leadCode)) {
      return makeErrorResult('INVALID_CURRENCY', `Invalid embedded ISO-4217 currency code "${leadIso[1]!}" in "${rawStr}"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    isoHint = leadCode;
    s = leadIso[2]!.trim();
  }

  const trailIso = /^(.+?)[\s$€£¥₹]+([A-Za-z]{3})$/.exec(s);
  if (trailIso) {
    const trailCode = trailIso[2]!.toUpperCase();
    if (!KNOWN_ISO_CURRENCIES.has(trailCode)) {
      return makeErrorResult('INVALID_CURRENCY', `Invalid embedded ISO-4217 currency code "${trailIso[2]!}" in "${rawStr}"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    if (isoHint && isoHint !== trailCode) {
      return makeErrorResult('CURRENCY_CONFLICT', `Conflicting currency codes "${isoHint}" and "${trailCode}" in "${rawStr}"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    isoHint = trailCode;
    s = trailIso[1]!.trim();
  }
  s = s.replace(/^[$€£¥₹\s]+|[$€£¥₹\s]+$/g, '');

  // Cross-check symbol vs embedded ISO code
  if (isoHint && symbol) {
    const symbolMatchesIso =
      (symbolStrictCurrency && isoHint === symbolStrictCurrency) ||
      (symbol === '$' && DOLLAR_SYMBOL_CURRENCIES.has(isoHint)) ||
      (symbol === '¥' && YEN_YUAN_CURRENCIES.has(isoHint));
    if (!symbolMatchesIso) {
      return makeErrorResult(
        'CURRENCY_CONFLICT',
        `Conflicting currency symbol "${symbol}" and code "${isoHint}" in "${rawStr}"`,
        { rawAmountText: rawStr, rawCurrencyText },
      );
    }
  }

  // Cross-check explicit currency column vs embedded ISO / symbol
  if (explicitCurrency) {
    if (isoHint && isoHint !== explicitCurrency) {
      return makeErrorResult(
        'CURRENCY_CONFLICT',
        `Currency conflict: amount "${rawStr}" specifies ${isoHint}, which conflicts with explicit currency "${explicitCurrency}"`,
        { rawAmountText: rawStr, rawCurrencyText, detectedCurrency: isoHint },
      );
    }
    if (symbolStrictCurrency && symbolStrictCurrency !== explicitCurrency) {
      return makeErrorResult(
        'CURRENCY_CONFLICT',
        `Currency conflict: amount "${rawStr}" specifies ${symbolStrictCurrency}, which conflicts with explicit currency "${explicitCurrency}"`,
        { rawAmountText: rawStr, rawCurrencyText, detectedCurrency: symbolStrictCurrency },
      );
    }
    if (symbol === '$' && !DOLLAR_SYMBOL_CURRENCIES.has(explicitCurrency)) {
      return makeErrorResult(
        'CURRENCY_CONFLICT',
        `Currency conflict: dollar symbol in "${rawStr}" conflicts with explicit currency "${explicitCurrency}"`,
        { rawAmountText: rawStr, rawCurrencyText, detectedCurrency: 'USD' },
      );
    }
    if (symbol === '¥' && !YEN_YUAN_CURRENCIES.has(explicitCurrency)) {
      return makeErrorResult(
        'CURRENCY_CONFLICT',
        `Currency conflict: yen/yuan symbol in "${rawStr}" conflicts with explicit currency "${explicitCurrency}"`,
        { rawAmountText: rawStr, rawCurrencyText, detectedCurrency: 'JPY' },
      );
    }
  }

  // Resolved unambiguous currency: explicit column > explicit ISO code > unambiguous symbol (€, £, ₹)
  // Bare "$" and bare "¥" keep resolvedCurrency undefined when no explicit currency column is provided
  // (preventing silent overwrite of CAD/AUD/CNY on partial updates), while still recording detectedCurrency.
  const detectedCurrency = isoHint ?? symbolHint;
  const resolvedCurrency = explicitCurrency ?? isoHint ?? symbolStrictCurrency;
  const effectiveCurrencyForFormat = resolvedCurrency ?? detectedCurrency;
  const exponent: 0 | 2 | 3 = alreadyMinorUnits ? 0 : getCurrencyMinorUnitExponent(resolvedCurrency);

  let hadSpaceThousands = false;
  if (/[\s\u00A0\u202F']/.test(s)) {
    if (!/^\d{1,3}(?:[\s\u00A0\u202F']\d{3})+(?:[.,]\d+)?$/.test(s)) {
      return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawStr}"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    hadSpaceThousands = true;
    s = s.replace(/[\s\u00A0\u202F']/g, '');
  }

  if (!/^(?:\d|\d[\d.,]*\d)$/.test(s) || /[.,]{2}/.test(s)) {
    return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawStr}"`, {
      rawAmountText: rawStr,
      rawCurrencyText,
    });
  }

  const dotCount = (s.match(/\./g) ?? []).length;
  const commaCount = (s.match(/,/g) ?? []).length;

  const finish = (
    intDigits: string,
    fracDigits: string,
    extra: { ambiguous?: boolean; warning?: string } = {},
  ): CanonicalMoneyResult => {
    if (alreadyMinorUnits && fracDigits.length > 0) {
      return rejectFractionalMinorUnits(rawStr);
    }
    const scaled = scaleDecimalStringToMinorUnits(
      intDigits,
      fracDigits,
      exponent,
      rawStr,
      resolvedCurrency,
    );
    if (!scaled.ok) {
      return makeErrorResult(scaled.code, scaled.message, {
        rawAmountText: rawStr,
        rawCurrencyText,
        detectedCurrency,
      });
    }
    return {
      ok: true,
      amountOmitted: false,
      minorUnits: scaled.minorUnits,
      cents: scaled.minorUnits,
      currency: resolvedCurrency,
      ...(detectedCurrency ? { detectedCurrency } : {}),
      rawAmountText: rawStr,
      rawCurrencyText,
      ...(extra.ambiguous ? { ambiguous: true } : {}),
      ...(extra.warning ? { warning: extra.warning } : {}),
    };
  };

  if (dotCount === 0 && commaCount === 0) {
    return finish(s, '');
  }

  if (dotCount > 0 && commaCount > 0) {
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastComma > lastDot) {
      if (commaCount !== 1 || !/^\d{1,3}(?:\.\d{3})+,\d+$/.test(s)) {
        return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawStr}"`, { rawAmountText: rawStr, rawCurrencyText });
      }
      if (numberFormat === 'us') {
        return makeErrorResult('INVALID_AMOUNT', `EU-formatted monetary value "${rawStr}" conflicts with number_format="us"`, {
          rawAmountText: rawStr,
          rawCurrencyText,
        });
      }
      if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
      const [intWithDots, fracPart] = s.split(',') as [string, string];
      return finish(intWithDots.replace(/\./g, ''), fracPart);
    }
    if (dotCount !== 1 || !/^\d{1,3}(?:,\d{3})+\.\d+$/.test(s)) {
      return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawStr}"`, { rawAmountText: rawStr, rawCurrencyText });
    }
    if (numberFormat === 'eu') {
      return makeErrorResult('INVALID_AMOUNT', `US-formatted monetary value "${rawStr}" conflicts with number_format="eu"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
    const [intWithCommas, fracPart] = s.split('.') as [string, string];
    return finish(intWithCommas.replace(/,/g, ''), fracPart);
  }

  if (commaCount > 1) {
    if (!/^\d{1,3}(?:,\d{3})+$/.test(s)) {
      return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawStr}"`, { rawAmountText: rawStr, rawCurrencyText });
    }
    if (numberFormat === 'eu') {
      return makeErrorResult('INVALID_AMOUNT', `US-grouped monetary value "${rawStr}" conflicts with number_format="eu"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    return finish(s.replace(/,/g, ''), '');
  }

  if (dotCount > 1) {
    if (!/^\d{1,3}(?:\.\d{3})+$/.test(s)) {
      return makeErrorResult('INVALID_AMOUNT', `Invalid monetary value "${rawStr}"`, { rawAmountText: rawStr, rawCurrencyText });
    }
    if (numberFormat === 'us') {
      return makeErrorResult('INVALID_AMOUNT', `EU-grouped monetary value "${rawStr}" conflicts with number_format="us"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    return finish(s.replace(/\./g, ''), '');
  }

  if (commaCount === 1) {
    const [intPart, fracPart] = s.split(',') as [string, string];
    if (hadSpaceThousands) {
      if (numberFormat === 'us') {
        return makeErrorResult('INVALID_AMOUNT', `EU decimal comma "${rawStr}" conflicts with number_format="us"`, {
          rawAmountText: rawStr,
          rawCurrencyText,
        });
      }
      if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
      return finish(intPart, fracPart);
    }
    if (fracPart.length === 1 || fracPart.length === 2) {
      if (numberFormat === 'us') {
        return makeErrorResult('INVALID_AMOUNT', `EU decimal comma "${rawStr}" conflicts with number_format="us"`, {
          rawAmountText: rawStr,
          rawCurrencyText,
        });
      }
      if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
      return finish(intPart, fracPart);
    }
    if (fracPart.length === 3 && intPart.length >= 1 && intPart.length <= 3 && intPart !== '0') {
      if (numberFormat === 'us') return finish(`${intPart}${fracPart}`, '');
      if (numberFormat === 'eu') {
        if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
        return finish(intPart, fracPart);
      }
      if (alreadyMinorUnits) {
        return makeErrorResult(
          'AMBIGUOUS_NUMBER_FORMAT',
          `ambiguous monetary format "${rawStr}" (3 digits after comma); pass integer cents or number_format="us"`,
          { rawAmountText: rawStr, rawCurrencyText, ambiguous: true },
        );
      }
      return finish(`${intPart}${fracPart}`, '', {
        ambiguous: true,
        warning: `ambiguous monetary format "${rawStr}" (3 digits after comma); pass number_format="us" or "eu"`,
      });
    }
    if (numberFormat === 'us') {
      return makeErrorResult('INVALID_AMOUNT', `EU decimal comma "${rawStr}" conflicts with number_format="us"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
    return finish(intPart, fracPart);
  }

  // Single dot, 0 commas
  const [intPart, fracPart] = s.split('.') as [string, string];
  if (hadSpaceThousands) {
    if (numberFormat === 'eu') {
      return makeErrorResult('INVALID_AMOUNT', `US decimal dot "${rawStr}" conflicts with number_format="eu"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
    return finish(intPart, fracPart);
  }
  if (fracPart.length === 1 || fracPart.length === 2) {
    if (numberFormat === 'eu') {
      return makeErrorResult('INVALID_AMOUNT', `US decimal dot "${rawStr}" conflicts with number_format="eu"`, {
        rawAmountText: rawStr,
        rawCurrencyText,
      });
    }
    if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
    return finish(intPart, fracPart);
  }
  if (fracPart.length === 3 && intPart.length >= 1 && intPart.length <= 3 && intPart !== '0') {
    if (numberFormat === 'eu') return finish(`${intPart}${fracPart}`, '');
    if (numberFormat === 'us') {
      if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
      return finish(intPart, fracPart);
    }
    // 3-decimal ISO-4217 currencies (e.g. KWD 1.250, BHD 2.500) unambiguously use 3 fractional digits.
    if (!alreadyMinorUnits && exponent === 3) {
      return finish(intPart, fracPart);
    }
    if (alreadyMinorUnits) {
      return makeErrorResult(
        'AMBIGUOUS_NUMBER_FORMAT',
        `ambiguous monetary format "${rawStr}" (3 digits after dot); pass integer cents or number_format="eu"`,
        { rawAmountText: rawStr, rawCurrencyText, ambiguous: true },
      );
    }
    const preferThousands = Boolean(effectiveCurrencyForFormat && EU_DEFAULT_CURRENCIES.has(effectiveCurrencyForFormat));
    if (preferThousands) {
      return finish(`${intPart}${fracPart}`, '', {
        ambiguous: true,
        warning: `ambiguous monetary format "${rawStr}" (3 digits after dot); pass number_format="us" or "eu"`,
      });
    }
    // Non-EU 2-decimal currency with 3 digits after dot under auto: ambiguous AND would exceed 2-decimal precision
    return makeErrorResult(
      'AMBIGUOUS_NUMBER_FORMAT',
      `ambiguous monetary format "${rawStr}" (3 digits after dot); pass number_format="us" or "eu"`,
      { rawAmountText: rawStr, rawCurrencyText, ambiguous: true },
    );
  }
  if (numberFormat === 'eu') {
    return makeErrorResult('INVALID_AMOUNT', `US decimal dot "${rawStr}" conflicts with number_format="eu"`, {
      rawAmountText: rawStr,
      rawCurrencyText,
    });
  }
  if (alreadyMinorUnits) return rejectFractionalMinorUnits(rawStr);
  return finish(intPart, fracPart);
}

export function parseMoneyCentsDetailed(
  raw: unknown,
  opts: { numberFormat?: MoneyNumberFormat; currency?: string; alreadyCents?: boolean } = {},
): ParsedMoneyResult {
  const res = parseCanonicalMoney({
    rawAmount: raw,
    rawCurrency: opts.currency,
    numberFormat: opts.numberFormat,
    alreadyMinorUnits: opts.alreadyCents,
  });
  return {
    cents: res.minorUnits,
    ...(res.minorUnits !== undefined ? { minorUnits: res.minorUnits } : {}),
    ...(res.currency ? { currency: res.currency } : {}),
    ...(res.detectedCurrency ? { detectedCurrency: res.detectedCurrency } : {}),
    ...(res.ambiguous ? { ambiguous: true } : {}),
    ...(res.invalid ? { invalid: true } : {}),
    ...(res.errorCode ? { errorCode: res.errorCode } : {}),
    ...(res.warning ? { warning: res.warning } : {}),
  };
}

export function parseMoneyCents(
  raw: unknown,
  opts: { numberFormat?: MoneyNumberFormat; currency?: string; alreadyCents?: boolean } = {},
): number | undefined {
  return parseMoneyCentsDetailed(raw, opts).cents;
}

const SYMBOL_CURRENCIES_WINANSI: Readonly<Record<string, string>> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
};

const COMPACT_NUMBER_CACHE = new Map<string, Intl.NumberFormat>();
const CURRENCY_AFFIX_CACHE = new Map<string, { prefix: string; suffix: string }>();

function getCompactFormatter(currency: string | null, useSymbol: boolean): Intl.NumberFormat {
  const maxFracDigits = currency && getCurrencyMinorUnitExponent(currency) === 0 ? 0 : 1;
  const key = useSymbol && currency ? `SYM:${currency}:${maxFracDigits}` : `DEC:${maxFracDigits}`;
  let fmt = COMPACT_NUMBER_CACHE.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', {
      ...(useSymbol && currency ? { style: 'currency', currency } : { style: 'decimal' }),
      notation: 'compact',
      maximumFractionDigits: maxFracDigits,
    });
    COMPACT_NUMBER_CACHE.set(key, fmt);
  }
  return fmt;
}

function getCurrencyAffixes(currency: string): { prefix: string; suffix: string } {
  let cached = CURRENCY_AFFIX_CACHE.get(currency);
  if (!cached) {
    const parts = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).formatToParts(0);
    let prefix = '';
    let suffix = '';
    let seenInteger = false;
    for (const part of parts) {
      if (part.type === 'integer' || part.type === 'group' || part.type === 'decimal' || part.type === 'fraction') {
        seenInteger = true;
        continue;
      }
      if (part.type === 'minusSign' || part.type === 'plusSign') continue;
      const val = part.value.replace(/\u00a0/g, ' ');
      if (!seenInteger) {
        prefix += val;
      } else {
        suffix += val;
      }
    }
    cached = { prefix: prefix || `${currency} `, suffix };
    CURRENCY_AFFIX_CACHE.set(currency, cached);
  }
  return cached;
}

function toExactMinorBigInt(minorUnits: number | bigint): bigint | null {
  if (typeof minorUnits === 'bigint') return minorUnits;
  if (!Number.isFinite(minorUnits)) return null;
  return BigInt(Math.trunc(minorUnits));
}

function groupIntegerDigits(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Exact BigInt conversion from integer minor units to an ungrouped major-unit decimal string
 * respecting the ISO-4217 minor-unit exponent (0 for JPY/KRW/VND/etc., 3 for KWD/BHD/OMR/etc.,
 * 2 for USD/EUR/GBP/CHF/etc.). Never loses precision above Number.MAX_SAFE_INTEGER.
 */
export function minorUnitsToMajorString(
  minorUnits: number | bigint,
  currency?: string | null,
): string {
  const raw = toExactMinorBigInt(minorUnits);
  if (raw === null) return '';
  const exp = getCurrencyMinorUnitExponent(currency);
  if (exp === 0) return raw.toString();
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const scale = 10n ** BigInt(exp);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(exp, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

export interface FormatCanonicalMoneyOptions {
  compact?: boolean;
  includeCode?: boolean;
  symbol?: boolean;
  /** Drop trailing zero decimals when minorUnits is an exact multiple of 10^exponent. */
  trimTrailingZeroDecimals?: boolean;
  /** Restrict symbols to WinAnsi-safe prefixes ($, €, £, ¥); all other currencies use "<CODE> ". */
  winAnsiSafe?: boolean;
}

/**
 * Single canonical ISO-4217 money formatter shared across dashboard UI, buyer portals,
 * quote emails, quote PDFs, and migration summaries.
 *
 * Examples:
 * - formatCanonicalMoney(10000, 'JPY') -> '¥10,000'
 * - formatCanonicalMoney(10000, 'JPY', { symbol: false, includeCode: true }) -> 'JPY 10,000'
 * - formatCanonicalMoney(1250, 'KWD') -> 'KWD 1.250'
 * - formatCanonicalMoney(1000000, 'USD') -> '$10,000.00'
 * - formatCanonicalMoney(1000000, 'USD', { trimTrailingZeroDecimals: true }) -> '$10,000'
 */
export function formatCanonicalMoney(
  minorUnits: number | bigint,
  currency?: string | null,
  opts: FormatCanonicalMoneyOptions = {},
): string {
  const raw = toExactMinorBigInt(minorUnits);
  if (raw === null) return '';

  const rawCode = (currency ?? '').trim().toUpperCase();
  const validCode = /^[A-Z]{3}$/.test(rawCode) && KNOWN_ISO_CURRENCIES.has(rawCode);
  const code = validCode ? rawCode : '';
  const exp = getCurrencyMinorUnitExponent(code || undefined);
  const scale = 10n ** BigInt(exp);

  const useSymbol = opts.symbol !== false;
  const includeCode = opts.includeCode;

  if (opts.compact && code) {
    const major = Number(raw) / 10 ** exp;
    if (Number.isFinite(major)) {
      if (useSymbol && !opts.winAnsiSafe) {
        const formatted = getCompactFormatter(code, true).format(major).replace(/\u00a0/g, ' ');
        if (includeCode && !formatted.includes(code)) {
          return `${formatted} ${code}`;
        }
        return formatted;
      }
      const numPart = getCompactFormatter(code, false).format(Math.abs(major)).replace(/\u00a0/g, ' ');
      const sign = raw < 0n ? '-' : '';
      if (useSymbol && opts.winAnsiSafe) {
        const sym = SYMBOL_CURRENCIES_WINANSI[code];
        const base = sym ? `${sign}${sym}${numPart}` : `${sign}${code} ${numPart}`;
        return includeCode && sym ? `${base} ${code}` : base;
      }
      return includeCode === false ? `${sign}${numPart}` : `${sign}${code} ${numPart}`;
    }
  }

  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const whole = abs / scale;
  const fracRem = abs % scale;
  const isWhole = exp === 0 || fracRem === 0n;
  const fractionDigits = opts.trimTrailingZeroDecimals && isWhole ? 0 : exp;
  const groupedWhole = groupIntegerDigits(whole.toString());
  const fracStr = fractionDigits > 0 ? `.${fracRem.toString().padStart(exp, '0')}` : '';
  const numericPart = `${groupedWhole}${fracStr}`;
  const sign = neg ? '-' : '';

  if (!useSymbol) {
    if (includeCode === false || !code) return `${sign}${numericPart}`;
    return `${sign}${code} ${numericPart}`;
  }

  if (!code) {
    return `${sign}${numericPart}`;
  }

  if (opts.winAnsiSafe) {
    const sym = SYMBOL_CURRENCIES_WINANSI[code];
    if (sym) {
      const base = `${sign}${sym}${numericPart}`;
      return includeCode ? `${base} ${code}` : base;
    }
    return `${sign}${code} ${numericPart}`;
  }

  const winAnsiSym = SYMBOL_CURRENCIES_WINANSI[code];
  if (winAnsiSym) {
    const base = `${sign}${winAnsiSym}${numericPart}`;
    return includeCode ? `${base} ${code}` : base;
  }

  // Resolve currency prefix/suffix via Intl without ever converting BigInt into IEEE-754 floats.
  const affixes = getCurrencyAffixes(code);
  const formatted = `${sign}${affixes.prefix}${numericPart}${affixes.suffix}`;
  if (includeCode && !formatted.includes(code)) {
    return `${formatted} ${code}`;
  }
  return formatted;
}

/**
 * Exact BigInt FX conversion between ISO-4217 currencies using a major-unit FX rate expressed in
 * micro-units (1_000_000 = 1.000000). Accounts for 10^(exp(to) - exp(from)) whenever source and
 * target currencies have different decimal exponents (e.g., JPY 0 -> USD 2, KWD 3 -> USD 2).
 */
export function convertMinorUnitsWithFxMicros(
  minorUnits: number | bigint,
  fromCurrency: string,
  toCurrency: string,
  rateMicros: number | bigint,
  opts: { inverse?: boolean } = {},
): number {
  const rawMinor = toExactMinorBigInt(minorUnits);
  if (rawMinor === null) {
    throw new RangeError(`Invalid minorUnits value "${String(minorUnits)}"`);
  }
  const rateBig = typeof rateMicros === 'bigint' ? rateMicros : BigInt(Math.trunc(rateMicros));
  if (rateBig <= 0n) {
    throw new RangeError(`FX rateMicros must be positive, got "${String(rateMicros)}"`);
  }
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (from === to || rawMinor === 0n) {
    return Number(rawMinor);
  }

  const expFrom = getCurrencyMinorUnitExponent(from);
  const expTo = getCurrencyMinorUnitExponent(to);
  const expDiff = expTo - expFrom;
  const sign = rawMinor < 0n ? -1n : 1n;
  const abs = rawMinor < 0n ? -rawMinor : rawMinor;

  let num: bigint;
  let den: bigint;
  if (opts.inverse) {
    // Stored rate is to -> from: 1 major(to) = (rateBig / 1e6) major(from)
    // minor(to) = minor(from) * 1e6 * 10^(expTo - expFrom) / rateBig
    num = abs * 1_000_000n;
    den = rateBig;
  } else {
    // Direct rate from -> to: 1 major(from) = (rateBig / 1e6) major(to)
    // minor(to) = minor(from) * rateBig * 10^(expTo - expFrom) / 1e6
    num = abs * rateBig;
    den = 1_000_000n;
  }

  if (expDiff > 0) {
    num *= 10n ** BigInt(expDiff);
  } else if (expDiff < 0) {
    den *= 10n ** BigInt(-expDiff);
  }

  const converted = (num + den / 2n) / den;
  return Number(sign * converted);
}

/**
 * Exponent-aware FX conversion using a major-unit exchange rate (1 major unit of fromCurrency =
 * fxRateMajorToTargetMajor major units of toCurrency).
 *
 * Example: convertMinorUnitsWithFx(10_000, 'JPY', 'USD', 0.0067) === 6_700 ($67.00 USD cents).
 */
export function convertMinorUnitsWithFx(
  minorUnits: number,
  fromCurrency: string,
  toCurrency: string,
  fxRateMajorToTargetMajor: number,
): number {
  if (!Number.isFinite(minorUnits)) {
    throw new RangeError(`Invalid minorUnits value "${String(minorUnits)}"`);
  }
  if (!Number.isFinite(fxRateMajorToTargetMajor) || fxRateMajorToTargetMajor <= 0) {
    throw new RangeError(`Invalid FX rate "${String(fxRateMajorToTargetMajor)}"`);
  }
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (from === to || minorUnits === 0) {
    return Math.trunc(minorUnits);
  }
  const rateParts = numberToExactDecimalParts(fxRateMajorToTargetMajor);
  if (!rateParts) {
    throw new RangeError(`Invalid FX rate "${String(fxRateMajorToTargetMajor)}"`);
  }
  const rateNum = BigInt(`${rateParts.intDigits}${rateParts.fracDigits}`);
  const rateDen = 10n ** BigInt(rateParts.fracDigits.length);
  const expFrom = getCurrencyMinorUnitExponent(from);
  const expTo = getCurrencyMinorUnitExponent(to);
  const expDiff = expTo - expFrom;

  const rawMinor = BigInt(Math.trunc(minorUnits));
  const sign = rawMinor < 0n ? -1n : 1n;
  const abs = rawMinor < 0n ? -rawMinor : rawMinor;

  let num = abs * rateNum;
  let den = rateDen;
  if (expDiff > 0) {
    num *= 10n ** BigInt(expDiff);
  } else if (expDiff < 0) {
    den *= 10n ** BigInt(-expDiff);
  }
  const converted = (num + den / 2n) / den;
  return Number(sign * converted);
}
