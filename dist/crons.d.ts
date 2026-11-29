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
    /** Hourly: expire overdue quotes, send the chaser and expiry reminders
     *  (all free), then the premium follow-up sequences and webhook retries. */
    hourly(): Promise<void>;
}
//# sourceMappingURL=crons.d.ts.map