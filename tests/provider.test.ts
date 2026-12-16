/**
 * AdyenProvider against a stubbed `fetch`: a real SDK GraphQLClient and the
 * real AdyenGateway, so key routing and request bodies are exercised.
 */
import { GraphQLClient } from '@propeller-commerce/propeller-sdk-v2';
import { AdyenProvider } from '../src/AdyenProvider';
import { ADYEN_TEST_CHECKOUT_URL } from '../src/adyen/client';
import { calculateNotificationHmac } from '../src/adyen/hmac';
import { noopLogger } from '../src/logger';
import { ORDER_TOTAL_OPERATION, PAYMENT_LOOKUP_OPERATION } from '../src/propeller/orders';
import type { AdyenAccount, NotificationRequestItem } from '../src/types';

const US: AdyenAccount = {
  merchantAccount: 'ShopUS',
  apiKey: 'us-key',
  hmacKey: '44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056',
  clientKey: 'test_US',
  environment: 'test',
  currencies: ['USD'],
};
const CA: AdyenAccount = { ...US, merchantAccount: 'ShopCA', apiKey: 'ca-key', clientKey: 'test_CA', hmacKey: 'CA'.repeat(32), currencies: ['CAD'] };

type Order = { id: number; status: string; currency: string; total: { net: number }; paymentData: { status: string } } | null;
type Call = { operationName: string; variables: Record<string, any>; apikey: string };
type AdyenCall = { path: string; body: any; apiKey: string };

let order: Order;
/** The Propeller payment's recorded transaction ids; null = no payment yet. */
let payment: string[] | null;
let failOrderSetStatus: boolean;
let calls: Call[];
let adyenCalls: AdyenCall[];
let adyenResponse: Record<string, unknown>;

beforeEach(() => {
  order = { id: 42, status: 'UNFINISHED', currency: 'USD', total: { net: 13.39 }, paymentData: { status: 'OPEN' } };
  payment = null;
  failOrderSetStatus = false;
  calls = [];
  adyenCalls = [];
  adyenResponse = { resultCode: 'Authorised', pspReference: 'PSP1', merchantReference: '42' };
  jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const headers = init?.headers as Record<string, string>;
    if (String(url).startsWith(ADYEN_TEST_CHECKOUT_URL)) {
      adyenCalls.push({ path: String(url).replace(/^.*\/v\d+/, ''), body: JSON.parse(String(init?.body)), apiKey: headers['X-API-Key'] });
      return new Response(JSON.stringify(adyenResponse));
    }
    const body = JSON.parse(String(init?.body));
    calls.push({ operationName: body.operationName, variables: body.variables, apikey: headers.apikey });
    if (body.operationName === 'orderSetStatus' && failOrderSetStatus) {
      return new Response(JSON.stringify({ data: null, errors: [{ message: 'The transition of order status from UNFINISHED to NEW is not allowed.' }] }));
    }
    if (body.operationName === 'orderSetStatus' && order) {
      order.status = body.variables.input.status;
      order.paymentData.status = body.variables.input.payStatus;
    }
    if (body.operationName === 'paymentCreate') payment = [body.variables.input.addTransaction.transactionId];
    if (body.operationName === 'paymentUpdate') payment = [...(payment ?? []), body.variables.input.addTransaction.transactionId];
    let data: unknown;
    if (body.operationName === ORDER_TOTAL_OPERATION) data = order ? { order } : null;
    else if (body.operationName === PAYMENT_LOOKUP_OPERATION)
      data = payment ? { payment: { id: 7, paymentId: '42', status: 'OPEN', transactions: payment.map((transactionId) => ({ transactionId })) } } : null;
    else data = { [body.operationName]: { id: 1 } };
    if (!data && body.operationName === PAYMENT_LOOKUP_OPERATION) {
      return new Response(JSON.stringify({ data: { payment: null }, errors: [{ message: 'Payment not found!', extensions: { code: 'PAYMENT_NOT_FOUND_ERROR' } }] }));
    }
    const errors = data ? undefined : [{ message: 'not found' }];
    return new Response(JSON.stringify({ data, errors }));
  });
});

function provider(paidOrderStatus?: string): AdyenProvider {
  const client = new GraphQLClient({
    endpoint: 'https://propeller.test/graphql',
    apiKey: 'storefront-key',
    orderEditorApiKey: 'order-editor-key',
    securityMode: 'direct',
    orderEditorMutations: ['orderSetStatus', 'paymentCreate', 'paymentUpdate'],
  });
  return new AdyenProvider({ accounts: [US, CA], paidOrderStatus }, { client, logger: noopLogger });
}

const writes = () => calls.filter((c) => c.operationName !== ORDER_TOTAL_OPERATION && c.operationName !== PAYMENT_LOOKUP_OPERATION);
const ops = (name: string) => calls.filter((c) => c.operationName === name);
const op = (name: string) => calls.find((c) => c.operationName === name);

describe('constructor', () => {
  it('requires a client and complete accounts', () => {
    expect(() => new AdyenProvider({ accounts: [US] }, {} as any)).toThrow(/client/);
    expect(() => new AdyenProvider({ accounts: [] }, { client: {} as any })).toThrow(/account/);
    expect(() => new AdyenProvider({ accounts: [{ ...US, hmacKey: '' }] }, { client: {} as any })).toThrow(/hmacKey/);
    expect(() => new AdyenProvider({ accounts: [US], paidOrderStatus: 'unfinished' }, { client: {} as any })).toThrow(/UNFINISHED/);
  });
});

describe('createPayment', () => {
  const args = { orderId: 42, amount: '13.39', currency: 'USD', method: 'ADYEN', userId: 5 };

  it('creates the Propeller payment (OPEN, keyed by the order id) under the order-editor key', async () => {
    await expect(provider().createPayment(args)).resolves.toEqual({ paymentId: '42', orderId: 42 });
    const create = op('paymentCreate')!;
    expect(create.apikey).toBe('order-editor-key');
    expect(create.variables.input).toMatchObject({
      orderId: 42,
      paymentId: '42',
      amount: 1339,
      currency: 'USD',
      method: 'ADYEN',
      status: 'OPEN',
      userId: 5,
      addTransaction: { type: 'AUTHORIZATION', status: 'OPEN', provider: 'Adyen' },
    });
    expect(op(PAYMENT_LOOKUP_OPERATION)!.apikey).toBe('order-editor-key');
    expect(adyenCalls).toEqual([]);
  });

  it('is idempotent: an existing payment is reused', async () => {
    payment = ['42'];
    await provider().createPayment(args);
    expect(op('paymentCreate')).toBeUndefined();
  });

  it('refuses a currency no account serves, before writing', async () => {
    await expect(provider().createPayment({ ...args, currency: 'EUR' })).rejects.toThrow(/EUR/);
    expect(calls).toEqual([]);
  });
});

describe('paymentMethods / submitPayment / submitDetails', () => {
  it('paymentMethods uses the currency account and returns its client key', async () => {
    adyenResponse = { paymentMethods: [{ type: 'scheme' }] };
    const res = await provider().paymentMethods({ amount: '25', currency: 'CAD', countryCode: 'CA', shopperLocale: 'fr-CA' });
    expect(res).toMatchObject({ clientKey: 'test_CA', environment: 'test', amount: { value: 2500, currency: 'CAD' } });
    expect(adyenCalls[0]).toMatchObject({
      path: '/paymentMethods',
      apiKey: 'ca-key',
      body: { merchantAccount: 'ShopCA', amount: { value: 2500, currency: 'CAD' }, countryCode: 'CA', shopperLocale: 'fr-CA', channel: 'Web' },
    });
  });

  it('submitPayment takes amount/reference from the server and only allow-listed state data', async () => {
    adyenResponse = { resultCode: 'RedirectShopper', action: { type: 'redirect', url: 'https://acs' }, pspReference: 'PSP9' };
    const res = await provider().submitPayment({
      orderId: 42,
      amount: '13.39',
      currency: 'USD',
      stateData: {
        paymentMethod: { type: 'scheme', encryptedCardNumber: 'x' },
        browserInfo: { userAgent: 'ua' },
        amount: { value: 1, currency: 'USD' },
        reference: 'other',
        merchantAccount: 'Evil',
        storePaymentMethod: true,
      },
      returnUrl: 'https://shop.test/api/adyen/return?orderId=42',
      origin: 'https://shop.test',
      shopperIP: '1.2.3.4',
    });
    expect(res).toEqual({ resultCode: 'RedirectShopper', action: { type: 'redirect', url: 'https://acs' }, pspReference: 'PSP9', orderId: 42 });
    const body = adyenCalls[0].body;
    expect(body).toMatchObject({
      merchantAccount: 'ShopUS',
      amount: { value: 1339, currency: 'USD' },
      reference: '42',
      merchantOrderReference: '42',
      paymentMethod: { type: 'scheme', encryptedCardNumber: 'x' },
      browserInfo: { userAgent: 'ua' },
      origin: 'https://shop.test',
      shopperIP: '1.2.3.4',
      channel: 'Web',
    });
    // storePaymentMethod needs a shopperReference
    expect(body.storePaymentMethod).toBeUndefined();
    expect(writes()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('submitPayment stores the card only with a shopperReference', async () => {
    await provider().submitPayment({
      orderId: 42,
      amount: 1,
      currency: 'USD',
      stateData: { paymentMethod: { type: 'scheme' }, storePaymentMethod: true },
      returnUrl: 'https://shop.test/r',
      shopperReference: 'company-77',
    });
    expect(adyenCalls[0].body).toMatchObject({ storePaymentMethod: true, shopperReference: 'company-77', recurringProcessingModel: 'CardOnFile' });
  });

  it('submitPayment never returns refusalReason', async () => {
    adyenResponse = { resultCode: 'Refused', refusalReason: 'FRAUD', pspReference: 'P' };
    const res = await provider().submitPayment({ orderId: 42, amount: 1, currency: 'USD', stateData: { paymentMethod: { type: 'scheme' } }, returnUrl: 'x' });
    expect(res).toEqual({ resultCode: 'Refused', pspReference: 'P', orderId: 42 });
  });

  it('submitPayment requires a payment method', async () => {
    await expect(
      provider().submitPayment({ orderId: 42, amount: 1, currency: 'USD', stateData: {}, returnUrl: 'x' })
    ).rejects.toThrow(/paymentMethod/);
  });

  it('submitDetails passes details + paymentData and maps merchantReference to the order', async () => {
    const res = await provider().submitDetails({ currency: 'USD', stateData: { details: { redirectResult: 'abc' }, paymentData: 'pd', extra: 1 } });
    expect(adyenCalls[0]).toMatchObject({ path: '/payments/details', apiKey: 'us-key', body: { details: { redirectResult: 'abc' }, paymentData: 'pd' } });
    expect(adyenCalls[0].body.extra).toBeUndefined();
    expect(res).toEqual({ resultCode: 'Authorised', pspReference: 'PSP1', orderId: 42 });
    expect(calls).toEqual([]);
  });
});

function item(overrides: Partial<NotificationRequestItem> = {}, key = US.hmacKey): NotificationRequestItem {
  const base: NotificationRequestItem = {
    pspReference: 'PSP1',
    merchantAccountCode: 'ShopUS',
    merchantReference: '42',
    amount: { value: 1339, currency: 'USD' },
    eventCode: 'AUTHORISATION',
    success: 'true',
    ...overrides,
  };
  return { ...base, additionalData: { hmacSignature: calculateNotificationHmac(base, key) } };
}
const body = (...items: NotificationRequestItem[]) => ({ live: 'false', notificationItems: items.map((i) => ({ NotificationRequestItem: i })) });

describe('handleNotification', () => {
  // create-payment registered the payment before Drop-in, as in the real flow.
  beforeEach(() => {
    payment = ['42'];
  });

  it('AUTHORISATION: payment + order PAID/NEW with confirmation, under the order-editor key', async () => {
    const res = await provider().handleNotification(body(item()));
    expect(res).toEqual({ ok: true, authentic: true, retry: false, results: [{ ok: true, pspReference: 'PSP1', eventCode: 'AUTHORISATION', orderId: 42 }] });
    expect(op(ORDER_TOTAL_OPERATION)!.apikey).toBe('order-editor-key');
    expect(op('paymentUpdate')!.variables).toMatchObject({
      searchBy: { paymentId: '42' },
      input: { status: 'PAID', amount: 1339, currency: 'USD', addTransaction: { transactionId: 'PSP1', type: 'PAY', status: 'SUCCESS', provider: 'Adyen' } },
    });
    expect(op('orderSetStatus')!.variables.input).toMatchObject({
      orderId: 42,
      status: 'NEW',
      payStatus: 'PAID',
      sendOrderConfirmationEmail: true,
      deleteCart: true,
    });
  });

  it('replayed AUTHORISATION on a PAID order is a no-op', async () => {
    const p = provider();
    await p.handleNotification(body(item()));
    calls = [];
    const res = await p.handleNotification(body(item()));
    expect(res.ok).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('bad HMAC or unknown merchant: not authentic, nothing processed', async () => {
    const forged = { ...item(), additionalData: { hmacSignature: 'AAAA' } };
    const foreign = item({ merchantAccountCode: 'Nobody' });
    const res = await provider().handleNotification(body(forged, foreign));
    expect(res.authentic).toBe(false);
    expect(res.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it('an item signed with another account key is rejected', async () => {
    const res = await provider().handleNotification(body(item({}, CA.hmacKey)));
    expect(res.authentic).toBe(false);
    expect(calls).toEqual([]);
  });

  it('processes the authentic items of a mixed batch', async () => {
    const res = await provider().handleNotification(body(item(), { ...item({ pspReference: 'X' }), additionalData: { hmacSignature: 'bad' } }));
    expect(res.authentic).toBe(false);
    expect(res.results.map((r) => r.ok)).toEqual([true, false]);
    expect(op('orderSetStatus')).toBeDefined();
  });

  it('amount or currency not matching the order total: nothing written', async () => {
    for (const amount of [{ value: 1, currency: 'USD' }, { value: 1339, currency: 'CAD' }]) {
      calls = [];
      const res = await provider().handleNotification(body(item({ amount })));
      expect(res.results[0]).toMatchObject({ ok: false, error: 'amount does not match the order total' });
      expect(writes()).toEqual([]);
    }
  });

  it('failed AUTHORISATION: FAILED pay status, order stays UNFINISHED, no confirmation', async () => {
    await provider().handleNotification(body(item({ success: 'false' })));
    expect(op('orderSetStatus')!.variables.input).toMatchObject({ status: 'UNFINISHED', payStatus: 'FAILED', sendOrderConfirmationEmail: false, deleteCart: false });
  });

  it('a late failure never reopens a placed order', async () => {
    order!.status = 'NEW';
    order!.paymentData.status = 'PAID';
    const res = await provider().handleNotification(body(item({ success: 'false', pspReference: 'PSP2' })));
    expect(res.results[0].ok).toBe(false);
    expect(writes()).toEqual([]);
  });

  it('partial REFUND on a placed order: refund transaction with the refund amount, no confirmation', async () => {
    order!.status = 'NEW';
    order!.paymentData.status = 'PAID';
    await provider().handleNotification(body(item({ eventCode: 'REFUND', pspReference: 'R1', originalReference: 'PSP1', amount: { value: 500, currency: 'USD' } })));
    expect(op('paymentUpdate')!.variables.input.addTransaction).toMatchObject({ transactionId: 'R1', type: 'REFUND', amount: 500 });
    // the payment keeps its own (paid) amount
    expect(op('paymentUpdate')!.variables.input.amount).toBeUndefined();
    expect(op('orderSetStatus')!.variables.input).toMatchObject({ status: 'NEW', payStatus: 'PAID', sendOrderConfirmationEmail: false, deleteCart: false });
  });

  it('REFUND for an unplaced order is ignored', async () => {
    const res = await provider().handleNotification(body(item({ eventCode: 'REFUND', amount: { value: 500, currency: 'USD' } })));
    expect(res.results[0].ok).toBe(false);
    expect(writes()).toEqual([]);
  });

  it('non-order references and events without a mapping are acknowledged without writes', async () => {
    const res = await provider().handleNotification(
      body(item({ merchantReference: 'INVOICE-9' }), item({ eventCode: 'REPORT_AVAILABLE' }), item({ eventCode: 'CAPTURE' }))
    );
    expect(res).toMatchObject({ ok: true, authentic: true });
    expect(calls).toEqual([]);
  });

  it('missing order: not ok, nothing written', async () => {
    order = null;
    const res = await provider().handleNotification(body(item()));
    expect(res.results[0]).toMatchObject({ ok: false });
    expect(writes()).toEqual([]);
  });

  it('a body without notificationItems is not authentic', async () => {
    for (const b of [null, {}, { notificationItems: [] }, 'x']) {
      expect(await provider().handleNotification(b)).toEqual({ ok: false, authentic: false, retry: false, results: [] });
    }
  });

  it('never throws when Propeller fails, and asks for a redelivery', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network down'));
    const res = await provider().handleNotification(body(item()));
    expect(res.results[0]).toMatchObject({ ok: false, retry: true, error: expect.stringMatching(/network down/) });
    expect(res).toMatchObject({ authentic: true, retry: true });
  });

  it('business refusals are not retried', async () => {
    const res = await provider().handleNotification(body(item({ amount: { value: 1, currency: 'USD' } })));
    expect(res).toMatchObject({ authentic: true, retry: false });
  });

  it('paidOrderStatus: a confirmed payment moves the order to the tenant status', async () => {
    await provider('confirmed').handleNotification(body(item()));
    expect(op('orderSetStatus')!.variables.input).toMatchObject({ status: 'CONFIRMED', payStatus: 'PAID', sendOrderConfirmationEmail: true });
  });

  it('a refused order update is retried; the redelivery does not record the transaction twice', async () => {
    payment = ['42'];
    failOrderSetStatus = true;
    const first = await provider().handleNotification(body(item()));
    expect(first).toMatchObject({ authentic: true, retry: true });
    expect(first.results[0].error).toMatch(/transition/);
    expect(payment).toEqual(['42', 'PSP1']);

    failOrderSetStatus = false;
    calls = [];
    const again = await provider().handleNotification(body(item()));
    expect(again).toMatchObject({ ok: true, retry: false });
    expect(ops('paymentUpdate')).toEqual([]);
    expect(payment).toEqual(['42', 'PSP1']);
    expect(op('orderSetStatus')!.variables.input).toMatchObject({ status: 'NEW', payStatus: 'PAID', deleteCart: true });
  });

  it('creates the Propeller payment when create-payment was skipped, then records the capture', async () => {
    payment = null;
    const res = await provider().handleNotification(body(item({ paymentMethod: 'visa' })));
    expect(res.ok).toBe(true);
    expect(op('paymentCreate')!.variables.input).toMatchObject({ paymentId: '42', orderId: 42, amount: 1339, currency: 'USD', method: 'visa' });
    expect(op('paymentUpdate')!.variables.input.addTransaction.transactionId).toBe('PSP1');
    expect(op('orderSetStatus')!.variables.input).toMatchObject({ status: 'NEW', payStatus: 'PAID' });
  });

  it('a lookup error other than not-found is retried, never read as "no payment"', async () => {
    const real = global.fetch as jest.Mock;
    const inner = real.getMockImplementation()!;
    real.mockImplementation(async (url: any, init: any) => {
      const b = init?.body ? JSON.parse(String(init.body)) : {};
      if (b.operationName === PAYMENT_LOOKUP_OPERATION) {
        return new Response(JSON.stringify({ data: { payment: null }, errors: [{ message: 'Forbidden resource', extensions: { code: 'FORBIDDEN' } }] }));
      }
      return inner(url, init);
    });
    const res = await provider().handleNotification(body(item()));
    expect(res).toMatchObject({ retry: true });
    expect(ops('paymentCreate')).toEqual([]);
    expect(ops('paymentUpdate')).toEqual([]);
  });

  it('a second successful payment on a PAID order is recorded and flagged, the order untouched', async () => {
    order!.status = 'NEW';
    order!.paymentData.status = 'PAID';
    payment = ['42', 'PSP1'];
    const res = await provider().handleNotification(body(item({ pspReference: 'PSP-DUP' })));
    expect(res.results[0]).toMatchObject({ ok: true, error: expect.stringMatching(/duplicate payment/) });
    const update = op('paymentUpdate')!.variables.input;
    expect(update.addTransaction).toMatchObject({ transactionId: 'PSP-DUP', type: 'PAY', status: 'SUCCESS' });
    expect(update.amount).toBeUndefined();
    expect(op('orderSetStatus')).toBeUndefined();
  });

  it('concurrent duplicates are applied one at a time: one confirmation', async () => {
    const p = provider();
    await Promise.all([p.handleNotification(body(item())), p.handleNotification(body(item()))]);
    expect(ops('paymentUpdate')).toHaveLength(1);
    expect(ops('orderSetStatus').filter((c) => c.variables.input.sendOrderConfirmationEmail)).toHaveLength(1);
  });

  it('a refund keeps the status of a placed order (no CONFIRMED → NEW)', async () => {
    order!.status = 'CONFIRMED';
    order!.paymentData.status = 'PAID';
    await provider().handleNotification(body(item({ eventCode: 'REFUND', pspReference: 'R2', amount: { value: 500, currency: 'USD' } })));
    expect(op('orderSetStatus')!.variables.input).toMatchObject({ status: 'CONFIRMED', payStatus: 'PAID', deleteCart: false });
  });
});

describe('getPaymentStatus', () => {
  it('reads the pay status from Propeller', async () => {
    await expect(provider().getPaymentStatus('42')).resolves.toEqual({
      ok: true,
      paymentId: '42',
      orderId: 42,
      status: 'OPEN',
      orderStatus: 'UNFINISHED',
      settled: false,
    });
    order!.paymentData.status = 'PAID';
    expect((await provider().getPaymentStatus('42')).settled).toBe(true);
    expect(writes()).toEqual([]);
  });

  it('a failure left by an earlier attempt reads as pending while the order can still be paid', async () => {
    order!.paymentData.status = 'FAILED';
    expect(await provider().getPaymentStatus('42')).toMatchObject({ ok: true, status: 'PENDING', settled: false });
    order!.status = 'CONFIRMED';
    expect((await provider().getPaymentStatus('42')).status).toBe('FAILED');
  });

  it('rejects a non-numeric id without a lookup', async () => {
    expect(await provider().getPaymentStatus('abc')).toMatchObject({ ok: false, error: 'invalid order id' });
    expect(calls).toEqual([]);
  });
});
