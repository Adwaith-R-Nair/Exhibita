import { describe, expect, it } from 'vitest';
import { formatAmount, minorDigits, plainAmount } from '../../src/core/money';

describe('money in minor units', () => {
  it('knows how many decimal places each currency has', () => {
    expect(minorDigits('USD')).toBe(2);
    expect(minorDigits('JPY')).toBe(0);
    expect(minorDigits('KWD')).toBe(3);
  });

  it('formats amounts by the currency, not as cents', () => {
    expect(formatAmount(24900, 'USD')).toBe('$249.00');
    expect(formatAmount(5000, 'JPY')).toBe('¥5,000');
    expect(plainAmount(5000, 'JPY')).toBe('5000 JPY');
    expect(plainAmount(1234, 'KWD')).toBe('1.234 KWD');
  });

  // From https://docs.stripe.com/currencies.
  it.each(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'])('%s has no smaller unit', (c) => {
    for (const code of [c, c.toLowerCase()]) expect(plainAmount(500_000, code)).toBe(`500000 ${code}`);
    expect(formatAmount(500_000, c)).toMatch(/500,000$/);
  });

  it.each(['BHD', 'JOD', 'KWD', 'OMR', 'TND'])('%s has three decimals', (c) => {
    expect(plainAmount(500_000, c)).toBe(`500.000 ${c}`);
    expect(formatAmount(500_000, c)).toMatch(/500\.000$/);
  });

  // Written without decimals in most places, or with two special cases of their own (ISK, UGX), and sent in hundredths.
  it.each(['HUF', 'ISK', 'IDR', 'PKR', 'COP', 'UGX', 'TWD', 'ALL', 'LBP', 'MMK', 'LAK', 'YER', 'AFN', 'USD', 'EUR', 'GBP', 'INR'])('%s is sent in hundredths', (c) => {
    expect(plainAmount(500_000, c)).toBe(`5000.00 ${c}`);
    expect(formatAmount(500_000, c)).toMatch(/5,000\.00$/);
  });

  it('falls back to plain text for a code it does not know', () => {
    expect(formatAmount(24900, 'ZZ1')).toBe('249.00 ZZ1');
  });
});
