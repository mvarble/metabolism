/**
 * Barcode normalisation (research §3.7, SPEC §6.4).
 */

/** GS1 mod-10 check digit for the first n-1 digits. */
export function gtinCheckDigit(body: string): number {
  let sum = 0;
  // weights alternate 3,1 from the rightmost body digit
  for (let i = 0; i < body.length; i++) {
    const digit = body.charCodeAt(body.length - 1 - i) - 48;
    sum += digit * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Strip non-digits, left-pad to 14 digits, validate the check digit.
 * Returns null for anything that isn't a valid GTIN-8/12/13/14.
 */
export function normalizeGtin14(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  const g = digits.padStart(14, "0");
  const check = gtinCheckDigit(g.slice(0, 13));
  return check === Number(g[13]) ? g : null;
}
