/**
 * Pure URL parsing & validation helpers for Key dates diary filters (`R1046`, `R1047`).
 */

export const KEY_DATE_FILTER_ALL = 'all';

export type ParsedKeyDateMultiParam =
  | { readonly mode: 'default' }
  | { readonly mode: 'all' }
  | { readonly mode: 'selected'; readonly values: string[] };

/**
 * Returns true iff `raw` is a real calendar date formatted strictly as `YYYY-MM-DD`
 * (`R1047`). Rejects strings like `'abc'`, `'2026-02-30'`, `'2026-02-29'`, `'2026-13-01'`.
 */
export function isValidIsoDate(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 1000 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Returns the trimmed ISO `YYYY-MM-DD` string if valid, otherwise `undefined` (`R1047`).
 */
export function parseValidIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return isValidIsoDate(trimmed) ? trimmed : undefined;
}

/**
 * Returns a valid `YYYY-MM` string (`01`..`12`), or `fallbackYearMonth` otherwise (`R1047`).
 */
export function parseValidYearMonth(
  raw: string | undefined,
  fallbackYearMonth: string,
): string {
  if (!raw) return fallbackYearMonth;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (!match) return fallbackYearMonth;
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (y < 1000 || y > 9999 || m < 1 || m > 12) return fallbackYearMonth;
  return trimmed;
}

function startOfWeekIsoUtc(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  const day = dt.getUTCDay();
  const diffToMon = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diffToMon);
  return dt.toISOString().slice(0, 10);
}

/**
 * Parses a URL `week` parameter into the Monday ISO `YYYY-MM-DD` date of that week,
 * falling back to the week of `fallbackTodayIso` if invalid (`R1047`).
 */
export function parseValidWeekStart(
  raw: string | undefined,
  fallbackTodayIso: string,
): string {
  const valid = parseValidIsoDate(raw);
  return startOfWeekIsoUtc(valid ?? fallbackTodayIso);
}

/**
 * Distinguishes "not set" (defaults apply), "cleared" (`all` -> every permitted team
 * or every non-superseded status), and explicit comma-separated selections (`R1046`).
 */
export function parseKeyDateMultiParam(
  raw: string | undefined,
): ParsedKeyDateMultiParam {
  if (!raw || !raw.trim()) {
    return { mode: 'default' };
  }
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === KEY_DATE_FILTER_ALL) {
    return { mode: 'all' };
  }
  const values = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.toLowerCase() !== KEY_DATE_FILTER_ALL);
  if (values.length === 0) {
    return { mode: 'default' };
  }
  return { mode: 'selected', values };
}

/**
 * Serialises a multi-select Key dates filter for the URL (`R1046`):
 * - empty (`[]`) -> `'all'` (explicitly cleared, distinct from omitted defaults)
 * - exact match with `defaults` set -> `''` (omit from URL)
 * - otherwise -> comma-separated values
 */
export function serializeKeyDateMultiParam(
  selected: readonly string[],
  defaults: readonly string[],
): string {
  if (selected.length === 0) {
    return KEY_DATE_FILTER_ALL;
  }
  const selSet = new Set(selected);
  const defSet = new Set(defaults);
  if (selSet.size === defSet.size && [...selSet].every((v) => defSet.has(v))) {
    return '';
  }
  return selected.join(',');
}
