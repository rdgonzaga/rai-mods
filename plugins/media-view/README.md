# media-view

View images and videos, with sound, in a split pane beside Claude Code. Real pixels, no separate app, no model calls.

Needs Windows Terminal 1.22 or newer, Node, and ffmpeg (`winget install Gyan.FFmpeg`).

- `/view path/to/file.mp4` opens one file. `/view some/folder` opens everything in it, newest first. `/view` alone uses the current folder.
- Claude can open files too: `node viewer.mjs --pane <file>`. Each terminal tab has its own viewer: a new file replaces what it shows, and `--close` closes it. If you're in another tab, it waits and opens when you come back to the one that asked (it can't tell when if you've renamed that tab by hand). Showing a small preview? Add `--full <file>` and `o` opens that one. `--pane --last` shows this tab's last file again, or the newest from any tab if this one has none.
- From any shell: put `bin/` on your PATH, then `view <path>`, or `view` alone for the last file shown.

| Key | Does |
|---|---|
| space | pause, play |
| ← → | back or forward 2s (images: previous, next) |
| , . | one frame back or forward |
| z, then w a s d | zoom 2x, 3x, off; look around |
| c | copy the current time, e.g. `3.20s` |
| o | pause and open the video in your default player |
| m, r | mute, restart |
| n, p | next, previous file |
| q | close |

Paused frames are redrawn with better scaling and their own colors, so pause to judge detail.

Move between panes with Alt+arrow. Colors are cut to 256 per picture, so judge final color in the real file.

Test the encoder with `node tests/viewer.check.mjs [image]`.
