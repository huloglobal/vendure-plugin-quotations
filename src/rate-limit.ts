// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * A small in-memory sliding-window limiter for the public routes (per client
 * address and bucket). Per process; the request route also counts in the
 * database, so this is a first line of defence against floods and token
 * guessing, not an exact quota.
 */
export class HitLimiter {
    private hits = new Map<string, number[]>();

    constructor(private windowMs = 60_000, private maxKeys = 5000) {}

    allow(bucket: string, client: string, limit: number, now = Date.now()): boolean {
        const key = `${bucket}:${client}`;
        const hits = (this.hits.get(key) || []).filter(t => now - t < this.windowMs);
        if (hits.length >= limit) { this.hits.set(key, hits); return false; }
        hits.push(now);
        this.hits.set(key, hits);
        if (this.hits.size > this.maxKeys) {
            for (const [k, v] of this.hits) if (!v.length || now - v[v.length - 1] >= this.windowMs) this.hits.delete(k);
        }
        return true;
    }

    clear(): void { this.hits.clear(); }
}
