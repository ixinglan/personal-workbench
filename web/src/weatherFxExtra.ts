/* ------------------------------------------------------------------
   可插拔氛围效果 · Extra effects

   引擎只负责 rAF / 尺寸 / 主题 / 指针，效果各自实现 rebuild / update / draw。
   这样每加一种效果不必再动引擎的粒子 switch，也不会把「天气粒子」的
   假设强加给极光、霜花、星尘这类完全不同的视觉。

   - 霜花：参考 Bing 首页的「窗口冰封」，按六折分支从四角生长（DLA 的
     视觉近似），增量画进离屏画布，主画布每帧只 drawImage 一次。
   - 极光：流动帘幕（波形上下边界 + 垂直渐变），不是贴图平移。
   - 星尘：唯一可被指针驱动的效果，pointer-events:none 的画布照样能
     监听 window 的 pointermove / pointerdown。
   ------------------------------------------------------------------ */

export type ExtraPreset = 'frost' | 'mist' | 'aurora' | 'starry' | 'dust' | 'autumn' | 'stardust'
export type FxGroup = 'weather' | 'light' | 'play'

export interface FxRuntime {
  ctx: CanvasRenderingContext2D
  w: number; h: number; dpr: number
  clock: number
  wind: number
  /** 归一化指针与像素指针；px/py 供交互效果直接使用 */
  pointerX: number; pointerY: number
  pointerPx: number; pointerPy: number
  pointerMovedAt: number
  pointerPulse: number
  intensity: number
  speed: number
  dark: boolean
  reduce: boolean
}

export interface ExtraEffect {
  rebuild(rt: FxRuntime): void
  update(rt: FxRuntime, dt: number): void
  draw(rt: FxRuntime): void
  destroy?(): void
}

export interface ExtraMeta {
  id: ExtraPreset
  name: string
  desc: string
  group: FxGroup
  hint?: string
}

export const EXTRA_PRESETS: ReadonlyArray<ExtraMeta> = [
  { id: 'frost', name: '霜花', desc: '窗上结霜', group: 'weather', hint: '冰晶会从四角慢慢长出，只覆盖边缘，中间内容保持清晰。' },
  { id: 'mist', name: '晨雾', desc: '贴地流雾', group: 'weather' },
  { id: 'aurora', name: '极光', desc: '流光帘幕', group: 'light', hint: '暗色主题下更漂亮。' },
  { id: 'starry', name: '星河', desc: '星点 · 流星', group: 'light', hint: '暗色主题下更漂亮。' },
  { id: 'dust', name: '斜光浮尘', desc: '光束 · 微尘', group: 'light' },
  { id: 'autumn', name: '落叶知秋', desc: '银杏 · 枫叶', group: 'play' },
  { id: 'stardust', name: '光标星尘', desc: '跟随指针', group: 'play', hint: '移动或点击鼠标试试，星尘会跟着你。' },
]

const EXTRA_IDS: string[] = EXTRA_PRESETS.map(p => p.id)
export const isExtraPreset = (p: string): p is ExtraPreset => EXTRA_IDS.includes(p)

/** 面板分组顺序：天气 → 光境 → 意趣 */
export const FX_GROUPS: ReadonlyArray<{ id: FxGroup; name: string; en: string }> = [
  { id: 'weather', name: '天气', en: 'WEATHER' },
  { id: 'light', name: '光境', en: 'LIGHT' },
  { id: 'play', name: '意趣', en: 'PLAY' },
]

const TAU = Math.PI * 2
const rand = (a: number, b: number) => a + Math.random() * (b - a)
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
const density = (rt: FxRuntime, factor: number, max = 320) =>
  Math.min(max, Math.round(clamp(rt.w * rt.h / 9000, 70, 420) * factor
    * (.35 + rt.intensity / 100 * 1.1) * (rt.reduce ? .4 : 1)))

function offscreen(w: number, h = w): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h))
  const x = c.getContext('2d')
  if (!x) throw new Error('2d context unavailable')
  return [c, x]
}

/** 径向柔光：中心色 → 中间色 → 同色系全透明 */
function radial(size: number, core: string, mid: string, edge: string): HTMLCanvasElement {
  const [c, x] = offscreen(size)
  const g = x.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  g.addColorStop(0, core); g.addColorStop(.4, mid); g.addColorStop(1, edge)
  x.fillStyle = g; x.fillRect(0, 0, size, size)
  return c
}

/** 头亮尾淡的水平线，x=W 为头部（流星 / 拖尾用） */
function fadeLine(w: number, h: number, color: string): HTMLCanvasElement {
  const [c, x] = offscreen(w, h)
  const g = x.createLinearGradient(0, 0, w, 0)
  g.addColorStop(0, `${color},0)`)
  g.addColorStop(.55, `${color},.28)`)
  g.addColorStop(1, `${color},.95)`)
  x.fillStyle = g; x.fillRect(0, h / 2 - 1.5, w, 3)
  return c
}

function leafSprite(kind: 'ginkgo' | 'maple'): HTMLCanvasElement {
  const S = 96
  const [c, x] = offscreen(S)
  x.translate(S / 2, S / 2)
  x.shadowColor = 'rgba(96,58,22,.35)'; x.shadowBlur = 7
  const g = x.createLinearGradient(-30, -34, 28, 34)
  if (kind === 'ginkgo') {
    g.addColorStop(0, '#FFE9A3'); g.addColorStop(.55, '#F2BE55'); g.addColorStop(1, '#D98B32')
    x.fillStyle = g
    x.beginPath()
    x.moveTo(0, 34)
    x.bezierCurveTo(-34, 12, -40, -24, -16, -34)
    x.quadraticCurveTo(0, -22, 16, -34)
    x.bezierCurveTo(40, -24, 34, 12, 0, 34)
    x.fill()
  } else {
    g.addColorStop(0, '#F6B36A'); g.addColorStop(.5, '#D96B3C'); g.addColorStop(1, '#9E3B2C')
    x.fillStyle = g
    // 五裂掌状枫叶：折线勾出裂片，比星形更接近真实叶缘
    const pts: Array<[number, number]> = [
      [0, 34], [-6, 14], [-24, 20], [-18, 4], [-36, -2], [-20, -12],
      [-26, -30], [-9, -21], [0, -38], [9, -21], [26, -30], [20, -12],
      [36, -2], [18, 4], [24, 20], [6, 14],
    ]
    x.beginPath(); x.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) x.lineTo(pts[i][0], pts[i][1])
    x.closePath(); x.fill()
  }
  x.shadowBlur = 0
  x.strokeStyle = 'rgba(255,246,220,.5)'; x.lineWidth = 1.2
  x.beginPath(); x.moveTo(0, 34); x.lineTo(0, -20); x.stroke()
  return c
}

interface Sprites {
  mist: { light: HTMLCanvasElement; dark: HTMLCanvasElement }
  soft: HTMLCanvasElement
  meteor: HTMLCanvasElement
  motes: HTMLCanvasElement[]
  ginkgo: HTMLCanvasElement
  maple: HTMLCanvasElement
}
let sprites: Sprites | null = null
function getSprites(): Sprites {
  if (sprites) return sprites
  sprites = {
    mist: {
      light: radial(256, 'rgba(120,146,170,.85)', 'rgba(150,174,192,.34)', 'rgba(150,174,192,0)'),
      dark: radial(256, 'rgba(216,234,250,.8)', 'rgba(180,210,236,.3)', 'rgba(180,210,236,0)'),
    },
    soft: radial(64, 'rgba(255,255,255,.95)', 'rgba(226,240,255,.32)', 'rgba(226,240,255,0)'),
    meteor: fadeLine(180, 12, 'rgba(226,240,255'),
    motes: [
      radial(48, 'rgba(255,214,138,.98)', 'rgba(255,214,138,.34)', 'rgba(255,214,138,0)'),
      radial(48, 'rgba(146,228,192,.98)', 'rgba(146,228,192,.32)', 'rgba(146,228,192,0)'),
      radial(48, 'rgba(196,182,242,.98)', 'rgba(196,182,242,.32)', 'rgba(196,182,242,0)'),
    ],
    ginkgo: leafSprite('ginkgo'),
    maple: leafSprite('maple'),
  }
  return sprites
}

/* ------------------------------------------------------------------
   霜花：六折分支从四边生长，增量画到离屏画布
   ------------------------------------------------------------------ */
interface FrostSeg {
  x1: number; y1: number; x2: number; y2: number
  width: number; alpha: number; at: number; dot: boolean; drawn: boolean
}

function frostEffect(): ExtraEffect {
  let off: HTMLCanvasElement | null = null
  let octx: CanvasRenderingContext2D | null = null
  let segs: FrostSeg[] = []
  let cursor = 0
  let born = 0

  const paint = (rt: FxRuntime, s: FrostSeg) => {
    if (!octx) return
    octx.strokeStyle = rt.dark ? `rgba(216,238,255,${s.alpha})` : `rgba(255,255,255,${s.alpha})`
    octx.lineWidth = s.width
    octx.lineCap = 'round'
    octx.shadowColor = rt.dark ? 'rgba(120,180,240,.8)' : 'rgba(58,88,122,.75)'
    octx.shadowBlur = 6
    octx.beginPath(); octx.moveTo(s.x1, s.y1); octx.lineTo(s.x2, s.y2); octx.stroke()
    if (s.dot) {
      octx.fillStyle = rt.dark ? 'rgba(234,248,255,.9)' : 'rgba(255,255,255,.95)'
      octx.beginPath(); octx.arc(s.x2, s.y2, s.width * 1.2, 0, TAU); octx.fill()
    }
  }

  const grow = (rt: FxRuntime, x: number, y: number, angle: number, len: number, depth: number, at: number, edge: number) => {
    if (depth > 3 || len < 7 || segs.length > 620) return
    const nx = x + Math.cos(angle) * len
    const ny = y + Math.sin(angle) * len
    // 只在四边约 1/3 区域结霜，正文永远清晰
    if (Math.min(nx, rt.w - nx, ny, rt.h - ny) > edge) return
    segs.push({
      x1: x, y1: y, x2: nx, y2: ny,
      width: Math.max(.7, 2.3 - depth * .45),
      alpha: Math.max(.3, .95 - depth * .15),
      at, dot: depth > 0 && Math.random() < .3, drawn: false,
    })
    const next = at + rand(.12, .3)
    for (const d of [-1, 1]) {
      grow(rt, nx, ny, angle + d * (Math.PI / 3 + rand(-.14, .14)), len * rand(.5, .68), depth + 1, next, edge)
    }
    if (Math.random() < .66) grow(rt, nx, ny, angle + rand(-.16, .16), len * .68, depth + 1, next, edge)
  }

  return {
    rebuild(rt) {
      const [c, x] = offscreen(rt.w, rt.h)
      off = c; octx = x
      segs = []; cursor = 0; born = rt.clock
      // 四角雾面：玻璃起霜时先有一层朦胧，之后才长出枝晶
      const radius = Math.min(rt.w, rt.h) * .46
      for (const [cx, cy] of [[0, 0], [rt.w, 0], [0, rt.h], [rt.w, rt.h]] as const) {
        const g = x.createRadialGradient(cx, cy, 0, cx, cy, radius)
        g.addColorStop(0, rt.dark ? 'rgba(168,208,244,.14)' : 'rgba(255,255,255,.2)')
        g.addColorStop(1, 'rgba(180,214,244,0)')
        x.fillStyle = g; x.fillRect(0, 0, rt.w, rt.h)
      }
      const edge = Math.min(rt.w, rt.h) * .32
      const seeds: Array<[number, number, number]> = [
        [0, 0, Math.PI / 4], [rt.w, 0, Math.PI * .75],
        [0, rt.h, -Math.PI / 4], [rt.w, rt.h, -Math.PI * .75],
        [rt.w * .5, 0, Math.PI / 2], [rt.w * .5, rt.h, -Math.PI / 2],
        [0, rt.h * .5, 0], [rt.w, rt.h * .5, Math.PI],
        [rt.w * .2, 0, Math.PI / 2], [rt.w * .8, rt.h, -Math.PI / 2],
      ]
      for (const [sx, sy, a] of seeds) {
        for (let i = 0; i < 4; i++) grow(rt, sx, sy, a + rand(-.52, .52), rand(36, 74), 0, rand(0, .7), edge)
      }
      segs.sort((a, b) => a.at - b.at)
      // 减弱动效：不播生长过程，直接呈现完成态
      if (rt.reduce) for (const s of segs) { s.drawn = true; s.at = 0; paint(rt, s) }
    },
    update(rt) {
      if (rt.reduce || !octx) return
      const elapsed = rt.clock - born
      while (cursor < segs.length && segs[cursor].at <= elapsed) {
        const s = segs[cursor++]
        if (!s.drawn) { s.drawn = true; paint(rt, s) }
      }
    },
    draw(rt) {
      if (!off) return
      rt.ctx.globalAlpha = (rt.dark ? .95 : .9) * (rt.reduce ? 1 : .9 + .1 * Math.sin(rt.clock * .45))
      rt.ctx.drawImage(off, 0, 0, rt.w, rt.h)
      rt.ctx.globalAlpha = 1
    },
    destroy() { off = null; octx = null; segs = [] },
  }
}

/* ------------------------------------------------------------------
   晨雾：大面积柔光雾带缓慢横移，几乎不影响正文可读性
   ------------------------------------------------------------------ */
interface MistBand { x: number; y: number; w: number; h: number; speed: number; phase: number; alpha: number }

function mistEffect(): ExtraEffect {
  let bands: MistBand[] = []
  return {
    rebuild(rt) {
      const n = Math.round(4 + rt.intensity / 100 * 3)
      bands = Array.from({ length: n }, (_, i) => ({
        x: rand(-rt.w * .35, rt.w * .8),
        y: rt.h * (i % 2 ? rand(.02, .3) : rand(.56, .96)),
        w: rand(rt.w * .6, rt.w * 1.2),
        h: rand(rt.h * .16, rt.h * .34),
        speed: rand(6, 20) * (rt.reduce ? .35 : 1),
        phase: rand(0, TAU), alpha: rand(.4, .9),
      }))
    },
    update(rt, dt) {
      for (const b of bands) {
        b.x += b.speed * (1 + rt.wind * .3) * dt
        if (b.x > rt.w + b.w * .2) b.x = -b.w
      }
    },
    draw(rt) {
      const s = getSprites().mist[rt.dark ? 'dark' : 'light']
      for (const b of bands) {
        rt.ctx.globalAlpha = b.alpha * (rt.dark ? .5 : .4)
          * (rt.reduce ? 1 : .86 + .14 * Math.sin(rt.clock * .35 + b.phase))
        rt.ctx.drawImage(s, b.x, b.y + (rt.reduce ? 0 : Math.sin(rt.clock * .2 + b.phase) * 12), b.w, b.h)
      }
      rt.ctx.globalAlpha = 1
    },
  }
}

/* ------------------------------------------------------------------
   极光：波形帘幕，上下边界各由两条不同频率的正弦叠加
   ------------------------------------------------------------------ */
interface AuroraBand { base: number; amp: number; height: number; phase: number; speed: number; hue: number; alpha: number }

function auroraEffect(): ExtraEffect {
  let bands: AuroraBand[] = []
  const wave = (b: AuroraBand, x: number, t: number, reduce: boolean) => {
    if (reduce) return b.base + Math.sin(x * .006 + b.phase) * b.amp * .5
    return b.base
      + Math.sin(x * .006 + t * b.speed + b.phase) * b.amp
      + Math.sin(x * .013 - t * b.speed * .7 + b.phase) * b.amp * .36
  }
  return {
    rebuild(rt) {
      const h = rt.h
      bands = [
        { base: h * .08, amp: h * .07, height: h * .34, phase: 0, speed: .32, hue: 152, alpha: 1 },
        { base: h * .17, amp: h * .055, height: h * .3, phase: 1.7, speed: .24, hue: 186, alpha: .8 },
        { base: h * .27, amp: h * .045, height: h * .26, phase: 3.4, speed: .19, hue: 264, alpha: .58 },
      ]
    },
    update() { /* 相位直接由 rt.clock 计算，无独立状态 */ },
    draw(rt) {
      const ctx = rt.ctx
      // 暗色用 lighter 加法合成，同等的 alpha 比亮色亮得多，必须压低，
      // 否则整块内容会被染成荧光绿，正文对比度就没了
      const strength = (rt.dark ? .22 : .32) * (.55 + rt.intensity / 100 * .7)
      ctx.save()
      ctx.globalCompositeOperation = rt.dark ? 'lighter' : 'source-over'
      const N = 26
      for (const b of bands) {
        const grad = ctx.createLinearGradient(0, b.base - b.amp, 0, b.base + b.height)
        grad.addColorStop(0, `hsla(${b.hue},90%,64%,0)`)
        grad.addColorStop(.24, `hsla(${b.hue},88%,62%,${strength * b.alpha})`)
        grad.addColorStop(.55, `hsla(${b.hue + 18},86%,58%,${strength * b.alpha * .55})`)
        grad.addColorStop(1, `hsla(${b.hue + 34},84%,56%,0)`)
        ctx.fillStyle = grad
        ctx.beginPath()
        for (let i = 0; i <= N; i++) {
          const x = i / N * rt.w
          const y = wave(b, x, rt.clock, rt.reduce)
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
        }
        for (let i = N; i >= 0; i--) {
          const x = i / N * rt.w
          ctx.lineTo(x, wave(b, x, rt.clock, rt.reduce) + b.height * (.72 + .28 * Math.sin(x * .008 + rt.clock * .2)))
        }
        ctx.closePath(); ctx.fill()
        // 前缘细亮线：亮色主题下也能读出流动的帘幕，而不是糊成一片色块
        ctx.beginPath()
        for (let i = 0; i <= N; i++) {
          const x = i / N * rt.w
          const y = wave(b, x, rt.clock, rt.reduce)
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = `hsla(${b.hue},92%,${rt.dark ? 76 : 50}%,${strength * b.alpha * .85})`
        ctx.lineWidth = rt.dark ? 1.5 : 1.2
        ctx.shadowColor = `hsla(${b.hue},95%,66%,.65)`
        ctx.shadowBlur = 9
        ctx.stroke()
        ctx.shadowBlur = 0
      }
      ctx.restore()
    },
  }
}

/* ------------------------------------------------------------------
   星河：闪烁星点 + 偶发带渐隐拖尾的流星
   ------------------------------------------------------------------ */
interface Star { x: number; y: number; size: number; phase: number; freq: number; alpha: number }
interface Meteor { x: number; y: number; vx: number; vy: number; life: number; max: number; len: number }

function starryEffect(): ExtraEffect {
  let stars: Star[] = []
  let meteors: Meteor[] = []
  let next = 0
  return {
    rebuild(rt) {
      stars = Array.from({ length: density(rt, 1.15, 280) }, () => ({
        x: rand(0, rt.w), y: rand(0, rt.h * .82),
        size: rand(.7, 1.9), phase: rand(0, TAU), freq: rand(.5, 1.9), alpha: rand(.35, .95),
      }))
      meteors = []
      next = rt.clock + rand(1.2, 3.2)
    },
    update(rt, dt) {
      if (!rt.reduce && rt.clock >= next && meteors.length < 3) {
        const fromLeft = Math.random() < .5
        meteors.push({
          x: fromLeft ? rand(rt.w * .1, rt.w * .5) : rand(rt.w * .5, rt.w * .95),
          y: rand(-20, rt.h * .3),
          vx: (fromLeft ? 1 : -1) * rand(360, 620) * rt.speed,
          vy: rand(190, 310) * rt.speed,
          life: .95, max: .95, len: rand(110, 220),
        })
        next = rt.clock + rand(2.6, 6.4) - rt.intensity / 100 * 1.4
      }
      for (let i = meteors.length - 1; i >= 0; i--) {
        const m = meteors[i]
        m.x += m.vx * dt; m.y += m.vy * dt; m.life -= dt
        if (m.life <= 0 || m.y > rt.h + 60 || m.x < -260 || m.x > rt.w + 260) meteors.splice(i, 1)
      }
    },
    draw(rt) {
      const ctx = rt.ctx
      const s = getSprites()
      if (rt.dark) {
        const g = ctx.createLinearGradient(0, 0, 0, rt.h * .72)
        g.addColorStop(0, 'rgba(16,24,48,.2)'); g.addColorStop(1, 'rgba(16,24,48,0)')
        ctx.fillStyle = g; ctx.fillRect(0, 0, rt.w, rt.h * .72)
      }
      for (const st of stars) {
        const tw = rt.reduce ? .7 : .42 + .58 * Math.pow(Math.max(0, Math.sin(rt.clock * st.freq + st.phase)), 2)
        ctx.globalAlpha = st.alpha * tw * (rt.dark ? .85 : .55)
        ctx.fillStyle = rt.dark ? '#E8F2FF' : '#5B7796'
        ctx.fillRect(st.x, st.y, st.size, st.size)
      }
      for (const m of meteors) {
        const a = clamp(m.life / m.max, 0, 1)
        const angle = Math.atan2(m.vy, m.vx)
        ctx.save(); ctx.translate(m.x, m.y); ctx.rotate(angle)
        ctx.globalAlpha = a * (rt.dark ? .9 : .6)
        ctx.drawImage(s.meteor, -m.len, -6, m.len, 12)
        ctx.restore()
        ctx.globalAlpha = a * .9
        ctx.drawImage(s.soft, m.x - 9, m.y - 9, 18, 18)
      }
      ctx.globalAlpha = 1
    },
  }
}

/* ------------------------------------------------------------------
   斜光浮尘：静态光柱烘焙进离屏画布，只有微尘每帧更新（丁达尔效应）
   ------------------------------------------------------------------ */
interface Mote { x: number; y: number; vx: number; vy: number; size: number; phase: number; alpha: number }

function dustEffect(): ExtraEffect {
  let beam: HTMLCanvasElement | null = null
  let motes: Mote[] = []
  return {
    rebuild(rt) {
      const [c, x] = offscreen(rt.w, rt.h)
      const color = rt.dark ? '255,240,208' : '255,244,214'
      for (const [offset, width, alpha] of [[0, .3, .13], [.14, .15, .08]] as const) {
        const x0 = rt.w * (.02 + offset)
        const bandW = rt.w * width
        x.save()
        x.beginPath()
        x.moveTo(x0, 0); x.lineTo(x0 + bandW, 0)
        x.lineTo(x0 + bandW + rt.w * .52, rt.h); x.lineTo(x0 + rt.w * .52, rt.h)
        x.closePath(); x.clip()
        const g = x.createLinearGradient(x0, 0, x0 + bandW, 0)
        g.addColorStop(0, `rgba(${color},0)`)
        g.addColorStop(.5, `rgba(${color},${alpha})`)
        g.addColorStop(1, `rgba(${color},0)`)
        x.fillStyle = g; x.fillRect(0, 0, rt.w, rt.h)
        x.restore()
      }
      beam = c
      motes = Array.from({ length: density(rt, .62, 150) }, () => ({
        x: rand(0, rt.w), y: rand(0, rt.h),
        vx: rand(-9, 9) * rt.speed, vy: rand(-7, 5) * rt.speed,
        size: rand(.8, 2.1), phase: rand(0, TAU), alpha: rand(.35, .95),
      }))
    },
    update(rt, dt) {
      for (const p of motes) {
        p.vx = clamp(p.vx + rand(-9, 9) * dt, -14, 14)
        p.vy = clamp(p.vy + rand(-8, 8) * dt, -12, 8)
        p.x += (p.vx + Math.sin(rt.clock * .3 + p.phase) * 3) * dt
        p.y += p.vy * dt
        if (p.x < -10) p.x = rt.w + 10; else if (p.x > rt.w + 10) p.x = -10
        if (p.y < -10) p.y = rt.h + 10; else if (p.y > rt.h + 10) p.y = -10
      }
    },
    draw(rt) {
      const ctx = rt.ctx
      if (beam) {
        ctx.globalAlpha = rt.reduce ? 1 : .82 + .18 * Math.sin(rt.clock * .28)
        ctx.drawImage(beam, 0, 0, rt.w, rt.h)
      }
      const s = getSprites().soft
      const center = rt.w * .1 + rt.w * .15
      for (const p of motes) {
        const beamX = center + (p.y / rt.h) * rt.w * .52
        const inBeam = Math.abs(p.x - beamX) < rt.w * .2
        const a = p.alpha * (inBeam ? 1 : .28) * (rt.dark ? .8 : .55)
        ctx.globalAlpha = a
        if (inBeam) ctx.drawImage(s, p.x - p.size * 4, p.y - p.size * 4, p.size * 8, p.size * 8)
        else {
          ctx.fillStyle = rt.dark ? '#FFF3D6' : '#8C7A58'
          ctx.fillRect(p.x, p.y, p.size, p.size)
        }
      }
      ctx.globalAlpha = 1
    },
    destroy() { beam = null; motes = [] },
  }
}

/* ------------------------------------------------------------------
   落叶知秋：银杏 / 枫叶，旋转 + 横向压缩模拟翻面
   ------------------------------------------------------------------ */
interface Leaf { x: number; y: number; vx: number; vy: number; size: number; rot: number; spin: number; phase: number; freq: number; alpha: number; kind: 0 | 1 }

function autumnEffect(): ExtraEffect {
  let leaves: Leaf[] = []
  return {
    rebuild(rt) {
      leaves = Array.from({ length: density(rt, .46, 120) }, () => ({
        x: rand(-40, rt.w), y: rand(-30, rt.h),
        vx: rand(12, 40) * rt.speed, vy: rand(20, 52) * rt.speed,
        size: rand(6, 13), rot: rand(0, TAU), spin: rand(-1.5, 1.5),
        phase: rand(0, TAU), freq: rand(.5, 1.5),
        alpha: rand(.68, 1), kind: Math.random() < .5 ? 0 : 1,
      }))
    },
    update(rt, dt) {
      for (const p of leaves) {
        p.x += (p.vx + rt.wind * 24 + Math.sin(rt.clock * p.freq + p.phase) * 14) * dt
        p.y += (p.vy + Math.cos(rt.clock * p.freq * .8 + p.phase) * 8) * dt
        p.rot += p.spin * dt
        if (p.y > rt.h + p.size * 2) { p.y = -rand(20, 90); p.x = rand(-40, rt.w) }
        if (p.x > rt.w + 50) p.x = -40
      }
    },
    draw(rt) {
      const s = getSprites()
      for (const p of leaves) {
        const flip = .4 + .6 * Math.abs(Math.cos(rt.clock * p.freq * 1.3 + p.phase))
        rt.ctx.save()
        rt.ctx.translate(p.x, p.y); rt.ctx.rotate(p.rot); rt.ctx.scale(flip, 1)
        rt.ctx.globalAlpha = p.alpha
        rt.ctx.drawImage(p.kind ? s.maple : s.ginkgo, -p.size, -p.size, p.size * 2, p.size * 2)
        rt.ctx.restore()
      }
      rt.ctx.globalAlpha = 1
    },
  }
}

/* ------------------------------------------------------------------
   光标星尘：唯一由指针驱动的效果。拖尾、点击爆发、近距斥力、闲置时低频漂浮
   ------------------------------------------------------------------ */
interface DustP { x: number; y: number; vx: number; vy: number; life: number; max: number; size: number; hue: number }

function stardustEffect(): ExtraEffect {
  let ps: DustP[] = []
  let lastX = -1, lastY = -1
  let lastPulse = 0
  let idle = 0

  const spawn = (x: number, y: number, vx: number, vy: number, big = false) => {
    if (ps.length > 240) return
    ps.push({
      x, y, vx, vy,
      life: big ? rand(.6, 1.2) : rand(.4, .9), max: big ? 1.2 : .9,
      size: big ? rand(3, 7) : rand(1.8, 4.6),
      hue: Math.floor(rand(0, 3)),
    })
  }

  return {
    rebuild(rt) {
      ps = []; lastX = -1; lastY = -1; lastPulse = rt.pointerPulse; idle = 0
    },
    update(rt, dt) {
      const px = rt.pointerPx, py = rt.pointerPy
      const fresh = rt.clock - rt.pointerMovedAt < .14
      if (fresh) {
        if (lastX < 0) { lastX = px; lastY = py }
        const dx = px - lastX, dy = py - lastY
        const dist = Math.hypot(dx, dy)
        if (dist > 2) {
          const n = clamp(Math.round(dist / 9), 1, 4) * (rt.reduce ? 1 : 2)
          for (let i = 0; i < n; i++) {
            const t = i / n
            spawn(lastX + dx * t + rand(-4, 4), lastY + dy * t + rand(-4, 4),
              dx * .35 + rand(-42, 42), dy * .35 + rand(-42, 42))
          }
          lastX = px; lastY = py
        }
        idle = 0
      } else if (rt.clock - rt.pointerMovedAt > 2) {
        idle += dt
        if (idle > .22) { idle = 0; spawn(rand(rt.w * .3, rt.w * .7), rand(rt.h * .3, rt.h * .7), rand(-12, 12), rand(-16, 4)) }
      }
      if (rt.pointerPulse !== lastPulse) {
        lastPulse = rt.pointerPulse
        const n = rt.reduce ? 8 : 24
        for (let i = 0; i < n; i++) {
          const a = i / n * TAU + rand(-.2, .2)
          const v = rand(60, 190)
          spawn(px, py, Math.cos(a) * v, Math.sin(a) * v, true)
        }
      }
      for (let i = ps.length - 1; i >= 0; i--) {
        const p = ps[i]
        const d = Math.hypot(p.x - px, p.y - py)
        if (fresh && d < 80 && d > 1) {
          const f = (1 - d / 80) * 120 * dt
          p.vx += (p.x - px) / d * f
          p.vy += (p.y - py) / d * f
        }
        p.vx *= 1 - Math.min(.9, dt * 1.8)
        p.vy = p.vy * (1 - Math.min(.9, dt * 1.8)) - dt * 9
        p.x += p.vx * dt; p.y += p.vy * dt
        p.life -= dt
        if (p.life <= 0) ps.splice(i, 1)
      }
    },
    draw(rt) {
      const s = getSprites().motes
      for (const p of ps) {
        const a = clamp(p.life / p.max, 0, 1)
        const r = p.size * (.7 + .5 * a)
        rt.ctx.globalAlpha = a * (rt.dark ? .95 : .8)
        rt.ctx.drawImage(s[p.hue], p.x - r * 2, p.y - r * 2, r * 4, r * 4)
      }
      rt.ctx.globalAlpha = 1
    },
  }
}

export function createExtraEffect(preset: ExtraPreset): ExtraEffect {
  switch (preset) {
    case 'frost': return frostEffect()
    case 'mist': return mistEffect()
    case 'aurora': return auroraEffect()
    case 'starry': return starryEffect()
    case 'dust': return dustEffect()
    case 'autumn': return autumnEffect()
    case 'stardust': return stardustEffect()
    default: return frostEffect()
  }
}
