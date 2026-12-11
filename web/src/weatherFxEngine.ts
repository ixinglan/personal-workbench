import { useSyncExternalStore } from 'react'
import { safeStorage } from './components'
import {
  EXTRA_PRESETS, createExtraEffect, isExtraPreset,
  type ExtraEffect, type ExtraPreset, type FxGroup, type FxRuntime,
} from './weatherFxExtra'

export { FX_GROUPS } from './weatherFxExtra'
export type { FxGroup, ExtraPreset } from './weatherFxExtra'

/* ------------------------------------------------------------------
   氛围特效：偏好存储 + Canvas 运行时

   赏雪参考了 cn.bing.com 的雪天首页：三档尺寸的雪花贴图、每组两张错峰
   图层、近快远慢（15s / 20s / 30s）形成景深。这里把「贴图平铺」换成
   预渲染的六角枝晶 sprite + 粒子系统：保留三层景深与错峰节奏，但不会
   出现平铺纹理的重复感，还能实时响应风力、密度与鼠标位置。

   天气类粒子留在运行时里；极光 / 霜花 / 星尘这类结构完全不同的效果
   委托给 weatherFxExtra 的策略对象，互不干扰、可独立增删。
   ------------------------------------------------------------------ */

export type CorePreset = 'snow' | 'breeze' | 'drizzle' | 'downpour' | 'storm' | 'fireflies'
export type FxPreset = CorePreset | ExtraPreset

export interface FxMeta {
  id: FxPreset
  name: string
  desc: string
  group: FxGroup
  hint?: string
}

export interface FxState {
  enabled: boolean
  preset: FxPreset
  /** 10–100，映射到粒子密度与速度 */
  intensity: number
  /** 雷声音效，默认关，只有雷暴场景可用 */
  sound: boolean
  /** 开启特效时自动切到暗色主题，默认开；用户之后手动切回亮色不会被再次强制 */
  autoDark: boolean
}

const CORE_PRESETS: ReadonlyArray<FxMeta> = [
  { id: 'snow', name: '赏雪', desc: '三层雪 · 枝晶', group: 'weather' },
  { id: 'breeze', name: '和风', desc: '樱瓣 · 风痕', group: 'weather' },
  { id: 'drizzle', name: '蒙蒙细雨', desc: '细雨 · 涟漪', group: 'weather' },
  { id: 'downpour', name: '漂泊大雨', desc: '密雨 · 水花', group: 'weather' },
  { id: 'storm', name: '电闪雷鸣', desc: '雷雨 · 闪电', group: 'weather' },
  { id: 'fireflies', name: '流萤', desc: '夏夜 · 光点', group: 'light' },
]

export const FX_PRESETS: ReadonlyArray<FxMeta> = [...CORE_PRESETS, ...EXTRA_PRESETS]

const PRESET_IDS = FX_PRESETS.map(p => p.id)
const STORE_KEY = 'wb.weather.v1'
const DEFAULT_STATE: FxState = { enabled: false, preset: 'snow', intensity: 55, sound: false, autoDark: true }
const TAU = Math.PI * 2

function readState(): FxState {
  const raw = safeStorage.get(STORE_KEY)
  if (!raw) return { ...DEFAULT_STATE }
  try {
    const v = JSON.parse(raw) as Partial<FxState>
    return {
      enabled: typeof v.enabled === 'boolean' ? v.enabled : false,
      preset: PRESET_IDS.includes(v.preset as FxPreset) ? v.preset as FxPreset : 'snow',
      intensity: typeof v.intensity === 'number' && Number.isFinite(v.intensity)
        ? Math.max(10, Math.min(100, Math.round(v.intensity))) : 55,
      sound: typeof v.sound === 'boolean' ? v.sound : false,
      // 旧版本没有这个字段，按新默认值补齐，不把历史偏好重置成关闭
      autoDark: typeof v.autoDark === 'boolean' ? v.autoDark : true,
    }
  } catch { return { ...DEFAULT_STATE } }
}

let current: FxState = readState()
const listeners = new Set<() => void>()

const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export const getWeatherFx = (): FxState => current

/** 顶层 canvas 与顶栏按钮分处不同组件，用外部 store 共享，避免再包一层 Context。 */
export function setWeatherFx(patch: Partial<FxState>) {
  const next = { ...current, ...patch }
  if (next.enabled === current.enabled && next.preset === current.preset
    && next.intensity === current.intensity && next.sound === current.sound
    && next.autoDark === current.autoDark) return
  current = next
  safeStorage.set(STORE_KEY, JSON.stringify(current))
  listeners.forEach(fn => fn())
}

export function useWeatherFx(): FxState {
  return useSyncExternalStore(subscribe, getWeatherFx, getWeatherFx)
}

export function fxName(preset: FxPreset): string {
  return FX_PRESETS.find(p => p.id === preset)?.name ?? '氛围'
}

/* ------------------------------------------------------------------
   预渲染 sprite：每帧只做 drawImage，不在主画布上画路径 / 渐变。
   雪花分三档清晰度，对应 Bing 的 large / medium / small 三张贴图。
   ------------------------------------------------------------------ */

function offscreen(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas')
  c.width = c.height = size
  const x = c.getContext('2d')
  if (!x) throw new Error('2d context unavailable')
  return [c, x]
}

function snowSprite(variant: 0 | 1 | 2): HTMLCanvasElement {
  const S = 96
  const [c, x] = offscreen(S)
  const mid = S / 2
  // 柔光底：sprite 会被缩到 5–24px，纯线条会在下采样后几乎消失，
  // 先铺一层白色光晕，远景才看得见、近景才有雪的绒感。
  const halo = x.createRadialGradient(mid, mid, 0, mid, mid, S * .46)
  halo.addColorStop(0, variant === 0 ? 'rgba(255,255,255,.98)' : 'rgba(255,255,255,.62)')
  halo.addColorStop(.32, variant === 0 ? 'rgba(240,249,255,.58)' : 'rgba(238,248,255,.3)')
  halo.addColorStop(1, 'rgba(214,234,255,0)')
  x.fillStyle = halo
  x.beginPath(); x.arc(mid, mid, S * .46, 0, TAU); x.fill()
  if (variant === 0) {
    x.shadowColor = 'rgba(72,102,138,.75)'
    x.shadowBlur = 8
    x.fillStyle = 'rgba(255,255,255,.95)'
    x.beginPath(); x.arc(mid, mid, S * .12, 0, TAU); x.fill()
    return c
  }
  // 中 / 近景：六角枝晶。冷蓝灰投影让白雪花在浅色纸绿 / 壁纸上仍有轮廓。
  x.translate(mid, mid)
  x.shadowColor = 'rgba(58,88,124,.9)'
  x.shadowBlur = 9
  x.strokeStyle = variant === 2 ? 'rgba(255,255,255,1)' : 'rgba(252,254,255,.97)'
  x.lineWidth = variant === 2 ? 6 : 4.6
  x.lineCap = 'round'
  const R = variant === 2 ? S * .36 : S * .3
  for (let i = 0; i < 6; i++) {
    x.save(); x.rotate(i * Math.PI / 3)
    x.beginPath(); x.moveTo(0, 0); x.lineTo(0, -R); x.stroke()
    for (const [at, len] of [[.44, R * .27], [.72, R * .2]] as const) {
      x.beginPath()
      x.moveTo(0, -R * at); x.lineTo(len * .72, -R * at - len * .7)
      x.moveTo(0, -R * at); x.lineTo(-len * .72, -R * at - len * .7)
      x.stroke()
    }
    x.restore()
  }
  x.shadowBlur = 8
  x.fillStyle = 'rgba(255,255,255,1)'
  x.beginPath(); x.arc(0, 0, variant === 2 ? 6 : 5, 0, TAU); x.fill()
  return c
}

function petalSprite(): HTMLCanvasElement {
  const S = 96
  const [c, x] = offscreen(S)
  x.translate(S / 2, S / 2)
  x.shadowColor = 'rgba(238,150,180,.4)'
  x.shadowBlur = 9
  const g = x.createLinearGradient(0, -36, 0, 36)
  g.addColorStop(0, 'rgba(255,255,255,.98)')
  g.addColorStop(.48, 'rgba(255,218,229,.96)')
  g.addColorStop(1, 'rgba(244,164,190,.92)')
  x.fillStyle = g
  // 樱瓣：底部尖、顶部带一处浅缺口
  x.beginPath()
  x.moveTo(0, 35)
  x.bezierCurveTo(-30, 17, -34, -21, -12, -34)
  x.quadraticCurveTo(0, -23, 12, -34)
  x.bezierCurveTo(34, -21, 30, 17, 0, 35)
  x.fill()
  x.shadowBlur = 0
  x.strokeStyle = 'rgba(255,255,255,.62)'
  x.lineWidth = 1.4
  x.stroke()
  return c
}

/** 风痕：两端渐隐的细线。浅色主题用冷灰蓝、暗色用冷白，两种底色上都看得见。 */
function streakSprite(light: boolean): HTMLCanvasElement {
  const W = 128, H = 10
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const x = c.getContext('2d')
  if (!x) throw new Error('2d context unavailable')
  const rgb = light ? '86,116,144' : '206,230,250'
  const g = x.createLinearGradient(0, 0, W, 0)
  g.addColorStop(0, `rgba(${rgb},0)`)
  g.addColorStop(.32, `rgba(${rgb},.9)`)
  g.addColorStop(.72, `rgba(${rgb},.45)`)
  g.addColorStop(1, `rgba(${rgb},0)`)
  x.fillStyle = g
  x.fillRect(0, H / 2 - 1, W, 2)
  return c
}

function glowSprite(): HTMLCanvasElement {
  const S = 64
  const [c, x] = offscreen(S)
  const g = x.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2)
  g.addColorStop(0, 'rgba(255,252,214,1)')
  g.addColorStop(.12, 'rgba(255,231,120,.92)')
  g.addColorStop(.32, 'rgba(196,226,104,.34)')
  g.addColorStop(1, 'rgba(150,210,90,0)')
  x.fillStyle = g
  x.fillRect(0, 0, S, S)
  return c
}

/* ------------------------------------------------------------------
   雷声：白噪声 → 低通扫频 → 缓入缓出，默认关闭且音量克制。
   AudioContext 只在用户主动开音效后创建（满足浏览器自动播放策略）。
   ------------------------------------------------------------------ */
class ThunderAudio {
  enabled = false
  private ctx: AudioContext | null = null
  private noise: AudioBuffer | null = null
  private last = 0

  private ensure(): AudioContext {
    if (!this.ctx) {
      const Ctor: typeof AudioContext = window.AudioContext
        || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      this.ctx = new Ctor()
    }
    return this.ctx
  }

  /** 浏览器只允许在用户手势里创建 / 恢复 AudioContext，开音效时先预热。 */
  prime() {
    try {
      const ctx = this.ensure()
      if (ctx.state === 'suspended') void ctx.resume()
    } catch { /* 音频不可用时静默降级 */ }
  }

  play(distance: number) {
    if (!this.enabled) return
    const now = performance.now()
    if (now - this.last < 1400) return
    this.last = now
    try {
      const ctx = this.ensure()
      if (ctx.state === 'suspended') void ctx.resume()
      if (!this.noise) {
        const len = Math.floor(ctx.sampleRate * 2.2)
        const buf = ctx.createBuffer(1, len, ctx.sampleRate)
        const data = buf.getChannelData(0)
        for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * .8
        this.noise = buf
      }
      const src = ctx.createBufferSource()
      src.buffer = this.noise
      const lp = ctx.createBiquadFilter()
      lp.type = 'lowpass'
      const g = ctx.createGain()
      const t = ctx.currentTime + .12 * distance
      lp.frequency.setValueAtTime(680 / distance, t)
      lp.frequency.exponentialRampToValueAtTime(85, t + 1.7)
      g.gain.setValueAtTime(.0001, t)
      g.gain.exponentialRampToValueAtTime(.14 / distance, t + .12)
      g.gain.exponentialRampToValueAtTime(.0001, t + 2)
      src.connect(lp); lp.connect(g); g.connect(ctx.destination)
      src.start(t); src.stop(t + 2.1)
    } catch { /* 音频不可用时静默降级，特效照常 */ }
  }

  /** 单例：StrictMode 双挂载时不能被前一个引擎关掉，context 跟随页面生命周期。 */
  destroy() { this.enabled = false }
}

const thunderAudio = new ThunderAudio()

/** 用户点击「雷声」开关时调用，必须处在点击手势中。 */
export function primeThunderAudio() { thunderAudio.prime() }

/* ------------------------------------------------------------------ */

interface Particle {
  x: number; y: number
  vx: number; vy: number
  size: number; alpha: number
  phase: number; freq: number; sway: number
  rot: number; spin: number
  layer: 0 | 1 | 2
  group: number
}
interface Streak { x: number; y: number; len: number; speed: number; alpha: number }
interface Spark { x: number; y: number; vx: number; vy: number; life: number; max: number; ripple: boolean }
interface Bolt { paths: Array<Array<[number, number]>>; life: number; max: number }

const rand = (a: number, b: number) => a + Math.random() * (b - a)
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

export class WeatherFxEngine {
  private ctx: CanvasRenderingContext2D
  private w = 1; private h = 1; private dpr = 1
  private raf = 0; private last = 0; private clock = 0
  private running = false; private visible = true; private disposed = false
  private activePreset: FxPreset | null = null
  private intensity = -1
  private speed = 1
  private particles: Particle[] = []
  private groups: Particle[][] = [[], [], []]
  private streaks: Streak[] = []
  private sparks: Spark[] = []
  private bolt: Bolt | null = null
  private flash = 0; private doubleFlash = -1; private nextStrike = 0
  private veil: CanvasGradient | null = null
  private wind = 0; private pointerX = .5; private pointerY = .5
  private pointerPx = 0; private pointerPy = 0
  private pointerMovedAt = -100; private pointerPulse = 0
  private dark = false; private reduce = false
  private audio = thunderAudio
  private extra: ExtraEffect | null = null
  private runtime: FxRuntime
  private sprites: {
    snow: HTMLCanvasElement[]; petal: HTMLCanvasElement
    streak: { light: HTMLCanvasElement; dark: HTMLCanvasElement }
    glow: HTMLCanvasElement
  }
  private mq: MediaQueryList
  private mo: MutationObserver
  private resizeTimer = 0

  constructor(private canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d', { alpha: true })
    if (!ctx) throw new Error('2d context unavailable')
    this.ctx = ctx
    this.sprites = {
      snow: [snowSprite(0), snowSprite(1), snowSprite(2)],
      petal: petalSprite(),
      streak: { light: streakSprite(true), dark: streakSprite(false) },
      glow: glowSprite(),
    }
    this.dark = document.documentElement.getAttribute('data-theme') === 'dark'
    this.mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    this.reduce = this.mq.matches
    this.runtime = {
      ctx, w: 1, h: 1, dpr: 1, clock: 0, wind: 0,
      pointerX: .5, pointerY: .5, pointerPx: 0, pointerPy: 0,
      pointerMovedAt: -100, pointerPulse: 0,
      intensity: 55, speed: 1, dark: this.dark, reduce: this.reduce,
    }
    this.resize()
    this.mo = new MutationObserver(() => {
      this.dark = document.documentElement.getAttribute('data-theme') === 'dark'
      this.buildVeil()
      // 霜花 / 斜光把主题色烘焙进了离屏画布，换主题要重新生成
      if (this.extra && this.activePreset) this.rebuild()
    })
    this.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    window.addEventListener('resize', this.onResize)
    window.addEventListener('pointermove', this.onPointer, { passive: true })
    window.addEventListener('pointerdown', this.onPointerDown, { passive: true })
    document.addEventListener('visibilitychange', this.onVisibility)
    this.mq.addEventListener('change', this.onReduce)
  }

  /** 委托给可插拔效果前，把运行时状态同步到同一个对象，避免每帧建对象。 */
  private syncRuntime() {
    const r = this.runtime
    r.clock = this.clock; r.wind = this.wind
    r.pointerX = this.pointerX; r.pointerY = this.pointerY
    r.pointerPx = this.pointerPx; r.pointerPy = this.pointerPy
    r.pointerMovedAt = this.pointerMovedAt; r.pointerPulse = this.pointerPulse
    r.intensity = this.intensity; r.speed = this.speed
    r.dark = this.dark; r.reduce = this.reduce
  }

  setConfig(state: FxState) {
    this.audio.enabled = state.enabled && state.preset === 'storm' && state.sound
    const preset = state.enabled ? state.preset : null
    const changed = preset !== this.activePreset || state.intensity !== this.intensity
    this.activePreset = preset
    this.intensity = state.intensity
    if (!preset) {
      this.stop()
      this.extra?.destroy?.()
      this.extra = null
      this.flash = 0; this.bolt = null
      this.ctx.clearRect(0, 0, this.w, this.h)
      return
    }
    if (changed) this.rebuild()
    if (!this.running && this.visible) this.start()
  }

  destroy() {
    this.disposed = true
    this.stop()
    this.extra?.destroy?.()
    this.extra = null
    window.clearTimeout(this.resizeTimer)
    window.removeEventListener('resize', this.onResize)
    window.removeEventListener('pointermove', this.onPointer)
    window.removeEventListener('pointerdown', this.onPointerDown)
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.mq.removeEventListener('change', this.onReduce)
    this.mo.disconnect()
    this.audio.destroy()
    this.ctx.clearRect(0, 0, this.w, this.h)
  }

  private start() {
    if (this.running || this.disposed) return
    this.running = true
    this.last = 0
    this.raf = requestAnimationFrame(this.frame)
  }
  private stop() {
    this.running = false
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  private frame = (ts: number) => {
    if (!this.running) return
    if (!this.last) this.last = ts
    // 切后台回来 / 掉帧时钳住步长，粒子不会瞬间跳到屏幕外
    const dt = clamp((ts - this.last) / 1000, 0, .05)
    this.last = ts
    this.clock += dt
    this.syncRuntime()
    if (this.activePreset) { this.update(dt); this.draw() }
    this.raf = requestAnimationFrame(this.frame)
  }

  private onResize = () => {
    window.clearTimeout(this.resizeTimer)
    this.resizeTimer = window.setTimeout(() => {
      if (this.disposed) return
      this.resize()
      if (this.activePreset) this.rebuild()
    }, 120)
  }
  private onPointer = (e: PointerEvent) => {
    if (this.w <= 0) return
    this.pointerX = clamp(e.clientX / this.w, 0, 1)
    this.pointerY = clamp(e.clientY / this.h, 0, 1)
    this.pointerPx = e.clientX; this.pointerPy = e.clientY
    this.pointerMovedAt = this.clock
  }
  private onPointerDown = (e: PointerEvent) => {
    this.pointerPx = e.clientX; this.pointerPy = e.clientY
    this.pointerMovedAt = this.clock
    this.pointerPulse++
  }
  private onVisibility = () => {
    this.visible = !document.hidden
    if (!this.visible) this.stop()
    else if (this.activePreset) this.start()
  }
  private onReduce = (e: MediaQueryListEvent) => {
    this.reduce = e.matches
    if (this.activePreset) this.rebuild()
  }

  private resize() {
    this.w = Math.max(1, window.innerWidth)
    this.h = Math.max(1, window.innerHeight)
    this.dpr = Math.min(2, window.devicePixelRatio || 1)
    this.canvas.width = Math.round(this.w * this.dpr)
    this.canvas.height = Math.round(this.h * this.dpr)
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    this.runtime.w = this.w; this.runtime.h = this.h; this.runtime.dpr = this.dpr
    this.runtime.pointerPx = this.w * .5; this.runtime.pointerPy = this.h * .5
    this.buildVeil()
  }

  private buildVeil() {
    const heavy = this.activePreset === 'downpour' || this.activePreset === 'storm'
    const g = this.ctx.createLinearGradient(0, 0, 0, this.h)
    if (heavy) {
      g.addColorStop(0, this.dark ? 'rgba(20,34,52,.24)' : 'rgba(62,88,116,.13)')
      g.addColorStop(.5, 'rgba(40,60,80,0)')
      g.addColorStop(1, this.dark ? 'rgba(14,26,42,.26)' : 'rgba(58,84,112,.14)')
    } else {
      g.addColorStop(0, this.dark ? 'rgba(26,44,64,.12)' : 'rgba(86,112,140,.07)')
      g.addColorStop(1, 'rgba(60,86,110,0)')
    }
    this.veil = g
  }

  private rebuild() {
    const preset = this.activePreset
    if (!preset) return
    const k = .35 + this.intensity / 100 * 1.1
    this.speed = (.78 + k * .32) * (this.reduce ? .55 : 1)
    this.syncRuntime()
    this.extra?.destroy?.()
    this.extra = null
    // 非天气粒子类效果交给策略对象，运行时不再维护它们的粒子状态
    if (isExtraPreset(preset)) {
      const effect = createExtraEffect(preset)
      this.extra = effect
      effect.rebuild(this.runtime)
      this.particles = []
      this.groups = [[], [], []]
      this.streaks = []; this.sparks = []
      this.bolt = null; this.flash = 0; this.doubleFlash = -1
      return
    }
    const base = clamp(this.w * this.h / 9000, 70, 420)
    const factor: Record<CorePreset, number> = {
      snow: 1.9, breeze: .52, drizzle: 1.7, downpour: 3.1, storm: 3.2, fireflies: .28,
    }
    const count = Math.min(900, Math.round(base * factor[preset] * k * (this.reduce ? .4 : 1)))
    this.particles = Array.from({ length: count }, () => this.spawn(false))
    this.groups = [[], [], []]
    for (const p of this.particles) this.groups[p.group].push(p)
    this.sparks = []
    this.bolt = null
    this.flash = 0
    this.doubleFlash = -1
    this.nextStrike = this.clock + rand(1.6, 4.5)
    this.streaks = preset === 'breeze'
      ? Array.from({ length: Math.round(6 + k * 4) }, () => this.spawnStreak(true))
      : []
    this.buildVeil()
  }

  private spawnStreak(anywhere: boolean): Streak {
    const len = rand(120, 340)
    return {
      x: anywhere ? rand(-len, this.w) : -len,
      y: rand(this.h * .08, this.h * .92),
      len, speed: rand(38, 96) * this.speed, alpha: rand(.18, .4),
    }
  }

  private spawn(atTop: boolean): Particle {
    const preset = this.activePreset || 'snow'
    const r = Math.random()
    const layer: 0 | 1 | 2 = r < .5 ? 0 : r < .82 ? 1 : 2
    const p: Particle = {
      x: 0, y: 0, vx: 0, vy: 0, size: 0, alpha: 0,
      phase: rand(0, TAU), freq: 0, sway: 0, rot: rand(0, TAU), spin: 0,
      layer, group: layer,
    }
    const topY = () => atTop ? -rand(12, this.h * .4) : rand(-20, this.h)
    switch (preset) {
      case 'snow': {
        p.vy = [rand(20, 38), rand(42, 68), rand(72, 112)][layer] * this.speed
        p.size = [rand(2.2, 3.8), rand(4.2, 6.6), rand(7.2, 12)][layer]
        p.alpha = [rand(.42, .62), rand(.62, .86), rand(.85, 1)][layer]
        p.sway = [6, 11, 18][layer] * this.speed
        p.freq = rand(.45, 1.1)
        p.spin = rand(-.9, .9)
        p.x = rand(-30, this.w + 30)
        p.y = topY()
        break
      }
      case 'breeze': {
        p.vx = (24 + layer * 22 + rand(0, 34)) * this.speed
        p.vy = rand(6, 24) * this.speed
        p.size = 5 + layer * 2 + rand(0, 3.4)
        p.alpha = .6 + layer * .12 + rand(0, .26)
        p.sway = rand(9, 24); p.freq = rand(.6, 1.7)
        p.spin = rand(-1.7, 1.7)
        p.x = atTop ? rand(-120, -20) : rand(-40, this.w)
        p.y = rand(-20, this.h)
        break
      }
      case 'drizzle':
      case 'downpour':
      case 'storm': {
        const heavy = preset !== 'drizzle'
        const g = Math.floor(rand(0, 3))
        p.group = clamp(g, 0, 2)
        p.layer = p.group as 0 | 1 | 2
        p.size = heavy ? rand(16, 36) : rand(6, 15)
        p.vy = (heavy ? rand(620, 980) : rand(210, 350)) * this.speed
        p.vx = p.vy * (heavy ? .2 : .1)
        p.alpha = [.2, .33, .47][p.group] * (heavy ? 1 : .78)
        p.x = rand(-80, this.w + 240)
        p.y = topY()
        break
      }
      case 'fireflies': {
        p.x = rand(0, this.w); p.y = rand(0, this.h)
        p.vx = rand(-22, 22) * this.speed; p.vy = rand(-16, 16) * this.speed
        p.size = rand(2, 4.4)
        p.sway = rand(12, 28)
        p.alpha = rand(.45, .95)
        p.freq = rand(.8, 2.3)
        break
      }
    }
    return p
  }

  private addSparks(x: number, heavy: boolean) {
    const n = heavy ? (Math.random() < .55 ? 2 : 1) : 1
    for (let i = 0; i < n && this.sparks.length < 90; i++) {
      if (heavy) {
        this.sparks.push({
          x: x + rand(-6, 6), y: this.h - rand(0, 5),
          vx: rand(-34, 34), vy: rand(-52, -18),
          life: .24, max: .24, ripple: Math.random() < .35,
        })
      } else {
        this.sparks.push({ x: x + rand(-4, 4), y: this.h - rand(0, 4), vx: 0, vy: 0, life: .55, max: .55, ripple: true })
      }
    }
  }

  private strike() {
    const startX = rand(this.w * .14, this.w * .86)
    const endY = rand(this.h * .42, this.h * .86)
    const main: Array<[number, number]> = [[startX, -12]]
    let x = startX, y = 0
    while (y < endY) {
      y += rand(18, 62)
      x += rand(-42, 42)
      main.push([x, y])
    }
    const paths: Array<Array<[number, number]>> = [main]
    for (let b = 0; b < 2; b++) {
      const i = Math.floor(rand(2, Math.max(3, main.length - 2)))
      const [bx, by] = main[i]
      const branch: Array<[number, number]> = [[bx, by]]
      let cx = bx, cy = by
      const steps = Math.floor(rand(3, 6))
      for (let s = 0; s < steps; s++) {
        cx += rand(-38, 38); cy += rand(14, 40)
        branch.push([cx, cy])
      }
      paths.push(branch)
    }
    this.bolt = { paths, life: .34, max: .34 }
    this.flash = this.reduce ? .24 : rand(.8, 1)
    this.doubleFlash = this.reduce ? -1 : this.clock + rand(.08, .14)
    this.audio.play(rand(.8, 1.9))
  }

  private update(dt: number) {
    const preset = this.activePreset
    if (!preset) return
    // 缓慢变化的阵风 + 鼠标带来的轻微风偏，平滑逼近避免抖动
    const gust = Math.sin(this.clock * .23) * .55 + Math.sin(this.clock * .07 + 1.3) * .35
    const target = gust + (this.pointerX - .5) * .9
    this.wind += (target - this.wind) * Math.min(1, dt * 1.6)
    this.runtime.wind = this.wind
    if (this.extra) { this.extra.update(this.runtime, dt); return }

    for (const p of this.particles) {
      switch (preset) {
        case 'snow':
          p.x += (this.wind * (12 + p.layer * 14) + Math.sin(this.clock * p.freq + p.phase) * p.sway) * dt
          p.y += p.vy * dt
          p.rot += p.spin * dt
          if (p.y > this.h + p.size * 2) { p.y = -rand(10, 60); p.x = rand(-30, this.w + 30) }
          if (p.x < -40) p.x = this.w + 30
          else if (p.x > this.w + 40) p.x = -30
          break
        case 'breeze':
          p.x += (p.vx + this.wind * 26 + Math.sin(this.clock * p.freq + p.phase) * p.sway) * dt
          p.y += (p.vy + Math.cos(this.clock * p.freq * .8 + p.phase) * 10) * dt
          p.rot += p.spin * dt
          if (p.x > this.w + 50) { p.x = -rand(30, 150); p.y = rand(-20, this.h) }
          if (p.y > this.h + 30) p.y = -20
          else if (p.y < -40) p.y = this.h + 20
          break
        case 'drizzle':
        case 'downpour':
        case 'storm': {
          const heavy = preset !== 'drizzle'
          p.x += (p.vx + this.wind * (heavy ? 58 : 24)) * dt
          p.y += p.vy * dt
          if (p.y - p.size > this.h) {
            if (Math.random() < (heavy ? .16 : .07)) this.addSparks(p.x, heavy)
            p.y = -rand(12, this.h * .3)
            p.x = rand(-80, this.w + 240)
          }
          if (p.x > this.w + 80) p.x = -60
          break
        }
        case 'fireflies':
          p.vx = clamp(p.vx + rand(-14, 14) * dt, -30, 30)
          p.vy = clamp(p.vy + rand(-12, 12) * dt, -24, 24)
          p.x += (p.vx + Math.sin(this.clock * .4 + p.phase) * 5) * dt
          p.y += (p.vy + Math.cos(this.clock * .3 + p.phase) * 4) * dt
          if (p.x < -20) p.x = this.w + 20
          else if (p.x > this.w + 20) p.x = -20
          if (p.y < -20) p.y = this.h + 20
          else if (p.y > this.h + 20) p.y = -20
          break
      }
    }

    for (const s of this.streaks) {
      s.x += s.speed * dt
      if (s.x > this.w + 40) Object.assign(s, this.spawnStreak(false))
    }
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const s = this.sparks[i]
      s.life -= dt
      if (s.ripple) s.y -= dt * 2
      else { s.vy += 150 * dt; s.y += s.vy * dt; s.x += s.vx * dt }
      if (s.life <= 0) this.sparks.splice(i, 1)
    }

    if (preset === 'storm') {
      if (this.clock >= this.nextStrike) {
        this.strike()
        this.nextStrike = this.clock + rand(3.4, 8.6) - this.intensity / 100 * 1.4
      }
      if (this.doubleFlash > 0 && this.clock >= this.doubleFlash) {
        this.doubleFlash = -1
        this.flash = Math.max(this.flash, .66)
      }
      if (this.bolt) { this.bolt.life -= dt; if (this.bolt.life <= 0) this.bolt = null }
    }
    this.flash = Math.max(0, this.flash - dt * 3.6)
  }

  private draw() {
    const ctx = this.ctx
    const preset = this.activePreset
    if (!preset) return
    ctx.clearRect(0, 0, this.w, this.h)
    if (this.flash > .002) {
      ctx.fillStyle = `rgba(214,232,255,${this.flash * (this.dark ? .26 : .15)})`
      ctx.fillRect(0, 0, this.w, this.h)
    }
    if (this.extra) {
      ctx.globalAlpha = 1
      this.extra.draw(this.runtime)
      ctx.globalAlpha = 1
      return
    }
    switch (preset) {
      case 'snow': this.drawSnow(); break
      case 'breeze': this.drawBreeze(); break
      case 'drizzle': case 'downpour': case 'storm': this.drawRain(preset); break
      case 'fireflies': this.drawFireflies(); break
    }
    ctx.globalAlpha = 1
  }

  /** 三层景深：远层柔焦、中层小枝晶、近层清晰枝晶且缓慢自转（Bing 15/20/30s 的层次）。 */
  private drawSnow() {
    const ctx = this.ctx
    for (let l = 0; l < 3; l++) {
      const sprite = this.sprites.snow[l]
      for (const p of this.groups[l]) {
        ctx.globalAlpha = p.alpha
        if (l === 2) {
          ctx.save()
          ctx.translate(p.x, p.y); ctx.rotate(p.rot)
          ctx.drawImage(sprite, -p.size, -p.size, p.size * 2, p.size * 2)
          ctx.restore()
        } else {
          ctx.drawImage(sprite, p.x - p.size, p.y - p.size, p.size * 2, p.size * 2)
        }
      }
    }
  }

  private drawBreeze() {
    const ctx = this.ctx
    const streak = this.dark ? this.sprites.streak.dark : this.sprites.streak.light
    for (const s of this.streaks) {
      ctx.globalAlpha = s.alpha
      ctx.drawImage(streak, s.x, s.y, s.len, 10)
    }
    const sprite = this.sprites.petal
    for (const p of this.particles) {
      // 用横向压缩模拟花瓣在空中翻转，比纯旋转更有立体感
      const flip = .42 + .58 * Math.abs(Math.cos(this.clock * p.freq * 1.4 + p.phase))
      ctx.save()
      ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.scale(flip, 1)
      ctx.globalAlpha = p.alpha
      ctx.drawImage(sprite, -p.size, -p.size * 1.1, p.size * 2, p.size * 2.2)
      ctx.restore()
    }
  }

  private drawRain(preset: 'drizzle' | 'downpour' | 'storm') {
    const ctx = this.ctx
    const heavy = preset !== 'drizzle'
    if (this.veil) { ctx.globalAlpha = 1; ctx.fillStyle = this.veil; ctx.fillRect(0, 0, this.w, this.h) }
    const rgb = this.dark ? '206,228,250' : '92,122,152'
    ctx.lineCap = 'round'
    for (let g = 0; g < 3; g++) {
      const list = this.groups[g]
      if (!list.length) continue
      ctx.beginPath()
      for (const p of list) {
        const tail = p.size * (p.vx / p.vy)
        ctx.moveTo(p.x, p.y)
        ctx.lineTo(p.x - tail, p.y - p.size)
      }
      ctx.strokeStyle = `rgba(${rgb},${[.18, .32, .46][g] * (heavy ? 1 : .8)})`
      ctx.lineWidth = (heavy ? 1.1 : .8) + g * (heavy ? .28 : .18)
      ctx.stroke()
    }
    // 近景雨丝叠一层细高光，雨在浅色 / 深色底上都有水感
    ctx.beginPath()
    for (const p of this.groups[2]) {
      const tail = p.size * (p.vx / p.vy)
      ctx.moveTo(p.x, p.y)
      ctx.lineTo(p.x - tail, p.y - p.size)
    }
    ctx.strokeStyle = `rgba(255,255,255,${this.dark ? .1 : .2})`
    ctx.lineWidth = .6
    ctx.stroke()

    for (const s of this.sparks) {
      const a = clamp(s.life / s.max, 0, 1)
      ctx.globalAlpha = a
      ctx.strokeStyle = `rgba(${rgb},.75)`
      ctx.lineWidth = 1
      if (s.ripple) {
        const r = 2 + (1 - a) * 11
        ctx.beginPath(); ctx.ellipse(s.x, s.y, r, r * .3, 0, 0, TAU); ctx.stroke()
      } else {
        ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(s.x + s.vx * a * .3, s.y + s.vy * a * .3); ctx.stroke()
      }
    }
    ctx.globalAlpha = 1
    if (this.bolt) this.drawBolt()
  }

  private drawBolt() {
    const bolt = this.bolt
    if (!bolt) return
    const ctx = this.ctx
    const a = clamp(bolt.life / bolt.max, 0, 1)
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    for (const path of bolt.paths) {
      ctx.beginPath()
      ctx.moveTo(path[0][0], path[0][1])
      for (let i = 1; i < path.length; i++) ctx.lineTo(path[i][0], path[i][1])
      ctx.shadowColor = 'rgba(150,195,255,.95)'
      ctx.shadowBlur = 26
      ctx.strokeStyle = `rgba(140,185,255,${.3 * a})`
      ctx.lineWidth = 9
      ctx.stroke()
      ctx.shadowBlur = 12
      ctx.strokeStyle = `rgba(250,253,255,${.95 * a})`
      ctx.lineWidth = 1.9
      ctx.stroke()
    }
    ctx.restore()
  }

  private drawFireflies() {
    const ctx = this.ctx
    for (const p of this.particles) {
      const pulse = Math.pow(Math.max(0, Math.sin(this.clock * p.freq + p.phase)), 2)
      const r = p.sway * (.8 + .3 * pulse)
      ctx.globalAlpha = p.alpha * (.16 + .84 * pulse)
      ctx.drawImage(this.sprites.glow, p.x - r, p.y - r, r * 2, r * 2)
    }
  }
}
