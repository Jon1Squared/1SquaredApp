import { describe, expect, it } from 'vitest';
import {
  isValidIsoDate,
  parseKeyDateMultiParam,
  parseValidIsoDate,
  parseValidWeekStart,
  parseValidYearMonth,
  serializeKeyDateMultiParam,
} from '@/domain/keyDateUrlParams';

describe('keyDateUrlParams (R1046 & R1047)', () => {
  describe('R1047 date validation', () => {
    it('accepts real YYYY-MM-DD dates including leap day 2024-02-29', () => {
      expect(isValidIsoDate('2026-12-30')).toBe(true);
      expect(isValidIsoDate('2024-02-29')).toBe(true);
      expect(parseValidIsoDate(' 2027-01-15 ')).toBe('2027-01-15');
    });

    it('rejects non-dates and impossible calendar dates', () => {
      for (const bad of [
        undefined,
        '',
        'abc',
        '2026-02-30',
        '2026-02-29',
        '2026-13-01',
        '2026-00-01',
        '2026-04-31',
        '2026-1-5',
        "2026-01-01'; DROP TABLE key_dates;--",
      ]) {
        expect(isValidIsoDate(bad), `bad=${String(bad)}`).toBe(false);
        expect(parseValidIsoDate(bad), `bad=${String(bad)}`).toBeUndefined();
      }
    });

    it('validates month and week URL values with safe fallbacks', () => {
      expect(parseValidYearMonth('2026-01', '2026-12')).toBe('2026-01');
      expect(parseValidYearMonth('2026-12', '2026-01')).toBe('2026-12');
      expect(parseValidYearMonth('2026-13', '2026-12')).toBe('2026-12');
      expect(parseValidYearMonth('2026-00', '2026-12')).toBe('2026-12');
      expect(parseValidYearMonth('bad', '2026-12')).toBe('2026-12');

      expect(parseValidWeekStart('2026-12-30', '2026-01-01')).toBe('2026-12-28');
      expect(parseValidWeekStart('2026-02-30', '2026-12-30')).toBe('2026-12-28');
      expect(parseValidWeekStart('not-a-date', '2026-12-30')).toBe('2026-12-28');
    });
  });

  describe('R1046 cleared vs default multi-select encoding', () => {
    it('distinguishes omitted default, explicit all, and selected values', () => {
      expect(parseKeyDateMultiParam(undefined)).toEqual({ mode: 'default' });
      expect(parseKeyDateMultiParam('   ')).toEqual({ mode: 'default' });
      expect(parseKeyDateMultiParam('all')).toEqual({ mode: 'all' });
      expect(parseKeyDateMultiParam(' ALL ')).toEqual({ mode: 'all' });
      expect(parseKeyDateMultiParam('TM-1, TM-2')).toEqual({
        mode: 'selected',
        values: ['TM-1', 'TM-2'],
      });
    });

    it('serialises empty selection as all, defaults as empty string, and custom selections as CSV', () => {
      expect(serializeKeyDateMultiParam([], ['TM-1'])).toBe('all');
      expect(serializeKeyDateMultiParam(['TM-1', 'TM-2'], ['TM-2', 'TM-1'])).toBe('');
      expect(serializeKeyDateMultiParam(['TM-1'], ['TM-1', 'TM-2'])).toBe('TM-1');
    });
  });
});
