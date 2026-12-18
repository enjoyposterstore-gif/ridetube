# RideTube guide

The details behind the [README](../README.md): what each feature does, the settings, the known limits and how to uninstall.

## Features

RideTube plays videos on the BMW iDrive 7 head unit (MGU), installed from the MGU Store. Everything runs on
the car, over the car's own internet connection:

- **Home**, **Subscriptions**, **Watch later**, **History** and your **Playlists**, once you sign in on the car
  with the TV device sign-in (a code to enter on your phone; RideTube never sees your password).
- When a list runs out, the first related video plays after a 5 s countdown. The steering wheel's next button
  skips a segment, a video or a chapter, or goes to a related video.
- Search, channel pages, chapters, the video quality and fill or fit for the picture.
- Skip segments from [SponsorBlock](https://sponsor.ajay.app) (sponsors, self-promotion, intros and similar).
- The sound plays through the car's own media player.
- RideTube requests video while its player is on screen, regardless of the speed reading. Display while driving depends on iDrive support.
- Videos stream. The head unit fetches about 2 minutes ahead of where you are, keeps that part in RAM (a few
  tens of MB at most) and drops what you have watched, so stopping after five minutes uses about five minutes of
  data. A far seek, forward or back, usually starts playing in a second or two.
- **Download** in the player keeps a video on the car until you remove it (press **Downloaded**). Downloads play
  with no internet, from **Library** on the rail or **On this car** on Home, signed in or not. One downloads at a
  time, never while a video plays, and only with at least 4 GB free on the head unit.
- A setting can download the 3, 5 or 10 newest Subscriptions videos by itself, only on Wi-Fi and only signed in.
  It is off by default. Those videos go once watched.
- Signed in, what you watch goes to your YouTube history, as on a TV.
- **Send logs to the developer** (in the menu, and on the error screen when a video fails) sends RideTube's
  recent service log and the health check result once, after you confirm, with the account details and the
  videos you watched removed. The health check lines carry no IP or MAC address, video id or title. You get a
  short code to add to your GitHub issue. Nothing is sent otherwise.
- **Health check** (in the menu) checks the service and its tools, the internet connection, free space and the
  car's audio service, one row per check.

## Install notes

Since 0.4.0 this source carries
`jap-node22` itself (the same file as `JustAnotherPU/mgu-apps` publishes), so you no longer need to add mgu-apps.

Since YouTube 0.7.16 the rail takes the screen's left edge by itself with `mgu-render` 0.6.25 or newer, so most cars
no longer need the tool below.

Optional, on iDrive 7: Full-width touch (`mgu-render-id7-touch`, from this source) lets RideTube use the strip
at the screen's left edge where the car's back arrow usually is, for a wider rail and tiles. Without it RideTube
keeps out of that strip. Health check's width row says which one you have.

## Settings

- **Language**: Auto (follows the car's language when RideTube has it, else English), English, Français,
  Nederlands, Deutsch, Español, Italiano, Português, Русский, 中文 or 한국어. YouTube's language and country follow the car's iDrive language setting (on Auto; the
  country always), so feeds and search match what the car is set to.
- **Fill the screen**: off by default (black bars); on, the picture is cropped to fill the screen.
- **Video quality**: auto (720p on Wi-Fi, 480p on phone data), 720p, 480p or 360p.
- **Show members-only videos**: off by default. A channel can also be hidden from its page.
- **Show Shorts**: off by default.
- **SponsorBlock**, per category: skip, show a Skip button, or off.
- **Parked: pause when the 12 V battery is under** 60, 65 (default) or 70 %, or never.
- **Sign in** / **Sign out** in the app's menu.

The keyboard and 12 V battery guard use the parked check. A reading older than 5 seconds counts as driving.

## Known limits

- yt-dlp breaks now and then when YouTube changes. With "Update yt-dlp by itself" on (the default), the service
  fetches the newest yt-dlp release on the car, checked against the release's sha256 sums, daily and after a play
  fails; off, a fixed RideTube release brings a new yt-dlp (see [`native/jap-ridetube-d/README.md`, "Updating yt-dlp"](../native/jap-ridetube-d/README.md#updating-yt-dlp)).
- H.264 or VP9 (profile 0), up to 720p with 30 fps preferred, decoded on the head unit's GPU. Videos offered
  only in other formats (AV1, HDR) do not play.
- Signing in uses the TV device sign-in that YouTube's TV apps use. The client id is read from YouTube's TV
  page when you sign in; RideTube ships none.
- The switch from the first seconds of sound to the full file may be heard as a short break.
- A wrong head unit clock. If the head unit's date is earlier than this release's day, the clock is wrong for
  sure. RideTube then skips one TLS check, the certificate's dates, so videos still play. The certificate must
  still come from a trusted authority and name the right host. The app warns you once, and the menu says "Wrong
  clock" until you set the car's date and time. The risk while it lasts: someone who holds an old, expired
  certificate of YouTube or another host RideTube uses, with its private key, and can reach the car's traffic,
  could pose as that host. Thumbnails do not show while the clock is wrong. See
  [`native/jap-ridetube-d/README.md`, "Security notes"](../native/jap-ridetube-d/README.md#security-notes).
- RideTube's service runs as root. Its control socket is open only to the RideTube app's own user. If the
  service cannot read which user that is on a fresh install, the socket is open to every app until it can; see
  [`native/jap-ridetube-d/README.md`, "Security notes"](../native/jap-ridetube-d/README.md#security-notes).

## Uninstall

1. In RideTube, **Sign out** (or later, remove "YouTube on TV" at https://myaccount.google.com/permissions):
   uninstalling deletes the sign-in from the car, but Google keeps the grant until it is revoked.
2. In the MGU Store, uninstall **RideTube**, then its service `jap-ridetube-d`. A bad update can be undone in the
   Store while the previous version is kept.

## Demo screenshots

| | |
|---|---|
| ![Home](media/home.png) | ![Player](media/player.png) |
| Home: your shelves, Continue watching first | The player, with chapters on the progress bar |
| ![Sign in](media/signin.png) | |
| Sign in with a code on your phone | |

Rendered on a computer with demo data (Blender open movie titles), not photographed in a car.
