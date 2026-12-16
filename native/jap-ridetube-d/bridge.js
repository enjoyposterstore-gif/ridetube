'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * bridge.js - the phone bridge (cap bridge, service 0.5.18): the car app controlled from a phone over the internet.
 * The car connects out to the owner's server (BRIDGE_URL, api.php): a long-poll for the phone's commands (car_poll)
 * and short POSTs for its state and the answers to the phone's data requests (car_push). The phone opens the same
 * server's page from any network. Contract: docs/superpowers/specs/2026-12-14-phone-bridge-design.md. Node 8.
 *
 *   const b = new Bridge(h)     h: {
 *     log(line), request(method, url, headers, body, timeoutMs) -> Promise<{status, body}> (as the fetch uid),
 *     data(cmd, emit)           runs a data command, its events to emit (never to the app's lists),
 *     action(cmd) -> bool       hands an action to the app (false: no app connected),
 *     emitApp(ev)               an event for the app (bridge status),
 *     appOn() -> bool, version, stateDir, url, now?(),
 *     uploads?(list)            car_poll's uploads list (0.5.21), every answer that has one }
 *   b.start() / b.close()       the poll loop (when on); b.setOn(bool) the app's setting, kept in state/bridge.json
 *   b.onEmit(ev)                every daemon -> app event: the player's state, times, chapters, account, voice
 *   b.appState(s)               the app's own part of the state (bridge_state): screen, queue, opts, channel, lang
 *   b.appGone()                 the app's connection closed
 *
 * The car's key (32 hex, made once, state/bridge.json) is its only credential: the server binds the first key it
 * sees and takes a new one only after the bound car has been away 10 minutes. The phone page has no password (the
 * owner's decision); nothing of the YouTube account leaves the car but what the phone shows.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BRIDGE_URL = 'https://crmka.ecom-course.online/tools/mgu-youtube/api.php';
const PAGE_URL = 'https://crmka.ecom-course.online/tools/mgu-youtube/';
const KEY_RE = /^[0-9a-f]{32}$/;
const VID_RE = /^[A-Za-z0-9_-]{11}$/, CHAN_RE = /^UC[\w-]{22}$/, PL_RE = /^[A-Za-z0-9_-]{2,64}$/;
const FEEDS = ['home', 'subs', 'wl', 'hist', 'liked'];
const PAGES = ['home', 'subs', 'wl', 'pl', 'hist', 'library', 'search', 'player', 'remote', 'channel', 'list'];
const POLL_MS = 35000;            // the server holds a poll 25 s
const PUSH_MS = 30000;
const PUSH_GAP_MS = 500;          // at most two pushes a second
const PLAYING_PUSH_MS = 15000;    // the elapsed time said again this often while playing (the phone runs its own clock)
const BACKOFF = [2000, 5000, 10000, 30000, 60000];
const REPLY_MAX = 600 * 1024;     // one answer's JSON (a 1000-video playlist is ~150 KB)

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const bool = (v) => v === true;

// A phone command, checked again on the car (the server checks it too): the normalized command, or null
function check(c) {
    if (!c || typeof c !== 'object' || typeof c.do !== 'string') return null;
    const id = c.id;
    switch (c.do) {
    case 'feed': return FEEDS.indexOf(c.which) >= 0 ? { do: 'feed', which: c.which } : null;
    case 'search': { const q = str(c.q, 200).trim(); return q ? { do: 'search', q: q } : null; }
    case 'channels': case 'playlists': case 'positions': case 'library': case 'auth_status':
    case 'toggle': case 'pause': case 'resume': case 'next': case 'prev': case 'close': case 'voice':
        return { do: c.do };
    case 'channel': return CHAN_RE.test(String(id)) ? { do: c.do, id: id } : null;
    case 'playlist': return PL_RE.test(String(id)) ? { do: c.do, id: id } : null;
    case 'related': case 'download': case 'remove': return VID_RE.test(String(id)) ? { do: c.do, id: id } : null;
    case 'comments': return VID_RE.test(String(id)) ? { do: c.do, id: id, sort: c.sort === 'new' ? 'new' : 'top' } : null;
    case 'learn': return VID_RE.test(String(id)) && Number.isSafeInteger(c.start) && c.start >= 0 && c.start % 30000 === 0 ? { do: c.do, id: id, start: c.start } : null;
    case 'play': {
        if (!VID_RE.test(String(id))) return null;
        const items = (Array.isArray(c.items) ? c.items : []).filter((x) => x && VID_RE.test(String(x.id))).slice(0, 50)
            .map((x) => ({ id: x.id, title: str(x.title, 200), channel: str(x.channel, 100) }));
        return { do: 'play', id: id, items: items };
    }
    case 'seek': return Number.isFinite(c.ms) && c.ms >= 0 ? { do: 'seek', ms: Math.round(c.ms) } : null;
    case 'skip': return Number.isFinite(c.ms) && Math.abs(c.ms) <= 3600000 ? { do: 'skip', ms: Math.round(c.ms) } : null;
    case 'quality': return ['auto', '720', '480', '360'].indexOf(String(c.q)) >= 0 ? { do: 'quality', q: String(c.q) } : null;
    case 'fill': case 'repeat': case 'audio_only': case 'learn_panel': return typeof c.on === 'boolean' ? { do: c.do, on: c.on } : null;
    case 'setting': return ['shorts', 'members'].indexOf(c.key) >= 0 && typeof c.value === 'boolean' ? { do: 'setting', key: c.key, value: c.value } : null;
    case 'open': {
        if (PAGES.indexOf(c.page) < 0) return null;
        const o = { do: 'open', page: c.page };
        if (c.page === 'search') { o.q = str(c.q, 200).trim(); }
        if (c.page === 'channel') { if (!CHAN_RE.test(String(id))) return null; o.id = id; }
        if (c.page === 'list') { if (!PL_RE.test(String(id))) return null; o.id = id; }
        return o;
    }
    default: return null;
    }
}
const DATA = ['feed', 'search', 'channels', 'channel', 'playlists', 'playlist', 'related', 'positions', 'library', 'auth_status', 'comments', 'learn'];

class Bridge {
    constructor(h) {
        this.h = h;
        this.url = h.url || BRIDGE_URL;
        this.cfg = null;            // {key, on}
        this.gen = 0;               // bumped by close / off: an old loop stops at its next turn
        this.online = false;        // the last poll answered
        this.phones = 0;
        this.player = { state: 'idle', id: null, title: null, elapsed: 0, total: 0, at: 0, pct: null, error: null, chapters: [] };
        this.signedIn = null;
        this.voice = { stage: 'idle' };
        this.app = null;            // the app's part (bridge_state)
        this.outbox = [];           // replies for the next push
        this.pushing = false; this.dirty = false; this.pushTimer = null; this.lastPush = 0; this.lastSaid = null;
        this.ticker = null;
        this.said = null;           // the bridge status last told to the app
    }
    now() { return this.h.now ? this.h.now() : Date.now(); }
    file() { return path.join(this.h.stateDir, 'bridge.json'); }
    load() {
        if (this.cfg) return this.cfg;
        let c = null;
        try { c = JSON.parse(fs.readFileSync(this.file(), 'utf8')); } catch (e) { /* none yet */ }
        if (!c || typeof c !== 'object' || !KEY_RE.test(String(c.key))) {
            c = { key: crypto.randomBytes(16).toString('hex'), on: !(c && c.on === false) };
            this.save(c);
        }
        this.cfg = { key: c.key, on: c.on !== false };
        return this.cfg;
    }
    save(c) {
        const f = this.file(), tmp = f + '.tmp';
        try {
            if (!fs.existsSync(this.h.stateDir)) fs.mkdirSync(this.h.stateDir, 0o700);
            fs.writeFileSync(tmp, JSON.stringify({ key: c.key, on: c.on !== false }) + '\n', { mode: 0o600 });
            fs.renameSync(tmp, f);
        } catch (e) { this.h.log('bridge: ' + e.message); }
    }
    start() {
        const c = this.load();
        if (!c.on) { this.tell(); return; }
        const gen = ++this.gen;
        this.loop(gen).catch((e) => this.h.log('bridge loop: ' + e.message));
        clearInterval(this.ticker);
        this.ticker = setInterval(() => {
            const p = this.player;
            if (p.state === 'playing' && this.now() - this.lastPush >= PLAYING_PUSH_MS) this.push();
        }, 1000);
        if (this.ticker.unref) this.ticker.unref();
        this.tell();
    }
    close() {
        this.gen++;
        clearInterval(this.ticker); this.ticker = null;
        clearTimeout(this.pushTimer); this.pushTimer = null;
        this.setOnline(false, 0);
    }
    setOn(on) {
        const c = this.load();
        if (typeof on !== 'boolean') return this.tell(true);
        if (c.on !== on) { c.on = on; this.save(c); this.h.log('bridge ' + (on ? 'on' : 'off')); }
        this.close();
        if (on) this.start(); else this.tell(true);
        return undefined;
    }
    status() {
        const c = this.load();
        return { ev: 'bridge', on: c.on, online: c.on && this.online, phones: c.on && this.online ? this.phones : 0, url: PAGE_URL };
    }
    tell(force) {
        const s = this.status(), k = JSON.stringify(s);
        if (!force && k === this.said) return;
        this.said = k;
        this.h.emitApp(s);
    }
    setOnline(on, phones) {
        const n = Number.isSafeInteger(phones) && phones >= 0 ? Math.min(phones, 99) : 0;
        if (on === this.online && n === this.phones) return;
        this.online = on; this.phones = n;
        this.tell();
    }
    headers() { return { 'X-Car-Key': this.load().key, 'User-Agent': 'jap-ridetube-d/' + this.h.version }; }

    async loop(gen) {
        let since = -1, fails = 0, said403 = false;
        while (gen === this.gen) {
            let wait = 0;
            try {
                const r = await this.h.request('GET', this.url + '?a=car_poll&since=' + since, this.headers(), null, POLL_MS);
                if (gen !== this.gen) return;
                if (r.status === 403) {
                    if (!said403) this.h.log('bridge: the server is bound to another car (it frees itself 10 min after that car was last seen)');
                    said403 = true;
                    throw Object.assign(new Error('403'), { quiet: true });
                }
                if (r.status !== 200) throw new Error('HTTP ' + r.status);
                const j = JSON.parse(r.body);
                const first = since === -1;
                if (Number.isSafeInteger(j.last)) since = j.last;
                if (fails || first) this.h.log('bridge: connected' + (fails ? ' again' : ''));
                fails = 0; said403 = false;
                this.setOnline(true, j.phones);
                if (first) this.push();
                (Array.isArray(j.cmds) ? j.cmds : []).forEach((x) => { try { this.run(x); } catch (e) { this.h.log('bridge cmd: ' + e.message); } });
                // 0.5.21: the server's uploads (a computer's videos for the car), in every answer of a server that has them
                if (Array.isArray(j.uploads) && this.h.uploads) { try { this.h.uploads(j.uploads); } catch (e) { this.h.log('bridge uploads: ' + e.message); } }
            } catch (e) {
                if (gen !== this.gen) return;
                if (!e.quiet && (fails === 0 || fails === 3)) this.h.log('bridge: ' + String(e.message).slice(0, 120));
                wait = BACKOFF[Math.min(fails, BACKOFF.length - 1)];
                fails++;
                if (fails >= 2) this.setOnline(false, 0);
                if (e.message === '403') since = -1;
            }
            if (wait) await new Promise((r) => { const t = setTimeout(r, wait); if (t.unref) t.unref(); });
        }
    }
    run(x) {
        if (!x || typeof x !== 'object') return;
        // rid: the phone's token for its request (the page's "r<time>-<n>"; the server lets these through), or a number
        const c = check(x.cmd), pid = /^[0-9a-f]{16}$/.test(String(x.pid)) ? x.pid : null;
        const rid = Number.isSafeInteger(x.rid) || (typeof x.rid === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(x.rid)) ? x.rid : null;
        if (!c) { this.h.log('bridge: a command refused'); return; }
        if (DATA.indexOf(c.do) >= 0) {
            if (!pid || rid === null) return;
            const emit = (data) => this.reply(pid, rid, data);
            Promise.resolve().then(() => this.h.data(c, emit)).catch((e) => { this.h.log('bridge ' + c.do + ': ' + e.message); emit({ ev: 'error', msg: 'failed' }); });
            return;
        }
        if (!this.h.action(c)) this.push();   // no app: the phone sees app null (already said; said again for this tap)
    }
    reply(pid, rid, data) {
        let size = 0;
        try { size = JSON.stringify(data).length; } catch (e) { return; }
        if (size > REPLY_MAX) data = { ev: data && data.ev, error: 'too big' };
        this.outbox.push({ pid: pid, rid: rid, data: data });
        this.push();
    }

    // ---- the state
    onEmit(o) {
        if (!o || typeof o.ev !== 'string') return;
        const p = this.player, was = JSON.stringify([p.state, p.id, p.title, p.error]);
        if (o.ev === 'state') {
            p.state = String(o.state || 'idle');
            if (o.id !== undefined) { if (o.id !== p.id) { p.chapters = []; p.elapsed = 0; p.total = 0; p.at = this.now(); } p.id = o.id; }
            if (o.title) p.title = String(o.title);
            p.pct = typeof o.pct === 'number' ? o.pct : null;
            if (p.state !== 'error') p.error = null;
            if (p.state === 'idle') { p.id = null; p.title = null; p.elapsed = 0; p.total = 0; p.chapters = []; }
        } else if (o.ev === 'error' && typeof o.msg === 'string' && o.cmd === undefined && p.state === 'error') {
            p.error = o.msg.slice(0, 200);
        } else if (o.ev === 'time') {
            const t = this.now(), guess = p.elapsed + (p.state === 'playing' ? t - p.at : 0);
            if (typeof o.elapsed === 'number') p.elapsed = o.elapsed;
            if (typeof o.total === 'number') p.total = o.total;
            p.at = t;
            if (Math.abs(p.elapsed - guess) > 3000) return this.push();   // a seek or a jump
            return undefined;
        } else if (o.ev === 'extras') {
            if (o.id === p.id && Array.isArray(o.chapters)) {
                p.chapters = o.chapters.filter((c) => Array.isArray(c) && c[0] >= 0).slice(0, 100).map((c) => [c[0], str(c[1], 80)]);
                return this.push();
            }
            return undefined;
        } else if (o.ev === 'auth') {
            const s = o.state === 'signed_in';
            if (s !== this.signedIn) { this.signedIn = s; return this.push(); }
            return undefined;
        } else if (o.ev === 'voice') {
            this.voice = { stage: String(o.stage || 'idle') };
            if (o.text) this.voice.text = str(o.text, 200);
            if (o.error) this.voice.error = str(o.error, 80);
            return this.push();
        } else return undefined;
        if (JSON.stringify([p.state, p.id, p.title, p.error]) !== was) this.push();
        return undefined;
    }
    appState(s) {
        if (!s || typeof s !== 'object') return;
        const q = (Array.isArray(s.queue) ? s.queue : []).filter((x) => x && VID_RE.test(String(x.id))).slice(0, 10)
            .map((x) => ({ id: x.id, title: str(x.title, 200), channel: str(x.channel, 100) }));
        const o = s.opts && typeof s.opts === 'object' ? s.opts : {};
        const a = {
            app: str(s.app, 20) || '?',
            screen: s.screen && typeof s.screen === 'object' ? { mode: str(s.screen.mode, 20), title: str(s.screen.title, 80) } : null,
            queue: q, channel: str(s.channel, 100), lang: str(s.lang, 8),
            opts: { quality: ['auto', '720', '480', '360'].indexOf(String(o.quality)) >= 0 ? String(o.quality) : 'auto',
                fill: bool(o.fill), repeat: bool(o.repeat), audio_only: bool(o.audio_only), learn: bool(o.learn),
                shorts: bool(o.shorts), members: bool(o.members) }
        };
        const k = JSON.stringify(a);
        if (k === this.appKey) return;
        this.appKey = k; this.app = a;
        this.push();
    }
    appGone() { this.app = null; this.appKey = null; this.push(); }
    state() {
        const p = this.player, a = this.app, t = this.now(), on = !!(a && this.h.appOn());
        const elapsed = Math.max(0, Math.round(p.elapsed + (p.state === 'playing' && p.at ? t - p.at : 0)));
        return {
            v: 1, service: this.h.version, app: on ? a.app : null,
            player: { state: p.state, id: p.id, title: p.title, channel: on ? a.channel : '', elapsed: p.total ? Math.min(elapsed, p.total) : elapsed,
                total: p.total, pct: p.pct, error: p.error, chapters: p.chapters },
            screen: on ? a.screen : null, queue: on ? a.queue : [], opts: on ? a.opts : null,
            signed_in: this.signedIn === true, lang: on ? a.lang : '', voice: this.voice
        };
    }
    push() {
        if (!this.cfg || !this.cfg.on || !this.ticker) return;
        if (this.pushing) { this.dirty = true; return; }
        const gap = this.lastPush + PUSH_GAP_MS - this.now();
        if (gap > 0) {
            if (!this.pushTimer) this.pushTimer = setTimeout(() => { this.pushTimer = null; this.push(); }, gap);
            return;
        }
        const gen = this.gen, replies = this.outbox.splice(0, 40);
        const body = { state: this.state() };
        if (replies.length) body.replies = replies;
        this.pushing = true; this.dirty = false; this.lastPush = this.now();
        this.h.request('POST', this.url + '?a=car_push', this.headers(), body, PUSH_MS).then((r) => {
            if (r.status !== 200) throw new Error('push HTTP ' + r.status);
        }).catch((e) => {
            if (gen === this.gen && this.online) this.h.log('bridge: ' + String(e.message).slice(0, 120));
        }).then(() => {
            this.pushing = false;
            if (gen === this.gen && (this.dirty || this.outbox.length)) this.push();
        });
    }
}

module.exports = { Bridge, check, BRIDGE_URL, PAGE_URL };
