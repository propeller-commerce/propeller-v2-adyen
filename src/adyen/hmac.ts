/**
 * Standard-webhook HMAC (HMAC-SHA256, base64) over
 * `pspReference:originalReference:merchantAccountCode:merchantReference:value:currency:eventCode:success`,
 * keyed with the webhook's hex HMAC key. No escaping in this per-item form.
 *
 * @see https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures
 */

import { createHmac, timingSafeEqual } from 'crypto';
import type { NotificationRequestItem } from '../types';

export function notificationSigningString(item: NotificationRequestItem): string {
  return [
    item.pspReference,
    item.originalReference,
    item.merchantAccountCode,
    item.merchantReference,
    item.amount?.value,
    item.amount?.currency,
    item.eventCode,
    item.success,
  ]
    .map((v) => (v === undefined || v === null ? '' : String(v)))
    .join(':');
}

/** The base64 signature Adyen puts in `additionalData.hmacSignature`. */
export function calculateNotificationHmac(item: NotificationRequestItem, hexKey: string): string {
  return createHmac('sha256', Buffer.from(hexKey, 'hex'))
    .update(notificationSigningString(item), 'utf8')
    .digest('base64');
}

/** True only for a present signature that matches (constant-time). */
export function verifyNotificationHmac(item: NotificationRequestItem, hexKey: string): boolean {
  const given: unknown = item?.additionalData?.hmacSignature;
  if (typeof given !== 'string' || !given || !hexKey || !/^[0-9a-fA-F]+$/.test(hexKey)) return false;
  const expected = Buffer.from(calculateNotificationHmac(item, hexKey));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
