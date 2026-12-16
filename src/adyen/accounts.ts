import type { AdyenAccount } from '../types';

/** The account that takes payments in `currency`, or undefined. */
export function accountForCurrency(accounts: AdyenAccount[], currency: string): AdyenAccount | undefined {
  const cur = (currency || '').trim().toUpperCase();
  return accounts.find((a) => a.currencies.some((c) => c.trim().toUpperCase() === cur));
}

/** The account a notification belongs to (`merchantAccountCode`), or undefined. */
export function accountForMerchant(accounts: AdyenAccount[], merchantAccountCode: string): AdyenAccount | undefined {
  return accounts.find((a) => a.merchantAccount === merchantAccountCode);
}
