# nezjusz.github.io

My portfolio and a set of small tools that run in the browser: **https://nezjusz.github.io**

## Tools

| Tool | What it does |
|---|---|
| [vidcompress](https://nezjusz.github.io/vidcompress/) | Compresses a video to a target size |
| [Bulk compressor](https://nezjusz.github.io/vidcompress/bulkcompress.html) | Compresses several videos in one go |
| [GIF maker](https://nezjusz.github.io/vidcompress/gifmaker.html) | Turns a clip into a GIF |
| [Kerf](https://nezjusz.github.io/kerf/) | Edits video: cut, join, add text, pictures and sound |
| [Shareover](https://nezjusz.github.io/shareover/) | Sends files between two devices over WebRTC |
| [New Year countdown](https://nezjusz.github.io/newyear/) | Counts down to the next New Year |

The video tools process files on your device and never upload them. The [privacy page](https://nezjusz.github.io/privacy.html) lists the services some tools contact.

## Run it locally

It's plain HTML, CSS and JavaScript with no build step. The video tools need a web server, so opening the files directly won't work:

```bash
git clone https://github.com/nezjusz/nezjusz.github.io.git
cd nezjusz.github.io
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Layout

- `index.html`, `projekty.html`: the portfolio
- `i18n.js`, `translations.js`: show every page in Polish or English, based on the browser's language or the PL/EN button. New texts go in `translations.js`
- `theme.css`: shared colours and fonts; `site.css`: portfolio layout
- `vidcompress/`: video tools. `media-utils.js` holds the shared encoding code, and `engine.js` runs FFmpeg in a worker
- `kerf/`: the video editor, which shares the engine in `vidcompress/`
- `vendor/`, `fonts/`, `licenses/`: third-party code, fonts and licence texts
- `scripts/update-csp.mjs`: run `node scripts/update-csp.mjs` after changing an inline script, or the page's security policy will block it

## Licences

Third-party software and fonts keep their own licences, listed on the [licences page](https://nezjusz.github.io/licenses.html) with texts in [`licenses/`](licenses) and [`fonts/`](fonts). `vidcompress/ffmpeg-core.js` and `ffmpeg-core.wasm` are an unmodified build of [ffmpeg.wasm core 0.13.0](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/v0.13.0), under GPL-2.0-or-later. Its source is at that link.

No licence has been chosen for my own code yet, so all rights to it are reserved.

Product names belong to their owners. This project isn't affiliated with or endorsed by them.
