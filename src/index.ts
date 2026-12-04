// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
export { QuotationsPlugin, getOptions } from './plugin';
export type { QuotationsInitOptions } from './plugin';
export { QuotationService } from './quotation.service';
export { QuotationProService } from './pro.service';
export { QuotationPaymentService } from './payment.service';
export { QuotationEvent, QuotationEventType, QuotationEventQuote } from './events';
export type { QuotePayLinkProvider, QuotePayLinkInput, QuotePayLink } from './pay-links';
export * from './types';
export { quoteTotals, lineTotal, formatMoney } from './pricing';
export { netOfGross, totalsRows, isInclusive, requestVatRate } from './pricing';
export { requestClientIp } from './client-ip';
export type { QuotationsTrustedClientIpOptions } from './client-ip';
