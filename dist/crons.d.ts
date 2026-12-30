import { ProcessContext } from '@vendure/core';
import { QuotationService } from './quotation.service';
import { QuotationProService } from './pro.service';
export declare class QuotationCrons {
    private service;
    private pro;
    private processContext;
    constructor(service: QuotationService, pro: QuotationProService, processContext: ProcessContext);
    /** Concurrency guard — duplicate same-tick invocations exit immediately
     *  (schedule explorers have been observed double-firing handlers, and
     *  overlapping runs could double-send chaser emails). */
    private runInFlight;
    /** Hourly: expire overdue quotes (free), make the premium last-chance
     *  price offers (before the reminders, so an offered quote gets that one
     *  e-mail instead of the plain expiry reminder), send the chaser and
     *  expiry reminders (free), then the premium follow-up sequences and
     *  webhook retries. */
    hourly(): Promise<void>;
}
//# sourceMappingURL=crons.d.ts.map