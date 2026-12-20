'use strict';

// Server only. Collect hints in Chrome, never return a media URL or a cookie to the car.
// This function is serialised by frame.evaluate. Keep it independent of the Node module.
function inspectFrame() {
    const items = [];
    const add = (kind, raw, rank, type) => {
        if (items.length >= 60 || typeof raw !== 'string' || !raw || raw.length > 8192) return;
        try {
            const u = new URL(raw, document.baseURI);
            if (/^https?:$/.test(u.protocol)) items.push({ kind, url: u.href, rank, type: type || '' });
        } catch (_) { /* malformed metadata */ }
    };
    const videos = Array.from(document.querySelectorAll('video')).slice(0, 24);
    let drm = false, live = false;
    for (const v of videos) {
        const r = v.getBoundingClientRect();
        if (r.width < 90 || r.height < 50 || getComputedStyle(v).visibility === 'hidden') continue;
        if (v.mediaKeys) { drm = true; continue; }
        if (v.duration === Infinity) { live = true; continue; }
        const weight = (!v.paused ? 140 : 90) + Math.min(25, r.width * r.height / 26000);
        add('current', v.currentSrc, weight);
        add('source', v.getAttribute('src'), weight - 1);
        for (const el of v.querySelectorAll('source[src]')) add('source', el.src, weight - 2, el.type);
    }
    // MSE players can have a blob: currentSrc. Only consider complete files and playlists.
    for (const r of performance.getEntriesByType('resource').slice(-160).reverse()) {
        if (/\.(m3u8|mpd|mp4|webm|m4v)(?:[?#]|$)/i.test(r.name)) add('resource', r.name, 65);
    }
    for (const e of document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"],meta[itemprop="contentUrl"],link[itemprop="contentUrl"]')) {
        add('metadata', e.content || e.href, 60);
    }
    let budget = 250;
    const visit = (value, depth) => {
        if (--budget < 0 || depth > 6 || !value || typeof value !== 'object') return;
        if ([].concat(value['@type']).includes('VideoObject')) add('schema', value.contentUrl, 61);
        for (const child of Object.values(value)) {
            if (budget < 0) break;
            if (child && typeof child === 'object') visit(child, depth + 1);
        }
    };
    for (const el of Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(0, 12)) {
        if (el.textContent.length > 256000) continue;
        try { visit(JSON.parse(el.textContent), 0); } catch (_) { /* invalid JSON-LD */ }
    }
    return { items, drm, live };
}

function candidate(item) {
    if (!item || typeof item.url !== 'string' || item.url.length > 8192) return null;
    let u;
    try { u = new URL(item.url); } catch (_) { return null; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port) return null;
    if (/^\[|^\d+\.\d+\.\d+\.\d+$|(^|\.)(localhost|local|internal|youtube\.com|googlevideo\.com|youtu\.be)\.?$/i.test(u.hostname)) return null;
    if (!u.hostname.includes('.') || /\.(m4s|ts|aac|mp3|m4a)$|\/(?:preroll|ad[s]?|trailer|preview|segment[s]?)(?:[./_-]|$)/i.test(u.pathname)) return null;
    u.hash = '';
    const kind = String(item.kind), type = String(item.type || '').toLowerCase();
    const hls = /\.m3u8$/i.test(u.pathname) || /mpegurl/.test(type);
    const dash = /\.mpd$/i.test(u.pathname) || /dash\+xml/.test(type);
    const file = /\.(mp4|m4v|mov|webm)$/i.test(u.pathname) || /^video\/(mp4|webm)/.test(type);
    if (!hls && !dash && !file && !['current', 'schema', 'source'].includes(kind)) return null;
    return { kind, url: u.href, format: hls ? 'hls' : dash ? 'dash' : 'file',
        rank: Math.min(170, Number(item.rank) || 0) + (hls && /master|index/i.test(u.pathname) ? 6 : 0) };
}

// Attach at page creation, before navigation. Both Puppeteer and Playwright expose these events.
function observe(page) {
    let recent = [], epoch = 0;
    const reset = (frame) => {
        if (frame === page.mainFrame()) { recent = []; epoch++; }
    };
    const onResponse = (r) => {
        try {
            if (![200, 206].includes(r.status())) return;
            const frame = r.request().frame();
            if (!frame || frame.isDetached && frame.isDetached()) return;
            const item = candidate({ kind: 'response', url: r.url(), type: r.headers()['content-type'], rank: 80 });
            if (!item) return;
            recent.push({ item, frame, url: frame.url(), at: Date.now() });
            recent = recent.slice(-48);
        } catch (_) { /* closed page or worker */ }
    };
    page.on('framenavigated', reset);
    page.on('response', onResponse);
    return {
        get epoch() { return epoch; },
        items: (frames) => recent.filter(r => frames.includes(r.frame) && r.frame.url() === r.url && Date.now()-r.at < 90000).map(r => r.item),
        close() { page.off('response', onResponse); page.off('framenavigated', reset); recent = []; epoch++; },
    };
}

const failed = (code) => ({ error: code, code, exhausted: true });
const stop = new Set(['drm', 'live', 'region', 'login', 'blocked', 'cancelled', 'disk_full', 'busy', 'timeout']);
const success = (r) => r && !r.error && (/^[a-zA-Z0-9]{9}__$/.test(r.id || '') || /^[\w-]{11}$/.test(r.yt || ''));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Call from the existing watch handler. The injected converter must validate DNS, redirects and
// nested playlist requests under the same egress policy as Chrome. Do not fetch raw hints here.
async function within(ms, run) {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(Object.assign(new Error('timeout'), { code: 'timeout' }));
        }, Math.max(1, ms));
    });
    try { return await Promise.race([run(controller.signal), expired]); }
    finally { clearTimeout(timer); }
}

function createWatch({ page, observer, original, allowed, prepare, status, delay = sleep, timeout = 80000 }) {
    if (![original, allowed, prepare, status].every(f => typeof f === 'function')) throw Error('missing server policy or converter');
    let active = null;
    async function resolve() {
        const epoch = observer.epoch, url = page.url(), seen = new Set(), end = Date.now() + timeout;
        const check = () => {
            if (epoch !== observer.epoch || url !== page.url()) return 'cancelled';
            if (Date.now() >= end) return 'timeout';
            const s = status();
            return s.drm ? 'drm' : s.live ? 'live' : s.region ? 'region' : s.login ? 'login' : null;
        };
        const attempt = async (fn, item) => {
            const blocked = check();
            if (blocked) return failed(blocked);
            let r;
            try {
                r = await within(end - Date.now(), signal => fn(item, {
                    deadline: end, signal, current: () => !signal.aborted && !check(),
                }));
            }
            catch (e) { r = failed(e.code || 'unavailable'); }
            const reason = check();
            if (reason) return failed(reason);
            if (success(r)) return r.yt ? { yt: r.yt } : { id: r.id, title: String(r.title || '').slice(0,300), dur_s: Number(r.dur_s) || null };
            if (r && stop.has(r.code)) return failed(r.code);
            return null;
        };
        // Keep the existing provider extractor and any already validated stream as the fast path.
        const first = await attempt(original, null);
        if (first) return first;
        for (const wait of [0, 850, 2100]) {
            if (wait) await delay(Math.max(0, Math.min(wait, end - Date.now())));
            const blocked = check();
            if (blocked) return failed(blocked);
            const frames = page.frames().slice(0,12);
            const scans = await Promise.all(frames.map(async frame => {
                try {
                    const data = await within(Math.min(2300, end - Date.now()), () => frame.evaluate(inspectFrame));
                    return data && Array.isArray(data.items) ? data : null;
                } catch (_) { return null; }
            }));
            const sources = [];
            for (const data of scans) {
                if (!data) continue;
                if (data.drm || data.live) return failed(data.drm ? 'drm' : 'live');
                for (const hint of data.items.slice(0,60)) {
                    const item = candidate(hint);
                    if (item) sources.push(item);
                }
            }
            sources.push(...observer.items(frames));
            for (const item of sources.sort((a,b) => b.rank - a.rank)) {
                if (seen.has(item.url)) continue;
                if (seen.size >= 12) return failed('no_video');
                seen.add(item.url);
                const reason = check();
                if (reason) return failed(reason);
                try {
                    if (!await within(end - Date.now(), signal => allowed(item.url, { deadline: end, signal }))) continue;
                } catch (e) {
                    if (stop.has(e.code)) return failed(e.code);
                    continue;
                }
                const result = await attempt(prepare, item);
                if (result) return result;
            }
        }
        return failed('no_video');
    }
    return function watch() {
        if (active) return Promise.resolve(failed('busy'));
        active = resolve().catch(() => failed('unavailable')).finally(() => { active = null; });
        return active;
    };
}
module.exports = { createWatch, observe, candidate, inspectFrame };
