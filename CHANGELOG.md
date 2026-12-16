# Changelog

All notable changes to `@propeller-commerce/propeller-v2-adyen` are documented
here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once it reaches 1.0. Until then (the `0.x` line) the public API may change
between minor versions.

## [0.1.1] - 2026-12-16

### Changed

- README and the `merchantAccount` doc comment use a generic example merchant
  account code (`PropellerUS`). Documentation only, no code change.

## [0.1.0] - 2026-12-16

### Added

- `AdyenProvider`: Adyen Checkout API Advanced flow (Drop-in / Components) for
  Propeller orders — `createPayment` (idempotent Propeller payment),
  `paymentMethods`, `submitPayment`, `submitDetails`, `handleNotification`
  (Standard webhook, per-account HMAC), `getPaymentStatus`.
- Several merchant accounts, picked by currency (payments) and
  `merchantAccountCode` (notifications).
- `paidOrderStatus` for tenants whose workflow does not allow UNFINISHED → NEW.
- Webhook guards: order-total match, no regress of placed orders, idempotent
  redelivery (transaction keyed by `pspReference`), duplicate-payment flagging,
  per-order serialisation, `retry` signal for failed Propeller writes.
- `AdyenGateway` over `fetch` (test + live endpoints), HMAC helpers verified
  against Adyen's official test vector, `scripts/live-smoke.mjs`.
