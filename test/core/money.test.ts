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

  it('falls back to plain text for a code it does not know', () => {
    expect(formatAmount(24900, 'ZZ1')).toBe('249.00 ZZ1');
  });
});
