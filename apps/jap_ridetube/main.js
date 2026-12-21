'use strict';
/**
 * RideTube - search and play videos through the car daemon jap-ridetube-d (ytd.js, a root service), which
 * fetches them on the car itself, plays the sound through BMW's own media player (the car's audio source)
 * and decodes the picture (ytdec) into
 * /dev/shm/mgu-video-ridetube, which the renderer (mgu-render) draws in this app's layer (op 19).
 *
 * Screens (a TV-style dark look: YouTube's dark greys, neon pink and cyan, big 16:9 tiles):
 *   VIEW  (first) drawn page. Browsing: an icon rail on the left (Search, Home, Subscriptions,
 *         Watch later, Playlists; the page shown lit, a pink mark) and, right of it, rows of tiles: a 320 x 180
 *         thumb (its length in a pill), the title in up to two lines, "channel · 125K views · 1 day ago".
 *           home     shelves, each titled, turned sideways on their own: Continue watching, the account's
 *                    Home shelves (daemon `feed` shelves; an older daemon: its flat list as a grid), Watch later
 *           subs     the account's Subscriptions shelves (or the flat list as a grid)
 *           wl       a grid, four a row: Watch later
 *           results  the Search page (search.js): Type a search (parked only), Menu (the HMI menu), the recent
 *                    searches, Clear; then the last search's results, a grid
 *           pl       the account's playlists, a grid (the first video's picture, the video count); one opens as
 *           list     its videos, a grid (the controller pushed left at the rail: back to Playlists)
 *           library  (cap download) Continue watching and On this car: the downloads, played with no network;
 *                    0.7.9: tabs From YouTube / From computer (cap upload) and the car's free space
 *           Not signed in, on a feed page: the sign-in card, a QR code for google.com/device and the code to
 *           enter there (the daemon's TV device sign-in: it keeps the account, the app never sees a token).
 *           The page scrolls (a finger, the controller turned on the page); the controller pushed or turned onto
 *           a tile brings it into view (ctx.onPageFocus), the arrows at a shelf's edges turn it for a finger.
 *           Thumbs are asked only for the tiles drawn, and drawn from a pool of 56 picture ids.
 *           player   where the kit runs the screen: the video over the whole screen (no header, no bar), under
 *                    the overlay: back to the list and the title / channel (top), -10 s, play / pause,
 *                    +10 s (held: previous / next video) (middle), the progress bar with the times (bottom). A tap or the controller shows
 *                    it; it hides 4 s later while the picture plays (a tap beside the controls hides it at once);
 *                    preparing, paused, driving or no picture: it stays, with the "Preparing... N %" ring.
 *                    While preparing: Road trip (game.js) under the controls with progress in a corner.
 *                    A tap or the steering wheel's rocker starts the run and changes lanes.
 *                    0.7.12: a computer's video or a web page's: no Ask, Comments or Learn English (nothing of
 *                    YouTube is there for them), a web video no Download (OWN_RE, WEB_RE).
 *                    The controller pushed left goes back to the list (the HMI's BACK key closes the screen).
 *                    Where the HMI runs the screen: the video in a box under the header, over the HMI's bar.
 *         bar: none where the kit runs the screen (the rail and the overlay have its jobs; a "Playing" rail entry
 *         while something plays), so the pages reach the screen's bottom. Where the HMI runs the screen: all five
 *         (Play/Pause, -10 s, +10 s, the list / Now playing, Search), and the header has the page tabs (G.frame).
 *   MAIN  HMI menu (the Search page's Menu): the HMI's speller, Now playing, Results, Home, Subscriptions, Watch later, Playlists, recent
 *         searches / suggestions, then Sign in / Sign out (pressed twice), Send logs to the developer.
 *   logs  (a VIEW page) Send logs to the developer: from the menu or the player's error screen. Asks first (Send /
 *         Cancel; where the HMI runs the screen, the menu entry pressed again sends), then "Sending...", then the
 *         code the service's log relay answered (to quote in a GitHub issue) or why it was not sent.
 *   clock (a VIEW page) the wrong-clock warning: the service skips the certificate dates while the head unit's clock is
 *         wrong (hello's clock). Shown once an app session, the first time a page is drawn, until OK (or any page).
 *         The menu's info line keeps a short "Wrong clock" while it lasts.
 *
 * The player requests video whenever its view is visible and focused. The app stays ACTIVE
 * while hidden as long as sound plays (ctx.background), because closing the socket stops playback.
 * Never exits: every handler logs its errors.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const QR = require('./kit/qr');
const { t: translate, plural, dict, getLanguage, setLanguage, languages, BAKED } = require('./kit/i18n');

function message(key, values) {
    return translate(key).replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
}
// a sentence the catalog has as a whole, else the English one (never translate()'s word-by-word mix of the two)
function whole(key, values) {
    const s = Object.prototype.hasOwnProperty.call(dict, key) ? translate(key) : key;
    return values ? s.replace(/\{(\w+)\}/g, (_, name) => String(values[name])) : s;
}
// "{count} video" / "{count} videos" for n: the catalog's plural row (one form per plural rule: Russian has three),
// else the English form as before (through tr: translate, or whole for a page that never mixes)
function count(n, one, other, tr) {
    const s = Object.prototype.hasOwnProperty.call(dict, one + '|' + other) ? plural(n, one, other) : (tr || translate)(n === 1 ? one : other);
    return s.replace(/\{count\}/g, String(n));
}
const { setImage } = require('./kit/record');
const { HMI } = require('./kit/display');
const Parked = require('./kit/parked');
const { Touchpad, TouchMode, MODE: PAD_MODE } = require('./kit/touchpad');
const { Ctl, Model, clock, SOCKET, FEEDS, SHELF_MAX, followStoreProxy } = require('./yt');
const { spell } = require('./speller');

const W = 1600, H = 520;
const BOX = { x: 12, y: 38, w: 1576, h: 432 };          // the video, in the page's visible part (y 38..520)
const VID = 1, VPATH = process.env.MGU_YT_VIDEO || '/dev/shm/mgu-video-ridetube';     // (env: tests)
// Maps on cluster G20 shows ytdec's frames on the instrument cluster. While it wants them (its switch on and the car in P) it
// rewrites this file every second: a fresh one keeps the picture decoded with the player's page off the centre screen
const CLUSTER_GATE = process.env.MGU_YT_CLUSTER_GATE || '/run/waze-on-cluster/video-gate', GATE_MS = 3000;
// A double press of the steering wheel button swaps the cluster between the map and YouTube (the cluster's service does
// that) and writes "video <n>" or "map <n>" here; the centre screen then swaps the other way: the map on the cluster ->
// YouTube here, YouTube on the cluster -> YouTube leaves this screen. A file that was there at start means nothing.
const CLUSTER_SWITCH = process.env.MGU_YT_CLUSTER_SWITCH || '/run/waze-on-cluster/video-switch';
let switchSeen;
function clusterSwitch() {
    let cur = null, what = null;
    try {
        const st = fs.statSync(CLUSTER_SWITCH), m = /^(video|map) \d{1,12}$/.exec(fs.readFileSync(CLUSTER_SWITCH, 'utf8').slice(0, 40).trim());
        cur = (m ? m[0] : '?') + '|' + st.mtimeMs;
        if (m && Math.abs(Date.now() - st.mtimeMs) <= GATE_MS) what = m[1];
    } catch (e) { cur = null; }
    if (switchSeen === undefined || cur === switchSeen) { switchSeen = cur; return null; }
    switchSeen = cur;
    return what;
}
function clusterWants() { try { return Math.abs(Date.now() - fs.statSync(CLUSTER_GATE).mtimeMs) <= GATE_MS; } catch (e) { return false; } }
const POOL0 = 8, POOL = 56;                               // picture ids POOL0.. for the thumbs drawn (a pool, by video)
let TOP = 38;                                            // the page shows from here down (the kit: y 38..520 + extra; fill: 12, inset())
const RAIL0 = 116, TILE_X = 136;                         // the icon rail, x 12..116, and the first tile's left
// Some renderers reserve a strip of touches for iDrive. Draw one continuous rail even then.
let edgeInset = 0, edgeWhy = '', FILL = false, RAIL_W = RAIL0, X0 = TILE_X;
let TW = 320, TH = 180, PITCH = 348;                     // tiles: 16:9 thumbs, four a row, the fifth peeking (inset())
const PER_ROW = 4;
let TILE_H = TH + 98;
const HEAD_H = 50, SHELF_GAP = 30, GRID_GAP = 22;   // a tile with its text; a shelf's title row
const VOL_MS = 2000;                                     // the volume pill shows this long after a change
const VOL_VIS_MAX = 100, VOL_RAW_MAX = 60;               // visual scale is 0..100; raw MainSink fallback starts at 60 and grows if higher
const MSP_ENT_VOL = 44, NT_ENT_VOL = 1, NT_ACT_VOL = 91; // CommandControl MainSink visual volume property and notifications
const OVERLAY_MS = 4000;                                 // the player's controls hide this long after a tap (playing)
const SEARCH_MS = 8000;                                  // a search with no answer by then is an error on screen
const SUGGEST = ['Music', 'News', 'Cars', 'Podcasts', 'Comedy', 'Trailers'];
const SLOTS = ['BTN_S1', 'BTN_S2', 'BTN_S3', 'BTN_S4', 'BTN_S5', 'BTN_S6'];
const TABS = ['home', 'subs', 'wl', 'pl'];
const NAMES = { home: 'Home', subs: 'Subscriptions', wl: 'Watch later', pl: 'Playlists', list: 'Playlist', results: 'Results', hist: 'History', health: 'Health check', remote: 'Phone remote', library: 'Library', english: 'English' };
const FEED_MS = 15000;                                   // a feed with no answer by then is an error on screen
const SIGNIN_URL = 'https://www.google.com/device';
const APP_VERSION = String(mgu.SPEC.version).split('-')[0];   // (a localized build's "0.3.12-zh.cn.4": the release's)
// hello's lang and region (YouTube's hl and gl) follow the car's iDrive language setting ("de_DE" -> de, DE;
// "en_GB" -> en, GB): the country always, the language on Auto; a language picked by hand is that language.
// No car setting (an emulator, an SDK without it): the display language alone, no region.
const carLocale = (hmi) => { const m = /^([a-z]{2})[_-]([A-Z]{2})/.exec(String(hmi || '')); return m ? { lang: m[1], region: m[2] === 'UK' ? 'GB' : m[2] } : null; };
const helloLang = (lang, hmi, auto) => {
    const car = carLocale(hmi), l = String(lang).split('-')[0];
    return car ? { lang: auto ? car.lang : l, region: car.region } : { lang: l };
};
const CLOCK_MSG = 'The head unit\'s clock is wrong (it says {date}). RideTube is skipping the certificate date check so videos still play. While the clock is wrong, the security of the app and of your car can be compromised. Set the car\'s date and time to fix it.';
const LOGS_MS = 45000;                                   // a log report with no answer by then failed (the service gives up at 31 s)
const LOGS_ERR = { closed: 'Log reporting is closed for now', busy: 'Too many reports right now - try again later',
    offline: 'No connection - try again later', failed: 'Sending failed - try again later', old: 'Sending logs needs a newer jap-ridetube-d tool on the car' };

process.on('uncaughtException', (e) => { try { mgu.log.error('uncaught', e); } catch (x) { /* nothing left to log with */ } });

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        // What's new (news.js): read before anything is saved, so a first install is told from an update
        const news = require('./news'), newsAt = news.due(settings.get('seen_series'), fs.existsSync(settings.file), APP_VERSION);
        let newsDue = newsAt.show, newsFrom = 'home';
        if (settings.get('seen_series') !== newsAt.seen) settings.set('seen_series', newsAt.seen);
        // the Language setting: a catalog the package has, else Auto: the car's HMI language when there is a catalog
        // for it (ru_RU, zh_CN, fr_FR, nl_NL...), else the package's own (English; a zh-CN build's Chinese)
        const pickLanguage = () => {
            const want = settings.get('language') || 'auto', have = languages();
            if (want !== 'auto') return have.indexOf(want) >= 0 ? want : BAKED;
            const hmi = String((ctx.hmiLanguage && ctx.hmiLanguage()) || ''), tag = /^zh_CN/.test(hmi) ? 'zh-CN' : /^[a-z]{2}(?=[_-]|$)/.test(hmi) ? hmi.slice(0, 2) : null;
            return tag && have.indexOf(tag) >= 0 ? tag : BAKED;
        };
        setLanguage(pickLanguage());
        const hello = () => Object.assign({ app: APP_VERSION }, helloLang(getLanguage(), ctx.hmiLanguage && ctx.hmiLanguage(),
            (settings.get('language') || 'auto') === 'auto'));
        let helloSent = JSON.stringify(hello());
        const parked = Parked.watch(ctx, log, { strict: true });

        /* ---------- the daemon ---------- */
        const ctl = new Ctl(process.env.MGU_YT_SOCKET || SOCKET, log);
        const model = new Model((o) => ctl.send(o), JSON.parse(helloSent));
        // yt-dlp updates (the daemon fetches the newest yt-dlp release itself): the setting, told on connect and on a change
        model.ytdlpAuto = settings.get('ytdlp_auto') !== false;
        const proxySwitch = followStoreProxy(settings, model);   // the MGU Store's proxy for RideTube too (the address is the Store's)
        model.autoDl = Number(settings.get('auto_download')) || 0;   // (0.6.0) new Subscriptions videos kept on the car, on Wi-Fi
        settings.onChange((key, value) => { if (key === 'ytdlp_auto') model.setYtdlpAuto(value !== false); proxySwitch(key, value); if (key === 'auto_download') model.setAutoDl(value); if (key === 'phone_bridge' && bridgeP) bridgeP.setOn(value !== false); });
        let mode = 'home', browse = 'home', dirty = true;   // browse: the list the player goes back to
        // the page's loop (ctx.loop, end of run): input that comes through signals, not the kit, kicks it
        let viewLoop = null;
        const kick = () => { if (viewLoop) viewLoop.kick(); };
        const changed = () => { dirty = true; if (ctx.background) ctx.background('playing', model.active()); labels(); };
        const isFeed = (m) => FEEDS.indexOf(m) >= 0;
        // a feed tab (or Playlists): signed in, (re)load it; signed out, ask for a sign-in code (the daemon says the one
        // shown again). A new device flow starts only from here (show), the account button or the page's "tap" - never on its own
        const openFeed = () => {
            if (!isFeed(mode) && mode !== 'pl') return;
            if (model.auth.state !== 'signed_in') { model.authStart(); return; }
            if (mode === 'pl') { model.loadPlaylists(); return; }
            model.feed(mode);
            if (mode === 'home') model.feed('wl');
            if (mode === 'subs') model.loadChannels();                    // Home's last shelf (one request at a time: idempotent)
        };
        const backKey = {};                              // page -> the tile the controller was on when it was left
        let clockSeen = false, clockFrom = 'home';   // the wrong-clock warning: shown once this app session, left from there
        function show(m) {
            if (mode === 'browser' && m !== mode && browserP) browserP.cancelWatch();
            if (m !== mode && wifiP && wifiP.on) wifiP.hide();
            if (m !== 'english' && mode === 'english') { practice.end(); englishTab = 'dictionary'; }
            if (mode === 'clock' && m !== 'clock') clockSeen = true;
            if (m !== mode) { dirty = true; if (laid.mode === mode && laid.where[focusKey]) backKey[mode] = focusKey; }   // (a tile of this page)
            mode = m;
            if (m !== 'player' && m !== 'logs' && m !== 'clock' && m !== 'news' && m !== 'signin') browse = m; else if (m === 'player') wake();
            openFeed(); sync(); labels();
            if (m === 'browser' && browserP) browserP.shown();
        }
        function goBack(m) {
            show(m);
            if (backKey[m] && ctx.focus) ctx.focus(backKey[m]);
        }
        const dictionaryPath = path.join(ctx.dataDir, 'english-dictionary.json');
        let words = [], wordsPage = 0, wordRequest = 0, pendingWord = null, wordNotice = '';
        const wordKey = (word) => word.toLowerCase().replace(/’/g, "'");
        let englishTab = 'dictionary';
        let libTab = 'yt';   // (0.7.9) the Library's tab: yt (the YouTube downloads) | pc (videos from a computer, cap upload)
        function writeWords(updated) {
            const tmp = dictionaryPath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(updated) + '\n', { mode: 0o600 });
            fs.renameSync(tmp, dictionaryPath);
            words = updated;
        }
        // The loading game only receives input while visible in drawFull.
        const race = require('./game')({ file: path.join(ctx.dataDir, 'race.json'), log });
        let raceAt = 0, raceTouch = false;   // raceAt: the last frame that drew it; raceTouch: a finger that went to it
        const raceWanted = () => mode === 'player' && model.state === 'preparing' && model.connected && !!model.id;
        const raceOn = () => raceWanted() && Date.now() - raceAt < 500;
        const practice = require('./practice')({ words: () => words, hasKey: () => model.gemini,
            hasRemote: () => model.can('remote'), openRemote: () => { show('remote'); remote.refresh(); },
            available: () => model.can('practice'), send: (m) => ctl.send(m), redraw: () => { dirty = true; kick(); },
            mark: (word, known) => {
                const updated = words.map((e) => wordKey(e.word) === wordKey(word) ? Object.assign({}, e, { known, reviewed: Date.now() }) : e);
                try { writeWords(updated); return true; } catch (e) { return false; }
            } });
        try {
            const saved = JSON.parse(fs.readFileSync(dictionaryPath, 'utf8'));
            if (Array.isArray(saved)) words = saved.filter((e) => e && typeof e.word === 'string' && typeof e.text === 'string').slice(0, 2000);
        } catch (e) { /* An empty dictionary has no file. */ }
        function wordDone(m) {
            if (!pendingWord || m.request !== pendingWord.request || m.word !== pendingWord.word) return;
            clearTimeout(pendingWord.timer);
            pendingWord = null;
            if (m.error || typeof m.text !== 'string' || !m.text.trim()) {
                wordNotice = m.error === 'key' ? 'Для словаря нужен ключ Gemini' : 'Не удалось перевести слово';
                return;
            }
            const updated = [{ word: m.word, text: m.text }].concat(words).slice(0, 2000);
            try {
                writeWords(updated);
                wordsPage = 0;
                wordNotice = 'Сохранено: ' + m.word + ' — ' + m.text;
            } catch (e) { wordNotice = 'Не удалось сохранить слово'; }
        }
        function saveWord(word, context) {
            if (pendingWord) return;
            const existing = words.find((e) => wordKey(e.word) === wordKey(word));
            if (existing) { wordNotice = existing.word + ' — ' + existing.text; return; }
            const request = ++wordRequest;
            if (!ctl.send({ cmd: 'dictionary', request, word, context: context.slice(0, 600) })) {
                wordNotice = 'Служба RideTube недоступна';
                return;
            }
            const timer = setTimeout(() => {
                pendingWord = null;
                wordNotice = 'Не удалось перевести слово';
                dirty = true;
            }, 22000);
            pendingWord = { request, word, timer };
            wordNotice = 'Перевод: ' + word + '…';
        }
        let remote = null;   // the phone remote page (cap remote; below, with the other pages)
        let bridgeP = null;  // the phone bridge over the owner's server (cap bridge, service 0.5.18; bridge.js, below)
        let wifiP = null;    // (0.7.20) the car's Wi-Fi: the pill on Home and its panel (cap wifi for requests; wifi.js, below)
        let favP = null;     // (0.7.22) History's second tab: the owner's favourite channels, from his server (favs.js, below)
        let browserP = null; // (0.7.10) the Browser page: web pages from a Chrome on the owner's server (cap browser; browser.js, below)
        let audioOnly = false;   // Audio only (the player's control, the phone): no picture asked, the sound plays on
        ctl.on('up', () => { model.setConnected(true); changed(); });
        ctl.on('down', () => { lesson = null; phrase = null; practice.end(); model.setConnected(false); if (remote) remote.down(); changed(); });
        ctl.on('msg', (m) => {
            model.onMsg(m);
            if (m.ev === 'dictionary') wordDone(m);
            if (m.ev === 'practice') practice.update(m);
            if (m.ev === 'phrases' && phrase && m.id === phrase.id && m.session === phrase.session) {
                if (m.error) { phrase = null; wordNotice = m.error === 'no_en' ? 'Нет английских субтитров' : 'Не удалось открыть фразы'; }
                else phrase = m;
            }
            if (m.ev === 'learn' && lesson && lesson.id === m.id && lesson.start === m.start) { lesson = m; dirty = true; }
            if (m.ev === 'hello') model.loop(repeatOn());   // Repeat holds per connection on the service: said again on each hello
            if (m.ev === 'hello' && model.can('bridge')) ctl.send({ cmd: 'bridge', on: settings.get('phone_bridge') !== false });
            if (remote) remote.onMsg(m);
            if (bridgeP) bridgeP.onMsg(m);
            if (browserP) browserP.onMsg(m);
            if (wifiP) wifiP.onMsg(m);
            if (favP) favP.onMsg(m);
            if (m.ev === 'voice') voiceEv(m);
            if (m.ev === 'feed') feedsSave(m);
            if (m.ev === 'error') log.warn('jap-ridetube-d: ' + m.msg);
            if (m.ev === 'state') log.info('jap-ridetube-d: ' + m.state + (m.id ? ' ' + m.id : ''));
            if (m.ev === 'auth') {
                log.info('jap-ridetube-d: account ' + m.state);
                if (m.state === 'signed_in') { feedsRestore(); if (mode === 'signin') show('home'); openFeed(); }
                if (m.state === 'signed_out') feedsForget();
            }
            changed();
        });
        ctl.connect();

        /* ---------- Home, Subscriptions and Watch later kept on the car (0.7.7) ---------- */
        // the last full answer of each, in dataDir/feeds.json: shown at once when the account is back after a restart
        // (the service asks YouTube again behind them, a few seconds), and offline. Signed out: the file goes
        const FEEDS_FILE = path.join(ctx.dataDir, 'feeds.json'), KEPT = ['home', 'subs', 'wl'];
        let feedsT = null;
        function feedsRestore() {
            let kept = null;
            try { kept = JSON.parse(fs.readFileSync(FEEDS_FILE, 'utf8')); } catch (e) { return; }
            KEPT.forEach((w) => {
                const k = kept && kept[w], f = model.feeds[w];
                if (!k || !Array.isArray(k.items) || !k.items.length || (f && f.items.length)) return;
                model.feeds[w] = Object.assign(f || { t: 0 }, { items: k.items, shelves: Array.isArray(k.shelves) && k.shelves.length ? k.shelves : null });   // (a request in flight stays so)
            });
            dirty = true;
        }
        function feedsSave(m) {
            if (KEPT.indexOf(m.which) < 0 || m.error || m.partial || model.auth.state !== 'signed_in') return;
            clearTimeout(feedsT);
            feedsT = setTimeout(() => {
                const out = {};
                KEPT.forEach((w) => { const f = model.feeds[w]; if (f && f.items.length) out[w] = { items: f.items, shelves: f.shelves || null }; });
                try { fs.writeFileSync(FEEDS_FILE + '.tmp', JSON.stringify(out), { mode: 0o600 }); fs.renameSync(FEEDS_FILE + '.tmp', FEEDS_FILE); } catch (e) { log.warn('feeds: ' + e.message); }
            }, 3000);
        }
        function feedsForget() { clearTimeout(feedsT); try { fs.unlinkSync(FEEDS_FILE); } catch (e) { /* none */ } }

        /* ---------- voice search on the car's own microphone (cap voice_car, service 0.5.18) ---------- */
        // the Search page's Voice search tile (and the phone's): the service pauses the video, records 6 s, Gemini (the
        // user's key from the Phone remote page; without one, service 0.5.19: the owner's server through the phone bridge)
        // writes it down; the words are searched as typed ones. An older service: the phone page
        let voiceAt = 0, voiceFor = null;   // voiceFor: 'browser' when the Browser page's microphone asked (its words opened there)
        function voiceStart() {
            // (0.7.20) never the car's own microphone (it does not work in the owner's car): the phone page, where the
            // phone's microphone takes the words; voice_listen is not sent any more
            voiceFor = null;
            if (remote && (model.can('remote') || model.can('bridge'))) { show('remote'); remote.refresh(); ui.open('VIEW'); }
        }
        function voiceEv(m) {
            if (m.stage === 'listening') flash(translate('Speak now...'), 7000);
            else if (m.stage === 'recognizing') flash(translate('Recognizing...'), 20000);
            else if (m.stage === 'done' && typeof m.text === 'string' && m.text.trim()) {
                note = null;
                if (voiceFor === 'browser' && browserP) { voiceFor = null; show('browser'); browserP.open(m.text.trim()); ui.open('VIEW'); } else search(m.text.trim());
            } else if (m.stage === 'error') {
                voiceFor = null;
                flash(m.error === 'key' ? translate('Voice search needs a Gemini key: paste it on the Phone remote page')
                    : m.error === 'mic' ? translate('The car microphone did not record') : m.error === 'unclear' ? translate('No words heard - try again')
                        : translate('Voice search failed - try again'), 6000);
            }
        }
        // Audio only: the player asks for no picture (less data on a phone's hotspot, less work for the car), the sound plays on
        function setAudioOnly(on) { audioOnly = !!on; sync(); wake(); }

        /* ---------- hidden channels (a channel page's Hide), members-only videos (a setting) ---------- */
        const HIDDEN = path.join(ctx.dataDir, 'hidden.json');
        let hidden = [];
        try { hidden = JSON.parse(fs.readFileSync(HIDDEN, 'utf8')).filter((s) => typeof s === 'string'); } catch (e) { /* none yet */ }
        function toggleHidden(name) {
            hidden = hidden.indexOf(name) >= 0 ? hidden.filter((x) => x !== name) : hidden.concat(name);
            try { fs.writeFileSync(HIDDEN, JSON.stringify(hidden)); } catch (e) { log.warn('hidden: ' + e.message); }
            dirty = true;
        }
        // what Home, Subscriptions, Watch later and Search show (a channel's own page shows all)
        const shown = (items) => noShorts(items).filter((r) => hidden.indexOf(r.channel) < 0 && !(r.members && !settings.get('members')));
        // Shorts (tiles the service marks short): only with the Show Shorts setting, a channel's own page too
        const noShorts = (items) => (settings.get('shorts') ? items : items.filter((r) => !r.short));

        /* ---------- searches: the Search page (search.js) and the HMI menu: recent first, then suggestions ---------- */
        // a short note over the page's foot for 4 s (a live tile pressed, typing pressed while driving)
        let note = null;
        const flash = (text, ms) => { note = { text, until: Date.now() + (ms || 4000) }; dirty = true; kick(); };
        let toResults = false;                       // a search just run: its results brought into view when they come
        const page = require('./search')({ settings, legacy: path.join(ctx.dataDir, 'recent.json'), model, t: translate, whole, message,
            moving: () => parked.moving(), type: () => typeSearch(true), run: (q) => search(q), menu: () => ui.open('MAIN'), voice: () => voiceStart(), flash,
            changed: () => { showSlots(); dirty = true; }, glyphs: () => ({ KEYS, ALL, MIC: (cv, x, y, c) => {
                cv.roundRect(x - 13, y - 34, 26, 49, 13, c);
                cv.arc(x, y + 2, 22, 27, 0, 180, c);
                cv.line(x, y + 27, x, y + 37, 4, c);
                cv.line(x - 13, y + 37, x + 13, y + 37, 4, c);
            }, X: (cv, x, y, c) => xGlyph(cv, x, y, 22, c) }) });
        let suggestions = SUGGEST.map(translate);
        const slots = () => { const recent = page.list(); return recent.concat(suggestions.filter((s) => recent.indexOf(s) < 0)).slice(0, SLOTS.length); };
        const showSlots = () => slots().forEach((s, i) => ui.text(SLOTS[i], s, 0, 'Text', { literal: true }));
        // quiet: a phone remote's search, shown in the app without bringing it to the front
        function search(q, quiet) {
            q = String(q || '').trim();
            if (!q) return false;
            page.add(q);
            showSlots();
            model.search(q);               // (not sent: the results screen says why)
            toResults = true;
            show('results');
            if (!quiet) ui.open('VIEW');
            return true;
        }
        // the HMI's speller, available while parked: from the menu
        // (an error or why not in its info line), or the Search page (left without a search: back on the page)
        function typeSearch(fromPage) {
            if (parked.moving()) {
                if (fromPage) flash(translate('Typing works only while parked'));
                else ui.text('MAIN_INFO', translate('Typing works only while parked'), 0, 'Text', { literal: true });
                return Promise.resolve();
            }
            return spell(ctx.app, translate('Search videos'))
                .then((t) => { if (!search(t) && fromPage) ui.open('VIEW'); })
                .catch((e) => {
                    const why = translate('The keyboard did not open: ') + (e.message || e);
                    log.warn('speller: ' + (e.message || e));
                    if (fromPage) { flash(why); ui.open('VIEW'); } else ui.text('MAIN_INFO', why, 0, 'Text', { literal: true });
                });
        }
        ui.onClick('BTN_SEARCH', () => typeSearch(false));
        SLOTS.forEach((b, i) => ui.onClick(b, () => search(slots()[i])));
        ui.onClick('BTN_NOW', () => { show('player'); ui.open('VIEW'); });
        ui.onClick('BTN_CLOSE', () => { closeVideo(); info(); });
        ui.onClick('BTN_RESULTS', () => { show('results'); ui.open('VIEW'); });
        [['BTN_HOME', 'home'], ['BTN_SUBS', 'subs'], ['BTN_WL', 'wl'], ['BTN_PL', 'pl']].forEach(([b, m]) => ui.onClick(b, () => { show(m); ui.open('VIEW'); }));
        // 0.4.0 services (caps; labels() hides the entries otherwise): History; the health check, run on each press
        ui.onClick('BTN_HIST', () => { if (model.can('hist')) { show('hist'); ui.open('VIEW'); } });
        ui.onClick('BTN_LIB', () => { if (model.can('download')) { show('library'); ui.open('VIEW'); } });
        ui.onClick('BTN_HEALTH', () => { if (model.can('health')) { model.runHealth(); show('health'); ui.open('VIEW'); } });
        // 0.4.3 (cap remote): the phone remote page; pressed again there where the HMI runs the screen (no button drawn): on / off
        ui.onClick('BTN_REMOTE', () => {
            if ((!model.can('remote') && !model.can('bridge')) || !remote) return;
            const hmiScreen = !(ctx.display && ctx.display.own && ctx.display.own());
            if (hmiScreen && mode === 'remote') remote.toggle(); else remote.refresh();
            show('remote');
            ui.open('VIEW');
        });
        // Send logs to the developer: the logs page asks first; pressed again there (the HMI's own screen has no Send button), sends
        let logsFrom = 'home';
        function openLogs() {
            const hmiScreen = !(ctx.display && ctx.display.own && ctx.display.own());   // (no Send button drawn there)
            if (hmiScreen && mode === 'logs' && model.logs && model.logs.state === 'confirm') { model.sendLogs(APP_VERSION); return; }
            if (mode !== 'logs') logsFrom = mode;
            model.askLogs();
            show('logs');
        }
        ui.onClick('BTN_LOGS', () => { openLogs(); ui.open('VIEW'); });
        // Sign in: the Home tab shows how (after a failed try, asks again). Sign out: pressed twice within 5 s
        let signOutArmed = null;
        ui.onClick('BTN_ACCOUNT', () => {
            if (model.auth.state !== 'signed_in') { show(offlineSecs().length ? 'signin' : 'home'); model.authStart(true); ui.open('VIEW'); return; }
            if (!signOutArmed) { signOutArmed = setTimeout(() => { signOutArmed = null; labels(); }, 5000); labels(); return; }
            clearTimeout(signOutArmed); signOutArmed = null;
            model.signOut();
            labels();
        });
        showSlots();

        function info() {
            let s;
            if (!model.connected) s = translate('The RideTube service (jap-ridetube-d) is not running');
            else if (model.searchError) s = translate('Search: ') + whole(model.searchError);
            else if (model.error) s = translate('Error: ') + whole(model.error);
            else if (model.active()) s = (model.state === 'preparing' ? message('Preparing {percent} %: ', { percent: Math.round(model.pct) }) : model.state === 'paused' ? translate('Paused: ') : translate('Playing: ')) + model.title;
            else s = translate('Search, or pick a recent search below');
            if (model.connected && model.clock) s = whole('Wrong clock ({date}): security reduced', { date: model.clock }) + ' · ' + s;
            ui.text('MAIN_INFO', s, 0, 'Text', { literal: true });
        }
        info();
        setInterval(() => { try { model.checkSearch(Date.now(), SEARCH_MS); model.checkFeeds(Date.now(), FEED_MS); model.checkLogs(Date.now(), LOGS_MS); if (ui.isVisible('MAIN')) info(); } catch (e) { log.error('info', e); } }, 1000);

        /* ---------- playing ---------- */
        // the decoder's picture size. Full-screen layout: the whole screen, for the full view (ytdec fits, or
        // fills when that crops at most 15 %; the fill setting, on by default, always crops); the player draws the same frame
        // smaller (op 19 fits it into vbox, below). The daemon has no rect change, so the size is the full view's
        // from the start. Else the box in screen pixels.
        function rect() {
            const pl = ctx.display && ctx.display.place, s = (pl && pl.scale) || 1;
            const even = (v, max) => Math.min(max, Math.max(16, Math.round(v / 2) * 2));
            if (pl && pl.full) return even(pl.w, 2048) + 'x' + even(pl.h, 2048);
            return even(BOX.w * s, 1920) + 'x' + even(BOX.h * s, 720);
        }
        // where op 19 draws: x, y, w, h fitted to the aspect of the rect the video was played with (ytdec keeps it for the
        // whole play, a layout change too). The service (0.5.6, noUpscale) sends the picture alone at the video's size, no
        // bars, which the renderer fits in here: the place the bars put it (an older service's frame fills this exactly)
        let playRect = null;
        function vbox(x, y, w, h) {
            const r = (playRect || rect()).split('x'), a = r[0] / r[1];
            return w / h > a ? [x + (w - h * a) / 2, y, h * a, h] : [x, y + (h - w / a) / 2, w, w / a];
        }
        // it: the tile tapped (its title and channel show while the video is prepared)
        // list: the shelf, or the whole grid, it was picked from; the videos after it play next when one ends (autoplay)
        const QUALITIES = ['auto', '720', '480', '360'];   // app.json's Video quality values, in the button's order
        // queue: the list's videos after the one playing (next first); prevs: those before it (the nearest last)
        let queue = [], prevs = [], nextAt = 0;
        const playable = (r) => r && !r.act && !r.live && /^[\w-]{11}$/.test(r.id) && !(r.local && r.ready === false);   // (an upload not on the car yet: nothing to play)
        // a live stream (live:true): the service can't play it yet, so it is not asked; a short note on the page says so
        // stay: play it without showing the player (a steering-wheel skip while browsing, the sound playing on)
        function play(id, it, list, stay) {
            if (it && it.live) { flash(whole("Live videos can't be played yet")); return; }
            if (it && it.local && it.ready === false) { flash('Видео ещё не в машине: ' + dlText(it)); return; }   // (0.7.9) an upload on its way
            if (!stay) show('player');
            if (list) {
                const i = list.findIndex((r) => r.id === id);
                queue = list.slice(i + 1).filter(playable);
                prevs = list.slice(0, Math.max(0, i)).filter(playable);
            }
            nextAt = 0;
            if (model.id === id && model.active()) return;
            playRect = rect();
            model.play(id, playRect, settings.get('fill') !== false, it, { quality: settings.get('quality'), skip: sbSkip(), noUpscale: true, next: upcoming() });
        }
        // what plays next, for the cluster's and head-up display's list (the service lists them after the one playing)
        function upcoming() {
            return queue.slice(0, 5).map((r) => ({ id: r.id, title: String(r.title || ''), channel: String(r.channel || '') }));
        }
        // the one playing, as a list item (what Previous and Next step over)
        const current = () => model.item(model.id) || { id: model.id, title: model.title, channel: model.channel };
        // Next / Previous in the list the video came from: the steering wheel (steer, below),
        // autoplay. Previous: back to the start when more than 3 s in or
        // nothing is before it (as music players do), else the video before it
        // watch-next (cap related): the first video YouTube lists after the one playing worth playing (not itself, not
        // one just played, not a Short unless they show); undefined while that list is on its way (asked here once)
        function relatedNext() {
            const r = model.related;
            if (!model.can('related') || !model.id) return null;
            if (!r || r.id !== model.id) return model.loadRelated(model.id) ? undefined : null;
            if (r.loading) return undefined;
            return r.items.find((x) => playable(x) && x.id !== model.id && !prevs.some((p) => p.id === x.id) && (!x.short || settings.get('shorts'))) || null;
        }
        // a next waiting for that list {id, stay, until}: played when it comes (also hidden: the wheel works then),
        // dropped once another video plays, it was closed, or after 20 s
        let relWait = null;
        model.onRelated = () => {
            const w = relWait;
            relWait = null;
            if (w && w.id === model.id && Date.now() < w.until && (model.active() || model.state === 'ended')) { skipNext(w.stay, true); changed(); }
        };
        // related: with the list done, the first related video (a steering-wheel tap, autoplay)
        function skipNext(stay, related) {
            if (!queue.length && related) {
                const r = relatedNext();
                if (r === undefined) { relWait = { id: model.id, stay, until: Date.now() + 20000 }; return true; }
                if (r) queue.push(r);
            }
            if (!queue.length) return false;
            if (model.id) prevs.push(current());
            const r = queue.shift();
            play(r.id, r, null, stay);
            return true;
        }
        function skipPrev(stay) {
            if (!model.id) return false;
            if (model.elapsed > 3000 || !prevs.length) {
                if (model.state === 'playing' || model.state === 'paused') model.skip(-model.elapsed);
                else play(model.id, current(), null, stay);                  // ended or failed: from the start again
                return true;
            }
            queue.unshift(current());
            const r = prevs.pop();
            play(r.id, r, null, stay);
            return true;
        }
        // Close: the video ends here and now (the daemon stops the sound, gives the speakers back and ends the decoder),
        // nothing plays next, and the list it came from shows again
        function closeVideo() {
            if (!model.active() && model.state !== 'ended' && model.state !== 'error') return;
            queue = []; prevs = []; nextAt = 0;
            audioOnly = false;                 // (Audio only lasts until the video is closed: the HMI's own screen has no button for it)
            model.stop();
            goBack(browse);
        }
        /* ---------- Repeat (a setting, toggled in the player and the menu): the service loops the video ---------- */
        // at the video's end it plays again from 0 with nothing torn down: no `ended`, no Up next, no new lookup or audio
        // fetch, only a stream's video window from 0 (service 0.5.8, cap loop; an older one: no Repeat shown)
        const repeatOn = () => settings.get('repeat') === true;
        const canRepeat = () => model.can('loop');
        function toggleRepeat() { settings.set('repeat', !repeatOn()); model.loop(repeatOn()); dirty = true; labels(); }
        // two arrows chasing round: the Repeat control's glyph (k: its size)
        const repeatGlyph = (cv, x, y, c, k) => {
            k = k || 1;
            cv.strokeRoundRect(x - 20 * k, y - 12 * k, 40 * k, 24 * k, 9 * k, Math.max(2, 3.5 * k), c);
            cv.quad([[x + 2 * k, y - 20 * k], [x + 12 * k, y - 12 * k], [x + 2 * k, y - 4 * k], [x + 2 * k, y - 20 * k]], c);
            cv.quad([[x - 2 * k, y + 4 * k], [x - 12 * k, y + 12 * k], [x - 2 * k, y + 20 * k], [x - 2 * k, y + 4 * k]], c);
        };
        // an X: the Close control's glyph
        const xGlyph = (cv, x, y, r, c) => { cv.line(x - r, y - r, x + r, y + r, 6, c); cv.line(x - r, y + r, x + r, y - r, 6, c); };
        // from render: ended with a next one -> 5 s to see what comes, then it plays (back to the list cancels)
        // the list done: the first related video instead (watch-next)
        // the next video's streams looked up a minute before this one ends (0.7.7): Up next and autoplay start ~2.5 s
        // sooner. Once a video (nextFetched); not on Repeat (the same one plays again)
        let nextFetched = null;
        function prefetchNext() {
            if (model.state !== 'playing' || !(model.total > 0) || model.total - model.elapsed > 60000 || repeatOn()) return;
            const up = queue[0] || relatedNext();
            if (!up || up.id === nextFetched || up.id === model.id) return;
            nextFetched = up.id;
            ctl.send({ cmd: 'prefetch', id: up.id });
        }
        setInterval(() => { try { prefetchNext(); } catch (e) { log.error('prefetch next', e); } }, 2000);
        function autoNext() {
            const up = model.state === 'ended' && mode === 'player' ? queue[0] || relatedNext() : null;
            if (!up) { nextAt = 0; return null; }
            if (!nextAt) { nextAt = Date.now() + 5000; wake(); }
            if (Date.now() < nextAt) return up;
            skipNext(false, true);
            return null;
        }
        let lastPlay = null, lastList = null, lastAcct = null, lastCaps = null, lastRepeat = null;
        function labels() {
            const caps = [model.can('hist'), model.can('health'), model.can('remote'), model.can('download'), canRepeat(), model.can('bridge')];
            if (String(caps) !== lastCaps && ui.visible) { lastCaps = String(caps); ui.visible('BTN_HIST', caps[0]); ui.visible('BTN_HEALTH', caps[1]); ui.visible('BTN_REMOTE', caps[2] || model.can('bridge')); ui.visible('BTN_LIB', caps[3]); ui.visible('BTN_REPEAT', caps[4]); }
            const p = model.state === 'playing' ? 'Pause' : 'Play';
            if (p !== lastPlay) { lastPlay = p; ui.text('BTN_PLAY', translate(p)); }
            const rp = repeatOn() ? 'Repeat on' : 'Repeat off';
            if (rp !== lastRepeat) { lastRepeat = rp; ui.text('BTN_REPEAT', translate(rp)); }
            const l = mode === 'player' ? NAMES[browse] : model.active() ? 'Now playing' : 'Player';
            if (l !== lastList) { lastList = l; ui.text('BTN_LIST', translate(l)); }
            const a = model.auth.state !== 'signed_in' ? 'Sign in' : signOutArmed ? 'Press again to sign out' : 'Sign out';
            if (a !== lastAcct) { lastAcct = a; ui.text('BTN_ACCOUNT', translate(a)); }
        }
        ui.onClick('BTN_PLAY', () => model.toggle());
        ui.onClick('BTN_REPEAT', toggleRepeat);
        ui.onClick('BTN_RW', () => model.skip(-10000));
        ui.onClick('BTN_FF', () => model.skip(10000));
        ui.onClick('BTN_LIST', () => show(mode === 'player' ? browse : 'player'));
        if (ctx.onTab) ctx.onTab((i) => { if (TABS[i]) show(TABS[i]); });
        ui.onClick('BTN_FIND', () => ui.open('MAIN'));
        // where the kit runs the screen: no bar at all (the rail and the player's overlay do its jobs), so the
        // pages reach the screen's bottom; the HMI's own screen keeps all five
        if (ctx.hideButton) ['BTN_PLAY', 'BTN_RW', 'BTN_FF', 'BTN_LIST', 'BTN_FIND'].forEach((b) => ctx.hideButton(b, true));
        labels();

        /* ---------- the player's overlay (where the kit runs the screen): shown on a tap or the controller ---------- */
        // the knob turned on the progress bar: 10 s a detent, one seek once it rests 350 ms (the bar moves at once)
        let pend = 0, pendT = null;
        function turnSeek(d) {
            if (model.state !== 'playing' && model.state !== 'paused') return;
            pend += d * 10000; wake();
            clearTimeout(pendT);
            pendT = setTimeout(() => { const ms = pend; pend = 0; model.skip(ms); dirty = true; }, 350);
        }
        // a finger on the progress bar (where the kit runs the screen): pressed or dragged, the bar, the time and a
        // bubble follow it; one seek where it lets go. seekBar: where the last frame drew the bar (overlay px, its
        // touch band, the overlay's scale); scrub: {ms, bar} while a finger holds it
        let seekBar = null, scrub = null;
        const barMs = (b, sx) => Math.round(Math.max(0, Math.min(1, (sx / b.s - b.x0) / b.w)) * model.total);
        // a double tap on the picture's left or right third: -10 s / +10 s, each further quick tap 10 s more (one seek
        // once they stop, as the knob). A single tap still shows or hides the controls, a tap on a control is the
        // control's. picArea: the video player's last frame {SW, s, ctls: the controls shown (overlay px)};
        // taps: the last tap counted {dir, t, x, y, n, ctls: the controls shown at the first}; tapFx: the hint drawn
        let picArea = null, taps = null, tapFx = null, tapHeld = false, downAt = null;
        const TAP_MS = 400;
        const live = () => model.state === 'playing' || model.state === 'paused';
        const third = (a, x) => (x >= a.SW ? 0 : x < a.SW * 0.35 ? -1 : x > a.SW * 0.65 ? 1 : 0);   // (right of SW: the side pane)
        const onCtl = (ctls, x, y) => ctls.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
        function tapDown(sx, sy) {
            const a = picArea, now = Date.now();
            downAt = { sx, sy, t: now };
            if (!a || mode !== 'player' || !live() || !taps || now - taps.t > TAP_MS) return false;
            const x = sx / a.s, y = sy / a.s, dir = third(a, x);
            // the first tap's side, near it, and not on a control that was there then (one it showed doesn't count)
            if (dir !== taps.dir || Math.abs(x - taps.x) > 240 || Math.abs(y - taps.y) > 240 || onCtl(taps.ctls, x, y)) return false;
            Object.assign(taps, { t: now, x, y, n: taps.n + 1 });
            turnSeek(dir);
            tapFx = { dir, n: taps.n, until: now + 900 };
            tapHeld = true;
            wake();
            return true;
        }
        // a tap the page got (short, not moved): counted when it was on the picture's left or right third, off the controls
        function tapUp(sx, sy) {
            const a = picArea, d = downAt, now = Date.now();
            downAt = null; taps = null;
            if (!a || !d || mode !== 'player' || !live() || now - d.t > 300 || Math.abs(sx - d.sx) > 30 || Math.abs(sy - d.sy) > 30) return;
            const x = sx / a.s, y = sy / a.s, dir = third(a, x);
            if (dir && !onCtl(a.ctls, x, y)) taps = { dir, t: now, x, y, n: 0, ctls: a.ctls };
        }
        if (ctx.onTouch) ctx.onTouch((phase, sx, sy) => {
            // the Browser page's picture: a tap is a click on the web page, a drag scrolls it (browser.js)
            if (mode === 'browser' && browserP && browserP.touch(phase, sx, sy)) return true;
            if (wifiP && wifiP.touch(phase, sx, sy)) return true;   // (the password's keyboard)
            // (0.7.13) the race: a finger on the road (not on a control) moves the car a lane, toward its side
            if (phase === 1 && raceOn() && picArea) {
                const x = sx / picArea.s, y = sy / picArea.s;
                if (x < picArea.SW && !onCtl(picArea.ctls, x, y)) { race.tap(x); raceTouch = true; dirty = true; kick(); return true; }
            }
            if (raceTouch) { if (phase === 3) raceTouch = false; return true; }
            // a finger moved on the side pane's text: it scrolls (a line every PANE_LINE px); not moved, a tap as before
            const pb = paneBody;
            if (phase === 1) paneDrag = pb && mode === 'player' && sx / pb.s >= pb.x0 && sy / pb.s >= pb.y0 && sy / pb.s < pb.y1 ? { sy, top: paneTop, moved: false } : null;
            else if (paneDrag) {
                const g = paneDrag;
                if (phase === 3) paneDrag = null;
                if (!g.moved && Math.abs(sy - g.sy) > 14) g.moved = true;
                if (g.moved) { paneTop = g.top + Math.round((g.sy - sy) / (pb ? pb.s : 1) / PANE_LINE); wake(); return true; }
            }
            if (phase === 1) {
                scrub = null; tapHeld = false;
                const b = seekBar, x = b ? sx / b.s : 0, y = b ? sy / b.s : 0;
                const onBar = b && mode === 'player' && model.total > 0 && live() && x >= b.x0 - 24 && x <= b.x0 + b.w + 24 && y >= b.y0 && y <= b.y1;
                if (!onBar) return tapDown(sx, sy);
                taps = null;
                clearTimeout(pendT); pend = 0;                     // (a knob seek not sent yet: the finger wins)
                scrub = { ms: barMs(b, sx), bar: b };
                wake();
                return true;
            }
            if (tapHeld) { if (phase === 3) tapHeld = false; return true; }
            if (!scrub) { if (phase === 3) tapUp(sx, sy); return false; }
            scrub.ms = barMs(scrub.bar, sx);
            if (phase === 3) { const ms = scrub.ms; scrub = null; model.skip(ms - model.elapsed); }
            wake();
            return true;
        });
        const shownAt = () => (scrub ? scrub.ms : Math.max(0, Math.min(model.total > 0 ? model.total : Infinity, model.elapsed + pend)));
        // while a finger holds the bar: the time it would go to (and its chapter) in a bubble over the scrubber
        function scrubBubble(cv, fx, y) {
            if (!scrub) return;
            const ex = model.extras && model.extras.id === model.id ? model.extras : null;
            let ch = null;
            if (ex) ex.chapters.forEach((k) => { if (k[0] <= scrub.ms) ch = k[1]; });
            const t = clock(scrub.ms) + (ch ? '  ·  ' + ch : ''), tw = Math.min(520, cv.textWidth(t, 26, LITB) + 36);
            const bx = Math.max(16, Math.min(fx - tw / 2, (cv.place ? cv.place.w / cv.place.scale : W) - tw - 16));
            cv.roundRect(bx, y - 62, tw, 46, 12, '#000000e0');
            cv.text(fit(cv, t, 26, tw - 36, LITB), bx + 18, y - 30, 26, '#ffffff', LITB);
        }
        // preparing: its percentage, or the network lost and the daemon trying again
        const prepText = () => (model.retry ? message('No connection - trying again ({count})...', { count: model.retry }) : message('Preparing... {percent} %', { percent: Math.round(model.pct || 0) }));
        // a failed play: Try again (the same video, the queue kept)
        const again = () => { if (model.id) play(model.id, model.item(model.id)); };
        // (0.7.21) a play that failed for the network: no raw error, the Wi-Fi panel as the screen (wifi.js), with Try
        // again; once the car is online again the video is tried by itself, once
        const NET_RE = /name resolution|Errno -[23]\b|unreachable|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|No route to host|timed out|offline|no uplink|Connection (refused|reset)/i;
        let netSeen = null, netOff = false;   // the failed play the screen showed for; the car was offline while it showed
        function noNet() {
            if (!(mode === 'player' && wifiP && model.state === 'error' && model.id && model.connected)) { netSeen = null; return false; }
            const w = wifiP.says(), local = /_$/.test(model.id);
            return !local && (model.errorOffline || NET_RE.test(String(model.error || '')) || !!(w && !w.online));
        }
        function drawNoNet(cv) {
            const w = wifiP.says(), key = model.id + '|' + model.error;
            if (netSeen !== key) { netSeen = key; netOff = false; wifiP.scan(); }
            if (w && !w.online) netOff = true;
            else if (w && w.online && netOff && !wifiP.typing) { netOff = false; flash('Интернет появился: запускаю видео'); again(); return; }
            wifiP.draw(cv, { left: 24, head: 'Видео не загрузилось: у машины нет интернета', note: offlineHint(), close: () => goBack(browse),
                buttons: [{ key: 'wf:again', label: 'Попробовать снова', main: true, run: again }, { key: 'wf:logs', label: 'Отправить логи', run: openLogs }] });
        }
        /* ---------- SponsorBlock: per category Skip, a Skip button (ask) or Off (Settings) ---------- */
        const SB = [['sponsor', 'sponsor'], ['selfpromo', 'self-promotion'], ['interaction', 'subscribe reminder'], ['intro', 'intro'], ['outro', 'end cards'], ['music_offtopic', 'non-music part']];
        const sbMode = (cat) => settings.get('sb_' + cat) || 'off';
        const sbSkip = () => SB.map((c) => c[0]).filter((c) => sbMode(c) === 'skip');
        const sbName = (cat) => (SB.find((c) => c[0] === cat) || [0, 'segment'])[1];
        const sbSegs = (ex) => ex.segments.filter((g) => sbMode(g[2]) !== 'off');
        const sbColor = (g) => (sbMode(g[2]) === 'ask' ? '#ffd400' : '#00d400');
        // the segment the clock is in whose category asks: its Skip button shows (and the overlay stays)
        function askSeg() {
            const ex = model.extras && model.extras.id === model.id ? model.extras : null, t = shownAt();
            if (!ex || (model.state !== 'playing' && model.state !== 'paused')) return null;
            return ex.segments.find((g) => sbMode(g[2]) === 'ask' && t >= g[0] && t < g[1] - 1000) || null;
        }
        const sbJump = (g) => () => model.skip(g[1] - shownAt());
        // two buttons for 10 s after a play the service resumed: "Resumed at 12:34" (keep it, the notice goes) and
        // "Start over" (back to the start). Drawn by the player where the kit runs the screen; true when drawn
        function resumePill(cv, x, y, h, size, tg, run) {
            const r = model.resumedNow(Date.now());
            if (!r) return false;
            const pill = (tt, key, fn) => {
                const w = cv.textWidth(tt, size, LITB) + h, f = focusKey === key;
                cv.roundRect(x, y, w, h, h / 2, f ? '#ffffff' : '#3a3a3ae6');
                cv.text(tt, x + h / 2, y + Math.round(h / 2 + size * 0.36), size, f ? '#0f0f0f' : '#ffffff', LITB);
                tg(x, y, w, h, run(fn), key, h / 2);
                x += w + Math.round(h / 3);
            };
            pill(whole('Resumed at {time}', { time: clock(r.ms) }), 'ov:resume', () => { model.resumed = null; });
            pill(whole('Start over'), 'ov:startover', () => model.startOver());
            return true;
        }

        /* ---------- the steering wheel's next / previous ---------- */
        // The car's media player never sees them while an app plays (no forwarded button reaches it), so the app reads
        // the steering wheel's skip rocker itself: SteeringWheelPushButton.statusSearchSwitch1, 1 = down / skip left
        // (previous), 2 = up / skip right (next), 0 = released, 3 = no signal (ignored); names or numbers. As a music
        // player: a tap (let go within HOLD_MS) skips to the next / previous video when it is let go; held, it seeks,
        // 10 s a step every HOLD_STEP_MS, 30 s a step after HOLD_FAST steps, the bar moving with it and one seek once
        // it is let go (turnSeek, as the knob on the bar). Only while RideTube's sound is on (playing, preparing), or its
        // page shows (paused, finished): a press while the radio plays stays the radio's. A car without the interface
        // installs RideTube without it (app.json _optional).
        const ROCKER = { 1: 'prev', 2: 'next', SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS: 'prev', SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS: 'next' };
        const HOLD_MS = 600, HOLD_STEP_MS = 300, HOLD_FAST = 10;
        let rocker = null, held = null;                           // held: {dir, steps, wait, rep} while pressed (ours)
        const steerable = () => !!model.id && (model.state === 'playing' || model.state === 'preparing'
            || ((model.state === 'paused' || model.state === 'ended') && ui.isVisible('VIEW')));
        function holdStep() {
            if (!held) return;
            held.steps++;
            turnSeek((held.dir === 'next' ? 1 : -1) * (held.steps > HOLD_FAST ? 3 : 1));
        }
        // a tap of next, first match wins: inside an asked SponsorBlock segment, skip it; the next video in the list;
        // the list done, the next chapter; else the first related video (watch-next)
        function wheelNext(stay) {
            const seg = askSeg();
            if (seg) { sbJump(seg)(); return; }
            if (queue.length) { skipNext(stay); return; }
            const ex = live() && model.extras && model.extras.id === model.id ? model.extras : null;
            const ch = ex && !ex.ask ? ex.chapters.find((k) => k[0] > model.elapsed + 1000) : null;   // (Ask's moments are highlights: Next stays the next video)
            if (ch) { model.skip(ch[0] - model.elapsed); return; }
            skipNext(stay, true);
        }
        function steer(v) {
            const raw = v && typeof v === 'object' ? v.operationPushButtonAudioAutomaticTuningSteeringWheel : v;
            if (raw === 3 || raw === 'SIGNAL_UNBEFUELLT') return;   // no signal: nothing changes (a hold goes on)
            const dir = ROCKER[raw] || null;
            if (dir === rocker) return;                           // the same again
            rocker = dir;
            kick();
            const was = held;
            held = null;
            if (was) {                                            // let go (or turned the other way)
                clearTimeout(was.wait); clearInterval(was.rep);
                if (was.study) {
                    if (studyWheel() === was.study) {
                        if (was.study === 'practice') practice.wheel(was.dir);
                        else phraseAction(was.dir);
                        dirty = true;
                    }
                } else if (!was.steps && !studyWheel()) {
                    log.info('steering wheel: ' + was.dir);
                    const stay = mode !== 'player';
                    if (was.dir === 'next') wheelNext(stay); else skipPrev(stay);
                    changed();
                }
            }
            if (!dir) return;
            // (0.7.13) the race on screen: the rocker moves the car a lane (prev: left, next: right), on the press
            if (raceOn()) { race.press(dir === 'next' ? 1 : -1); held = { dir, study: 'race' }; dirty = true; kick(); return; }
            const study = studyWheel();
            if (study) { held = { dir, study }; return; }
            if (!steerable()) return;
            const h = held = { dir, steps: 0, wait: null, rep: null };
            h.wait = setTimeout(() => { if (held !== h) return; log.info('steering wheel: seek ' + dir); holdStep(); h.rep = setInterval(holdStep, HOLD_STEP_MS); }, HOLD_MS);
        }
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.controlelements.SteeringWheelPushButton', '1', { statusSearchSwitch1: steer }, log))
            .catch((e) => log.warn('steering wheel: ' + e));

        /* ---------- the controller's touchpad: two fingers scroll the page, as on an iPhone (kit/touchpad.js) ---------- */
        // the pad sends fingers only in touch mode: on while our page shows where the kit runs the screen, off after
        const padWanted = () => ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW')) && !!(last && last.own);   // (last: the frame drawn last)
        // two fingers scroll, one finger moves the pointer, a tap presses what it is on
        let padRest = 0;   // two fingers on the side pane: the px short of its next line
        // what the pad did, one log line every 5 s while in use (car reports: nothing / not in touch mode / moves)
        const padN = { frames: 0, other: 0, moves: 0, scrolls: 0, taps: 0 };
        setInterval(() => {
            if (!padN.frames) return;
            log.info('touchpad: ' + Object.keys(padN).map((k) => k + ' ' + padN[k]).join(', ') + ' (' + mode + (paneBody ? ', pane' : '') + ')');
            Object.keys(padN).forEach((k) => { padN[k] = 0; });
        }, 5000);
        const pad = new Touchpad((dy) => {
            padN.scrolls++;
            if (mode === 'player' && paneBody) {   // the player has no page to scroll: the side pane does, a line every PANE_LINE px
                padRest += dy; const n = Math.trunc(padRest / PANE_LINE);
                if (n) { padRest -= n * PANE_LINE; paneTop += n; wake(); }
                return;
            }
            if (ctx.scroll && ctx.scroll(dy)) dirty = true;
        },
            (dx, dy) => { padN.moves++; if (ctx.pointer) ctx.pointer.move(dx, dy); }, () => { padN.taps++; if (ctx.pointer) ctx.pointer.tap(); });
        const touchMode = ctx.signals.proxy && ctx.signals.set ? new TouchMode(ctx.signals, log) : null;
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.ControllerElements', '1', {
            ZBETouchFrontSide: (v) => {
                if (!padWanted()) { pad.reset(); return; }
                padN.frames++; if (v && v.statusSystemModeFrontSide !== PAD_MODE) padN.other++;
                if (v && v.statusSystemModeFrontSide !== PAD_MODE && touchMode) touchMode.lost();
                pad.feed(v);
            },
        }, log)).catch((e) => log.warn('touchpad: ' + e));
        if (touchMode) {
            setInterval(() => { try { touchMode.want(padWanted()); } catch (e) { log.error('touch mode', e); } }, 500);
            if (ctx.app && ctx.app.on) ctx.app.on('shutdown', () => touchMode.want(false));
        }

        /* ---------- the volume: the car's audio manager tells each change; a pill over the page shows it 2 s ---------- */
        // MainSink carries cabin volume. AudioManager exposes the car's 0..100 visual volume via MSP 44
        // and sinkNotification 91 / 1; raw volumeChanged stays active until a visual volume event arrives.
        let vol = null, mainSink = 1, volMuted = false, visVol = null, visSeen = false, rawVol = null, rawMax = VOL_RAW_MAX, volLogs = 0;
        const isVis = (v) => typeof v === 'number' && v >= 0 && v <= VOL_VIS_MAX;
        function volShow(v, max, was, muted, visual) {
            if (typeof v !== 'number') return;
            const now = Date.now();
            const m = !!muted;
            const same = vol && now <= vol.until && vol.v === v && vol.muted === m && vol.max === max;
            if (same) { vol.until = now + VOL_MS; return; }
            const dir = m !== volMuted ? 0 : (typeof was === 'number' ? Math.sign(v - was) : 0);
            if (volLogs < 20) { volLogs++; log.info('volume: ' + (visual ? 'visual ' : 'raw ') + v + '/' + max + (m ? ' muted' : '') + ' (was ' + was + ')'); }
            vol = { v, max, dir, muted: m, until: now + VOL_MS };
            dirty = true; kick();
        }
        function onVisualVol(sink, v) {
            if (sink !== mainSink || !isVis(v)) return;
            const was = visVol;
            visVol = v;
            visSeen = true;
            volShow(v, VOL_VIS_MAX, was, volMuted, true);
        }
        function onRawVol(sink, v) {
            if (sink !== mainSink || typeof v !== 'number' || v < 0) return;
            const was = rawVol;
            rawVol = v;
            rawMax = Math.max(rawMax, v);
            if (visSeen) return;
            volShow(v, rawMax, was, volMuted, false);
        }
        Promise.resolve().then(() => ctx.signals.proxy('org.genivi.am.commandinterface.CommandControl', '1')).then((p) => {
            ctx.signals.call(p, 'getListMainSinks', {}).then((r) => {
                const l = (r && r.listMainSinks) || [];
                log.info('volume: sinks ' + l.map((k) => k.sinkID + ' ' + JSON.stringify(k.name) + ' ' + k.volume + ' ' + k.muteState).join(', '));
                const ms = l.find((k) => k && /^mainsink$/i.test(String(k.name || ''))) || l.find((k) => k && k.sinkID === 1);
                if (ms) {
                    if (typeof ms.sinkID === 'number') mainSink = ms.sinkID;
                    if (typeof ms.volume === 'number' && ms.volume >= 0) { rawVol = ms.volume; rawMax = Math.max(rawMax, ms.volume); }
                    volMuted = ms.muteState === 'MS_MUTED' || ms.muteState === 1;
                }
                return ctx.signals.call(p, 'getListMainSinkSoundProperties', { sinkID: mainSink }).then((sp) => {
                    const props = (sp && sp.listSoundProperties) || [];
                    const ent = props.find((k) => k && k.type === MSP_ENT_VOL);
                    if (ent && isVis(ent.value) && visVol === null) visVol = ent.value;
                }, () => {});
            }, (e) => log.warn('volume: sinks ' + e));
            ctx.signals.on(p, 'mainSinkSoundPropertyChanged', (m) => {
                if (m && m.soundProperty && m.soundProperty.type === MSP_ENT_VOL) onVisualVol(m.sinkID, m.soundProperty.value);
            }, log);
            ctx.signals.on(p, 'sinkNotification', (m) => {
                const n = m && m.notification;
                if (n && (n.type === NT_ACT_VOL || n.type === NT_ENT_VOL)) onVisualVol(m.sinkID, n.value);
            }, log);
            ctx.signals.on(p, 'volumeChanged', (m) => { if (m) onRawVol(m.sinkID, m.volume); }, log);
            ctx.signals.on(p, 'sinkMuteStateChanged', (m) => {
                if (!m || m.sinkID !== mainSink) return;
                const next = m.muteState === 'MS_MUTED' || m.muteState === 1;
                const cur = visSeen ? visVol : rawVol;
                const max = visSeen ? VOL_VIS_MAX : rawMax;
                volShow(cur, max, cur, next, visSeen);
                volMuted = next;
            }, log);
        }).catch((e) => log.warn('volume: ' + e));
        // the pill: a speaker, the level as a bar and a number, an arrow up or down; top middle of the screen
        function drawVolume(cv) {
            if (!vol || Date.now() > vol.until) return;
            const full = !!(cv.own && cv.place && cv.place.full && mode === 'player');
            if (full) cv.xf(1, 0, 0); else cv.xf();
            const ww = full ? cv.place.w : W, w = 460, h = 84, x = ww / 2 - w / 2, y = full ? 28 : 14, my = y + h / 2;
            cv.roundRect(x, y, w, h, h / 2, '#1f1f1ff2');
            const sx = x + 50;
            cv.fillRect(sx - 18, my - 9, 11, 18, '#ffffff');
            cv.quad([[sx - 8, my - 9], [sx + 7, my - 22], [sx + 7, my + 22], [sx - 8, my + 9]], '#ffffff');
            if (vol.muted) {
                cv.polyline([[sx + 16, my - 10], [sx + 34, my + 10]], 4, C.red);
                cv.polyline([[sx + 34, my - 10], [sx + 16, my + 10]], 4, C.red);
            } else {
                if (vol.v > 0) cv.arc(sx + 8, my, 14, 18, 40, 140, '#ffffff');
                if (vol.v > vol.max / 2) cv.arc(sx + 8, my, 24, 28, 40, 140, '#ffffff');
            }
            const bx = x + 110, bw = 220, k = vol.muted || !vol.max ? 0 : Math.max(0, Math.min(1, vol.v / vol.max));
            cv.roundRect(bx, my - 6, bw, 12, 6, '#ffffff38');
            if (k > 0) cv.roundRect(bx, my - 6, Math.max(12, bw * k), 12, 6, C.red);
            const nx = x + w - 76;
            cv.text(vol.muted ? '-' : String(vol.v), nx, my + 12, 34, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            if (vol.dir) {
                const ax = x + w - 28, d = vol.dir > 0 ? -1 : 1;   // up: the point at the top
                cv.quad([[ax - 11, my - 7 * d], [ax + 11, my - 7 * d], [ax, my + 10 * d], [ax - 11, my - 7 * d]], vol.dir > 0 ? '#7ddc8a' : '#ffb35c');
            }
            cv.xf();
        }

        /* ---------- the 12 V battery while parked: a warning 5 points above the setting's level, paused below it ---------- */
        let soc = null, socWarned = false;
        Promise.resolve(ctx.signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusBattery2: (v) => { const k = v && v.conditionBatteryChargingCondition; if (typeof k === 'number' && k > 0 && k <= 100) soc = k; },
        }, log, { pollMs: 10000 })).catch((e) => log.warn('battery: ' + e));
        function batteryGuard() {
            const lim = Number(settings.get('battery'));
            if (!lim || soc === null) return;
            if (soc >= lim + 5) socWarned = false;
            if (parked.moving() || model.state !== 'playing') return;          // driving charges it
            if (soc < lim) {
                model.toggle();
                model.toast = { text: message('12 V battery at {soc} % - paused. Start the car to keep watching', { soc }), until: Date.now() + 15000, warn: true };
            } else if (soc < lim + 5 && !socWarned) {
                socWarned = true;
                model.toast = { text: message('12 V battery at {soc} % - it pauses at {limit} %', { soc, limit: lim }), until: Date.now() + 8000, warn: true };
            } else return;
            wake(); changed();
        }
        setInterval(() => { try { batteryGuard(); } catch (e) { log.error('battery', e); } }, 1000);
        // the side pane right of the video, as YouTube's TV apps: paneMode 'comments' (cap comments: the top comments) or
        // 'ask' (caps ask, summary: Gemini's Ask), each its own button in the player's top bar (pressed again: closed);
        // shown in the player. paneTop: the first line shown; paneBody: its text's
        // place in the last frame (overlay px), paneDrag: a finger scrolling it. Nothing paid is asked by itself: a
        // summary on the user's Gemini key only when its question is tapped
        let lesson = null;
        let phrase = null, phraseSession = 0;
        function studyWheel() {
            if (!ui.isVisible('VIEW') || (ui.hasFocus && !ui.hasFocus('VIEW'))) return null;
            if (mode === 'english' && englishTab === 'practice' && practice.active()) return 'practice';
            return mode === 'player' && paneMode === 'learn' && phrase && phrase.id === model.id ? 'phrases' : null;
        }
        function phraseAction(action) {
            if (action === 'on') { phrase = { id: model.id, session: ++phraseSession }; wordNotice = ''; }
            if (!phrase) return;
            const ok = ctl.send({ cmd: 'phrases', id: phrase.id, session: phrase.session, action });
            if (!ok || action === 'off') phrase = null;
            dirty = true;
        }
        let paneMode = null, paneTop = 0, paneBody = null, paneDrag = null;
        // (0.7.12) a computer's video (10 letters or digits and "_") or a web page's (9 and "__"), as the service's LOCAL_RE:
        // no YouTube id ends so (its 11th sign holds 4 bits: AEIMQUYcgkosw048). Nothing of YouTube is there for them (no
        // comments, subtitles or Gemini: the service answers empty), so the player shows no Comments, Ask or Learn English;
        // a web video no Download either (it plays from the server; the service's download does nothing for it)
        const OWN_RE = /^(?:[A-Za-z0-9]{10}_|[A-Za-z0-9]{9}__)$/, WEB_RE = /^[A-Za-z0-9]{9}__$/;
        const ownVid = (id) => typeof id === 'string' && OWN_RE.test(id), webVid = (id) => typeof id === 'string' && WEB_RE.test(id);
        const canDl = () => !!model.id && model.can('download') && !webVid(model.id);
        const canPane = (m) => !ownVid(model.id) && (m === 'learn' || (m === 'ask' ? model.can('ask') || model.can('summary') : model.can('comments')));
        const paneShown = () => !!paneMode && mode === 'player' && !!model.id && canPane(paneMode);
        function togglePane(m) { if (phrase) phraseAction('off'); if (m === 'learn') { lesson = null; wordNotice = ''; } paneMode = paneMode === m ? null : m; paneTop = 0; }
        let ovUntil = 0;
        function wake() { ovUntil = Date.now() + OVERLAY_MS; dirty = true; kick(); }
        // the overlay's -10 s / +10 s (#18): a tap (finger or controller press) seeks 10 s; held SKIP_HOLD_MS the
        // button turns into previous / next video, and letting go takes it. skipHold: {dir, armed, t} while held
        let skipHold = null;
        const SKIP_HOLD_MS = 600;
        const skipHeld = (dir) => !!skipHold && skipHold.dir === dir && skipHold.armed;
        const skipBtn = (dir) => (down, on) => {
            if (down) {
                clearTimeout(skipHold && skipHold.t);
                const h = skipHold = { dir, armed: false, t: null };
                h.t = setTimeout(() => { if (skipHold === h) { h.armed = true; wake(); } }, SKIP_HOLD_MS);
                wake(); return;
            }
            const h = skipHold;
            skipHold = null;
            if (!h || h.dir !== dir) return;
            clearTimeout(h.t);
            if (on !== false) {
                if (!h.armed) model.skip(dir * 10000);
                else if (dir < 0) skipPrev(false);
                else skipNext(false, true);
            }
            wake();
        };
        // it stays while there is no moving picture to look at
        const pinned = () => (model.state !== 'playing' && !(phrase && phrase.held && model.state === 'paused')) || !videoShown || !!askSeg() || !!scrub || !!model.resumedNow(Date.now()) || !!paneBody;
        const overlay = () => pinned() || Date.now() < ovUntil;
        // a tap beside the controls (no target): hides them
        if (ctx.onTap) ctx.onTap(() => { if (mode === 'player' && !pinned() && overlay()) { ovUntil = 0; dirty = true; } });
        // the controller pushed left in the player: back to the list it came from; pushed left at a channel's
        // edge (the rail): back to Subscriptions (a playlist's: to Playlists). Both put the controller back on the tile it left from
        if (ctx.onBack) ctx.onBack((edge) => {
            if (mode === 'player' && wifiP && wifiP.typing) { wifiP.back(); return true; }   // (the password's keyboard on the no-internet screen)
            if (mode === 'player') { goBack(browse); return true; }
            if (mode === 'browser' && edge && browserP && browserP.back()) return true;   // the web page's Back, else its start page
            if (edge && wifiP && wifiP.on && wifiP.back()) return true;   // the Wi-Fi panel: its keyboard, then itself
            if (mode === 'channel' && edge) { goBack(chanFrom); return true; }
            if (mode === 'list' && edge) { goBack('pl'); return true; }
            if (edge && SEARCH_LINKS.some((link) => link[0] === mode)) { goBack('results'); return true; }
            // the question pages: as their Cancel (logs) or OK (the clock warning)
            if (mode === 'logs') { if (!model.logs || model.logs.state !== 'sending') { model.dropLogs(); goBack(logsFrom); } return true; }   // (sending: stays for the code)
            if (mode === 'clock') { goBack(clockFrom); return true; }
            if (mode === 'news') { goBack(newsFrom); return true; }
            if (mode === 'signin') { goBack('home'); return true; }
            return false;
        });

        /* ---------- video gate: while the player is on screen ---------- */
        let ino = null, videoShown = false;
        const gpu = () => (ctx.display && ctx.display.gpu && ctx.display.gpu.native ? ctx.display.gpu : null);
        function sync() {
            const shown = ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW'));
            const sw = clusterSwitch();
            if (sw === 'map') {            // the cluster went back to its map: YouTube to this screen, on what plays if anything does
                log.info('cluster: map there, YouTube here');
                if (model.id && ['playing', 'paused', 'preparing'].indexOf(model.state) >= 0 && mode !== 'player') show('player');
                ui.open('VIEW');
            } else if (sw === 'video') {   // YouTube went to the cluster: this screen is left to the car (as its back does; the sound and the cluster's picture go on)
                log.info('cluster: YouTube there, leaving this screen');
                if (model.id && ['playing', 'paused', 'preparing'].indexOf(model.state) >= 0 && mode !== 'player') show('player');   // (the cluster's picture is the player's)
                ['VIEW', 'MAIN'].forEach((n) => { if (ui.isVisible(n)) Promise.resolve(ui.close(n)).catch((e) => log.warn('leave ' + n + ': ' + e)); });
            }
            const want = mode === 'player' && shown && !audioOnly;
            if (phrase && (!want || phrase.id !== model.id || paneMode !== 'learn' || !['playing', 'paused'].includes(model.state))) phraseAction('off');
            if (!shown && practice.active()) practice.end();
            model.setWantVideo(want || (mode === 'player' && !audioOnly && clusterWants()));     // (for the cluster too; the rest: the centre screen only)
            // the file ytdec writes; a new one (ytdec restarted) is named to the renderer again
            let cur = null;
            if (want && (model.state === 'playing' || model.state === 'paused')) {
                try { const st = fs.statSync(VPATH); cur = st.isFile() ? st.ino : null; } catch (e) { cur = null; }
            }
            const g = gpu();
            if (g) {
                if (!cur || cur !== ino) g.dropVideo(VID);
                if (cur) g.video(VID, VPATH);
            }
            ino = cur;
            const on = !!(cur && g);
            if (on !== videoShown) { videoShown = on; dirty = true; }
        }
        setInterval(() => { try { sync(); } catch (e) { log.error('sync', e); } }, 250);
        ui.onVisible((name, v) => { if (name === 'VIEW') { sync(); dirty = true; if (v && mode === 'browser' && browserP) browserP.shown(); } });
        if (ui.onFocus) ui.onFocus(() => sync());
        if (ctx.onLayout) ctx.onLayout(() => { dirty = true; });

        /* ---------- drawing ---------- */
        const fit = (cv, s, size, w, opts) => {
            s = String(s || '');
            if (cv.textWidth(s, size, opts) <= w) return s;
            let lo = 0, hi = s.length;
            while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cv.textWidth(s.slice(0, m) + '…', size, opts) <= w) lo = m; else hi = m - 1; }
            return s.slice(0, lo).replace(/\s+$/, '') + '…';     // (no trimEnd on the unit's Node 8)
        };
        const LIT = { literal: true }, LITB = { literal: true, font: 'bold' };
        const C = { bg: '#0f0f0f', card: '#212121', ph: '#272727', text: '#f1f1f1', dim: '#aaaaaa', red: '#ff3f8e', cyan: '#3ad6ff', amber: '#ffd36b' };   // YouTube's dark greys   // red: the accent (neon pink)
        const browsing = () => mode !== 'player';

        // thumbs: a pool of picture ids by video, least recently drawn reused (the renderer holds 64 pictures an app)
        const pool = new Map(), free = Array.from({ length: POOL }, (_, i) => POOL0 + i);
        let frameNo = 0;
        function slot(id, th) {
            let e = pool.get(id);
            if (!e) {
                let pid = free.pop();
                if (pid === undefined) {
                    let old = null;
                    pool.forEach((x, k) => { if (x.t < frameNo && (!old || x.t < pool.get(old).t)) old = k; });
                    if (!old) return null;                 // all drawn in this frame already
                    pid = pool.get(old).pid; pool.delete(old);
                }
                pool.set(id, e = { pid, th: null, t: 0 });
            }
            if (e.th !== th) { e.th = th; setImage(e.pid, th.w, th.h, th.buf); }
            e.t = frameNo;
            return e.pid;
        }

        // a title in at most two lines of TW px (the second one ellipsised), cached by title and width
        const wraps = new Map();
        function wrap(cv, s) {
            const wk = TW + '|' + s;
            let v = wraps.get(wk);
            if (v) return v;
            const words = s.split(/\s+/).filter(Boolean);
            let l1 = '', i = 0;
            for (; i < words.length; i++) { const t = l1 ? l1 + ' ' + words[i] : words[i]; if (cv.textWidth(t, 24, LITB) > TW) break; l1 = t; }
            let rest = words.slice(i).join(' ');
            if (!l1 && rest) {                           // one word wider than the tile: cut it
                let n = rest.length;
                while (n > 1 && cv.textWidth(rest.slice(0, n), 24, LITB) > TW) n--;
                l1 = rest.slice(0, n); rest = rest.slice(n);
            }
            v = rest ? [l1, fit(cv, rest, 24, TW, LITB)] : [l1];
            if (wraps.size > 400) wraps.clear();
            wraps.set(wk, v);
            return v;
        }
        if (ctx.onLayout) ctx.onLayout(() => wraps.clear());          // (text widths follow the scale)

        // a play triangle pointing right, centred on cx, cy, s px tall
        const tri = (cv, cx, cy, s, c) => cv.quad([[cx - s * 0.38, cy - s / 2], [cx + s * 0.5, cy], [cx - s * 0.38, cy + s / 2], [cx - s * 0.38, cy - s / 2]], c);
        // Try again: a circle arrow (cv.arc's ring, its head at the top)
        const retryGlyph = (cv, cx, cy, r, c) => { cv.arc(cx, cy, r - 5, r, 40, 340, c); cv.quad([[cx - 4, cy - r - 9], [cx + 10, cy - r + 2], [cx - 4, cy - r + 12], [cx - 4, cy - r - 9]], c); };
        // Match the app tile: a white play symbol on a red rounded rectangle.
        const logo = (cv, cx, cy, w) => {
            cv.roundRect(cx - w / 2, cy - w * 0.35, w, w * 0.7, w * 0.17, '#ff0033');
            tri(cv, cx + w * 0.015, cy, w * 0.34, '#ffffff');
        };

        // a playlist: three lines and a play mark (the rail's icon, a playlist tile's count)
        const listGlyph = (cv, x, y, s, c) => {
            const k = s / 36;
            [0, 1, 2].forEach((i) => cv.roundRect(x - 18 * k, y + (i * 10 - 15) * k, (i === 2 ? 15 : 27) * k, 4 * k, 2 * k, c));
            tri(cv, x + 9 * k, y + 8 * k, 16 * k, c);
        };
        /* The rail and the account shortcuts in Search share the same navigation actions. */
        const RAIL = [
            ['search', 'Search', (cv, x, y, c) => { cv.arc(x - 4, y - 4, 9, 12.5, 0, 360, c); cv.line(x + 4.5, y + 4.5, x + 14, y + 14, 4.5, c); }],
            ['home', 'Home', (cv, x, y, c, bg) => {
                cv.quad([[x, y - 18], [x + 19, y - 1], [x - 19, y - 1], [x, y - 18]], c);
                cv.fillRect(x - 13, y - 3, 26, 19, c); cv.fillRect(x - 4, y + 6, 8, 10, bg);
            }],
        ];
        const SEARCH_LINKS = [
            ['subs', 'Subscriptions', (cv, x, y, c, bg) => {
                cv.roundRect(x - 11, y - 18, 22, 3, 1.5, c); cv.roundRect(x - 15, y - 12, 30, 3, 1.5, c);
                cv.roundRect(x - 18, y - 6, 36, 24, 5, c); tri(cv, x + 1, y + 6, 12, bg);
            }],
            ['wl', 'Watch later', (cv, x, y, c) => { cv.arc(x, y, 14, 17.5, 0, 360, c); cv.line(x, y + 1, x, y - 9, 3.5, c); cv.line(x, y, x + 7, y + 5, 3.5, c); }],
            ['pl', 'Playlists', (cv, x, y, c) => listGlyph(cv, x, y, 36, c)],
            ['library', 'Library', (cv, x, y, c) => {
                cv.line(x, y - 17, x, y + 3, 5, c); cv.polyline([[x - 10, y - 6], [x, y + 5], [x + 10, y - 6]], 5, c);
                cv.roundRect(x - 17, y + 11, 34, 5, 2.5, c);
            }, 'download'],
            // the phone page (0.7.7, cap bridge): the server's address and QR code for the phone, the Wi-Fi remote
            ['remote', 'Phone remote', (cv, x, y, c, bg) => {
                cv.roundRect(x - 12, y - 19, 24, 38, 6, c); cv.fillRect(x - 8, y - 14, 16, 23, bg); cv.circle(x, y + 14, 2.5, bg);
            }, 'bridge'],
        ];
        // rail entries of later packages: [mode, name, glyph, cap], shown when the service has the cap (none yet)
        const RAIL_MORE = [
            ['hist', 'History', (cv, x, y, c) => {                // a clock with an arrow turning back
                cv.arc(x, y, 14, 17.5, 20, 300, c); cv.quad([[x - 22, y - 5], [x - 7, y - 6], [x - 15, y - 17], [x - 22, y - 5]], c);
                cv.line(x, y + 1, x, y - 8, 3.5, c); cv.line(x, y, x + 6, y + 4, 3.5, c);
            }, 'hist'],
        ];
        // (0.7.10) the Browser (cap browser): a globe
        const BROWSER = ['browser', 'Браузер', (cv, x, y, c) => {
            cv.arc(x, y, 14, 17.5, 0, 360, c);
            cv.line(x - 16, y, x + 16, y, 3, c);
            cv.line(x - 13, y - 8, x + 13, y - 8, 2.5, c); cv.line(x - 13, y + 8, x + 13, y + 8, 2.5, c);
            const m = [];
            for (let k = 0; k <= 16; k++) { const a = (k / 16) * Math.PI * 2; m.push([x + 7 * Math.sin(a), y - 16 * Math.cos(a)]); }
            cv.polyline(m, 2.5, c);
        }];
        // pages of later packages: mode -> draw(cv), dispatched by render
        const PAGES = {};
        // while something plays: back to the player (the bar's Now playing, where the kit runs the screen)
        const PLAYING = ['player', 'Playing', (cv, x, y, c) => { [10, 20, 14].forEach((h, k) => cv.roundRect(x - 15 + k * 11, y + 8 - h, 8, h + 8, 2, c)); }];
        const railSel = () => (['results', 'subs', 'wl', 'pl', 'library', 'channel', 'list'].indexOf(mode) >= 0 ? 'search' : mode === 'signin' ? 'home' : mode);
        function drawRail(cv) {
            const sel = railSel(), bottom = H + (cv.own ? cv.extra : 0);
            const rail = RAIL.concat(RAIL_MORE.filter((r) => model.can(r[3])));
            if (cv.own && (model.can('dictionary') || words.length)) rail.push(['english', 'English', (c, x, y, ink) =>
                c.text('EN', x, y + 7, 21, ink, { literal: true, font: 'bold', align: 'center' })]);
            if (cv.own && model.can('browser')) rail.push(BROWSER);   // (0.7.10) the last entry: web pages and their videos
            const items = cv.own && model.active() ? rail.concat([PLAYING]) : rail;
            const n = items.length, pitch = cv.own ? Math.min(100, (bottom - 24) / n) : Math.min(100, (bottom - 156) / (n - 1));
            // (0.7.19) the whole screen drawn: the rail at its very edge, whoever the renderer gives the taps there (the app
            // claims the whole width in any case; the owner wants no gap, and 0.7.16 worked so in his car)
            const panel = cv.own && edgeInset > 0 && !FILL, left = panel || FILL ? 4 : 16, wide = panel ? RAIL_W - 12 : 92, inner = panel ? '#161616' : C.bg;
            if (panel) {
                cv.fillRect(0, 0, RAIL_W, bottom, inner);
                cv.fillRect(RAIL_W - 1, 0, 1, bottom, '#242424');
            }
            items.forEach(([m, name, glyph], i) => {
                const cx = panel ? Math.max(left + wide / 2, edgeInset + 21) : left + wide / 2, cy = cv.own ? 12 + Math.round(pitch * (i + 0.5)) - 4 : 96 + Math.round(i * pitch), on = m === sel, bg = on ? '#2c2c2c' : inner, c = on ? '#ffffff' : C.dim;
                const height = Math.min(84, pitch - 6), top = cy + 4 - height / 2;
                if (on) { cv.roundRect(left + 2, top, wide - 2, height, 16, bg); cv.roundRect(left + 2, cy - 14, 5, 28, 2.5, C.red); }
                if (cv.own && focusKey === 'rail:' + m) cv.strokeRoundRect(left - 2, top, wide + 6, height, 16, 3, '#ffffff');
                glyph(cv, cx, cy - 8, c, bg);
                cv.text(fit(cv, translate(name === 'Subscriptions' ? 'Subs' : name === 'Watch later' && dict.Later ? 'Later' : name === 'Library' && dict.Lib ? 'Lib' : name), 18, 2 * (left + wide - cx) - 4, { literal: true, font: on ? 'bold' : 'label' }), cx, cy + 34, 18, c, { literal: true, align: 'center', font: on ? 'bold' : 'label' });
                const th = Math.min(84, Math.floor(pitch));     // (more entries: the targets as tall as the pitch, never overlapping)
                const hit = FILL ? left : Math.max(left, edgeInset);
                if (cv.own) cv.target(hit, cy + 4 - th / 2, left + wide - hit, th, () => show(m === 'search' ? 'results' : m), 'rail:' + m, 16);
            });
        }

        // the tile the controller or the touchpad's pointer is on: a lighter card in a white frame, seen at a glance
        const focusCard = (cv, x, y) => { cv.roundRect(x - 10, y - 10, TW + 20, TILE_H + 16, 18, '#333333'); cv.strokeRoundRect(x - 10, y - 10, TW + 20, TILE_H + 16, 18, 4, '#ffffff'); };
        /* a tile: the 16:9 thumb, its length, two lines of title, the channel and the tile's meta (views, age) */
        function drawTile(cv, r, x, y, key) {
            const cur = r.id === model.id && model.active();
            if (key === focusKey) focusCard(cv, x, y);
            const th = model.thumbs[r.id];
            if (!th) model.wantThumb(r.id);
            const pid = th && cv.place ? slot(r.id, th) : null;
            if (pid) cv.picture(pid, x, y, TW, TH, 12);
            else { cv.roundRect(x, y, TW, TH, 12, C.ph); cv.circle(x + TW / 2, y + TH / 2, 30, '#ffffff10'); tri(cv, x + TW / 2 + 2, y + TH / 2, 24, '#ffffff38'); }
            const p = model.pos[r.id];   // watched (here, else on the account): a bar along the thumbnail's foot
            const frac = p ? (p.done ? 1 : Math.min(1, p.ms / p.total)) : r.watched_pct > 0 ? r.watched_pct / 100 : 0;
            if (frac > 0) {
                const pw = Math.max(8, Math.round(TW * frac));
                cv.fillRect(x, y + TH - 5, TW, 5, '#ffffff55');
                cv.fillRect(x, y + TH - 5, pw, 5, C.red);
            }
            if (r.live) {
                const lt = translate('LIVE'), lw = cv.textWidth(lt, 20, LITB) + 16;
                cv.roundRect(x + TW - 8 - lw, y + TH - 36, lw, 28, 6, '#cc0000');     // YouTube's live red
                cv.text(lt, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            }
            if (!r.live && r.duration_s > 0) {
                const d = clock(r.duration_s * 1000), dw = cv.textWidth(d, 20, LITB) + 16;
                cv.roundRect(x + TW - 8 - dw, y + TH - 36, dw, 28, 6, '#000000cc');
                cv.text(d, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            }
            if (cur) {
                cv.strokeRoundRect(x - 2, y - 2, TW + 4, TH + 4, 14, 3, C.red);
                const pw = cv.textWidth(translate('NOW PLAYING'), 16, { literal: true, font: 'bold', spacing: 1 }) + 20;
                cv.roundRect(x + 10, y + 10, pw, 28, 6, C.red);
                cv.text(translate('NOW PLAYING'), x + 20, y + 30, 16, '#ffffff', { literal: true, font: 'bold', spacing: 1 });
            }
            const lines = wrap(cv, String(r.title || r.id));
            lines.forEach((l, k) => cv.text(l, x, y + TH + 32 + k * 30, 24, C.text, LITB));
            const my = y + TH + 32 + lines.length * 30 - 2;
            const meta = [r.channel].concat(Array.isArray(r.meta) ? r.meta : []).filter((m) => typeof m === 'string' && m).join(' · ');
            if (r.ready === false) cv.text(fit(cv, dlText(r), 20, TW, LITB), x, my, 20, r.error ? '#ff8a80' : '#ffd27a', LITB);   // a download not on the car yet
            else if (meta) cv.text(fit(cv, meta, 20, TW, LIT), x, my, 20, C.dim, LIT);
        }
        // a download's state, as its tile and the player's button say it
        const dlText = (r) => (r.server === 'uploading' ? 'Загружается на сервер ' + (r.pct || 0) + ' %'
            : r.server === 'converting' ? 'Сервер готовит видео ' + (r.pct || 0) + ' %' : r.server === 'queued' ? 'В очереди на сервере'
            : r.error === 'conversion failed' ? 'Сервер не смог открыть файл'
            : r.error === 'not enough space' ? translate('Not enough space') : r.error ? translate('Download failed')
            : r.pct > 0 ? message('Downloading {percent} %', { percent: r.pct }) : translate('Downloading...'));
        // Continue watching and On this car: what plays signed out, offline (cap download for the second)
        const onCar = () => model.library.filter((r) => !r.server);   // (an upload still on the server is not on the car)
        const offlineSecs = () => (model.resume.length ? [{ title: translate('Continue watching'), items: model.resume }] : [])
            .concat(onCar().length ? [{ title: translate('On this car'), items: onCar().slice(0, SHELF_MAX) }] : []);
        // gigabytes as the car's settings say them: one decimal under 100 ("23,4 ГБ")
        const gb = (mb) => { const g = mb / 1024; return (g < 100 ? (Math.round(g * 10) / 10).toFixed(1).replace('.', ',') : String(Math.round(g))) + ' ГБ'; };
        // Library (0.7.9): with cap upload two tabs, From YouTube (the downloads, Continue watching) and From computer
        // (videos sent through the phone page's Downloads), the car's free space at the right of them
        PAGES.library = (cv) => {
            if (!model.connected) return say(cv, OFF, OFF2);
            const up = model.can('upload'), d = model.disk;
            let top = TOP;
            if (up || d) {
                const ty = TOP + 4;
                if (up) [['yt', 'С YouTube'], ['pc', 'С компьютера']].forEach(([tab, label], i) => {
                    const x = X0 + i * 252, key = 'lib:' + tab, on = tab === libTab;
                    cv.roundRect(x, ty, 236, 54, 12, on ? '#493344' : C.ph);
                    if (focusKey === key) cv.strokeRoundRect(x, ty, 236, 54, 12, 3, '#ffffff');
                    cv.text(label, x + 118, ty + 35, 23, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                    if (cv.own) cv.target(x, ty, 236, 54, () => { if (libTab !== tab) { libTab = tab; vs('library').sy = 0; dirty = true; } }, key, 12);
                });
                if (d && d.free !== null) {   // the space: a line and a bar (green, amber under 8 GB, red under 4: downloads stop there)
                    const right = W - 45, bw = 300, txt = d.total ? 'Свободно ' + gb(d.free) + ' из ' + gb(d.total) : 'Свободно ' + gb(d.free);
                    cv.text(txt, right, ty + 24, 22, C.text, Object.assign({}, LIT, { align: 'right' }));
                    if (d.total) {
                        const used = Math.max(0, Math.min(1, 1 - d.free / d.total)), col = d.free < 4096 ? '#ff6b6b' : d.free < 8192 ? C.amber : '#5ccf8a';
                        cv.roundRect(right - bw, ty + 38, bw, 10, 5, '#3a3a3a');
                        cv.roundRect(right - bw, ty + 38, Math.max(10, Math.round(bw * used)), 10, 5, col);
                    }
                }
                top = TOP + 78;
            }
            if (up && libTab === 'pc') {
                const local = model.library.filter((r) => r.local);
                if (!local.length) {
                    cv.text('С компьютера пока ничего нет', MID, 300, 32, '#ffffff', { literal: true, align: 'center' });
                    cv.text('На компьютере откройте crmka.ecom-course.online/tools/mgu-youtube → Загрузки → С компьютера', MID, 346, 22, C.dim, { literal: true, align: 'center' });
                    cv.text('Файл подготовит сервер, а машина скачает его сама, когда будет в сети и не будет ничего играть', MID, 382, 22, C.dim, { literal: true, align: 'center' });
                    return undefined;
                }
                const n = local.filter((r) => r.ready).length;
                return drawPage(cv, [{ title: 'С компьютера', sub: n + ' из ' + local.length + ' в машине', items: local, grid: true }], top);
            }
            const yt = (up ? model.library.filter((r) => !r.local) : onCar()), n = yt.filter((r) => r.ready).length;
            const secs = (yt.length ? [{ title: up ? 'С YouTube' : translate('On this car'), sub: count(n, '{count} video', '{count} videos'), items: yt, grid: true }] : [])
                .concat(model.resume.length ? [{ title: translate('Continue watching'), items: model.resume }] : []);
            if (!secs.length) {
                if (top === TOP) return say(cv, translate('Nothing on this car yet'), translate('Download a video in the player to watch it with no internet'));
                cv.text(translate('Nothing on this car yet'), MID, 300, 32, '#ffffff', { literal: true, align: 'center' });
                cv.text(translate('Download a video in the player to watch it with no internet'), MID, 346, 22, C.dim, { literal: true, align: 'center' });
                return undefined;
            }
            return drawPage(cv, secs, top);
        };
        PAGES.english = (cv) => {
            const width = W - X0 - 45, y = TOP + 40, bottom = H + (cv.own ? cv.extra : 0) - 66;
            const button = (key, label, x, ty, w, act, selected) => {
                cv.roundRect(x, ty, w, 54, 12, selected ? '#493344' : C.ph);
                if (focusKey === key) cv.strokeRoundRect(x, ty, w, 54, 12, 3, '#ffffff');
                cv.text(label, x + w / 2, ty + 35, 23, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.target(x, ty, w, 54, act, key, 12);
            };
            ['dictionary', 'practice'].forEach((tab, i) => button('english:' + tab, i ? 'Тренировка' : 'Словарь', X0 + i * 240, TOP, 224, () => {
                if (tab !== englishTab) { practice.end(); englishTab = tab; dirty = true; }
            }, tab === englishTab));
            if (englishTab === 'practice') {
                practice.draw((s, dy, size) => cv.text(fit(cv, s, size, width, LIT), X0, TOP + dy, size, C.text, LIT),
                    (key, label, col, dy, fn) => button('practice:' + key, label, X0 + col * 295, TOP + dy, 280, fn));
                return;
            }
            const limit = Math.max(1, Math.floor((bottom - y - 47) / 62));
            const lastPage = Math.max(0, Math.ceil(words.length / limit) - 1);
            wordsPage = Math.min(wordsPage, lastPage);
            if (!words.length) {
                cv.text('Нажмите на слово в субтитрах Learn English, чтобы сохранить его здесь.', X0, y + 58, 24, C.dim, LIT);
                return;
            }
            words.slice(wordsPage * limit, (wordsPage + 1) * limit).forEach((entry, i) => {
                const row = y + 47 + i * 62;
                cv.roundRect(X0, row, width, 52, 10, C.ph);
                cv.text(fit(cv, entry.word, 24, width * 0.34, LITB), X0 + 18, row + 34, 24, '#ffffff', LITB);
                cv.text(fit(cv, entry.text, 24, width * 0.46, LIT), X0 + width * 0.37, row + 34, 24, C.text, LIT);
                if (typeof entry.known === 'boolean') cv.text(entry.known ? 'Знаю' : 'На повтор', X0 + width * 0.85, row + 34, 21, entry.known ? '#86d7ac' : C.amber, LIT);
            });
            if (lastPage) cv.text((wordsPage + 1) + ' / ' + (lastPage + 1), X0 + 90, bottom + 36, 22, C.dim, LIT);
            for (const [step, x, key, label] of [[-1, X0, 'dictionary:prev', '‹'], [1, X0 + 190, 'dictionary:next', '›']]) {
                if (wordsPage + step < 0 || wordsPage + step > lastPage) continue;
                cv.roundRect(x, bottom, 64, 54, 12, focusKey === key ? '#444444' : C.ph);
                cv.text(label, x + 32, bottom + 38, 34, '#ffffff', { literal: true, align: 'center' });
                cv.target(x, bottom, 64, 54, () => { wordsPage += step; dirty = true; }, key, 12);
            }
        };
        PAGES.signin = (cv) => (model.connected ? drawSignIn(cv) : say(cv, OFF, OFF2));

        /* a playlist: its first video's picture (two edges behind it: a stack), the video count, its name, its meta */
        function drawPlTile(cv, r, x, y, key) {
            if (key === focusKey) focusCard(cv, x, y);
            cv.roundRect(x + 28, y - 8, TW - 56, 12, 6, '#ffffff26');
            cv.roundRect(x + 14, y - 4, TW - 28, 12, 6, '#ffffff4d');
            const th = r.thumb ? model.thumbs[r.thumb] : null;
            if (r.thumb && !th) model.wantThumb(r.thumb);
            const pid = th && cv.place ? slot(r.thumb, th) : null;
            if (pid) cv.picture(pid, x, y, TW, TH, 12);
            else { cv.roundRect(x, y, TW, TH, 12, C.ph); listGlyph(cv, x + TW / 2, y + TH / 2, 60, '#ffffff38'); }
            const n = r.count === null || r.count === undefined ? translate('Playlist') : r.count === 0 ? translate('No videos') : count(r.count, '{count} video', '{count} videos');
            const nw = cv.textWidth(n, 20, LITB) + 52;
            cv.roundRect(x + TW - 8 - nw, y + TH - 36, nw, 28, 6, '#000000cc');
            listGlyph(cv, x + TW - nw + 12, y + TH - 22, 18, '#ffffff');
            cv.text(n, x + TW - 16, y + TH - 15, 20, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            const lines = wrap(cv, String(r.title || r.id));
            lines.forEach((l, k) => cv.text(l, x, y + TH + 32 + k * 30, 24, C.text, LITB));
            const meta = (Array.isArray(r.meta) ? r.meta : []).join(' · ');
            if (meta) cv.text(fit(cv, meta, 20, TW, LIT), x, y + TH + 32 + lines.length * 30 - 2, 20, C.dim, LIT);
        }

        /* a channel: a round mark with its initial, its name, its @handle; or an action (r.act: Search channels, All) */
        const HUES = ['#c62828', '#ad1457', '#6a1b9a', '#283593', '#1565c0', '#00838f', '#2e7d32', '#9e9d24', '#ef6c00', '#4e342e'];
        function drawChan(cv, r, x, y, key) {
            if (key === focusKey) focusCard(cv, x, y);
            const cx = x + TW / 2, cy = y + TH / 2, name = String(r.title || r.id);
            let h = 0;
            for (const ch of r.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
            if (r.act) {
                cv.roundRect(x, y, TW, TH, 12, C.ph);
                r.glyph(cv, cx, cy, '#ffffff');
            } else {
                cv.circle(cx, cy, 78, HUES[h % HUES.length]);
                const ini = (Array.from(name).find((ch) => /[0-9]/.test(ch) || ch.toLowerCase() !== ch.toUpperCase()) || name.charAt(0) || '?').toUpperCase();   // (Node 8: no \p{L})
                cv.text(ini, cx, cy + 26, 72, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            }
            cv.text(fit(cv, name, 24, TW, LITB), cx, y + TH + 36, 24, C.text, { literal: true, font: 'bold', align: 'center' });
            if (r.sub || r.handle) cv.text(fit(cv, r.sub || r.handle, 20, TW, LIT), cx, y + TH + 66, 20, C.dim, { literal: true, align: 'center' });
        }
        const KEYS = (cv, cx, cy, c) => {                 // a keyboard
            cv.strokeRoundRect(cx - 46, cy - 30, 92, 60, 10, 4, c);
            for (let k = 0; k < 5; k++) { cv.roundRect(cx - 34 + k * 15, cy - 18, 9, 9, 2, c); cv.roundRect(cx - 34 + k * 15, cy - 3, 9, 9, 2, c); }
            cv.roundRect(cx - 24, cy + 12, 48, 8, 3, c);
        };
        const BLOCK = (cv, cx, cy, c) => { cv.arc(cx, cy, 30, 36, 0, 360, c); cv.line(cx - 22, cy + 22, cx + 22, cy - 22, 6, c); };   // hide
        const SHOW = (cv, cx, cy, c) => { cv.arc(cx, cy, 30, 36, 0, 360, c); cv.polyline([[cx - 15, cy], [cx - 4, cy + 12], [cx + 16, cy - 12]], 6, c); };
        const ALL = (cv, cx, cy, c) => { [-20, 0, 20].forEach((d) => cv.roundRect(cx - 34, cy + d - 4, 68, 8, 4, c)); };
        // the channels, filtered by chanQ (the keyboard: one letter = names starting with it, else names holding it)
        let chanQ = '';
        function findChannel() {
            spell(ctx.app, translate('Find a channel')).then((t) => {
                if (t === null || t === undefined) { ui.open('VIEW'); return; }
                chanQ = String(t).trim(); vs('subs').sy = 0; vs('subs').off = {}; dirty = true;
                show('subs'); ui.open('VIEW');
            }).catch((e) => log.error('speller', e));
        }
        let chanFrom = 'subs';
        function openChannel(c) { if (mode !== 'channel') chanFrom = mode; model.openChannel(c.id, c.title); show('channel'); vs('channel').sy = 0; vs('channel').off = {}; }
        function chanSections() {
            const ch = model.chans;
            if (!ch || (!ch.items.length && ch.loading)) return [{ title: translate('Channels'), sub: translate('Loading...'), items: [], chan: true }];
            if (!ch.items.length) return ch.error ? [{ title: translate('Channels'), sub: whole(ch.error), items: [], chan: true }] : [];
            const find = { id: '::find', title: chanQ ? translate('Search again') : translate('Search channels'), sub: translate('A letter, or a word'), act: findChannel, glyph: KEYS };
            if (!chanQ) return [{ title: translate('Channels'), sub: count(ch.items.length, '{count} subscriptions, A-Z', '{count} subscriptions, A-Z'), items: [find].concat(ch.items), chan: true }];
            const hits = model.findChannels(chanQ);
            const all = { id: '::all', title: translate('All channels'), sub: count(ch.items.length, '{count} subscriptions', '{count} subscriptions'), act: () => { chanQ = ''; vs('subs').off = {}; dirty = true; }, glyph: ALL };
            return [{ title: message(chanQ.length === 1 ? 'Channels starting with “{query}”' : 'Channels matching “{query}”', { query: chanQ }),
                sub: hits.length ? count(hits.length, '{count} channel', '{count} channels') : translate('none'), items: [find, all].concat(hits), chan: true, grid: true }];
        }
        function drawChannel(cv) {
            const c = model.chan;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (!c) return say(cv, translate('Pick a channel in Subscriptions'));
            if (!c.items.length) return say(cv, c.loading ? message('Loading {name}...', { name: c.title || translate('the channel') }) : c.error === 'feed offline' ? translate('The video service is not reachable - check the car\'s internet connection') : whole(c.error) || translate('No videos on this channel'), c.title || null);
            const hid = hidden.indexOf(c.title) >= 0;
            const tog = { id: '::hide', title: hid ? translate('Show this channel') : translate('Hide this channel'), sub: hid ? translate('Hidden from Home, Subscriptions, Search') : translate('From Home, Subscriptions and Search'),
                act: () => toggleHidden(c.title), glyph: hid ? SHOW : BLOCK };
            drawPage(cv, (c.shelves && c.shelves.length ? c.shelves : [{ title: translate('Videos'), items: c.items, grid: true }])
                .map((s, i) => (i === 0 ? Object.assign({}, s, { title: c.title + (s.title ? ' · ' + s.title : ''), items: [tog].concat(noShorts(s.items)) }) : Object.assign({}, s, { items: noShorts(s.items) })))
                .filter((s, i) => i === 0 || s.items.length));   // (a Shorts shelf, Shorts not shown: gone)
        }

        // (0.7.22) History: two tabs. The account's History as it was, and the owner's favourite channels by category
        // (favs.js: kept on his server), each channel a shelf of its newest videos with a tile that opens the channel
        let histTab = 'hist', favCat = 0, favOff = 0;      // (favOff: the first category shown in the row, more of them than fit)
        const FAV_WHY = { old: 'Нужна служба YouTube 0.6.0 или новее', service: 'Служба YouTube не отвечает', net: 'Проверьте интернет машины', no_bridge: 'Служба YouTube не может выйти на сервер' };
        function drawHist(cv) {
            const tab = (key, label, x, y, h, size, act, selected) => {
                const w = Math.round(cv.textWidth(label, size, LITB)) + 44;
                cv.roundRect(x, y, w, h, 12, selected ? '#493344' : C.ph);
                if (focusKey === key) cv.strokeRoundRect(x, y, w, h, 12, 3, '#ffffff');
                cv.text(label, x + w / 2, y + Math.round(h / 2 + size * 0.36), size, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                if (cv.own) cv.target(x, y, w, h, act, key, 12);
                return w + 12;
            };
            const go = (fn) => () => { fn(); const v = vs('hist'); v.sy = 0; v.off = {}; dirty = true; };
            const fav = histTab === 'fav', fs = favP.state, cats = fav && fs.cats ? fs.cats : [];
            let x = X0;
            x += tab('hist:tab:hist', 'История', x, TOP, 50, 23, go(() => { histTab = 'hist'; }), !fav);
            tab('hist:tab:fav', 'Избранные каналы', x, TOP, 50, 23, go(() => { histTab = 'fav'; favP.load(histTab === 'fav'); }), fav);
            if (!fav) { pageTop = TOP + 60; try { drawFeed(cv, 'hist'); } finally { pageTop = null; } return; }
            favP.load(false);
            if (!cats.length) {
                const why = fs.error ? FAV_WHY[fs.error] || String(fs.error) : '';
                cv.text(fs.cats ? 'В избранном пока нет каналов' : fs.error ? 'Избранные каналы не загрузились' : 'Загружаю избранные каналы…', MID, 300, 32, '#ffffff', { literal: true, align: 'center' });
                cv.text(fit(cv, fs.cats ? 'Добавьте их на странице телефона, раздел «Избранное»' : why, 22, 1200, LIT), MID, 346, 22, C.dim, { literal: true, align: 'center' });
                return;
            }
            if (favCat >= cats.length) favCat = 0;
            // the categories in one row: those that fit from favOff on, with arrows to the rest
            const wd = (c) => Math.round(cv.textWidth(c.title, 20, LITB)) + 56, right = W - 24, ARROW = 68;
            const fits = (from) => { let n = 0, at = X0 + (from > 0 ? ARROW : 0); while (from + n < cats.length && at + wd(cats[from + n]) <= right - (from + n + 1 < cats.length ? ARROW : 0)) at += wd(cats[from + n++]); return Math.max(1, n); };
            if (favOff >= cats.length) favOff = 0;
            const n = fits(favOff);
            x = X0;
            if (favOff > 0) x += tab('hist:cat:<', '<', x, TOP + 60, 44, 22, () => { let p = favOff - 1; while (p > 0 && p - 1 + fits(p - 1) >= favOff) p--; favOff = p; dirty = true; }, false);
            for (let i = favOff; i < favOff + n; i++) x += tab('hist:cat:' + i, cats[i].title, x, TOP + 60, 44, 20, go(() => { favCat = i; }), i === favCat);
            if (favOff + n < cats.length) tab('hist:cat:>', '>', x, TOP + 60, 44, 22, () => { favOff += n; dirty = true; }, false);
            drawPage(cv, cats[favCat].chans.map((ch) => ({ title: ch.title, sub: ch.items.length ? '' : 'новых видео нет',
                items: ch.items.concat([{ id: '::ch' + ch.id, title: 'Открыть канал', sub: ch.title, act: () => openChannel({ id: ch.id, title: ch.title }), glyph: ALL }]) })), TOP + 114);
        }

        // a shelf's arrow for touch: shifts it by four tiles. Its target goes before the tiles' (a tap on it is not
        // the tile under it), the drawing after them (returned: drawn by the caller once the tiles are)
        function chevron(cv, cx, cy, dir, run, key) {
            cv.target(cx - 32, cy - 32, 64, 64, run, key, 32);
            return () => {
                cv.circle(cx, cy, 32, '#00000099'); cv.circle(cx, cy, 29, key === focusKey ? '#ffffff' : '#303030');
                cv.polyline([[cx - 5 * dir, cy - 11], [cx + 6 * dir, cy], [cx - 5 * dir, cy + 11]], 4.5, key === focusKey ? '#0f0f0f' : '#ffffff');
            };
        }

        /*
         * A browsing page: rows of tiles, each a shelf (its own sideways offset, a title) or a grid's row of four.
         * sections [{ title, items, grid }]. Scrolls up and down (a finger, the controller); targets for the tiles
         * shown and one more past each edge of a shelf, on every row, drawn or not (the knob turns through all of
         * them, whatever the page's scroll; onPageFocus brings the one it is on into view). Keys: <mode letter>:<row>:<video id>.
         */
        const view = {};                                  // mode -> { sy, off: { row: first tile shown } }
        const vs = (m) => view[m] || (view[m] = { sy: 0, max: 0, off: {} });
        let laid = { mode: null, rows: [], viewH: 0, where: {} }, focusKey = null, dwell = null;
        function layout(sections) {
            const rows = [];
            let y = 10;
            sections.forEach((sc) => {
                const chunks = sc.grid ? [] : [sc.items];
                if (sc.grid) for (let i = 0; i < sc.items.length; i += PER_ROW) chunks.push(sc.items.slice(i, i + PER_ROW));
                chunks.forEach((items, k) => {
                    const title = k === 0 ? sc.title : null, h = (title ? HEAD_H : 0) + TILE_H + (sc.grid && k < chunks.length - 1 ? GRID_GAP : SHELF_GAP);
                    // all: what a tile played goes on with (autoplay): a grid's whole list, not its row of four
                    rows.push({ title, sub: k === 0 ? sc.sub : null, items, all: sc.items, y, h, hs: !sc.grid && items.length > PER_ROW, chan: !!sc.chan, pl: !!sc.pl });
                    y += h;
                });
            });
            return { rows, h: y };
        }
        let pageTop = null;        // (History's tabs take a strip above its page)
        function drawPage(cv, sections, top = pageTop === null ? TOP : pageTop) {
            const st = vs(mode), bottom = H + (cv.own ? cv.extra : 0), viewH = bottom - top, L = layout(sections);
            st.max = Math.max(0, L.h - viewH);
            st.sy = Math.max(0, Math.min(st.max, st.sy));
            const where = {}, letter = mode[0];
            const ys = L.rows.map((r) => top + r.y - st.sy);
            const vis = L.rows.map((r, i) => ys[i] + r.h > top && ys[i] < bottom);
            const after = [];
            cv.clip(RAIL_W, top, W - RAIL_W, bottom - top);
            L.rows.forEach((row, ri) => {
                const y = ys[ri], shown = vis[ri], n = row.items.length, ty = y + (row.title ? HEAD_H : 0);
                if (row.title && shown) {
                    const tw = cv.text(fit(cv, row.title, 30, 1100, LITB), X0, y + 34, 30, '#ffffff', LITB);
                    if (row.sub) cv.text(row.sub, X0 + tw + 18, y + 34, 22, C.dim, LIT);
                }
                const max = row.hs ? n - PER_ROW : 0, off = Math.max(0, Math.min(max, st.off[ri] || 0));
                st.off[ri] = off;
                // touch: arrows where tiles are hidden (recorded first: a tap on one is not the tile under it)
                if (cv.own && shown && row.hs) {
                    if (off > 0) after.push(chevron(cv, X0 + 4, ty + TH / 2, -1, () => { st.off[ri] = Math.max(0, off - PER_ROW); dirty = true; }, letter + ':' + ri + ':<'));
                    if (off < max) {
                        if (!FILL) after.push(() => { for (let k = 0; k < 6; k++) cv.fillRect(W - 108 + k * 16, ty - 10, 16, TILE_H + 16, [15, 15, 15, Math.round(255 * (0.3 + k * 0.14))]); });
                        after.push(chevron(cv, W - 48, ty + TH / 2, 1, () => { st.off[ri] = Math.min(max, off + PER_ROW); dirty = true; }, letter + ':' + ri + ':>'));
                    }
                }
                // every tile a target (the knob enters a row at its first tile, whatever its offset), the ones in view drawn
                for (let i = 0; i < n; i++) {
                    const r = row.items[i], x = X0 + (i - off) * PITCH, key = letter + ':' + ri + ':' + r.id;
                    if (shown && i >= off - 1 && i <= off + PER_ROW && x + TW > RAIL_W && x < W) (row.chan || r.act ? drawChan : row.pl ? drawPlTile : drawTile)(cv, r, x, ty, key);
                    const run = r.act ? () => r.act() : row.chan ? () => openChannel(r) : row.pl ? () => openPlaylist(r) : () => play(r.id, r, row.all);
                    if (cv.own) { cv.target(x - 10, ty - 10, TW + 20, TILE_H + 16, run, key, 18); where[key] = { ri, i }; }
                }
            });
            after.forEach((fn) => fn());
            cv.noclip();
            laid = { mode, rows: L.rows, viewH, where };
            // a finger drags the page; the knob goes tile to tile (onPageFocus scrolls), no page-wide scroll place
            if (cv.own && st.max > 0) cv.scroll = { tiles: true };
        }
        // the controller on a tile: its shelf turned and the page scrolled so that it shows whole
        if (ctx.onPageFocus) ctx.onPageFocus((key, how) => {
            if (key !== focusKey) dirty = true;
            focusKey = key;
            // resting half a second on a video: the daemon looks its streams up now, so a press plays ~2.5 s sooner
            clearTimeout(dwell);
            const vid = /^[a-z]+:\d+:([A-Za-z0-9_-]{11})$/.exec(key || '');
            const lw = laid.mode === mode && laid.where[key], lr = lw && laid.rows[lw.ri].items[lw.i];
            if (vid && !(lr && lr.live)) dwell = setTimeout(() => { if (focusKey === key) model.prefetch(vid[1]); }, 500);
            if (key && key.indexOf('ov:') === 0) {
                if (paneMode === 'learn' && (key === 'ov:pclose' || key.startsWith('ov:word:'))) return;
                if (how !== 'pointer' && paneBody) paneReveal(key);
                wake();
                return;
            }      // the controller in the player: its overlay (and the pane's place it is on, in view)
            if (how === 'pointer') return;                                 // the pointer picks what shows: the page stays put
            const w = key && laid.mode === mode && laid.where[key];
            if (!w) return;
            const st = vs(mode), row = laid.rows[w.ri];
            if (row.hs) {
                const off = st.off[w.ri] || 0;
                if (w.i < off) st.off[w.ri] = w.i; else if (w.i > off + PER_ROW - 1) st.off[w.ri] = w.i - PER_ROW + 1;
            }
            const top = row.y - 8, bot = row.y + row.h;
            if (top < st.sy) st.sy = Math.max(0, top); else if (bot > st.sy + laid.viewH) st.sy = Math.min(st.max, bot - laid.viewH);
            dirty = true;
        });
        if (ctx.onScroll) ctx.onScroll((dy) => {
            if (mode === 'browser') return browserP ? browserP.scroll(dy) : false;   // (the web page, on the server)
            if (wifiP && wifiP.on) return false;
            if (!browsing()) return false;
            const st = vs(mode), y = Math.max(0, Math.min(st.max, st.sy + dy)), moved = y !== st.sy;
            st.sy = y;
            if (moved) dirty = true;
            return moved;
        });

        // a message in the middle of the page (RideTube's mark over it), a grey line under it
        let MID = (RAIL_W + W) / 2;
        // Visual origin is always the screen edge. Only the reachable part receives targets.
        function inset(cv) {
            const pl = cv.place;
            FILL = !!(pl && pl.scale && pl.ox === 0 && pl.oy === 0);
            const tx = pl && pl.touchX !== undefined ? pl.touchX : HMI.left;
            edgeWhy = pl && pl.edge ? pl.edge : '';
            edgeInset = cv.own && pl && pl.scale ? Math.max(0, Math.ceil((tx - pl.ox) / pl.scale)) : 0;
            RAIL_W = FILL ? RAIL0 - 12 : edgeInset ? Math.max(RAIL0, edgeInset + 82) : RAIL0;   // (the whole screen: the rail right at its edge)
            X0 = RAIL_W + TILE_X - RAIL0;
            MID = (RAIL_W + W) / 2;
            if (FILL || edgeInset) {
                TOP = 12;
                PITCH = Math.floor((W - 16 - X0 + 26) / PER_ROW);
                TW = PITCH - 26; TH = Math.round(TW * 9 / 16);
            } else { TOP = 38; TW = 320; TH = 180; PITCH = 348; }
            TILE_H = TH + 98;
        }
        function say(cv, msg, sub) {
            if (browsing()) logo(cv, MID, 200, 76);
            cv.text(fit(cv, msg, 34, 1360, LIT), browsing() ? MID : W / 2, 290, 34, '#ffffff', { literal: true, align: 'center' });
            if (sub) cv.text(fit(cv, sub, 24, 1360, LIT), browsing() ? MID : W / 2, 336, 24, C.dim, { literal: true, align: 'center' });
        }
        let OFF = translate('The RideTube service (jap-ridetube-d) is not running');
        let OFF2 = translate('Install the RideTube service (jap-ridetube-d) from the MGU Store');
        PAGES.health = require('./health')({ model, say, fit, t: whole, message: whole, count, C, focus: () => focusKey, edge: () => (FILL ? edgeInset === 0 : null), edgeWhy: () => edgeWhy, race: () => race.speed(), get X0() { return X0; }, get TOP() { return TOP; }, H, W, get OFF() { return OFF; }, get OFF2() { return OFF2; } });
        // the phone bridge (bridge.js): the owner's phone, over the internet, through his server. It shows on the phone
        // what plays, the page here and the player's switches, and its actions run as taps here would
        bridgeP = require('./bridge')({ model, log, send: (o) => ctl.send(o),
            snapshot: () => ({
                app: APP_VERSION, lang: getLanguage(),
                // (Health check: what the phone page shows as its title says how this screen and the loading game run here)
                screen: { mode, title: mode === 'health' ? 'меню: ' + (edgeInset ? 'отступ' : 'у края') + ' (' + edgeWhy + ')' + (race.speed().fps ? ' · игра ' + race.speed().fps + ' к/с' + (race.speed().lite ? ', меньше деталей' : '') : '')
                    : mode === 'channel' && model.chan ? model.chan.title : mode === 'list' && model.plist ? model.plist.title : mode === 'results' ? String(model.q || '') : '' },
                queue: upcoming(), channel: model.channel || (model.item(model.id) || {}).channel || '',
                opts: { quality: String(settings.get('quality') || 'auto'), fill: settings.get('fill') !== false, repeat: repeatOn(), audio_only: audioOnly,
                    learn: paneMode === 'learn', shorts: !!settings.get('shorts'), members: !!settings.get('members') }
            }),
            act: {
                // a video from the phone plays here; the list it was picked from plays on after it (as a tap's shelf)
                play: (id, items) => { const it = items.find((r) => r.id === id) || model.item(id) || { id }; play(id, it, items.length ? items : null); },
                toggle: () => model.toggle(),
                pause: () => { if (model.state === 'playing') model.toggle(); },
                resume: () => { if (model.state === 'paused') model.toggle(); },
                next: () => skipNext(true, true),
                prev: () => skipPrev(true),
                close: () => closeVideo(),
                seek: (ms) => model.seekTo(ms),
                skip: (ms) => model.skip(ms),
                quality: (q) => { settings.set('quality', q); model.quality(q); },
                fill: (on) => { settings.set('fill', on); model.fill(on); },
                repeat: (on) => { if (repeatOn() !== on && canRepeat()) toggleRepeat(); },
                audioOnly: (on) => setAudioOnly(on),
                learnPanel: (on) => { if ((paneMode === 'learn') !== on && model.id && (!on || canPane('learn'))) togglePane('learn'); },
                // the car's screen shows a page (the phone's "Show in the car")
                open: (pg, q, id) => {
                    if (pg === 'search') { if (!search(q)) { show('results'); ui.open('VIEW'); } return; }
                    if (pg === 'channel') { openChannel({ id, title: '' }); ui.open('VIEW'); return; }
                    if (pg === 'list') { openPlaylist({ id, title: '' }); ui.open('VIEW'); return; }
                    if ((pg === 'hist' && !model.can('hist')) || (pg === 'library' && !model.can('download')) || (pg === 'remote' && !model.can('remote') && !model.can('bridge'))) return;
                    if (pg === 'remote' && remote) remote.refresh();
                    show(pg);
                    ui.open('VIEW');
                },
                download: (id) => model.download(id, String(settings.get('quality') || 'auto')),
                remove: (id) => model.remove(id),
                setting: (key, value) => { settings.set(key, value); dirty = true; },
                voice: () => voiceStart()
            } });
        setInterval(() => { try { bridgeP.tick(); } catch (e) { log.error('bridge', e); } }, 500);
        remote = require('./remote')({ model, send: (o) => ctl.send(o), changed, lang: getLanguage, say, fit, t: whole, message: whole, C, QR, focus: () => focusKey, get X0() { return X0; }, get TOP() { return TOP; }, H, W, get OFF() { return OFF; }, get OFF2() { return OFF2; },
            bridge: bridgeP, bridgeOn: (on) => settings.set('phone_bridge', on) });
        PAGES.remote = remote.draw;
        browserP = require('./browser')({ model, log, send: (o) => ctl.send(o), redraw: () => { dirty = true; kick(); }, flash, say, fit, clock, tri, C, W, H,
            get X0() { return X0; }, get TOP() { return TOP; }, get OFF() { return OFF; }, get OFF2() { return OFF2; }, focus: () => focusKey,
            setImage, decode: require('./jpeg'), file: path.join(ctx.dataDir, 'browser.json'), moving: () => parked.moving(),
            place: () => ctx.display && ctx.display.place,
            voice: () => { voiceFor = 'browser'; voiceStart(); }, play: (id, it) => play(id, it),
            visible: () => mode === 'browser' && ui.isVisible('VIEW') });
        PAGES.browser = browserP.draw;
        favP = require('./favs')({ model, send: (o) => ctl.send(o), redraw: () => { dirty = true; kick(); } });
        wifiP = require('./wifi')({ model, send: (o) => ctl.send(o), redraw: () => { dirty = true; kick(); }, flash, fit, C, W, H, focus: () => focusKey,
            get X0() { return X0; }, get TOP() { return TOP; }, moving: () => parked.moving(), place: () => ctx.display && ctx.display.place });
        setInterval(() => { try { if (ui.isVisible('VIEW')) wifiP.tick(); } catch (e) { log.error('wifi', e); } }, 500);
        // a phone action, as a tap: a search shows its results, a video plays
        remote.onDo = (a) => { if (a.do === 'search') search(a.q, true); else play(a.id); changed(); };
        // the Search page (search.js): its row of tiles, then the results. A search just run, answered: the results
        // scrolled up under the row's foot, and the controller (when in use) onto the first one
        function drawResults(cv) {
            if (!model.connected) return say(cv, OFF, OFF2);
            if (cv.own) {
                const links = SEARCH_LINKS.filter((link) => !link[3] || model.can(link[3]));
                const pitch = Math.floor((W - X0 - 18) / links.length);
                links.forEach(([id, label, icon], i) => {
                    const x = X0 + pitch * i, w = pitch - 12, key = 'search:' + id;
                    cv.roundRect(x, TOP, w, 62, 14, C.ph);
                    if (key === focusKey) cv.strokeRoundRect(x, TOP, w, 62, 14, 3, '#ffffff');
                    icon(cv, x + 33, TOP + 31, C.text, C.ph);
                    cv.text(fit(cv, translate(label), 23, w - 75, LITB), x + 65, TOP + 39, 23, C.text, LITB);
                    cv.target(x, TOP, w, 62, () => { if (id === 'remote' && remote) remote.refresh(); show(id); backKey.results = key; }, key, 14);
                });
            }
            const jump = toResults && !model.searching && model.results.length > 0;
            if (!model.searching) toResults = false;
            if (jump) vs('results').sy = HEAD_H + TILE_H + SHELF_GAP + 2;    // (row 1's top: layout's y 10 + row 0 - 8)
            drawPage(cv, page.sections(shown), TOP + (cv.own ? 74 : 0));
            const first = jump && focusKey && Object.keys(laid.where).find((k) => /^r:1:/.test(k));
            if (first && ctx.focus) setImmediate(() => ctx.focus(first));
        }
        function drawFeed(cv, which) {
            const f = model.feeds[which], a = model.auth.state;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (a === 'unsupported') return say(cv, translate('Signing in needs a newer jap-ridetube-d tool on the car'));
            const off = which === 'home' ? offlineSecs() : [];
            if (a !== 'signed_in' && off.length) {   // signed out: what plays without the account, then how to sign in
                const signin = { id: '::signin', title: translate('Sign in'), sub: translate('Your Home, Subscriptions, Watch later and playlists, on the car'),
                    glyph: (c2, x, y) => logo(c2, x, y, 96), act: () => { show('signin'); model.authStart(true); } };
                return drawPage(cv, [Object.assign({}, off[0], { items: [signin].concat(off[0].items) })].concat(off.slice(1)));   // first, as Search's own tiles
            }
            if (a !== 'signed_in') return drawSignIn(cv);
            if (off.length && f && !f.items.length && f.error) return drawPage(cv, off);   // no internet: what is on the car
            const chans = which === 'subs' && model.chans && model.chans.items.length;   // the channels show without the videos
            if ((!f || !f.items.length) && !chans) {
                return say(cv, !f || f.loading ? message('Loading {name}...', { name: translate(NAMES[which]) }) : f.error === 'feed offline' ? translate('The video service is not reachable - check the car\'s internet connection')
                    : f.error ? translate(NAMES[which]) + ': ' + whole(f.error) : which === 'wl' ? translate('Nothing in Watch later') : translate('No videos here yet'), which === 'wl' && f && !f.loading && !f.error ? translate('Videos you save for later show here') : null);
            }
            let secs;
            if (which === 'home') {
                const wl = model.feeds.wl;
                secs = offlineSecs()
                    .concat(f.shelves || [{ title: translate('Recommended'), items: f.items, grid: true }])
                    .concat(wl && wl.items.length ? [{ title: translate('Watch later'), items: wl.items.slice(0, SHELF_MAX) }] : []);
            } else secs = !f ? [] : f.shelves && which !== 'wl' ? f.shelves : [{ title: translate(NAMES[which]), sub: count(f.items.length, '{count} videos', '{count} videos') + (f.loading ? ' · ' + translate('Loading...') : ''), items: f.items, grid: true }];
            if (which === 'subs') secs = chanSections().concat(chanQ || !f || !f.items.length ? [] : secs);
            drawPage(cv, secs.map((sc) => (sc.chan ? sc : Object.assign({}, sc, { items: shown(sc.items) }))).filter((sc) => sc.chan || sc.items.length));
        }
        // the account's playlists, a grid; one opens as its videos (the Playlists page stays lit on the rail)
        function openPlaylist(p) { model.openPlaylist(p.id, p.title); show('list'); vs('list').sy = 0; vs('list').off = {}; }
        let OFFLINE = translate('The video service is not reachable - check the car\'s internet connection');
        function drawPlaylists(cv) {
            const p = model.pls, a = model.auth.state;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (a === 'unsupported') return say(cv, translate('Signing in needs a newer jap-ridetube-d tool on the car'));
            if (a !== 'signed_in') return drawSignIn(cv);
            if (!p || !p.items.length) {
                if (p && p.error === 'unknown cmd playlists') return say(cv, translate('Playlists need a newer jap-ridetube-d tool on the car'), translate('Update the RideTube service in the MGU Store'));
                return say(cv, !p || p.loading ? message('Loading {name}...', { name: translate('Playlists') }) : p.error === 'feed offline' ? OFFLINE : p.error ? translate('Playlists') + ': ' + whole(p.error) : translate('No playlists yet'),
                    p && !p.loading && !p.error ? translate('Playlists you make or save on YouTube show here') : null);
            }
            drawPage(cv, [{ title: translate('Playlists'), sub: count(p.items.length, '{count} playlist', '{count} playlists'), items: p.items, grid: true, pl: true }]);
        }
        function drawPlaylist(cv) {
            const p = model.plist;
            if (!model.connected) return say(cv, OFF, OFF2);
            if (!p) return say(cv, translate('Pick a playlist in Playlists'));
            if (!p.items.length) return say(cv, p.loading ? message('Loading {name}...', { name: p.title || translate('the playlist') }) : p.error === 'feed offline' ? OFFLINE
                : p.error === 'unknown cmd playlists' ? translate('Playlists need a newer jap-ridetube-d tool on the car') : whole(p.error) || translate('This playlist is empty'), p.title || null);
            // as Watch later: members-only videos (the setting off) and hidden channels left out, and said so
            const vids = shown(p.items), off = p.items.length - vids.length;
            if (!vids.length) return say(cv, message('Nothing to show in {name}', { name: p.title || translate('this playlist') }), count(off, '{count} video hidden: members-only (Settings) or a hidden channel', '{count} videos hidden: members-only (Settings) or a hidden channel'));
            drawPage(cv, [{ title: p.title || translate('Playlist'), sub: count(vids.length, '{count} video', '{count} videos') + (off ? ' · ' + count(off, '{count} hidden', '{count} hidden') : '') + (p.loading ? ' · ' + translate('Loading...') : ''), items: vids, grid: true }]);
        }
        // not signed in: a QR code for the sign-in page, the code to enter there in big letters, on a card
        function drawSignIn(cv) {
            const a = model.auth;
            // a code expired or refused, or signed out: a new one only when asked (a tap, or Sign in in the menu)
            if (a.state === 'error' || a.state === 'signed_out') {
                say(cv, a.state === 'error' ? message('Sign-in is not available ({error}) - tap to try again', { error: a.msg || translate('error') })
                    : cv.own ? translate('Tap here to get a sign-in code') : translate('Sign in (menu) to get a sign-in code'),
                translate('Your Home, Subscriptions, Watch later and playlists, on the car'));
                if (cv.own) cv.target(MID - 520, 160, 1040, 200, () => model.authStart(true), 'signin', 16);
                return;
            }
            if (a.state !== 'code' || !a.code) return say(cv, translate('Getting a sign-in code...'));
            const url = /^https:\/\//.test(a.url || '') ? a.url : SIGNIN_URL;
            let q;
            try { q = QR.encode(url); } catch (e) { q = null; }   // longer than a version 4 code holds
            const code = { literal: true, font: 'bold', spacing: 6 }, cwid = cv.textWidth(a.code, 54, code), hint = (q ? translate('Scan the code, or go to ') : '') + url.replace(/^https:\/\//, '');
            const side = q ? (q.length + 8) * 8 : 0, textW = Math.max(cwid + 56, cv.textWidth(hint, 26, LIT), 88 + cv.textWidth(translate('Sign in'), 44, LITB), 560);
            const cw = Math.min(1400, 44 + side + 80 + textW + 64), ch = 444, cx = Math.round(MID - cw / 2), cy = TOP + Math.max(14, Math.round((H + (cv.own ? cv.extra : 0) - TOP - ch) / 2)), dy = cy - 58;
            cv.roundRect(cx, cy, cw, ch, 24, C.card);
            const qx = cx + 44, qy = cy + Math.round((ch - side) / 2);
            if (q) {
                cv.roundRect(qx - 6, qy - 6, side + 12, side + 12, 18, '#ffffff');
                QR.draw(cv, url, qx, qy, 8);
            }
            const tx = qx + side + 80;
            logo(cv, tx + 34, 128 + dy, 68);
            cv.text(translate('Sign in'), tx + 88, 144 + dy, 44, '#ffffff', LITB);
            cv.text(hint, tx, 206 + dy, 26, '#ffffff', LIT);
            cv.text(translate('Enter this code on your phone'), tx, 262 + dy, 30, C.dim, LIT);
            cv.roundRect(tx, 286 + dy, cwid + 56, 96, 16, C.bg);
            cv.text(a.code, tx + 28, 355 + dy, 54, '#ffffff', code);
            cv.text(translate('The account stays on the car; this app never sees a password'), tx, 430 + dy, 20, C.dim, LIT);
        }
        // Send logs to the developer: the question (Send / Cancel), Sending..., the code, or why not
        function drawLogs(cv) {
            if (!model.connected) return say(cv, OFF, OFF2);
            const l = model.logs || { state: 'confirm' };
            const btn = (x, label, key, fn, accent) => {
                const w = 300, h = 76, y = 400;
                cv.roundRect(x - w / 2, y, w, h, 38, key === focusKey ? '#ffffff' : accent ? C.red : C.card);
                cv.text(whole(label), x, y + 49, 30, key === focusKey ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
                if (cv.own) cv.target(x - w / 2, y, w, h, () => { fn(); dirty = true; }, key, 38);
            };
            const send = () => model.sendLogs(APP_VERSION), back = () => { model.dropLogs(); goBack(logsFrom); };
            if (l.state === 'sending') return say(cv, whole('Sending...'));
            if (l.state === 'sent') {
                say(cv, whole('Sent. Add this code to your GitHub issue:'));
                cv.text(l.code, MID, 360, 54, '#ffffff', { literal: true, font: 'bold', spacing: 6, align: 'center' });
                if (cv.own) btn(MID, 'Close', 'logs:close', back);
                return undefined;
            }
            if (l.state === 'error') say(cv, whole(LOGS_ERR[l.msg] || LOGS_ERR.failed));
            else say(cv, whole('Send RideTube\'s recent logs to the developer?'), whole('Account details and the videos you watched are removed first.'));
            if (!cv.own) return cv.text(whole('To send them, press Send logs to the developer in the menu again'), MID, 390, 24, C.dim, { literal: true, align: 'center' });
            btn(MID - 180, l.state === 'error' ? 'Try again' : 'Send', 'logs:send', send, true);
            btn(MID + 180, 'Cancel', 'logs:cancel', back);
            return undefined;
        }
        // lines of at most maxW: breaks at spaces, and between Chinese characters (Chinese has no spaces)
        function paragraph(cv, text, size, maxW) {
            const ls = [];
            for (const tok of String(text).match(/[\u3000-\u9fff\uff00-\uffef]|[^\s\u3000-\u9fff\uff00-\uffef]+|\s+/g) || []) {
                const t = ls.length ? ls[ls.length - 1] + tok : tok;
                if (ls.length && cv.textWidth(t.replace(/\s+$/, ''), size, LIT) <= maxW) ls[ls.length - 1] = t;
                else if (!/^\s+$/.test(tok)) ls.push(tok);
            }
            return ls.map((l) => l.trim());
        }
        // the wrong-clock warning: drawn as the logs page; OK (or any other page) goes back to where it showed over
        function drawClock(cv) {
            const lines = paragraph(cv, whole(CLOCK_MSG, { date: model.clock || '?' }), 28, 1240);
            cv.text(whole('Security warning'), MID, 104, 34, C.amber, { literal: true, font: 'bold', align: 'center' });
            lines.slice(0, 6).forEach((l, i) => cv.text(l, MID, 160 + i * 40, 28, '#ffffff', { literal: true, align: 'center' }));
            if (!cv.own) return cv.text(whole('Pick any page to go on'), MID, 440, 24, C.dim, { literal: true, align: 'center' });
            const w = 300, h = 76, y = 410, f = focusKey === 'clock:ok';
            cv.roundRect(MID - w / 2, y, w, h, 38, f ? '#ffffff' : C.red);
            cv.text(whole('OK'), MID, y + 49, 30, f ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
            cv.target(MID - w / 2, y, w, h, () => { goBack(clockFrom); dirty = true; }, 'clock:ok', 38);
            return undefined;
        }
        // What's new after an update (news.js): the series' notes, one a line, and OK back to where it was
        function drawNews(cv) {
            newsDue = null;                              // (shown: once)
            const v = news.series(APP_VERSION), notes = news.NOTES[v] || [];
            cv.text(whole(news.TITLE, { version: v }), MID, 96, 36, C.amber, { literal: true, font: 'bold', align: 'center' });
            const L = MID - 600;
            notes.slice(0, 7).forEach((k, i) => {
                const y = 150 + i * 40;
                cv.circle(L, y - 9, 6, C.red);
                cv.text(fit(cv, whole(k), 26, 1180, LIT), L + 22, y, 26, '#ffffff', LIT);
            });
            if (!cv.own) return cv.text(whole('Pick any page to go on'), MID, 460, 24, C.dim, { literal: true, align: 'center' });
            const w = 300, h = 76, y = 430, f = focusKey === 'news:ok';
            cv.roundRect(MID - w / 2, y, w, h, 38, f ? '#ffffff' : C.red);
            cv.text(whole('OK'), MID, y + 49, 30, f ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
            cv.target(MID - w / 2, y, w, h, () => { goBack(newsFrom); dirty = true; }, 'news:ok', 38);
            return undefined;
        }
        function drawPlayer(cv) {
            cv.fillRect(0, TOP, W, H - TOP, videoShown ? '#000000' : C.bg);
            if (videoShown) cv.fillRect(BOX.x, BOX.y, BOX.w, BOX.h, '#000000');
            if (videoShown) cv.video(VID, ...vbox(BOX.x, BOX.y, BOX.w, BOX.h), 0);
            const cx = BOX.x + BOX.w / 2, cy = BOX.y + BOX.h / 2 - 10, bot = BOX.y + BOX.h;
            // the title and channel over a scrim at the top
            if (model.title) {
                cv.gradientRect(BOX.x, BOX.y, BOX.w, 130, [[0, '#000000d0'], [1, '#00000000']]);
                const it = model.item(model.id);
                cv.text(fit(cv, model.title, 30, BOX.w - 60, LITB), BOX.x + 30, BOX.y + 48, 30, '#ffffff', LITB);
                if (it && it.channel) cv.text(fit(cv, it.channel, 22, BOX.w - 60, LIT), BOX.x + 30, BOX.y + 82, 22, '#cccccc', LIT);
            }
            let mid = null;
            if (!model.connected) mid = translate('The RideTube service (jap-ridetube-d) is not running');
            else if (model.state === 'preparing') {
                const p = Math.max(0, Math.min(100, model.pct || 0));
                cv.circle(cx, cy - 20, 54, '#00000099');
                cv.arc(cx, cy - 20, 44, 52, 0, 360, '#ffffff26');
                if (p > 0) cv.arc(cx, cy - 20, 44, 52, 0, p * 3.6, C.red, { round: true });
                cv.text(Math.round(p) + '%', cx, cy - 10, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                cv.text(prepText(), cx, cy + 82, 26, '#dddddd', { literal: true, align: 'center' });
            } else if (model.state === 'error') mid = translate('Error: ') + (model.error ? whole(model.error) : translate('playback stopped'));
            else if (!model.active()) mid = model.state === 'ended' ? translate('Finished') : translate('Pick a video on Home or Search');
            else if (audioOnly) mid = translate('Audio only - the picture is off');
            else if (!cv.place || !gpu()) mid = translate('The picture needs the GPU renderer (mgu-render) - the sound plays');
            else if (!videoShown) mid = translate('Starting the picture...');
            if (model.state === 'paused' && !mid) { cv.circle(cx, cy, 60, '#000000a0'); cv.arc(cx, cy, 57, 60, 0, 360, '#ffffff50'); tri(cv, cx + 5, cy, 46, '#ffffff'); }
            if (mid) {
                if (model.state === 'paused') { cv.circle(cx, cy - 40, 46, '#000000a0'); tri(cv, cx + 4, cy - 40, 36, '#ffffff'); }
                cv.text(fit(cv, mid, 34, 1500, LIT), W / 2, BOX.y + BOX.h / 2 + (model.state === 'paused' ? 50 : 12), 34, '#ffffff', { literal: true, align: 'center' });
                if (offlineHint()) cv.text(fit(cv, offlineHint(), 26, 1500, LIT), W / 2, BOX.y + BOX.h / 2 + 56, 26, '#ffd27a', { literal: true, align: 'center' });
            }
            // the progress bar at the bottom: the track, the part played, the scrubber; the times under it
            if (model.total > 0 && model.active() && model.state !== 'preparing') {
                cv.gradientRect(BOX.x, bot - 120, BOX.w, 120, [[0, '#00000000'], [1, '#000000d8']]);
                const tx = BOX.x + 30, tw = BOX.w - 60, ty = bot - 62, k = Math.min(1, model.elapsed / model.total), fx = tx + Math.round(tw * k);
                cv.roundRect(tx, ty, tw, 6, 3, '#ffffff55');
                cv.roundRect(tx, ty, fx - tx, 6, 3, C.red);
                cv.circle(fx, ty + 3, 9, C.red);
                cv.text(clock(model.elapsed), tx, bot - 20, 24, '#ffffff', LITB);
                cv.text(clock(model.total), tx + tw, bot - 20, 24, '#dddddd', { literal: true, font: 'bold', align: 'right' });
            }
        }
        /*
         * The player where the kit runs the screen: the video over the whole surface (no header, no bar), the
         * overlay over it, drawn in screen px / scale (sharp text) at the screen's origin. Its targets go back into
         * the page's px (dx, dy). Hidden, the same keys cover the whole screen and only show it again (the
         * controller stays on its key, so a turn or a press wakes it; a tap anywhere too).
         */
        const OVK = ['ov:back', 'ov:ask', 'ov:notes', 'ov:learn', 'ov:close', 'ov:repeat', 'ov:rw', 'ov:play', 'ov:ff', 'ov:q', 'ov:zoom', 'ov:audio', 'ov:bar'];
        const ovKeys = () => {
            const k = OVK.filter((x) => (x !== 'ov:repeat' || canRepeat()) && (x !== 'ov:notes' || (canPane('comments') && model.id)) && (x !== 'ov:ask' || (canPane('ask') && model.id))
                && (x !== 'ov:learn' || (canPane('learn') && model.id)));
            const q = k.indexOf(k.indexOf('ov:learn') >= 0 ? 'ov:learn' : 'ov:close');   // (Download: left of Learn English, else last of the top)
            return canDl() ? (q >= 0 ? k.slice(0, q).concat('ov:dl', k.slice(q)) : k.concat('ov:dl')) : k;
        };
        // a play failed with no internet while downloads are on the car: where they are
        const offlineHint = () => (model.state === 'error' && model.errorOffline && model.downloaded().length ? translate('Downloaded videos still play - Library') : null);
        let removeArmed = null;   // {id, t}: the player's Downloaded pressed once (ov:dl)
        function drawFull(cv) {
            const pl = cv.place, s = pl.scale, FW = pl.w / s, SH = pl.h / s, dx = pl.ox / s, dy = pl.oy / s;
            let SW = FW;                                   // the video's part: all of it, or left of the side pane
            cv.chrome = null;              // no header or bar composed over it (display.js present)
            // read: the page stays placed as the browsing pages (reaching down), so oy, and the targets with it, hold
            void cv.extra;
            const ctls = [];                               // the controls this frame shows (a double tap on them is theirs)
            const tg = (x, y, w, h, run, key, r, turn, hold) => { ctls.push({ x, y, w, h }); return cv.target(x - dx, y - dy, w, h, run, key, r, turn, hold); };
            cv.xf(1, 0, 0).fillRect(0, 0, pl.w, pl.h, '#000000');
            seekBar = null;                                // (set again where this frame draws the bar)
            const pane = paneShown();
            const learning = pane && paneMode === 'learn';
            const runLearn = (fn) => () => { fn(); if (paneMode === 'learn') dirty = true; else wake(); };
            if (pane) SW = FW - PANE_W;
            if (!pane) paneBody = null;                   // (shown: kept, pinned() reads it before drawPane places it again)
            picArea = { SW, s, ctls };
            if (videoShown) cv.video(VID, ...vbox(0, 0, pane ? Math.round(SW * s) : pl.w, pl.h), 0);
            if (!overlay()) {
                cv.xf(); ovKeys().forEach((k) => tg(0, 0, SW, SH, wake, k, 0, k === 'ov:bar' ? turnSeek : undefined));
                picArea.ctls = [];                         // (hidden: those keys only wake it, no control under a tap)
                if (learning) {
                    cv.xf(s, 0, 0);
                    drawPane(cv, SW, FW - SW, SH, tg, runLearn, s);
                    cv.xf();
                }
                return;
            }
            cv.xf(s, 0, 0);
            const LX = (cv.place && cv.place.touchX === 0 ? 0 : HMI.left) / s, act = model.active(), live = model.state === 'playing' || model.state === 'paused';
            const cx = SW / 2, cy = SH / 2 - 6, run = (fn) => () => { fn(); wake(); };
            // (0.7.13) preparing: the race under the controls, the progress in its corner (no ring); drawn every
            // frame while it shows (dirty: the loop's next frame comes at once)
            const racing = raceWanted();
            if (racing) {
                race.draw(cv, SW, SH, { left: LX, pct: model.pct, color: C.red,
                    text: model.retry ? prepText() : 'Видео загружается · ' + Math.round(model.pct || 0) + ' %' });
                raceAt = Date.now(); dirty = true;
            }
            // a round control: dark, white when the controller is on it (its glyph dark then)
            const ctl = (key, x, y, r, fn, glyph, hold) => {
                const f = focusKey === key;
                cv.circle(x, y, r, f ? '#ffffff' : '#00000099');
                glyph(f ? '#0f0f0f' : '#ffffff');
                tg(x - r - 6, y - r - 6, 2 * r + 12, 2 * r + 12, run(fn), key, r + 6, undefined, hold);
            };
            // top: back to the list, the title and channel over a scrim
            cv.gradientRect(0, 0, SW, 160, [[0, '#000000d8'], [1, '#00000000']]);
            const bx = LX + 44, by = 52, topAt = cv.targets.length;
            ctl('ov:back', bx, by, 30, () => goBack(browse), (c) => cv.polyline([[bx + 5, by - 12], [bx - 7, by], [bx + 5, by + 12]], 5, c));
            const ch = model.channel || (model.item(model.id) || {}).channel;
            // top right, Download (cap download), left of On phone: a press downloads the video; on one downloaded (or on its
            // way), the first press asks "Press again to remove" for 5 s (as Sign out), the second removes it
            let tright = SW - 64;
            const learnOn = !!model.id && canPane('learn'), learnL = learnOn ? SW - 150 - 42 - cv.textWidth('Learn English', 24, LIT) : SW - 64;
            if (canDl()) {
                const sv = model.saved(model.id), dlx = learnOn ? learnL - 70 : SW - 150;   // (no Learn English: in its place)
                const armed = !!removeArmed && removeArmed.id === model.id && !!sv && !sv.error;
                const label = armed ? translate('Press again to remove') : !sv ? translate('Download') : sv.ready ? translate('Downloaded') : dlText(sv);
                ctl('ov:dl', dlx, by, 30, () => {
                    if (!sv || sv.error) { model.download(model.id, String(settings.get('quality') || 'auto')); return; }
                    if (removeArmed) clearTimeout(removeArmed.t);
                    if (armed) { removeArmed = null; model.remove(model.id); return; }
                    const a = removeArmed = { id: model.id, t: setTimeout(() => { if (removeArmed === a) { removeArmed = null; dirty = true; } }, 5000) };
                }, (c) => {
                    if (sv && sv.ready) cv.polyline([[dlx - 12, by], [dlx - 3, by + 10], [dlx + 13, by - 9]], 5, c);
                    else { cv.line(dlx, by - 15, dlx, by + 4, 4, c); cv.polyline([[dlx - 9, by - 5], [dlx, by + 5], [dlx + 9, by - 5]], 4, c); cv.roundRect(dlx - 13, by + 10, 26, 4, 2, c); }
                    if (sv && !sv.ready && !sv.error && sv.pct > 0) cv.arc(dlx, by, 27, 31, 0, sv.pct * 3.6, C.red, { round: true });
                });
                const lw = cv.textWidth(label, 24, LIT);
                cv.text(label, dlx - 42, by + 9, 24, sv && sv.error ? '#ff8a80' : '#ffffff', Object.assign({}, LIT, { align: 'right' }));
                tright = dlx - 42 - lw - 24;
            }
            // left of them, Comments and Ask (the side pane's two modes), each pink while its pane is open
            if (!canDl()) tright = learnOn ? learnL - 24 : SW - 64;
            [['comments', 'ov:notes', 'Comments', (k, nx) => {
                cv.strokeRoundRect(nx - 15, by - 14, 30, 22, 6, 3, k);
                cv.polyline([[nx - 6, by + 8], [nx - 9, by + 16], [nx + 2, by + 8]], 3, k);
            }], ['ask', 'ov:ask', 'Ask', (k, nx) => sparkle(cv, nx, by, 15, k)]].forEach(([m, key, label, glyph]) => {
                if (!model.id || !canPane(m)) return;
                const on = pane && paneMode === m, nx = tright - 30;
                ctl(key, nx, by, 30, () => togglePane(m), (c) => glyph(on && c === '#ffffff' ? C.red : c, nx));
                if (pane) { tright = nx - 30 - 24; return; }   // (beside the pane: icons only, the title keeps room)
                const nt = translate(label);
                cv.text(nt, nx - 42, by + 9, 24, on ? C.red : '#ffffff', Object.assign({}, LIT, { align: 'right' }));
                tright = nx - 42 - cv.textWidth(nt, 24, LIT) - 24;
            });
            if (model.title) cv.text(fit(cv, model.title, 30, Math.min(SW - LX - 160, tright - LX - 96), LITB), LX + 96, by - 4, 30, '#ffffff', LITB);
            if (ch) cv.text(fit(cv, ch, 22, Math.min(SW - LX - 300, tright - LX - 96), LIT), LX + 96, by + 30, 22, '#cccccc', LIT);
            if (learnOn) {
                const px = SW - 150;
                ctl('ov:learn', px, by, 30, () => togglePane('learn'), (c) => cv.text('EN', px, by + 8, 23, c, { literal: true, align: 'center', font: 'bold' }));
                cv.text('Learn English', px - 42, by + 9, 24, paneMode === 'learn' ? C.red : '#ffffff', Object.assign({}, LIT, { align: 'right' }));
            }
            // laid out from the right, so declared out of order: the knob goes through them as they read, left to right
            cv.targets.splice(topAt, Infinity, ...cv.targets.slice(topAt).sort((p, q) => p.x - q.x));
            // middle left, Close: the video ends and the list shows again (mirrors Quality / Zoom on the right)
            if (act) {
                const kx = LX + (pane ? 100 : 150);
                ctl('ov:close', kx, cy, 42, closeVideo, (c) => xGlyph(cv, kx, cy, 15, c));
                cv.text(translate('Close'), kx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
            }
            // beside it, Repeat (pink while on): the video plays again from the start when it ends
            if (model.id && live && canRepeat() && !pane) {   // (beside the pane: in the menu only)
                const rx = LX + 330, on = repeatOn();
                ctl('ov:repeat', rx, cy, 42, toggleRepeat, (c) => repeatGlyph(cv, rx, cy, on && c === '#ffffff' ? C.red : c));
                cv.text(translate(on ? 'Repeat on' : 'Repeat'), rx, cy + 76, 22, on ? C.red : '#dddddd', { literal: true, align: 'center' });
            }
            // middle: -10 s, play / pause, +10 s (held: previous / next); preparing: the ring with the percentage
            let mid = null;
            if (!model.connected) mid = OFF;
            else if (model.state === 'error') mid = translate('Error: ') + (model.error ? whole(model.error) : translate('playback stopped'));
            const up = upNext;
            if (up) {
                mid = message('Up next in {seconds} s: {title}', { seconds: Math.max(1, Math.ceil((nextAt - Date.now()) / 1000)), title: up.title || up.id });
                ctl('ov:play', cx, cy, 58, () => { nextAt = 1; }, (c) => tri(cv, cx + 5, cy, 46, c));
            } else if (!act && model.state !== 'error') mid = model.state === 'ended' ? translate('Finished') : translate('Pick a video on Home or Search');
            else if (live && audioOnly) mid = translate('Audio only - the picture is off');
            else if (!gpu()) mid = translate('The picture needs the GPU renderer (mgu-render) - the sound plays');
            else if (live && !videoShown) mid = translate('Starting the picture...');
            if (model.state === 'preparing') {
                if (!racing) {   // (not connected or no id yet: the ring)
                    const p = Math.max(0, Math.min(100, model.pct || 0));
                    cv.circle(cx, cy, 56, '#00000099');
                    cv.arc(cx, cy, 44, 52, 0, 360, '#ffffff26');
                    if (p > 0) cv.arc(cx, cy, 44, 52, 0, p * 3.6, C.red, { round: true });
                    cv.text(Math.round(p) + '%', cx, cy + 10, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                    cv.text(prepText(), cx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
                }
            } else if (live) {
                // -10 s / +10 s; held, previous / next video (#18: the button shows it, letting go takes it)
                const skip = (key, x, dir) => ctl(key, x, cy, 42, () => model.skip(dir * 10000), (c) => {
                    if (skipHeld(dir)) {
                        cv.quad([[x - 14 * dir, cy - 20], [x - 14 * dir, cy + 20], [x + 12 * dir, cy], [x - 14 * dir, cy - 20]], c);
                        cv.fillRect(dir > 0 ? x + 13 : x - 20, cy - 20, 7, 40, c);
                        return;
                    }
                    cv.arc(x, cy, 19, 23.5, dir < 0 ? 0 : 60, dir < 0 ? 300 : 360, c);
                    cv.quad([[x - 1 * dir, cy - 29], [x + 9 * dir, cy - 21], [x - 1 * dir, cy - 13], [x - 1 * dir, cy - 29]], c);
                    cv.text('10', x, cy + 7, 18, c, { literal: true, font: 'bold', align: 'center' });
                }, skipBtn(dir));
                skip('ov:rw', cx - (pane ? 180 : 210), -1);
                ctl('ov:play', cx, cy, 58, () => model.toggle(), (c) => {
                    if (model.state === 'paused') tri(cv, cx + 5, cy, 46, c);
                    else { cv.roundRect(cx - 17, cy - 22, 12, 44, 3, c); cv.roundRect(cx + 5, cy - 22, 12, 44, 3, c); }
                });
                skip('ov:ff', cx + (pane ? 180 : 210), 1);
                // right: Video quality (a press takes the next one; the video starts again there), zoom (fill crops) and
                // Audio only (0.7.7: no picture asked, the sound plays on; beside the pane: from the phone only)
                const qv = String(settings.get('quality') || 'auto'), fl = settings.get('fill') !== false, qx = SW - (pane ? 260 : 390), zx = SW - (pane ? 110 : 250);
                ctl('ov:q', qx, cy, 42, () => { const q = QUALITIES[(QUALITIES.indexOf(qv) + 1) % QUALITIES.length]; settings.set('quality', q); model.quality(q); },
                    (c) => cv.text(qv === 'auto' ? translate('Auto') : qv + 'p', qx, cy + 8, 22, c, { literal: true, font: 'bold', align: 'center' }));
                cv.text(translate('Quality'), qx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
                ctl('ov:zoom', zx, cy, 42, () => { settings.set('fill', !fl); model.fill(!fl); }, (c) => {
                    cv.strokeRoundRect(zx - 22, cy - 15, 44, 30, 4, 3, c);
                    if (fl) cv.fillRect(zx - 22, cy - 15, 44, 30, c); else cv.fillRect(zx - 12, cy - 15, 24, 30, c);
                });
                cv.text(translate(fl ? 'Unzoom' : 'Zoom'), zx, cy + 76, 22, '#dddddd', { literal: true, align: 'center' });
                if (!pane) {
                    const ax = SW - 110;
                    ctl('ov:audio', ax, cy, 42, () => setAudioOnly(!audioOnly), (c) => {
                        const k = audioOnly && c === '#ffffff' ? C.red : c;
                        cv.arc(ax, cy + 4, 16, 20.5, 180, 360, k);
                        cv.roundRect(ax - 23, cy + 1, 11, 19, 4, k); cv.roundRect(ax + 12, cy + 1, 11, 19, 4, k);
                    });
                    cv.text(translate('Audio only'), ax, cy + 76, 22, audioOnly ? C.red : '#dddddd', { literal: true, align: 'center' });
                }
            } else if (model.state === 'error' && model.id && model.connected) {
                const tx = cx - 105, lx = cx + 105; // the pair centred under the title
                ctl('ov:play', tx, cy, 58, again, (c) => retryGlyph(cv, tx, cy, 26, c));
                cv.text(translate('Try again'), tx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
                // beside it: the logs page (an arrow going up, out of the car)
                ctl('ov:logs', lx, cy, 42, openLogs, (c) => { cv.line(lx, cy + 15, lx, cy - 14, 5, c); cv.polyline([[lx - 12, cy - 2], [lx, cy - 14], [lx + 12, cy - 2]], 5, c); });
                cv.text(whole('Send logs'), lx, cy + 100, 26, '#dddddd', { literal: true, align: 'center' });
            }
            if (mid) cv.text(fit(cv, mid, 30, SW - 2 * LX, LIT), cx, model.state === 'preparing' || live || up || (model.state === 'error' && model.id) ? cy + 150 : cy + 10, 30, '#ffffff', { literal: true, align: 'center' });
            if (mid && offlineHint()) cv.text(fit(cv, offlineHint(), 26, SW - 2 * LX, LIT), cx, model.id ? cy + 196 : cy + 56, 26, '#ffd27a', { literal: true, align: 'center' });
            // bottom: the progress bar (the track, the part played, the scrubber) and the times; its target recorded
            // last (after Skip and Start over): the knob seeks there, so turning ends on it
            let barT = null;
            if (model.total > 0 && live) {
                cv.gradientRect(0, SH - 150, SW, 150, [[0, '#00000000'], [1, '#000000d8']]);
                const x0 = LX + 40, w = SW - x0 - 40, y = SH - 66, el = shownAt(), fx = x0 + Math.round(w * Math.min(1, el / model.total)), bf = focusKey === 'ov:bar';
                const at = (ms) => x0 + Math.round(w * Math.min(1, ms / model.total)), ex = model.extras && model.extras.id === model.id ? model.extras : null;
                cv.roundRect(x0, y, w, 6, 3, '#ffffff55');
                cv.roundRect(x0, y, fx - x0, 6, 3, C.red);
                if (ex) sbSegs(ex).forEach((g) => cv.fillRect(at(g[0]), y, Math.max(3, at(g[1]) - at(g[0])), 6, sbColor(g)));   // SponsorBlock: skipped green, asked yellow
                if (ex) ex.chapters.forEach((c) => { if (c[0] > 0) cv.fillRect(at(c[0]) - 2, y, 4, 6, '#000000'); });
                if (bf) cv.circle(fx, y + 3, 18, '#ffffff');
                cv.circle(fx, y + 3, bf || scrub ? 14 : 10, C.red);
                barT = () => tg(x0 - 10, y - 34, w + 20, 70, run(() => model.toggle()), 'ov:bar', 0, turnSeek);
                seekBar = { x0, w, y0: y - 40, y1: y + 40, s };
                scrubBubble(cv, fx, y - 8);
                const tt0 = clock(el) + ' / ' + clock(model.total), tw = cv.textWidth(tt0, 24, LITB), chap = model.chapter();
                cv.text(tt0, x0, SH - 22, 24, '#ffffff', LITB);
                if (chap) cv.text(fit(cv, '·  ' + chap, 24, w - tw - 20, LIT), x0 + tw + 14, SH - 22, 24, '#dddddd', LIT);
            }
            const resumed = live && resumePill(cv, LX + 40, SH - 170, 60, 26, tg, run);
            if (!resumed && model.toast && Date.now() < model.toast.until && live) {
                const tt = model.toast.warn ? model.toast.text : translate(model.toast.text), tw2 = cv.textWidth(tt, 24, LIT) + 48, wn = model.toast.warn;
                cv.roundRect(LX + 40, SH - 150, tw2, 50, 25, wn ? '#4a3a10e6' : '#1f3d1fe6');
                cv.text(tt, LX + 64, SH - 116, 24, wn ? '#ffd27a' : '#7ee07e', LIT);
            }
            const ask = live && askSeg();
            if (ask) {
                const tt = translate('Skip ') + translate(sbName(ask[2])), w2 = cv.textWidth(tt, 28, LITB) + 70, sx = SW - 60 - w2, sy = SH - 168, f = focusKey === 'ov:sbskip';
                cv.roundRect(sx, sy, w2, 60, 30, f ? '#ffffff' : '#3a3a3ae6');
                cv.text(tt, sx + 35, sy + 40, 28, f ? '#0f0f0f' : '#ffffff', LITB);
                tg(sx, sy, w2, 60, run(sbJump(ask)), 'ov:sbskip', 30);
            }
            // a double tap's hint on its side: « 10 s / 20 s » (10 s a tap after the first)
            if (tapFx && Date.now() < tapFx.until) {
                const t = (tapFx.dir < 0 ? '«  ' : '') + tapFx.n * 10 + ' s' + (tapFx.dir > 0 ? '  »' : ''), tw = cv.textWidth(t, 34, LITB) + 56;
                const hx = tapFx.dir < 0 ? LX + 60 : SW - 60 - tw, hy = cy - 150;
                cv.roundRect(hx, hy, tw, 64, 32, '#000000b0');
                cv.text(t, hx + tw / 2, hy + 44, 34, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            }
            if (pane) drawPane(cv, SW, FW - SW, SH, tg, learning ? runLearn : run, s);
            if (barT) barT();
        }
        // the side pane at x0, w wide: its title and a close button, then its lines from paneTop (Ask: YouTube's "Ask
        // Gemini" line under them); the knob turned on it or a finger moving it scrolls it, a tap on an error asks again
        const PANE_W = 500, PANE_LINE = 34;   // (of the 1600 the overlay has: the controls close up beside it)
        let paneMemo = { k: null, lines: [], anchor: -1 }, paneAnchor = -1, keyArmed = null, paneFrame = 0, paneVis = { first: 0, end: 0 };
        // the controller on a group of the pane not shown whole: scrolled to its first line
        function paneReveal(key) {
            const ls = paneMemo.lines, a = ls.findIndex((l) => l.g && l.g.key === key);
            if (a < 0) return;
            let b = a;
            while (b + 1 < ls.length && ls[b + 1].g === ls[a].g) b++;
            if (a < paneVis.first || b >= paneVis.end) { paneTop = a; dirty = true; }
        }   // keyArmed: Remove key pressed once (its timer)
        function drawPane(cv, x0, w, SH, tg, run, s) {
            const id = model.id, ask = paneMode === 'ask';
            if (paneMode === 'comments') model.loadNotes(id, 'comments');
            else if (ask && model.auth.state === 'signed_in') model.loadAsk(id);   // (free: YouTube's own suggested questions)
            const a = ask && model.ask && model.ask.id === id ? model.ask : null, cm = !ask && model.notes && model.notes.id === id ? model.notes.comments : null;
            cv.fillRect(x0, 0, w, SH, '#0f0f0ff4');
            const head = paneMode === 'learn' ? 'Learn English' : ask ? (a && a.title) || 'Gemini' : translate('Comments') + (cm && cm.count ? '  ' + cm.count : '');
            const hl = paragraph(cv, head, 24, w - 130).slice(0, 2);
            hl.forEach((t, i) => cv.text(fit(cv, t, 24, w - 130, LIT), x0 + 24, (hl.length > 1 ? 42 : 58) + i * 32, 24, '#ffffff', LITB));
            const kx = x0 + w - 50, kf = focusKey === 'ov:pclose';
            cv.circle(kx, 50, 26, kf ? '#ffffff' : C.ph);
            xGlyph(cv, kx, 50, 11, kf ? '#0f0f0f' : '#ffffff');
            tg(kx - 32, 18, 64, 64, run(() => togglePane(paneMode)), 'ov:pclose', 32);
            if (paneMode === 'learn') {
                paneBody = null;
                const at = phrase && Number.isFinite(phrase.start) ? phrase.start : shownAt(), start = Math.floor(at / 30000) * 30000;
                if (model.can('learn') && (!lesson || lesson.id !== id || lesson.start !== start)) {
                    lesson = { id, start };
                    ctl.send({ cmd: 'learn', id, start });
                }
                const line = (rows) => (rows || []).filter((e) => e.start <= at && at < e.end).map((e) => e.text).join(' ');
                const data = lesson || {};
                const notices = { no_en: 'Нет английских субтитров', key: 'Для перевода нужен ключ Gemini', translation: 'Перевод Gemini недоступен', load: 'Не удалось загрузить субтитры' };
                const drawText = (text, y, end, color) => paragraph(cv, text, 28, w - 56).slice(0, Math.max(1, Math.floor((end - y) / 36))).forEach((t, i) => cv.text(t, x0 + 28, y + i * 36, 28, color, LIT));
                const mid = Math.floor(SH / 2);
                cv.text('EN', x0 + 28, 120, 20, C.dim, LITB);
                const english = (phrase && phrase.text) || line(data.english);
                if (model.can('phrases')) {
                    const chip = (key, label, x, width, fn) => {
                        const cy = 86;
                        cv.roundRect(x, cy, width, 44, 12, key === 'ov:phrases' && phrase ? '#493344' : C.ph);
                        if (focusKey === key) cv.strokeRoundRect(x, cy, width, 44, 12, 2, '#ffffff');
                        cv.text(label, x + width / 2, cy + 30, 21, C.text, { literal: true, align: 'center' });
                        tg(x, cy, width, 44, run(fn), key, 12);
                    };
                    chip('ov:phrases', phrase ? 'По фразам ✓' : 'По фразам', x0 + 84, 163, () => phraseAction(phrase ? 'off' : 'on'));
                    if (phrase && phrase.text) {
                        chip('ov:prevphrase', '‹', x0 + 262, 68, () => phraseAction('prev'));
                        if (phrase.index + 1 < phrase.count) chip('ov:nextphrase', '›', x0 + 342, 68, () => phraseAction('next'));
                    }
                }
                if (model.can('dictionary')) {
                    const x = x0 + 28, right = x0 + w - 28, size = 28;
                    const gap = cv.textWidth(' ', size, LIT);
                    let px = x, py = 164, index = 0;
                    cv.clip(x0 + 20, 135, w - 40, Math.max(1, mid - 167));
                    for (const token of english.split(/\s+/)) {
                        if (!token) continue;
                        const tw = cv.textWidth(token, size, LIT);
                        if (px !== x && px + tw > right) { px = x; py += 36; }
                        if (py > mid - 37) break;
                        const match = /[A-Za-z]+(?:['’-][A-Za-z]+)*/.exec(token);
                        const word = match && match[0], width = Math.min(tw, right - px);
                        if (word && word.length <= 64) {
                            const key = 'ov:word:' + wordKey(word) + ':' + index;
                            if (focusKey === key) cv.roundRect(px - 2, py - 25, width + 4, 31, 5, '#4a3a10');
                            tg(px, py - 29, width, 36, run(() => saveWord(word, english)), key, 0);
                        }
                        cv.text(token, px, py, size, '#ffffff', LIT);
                        px += tw + gap;
                        index++;
                    }
                    cv.noclip();
                    const note = wordNotice || (phrase && phrase.held ? (phrase.index + 1 === phrase.count ? 'Последняя фраза · ← повторить' : 'Пауза · ← повторить   → дальше') : english ? 'Нажмите на слово, чтобы сохранить' : '');
                    if (note) cv.text(fit(cv, note, 20, w - 56, LIT), x, mid - 6, 20, C.dim, LIT);
                } else drawText(english, 164, mid, '#ffffff');
                cv.text('RU', x0 + 28, mid + 28, 20, C.dim, LITB);
                drawText(!model.can('learn') ? 'Обновите службу RideTube' : (phrase && phrase.russian) || line(data.russian) || notices[data.error] || (data.translating ? 'Перевод Gemini…' : data.english ? '' : 'Загрузка субтитров…'), mid + 72, SH, '#dddddd');
                return;
            }
            let y0 = 100;
            const y1 = SH - (ask ? 70 : 16);
            if (!ask) {   // the comments' order, YouTube's two pills (the one shown filled)
                let px = x0 + 24;
                [['top', 'Top'], ['new', 'Newest']].forEach(([k, label]) => {
                    const t = translate(label), tw = cv.textWidth(t, 22, LIT) + 40, on = model.csort === k;
                    if (focusKey === 'ov:sort:' + k) cv.strokeRoundRect(px - 5, 99, tw + 10, 54, 27, 3, '#ffffff');
                    cv.roundRect(px, 104, tw, 44, 22, on ? '#f1f1f1' : '#3f3f3f');
                    cv.text(t, px + tw / 2, 134, 22, on ? '#0f0f0f' : '#ffffff', { literal: true, align: 'center' });
                    tg(px - 5, 99, tw + 10, 54, run(() => { if (model.sortComments(k)) paneTop = 0; }), 'ov:sort:' + k, 27);   // (the new list from its top)
                    px += tw + 14;
                });
                y0 = 166;
            }
            if (ask) {   // "Ask Gemini", in YouTube's words (the account's language)
                const f = a && a.foot.length ? a.foot : ['', 'Gemini'], t0 = f.length > 1 ? f[0] : '', t1 = f[f.length - 1];
                const w0 = t0 ? cv.textWidth(t0, 22, LIT) : 0, tot = w0 + 32 + cv.textWidth(t1, 22, LITB), fx = x0 + Math.round((w - tot) / 2), fy = SH - 26;
                cv.fillRect(x0 + 24, SH - 66, w - 48, 1, '#ffffff22');
                if (t0) cv.text(t0, fx, fy, 22, C.dim, LIT);
                sparkle(cv, fx + w0 + 13, fy - 8, 11, '#ffffff');
                cv.text(t1, fx + w0 + 32, fy, 22, '#ffffff', LITB);
            }
            const lines = paneLines(cv, w - 60);
            if (paneMemo.anchor !== paneAnchor) { paneAnchor = paneMemo.anchor; if (paneAnchor >= 0) paneTop = paneAnchor; }   // (a question asked: it and its answer in view)
            let room = y1 - y0, last = lines.length;   // the last first line that still fills the pane
            while (last > 0 && room - lines[last - 1].h >= 0) room -= lines[--last].h;
            paneTop = Math.max(0, Math.min(paneTop, last));
            // the lines that fit, then the groups they make (a card, a moment, a video, a chip): their place this frame
            const vis = [], gs = [];
            paneFrame++;
            let end = paneTop;
            for (let y = y0; end < lines.length && y + lines[end].h <= y1; y += lines[end++].h) vis.push([lines[end], y]);
            paneVis = { first: paneTop, end };
            vis.forEach(([l, y]) => {
                const g = l.g;
                if (!g) return;
                if (g.f !== paneFrame) { g.f = paneFrame; g.ya = y; g.vn = 0; gs.push(g); }
                g.yb = y + l.h; g.vn++;
            });
            const X = x0 + 24;
            gs.forEach((g) => {
                const gi = g.ind || 0;   // (a reply: indented under its comment)
                if (g.card) cv.roundRect(x0 + 16 + gi, g.ya, w - 40 - gi, g.yb - g.ya, 16, gi ? '#1e1e1e' : C.ph);
                if (g.key && !g.chip && focusKey === g.key) cv.strokeRoundRect(x0 + 12 + gi, g.ya - 2, w - 32 - gi, g.yb - g.ya + 4, 18, 3, '#ffffff');
                if (g.thumb && g.vn === g.n) {   // a video card's picture, once the whole card shows (a picture is never cut)
                    const th = model.thumbs[g.thumb];
                    if (!th) model.wantThumb(g.thumb);
                    const pid = th && cv.place ? slot(g.thumb, th) : null;
                    if (pid) cv.picture(pid, X + 4, g.ya + 12, 144, 81, 10); else cv.roundRect(X + 4, g.ya + 12, 144, 81, 10, '#3f3f3f');
                }
            });
            vis.forEach(([l, y]) => {
                if (l.pill) {   // a suggested question (outlined, white while the controller is on it), the one asked (filled), Remove key
                    const f = l.g && focusKey === l.g.key, tw = Math.max(cv.textWidth(l.t, 22, LIT), l.t2 ? cv.textWidth(l.t2, 22, LIT) : 0) + 44, px = x0 + w - 36 - tw, py = y + 6, ph = l.h - 12;
                    if (f) cv.roundRect(px, py, tw, ph, Math.min(ph / 2, 25), '#ffffff');
                    else if (l.pill === 'fill') cv.roundRect(px, py, tw, ph, Math.min(ph / 2, 25), '#3f3f3f');
                    else cv.strokeRoundRect(px, py, tw, ph, Math.min(ph / 2, 25), 2, '#ffffffaa');
                    const tc = f ? '#0f0f0f' : '#ffffff', tl = { literal: true, align: 'center' };
                    if (l.t2) { cv.text(l.t, px + tw / 2, py + 33, 22, tc, tl); cv.text(l.t2, px + tw / 2, py + 63, 22, tc, tl); } else cv.text(l.t, px + tw / 2, py + ph / 2 + 8, 22, tc, tl);
                    return;
                }
                if (l.av) {   // a comment's author: their picture, else a round initial (while it comes, or with none)
                    const cx = X + l.avx, th = l.avp ? model.avatars[l.avp] : null;
                    if (l.avp && !th) model.wantAvatar(l.avp);
                    const pid = th && cv.place ? slot('av:' + l.avp, th) : null;
                    if (pid) cv.picture(pid, cx - 17, y + 3, 34, 34, 17);
                    else {
                        cv.circle(cx, y + 20, 17, l.avc);
                        cv.text(l.av, cx, y + 28, 20, '#ffffff', { literal: true, font: 'bold', align: 'center' });
                    }
                }
                if (l.info) { cv.strokeRoundRect(X, y + 7, 22, 22, 11, 2, C.dim); cv.text('i', X + 11, y + 25, 16, C.dim, { literal: true, font: 'bold', align: 'center' }); }
                if (l.ts) cv.text(l.ts, X, y + l.size + 4, l.size, C.red, LITB);
                if (l.t) cv.text(l.t, X + (l.ind || 0), y + l.size + 4, l.size, l.c, l.b ? LITB : LIT);
                if (l.rep) cv.text(l.rep, X + (l.ind || 0) + (l.t ? cv.textWidth(l.t, l.size, LIT) + 24 : 0), y + l.size + 4, l.size, '#3ea6ff', LITB);   // (a tap opens them)
            });
            if (last > 0) {   // where it is: a thin bar on the right
                const th = y1 - y0, kh = Math.max(40, th * (lines.length - last) / lines.length);
                cv.roundRect(x0 + w - 10, y0 + (th - kh) * paneTop / last, 4, kh, 2, '#ffffff55');
            }
            // the knob goes group to group: the nearest one above and below the shown lines are thin targets at the
            // edges (focused or pressed, they scroll into view: onPageFocus), so turning walks the whole pane
            const keyed = lines.some((l) => l.g && l.g.key), near = (from, to, step) => { for (let i = from; i !== to; i += step) if (lines[i].g && lines[i].g.key && gs.indexOf(lines[i].g) < 0) return lines[i].g.key; return null; };
            const above = keyed && near(paneTop - 1, -1, -1), below = keyed && near(end, lines.length, 1);
            if (above) tg(x0, y0, w, 8, run(() => paneReveal(above)), above, 0);
            gs.forEach((g) => { if (g.key) tg(x0, g.ya, w, g.yb - g.ya, run(g.tap || (() => {})), g.key, 16); });   // (before the pane's own: a tap finds them first)
            if (below) tg(x0, y1 - 8, w, 8, run(() => paneReveal(below)), below, 0);
            const retry = ask ? a && a.error && a.error !== 'signin' && a.error !== 'noask' && (() => model.loadAsk(id, true)) : cm && cm.error && (() => model.loadNotes(id, 'comments', true));
            tg(x0, y0, w, y1 - y0, run(() => { if (retry) retry(); }), 'ov:pane', 0, keyed ? undefined : (d) => { paneTop += d * 3; wake(); });
            paneBody = { x0, y0, y1, s };
        }
        // Gemini's four-pointed star (the Ask button, the "Ask Gemini" line): two thin diamonds
        function sparkle(cv, x, y, r, c) {
            const q = r * 0.3;
            cv.quad([[x, y - r], [x + q, y], [x, y + r], [x - q, y]], c);
            cv.quad([[x - r, y], [x, y - q], [x + r, y], [x, y + q]], c);
        }
        // the pane's lines {t, size, c (colour), b (bold), ind (indent), h (height), g (its group: card, tap, key), pill,
        // ts (a moment's time), av/avc (an initial), info}, wrapped to maxW; kept while nothing it shows changed
        // (paragraph() measures every word). anchor: the last question asked's line (scrolled to once)
        const SUM_ERR = { badkey: 'Gemini refused the key: paste a new one on the Phone remote page', quota: 'The Gemini key has no free quota left for now: try again later',
            failed: 'Gemini could not sum up this video - tap to try again', noask: 'YouTube does not offer a summary for this video', offline: 'No connection - tap to try again' };
        function paneLines(cv, maxW) {
            const id = model.id, ask = paneMode === 'ask', signedIn = model.auth.state === 'signed_in';
            const n = model.notes && model.notes.id === id ? model.notes : null, cm = n && n.comments, sm = n && n.summary;
            const a = ask && model.ask && model.ask.id === id ? model.ask : null;
            const key = JSON.stringify([paneMode, id, maxW, model.gemini, signedIn, !!keyArmed, ask
                ? [a && [a.loading, a.error, a.note, a.chips, a.turns.map((t) => [t.q, t.loading, t.error, t.blocks.length])], sm && [sm.loading, sm.error, sm.text.length]]
                : cm && [cm.loading, cm.error, cm.items.length, model.csort, model.replies && [model.replies.c, model.replies.loading, model.replies.error, model.replies.items.length]]]);
            if (paneMemo.k === key) return paneMemo.lines;
            const out = [];
            let anchor = -1, gid = 0;   // gid: each group's own number in its key (a moment or a video can come twice)
            const gap = (h) => out.push({ t: '', h: h || 14 });
            const para = (text, size, c, o) => {
                const ind = (o && o.ind) || 0;
                paragraph(cv, text, size, maxW - ind).forEach((t, i) => out.push(Object.assign({ t: fit(cv, t, size, maxW - ind, LIT), size, c, h: Math.round(size * 1.4) }, o || {}, i && o && o.info ? { info: false } : {})));
            };
            const say = (k) => para(translate(k), 24, C.dim);
            const pill = (t, g, kind) => {   // up to two lines (a question is read before it is asked)
                const ls = paragraph(cv, t, 22, maxW - 80), two = ls.length > 1;
                out.push({ t: fit(cv, ls[0] || t, 22, maxW - 80, LIT), t2: two ? fit(cv, ls.length > 2 ? ls[1] + ' …' : ls[1], 22, maxW - 80, LIT) : '', pill: kind || 'line', h: two ? 92 : 62, g: g && Object.assign({ chip: true }, g) });
            };
            // Gemini's text: paragraphs and "- " points, each a place the knob stops on (5 lines at most: a long answer
            // is read turn by turn)
            const text = (s) => s.split('\n').forEach((l) => {
                if (!l.trim()) return gap();
                const pt = /^\s*[-*] /.test(l), ls = paragraph(cv, l.replace(/^\s*[-*] /, '').replace(/\*\*/g, ''), 24, maxW - (pt ? 28 : 0));
                let g = null;
                ls.forEach((t, i) => {
                    if (i % 5 === 0) g = { key: 'ov:t:' + gid++ };
                    out.push({ t: (pt && !i ? '•  ' : '') + fit(cv, t, 24, maxW - (pt ? 28 : 0), LIT), ind: pt && i ? 28 : 0, size: 24, c: pt ? C.text : '#ffffff', h: 34, g });
                });
            });
            const asked = (q) => { gap(6); anchor = out.length; pill(q, null, 'fill'); };
            const answer = (bs) => bs.forEach((b) => {
                if (b.videos) {   // suggested videos: a card each, a tap plays it
                    return b.videos.forEach((v) => {   // its picture on the left (drawPane), title, channel, views and age
                        const g = { card: true, tap: () => play(v.id, v), key: 'ov:vid:' + gid++ + ':' + v.id, thumb: v.id };   // (no list: the queue stays the one it came from)
                        const TX = 160, tw = maxW - TX - 8, ls = [{ t: '', h: 12, g }];
                        paragraph(cv, v.title || v.id, 22, tw).slice(0, 2).forEach((t) => ls.push({ t: fit(cv, t, 22, tw, LIT), size: 22, c: '#ffffff', b: true, ind: TX, h: 30, g }));
                        const meta = [(Array.isArray(v.meta) ? v.meta : []).filter((s) => typeof s === 'string' && s).join(' • '), v.duration_s ? clock(v.duration_s * 1000) : ''].filter(Boolean).join('  ·  ');
                        [v.channel, meta].forEach((s) => { if (s) ls.push({ t: fit(cv, s, 20, tw, LIT), size: 20, c: C.dim, ind: TX, h: 28, g }); });
                        const hh = ls.reduce((n, l) => n + l.h, 0);
                        ls.push({ t: '', h: Math.max(12, 105 - hh), g });   // (the picture's 81 px and its margins)
                        g.n = ls.length;
                        out.push(...ls); gap(10);
                    });
                }
                if (typeof b.ms !== 'number') return text(b.text), gap(8);
                // a moment of the video: its time (pink), a tap goes there
                const g = { tap: () => model.seekTo(b.ms), key: 'ov:seek:' + gid++ + ':' + b.ms }, ts = b.ts || clock(b.ms), tw = cv.textWidth(ts, 24, LITB) + 14;
                paragraph(cv, b.text.replace(/\*\*/g, ''), 24, maxW - tw).forEach((t, i) => out.push({ t: fit(cv, t, 24, maxW - tw, LIT), ts: i ? '' : ts, size: 24, c: C.text, ind: tw, h: 34, g }));
                gap(12);
            });
            if (ask) {
                const own = model.can('ask') && signedIn && !(a && (a.error === 'signin' || a.error === 'noask'));
                if (own) {   // YouTube's Ask: its warning, the questions asked and their answers, then its suggested questions
                    if (!a || a.loading) say('Gemini is watching the video...');
                    else if (a.error) say(SUM_ERR[a.error] || SUM_ERR.offline);
                    else {
                        if (a.note) para(a.note, 20, C.dim, { ind: 32, info: true });
                        a.turns.forEach((t) => {
                            asked(t.q);
                            if (t.loading) say('Gemini is watching the video...');
                            else if (t.error) say(t.error === 'offline' ? SUM_ERR.offline : 'Gemini could not answer - ask again');
                            else answer(t.blocks);
                        });
                        gap(6);
                        a.chips.slice(0, a.turns.length ? 3 : 5).forEach((q, i) => pill(q, { tap: () => model.askChip(i), key: 'ov:chip:' + i }));
                    }
                } else {   // no account (or no Ask for this video): the summary on the user's own Gemini key, if any
                    if (a && a.error === 'noask') say(SUM_ERR.noask);
                    if (!model.gemini || !model.can('summary')) { if (!(a && a.error === 'noask')) say('Sign in to YouTube (in the menu) and Gemini sums up each video here, as in the YouTube app. Without an account: a free Gemini API key (aistudio.google.com/apikey) pasted on the Phone remote page.'); }
                    else {
                        const q = translate('Summarize the video');
                        if (sm) {
                            asked(q);
                            if (sm.loading) say('Gemini is watching the video...');
                            else if (sm.error) say(SUM_ERR[sm.error] || SUM_ERR.failed);
                            else text(sm.text);
                        }
                        gap(6);
                        if (!sm || (sm.error && sm.error !== 'nokey' && sm.error !== 'noask')) pill(q, { tap: () => model.loadNotes(id, 'summary', true), key: 'ov:chip:sum' });
                        // Remove key (a key is the user's own: the car forgets it), pressed twice
                        pill(translate(keyArmed ? 'Press again to remove' : 'Remove key'), { tap: () => {
                            const armed = !!keyArmed;
                            clearTimeout(keyArmed);
                            if (armed) { keyArmed = null; model.removeGeminiKey(); return; }
                            const t = keyArmed = setTimeout(() => { if (keyArmed === t) { keyArmed = null; dirty = true; } }, 5000);
                        }, key: 'ov:pkey' });
                    }
                }
            } else if (!cm || cm.loading) say('Loading comments...');
            else if (cm.error) say('The comments could not be loaded - tap to try again');
            else if (!cm.items.length) say('No comments');
            else cm.items.forEach((x, n) => {   // a card each; a tap on one with replies opens them under it (again: closes them)
                const rs = model.replies, open = !!x.i && !!rs && rs.id === id && rs.c === x.i;
                if (open) anchor = out.length;   // (opened: it goes to the top, its replies under it in view)
                const g = card(x, 'ov:cm:' + n, 0, x.i && x.r && x.r !== '0' ? () => model.openReplies(x.i) : null);
                if (!open) return;
                if (rs.loading || rs.error) {   // in its card: a tap there asks again (none: closes)
                    out.pop();
                    para(translate(rs.loading ? 'Loading replies...' : rs.error === 'none' ? 'No replies' : 'The replies could not be loaded - tap to try again'), 22, C.dim, { ind: 56, g });
                    out.push({ t: '', h: 10, g }); gap(12);
                }
                else rs.items.forEach((y, k) => card(y, 'ov:rp:' + n + ':' + k, 40, () => model.openReplies(x.i)));
            });
            // a comment (or a reply, ind px in): the author's picture or initial, name and when, the text, likes (replies)
            function card(x, key, ind, tap) {
                const g = { card: true, key, ind, tap }, IN = 16 + ind, name = x.a.replace(/^@/, '');
                let hue = 0;
                for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) >>> 0;
                const ini = (Array.from(name).find((ch) => /[0-9]/.test(ch) || ch.toLowerCase() !== ch.toUpperCase()) || name.charAt(0) || '?').toUpperCase();   // (Node 8: no \p{L})
                out.push({ t: '', h: 12, g });
                out.push({ t: fit(cv, x.a + (x.w ? '  ·  ' + x.w : ''), 20, maxW - IN - 64, LIT), size: 20, c: C.dim, b: true, ind: IN + 46, h: 40, g, av: ini, avc: HUES[hue % HUES.length], avx: IN + 18, avp: x.p || '' });
                const ls = [];
                x.t.split('\n').forEach((p) => { if (p.trim()) paragraph(cv, p, 22, maxW - IN - 16).forEach((t) => ls.push(t)); });
                ls.slice(0, 8).forEach((t, i) => out.push({ t: fit(cv, i === 7 && ls.length > 8 ? t + ' …' : t, 22, maxW - IN - 16, LIT), size: 22, c: '#ffffff', ind: IN, h: 31, g }));
                const likes = x.l && x.l !== '0' ? message('{count} likes', { count: x.l }) : '', reps = !ind && x.r && x.r !== '0' ? message('{count} replies', { count: x.r }) : '';
                if (likes || reps) out.push({ t: likes, rep: reps, size: 20, c: C.dim, ind: IN, h: 36, g });
                out.push({ t: '', h: 10, g }); gap(12);
                return g;
            }
            paneMemo = { k: key, lines: out, anchor };
            return out;
        }
        // the controller (in use) on a key this frame lacks - the page changed under it (a tile played, a question page
        // came up): onto the page's own place. Never onto Send: a push there acts
        const SAFE = { logs: 'logs:cancel', clock: 'clock:ok', player: 'ov:play' };
        // A question page just come up takes it onto its safe answer, even from the rail
        let focusMode = null;
        function keepFocus(cv) {
            const fresh = mode !== focusMode;
            focusMode = mode;
            if (!focusKey || !cv.own || !ctx.focus) return;
            const ks = cv.targets.map((x) => x.key), ask = fresh && /^(logs|clock)$/.test(mode) && ks.indexOf(SAFE[mode]) >= 0;
            if (!ks.length || (ks.indexOf(focusKey) >= 0 && !ask)) return;
            const k = [paneMode === 'learn' && focusKey.startsWith('ov:word:') && 'ov:pclose', /^ov:(chip|seek|vid|t|cm|rp|sort):|^ov:pkey$/.test(focusKey) && 'ov:pane', SAFE[mode], backKey[mode]].find((x) => x && ks.indexOf(x) >= 0)
                || ks.find((x) => !/^rail:|:[<>]$|^logs:send$/.test(x)) || (ks.indexOf('rail:' + railSel()) >= 0 ? 'rail:' + railSel() : ks[0]);
            focusKey = k;
            setImmediate(() => ctx.focus(k));
        }
        let last = null, lastRev = -1, lastT = 0, upNext = null;
        function render() {
            const now = Date.now();
            upNext = autoNext();
            // the wrong-clock warning, the first time a page (not the player or the logs) is drawn this app session
            if (model.clock && !clockSeen && mode !== 'clock' && mode !== 'player' && mode !== 'logs') { clockFrom = mode; show('clock'); }
            else if (mode === 'clock' && !model.clock) goBack(clockFrom);   // set right meanwhile
            else if (newsDue && mode !== 'clock' && mode !== 'player' && mode !== 'logs') { newsFrom = mode; show('news'); }
            // redraw on a change (and 4 times a second); unchanged, the same frame again keeps the layer alive (>= 1 message/s)
            if (!last || dirty || model.rev !== lastRev || now - lastT > 250) {
                dirty = false; lastRev = model.rev; lastT = now;
                const cv = ctx.canvas(W, H).clear(C.bg);
                frameNo++;
                if (raceAt && !raceWanted()) { race.finish(); raceAt = 0; }
                inset(cv);
                const netErr = cv.own && noNet();
                if (mode === 'player' && !netErr && cv.own && cv.place && cv.place.full) drawFull(cv);
                else {
                    if (browsing()) drawRail(cv);
                    const wf = wifiP && cv.own && browsing() && mode !== 'browser' ? wifiP : null;
                    if (wf && wf.on) wf.draw(cv);
                    else if (netErr) drawNoNet(cv);
                    else if (mode === 'player') drawPlayer(cv); else if (mode === 'channel') drawChannel(cv); else if (mode === 'results') drawResults(cv);
                    else if (mode === 'pl') drawPlaylists(cv); else if (mode === 'list') drawPlaylist(cv); else if (mode === 'logs') drawLogs(cv); else if (mode === 'clock') drawClock(cv); else if (mode === 'news') drawNews(cv); else if (PAGES[mode]) PAGES[mode](cv); else if (mode === 'hist') drawHist(cv); else drawFeed(cv, isFeed(mode) ? mode : 'home');
                    // the car's internet, top right: on Home always, on the other pages while there is none
                    if (wf && !wf.on && (mode === 'home' || (isFeed(mode) || mode === 'results' || mode === 'pl') && wf.says() && !wf.says().online)) wf.pill(cv, W - 22, TOP + 2);
                    if (browsing() && note && now < note.until) {
                        const nt = note.text, nw = cv.textWidth(nt, 26, LIT) + 60, ny = H + (cv.own ? cv.extra : 0) - 96;
                        cv.roundRect(MID - nw / 2, ny, nw, 64, 32, '#4a3a10');
                        cv.text(nt, MID, ny + 42, 26, '#ffd27a', { literal: true, align: 'center' });
                    }
                    // where the kit runs the screen the rail has the pages: the header shows just the name
                    if (cv.own) G.frame(cv, ctx.theme(), [], -1); else G.frame(cv, ctx.theme(), TABS.map((m) => NAMES[m]), TABS.indexOf(mode));
                }
                drawVolume(cv);
                last = cv;
                keepFocus(cv);
            }
            return ui.image('VIEW_GFX', last);
        }
        viewLoop = ctx.loop('VIEW', 10, render);
        // the Language setting changed (or, on Auto, the car's language): the new catalog, hello again with its lang and
        // region (feeds, search and related come in it), the page shown asks again, every text drawn or sent again
        function relang() {
            const lang = pickLanguage();
            if (!setLanguage(lang)) return;
            const hi = hello();
            if (JSON.stringify(hi) === helloSent) return;   // same text and same YouTube language and country
            helloSent = JSON.stringify(hi);
            log.info('language ' + lang + ', YouTube ' + hi.lang + (hi.region ? '-' + hi.region : ''));
            model.relang(hi);
            OFF = translate('The RideTube service (jap-ridetube-d) is not running');
            OFF2 = translate('Install the RideTube service (jap-ridetube-d) from the MGU Store');
            OFFLINE = translate('The video service is not reachable - check the car\'s internet connection');
            suggestions = SUGGEST.map(translate);
            showSlots();
            lastPlay = lastList = lastAcct = null;
            labels(); info(); openFeed();
            dirty = true;
        }
        if (settings.onChange) settings.onChange((key) => {
            if (key === 'language') relang();
        });
        if (ctx.hmiLanguage) ctx.hmiLanguage(() => relang());   // the country follows the car in every mode
        log.info('ridetube app started');
    },
});
