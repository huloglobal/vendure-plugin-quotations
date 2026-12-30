// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Logger, ProcessContext } from '@vendure/core';
import { QuotationService } from './quotation.service';
import { QuotationProService } from './pro.service';
import { getOptions } from './plugin';

const loggerCtx = 'Quotations';

/** Upper bound for one hourly pass; a stuck pass is logged and the guard released. */
const HOURLY_DEADLINE_MS = 15 * 60_000;

@Injectable()
export class QuotationCrons {
    constructor(private service: QuotationService, private pro: QuotationProService, private processContext: ProcessContext) {}

    /** Concurrency guard — duplicate same-tick invocations exit immediately
     *  (schedule explorers have been observed double-firing handlers, and
     *  overlapping runs could double-send chaser emails). */
    private runInFlight = false;

    /** Hourly: expire overdue quotes (free), make the premium last-chance
     *  price offers (before the reminders, so an offered quote gets that one
     *  e-mail instead of the plain expiry reminder), send the chaser and
     *  expiry reminders (free), then the premium follow-up sequences and
     *  webhook retries. */
    @Cron(CronExpression.EVERY_HOUR)
    async hourly() {
        if (this.processContext.isServer) return;
        if (getOptions().disableCron) return;
        if (this.runInFlight) { Logger.warn('hourly tick skipped — previous run still in progress', loggerCtx); return; }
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
                if (o) Logger.info(`e-mailed ${o} last-chance price offer(s)`, loggerCtx);
            } catch (e: any) {
                Logger.error(`last-chance price pass failed: ${e?.message || e}`, loggerCtx);
            }
            step = 'runChasers';
            const r = await this.service.runChasers(this.pro.takeReminderHolds());
            if (r.chasers || r.expiryReminders) {
                Logger.info(`sent ${r.chasers} chaser(s) + ${r.expiryReminders} expiry reminder(s)`, loggerCtx);
            }
            step = 'runFollowUps';
            const f = await this.pro.runFollowUps();
            if (f) Logger.info(`sent ${f} follow-up e-mail(s)`, loggerCtx);
            step = 'webhooks';
            await this.pro.hourlyWebhooks();
        })();
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`hourly run exceeded ${HOURLY_DEADLINE_MS / 60_000} min in ${step}`)), HOURLY_DEADLINE_MS); });
        try {
            await Promise.race([run, deadline]);
        } catch (e: any) {
            Logger.error(`quotations hourly run failed: ${e?.message || e}`, loggerCtx);
        } finally {
            if (timer) clearTimeout(timer);
            this.runInFlight = false;
        }
    }
}
