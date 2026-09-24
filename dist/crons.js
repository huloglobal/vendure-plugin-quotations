"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuotationCrons = void 0;
const common_1 = require("@nestjs/common");
const schedule_1 = require("@nestjs/schedule");
const core_1 = require("@vendure/core");
const quotation_service_1 = require("./quotation.service");
const plugin_1 = require("./plugin");
const loggerCtx = 'Quotations';
let QuotationCrons = class QuotationCrons {
    constructor(service, processContext) {
        this.service = service;
        this.processContext = processContext;
        /** Concurrency guard — duplicate same-tick invocations exit immediately
         *  (schedule explorers have been observed double-firing handlers, and
         *  overlapping runs could double-send chaser emails). */
        this.runInFlight = false;
    }
    /** Hourly: expire overdue quotes (free tier — data correctness), then
     *  send chasers/expiry reminders (premium only — they email customers). */
    async hourly() {
        if (this.processContext.isServer)
            return;
        if ((0, plugin_1.getOptions)().disableCron)
            return;
        if (this.runInFlight) {
            core_1.Logger.warn('hourly tick skipped — previous run still in progress', loggerCtx);
            return;
        }
        this.runInFlight = true;
        try {
            await this.service.expireOverdue();
            if (plugin_1.QuotationsPlugin.hasPremiumAccess()) {
                const r = await this.service.runChasers();
                if (r.chasers || r.expiryReminders) {
                    core_1.Logger.info(`sent ${r.chasers} chaser(s) + ${r.expiryReminders} expiry reminder(s)`, loggerCtx);
                }
            }
        }
        finally {
            this.runInFlight = false;
        }
    }
};
exports.QuotationCrons = QuotationCrons;
__decorate([
    (0, schedule_1.Cron)(schedule_1.CronExpression.EVERY_HOUR),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", []),
    __metadata("design:returntype", Promise)
], QuotationCrons.prototype, "hourly", null);
exports.QuotationCrons = QuotationCrons = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [quotation_service_1.QuotationService, core_1.ProcessContext])
], QuotationCrons);
//# sourceMappingURL=crons.js.map