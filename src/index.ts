/**
 * @propeller-commerce/propeller-v2-adyen
 *
 * Adyen PSP payment provider (Checkout API, Advanced flow with Drop-in /
 * Components) for the Propeller eCommerce V2 platform. Server-side,
 * framework-agnostic, zero runtime dependencies (global `fetch` + `crypto`).
 * The host owns the HTTP routes and injects a configured Propeller SDK
 * `GraphQLClient`.
 */

export { AdyenProvider, isSettledStatus } from './AdyenProvider';

export type {
  AdyenAccount,
  AdyenProviderConfig,
  AdyenProviderHost,
  CreatePaymentArgs,
  CreatePaymentResult,
  PaymentMethodsArgs,
  PaymentMethodsResult,
  SubmitPaymentArgs,
  SubmitPaymentResult,
  SubmitDetailsArgs,
  SubmitDetailsResult,
  NotificationRequestItem,
  NotificationItemResult,
  HandleNotificationResult,
  PaymentStatusResult,
} from './types';

export type { Logger, LogLevel } from './logger';
export { consoleLogger, noopLogger } from './logger';

export { OrderStatus } from './enums';
export type { OrderStatusValue } from './enums';
export { PaymentStatuses, TransactionTypes, TransactionStatuses } from '@propeller-commerce/propeller-sdk-v2';

// Adyen helpers — usable without Propeller (e.g. paying invoices).
export { AdyenGateway, AdyenApiError, checkoutBaseUrl, ADYEN_TEST_CHECKOUT_URL, DEFAULT_API_VERSION } from './adyen/client';
export { accountForCurrency, accountForMerchant } from './adyen/accounts';
export { verifyNotificationHmac, calculateNotificationHmac, notificationSigningString } from './adyen/hmac';
export { classifyNotification } from './adyen/statusLadder';
export type { AdyenEventSnapshot, PropellerStatusOutcome } from './adyen/statusLadder';
export { toCents, toMinorUnits, fromMinorUnits, currencyDecimals, matchesOrderTotal } from './propeller/amounts';
