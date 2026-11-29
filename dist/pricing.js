"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.roundPence = roundPence;
exports.lineTotal = lineTotal;
exports.quoteTotals = quoteTotals;
exports.netOfGross = netOfGross;
exports.totalsRows = totalsRows;
exports.isInclusive = isInclusive;
exports.requestVatRate = requestVatRate;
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
 * Prices excluding VAT (`pricesIncludeTax` false, the default):
 *   subtotal (Σ discounted lines, ex-VAT)
 *   − quote-level discount (percent of subtotal, or fixed pence, clamped)
 *   + VAT on the discounted amount
 *
 * Prices including VAT (`pricesIncludeTax` true — a Vendure channel with
 * "prices include tax", where the variant price already carries VAT): the
 * lines and a fixed discount are gross, the total is Σ gross lines − gross
 * discount exactly (so it matches the basket and the order Vendure would
 * build), and the VAT inside it is split out: net = round(total ÷ (1 + rate)),
 * VAT = total − net. VAT is never added on top.
 *
 * Either way the stored figures keep one meaning: `subTotalPence` and
 * `discountPence` are ex-VAT, `vatPence` is the VAT and `totalPence` the
 * amount payable, so subTotal − discount + VAT = total.
 */
function quoteTotals(lines, discountType, discountValue, vatRate, pricesIncludeTax = false) {
    const linesPence = lines.reduce((s, l) => s + lineTotal(l), 0);
    let discountOnLines = 0;
    if (discountType === 'percent') {
        const pct = Math.min(100, Math.max(0, Number(discountValue || 0)));
        discountOnLines = Math.round((linesPence * pct) / 100);
    }
    else if (discountType === 'fixed') {
        discountOnLines = Math.min(linesPence, Math.max(0, Math.floor(discountValue || 0)));
    }
    const rate = Math.min(100, Math.max(0, Number(vatRate || 0)));
    if (!pricesIncludeTax) {
        const netPence = linesPence - discountOnLines;
        const vatPence = Math.round((netPence * rate) / 100);
        return { subTotalPence: linesPence, discountPence: discountOnLines, vatPence, totalPence: netPence + vatPence };
    }
    const totalPence = linesPence - discountOnLines;
    const netPence = netOfGross(totalPence, rate);
    const discountPence = netOfGross(discountOnLines, rate);
    return { subTotalPence: netPence + discountPence, discountPence, vatPence: totalPence - netPence, totalPence };
}
/** The ex-VAT part of a VAT-inclusive amount (integer maths, half-up). */
function netOfGross(grossPence, ratePercent) {
    const rate = Math.min(100, Math.max(0, Number(ratePercent || 0)));
    if (!rate)
        return grossPence;
    // ×100 first so 20% stays exact: 1749900 / 120 instead of 17499 / 1.2.
    return Math.round((grossPence * 100) / (100 + rate) + Number.EPSILON);
}
/**
 * The totals block every customer-facing render shows (quote page, PDF,
 * admin detail). Ex-VAT quotes: Subtotal, Discount, VAT, Total. VAT-inclusive
 * quotes show the lines' gross figures and the VAT the total includes, so the
 * rows add up to what the customer sees on the lines.
 */
function totalsRows(q) {
    const n = (v) => Number(v || 0);
    const pct = `${Number(q.vatRate || 0).toFixed(2).replace(/\.?0+$/, '')}%`;
    if (!isInclusive(q)) {
        const rows = [{ label: 'Subtotal', pence: n(q.subTotalPence) }];
        if (n(q.discountPence) > 0)
            rows.push({ label: 'Discount', pence: n(q.discountPence), negative: true });
        rows.push({ label: `VAT (${pct})`, pence: n(q.vatPence) });
        rows.push({ label: 'Total', pence: n(q.totalPence), grand: true });
        return rows;
    }
    const linesGross = (q.lines || []).reduce((s, l) => s + n(l.totalPence), 0);
    const discountGross = Math.max(0, linesGross - n(q.totalPence));
    const rows = [{ label: 'Subtotal (inc. VAT)', pence: linesGross }];
    if (discountGross > 0)
        rows.push({ label: 'Discount', pence: discountGross, negative: true });
    rows.push({ label: 'Total', pence: n(q.totalPence), grand: true });
    rows.push({ label: `Includes VAT (${pct})`, pence: n(q.vatPence), muted: true });
    return rows;
}
/** A quote whose line prices include VAT. */
function isInclusive(q) {
    const v = q === null || q === void 0 ? void 0 : q.pricesIncludeTax;
    return v === true || v === 1 || v === '1' || v === 'true';
}
/**
 * The VAT rate for a storefront request: the catalogue lines' own rate (their
 * tax category in the channel's default zone). One quote carries one rate, so
 * when lines differ the rate covering the most value wins and `mixed` tells
 * the caller to flag it for staff. No catalogue rate → the channel default.
 */
function requestVatRate(lines, fallback) {
    const weight = new Map();
    for (const l of lines) {
        if (!l.productVariantId || l.taxRate == null || !Number.isFinite(Number(l.taxRate)))
            continue;
        const r = Number(l.taxRate);
        weight.set(r, (weight.get(r) || 0) + lineTotal(l));
    }
    const rates = [...weight.keys()].sort((a, b) => a - b);
    if (!rates.length)
        return { rate: Number(fallback) || 0, mixed: false, rates };
    const rate = [...weight.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    return { rate, mixed: rates.length > 1, rates };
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