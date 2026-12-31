/**
 * fetchWithRetry – Retry für 429 / 5xx / Timeout (CORE#001333, ausgelagert aus server.js).
 *
 * Zentraler Fetch-Wrapper für alle Upstream-Calls in Nexus.
 * Fängt transiente Fehler ab, bevor sie an die Bots weitergegeben werden.
 *
 * Verhalten:
 *   429          → Retry mit Backoff (Retry-After-Header oder 1s/2s/4s)
 *   5xx          → Retry mit Backoff (1s/2s/4s)
 *   Timeout/Netz → Retry mit Backoff
 *   Nach maxRetries: letzten Status/Fehler durchreichen (Bot entscheidet selbst)
 *
 * Endet die Kette mit 429, steht genau eine Zeile "[nexus:retry] Retry erschöpft 429 …" im
 * Journal. Der Text "Retry erschöpft" ist ein fester Marker: Die Skopos-Wochenauswertung
 * (Talos, Stufe 12, SYS#001332) sucht ihn per Textmuster. Nicht umformulieren.
 */

import { recordUpstream429 } from './api-stats.js';

export const UPSTREAM_TIMEOUT_MS = 15_000; // 15s Timeout pro Einzelversuch

const defaultSleep = (ms) => new Promise(r => setTimeout(r, ms));

// CORE#002643: what the upstream says about its rejection (body and headers). Without it the
// journal only shows that there was a 429, not which limit was hit. Reads a clone, so the
// response stays usable for the caller. Never logs the URL, it carries the API key.
async function logRateLimitDetail(res, label, warn) {
    try {
        const body    = (await res.clone().text()).slice(0, 200).replace(/\s+/g, ' ');
        const headers = [...res.headers]
            .filter(([k]) => !['set-cookie', 'date', 'content-type', 'content-length'].includes(k))
            .map(([k, v]) => `${k}=${v}`).join(' ');
        warn(`[nexus:ratelimit-detail] ${label} | body: ${body} | headers: ${headers}`);
    } catch { /* diagnostics must never break the retry chain */ }
}

/**
 * @param {string} url
 * @param {object} [options]            fetch-Optionen
 * @param {string} [label]              Text für Logzeilen ("POST /v1/…")
 * @param {number} [maxRetries=3]       Wiederholungen nach dem ersten Versuch
 * @param {string|null} [api]           Name für recordUpstream429 (null = nicht zählen)
 * @param {object} [deps]               { beforeRetry } für den Betrieb; { fetchImpl, sleep, warn, record } nur für Tests
 *   beforeRetry: awaited before every repeated attempt, so retries pass the rate limiter too (CORE#002636)
 */
export async function fetchWithRetry(url, options = {}, label = '', maxRetries = 3, api = null, deps = {}) {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const sleep     = deps.sleep     ?? defaultSleep;
    const warn      = deps.warn      ?? ((m) => console.warn(m));
    const record    = deps.record    ?? recordUpstream429;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // Outside the try: a failing limiter must not be mistaken for a transient fetch error.
        if (attempt > 0 && deps.beforeRetry) await deps.beforeRetry();
        try {
            const res = await fetchImpl(url, {
                ...options,
                signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            });

            if (res.status === 429) {
                if (api) record(api);   // CORE#001287: jeder 429-Versuch zählt
                if (api === 'helius') await logRateLimitDetail(res, label, warn);
                if (attempt === maxRetries) {
                    // CORE#001333: Ende der Kette sichtbar machen (nach maxRetries durchreichen).
                    warn(`[nexus:retry] Retry erschöpft 429 ${label} – ${maxRetries + 1} Versuche ohne Erfolg`);
                    return res;
                }
                const retryAfter = parseInt(res.headers.get('Retry-After') ?? '0', 10);
                const waitMs = retryAfter > 0 ? retryAfter * 1_000 : (2 ** attempt) * 1_000;
                warn(`[nexus:retry] 429 ${label} – warte ${waitMs}ms (Versuch ${attempt + 1}/${maxRetries})`);
                await sleep(waitMs);
                continue;
            }

            if (res.status >= 500 && attempt < maxRetries) {
                const waitMs = (2 ** attempt) * 1_000;
                warn(`[nexus:retry] ${res.status} ${label} – warte ${waitMs}ms (Versuch ${attempt + 1}/${maxRetries})`);
                await sleep(waitMs);
                continue;
            }

            return res;

        } catch (err) {
            const isTransient = err.name === 'TimeoutError' || err.name === 'AbortError'
                             || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT'
                             || err.code === 'ECONNREFUSED';
            if (isTransient && attempt < maxRetries) {
                const waitMs = (2 ** attempt) * 1_000;
                warn(`[nexus:retry] ${err.name ?? err.code} ${label} – warte ${waitMs}ms (Versuch ${attempt + 1}/${maxRetries})`);
                await sleep(waitMs);
                continue;
            }
            throw err;
        }
    }
}
