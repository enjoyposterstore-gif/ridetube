'use strict';
/**
 * The car's Wi-Fi (0.7.20): a pill at the top of Home that says whether the car is online, and a panel like the MGU
 * Store's Settings -> Wi-Fi behind it. YouTube works only while the Store's internet uplink (mgu-uplink) has a network.
 *
 * The state comes from the service (cap wifi, 0.6.2: wifi_state on each change); with an older service the uplink's
 * own /run/mgu-uplink/status.json is read here (0644), and the panel only shows: requests need the service, which is
 * root (the uplink's requests socket is root only).
 *
 *   const wifi = require('./wifi')({ model, send, redraw, flash, fit, C, W, H, focus, moving, place, get X0, get TOP })
 *   wifi.onMsg(m)                 every service event
 *   wifi.tick()                   twice a second while the app shows
 *   wifi.pill(cv)                 the pill, top right of the page
 *   wifi.on / wifi.show() / wifi.hide()
 *   wifi.draw(cv)                 the panel, in the page's place
 *   wifi.draw(cv, {left, head, buttons: [{key, label, main, run}], close})   the same as a screen of its own (the
 *                                 player with no internet): a line on top, its own buttons first, what Close does
 *   wifi.touch(phase, sx, sy)     ctx.onTouch: the password's keyboard
 *   wifi.back()                   true: it closed the keyboard or the panel
 */
const fs = require('fs');

const STATUS = '/run/mgu-uplink/status.json';
const READ_MS = 3000, ASK_MS = 12000, MSG_MS = 6000, FORGET_MS = 4000;
const GREEN = '#3ddc84', AMBER = '#ffc14d', RED = '#ff8a8a';
const bars = (dbm) => (typeof dbm !== 'number' ? 0 : dbm >= -60 ? 3 : dbm >= -72 ? 2 : 1);
const okName = (s) => typeof s === 'string' && s.length > 0 && Buffer.byteLength(s, 'utf8') <= 32;

// status.json as the service would send it (wifi.js there)
function view(st) {
    if (!st || typeof st !== 'object') return { up: false };
    const w = st.wifi && typeof st.wifi === 'object' ? st.wifi : null, d = st.device && typeof st.device === 'object' ? st.device : null;
    const str = (x) => (typeof x === 'string' ? x.slice(0, 200) : null);
    const out = { up: true, state: str(st.state), kind: d ? str(d.kind) : null, name: d ? str(d.name) : null, error: str(st.error), auto: null, wifi: null };
    if (w) out.wifi = { enabled: !!w.enabled, link: str(w.link), ssid: str(w.ssid), ip: str(w.ip), bars: bars(w.signal), freq: typeof w.freq === 'number' ? w.freq : null,
        paused: str(w.paused), scanning: !!w.scanning, error: str(w.error), allow5ghz: typeof w.allow5ghz === 'boolean' ? w.allow5ghz : null, fiveOnly: !!w.fiveOnly,
        networks: (Array.isArray(w.networks) ? w.networks : []).filter((n) => n && okName(n.ssid)).slice(0, 20).map((n) => ({ ssid: n.ssid, bars: bars(n.signal), secure: !!n.secure, saved: !!n.saved, current: !!n.current })),
        saved: (Array.isArray(w.saved) ? w.saved : []).filter(okName).slice(0, 20) };
    return out;
}
const KIND = { usb: 'USB-адаптер', usbecm: 'USB-модем', rndis: 'телефон по USB', ncm: 'телефон по USB', iphone: 'iPhone по USB', netdev: 'сеть машины' };
const band = (f) => (!f ? '' : f >= 4900 ? ' · 5 ГГц' : ' · 2,4 ГГц');
const SIGNAL = ['', 'слабый', 'хороший', 'сильный'];
// the uplink's reasons, in the owner's words
function reason(e) {
    if (!e) return null;
    if (/wrong password/.test(e)) return 'Неверный пароль';
    if (/not found/.test(e)) return 'Сеть не найдена: она должна раздаваться рядом';
    if (/timed out|rejected/.test(e)) return 'Сеть не ответила: попробуйте ещё раз';
    if (/waiting for the car/.test(e)) return 'Wi-Fi машины ещё запускается';
    if (/^no uplink$/.test(e)) return 'Интернет машины (Internet uplink) не запущен';
    if (/gave no answer/.test(e)) return 'Интернет машины не ответил: попробуйте ещё раз';
    if (/^the password/.test(e)) return 'Пароль: от 8 до 63 латинских букв, цифр или знаков';
    if (/bad network name/.test(e)) return 'Такое имя сети не подходит';
    return e;
}
// what the pill says: {text, ink, online}
function says(v) {
    if (!v) return null;
    if (!v.up) return { text: 'Нет интернета', ink: RED, online: false };
    const w = v.wifi;
    if (v.state === 'online') return { text: v.kind === 'wifi' ? 'Wi-Fi · ' + (w && w.ssid || v.name || 'подключён') : 'Интернет · ' + (KIND[v.kind] || 'подключён'), ink: GREEN, online: true };
    if (v.state === 'trust-needed') return { text: 'Нет интернета · разблокируйте iPhone', ink: AMBER, online: false };
    if (!w) return { text: 'Нет интернета', ink: RED, online: false };
    if (!w.enabled || w.link === 'off') return { text: 'Нет интернета · Wi-Fi выключен', ink: RED, online: false };
    if (w.link === 'connecting') return { text: 'Подключаюсь · ' + (w.ssid || 'Wi-Fi'), ink: AMBER, online: false };
    if (w.link === 'connected' || w.link === 'online') return { text: 'Получаю адрес · ' + (w.ssid || 'Wi-Fi'), ink: AMBER, online: false };
    if (w.link === 'unavailable') return { text: 'Нет интернета · Wi-Fi занят машиной', ink: RED, online: false };
    if (w.link === 'failed') return { text: 'Нет интернета · Wi-Fi не запустился', ink: RED, online: false };
    if (w.paused) return { text: 'Нет интернета · Wi-Fi ждёт ' + (w.paused === 'android-auto' ? 'Android Auto' : 'CarPlay'), ink: AMBER, online: false };
    return w.saved.length ? { text: 'Нет интернета · ищу Wi-Fi', ink: AMBER, online: false } : { text: 'Нет интернета · выберите Wi-Fi', ink: RED, online: false };
}

module.exports = function wifi(o) {
    const { C, model } = o, LIT = { literal: true }, LITB = { literal: true, font: 'bold' };
    const st = { v: null, on: false, pass: null, msg: null, ask: null, forget: null, readAt: 0, reading: false, asked: false };
    const kb = require('./keyboard')({ C, fit: o.fit, redraw: o.redraw, focus: o.focus });
    const can = () => model.can('wifi');
    const say = (text, bad) => { st.msg = { text, bad: !!bad, until: Date.now() + MSG_MS }; o.redraw(); };
    function take(v) {
        const was = JSON.stringify(st.v);
        st.v = v;
        if (JSON.stringify(v) !== was) o.redraw();
    }
    function request(op, more, note) {
        if (!can()) return false;
        if (st.ask && Date.now() - st.ask.at < ASK_MS) return false;
        if (!o.send(Object.assign({ cmd: 'wifi', op }, more))) { say('Служба YouTube не запущена', true); return false; }
        st.ask = { op, at: Date.now(), note };
        o.redraw();
        return true;
    }
    function closeKeys() { kb.hide(); st.pass = null; o.redraw(); }
    function password(n) {
        if (o.moving()) { o.flash('Печатать можно только на стоянке'); return; }
        st.pass = { ssid: n.ssid };
        kb.show({ text: '', secret: false, type: 'password', hint: 'Пароль сети', enter: 'Подключить', put: () => {}, closed: () => { st.pass = null; },
            go: () => {
                const p = kb.text;
                if (!/^[\x20-\x7e]{8,63}$/.test(p)) { say('Пароль: от 8 до 63 латинских букв, цифр или знаков', true); return; }
                const ssid = st.pass.ssid;
                kb.hide(); st.pass = null;
                request('connect', { ssid, psk: p }, 'Подключаюсь к «' + ssid + '»…');
            } });
    }
    function join(n) {
        if (n.current) return;
        if (n.saved || !n.secure) request('connect', { ssid: n.ssid }, 'Подключаюсь к «' + n.ssid + '»…'); else password(n);
    }
    // the networks: the one joined, the scan's (strongest first, as the uplink lists them), the saved ones out of range
    function rows(w) {
        const seen = w.networks.slice().sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0));
        const names = seen.map((n) => n.ssid);
        return seen.concat(w.saved.filter((s) => names.indexOf(s) < 0).map((s) => ({ ssid: s, bars: 0, secure: true, saved: true, current: false, away: true })));
    }
    function sub(n, w) {
        if (n.current) return (w.link === 'online' ? 'В сети' : w.link === 'connecting' ? 'Подключаюсь' : 'Подключена') + band(w.freq);
        if (n.away) return 'Сохранена · не рядом';
        return (n.saved ? 'Сохранена' : n.secure ? 'С паролем' : 'Открытая') + (n.bars ? ' · ' + SIGNAL[n.bars] : '');
    }

    const api = {
        state: st, says: () => says(st.v),
        get on() { return st.on; },
        show() { st.on = true; st.msg = null; st.forget = null; if (can()) request('scan'); o.redraw(); },
        scan() { return can() && request('scan'); },
        get typing() { return kb.on; },
        hide() { kb.hide(); st.pass = null; st.on = false; o.redraw(); },
        onMsg(m) {
            if (m.ev === 'hello') { st.asked = false; st.ask = null; st.readAt = 0; if (!can()) take(null); return; }
            if (m.ev === 'wifi_state') { const v = Object.assign({}, m); delete v.ev; take(v); return; }
            if (m.ev !== 'wifi') return;
            const a = st.ask;
            st.ask = null;
            if (m.ok) { if (a && a.note) say(a.note); else o.redraw(); } else say(reason(String(m.error || '')) || 'Не получилось', true);
        },
        tick() {
            const now = Date.now();
            if (st.msg && now > st.msg.until) { st.msg = null; o.redraw(); }
            if (st.forget && now > st.forget.until) { st.forget = null; o.redraw(); }
            if (st.ask && now - st.ask.at > ASK_MS) { st.ask = null; say('Служба YouTube не ответила', true); }
            if (st.pass && o.moving()) { closeKeys(); o.flash('Печатать можно только на стоянке'); }
            if (can()) { if (!st.asked && model.connected) st.asked = o.send({ cmd: 'wifi', op: 'status' }); return; }
            if (st.reading || now - st.readAt < READ_MS) return;
            st.readAt = now; st.reading = true;
            fs.readFile(STATUS, 'utf8', (e, text) => {
                st.reading = false;
                if (can()) return;
                let j = null;
                if (!e) { try { j = JSON.parse(text); } catch (x) { j = null; } }
                take(e ? null : view(j));   // (no uplink, or its state cannot be read here: nothing to say)
            });
        },
        // the pill: right-aligned at (right, y); nothing while the state is unknown
        pill(cv, right, y) {
            const s = says(st.v);
            if (!s) return 0;
            const f = o.focus() === 'wf:pill', text = o.fit(cv, s.text, 21, 430, LITB), w = cv.textWidth(text, 21, LITB) + 62, h = 44, x = right - w;
            cv.roundRect(x, y, w, h, h / 2, f ? '#ffffff' : s.online ? '#1c1c1cf0' : '#3a2a12f4');
            if (!s.online && !f) cv.strokeRoundRect(x, y, w, h, h / 2, 2, s.ink);
            cv.circle(x + 24, y + h / 2, 7, s.ink);
            cv.text(text, x + 42, y + 30, 21, f ? '#0f0f0f' : s.online ? C.text : '#ffe2b0', LITB);
            cv.target(x, y, w, h, () => api.show(), 'wf:pill', h / 2);
            return w;
        },
        draw(cv, opt) {
            const X0 = opt && opt.left !== undefined ? opt.left : o.X0, TOP = o.TOP, bottom = o.H + (cv.own ? cv.extra : 0), a = { x: X0, y: TOP, w: o.W - X0 - 18, h: bottom - TOP - 8 };
            const v = st.v || { up: false }, w = v.wifi, F = o.focus(), s = says(v) || { text: 'Wi-Fi', ink: C.text }, x = a.x + 24, wd = a.w - 48, act = can();
            cv.roundRect(a.x, a.y, a.w, a.h, 14, '#161616f6');
            let y = a.y + 40;
            if (opt && opt.head) { cv.text(o.fit(cv, opt.head, 29, wd - 90, LITB), x, y, 29, '#ffffff', LITB); y += 38; }
            cv.text(o.fit(cv, s.text, 27, wd - 90, LITB), x, y, 27, s.ink, LITB);
            y += 30;
            const busy = st.ask && st.ask.op !== 'status';
            let how = st.msg ? st.msg.text : null, ink = st.msg && st.msg.bad ? RED : C.dim;
            if (!how && busy) how = st.ask.op === 'scan' ? 'Ищу сети…' : 'Отправляю…';
            if (!how && w && w.error) { how = reason(w.error); ink = RED; }
            if (!how && v.error && v.state !== 'online') { how = v.error; ink = AMBER; }
            if (!how && !st.v) how = 'Проверьте раздачу с телефона и Wi-Fi машины';
            if (!how && !v.up) how = 'Интернет машины (Internet uplink) не запущен: установите или включите его в MGU Store';
            if (!how && w && w.link === 'online') how = 'Адрес ' + (w.ip || '-') + band(w.freq) + (w.bars ? ' · сигнал ' + SIGNAL[w.bars] : '') + (w.fiveOnly ? ' · сеть только 5 ГГц: звук CarPlay может прерываться' : '');
            if (!how && w && w.paused) how = 'Беспроводной ' + (w.paused === 'android-auto' ? 'Android Auto' : 'CarPlay') + ' занимает радио: сеть ищется редко. Нажмите «Искать»';
            if (!how && w && w.enabled && w.scanning) how = 'Ищу сети…';
            if (!how && w && w.enabled) how = 'iPhone: откройте Настройки > Режим модема и не закрывайте, пока машина подключается';
            if (!how && w) how = 'Wi-Fi для интернета выключен: нажмите «Включить Wi-Fi»';
            if (how) cv.text(o.fit(cv, how, 20, wd - 90, LIT), x, y, 20, ink, LIT);
            if (opt && opt.note) { y += 28; cv.text(o.fit(cv, opt.note, 20, wd - 90, LIT), x, y, 20, AMBER, LIT); }
            const close = F === 'wf:close', cx = a.x + a.w - 44, cy = a.y + 42;
            cv.circle(cx, cy, 28, close ? '#ffffff' : '#333333');
            cv.polyline([[cx - 10, cy - 10], [cx + 10, cy + 10]], 4, close ? '#0f0f0f' : C.text);
            cv.polyline([[cx + 10, cy - 10], [cx - 10, cy + 10]], 4, close ? '#0f0f0f' : C.text);
            cv.target(cx - 32, cy - 32, 64, 64, () => { if (opt && opt.close) { kb.hide(); st.pass = null; opt.close(); } else api.hide(); }, 'wf:close', 32);
            y += 20;
            if (st.pass && kb.on) {
                cv.text(o.fit(cv, 'Пароль сети «' + st.pass.ssid + '»', 24, wd, LITB), x, y + 26, 24, C.text, LITB);
                const z = kb.size(a), kx = a.x + Math.round((a.w - z.w) / 2), ky = Math.min(y + 40, a.y + a.h - z.h - 6);
                st.kbAt = { x: kx, y: ky, w: z.w };
                kb.draw(cv, kx, ky, z.w);
                return;
            }
            let bx = x;
            const button = (key, label, main, run) => {
                const bw = cv.textWidth(label, 22, LITB) + 44, f = F === key;
                cv.roundRect(bx, y, bw, 54, 27, f ? '#ffffff' : main ? '#ff1766' : '#333333');
                cv.text(label, bx + 22, y + 35, 22, f ? '#0f0f0f' : '#ffffff', LITB);
                cv.target(bx, y, bw, 54, run, key, 27);
                bx += bw + 12;
            };
            if (opt && opt.buttons) opt.buttons.forEach((b) => button(b.key, b.label, b.main, b.run));
            if (!act) {
                cv.text(o.fit(cv, 'Подключать сети отсюда можно со службой YouTube 0.6.2: обновите её в MGU Store. Пока: Store > Settings > Wi-Fi', 20, wd - (bx - x), LIT), bx, y + 34, 20, AMBER, LIT);
            } else if (w) {
                if (w.enabled) {
                    button('wf:scan', 'Искать', !says(v).online && !(opt && opt.buttons), () => request('scan'));
                    if (w.allow5ghz !== null) button('wf:5g', w.allow5ghz ? '5 ГГц: можно' : '5 ГГц: нельзя', false, () => request('5ghz', { on: !w.allow5ghz }, w.allow5ghz ? 'Только 2,4 ГГц, где сеть там есть' : '5 ГГц разрешён: может мешать CarPlay'));
                    if (v.auto !== null && v.auto !== undefined) button('wf:auto', v.auto ? 'Сам ищет сеть: да' : 'Сам ищет сеть: нет', false, () => request('auto', { on: !v.auto }));
                    button('wf:off', 'Выключить Wi-Fi', false, () => request('enable', { on: false }, 'Wi-Fi для интернета выключен'));
                } else button('wf:on', 'Включить Wi-Fi', true, () => request('enable', { on: true }, 'Wi-Fi включён, ищу сети…'));
            }
            y += 54 + 16;
            if (!w || !w.enabled) return;
            const list = rows(w), per = 3, gap = 10, tw = Math.floor((wd - gap * (per - 1)) / per), th = 62, room = a.y + a.h - 12 - y;
            if (!list.length) { cv.text('Сетей пока не видно', x, y + 30, 22, C.dim, LIT); return; }
            list.slice(0, per * Math.max(1, Math.floor((room + gap) / (th + gap)))).forEach((n, i) => {
                const ix = x + (i % per) * (tw + gap), iy = y + Math.floor(i / per) * (th + gap), key = 'wf:n:' + i, f = F === key;
                const del = act && n.saved, fk = 'wf:f:' + i, ff = F === fk, sure = st.forget && st.forget.ssid === n.ssid, nw = tw - (del ? 74 : 0);
                cv.roundRect(ix, iy, tw, th, 12, f ? '#ffffff' : n.current ? '#1d4d33' : '#2a2a2a');
                // the signal: three bars
                for (let k = 0; k < 3; k++) cv.fillRect(ix + 16 + k * 9, iy + 40 - k * 8, 6, 8 + k * 8, k < n.bars ? (f ? '#0f0f0f' : n.current ? GREEN : '#ffffff') : (f ? '#bbbbbb' : '#555555'));
                cv.text(o.fit(cv, n.ssid, 22, nw - 62, LITB), ix + 54, iy + 27, 22, f ? '#0f0f0f' : C.text, LITB);
                cv.text(o.fit(cv, sub(n, w), 17, nw - 62, LIT), ix + 54, iy + 50, 17, f ? '#444444' : n.current ? GREEN : C.dim, LIT);
                if (act && !n.away) cv.target(ix, iy, nw, th, () => join(n), key, 12);
                if (del) {
                    const dx = ix + tw - 68, dw = 60;
                    cv.roundRect(dx, iy + 8, dw, th - 16, 10, ff ? '#ffffff' : sure ? '#b3261e' : '#3a3a3a');
                    cv.text(sure ? 'Да?' : 'Забыть', dx + dw / 2, iy + 38, 15, ff ? '#0f0f0f' : '#ffffff', { literal: true, font: 'bold', align: 'center' });
                    cv.target(dx, iy + 8, dw, th - 16, () => {
                        if (sure) { st.forget = null; request('forget', { ssid: n.ssid }, 'Сеть «' + n.ssid + '» забыта'); } else { st.forget = { ssid: n.ssid, until: Date.now() + FORGET_MS }; o.redraw(); }
                    }, fk, 10);
                }
            });
        },
        touch(phase, sx, sy) {
            const pl = o.place();
            return !!(kb.on && pl && pl.scale && kb.touch(phase, (sx - pl.ox) / pl.scale, (sy - pl.oy) / pl.scale));
        },
        back() {
            if (kb.on) { closeKeys(); return true; }
            if (st.on) { api.hide(); return true; }
            return false;
        },
    };
    return api;
};
module.exports.view = view;
module.exports.says = says;
