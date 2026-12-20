'use strict';

// Optional integration test. Uses a disposable Chrome profile and local MP4/HLS/DASH fixtures.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { createWatch, observe } = require('./media');

function fixtures(dir) {
    const ff = (...argv) => execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...argv], { cwd: dir });
    ff('-f','lavfi','-i','testsrc2=size=384x216:rate=25','-f','lavfi','-i','sine=frequency=440','-t','3',
        '-c:v','libx264','-g','25','-threads','2','-preset','ultrafast','-c:a','aac','-movflags','+faststart','sample.mp4');
    ff('-i','sample.mp4','-c','copy','-hls_time','1','-hls_list_size','0','-f','hls','main.m3u8');
    ff('-i','sample.mp4','-c','copy','-seg_duration','1','-f','dash','main.mpd');
}
const pages = {
    'main.m3u8': '<script>fetch("/main.m3u8")</script>',
    'main.mpd': '<meta property="og:video" content="/main.mpd">',
    'sample.mp4': '<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"/sample.mp4"}</script>',
};
async function check(browser, dir, file) {
    const page = await browser.newPage(), observer = observe(page);
    try {
        await page.setRequestInterception(true);
        page.on('request', r => {
            const name = new URL(r.url()).pathname;
            if (name === '/home') return r.respond({ contentType:'text/html',
                body:'<iframe width=640 height=360 src="https://frame.example.org/player"></iframe>' });
            if (name === '/player') return r.respond({ contentType:'text/html',
                body:'<video width=400 height=300 preload="none" src="/broken.mp4"></video>' + pages[file] });
            if (name === '/main.m3u8') return r.respond({ contentType:'application/vnd.apple.mpegurl',
                body:fs.readFileSync(path.join(dir, 'main.m3u8')) });
            return r.abort();
        });
        await page.goto('https://fixture.example.org/home', { waitUntil:'networkidle0' });
        const tried = [];
        const watch = createWatch({
            page, observer, status: () => ({}), original: async () => ({ code:'no_video', error:'none' }),
            allowed: async url => ['broken.mp4', file].includes(url.split('/').pop()),
            prepare: async item => {
                const name = new URL(item.url).pathname.slice(1);
                tried.push(name);
                if (name !== file) return { error:'invalid' };
                const codecs = execFileSync('ffprobe', ['-loglevel','error','-protocol_whitelist','file',
                    '-show_entries','stream=codec_name','-of','csv=p=0',path.join(dir,file)]).toString();
                assert.ok(codecs.includes('h264') && codecs.includes('aac'));
                return { id:'VideoFile__', title:'test', dur_s:3 };
            },
        });
        assert.equal((await watch()).id, 'VideoFile__');
        assert.deepEqual(tried, ['broken.mp4',file]);
        console.log('ok   iframe, broken MP4, then', file);
    } finally { observer.close(); await page.close(); }
}
async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-fixture-'));
    try {
        fixtures(dir);
        const browser = await puppeteer.launch({ headless:true, executablePath:process.env.CHROME,
            args:['--disable-background-networking','--no-first-run'] });
        try { for (const name of Object.keys(pages)) await check(browser, dir, name); }
        finally { await browser.close(); }
    } finally { fs.rmSync(dir, { recursive:true, force:true }); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
