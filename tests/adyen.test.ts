/** Pure Adyen helpers: HMAC (official vector), status ladder, accounts, gateway. */
import {
  calculateNotificationHmac,
  notificationSigningString,
  verifyNotificationHmac,
} from '../src/adyen/hmac';
import { classifyNotification } from '../src/adyen/statusLadder';
import { accountForCurrency, accountForMerchant } from '../src/adyen/accounts';
import { AdyenApiError, AdyenGateway, checkoutBaseUrl } from '../src/adyen/client';
import type { AdyenAccount, NotificationRequestItem } from '../src/types';

// Official vector from Adyen's Node library (src/__tests__/hmacValidator.spec.ts).
const ADYEN_KEY = 'DFB1EB5485895CFA84146406857104ABB4CBCABDC8AAF103A624C8F6A3EAAB00';
const ADYEN_SIGNATURE = 'ZNBPtI+oDyyRrLyD1XirkKnQgIAlFc07Vj27TeHsDRE=';
const officialItem = (): NotificationRequestItem => ({
  pspReference: 'pspReference',
  originalReference: 'originalReference',
  merchantAccountCode: 'merchantAccount',
  merchantReference: 'reference',
  amount: { currency: 'EUR', value: 1000 },
  eventCode: 'REPORT_AVAILABLE',
  eventDate: '2019-09-21T11:45:24.637Z',
  paymentMethod: 'VISA',
  reason: 'reason',
  success: 'true',
  additionalData: { hmacSignature: ADYEN_SIGNATURE },
});

describe('notification HMAC', () => {
  it('builds the signing string in Adyen order', () => {
    expect(notificationSigningString(officialItem())).toBe(
      'pspReference:originalReference:merchantAccount:reference:1000:EUR:REPORT_AVAILABLE:true'
    );
  });
  it("matches Adyen's own test vector", () => {
    expect(calculateNotificationHmac(officialItem(), ADYEN_KEY)).toBe(ADYEN_SIGNATURE);
    expect(verifyNotificationHmac(officialItem(), ADYEN_KEY)).toBe(true);
  });
  it('treats a missing originalReference as empty', () => {
    const item = { ...officialItem(), originalReference: undefined };
    expect(notificationSigningString(item)).toBe('pspReference::merchantAccount:reference:1000:EUR:REPORT_AVAILABLE:true');
  });
  it('rejects a tampered field, a wrong key, a missing signature and a non-hex key', () => {
    expect(verifyNotificationHmac({ ...officialItem(), success: 'false' }, ADYEN_KEY)).toBe(false);
    expect(verifyNotificationHmac({ ...officialItem(), amount: { currency: 'EUR', value: 1 } }, ADYEN_KEY)).toBe(false);
    expect(verifyNotificationHmac(officialItem(), 'AB'.repeat(32))).toBe(false);
    expect(verifyNotificationHmac({ ...officialItem(), additionalData: {} }, ADYEN_KEY)).toBe(false);
    expect(verifyNotificationHmac(officialItem(), 'not-hex')).toBe(false);
    expect(verifyNotificationHmac(officialItem(), '')).toBe(false);
    expect(verifyNotificationHmac({ ...officialItem(), additionalData: { hmacSignature: 1 as unknown as string } }, ADYEN_KEY)).toBe(false);
  });
});

describe('classifyNotification', () => {
  it('AUTHORISATION success → paid, fulfil', () => {
    expect(classifyNotification({ eventCode: 'AUTHORISATION', success: 'true' })).toMatchObject({
      transactionType: 'PAY',
      transactionStatus: 'SUCCESS',
      paymentStatus: 'PAID',
      orderStatus: 'NEW',
      deleteCart: true,
    });
  });
  it('AUTHORISATION failure → failed, order stays UNFINISHED', () => {
    expect(classifyNotification({ eventCode: 'AUTHORISATION', success: 'false' })).toMatchObject({
      transactionStatus: 'FAILED',
      paymentStatus: 'FAILED',
      orderStatus: 'UNFINISHED',
      deleteCart: false,
    });
  });
  it('CANCELLATION → cancelled authorisation', () => {
    expect(classifyNotification({ eventCode: 'CANCELLATION', success: 'true' })).toMatchObject({
      transactionType: 'CANCEL_AUTHORIZATION',
      paymentStatus: 'CANCELLED',
      orderStatus: 'UNFINISHED',
    });
  });
  it('REFUND / CANCEL_OR_REFUND → refund transaction, never fulfils', () => {
    for (const eventCode of ['REFUND', 'CANCEL_OR_REFUND']) {
      expect(classifyNotification({ eventCode, success: 'true' })).toMatchObject({
        transactionType: 'REFUND',
        paymentStatus: 'PAID',
        orderStatus: 'NEW',
        deleteCart: false,
      });
    }
  });
  it('CHARGEBACK → chargeback', () => {
    expect(classifyNotification({ eventCode: 'CHARGEBACK', success: 'true' })).toMatchObject({
      transactionType: 'CHARGEBACK',
      paymentStatus: 'CHARGEBACK',
    });
  });
  it('failed modifications and other events need no update', () => {
    for (const [eventCode, success] of [
      ['REFUND', 'false'],
      ['CANCELLATION', 'false'],
      ['CAPTURE', 'true'],
      ['CAPTURE_FAILED', 'true'],
      ['REPORT_AVAILABLE', 'true'],
      ['', 'true'],
    ]) {
      expect(classifyNotification({ eventCode, success })).toBeNull();
    }
  });
  it('accepts boolean success and lower-case codes', () => {
    expect(classifyNotification({ eventCode: 'authorisation', success: true })?.paymentStatus).toBe('PAID');
  });
});

const us: AdyenAccount = {
  merchantAccount: 'ShopUS',
  apiKey: 'us-key',
  hmacKey: 'AA'.repeat(32),
  clientKey: 'test_US',
  environment: 'test',
  currencies: ['USD'],
};
const ca: AdyenAccount = { ...us, merchantAccount: 'ShopCA', apiKey: 'ca-key', clientKey: 'test_CA', currencies: ['cad'] };

describe('accounts', () => {
  it('picks by currency (case-insensitive) and by merchant code', () => {
    expect(accountForCurrency([us, ca], 'usd')).toBe(us);
    expect(accountForCurrency([us, ca], 'CAD')).toBe(ca);
    expect(accountForCurrency([us, ca], 'EUR')).toBeUndefined();
    expect(accountForMerchant([us, ca], 'ShopCA')).toBe(ca);
    expect(accountForMerchant([us, ca], 'shopca')).toBeUndefined();
  });
});

describe('AdyenGateway', () => {
  it('builds test and live base URLs', () => {
    expect(checkoutBaseUrl(us)).toBe('https://checkout-test.adyen.com/v72');
    expect(checkoutBaseUrl({ ...us, environment: 'live', liveUrlPrefix: 'abc-Company' }, 'v71')).toBe(
      'https://abc-Company-checkout-live.adyenpayments.com/checkout/v71'
    );
    expect(() => checkoutBaseUrl({ ...us, environment: 'live' })).toThrow(/liveUrlPrefix/);
  });

  it('posts JSON with X-API-Key and the merchant account', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ paymentMethods: [] }), { status: 200 }));
    await new AdyenGateway(us).paymentMethods({ channel: 'Web' });
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe('https://checkout-test.adyen.com/v72/paymentMethods');
    expect((init!.headers as Record<string, string>)['X-API-Key']).toBe('us-key');
    expect(JSON.parse(String(init!.body))).toEqual({ channel: 'Web', merchantAccount: 'ShopUS' });
  });

  it('cannot be redirected to another merchant account by the body', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    await new AdyenGateway(us).payments({ merchantAccount: 'Other' });
    expect(JSON.parse(String(spy.mock.calls[0][1]!.body)).merchantAccount).toBe('ShopUS');
  });

  it('maps API errors without leaking the key', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 422, errorCode: '14_0417', message: 'Invalid amount', errorType: 'validation' }), {
        status: 422,
      })
    );
    const err = await new AdyenGateway(us).payments({}).catch((e) => e);
    expect(err).toBeInstanceOf(AdyenApiError);
    expect(err).toMatchObject({ status: 422, errorCode: '14_0417', errorType: 'validation' });
    expect(String(err.message)).not.toContain('us-key');
  });

  it('rejects a missing API key up front', () => {
    expect(() => new AdyenGateway({ ...us, apiKey: '' })).toThrow(/apiKey/);
  });
});
