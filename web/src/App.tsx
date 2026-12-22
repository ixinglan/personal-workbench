import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { api } from './api'
import { withBase } from './base'
import type { Tool } from './types'
import { toast, Modal, Confirm, CopyBtn, closeTop, hasLayer, hasPopover, useLayer, safeStorage } from './components'
import { Dashboard } from './tools/Dashboard'
import { Servers } from './tools/Servers'
import { Todos } from './tools/Todos'
import { Ideas } from './tools/Ideas'
import { Notes } from './tools/Notes'
import { Tasks } from './tools/Tasks'
import { Deployments } from './tools/Deployments'
import { Mindmaps } from './tools/Mindmaps'
import { Vault } from './tools/Vault'
import { Reports } from './tools/Reports'
import { Sites } from './tools/Sites'
import { Notebook } from './tools/Notebook'
import { Pomodoro } from './tools/Pomodoro'
import { PomodoroHost } from './PomodoroHost'
import { refreshWallpaper, resetWallpaper, setWallpaperMode, wallpaperMode } from './wallpaper'
import { WeatherFxHost, WeatherFxMenu } from './weatherFx'
import { useWeatherFx } from './weatherFxEngine'

const VIEWS: Record<string, React.ComponentType> = {
  dashboard: Dashboard, table: Servers, capsule: Todos, list: Ideas,
  composite: Notes, board: Tasks, timeline: Deployments, vault: Vault,
  report: Reports, sites: Sites, notebook: Notebook, pomodoro: Pomodoro,
}

/** 网络/服务失败统一文案；业务错误保留后端 detail。 */
function fetchFail(e: any): string {
  const raw = String(e?.message ?? e ?? '')
  if (e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(raw)) {
    return '连接失败，请检查服务是否运行'
  }
  return raw || '连接失败，请检查服务是否运行'
}

/** 登录舞台：氛围层与卡片分层，入场动画只在首次挂载时播一次；装饰不吃事件、不进无障碍树。 */
function LoginStage({ children }: { children: React.ReactNode }) {
  return (
    <div className="login-stage">
      <div className="login-atmos" aria-hidden="true">
        <span className="login-orb login-orb-a" />
        <span className="login-orb login-orb-b" />
        <span className="login-orb login-orb-c" />
        <span className="login-spark login-spark-a" />
        <span className="login-spark login-spark-b" />
        <span className="login-spark login-spark-c" />
      </div>
      {children}
    </div>
  )
}

/** 图标单独包一层：入场弹跳作用于容器，悬停的小幅歪头作用于图片，两条动画互不覆盖。 */
function LoginMark() {
  return <span className="login-mark" aria-hidden="true">
    <img className="brand-mark" src={withBase('/favicon.svg')} alt="" />
  </span>
}

/** 左下角「换一张壁纸」胶囊：与 blog-site 同一交互，失败时保留当前背景。 */
function WallpaperFab() {
  const [busy, setBusy] = useState(false)
  const change = async () => {
    if (busy) return
    setBusy(true)
    const ok = await refreshWallpaper()
    setBusy(false)
    toast(ok ? '已换一张壁纸' : '换壁纸失败', ok ? 'ok' : 'error')
  }
  return (
    <button type="button" className={`wallpaper-fab${busy ? ' is-busy' : ''}`}
      disabled={busy} onClick={() => void change()} aria-label="换一张壁纸" title="换一张壁纸">
      <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        <path d="M16 7a6.5 6.5 0 1 0 .35 4.6" fill="none" stroke="currentColor"
          strokeWidth="1.6" strokeLinecap="round" />
        <path d="M16 3.6V7h-3.4" fill="none" stroke="currentColor"
          strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{busy ? '换图中…' : '换一张壁纸'}</span>
    </button>
  )
}

function AuthGate({ children }: { children: (entering: boolean) => React.ReactNode }) {
  const [status, setStatus] = useState<any>(null)
  // 只有刚通过口令校验才播工作台入场动画；刷新 / 已有会话直接打开时不重播
  const [entering, setEntering] = useState(false)
  const [connError, setConnError] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [fails, setFails] = useState(0)
  const [touched, setTouched] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  // 不再伪造「已配置」fallback：服务不可用时只显示内联错误 + 重新检测，不渲染登录表单
  const reload = () => {
    setConnError('')
    return api.authStatus().then(s => { setStatus(s); setError('') })
      .catch(e => { setStatus(null); setConnError(fetchFail(e)) })
  }
  useEffect(() => { reload() }, [])

  if (connError) return (
    <LoginStage>
      <div className="login-wrap">
        <LoginMark />
        <h1>个人工作台</h1>
        <div className="field-error" role="alert">无法连接本地服务（{connError}）</div>
        <button className="btn btn-primary login-submit" onClick={reload}>重新检测</button>
      </div>
    </LoginStage>
  )
  if (!status) return <LoginStage><div className="login-loading" role="status">加载中…</div></LoginStage>
  if (status.logged_in) return <>{children(entering)}</>

  const needsSetup = !!status.needs_setup
  const tooShort = needsSetup && password.length > 0 && password.length < 6
  const emptyPwd = !needsSetup && touched && password.length === 0
  // 字段级错误只保留必要文案
  const fieldText = error
    || (tooShort ? `口令至少 6 位，当前 ${password.length} 位` : '')
    || (emptyPwd ? '请输入口令' : '')
  const blocked = busy || !password || tooShort

  const submit = async () => {
    setTouched(true)
    if (blocked) return
    setBusy(true); setError('')
    try {
      if (status.needs_setup) { await api.setup(password); toast('口令已设置', 'ok') }
      else { await api.login(password); toast('已登录', 'ok') }
      setPassword(''); setFails(0)
      setEntering(true)
      await reload()
    } catch (e: any) {
      const detail = fetchFail(e)
      setError(detail === '连接失败，请检查服务是否运行' ? detail : '口令不正确，请重试')
      setFails(n => n + 1)
      // 字段级错误不用 toast；不清空输入、保持焦点
      requestAnimationFrame(() => inputRef.current?.focus())
    } finally { setBusy(false) }
  }

  return (
    <LoginStage>
      <div className="login-wrap">
        <LoginMark />
        <h1>{needsSetup ? '设置访问口令' : '个人工作台'}</h1>
        <p className="login-lead">{needsSetup ? '首次启动，请设置一个至少 6 位的口令' : '请输入访问口令'}</p>
        <input ref={inputRef} className={`input${fieldText ? ' is-invalid' : ''}`} type="password" placeholder="口令" value={password}
          aria-invalid={!!fieldText} aria-describedby="auth-error" autoFocus
          onChange={e => { setPassword(e.target.value); setError('') }}
          onBlur={() => setTouched(true)}
          onKeyDown={e => e.key === 'Enter' && submit()} />
        <div id="auth-error" className="field-error" role="alert" hidden={!fieldText}>{fieldText}</div>
        {fails >= 3 && <div className="field-error" role="alert">连续失败 3 次</div>}
        {error && <div className="login-actions">
          <button className="btn btn-sm" type="button" onClick={submit}>重试</button>
          <button className="btn btn-sm" type="button" onClick={() => { setPassword(''); setError(''); inputRef.current?.focus() }}>清除输入</button>
        </div>}
        <button className="btn btn-primary login-submit" disabled={blocked}
          data-busy={busy ? '' : undefined} aria-busy={busy} onClick={submit}>
          {busy ? '处理中…' : needsSetup ? '设置并进入' : '进入'}
        </button>
      </div>
    </LoginStage>
  )
}

/** 主题只由根节点的 data-theme + CSS 变量驱动：useLayoutEffect 与视图过渡回调共用这一处，避免两条路径漂移 */
function applyThemeAttr(t: string) {
  document.documentElement.setAttribute('data-theme', t)
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = t === 'dark' ? '#0F1210' : '#E7E9E0'
}

function Shell({ entering = false }: { entering?: boolean }) {
  const [tools, setTools] = useState<Tool[]>([])
  // 幕布只用于入场那一次；等最长的一段（幕布 + 光晕）跑完再卸载，不留在 DOM 里挡层级
  const [showEnterVeil, setShowEnterVeil] = useState(entering)
  useEffect(() => {
    if (!showEnterVeil) return
    const timer = window.setTimeout(() => setShowEnterVeil(false), 1700)
    return () => window.clearTimeout(timer)
  }, [showEnterVeil])
  const [active, setActive] = useState<string>(() => safeStorage.get('wb.active') || '01')
  // 首屏主题由 index.html 的内联脚本决定（合并了手动选择 / 系统偏好），此处只读结果，避免两套逻辑漂移
  const [theme, setTheme] = useState<string>(() => document.documentElement.getAttribute('data-theme') || 'light')
  const fx = useWeatherFx()
  // 只在「关 → 开」的边沿补一次暗色；刷新时已开启的状态视为用户已确认，不再补切
  const fxWasOn = useRef(fx.enabled)
  const [reveal, setReveal] = useState<{ x: number; y: number; r: number; key: number } | null>(null)
  const revealSeq = useRef(0)
  const themeSeq = useRef(0)
  const [palette, setPalette] = useState(false)
  const [manage, setManage] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const appRef = useRef<HTMLDivElement>(null)

  const load = () => api.list<Tool>('tools', { size: 50 }).then(r => setTools(r.items)).catch(e => toast(e.message, 'error'))
  useEffect(() => { load() }, [])
  // 绘制前完成属性设置：光晕层取的是切换后的 --color-bg，同时避免主题切换出现中间帧
  useLayoutEffect(() => { applyThemeAttr(theme) }, [theme])
  // 只有用户从未手动选择过主题时才跟随系统实时变化；持久化放在点击处理里，避免首屏把系统偏好写死
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => {
      if (safeStorage.get('wb.theme')) return
      setTheme(e.matches ? 'dark' : 'light')
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  const prevActive = useRef(active)
  useEffect(() => {
    safeStorage.set('wb.active', active)
    // 离开脑图页时自动退出专注窗口，避免 fixed 浮层残留在其它工具页上
    window.dispatchEvent(new Event('wb-mm-exit-focus'))
    // 切页回到顶部：否则会停在上一页的滚动位置，新页面的标题被顶出视口。
    // 首次挂载不算切页，保留刷新后的浏览器滚动恢复；用即时跳转，新内容直接从顶部铺开
    if (prevActive.current !== active) window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
    prevActive.current = active
  }, [active])

  const visible = tools.filter(t => t.visible).sort((a, b) => a.ord - b.ord)
  const current = visible.find(t => t.id === active) || visible[0] || tools[0]
  // 序号只按「当前可见 tab 的排序位置」动态生成：用户不再手工维护序号，
  // 在工具管理里拖动 / 改名 / 显隐后，tab 编号与页面装饰数字都会自动跟着变。
  const folio = String(Math.max(0, visible.findIndex(t => t.id === current?.id)) + 1).padStart(2, '0')
  // localStorage 里残留隐藏/失效的 tab id 时，自动回到第一个可见工具
  useEffect(() => {
    if (!tools.length) return
    const vis = tools.filter(t => t.visible).sort((a, b) => a.ord - b.ord)
    if (!vis.some(t => t.id === active)) setActive(vis[0]?.id || active)
  }, [tools, active])

  const recalcCaret = useCallback(() => {
    const app = appRef.current
    const tabs = app?.querySelector<HTMLElement>('.tabs')
    const el = app?.querySelector<HTMLElement>('.tabs .tab.active')
    if (!app || !tabs || !el) return
    const tr = tabs.getBoundingClientRect(), er = el.getBoundingClientRect()
    const x = er.left - tr.left + tabs.scrollLeft + er.width / 2 - 1
    tabs.style.setProperty('--caret-x', `${x}px`)
    tabs.classList.toggle('is-faded', tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1)
  }, [])
  useLayoutEffect(() => {
    recalcCaret()
    const tabs = appRef.current?.querySelector('.tabs')
    const ro = new ResizeObserver(recalcCaret)
    if (appRef.current) ro.observe(appRef.current)
    window.addEventListener('resize', recalcCaret)
    tabs?.addEventListener('scroll', recalcCaret, { passive: true })
    document.fonts?.ready.then(recalcCaret).catch(() => {})
    return () => {
      ro.disconnect(); window.removeEventListener('resize', recalcCaret)
      tabs?.removeEventListener('scroll', recalcCaret)
    }
  }, [recalcCaret, tools, active])

  /* 8 页 a11y 运行时补丁：不改动那 8 个 tools 文件 */
  useEffect(() => {
    const root = document.getElementById('main-content')
    if (!root) return
    root.querySelectorAll('.side').forEach(el => el.setAttribute('role', 'complementary'))
    root.querySelectorAll('.empty').forEach(el => el.setAttribute('role', 'status'))
    root.querySelectorAll('.actions').forEach(el => el.setAttribute('role', 'group'))
    // 只补可交互元素的可聚焦性：展示型 chip 不再被强加按钮语义，也不会误触
    root.querySelectorAll('.chip[role="button"], .drawer-head[role="button"]').forEach(el => {
      (el as HTMLElement).tabIndex = 0
    })
    const delegate = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      const t = e.target as HTMLElement
      if (t?.matches?.('.chip[role="button"], .drawer-head[role="button"]')) {
        e.preventDefault(); t.click()
      }
    }
    document.addEventListener('keydown', delegate)
    return () => document.removeEventListener('keydown', delegate)
  }, [active])

  /* 所有多行内容框统一支持 Tab 缩进：捕获阶段按 DOM 标签处理，自动覆盖现有与未来新增的 textarea。
   * Shift+Tab 保留浏览器默认焦点导航，键盘用户仍能离开输入框；单行输入 / 脑图节点编辑框不参与。 */
  useEffect(() => {
    const INDENT = '  '
    const indentTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.isComposing || e.keyCode === 229) return
      const el = e.target
      if (!(el instanceof HTMLTextAreaElement) || el.readOnly || el.disabled) return
      if (el.id === 'input-box' || el.closest('.mindmap-canvas')) return
      const { value } = el
      const start = el.selectionStart, end = el.selectionEnd
      // 选区所在首行的行首 → 末行的行尾，整块加一级缩进，选中内容不会被删掉
      const blockStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1
      let blockEnd = value.indexOf('\n', end)
      if (blockEnd < 0) blockEnd = value.length
      const lines = value.slice(blockStart, blockEnd).split('\n')
      const indented = lines.map(line => INDENT + line).join('\n')
      const caretStart = start + INDENT.length
      const caretEnd = end + INDENT.length * lines.length
      // 只拦 Tab：不能让 Modal 的 trapTab 在同一事件里把焦点挪走
      e.preventDefault()
      e.stopPropagation()
      el.setSelectionRange(blockStart, blockEnd)
      const fallback = () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(el, value.slice(0, blockStart) + indented + value.slice(blockEnd))
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
      // execCommand 走原生编辑，保留撤销栈并触发 input，受控组件的 state 会同步更新
      try {
        if (!document.execCommand('insertText', false, indented)) fallback()
      } catch { fallback() }
      const restore = () => { try { el.setSelectionRange(caretStart, caretEnd) } catch { /* 元素已卸载 */ } }
      restore()
      window.setTimeout(restore, 0)
    }
    document.addEventListener('keydown', indentTab, true)
    return () => document.removeEventListener('keydown', indentTab, true)
  }, [])

  /* 总览页快捷入口：页面组件不接收导航 props，用同一套自定义事件把 id 交给 Shell。
     焦点清单会带归属过来，目标页在本次渲染后才挂载，因此留一份一次性参数并广播。 */
  useEffect(() => {
    const goto = (e: Event) => {
      const detail = (e as CustomEvent<string | { id: string; scope?: string }>).detail
      const id = typeof detail === 'string' ? detail : detail?.id
      if (typeof id !== 'string' || !tools.some(t => t.id === id && t.visible)) return
      setActive(id)
      const scope = typeof detail === 'object' ? detail.scope : ''
      if (scope === 'personal' || scope === 'work') {
        try { sessionStorage.setItem('wb.goto.scope', scope) } catch { /* 隐私模式忽略 */ }
        window.setTimeout(() => window.dispatchEvent(new CustomEvent('wb-set-scope', { detail: scope })), 0)
      }
    }
    window.addEventListener('wb-goto-tab', goto)
    return () => window.removeEventListener('wb-goto-tab', goto)
  }, [tools])

  /* 全局键位：捕获阶段，否则 ME 节点编辑框的 stopPropagation 会让 ⌘K 失效 */
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault(); e.stopPropagation(); setPalette(v => !v); return
      }
      if (mod && /^[1-9]$/.test(e.key)) {
        // 按可见 tab 的显示序号跳转：ord 可编辑、可能 >9 或重复，不能拿来当快捷键
        const vis = tools.filter(x => x.visible).sort((a, b) => a.ord - b.ord)
        const t = vis[Number(e.key) - 1]
        if (t) { e.preventDefault(); e.stopPropagation(); setActive(t.id) }
        return
      }
      // ⌘0 补上第 10 个可见 tab；再往后的页签用 ⌘⌥↑↓ 循环
      if (mod && e.key === '0') {
        const vis = tools.filter(x => x.visible).sort((a, b) => a.ord - b.ord)
        const t = vis[9]
        if (t) { e.preventDefault(); e.stopPropagation(); setActive(t.id) }
      }
      if (mod && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault(); e.stopPropagation()
        const vis = tools.filter(x => x.visible).sort((a, b) => a.ord - b.ord)
        if (!vis.length) return
        const i = vis.findIndex(x => x.id === active)
        const n = e.key === 'ArrowDown' ? (i + 1) % vis.length : (i - 1 + vis.length) % vis.length
        setActive(vis[n].id)
        return
      }
      if (e.key === 'Escape') {
        if ((document.activeElement as HTMLElement)?.id === 'input-box') return
        if (hasPopover()) return
        if (hasLayer()) { e.preventDefault(); e.stopPropagation(); closeTop(); return }
        window.dispatchEvent(new Event('wb-mm-unselect'))
      }
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [tools, active])

  /** 主题切换的唯一实现：手动点击与「开启特效自动切暗色」共用同一套视图过渡。 */
  const applyTheme = useCallback((next: string, origin?: { x: number; y: number }) => {
    safeStorage.set('wb.theme', next)
    const x = origin?.x ?? window.innerWidth / 2
    const y = origin?.y ?? window.innerHeight / 2
    const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const root = document.documentElement
    // 同文档视图过渡（Chrome 111+ / Safari 18+）；缺失或偏好减弱动态时退回原光晕
    const startVT = (document as unknown as {
      startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> }
    }).startViewTransition?.bind(document)
    if (startVT && !reduce) {
      const seq = ++themeSeq.current
      root.classList.add('wb-theme-revealing')
      // 状态与 DOM 必须只在这个回调里同步提交：旧快照在回调前拍、新快照在回调后拍。
      // 若在回调外 setState，React 会抢在旧快照拍摄前改掉 data-theme，两层就都成了新主题。
      // data-theme 的实际写入统一交给下方 useLayoutEffect（唯一入口），这里只同步提交 state，
      // 避免 flushSync 与 useLayoutEffect 两条路径分别改属性造成时序漂移。
      let vt
      try {
        vt = startVT(() => {
          flushSync(() => setTheme(next))
        })
      } catch {
        // startViewTransition 抛异常（如浏览器实现不完整）时回退到普通光晕分支
        root.classList.remove('wb-theme-revealing')
        setTheme(next)
        if (!reduce) setReveal({ x, y, r, key: ++revealSeq.current })
        return
      }
      vt.ready.then(() => {
        let anim: Animation | null = null
        try {
          anim = root.animate(
            { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
            { duration: 650, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', pseudoElement: '::view-transition-new(root)' }
          )
        } catch { /* 某些实现不接受 pseudoElement 选项 */ }
        // 伪元素动画没真正挂上就撤掉定制规则，交回浏览器默认交叉淡化，避免变成无动画硬切
        if (!anim || (anim.effect as KeyframeEffect | null)?.pseudoElement !== '::view-transition-new(root)') {
          anim?.cancel()
          root.classList.remove('wb-theme-revealing')
        }
      }).catch(() => { /* ready 被跳过（过渡被打断）时保持默认行为 */ })
      const done = () => { if (themeSeq.current === seq) root.classList.remove('wb-theme-revealing') }
      vt.finished.then(done, done)
      return
    }
    setTheme(next)
    if (!reduce) setReveal({ x, y, r, key: ++revealSeq.current })
  }, [])

  const toggleTheme = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    applyTheme(theme === 'light' ? 'dark' : 'light', {
      x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
    })
  }

  /** 开启特效时默认切暗色：只在「关 → 开」边沿触发；用户之后手动切回亮色不会被反复强制。
   *  放到下一帧执行，避免在 React effect 内直接跑 startViewTransition / flushSync 抢时序。 */
  useEffect(() => {
    const justEnabled = fx.enabled && !fxWasOn.current
    fxWasOn.current = fx.enabled
    if (!justEnabled || !fx.autoDark || theme !== 'light') return
    const rect = appRef.current?.querySelector<HTMLElement>('.fx-trigger')?.getBoundingClientRect()
    const origin = rect
      ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      : undefined
    const id = requestAnimationFrame(() => applyTheme('dark', origin))
    return () => cancelAnimationFrame(id)
  }, [fx.enabled, fx.autoDark, theme, applyTheme])

  const onTabKey = (e: React.KeyboardEvent, t: Tool) => {
    const i = visible.findIndex(x => x.id === t.id)
    let n = -1
    if (e.key === 'ArrowRight') n = (i + 1) % visible.length
    else if (e.key === 'ArrowLeft') n = (i - 1 + visible.length) % visible.length
    else if (e.key === 'Home') n = 0
    else if (e.key === 'End') n = visible.length - 1
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActive(t.id); return }
    else return
    e.preventDefault()
    appRef.current?.querySelector<HTMLElement>(`.tabs .tab[data-id="${visible[n].id}"]`)?.focus()
  }

  return (
    <div className={`app${entering ? ' is-entering' : ''}`} ref={appRef}>
      <WeatherFxHost />
      {showEnterVeil && <div className="app-enter" aria-hidden="true">
        <i className="app-enter-glow" />
        <i className="app-enter-valance" />
        <i className="app-enter-seam" />
      </div>}
      <a className="skip-link" href="#main-content">跳到主内容</a>
      <header className="brandbar">
        <img className="brand-mark" src={withBase('/favicon.svg')} alt="" aria-hidden="true" />
        <span className="brand-name">个人工作台</span>
        <div className="brand-actions">
          <button className="btn btn-sm" onClick={() => setPalette(true)}>⌘K 捕获</button>
          <button className="btn btn-sm theme-toggle" onClick={toggleTheme}
            aria-label="暗色模式" aria-pressed={theme === 'dark'} title="切换亮色 / 暗色主题">
            <span className="theme-toggle-ico" aria-hidden="true">
              <svg className="ico-sun" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                strokeWidth={1.4} strokeLinecap="round" focusable="false">
                <circle cx="8" cy="8" r="3.1" />
                <path d="M8 1.2v1.5M8 13.3v1.5M1.2 8h1.5M13.3 8h1.5M3.2 3.2l1.1 1.1M11.7 11.7l1.1 1.1M12.8 3.2l-1.1 1.1M4.3 11.7l-1.1 1.1" />
              </svg>
              <svg className="ico-moon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                strokeWidth={1.4} strokeLinejoin="round" focusable="false">
                <path d="M13.1 10.4A5.7 5.7 0 0 1 5.6 2.9a5.8 5.8 0 1 0 7.5 7.5Z" />
              </svg>
            </span>
            {theme === 'light' ? '暗色' : '亮色'}
          </button>
          <WeatherFxMenu />
          <button className="btn btn-sm" onClick={() => setManage(true)}>管理</button>
          <button className="btn btn-sm" onClick={() => setConfirmLogout(true)}>退出</button>
        </div>
      </header>

      <nav className="tabs" aria-label="工具页">
        {visible.map((t, i) => (
          <button key={t.id} data-id={t.id}
            className={`tab ${active === t.id ? 'active' : ''}`}
            aria-current={active === t.id ? 'page' : undefined}
            tabIndex={active === t.id ? 0 : -1}
            onClick={() => setActive(t.id)} onKeyDown={e => onTabKey(e, t)}>
            <span className="tab-num" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>{t.name}
          </button>
        ))}
        <button className="tab tab-add" tabIndex={0} aria-label="添加或管理工具" onClick={() => setManage(true)}>
          <span aria-hidden="true">＋</span>
        </button>
        <i className="caret" aria-hidden="true" />
      </nav>

      <main id="main-content" className="page-stack">
        {current && (
          <div className="page is-switched" key={current.view_type === 'canvas' ? 'canvas' : current.id}>
            <div className="page-head" data-folio={folio}>
              <h1 className="page-title">{current.display_name}</h1>
            </div>
            {current.view_type !== 'canvas' && React.createElement(VIEWS[current.view_type] || Dashboard)}
          </div>
        )}
        {/* keep-alive：脑图实例常驻，切页不销毁、不重建、不丢视口/选中/undo */}
        <div className={`page page-keepalive ${current?.view_type === 'canvas' ? 'is-active' : ''}`}>
          <Mindmaps />
        </div>
      </main>

      {palette && <CapturePalette onClose={() => setPalette(false)} onSaved={() => {
        window.dispatchEvent(new Event('wb-refresh')); toast('已捕获')
      }} />}
      {manage && <ManageTools onClose={() => setManage(false)} onChanged={load} />}
      {confirmLogout && <Confirm text="确认退出登录？" confirmText="确认退出" onCancel={() => setConfirmLogout(false)} onConfirm={async () => { await api.logout(); location.reload() }} />}
      {reveal && <div key={reveal.key} className="theme-reveal" aria-hidden="true"
        style={{ '--reveal-x': `${reveal.x}px`, '--reveal-y': `${reveal.y}px`, '--reveal-r': `${reveal.r}px` } as React.CSSProperties}
        onAnimationEnd={() => setReveal(null)} />}
      <WallpaperFab />
      {/* 计时引擎与到点横幅常驻：切到别的工具页也不会打断番茄钟 */}
      <PomodoroHost />
    </div>
  )
}

/** ⌘K 全局捕获面板（v3 §2：取消导航模式，↑↓ 只操作最近捕获） */
function CapturePalette({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [text, setText] = useState('')
  const [recent, setRecent] = useState<any[]>([])
  const [hl, setHl] = useState(-1)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(typeof document !== 'undefined' ? document.activeElement as HTMLElement : null)
  const { isTop } = useLayer(onClose, panelRef)

  useEffect(() => { api.list('ideas', { size: 3 }).then(r => setRecent(r.items)).catch(() => {}) }, [])

  useEffect(() => () => {
    const t = triggerRef.current
    if (t && document.contains(t)) { t.focus(); return }
    const fallback = document.querySelector<HTMLElement>('.mindmap-canvas')
      || document.querySelector<HTMLElement>('.tabs .tab.active')
    fallback?.focus()
  }, [])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    const n = el.value.length
    try { el.setSelectionRange(n, n) } catch { /* 忽略不支持的 input 类型 */ }
  }, [])

  const markDone = async (id: string) => {
    const before = recent
    setRecent(rs => rs.map(r => r.id === id ? { ...r, done_flag: '1' } : r))
    try {
      await api.patch(`ideas/${id}/done`, { done_flag: 1 })
      setHl(h => (h + 1 < recent.length ? h + 1 : -1))
      onSaved()
    } catch (e: any) {
      setRecent(before)
      setErr('标记失败：' + e.message)
    }
  }

  const submit = async (keepOpen = false) => {
    const raw = text.trim()
    if (!raw) return
    setBusy(true); setErr('')
    try {
      const isTodo = raw.startsWith('#待办')
      const isWork = raw.includes('#工作')
      const content = raw.replace(/#待办|#工作/g, '').trim()
      const scope = isWork ? 'work' : 'personal'
      // v4：灵感不再区分个人/工作，#工作 仅对待办生效
      if (isTodo) await api.create('todos', { title: content, status: 'todo', priority: '中', scope })
      else await api.create('ideas', { content, status: '待孵化', tags: '' })
      setText(''); setHl(-1); onSaved()
      if (!keepOpen) onClose()
      else inputRef.current?.focus()
    } catch (e: any) {
      setErr(e.message || '保存失败，请重试')
      inputRef.current?.focus()
    } finally { setBusy(false) }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (text.length > 0) return
      if (!recent.length) return
      e.preventDefault()
      setExpanded(true)
      setHl(h => {
        if (e.key === 'ArrowDown') return h < recent.length - 1 ? h + 1 : 0
        return h <= 0 ? -1 : h - 1
      })
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey) { void submit(true); return }
      if (hl >= 0 && text.length === 0) { void markDone(recent[hl].id); return }
      void submit(false)
    }
  }

  return (
    <div className={'modal-mask' + (isTop ? ' is-top' : '')}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={panelRef} className="modal palette" role="dialog" aria-modal="true" aria-label="快速捕获"
        onMouseDown={e => e.stopPropagation()}>
        <input ref={inputRef} className="input palette-input" autoFocus
          placeholder="写点什么，回车保存…" value={text}
          aria-describedby="palette-hint" aria-invalid={!!err}
          onChange={e => { setText(e.target.value); setHl(-1); setErr('') }}
          onKeyDown={onKeyDown} />
        <div className="palette-hint" id="palette-hint" role="status" aria-live="polite">
          <span className="chip">默认存灵感</span>
          {text.includes('#待办') && <span className="chip">#待办 存待办</span>}
          {text.includes('#工作') && <span className="chip">#工作 待办归工作</span>}
          <span className="chip">⇧↵ 保存并保留</span>
          <span className="chip">Esc 关闭</span>
          {text.length > 0 && <span className="chip">↑↓ 操作最近捕获</span>}
        </div>
        {err && <div className="palette-error" role="alert">{err}</div>}
        {recent.length > 0 && <div className="palette-recent">
          <div className="palette-recent-head" onClick={() => setExpanded(v => !v)}>
            最近捕获 {expanded ? '⌃' : '⌄'}
          </div>
          {expanded && recent.map((r, i) => <div key={r.id}
            className={`palette-recent-row ${hl === i ? 'is-hl' : ''}`}>
            <span className="idx" aria-hidden="true">{i + 1}</span>
            <span style={{ flex: 1, textDecoration: r.done_flag === '1' ? 'line-through' : undefined }}>
              {r.done_flag === '1' ? '已成文 · ' : ''}{r.content}
            </span>
            {r.done_flag !== '1' && <button className="btn btn-sm" onClick={() => markDone(r.id)}>标记完成</button>}
          </div>)}
        </div>}
        <div className="modal-foot">
          <button className="btn btn-primary" disabled={busy || !text.trim()}
            data-busy={busy ? '' : undefined} onClick={() => submit(false)}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ManageTools({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [tools, setTools] = useState<Tool[]>([])
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [motto, setMotto] = useState('')
  const [mottoSaved, setMottoSaved] = useState('')
  const [mottoBusy, setMottoBusy] = useState(false)
  const [bgMode, setBgMode] = useState(() => wallpaperMode())
  const [bgBusy, setBgBusy] = useState(false)
  const [clients, setClients] = useState<any[]>([])
  const [clientName, setClientName] = useState('')
  const [clientBusy, setClientBusy] = useState(false)
  const [showCustom, setShowCustom] = useState(false)
  const [customId, setCustomId] = useState('')
  const [customSecret, setCustomSecret] = useState('')
  const [issued, setIssued] = useState<any>(null)
  const [pendingDel, setPendingDel] = useState<string | null>(null)
  const loadTools = () => api.list<Tool>('tools', { size: 50 }).then(r => setTools(r.items))
  const loadClients = () => api.agentClients().then(setClients).catch(() => {})
  useEffect(() => {
    void loadTools()
    void loadClients()
    api.motto().then(r => { setMotto(r.value || ''); setMottoSaved(r.value || '') }).catch(() => {})
  }, [])

  /** 签发一对 clientId/clientSecret：secret 只在本次响应里出现，界面不做二次展示 */
  const addClient = async () => {
    if (clientBusy) return
    setClientBusy(true)
    try {
      const r = await api.createAgentClient({
        name: clientName.trim() || '未命名',
        ...(showCustom ? { client_id: customId.trim(), client_secret: customSecret } : {}),
      })
      setIssued(r.client)
      setClientName('')
      setCustomId(''); setCustomSecret(''); setShowCustom(false)
      await loadClients()
      toast('凭据已生成，请立即复制 clientSecret')
    } catch (e: any) { toast(e.message, 'error') }
    finally { setClientBusy(false) }
  }
  /** 行内二次确认：管理弹窗内不叠 Modal，避免 inert 屏蔽嵌套弹窗的交互 */
  const delClient = async (client: any) => {
    try {
      await api.deleteAgentClient(client.id)
      if (issued?.client_id === client.client_id) setIssued(null)
      setPendingDel(null)
      await loadClients()
      toast('凭据已删除')
    } catch (e: any) { toast(e.message, 'error') }
  }
  const agentEnv = issued
    ? `WORKBENCH_BASE_URL=${window.location.origin}${withBase('')}\nWORKBENCH_CLIENT_ID=${issued.client_id}\nWORKBENCH_CLIENT_SECRET=${issued.client_secret}`
    : ''

  /** 座右铭保存后派发 wb-refresh，总览无论当前是否挂载都能同步 */
  const saveMotto = async () => {
    if (mottoBusy || motto === mottoSaved) return
    setMottoBusy(true)
    try {
      const r = await api.saveMotto(motto)
      const value = r.value || ''
      setMotto(value); setMottoSaved(value)
      toast('座右铭已更新')
      window.dispatchEvent(new Event('wb-refresh'))
    } catch (e: any) { toast(e.message, 'error') }
    finally { setMottoBusy(false) }
  }

  /** 背景：换图 / 恢复默认 / 纯色切换，全部走 index.html 里同一套早初始化逻辑 */
  const changeBg = async () => {
    if (bgBusy) return
    setBgBusy(true)
    const ok = await refreshWallpaper()
    setBgBusy(false)
    if (ok) { setBgMode('wallpaper'); toast('已换一张壁纸') }
    else toast('换壁纸失败', 'error')
  }
  const useDefaultBg = () => {
    resetWallpaper(); setBgMode('wallpaper'); toast('已恢复默认壁纸')
  }
  const toggleBg = () => {
    const next = bgMode === 'solid' ? 'wallpaper' : 'solid'
    setWallpaperMode(next); setBgMode(next)
    toast(next === 'solid' ? '已切换为纯色背景' : '已恢复壁纸背景')
  }

  const toggle = async (t: Tool) => {
    try {
      await api.update('tools', t.id, { visible: t.visible ? 0 : 1 })
      setTools(ts => ts.map(x => x.id === t.id ? { ...x, visible: x.visible ? 0 : 1 } : x))
      onChanged()
    } catch (e: any) { toast(e.message, 'error') }
  }

  /** 失焦 / 回车即保存单个名称；空名称拒绝并回滚到服务端值 */
  const rename = async (t: Tool, field: 'name' | 'display_name', value: string) => {
    const next = value.trim()
    if (!next) { toast('名称不能为空', 'error'); await loadTools(); return }
    try {
      await api.update('tools', t.id, { [field]: next })
      setTools(ts => ts.map(x => x.id === t.id ? { ...x, [field]: next } : x))
      onChanged()
    } catch (e: any) { toast(e.message, 'error'); await loadTools() }
  }

  /** 提交全部工具 id（含隐藏项），后端单事务重写 ord */
  const dropTool = async (targetId: string) => {
    if (!dragId || dragId === targetId) return
    const ids = tools.map(t => t.id)
    const from = ids.indexOf(dragId), to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    ids.splice(to, 0, ids.splice(from, 1)[0])
    try {
      await api.reorderTools(ids)
      await loadTools(); onChanged(); toast('顺序已更新')
    } catch (e: any) { toast(e.message, 'error'); await loadTools() }
    finally { setDragId(null); setDragOver(null) }
  }

  const nameField = (t: Tool, field: 'name' | 'display_name', label: string, wide = false) => (
    <label className={`tool-manage-field ${wide ? 'is-wide' : ''}`}>
      <span>{label}</span>
      <input className="input" value={t[field] || ''}
        onChange={e => setTools(ts => ts.map(x => x.id === t.id ? { ...x, [field]: e.target.value } : x))}
        onFocus={e => { e.currentTarget.dataset.origin = e.currentTarget.value }}
        onBlur={e => {
          const v = e.target.value
          if (v.trim() !== (e.target.dataset.origin || '').trim()) void rename(t, field, v)
        }}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
    </label>
  )

  return (
    <Modal title="工作台管理" onClose={onClose}>
      <section className="tool-manage-section tool-manage-motto">
        <div className="tool-manage-section-head">
          <div>
            <h3>总览座右铭</h3>
            <p>每行一句，多句会轮播。</p>
          </div>
          <button type="button" className="btn btn-sm btn-primary"
            disabled={mottoBusy || motto === mottoSaved} onClick={() => void saveMotto()}>
            {mottoBusy ? '保存中…' : '保存'}
          </button>
        </div>
        <textarea className="textarea" rows={3} maxLength={240} value={motto}
          placeholder="把复杂的事做简单，把简单的事做久"
          onChange={e => setMotto(e.target.value)}
          onKeyDown={e => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void saveMotto() }
          }} />
        <div className="tool-manage-motto-foot">
          <span>最多 6 句 · ⌘/Ctrl Enter 保存</span>
          <span>{motto.length}/240{motto !== mottoSaved ? ' · 未保存' : ''}</span>
        </div>
      </section>
      <section className="tool-manage-section tool-manage-bg">
        <div className="tool-manage-section-head">
          <div>
            <h3>背景</h3>
            <p>换图只在本次浏览内保留。</p>
          </div>
          <span className={`tool-manage-section-badge${bgMode === 'solid' ? ' is-muted' : ''}`}>
            {bgMode === 'solid' ? '纯色' : '壁纸'}
          </span>
        </div>
        <div className="tool-manage-bg-actions">
          <button type="button" className="btn btn-sm btn-primary" disabled={bgBusy} onClick={() => void changeBg()}>
            {bgBusy ? '换图中…' : '换一张'}
          </button>
          <button type="button" className="btn btn-sm" onClick={useDefaultBg}>恢复默认</button>
          <button type="button" className="btn btn-sm" onClick={toggleBg}>
            {bgMode === 'solid' ? '用壁纸' : '用纯色'}
          </button>
        </div>
      </section>
      <section className="tool-manage-section tool-manage-agent">
        <div className="tool-manage-section-head">
          <div>
            <h3>Agent 访问</h3>
            <p>给 CodeBuddy / workbuddy 等 agent 签发 clientId / clientSecret，配置到它们的环境变量里。</p>
          </div>
          <span className={`tool-manage-section-badge${clients.length ? '' : ' is-muted'}`}>
            {clients.length} 个凭据
          </span>
        </div>
        <div className="agent-client-add">
          <input className="input" value={clientName} maxLength={60} placeholder="用途，如 workbuddy"
            onChange={e => setClientName(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void addClient() } }} />
          <button type="button" className="btn btn-sm btn-primary" disabled={clientBusy}
            onClick={() => void addClient()}>{clientBusy ? '生成中…' : '＋ 生成凭据'}</button>
          <button type="button" className="btn btn-sm" aria-expanded={showCustom}
            onClick={() => setShowCustom(v => !v)}>{showCustom ? '收起自定义' : '自定义'}</button>
        </div>
        {showCustom && <div className="agent-client-custom">
          <input className="input mono" value={customId} placeholder="clientId（留空自动生成）"
            onChange={e => setCustomId(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void addClient() } }} />
          <input className="input mono" value={customSecret} placeholder="clientSecret（留空自动生成，至少 16 位）"
            onChange={e => setCustomSecret(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void addClient() } }} />
        </div>}
        {issued && <div className="agent-issued" role="status">
          <div className="agent-issued-head">
            <strong>密钥只显示这一次</strong>
            <button type="button" className="btn btn-sm" onClick={() => setIssued(null)}>我已保存</button>
          </div>
          <div className="agent-issued-row"><span>clientId</span><code>{issued.client_id}</code>
            <CopyBtn text={issued.client_id} label="clientId" /></div>
          <div className="agent-issued-row"><span>clientSecret</span><code>{issued.client_secret}</code>
            <CopyBtn text={issued.client_secret} label="clientSecret" /></div>
          <div className="agent-issued-env">
            <span>环境变量（复制后写入 agent 运行环境）</span>
            <CopyBtn text={agentEnv} label="环境变量" />
          </div>
        </div>}
        <div className="agent-client-list">
          {clients.length === 0 && <p className="agent-client-empty">还没有凭据。生成一对后，把三个环境变量配置到 agent 一侧。</p>}
          {clients.map(c => (
            <div key={c.id} className="agent-client-row">
              <div className="agent-client-info">
                <span className="agent-client-name">{c.name}</span>
                <code className="mono">{c.client_id}</code>
                <span className="agent-client-meta">
                  {c.last_used_at ? `最近使用 ${String(c.last_used_at).slice(0, 10)}` : `${String(c.created_at || '').slice(0, 10)} 创建 · 未使用`}
                </span>
              </div>
              {pendingDel === c.id
                ? <span className="agent-client-confirm">
                    <span>删除后该 agent 立即失效</span>
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => void delClient(c)}>确认删除</button>
                    <button type="button" className="btn btn-sm" onClick={() => setPendingDel(null)}>取消</button>
                  </span>
                : <button type="button" className="btn btn-sm btn-danger" onClick={() => setPendingDel(c.id)}>删除</button>}
            </div>
          ))}
        </div>
        <p className="agent-client-hint">凭据等同于工作台登录态，删除后立即失效；不要写进仓库、日志或对话。</p>
      </section>
      <section className="tool-manage-section tool-manage-tools">
        <div className="tool-manage-section-head">
          <div>
            <h3>工具调整</h3>
            <p>拖动排序、修改精简名与页面展示名，或隐藏暂时不用的工具。</p>
          </div>
          <span className="tool-manage-section-badge is-muted">
            {tools.filter(t => t.visible).length} / {tools.length} 显示
          </span>
        </div>
        <div className="tool-manage-list">
          {tools.map(t => (
            <div key={t.id}
              className={`tool-manage-row ${dragId === t.id ? 'is-dragging' : ''} ${dragOver === t.id ? 'is-dragover' : ''}`}
              onDragOver={e => { if (dragId && dragId !== t.id) { e.preventDefault(); setDragOver(t.id) } }}
              onDragLeave={() => setDragOver(v => v === t.id ? null : v)}
              onDrop={e => { e.preventDefault(); void dropTool(t.id) }}>
              <span className="sort-handle tool-manage-handle" draggable title="按住拖动排序" aria-label="拖动排序"
                onDragStart={e => { e.stopPropagation(); setDragId(t.id) }}
                onDragEnd={() => { setDragId(null); setDragOver(null) }}>⠿</span>
              {nameField(t, 'name', '精简名')}
              {nameField(t, 'display_name', '页面展示名', true)}
              <button type="button" className="btn btn-sm" onClick={() => void toggle(t)}>{t.visible ? '隐藏' : '显示'}</button>
            </div>
          ))}
        </div>
      </section>
      <div className="modal-foot"><button className="btn btn-primary" onClick={onClose}>完成</button></div>
    </Modal>
  )
}

export default function App() {
  return <AuthGate>{entering => <Shell entering={entering} />}</AuthGate>
}
