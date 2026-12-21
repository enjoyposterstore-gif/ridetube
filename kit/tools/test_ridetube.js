'use strict';

// RideTube (apps/jap_ridetube): the control-socket client and the playback state against a fake jap-ridetube-d daemon on a
// temporary Unix socket; then, when dist/jap_ridetube is built, one results and one player frame through the stubbed
// head unit into a renderer stream (pictures as message 10, the video as 13 + op 19), the feed tabs, the sign-in
// page and signing out; where the kit runs the screen: the rail and the bar, Home's shelves (arrows, the controller
// bringing any tile into view, thumbs asked for the drawn tiles only, the picture pool). No SDK or car needed:
//   node kit/tools/test_ridetube.js

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Ctl, Model, clock, followStoreProxy } = require('../../apps/jap_ridetube/yt');

const quiet = { info() {}, warn() {}, error(m, e) { throw e || new Error(m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
    const end = Date.now() + (ms || 3000);
    while (!fn()) { if (Date.now() > end) throw new Error('timed out: ' + what); await sleep(10); }
}

// the daemon got obj as its last command (the socket delivers a moment later)
async function lastIs(d, obj, msg) {
    try { await until(() => JSON.stringify(d.got.filter((m) => m.cmd === obj.cmd).slice(-1)[0]) === JSON.stringify(obj), 2000, msg); } catch (e) {
        assert.deepStrictEqual(d.got.filter((m) => m.cmd === obj.cmd).slice(-1)[0], obj, msg);
    }
}

function fakeDaemon(sock) {
    const d = { got: [], conn: null, conns: 0 };
    d.server = net.createServer((c) => {
        d.conn = c; d.conns++;
        let buf = '';
        c.setEncoding('utf8');
        c.on('data', (x) => {
            buf += x;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { d.got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
        });
        c.on('error', () => {});
    });
    d.send = (o) => d.conn.write(JSON.stringify(o) + '\n');
    d.cmds = (cmd) => d.got.filter((m) => m.cmd === cmd);
    return new Promise((r) => d.server.listen(sock, () => r(d)));
}

async function clientAndModel() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-'));
    const sock = path.join(dir, 'ctl.sock');
    const d = await fakeDaemon(sock);
    const ctl = new Ctl(sock, quiet);
    const m = new Model((o) => ctl.send(o));
    ctl.on('up', () => m.setConnected(true)).on('down', () => m.setConnected(false)).on('msg', (x) => m.onMsg(x));
    ctl.connect();
    await until(() => d.cmds('status').length, 2000, 'status on connect');
    assert.ok(m.connected, 'connected');
    await until(() => d.cmds('auth_status').length, 2000, 'auth_status on connect');
    assert.deepStrictEqual(d.got.slice(1, 3), [{ cmd: 'status' }, { cmd: 'auth_status' }], 'on connect: status, then the account (the library: asked after hello, cap download)');
    assert.strictEqual(d.got[0].cmd, 'hello', 'hello first: the service skips no certificate date before the app can warn');

    // yt-dlp updates (cap ytdlp): told once hello lists the cap, and on a change; nothing without the cap; the daemon's
    // answer kept; an older daemon is no error
    await sleep(50);
    assert.strictEqual(d.cmds('ytdlp').length, 0, 'no cap yet: not sent');
    assert.ok(!m.setYtdlpAuto(true), 'no cap: kept for later, not sent');
    d.send({ ev: 'hello', service: '0.4.1', caps: ['related', 'hist', 'health', 'ytdlp'] });
    await lastIs(d, { cmd: 'ytdlp', auto: true }, 'yt-dlp updates on, told once hello says ytdlp');
    assert.ok(m.setYtdlpAuto(false));
    await lastIs(d, { cmd: 'ytdlp', auto: false }, 'the setting off, told at once');
    d.send({ ev: 'ytdlp', auto: false, version: '2026.10.26', bundled: '2026.10.26', checking: false });
    await until(() => m.ytdlp && m.ytdlp.version === '2026.10.26', 2000, 'the daemon\'s yt-dlp');
    assert.deepStrictEqual(m.ytdlp, { auto: false, version: '2026.10.26', bundled: '2026.10.26', checking: false });
    d.send({ ev: 'error', msg: 'unknown cmd ytdlp' });
    await until(() => m.ytdlp && m.ytdlp.unsupported, 2000, 'an older daemon');
    assert.strictEqual(m.error, null, 'not an error to show');
    m.setYtdlpAuto(true);

    // the MGU Store's proxy (cap proxy): store by default, told once hello lists the cap and on a change; nothing without it
    assert.strictEqual(d.cmds('proxy').length, 0, 'no proxy cap: not sent');
    assert.ok(!m.setStoreProxy(true), 'no cap: kept, not sent');
    d.send({ ev: 'hello', service: '0.5.3', caps: ['related', 'hist', 'health', 'ytdlp', 'proxy'] });
    await lastIs(d, { cmd: 'proxy', mode: 'store' }, 'the Store\'s proxy by default, told once hello says proxy');
    assert.ok(m.setStoreProxy(false));
    await lastIs(d, { cmd: 'proxy', mode: 'off' }, 'off, told at once');
    assert.ok(m.setStoreProxy(true));
    await lastIs(d, { cmd: 'proxy', mode: 'store' }, 'back on');
    const told = [];
    m.onStoreProxy = (has) => told.push(has);
    d.send({ ev: 'proxy', mode: 'store', store: true });
    d.send({ ev: 'proxy', mode: 'off' });
    await until(() => told.length === 2, 2000, 'the Store\'s proxy told to the switch');
    assert.deepStrictEqual(told, [true, false], 'store true only when the daemon says so');
    assert.strictEqual(m.error, null, 'the answer is no error');
    m.onStoreProxy = null;

    // the switch follows the Store until flipped (app.json default off: no proxy known yet)
    {
        const vals = { store_proxy: false }, fns = [], sent = [];
        const st = { get: (k) => vals[k], set: (k, v) => { vals[k] = v; fns.forEach((f) => f(k, v)); } };
        const mm = { setStoreProxy: (on) => sent.push(on) };
        fns.push(followStoreProxy(st, mm));
        assert.strictEqual(mm.storeProxy, true, 'not chosen: store (the Store\'s proxy when it has one)');
        mm.onStoreProxy(true);
        assert.deepStrictEqual([vals.store_proxy, vals.store_proxy_chosen, sent], [true, undefined, []], 'the Store has one: shown on, not a choice, nothing sent');
        mm.onStoreProxy(false);
        assert.deepStrictEqual([vals.store_proxy, vals.store_proxy_chosen], [false, undefined], 'cleared there: shown off');
        st.set('store_proxy', true);   // the user flips it on
        st.set('store_proxy', false);  // then off
        assert.deepStrictEqual([vals.store_proxy_chosen, sent], [true, [true, false]], 'the user\'s flips: chosen, told');
        mm.onStoreProxy(true);
        assert.strictEqual(vals.store_proxy, false, 'chosen off: the Store no longer moves it');
        const m2 = {}; followStoreProxy(st, m2);
        assert.strictEqual(m2.storeProxy, false, 'chosen off kept at the next start: sent as off');
    }

    // first results: no thumb asked on its own (the screens ask for the tiles they draw: wantThumb), each asked once
    assert.ok(m.search('first'));
    d.send({ ev: 'results', q: 'first', items: [{ id: 'lib1', title: 'First' }, { bad: 1 }] });
    await until(() => m.results.length === 1, 2000, 'first results (the bad item dropped)');
    await sleep(50);
    assert.strictEqual(d.cmds('thumb').length, 0, 'no thumb asked before a screen draws one');
    assert.ok(m.wantThumb('lib1') && !m.wantThumb('lib1') && !m.wantThumb('nope'), 'asked once; an unknown id never');
    await lastIs(d, { cmd: 'thumb', id: 'lib1' });
    d.send({ ev: 'thumb', id: 'lib1', w: 160, h: 90, rgba: Buffer.alloc(57600, 9).toString('base64') });
    await until(() => m.thumbs.lib1, 2000, 'thumb stored');
    assert.deepStrictEqual([m.thumbs.lib1.w, m.thumbs.lib1.h, m.thumbs.lib1.buf.length, m.pending.size], [160, 90, 57600, 0], '160x90 kept, no longer pending');
    assert.ok(!m.wantThumb('lib1'), 'held: not asked again');
    d.got.length = 0;

    // proxy offline: the daemon's error ends the search
    assert.ok(m.search('offline test'));
    d.send({ ev: 'error', msg: 'search offline' });
    await until(() => !m.searching, 2000, 'offline error');
    assert.strictEqual(m.searchError, 'search offline', 'the daemon text shown on the search screen');
    // no answer at all: the app gives up on its own
    m.search('silent');
    assert.ok(m.searching && !m.checkSearch(Date.now(), 8000), 'still waiting at first');
    assert.ok(m.checkSearch(Date.now() + 9000, 8000) && !m.searching && /No answer/.test(m.searchError), 'no answer in 8 s: an error');
    d.got.length = 0;

    // search -> results (thumbs asked by the screen, see wantThumb)
    assert.ok(m.search('  cats  '));
    await lastIs(d, { cmd: 'search', q: 'cats' }, 'trimmed query');
    assert.ok(m.searching);
    d.send({ ev: 'results', q: 'dogs', items: [{ id: 'zzz' }] });
    await sleep(50);
    assert.ok(!m.results.some((r) => r.id === 'zzz'), "an older search's results are ignored");
    const items = [{ id: 'aaa', title: 'Cat video', channel: 'Cats', duration_s: 83 }, { id: 'bbb', title: 'More cats', channel: 'C', duration_s: 3723 }, { title: 'no id' }];
    d.send({ ev: 'results', q: 'cats', items });
    await until(() => m.results.length === 2, 2000, 'results');
    assert.strictEqual(m.searchError, null, 'results clear the last search error');
    assert.ok(!m.searching && m.results.length === 2);
    assert.ok(m.wantThumb('aaa') && m.wantThumb('bbb'));
    await until(() => d.cmds('thumb').length === 2, 2000, 'thumb requests');
    // a thumb: 160x90 (0.1.5 daemon, a line of 76.8 kB) or 320x180 (0.1.6, 307 kB) RGBA base64; anything else dropped
    d.send({ ev: 'thumb', id: 'aaa', w: 160, h: 90, rgba: Buffer.alloc(160 * 90 * 4, 200).toString('base64') });
    d.send({ ev: 'thumb', id: 'bbb', w: 160, h: 90, rgba: Buffer.alloc(10).toString('base64') });
    d.send({ ev: 'thumb', id: 'bbb', w: 200, h: 72, rgba: Buffer.alloc(57600).toString('base64') });
    d.send({ ev: 'thumb', id: 'nope', w: 160, h: 90, rgba: Buffer.alloc(160 * 90 * 4).toString('base64') });
    await until(() => m.thumbs.aaa, 2000, 'thumb');
    await sleep(30);
    assert.strictEqual(m.thumbs.aaa.buf.length, 57600);
    assert.ok(!m.thumbs.bbb && !m.thumbs.nope, 'wrong size or unknown id dropped');
    assert.ok(!m.wantThumb('bbb'), 'a bad thumb is not asked again in a loop');
    d.send({ ev: 'thumb', id: 'bbb', w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 7).toString('base64') });
    await until(() => m.thumbs.bbb, 2000, '320x180 thumb');
    assert.deepStrictEqual([m.thumbs.bbb.w, m.thumbs.bbb.h, m.pending.size], [320, 180, 0], '320x180 kept');

    // play -> preparing -> playing; buttons
    m.play('aaa', '1836x504', false);
    await lastIs(d, { cmd: 'play', id: 'aaa', rect: '1836x504', fill: false });
    assert.strictEqual(m.state, 'preparing');
    assert.ok(m.active(), 'preparing holds the app active');
    assert.strictEqual(m.toggle(), false, 'no pause while preparing');
    d.send({ ev: 'state', state: 'preparing', pct: 42, id: 'aaa', title: 'Cat video' });
    await until(() => m.pct === 42, 2000, 'pct');
    m.setWantVideo(true);
    await lastIs(d, { cmd: 'video', on: true }, 'player shown: video on');
    const nVideo = d.cmds('video').length;
    d.send({ ev: 'state', state: 'playing', pct: 100, id: 'aaa', title: 'Cat video' });
    d.send({ ev: 'time', elapsed: 5000, total: 60000 });
    await until(() => m.elapsed === 5000, 2000, 'time');
    await until(() => d.cmds('video').length > nVideo, 2000, 'video again');
    assert.deepStrictEqual(d.cmds('video').slice(nVideo), [{ cmd: 'video', on: true }], 'playback start: video state told again');
    m.toggle();
    await lastIs(d, { cmd: 'pause' });
    d.send({ ev: 'state', state: 'paused', id: 'aaa', title: 'Cat video' });
    await until(() => m.state === 'paused', 2000, 'paused');
    m.toggle();
    await lastIs(d, { cmd: 'resume' });
    m.skip(-10000);
    await lastIs(d, { cmd: 'seek', ms: 0 }, '-10 s clamps at 0');
    m.elapsed = 55000; m.skip(10000);
    await lastIs(d, { cmd: 'seek', ms: 59000 }, '+10 s clamps 1 s before the end');
    m.setWantVideo(false);
    await lastIs(d, { cmd: 'video', on: false }, 'player hidden: video off');
    await sleep(50);
    const n = d.got.length;
    m.setWantVideo(false);
    await sleep(50);
    assert.strictEqual(d.got.length, n, 'no repeat while unchanged');
    d.send({ ev: 'error', msg: 'proxy down' });
    await until(() => m.error === 'proxy down', 2000, 'error');
    d.send({ ev: 'state', state: 'idle' });
    await until(() => m.state === 'idle', 2000, 'idle');
    assert.ok(!m.active() && m.error === null && m.elapsed === 0);
    assert.strictEqual(m.stop(), false, 'nothing to stop');

    // the account: a code asked once, signed in, a feed (at most 100, thumbs asked), no answer, signed out
    d.got.length = 0;
    assert.strictEqual(m.authStart(), false, 'no code asked before the daemon said signed out');
    d.send({ ev: 'auth', state: 'signed_out' });
    await until(() => m.auth.state === 'signed_out', 2000, 'signed out');
    assert.ok(m.authStart() && m.auth.state === 'asking' && !m.authStart(), 'asked once');
    await lastIs(d, { cmd: 'auth' });
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF-GHIJ', url: 'https://www.google.com/device', expires: 1800 });
    await until(() => m.auth.code === 'ABC-DEF-GHIJ', 2000, 'code');
    assert.strictEqual(m.feed('home'), false, 'no feed while signed out');
    d.send({ ev: 'auth', state: 'error', msg: 'timeout' });
    await until(() => m.auth.state === 'error', 2000, 'auth error');
    assert.ok(!m.authStart() && m.authStart(true), 'after an error only a retry asks again');
    d.send({ ev: 'auth', state: 'signed_in' });
    await until(() => m.auth.state === 'signed_in', 2000, 'signed in');
    d.got.length = 0;
    assert.ok(m.feed('subs') && !m.feed('subs') && m.feeds.subs.loading, 'one feed request at a time');
    await lastIs(d, { cmd: 'feed', which: 'subs' });
    const many = Array.from({ length: 105 }, (_, i) => ({ id: 'sub' + i, title: 'Sub ' + i, channel: 'C', duration_s: 60, meta: ['1K views', '2 days ago'] }));
    d.send({ ev: 'feed', which: 'subs', items: many.concat([{ bad: 1 }]) });
    await until(() => m.feeds.subs.items.length, 2000, 'feed');
    assert.ok(m.feeds.subs.items.length === 100 && !m.feeds.subs.loading && m.feeds.subs.error === null, 'at most 100');
    assert.strictEqual(m.feeds.subs.shelves, null, 'no shelves (an older daemon): none');
    assert.deepStrictEqual(m.feeds.subs.items[0].meta, ['1K views', '2 days ago'], 'meta kept');
    await sleep(30);
    assert.strictEqual(d.cmds('thumb').length, 0, 'a feed asks no thumbs on its own');
    // shelves: at most 8 of at most 12 videos, empty ones dropped, [] = none; their videos are known (thumbs, titles)
    const shelf = (k, n) => ({ title: 'Shelf ' + k, items: Array.from({ length: n }, (_, i) => ({ id: 's' + k + '_' + i, title: 'T' + k + '.' + i })) });
    d.send({ ev: 'feed', which: 'subs', items: many, shelves: [shelf(0, 15), { title: 'empty', items: [] }, 'bad'].concat(Array.from({ length: 9 }, (_, k) => shelf(k + 1, 3))) });
    await until(() => m.feeds.subs.shelves, 2000, 'shelves');
    assert.deepStrictEqual(m.feeds.subs.shelves.map((x) => x.items.length), [12, 3, 3, 3, 3, 3, 3, 3], 'shelves capped');
    assert.strictEqual(m.feeds.subs.shelves[0].title, 'Shelf 0');
    assert.ok(m.item('s1_2') && m.item('s1_2').title === 'T1.2' && m.wantThumb('s1_2'), 'a shelf video is known');
    d.send({ ev: 'feed', which: 'subs', items: many, shelves: [] });
    await until(() => m.feeds.subs.shelves === null, 2000, 'shelves [] = none');
    assert.ok(!m.pending.has('s1_2'), 'its video gone: no longer pending');
    d.send({ ev: 'thumb', id: 'sub3', w: 160, h: 90, rgba: Buffer.alloc(57600, 1).toString('base64') });
    await until(() => m.thumbs.sub3, 2000, 'feed thumb kept');
    m.play('sub3', '1280x720', false);
    assert.strictEqual(m.title, 'Sub 3', 'a feed item plays with its title');
    // the tile tapped: its title and channel, kept while the daemon says only the id; its own title then wins
    m.play('zzz', '1280x720', false, { id: 'zzz', title: 'Tapped tile', channel: 'Its channel' });
    d.send({ ev: 'state', state: 'preparing', pct: 5, id: 'zzz', title: 'zzz' });
    await until(() => m.pct === 5, 2000, 'preparing zzz');
    assert.deepStrictEqual([m.title, m.channel], ['Tapped tile', 'Its channel'], 'the id is not shown as the title');
    d.send({ ev: 'state', state: 'playing', id: 'zzz', title: 'Real title' });
    await until(() => m.state === 'playing', 2000, 'playing zzz');
    assert.strictEqual(m.title, 'Real title', "the daemon's own title");
    d.send({ ev: 'state', state: 'playing', id: 'sub4', title: 'sub4' });
    await until(() => m.id === 'sub4', 2000, 'another video');
    assert.deepStrictEqual([m.title, m.channel], ['Sub 4', 'C'], "another video (the daemon's, only its id said): title and channel from the list");
    d.send({ ev: 'state', state: 'idle' });
    m.feed('wl');
    assert.ok(!m.checkFeeds(Date.now(), 15000) && m.checkFeeds(Date.now() + 16000, 15000) && /No answer/.test(m.feeds.wl.error), 'no answer in 15 s: an error');
    m.feeds.wl.loading = false;
    m.feed('wl');
    d.send({ ev: 'feed', which: 'wl', error: 'feed offline' });
    await until(() => m.feeds.wl.error === 'feed offline', 2000, 'feed error');
    assert.strictEqual(m.error, null, 'a feed error is not a playback error');

    // playlists: asked once at a time; bad ids dropped; a count only when a number; the tile's picture (a video id)
    // is asked like a video's; a playlist's videos, and another playlist's late answer ignored
    assert.ok(m.loadPlaylists() && !m.loadPlaylists() && m.pls.loading, 'one playlists request at a time');
    await lastIs(d, { cmd: 'playlists' });
    d.send({ ev: 'playlists', items: [{ id: 'PLaaaaaaaaaa', title: 'Drives', count: 3, meta: ['Private', 7], thumb: 'plthumb0001' },
        { id: 'LL', title: 'Liked videos', count: null, thumb: 'bad' }, { id: 'no spaces', title: 'Bad' }, { title: 'No id' }] });
    await until(() => m.pls.items.length, 2000, 'playlists');
    assert.deepStrictEqual(m.pls.items, [{ id: 'PLaaaaaaaaaa', title: 'Drives', count: 3, meta: ['Private'], thumb: 'plthumb0001' },
        { id: 'LL', title: 'Liked videos', count: null, meta: [], thumb: null }], 'checked');
    assert.ok(m.wantThumb('plthumb0001'), "a playlist's picture is asked as its video's");
    d.send({ ev: 'thumb', id: 'plthumb0001', w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 3).toString('base64') });
    await until(() => m.thumbs.plthumb0001, 2000, 'playlist picture kept');
    assert.ok(m.openPlaylist('PLaaaaaaaaaa', 'Drives') && m.plist.loading && m.plist.title === 'Drives', 'its name until it loads');
    await lastIs(d, { cmd: 'playlist', id: 'PLaaaaaaaaaa' });
    assert.strictEqual(m.openPlaylist('bad id'), false, 'a bad id is not sent');
    d.send({ ev: 'playlist', id: 'PLbbbbbbbbbb', items: [{ id: 'other000001' }] });
    d.send({ ev: 'playlist', id: 'PLaaaaaaaaaa', title: 'Drives (renamed)', items: [{ id: 'plvid000001', title: 'One' }, { id: 'plvid000002', title: 'Two' }, { bad: 1 }] });
    await until(() => m.plist.items.length, 2000, 'playlist videos');
    assert.deepStrictEqual([m.plist.title, m.plist.items.map((x) => x.id)], ['Drives (renamed)', ['plvid000001', 'plvid000002']], 'its videos, not the other one');
    assert.ok(m.item('plvid000002') && m.wantThumb('plvid000002'), 'its videos are known (play, thumbs)');
    m.openPlaylist('PLaaaaaaaaaa');
    assert.ok(!m.checkFeeds(Date.now(), 15000) && m.checkFeeds(Date.now() + 16000, 15000) && /No answer/.test(m.plist.error), 'no answer in 15 s: an error');
    assert.strictEqual(m.plist.items.length, 2, 'what it held stays shown');
    // a daemon older than playlists: the page says so, not a playback error
    m.pls.loading = false; m.loadPlaylists();
    d.send({ ev: 'error', msg: 'unknown cmd playlists' });
    await until(() => m.pls.error === 'unknown cmd playlists', 2000, 'older daemon');
    assert.ok(!m.pls.loading && m.error === null, 'not a playback error');
    d.got.length = 0;
    assert.ok(m.signOut());
    await lastIs(d, { cmd: 'sign_out' });
    d.send({ ev: 'auth', state: 'signed_out' });
    await until(() => m.auth.state === 'signed_out', 2000, 'signed out again');
    assert.deepStrictEqual(m.feeds, {}, 'signed out: the feeds are gone');
    assert.ok(!m.thumbs.sub3 && !m.thumbs.plthumb0001, 'and their thumbs');
    assert.ok(m.pls === null && m.plist === null, 'and the playlists');
    // an older daemon: no sign-in, and nothing shown as an error
    d.send({ ev: 'error', msg: 'unknown cmd auth_status' });
    await until(() => m.auth.state === 'unsupported', 2000, 'unsupported');
    assert.strictEqual(m.error, null);

    // a bad line is skipped, the next one read
    d.conn.write('not json\n{"ev":"time","elapsed":1,"total":2}\n');
    await until(() => m.total === 2, 2000, 'line after a bad one');

    // the daemon goes away and comes back: reconnect within 2 s, status asked again
    const statuses = d.cmds('status').length;
    m.onMsg({ ev: 'results', q: m.q, items: [{ id: 'lib2', title: 'Second' }] });
    assert.ok(m.wantThumb('lib2'), 'lib2 asked');
    d.conn.destroy();
    await until(() => !m.connected, 2000, 'down');
    assert.strictEqual(m.send({ cmd: 'status' }), false, 'commands dropped while down');
    assert.strictEqual(m.pending.size, 0, 'down: what was asked is asked again once back');
    await until(() => d.conns === 2, 3500, 'reconnect');
    await until(() => d.cmds('status').length === statuses + 1, 2000, 'status after reconnect');
    ctl.close();
    d.server.close();
    assert.strictEqual(clock(83000), '1:23');
    assert.strictEqual(clock(3723000), '1:02:03');
    console.log('ok   ctl client + state machine');
}

// renderer stream: message types, picture ids drawn (op 18, native form: id in word 6), whether video 1 is drawn (op 19);
// pictures (10: id, w, h), pixmaps (X_PIXMAP: id, w, h) and their rects (X_PIXELS: id, x, y, w, rows); bad: what mgu-render
// takes for a bad message and ends the connection for (a picture over 1024 px a side, a pixmap over 2048, a rect outside it)
function scan(s) {
    const r = { types: [], pics: [], at: [], all: [], frames: [], op19: false, vrect: null, xf: false, pictures: [], pixmaps: [], pixels: [], bad: [] };
    const pm = {};
    for (let o = 0; o + 8 <= s.length;) {
        const t = s.readUInt32LE(o), len = s.readUInt32LE(o + 4);
        r.types.push(t);
        if (t === 10 && len >= 12) {
            const id = s.readUInt32LE(o + 8), w = s.readUInt32LE(o + 12), h = s.readUInt32LE(o + 16);
            r.pictures.push([id, w, h]);
            if (w < 1 || h < 1 || w > 1024 || h > 1024 || len < 12 + w * h * 4) r.bad.push('picture ' + id + ' ' + w + 'x' + h);
        }
        if (t === 0x4d520003 && len >= 20) {
            const id = s.readUInt32LE(o + 8), w = s.readUInt32LE(o + 12), h = s.readUInt32LE(o + 16);
            r.pixmaps.push([id, w, h]); pm[id] = [w, h];
            if (w < 1 || h < 1 || w > 2048 || h > 2048) r.bad.push('pixmap ' + id + ' ' + w + 'x' + h);
        }
        if (t === 0x4d520004 && len >= 24) {
            const id = s.readUInt32LE(o + 8), n = s.readUInt32LE(o + 12), x = s.readUInt32LE(o + 16), y = s.readUInt32LE(o + 20), w = s.readUInt32LE(o + 24), h = s.readUInt32LE(o + 28);
            r.pixels.push({ id, x, y, w, rows: h });
            if (n !== 1 || !pm[id] || x + w > pm[id][0] || y + h > pm[id][1] || len < 24 + w * h * 4) r.bad.push('pixels ' + id + ' ' + x + ',' + y + ' ' + w + 'x' + h);
        }
        if (t === 7) { r.pics = []; r.at = []; r.frames.push(r.pics); r.vrect = null; }   // vrect, at ([id, x, y, w, h] each picture drawn): the last frame's
        if (t === 7) for (let i = o + 8; i + 28 <= o + 8 + len; i += 4) {
            const w = s.readUInt32LE(i);
            if (w === 19 && s.readUInt32LE(i + 24) === 1) { r.op19 = true; r.vrect = [4, 8, 12, 16].map((k) => s.readFloatLE(i + k)); }
            if (w === 18 && s.readUInt32LE(i + 24) > 0 && s.readUInt32LE(i + 24) < 4096) {
                r.pics.push(s.readUInt32LE(i + 24)); r.all.push(s.readUInt32LE(i + 24));
                r.at.push([s.readUInt32LE(i + 24)].concat([4, 8, 12, 16].map((k) => s.readFloatLE(i + k))));
            }
        }
        o += 8 + len;
    }
    return r;
}

// FRAMES_DIR=<dir>: the page's last frame as <dir>/<name>.png, drawn in software from the words the car draws (a look at a layout)
function snap(hu, name) {
    if (!process.env.FRAMES_DIR || !hu.lastCv) return;
    const { Canvas } = require(path.join(hu.kitDir, 'canvas')), { play } = require(path.join(hu.kitDir, 'record'));
    const src = hu.lastCv, c = new Canvas(src.w || 1600, src.h || 520);
    play(src.words(), c);
    fs.writeFileSync(path.join(process.env.FRAMES_DIR, name + '.png'), c.png());
}

// the app itself, drawn into a renderer stream (preview path of kit/tools/hu-stub.js)
async function appFrames() {
    const stage = path.join(__dirname, '..', '..', 'dist', 'jap_ridetube');
    if (!fs.existsSync(path.join(stage, 'source', 'javascript', 'app.js'))) { console.log('skip app frames (python3 kit/tools/build.py jap_ridetube first)'); return; }
    // What's new (news.js): after an update to a new series, never at a first install, once; every note in every catalog
    { const news = require('../../apps/jap_ridetube/news');
      assert.deepStrictEqual(news.due(undefined, false, '0.5.0'), { show: null, seen: '0.5' }, 'first install: nothing new');
      assert.deepStrictEqual(news.due(undefined, true, '0.5.0'), { show: '0.5', seen: '0.5' }, 'an update from before (saved settings): the notes');
      assert.deepStrictEqual(news.due('0.4', true, '0.5.2'), { show: '0.5', seen: '0.5' }, '0.4 -> 0.5: the notes');
      assert.deepStrictEqual(news.due('0.5', true, '0.5.3'), { show: null, seen: '0.5' }, 'within 0.5: once only');
      assert.deepStrictEqual(news.due('0.5', true, '0.6.0'), { show: '0.6', seen: '0.6' }, '0.5 -> 0.6: the notes');
      assert.deepStrictEqual(news.due(undefined, false, '0.6.0'), { show: null, seen: '0.6' }, 'first install of 0.6: nothing new');
      assert.deepStrictEqual(news.due('0.6', true, '0.6.1'), { show: null, seen: '0.6' }, 'within 0.6: once only');
      assert.deepStrictEqual(news.due('0.7', true, '0.8.0'), { show: null, seen: '0.8' }, 'a series without notes: nothing');
      const appV = require('../../apps/jap_ridetube/app.json').version;
      assert.ok(news.NOTES[news.series(appV)], 'this release (' + appV + ') has notes');
      const keys = [news.TITLE].concat(...Object.values(news.NOTES));
      fs.readdirSync(path.join(__dirname, '..', 'runtime', 'locales')).forEach((f) => {
        const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'runtime', 'locales', f), 'utf8'));
        keys.forEach((k) => assert.ok(cat[k], f + ': ' + k));
        assert.ok(cat[news.TITLE].indexOf('{version}') >= 0, f + ': the title keeps {version}');
      });
      console.log('ok   What\'s new: due rules, notes in every catalog'); }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-app-'));
    const sock = path.join(dir, 'ctl.sock'), file = path.join(dir, 'stream.bin');
    const d = await fakeDaemon(sock);
    process.env.MGU_YT_SOCKET = sock;
    process.env.MGU_RENDERD_FILE = file;
    const vfile = process.env.MGU_YT_VIDEO = path.join(dir, 'mgu-video-ridetube');
    const gate = process.env.MGU_YT_CLUSTER_GATE = path.join(dir, 'video-gate');
    const swFile = process.env.MGU_YT_CLUSTER_SWITCH = path.join(dir, 'video-switch');
    const swAt = (text, dt) => { fs.writeFileSync(swFile, text + '\n'); const t = (Date.now() + dt) / 1000; fs.utimesSync(swFile, t, t); };
    const gateAt = (dt) => { fs.writeFileSync(gate, ''); const t = (Date.now() + dt) / 1000; fs.utimesSync(gate, t, t); };
    const { headUnit } = require('./hu-stub');
    const hu = headUnit(stage, { dataDir: dir, fresh: true, image: () => Promise.resolve(), log: quiet });
    const disp = hu.display;
    { const pres = disp.present.bind(disp); disp.present = (n, cv, si) => { hu.lastCv = cv; return pres(n, cv, si); }; }
    // parked: the car reads 0 km/h
    let speedH = null;
    let batH = null;
    let rockerH = null, rockerIface = null;
    // the controller's touchpad and touch mode (FrontCCU set), the audio manager's sinks and volume events (CommandControl)
    const car = { padH: null, sets: [], ev: {}, sinks: [{ sinkID: 1, name: 'MainSink', volume: 12, muteState: 'MS_UNMUTED' }, { sinkID: 1024, name: 'MediaSink_Front', volume: 0, muteState: 'MS_UNMUTED' }], sinkProps: [{ type: 44, value: 20 }] };
    hu.ctx.signals = {
        watch: async (i, n, h) => { if (h && h.statusCarSpeed2) { speedH = h.statusCarSpeed2; speedH({ speedVehicleCentreOfGravity: 0 }); } if (h && h.statusBattery2) batH = h.statusBattery2; if (h && h.statusSearchSwitch1) { rockerH = h.statusSearchSwitch1; rockerIface = i + '/' + n; } if (h && h.ZBETouchFrontSide) car.padH = h.ZBETouchFrontSide; return {}; },
        proxy: async (i) => ({ i }),
        set: async (p, f, v) => { car.sets.push(p.i + '.' + f + '=' + v.controlTouchActiveFrontSide); },
        call: async (p, m) => (m === 'getListMainSinks' ? { listMainSinks: car.sinks, amError: 'E_OK' }
            : m === 'getListMainSinkSoundProperties' ? { listSoundProperties: car.sinkProps, amError: 'E_OK' }
            : Promise.reject(new Error('no ' + m))),
        on: async (p, name, fn) => { car.ev[name] = fn; },
    };
    hu.ctx.scroll = (dy) => disp.scrollPage(dy);
    hu.ctx.pointer = { move: (dx, dy) => disp.pointerMove(dx, dy), tap: () => disp.pointerTap() };
    // the strings each frame draws (the recorder keeps only glyphs)
    const RecP = require(path.join(hu.kitDir, 'record')).Recorder.prototype;
    const strs = car.drawn = []; const rText = RecP.text;
    RecP.text = function (str) { strs.push(String(str)); if (strs.length > 4000) strs.splice(0, 2000); return rText.apply(this, arguments); };
    // (the stub's ctx predates these: as kit/mgu.js)
    hu.ctx.hideButton = (id, hide) => disp.hideButton(id, hide);
    hu.ctx.onPageFocus = (fn) => { disp.onPageFocus = fn; };
    hu.ctx.focus = (k) => disp.focusPage(k);
    // the car's HMI language (kit/mgu.js: CurrentVehicleUnits): en_GB here until WP7 turns it to Russian
    const hmiLang = { now: 'en_GB', fns: [] };
    hu.ctx.hmiLanguage = (fn) => { if (fn) hmiLang.fns.push(fn); return hmiLang.now; };
    assert.strictEqual(typeof hu.ctx.onTouch, 'function', 'the stub has onTouch, as kit/mgu.js');
    const wp5 = wp5Spies(hu);
    hu.start();
    await until(() => d.cmds('auth_status').length, 3000, 'app connects and asks for the account');
    await until(() => d.cmds('hello').length, 3000, 'hello on connect');
    assert.deepStrictEqual(d.cmds('hello')[0], { cmd: 'hello', app: require('../../apps/jap_ridetube/app.json').version, lang: 'en', region: 'GB' }, 'hello: the app version, the car\'s en_GB as YouTube language and country');
    // a service that loops (0.5.8): Repeat shows; the app says its setting (off) at once
    d.send({ ev: 'hello', service: '0.5.8', caps: ['loop'] });
    await until(() => d.cmds('loop').length, 2000, 'loop said on hello');
    assert.deepStrictEqual(d.cmds('loop'), [{ cmd: 'loop', on: false }], 'Repeat off by default');
    const POOL = (id) => id >= 8 && id < 64;
    const frame = () => scan(fs.readFileSync(file));
    // first screen: Home, signed out, nothing watched or downloaded yet: the sign-in card, no tiles
    await hu.ui.open('VIEW');
    await hu.loopFn();
    await sleep(100);
    assert.strictEqual(d.cmds('thumb').length, 0, 'no tiles, no thumbs');
    assert.strictEqual(d.cmds('library').length, 0, 'no library asked');
    // recent search -> results with a 320x180 thumb
    hu.handlers.BTN_S1();
    await until(() => d.cmds('search').length, 2000, 'search');
    assert.deepStrictEqual(d.cmds('search')[0], { cmd: 'search', q: 'Music' }, 'first suggestion');
    d.send({ ev: 'results', q: 'Music', items: [{ id: 'aaa', title: 'Song', channel: 'Band', duration_s: 200, meta: ['5 views'] }] });
    await sleep(100);
    await hu.loopFn();
    await until(() => d.cmds('thumb').some((x) => x.id === 'aaa'), 2000, 'results thumb asked');
    d.send({ ev: 'thumb', id: 'aaa', w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 255).toString('base64') });
    await sleep(100);
    await hu.loopFn();
    assert.ok(frame().pics.some(POOL), 'results frame draws its 320x180 thumb');
    // offline search: the error, drawn, no hang
    hu.handlers.BTN_S2();
    await until(() => d.cmds('search').length === 2, 2000, 'second search');
    d.send({ ev: 'error', msg: 'search offline' });
    await sleep(100);
    await hu.loopFn();
    // player: video file there -> VIDEO + op 19
    fs.writeFileSync(vfile, '');
    hu.handlers.BTN_NOW();
    d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' });
    d.send({ ev: 'time', elapsed: 1000, total: 200000 });
    await sleep(400);              // the 250 ms gate
    await hu.loopFn();
    const f = frame();
    assert.ok(f.types.indexOf(10) >= 0, 'the thumbnails uploaded as pictures (10)');
    assert.ok(f.types.indexOf(13) >= 0, 'VIDEO (13) names the decoder file');
    assert.ok(f.op19, 'player frame draws video 1 (op 19)');
    const plays = d.cmds('video');
    assert.deepStrictEqual(plays.slice(-1)[0], { cmd: 'video', on: true }, 'player shown: video on');
    // where the kit runs the screen (a renderer that routes touch, full-screen layout): no bar; the player covers the
    // whole screen with its overlay (targets ov:*), a tap beside them hides it, any tap or the controller shows it
    disp.gpu.touch = true; disp._place();
    await hu.loopFn();
    const own = disp.own();
    const bar = () => disp.buttons().map((b) => b.id);
    const pl = disp.place;
    const keys = () => disp.pageTargets.map((x) => x.key);
    if (own && pl && pl.full) {
        assert.deepStrictEqual(bar(), [], 'no bar where the kit runs the screen');
        assert.ok(pl.extra > 0, 'so the page reaches the screen bottom: extra ' + pl.extra);
        assert.deepStrictEqual(frame().vrect, [0, 0, pl.w, pl.h], 'the player: the video over the whole screen at once');
        assert.deepStrictEqual(keys(), ['ov:back', 'ov:learn', 'ov:close', 'ov:repeat', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:audio', 'ov:bar'], 'the overlay controls');
        {   // Quality, zoom and Audio only (0.7.7) side by side on the right, apart
            const r = (k) => disp.pageTargets.find((t) => t.key === k), apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x;
            assert.ok(apart(r('ov:ff'), r('ov:q')) && apart(r('ov:q'), r('ov:zoom')) && apart(r('ov:zoom'), r('ov:audio')), '+10 s, Quality, zoom, Audio only apart');
        }
        {   // Repeat sits between Close and -10 s, apart from both
            const r = (k) => disp.pageTargets.find((t) => t.key === k), apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
            assert.ok(apart(r('ov:repeat'), r('ov:close')) && apart(r('ov:repeat'), r('ov:rw')), 'Repeat clear of Close and -10 s');
        }
        // Quality: auto -> 720 (the setting too); zoom: whole picture (default, 0.3.6) -> fill
        disp.pageTargets.find((t) => t.key === 'ov:q').run();
        await lastIs(d, { cmd: 'quality', quality: '720' }, 'Quality: the next one');
        assert.strictEqual(hu.ctx.settings.get('quality'), '720');
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'ov:zoom').run();
        await lastIs(d, { cmd: 'fill', on: true }, 'Zoom: fill the screen');
        assert.strictEqual(hu.ctx.settings.get('fill'), true);
        hu.ctx.settings.set('quality', 'auto'); hu.ctx.settings.set('fill', false);
        await hu.loopFn();
        // (0.7.21) the picture for the instrument cluster: decoded while Maps on cluster asks for it (a fresh video-gate file),
        // the player's page hidden or not; nothing of it on the centre screen
        await lastIs(d, { cmd: 'video', on: true }, 'player on screen, no gate: the picture as before');
        const seen = hu.ui.isVisible;
        hu.ui.isVisible = () => false;
        await lastIs(d, { cmd: 'video', on: false }, 'hidden, no gate: no picture');
        const drops = frame().types.length;
        gateAt(0);
        await lastIs(d, { cmd: 'video', on: true }, 'hidden, the gate fresh: decoded for the cluster');
        await sleep(300);
        assert.ok(frame().types.slice(drops).indexOf(13) < 0, 'and no VIDEO layer set on the centre screen for it');
        gateAt(-5000);
        await lastIs(d, { cmd: 'video', on: false }, 'the gate older than 3 s: off');
        gateAt(2000);
        await lastIs(d, { cmd: 'video', on: true }, 'the gate 2 s ahead (the clock jumped): on');
        gateAt(10000);
        await lastIs(d, { cmd: 'video', on: false }, 'the gate 10 s ahead: off');
        hu.ui.isVisible = seen;
        await lastIs(d, { cmd: 'video', on: true }, 'on screen again');
        await hu.loopFn();
        gateAt(0);
        disp.pageTargets.find((t) => t.key === 'ov:audio').run();
        await lastIs(d, { cmd: 'video', on: false }, 'Audio only: no picture for the cluster either');
        await sleep(400);
        assert.deepStrictEqual(d.cmds('video').slice(-1)[0], { cmd: 'video', on: false }, 'and it stays off');
        disp.pageTargets.find((t) => t.key === 'ov:audio').run();
        await lastIs(d, { cmd: 'video', on: true }, 'Audio only off');
        fs.unlinkSync(gate);
        await hu.loopFn();
        // (0.7.23) the steering wheel button swapped the cluster (its service writes video-switch): the centre screen swaps the
        // other way. The map on the cluster: YouTube comes to this screen; YouTube on the cluster: this screen is left
        { const did = [], o0 = hu.ui.open, c0 = hu.ui.close;
          hu.ui.open = function (n) { did.push('open ' + n); return o0.apply(this, arguments); };
          hu.ui.close = function (n) { did.push('close ' + n); return c0.apply(this, arguments); };
          try {
            await sleep(350);
            assert.deepStrictEqual(did, [], 'no file: nothing');
            swAt('map 5', -5000); await sleep(350);
            assert.deepStrictEqual(did, [], 'a switch older than 3 s: nothing');
            swAt('map 6', 0); await sleep(350);
            assert.deepStrictEqual(did, ['open VIEW'], 'the map on the cluster: YouTube to the centre screen');
            await sleep(350);
            assert.deepStrictEqual(did, ['open VIEW'], 'once: the same file read again is no new switch');
            swAt('video 7', 0); await sleep(350);
            assert.deepStrictEqual(did, ['open VIEW', 'close VIEW'], 'YouTube on the cluster: the centre screen left');
            assert.deepStrictEqual(d.cmds('video').slice(-1)[0], { cmd: 'video', on: true }, 'and the sound and picture go on');
            assert.ok(d.cmds('stop').length === 0 || d.got.slice(-6).every((c) => c.cmd !== 'stop'), 'nothing stopped');
            swAt('map 1', 0); await sleep(350);
            assert.deepStrictEqual(did, ['open VIEW', 'close VIEW', 'open VIEW'], 'the service started again (its count from 1): a switch all the same');
            swAt('rm -rf 9', 0); await sleep(350);
            assert.strictEqual(did.length, 3, 'not the service\'s words: nothing');
            fs.unlinkSync(swFile); await sleep(350);
            assert.strictEqual(did.length, 3, 'the file gone: nothing');
          } finally { hu.ui.open = o0; hu.ui.close = c0; try { fs.unlinkSync(swFile); } catch (e) { /* gone */ } }
          await hu.loopFn(); }
        // Audio only (0.7.7): no picture asked while on, the sound plays on; pressed again, the picture again
        disp.pageTargets.find((t) => t.key === 'ov:audio').run();
        await lastIs(d, { cmd: 'video', on: false }, 'Audio only: the picture off');
        disp.pageTargets.find((t) => t.key === 'ov:audio').run();
        await lastIs(d, { cmd: 'video', on: true }, 'Audio only off: the picture again');
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'ov:learn').run();
        await hu.loopFn();
        assert.ok(keys().includes('ov:pclose') && frame().vrect[2] < pl.w, 'Learn English opens beside the video');
        disp.pageTargets.find((t) => t.key === 'ov:pclose').run();
        await hu.loopFn();
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await lastIs(d, { cmd: 'pause' }, 'play / pause on the overlay');
        disp.pageTargets.find((t) => t.key === 'ov:ff').run();
        await lastIs(d, { cmd: 'seek', ms: 11000 }, '+10 s on the overlay');
        // the knob on the progress bar: 10 s a detent, one seek when it rests (through the kit's controller path)
        const nSeek = d.cmds('seek').length;
        disp.focusKey = 'tgt:ov:bar';
        const knob = (k) => disp._ccu({ frontRotaryEncoderOperation: k, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 });
        knob(100); knob(102); knob(101);                    // +2 then -1 detents
        assert.strictEqual(disp.focusKey, 'tgt:ov:bar', 'turning on the bar stays on it');
        await sleep(500);
        assert.strictEqual(d.cmds('seek').length, nSeek + 1, 'one seek for the three detents');
        await lastIs(d, { cmd: 'seek', ms: 21000 }, 'the knob on the bar: +10 s net');
        // a finger on the bar (the kit's touch path, page px): dragged, the time follows it, one seek where it lets go;
        // a tap on it jumps there (no play / pause); a touch beside it is the page's as before
        const barT = disp.pageTargets.find((t) => t.key === 'ov:bar'), at = (k) => [barT.x + 10 + (barT.w - 20) * k, barT.y + barT.h / 2];
        const nSeek2 = d.cmds('seek').length, nPause0 = d.cmds('pause').length;
        disp._touch(1, ...at(0.25)); disp._touch(2, ...at(0.4)); disp._touch(2, ...at(0.5));
        await sleep(400); await hu.loopFn();
        assert.strictEqual(d.cmds('seek').length, nSeek2, 'no seek while the finger holds the bar');
        assert.ok(disp.pageTargets.some((t) => t.key === 'ov:bar'), 'the controls stay while it holds the bar');
        disp._touch(3, ...at(0.5));
        await lastIs(d, { cmd: 'seek', ms: 100000 }, 'let go at half the bar: half the video (200 s)');
        assert.strictEqual(d.cmds('seek').length, nSeek2 + 1, 'one seek for the drag');
        disp._touch(1, ...at(0.75)); disp._touch(3, ...at(0.75));
        await lastIs(d, { cmd: 'seek', ms: 150000 }, 'a tap on the bar jumps there');
        disp._touch(1, ...at(1)); disp._touch(2, ...at(-0.5)); disp._touch(3, ...at(-0.5));
        await lastIs(d, { cmd: 'seek', ms: 0 }, 'dragged past the start: the start');
        assert.strictEqual(d.cmds('pause').length, nPause0, 'a finger on the bar never pauses');
        const sx = (x) => x * pl.scale + pl.ox, sy = (y) => y * pl.scale + pl.oy;
        assert.strictEqual(disp.onTouch(1, sx(barT.x + barT.w / 2), sy(barT.y - 120)), false, 'a touch above the bar: the page\'s (its controls, the tap that hides them)');
        assert.strictEqual(disp.onTouch(3, sx(barT.x + barT.w / 2), sy(barT.y - 120)), false);
        d.send({ ev: 'time', elapsed: 21000, total: 200000 });
        await sleep(300); await hu.loopFn();
        console.log('ok   the progress bar: dragged or tapped with a finger, one seek where it lets go');
        // double taps on the picture (overlay px -> the kit's page px): the right third +10 s a tap after the first, one seek
        // once they stop; a single tap none; a double tap on a control shown is the control's; with the controls hidden,
        // a second tap where a control just showed is still a double tap
        const SW = pl.w / pl.scale, SH = pl.h / pl.scale, ovPt = (X, Y) => [X - pl.ox / pl.scale, Y - pl.oy / pl.scale];
        const tap = (p) => { disp._touch(1, ...p); disp._touch(3, ...p); };
        const nPause1 = d.cmds('pause').length, nFill = d.cmds('fill').length;
        // (parked: the speed read again, as the car sends it - the battery check needs a fresh speed reading)
        const parkedNow = () => speedH({ speedVehicleCentreOfGravity: 0 });
        const at50 = async () => { parkedNow(); d.send({ ev: 'time', elapsed: 50000, total: 200000 }); disp.onPageFocus('ov:rw'); await sleep(300); await hu.loopFn(); };
        await at50();
        let nS = d.cmds('seek').length;
        const R = ovPt(SW * 0.85, SH * 0.3);
        tap(R); tap([R[0] + 20, R[1] + 10]); tap(R);
        await sleep(500);
        assert.deepStrictEqual(d.cmds('seek').slice(nS), [{ cmd: 'seek', ms: 70000 }], 'a triple tap on the right: +20 s, one seek');
        await sleep(300); await hu.loopFn();
        nS = d.cmds('seek').length;
        tap(ovPt(SW * 0.15, SH * 0.3));
        await sleep(600);
        assert.strictEqual(d.cmds('seek').length, nS, 'a single tap on the left: no seek');
        await at50();
        const Z = ovPt(SW - 250, SH / 2 - 6);                // the Zoom control (right third; 0.7.7: Audio only right of it)
        nS = d.cmds('seek').length;
        tap(Z); await hu.loopFn(); tap(Z);
        await sleep(500);
        assert.deepStrictEqual([d.cmds('seek').length, d.cmds('fill').slice(nFill).map((x) => x.on)], [nS, [true, false]], 'a double tap on Zoom: Zoom twice, no seek');
        parkedNow(); disp.onTap(800, 300); await sleep(300); await hu.loopFn();    // (controls hidden)
        assert.ok(disp.pageTargets.every((t) => t.w > 1000), 'controls hidden');
        tap(Z); await hu.loopFn(); tap(Z);
        await sleep(500);
        assert.deepStrictEqual(d.cmds('seek').slice(nS), [{ cmd: 'seek', ms: 60000 }], 'controls hidden: a double tap where Zoom shows is +10 s');
        assert.strictEqual(d.cmds('fill').length, nFill + 2, 'and not a Zoom');
        assert.strictEqual(d.cmds('pause').length, nPause1, 'double taps never pause');
        hu.ctx.settings.set('fill', false);
        d.send({ ev: 'time', elapsed: 21000, total: 200000 });
        await sleep(300); await hu.loopFn();
        console.log('ok   double tap on the picture\'s left / right third: -10 s / +10 s a tap, the controls keep theirs');
        // SponsorBlock "ask" (end cards by default): a Skip button while the clock is in one, the overlay kept
        d.send({ ev: 'extras', id: 'aaa', chapters: [], segments: [[15000, 60000, 'outro']] });
        await sleep(100); await hu.loopFn();
        assert.ok(keys().indexOf('ov:sbskip') >= 0, 'Skip end cards: ' + keys());
        disp.pageTargets.find((t) => t.key === 'ov:sbskip').run();
        await lastIs(d, { cmd: 'seek', ms: 60000 }, 'Skip jumps to its end');
        d.send({ ev: 'extras', id: 'aaa', chapters: [], segments: [] });
        // the 12 V battery under the setting (65 %) while parked and playing: paused, with why
        const nPause = d.cmds('pause').length;
        batH({ conditionBatteryChargingCondition: 62 });
        await until(() => d.cmds('pause').length > nPause, 2500, 'low 12 V battery pauses');
        batH({ conditionBatteryChargingCondition: 90 });
        await hu.loopFn();
        console.log('ok   SponsorBlock Skip button (ask), 12 V battery guard');
        disp.onTap(800, 300);
        await hu.loopFn();
        const hid = disp.pageTargets;
        assert.ok(hid.length === 11 && hid.every((t) => t.w > 1000 && t.h > 500), 'a tap beside them: hidden, each key the whole screen (0.7.7: Audio only too)');
        assert.deepStrictEqual(frame().vrect, [0, 0, pl.w, pl.h], 'the video stays whole');
        const pauses = d.cmds('pause').length;
        hid.find((t) => t.key === 'ov:play').run();       // (as the controller pressed on its key, or a tap)
        await hu.loopFn();
        assert.strictEqual(d.cmds('pause').length, pauses, 'hidden, a press only shows the overlay');
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:play').w < 300, 'shown again');
        disp.onTap(800, 300);
        await hu.loopFn();
        disp.onPageFocus('ov:rw');                           // the knob turned
        await hu.loopFn();
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:rw').w < 300, 'the controller shows it');
        console.log('ok   full-screen player: overlay controls, hides on a tap, a tap or the controller shows it');
        // Driving and a missing speed reading use the same video player.
        const videoCommands = d.cmds('video').length;
        for (const speed of [{ speedVehicleCentreOfGravity: 50 * 64 }, {}]) {
            speedH(speed);
            await sleep(300); await hu.loopFn();
            assert.deepStrictEqual(frame().vrect, [0, 0, pl.w, pl.h], 'video stays visible with speed ' + JSON.stringify(speed));
            assert.strictEqual(d.cmds('video').length, videoCommands, 'speed does not toggle the decoder');
        }
        speedH({ speedVehicleCentreOfGravity: 50 * 64 });
        // a failed play while driving: Try again in the middle (the same video)
        d.send({ ev: 'state', state: 'error', id: 'aaa', title: 'Song' }); d.send({ ev: 'error', msg: 'fetch: boom' });
        await sleep(300); await hu.loopFn();
        const nPlay = d.cmds('play').length;
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await until(() => d.cmds('play').length > nPlay, 2000, 'Try again plays it again');
        assert.strictEqual(d.cmds('play').slice(-1)[0].id, 'aaa');
        assert.strictEqual(d.cmds('play').slice(-1)[0].quality, 'auto', 'the Video quality setting goes with each play');
        assert.strictEqual(d.cmds('play').slice(-1)[0].noUpscale, true, 'frames at the video\'s own size (service 0.5.6 --no-upscale)');
        assert.deepStrictEqual(d.cmds('play').slice(-1)[0].skip, ['sponsor', 'selfpromo', 'interaction', 'intro'], 'and the SponsorBlock categories skipped');
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' }); d.send({ ev: 'time', elapsed: 21000, total: 200000 });
        speedH({ speedVehicleCentreOfGravity: 0 });
        await sleep(300); await hu.loopFn();
        console.log('ok   video stays visible while driving; playback can be retried');
        // Close: the video ends now (the daemon's stop: sound, speakers, decoder), off the player onto the list
        await hu.loopFn();
        const nStop = d.cmds('stop').length;
        disp.pageTargets.find((t) => t.key === 'ov:close').run();
        await until(() => d.cmds('stop').length === nStop + 1, 2000, 'Close sends stop');
        await sleep(50); await hu.loopFn();
        assert.ok(keys().indexOf('ov:play') < 0 && keys().indexOf('rail:search') >= 0, 'Close: back on the list: ' + keys());
        assert.ok(frame().types.indexOf(14) >= 0, 'Close: the picture dropped (DROP_VIDEO)');
        d.send({ ev: 'state', state: 'idle' });
        await sleep(100);
        // the HMI menu's Close video does the same; with nothing playing it sends nothing
        hu.handlers.BTN_CLOSE();
        await sleep(100);
        assert.strictEqual(d.cmds('stop').length, nStop + 1, 'nothing playing: Close video sends nothing');
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' });
        await sleep(100);
        hu.handlers.BTN_CLOSE();
        await until(() => d.cmds('stop').length === nStop + 2, 2000, 'Close video (HMI menu) sends stop');
        // playing again for what follows
        hu.handlers.BTN_NOW();
        d.send({ ev: 'state', state: 'playing', id: 'aaa', title: 'Song' }); d.send({ ev: 'time', elapsed: 21000, total: 200000 });
        await sleep(400); await hu.loopFn();
        console.log('ok   Close: stop sent, the list again (overlay and HMI menu)');
    } else console.log('skip full-screen player (the stub has no full-screen placement)');
    // back to the list (the overlay's back, or the bar's list button where the HMI runs the screen): DROP_VIDEO
    gateAt(0);          // (the cluster asking: only the player's page counts, not a list)
    if (own) disp.pageTargets.find((t) => t.key === 'ov:back').run(); else hu.handlers.BTN_LIST();
    await sleep(50);
    assert.ok(frame().types.indexOf(14) >= 0, 'leaving the player sends DROP_VIDEO');
    await lastIs(d, { cmd: 'video', on: false }, 'and tells the daemon video off');
    await sleep(400);
    assert.deepStrictEqual(d.cmds('video').slice(-1)[0], { cmd: 'video', on: false }, 'a list: no picture for the cluster');
    fs.unlinkSync(gate);
    if (own) {
        await hu.loopFn();
        assert.ok(keys().indexOf('rail:player') >= 0, 'browsing while a video plays: Playing on the rail: ' + keys());
        assert.ok(disp.onBack(false) === false && disp.onBack(true) === false, 'browsing: the controller pushed left is the kit\'s (leaves the app at the edge)');
        disp.pageTargets.find((t) => t.key === 'rail:player').run();
        await hu.loopFn();
        assert.ok(keys().indexOf('ov:play') >= 0, 'the rail\'s Playing opens the player');
        assert.ok(disp.onBack(false) === true, 'the controller pushed left in the player: taken');
        await hu.loopFn();
        assert.ok(keys().indexOf('rail:player') >= 0, 'and back on the list');
        d.send({ ev: 'state', state: 'idle' });
        await sleep(100);
        assert.deepStrictEqual(bar(), [], 'nothing playing: no bar either');
        d.send({ ev: 'results', q: d.cmds('search').slice(-1)[0].q, items: [{ id: 'lib1', title: 'First', channel: 'Me', duration_s: 60 }, { id: 'lib2', title: 'Second' }] });
        await sleep(100);
        hu.handlers.BTN_RESULTS();           // (the search's results page)
        await hu.loopFn();
        const ks = keys();
        assert.deepStrictEqual(ks.filter((k) => /^rail:/.test(k)), ['rail:search', 'rail:home'], 'the rail first: ' + ks);
        assert.ok(ks.indexOf('rail:library') < 0, 'no Library');
        assert.ok(ks.indexOf('rail:player') < 0, 'nothing playing: no Playing');
        assert.ok(ks.indexOf('r:1:lib1') > 3 && ks.indexOf('r:1:lib2') > 3, 'then the tiles: ' + ks);
        // the controller on a tile, pressed: the player; pushed left: back on that tile
        disp.onPageFocus('r:1:lib1');
        disp.pageTargets.find((t) => t.key === 'r:1:lib1').run();
        await hu.loopFn();
        assert.ok(keys().indexOf('ov:back') >= 0, 'the tile opens the player');
        assert.ok(disp.onBack(false) === true);
        await hu.loopFn();
        assert.strictEqual(disp.focusKey, 'tgt:r:1:lib1', 'the controller back on the tile it left from');
        console.log('ok   no bar, rail (Playing while a video plays), back from the player onto the tile');
    }
    console.log('ok   app frames (Home signed out, results, offline search, player through the renderer stream)');

    // the feed tabs: signed out, Home asks for a code and shows the sign-in page (QR + code); signed in, the feed
    const { Recorder } = require(path.join(hu.kitDir, 'record'));
    const texts = [], rects = [];
    const ot = Recorder.prototype.text, of = Recorder.prototype.fillRect;
    Recorder.prototype.text = function (str) { texts.push(String(str)); return ot.apply(this, arguments); };
    Recorder.prototype.fillRect = function (x, y, w, h, c) { rects.push({ w, h, c }); return of.apply(this, arguments); };
    const drawn = async () => { texts.length = 0; rects.length = 0; await hu.loopFn(); };
    d.send({ ev: 'auth', state: 'signed_out' });
    await sleep(100);
    assert.strictEqual(d.cmds('auth').length, 0, 'signed out on the results: no code asked');
    disp.onTab(0);
    await until(() => d.cmds('auth').length === 1, 2000, 'Home, signed out: a sign-in code asked');
    await drawn();
    assert.ok(texts.indexOf('Getting a sign-in code...') >= 0, texts.join('|'));
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF-GHIJ', url: 'https://www.google.com/device', expires: 1800 });
    await sleep(100);
    await drawn();
    assert.ok(texts.indexOf('ABC-DEF-GHIJ') >= 0 && texts.indexOf('Enter this code on your phone') >= 0, texts.join('|'));
    assert.ok(rects.some((r) => r.w === 296 && r.h === 296 && r.c === '#ffffff'), 'the QR code on its white square (29 + 8 modules of 8 px)');
    assert.ok(rects.filter((r) => r.c === '#000000' && r.h === 8).length > 100, 'its dark modules');
    // a url longer than the QR holds: show the exact sign-in URL without QR
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF-GHIJ', url: 'https://www.google.com/device?' + 'x'.repeat(80), expires: 1700 });
    await sleep(100);
    await drawn();
    assert.ok(texts.includes('www.google.com/device?' + 'x'.repeat(80)) && !rects.some((r) => r.w === 296 && r.c === '#ffffff'), 'long URL: show the address supplied by Google');
    disp.onTab(1);
    await sleep(100);
    assert.strictEqual(d.cmds('auth').length, 1, 'another feed tab: the code shown, not asked again');
    d.send({ ev: 'auth', state: 'signed_in' });
    await until(() => d.cmds('feed').length === 1, 2000, 'signed in on Subscriptions: its feed asked');
    assert.deepStrictEqual(d.cmds('feed')[0], { cmd: 'feed', which: 'subs' });
    await drawn();
    assert.ok(texts.indexOf('Loading Subscriptions...') >= 0, texts.join('|'));
    // an older daemon: a flat list, no shelves -> a grid of four a row; thumbs asked for the tiles drawn only
    const thumbs0 = d.cmds('thumb').length;
    d.send({ ev: 'feed', which: 'subs', items: Array.from({ length: 24 }, (_, i) => ({ id: 'f' + i, title: 'Feed ' + i, channel: 'Ch', duration_s: 90 })) });
    await sleep(100);
    await drawn();
    await sleep(100);
    const asked = d.cmds('thumb').slice(thumbs0).map((x) => x.id);
    assert.ok(asked.length >= 4 && asked.length <= 12 && asked.indexOf('f0') >= 0 && asked.indexOf('f19') < 0, 'only the drawn tiles asked: ' + asked);
    d.send({ ev: 'thumb', id: 'f0', w: 160, h: 90, rgba: Buffer.alloc(57600, 77).toString('base64') });
    await sleep(100);
    await drawn();
    assert.ok(frame().pics.some(POOL), 'feed frame draws a pooled picture');
    assert.ok(texts.indexOf('Feed 0') >= 0 && texts.indexOf('Feed 1') >= 0, 'the first row: Feed 0 and Feed 1 side by side');
    if (own) {
        assert.ok(disp.onScroll(5000), 'the feed scrolls');
        await drawn();
        const keys = disp.pageTargets.map((x) => x.key);
        // (every row keeps its targets for the knob: what is drawn tells the scroll)
        assert.ok(keys.some((k) => /^s:\d+:f19$/.test(k)) && texts.indexOf('Feed 19') >= 0 && texts.indexOf('Feed 0') < 0, 'scrolled to the end: the last row drawn, not the first: ' + texts.join('|'));
        assert.ok(!disp.onScroll(100), 'at the end');
        disp.pageTargets.find((x) => /^s:\d+:f19$/.test(x.key)).run();
        await until(() => d.cmds('play').some((x) => x.id === 'f19' && x.fill === false && /^\d+x\d+$/.test(x.rect)), 2000, 'a feed tile plays its video');
        console.log('ok   feed scrolls (kit runs the screen) and a tile plays');
        // the standard layout (its own player box) while that video plays: op 19 gets the box fitted to the play's
        // 1920x720 rect, where the bars put the picture; the frame without bars (service 0.5.6) lands there too
        const fr = d.cmds('play').slice(-1)[0].rect;
        d.send({ ev: 'state', state: 'playing', pct: 100, id: 'f19', title: 'Feed 19' });
        for (let i = 0; i < 10 && !frame().vrect; i++) { await sleep(300); await hu.loopFn(); }   // (sync: every 250 ms)
        assert.ok(frame().vrect, 'the video drawn');
        hu.ctx.settings.set('layout', 'standard'); disp._place(); await sleep(300); await hu.loopFn();
        assert.strictEqual(disp.place.full, false);
        const [rw, rh] = fr.split('x').map(Number), bw = 432 * rw / rh;
        assert.deepStrictEqual(frame().vrect.map((v) => Math.round(v * 10) / 10), [12 + (1576 - bw) / 2, 38, bw, 432].map((v) => Math.round(v * 10) / 10),
            'standard layout: op 19 in the ' + fr + ' rect\'s aspect inside the player box');
        hu.ctx.settings.set('layout', 'full'); disp._place(); await hu.loopFn();
        console.log('ok   op 19 in the play rect\'s aspect (' + fr + ') on the standard layout: ' + frame().vrect);
        d.send({ ev: 'state', state: 'idle' });
        hu.handlers.BTN_LIST();             // (back to the list)
    } else console.log('skip feed scrolling (the stub does not run the screen)');
    // sign out: pressed twice; the daemon says signed out, the feed tab asks for a new code
    disp.onTab(1);
    await until(() => d.cmds('feed').length === 2, 2000, 'back on Subscriptions: reloaded');
    hu.handlers.BTN_ACCOUNT();
    await sleep(50);
    assert.strictEqual(d.cmds('sign_out').length, 0, 'one press does not sign out');
    hu.handlers.BTN_ACCOUNT();
    await until(() => d.cmds('sign_out').length === 1, 2000, 'second press signs out');
    d.send({ ev: 'auth', state: 'signed_out' });
    await sleep(150);
    assert.strictEqual(d.cmds('auth').length, 1, 'signed out (or a code expired) on a feed tab: no new device flow on its own');
    await drawn();
    if (own) {
        assert.ok(texts.indexOf('Tap here to get a sign-in code') >= 0, texts.join('|'));
        disp.pageTargets.find((x) => x.key === 'signin').run();
        await until(() => d.cmds('auth').length === 2, 2000, 'the tap asks for a code');
    } else {
        hu.handlers.BTN_ACCOUNT();
        await until(() => d.cmds('auth').length === 2, 2000, 'Sign in in the menu asks for a code');
    }
    // an expired code (daemon: signed_out) while the page shows: also no new flow on its own
    d.send({ ev: 'auth', state: 'code', code: 'NEW-COD-EEEE', url: 'https://www.google.com/device', expires: 1800 });
    d.send({ ev: 'auth', state: 'signed_out' });
    await sleep(150);
    assert.strictEqual(d.cmds('auth').length, 2, 'code expired: not asked again until a tap');
    disp.onTab(0);
    await until(() => d.cmds('auth').length === 3, 2000, 'opening a feed tab asks again');
    console.log('ok   feed tabs (sign-in page with QR and code, feed tiles, sign out)');

    // Home with the account's shelves (daemon 0.1.6): the shelves, Watch later (asked with Home)
    if (own) {
        const SH = 8, N = 12, vids = [];
        const shelves = Array.from({ length: SH }, (_, k) => ({ title: 'Shelf ' + k, items: Array.from({ length: N }, (_, i) => { const v = { id: 'h' + k + '_' + i, title: 'Video ' + k + '.' + i, channel: 'C', duration_s: 4053, meta: ['1K views'] }; vids.push(v); return v; }) }));
        const feeds0 = d.cmds('feed').length;
        d.send({ ev: 'auth', state: 'signed_in' });
        await until(() => d.cmds('feed').length === feeds0 + 2, 2000, 'Home asks for its feed and Watch later');
        assert.deepStrictEqual(d.cmds('feed').slice(feeds0).map((x) => x.which), ['home', 'wl']);
        d.send({ ev: 'feed', which: 'home', items: vids.slice(0, 20), shelves });
        d.send({ ev: 'feed', which: 'wl', items: [{ id: 'w1', title: 'Later', channel: 'C' }], shelves: [] });
        // the daemon answers every thumb asked (a 320x180 one), as the screens draw
        let served = d.cmds('thumb').length;
        const serve = async () => {
            await sleep(25);
            d.cmds('thumb').slice(served).forEach((x) => d.send({ ev: 'thumb', id: x.id, w: 320, h: 180, rgba: Buffer.alloc(320 * 180 * 4, 60).toString('base64') }));
            served = d.cmds('thumb').length;
            await sleep(25);
        };
        await sleep(100);
        await drawn(); await serve(); await drawn();
        assert.ok(texts.indexOf('Shelf 0') >= 0, 'titled shelves: ' + texts.slice(0, 20).join('|'));
        const at = (re) => disp.pageTargets.find((x) => re.test(x.key));
        const view = { x0: 0, x1: 1600, y0: 38, y1: 520 + (disp.place.extra || 0) };
        const inView = (t) => t.x >= view.x0 && t.x + t.w <= view.x1 && t.y >= view.y0 - 12 && t.y + t.h <= view.y1 + 12;
        // the chevron: Shelf 0 (row 0) turned by four
        const inX = (t) => t && t.x >= view.x0 && t.x + t.w <= view.x1;
        assert.ok(!inX(at(/^h:0:h0_4$/)), 'the 5th tile not whole at first');
        at(/^h:0:>$/).run();
        await drawn();
        assert.ok(inX(at(/^h:0:h0_4$/)) && at(/^h:0:<$/) && !inX(at(/^h:0:h0_2$/)), 'the arrow turned the shelf by four (and the back arrow shows)');
        at(/^h:0:<$/).run();
        await drawn();
        // the controller through every video of every shelf, as turning the knob would: each brought into view
        const ids = new Set();
        for (const v of vids) {
            const t = at(new RegExp('^h:\\d+:' + v.id + '$'));
            assert.ok(t, 'a target for ' + v.id + ' next to the one before: ' + disp.pageTargets.map((x) => x.key));
            disp._focus({ k: 'tgt:' + t.key, tgt: t });
            await drawn(); await serve(); await drawn();
            const t2 = disp.pageTargets.find((x) => x.key === t.key);
            assert.ok(t2 && inView(t2), v.id + ' brought into view: ' + JSON.stringify(t2));
            const pics = frame().pics;
            assert.ok(pics.every(POOL) && new Set(pics).size === pics.length && pics.length <= 56, 'pictures from the pool, each once: ' + pics);
            ids.add(v.id);
        }
        const all = new Set(frame().all);
        assert.ok([...all].every(POOL) && all.size <= 56 && ids.size > 56, 'over ' + ids.size + ' videos drawn, ' + all.size + ' picture ids reused: ' + [...all].sort((a, b) => a - b));
        assert.ok(disp.pageTargets.some((x) => /^h:\d+:w1$/.test(x.key)), 'Watch later is the last shelf');
        console.log('ok   Home shelves: arrows, the controller scrolls any tile into view, the picture pool (' + all.size + ' ids)');
        // the rail: Subscriptions
        at(/^rail:search$/).run(); await drawn();
        at(/^search:subs$/).run();
        await until(() => d.cmds('feed').slice(-1)[0].which === 'subs', 2000, 'the rail opens Subscriptions');
        await until(() => d.cmds('channels').length, 2000, 'and asks for the channels');
        d.send({ ev: 'channels', items: [{ id: 'UCdemo000000000000000001', title: 'Demo Detailing', handle: '@demo' }, { id: 'UCdemo000000000000000002', title: 'Élise Atelier', handle: '@elise' }] });
        for (let k = 0; k < 100 && !disp.pageTargets.some((x) => x.key === 's:0:UCdemo000000000000000002'); k++) { await sleep(20); await hu.loopFn(); }
        assert.ok(disp.pageTargets.some((x) => x.key === 's:0:UCdemo000000000000000002'), 'the channels row: ' + disp.pageTargets.map((x) => x.key).slice(0, 12));
        assert.ok(disp.pageTargets.some((x) => x.key === 's:0:::find'), 'Search channels first');
        disp.onPageFocus('s:0:UCdemo000000000000000002');
        disp.pageTargets.find((x) => x.key === 's:0:UCdemo000000000000000002').run();
        await lastIs(d, { cmd: 'channel', id: 'UCdemo000000000000000002' }, 'a channel opens its page');
        assert.ok(disp.onBack(false) === false, 'on a channel, pushed left moves along the page first');
        assert.ok(disp.onBack(true) === true, 'pushed left at its edge: back');
        await hu.loopFn();
        assert.ok(disp.pageTargets.some((x) => x.key === 's:0:UCdemo000000000000000002'), 'back on Subscriptions');
        assert.strictEqual(disp.focusKey, 'tgt:s:0:UCdemo000000000000000002', 'on the channel it opened');
        console.log('ok   Subscriptions: the channels row (Search channels, then A-Z); a channel opens its page, back at its edge');
        // a channel's page: Hide this channel first; hidden, its videos leave Subscriptions (members-only ones too, a setting)
        d.send({ ev: 'feed', which: 'subs', items: [{ id: 'HHHHHHHHHH1', title: 'From Elise', channel: 'Élise Atelier', duration_s: 90 },
            { id: 'HHHHHHHHHH2', title: 'Perk', channel: 'Other', duration_s: 90, members: true }, { id: 'HHHHHHHHHH3', title: 'Free', channel: 'Other', duration_s: 90 }], shelves: [] });
        disp.onPageFocus('s:0:UCdemo000000000000000002');
        disp.pageTargets.find((x) => x.key === 's:0:UCdemo000000000000000002').run();
        d.send({ ev: 'channel', id: 'UCdemo000000000000000002', items: [{ id: 'HHHHHHHHHH1', title: 'From Elise', channel: 'Élise Atelier', duration_s: 90 }] });
        await sleep(100); await hu.loopFn();
        const hide = disp.pageTargets.find((x) => /^c:0:::hide$/.test(x.key));
        assert.ok(hide, 'Hide this channel on its page: ' + disp.pageTargets.map((x) => x.key));
        assert.ok(disp.pageTargets.some((x) => x.key === 'c:0:HHHHHHHHHH1'), 'its videos still on its own page');
        hide.run();
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'hidden.json'), 'utf8')), ['Élise Atelier'], 'kept in hidden.json');
        disp.onBack(true); await hu.loopFn();
        const subKeys = disp.pageTargets.map((x) => x.key).filter((k) => /HHHHHHHHHH/.test(k));
        assert.deepStrictEqual(subKeys.map((k) => k.slice(-1)), ['3'], 'Subscriptions: the hidden channel\'s and the members-only videos gone: ' + subKeys);
        disp.onPageFocus('s:0:UCdemo000000000000000002');
        disp.pageTargets.find((x) => x.key === 's:0:UCdemo000000000000000002').run();
        await hu.loopFn();
        disp.pageTargets.find((x) => /^c:0:::hide$/.test(x.key)).run();          // Show this channel
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'hidden.json'), 'utf8')), [], 'shown again');
        disp.onBack(true); await hu.loopFn();
        console.log('ok   Hide this channel (its page), hidden from Subscriptions; members-only videos hidden by default');
        // the controller resting ~1 s on a known video: its stream lookup asked once; a pass over one: nothing
        const rq = d.cmds('search').slice(-1)[0].q;
        d.send({ ev: 'results', q: rq, items: [{ id: 'ABCDEFGHIJK', title: 'Saved' }, { id: 'ZYXWVUTSRQP', title: 'Other' }] });
        await sleep(100);
        disp.onPageFocus('r:0:ZYXWVUTSRQP');
        await sleep(300);
        disp.onPageFocus('r:0:ABCDEFGHIJK');
        await sleep(1300);
        assert.deepStrictEqual(d.cmds('prefetch'), [{ cmd: 'prefetch', id: 'ABCDEFGHIJK' }], 'only the rested-on one');
        console.log('ok   prefetch: a video the controller rests on 1 s is looked up ahead');
        // autoplay: a tile played from a row; when it ends, the next one in that row plays after 5 s
        hu.handlers.BTN_RESULTS();
        let tile = null;
        for (let k = 0; k < 100 && !(tile = at(/^r:\d+:ABCDEFGHIJK$/)); k++) { await sleep(20); await hu.loopFn(); }
        assert.ok(tile, 'the result on its page: ' + disp.pageTargets.map((x) => x.key).slice(0, 10));
        tile.run();
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'ABCDEFGHIJK', 2000, 'played');
        d.send({ ev: 'state', state: 'playing', id: 'ABCDEFGHIJK' });
        d.send({ ev: 'state', state: 'ended', id: 'ABCDEFGHIJK' });
        await sleep(100); await hu.loopFn();
        assert.ok(!d.cmds('play').some((x) => x.id === 'ZYXWVUTSRQP'), 'not at once');
        for (let k = 0; k < 40 && !d.cmds('play').some((x) => x.id === 'ZYXWVUTSRQP'); k++) { await sleep(200); await hu.loopFn(); }
        assert.ok(d.cmds('play').some((x) => x.id === 'ZYXWVUTSRQP'), 'the next one in the row plays');
        console.log('ok   autoplay: the next video in the row, 5 s after the end');

        // Repeat (service 0.5.8, cap loop): the overlay's toggle and the menu's tell the service `loop` (it loops the video
        // itself: no ended, nothing fetched again), said again on each hello; its time back at 0 is no autoplay; an older
        // service: no Repeat
        const lastLoop = () => d.cmds('loop').slice(-1)[0];
        d.send({ ev: 'state', state: 'playing', id: 'ZYXWVUTSRQP' }); d.send({ ev: 'time', elapsed: 150000, total: 200000 });
        await sleep(100); disp.onPageFocus('ov:play'); await hu.loopFn();
        let r0 = d.cmds('loop').length;
        disp.pageTargets.find((t) => t.key === 'ov:repeat').run();
        assert.strictEqual(hu.ctx.settings.get('repeat'), true, 'Repeat on');
        await until(() => d.cmds('loop').length > r0, 2000, 'loop on sent');
        assert.deepStrictEqual(lastLoop(), { cmd: 'loop', on: true });
        hu.handlers.BTN_REPEAT();
        await until(() => lastLoop().on === false, 2000, 'the menu\'s Repeat: loop off');
        assert.strictEqual(hu.ctx.settings.get('repeat'), false);
        hu.handlers.BTN_REPEAT();
        await until(() => lastLoop().on === true, 2000, 'on again');
        r0 = d.cmds('loop').length;
        d.send({ ev: 'hello', service: '0.5.8', caps: ['loop'] });          // the service again (a reconnect)
        await until(() => d.cmds('loop').length > r0, 2000, 'loop said again on hello');
        assert.deepStrictEqual(lastLoop(), { cmd: 'loop', on: true });
        const p0 = d.cmds('play').length;
        d.send({ ev: 'time', elapsed: 0, total: 200000 });                   // the service looped it: playing at 0 again
        await sleep(300); await hu.loopFn();
        assert.strictEqual(d.cmds('play').length, p0, 'a loop is no play of the app\'s (no autoplay)');
        assert.ok(at(/^ov:play$/) && at(/^ov:repeat$/), 'still the player, Repeat lit: ' + disp.pageTargets.map((x) => x.key));
        d.send({ ev: 'hello', service: '0.5.4', caps: [] });                 // an older service: no Repeat
        await sleep(100); disp.onPageFocus('ov:play'); await hu.loopFn();
        assert.ok(!at(/^ov:repeat$/), 'no Repeat without the loop cap: ' + disp.pageTargets.map((x) => x.key));
        d.send({ ev: 'hello', service: '0.5.8', caps: ['loop'] });
        hu.handlers.BTN_REPEAT();
        await until(() => lastLoop().on === false, 2000, 'off for what follows');
        console.log('ok   Repeat (overlay, menu): loop sent to the service, again on each hello; its loop is no autoplay; hidden for an older service');

        // the side pane (service 0.5.9, caps comments, summary, ask): Comments and Ask in the top bar, each its own pane
        // right of the video (the picture narrower, the controls closer, Repeat left to the menu); comments as cards;
        // the knob scrolls it; Ask: YouTube's own on the account, else a Summarize question on the user's Gemini key
        // (asked only when tapped); Remove key; the pane stays open while driving
        d.send({ ev: 'hello', service: '0.5.9', caps: ['loop', 'comments', 'summary', 'ask', 'download'] });   // (download: the car's top bar, its fullest)
        d.send({ ev: 'gemini', set: false });
        d.send({ ev: 'auth', state: 'signed_out' });   // (no account, no key: the hint first)
        d.send({ ev: 'state', state: 'playing', id: 'ZYXWVUTSRQP' }); d.send({ ev: 'time', elapsed: 1000, total: 200000 });
        for (let k = 0; k < 10 && (!frame().vrect || !at(/^ov:notes$/) || !at(/^ov:ask$/)); k++) { await sleep(100); await hu.loopFn(); }
        disp.onPageFocus('ov:play'); await hu.loopFn();
        const full = frame().vrect;
        assert.ok(full, 'the picture in the player');
        assert.ok(at(/^ov:notes$/) && at(/^ov:ask$/), 'Comments and Ask in the top bar: ' + disp.pageTargets.map((x) => x.key));
        // the knob goes through the top bar as it reads, left to right (it went Back, Download, Comments, Ask, On phone)
        const rowOrder = () => { const top = disp.pageTargets.filter((t) => /^ov:/.test(t.key) && t.y + t.h / 2 < 120), ks = top.map((t) => t.key);
            assert.deepStrictEqual(ks, top.slice().sort((p, q) => p.x - q.x).map((t) => t.key), 'the top bar in the knob\'s order: ' + ks); return ks; };
        assert.deepStrictEqual(rowOrder(), ['ov:back', 'ov:ask', 'ov:notes', 'ov:dl', 'ov:learn']);
        at(/^ov:notes$/).run();
        const drawnUntil = async (fn, what) => { for (let k = 0; k < 20 && !fn(); k++) { await sleep(100); await hu.loopFn(); } assert.ok(fn(), what); };
        await drawnUntil(() => d.cmds('comments').length, 'comments asked');
        assert.deepStrictEqual(d.cmds('comments').slice(-1)[0], { cmd: 'comments', id: 'ZYXWVUTSRQP', sort: 'top' });
        const AVU = 'https://yt3.ggpht.com/ytc/kim=s88-c-k-c0x00ffffff-no-rj';
        const cms = (who) => Array.from({ length: 12 }, (_, i) => Object.assign({ a: i === 1 ? '@Kim' : '@' + who + i, t: 'Comment number ' + i + ' says something long enough to wrap onto a second line of the pane, maybe a third one too', l: i ? String(i) : '', r: i === 1 ? '2' : '', w: 'il y a 1 jour' },
            i === 1 ? { i: 'UgxKIM00001', p: AVU } : {}));
        d.send({ ev: 'comments', id: 'ZYXWVUTSRQP', sort: 'top', count: '2,4 k', items: cms('viewer') });
        await sleep(100); await drawn();
        assert.ok(texts.indexOf('Comments  2,4 k') >= 0 && texts.indexOf('@viewer0  ·  il y a 1 jour') >= 0 && texts.indexOf('1 likes') >= 0 && texts.indexOf('2 replies') >= 0 && texts.indexOf('V') >= 0 && texts.indexOf('K') >= 0, 'the comment cards: ' + texts.join('|'));
        assert.ok(texts.indexOf('@viewer11  ·  il y a 1 jour') < 0, 'the pane shows what fits');
        assert.ok(at(/^ov:sort:top$/) && at(/^ov:sort:new$/) && texts.indexOf('Top') >= 0 && texts.indexOf('Newest') >= 0, 'the two orders: ' + disp.pageTargets.map((x) => x.key));
        // the author's picture: asked for the card drawn, it replaces the initial
        await drawnUntil(() => d.cmds('avatar').length, 'its picture asked');
        assert.deepStrictEqual(d.cmds('avatar'), [{ cmd: 'avatar', u: AVU }], 'only the comment that has one');
        d.send({ ev: 'avatar', u: AVU, w: 64, h: 64, rgba: Buffer.alloc(64 * 64 * 4, 200).toString('base64') });
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('K') < 0 && texts.indexOf('V') >= 0, 'the picture, no initial: ' + texts.join('|'));
        // replies: a tap on a card that has some opens them under it, again closes them; a card with none does nothing
        at(/^ov:cm:0$/).run(); await sleep(50); await hu.loopFn();
        assert.strictEqual(d.cmds('replies').length, 0, 'no replies: nothing asked');
        at(/^ov:cm:1$/).run();
        await until(() => d.cmds('replies').length, 2000, 'its replies asked');
        assert.deepStrictEqual(d.cmds('replies')[0], { cmd: 'replies', id: 'ZYXWVUTSRQP', c: 'UgxKIM00001', sort: 'top' });
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('Loading replies...') >= 0, texts.join('|'));
        d.send({ ev: 'replies', id: 'ZYXWVUTSRQP', c: 'UgxKIM00001', items: [{ a: '@answer', t: 'A reply', l: '', r: '', w: '1 h' }] });
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('@answer  ·  1 h') >= 0 && texts.indexOf('A reply') >= 0 && at(/^ov:rp:1:0$/), 'the reply under it: ' + texts.join('|'));
        at(/^ov:cm:1$/).run(); await sleep(300); await drawn();
        assert.ok(texts.indexOf('A reply') < 0, 'tapped again: closed');
        // newest first: asked again in that order; the other order's late answer is not shown
        at(/^ov:sort:new$/).run();
        await until(() => d.cmds('comments').some((x) => x.sort === 'new'), 2000, 'Newest: asked');
        d.send({ ev: 'comments', id: 'ZYXWVUTSRQP', sort: 'top', count: '2,4 k', items: [{ a: '@late', t: 'late', l: '', r: '', w: '' }] });
        d.send({ ev: 'comments', id: 'ZYXWVUTSRQP', sort: 'new', count: '2,4 k', items: cms('recent') });
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('@recent0  ·  il y a 1 jour') >= 0 && texts.indexOf('late') < 0, 'the newest: ' + texts.join('|'));
        assert.strictEqual(d.cmds('summary').length + d.cmds('ask').length, 0, 'Comments: no Gemini asked');
        assert.ok(!at(/^ov:repeat$/) && at(/^ov:pane$/) && at(/^ov:pclose$/) && !at(/^ov:tab:/), 'the pane\'s keys, no tabs, no Repeat beside it: ' + disp.pageTargets.map((x) => x.key));
        const v = frame().vrect;
        assert.ok(v && v[0] + v[2] <= (1600 - 500) * disp.place.scale + 1 && v[2] < full[2], 'the picture left of the pane: ' + v + ' (was ' + full + ')');
        const px = (k) => { const t = at(new RegExp('^' + k + '$')); return [t.x, t.x + t.w]; }, pane = at(/^ov:pane$/);
        rowOrder();
        assert.ok(at(/^ov:dl$/) && px('ov:back')[1] + 200 <= px('ov:ask')[0], 'the top bar beside the pane: Back, room for the title, then Ask: ' + px('ov:back') + ' ' + px('ov:ask'));
        ['ov:close', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:ask', 'ov:notes'].forEach((k) => assert.ok(px(k)[1] <= pane.x, k + ' left of the pane'));
        [['ov:close', 'ov:rw'], ['ov:rw', 'ov:play'], ['ov:play', 'ov:ff'], ['ov:ff', 'ov:q'], ['ov:q', 'ov:zoom'], ['ov:ask', 'ov:notes']].forEach(([a1, b1]) => assert.ok(px(a1)[1] <= px(b1)[0], a1 + ' clear of ' + b1));
        // the knob: card after card, the ones below scrolled into view
        const turn = (n) => { const L = disp.ccuLast; disp._ccu({ frontRotaryEncoderOperation: ((L ? L.k : 0) + n) & 0xffff, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 }); };
        assert.ok(!(pane || {}).turn, 'the pane leaves the knob to its cards');
        disp.focusKey = 'tgt:ov:pclose';
        const cwalk = [];
        for (let k = 0; k < 12 && disp.focusKey !== 'tgt:ov:cm:5'; k++) { turn(1); cwalk.push(disp.focusKey); await sleep(30); await hu.loopFn(); }
        assert.deepStrictEqual(cwalk, ['tgt:ov:sort:top', 'tgt:ov:sort:new'].concat([0, 1, 2, 3, 4, 5].map((k) => 'tgt:ov:cm:' + k)), 'the orders, then every card');
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('@recent0  ·  il y a 1 jour') < 0 && texts.indexOf('@recent5  ·  il y a 1 jour') >= 0, 'the knob scrolls it: ' + texts.join('|'));
        for (let k = 0; k < 12; k++) { speedH({ speedVehicleCentreOfGravity: 0 }); await sleep(900); }   // (the speed signal stays fresh: parked; past the 10 s resume notice, which pins the overlay too)
        d.send({ ev: 'time', elapsed: 6000, total: 200000 }); await sleep(50);   // (a tick: the frame drawn again, as playing does)
        await drawn();
        assert.ok(at(/^ov:pane$/), 'the pane stays past the overlay\'s 4 s');
        // the controller's touchpad over the video (car test 29/11): two fingers scroll the pane (the player has no page
        // to scroll); one finger moves the pointer, drawn over the picture (the player has no kit header to carry it)
        { assert.ok(car.padH, 'the touchpad watched');
          const lift = () => car.padH({ statusSystemModeFrontSide: 3 });
          const firstShown = () => { const m = texts.map((t) => /^@recent(\d+) /.exec(t)).find(Boolean); return m ? +m[1] : -1; };
          const before = firstShown();   // (the frame just drawn above)
          for (let k = 0; k <= 10; k++) { const y = 300 - 200 * k / 10; car.padH({ statusSystemModeFrontSide: 3, touchCoordinatesX1FrontSide: 200, touchCoordinatesY1FrontSide: y, touchCcoordinatesX2FrontSide: 280, touchCoordinatesY2FrontSide: y + 4, touchCoordinatesZ1FrontSide: 0 }); }
          lift(); await sleep(100); await drawn();
          assert.ok(before >= 2 && firstShown() >= 0 && firstShown() < before, 'two fingers down on the pad: the pane went back up (' + before + ' -> ' + firstShown() + ')');
          let dots = 0; const od = disp._drawPtr;
          disp._drawPtr = function (c) { if (this.ptrShown()) dots++; return od.call(this, c); };
          disp.ptr = null;
          for (let k = 0; k <= 10; k++) { car.padH({ statusSystemModeFrontSide: 3, touchCoordinatesX1FrontSide: 200 + k * 10, touchCoordinatesY1FrontSide: 200, touchCoordinatesZ1FrontSide: 0 }); await sleep(20); }
          lift(); await sleep(100); await drawn();
          disp._drawPtr = od;
          assert.ok(disp.ptrShown() && dots > 0 && disp.app && disp.app.bare, 'one finger over the video: the pointer drawn over it (' + dots + ')');
          disp.ptr = null; }
        // Ask, signed out, no key: where to get one; nothing asked
        at(/^ov:ask$/).run(); await sleep(50); await drawn();
        assert.ok(texts.some((x) => /aistudio\.google\.com/.test(x)) && texts.indexOf('Gemini') >= 0, 'no key: where to get one: ' + texts.join('|'));
        assert.strictEqual(d.cmds('summary').length + d.cmds('ask').length, 0, 'signed out, no key: nothing asked');
        d.send({ ev: 'gemini', set: true });
        await sleep(300); await drawn();
        assert.ok(at(/^ov:chip:sum$/) && texts.indexOf('Summarize the video') >= 0, 'a key: its question: ' + texts.join('|'));
        assert.strictEqual(d.cmds('summary').length, 0, 'a key: still nothing asked until tapped (a paid ask)');
        at(/^ov:chip:sum$/).run();
        await drawnUntil(() => d.cmds('summary').length, 'Summarize tapped: asked');
        await sleep(300); await drawn();   // (a frame redraws at most every 250 ms when nothing changed)
        assert.ok(texts.indexOf('Gemini is watching the video...') >= 0 && !at(/^ov:chip:sum$/), texts.join('|'));
        d.send({ ev: 'summary', id: 'ZYXWVUTSRQP', text: 'A test video.\n- first point\n- second point' });
        await sleep(100); await drawn();
        assert.ok(texts.indexOf('A test video.') >= 0 && texts.indexOf('•  first point') >= 0, 'the summary: ' + texts.join('|'));
        d.send({ ev: 'summary', id: 'OTHERVIDEO1', text: 'late' });
        await sleep(50); await drawn();
        assert.ok(texts.indexOf('late') < 0, 'another video\'s late answer is not shown');
        at(/^ov:pkey$/).run(); await sleep(50); await drawn();
        assert.strictEqual(d.cmds('gemini_key').length, 0, 'one press: armed only');
        assert.ok(texts.indexOf('Press again to remove') >= 0, texts.join('|'));
        at(/^ov:pkey$/).run();
        await until(() => d.cmds('gemini_key').length, 2000, 'Remove key, pressed again');
        assert.deepStrictEqual(d.cmds('gemini_key').slice(-1)[0], { cmd: 'gemini_key', key: null });
        d.send({ ev: 'gemini', set: true });
        await drawnUntil(() => at(/^ov:chip:sum$/), 'the key again: its question back');
        at(/^ov:chip:sum$/).run();
        await drawnUntil(() => d.cmds('summary').length > 1, 'asked again');
        d.send({ ev: 'summary', id: 'ZYXWVUTSRQP', error: 'quota' });   // (an error stays: no ask again by itself)
        const s0 = d.cmds('summary').length;
        await sleep(300); await hu.loopFn(); await hu.loopFn();
        assert.strictEqual(d.cmds('summary').length, s0, 'an error is not asked again by itself');
        await drawnUntil(() => texts.join(' ').indexOf('no free quota') >= 0 || (texts.length = 0, false), 'the error shown');
        at(/^ov:chip:sum$/).run();
        await until(() => d.cmds('summary').length > s0, 2000, 'its question tapped again: asked again');
        d.send({ ev: 'state', state: 'playing', id: 'NEXTVIDEO01' });   // the next video on its own, the pane still open
        for (let k = 0; k < 8; k++) { await sleep(100); await hu.loopFn(); }
        assert.ok(!d.cmds('summary').some((x) => x.id === 'NEXTVIDEO01'), 'a new video is not summed up by itself (a paid ask)');
        d.send({ ev: 'state', state: 'playing', id: 'ZYXWVUTSRQP' });
        speedH({ speedVehicleCentreOfGravity: 50 * 64 });
        await sleep(300); await hu.loopFn();
        assert.ok(at(/^ov:pane$/), 'the pane stays open while driving');
        speedH({ speedVehicleCentreOfGravity: 0 });
        await sleep(300); await hu.loopFn();
        assert.ok(at(/^ov:pane$/), 'the pane stays open after parking');
        at(/^ov:pclose$/).run(); await sleep(50); await hu.loopFn();
        assert.ok(!at(/^ov:pane$/) && at(/^ov:repeat$/), 'closed: the full picture, Repeat back');
        // signed in: YouTube's own Ask (its words, its questions; an answer's moments seek, its videos play)
        d.send({ ev: 'gemini', set: false }); d.send({ ev: 'auth', state: 'signed_in' });
        d.send({ ev: 'state', state: 'playing', id: 'SIGNEDIN001' });
        await sleep(100); await hu.loopFn();
        at(/^ov:ask$/).run();
        await drawnUntil(() => d.cmds('ask').some((x) => x.id === 'SIGNEDIN001'), 'signed in: YouTube\'s questions asked');
        assert.strictEqual(d.cmds('summary').length, s0 + 1, 'nothing summed up by itself');
        d.send({ ev: 'ask', id: 'SIGNEDIN001', title: 'Posez des questions sur cette vidéo', note: 'Vérifiez les réponses de l\'IA.', foot: ['Demander à ', 'Gemini'], chips: ['Résume la vidéo', 'Recommande du contenu associé', 'Q3', 'Q4', 'Q5', 'Q6'] });
        await sleep(300); await drawn();
        assert.ok(['Posez des questions sur cette vidéo', 'Vérifiez les réponses de l\'IA.', 'Demander à ', 'Gemini', 'Résume la vidéo', 'Q5'].every((t) => texts.indexOf(t) >= 0) && texts.indexOf('Q6') < 0, 'YouTube\'s Ask, five questions: ' + texts.join('|'));
        at(/^ov:chip:0$/).run();
        await until(() => d.cmds('ask_chip').length, 2000, 'a question tapped');
        assert.deepStrictEqual(d.cmds('ask_chip').slice(-1)[0], { cmd: 'ask_chip', id: 'SIGNEDIN001', i: 0 });
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('Résume la vidéo') >= 0 && texts.indexOf('Gemini is watching the video...') >= 0 && !at(/^ov:chip:/), 'asked, waiting: ' + texts.join('|'));
        d.send({ ev: 'ask_answer', id: 'SIGNEDIN001', i: 0, blocks: [{ text: 'Intro.' }, { text: 'Point one', ts: '0:42', ms: 42000 }, { videos: [{ id: 'RELATEDVID1', title: 'Related video', channel: 'Chan', duration_s: 65 }] }], chips: ['Follow up?'] });
        await sleep(300); await drawn();
        assert.ok(['Intro.', '0:42', 'Point one', 'Related video', 'Chan', '1:05', 'Follow up?'].every((t) => texts.indexOf(t) >= 0), 'the answer: ' + texts.join('|'));
        await drawnUntil(() => d.cmds('thumb').some((x) => x.id === 'RELATEDVID1'), 'the video card\'s picture asked');
        d.send({ ev: 'ask_answer', id: 'SIGNEDIN001', error: 'busy' });   // (no turn waiting: ignored)
        at(/^ov:seek:\d+:42000$/).run();
        await until(() => d.cmds('seek').some((x) => x.ms === 42000), 2000, 'a moment tapped: there');
        at(/^ov:chip:0$/).run();
        await until(() => d.cmds('ask_chip').length > 1, 2000, 'a follow-up');
        const a0 = d.cmds('ask').length;
        d.send({ ev: 'ask_answer', id: 'SIGNEDIN001', error: 'stale' });
        await until(() => d.cmds('ask').length > a0, 2000, 'the service lost the questions: asked again');
        d.send({ ev: 'ask', id: 'SIGNEDIN001', title: 'T', note: '', foot: ['Demander à ', 'Gemini'], chips: ['Again?'] });
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('Point one') >= 0 && texts.indexOf('Again?') >= 0, 'the answers so far stay, the new questions under them: ' + texts.join('|'));
        const pv = d.cmds('play').length;
        at(/^ov:vid:\d+:RELATEDVID1$/).run();
        await until(() => d.cmds('play').length > pv, 2000, 'a suggested video tapped: played');
        assert.strictEqual(d.cmds('play').slice(-1)[0].id, 'RELATEDVID1');
        d.send({ ev: 'state', state: 'playing', id: 'RELATEDVID1' });
        await drawnUntil(() => d.cmds('ask').some((x) => x.id === 'RELATEDVID1'), 'the new video\'s questions (free: YouTube\'s)');
        // the controller alone: a question pressed keeps it on the pane (never Play); turning walks every moment, the
        // ones below scrolled into view, to the follow-up question at the end
        d.send({ ev: 'ask', id: 'RELATEDVID1', title: 'T', note: '', foot: ['Ask ', 'Gemini'], chips: ['A?'] });
        await sleep(300); await hu.loopFn();
        disp.onPageFocus('ov:chip:0'); disp.focusKey = 'tgt:ov:chip:0';
        at(/^ov:chip:0$/).run();
        await until(() => d.cmds('ask_chip').some((x) => x.id === 'RELATEDVID1'), 2000, 'pressed');
        await sleep(300); await hu.loopFn(); await hu.loopFn();
        await sleep(50);
        assert.strictEqual(disp.focusKey, 'tgt:ov:pane', 'its chip gone: the controller on the pane, not Play');
        d.send({ ev: 'ask_answer', id: 'RELATEDVID1', i: 0, blocks: Array.from({ length: 10 }, (_, k) => ({ text: 'Moment ' + k + ' with a sentence long enough to take two lines of the pane', ts: '0:' + (10 + k), ms: (10 + k) * 1000 })), chips: ['Last?'] });
        await sleep(300); await hu.loopFn();
        assert.ok(!at(/^ov:chip:0$/) && !(at(/^ov:pane$/) || {}).turn, 'the follow-up below the fold; the pane leaves the knob to its places: ' + disp.pageTargets.map((x) => x.key));
        disp.focusKey = 'tgt:ov:pclose';
        const walked = [];
        for (let k = 0; k < 20 && disp.focusKey !== 'tgt:ov:chip:0'; k++) { turn(1); walked.push(disp.focusKey); await sleep(30); await hu.loopFn(); }
        assert.strictEqual(disp.focusKey, 'tgt:ov:chip:0', 'turned to the follow-up: ' + walked.join(' '));
        assert.deepStrictEqual(walked.filter((x) => /seek/.test(x)).map((x) => x.split(':').pop()), Array.from({ length: 10 }, (_, k) => String((10 + k) * 1000)), 'every moment, in order');
        await sleep(300); await drawn();
        assert.ok(texts.indexOf('Last?') >= 0 && at(/^ov:chip:0$/), 'scrolled into view: ' + texts.join('|'));
        assert.ok(walked.indexOf('tgt:ov:pane') < 0, 'never stuck on the pane on the way');
        d.send({ ev: 'ask', id: 'RELATEDVID1', error: 'noask' });
        await sleep(300); await drawn();
        assert.ok(texts.join(' ').indexOf('YouTube does not offer a summary for this video') >= 0, texts.join('|'));
        d.send({ ev: 'auth', state: 'signed_in' });   // (said again, unchanged: the pane's Ask stays)
        await sleep(300); await drawn();
        assert.ok(texts.join(' ').indexOf('YouTube does not offer a summary for this video') >= 0 && d.cmds('ask').filter((x) => x.id === 'RELATEDVID1').length === 1, 'auth said again: nothing asked again');
        at(/^ov:ask$/).run(); await sleep(50); await hu.loopFn();
        assert.ok(!at(/^ov:pane$/), 'Ask pressed again: closed');
        // signed in, a video with no chapters: YouTube's Ask moments are its chapters (asked once, after 30 s); one
        // with chapters of its own is never asked
        d.send({ ev: 'state', state: 'playing', id: 'CHAPTERSVD1' }); d.send({ ev: 'extras', id: 'CHAPTERSVD1', chapters: [[0, 'Intro']], segments: [] });
        d.send({ ev: 'time', elapsed: 31000, total: 600000 });
        d.send({ ev: 'state', state: 'playing', id: 'MOMENTSVID1' }); d.send({ ev: 'time', elapsed: 5000, total: 600000 });
        await sleep(100); await hu.loopFn();
        assert.strictEqual(d.cmds('moments').length, 0, 'chapters of its own, or under 30 s: none asked');
        d.send({ ev: 'time', elapsed: 31000, total: 600000 });
        await sleep(100); await hu.loopFn();
        assert.strictEqual(d.cmds('moments').length, 0, 'its extras not in yet (chapters unknown): none asked');
        d.send({ ev: 'extras', id: 'MOMENTSVID1', chapters: [], segments: [] });
        d.send({ ev: 'time', elapsed: 31500, total: 600000 }); d.send({ ev: 'time', elapsed: 32000, total: 600000 });
        await until(() => d.cmds('moments').length, 2000, 'asked after 30 s');
        await sleep(100);
        assert.deepStrictEqual(d.cmds('moments'), [{ cmd: 'moments', id: 'MOMENTSVID1' }], 'once');
        d.send({ ev: 'moments', id: 'MOMENTSVID1', items: [{ ms: 30000, text: 'The first moment' }, { ms: 300000, text: 'Later on' }, { ms: -1, text: 'bad' }] });
        d.send({ ev: 'time', elapsed: 40000, total: 600000 });
        disp.onPageFocus('ov:play');
        await drawnUntil(() => texts.some((x) => x.indexOf('The first moment') >= 0) || (texts.length = 0, false), 'the moment playing shown as its chapter');
        rockerH({ operationPushButtonAudioAutomaticTuningSteeringWheel: 2 }); rockerH({ operationPushButtonAudioAutomaticTuningSteeringWheel: 0 });
        await sleep(80); await hu.loopFn();
        assert.ok(!d.cmds('seek').some((x) => x.ms === 300000), 'wheel next: not to the next Ask moment (highlights, not chapters)');
        d.send({ ev: 'extras', id: 'MOMENTSVID1', chapters: [], segments: [[50000, 60000, 'sponsor']] });
        d.send({ ev: 'time', elapsed: 41000, total: 600000 });
        await drawnUntil(() => texts.some((x) => x.indexOf('The first moment') >= 0) || (texts.length = 0, false), 'extras with no chapters: the moments stay');
        // (0.7.12) a computer's video and a web page's: nothing of YouTube - no Ask, Comments, Learn English (nor their pane,
        // open from the video before), a web video no Download; a YouTube one has them all again
        const ownTop = async (id) => {
            d.send({ ev: 'state', state: 'playing', id }); d.send({ ev: 'time', elapsed: 1000, total: 60000 });
            await sleep(100); await hu.loopFn();
            for (let k = 0; k < 10 && (at(/^ov:ask$/) || at(/^ov:pclose$/)); k++) { await sleep(100); await hu.loopFn(); }
            disp.onPageFocus('ov:play'); await hu.loopFn();
            assert.ok(!at(/^ov:pclose$/), id + ': no side pane');
            return rowOrder();
        };
        assert.deepStrictEqual(await ownTop('AbCdEfGh12_'), ['ov:back', 'ov:dl'], 'a computer\'s video: Download (to remove it) only');
        assert.deepStrictEqual(await ownTop('AbCdEfGh1__'), ['ov:back'], 'a web video: nothing but Back');
        d.send({ ev: 'state', state: 'playing', id: 'ZYXWVUTSRQP' });
        for (let k = 0; k < 10 && !at(/^ov:ask$/); k++) { await sleep(100); await hu.loopFn(); }
        assert.deepStrictEqual(rowOrder(), ['ov:back', 'ov:ask', 'ov:notes', 'ov:dl', 'ov:learn'], 'a YouTube video: all of them again');
        d.send({ ev: 'hello', service: '0.5.8', caps: ['loop'] });
        await sleep(100); await hu.loopFn();
        assert.ok(!at(/^ov:notes$/) && !at(/^ov:ask$/), 'an older service: no Comments, no Ask');
        console.log('ok   side pane: comment cards and Ask (YouTube\'s, else the user\'s key, asked on a tap) right of the video, scrolled by the knob, Remove key; none for a computer\'s or a web video');

        // Playlists: a playlist plays on past its grid's row of four; members-only videos left out (the setting's default)
        hu.handlers.BTN_PL();
        await until(() => d.cmds('playlists').length, 2000, 'Playlists asked');
        d.send({ ev: 'playlists', items: [{ id: 'PLtest000001', title: 'Six', count: 6, meta: ['Private'], thumb: 'plvideo0001' }] });
        let pt = null;
        for (let k = 0; k < 100 && !(pt = at(/^p:\d+:PLtest000001$/)); k++) { await sleep(20); await hu.loopFn(); }
        assert.ok(pt, 'the playlist tile: ' + disp.pageTargets.map((x) => x.key).slice(0, 10));
        pt.run();
        await until(() => d.cmds('playlist').length, 2000, 'its videos asked');
        assert.deepStrictEqual(d.cmds('playlist')[0], { cmd: 'playlist', id: 'PLtest000001' });
        const six = Array.from({ length: 6 }, (_, i) => ({ id: 'plvideo000' + (i + 1), title: 'Part ' + (i + 1), channel: 'C', duration_s: 60 }));
        six[1].members = true;
        d.send({ ev: 'playlist', id: 'PLtest000001', title: 'Six', items: six });
        let fifth = null;
        for (let k = 0; k < 100 && !(fifth = at(/^l:\d+:plvideo0005$/)); k++) { await sleep(20); await hu.loopFn(); }
        assert.ok(fifth, 'its videos: ' + disp.pageTargets.map((x) => x.key).slice(0, 10));
        assert.ok(!at(/^l:\d+:plvideo0002$/), 'the members-only one left out');
        await sleep(300); await drawn();   // (a frame redrawn: the app redraws a changed page, else every 250 ms)
        assert.ok(texts.indexOf('5 videos · 1 hidden') >= 0, 'and said so: ' + texts.slice(0, 12).join('|'));
        // shown: 1 3 4 5 | 6 - the 5th ends the first row; the 6th, on the next row, plays after it
        fifth.run();
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'plvideo0005', 2000, 'played');
        d.send({ ev: 'state', state: 'playing', id: 'plvideo0005' });
        d.send({ ev: 'state', state: 'ended', id: 'plvideo0005' });
        for (let k = 0; k < 40 && !d.cmds('play').some((x) => x.id === 'plvideo0006'); k++) { await sleep(200); await hu.loopFn(); }
        assert.ok(d.cmds('play').some((x) => x.id === 'plvideo0006'), 'the next one in the playlist plays, on the next row');
        console.log('ok   playlists: a playlist plays on past its row of four; members-only videos left out');

        // the steering wheel's skip rocker (SteeringWheelPushButton.statusSearchSwitch1: 2 up = next, 1 down = previous,
        // 0 released) in the playlist above (shown: 1 3 4 5 6; 5 was played, 6 came after it): a tap past the end does
        // nothing; previous within 3 s goes to the one before, later back to the start; next goes on again; the same value
        // again is one press, no signal nothing; held, it seeks; while browsing, a skip plays without showing the player
        assert.strictEqual(rockerIface, 'de.bmw.infotainment.controlelements.SteeringWheelPushButton/1', 'the rocker watched');
        const plays = () => d.cmds('play').map((x) => x.id);
        const rock = (v) => rockerH({ operationPushButtonAudioAutomaticTuningSteeringWheel: v });
        const wheel = async (b) => { rock(b === 'next' ? 2 : 1); rock(0); await sleep(80); await hu.loopFn(); };
        const on = async (id, ms) => { d.send({ ev: 'state', state: 'playing', id }); d.send({ ev: 'time', elapsed: ms, total: 60000 }); await sleep(60); };
        await on('plvideo0006', 1000);
        let n0 = plays().length;
        await wheel('next');
        assert.strictEqual(plays().length, n0, 'next at the end of the list: nothing');
        await wheel('prev');
        assert.deepStrictEqual(plays().slice(n0), ['plvideo0005'], 'previous within 3 s: the one before');
        await on('plvideo0005', 5000);
        const nSeek0 = d.cmds('seek').length;
        await wheel('prev');
        assert.deepStrictEqual(d.cmds('seek').slice(nSeek0), [{ cmd: 'seek', ms: 0 }], 'previous 5 s in: back to the start');
        await on('plvideo0005', 500);
        await wheel('prev');
        assert.deepStrictEqual(plays().slice(n0), ['plvideo0005', 'plvideo0004'], 'and again within 3 s: the one before that');
        await on('plvideo0004', 500);
        await wheel('next');
        // Until playback starts, the loading game owns the rocker.
        await on('plvideo0005', 500);
        await wheel('next');
        assert.deepStrictEqual(plays().slice(n0), ['plvideo0005', 'plvideo0004', 'plvideo0005', 'plvideo0006'], 'next, next: back through the list');
        // the player's -10 s / +10 s held: previous / next video (#18), with a finger and with the controller's press
        // (the kit's touch and controller paths); a quick tap still seeks
        const btn = (k) => disp.pageTargets.find((t) => t.key === k && t.w < 300);
        const show = async (k) => { disp.onPageFocus(k); await sleep(60); await hu.loopFn(); };   // (hidden, a press only wakes it)
        const mid = (t) => [t.x + t.w / 2, t.y + t.h / 2];
        const finger = async (k, ms) => { await show(k); const at = mid(btn(k)); disp._touch(1, ...at); await sleep(ms); await hu.loopFn(); disp._touch(3, ...at); await sleep(80); await hu.loopFn(); };
        const press = (pb) => disp._ccu({ frontRotaryEncoderOperation: 500, frontRotaryEncoderPushButton: pb, frontRotaryEncoderDeflection: 0 });
        await on('plvideo0006', 500);
        const nO = plays().length, sO = d.cmds('seek').length;
        await finger('ov:rw', 700);
        await on('plvideo0005', 500);
        disp.focusKey = 'tgt:ov:ff'; await show('ov:ff');
        press(1); await sleep(400); await hu.loopFn();
        assert.strictEqual(plays().length, nO + 1, 'the controller still pressed: nothing yet');
        await sleep(300); await hu.loopFn();
        press(0); await sleep(80); await hu.loopFn();
        assert.deepStrictEqual(plays().slice(nO), ['plvideo0005', 'plvideo0006'], 'held: previous (finger), then next (controller press)');
        assert.strictEqual(d.cmds('seek').length, sO, 'held: no seek');
        await on('plvideo0006', 20000);
        await finger('ov:rw', 100);
        await lastIs(d, { cmd: 'seek', ms: 10000 }, 'a quick tap: -10 s');
        disp.focusKey = 'tgt:ov:ff';
        press(1); await sleep(100); press(0); await sleep(80); await hu.loopFn();
        await lastIs(d, { cmd: 'seek', ms: 20000 }, 'a quick press of the controller: +10 s (from the -10 s)');
        assert.strictEqual(plays().length, nO + 2, 'quick ones: no other video');
        await on('plvideo0006', 500);
        const n1 = plays().length;
        rock('SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS'); rock('SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS'); rock('SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS'); rock(3); rock(0);
        await sleep(80); await hu.loopFn();
        assert.deepStrictEqual(plays().slice(n1), ['plvideo0005'], 'a quick press (enum names, the same value again): one step; no signal: nothing');
        await on('plvideo0005', 500);
        await wheel('next');
        // held: it seeks instead (after 600 ms, 10 s a step every 300 ms), one seek once let go, no skip; a "no signal"
        // in between does not end it; held back: as far back, never before the start
        await on('plvideo0006', 10000);
        const nP = plays().length, nS = d.cmds('seek').length;
        rock(2); await sleep(700); rock(3); await sleep(750); rock(0);    // steps at 600, 900, 1200 ms
        await sleep(500); await hu.loopFn();
        let sk = d.cmds('seek').slice(nS);
        assert.strictEqual(plays().length, nP, 'held: no skip');
        assert.ok(sk.length === 1 && sk[0].ms >= 30000 && sk[0].ms <= 50000, 'held next: one seek, 20-40 s on: ' + JSON.stringify(sk));
        await on('plvideo0006', sk[0].ms);
        rock(1); await sleep(1900); rock(0);                                  // 5 steps back: 50 s, past the start
        await sleep(500); await hu.loopFn();
        sk = d.cmds('seek').slice(nS + 1);
        assert.deepStrictEqual([plays().length, sk], [nP, [{ cmd: 'seek', ms: 0 }]], 'held previous: back to the start at most, no skip');
        await on('plvideo0006', 500);
        hu.handlers.BTN_HOME();                                        // browsing, the sound playing on
        await sleep(100); await hu.loopFn();
        await wheel('prev');
        assert.strictEqual(plays().slice(-1)[0], 'plvideo0005', 'while browsing: previous plays');
        await sleep(100); await hu.loopFn();
        assert.ok(disp.pageTargets.some((t) => /^rail:/.test(t.key)) && !disp.pageTargets.some((t) => t.key === 'ov:play'), 'and the page stays: ' + disp.pageTargets.map((t) => t.key).slice(0, 6));
        console.log('ok   steering wheel next / previous: a tap skips through the list (previous to the start after 3 s), held seeks, browsing stays');
    }
    // the wrong clock (the service skips the certificate dates): the warning once an app session over the page shown,
    // OK (or any page) closes it; the menu's info line says it while it lasts; nothing from a service that never says
    {
        const WARN = 'Security warning', tgt = (k) => disp.pageTargets.find((x) => x.key === k);
        const MSG = 'The head unit\'s clock is wrong (it says 2026-10-13). RideTube is skipping the certificate date check so videos still play. While the clock is wrong, the security of the app and of your car can be compromised. Set the car\'s date and time to fix it.';
        const infos = [], ut = hu.ui.text;
        hu.ui.text = function (n, t) { if (n === 'MAIN_INFO') infos.push(String(t)); return ut.apply(this, arguments); };
        hu.handlers.BTN_HOME();
        await drawn();
        assert.ok(texts.indexOf(WARN) < 0, 'a service that never said clock: no warning');
        if (own) disp.focusPage('rail:home');            // (the controller in use: WP12 checks it lands on OK)
        d.send({ ev: 'clock', clock: '2026-10-13' });
        await sleep(100); await drawn();
        assert.ok(texts.indexOf(WARN) >= 0, 'the warning: ' + texts.join('|'));
        const at = texts.indexOf(WARN) + 1;
        assert.strictEqual(texts.slice(at, at + 6).join(' ').slice(0, MSG.length), MSG, 'the whole disclaimer, wrapped');
        if (own) {
            assert.ok(tgt('clock:ok'), 'OK to dismiss: ' + keys());
            await sleep(10);
            assert.strictEqual(disp.focusKey, 'tgt:clock:ok', 'the controller on OK');
            assert.strictEqual(disp.onBack(false), true, 'pushed left: as OK');
        } else hu.handlers.BTN_SUBS();        // (the HMI's own screen: no OK drawn, any page goes on)
        await drawn();
        assert.ok(texts.indexOf(WARN) < 0, 'dismissed');
        if (own) assert.ok(tgt('rail:home'), 'back on the page it showed over: ' + keys());
        d.send({ ev: 'clock', clock: '2026-10-14' });
        await sleep(100); await drawn();
        hu.handlers.BTN_WL(); await drawn();
        assert.ok(texts.indexOf(WARN) < 0, 'once an app session');
        // (the stub never shows MAIN, whose 1 s refresh writes the line: Close, with nothing playing, writes it too)
        hu.handlers.BTN_CLOSE();
        assert.ok(infos.length && infos.slice(-1)[0].indexOf('Wrong clock (2026-10-14): security reduced · ') === 0, 'the info line: ' + infos.slice(-1));
        d.send({ ev: 'clock', clock: null });
        await sleep(100);
        hu.handlers.BTN_CLOSE();
        assert.ok(infos.slice(-1)[0].indexOf('Wrong clock') < 0, 'set right: the line goes: ' + infos.slice(-1));
        hu.ui.text = ut;
        console.log('ok   wrong clock: the warning once, OK closes it, the info line while it lasts, nothing from an older service');
    }
    // Send logs to the developer: the menu entry asks first (Send / Cancel), then the code; the error screen's second button
    {
        const ASK = 'Send RideTube\'s recent logs to the developer?', tgt = (k) => disp.pageTargets.find((x) => x.key === k);
        const sends = () => d.cmds('send_logs').length;
        const APP = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'apps', 'jap_ridetube', 'app.json'), 'utf8')).version;
        hu.handlers.BTN_LOGS();
        await drawn();
        assert.ok(texts.indexOf(ASK) >= 0 && texts.indexOf('Account details and the videos you watched are removed first.') >= 0, texts.join('|'));
        assert.strictEqual(sends(), 0, 'nothing sent before the confirm');
        if (own) {
            assert.ok(tgt('logs:send') && tgt('logs:cancel'), 'Send and Cancel: ' + keys());
            tgt('logs:cancel').run();
            await drawn();
            assert.ok(texts.indexOf(ASK) < 0 && sends() === 0, 'Cancel: back, nothing sent');
            hu.handlers.BTN_LOGS();
            await drawn();
            hu.handlers.BTN_LOGS();             // the menu entry again where Send is drawn: still just the question
            await sleep(50);
            assert.strictEqual(sends(), 0, 'the menu entry pressed twice does not skip Send / Cancel');
            disp.onPageFocus('logs:send'); disp.onScroll(100);   // the controller on Send, a turn: no throw
            await drawn();
            tgt('logs:send').run();
        } else hu.handlers.BTN_LOGS();          // (the HMI's own screen: the menu entry again)
        await until(() => sends() === 1, 2000, 'send_logs sent');
        assert.deepStrictEqual(d.cmds('send_logs')[0], { cmd: 'send_logs', app: APP }, 'with the app\'s version');
        await drawn();
        assert.ok(texts.indexOf('Sending...') >= 0, texts.join('|'));
        d.send({ ev: 'logs_sent', id: 'ABC123' });
        await sleep(100); await drawn();
        assert.ok(texts.indexOf('Sent. Add this code to your GitHub issue:') >= 0 && texts.indexOf('ABC123') >= 0, texts.join('|'));
        // an error from the service: its sentence; an older service: says so, and no playback error from it
        hu.handlers.BTN_LOGS();
        if (own) { await drawn(); tgt('logs:send').run(); } else hu.handlers.BTN_LOGS();
        await until(() => sends() === 2, 2000, 'second report');
        d.send({ ev: 'logs_error', msg: 'busy' });
        await sleep(100); await drawn();
        assert.ok(texts.indexOf('Too many reports right now - try again later') >= 0, texts.join('|'));
        if (own) { tgt('logs:send').run(); await until(() => sends() === 3, 2000, 'Try again sends again'); } else { hu.handlers.BTN_LOGS(); hu.handlers.BTN_LOGS(); await until(() => sends() === 3, 2000, 'again'); }
        d.send({ ev: 'error', msg: 'unknown cmd send_logs' });
        await sleep(100); await drawn();
        assert.ok(texts.indexOf('Sending logs needs a newer jap-ridetube-d tool on the car') >= 0, texts.join('|'));
        if (own) {
            // the player's error screen: Send logs beside Try again opens the same page
            d.send({ ev: 'state', state: 'error', id: 'lib1' });
            d.send({ ev: 'error', msg: 'fetch: audio failed at 99 %' });
            hu.handlers.BTN_NOW();
            await sleep(100); await drawn();
            assert.ok(tgt('ov:play') && tgt('ov:logs') && texts.indexOf('Send logs') >= 0 && texts.indexOf('Try again') >= 0, 'Try again and Send logs: ' + keys());
            tgt('ov:logs').run();
            await drawn();
            assert.ok(texts.indexOf(ASK) >= 0 && tgt('logs:send'), 'the logs page asks');
            tgt('logs:cancel').run();
            await drawn();
            assert.ok(tgt('ov:logs'), 'Cancel: back on the error screen');
            d.send({ ev: 'state', state: 'idle' });
        }
        console.log('ok   send logs: asked first, Cancel sends nothing, Sending..., the code; the service\'s errors; the error screen\'s button');
    }
    if (own) await wp5Frames({ hu, d, disp, keys, drawn, texts, wp5, rock: (v) => rockerH({ operationPushButtonAudioAutomaticTuningSteeringWheel: v }), speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    else console.log('skip WP5 frames (the stub does not run the screen)');
    if (own) await wp9Frames({ hu, d, disp, drawn, texts, rects, speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    if (own) { disp.gpu.touch = false; disp._place(); await hu.loopFn(); await wp9Hmi({ d, hu, disp }); disp.gpu.touch = true; disp._place(); await hu.loopFn(); }
    if (own) await wp7Frames({ hu, d, disp, drawn, texts, file, hmiLang, speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    if (own) await wp10Frames({ hu, d, disp, drawn, texts, wp5, speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    if (own) await wp12Frames({ hu, d, disp, car, speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    if (own) await offlineFrames({ hu, d, disp, drawn, texts });
    if (own) await browserFrames({ hu, d, disp, drawn, texts, file, speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    if (own) await raceFrames({ hu, d, disp, drawn, texts, file, rock: (v) => rockerH({ operationPushButtonAudioAutomaticTuningSteeringWheel: v }), speed: (v) => speedH({ speedVehicleCentreOfGravity: v }) });
    if (own) {
        d.send({ ev: 'hello', service: '0.5.16', caps: ['remote', 'voice', 'learn', 'dictionary', 'practice', 'phrases'] });
        d.send({ ev: 'gemini', set: true });
        d.send({ ev: 'state', state: 'playing', id: 'TESTVIDEO01', title: 'Dictionary test' });
        d.send({ ev: 'time', elapsed: 1000, total: 100000 });
        await sleep(100);
        hu.handlers.BTN_NOW();
        await drawn();
        disp.pageTargets.find((t) => t.key === 'ov:learn').run();
        await drawn();
        await lastIs(d, { cmd: 'learn', id: 'TESTVIDEO01', start: 0 }, 'Learn English loads the current window');
        d.send({ ev: 'learn', id: 'TESTVIDEO01', start: 0, english: [{ start: 0, end: 20000, text: 'Take the train.' }], russian: [] });
        await sleep(100); await drawn();
        await sleep(4200); await drawn();
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:play').w > 800, 'Learn English hides the video controls after the overlay timeout');
        assert.ok(disp.pageTargets.some((t) => t.key === 'ov:pclose'), 'the subtitle pane remains open when video controls hide');
        disp.pageTargets.find((t) => /^ov:word:train:/.test(t.key)).run();
        await lastIs(d, { cmd: 'dictionary', request: 1, word: 'train', context: 'Take the train.' }, 'word translation uses subtitle context');
        d.send({ ev: 'dictionary', request: 1, word: 'train', text: 'поезд' });
        await sleep(100); await drawn();
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(hu.ctx.dataDir, 'english-dictionary.json'), 'utf8')), [{ word: 'train', text: 'поезд' }]);
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:play').w > 800, 'selecting a word keeps the video clear');
        const tap = (k) => disp.pageTargets.find((t) => t.key === k).run();
        const wheel = (dir) => { rockerH(dir); rockerH(0); };
        tap('ov:phrases');
        await until(() => d.cmds('phrases').length, 1500, 'phrase mode enabled');
        const phrase = d.cmds('phrases').slice(-1)[0];
        d.send(Object.assign({}, phrase, { ev: 'phrases', start: 200, end: 3900, text: 'Take the train.', russian: 'Сядьте на поезд.', index: 0, count: 2, held: true }));
        d.send({ ev: 'state', state: 'paused', id: 'TESTVIDEO01' });
        d.send({ ev: 'time', elapsed: 4000, total: 100000 });
        await sleep(100); await drawn();
        assert.ok(texts.includes('Сядьте на поезд.'), 'translation stays visible during the phrase pause');
        const playCount = d.cmds('play').length;
        wheel(1); await lastIs(d, Object.assign({}, phrase, { action: 'prev' }), 'left replays a phrase');
        wheel(2); await lastIs(d, Object.assign({}, phrase, { action: 'next' }), 'right requests the next phrase');
        assert.strictEqual(d.cmds('play').length, playCount, 'phrase buttons never skip videos');
        tap('ov:phrases');
        await lastIs(d, Object.assign({}, phrase, { action: 'off' }), 'toggle restores ordinary playback');
        d.send({ ev: 'state', state: 'playing', id: 'TESTVIDEO01' }); await sleep(100); await drawn();
        disp.pageTargets.find((t) => t.key === 'ov:play').run();
        await drawn();
        assert.ok(disp.pageTargets.find((t) => t.key === 'ov:play').w < 300, 'tapping the video restores the overlay');
        disp.pageTargets.find((t) => t.key === 'ov:back').run();
        await drawn();
        disp.pageTargets.find((t) => t.key === 'rail:english').run();
        await drawn();
        assert.ok(texts.includes('train') && texts.includes('поезд'), 'English shows the saved pair');
        tap('english:practice'); await drawn(); tap('practice:start');
        await until(() => d.cmds('practice').length, 2000, 'start quiz');
        const round = d.cmds('practice').slice(-1)[0].round;
        d.send({ ev: 'practice', round, stage: 'ready' }); await sleep(100); await drawn();
        wheel(2); await lastIs(d, { cmd: 'practice', action: 'record', round }, 'right requests a spoken answer');
        d.send({ ev: 'practice', round, stage: 'result', correct: true, heard: 'поезд' }); await sleep(100); await drawn();
        wheel(1); await lastIs(d, { cmd: 'practice', action: 'repeat', round }, 'left repeats feedback');
        wheel(2); await drawn();
        assert.ok(texts.includes('Верно 1 из 1'), 'quiz score');
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(hu.ctx.dataDir, 'english-dictionary.json')))[0].known, true);
        console.log('ok   dictionary: select a subtitle word, save translation and open English');
    }
    if (own) {
        // 0.7.7: the phone bridge (cap bridge, service 0.5.18) and voice search on the car's own microphone (cap voice_car)
        const nB = d.cmds('bridge').length;
        d.send({ ev: 'hello', service: '0.5.18', caps: ['remote', 'voice', 'bridge', 'voice_car', 'loop'] });
        await until(() => d.cmds('bridge').length > nB, 2000, 'hello with cap bridge: the setting told');
        assert.deepStrictEqual(d.cmds('bridge').slice(-1)[0], { cmd: 'bridge', on: true }, 'Phone control over the internet: on by default');
        d.send({ ev: 'bridge', on: true, online: true, phones: 1, url: 'https://crmka.ecom-course.online/tools/mgu-youtube/' });
        await until(() => d.cmds('bridge_state').length, 2000, 'the app\'s part of the state sent');
        const s0 = d.cmds('bridge_state').slice(-1)[0].s;
        assert.ok(s0.screen && typeof s0.screen.mode === 'string' && s0.opts && s0.opts.quality && Array.isArray(s0.queue), 'screen, queue, switches: ' + JSON.stringify(s0));
        // a video picked on the phone plays here, the phone's list after it
        const items = ['PHONEVID001', 'PHONEVID002', 'PHONEVID003'].map((id) => ({ id, title: 'T ' + id, channel: 'C' }));
        d.send({ ev: 'bridge_do', do: 'play', id: 'PHONEVID001', items });
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'PHONEVID001', 2000, 'played from the phone');
        assert.deepStrictEqual(d.cmds('play').slice(-1)[0].next.map((x) => x.id), ['PHONEVID002', 'PHONEVID003'], 'the list after it plays next');
        d.send({ ev: 'state', state: 'playing', id: 'PHONEVID001', title: 'T PHONEVID001' });
        d.send({ ev: 'time', elapsed: 1000, total: 100000 });
        await sleep(100); await drawn();
        await until(() => d.cmds('bridge_state').slice(-1)[0].s.queue.length === 2, 2000, 'the phone sees what plays next');
        d.send({ ev: 'bridge_do', do: 'pause' });
        await lastIs(d, { cmd: 'pause' }, 'paused from the phone');
        d.send({ ev: 'bridge_do', do: 'audio_only', on: true });
        await lastIs(d, { cmd: 'video', on: false }, 'Audio only from the phone: no picture asked');
        await until(() => d.cmds('bridge_state').slice(-1)[0].s.opts.audio_only === true, 2000, 'the phone sees Audio only');
        d.send({ ev: 'bridge_do', do: 'audio_only', on: false });
        await lastIs(d, { cmd: 'video', on: true }, 'the picture again');
        d.send({ ev: 'bridge_do', do: 'next' });
        await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'PHONEVID002', 2000, 'Next from the phone');
        d.send({ ev: 'bridge_do', do: 'nonsense' });
        hu.ctx.settings.set('phone_bridge', false);
        await lastIs(d, { cmd: 'bridge', on: false }, 'the setting off: told at once');
        hu.ctx.settings.set('phone_bridge', true);
        await lastIs(d, { cmd: 'bridge', on: true }, 'and on again');
        // the Search page's Voice search: the car's microphone; the words heard are searched
        d.send({ ev: 'state', state: 'idle' });
        hu.handlers.BTN_RESULTS();
        await sleep(100); await drawn();
        const vt = disp.pageTargets.find((t) => /::voice$/.test(t.key));
        assert.ok(vt, 'the Voice search tile: ' + disp.pageTargets.map((t) => t.key).join(' '));
        // (0.7.20) never the car's own microphone: the tile says the phone's, opens the phone page, and nothing records
        assert.ok(texts.indexOf('Use the microphone on your phone') >= 0 && texts.indexOf('Speak into the car microphone') < 0, 'it says the phone\'s microphone: ' + texts.join('|'));
        vt.run();
        await sleep(150); await drawn();
        assert.strictEqual(d.cmds('voice_listen').length, 0, 'the car does not record');
        assert.ok(!disp.pageTargets.some((t) => /::voice$/.test(t.key)), 'the phone page shows instead: ' + disp.pageTargets.map((t) => t.key).join(' '));
        hu.handlers.BTN_RESULTS(); await sleep(100); await drawn();
        // the phone page: the server's address and its QR code
        hu.handlers.BTN_REMOTE();
        await sleep(100); await drawn();
        assert.ok(texts.indexOf('crmka.ecom-course.online/tools/mgu-youtube/') >= 0 && texts.indexOf('Phone connected') >= 0, 'the phone page: the address, connected: ' + texts.join('|'));
        assert.ok(disp.pageTargets.some((t) => t.key === 'remote:bridge') && disp.pageTargets.some((t) => t.key === 'remote:toggle'), 'Turn off and the Wi-Fi remote');
        disp.pageTargets.find((t) => t.key === 'remote:bridge').run();
        await lastIs(d, { cmd: 'bridge', on: false }, 'Turn off: the setting and the service');
        assert.strictEqual(hu.ctx.settings.get('phone_bridge'), false);
        hu.ctx.settings.set('phone_bridge', true);
        console.log('ok   phone bridge: the setting told, the snapshot, play / pause / next / Audio only from the phone; voice search on the car; the phone page');
    }
    if (own) {
        // 0.7.7: Home, Subscriptions and Watch later kept on the car (feeds.json) after a full answer; gone at sign-out
        const kept = path.join(hu.ctx.dataDir, 'feeds.json');
        d.send({ ev: 'auth', state: 'signed_in' });
        d.send({ ev: 'feed', which: 'home', items: [{ id: 'KEPTVIDEO01', title: 'Kept', channel: 'K', duration_s: 60 }] });
        await until(() => fs.existsSync(kept), 5000, 'feeds.json written');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(kept, 'utf8')).home.items.map((x) => x.id), ['KEPTVIDEO01'], 'Home kept');
        assert.strictEqual(fs.statSync(kept).mode & 0o777, 0o600, 'only the app reads it');
        d.send({ ev: 'auth', state: 'signed_out' });
        await until(() => !fs.existsSync(kept), 2000, 'signed out: feeds.json gone');
        console.log('ok   feeds kept on the car after a full answer, gone at sign-out');
    }
    Recorder.prototype.text = ot; Recorder.prototype.fillRect = of;
    d.server.close();
}

function extrasModel() {
    const m = new Model(() => true);
    m.onMsg({ ev: 'positions', items: [{ id: 'AAAAAAAAAAA', ms: 60000, total: 600000, done: false, title: 'Half' }, { id: 'BBBBBBBBBBB', ms: 590000, total: 600000, done: true, title: 'Seen' },
        { id: 'CCCCCCCCCCC', ms: 5000, total: 600000, done: false, title: 'Barely' }, { id: 'bad' }] });
    assert.deepStrictEqual(m.resume.map((r) => r.id), ['AAAAAAAAAAA'], 'Continue watching: started, not finished');
    assert.deepStrictEqual(Object.keys(m.pos).sort(), ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC'], 'every position for the bars');
    assert.ok(m._known('AAAAAAAAAAA'), 'its thumb can be asked');
    m.onMsg({ ev: 'state', state: 'playing', id: 'AAAAAAAAAAA', title: 'Half' });
    m.onMsg({ ev: 'extras', id: 'AAAAAAAAAAA', chapters: [[0, 'Intro'], [30000, 'Main'], 'x'], segments: [[10000, 20000, 'sponsor'], [5, 1]] });
    assert.strictEqual(m.extras.chapters.length, 2); assert.strictEqual(m.extras.segments.length, 1);
    m.onMsg({ ev: 'time', elapsed: 31000, total: 600000 });
    assert.strictEqual(m.chapter(), 'Main');
    m.onMsg({ ev: 'skipped', category: 'sponsor', ms: 10000 });
    assert.strictEqual(m.toast.text, 'Skipped sponsor · 0:10');
    m.onMsg({ ev: 'state', state: 'preparing', id: 'DDDDDDDDDDD' });
    m.onMsg({ ev: 'retry', id: 'DDDDDDDDDDD', n: 2, msg: 'boom' });
    assert.strictEqual(m.retry, 2, 'the network lost: trying again (2)');
    m.onMsg({ ev: 'state', state: 'playing', id: 'DDDDDDDDDDD' });
    assert.strictEqual(m.retry, 0, 'playing: no more retry note');
    console.log('ok   extras: Continue watching, positions, chapters, the skipped toast');
}

// the log report's states: one at a time, the service's answers, an older service, no answer, the service gone
function logsModel() {
    const sent = [];
    let up = true;
    const m = new Model((o) => { if (!up) return false; sent.push(o); return true; });
    m.connected = true;
    m.askLogs(); assert.deepStrictEqual(m.logs, { state: 'confirm' });
    m.dropLogs(); assert.strictEqual(m.logs, null);
    assert.ok(m.sendLogs('0.3.12')); assert.deepStrictEqual(sent.pop(), { cmd: 'send_logs', app: '0.3.12' });
    assert.ok(!m.sendLogs('0.3.12') && !sent.length, 'one at a time');
    m.askLogs(); m.dropLogs(); assert.strictEqual(m.logs.state, 'sending', 'not dropped while on its way');
    m.onMsg({ ev: 'logs_sent', id: 'ABC123' }); assert.deepStrictEqual(m.logs, { state: 'sent', code: 'ABC123' });
    m.onMsg({ ev: 'logs_sent', id: 'XYZ999' }); assert.strictEqual(m.logs.code, 'ABC123', 'an answer nobody waits for: ignored');
    [['closed', 'closed'], ['busy', 'busy'], ['offline', 'offline'], ['failed', 'failed'], ['<raw relay text>', 'failed']].forEach(([msg, want]) => {
        m.sendLogs('0.3.12'); m.onMsg({ ev: 'logs_error', msg }); assert.deepStrictEqual(m.logs, { state: 'error', msg: want }, msg);
    });
    m.sendLogs('0.3.12'); m.onMsg({ ev: 'logs_sent', id: '<b>x</b>' }); assert.deepStrictEqual(m.logs, { state: 'error', msg: 'failed' }, 'an odd code is not shown');
    m.sendLogs('0.3.12'); m.onMsg({ ev: 'error', msg: 'unknown cmd send_logs' });
    assert.deepStrictEqual([m.logs.msg, m.error], ['old', null], 'an older service: said on the page, not a playback error');
    m.sendLogs('0.3.12');
    assert.ok(!m.checkLogs(Date.now() + 1000, 45000) && m.checkLogs(Date.now() + 46000, 45000) && m.logs.msg === 'failed', 'no answer in 45 s: failed');
    m.sendLogs('0.3.12'); m.setConnected(false); assert.deepStrictEqual(m.logs, { state: 'error', msg: 'failed' }, 'the service gone');
    up = false; assert.ok(!m.sendLogs('0.3.12') && m.logs.msg === 'failed', 'not connected: not sent');
    console.log('ok   log report states: one at a time, closed / busy / offline / failed, an older service, no answer');
}

function channelSearch() {
    const m = new Model(() => true);
    m.auth.state = 'signed_in';
    m.loadChannels();
    m.onMsg({ ev: 'channels', items: [{ id: 'UCdemo000000000000000001', title: 'Demo Detailing', handle: '@demo_detailing' },
        { id: 'UCdemo000000000000000002', title: 'Élise Atelier', handle: '@eliseatelier' }, { id: 'UCdemo000000000000000003', title: 'Arcadia', handle: '@arcadia' }, { id: 'bad', title: 'x' }] });
    const ids = (q) => m.findChannels(q).map((c) => c.title);
    assert.deepStrictEqual(ids(''), ['Demo Detailing', 'Élise Atelier', 'Arcadia'], 'all, a bad id dropped');
    assert.deepStrictEqual(ids('e'), ['Élise Atelier'], 'one letter: names starting with it, accents aside');
    assert.deepStrictEqual(ids('A'), ['Arcadia'], 'case aside');
    assert.deepStrictEqual(ids('atelier'), ['Élise Atelier'], 'a word: names holding it');
    assert.deepStrictEqual(ids('ar'), ['Arcadia'], 'two letters: held, not only at the start');
    assert.deepStrictEqual(ids('demo_d'), ['Demo Detailing'], 'the @handle too');
    console.log('ok   channel search: a letter = the names starting with it, a word = the names (or handles) holding it');
}

// ======== WP0 foundations: hello and the caps
async function helloCaps() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-hello-'));
    const sock = path.join(dir, 'ctl.sock');
    const d = await fakeDaemon(sock);
    const ctl = new Ctl(sock, quiet);
    const m = new Model((o) => ctl.send(o), { app: '0.4.0', lang: 'zh', region: 'CN' });
    ctl.on('up', () => m.setConnected(true)).on('down', () => m.setConnected(false)).on('msg', (x) => m.onMsg(x));
    ctl.connect();
    await until(() => d.cmds('hello').length, 2000, 'hello on connect');
    assert.deepStrictEqual(d.got.map((x) => x.cmd).slice(0, 4), ['hello', 'status', 'auth_status', 'positions'], 'hello first (an old service answers it unknown and goes on)');
    assert.deepStrictEqual(d.cmds('hello')[0], { cmd: 'hello', app: '0.4.0', lang: 'zh', region: 'CN' });
    // an old service: unknown cmd hello = no caps, not an error, a search in flight goes on
    assert.ok(m.search('old service'));
    d.send({ ev: 'error', msg: 'unknown cmd hello' });
    await sleep(50);
    assert.deepStrictEqual([m.caps, m.error, m.searching, m.can('related')], [[], null, true, false], 'old service: no caps, nothing shown');
    // a 0.4.0 service: the caps it lists (strings only); a frozen command it has not built is not an error on screen
    d.send({ ev: 'hello', service: '0.4.0', caps: ['related', 'hist', 7, null] });
    await until(() => m.caps.length, 2000, 'caps');
    assert.deepStrictEqual(m.caps, ['related', 'hist']);
    assert.ok(m.can('related') && m.can('hist') && !m.can('health'));
    d.send({ ev: 'error', cmd: 'health', msg: 'not implemented health' });
    await sleep(50);
    assert.deepStrictEqual([m.error, m.searching], [null, true], 'not implemented: nothing shown');
    // a later package's event reaches its ev_<name> method; an event nobody handles changes nothing
    const rev = m.rev, got = [];
    m.ev_related = (x) => got.push(x.id);
    d.send({ ev: 'related', id: 'abcdefghijk', items: [] });
    d.send({ ev: 'nobody' });
    await until(() => got.length, 2000, 'ev_related');
    await sleep(50);
    assert.deepStrictEqual([got, m.rev], [['abcdefghijk'], rev + 1], 'handled once, one change');
    // the wrong clock: hello's clock (a date only), clock events after it; an old service or one with the clock right: none
    assert.strictEqual(m.clock, null, 'no clock from a 0.4.0 hello without it');
    d.send({ ev: 'hello', service: '0.4.0', caps: ['related', 'hist'], clock: '2026-10-13' });
    await until(() => m.clock, 2000, 'hello clock');
    assert.deepStrictEqual([m.clock, m.caps], ['2026-10-13', ['related', 'hist']]);
    for (const [x, want] of [['2026-10-14', '2026-10-14'], [null, null], ['2026-10-15', '2026-10-15'], ['<b>bad</b>', null], [20261013, null]]) {
        d.send({ ev: 'clock', clock: x });
        await until(() => m.clock === want, 2000, 'clock ' + x);
    }
    d.send({ ev: 'clock', clock: '2026-10-13' });
    await until(() => m.clock, 2000, 'clock again');
    d.conn.destroy();
    await until(() => !m.connected, 2000, 'down');
    assert.deepStrictEqual(m.caps, [], 'the service gone: no caps until it says again');
    assert.strictEqual(m.clock, null, 'nor a clock');
    ctl.close();
    d.server.close();
    console.log('ok   hello: sent on connect with the build language; an old service = no caps; caps gate; ev_<name> hook');
}

// ======== WP5 app 0.4.0: History, the health check, watch-next, the wheel's next, the resume notice, lists and Shorts
function wp5Model() {
    const sent = [];
    const m = new Model((o) => { sent.push(o); return true; });
    m.connected = true; m.auth.state = 'signed_in';
    // old service: nothing new is asked
    assert.ok(!m.loadRelated('AAAAAAAAAAA') && !m.runHealth() && !sent.length, 'no caps: no related, no health');
    m.onMsg({ ev: 'hello', service: '0.4.0', caps: ['related', 'health', 'hist'] });
    // lists: 100 a feed or a playlist, 100 results
    const n = (k) => Array.from({ length: k }, (_, i) => ({ id: ('v' + i + 'xxxxxxxxxx').slice(0, 11) }));
    m.feed('hist'); assert.deepStrictEqual(sent.pop(), { cmd: 'feed', which: 'hist' }, 'History is a feed');
    m.onMsg({ ev: 'feed', which: 'hist', items: n(130) }); assert.strictEqual(m.feeds.hist.items.length, 100, 'History: at most 100');
    m.q = 'q'; m.onMsg({ ev: 'results', q: 'q', items: n(130) }); assert.strictEqual(m.results.length, 100, 'results: at most 100');
    // a playlist (and Watch later): at most 1000 (service 0.4.3 reads its pages, #17); its first page comes
    // first (partial: still loading, not asked again), then the whole list
    m.openPlaylist('PLaaaaaaaaaa'); m.onMsg({ ev: 'playlist', id: 'PLaaaaaaaaaa', items: n(15), partial: true });
    assert.deepStrictEqual([m.plist.items.length, m.plist.loading, m.openPlaylist('PLaaaaaaaaaa')], [15, true, false], 'the first page: shown, still loading');
    m.onMsg({ ev: 'playlist', id: 'PLaaaaaaaaaa', items: n(1100) });
    assert.deepStrictEqual([m.plist.items.length, m.plist.loading], [1000, false], 'a playlist: at most 1000');
    m.feed('wl'); sent.pop(); m.onMsg({ ev: 'feed', which: 'wl', items: n(15), shelves: [], partial: true });
    assert.deepStrictEqual([m.feeds.wl.items.length, m.feeds.wl.loading, m.feed('wl')], [15, true, false], 'Watch later\'s first page: still loading');
    m.onMsg({ ev: 'feed', which: 'wl', items: n(1100), shelves: [] }); assert.deepStrictEqual([m.feeds.wl.items.length, m.feeds.wl.loading], [1000, false], 'Watch later: at most 1000');
    m.onMsg({ ev: 'feed', which: 'hist', items: [{ id: 'SHORT000001', short: true }] }); assert.strictEqual(m.feeds.hist.items[0].short, true, 'short:true kept (main.js filters)');
    const shorts = n(120).map((r) => Object.assign({ short: true }, r));
    m.onMsg({ ev: 'feed', which: 'hist', items: shorts.slice(0, 90).concat(n(5)) });
    assert.deepStrictEqual([m.feeds.hist.items.length, m.feeds.hist.items.filter((r) => !r.short).length], [95, 5], 'Shorts never push videos past the cap');
    m.onMsg({ ev: 'feed', which: 'hist', items: shorts.concat(n(130)) });
    assert.deepStrictEqual([m.feeds.hist.items.filter((r) => r.short).length, m.feeds.hist.items.filter((r) => !r.short).length], [100, 100], 'at most 100 of each');
    // related: asked once per id, another id's late answer ignored, its videos known; an error ends it; no answer in 15 s
    let told = 0;
    m.onRelated = () => told++;
    assert.ok(m.loadRelated('AAAAAAAAAAA') && !m.loadRelated('AAAAAAAAAAA') && !m.loadRelated('bad'), 'asked once, a bad id never');
    assert.deepStrictEqual(sent.pop(), { cmd: 'related', id: 'AAAAAAAAAAA' });
    m.onMsg({ ev: 'related', id: 'ZZZZZZZZZZZ', items: [{ id: 'XXXXXXXXXXX' }] });
    assert.ok(m.related.loading && !told, "another video's answer ignored");
    m.onMsg({ ev: 'related', id: 'AAAAAAAAAAA', items: [{ id: 'RRRRRRRRRRR', title: 'Next' }, { bad: 1 }] });
    assert.deepStrictEqual([m.related.loading, m.related.items.map((x) => x.id), told, !!m.item('RRRRRRRRRRR')], [false, ['RRRRRRRRRRR'], 1, true], 'its videos, told once, known');
    m.loadRelated('BBBBBBBBBBB'); m.onMsg({ ev: 'related', id: 'BBBBBBBBBBB', error: 'feed offline' });
    assert.deepStrictEqual([m.related.error, m.error], ['feed offline', null], 'an error is the list\'s, not playback\'s');
    m.loadRelated('CCCCCCCCCCC');
    assert.ok(!m.checkFeeds(Date.now() + 1000, 15000) && m.checkFeeds(Date.now() + 16000, 15000) && /No answer/.test(m.related.error), 'no answer in 15 s');
    // health: rows as they come (a key again replaces its row), done; one run at a time; a minute per row
    assert.ok(m.runHealth() && !m.runHealth(), 'one run at a time');
    assert.deepStrictEqual(sent.pop(), { cmd: 'health' });
    m.onMsg({ ev: 'health', key: 'dns', ok: true, text: 'ok' }); m.onMsg({ ev: 'health', key: 'tls', ok: false, text: 'timeout' });
    m.onMsg({ ev: 'health', key: 'dns', ok: false, text: 'no answer' }); m.onMsg({ ev: 'health', ok: true });
    assert.ok(!m.checkFeeds(Date.now() + 30000, 15000) && m.health.loading, 'a slow check: still waiting at 30 s');
    m.onMsg({ ev: 'health', done: true });
    assert.deepStrictEqual([m.health.loading, m.health.items], [false, [{ key: 'dns', ok: false, text: 'no answer' }, { key: 'tls', ok: false, text: 'timeout' }]], 'two rows, done');
    m.onMsg({ ev: 'health', key: 'late', ok: true, text: '' }); assert.strictEqual(m.health.items.length, 2, 'a row after done: ignored');
    m.runHealth(); assert.ok(m.checkFeeds(Date.now() + 61000, 15000) && /No answer/.test(m.health.error), 'no row for a minute: an error');
    // the resume notice: a fresh play whose first tick is past 10 s; not a quality change's restart; Start over seeks to 0
    m.play('RRRRRRRRRRR', '1x1', false);
    m.onMsg({ ev: 'state', state: 'playing', id: 'RRRRRRRRRRR' }); m.onMsg({ ev: 'time', elapsed: 754000, total: 1200000 });
    const now = Date.now(), r = m.resumedNow(now);
    assert.ok(r && r.ms === 754000 && r.until - now <= 10000 && r.until - now > 9000 && !m.resumedNow(now + 10100), 'resumed at 12:34, shown 10 s');
    m.startOver(); assert.deepStrictEqual([sent.pop(), m.resumedNow(now)], [{ cmd: 'seek', ms: 0 }, null], 'Start over: seek 0, the notice gone');
    m.quality('480'); m.onMsg({ ev: 'state', state: 'preparing', id: 'RRRRRRRRRRR' }); m.onMsg({ ev: 'state', state: 'playing', id: 'RRRRRRRRRRR' });
    m.onMsg({ ev: 'time', elapsed: 300000, total: 1200000 });
    assert.strictEqual(m.resumedNow(Date.now()), null, 'a quality change goes on from where it was: no notice');
    m.play('AAAAAAAAAAA', '1x1', false); m.onMsg({ ev: 'state', state: 'playing', id: 'AAAAAAAAAAA' }); m.onMsg({ ev: 'time', elapsed: 900, total: 60000 });
    m.onMsg({ ev: 'time', elapsed: 20000, total: 60000 });
    assert.strictEqual(m.resumedNow(Date.now()), null, 'from the start: no notice (later ticks never count)');
    console.log('ok   WP5 model: 100-item lists, related once per id, health rows, the resume notice');
}

// before the app starts: what the menu entries are told (visible), the speller (ctx.app read only by spell)
function wp5Spies(hu) {
    const o = { visible: [], spells: 0 };
    const v = hu.ui.visible;
    hu.ui.visible = (n, on) => { if (/^BTN_(HIST|HEALTH)$/.test(n)) o.visible.push([n, on]); return v(n, on); };
    Object.defineProperty(hu.ctx, 'app', { configurable: true, get() { o.spells++; return { usecase: null }; } });
    return o;
}

async function wp5Frames(x) {
    const { hu, d, disp, keys, drawn, texts, wp5, rock, speed } = x;
    const tgt = (k) => disp.pageTargets.find((t) => (k instanceof RegExp ? k.test(t.key) : t.key === k));
    const plays = () => d.cmds('play').map((p) => p.id);
    const railOk = () => {
        const r = disp.pageTargets.filter((t) => /^rail:/.test(t.key));
        r.forEach((t, i) => { if (i) assert.ok(r[i - 1].y + r[i - 1].h <= t.y + 1, 'rail targets do not overlap: ' + JSON.stringify(r.map((q) => [q.key, q.y, q.h]))); });
        return r.map((t) => t.key);
    };
    const parked = () => speed(0);
    const wheel = async () => { rock(2); rock(0); await sleep(80); };
    // an old service (no hello answer): no rail entry, the menu entries hidden, their handlers send nothing
    d.send({ ev: 'state', state: 'idle' });
    hu.handlers.BTN_HOME();
    await sleep(100); await drawn();
    assert.ok(railOk().indexOf('rail:hist') < 0, 'old service: no History on the rail');
    assert.deepStrictEqual(wp5.visible.filter((v) => v[1]), [], 'old service: the menu entries never shown');
    assert.ok(wp5.visible.some((v) => v[0] === 'BTN_HIST') && wp5.visible.some((v) => v[0] === 'BTN_HEALTH'), 'and hidden: ' + JSON.stringify(wp5.visible));
    hu.handlers.BTN_HIST(); hu.handlers.BTN_HEALTH();
    await sleep(100);
    assert.deepStrictEqual([d.cmds('feed').filter((f) => f.which === 'hist').length, d.cmds('health').length, d.cmds('related').length], [0, 0, 0], 'old service: nothing new asked');
    console.log('ok   WP5 old service: no History, no Health check, nothing new asked');
    // a 0.4.0 service
    d.send({ ev: 'hello', service: '0.4.0', caps: ['health', 'related', 'hist'] });
    await sleep(100); await drawn();
    assert.deepStrictEqual(wp5.visible.slice(-2), [['BTN_HIST', true], ['BTN_HEALTH', true]], 'the menu entries shown');
    assert.deepStrictEqual(railOk(), ['rail:search', 'rail:home', 'rail:hist'], 'History on the rail');
    // History: a feed page; a Short hidden unless the setting shows them
    tgt('rail:hist').run();
    await until(() => d.cmds('feed').slice(-1)[0].which === 'hist', 2000, 'History asked');
    d.send({ ev: 'feed', which: 'hist', items: [{ id: 'HIST0000001', title: 'Watched one', channel: 'C', duration_s: 60 }, { id: 'SHORT000001', title: 'A short', channel: 'C', duration_s: 30, short: true },
        { id: 'HIST0000002', title: 'Watched two', channel: 'C', duration_s: 60 }] });
    await sleep(100); await drawn();
    assert.ok(tgt(/^h:0:HIST0000001$/) && tgt(/^h:0:HIST0000002$/) && !tgt(/SHORT000001/), 'History tiles, the Short left out: ' + keys());
    assert.ok(texts.indexOf('History') >= 0, 'titled History: ' + texts.slice(0, 12).join('|'));
    hu.ctx.settings.set('shorts', true);
    await sleep(300); await drawn();                       // (a setting redraws within 250 ms)
    assert.ok(tgt(/^h:0:SHORT000001$/), 'Show Shorts on: the Short shows');
    hu.ctx.settings.set('shorts', false);
    console.log('ok   WP5 History page (rail), Shorts only with the setting');
    // a live tile (live:true): a red LIVE tag where the length goes; a tap or a rest on it asks nothing, a note says why
    {
        const { Recorder } = require(path.join(hu.kitDir, 'record'));
        const rr = [], orr = Recorder.prototype.roundRect;
        Recorder.prototype.roundRect = function (x, y, w, h, r, c) { rr.push(c); return orr.apply(this, arguments); };
        d.send({ ev: 'feed', which: 'hist', items: [{ id: 'HIST0000001', title: 'Watched one', channel: 'C', duration_s: 60 }, { id: 'LIVE0000001', title: 'On air', channel: 'C', duration_s: null, live: true }] });
        await sleep(100); rr.length = 0; await drawn();
        assert.ok(texts.indexOf('LIVE') >= 0 && rr.indexOf('#cc0000') >= 0, 'the red LIVE tag: ' + texts.slice(0, 12).join('|'));
        assert.ok(texts.indexOf('1:00') >= 0, 'the other tile keeps its length');
        const nPlay = d.cmds('play').length, nPre = d.cmds('prefetch').length;
        disp.onPageFocus('h:0:LIVE0000001');
        await sleep(1300);
        tgt(/^h:0:LIVE0000001$/).run();
        await sleep(100); await drawn();
        assert.deepStrictEqual([d.cmds('play').length, d.cmds('prefetch').length], [nPlay, nPre], 'no play, no prefetch for a live video');
        assert.ok(texts.indexOf("Live videos can't be played yet") >= 0 && tgt(/^h:0:LIVE0000001$/), 'the note, the page stays: ' + texts.join('|'));
        tgt(/^h:0:HIST0000001$/).run();
        await until(() => d.cmds('play').length === nPlay + 1, 2000, 'a normal tile still plays');
        d.send({ ev: 'state', state: 'idle' });
        hu.handlers.BTN_LIST();
        Recorder.prototype.roundRect = orr;
        console.log('ok   live tile: red LIVE tag, a tap shows the note and asks nothing');
    }
    // the health check: run on opening, rows as they come, Run again
    hu.handlers.BTN_HEALTH();
    await until(() => d.cmds('health').length === 1, 2000, 'health asked');
    await drawn();
    assert.ok(texts.indexOf('Checking...') >= 0 && !tgt('health:run'), 'checking: ' + texts.join('|'));
    // (WP4's keys, in the order the probes end; shown in the service's order; "unknown" is not a failure)
    const HK = ['service', 'node', 'node22', 'python', 'ytdlp', 'uid', 'lease', 'dns', 'tls', 'free', 'audio', 'socket'];
    d.send({ ev: 'health', key: 'socket', ok: false, text: 'lock state unknown' });
    d.send({ ev: 'health', key: 'tls', ok: false, text: 'not checked: timeout' });
    HK.filter((k) => k !== 'socket' && k !== 'tls').reverse().forEach((k) => d.send({ ev: 'health', key: k, ok: true, text: k + ' fine' }));
    d.send({ ev: 'health', done: true });
    await sleep(100); await drawn();
    ['Health check', '1 check failed', 'not checked: timeout', 'lock state unknown', 'Run again'].forEach((t) => assert.ok(texts.indexOf(t) >= 0, t + ': ' + texts.join('|')));
    assert.deepStrictEqual(texts.filter((t) => HK.indexOf(t) >= 0), HK, 'all 12 rows drawn, in the service\'s order');
    tgt('health:run').run();
    await until(() => d.cmds('health').length === 2, 2000, 'Run again asks again');
    d.send({ ev: 'health', done: true });
    console.log('ok   WP5 health check page: rows ok / failed, Run again');
    // the resume notice: a video the service resumes at 12:34; Start over goes back to 0
    const q = d.cmds('search').slice(-1)[0].q;
    d.send({ ev: 'positions', items: [{ id: 'RESUME00001', ms: 754000, total: 1200000, done: false, title: 'Lecture' }] });
    d.send({ ev: 'results', q, items: [{ id: 'RESUME00001', title: 'Lecture', channel: 'C', duration_s: 1200 }] });
    await sleep(100);
    hu.handlers.BTN_RESULTS(); await drawn();
    tgt(/^r:\d+:RESUME00001$/).run();
    await until(() => plays().slice(-1)[0] === 'RESUME00001', 2000, 'played');
    parked();
    d.send({ ev: 'state', state: 'playing', id: 'RESUME00001', title: 'Lecture' }); d.send({ ev: 'time', elapsed: 754000, total: 1200000 });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Resumed at 12:34') >= 0 && texts.indexOf('Start over') >= 0 && tgt('ov:resume') && tgt('ov:startover'), 'two buttons: ' + keys());
    const n0 = d.cmds('seek').length;
    tgt('ov:resume').run();
    await drawn();
    assert.ok(!tgt('ov:resume') && !tgt('ov:startover'), 'Resumed at: the notice goes');
    assert.strictEqual(d.cmds('seek').length, n0, 'and it plays on from 12:34');
    d.send({ ev: 'state', state: 'idle' }); await sleep(50);
    hu.handlers.BTN_RESULTS(); await drawn();
    tgt(/^r:\d+:RESUME00001$/).run();
    await until(() => plays().filter((x) => x === 'RESUME00001').length === 2, 2000, 'played again');
    d.send({ ev: 'state', state: 'playing', id: 'RESUME00001', title: 'Lecture' }); d.send({ ev: 'time', elapsed: 754000, total: 1200000 });
    await sleep(100); await drawn();
    tgt('ov:startover').run();
    await lastIs(d, { cmd: 'seek', ms: 0 }, 'Start over seeks to 0');
    await drawn();
    assert.ok(!tgt('ov:resume') && !tgt('ov:startover'), 'and the notice goes');
    console.log('ok   WP5 resume notice: two buttons, Resumed at 12:34 plays on, Start over seeks to 0');
    // the wheel's next, first match wins: an asked segment; the list's next; the next chapter; the first related video
    d.send({ ev: 'results', q, items: [{ id: 'WHEEL000001', title: 'One', channel: 'C', duration_s: 600 }, { id: 'WHEEL000002', title: 'Two', channel: 'C', duration_s: 600 }] });
    await sleep(100);
    hu.handlers.BTN_RESULTS(); await drawn();
    tgt(/^r:\d+:WHEEL000001$/).run();
    await until(() => plays().slice(-1)[0] === 'WHEEL000001', 2000, 'played');
    const on = async (id, ms, extras) => { parked(); d.send({ ev: 'state', state: 'playing', id }); d.send({ ev: 'time', elapsed: ms, total: 600000 }); if (extras) d.send(Object.assign({ ev: 'extras', id }, extras)); await sleep(80); await drawn(); };
    await on('WHEEL000001', 20000, { chapters: [[0, 'A'], [300000, 'B']], segments: [[10000, 60000, 'outro']] });
    let nP = plays().length, nS = d.cmds('seek').length;
    await wheel();
    assert.deepStrictEqual([plays().length, d.cmds('seek').slice(nS)], [nP, [{ cmd: 'seek', ms: 60000 }]], 'in an asked segment (end cards): skipped, before the list and the chapter');
    await on('WHEEL000001', 61000, { chapters: [[0, 'A'], [300000, 'B']], segments: [] });
    await wheel();
    assert.deepStrictEqual(plays().slice(nP), ['WHEEL000002'], 'a video in the list: it plays, before the next chapter');
    await on('WHEEL000002', 40000, { chapters: [[0, 'A'], [90000, 'B']], segments: [] });
    nP = plays().length; nS = d.cmds('seek').length;
    await wheel();
    assert.deepStrictEqual([plays().length, d.cmds('seek').slice(nS)], [nP, [{ cmd: 'seek', ms: 90000 }]], 'the list done: the next chapter');
    await on('WHEEL000002', 95000);
    await wheel();
    await lastIs(d, { cmd: 'related', id: 'WHEEL000002' }, 'no later chapter: related asked');
    assert.strictEqual(plays().length, nP, 'nothing played before it comes');
    d.send({ ev: 'related', id: 'WHEEL000002', items: [{ id: 'WHEEL000002', title: 'Itself' }, { id: 'WHEEL000001', title: 'Just played' }, { id: 'SHORT000002', title: 'Short', short: true }, { id: 'RELATED0001', title: 'Related', channel: 'R' }] });
    await until(() => plays().length > nP, 2000, 'the related video plays when it comes (no frame needed)');
    assert.deepStrictEqual(plays().slice(nP), ['RELATED0001'], 'the first worth playing: not itself, not the one before, not a Short');
    console.log('ok   WP5 steering wheel next: segment, list, chapter, related - first match wins');
    // watch-next: a video ends with the list done -> related asked, its first video after 5 s
    await on('RELATED0001', 1000);
    hu.handlers.BTN_HOME(); await sleep(50); await drawn();     // browsing while it plays: History and Playing fit
    assert.deepStrictEqual(railOk().slice(-2), ['rail:hist', 'rail:player'], 'the rail with History and Playing');
    tgt('rail:player').run(); await drawn();
    d.send({ ev: 'state', state: 'ended', id: 'RELATED0001' });
    await sleep(80); await drawn();
    await lastIs(d, { cmd: 'related', id: 'RELATED0001' }, 'the list ends: related asked');
    d.send({ ev: 'related', id: 'RELATED0001', items: [{ id: 'WHEEL000002', title: 'Seen' }, { id: 'RELNEXT0001', title: 'Watch next' }] });
    await sleep(100); await drawn();
    assert.ok(texts.some((t) => /^Up next in \d s: Watch next$/.test(t)), 'up next shown: ' + texts.join('|'));
    nP = plays().length;
    for (let k = 0; k < 40 && plays().length === nP; k++) { await sleep(200); await hu.loopFn(); }
    assert.deepStrictEqual(plays().slice(nP), ['RELNEXT0001'], 'and it plays after 5 s');
    console.log('ok   WP5 watch-next: the list done, the first related video plays after 5 s');
    // nothing new opens the speller while moving (or at all)
    speed(50 * 64);
    const sp = wp5.spells;
    d.send({ ev: 'state', state: 'playing', id: 'RELNEXT0001' }); d.send({ ev: 'time', elapsed: 1000, total: 600000 });
    hu.handlers.BTN_HIST(); await drawn(); hu.handlers.BTN_HEALTH(); await drawn();
    d.send({ ev: 'health', done: true }); await sleep(50); await drawn();
    tgt('health:run').run(); d.send({ ev: 'health', done: true });
    tgt('rail:hist').run(); await drawn();
    await wheel(); await sleep(100);
    assert.strictEqual(wp5.spells, sp, 'no text entry opened while moving');
    d.send({ ev: 'state', state: 'idle' }); parked();
    console.log('ok   WP5 nothing new opens text entry while moving');
}

// ======== WP7 Language: the Language setting switches the whole app at run time
// ======== WP9 phone remote: the menu entry (cap remote), the page off / waiting / on with its QR code, phone actions
const HEX = '0123456789abcdef0123456789abcdef';
async function wp9Frames(x) {
    const { hu, d, disp, drawn, texts, rects, speed } = x;
    const tgt = (k) => disp.pageTargets.find((t) => t.key === k);
    const vis = [], v = hu.ui.visible, opens = [], op = hu.ui.open;
    hu.ui.visible = function (n, on) { if (n === 'BTN_REMOTE') vis.push(on); return v.apply(hu.ui, arguments); };
    hu.ui.open = function (n) { opens.push(n); return op.apply(hu.ui, arguments); };
    // a service without the cap: the entry hidden, its handler sends nothing
    d.send({ ev: 'hello', service: '0.4.0', caps: ['health', 'related', 'hist'] });
    await sleep(100); await drawn();
    hu.handlers.BTN_REMOTE();
    await sleep(100);
    assert.deepStrictEqual([d.cmds('remote').length, vis.filter(Boolean).length], [0, 0], 'no cap: hidden, nothing asked');
    // a 0.5.0 service: shown; opening the page asks the state; off: Turn on, no code
    const nAsk = d.cmds('remote').length;
    d.send({ ev: 'hello', service: '0.5.0', caps: ['health', 'related', 'hist', 'remote'] });
    await sleep(100); await drawn();
    assert.strictEqual(vis.slice(-1)[0], true, 'the entry shown');
    assert.deepStrictEqual(d.cmds('remote').slice(nAsk), [{ cmd: 'remote' }], 'hello: the state asked (a new connection may find it on)');
    hu.handlers.BTN_REMOTE();
    await lastIs(d, { cmd: 'remote' }, 'the page asks the state');
    d.send({ ev: 'remote', on: false, url: null, expires: 0 });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Phone remote') >= 0 && texts.indexOf('Switched off') >= 0 && tgt('remote:toggle'), 'off: ' + texts.join('|'));
    assert.ok(!rects.some((r) => r.c === '#ffffff' && r.w === r.h && r.w > 200), 'no code while off');
    // Turn on: asked once, waiting; on with the hotspot's address: the QR code of the URL (the token only in the code)
    tgt('remote:toggle').run();
    await lastIs(d, { cmd: 'remote', on: true, lang: 'en' }, 'Turn on, the page in the app\'s language');
    await drawn();
    assert.ok(texts.indexOf('Please wait...') >= 0 && !tgt('remote:toggle'), 'asking: no second press: ' + texts.join('|') + ' ' + !!tgt('remote:toggle'));
    d.send({ ev: 'remote', on: true, url: null, expires: 3600 });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Waiting for the car\'s Wi-Fi hotspot') >= 0 && tgt('remote:toggle'), 'no hotspot address yet: ' + texts.join('|'));
    for (const addr of ['172.16.222.97', '255.255.255.255']) {   // (the longest address: 61 bytes, still a QR code)
        d.send({ ev: 'remote', on: true, url: 'http://' + addr + ':8471/#' + HEX, expires: 3600 });
        await sleep(100); await drawn();
        // the code as big as the page allows: 9 to 12 px modules
        const n = require('../runtime/qr').encode('http://' + addr + ':8471/#' + HEX).length;
        const sq = rects.find((r) => r.c === '#ffffff' && r.w === r.h && r.w % (n + 8) === 0 && r.w / (n + 8) >= 9 && r.w / (n + 8) <= 12);
        assert.ok(sq, addr + ': the QR code, 9 to 12 px modules');
        assert.ok(rects.filter((r) => r.c === '#000000' && r.h === sq.w / (n + 8)).length > 100, 'its dark modules');
        assert.ok(texts.indexOf('Address ' + addr + ':8471 · turns off by itself in 60 min') >= 0, texts.join('|'));
        assert.ok(!texts.some((t) => t.indexOf(HEX) >= 0), 'the token is never written out');
    }
    assert.ok(texts.indexOf('2. Scan this code with its camera') >= 0 && tgt('remote:toggle'), 'the steps, Turn off');
    // phone actions while on: a video plays as a tap would (the player shows); a search shows its results; neither
    // brings the app to the front; a bad id, or anything while off, does nothing
    const nOpen = opens.length, nPlay = d.cmds('play').length, nSearch = d.cmds('search').length, nOut = d.cmds('sign_out').length;
    d.send({ ev: 'remote_do', do: 'play', id: 'PHONE000001' });
    await until(() => d.cmds('play').length === nPlay + 1, 2000, 'the phone\'s video asked');
    assert.strictEqual(d.cmds('play').slice(-1)[0].id, 'PHONE000001');
    await drawn();
    assert.ok(tgt('ov:back'), 'the player shows');
    d.send({ ev: 'remote_do', do: 'search', q: ' News ' });   // (already the latest recent search: the later frames keep theirs)
    await until(() => d.cmds('search').length === nSearch + 1, 2000, 'the phone\'s search asked');
    assert.strictEqual(d.cmds('search').slice(-1)[0].q, 'News', 'trimmed');
    await drawn();
    assert.ok(!tgt('remote:toggle') && !rects.some((r) => r.c === '#ffffff' && r.w > 200 && r.w === r.h), 'the results show, not the code');
    d.send({ ev: 'remote_do', do: 'play', id: 'bad' });
    d.send({ ev: 'remote_do', do: 'sign_out' });
    d.send({ ev: 'remote_do', do: 'search', q: 'x'.repeat(201) });
    await sleep(150);
    assert.deepStrictEqual([d.cmds('play').length, d.cmds('search').length, d.cmds('sign_out').length, opens.length], [nPlay + 1, nSearch + 1, nOut, nOpen], 'bad actions dropped, the app not brought forward');
    // driving: a phone video uses the same player as a tap
    speed(50 * 64);
    d.send({ ev: 'remote_do', do: 'play', id: 'PHONE000003' });
    await until(() => d.cmds('play').some((p) => p.id === 'PHONE000003'), 2000, 'the phone\'s video asked while driving');
    d.send({ ev: 'state', state: 'playing', id: 'PHONE000003' }); d.send({ ev: 'time', elapsed: 1000, total: 600000 });
    await sleep(100); await drawn();
    await lastIs(d, { cmd: 'video', on: true }, 'a phone video started while driving requests the picture');
    speed(0);
    // Turn off; then a phone action is ignored; an error says why it could not be turned on
    d.send({ ev: 'state', state: 'idle' });
    hu.handlers.BTN_REMOTE();
    await sleep(100); await drawn();
    tgt('remote:toggle').run();
    await lastIs(d, { cmd: 'remote', on: false, lang: 'en' }, 'Turn off');
    d.send({ ev: 'remote', on: false, url: null, expires: 0, error: 'the control socket is open to every app' });
    d.send({ ev: 'remote_do', do: 'play', id: 'PHONE000002' });
    await sleep(150); await drawn();
    assert.ok(!d.cmds('play').some((p) => p.id === 'PHONE000002'), 'off: phone actions ignored');
    assert.ok(texts.indexOf('Could not turn it on: the control socket is open to every app') >= 0, texts.join('|'));
    hu.ui.visible = v; hu.ui.open = op;
    console.log('ok   WP9 phone remote page: hidden without the cap, off / waiting / on with the QR code, phone play and search as a tap, off');
}

// where the HMI runs the screen: the menu entry is the only switch (the page shown, pressed again: on / off)
async function wp9Hmi({ d, hu, disp }) {
    assert.ok(!disp.own(), 'the HMI runs the screen');
    hu.handlers.BTN_LIST();   // another page first: the first press only opens the remote page
    await sleep(50);
    d.send({ ev: 'hello', service: '0.5.0', caps: ['health', 'related', 'hist', 'remote'] });
    await sleep(100);
    hu.handlers.BTN_REMOTE();
    await lastIs(d, { cmd: 'remote' }, 'the page asks the state');
    d.send({ ev: 'remote', on: false, url: null, expires: 0 });
    await sleep(100);
    hu.handlers.BTN_REMOTE();
    await lastIs(d, { cmd: 'remote', on: true, lang: 'en' }, 'pressed again: on');
    d.send({ ev: 'remote', on: true, url: 'http://172.16.222.97:8471/#' + HEX, expires: 3600 });
    await sleep(100);
    hu.handlers.BTN_REMOTE();
    await lastIs(d, { cmd: 'remote', on: false, lang: 'en' }, 'and again: off');
    d.send({ ev: 'remote', on: false, url: null, expires: 0 });
    await sleep(50);
    console.log('ok   WP9 phone remote where the HMI runs the screen: the menu entry asks the state, then on, then off');
}

async function wp7Frames(x) {
    const { hu, d, disp, drawn, texts, file, hmiLang, speed } = x;
    const tgt = (k) => disp.pageTargets.find((t) => t.key === k);
    const set = hu.ctx.settings, ver = require('../../apps/jap_ridetube/app.json').version;
    speed(0);
    d.send({ ev: 'state', state: 'idle' });
    d.send({ ev: 'auth', state: 'signed_in' });
    hu.handlers.BTN_HOME(); await sleep(300); await drawn();      // (an unchanged page redraws after 250 ms)
    // a settings write puts Home back at the top in the stub (the WP9 HMI pass leaves it scrolled): settle that first
    set.set('zz_settle', 1); await sleep(300); await drawn();
    const before = texts.slice(), size0 = fs.statSync(file).size;
    // English chosen: the same as Auto in the stub (no HMI language there): nothing changes, no second hello
    const nHello = d.cmds('hello').length;
    set.set('language', 'en'); await sleep(300); await drawn();
    assert.deepStrictEqual([texts, d.cmds('hello').length], [before, nHello], 'English chosen: the same page, no hello');
    // Русский: hello again with ru / RU before the page's feed is asked again; the drawn page in Russian
    const n0 = d.got.length, hmi = {}, ot = hu.ui.text;
    hu.ui.text = (n, t) => { hmi[n] = t; return ot.apply(hu.ui, arguments); };
    set.set('language', 'ru');
    await until(() => d.cmds('hello').length > nHello, 2000, 'hello again');
    assert.deepStrictEqual(d.cmds('hello').slice(-1)[0], { cmd: 'hello', app: ver, lang: 'ru', region: 'GB' }, 'hello: ru, the country still the car\'s (en_GB)');
    // Home was on its way (asked in English): its answer comes, then Home is asked again in Russian
    await sleep(50);
    assert.ok(!d.got.slice(n0).some((m) => m.cmd === 'feed'), 'not asked twice while on its way');
    d.send({ ev: 'feed', which: 'home', items: [] });
    await until(() => d.got.slice(n0).some((m) => m.cmd === 'feed' && m.which === 'home'), 2000, 'Home asked again');
    const after = d.got.slice(n0).map((m) => m.cmd);
    assert.ok(after.indexOf('hello') < after.indexOf('feed'), 'hello first, then the feed: ' + after);
    const RU_FEED = [{ id: 'RUSVIDEO001', title: 'Новости дня', channel: 'Первый канал', duration_s: 300, meta: ['3 тыс. просмотров'] }];
    ['home', 'subs', 'wl', 'hist'].forEach((w) => d.send({ ev: 'feed', which: w, items: RU_FEED }));
    // every page: no English word of the catalog left (names and the fake service's own text aside)
    const words = new Set();
    rideTubeWords().forEach((w) => words.add(w));
    const seen = [];
    const english = () => texts.filter((t) => t.split(/[^A-Za-z]+/).some((w) => words.has(w.toLowerCase())));
    const page = async (what, open) => { await open(); await sleep(300); await drawn(); seen.push(what + ': ' + texts.join(' | ')); assert.deepStrictEqual(english(), [], what + ' in Russian: ' + texts.join(' | ')); };
    hu.ui.text = ot;
    assert.deepStrictEqual([hmi.BTN_S1, hmi.BTN_S3, hmi.BTN_PLAY, hmi.BTN_ACCOUNT, hmi.MAIN_INFO], ['News', 'Музыка', 'Смотреть', 'Выйти', 'Найдите видео или выберите недавний запрос ниже'],
        'the HMI menu\'s own texts again in Russian (the recent searches as typed, then the suggestions): ' + JSON.stringify(hmi));
    await page('home', async () => hu.handlers.BTN_HOME());
    assert.ok(texts.includes('Главная') && texts.includes('Поиск') && !tgt('rail:wl') && !tgt('rail:subs'), 'the compact Russian rail: ' + texts.join('|'));
    await page('subs', async () => hu.handlers.BTN_SUBS());
    await page('wl', async () => hu.handlers.BTN_WL());
    await page('pl', async () => { hu.handlers.BTN_PL(); d.send({ ev: 'playlists', items: [{ id: 'PLru', title: 'Мой плейлист', count: 5 }] }); });
    assert.ok(texts.indexOf('5 видео') >= 0 && texts.indexOf('1 плейлист') >= 0, 'counts in Russian: ' + texts.join('|'));
    await page('hist', async () => hu.handlers.BTN_HIST());
    await page('health', async () => { hu.handlers.BTN_HEALTH(); d.send({ ev: 'health', key: 'dns', ok: false, text: 'нет ответа' }); d.send({ ev: 'health', key: 'tls', ok: false, text: 'нет ответа' }); d.send({ ev: 'health', done: true }); });
    assert.ok(texts.indexOf('2 проверки не пройдены') >= 0, 'few: ' + texts.join('|'));
    await page('phone remote', async () => { hu.handlers.BTN_REMOTE(); d.send({ ev: 'remote', on: true, url: 'http://172.16.222.97:8471/#' + HEX, expires: 3600 }); });
    assert.ok(texts.indexOf('Пульт на телефоне') >= 0, 'the remote page: ' + texts.join('|'));
    disp.pageTargets.find((x) => x.key === 'remote:toggle').run();
    await lastIs(d, { cmd: 'remote', on: false, lang: 'ru' }, 'the phone page follows the app\'s language');
    d.send({ ev: 'remote', on: false, url: null, expires: 0 });
    await page('logs', async () => hu.handlers.BTN_LOGS());
    await page('logs cancel', async () => tgt('logs:cancel').run());
    await page('player', async () => { d.send({ ev: 'state', state: 'playing', id: 'RUSVIDEO001', title: 'Новости дня' }); d.send({ ev: 'time', elapsed: 1000, total: 300000 }); hu.handlers.BTN_NOW(); await sleep(300); await hu.loopFn(); });
    await page('signed out', async () => { d.send({ ev: 'state', state: 'idle' }); d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF', url: 'https://www.google.com/device' }); hu.handlers.BTN_HOME(); });
    // (0.6.0) signed out with a video left half watched: Home shows Continue watching and a Sign in tile; the tile, the card
    assert.ok(texts.indexOf('Продолжить просмотр') >= 0 && disp.pageTargets.some((x) => /:::signin$/.test(x.key)), 'signed out: Continue watching, then Sign in: ' + texts.join('|'));
    await page('sign in', async () => disp.pageTargets.find((x) => /:::signin$/.test(x.key)).run());
    assert.ok(texts.indexOf('Введите этот код на телефоне') >= 0, 'the sign-in card: ' + texts.join('|'));
    // the rail's labels fit the 90 px under their icon (bold, the page lit)
    const { Canvas } = require(path.join(hu.kitDir, 'canvas'));
    const cv = new Canvas(200, 40);
    ['Главная', 'Подписки', 'Позже', 'Плейлисты', 'История', 'Играет', 'Поиск', 'Медиатека'].forEach((l) => assert.ok(cv.textWidth(l, 18, { literal: true, font: 'bold' }) <= 90, l + ' fits the rail'));
    // back to English: the same page as before, hello en without a region
    d.send({ ev: 'auth', state: 'signed_in' });
    set.set('language', 'en');
    await until(() => d.cmds('hello').slice(-1)[0].lang === 'en', 2000, 'hello en');
    assert.deepStrictEqual(d.cmds('hello').slice(-1)[0], { cmd: 'hello', app: ver, lang: 'en', region: 'GB' }, 'hello: en, the car\'s GB');
    hu.handlers.BTN_HOME(); await sleep(300); await drawn();
    assert.ok(texts.includes('Home') && texts.includes('Search') && texts.includes('History') && !texts.some((t) => /[\u0400-\u04ff]/.test(t) && !/Новости|Первый|просмотров/.test(t)), 'English again: ' + texts.join('|'));
    // Auto: follows the car's language, at the switch and when the car changes it (one listener, from the start)
    assert.strictEqual(hmiLang.fns.length, 1, 'one languageChanged listener');
    hmiLang.now = 'ru_RU'; set.set('language', 'auto');
    await until(() => d.cmds('hello').slice(-1)[0].lang === 'ru', 2000, 'Auto: hello ru');
    assert.deepStrictEqual(d.cmds('hello').slice(-1)[0], { cmd: 'hello', app: ver, lang: 'ru', region: 'RU' }, 'Auto on a Russian car: ru, RU');
    hmiLang.now = 'en_GB'; hmiLang.fns[0]('en_GB');
    await until(() => d.cmds('hello').slice(-1)[0].lang === 'en', 2000, 'Auto: hello en');
    assert.deepStrictEqual(d.cmds('hello').slice(-1)[0], { cmd: 'hello', app: ver, lang: 'en', region: 'GB' }, 'Auto after the car went English: en, GB');
    hmiLang.now = 'de_DE'; hmiLang.fns[0]('de_DE');
    await until(() => d.cmds('hello').slice(-1)[0].lang === 'de', 2000, 'Auto: hello de');
    assert.deepStrictEqual(d.cmds('hello').slice(-1)[0], { cmd: 'hello', app: ver, lang: 'de', region: 'DE' }, 'Auto on a German car: YouTube in German for Germany');
    hu.handlers.BTN_HOME(); await sleep(300); await drawn();
    const DE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'runtime', 'locales', 'de.json'), 'utf8'));
    assert.ok(texts.indexOf(DE.Home) >= 0 && texts.indexOf('Home') < 0, 'a German car on Auto: the app in German too: ' + texts.join('|'));
    hmiLang.now = 'sv_SE'; hmiLang.fns[0]('sv_SE');
    await until(() => d.cmds('hello').slice(-1)[0].lang === 'sv', 2000, 'Auto: hello sv');
    assert.deepStrictEqual(d.cmds('hello').slice(-1)[0], { cmd: 'hello', app: ver, lang: 'sv', region: 'SE' }, 'Auto on a Swedish car: YouTube in Swedish for Sweden');
    await sleep(300); await drawn();
    assert.ok(texts.indexOf('Home') >= 0, 'no Swedish catalog: the app itself stays English: ' + texts.join('|'));
    hmiLang.now = 'en_GB'; hmiLang.fns[0]('en_GB');
    await until(() => d.cmds('hello').slice(-1)[0].lang === 'en', 2000, 'Auto: hello en again');
    set.set('language', 'en'); hmiLang.now = 'ru_RU'; hmiLang.fns[0]('ru_RU'); await sleep(100);
    assert.deepStrictEqual([d.cmds('hello').slice(-1)[0].lang, d.cmds('hello').slice(-1)[0].region], ['en', 'RU'], 'English chosen: the car\'s language is ignored, its country is not');
    assert.strictEqual(hmiLang.fns.length, 1, 'still one listener');
    hmiLang.now = 'en_GB';
    assert.ok(fs.statSync(file).size > size0, 'frames went on');
    console.log('ok   WP7 Language: Русский redraws every page in Russian, hello ru then the feed again; English again as before; Auto follows the car; the country always from the car');
}
// the English words of RideTube's strings (tests/test_runtime.js's list): none may show while Russian is chosen
function rideTubeWords() {
    const ru = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'runtime', 'locales', 'ru.json'), 'utf8'));
    const keep = /^(ridetube|youtube|jap|ridetube|mgu|store|render|gpu|sponsorblock|sponsor|ajay|app|github|wi|fi|shorts|google|com|device|cc|by|nc|sa|p|s|v|query|name|count|percent|title|seconds|time|date|soc|limit|error|www|https|ok|full|width|touch)$/;   // (full, width, touch: the Store tool Full-width touch, named in English)
    const out = new Set();
    Object.keys(ru).forEach((k) => k.split(/[^A-Za-z]+/).forEach((w) => { w = w.toLowerCase(); if (w.length > 1 && !keep.test(w)) out.add(w); }));
    return out;
}

// every character of the Chinese catalog is in RideTube's Chinese atlas (a missing glyph draws as a gap: three strings
// had gaps until 0.4.6); rebake kit/localization/fonts/ridetube-zh-CN.json after adding Chinese strings
function zhGlyphs() {
    const words = require('../runtime/locales/zh-CN.json'), atlas = require('../localization/fonts/ridetube-zh-CN.json').sizes[0];
    const gaps = [...new Set([...Object.values(words).join('')])].filter((c) => c.codePointAt(0) > 0x2e7f && !atlas.glyphs[c.codePointAt(0)]);
    assert.deepStrictEqual(gaps, [], 'Chinese characters missing from ridetube-zh-CN.json');
    console.log('ok   every Chinese character of the catalog is in the atlas');
}
Promise.resolve().then(zhGlyphs).then(clientAndModel).then(helloCaps).then(wp5Model).then(wp10Unit).then(appFrames).then(logsModel).then(channelSearch).then(extrasModel).then(() => process.exit(0), (e) => { console.error('FAIL', e); process.exit(1); });

// ======== WP10 Search page (apps/jap_ridetube/search.js): the rail's Search, Type a search (parked only), the
// recent searches (10, newest first, in the settings), Clear, Menu, then the results
function wp10Unit() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-search-')), legacy = path.join(dir, 'recent.json');
    fs.writeFileSync(legacy, JSON.stringify(['old one', 3, '', 'old two']));
    const store = {}, settings = { get: (k) => store[k], set: (k, v) => { store[k] = v; } };
    const model = { q: null, searching: false, searchError: null, results: [] };
    let moving = false, typed = 0, ran = [], flashed = [], changed = 0;
    const id = (s) => s, X = () => {};
    const page = require('../../apps/jap_ridetube/search')({ settings, legacy, model, t: id, whole: id, message: (k, v) => k.replace(/\{(\w+)\}/g, (_, n) => v[n]),
        moving: () => moving, type: () => typed++, run: (q) => ran.push(q), menu: () => ran.push('MENU'), flash: (s) => flashed.push(s), changed: () => changed++, glyphs: () => ({ KEYS: X, ALL: X, X }) });
    assert.deepStrictEqual([page.list(), store.recent], [['old one', 'old two'], ['old one', 'old two']], '0.4\'s recent.json taken over once (bad rows dropped), into the settings');
    const ids = () => page.sections((x) => x)[0].items.map((r) => r.id);
    assert.deepStrictEqual(ids(), ['::type', '::menu', '::recent0', '::recent1', '::clear'], 'Type a search, Menu, the recents, Clear');
    page.sections((x) => x)[0].items[4].act();
    assert.deepStrictEqual([page.list(), store.recent, changed, ids()], [[], [], 1, ['::type', '::menu']], 'Clear: none left (saved, the HMI menu told), no Clear tile');
    assert.strictEqual(page.sections((x) => x).length, 1, 'empty: no search yet, the row alone');
    for (let i = 0; i < 12; i++) page.add('q' + i);
    page.add('Q3');
    assert.deepStrictEqual(store.recent, ['Q3', 'q11', 'q10', 'q9', 'q8', 'q7', 'q6', 'q5', 'q4', 'q2'], 'at most 10, newest first, one row per search (case aside)');
    page.sections((x) => x)[0].items[3].act();
    assert.deepStrictEqual(ran, ['q11'], 'a recent pressed runs it');
    // typing: parked, the keyboard; driving, why not (the keyboard never asked)
    const typeTile = () => page.sections((x) => x)[0].items[0];
    assert.strictEqual(typeTile().sub, 'Opens the keyboard');
    typeTile().act();
    moving = true;
    assert.strictEqual(typeTile().sub, 'Typing works only while parked', 'driving: the tile says why');
    typeTile().act();
    assert.deepStrictEqual([typed, flashed], [2, []], 'driving: the press goes to type(), which says why (main.js, the frame test)');
    page.sections((x) => x)[0].items[1].act();
    assert.strictEqual(ran.slice(-1)[0], 'MENU', 'Menu: the HMI menu');
    // the results row: searching, an error, nothing found, results (shown() applied)
    const second = () => page.sections((r) => r.filter((x) => !x.hide))[1];
    model.q = 'cats'; model.searching = true;
    assert.deepStrictEqual([second().title, second().items], ['Searching "cats"...', []]);
    model.searching = false; model.searchError = 'search offline';
    assert.deepStrictEqual([second().title, second().sub], ['Search: search offline', 'Try again from Search']);
    model.searchError = null;
    assert.deepStrictEqual([second().title, second().sub], ['Nothing found for "cats"', 'Try other words']);
    model.results = [{ id: 'a' }, { id: 'b', hide: true }];
    assert.deepStrictEqual([second().title, second().items, second().grid], ['Results for “cats”', [{ id: 'a' }], true]);
    // a later start reads the settings, not the old file
    fs.writeFileSync(legacy, JSON.stringify(['stale']));
    const again = require('../../apps/jap_ridetube/search')({ settings, legacy, model, t: id });
    assert.deepStrictEqual(again.list(), store.recent, 'the settings win over recent.json');
    console.log('ok   WP10 search page model: recent.json taken over, 10 newest first, Clear, typing parked only, the results row');
}

async function wp10Frames(x) {
    const { hu, d, disp, drawn, texts, wp5, speed } = x;
    const tgt = (k) => disp.pageTargets.find((t) => t.key === k);
    const keys = () => disp.pageTargets.map((t) => t.key);
    // the HMI's speller, faked (as speller.js drives it): it answers with `typed` once started
    let typed = null;
    const fakeApp = { getUseCaseFactory: () => ({ create: () => {
        let cb = null;
        return Promise.resolve({ token: 1, proxy: {
            init: async () => {}, waitUntilAvailable: async () => {}, interactionState: { getValue: async () => 'READY' },
            notify: { subscribe: async (fn) => { cb = fn; return 1; }, unsubscribe: async () => {} },
            start: async () => { setTimeout(() => cb(typed === null ? { interactionState: 'ABORTED' } : { interactionParameters: new Map([[102, typed], [105, true]]) }), 10); },
        } });
    } }) };
    Object.defineProperty(hu.ctx, 'app', { configurable: true, get() { wp5.spells++; return fakeApp; } });
    const opened = [], oo = hu.ui.open, hmi = {}, ot = hu.ui.text;
    hu.ui.open = function (n) { opened.push(n); return oo.apply(this, arguments); };
    hu.ui.text = function (n, t) { hmi[n] = t; return ot.apply(this, arguments); };
    speed(0);
    d.send({ ev: 'state', state: 'idle' });
    hu.handlers.BTN_HOME(); await drawn();
    // the rail's Search: the page (no longer the HMI menu)
    tgt('rail:search').run();
    await sleep(50); await drawn();
    assert.ok(opened.indexOf('MAIN') < 0, 'the rail\'s Search opens the page, not the menu');
    ['Search', 'Type a search', 'Opens the keyboard', 'Menu', 'Account, settings, logs'].forEach((t) => assert.ok(texts.indexOf(t) >= 0, t + ': ' + texts.join('|')));
    assert.ok(keys().indexOf('r:0:::recent0') >= 0 && tgt('r:0:::clear'), 'the earlier searches: ' + keys());
    // empty: Clear, the row has Type a search and Menu only; the HMI menu's slots go back to the suggestions
    tgt('r:0:::clear').run();
    await drawn();
    assert.deepStrictEqual(keys().filter((k) => /^r:0:/.test(k)), ['r:0:::type', 'r:0:::menu'], 'cleared: ' + keys());
    assert.deepStrictEqual([hu.ctx.settings.get('recent'), hmi.BTN_S1, hmi.BTN_S6], [[], 'Music', 'Trailers'], 'saved empty; the menu: the suggestions');
    // typed while parked: searched, saved first, the results under the row; the controller (in use) onto the first
    disp.onPageFocus('r:0:::type');
    typed = 'kittens';
    const n0 = wp5.spells;
    tgt('r:0:::type').run();
    await until(() => d.cmds('search').slice(-1)[0].q === 'kittens', 2000, 'typed search sent');
    assert.ok(wp5.spells > n0, 'parked: the keyboard opened');
    assert.deepStrictEqual(hu.ctx.settings.get('recent'), ['kittens'], 'in the settings');
    await drawn();
    assert.ok(texts.indexOf('Searching "kittens"...') >= 0, 'searching: ' + texts.join('|'));
    const res = Array.from({ length: 9 }, (_, i) => ({ id: ('KITTEN' + i + 'xxxxxx').slice(0, 11), title: 'Kitten ' + i, channel: 'Cats', duration_s: 60 + i }));
    d.send({ ev: 'results', q: 'kittens', items: res });
    await sleep(100); await drawn(); await sleep(20);
    assert.ok(texts.indexOf('Results for “kittens”') >= 0 && tgt('r:1:' + res[0].id) && texts.indexOf('kittens') >= 0, 'results and the recent: ' + texts.join('|'));
    assert.strictEqual(disp.focusKey, 'tgt:r:1:' + res[0].id, 'the controller on the first result');
    assert.ok(tgt('r:1:' + res[0].id).y < 520, 'the results scrolled into view: ' + tgt('r:1:' + res[0].id).y);
    // left without a search: back on the page, nothing sent
    typed = null;
    const nS = d.cmds('search').length;
    opened.length = 0;
    tgt('r:0:::type').run();
    await sleep(100);
    assert.deepStrictEqual([d.cmds('search').length, opened.slice(-1)[0]], [nS, 'VIEW'], 'cancelled: no search, the page again');
    // a recent pressed runs it again; an error shows on the page
    typed = 'dogs'; hu.handlers.BTN_SEARCH(); await until(() => d.cmds('search').slice(-1)[0].q === 'dogs', 2000, 'dogs');
    typed = 'birds'; hu.handlers.BTN_SEARCH(); await until(() => d.cmds('search').slice(-1)[0].q === 'birds', 2000, 'birds');
    assert.deepStrictEqual(hu.ctx.settings.get('recent').slice(0, 3), ['birds', 'dogs', 'kittens'], 'newest first');
    await drawn();
    d.send({ ev: 'error', msg: 'search offline' });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Search: search offline') >= 0 && texts.indexOf('Try again from Search') >= 0 && !keys().some((k) => /^r:1:/.test(k)), 'the error: ' + texts.join('|'));
    disp.onPageFocus(null);
    const rk = keys().filter((k) => /^r:0:::recent/.test(k));
    assert.strictEqual(rk.length >= 3, true, 'the recents: ' + keys());
    // (the row turns sideways: the third recent may sit past the arrow; the controller brings it in)
    disp.onPageFocus('r:0:::recent2'); await drawn();
    tgt('r:0:::recent2').run();
    await until(() => d.cmds('search').slice(-1)[0].q === 'kittens', 2000, 'the recent searched again');
    d.send({ ev: 'results', q: 'kittens', items: [] });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Nothing found for "kittens"') >= 0, 'nothing found: ' + texts.join('|'));
    // driving: the tile says why, a press opens nothing and says it again; a recent still runs
    speed(50 * 64);
    disp.onPageFocus('r:0:::type');
    await sleep(300); await drawn();
    assert.ok(texts.indexOf('Typing works only while parked') >= 0, 'driving: ' + texts.join('|'));
    const sp = wp5.spells;
    tgt('r:0:::type').run();
    await sleep(100); await drawn();
    assert.strictEqual(wp5.spells, sp, 'driving: no keyboard');
    assert.strictEqual(texts.filter((t) => t === 'Typing works only while parked').length, 2, 'the tile and the note: ' + texts.join('|'));
    disp.onPageFocus('r:0:::recent1'); await drawn();
    tgt('r:0:::recent1').run();
    await until(() => d.cmds('search').slice(-1)[0].q === 'birds', 2000, 'a recent runs while driving');
    assert.strictEqual(wp5.spells, sp, 'still no keyboard');
    hu.handlers.BTN_SEARCH(); await sleep(50);
    assert.deepStrictEqual([wp5.spells, hmi.MAIN_INFO], [sp, 'Typing works only while parked'], 'the menu\'s Search too: no keyboard, why in the info line');
    // Menu: the HMI menu (the account, Settings, Send logs)
    tgt('r:0:::menu').run();
    await sleep(50);
    assert.strictEqual(opened.slice(-1)[0], 'MAIN', 'Menu opens the HMI menu');
    speed(0);
    hu.ui.open = oo; hu.ui.text = ot;
    console.log('ok   WP10 search page: from the rail, Clear, typed parked (saved, results, the controller on the first), cancelled, error, nothing found, driving: no keyboard (page and menu), Menu');
}

// ======== WP12 Controller: every target of every page reached by turning the knob (the kit's own path, Display._ccu),
// the controller never left on a key the page after a change lacks, pushed left goes back from the player and the
// question pages (logs and the clock warning)
// ======== 0.6.0 downloads (cap download): Library on the rail and in the menu, On this car on Home, the player's
// Download / Downloaded, a downloading tile, signed out Continue watching and On this car, the offline hint
async function offlineFrames(x) {
    const { hu, d, disp, drawn, texts } = x;
    const tgt = (k) => disp.pageTargets.find((t) => (k instanceof RegExp ? k.test(t.key) : t.key === k));
    const keys = () => disp.pageTargets.map((t) => t.key);
    const vis = [], v = hu.ui.visible;
    hu.ui.visible = function (n, on) { if (n === 'BTN_LIB') vis.push(on); return v.apply(hu.ui, arguments); };
    d.send({ ev: 'auth', state: 'signed_in' });
    d.send({ ev: 'hello', service: '0.5.0', caps: ['health', 'related', 'hist', 'remote'] });
    await sleep(100); hu.handlers.BTN_HOME(); await sleep(100); await drawn();
    assert.ok(!tgt('rail:library') && !vis.some(Boolean), 'no cap: no Library: ' + keys());
    const nLib = d.cmds('library').length;
    d.send({ ev: 'hello', service: '0.5.0', caps: ['health', 'related', 'hist', 'remote', 'download'] });
    await until(() => d.cmds('library').length > nLib, 2000, 'hello: the library asked');
    await lastIs(d, { cmd: 'auto_download', max: 0 }, 'the auto-download setting told: off by default');
    assert.strictEqual(vis.slice(-1)[0], true, 'the menu\'s Library shown');
    d.send({ ev: 'library', items: [
        { id: 'DLREADY0001', title: 'Saved for the trip', channel: 'Chan', duration_s: 600, ready: true },
        { id: 'DLGOING0001', title: 'On its way', channel: 'Chan', duration_s: 300, ready: false, pct: 42 },
        { id: 'DLQUEUE0001', title: 'Next in line', channel: 'Chan', duration_s: 300, ready: false },
        { id: 'DLFAIL00001', title: 'Broken', channel: 'Chan', duration_s: 300, ready: false, error: 'download failed' },
        { id: 'DLFULL00001', title: 'Too big', channel: 'Chan', duration_s: 300, ready: false, error: 'not enough space' }] });
    d.send({ ev: 'feed', which: 'home', items: [{ id: 'HOMEVIDEO01', title: 'A home video', channel: 'X', duration_s: 60 }] });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('On this car') >= 0 && tgt(/^h:\d+:DLREADY0001$/), 'Home: the On this car shelf: ' + texts.join('|'));
    ['Downloading 42 %', 'Downloading...', 'Download failed', 'Not enough space'].forEach((t) => assert.ok(texts.indexOf(t) >= 0, t + ': ' + texts.join('|')));
    tgt('rail:search').run(); await drawn();
    assert.ok(['subs', 'wl', 'pl', 'library'].every((id) => tgt('search:' + id) && !tgt('rail:' + id)));
    tgt('search:library').run();
    await sleep(50); await drawn();
    assert.ok(texts.includes('On this car') && texts.includes('1 video') && tgt(/^l:\d+:DLGOING0001$/), 'the Library page, one ready: ' + texts.join('|'));
    // a download played (from its tile), then removed from the player
    tgt(/^l:\d+:DLREADY0001$/).run();
    await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'DLREADY0001', 2000, 'the download plays');
    d.send({ ev: 'state', state: 'playing', id: 'DLREADY0001', title: 'Saved for the trip' }); d.send({ ev: 'time', elapsed: 1000, total: 600000 });
    hu.handlers.BTN_NOW(); await sleep(100); await drawn();
    assert.ok(tgt('ov:dl') && texts.indexOf('Downloaded') >= 0, 'the player: Downloaded: ' + texts.join('|'));
    const nRm = d.cmds('remove').length;
    tgt('ov:dl').run();
    await sleep(100); await drawn();
    assert.ok(d.cmds('remove').length === nRm && texts.indexOf('Press again to remove') >= 0, 'Downloaded pressed once: asks again, nothing removed: ' + texts.join('|'));
    tgt('ov:dl').run();
    await lastIs(d, { cmd: 'remove', id: 'DLREADY0001' }, 'Downloaded pressed twice: removed');
    // another video: Download; asked with its title and the quality setting; then Downloading...
    d.send({ ev: 'state', state: 'playing', id: 'NEWVIDEO001', title: 'Fresh one' });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Download') >= 0, 'not saved: Download: ' + texts.join('|'));
    tgt('ov:dl').run();
    await until(() => (d.cmds('download').slice(-1)[0] || {}).id === 'NEWVIDEO001', 2000, 'Download pressed');
    const dl = d.cmds('download').slice(-1)[0];
    assert.deepStrictEqual([dl.meta.title, dl.meta.duration_s, typeof dl.quality], ['Fresh one', 600, 'string'], 'asked with its title, length and quality: ' + JSON.stringify(dl));
    d.send({ ev: 'library', items: [{ id: 'NEWVIDEO001', title: 'Fresh one', ready: false, pct: 7 }, { id: 'DLGOING0001', title: 'On its way', ready: true }] });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Downloading 7 %') >= 0, 'the player says how far: ' + texts.join('|'));
    // a play failing with no internet, downloads on the car: where they are; online: not said
    d.send({ ev: 'state', state: 'error', id: 'NEWVIDEO001' }); d.send({ ev: 'error', msg: 'fetch: getaddrinfo EAI_AGAIN', offline: true });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Downloaded videos still play - Library') >= 0, 'the offline hint: ' + texts.join('|'));
    d.send({ ev: 'error', msg: 'fetch: Video unavailable' });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Downloaded videos still play - Library') < 0, 'online: no hint');
    d.send({ ev: 'state', state: 'idle' });
    // signed out: Home shows what is on the car and a Sign in tile (never only the card)
    d.send({ ev: 'auth', state: 'signed_out' });
    hu.handlers.BTN_HOME(); await sleep(100); await drawn();
    assert.ok(texts.indexOf('On this car') >= 0 && tgt(/:::signin$/), 'signed out: On this car, Sign in: ' + texts.join('|'));
    d.send({ ev: 'auth', state: 'code', code: 'ABC-DEF', url: 'https://www.google.com/device' });
    tgt(/:::signin$/).run(); await sleep(100); await drawn();
    assert.ok(texts.indexOf('Enter this code on your phone') >= 0 && tgt('rail:home'), 'the card, Home lit: ' + texts.join('|'));
    d.send({ ev: 'auth', state: 'signed_in' });
    await sleep(100); await drawn();
    assert.ok(texts.indexOf('Enter this code on your phone') < 0, 'signed in: Home again');
    // the setting: told at once
    hu.ctx.settings.set('auto_download', '5');
    await lastIs(d, { cmd: 'auto_download', max: 5 }, 'auto-download 5');
    hu.ctx.settings.set('auto_download', '0');
    await lastIs(d, { cmd: 'auto_download', max: 0 }, 'auto-download off');
    // every catalog: the rail's Library fits its 90 px
    const { Canvas } = require(path.join(hu.kitDir, 'canvas'));
    const cv = new Canvas(200, 40);
    fs.readdirSync(path.join(__dirname, '..', 'runtime', 'locales')).forEach((f) => {
        const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'runtime', 'locales', f), 'utf8')), l = cat.Lib || cat.Library;   // (Lib: a shorter rail label)
        if (!/^zh/.test(f)) assert.ok(cv.textWidth(l, 18, { literal: true, font: 'bold' }) <= 90, f + ': ' + l + ' fits the rail');
    });
    // (0.7.9) cap upload: the Library's two tabs, the car's free space; an upload not on the car yet does not play
    d.send({ ev: 'hello', service: '0.5.21', caps: ['health', 'related', 'hist', 'remote', 'download', 'upload'] });
    d.send({ ev: 'library', free_mb: 3000, total_mb: 58120, items: [
        { id: 'UPSERVER01_', title: 'On the server', channel: '', duration_s: null, ready: false, local: true, server: 'converting', pct: 40 },
        { id: 'UPREADY001_', title: 'A film from a computer', channel: '', duration_s: 5400, ready: true, local: true },
        { id: 'DLREADY0002', title: 'A YouTube one', channel: 'Chan', duration_s: 600, ready: true }] });
    hu.handlers.BTN_HOME(); await sleep(50); await drawn();
    tgt('rail:search').run(); await drawn();
    tgt('search:library').run(); await sleep(50); await drawn();
    assert.ok(tgt('lib:yt') && tgt('lib:pc') && texts.indexOf('Свободно 2,9 ГБ из 56,8 ГБ') >= 0, 'the tabs and the free space: ' + texts.join('|'));
    assert.ok(tgt(/^l:\d+:DLREADY0002$/) && !tgt(/^l:\d+:UPREADY001_$/), 'From YouTube: the YouTube one only: ' + keys());
    tgt('lib:pc').run(); await sleep(50); await drawn();
    snap(hu, 'library-pc');
    assert.ok(tgt(/^l:\d+:UPREADY001_$/) && tgt(/^l:\d+:UPSERVER01_$/) && !tgt(/^l:\d+:DLREADY0002$/), 'From computer: the uploads only: ' + keys());
    assert.ok(texts.indexOf('Сервер готовит видео 40 %') >= 0, 'the server\'s stage on its tile: ' + texts.join('|'));
    const nPlay = d.cmds('play').length;
    tgt(/^l:\d+:UPSERVER01_$/).run(); await sleep(50);
    assert.strictEqual(d.cmds('play').length, nPlay, 'an upload not on the car yet: not played');
    tgt(/^l:\d+:UPREADY001_$/).run();
    await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'UPREADY001_', 2000, 'an upload on the car plays');
    d.send({ ev: 'state', state: 'idle' });
    hu.ui.visible = v;
    console.log('ok   downloads: Library and On this car, Download / Downloaded in the player, the tiles\' states, signed out, the offline hint, auto-download; uploads: the tabs, the free space');
}

// ======== 0.7.10 the Browser (cap browser): the rail's last entry; the start page (the field, the voice, the ready sites,
// the favourites); a site opened, its picture decoded and drawn (picture id 2..), the long-poll; a tap is a click, a
// drag a scroll, the knob stops at the page's top; Watch: a web video plays, a YouTube page's at once, DRM and no
// video say why; typing parked only; the controller pushed left: the page's back
// 1376 x 440 grey (ffmpeg color); the same with its bottom 88 rows white (a page whose bottom changed)
const BIG_A = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgoKC8oLzc3Nzc3N0E8QUNDQ0FBQUFDQ0NISEhVVVVISEhDQ0hIUFBVVVxfXFdXVVdfX2RkZHh4c3OMjJGsrM//xABLAAEBAAAAAAAAAAAAAAAAAAAABwEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAbgFYAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2Q==';
const BIG_B = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgoKC8oLzc3Nzc3N0E8QUNDQ0FBQUFDQ0NISEhVVVVISEhDQ0hIUFBVVVxfXFdXVVdfX2RkZHh4c3OMjJGsrM//xABMAAEBAQAAAAAAAAAAAAAAAAAABwgBAQAAAAAAAAAAAAAAAAAAAAAQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAG4BWADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCfgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//2Q==';
// 0.7.13: the race while a video prepares (game.js). The module: a press starts a run, a car in our lane crashes it, the
// best kept in its file; presses wait 0.9 s after a crash; a tap left of the car goes left; not drawn for 3 s: afresh.
// Road trip waits for manual input. Test both the game and the player's loading overlay.
function raceUnit() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'race-')), file = path.join(dir, 'race.json');
    let T = 1e6, seed = 3;
    const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const { Recorder } = require('../runtime/record');
    const game = require('../../apps/jap_ridetube/game.js')({ file, now: () => T, rand });
    const run = (ms) => { for (let t = 0; t < ms; t += 16) { T += 16; game.draw(new Recorder(1600, 600), 1600, 600, { left: 70, pct: 40, text: 'x' }); } };
    run(2000);
    assert.deepStrictEqual([game.state().mode, game.state().lane, game.state().v, game.test.peek().dist, game.state().cars],
        ['ready', 1, 0, 0, 0], 'before a press: stationary, no traffic');
    game.press(1); run(300);
    assert.deepStrictEqual([game.state().mode, game.state().lane], ['run', 2], 'a press: a run, a lane right');
    assert.ok(Math.abs(game.state().x - 3.6) < 0.2, 'the car moved there: ' + game.state().x);
    game.tap(game.state().carX - 100); run(300);
    assert.strictEqual(game.state().lane, 1, 'a tap left of the car: a lane left');
    run(3000);
    assert.ok(game.state().v > 26 && game.state().score > 50, 'faster, the score grows: ' + JSON.stringify(game.state()));
    game.test.block(); run(400);
    assert.strictEqual(game.state().mode, 'crash', 'a car in our lane: a crash');
    const sc = game.state().score;
    assert.ok(sc > 0 && game.best() === sc, 'the best: ' + game.best());
    { const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual([kept.best, kept.chapter, kept.progress], [sc, game.state().chapter, Math.floor(game.state().progress)], 'kept in its file, with the mission');
      assert.ok(!fs.existsSync(file + '.tmp'), 'written through a temporary file'); }
    game.press(-1); run(100);
    assert.strictEqual(game.state().mode, 'crash', 'a press right after: nothing');
    run(900); game.press(-1); run(100);
    assert.deepStrictEqual([game.state().mode, game.state().score < sc], ['run', true], 'later: another run, its own score');
    // the M boost: through a car in the way, +200
    const b0 = game.state().score;
    game.test.boost(); game.test.block(); run(500);
    assert.ok(game.state().mode === 'run' && game.state().score >= b0 + 200, 'boosted: through the car: ' + JSON.stringify(game.state()));
    // Set up the fork before random traffic can cause an unrelated crash.
    const G = game.test.peek();
    G.lane = 1; G.x = 0; G.boost = 0; G.vb = 0; game.test.fork(60); run(4000);
    assert.deepStrictEqual([game.state().mode, G.why], ['crash', 'В отбойник!'], 'the middle lane at a fork: the cushion');
    // the left lane: the left branch, its location next
    run(1000); game.press(-1); run(100);
    const G2 = game.test.peek(), st = game.test.stages().slice(-1)[0];
    G2.lane = 0; G2.x = -3.6; game.test.fork(60); run(6000);
    const next = game.test.stages().filter((s) => s.k === st.k + 1)[0];
    assert.ok(game.state().mode === 'run' && st.side === -1 && next && next.loc === st.dests[0],
        'the left branch: its location next: ' + JSON.stringify([game.state(), st.side, st.dests, next && next.loc]));
    const s1 = game.state().score;
    T += 4000; run(50);
    assert.deepStrictEqual([game.state().mode, game.state().stage], ['ready', 0], 'not drawn for 4 s (another video): afresh');
    assert.ok(game.best() >= s1, 'previous score banked');
    game.tap(game.state().carX - 100);
    assert.deepStrictEqual([game.state().mode, game.state().lane], ['run', 0], 'tap starts a run to the left');
    const again = require('../../apps/jap_ridetube/game.js')({ file, now: () => T, rand });
    assert.strictEqual(again.best(), game.best(), 'the best read back');
    // (0.7.18) nine missions: each makes progress within two seconds of the first press (a video may load that fast);
    // the next one after it, its place kept in the file; a file of before 0.7.18 (only the best) is read
    const make = (saved) => { fs.writeFileSync(file, JSON.stringify(saved)); return require('../../apps/jap_ridetube/game.js')({ file, now: () => T, rand }); };
    const go = (g, ms) => { for (let t = 0; t < ms; t += 16) { T += 16; g.draw(new Recorder(1600, 600), 1600, 600, { left: 70, pct: 40, text: 'x' }); } };
    const places = [];
    for (let k = 0; k < 9; k++) {
        const g = make({ best: 5, chapter: k, progress: 0 });
        go(g, 100); places.push(g.state().loc);
        assert.deepStrictEqual([g.state().mode, g.state().chapter, g.state().progress], ['ready', k, 0], 'mission ' + k + ': waits for a press');
        g.press(1); go(g, 2000);
        assert.ok(g.state().chapter > k || g.state().progress > 0, 'mission ' + k + ': progress in two seconds: ' + JSON.stringify(g.state()));
    }
    assert.deepStrictEqual([places[0], new Set(places).size], ['port', 9], 'nine places, the port first: ' + places);
    { const g = make({ best: 777 });
      go(g, 100); assert.deepStrictEqual([g.best(), g.state().chapter], [777, 0], 'a file with only the best');
      g.press(1); for (let k = 0; k < 40 && !g.state().chapter; k++) { if (g.state().mode === 'crash') { go(g, 1000); g.press(1); } go(g, 500); }
      assert.strictEqual(g.state().chapter, 1, 'the first mission done: the next');
      g.finish(); assert.strictEqual(g.state(), null, 'the video ready: the game closed');
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).chapter, 1, 'the mission kept'); }
    fs.rmSync(dir, { recursive: true, force: true });
}
async function raceFrames(x) {
    const { hu, d, disp, drawn, texts, rock, speed } = x;
    raceUnit();
    const tgt = (k) => disp.pageTargets.find((t) => t.key === k);
    const has = (s) => texts.indexOf(s) >= 0;
    const ASK = 'Пока видео грузится — прокатимся?';
    const shows = async (fn, what) => { for (let k = 0; k < 20 && !fn(); k++) { await sleep(50); await drawn(); } assert.ok(fn(), what + ': ' + texts.join('|')); };
    speed(0);
    d.send({ ev: 'hello', service: '0.6.0', caps: ['health', 'related', 'hist', 'remote', 'download'] });
    d.send({ ev: 'state', state: 'preparing', pct: 30, id: 'RACEVIDEO01', title: 'Race test' });
    hu.handlers.BTN_NOW();
    await sleep(100); await drawn();
    await shows(() => has(ASK) && has('Видео загружается · 30 %'), 'parked, preparing: the race, its progress in a corner');
    assert.ok(!has('30%') && !has('Preparing... 30 %'), 'no ring');
    assert.ok(tgt('ov:back') && tgt('ov:close'), 'the controls over it: ' + disp.pageTargets.map((t) => t.key));
    // the rocker: a run starts (the speed shows, then grows: drawn every frame); nothing goes to the service
    const n0 = d.got.length;
    rock(2); rock(0);
    await shows(() => has('км/ч') && !has(ASK), 'a press: the run');
    const kmh = () => { const i = texts.indexOf('км/ч'); return i > 0 ? Number(texts[i - 1]) : 0; };
    const k1 = kmh();
    for (let k = 0; k < 15; k++) { speed(0); await sleep(100); await drawn(); }
    assert.ok(kmh() > k1, 'the speed grows on its own: ' + k1 + ' -> ' + kmh());
    rock(1); rock(0); await sleep(50);
    const moved = d.got.slice(n0).filter((m) => ['play', 'seek', 'skip', 'next', 'prev'].indexOf(m.cmd) >= 0);
    assert.deepStrictEqual(moved, [], 'the rocker steers: no skip, no seek');
    // a tap on the road: taken by the race (the controls stay); Close still closes
    disp._touch(1, 400, 470); disp._touch(3, 400, 470);
    await sleep(50); await drawn();
    assert.ok(has('км/ч') && tgt('ov:close'), 'a tap on the road: still racing: ' + texts.join('|'));
    // Changing the vehicle speed must not interrupt a run or change the loading indicator.
    const before = kmh();
    speed(50 * 64);
    await shows(() => kmh() > before && !has(ASK), 'run continues across a speed change');
    assert.ok(has('Видео загружается · 30 %') && !has('30%') && !has('Preparing... 30 %'), 'the progress in its corner, no ring');
    speed(0);
    // the video ready: the player as before
    d.send({ ev: 'state', state: 'playing', id: 'RACEVIDEO01', title: 'Race test' }); d.send({ ev: 'time', elapsed: 1000, total: 60000 });
    await shows(() => !has('км/ч') && !has(ASK) && !has('Видео загружается · 30 %'), 'ready: no race');
    // (0.7.18) no copies of the HMI's home and back arrow over the video, whoever has its back column
    { const P = require(path.join(hu.kitDir, 'record')).Recorder.prototype, op = P.polyline, pl = disp.place, tx = pl.touchX;
      let arrows = 0, at = 2000;
      P.polyline = function (pts) { if (pts.length === 3 && pts[1][0] === 46 && pts[1][1] === 398) arrows++; return op.apply(this, arguments); };
      const frame = async (x0) => { pl.touchX = x0; d.send({ ev: 'time', elapsed: at += 1000, total: 60000 }); await sleep(50); arrows = 0; texts.length = 0;
        for (let k = 0; k < 20 && !texts.length; k++) { await sleep(50); await hu.loopFn(); } assert.ok(texts.length, 'the player drawn anew'); return arrows; };
      try { assert.strictEqual(await frame(84), 0, 'the column is the HMI\'s: no arrow drawn'); assert.strictEqual(await frame(0), 0, 'the whole screen the app\'s: no arrow'); }
      finally { P.polyline = op; pl.touchX = tx; } }
    // preparing again, Close: closed (a tap on a control is the control's)
    d.send({ ev: 'state', state: 'preparing', pct: 5, id: 'RACEVIDEO02', title: 'Race two' });
    await shows(() => has(ASK) || has('км/ч'), 'another video preparing: the race');
    const nClose = d.cmds('stop').length + d.cmds('close').length;
    const c = tgt('ov:close');
    disp._touch(1, c.x + c.w / 2, c.y + c.h / 2); disp._touch(3, c.x + c.w / 2, c.y + c.h / 2);
    await until(() => d.cmds('stop').length + d.cmds('close').length > nClose, 2000, 'Close sent');
    d.send({ ev: 'state', state: 'idle' });
    await sleep(100); await drawn();
    console.log('ok   race: manual start, rocker and tap, continuous run, boost, forks, locations, best score, loading progress and Close');
}
async function browserFrames(x) {
    const { hu, d, disp, drawn, texts, file, speed } = x;
    const tgt = (k) => disp.pageTargets.find((t) => (k instanceof RegExp ? k.test(t.key) : t.key === k));
    const keys = () => disp.pageTargets.map((t) => t.key);
    const last = (op) => d.cmds('browse').filter((c) => c.op === op).slice(-1)[0];
    const count = (op) => d.cmds('browse').filter((c) => c.op === op).length;
    const said = new Set();
    const answer = (c, o) => { said.add(c.seq); d.send(Object.assign({ ev: 'browser', seq: c.seq, op: c.op }, o)); };
    const page = (o) => Object.assign({ v: 5, boot: 'b1', url: 'https://vkvideo.ru/video-1_2', title: 'A film', loading: false, back: true, fwd: false, zoom: 1.25,
        sy: 0, sh: 3000, sv: 3, up: true, watch: { dur_s: 5400 }, drm: false, err: null }, o);
    let typed = null;
    const fakeApp = { getUseCaseFactory: () => ({ create: () => {
        let cb = null;
        return Promise.resolve({ token: 1, proxy: {
            init: async () => {}, waitUntilAvailable: async () => {}, interactionState: { getValue: async () => 'READY' },
            notify: { subscribe: async (fn) => { cb = fn; return 1; }, unsubscribe: async () => {} },
            start: async () => { setTimeout(() => cb(typed === null ? { interactionState: 'ABORTED' } : { interactionParameters: new Map([[102, typed], [105, true]]) }), 10); },
        } });
    } }) };
    const appWas = Object.getOwnPropertyDescriptor(hu.ctx, 'app');
    Object.defineProperty(hu.ctx, 'app', { configurable: true, get() { return fakeApp; } });
    const frame = () => scan(fs.readFileSync(file));
    speed(0);
    d.send({ ev: 'state', state: 'idle' });
    d.send({ ev: 'hello', service: '0.5.21', caps: ['health', 'related', 'hist', 'remote'] });
    hu.handlers.BTN_HOME(); await sleep(50); await drawn();
    assert.ok(!tgt('rail:browser'), 'no cap: no Browser: ' + keys());
    d.send({ ev: 'hello', service: '0.6.0', caps: ['health', 'related', 'hist', 'remote', 'voice_car', 'browser'] });
    await sleep(50); await drawn();
    const rail = keys().filter((k) => /^rail:/.test(k));
    assert.strictEqual(rail[rail.length - 1], 'rail:browser', 'the Browser: the rail\'s last entry: ' + rail);
    assert.ok(texts.indexOf('Браузер') >= 0, 'its label: ' + texts.join('|'));
    tgt('rail:browser').run(); await sleep(50); await drawn();
    // the start page: the field, the microphone, the ready sites; the server asked what it has open
    assert.ok(texts.indexOf('Поиск Google или адрес сайта') >= 0 && tgt('br:field') && tgt('br:mic'), 'the field: ' + texts.join('|'));
    ['VK Видео', 'Rutube', 'OK Видео', 'Дзен', 'Смотрим'].forEach((s) => assert.ok(texts.indexOf(s) >= 0, s + ': ' + texts.join('|')));
    await until(() => last('state'), 2000, 'the state asked');
    const s0 = last('state');
    assert.ok(!s0.wait && s0.img === true && s0.w >= 320 && s0.h >= 160, 'a quick state, with the picture\'s size: ' + JSON.stringify(s0));
    answer(s0, { v: 1, boot: 'b1', url: '', title: '', up: false, sv: 0 });
    await sleep(50); await drawn();
    assert.ok(!tgt(/^br:open:/), 'nothing open: no Back tile: ' + keys());
    snap(hu, 'browser-start');
    // a ready site: open, "Opening..." until the answer; then its title, address, Watch and picture
    tgt('br:site:0').run();
    await until(() => last('open'), 2000, 'open sent');
    const op = last('open');
    assert.strictEqual(op.url, 'https://vkvideo.ru/', 'the first ready site: ' + JSON.stringify(op));
    await drawn();
    assert.ok(texts.indexOf('Открываю…') >= 0, 'opening: ' + texts.join('|'));
    answer(op, page({ jpeg: BIG_A }));
    await sleep(50); await drawn();
    // a picture wider than 1024 px (a renderer's picture: past it the connection ends): one pixmap, all its rows
    { const f = frame();
      assert.deepStrictEqual(f.bad, [], 'nothing the renderer takes for a bad message');
      assert.deepStrictEqual(f.pixmaps.filter((p) => p[0] === 2).slice(-1)[0], [2, 1376, 440], 'the page as pixmap 2: ' + JSON.stringify(f.pixmaps));
      assert.deepStrictEqual(f.pixels.filter((p) => p.id === 2).slice(-1)[0], { id: 2, x: 0, y: 0, w: 1376, rows: 440 }, 'all its rows: ' + JSON.stringify(f.pixels));
      assert.ok(!f.pictures.some((p) => p[0] === 2), 'not as a picture'); }
    assert.ok(texts.indexOf('A film') >= 0 && texts.indexOf('vkvideo.ru/video-1_2') >= 0, 'the title and the address: ' + texts.join('|'));
    assert.ok(texts.indexOf('Смотреть 1:30:00') >= 0 && tgt('br:watch'), 'Watch, with the length: ' + texts.join('|'));
    assert.ok(frame().pics.indexOf(2) >= 0, 'the page\'s picture drawn (id 2): ' + JSON.stringify(frame().pics));
    snap(hu, 'browser-page');
    await until(() => (last('state') || {}).wait, 2000, 'the long-poll');
    const lp = last('state');
    assert.deepStrictEqual([lp.since, lp.sv, lp.wait], [5, 3, 20000], 'the long-poll: since the view, the picture\'s version: ' + JSON.stringify(lp));
    // a tap on the picture: a click there (the picture's px); a drag: a scroll; neither the kit's
    disp._touch(1, 800, 300); disp._touch(3, 800, 300);
    await until(() => last('click'), 2000, 'a tap: click');
    const ck = last('click');
    assert.ok(ck.x >= 0 && ck.x < 1376 && ck.y >= 0 && ck.y < 440, 'in the picture\'s px: ' + JSON.stringify(ck));
    const nPx = frame().pixels.length;
    answer(ck, page({ v: 6, sv: 4, jpeg: BIG_B }));
    await sleep(50); await drawn();
    // a new picture of that size: only the rows that changed (its bottom 88) go again, at once
    { const f = frame(), px = f.pixels.slice(nPx);
      assert.deepStrictEqual(px, [{ id: 2, x: 0, y: 352, w: 1376, rows: 88 }], 'the changed band only: ' + JSON.stringify(px));
      assert.deepStrictEqual(f.bad, [], 'nothing bad'); }
    disp._touch(1, 800, 330); disp._touch(2, 800, 280); disp._touch(2, 800, 230); await drawn(); disp._touch(3, 800, 230);
    await until(() => last('scroll'), 2000, 'a drag: scroll');
    const sc = last('scroll');
    assert.ok(sc.dy > 0 && sc.dx === 0 && count('click') === 1, 'dragged up: down the page, no click: ' + JSON.stringify(sc));
    answer(sc, page({ v: 7, sy: 0 }));
    await sleep(30);
    // the knob (ctx.scroll): at the top, up is not taken (the knob goes on); down is, one scroll a moment later
    assert.strictEqual(disp.scrollPage(-70), false, 'at the top: up not taken');
    const nSc = count('scroll');
    assert.strictEqual(disp.scrollPage(70), true, 'down: taken');
    await until(() => count('scroll') === nSc + 1, 2000, 'the knob: one scroll');
    assert.ok(last('scroll').dy > 0, 'down: ' + JSON.stringify(last('scroll')));
    answer(last('scroll'), page({ v: 8, sy: 400 }));
    // Watch: the server's web video plays (as a play of its id); the player's back: the Browser again
    tgt('br:watch').run();
    await until(() => last('watch'), 2000, 'watch sent');
    await drawn();
    assert.ok(texts.indexOf('Готовлю видео…') >= 0 && !tgt('br:watch'), 'preparing: ' + texts.join('|'));
    answer(last('watch'), { id: 'AbCdEfGhI__', title: 'A film', dur_s: 5400 });
    await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'AbCdEfGhI__', 2000, 'the web video plays');
    d.send({ ev: 'state', state: 'playing', id: 'AbCdEfGhI__', title: 'A film' });
    await sleep(50); await hu.loopFn();
    assert.ok(disp.onBack(false) === true, 'the player\'s back');
    await sleep(50); await drawn();
    assert.ok(tgt('br:watch') && tgt('br:addr'), 'back on the Browser: ' + keys());
    d.send({ ev: 'state', state: 'idle' });
    // no video found: why; DRM: a grey pill, no Watch
    tgt('br:watch').run();
    await until(() => count('watch') === 2, 2000, 'watch again');
    answer(last('watch'), { error: 'no video', code: 'no_video' });
    await sleep(50); await drawn();
    assert.ok(texts.indexOf('Видео не найдено: включите его на странице и нажмите ещё раз') >= 0, 'no video: why: ' + texts.join('|'));
    answer(last('state'), page({ v: 8, sy: 400 }));   // the long-poll (since 5) answered: the next one since 8
    await until(() => (last('state') || {}).wait && last('state').since === 8, 2000, 'polling on');
    // (0.7.18) a page whose player has not shown up yet: Watch is there; no video: asked again by itself, until the
    // server says it has looked everywhere (exhausted)
    answer(last('state'), page({ v: 9, watch: null }));
    await sleep(50); await drawn();
    assert.ok(texts.indexOf('Смотреть') >= 0 && tgt('br:watch'), 'no video announced: Watch all the same: ' + texts.join('|'));
    tgt('br:watch').run();
    await until(() => count('watch') === 3, 2000, 'the page scanned');
    answer(last('watch'), { error: 'no video', code: 'no_video' });
    await sleep(50); await drawn();
    assert.ok(texts.indexOf('Ищу видео…') >= 0 && !tgt('br:watch'), 'still looking: ' + texts.join('|'));
    await until(() => count('watch') === 4, 3000, 'scanned again by itself');
    answer(last('watch'), { error: 'no video', code: 'no_video', exhausted: true });
    await sleep(50); await drawn();
    assert.ok(tgt('br:watch') && texts.indexOf('Видео не найдено: включите его на странице и нажмите ещё раз') >= 0, 'looked everywhere: why: ' + texts.join('|'));
    await sleep(2700);
    assert.strictEqual(count('watch'), 4, 'exhausted: not asked again');
    await until(() => (last('state') || {}).since === 9, 2000, 'polling on');
    answer(last('state'), page({ v: 10, drm: true }));
    await sleep(50); await drawn();
    assert.ok(texts.indexOf('Защищено DRM') >= 0 && !tgt('br:watch'), 'DRM: no Watch: ' + texts.join('|'));
    // a YouTube page: plays at once, nothing asked of the server
    await until(() => (last('state') || {}).since === 10, 2000, 'polling on');
    answer(last('state'), page({ v: 11, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Song - YouTube', watch: { yt: 'dQw4w9WgXcQ', dur_s: null } }));
    await sleep(50); await drawn();
    const nW = count('watch');
    tgt('br:watch').run();
    await until(() => (d.cmds('play').slice(-1)[0] || {}).id === 'dQw4w9WgXcQ', 2000, 'the YouTube video plays');
    assert.strictEqual(count('watch'), nW, 'no watch asked');
    assert.strictEqual(d.cmds('play').slice(-1)[0].id, 'dQw4w9WgXcQ');
    d.send({ ev: 'state', state: 'idle' });
    hu.handlers.BTN_HOME(); await sleep(30);
    tgt('rail:browser').run(); await sleep(50); await drawn();
    // the star: a favourite (dataDir/browser.json); Home: the start page with Back to the page and the favourite
    tgt('br:fav').run(); await drawn();
    assert.ok(texts.indexOf('Добавлено в избранное') >= 0, 'starred: ' + texts.join('|'));
    const favFile = path.join(hu.ctx.dataDir, 'browser.json');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(favFile, 'utf8')).fav.map((f) => f.url), ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'], 'saved');
    tgt('br:home').run(); await sleep(50); await drawn();
    assert.ok(tgt('br:open:0') && tgt(/^br:fav:\d+$/) && tgt(/^br:del:\d+$/), 'Back and the favourite: ' + keys());
    snap(hu, 'browser-start-fav');
    tgt(/^br:del:\d+$/).run(); await drawn();
    assert.ok(tgt(/^br:fav:\d+$/), 'X pressed once: kept');
    tgt(/^br:del:\d+$/).run(); await drawn();
    assert.ok(!tgt(/^br:fav:\d+$/) && JSON.parse(fs.readFileSync(favFile, 'utf8')).fav.length === 0, 'X pressed twice: removed');
    // typing (0.7.19: the page's own keyboard, no HMI speller): parked, the field opens what was typed; driving, none
    speed(0);   // (a reading is good for 5 s: parked.js)
    const big = (n) => { if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, n); };
    const tapKey = async (k) => { const t = tgt('br:k:' + k); assert.ok(t, 'the key ' + k + ': ' + keys()); disp._touch(1, t.x + t.w / 2, t.y + t.h / 2); disp._touch(3, t.x + t.w / 2, t.y + t.h / 2); await drawn(); };
    tgt('br:field').run(); await drawn();
    const fld = tgt('br:field');
    assert.ok(tgt('br:k:й') && !tgt(/^br:site:/), 'the keyboard, the sites out of the knob\'s way: ' + keys());
    assert.ok(Math.abs(Math.min(...disp.pageTargets.filter((t) => /^br:k:/.test(t.key)).map((t) => t.y)) - (fld.y + fld.h)) < 80, 'right under the field');
    for (const k of ['shift', 'к', 'о', 'т', 'ы', 'back', 'и']) await tapKey(k);
    assert.ok(texts.indexOf('Коти') >= 0, 'what was typed shows: ' + texts.join('|'));
    big('kb-start');
    await tapKey('en'); await tapKey('q'); await tapKey('num'); await tapKey('7'); await tapKey('back'); await tapKey('back');
    await tapKey('ru'); await tapKey('к'); await tapKey('и');
    await tapKey('enter');
    await until(() => (last('open') || {}).url === 'Котики', 2000, 'typed: opened (searched): ' + JSON.stringify(last('open')));
    assert.ok(!tgt(/^br:k:/), 'Enter: the keyboard gone');
    answer(last('open'), page({ v: 12, url: 'https://www.startpage.com/do/search?query=x', title: 'котики', watch: null }));
    await sleep(50);
    speed(50 * 64);
    await drawn();
    const nOpen = count('open');
    tgt('br:addr').run(); await sleep(100); await drawn();
    assert.ok(count('open') === nOpen && !tgt(/^br:k:/) && texts.indexOf('Набор текста — только на стоянке') >= 0, 'driving: no keyboard: ' + texts.join('|'));
    speed(0);
    // (0.7.20) the microphone button: the phone page (the phone's microphone), never the car's own
    tgt('br:home').run(); await drawn();
    tgt('br:mic').run(); await sleep(150); await drawn();
    assert.strictEqual(d.cmds('voice_listen').length, 0, 'the car does not record');
    assert.ok(!tgt('br:mic'), 'the phone page instead of the Browser: ' + keys());
    tgt('rail:browser').run(); await sleep(50); await drawn();
    { const nO = count('open'); tgt(/^br:site:/).run(); await until(() => count('open') === nO + 1, 2000, 'a site opened'); }
    answer(last('open'), page({ v: 13, back: true }));
    await sleep(50); await drawn();
    // the controller pushed left at the edge: the page's back
    const nBack = count('back');
    assert.ok(disp.onBack(true) === true, 'pushed left: taken');
    await until(() => count('back') === nBack + 1, 2000, 'the page\'s back');
    // 0.7.12 the tiles: once the server says it has them (tl), asks carry img = the tiles' version held (0: none); a
    // screen above and one below come (pixmaps 3 and 4, uploaded at once: drawn clipped away); a finger's drag moves the
    // picture at once with the tile below right under it, the scroll asked is what was shown, and the picture stays
    // there until the scrolled one comes; the knob moves it at once too
    answer(last('back'), page({ v: 20, sv: 10, sy: 400, tl: true, jpeg: BIG_A }));
    await sleep(50);
    answer(last('state'), page({ v: 21, sv: 10, sy: 400, tl: true }));
    await until(() => (last('state') || {}).since === 21, 2000, 'polling, the tiles asked');
    assert.strictEqual(last('state').img, 0, 'the tiles asked, none held: ' + JSON.stringify(last('state')));
    const nPm = frame().pixmaps.length;
    answer(last('state'), page({ v: 22, sv: 10, sy: 400, tl: true, tiles: { tv: 7, sy: 400, top: false, bottom: false, up: { off: -440, jpeg: BIG_B }, dn: { off: 440, jpeg: BIG_B } } }));
    await until(() => (last('state') || {}).since === 22, 2000, 'polling on');
    assert.strictEqual(last('state').img, 7, 'the tiles\' version held: ' + JSON.stringify(last('state')));
    for (let i = 0; i < 60 && frame().pixmaps.length < nPm + 2; i++) { await sleep(50); await drawn(); }
    const at = (id) => frame().at.find((x) => x[0] === id);
    { const f = frame(), pm = f.pixmaps.slice(nPm).map((x) => x.join('x')).sort();
      assert.deepStrictEqual(pm, ['3x1376x440', '4x1376x440'], 'the tiles: pixmaps 3 and 4: ' + JSON.stringify(f.pixmaps));
      assert.ok(at(2) && at(3) && at(4), 'all three drawn: ' + JSON.stringify(f.at));
      assert.ok(at(3)[2] < at(2)[2] && at(4)[2] > at(2)[2], 'the tiles above and below the picture (clipped away): ' + JSON.stringify(f.at));
      assert.deepStrictEqual(f.bad, [], 'nothing bad'); }
    const y2 = at(2)[2];
    const nSc2 = count('scroll');
    disp._touch(1, 800, 330); disp._touch(2, 800, 280); disp._touch(2, 800, 230); await drawn();
    assert.ok(at(2)[2] < y2 - 50, 'the picture moved up with the finger at once: ' + JSON.stringify(frame().at));
    assert.ok(Math.abs(at(4)[2] - (at(2)[2] + at(2)[4])) < 1, 'the tile below right under it: ' + JSON.stringify(frame().at));
    const moved = at(2)[2];
    disp._touch(3, 800, 230);
    await until(() => count('scroll') === nSc2 + 1, 2000, 'the drag: one scroll');
    const sc2 = last('scroll'), kpx = 440 / at(2)[4];
    assert.ok(Math.abs(sc2.dy - Math.round((y2 - moved) * kpx)) <= 1, 'the scroll asked: what was shown (picture px): ' + JSON.stringify(sc2));
    await drawn();
    assert.ok(Math.abs(at(2)[2] - moved) < 1, 'let go: it stays there until the scrolled picture comes: ' + JSON.stringify(frame().at));
    answer(sc2, page({ v: 23, sv: 11, sy: 400 + sc2.dy, tl: true, jpeg: BIG_B }));
    await sleep(50); await drawn();
    assert.ok(Math.abs(at(2)[2] - y2) < 1, 'the scrolled picture in place: ' + JSON.stringify(frame().at));
    assert.ok(!at(3) && !at(4), 'no tiles of another place: ' + JSON.stringify(frame().at));
    const nSc3 = count('scroll');
    assert.strictEqual(disp.scrollPage(70), true, 'the knob down: taken');
    await drawn();
    assert.ok(at(2)[2] < y2 - 10, 'the knob: moved at once: ' + JSON.stringify(frame().at));
    await until(() => count('scroll') === nSc3 + 1, 2000, 'the knob: one scroll when it stops');
    answer(last('scroll'), page({ v: 24, sv: 12, sy: 400 + sc2.dy + last('scroll').dy, tl: true, jpeg: BIG_A }));
    await sleep(50); await drawn();
    assert.ok(Math.abs(at(2)[2] - y2) < 1, 'the knob\'s picture in place: ' + JSON.stringify(frame().at));
    // 0.7.19 the keyboard on the page: a field tapped (the server says so) opens it right under it; the letters go at once,
    // those typed meanwhile together, in order; no room under the field: the picture goes up
    speed(0);
    let V = 30;
    const tl = { tl: true, sv: 12, sy: 800 };
    const tap = async (x, y, edit) => { const n = count('click'); disp._touch(1, x, y); disp._touch(3, x, y); await until(() => count('click') === n + 1, 2000, 'a tap'); const c = last('click');
        answer(c, page(Object.assign({ v: ++V, edit: edit && edit(c) }, tl))); await sleep(30); await drawn(); return c; };
    const field = (n, o) => (c) => Object.assign({ t: 'text', v: '', n, x: Math.max(0, c.x - 60), y: Math.max(0, c.y - 15), w: 300, h: 30 }, o);
    const kbTop = () => Math.min(...disp.pageTargets.filter((t) => /^br:k:/.test(t.key)).map((t) => t.y)) - 54;
    const area = { y: at(2)[2], h: at(2)[4] };
    await tap(800, area.y + 60, field(1));
    assert.ok(tgt('br:k:й'), 'a field tapped: the keyboard: ' + keys());
    assert.ok(kbTop() > area.y + 60 && kbTop() < area.y + 120, 'right under the place tapped: ' + kbTop());
    assert.ok(Math.abs(at(2)[2] - area.y) < 1, 'room enough: the picture stays');
    big('kb-page');
    const nT = count('type');
    await tapKey('п');
    await until(() => count('type') === nT + 1, 2000, 'the first letter at once');
    assert.deepStrictEqual([last('type').text, last('type').enter], ['п', false]);
    await tapKey('р'); await tapKey('у'); await tapKey('back'); await tapKey('и');
    assert.strictEqual(count('type'), nT + 1, 'one request at a time');
    answer(last('type'), page(Object.assign({ v: ++V, edit: { t: 'text', v: 'п', n: 1, x: 10, y: 30, w: 300, h: 30 } }, tl)));
    await until(() => count('type') === nT + 2, 2000, 'what came meanwhile: together');
    assert.strictEqual(last('type').text, 'ру\bи', 'in order, Backspace in its place');
    assert.ok(texts.indexOf('при') >= 0, 'shown: ' + texts.join('|'));
    answer(last('type'), page(Object.assign({ v: ++V, edit: { t: 'text', v: 'при', n: 1, x: 10, y: 30, w: 300, h: 30 } }, tl)));
    await sleep(30);
    // Backspace held goes on
    { const t = tgt('br:k:back'), n = count('type'); disp._touch(1, t.x + 9, t.y + 9);
      const left = (v) => page(Object.assign({ v: ++V, edit: { t: 'text', v, n: 1, x: 10, y: 30, w: 300, h: 30 } }, tl));
      await until(() => count('type') === n + 1, 2000, 'Backspace'); answer(last('type'), left('пр'));
      await until(() => count('type') === n + 2, 2000, 'held: again'); disp._touch(3, t.x + 9, t.y + 9); answer(last('type'), left('п')); await sleep(30); }
    // the knob: key to key, no place to scroll among them
    assert.ok(!disp._ring().some((q) => q.scroll), 'no scroll place while typing');
    // low on the page: the keyboard under the field still, the picture up with it
    const low = area.y + area.h - 40;
    { const n = count('back'); assert.ok(disp.onBack(true) === true); await drawn();
      assert.ok(!tgt(/^br:k:/) && count('back') === n, 'pushed left at the edge: the keyboard first, not the page\'s back'); }
    const lowC = await tap(800, low, field(2, { t: 'password', len: 3 }));
    const up = area.y - at(2)[2];
    assert.ok(tgt('br:k:q') && up > 100, 'a field at the foot: the picture went up: ' + up);
    assert.ok(kbTop() >= low - up && kbTop() < low - up + 60, 'and the keyboard is right under it: ' + kbTop() + ' / ' + (low - up));
    assert.ok(texts.indexOf('***') >= 0, 'a password: not shown');
    big('kb-low');
    // a tap on the moved picture means the place seen there; nowhere to type: the keyboard goes
    { const c = await tap(800, low - up - 30, () => null);
      assert.ok(Math.abs(c.y - (lowC.y - 30 * 440 / area.h)) <= 2, 'the place seen under the finger: ' + c.y + ' / ' + lowC.y);
      assert.ok(!tgt(/^br:k:/) && Math.abs(at(2)[2] - area.y) < 1, 'beside a field: the keyboard gone, the picture back'); }
    // a field that takes the focus a moment after the tap; Enter: sent, the keyboard gone; driving off: gone too
    await until(() => last('state').wait && !said.has(last('state').seq), 2000, 'polling');
    answer(last('state'), page(Object.assign({ v: ++V, edit: { t: 'search', v: 'abc', n: 2, x: 100, y: 100, w: 300, h: 30 } }, tl)));
    await sleep(30); await drawn();
    assert.ok(tgt('br:k:enter') && texts.indexOf('abc') >= 0, 'a late focus: the keyboard, the field\'s text: ' + texts.join('|'));
    { const n = count('type'); await tapKey('enter'); await until(() => count('type') === n + 1, 2000, 'Enter');
      assert.deepStrictEqual([last('type').text, last('type').enter], ['', true]); assert.ok(!tgt(/^br:k:/), 'gone');
      answer(last('type'), page(Object.assign({ v: ++V }, tl))); await sleep(30); await drawn(); }
    tgt('br:type').run(); await drawn();
    assert.ok(tgt(/^br:k:/), 'the keys button: the keyboard');
    speed(50 * 64); hu.ctx.redraw && hu.ctx.redraw(); tgt('br:k:shift').run(); await drawn(); await sleep(30); await drawn();
    assert.ok(!tgt(/^br:k:/) && texts.indexOf('Набор текста — только на стоянке') >= 0, 'driving off: gone: ' + texts.join('|'));
    speed(0);

    // 0.7.19 through a proxy: no button before the server has them; pressed: tried at once, the panel says how it goes
    const px = (o) => Object.assign({ state: 'off', id: null, n: 0, of: 0, host: 'vkvideo.ru', searching: false, checked: 0, total: 0, up: 22, list: [] }, o);
    const push = async (o) => { await until(() => last('state').wait && !said.has(last('state').seq), 2000, 'polling'); answer(last('state'), page(Object.assign({ v: ++V }, tl, o))); await sleep(30); await drawn(); };
    assert.ok(!tgt('br:proxy'), 'an older server: no button');
    await push({ proxy: null });
    assert.ok(tgt('br:proxy') && texts.indexOf('Прокси') >= 0, 'the button: ' + keys());
    tgt('br:proxy').run();
    await until(() => (last('open') || {}).url === 'mgu:px:on', 2000, 'pressed: through a proxy at once');
    answer(last('open'), page(Object.assign({ v: ++V, proxy: px({ state: 'try', n: 3, of: 22 }) }, tl)));
    await sleep(30); await drawn();
    assert.ok(texts.indexOf('Ищу прокси, который откроет vkvideo.ru: проверено 3 из 22') >= 0 && !tgt('br:watch'), 'how it goes: ' + texts.join('|'));
    const LIST = ['socks5://46.39.252.44:1080', 'http://31.132.151.158:3128', 'socks4://94.41.65.231:4145'].map((id, i) => ({ id, ms: 700 + i * 1000, site: [true, false, null][i] }));
    await push({ proxy: px({ state: 'try', id: LIST[0].id, n: 5, of: 22, list: LIST, searching: true, checked: 340, total: 1388 }) });
    assert.ok(texts.indexOf('Открываю vkvideo.ru через 46.39.252.44:1080…') >= 0 && tgt('br:px:next') && tgt('br:px:off') && !tgt('br:px:find'), 'the one tried: ' + texts.join('|'));
    big('proxy-try');
    await push({ proxy: px({ state: 'on', id: LIST[0].id, n: 5, of: 22, list: LIST }) });
    assert.ok(!tgt(/^br:px:/) && tgt('br:watch') && texts.some((t) => /^через прокси · /.test(t)), 'there: the panel gone, Watch back: ' + texts.join('|'));
    big('proxy-on');
    const nO = count('open');
    tgt('br:proxy').run();
    await until(() => count('open') === nO + 1, 2000, 'on: pressed');
    assert.strictEqual(last('open').url, 'mgu:px:list', 'the panel with the list, nothing loaded again');
    answer(last('open'), page(Object.assign({ v: ++V, proxy: px({ state: 'on', id: LIST[0].id, list: LIST }) }, tl)));
    await sleep(30); await drawn();
    assert.ok(tgt('br:px:use:2') && texts.indexOf('SOCKS5 · 0,7 с · сайт открыл') >= 0 && texts.indexOf('HTTP · 1,7 с · сайт не открыл') >= 0, 'the list: ' + texts.join('|'));
    big('proxy-list');
    { const t = tgt('br:px:use:2'), n = count('click'); disp._touch(1, t.x + 20, t.y + 20); disp._touch(3, t.x + 20, t.y + 20);
      await until(() => last('open').url === 'mgu:px:use:' + LIST[2].id, 2000, 'one picked'); assert.strictEqual(count('click'), n, 'not a tap on the page under it'); }
    answer(last('open'), page(Object.assign({ v: ++V, proxy: px({ state: 'none', n: 22, of: 22, list: LIST }) }, tl)));
    await sleep(30); await drawn();
    assert.ok(texts.indexOf('Ни один из проверенных прокси (22) не открыл vkvideo.ru') >= 0 && tgt('br:px:on') && tgt('br:px:find'), 'none: said: ' + texts.join('|'));
    tgt('br:px:find').run(); await until(() => last('open').url === 'mgu:px:find', 2000, 'new ones');
    answer(last('open'), page(Object.assign({ v: ++V, proxy: px({ list: LIST }) }, tl))); await sleep(30); await drawn();
    assert.ok(disp.onBack(true) === true, 'back'); await drawn();
    assert.ok(!tgt(/^br:px:/) && tgt('br:addr'), 'back: the panel first');
    tgt('br:watch').run(); await until(() => d.cmds('browse').slice(-1)[0].op === 'watch', 2000, 'watch');
    answer(last('watch'), { error: 'x', code: 'direct', exhausted: true }); await sleep(30); await drawn();
    assert.ok(texts.some((t) => /без прокси сайт его не отдаёт/.test(t)), 'the video only by the proxy: said: ' + texts.join('|'));
    if (appWas) Object.defineProperty(hu.ctx, 'app', appWas);
    hu.handlers.BTN_HOME(); await sleep(50);
    assert.deepStrictEqual(frame().bad, [], 'the whole stream: nothing the renderer ends the connection for');
    console.log('ok   browser: the rail\'s last entry, start page, a site opened and drawn, the long-poll, tap / drag / knob, Watch (web, YouTube, no video, DRM), favourites, typing parked, voice, back, the tiles (a drag / the knob move at once), the keyboard under the field, proxies');
}

async function wp12Frames(x) {
    const { hu, d, disp, speed, car } = x;
    d.send({ ev: 'hello', service: '0.5.8', caps: ['health', 'related', 'hist', 'remote', 'loop'] });   // (wp9Frames' caps) and loop: the knob reaches Repeat
    let K = 5000;
    const ccu = (o) => disp._ccu(Object.assign({ frontRotaryEncoderOperation: K, frontRotaryEncoderPushButton: 0, frontRotaryEncoderDeflection: 0 }, o));
    const settle = async () => { await hu.loopFn(); await sleep(5); await hu.loopFn(); };
    const turn = async (n) => { for (let i = 0; i < Math.abs(n); i++) { K += n > 0 ? 1 : -1; ccu({}); await settle(); } };
    const push = async () => { ccu({ frontRotaryEncoderPushButton: 1 }); ccu({}); await sleep(30); await settle(); };
    const tilt = async (dir) => { ccu({ frontRotaryEncoderDeflection: { N: 1, E: 4, S: 7, W: 10 }[dir] }); ccu({}); await sleep(30); await settle(); };
    const here = () => String(disp.focusKey || '').replace(/^tgt:/, '');
    const keys = () => disp.pageTargets.map((t) => t.key);
    const keyOf = (id) => keys().find((k) => k.endsWith(':' + id)) || 'none:' + id;   // a tile's key, whichever row it is on
    const kept = (what) => assert.ok(keys().indexOf(here()) >= 0, what + ': the controller on ' + disp.focusKey + ', not on the page: ' + keys());
    // from the ring's start, turn until the focus rests: every key seen on the way (arrows for a finger aside) visited
    async function sweep(what, want) {
        disp._focus(null);
        const seen = new Set(), visited = new Set();
        let last = null, same = 0;
        for (let i = 0; i < 400 && same < 3; i++) {
            keys().forEach((k) => seen.add(k));
            await turn(1);
            const k = here();
            if (k && k !== 'scroll') visited.add(k);
            same = k === last && k !== 'scroll' ? same + 1 : 0; last = k;   // (on the page's scroll place a turn scrolls it)
        }
        keys().forEach((k) => seen.add(k));
        const missed = [...seen].filter((k) => !visited.has(k) && !/:[<>]$/.test(k));
        assert.deepStrictEqual(missed, [], what + ': not reached by turning (visited ' + [...visited].join(' ') + ')');
        // want: keys, or a tile's id on whichever row it is
        (want || []).forEach((k) => assert.ok(visited.has(k) || [...visited].some((v) => v.endsWith(':' + k)), what + ': ' + k + ' reached: ' + [...visited].join(' ')));
        return visited;
    }
    const vid = (p, i) => (p + i + 'xxxxxxxxxxx').slice(0, 11);
    const vids = (p, n) => Array.from({ length: n }, (_, i) => ({ id: vid(p, i), title: p + ' ' + i, channel: 'C', duration_s: 60 }));
    speed(0);
    d.send({ ev: 'state', state: 'idle' });
    d.send({ ev: 'auth', state: 'signed_in' });
    await sleep(50);
    hu.handlers.BTN_HOME(); await settle();
    d.send({ ev: 'feed', which: 'home', items: vids('HOMEA', 6), shelves: [{ title: 'One', items: vids('HOMEA', 9) }, { title: 'Two', items: vids('HOMEB', 9) }, { title: 'Three', items: vids('HOMEC', 5) }] });
    d.send({ ev: 'feed', which: 'wl', items: vids('LATER', 6) });
    await sleep(80); await settle();
    snap(hu, 'home');
    if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, 'home-full');
    // (0.7.18) one rail from the screen's edge, without copies of the HMI's home and back arrow; while the HMI keeps its
    // back column, the entries' targets are right of it; with the whole screen the app's they are at the edge
    { const P = require(path.join(hu.kitDir, 'record')).Recorder.prototype, op = P.polyline, pl = disp.place, tx = pl.touchX;
      let arrows = 0;
      P.polyline = function (pts) { if (pts.length === 3 && pts[1][0] === 46 && pts[1][1] === 398) arrows++; return op.apply(this, arguments); };
      const rail = () => disp.pageTargets.filter((t) => /^rail:/.test(t.key));
      const frame = async () => {   // (Home drawn anew: from History, as nothing redraws a page that did not change)
        speed(0); disp.pageTargets.find((t) => t.key === 'rail:hist').run(); await settle();
        arrows = 0; hu.handlers.BTN_HOME(); await settle(); };
      try {
        pl.touchX = 84; await frame();
        assert.strictEqual(arrows, 0, 'the back column kept by the HMI: no copy of its arrow');
        assert.ok(rail().length && rail().every((t) => t.x * pl.scale < 10), '(0.7.19) the rail at the edge even so, no gap: ' + rail().map((t) => t.x));
        if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, 'home-column');
        pl.touchX = 0; await frame();
        assert.strictEqual(arrows, 0, 'the whole screen the app\'s: no arrow');
        assert.ok(rail().every((t) => t.x * pl.scale < 10), 'the rail at the edge (0.7.19: no gap left of it): ' + rail().map((t) => t.x));
        if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, 'home-fullwidth');
      } finally { P.polyline = op; pl.touchX = tx; }
      await frame(); }
    // (0.7.22) History's two tabs: the account's History, and the owner's favourite channels by category, asked from his
    // server through the browser's relay (favs.js)
    { const P = require(path.join(hu.kitDir, 'record')).Recorder.prototype, ot = P.text, seen = [];
      P.text = function (t) { seen.push(String(t)); return ot.apply(this, arguments); };
      const tg = (k) => disp.pageTargets.find((t) => (k instanceof RegExp ? k.test(t.key) : t.key === k));
      const redraw = async () => { speed(0); await sleep(40); seen.length = 0; await hu.loopFn(); if (!seen.length) { await sleep(300); await hu.loopFn(); } };
      const says = (re) => seen.some((t) => re.test(t));
      const CAPS = ['health', 'related', 'hist', 'remote', 'loop'];
      const A = 'UC' + 'a'.repeat(22), B = 'UC' + 'b'.repeat(22), Cc = 'UC' + 'c'.repeat(22);
      try {
        d.send({ ev: 'hello', service: '0.6.2', caps: CAPS.concat(['browser']) });
        await sleep(80);
        tg('rail:hist').run(); await settle(); await redraw();
        assert.ok(tg('hist:tab:hist') && tg('hist:tab:fav') && says(/^История$/) && says(/^Избранные каналы$/), 'History: its two tabs: ' + seen.join('|'));
        assert.ok(!tg('hist:cat:0'), 'the History tab: no categories');
        const n0 = d.cmds('browse').length;
        tg('hist:tab:fav').run();
        await until(() => d.cmds('browse').length > n0, 3000, 'the favourites asked');
        const q = d.cmds('browse').slice(-1)[0];
        assert.ok(q.op === 'open' && q.url === 'mgu:fav:list' && q.seq >= 900000000, 'through the browser\'s relay: ' + JSON.stringify(q));
        await redraw();
        assert.ok(says(/^Загружаю избранные каналы…$/), 'meanwhile: ' + seen.join('|'));
        const vids = (p, n) => Array.from({ length: n }, (x, i) => ({ id: p + String(i).padStart(11 - p.length, '0'), title: p + ' video ' + i, ago: i ? i + ' дн. назад' : 'вчера' }));
        d.send({ ev: 'browser', seq: q.seq + 1, op: 'open', favs: { rev: 1, cats: [{ title: 'Не тот ответ', chans: [] }] } });
        d.send({ ev: 'browser', seq: q.seq, op: 'open', favs: { rev: 1, cats: [
            { title: 'АИ технологии', chans: [{ id: A, title: 'Chan One', items: vids('fa', 5) }, { id: B, title: 'Chan Two', items: [] }, { id: 'bad', title: 'x', items: [] }] },
            { title: 'Автомобильные', chans: [{ id: Cc, title: 'Cars One', items: vids('fc', 2).concat([{ id: 'not a video', title: 'x' }]) }] }] } });
        await sleep(80); await redraw();
        assert.ok(tg('hist:cat:0') && tg('hist:cat:1') && !tg('hist:cat:2') && says(/^АИ технологии$/) && says(/^Автомобильные$/), 'the categories: ' + seen.join('|'));
        const row = (ri) => disp.pageTargets.filter((t) => new RegExp('^h:' + ri + ':').test(t.key)).map((t) => t.key.split(':').slice(2).join(':')).filter((k) => k !== '<' && k !== '>');     // (not a shelf's arrows)
        assert.deepStrictEqual(row(0), ['fa000000000', 'fa000000001', 'fa000000002', 'fa000000003', 'fa000000004', '::ch' + A], 'a channel: its five newest and "open the channel"');
        assert.deepStrictEqual(row(1), ['::ch' + B], 'a channel with no videos: its tile only');
        await until(() => d.cmds('thumb').some((c) => c.id === 'fa000000000'), 3000, '(0.7.23) the favourites\' thumbnails asked for');
        assert.ok(['fa000000001', 'fa000000002', 'fa000000003'].every((id) => d.cmds('thumb').some((c) => c.id === id)), 'every tile in view: ' + d.cmds('thumb').map((c) => c.id).slice(-8));
        assert.ok(!tg(/^h:2:/) && says(/Chan One/) && says(/Chan Two/) && says(/^Открыть канал$/), 'two channels (the bad id left out): ' + seen.join('|'));
        if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, 'fav-page');
        tg('hist:cat:1').run(); await redraw();
        assert.deepStrictEqual(row(0), ['fc000000000', 'fc000000001', '::ch' + Cc], 'the other category (what is not a video left out)');
        const nb = d.cmds('browse').length;
        await redraw();
        assert.strictEqual(d.cmds('browse').length, nb, 'a fresh list is not asked for again');
        tg('h:0:::ch' + Cc).run();
        await until(() => d.cmds('channel').some((c) => c.id === Cc), 3000, 'the channel opened');
        tg('rail:hist').run(); await settle(); await redraw();
        assert.ok(tg('hist:cat:1') && row(0)[0] === 'fc000000000', 'back on History: the tab and category as left');
        tg('hist:tab:hist').run(); await redraw();
        assert.ok(!tg('hist:cat:0') && !tg(/^h:\d+:fc/), 'the History tab again');
        // (0.7.23) more categories than fit in the row: arrows to the rest
        tg('hist:tab:fav').run();
        await until(() => d.cmds('browse').length > nb, 3000, 'asked again by the tab');
        d.send({ ev: 'browser', seq: d.cmds('browse').slice(-1)[0].seq, op: 'open', favs: { rev: 2, cats: Array.from({ length: 12 }, (x, i) => ({ title: 'Категория номер ' + (i + 1), chans: [{ id: A, title: 'Chan One', items: vids('fa', 2) }] })) } });
        await sleep(80); await redraw();
        const catsShown = () => disp.pageTargets.filter((t) => /^hist:cat:\d+$/.test(t.key)).map((t) => +t.key.split(':')[2]);
        const first = catsShown();
        assert.ok(first[0] === 0 && first.length >= 3 && first.length < 12 && tg('hist:cat:>') && !tg('hist:cat:<'), 'twelve categories: the first ones and an arrow on: ' + first);
        assert.ok(disp.pageTargets.filter((t) => /^hist:cat:/.test(t.key)).every((t) => (t.x + t.w) * disp.place.scale <= 1920), 'all inside the screen');
        const seenCats = first.slice();
        for (let k = 0; k < 6 && tg('hist:cat:>'); k++) { tg('hist:cat:>').run(); await redraw(); catsShown().forEach((i) => seenCats.push(i)); }
        assert.deepStrictEqual(seenCats, Array.from({ length: 12 }, (x, i) => i), 'the arrow reaches every category once: ' + seenCats);
        assert.ok(tg('hist:cat:<') && !tg('hist:cat:>'), 'the last ones: an arrow back only');
        tg('hist:cat:11').run(); await redraw();
        assert.deepStrictEqual(row(0), ['fa000000000', 'fa000000001', '::ch' + A], 'a category from the far end opens');
        for (let k = 0; k < 6 && tg('hist:cat:<'); k++) { tg('hist:cat:<').run(); await redraw(); }
        assert.deepStrictEqual(catsShown(), first, 'and back to the first ones');
        if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, 'fav-many');
        // the server did not answer: said, with why
        const nb2 = d.cmds('browse').length;
        tg('hist:tab:fav').run();
        await until(() => d.cmds('browse').length > nb2, 3000, 'asked again by the tab');
        d.send({ ev: 'browser', seq: d.cmds('browse').slice(-1)[0].seq, op: 'open', error: 'timeout', net: true });
        await sleep(80); await redraw();
        assert.ok(tg('hist:cat:0'), 'a failed refresh keeps the list known');
        // a service without the browser: nothing asked, said so
        d.send({ ev: 'hello', service: '0.5.18', caps: CAPS });
        await sleep(80);
        const no = d.cmds('browse').length;
        tg('hist:tab:fav').run(); await sleep(80); await redraw();
        assert.strictEqual(d.cmds('browse').length, no, 'an old service: not asked');
        tg('hist:tab:hist').run(); await redraw();
        hu.handlers.BTN_HOME(); await settle();
        console.log('ok   History: two tabs; favourite channels by category from the owner\'s server, five newest each');
      } finally {
        P.text = ot; d.send({ ev: 'hello', service: '0.6.2', caps: CAPS }); await sleep(60);
        for (let i = d.got.length - 1; i >= 0; i--) if (d.got[i].cmd === 'browse' && d.got[i].url === 'mgu:fav:list') d.got.splice(i, 1);     // (the browser's tests count their own)
      }
    }
    // (0.7.20) the car's Wi-Fi: a pill at the top of Home (the uplink's state from the service, cap wifi 0.6.2), its panel
    // like the MGU Store's (join a saved network, a new one with its password on our keyboard, forget, on/off, scan)
    { const P = require(path.join(hu.kitDir, 'record')).Recorder.prototype, ot = P.text, seen = [];
      P.text = function (t) { seen.push(String(t)); return ot.apply(this, arguments); };
      const tg = (k) => disp.pageTargets.find((t) => (k instanceof RegExp ? k.test(t.key) : t.key === k));
      const draw = async () => { seen.length = 0; hu.handlers.BTN_HOME && 0; await settle(); await sleep(30); seen.length = 0; await redraw(); };
      const redraw = async () => { speed(0); await sleep(40); seen.length = 0; const st0 = seen.length; await hu.loopFn(); if (seen.length === st0) { await sleep(300); await hu.loopFn(); } };
      const says = (re) => seen.some((t) => re.test(t));
      const wifiCmds = () => d.cmds('wifi');
      const big = (n) => { if (process.env.FULLSNAP) require(process.env.FULLSNAP)(hu, n); };
      const net = (ssid, bars, o) => Object.assign({ ssid, bars, secure: true, saved: false, current: false }, o);
      const state = (o, w) => Object.assign({ ev: 'wifi_state', up: true, state: 'searching', kind: null, name: null, error: null, auto: true,
          wifi: Object.assign({ enabled: true, link: 'idle', ssid: null, ip: null, bars: 0, freq: null, paused: null, scanning: false, error: null, allow5ghz: false, fiveOnly: false, networks: [], saved: [] }, w) }, o);
      try {
        // an older service: no pill (the uplink's file is not there on this host either), nothing asked
        await draw();
        assert.ok(!tg('wf:pill') && !wifiCmds().length, 'no cap wifi, no state: no pill');
        // the service has it: the state is asked once; online on Wi-Fi: a quiet green pill with the network's name
        d.send({ ev: 'hello', service: '0.6.2', caps: ['health', 'related', 'hist', 'remote', 'loop', 'wifi'] });
        await until(() => wifiCmds().some((c) => c.op === 'status'), 3000, 'the state asked');
        assert.strictEqual(wifiCmds().length, 1);
        d.send(state({ state: 'online', kind: 'wifi', name: 'iPhone (dmitry)' }, { link: 'online', ssid: 'iPhone (dmitry)', ip: '172.20.10.2', bars: 3, freq: 2437,
            networks: [net('iPhone (dmitry)', 3, { saved: true, current: true }), net('ROVE_R2-4K', 1)], saved: ['iPhone (dmitry)', "Anna's iPhone"] }));
        await sleep(60); await draw();
        const pill = tg('wf:pill');
        assert.ok(pill && says(/^Wi-Fi · iPhone \(dmitry\)$/), 'online: ' + seen.join('|'));
        assert.ok(pill.y * disp.place.scale < 90 && (pill.x + pill.w) * disp.place.scale > 1700, 'top right of Home: ' + JSON.stringify([pill.x, pill.y, pill.w]));
        big('wifi-pill-on');
        // the other pages: no pill while online
        disp.pageTargets.find((t) => t.key === 'rail:hist').run(); await settle(); await redraw();
        assert.ok(!tg('wf:pill'), 'History, online: no pill');
        // no internet: the pill says so, on the other pages too
        d.send(state({}, { networks: [net('ROVE_R2-4K', 1)], saved: ['iPhone (dmitry)', "Anna's iPhone"] }));
        await sleep(60); await redraw();
        assert.ok(tg('wf:pill') && says(/^Нет интернета · ищу Wi-Fi$/), 'History, offline: ' + seen.join('|'));
        hu.handlers.BTN_HOME(); await settle(); await draw();
        assert.ok(tg('wf:pill') && says(/^Нет интернета · ищу Wi-Fi$/), 'Home, offline: ' + seen.join('|'));
        big('wifi-pill-off');
        for (const [w, re, o] of [[{ enabled: false, link: 'off' }, /Wi-Fi выключен/], [{ link: 'connecting', ssid: 'iPhone (dmitry)' }, /^Подключаюсь · iPhone \(dmitry\)$/],
            [{ link: 'unavailable' }, /занят машиной/], [{ paused: 'carplay', saved: ['a'] }, /ждёт CarPlay/], [{ saved: [] }, /выберите Wi-Fi/], [null, /^Интернет · USB-адаптер$/, { state: 'online', kind: 'usb' }]]) {
            d.send(state(o || {}, w)); await sleep(60); await draw();
            assert.ok(says(re), String(re) + ': ' + seen.join('|'));
        }
        d.send({ ev: 'wifi_state', up: false, auto: true }); await sleep(60); await draw();
        assert.ok(says(/^Нет интернета$/), 'no uplink: ' + seen.join('|'));
        // the knob reaches the pill
        d.send(state({}, { networks: [net('iPhone (dmitry)', 3, { saved: true }), net("Anna's iPhone", 2, { saved: true }), net('ROVE_R2-4K', 1), net('Cafe', 2, { secure: false })], saved: ['iPhone (dmitry)', "Anna's iPhone", 'Home'] }));
        await sleep(60); await draw();
        await sweep('Home with the Wi-Fi pill', ['wf:pill']);
        // a tap: the panel in the page's place, a scan asked; the networks: the scan's, then the saved one out of range
        const n0 = wifiCmds().length;
        tg('wf:pill').run(); await redraw();
        assert.deepStrictEqual(wifiCmds().slice(n0), [{ cmd: 'wifi', op: 'scan' }], 'opened: a scan');
        d.send({ ev: 'wifi', op: 'scan', ok: true }); await sleep(60); await redraw();
        assert.ok(tg('wf:close') && tg('wf:scan') && tg('wf:off') && tg('wf:5g') && tg('wf:auto') && !tg(/^h:\d/), 'the panel, no tiles under it: ' + keys());
        assert.ok(['iPhone (dmitry)', "Anna's iPhone", 'ROVE_R2-4K', 'Cafe', 'Home'].every((n) => seen.indexOf(n) >= 0), 'the networks: ' + seen.join('|'));
        assert.ok(says(/^Сохранена · сильный$/) && says(/^С паролем · слабый$/) && says(/^Открытая · хороший$/) && says(/^Сохранена · не рядом$/), seen.join('|'));
        assert.ok(tg('wf:n:0') && tg('wf:n:3') && !tg('wf:n:4') && tg('wf:f:4') && !tg('wf:f:2'), 'a network out of range cannot be joined, only forgotten; Forget only on saved ones: ' + keys());
        big('wifi-panel');
        // a saved network: joined at a tap, no password
        const sends = () => wifiCmds().slice(n0 + 1);
        tg('wf:n:1').run(); await redraw();
        assert.deepStrictEqual(sends(), [{ cmd: 'wifi', op: 'connect', ssid: "Anna's iPhone" }]);
        tg('wf:n:0').run(); await redraw();
        assert.strictEqual(sends().length, 1, 'one request at a time');
        d.send({ ev: 'wifi', op: 'connect', ok: true }); await sleep(60); await redraw();
        assert.ok(says(/^Подключаюсь к «Anna's iPhone»…$/), seen.join('|'));
        // an open one too; a secured new one: its password on our keyboard (8 at least), sent once, shown nowhere after
        tg('wf:n:3').run(); await redraw();
        assert.deepStrictEqual(sends()[1], { cmd: 'wifi', op: 'connect', ssid: 'Cafe' });
        d.send({ ev: 'wifi', op: 'connect', ok: false, error: 'could not join Cafe (timed out)' }); await sleep(60); await redraw();
        assert.ok(says(/^Сеть не ответила/), seen.join('|'));
        tg('wf:n:2').run(); await redraw();
        assert.ok(tg('br:k:q') && !tg('wf:n:0') && says(/^Пароль сети «ROVE_R2-4K»$/), 'the keyboard (Latin for a password): ' + keys());
        const key = async (k) => { const t = tg('br:k:' + k); assert.ok(t, 'the key ' + k + ': ' + keys()); disp._touch(1, t.x + t.w / 2, t.y + t.h / 2); disp._touch(3, t.x + t.w / 2, t.y + t.h / 2); await redraw(); };
        for (const k of ['r', 'o', 'v', 'e']) await key(k);
        await key('enter'); await redraw();
        assert.strictEqual(sends().length, 2, 'four letters: not sent');
        assert.ok(says(/^Пароль: от 8 до 63/) && tg('br:k:q'), 'and said why: ' + seen.join('|'));
        big('wifi-password');
        await key('num'); for (const k of ['1', '2', '3', '4']) await key(k);
        await key('enter'); await redraw();
        assert.deepStrictEqual(sends()[2], { cmd: 'wifi', op: 'connect', ssid: 'ROVE_R2-4K', psk: 'rove1234' });
        assert.ok(!tg('br:k:q') && tg('wf:n:0'), 'the keyboard gone, the list back');
        d.send({ ev: 'wifi', op: 'connect', ok: false, error: 'could not join ROVE_R2-4K (wrong password)' }); await sleep(60); await redraw();
        assert.ok(says(/^Неверный пароль$/) && !seen.some((t) => /rove1234/.test(t)), seen.join('|'));
        // driving: no typing
        speed(50 * 64); await sleep(20);
        tg('wf:n:2').run(); await hu.loopFn();
        assert.ok(!tg('br:k:q'), 'driving: no keyboard');
        speed(0);
        // Forget: twice
        tg('wf:f:0').run(); await redraw();
        assert.strictEqual(sends().length, 3, 'once: asked "sure?"');
        tg('wf:f:0').run(); await redraw();
        assert.deepStrictEqual(sends()[3], { cmd: 'wifi', op: 'forget', ssid: 'iPhone (dmitry)' });
        d.send({ ev: 'wifi', op: 'forget', ok: true }); await sleep(60); await redraw();
        // the switches
        tg('wf:5g').run(); await redraw(); d.send({ ev: 'wifi', op: '5ghz', ok: true }); await sleep(60); await redraw();
        tg('wf:auto').run(); await redraw(); d.send({ ev: 'wifi', op: 'auto', ok: true }); await sleep(60); await redraw();
        tg('wf:off').run(); await redraw(); d.send({ ev: 'wifi', op: 'enable', ok: true }); await sleep(60); await redraw();
        assert.deepStrictEqual(sends().slice(4), [{ cmd: 'wifi', op: '5ghz', on: true }, { cmd: 'wifi', op: 'auto', on: false }, { cmd: 'wifi', op: 'enable', on: false }]);
        d.send(state({}, { enabled: false, link: 'off', saved: ['iPhone (dmitry)'] })); await sleep(60); await redraw();
        assert.ok(tg('wf:on') && !tg('wf:scan') && !tg('wf:n:0'), 'switched off: only Use Wi-Fi: ' + keys());
        tg('wf:on').run(); await redraw();
        assert.deepStrictEqual(sends()[7], { cmd: 'wifi', op: 'enable', on: true });
        d.send({ ev: 'wifi', op: 'enable', ok: true });
        // the controller pushed left at the edge closes the panel (Home under it again); another page closes it too
        d.send(state({}, { networks: [net('iPhone (dmitry)', 3, { saved: true })], saved: ['iPhone (dmitry)'] })); await sleep(60); await redraw();
        assert.ok(tg('wf:n:0'));
        assert.strictEqual(disp.onBack(true), true, 'back: taken');
        await redraw();
        assert.ok(!tg('wf:close') && tg('wf:pill') && tg(/^h:\d/), 'closed: Home again: ' + keys());
        tg('wf:pill').run(); await redraw();
        d.send({ ev: 'wifi', op: 'scan', ok: true }); await sleep(60);
        disp.pageTargets.find((t) => t.key === 'rail:hist').run(); await settle(); await redraw();
        assert.ok(!tg('wf:close'), 'another page: the panel gone');
        hu.handlers.BTN_HOME(); await settle(); await redraw();
        assert.ok(!tg('wf:close') && tg('wf:pill'));
        // (0.7.21) a play that fails for the network: no raw error, the Wi-Fi panel as the screen, with Try again; once the
        // car is online the video is tried again by itself, once
        d.send(state({}, { networks: [net('iPhone (dmitry)', 3, { saved: true })], saved: ['iPhone (dmitry)'] })); await sleep(60); await redraw();
        const tile = tg(/^h:\d+:HOMEA0/); assert.ok(tile, keys());
        const plays = () => d.cmds('play').length, p0 = plays(), sc0 = wifiCmds().filter((c) => c.op === 'scan').length;
        tile.run(); await until(() => plays() === p0 + 1, 2000, 'played');
        const pid = d.cmds('play').slice(-1)[0].id;
        d.send({ ev: 'state', state: 'error', id: pid, title: 'HOMEA 0' });
        d.send({ ev: 'error', msg: 'extract: ERROR: [youtube] ' + pid + ': Unable to download API page: [Errno -3] Temporary failure in name resolution (caused by X)', offline: true });
        await sleep(80); await redraw();
        assert.ok(says(/^Видео не загрузилось: у машины нет интернета$/) && !seen.some((t) => /Errno|extract|Error:/.test(t)), 'the Wi-Fi screen, no raw error: ' + seen.join('|'));
        assert.ok(tg('wf:again') && tg('wf:logs') && tg('wf:n:0') && tg('wf:scan') && tg('wf:close') && !tg('ov:play'), keys());
        await until(() => wifiCmds().filter((c) => c.op === 'scan').length === sc0 + 1, 2000, 'a scan asked as it shows');
        d.send({ ev: 'wifi', op: 'scan', ok: true }); await sleep(60); await redraw();
        big('wifi-novideo');
        tg('wf:again').run(); await until(() => plays() === p0 + 2, 2000, 'Try again plays it');
        d.send({ ev: 'state', state: 'error', id: pid, title: 'HOMEA 0' }); d.send({ ev: 'error', msg: 'fetch: offline', offline: true });
        await sleep(80); await redraw(); await redraw();
        assert.strictEqual(plays(), p0 + 2, 'still offline: not tried by itself');
        d.send(state({ state: 'online', kind: 'wifi', name: 'iPhone (dmitry)' }, { link: 'online', ssid: 'iPhone (dmitry)', bars: 3, networks: [net('iPhone (dmitry)', 3, { saved: true, current: true })], saved: ['iPhone (dmitry)'] }));
        for (let i = 0; i < 20 && plays() < p0 + 3; i++) await redraw();
        assert.strictEqual(plays(), p0 + 3, 'online again: tried by itself');
        // online, and it fails for something else: the usual error with Try again
        d.send({ ev: 'state', state: 'error', id: pid, title: 'HOMEA 0' }); d.send({ ev: 'error', msg: 'fetch: this video is private' });
        await sleep(80); await redraw();
        assert.ok(tg('ov:play') && !tg('wf:again') && seen.some((t) => /private/.test(t)), 'another error: as before: ' + keys());
        await redraw(); assert.strictEqual(plays(), p0 + 3, 'and no loop');
        d.send({ ev: 'state', state: 'idle' }); await sleep(40);
        hu.handlers.BTN_HOME(); await settle(); await redraw();
        // an older service again (a reconnect): the pill goes, nothing is asked
        d.send({ ev: 'hello', service: '0.6.1', caps: ['health', 'related', 'hist', 'remote', 'loop'] });
        await sleep(60); await draw();
        assert.ok(!tg('wf:pill'), 'an older service: no pill');
      } finally { P.text = ot; speed(0); } }
    // Home: three shelves (two of them past the screen's edge), Watch later, the rail
    const home = await sweep('Home', ['rail:search', 'rail:hist', vid('HOMEA', 8), vid('HOMEB', 8), vid('HOMEC', 4)]);
    // the knob goes tile to tile from its first turn: no page-wide scroll place, so no frame round the page
    disp._focus(null); await turn(1);
    assert.ok(here() && here() !== 'scroll' && keys().indexOf(here()) >= 0, 'first turn on Home: a tile or the rail, not the page frame: ' + here());
    assert.ok(!disp._ring().some((p) => p.scroll), 'Home has no scroll place in the knob\'s ring');
    // a finger still drags the page (the sweep left it at its bottom): dragged down, a tile of the third row moves down
    { const t3 = () => disp.pageTargets.find((t) => /^h:2:/.test(t.key)), y0 = t3().y, pl = disp.place, X = pl.ox + pl.w * 0.6, Y = pl.oy + pl.h * 0.3;
      disp._touch(1, X, Y); disp._touch(2, X, Y + 80); disp._touch(2, X, Y + 200); disp._touch(3, X, Y + 200); await settle(); await sleep(300); await settle();
      assert.ok(t3().y > y0 + 50, 'dragged down: the page moved (' + y0 + ' -> ' + t3().y + ')');
      // the controller's touchpad: touch mode on while the page shows; two fingers up = the page goes up with them
      // (natural, as on an iPhone), down = it comes back; one finger or a lifted hand (Z1 = 2): nothing
      await until(() => car.sets.indexOf('de.bmw.infotainment.controlelements.FrontCCU.ccsControlTouchCCU=TOUCH_AKTIV') >= 0, 2000, 'touch mode on while RideTube shows');
      assert.ok(car.padH, 'the touchpad watched');
      const pad = (y1, y2, z) => car.padH({ statusSystemModeFrontSide: 3, touchCoordinatesX1FrontSide: 200, touchCoordinatesY1FrontSide: y1, touchCcoordinatesX2FrontSide: y2 ? 280 : 0, touchCoordinatesY2FrontSide: y2 || 0, touchCoordinatesZ1FrontSide: z || 0 });
      const lift = () => car.padH({ statusSystemModeFrontSide: 3 });
      const stroke = async (a, b, two, z) => { for (let k = 0; k <= 10; k++) { const y = a + (b - a) * k / 10; pad(y, two ? y + 4 : 0, z); } lift(); await settle(); await sleep(300); await settle(); };
      const yA = t3().y;
      await stroke(100, 300, false);
      assert.strictEqual(t3().y, yA, 'one finger on the pad: no scroll');
      await stroke(100, 300, true, 2);
      assert.strictEqual(t3().y, yA, 'a hovering hand (Z1 = 2): no scroll');
      await stroke(100, 300, true);
      assert.ok(t3().y < yA - 100, 'two fingers up: the tiles went up (' + yA + ' -> ' + t3().y + ')');
      const yB = t3().y;
      await stroke(300, 200, true);
      assert.ok(t3().y > yB + 50, 'two fingers down: they came back down (' + yB + ' -> ' + t3().y + ')');
      const yC = t3().y;
      await stroke(200, 203, true);
      assert.strictEqual(t3().y, yC, 'a resting hand (3 units): no scroll');

      // one finger, slowly: the pointer moves, what is under it gets the controller, the page stays put;
      // a short tap on the pad plays the tile it is on; a turn of the knob hides it
      const one = async (x, y) => { car.padH({ statusSystemModeFrontSide: 3, touchCoordinatesX1FrontSide: x, touchCoordinatesY1FrontSide: y, touchCoordinatesZ1FrontSide: 0 }); await sleep(20); };
      const visible = (q) => { const r = disp._rectOf(q); return r && /^tgt:h:\d+:[A-Za-z0-9_-]{11}$/.test(q.k) && r.x >= disp.place.touchX * 1.2 && r.x + r.w * 2.2 < disp.place.w && r.y >= 100 && r.y + r.h < disp.place.h; };
      const from = disp._ring().find(visible);
      assert.ok(from, 'a whole tile on screen with one to its right');
      disp.ptr = null; disp._focus(from); await settle(); await sleep(100); await settle();   // (the one-finger stroke above left it showing)
      await one(200, 200); await sleep(250);
      for (let k = 1; k <= 10; k++) await one(200 + k * 10, 200);   // right, 0.5 pad unit/ms: about one tile
      lift(); await settle(); await sleep(80); await settle();
      assert.ok(disp.ptrShown(), 'one finger: the pointer shows');
      const fk = disp.focusKey, pr = disp.ptr, at = disp._ring().find((q) => q.k === fk), ar = at && disp._rectOf(at);
      assert.ok(ar && pr.x >= ar.x && pr.x < ar.x + ar.w && pr.y >= ar.y && pr.y < ar.y + ar.h, 'the controller is on what the pointer is on: ' + fk + ' ' + JSON.stringify(pr));
      assert.ok(fk !== from.k && fk.split(':')[2] === from.k.split(':')[2], 'moved right along the row: ' + from.k + ' -> ' + fk);
      assert.strictEqual(t3().y, yC, 'the pointer moved: the page did not');
      const tile = /^tgt:[a-z]+:\d+:([A-Za-z0-9_-]{11})$/.exec(fk || '');
      assert.ok(tile, 'the pointer landed on a video: ' + fk);
      { const RP = require(path.join(hu.kitDir, 'record')).Recorder.prototype, seen = [], os = RP.strokeRoundRect; RP.strokeRoundRect = function (x, y, w, h, r, lw, c) { seen.push([w, lw, c]); return os.apply(this, arguments); };
        disp._focus(null); await settle(); disp._focus(at); await sleep(300); await settle(); RP.strokeRoundRect = os;
        assert.ok(seen.some(([w, lw, c]) => c === '#ffffff' && lw === 4 && w > 300), 'the selected tile: a white frame'); }
      const nPlay = d.cmds('play').length;
      await one(300, 300); lift();
      await until(() => d.cmds('play').length > nPlay, 2000, 'a tap on the pad plays the video under the pointer');
      assert.strictEqual(d.cmds('play').slice(-1)[0].id, tile[1], 'the one under the pointer');
      hu.handlers.BTN_HOME && hu.handlers.BTN_HOME(); await settle();
      await one(200, 200); await sleep(250); for (let k = 1; k <= 5; k++) await one(200 + k * 4, 200); lift(); await settle();
      assert.ok(disp.ptrShown(), 'the pointer back');
      await turn(1);
      assert.ok(!disp.ptrShown(), 'a turn of the knob: the pointer goes'); }
    // the volume (the audio manager's events): MainSink only, 0..100 visual volume (MSP 44 / NT 91 / NT 1), raw fallback, 2 s
    { await until(() => car.ev.volumeChanged && car.ev.mainSinkSoundPropertyChanged && car.ev.sinkNotification, 2000, 'volume events subscribed');
      const pill = () => { car.drawn.length = 0; return settle().then(() => sleep(300)).then(settle).then(() => car.drawn.slice()); };
      car.ev.volumeChanged({ sinkID: 1024, volume: 33 });
      assert.ok((await pill()).indexOf('33') < 0, 'non-MainSink volume ignored');
      // startup MSP 44 seed (20) must not suppress raw volumeChanged before a visual event arrives
      car.ev.volumeChanged({ sinkID: 1, volume: 13 });
      assert.ok((await pill()).indexOf('13') >= 0, 'raw fallback volume up still works when only seeded at startup');
      car.ev.sinkMuteStateChanged({ sinkID: 1, muteState: 'MS_MUTED' });
      assert.ok((await pill()).indexOf('-') >= 0, 'mute works in raw fallback mode');
      car.ev.sinkMuteStateChanged({ sinkID: 1, muteState: 'MS_UNMUTED' });
      assert.ok((await pill()).indexOf('13') >= 0, 'unmute in raw fallback shows raw level, not stale visual seed');
      car.ev.sinkNotification({ sinkID: 1, notification: { type: 1, value: 25 } });
      assert.ok((await pill()).indexOf('25') >= 0, 'visual volume (NT 1): the pill shows 25');
      car.ev.sinkNotification({ sinkID: 1, notification: { type: 91, value: 100 } });
      car.ev.mainSinkSoundPropertyChanged({ sinkID: 1, soundProperty: { type: 44, value: 100 } });
      car.ev.volumeChanged({ sinkID: 1, volume: 60 });
      const at100 = await pill();
      assert.ok(at100.indexOf('100') >= 0 && at100.indexOf('60') < 0, 'visual 100 kept; raw volumeChanged suppressed once visual event seen');
      if (process.env.PILL_PNG) {   // a look at it: the page's last frame, drawn in software (the car draws the same words)
        const { Canvas } = require(path.join(hu.kitDir, 'canvas')), { play } = require(path.join(hu.kitDir, 'record'));
        const rec = hu.lastCv || null;
        const L = disp.layers ? Object.values(disp.layers).find((l) => l && l.frame) : null;
        const src = rec || (L && L.frame);
        if (src) { const c = new Canvas(src.w || 1600, src.h || 520); play(src.words(), c); fs.writeFileSync(process.env.PILL_PNG, c.png()); }
        else console.log('PILL_PNG: no frame', Object.keys(disp).filter((k) => /frame|layer|last/i.test(k)).join(','));
      }
      car.ev.sinkNotification({ sinkID: 1, notification: { type: 91, value: 32767 } });
      car.ev.mainSinkSoundPropertyChanged({ sinkID: 1, soundProperty: { type: 44, value: -99 } });
      car.ev.mainSinkSoundPropertyChanged({ sinkID: 1, soundProperty: { type: 44, value: 42 } });
      const at42 = await pill();
      assert.ok(at42.indexOf('42') >= 0 && at42.indexOf('32767') < 0 && at42.indexOf('-99') < 0, 'visual down to 42; invalid sentinels ignored');
      car.ev.sinkMuteStateChanged({ sinkID: 1024, muteState: 'MS_MUTED' });
      assert.ok((await pill()).indexOf('42') >= 0, 'non-MainSink mute ignored');
      car.ev.sinkMuteStateChanged({ sinkID: 1, muteState: 'MS_MUTED' });
      const m = await pill();
      assert.ok(m.indexOf('-') >= 0 && m.indexOf('42') < 0, 'muted: no level');
      await sleep(2100);
      assert.ok((await pill()).indexOf('-') < 0, 'gone 2 s later');
      speed(0); await settle(); }                       // (the speed read again: an old one counts as moving)
    assert.ok([...home].filter((k) => /^h:\d+:/.test(k)).length >= 9 + 9 + 5 + 6, 'every Home tile');
    // a tile pushed: the player, the controller on its controls; pushed left: back on that tile
    disp.focusPage(keyOf(vid('HOMEB', 2))); await settle();
    fs.writeFileSync(process.env.MGU_YT_VIDEO, '');
    await push();
    await until(() => d.cmds('play').slice(-1)[0] && d.cmds('play').slice(-1)[0].id === vid('HOMEB', 2), 2000, 'pushed: plays');
    d.send({ ev: 'state', state: 'playing', id: vid('HOMEB', 2), title: 'HOMEB 2' }); d.send({ ev: 'time', elapsed: 1000, total: 60000 });
    await sleep(300); await settle(); await sleep(10); await settle();
    kept('tile to the player');
    const pl = await sweep('player', ['ov:back', 'ov:close', 'ov:repeat', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:audio', 'ov:bar']);
    assert.ok(pl.size >= 8, 'the overlay');
    // driving: the same controls remain reachable
    speed(50 * 64); await sleep(300); await settle(); await sleep(10); await settle();
    kept('player while driving');
    await sweep('player while driving', ['ov:back', 'ov:close', 'ov:repeat', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:audio', 'ov:bar']);
    speed(0); await sleep(300); await settle();
    await tilt('W');
    assert.ok(here().endsWith(':' + vid('HOMEB', 2)), 'pushed left: back on the tile: ' + here());
    const openTarget = async (key) => {
        assert.ok(keys().includes(key), 'navigation target ' + key);
        disp.focusPage(key); await settle(); await push(); await sleep(50); await settle(); kept('opened ' + key);
    };
    const searchSection = async (id) => { await openTarget('rail:search'); await openTarget('search:' + id); };
    await searchSection('subs');
    d.send({ ev: 'feed', which: 'subs', items: vids('SUBSA', 7) });
    d.send({ ev: 'channels', items: Array.from({ length: 6 }, (_, i) => ({ id: ('UCchan' + i + 'x'.repeat(24)).slice(0, 24), title: 'Chan ' + i })) });
    await sleep(80); await settle();
    await sweep('Subscriptions', ['::find', ('UCchan5' + 'x'.repeat(24)).slice(0, 24), vid('SUBSA', 3), vid('SUBSA', 6)]);
    // a channel pushed: its page, the controller on it; pushed left at its edge: Subscriptions again
    disp.focusPage(keyOf(('UCchan2' + 'x'.repeat(24)).slice(0, 24))); await settle(); await push();
    await sleep(50); await settle();
    kept('channel opened');
    d.send({ ev: 'channel', id: ('UCchan2' + 'x'.repeat(24)).slice(0, 24), items: vids('CHANV', 6) });
    await sleep(80); await settle();
    await sweep('a channel', ['::hide', vid('CHANV', 5)]);
    await searchSection('wl');
    await sweep('Watch later', [vid('LATER', 0), vid('LATER', 5)]);
    await searchSection('pl');
    d.send({ ev: 'playlists', items: Array.from({ length: 5 }, (_, i) => ({ id: 'PLtest' + i + 'aaaaaaaaaa', title: 'List ' + i, count: 3 })) });
    await sleep(80); await settle();
    await sweep('Playlists', ['PLtest0aaaaaaaaaa', 'PLtest4aaaaaaaaaa']);
    disp.focusPage(keyOf('PLtest4aaaaaaaaaa')); await settle(); await push(); await sleep(50); await settle();
    kept('playlist opened');
    d.send({ ev: 'playlist', id: 'PLtest4aaaaaaaaaa', items: vids('PLV', 6) });
    await sleep(80); await settle();
    await sweep('a playlist', [vid('PLV', 0), vid('PLV', 5)]);
    await openTarget('rail:hist');
    d.send({ ev: 'feed', which: 'hist', items: vids('HISTV', 5) });
    await sleep(80); await settle();
    snap(hu, 'hist');
    await sweep('History', [vid('HISTV', 4)]);
    await openTarget('rail:search');
    snap(hu, 'search');
    await sweep('Search', ['search:subs', 'search:wl', 'search:pl', '::type', '::menu', '::clear']);
    // the health check (from the HMI menu): the controller onto the page
    hu.handlers.BTN_HEALTH(); d.send({ ev: 'health', key: 'dns', ok: true, text: 'ok' }); d.send({ ev: 'health', done: true });
    await sleep(80); await settle(); await sleep(10); await settle();
    kept('health opened');
    await sweep('Health check', ['health:run']);
    // the question pages: the controller onto them (never onto I agree), pushed left: back (as Cancel / OK)
    hu.handlers.BTN_LOGS(); await sleep(50); await settle(); await sleep(10); await settle();
    assert.strictEqual(here(), 'logs:cancel', 'logs: the controller on Cancel');
    await sweep('logs', ['logs:send', 'logs:cancel']);
    await tilt('W');
    assert.ok(keys().indexOf('health:run') >= 0 && keys().indexOf('logs:send') < 0, 'logs pushed left: back to the health check: ' + keys());
    kept('logs left');
    // (the clock warning shows once a session: its controller checks are in the wrong-clock block above)
    console.log('ok   WP12 controller: every target of Home, Subs, a channel, Later, Playlists, a playlist, History, Search, health, logs and the player reached by turning; focus kept on every page change; pushed left goes back');
}
