'use strict';
// relay.js - the internet for another app of the owner's (0.6.1): Fuel Log (ep_flapclean) syncs its trips and
// fill-ups with the owner's CRM, and an app on the MGU has no internet of its own. Only this service's fetch uid goes
// out (the MGU Store's uplink lists it), so the app hands its request here and the bridge child sends it.
//
// One socket for the one app: <socket dir>/fuellog.sock, owned by that app's uid alone (MainApp's registry, checked as
// for ctl.sock), 0600; while its uid is not known, root only (never shared). JSON lines:
//   -> {id, body}            body: the request's JSON (a string or an object), at most MAX_IN bytes on the line
//   <- {id, status, body}    the server's answer (body: its text)
//   <- {id, error}
// Only POST, only to the one address the relay was made for (the app cannot name another), one request at a time.
const fs = require('fs');
const net = require('net');
const path = require('path');

const MAX_IN = 2 << 20;          // a line from the app (Fuel Log sends at most 300 records a round: ~150 KB)
const TIMEOUT_MS = 30000;
const IDLE_MS = 60000;           // a connection that says nothing this long is closed

const APPS = [{
    app: 'ep_flapclean', name: 'fuellog.sock',
    url: 'https://crmka.ecom-course.online/tools/car-parts/trips/api.php',
}];

// o = { log(line), sock, app, url, uid() -> the app's uid | null, request(method, url, headers, body, timeoutMs)
//       -> {status, body}, ua, chown (tests) }
function Relay(o) {
    this.o = o;
    this.log = o.log || function () {};
    this.server = null;
    this.owner = undefined;      // the uid the socket is locked to: 0 root only, undefined before listen
    this.err = null;
    this.busy = false;
    this.served = 0;
    this.failed = 0;
}

Relay.prototype.start = function () {
    const sock = this.o.sock;
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    this.server = net.createServer((c) => this.onClient(c));
    this.server.on('error', (e) => this.log('relay ' + this.o.app + ': ' + e.message));
    this.server.listen(sock, () => {
        // root only until lock() hands it to the app (the socket is made with the umask's mode)
        try { fs.chmodSync(sock, 0o600); } catch (e) { this.log('relay ' + this.o.app + ': ' + e.message); }
        this.owner = undefined;
        this.lock();
        this.log('relay for ' + this.o.app + ' on ' + sock);
    });
};

// the socket to the app's uid (0600 <uid>:root), root only while it is not known; applied when it changes
Relay.prototype.lock = function () {
    if (!this.server || !this.server.listening) return;
    let u = null;
    try { u = this.o.uid(); } catch (e) { u = null; }
    if (!(typeof u === 'number' && u > 0)) u = 0;
    if (u === this.owner) return;
    const chown = this.o.chown || fs.chownSync;
    try {
        fs.chmodSync(this.o.sock, 0o600);
        chown(this.o.sock, u, 0);
        this.owner = u;
        this.err = null;
        this.log('relay ' + this.o.app + ': ' + (u ? 'app uid ' + u + ' only (0600)' : 'root only (the app\'s uid is not known)'));
    } catch (e) {
        try { chown(this.o.sock, 0, 0); } catch (e2) { /* as made: root's */ }
        this.owner = 0;
        if (e.message !== this.err) this.log('relay ' + this.o.app + ': ' + e.message + ': root only');
        this.err = e.message;
    }
};

Relay.prototype.onClient = function (c) {
    let buf = '', gone = false;
    c.setEncoding('utf8');
    c.setTimeout(IDLE_MS, () => c.destroy());
    c.on('error', () => { /* the app went */ });
    c.on('close', () => { gone = true; });
    const say = (o) => { if (!gone) { try { c.write(JSON.stringify(o) + '\n'); } catch (e) { /* gone */ } } };
    c.on('data', (d) => {
        buf += d;
        if (buf.length > MAX_IN) { say({ id: null, error: 'request too long' }); c.destroy(); return; }
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            this.one(line, say);
        }
    });
};

Relay.prototype.one = function (line, say) {
    let m = null;
    try { m = JSON.parse(line); } catch (e) { return say({ id: null, error: 'not JSON' }); }
    const id = m && (typeof m.id === 'number' || typeof m.id === 'string') ? m.id : null;
    let body = m && m.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return say({ id: id, error: 'body: a JSON object' });
    if (this.busy) return say({ id: id, error: 'busy: one request at a time' });
    this.busy = true;
    const headers = { 'User-Agent': this.o.ua || 'jap-ridetube-d relay', Accept: 'application/json' };
    return Promise.resolve().then(() => this.o.request('POST', this.o.url, headers, body, TIMEOUT_MS)).then((r) => {
        this.served++;
        say({ id: id, status: r && r.status | 0, body: String(r && r.body || '') });
    }, (e) => {
        this.failed++;
        if (this.failed === 1 || this.failed % 50 === 0) this.log('relay ' + this.o.app + ' (' + this.failed + 'x): ' + (e && e.message || e));
        say({ id: id, error: String(e && e.message || e).slice(0, 200) });
    }).then(() => { this.busy = false; });
};

Relay.prototype.close = function () {
    if (this.server) {
        try { this.server.close(); } catch (e) { /* closed */ }
        try { fs.unlinkSync(this.o.sock); } catch (e) { /* gone */ }
        this.server = null;
    }
};

Relay.prototype.status = function () {
    return { app: this.o.app, owner: this.owner, served: this.served, failed: this.failed };
};

module.exports = { Relay: Relay, APPS: APPS, MAX_IN: MAX_IN };
