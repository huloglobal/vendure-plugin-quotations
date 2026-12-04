// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { pickCatalogueSource } from '../src/catalogue-search';

describe('pickCatalogueSource', () => {
    it('uses the search index in the admin language when it has rows', () => {
        expect(pickCatalogueSource([{ languageCode: 'de' }, { languageCode: 'en' }], 'de'))
            .toEqual({ source: 'index', languageCode: 'de' });
    });
    it('falls back to English index rows when the admin language is not indexed', () => {
        expect(pickCatalogueSource(['en'], 'fr')).toEqual({ source: 'index', languageCode: 'en' });
        expect(pickCatalogueSource([{ languageCode: 'EN' }], 'FR')).toEqual({ source: 'index', languageCode: 'en' });
    });
    it('falls back to the live variant tables when the index is empty, missing or unreadable', () => {
        expect(pickCatalogueSource([], 'en')).toEqual({ source: 'variants' });
        expect(pickCatalogueSource(undefined, 'en')).toEqual({ source: 'variants' });
        expect(pickCatalogueSource(null, 'en')).toEqual({ source: 'variants' });
        expect(pickCatalogueSource([{ languageCode: null }, {}], 'en')).toEqual({ source: 'variants' });
        expect(pickCatalogueSource([{ languageCode: 'de' }], 'fr')).toEqual({ source: 'variants' });
    });
    it('treats a blank language as English', () => {
        expect(pickCatalogueSource(['en'], '')).toEqual({ source: 'index', languageCode: 'en' });
    });
});
