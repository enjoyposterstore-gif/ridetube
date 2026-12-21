'use strict';
/*
 * (0.7.24) What the player shows while a video prepares, in place of the game of 0.7.13 - 0.7.23: YouTube logos
 * that come up, crack and fly apart in shards, one after another; the video's progress in the bottom right corner.
 * Nothing to steer: the rocker and a finger keep their player meaning.
 *
 * A logo is a red rounded plate with the white play triangle. Its shards are cut once (a jittered grid, each cell
 * in two triangles, the play triangle in four) and kept; a frame only moves, turns and fades them. Everything is a
 * function of the time since the first frame, so a frame costs the same whenever it is drawn: about 160 quads and
 * a dozen other shapes, a sixth of the game's.
 *
 *   const fx = require('./shatter')({ now });   // now: tests
 *   fx.draw(cv, w, h, { left, pct, text, color });
 *   fx.finish();                                 // the video is ready: the next one starts afresh
 *   fx.state();                                  // tests: { t, logos: [{ slot, phase: 'whole' | 'shards', n }] }
 */
const LIT = { literal: true };
const CYCLE = 3300;          // one logo's life, ms: in, whole, cracks, the break, the shards' flight, a pause
const IN_MS = 380;           // it grows to its size
const CRACK_MS = 320;        // the cracks run, before the break
const BREAK_MS = 1150;       // the break
const FLY_MS = 1750;         // the shards' flight
const GONE_MS = 1500;        // not drawn for this long: the next frame starts afresh
const NX = 6, NY = 4;        // the cells the plate is cut in
const LH = 0.7;              // the plate's height in its widths
const REDS = ['#ff0000', '#e30000', '#ff2b2b', '#c80000', '#ff4a4a', '#d91414'];
const SLOTS = [{ at: 0, size: 1 }, { at: CYCLE / 3, size: 0.46 }, { at: 2 * CYCLE / 3, size: 0.38 }];

function lcg(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/* One way to break a logo 1 wide, centred on 0,0: { shards: [{ c, pts, dx, dy, spin, col }], cracks: [[[x, y], ...]] } */
function cut(seed) {
    const r = lcg(seed), P = [];
    for (let j = 0; j <= NY; j++) {
        P.push([]);
        for (let i = 0; i <= NX; i++) {
            let x = i / NX - 0.5, y = (j / NY - 0.5) * LH;
            const ex = i === 0 || i === NX, ey = j === 0 || j === NY;
            if (!ex) x += (r() - 0.5) * 0.6 / NX;
            if (!ey) y += (r() - 0.5) * 0.6 * LH / NY;
            if (ex && ey) { x *= 0.9; y *= 0.86; }   // the corners, rounded off
            P[j].push([x, y]);
        }
    }
    const shards = [];
    const add = (a, b, c, col) => {
        const cx = (a[0] + b[0] + c[0]) / 3, cy = (a[1] + b[1] + c[1]) / 3;
        const ang = Math.atan2(cy, cx) + (r() - 0.5) * 1.1, sp = 0.9 + r() * 2.1;
        shards.push({ c: [cx, cy], pts: [a, b, c].map((p) => [p[0] - cx, p[1] - cy]),
            dx: Math.cos(ang) * sp, dy: Math.sin(ang) * sp * 0.8 - 0.25, spin: (r() - 0.5) * 9, col });
    };
    for (let j = 0; j < NY; j++) {
        for (let i = 0; i < NX; i++) {
            const a = P[j][i], b = P[j][i + 1], c = P[j + 1][i + 1], d = P[j + 1][i];
            const c1 = REDS[Math.floor(r() * REDS.length)], c2 = REDS[Math.floor(r() * REDS.length)];
            if (r() < 0.5) { add(a, b, c, c1); add(a, c, d, c2); } else { add(a, b, d, c1); add(b, c, d, c2); }
        }
    }
    // the play triangle, in four
    const A = [-0.105, -0.15], B = [-0.105, 0.15], C = [0.155, 0], m = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    const ab = m(A, B), bc = m(B, C), ca = m(C, A);
    [[A, ab, ca], [ab, B, bc], [ca, bc, C], [ab, bc, ca]].forEach((t, k) => add(t[0], t[1], t[2], k === 3 ? '#f2f2f2' : '#ffffff'));
    // the cracks: from the middle out to the edge along the cut
    const cracks = [];
    [[-1, -1], [1, -1], [1, 1], [-1, 1], [1, 0]].forEach((dir) => {
        let i = NX / 2, j = NY / 2;
        const path = [P[j][i]];
        while (i > 0 && i < NX && j > 0 && j < NY) {
            const both = r() < 0.45;
            if (dir[1] === 0 || both || r() < 0.6) i += dir[0];
            if (dir[1] !== 0 && (both || path.length % 2 === 0)) j += dir[1];
            i = Math.max(0, Math.min(NX, i)); j = Math.max(0, Math.min(NY, j));
            path.push(P[j][i]);
        }
        cracks.push(path);
    });
    return { shards, cracks };
}

module.exports = function (o) {
    o = o || {};
    const now = o.now || Date.now;
    const CUTS = [cut(11), cut(29), cut(53)];
    let t0 = 0, lastT = 0, seen = null;

    // a triangle as the canvas's quad: the fourth point on its last edge
    const tri = (cv, a, b, c, col) => cv.quad([a, b, c, [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2]], col);

    function whole(cv, x, y, L, t, mesh) {
        const k = Math.min(1, t / IN_MS), back = 1 + 2.2 * Math.pow(k - 1, 3) + 1.2 * Math.pow(k - 1, 2);   // (a little past its size, then back)
        const toBreak = BREAK_MS - t, shake = toBreak < CRACK_MS ? 1 - toBreak / CRACK_MS : 0;
        const s = L * Math.max(0.05, back) * (1 + 0.03 * Math.sin(t / 170)), hh = s * LH;
        x += Math.sin(t * 0.09) * 4 * shake; y += Math.cos(t * 0.13) * 3 * shake;
        cv.alpha(Math.min(1, t / 180));
        cv.roundRect(x - s * 0.62, y - hh * 0.62, s * 1.24, hh * 1.24, hh * 0.36, '#ff000018');   // its glow
        cv.roundRect(x - s / 2, y - hh / 2, s, hh, hh * 0.27, '#ff0000');
        tri(cv, [x - 0.105 * s, y - 0.15 * s], [x - 0.105 * s, y + 0.15 * s], [x + 0.155 * s, y], '#ffffff');
        if (shake > 0) {
            mesh.cracks.forEach((path, i) => {
                const upto = Math.min(path.length, 1 + Math.ceil(shake * (path.length - 1) + i * 0.2));
                if (upto > 1) cv.polyline(path.slice(0, upto).map((p) => [x + p[0] * s, y + p[1] * s]), Math.max(1.5, L / 110), '#ffffffd0');
            });
        }
        cv.alpha(1);
    }

    function shards(cv, x, y, L, t, mesh) {
        const u = t / 1000, d = (1 - Math.exp(-2.4 * u)) / 2.4, fall = 0.5 * 0.7 * u * u;
        const size = 1 - 0.4 * Math.min(1, u / (FLY_MS / 1000)), a = u < 0.75 ? 1 : Math.max(0, 1 - (u - 0.75) / (FLY_MS / 1000 - 0.75));
        if (u < 0.3) {   // the flash and its ring
            const f = u / 0.3, rr = L * (0.35 + 1.5 * f);
            cv.alpha(0.55 * (1 - f));
            cv.arc(x, y, rr - L * 0.05 * (1 - f) - 2, rr, 0, 360, '#ffffff');
            if (u < 0.1) cv.circle(x, y, L * 0.55, '#ffffff');
        }
        if (a <= 0) { cv.alpha(1); return 0; }
        cv.alpha(a);
        const S = mesh.shards;
        for (let i = 0; i < S.length; i++) {
            const sh = S[i], px = x + (sh.c[0] + sh.dx * d) * L, py = y + (sh.c[1] + sh.dy * d + fall) * L;
            const an = sh.spin * d * 1.7, co = Math.cos(an) * L * size, si = Math.sin(an) * L * size, p = sh.pts;
            tri(cv, [px + p[0][0] * co - p[0][1] * si, py + p[0][0] * si + p[0][1] * co],
                [px + p[1][0] * co - p[1][1] * si, py + p[1][0] * si + p[1][1] * co],
                [px + p[2][0] * co - p[2][1] * si, py + p[2][0] * si + p[2][1] * co], sh.col);
        }
        cv.alpha(1);
        return S.length;
    }

    function draw(cv, w, h, opts) {
        opts = opts || {};
        const t = now();
        if (!t0 || t - lastT > GONE_MS || t < lastT) t0 = t;
        lastT = t;
        const el = t - t0, left = opts.left || 0, cx = w / 2, cy = h / 2 - 6, L0 = Math.min(300, h * 0.42);
        cv.gradientRect(0, 0, w, h, [[0, '#0b0b0d'], [1, '#1c0a0c']]);
        seen = { t: el, logos: [] };
        // the small ones first: the big one's shards fly over them
        for (let k = SLOTS.length - 1; k >= 0; k--) {
            const sl = SLOTS[k], e = el - sl.at;
            if (e < 0) continue;
            const n = Math.floor(e / CYCLE), tt = e - n * CYCLE;
            if (tt > BREAK_MS + FLY_MS) continue;
            const r = lcg(n * 7919 + k * 104729 + 17), mesh = CUTS[(n + k) % CUTS.length], L = L0 * sl.size;
            let x = cx, y = cy;
            if (k) {   // somewhere beside the big one, a side each
                const side = k === 1 ? (n % 2 ? 1 : -1) : (n % 2 ? -1 : 1), room = side < 0 ? cx - L0 * 0.75 - left - L : w - L - (cx + L0 * 0.75);
                x = cx + side * (L0 * 0.75 + L / 2 + Math.max(0, room) * r());
                y = h * (0.26 + 0.5 * r());
            }
            if (tt < BREAK_MS) { whole(cv, x, y, L, tt, mesh); seen.logos.push({ slot: k, phase: 'whole', n: 0 }); } else seen.logos.push({ slot: k, phase: 'shards', n: shards(cv, x, y, L, tt - BREAK_MS, mesh) });
        }
        // bottom right: the video's progress
        const pct = Math.max(0, Math.min(100, opts.pct || 0)), text = opts.text || '', pw = Math.max(300, cv.textWidth(text, 22, LIT) + 44), px0 = w - 24 - pw, py = h - 24 - 72;
        cv.roundRect(px0, py, pw, 72, 18, '#000000b0');
        cv.text(text, px0 + 22, py + 32, 22, '#ffffff', LIT);
        cv.roundRect(px0 + 22, py + 48, pw - 44, 8, 4, '#ffffff2e');
        if (pct > 0) cv.roundRect(px0 + 22, py + 48, Math.max(8, (pw - 44) * pct / 100), 8, 4, opts.color || '#ff0000');
    }

    return { draw, finish() { t0 = 0; seen = null; }, state: () => seen, test: { cuts: CUTS, BREAK_MS, FLY_MS, CYCLE } };
};
