// SPEC §6.4 GTIN rule: strip non-digits, left-pad to 14, validate check digit.

export function gtinCheckDigitValid(gtin14: string): boolean {
  if (!/^\d{14}$/.test(gtin14)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    const d = gtin14.charCodeAt(i) - 48;
    sum += d * (i % 2 === 0 ? 3 : 1);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === gtin14.charCodeAt(13) - 48;
}

/** Returns the GTIN-14, or null when it isn't a valid GTIN-8/12/13/14. */
export function normalizeGtin(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 14) return null;
  const g = digits.padStart(14, '0');
  return gtinCheckDigitValid(g) ? g : null;
}
