"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_CONFIG = void 0;
exports.DEFAULT_CONFIG = {
    numberPrefix: 'Q-',
    nextNumber: 1,
    defaultValidityDays: 30,
    defaultVatRate: 20,
    defaultTerms: 'Prices are valid until the date shown above. Payment terms: on acceptance unless otherwise agreed in writing. All licences are supplied subject to our standard terms of sale.',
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
    emailBody: 'Hi {{customerName}},\n\nThank you for your enquiry. Your quotation {{reference}} for {{total}} is ready — ' +
        'view it, and accept or decline online, at the link below:\n\n{{quoteUrl}}\n\n' +
        'The quotation is valid until {{validUntil}}. If anything needs adjusting, simply reply to this e-mail.\n\n' +
        'Kind regards,\n{{staffName}}\n{{businessName}}',
    notifyOnView: false,
    websiteUrl: '',
    phone: '',
    addressText: '',
    footerNote: '',
    acceptRequests: true,
    requestAckBody: 'Hi {{customerName}},\n\nThanks for your quote request — your reference is {{reference}}. ' +
        'One of our team will price it and e-mail your formal quotation shortly.\n\n' +
        'What you asked for:\n{{summary}}\n\n' +
        'If you need to add anything, simply reply to this e-mail.\n\nKind regards,\n{{businessName}}',
    payLinkOnAccept: false,
    attachPdf: false,
};
//# sourceMappingURL=types.js.map