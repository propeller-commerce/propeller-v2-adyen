#!/usr/bin/env node
/**
 * Live smoke test against the Adyen TEST Checkout API (no Propeller).
 *
 *   npm run build && node scripts/live-smoke.mjs <path/to/.env> [ID ...]
 *
 * Reads ADYEN_<ID>_{MERCHANT,API_KEY,HMAC_KEY,CLIENT_KEY,ENVIRONMENT,URL_PREFIX,CURRENCIES}
 * (IDs default to US CA; currency defaults: US→USD, CA→CAD). Prints result
 * codes only — never keys. Refuses to run against live accounts.
 */
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AdyenGateway, toMinorUnits } = require('../dist/cjs/index.js');

const [envPath, ...ids] = process.argv.slice(2);
if (!envPath) {
  console.error('usage: node scripts/live-smoke.mjs <path/to/.env> [ID ...]');
  process.exit(2);
}
const env = { ...parseEnv(readFileSync(envPath, 'utf8')), ...process.env };
const DEFAULT_CURRENCY = { US: 'USD', CA: 'CAD' };
const card = (number, cvc = '737') => ({
  type: 'scheme',
  encryptedCardNumber: `test_${number}`,
  encryptedExpiryMonth: 'test_03',
  encryptedExpiryYear: 'test_2030',
  encryptedSecurityCode: `test_${cvc}`,
  holderName: 'Smoke Test',
});

let failed = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed++;
};

for (const id of ids.length ? ids : ['US', 'CA']) {
  const p = `ADYEN_${id}_`;
  const environment = String(env[`${p}ENVIRONMENT`] || 'test').toLowerCase();
  if (environment !== 'test') {
    check(`${id}: test environment`, false, 'refusing to run against a live account');
    continue;
  }
  const currency = (env[`${p}CURRENCIES`] || DEFAULT_CURRENCY[id] || 'USD').split(',')[0].trim();
  const gateway = new AdyenGateway({
    merchantAccount: env[`${p}MERCHANT`],
    apiKey: env[`${p}API_KEY`],
    hmacKey: env[`${p}HMAC_KEY`],
    clientKey: env[`${p}CLIENT_KEY`],
    environment: 'test',
    currencies: [currency],
  });
  const amount = { value: toMinorUnits('13.39', currency), currency };
  const ref = `ADYEN-TEST-SMOKE-${id}-${Date.now()}`;

  try {
    const pm = await gateway.paymentMethods({ amount, channel: 'Web', countryCode: id });
    const types = (pm.paymentMethods || []).map((m) => m.type);
    check(`${id}/${currency}: /paymentMethods`, types.includes('scheme'), types.join(','));

    const auth = await gateway.payments({
      amount,
      reference: `${ref}-visa`,
      paymentMethod: card('4111111111111111'),
      returnUrl: 'https://example.com/return',
      channel: 'Web',
    });
    check(`${id}: /payments Visa → Authorised`, auth.resultCode === 'Authorised', `${auth.resultCode} ${auth.pspReference ?? ''}`);

    const refused = await gateway.payments({
      amount,
      reference: `${ref}-refused`,
      paymentMethod: { ...card('4111111111111111'), holderName: 'DECLINED' },
      returnUrl: 'https://example.com/return',
      channel: 'Web',
    });
    check(`${id}: /payments holder DECLINED → Refused`, refused.resultCode === 'Refused', refused.resultCode);

    const threeDS = await gateway.payments({
      amount,
      reference: `${ref}-3ds`,
      paymentMethod: card('4917610000000000'),
      returnUrl: 'https://example.com/return',
      channel: 'Web',
      origin: 'https://example.com',
      browserInfo: {
        userAgent: 'Mozilla/5.0',
        acceptHeader: 'text/html',
        language: 'en-US',
        colorDepth: 24,
        screenHeight: 900,
        screenWidth: 1440,
        timeZoneOffset: 0,
        javaEnabled: false,
      },
    });
    check(
      `${id}: /payments 3DS2 card → action`,
      Boolean(threeDS.action) || threeDS.resultCode === 'Authorised',
      `${threeDS.resultCode} ${threeDS.action?.type ?? ''}`
    );
  } catch (err) {
    check(`${id}: API calls`, false, err.message);
  }
}
process.exit(failed ? 1 : 0);
