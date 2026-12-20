'use strict';
/**
 * game.js: the race shown while a video prepares, so the wait isn't a ring on black (0.7.13 "Night run"; 0.7.14 "Road
 * trip": nine locations, forks that pick the next one, tunnels, bridges, exit ramps, hills, a G20 from behind, the M boost,
 * near misses). Only where the kit runs the screen (the GPU renderer: main.js drawFull).
 * A tap or the steering wheel's rocker starts the run and changes lanes (main.js steer / onTouch).
 *
 * The world, in stages: a location (LOCS: the night city, the Autobahn, the Alps, the coast, the canyon, neon) about a
 * kilometre long (the first 540 m) with its bends and hills (OutRun-like: 3 m slices drawn far to near, what stands on
 * them drawn between them), bridges over the road, an exit ramp on the right, billboards. Its end: a fork - a gantry with
 * both destinations, arrows on the road, the middle lane hatched to a crash cushion at the nose. The lane the car is in
 * there picks the branch (left: the left destination); the middle lane meets the cushion. The branch bends away from the
 * other one, gets its three lanes back and goes into a tunnel in a hill; out of it: the next location, its name over the
 * road (+500 in a run). The weather: rain in the city (one stage in two), snow in the Alps.
 *
 * The car: a black M340i G20 LCI from behind: the L tail lights, the roundel,
 * the trapezoid tailpipes, the diffuser, the fin. Traffic: black G20s, in rows that always
 * leave a lane free; blue rings +100; the M boost (three stripes): 5 s faster, points doubled, cars in the way knocked
 * aside (+200); a late dodge past a car: +50 x the combo. The speed grows from 90 to 216 km/h in 44 s. A crash: a shake,
 * a red flash, sparks, the score; a press after 0.9 s goes on from there.
 * Before the first press the car waits at the start. The video ready, the player shows it at once: the run ends there, its score still
 * counted for the best (kept in o.file with courier progress).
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
const V0 = 25, VMAX = 60, ACC = 0.8, VT = 12;   // m/s: the start, the top, the gain a second, the traffic
const AGAIN_MS = 900;                                         // a crash: presses wait this long (a press meant for the lane doesn't restart)
const PAIRS = 36;                                             // m: from here on the road is drawn two slices at a time
const SLOW_MS = 21, SLOW_FRAMES = 90;                         // a screen that takes a frame less often than this (the mean of so many): less detail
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
const AURORA_GREEN = [[0,'#39efc000'],[0.86,'#39efc085'],[1,'#39efc000']];
const AURORA_BLUE = [[0,'#7496ff00'],[0.88,'#7496ff77'],[1,'#7496ff00']];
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
// Three legs of a courier route with distinct silhouettes and surface lighting.
LOCS.port = Object.assign({}, LOCS.city, { name: 'Порт Гамбурга', back: 'port', edge: 'line', rail: true,
    sky: [[0, '#031225'], [0.58, '#274569'], [1, '#ee885d']], fog: [109, 96, 116],
    water: [[23, 43, 65], [30, 50, 84]], ground: [[27, 32, 40], [32, 37, 46]], weather: ['rain', 0.38] });
LOCS.ridge = Object.assign({}, LOCS.autobahn, { name: 'Шварцвальд', back: 'wind',
    sky: [[0, '#495e91'], [0.56, '#ffb57d'], [1, '#fff3c0']], sun: [0.62, 0.64, 40, '#fffbd1', '#ffcd6a4f'],
    ground: [[62, 90, 52], [55, 81, 48]], fog: [215, 178, 143] });
LOCS.polar = Object.assign({}, LOCS.alps, { name: 'Полярная ночь', back: 'aurora',
    sky: [[0, '#040719'], [0.68, '#0c3454'], [1, '#467897']], fog: [61, 92, 119],
    ground: [[86, 124, 154], [79, 110, 142]], asph: [[25, 38, 55], [27, 41, 59]], weather: ['snow', 0.4] });
const ROUTE = [
    ['port', 'Забрать груз', 'м', 150],
    ['autobahn', 'Догнать конвой', 'обгоны', 3],
    ['ridge', 'Собрать сигналы', 'кольца', 2],
    ['alps', 'Пройти перевал', 'м', 360],
    ['polar', 'Доставить маяки', 'кольца', 3],
    ['city', 'Уйти от погони', 'обгоны', 5],
    ['desert', 'Пересечь каньон', 'м', 460],
    ['neon', 'Забрать шифр', 'кольца', 4],
    ['coast', 'Успеть на паром', 'м', 540],
];
const LOC_KEYS = Object.keys(LOCS);

const KERB = [[129, 196, 255], [28, 95, 160], [231, 34, 46]];   // the M stripes: light blue, dark blue, red
const POLE = [70, 76, 92];
const LEAVES = [[-3.0, 0.8], [-2.2, -0.6], [-0.6, -1.2], [1.0, -1.1], [2.4, -0.4], [3.0, 1.0]];   // a palm's
const FIRS = [[1.0, 2.0, 3.8], [2.4, 1.6, 5.4], [3.8, 1.15, 6.9]];                                // a pine's tiers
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
        for (let x = 0; x <= SPAN; x += 60) pts.push([x, base + amp * (0.6 * Math.sin(2 * Math.PI * x / SPAN * f1 + ph) + 0.4 * Math.sin(2 * Math.PI * x / SPAN * f2 + ph * 2)), false]);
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
    let best = 0, chapter = 0, progress = 0, saved = '', writing = false, writes = 0;
    const mission = () => ROUTE[chapter % ROUTE.length];
    const goal = () => mission()[3] * (1 + Math.min(3, Math.floor(chapter / ROUTE.length)));
    try {
        const j = JSON.parse(fs.readFileSync(o.file, 'utf8'));
        if (Number.isSafeInteger(j.best) && j.best > 0) best = j.best;
        if (Number.isSafeInteger(j.chapter) && j.chapter >= 0) chapter = j.chapter;
        if (Number.isFinite(j.progress) && j.progress > 0 && j.progress < goal()) progress = j.progress;
    } catch (e) { /* first run */ }
    // later: in a run, every 5 s - the write goes on beside the frames (a disk that takes its time held one up)
    function bank(later) {
        const data = JSON.stringify({ best, chapter, progress: Math.floor(progress) });
        if (data === saved || !g || g.mode === 'ready') return;
        const bad = (e) => { if (o.log) o.log.warn('race: ' + e.message); };
        if (later) {
            if (writing) return;
            const tmp = o.file + '.run', turn = ++writes;
            writing = true;
            fs.writeFile(tmp, data, (e) => {
                if (e || turn !== writes) { writing = false; if (e) bad(e); return; }   // (a newer one was written meanwhile)
                fs.rename(tmp, o.file, (e2) => { writing = false; if (e2) bad(e2); else if (turn === writes) saved = data; });
            });
            return;
        }
        writes++;
        try { fs.writeFileSync(o.file + '.tmp', data); fs.renameSync(o.file + '.tmp', o.file); saved = data; }
        catch (e) { bad(e); }
    }
    function advance(unit, amount) {
        if (unit !== mission()[2]) return;
        progress += amount;
        if (progress < goal()) return;
        chapter++; progress = 0;
        const points = chapter % ROUTE.length ? 350 : 1500;
        g.bonus += points;
        pop((points === 350 ? 'Этап' : 'Груз доставлен') + ' +' + points, '#ffe095', 30, 1.5);
        g.reward = g.t;
    }
    const BK = backdrops();
    let g = null, lastT = 0, carX = 0, carY = 0;
    // the frames' clock: the mean frame time, the time not yet shown; lite: the screen can't keep up, less detail from here on
    let mean = 0, owed = 0, slowN = 0, slowT = 0, lite = false, fps = 0;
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
        let j = 0, hi = B.n - 1;                         // (far off the boundaries are two slices apart: found by halving)
        while (hi - j > 1) { const m = (j + hi) >> 1; if (B.d[m] <= d) j = m; else hi = m; }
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
        const st = { k, loc, z0, body, zf, dests: [others[a], others[b]], side: 0, T0: zf + T_IN, T1: zf + T_IN + T_LEN,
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
        g = { mode: 'ready', t: 0, x: 0, lane: 1, v: 0, vb: 0, dist: 0, pts: 0, bonus: 0, coins: 0, score: 0, newBest: false,
            cars: [], items: [], pops: [], sparks: [], rowIn: 1.0, banked: 0, bg: 0, crashAt: 0, flash: 0, shake: 0, why: '',
            boost: 0, boostAt: -99, combo: 0, nmAt: -99, moveAt: -99, reward: -10, banner: null, wx: null, stages: [] };
        g.stages.push(mkStage(0, -1e9, 0, mission()[0]));
    }
    // a run from where the car is: the score afresh, cars just ahead go (the one hit drives on slower)
    function start(dir) {
        const first = g.mode === 'ready';
        g.mode = 'run'; g.pts = 0; g.bonus = 0; g.coins = 0; g.score = 0; g.newBest = false; g.banked = g.t; g.combo = 0;
        g.boost = 0; g.vb = 0; g.v = V0; g.rowIn = 0.8;
        g.cars.forEach((c) => { if (c.z - g.dist < 30 && !c.gone) c.gone = g.t; });
        // Leave time for the first objective even on a two-second load.
        if (first) {
            const lane = dir < 0 ? -LANE_W : LANE_W;
            if (mission()[2] === 'обгоны') g.cars.push({ x: -lane, z: 23, w: CAR_W, born: 0 });
            if (mission()[2] === 'кольца') g.items.push({ x: lane, z: 24, born: 0 });
        }
    }
    // dir: -1 a lane left, 1 right; the first press starts a run, one after a crash (past AGAIN_MS) another
    function press(dir) {
        if (!g) return false;
        if (g.mode === 'crash') { if (now() - g.crashAt < AGAIN_MS) return true; start(dir); }
        else if (g.mode === 'ready') start(dir);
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
    function spawn() {
        // a row shows about 5 s before it reaches ours (the far plane at the top speed), fading in
        const close = Math.max(1, g.v + g.vb - VT), z = g.dist + clamp(close * 5, 60, DFAR - 2);
        g.rowIn = Math.max(24, close * 1.05) * (1 + rnd() * 0.4) / close;   // the next: far enough to change two lanes
        if (quiet(z) || quiet(z + 30)) return;
        const two = rnd() < Math.min(0.62, 0.28 + (g.v - V0) / 70);
        const order = [0, 1, 2].sort(() => rnd() - 0.5), nb = two ? 2 : 1, free = order.slice(nb);
        order.slice(0, nb).forEach((ln) => {
            g.cars.push({ x: (ln - 1) * LANE_W, z: z + rnd() * 2.5, w: CAR_W, born: g.t });
        });
        const fl = free[Math.floor(rnd() * free.length)];
        if (g.mode === 'run' && g.boost <= 0 && g.t - g.boostAt > 14 && rnd() < 0.14) { g.boostAt = g.t; g.items.push({ boost: true, x: (fl - 1) * LANE_W, z: z + 1, born: g.t }); }
        else if (mission()[2] === 'кольца' || rnd() < 0.45) g.items.push({ x: (fl - 1) * LANE_W, z: z + 1, born: g.t });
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
    function step(dt) {
        if (g.mode === 'ready') return;
        const t = g.t += dt;
        if (g.mode === 'run') g.v = Math.min(VMAX, g.v + ACC * dt);
        else if (g.mode === 'crash') g.v = Math.max(0, g.v - 50 * dt);
        g.boost = Math.max(0, g.boost - dt);
        g.vb += ((g.boost > 0 ? BOOST_DV : 0) - g.vb) * Math.min(1, dt * (g.boost > 0 ? 4 : 1.5));
        const v = g.v + g.vb;
        g.bg += curveAt(g.dist) * v * dt * 450;
        g.dist += v * dt;
        if (g.mode === 'run') g.pts += v * dt * (g.boost > 0 ? 2 : 1);
        if (g.mode !== 'crash') g.x += ((g.lane - 1) * LANE_W - g.x) * Math.min(1, dt * 12);
        // the fork's nose: the lane taken picks the branch; the middle one meets the cushion
        const st = stageAt(g.dist);
        if (!st.side && st.zf - g.dist < DP + HIT_AHEAD) {
            let side = g.x < 0 ? -1 : 1;
            if (Math.abs(g.x) < CUSH + CAR_W / 2 - 0.15) {
                if (g.mode === 'run') crash(true);
                side = g.x <= 0 ? -1 : 1;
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
                if (!c.hit && !c.passed && d < DP - HIT_BEHIND) { c.passed = true; advance('обгоны', 1); }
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
                    if (r.boost) { g.boost = BOOST_S; pop('M-режим!', '#81c4ff', 40, 1.2); } else { g.coins++; advance('кольца', 1); g.bonus += 100; pop('+100', '#81c4ff'); }
                }
            }
            advance('м', v * dt);
            g.score = Math.floor(g.pts) + g.bonus;
            if (g.score > best) { best = g.score; g.newBest = true; }
            if (g.reward === t || t - g.banked > 5) { g.banked = t; bank(true); }   // (the app may be closed with the video ready)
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
        for (let q = nNear; q < nFar && n < 62; q++) {
            const d = q * SEG - g.dist;
            // far off a slice is a pixel or two high: two in one, on the even boundaries (so the lane dashes and the
            // ground's shades, which go in pairs, stay where they are)
            if (d > (lite ? 24 : PAIRS) && (q & 1)) continue;
            B.d[n++] = d;
        }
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
        if (tunnelAt(zm)) return tunnelSlice(cv, j, dA - dB > SEG * 1.5 ? n - 1 : n);   // (a pair: its first slice, the one with the lamps)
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
        // Wheel tracks and wet-road highlights follow the projected curve.
        if (kind === MAIN && j < 8 && !st.side && !lite) {
            for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b += 2) {
                const p = a * LANE_W + b * 0.79;
                band(cv, j, p - 0.13, p + 0.13, p - 0.13, p + 0.13, RGB(0, 3, 11, 17));
            }
            if (L.lit) {
                const glow = hash(n, st.seed) * 36 + 10;
                band(cv, j, -4.91, -4.22, -4.91, -4.22, RGB(95, 191, 255, glow));
                band(cv, j, 4.22, 4.91, 4.22, 4.91, RGB(255, 165, 87, glow));
            }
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
        if (sc < 5) { cv.circle(x - 0.2 * sc, y - 3.5 * sc, 1.9 * sc, c1); cv.circle(x + 0.4 * sc, y - 4.1 * sc, 1.5 * sc, c2); return; }
        cv.circle(x, y - 3.8 * sc, 1.9 * sc, c1); cv.circle(x - 1.0 * sc, y - 3.1 * sc, 1.3 * sc, c1);
        cv.circle(x + 1.0 * sc, y - 3.2 * sc, 1.35 * sc, c2); cv.circle(x + 0.3 * sc, y - 4.5 * sc, 1.2 * sc, c2);
    }
    function pine(cv, x, y, sc, k, L, snowy) {
        cv.fillRect(x - 0.15 * sc, y - 1.2 * sc, 0.3 * sc, 1.2 * sc, mix([80, 56, 36], L.fog, k));
        const c = mix(snowy ? [28, 66, 54] : [34, 86, 52], L.fog, k), w = mix([244, 248, 255], L.fog, k * 0.7);
        FIRS.forEach((t, i) => {
            if (sc < 5 && i === 1) return;                // (far off: two tiers)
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
        if (sc < 5) cv.line(x, y, tx, ty, Math.max(1.5, 0.42 * sc), tr);
        else cv.polyline([[x, y], [x + s * 0.4 * sc, y - H * 0.35], [x + s * 1.0 * sc, y - H * 0.7], [tx, ty]], Math.max(1.5, 0.42 * sc), tr);
        LEAVES.forEach((f, i) => {
            if (sc < 5) { if (i !== 1 && i !== 4) cv.line(tx, ty, tx + f[0] * 0.85 * sc, ty + (f[1] + 0.3) * sc, Math.max(1.5, 0.5 * sc), lf); return; }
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
            cv.roundRect(x - cw / 2, y - 9.7 * sc, cw, 1.4 * sc, 0.3 * sc, mix([11, 14, 20], L.fog, k));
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
    // Rear view of the G20 LCI. Coordinates use metres above the road, with body roll around the rear axle.
    function veh(cv, x, y, sc, c, k, L) {
        if (sc > (lite ? 70 : 34)) return bmw(cv, x, y, sc, 0, { lit: L.lit });
        const w = sc * 0.94;
        cv.roundRect(x - w, y - sc * 1.02, w * 2, sc, sc * 0.18, mix([9, 11, 16], L.fog, k));
        q4(cv, x - w * 0.9, y - sc, x - w * 0.6, y - sc * 1.42, x + w * 0.6, y - sc * 1.42,
            x + w * 0.9, y - sc, mix([27, 37, 54], L.fog, k));
        if (sc > 7) {
            cv.line(x - w * 0.57, y - sc * 1.4, x + w * 0.57, y - sc * 1.4, sc * 0.055, mix([114, 128, 145], L.fog, k));
            cv.fillRect(x - w * 0.26, y - sc * 0.72, w * 0.52, sc * 0.14, mix([214, 223, 231], L.fog, k));
        }
        for (let s = -1; s <= 1; s += 2) {
            const a = x + s * w * 0.91, b = x + s * w * 0.48, top = y - sc * 0.93;
            cv.polyline([[a, top], [a - s * 0.11 * w, top + 0.13 * sc], [b, top + 0.09 * sc]],
                Math.max(1.3, sc * 0.052), mix([255, 29, 47], L.fog, k * 0.75));
            if (L.lit && sc > 5) cv.circle(x + s * w * 0.74, top, sc * 0.28, RGB(255, 26, 32, 37));
        }
    }
    function bmw(cv, x, y, sc, lean, fx) {
        const X = (a, z) => x + a * sc + (z - 0.15) * lean, Y = (z) => y - z * sc;
        const bar = (a, z, w, h, r, col) => cv.roundRect(X(a, z), Y(z), w * sc, h * sc, r * sc, col);
        const strip = (z, a, z2, b, color) => q4(cv, X(-a, z), Y(z), X(a, z), Y(z), X(b, z2), Y(z2), X(-b, z2), Y(z2), color);
        const ink = RGB(5, 6, 9), glass = RGB(13, 19, 28), light = RGB(165, 181, 200);
        const glint = 0.5 + 0.5 * Math.sin(g.dist * 0.16), fine = sc > 72;
        const metal = RGB(56 + 30 * glint, 68 + 33 * glint, 85 + 40 * glint);
        bar(-1.06, 0.102, 2.12, 0.174, 0.087, RGB(0, 0, 0, 105));
        bar(-0.92, 0.075, 1.84, 0.094, 0.047, RGB(0, 0, 0, 165));
        for (let s = -1; s <= 1; s += 2) {
            bar(s * 0.789 - 0.124, 0.394, 0.248, 0.398, 0.046, ink);
            bar(s * 0.79 - 0.08, 0.29, 0.16, 0.248, 0.025, RGB(15, 16, 19));
            bar(s * 0.921 - 0.104, 1.049, 0.208, 0.087, 0.043, ink);
            if (fine) bar(s * 0.94 - 0.064, 1.04, 0.128, 0.014, 0.006, metal);
        }
        // Curved roofline, shark fin, shaded window, headrests and heating wires.
        strip(1.398, 0.043, 1.465, 0.012, ink);
        if (fine) strip(1.384, 0.49, 1.412, 0.32, metal);
        strip(1.357, 0.572, 1.389, 0.49, RGB(54, 63, 78));
        strip(1.028, 0.851, 1.358, 0.571, ink);
        strip(1.047, 0.737, 1.336, 0.529, RGB(41, 55, 71));
        strip(1.045, 0.735, 1.24, 0.599, glass);
        if (fine) for (let i = -1; i <= 1; i++) bar(i * 0.377 - 0.095, 1.157 - (i === 0 ? 0.025 : 0), 0.19, 0.109, 0.035, RGB(9, 13, 20));
        if (fine) for (let j = 0; j < 6; j++) {
            const h = 1.076 + 0.04 * j, w = 0.692 - j * 0.026;
            cv.line(X(-w, h), Y(h), X(w, h), Y(h), 0.65, RGB(222, 217, 210, 44));
        }
        bar(-0.148, 1.331, 0.296, 0.019, 0.008, fx.brake ? RGB(255, 85, 52) : RGB(103, 9, 20));
        // Black Sapphire paint, deck lid, shadow below the lip, lower bumper and diffuser.
        strip(0.156, 0.788, 0.242, 0.906, ink);
        strip(0.242, 0.906, 0.51, 0.94, RGB(15, 18, 23));
        strip(0.51, 0.94, 0.856, 0.934, RGB(8, 10, 16));
        strip(0.856, 0.934, 1.03, 0.851, RGB(21, 26, 36));
        strip(1.021, 0.848, 1.052, 0.737, metal);
        if (fine) { strip(0.996, 0.886, 1.03, 0.855, ink); strip(0.962, 0.78, 0.987, 0.878, RGB(48, 55, 68)); }
        strip(0.736, 0.421, 0.796, 0.5, RGB(25, 30, 39));
        strip(0.598, 0.379, 0.738, 0.421, ink);
        strip(0.515, 0.911, 0.54, 0.747, metal);
        strip(0.431, 0.871, 0.51, 0.912, RGB(24, 28, 36));
        strip(0.185, 0.834, 0.36, 0.55, ink);
        if (fine) for (let i = -2; i <= 2; i++) bar(i * 0.155 - 0.01, 0.3, 0.02, 0.134, 0.008, RGB(52, 58, 66));
        for (let s = -1; s <= 1; s += 2) {
            const q = (a,b,c,d,e,f,h,j,col) => q4(cv, X(s*a,b),Y(b), X(s*c,d),Y(d), X(s*e,f),Y(f), X(s*h,j),Y(j),col);
            const line = (a,b,c,d,t,col) => cv.line(X(s*a,b),Y(b),X(s*c,d),Y(d),t*sc,col);
            if (fine) line(0.563,1.345,0.806,1.045,0.014,metal);
            if (fine) q(0.36,1.32, 0.47,1.32, 0.54,1.06, 0.23,1.06, RGB(186,219,255,14 + glint*19));
            q(0.909,0.753, 0.932,0.769, 0.925,0.52, 0.736,0.551, RGB(37,44,57));
            if (fine) { line(0.922,0.709,0.909,0.543,0.015,metal); line(0.53,0.808,0.449,0.558,0.01,RGB(50,55,67)); }
            q(0.743,0.47, 0.912,0.495, 0.882,0.293, 0.661,0.368, ink);
            line(0.84,0.453,0.813,0.346,0.031,RGB(164,11,27));
            // Smoked two-piece lamps, broad outer turn and thin inner LED ribbon.
            q(0.938,0.956, 0.42,0.924, 0.462,0.816, 0.905,0.761, RGB(61,5,16));
            q(0.902,0.941, 0.48,0.912, 0.508,0.86, 0.837,0.829, ink);
            if (fine) line(0.919,0.945,0.442,0.918,0.013,RGB(206,13,36));
            const red = fx.brake ? RGB(255,91,59) : RGB(255,14,42);
            line(0.905,0.933,0.848,0.807,0.052,red);
            line(0.863,0.811,0.45,0.853,0.034,red);
            if (fine) { line(0.842,0.81,0.49,0.849,0.01,RGB(255,172,146)); line(0.663,0.937,0.65,0.805,0.011,ink); }
            if (fx.lit || fx.brake) {
                line(0.888,0.874,0.503,0.86,0.158,RGB(255,23,36,fx.brake ? 74 : 28));
                q(0.86,0.019,0.63,0.021,0.521,-0.21,0.99,-0.18,RGB(255,18,23,fx.brake ? 55 : 18));
            }
            q(0.505,0.296,0.852,0.323,0.812,0.171,0.572,0.171, light);
            q(0.534,0.281,0.825,0.303,0.795,0.193,0.583,0.193, ink);
            if (fine) line(0.611,0.211,0.776,0.211,0.014,metal);
            if (fx.boost) cv.circle(X(s*0.678,0.23),Y(0.23),sc*(0.073+0.017*Math.cos(g.t*35+s)),RGB(126,201,255,221));
        }
        const bx = X(0,0.888), by = Y(0.888), br = sc * 0.051;
        cv.circle(bx,by,br,light); cv.circle(bx,by,br*0.86,ink); cv.circle(bx,by,br*0.683,RGB(242,245,255));
        if (br > 2) for (let j = 0; j < 2; j++) cv.arc(bx,by,0,br*0.68,180*j,90+180*j,RGB(25,117,221));
        bar(-0.272,0.736,0.544,0.119,0.013,RGB(219,224,227));
        bar(-0.269,0.736,0.049,0.119,0.009,RGB(21,64,156));
        if (sc > 65) {
            cv.text('M  G 340', X(0.024,0.65), Y(0.645), sc*0.092, ink, { literal:true, font:'bold', align:'center' });
            for (let j=0;j<3;j++) bar(0.54+j*0.025,0.735,0.023,0.056,0.002,mix(KERB[j],KERB[j],0));
            cv.text('M340i', X(0.625,0.678),Y(0.676),Math.max(8,sc*0.067),RGB(220,222,226),BOLD);
        }
    }
    function me(cv, L, inTunnel) {
        at(DP);
        const sc = V.F / DP, y = V.hy + (V.K - AE * V.F) / DP;
        carX = V.cx + (g.x + AO) * sc; carY = y;
        const lean = clamp(((g.lane - 1) * LANE_W - g.x) / LANE_W, -1, 1) * -0.07 * sc;
        const wob = g.mode === 'crash' ? Math.sin(g.t * 40) * 6 * g.shake : 0;
        bmw(cv, carX + wob, carY, sc * 1.18, lean + wob * 0.5, { brake: g.mode === 'crash', boost: g.vb > 1, lit: L.lit || inTunnel });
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
        case 'port': {
            stars(cv, w, hy, 0.55, '#ffffff99', '#ffffff66');
            const sx = sunX(0.7, w);
            cv.circle(sx, hy-56, 75, '#ff9d473a'); cv.circle(sx, hy-56, 43, '#ffdfab');
            for (let i=0; i<7; i++) {
                const x = wrap(i * SPAN/7 - g.bg*0.24) - 75, y = hy-88-(i%3)*19;
                if (x > w+110) continue;
                const c = '#182132';
                cv.fillRect(x-65, hy-25, 185, 26, c);
                for (let k=0; k<7; k++) cv.fillRect(x-56+22*k, hy-19, 9, 5, '#ffa54c');
                cv.line(x-32, hy, x, y, 10, c); cv.line(x+42, hy, x+8, y, 10, c);
                cv.line(x-54, y, x+123, y, 9, c); cv.line(x-51, y, x+4, y-44, 3, c);
                cv.line(x+4,y-44,x+112,y,3,c); cv.line(x+4,y-44,x+4,y,6,c);
                cv.circle(x+4,y-44,3,'#ff533a');
                cv.line(x+82,y,x+82,y+30,2,c); cv.fillRect(x+62,y+30,40,15,'#382636');
            }
            break;
        }
        case 'wind': {
            clouds(cv,w,hy,'#ffebc3'); ridge(cv,BK.hills.far,0.12,hy,w,'#a27467');
            for (let i=0;i<8;i++) {
                const x=wrap(i*SPAN/8 - g.bg*0.22), y=hy-110+25*Math.cos(i);
                if (x>w+60) continue;
                cv.line(x,hy,x,y,6,'#564550');
                for (let j=0;j<3;j++) {
                    const a = g.t*0.78 + i*2 + j*2*Math.PI/3;
                    cv.line(x,y,x+Math.cos(a)*51,y+Math.sin(a)*51,4,'#564550');
                }
                cv.circle(x,y,5,'#edc69b');
            }
            ridge(cv,BK.hills.near,0.32,hy,w,'#343f3c'); break;
        }
        case 'aurora': {
            stars(cv,w,hy,1,'#ffffffcd','#dce7ff99');
            const cols = lite ? 24 : 40;
            for (let j=0; j<2; j++) for (let i=0; i<cols; i++) {
                const a=i*8.96/cols+g.t*0.28+j*1.8, x=w*i/cols, y=hy*(0.41+0.16*Math.cos(a)+j*0.15);
                cv.gradientRect(x,y-106,w/cols,110,j ? AURORA_BLUE : AURORA_GREEN);
            }
            ridge(cv,BK.peaks.far,0.13,hy,w,'#34566f','#b5dbed');
            ridge(cv,BK.peaks.near,0.27,hy,w,'#152a48','#7d9bb9'); break;
        }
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
        if (!g.wx || g.wx.kind !== kind) { const a = []; for (let i = 0; i < 56; i++) a.push({ x: rnd() * w, y: rnd() * h, s: 1.5 + rnd() * 2.5, v: 0.5 + rnd() * 0.8, ph: rnd() * 6.3 }); g.wx = { kind, a }; }
        const sp = (g.v + g.vb) / 40;
        g.wx.a.forEach((p, i) => {
            if (lite && (i & 1)) return;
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
        if (g.mode !== 'ready') {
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
        // the middle: the invitation; a fork coming; a crash's score
        const mx = w / 2, my = h * 0.2, st = stageAt(g.dist), toF = st.side ? -1 : st.zf - g.dist;
        if (g.mode === 'ready') {
            cv.roundRect(mx - 330, my, 660, 128, 24, '#000000b8');
            cv.text('Пока видео грузится — прокатимся?', mx, my + 50, 30, '#ffffff', { literal: true, font: 'bold', align: 'center' });
            hint(cv, 'На стоянке · кнопки руля или касание', mx, my + 98, 24, '#c8d2e6');
            if (best) cv.text('Рекорд ' + num(best), mx, my + 160, 22, '#aab4c8', { literal: true, align: 'center' });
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
            const a = g.t - g.banner.t, al = clamp(Math.min(a / 0.3, (3 - a) / 0.5), 0, 1), by = my + 74;
            cv.alpha(al);
            cv.text(g.banner.text.toUpperCase(), mx, by + 50, 54, '#ffffff', { literal: true, font: 'bold', align: 'center', spacing: 4 });
            for (let i = 0; i < 3; i++) cv.fillRect(mx - 90 + i * 60, by + 70, 60, 6, i === 0 ? '#81c4ff' : i === 1 ? '#1c5fa0' : '#e7222e');
            cv.alpha(1);
        }
        // Courier campaign. The goal survives short loads, crashes and app restarts.
        if (w >= 1030 && g.mode !== 'crash') {
            const task = mission(), right = w-24, px = right-348, py = h-201, amount = Math.floor(progress);
            cv.roundRect(px,py,348,95,18,'#060b14dd');
            cv.text((chapter%ROUTE.length+1) + '/' + ROUTE.length + '  ' + task[1],px+18,py+33,24,'#ffffff',BOLD);
            cv.text(LOCS[st.loc].name,px+18,py+64,19,'#a2c5ea',LIT);
            cv.text(amount + '/' + goal() + ' ' + task[2],right-18,py+64,18,'#eef4ff',{literal:true,align:'right'});
            cv.roundRect(px+18,py+77,312,5,2.5,'#384254');
            if (progress>0) cv.roundRect(px+18,py+77,Math.max(5,312*progress/goal()),5,2.5,'#78c9ff');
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

    // is the screen keeping up? (a run only: a still page is drawn less often on purpose)
    function pace(ms) {
        if (lite || g.mode !== 'run' || ms <= 0 || ms > 200) { slowN = slowT = 0; return; }
        slowT += ms;
        if (++slowN < SLOW_FRAMES) return;
        if (slowT / slowN > SLOW_MS) { lite = true; if (o.log && o.log.info) o.log.info('race: ' + Math.round(slowT / slowN) + ' ms a frame - less detail'); }
        fps = Math.round(1000 * slowN / slowT); slowN = slowT = 0;
    }
    // one frame: the time since the last one moves the world (at most 50 ms: a stall doesn't teleport the traffic)
    function draw(cv, w, h, opts) {
        opts = opts || {};
        const t = now();
        if (!g || t - lastT > GONE_MS) { bank(); fresh(); lastT = t; }
        const raw = Math.min(0.05, Math.max(0, (t - lastT) / 1000));
        pace(t - lastT);
        // the frames come evenly, the moments this runs don't (a few ms early or late, the clock in whole ms): the world
        // moves by the mean frame time, what is left over goes in bit by bit
        mean = mean && Math.abs(raw - mean) < 0.012 ? mean + (raw - mean) * 0.1 : raw;
        owed += raw;
        const dt = Math.abs(owed - mean) > 0.03 ? owed : Math.max(0, mean + (owed - mean) * 0.15);
        owed -= dt;
        step(dt);
        lastT = t;
        scene(cv, w, h, opts, dt);
    }
    return {
        draw, press, tap,
        finish() { bank(); g = null; },

        best: () => best,
        speed: () => ({ fps, lite }),   // how it ran (the frames a second of the last 90, less detail or not)
        state: () => {
            if (!g) return null;
            const st = stageAt(g.dist);
            return { chapter, progress, mode: g.mode, lane: g.lane, x: g.x, v: g.v + g.vb, score: g.score, cars: g.cars.length, rings: g.items.length, carX, carY,
                loc: stageAt(g.dist - 8).loc, stage: st.k, side: st.side, toFork: st.side ? -1 : st.zf - g.dist, boost: g.boost };
        },
        // tests: a car right in front of ours, in its lane; the fork dz m ahead (the traffic gone); a boost taken
        test: {
            peek: () => g,
            block: () => { if (g) g.cars.push({ x: (g.lane - 1) * LANE_W, z: g.dist + DP + CAR_L, w: CAR_W, born: g.t }); },
            fork: (dz) => { if (!g) return; const st = g.stages[g.stages.length - 1]; g.dist = st.zf - dz; g.cars = []; g.items = []; },
            boost: () => { if (g) g.boost = BOOST_S; },
            stages: () => (g ? g.stages : []),
        },
    };
};
