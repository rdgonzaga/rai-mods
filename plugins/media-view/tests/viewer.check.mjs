// node tests/viewer.check.mjs: decodes the viewer's own sixel and compares it with the source pixels.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cropFor, fit, forPlayer, readFrame, readImage, resolveArgs, sixel, toIndexed, probe } from '../viewer.mjs'

function decode(buf, w, h) {
  const s = buf.toString('latin1'), body = s.slice(s.indexOf('q') + 1, s.lastIndexOf('\x1b')).replace(/^"[\d;]+/, '')
  const px = new Int32Array(w * h).fill(-1), pal = {}
  let x = 0, y = 0, c = 0
  for (const m of body.matchAll(/#(\d+)(?:;2;(\d+);(\d+);(\d+))?|!(\d+)([?-~])|([?-~])|(\$)|(-)/g)) {
    if (m[1]) { c = +m[1]; if (m[2]) pal[c] = [+m[2], +m[3], +m[4]] }
    else if (m[8]) x = 0
    else if (m[9]) { x = 0; y += 6 }
    else {
      const n = m[5] ? +m[5] : 1, bits = (m[6] ?? m[7]).charCodeAt(0) - 63
      for (let i = 0; i < n; i++, x++) for (let r = 0; r < 6; r++) if (bits & (1 << r)) px[(y + r) * w + x] = c
    }
  }
  return { px, pal }
}
const W = 131, H = 47, rgb = Buffer.alloc(W * H * 3)
for (let i = 0; i < W * H; i++) { rgb[i * 3] = (i % 7) * 30; rgb[i * 3 + 1] = ((i / W) | 0) % 5 * 50; rgb[i * 3 + 2] = i % 50 < 25 ? 0 : 200 }
const { index, palette } = toIndexed(rgb, W * H)
for (const [a, b] of [[0, H], [6, 30]]) {
  const { px, pal } = decode(sixel(index, W, a, b, palette), W, b - a)
  assert.deepEqual([...px], [...index.subarray(a * W, b * W)])
  for (const c in pal) assert.equal(pal[c][0], Math.round(((palette[c] >> 16) * 100) / 255))
}
assert.deepEqual(fit(1080, 1920, 800, 960), [540, 960])
assert.deepEqual(fit(100, 100, 800, 960), [100, 100])
assert.throws(() => resolveArgs(['nope.png']), /Not found/)
assert.throws(() => resolveArgs([fileURLToPath(import.meta.url)]), /Not an image/)
assert.equal(cropFor({ by: 1, x: 0.5, y: 0.5 }), '')
const here = fileURLToPath(import.meta.url)
assert.equal(forPlayer('a.mp4'), 'a.mp4')
assert.equal(forPlayer('a.mp4', { 'a.mp4': here }), here)
assert.equal(forPlayer('b.mp4', { 'a.mp4': here }), 'b.mp4')
assert.equal(forPlayer('a.mp4', { 'a.mp4': 'gone.mp4' }), 'a.mp4')

// Each terminal tab has its own viewer: tab B must not see, feed or close tab A's
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-view-check-'))
const slot = (tab) => path.join(temp, 'claude-media-view', 'tab-' + tab)
const cli = (tab, ...args) => spawnSync(process.execPath, [path.join(path.dirname(here), '..', 'viewer.mjs'), ...args],
  { encoding: 'utf8', env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, WT_SESSION: tab } }).stdout.trim()
const alive = (tab, who) => { fs.mkdirSync(slot(tab), { recursive: true }); fs.writeFileSync(path.join(slot(tab), 'alive'), who) }
const pic = path.join(temp, 'a.png'); fs.writeFileSync(pic, '')
alive('A', '123')
assert.equal(cli('B', '--close'), 'No viewer is open.')
assert.match(cli('A', '--pane', pic), /in the open viewer/)
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(slot('A'), 'request.json'), 'utf8')).files, [pic])
alive('A', '123')
assert.equal(cli('A', '--close'), 'Closed the viewer.')
// Still waiting for its tab: a new file replaces the one that would have opened, and --close calls it off
alive('C', 'waiting')
assert.match(cli('C', '--pane', pic), /when you're back in this tab/)
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(slot('C'), 'list.json'), 'utf8')).files, [pic])
alive('C', 'waiting')
assert.equal(cli('C', '--close'), 'Closed the viewer.')
assert.ok(!fs.existsSync(path.join(slot('C'), 'alive')))
// --last: this tab's last file, also when it went to a viewer that was already open
const pic2 = path.join(temp, 'b.png'), pic3 = path.join(temp, 'c.png'); fs.writeFileSync(pic2, ''); fs.writeFileSync(pic3, '')
const show = (tab, ...args) => { alive(tab, '123'); return cli(tab, '--pane', ...args) }
show('A', pic); show('A', pic2); show('B', pic3)
assert.match(show('A', '--last'), /Showing b\.png/)
// A tab that has shown nothing borrows the newest, and looks again each time instead of sticking to it
show('B', pic3)
assert.match(show('D', '--last'), /Showing c\.png/)
show('A', pic)
assert.match(show('D', '--last'), /Showing a\.png/)
show('D', pic2); show('A', pic)
assert.match(show('D', '--last'), /Showing b\.png/)
fs.rmSync(temp, { recursive: true })

const file = process.argv[2]
if (file) {
  const i = probe(file), [w, h] = fit(i.width, i.height, 900, 900), t = performance.now()
  const t2 = performance.now()
  for (const by of [1, 3]) assert.equal((await readFrame(file, 0, w, h, cropFor({ by, x: 1, y: 0 }))).length, w * h * 3)
  assert.ok(performance.now() - t2 < 6000, 'one frame must not read the whole video')
  const img = await readImage(file, w, h), t1 = performance.now()
  assert.equal(img.length, w * h * 3)
  const q = toIndexed(img, w * h); assert.ok(q.palette.length <= 256)
  const s = sixel(q.index, w, 0, h, q.palette)
  console.log(`${w}x${h} ffmpeg ${(t1 - t) | 0}ms, encode ${(performance.now() - t1) | 0}ms, ${(s.length / 1024) | 0}KB, ${q.palette.length} colors`)
}
console.log('ok')
