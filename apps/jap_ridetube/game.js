'use strict';
/**
 * game.js: the race shown while a video prepares, so the wait isn't a ring on black (0.7.13 "Night run"; 0.7.14 "Road
 * trip": six locations, forks that pick the next one, tunnels, bridges, exit ramps, hills, a G20 from behind, the M boost,
 * near misses). Only where the kit runs the screen (the GPU renderer: main.js drawFull). Shown however the car moves
 * (0.7.14): parked it plays (the steering wheel's rocker or a tap: main.js steer / onTouch); driving (opts.locked: main.js,
 * kit/parked's moving()) the autopilot drives it and nothing steers it - like every game of the kit, played only parked.
 *
 * The world, in stages: a location (LOCS: the night city, the Autobahn, the Alps, the coast, the canyon, neon) about a
 * kilometre long (the first 540 m) with its bends and hills (OutRun-like: 3 m slices drawn far to near, what stands on
 * them drawn between them), bridges over the road, an exit ramp on the right, billboards. Its end: a fork - a gantry with
 * both destinations, arrows on the road, the middle lane hatched to a crash cushion at the nose. The lane the car is in
 * there picks the branch (left: the left destination); the middle lane meets the cushion. The branch bends away from the
 * other one, gets its three lanes back and goes into a tunnel in a hill; out of it: the next location, its name over the
 * road (+500 in a run). The weather: rain in the city (one stage in two), snow in the Alps.
 *
 * The car: a G20 from behind (a new paint every run: Portimao Blue, Alpine White, ...): the L tail lights, the roundel,
 * the trapezoid tailpipes, the diffuser, the fin. Traffic: saloons, hatchbacks, SUVs, vans, coupes, in rows that always
 * leave a lane free; blue rings +100; the M boost (three stripes): 5 s faster, points doubled, cars in the way knocked
 * aside (+200); a late dodge past a car: +50 x the combo. The speed grows from 90 to 216 km/h in 44 s. A crash: a shake,
 * a red flash, sparks, the score; a press after 0.9 s goes on from there. Before the first press (and while driving) the
 * autopilot drives, the hint shows. The video ready, the player shows it at once: the run ends there, its score still
 * counted for the best (kept in o.file, {best}).
 *
 * Drawn in the caller's logical px (w x h, the current transform); time from o.now, randomness from o.rand (tests).
 * Colours computed per frame are numbers (0xRRGGBBAA): record.js keeps every colour string and every gradient it packs
 * (the skies are fixed gradients). Quads go through one reused array (no garbage per quad).
 * Node 8: no ?. or ??, no optional catch binding, no Array.prototype.flat.
 */
const fs = require('fs');

const LANES = 3, LANE_W = 3.6, HALF = LANES * LANE_W / 2, MIDL = LANE_W / 2;
const D0 = 2.6, DFAR = 150, SEG = 3, DP = 3.2;               // m: the near plane (the screen's foot), the far one, a slice, our rear
const CAR_W = 1.9, CAR_L = 4.4, HIT_AHEAD = 2.0, HIT_BEHIND = 3.0;   // m: a car in our lane hits from 2 m ahead of our rear to 3 m behind it
const V0 = 25, VMAX = 60, ACC = 0.8, VT = 12, CRUISE = 22;   // m/s: the start, the top, the gain a second, the traffic, the autopilot
const AGAIN_MS = 900;                                         // a crash: presses wait this long (a press meant for the lane doesn't restart)
const GONE_MS = 3000;                                         // not drawn this long: the next draw starts afresh (another video)
const BOOST_S = 5, BOOST_DV = 14;                             // the M boost: its seconds, its m/s more
// the fork, from its nose (u = z - zf, m): the gantry, the hatched middle lane, the cushion's half width; the branches part
// over F_LEN (each F_SEP aside) and get their lanes back over 50..150; the tunnel from T_IN, T_LEN long (multiples of SEG)
const F_SIGN = 171, F_GORE = 111, F_LEN = 201, F_SEP = 34, CUSH = 0.8;
const T_IN = 216, T_LEN = 171, T_W = HALF + 1.4, T_H = 6.2;
const X_TAPER = 120, X_LEN = 159, X_SEP = 26;                // an exit (right): its lane added before the nose, the ramp parting after
const SPAN = 2400;                                            // px: the backdrops' width (they repeat)
// the tunnel's hill: its outline [m sideways, m up], points at the mouth's sides (over the mouth it is filled to its top)
const HILL = [[-T_W - 95, 0], [-T_W - 48, 8], [-T_W - 20, 14.5], [-T_W, 17.5], [-2, 20], [T_W, 19.2], [T_W + 16, 15], [T_W + 44, 8.5], [T_W + 95, 0]];

const RGB = (r, g, b, a) => ((((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | ((a === undefined ? 255 : a) & 255)) >>> 0);
const mix = (c, d, k) => RGB(c[0] + (d[0] - c[0]) * k, c[1] + (d[1] - c[1]) * k, c[2] + (d[2] - c[2]) * k, c[3] === undefined ? 255 : c[3]);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const smooth2 = (t) => (t <= 0 || t >= 1 ? 0 : 6 - 12 * t);            // its second derivative
const sep = (u) => F_SEP * smooth(u / F_LEN);                           // a branch's shift from the trunk, u m past the nose
const grow = (u) => 2 * LANE_W * smooth((u - 50) / 100);                // the lanes it gets back
const wrap = (x) => ((x % SPAN) + SPAN) % SPAN;

// the locations: the sky (a fixed gradient), the haze (colour, strength), the ground (two shades: slices in pairs), the
// asphalt, the road's edges (kerb: the M colours; line; snow; neon), the lane lines, lit tail lights, guard rails, what
// stands by the road, the backdrop, the weather (kind, the chance for a stage), the tunnel's hill (rock, its top)
const LOCS = {
    city: { name: 'Ночной город', sky: [[0, '#04060d'], [0.55, '#0f1834'], [1, '#2b2552']], glow: [[0, '#1c69d400'], [1, '#1c69d450']],
        fog: [34, 36, 70], hz: 1, ground: [[26, 28, 50], [20, 22, 41]], asph: [[40, 43, 51], [35, 38, 46]], edge: 'kerb', line: [222, 226, 234],
        lit: true, rail: false, side: 'city', back: 'city', weather: ['rain', 0.5], rock: [44, 46, 60], cap: null },
    autobahn: { name: 'Автобан', sky: [[0, '#2c6cc2'], [0.7, '#8fc2ee'], [1, '#d9eefb']], fog: [200, 218, 234], hz: 0.8,
        ground: [[92, 146, 64], [82, 134, 58]], asph: [[96, 99, 105], [90, 93, 99]], edge: 'line', line: [244, 244, 244],
        lit: false, rail: true, side: 'forest', back: 'hills', sun: [0.26, 0.3, 26, '#fffbe6', '#fff4c83c'], rock: [104, 108, 100], cap: [86, 138, 60] },
    alps: { name: 'Альпы', sky: [[0, '#1b2754'], [0.6, '#5b5f98'], [1, '#f2a48c']], fog: [206, 206, 228], hz: 0.9,
        ground: [[228, 234, 244], [216, 224, 238]], asph: [[66, 70, 80], [60, 64, 74]], edge: 'snow', line: [236, 236, 236],
        lit: true, rail: true, side: 'snow', back: 'peaks', weather: ['snow', 1], rock: [96, 100, 118], cap: [240, 244, 252] },
    coast: { name: 'Побережье', sky: [[0, '#2b1c50'], [0.5, '#b4507a'], [0.85, '#ff8a5c'], [1, '#ffc97a']], fog: [244, 176, 140], hz: 0.9,
        ground: [[224, 198, 148], [214, 188, 140]], water: [[40, 96, 156], [35, 87, 145]], asph: [[70, 64, 72], [64, 58, 66]], edge: 'line',
        line: [246, 240, 226], lit: true, rail: false, side: 'palms', back: 'sea', rock: [150, 116, 90], cap: [92, 136, 70] },
    desert: { name: 'Каньон', sky: [[0, '#3a84c8'], [0.7, '#aad0e6'], [1, '#f4ddb2']], fog: [238, 216, 180], hz: 0.8,
        ground: [[216, 166, 106], [206, 156, 98]], asph: [[86, 82, 80], [80, 76, 74]], edge: 'line', line: [250, 214, 80],
        lit: false, rail: false, side: 'cactus', back: 'mesas', sun: [0.68, 0.22, 24, '#fffce6', '#fff0c846'], rock: [172, 100, 62], cap: null },
    neon: { name: 'Неон', sky: [[0, '#05010f'], [0.6, '#2a0845'], [1, '#7a1b6e']], glow: [[0, '#ff3fb000'], [1, '#ff3fb060']],
        fog: [60, 14, 80], hz: 1, ground: [[20, 7, 36], [15, 5, 28]], asph: [[28, 22, 40], [23, 18, 34]], edge: 'neon', line: [90, 240, 255],
        lit: true, rail: false, side: 'pylons', back: 'retro', rock: [34, 18, 58], cap: null },
};
const LOC_KEYS = Object.keys(LOCS);

const KERB = [[129, 196, 255], [28, 95, 160], [231, 34, 46]];   // the M stripes: light blue, dark blue, red
const BODIES = [[226, 228, 232], [28, 30, 36], [150, 158, 168], [170, 32, 30], [222, 170, 20], [40, 70, 60], [90, 30, 80], [60, 92, 150]];
// traffic: [kind, share, width m]
const KINDS = [['sedan', 0.42, 1.84], ['suv', 0.2, 1.96], ['hatch', 0.16, 1.76], ['van', 0.1, 2.0], ['sport', 0.12, 1.94]];
// [half width, the body's top, the boot's, the glass's, the roof's, the glass's half width at its foot, at its top, round lights]
const SHAPES = {
    sedan: [0.92, 0.68, 0.95, 1.31, 1.39, 0.75, 0.56, false],
    hatch: [0.88, 0.66, 0.9, 1.36, 1.44, 0.7, 0.56, false],
    suv: [0.98, 0.86, 1.16, 1.62, 1.72, 0.78, 0.66, false],
    sport: [0.97, 0.55, 0.72, 1.0, 1.08, 0.64, 0.42, true],
};
// ours: Portimao Blue, Alpine White, Black Sapphire, Toronto Red, Isle of Man Green, Sao Paulo Yellow, Brooklyn Grey
const PAINTS = [[28, 77, 170], [236, 237, 239], [24, 26, 32], [178, 26, 34], [14, 92, 74], [236, 184, 12], [138, 144, 150]];
const TYRE = [14, 14, 16], DARK = [20, 22, 27], GLASS = [18, 26, 42], PLATE = [228, 230, 232], TAIL = [255, 34, 40], POLE = [70, 76, 92];
const BOLD = { literal: true, font: 'bold' }, LIT = { literal: true };

// a small deterministic generator (the backdrops look the same each time), a hash (what stands by the road, by its slice)
function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function hash(n, s) {
    let x = Math.imul((n | 0) ^ (s | 0), 2654435761) >>> 0;
    x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; x ^= x >>> 13; x = Math.imul(x, 3266489917) >>> 0; x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
}
// the backdrops: [x, height px (, a snow cap)] along SPAN, the last point the first again (they repeat)
function backdrops() {
    const R = lcg(20261217);
    const blocks = (n, hMin, hMax) => {
        const out = []; let x = 0;
        for (let i = 0; i < n && x < SPAN; i++) {
            const w = 40 + R() * 90, h = hMin + R() * (hMax - hMin), win = [];
            for (let k = 0; k < 6; k++) if (R() < 0.7) win.push([6 + R() * (w - 14), 8 + R() * (h - 16)]);
            out.push({ x, w, h, win });
            x += w + R() * 18;
        }
        return out;
    };
    const peaks = (step, lo, hi) => {
        const pts = []; let x = 0, up = false;
        while (x < SPAN - step * 0.4) {
            const h = up ? hi * (0.62 + R() * 0.38) : lo + R() * (hi - lo) * 0.35;
            pts.push([x, h, up && h > hi * 0.72]);
            x += step * (0.6 + R() * 0.8); up = !up;
        }
        pts.push([SPAN, pts[0][1], false]);
        return pts;
    };
    const roll = (amp, base, f1, f2, ph) => {
        const pts = [];
        for (let x = 0; x <= SPAN; x += 48) pts.push([x, base + amp * (0.6 * Math.sin(2 * Math.PI * x / SPAN * f1 + ph) + 0.4 * Math.sin(2 * Math.PI * x / SPAN * f2 + ph * 2)), false]);
        return pts;
    };
    const mesas = (lo, hi) => {
        const pts = [[0, 3, false]]; let x = 60;
        while (x < SPAN - 360) {
            const w = 80 + R() * 220, h = lo + R() * (hi - lo);
            pts.push([x, 3, false], [x + 20, h, false], [x + 20 + w, h, false], [x + 40 + w, 3, false]);
            x += 40 + w + 40 + R() * 150;
        }
        pts.push([SPAN, 3, false]);
        return pts;
    };
    const isles = () => {
        const pts = [[0, 0, false]];
        [[300, 140, 18], [520, 90, 10], [1500, 220, 26], [1900, 120, 12]].forEach((b) => pts.push([b[0], 0, false], [b[0] + b[1] * 0.3, b[2], false], [b[0] + b[1] * 0.7, b[2] * 0.8, false], [b[0] + b[1], 0, false]));
        pts.push([SPAN, 0, false]);
        return pts;
    };
    return {
        city: { far: blocks(40, 30, 120), near: blocks(40, 18, 70) },
        hills: { far: roll(22, 64, 3, 7, 0.5), near: roll(16, 30, 2, 5, 2.1) },
        peaks: { far: peaks(120, 60, 170), near: peaks(86, 18, 74) },
        mesas: { far: mesas(40, 104), near: mesas(16, 50) },
        isles: isles(),
        retro: peaks(70, 14, 110),
        clouds: Array.from({ length: 8 }, () => ({ x: R() * SPAN, y: 0.14 + R() * 0.4, w: 50 + R() * 90 })),
        stars: Array.from({ length: 46 }, () => [R() * SPAN, R() * 0.8, R() < 0.3]),
    };
}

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

    const BK = backdrops();
    let g = null, lastT = 0, carX = 0, carY = 0;
    // this frame's view, the road's boundaries (distance, sideways offset, elevation, px a metre, y), a reused quad
    const V = { w: 0, h: 0, hy: 0, F: 1, K: 1, cx: 0 };
    const B = { n: 0, d: new Float64Array(64), o: new Float64Array(64), e: new Float64Array(64), s: new Float64Array(64), y: new Float64Array(64) };
    const QP = [[0, 0], [0, 0], [0, 0], [0, 0]];
    function q4(cv, x1, y1, x2, y2, x3, y3, x4, y4, c) {
        QP[0][0] = x1; QP[0][1] = y1; QP[1][0] = x2; QP[1][1] = y2; QP[2][0] = x3; QP[2][1] = y3; QP[3][0] = x4; QP[3][1] = y4;
        cv.quad(QP, c);
    }
    const px = (wx, j) => V.cx + (wx + B.o[j]) * B.s[j];
    // a band on the road: la..ra (m, sideways) at the far boundary j+1, lb..rb at the near one j
    // (its far edge 0.6 px further: over the seam with the slice behind it)
    function band(cv, j, la, ra, lb, rb, c) { const ya = B.y[j + 1] - 0.6; q4(cv, px(la, j + 1), ya, px(ra, j + 1), ya, px(rb, j), B.y[j], px(lb, j), B.y[j], c); }
    // the road's offset (AO) and elevation (AE) d m ahead, between its boundaries; a point on it (PX, PY)
    let AO = 0, AE = 0, PX = 0, PY = 0;
    function at(d) {
        let j = 0;
        if (d > B.d[1]) j = Math.min(B.n - 2, 1 + Math.floor((d - B.d[1]) / SEG));
        const d0 = B.d[j], d1 = B.d[j + 1], t = clamp((d - d0) / (d1 - d0), 0, 1);
        AO = B.o[j] + (B.o[j + 1] - B.o[j]) * t; AE = B.e[j] + (B.e[j + 1] - B.e[j]) * t;
    }
    function pt(wx, d) { at(d); PY = V.hy + (V.K - AE * V.F) / d; PX = V.cx + (wx + AO) * V.F / d; }
    const haze = (d, L) => Math.pow(clamp((d - 20) / (DFAR - 20), 0, 1), 0.8) * L.hz;

    /* ---------- the course: stages ---------- */
    function mkStage(k, z0, body, loc) {
        const len = k === 0 ? 540 : 840 + rnd() * 300, zf = Math.round((body + len) / SEG) * SEG;
        const others = LOC_KEYS.filter((x) => x !== loc), a = Math.floor(rnd() * others.length);
        let b = Math.floor(rnd() * (others.length - 1)); if (b >= a) b++;
        const st = { k, loc, z0, body, zf, dests: [others[a], others[b]], side: 0, pick: rnd() < 0.5 ? 0 : 2, T0: zf + T_IN, T1: zf + T_IN + T_LEN,
            secs: [], bridges: [], exit: -1e9, bills: [], seed: Math.floor(rnd() * 1e9), weather: null, greeted: k === 0 };
        const L = LOCS[loc];
        if (L.weather && rnd() < L.weather[1]) st.weather = L.weather[0];
        // the bends and the hills: from the start (out of the tunnel) to 280 m before the nose
        let z = body + (k ? 30 : 90);
        while (z < zf - 330) {
            const n = Math.min(zf - 280 - z, 140 + rnd() * 220);
            const bend = rnd() < 0.25 ? 0 : (rnd() < 0.5 ? -1 : 1) * (0.0016 + rnd() * 0.003);
            const hill = rnd() < 0.4 ? 0 : (rnd() < 0.55 ? 1 : -1) * (3 + rnd() * 7);
            st.secs.push({ z0: z, z1: z + n, k: bend, a: hill });
            z += n + rnd() * 40;
        }
        // an exit on the right (its nose), bridges away from it, two billboards
        if (len > 700) st.exit = Math.round((body + 280 + rnd() * (len - 650)) / SEG) * SEG;
        for (let i = 0; i < 6 && st.bridges.length < 2; i++) {
            const bz = Math.round((body + 90 + rnd() * (len - 420)) / SEG) * SEG;
            if (bz > zf - 330 || Math.abs(bz - st.exit) < 200 || st.bridges.some((q) => Math.abs(q - bz) < 160)) continue;
            st.bridges.push(bz);
        }
        for (let i = 0; i < 2; i++) st.bills.push({ z: Math.round((body + 60 + rnd() * (len - 400)) / SEG) * SEG, side: rnd() < 0.5 ? -1 : 1, what: Math.floor(rnd() * 3) });
        return st;
    }
    function stageAt(z) { const s = g.stages; for (let i = s.length - 1; i > 0; i--) if (z >= s[i].z0) return s[i]; return s[0]; }
    function tunnelAt(z) { const s = g.stages; for (let i = 0; i < s.length; i++) if (s[i].side && z >= s[i].T0 && z < s[i].T1) return s[i]; return null; }
    function sec(st, z) { const a = st.secs; for (let i = 0; i < a.length; i++) if (z >= a[i].z0 && z < a[i].z1) return a[i]; return null; }
    // the curvature at z (1/m): its bend; past a fork's nose the branch taken bends away from the other (an S)
    function curveAt(z) {
        const st = stageAt(z), s = sec(st, z), u = z - st.zf;
        let k = s ? s.k * Math.sin(Math.PI * (z - s.z0) / (s.z1 - s.z0)) : 0;
        if (st.side && u > 0 && u < F_LEN) k += st.side * F_SEP / (F_LEN * F_LEN) * smooth2(u / F_LEN);
        return k;
    }
    function elevAt(z) { const st = stageAt(z), s = sec(st, z); return s && s.a ? s.a * (1 - Math.cos(2 * Math.PI * (z - s.z0) / (s.z1 - s.z0))) / 2 : 0; }

    // the road's pieces at z, in our frame: the main road; the two branches before the choice; ours and the other after
    // it; the exit's added lane, its ramp. span(): the edges (SP[0], SP[1]) and the shift of the piece's lane lines (SP[2])
    const MAIN = 0, BL = 1, BR = 2, OUR = 3, ALT = 4, EXT = 5, RAMP = 6;
    const SP = [0, 0, 0], KS = [];
    function span(kind, z, st) {
        const u = z - st.zf, s = sep(u), wd = grow(u);
        SP[2] = 0;
        if (kind === BL) { SP[0] = -HALF - s; SP[1] = -MIDL - s + wd; SP[2] = -s; }
        else if (kind === BR) { SP[0] = MIDL + s - wd; SP[1] = HALF + s; SP[2] = s; }
        else if (kind === OUR) { if (st.side < 0) { SP[0] = -HALF; SP[1] = -MIDL + wd; } else { SP[0] = MIDL - wd; SP[1] = HALF; } }
        else if (kind === ALT) {
            if (st.side < 0) { SP[0] = MIDL + 2 * s - wd; SP[1] = HALF + 2 * s; SP[2] = 2 * s; } else { SP[0] = -HALF - 2 * s; SP[1] = -MIDL - 2 * s + wd; SP[2] = -2 * s; }
        } else if (kind === EXT) { SP[0] = HALF; SP[1] = HALF + LANE_W * smooth((z - st.exit + X_TAPER) / 60); }
        else if (kind === RAMP) { const s2 = X_SEP * smooth((z - st.exit) / X_LEN); SP[0] = HALF + s2; SP[1] = HALF + LANE_W + s2; }
        else { SP[0] = -HALF; SP[1] = HALF; }
        return SP;
    }
    function kinds(z, st) {
        KS.length = 0;
        const u = z - st.zf, u2 = z - st.exit;
        if (u > 0 && u < T_IN) { if (st.side) KS.push(OUR, ALT); else KS.push(BL, BR); }
        else {
            KS.push(MAIN);
            if (u2 > -X_TAPER && u2 < 0) KS.push(EXT); else if (u2 > 0 && u2 < X_LEN) KS.push(RAMP);
        }
        return KS;
    }
    // a lane ours at z: all three, but on a branch only those it has got back
    function laneOk(lane, z) {
        if (lane < 0 || lane >= LANES) return false;
        const st = stageAt(z), u = z - st.zf;
        if (!st.side || !(u > 0 && u < T_IN)) return true;
        span(OUR, z, st);
        const x = (lane - 1) * LANE_W;
        return x - 1.2 >= SP[0] - 0.01 && x + 1.2 <= SP[1] + 0.01;
    }
    const quiet = (z) => { const st = stageAt(z), u = z - st.zf; return u > -240 && u < 160; };   // a fork near: no traffic

    /* ---------- the game ---------- */
    function fresh() {
        g = { mode: 'demo', t: 0, x: 0, lane: 1, v: CRUISE, vb: 0, dist: 0, pts: 0, bonus: 0, coins: 0, score: 0, newBest: false,
            cars: [], items: [], pops: [], sparks: [], rowIn: 1.0, banked: 0, bg: 0, crashAt: 0, flash: 0, shake: 0, why: '',
            boost: 0, boostAt: -99, combo: 0, nmAt: -99, moveAt: -99, autoAt: 0, banner: null, paint: Math.floor(rnd() * PAINTS.length), wx: null, stages: [] };
        g.stages.push(mkStage(0, -1e9, 0, LOC_KEYS[Math.floor(rnd() * LOC_KEYS.length)]));
    }
    // a run from where the car is: the score afresh, the next paint; cars just ahead go (the one hit drives on slower)
    function start() {
        g.mode = 'run'; g.pts = 0; g.bonus = 0; g.coins = 0; g.score = 0; g.newBest = false; g.banked = g.t; g.combo = 0;
        g.boost = 0; g.vb = 0; g.v = V0; g.paint = (g.paint + 1) % PAINTS.length; g.rowIn = 0.8;
        g.cars.forEach((c) => { if (c.z - g.dist < 30 && !c.gone) c.gone = g.t; });
    }
    // dir: -1 a lane left, 1 right; the first press starts a run, one after a crash (past AGAIN_MS) another
    function press(dir) {
        if (!g) return false;
        if (g.mode === 'crash') { if (now() - g.crashAt < AGAIN_MS) return true; start(); }
        else if (g.mode === 'demo') start();
        const to = g.lane + (dir < 0 ? -1 : 1);
        if (laneOk(to, g.dist + DP)) { g.lane = to; g.moveAt = g.t; }
        return true;
    }
    // a tap at x (the caller's px): the lane on that side of the car
    const tap = (x) => press(x < carX ? -1 : 1);

    function pop(text, col, size, life) { g.pops.push({ x: carX, y: carY - 170, text, col, size: size || 34, age: 0, life: life || 0.9 }); }
    function sparks(x, y, n) {
        for (let i = 0; i < n; i++) {
            const a = -Math.PI * (0.15 + rnd() * 0.7), sp = 160 + rnd() * 320;
            g.sparks.push({ x: x + (rnd() - 0.5) * 60, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0.5 + rnd() * 0.5, age: 0 });
        }
    }
    function pickKind() { let r = rnd(); for (const k of KINDS) { if ((r -= k[1]) < 0) return k; } return KINDS[0]; }
    function spawn() {
        // a row shows about 5 s before it reaches ours (the far plane at the top speed), fading in
        const close = Math.max(1, g.v + g.vb - VT), z = g.dist + clamp(close * 5, 60, DFAR - 2);
        g.rowIn = Math.max(24, close * 1.05) * (1 + rnd() * 0.4) / close;   // the next: far enough to change two lanes
        if (quiet(z) || quiet(z + 30)) return;
        const two = rnd() < Math.min(0.62, 0.28 + (g.v - V0) / 70);
        const order = [0, 1, 2].sort(() => rnd() - 0.5), nb = two ? 2 : 1, free = order.slice(nb);
        order.slice(0, nb).forEach((ln) => {
            const kd = pickKind(), body = BODIES[Math.floor(rnd() * BODIES.length)];
            g.cars.push({ x: (ln - 1) * LANE_W, z: z + rnd() * 2.5, kind: kd[0], w: kd[2], body, top: body.map((v) => Math.min(255, v + 18)), born: g.t });
        });
        const fl = free[Math.floor(rnd() * free.length)];
        if (g.mode === 'run' && g.boost <= 0 && g.t - g.boostAt > 14 && rnd() < 0.14) { g.boostAt = g.t; g.items.push({ boost: true, x: (fl - 1) * LANE_W, z: z + 1, born: g.t }); }
        else if (rnd() < 0.45) g.items.push({ x: (fl - 1) * LANE_W, z: z + 1, born: g.t });
    }
    function crash(cushion) {
        g.mode = 'crash'; g.crashAt = now(); g.flash = 1; g.shake = 1; g.why = cushion ? 'В отбойник!' : 'Авария!';
        g.v = Math.min(g.v, VT * 0.7); g.vb = 0; g.boost = 0;   // stopped by what it hit (a car drives on away from ours)
        sparks(carX, carY - 70, 18);
        bank();
    }
    function smash(c) {   // the boost: knocked aside
        c.hit = true; c.vx = (c.x >= g.x ? 1 : -1) * (9 + rnd() * 6);
        g.bonus += 200; pop('+200', '#ffd27a'); sparks(carX, carY - 90, 10); g.shake = Math.max(g.shake, 0.4);
    }
    function commit(st, side) {   // the branch taken: the next location's stage
        st.side = side;
        g.stages.push(mkStage(st.k + 1, st.T0, st.T1, st.dests[side < 0 ? 0 : 1]));
    }
    // the autopilot (before the first press, driving): the fork's side early, away from a car ahead
    function pilot() {
        if (g.t - g.autoAt < 0.3) return;
        const st = stageAt(g.dist), toF = st.side ? -1 : st.zf - g.dist;
        const busy = (ln, a, b) => g.cars.some((c) => !c.gone && !c.hit && Math.abs(c.x - (ln - 1) * LANE_W) < 1.7 && c.z - g.dist > a && c.z - g.dist < b);
        const want = toF > 0 && toF < 280 ? st.pick : g.lane;
        if (want === g.lane && !busy(g.lane, DP - 2, DP + 30)) return;
        const cand = want !== g.lane ? [g.lane + (want > g.lane ? 1 : -1)] : (rnd() < 0.5 ? [g.lane - 1, g.lane + 1] : [g.lane + 1, g.lane - 1]);
        for (const ln of cand) if (laneOk(ln, g.dist + DP) && !busy(ln, DP - 4, DP + 22)) { g.lane = ln; g.autoAt = g.t; return; }
    }
    function step(dt, locked) {
        const t = g.t += dt;
        if (locked && g.mode !== 'demo') { bank(); g.mode = 'demo'; g.boost = 0; }   // driving: the autopilot takes it, the run ends
        if (g.mode === 'run') g.v = Math.min(VMAX, g.v + ACC * dt);
        else if (g.mode === 'crash') g.v = Math.max(0, g.v - 50 * dt);
        else g.v += (CRUISE - g.v) * Math.min(1, dt * 2);
        g.boost = Math.max(0, g.boost - dt);
        g.vb += ((g.boost > 0 ? BOOST_DV : 0) - g.vb) * Math.min(1, dt * (g.boost > 0 ? 4 : 1.5));
        const v = g.v + g.vb;
        g.bg += curveAt(g.dist) * v * dt * 450;
        g.dist += v * dt;
        if (g.mode === 'run') g.pts += v * dt * (g.boost > 0 ? 2 : 1);
        if (g.mode !== 'crash') g.x += ((g.lane - 1) * LANE_W - g.x) * Math.min(1, dt * 12);
        if (g.mode === 'demo') pilot();
        // the fork's nose: the lane taken picks the branch; the middle one meets the cushion
        const st = stageAt(g.dist);
        if (!st.side && st.zf - g.dist < DP + HIT_AHEAD) {
            let side = g.x < 0 ? -1 : 1;
            if (Math.abs(g.x) < CUSH + CAR_W / 2 - 0.15) {
                if (g.mode === 'run') { crash(true); side = g.x <= 0 ? -1 : 1; } else side = st.pick === 0 ? -1 : 1;
                g.lane = side < 0 ? 0 : 2; g.x = (g.lane - 1) * LANE_W;    // (under the flash: on a branch)
            }
            commit(st, side);
        }
        // traffic: out of the hatched lane before a fork, gone at its nose; knocked cars fly aside
        g.cars.forEach((c) => {
            if (c.hit) { c.x += c.vx * dt; c.z += (VT + 6) * dt; return; }
            c.z += VT * dt;
            const cs = stageAt(c.z), cu = c.z - cs.zf;
            if (!cs.side && cu > -F_GORE - 30 && cu < 0 && Math.abs(c.x) < 1 && c.tx === undefined) c.tx = (rnd() < 0.5 ? -1 : 1) * LANE_W;
            if (c.tx !== undefined) c.x += (c.tx - c.x) * Math.min(1, dt * 1.5);
            if (cu > -10 && cu < T_IN && !c.gone) c.gone = t;
        });
        g.cars = g.cars.filter((c) => c.z - g.dist > -8 && !(c.hit && Math.abs(c.x) > 30) && !(c.gone && t - c.gone > 0.5));
        g.items.forEach((r) => { r.z += VT * dt; });
        g.items = g.items.filter((r) => !r.taken && r.z - g.dist > 0);
        if (g.mode !== 'crash' && (g.rowIn -= dt) <= 0) spawn();
        if (g.mode === 'run') {
            for (const c of g.cars) {
                if (c.hit || c.gone) continue;
                // (as it looks: the camera is high, so a car whose rear is 2 m past ours already touches its roof)
                const d = c.z - g.dist, dx = Math.abs(c.x - g.x), reach = (CAR_W + c.w) / 2 - 0.25;
                if (d < DP + HIT_AHEAD && d > DP - HIT_BEHIND && dx < reach) { if (g.boost > 0) smash(c); else { crash(false); break; } }
                else if (!c.nm && d < DP && d > DP - HIT_BEHIND && dx < LANE_W * 1.35 && t - g.moveAt < 0.8) {   // a late dodge
                    c.nm = true; g.combo = t - g.nmAt < 4 ? Math.min(5, g.combo + 1) : 1; g.nmAt = t;
                    g.bonus += 50 * g.combo; pop('+' + 50 * g.combo, '#ffd27a', 30);
                }
            }
        }
        if (g.mode === 'run') {
            for (const r of g.items) {
                const d = r.z - g.dist;
                if (d < DP + HIT_AHEAD + 0.5 && d > DP - 1 && Math.abs(r.x - g.x) < 1.5) {
                    r.taken = true;
                    if (r.boost) { g.boost = BOOST_S; pop('M-режим!', '#81c4ff', 40, 1.2); } else { g.coins++; g.bonus += 100; pop('+100', '#81c4ff'); }
                }
            }
            g.score = Math.floor(g.pts) + g.bonus;
            if (g.score > best) { best = g.score; g.newBest = true; }
            if (g.newBest && t - g.banked > 5) { g.banked = t; bank(); }   // (the app may be closed with the video ready)
        }
        // a new location reached (out of the tunnel): its name; +500 in a run
        const cur = stageAt(g.dist);
        if (!cur.greeted && g.dist >= cur.body - 30) {
            cur.greeted = true; g.banner = { text: LOCS[cur.loc].name, t };
            if (g.mode === 'run') { g.bonus += 500; pop('+500', '#ffffff', 36, 1.2); }
        }
        while (g.stages.length > 1 && g.stages[0].T1 < g.dist - 10) g.stages.shift();
        g.flash = Math.max(0, g.flash - dt * 2.2);
        g.shake = Math.max(0, g.shake - dt * 2.5);
        g.pops.forEach((p) => { p.age += dt; });
        g.pops = g.pops.filter((p) => p.age < p.life);
        g.sparks.forEach((s) => { s.age += dt; s.x += s.vx * dt; s.y += s.vy * dt; s.vy += 900 * dt; });
        g.sparks = g.sparks.filter((s) => s.age < s.life);
    }

    /* ---------- drawing: the road ---------- */
    // the boundaries from the near plane to the far one (on the 3 m grid): their offset (the bends integrated from ours,
    // heading along the road here), their elevation, px a metre, y
    function project() {
        const nNear = Math.floor((g.dist + D0 * 0.9) / SEG) + 1, nFar = Math.ceil((g.dist + DFAR) / SEG);
        let n = 0;
        B.d[n++] = D0 * 0.9;
        for (let q = nNear; q < nFar && n < 62; q++) B.d[n++] = q * SEG - g.dist;
        B.d[n++] = DFAR;
        B.n = n;
        let off = 0, slope = 0, dp = 0;
        const e0 = elevAt(g.dist);
        for (let j = 0; j < n; j++) {
            const d = B.d[j], dd = d - dp;
            slope += curveAt(g.dist + (d + dp) / 2) * dd;
            off += slope * dd;
            B.o[j] = off; B.e[j] = elevAt(g.dist + d) - e0;
            B.s[j] = V.F / d; B.y[j] = V.hy + (V.K - B.e[j] * V.F) / d;
            dp = d;
        }
    }
    const sunX = (f, w) => wrap(w * f - g.bg * 0.06);
    // the slice between the boundaries j+1 (far) and j: the ground, the road's pieces (or the tunnel)
    function slice(cv, j) {
        const A = j + 1, dA = B.d[A], dB = B.d[j], yA = B.y[A], yB = B.y[j];
        if (yB <= yA + 0.05) return;                                        // behind a crest: faces away
        const zA = g.dist + dA, zB = g.dist + dB, zm = (zA + zB) / 2, n = Math.floor(zm / SEG);
        if (tunnelAt(zm)) return tunnelSlice(cv, j, n);
        const st = stageAt(zm), L = LOCS[st.loc], k = haze(dA, L), w = V.w;
        // the ground; the coast: the sea beyond a beach on the left, the sun's glint on it; neon: its grid
        const gcol = mix(L.ground[(n >> 1) & 1], L.fog, k);
        const wa = L.water ? px(-HALF - 22, A) : -1, wb = L.water ? px(-HALF - 22, j) : -1;
        if (wa > 0 || wb > 0) {
            const a = Math.max(wa, -40), b = Math.max(wb, -40);
            q4(cv, -40, yA - 0.6, a, yA - 0.6, b, yB, -40, yB, mix(L.water[(n >> 1) & 1], L.fog, k * 0.8));
            q4(cv, a, yA - 0.6, w + 40, yA - 0.6, w + 40, yB, b, yB, gcol);
            const gx = sunX(0.3, w);
            if (gx < Math.min(a, b)) { const gw = 14 + (yB - V.hy) * 0.5; cv.fillRect(gx - gw / 2, yA, gw, yB - yA, RGB(255, 214, 150, Math.round(110 * (1 - k)))); }
        } else cv.fillRect(0, yA - 0.6, w, yB - yA + 0.6, gcol);
        if (L.edge === 'neon' && n % 3 === 0) cv.fillRect(0, yA, w, Math.max(1, 0.08 * B.s[A]), mix([255, 60, 200], L.fog, k * 0.6));
        const ks = kinds(zm, st), ext = ks.indexOf(EXT) >= 0;
        for (let i = 0; i < ks.length; i++) piece(cv, j, ks[i], st, L, k, n, zA, zB, zm, ext);
    }
    function piece(cv, j, kind, st, L, k, n, zA, zB, zm, ext) {
        span(kind, zA, st); const la = SP[0], ra = SP[1], ha = SP[2];
        span(kind, zB, st); const lb = SP[0], rb = SP[1], hb = SP[2];
        if (ra - la < 0.05 && rb - lb < 0.05) return;
        band(cv, j, la, ra, lb, rb, mix(L.asph[n & 1], L.fog, k));
        const lc = mix(L.line, L.fog, k);
        if (kind >= ALT) {   // another road (the other branch, the exit's lane, its ramp): its edge lines
            if (kind !== EXT) band(cv, j, la + 0.1, la + 0.25, lb + 0.1, lb + 0.25, lc);
            band(cv, j, ra - 0.25, ra - 0.1, rb - 0.25, rb - 0.1, lc);
            return;
        }
        // ours: its edges, guard rails, lane lines, the hatched lane before a fork
        edge(cv, j, la, lb, -1, L, k, n, false);
        edge(cv, j, ra, rb, 1, L, k, n, kind === MAIN && ext);
        const u = zm - st.zf, solid = kind === MAIN && u > -F_GORE - 40 && u < 0;
        if (solid || (n & 3) < 2) {
            const c = L.edge === 'neon' ? mix([90, 240, 255], L.fog, k) : lc;
            for (let q = -1; q <= 1; q += 2) {
                const xa = q * MIDL + ha, xb = q * MIDL + hb;
                if (xa > la + 0.8 && xa < ra - 0.8 && xb > lb + 0.8 && xb < rb - 0.8) band(cv, j, xa - 0.08, xa + 0.08, xb - 0.08, xb + 0.08, c);
            }
        }
        if (kind === MAIN && u > -F_GORE && u < 0) {
            const ga = MIDL * clamp(1 + (zA - st.zf) / F_GORE, 0, 1), gb = MIDL * clamp(1 + (zB - st.zf) / F_GORE, 0, 1);
            if (n & 1) band(cv, j, -ga, ga, -gb, gb, mix(L.edge === 'snow' ? [150, 154, 164] : [176, 176, 172], L.fog, k));
            band(cv, j, -ga - 0.08, -ga + 0.08, -gb - 0.08, -gb + 0.08, lc);
            band(cv, j, ga - 0.08, ga + 0.08, gb - 0.08, gb + 0.08, lc);
        }
    }
    // a side of our road at la (far) .. lb (near), s: -1 left, 1 right; broken: the exit's lane beyond it (a broken line)
    function edge(cv, j, la, lb, s, L, k, n, broken) {
        const lc = mix(L.line, L.fog, k);
        if (broken) { if ((n & 3) < 2) band(cv, j, la - 0.12, la + 0.12, lb - 0.12, lb + 0.12, lc); return; }
        if (L.edge === 'kerb') {
            const c = mix(KERB[n % 3], L.fog, k);
            if (s < 0) band(cv, j, la - 0.6, la, lb - 0.6, lb, c); else band(cv, j, la, la + 0.6, lb, lb + 0.6, c);
        } else if (L.edge === 'neon') {
            const c = s < 0 ? [60, 230, 255] : [255, 70, 200], gl = RGB(c[0], c[1], c[2], Math.round(56 * (1 - k)));
            band(cv, j, la - 0.5, la + 0.5, lb - 0.5, lb + 0.5, gl);
            band(cv, j, la - 0.1, la + 0.1, lb - 0.1, lb + 0.1, mix(c, L.fog, k * 0.5));
        } else {
            if (L.edge === 'snow') {
                const c = mix([242, 246, 252], L.fog, k * 0.6);
                if (s < 0) band(cv, j, la - 1.7, la - 0.05, lb - 1.7, lb - 0.05, c); else band(cv, j, la + 0.05, la + 1.7, lb + 0.05, lb + 1.7, c);
            }
            if (s < 0) band(cv, j, la + 0.15, la + 0.32, lb + 0.15, lb + 0.32, lc); else band(cv, j, la - 0.32, la - 0.15, lb - 0.32, lb - 0.15, lc);
        }
        if (L.rail) rail(cv, j, la + s * 0.6, lb + s * 0.6, L, k, n);
    }
    function rail(cv, j, xa, xb, L, k, n) {
        const A = j + 1, sA = B.s[A], sB = B.s[j], yA = B.y[A], yB = B.y[j], pa = px(xa, A), pb = px(xb, j);
        q4(cv, pa, yA - 0.82 * sA, pb, yB - 0.82 * sB, pb, yB - 0.52 * sB, pa, yA - 0.52 * sA, mix(n & 1 ? [178, 184, 192] : [160, 166, 176], L.fog, k));
        if ((n & 1) === 0 && B.d[j] < 50) cv.line(pb, yB, pb, yB - 0.6 * sB, Math.max(1, 0.1 * sB), mix([90, 94, 102], L.fog, k));
    }
    // a slice of a tunnel: its walls (an orange band, lamps under the ceiling), the ceiling, the walkways, the road
    function tunnelSlice(cv, j, n) {
        const A = j + 1, kt = Math.pow(clamp(B.d[A] / 130, 0, 1), 0.8) * 0.85, D = [16, 15, 14];
        const yA = B.y[A], yB = B.y[j], sA = B.s[A], sB = B.s[j], tA = yA - T_H * sA, tB = yB - T_H * sB;
        const lA = px(-T_W, A), lB = px(-T_W, j), rA = px(T_W, A), rB = px(T_W, j);
        const wall = mix(n & 1 ? [178, 170, 150] : [166, 158, 138], D, kt), band2 = mix([226, 150, 40], D, kt);
        q4(cv, lA, yA, lA, tA, lB, tB, lB, yB, wall);
        q4(cv, rA, yA, rA, tA, rB, tB, rB, yB, wall);
        q4(cv, lA, tA, rA, tA, rB, tB, lB, tB, mix([60, 58, 56], D, kt));
        q4(cv, lA, yA - 1.25 * sA, lA, yA - 1.0 * sA, lB, yB - 1.0 * sB, lB, yB - 1.25 * sB, band2);
        q4(cv, rA, yA - 1.25 * sA, rA, yA - 1.0 * sA, rB, yB - 1.0 * sB, rB, yB - 1.25 * sB, band2);
        const walk = mix([118, 116, 110], D, kt);
        band(cv, j, -T_W, -HALF, -T_W, -HALF, walk); band(cv, j, HALF, T_W, HALF, T_W, walk);
        band(cv, j, -HALF, HALF, -HALF, HALF, mix(n & 1 ? [52, 52, 56] : [47, 47, 51], D, kt));
        if ((n & 3) < 2) { const c = mix([220, 220, 220], D, kt); band(cv, j, -MIDL - 0.08, -MIDL + 0.08, -MIDL - 0.08, -MIDL + 0.08, c); band(cv, j, MIDL - 0.08, MIDL + 0.08, MIDL - 0.08, MIDL + 0.08, c); }
        if (n % 4 === 0) {
            const lc = mix([255, 226, 170], D, kt * 0.5), y = tB + 0.12 * sB, gw = RGB(255, 206, 130, Math.round(44 * (1 - kt)));
            [px(-T_W + 0.9, j), px(T_W - 0.9, j)].forEach((x) => { cv.circle(x, y, 1.1 * sB, gw); cv.fillRect(x - 0.35 * sB, y, 0.7 * sB, Math.max(1, 0.12 * sB), lc); });
        }
    }

    /* ---------- drawing: what stands on the road and by it ---------- */
    function gather(out) {
        g.cars.forEach((c) => { const d = c.z - g.dist; if (d > D0 * 0.7 && d < DFAR) out.push({ d, car: c }); });
        g.items.forEach((r) => { const d = r.z - g.dist; if (d > D0 && d < DFAR) out.push({ d, item: r }); });
        g.stages.forEach((st) => {
            const add = (z, what, x, v) => { const d = z - g.dist; if (d > D0 * 0.8 && d < DFAR) out.push({ d, what, st, x: x || 0, v: v || 0 }); };
            st.bridges.forEach((z) => add(z, 'bridge'));
            st.bills.forEach((b) => add(b.z, 'bill', b.side, b.what));
            if (st.exit > 0) { add(st.exit - 140, 'exitsign'); add(st.exit, 'nose'); }
            add(st.zf - F_SIGN, 'gantry'); add(st.zf - 130, 'arrows'); add(st.zf - 70, 'arrows'); add(st.zf, 'cushion');
            if (st.side) add(st.T0, 'portal');
        });
        const n0 = Math.floor((g.dist + D0) / SEG) + 1, n1 = Math.floor((g.dist + DFAR - 1) / SEG);
        for (let n = n0; n <= n1; n++) roadside(n, out);
    }
    // what stands by the road at slice n (the same each time: a hash of the slice and the stage)
    function roadside(n, out) {
        const z = n * SEG, st = stageAt(z), u = z - st.zf, d = z - g.dist;
        if (tunnelAt(z) || (u > -70 && u < T_IN) || st.bridges.some((b) => Math.abs(b - z) < 8)) return;
        const L = LOCS[st.loc], exitR = st.exit > 0 && z > st.exit - X_TAPER - 6 && z < st.exit + X_LEN;
        for (let s = -1; s <= 1; s += 2) {
            if (s > 0 && exitR) continue;
            const h1 = hash(n * 2 + (s > 0 ? 1 : 0), st.seed), h2 = hash(n * 7 + (s > 0 ? 3 : 5), st.seed + 1);
            let what = null, x = 0;
            switch (L.side) {
            case 'city': if (n % 13 === 0) { what = 'lamp'; x = HALF + 2.2; } break;
            case 'forest': if (n % 8 === 0) { what = 'post'; x = HALF + 1.1; } else if (h1 < 0.3) { what = h2 < 0.5 ? 'pine' : 'tree'; x = HALF + 3 + h2 * 16; } break;
            case 'snow': if (n % 8 === 0) { what = 'post'; x = HALF + 1.9; } else if (h1 < 0.32) { what = 'spine'; x = HALF + 3.2 + h2 * 16; } else if (h1 < 0.37) { what = 'rock'; x = HALF + 2.6 + h2 * 6; } break;
            case 'palms': if (s > 0 && n % 13 === 0) { what = 'lamp'; x = HALF + 2.2; } else if (h1 < (s > 0 ? 0.26 : 0.16)) { what = 'palm'; x = HALF + 2.6 + h2 * (s > 0 ? 12 : 9); } break;
            case 'cactus': if (h1 < 0.16) { what = 'cactus'; x = HALF + 3 + h2 * 16; } else if (h1 < 0.27) { what = 'rock'; x = HALF + 2.2 + h2 * 12; } break;
            case 'pylons': if (n % 5 === 0) { what = 'pylon'; x = HALF + 1.4; } break;
            }
            if (what) out.push({ d, what, st, x: s * x, v: h2 });
        }
    }
    function thing(cv, it) {
        const d = it.d; at(d);
        const sc = V.F / d, y = V.hy + (V.K - AE * V.F) / d, ob = it.car || it.item || it;
        const st = it.st || stageAt(g.dist + d), L = LOCS[st.loc], k = haze(d, L), ao = AO;
        let fade = clamp((DFAR - d) / 18, 0, 1);
        if (ob.born !== undefined) fade = Math.min(fade, clamp((g.t - ob.born) / 0.5, 0, 1));
        if (ob.gone) fade = Math.min(fade, 1 - clamp((g.t - ob.gone) / 0.5, 0, 1));
        if (fade <= 0.01) return;
        if (fade < 1) cv.alpha(fade);
        const X = (wx) => V.cx + (wx + ao) * sc;
        if (it.car) veh(cv, X(it.car.x), y, sc, it.car, k, L);
        else if (it.item) item(cv, X(it.item.x), y, sc, it.item, k, L);
        else {
            const x = X(it.x), s = it.x < 0 ? -1 : 1;
            switch (it.what) {
            case 'lamp': lamp(cv, x, y, sc, s, k, L); break;
            case 'tree': tree(cv, x, y, sc * (0.8 + it.v * 0.5), k, L); break;
            case 'pine': pine(cv, x, y, sc * (0.8 + it.v * 0.5), k, L, false); break;
            case 'spine': pine(cv, x, y, sc * (0.8 + it.v * 0.6), k, L, true); break;
            case 'post': post(cv, x, y, sc, k, L); break;
            case 'rock': rock(cv, x, y, sc * (0.7 + it.v * 0.8), k, L); break;
            case 'palm': palm(cv, x, y, sc, k, L, s, it.v); break;
            case 'cactus': cactus(cv, x, y, sc, k, L, it.v); break;
            case 'pylon': pylon(cv, x, y, sc, k, L, it.v < 0.5); break;
            case 'bill': bill(cv, X, y, sc, k, L, it); break;
            case 'bridge': bridge(cv, X, y, sc, k, L, it.st); break;
            case 'gantry': gantry(cv, X, y, sc, k, L, it.st); break;
            case 'cushion': cushion(cv, X, y, sc, k, L); break;
            case 'arrows': arrows(cv, d, k, L); break;
            case 'exitsign': exitSign(cv, X, y, sc, k, L); break;
            case 'nose': nose(cv, X, y, sc, k, L); break;
            case 'portal': portal(cv, X, y, sc, k, L); break;
            }
        }
        if (fade < 1) cv.alpha(1);
    }
    // a triangle pointing left (-1) or right (1)
    const arrow = (cv, x, y, s, dir, col) => q4(cv, x - s * dir, y - s, x + s * dir, y, x - s * dir, y + s, x - s * dir, y - s, col);
    function lamp(cv, x, y, sc, s, k, L) {
        const top = y - 6 * sc, ax = x - s * 1.4 * sc, c = mix(POLE, L.fog, k);
        cv.line(x, y, x, top, Math.max(1, 0.16 * sc), c);
        cv.line(x, top, ax, top, Math.max(1, 0.12 * sc), c);
        if (L.lit) cv.circle(ax, top + 0.1 * sc, 1.1 * sc, RGB(255, 207, 122, Math.round(50 * (1 - k))));
        cv.circle(ax, top + 0.1 * sc, 0.24 * sc, mix(L.lit ? [255, 236, 196] : [200, 204, 210], L.fog, k * 0.6));
    }
    function tree(cv, x, y, sc, k, L) {
        cv.fillRect(x - 0.2 * sc, y - 2.6 * sc, 0.4 * sc, 2.6 * sc, mix([92, 64, 40], L.fog, k));
        const c1 = mix([46, 104, 46], L.fog, k), c2 = mix([62, 128, 56], L.fog, k);
        cv.circle(x, y - 3.8 * sc, 1.9 * sc, c1); cv.circle(x - 1.0 * sc, y - 3.1 * sc, 1.3 * sc, c1);
        cv.circle(x + 1.0 * sc, y - 3.2 * sc, 1.35 * sc, c2); cv.circle(x + 0.3 * sc, y - 4.5 * sc, 1.2 * sc, c2);
    }
    function pine(cv, x, y, sc, k, L, snowy) {
        cv.fillRect(x - 0.15 * sc, y - 1.2 * sc, 0.3 * sc, 1.2 * sc, mix([80, 56, 36], L.fog, k));
        const c = mix(snowy ? [28, 66, 54] : [34, 86, 52], L.fog, k), w = mix([244, 248, 255], L.fog, k * 0.7);
        [[1.0, 2.0, 3.8], [2.4, 1.6, 5.4], [3.8, 1.15, 6.9]].forEach((t) => {
            q4(cv, x - t[1] * sc, y - t[0] * sc, x + t[1] * sc, y - t[0] * sc, x, y - t[2] * sc, x, y - t[2] * sc, c);
            if (snowy) { const m = t[2] - (t[2] - t[0]) * 0.4; q4(cv, x - t[1] * 0.42 * sc, y - m * sc, x + t[1] * 0.42 * sc, y - m * sc, x, y - t[2] * sc, x, y - t[2] * sc, w); }
        });
    }
    function post(cv, x, y, sc, k, L) {
        cv.fillRect(x - 0.07 * sc, y - 1.0 * sc, 0.14 * sc, 1.0 * sc, mix([236, 236, 236], L.fog, k));
        cv.fillRect(x - 0.07 * sc, y - 1.0 * sc, 0.14 * sc, 0.26 * sc, mix([24, 24, 26], L.fog, k));
        cv.fillRect(x - 0.05 * sc, y - 0.86 * sc, 0.1 * sc, 0.08 * sc, mix([255, 150, 30], L.fog, k * 0.5));
    }
    function rock(cv, x, y, sc, k, L) {
        const c = L.side === 'cactus' ? [160, 92, 56] : [112, 116, 130], c2 = L.side === 'cactus' ? [186, 116, 74] : [236, 240, 248];
        q4(cv, x - 1.3 * sc, y + 0.05 * sc, x + 1.5 * sc, y + 0.05 * sc, x + 0.9 * sc, y - 1.0 * sc, x - 0.5 * sc, y - 1.25 * sc, mix(c, L.fog, k));
        q4(cv, x - 0.5 * sc, y - 1.25 * sc, x + 0.9 * sc, y - 1.0 * sc, x + 0.5 * sc, y - 0.8 * sc, x - 0.4 * sc, y - 0.95 * sc, mix(c2, L.fog, k));
    }
    function palm(cv, x, y, sc, k, L, s, v) {
        const H = (6.5 + v * 2) * sc, tr = mix([116, 88, 60], L.fog, k), lf = mix([40, 122, 62], L.fog, k);
        const tx = x + s * 1.8 * sc, ty = y - H;
        cv.polyline([[x, y], [x + s * 0.4 * sc, y - H * 0.35], [x + s * 1.0 * sc, y - H * 0.7], [tx, ty]], Math.max(1.5, 0.42 * sc), tr);
        [[-3.0, 0.8], [-2.2, -0.6], [-0.6, -1.2], [1.0, -1.1], [2.4, -0.4], [3.0, 1.0]].forEach((f) => {
            cv.polyline([[tx, ty], [tx + f[0] * 0.5 * sc, ty + (f[1] * 0.5 - 0.5) * sc], [tx + f[0] * sc, ty + (f[1] + 0.9) * sc]], Math.max(1.5, 0.4 * sc), lf);
        });
    }
    function cactus(cv, x, y, sc, k, L, v) {
        const c = mix([58, 120, 64], L.fog, k), H = 3.6 + v * 1.6, m = (q) => q * sc;
        cv.roundRect(x - m(0.32), y - m(H), m(0.64), m(H), m(0.3), c);
        cv.roundRect(x - m(1.25), y - m(H * 0.55), m(0.95), m(0.42), m(0.2), c);
        cv.roundRect(x - m(1.25), y - m(H * 0.82), m(0.42), m(H * 0.3), m(0.2), c);
        cv.roundRect(x + m(0.3), y - m(H * 0.4), m(0.9), m(0.4), m(0.2), c);
        cv.roundRect(x + m(0.8), y - m(H * 0.65), m(0.4), m(H * 0.28), m(0.2), c);
    }
    function pylon(cv, x, y, sc, k, L, cyan) {
        const c = cyan ? [60, 230, 255] : [255, 70, 200];
        cv.circle(x, y - 5 * sc, 0.9 * sc, RGB(c[0], c[1], c[2], Math.round(50 * (1 - k))));
        cv.fillRect(x - 0.12 * sc, y - 5 * sc, 0.24 * sc, 5 * sc, mix(c, L.fog, k * 0.5));
        cv.circle(x, y - 5 * sc, 0.25 * sc, mix([255, 255, 255], L.fog, k * 0.5));
    }
    const num = (n) => String(Math.max(0, Math.floor(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    // fit a line into px wide: its size, at most max
    const fit = (cv, text, px0, max) => Math.min(max, px0 / Math.max(1, cv.textWidth(text, 20, BOLD) / 20));
    function bill(cv, X, y, sc, k, L, it) {
        const xc = X(it.x * (HALF + 5.8)), bw = 7 * sc, bh = 3.2 * sc, by = y - 6.6 * sc, night = L.lit;
        const pole = mix(POLE, L.fog, k);
        cv.fillRect(xc - 2.5 * sc, y - 3.4 * sc, 0.24 * sc, 3.4 * sc, pole); cv.fillRect(xc + 2.26 * sc, y - 3.4 * sc, 0.24 * sc, 3.4 * sc, pole);
        if (night) cv.circle(xc, by + bh / 2, 4.6 * sc, RGB(255, 240, 210, Math.round(22 * (1 - k))));
        cv.roundRect(xc - bw / 2 - 0.15 * sc, by - 0.15 * sc, bw + 0.3 * sc, bh + 0.3 * sc, 0.1 * sc, mix([30, 32, 38], L.fog, k));
        cv.fillRect(xc - bw / 2, by, bw, bh, mix(night ? [18, 24, 44] : [246, 246, 242], L.fog, k));
        for (let i = 0; i < 3; i++) cv.fillRect(xc - bw / 2 + i * bw / 3, by + bh - 0.32 * sc, bw / 3, 0.32 * sc, mix(KERB[i], L.fog, k));
        const msg = it.v === 0 ? (best ? 'РЕКОРД ' + num(best) : 'ЖМИ НА РУЛЕ') : it.v === 1 ? 'ВИДЕО ПОЧТИ ГОТОВО' : 'ДЕРЖИ ПОЛОСУ';
        const ts = fit(cv, msg, bw * 0.86, 1.1 * sc);
        if (ts >= 8) cv.text(msg, xc, by + bh * 0.5 + ts * 0.3, ts, mix(night ? [255, 214, 122] : [24, 28, 40], L.fog, k), { literal: true, font: 'bold', align: 'center' });
    }
    function bridge(cv, X, y, sc, k, L, st) {
        const night = L.lit, con = mix(night ? [62, 64, 78] : [158, 158, 152], L.fog, k), dk = mix(night ? [34, 36, 46] : [104, 104, 100], L.fog, k);
        for (let s = -1; s <= 1; s += 2) { const a = X(s * (HALF + 1.6) - 0.5), b = X(s * (HALF + 1.6) + 0.5); cv.fillRect(Math.min(a, b), y - 6.6 * sc, Math.abs(b - a), 6.6 * sc, dk); }
        const xl = X(-90), xr = X(90);
        cv.fillRect(xl, y - 8.3 * sc, xr - xl, 1.7 * sc, con);
        cv.fillRect(xl, y - 6.75 * sc, xr - xl, Math.max(1, 0.15 * sc), dk);
        for (let i = 0; i < 2; i++) {   // a car crossing each way
            const p = ((((g.t * (i ? -13 : 16) + (st.seed % 97) + i * 70) % 180) + 180) % 180) - 90, x = X(p), cw = 4.2 * sc;
            cv.roundRect(x - cw / 2, y - 9.7 * sc, cw, 1.4 * sc, 0.3 * sc, mix(BODIES[(i * 3 + (st.seed & 3)) % BODIES.length], L.fog, k));
            if (night) cv.circle(x + (i ? -1 : 1) * cw / 2, y - 9.1 * sc, 0.5 * sc, RGB(255, 240, 200, Math.round(120 * (1 - k))));
        }
        cv.fillRect(xl, y - 9.2 * sc, xr - xl, Math.max(1, 0.12 * sc), dk);
        if (night) [-1, 1].forEach((s) => cv.circle(X(s * 2.5), y - 6.5 * sc, 0.8 * sc, RGB(255, 214, 140, Math.round(60 * (1 - k)))));
    }
    // the fork's gantry: both destinations over their lanes (an arrow each), a yellow board with a Y over the middle one
    function gantry(cv, X, y, sc, k, L, st) {
        const pole = mix([120, 124, 132], L.fog, k), blue = mix([22, 70, 156], L.fog, k), wt = mix([245, 245, 245], L.fog, k);
        for (let s = -1; s <= 1; s += 2) { const x = X(s * (HALF + 1.3)); cv.line(x, y, x, y - 9.0 * sc, Math.max(1, 0.3 * sc), pole); }
        const bl = X(-HALF - 1.3), br = X(HALF + 1.3);
        cv.fillRect(bl, y - 6.9 * sc, br - bl, Math.max(1, 0.35 * sc), pole);
        const sign = (a, b, name, dir) => {
            const xa = X(a), xb = X(b), top = y - 9.0 * sc, hh = 2.0 * sc;
            cv.fillRect(xa, top, xb - xa, hh, blue);
            const as = 0.32 * sc, ax = dir < 0 ? xa + 0.5 * sc : xb - 0.5 * sc;
            if (as >= 2) { arrow(cv, ax + dir * 0.1 * sc, top + hh / 2, as, dir, wt); cv.fillRect(dir < 0 ? ax : ax - 0.5 * sc, top + hh / 2 - 0.08 * sc, 0.5 * sc, 0.16 * sc, wt); }
            const ts = fit(cv, name, (xb - xa) - 1.6 * sc, 0.62 * sc), mid = dir < 0 ? (xa + 1.0 * sc + xb) / 2 : (xa + xb - 1.0 * sc) / 2;
            if (ts >= 7) cv.text(name, mid, top + hh / 2 + ts * 0.36, ts, wt, { literal: true, font: 'bold', align: 'center' });
        };
        sign(-HALF + 0.15, -MIDL - 0.2, LOCS[st.dests[0]].name, -1);
        sign(MIDL + 0.2, HALF - 0.15, LOCS[st.dests[1]].name, 1);
        const ma = X(-MIDL + 0.5), mb = X(MIDL - 0.5), mt = y - 8.7 * sc, yc = (ma + mb) / 2, lw = Math.max(1, 0.16 * sc), ink = mix([20, 20, 20], L.fog, k);
        cv.fillRect(ma, mt, mb - ma, 1.6 * sc, mix([244, 196, 32], L.fog, k));
        cv.line(yc, mt + 1.4 * sc, yc, mt + 0.8 * sc, lw, ink); cv.line(yc, mt + 0.8 * sc, yc - 0.55 * sc, mt + 0.25 * sc, lw, ink); cv.line(yc, mt + 0.8 * sc, yc + 0.55 * sc, mt + 0.25 * sc, lw, ink);
    }
    // the cushion at the fork's nose (yellow, black stripes), a blue "either side" sign over it
    function cushion(cv, X, y, sc, k, L) {
        const x0 = X(-CUSH), x1 = X(CUSH), hgt = 1.1 * sc, top = y - hgt, w = x1 - x0, ink = mix([24, 24, 24], L.fog, k);
        cv.fillRect(x0, top, w, hgt, mix([248, 200, 30], L.fog, k));
        for (let i = 0; i < 4; i++) q4(cv, x0 + w * (i * 0.25 + 0.04), y, x0 + w * (i * 0.25 + 0.14), y, x0 + w * (i * 0.25 + 0.21), top, x0 + w * (i * 0.25 + 0.11), top, ink);
        cv.fillRect(x0, top - 0.1 * sc, w, 0.1 * sc, mix([60, 60, 64], L.fog, k));
        const sx = (x0 + x1) / 2, sy = top - 1.0 * sc, r = 0.45 * sc;
        cv.line(sx, top, sx, sy, Math.max(1, 0.08 * sc), mix([150, 150, 156], L.fog, k));
        cv.circle(sx, sy, r, mix([30, 90, 200], L.fog, k));
        if (r > 4) { const wt = mix([250, 250, 250], L.fog, k), lw = Math.max(1, r * 0.18); cv.line(sx, sy - r * 0.5, sx - r * 0.5, sy + r * 0.45, lw, wt); cv.line(sx, sy - r * 0.5, sx + r * 0.5, sy + r * 0.45, lw, wt); }
    }
    // arrows painted on the outer lanes before a fork: bearing out
    function arrows(cv, d, k, L) {
        const c = mix([240, 240, 240], L.fog, k);
        for (let s = -1; s <= 1; s += 2) {
            const x = s * LANE_W;
            pt(x - 0.15, d); const a1 = PX, a2 = PY; pt(x + 0.15, d); const b1 = PX, b2 = PY;
            pt(x + 0.15, d + 3.5); const c1 = PX, c2 = PY; pt(x - 0.15, d + 3.5); const d1 = PX, d2 = PY;
            q4(cv, a1, a2, b1, b2, c1, c2, d1, d2, c);
            pt(x - 0.55, d + 3.2); const e1 = PX, e2 = PY; pt(x + 0.55, d + 3.2); const f1 = PX, f2 = PY; pt(x + s * 1.7, d + 5.2);
            q4(cv, e1, e2, f1, f2, PX, PY, PX, PY, c);
        }
    }
    function exitSign(cv, X, y, sc, k, L) {
        const p = X(HALF + 1.9), xa = X(HALF + 0.4), xb = X(HALF + 3.4), top = y - 4.0 * sc, hh = 1.4 * sc, wt = mix([245, 245, 245], L.fog, k);
        cv.line(p, y, p, top + hh, Math.max(1, 0.14 * sc), mix([120, 124, 132], L.fog, k));
        cv.fillRect(xa, top, xb - xa, hh, mix([22, 70, 156], L.fog, k));
        const ts = fit(cv, 'Выезд', (xb - xa) - 1.0 * sc, 0.6 * sc);
        if (ts >= 7) cv.text('Выезд', xa + 0.2 * sc, top + hh / 2 + ts * 0.36, ts, wt, BOLD);
        if (sc > 4) { const ax = xb - 0.45 * sc, ay = top + hh / 2, lw = Math.max(1, 0.1 * sc); cv.line(ax - 0.25 * sc, ay + 0.3 * sc, ax + 0.2 * sc, ay - 0.25 * sc, lw, wt); cv.line(ax + 0.2 * sc, ay - 0.25 * sc, ax, ay - 0.25 * sc, lw, wt); cv.line(ax + 0.2 * sc, ay - 0.25 * sc, ax + 0.2 * sc, ay - 0.05 * sc, lw, wt); }
    }
    function nose(cv, X, y, sc, k, L) {   // a chevron board at the exit's nose
        const x = X(HALF + 0.2), s = 0.6 * sc;
        cv.line(x, y, x, y - 1.0 * sc, Math.max(1, 0.08 * sc), mix([150, 150, 156], L.fog, k));
        cv.fillRect(x - s / 2, y - 1.0 * sc - s, s, s, mix([245, 245, 245], L.fog, k));
        if (s > 6) { const c = mix([220, 30, 36], L.fog, k), lw = Math.max(1, s * 0.14); cv.line(x - s * 0.2, y - 1.0 * sc - s * 0.8, x + s * 0.15, y - 1.0 * sc - s * 0.5, lw, c); cv.line(x + s * 0.15, y - 1.0 * sc - s * 0.5, x - s * 0.2, y - 1.0 * sc - s * 0.2, lw, c); }
    }
    // the tunnel's mouth in its hill (all round the opening: what lies beyond it isn't drawn), its concrete frame
    function portal(cv, X, y, sc, k, L) {
        const rk = mix(L.rock, L.fog, k), rk2 = mix(L.rock.map((v) => v * 0.82), L.fog, k), top = y - T_H * sc, cap = L.cap ? mix(L.cap, L.fog, k) : 0;
        for (let i = 0; i < HILL.length - 1; i++) {
            const a = HILL[i], b = HILL[i + 1], over = a[0] >= -T_W && b[0] <= T_W, base = over ? T_H : 0;
            q4(cv, X(a[0]), y - a[1] * sc, X(b[0]), y - b[1] * sc, X(b[0]), y - base * sc + 1, X(a[0]), y - base * sc + 1, i & 1 ? rk2 : rk);
            if (cap && a[1] > 12 && b[1] > 12) q4(cv, X(a[0]), y - a[1] * sc, X(b[0]), y - b[1] * sc, X(b[0]), y - (b[1] - 2.2) * sc, X(a[0]), y - (a[1] - 2.2) * sc, cap);
        }
        const fr = mix([150, 150, 146], L.fog, k), f = 0.8;
        q4(cv, X(-T_W - f), y, X(-T_W), y, X(-T_W), top - f * sc, X(-T_W - f), top - f * sc, fr);
        q4(cv, X(T_W), y, X(T_W + f), y, X(T_W + f), top - f * sc, X(T_W), top - f * sc, fr);
        q4(cv, X(-T_W - f), top - f * sc, X(T_W + f), top - f * sc, X(T_W + f), top, X(-T_W - f), top, fr);
    }
    function item(cv, x, y, sc, r, k, L) {
        if (r.boost) {   // the M boost: three stripes floating, a glow
            const by = y - (1.1 + 0.12 * Math.sin(g.t * 5)) * sc;
            cv.circle(x, by, 1.1 * sc, RGB(129, 196, 255, Math.round(60 * (1 - k))));
            for (let i = 0; i < 3; i++) { const ox = (i - 1) * 0.36 * sc; q4(cv, x + ox - 0.26 * sc, by + 0.45 * sc, x + ox - 0.04 * sc, by + 0.45 * sc, x + ox + 0.22 * sc, by - 0.45 * sc, x + ox, by - 0.45 * sc, mix(KERB[i], L.fog, k * 0.6)); }
            return;
        }
        const ry = y - 1.0 * sc, pr = 1 + 0.08 * Math.sin(g.t * 7);
        cv.circle(x, ry, 0.75 * sc * pr, RGB(129, 196, 255, Math.round(40 * (1 - k))));
        cv.arc(x, ry, 0.3 * sc * pr, 0.44 * sc * pr, 0, 360, mix([129, 196, 255], L.fog, k));
        cv.arc(x, ry, 0.22 * sc * pr, 0.3 * sc * pr, 0, 360, mix([28, 95, 160], L.fog, k));
    }
    // traffic from behind: x its centre, y the road under its rear bumper, sc px a metre, k the haze
    function veh(cv, x, y, sc, c, k, L) {
        const f = L.fog, col = (p) => mix(p, f, k), m = (v) => v * sc;
        const body = col(c.body), top = col(c.top), tail = col(TAIL);
        if (sc < 3) {   // far: a block and its lights
            const hh = c.kind === 'van' ? 2.35 : c.kind === 'suv' ? 1.7 : c.kind === 'sport' ? 1.08 : 1.4;
            cv.fillRect(x - m(c.w / 2), y - m(hh), m(c.w), m(hh), body);
            cv.fillRect(x - m(c.w / 2), y - m(0.85), m(0.45), m(0.14), tail); cv.fillRect(x + m(c.w / 2 - 0.45), y - m(0.85), m(0.45), m(0.14), tail);
            return;
        }
        cv.roundRect(x - m(c.w / 2 + 0.15), y - m(0.1), m(c.w + 0.3), m(0.22), m(0.1), RGB(0, 0, 0, Math.round(110 * (1 - k))));
        const tw = c.w / 2 - 0.06;
        cv.roundRect(x - m(tw), y - m(0.36), m(0.32), m(0.38), m(0.06), col(TYRE)); cv.roundRect(x + m(tw - 0.32), y - m(0.36), m(0.32), m(0.38), m(0.06), col(TYRE));
        const glow = L.lit ? RGB(255, 40, 40, Math.round(34 * (1 - k))) : 0;
        if (c.kind === 'van') {
            cv.roundRect(x - m(1.0), y - m(2.35), m(2.0), m(2.07), m(0.14), body);
            cv.fillRect(x - m(0.012), y - m(2.2), m(0.024), m(1.75), col(DARK));
            cv.roundRect(x - m(0.86), y - m(2.18), m(0.74), m(0.5), m(0.06), col(GLASS)); cv.roundRect(x + m(0.12), y - m(2.18), m(0.74), m(0.5), m(0.06), col(GLASS));
            cv.roundRect(x - m(1.0), y - m(0.44), m(2.0), m(0.16), m(0.05), col(DARK));
            cv.roundRect(x - m(0.26), y - m(0.62), m(0.52), m(0.12), m(0.02), col(PLATE));
            cv.roundRect(x - m(0.98), y - m(1.1), m(0.14), m(0.55), m(0.03), tail); cv.roundRect(x + m(0.84), y - m(1.1), m(0.14), m(0.55), m(0.03), tail);
            if (glow) { cv.circle(x - m(0.91), y - m(0.85), m(0.3), glow); cv.circle(x + m(0.91), y - m(0.85), m(0.3), glow); }
            return;
        }
        const S = SHAPES[c.kind] || SHAPES.sedan, hw = S[0];
        cv.roundRect(x - m(hw), y - m(S[1]), m(2 * hw), m(S[1] - 0.26), m(0.14), body);
        q4(cv, x - m(hw), y - m(S[1] - 0.04), x + m(hw), y - m(S[1] - 0.04), x + m(hw - 0.08), y - m(S[2]), x - m(hw - 0.08), y - m(S[2]), body);
        q4(cv, x - m(hw - 0.1), y - m(S[2]), x + m(hw - 0.1), y - m(S[2]), x + m(S[6] + 0.06), y - m(S[3]), x - m(S[6] + 0.06), y - m(S[3]), top);
        q4(cv, x - m(S[5]), y - m(S[2] + 0.03), x + m(S[5]), y - m(S[2] + 0.03), x + m(S[6]), y - m(S[3] - 0.03), x - m(S[6]), y - m(S[3] - 0.03), col(GLASS));
        cv.roundRect(x - m(S[6] + 0.02), y - m(S[4]), m(2 * S[6] + 0.04), m(S[4] - S[3] + 0.03), m(0.04), top);
        cv.roundRect(x - m(hw - 0.3), y - m(0.42), m(2 * (hw - 0.3)), m(0.13), m(0.05), col(DARK));
        cv.roundRect(x - m(0.26), y - m(0.6), m(0.52), m(0.12), m(0.02), col(PLATE));
        const ly = S[1] + 0.12;
        if (S[7]) {
            for (let s = -1; s <= 1; s += 2) { cv.circle(x + s * m(hw - 0.2), y - m(ly - 0.06), m(0.085), tail); cv.circle(x + s * m(hw - 0.44), y - m(ly - 0.06), m(0.085), tail); }
        } else {
            cv.roundRect(x - m(hw - 0.02), y - m(ly), m(0.44), m(0.085), m(0.03), tail); cv.roundRect(x - m(hw - 0.02), y - m(ly), m(0.09), m(0.21), m(0.03), tail);
            cv.roundRect(x + m(hw - 0.46), y - m(ly), m(0.44), m(0.085), m(0.03), tail); cv.roundRect(x + m(hw - 0.11), y - m(ly), m(0.09), m(0.21), m(0.03), tail);
        }
        if (glow) { cv.circle(x - m(hw - 0.22), y - m(ly - 0.04), m(0.26), glow); cv.circle(x + m(hw - 0.22), y - m(ly - 0.04), m(0.26), glow); }
    }
    // ours: a G20 from behind - wide haunches, the boot's lip, L tail lights in dark lenses, the roundel, the diffuser and
    // the trapezoid tailpipes; lean (px) the body's roll on a lane change; the boost's flames
    function bmw(cv, x, y, sc, P, lean, fx) {
        const m = (v) => v * sc, l2 = lean * 1.6, X = (dx, l) => x + m(dx) + (l || 0), Yh = (h) => y - m(h);
        const body = RGB(P[0], P[1], P[2]), top = RGB(Math.min(255, P[0] + 24), Math.min(255, P[1] + 24), Math.min(255, P[2] + 26));
        const shade = RGB(P[0] * 0.7, P[1] * 0.7, P[2] * 0.7), tyre = RGB(14, 14, 16), ink = RGB(16, 17, 20);
        cv.roundRect(X(-1.14), Yh(0.08), m(2.28), m(0.2), m(0.1), RGB(0, 0, 0, 130));
        cv.roundRect(X(-0.97), Yh(0.36), m(0.32), m(0.37), m(0.06), tyre); cv.roundRect(X(0.65), Yh(0.36), m(0.32), m(0.37), m(0.06), tyre);
        cv.roundRect(X(-1.08, lean), Yh(1.07), m(0.2), m(0.11), m(0.04), shade); cv.roundRect(X(0.88, lean), Yh(1.07), m(0.2), m(0.11), m(0.04), shade);
        // the body, widest at the haunches; the boot lid; the shoulder's light
        q4(cv, X(-0.95), Yh(0.3), X(0.95), Yh(0.3), X(0.99, lean), Yh(0.72), X(-0.99, lean), Yh(0.72), body);
        q4(cv, X(-0.99, lean), Yh(0.72), X(0.99, lean), Yh(0.72), X(0.9, lean), Yh(0.93), X(-0.9, lean), Yh(0.93), top);
        q4(cv, X(-0.99, lean), Yh(0.72), X(0.99, lean), Yh(0.72), X(0.98, lean), Yh(0.745), X(-0.98, lean), Yh(0.745), RGB(255, 255, 255, 38));
        // the cabin: the C pillars, the rear window (a streak of light), the third brake light, the roof, the fin
        q4(cv, X(-0.86, lean), Yh(0.93), X(0.86, lean), Yh(0.93), X(0.6, l2), Yh(1.34), X(-0.6, l2), Yh(1.34), body);
        q4(cv, X(-0.72, lean), Yh(0.97), X(0.72, lean), Yh(0.97), X(0.52, l2), Yh(1.29), X(-0.52, l2), Yh(1.29), RGB(16, 22, 36));
        q4(cv, X(-0.5, lean), Yh(0.99), X(-0.3, lean), Yh(0.99), X(-0.12, l2), Yh(1.27), X(-0.26, l2), Yh(1.27), RGB(255, 255, 255, 26));
        cv.fillRect(X(-0.15, l2), Yh(1.305), m(0.3), Math.max(1, m(0.022)), fx.brake ? RGB(255, 60, 60) : RGB(120, 20, 24));
        cv.roundRect(X(-0.58, l2), Yh(1.41), m(1.16), m(0.09), m(0.045), top);
        q4(cv, X(-0.05, l2), Yh(1.41), X(0.06, l2), Yh(1.41), X(0.03, l2), Yh(1.48), X(0, l2), Yh(1.48), ink);
        q4(cv, X(-0.88, lean), Yh(0.915), X(0.88, lean), Yh(0.915), X(0.86, lean), Yh(0.95), X(-0.86, lean), Yh(0.95), RGB(18, 20, 24));
        // the tail lights: dark lenses from the haunch onto the boot, a lit L in each
        const lit = fx.brake ? RGB(255, 80, 80) : RGB(255, 30, 38);
        for (let s = -1; s <= 1; s += 2) {
            q4(cv, X(s * 0.98, lean), Yh(0.64), X(s * 0.5, lean), Yh(0.75), X(s * 0.5, lean), Yh(0.86), X(s * 0.92, lean), Yh(0.87), RGB(70, 8, 14));
            q4(cv, X(s * 0.9, lean), Yh(0.8), X(s * 0.55, lean), Yh(0.81), X(s * 0.55, lean), Yh(0.83), X(s * 0.9, lean), Yh(0.825), lit);
            q4(cv, X(s * 0.935, lean), Yh(0.68), X(s * 0.9, lean), Yh(0.69), X(s * 0.9, lean), Yh(0.83), X(s * 0.935, lean), Yh(0.83), lit);
            if (fx.lit || fx.brake) cv.circle(X(s * 0.74, lean), Yh(0.78), m(fx.brake ? 0.42 : 0.26), RGB(255, 40, 40, fx.brake ? 64 : 34));
        }
        // the roundel: black ring, white, the blue quarters (top left, bottom right); the model's badge
        const bx = X(0, lean), by = Yh(0.85), br = m(0.068);
        if (br > 2) {
            cv.circle(bx, by, br, RGB(16, 16, 18)); cv.circle(bx, by, br * 0.74, RGB(240, 242, 245));
            cv.arc(bx, by, 0, br * 0.74, 270, 360, RGB(28, 105, 212)); cv.arc(bx, by, 0, br * 0.74, 90, 180, RGB(28, 105, 212));
        }
        cv.fillRect(X(0.44, lean), Yh(0.69), m(0.24), Math.max(1, m(0.03)), RGB(190, 196, 204));
        // the plate, the reflectors, the diffuser (its fins), the tailpipes
        cv.roundRect(X(-0.26), Yh(0.57), m(0.52), m(0.12), m(0.015), RGB(232, 234, 236));
        cv.fillRect(X(-0.26), Yh(0.57), m(0.05), m(0.12), RGB(30, 60, 160));
        cv.fillRect(X(-0.92), Yh(0.43), m(0.15), Math.max(1, m(0.035)), RGB(150, 16, 20)); cv.fillRect(X(0.77), Yh(0.43), m(0.15), Math.max(1, m(0.035)), RGB(150, 16, 20));
        cv.roundRect(X(-0.86), Yh(0.35), m(1.72), m(0.17), m(0.05), ink);
        for (let i = -2; i <= 2; i++) cv.fillRect(X(i * 0.1) - m(0.012), Yh(0.34), m(0.024), m(0.12), RGB(44, 46, 52));
        for (let s = -1; s <= 1; s += 2) {
            q4(cv, X(s * 0.8), Yh(0.21), X(s * 0.55), Yh(0.21), X(s * 0.53), Yh(0.315), X(s * 0.82), Yh(0.315), RGB(170, 176, 186));
            q4(cv, X(s * 0.77), Yh(0.225), X(s * 0.58), Yh(0.225), X(s * 0.565), Yh(0.3), X(s * 0.785), Yh(0.3), RGB(26, 26, 30));
            if (fx.boost) {
                const fl = 1 + 0.25 * Math.sin(g.t * 37 + s);
                cv.circle(X(s * 0.675), Yh(0.26), m(0.13 * fl), RGB(255, 140, 40, 100)); cv.circle(X(s * 0.675), Yh(0.26), m(0.055 * fl), RGB(170, 215, 255, 240));
            }
        }
    }
    function me(cv, L, inTunnel) {
        at(DP);
        const sc = V.F / DP, y = V.hy + (V.K - AE * V.F) / DP;
        carX = V.cx + (g.x + AO) * sc; carY = y;
        const lean = clamp(((g.lane - 1) * LANE_W - g.x) / LANE_W, -1, 1) * -0.07 * sc;
        const wob = g.mode === 'crash' ? Math.sin(g.t * 40) * 6 * g.shake : 0;
        bmw(cv, carX + wob, carY, sc, PAINTS[g.paint], lean + wob * 0.5, { brake: g.mode === 'crash', boost: g.vb > 1, lit: L.lit || inTunnel });
    }

    /* ---------- drawing: the sky, the weather, the HUD ---------- */
    // a skyline layer (f: its parallax), its snow caps, its outline (neon)
    function ridge(cv, pts, f, hy, w, col, capCol, lineCol) {
        const off = wrap(-g.bg * f);
        for (let c = 0; c < 2; c++) {
            const base = c ? off : off - SPAN;
            if (base > w || base + SPAN < 0) continue;
            const sel = [];
            for (let i = 0; i < pts.length; i++) { const x = base + pts[i][0]; if (x >= -320 && x <= w + 320) sel.push([x, hy - pts[i][1]]); }
            if (sel.length < 2) continue;
            cv.fillUnder(sel, hy + 2, col);
            if (lineCol) cv.polyline(sel, 2, lineCol);
            if (capCol) {
                for (let i = 1; i < pts.length - 1; i++) {
                    if (!pts[i][2]) continue;
                    const x = base + pts[i][0];
                    if (x < -120 || x > w + 120) continue;
                    const p = pts[i], a = pts[i - 1], b = pts[i + 1], t = 0.3;
                    const lx = x + (a[0] - p[0]) * t, ly = hy - (p[1] + (a[1] - p[1]) * t), rx = x + (b[0] - p[0]) * t, ry = hy - (p[1] + (b[1] - p[1]) * t);
                    q4(cv, lx, ly, x, hy - p[1], rx, ry, x, Math.max(ly, ry) + 5, capCol);
                }
            }
        }
    }
    function clouds(cv, w, hy, col) {
        BK.clouds.forEach((c) => {
            const x = wrap(c.x - g.bg * 0.04 - g.t * 5) - 160;
            if (x > w + 160) return;
            const y = hy * c.y, r = c.w * 0.32;
            cv.circle(x, y, r, col); cv.circle(x + r * 0.9, y + r * 0.2, r * 0.8, col); cv.circle(x - r * 0.9, y + r * 0.25, r * 0.7, col);
            cv.roundRect(x - r * 1.5, y + r * 0.1, r * 3.2, r * 0.75, r * 0.37, col);
        });
    }
    function stars(cv, w, hy, part, col, col2) { BK.stars.forEach((s) => { if (s[1] > part) return; const x = wrap(s[0] - g.bg * 0.05); if (x < w) cv.fillRect(x, s[1] * (hy - 60), 2, 2, s[2] ? col : col2); }); }
    function backdrop(cv, w, hy, L) {
        cv.gradientRect(0, 0, w, hy + 2, L.sky);
        if (L.sun) { const s = L.sun, x = sunX(s[0], w), y = hy * s[1]; cv.circle(x, y, s[2] * 2.6, s[4]); cv.circle(x, y, s[2], s[3]); }
        switch (L.back) {
        case 'city': {
            stars(cv, w, hy, 1, '#ffffffcc', '#ffffff66');
            const mx = wrap(w * 0.72 - g.bg * 0.08), my = hy * 0.42;   // (under the player's top bar, over the city)
            if (mx < w + 80) { cv.circle(mx, my, 46, '#f3efe014'); cv.circle(mx, my, 22, '#eeeadb'); }
            cv.gradientRect(0, hy - 80, w, 80, L.glow);
            [[BK.city.far, 0.25, '#0d1430', '#ffd27a55'], [BK.city.near, 0.5, '#080c1c', '#ffd27a88']].forEach((Y) => {
                const off = wrap(-g.bg * Y[1]);
                Y[0].forEach((b) => {
                    for (const base of [off - SPAN, off]) {
                        const x = base + b.x;
                        if (x > w || x + b.w < 0) continue;
                        cv.fillRect(x, hy - b.h, b.w, b.h + 1, Y[2]);
                        b.win.forEach((p) => cv.fillRect(x + p[0], hy - b.h + p[1], 3, 4, Y[3]));
                    }
                });
            });
            break;
        }
        case 'hills': clouds(cv, w, hy, '#f6f9fc'); ridge(cv, BK.hills.far, 0.12, hy, w, '#8fb2c6'); ridge(cv, BK.hills.near, 0.3, hy, w, '#5f9452'); break;
        case 'peaks': stars(cv, w, hy, 0.35, '#ffffff88', '#ffffff44'); ridge(cv, BK.peaks.far, 0.1, hy, w, '#7b86ac', '#eef2fb'); ridge(cv, BK.peaks.near, 0.28, hy, w, '#3d4770', '#dfe6f4'); break;
        case 'sea': {
            const x = sunX(0.3, w);
            cv.circle(x, hy - 4, 150, '#ff9a5a40'); cv.circle(x, hy - 4, 62, '#ffd98a');
            clouds(cv, w, hy, '#f7b9a8'); ridge(cv, BK.isles, 0.06, hy, w, '#6a4a78');
            break;
        }
        case 'mesas': clouds(cv, w, hy, '#fbf6ee'); ridge(cv, BK.mesas.far, 0.1, hy, w, '#cc916b'); ridge(cv, BK.mesas.near, 0.25, hy, w, '#a95f3e'); break;
        case 'retro': {
            stars(cv, w, hy, 1, '#ffffffcc', '#ffffff55');
            const x = wrap(w * 0.5 - g.bg * 0.03), y = hy - 30;
            cv.circle(x, y, 110, '#ff5fa2'); cv.arc(x, y, 0, 110, -90, 90, '#ffb347');
            for (let i = 0; i < 5; i++) cv.fillRect(x - 112, y + 8 + i * 15, 224, 3 + i * 1.6, '#4a1050');
            cv.gradientRect(0, hy - 70, w, 70, L.glow);
            ridge(cv, BK.retro, 0.12, hy, w, '#1b0733', null, '#3ee7ff');
            break;
        }
        }
    }
    function weather(cv, w, h, kind, dt) {
        if (!g.wx || g.wx.kind !== kind) { const a = []; for (let i = 0; i < 70; i++) a.push({ x: rnd() * w, y: rnd() * h, s: 1.5 + rnd() * 2.5, v: 0.5 + rnd() * 0.8, ph: rnd() * 6.3 }); g.wx = { kind, a }; }
        const sp = (g.v + g.vb) / 40;
        g.wx.a.forEach((p) => {
            if (kind === 'snow') { p.y += (60 + 90 * p.v) * (0.6 + sp * 0.6) * dt; p.x += (Math.sin(g.t * 1.3 + p.ph) * 22 + (p.x - w / 2) * sp * 0.5) * dt; }
            else { p.y += 950 * p.v * dt; p.x += ((p.x - w / 2) * sp * 0.4 - 60) * dt; }
            if (p.y > h) { p.y -= h + 20; p.x = rnd() * w; }
            if (p.x < -10 || p.x > w + 10) { p.x = rnd() * w; p.y = rnd() * h * 0.5; }
            if (kind === 'snow') cv.fillRect(p.x, p.y, p.s, p.s, RGB(255, 255, 255, 190));
            else cv.line(p.x, p.y, p.x - 4, p.y + 16 + 10 * p.v, 1.5, RGB(170, 195, 255, 110));
        });
    }
    function hint(cv, text, x, y, size, col) {
        const tw = cv.textWidth(text, size, LIT);
        cv.text(text, x, y, size, col, { literal: true, align: 'center' });
        arrow(cv, x - tw / 2 - 30, y - size * 0.36, size * 0.4, -1, col);
        arrow(cv, x + tw / 2 + 30, y - size * 0.36, size * 0.4, 1, col);
    }
    function hud(cv, w, h, left, opts) {
        // bottom left: the speed and the score, under the M stripes; over it the boost's bar or the combo
        if (g.mode !== 'demo') {
            const x = left + 28, y = h - 24 - 112, cw = 340;
            cv.roundRect(x, y, cw, 112, 18, '#000000b0');
            cv.fillRect(x + 20, y + 14, 22, 5, '#81c4ff'); cv.fillRect(x + 42, y + 14, 22, 5, '#1c5fa0'); cv.fillRect(x + 64, y + 14, 22, 5, '#e7222e');
            const kmh = String(Math.round((g.v + g.vb) * 3.6));
            cv.text(kmh, x + 20, y + 70, 48, g.vb > 1 ? '#81c4ff' : '#ffffff', BOLD);
            cv.text('км/ч', x + 28 + cv.textWidth(kmh, 48, BOLD), y + 70, 22, '#aab4c8', LIT);
            cv.text('Счёт ' + num(g.score), x + cw - 20, y + 52, 24, '#ffffff', { literal: true, font: 'bold', align: 'right' });
            cv.text('Рекорд ' + num(best), x + cw - 20, y + 88, 22, g.newBest ? '#81c4ff' : '#aab4c8', { literal: true, align: 'right' });
            if (g.boost > 0) {
                cv.roundRect(x, y - 48, cw, 38, 14, '#000000b0');
                cv.text('M-режим', x + 18, y - 21, 22, '#81c4ff', BOLD);
                const bw = (cw - 150) * g.boost / BOOST_S;
                for (let i = 0; i < 3; i++) cv.fillRect(x + 130 + i * bw / 3, y - 33, bw / 3, 8, i === 0 ? '#81c4ff' : i === 1 ? '#1c5fa0' : '#e7222e');
            } else if (g.combo > 1 && g.t - g.nmAt < 4) {
                cv.roundRect(x, y - 48, 230, 38, 14, '#000000b0');
                cv.text('Впритирку ×' + g.combo, x + 18, y - 21, 22, '#ffd27a', BOLD);
            }
        }
        // the middle: the invitation (parked) or the autopilot's note (driving); a fork coming; a crash's score
        const mx = w / 2, my = h * 0.2, st = stageAt(g.dist), toF = st.side ? -1 : st.zf - g.dist;
        if (g.mode === 'demo' && !opts.locked) {
            cv.roundRect(mx - 330, my, 660, 128, 24, '#000000b8');
            cv.text('Пока видео грузится — прокатимся?', mx, my + 50, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            hint(cv, 'кнопки на руле или касание экрана', mx, my + 98, 24, '#c8d2e6');
            if (best) cv.text('Рекорд ' + num(best), mx, my + 160, 22, '#aab4c8', { literal: true, align: 'center' });
        } else if (g.mode === 'demo') {
            const t = 'Автопилот · порулить можно на стоянке', pw = cv.textWidth(t, 24, LIT) + 56;
            cv.roundRect(mx - pw / 2, my, pw, 52, 26, '#000000a8');
            cv.text(t, mx, my + 35, 24, '#c8d2e6', { literal: true, align: 'center' });
        } else if (g.mode === 'crash') {
            const t = now() - g.crashAt;
            cv.roundRect(mx - 300, my, 600, 156, 24, '#000000c8');
            cv.text(g.why, mx, my + 52, 38, '#ff6b6b', { literal: true, font: 'bold', align: 'center' });
            cv.text('Счёт ' + num(g.score) + (g.newBest ? ' — новый рекорд!' : '   ·   рекорд ' + num(best)), mx, my + 92, 24, g.newBest ? '#81c4ff' : '#ffffff', { literal: true, align: 'center' });
            if (t >= AGAIN_MS) hint(cv, 'ещё заезд', mx, my + 132, 24, '#c8d2e6');
        } else if (toF > 0 && toF < 420) {   // (top left: the gantry over the road stays in sight)
            const a = LOCS[st.dests[0]].name, b = LOCS[st.dests[1]].name, t = 'Развилка через ' + Math.round(toF / 10) * 10 + ' м';
            const ta = cv.textWidth(a, 26, BOLD), tb = cv.textWidth(b, 26, BOLD), x = left + 28, pw = Math.max(cv.textWidth(t, 22, LIT), ta + tb + 130) + 44;
            cv.roundRect(x, my, pw, 126, 22, '#000000b8');
            cv.text(t, x + 22, my + 34, 22, '#ffd27a', LIT);
            arrow(cv, x + 32, my + 69, 10, -1, '#ffffff');
            cv.text(a, x + 52, my + 78, 26, '#ffffff', BOLD);
            cv.fillRect(x + 52 + ta + 20, my + 56, 2, 28, '#ffffff55');
            cv.text(b, x + 52 + ta + 42, my + 78, 26, '#ffffff', BOLD);
            arrow(cv, x + 52 + ta + 42 + tb + 22, my + 69, 10, 1, '#ffffff');
            cv.text('средняя полоса закрыта', x + 22, my + 110, 20, '#aab4c8', LIT);
        }
        // a new location: its name, big, for 3 s
        if (g.banner && g.t - g.banner.t < 3) {
            const a = g.t - g.banner.t, al = clamp(Math.min(a / 0.3, (3 - a) / 0.5), 0, 1), by = g.mode === 'demo' && !opts.locked ? my + 200 : my + 74;
            cv.alpha(al);
            cv.text(g.banner.text.toUpperCase(), mx, by + 50, 54, '#ffffff', { literal: true, font: 'bold', align: 'center', spacing: 4 });
            for (let i = 0; i < 3; i++) cv.fillRect(mx - 90 + i * 60, by + 70, 60, 6, i === 0 ? '#81c4ff' : i === 1 ? '#1c5fa0' : '#e7222e');
            cv.alpha(1);
        }
        // bottom right: the video's progress
        const pct = clamp(opts.pct || 0, 0, 100), text = opts.text || '', pw = Math.max(300, cv.textWidth(text, 22, LIT) + 44), px0 = w - 24 - pw, py = h - 24 - 72;
        cv.roundRect(px0, py, pw, 72, 18, '#000000b0');
        cv.text(text, px0 + 22, py + 32, 22, '#ffffff', LIT);
        cv.roundRect(px0 + 22, py + 48, pw - 44, 8, 4, '#ffffff2e');
        if (pct > 0) cv.roundRect(px0 + 22, py + 48, Math.max(8, (pw - 44) * pct / 100), 8, 4, opts.color || '#81c4ff');
    }

    function scene(cv, w, h, opts, dt) {
        const left = opts.left || 0, sh = g.shake * g.shake;
        const ox = sh ? (rnd() * 2 - 1) * 12 * sh : 0, oy = sh ? (rnd() * 2 - 1) * 8 * sh : 0, H0 = Math.round(h * 0.4);
        V.w = w; V.h = h; V.hy = H0 + oy; V.K = (h - H0) * D0; V.cx = w / 2 + ox;
        V.F = w * 0.74 * D0 / (2 * HALF) * (1 + 0.07 * g.vb / BOOST_DV);   // (the boost widens the view a little)
        project();
        const camTun = tunnelAt(g.dist), skySt = stageAt(g.dist - 8), SL = LOCS[skySt.loc];
        if (camTun && camTun.T1 - g.dist > DFAR) cv.fillRect(0, 0, w, h, RGB(14, 13, 12));
        else {
            backdrop(cv, w, V.hy, SL);
            cv.fillRect(0, V.hy, w, h - V.hy + 2, SL.water ? mix(SL.water[0], SL.fog, 0.55) : mix(SL.ground[0], SL.fog, 0.7));
        }
        // the road far to near, what stands on it drawn after its slice; ours, then what is nearer than ours
        const things = [], front = [];
        gather(things);
        things.sort((a, b) => b.d - a.d);
        let ti = 0;
        for (let j = B.n - 2; j >= 0; j--) {
            slice(cv, j);
            const dB = B.d[j];
            while (ti < things.length && things[ti].d >= dB) { const it = things[ti++]; if (it.d < DP) front.push(it); else thing(cv, it); }
        }
        while (ti < things.length) front.push(things[ti++]);
        me(cv, SL, !!camTun);
        front.forEach((it) => thing(cv, it));
        // the crash's sparks, the points rising, the boost's speed lines, the weather, a red flash
        g.sparks.forEach((s) => { const a = 1 - s.age / s.life; cv.circle(s.x, s.y, 3 + 3 * a, RGB(255, 190 + Math.round(60 * a), 80, Math.round(255 * a))); });
        g.pops.forEach((p) => { cv.alpha(1 - p.age / p.life); cv.text(p.text, p.x, p.y - p.age * 80, p.size, p.col, { literal: true, font: 'bold', align: 'center' }); cv.alpha(1); });
        if (g.vb > 1) {
            const a = clamp(g.vb / BOOST_DV, 0, 1), cy = V.hy + 40;
            for (let i = 0; i < 16; i++) {
                const ang = i / 16 * Math.PI * 2 + rnd() * 0.2, r0 = 320 + rnd() * 260, r1 = r0 + 90 + rnd() * 120;
                cv.line(V.cx + Math.cos(ang) * r0, cy + Math.sin(ang) * r0 * 0.55, V.cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1 * 0.55, 2, RGB(200, 230, 255, Math.round(90 * a)));
            }
        }
        if (skySt.weather && !camTun) weather(cv, w, h, skySt.weather, dt);
        if (g.flash > 0) cv.fillRect(0, 0, w, h, RGB(230, 30, 40, Math.round(110 * g.flash)));
        hud(cv, w, h, left, opts);
    }

    // one frame: the time since the last one moves the world (at most 50 ms: a stall doesn't teleport the traffic)
    function draw(cv, w, h, opts) {
        opts = opts || {};
        const t = now();
        if (!g || t - lastT > GONE_MS) { bank(); fresh(); lastT = t; }
        const dt = Math.min(0.05, Math.max(0, (t - lastT) / 1000));
        step(dt, !!opts.locked);
        lastT = t;
        scene(cv, w, h, opts, dt);
    }
    return {
        draw, press, tap,
        best: () => best,
        state: () => {
            if (!g) return null;
            const st = stageAt(g.dist);
            return { mode: g.mode, lane: g.lane, x: g.x, v: g.v + g.vb, score: g.score, cars: g.cars.length, rings: g.items.length, carX, carY,
                loc: stageAt(g.dist - 8).loc, stage: st.k, side: st.side, toFork: st.side ? -1 : st.zf - g.dist, boost: g.boost };
        },
        // tests: a car right in front of ours, in its lane; the fork dz m ahead (the traffic gone); a boost taken
        test: {
            peek: () => g,
            block: () => { if (g) g.cars.push({ x: (g.lane - 1) * LANE_W, z: g.dist + DP + CAR_L, kind: 'sedan', w: 1.84, body: BODIES[0], top: BODIES[0], born: g.t }); },
            fork: (dz) => { if (!g) return; const st = g.stages[g.stages.length - 1]; g.dist = st.zf - dz; g.cars = []; g.items = []; },
            boost: () => { if (g) g.boost = BOOST_S; },
            stages: () => (g ? g.stages : []),
        },
    };
};
