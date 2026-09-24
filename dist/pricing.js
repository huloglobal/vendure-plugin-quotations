"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.roundPence = roundPence;
exports.lineTotal = lineTotal;
exports.quoteTotals = quoteTotals;
exports.formatMoney = formatMoney;
/** Round half-up to an integer (money stays in minor units throughout). */
function roundPence(v) {
    return Math.round(v + Number.EPSILON);
}
function lineTotal(line) {
    const qty = Math.max(0, Math.floor(line.quantity || 0));
    const unit = Math.max(0, Math.floor(line.unitPricePence || 0));
    const disc = Math.min(100, Math.max(0, Number(line.lineDiscountPercent || 0)));
    // Integer arithmetic before the single rounding step: (1 - 33/100) is not exactly 0.67 in floating point.
    return Math.round((qty * unit * (100 - disc)) / 100);
}
/**
 * subtotal (Σ discounted lines, ex-VAT)
 *   − quote-level discount (percent of subtotal, or fixed pence, clamped)
 *   + VAT on the discounted amount
 */
function quoteTotals(lines, discountType, discountValue, vatRate) {
    const subTotalPence = lines.reduce((s, l) => s + lineTotal(l), 0);
    let discountPence = 0;
    if (discountType === 'percent') {
        const pct = Math.min(100, Math.max(0, Number(discountValue || 0)));
        discountPence = Math.round((subTotalPence * pct) / 100);
    }
    else if (discountType === 'fixed') {
        discountPence = Math.min(subTotalPence, Math.max(0, Math.floor(discountValue || 0)));
    }
    const netPence = subTotalPence - discountPence;
    const rate = Math.min(100, Math.max(0, Number(vatRate || 0)));
    const vatPence = Math.round((netPence * rate) / 100);
    return { subTotalPence, discountPence, vatPence, totalPence: netPence + vatPence };
}
const CURRENCY_SYMBOLS = {
    GBP: '£', USD: '$', EUR: '€', AUD: 'A$', CAD: 'C$', NZD: 'NZ$', CHF: 'CHF ', SEK: 'kr ',
};
function formatMoney(pence, currency) {
    var _a;
    const sym = (_a = CURRENCY_SYMBOLS[currency]) !== null && _a !== void 0 ? _a : `${currency} `;
    const sign = pence < 0 ? '−' : '';
    return `${sign}${sym}${(Math.abs(pence) / 100).toFixed(2)}`;
}
//# sourceMappingURL=pricing.js.map