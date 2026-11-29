// Amounts arrive in minor units, as Stripe-compatible processors send them. Not every currency has
// cents: 5000 JPY is five thousand yen, and some currencies have three decimal places.

/** Decimal places of a currency's minor unit (2 for USD, 0 for JPY, 3 for KWD). */
export function minorDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** "$249.00", "¥5,000"; an unknown currency code falls back to "249.00 XYZ". */
export function formatAmount(amount: number, currency: string): string {
  const digits = minorDigits(currency);
  const major = amount / 10 ** digits;
  try {
    return major.toLocaleString('en-US', { style: 'currency', currency });
  } catch {
    return `${major.toFixed(digits)} ${currency}`;
  }
}

/** "249.00 USD", "5000 JPY": plain text for titles and comments. */
export function plainAmount(amount: number, currency: string): string {
  const digits = minorDigits(currency);
  return `${(amount / 10 ** digits).toFixed(digits)} ${currency}`;
}
