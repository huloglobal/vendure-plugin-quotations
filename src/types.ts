export type QuoteStatus =
    | 'draft'
    | 'sent'
    | 'viewed'
    | 'accepted'
    | 'declined'
    | 'expired'
    | 'converted'
    | 'cancelled';

export type DiscountType = 'none' | 'percent' | 'fixed';

export interface QuoteLineInput {
    productVariantId?: number | null;
    sku?: string;
    description: string;
    quantity: number;
    /** unit price in minor units (pence) excluding VAT */
    unitPricePence: number;
    /** 0–100, per-line percentage discount */
    lineDiscountPercent?: number;
}

export interface QuoteInput {
    customerId?: number | null;
    customerName: string;
    customerEmail: string;
    customerCompany?: string;
    customerPhone?: string;
    /** customer-visible notes shown on the quote */
    notes?: string;
    /** internal only — never rendered on the customer page/email */
    internalNotes?: string;
    terms?: string;
    vatRate?: number;
    discountType?: DiscountType;
    /** percent (0–100) when discountType=percent, pence when fixed */
    discountValue?: number;
    currency?: string;
    validityDays?: number;
    /** member of staff the quote is sent as (From display name + Reply-To) */
    preparedByName?: string;
    preparedByEmail?: string;
    lines: QuoteLineInput[];
}

export interface QuoteChannelConfig {
    channelId: number;
    channelCode?: string;
    numberPrefix: string;
    nextNumber: number;
    defaultValidityDays: number;
    defaultVatRate: number;
    defaultTerms: string;
    businessName: string;
    replyTo: string;
    /** where the customer accept/decline notifications go */
    notifyEmail: string;
    currency: string;
    /** logo shown on the public quote page + email (absolute URL) */
    logoUrl: string;
    /** brand accent colour for the public page/email */
    accentColor: string;
    chaserEnabled: boolean;
    /** days after send with no view/response before the single chaser */
    chaserAfterDays: number;
    /** days before expiry to send the expiry reminder */
    expiryReminderDays: number;
    emailSubject: string;
    emailBody: string;
    /** email the staff/notify address when the customer first opens the quote */
    notifyOnView: boolean;
    /** channel branding shown in email + quote-page footers */
    websiteUrl: string;
    phone: string;
    addressText: string;
    footerNote: string;
}

export const DEFAULT_CONFIG: Omit<QuoteChannelConfig, 'channelId' | 'channelCode'> = {
    numberPrefix: 'Q-',
    nextNumber: 1,
    defaultValidityDays: 30,
    defaultVatRate: 20,
    defaultTerms:
        'Prices are valid until the date shown above. Payment terms: on acceptance unless otherwise agreed in writing. All licences are supplied subject to our standard terms of sale.',
    businessName: '',
    replyTo: '',
    notifyEmail: '',
    currency: 'GBP',
    logoUrl: '',
    accentColor: '#1d4ed8',
    chaserEnabled: true,
    chaserAfterDays: 3,
    expiryReminderDays: 3,
    emailSubject: 'Your quotation {{reference}} from {{businessName}}',
    emailBody:
        'Hi {{customerName}},\n\nThank you for your enquiry. Your quotation {{reference}} for {{total}} is ready — ' +
        'view it, and accept or decline online, at the link below:\n\n{{quoteUrl}}\n\n' +
        'The quotation is valid until {{validUntil}}. If anything needs adjusting, just reply to this email.\n\n' +
        'Best regards,\n{{staffName}}\n{{businessName}}',
    notifyOnView: false,
    websiteUrl: '',
    phone: '',
    addressText: '',
    footerNote: '',
};

export interface QuotationsPluginOptions {
    /** Public base URL of the Vendure server (for quote links), e.g. https://shop.example.com */
    publicBaseUrl?: string;
    /** Disable the hourly expiry / chaser cron */
    disableCron?: boolean;
    /** SMTP override; falls back to SMTP_SERVER/SMTP_PORT/SMTP_USER/SMTP_PASSWORD/SMTP_FROM env */
    smtp?: { host: string; port: number; user: string; pass: string; from: string };
}
