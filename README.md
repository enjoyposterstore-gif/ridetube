<div align="center">

<img src="docs/media/idrive-g05.gif" alt="RideTube on the iDrive screen of a BMW X5 (G05)" width="820">

# YouTube

**YouTube videos on the BMW iDrive 7 head unit, played by the car itself.**<br>
An experimental, unofficial video client for the MGU.

[![Latest release](https://img.shields.io/github/v/release/JustAnotherPU/ridetube?label=release&color=1C69D4)](https://github.com/JustAnotherPU/ridetube/releases/latest)
[![BMW iDrive 7 (MGU)](https://img.shields.io/badge/BMW-iDrive%207%20%28MGU%29-1C69D4)](#requirements)
[![MGU Store](https://img.shields.io/badge/install-MGU%20Store-555555)](#install)
[![GPL-3.0 licence](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

[Install](#install) · [Settings](#settings) · [Known limits](#known-limits) · [Guide](docs/GUIDE.md) · [Changelog](CHANGELOG.md) · [Write-up](https://everythingpatched.com/posts/ridetube/)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

> [!IMPORTANT]
> RideTube is free and not for commercial use. Please don't sell it, charge for installing it, or bundle it in a paid product.

> [!WARNING]
> **Experimental and unofficial.** RideTube is an unofficial client for YouTube. It is not affiliated with,
> endorsed by or sponsored by Google or YouTube. Use it at your own risk. You are responsible for following
> YouTube's Terms of Service and the laws of your country, and for using it safely.

RideTube plays videos on the BMW iDrive 7 head unit (MGU). Everything runs on the car, over the car's own internet connection. It shows in English, French, Dutch, German, Spanish, Italian, Portuguese, Russian, Simplified Chinese or Korean. Chinese translation by 小白151 (JackieZ123430); the [Chinese guide](README.zh-CN.md) covers setup, playback settings and font coverage.

| | |
|---|---|
| ![Search results on the car](docs/media/search-car.png) | ![The player on the car](docs/media/player-car.png) |
| Search on the car (two thumbnails blurred) | The player, chapters as gaps in the bar |

## Features

| Area | What you get |
| --- | --- |
| Your feeds | Home, Subscriptions, Watch later, History, Playlists (sign in with a code on your phone) |
| Up next | The first related video plays after a 5 s countdown; the steering wheel's next button skips ahead |
| Finding videos | Search, channel pages, chapters, quality, fill or fit |
| SponsorBlock | Skips sponsor, self-promotion and intro segments |
| Driving | The player keeps showing video while its screen is open, subject to iDrive support |
| Streaming | About 2 minutes kept ahead in RAM, so five minutes watched uses about five minutes of data |
| Downloads | Keep videos on the car and play them with no internet |
| Send logs, Health check | In the menu; nothing is sent unless you confirm |

Details: [docs/GUIDE.md](docs/GUIDE.md#features).

## Requirements

- A BMW with iDrive 7 (MGU, `ID7`) and the [MGU Store](https://github.com/robertnisipeanu/mgu-store) installed.
- The car online through the Store's uplink (`mgu-uplink`).
- Installed for you as requirements, so keep their sources in the Store: from the Store's own source, the renderer `mgu-render` 0.6.25 or newer, `mgu-deploy` 0.7.0 and `mgu-python` 1.0.2; from the Store's default `cauliflowermossgrape/idrive7-apps` source, the controller gate `mgu-inputgate` 1.0.0.


> This unofficial fork is displayed as **YouTube**. It was reworked from the original RideTube 0.7.2 (commit `bf651a0`); every fork version from 0.7.3 on is the rework, not a RideTube release. For its change log, build and publication status, see [the fork documentation](docs/YOUTUBE-MGU.md).

## Install

1. In the MGU Store, add the source `JustAnotherPU/ridetube`.
2. Pick **Releases** when the Store asks what to follow. Type only `owner/repo`: the Store refuses a `:releases` at the end.
3. Install RideTube. The Store installs its service (`jap-ridetube-d`, the player, the yt-dlp fetcher and the video decoder) and `jap-node22`, the Node.js 22 that the service runs on, with it.

Optional Full-width touch and `jap-node22`: [install notes](docs/GUIDE.md#install-notes).

## Settings

| Setting | Values |
| --- | --- |
| Language | Auto (the car's language) or one of the languages above |
| Fill the screen | Off by default (black bars); on crops the picture |
| Video quality | Auto (720p on Wi-Fi, 480p on phone data), 720p, 480p or 360p |
| Show members-only videos | Off by default |
| Show Shorts | Off by default |
| SponsorBlock | Per category: skip, show a Skip button, or off |
| Parked: pause when the 12 V battery is under | 60, 65 (default) or 70 %, or never |
| Sign in / Sign out | In the app's menu |

## Tested on

| | |
|---|---|
| Car | BMW X5 xDrive45e (G05), iDrive 7 (MGU, ID7 HMI), firmware P18_23w44.2-1-3 |
| Internet | the Store's uplink over home Wi-Fi and an iPhone hotspot |

One car only so far. Reports from other cars are welcome in the issues.


## Known limits

- yt-dlp breaks now and then when YouTube changes; by default the service updates it on the car.
- H.264 or VP9 (profile 0) only, up to 720p. Videos offered only as AV1 or HDR do not play.
- Sign-in uses YouTube's TV device sign-in; RideTube ships no client id.
- The switch from the first seconds of sound to the full file may be heard as a short break.
- With a wrong head unit clock, RideTube skips the certificate date check and warns you.
- The service runs as root, with its control socket open only to the RideTube app's user.

Details and security risks: [docs/GUIDE.md](docs/GUIDE.md#known-limits).

To uninstall, sign out in RideTube first, then remove RideTube and `jap-ridetube-d` in the MGU Store ([steps](docs/GUIDE.md#uninstall)).

## Translations and development

Pull requests that add a language are welcome, and I will merge them. Or open an issue that names the one you want. How to add a language, build and test: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Contributors

Thanks to everyone whose code is in RideTube:

- @cars-done: your playlists on the rail, Cyrillic text, touch seeking, the video's title and picture on the cluster and the media screen, the steering wheel's next and previous buttons, and Repeat.
- @alexarghir98: Romanian ș ț, and accented letters the fonts lack drawn as their base letter.
- @marilykinson-glitch: the History and Liked feeds, related videos, the Shorts handling, the dropout recovery and the command-sequence tests, from their fork.
- @JackieZ123430 (小白151): the Simplified Chinese translation.
- @Asksket: Close ends the video and goes back to the list.
- @istt1899: the HTTP and SOCKS5 tunnels used for the MGU Store's proxy, from their fork.
- @7amoody1985: streaming the playing video in a window that follows playback, and seeks and resumes that start where you are, from #20.
- @jaimeen77-cmyk: the Korean translation, the Hangul font, and Korean text on the car's GPU (#28).
- @robertnisipeanu: the volume pill on the car's 0 to 100 scale (#27).
- @youuseph: the Polish translation (#31).


## License

GPL-3.0-or-later, Copyright (c) 2026 JustAnotherPU ([LICENSE](LICENSE)). Parts come from others under their own licences (the app kit: MIT; parts of `native/ytdec`: GPL-3.0-or-later; yt-dlp: Unlicense, fetched at build time; SponsorBlock data: CC BY-NC-SA 4.0): see [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).

The code is GPL-3.0-or-later. The request at the top, no commercial use, is the author's wish and separate from the licence.
