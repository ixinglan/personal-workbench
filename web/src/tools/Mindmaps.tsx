import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import MindElixir from 'mind-elixir'
import type { MindElixirData, NodeObj, Theme, MainLineParams, SubLineParams } from 'mind-elixir'
import nodeMenu from '@mind-elixir/node-menu'
import { api } from '../api'
import { withBase } from '../base'
import { Modal, Field, Confirm, Pager, SideCard, Subtabs, toast, useLayer, Popover, usePagedList, usePersistedState, persistedValue, safeStorage } from '../components'
import { buildMindmapSvg, downloadPng, downloadSvg, svgToDataUrl } from '../mindmapSvg'
import type { MindmapSvg } from '../mindmapSvg'
import '../mindmap.css'

/* v4 快捷键分组表：工具栏「? 快捷键」面板与键位实现共用同一份数据 */
const SHORTCUTS: { group: string; items: [string, string][] }[] = [
  {
    group: '编辑节点', items: [
      ['Enter', '插入同级节点（下方）'],
      ['⇧ Enter', '插入父节点'],
      ['⌘ Enter / Insert', '插入子节点'],
      ['F2 / ⌘ E', '编辑节点文字'],
      ['Delete / Backspace', '删除选中节点'],
      ['Space', '折叠 / 展开子节点'],
      ['⌘ ↑ / ⌘ ↓', '上移 / 下移当前节点'],
      ['⌘ Z / ⌘ ⇧ Z', '撤销 / 重做'],
    ],
  },
  {
    group: '导航与视图', items: [
      ['↑ ↓ ← →', '在节点间移动选择'],
      ['Home', '选中根节点'],
      ['⌘ 0 / ⌘ )', '回到中心 / 适应画布'],
      ['⌘ + / ⌘ -', '放大 / 缩小'],
      ['⌘ ⇧ ↑ / ⌘ ⇧ ↓', '全部展开 / 全部折叠'],
      ['1 / 2 / 3 / 4', '布局：左 / 右 / 双侧 / 向下'],
      ['Tab', '焦点导航（保留，不拦截）'],
    ],
  },
  {
    group: '模式与文件', items: [
      ['F', '专注窗口（放大编辑，非全屏）'],
      ['⌘ /', '画布 / 大纲 切换'],
      ['?', '打开本快捷键面板'],
      ['⌘ S', '立即保存'],
      ['⌘ ⇧ E', '导出 Markdown'],
      ['⌘ ⇧ M', '新建脑图'],
      ['Esc', '退出专注 / 关闭面板 / 取消选中'],
    ],
  },
]

/* ==================================================================
   数据契约：legacy 树 {id,text,children} 始终是权威格式。
   后端 /api/export/mindmap/{id}/md 依赖 node.text + node.children，
   绝不把 ME 的 {nodeData:{...}} 回写覆盖 data_json。
   ME 专有字段只挂在节点的 me 上，不改名、不提升层级。
   ================================================================== */
interface Node { id: string; text: string; children?: Node[]; me?: Record<string, any> }
type Direction = 0 | 1 | 2 | 3
/** 布局分段控件、快捷键 1/2/3/4 与落库方向共用同一份定义 */
const DIRECTIONS: { value: Direction; label: string; key: string }[] = [
  { value: 0, label: '全部左侧', key: '1' },
  { value: 1, label: '全部右侧', key: '2' },
  { value: 2, label: '左右排列', key: '3' },
  { value: 3, label: '向下排列', key: '4' },
]
const clampDirection = (v: unknown): Direction =>
  v === 0 || v === 1 || v === 2 || v === 3 ? v : MindElixir.SIDE
/** node-menu 与 ME 自己写在 NodeObj 上的字段：不能丢，否则样式、标签、备注和
 *  双侧布局的一级分支左右归属在保存后全部蒸发。direction 单独映射为 me.side，
 *  避免与根节点 me.direction（整张画布的方向）撞名。 */
const ME_EXTRA_KEYS = [
  'expanded', 'branchColor', 'style', 'tags', 'icons',
  'hyperLink', 'note', 'memo', 'image', 'dangerouslySetInnerHTML',
] as const
const newId = () => Math.random().toString(36).slice(2, 9)
const sample = (): Node => ({
  id: newId(), text: '中心主题', children: [
    { id: newId(), text: '分支一', children: [{ id: newId(), text: '子节点' }] },
    { id: newId(), text: '分支二', children: [] },
  ],
})

function toME(tree: Node): MindElixirData {
  const conv = (n: Node): NodeObj => {
    const o: NodeObj = { id: n.id, topic: n.text }
    if (n.children?.length) o.children = n.children.map(conv)
    for (const k of ME_EXTRA_KEYS) {
      const v = n.me?.[k]
      if (v !== undefined) (o as any)[k] = v
    }
    if (n.me?.side === 0 || n.me?.side === 1) o.direction = n.me.side
    return o
  }
  const nodeData = conv(tree)
  ;(nodeData as any).root = true
  return { nodeData, direction: clampDirection(tree.me?.direction) }
}
function fromME(data: MindElixirData): Node {
  const conv = (n: NodeObj): Node => {
    const o: Node = { id: n.id, text: n.topic }
    if (n.children?.length) o.children = n.children.map(conv)
    const me: Record<string, any> = {}
    for (const k of ME_EXTRA_KEYS) {
      const v = (n as any)[k]
      if (v !== undefined) me[k] = v
    }
    if (n.direction === 0 || n.direction === 1) me.side = n.direction
    if (Object.keys(me).length) o.me = me
    return o
  }
  const root = conv(data.nodeData)
  // v4：把画布方向一并落库，避免切换布局后保存又退回默认双侧
  root.me = { ...(root.me || {}), direction: clampDirection(data.direction) }
  return root
}
/** 保存 / 大纲 / 导出统一从这里读画布。
 *  ME 的「专注某节点」是临时视图：它把 direction 改成 RIGHT 画子树，
 *  getData() 因此会给出临时的 1；直接落库会让下次打开整张图变成「全部右侧」。 */
function readTree(m: MindElixir): Node {
  const data = m.getData()
  data.direction = m.isFocusMode ? (m.tempDirection ?? m.direction) : m.direction
  return fromME(data)
}
/** 预览专用：空数据或脏数据返回 null，不回退示例树，避免误导。 */
function parsePreview(raw: string): Node | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw)
    if (o?.nodeData) return fromME(o as MindElixirData)
    if (o && typeof o.id === 'string' && typeof o.text === 'string') return o as Node
  } catch { /* 脏数据 */ }
  return null
}

/** 惰性迁移：兼容 legacy / ME 两种历史格式；空内容或解析失败不覆盖原数据 */
function parseAny(raw: string): Node {
  try {
    const o = JSON.parse(raw || '')
    if (o?.nodeData) return fromME(o as MindElixirData)
    if (o && typeof o.id === 'string' && typeof o.text === 'string') return o as Node
  } catch { /* 空内容 / 脏数据：用示例树展示，但不立刻写库 */ }
  return sample()
}

/* ---------- 折页线：纯 H/V/L 折角，零贝塞尔、零 Q/C ---------- */
function foldMain(p: MainLineParams): string {
  const { pT, pL, pW, pH, cT, cL, cW, cH, direction } = p
  if (direction === 'down') {
    const sx = pL + pW / 2, sy = pT + pH, ex = cL + cW / 2, ey = cT
    const my = sy + Math.max(8, (ey - sy) / 2)
    return `M ${sx} ${sy} V ${my} H ${ex} V ${ey}`
  }
  const y0 = pT + pH / 2, y1 = cT + cH / 2
  if (Math.abs(y1 - y0) < 20) return direction === 'lhs'
    ? `M ${pL} ${y0} H ${cL + cW}`
    : `M ${pL + pW} ${y0} H ${cL}`
  const d = y1 > y0 ? 10 : -10
  if (direction === 'lhs') {
    const sx = pL, k = sx - 12, ex = cL + cW
    return `M ${sx} ${y0} H ${k} L ${k - 10} ${y0 + d} V ${y1 - d} L ${k} ${y1} H ${ex}`
  }
  const sx = pL + pW, k = sx + 12, ex = cL
  return `M ${sx} ${y0} H ${k} L ${k + 10} ${y0 + d} V ${y1 - d} L ${k} ${y1} H ${ex}`
}
function foldSub(this: any, p: SubLineParams): string {
  const { pT, pL, pW, pH, cT, cL, cW, cH, direction, isFirst } = p
  const gap = parseInt(this?.container?.style?.getPropertyValue('--node-gap-x')) || 30
  if (direction === 'down') {
    const sx = pL + pW / 2, sy = pT + pH, ex = cL + cW / 2
    return `M ${sx} ${sy} V ${sy + 10} H ${ex} V ${cT}`
  }
  const sy = isFirst ? pT + pH / 2 : pT + pH, ey = cT + cH
  if (direction === 'lhs') {
    const sx = pL, k = sx - gap / 2, ex = cL + gap
    return `M ${sx} ${sy} H ${k} V ${ey} H ${ex}`
  }
  const sx = pL + pW, k = sx + gap / 2, ex = cL + cW - gap
  return `M ${sx} ${sy} H ${k} V ${ey} H ${ex}`
}

/* 颜色键用 var(--token) → 主题零重建联动；几何/尺寸键必须是具体 px，
   因为 ME 的 generateSubBranch 会 parseInt() 读内联值，var() 会得到 NaN。 */
const THEME: Theme = {
  name: 'Living Proof', type: 'light',
  palette: ['#6B7412', '#2F6A5E', '#9A4F22', '#4B5159'],
  cssVar: {
    '--node-gap-x': '30px', '--node-gap-y': '10px',
    '--main-gap-x': '65px', '--main-gap-y': '45px',
    '--root-radius': '2px', '--main-radius': '2px',
    '--root-color': 'var(--color-bg)', '--root-bgcolor': 'var(--color-accent)',
    '--root-border-color': 'var(--color-accent)',
    '--main-border': '2px solid var(--color-accent)',
    '--main-color': 'var(--color-text)', '--main-bgcolor': 'var(--color-surface)',
    '--main-bgcolor-transparent': 'var(--color-surface)',
    '--topic-padding': '6px', '--color': 'var(--color-text)',
    '--bgcolor': 'var(--color-bg)', '--selected': 'var(--color-accent)',
    '--accent-color': 'var(--color-accent)', '--panel-color': 'var(--color-text)',
    '--panel-bgcolor': 'var(--color-surface)',
    '--panel-border-color': 'var(--color-border-strong)', '--map-padding': '50px 80px',
  },
  generateMainBranch: foldMain,
  generateSubBranch: foldSub,
}

type SaveState = 'idle' | 'saving' | 'saved' | 'error'
const hhmm = () => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

/* ---------- 大纲（阅读模式） ----------
   去色块化：颜色只落在导轨 / 圆点 / 序号，文字始终用 --color-text。
   一级分支按兄弟序号取画布同源的 4 个分支色，节点自带 branchColor 优先。 */
const BRANCH_VARS = [
  'var(--mm-branch-1)', 'var(--mm-branch-2)',
  'var(--mm-branch-3)', 'var(--mm-branch-4)',
] as const
/** ME 的 branchColor 只接受安全的 hex / rgb 字面量，避免把任意字符串写进 CSS 变量。 */
const isSafeColor = (v: unknown): v is string =>
  typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$|^rgb\([\d\s,%.]+\)$/.test(v)

function OutlineView({ tree, onPick, selected }: { tree: Node; onPick: (id: string) => void; selected: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  // 画布里被折叠的节点，切到大纲时保持折叠
  const initialCollapsed = useMemo(() => {
    const s = new Set<string>()
    const visit = (n: Node) => {
      if (n.me?.expanded === false && n.children?.length) s.add(n.id)
      n.children?.forEach(visit)
    }
    visit(tree)
    return s
  }, [tree])
  const [collapsed, setCollapsed] = useState<Set<string>>(initialCollapsed)
  useEffect(() => setCollapsed(initialCollapsed), [initialCollapsed])

  // roving tabindex：整棵树只有一个节点进 Tab 序列，其余靠方向键移动
  const [activeId, setActiveId] = useState(() => selected || tree.id)
  useEffect(() => { if (selected) setActiveId(selected) }, [selected])

  /** 可见节点扁平表（按渲染顺序）+ 父节点索引，键盘导航共用这一份，避免两条路径漂移 */
  const { visible, parentOf } = useMemo(() => {
    const flat: Node[] = []
    const parents = new Map<string, string>()
    const visit = (n: Node, parent?: string) => {
      flat.push(n)
      if (parent) parents.set(n.id, parent)
      if (!collapsed.has(n.id)) n.children?.forEach(c => visit(c, n.id))
    }
    visit(tree)
    return { visible: flat, parentOf: parents }
  }, [tree, collapsed])

  const toggle = (id: string) => setCollapsed(s => {
    const next = new Set(s)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const focusNode = (id: string) => {
    setActiveId(id)
    requestAnimationFrame(() => {
      const el = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-node-id]') || [])
        .find(x => x.dataset.nodeId === id)
      el?.focus()
    })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, n: Node) => {
    const hasChildren = !!n.children?.length
    const i = visible.findIndex(x => x.id === n.id)
    let next: string | undefined
    switch (e.key) {
      case 'ArrowDown': next = visible[Math.min(i + 1, visible.length - 1)]?.id; break
      case 'ArrowUp': next = visible[Math.max(i - 1, 0)]?.id; break
      case 'Home': next = visible[0]?.id; break
      case 'End': next = visible[visible.length - 1]?.id; break
      case 'ArrowRight':
        if (hasChildren && collapsed.has(n.id)) toggle(n.id)
        else if (hasChildren) next = n.children![0].id
        break
      case 'ArrowLeft':
        if (hasChildren && !collapsed.has(n.id)) toggle(n.id)
        else { const p = parentOf.get(n.id); if (p) next = p }
        break
      case 'Enter': onPick(n.id); break
      case ' ': if (hasChildren) toggle(n.id); break
      default: return
    }
    // treeitem 是嵌套的：不阻止冒泡会让父节点把同一按键再处理一遍
    // （Enter 会把选中覆盖成根、← 会把整棵树折叠）
    e.preventDefault()
    e.stopPropagation()
    if (next) focusNode(next)
  }

  const walk = (n: Node, depth: number, branch: number, sibling: number): React.ReactNode => {
    const hasChildren = !!n.children?.length
    const open = !collapsed.has(n.id)
    const custom = isSafeColor(n.me?.branchColor) ? n.me.branchColor : null
    const branchVar = depth === 0 ? 'var(--color-accent)' : BRANCH_VARS[branch % 4]
    // 层级越深、兄弟越靠后越晚出现；封顶 420ms，长树也不会等太久
    const delay = Math.min(depth * 55 + sibling * 35, 420)
    return (
      <div key={n.id} role="treeitem" data-node-id={n.id} data-depth={Math.min(depth, 3)}
        aria-selected={selected === n.id} aria-expanded={hasChildren ? open : undefined}
        tabIndex={activeId === n.id ? 0 : -1}
        className="mm-outline-item"
        style={{ '--mm-branch': custom || branchVar, '--mm-delay': `${delay}ms` } as React.CSSProperties}
        onKeyDown={e => onKeyDown(e, n)}
        onClick={e => {
          if ((e.target as HTMLElement).closest('.mm-outline-chevron')) return
          e.stopPropagation()   // 否则祖先 treeitem 会用根节点覆盖本次选中
          onPick(n.id)
          e.currentTarget.focus()
        }}>
        <div className="mm-node">
          {hasChildren ? (
            <button type="button" className="mm-outline-chevron" aria-label={open ? '折叠' : '展开'}
              aria-expanded={open} onClick={e => { e.stopPropagation(); toggle(n.id) }}>
              <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6"
                  strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          ) : <span className="mm-outline-chevron is-empty" aria-hidden="true" />}
          {depth === 1
            // 画布一级分支用 A/B/C/D 标记，大纲沿用同一套字母与 4 色循环
            ? <span className="mm-outline-num" aria-hidden="true">{String.fromCharCode(65 + branch % 4)}</span>
            : depth > 1 ? <span className="mm-outline-dot" aria-hidden="true" /> : null}
          <span className="mm-outline-text">{n.text}</span>
          {depth === 0 && <span className="mm-outline-root-badge">ROOT</span>}
          {hasChildren && <span className="mm-outline-count" aria-hidden="true">{n.children!.length}</span>}
        </div>
        {hasChildren && open && <div role="group" className="mm-children">
          {n.children!.map((c, ci) => walk(c, depth + 1, depth === 0 ? ci : branch, ci))}
        </div>}
      </div>
    )
  }

  return <div className="mm-outline" role="tree" aria-label="脑图大纲" ref={rootRef}>{walk(tree, 0, 0, 0)}</div>
}

/** 脑图导出：MD 走后端；PNG / SVG 用与编辑器同布局的静态矢量图。 */
function MindmapExportMenu({
  map, label = '导出', getTree, onBefore, size = 'sm',
}: {
  map: any
  label?: string
  getTree?: () => Node | null
  onBefore?: () => Promise<void> | void
  /** 列表卡片用小按钮；弹窗底部操作栏用常规按钮，避免与相邻按钮尺寸不齐 */
  size?: 'sm' | 'md'
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const run = async (fmt: 'md' | 'png' | 'svg') => {
    setOpen(false)
    try {
      if (onBefore) await onBefore()
      if (fmt === 'md') {
        await api.exportMindmap(map.id)
        toast('已导出 MD')
        return
      }
      const tree = getTree?.() ?? parsePreview(map.data_json || '')
      if (!tree) { toast('暂无可导出的脑图内容', 'error'); return }
      const result = buildMindmapSvg(tree)
      if (fmt === 'svg') downloadSvg(result, map.title || 'mindmap')
      else await downloadPng(result, map.title || 'mindmap')
      toast(`已导出 ${fmt.toUpperCase()}`)
    } catch (e: any) { toast(e.message, 'error') }
  }
  return (
    <div className="export-pop" ref={ref}>
      <button type="button" className={size === 'sm' ? 'btn btn-sm' : 'btn'}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}>{label}</button>
      {open && (
        <Popover anchorRef={ref} onClose={() => setOpen(false)} className="sel-menu" align="right" minWidth={92} role="menu">
          <button type="button" className="sel-item" onClick={() => void run('md')}>MD</button>
          <button type="button" className="sel-item" onClick={() => void run('png')}>PNG</button>
          <button type="button" className="sel-item" onClick={() => void run('svg')}>SVG</button>
        </Popover>
      )}
    </div>
  )
}

/* ---------- 只读预览舞台：与全局图片查看器同一套缩放语言 ----------
   滚轮 / 按钮 / 键盘都以「指针下的内容不动」为锚点缩放；单击图片在「适应」
   与放大态间切换，放大后拖拽平移、触屏可捏合，工具栏按钮只作辅助与可发现性。 */
const PREVIEW_MIN = 0.2
const PREVIEW_MAX = 3

function MindmapPreview({ result, title }: { result: MindmapSvg; title: string }) {
  const stageRef = useRef<HTMLDivElement>(null)
  // 原生 wheel / pointer 监听都读 ref，避免闭包拿到过期的缩放值与位移
  const view = useRef({ scale: 1, x: 0, y: 0 })
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const fitScale = useRef(1)
  const userZoomed = useRef(false)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const dragStart = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const pinchStart = useRef<{ dist: number; scale: number } | null>(null)
  const moved = useRef(false)
  const downOnImage = useRef(false)
  const lastClick = useRef(0)

  const applyView = (s: number, x: number, y: number) => {
    const next = Math.max(PREVIEW_MIN, Math.min(PREVIEW_MAX, s))
    const stage = stageRef.current
    let pos = { x, y }
    if (stage) {
      // 图片小于视口时锁在中心，放大后不允许被拖出视口边界
      const maxX = Math.max(0, (result.width * next - stage.clientWidth) / 2)
      const maxY = Math.max(0, (result.height * next - stage.clientHeight) / 2)
      pos = { x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) }
    }
    view.current = { scale: next, ...pos }
    setScale(next); setOffset(pos)
  }
  const syncFitScale = () => {
    const el = stageRef.current
    if (!el) return 1
    return Math.max(PREVIEW_MIN, Math.min(1,
      (el.clientWidth - 40) / result.width, (el.clientHeight - 40) / result.height))
  }
  const fit = () => {
    const s = syncFitScale()
    fitScale.current = s
    userZoomed.current = false
    applyView(s, 0, 0)
  }
  const reclamp = () => {
    fitScale.current = syncFitScale()
    const { scale: s, x, y } = view.current
    applyView(s, x, y)
  }
  const zoomAt = (factor: number, px = 0, py = 0) => {
    const { scale: s, x, y } = view.current
    const next = Math.max(PREVIEW_MIN, Math.min(PREVIEW_MAX, s * factor))
    const ratio = next / s
    // 已在缩放边界时继续滚轮不应把「自动适应」状态锁住
    if (next !== s) userZoomed.current = true
    // 以指针 / 视口中心为锚点：缩放后该位置的内容仍停在原处
    applyView(next, px - (px - x) * ratio, py - (py - y) * ratio)
  }
  const toOriginal = () => { userZoomed.current = true; applyView(1, 0, 0) }
  const anchor = (clientX: number, clientY: number) => {
    const r = stageRef.current!.getBoundingClientRect()
    return { px: clientX - r.left - r.width / 2, py: clientY - r.top - r.height / 2 }
  }
  // 监听只注册一次：通过 api 拿当前 render 的处理函数，result / 容器尺寸变化都不失效
  const api = useRef({ fit, reclamp, zoomAt, toOriginal })
  api.current = { fit, reclamp, zoomAt, toOriginal }

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    // React 的 onWheel 在根节点是 passive 的，必须用原生监听才能 preventDefault
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const dy = e.deltaMode === 1 ? e.deltaY * 16
        : e.deltaMode === 2 ? e.deltaY * el.clientHeight : e.deltaY
      const { px, py } = anchor(e.clientX, e.clientY)
      api.current.zoomAt(Math.exp(-dy * 0.0015), px, py)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return
      const t = e.target as HTMLElement | null
      if (t?.closest?.('input, textarea, select, [contenteditable]')) return
      if (e.key === '+' || e.key === '=') { e.preventDefault(); api.current.zoomAt(1.2) }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); api.current.zoomAt(1 / 1.2) }
      else if (e.key === '0') { e.preventDefault(); api.current.fit() }
      else if (e.key === '1') { e.preventDefault(); api.current.toOriginal() }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('keydown', onKey)
    api.current.fit()
    const ro = new ResizeObserver(() => { userZoomed.current ? api.current.reclamp() : api.current.fit() })
    ro.observe(el)
    return () => {
      el.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKey)
      ro.disconnect()
    }
  }, [])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    moved.current = false
    // 指针捕获会把 click 派发到舞台而不是图片，必须自己记下按下时是否在图片上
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
    if (dragStart.current) {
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
  const onStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const onImage = downOnImage.current
    downOnImage.current = false
    if (moved.current) { moved.current = false; return }
    // 双击的第二下 click 不重复切换，等效于一次单击放大
    const now = Date.now()
    if (now - lastClick.current < 280) return
    lastClick.current = now
    if (!onImage) return
    const { px, py } = anchor(e.clientX, e.clientY)
    const s = view.current.scale
    // 已放大（含滚轮放大）→ 回适应；否则以点击点为锚点放大到 1:1 或适应态的两倍
    if (s > fitScale.current * 1.02) fit()
    else zoomAt(Math.min(PREVIEW_MAX, Math.max(1, fitScale.current * 2)) / s, px, py)
  }
  const zoomed = scale > fitScale.current * 1.02

  return <>
    <div className="mm-preview-bar">
      <button type="button" className="btn btn-sm" onClick={() => zoomAt(1 / 1.2)}
        disabled={scale <= PREVIEW_MIN + 0.001} aria-label="缩小" title="缩小（－ / 滚轮下滚）">－</button>
      <span className="mm-zoom-value" aria-live="polite">{Math.round(scale * 100)}%</span>
      <button type="button" className="btn btn-sm" onClick={() => zoomAt(1.2)}
        disabled={scale >= PREVIEW_MAX - 0.001} aria-label="放大" title="放大（＋ / 滚轮上滚）">＋</button>
      <button type="button" className="btn btn-sm" onClick={fit} title="适应窗口（0）">适应</button>
      <button type="button" className="btn btn-sm" onClick={toOriginal} title="原始尺寸（1）">1:1</button>
      <span className="paste-hint">滚轮缩放 · 单击图片放大 / 还原 · 拖动平移</span>
    </div>
    <div className="mm-preview">
      <div ref={stageRef}
        className={`mm-preview-stage${zoomed ? ' is-zoomed' : ''}${dragging ? ' is-dragging' : ''}`}
        onClick={onStageClick} onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <img className="mm-preview-svg" src={svgToDataUrl(result.svg)} alt={`${title} 脑图预览`}
          draggable={false} onLoad={() => setReady(true)} onError={() => setFailed(true)}
          style={{
            width: result.width, visibility: ready && !failed ? 'visible' : 'hidden',
            transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }} />
        {failed && <div className="mm-preview-status">预览加载失败</div>}
      </div>
    </div>
  </>
}

/* ---------- 自研小地图：160×110，节点缩略 + 视口框 + 点击定位 ---------- */
function MiniMap({ mind, rev }: { mind: MindElixir | null; rev: number }) {
  const [boxes, setBoxes] = useState<{ id: string; x: number; y: number; w: number; h: number }[]>([])
  const [frame, setFrame] = useState({ x: 0, y: 0, w: 160, h: 110, k: 1, minX: 0, minY: 0 })
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    if (!mind || collapsed) return
    const t = window.setTimeout(() => {
      const mapCanvas = mind.map?.querySelector<HTMLElement>('.map-canvas')
      const tpcEls = Array.from(mind.nodes?.querySelectorAll<HTMLElement>('.me-tpc') || [])
      if (!mapCanvas || !tpcEls.length) return
      const scale = mind.scaleVal || 1
      const base = mapCanvas.getBoundingClientRect()
      const cr = mind.container.getBoundingClientRect()
      const raw = tpcEls.map(el => {
        const r = el.getBoundingClientRect()
        return { id: (el as any).nodeObj?.id || '', x: (r.left - base.left) / scale, y: (r.top - base.top) / scale, w: r.width / scale, h: r.height / scale }
      })
      const minX = Math.min(...raw.map(r => r.x)), minY = Math.min(...raw.map(r => r.y))
      const maxX = Math.max(...raw.map(r => r.x + r.w)), maxY = Math.max(...raw.map(r => r.y + r.h))
      const k = Math.min(150 / Math.max(maxX - minX, 1), 100 / Math.max(maxY - minY, 1))
      const ox = (160 - (maxX - minX) * k) / 2, oy = (110 - (maxY - minY) * k) / 2
      setBoxes(raw.map(r => ({ id: r.id, x: (r.x - minX) * k + ox, y: (r.y - minY) * k + oy, w: Math.max(2, r.w * k), h: Math.max(2, r.h * k) })))
      setFrame({
        x: ((cr.left - base.left) / scale - minX) * k + ox,
        y: ((cr.top - base.top) / scale - minY) * k + oy,
        w: cr.width / scale * k, h: cr.height / scale * k, k, minX, minY,
      })
    }, 60)
    return () => window.clearTimeout(t)
  }, [mind, rev, collapsed])

  const pick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!mind) return
    const r = e.currentTarget.getBoundingClientRect()
    const px = (e.clientX - r.left) / r.width * 160
    const py = (e.clientY - r.top) / r.height * 110
    let best: { id: string; d: number } | null = null
    for (const b of boxes) {
      const d = Math.abs(b.x + b.w / 2 - px) + Math.abs(b.y + b.h / 2 - py)
      if (!best || d < best.d) best = { id: b.id, d }
    }
    if (!best?.id) return
    try { mind.scrollIntoView(mind.findEle(best.id), true) } catch { /* 节点已折叠时忽略 */ }
  }

  return <div className="mm-minimap">
    <button className="mm-minimap-toggle" onClick={() => setCollapsed(v => !v)} aria-label={collapsed ? '展开小地图' : '收起小地图'}>▣</button>
    {!collapsed && <svg viewBox="0 0 160 110" role="img" aria-label="脑图小地图，点击节点可定位" onClick={pick}>
      {boxes.map(b => <rect key={b.id} x={b.x} y={b.y} width={b.w} height={b.h} className="mm-mini-node" />)}
      <rect x={frame.x} y={frame.y} width={frame.w} height={frame.h} className="mm-mini-view" />
    </svg>}
  </div>
}

/** 输入类焦点：ME 的 #input-box 是 contenteditable="plaintext-only"，
 *  只判断 [contenteditable="true"] 或 input 会漏掉它和 node-menu 的 textarea。 */
function isTypingTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null
  return !!el?.closest?.('#input-box, input, textarea, select, [contenteditable], .node-menu, .context-menu')
}

/** 专注窗口注册进全局浮层栈：Esc 由 App 统一 closeTop 关闭，
 *  且不与 Modal / 捕获面板的 Esc 顺序打架；切 tab 时由组件自行退栈。 */
function FocusEscLayer({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayer(onClose, ref)
  return null
}

/* ==================================================================
   主组件
   ================================================================== */
export function Mindmaps() {
  const [current, setCurrent] = useState<any>(null)
  const [titleEdit, setTitleEdit] = useState('')
  const [q, setQ] = usePersistedState('wb.ui.v1.mindmaps.q', '', persistedValue.text())
  const [mode, setMode] = useState<string>(() => safeStorage.get('wb.mm.mode') || (window.innerWidth <= 600 ? 'outline' : 'canvas'))
  const [outline, setOutline] = useState<Node>(sample())
  // 每次切到大纲换一个 key：让错峰入场重新播放，折叠态也从画布的 expanded 重新初始化
  const [outlineRev, setOutlineRev] = useState(0)
  const [selected, setSelected] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [savedAt, setSavedAt] = useState('')
  const [scale, setScale] = useState(1)
  const [rev, setRev] = useState(0)
  const [confirmDel, setConfirmDel] = useState<{ map?: any; node?: string } | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null)
  const [focused, setFocused] = useState(false)   // v4 专注窗口（放大但非全屏）
  const [showHelp, setShowHelp] = useState(false) // v4 快捷键帮助
  const [direction, setDirection] = useState<Direction>(MindElixir.SIDE)

  const mountRef = useRef<HTMLDivElement>(null)
  const mindRef = useRef<MindElixir | null>(null)
  const currentRef = useRef<any>(null)
  const modeRef = useRef(mode)
  const titleRef = useRef('')
  const dirtyRef = useRef(false)
  const timerRef = useRef<number | undefined>(undefined)
  const seqRef = useRef(0)
  const editSeqRef = useRef(0)
  const initializedRef = useRef(false)

  currentRef.current = current
  modeRef.current = mode
  titleRef.current = titleEdit

  const { items: maps, page, slice, pagerProps, loaded, meta, reload } = usePagedList('mindmaps',
    { q }, 'wb.ui.v1.mindmaps', [q])
  // 从脑图详情返回列表时刷新标题；列表按创建时间排序，编辑不再触发重排
  const wasEditingRef = useRef(false)
  useEffect(() => {
    if (current) { wasEditingRef.current = true; return }
    if (wasEditingRef.current) { wasEditingRef.current = false; reload() }
  }, [current, reload])

  const bump = useCallback(() => setRev(v => v + 1), [])

  /* ---------- 保存：800ms 防抖 + seq 防旧响应覆盖 ----------
     返回是否可安全离开当前脑图：切换/返回前 await，保存失败就留在原图，
     避免旧画布数据被写进下一张图、或带着未落库的编辑直接离开。 */
  const flush = useCallback(async (): Promise<boolean> => {
    window.clearTimeout(timerRef.current)
    const m = mindRef.current, c = currentRef.current
    if (!m || !c || !dirtyRef.current) return true
    const seq = ++seqRef.current
    const editSeq = editSeqRef.current
    const legacy = readTree(m)
    const payload = { title: titleRef.current, data_json: JSON.stringify(legacy) }
    setSaveState('saving')
    try {
      await api.update('mindmaps', c.id, payload)
      if (seq !== seqRef.current) return true
      // 保存期间又产生新编辑时保留脏标记，交给下一次防抖保存
      if (editSeq === editSeqRef.current) dirtyRef.current = false
      setSaveState('saved'); setSavedAt(hhmm())
      reload()
      return true
    } catch (e: any) {
      if (seq === seqRef.current) { setSaveState('error'); toast('保存失败：' + e.message, 'error') }
      return false
    }
  }, [])
  const schedule = useCallback(() => {
    editSeqRef.current++
    dirtyRef.current = true
    setSaveState('saving')
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => void flush(), 800)
  }, [flush])
  /** keepalive 兜底：页面隐藏 / 关闭时用原生 fetch keepalive。
   *  复用 seq 计数：递增后使任何挂起的 flush 旧响应失效，杜绝竞态覆盖；
   *  同时清除防抖定时器，避免 keepalive 已落库后 800ms 的旧 flush 再写一次。 */
  const flushKeepalive = useCallback(() => {
    const m = mindRef.current, c = currentRef.current
    if (!m || !c || !dirtyRef.current) return
    window.clearTimeout(timerRef.current)
    const seq = ++seqRef.current
    dirtyRef.current = false
    try {
      fetch(withBase(`/api/data/mindmaps/${c.id}`), {
        method: 'PUT', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: titleRef.current, data_json: JSON.stringify(readTree(m)) }),
        keepalive: true,
      }).then(res => {
        if (!res.ok) dirtyRef.current = true
      }, () => { dirtyRef.current = true })
    } catch {
      // 卸载期异常：恢复脏标记，避免静默丢数据
      dirtyRef.current = true
    }
  }, [])
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flushKeepalive() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('beforeunload', flushKeepalive)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('beforeunload', flushKeepalive)
    }
  }, [flushKeepalive])

  /* ---------- 实例生命周期：只在「打开另一张图」时重建 ---------- */
  useEffect(() => {
    if (!current) { mindRef.current = null; initializedRef.current = false; return }
    const el = mountRef.current
    if (!el) return
    const tree = parseAny(current.data_json || '')
    const initialDirection = clampDirection(tree.me?.direction)
    let mind: MindElixir
    try {
      mind = new MindElixir({
        el, direction: initialDirection, theme: THEME,
        keypress: false,          // 禁用默认键位：默认 onkeydown 连 Tab 焦点导航都吞
        allowUndo: true, editable: true, contextMenu: true, toolBar: true,
        alignment: 'root', scaleMin: .3, scaleMax: 2,
        newTopicName: '新节点',
      })
    } catch (e: any) { toast('脑图画布初始化失败：' + e.message, 'error'); return }
    mindRef.current = mind
    mind.install(nodeMenu)
    mind.bus.addListener('operation', () => { schedule(); bump() })
    mind.bus.addListener('scale', (s: number) => { setScale(s); bump() })
    mind.bus.addListener('linkDiv', () => bump())
    // 内置工具栏 / 快捷键 / 任何间接调用 initLeft|initRight|initSide|initDown
    // 都只发 changeDirection，不发 operation。漏听这个事件正是「布局切了却不保存」的根因。
    mind.bus.addListener('changeDirection', () => {
      if (mind.isFocusMode) return // 专注某节点是临时视图，不是文档布局变更
      setDirection(clampDirection(mind.direction))
      schedule()
      bump()
    })
    mind.bus.addListener('selectNodes', (nodes: any[]) => {
      // 大纲里选中由树自己管：点节点调 selectNode 同步画布即可，
      // 但画布回写的 id 不能反过来覆盖大纲的选中态（否则会跳回根节点）
      if (modeRef.current !== 'outline' && nodes?.[0]) setSelected(nodes[0].id)
      bump()
    })
    mind.init(toME(tree))
      .catch((e: any) => toast('脑图数据加载失败：' + (e?.message || e), 'error'))
    initializedRef.current = true
    setDirection(initialDirection)
    setSaveState('idle'); dirtyRef.current = false
    setRev(v => v + 1)

    return () => {
      window.clearTimeout(timerRef.current)
      // 切换前已在 openMap/back 中 await flush；此处再读 currentRef 会指向下一张图，
      // 把旧画布数据写进新图。卸载兜底统一交给 beforeunload/visibilitychange 的 keepalive。
      try { mind.destroy() } catch { /* 已卸载 */ }
      if (mindRef.current === mind) mindRef.current = null
      initializedRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id])

  /* Esc（无覆盖层时）取消选中；切 tab 时自动退出专注，避免浮层残留 */
  useEffect(() => {
    const onUnselect = () => { try { mindRef.current?.clearSelection(); setSelected('') } catch { /* noop */ } }
    const onExitFocus = () => setFocused(false)
    window.addEventListener('wb-mm-unselect', onUnselect)
    window.addEventListener('wb-mm-exit-focus', onExitFocus)
    return () => {
      window.removeEventListener('wb-mm-unselect', onUnselect)
      window.removeEventListener('wb-mm-exit-focus', onExitFocus)
    }
  }, [])

  /* 专注窗口：CSS 尺寸变化后 ME 不会自动重排，手动 toCenter + 小地图重算。
     关键：DOM 不移动、实例不重建，视口 / 选中 / undo 历史全部保留。 */
  const toggleFocus = useCallback(() => setFocused(v => !v), [])
  /** 布局切换唯一入口：分段控件与 1/2/3/4 都走这里，
   *  状态与落库统一由 changeDirection 事件负责，避免两条路径行为不一致。 */
  const applyDirection = useCallback((d: Direction) => {
    const m = mindRef.current
    if (!m) return
    try {
      if (d === 0) m.initLeft()
      else if (d === 1) m.initRight()
      else if (d === 2) m.initSide()
      else m.initDown()
    } catch { /* 画布尚未就绪 */ }
  }, [])

  useEffect(() => {
    document.body.classList.toggle('mm-focus-open', focused)
    const t = window.setTimeout(() => {
      const m = mindRef.current
      if (m) { try { m.toCenter() } catch { /* noop */ } }
      bump()
    }, 220)
    return () => { window.clearTimeout(t); document.body.classList.remove('mm-focus-open') }
  }, [focused, bump])

  /* ---------- 键位（keypress:false 后自实现） ---------- */
  const onCanvasKey = (e: React.KeyboardEvent) => {
    const m = mindRef.current
    if (!m) return
    // 中文输入法选词的数字 / 字母不能当成布局切换或编辑快捷键
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && (e.key.toLowerCase() === 'k' || /^[1-9]$/.test(e.key))) return // 全局优先
    if (e.key === 'Escape') return
    if (e.key === 'Tab') return                       // 焦点导航，绝不 preventDefault
    // 节点编辑器、node-menu 面板、右键菜单里打字不能触发画布快捷键
    if (isTypingTarget(e.target)) return

    /* ---- v4 文件 / 模式 ---- */
    if (mod && e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault()
      if (currentRef.current) void api.exportMindmap(currentRef.current.id)
        .catch((err: any) => toast('导出失败：' + err.message, 'error'))
      return
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'm') { e.preventDefault(); void newMap(); return }
    if (e.key === '?' || (e.shiftKey && e.key === '/')) { e.preventDefault(); setShowHelp(true); return }
    if (!mod && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); toggleFocus(); return }

    /* ---- v4 布局方向 / 全局展开折叠 ---- */
    if (!mod && ['1', '2', '3', '4'].includes(e.key)) {
      e.preventDefault()
      applyDirection((Number(e.key) - 1) as Direction)
      return
    }
    if (mod && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      try {
        const rootId = m.getData().nodeData.id
        m.expandNodeAll(m.findEle(rootId), e.key === 'ArrowUp')
        schedule()
      } catch { /* noop */ }
      return
    }

    /* ---- 原有键位 ---- */
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); void flush(); return }
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? m.redo() : m.undo(); return }
    if (mod && (e.key === '0' || e.key === ')')) { e.preventDefault(); e.shiftKey ? m.scaleFit() : m.toCenter(); return }
    if (mod && (e.key === '=' || e.key === '+' || e.key === '-')) {
      e.preventDefault(); m.scale(Math.max(.3, Math.min(2, m.scaleVal + (e.key === '-' ? -.1 : .1)))); return
    }
    if (mod && e.key === '/') { e.preventDefault(); switchMode(mode === 'canvas' ? 'outline' : 'canvas'); return }
    if (mod && e.key === 'Enter') { e.preventDefault(); void m.addChild().then(() => { try { m.beginEdit() } catch { /* noop */ } }); return }
    if (e.key === 'Home') {
      e.preventDefault()
      try { const rootId = m.getData().nodeData.id; m.selectNode(m.findEle(rootId)); m.toCenter() } catch { /* noop */ }
      return
    }
    if (e.shiftKey && e.key === 'Enter') { e.preventDefault(); void m.insertParent(); return }
    if (e.key === 'Insert') { e.preventDefault(); void m.addChild(); return }
    if (e.key === 'Enter') { e.preventDefault(); void m.insertSibling('after'); return }
    if (e.key === 'F2' || (mod && e.key.toLowerCase() === 'e')) { e.preventDefault(); void m.beginEdit(); return }
    if (mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      if (e.key === 'ArrowUp') void m.moveUpNode()
      else void m.moveDownNode()
      return
    }
    if (e.key === ' ' && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault()
      const t = m.currentNode
      if (t) m.expandNode(t, !((t as any).nodeObj?.expanded ?? true))
      return
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      const t = m.currentNode
      if (t && !(t as any).nodeObj?.root) setConfirmDel({ node: (t as any).nodeObj?.id })
      return
    }
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault(); navigate(m, e.key); return
    }
  }
  const navigate = (m: MindElixir, key: string) => {
    const cur = (m.currentNode as any)?.nodeObj
    if (!cur) return
    const root = m.getData().nodeData
    const find = (n: NodeObj, id: string, parent?: NodeObj, idx = 0): { node: NodeObj; parent?: NodeObj; idx: number } | null => {
      if (n.id === id) return { node: n, parent, idx }
      for (let i = 0; i < (n.children?.length || 0); i++) {
        const r = find(n.children![i], id, n, i)
        if (r) return r
      }
      return null
    }
    const hit = find(root, cur.id)
    if (!hit) return
    const trySelect = (n?: NodeObj): boolean => {
      if (!n?.id) return false
      try { m.selectNode(m.findEle(n.id)); return true } catch { return false } // 折叠不可见
    }
    // 方向键跟着布局走：朝外进子节点、朝内回父节点，剩下两键在兄弟间移动。
    // 「全部左侧」和「左右排列」的左半边子节点都长在左边，不能一律用 → 进子节点。
    const sideOf = (n: NodeObj): -1 | 0 | 1 => {
      try {
        const el = m.findEle(n.id) as HTMLElement
        return el.closest('.lhs') ? -1 : el.closest('.rhs') ? 1 : 0
      } catch { return 0 } // 折叠不可见
    }
    const down = m.direction === 3
    const lhs = !down && sideOf(cur) === -1
    const outward = down ? 'ArrowDown' : lhs ? 'ArrowLeft' : 'ArrowRight'
    const inward = down ? 'ArrowUp' : lhs ? 'ArrowRight' : 'ArrowLeft'
    const nextSibling = down ? 'ArrowRight' : 'ArrowDown'
    const prevSibling = down ? 'ArrowLeft' : 'ArrowUp'
    // 根节点在中心：左右两键分别去对应一侧的第一条主分支，而不是永远进 children[0]
    if (!hit.parent) {
      if (down) { if (key === outward) hit.node.children?.some(trySelect); return }
      const want = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0
      if (want !== 0) hit.node.children?.some(n => sideOf(n) === want && trySelect(n))
      return
    }
    if (key === outward) { hit.node.children?.some(trySelect); return }
    if (key === inward) { trySelect(hit.parent); return }
    const siblings = hit.parent?.children
    if (!siblings || (key !== nextSibling && key !== prevSibling)) return
    const step = key === nextSibling ? 1 : -1
    for (let i = hit.idx + step; i >= 0 && i < siblings.length; i += step) {
      if (trySelect(siblings[i])) return
    }
  }

  /* ---------- 双模式 ---------- */
  const switchMode = (next: string) => {
    const m = mindRef.current
    if (m && next === 'outline') {
      setOutline(readTree(m))
      setOutlineRev(v => v + 1)
      void flush()
    }
    setMode(next)
    safeStorage.set('wb.mm.mode', next)
    if (next === 'canvas' && m) window.setTimeout(() => { try { m.toCenter() } catch { /* noop */ } }, 60)
  }

  const openMap = async (m: any) => {
    if (!await flush()) { toast('当前脑图尚未保存成功，请重试后再切换', 'error'); return }
    setFocused(false); setCurrent(m); setTitleEdit(m.title); setSelected('')
  }
  const back = async () => {
    if (!await flush()) { toast('当前脑图尚未保存成功，请重试后再返回', 'error'); return }
    setFocused(false); setCurrent(null); setSelected('')
  }
  const newMap = async () => {
    const r = await api.create('mindmaps', { title: '未命名脑图', data_json: JSON.stringify(sample()) })
    reload(); await openMap(r); toast('已创建')
  }
  const removeMap = async (m: any) => {
    await api.remove('mindmaps', m.id); reload(); setConfirmDel(null); toast('已删除')
  }
  const deleteNode = () => {
    const m = mindRef.current
    const id = confirmDel?.node
    setConfirmDel(null)
    if (!m || !id) return
    try { m.removeNodes([m.findEle(id)]); schedule() } catch { /* 根节点不可删 */ }
  }
  const commitRename = () => {
    const m = mindRef.current
    if (!m || !renaming) return
    try { m.setNodeTopic(m.findEle(renaming.id), renaming.text); schedule() } catch { /* noop */ }
    setRenaming(null)
  }

  // 脑图组件常驻（keep-alive），分页状态随组件保留，切工具页再回来仍是原页码
  const pageRows = slice(maps)
  const canvasOnly = mode !== 'canvas'
  const saveLabel = saveState === 'saving' ? '保存中…'
    : saveState === 'error' ? '保存失败 · 重试'
    : saveState === 'saved' ? `已保存 ${savedAt}` : '未改动'

  /* ---------- 只读预览：与画布同形态的静态矢量图 ---------- */
  const [preview, setPreview] = useState<any>(null)
  const previewTree = useMemo(() => preview ? parsePreview(preview.data_json || '') : null, [preview])
  const previewSvg = useMemo(() => previewTree ? buildMindmapSvg(previewTree) : null, [previewTree])

  return <div className="layout">
    <div className="main-col">
      {!current ? <>
        <div className="toolbar">
          <input className="input" placeholder="搜索脑图" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建脑图" title="新建脑图" onClick={newMap}>＋ 新建</button>
        </div>
        {!loaded ? null : maps.length === 0 ? <div className="empty">还没有脑图</div> : <div className="thumb-grid mm-grid scroll-list" key={page}>
          {pageRows.map(m => <div key={m.id} className="card mm-card">
            <div style={{ fontWeight: 600 }}>{m.title}</div>
            <div className="paste-hint">{m.updated_at?.slice(0, 10)}</div>
            <div className="row-actions">
              <button className="btn btn-sm" onClick={() => void openMap(m)}>打开</button>
              <button className="btn btn-sm" onClick={() => setPreview(m)}>预览</button>
              <MindmapExportMenu map={m} />
              <button className="btn btn-sm btn-danger" onClick={() => setConfirmDel({ map: m })}>删除</button>
            </div>
          </div>)}
        </div>}
        {loaded && <Pager {...pagerProps} />}
      </> : <>
        {/* 专注窗口：只切换 CSS 定位，DOM 节点不移动 → ME 实例不销毁、不丢视口/选中/undo */}
        <div className={`mm-stage-wrap ${focused ? 'is-focused' : ''}`}>
        {focused && <div className="mm-focus-head">
          <strong>{titleEdit || '未命名脑图'}</strong>
          <span className="spacer" style={{ marginLeft: 'auto' }} />
          <button className="btn btn-sm" onClick={() => setShowHelp(true)}>? 快捷键</button>
          <button className="btn btn-sm" onClick={() => setFocused(false)}>⤡ 还原（Esc）</button>
        </div>}
        <div className="mm-stage-inner">
        <div className="toolbar">
          <button className="btn" onClick={() => void back()}>← 返回</button>
          <input className="input" aria-label="脑图标题" value={titleEdit}
            onChange={e => { setTitleEdit(e.target.value); schedule() }} style={{ maxWidth: 220 }} />
          <button className="btn btn-sm" onClick={() => void flush()}>立即保存</button>
          <MindmapExportMenu map={current} label="导出" onBefore={async () => { await flush() }}
            getTree={() => mindRef.current ? readTree(mindRef.current) : parsePreview(current.data_json || '')} />
          <span className={'mm-save mm-save--' + saveState} role="status" onClick={() => saveState === 'error' && void flush()}>
            {saveLabel}
          </span>
        </div>
        <Subtabs items={[{ key: 'canvas', label: '画布' }, { key: 'outline', label: '大纲' }]}
          value={mode} onChange={switchMode} />
        <div className="mindmap-toolbar">
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => void mindRef.current?.addChild()}>＋ 子节点</button>
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => void mindRef.current?.insertSibling('after')}>＋ 同级</button>
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => {
            const n = (mindRef.current?.currentNode as any)?.nodeObj
            if (n) setRenaming({ id: n.id, text: n.topic })
          }}>编辑文字</button>
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => void mindRef.current?.undo()}>↶ 撤销</button>
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => void mindRef.current?.redo()}>↷ 重做</button>
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => mindRef.current?.toCenter()}>居中</button>
          <button className="btn btn-sm" disabled={canvasOnly} onClick={() => mindRef.current?.scaleFit()}>适应</button>
          <button className="btn btn-sm btn-danger" disabled={canvasOnly} onClick={() => {
            const n = (mindRef.current?.currentNode as any)?.nodeObj
            if (n && !n.root) setConfirmDel({ node: n.id })
          }}>删除节点</button>
          <button className="btn btn-sm mm-focus-btn" disabled={canvasOnly} onClick={toggleFocus} aria-pressed={focused}>
            {focused ? '⤡ 还原' : '⤢ 专注窗口'}
          </button>
          <button className="btn btn-sm" onClick={() => setShowHelp(true)} aria-label="查看快捷键">? 快捷键</button>
          {!canvasOnly && <span className="mm-scale" role="status">{Math.round(scale * 100)}%</span>}
          <div className="seg-tabs mm-layout-seg" role="group" aria-label="布局方向">
            {DIRECTIONS.map(d => <button key={d.value} type="button" disabled={canvasOnly}
              className={`seg-tab ${direction === d.value ? 'active' : ''}`}
              aria-pressed={direction === d.value}
              title={canvasOnly ? '切到画布后可切换布局' : `${d.label}（快捷键 ${d.key}）`}
              onClick={() => applyDirection(d.value)}>{d.label}</button>)}
          </div>
        </div>
        <div id="panel-canvas" className={`mm-layer ${mode === 'canvas' ? 'is-active' : ''}`}>
          <div className="mindmap-canvas" tabIndex={0} role="application" aria-label="思维导图画布"
            onKeyDown={onCanvasKey}>
            <div ref={mountRef} className="mm-mount" />
            <MiniMap mind={mindRef.current} rev={rev} />
            <div className="mm-registration" aria-hidden="true" />
          </div>
        </div>
        <div id="panel-outline" className={`mm-layer ${mode === 'outline' ? 'is-active' : ''}`}>
          <div className="mindmap-canvas mm-outline-wrap">
            <OutlineView key={outlineRev} tree={outline} selected={selected} onPick={id => {
              setSelected(id)
              const m = mindRef.current
              if (m) {
                try { const el = m.findEle(id); if (el) m.selectNode(el) } catch { /* 画布尚未渲染该节点 */ }
              }
            }} />
          </div>
        </div>
        </div>
        </div>
      </>}
    </div>
    <div className="side">
      <SideCard label="脑图数" value={meta.total_all} />
    </div>

    {/* 专注遮罩与 Esc 栈：点击遮罩或按 Esc 还原，Modal 仍在其上层 */}
    {focused && current && <>
      <div className="mm-focus-scrim" onClick={() => setFocused(false)} aria-hidden="true" />
      <FocusEscLayer onClose={() => setFocused(false)} />
    </>}
    {showHelp && <Modal title="脑图快捷键" onClose={() => setShowHelp(false)} className="mm-help-modal">
      <div className="mm-help-intro">画布获得焦点时生效</div>
      {SHORTCUTS.map(g => <section key={g.group} className="mm-help-group">
        <h4>{g.group}</h4>
        <dl>{g.items.map(([k, d]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{d}</dd></div>)}</dl>
      </section>)}
      <div className="modal-foot"><button className="btn btn-primary" onClick={() => setShowHelp(false)}>关闭</button></div>
    </Modal>}

    {confirmDel?.map && <Confirm text={`确认删除脑图「${confirmDel.map.title}」？`}
      onCancel={() => setConfirmDel(null)} onConfirm={() => void removeMap(confirmDel.map)} />}
    {confirmDel?.node && <Confirm text="确认删除选中节点？"
      onCancel={() => setConfirmDel(null)} onConfirm={deleteNode} />}
    {preview && <Modal title={`预览 · ${preview.title}`} onClose={() => setPreview(null)} className="mm-preview-modal">
      {previewSvg
        ? <MindmapPreview key={`${preview.id}:${previewSvg.width}x${previewSvg.height}`} result={previewSvg} title={preview.title} />
        : <div className="empty">暂无可预览内容</div>}
      <div className="modal-foot">
        <button className="btn" onClick={() => { setPreview(null); void openMap(preview) }}>打开编辑</button>
        <MindmapExportMenu map={preview} label="导出" size="md" />
        <button className="btn btn-primary" onClick={() => setPreview(null)}>关闭</button>
      </div>
    </Modal>}
    {renaming && <Modal title="编辑节点文字" onClose={() => setRenaming(null)}>
      <Field label="节点文字"><input className="input" autoFocus value={renaming.text}
        onChange={e => setRenaming({ ...renaming, text: e.target.value })}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) { e.preventDefault(); void commitRename() } }} /></Field>
      <div className="modal-foot">
        <button className="btn" onClick={() => setRenaming(null)}>取消</button>
        <button className="btn btn-primary" onClick={commitRename}>保存</button>
      </div>
    </Modal>}
  </div>
}
