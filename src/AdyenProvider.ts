/**
 * AdyenProvider — Adyen Checkout (Advanced flow, Drop-in/Components) for
 * Propeller orders.
 *
 *   1. `createPayment(args)` — register the Propeller payment (status OPEN) for
 *      an UNFINISHED order before Drop-in is shown. Idempotent per order.
 *   2. `paymentMethods(args)` — what Drop-in needs (methods, client key, amount).
 *   3. `submitPayment(args)` / `submitDetails(args)` — Drop-in's `onSubmit` /
 *      `onAdditionalDetails` (and the redirect return). They return Adyen's
 *      `resultCode` + `action` for the shopper's screen and write NOTHING to
 *      Propeller.
 *   4. `handleNotification(body)` — the Standard webhook: verifies each item's
 *      HMAC, then updates the Propeller payment + order. The only writer of
 *      order/payment status, as in the Mollie/MSP packages.
 *   5. `getPaymentStatus(orderId)` — read-only status from Propeller for the
 *      return page (Adyen has no "get payment" endpoint).
 *
 * The Propeller payment id is the order id (one payment per order, as in the
 * MSP package); each Adyen event is appended as a transaction keyed by its
 * `pspReference`. `reference` / `merchantOrderReference` sent to Adyen is the
 * order id, so notifications map straight back to the order.
 */

import { PaymentStatuses, TransactionTypes, type GraphQLClient } from '@propeller-commerce/propeller-sdk-v2';
import { AdyenGateway, DEFAULT_API_VERSION } from './adyen/client';
import { accountForCurrency, accountForMerchant } from './adyen/accounts';
import { verifyNotificationHmac } from './adyen/hmac';
import { classifyNotification } from './adyen/statusLadder';
import { createPropellerPayment, updatePropellerPayment } from './propeller/payments';
import {
  fetchOrderTotal,
  fetchPropellerPayment,
  routeOrderLookupToOrderEditorKey,
  setPropellerOrderStatus,
} from './propeller/orders';
import { fromMinorUnits, matchesOrderTotal, toCents, toMinorUnits } from './propeller/amounts';
import { OrderStatus } from './enums';
import { consoleLogger, type Logger } from './logger';
import type {
  AdyenAccount,
  AdyenProviderConfig,
  AdyenProviderHost,
  CreatePaymentArgs,
  CreatePaymentResult,
  HandleNotificationResult,
  NotificationItemResult,
  NotificationRequestItem,
  PaymentMethodsArgs,
  PaymentMethodsResult,
  PaymentStatusResult,
  SubmitDetailsArgs,
  SubmitDetailsResult,
  SubmitPaymentArgs,
  SubmitPaymentResult,
} from './types';

/**
 * Notifications for the same order are applied one at a time: each one reads
 * the order and payment, checks, then writes, so a duplicate or a stale
 * refusal racing the success must not interleave.
 * ponytail: per-process lock; run one webhook worker, or use a shared lock
 * (DB row / Redis) when the host scales out.
 */
const orderLocks = new Map<number, Promise<unknown>>();
function withOrderLock<T>(orderId: number, fn: () => Promise<T>): Promise<T> {
  const previous = orderLocks.get(orderId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.catch(() => undefined);
  orderLocks.set(orderId, settled);
  void settled.then(() => {
    if (orderLocks.get(orderId) === settled) orderLocks.delete(orderId);
  });
  return run;
}

/** `state.data` fields a browser may set on /payments; everything else is the server's. */
const STATE_DATA_FIELDS = ['paymentMethod', 'browserInfo', 'riskData', 'billingAddress', 'clientStateDataIndicator'] as const;

export class AdyenProvider {
  private readonly accounts: AdyenAccount[];
  private readonly apiVersion: string;
  private readonly paidOrderStatus: string;
  private readonly client: GraphQLClient;
  private readonly log: Logger;

  constructor(config: AdyenProviderConfig, host: AdyenProviderHost) {
    if (!host?.client) {
      throw new Error('AdyenProvider: host.client (a Propeller SDK GraphQLClient) is required.');
    }
    if (!config?.accounts?.length) {
      throw new Error('AdyenProvider: at least one Adyen account is required.');
    }
    for (const a of config.accounts) {
      if (!a.merchantAccount || !a.apiKey || !a.hmacKey || !a.clientKey) {
        throw new Error(
          `AdyenProvider: account ${a.merchantAccount || '?'} needs merchantAccount, apiKey, hmacKey and clientKey.`
        );
      }
    }
    this.accounts = config.accounts;
    this.apiVersion = config.apiVersion || DEFAULT_API_VERSION;
    this.paidOrderStatus = (config.paidOrderStatus || OrderStatus.NEW).trim().toUpperCase();
    if (this.paidOrderStatus === OrderStatus.UNFINISHED) {
      throw new Error('AdyenProvider: paidOrderStatus cannot be UNFINISHED.');
    }
    this.client = host.client;
    this.log = host.logger ?? consoleLogger;
  }

  /** The account for a currency; throws when none is configured for it. */
  accountFor(currency: string): AdyenAccount {
    const account = accountForCurrency(this.accounts, currency);
    if (!account) throw new Error(`AdyenProvider: no Adyen account configured for currency ${currency}.`);
    return account;
  }

  private gateway(account: AdyenAccount): AdyenGateway {
    return new AdyenGateway(account, this.apiVersion);
  }

  /**
   * Register the Propeller payment (status OPEN, AUTHORIZATION/OPEN transaction)
   * for the order. A retry of the same order finds it and creates nothing.
   * Throws on failure (the host surfaces it at checkout).
   */
  async createPayment(args: CreatePaymentArgs): Promise<CreatePaymentResult> {
    this.accountFor(args.currency); // fail before Propeller when the currency isn't served
    const paymentId = String(args.orderId);
    routeOrderLookupToOrderEditorKey(this.client);
    if (await fetchPropellerPayment(this.client, paymentId)) {
      this.log('info', `Propeller payment ${paymentId} already exists; reusing it`);
    } else {
      await createPropellerPayment(this.client, {
        paymentId,
        orderId: args.orderId,
        amount: args.amount,
        currency: args.currency,
        method: args.method,
        userId: args.userId,
        anonymousId: args.anonymousId,
      });
      this.log('info', `Propeller payment ${paymentId} created for order ${args.orderId}`);
    }
    return { paymentId, orderId: args.orderId };
  }

  /** POST /paymentMethods for the order's amount, plus the account's client key. */
  async paymentMethods(args: PaymentMethodsArgs): Promise<PaymentMethodsResult> {
    const account = this.accountFor(args.currency);
    const amount = { value: toMinorUnits(args.amount, args.currency), currency: args.currency.toUpperCase() };
    const paymentMethodsResponse = await this.gateway(account).paymentMethods({
      amount,
      channel: 'Web',
      ...(args.countryCode ? { countryCode: args.countryCode } : {}),
      ...(args.shopperLocale ? { shopperLocale: args.shopperLocale } : {}),
      ...(args.shopperReference ? { shopperReference: args.shopperReference } : {}),
    });
    return { paymentMethodsResponse, clientKey: account.clientKey, environment: account.environment, amount };
  }

  /**
   * POST /payments with Drop-in's state data. Amount, currency, reference and
   * merchant account come from the arguments (the server), never from
   * `stateData`. Writes nothing to Propeller — the webhook does. Throws on an
   * API error; a refusal is a normal result (`resultCode: 'Refused'`).
   */
  async submitPayment(args: SubmitPaymentArgs): Promise<SubmitPaymentResult> {
    const account = this.accountFor(args.currency);
    const data = args.stateData ?? {};
    if (!data.paymentMethod || typeof data.paymentMethod !== 'object') {
      throw new Error('AdyenProvider.submitPayment: stateData.paymentMethod is required.');
    }
    const picked: Record<string, unknown> = {};
    for (const k of STATE_DATA_FIELDS) if (data[k] !== undefined) picked[k] = data[k];
    const storeCard = data.storePaymentMethod === true && Boolean(args.shopperReference);

    const res = await this.gateway(account).payments({
      ...picked,
      amount: { value: toMinorUnits(args.amount, args.currency), currency: args.currency.toUpperCase() },
      reference: String(args.orderId),
      merchantOrderReference: String(args.orderId),
      returnUrl: args.returnUrl,
      channel: 'Web',
      shopperInteraction: 'Ecommerce',
      ...(args.origin ? { origin: args.origin } : {}),
      ...(args.shopperIP ? { shopperIP: args.shopperIP } : {}),
      ...(args.shopperEmail ? { shopperEmail: args.shopperEmail } : {}),
      ...(args.countryCode ? { countryCode: args.countryCode } : {}),
      ...(args.shopperLocale ? { shopperLocale: args.shopperLocale } : {}),
      ...(args.shopperReference ? { shopperReference: args.shopperReference } : {}),
      ...(storeCard ? { storePaymentMethod: true, recurringProcessingModel: 'CardOnFile' } : {}),
    });

    const resultCode = String(res.resultCode ?? '');
    this.log('info', `Adyen /payments order ${args.orderId}: ${resultCode} (${res.pspReference ?? 'no psp ref'})`);
    return {
      resultCode,
      ...(res.action ? { action: res.action as Record<string, unknown> } : {}),
      ...(typeof res.pspReference === 'string' ? { pspReference: res.pspReference } : {}),
      orderId: args.orderId,
    };
  }

  /** POST /payments/details (Drop-in `onAdditionalDetails`, or the redirect return). Writes nothing. */
  async submitDetails(args: SubmitDetailsArgs): Promise<SubmitDetailsResult> {
    const account = this.accountFor(args.currency);
    const data = args.stateData ?? {};
    if (!data.details || typeof data.details !== 'object') {
      throw new Error('AdyenProvider.submitDetails: stateData.details is required.');
    }
    const res = await this.gateway(account).paymentsDetails({
      details: data.details,
      ...(typeof data.paymentData === 'string' ? { paymentData: data.paymentData } : {}),
    });
    const orderId = toOrderId(res.merchantReference);
    return {
      resultCode: String(res.resultCode ?? ''),
      ...(res.action ? { action: res.action as Record<string, unknown> } : {}),
      ...(typeof res.pspReference === 'string' ? { pspReference: res.pspReference } : {}),
      ...(orderId !== undefined ? { orderId } : {}),
    };
  }

  /**
   * Process a Standard-webhook body (`{ live, notificationItems: [...] }`).
   * Never throws. Items from an unknown merchant account or with a bad HMAC are
   * not processed and make `authentic` false (answer non-2xx then, so Adyen
   * retries); otherwise answer `[accepted]`.
   */
  async handleNotification(body: unknown): Promise<HandleNotificationResult> {
    const items = notificationItems(body);
    if (!items) {
      this.log('warn', 'Notification without notificationItems');
      return { ok: false, authentic: false, retry: false, results: [] };
    }
    const results: NotificationItemResult[] = [];
    let authentic = true;
    for (const item of items) {
      const account = accountForMerchant(this.accounts, item.merchantAccountCode);
      if (!account || !verifyNotificationHmac(item, account.hmacKey)) {
        authentic = false;
        this.log(
          'error',
          `Notification ${item.pspReference} (${item.eventCode}) rejected: ${account ? 'bad HMAC signature' : `unknown merchant account ${item.merchantAccountCode}`}`
        );
        results.push({ ok: false, pspReference: item.pspReference, eventCode: item.eventCode, error: 'not authentic' });
        continue;
      }
      results.push(await this.applyNotification(item));
    }
    return { ok: results.every((r) => r.ok), authentic, retry: results.some((r) => r.retry === true), results };
  }

  /** One authentic notification item → Propeller payment + order. Never throws. */
  private async applyNotification(item: NotificationRequestItem): Promise<NotificationItemResult> {
    const base = { pspReference: item.pspReference, eventCode: item.eventCode };
    const orderId = toOrderId(item.merchantReference);
    if (orderId === undefined) {
      this.log('info', `Notification ${item.pspReference}: reference ${item.merchantReference} is not a Propeller order; acknowledged`);
      return { ...base, ok: true };
    }
    const outcome = classifyNotification(item);
    if (!outcome) {
      this.log('info', `Notification ${item.pspReference}: ${item.eventCode} success=${item.success} needs no Propeller update`);
      return { ...base, ok: true, orderId };
    }
    return withOrderLock(orderId, () => this.applyOutcome(item, orderId, outcome, base));
  }

  private async applyOutcome(
    item: NotificationRequestItem,
    orderId: number,
    outcome: NonNullable<ReturnType<typeof classifyNotification>>,
    base: { pspReference: string; eventCode: string }
  ): Promise<NotificationItemResult> {
    try {
      routeOrderLookupToOrderEditorKey(this.client);
      const order = await fetchOrderTotal(this.client, orderId);
      if (!order) {
        this.log('error', `Notification ${item.pspReference}: order ${orderId} not found; nothing changed`);
        return { ...base, ok: false, orderId, error: 'order not found' };
      }

      const value = Number(item.amount?.value);
      const currency = String(item.amount?.currency ?? '');
      const refundLike =
        outcome.transactionType === TransactionTypes.REFUND || outcome.transactionType === TransactionTypes.CHARGEBACK;
      // Payment events must pay the order's own total; refunds can be partial.
      if (!refundLike && !matchesOrderTotal(toCents(fromMinorUnits(value, currency || 'USD')), currency, order.total, order.currency)) {
        this.log(
          'error',
          `Notification ${item.pspReference}: ${value} ${currency} does not match the total of order ${orderId} (${order.total} ${order.currency}); nothing changed`
        );
        return { ...base, ok: false, orderId, error: 'amount does not match the order total' };
      }

      const placed = order.status.toUpperCase() !== OrderStatus.UNFINISHED;
      if (refundLike && !placed) {
        this.log('warn', `Notification ${item.pspReference}: ${item.eventCode} for unplaced order ${orderId}; nothing changed`);
        return { ...base, ok: false, orderId, error: `${item.eventCode} for an order that is not placed` };
      }
      if (placed && outcome.orderStatus === OrderStatus.UNFINISHED) {
        this.log('warn', `Notification ${item.pspReference}: order ${orderId} is already ${order.status}; ${item.eventCode} ignored`);
        return { ...base, ok: false, orderId, error: `order is already ${order.status}; ${item.eventCode} ignored` };
      }
      // The payment normally exists (createPayment, before Drop-in); create it
      // when that step was skipped or failed, so a captured payment still lands.
      let payment = await fetchPropellerPayment(this.client, String(orderId));
      if (!payment) {
        await createPropellerPayment(this.client, {
          paymentId: String(orderId),
          orderId,
          amount: order.total,
          currency: order.currency,
          method: item.paymentMethod || 'ADYEN',
        });
        payment = { status: PaymentStatuses.OPEN, transactionIds: [String(orderId)] };
        this.log('warn', `Notification ${item.pspReference}: order ${orderId} had no Propeller payment; created it`);
      }
      const recorded = payment.transactionIds.includes(item.pspReference);

      if (
        placed &&
        outcome.transactionType === TransactionTypes.PAY &&
        order.payStatus.toUpperCase() === PaymentStatuses.PAID
      ) {
        if (!recorded && outcome.transactionStatus === 'SUCCESS') {
          // A second successful authorisation (e.g. paid again in another tab
          // before the first webhook landed): keep a trace and flag it — the
          // shopper was charged twice and one charge must be refunded in Adyen.
          await updatePropellerPayment(this.client, {
            paymentId: String(orderId),
            transactionId: item.pspReference,
            amount: fromMinorUnits(value, currency),
            currency,
            paymentStatus: PaymentStatuses.PAID,
            transactionType: outcome.transactionType,
            transactionStatus: outcome.transactionStatus,
            transactionAmountOnly: true,
          });
          this.log(
            'error',
            `Notification ${item.pspReference}: order ${orderId} was already PAID — second successful payment recorded; refund it in Adyen`
          );
          return { ...base, ok: true, orderId, error: 'duplicate payment: refund one charge in Adyen' };
        }
        this.log('info', `Notification ${item.pspReference}: order ${orderId} is already PAID`);
        return { ...base, ok: true, orderId };
      }

      // A redelivery after a failed order update finds its transaction already
      // recorded: don't append it twice, just finish the order update.
      if (!recorded) {
        await updatePropellerPayment(this.client, {
          paymentId: String(orderId),
          transactionId: item.pspReference,
          amount: fromMinorUnits(value, currency),
          currency,
          paymentStatus: outcome.paymentStatus,
          transactionType: outcome.transactionType,
          transactionStatus: outcome.transactionStatus,
          transactionAmountOnly: refundLike,
        });
      }

      // A placed order keeps its status (a refund must not move CONFIRMED back to NEW).
      const orderStatus = placed
        ? order.status
        : outcome.orderStatus === OrderStatus.NEW
          ? this.paidOrderStatus
          : outcome.orderStatus;
      const changesOrder =
        outcome.orderStatus !== OrderStatus.UNFINISHED || order.payStatus.toUpperCase() !== outcome.paymentStatus;
      await setPropellerOrderStatus(this.client, {
        orderId,
        orderStatus,
        payStatus: outcome.paymentStatus,
        fulfil: outcome.deleteCart && !placed && changesOrder,
      });

      this.log('info', `Notification ${item.pspReference}: order ${orderId} → ${orderStatus}/${outcome.paymentStatus}`);
      return { ...base, ok: true, orderId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('error', `Notification ${item.pspReference}: error for order ${orderId}: ${message}`, err);
      return { ...base, ok: false, orderId, error: message, retry: true };
    }
  }

  /** Read-only: the order's pay status from Propeller (the webhook keeps it current). Never throws. */
  async getPaymentStatus(orderId: string): Promise<PaymentStatusResult> {
    const id = toOrderId(orderId);
    if (id === undefined) return { ok: false, paymentId: String(orderId ?? ''), error: 'invalid order id' };
    try {
      routeOrderLookupToOrderEditorKey(this.client);
      const order = await fetchOrderTotal(this.client, id);
      if (!order) return { ok: false, paymentId: String(id), orderId: id, error: 'order not found' };
      // While the order is UNFINISHED the shopper can pay again on the Drop-in
      // page, so a FAILED/CANCELLED/EXPIRED left by an earlier attempt is not
      // final: report it as pending until the next attempt's webhook lands.
      const raw = (order.payStatus || PaymentStatuses.OPEN).toUpperCase();
      const retryable =
        order.status.toUpperCase() === OrderStatus.UNFINISHED &&
        (raw === PaymentStatuses.FAILED || raw === PaymentStatuses.CANCELLED || raw === PaymentStatuses.EXPIRED);
      const status = retryable ? PaymentStatuses.PENDING : raw;
      return {
        ok: true,
        paymentId: String(id),
        orderId: id,
        status,
        orderStatus: order.status,
        settled: isSettledStatus(status),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('error', `getPaymentStatus: error for order ${orderId}: ${message}`, err);
      return { ok: false, paymentId: String(id), orderId: id, error: message };
    }
  }
}

/** Whether a Propeller pay status means the payment is confirmed (clear the local cart). */
export function isSettledStatus(status: string): boolean {
  const s = (status || '').toUpperCase();
  return s === PaymentStatuses.PAID || s === PaymentStatuses.AUTHORIZED;
}

function toOrderId(value: unknown): number | undefined {
  const s = String(value ?? '').trim();
  if (!/^\d{1,15}$/.test(s)) return undefined;
  const n = Number(s);
  return n > 0 ? n : undefined;
}

function notificationItems(body: unknown): NotificationRequestItem[] | null {
  const list = (body as { notificationItems?: unknown })?.notificationItems;
  if (!Array.isArray(list)) return null;
  const items = list
    .map((n) => (n as { NotificationRequestItem?: NotificationRequestItem })?.NotificationRequestItem)
    .filter((i): i is NotificationRequestItem => Boolean(i && typeof i === 'object'));
  return items.length ? items : null;
}
