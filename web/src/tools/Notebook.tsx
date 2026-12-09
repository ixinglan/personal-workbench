import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Confirm, Field, Modal, MoreMenu, Select, toast, usePersistedState, persistedValue, hasPopover } from '../components'
import { withBaseUrl } from '../base'
import { renderMarkdown } from '../FileLibrary'
import {
  notebookApi, type NbExportRequest, type NbFolder, type NbImage,
  type NbImportFile, type NbNote, type NbNoteDetail,
} from '../notebookApi'
import '../notebook.css'

/* 三栏笔记本。UI 选择全部按 wb.ui.v1.notebook.* 记忆：目录、选中笔记、排序、
 * 搜索词、折叠、列宽、查看模式，刷新与切走再回来都恢复原样。 */

const ALL = 'all'
const NONE = '__none__'
const RECENT = '__recent__'
const RECENT_LIMIT = 20
const DEFAULT_WIDTHS = { folders: 216, list: 300 }
const FOLDER_LIMIT = { min: 168, max: 360 }
const LIST_LIMIT = { min: 220, max: 460 }
const SEARCH_LIMIT = 2000
const LIST_RENDER_LIMIT = 200
const DEFAULT_OUTLINE_WIDTH = 224
const OUTLINE_LIMIT = { min: 160, max: 360 }
const RAIL_W = 44
const PEEK_IN_DELAY = 220
const PEEK_OUT_DELAY = 240

const SMART_FOLDERS = [
  { key: ALL, label: '全部笔记', icon: '◈' },
  { key: RECENT, label: '最近编辑', icon: '◷' },
  { key: NONE, label: '未分类', icon: '◇' },
]

type SortKey = 'created' | 'updated' | 'title' | 'custom'
type SortDir = 'asc' | 'desc'
type Mode = 'source' | 'rendered'
type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error'
type Draft = { id: string; title: string; content: string }
type DropMark = { id: string; position: 'before' | 'after' } | null
type ConfirmSpec = { text: string; confirmText?: string; action: () => Promise<void> }
type FolderForm = { id?: string; name: string; parentId: string }
type MatchRange = { start: number; end: number }
type SearchState = {
  ids: Set<string>
  snippets: Map<string, string>
  hits: Map<string, number>
  total: number
  truncated: boolean
}

const SORT_OPTIONS = [
  { value: 'updated', label: '更新时间' },
  { value: 'created', label: '创建时间' },
  { value: 'title', label: '名称' },
  { value: 'custom', label: '自定义' },
]

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
const shortTime = (s?: string) => (s || '').slice(5, 16).replace('T', ' ')
const fullTime = (s?: string) => (s || '').slice(0, 16).replace('T', ' ') || '—'
const noteTitle = (n?: { title?: string } | null) => n?.title?.trim() || '无标题笔记'
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const mdAlt = (name: string) => name.replace(/[\[\]()\r\n]/g, ' ').trim().slice(0, 80) || '图片'
/** 关键词一律按字面量匹配，不做正则；前后端用同一口径（忽略 ASCII 大小写）。 */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const matchRanges = (text: string, term: string, cap = 5000): MatchRange[] => {
  if (!term) return []
  const re = new RegExp(escapeRegExp(term), 'gi')
  const out: MatchRange[] = []
  let m: RegExpExecArray | null
  while (out.length < cap && (m = re.exec(text)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length })
    if (m[0].length === 0) re.lastIndex++
  }
  return out
}

/** 把用户输入的关键词在片段里包成 <mark>：纯 React 节点拼接，不注入 HTML。 */
function Highlight({ text, term }: { text: string; term: string }) {
  if (!term) return <>{text}</>
  const re = new RegExp(escapeRegExp(term), 'gi')
  const parts: React.ReactNode[] = []
  let last = 0, m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    parts.push(<mark key={m.index}>{m[0]}</mark>)
    last = m.index + m[0].length
    if (m[0].length === 0) re.lastIndex++
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

type OutlineItem = {
  level: number
  text: string
  ordinal: number
  offset: number
  lineLength: number
  index: number
  hasChildren: boolean
}

/** 从 Markdown 源码抽 ATX 标题（# ~ ######）：跳过围栏代码块与缩进代码块，
 *  去掉行内标记后留纯文本；offset 是行首在正文里的字符位置，用于源码光标定位。 */
function parseOutline(src: string): OutlineItem[] {
  const items: OutlineItem[] = []
  const counters = new Map<number, number>()
  let inFence = false
  let fenceChar = ''
  let offset = 0
  for (const line of src.split('\n')) {
    const trimmed = line.trim()
    const fence = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fence) {
      const ch = fence[1][0]
      if (!inFence) { inFence = true; fenceChar = ch }
      else if (ch === fenceChar) inFence = false
    } else if (!inFence && !/^ {4,}\S/.test(line)) {
      const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed)
      if (m) {
        const level = m[1].length
        const text = m[2]
          .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
          .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
          .replace(/[*_`~]/g, '')
          .trim() || '未命名标题'
        const ordinal = (counters.get(level) || 0) + 1
        counters.set(level, ordinal)
        items.push({
          level, text, ordinal, offset,
          lineLength: line.length, index: items.length, hasChildren: false,
        })
      }
    }
    offset += line.length + 1
  }
  for (let i = 0; i < items.length - 1; i++) {
    if (items[i + 1].level > items[i].level) items[i].hasChildren = true
  }
  return items
}

/** 查找高亮镜像层：逐字复制源码，只把命中片段画成 <mark> 背景。
 *  文字本身透明，叠在 textarea 上不会重影，也不影响光标 / 原生选区 / 输入。 */
function SourceHighlights({ text, ranges, current }: {
  text: string; ranges: MatchRange[]; current: number
}) {
  const parts: React.ReactNode[] = []
  let last = 0
  ranges.forEach((m, i) => {
    if (m.start > last) parts.push(text.slice(last, m.start))
    parts.push(<mark key={m.start} data-match-index={i}
      className={i === current ? 'is-current' : undefined}>{text.slice(m.start, m.end)}</mark>)
    last = m.end
  })
  parts.push(text.slice(last), '\n')
  return <>{parts}</>
}

/** 目录探针镜像层：把每个标题行包进 span，用它的真实几何位置做跳转与滚动高亮。
 *  长行自动折行、padding、真实行高都被浏览器算进去了，比「行号 × 行高」准确。 */
function SourceProbes({ text, items }: { text: string; items: OutlineItem[] }) {
  const parts: React.ReactNode[] = []
  let last = 0
  for (const item of items) {
    if (item.offset < last) continue
    parts.push(text.slice(last, item.offset))
    parts.push(<span key={item.offset} data-outline-offset={item.offset}>
      {text.slice(item.offset, item.offset + item.lineLength)}
    </span>)
    last = item.offset + item.lineLength
  }
  parts.push(text.slice(last), '\n')
  return <>{parts}</>
}

/** 目录索引：沿用脑图大纲的无边框行 + 彩色导轨 / 圆点 / 序号语言，
 *  整棵树只有一个节点进 Tab 序列，其余用方向键移动。 */
function OutlinePane({ items, visible, collapsed, onToggle, activeOffset, onJump, onClose }: {
  items: OutlineItem[]
  visible: OutlineItem[]
  collapsed: Set<number>
  onToggle: (offset: number) => void
  activeOffset: number
  onJump: (item: OutlineItem) => void
  onClose: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [focusOffset, setFocusOffset] = useState(() => visible[0]?.offset ?? -1)
  useEffect(() => {
    if (!visible.some(x => x.offset === focusOffset)) setFocusOffset(visible[0]?.offset ?? -1)
  }, [visible, focusOffset])

  const focusNode = (offset: number) => {
    requestAnimationFrame(() => {
      rootRef.current?.querySelector<HTMLElement>(`[data-outline-offset="${offset}"]`)?.focus()
    })
  }
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, item: OutlineItem) => {
    const i = visible.findIndex(x => x.offset === item.offset)
    let next: number | undefined
    switch (e.key) {
      case 'ArrowDown': next = visible[Math.min(i + 1, visible.length - 1)]?.offset; break
      case 'ArrowUp': next = visible[Math.max(i - 1, 0)]?.offset; break
      case 'Home': next = visible[0]?.offset; break
      case 'End': next = visible[visible.length - 1]?.offset; break
      case 'ArrowRight':
        if (item.hasChildren && collapsed.has(item.offset)) onToggle(item.offset)
        else if (item.hasChildren) next = visible[i + 1]?.offset
        break
      case 'ArrowLeft':
        if (item.hasChildren && !collapsed.has(item.offset)) onToggle(item.offset)
        else {
          for (let k = i - 1; k >= 0; k--) {
            if (visible[k].level < item.level) { next = visible[k].offset; break }
          }
        }
        break
      case 'Enter':
      case ' ': onJump(item); break
      default: return
    }
    e.preventDefault()
    e.stopPropagation()
    if (next !== undefined) { setFocusOffset(next); focusNode(next) }
  }

  return (
    <aside className="nb-outline-pane" aria-label="笔记目录">
      <div className="nb-outline-head">
        <h3>目录</h3>
        <span className="nb-outline-count">{items.length} 节</span>
        <button type="button" className="nb-icon-btn" title="收起目录" aria-label="收起目录"
          onClick={onClose}>›</button>
      </div>
      <div className="nb-outline-scroll" ref={rootRef} role="tree" aria-label="标题层级">
        {items.length === 0
          ? <div className="nb-outline-empty">用 # 写标题<br />这里会自动生成目录</div>
          : visible.map(item => {
            const open = !collapsed.has(item.offset)
            return (
              <div key={item.offset} role="treeitem" data-outline-offset={item.offset}
                aria-level={item.level} aria-selected={activeOffset === item.offset}
                aria-expanded={item.hasChildren ? open : undefined}
                tabIndex={focusOffset === item.offset ? 0 : -1}
                className="nb-outline-item"
                style={{
                  '--nb-level': item.level - 1,
                  '--nb-branch': `var(--mm-branch-${(item.level - 1) % 4 + 1})`,
                } as React.CSSProperties}
                onClick={() => { onJump(item); setFocusOffset(item.offset) }}
                onKeyDown={e => onKeyDown(e, item)}>
                <div className="nb-outline-row">
                  {item.hasChildren
                    ? <button type="button" className={`nb-outline-chevron ${open ? '' : 'is-collapsed'}`}
                        aria-label={open ? '折叠下级标题' : '展开下级标题'} aria-expanded={open}
                        onClick={e => { e.stopPropagation(); onToggle(item.offset) }}>
                        <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor"
                            strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    : <span className="nb-outline-chevron is-empty" aria-hidden="true" />}
                  {item.level === 1
                    ? <span className="nb-outline-num" aria-hidden="true">{item.ordinal}</span>
                    : <span className="nb-outline-dot" aria-hidden="true" />}
                  <span className="nb-outline-text" title={`H${item.level} · ${item.text}`}>{item.text}</span>
                  <span className="nb-outline-level" aria-hidden="true">H{item.level}</span>
                </div>
              </div>
            )
          })}
      </div>
      <div className="nb-outline-foot">点击跳转 · 跟随阅读位置高亮</div>
    </aside>
  )
}

/** ≤860px 时三栏改为纵向堆叠，rail 概念失效：这段期间强制按展开渲染，状态原样保留。 */
function useNarrowLayout() {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 860px)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 860px)')
    const onChange = (e: MediaQueryListEvent) => setNarrow(e.matches)
    mq.addEventListener('change', onChange)
    setNarrow(mq.matches)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return narrow
}

/** 图标条上的目录 / 笔记标识：中文取首字，英文取首字母。 */
function railGlyph(name: string) {
  const t = (name || '').trim()
  if (!t) return '·'
  return /^[a-z]/i.test(t) ? t[0].toUpperCase() : t[0]
}

/** 分隔条：指针拖拽（含触屏）、双击复位、方向键微调；宽度按像素持久化。
 *  对应栏折叠成图标条时禁用拖拽，但仍占位，避免 grid 列错位。 */
function Splitter({ label, value, min, max, defaultValue, onChange, reverse = false, disabled = false }: {
  label: string
  value: number
  min: number
  max: number
  defaultValue: number
  onChange: (v: number) => void
  /** 分隔条右侧的列：向右拖应让它变窄，位移符号取反 */
  reverse?: boolean
  disabled?: boolean
}) {
  const [active, setActive] = useState(false)
  const dragging = useRef(false)
  const origin = useRef({ x: 0, v: 0 })
  const finish = () => {
    if (!dragging.current) return
    dragging.current = false
    setActive(false)
    document.body.classList.remove('nb-resizing')
  }
  return (
    <div role="separator" aria-orientation="vertical" aria-label={label}
      aria-valuenow={value} aria-valuemin={min} aria-valuemax={max} tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      className={`nb-splitter ${active ? 'is-active' : ''} ${disabled ? 'is-disabled' : ''}`}
      title={disabled ? '展开该栏后可拖动调整宽度' : '拖动调整宽度 · 双击恢复默认 · 方向键微调'}
      onPointerDown={e => {
        if (disabled || e.button !== 0) return
        dragging.current = true
        origin.current = { x: e.clientX, v: value }
        e.currentTarget.setPointerCapture(e.pointerId)
        setActive(true)
        document.body.classList.add('nb-resizing')
      }}
      onPointerMove={e => {
        if (!dragging.current) return
        const delta = e.clientX - origin.current.x
        onChange(clamp(origin.current.v + (reverse ? -delta : delta), min, max))
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onDoubleClick={() => { if (!disabled) onChange(defaultValue) }}
      onKeyDown={e => {
        if (disabled) return
        const step = e.shiftKey ? 40 : 12
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const delta = e.key === 'ArrowLeft' ? -step : step
          onChange(clamp(value + (reverse ? -delta : delta), min, max))
        } else if (e.key === 'Home' || e.key === 'Enter') {
          e.preventDefault()
          onChange(defaultValue)
        }
      }} />
  )
}

/** 图标条按钮：无原生 title（避免与自定义 tooltip 双弹），→ 键把完整栏飞出给键盘用户。 */
function RailButton({ label, glyph, active, onClick, onPeek, onTip, onTipOff, className = '' }: {
  label: string
  glyph: string
  active?: boolean
  onClick: () => void
  onPeek?: () => void
  onTip?: (el: HTMLElement, text: string) => void
  onTipOff?: () => void
  className?: string
}) {
  return (
    <button type="button"
      className={`nb-rail-btn ${active ? 'is-active' : ''} ${className}`}
      aria-label={label} aria-current={active ? 'true' : undefined}
      aria-keyshortcuts={onPeek ? 'ArrowRight' : undefined}
      onMouseEnter={e => onTip?.(e.currentTarget, label)}
      onMouseLeave={() => onTipOff?.()}
      onFocus={e => onTip?.(e.currentTarget, label)}
      onBlur={() => onTipOff?.()}
      onKeyDown={e => {
        if (e.key === 'ArrowRight' && onPeek) { e.preventDefault(); onPeek() }
      }}
      onClick={onClick}>{glyph}</button>
  )
}

/** 排版视图：笔记正文「回车即换行」，仍复用资料库那套 marked + DOMPurify 清洗链路。
 *  代码块、列表、表格内部的换行交给解析器处理，不做文本替换，避免污染代码缩进。 */
function MarkdownView({ src }: { src: string }) {
  const [html, setHtml] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setError('')
    renderMarkdown(src, { breaks: true })
      .then(h => { if (alive) setHtml(h) })
      .catch(() => { if (alive) setError('预览渲染失败，请切回源码查看') })
    return () => { alive = false }
  }, [src])
  if (error) return <div className="nb-empty"><strong>预览不可用</strong><span className="nb-empty-hint">{error}</span></div>
  return <article className="markdown-preview" dangerouslySetInnerHTML={{ __html: html }} />
}

/** 从资料库插入已有图片：名称检索由服务端模糊匹配，私档在 SQL 层硬排除。 */
function ImagePicker({ onClose, onPick }: {
  onClose: () => void
  onPick: (img: NbImage) => void
}) {
  const [q, setQ] = useState('')
  const [items, setItems] = useState<NbImage[]>([])
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let alive = true
    setLoading(true)
    const timer = window.setTimeout(() => {
      notebookApi.images(q)
        .then(list => { if (alive) { setItems(list); setLoading(false) } })
        .catch((e: any) => { if (alive) { setLoading(false); toast(e?.message || '检索失败', 'error') } })
    }, 180)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [q])
  return (
    <Modal title="插入资料库图片" onClose={onClose} className="nb-picker-modal">
      <p className="nb-picker-note">只检索资料库与工作资料库的图片，私档不可引用；输入名称可快速定位，点击图片即插入当前笔记。</p>
      <div className="nb-search" style={{ marginBottom: 10 }}>
        <input className="input" placeholder="按名称检索图片…" value={q}
          onChange={e => setQ(e.target.value)} aria-label="按名称检索图片" />
        {q && <button type="button" className="nb-search-clear" aria-label="清空检索"
          onClick={() => setQ('')}>✕</button>}
      </div>
      <div className="nb-picker-grid">
        {loading ? <div className="nb-picker-loading">正在检索…</div>
          : items.length === 0 ? <div className="nb-picker-empty">没有匹配的图片</div>
            : items.map(im => (
              <button type="button" key={im.id} className="nb-picker-item" title={im.name}
                onClick={() => { onPick(im); onClose() }}>
                <img src={withBaseUrl(im.url)} alt={im.alt} loading="lazy" />
                <span className="nb-picker-name">{im.name}</span>
                <span className="nb-picker-lib">{im.library_type === 'work_library' ? '工作资料库' : '资料库'}</span>
              </button>
            ))}
      </div>
      <div className="modal-foot"><button className="btn" onClick={onClose}>关闭</button></div>
    </Modal>
  )
}

type IoScope = 'note' | 'list' | 'folder' | 'all'
type IoFormat = 'md' | 'pdf'

/* ---------- 导入 / 导出弹窗 ----------
 * 范围与格式用卡片 + 分段控件一次选完，避免在三栏的窄工具栏里塞一串下拉菜单；
 * 弹窗里同时说明附件去向（assets 目录 / 资料库分组），导入前先让用户看清目标目录。 */

type ExportDialogProps = {
  initial: { scope: IoScope; format: IoFormat }
  counts: Record<IoScope, number>
  folderLabel: string
  hasFolder: boolean
  busy: boolean
  onClose: () => void
  onSubmit: (scope: IoScope, format: IoFormat) => void
}

function ExportDialog({ initial, counts, folderLabel, hasFolder, busy, onClose, onSubmit }: ExportDialogProps) {
  const [scope, setScope] = useState<IoScope>(initial.scope)
  const [format, setFormat] = useState<IoFormat>(initial.format)
  const scopes: { key: IoScope; label: string; hint: string }[] = [
    { key: 'note', label: '当前笔记', hint: '只导出正在编辑的这一篇' },
    { key: 'list', label: '当前列表', hint: '按当前目录、检索与排序结果' },
    { key: 'folder', label: '当前目录', hint: hasFolder ? `「${folderLabel}」及其子目录，忽略检索` : '先在左侧选中一个具体目录' },
    { key: 'all', label: '全部笔记', hint: '整个笔记本，按原目录结构' },
  ]
  const disabled = (key: IoScope) => !counts[key] || (key === 'folder' && !hasFolder)
  const hint = counts[scope] > 1
    ? '多篇会打包成一个 zip：笔记按目录摆放，附件统一放 assets/，并带 manifest.json 可原样导回。'
    : format === 'pdf'
      ? '图片内嵌进 PDF；若含文件附件，会连同 Markdown 原件一起打包成 zip。'
      : '单篇无附件时直接下载 .md；含附件时打包成 zip，正文用相对路径引用 assets/。'
  return (
    <Modal title="导出笔记" onClose={onClose} className="nb-io-modal">
      <p className="nb-picker-note">
        外链（CDN 等）原样保留；站内引用的图片与文件会一并带出，离线打开也不会丢图。
      </p>
      <div className="nb-io-section">
        <div className="nb-io-label">导出范围</div>
        <div className="nb-io-options" role="radiogroup" aria-label="导出范围">
          {scopes.map(o => (
            <button type="button" key={o.key} role="radio" aria-checked={scope === o.key}
              className={`nb-io-option ${scope === o.key ? 'is-active' : ''}`}
              disabled={disabled(o.key)} onClick={() => setScope(o.key)}>
              <span className="nb-io-option-top"><strong>{o.label}</strong><span>{counts[o.key]} 篇</span></span>
              <span className="nb-io-hint">{o.hint}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="nb-io-section">
        <div className="nb-io-label">格式</div>
        <div className="nb-io-segment" role="radiogroup" aria-label="导出格式">
          {([['md', 'Markdown'], ['pdf', 'PDF']] as [IoFormat, string][]).map(([key, label]) => (
            <button type="button" key={key} role="radio" aria-checked={format === key}
              className={format === key ? 'is-active' : ''} onClick={() => setFormat(key)}>{label}</button>
          ))}
        </div>
      </div>
      <p className="nb-io-footnote">{hint}</p>
      <p className="nb-io-footnote">PDF 一次最多 100 篇；本机缺 PDF 渲染组件时会自动打开打印窗口另存为 PDF。</p>
      <div className="modal-foot">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" disabled={busy || disabled(scope)}
          onClick={() => onSubmit(scope, format)}>{busy ? '正在导出…' : '开始导出'}</button>
      </div>
    </Modal>
  )
}

const IMPORT_EXTS = /(\.md|\.markdown|\.zip|\.png|\.jpe?g|\.gif|\.webp|\.bmp|\.svg|\.avif|\.tiff?|\.ico|\.pdf|\.docx?|\.xlsx?|\.html?|\.pptx?)$/i

type ImportDialogProps = {
  targetLabel: string
  busy: boolean
  onClose: () => void
  onSubmit: (items: NbImportFile[], keepFolders: boolean) => void
}

function ImportDialog({ targetLabel, busy, onClose, onSubmit }: ImportDialogProps) {
  const [items, setItems] = useState<NbImportFile[]>([])
  const [keepFolders, setKeepFolders] = useState(true)
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  const pathOf = (f: File) =>
    (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
  const add = (picked: File[]) => {
    const accepted = picked.filter(f => IMPORT_EXTS.test(f.name))
    if (accepted.length < picked.length) toast(`已忽略 ${picked.length - accepted.length} 个不支持的文件`, 'error')
    setItems(prev => {
      const next = [...prev, ...accepted.map(f => ({ file: f, path: pathOf(f) }))]
      if (next.length > 300) { toast('一次最多导入 300 个文件，多余的已忽略', 'error'); return next.slice(0, 300) }
      return next
    })
  }
  const size = items.reduce((sum, x) => sum + x.file.size, 0)
  return (
    <Modal title="导入笔记" onClose={onClose} className="nb-io-modal">
      <p className="nb-picker-note">
        导入到 <strong>{targetLabel}</strong>；未选中具体目录时进入「未分类」。
        文首一级标题会作为笔记标题，CDN 等外链原样保留。
      </p>
      <div className={`nb-io-drop ${dragging ? 'is-over' : ''}`} role="button" tabIndex={0}
        aria-label="选择或拖入要导入的文件"
        onClick={() => fileRef.current?.click()}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click() } }}
        onDragOver={e => { e.preventDefault(); setDragging(true) }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) }}
        onDrop={e => {
          e.preventDefault(); setDragging(false)
          const files = Array.from(e.dataTransfer.files || [])
          if (files.length) add(files)
        }}>
        <span className="nb-io-drop-icon" aria-hidden="true">⇧</span>
        <strong>拖入文件，或点击选择</strong>
        <span>支持 .md / .markdown、导出的 .zip，以及同目录下的附件</span>
      </div>
      <input ref={fileRef} type="file" multiple hidden
        accept=".md,.markdown,.zip,.png,.jpg,.jpeg,.gif,.webp,.bmp,.svg,.avif,.tif,.tiff,.ico,.pdf,.doc,.docx,.xls,.xlsx,.htm,.html,.ppt,.pptx"
        onChange={e => { if (e.target.files?.length) add(Array.from(e.target.files)); e.target.value = '' }} />
      <input ref={folderRef} type="file" multiple hidden
        {...({ webkitdirectory: '', directory: '' } as any)}
        onChange={e => { if (e.target.files?.length) add(Array.from(e.target.files)); e.target.value = '' }} />
      <div className="nb-io-actions">
        <button type="button" className="btn btn-sm" onClick={() => fileRef.current?.click()}>选择文件</button>
        <button type="button" className="btn btn-sm" onClick={() => folderRef.current?.click()}>选择文件夹（含附件）</button>
        {items.length > 0 && <button type="button" className="btn btn-sm" onClick={() => setItems([])}>清空</button>}
      </div>
      {items.length > 0 && <div className="nb-io-files">
        <div className="nb-io-files-head">{items.length} 个文件 · {(size / 1024 / 1024).toFixed(2)} MB</div>
        {items.slice(0, 6).map((x, i) => <div className="nb-io-file" key={`${x.path}-${i}`} title={x.path}>{x.path}</div>)}
        {items.length > 6 && <div className="nb-io-file is-more">还有 {items.length - 6} 个…</div>}
      </div>}
      <label className="nb-io-check">
        <input type="checkbox" checked={keepFolders} onChange={e => setKeepFolders(e.target.checked)} />
        <span>保留导出包里的目录结构（在目标目录下重建）</span>
      </label>
      <p className="nb-io-footnote">
        仅支持 Markdown 文档；引用的图片与 PDF / Word / Excel / HTML / PPT 会存入资料库「笔记资料」分组（没有时自动创建），其它类型只提示不入库。
      </p>
      <div className="modal-foot">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" disabled={busy || !items.length}
          onClick={() => onSubmit(items, keepFolders)}>{busy ? '正在导入…' : '开始导入'}</button>
      </div>
    </Modal>
  )
}

export function Notebook() {
  /* ---------- 需要记住的 UI 状态 ---------- */
  const [folderKey, setFolderKey] = usePersistedState('wb.ui.v1.notebook.folder', ALL, persistedValue.text(80))
  const [selectedId, setSelectedId] = usePersistedState('wb.ui.v1.notebook.note', '', persistedValue.text(80))
  const [sortKey, setSortKey] = usePersistedState<SortKey>('wb.ui.v1.notebook.sort', 'updated',
    persistedValue.oneOf('created', 'updated', 'title', 'custom'))
  const [sortDir, setSortDir] = usePersistedState<SortDir>('wb.ui.v1.notebook.sortDir', 'desc',
    persistedValue.oneOf('asc', 'desc'))
  const [q, setQ] = usePersistedState('wb.ui.v1.notebook.q', '', persistedValue.text(200))
  // 替换面板展开状态也记住；替换词不持久化，避免下次进来误触批量替换
  const [replaceOpen, setReplaceOpen] = usePersistedState('wb.ui.v1.notebook.replaceOpen', false, persistedValue.bool)
  const [outlineOpen, setOutlineOpen] = usePersistedState('wb.ui.v1.notebook.outlineOpen', true, persistedValue.bool)
  const [outlineWidth, setOutlineWidth] = usePersistedState('wb.ui.v1.notebook.outlineWidth', DEFAULT_OUTLINE_WIDTH,
    v => typeof v === 'number' && Number.isFinite(v) && v >= 120 && v <= 500)
  const [mode, setMode] = usePersistedState<Mode>('wb.ui.v1.notebook.mode', 'source',
    persistedValue.oneOf('source', 'rendered'))
  const [collapsed, setCollapsed] = usePersistedState<Record<string, boolean>>(
    'wb.ui.v1.notebook.collapsed', {},
    v => isRecord(v) && Object.values(v).every(x => typeof x === 'boolean'))
  const [widths, setWidths] = usePersistedState('wb.ui.v1.notebook.widths', DEFAULT_WIDTHS,
    v => isRecord(v) && typeof v.folders === 'number' && typeof v.list === 'number'
      && Number.isFinite(v.folders) && Number.isFinite(v.list)
      && v.folders >= 100 && v.folders <= 600 && v.list >= 120 && v.list <= 700)
  // 与目录树的 collapsed 分开：这里是「整栏折叠成图标条」，不是节点展开态
  const [rail, setRail] = usePersistedState('wb.ui.v1.notebook.rail', { folders: false, list: false },
    v => isRecord(v) && typeof v.folders === 'boolean' && typeof v.list === 'boolean')
  const narrow = useNarrowLayout()
  const folderRail = rail.folders && !narrow
  const listRail = rail.list && !narrow
  // peek：鼠标停在图标条上临时飞出完整栏，移开自动收回；不是 Modal，不进浮层栈
  const [peek, setPeek] = useState<'folders' | 'list' | null>(null)
  const peekTimer = useRef<number | null>(null)
  const peekRef = useRef<HTMLDivElement | null>(null)
  const folderPaneRef = useRef<HTMLElement | null>(null)
  const listPaneRef = useRef<HTMLElement | null>(null)
  const railRef = useRef(rail)
  railRef.current = rail
  const narrowRef = useRef(narrow)
  narrowRef.current = narrow
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null)

  /* ---------- 数据 ---------- */
  const [folders, setFolders] = useState<NbFolder[]>([])
  const [notes, setNotes] = useState<NbNote[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadErr, setLoadErr] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [detail, setDetail] = useState<NbNoteDetail | null>(null)
  const [noteLoading, setNoteLoading] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [lastSavedAt, setLastSavedAt] = useState('')
  const [uploading, setUploading] = useState('')
  const [dragFiles, setDragFiles] = useState(false)
  // 检索结果不进 localStorage：笔记内容会变，缓存下来只会展示过期命中
  const [searchState, setSearchState] = useState<SearchState | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchErr, setSearchErr] = useState('')
  const [searchTick, setSearchTick] = useState(0)
  const [replaceTerm, setReplaceTerm] = useState('')
  // 目录树的折叠是会话内视图状态（key 用正文偏移，编辑后自动失效），不写进偏好
  const [outlineCollapsed, setOutlineCollapsed] = useState<Set<number>>(new Set())
  const [activeOutlineOffset, setActiveOutlineOffset] = useState(-1)

  /* ---------- 弹窗与拖拽态 ---------- */
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null)
  const [folderForm, setFolderForm] = useState<FolderForm | null>(null)
  const [moveId, setMoveId] = useState<string | null>(null)
  const [picker, setPicker] = useState(false)
  const [exportDialog, setExportDialog] = useState<{ scope: IoScope; format: IoFormat } | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [ioBusy, setIoBusy] = useState(false)
  const [dragFolder, setDragFolder] = useState<string | null>(null)
  const [dropFolder, setDropFolder] = useState<DropMark>(null)
  const [dragNote, setDragNote] = useState<string | null>(null)
  const [dropNote, setDropNote] = useState<DropMark>(null)
  // 单篇查找栏是临时工具，不写进偏好
  const [findOpen, setFindOpen] = useState(false)
  const [findTerm, setFindTerm] = useState('')
  const [findReplace, setFindReplace] = useState('')
  const [findShowReplace, setFindShowReplace] = useState(false)
  const [findIndex, setFindIndex] = useState(0)

  const titleRef = useRef<HTMLInputElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const findReplaceRef = useRef<HTMLInputElement>(null)
  const previewScrollRef = useRef<HTMLDivElement>(null)
  const sourceWrapRef = useRef<HTMLDivElement>(null)
  const highlightsRef = useRef<HTMLDivElement>(null)
  const probesRef = useRef<HTMLDivElement>(null)
  const outlineRafRef = useRef(0)
  const mirrorRafRef = useRef(0)
  const outlineJumpRef = useRef(0)
  const sourceRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const draftRef = useRef<Draft | null>(null)
  const savedRef = useRef<Draft | null>(null)
  const savingRef = useRef(false)
  const pendingRef = useRef(false)
  const timerRef = useRef<number | undefined>(undefined)
  const firstDirtyRef = useRef(0)
  const aliveRef = useRef(true)
  const openSeqRef = useRef(0)
  const focusTitleRef = useRef(false)
  const flushRef = useRef<() => Promise<void>>(async () => {})
  const errorNotifiedRef = useRef(false)
  // 已删除的笔记：作废所有在途 / 待重试的自动保存，不再对不存在的记录发请求
  const deletedRef = useRef<Set<string>>(new Set())
  // 快速连点两篇笔记时，只有最后一次切换生效
  const switchSeqRef = useRef(0)
  // 结构写操作后重新拉全量，旧响应不得覆盖新数据
  const stateReqRef = useRef(0)

  const loadState = useCallback(async () => {
    const req = ++stateReqRef.current
    try {
      const s = await notebookApi.state()
      if (!aliveRef.current || req !== stateReqRef.current) return
      setFolders(s.folders)
      // 这次请求可能早于刚完成的自动保存：本地时间戳更新时保留新标题 / 摘要，
      // 但不在此恢复服务端已删除的笔记（只遍历服务端返回的列表）。
      setNotes(prev => {
        const local = new Map(prev.map(n => [n.id, n]))
        return s.notes.map(n => {
          const cur = local.get(n.id)
          return cur && String(cur.updated_at) > String(n.updated_at)
            ? {
              ...n, title: cur.title, summary: cur.summary, updated_at: cur.updated_at,
              folder_id: cur.folder_id, sort_order: cur.sort_order,
            }
            : n
        })
      })
      setLoadErr('')
    } catch (e: any) {
      if (aliveRef.current && req === stateReqRef.current) setLoadErr(e?.message || '笔记本加载失败')
    } finally {
      if (aliveRef.current && req === stateReqRef.current) setLoaded(true)
    }
  }, [])
  useEffect(() => { void loadState() }, [loadState])
  useEffect(() => {
    window.addEventListener('wb-refresh', loadState)
    return () => window.removeEventListener('wb-refresh', loadState)
  }, [loadState])

  /* 全局检索：关键词下推服务端，200ms 防抖。停笔前保留上一次结果并标注「正在检索」，
   * 不把正文拉到前端，也不在输入过程中反复清空列表造成闪烁。 */
  const keyword = q.trim()
  useEffect(() => {
    if (!keyword) {
      setSearchState(null); setSearching(false); setSearchErr('')
      return
    }
    let cancelled = false
    setSearching(true)
    setSearchErr('')
    const timer = window.setTimeout(() => {
      notebookApi.search(keyword, SEARCH_LIMIT)
        .then(res => {
          if (cancelled) return
          setSearchState({
            ids: new Set(res.ids),
            snippets: new Map(res.items.map(i => [i.id, i.snippet])),
            hits: new Map(res.items.map(i => [i.id, i.hits])),
            total: res.total,
            truncated: res.truncated,
          })
        })
        .catch((e: any) => {
          if (!cancelled) { setSearchState(null); setSearchErr(e?.message || '检索失败') }
        })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 200)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [keyword, searchTick])

  /* ---------- 实时保存：防抖 650ms、连续输入最长约 3.2s 强制落盘、串行不覆盖 ---------- */
  const flush = useCallback(async (): Promise<void> => {
    if (savingRef.current) { pendingRef.current = true; return }
    const initial = draftRef.current
    if (!initial?.id) return
    savingRef.current = true
    pendingRef.current = false
    try {
      // 一次请求在途时用户继续输入：循环用最新内容再存一次，旧响应不会覆盖新内容
      for (let guard = 0; guard < 50; guard++) {
        const cur = draftRef.current
        if (!cur || cur.id !== initial.id || deletedRef.current.has(cur.id)) break
        if (savedRef.current?.id === cur.id
          && savedRef.current.title === cur.title && savedRef.current.content === cur.content) break
        if (aliveRef.current) setSaveState('saving')
        const res = await notebookApi.saveNote(cur.id, { title: cur.title, content: cur.content })
        savedRef.current = cur
        errorNotifiedRef.current = false
        if (aliveRef.current) {
          // 以服务端返回值为准：别处移动过笔记时，归属与序号也能一起对齐
          setNotes(prev => prev.map(n => n.id === cur.id
            ? {
              ...n, title: res.title, folder_id: res.folder_id, sort_order: res.sort_order,
              updated_at: res.updated_at, summary: res.summary,
            } : n))
          setDetail(prev => prev && prev.id === cur.id
            ? {
              ...prev, title: res.title, content: cur.content, folder_id: res.folder_id,
              sort_order: res.sort_order, updated_at: res.updated_at,
            } : prev)
          setLastSavedAt(res.updated_at)
        }
        const latest = draftRef.current
        if (!latest || latest.id !== cur.id
          || (latest.title === cur.title && latest.content === cur.content)) break
      }
      if (aliveRef.current) setSaveState(prev => prev === 'saving' ? 'saved' : prev)
    } catch (e: any) {
      if (aliveRef.current) {
        // 与删除并发时 PATCH 可能晚于 DELETE 返回 404：笔记已不存在，静默收场
        if (deletedRef.current.has(initial.id)) {
          setSaveState('idle')
        } else {
          setSaveState('error')
          if (!errorNotifiedRef.current) {
            errorNotifiedRef.current = true
            toast('自动保存失败：' + (e?.message || '稍后会自动重试'), 'error')
          }
          window.clearTimeout(timerRef.current)
          timerRef.current = window.setTimeout(() => void flushRef.current(), 3000)
        }
      }
    } finally {
      savingRef.current = false
      if (pendingRef.current && draftRef.current?.id) {
        pendingRef.current = false
        window.setTimeout(() => void flushRef.current(), 0)
      }
    }
  }, [])
  flushRef.current = flush

  const scheduleSave = useCallback(() => {
    const id = draftRef.current?.id
    if (!id || deletedRef.current.has(id)) return
    const stamp = Date.now()
    if (!firstDirtyRef.current) firstDirtyRef.current = stamp
    window.clearTimeout(timerRef.current)
    const delay = stamp - firstDirtyRef.current >= 3200 ? 0 : 650
    timerRef.current = window.setTimeout(() => {
      firstDirtyRef.current = 0
      void flushRef.current()
    }, delay)
  }, [])

  const changeDraft = useCallback((patch: Partial<Pick<Draft, 'title' | 'content'>>) => {
    const cur = draftRef.current
    if (!cur || deletedRef.current.has(cur.id)) return
    const next = { ...cur, ...patch }
    draftRef.current = next
    setDraft(next)
    setSaveState('dirty')
    scheduleSave()
  }, [scheduleSave])

  /* 卸载 / 切到隐藏标签页时兜底保存；⌘/Ctrl+S 立即保存 */
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      window.clearTimeout(timerRef.current)
      cancelAnimationFrame(outlineRafRef.current)
      cancelAnimationFrame(mirrorRafRef.current)
      void flushRef.current()
    }
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase()
      // ⌘/Ctrl + \ 专注模式：一次收起两栏，再按恢复；窄屏三栏已纵向堆叠，不生效
      if ((e.metaKey || e.ctrlKey) && (key === '\\' || e.code === 'Backslash')) {
        if (narrowRef.current) return
        e.preventDefault()
        const both = railRef.current.folders && railRef.current.list
        setRail(both ? { folders: false, list: false } : { folders: true, list: true })
        setPeek(null)
        setTip(null)
        return
      }
      if ((e.metaKey || e.ctrlKey) && key === 's') {
        e.preventDefault()
        window.clearTimeout(timerRef.current)
        firstDirtyRef.current = 0
        void flushRef.current()
        return
      }
      // 笔记本是编辑型页面：只要打开了笔记就接管 ⌘F / ⌘H。
      // 排版预览区 / 目录树是不可聚焦元素，按事件 target 判断会漏掉，落到浏览器原生查找。
      if ((e.metaKey || e.ctrlKey) && (key === 'f' || key === 'h')) {
        if (document.querySelector('.modal-mask') || !draftRef.current?.id) return
        e.preventDefault()
        setFindShowReplace(key === 'h')
        setFindOpen(true)
        setMode('source')
        window.setTimeout(() => findInputRef.current?.focus(), 0)
      }
    }
    const onHide = () => { if (document.visibilityState === 'hidden') void flushRef.current() }
    window.addEventListener('keydown', onKey)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('visibilitychange', onHide)
    }
  }, [])

  /* 选中笔记变化：拉正文。切笔记前先落盘，详情只认最后一次请求，避免竞态覆盖编辑内容 */
  useEffect(() => {
    if (!loaded) return
    if (!selectedId) {
      setDraft(null); setDetail(null); draftRef.current = null; savedRef.current = null
      setNoteLoading(false)
      return
    }
    let cancelled = false
    const seq = ++openSeqRef.current
    setNoteLoading(true)
    notebookApi.note(selectedId)
      .then(d => {
        if (cancelled || seq !== openSeqRef.current || !aliveRef.current) return
        const next: Draft = { id: d.id, title: d.title || '', content: d.content || '' }
        draftRef.current = next
        savedRef.current = { ...next }
        setDraft(next)
        setDetail(d)
        setLastSavedAt('')
        setSaveState('idle')
        setNoteLoading(false)
        if (focusTitleRef.current) {
          focusTitleRef.current = false
          window.setTimeout(() => titleRef.current?.focus(), 0)
        }
      })
      .catch((e: any) => {
        if (cancelled || !aliveRef.current) return
        setNoteLoading(false)
        setDraft(null); setDetail(null); draftRef.current = null; savedRef.current = null
        setSelectedId('')
        if (/不存在/.test(String(e?.message || ''))) {
          void loadState()
          toast('笔记已在别处删除，列表已刷新')
        } else {
          toast('笔记加载失败：' + (e?.message || '未知错误'), 'error')
        }
      })
    return () => { cancelled = true }
  }, [loaded, selectedId, setSelectedId, loadState])

  const selectNote = useCallback(async (id: string) => {
    setPeek(null)
    setTip(null)
    if (id === selectedId || deletedRef.current.has(id)) return
    const seq = ++switchSeqRef.current
    window.clearTimeout(timerRef.current)
    firstDirtyRef.current = 0
    // 先把旧笔记的未保存内容落盘，再清空编辑态：切换期间不会把 A 的正文误当成 B 显示
    await flushRef.current()
    // 期间又点了别的笔记时放弃本次，避免旧切换清空新笔记的草稿
    if (seq !== switchSeqRef.current || !aliveRef.current) return
    draftRef.current = null
    savedRef.current = null
    setDraft(null)
    setDetail(null)
    setLastSavedAt('')
    setSaveState('idle')
    setSelectedId(id)
  }, [selectedId, setSelectedId])

  /* 恢复的目录 / 笔记可能已被删除，回到安全视图而不是留一片空白 */
  useEffect(() => {
    if (!loaded) return
    if (![ALL, NONE, RECENT].includes(folderKey) && !folders.some(f => f.id === folderKey)) setFolderKey(ALL)
  }, [loaded, folders, folderKey, setFolderKey])
  useEffect(() => {
    if (!loaded || !selectedId) return
    if (!notes.some(n => n.id === selectedId)) setSelectedId('')
  }, [loaded, notes, selectedId, setSelectedId])

  /* ---------- 派生数据 ---------- */
  const roots = useMemo(() => folders.filter(f => !f.parent_id)
    .sort((a, b) => a.sort_order - b.sort_order), [folders])
  const childrenOf = useCallback((id: string) => folders.filter(f => f.parent_id === id)
    .sort((a, b) => a.sort_order - b.sort_order), [folders])
  const folderName = useCallback((id: string) => folders.find(f => f.id === id)?.name || '', [folders])
  const isOrphan = useCallback((n: NbNote) => !n.folder_id || !folders.some(f => f.id === n.folder_id), [folders])
  const recentSet = useMemo(() => new Set(
    [...notes].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .slice(0, RECENT_LIMIT).map(n => n.id),
  ), [notes])
  const countOf = useCallback((key: string) => {
    if (key === ALL) return notes.length
    if (key === NONE) return notes.filter(isOrphan).length
    if (key === RECENT) return Math.min(RECENT_LIMIT, notes.length)
    const ids = [key, ...childrenOf(key).map(c => c.id)]
    return notes.filter(n => ids.includes(n.folder_id)).length
  }, [notes, isOrphan, childrenOf])

  const notesOfFolder = useCallback((key: string) => notes.filter(n => {
    if (key === ALL) return true
    if (key === NONE) return isOrphan(n)
    if (key === RECENT) return recentSet.has(n.id)
    return [key, ...childrenOf(key).map(c => c.id)].includes(n.folder_id)
  }), [notes, isOrphan, recentSet, childrenOf])

  const sortNotes = useCallback((list: NbNote[]) => {
    const sorted = [...list]
    if (sortKey === 'custom') {
      sorted.sort((a, b) => (a.sort_order - b.sort_order)
        || String(b.updated_at).localeCompare(String(a.updated_at)))
    } else if (sortKey === 'title') {
      sorted.sort((a, b) => noteTitle(a).localeCompare(noteTitle(b), 'zh-CN'))
    } else {
      const field = sortKey === 'created' ? 'created_at' : 'updated_at'
      sorted.sort((a, b) => String(a[field] || '').localeCompare(String(b[field] || '')))
    }
    if (sortKey !== 'custom' && sortDir === 'desc') sorted.reverse()
    return sorted
  }, [sortKey, sortDir])

  const visibleNotes = useMemo(() => {
    // 正文命中由服务端给出 id 集合；当前目录筛选只做交集，切目录不重新请求
    let list = notesOfFolder(folderKey)
    if (keyword) list = searchState ? list.filter(n => searchState.ids.has(n.id)) : []
    return sortNotes(list)
  }, [notesOfFolder, folderKey, keyword, searchState, sortNotes])

  /** 切目录时默认打开该目录的第一篇；重复点当前目录则保留手动选中的那一篇。
   *  「第一篇」跟随列表当前的排序与检索结果，所见即所得；检索在途时退回目录全量。
   *  只在用户主动切换目录时触发，刷新后仍恢复上次打开的笔记。 */
  const chooseFolder = useCallback((key: string) => {
    setPeek(null)
    setTip(null)
    if (key === folderKey) return
    let pool = notesOfFolder(key)
    if (keyword && searchState) pool = pool.filter(n => searchState.ids.has(n.id))
    const first = sortNotes(pool)[0]
    setFolderKey(key)
    void selectNote(first?.id || '')
  }, [folderKey, notesOfFolder, keyword, searchState, sortNotes, setFolderKey, selectNote])

  /* ---------- 图标条折叠 / hover 飞出 ----------
   * rail 与 peek 是两个兄弟节点（peek 绝对定位挂在 shell 上），因此进入/离开都带
   * 一点延迟，鼠标跨过两者之间的空隙时不会闪；flyout 一出现就取消收起计时。 */
  const clearPeekTimer = useCallback(() => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current)
    peekTimer.current = null
  }, [])
  const closePeek = useCallback(() => {
    clearPeekTimer()
    setPeek(null)
    setTip(null)
  }, [clearPeekTimer])
  const keepPeek = useCallback((key: 'folders' | 'list') => {
    clearPeekTimer()
    setPeek(key)
  }, [clearPeekTimer])
  const schedulePeek = useCallback((key: 'folders' | 'list', delay: number) => {
    if (narrowRef.current) return
    clearPeekTimer()
    peekTimer.current = window.setTimeout(() => { setPeek(key); setTip(null) }, delay)
  }, [clearPeekTimer])
  const schedulePeekClose = useCallback(() => {
    clearPeekTimer()
    peekTimer.current = window.setTimeout(() => setPeek(null), PEEK_OUT_DELAY)
  }, [clearPeekTimer])
  const toggleRail = useCallback((key: 'folders' | 'list') => {
    if (narrowRef.current) return
    setRail(m => ({ ...m, [key]: !m[key] }))
    closePeek()
  }, [setRail, closePeek])
  /** 键盘用户：在图标上按 → 飞出完整栏并把焦点送进去，Tab 顺序紧挨该栏。 */
  const openPeekByKeyboard = useCallback((key: 'folders' | 'list') => {
    clearPeekTimer()
    setTip(null)
    setPeek(key)
    window.setTimeout(() => peekRef.current?.querySelector<HTMLElement>('button, input')?.focus(), 0)
  }, [clearPeekTimer])
  const showTip = useCallback((el: HTMLElement, text: string) => {
    const r = el.getBoundingClientRect()
    setTip({ text, x: r.right + 10, y: r.top + r.height / 2 })
  }, [])

  useEffect(() => () => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current)
  }, [])
  useEffect(() => {
    if (!peek) return
    const pane = peek === 'folders' ? folderPaneRef.current : listPaneRef.current
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (peekRef.current?.contains(t) || pane?.contains(t)) return
      closePeek()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePeek() }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [peek, closePeek])
  /** 焦点离开「图标条 + flyout」这一整组时收起，键盘操作不会留下悬浮层。 */
  const onRailGroupBlur = (key: 'folders' | 'list') => (e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null
    const pane = key === 'folders' ? folderPaneRef.current : listPaneRef.current
    if (next && (peekRef.current?.contains(next) || pane?.contains(next))) return
    schedulePeekClose()
  }

  /* ---------- 导入 / 导出 ---------- */
  const hasFolder = ![ALL, NONE, RECENT].includes(folderKey) && folders.some(f => f.id === folderKey)
  const importTargetId = hasFolder ? folderKey : ''
  const importTargetLabel = hasFolder ? (folderName(folderKey) || '未分类') : '未分类'
  const ioCounts: Record<IoScope, number> = {
    note: selectedId && notes.some(n => n.id === selectedId) ? 1 : 0,
    list: visibleNotes.length,
    folder: hasFolder ? notesOfFolder(folderKey).length : 0,
    all: notes.length,
  }

  const runExport = useCallback(async (scope: IoScope, format: IoFormat) => {
    if (ioBusy) return
    let req: NbExportRequest
    if (scope === 'folder') req = { format, scope: 'folder', folder_id: folderKey }
    else if (scope === 'all') req = { format, scope: 'all' }
    else {
      const ids = scope === 'note'
        ? (selectedId ? [selectedId] : [])
        : visibleNotes.slice(0, 1000).map(n => n.id)
      if (!ids.length) { toast('当前没有可导出的笔记', 'error'); return }
      req = { format, scope: 'notes', ids }
    }
    setIoBusy(true)
    try {
      const mode = await notebookApi.exportNotes(req)
      toast(mode === 'printed'
        ? '已打开打印窗口，选择「另存为 PDF」'
        : `已导出 ${format === 'md' ? 'Markdown' : 'PDF'}`)
      setExportDialog(null)
    } catch (e: any) {
      toast('导出失败：' + (e?.message || '未知错误'), 'error')
    } finally { setIoBusy(false) }
  }, [ioBusy, selectedId, visibleNotes, folderKey])

  const runImport = useCallback(async (items: NbImportFile[], keepFolders: boolean) => {
    if (ioBusy || !items.length) return
    setIoBusy(true)
    try {
      const res = await notebookApi.importNotes(items, importTargetId, keepFolders)
      toast(`已导入 ${res.notes} 篇笔记${res.assets ? ` · ${res.assets} 个附件` : ''}${res.folders ? ` · 新建 ${res.folders} 个目录` : ''}`)
      if (res.warnings.length) toast(`部分内容未处理：${res.warnings.slice(0, 2).join('；')}`, 'error')
      setImportOpen(false)
      await loadState()
      // 导入后立即打开第一篇；同时把视图切到目标目录，避免列表与编辑区指向不同范围
      if (res.first_note_id) {
        if (importTargetId) setFolderKey(importTargetId)
        else if (folderKey !== ALL && folderKey !== NONE) setFolderKey(NONE)
        void selectNote(res.first_note_id)
      }
    } catch (e: any) {
      toast('导入失败：' + (e?.message || '未知错误'), 'error')
    } finally { setIoBusy(false) }
  }, [ioBusy, importTargetId, folderKey, loadState, selectNote, setFolderKey])

  /* ---------- 单篇查找 / 替换 ---------- */
  const findMatches = useMemo(
    () => matchRanges(draft?.content || '', findTerm.trim()),
    [draft?.content, findTerm],
  )
  // 正文被编辑后匹配数可能变少，别让计数停在「4 / 2」这种越界状态
  useEffect(() => {
    if (findMatches.length && findIndex >= findMatches.length) setFindIndex(0)
  }, [findMatches.length, findIndex])

  /** 镜像层与 textarea 逐字对齐：同步滚动位置与滚动条占位宽度，保证折行位置一致。 */
  const syncMirrors = useCallback(() => {
    const ta = sourceRef.current
    const wrap = sourceWrapRef.current
    if (!ta || !wrap) return
    // textarea 的滚动条会吃掉内容宽度；镜像层右侧收缩同样宽度，折行才不会错开
    wrap.style.setProperty('--nb-sb', `${Math.max(0, ta.offsetWidth - ta.clientWidth)}px`)
    for (const layer of [highlightsRef.current, probesRef.current]) {
      if (!layer) continue
      layer.scrollTop = ta.scrollTop
      layer.scrollLeft = ta.scrollLeft
    }
  }, [])

  /** 用镜像层元素的真实位置滚动：rect 已包含折行、padding 与真实行高。 */
  const scrollToMirror = useCallback((selector: string, layer: HTMLDivElement | null) => {
    const ta = sourceRef.current
    const target = layer?.querySelector<HTMLElement>(selector)
    if (!ta || !target) return false
    const rect = target.getBoundingClientRect()
    const top = rect.top - ta.getBoundingClientRect().top + ta.scrollTop
      - ta.clientHeight / 2 + rect.height / 2
    ta.scrollTop = Math.max(0, top)
    return true
  }, [])

  /** 在源码区选中并滚到目标位置，但绝不抢焦点：查找栏要能连续按 Enter 跳下一个，
   *  否则回车会作用在 textarea 上，把选中的匹配文本替换成换行，正文直接被改坏。 */
  const revealInSource = useCallback((start: number, end: number, target?: {
    matchIndex?: number; outlineOffset?: number
  }) => {
    const ta = sourceRef.current
    if (!ta) return
    ta.setSelectionRange(start, end)
    syncMirrors()
    let ok = false
    if (target?.matchIndex !== undefined) {
      ok = scrollToMirror(`[data-match-index="${target.matchIndex}"]`, highlightsRef.current)
    } else if (target?.outlineOffset !== undefined) {
      ok = scrollToMirror(`[data-outline-offset="${target.outlineOffset}"]`, probesRef.current)
    }
    if (!ok) {
      // 镜像层尚未渲染时（如刚切到源码模式）退回估算，保证不会完全不滚
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 26
      const line = ta.value.slice(0, start).split('\n').length - 1
      ta.scrollTop = Math.max(0, line * lh + 20 - ta.clientHeight / 2)
    }
    syncMirrors()
  }, [syncMirrors, scrollToMirror])

  const focusMatch = useCallback((index: number, ranges?: MatchRange[]) => {
    const m = (ranges || findMatches)[index]
    if (!m) return
    revealInSource(m.start, m.end, { matchIndex: index })
  }, [findMatches, revealInSource])

  const stepMatch = useCallback((delta: number) => {
    if (!findMatches.length) return
    const next = (findIndex + delta + findMatches.length) % findMatches.length
    setFindIndex(next)
    focusMatch(next)
  }, [findMatches, findIndex, focusMatch])

  const openFind = (withReplace: boolean) => {
    setFindShowReplace(withReplace)
    setFindOpen(true)
    setMode('source')
    window.setTimeout(() => findInputRef.current?.focus(), 0)
  }

  const closeFind = useCallback(() => {
    setFindOpen(false)
    const ta = sourceRef.current
    const m = findMatches[findIndex]
    // 只把选区折叠到命中处，不改滚动：focus 时浏览器自然把光标带进视口
    if (ta && m) ta.setSelectionRange(m.start, m.start)
    window.setTimeout(() => sourceRef.current?.focus(), 0)
  }, [findMatches, findIndex])

  // 镜像层尺寸 / 内容变化后重新对齐滚动与滚动条占位
  useEffect(() => {
    if (mode !== 'source') return
    const ta = sourceRef.current
    if (!ta) return
    const ro = new ResizeObserver(syncMirrors)
    ro.observe(ta)
    return () => ro.disconnect()
  }, [mode, syncMirrors])
  useEffect(() => {
    syncMirrors()
  }, [draft?.content, findTerm, findOpen, mode, outlineOpen, outlineWidth, syncMirrors])

  // 焦点在目录树 / 正文 / 按钮上时，Esc 同样能收起查找栏；浮层优先自己处理
  useEffect(() => {
    if (!findOpen) return
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (document.querySelector('.modal-mask') || hasPopover()) return
      e.preventDefault()
      closeFind()
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [findOpen, closeFind])

  const replaceOneInNote = () => {
    const m = findMatches[findIndex]
    const cur = draftRef.current
    const term = findTerm.trim()
    if (!m || !cur || !term) return
    const next = cur.content.slice(0, m.start) + findReplace + cur.content.slice(m.end)
    changeDraft({ content: next })
    // 从替换文本之后找下一处：替换值里又含关键词时不会原地反复替换同一段
    const after = m.start + findReplace.length
    const all = matchRanges(next, term)
    let idx = all.findIndex(x => x.start >= after)
    if (idx < 0) idx = 0
    setFindIndex(idx)
    window.setTimeout(() => focusMatch(idx, all), 0)
  }

  const replaceAllInNote = () => {
    const cur = draftRef.current
    const term = findTerm.trim()
    if (!cur || !term || !findMatches.length) return
    // 函数式替换值：输入里的 $& / \1 一律按字面量写入，不被当成替换模式
    const re = new RegExp(escapeRegExp(term), 'gi')
    changeDraft({ content: cur.content.replace(re, () => findReplace) })
    setFindIndex(0)
    toast(`已替换 ${findMatches.length} 处`)
  }

  /* ---------- 目录索引：层级、折叠、跳转与当前位置高亮 ---------- */
  const outline = useMemo(() => parseOutline(draft?.content || ''), [draft?.content])
  const visibleOutline = useMemo(() => {
    const out: OutlineItem[] = []
    let hiddenBelow: number | null = null
    for (const item of outline) {
      if (hiddenBelow !== null) {
        if (item.level > hiddenBelow) continue
        hiddenBelow = null
      }
      out.push(item)
      if (outlineCollapsed.has(item.offset)) hiddenBelow = item.level
    }
    return out
  }, [outline, outlineCollapsed])

  // 换一篇笔记时重置折叠与高亮，避免把上一篇的展开状态带过来
  useEffect(() => {
    setOutlineCollapsed(new Set())
    setActiveOutlineOffset(-1)
  }, [selectedId])

  const toggleOutline = (offset: number) => setOutlineCollapsed(prev => {
    const next = new Set(prev)
    if (next.has(offset)) next.delete(offset)
    else next.add(offset)
    return next
  })

  /** 光标移动时以光标所在章节为准 */
  const syncActiveFromCaret = useCallback(() => {
    const ta = sourceRef.current
    if (!ta) return
    const pos = ta.selectionStart
    let active = -1
    for (const item of outline) {
      if (item.offset <= pos) active = item.offset
      else break
    }
    setActiveOutlineOffset(active)
  }, [outline])

  /** 源码滚动时按视口顶部所在章节高亮：探针 rect 天然处理长行折行 */
  const syncActiveFromSourceScroll = useCallback(() => {
    const ta = sourceRef.current
    if (!ta || Date.now() < outlineJumpRef.current) return
    syncMirrors()
    const probes = probesRef.current?.querySelectorAll<HTMLElement>('[data-outline-offset]')
    if (!probes?.length) return
    // 判定线放在视口上部：内容不足以把末尾标题滚到顶端时，它已经清晰可见就该算当前章节
    const line = ta.getBoundingClientRect().top + Math.min(120, ta.clientHeight * 0.35)
    let active = Number(probes[0].dataset.outlineOffset)
    for (const p of probes) {
      if (p.getBoundingClientRect().top <= line) active = Number(p.dataset.outlineOffset)
      else break
    }
    setActiveOutlineOffset(active)
  }, [syncMirrors])

  const onSourceScroll = () => {
    syncMirrors()
    cancelAnimationFrame(mirrorRafRef.current)
    mirrorRafRef.current = requestAnimationFrame(syncActiveFromSourceScroll)
  }

  const syncActiveFromPreview = (container: HTMLDivElement) => {
    // 点击目录触发的平滑滚动期间不要改写高亮，否则刚点的那一项会立刻被路径上的标题顶掉
    if (Date.now() < outlineJumpRef.current) return
    const heads = Array.from(container.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'))
    if (!heads.length || !outline.length) return
    const line = container.getBoundingClientRect().top + Math.min(120, container.clientHeight * 0.35)
    let idx = 0
    for (let i = 0; i < heads.length; i++) {
      if (heads[i].getBoundingClientRect().top <= line) idx = i
      else break
    }
    // 按渲染顺序对应大纲序号，重复标题也不会跳错
    const item = outline[Math.min(idx, outline.length - 1)]
    if (item) setActiveOutlineOffset(item.offset)
  }

  const onPreviewScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const container = e.currentTarget
    cancelAnimationFrame(outlineRafRef.current)
    outlineRafRef.current = requestAnimationFrame(() => syncActiveFromPreview(container))
  }

  const jumpToOutline = (item: OutlineItem) => {
    setActiveOutlineOffset(item.offset)
    if (mode === 'source') {
      if (!sourceRef.current) return
      // 跳转用探针的真实位置；短暂抑制滚动同步，避免刚点的项被视口顶部章节顶掉
      outlineJumpRef.current = Date.now() + 300
      revealInSource(item.offset, item.offset + item.lineLength, { outlineOffset: item.offset })
      return
    }
    const container = previewScrollRef.current
    if (!container) return
    outlineJumpRef.current = Date.now() + 700
    const heads = Array.from(container.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'))
    // 按大纲序号对应渲染节点，重复标题不会跳到第一个；序号缺失再退回文字匹配
    const target = heads[item.index] || heads.find(h => (h.textContent || '').trim() === item.text)
    if (!target) return
    const top = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
    container.scrollTo({ top: Math.max(0, top - 16), behavior: 'smooth' })
  }

  /* ---------- 全局检索结果的全量替换 ---------- */
  const openReplaceAll = () => {
    const kw = q.trim()
    const targets = keyword ? visibleNotes.map(n => n.id) : []
    if (!kw || !targets.length || !searchState) return
    const scope = folderKey === ALL ? '全部笔记'
      : folderKey === RECENT ? '最近编辑'
        : folderKey === NONE ? '未分类' : (folderName(folderKey) || '当前目录')
    setConfirm({
      text: `把「${scope}」检索结果中 ${targets.length} 篇笔记正文里的「${kw}」全部替换为「${replaceTerm || '（清空）'}」？只改正文、不改标题，且不可撤销。`,
      confirmText: '全部替换',
      action: async () => {
        // 先落盘当前笔记，避免服务端替换把这段未保存的输入覆盖掉
        window.clearTimeout(timerRef.current)
        firstDirtyRef.current = 0
        await flushRef.current()
        const currentId = draftRef.current?.id || ''
        const res = await notebookApi.replaceAll(kw, replaceTerm, targets)
        if (currentId && res.ids.includes(currentId)) {
          const d = await notebookApi.note(currentId)
          const next: Draft = { id: d.id, title: d.title || '', content: d.content || '' }
          draftRef.current = next
          savedRef.current = { ...next }
          setDraft(next)
          setDetail(d)
          setLastSavedAt('')
          setSaveState('idle')
        }
        void loadState()
        setSearchTick(t => t + 1)
        toast(`已替换 ${res.notes} 篇笔记中的 ${res.hits} 处`)
      },
    })
  }

  /* ---------- 图片插入 ---------- */
  const insertRefs = useCallback((refs: string[], at?: { start: number; end: number }) => {
    const cur = draftRef.current
    if (!cur || !refs.length) return
    const el = sourceRef.current
    const current = el?.value ?? cur.content
    const dirty = current !== cur.content
    const start = Math.min(dirty ? (el?.selectionStart ?? current.length)
      : (at?.start ?? el?.selectionStart ?? current.length), current.length)
    const end = Math.min(dirty ? (el?.selectionEnd ?? current.length)
      : (at?.end ?? el?.selectionEnd ?? current.length), current.length)
    const lead = current.slice(0, start).trim() ? '\n\n' : ''
    const tail = current.slice(end).trim() ? '\n\n' : '\n'
    const insertion = refs.join('\n\n')
    changeDraft({ content: current.slice(0, start) + lead + insertion + tail + current.slice(end) })
    const caret = start + lead.length + insertion.length
    window.setTimeout(() => {
      if (!el) return
      el.focus()
      try { el.selectionStart = el.selectionEnd = Math.min(caret, el.value.length) } catch { /* 元素已卸载 */ }
    }, 0)
    if (!el) toast('已插入到文末，切回源码可调整位置')
  }, [changeDraft])

  const uploadAndInsert = useCallback(async (files: File[], at?: { start: number; end: number }) => {
    const images = files.filter(f => f.type.startsWith('image/'))
    const targetId = draftRef.current?.id
    if (!images.length || !targetId) return
    setUploading('正在上传图片…')
    try {
      const refs: string[] = []
      for (const file of images) {
        const res = await notebookApi.uploadImage(file)
        refs.push(`![${mdAlt(file.name || '截图')}](${res.url})`)
      }
      // 上传是异步的：期间切走或删掉笔记时，绝不把图片写进另一篇正文
      if (draftRef.current?.id !== targetId || deletedRef.current.has(targetId)) {
        toast('图片已上传，但笔记已切换或删除，未插入正文', 'error')
        return
      }
      insertRefs(refs, at)
      toast(`已插入 ${refs.length} 张图片`)
    } catch (e: any) {
      toast('图片上传失败：' + (e?.message || '未知错误'), 'error')
    } finally {
      setUploading('')
    }
  }, [insertRefs])

  const onSourcePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.items)
      .filter(i => i.type.startsWith('image/'))
      .map(i => i.getAsFile())
      .filter((f): f is File => !!f)
    if (!files.length) return
    e.preventDefault()
    void uploadAndInsert(files, { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })
  }

  /* ---------- 目录操作 ---------- */
  const submitFolderForm = async () => {
    const form = folderForm
    if (!form) return
    const name = form.name.trim()
    if (!name) { toast('目录名不能为空', 'error'); return }
    try {
      if (form.id) {
        await notebookApi.renameFolder(form.id, name)
        setFolders(prev => prev.map(f => f.id === form.id ? { ...f, name } : f))
      } else {
        const created = await notebookApi.createFolder(name, form.parentId)
        setFolders(prev => [...prev, created])
        if (form.parentId) setCollapsed(m => ({ ...m, [form.parentId]: false }))
        chooseFolder(created.id)
      }
      setFolderForm(null)
      void loadState()
      toast(form.id ? '目录已重命名' : '目录已创建')
    } catch (e: any) {
      if (/不存在/.test(String(e?.message || ''))) {
        setFolderForm(null)
        void loadState()
        toast('目录已在别处删除，列表已刷新')
        return
      }
      toast(e?.message || '操作失败', 'error')
    }
  }

  const removeFolder = (f: NbFolder) => {
    const kids = childrenOf(f.id)
    setConfirm({
      text: kids.length
        ? `删除目录「${f.name}」及其 ${kids.length} 个子目录？其中的笔记会保留并移入未分类。`
        : `删除目录「${f.name}」？其中的笔记会保留并移入未分类。`,
      action: async () => {
        await notebookApi.deleteFolder(f.id)
        const removed = new Set([f.id, ...kids.map(k => k.id)])
        setFolders(prev => prev.filter(x => !removed.has(x.id)))
        setNotes(prev => prev.map(n => removed.has(n.folder_id) ? { ...n, folder_id: '' } : n))
        setDetail(prev => prev && removed.has(prev.folder_id) ? { ...prev, folder_id: '' } : prev)
        if (removed.has(folderKey)) setFolderKey(ALL)
        // 以服务端为准：确认弹窗打开期间新增的子目录、迁移笔记的新序号都一并校准
        void loadState()
        toast('目录已删除，笔记已移入未分类')
      },
    })
  }

  const dropOnFolder = async (target: NbFolder, position: 'before' | 'after') => {
    const moved = dragFolder
    setDragFolder(null); setDropFolder(null)
    if (!moved || moved === target.id) return
    const parentId = target.parent_id
    if (folders.find(f => f.id === moved)?.parent_id !== parentId) return
    const ids = (parentId ? childrenOf(parentId) : roots).map(f => f.id)
    const from = ids.indexOf(moved), to = ids.indexOf(target.id)
    if (from < 0 || to < 0) return
    const [movedId] = ids.splice(from, 1)
    const insertAt = to + (position === 'after' ? 1 : 0) - (from < to ? 1 : 0)
    ids.splice(insertAt, 0, movedId)
    try {
      await notebookApi.reorderFolders(parentId, ids)
      const order = new Map(ids.map((id, i) => [id, i]))
      setFolders(prev => prev.map(f => order.has(f.id) ? { ...f, sort_order: order.get(f.id)! } : f))
      void loadState()
    } catch (e: any) { toast(e?.message || '排序失败', 'error') }
  }

  const folderDropMark = (e: React.DragEvent, f: NbFolder): DropMark => {
    if (!dragFolder || dragFolder === f.id) return null
    if (folders.find(x => x.id === dragFolder)?.parent_id !== f.parent_id) return null
    const rect = e.currentTarget.getBoundingClientRect()
    return { id: f.id, position: e.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
  }

  /* ---------- 笔记操作 ---------- */
  const createNote = async () => {
    const target = [ALL, NONE, RECENT].includes(folderKey) ? '' : folderKey
    try {
      const d = await notebookApi.createNote(target)
      const meta: NbNote = {
        id: d.id, folder_id: d.folder_id, title: d.title, summary: '',
        sort_order: d.sort_order, created_at: d.created_at, updated_at: d.updated_at,
      }
      setNotes(prev => [meta, ...prev])
      focusTitleRef.current = true
      void selectNote(d.id)
      void loadState()
    } catch (e: any) { toast(e?.message || '新建失败', 'error') }
  }

  const removeNote = (n: NbNote) => setConfirm({
    text: `删除笔记「${noteTitle(n)}」？正文会一并删除，此操作不可撤销。`,
    action: async () => {
      const isCurrent = selectedId === n.id || draftRef.current?.id === n.id
      // 先暂停这篇笔记的自动保存，避免 DELETE 与 PATCH 并发；
      // 编辑态保留到删除成功才清空，请求失败时不会丢掉未保存的正文。
      deletedRef.current.add(n.id)
      window.clearTimeout(timerRef.current)
      firstDirtyRef.current = 0
      pendingRef.current = false
      try {
        await notebookApi.deleteNote(n.id)
      } catch (e: any) {
        deletedRef.current.delete(n.id)
        if (isCurrent && draftRef.current?.id === n.id) scheduleSave()
        throw e
      }
      switchSeqRef.current += 1
      if (isCurrent) {
        errorNotifiedRef.current = false
        draftRef.current = null
        savedRef.current = null
        setDraft(null)
        setDetail(null)
        setLastSavedAt('')
        setSaveState('idle')
        setNoteLoading(false)
        setSelectedId('')
      }
      setNotes(prev => prev.filter(x => x.id !== n.id))
      void loadState()
      toast('笔记已删除')
    },
  })

  const dropOnNote = async (target: NbNote, position: 'before' | 'after') => {
    const moved = dragNote
    setDragNote(null); setDropNote(null)
    if (!moved || moved === target.id || sortKey !== 'custom') return
    const src = notes.find(n => n.id === moved)
    if (!src || src.folder_id !== target.folder_id) return
    try {
      const res = await notebookApi.reorderNotes({
        folder_id: target.folder_id, moved_id: moved, target_id: target.id, position,
      })
      const order = new Map(res.items.map(i => [i.id, i.sort_order]))
      setNotes(prev => prev.map(n => order.has(n.id) ? { ...n, sort_order: order.get(n.id)! } : n))
      void loadState()
    } catch (e: any) { toast(e?.message || '排序失败', 'error') }
  }

  const noteDropMark = (e: React.DragEvent, n: NbNote): DropMark => {
    if (!dragNote || dragNote === n.id || sortKey !== 'custom') return null
    if (notes.find(x => x.id === dragNote)?.folder_id !== n.folder_id) return null
    const rect = e.currentTarget.getBoundingClientRect()
    return { id: n.id, position: e.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
  }

  const moveNote = async (target: string) => {
    if (!moveId) return
    try {
      const res = await notebookApi.saveNote(moveId, { folder_id: target })
      setNotes(prev => prev.map(n => n.id === moveId
        ? { ...n, folder_id: target, sort_order: res.sort_order, updated_at: res.updated_at } : n))
      setDetail(prev => prev && prev.id === moveId
        ? { ...prev, folder_id: target, sort_order: res.sort_order, updated_at: res.updated_at } : prev)
      setMoveId(null)
      void loadState()
      toast(target ? '笔记已移动到目录' : '笔记已移出目录')
    } catch (e: any) {
      if (/不存在/.test(String(e?.message || ''))) {
        setMoveId(null)
        void loadState()
        toast('笔记或目录已在别处删除，列表已刷新')
        return
      }
      toast(e?.message || '移动失败', 'error')
    }
  }

  /** 删除确认统一收口：只有真正成功才关弹窗，失败留在原地供重试；
   *  服务端返回「不存在」说明别处已删除，按成功处理并刷新列表，不再弹二次错误。 */
  const runConfirm = async (spec: ConfirmSpec) => {
    try {
      await spec.action()
      setConfirm(null)
    } catch (e: any) {
      if (/不存在/.test(String(e?.message || ''))) {
        void loadState()
        setConfirm(null)
        toast('该条目已不存在，列表已刷新')
        return
      }
      throw e
    }
  }

  /* ---------- 渲染小部件 ---------- */
  const renderFolderRow = (f: NbFolder, child = false) => {
    const kids = child ? [] : childrenOf(f.id)
    const open = !collapsed[f.id]
    const mark = dropFolder && dropFolder.id === f.id ? dropFolder.position : null
    return (
      <React.Fragment key={f.id}>
        <div role="button" tabIndex={0} draggable
          className={`nb-tree-item ${child ? 'nb-tree-child' : ''} ${folderKey === f.id ? 'is-active' : ''} ${dragFolder === f.id ? 'is-dragging' : ''} ${mark === 'before' ? 'is-drop-before' : ''} ${mark === 'after' ? 'is-drop-after' : ''}`}
          aria-current={folderKey === f.id ? 'true' : undefined}
          title={`${f.name} · 点击进入并打开第一篇，拖动调整顺序`}
          onClick={() => chooseFolder(f.id)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseFolder(f.id) } }}
          onDragStart={e => {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', f.id)
            setDragFolder(f.id)
          }}
          onDragEnd={() => { setDragFolder(null); setDropFolder(null) }}
          onDragOver={e => {
            const m = folderDropMark(e, f)
            if (m) { e.preventDefault(); setDropFolder(m) }
          }}
          onDragLeave={() => setDropFolder(m => m?.id === f.id ? null : m)}
          onDrop={e => {
            const m = folderDropMark(e, f)
            if (!m) return
            e.preventDefault()
            void dropOnFolder(f, m.position)
          }}>
          <button type="button" className={`nb-tree-caret ${kids.length ? '' : 'is-empty'}`}
            aria-label={open ? `折叠 ${f.name}` : `展开 ${f.name}`}
            aria-expanded={kids.length ? open : undefined}
            onClick={e => {
              e.stopPropagation()
              if (kids.length) setCollapsed(m => ({ ...m, [f.id]: !m[f.id] }))
            }}>{kids.length ? (open ? '▾' : '▸') : '·'}</button>
          <span className="nb-tree-grip" aria-hidden="true">⠿</span>
          <span className="nb-tree-name">{f.name}</span>
          <span className="nb-tree-count">{countOf(f.id)}</span>
          <span className="nb-tree-ops">
            {!child && <button type="button" className="nb-icon-btn" title="新建子目录" aria-label={`在 ${f.name} 下新建子目录`}
              onClick={e => { e.stopPropagation(); setFolderForm({ name: '', parentId: f.id }) }}>＋</button>}
            <button type="button" className="nb-icon-btn" title="重命名" aria-label={`重命名 ${f.name}`}
              onClick={e => { e.stopPropagation(); setFolderForm({ id: f.id, name: f.name, parentId: f.parent_id }) }}>✎</button>
            <button type="button" className="nb-icon-btn" title="删除" aria-label={`删除 ${f.name}`}
              onClick={e => { e.stopPropagation(); removeFolder(f) }}>✕</button>
          </span>
        </div>
        {kids.length > 0 && open && kids.map(k => renderFolderRow(k, true))}
      </React.Fragment>
    )
  }

  const saveLabel = saveState === 'saving' ? '正在保存…'
    : saveState === 'dirty' ? '有未保存的修改'
      : saveState === 'error' ? '保存失败，稍后自动重试'
        : `已保存 · ${shortTime(lastSavedAt || detail?.updated_at) || '刚刚'}`
  const saveDotClass = saveState === 'saving' ? 'is-saving'
    : saveState === 'dirty' ? 'is-dirty' : saveState === 'error' ? 'is-error' : ''

  /* ---------- 可复用栏内容：展开态与 hover 飞出共用同一份 JSX ---------- */
  const tipOff = () => setTip(null)

  const renderFolderBody = (inPeek: boolean) => (
    <>
      <div className="nb-pane-head">
        <h2 className="nb-pane-title">目录</h2>
        <span className="nb-pane-sub">{roots.length} 个笔记本</span>
        <div className="nb-head-actions">
          <button type="button" className="nb-icon-btn is-primary" title="新建目录" aria-label="新建目录"
            onClick={() => { closePeek(); setFolderForm({ name: '', parentId: '' }) }}>＋</button>
          <button type="button" className="nb-icon-btn nb-collapse-btn" disabled={narrow}
            title={narrow ? '窄屏下已按展开布局显示' : inPeek ? '固定展开目录栏' : '收起为图标条（悬停可临时飞出）'}
            aria-label={inPeek ? '固定展开目录栏' : '收起目录栏为图标条'}
            aria-expanded={!folderRail} aria-controls="nb-folder-pane"
            onClick={() => toggleRail('folders')}>{inPeek ? '⇥' : '‹'}</button>
        </div>
      </div>
      <div className="nb-scroll nb-tree">
        <div className="nb-tree-label">智能分类</div>
        {SMART_FOLDERS.map(s => (
          <div key={s.key} role="button" tabIndex={0}
            className={`nb-tree-item ${folderKey === s.key ? 'is-active' : ''}`}
            aria-current={folderKey === s.key ? 'true' : undefined}
            onClick={() => chooseFolder(s.key)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseFolder(s.key) } }}>
            <span className="nb-tree-caret" aria-hidden="true">{s.icon}</span>
            <span className="nb-tree-name">{s.label}</span>
            <span className="nb-tree-count">{countOf(s.key)}</span>
          </div>
        ))}
        <div className="nb-tree-label">笔记本</div>
        {roots.length === 0
          ? <div className="nb-tree-empty">还没有目录，点右上角 ＋ 新建一个</div>
          : roots.map(f => renderFolderRow(f))}
      </div>
    </>
  )

  const renderListBody = (inPeek: boolean) => (
    <>
      <div className="nb-pane-head">
        <h2 className="nb-pane-title">
          {folderKey === ALL ? '全部笔记' : folderKey === RECENT ? '最近编辑'
            : folderKey === NONE ? '未分类' : folderName(folderKey) || '笔记'}
        </h2>
        <span className="nb-pane-sub">{visibleNotes.length} 篇</span>
        <div className="nb-head-actions">
          <button type="button" className="nb-icon-btn" title="导入 Markdown 笔记" aria-label="导入笔记"
            onClick={() => { closePeek(); setImportOpen(true) }}>⇧</button>
          <button type="button" className="nb-icon-btn" title="导出笔记（Markdown / PDF）" aria-label="导出笔记"
            onClick={() => { closePeek(); setExportDialog({ scope: 'list', format: 'md' }) }}>⇩</button>
          <button type="button" className="nb-icon-btn is-primary" title="新建笔记" aria-label="新建笔记"
            onClick={() => { closePeek(); void createNote() }}>＋</button>
          <button type="button" className="nb-icon-btn nb-collapse-btn" disabled={narrow}
            title={narrow ? '窄屏下已按展开布局显示' : inPeek ? '固定展开笔记列表' : '收起为图标条（悬停可临时飞出）'}
            aria-label={inPeek ? '固定展开笔记列表' : '收起笔记列表为图标条'}
            aria-expanded={!listRail} aria-controls="nb-list-pane"
            onClick={() => toggleRail('list')}>{inPeek ? '⇥' : '‹'}</button>
        </div>
      </div>
      <div className="nb-toolbar nb-search-toolbar">
        <div className="nb-search-line">
          <div className="nb-search">
            <input className="input" placeholder="搜索标题与正文" value={q}
              onChange={e => setQ(e.target.value)} aria-label="搜索笔记" />
            {q && <button type="button" className="nb-search-clear" aria-label="清空搜索" onClick={() => setQ('')}>✕</button>}
          </div>
          <button type="button" className={`nb-icon-btn ${replaceOpen ? 'is-active' : ''}`}
            title={replaceOpen ? '收起全局替换' : '展开全局替换'} aria-label="展开全局替换"
            aria-expanded={replaceOpen} onClick={() => setReplaceOpen(v => !v)}>⇄</button>
        </div>
        {replaceOpen && <div className="nb-replace-line">
          <input className="input" placeholder="替换为…（仅正文）" value={replaceTerm}
            maxLength={500} onChange={e => setReplaceTerm(e.target.value)} aria-label="替换为" />
          <button type="button" className="btn btn-sm btn-primary"
            disabled={!keyword || searching || !visibleNotes.length}
            onClick={openReplaceAll}>全部替换</button>
        </div>}
        <div className="nb-sort-line">
          <Select value={sortKey} options={SORT_OPTIONS} className="nb-sort-select"
            onChange={v => setSortKey(v as SortKey)} />
          <button type="button" className="nb-icon-btn" disabled={sortKey === 'custom'}
            title={sortKey === 'custom' ? '自定义顺序不支持升降序' : sortDir === 'desc' ? '当前降序，点击切为升序' : '当前升序，点击切为降序'}
            aria-label={sortDir === 'desc' ? '切换为升序' : '切换为降序'}
            onClick={() => setSortDir(d => d === 'desc' ? 'asc' : 'desc')}>
            {sortKey === 'custom' ? '⇅' : sortDir === 'desc' ? '↓' : '↑'}
          </button>
        </div>
        {keyword && <div className="nb-search-status" role="status">
          {searching ? '正在检索…'
            : searchErr ? `检索失败：${searchErr}`
              : `找到 ${searchState?.total ?? 0} 篇${searchState?.truncated ? ` · 结果较多，仅取前 ${SEARCH_LIMIT} 篇` : ''}`}
        </div>}
      </div>
      <div className="nb-scroll">
        {!loaded ? null : loadErr && notes.length === 0
          ? <div className="nb-empty"><strong>加载失败</strong><span className="nb-empty-hint">{loadErr}</span></div>
          : keyword && searching && !searchState
            ? <div className="nb-empty"><strong>正在检索…</strong><span className="nb-empty-hint">由服务端在笔记正文中查找</span></div>
            : searchErr
              ? <div className="nb-empty"><strong>检索失败</strong><span className="nb-empty-hint">{searchErr}</span></div>
              : visibleNotes.length === 0
                ? <div className="nb-empty">
                  <strong>{keyword ? '没有匹配的笔记' : '这里还没有笔记'}</strong>
                  <span className="nb-empty-hint">{keyword ? '试试正文里的其它词，或清空搜索' : '点右上角 ＋ 新建一篇，正文会自动保存'}</span>
                  {!keyword && <button type="button" className="btn btn-primary btn-sm" onClick={() => void createNote()}>＋ 新建笔记</button>}
                </div>
                : <>
                  {visibleNotes.slice(0, LIST_RENDER_LIMIT).map(n => {
                    const mark = dropNote && dropNote.id === n.id ? dropNote.position : null
                    const snippet = keyword ? searchState?.snippets.get(n.id) : undefined
                    return (
                      <div key={n.id} role="button" tabIndex={0}
                        draggable={sortKey === 'custom'}
                        className={`nb-note-item ${selectedId === n.id ? 'is-active' : ''} ${dragNote === n.id ? 'is-dragging' : ''} ${mark === 'before' ? 'is-drop-before' : ''} ${mark === 'after' ? 'is-drop-after' : ''}`}
                        aria-current={selectedId === n.id ? 'true' : undefined}
                        title={sortKey === 'custom' ? '拖动可调整顺序' : noteTitle(n)}
                        onClick={() => selectNote(n.id)}
                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectNote(n.id) } }}
                        onDragStart={e => {
                          if (sortKey !== 'custom') return
                          e.dataTransfer.effectAllowed = 'move'
                          e.dataTransfer.setData('text/plain', n.id)
                          setDragNote(n.id)
                        }}
                        onDragEnd={() => { setDragNote(null); setDropNote(null) }}
                        onDragOver={e => {
                          const m = noteDropMark(e, n)
                          if (m) { e.preventDefault(); setDropNote(m) }
                        }}
                        onDragLeave={() => setDropNote(m => m?.id === n.id ? null : m)}
                        onDrop={e => {
                          const m = noteDropMark(e, n)
                          if (!m) return
                          e.preventDefault()
                          void dropOnNote(n, m.position)
                        }}>
                        <div className="nb-note-top">
                          <span className="nb-note-title"><Highlight text={noteTitle(n)} term={keyword} /></span>
                          <span className="nb-note-time">{shortTime(sortKey === 'created' ? n.created_at : n.updated_at)}</span>
                        </div>
                        <div className="nb-note-summary">
                          {snippet !== undefined
                            ? <Highlight text={snippet} term={keyword} />
                            : (n.summary || '（空白笔记）')}
                        </div>
                        <div className="nb-note-foot">
                          <span className="nb-note-folder">{n.folder_id ? (folderName(n.folder_id) || '未分类') : '未分类'}</span>
                          {keyword && <span className="nb-hit-count">×{searchState?.hits.get(n.id) ?? 0}</span>}
                          <span className="nb-note-ops">
                            <button type="button" className="nb-icon-btn" title="移动到目录" aria-label={`移动 ${noteTitle(n)} 到目录`}
                              onClick={e => { e.stopPropagation(); setMoveId(n.id) }}>↪</button>
                            <button type="button" className="nb-icon-btn" title="删除" aria-label={`删除 ${noteTitle(n)}`}
                              onClick={e => { e.stopPropagation(); removeNote(n) }}>✕</button>
                          </span>
                        </div>
                      </div>
                    )
                  })}
                  {visibleNotes.length > LIST_RENDER_LIMIT &&
                    <div className="nb-list-more">仅显示前 {LIST_RENDER_LIMIT} 篇，共 {visibleNotes.length} 篇；缩小关键词可看全</div>}
                </>}
      </div>
    </>
  )

  const renderFolderRail = () => (
    <div className="nb-rail">
      <RailButton label="固定展开目录栏" glyph="»" className="is-control"
        onClick={() => toggleRail('folders')} onPeek={() => openPeekByKeyboard('folders')}
        onTip={showTip} onTipOff={tipOff} />
      <div className="nb-rail-scroll" role="group" aria-label="目录快捷入口">
        {SMART_FOLDERS.map(s => (
          <RailButton key={s.key} label={`${s.label} · ${countOf(s.key)} 篇`} glyph={s.icon}
            active={folderKey === s.key} onClick={() => chooseFolder(s.key)}
            onPeek={() => openPeekByKeyboard('folders')} onTip={showTip} onTipOff={tipOff} />
        ))}
        <span className="nb-rail-divider" aria-hidden="true" />
        {roots.length === 0
          ? <span className="nb-rail-empty" aria-hidden="true">—</span>
          : roots.map(f => (
            <RailButton key={f.id} label={`${f.name} · ${countOf(f.id)} 篇`} glyph={railGlyph(f.name)}
              active={folderKey === f.id} onClick={() => chooseFolder(f.id)}
              onPeek={() => openPeekByKeyboard('folders')} onTip={showTip} onTipOff={tipOff} />
          ))}
      </div>
      <RailButton label="新建目录" glyph="＋" className="is-primary"
        onClick={() => { closePeek(); setFolderForm({ name: '', parentId: '' }) }}
        onPeek={() => openPeekByKeyboard('folders')} onTip={showTip} onTipOff={tipOff} />
    </div>
  )

  const renderListRail = () => {
    // 列表很长时，当前打开的笔记也要在图标条上可见（顶到最前）
    const shown = visibleNotes.slice(0, 40)
    const current = visibleNotes.find(n => n.id === selectedId)
    if (current && !shown.some(n => n.id === current.id)) shown.unshift(current)
    return (
      <div className="nb-rail">
        <RailButton label="固定展开笔记列表" glyph="»" className="is-control"
          onClick={() => toggleRail('list')} onPeek={() => openPeekByKeyboard('list')}
          onTip={showTip} onTipOff={tipOff} />
        <div className="nb-rail-scroll" role="group" aria-label="笔记快捷入口">
          {shown.length === 0
            ? <span className="nb-rail-empty" aria-hidden="true">—</span>
            : shown.map(n => (
              <RailButton key={n.id} label={noteTitle(n)} glyph={railGlyph(noteTitle(n))}
                active={selectedId === n.id} onClick={() => selectNote(n.id)}
                onTip={showTip} onTipOff={tipOff} />
            ))}
          {visibleNotes.length > 40 && <span className="nb-rail-more" aria-hidden="true">···</span>}
        </div>
        <RailButton label="导入 Markdown 笔记" glyph="⇧"
          onClick={() => { closePeek(); setImportOpen(true) }} onTip={showTip} onTipOff={tipOff} />
        <RailButton label="导出笔记（Markdown / PDF）" glyph="⇩"
          onClick={() => { closePeek(); setExportDialog({ scope: 'list', format: 'md' }) }}
          onTip={showTip} onTipOff={tipOff} />
        <RailButton label="新建笔记" glyph="＋" className="is-primary"
          onClick={() => { closePeek(); void createNote() }} onTip={showTip} onTipOff={tipOff} />
      </div>
    )
  }

  const renderPeek = (key: 'folders' | 'list') => (
    <div ref={peekRef}
      className={`nb-peek nb-peek-${key}`}
      style={{ '--nb-peek-w': `${key === 'folders' ? widths.folders : widths.list}px` } as React.CSSProperties}
      role="group" aria-label={key === 'folders' ? '目录栏飞出面板' : '笔记列表飞出面板'}
      onMouseEnter={() => keepPeek(key)} onMouseLeave={() => schedulePeekClose()}
      onFocus={() => keepPeek(key)} onBlur={onRailGroupBlur(key)}>
      {key === 'folders' ? renderFolderBody(true) : renderListBody(true)}
      <div className="nb-peek-foot">移开自动收起 · 点 ⇥ 固定展开 · Esc 关闭</div>
    </div>
  )

  return (
    <div className={`nb-shell ${folderRail ? 'is-folder-rail' : ''} ${listRail ? 'is-list-rail' : ''}`}
      style={{
        '--nb-folder-w': `${widths.folders}px`,
        '--nb-list-w': `${widths.list}px`,
        '--nb-rail-w': `${RAIL_W}px`,
      } as React.CSSProperties}>

      {/* 01 目录 */}
      <section id="nb-folder-pane" ref={folderPaneRef}
        className={`nb-pane nb-folder-pane ${folderRail ? 'is-rail' : ''}`}
        aria-label="笔记本目录"
        onMouseEnter={folderRail ? () => schedulePeek('folders', PEEK_IN_DELAY) : undefined}
        onMouseLeave={folderRail ? () => schedulePeekClose() : undefined}
        onMouseDown={folderRail ? clearPeekTimer : undefined}
        onBlur={folderRail ? onRailGroupBlur('folders') : undefined}>
        {folderRail ? renderFolderRail() : renderFolderBody(false)}
      </section>

      <Splitter label="调整目录栏宽度" value={widths.folders}
        min={FOLDER_LIMIT.min} max={FOLDER_LIMIT.max} defaultValue={DEFAULT_WIDTHS.folders}
        onChange={v => setWidths(m => ({ ...m, folders: v }))} disabled={folderRail} />
      {peek === 'folders' && renderPeek('folders')}

      {/* 02 笔记列表 */}
      <section id="nb-list-pane" ref={listPaneRef}
        className={`nb-pane nb-list-pane ${listRail ? 'is-rail' : ''}`}
        aria-label="笔记列表"
        onMouseEnter={listRail ? () => schedulePeek('list', PEEK_IN_DELAY) : undefined}
        onMouseLeave={listRail ? () => schedulePeekClose() : undefined}
        onMouseDown={listRail ? clearPeekTimer : undefined}
        onBlur={listRail ? onRailGroupBlur('list') : undefined}>
        {listRail ? renderListRail() : renderListBody(false)}
      </section>

      <Splitter label="调整笔记列表宽度" value={widths.list}
        min={LIST_LIMIT.min} max={LIST_LIMIT.max} defaultValue={DEFAULT_WIDTHS.list}
        onChange={v => setWidths(m => ({ ...m, list: v }))} disabled={listRail} />
      {peek === 'list' && renderPeek('list')}

      {/* 03 内容编辑区 */}
      <section className="nb-pane nb-editor-pane" aria-label="笔记内容">
        {!draft ? (
          <div className="nb-empty" style={{ flex: 1 }}>
            <strong>{noteLoading ? '正在打开笔记…' : '开始写点什么'}</strong>
            <span className="nb-empty-hint">
              {notes.length === 0 ? '新建一篇笔记，目录、排序与编辑模式都会替你记住' : '从中间选一篇笔记，或新建一篇'}
            </span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void createNote()}>＋ 新建笔记</button>
          </div>
        ) : (
          <>
            <div className="nb-editor-head">
              <input ref={titleRef} className="nb-title-input" value={draft.title}
                placeholder="无标题笔记" aria-label="笔记标题"
                onChange={e => changeDraft({ title: e.target.value })} />
              <div className="nb-editor-meta">
                <span>创建 {fullTime(detail?.created_at)}</span>
                <span>更新 {fullTime(lastSavedAt || detail?.updated_at)}</span>
                <span>{draft.content.length} 字</span>
                <span>{detail?.folder_id ? (folderName(detail.folder_id) || '未分类') : '未分类'}</span>
              </div>
            </div>
            <div className="nb-editor-toolbar">
              <div className="view-switch nb-mode-switch" role="group" aria-label="编辑格式">
                <button type="button" className={mode === 'source' ? 'is-active' : ''}
                  aria-pressed={mode === 'source'} onClick={() => setMode('source')}>源码</button>
                <button type="button" className={mode === 'rendered' ? 'is-active' : ''}
                  aria-pressed={mode === 'rendered'}
                  onClick={() => { setMode('rendered'); setFindOpen(false) }}>排版</button>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => openFind(false)}
                title="在本篇笔记中查找（⌘ / Ctrl + F）">查找</button>
              <button type="button" className="btn btn-sm" onClick={() => setPicker(true)}
                title="按名称检索资料库已有图片（不含私档）">插入资料库图片</button>
              <button type="button" className="btn btn-sm" disabled={!!uploading}
                onClick={() => fileRef.current?.click()}>{uploading || '上传本地图片'}</button>
              <input ref={fileRef} type="file" accept="image/*" multiple hidden
                onChange={e => {
                  if (e.target.files?.length) void uploadAndInsert(Array.from(e.target.files))
                  e.target.value = ''
                }} />
              <span className="nb-toolbar-spacer" />
              <button type="button" className={`btn btn-sm nb-outline-toggle ${outlineOpen ? 'is-active' : ''}`}
                aria-pressed={outlineOpen} title="显示 / 收起目录索引"
                onClick={() => setOutlineOpen(v => !v)}>目录</button>
              <MoreMenu label="笔记操作" items={[
                { label: '移动到目录…', onClick: () => setMoveId(draft.id) },
                { label: '立即保存（⌘S）', onClick: () => {
                  window.clearTimeout(timerRef.current); firstDirtyRef.current = 0
                  void flushRef.current()
                } },
                { label: '导出 Markdown', onClick: () => void runExport('note', 'md') },
                { label: '导出 PDF', onClick: () => void runExport('note', 'pdf') },
                { label: '删除笔记', danger: true, onClick: () => {
                  const n = notes.find(x => x.id === draft.id)
                  if (n) removeNote(n)
                } },
              ]} />
            </div>
            {findOpen && <div className="nb-find-bar" role="search" aria-label="在本篇笔记中查找">
              <div className="nb-find-row">
                <input ref={findInputRef} className="input" placeholder="在本篇笔记中查找"
                  value={findTerm} aria-label="查找关键词"
                  onChange={e => { setFindTerm(e.target.value); setFindIndex(0) }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault(); e.stopPropagation()
                      stepMatch(e.shiftKey ? -1 : 1)
                    } else if (e.key === 'Escape') {
                      e.preventDefault(); e.stopPropagation()
                      closeFind()
                    }
                  }} />
                <span className="nb-find-count">
                  {findMatches.length ? `${findIndex + 1} / ${findMatches.length}` : findTerm.trim() ? '无匹配' : '0 / 0'}
                </span>
                <button type="button" className="nb-icon-btn" title="上一个（Shift + Enter）"
                  aria-label="上一个匹配"
                  onClick={() => { stepMatch(-1); findInputRef.current?.focus() }}>↑</button>
                <button type="button" className="nb-icon-btn" title="下一个（Enter）"
                  aria-label="下一个匹配"
                  onClick={() => { stepMatch(1); findInputRef.current?.focus() }}>↓</button>
                <button type="button" className={`nb-icon-btn ${findShowReplace ? 'is-active' : ''}`}
                  title={findShowReplace ? '收起替换' : '展开替换'} aria-label="展开替换"
                  aria-expanded={findShowReplace}
                  onClick={() => {
                    setFindShowReplace(v => !v)
                    window.setTimeout(() => findReplaceRef.current?.focus(), 0)
                  }}>⇄</button>
                <button type="button" className="nb-icon-btn" title="关闭查找栏" aria-label="关闭查找栏"
                  onClick={closeFind}>✕</button>
              </div>
              {findShowReplace && <div className="nb-find-row">
                <input ref={findReplaceRef} className="input" placeholder="替换为…" value={findReplace}
                  maxLength={500} aria-label="本篇替换为"
                  onChange={e => setFindReplace(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault(); e.stopPropagation()
                      replaceOneInNote()
                    } else if (e.key === 'Escape') {
                      e.preventDefault(); e.stopPropagation()
                      closeFind()
                    }
                  }} />
                <button type="button" className="btn btn-sm" disabled={!findMatches.length}
                  onClick={() => { replaceOneInNote(); findReplaceRef.current?.focus() }}>替换</button>
                <button type="button" className="btn btn-sm btn-primary" disabled={!findMatches.length}
                  onClick={() => { replaceAllInNote(); findReplaceRef.current?.focus() }}>全部替换</button>
              </div>}
            </div>}
            <div className="nb-editor-main" style={{
              '--nb-outline-w': `${outlineWidth}px`,
            } as React.CSSProperties}>
              <div className="nb-editor-body"
                onDragOver={e => {
                  if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDragFiles(true) }
                }}
                onDragLeave={e => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragFiles(false)
                }}
                onDrop={e => {
                  const files = Array.from(e.dataTransfer.files || [])
                  if (!files.length) return
                  e.preventDefault()
                  setDragFiles(false)
                  void uploadAndInsert(files)
                }}>
                {mode === 'source'
                  ? <div className="nb-source-wrap" ref={sourceWrapRef}>
                      <textarea ref={sourceRef} className={`nb-source ${dragFiles ? 'is-dragover' : ''}`}
                        value={draft.content} spellCheck={false}
                        placeholder="用 Markdown 写点什么… 可直接粘贴或拖入截图，Tab 缩进，⌘ / Ctrl + S 立即保存"
                        aria-label="Markdown 源码" onChange={e => changeDraft({ content: e.target.value })}
                        onScroll={onSourceScroll}
                        onSelect={syncActiveFromCaret} onClick={syncActiveFromCaret}
                        onKeyUp={syncActiveFromCaret} onPaste={onSourcePaste} />
                      {findOpen && !!findTerm.trim() && findMatches.length > 0 &&
                        <div ref={highlightsRef} className="nb-source-mirror" aria-hidden="true">
                          <SourceHighlights text={draft.content} ranges={findMatches} current={findIndex} />
                        </div>}
                      {outline.length > 0 &&
                        <div ref={probesRef} className="nb-source-mirror" aria-hidden="true">
                          <SourceProbes text={draft.content} items={outline} />
                        </div>}
                    </div>
                  : <div ref={previewScrollRef} className="nb-preview-scroll" onScroll={onPreviewScroll}>
                      <MarkdownView src={draft.content} />
                    </div>}
                {dragFiles && <div className="nb-editor-drop">松开即可插入图片</div>}
              </div>
              {outlineOpen && <>
                <Splitter label="调整目录宽度" value={outlineWidth} reverse
                  min={OUTLINE_LIMIT.min} max={OUTLINE_LIMIT.max} defaultValue={DEFAULT_OUTLINE_WIDTH}
                  onChange={setOutlineWidth} />
                <OutlinePane items={outline} visible={visibleOutline} collapsed={outlineCollapsed}
                  onToggle={toggleOutline} activeOffset={activeOutlineOffset}
                  onJump={jumpToOutline} onClose={() => setOutlineOpen(false)} />
              </>}
            </div>
            <div className="nb-editor-foot">
              <span className="nb-save" role="status" aria-live="polite">
                <span className={`nb-save-dot ${saveDotClass}`} />{saveLabel}
              </span>
              <span className="nb-foot-hint">粘贴 / 拖入图片自动入库 · ⌘S 立即保存</span>
            </div>
          </>
        )}
      </section>

      {/* ---------- 弹窗 ---------- */}
      {confirm && <Confirm text={confirm.text} confirmText={confirm.confirmText}
        onCancel={() => setConfirm(null)} onConfirm={() => runConfirm(confirm)} />}

      {folderForm && <Modal
        title={folderForm.id ? '重命名目录' : folderForm.parentId ? '新建子目录' : '新建目录'}
        onClose={() => setFolderForm(null)}>
        <Field label="目录名称">
          <input className="input" value={folderForm.name} maxLength={60}
            placeholder="例如：工作、读书笔记" aria-label="目录名称"
            onChange={e => setFolderForm(m => m ? { ...m, name: e.target.value } : m)} />
        </Field>
        {!folderForm.id && <p className="nb-picker-note" style={{ marginTop: 12 }}>
          目录支持一层子目录；拖动目录名可调整同级顺序，双击两栏之间的细线可复位宽度。
        </p>}
        <div className="modal-foot">
          <button className="btn" onClick={() => setFolderForm(null)}>取消</button>
          <button className="btn btn-primary" onClick={() => void submitFolderForm()}>保存</button>
        </div>
      </Modal>}

      {moveId && <Modal title="移动笔记到目录" onClose={() => setMoveId(null)}>
        <p className="nb-picker-note">选择目标目录，或移出目录成为未分类笔记。</p>
        <div className="nb-form-list">
          <button type="button" className="nb-form-option" onClick={() => void moveNote('')}>未分类</button>
          {roots.map(f => (
            <React.Fragment key={f.id}>
              <button type="button" className="nb-form-option" onClick={() => void moveNote(f.id)}>{f.name}</button>
              {childrenOf(f.id).map(c => (
                <button type="button" key={c.id} className="nb-form-option is-child"
                  onClick={() => void moveNote(c.id)}>{f.name} / {c.name}</button>
              ))}
            </React.Fragment>
          ))}
        </div>
        <div className="modal-foot"><button className="btn" onClick={() => setMoveId(null)}>取消</button></div>
      </Modal>}

      {picker && <ImagePicker onClose={() => setPicker(false)}
        onPick={im => insertRefs([`![${mdAlt(im.alt || im.name)}](${im.url})`])} />}

      {exportDialog && <ExportDialog initial={exportDialog} counts={ioCounts}
        folderLabel={folderName(folderKey)} hasFolder={hasFolder} busy={ioBusy}
        onClose={() => setExportDialog(null)} onSubmit={(s, f) => void runExport(s, f)} />}

      {importOpen && <ImportDialog targetLabel={importTargetLabel} busy={ioBusy}
        onClose={() => setImportOpen(false)} onSubmit={(items, keep) => void runImport(items, keep)} />}

      {/* 图标条说明：fixed 定位，不受面板 overflow / backdrop-filter 裁剪 */}
      {tip && !peek && <div className="nb-rail-tip" role="tooltip"
        style={{ left: tip.x, top: tip.y }}>{tip.text}</div>}
    </div>
  )
}
