# @propeller-commerce/propeller-v2-adyen

Adyen payments for Propeller orders: the Adyen Checkout API **Advanced flow**
(`/paymentMethods`, `/payments`, `/payments/details`) with Adyen's Drop-in or
Components in your storefront, and the Standard webhook driving the Propeller
payment and order status through `@propeller-commerce/propeller-sdk-v2`.

> **Server-side only.** The API keys and HMAC keys must never reach a browser.
> Only the account's **client key** goes to the page (Drop-in needs it).

Zero runtime dependencies: Checkout API calls use the global `fetch`, the
webhook HMAC uses `node:crypto`. Framework-agnostic: the host owns the routes.

## Install

```bash
npm install @propeller-commerce/propeller-v2-adyen @propeller-commerce/propeller-sdk-v2
npm install @adyen/adyen-web   # in the storefront, for Drop-in
```

## The inputs

```ts
new AdyenProvider(
  {
    accounts: [
      {
        merchantAccount: 'PropellerUS',     // Adyen merchant account code
        apiKey: '…',                       // Checkout API key (X-API-Key)
        hmacKey: '…',                      // hex HMAC key of the Standard webhook posting to you
        clientKey: 'test_…',               // public, for Drop-in
        environment: 'test',               // 'test' | 'live'
        liveUrlPrefix: '…',                // live only: Customer Area → Developers → API URLs
        currencies: ['USD'],               // payments pick the account by currency
      },
      // more accounts (e.g. one per region / currency)
    ],
    apiVersion: 'v72',                     // optional
    paidOrderStatus: 'NEW',                // optional; the tenant workflow must allow UNFINISHED → it
  },
  { client, logger },                      // Propeller SDK client (see below), optional logger
);
```

Notifications are matched to an account by `merchantAccountCode` and verified
with that account's HMAC key.

## Host wiring

The SDK client must run in `direct` mode with the **order-editor key**, and
`paymentCreate` / `paymentUpdate` must be in `orderEditorMutations` (the list
replaces the SDK default, so repeat its entries):

```ts
const client = new GraphQLClient({
  endpoint, apiKey, orderEditorApiKey, securityMode: 'direct',
  orderEditorMutations: ['orderSetStatus', 'triggerQuoteSendRequest', 'triggerOrderSendConfirm', 'paymentCreate', 'paymentUpdate'],
});
```

The package adds its own two lookups (order total, payment) to that list.

## Usage

The order is placed in Propeller as `UNFINISHED` first (as with the Mollie /
MultiSafepay packages). Amount, currency and reference always come from the
order on the server — never from the browser.

1. **Register the payment** (once per order; idempotent):
   `await provider.createPayment({ orderId, amount, currency, method, userId })`
   → `{ paymentId: String(orderId), orderId }`. Then show your Drop-in page.
2. **Payment methods** for Drop-in:
   `await provider.paymentMethods({ amount, currency, countryCode, shopperLocale })`
   → `{ paymentMethodsResponse, clientKey, environment, amount }`.
3. **Drop-in `onSubmit`** → your route → `provider.submitPayment({ orderId, amount, currency, stateData: state.data, returnUrl, origin, shopperIP })`
   → `{ resultCode, action? }` → `actions.resolve({ resultCode, action })`.
   Only `paymentMethod`, `browserInfo`, `riskData`, `billingAddress`,
   `clientStateDataIndicator` and `storePaymentMethod` (with a `shopperReference`)
   are taken from `state.data`. `refusalReason` is never returned.
4. **Drop-in `onAdditionalDetails`**, and the **`returnUrl`** after a redirect
   (GET `?redirectResult=` or a form POST), → `provider.submitDetails({ currency, stateData })`
   → `{ resultCode, action?, orderId? }`. A redirect payment is only authorised
   after this call — the return route must make it. Send `Refused` / `Cancelled`
   / `Error` back to the pay page of the same order.
5. **Webhook** (Standard, JSON, HMAC) → `provider.handleNotification(body)`:

   ```ts
   const result = await provider.handleNotification(JSON.parse(rawBody));
   if (!result.authentic) return new Response('unauthorized', { status: 401 }); // Adyen retries
   if (result.retry) return new Response('retry later', { status: 500 });      // Propeller write failed
   return new Response('[accepted]', { status: 200 });
   ```

   `handleNotification` never throws. A non-authentic item (unknown merchant,
   bad HMAC) is not processed; answering 401 makes Adyen keep retrying (up to
   30 days), so a wrong key shows up as a failing webhook and recovers once fixed.
6. **Return page**: `provider.getPaymentStatus(orderId)` (read-only) →
   `{ status, orderStatus, settled }` from Propeller, which the webhook keeps
   current (Adyen has no "get payment" endpoint). While the order is still
   UNFINISHED, a failure left by an earlier attempt reads as `PENDING`.

## Status mapping

Adyen captures automatically by default, so a successful authorisation is paid.

| eventCode, success | Propeller transaction | payStatus | order | confirmation + cart |
|---|---|---|---|---|
| AUTHORISATION, true | PAY / SUCCESS | PAID | `paidOrderStatus` (NEW) | yes, once |
| AUTHORISATION, false | PAY / FAILED | FAILED | UNFINISHED | no |
| CANCELLATION, true | CANCEL_AUTHORIZATION / SUCCESS | CANCELLED | UNFINISHED | no |
| REFUND, CANCEL_OR_REFUND, true (placed order) | REFUND / SUCCESS (refund amount) | PAID | unchanged | no |
| CHARGEBACK (placed order) | CHARGEBACK / SUCCESS | CHARGEBACK | unchanged | no |
| anything else | — (logged, acknowledged) | | | |

Each event is a transaction keyed by its `pspReference` on the order's single
Propeller payment (`paymentId` = order id). The Adyen `reference` /
`merchantOrderReference` is the order id; other references (e.g. invoices) are
acknowledged and ignored.

## Guards

- A payment event must pay the order's own total (`order.total.net`) in its
  currency; otherwise nothing is written.
- A placed order is never moved back to UNFINISHED; a refund keeps its status.
- A redelivered event whose transaction is already recorded only finishes the
  order update. A second successful payment on a PAID order is recorded and
  logged as an error (refund one charge in Adyen).
- Notifications for the same order are applied one at a time (per process).
- When the payment was never registered, the webhook creates it.

## Public API

| Export | What |
|---|---|
| `AdyenProvider` | `createPayment`, `paymentMethods`, `submitPayment`, `submitDetails`, `handleNotification`, `getPaymentStatus`, `accountFor` |
| `AdyenGateway`, `AdyenApiError`, `checkoutBaseUrl` | The three Checkout calls over `fetch` (usable without Propeller, e.g. for invoices) |
| `verifyNotificationHmac`, `calculateNotificationHmac`, `notificationSigningString` | Standard-webhook HMAC |
| `classifyNotification` | eventCode → Propeller status tuple |
| `accountForCurrency`, `accountForMerchant` | Account selection |
| `toMinorUnits`, `fromMinorUnits`, `currencyDecimals`, `toCents`, `matchesOrderTotal` | Amounts |
| `isSettledStatus`, `consoleLogger`, `noopLogger`, `OrderStatus`, SDK status enums | Helpers |

## Testing

- `npm run validate` — typecheck, jest (with Adyen's official HMAC test vector), build.
- `npm run build && node scripts/live-smoke.mjs <path/to/.env> [US CA]` — live
  calls against the Adyen **test** Checkout API per account (`ADYEN_<ID>_*`
  keys): payment methods, an authorised Visa, a refusal (holder name
  `DECLINED`), a 3DS2 redirect. Refuses live accounts; prints no keys.

## Notes and limitations

- Manual capture (CAPTURE as the paid event), tokenised/recurring payments and
  refunds initiated from Propeller are not implemented.
- The per-order lock is in-process; with several webhook workers use a shared lock.
- `currencyDecimals` follows ISO 4217 via `Intl`; Adyen differs for a few
  currencies (CLP, ISK, IDR…).

## License

MIT
