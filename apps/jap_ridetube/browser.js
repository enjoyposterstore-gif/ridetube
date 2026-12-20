'use strict';
/**
 * The Browser page (0.7.10; service 0.6.0, cap browser): web pages in the car. The car has no web engine, so the page
 * is a Google Chrome on the owner's server (the phone bridge's server, its browser/bd.js), shown here as a picture: a
 * JPEG the service brings (cmd browse -> ev browser), decoded here (jpeg.js) and drawn as one picture, id 2: a pixmap
 * (0.7.11: a renderer's plain picture is 1024 px a side at most, and a wider one ended its connection - the app then
 * fell back to the HMI's own image), of which only the rows that changed go to the renderer again.
 * A tap on the picture is a click there, a finger dragged scrolls it, the knob and the touchpad's two fingers too.
 * 0.7.12: the tiles - the server sends a screen of the page above the picture and one below it (pixmaps 3 and 4, a
 * moment after the picture: taken by scrolling there and back, the page's fixed parts hidden), so a finger or the knob
 * moves the picture at once and the page shows where it goes (not black) until the scrolled picture comes; asked with
 * img: the tiles' version held (img: true before the server says it has them: tl).
 * Typing only while parked, on the page's own keyboard (0.7.19, keyboard.js): under the field last tapped, as the server
 * says it took the focus (edit), or under the last tap with the keys button; no room under it: the picture goes up.
 * The voice button any time.
 * 0.7.19 the proxy button: the page through a free Russian proxy. The server finds them, tries several and goes on to the
 * next by itself (its proxies.js); here the panel: how it goes, the next one, without one, new ones, the list to pick from.
 * Asked as op open with an address of "mgu:px:..." (the car's service passes only the ops and fields it knows).
 *
 * The start page: the search / address field (Startpage: Google's results; Google refuses servers), the voice
 * button, back to the open page, the ready sites and the favourites (the star on a page adds it; a favourite's X,
 * pressed twice, removes it; dataDir/browser.json).
 * A video on the page: the Watch button. A YouTube one plays as any; another the server finds (yt-dlp for the sites
 * it knows, else the stream the page's player fetched) and makes the car's format while the car pulls it (a web
 * video's id: 9 letters or digits and "__"), so it plays as uploads do. DRM (paid cinemas) and live streams: not.
 *
 *   const browser = require('./browser')({ model, log, send, redraw, flash, say, fit, clock, tri, C, W, H, X0, TOP,
 *       OFF, OFF2, focus, setImage, decode, file, moving, voice, play, visible });
 *   browser.onMsg(m)              every daemon event (hello, browser)
 *   browser.draw(cv)              PAGES.browser
 *   browser.touch(phase, sx, sy)  ctx.onTouch: true when it took the gesture (one on the picture)
 *   browser.scroll(dy)            ctx.onScroll (the knob, the touchpad): false at the page's end
 *   browser.back()                the controller pushed left at the edge: the keyboard or the panel closed, the page's
 *                                 back, else the start page
 *   browser.open(text)            an address or words to search (the field, the voice)
 *   browser.shown()               the page came on screen: the server asked what it shows, its long-poll on
 */
const fs = require('fs');

const PIC = 2, UP = 3, DN = 4, MAX_H = 1000;      // the page's picture id, its tiles'; its height at most (bd.js: h <= 1000)
const FAV_MAX = 18, POLL_WAIT = 20000, RETRY_MS = 4000, KNOB = 2;
const PX = 'mgu:px:', PX_ID = /^(https?|socks[45]):\/\/([\d.]{7,15}:\d{1,5})$/;
const LATE_MS = 4000;                             // a field that takes the focus this long after a tap: that tap's
const VID_RE = /^[\w-]{11}$/, SID_RE = /^[A-Za-z0-9]{9}__$/;
// the ready sites: [name, address, the colour of its letter]
const SITES = [
    ['VK Видео', 'https://vkvideo.ru/', '#0077ff'],
    ['Rutube', 'https://rutube.ru/', '#4b4ce0'],
    ['OK Видео', 'https://ok.ru/video', '#ee8208'],
    ['Дзен', 'https://dzen.ru/video', '#6b6b6b'],
    ['Смотрим', 'https://smotrim.ru/', '#d0021b'],
    ['Kinogo', 'https://kinogo.no/', '#f08c00'],
    ['Rezka', 'https://rezka.ag/', '#2e8b57'],
    ['Яндекс', 'https://ya.ru/', '#fc3f1d'],
];
const COLORS = ['#e53935', '#8e24aa', '#3949ab', '#039be5', '#00897b', '#7cb342', '#fb8c00', '#6d4c41'];

const host = (u) => { const m = /^https?:\/\/(?:www\.)?([^/:?#]+)/i.exec(String(u || '')); return m ? m[1].toLowerCase() : ''; };
const short = (u) => String(u || '').replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '');
const colorOf = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return COLORS[h % COLORS.length]; };
const str = (x, max) => (typeof x === 'string' ? x.slice(0, max) : '');
const num = (x) => (typeof x === 'number' && isFinite(x) ? x : 0);

module.exports = function browserPage(o) {
    const { model, C, W, H } = o;
    const LIT = { literal: true }, LITB = { literal: true, font: 'bold' };
    const st = {
        start: true,      // the start page shows (else the web page)
        view: null,       // what the server said last: {v, boot, url, title, loading, back, fwd, zoom, sy, sh, watch, drm, err, up}
        pic: null,        // the picture uploaded: {w, h, sv, boot, sy, url, data (its pixels, to find the rows a new one changes)}
        busy: 0,          // ops on their way (the long-poll aside)
        opening: false,   // an address asked: "Opening..." until its answer
        watching: false,  // Watch pressed: its answer awaited
        error: null,      // the last failure's words (until the next op goes well)
        polling: false, retryT: null,
        area: null,       // where the picture is drawn: {x, y, w, h} logical, {s, ox, oy} the screen's
        drag: null,       // a finger on the picture: {lx, ly, dx, dy, moved}
        want: null,       // where the page is scrolled to (picture px) while scrolls asked are not in the picture yet
        scrolls: 0,       // scrolls on their way
        acc: 0, accT: null,
        tl: false,        // the server sends tiles
        tv: 0,            // the tiles' version held (or being decoded)
        tiles: null,      // the tiles uploaded: {tv, sy, boot, url, top, bottom, up: {off, w, h} | null, dn} (off: picture px)
        tilesIn: null, tilesT: null,   // tiles come, decoded one at a time
        favDel: null,     // a favourite's X pressed once: {url, until}
        px: false,        // the server has proxies
        panel: false, panelAuto: false,   // the proxies' panel shows; it goes when the page is there
        tap: null,        // the last tap on the picture: {x, y (logical, as the page lies without the keyboard), at}
        kb: null,         // the keyboard: {mode: 'page' | 'addr', x, y (the field's foot, logical)}
        lift: 0,          // how far the picture is drawn up for it
        typed: '', enter: false, typing: 0,   // typed, not sent yet; Enter after it; the seq on its way
    };
    const kb = require('./keyboard')({ C, fit: o.fit, redraw: o.redraw, focus: o.focus });
    let seq = 0, favs = loadFavs(), scan = null;
    function cancelWatch() {
        if (scan) clearTimeout(scan.timer);
        scan = null; st.watching = false;
    }
    const pending = new Map();   // seq -> op

    function loadFavs() {
        try {
            const j = JSON.parse(fs.readFileSync(o.file, 'utf8'));
            return (Array.isArray(j.fav) ? j.fav : []).filter((f) => f && typeof f.url === 'string' && /^https?:\/\//i.test(f.url))
                .map((f) => ({ url: f.url.slice(0, 2000), title: str(f.title, 120) })).slice(0, FAV_MAX);
        } catch (e) { return []; }
    }
    function saveFavs() {
        try { fs.writeFileSync(o.file + '.tmp', JSON.stringify({ fav: favs }), { mode: 0o600 }); fs.renameSync(o.file + '.tmp', o.file); } catch (e) { o.log.warn('browser favourites: ' + e.message); }
    }
    const isFav = (u) => favs.some((f) => f.url === u);
    // the picture's size in screen px (the page is laid out for it); before a frame placed it, the usual one
    function size() {
        const a = st.area;
        if (!a) return { w: 1376, h: 440 };
        return { w: Math.max(320, Math.min(2000, Math.round(a.w * a.s))), h: Math.max(160, Math.min(1000, Math.round(a.h * a.s))) };
    }
    function ask(op, extra) {
        if (/^(open|back|forward|reload|click|home|stop)$/.test(op)) cancelWatch();
        if (!model.connected) { o.flash(o.OFF); return false; }
        const n = ++seq, sz = size(), v = st.view, p = st.pic;
        const m = Object.assign({ cmd: 'browse', seq: n, op, w: sz.w, h: sz.h, img: st.tl ? st.tv : true, sv: p && v && p.boot === v.boot ? p.sv : 0 }, extra || {});
        if (!o.send(m)) { o.flash(o.OFF); return false; }
        pending.set(n, op);
        if (op === 'state') st.polling = true; else st.busy++;
        if (op === 'watch') { scan.seq = n; st.watching = true; }
        o.redraw();
        return true;
    }
    // the long-poll: while the page shows a web page, the server answers when it changes (or after POLL_WAIT)
    function poll() {
        clearTimeout(st.retryT); st.retryT = null;
        const v = st.view;
        if (st.polling || st.start || !o.visible() || !model.connected || !model.can('browser') || !v || !v.url || !v.up) return;
        ask('state', { since: v.v, wait: POLL_WAIT });
    }
    function later(ms) { clearTimeout(st.retryT); st.retryT = setTimeout(poll, ms); }
    // an answer's view taken when it is not older than the one shown (a new bd.js run: its count starts again)
    function take(m) {
        const v = st.view;
        if (m.tl === true) st.tl = true;
        if (v && m.boot !== v.boot) { st.tv = 0; st.tiles = null; st.tilesIn = null; }   // (a new bd.js run: its tiles count again)
        if (!v || m.boot !== v.boot || num(m.v) >= v.v) {
            // another page: no scroll or tiles of the last one
            if (v && str(m.url, 4000) !== v.url) { st.want = null; st.tiles = null; st.tilesIn = null; }
            if (scan && (scan.url !== m.url || scan.boot !== m.boot || m.drm || (m.watch && m.watch.dur_s === -1))) cancelWatch();
            const w = m.watch && typeof m.watch === 'object' ? m.watch : null;
            st.view = {
                v: num(m.v), boot: str(m.boot, 16), url: str(m.url, 4000), title: str(m.title, 300), loading: m.loading === true,
                back: m.back === true, fwd: m.fwd === true, zoom: num(m.zoom) || 1.25, sy: num(m.sy), sh: num(m.sh),
                watch: w ? { dur_s: typeof w.dur_s === 'number' ? w.dur_s : null, yt: typeof w.yt === 'string' && VID_RE.test(w.yt) ? w.yt : null } : null,
                drm: m.drm === true, err: str(m.err, 200) || null, up: m.up !== false, edit: editOf(m.edit), proxy: proxyOf(m.proxy),
            };
            if (m.proxy !== undefined) st.px = true;
            if (st.panel && st.panelAuto && st.view.proxy && st.view.proxy.state === 'on') st.panel = st.panelAuto = false;
            fields(v);
        }
        const p = st.pic;
        if (typeof m.jpeg === 'string' && m.jpeg && (!p || p.boot !== m.boot || num(m.sv) > p.sv)) picture(m);
        if (m.tiles && typeof m.tiles === 'object' && typeof m.tiles.tv === 'number' && typeof m.tiles.sy === 'number') tilesCome(m.tiles, str(m.boot, 16));
    }
    function editOf(e) {
        if (!e || typeof e !== 'object') return null;
        return { t: str(e.t, 12), v: str(e.v, 300), len: num(e.len), n: num(e.n), x: num(e.x), y: num(e.y), w: num(e.w), h: num(e.h) };
    }
    function proxyOf(p) {
        if (!p || typeof p !== 'object') return null;
        return { state: ['try', 'on', 'none'].indexOf(p.state) >= 0 ? p.state : 'off', id: PX_ID.test(p.id) ? p.id : null, n: num(p.n), of: num(p.of), host: str(p.host, 100),
            searching: p.searching === true, checked: num(p.checked), total: num(p.total), up: num(p.up),
            list: (Array.isArray(p.list) ? p.list : []).filter((x) => x && PX_ID.test(x.id)).slice(0, 40).map((x) => ({ id: x.id, loc: /^[A-Z]{2}$/.test(x.loc) ? x.loc : '', ms: num(x.ms), site: typeof x.site === 'boolean' ? x.site : null })) };
    }
    const proxyOn = () => !!(st.view && st.view.proxy && st.view.proxy.state === 'on');
    const proxyTries = () => !!(st.view && st.view.proxy && st.view.proxy.state === 'try');
    function proxy(cmd) {
        kb.hide(); st.kb = null;
        if (ask('open', { url: PX + cmd })) st.error = null;
    }

    /* ---------- the keyboard ---------- */
    // a new view: a field tapped (or one that took the focus a moment after a tap) opens it, the page left or another
    // place tapped closes it. was: the view before
    function fields(was) {
        const v = st.view, e = v.edit, w = was && was.edit;
        if (st.kb && st.kb.mode === 'page' && was && was.url !== v.url) { hideKeys(); return; }
        const tapped = st.tap && Date.now() - st.tap.at < LATE_MS;
        if (!tapped || st.start || st.panel) return;
        // (the same tap's field, only moved by the page: what is typed stays)
        if (e && (!w || w.n !== e.n)) { if (!st.kb || st.kb.mode === 'page' && st.kb.n !== e.n) keysFor(e); } else if (!e && w && st.kb && st.kb.mode === 'page') hideKeys();
    }
    function hideKeys() { kb.hide(); st.kb = null; st.typed = ''; st.enter = false; o.redraw(); }
    function mayType() {
        if (!o.moving()) return true;
        o.flash('Набор текста — только на стоянке', 5000);
        return false;
    }
    // for the page: under the field e (its foot, else the tap when the field is tall or not known)
    function keysFor(e) {
        if (!mayType()) return;
        const a = st.area, p = st.pic;
        let x = st.tap ? st.tap.x : a ? a.x + a.w / 2 : 0, y = st.tap ? st.tap.y + 30 : a ? a.y : 0;
        if (e && a && p) {
            const foot = a.y + (e.y + e.h) * a.h / p.h;
            if (!st.tap || Math.abs(foot - st.tap.y) < 90) y = foot;
            if (!st.tap) x = a.x + (e.x + e.w / 2) * a.w / p.w;
        }
        const secret = !!e && e.t === 'password';
        st.typed = ''; st.enter = false;
        st.kb = { mode: 'page', x, y, n: e ? e.n : null };
        kb.show({ text: secret ? '*'.repeat(Math.min(60, e.len)) : e ? e.v : '', secret, type: e ? e.t : 'text', hint: e ? 'Текст для страницы' : 'Нажмите на поле на странице и печатайте',
            put: (s) => { st.typed += s; sendTyped(); }, go: () => { st.enter = true; st.tap = null; kb.hide(); st.kb = null; sendTyped(); }, closed: () => { st.kb = null; st.tap = null; } });
    }
    // the letters as they come, one request at a time (their order kept): what came meanwhile goes together
    function sendTyped() {
        if (st.typing || (!st.typed && !st.enter)) return;
        const text = st.typed.slice(0, 1000), rest = st.typed.slice(1000), enter = st.enter && !rest;
        if (!ask('type', { text, enter })) { st.typed = ''; st.enter = false; return; }
        st.typing = seq; st.typed = rest; if (enter) st.enter = false;
    }
    // for an address or a search: under the field, opened by Enter
    function keysAddr(x, y) {
        if (!mayType()) return;
        st.panel = false;
        st.kb = { mode: 'addr', x, y };
        kb.show({ text: '', hint: 'Поиск или адрес сайта', enter: 'Открыть', put: () => {}, closed: () => { st.kb = null; },
            go: () => { const t = kb.text.trim(); if (!t) return; kb.hide(); st.kb = null; page.open(t); } });
    }
    // the keyboard drawn inside area a, under its field; returns how far the page must go up to keep the field in sight
    function drawKeys(cv, a) {
        st.lift = 0;
        if (!kb.on || !st.kb) return;
        if (o.moving()) { setTimeout(() => { if (kb.on) { hideKeys(); mayType(); } }, 0); return; }
        const z = kb.size(a), top = Math.max(a.y, Math.min(st.kb.y + 8, a.y + a.h - z.h)), x = Math.max(a.x, Math.min(a.x + a.w - z.w, st.kb.x - z.w / 2));
        if (st.kb.mode === 'page') st.lift = Math.max(0, Math.min(a.h - 40, st.kb.y + 8 - top));
        st.kb.at = { x, y: top, w: z.w };
    }
    const pixels = (im) => { const d = im.data; return (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer, d.byteOffset, d.byteLength)).slice(0, im.width * Math.min(im.height, MAX_H) * 4); };
    function tilesCome(t, boot) {
        const one = (x) => (x && typeof x === 'object' && typeof x.off === 'number' && isFinite(x.off) && typeof x.jpeg === 'string' && x.jpeg ? { off: x.off, jpeg: x.jpeg } : null);
        st.tv = t.tv;
        st.tilesIn = { tv: t.tv, sy: t.sy, boot, url: st.view ? st.view.url : '', top: t.top === true, bottom: t.bottom === true, up: one(t.up), dn: one(t.dn) };
        tilesDecode();
    }
    // the tiles decoded one at a time, never while a finger is on the picture (a decode holds the app a moment); both
    // done: uploaded, then drawn with the picture of their place
    function tilesDecode() {
        clearTimeout(st.tilesT); st.tilesT = null;
        const t = st.tilesIn;
        if (!t) return;
        if (st.drag) { st.tilesT = setTimeout(tilesDecode, 150); return; }
        const k = t.up && !t.up.px ? 'up' : t.dn && !t.dn.px ? 'dn' : null;
        if (k) {
            try {
                const im = o.decode(Buffer.from(t[k].jpeg, 'base64'), { maxMemoryUsageInMB: 64, maxResolutionInMP: 4 });
                Object.assign(t[k], { px: pixels(im), w: im.width, h: Math.min(im.height, MAX_H), jpeg: null });
            } catch (e) { o.log.warn('browser tile: ' + e.message); t[k] = null; }
            st.tilesT = setTimeout(tilesDecode, 0);
            return;
        }
        st.tilesIn = null;
        const out = (x, id) => { if (!x) return null; o.setImage(id, x.w, x.h, x.px, { pixmap: true }); return { off: x.off, w: x.w, h: x.h }; };
        st.tiles = { tv: t.tv, sy: t.sy, boot: t.boot, url: t.url, top: t.top, bottom: t.bottom, up: out(t.up, UP), dn: out(t.dn, DN) };
        o.redraw();
    }
    // the tiles of the picture shown (its place, its size), else null
    function tilesOf(p) {
        const T = st.tiles, fit = (x) => !x || x.w === p.w && x.h === p.h;
        return T && p && T.boot === p.boot && T.sy === p.sy && T.url === p.url && fit(T.up) && fit(T.dn) ? T : null;
    }
    // how far the picture is drawn moved (logical px, down +): the scrolls asked not in it yet, a finger dragging it;
    // as far as the tiles reach (none: a screen; the page's end, when the tiles say so: not past it)
    function shiftOf(drag) {
        const p = st.pic, a = st.area;
        if (!p || !a) return 0;
        const ky = a.h / p.h, T = tilesOf(p);
        const up = T ? (T.up ? -T.up.off * ky : T.top ? 0 : a.h) : a.h, dn = T ? (T.dn ? T.dn.off * ky : T.bottom ? 0 : a.h) : a.h;
        return Math.max(-dn, Math.min(up, (st.want !== null ? -(st.want - p.sy) * ky : 0) + (drag || 0)));
    }
    function askScroll(extra) {
        if (ask('scroll', extra)) st.scrolls++;
        else if (!st.scrolls && !st.acc) st.want = null;
    }
    // the JPEG decoded and uploaded as one pixmap: when it has the size of the last one, only the rows between the first
    // and the last that differ (a page's spinner, a video playing in it: a band; a scroll: all of it)
    function picture(m) {
        const t0 = Date.now();
        let im;
        try { im = o.decode(Buffer.from(m.jpeg, 'base64'), { maxMemoryUsageInMB: 64, maxResolutionInMP: 4 }); } catch (e) { o.log.warn('browser picture: ' + e.message); return; }
        const w = im.width, h = Math.min(im.height, MAX_H), px = pixels(im);
        const p = st.pic, old = p && p.w === w && p.h === h ? p.data : null;
        let band = null;
        if (old) {
            const row = w * 4, same = (y) => px.slice(y * row, y * row + row).equals(old.slice(y * row, y * row + row));
            let a = 0, b = h;
            while (a < h && same(a)) a++;
            while (b > a && same(b - 1)) b--;
            band = { y: a, rows: b - a };
        }
        if (!band || band.rows > 0) o.setImage(PIC, w, h, px, { pixmap: true, band });
        st.pic = { w, h, sv: num(m.sv), boot: str(m.boot, 16), sy: num(m.sy), url: str(m.url, 4000), data: px };
        if (Date.now() - t0 > 500) o.log.info('browser: picture ' + w + 'x' + h + ' decoded in ' + (Date.now() - t0) + ' ms');
    }
    function why(m) {
        if (m.error === 'no_bridge') return 'Браузер работает через ваш сервер, а служба его не видит';
        if (m.net) return 'Нет связи с сервером';
        if (m.status === 403) return 'Сервер не узнал машину';
        if (m.status === 503) return 'Браузер на сервере не запустился';
        if (m.status >= 500) return 'Ошибка на сервере';
        return 'Не получилось: ' + String(m.error).slice(0, 100);
    }
    function watchWhy(m) {
        if (m.code === 'drm') return 'Видео защищено (DRM): в машине его не показать';
        if (m.code === 'live') return 'Прямые трансляции пока не показываются';
        if (m.code === 'region') return 'Сайт ограничил доступ к видео для региона сервера';
        if (m.code === 'direct') return 'Видео на странице есть, но без прокси сайт его не отдаёт: попробуйте следующий прокси';
        if (m.code === 'login') return 'Войдите на сайт для просмотра видео';
        if (m.code === 'no_video') return 'Видео не найдено: включите его на странице и нажмите ещё раз';
        return why(m);
    }
    // A direct YouTube link can play while the remote page is still building its player.
    function youtube(v) {
        if (v.watch && v.watch.yt) return v.watch.yt;
        const match = /^https?:\/\/(?:(?:www|m|music)\.)?(?:youtu\.be\/|youtube\.com\/(?:embed\/|shorts\/|watch\?(?:[^#]*&)?v=))([\w-]{11})(?:[?&#/]|$)/i.exec(v.url);
        return match && match[1];
    }
    function attempt() {
        const v = st.view;
        if (!scan || !o.visible() || st.start || !v || v.url !== scan.url || v.boot !== scan.boot || v.drm ||
            (v.watch && v.watch.dur_s === -1)) { cancelWatch(); return; }
        const yt = youtube(v);
        if (yt) {
            cancelWatch();
            o.play(yt, { id: yt, title: v.title.replace(/\s*-\s*YouTube\s*$/i, '') });
        } else if (!ask('watch')) cancelWatch();
    }
    function watch() {
        const v = st.view;
        if (!v || !v.url || st.opening || st.watching) return;
        scan = { url: v.url, boot: v.boot, late: !v.watch || v.loading, started: Date.now(), retries: 0 };
        attempt();
    }
    function watchResult(m) {
        if (!scan || scan.seq !== m.seq) return;
        if (st.start || !o.visible()) { cancelWatch(); return; }
        // A lazy iframe or script can start loading the media after the first scan.
        if (m.error && m.code === 'no_video' && scan.late && !m.exhausted && scan.retries < 2 && Date.now() - scan.started < 10000) {
            scan.timer = setTimeout(attempt, [1100, 2500][scan.retries++]);
            return;
        }
        cancelWatch();
        if (m.error) o.flash(watchWhy(m), 7000); else watched(m);
    }
    function watched(m) {
        const v = st.view || {};
        if (typeof m.yt === 'string' && VID_RE.test(m.yt)) { o.play(m.yt, { id: m.yt, title: '' }); return; }
        if (typeof m.id === 'string' && SID_RE.test(m.id)) {
            o.play(m.id, { id: m.id, title: str(m.title, 300) || v.title || host(v.url), channel: host(v.url), duration_s: m.dur_s > 0 ? Math.round(m.dur_s) : 0 });
            return;
        }
        o.flash('Видео не найдено', 6000);
    }
    function toggleFav() {
        const v = st.view;
        if (!v || !v.url) return;
        if (isFav(v.url)) { favs = favs.filter((f) => f.url !== v.url); o.flash('Убрано из избранного'); } else {
            if (favs.length >= FAV_MAX) { o.flash('В избранном уже ' + FAV_MAX + ' сайтов: уберите один на начальной странице', 6000); return; }
            favs = favs.concat({ url: v.url, title: v.title.slice(0, 120) });
            o.flash('Добавлено в избранное');
        }
        saveFavs();
        o.redraw();
    }
    function delFav(url) {
        const now = Date.now();
        if (st.favDel && st.favDel.url === url && now < st.favDel.until) {
            favs = favs.filter((f) => f.url !== url);
            st.favDel = null;
            saveFavs();
            o.flash('Убрано из избранного');
        } else {
            st.favDel = { url, until: now + 4000 };
            o.flash('Нажмите крестик ещё раз, чтобы убрать сайт', 4000);
            setTimeout(o.redraw, 4100);
        }
        o.redraw();
    }

    /* ---------- glyphs ---------- */
    const G = {
        back: (cv, x, y, c) => { cv.line(x + 10, y, x - 12, y, 5, c); cv.polyline([[x - 1, y - 12], [x - 13, y], [x - 1, y + 12]], 5, c); },
        fwd: (cv, x, y, c) => { cv.line(x - 10, y, x + 12, y, 5, c); cv.polyline([[x + 1, y - 12], [x + 13, y], [x + 1, y + 12]], 5, c); },
        reload: (cv, x, y, c) => { cv.arc(x, y, 10, 14.5, 40, 330, c); cv.quad([[x + 4, y - 18], [x + 16, y - 12], [x + 5, y - 4], [x + 4, y - 18]], c); },
        stop: (cv, x, y, c) => { cv.line(x - 11, y - 11, x + 11, y + 11, 5, c); cv.line(x - 11, y + 11, x + 11, y - 11, 5, c); },
        home: (cv, x, y, c, bg) => {
            cv.quad([[x, y - 17], [x + 18, y - 1], [x - 18, y - 1], [x, y - 17]], c);
            cv.fillRect(x - 12, y - 3, 24, 18, c); cv.fillRect(x - 4, y + 5, 8, 10, bg);
        },
        keys: (cv, x, y, c) => {
            cv.strokeRoundRect(x - 19, y - 13, 38, 26, 5, 3, c);
            [-10, -3, 4, 11].forEach((k) => cv.fillRect(x + k - 2, y - 7, 4, 4, c));
            cv.fillRect(x - 10, y + 3, 20, 4, c);
        },
        zoom: (up) => (cv, x, y, c) => {
            cv.text('A', x - 6, y + 11, up ? 30 : 24, c, { literal: true, font: 'bold', align: 'center' });
            cv.line(x + 8, y - 8, x + 18, y - 8, 3.5, c);
            if (up) cv.line(x + 13, y - 13, x + 13, y - 3, 3.5, c);
        },
        star: (on) => (cv, x, y, c) => {
            const p = [];
            for (let k = 0; k < 10; k++) { const a = (-90 + k * 36) * Math.PI / 180, r = k % 2 ? 8 : 19; p.push([x + r * Math.cos(a), y + 1 + r * Math.sin(a)]); }
            if (on) for (let k = 0; k < 10; k += 2) cv.quad([[x, y + 1], p[(k + 9) % 10], p[k], p[k + 1]], c);
            cv.polyline(p.concat([p[0]]), 3, c);
        },
        glass: (cv, x, y, c) => { cv.arc(x - 4, y - 4, 9, 12.5, 0, 360, c); cv.line(x + 4.5, y + 4.5, x + 14, y + 14, 4.5, c); },
        mic: (cv, x, y, c) => {
            cv.roundRect(x - 10, y - 26, 20, 36, 10, c);
            cv.arc(x, y + 2, 16, 20, 0, 180, c);
            cv.line(x, y + 20, x, y + 27, 3.5, c);
            cv.line(x - 10, y + 27, x + 10, y + 27, 3.5, c);
        },
    };

    /* ---------- drawing ---------- */
    function drawStart(cv) {
        const X0 = o.X0, TOP = o.TOP, right = W - 40, bottom = H + (cv.own ? cv.extra : 0), F = o.focus();
        let y = TOP + 6;
        const fh = 72, micW = 84, fw = right - X0 - micW - 16;
        let f = F === 'br:field';
        cv.roundRect(X0, y, fw, fh, fh / 2, f ? '#ffffff' : C.ph);
        G.glass(cv, X0 + 40, y + fh / 2, f ? '#0f0f0f' : C.text);
        cv.text(o.fit(cv, 'Поиск Google или адрес сайта', 28, fw - 120, LIT), X0 + 78, y + 46, 28, f ? '#333333' : C.dim, LIT);
        const fy = y + fh;
        cv.target(X0, y, fw, fh, () => keysAddr(X0 + fw / 2, fy), 'br:field', fh / 2);
        f = F === 'br:mic';
        const mx = right - micW / 2;
        cv.circle(mx, y + fh / 2, fh / 2, f ? '#ffffff' : C.ph);
        G.mic(cv, mx, y + fh / 2, f ? '#0f0f0f' : C.text);
        cv.target(right - micW + (micW - fh) / 2, y, fh, fh, () => o.voice(), 'br:mic', fh / 2);
        y += fh + 20;
        if (kb.on && st.kb) {   // (the sites wait under it: not in the knob's way)
            drawKeys(cv, { x: X0, y: fy, w: right - X0, h: bottom - 4 - fy });
            if (kb.on && st.kb.at) { kb.draw(cv, st.kb.at.x, st.kb.at.y, st.kb.at.w); return; }
        }
        if (st.error) { cv.text(o.fit(cv, st.error, 22, right - X0, LIT), X0 + 8, y + 6, 22, '#ffb3b3', LIT); y += 32; }
        // back to the open page, the ready sites, the favourites
        const tiles = [];
        const v = st.view;
        if (v && v.url) tiles.push({ kind: 'open', name: 'Вернуться', sub: v.title || short(v.url), url: v.url, color: C.red });
        SITES.forEach((s) => tiles.push({ kind: 'site', name: s[0], sub: short(s[1]), url: s[1], color: s[2] }));
        favs.forEach((fv) => tiles.push({ kind: 'fav', name: fv.title || host(fv.url), sub: short(fv.url), url: fv.url, color: colorOf(host(fv.url)) }));
        const per = 6, gap = 14, tw = Math.floor((right - X0 - gap * (per - 1)) / per);
        const rows = Math.ceil(tiles.length / per), avail = bottom - 14 - y;
        const th = Math.max(56, Math.min(100, Math.floor((avail - gap * (rows - 1)) / rows)));
        tiles.forEach((tl, i) => {
            const x = X0 + (i % per) * (tw + gap), ty = y + Math.floor(i / per) * (th + gap);
            if (ty + th > bottom - 4) return;
            const key = 'br:' + tl.kind + ':' + i, on = F === key, del = tl.kind === 'fav';
            cv.roundRect(x, ty, tw, th, 16, on ? '#ffffff' : C.card);
            const cr = Math.max(14, Math.min(22, th / 2 - 12)), cx = x + 14 + cr, cy = ty + th / 2;
            cv.circle(cx, cy, cr, tl.color);
            if (tl.kind === 'open') G.back(cv, cx + 1, cy, '#ffffff');
            else cv.text(tl.name.charAt(0).toUpperCase(), cx, cy + Math.round(cr * 0.4), Math.round(cr * 1.15), '#ffffff', { literal: true, font: 'bold', align: 'center' });
            const tx = cx + cr + 12, room = x + tw - tx - (del ? 42 : 10);
            cv.text(o.fit(cv, tl.name, 22, room, LITB), tx, cy - (th >= 70 ? 4 : 1), 22, on ? '#0f0f0f' : C.text, LITB);
            if (th >= 64) cv.text(o.fit(cv, tl.sub, 17, room, LIT), tx, cy + 21, 17, on ? '#444444' : C.dim, LIT);
            cv.target(x, ty, tw - (del ? 44 : 0), th, () => {
                if (tl.kind === 'open') { st.start = false; poll(); o.redraw(); } else page.open(tl.url);
            }, key, 16);
            if (del) {
                const dk = 'br:del:' + i, armed = st.favDel && st.favDel.url === tl.url && Date.now() < st.favDel.until, df = F === dk;
                const dx = x + tw - 40, dy = ty + th / 2 - 18;
                cv.roundRect(dx, dy, 32, 36, 10, df ? '#ffffff' : armed ? '#d32f2f' : (on ? '#dddddd' : '#333333'));
                const ink = df ? '#0f0f0f' : armed ? '#ffffff' : (on ? '#333333' : C.dim);
                cv.line(dx + 9, dy + 11, dx + 23, dy + 25, 3.5, ink); cv.line(dx + 9, dy + 25, dx + 23, dy + 11, 3.5, ink);
                cv.target(dx - 4, ty, 44, th, () => delFav(tl.url), dk, 10);
            }
        });
    }
    function drawPage(cv) {
        const X0 = o.X0, TOP = o.TOP, right = W - 16, bottom = H + (cv.own ? cv.extra : 0), F = o.focus();
        const v = st.view || { url: '', title: '', back: false, fwd: false, loading: false, zoom: 1.25, watch: null, drm: false };
        const y = TOP + 2, bh = 64, gap = 10;
        let x = X0;
        const button = (key, glyph, on, run, at) => {
            const f = on && F === key;
            cv.roundRect(at, y, bh, bh, 18, f ? '#ffffff' : C.card);
            glyph(cv, at + bh / 2, y + bh / 2, f ? '#0f0f0f' : on ? C.text : '#5a5a5a', f ? '#ffffff' : C.card);
            if (on) cv.target(at, y, bh, bh, run, key, 18);
        };
        button('br:back', G.back, v.back, () => ask('back'), x); x += bh + gap;
        button('br:fwd', G.fwd, v.fwd, () => ask('forward'), x); x += bh + gap;
        button('br:reload', v.loading ? G.stop : G.reload, !!v.url, () => ask(v.loading ? 'stop' : 'reload'), x); x += bh + gap;
        button('br:home', G.home, true, () => { cancelWatch(); st.start = true; st.panel = st.panelAuto = false; if (kb.on) hideKeys(); o.redraw(); }, x); x += bh + gap;
        let rx = right - bh;
        button('br:fav', G.star(isFav(v.url)), !!v.url, toggleFav, rx); rx -= bh + gap;
        button('br:type', G.keys, !!v.url, () => { if (st.kb) hideKeys(); else { st.panel = false; keysFor(v.edit); } }, rx); rx -= bh + gap;
        button('br:zin', G.zoom(true), !!v.url && v.zoom < 2, () => ask('zoom', { d: 1 }), rx); rx -= bh + gap;
        button('br:zout', G.zoom(false), !!v.url && v.zoom > 1, () => ask('zoom', { d: -1 }), rx); rx -= gap;
        // the page through a proxy: pressed, it is tried at once and the panel says how it goes; on already: the panel
        const px = v.proxy, trying = proxyTries();
        if (st.px && v.url) {
            const label = 'Прокси', on = proxyOn(), ww = cv.textWidth(label, 22, LITB) + 62, f = F === 'br:proxy';
            rx -= ww;
            cv.roundRect(rx, y, ww, bh, 18, f ? '#ffffff' : on || trying ? '#1d4d33' : C.card);
            cv.circle(rx + 25, y + bh / 2, 7, on ? '#3ddc84' : trying ? C.amber : '#777777');
            cv.text(label, rx + 43, y + 40, 22, f ? '#0f0f0f' : C.text, LITB);
            cv.target(rx, y, ww, bh, () => {
                if (st.panel) { st.panel = st.panelAuto = false; o.redraw(); return; }
                const off = !px || px.state === 'off' || px.state === 'none';
                st.panel = true; st.panelAuto = off || trying;
                proxy(off ? 'on' : 'list');
            }, 'br:proxy', 18);
            rx -= gap;
        }
        // A lazy player may not announce a video until a manual scan.
        const w = v.watch;
        if ((v.url && !st.opening && !trying) || st.watching) {
            const live = !!w && w.dur_s === -1, can = !st.watching && !v.drm && !live;
            const label = st.watching ? (scan && scan.retries ? 'Ищу видео…' : 'Готовлю видео…') : v.drm ? 'Защищено DRM' : live ? 'Прямой эфир' : 'Смотреть' + (w && w.dur_s > 0 ? ' ' + o.clock(w.dur_s * 1000) : '');
            const ww = cv.textWidth(label, 24, LITB) + 78, f = can && F === 'br:watch';
            rx -= ww;
            cv.roundRect(rx, y, ww, bh, bh / 2, can ? '#ff1766' : '#3a3a3a');
            if (f) cv.strokeRoundRect(rx, y, ww, bh, bh / 2, 3, '#ffffff');
            o.tri(cv, rx + 34, y + bh / 2, 26, '#ffffff');
            cv.text(label, rx + 56, y + 41, 24, '#ffffff', LITB);
            if (can) cv.target(rx, y, ww, bh, watch, 'br:watch', bh / 2);
            rx -= gap;
        }
        // the address: the page's title and its address; pressed, a new address or search
        const aw = rx - x;
        if (aw > 140) {
            const f = F === 'br:addr', ink = f ? '#0f0f0f' : C.text;
            cv.roundRect(x, y, aw, bh, bh / 2, f ? '#ffffff' : C.ph);
            const t1 = st.opening ? 'Открываю…' : v.title || short(v.url) || 'Загрузка…';
            const t2 = (trying ? 'Ищу прокси · ' : v.loading ? 'Загрузка · ' : '') + (proxyOn() ? 'через прокси · ' : '') + short(v.url);
            cv.text(o.fit(cv, t1, 22, aw - 52, LITB), x + 26, y + 28, 22, ink, LITB);
            cv.text(o.fit(cv, t2, 17, aw - 52, LIT), x + 26, y + 52, 17, v.loading ? (f ? '#8a5a00' : C.amber) : (f ? '#444444' : C.dim), LIT);
            const ax = x + aw / 2;
            cv.target(x, y, aw, bh, () => { if (st.kb && st.kb.mode === 'addr') hideKeys(); else keysAddr(ax, y + bh); }, 'br:addr', bh / 2);
        }
        // the picture
        const py = y + bh + 10, ph = bottom - 8 - py, pw = right - X0, pl = cv.place;
        st.area = { x: X0, y: py, w: pw, h: ph, s: pl.scale, ox: pl.ox, oy: pl.oy };
        drawKeys(cv, st.area);
        cv.roundRect(X0, py, pw, ph, 10, '#ffffff12');
        const p = st.pic;
        if (p && !st.opening) {
            // the picture where the scroll goes, the tiles above / below it (the page there) where it left the area; drawn
            // when they come too, clipped away, so they are on the renderer before a finger needs them
            const d = st.drag, shift = shiftOf(d && d.moved ? d.dy : 0) - st.lift, ky = ph / p.h, T = tilesOf(p);
            cv.clip(X0, py, pw, ph);
            if (T && T.up) cv.picture(UP, X0, py + shift + T.up.off * ky, pw, p.h * ky, 0);
            if (T && T.dn) cv.picture(DN, X0, py + shift + T.dn.off * ky, pw, p.h * ky, 0);
            cv.picture(PIC, X0, py + shift, pw, p.h * ky, 0);
            cv.noclip();
        } else {
            const msg = st.busy || st.opening || v.loading ? 'Загрузка…' : v.err === 'blocked' ? 'Этот адрес закрыт' : v.err ? 'Страница не открылась: ' + v.err : 'Нет картинки';
            cv.text(o.fit(cv, msg, 30, pw - 80, LIT), X0 + pw / 2, py + ph / 2 + 10, 30, C.dim, { literal: true, align: 'center' });
        }
        if (st.panel) { drawPanel(cv, st.area); return; }
        if (kb.on && st.kb && st.kb.at) { kb.draw(cv, st.kb.at.x, st.kb.at.y, st.kb.at.w); return; }   // (no place for the knob to scroll: it goes key to key)
        if (trying) band(cv, proxySays(px), X0, py + ph, pw, C.amber);
        else if (p && v.err && !v.loading) band(cv, v.err === 'blocked' ? 'Этот адрес закрыт' : 'Страница не открылась: ' + v.err, X0, py + ph, pw);
        else if (st.error) band(cv, st.error, X0, py + ph, pw);
        // the knob and the touchpad scroll it (the bar: how far down the page is, when the server knows)
        const bar = { x: right - 8, y: py + 8, w: 5, h: ph - 16 };
        if (v.sh > p_h(p)) {
            const k = bar.h / v.sh, top = bar.y + v.sy * k, len = Math.max(24, p_h(p) * k);
            cv.roundRect(bar.x, Math.min(top, bar.y + bar.h - len), bar.w, len, 2.5, '#ffffff55');
        }
        cv.scroll = { y: py, bar };
    }
    const p_h = (p) => (p ? p.h : 440);
    const addrOf = (id) => PX_ID.exec(id)[2], kindOf = (id) => PX_ID.exec(id)[1].toUpperCase();
    const proxies = (n) => n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? 'прокси работает' : 'прокси работают');
    function proxySays(p) {
        if (!p || p.state === 'off') return 'Страница открыта без прокси';
        if (p.state === 'on') return 'Страница открыта через ' + (p.id ? addrOf(p.id) : 'прокси');
        if (p.state === 'none') return 'Ни один из проверенных прокси (' + p.n + ') не открыл ' + (p.host || 'сайт');
        if (p.id) return 'Открываю ' + p.host + ' через ' + addrOf(p.id) + '…';
        return p.of || !p.searching ? 'Ищу прокси, который откроет ' + p.host + ': проверено ' + p.n + ' из ' + Math.max(p.n, p.of) : 'Ищу свежие прокси…';
    }
    // the proxies: how it goes, what to do, those that work (a tap: through that one)
    function drawPanel(cv, a) {
        const p = (st.view && st.view.proxy) || { state: 'off', list: [], up: 0 }, F = o.focus(), x = a.x + 24, w = a.w - 48;
        cv.roundRect(a.x, a.y, a.w, a.h, 14, '#161616f6');
        let y = a.y + 40;
        cv.text(o.fit(cv, proxySays(p), 27, w - 80, LITB), x, y, 27, p.state === 'on' ? '#3ddc84' : p.state === 'none' ? '#ffb3b3' : C.text, LITB);
        y += 32;
        const how = p.searching ? 'Ищу новые прокси (Украина, Россия, соседи): проверено ' + p.checked + ' из ' + p.total + ', ' + proxies(p.up) : proxies(p.up) + ', список обновляется сам';
        cv.text(o.fit(cv, how, 20, w - 80, LIT), x, y, 20, p.searching ? C.amber : C.dim, LIT);
        y += 26;
        cv.text(o.fit(cv, 'Прокси чужие и бесплатные: не вводите через них пароли. Видео по кнопке «Смотреть» идёт без прокси.', 18, w - 80, LIT), x, y, 18, C.dim, LIT);
        const close = F === 'br:px:close', cx = a.x + a.w - 44, cy = a.y + 42;
        cv.circle(cx, cy, 28, close ? '#ffffff' : '#333333');
        G.stop(cv, cx, cy, close ? '#0f0f0f' : C.text);
        cv.target(cx - 32, cy - 32, 64, 64, () => { st.panel = st.panelAuto = false; o.redraw(); }, 'br:px:close', 32);
        y += 18;
        let bx = x;
        const act = (key, label, main, run) => {
            const bw = cv.textWidth(label, 22, LITB) + 44, f = F === key;
            cv.roundRect(bx, y, bw, 54, 27, f ? '#ffffff' : main ? '#ff1766' : '#333333');
            cv.text(label, bx + 22, y + 35, 22, f ? '#0f0f0f' : '#ffffff', LITB);
            cv.target(bx, y, bw, 54, run, key, 27);
            bx += bw + 12;
        };
        const again = () => { st.panelAuto = true; };
        if (p.state === 'off' || p.state === 'none') act('br:px:on', p.state === 'none' ? 'Попробовать ещё раз' : 'Открыть через прокси', true, () => { again(); proxy('on'); });
        else {
            act('br:px:next', 'Следующий прокси', true, () => { again(); proxy('next'); });
            act('br:px:off', p.state === 'try' ? 'Отмена' : 'Без прокси', false, () => { st.panel = st.panelAuto = false; proxy('off'); });
        }
        if (!p.searching) act('br:px:find', 'Искать новые', false, () => proxy('find'));
        y += 54 + 16;
        const per = 4, gap = 10, tw = Math.floor((w - gap * (per - 1)) / per), th = 58, room = a.y + a.h - 12 - y;
        p.list.slice(0, per * Math.floor((room + gap) / (th + gap))).forEach((it, i) => {
            const ix = x + (i % per) * (tw + gap), iy = y + Math.floor(i / per) * (th + gap), key = 'br:px:use:' + i, f = F === key, cur = it.id === p.id && p.state !== 'none';
            cv.roundRect(ix, iy, tw, th, 12, f ? '#ffffff' : cur ? '#1d4d33' : '#2a2a2a');
            cv.circle(ix + 20, iy + th / 2, 6, it.site === true ? '#3ddc84' : it.site === false ? '#d9534f' : '#777777');
            cv.text(o.fit(cv, addrOf(it.id), 21, tw - 50, LITB), ix + 38, iy + 26, 21, f ? '#0f0f0f' : C.text, LITB);
            cv.text(o.fit(cv, kindOf(it.id) + (it.loc ? ' · ' + it.loc : '') + ' · ' + (it.ms / 1000).toFixed(1).replace('.', ',') + ' с' + (it.site === true ? ' · сайт открыл' : it.site === false ? ' · сайт не открыл' : ''), 16, tw - 50, LIT), ix + 38, iy + 47, 16, f ? '#444444' : C.dim, LIT);
            cv.target(ix, iy, tw, th, () => { again(); proxy('use:' + it.id); }, key, 12);
        });
    }
    function band(cv, text, x, bottom, w, ink) {
        cv.roundRect(x + 12, bottom - 54, w - 24, 42, 12, '#000000d0');
        cv.text(o.fit(cv, text, 22, w - 60, LIT), x + 30, bottom - 26, 22, ink || '#ffb3b3', LIT);
    }

    const page = {
        state: st, cancelWatch,
        onMsg(m) {
            if (m.ev === 'hello') {   // a new connection: what was on its way is lost
                cancelWatch(); pending.clear(); st.busy = 0; st.polling = false; st.watching = false; st.opening = false; st.scrolls = 0; st.want = null; st.acc = 0; st.typing = 0; st.typed = ''; st.enter = false;
                if (o.visible()) later(500);
                return;
            }
            if (m.ev !== 'browser' || !pending.has(m.seq)) return;
            const op = pending.get(m.seq);
            pending.delete(m.seq);
            if (op === 'state') st.polling = false; else st.busy = Math.max(0, st.busy - 1);
            if (op === 'watch') { watchResult(m); o.redraw(); return; }
            if (op === 'open') st.opening = false;
            if (op === 'type' && m.seq === st.typing) st.typing = 0;
            if (op === 'scroll') { st.scrolls = Math.max(0, st.scrolls - 1); if (!st.scrolls && !st.acc) st.want = null; }
            if (m.error) {
                st.error = why(m);
                if (op === 'type') { st.typed = ''; st.enter = false; }
                if (op === 'state' || op === 'open') later(RETRY_MS);
                o.redraw();
                return;
            }
            take(m);
            if (op !== 'state') st.error = null;
            if (op === 'type') {
                sendTyped();
                // (nothing more on its way: what the field really holds)
                const e = st.view && st.view.edit;
                if (!st.typing && st.kb && st.kb.mode === 'page' && e) kb.sync(e.t === 'password' ? '*'.repeat(Math.min(60, e.len)) : e.v);
            }
            poll();
            o.redraw();
        },
        draw(cv) {
            if (!model.connected) return o.say(cv, o.OFF, o.OFF2);
            if (!model.can('browser')) return o.say(cv, 'Для браузера нужна служба RideTube 0.6.0', 'Обновите jap-ridetube-d в MGU Store');
            if (!cv.own || !cv.place) return o.say(cv, 'Браузер работает на сенсорном экране с рендерером mgu-render', 'Установите mgu-render из MGU Store');
            if (st.start || (!st.view || !st.view.url) && !st.busy && !st.opening) drawStart(cv); else drawPage(cv);
            return undefined;
        },
        touch(phase, sx, sy) {
            const a = st.area, pl = o.place();
            if (pl && pl.scale && o.visible() && kb.touch(phase, (sx - pl.ox) / pl.scale, (sy - pl.oy) / pl.scale)) { st.drag = null; return true; }
            if (!a || st.start || !o.visible() || st.panel) { st.drag = null; return false; }
            const lx = (sx - a.ox) / a.s, ly = (sy - a.oy) / a.s;
            if (phase === 1) {
                st.drag = st.pic && lx >= a.x && lx < a.x + a.w && ly >= a.y && ly < a.y + a.h ? { lx, ly, dx: 0, dy: 0, moved: false } : null;
                return !!st.drag;
            }
            const d = st.drag;
            if (!d) return false;
            d.dx = lx - d.lx; d.dy = ly - d.ly;
            if (!d.moved && (Math.abs(d.dx) > 18 || Math.abs(d.dy) > 18)) d.moved = true;
            if (d.moved) o.redraw();
            if (phase === 3) {
                st.drag = null;
                const p = st.pic, kx = p.w / a.w, ky = p.h / a.h;
                const px = Math.max(0, Math.round((d.lx - a.x) * kx)), py = Math.max(0, Math.round((d.ly + st.lift - a.y) * ky));
                if (!d.moved) { if (ask('click', { x: px, y: py })) st.tap = { x: d.lx, y: d.ly + st.lift, at: Date.now() }; }
                else {
                    // the scroll: what the finger moved the picture, as far as it went (shown so: it stays there), picture px
                    const n = Math.round((shiftOf(0) - shiftOf(d.dy)) * ky), side = Math.abs(d.dx) > Math.abs(d.dy) * 2 ? Math.round(-d.dx * kx) : 0;
                    if (n) st.want = (st.want !== null ? st.want : p.sy) + n;
                    if (n || side) askScroll({ x: px, y: py, dx: side, dy: n });
                    else o.redraw();
                }
            }
            return true;
        },
        scroll(dy) {
            const v = st.view, p = st.pic;
            if (st.start || !v || !v.url || !p || st.panel || kb.on) return false;
            // at the page's end (as the server last saw it, with the scrolls asked since): false, so the knob goes on to
            // the next button
            const at = st.want !== null ? st.want : v.sy;
            if (v.sh > 0 && ((dy < 0 && at <= 0) || (dy > 0 && at + p.h >= v.sh - 2))) return false;
            const a = st.area, ky = a ? p.h / a.h : 1;
            let n = dy * ky * KNOB;
            if (v.sh > p.h) n = Math.max(-at, Math.min(v.sh - p.h - at, n));
            // the picture moves at once (the tiles show where it goes); one scroll a moment after the knob stops
            st.acc += n;
            st.want = at + n;
            clearTimeout(st.accT);
            st.accT = setTimeout(() => {
                const k = Math.max(-20000, Math.min(20000, Math.round(st.acc)));
                st.acc = 0;
                if (k) askScroll({ dy: k }); else if (!st.scrolls) { st.want = null; o.redraw(); }
            }, 160);
            o.redraw();
            return true;
        },
        back() {
            if (kb.on) { hideKeys(); return true; }
            if (st.start) return false;
            if (st.panel) { st.panel = st.panelAuto = false; o.redraw(); return true; }
            cancelWatch();
            if (st.view && st.view.back) ask('back'); else { st.start = true; o.redraw(); }
            return true;
        },
        open(text) {
            text = String(text || '').trim();
            if (!text) return false;
            st.start = false; st.error = null; st.opening = true; st.panel = st.panelAuto = false; st.tap = null;
            if (kb.on) hideKeys();
            if (!ask('open', { url: text.slice(0, 2000) })) { st.opening = false; return false; }
            return true;
        },
        shown() {
            st.drag = null;
            if (kb.on) hideKeys();
            if (!model.connected || !model.can('browser')) return;
            // the start page: what the server has open (it keeps a page 10 minutes), for its Back tile; a page: its long-poll
            if (st.start || !st.view) { if (!st.polling) ask('state'); return; }
            poll();
        },
    };
    return page;
};
