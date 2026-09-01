import { ProcessContext } from '@vendure/core';
import { QuotationService } from './quotation.service';
export declare class QuotationCrons {
    private service;
    private processContext;
    constructor(service: QuotationService, processContext: ProcessContext);
    /** Concurrency guard — duplicate same-tick invocations exit immediately
     *  (schedule explorers have been observed double-firing handlers, and
     *  overlapping runs could double-send chaser emails). */
    private runInFlight;
    /** Hourly: expire overdue quotes (free tier — data correctness), then
     *  send chasers/expiry reminders (premium only — they email customers). */
    hourly(): Promise<void>;
}
//# sourceMappingURL=crons.d.ts.map