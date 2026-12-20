'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { inspectFrame, candidate, observe, createWatch } = require('./media');
const { route, country } = require('./egress');
const fail = { error: 'none', code: 'no_video' };
const ok = { id: 'GoodClip1__', title: 'Movie', dur_s: 900 };
const base = 'https://video.example.org/film/';
function setup() {
    const page = new EventEmitter(), main = { url: () => base, evaluate: async () => ({ items: [] }) };
    page.mainFrame = () => main; page.frames = () => [main]; page.url = main.url;
    const ctx = { page, observer: observe(page), status: () => ({}), original: async () => fail,
        allowed: async url => url.startsWith(base), prepare: async () => ok, delay: async () => {} };
    return { page, main, ctx };
}
async function run() {
    // Simulated player with an MSE blob, metadata, sources and a media playlist from resource timing.
    const video = { getBoundingClientRect: () => ({ width: 800, height: 450 }), duration: 900, paused: false,
        currentSrc: 'blob:video', getAttribute: () => 'bad.mp4', querySelectorAll: () => [{ src: 'clip.webm' }] };
    const doc = { baseURI: base, querySelectorAll: q => q === 'video' ? [video] : q.startsWith('script') ?
        [{textContent:'bad'}, {textContent:JSON.stringify({'@graph':[{'@type':'VideoObject',contentUrl:'full.mp4'}]})}] :
        [{content:'alternative.mpd'}] };
    const hints = require('node:vm').runInNewContext('(' + inspectFrame + ')()', { document: doc, URL,
        getComputedStyle: () => ({visibility:'visible'}), performance:{getEntriesByType:() => [{name:base+'master.m3u8?sig=1'}]} });
    assert.equal(hints.items.length, 5);
    const { page, main, ctx } = setup();
    const child = { url: () => base+'player', evaluate: async () => hints };
    page.frames = () => [main, child];
    const response = (url) => page.emit('response',{status:()=>206, request:()=>({frame:()=>child}),url:()=>url,headers:()=>({'content-type':'video/mp4'})});
    response(base+'bad.mp4'); response(base+'plain');
    const order = [];
    ctx.prepare = async item => { order.push(item.url.slice(base.length)); if (item.url.endsWith('bad.mp4')) throw Error('invalid');
        return item.kind === 'metadata' ? ok : fail; };
    const watch = createWatch(ctx);
    const answers = await Promise.all([watch(),watch()]);
    assert.deepEqual(answers[0],ok);
    assert.equal(answers[1].code,'busy');
    let aborted = false;
    const stuck = createWatch({...ctx,timeout:20, original: (item,{signal}) => new Promise(() => {
        signal.addEventListener('abort',()=>{aborted=true;});
    })});
    assert.equal((await stuck()).code,'timeout');
    assert.ok(aborted);
    assert.deepEqual(order,['bad.mp4','clip.webm','plain','master.m3u8?sig=1','full.mp4','alternative.mpd']);
    assert.equal(candidate({url:base+'file',type:'application/dash+xml'}).format,'dash');
    assert.equal(candidate({url:base+'file',type:'application/vnd.apple.mpegurl'}).format,'hls');
    for (const url of ['file:///private/data','http://127.0.0.1/a.mp4','https://user:pw@video.org/x.mp4',base+'ads/clip.mp4',base+'a.ts','blob:media']) assert.equal(candidate({url}),null);
    for (const code of ['drm','region','login','live','blocked','busy']) {
        assert.equal((await createWatch({...ctx,original:async()=>({error:code,code})})()).code,code);
    }
    assert.equal(order.length,6);
    assert.deepEqual(await createWatch({...ctx, original:async()=>({yt:'abcdefghijk'})})(),{yt:'abcdefghijk'});
    assert.deepEqual(await createWatch({...ctx, allowed:async()=>false})(), {...fail,error:'no_video',exhausted:true});
    assert.equal(order.length,6);
    const later = setup();
    let scans = 0;
    later.main.evaluate = async () => ({items: ++scans === 2 ? [{url:base+'ready.mp4',kind:'current'}] : []});
    assert.deepEqual(await createWatch(later.ctx)(),ok);
    assert.equal(scans,2);
    ctx.prepare = async () => { page.emit('framenavigated',main); return ok; };
    assert.equal((await createWatch(ctx)()).code,'cancelled');
    assert.equal(ctx.observer.items(page.frames()).length,0);
    ctx.observer.close();
    assert.equal(page.listenerCount('response'),0);
    assert.equal(route('').chrome.length,0);
    assert.throws(()=>route('http://name:secret@proxy.example.com:8888'));
    const r=route('http://proxy.example.org:3128');
    assert.equal(r.extractor[1],r.input[1]); assert.ok(r.chrome[0].endsWith(r.input[1]));
    let closed=false;
    assert.equal(await country({newPage:async()=>({goto:async()=>({status:()=>200,text:async()=>'ip=example\nloc=DE\n'}),close:async()=>{closed=true;}})}),'DE');
    assert.ok(closed);
    console.log('ok   player, nested iframe, resource timing, network, JSON-LD, metadata, fallback, stop conditions, country diagnostic');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
