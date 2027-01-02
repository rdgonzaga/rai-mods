#!/usr/bin/env node
// Image and video viewer for terminals with Sixel graphics (Windows Terminal 1.22+).
//   node viewer.mjs <file|folder>...            view in this terminal
//   node viewer.mjs --pane [--focus] <file>...  view in a split pane, reusing one that's open in this tab
//   ... --full <file>                         the o key opens this one instead (when <file> is a small preview)
//   node viewer.mjs --pane --last              view what this tab showed last (or any tab, if this one hasn't)
//   node viewer.mjs --close                     close that pane
// ffmpeg decodes, ffplay plays the sound. No npm packages.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif', '.tif', '.tiff'])
const VIDEO = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v', '.avi', '.gif'])
const SKIP = new Set(['node_modules', '.git', '.venv', '$RECYCLE.BIN'])
const DIR = path.join(os.tmpdir(), 'claude-media-view')
// One viewer per terminal tab. The viewer's own pane has another WT_SESSION, so --slot tells it whose it is.
const slotArg = process.argv.indexOf('--slot')
const SLOT = (slotArg > 0 ? process.argv[slotArg + 1] : process.env.WT_SESSION || 'none').replace(/[^\w-]/g, '')
const TAB = path.join(DIR, 'tab-' + SLOT)
const ALIVE = path.join(TAB, 'alive')
const REQUEST = path.join(TAB, 'request.json')
const LIST = path.join(TAB, 'list.json') // a file, because wt splits its command line on ";"
const STRIP = 60 // px: 3 text rows of 20 px and 10 sixel bands of 6 px, so strips line up with both

const kind = (f) => (VIDEO.has(path.extname(f).toLowerCase()) ? 'video' : 'image')
const isMedia = (f) => IMAGE.has(path.extname(f).toLowerCase()) || VIDEO.has(path.extname(f).toLowerCase())
/** Pid of the viewer that's open, or null. Before there is one: 'starting', then 'waiting' while another
    tab is in front, then 'opening' while the pane starts. */
export function owner(file = ALIVE) {
  try {
    const who = fs.readFileSync(file, 'utf8')
    return Date.now() - fs.statSync(file).mtimeMs < (/^\d+$/.test(who) ? 2500 : 6000) ? who : null
  } catch { return null }
}
const send = (msg) => { fs.writeFileSync(REQUEST + '.tmp', JSON.stringify(msg)); fs.renameSync(REQUEST + '.tmp', REQUEST) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Waits until `due` (performance.now() time). Windows timers run up to 16 ms late, so the last stretch is polled. */
const until = async (due) => {
  const left = due - performance.now()
  if (left > 18) await sleep(left - 17)
  while (performance.now() < due) await new Promise(setImmediate)
}

// ---------- finding files ----------

/** Media under `dir`, newest first. */
export function findMedia(dir, depth = 5) {
  const out = []
  const walk = (d, left) => {
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (left > 0 && !SKIP.has(e.name)) walk(p, left - 1) }
      else if (e.isFile() && isMedia(p)) try { out.push([fs.statSync(p).mtimeMs, p]) } catch {}
    }
  }
  walk(dir, depth)
  return out.sort((a, b) => b[0] - a[0]).slice(0, 200).map((x) => x[1])
}

export function resolveArgs(args) {
  const files = []
  for (const a of args) {
    const p = path.resolve(a)
    if (!fs.existsSync(p)) throw new Error('Not found: ' + p)
    if (fs.statSync(p).isDirectory()) files.push(...findMedia(p))
    else if (isMedia(p)) files.push(p)
    else throw new Error('Not an image or video: ' + p)
  }
  if (!files.length) throw new Error('No images or videos in ' + args.map((a) => path.resolve(a)).join(', '))
  return files
}

/** What this tab showed last, or what any tab did if this one hasn't shown anything. That second kind is
    marked `borrowed`, so it doesn't count as this tab's own and the next --last looks again. */
function lastShown() {
  const read = (tab) => {
    try {
      const f = path.join(DIR, tab, 'list.json'), l = JSON.parse(fs.readFileSync(f, 'utf8')), files = l.files.filter((x) => fs.existsSync(x))
      return files.length && !l.borrowed ? { files, full: l.full, at: fs.statSync(f).mtimeMs } : null
    } catch { return null }
  }
  const own = read(path.basename(TAB))
  if (own) return own
  let tabs = []
  try { tabs = fs.readdirSync(DIR).filter((d) => d.startsWith('tab-')) } catch {}
  const newest = tabs.map(read).filter(Boolean).sort((a, b) => b.at - a.at)[0]
  if (!newest) throw new Error('Nothing has been shown yet. Give a file or folder.')
  return { ...newest, borrowed: true }
}

/** What the o key opens: the full-quality file when the viewer was given one that exists, or the file itself. */
export const forPlayer = (file, full) => (full?.[file] && fs.existsSync(full[file]) ? full[file] : file)

/** Opens a file in the default Windows app. Quoted by hand, because explorer splits an unquoted path on commas. */
const openOutside = (file, fail) => spawn('explorer.exe', [`"${file}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).on('error', fail).unref()

// ---------- sixel ----------

/** Largest even size inside maxW x maxH with the same shape. */
export function fit(w, h, maxW, maxH, upscale = false) {
  let k = Math.min(maxW / w, maxH / h)
  if (!upscale) k = Math.min(k, 1)
  return [Math.max(2, Math.floor((w * k) / 2) * 2), Math.max(2, Math.floor((h * k) / 2) * 2)]
}

/** RGB frame (at most 256 colors) to { index, palette }. Colors past 256 take the nearest. */
const lookup = new Int16Array(1 << 24) // every RGB color to its palette number, -1 when not seen yet
export const newPalette = () => { lookup.fill(-1); return [] }
export function toIndexed(rgb, n, palette = newPalette()) {
  const index = new Uint8Array(n)
  let last = -1, lastI = 0
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const c = (rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2]
    if (c !== last) {
      let j = lookup[c]
      if (j < 0) {
        if (palette.length < 256) { j = palette.length; palette.push(c) }
        else {
          let best = Infinity
          for (let q = 0; q < 256; q++) {
            const dr = (palette[q] >> 16) - rgb[p], dg = ((palette[q] >> 8) & 255) - rgb[p + 1], db = (palette[q] & 255) - rgb[p + 2]
            const d = dr * dr + dg * dg + db * db
            if (d < best) { best = d; j = q }
          }
        }
        lookup[c] = j
      }
      last = c; lastI = j
    }
    index[i] = lastI
  }
  return { index, palette }
}

let out = Buffer.allocUnsafe(1 << 20), at = 0
const room = (n) => { if (at + n > out.length) { const b = Buffer.allocUnsafe((at + n) * 2); out.copy(b, 0, 0, at); out = b } }
const text = (s) => { room(s.length); at += out.write(s, at, 'latin1') }
const num = (n) => { if (n >= 100) out[at++] = 48 + ((n / 100) | 0); if (n >= 10) out[at++] = 48 + (((n / 10) | 0) % 10); out[at++] = 48 + (n % 10) }
const run = (n, ch) => {
  while (n > 0) {
    const k = Math.min(n, 999)
    if (k > 3) { out[at++] = 33; num(k); out[at++] = ch } else for (let i = 0; i < k; i++) out[at++] = ch
    n -= k
  }
}

/** Rows y0..y1 of an indexed picture as one sixel image. */
export function sixel(index, w, y0, y1, palette) {
  at = 0
  const used = new Uint8Array(256)
  for (let i = y0 * w; i < y1 * w; i++) used[index[i]] = 1
  text(`\x1bP0;1;0q"1;1;${w};${y1 - y0}`)
  for (let c = 0; c < 256; c++) if (used[c]) {
    const v = palette[c], pc = (x) => Math.round((x * 100) / 255)
    text(`#${c};2;${pc(v >> 16)};${pc((v >> 8) & 255)};${pc(v & 255)}`)
  }
  const mask = new Uint8Array(256 * w), lo = new Int32Array(256), hi = new Int32Array(256)
  for (let y = y0; y < y1; y += 6) {
    const seen = []
    hi.fill(-1)
    for (let r = 0; r < 6 && y + r < y1; r++) {
      const row = (y + r) * w, bit = 1 << r
      for (let x = 0; x < w; x++) {
        const c = index[row + x]
        if (hi[c] < 0) { seen.push(c); lo[c] = x; hi[c] = x }
        else if (x < lo[c]) lo[c] = x
        else if (x > hi[c]) hi[c] = x
        mask[c * w + x] |= bit
      }
    }
    for (const c of seen) {
      room(w * 2 + 16)
      out[at++] = 35; num(c)
      run(lo[c], 63)
      const base = c * w
      let prev = mask[base + lo[c]], n = 0
      for (let x = lo[c]; x <= hi[c]; x++) {
        const m = mask[base + x]
        if (m === prev) n++
        else { run(n, 63 + prev); prev = m; n = 1 }
        mask[base + x] = 0
      }
      run(n, 63 + prev)
      out[at++] = 36
    }
    room(4)
    out[at - 1] = 45 // the band's last "$" becomes "-"
  }
  text('\x1b\\')
  return Buffer.from(out.subarray(0, at))
}

/** The strips of a picture that differ from `shown` (updated here), as [strip number, sixel bytes]. */
export function changed(index, w, h, palette, shown) {
  const strips = []
  for (let y = 0, i = 0; y < h; y += STRIP, i++) {
    const y1 = Math.min(h, y + STRIP), strip = Buffer.from(index.buffer, index.byteOffset + y * w, (y1 - y) * w)
    if (shown[i] && shown[i].equals(strip)) continue
    shown[i] = strip
    strips.push([i, sixel(index, w, y, y1, palette)])
  }
  return strips
}

// ---------- ffmpeg ----------

export function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,avg_frame_rate:stream_side_data=rotation:format=duration', '-of', 'json', file],
    { encoding: 'utf8', windowsHide: true })
  if (r.error) throw new Error('ffprobe is missing. Install ffmpeg first.')
  let j = {}
  try { j = JSON.parse(r.stdout) } catch {}
  const v = (j.streams || []).find((s) => s.codec_type === 'video')
  if (!v || !v.width) throw new Error('Cannot read ' + path.basename(file))
  const turned = (v.side_data_list || []).some((s) => Math.abs(s.rotation || 0) % 180 === 90)
  const [a, b] = (v.avg_frame_rate || '').split('/').map(Number)
  return {
    fps: a > 0 && b > 0 ? Math.max(1, Math.min(60, a / b)) : 30,
    width: turned ? v.height : v.width, height: turned ? v.width : v.height,
    duration: Number(j.format?.duration) || 0, audio: j.streams.some((s) => s.codec_type === 'audio'),
  }
}

function ff(args) {
  return new Promise((done, fail) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []; let err = ''
    p.stdout.on('data', (d) => chunks.push(d)); p.stderr.on('data', (d) => (err += d)); p.on('error', fail)
    p.on('close', (code) => (code ? fail(new Error(err.trim().split('\n')[0] || 'ffmpeg failed')) : done(Buffer.concat(chunks))))
  })
}

const RAW = ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']

/** Crop for a zoom level; x and y (0 to 1) say where to look. */
export const cropFor = ({ by, x, y }) => (by === 1 ? '' : `crop=iw/${by}:ih/${by}:(iw-iw/${by})*${x}:(ih-ih/${by})*${y},`)

/** One video frame at its best: sharp scaling and a palette of its own. */
export async function readFrame(file, at, w, h, crop = '') {
  return ff(['-ss', String(at), '-t', '0.5', '-i', file, '-filter_complex',
    `[0:v]trim=end_frame=1,${crop}scale=${w}:${h}:flags=lanczos,split[a][c];[a]palettegen=max_colors=256:reserve_transparent=0[p];[c][p]paletteuse=dither=sierra2_4a`,
    '-frames:v', '1', ...RAW])
}

export async function readImage(file, w, h, crop = '') {
  return ff(['-i', file, '-filter_complex',
    `[0:v]trim=end_frame=1,${crop}scale=${w}:${h}:flags=lanczos,format=rgba[i];color=0x1e1e1e:s=${w}x${h}[b];[b][i]overlay=shortest=1,format=rgb24,split[a][c];[a]palettegen=max_colors=256:reserve_transparent=0[p];[c][p]paletteuse=dither=sierra2_4a`,
    '-frames:v', '1', ...RAW])
}

/** One palette for the whole video, from its keyframes, so colors don't flicker. 128 colors without
    dithering is 40% less for the terminal to read; paused frames get the full 256. */
async function videoPalette(file) {
  const s = fs.statSync(file)
  const png = path.join(DIR, `pal128-${Buffer.from(file).toString('base64url').slice(-60)}-${s.size}-${Math.round(s.mtimeMs)}.png`)
  if (!fs.existsSync(png))
    await ff(['-y', '-skip_frame', 'nokey', '-i', file, '-vf', 'scale=320:-2,palettegen=max_colors=128:reserve_transparent=0', '-frames:v', '1', '-update', '1', png])
  return png
}

/** Raw frames from `from` seconds on. */
async function* frames(file, pal, from, fps, w, h, crop, hold) {
  const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-ss', String(from), '-i', file, '-i', pal, '-filter_complex',
    `[0:v]fps=${fps},${crop}scale=${w}:${h}:flags=bicubic[v];[v][1:v]paletteuse=dither=none`, ...RAW],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  hold.proc = p
  const size = w * h * 3
  let buf = Buffer.allocUnsafe(size), n = 0
  try {
    for await (let d of p.stdout) {
      while (d.length) {
        const k = d.copy(buf, n)
        n += k; d = d.subarray(k)
        if (n === size) { yield buf; buf = Buffer.allocUnsafe(size); n = 0 }
      }
    }
  } finally { p.kill() }
}

// ---------- encoding ahead, on its own thread ----------

const AHEAD = 6 // frames ready before they are due

/** The worker: decodes and encodes, at most AHEAD frames past what the viewer has taken. */
async function encodeAhead({ file, pal, from, fps, w, h, crop }) {
  const hold = {}, colors = newPalette(), shown = []
  let credit = AHEAD, wake
  parentPort.on('message', (m) => {
    if (m === 'stop') { hold.proc?.kill(); process.exit() } // ends this thread only
    credit++; wake?.()
  })
  for await (const rgb of frames(file, pal, from, fps, w, h, crop, hold)) {
    const strips = changed(toIndexed(rgb, w * h, colors).index, w, h, colors, shown)
    while (credit <= 0) await new Promise((r) => (wake = r))
    credit--
    parentPort.postMessage(strips)
  }
  parentPort.postMessage(null)
}

/** Encoded frames in order. `take()` gives null at the end or after `kill()`. */
function encoder(job) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { encode: job } }), ready = []
  let ended = false, error = null, wake
  const on = () => { wake?.(); wake = null }
  worker.on('message', (m) => { if (m) ready.push(m); else { ended = true; worker.postMessage('stop') } on() })
  worker.on('error', (e) => { error = e; ended = true; on() })
  worker.on('exit', () => { ended = true; on() })
  const filled = async (n) => { while (ready.length < n && !ended) await new Promise((r) => (wake = r)) }
  return {
    filled,
    async take() {
      await filled(1)
      if (error) throw error
      if (!ready.length) return null
      if (!ended) worker.postMessage('more')
      return ready.shift()
    },
    kill() { ready.length = 0; ended = true; worker.postMessage('stop'); on() },
  }
}

// ---------- the viewer ----------

async function view(files, opts) {
  const tty = process.stdout
  if (!tty.isTTY || !process.stdin.isTTY) throw new Error('Run this in a terminal, or add --pane.')
  fs.mkdirSync(TAB, { recursive: true })
  const me = String(process.pid), other = owner()
  if (/^\d+$/.test(other)) { send({ files, full: opts.full }); return } // one viewer at a time
  fs.writeFileSync(ALIVE, me)
  let list = files, full = opts.full, pos = 0, info, time = 0, paused = false, muted = opts.mute, stop = false, turn = 0
  let cell = [10, 20], canSixel = null, layout = '', zoom = { by: 1, x: 0.5, y: 0.5 }, audio = null, hold = {}, note = '', stats = { shown: 0, skipped: 0, ms: 0, acks: 0 }
  const waits = []
  const write = (b) => new Promise((r) => tty.write(b, r))
  const leave = () => { audio?.kill(); hold.proc?.kill(); try { if (fs.readFileSync(ALIVE, 'utf8') === me) fs.unlinkSync(ALIVE) } catch {}; tty.write('\x1b[?2026l\x1b[?25h\x1b[?1049l') }

  // Resolves once the terminal has drawn everything sent so far
  const drawn = () => new Promise((r) => {
    const t = setTimeout(() => { const i = waits.indexOf(ok); if (i >= 0) waits.splice(i, 1); r(false) }, 1000)
    const ok = () => { clearTimeout(t); stats.acks++; r(true) }
    waits.push(ok); tty.write('\x1b[6n')
  })
  const silence = () => { audio?.kill(); audio = null }
  const again = () => { turn++; note = ''; hold.proc?.kill(); silence() }
  const go = (d) => { pos = (pos + d + list.length) % list.length; time = 0; zoom = { by: 1, x: 0.5, y: 0.5 }; paused = false; again() }
  const seek = (to) => { time = Math.max(0, Math.min(to, Math.max(0, info.duration - 0.05))); again() }

  const pan = (dx, dy) => {
    if (zoom.by === 1) return
    const c = (v) => Math.max(0, Math.min(1, v))
    zoom = { ...zoom, x: c(zoom.x + dx), y: c(zoom.y + dy) }; again()
  }

  process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('latin1')
  process.stdin.on('data', (s) => {
    s = s.replace(/\x1b\[\d+;\d+R/g, () => { waits.shift()?.(); return '' })
      .replace(/\x1b\[\?([\d;]*)c/g, (_, a) => { canSixel = a.split(';').includes('4'); return '' })
      .replace(/\x1b\[6;(\d+);(\d+)t/g, (_, h, w) => { if (+h && +w) cell = [+w, +h]; return '' })
    const isVideo = info && kind(list[pos]) === 'video'
    for (const k of s.match(/\x1b\[[A-D]|[\s\S]/g) || []) {
      if (k === 'q' || k === '\x03' || k === '\x1b') { stop = true; again() }
      else if (k === 'n') go(1)
      else if (k === 'p') go(-1)
      else if (k === 'z') { zoom = { ...zoom, by: (zoom.by % 3) + 1 }; again() }
      else if (k === 'w') pan(0, -0.25)
      else if (k === 's') pan(0, 0.25)
      else if (k === 'a') pan(-0.25, 0)
      else if (k === 'd') pan(0.25, 0)
      else if (k === '\x1b[C') isVideo ? seek(time + 2) : go(1)
      else if (k === '\x1b[D') isVideo ? seek(time - 2) : go(-1)
      else if (!isVideo) continue
      else if (k === ' ') { if (!paused && time >= info.duration - 0.1) time = 0; else paused = !paused; again() }
      else if (k === 'c') { // OSC 52 puts it on the clipboard
        const v = time.toFixed(2) + 's'
        note = '  copied ' + v; tty.write(`\x1b]52;c;${Buffer.from(v).toString('base64')}\x07` + status())
      }
      else if (k === 'o') {
        const f = forPlayer(list[pos], full)
        paused = true; again(); note = '  opened ' + (f === list[pos] ? 'in player' : path.basename(f))
        openOutside(f, () => { note = '  could not open the player'; tty.write(status()) })
      }
      else if (k === 'r') { paused = false; seek(0) }
      else if (k === 'm') { muted = !muted; again() }
      else if (k === '.') { paused = true; seek(time + 1 / info.fps) }
      else if (k === ',') { paused = true; seek(time - 1 / info.fps) }
    }
  })
  let resize; tty.on('resize', () => { stats.resizes = (stats.resizes || 0) + 1; clearTimeout(resize); resize = setTimeout(again, 200) })
  const beat = () => fs.writeFileSync(ALIVE, me)
  setInterval(() => {
    beat()
    try { const r = JSON.parse(fs.readFileSync(REQUEST, 'utf8')); fs.unlinkSync(REQUEST); if (r.close) { stop = true; again() } else { list = r.files; full = r.full; pos = 0; go(0) } } catch {}
  }, 400).unref()
  process.on('exit', leave); process.on('SIGHUP', () => process.exit()); process.on('SIGTERM', () => process.exit())

  tty.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[16t\x1b[c')
  for (let i = 0; i < 20 && canSixel === null; i++) await sleep(50)
  if (canSixel === false) { leave(); throw new Error('This terminal has no Sixel graphics. Use Windows Terminal 1.22 or newer.') }

  const status = () => {
    const name = path.basename(list[pos]), many = list.length > 1 ? ` ${pos + 1}/${list.length}` : ''
    const bar = kind(list[pos]) === 'video'
      ? `${paused ? '❚❚' : '▶'} ${time.toFixed(2)}s / ${info.duration.toFixed(1)}s${muted ? ' muted' : ''}  ${zoom.by > 1 ? `${zoom.by}x wasd ` : ''}o player  space ←→ , . z c m r q`
      : `${info.width}x${info.height}  ${zoom.by > 1 ? `${zoom.by}x wasd ` : ''}z ${list.length > 1 ? 'n p ' : ''}q`
    const s = `${bar}  ${name}${many}${note}`
    return `\x1b[${tty.rows};1H\x1b[0;2m${s.slice(0, tty.columns - 1)}\x1b[0m\x1b[K`
  }

  // The terminal takes in everything after 2026h without showing it, until 2026l
  const load = (strips, col) => write(Buffer.concat(['\x1b[?2026h',
    ...strips.flatMap(([i, bytes]) => [`\x1b[${1 + Math.round((i * STRIP) / cell[1])};${col}H`, bytes]),
    status()].map((x) => (typeof x === 'string' ? Buffer.from(x) : x))))
  const reveal = () => write('\x1b[?2026l')
  const show = async (strips, col) => { await load(strips, col); await reveal() }

  const paint = async (rgb, w, h, col) => {
    const { index, palette } = toIndexed(rgb, w * h)
    await show(changed(index, w, h, palette, []), col)
    await drawn()
    stats.shown++
  }

  // Test hook: --keys "z d c" presses each key in turn, then quits
  if (opts.keys) { let i = 0; stats.log = []; setInterval(() => { stats.log.push([opts.keys[i - 1], time, zoom.by, note]); process.stdin.emit('data', opts.keys[i++] ?? 'q') }, 900) }

  while (!stop) {
    const mine = turn, file = list[pos], fresh = () => mine === turn && !stop
    try {
      info = probe(file)
      const maxW = tty.columns * cell[0], maxH = (tty.rows - 1) * cell[1]
      const [w, h] = fit(info.width, info.height, maxW, maxH, zoom.by > 1), crop = cropFor(zoom)
      const col = 1 + Math.max(0, Math.floor((maxW - w) / 2 / cell[0]))
      const now = [file, w, h, col, tty.columns, tty.rows].join('|')
      if (layout !== now) { layout = now; tty.write('\x1b[2J' + status()) }
      if (kind(file) === 'image') {
        const rgb = await readImage(file, w, h, crop)
        if (fresh()) await paint(rgb, w, h, col)
        if (opts.bench) break
        while (fresh()) await sleep(40)
        continue
      }
      if (paused || time >= info.duration - 0.1) {
        const rgb = await readFrame(file, time, w, h, crop)
        if (fresh() && rgb.length === w * h * 3) await paint(rgb, w, h, col)
        tty.write(status())
        while (fresh()) await sleep(40)
        continue
      }
      const pal = await videoPalette(file)
      if (!fresh()) continue
      const from = time, fps = opts.fps || info.fps, step = 1000 / fps, pending = new Map() // strips of skipped frames wait here
      const film = hold.proc = encoder({ file, pal, from, fps, w, h, crop })
      let begin = 0, out = 0
      await film.filled(4)
      for (let n = 0; fresh(); n++) {
        const strips = await film.take()
        if (!strips || !fresh()) break
        for (const [i, bytes] of strips) pending.set(i, bytes)
        if (!begin) {
          if (info.audio && !muted) audio = spawn('ffplay', ['-nodisp', '-vn', '-autoexit', '-loglevel', 'quiet', '-ss', String(from), file], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
          begin = performance.now() + (audio ? 150 : 0) // ffplay needs a moment before sound comes out
        }
        const due = begin + n * step
        if (performance.now() - due > step) { stats.skipped++; continue }
        await until(out + Math.min(10, step * 0.3)) // time to paint the last frame before holding the screen again
        if (!fresh()) break
        const t0 = performance.now()
        time = Math.min(info.duration, from + n / fps)
        await load([...pending], col)
        await drawn() // taken in, so showing it is instant
        pending.clear()
        stats.shown++; stats.ms += performance.now() - t0
        await until(due)
        await reveal()
        out = performance.now()
        stats.late = Math.max(stats.late || 0, out - due); if (out - due > 3) stats.lateFrames = (stats.lateFrames || 0) + 1
        if (opts.bench && performance.now() - begin > opts.bench * 1000) { stop = true; break }
      }
      if (fresh() && pending.size) await show([...pending], col)
      if (fresh()) { time = info.duration; paused = false; silence(); tty.write(status()); while (fresh()) await sleep(40) }
    } catch (e) {
      if (!fresh()) continue
      layout = ''; tty.write(`\x1b[2J\x1b[1;1H${e.message}\r\n\r\nn next   q close`)
      stats.error = e.message
      if (opts.bench) break
      while (fresh()) await sleep(40)
    }
  }
  if (opts.bench || opts.keys) fs.writeFileSync(path.join(DIR, 'bench.json'), JSON.stringify({ ...stats, avgMs: stats.ms / stats.shown, canSixel, cell, zoom, time, note, layout, columns: tty.columns, rows: tty.rows }))
  process.exit(0)
}

// ---------- opening the pane ----------

/** The options the viewer in the pane needs too. */
const flags = (o) => [...(o.fps ? ['--fps', String(o.fps)] : []), ...(o.bench ? ['--bench', String(o.bench)] : []), ...(o.keys ? ['--keys', o.keys.join(' ')] : []), ...(o.mute ? ['--mute'] : [])]

async function openPane(files, opts) {
  fs.mkdirSync(TAB, { recursive: true })
  const what = path.basename(files[0]) + (files.length > 1 ? ` (+${files.length - 1} more, n/p to switch)` : '')
  const later = () => console.log(`Another tab is in front, so ${what} opens when you're back in this tab.`)
  const now = owner(), list = JSON.stringify({ files, full: opts.full, borrowed: opts.borrowed })
  fs.writeFileSync(LIST, list) // also when a viewer is open, because --last reads it
  if (now === 'starting' || now === 'waiting') return later()
  if (now) {
    send({ files, full: opts.full })
    return console.log('Showing ' + what + ' in the open viewer.')
  }
  try { fs.unlinkSync(REQUEST) } catch {}
  fs.writeFileSync(ALIVE, 'starting') // claims the slot until the pane is up
  spawn(process.execPath, [fileURLToPath(import.meta.url), '--slot', SLOT, '--wait', String(process.pid), ...flags(opts), ...(opts.focus ? ['--focus'] : [])], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  // Stay until the waiter has found this tab: it looks for it from this process up
  while (owner() === 'starting') await sleep(50)
  const state = owner()
  if (state === 'waiting') return later()
  if (!state) throw new Error('The viewer did not open. Is Windows Terminal (wt.exe) installed?')
  console.log('Opened ' + what + (opts.focus ? '. q closes it.' : '. Alt+Right moves to it, q closes it.'))
}

/** Runs on its own: splits the pane of process `from` once it's the active one, because wt can only split that. */
async function splitWhenActive(from, opts) {
  const claimed = () => { try { return ['starting', 'waiting'].includes(fs.readFileSync(ALIVE, 'utf8')) } catch { return false } }
  const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('pane-active.ps1', import.meta.url)), from, String(process.pid)],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  let said = ''
  ps.stdout.on('data', (d) => { said += d; if (/waiting/.test(said) && claimed()) fs.writeFileSync(ALIVE, 'waiting') })
  const beat = setInterval(() => { if (claimed()) fs.utimesSync(ALIVE, new Date(), new Date()); else ps.kill() }, 1000) // --close removes the file
  await new Promise((r) => { ps.on('error', () => { said = 'unknown'; r() }); ps.on('close', r) })
  clearInterval(beat)
  if (!claimed()) return
  if (!/here|unknown/.test(said)) return fs.unlinkSync(ALIVE) // the tab was closed
  fs.writeFileSync(ALIVE, 'opening')
  const args = ['-w', '0', 'split-pane', '-V', '-s', '0.5', '--title', 'media', 'cmd', '/c', 'node', fileURLToPath(import.meta.url), '--slot', SLOT, '--list', LIST, ...flags(opts)]
  args.push('&', 'exit', '0') // Windows Terminal keeps a pane open unless its command ends with 0
  if (!opts.focus) args.push(';', 'move-focus', 'left')
  spawn('wt.exe', args, { detached: true, stdio: 'ignore' }).on('error', () => fs.unlinkSync(ALIVE)).unref()
}

if (!isMainThread && workerData?.encode) await encodeAhead(workerData.encode)
else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = {}, rest = []
  let files, fullFile
  const a = process.argv.slice(2)
  try {
    while (a.length) {
      const x = a.shift()
      if (x === '--pane') opts.pane = true
      else if (x === '--close') opts.close = true
      else if (x === '--slot') a.shift() // read at the top
      else if (x === '--wait') opts.wait = a.shift()
      else if (x === '--focus') opts.focus = true
      else if (x === '--full') fullFile = resolveArgs([a.shift() ?? ''])[0]
      else if (x === '--mute') opts.mute = true
      else if (x === '--fps') opts.fps = Math.max(1, Math.min(60, Number(a.shift()) || 30))
      else if (x === '--bench') opts.bench = Number(a.shift()) || 5
      else if (x === '--keys') opts.keys = a.shift().split(' ').map((k) => (k === 'space' ? ' ' : k))
      else if (x === '--list') ({ files, full: opts.full } = JSON.parse(fs.readFileSync(a.shift(), 'utf8')))
      else if (x === '--last') ({ files, full: opts.full, borrowed: opts.borrowed } = lastShown())
      else rest.push(x)
    }
    if (opts.close) { const who = owner(); if (who) { if (who === 'starting' || who === 'waiting') fs.unlinkSync(ALIVE); else send({ close: true }); console.log('Closed the viewer.') } else console.log('No viewer is open.'); process.exit(0) }
    if (opts.wait) await splitWhenActive(opts.wait, opts)
    else {
      files ??= resolveArgs(rest.length ? rest : ['.'])
      if (fullFile) opts.full = { [files[0]]: fullFile }
      if (opts.pane) await openPane(files, opts)
      else await view(files, opts)
    }
  } catch (e) {
    console.error(e.message); process.exitCode = 1
    if (process.stdout.isTTY && a.length === 0 && process.argv.includes('--list')) await sleep(6000) // time to read it before the pane closes
  }
}
