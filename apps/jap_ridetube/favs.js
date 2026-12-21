'use strict';
/**
 * The owner's favourite channels (0.7.22): History's second tab. The list (categories, their channels, each channel's newest
 * videos) is kept on the owner's server (tools/mgu-youtube: favs.php, edited on the phone page) and asked for through the
 * browser's relay (cap browser): `browse` {op: 'open', url: 'mgu:fav:list'} -> ev browser {seq, favs: {rev, cats}}. The
 * server reads the channels' public feeds itself, so nothing here needs the account.
 *
 *   const favs = require('./favs')({ model, send, redraw });
 *   favs.onMsg(m)      every daemon event
 *   favs.load(force)   asks for the list when there is none, it is older than FRESH_MS, or force
 *   favs.state         { cats: [{ title, chans: [{ id, title, items: [{ id, title, channel, duration_s, meta }] }] }] | null,
 *                        loading, error: null | 'old' | 'service' | 'net' | <the server's word> }
 */
const CHAN_RE = /^UC[\w-]{22}$/, VID_RE = /^[\w-]{11}$/;
const SEQ0 = 900000000;             // (the browser page counts its own requests from 1)
const FRESH_MS = 10 * 60 * 1000, WAIT_MS = 30000, AGAIN_MS = 10000;
const text = (x, n) => (typeof x === 'string' ? x.slice(0, n) : '');

function take(f) {
    const cats = f && Array.isArray(f.cats) ? f.cats : null;
    if (!cats) return null;
    return cats.slice(0, 24).filter((c) => c && typeof c.title === 'string' && c.title && Array.isArray(c.chans)).map((c) => ({
        title: text(c.title, 40),
        chans: c.chans.slice(0, 60).filter((ch) => ch && CHAN_RE.test(String(ch.id))).map((ch) => {
            const name = text(ch.title, 80) || ch.id;
            return { id: ch.id, title: name, items: (Array.isArray(ch.items) ? ch.items : []).slice(0, 8).filter((v) => v && VID_RE.test(String(v.id)))
                .map((v) => ({ id: v.id, title: text(v.title, 200) || v.id, channel: name, duration_s: null, meta: v.ago ? [text(v.ago, 30)] : [] })) };
        })
    }));
}

module.exports = function favs(o) {
    const st = { cats: null, loading: false, error: null, at: 0, asked: 0, seq: 0, n: 0 };
    return {
        state: st,
        load(force) {
            const now = Date.now();
            if (st.loading && now - st.asked < WAIT_MS) return;
            if (!force && (st.cats && now - st.at < FRESH_MS || st.error && now - st.asked < AGAIN_MS)) return;
            st.asked = now;
            if (!o.model.connected) return;
            if (!o.model.can('browser')) { st.error = 'old'; return; }
            st.seq = SEQ0 + (++st.n);
            st.error = null;
            st.loading = !!o.send({ cmd: 'browse', seq: st.seq, op: 'open', url: 'mgu:fav:list' });
            if (!st.loading) st.error = 'service';
            o.redraw();
        },
        onMsg(m) {
            if (m.ev === 'hello') { st.loading = false; return; }
            if (m.ev !== 'browser' || !st.loading || m.seq !== st.seq) return;
            st.loading = false;
            const cats = m.error ? null : take(m.favs);
            // (the model knows a video by its lists: these become one of them, else no thumbnail is asked for)
            if (cats) { st.cats = cats; st.at = Date.now(); st.error = null; o.model.favs = [].concat.apply([], [].concat.apply([], cats.map((c) => c.chans.map((ch) => ch.items)))); if (o.model._prune) o.model._prune(); } else st.error = m.net ? 'net' : text(String(m.error || 'bad answer'), 60);
            o.redraw();
        }
    };
};
module.exports.take = take;
