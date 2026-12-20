'use strict';

// Configure only the browser worker and its conversion jobs, never the car API or other services.
// The optional HTTP CONNECT forward proxy must be operated by the owner, without URL credentials.
function route(value = process.env.MGU_BROWSER_PROXY) {
    if (!value) return { chrome: [], extractor: [], input: [] };
    const u = new URL(value);
    if (u.protocol !== 'http:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') {
        throw Error('Expected an HTTP proxy without credentials, query or path');
    }
    return {
        chrome: ['--proxy-server=' + u.origin, '--disable-quic'],
        extractor: ['--proxy', u.origin],
        input: ['-http_proxy', u.origin],
    };
}

// Call from an operator-only diagnostic on a separate tab in the same browser context.
// Country only. No cookies, external IPs or query strings are forwarded to the car.
async function country(context) {
    const tab = await context.newPage();
    try {
        const r = await tab.goto('https://www.cloudflare.com/cdn-cgi/trace', { timeout: 10000, waitUntil: 'domcontentloaded' });
        if (!r || r.status() !== 200) throw Error('Could not verify browser exit');
        const m = /^loc=([A-Z]{2})\s*$/m.exec(await r.text());
        if (!m) throw Error('No country in response');
        return m[1];
    } finally { await tab.close(); }
}
module.exports = { route, country };
