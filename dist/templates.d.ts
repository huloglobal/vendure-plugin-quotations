import { QuoteChannelConfig } from './types';
export declare function renderQuoteEmailText(body: string): string;
/** Simple, mail-client-safe HTML wrapper around the (already rendered) body. */
export declare function renderQuoteEmailHtml(body: string, q: any, cfg: QuoteChannelConfig, url: string): string;
/** The public customer-facing quote page (view / accept / decline / print). */
export declare function renderQuotePage(q: any, cfg: QuoteChannelConfig, opts?: {
    message?: string;
    done?: boolean;
}): string;
//# sourceMappingURL=templates.d.ts.map