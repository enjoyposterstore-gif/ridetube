# Phone bridge: the car app controlled from a phone over the internet

Status: decided by the owner 2026-12-14 (option A, no password, URL below). Builder: Claude.

## Intent

The owner opens `https://crmka.ecom-course.online/tools/mgu-youtube/` on his phone, from any network, and
controls the app in the car: browse feeds, search, open channels and playlists, play a video in the car, pause,
seek, next/previous, quality, Learn English subtitles, downloads. Like YouTube on an iPhone with CarPlay: **one
shared player, independent screens** (browsing on the phone never moves the car's screen; a button can show the
same page on the car). No QR code needed and no common Wi-Fi: the car connects out to the server itself.

Non-goals: video on the phone (the car plays it), multi-car, user accounts.
Anti-goals: the car's screen jumping while someone browses on the phone; the phone waiting seconds for a tap to
take effect; YouTube account secrets leaving the car.

## Decisions

- **No password** (owner's call). The phone page is open to whoever has the URL. The car authenticates to the server
  with a random 128-bit key it makes itself (trust on first use; a new key is adopted once the old one has not been
  seen for 10 minutes, so a reinstall re-binds by itself).
- **Transport: PHP long-polling** on the existing Apache + PHP 8.0 (no daemon, no Apache config). The car keeps one
  long-poll for commands and pushes state with short POSTs; the phone keeps one long-poll for state + replies.
- **Car side: a persistent child** `ytd.js --bridge` as the fetch uid (only that uid has internet through the uplink,
  as every other request of the service) does the HTTPS; the logic stays in the root daemon (`bridge.js`), testable
  with a fake request function.
- YouTube data the phone browses comes **from the car** (its signed-in account), routed back to the asking phone
  only (never to the car app's lists). Thumbnails the phone loads itself from `i.ytimg.com`.
- Log reports (Send logs) go to the owner's server (`api.php?a=logs`), viewable at `logs.php`, no longer to the
  upstream author's relay.
- The local hotspot phone remote (QR, port 8471) stays as it was: it works with no internet.

## Server: `/www/wwwroot/crmka.ecom-course.online/tools/mgu-youtube/`

Not in this repo (the CRM folder has no git). Files: `index.php` (the phone app), `api.php`, `logs.php`,
`data/` (group `www`, mode 2775, `.htaccess` deny all; files written by PHP-FPM as `www`). One `flock` on
`data/lock` around every read-modify-write. JSON everywhere, `Cache-Control: no-store`.

### Car endpoints (header `X-Car-Key: <32 hex>`; wrong key while the bound car is fresh: 403)

- `GET api.php?a=car_poll&since=N` — long-poll ≤ 25 s for phone commands with `seq > N`; returns
  `{"cmds":[{"seq","pid","rid","cmd":{...},"t"}],"last":<newest seq>,"phones":<phones seen in 40 s>,"now":<server ms>}`.
  `since=-1` (car just started): returns at once with no commands and `last` = the newest seq (old commands are
  never replayed). Commands older than 60 s are never handed out. Marks the car seen.
- `POST api.php?a=car_push` body `{"state"?:{...},"replies"?:[{"pid","rid","data":{...}}]}` → `{"ok":true}`.
  A state bumps `rev` and stores `recv` (server ms). Replies are kept (last 400, ≤ 2 MB each request) with a seq.
- `POST api.php?a=logs` body: the service's log report (JSON) → `{"id":"<6 letters/digits>"}`; saved as
  `data/logs/<id>.json` (last 200 kept). No car key needed (an older service build may send it).

### Phone endpoints (no auth; `pid`: 16 hex made once per browser, localStorage)

- `GET api.php?a=poll&pid=P&rev=R&rseq=S` — long-poll ≤ 25 s until the state's `rev > R`, a reply for `pid` with
  `seq > S`, or the car's online flag changes. Returns
  `{"rev","state","recv","now","car":{"online":bool,"seen_s":n},"replies":[{"seq","rid","data"}],"rseq"}`.
  Car online = polled within 40 s. Marks the phone seen (for `phones`).
- `POST api.php?a=cmd` body `{"pid","rid"?,"cmd":{"do":...}}` → `{"seq"}` (`rid`: the phone's token for a data request,
  `/^[A-Za-z0-9_.:-]{1,64}$/` or an integer; the page sends `r<base36 time>-<n>`, the car echoes it in its reply); `do` must be in the whitelist below,
  body ≤ 8 KB. Last 200 commands kept.

## Commands (`cmd.do`)

Data — answered by the service as replies `{pid, rid, data}`, `data` being the event the app would get
(`feed`, `results`, `channels`, `channel`, `playlists`, `playlist`, `related`, `positions`, `library`, `comments`,
`learn`, `auth`); a partial feed/playlist answers more than once with the same rid:

| do | fields |
|---|---|
| `feed` | `which`: home, subs, wl, hist, liked |
| `search` | `q` (≤ 200) |
| `channels` / `channel` | — / `id` (UC…) |
| `playlists` / `playlist` | — / `id` |
| `related` | `id` |
| `positions` / `library` / `auth_status` | — |
| `comments` | `id`, `sort` ('top' / 'new') |
| `learn` | `id`, `start` (ms, multiple of 30000) |

Actions — carried out by the car app as the matching tap (`bridge_do`); no reply, the state shows the result:

| do | fields |
|---|---|
| `play` | `id`, optional `items` (≤ 50 `{id,title,channel}`: the list it came from, for Next/Previous) |
| `toggle`, `pause`, `resume`, `next`, `prev`, `close` | — |
| `seek` | `ms` (absolute) |
| `skip` | `ms` (relative, ±) |
| `quality` | `q`: auto, 720, 480, 360 |
| `fill`, `repeat`, `audio_only`, `learn_panel` | `on` (bool) |
| `open` | `page`: home, subs, wl, pl, hist, library, search, player, remote; `q` for search; `id` for channel/playlist pages (`page`: channel, list) |
| `download` / `remove` | `id` |
| `setting` | `key`: shorts, members; `value` (bool) |
| `voice` | — (starts voice search on the car's own microphone) |

## State (`state`, pushed by the car)

```json
{ "v": 1, "service": "0.5.18", "app": "0.7.7",          // app null: the app is not running in the car
  "player": { "state": "playing", "id": "…", "title": "…", "channel": "…", "elapsed": 61234, "total": 213000,
              "pct": null, "error": null, "chapters": [[0, "Intro"]] },
  "screen": { "mode": "home", "title": "Главная" },
  "queue": [{ "id": "…", "title": "…", "channel": "…" }],
  "opts": { "quality": "auto", "fill": false, "repeat": false, "audio_only": false, "learn": false,
            "shorts": false, "members": false },
  "signed_in": true, "lang": "ru",
  "voice": { "stage": "idle" } }
```

The phone shows `elapsed + (phone now − offset − recv)` while playing (`offset = Date.now() − now` of the poll).
The car pushes on any change of player state / video / settings / screen / queue, on a seek, and every 15 s while
playing; at most twice a second.

## Car side

- `native/jap-ridetube-d/bridge.js` (root daemon): Bridge class. Poll loop (backoff 2 → 60 s on errors), state
  merge + push throttle, command routing: data commands run against a copy of the daemon / account whose `emit`
  goes to the phone (`Object.create` sink; feeds call `loadFeed` directly, never the shared in-flight one), actions
  go to the app as `{"ev":"bridge_do",...}`. Key + on/off in `state/bridge.json`. Emits
  `{"ev":"bridge","on","online","phones","url"}` to the app.
- `ytd.js --bridge`: the persistent HTTPS child (fetch uid, the Store's proxy env); stdin/stdout JSON lines
  `{rid, method, url, headers, body, timeoutMs}` → `{rid, status, body}` / `{rid, error}`.
- ctl commands from the app: `bridge_state` `{s:{screen, queue, opts, channel}}`, `bridge` `{on}`, `voice_listen`.
- `voice_listen`: pause if playing, record 6 s from the car's microphone (`practice.js`'s `arecord` capture),
  Gemini transcription (`voiceSearch`), `{"ev":"voice","stage":"listening|recognizing|done|error","text"?,"error"?}`,
  resume what it paused.

## App side (`apps/jap_ridetube`)

- `bridge.js`: builds the snapshot (screen, queue, opts), sends `bridge_state` when it changes (≤ 2/s), runs
  `bridge_do` through the same functions taps use.
- Phone page (existing `remote` mode): the internet bridge first (URL, its QR, online / phones), the hotspot remote
  below. Reached from a phone button in the top row of Search and in the player's top bar.
- Setting "Phone control over the internet" (`phone_bridge`, default on).
- Voice search tile on the Search page records on the car (no longer opens the phone page).

## Also in this round (speed and comfort)

- Prefetch of the next video's streams 60 s before the end (Up next / autoplay start ~2.5 s sooner).
- Controller dwell before a prefetch 1000 → 500 ms.
- Feeds kept on disk (`dataDir/feeds.json`, home / subs / wl): shown at once after a restart, refreshed behind.
- "Audio only" in the player (and from the phone): the picture off, the sound on (less data on a phone hotspot).
- Log reports to the owner's server.
