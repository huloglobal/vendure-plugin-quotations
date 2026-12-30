// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
export type QuoteStatus =
    | 'requested'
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
    /**
     * Manufacturer part number shown to the customer instead of the SKU (up to
     * 64 characters). Empty: a catalogue line takes the variant's (see the
     * `partNumbers` option). Left out of an update: the line keeps the one it has.
     */
    partNumber?: string | null;
    description: string;
    quantity: number;
    /** unit price in minor units (pence): excluding VAT, or including it when the quote's `pricesIncludeTax` is set */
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
    /**
     * The customer's purchase-order number (optional, up to 64 characters).
     * Left out of an update, the stored one is kept; '' or null removes it.
     */
    poNumber?: string | null;
    /**
     * The customer's VAT number (optional, up to 32 characters: letters,
     * digits, spaces and hyphens). Left out of an update, the stored one is kept.
     */
    customerVatNumber?: string | null;
    /** customer-visible notes shown on the quote */
    notes?: string;
    /** internal only — never rendered on the customer page/email */
    internalNotes?: string;
    terms?: string;
    vatRate?: number;
    /**
     * Line prices (and a fixed discount) include VAT, as on a Vendure channel
     * with "prices include tax". Default: the channel's setting for a new
     * quote, the quote's own setting on an edit.
     */
    pricesIncludeTax?: boolean;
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
    /** read-only, from the Vendure channel: catalogue prices include tax */
    channelPricesIncludeTax?: boolean;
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
    /**
     * Last-chance price (premium, off by default): `expiryOfferDays` before a
     * sent quote's validUntil, `expiryOfferPercent` comes off what the customer
     * pays and they are e-mailed once. Accepting converts at the reduced price.
     */
    expiryOfferEnabled: boolean;
    /** percentage taken off the price the customer would pay (0.5–50, two decimals; default 5) */
    expiryOfferPercent: number;
    /** how many days before validUntil the offer is made (1–30; default 3) */
    expiryOfferDays: number;
    emailSubject: string;
    emailBody: string;
    /** email the staff/notify address when the customer first opens the quote */
    notifyOnView: boolean;
    /** channel branding shown in email + quote-page footers */
    websiteUrl: string;
    phone: string;
    addressText: string;
    footerNote: string;
    /** accept customer-initiated quote requests via POST /quotations/request */
    acceptRequests: boolean;
    /** acknowledgement text e-mailed to the customer when a request lands (sent in the shared e-mail design) */
    requestAckBody: string;
    /** create a HULO Payments pay link (and e-mail it) as soon as the customer accepts */
    payLinkOnAccept: boolean;
    /** attach the quote as a PDF to the quote e-mail */
    attachPdf: boolean;
}

/** A customer-initiated request, posted by a storefront (public, unauthenticated). */
export interface QuoteRequestLineInput {
    productVariantId?: number | string | null;
    sku?: string;
    description?: string;
    quantity?: number;
}

export interface QuoteRequestInput {
    name: string;
    email: string;
    company?: string;
    phone?: string;
    /** the requester's purchase-order number, if they have one (optional) */
    poNumber?: string;
    /** the requester's VAT number (optional) */
    vatNumber?: string;
    /** free-text requirements / message from the customer */
    message?: string;
    /** where the request came from, e.g. "basket", "calculator", "product:office-2021" */
    source?: string;
    lines?: QuoteRequestLineInput[];
    /** honeypot — any value means a bot filled the form */
    website?: string;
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
    expiryOfferEnabled: false,
    expiryOfferPercent: 5,
    expiryOfferDays: 3,
    emailSubject: 'Your quotation {{reference}} from {{businessName}}',
    emailBody:
        'Hi {{customerName}},\n\nThank you for your enquiry. Your quotation {{reference}} for {{total}} is ready — ' +
        'view it, and accept or decline online, at the link below:\n\n{{quoteUrl}}\n\n' +
        'The quotation is valid until {{validUntil}}. If anything needs adjusting, simply reply to this e-mail.\n\n' +
        'Kind regards,\n{{staffName}}\n{{businessName}}',
    notifyOnView: false,
    websiteUrl: '',
    phone: '',
    addressText: '',
    footerNote: '',
    acceptRequests: true,
    requestAckBody:
        'Hi {{customerName}},\n\nThanks for your quote request — your reference is {{reference}}. ' +
        'One of our team will price it and e-mail your formal quotation shortly.\n\n' +
        'What you asked for:\n{{summary}}\n\n' +
        'If you need to add anything, simply reply to this e-mail.\n\nKind regards,\n{{businessName}}',
    payLinkOnAccept: false,
    attachPdf: false,
};

export interface QuotationsPluginOptions {
    /** Public base URL of the Vendure server (for quote links), e.g. https://shop.example.com */
    publicBaseUrl?: string;
    /** Disable the hourly expiry / chaser cron */
    disableCron?: boolean;
    /** SMTP override; falls back to SMTP_SERVER/SMTP_PORT/SMTP_USER/SMTP_PASSWORD/SMTP_FROM env */
    smtp?: { host: string; port: number; user: string; pass: string; from: string };
    /**
     * Pay links for accepted quotes. Without it, Quotations uses HULO Payments
     * for Vendure when that plugin is installed (detected at runtime, no
     * dependency); pass your own provider to use something else.
     */
    payLinks?: import('./pay-links').QuotePayLinkProvider;
    /** Let webhooks reach private / loopback addresses (tests and closed networks only). */
    allowPrivateWebhooks?: boolean;
    /**
     * Believe the shopper's address relayed by your storefront's server
     * (`x-real-client-ip`) on POST /quotations/request, so the per-IP request
     * limit counts visitors rather than the storefront server. Only when the
     * request carries `secret` in `secretHeader` (default `x-quotations-proxy`;
     * a host running HULO Checkout Guard can reuse `x-checkout-guard-proxy`
     * and its secret) and, if `trustedProxies` is set, comes from one of those
     * peers. Off by default.
     */
    trustedClientIp?: import('./client-ip').QuotationsTrustedClientIpOptions;
    /**
     * Show customers a manufacturer part number instead of the SKU. Catalogue
     * lines take it from a ProductVariant custom field (`customField`) when they
     * are created or priced, if the value matches `pattern`; staff can type or
     * change it per line. Customers see `label` + the part number (default
     * "Part no."); with `hideSku: true` a line without one shows no code, so the
     * SKU never reaches a customer. Staff still see both. Free.
     */
    partNumbers?: import('./part-numbers').PartNumbersOptions;
}
