'use strict';
/**
 * The phone bridge in the app (service 0.5.18, cap bridge): the owner's phone controls the car over the internet,
 * through his server (the service's bridge.js). The app tells the service its part of what the phone shows (the page
 * on screen, what plays next, the player's switches) and carries out the phone's actions (`bridge_do`) through the
 * same functions taps use. Browsing on the phone never moves the car's screen; `open` does, on purpose.
 *
 *   const bridge = require('./bridge')({ model, send, snapshot, act, log });
 *   bridge.onMsg(m)    every daemon event: bridge (status), bridge_do (an action)
 *   bridge.tick()      from the render loop: the snapshot sent when it changed (at most twice a second)
 *   bridge.state       {on, online, phones, url} as the service said it
 *   act: { play(id, items), toggle(), pause(), resume(), next(), prev(), close(), seek(ms), skip(ms), quality(q),
 *          fill(on), repeat(on), audioOnly(on), learnPanel(on), open(page, q, id), download(id), remove(id),
 *          setting(key, value), voice() }
 */
const VID_RE = /^[\w-]{11}$/;

module.exports = function bridgePage(o) {
    const st = { on: false, online: false, phones: 0, url: null, known: false };
    let sent = null, sentAt = 0;
    const page = {
        state: st,
        onMsg(m) {
            if (m.ev === 'hello') { sent = null; return; }   // a new connection: the snapshot again
            if (m.ev === 'bridge') {
                st.known = true;
                st.on = m.on === true; st.online = m.online === true;
                st.phones = Number.isSafeInteger(m.phones) && m.phones >= 0 ? m.phones : 0;
                st.url = typeof m.url === 'string' && /^https:\/\/[\w./-]+$/.test(m.url) ? m.url : null;
                return;
            }
            if (m.ev !== 'bridge_do' || typeof m.do !== 'string') return;
            const a = o.act;
            try {
                switch (m.do) {
                case 'play': if (VID_RE.test(String(m.id))) a.play(m.id, Array.isArray(m.items) ? m.items : []); break;
                case 'toggle': a.toggle(); break;
                case 'pause': a.pause(); break;
                case 'resume': a.resume(); break;
                case 'next': a.next(); break;
                case 'prev': a.prev(); break;
                case 'close': a.close(); break;
                case 'seek': if (Number.isFinite(m.ms)) a.seek(m.ms); break;
                case 'skip': if (Number.isFinite(m.ms)) a.skip(m.ms); break;
                case 'quality': a.quality(String(m.q)); break;
                case 'fill': a.fill(m.on === true); break;
                case 'repeat': a.repeat(m.on === true); break;
                case 'audio_only': a.audioOnly(m.on === true); break;
                case 'learn_panel': a.learnPanel(m.on === true); break;
                case 'open': a.open(String(m.page), typeof m.q === 'string' ? m.q : '', typeof m.id === 'string' ? m.id : ''); break;
                case 'download': if (VID_RE.test(String(m.id))) a.download(m.id); break;
                case 'remove': if (VID_RE.test(String(m.id))) a.remove(m.id); break;
                case 'setting': a.setting(String(m.key), m.value === true); break;
                case 'voice': break;   // (0.7.20) the car's microphone is not used: the phone page records by itself
                default: return;
                }
                o.log.info('phone: ' + m.do);
            } catch (e) { o.log.error('phone ' + m.do, e); }
        },
        tick() {
            if (!o.model.connected || !o.model.can('bridge') || !st.on) return;
            const now = Date.now();
            if (now - sentAt < 500) return;
            const s = JSON.stringify(o.snapshot());
            if (s === sent) return;
            if (o.send({ cmd: 'bridge_state', s: JSON.parse(s) })) { sent = s; sentAt = now; }
        },
        // the "Phone control over the internet" setting
        setOn(on) { if (o.model.can('bridge')) o.send({ cmd: 'bridge', on: !!on }); },
        line() {
            if (!st.on) return 'Phone control is off (Settings)';
            if (!st.online) return 'Connecting to the server...';
            return st.phones ? 'Phone connected' : 'Waiting for the phone';
        }
    };
    return page;
};
