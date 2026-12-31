/**
 * FORGE API Proxy – Zentraler Rate Limiter
 *
 * Sliding-Window-Implementierung. Wartet automatisch wenn das Kontingent
 * erschöpft ist, statt Requests abzulehnen.
 *
 * Da dieser Prozess alle API-Anfragen aller Bots serialisiert,
 * funktioniert das Sliding Window korrekt auch bei gleichzeitigen Requests
 * (Node.js ist single-threaded – Awaits serialisieren automatisch).
 */

import { recordCall } from './api-stats.js';

export class RateLimiter {
    /**
     * @param {string} name         API-Name (für Logs)
     * @param {number} maxRequests  Maximale Requests pro Zeitfenster
     * @param {number} windowMs     Zeitfenster in ms (default: 60000 = 1 Minute)
     * @param {{ maxRequests: number, windowMs: number }|null} [sustained]
     *   Optional second, longer window that must hold at the same time. A short window alone
     *   allows its full rate forever; some upstreams also reject on the sustained rate
     *   (Helius, CORE#002643, KB Core/helius-credit-budget.md).
     */
    constructor(name, maxRequests, windowMs = 60_000, sustained = null) {
        this.name        = name;
        this.maxRequests = maxRequests;
        this.windowMs    = windowMs;
        this.sustained   = sustained;
        this.limits      = sustained ? [{ maxRequests, windowMs }, sustained] : [{ maxRequests, windowMs }];
        this.keepMs      = Math.max(...this.limits.map(l => l.windowMs));
        this.timestamps  = [];   // ascending
    }

    /**
     * Wartet bis ein Slot frei ist, registriert dann den Request.
     * Muss VOR jedem proxied API-Call aufgerufen werden.
     *
     * @returns {number} Tatsächlich gewartet in ms (0 = kein Throttling)
     */
    async wait() {
        const waitedMs = await this._wait(0);
        recordCall(this.name, waitedMs);   // CORE#001287: Auslastung je Limiter dauerhaft zählen
        return waitedMs;
    }

    async _wait(accumulatedMs) {
        const now = Date.now();
        this.timestamps = this.timestamps.filter(t => now - t < this.keepMs);

        // Every window must have a free slot; wait for the one that takes longest.
        let waitMs = 0;
        for (const { maxRequests, windowMs } of this.limits) {
            const n = this.timestamps.length;
            if (n < maxRequests) continue;
            // Slot is free once the maxRequests-th youngest request has left this window.
            const blocking = this.timestamps[n - maxRequests];
            if (now - blocking < windowMs) waitMs = Math.max(waitMs, windowMs - (now - blocking) + 10);
        }
        if (waitMs > 0) {
            await new Promise(r => setTimeout(r, waitMs));
            return this._wait(accumulatedMs + waitMs); // nach Warten erneut prüfen
        }

        this.timestamps.push(now);
        return accumulatedMs;
    }

    /**
     * Füllt den Timestamp-Buffer künstlich, sodass nachfolgende Requests
     * für ca. durationMs gebremst werden (z.B. nach einem 429 vom Upstream).
     * @param {number} durationMs  Wie lange blockieren (in ms)
     */
    penalize(durationMs) {
        const until = Date.now() + durationMs;
        // Keep the history of the longer window: after a rejection it matters most.
        const history = this.sustained ? this.timestamps.filter(t => t <= until) : [];
        this.timestamps = [...history, ...Array(this.maxRequests).fill(until)];
    }

    /** Aktuellen Zustand für /health-Endpoint */
    getStats() {
        const now = Date.now();
        const count = (windowMs) => this.timestamps.filter(t => now - t < windowMs).length;
        const requestsInWindow = count(this.windowMs);
        const stats = {
            api:              this.name,
            requestsInWindow,
            maxInWindow:      this.maxRequests,
            windowSec:        this.windowMs / 1000,
            limited:          requestsInWindow >= this.maxRequests,
        };
        if (this.sustained) {
            stats.sustained = {
                requestsInWindow: count(this.sustained.windowMs),
                maxInWindow:      this.sustained.maxRequests,
                windowSec:        this.sustained.windowMs / 1000,
            };
            stats.limited ||= stats.sustained.requestsInWindow >= stats.sustained.maxInWindow;
        }
        return stats;
    }
}
