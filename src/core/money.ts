// Amounts arrive in minor units, as Stripe-compatible processors send them. Not every currency has
// cents: 5000 JPY is five thousand yen, and some currencies have three decimal places.

/**
 * Currencies the processor does not send in hundredths, from https://docs.stripe.com/currencies. Never asked of
 * Intl: that gives the decimals people usually write, which are none for HUF, IDR or COP, all sent in hundredths.
 * ISK and UGX count as having no decimals too, and are still sent in hundredths (the page's special cases).
 */
const MINOR_DIGITS: ReadonlyMap<string, number> = new Map([
  ...['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'].map((c) => [c, 0] as const),
  ...['BHD', 'JOD', 'KWD', 'OMR', 'TND'].map((c) => [c, 3] as const),
]);

/** Decimal places of a currency's minor unit as the processor sends it (2 for USD, 0 for JPY, 3 for KWD). */
export const minorDigits = (currency: string): number => MINOR_DIGITS.get(currency.toUpperCase()) ?? 2;

/** Whether two currency codes are the same one. A record that names none is taken to be in the other's. */
export const sameCurrency = (a: string | null | undefined, b: string): boolean => !a || a.toUpperCase() === b.toUpperCase();

/** "$249.00", "¥5,000"; an unknown currency code falls back to "249.00 XYZ". */
export function formatAmount(amount: number, currency: string): string {
  const digits = minorDigits(currency);
  const major = amount / 10 ** digits;
  try {
    return major.toLocaleString('en-US', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits });
  } catch {
    return `${major.toFixed(digits)} ${currency}`;
  }
}

/** "249.00 USD", "5000 JPY": plain text for titles and comments. */
export function plainAmount(amount: number, currency: string): string {
  const digits = minorDigits(currency);
  return `${(amount / 10 ** digits).toFixed(digits)} ${currency}`;
}
