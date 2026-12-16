import type { GraphQLClient } from '@propeller-commerce/propeller-sdk-v2';
import type { Logger } from './logger';

/** One Adyen merchant account (e.g. one per region/currency). */
export interface AdyenAccount {
  /** Adyen merchant account code, e.g. `PropellerUS`. */
  merchantAccount: string;
  /** Checkout API key (`X-API-Key`). Server-only. */
  apiKey: string;
  /** Hex HMAC key of the Standard webhook that posts to this host. */
  hmacKey: string;
  /** Public client key (`test_…` / `live_…`) for Drop-in / Components. */
  clientKey: string;
  environment: 'test' | 'live';
  /** Live endpoint prefix (Customer Area → Developers → API URLs). Required when `environment` is live. */
  liveUrlPrefix?: string;
  /** ISO 4217 currencies this account is used for, e.g. `['USD']`. */
  currencies: string[];
}

export interface AdyenProviderConfig {
  /** At least one account. Payments pick by currency, notifications by `merchantAccountCode`. */
  accounts: AdyenAccount[];
  /** Checkout API version (default `v72`). */
  apiVersion?: string;
  /**
   * Order status a confirmed payment moves the UNFINISHED order to (default
   * `NEW`, as in the Mollie/MSP packages). The tenant's order-status workflow
   * must allow UNFINISHED -> this status.
   */
  paidOrderStatus?: string;
}

export interface AdyenProviderHost {
  /** Propeller SDK client in `direct` mode with `orderEditorApiKey`, and `paymentCreate` / `paymentUpdate` in `orderEditorMutations`. */
  client: GraphQLClient;
  logger?: Logger;
}

/** Register the Propeller payment for an order (before Drop-in is shown). */
export interface CreatePaymentArgs {
  orderId: number;
  /** Major units, e.g. `"13.39"` — the order's own total, read server-side. */
  amount: string | number;
  currency: string;
  /** Propeller pay-method code the shopper chose. */
  method: string;
  userId?: number;
  anonymousId?: number;
  /** Accepted for drop-in compatibility with the other PSP packages' args; unused. */
  description?: string;
  redirectUrl?: string;
}

export interface CreatePaymentResult {
  /** The Propeller payment id: the order id as a string. */
  paymentId: string;
  orderId: number;
}

export interface PaymentMethodsArgs {
  amount: string | number;
  currency: string;
  /** ISO 3166-1 alpha-2, e.g. `US`. */
  countryCode?: string;
  /** e.g. `en-US`. */
  shopperLocale?: string;
  /** Returns the shopper's stored cards too (min. 3 chars, no PII). */
  shopperReference?: string;
}

/** Everything Drop-in needs: `new AdyenCheckout({ clientKey, environment, paymentMethodsResponse, amount })`. */
export interface PaymentMethodsResult {
  paymentMethodsResponse: Record<string, unknown>;
  clientKey: string;
  environment: 'test' | 'live';
  /** Adyen amount (minor units). */
  amount: { value: number; currency: string };
}

export interface SubmitPaymentArgs {
  orderId: number;
  /** Major units — the order's own total, read server-side, never from the browser. */
  amount: string | number;
  currency: string;
  /**
   * Drop-in's `onSubmit` `state.data`. Only `paymentMethod`, `browserInfo`,
   * `riskData`, `billingAddress`, `clientStateDataIndicator` and
   * `storePaymentMethod` are taken from it; amount, reference and merchant
   * account always come from the server.
   */
  stateData: Record<string, unknown>;
  /** Where Adyen sends the shopper back after a redirect (3DS, wallets). */
  returnUrl: string;
  /** Scheme + host of the shop page, required for browser 3DS2. */
  origin?: string;
  shopperIP?: string;
  shopperEmail?: string;
  /** Needed to store a card (`storePaymentMethod`); min. 3 chars, no PII. */
  shopperReference?: string;
  countryCode?: string;
  shopperLocale?: string;
}

export interface SubmitPaymentResult {
  /** Adyen `resultCode`: Authorised, Refused, RedirectShopper, Pending, … */
  resultCode: string;
  /** Pass to Drop-in (`actions.resolve({ resultCode, action })`). */
  action?: Record<string, unknown>;
  pspReference?: string;
  orderId: number;
}

export interface SubmitDetailsArgs {
  /** Picks the merchant account (the order's currency). */
  currency: string;
  /** Drop-in's `onAdditionalDetails` `state.data` (`details`, `paymentData`), or `{ details: { redirectResult } }` from the return URL. */
  stateData: Record<string, unknown>;
}

export interface SubmitDetailsResult {
  resultCode: string;
  action?: Record<string, unknown>;
  pspReference?: string;
  /** The Propeller order id from Adyen's `merchantReference`, when it is one. */
  orderId?: number;
}

/** One Standard-webhook item (`notificationItems[].NotificationRequestItem`). */
export interface NotificationRequestItem {
  pspReference: string;
  originalReference?: string;
  merchantAccountCode: string;
  merchantReference: string;
  amount: { value: number; currency: string };
  eventCode: string;
  /** The string `"true"` or `"false"`. */
  success: string;
  eventDate?: string;
  paymentMethod?: string;
  reason?: string;
  additionalData?: Record<string, string>;
}

export interface NotificationItemResult {
  ok: boolean;
  pspReference: string;
  eventCode: string;
  orderId?: number;
  error?: string;
  /** The update failed on an exception (Propeller down, write refused): worth a redelivery. */
  retry?: boolean;
}

export interface HandleNotificationResult {
  /** Every item was processed. */
  ok: boolean;
  /**
   * Every item came from a configured merchant account with a valid HMAC.
   * When false, answer non-2xx so Adyen keeps retrying (a wrong key is then
   * visible in the Customer Area and recoverable); otherwise answer
   * `[accepted]`, whatever `ok` says.
   */
  authentic: boolean;
  /**
   * An authentic item failed on an exception. Answer 5xx so Adyen redelivers
   * the batch later (it retries for up to 30 days); the guards make the replay
   * of already-applied items a no-op.
   */
  retry: boolean;
  results: NotificationItemResult[];
}

export interface PaymentStatusResult {
  ok: boolean;
  /** The Propeller payment id (= order id). */
  paymentId: string;
  /** The order's pay status (`paymentData.status`): OPEN, PAID, FAILED, … */
  status?: string;
  /** The order status: UNFINISHED until the payment is confirmed. */
  orderStatus?: string;
  /** True once the webhook confirmed the payment (clear the local cart). */
  settled?: boolean;
  orderId?: number;
  error?: string;
}
