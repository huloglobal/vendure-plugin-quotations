import { QuoteChannelConfig } from './types';
/** The public customer-facing quote page (view / accept / decline / print). */
export interface QuotePageExtras {
    /** HULO Payments (or host) pay link for what is due now */
    payUrl?: string;
    /** what the pay button pays, e.g. "Pay the deposit of £500.00" */
    payLabel?: string;
    paid?: boolean;
    /** "A deposit of £500.00 (25%) is due on acceptance; the balance of £1,500.00 follows." */
    depositText?: string;
    pdfUrl?: string;
}
export declare function renderQuotePage(q: any, cfg: QuoteChannelConfig, opts?: {
    message?: string;
    done?: boolean;
    preview?: boolean;
    extra?: QuotePageExtras;
}): string;
//# sourceMappingURL=templates.d.ts.map