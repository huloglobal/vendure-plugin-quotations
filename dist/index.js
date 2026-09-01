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
exports.formatMoney = exports.lineTotal = exports.quoteTotals = exports.QuotationService = exports.getOptions = exports.QuotationsPlugin = void 0;
var plugin_1 = require("./plugin");
Object.defineProperty(exports, "QuotationsPlugin", { enumerable: true, get: function () { return plugin_1.QuotationsPlugin; } });
Object.defineProperty(exports, "getOptions", { enumerable: true, get: function () { return plugin_1.getOptions; } });
var quotation_service_1 = require("./quotation.service");
Object.defineProperty(exports, "QuotationService", { enumerable: true, get: function () { return quotation_service_1.QuotationService; } });
__exportStar(require("./types"), exports);
var pricing_1 = require("./pricing");
Object.defineProperty(exports, "quoteTotals", { enumerable: true, get: function () { return pricing_1.quoteTotals; } });
Object.defineProperty(exports, "lineTotal", { enumerable: true, get: function () { return pricing_1.lineTotal; } });
Object.defineProperty(exports, "formatMoney", { enumerable: true, get: function () { return pricing_1.formatMoney; } });
//# sourceMappingURL=index.js.map