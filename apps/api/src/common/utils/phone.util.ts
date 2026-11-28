/**
 * Phone utilities for comparing WhatsApp numbers.
 *
 * Meta sends `from` as digits only ("573001234567"), while numbers saved by people or seeds
 * often carry "+" or spaces ("+57 300 123 4567"). Comparisons must ignore that formatting.
 */

/**
 * Normalize a phone to digits only. Returns '' for empty values or values that are not a phone
 * (e.g. legacy merchants whose `whatsappNumber` holds the login email).
 */
export function normalizePhone(value: string | null | undefined): string {
  if (!value || value.includes('@')) return '';
  return value.replace(/\D/g, '');
}

/** True when both values are phones and have the same digits. */
export function isSamePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizePhone(a);
  return na !== '' && na === normalizePhone(b);
}
