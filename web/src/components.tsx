import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api'
import { withBaseUrl } from './base'
import type { ListMeta } from './types'

/* ------------------------------------------------------------------
   全局浮层栈：所有 Modal / Confirm / CapturePalette 共用，
   Esc 只关栈顶，从不切页、从不退出登录。
   ------------------------------------------------------------------ */
interface Layer { id: number; close: () => void; el: HTMLElement | null }
const layers: Layer[] = []
let layerSeq = 0
const emitLayerChange = () => window.dispatchEvent(new Event('wb-layer-change'))
/** 有浮层时锁住页面滚动：滚轮落在遮罩上不再带着背后的页面走 */
const syncScrollLock = () => document.body.classList.toggle('wb-layer-open', layers.length > 0)

function pushLayer(close: () => void, el: HTMLElement | null) {
  const layer: Layer = { id: ++layerSeq, close, el }
  layers.push(layer)
  syncScrollLock()
  emitLayerChange()
  return layer.id
}
function popLayer(id: number) {
  const i = layers.findIndex(l => l.id === id)
  if (i >= 0) layers.splice(i, 1)
  syncScrollLock()
  emitLayerChange()
}
function isTopLayer(id: number) { return layers.length > 0 && layers[layers.length - 1].id === id }
export function closeTop(): boolean {
  const top = layers[layers.length - 1]
  if (!top) return false
  top.close()
  return true
}
export function hasLayer(): boolean { return layers.length > 0 }

/** 下拉/日历等浮层菜单不进 Modal 栈；Esc 时由 App 优先让它们自行收起。 */
const popoverClosers: Array<() => void> = []
export function hasPopover(): boolean { return popoverClosers.length > 0 }

/** 浮层关闭后把焦点交还给打开它的元素。只在焦点没有别的去处时才接管：
 *  用户点了别处（焦点已转移）、触发元素已被移除或不可见（列表刷新后）都不处理 */
function restoreFocus(el: HTMLElement | null) {
  if (!el || el === document.body || el === document.documentElement) return
  const a = document.activeElement
  if (a && a !== document.body && a.isConnected) return
  if (!el.isConnected || !el.getClientRects().length) return
  el.focus({ preventScroll: true })
}

/** 保存类操作防重复提交：请求返回前再次触发（连点、回车连按）直接忽略。
 *  用 ref 上锁——连点发生在重新渲染之前，光靠 state 的 disabled 拦不住第二下 */
export function useSaving() {
  const [saving, setSaving] = useState(false)
  const lock = useRef(false)
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (lock.current) return undefined
    lock.current = true
    setSaving(true)
    try { return await fn() }
    finally { lock.current = false; setSaving(false) }
  }
  return { saving, run }
}

/* ------------------------------------------------------------------
   UI 选择态持久化：刷新整页后恢复子标签 / 分段 / 筛选 / 搜索等用户选择。
   - 惰性初值：首帧就是恢复值，避免先按默认值发一次请求再切换的竞态；
   - 只在「存过」或「用户改过」时写入，避免把运行时默认值（如今天）固化；
   - 存储不可用 / 脏 JSON / 非法值一律静默回退默认值，页面照常可用。
   key 在组件生命周期内需保持稳定；按维度隔离时给组件加 React key 重建实例。
   ------------------------------------------------------------------ */
/** localStorage 在隐私模式 / 无存储权限下会抛错，统一收口，避免首屏白屏。 */
export const safeStorage = {
  get(key: string): string | null {
    try { return localStorage.getItem(key) } catch { return null }
  },
  set(key: string, value: string) {
    try { localStorage.setItem(key, value) } catch { /* 仅本次会话生效 */ }
  },
}

export const persistedValue = {
  oneOf: (...allowed: unknown[]) => (v: unknown) => allowed.includes(v),
  bool: (v: unknown) => typeof v === 'boolean',
  text: (max = 2000) => (v: unknown) => typeof v === 'string' && v.length <= max,
}

export function usePersistedState<T>(
  key: string,
  initial: T,
  validate: (v: unknown) => boolean = () => true,
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const bootRef = useRef<{ value: T; saved: boolean } | null>(null)
  if (bootRef.current === null) {
    let value = initial
    let saved = false
    const raw = safeStorage.get(key)
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (validate(parsed)) { value = parsed as T; saved = true }
      } catch { /* 脏 JSON：静默用默认值 */ }
    }
    bootRef.current = { value, saved }
  }
  const boot = bootRef.current
  const [value, setValue] = useState<T>(boot.value)
  const dirty = useRef(false)
  const validateRef = useRef(validate)
  validateRef.current = validate

  useEffect(() => {
    if (!boot.saved && !dirty.current) return
    // 写入前同样校验，保证「存进去的必定能读回来」，不残留非法值
    if (!validateRef.current(value)) return
    safeStorage.set(key, JSON.stringify(value))
  }, [key, value, boot])

  const set = useCallback<React.Dispatch<React.SetStateAction<T>>>(action => {
    dirty.current = true
    setValue(action)
  }, [])
  return [value, set]
}

/** 供结构非 Modal 的浮层（如 CapturePalette）注册到同一个栈 */
export function useLayer(onClose: () => void, ref: React.RefObject<HTMLElement | null>) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  // 打开这个浮层时焦点在哪：首次渲染时取（子元素 autoFocus 在提交阶段才生效，取到的是触发元素）
  const [opener] = useState<HTMLElement | null>(() => document.activeElement as HTMLElement | null)
  const [id, setId] = useState(0)
  const [top, setTop] = useState(true)
  useEffect(() => () => restoreFocus(opener), [opener])
  useEffect(() => {
    const lid = pushLayer(() => closeRef.current(), ref.current)
    setId(lid)
    const sync = () => setTop(isTopLayer(lid))
    sync()
    window.addEventListener('wb-layer-change', sync)
    // 卸载清理阶段 ref 已被 React 清空：出场残影需要的东西全部在挂载时记下
    const root = ref.current?.closest<HTMLElement>('.modal-mask, .rich-lightbox') ?? null
    const ticket = armGhost(ref, root, 360, true)
    return () => {
      popLayer(lid); window.removeEventListener('wb-layer-change', sync)
      ticket?.stop()
      ghostOnExit(ticket)
    }
  }, [])
  return { id, isTop: top }
}

/* ------------------------------------------------------------------
   出场残影：关闭弹窗 / 下拉 / 灯箱时的淡出。
   React 卸载是同步的，各页都是 `{open && <Modal/>}` 条件渲染，父组件
   无法为动画延后关闭。这里在卸载清理阶段把浮层根节点克隆成一份
   不可交互的残影挂在 body 下，播完出场动画即移除——只负责「看见关闭」，
   不改任何状态、事件与关闭时序。

   注意：清理阶段节点已脱离文档，ref 为空、尺寸为 0、滚动位置为 0、
   动画已取消，什么都验证不了。所有判断与取样必须在挂载时完成。
   ------------------------------------------------------------------ */
interface GhostTicket {
  key: object; gen: symbol; src: HTMLElement
  /** 遮罩类浮层确实铺满视口（祖先带 transform 时 fixed 会相对祖先定位，克隆位置会变） */
  coverOk: boolean
  /** 入场动画播完的时刻：没播完就关闭，残影会跳到完整态，不留 */
  readyAt: number
  /** 挂载期间监听到的内部滚动位置；卸载后原节点读不到 */
  scrolls: Map<Element, [number, number]>
  stop: () => void
}
const ghostGen = new WeakMap<object, symbol>()

function coversViewport(el: HTMLElement) {
  const r = el.getBoundingClientRect()
  return Math.abs(r.left) <= 1 && Math.abs(r.top) <= 1
    && Math.abs(r.width - window.innerWidth) <= 1 && Math.abs(r.height - window.innerHeight) <= 1
}
function trackScroll(el: HTMLElement) {
  const scrolls = new Map<Element, [number, number]>()
  const onScroll = (e: Event) => {
    const t = e.target as Element
    scrolls.set(t, [t.scrollTop, t.scrollLeft])
  }
  el.addEventListener('scroll', onScroll, true)
  return { scrolls, stop: () => el.removeEventListener('scroll', onScroll, true) }
}

/** 挂载时登记一代。StrictMode 开发态会「挂载→清理→再挂载」连跑，
 *  模拟卸载的那次清理会被下一代顶掉，只有真卸载才留残影。 */
function armGhost(key: object, src: HTMLElement | null, enterMs: number, isCover: boolean): GhostTicket | null {
  if (!src) return null
  const gen = Symbol()
  ghostGen.set(key, gen)
  const tracked = trackScroll(src)
  return {
    key, gen, src, ...tracked,
    coverOk: !isCover || coversViewport(src),
    readyAt: performance.now() + enterMs,
  }
}
function ghostOnExit(t: GhostTicket | null) {
  if (!t) return
  queueMicrotask(() => { if (ghostGen.get(t.key) === t.gen) spawnGhost(t) })
}

function spawnGhost({ src, coverOk, readyAt, scrolls }: GhostTicket) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  if (!coverOk || performance.now() < readyAt) return
  // 克隆 iframe / 媒体会触发重新加载或变成空白，这类浮层不留残影
  if (src.querySelector('iframe, video, audio, canvas')) return

  const ghost = src.cloneNode(true) as HTMLElement
  const from = [src, ...src.querySelectorAll('*')] as HTMLElement[]
  const to = [ghost, ...ghost.querySelectorAll('*')] as HTMLElement[]
  from.forEach((el, i) => {
    const c = to[i]
    // id 留在残影里会和真节点重复
    if (c.id) c.removeAttribute('id')
    if (el instanceof HTMLInputElement) {
      if (el.type !== 'file') (c as HTMLInputElement).value = el.value
      if (el.type === 'checkbox' || el.type === 'radio') (c as HTMLInputElement).checked = el.checked
    } else if (el instanceof HTMLTextAreaElement) {
      (c as HTMLTextAreaElement).value = el.value
    }
  })
  ghost.classList.add('wb-ghost', 'is-leaving')
  ghost.setAttribute('aria-hidden', 'true')
  ;(ghost as HTMLElement & { inert?: boolean }).inert = true
  // 下拉残影压在新打开的下拉之下：170ms 内关了又开时，新菜单不被旧残影盖住
  if (ghost.classList.contains('popover-menu')) ghost.style.zIndex = '64'
  document.body.appendChild(ghost)
  // 滚动位置不是属性，cloneNode 带不过来；按挂载期间记录的位置在插入后同步
  scrolls.forEach(([top, left], el) => {
    const i = from.indexOf(el as HTMLElement)
    if (i >= 0) { to[i].scrollTop = top; to[i].scrollLeft = left }
  })

  let done = false
  const finish = () => { if (done) return; done = true; ghost.remove() }
  ghost.addEventListener('animationend', finish)
  window.setTimeout(finish, 600)
}

let toastStack: HTMLElement | null = null

/** 全局提示：多条纵向堆叠（不再叠在同一位置），到点先淡出再移除 */
export function toast(msg: string, kind: 'ok' | 'error' = 'ok') {
  if (!toastStack || !toastStack.isConnected) {
    toastStack = document.createElement('div')
    toastStack.className = 'toast-stack'
    document.body.appendChild(toastStack)
  }
  const stack = toastStack
  const el = document.createElement('div')
  el.className = 'toast' + (kind === 'error' ? ' is-error' : '')
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status')
  el.textContent = msg
  stack.appendChild(el)
  const exit = () => { if (!stack.firstElementChild) stack.remove() }
  window.setTimeout(() => el.classList.add('is-leaving'), 2150)
  window.setTimeout(() => { el.remove(); exit() }, 2400)
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])'

export function Modal({
  title, onClose, children, className = '',
}: { title: string; onClose: () => void; children: React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const { id, isTop } = useLayer(onClose, ref)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    ;(el.parentElement as HTMLElement & { inert?: boolean }).inert = !isTop
    if (!isTop) el.setAttribute('aria-hidden', 'true')
    else el.removeAttribute('aria-hidden')
    if (isTop) {
      // .modal-close 在桌面端 display:none，必须挑第一个真实可见的可聚焦元素
      const first = Array.from(el.querySelectorAll<HTMLElement>('.modal-close, ' + FOCUSABLE))
        .find(x => x.offsetParent !== null)
      first?.focus()
    }
  }, [isTop, id])

  const trapTab = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !ref.current) return
    const els = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE))
      .filter(x => x.offsetParent !== null)
    if (!els.length) return
    const first = els[0], last = els[els.length - 1]
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
  }
  /** 单行输入框里按回车 = 点底栏的保存按钮（各页弹窗都没有 <form>，原生提交不生效）。
   *  多行文本域、只读框、文件 / 勾选 / 数字滚轮框、输入法选词的回车不参与；
   *  子元素自己已处理（defaultPrevented）的也不重复触发 */
  const onKey = (e: React.KeyboardEvent) => {
    trapTab(e)
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return
    const t = e.target as HTMLElement
    if (!(t instanceof HTMLInputElement) || t.readOnly) return
    if (['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(t.type)) return
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    const primary = ref.current?.querySelector<HTMLButtonElement>('.modal-foot button.btn-primary:not([disabled])')
    if (!primary) return
    e.preventDefault()
    primary.click()
  }

  return (
    <div className={'modal-mask' + (isTop ? ' is-top' : '')}
      onMouseDown={e => { if (isTop && e.target === e.currentTarget) onClose() }}>
      <div ref={ref} className={`modal ${className}`} role="dialog" aria-modal="true"
        aria-labelledby={titleId} onMouseDown={e => e.stopPropagation()} onKeyDown={onKey}>
        <button className="modal-close" aria-label="关闭" onClick={onClose} />
        <h3 id={titleId}>{title}</h3>
        {children}
      </div>
    </div>
  )
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="field"><label>{label}</label>{children}</div>
}

/* ---- 标签：统一解析 / 表单快填 / 可拖动筛选栏（灵感、服务器、站点簿、部署共用） ---- */
export const parseTags = (s?: string) => (s || '').split(/[,，\s]+/).filter(Boolean)

/** 本模块已经出现过的标签（去重、按拼音排序），供表单快速选择 */
export function collectTags(items: any[]): string[] {
  const all = new Set<string>()
  items.forEach(it => parseTags(it?.tags).forEach(t => all.add(t)))
  return Array.from(all).sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

/** 标签输入：保留原来的手动输入，额外列出已有标签，点击加入 / 再点移除 */
export function TagField({ value, onChange, existing, label = '标签', placeholder = '多个标签用逗号分隔' }: {
  value: string
  onChange: (v: string) => void
  existing?: string[]
  label?: string
  placeholder?: string
}) {
  const current = parseTags(value)
  const toggle = (tag: string) => {
    const next = current.includes(tag) ? current.filter(t => t !== tag) : [...current, tag]
    onChange(next.join(', '))
  }
  return <Field label={label}>
    <input className="input" value={value || ''} placeholder={placeholder}
      onChange={e => onChange(e.target.value)} />
    {!!existing?.length && <div className="tag-suggest">
      <span className="tag-suggest-label">已有标签</span>
      <div className="tag-suggest-list">
        {existing.map(t => <button type="button" key={t}
          className={`tag-suggest-chip ${current.includes(t) ? 'is-active' : ''}`}
          aria-pressed={current.includes(t)} onClick={() => toggle(t)}>{t}</button>)}
      </div>
    </div>}
  </Field>
}

/** 标签筛选栏：拖动调整显示顺序，按模块（或归属）持久化；「全部」不参与拖动。
 *  orderKey 会随上下文变化时，调用方需同时传 key 让组件重挂载以读取对应偏好。 */
export function TagTabs({ tags, counts, total, active, onSelect, orderKey }: {
  tags: string[]
  counts: Record<string, number>
  total: number
  active: string
  onSelect: (tag: string) => void
  orderKey: string
}) {
  const [order, setOrder] = usePersistedState<string[]>(orderKey, [],
    v => Array.isArray(v) && v.every(x => typeof x === 'string' && x.length <= 100))
  const [dragTag, setDragTag] = useState<string | null>(null)
  const [overTag, setOverTag] = useState<string | null>(null)

  const available = new Set(tags)
  const known = order.filter(t => available.has(t))
  const rest = tags.filter(t => !known.includes(t)).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const ordered = [...known, ...rest]

  const drop = (target: string) => {
    if (!dragTag || dragTag === target) return
    const ids = [...ordered]
    const from = ids.indexOf(dragTag), to = ids.indexOf(target)
    if (from < 0 || to < 0) return
    ids.splice(to, 0, ids.splice(from, 1)[0])
    setOrder(ids)
    setDragTag(null); setOverTag(null)
  }

  if (!tags.length) return null
  return <div className="subtabs tag-tabs" role="tablist" aria-label="标签筛选" title="拖动标签可调整显示顺序">
    <button type="button" role="tab" aria-selected={active === ''}
      className={`subtab ${active === '' ? 'active' : ''}`} onClick={() => onSelect('')}>
      全部<span className="cnt">{total}</span>
    </button>
    {ordered.map(t => <button type="button" role="tab" key={t} draggable
      aria-selected={active === t}
      className={`subtab tag-tab ${active === t ? 'active' : ''} ${dragTag === t ? 'is-dragging' : ''} ${overTag === t ? 'is-dragover' : ''}`}
      title={`${t} · 点击筛选，拖动调整顺序`}
      onClick={() => onSelect(t)}
      onDragStart={e => { e.stopPropagation(); setDragTag(t) }}
      onDragEnd={() => { setDragTag(null); setOverTag(null) }}
      onDragOver={e => { if (dragTag && dragTag !== t) { e.preventDefault(); setOverTag(t) } }}
      onDragLeave={() => setOverTag(v => v === t ? null : v)}
      onDrop={e => { e.preventDefault(); drop(t) }}>
      {t}<span className="cnt">{counts[t] ?? 0}</span>
    </button>)}
  </div>
}

/** 通用浮层菜单：portal 到 body，避免被 modal/滚动容器裁切；点击外部或 Esc 收起。 */
export function Popover({
  anchorRef, onClose, className = '', role, label, align = 'left', minWidth = 0, maxHeight = 260, children,
}: {
  anchorRef: React.RefObject<HTMLElement>
  onClose: () => void
  className?: string
  role?: string
  label?: string
  align?: 'left' | 'right'
  minWidth?: number
  /** 内容较高的面板（如氛围特效选择器）可放宽高度上限 */
  maxHeight?: number
  children: React.ReactNode
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [style, setStyle] = useState<React.CSSProperties>({ visibility: 'hidden' })

  useLayoutEffect(() => {
    const place = () => {
      const anchor = anchorRef.current
      const menu = menuRef.current
      if (!anchor || !menu) return
      const r = anchor.getBoundingClientRect()
      const width = Math.min(Math.max(r.width, minWidth), Math.max(120, window.innerWidth - 16))
      const height = menu.offsetHeight
      const gap = 4
      const below = window.innerHeight - r.bottom - 8
      const above = r.top - 8
      const openUp = height > below && above > below
      const top = openUp ? Math.max(8, r.top - height - gap) : r.bottom + gap
      const heightLimit = Math.max(120, Math.min(maxHeight, openUp ? above - gap : below - gap))
      // 面板钳回视口内：靠右触发的菜单在窄屏上不会横向溢出
      const rawLeft = align === 'right' ? r.right - width : r.left
      const left = Math.max(8, Math.min(rawLeft, window.innerWidth - width - 8))
      setStyle({ position: 'fixed', top, left, width, maxHeight: heightLimit, right: 'auto', zIndex: 65 })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [anchorRef, align, minWidth, maxHeight])

  useEffect(() => {
    const closer = () => closeRef.current()
    popoverClosers.push(closer)
    // 卸载清理阶段 ref 已被清空，出场残影要克隆的菜单节点先记下
    const ticket = armGhost(anchorRef, menuRef.current, 200, false)
    const onDoc = (e: MouseEvent) => {
      const path = e.composedPath()
      if (!path.includes(anchorRef.current as Node) && !path.includes(menuRef.current as Node)) closer()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); closer() } }
    document.addEventListener('mousedown', onDoc, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      const i = popoverClosers.indexOf(closer)
      if (i >= 0) popoverClosers.splice(i, 1)
      document.removeEventListener('mousedown', onDoc, true)
      document.removeEventListener('keydown', onKey, true)
      // 用键盘选中 / Esc 收起后焦点落在被移除的菜单项上，交还给触发按钮；
      // 点了别处（焦点已转移）则不抢
      const anchor = anchorRef.current
      const a = document.activeElement
      if (anchor?.isConnected && (!a || a === document.body)) anchor.focus({ preventScroll: true })
      ticket?.stop()
      ghostOnExit(ticket)
    }
  }, [anchorRef])

  return createPortal(
    <div ref={menuRef} className={`popover-menu ${className}`} style={style} role={role} aria-label={label}>
      {children}
    </div>,
    document.body,
  )
}

/** 行内「更多操作」溢出菜单：次要动作收起，紧凑行不会被按钮撑高。 */
export function MoreMenu({ items, label = '更多操作' }: {
  items: { label: string; onClick: () => void; danger?: boolean }[]
  label?: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div className="more-menu" ref={ref}>
      <button type="button" className="btn btn-sm more-trigger" aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}>⋯</button>
      {open && (
        <Popover anchorRef={ref} onClose={() => setOpen(false)} className="sel-menu" align="right" minWidth={132} role="menu">
          {items.map(it => (
            <button type="button" key={it.label} className={`sel-item ${it.danger ? 'is-danger' : ''}`}
              onClick={() => { setOpen(false); it.onClick() }}>{it.label}</button>
          ))}
        </Popover>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------
   图片附件：统一的「Markdown 图片引用」解析与上传。
   内容字段用 ![名称](/api/files/{id}/preview) 存图片，
   列表侧用 <RichText> 渲染成缩略图，编辑侧用 <PasteTextarea> 管理。
   ------------------------------------------------------------------ */
const IMG_RE = /!\[([^\]]*)\]\((\/api\/files\/[^)\s]+|https?:\/\/[^)\s]+)\)/g

export type ContentPart = string | { url: string; alt: string; raw: string }

/** 把混合了文字与 Markdown 图片引用的内容切成可渲染片段。 */
export function parseContent(text: string): ContentPart[] {
  const out: ContentPart[] = []
  let last = 0
  IMG_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = IMG_RE.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push({ url: m[2], alt: m[1], raw: m[0] })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** 列表摘要：图片引用折成占位文字、换行折成空格，配合 CSS 单行省略展示。 */
export function contentSummary(text?: string): string {
  if (!text) return ''
  return parseContent(text)
    .map(p => typeof p === 'string' ? p : `[图片${p.alt ? `·${p.alt}` : ''}]`)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 上传一批图片，返回 Markdown 引用数组；非图片文件自动跳过。 */
async function uploadImages(files: File[]): Promise<string[]> {
  const images = files.filter(f => f.type.startsWith('image/'))
  if (!images.length) return []
  const refs: string[] = []
  for (const file of images) {
    const res = await api.upload(file, 'library', '', '内嵌图片')
    refs.push(`![${file.name || '截图'}](${res.url})`)
  }
  return refs
}

/* ------------------------------------------------------------------
   全局图片查看器：任意位置调用 openImageViewer(url) 即可全屏查看。
   工具栏 / 滚轮 / 键盘 / 双击都能缩放，放大后拖拽平移，双指可捏合；
   沿用 useLayer 浮层栈，Esc 只关栈顶，不会连带关掉下层弹窗。
   ------------------------------------------------------------------ */
type ViewerState = { src: string; alt: string } | null
let viewerState: ViewerState = null
const viewerListeners = new Set<() => void>()
const viewerSnapshot = () => viewerState
const subscribeViewer = (fn: () => void) => {
  viewerListeners.add(fn)
  return () => { viewerListeners.delete(fn) }
}
/** 打开全屏图片查看器；站内根路径在组件内统一补部署前缀。 */
export function openImageViewer(src: string, alt = '') {
  if (!src) return
  viewerState = { src, alt }
  viewerListeners.forEach(fn => fn())
}
const closeViewer = () => {
  viewerState = null
  viewerListeners.forEach(fn => fn())
}

const VIEWER_MIN = 0.1
const VIEWER_MAX = 8

function ImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  useLayer(onClose, ref)

  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  // 原生 wheel / pointer 处理都读同一个 ref，避免闭包拿到过期的缩放值与图片尺寸
  const view = useRef({ scale: 1, x: 0, y: 0, w: 0, h: 0 })
  const userZoomed = useRef(false)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const dragStart = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const pinchStart = useRef<{ dist: number; scale: number } | null>(null)
  const moved = useRef(false)
  // 指针捕获会把 click / dblclick 派发到舞台而不是图片，必须自己记下按下时是否在图片上
  const downOnImage = useRef(false)

  const clamp = (x: number, y: number, s: number) => {
    const stage = stageRef.current
    const { w, h } = view.current
    if (!stage || !w || !h) return { x, y }
    const maxX = Math.max(0, (w * s - stage.clientWidth) / 2)
    const maxY = Math.max(0, (h * s - stage.clientHeight) / 2)
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    }
  }
  const applyView = (s: number, x: number, y: number) => {
    const next = Math.max(VIEWER_MIN, Math.min(VIEWER_MAX, s))
    const pos = clamp(x, y, next)
    view.current.scale = next
    view.current.x = pos.x
    view.current.y = pos.y
    setScale(next); setOffset(pos)
  }
  const fit = () => {
    const stage = stageRef.current
    const { w, h } = view.current
    if (!stage || !w || !h) return
    const s = Math.max(VIEWER_MIN,
      Math.min((stage.clientWidth - 40) / w, (stage.clientHeight - 40) / h, 1))
    userZoomed.current = false
    applyView(s, 0, 0)
  }
  const zoomAt = (factor: number, px = 0, py = 0) => {
    const { scale: s, x, y } = view.current
    const next = Math.max(VIEWER_MIN, Math.min(VIEWER_MAX, s * factor))
    const ratio = next / s
    userZoomed.current = true
    // 以指针位置为锚点：p - (p - t) * (next / current)
    applyView(next, px - (px - x) * ratio, py - (py - y) * ratio)
  }
  const toOriginal = () => { userZoomed.current = true; applyView(1, 0, 0) }

  const onImgLoad = () => {
    const img = imgRef.current
    if (!img) return
    // 无固定尺寸的 SVG 可能给不出 naturalWidth，退回布局尺寸兜底
    const w = img.naturalWidth || img.offsetWidth
    const h = img.naturalHeight || img.offsetHeight
    if (!w || !h) { setFailed(true); return }
    view.current.w = w
    view.current.h = h
    setReady(true)
    fit()
  }

  // React 的 onWheel 在根节点是 passive 的，必须用原生监听才能 preventDefault
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      zoomAt(Math.exp(-e.deltaY * 0.0015),
        e.clientX - rect.left - rect.width / 2,
        e.clientY - rect.top - rect.height / 2)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // 不用方向键，避免与全局切页快捷键冲突；Esc 交给浮层栈统一处理
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return
      const t = e.target as HTMLElement | null
      // 打字 / 弹窗里不抢键：中文输入法选词时的 0 / 1 也不能当成缩放键
      if (t?.closest?.('input, textarea, select, [contenteditable], .modal, .popover-menu')) return
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(1.2) }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(1 / 1.2) }
      else if (e.key === '0') { e.preventDefault(); fit() }
      else if (e.key === '1') { e.preventDefault(); toOriginal() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    const onResize = () => {
      if (!userZoomed.current) fit()
      else applyView(view.current.scale, view.current.x, view.current.y)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    moved.current = false
    downOnImage.current = e.target instanceof HTMLImageElement
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 1) {
      dragStart.current = { x: e.clientX, y: e.clientY, ox: view.current.x, oy: view.current.y }
      setDragging(true)
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      pinchStart.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: view.current.scale }
      dragStart.current = null
    }
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 2 && pinchStart.current) {
      const [a, b] = [...pointers.current.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      if (pinchStart.current.dist > 0) {
        userZoomed.current = true
        applyView(pinchStart.current.scale * dist / pinchStart.current.dist, view.current.x, view.current.y)
      }
      moved.current = true
      return
    }
    if (pointers.current.size === 1 && dragStart.current) {
      const { x, y, ox, oy } = dragStart.current
      const dx = e.clientX - x, dy = e.clientY - y
      if (Math.abs(dx) + Math.abs(dy) > 3) moved.current = true
      applyView(view.current.scale, ox + dx, oy + dy)
    }
  }
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) pinchStart.current = null
    if (pointers.current.size === 0) { dragStart.current = null; setDragging(false) }
    else {
      const p = [...pointers.current.values()][0]
      dragStart.current = { x: p.x, y: p.y, ox: view.current.x, oy: view.current.y }
    }
  }
  const onStageClick = () => {
    const onImage = downOnImage.current
    downOnImage.current = false
    // 拖拽 / 捏合之后紧跟的 click 先消费掉，避免下一次点空白被误吞
    if (moved.current) { moved.current = false; return }
    if (onImage) return
    onClose()
  }
  const onStageDoubleClick = () => {
    if (Math.abs(view.current.scale - 1) < 0.02) fit()
    else toOriginal()
  }

  return createPortal(
    <div ref={ref} className="rich-lightbox" role="dialog" aria-modal="true"
      aria-label={alt ? `图片预览 · ${alt}` : '图片预览'}>
      <div className="iv-toolbar" onClick={e => e.stopPropagation()}>
        <button type="button" className="btn btn-sm" onClick={() => zoomAt(1 / 1.2)}
          aria-label="缩小" title="缩小（-）">－</button>
        <span className="iv-zoom" aria-live="polite">{Math.round(scale * 100)}%</span>
        <button type="button" className="btn btn-sm" onClick={() => zoomAt(1.2)}
          aria-label="放大" title="放大（+）">＋</button>
        <button type="button" className="btn btn-sm" onClick={fit} title="适应窗口（0）">适应</button>
        <button type="button" className="btn btn-sm" onClick={toOriginal} title="原始尺寸（1）">1:1</button>
        {alt && <span className="iv-name" title={alt}>{alt}</span>}
        <button type="button" className="btn btn-sm iv-close" onClick={onClose}
          aria-label="关闭图片预览" title="关闭（Esc）">✕</button>
      </div>
      <div ref={stageRef} className={`iv-stage ${dragging ? 'is-dragging' : ''}`}
        onClick={onStageClick} onDoubleClick={onStageDoubleClick}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <img ref={imgRef} src={withBaseUrl(src)} alt={alt || '图片预览'} draggable={false}
          style={{
            visibility: ready && !failed ? 'visible' : 'hidden',
            transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
          onLoad={onImgLoad} onError={() => setFailed(true)} />
        {!ready && !failed && <div className="iv-status">正在加载图片…</div>}
        {failed && <div className="iv-status">图片加载失败</div>}
      </div>
      <div className="rich-lightbox-hint">
        滚轮 / ＋ － 缩放 · 双击切换原始尺寸 · 放大后拖动查看 · 0 适应 · 1 原始 · 点空白处 / Esc 关闭
      </div>
    </div>,
    document.body,
  )
}

/** 挂在应用根部一次；同时接管 Markdown 排版预览里的图片点击。 */
export function ImageViewerHost() {
  const state = useSyncExternalStore(subscribeViewer, viewerSnapshot, viewerSnapshot)
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const t = e.target
      if (!(t instanceof HTMLImageElement) || !t.closest('.markdown-preview')) return
      const src = t.currentSrc || t.src
      if (!src) return
      e.preventDefault()
      e.stopPropagation()
      openImageViewer(src, t.alt || '')
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [])
  return state
    ? <ImageViewer key={state.src} src={state.src} alt={state.alt} onClose={closeViewer} />
    : null
}

/** 只读展示：文字保留换行，图片引用渲染为可点击放大的缩略图。 */
export function RichText({ value, className = '' }: { value?: string; className?: string }) {
  const parts = parseContent(value || '')
  const hasImage = parts.some(p => typeof p !== 'string')
  return <div className={`rich-text ${hasImage ? 'has-image' : ''} ${className}`}>
    {parts.map((p, i) => typeof p === 'string'
      ? <span key={i}>{p}</span>
      : <button key={i} type="button" className="rich-thumb" title={p.alt || '查看大图'}
          onClick={() => openImageViewer(p.url, p.alt)}>
          <img src={withBaseUrl(p.url)} alt={p.alt || '图片附件'} loading="lazy" />
        </button>)}
  </div>
}

interface DetailMeta { label: string; value?: React.ReactNode }

/**
 * 详情预览弹窗：标题 / 元信息固定在顶部，正文独立滚动（不带动整个弹窗），
 * 底部操作栏常驻；正文区可聚焦后用方向键滚动，Esc / 遮罩关闭沿用浮层栈。
 */
export function DetailModal({ title, onClose, meta = [], content, empty = '暂无内容', children, actions }: {
  title: string
  onClose: () => void
  meta?: DetailMeta[]
  content?: string
  empty?: string
  children?: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <Modal title={title} onClose={onClose} className="detail-modal">
      {meta.length > 0 && <div className="detail-meta">
        {meta.map((m, i) => (
          <span key={i} className="detail-meta-item">
            <span className="detail-meta-label">{m.label}</span>
            <span className="detail-meta-value">{m.value ?? '—'}</span>
          </span>
        ))}
      </div>}
      <div className="detail-scroll" tabIndex={0} role="region" aria-label="详细内容">
        {content ? <RichText value={content} className="detail-content" /> : <div className="paste-hint">{empty}</div>}
        {children}
      </div>
      <div className="modal-foot detail-foot">
        <button className="btn" onClick={onClose}>关闭</button>
        {actions}
      </div>
    </Modal>
  )
}

interface PasteTextareaProps {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  rows?: number
  onImages?: (refs: string[]) => void
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  autoFocus?: boolean
  compact?: boolean
  className?: string
}

/**
 * 图片友好的文本域：三种入口（剪贴板粘贴 / 选择文件 / 拖拽），
 * 已插入图片以缩略图条呈现，可单张移除。
 */
export function PasteTextarea({ value, onChange, placeholder, rows = 4, onImages, onKeyDown, autoFocus, compact, className = '' }: PasteTextareaProps) {
  const [busy, setBusy] = useState(false)
  const [drag, setDrag] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const images = parseContent(value).filter((p): p is { url: string; alt: string; raw: string } => typeof p !== 'string')

  const insert = async (files: File[], at?: { start: number; end: number }) => {
    if (!files.some(f => f.type.startsWith('image/'))) return
    setBusy(true)
    try {
      const refs = await uploadImages(files)
      if (!refs.length) return
      const insertion = refs.join('\n')
      const el = ref.current
      // 上传是异步的，期间用户可能继续输入：以 DOM 当前值为准，
      // 否则闭包里的旧 value 会把这段输入整段覆盖掉。内容变化后改用当前光标位置插入。
      const current = el?.value ?? value
      const dirty = current !== value
      const start = Math.min(
        dirty ? (el?.selectionStart ?? current.length) : (at?.start ?? el?.selectionStart ?? current.length),
        current.length,
      )
      const end = Math.min(
        dirty ? (el?.selectionEnd ?? current.length) : (at?.end ?? el?.selectionEnd ?? current.length),
        current.length,
      )
      const lead = current.slice(0, start).trim() ? '\n' : ''
      const next = current.slice(0, start) + lead + insertion + current.slice(end)
      onChange(next)
      onImages?.(refs)
      const caret = start + lead.length + insertion.length
      setTimeout(() => { el?.focus(); if (el) el.selectionStart = el.selectionEnd = caret }, 0)
      toast(`已插入 ${refs.length} 张图片`)
    } catch (err: any) {
      toast('图片上传失败：' + err.message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.items)
      .filter(i => i.type.startsWith('image/'))
      .map(i => i.getAsFile())
      .filter(Boolean) as File[]
    if (!files.length) return
    e.preventDefault()
    void insert(files, { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })
  }

  const handleDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.dataTransfer.files || [])
    if (!files.length) return
    e.preventDefault()
    setDrag(false)
    void insert(files, { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })
  }

  const removeImage = (raw: string) => {
    onChange(value.replace(raw, '').replace(/\n{3,}/g, '\n\n').trim())
  }

  return (
    <div className={`paste-field ${compact ? 'is-compact' : ''} ${!compact && rows >= 4 ? 'is-roomy' : ''}`}>
      <textarea ref={ref} className={`textarea ${drag ? 'is-dragover' : ''} ${className}`} rows={rows} value={value}
        placeholder={placeholder} autoFocus={autoFocus} title="Tab 缩进"
        onChange={e => onChange(e.target.value)} onPaste={handlePaste} onKeyDown={onKeyDown}
        onDragOver={e => { if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDrag(true) } }}
        onDragLeave={() => setDrag(false)} onDrop={handleDrop} />
      <div className="paste-bar">
        <button type="button" className="btn btn-sm" disabled={busy}
          onClick={() => fileRef.current?.click()}>＋ 添加图片</button>
        <input ref={fileRef} type="file" accept="image/*" multiple hidden
          onChange={e => { if (e.target.files?.length) void insert(Array.from(e.target.files)); e.target.value = '' }} />
        <span className="paste-hint" role="status" style={{ marginTop: 0 }}>
          {busy ? '正在上传图片…' : '可粘贴或拖入图片'}
        </span>
      </div>
      {images.length > 0 && <div className="paste-thumbs">
        {images.map((im, i) => <div key={`${im.url}-${i}`} className="paste-thumb">
          <button type="button" className="paste-thumb-preview" title={`放大查看 ${im.alt || '图片'}`}
            aria-label={`放大查看 ${im.alt || '图片'}`} onClick={() => openImageViewer(im.url, im.alt)}>
            <img src={withBaseUrl(im.url)} alt={im.alt || '附件'} />
          </button>
          <button type="button" className="paste-thumb-remove" aria-label="移除这张图片"
            onClick={() => removeImage(im.raw)}>✕</button>
        </div>)}
      </div>}
    </div>
  )
}

export function Confirm({
  text, confirmText = '确认删除', onConfirm, onCancel, children,
}: {
  text: string
  confirmText?: string
  onConfirm: () => void | Promise<void>
  onCancel: () => void
  /** 确认前的补充信息 / 输入，由调用方按需渲染 */
  children?: React.ReactNode
}) {
  const [busy, setBusy] = useState(false)
  const run = async () => {
    if (busy) return
    setBusy(true)
    try { await onConfirm() }
    catch (e: any) { toast('操作失败：' + (e?.message || '未知错误'), 'error') }
    finally { setBusy(false) }
  }
  return (
    <Modal title="确认操作" onClose={onCancel}>
      <div className="confirm-text"><span>{text}</span></div>
      {children}
      <div className="modal-foot">
        <button className="btn" onClick={onCancel}>取消</button>
        <button className="btn btn-danger" disabled={busy} onClick={() => void run()}>
          {busy ? '处理中…' : confirmText}
        </button>
      </div>
    </Modal>
  )
}

export function Subtabs({ items, value, onChange }: { items: { key: string; label: string }[]; value: string; onChange: (k: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  // 滑动指示条的位置：选中项一变就在绘制前更新，旧位置 → 新位置由 CSS 过渡
  const [caret, setCaret] = useState<{ x: number } | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const place = () => {
      const a = el.querySelector<HTMLElement>('.subtab.active')
      if (!a) { setCaret(null); return }
      // offsetLeft / offsetWidth 是布局值，不受容器入场位移动画影响
      const x = a.offsetLeft + a.offsetWidth / 2 - 1
      setCaret(prev => prev && prev.x === x ? prev : { x })
    }
    place()
    const ro = new ResizeObserver(place)
    ro.observe(el)
    document.fonts?.ready.then(place).catch(() => {})
    return () => ro.disconnect()
  }, [value, items])

  return (
    <div ref={ref} className={`subtabs${caret ? ' has-caret' : ''}`} role="tablist">
      {items.map(it => (
        <button key={it.key} role="tab" aria-selected={value === it.key}
          aria-controls={`panel-${it.key}`} className={`subtab ${value === it.key ? 'active' : ''}`}
          onClick={() => onChange(it.key)}>{it.label}</button>
      ))}
      {caret && <i className="subtab-caret" aria-hidden="true" style={{ transform: `translateX(${caret.x}px)` }} />}
    </div>
  )
}

export function SideCard({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="card">
      <div className="metric-label">{label}</div>
      <div className="metric-value">{value}</div>
    </div>
  )
}

/* ------------------------------------------------------------------
   通用交互组件（跨页复用）：自定义下拉、日期选择、复制按钮
   ------------------------------------------------------------------ */

export interface SelectOption { value: string; label: string }

/** 原生 select 体验差：换成自绘下拉，支持键盘、点击外部关闭、滚动定位。 */
export function Select({
  value, options, onChange, placeholder = '请选择', className = '', allowClear = false,
}: {
  value: string
  options: SelectOption[]
  onChange: (v: string) => void
  placeholder?: string
  className?: string
  allowClear?: boolean
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const current = options.find(o => o.value === value)

  // 打开后把焦点交给选中项，键盘可直接继续上下选择
  useEffect(() => {
    if (!open) return
    const t = window.setTimeout(() => {
      // 关了又开时，正在淡出的残影可能排在真菜单前面，要排除
      const menu = document.querySelector<HTMLElement>('.popover-menu.sel-menu:not(.wb-ghost)')
      const items = Array.from(menu?.querySelectorAll<HTMLButtonElement>('.sel-item') || [])
      ;(items.find(b => b.dataset.value === value) || items[0])?.focus()
    }, 0)
    return () => window.clearTimeout(t)
  }, [open, value])

  const onMenuKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const items = Array.from(e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('.sel-item') || [])
    if (!items.length) return
    e.preventDefault()
    const i = items.indexOf(e.currentTarget)
    const next = e.key === 'Home' ? 0
      : e.key === 'End' ? items.length - 1
      : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }
  const pick = (v: string) => { onChange(v); setOpen(false); triggerRef.current?.focus() }

  // 锚点 ref 指向外层 div（不可聚焦），Popover 的通用焦点归还对这里不生效，
  // 所以收起时显式把焦点还给触发按钮。注释必须写在 JSX 外：JSX 里的裸 // 会被当成可见文本渲染。
  return (
    <div ref={ref} className={`sel ${open ? 'is-open' : ''} ${className}`}>
      <button type="button" ref={triggerRef} className="sel-trigger" aria-haspopup="listbox" aria-expanded={open}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) }
        }}
        onClick={() => setOpen(v => !v)}>
        <span className={`sel-value ${current ? '' : 'is-placeholder'}`}>{current ? current.label : placeholder}</span>
        <span className="sel-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <Popover anchorRef={ref} onClose={() => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }) }} className="sel-menu" role="listbox">
          {allowClear && value !== '' && (
            <button type="button" role="option" data-value="" className="sel-item is-clear"
              onKeyDown={onMenuKey} onClick={() => pick('')}>清除选择</button>
          )}
          {options.map(o => (
            <button type="button" key={o.value} role="option" data-value={o.value} aria-selected={o.value === value}
              className={`sel-item ${o.value === value ? 'is-active' : ''}`}
              onKeyDown={onMenuKey} onClick={() => pick(o.value)}>
              {o.label}
            </button>
          ))}
          {options.length === 0 && <div className="sel-empty">无选项</div>}
        </Popover>
      )}
    </div>
  )
}

function parseDate(s?: string) {
  if (!s) return null
  // 值可能是 YYYY-MM-DDTHH:mm，日历只取日期部分
  const [y, m, d] = s.slice(0, 10).split('-').map(Number)
  return y && m && d ? new Date(y, m - 1, d) : null
}

function formatDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function CalendarIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4}
    aria-hidden="true" focusable="false">
    <rect x="2.5" y="3.5" width="11" height="10" rx="1.4" />
    <path d="M2.5 6.5h11M5.5 2v2.5M10.5 2v2.5" strokeLinecap="round" />
  </svg>
}

function CloseSmallIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}
    aria-hidden="true" focusable="false">
    <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
  </svg>
}

/** 年月快速选择：月份 3×4、年份 3×4（当前十年 + 相邻年），日历弹层与日报迷你日历共用。
 *  不创建第二个浮层，节点始终留在调用方容器内，避免与 Popover 的外部点击 / Esc 冲突。 */
export function YearMonthPicker({
  year, month, initialMode = 'months', compact = false, onPickYear, onPickMonth, onExit,
}: {
  year: number
  month: number
  initialMode?: 'months' | 'years'
  compact?: boolean
  onPickYear: (y: number) => void
  onPickMonth: (y: number, m: number) => void
  onExit: () => void
}) {
  const [mode, setMode] = useState<'months' | 'years'>(initialMode)
  const [viewYear, setViewYear] = useState(year)
  const [decade, setDecade] = useState(() => Math.floor(year / 10) * 10)
  useEffect(() => { setViewYear(year); setDecade(Math.floor(year / 10) * 10) }, [year])
  useEffect(() => { setMode(initialMode) }, [initialMode])

  const shift = (delta: number) => {
    if (mode === 'months') setViewYear(v => v + delta)
    else setDecade(d => d + delta * 10)
  }
  const title = mode === 'months' ? `${viewYear} 年` : `${decade} – ${decade + 9}`
  const years = Array.from({ length: 12 }, (_, i) => decade - 1 + i)
  const thisYear = new Date().getFullYear()

  return <div className={`ym-picker ${compact ? 'is-compact' : ''}`}>
    <div className="ym-picker-head">
      <button type="button" className="icon-btn" title={mode === 'months' ? '上一年' : '上一个十年'}
        aria-label={mode === 'months' ? '上一年' : '上一个十年'} onClick={() => shift(-1)}>‹</button>
      <button type="button" className="ym-picker-title"
        title={mode === 'months' ? '切换到年份选择' : '切换到月份选择'}
        aria-label={mode === 'months' ? '切换到年份选择' : '切换到月份选择'}
        onClick={() => setMode(mode === 'months' ? 'years' : 'months')}>
        {title}<span aria-hidden="true"> ▾</span>
      </button>
      <button type="button" className="icon-btn" title={mode === 'months' ? '下一年' : '下一个十年'}
        aria-label={mode === 'months' ? '下一年' : '下一个十年'} onClick={() => shift(1)}>›</button>
    </div>
    {mode === 'months'
      ? <div className="ym-grid ym-months">
        {Array.from({ length: 12 }, (_, i) => i + 1).map(m => (
          <button type="button" key={m}
            className={`ym-cell ${viewYear === year && m === month ? 'is-selected' : ''}`}
            aria-pressed={viewYear === year && m === month} aria-label={`${viewYear}年${m}月`}
            onClick={() => onPickMonth(viewYear, m)}>{m}月</button>
        ))}
      </div>
      : <div className="ym-grid ym-years">
        {years.map(y => (
          <button type="button" key={y}
            className={`ym-cell ${y === year ? 'is-selected' : ''} ${y < decade || y > decade + 9 ? 'is-adjacent' : ''} ${y === thisYear ? 'is-today' : ''}`}
            aria-pressed={y === year} aria-label={`${y}年`}
            onClick={() => { onPickYear(y); setViewYear(y); setMode('months') }}>{y}</button>
        ))}
      </div>}
    <div className="ym-picker-foot">
      <button type="button" onClick={onExit}>返回日历</button>
    </div>
  </div>
}

/**
 * 日期选择：自绘日历弹层，宽度与输入框完全一致；支持清空、回到今天。
 * 头部年份 / 月份可点击直接进入年月选择面板，逐月翻页按钮保留。
 * withTime 时值为 YYYY-MM-DDTHH:mm，日历底部多一个时间输入；不传时行为与原纯日期一致。
 */
export function DateField({
  value, onChange, placeholder = '选择日期', className = '', withTime = false,
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  className?: string
  withTime?: boolean
}) {
  const datePart = (value || '').slice(0, 10)
  const timePart = withTime
    ? (/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(value || '')?.[1] || new Date().toTimeString().slice(0, 5))
    : ''
  const compose = (day: string) => withTime ? `${day}T${timePart}` : day
  const [open, setOpen] = useState(false)
  const [picker, setPicker] = useState<'days' | 'months' | 'years'>('days')
  const [view, setView] = useState(() => {
    const d = parseDate(datePart)
    return d ? new Date(d.getFullYear(), d.getMonth(), 1) : new Date()
  })
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const d = parseDate(datePart)
    if (d) setView(new Date(d.getFullYear(), d.getMonth(), 1))
  }, [datePart])

  const y = view.getFullYear()
  const m = view.getMonth()
  const lead = (new Date(y, m, 1).getDay() + 6) % 7
  const days = new Date(y, m + 1, 0).getDate()
  const cells: (number | null)[] = [
    ...Array(lead).fill(null),
    ...Array.from({ length: days }, (_, i) => i + 1),
  ]
  while (cells.length % 7) cells.push(null)
  const today = formatDate(new Date())
  const pick = (d: number) => { onChange(compose(formatDate(new Date(y, m, d)))); setOpen(false) }
  const shift = (delta: number) => setView(new Date(y, m + delta, 1))
  // 每次重新打开都回到日视图；关闭时不重置，出场残影保持当前画面
  const toggle = () => { if (!open) setPicker('days'); setOpen(v => !v) }

  return (
    <div ref={ref} className={`datefield ${value ? 'has-value' : ''} ${open ? 'is-open' : ''} ${className}`}>
      <input className="datefield-input"
        value={withTime && value ? value.replace('T', ' ') : value}
        placeholder={placeholder} aria-label={placeholder}
        readOnly onClick={toggle} />
      <button type="button" className="icon-btn datefield-icon" title="选择日期" aria-label="选择日期"
        onClick={toggle}><CalendarIcon /></button>
      {value && <button type="button" className="icon-btn datefield-clear" title="清空日期" aria-label="清空日期"
        onClick={() => { onChange(''); setOpen(false) }}><CloseSmallIcon /></button>}
      {open && (
        <Popover anchorRef={ref} onClose={() => setOpen(false)} className="datefield-panel" role="dialog" label="选择日期">
          {picker === 'days' ? <>
            <div className="datefield-head">
              <button type="button" className="icon-btn" title="上个月" aria-label="上个月" onClick={() => shift(-1)}>‹</button>
              <div className="datefield-head-pickers">
                <button type="button" className="datefield-head-pick" title="选择年份" aria-label="选择年份"
                  onClick={() => setPicker('years')}>{y} 年<span aria-hidden="true">▾</span></button>
                <button type="button" className="datefield-head-pick" title="选择月份" aria-label="选择月份"
                  onClick={() => setPicker('months')}>{m + 1} 月<span aria-hidden="true">▾</span></button>
              </div>
              <button type="button" className="icon-btn" title="下个月" aria-label="下个月" onClick={() => shift(1)}>›</button>
            </div>
            <div className="datefield-week">{'一二三四五六日'.split('').map(d => <span key={d}>{d}</span>)}</div>
            <div className="datefield-grid">
              {cells.map((d, i) => {
                if (!d) return <span key={i} className="datefield-day is-empty" />
                const iso = formatDate(new Date(y, m, d))
                return <button type="button" key={i}
                  className={`datefield-day ${iso === today ? 'is-today' : ''} ${iso === datePart ? 'is-selected' : ''}`}
                  onClick={() => pick(d)}>{d}</button>
              })}
            </div>
          </> : <YearMonthPicker year={y} month={m + 1} initialMode={picker}
            onPickYear={ny => setView(new Date(ny, m, 1))}
            onPickMonth={(ny, nm) => { setView(new Date(ny, nm - 1, 1)); setPicker('days') }}
            onExit={() => setPicker('days')} />}
          <div className="datefield-foot">
            <button type="button" onClick={() => { onChange(''); setOpen(false) }}>清除</button>
            {withTime && <input type="time" className="datefield-time" value={timePart}
              title="执行时间" aria-label="执行时间"
              onChange={e => onChange(`${datePart || today}T${e.target.value || timePart}`)} />}
            <button type="button" onClick={() => { onChange(compose(today)); setOpen(false) }}>今天</button>
          </div>
        </Popover>
      )}
    </div>
  )
}

/** 私档锁定图标：open 时锁梁抬起，用于工具条与锁定态卡片。 */
export function LockIcon({ open = false }: { open?: boolean }) {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4}
    aria-hidden="true" focusable="false">
    <rect x="3" y="7" width="10" height="7" rx="1.6" />
    {open
      ? <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0" strokeLinecap="round" />
      : <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" strokeLinecap="round" />}
    <circle cx="8" cy="10.5" r="1" fill="currentColor" stroke="none" />
  </svg>
}

/** 密码显隐图标：revealed 时叠加斜线；服务器与站点簿共用。 */
export function EyeIcon({ revealed }: { revealed: boolean }) {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4}
    aria-hidden="true" focusable="false">
    <path d="M2 8s2.6-4 6-4 6 4 6 4-2.6 4-6 4-6-4-6-4Z" strokeLinejoin="round" />
    <circle cx="8" cy="8" r="1.7" />
    {revealed && <path d="M3 13 13 3" strokeLinecap="round" />}
  </svg>
}

function CopyIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4}
    aria-hidden="true" focusable="false">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" />
    <path d="M10.5 3.5H4a1 1 0 0 0-1 1v6" strokeLinecap="round" />
  </svg>
}

function CheckIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8}
    aria-hidden="true" focusable="false">
    <path d="M3 8.5 6.3 11.8 13 5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

/** 通用复制按钮：小图标常显，点击复制文案，短暂显示成功态。 */
export function CopyBtn({ text, label = '' }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false)
  const doCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(text || '')
      setOk(true); setTimeout(() => setOk(false), 1200)
    } catch { toast('复制失败，请检查浏览器剪贴板权限', 'error') }
  }
  const title = label ? (ok ? `已复制${label}` : `复制${label}`) : (ok ? '已复制' : '复制')
  return <button type="button" className={`icon-btn copybtn ${ok ? 'is-ok' : ''}`} onClick={doCopy}
    title={title} aria-label={title}>
    {ok ? <CheckIcon /> : <CopyIcon />}
  </button>
}

/* ------------------------------------------------------------------
   统一分页：页码按「页面 + 维度」持久化、每页条数全局共享。
   - 刷新 / 切工具页再回来：页码从 localStorage 恢复；
   - 筛选条件变化：自动回到第 1 页；
   - 数据删减导致页码越界：自动回落到最后一页；
   - 跳转超出总页数：钳到最后一页并提示。
   ------------------------------------------------------------------ */
export const PAGER_SIZES = [10, 20, 50, 100] as const
const PAGER_SIZE_KEY = 'wb.ui.v1.pagination.pageSize'
const PAGER_SIZE_EVENT = 'wb-page-size'

function readPageSize(): number {
  const n = Number(safeStorage.get(PAGER_SIZE_KEY))
  return (PAGER_SIZES as readonly number[]).includes(n) ? n : 20
}

/** 每个页面 / 维度一个独立 key，避免常驻组件与当前页互相覆盖彼此的页码 */
function readPage(key: string): number {
  const n = Number(safeStorage.get(key))
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : 1
}

function writePageSize(n: number) {
  safeStorage.set(PAGER_SIZE_KEY, String(n))
  // keep-alive 的脑图组件不会卸载，用事件让所有已挂载的列表同步每页条数
  window.dispatchEvent(new Event(PAGER_SIZE_EVENT))
}

export interface PagerProps {
  page: number
  pageCount: number
  pageSize: number
  total: number
  onPage: (p: number) => void
  onPageSize: (n: number) => void
  className?: string
}

export function usePagination(total: number, key: string, resetKeys: unknown[] = []) {
  const [storedPage, setStoredPage] = useState(() => readPage(key))
  const [pageSize, setPageSizeState] = useState(readPageSize)

  // 每页条数全局共享；keep-alive 的脑图不会卸载，用事件让所有已挂载列表同步
  useEffect(() => {
    const sync = () => setPageSizeState(readPageSize())
    window.addEventListener(PAGER_SIZE_EVENT, sync)
    return () => window.removeEventListener(PAGER_SIZE_EVENT, sync)
  }, [])
  // 维度（归属 / 子标签 / 分组）变化时读取该维度自己的页码
  useEffect(() => { setStoredPage(readPage(key)) }, [key])

  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(storedPage, pageCount)
  const writePage = useCallback((p: number) => {
    const v = Math.min(Math.max(1, Math.floor(p)), Math.max(1, pageCount))
    safeStorage.set(key, String(v))
    setStoredPage(v)
  }, [key, pageCount])

  // 数据删减后把越界页码写回；total=0 多半只是首屏未加载完，不能覆盖恢复的页码
  useEffect(() => {
    if (total > 0 && storedPage > pageCount) writePage(pageCount)
  }, [total, storedPage, pageCount, writePage])

  // 搜索 / 标签 / 筛选变化时回第 1 页；首帧跳过，保留恢复的页码
  const signature = JSON.stringify(resetKeys)
  const first = useRef(true)
  useEffect(() => {
    if (first.current) { first.current = false; return }
    writePage(1)
  }, [signature])

  const setPage = useCallback((p: number) => writePage(Number.isFinite(p) ? p : 1), [writePage])
  const setPageSize = useCallback((n: number) => {
    // 保持当前页第一条不跳变，例如第 2 页（20 条/页）改成 50 条后回到第 1 页
    const offset = (page - 1) * pageSize
    const nextPage = Math.min(Math.floor(offset / n) + 1, Math.max(1, Math.ceil(total / n)))
    writePageSize(n)
    setPageSizeState(n)
    safeStorage.set(key, String(nextPage))
    setStoredPage(nextPage)
  }, [key, page, pageSize, total])

  const offset = (page - 1) * pageSize
  // 数据已由服务端按 page/size 切好：保留 slice 接口但不再二次切片，
  // 否则同一页数据会被切两次，第 2 页起全部错位。offset 仍供行号使用。
  const slice = useCallback(<T,>(rows: T[]): T[] => rows, [])
  const pagerProps: PagerProps = { page, pageCount, pageSize, total, onPage: setPage, onPageSize: setPageSize }
  return { page, pageCount, pageSize, offset, slice, setPage, setPageSize, pagerProps }
}

const EMPTY_META: ListMeta = {
  total: 0, total_all: 0, tags: {}, all_tags: [], tags_by_scope: {}, scopes: {},
  done: {}, statuses: {}, envs: {}, max_sort_order: {}, sort_orders: {},
}

/** 服务端分页列表：筛选条件下推、按页取数，标签与统计改走轻量 meta 聚合。
 *  这样数据量大时每页只传 pageSize 条，侧栏也不再依赖全量记录（尤其脑图 data_json）。 */
export function usePagedList<T = any>(table: string, filters: Record<string, any>, key: string, resetKeys: unknown[] = []) {
  const [items, setItems] = useState<T[]>([])
  const [total, setTotal] = useState(0)
  const [meta, setMeta] = useState<ListMeta>(EMPTY_META)
  const [metaReady, setMetaReady] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [revision, setRevision] = useState(0)
  const pager = usePagination(total, key, resetKeys)
  const { page, pageSize } = pager
  const filtersJson = JSON.stringify(filters)
  const lastFilters = useRef(filtersJson)

  useEffect(() => {
    let alive = true
    const changed = lastFilters.current !== filtersJson
    lastFilters.current = filtersJson
    const parsed = JSON.parse(filtersJson) as Record<string, any>
    // 搜索词逐字输入做轻防抖；翻页、切筛选立即请求
    const delay = changed && parsed.q ? 180 : 0
    const timer = window.setTimeout(() => {
      api.list<T>(table, { ...parsed, page, size: pageSize }).then(r => {
        if (!alive) return
        setItems(r.items)
        setTotal(r.total ?? r.items.length)
        setLoaded(true)
      }).catch((e: any) => {
        if (alive) { setLoaded(true); toast(e.message || '列表加载失败', 'error') }
      })
    }, delay)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [table, filtersJson, page, pageSize, revision])

  // 元数据只在筛选维度或数据变更时刷新，翻页不重复取
  useEffect(() => {
    let alive = true
    api.meta(table, JSON.parse(filtersJson)).then(m => {
      if (alive) { setMeta(m); setMetaReady(true) }
    }).catch(() => {})
    return () => { alive = false }
  }, [table, filtersJson, revision])

  useEffect(() => {
    const h = () => setRevision(v => v + 1)
    window.addEventListener('wb-refresh', h)
    return () => window.removeEventListener('wb-refresh', h)
  }, [])

  const reload = useCallback(() => setRevision(v => v + 1), [])
  return {
    items, total, meta, metaReady, loaded, reload,
    page, pageSize, offset: pager.offset, slice: pager.slice,
    pagerProps: pager.pagerProps,
  }
}

/** 列表分页条：总页数、页码窗口、每页条数、跳页（越界自动钳到最后一页）。 */
export function Pager({ page, pageCount, pageSize, total, onPage, onPageSize, className = '' }: PagerProps) {
  const [jump, setJump] = useState('')
  // 不足一页时不显示分页条：既没有翻页需求，也不该让工具栏多出一行控件
  if (total <= pageSize) return null

  const span = 5
  let start = Math.max(1, page - Math.floor(span / 2))
  const end = Math.min(pageCount, start + span - 1)
  start = Math.max(1, end - span + 1)
  const nums: number[] = []
  for (let p = start; p <= end; p++) nums.push(p)

  const doJump = () => {
    const raw = jump.trim()
    if (!raw) return
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1) { toast('页码需是大于 0 的整数', 'error'); return }
    if (n > pageCount) { toast(`最多 ${pageCount} 页，已跳到最后一页`, 'error'); onPage(pageCount) }
    else onPage(n)
    setJump('')
  }

  return (
    <div className={`pager ${className}`} role="navigation" aria-label="分页">
      <span className="pager-info">共 {total} 条 · 第 {page} / {pageCount} 页</span>
      <div className="pager-controls">
        <button type="button" className="pager-btn" disabled={page <= 1}
          aria-label="上一页" onClick={() => onPage(page - 1)}>‹</button>
        {start > 1 && <>
          <button type="button" className="pager-btn" aria-label="第 1 页" onClick={() => onPage(1)}>1</button>
          {start > 2 && <span className="pager-ellipsis" aria-hidden="true">…</span>}
        </>}
        {nums.map(p => <button key={p} type="button"
          className={`pager-btn pager-num ${p === page ? 'is-active' : ''}`}
          aria-current={p === page ? 'page' : undefined} aria-label={`第 ${p} 页`}
          onClick={() => onPage(p)}>{p}</button>)}
        {end < pageCount && <>
          {end < pageCount - 1 && <span className="pager-ellipsis" aria-hidden="true">…</span>}
          <button type="button" className="pager-btn" aria-label={`第 ${pageCount} 页`}
            onClick={() => onPage(pageCount)}>{pageCount}</button>
        </>}
        <button type="button" className="pager-btn" disabled={page >= pageCount}
          aria-label="下一页" onClick={() => onPage(page + 1)}>›</button>
      </div>
      <label className="pager-size">
        <select className="pager-select" value={pageSize} aria-label="每页条数"
          onChange={e => onPageSize(Number(e.target.value))}>
          {PAGER_SIZES.map(n => <option key={n} value={n}>{n} 条 / 页</option>)}
        </select>
      </label>
      <div className="pager-jump">
        <input className="pager-input" inputMode="numeric" value={jump} placeholder="页码"
          aria-label="跳转到页码" onChange={e => setJump(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') doJump() }} />
        <button type="button" className="pager-btn" onClick={doJump}>跳转</button>
      </div>
    </div>
  )
}
