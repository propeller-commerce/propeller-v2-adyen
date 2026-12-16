/**
 * Adyen notification → Propeller status tuple.
 *
 * Adyen captures automatically by default, so a successful AUTHORISATION is
 * treated as paid (as Mollie `paid` / MultiSafepay `completed`).
 * ponytail: manual capture (CAPTURE as the paid event) is not supported; add a
 * `captureMode` switch here when an account needs it.
 *
 * @see https://docs.adyen.com/development-resources/webhooks/webhook-types
 */

import { PaymentStatuses, TransactionTypes, TransactionStatuses } from '@propeller-commerce/propeller-sdk-v2';
import { OrderStatus, type OrderStatusValue } from '../enums';

export interface AdyenEventSnapshot {
  eventCode: string;
  /** `"true"` / `"false"` as Adyen sends it (booleans accepted too). */
  success: string | boolean;
}

export interface PropellerStatusOutcome {
  transactionType: TransactionTypes;
  transactionStatus: TransactionStatuses;
  paymentStatus: PaymentStatuses;
  orderStatus: OrderStatusValue;
  /** Whether the cart should be cleared + the confirmation sent (first time only). */
  deleteCart: boolean;
}

/**
 * | eventCode, success                     | txn                  | payStatus  | order      | fulfil |
 * |----------------------------------------|----------------------|------------|------------|--------|
 * | AUTHORISATION, true                    | PAY/SUCCESS          | PAID       | NEW        | yes    |
 * | AUTHORISATION, false                   | PAY/FAILED           | FAILED     | UNFINISHED | no     |
 * | CANCELLATION, true                     | CANCEL_AUTHORIZATION | CANCELLED  | UNFINISHED | no     |
 * | REFUND / CANCEL_OR_REFUND, true        | REFUND/SUCCESS       | PAID       | NEW        | no     |
 * | CHARGEBACK                             | CHARGEBACK/SUCCESS   | CHARGEBACK | NEW        | no     |
 * | anything else                          | null (logged, acknowledged)                          |
 *
 * Refund keeps payStatus PAID like the Mollie/MSP packages (refunds can be partial).
 */
export function classifyNotification(event: AdyenEventSnapshot): PropellerStatusOutcome | null {
  const code = (event.eventCode || '').toUpperCase();
  const success = String(event.success).toLowerCase() === 'true';

  switch (code) {
    case 'AUTHORISATION':
      return success
        ? {
            transactionType: TransactionTypes.PAY,
            transactionStatus: TransactionStatuses.SUCCESS,
            paymentStatus: PaymentStatuses.PAID,
            orderStatus: OrderStatus.NEW,
            deleteCart: true,
          }
        : {
            transactionType: TransactionTypes.PAY,
            transactionStatus: TransactionStatuses.FAILED,
            paymentStatus: PaymentStatuses.FAILED,
            orderStatus: OrderStatus.UNFINISHED,
            deleteCart: false,
          };
    case 'CANCELLATION':
      return success
        ? {
            transactionType: TransactionTypes.CANCEL_AUTHORIZATION,
            transactionStatus: TransactionStatuses.SUCCESS,
            paymentStatus: PaymentStatuses.CANCELLED,
            orderStatus: OrderStatus.UNFINISHED,
            deleteCart: false,
          }
        : null;
    case 'REFUND':
    case 'CANCEL_OR_REFUND':
      return success
        ? {
            transactionType: TransactionTypes.REFUND,
            transactionStatus: TransactionStatuses.SUCCESS,
            paymentStatus: PaymentStatuses.PAID,
            orderStatus: OrderStatus.NEW,
            deleteCart: false,
          }
        : null;
    case 'CHARGEBACK':
      return {
        transactionType: TransactionTypes.CHARGEBACK,
        transactionStatus: TransactionStatuses.SUCCESS,
        paymentStatus: PaymentStatuses.CHARGEBACK,
        orderStatus: OrderStatus.NEW,
        deleteCart: false,
      };
    default:
      return null;
  }
}
