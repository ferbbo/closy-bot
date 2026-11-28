import { isSamePhone, normalizePhone } from './phone.util';

describe('phone.util', () => {
  describe('normalizePhone', () => {
    it('keeps only digits', () => {
      expect(normalizePhone('+57 300 123 4567')).toBe('573001234567');
      expect(normalizePhone('573001234567')).toBe('573001234567');
    });

    it('returns empty for empty values and emails', () => {
      expect(normalizePhone('')).toBe('');
      expect(normalizePhone(null)).toBe('');
      expect(normalizePhone(undefined)).toBe('');
      expect(normalizePhone('dueno@restaurante.co')).toBe('');
    });
  });

  describe('isSamePhone', () => {
    it('matches Meta "from" (no plus) against a stored number with plus', () => {
      expect(isSamePhone('573001234567', '+573001234567')).toBe(true);
      expect(isSamePhone('+57 300 123 4567', '573001234567')).toBe(true);
    });

    it('does not match different numbers', () => {
      expect(isSamePhone('573001234567', '573001234568')).toBe(false);
    });

    it('never matches empty values or emails', () => {
      expect(isSamePhone('', '')).toBe(false);
      expect(isSamePhone('573001234567', 'dueno@restaurante.co')).toBe(false);
      expect(isSamePhone(null, null)).toBe(false);
    });
  });
});
