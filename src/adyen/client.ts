/**
 * AdyenGateway — the three Checkout API calls of the Advanced flow, over the
 * global `fetch` (no `@adyen/api-library`: 12 MB for three POSTs).
 *
 * @see https://docs.adyen.com/online-payments/build-your-integration/advanced-flow
 */

import type { AdyenAccount } from '../types';

export const ADYEN_TEST_CHECKOUT_URL = 'https://checkout-test.adyen.com';
export const DEFAULT_API_VERSION = 'v72';

/** Checkout API base URL for an account (test, or live with its prefix). */
export function checkoutBaseUrl(account: AdyenAccount, version = DEFAULT_API_VERSION): string {
  if (account.environment === 'live') {
    if (!account.liveUrlPrefix) {
      throw new Error(`Adyen account ${account.merchantAccount}: liveUrlPrefix is required in live mode.`);
    }
    return `https://${account.liveUrlPrefix}-checkout-live.adyenpayments.com/checkout/${version}`;
  }
  return `${ADYEN_TEST_CHECKOUT_URL}/${version}`;
}

/** A non-2xx Checkout API response. The message never contains the API key. */
export class AdyenApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errorCode?: string,
    readonly errorType?: string,
    readonly pspReference?: string
  ) {
    super(`Adyen API ${status}${errorCode ? ` (${errorCode})` : ''}: ${message}`);
    this.name = 'AdyenApiError';
  }
}

export class AdyenGateway {
  private readonly baseUrl: string;

  constructor(private readonly account: AdyenAccount, version = DEFAULT_API_VERSION, private readonly timeoutMs = 30000) {
    if (!account?.apiKey) throw new Error(`Adyen account ${account?.merchantAccount ?? '?'}: apiKey is required.`);
    if (!account.merchantAccount) throw new Error('Adyen account: merchantAccount is required.');
    this.baseUrl = checkoutBaseUrl(account, version);
  }

  /** POST /paymentMethods — `merchantAccount` is added here. */
  paymentMethods(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post('/paymentMethods', { ...body, merchantAccount: this.account.merchantAccount });
  }

  /** POST /payments — `merchantAccount` is added here. */
  payments(body: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    return this.post('/payments', { ...body, merchantAccount: this.account.merchantAccount }, idempotencyKey);
  }

  /** POST /payments/details. */
  paymentsDetails(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post('/payments/details', body);
  }

  private async post(
    path: string,
    body: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-Key': this.account.apiKey,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: Record<string, unknown> | undefined;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      throw new AdyenApiError(
        res.status,
        typeof json?.message === 'string' ? json.message : text.slice(0, 200) || res.statusText,
        typeof json?.errorCode === 'string' ? json.errorCode : undefined,
        typeof json?.errorType === 'string' ? json.errorType : undefined,
        typeof json?.pspReference === 'string' ? json.pspReference : undefined
      );
    }
    if (!json) throw new AdyenApiError(res.status, 'empty or non-JSON response');
    return json;
  }
}
