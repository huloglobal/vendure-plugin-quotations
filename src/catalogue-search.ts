// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Which catalogue the quote builder's product search should read.
 *
 * Vendure's default search plugin keeps a denormalised `search_index_item`
 * table — one row per variant, language and channel with the translated
 * names, SKU and channel price already resolved — so searching it needs
 * no translation joins. It is only populated once the host has run
 * (re)indexing, and hosts on Elasticsearch or a custom search strategy
 * may not have the table at all, so the decision is made per channel
 * from the languages that actually have rows and falls back to the live
 * `product_variant` tables otherwise.
 */
export type CatalogueSource =
    | { source: 'index'; languageCode: string }
    | { source: 'variants' };

/**
 * `languagesInIndex` is the set of language codes with at least one index
 * row for the channel (any shape: strings, `{ languageCode }` rows or a
 * failed lookup). The admin's language wins, English is the fallback,
 * and without either the live variant tables are used.
 */
export function pickCatalogueSource(languagesInIndex: unknown, lang: string): CatalogueSource {
    const present = new Set<string>();
    if (Array.isArray(languagesInIndex)) {
        for (const entry of languagesInIndex) {
            const code = typeof entry === 'string' ? entry : (entry as any)?.languageCode;
            if (typeof code === 'string' && code) present.add(code.toLowerCase());
        }
    }
    const wanted = String(lang || 'en').toLowerCase();
    if (present.has(wanted)) return { source: 'index', languageCode: wanted };
    if (present.has('en')) return { source: 'index', languageCode: 'en' };
    return { source: 'variants' };
}
