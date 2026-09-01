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
    emailSubject: 'Your quotation {{reference}} from {{businessName}}',
    emailBody: 'Hi {{customerName}},\n\nThank you for your enquiry. Your quotation {{reference}} for {{total}} is ready — ' +
        'view it, and accept or decline online, at the link below:\n\n{{quoteUrl}}\n\n' +
        'The quotation is valid until {{validUntil}}. If anything needs adjusting, just reply to this email.\n\n' +
        'Best regards,\n{{staffName}}\n{{businessName}}',
    notifyOnView: false,
    websiteUrl: '',
    phone: '',
    addressText: '',
    footerNote: '',
};
//# sourceMappingURL=types.js.map