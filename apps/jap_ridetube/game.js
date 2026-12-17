'use strict';
/**
 * game.js (0.7.13): "Night run", a lane racer shown while a video prepares, so the wait isn't a ring on black.
 * Only where the kit runs the screen (the GPU renderer: main.js drawFull) and only parked (main.js: kit/parked's
 * moving(), as every game of the kit); driving, the player shows its "Preparing... N %" ring as before.
 *
 * A night motorway in perspective: the road in 3 m slices drawn far to near, fading into the haze, kerbs in the M
 * colours, lane dashes, lamp posts, a skyline that slides on the bends. The car: a saloon seen from behind (L-shaped
 * tail lights, four tailpipes, the M stripes). The steering wheel's skip rocker (prev / next: main.js steer) or a tap
 * left / right of the car (main.js onTouch) moves it a lane. Traffic comes in rows that always leave a lane free;
 * blue rings score 100; the speed grows from 90 to 216 km/h (in 44 s); the score is the metres driven and the rings.
 * A crash: a shake, a red flash, sparks, the score; a press after 0.9 s goes again. Before the first press the car
 * cruises alone (the hint shows). The video ready, the player shows it at once: the run ends there, its score still
 * counted for the best (kept in o.file, {best}).
 *
 * Drawn in the caller's logical px (w x h, the current transform); time from o.now, randomness from o.rand (tests).
 * Colours computed per frame are numbers (0xRRGGBBAA): record.js caches every colour string it packs.
 * Node 8: no ?. or ??, no optional catch binding.
 */
const fs = require('fs');

const LANES = 3, LANE_W = 3.6, HALF = LANES * LANE_W / 2;
const D0 = 2.6, DFAR = 140, SEG = 3, DP = 3.6;            // m: the near plane (the screen's foot), the far one, a slice, the car's rear
const CAR_W = 1.9, CAR_L = 4.4, HIT_AHEAD = 2.0, HIT_BEHIND = 3.0;   // m: a car in our lane hits from 2 m ahead of our rear to 3 m behind it
const V0 = 25, VMAX = 60, ACC = 0.8, VT = 12, CRUISE = 20;   // m/s: the start, the top, the gain a second, the traffic, before the first press
const AGAIN_MS = 900;                                     // a crash: presses wait this long (a press meant for the lane doesn't restart)
const GONE_MS = 3000;                                     // not drawn this long: the next draw starts afresh (another video)

const RGB = (r, g, b, a) => ((((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | ((a === undefined ? 255 : a) & 255)) >>> 0);
const mix = (c, d, k) => RGB(c[0] + (d[0] - c[0]) * k, c[1] + (d[1] - c[1]) * k, c[2] + (d[2] - c[2]) * k, c[3] === undefined ? 255 : c[3]);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

const FOG = [34, 36, 70], ASPH = [40, 43, 51], ASPH2 = [35, 38, 46], DASH = [222, 226, 234], POLE = [70, 76, 92];
const KERB = [[129, 196, 255], [28, 95, 160], [231, 34, 46]];   // the M stripes: light blue, dark blue, red
const BODIES = [[226, 228, 232], [28, 30, 36], [150, 158, 168], [170, 32, 30], [222, 170, 20], [40, 70, 60], [90, 30, 80]];
const ME = { body: [24, 78, 168], top: [36, 98, 196] };           // ours: a deep blue
const TYRE = [14, 14, 16], DARK = [20, 22, 27], GLASS = [18, 26, 42], CHROME = [170, 176, 186], PLATE = [228, 230, 232], TAIL = [255, 34, 40];

// a small deterministic generator (the skyline and the stars look the same each time)
function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

module.exports = function racePage(o) {
    const now = o.now || Date.now, rnd = o.rand || Math.random;
    let best = 0;
    try { const j = JSON.parse(fs.readFileSync(o.file, 'utf8')); if (j && typeof j.best === 'number' && j.best > 0) best = Math.floor(j.best); } catch (e) { /* none yet */ }
    let saved = best;
    function bank() {
        if (best <= saved) return;
        saved = best;
        try { fs.writeFileSync(o.file, JSON.stringify({ best })); } catch (e) { if (o.log) o.log.warn('race: ' + e.message); }
    }

    // the skyline (two layers, the far one slower) and the stars, made once
    const R = lcg(20261217), SPAN = 2400;
    const layer = (n, hMin, hMax) => {
        const out = []; let x = 0;
        for (let i = 0; i < n && x < SPAN; i++) {
            const w = 40 + R() * 90, h = hMin + R() * (hMax - hMin), win = [];
            for (let k = 0; k < 6; k++) if (R() < 0.7) win.push([6 + R() * (w - 14), 8 + R() * (h - 16)]);
            out.push({ x, w, h, win });
            x += w + R() * 18;
        }
        return out;
    };
    const FAR_B = layer(40, 30, 120), NEAR_B = layer(40, 18, 70);
    const STARS = Array.from({ length: 46 }, () => [R() * SPAN, R() * 0.8, R() < 0.3]);

    let g = null, lastT = 0, carX = 0, carY = 0;
    function fresh(mode) {
        return { mode, t: 0, x: 0, lane: 1, v: mode === 'run' ? V0 : CRUISE, dist: 0, from: 0, cars: [], rings: [], pops: [], sparks: [],
            rowIn: 1.2, banked: 0, coins: 0, score: 0, newBest: false, curve: 0, curveTo: 0, curveAt: 3, bg: 0, crashAt: 0, flash: 0, shake: 0 };
    }
    function start() {
        const was = g;
        g = fresh('run');
        if (was) { g.x = was.x; g.lane = was.lane; g.dist = g.from = was.dist; g.bg = was.bg; g.curve = was.curve; g.v = Math.max(V0, was.mode === 'attract' ? was.v : V0); }
    }
    // dir: -1 a lane left, 1 right; the first press starts a run, one after a crash (past AGAIN_MS) another
    function press(dir) {
        if (!g) return false;
        if (g.mode === 'crash') { if (now() - g.crashAt < AGAIN_MS) return true; start(); }
        else if (g.mode === 'attract') start();
        g.lane = clamp(g.lane + (dir < 0 ? -1 : 1), 0, LANES - 1);
        return true;
    }
    // a tap at x (the caller's px): the lane on that side of the car
    const tap = (x) => press(x < carX ? -1 : 1);

    function spawn() {
        // it shows about 5 s before it reaches ours (the far plane at the top speed), fading in
        const close = g.v - VT, z = g.dist + clamp(close * 5, 60, DFAR - 2);
        const two = rnd() < Math.min(0.62, 0.28 + (g.v - V0) / 70);
        const order = [0, 1, 2].sort(() => rnd() - 0.5), blocked = order.slice(0, two ? 2 : 1), free = order.slice(two ? 2 : 1);
        blocked.forEach((ln) => g.cars.push({ x: (ln - 1) * LANE_W, z: z + rnd() * 2.5, body: BODIES[Math.floor(rnd() * BODIES.length)], born: g.t }));
        if (rnd() < 0.45) g.rings.push({ x: (free[Math.floor(rnd() * free.length)] - 1) * LANE_W, z: z + 1, taken: false, born: g.t });
        // the next row: far enough to change two lanes at this speed
        g.rowIn = Math.max(24, close * 1.05) * (1 + rnd() * 0.4) / Math.max(1, close);
    }
    function crash() {
        g.mode = 'crash'; g.crashAt = now(); g.flash = 1; g.shake = 1;
        g.v = Math.min(g.v, VT * 0.7);   // stopped by the car it hit, which drives on away from ours
        for (let i = 0; i < 18; i++) {
            const a = -Math.PI * (0.15 + rnd() * 0.7), sp = 160 + rnd() * 320;
            g.sparks.push({ x: carX + (rnd() - 0.5) * 60, y: carY - 70, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0.5 + rnd() * 0.5, age: 0 });
        }
        bank();
    }
    function step(dt) {
        const t = g.t += dt;
        // gentle bends: a new one every 4-9 s (a third of them straight)
        if (t >= g.curveAt) { g.curveTo = rnd() < 0.3 ? 0 : (rnd() * 2 - 1) * 0.0022; g.curveAt = t + 4 + rnd() * 5; }
        g.curve += (g.curveTo - g.curve) * Math.min(1, dt * 0.6);
        if (g.mode === 'run') g.v = Math.min(VMAX, g.v + ACC * dt);
        else if (g.mode === 'crash') g.v = Math.max(0, g.v - 50 * dt);
        else g.v += (CRUISE - g.v) * Math.min(1, dt * 2);
        g.dist += g.v * dt;
        g.bg += g.curve * g.v * dt * 900;
        if (g.mode !== 'crash') g.x += ((g.lane - 1) * LANE_W - g.x) * Math.min(1, dt * 12);
        g.cars.forEach((c) => { c.z += VT * dt; });
        g.rings.forEach((r) => { r.z += VT * dt; });
        if (g.mode === 'run' && (g.rowIn -= dt) <= 0) spawn();
        g.cars = g.cars.filter((c) => c.z - g.dist > -CAR_L - 2);
        g.rings = g.rings.filter((r) => !r.taken && r.z - g.dist > 0);
        if (g.mode === 'run') {
            for (const c of g.cars) {
                const d = c.z - g.dist;
                // (as it looks: the camera is high, so a car whose rear is 2 m past ours already touches its roof)
                if (d < DP + HIT_AHEAD && d > DP - HIT_BEHIND && Math.abs(c.x - g.x) < CAR_W - 0.2) { crash(); break; }
            }
        }
        if (g.mode === 'run') {
            for (const r of g.rings) {
                const d = r.z - g.dist;
                if (d < DP + HIT_AHEAD + 0.5 && d > DP - 1 && Math.abs(r.x - g.x) < 1.5) { r.taken = true; g.coins++; g.pops.push({ x: carX, y: carY - 150, age: 0 }); }
            }
            g.score = Math.floor(g.dist - g.from) + g.coins * 100;
            if (g.score > best) { best = g.score; g.newBest = true; }
            if (g.newBest && t - g.banked > 5) { g.banked = t; bank(); }   // (the app may be closed with the video ready)
        }
        g.flash = Math.max(0, g.flash - dt * 2.2);
        g.shake = Math.max(0, g.shake - dt * 2.5);
        g.pops.forEach((p) => { p.age += dt; });
        g.pops = g.pops.filter((p) => p.age < 0.9);
        g.sparks.forEach((s) => { s.age += dt; s.x += s.vx * dt; s.y += s.vy * dt; s.vy += 900 * dt; });
        g.sparks = g.sparks.filter((s) => s.age < s.life);
    }

    /* ---------- drawing ---------- */
    // a saloon from behind: x its centre, y the road under its rear bumper, sc px a metre, k the haze (0..1), lean
    // (px) the body's roll on a lane change; ours has four tailpipes and the M stripes
    function car(cv, x, y, sc, body, top, k, ours, lean) {
        const c = (p) => mix(p, FOG, k), m = (v) => v * sc;
        if (sc < 3) {   // far: a block and its lights
            cv.fillRect(x - m(0.95), y - m(1.3), m(1.9), m(1.3), c(body));
            cv.fillRect(x - m(0.95), y - m(0.8), m(0.5), m(0.12), c(TAIL)); cv.fillRect(x + m(0.45), y - m(0.8), m(0.5), m(0.12), c(TAIL));
            return;
        }
        cv.roundRect(x - m(1.12), y - m(0.1), m(2.24), m(0.22), m(0.1), RGB(0, 0, 0, 120));
        cv.roundRect(x - m(0.98), y - m(0.36), m(0.34), m(0.38), m(0.06), c(TYRE));
        cv.roundRect(x + m(0.64), y - m(0.36), m(0.34), m(0.38), m(0.06), c(TYRE));
        cv.roundRect(x - m(1.07) + lean, y - m(1.03), m(0.2), m(0.11), m(0.04), c(body));
        cv.roundRect(x + m(0.87) + lean, y - m(1.03), m(0.2), m(0.11), m(0.04), c(body));
        cv.quad([[x - m(0.96), y - m(0.62)], [x + m(0.96), y - m(0.62)], [x + m(0.84) + lean, y - m(0.95)], [x - m(0.84) + lean, y - m(0.95)]], c(top));
        cv.quad([[x - m(0.75) + lean, y - m(0.95)], [x + m(0.75) + lean, y - m(0.95)], [x + m(0.56) + lean * 1.5, y - m(1.31)], [x - m(0.56) + lean * 1.5, y - m(1.31)]], c(GLASS));
        cv.line(x - m(0.6) + lean * 1.2, y - m(1.06), x - m(0.3) + lean * 1.4, y - m(1.24), Math.max(1, m(0.03)), mix([120, 150, 200], FOG, k));
        cv.roundRect(x - m(0.58) + lean * 1.5, y - m(1.39), m(1.16), m(0.1), m(0.05), c(top));
        cv.roundRect(x - m(0.07) + lean * 1.5, y - m(1.47), m(0.14), m(0.1), m(0.05), c(DARK));
        cv.roundRect(x - m(0.82) + lean, y - m(0.99), m(1.64), m(0.05), m(0.02), c(DARK));
        cv.roundRect(x - m(0.98), y - m(0.68), m(1.96), m(0.52), m(0.14), c(body));
        cv.roundRect(x - m(0.62), y - m(0.31), m(1.24), m(0.13), m(0.05), c(DARK));
        cv.roundRect(x - m(0.26), y - m(0.56), m(0.52), m(0.12), m(0.02), c(PLATE));
        (ours ? [-0.5, -0.36, 0.36, 0.5] : [-0.42, 0.42]).forEach((dx) => cv.circle(x + m(dx), y - m(0.24), m(0.055), c(CHROME)));
        // the tail lights, L-shaped, and their glow at night
        const glow = RGB(255, 40, 40, Math.round(34 * (1 - k)));
        cv.circle(x - m(0.74), y - m(0.77), m(0.26), glow); cv.circle(x + m(0.74), y - m(0.77), m(0.26), glow);
        const red = c(TAIL);
        cv.roundRect(x - m(0.95), y - m(0.81), m(0.44), m(0.085), m(0.03), red); cv.roundRect(x - m(0.95), y - m(0.81), m(0.09), m(0.21), m(0.03), red);
        cv.roundRect(x + m(0.51), y - m(0.81), m(0.44), m(0.085), m(0.03), red); cv.roundRect(x + m(0.86), y - m(0.81), m(0.09), m(0.21), m(0.03), red);
        if (ours) [[129, 196, 255], [28, 95, 160], [231, 34, 46]].forEach((s, i) => cv.fillRect(x + m(0.4 + i * 0.06), y - m(0.66), m(0.045), m(0.12), RGB(s[0], s[1], s[2])));
    }
    // a triangle pointing left (-1) or right (1), the hint's rocker
    const arrow = (cv, x, y, s, dir, col) => cv.quad([[x - s * dir, y - s], [x + s * dir, y], [x - s * dir, y + s], [x - s * dir, y - s]], col);
    function hint(cv, text, x, y, size, col) {
        const tw = cv.textWidth(text, size, { literal: true });
        cv.text(text, x, y, size, col, { literal: true, align: 'center' });
        arrow(cv, x - tw / 2 - 30, y - size * 0.36, size * 0.4, -1, col);
        arrow(cv, x + tw / 2 + 30, y - size * 0.36, size * 0.4, 1, col);
    }
    const num = (n) => String(Math.max(0, Math.floor(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

    function scene(cv, w, h, opts) {
        const left = opts.left || 0, sh = g.shake * g.shake;
        const ox = sh ? (rnd() * 2 - 1) * 12 * sh : 0, oy = sh ? (rnd() * 2 - 1) * 8 * sh : 0;
        const hy = Math.round(h * 0.4), K = (h - hy) * D0, F = w * 0.74 * D0 / (2 * HALF), cx = w / 2 + ox;
        const Y = (d) => hy + K / d + oy, X = (wx, d) => cx + (wx + g.curve * d * d) * F / d;
        const haze = (d) => Math.pow(clamp((d - 20) / (DFAR - 20), 0, 1), 0.8);
        // the sky, the stars, the moon, the glow on the horizon, the city
        cv.gradientRect(0, 0, w, hy + 2, [[0, '#04060d'], [0.55, '#0f1834'], [1, '#2b2552']]);
        const wrap = (x) => ((x % SPAN) + SPAN) % SPAN;
        STARS.forEach((s) => { const x = wrap(s[0] - g.bg * 0.05); if (x < w) cv.fillRect(x, s[1] * (hy - 60), 2, 2, s[2] ? '#ffffffcc' : '#ffffff66'); });
        const mx = wrap(w * 0.72 - g.bg * 0.08), my = hy * 0.42;   // (under the player's top bar, over the city)
        if (mx < w + 80) { cv.circle(mx, my, 46, '#f3efe014'); cv.circle(mx, my, 22, '#eeeadb'); }
        cv.gradientRect(0, hy - 80, w, 80, [[0, '#1c69d400'], [1, '#1c69d450']]);
        [[FAR_B, 0.25, '#0d1430', '#ffd27a55'], [NEAR_B, 0.5, '#080c1c', '#ffd27a88']].forEach((L) => {
            const off = wrap(-g.bg * L[1]);
            L[0].forEach((b) => {
                for (const base of [off - SPAN, off]) {
                    const x = base + b.x;
                    if (x > w || x + b.w < 0) continue;
                    cv.fillRect(x, hy - b.h, b.w, b.h + 1, L[2]);
                    b.win.forEach((p) => cv.fillRect(x + p[0], hy - b.h + p[1], 3, 4, L[3]));
                }
            });
        });
        cv.gradientRect(0, hy, w, h - hy, [[0, '#1b1d3a'], [0.3, '#0c0f1d'], [1, '#06080e']]);
        // the road, far to near: asphalt, the kerbs, the lane dashes
        const near = Math.floor((g.dist + D0 * 0.9) / SEG), far = Math.ceil((g.dist + DFAR) / SEG);
        for (let n = far; n > near; n--) {
            const dA = Math.min(DFAR, n * SEG - g.dist), dB = Math.max(D0 * 0.9, (n - 1) * SEG - g.dist);
            if (dA <= dB) continue;
            const k = haze(dA), yA = Y(dA), yB = Y(dB);
            cv.quad([[X(-HALF, dA), yA], [X(HALF, dA), yA], [X(HALF, dB), yB], [X(-HALF, dB), yB]], mix(n % 2 ? ASPH : ASPH2, FOG, k));
            const kc = mix(KERB[((n % 3) + 3) % 3], FOG, k);
            cv.quad([[X(-HALF - 0.6, dA), yA], [X(-HALF, dA), yA], [X(-HALF, dB), yB], [X(-HALF - 0.6, dB), yB]], kc);
            cv.quad([[X(HALF, dA), yA], [X(HALF + 0.6, dA), yA], [X(HALF + 0.6, dB), yB], [X(HALF, dB), yB]], kc);
            if (((n % 4) + 4) % 4 < 2) {
                const dc = mix(DASH, FOG, k);
                for (let i = 1; i < LANES; i++) {
                    const lx = -HALF + i * LANE_W;
                    cv.quad([[X(lx - 0.08, dA), yA], [X(lx + 0.08, dA), yA], [X(lx + 0.08, dB), yB], [X(lx - 0.08, dB), yB]], dc);
                }
            }
        }
        // what stands on it, far to near: the lamp posts, the traffic, the rings, ours
        const things = [];
        for (let p = Math.ceil((g.dist + D0) / 40); p * 40 - g.dist < DFAR; p++) { const d = p * 40 - g.dist; things.push({ d, post: -1 }, { d, post: 1 }); }
        g.cars.forEach((c) => things.push({ d: c.z - g.dist, c, born: c.born }));
        g.rings.forEach((r) => things.push({ d: r.z - g.dist, r, born: r.born }));
        things.push({ d: DP, me: true });
        things.sort((a, b) => b.d - a.d);
        const lean = clamp(((g.lane - 1) * LANE_W - g.x) / LANE_W, -1, 1) * -0.07;
        things.forEach((it) => {
            const d = it.d;
            if (d < D0 * 0.7 || d > DFAR) return;
            const k = haze(d), sc = F / d, fade = Math.min(clamp((DFAR - d) / 18, 0, 1), it.born === undefined ? 1 : clamp((g.t - it.born) / 0.5, 0, 1));
            if (fade < 1) cv.alpha(fade);
            if (it.post) {
                const px = X(it.post * (HALF + 2.2), d), py = Y(d), top = py - 6 * sc, ax = px - it.post * 1.4 * sc;
                cv.line(px, py, px, top, Math.max(1, 0.16 * sc), mix(POLE, FOG, k));
                cv.line(px, top, ax, top, Math.max(1, 0.12 * sc), mix(POLE, FOG, k));
                cv.circle(ax, top + 0.1 * sc, 1.1 * sc, RGB(255, 207, 122, Math.round(50 * (1 - k))));
                cv.circle(ax, top + 0.1 * sc, 0.24 * sc, mix([255, 236, 196], FOG, k * 0.6));
            } else if (it.c) car(cv, X(it.c.x, d), Y(d), sc, it.c.body, it.c.body.map((v) => Math.min(255, v + 18)), k, false, 0);
            else if (it.r) {
                const rx = X(it.r.x, d), ry = Y(d) - 1.0 * sc, pr = 1 + 0.08 * Math.sin(g.t * 7);
                cv.circle(rx, ry, 0.75 * sc * pr, RGB(129, 196, 255, Math.round(40 * (1 - k))));
                cv.arc(rx, ry, 0.3 * sc * pr, 0.44 * sc * pr, 0, 360, mix([129, 196, 255], FOG, k));
                cv.arc(rx, ry, 0.22 * sc * pr, 0.3 * sc * pr, 0, 360, mix([28, 95, 160], FOG, k));
            } else {
                carX = X(g.x, d); carY = Y(d);
                const wob = g.mode === 'crash' ? Math.sin(g.t * 40) * 6 * g.shake : 0;
                car(cv, carX + wob, carY, sc, ME.body, ME.top, 0, true, lean * sc + wob * 0.5);
            }
            if (fade < 1) cv.alpha(1);
        });
        // the crash: sparks, a red flash; a ring taken: +100 rising
        g.sparks.forEach((s) => { const a = 1 - s.age / s.life; cv.circle(s.x, s.y, 3 + 3 * a, RGB(255, 190 + Math.round(60 * a), 80, Math.round(255 * a))); });
        g.pops.forEach((p) => { cv.alpha(1 - p.age / 0.9); cv.text('+100', p.x, p.y - p.age * 80, 34, '#81c4ff', { literal: true, font: 'bold', align: 'center' }); cv.alpha(1); });
        if (g.flash > 0) cv.fillRect(0, 0, w, h, RGB(230, 30, 40, Math.round(110 * g.flash)));
        hud(cv, w, h, left, opts);
    }
    function hud(cv, w, h, left, opts) {
        const B = { literal: true, font: 'bold' }, L = { literal: true };
        // bottom left: the speed and the score, under the M stripes
        if (g.mode !== 'attract') {
            const x = left + 28, y = h - 24 - 112, cw = 340;
            cv.roundRect(x, y, cw, 112, 18, '#000000b0');
            cv.fillRect(x + 20, y + 14, 22, 5, '#81c4ff'); cv.fillRect(x + 42, y + 14, 22, 5, '#1c5fa0'); cv.fillRect(x + 64, y + 14, 22, 5, '#e7222e');
            const kmh = String(Math.round(g.v * 3.6));
            cv.text(kmh, x + 20, y + 70, 48, '#ffffff', B);
            cv.text('км/ч', x + 28 + cv.textWidth(kmh, 48, B), y + 70, 22, '#aab4c8', L);
            cv.text('Счёт ' + num(g.score), x + cw - 20, y + 52, 24, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            cv.text('Рекорд ' + num(best), x + cw - 20, y + 88, 22, g.newBest ? '#81c4ff' : '#aab4c8', { literal: true, align: 'right' });
        }
        // the middle: before the first press, the invitation; after a crash, the score
        const mx = w / 2, my = h * 0.2;
        if (g.mode === 'attract') {
            cv.roundRect(mx - 330, my, 660, 128, 24, '#000000b8');
            cv.text('Пока видео грузится — прокатимся?', mx, my + 50, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            hint(cv, 'кнопки на руле или касание экрана', mx, my + 98, 24, '#c8d2e6');
            if (best) cv.text('Рекорд ' + num(best), mx, my + 160, 22, '#aab4c8', { literal: true, align: 'center' });
        } else if (g.mode === 'crash') {
            const t = now() - g.crashAt;
            cv.roundRect(mx - 300, my, 600, 156, 24, '#000000c8');
            cv.text('Авария!', mx, my + 52, 38, '#ff6b6b', { literal: true, font: 'bold', align: 'center' });
            cv.text('Счёт ' + num(g.score) + (g.newBest ? ' — новый рекорд!' : '   ·   рекорд ' + num(best)), mx, my + 92, 24, g.newBest ? '#81c4ff' : '#ffffff', { literal: true, align: 'center' });
            if (t >= AGAIN_MS) hint(cv, 'ещё заезд', mx, my + 132, 24, '#c8d2e6');
        }
        // bottom right: the video's progress
        const pct = clamp(opts.pct || 0, 0, 100), text = opts.text || '', pw = Math.max(300, cv.textWidth(text, 22, L) + 44), px = w - 24 - pw, py = h - 24 - 72;
        cv.roundRect(px, py, pw, 72, 18, '#000000b0');
        cv.text(text, px + 22, py + 32, 22, '#ffffff', L);
        cv.roundRect(px + 22, py + 48, pw - 44, 8, 4, '#ffffff2e');
        if (pct > 0) cv.roundRect(px + 22, py + 48, Math.max(8, (pw - 44) * pct / 100), 8, 4, opts.color || '#81c4ff');
    }

    // one frame: the time since the last one moves the world (at most 50 ms: a stall doesn't teleport the traffic)
    function draw(cv, w, h, opts) {
        const t = now();
        if (!g || t - lastT > GONE_MS) { bank(); g = fresh('attract'); lastT = t; }
        step(Math.min(0.05, Math.max(0, (t - lastT) / 1000)));
        lastT = t;
        scene(cv, w, h, opts || {});
    }
    return {
        draw, press, tap,
        best: () => best,
        state: () => (g ? { mode: g.mode, lane: g.lane, x: g.x, v: g.v, score: g.score, cars: g.cars.length, rings: g.rings.length, carX, carY } : null),
        // tests: a car right in front of ours, in its lane
        test: { peek: () => g, block: () => { if (g) g.cars.push({ x: (g.lane - 1) * LANE_W, z: g.dist + DP + CAR_L, body: BODIES[0], born: g.t }); } },
    };
};
