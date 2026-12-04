"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.requestClientIp = exports.requestVatRate = exports.isInclusive = exports.totalsRows = exports.netOfGross = exports.formatMoney = exports.lineTotal = exports.quoteTotals = exports.QuotationEvent = exports.QuotationPaymentService = exports.QuotationProService = exports.QuotationService = exports.getOptions = exports.QuotationsPlugin = void 0;
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
var plugin_1 = require("./plugin");
Object.defineProperty(exports, "QuotationsPlugin", { enumerable: true, get: function () { return plugin_1.QuotationsPlugin; } });
Object.defineProperty(exports, "getOptions", { enumerable: true, get: function () { return plugin_1.getOptions; } });
var quotation_service_1 = require("./quotation.service");
Object.defineProperty(exports, "QuotationService", { enumerable: true, get: function () { return quotation_service_1.QuotationService; } });
var pro_service_1 = require("./pro.service");
Object.defineProperty(exports, "QuotationProService", { enumerable: true, get: function () { return pro_service_1.QuotationProService; } });
var payment_service_1 = require("./payment.service");
Object.defineProperty(exports, "QuotationPaymentService", { enumerable: true, get: function () { return payment_service_1.QuotationPaymentService; } });
var events_1 = require("./events");
Object.defineProperty(exports, "QuotationEvent", { enumerable: true, get: function () { return events_1.QuotationEvent; } });
__exportStar(require("./types"), exports);
var pricing_1 = require("./pricing");
Object.defineProperty(exports, "quoteTotals", { enumerable: true, get: function () { return pricing_1.quoteTotals; } });
Object.defineProperty(exports, "lineTotal", { enumerable: true, get: function () { return pricing_1.lineTotal; } });
Object.defineProperty(exports, "formatMoney", { enumerable: true, get: function () { return pricing_1.formatMoney; } });
var pricing_2 = require("./pricing");
Object.defineProperty(exports, "netOfGross", { enumerable: true, get: function () { return pricing_2.netOfGross; } });
Object.defineProperty(exports, "totalsRows", { enumerable: true, get: function () { return pricing_2.totalsRows; } });
Object.defineProperty(exports, "isInclusive", { enumerable: true, get: function () { return pricing_2.isInclusive; } });
Object.defineProperty(exports, "requestVatRate", { enumerable: true, get: function () { return pricing_2.requestVatRate; } });
var client_ip_1 = require("./client-ip");
Object.defineProperty(exports, "requestClientIp", { enumerable: true, get: function () { return client_ip_1.requestClientIp; } });
//# sourceMappingURL=index.js.map