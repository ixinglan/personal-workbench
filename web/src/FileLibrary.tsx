import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api'
import { withBase, withBaseUrl } from './base'
import { Confirm, Field, Modal, Pager, Popover, Select, toast, usePagination, useSaving, usePersistedState, persistedValue, safeStorage, openImageViewer } from './components'

export type LibraryMode = 'library' | 'work_library' | 'vault'

// 与后端 PREVIEW_MIMES 保持一致：未知 image/* 不再内联预览，避免伪造 MIME 绕过 CSP
const IMAGE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
  'image/bmp', 'image/avif', 'image/tiff', 'image/x-icon',
])
const PREVIEWABLE = new Set([
  'application/pdf', 'text/markdown', 'text/plain', 'text/html',
  'application/xhtml+xml', ...IMAGE_MIMES,
])

// Word/Excel/PPT 由服务端转 PDF 后预览：浏览器只拿派生 PDF，不接触原始 OOXML
const OFFICE_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-word.document.macroenabled.12',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  'application/vnd.ms-word.template.macroenabled.12',
  'application/msword',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel.sheet.macroenabled.12',
  'application/vnd.ms-excel.sheet.binary.macroenabled.12',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12',
  'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
  'application/rtf', 'text/rtf',
])
const OFFICE_EXTS = /\.(docx?|dotx?|docm|xlsx?|xltx?|xlsm|xlsb|ppsx?|pptx?|pptm|odt|ods|odp|rtf)$/i
// 浏览器对 OOXML 常返回 application/octet-stream：按文件名兜底，避免同一文档失去预览
const isOfficeDocument = (file: any) =>
  OFFICE_MIMES.has(String(file?.mime || '').split(';')[0].trim().toLowerCase()) ||
  OFFICE_EXTS.test(String(file?.original_name || ''))
const isImage = (mime = '') => IMAGE_MIMES.has(mime)
const isPreviewable = (file: any) =>
  isImage(file?.mime) || PREVIEWABLE.has(file?.mime) || isOfficeDocument(file)
const isTextDocument = (mime = '') => mime === 'text/markdown' || mime === 'text/plain'
// 浏览器上传 .md 时可能声明 text/plain：按扩展名补齐，避免同一份文档失去排版视图
const isMarkdownDocument = (file: any) =>
  file.mime === 'text/markdown' ||
  (file.mime === 'text/plain' && /\.(md|markdown|mdown|mkd)$/i.test(file.original_name || ''))
const officeKindLabel = (file: any) => {
  const name = String(file?.original_name || '').toLowerCase()
  const mime = String(file?.mime || '').toLowerCase()
  if (/\.(xlsx?|xltx?|xlsm|xlsb|ods)$/.test(name) || /spreadsheet|ms-excel|opendocument\.spreadsheet/.test(mime)) return 'XLS'
  if (/\.(pptx?|ppsx?|pptm|odp)$/.test(name) || /presentation|ms-powerpoint|opendocument\.presentation/.test(mime)) return 'PPT'
  return 'WORD'
}
const kindLabel = (file: any) => {
  const mime = file?.mime || ''
  if (isImage(mime)) return 'IMG'
  if (mime.includes('pdf')) return 'PDF'
  if (mime.includes('markdown')) return 'MD'
  if (mime.includes('html')) return 'HTML'
  if (isOfficeDocument(file)) return officeKindLabel(file)
  return 'DOC'
}

// 分组目录按「显示宽度」限长：汉字/全角与其它符号各 1 单位，2 个半角英文/数字合 1 单位。
// 目录只显示 8 单位，超出补 ... 且不折行；完整名称保留在 title 里。
const GROUP_NAME_UNITS = 8

function groupNameLabel(name: string): string {
  let units = 0
  let out = ''
  for (const ch of Array.from(String(name || ''))) {
    const width = /^[A-Za-z0-9]$/.test(ch) ? 0.5 : 1
    if (units + width > GROUP_NAME_UNITS + 1e-9) return `${out}...`
    out += ch
    units += width
  }
  return out
}

type Group = {
  id: string; name: string; library_type: string
  parent_id?: string | null; sort_order?: number; file_count?: number
}
/** 顶层分组的 parent_id 为 NULL / 空串；只支持一层子目录 */
const parentIdOf = (g: Group) => String(g.parent_id || '').trim()

type MarkdownPreviewMode = 'source' | 'rendered'

/** 排版视图才加载解析 / 清洗依赖；渲染结果注入主文档前做严格白名单清洗。 */
const SAFE_DATA_IMAGE_SRC = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/=\s]+$/i
const MARKDOWN_SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  ADD_ATTR: ['target', 'rel', 'data-language', 'loading'],
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'button', 'link', 'meta', 'base', 'template', 'noscript'],
  FORBID_CONTENTS: ['script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'template', 'noscript'],
  FORBID_ATTR: ['srcset', 'srcdoc', 'style', 'formaction'],
  SANITIZE_DOM: true,
}
/** 文件预览沿用 CommonMark（单个回车不折行）；编辑器的排版视图要「回车即换行」。 */
export type MarkdownRenderOptions = { breaks?: boolean }
type MarkdownRenderer = (src: string, options?: MarkdownRenderOptions) => string
let markdownRendererPromise: Promise<MarkdownRenderer> | null = null

function loadMarkdownRenderer(): Promise<MarkdownRenderer> {
  if (markdownRendererPromise) return markdownRendererPromise
  markdownRendererPromise = Promise.all([import('marked'), import('dompurify')])
    .then(([{ Marked }, { default: createDOMPurify }]) => {
      const strictRenderer = new Marked({ gfm: true, breaks: false, silent: true })
      const breaksRenderer = new Marked({ gfm: true, breaks: true, silent: true })
      const purify = createDOMPurify()
      purify.addHook('afterSanitizeAttributes', node => {
        if (!(node instanceof Element)) return
        if (node.tagName === 'A') {
          const href = (node.getAttribute('href') || '').trim()
          if (/^(?:javascript|vbscript|data|blob):/i.test(href)) {
            node.removeAttribute('href')
            node.removeAttribute('target')
          } else if (/^https?:\/\//i.test(href)) {
            node.setAttribute('target', '_blank')
            node.setAttribute('rel', 'noopener noreferrer')
          } else {
            node.removeAttribute('target')
            // 正文里的站内链接按根路径存储，渲染时补部署前缀
            if (href.startsWith('/') && !href.startsWith('//')) node.setAttribute('href', withBaseUrl(href))
          }
        }
        if (node.tagName === 'IMG') {
          const src = (node.getAttribute('src') || '').trim()
          if (/^(?:data|blob):/i.test(src) && !SAFE_DATA_IMAGE_SRC.test(src)) node.removeAttribute('src')
          else {
            node.setAttribute('loading', 'lazy')
            // 兼容历史根路径图片引用（/api/files/{id}/preview）
            if (src.startsWith('/') && !src.startsWith('//')) node.setAttribute('src', withBaseUrl(src))
          }
        }
        if (node.tagName === 'PRE') {
          const code = node.querySelector('code[class*="language-"]')
          const language = code?.className.match(/\blanguage-([^\s]+)/)?.[1]
          if (language) node.setAttribute('data-language', language.slice(0, 24))
        }
      })
      return (src: string, options?: MarkdownRenderOptions) => purify.sanitize(
        (options?.breaks ? breaksRenderer : strictRenderer).parse(src, { async: false }),
        MARKDOWN_SANITIZE_CONFIG,
      )
    })
    .catch(e => { markdownRendererPromise = null; throw e })
  return markdownRendererPromise
}

export async function renderMarkdown(src: string, options?: MarkdownRenderOptions) {
  return (await loadMarkdownRenderer())(src, options)
}

/** 源码 / 排版分段控件：沿用资料库卡片与列表切换的视觉语言。 */
function MarkdownModeSwitch({ value, onChange }: {
  value: MarkdownPreviewMode
  onChange: (v: MarkdownPreviewMode) => void
}) {
  const opts: { key: MarkdownPreviewMode; label: string; icon: React.ReactNode }[] = [
    {
      key: 'source', label: '源码',
      icon: <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
        strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.8 3.8 2.2 8l3.6 4.2M10.2 3.8 13.8 8l-3.6 4.2" />
      </svg>,
    },
    {
      key: 'rendered', label: '排版',
      icon: <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
        strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="1.8" width="11" height="12.4" rx="1.4" />
        <path d="M5 5h6M5 8h6M5 11h3.8" />
      </svg>,
    },
  ]
  return (
    <div className="view-switch file-preview-switch" role="group" aria-label="Markdown 查看方式">
      {opts.map(o => (
        <button type="button" key={o.key} className={value === o.key ? 'is-active' : ''}
          aria-pressed={value === o.key} title={`以${o.label}方式查看`} onClick={() => onChange(o.key)}>
          {o.icon}{o.label}
        </button>
      ))}
    </div>
  )
}

/** Word/Excel/PPT：服务端转 PDF 后用 blob URL 展示；错误可重试，关闭即释放 URL。 */
function OfficePreviewPane({ file }: { file: any }) {
  const [blob, setBlob] = useState<Blob | null>(null)
  const [pdfUrl, setPdfUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setBlob(null)
    setError(null)
    setLoading(true)
    api.officePreview(file.id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setBlob(value) })
      .catch((e: any) => {
        if (!controller.signal.aborted && e?.name !== 'AbortError') {
          setError(e?.message || '预览生成失败，请下载原文件查看')
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [file.id, attempt])

  // objectURL 与组件同生命周期：重试 / 关闭弹窗都自动释放，避免内存泄漏
  useEffect(() => {
    if (!blob) { setPdfUrl(null); return }
    const url = URL.createObjectURL(blob)
    setPdfUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [blob])

  if (loading) {
    return <div className="file-preview-status" role="status">正在生成文档预览（首次转换可能需要几秒）…</div>
  }
  if (error) {
    return <div className="file-preview-error empty" role="alert">
      <span>{error}</span>
      <button type="button" className="btn btn-sm" onClick={() => setAttempt(n => n + 1)}>重试</button>
    </div>
  }
  return pdfUrl
    ? <iframe className="file-preview-frame" src={pdfUrl} title={`${file.original_name} · PDF 预览`} />
    : null
}

function FilePreviewModal({ file, onClose }: { file: any; onClose: () => void }) {
  const isTextFile = isTextDocument(file.mime)
  const isOffice = isOfficeDocument(file)
  const isMarkdown = isMarkdownDocument(file)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(isTextFile)
  const [renderedHtml, setRenderedHtml] = useState('')
  const [rendering, setRendering] = useState(false)
  const [renderError, setRenderError] = useState<string | null>(null)
  // 记住用户偏好的查看方式；下次打开 MD 直接沿用，默认仍是原来的源码视图
  const [mode, setMode] = usePersistedState<MarkdownPreviewMode>(
    'wb.ui.v1.file.markdownPreviewMode', 'source', persistedValue.oneOf('source', 'rendered'),
  )
  const bodyRef = useRef<HTMLDivElement>(null)
  const url = withBase(`/api/files/${file.id}/preview`)

  useEffect(() => {
    if (!isTextFile) return
    const controller = new AbortController()
    setText(null)
    setError(null)
    setLoading(true)
    fetch(url, { credentials: 'same-origin', signal: controller.signal })
      .then(r => { if (!r.ok) throw new Error(`预览失败 ${r.status}`); return r.text() })
      .then(value => { if (!controller.signal.aborted) setText(value) })
      .catch((e: any) => {
        if (!controller.signal.aborted && e?.name !== 'AbortError') setError('预览内容加载失败，请下载后查看')
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [file.id, file.mime, isTextFile, url])

  const showRendered = isMarkdown && mode === 'rendered'
  // 只在需要排版时加载并运行渲染器；切换文件 / 视图时丢弃过期结果
  useEffect(() => {
    if (!showRendered || text === null) {
      setRenderedHtml('')
      setRenderError(null)
      setRendering(false)
      return
    }
    let active = true
    setRenderedHtml('')
    setRenderError(null)
    setRendering(true)
    void renderMarkdown(text)
      .then(html => { if (active) setRenderedHtml(html) })
      .catch(() => { if (active) setRenderError('排版预览生成失败，请切换到源码查看') })
      .finally(() => { if (active) setRendering(false) })
    return () => { active = false }
  }, [showRendered, text])
  // 切换视图后回到文档开头，避免沿用另一视图的滚动位置
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0 }, [file.id, mode])

  let body: React.ReactNode
  if (isImage(file.mime)) {
    body = <button type="button" className="file-preview-zoom" title="点击放大查看"
      aria-label={`放大查看 ${file.original_name}`}
      onClick={() => openImageViewer(url, file.original_name)}>
      <img className="file-preview-img" src={url} alt={file.original_name} />
    </button>
  } else if (['application/pdf', 'text/html', 'application/xhtml+xml', 'image/svg+xml'].includes(file.mime)) {
    // HTML/SVG 是可执行文档：后端 CSP 之外再用 sandbox 禁止脚本与同源访问
    const active = ['text/html', 'application/xhtml+xml', 'image/svg+xml'].includes(file.mime)
    body = <iframe className="file-preview-frame" src={url} title={file.original_name}
      sandbox={active ? '' : undefined} />
  } else if (isOffice) {
    body = <OfficePreviewPane file={file} />
  } else if (loading) {
    body = <div className="file-preview-status" role="status">正在加载预览…</div>
  } else if (error) {
    body = <div className="empty" role="alert">{error}</div>
  } else if (rendering) {
    body = <div className="file-preview-status" role="status">正在生成排版预览…</div>
  } else if (renderError) {
    body = <div className="empty" role="alert">{renderError}</div>
  } else if (text !== null) {
    body = showRendered
      ? <article className="markdown-preview" aria-label="Markdown 排版预览"
          dangerouslySetInnerHTML={{ __html: renderedHtml }} />
      : <pre className="file-preview-text">{text}</pre>
  } else {
    body = <div className="empty">该类型不支持在线预览，请下载后查看</div>
  }

  return (
    <Modal title={file.original_name} onClose={onClose} className="file-preview-modal">
      {isMarkdown && <div className="file-preview-toolbar">
        <span className="file-preview-toolbar-label">查看方式</span>
        <MarkdownModeSwitch value={mode} onChange={setMode} />
      </div>}
      {isOffice && <div className="file-preview-toolbar">
        <span className="file-preview-toolbar-label">PDF 版式预览 · 复杂格式以原文件为准</span>
      </div>}
      <div ref={bodyRef} className={`file-preview-body ${showRendered ? 'is-rendered' : ''}`}>{body}</div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose}>关闭</button>
        <a className="btn btn-primary" href={withBase(`/api/files/${file.id}/download`)}>下载</a>
      </div>
    </Modal>
  )
}

/** 卡片 / 列表视图切换：带图标的分段控件，偏好按资料库类型分别记忆。 */
function ViewSwitch({ value, onChange }: {
  value: 'grid' | 'table'
  onChange: (v: 'grid' | 'table') => void
}) {
  const opts: { key: 'grid' | 'table'; label: string; icon: React.ReactNode }[] = [
    {
      key: 'grid', label: '卡片',
      icon: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
        <rect x="1" y="1" width="6" height="6" rx="1" /><rect x="9" y="1" width="6" height="6" rx="1" />
        <rect x="1" y="9" width="6" height="6" rx="1" /><rect x="9" y="9" width="6" height="6" rx="1" />
      </svg>,
    },
    {
      key: 'table', label: '列表',
      icon: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
        <rect x="1" y="2.5" width="14" height="2" rx="1" /><rect x="1" y="7" width="14" height="2" rx="1" />
        <rect x="1" y="11.5" width="14" height="2" rx="1" />
      </svg>,
    },
  ]
  return (
    <div className="view-switch" role="group" aria-label="文件展示方式">
      {opts.map(o => (
        <button type="button" key={o.key} className={value === o.key ? 'is-active' : ''}
          aria-pressed={value === o.key} title={`${o.label}视图`} onClick={() => onChange(o.key)}>
          {o.icon}{o.label}
        </button>
      ))}
    </div>
  )
}

/** 与后端 _validate_rename_name 保持同规则：先本地即时校验，避免无谓请求。 */
function fileNameError(name: string): string | null {
  if (!name) return '文件名不能为空'
  if (name.length > 200) return '文件名不能超过 200 个字符'
  if (name === '.' || name === '..' || /[\x00-\x1f\x7f/\\]/.test(name)) {
    return '文件名不能包含路径分隔符或控制字符'
  }
  return null
}

/**
 * 行内重命名（卡片 / 列表共用）：默认选中主文件名、保留扩展名选区，
 * Enter 或失焦保存、Esc 取消；保存失败留在编辑态，不丢已输入的内容。
 */
function FileRenameInput({ initial, onCommit, onCancel }: {
  initial: string
  onCommit: (name: string) => Promise<boolean>
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const composeEndAt = useRef(0)
  const settled = useRef(false)

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    // 只选中主名，扩展名默认不动；想改扩展名仍可全选后自行输入
    const dot = initial.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [initial])

  const commit = () => {
    if (settled.current || saving) return
    const name = value.trim()
    const err = fileNameError(name)
    if (err) { toast(err, 'error'); inputRef.current?.focus(); return }
    if (name === initial.trim()) { settled.current = true; onCancel(); return }
    settled.current = true
    setSaving(true)
    void onCommit(name).catch(() => false).then(ok => {
      // 失败时复位编辑态，用户改完可直接回车重试
      if (!ok) { settled.current = false; setSaving(false); inputRef.current?.focus() }
    })
  }

  return <input ref={inputRef} className={`input file-rename-input ${saving ? 'is-saving' : ''}`}
    value={value} maxLength={200} readOnly={saving} aria-busy={saving}
    aria-label="新的文件名称" title="Enter 保存 · Esc 取消"
    onChange={e => setValue(e.target.value)}
    onCompositionStart={() => { composing.current = true }}
    onCompositionEnd={() => { composing.current = false; composeEndAt.current = Date.now() }}
    onBlur={() => { if (!composing.current) commit() }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || composing.current) return
      // 中文输入法用 Enter 收候选词：compositionend 后紧跟的这一次不算提交
      if (e.key === 'Enter' && Date.now() - composeEndAt.current < 80) return
      if (e.key === 'Enter') { e.preventDefault(); commit() }
      else if (e.key === 'Escape') {
        e.preventDefault()
        if (settled.current) return
        settled.current = true
        onCancel()
      }
    }} />
}

/** 资料库 / 工作资料库 / 私档共用：分组管理 + 文件上传 + 预览 + 重命名 + 移动。 */
export function FileLibraryPanel({
  mode, layout = 'grid',
}: {
  mode: LibraryMode
  layout?: 'grid' | 'table'
}) {
  const [view, setView] = useState<'grid' | 'table'>(layout)
  useEffect(() => {
    // 资料库 / 工作资料库 / 私档各自记住上次选择，切换子标签不会串味
    const saved = safeStorage.get(`wb.fileView.${mode}`)
    setView(saved === 'grid' || saved === 'table' ? saved : layout)
  }, [mode, layout])
  const switchView = (v: 'grid' | 'table') => {
    setView(v)
    safeStorage.set(`wb.fileView.${mode}`, v)
  }

  const [files, setFiles] = useState<any[]>([])
  const [groups, setGroups] = useState<Group[]>([])
  // 两级目录：顶层可拖动排序，子目录按创建顺序挂在父下、不参与跨层级拖拽
  const roots = groups.filter(g => !parentIdOf(g))
  const childrenOf = (id: string) => groups.filter(g => parentIdOf(g) === id)
  // 父目录折叠状态按资料库隔离，切子标签不会串味
  const [collapsedGroups, setCollapsedGroups] = usePersistedState<Record<string, boolean>>(
    `wb.ui.v1.file.${mode}.collapsedGroups`, {},
    v => v !== null && typeof v === 'object' && !Array.isArray(v)
  )
  // 右键菜单：坐标锚点 + 目标分组；每次重新右键都换 key 让 Popover 重新定位
  const [ctx, setCtx] = useState<{ x: number; y: number; group: Group } | null>(null)
  const ctxAnchor = useRef<HTMLDivElement>(null)
  const [subGroupParent, setSubGroupParent] = useState<Group | null>(null)
  const [subGroupName, setSubGroupName] = useState('')
  // 按资料库类型隔离：调用方用 mode 作为 React key 重建实例，保证这里的 key 稳定
  const [group, setGroup] = usePersistedState(`wb.ui.v1.file.${mode}.group`, '', persistedValue.text(100))
  const [ungrouped, setUngrouped] = usePersistedState(`wb.ui.v1.file.${mode}.ungrouped`, false, persistedValue.bool)
  const [newGroup, setNewGroup] = useState('')
  const [rename, setRename] = useState<any>(null)
  const [renameValue, setRenameValue] = useState('')
  // 正在行内改名的文件 id；同一时刻只允许一个输入框，避免列表里出现多个编辑态
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirmGroup, setConfirmGroup] = useState<any>(null)
  const [confirmFile, setConfirmFile] = useState<any>(null)
  const [preview, setPreview] = useState<any>(null)
  const [dragGroup, setDragGroup] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [dragFile, setDragFile] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [confirmBatch, setConfirmBatch] = useState<{ id: string; name: string }[] | null>(null)
  const allCheckbox = useRef<HTMLInputElement>(null)
  const [moveIds, setMoveIds] = useState<string[] | null>(null)
  const [moveTarget, setMoveTarget] = useState('__none__')
  const [totalCount, setTotalCount] = useState(0)
  // 当前分组筛选下的总数（服务端 COUNT），分页条据此算总页数
  const [total, setTotal] = useState(0)
  // 哪个资料库的首屏数据已返回：返回前不渲染空状态，避免切页瞬间闪一下「该分组暂无文件」。
  // 子标签切换复用同一实例，所以按资料库类型记，而不是记一个布尔值
  const [loadedFor, setLoadedFor] = useState('')
  const reqRef = useRef(0)
  const treeRef = useRef<HTMLDivElement>(null)
  const { page, pageSize, offset, slice, pagerProps } = usePagination(
    total, `wb.ui.v1.file.${mode}`, [group, ungrouped])
  const pageRows = slice(files)

  // 分组多时树面板已限高独立滚动：让当前分组（含刷新恢复的）落在可见区，
  // 只改 panel.scrollTop，避免 scrollIntoView 连带滚动整页；拖动排序期间不介入。
  useEffect(() => {
    const panel = treeRef.current
    const active = panel?.querySelector<HTMLElement>('.tree-item.is-active')
    if (!panel || !active || dragGroup) return
    const top = active.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop
    const bottom = top + active.offsetHeight
    if (top < panel.scrollTop) panel.scrollTop = Math.max(0, top - 8)
    else if (bottom > panel.scrollTop + panel.clientHeight)
      panel.scrollTop = bottom - panel.clientHeight + 8
  }, [group, ungrouped, groups.length, loadedFor, dragGroup])

  const load = useCallback(async () => {
    // 只取当前页文件；total / total_all 由服务端 COUNT 返回，不必再拉一次全库
    const req = ++reqRef.current
    try {
      const [f, g] = await Promise.all([
        api.listFiles(mode, group, ungrouped, page, pageSize),
        api.listGroups(mode),
      ])
      setFiles(f.items)
      setGroups(g)
      setTotal(f.total)
      setTotalCount(f.total_all)
      setSelected([])
      // 恢复的分组可能已被删除；选中「未分组」时分组也应为空
      if (group && (ungrouped || !g.some((x: any) => x.id === group))) setGroup('')
    } finally {
      // 期间又切换了分组 / 资料库时，这次结果已过期，不作数
      if (req === reqRef.current) setLoadedFor(mode)
    }
  }, [mode, group, ungrouped, page, pageSize, setGroup])
  useEffect(() => { void load() }, [load])

  const uploadFiles = useCallback(async (list: FileList | File[]) => {
    const target = ungrouped ? '' : group
    let ok = 0, fail = 0
    for (const file of Array.from(list)) {
      try { await api.upload(file, mode, target); ok++ }
      catch (e: any) { fail++; toast(`${file.name} 上传失败：${e.message}`, 'error') }
    }
    if (ok) { toast(`已上传 ${ok} 个文件${fail ? `，${fail} 个失败` : ''}`); await load() }
  }, [mode, group, ungrouped, load])

  useEffect(() => {
    if (mode === 'vault') return
    const onPaste = (e: ClipboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      const pasted = Array.from(e.clipboardData?.items || [])
        .filter(i => i.type.startsWith('image/'))
        .map(i => i.getAsFile())
        .filter(Boolean) as File[]
      if (!pasted.length) return
      e.preventDefault()
      void uploadFiles(pasted)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [mode, uploadFiles])

  const { saving, run } = useSaving()

  const addGroup = async () => {
    const name = newGroup.trim()
    if (!name) return
    try { await api.createGroup(name, mode); setNewGroup(''); await load(); toast('分组已创建') }
    catch (e: any) { toast(e.message, 'error') }
  }

  /** 右键「新建子目录」：指定顶层父分组；后端保证只允许一层 */
  const createSubGroup = () => run(async () => {
    const name = subGroupName.trim()
    if (!name || !subGroupParent) return
    try {
      await api.createGroup(name, mode, subGroupParent.id)
      setCollapsedGroups(m => ({ ...m, [subGroupParent.id]: false }))
      setSubGroupParent(null); setSubGroupName('')
      await load()
      toast('子目录已创建')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const saveRename = () => run(async () => {
    if (!rename || !renameValue.trim()) return
    try {
      await api.renameGroup(rename.id, renameValue.trim(), mode)
      setRename(null); await load(); toast('分组已改名')
    } catch (e: any) { toast(e.message, 'error') }
  })

  /** 改名只更新本地这一条：不整表刷新，列表滚动位置、勾选态与分组筛选都不被打断。 */
  const commitRename = async (f: any, name: string): Promise<boolean> => {
    try {
      const res = await api.renameFile(f.id, name, mode)
      const next = res?.name || name
      setFiles(prev => prev.map(x => x.id === f.id ? { ...x, original_name: next } : x))
      setPreview((p: any) => p?.id === f.id ? { ...p, original_name: next } : p)
      setRenaming(r => r === f.id ? null : r)
      toast('文件已重命名')
      return true
    } catch (e: any) {
      toast(e?.message || '重命名失败，请重试', 'error')
      return false
    }
  }

  const dropGroup = async (targetId: string) => {
    if (!dragGroup || dragGroup === targetId) return
    // 只有顶层参与排序：子目录不 draggable，后端也只校验顶层全量 ids
    const ids = roots.map(g => g.id)
    const from = ids.indexOf(dragGroup)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    ids.splice(to, 0, ids.splice(from, 1)[0])
    try { await api.reorderGroups(mode, ids); await load(); toast('分组顺序已更新') }
    catch (e: any) { toast(e.message, 'error') }
    finally { setDragGroup(null); setDragOver(null) }
  }

  const toggleSelect = (id: string) => setSelected(s => s.includes(id) ? s.filter(x => x !== id) : [...s, id])

  // 全选只作用于当前页列出的文件，范围与用户所见一致
  const visibleIds = pageRows.map(f => f.id)
  const allSelected = visibleIds.length > 0 && visibleIds.every(id => selected.includes(id))
  const someSelected = selected.length > 0 && !allSelected
  useEffect(() => {
    if (allCheckbox.current) allCheckbox.current.indeterminate = someSelected
  }, [someSelected, files.length])
  const toggleSelectAll = () => setSelected(allSelected ? [] : visibleIds)

  const openBatchDelete = () => {
    const ids = new Set(selected)
    const targets = files.filter(f => ids.has(f.id)).map(f => ({ id: f.id, name: f.original_name || f.id }))
    if (targets.length) setConfirmBatch(targets)
  }

  /** 串行删除：SQLite 单写锁，并发删除会互相抢锁；单个失败不影响其它项，最后逐项汇总。 */
  const doBatchDelete = () => run(async () => {
    const targets = confirmBatch || []
    let ok = 0
    const failed: { name: string; reason: string }[] = []
    for (const f of targets) {
      try { await api.deleteFile(f.id); ok++ }
      catch (e: any) { failed.push({ name: f.name, reason: e?.message || '删除失败' }) }
    }
    setConfirmBatch(null)
    try { await load() }
    catch (e: any) { toast(`删除完成，但列表刷新失败：${e?.message || '未知错误'}`, 'error') }
    if (failed.length) {
      const preview = failed.slice(0, 2).map(x => `${x.name}（${x.reason}）`).join('；')
      toast(`已删除 ${ok} 个，${failed.length} 个未删除：${preview}${failed.length > 2 ? ' …' : ''}`, 'error')
    } else if (ok) toast(`已删除 ${ok} 个文件`)
  })

  const doMove = () => run(async () => {
    if (!moveIds?.length) return
    const target = moveTarget === '__none__' ? '' : moveTarget
    try {
      if (moveIds.length === 1) await api.moveFile(moveIds[0], target)
      else await api.moveFiles(moveIds, target)
      setMoveIds(null); await load(); toast('已更新分组')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const openMove = (ids: string[]) => {
    setMoveIds(ids)
    // 默认目标取文件当前分组；「全部分组」视图里直接点确定不应把文件移到未分组
    const currentGroup = files.find(f => f.id === ids[0])?.group_id
    setMoveTarget(currentGroup || (group && !ungrouped ? group : '__none__'))
  }

  // 改组下拉展平两层，子目录带父名前缀，避免同名子目录分不清归属
  const groupOptions = [
    { value: '__none__', label: '未分组' },
    ...groups.map(g => {
      const pid = parentIdOf(g)
      const parent = pid ? groups.find(x => x.id === pid) : null
      return { value: g.id, label: parent ? `${parent.name} / ${g.name}` : g.name }
    }),
  ]

  const allCount = totalCount

  /** 名称本身就是入口：常驻淡铅笔提示可改名，点击后原地编辑（卡片 / 列表共用）。 */
  const renderName = (f: any, inline = false) => (
    <div className={`file-name-row ${inline ? 'is-inline' : ''} ${renaming === f.id ? 'is-editing' : ''}`}>
      {renaming === f.id
        ? <FileRenameInput initial={f.original_name || ''} onCommit={name => commitRename(f, name)}
            onCancel={() => setRenaming(r => r === f.id ? null : r)} />
        : <button type="button" className="file-name" title={`${f.original_name} · 点击重命名`}
            aria-label={`重命名 ${f.original_name}`} onClick={() => setRenaming(f.id)}>
            <span className="file-name-text">{f.original_name}</span>
            <svg className="file-name-pencil" viewBox="0 0 16 16" width="12" height="12"
              fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"
              strokeLinejoin="round" aria-hidden="true">
              <path d="M10.6 2.9 13.1 5.4 5.9 12.6 3 13.3l.7-2.9 6.9-7.5Z" />
              <path d="M9.5 4 12 6.5" />
            </svg>
          </button>}
    </div>
  )

  return (
    <div className="layout layout-full">
      <div className="main-col">
        <div className="toolbar">
          <div className="group-create">
            <input className="input" placeholder="新分组名" value={newGroup}
              onChange={e => setNewGroup(e.target.value)} onKeyDown={e => e.key === 'Enter' && void addGroup()} />
            <button className="btn" onClick={() => void addGroup()}>建分组</button>
          </div>
          <label className="btn btn-primary" style={{ marginLeft: 'auto' }}>
            上传文件
            <input type="file" multiple hidden onChange={e => e.target.files && void uploadFiles(e.target.files)} />
          </label>
          <ViewSwitch value={view} onChange={switchView} />
        </div>

        <div className="tree-layout">
          <div className="tree-panel" ref={treeRef}
            onContextMenu={e => {
              const el = (e.target as HTMLElement).closest<HTMLElement>('[data-group-id]')
              if (!el) return
              const g = groups.find(x => x.id === el.dataset.groupId)
              if (!g) return
              e.preventDefault()
              setCtx({ x: e.clientX, y: e.clientY, group: g })
            }}>
            <div className="tree-title">分组目录</div>
            <button className={`tree-item ${!group && !ungrouped ? 'is-active' : ''}`}
              onClick={() => { setGroup(''); setUngrouped(false) }}>
              <span className="tw">▸</span><span className="tree-name">全部分组</span><span className="cnt">{allCount}</span>
            </button>
            <button className={`tree-item ${ungrouped ? 'is-active' : ''}`}
              onClick={() => { setGroup(''); setUngrouped(true) }}>
              <span className="tw">▸</span><span className="tree-name">未分组</span>
            </button>
            {roots.map(g => {
              const kids = childrenOf(g.id)
              const open = !collapsedGroups[g.id]
              return (
                <React.Fragment key={g.id}>
                  <div role="button" tabIndex={0} data-group-id={g.id}
                    className={`tree-item file-group-row is-root ${group === g.id && !ungrouped ? 'is-active' : ''} ${dragOver === g.id ? 'is-dragover' : ''}`}
                    draggable
                    onDragStart={() => setDragGroup(g.id)}
                    onDragOver={e => { e.preventDefault(); setDragOver(g.id) }}
                    onDragLeave={() => setDragOver(null)}
                    onDrop={e => { e.preventDefault(); void dropGroup(g.id) }}
                    onDragEnd={() => { setDragGroup(null); setDragOver(null) }}
                    onClick={() => { setGroup(g.id); setUngrouped(false) }}
                    onKeyDown={e => { if (e.key === 'Enter') { setGroup(g.id); setUngrouped(false) } }}>
                    <button type="button" className={`tree-toggle ${kids.length ? '' : 'is-empty'}`}
                      aria-label={open ? '折叠子目录' : '展开子目录'}
                      aria-expanded={kids.length ? open : undefined}
                      onClick={e => {
                        e.stopPropagation()
                        if (kids.length) setCollapsedGroups(m => ({ ...m, [g.id]: !m[g.id] }))
                      }}>
                      {kids.length ? (open ? '▾' : '▸') : '·'}
                    </button>
                    <span className="tw">⠿</span>
                    <span className="tree-name" title={g.name}>{groupNameLabel(g.name)}</span>
                    {kids.length > 0 && <span className="tree-sub-count" title={`${kids.length} 个子目录`}>{kids.length}</span>}
                    <span className="cnt">{g.file_count || 0}</span>
                    <button type="button" className="icon-btn" title="重命名" aria-label="重命名分组"
                      onClick={e => { e.stopPropagation(); setRename(g); setRenameValue(g.name) }}>✎</button>
                    <button type="button" className="icon-btn" title="删除分组" aria-label="删除分组"
                      onClick={e => { e.stopPropagation(); setConfirmGroup(g) }}>✕</button>
                  </div>
                  {kids.length > 0 && open && <div className="tree-children">
                    {kids.map(c => (
                      <div key={c.id} role="button" tabIndex={0} data-group-id={c.id}
                        className={`tree-item file-group-row is-child ${group === c.id && !ungrouped ? 'is-active' : ''}`}
                        onClick={() => { setGroup(c.id); setUngrouped(false) }}
                        onKeyDown={e => { if (e.key === 'Enter') { setGroup(c.id); setUngrouped(false) } }}>
                        <span className="tree-elbow" aria-hidden="true" />
                        <span className="tree-name" title={c.name}>{groupNameLabel(c.name)}</span>
                        <span className="cnt">{c.file_count || 0}</span>
                        <button type="button" className="icon-btn" title="重命名" aria-label="重命名子目录"
                          onClick={e => { e.stopPropagation(); setRename(c); setRenameValue(c.name) }}>✎</button>
                        <button type="button" className="icon-btn" title="删除子目录" aria-label="删除子目录"
                          onClick={e => { e.stopPropagation(); setConfirmGroup(c) }}>✕</button>
                      </div>
                    ))}
                  </div>}
                </React.Fragment>
              )
            })}
            {groups.length === 0 && <div className="paste-hint" style={{ padding: '4px 8px' }}>暂无分组，右键分组可新建子目录</div>}

            {/* 右键菜单：0 尺寸锚点放在鼠标位置，Popover 复用其定位逻辑；换 key 保证每次右键重新定位 */}
            {ctx && <>
              <div ref={ctxAnchor} className="group-ctx-anchor" aria-hidden="true"
                style={{ left: ctx.x, top: ctx.y }} />
              <Popover key={`${ctx.x}-${ctx.y}-${ctx.group.id}`} anchorRef={ctxAnchor}
                onClose={() => setCtx(null)} className="sel-menu group-ctx-menu"
                minWidth={190} role="menu" label="分组操作">
                <div className="group-ctx-head">{ctx.group.name}</div>
                {!parentIdOf(ctx.group)
                  ? <button type="button" className="sel-item" onClick={() => {
                    setSubGroupParent(ctx.group); setSubGroupName(''); setCtx(null)
                  }}>＋ 新建子目录</button>
                  : <button type="button" className="sel-item" onClick={() => {
                    const parent = groups.find(x => x.id === parentIdOf(ctx.group))
                    if (parent) { setSubGroupParent(parent); setSubGroupName('') }
                    setCtx(null)
                  }}>＋ 新建同级目录</button>}
                <button type="button" className="sel-item" onClick={() => {
                  setRename(ctx.group); setRenameValue(ctx.group.name); setCtx(null)
                }}>重命名</button>
                <button type="button" className="sel-item is-danger" onClick={() => {
                  setConfirmGroup(ctx.group); setCtx(null)
                }}>删除</button>
              </Popover>
            </>}
          </div>

          <div className="file-list-col">
            <div className={`card upload-drop ${dragFile ? 'is-dragging' : ''}`}
              onDragOver={e => { e.preventDefault(); setDragFile(true) }}
              onDragLeave={() => setDragFile(false)}
              onDrop={e => { e.preventDefault(); setDragFile(false); if (e.dataTransfer.files.length) void uploadFiles(e.dataTransfer.files) }}>
              <div className="paste-hint" style={{ textAlign: 'center' }}>
                当前目标：{ungrouped ? '未分组' : (groups.find(g => g.id === group)?.name || '全部分组（未分组）')}
              </div>
            </div>

            {loadedFor === mode && files.length > 0 && <div className={`file-select-bar ${selected.length > 0 ? 'is-active' : ''}`}>
              <label className="file-select-all">
                <input type="checkbox" ref={allCheckbox} checked={allSelected}
                  onChange={toggleSelectAll} aria-label={`全选本页 ${pageRows.length} 个文件`} />
                全选本页 {pageRows.length} 个文件
              </label>
              {selected.length > 0 && <>
                <span className="file-select-count">已选 {selected.length} 项</span>
                <button className="btn btn-sm btn-primary" onClick={() => openMove(selected)}>批量改组</button>
                <button className="btn btn-sm btn-danger" onClick={openBatchDelete}>批量删除 {selected.length} 项</button>
                <button className="btn btn-sm" onClick={() => setSelected([])}>取消选择</button>
              </>}
            </div>}

            {loadedFor !== mode ? null : files.length === 0 ? <div className="empty">该分组暂无文件</div> : view === 'grid' ? (
              <div className="scroll-list file-list-scroll" key={page}><div className="thumb-grid">
                {pageRows.map(f => (
                  <div key={f.id} className="thumb">
                    <input type="checkbox" className="file-check" aria-label={`选择 ${f.original_name}`}
                      checked={selected.includes(f.id)} onChange={() => toggleSelect(f.id)} />
                    <div className={`file-thumb-click ${isPreviewable(f) ? 'is-zoomable' : ''}`}
                      onClick={() => isPreviewable(f) && setPreview(f)}>
                      {isImage(f.mime)
                        ? <img src={withBase(`/api/files/${f.id}/preview`)} alt={f.original_name} />
                        : <div className="thumb-file">{kindLabel(f)}</div>}
                    </div>
                    <div className="thumb-meta">
                      {renderName(f)}
                      <div className="thumb-actions">
                        {isPreviewable(f) && <button className="btn btn-sm" onClick={() => setPreview(f)}>预览</button>}
                        <button className="btn btn-sm" onClick={() => openMove([f.id])}>改组</button>
                        <a className="btn btn-sm" href={withBase(`/api/files/${f.id}/download`)}>下载</a>
                        <button className="btn btn-sm btn-danger" onClick={() => setConfirmFile(f)}>删除</button>
                      </div>
                    </div>
                  </div>
                ))}
              </div></div>
            ) : (
              <div className="table-scroll scroll-list file-list-scroll" key={page}><table className="table files-table">
                {/* 固定列给紧凑宽度，名称列吃满剩余空间：文件名尽量完整显示 */}
                <colgroup>
                  <col className="col-num" />
                  <col className="col-name" />
                  <col className="col-group" />
                  <col className="col-size" />
                  <col className="col-time" />
                  <col className="col-actions" />
                </colgroup>
                <thead><tr><th>#</th><th>名称</th><th>分组</th><th>大小</th><th>上传时间</th><th>操作</th></tr></thead>
                <tbody>{pageRows.map((f, i) => (
                  <tr key={f.id}>
                    <td className="rownum">{String(offset + i + 1).padStart(2, '0')}</td>
                    <td>
                      <div className="file-name-cell">
                        <input type="checkbox" className="file-check-inline" aria-label={`选择 ${f.original_name}`}
                          checked={selected.includes(f.id)} onChange={() => toggleSelect(f.id)} />
                        {renderName(f, true)}
                      </div>
                    </td>
                    <td className="file-group-cell"
                      title={f.group_id ? (groups.find(g => g.id === f.group_id)?.name || '') : ''}>
                      {f.group_id ? groupNameLabel(groups.find(g => g.id === f.group_id)?.name || '—') : '未分组'}
                    </td>
                    <td className="mono">{(f.size / 1024).toFixed(0)} KB</td>
                    <td className="mono">{f.uploaded_at?.slice(0, 10)}</td>
                    <td><div className="actions">
                      {isPreviewable(f) && <button className="btn btn-sm" onClick={() => setPreview(f)}>预览</button>}
                      <button className="btn btn-sm" onClick={() => openMove([f.id])}>改组</button>
                      <a className="btn btn-sm" href={withBase(`/api/files/${f.id}/download`)}>下载</a>
                      <button className="btn btn-sm btn-danger" onClick={() => setConfirmFile(f)}>删除</button>
                    </div></td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </div>
        </div>
        {/* 分页是整块内容区的控件：放在两列下方横跨，左树底边才能与列表区底边齐平 */}
        {loadedFor === mode && <Pager {...pagerProps} />}
      </div>
      {rename && <Modal title="重命名分组" onClose={() => setRename(null)}>
        <Field label="分组名"><input className="input" value={renameValue} onChange={e => setRenameValue(e.target.value)} /></Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setRename(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void saveRename()}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </Modal>}

      {subGroupParent && <Modal title={`在「${subGroupParent.name}」下新建子目录`}
        className="group-sub-modal" onClose={() => { if (!saving) setSubGroupParent(null) }}>
        <Field label="子目录名"><input className="input" value={subGroupName} autoFocus
          placeholder="例如：2026 / 合同 / 截图"
          onChange={e => setSubGroupName(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && void createSubGroup()} /></Field>
        <div className="paste-hint">只支持一级子目录，子目录下不能再建子目录。</div>
        <div className="modal-foot">
          <button className="btn" onClick={() => setSubGroupParent(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving || !subGroupName.trim()}
            onClick={() => void createSubGroup()}>{saving ? '创建中…' : '创建'}</button>
        </div>
      </Modal>}

      {confirmGroup && <Confirm text={(() => {
        const kids = parentIdOf(confirmGroup) ? [] : childrenOf(confirmGroup.id)
        const label = parentIdOf(confirmGroup) ? '子目录' : '分组'
        return kids.length
          ? `删除分组「${confirmGroup.name}」？其下 ${kids.length} 个子目录会一并删除，所有相关文件移到未分组。`
          : `删除${label}「${confirmGroup.name}」？组内文件会移到未分组。`
      })()}
        onCancel={() => setConfirmGroup(null)}
        onConfirm={async () => {
          try { await api.deleteGroup(confirmGroup.id); setConfirmGroup(null); await load(); toast('已删除') }
          catch (e: any) { toast(e.message, 'error') }
        }} />}

      {confirmFile && <Confirm text={`删除文件「${confirmFile.original_name}」？`}
        onCancel={() => setConfirmFile(null)}
        onConfirm={async () => { await api.deleteFile(confirmFile.id); setConfirmFile(null); await load(); toast('已删除') }} />}

      {confirmBatch && <Modal title="批量删除文件" className="danger-modal"
        onClose={() => { if (!saving) setConfirmBatch(null) }}>
        <div className="danger-alert" role="alert">
          <div>
            <strong>即将永久删除 {confirmBatch.length} 个文件</strong>
            <p>文件会从资料库和服务器一并删除。</p>
          </div>
        </div>
        <div className="danger-list">
          <ul>
            {confirmBatch.slice(0, 8).map(f => <li key={f.id}>{f.name}</li>)}
            {confirmBatch.length > 8 && <li>…其余 {confirmBatch.length - 8} 个</li>}
          </ul>
        </div>
        <div className="paste-hint">被内容引用的图片会跳过。</div>
        <div className="modal-foot">
          <button className="btn" disabled={saving} onClick={() => setConfirmBatch(null)}>取消</button>
          <button className="btn btn-danger" disabled={saving} onClick={() => void doBatchDelete()}>
            {saving ? '删除中…' : `永久删除 ${confirmBatch.length} 个文件`}
          </button>
        </div>
      </Modal>}

      {moveIds && <Modal title={moveIds.length === 1 ? '修改分组' : `批量移动 ${moveIds.length} 项`} onClose={() => setMoveIds(null)}>
        <Field label="目标分组"><Select value={moveTarget} options={groupOptions} onChange={setMoveTarget} /></Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setMoveIds(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void doMove()}>{saving ? '处理中…' : '确定'}</button>
        </div>
      </Modal>}

      {preview && <FilePreviewModal key={preview.id} file={preview} onClose={() => setPreview(null)} />}
    </div>
  )
}
