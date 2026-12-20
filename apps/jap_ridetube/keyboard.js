'use strict';
/**
 * The Browser page's own keyboard (0.7.19), instead of the HMI's speller: drawn over the page right under the field last
 * tapped, so the page stays in sight. Russian, English, digits and signs; a line on top shows what was typed.
 * A key works when the finger comes down; Backspace held goes on. The knob goes key to key (targets br:k:...).
 *
 *   const kb = require('./keyboard')({ C, fit, redraw, focus });
 *   kb.show({ text, secret, hint, enter, type, put(s), go(), closed() })   put: what was typed, '\b' a Backspace; go: Enter
 *   kb.hide() / kb.on / kb.text
 *   kb.sync(text)                 what the field really holds
 *   kb.size(area) -> {w, h}       kb.draw(cv, x, y, w)
 *   kb.touch(phase, lx, ly)       logical px; true: the keyboard's
 */
const HOLD_MS = 420, AGAIN_MS = 80, HOLD_MAX = 200;      // Backspace held: when it starts again, how often, at most
const ROW = 56, GAP = 6, LINE = 46, PAD = 8, WIDE = 1180;
const K = (id, w, label) => ({ id, w: w || 1, label });
const row = (s) => s.split('').map((c) => K(c));
const LAYOUTS = {
    ru: [row('йцукенгшщзхъ').concat(K('back', 1.3)), row('фывапролджэ').concat(K('enter', 2.2)), [K('shift', 1.4)].concat(row('ячсмитьбюё.,')), [K('num', 1.5, '123'), K('en', 1.5, 'EN'), K(' ', 6), K('-'), K('@'), K('?'), K('hide', 1.6)]],
    en: [row('qwertyuiop').concat(K('back', 1.5)), row('asdfghjkl').concat(K('enter', 2.5)), [K('shift', 1.5)].concat(row('zxcvbnm.,-')), [K('num', 1.4, '123'), K('ru', 1.4, 'РУ'), K(' ', 4.6), K('@'), K('/'), K('.com', 1.4), K('hide', 1.5)]],
    num: [row('1234567890').concat(K('back', 1.5)), row('@#%&*()_+').concat(K('enter', 2.5)), row('/:;!?"\'=,.-'), [K('ru', 1.4, 'РУ'), K('en', 1.4, 'EN'), K(' ', 4.6), K('$'), K('.ru', 1.3), K('.com', 1.4), K('hide', 1.5)]],
};

module.exports = function keyboard(o) {
    const { C } = o, LIT = { literal: true }, LITB = { literal: true, font: 'bold' };
    let cfg = null, lang = 'ru', letters = 'ru', shift = 0, shiftAt = 0, text = '', rect = null, keys = [];
    let down = null, lit = null, litT = null, holdT = null;

    const char = (id) => (shift && id.length === 1 ? id.toUpperCase() : id);
    function let_go() { clearTimeout(holdT); holdT = null; down = null; }
    function press(id) {
        if (!cfg) return;
        lit = id; clearTimeout(litT); litT = setTimeout(() => { lit = null; o.redraw(); }, 160);
        if (id === 'hide') { const c = cfg; kb.hide(); if (c.closed) c.closed(); return; }
        if (id === 'enter') { const c = cfg; let_go(); c.go(); o.redraw(); return; }
        if (id === 'ru' || id === 'en' || id === 'num') { if (id !== 'num') letters = id; lang = id; shift = 0; o.redraw(); return; }
        if (id === 'shift') { const t = Date.now(); shift = shift === 1 && t - shiftAt < 400 ? 2 : shift ? 0 : 1; shiftAt = t; o.redraw(); return; }   // (twice quickly: it stays)
        if (id === 'back') { text = text.slice(0, -1); cfg.put('\b'); } else { const s = char(id); text += s; cfg.put(s); if (shift === 1) shift = 0; }
        o.redraw();
    }
    function glyph(cv, id, x, y, c) {
        if (id === 'back') { cv.line(x + 13, y, x - 12, y, 4.5, c); cv.polyline([[x - 3, y - 10], [x - 13, y], [x - 3, y + 10]], 4.5, c); return true; }
        if (id === 'shift') { cv.quad([[x, y - 14], [x + 14, y + 1], [x - 14, y + 1], [x, y - 14]], c); cv.fillRect(x - 6, y, 12, 10, c); if (shift === 2) cv.fillRect(x - 8, y + 14, 16, 3.5, c); return true; }
        if (id === 'hide') { cv.polyline([[x - 13, y - 5], [x, y + 7], [x + 13, y - 5]], 4.5, c); return true; }
        if (id === ' ') { cv.polyline([[x - 40, y - 2], [x - 40, y + 7], [x + 40, y + 7], [x + 40, y - 2]], 3.5, c); return true; }
        return false;
    }
    const kb = {
        get on() { return !!cfg; },
        get text() { return text; },
        show(c) {
            let_go();
            cfg = c; text = String(c.text || ''); shift = 0;
            const t = c.type;
            lang = t === 'number' || t === 'tel' ? 'num' : t === 'email' || t === 'url' || t === 'password' ? 'en' : letters;
            o.redraw();
        },
        hide() { let_go(); cfg = null; rect = null; keys = []; o.redraw(); },
        sync(t) { if (cfg && typeof t === 'string') text = t; },
        size: (a) => ({ w: Math.min(a.w, WIDE), h: LINE + 4 * (ROW + GAP) + PAD * 2 }),
        draw(cv, x, y, w) {
            if (!cfg) return;
            const F = o.focus(), h = kb.size({ w }).h;
            rect = { x, y, w, h }; keys = [];
            cv.roundRect(x, y, w, h, 18, '#1b1b1bf8');
            cv.strokeRoundRect(x, y, w, h, 18, 2, '#4a4a4a');
            // the line: the end of what was typed, a caret after it
            const room = w - 48, ty = y + PAD + 31;
            let s = cfg.secret ? '*'.repeat(Math.min(60, text.length)) : text.replace(/\s/g, ' ');
            if (s) {
                while (s.length > 1 && cv.textWidth(s, 26, LIT) > room) s = s.slice(Math.max(1, Math.ceil(s.length * 0.08)));
                cv.text(s, x + 22, ty, 26, C.text, LIT);
                cv.fillRect(x + 25 + cv.textWidth(s, 26, LIT), y + PAD + 8, 3, 30, '#ff1766');
            } else {
                cv.fillRect(x + 22, y + PAD + 8, 3, 30, '#ff1766');
                cv.text(o.fit(cv, cfg.hint || '', 24, room - 20, LIT), x + 36, ty, 24, C.dim, LIT);
            }
            LAYOUTS[lang].forEach((r, n) => {
                const ky = y + PAD + LINE + n * (ROW + GAP), sum = r.reduce((a, k) => a + k.w, 0), one = (w - PAD * 2 - GAP * (r.length - 1)) / sum;
                let kx = x + PAD;
                r.forEach((k) => {
                    const kw = k.w * one, key = 'br:k:' + k.id, f = F === key, mark = lit === k.id || k.id === 'shift' && shift > 0;
                    const big = k.id === 'enter', bg = f || mark ? '#ffffff' : big ? '#ff1766' : k.w > 1 && k.id !== ' ' ? '#303030' : '#444444', ink = f || mark ? '#0f0f0f' : '#ffffff';
                    cv.roundRect(kx, ky, kw, ROW, 10, bg);
                    const cx = kx + kw / 2, cy = ky + ROW / 2;
                    if (!glyph(cv, k.id, cx, cy, ink)) {
                        const t = big ? cfg.enter || 'Ввод' : k.label || char(k.id), z = big || k.label || t.length > 1 ? 23 : 29;
                        cv.text(o.fit(cv, t, z, kw - 8, LITB), cx, cy + Math.round(z * 0.36), z, ink, { literal: true, font: 'bold', align: 'center' });
                    }
                    cv.target(kx, ky, kw, ROW, () => press(k.id), key, 10);
                    keys.push({ id: k.id, x: kx, y: ky, w: kw, h: ROW });
                    kx += kw + GAP;
                });
            });
        },
        touch(phase, lx, ly) {
            if (phase !== 1) {
                const mine = down !== null;
                if (phase === 3) let_go();
                return mine;
            }
            let_go();
            if (!cfg || !rect || lx < rect.x || lx >= rect.x + rect.w || ly < rect.y || ly >= rect.y + rect.h) return false;
            down = '';
            // (the gaps belong to the keys beside them)
            const g = GAP / 2, k = keys.find((q) => lx >= q.x - g && lx < q.x + q.w + g && ly >= q.y - g && ly < q.y + q.h + g);
            if (!k) return true;
            press(k.id);
            if (!cfg) { down = ''; return true; }
            down = k.id;
            if (k.id === 'back') {
                let n = 0;
                const more = () => { if (down !== 'back' || !cfg || !text || ++n > HOLD_MAX) return; press('back'); holdT = setTimeout(more, AGAIN_MS); };
                holdT = setTimeout(more, HOLD_MS);
            }
            return true;
        },
    };
    return kb;
};
