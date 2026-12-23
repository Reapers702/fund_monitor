// 生成应用图标（纯 Node，无外部依赖）：深蓝渐变圆角底 + 上升柱状图 + 趋势折线箭头 + AI 星芒
// 输出 build/icon.png、build/icon.ico、build/icon.icns、resources/icon.png
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// ---------- 配色 ----------
const C = {
  bgTL: [8, 24, 46],
  bgBR: [13, 58, 82],
  glow: [56, 189, 248],
  warm: [251, 191, 36],
  bar1: [34, 211, 238],
  bar2: [45, 212, 191],
  bar3: [134, 239, 172],
  bar4: [251, 191, 36],
  line: [255, 107, 107],
  lineHi: [255, 196, 140],
  spark: [224, 247, 255]
}

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v))
const mix = (a, b, t) => a + (b - a) * t
const mixColor = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
const smooth = (t) => t * t * (3 - 2 * t)

// ---------- 画布 ----------
function createCanvas(size) {
  const buf = new Float64Array(size * size * 4) // r,g,b,a 0..255 / 0..1
  return { size, buf }
}
function blendPx(canvas, ix, iy, [r, g, b], alpha) {
  if (alpha <= 0) return
  const i = (iy * canvas.size + ix) * 4
  const a = clamp(alpha)
  const da = canvas.buf[i + 3]
  const outA = a + da * (1 - a)
  if (outA <= 0) return
  canvas.buf[i] = (r * a + canvas.buf[i] * da * (1 - a)) / outA
  canvas.buf[i + 1] = (g * a + canvas.buf[i + 1] * da * (1 - a)) / outA
  canvas.buf[i + 2] = (b * a + canvas.buf[i + 2] * da * (1 - a)) / outA
  canvas.buf[i + 3] = outA
}

// ---------- SDF ----------
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r
  const qy = Math.abs(y - cy) - hh + r
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r
}
function sdSegment(x, y, ax, ay, bx, by) {
  const pax = x - ax
  const pay = y - ay
  const bax = bx - ax
  const bay = by - ay
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay))
  return Math.hypot(pax - bax * h, pay - bay * h)
}

// 在指定包围盒内按 SDF 画形状
function drawSDF(canvas, bbox, sdf, fill) {
  const { size } = canvas
  const px = 1 / size
  const x0 = Math.max(0, Math.floor((bbox[0] - px * 2) * size))
  const y0 = Math.max(0, Math.floor((bbox[1] - px * 2) * size))
  const x1 = Math.min(size - 1, Math.ceil((bbox[2] + px * 2) * size))
  const y1 = Math.min(size - 1, Math.ceil((bbox[3] + px * 2) * size))
  for (let iy = y0; iy <= y1; iy++) {
    const y = (iy + 0.5) / size
    for (let ix = x0; ix <= x1; ix++) {
      const x = (ix + 0.5) / size
      const d = sdf(x, y)
      const cov = clamp(0.5 - d / px)
      if (cov <= 0) continue
      fill(x, y, cov, ix, iy)
    }
  }
}

function renderIcon(size) {
  const canvas = createCanvas(size)
  const { buf } = canvas
  const px = 1 / size

  // 1) 圆角方形底（squircle 近似）+ 渐变 + 高光
  const bgSdf = (x, y) => sdRoundRect(x, y, 0.5, 0.5, 0.5, 0.5, 0.225)
  drawSDF(canvas, [0, 0, 1, 1], bgSdf, (x, y, cov, ix, iy) => {
    const t = clamp((x * 0.55 + y * 0.85) / 1.4)
    let c = mixColor(C.bgTL, C.bgBR, smooth(t))
    // 左上青色柔光
    const g1 = Math.exp(-((x - 0.18) ** 2 + (y - 0.14) ** 2) / 0.16)
    c = mixColor(c, C.glow, g1 * 0.22)
    // 右下暖色柔光
    const g2 = Math.exp(-((x - 0.88) ** 2 + (y - 0.92) ** 2) / 0.12)
    c = mixColor(c, C.warm, g2 * 0.1)
    blendPx(canvas, ix, iy, c, cov)
  })

  // 2) 内描边高光
  drawSDF(canvas, [0, 0, 1, 1], bgSdf, (x, y, cov, ix, iy) => {
    const d = bgSdf(x, y)
    const band = clamp(1 - Math.abs(d + 0.012) / 0.012)
    if (band <= 0) return
    blendPx(canvas, ix, iy, [255, 255, 255], band * 0.14 * cov)
  })

  // 3) 柱状图（4 根递升圆角柱）
  const barBaseY = 0.735
  const barW = 0.105
  const barGap = 0.05
  const barX0 = 0.19
  const barDefs = [
    { h: 0.13, c: C.bar1 },
    { h: 0.2, c: C.bar2 },
    { h: 0.275, c: C.bar3 },
    { h: 0.36, c: C.bar4 }
  ]
  for (let i = 0; i < barDefs.length; i++) {
    const cx = barX0 + barW / 2 + i * (barW + barGap)
    const top = barBaseY - barDefs[i].h
    const cy = (top + barBaseY) / 2
    const hh = barDefs[i].h / 2
    drawSDF(
      canvas,
      [cx - barW / 2, top, cx + barW / 2, barBaseY],
      (x, y) => sdRoundRect(x, y, cx, cy, barW / 2, hh, 0.032),
      (x, y, cov, ix, iy) => {
        const t = clamp((y - top) / barDefs[i].h)
        const c = mixColor(mixColor(barDefs[i].c, [255, 255, 255], 0.28), barDefs[i].c, smooth(t))
        blendPx(canvas, ix, iy, c, cov)
      }
    )
  }

  // 4) 趋势折线 + 箭头（红色，代表上涨）
  const lineW = 0.052
  const tip = [0.8, 0.285]
  const lastAnchor = [0.465, 0.55]
  const dx = tip[0] - lastAnchor[0]
  const dy = tip[1] - lastAnchor[1]
  const len = Math.hypot(dx, dy)
  const ux = dx / len
  const uy = dy / len
  const arrowLen = 0.135
  const arrowHalfW = 0.075
  const baseCenter = [tip[0] - ux * arrowLen, tip[1] - uy * arrowLen]
  const pxv = -uy
  const pyv = ux
  const pts = [[0.175, 0.62], [0.325, 0.495], lastAnchor, baseCenter]
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[i + 1]
    const bbox = [
      Math.min(ax, bx) - lineW,
      Math.min(ay, by) - lineW,
      Math.max(ax, bx) + lineW,
      Math.max(ay, by) + lineW
    ]
    drawSDF(
      canvas,
      bbox,
      (x, y) => sdSegment(x, y, ax, ay, bx, by) - lineW / 2,
      (x, y, cov, ix, iy) => {
        const c = mixColor(C.line, C.lineHi, clamp((x - 0.2) / 0.6))
        blendPx(canvas, ix, iy, c, cov)
      }
    )
  }
  // 箭头三角（3x3 采样抗锯齿）
  const triPts = [
    tip,
    [baseCenter[0] + pxv * arrowHalfW, baseCenter[1] + pyv * arrowHalfW],
    [baseCenter[0] - pxv * arrowHalfW, baseCenter[1] - pyv * arrowHalfW]
  ]
  const inTri = (x, y) => {
    const [a, b, c] = triPts
    const d1 = (x - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (y - b[1])
    const d2 = (x - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (y - c[1])
    const d3 = (x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])
    const neg = d1 < 0 || d2 < 0 || d3 < 0
    const pos = d1 > 0 || d2 > 0 || d3 > 0
    return !(neg && pos)
  }
  const triBbox = [
    Math.min(...triPts.map((p) => p[0])) - px,
    Math.min(...triPts.map((p) => p[1])) - px,
    Math.max(...triPts.map((p) => p[0])) + px,
    Math.max(...triPts.map((p) => p[1])) + px
  ]
  const sample = 3
  for (
    let iy = Math.max(0, Math.floor(triBbox[1] * size));
    iy <= Math.min(size - 1, Math.ceil(triBbox[3] * size));
    iy++
  ) {
    for (
      let ix = Math.max(0, Math.floor(triBbox[0] * size));
      ix <= Math.min(size - 1, Math.ceil(triBbox[2] * size));
      ix++
    ) {
      let hits = 0
      for (let sy = 0; sy < sample; sy++) {
        for (let sx = 0; sx < sample; sx++) {
          const x = (ix + (sx + 0.5) / sample) / size
          const y = (iy + (sy + 0.5) / sample) / size
          if (inTri(x, y)) hits++
        }
      }
      if (hits > 0) blendPx(canvas, ix, iy, C.lineHi, hits / (sample * sample))
    }
  }

  // 5) AI 星芒（4 角星 + 小星）
  const drawSparkle = (cx, cy, r) => {
    const sample = 3
    const x0 = Math.max(0, Math.floor((cx - r - px) * size))
    const y0 = Math.max(0, Math.floor((cy - r - px) * size))
    const x1 = Math.min(size - 1, Math.ceil((cx + r + px) * size))
    const y1 = Math.min(size - 1, Math.ceil((cy + r + px) * size))
    // 光晕：圆盘内径向衰减到 0，避免矩形硬边
    const gr = r * 2.1
    const gx0 = Math.max(0, Math.floor((cx - gr) * size))
    const gy0 = Math.max(0, Math.floor((cy - gr) * size))
    const gx1 = Math.min(size - 1, Math.ceil((cx + gr) * size))
    const gy1 = Math.min(size - 1, Math.ceil((cy + gr) * size))
    for (let iy = gy0; iy <= gy1; iy++) {
      for (let ix = gx0; ix <= gx1; ix++) {
        const x = (ix + 0.5) / size
        const y = (iy + 0.5) / size
        const d = Math.hypot(x - cx, y - cy) / gr
        if (d >= 1) continue
        const glow = (1 - d) ** 2 * 0.26
        blendPx(canvas, ix, iy, C.spark, glow)
      }
    }
    // 星形（内凹四角星：sqrt(|dx|/r)+sqrt(|dy|/r) <= 1，轮廓更柔和）
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        let hits = 0
        for (let sy = 0; sy < sample; sy++) {
          for (let sx = 0; sx < sample; sx++) {
            const x = (ix + (sx + 0.5) / sample) / size
            const y = (iy + (sy + 0.5) / sample) / size
            const u = Math.abs(x - cx) / r
            const v = Math.abs(y - cy) / r
            if (Math.sqrt(u) + Math.sqrt(v) <= 1.0) hits++
          }
        }
        if (hits === 0) continue
        const t = clamp((ix / size - (cx - r)) / (2 * r))
        const c = mixColor([255, 255, 255], C.spark, 0.45 + t * 0.25)
        blendPx(canvas, ix, iy, c, hits / (sample * sample))
      }
    }
  }
  drawSparkle(0.745, 0.185, 0.074)
  drawSparkle(0.865, 0.305, 0.03)

  return canvas
}

// ---------- PNG 编码 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}
function canvasToRgba(canvas) {
  const { size, buf } = canvas
  const out = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = clamp(Math.round(buf[i * 4]), 0, 255)
    out[i * 4 + 1] = clamp(Math.round(buf[i * 4 + 1]), 0, 255)
    out[i * 4 + 2] = clamp(Math.round(buf[i * 4 + 2]), 0, 255)
    out[i * 4 + 3] = clamp(Math.round(buf[i * 4 + 3] * 255), 0, 255)
  }
  return out
}
function encodePng(canvas) {
  const { size } = canvas
  const rgba = canvasToRgba(canvas)
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// ---------- ICO 编码（小尺寸用 BMP/DIB，保证兼容；256 用 PNG） ----------
function encodeBmpFrame(size, rgba) {
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8) // XOR + AND 高度翻倍
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16)
  header.writeUInt32LE(size * size * 4, 20)
  const xor = Buffer.alloc(size * size * 4)
  // BMP 32bpp BGRA，行倒序（底到顶）
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y
    for (let x = 0; x < size; x++) {
      const si = (srcY * size + x) * 4
      const di = (y * size + x) * 4
      xor[di] = rgba[si + 2]
      xor[di + 1] = rgba[si + 1]
      xor[di + 2] = rgba[si]
      xor[di + 3] = rgba[si + 3]
    }
  }
  // AND 掩码：每行按 32bit 对齐；alpha=0 处置 1
  const maskRowBytes = Math.ceil(size / 32) * 4
  const mask = Buffer.alloc(maskRowBytes * size)
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y
    for (let x = 0; x < size; x++) {
      const a = rgba[(srcY * size + x) * 4 + 3]
      if (a < 128) mask[y * maskRowBytes + (x >> 3)] |= 0x80 >> (x & 7)
    }
  }
  return Buffer.concat([header, xor, mask])
}
function encodeIco(frames) {
  // frames: [{size, png, rgba}]
  const count = frames.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(count, 4)
  const entries = []
  const blobs = []
  let offset = 6 + count * 16
  for (const f of frames) {
    const data = f.size >= 256 ? f.png : encodeBmpFrame(f.size, f.rgba)
    const e = Buffer.alloc(16)
    e[0] = f.size >= 256 ? 0 : f.size
    e[1] = f.size >= 256 ? 0 : f.size
    e[2] = 0
    e[3] = 0
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(data.length, 8)
    e.writeUInt32LE(offset, 12)
    entries.push(e)
    blobs.push(data)
    offset += data.length
  }
  return Buffer.concat([header, ...entries, ...blobs])
}

// ---------- ICNS 编码（PNG 压缩的图标块） ----------
function encodeIcns(pngBySize) {
  const chunks = []
  const add = (type, size) => {
    const png = pngBySize[size]
    if (!png) return
    const head = Buffer.alloc(8)
    head.write(type, 0, 'ascii')
    head.writeUInt32BE(8 + png.length, 4)
    chunks.push(head, png)
  }
  // 标准尺寸 + Retina 尺寸
  add('icp4', 16)
  add('icp5', 32)
  add('icp6', 64)
  add('ic07', 128)
  add('ic08', 256)
  add('ic09', 512)
  add('ic11', 32) // 16@2x
  add('ic12', 64) // 32@2x
  add('ic13', 256)
  add('ic14', 512)
  const body = Buffer.concat(chunks)
  const header = Buffer.alloc(8)
  header.write('icns', 0, 'ascii')
  header.writeUInt32BE(8 + body.length, 4)
  return Buffer.concat([header, body])
}

// ---------- 输出 ----------
const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
const pngBySize = {}
const rgbaBySize = {}
for (const s of sizes) {
  const canvas = renderIcon(s)
  const rgba = canvasToRgba(canvas)
  rgbaBySize[s] = rgba
  pngBySize[s] = encodePng(canvas)
  console.log(`rendered ${s}x${s} (${pngBySize[s].length} bytes)`)
}
writeFileSync(join(ROOT, 'build/icon.png'), pngBySize[512])
writeFileSync(join(ROOT, 'resources/icon.png'), pngBySize[512])
writeFileSync(
  join(ROOT, 'build/icon.ico'),
  encodeIco(
    [16, 24, 32, 48, 64, 128, 256].map((s) => ({ size: s, png: pngBySize[s], rgba: rgbaBySize[s] }))
  )
)
writeFileSync(join(ROOT, 'build/icon.icns'), encodeIcns(pngBySize))
console.log('wrote build/icon.png, resources/icon.png, build/icon.ico, build/icon.icns')
