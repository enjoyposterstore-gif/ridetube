'use strict';
/**
 * Can an app's claims reach the screen's left edge? The renderers (the Store's mgu-render, and idrive7-renderd, the
 * same program) divert a tap to the app only inside their touch_area. Its default on iDrive 7 ("auto") left the
 * HMI's back column (x < 84) to the HMI, which closes the app when touched there; from mgu-render 0.6.25 on it is the
 * whole screen (wideAuto). No message says the area, so it is read the way the renderer reads it: -c FILE and -s key=value
 * in order; the local conf, read last by some builds only, may narrow it but never widens it.
 * Which renderer: the one the app is connected to (leftEdge's sock). Another one beside it diverts only what its own apps
 * claim, so its area says nothing about ours (0.7.19: an idrive7-renderd at its old default kept the menu off the edge
 * though mgu-render drew the app). Not told which: every renderer that routes touch must give the whole width. One unknown
 * or unreadable counts as not (the app then keeps out of x < 84), but for the Store's, see there.
 */
const fs = require('fs');

const LOCAL = '/var/opt/mgu-render/mgu-render.local.conf';
const NAMES = ['mgu-render', 'mgu-renderd'];
// the Store's renderer: its socket, its conf
const STORE = '/run/mgu-render/render.sock', STORE_CONF = '/var/opt/mgu-render/current/mgu-render.conf';

/** A conf file's text -> { touch_area, touch, local_conf } as written (the last line of each wins). */
function confKeys(text) {
    const o = {};
    String(text).split('\n').forEach((l) => {
        const m = /^\s*(touch_area|touch|local_conf)\s*=\s*(.*?)\s*$/.exec(l);
        if (m) o[m[1]] = m[2];
    });
    return o;
}

/**
 * Is "auto" the whole iDrive 7 screen in the renderer this conf came with? mgu-render says so in the conf's own comment
 * ("auto: 0,0,1920,720 on 1920x720"; up to 0.6.24 "auto: 84,0,1836,720"); without that comment, its version beside it.
 */
function wideAuto(file, text, read) {
    const c = /\bauto:\s*(\d+),\d+,\d+,\d+ on 1920x720/.exec(text);
    if (c) return Number(c[1]) === 0;
    let j = null;
    try { j = JSON.parse(read(file.replace(/[^/]*$/, 'component.json'))); } catch (e) { return false; }
    const v = j && j.id === 'mgu-render' && /^(\d+)\.(\d+)\.(\d+)/.exec(String(j.version));
    return !!v && Number(v[1]) * 1e6 + Number(v[2]) * 1e3 + Number(v[3]) >= 6025;   // 0.6.25
}

/** "0,0,1920,720" -> [0, 0, 1920, 720]; "auto" or anything else -> null (spaces inside a number too, as sscanf). */
function rect(v) {
    const m = /^(-?\d+)\s*,\s*(-?\d+)\s*,\s*(\d+)\s*,\s*(\d+)$/.exec(String(v || '').trim());
    return m ? m.slice(1).map(Number) : null;
}

/**
 * One renderer's command line (argv) -> 'full' (its area is the whole screen), 'off' (it routes no touch) or
 * 'clipped' (auto, part of the screen, or not readable). read(path) returns a file's text, null when the file is
 * absent, or undefined when it can't be read (the renderer is root, the app is not). trust: what can't be read is taken as
 * the renderer's own default, the whole screen (the Store's renderer: it comes with the app, at 0.6.25 or newer); what can
 * be read counts as ever.
 */
function rendererArea(argv, width, read, height, trust) {
    let area = 'auto', touch = '1', local = LOCAL, bad = false, wide = false;
    const apply = (o) => {
        if (o.touch_area !== undefined) area = o.touch_area;
        if (o.touch !== undefined) touch = o.touch;
        if (o.local_conf !== undefined) local = o.local_conf;
    };
    for (let i = 1; i < argv.length; i++) {
        if (argv[i] === '-c' && i + 1 < argv.length) { const f = argv[++i], t = read(f); if (typeof t !== 'string') { bad = true; wide = !!trust; } else { apply(confKeys(t)); wide = wideAuto(f, t, read); } }
        else if (argv[i] === '-s' && i + 1 < argv.length) { const kv = argv[++i], k = kv.split('=')[0].trim(); const o = {}; o[k] = kv.slice(k.length + 1); apply(o); }
    }
    // the local conf comes last in the renderers that read it (not every build does: then it must not narrow the area either)
    const lt = local ? read(local) : null;
    if (lt === undefined) bad = true;
    const lk = typeof lt === 'string' ? confKeys(lt) : {};
    // off only when no reading turns it on (touch = 0 there, and the local conf, if it says, agrees)
    if (Number(touch) === 0 && (lk.touch === undefined || Number(lk.touch) === 0)) return 'off';
    if (bad && !trust) return 'clipped';
    const full = (v) => { if (wide && width === 1920 && String(v).trim() === 'auto') return true; const r = rect(v); return !!r && r[0] <= 0 && r[0] + r[2] >= width && r[1] <= 0 && (!height || r[1] + r[3] >= height); };
    if (!full(area)) return 'clipped';
    if (lk.touch_area !== undefined && !full(lk.touch_area)) return 'clipped';
    return 'full';
}

/** The running renderers' command lines, from /proc. */
function renderers() {
    const out = [];
    let pids = [];
    try { pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch (e) { return out; }
    pids.forEach((p) => {
        let a;
        try { a = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8').split('\0').filter((x, i, all) => x || i < all.length - 1); } catch (e) { return; }
        if (a.length && NAMES.indexOf(a[0].split('/').pop()) >= 0) out.push(a);
    });
    return out;
}

/**
 * { full, why }: full when the renderer at sock (the path the app is connected to) routes touch and reaches the left edge;
 * without sock, when at least one renderer routes touch and every one that does reaches it. (list, read: tests.)
 */
function leftEdge(width, list, read, height, sock) {
    read = read || ((f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : undefined; } });
    let rs = (list || renderers)(), trust = false;
    if (sock === STORE) {
        // (not seen in /proc: it runs, the app is on its socket; read as the Store installs it)
        trust = true;
        rs = rs.filter((a) => a[0].split('/').pop() === 'mgu-render');
        if (!rs.length) rs = [['mgu-render', '-c', STORE_CONF]];
    } else if (sock) {
        const at = rs.filter((a) => a.some((x) => /^\s*socket_path\s*=/.test(x) && x.split('=')[1].trim() === sock));
        if (at.length) rs = at;
    }
    const seen = {};
    const res = rs.filter((a) => { const k = a.join(' '); if (seen[k]) return false; seen[k] = 1; return true; })   // (the same renderer seen twice)
        .map((a) => [a[0].split('/').pop(), rendererArea(a, width, read, height, trust)]);
    const routing = res.filter((r) => r[1] !== 'off');
    return { full: routing.length > 0 && routing.every((r) => r[1] === 'full'), why: res.map((r) => r.join(' ')).join(', ') || 'no renderer seen' };
}

/** The socket an app is on, by its real path: the community one is a link to the Store's while no other renderer is in. */
function realSock(path) { try { return path ? fs.realpathSync(path) : null; } catch (e) { return path || null; } }

module.exports = { leftEdge, rendererArea, confKeys, realSock };
