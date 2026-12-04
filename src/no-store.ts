// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import type { Response } from 'express';

/**
 * `Cache-Control` for the HTML pages that carry a customer's or the
 * store's data: the customer quote page (its address holds the quote's
 * secret token) and the admin previews of the quote e-mail and the weekly
 * report. No browser, proxy or CDN should keep a copy of them.
 */
export const NO_STORE = 'private, no-store';

/** Call first in the handler, so the refusals and errors it sends carry it too. */
export function noStore(res: Pick<Response, 'setHeader'>): void {
    res.setHeader('Cache-Control', NO_STORE);
}
