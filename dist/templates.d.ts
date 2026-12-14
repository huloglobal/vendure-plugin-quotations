import { PartNumberDisplay } from './part-numbers';
import { QuoteChannelConfig } from './types';
/** A #rgb / #rrggbb colour, else the default: the accent lands inside the page's <style> block. */
export declare function pageAccent(c: unknown): string;
/** The store's website for an href: http(s) as typed, a bare domain gets https://, any other scheme (javascript:, data:) is dropped. */
export declare function websiteHref(u: unknown): string;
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
/**
 * `codes` decides the code under each line: the part number with its label,
 * else the SKU unless `hideSku` (see part-numbers.ts). Default: part numbers
 * labelled "Part no.", the SKU otherwise.
 */
export declare function renderQuotePage(q: any, cfg: QuoteChannelConfig, opts?: {
    message?: string;
    done?: boolean;
    preview?: boolean;
    extra?: QuotePageExtras;
    codes?: PartNumberDisplay;
}): string;
//# sourceMappingURL=templates.d.ts.map