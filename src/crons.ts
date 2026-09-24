import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Logger, ProcessContext } from '@vendure/core';
import { QuotationService } from './quotation.service';
import { QuotationsPlugin, getOptions } from './plugin';

const loggerCtx = 'Quotations';

@Injectable()
export class QuotationCrons {
    constructor(private service: QuotationService, private processContext: ProcessContext) {}

    /** Concurrency guard — duplicate same-tick invocations exit immediately
     *  (schedule explorers have been observed double-firing handlers, and
     *  overlapping runs could double-send chaser emails). */
    private runInFlight = false;

    /** Hourly: expire overdue quotes (free tier — data correctness), then
     *  send chasers/expiry reminders (premium only — they email customers). */
    @Cron(CronExpression.EVERY_HOUR)
    async hourly() {
        if (this.processContext.isServer) return;
        if (getOptions().disableCron) return;
        if (this.runInFlight) { Logger.warn('hourly tick skipped — previous run still in progress', loggerCtx); return; }
        this.runInFlight = true;
        try {
            await this.service.expireOverdue();
            if (QuotationsPlugin.hasPremiumAccess()) {
                const r = await this.service.runChasers();
                if (r.chasers || r.expiryReminders) {
                    Logger.info(`sent ${r.chasers} chaser(s) + ${r.expiryReminders} expiry reminder(s)`, loggerCtx);
                }
            }
        } finally {
            this.runInFlight = false;
        }
    }
}
