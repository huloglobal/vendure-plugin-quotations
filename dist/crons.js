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
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
const common_1 = require("@nestjs/common");
const schedule_1 = require("@nestjs/schedule");
const core_1 = require("@vendure/core");
const quotation_service_1 = require("./quotation.service");
const pro_service_1 = require("./pro.service");
const plugin_1 = require("./plugin");
const loggerCtx = 'Quotations';
/** Upper bound for one hourly pass; a stuck pass is logged and the guard released. */
const HOURLY_DEADLINE_MS = 15 * 60000;
let QuotationCrons = class QuotationCrons {
    constructor(service, pro, processContext) {
        this.service = service;
        this.pro = pro;
        this.processContext = processContext;
        /** Concurrency guard — duplicate same-tick invocations exit immediately
         *  (schedule explorers have been observed double-firing handlers, and
         *  overlapping runs could double-send chaser emails). */
        this.runInFlight = false;
    }
    /** Hourly: expire overdue quotes (free), make the premium last-chance
     *  price offers (before the reminders, so an offered quote gets that one
     *  e-mail instead of the plain expiry reminder), send the chaser and
     *  expiry reminders (free), then the premium follow-up sequences and
     *  webhook retries. */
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
        // A run that never returns (a stalled SMTP or DB call) must not block
        // every later hour: give it a deadline, log it, and free the guard.
        // The chaser sends are per-quote conditional updates, so a late
        // completion cannot double-send.
        let step = 'expireOverdue';
        const run = (async () => {
            await this.service.expireOverdue();
            step = 'runExpiryOffers';
            // Premium and new: a fault here must not stop the free chaser and expiry reminder below.
            try {
                const o = await this.pro.runExpiryOffers();
                if (o)
                    core_1.Logger.info(`e-mailed ${o} last-chance price offer(s)`, loggerCtx);
            }
            catch (e) {
                core_1.Logger.error(`last-chance price pass failed: ${(e === null || e === void 0 ? void 0 : e.message) || e}`, loggerCtx);
            }
            step = 'runChasers';
            const r = await this.service.runChasers(this.pro.takeReminderHolds());
            if (r.chasers || r.expiryReminders) {
                core_1.Logger.info(`sent ${r.chasers} chaser(s) + ${r.expiryReminders} expiry reminder(s)`, loggerCtx);
            }
            step = 'runFollowUps';
            const f = await this.pro.runFollowUps();
            if (f)
                core_1.Logger.info(`sent ${f} follow-up e-mail(s)`, loggerCtx);
            step = 'webhooks';
            await this.pro.hourlyWebhooks();
        })();
        let timer;
        const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hourly run exceeded ${HOURLY_DEADLINE_MS / 60000} min in ${step}`)), HOURLY_DEADLINE_MS); });
        try {
            await Promise.race([run, deadline]);
        }
        catch (e) {
            core_1.Logger.error(`quotations hourly run failed: ${(e === null || e === void 0 ? void 0 : e.message) || e}`, loggerCtx);
        }
        finally {
            if (timer)
                clearTimeout(timer);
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
    __metadata("design:paramtypes", [quotation_service_1.QuotationService, pro_service_1.QuotationProService, core_1.ProcessContext])
], QuotationCrons);
//# sourceMappingURL=crons.js.map