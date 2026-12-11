import type { Item, ListMeta, Page } from './types'
import { withBase } from './base'

/** 部署预览的三种结果：MD 原文、真实 PDF、无 PDF 渲染能力时的 A4 版式 HTML。 */
export type DeploymentPreview =
  | { kind: 'md'; text: string }
  | { kind: 'pdf'; blob: Blob }
  | { kind: 'html'; html: string }

const BASE = withBase('/api')

/** 空值不下推：后端会把它当成「不加这个筛选条件」 */
const qsOf = (params: Record<string, any>) =>
  new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])
  ).toString()

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  })
  if (!res.ok) {
    // 服务端判定私档已锁定（空闲超时 / 别处手动锁定）：统一广播，让已打开页面立即回到锁定态
    if (res.status === 423) window.dispatchEvent(new CustomEvent('wb-vault-locked'))
    // Response body 只能读一次：先取文本，再尝试解析 JSON，避免二次读取抛错吞掉原文
    const raw = await res.text()
    let detail = ''
    try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
    throw new Error(detail || `请求失败 ${res.status}`)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

/** 解析 Content-Disposition（中文名走 RFC 5987 filename*）并触发浏览器下载 */
export async function saveResponse(res: Response): Promise<void> {
  const blob = await res.blob()
  const cd = res.headers.get('Content-Disposition') || ''
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)
  const plain = /filename="?([^";]+)"?/i.exec(cd)
  let name = plain ? plain[1] : 'export'
  if (star) { try { name = decodeURIComponent(star[1].trim()) } catch { /* 保留 ASCII 回退名 */ } }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * 服务端缺少 PDF 渲染能力时的降级：把排版 HTML 写进离屏 iframe，用浏览器
 * 自带打印引擎「另存为 PDF」。不新开标签页、不依赖 pango/cairo，中文由
 * 浏览器系统字体渲染；打印默认文件名取部署标题。
 */
export function printHtmlDocument(html: string, title: string): void {
  const iframe = document.createElement('iframe')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.setAttribute('title', 'PDF 打印预览')
  // display:none / 0 宽高会让打印布局塌陷成空白页，必须给实际 A4 宽度并移到视口外
  iframe.style.cssText = 'position:fixed;left:0;top:-10000px;width:794px;height:1123px;border:0;opacity:0;pointer-events:none'
  const originalTitle = document.title
  document.title = title
  const ac = new AbortController()
  let done = false
  const cleanup = () => {
    if (done) return
    done = true
    ac.abort()
    document.title = originalTitle
    iframe.remove()
  }
  document.body.appendChild(iframe)
  const win = iframe.contentWindow
  const doc = iframe.contentDocument
  if (!win || !doc) { cleanup(); throw new Error('当前浏览器不支持打印导出') }
  doc.open(); doc.write(html); doc.close()
  doc.title = title
  win.addEventListener('afterprint', cleanup, { signal: ac.signal })
  window.addEventListener('afterprint', cleanup, { signal: ac.signal })
  // 兜底：个别浏览器不触发 afterprint，或用户直接关掉打印窗口
  window.setTimeout(cleanup, 120000)
  window.setTimeout(() => { if (!done) { win.focus(); win.print() } }, 120)
}

export const api = {
  health: () => request<any>('/health'),
  authStatus: () => request<any>('/auth/status'),
  login: (password: string) => request<any>('/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  setup: (password: string) => request<any>('/auth/setup', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request<any>('/auth/logout', { method: 'POST' }),
  /** 私档独立口令：状态、首次设置、解锁、锁定、改口令、主口令重置 */
  vaultStatus: () => request<{ configured: boolean; unlocked: boolean; idle_seconds: number }>('/auth/vault/status'),
  vaultSetup: (password: string) => request<any>('/auth/vault/setup', { method: 'POST', body: JSON.stringify({ password }) }),
  vaultUnlock: (password: string) => request<any>('/auth/vault/unlock', { method: 'POST', body: JSON.stringify({ password }) }),
  vaultLock: () => request<any>('/auth/vault/lock', { method: 'POST' }),
  vaultChange: (current: string, next: string) => request<any>('/auth/vault/change',
    { method: 'POST', body: JSON.stringify({ current_password: current, new_password: next }) }),
  vaultReset: (password: string) => request<any>('/auth/vault/reset', { method: 'POST', body: JSON.stringify({ password }) }),
  /** 私档密码本：专用接口，只在解锁窗口内可读写；列表不含明文，单条 /secret 按需取。
   *  搜索与分页都下推到服务端，避免只过滤当前页导致 total 对不上。 */
  vaultCreds: (params: { page?: number; size?: number; q?: string } = {}) => {
    const qs = qsOf(params)
    return request<Page<any>>(`/vault/credentials${qs ? '?' + qs : ''}`)
  },
  vaultCredSecret: (id: string) => request<{ password: string; note: string }>(`/vault/credentials/${id}/secret`),
  createVaultCred: (data: any) => request<any>('/vault/credentials',
    { method: 'POST', body: JSON.stringify(data) }),
  updateVaultCred: (id: string, data: any) => request<any>(`/vault/credentials/${id}`,
    { method: 'PUT', body: JSON.stringify(data) }),
  deleteVaultCred: (id: string) => request<any>(`/vault/credentials/${id}`, { method: 'DELETE' }),
  /** 速记草稿转正：服务端单事务生成摘录并删除草稿 */
  promoteDraft: (id: string) => request<{ id: string; ok: boolean }>(`/drafts/${id}/promote`,
    { method: 'POST' }),
  /** Agent 凭据：仅浏览器登录态可管理；clientSecret 明文只在签发时返回一次 */
  agentClients: () => request<any[]>('/agent/clients'),
  createAgentClient: (data: { name?: string; client_id?: string; client_secret?: string }) =>
    request<{ ok: boolean; client: { name: string; client_id: string; client_secret: string; created_at: string } }>(
      '/agent/clients', { method: 'POST', body: JSON.stringify(data) }),
  deleteAgentClient: (id: string) => request<any>(`/agent/clients/${id}`, { method: 'DELETE' }),
  /** 总览座右铭：走专用 settings 接口，settings 表不在通用 CRUD 白名单内 */
  motto: () => request<{ value: string }>('/settings/motto'),
  saveMotto: (value: string) => request<{ value: string }>('/settings/motto',
    { method: 'PUT', body: JSON.stringify({ value }) }),
  list: <T = any>(table: string, params: Record<string, any> = {}) => {
    const qs = qsOf(params)
    return request<Page<T>>(`/data/${table}${qs ? '?' + qs : ''}`)
  },
  /** 列表侧栏 / 标签栏的聚合数据（只扫描必要列，不随翻页重复取） */
  meta: (table: string, params: Record<string, any> = {}) => {
    const qs = qsOf(params)
    return request<ListMeta>(`/data/${table}/meta${qs ? '?' + qs : ''}`)
  },
  create: (table: string, data: any) => request<Item>(`/data/${table}`, { method: 'POST', body: JSON.stringify(data) }),
  update: (table: string, id: string, data: any) => request<Item>(`/data/${table}/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  remove: (table: string, id: string) => request<any>(`/data/${table}/${id}`, { method: 'DELETE' }),
  patch: (path: string, data: any) => request<any>(`/data/${path}`, { method: 'PATCH', body: JSON.stringify(data) }),
  todosView: (scope: string, params: Record<string, any> = {}) => {
    const qs = qsOf(params)
    return request<any>(`/data/todos/view/${scope}${qs ? '?' + qs : ''}`)
  },
  /** 重复待办的下一期日期：算法只在服务端有一份，前端不实现「加 N 月」 */
  previewRecurrence: (rule: any, seq: number, completed_on?: string, next_due?: string) =>
    request<import('./types').RecurrencePreview>('/data/todos/recurrence-preview',
      { method: 'POST', body: JSON.stringify({ rule, seq, completed_on, next_due }) }),
  overview: () => request<any>('/data/overview'),
  upload: async (file: File, libraryType = 'library', groupId = '', note = '') => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('library_type', libraryType)
    fd.append('group_id', groupId)
    fd.append('note', note)
    const res = await fetch(withBase('/api/files/upload'), { method: 'POST', credentials: 'same-origin', body: fd })
    if (!res.ok) {
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `上传失败 ${res.status}`)
    }
    return res.json()
  },
  listFiles: (lib: string, groupId = '', ungrouped = false, page = 1, size = 20) => {
    const qs = new URLSearchParams({ page: String(page), size: String(size) })
    if (ungrouped) qs.set('ungrouped', '1')
    else if (groupId) qs.set('group_id', groupId)
    return request<Page<any> & { total_all: number }>(`/files/list/${lib}?${qs.toString()}`)
  },
  deleteFile: (id: string) => request<any>(`/files/${id}`, { method: 'DELETE' }),
  /** Word/Excel/PPT 预览：服务端转 PDF 后以 Blob 返回，交给 iframe 的 objectURL 展示。
   *  不走 request()：二进制响应不能按 JSON 解析，但 423 私档锁定事件仍要统一广播。 */
  officePreview: async (id: string, signal?: AbortSignal): Promise<Blob> => {
    const res = await fetch(BASE + `/files/${id}/preview/rendered`,
      { credentials: 'same-origin', signal })
    if (!res.ok) {
      if (res.status === 423) window.dispatchEvent(new CustomEvent('wb-vault-locked'))
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `预览生成失败 ${res.status}`)
    }
    return res.blob()
  },
  renameFile: (id: string, name: string, lib: string) =>
    request<{ ok: boolean; name: string }>(`/files/${id}/name`, {
      method: 'PATCH', body: JSON.stringify({ name, library_type: lib }),
    }),
  listGroups: (lib: string) => request<any[]>(`/files/groups/${lib}`),
  createGroup: (name: string, lib: string, parentId = '') => request<any>('/files/groups', {
    method: 'POST', body: JSON.stringify({ name, library_type: lib, parent_id: parentId }),
  }),
  renameGroup: (id: string, name: string, lib: string) => request<any>(`/files/groups/${id}`, { method: 'PATCH', body: JSON.stringify({ name, library_type: lib }) }),
  deleteGroup: (id: string) => request<any>(`/files/groups/${id}`, { method: 'DELETE' }),
  reorderGroups: (lib: string, orderedIds: string[]) => request<any>('/files/groups/order', { method: 'PUT', body: JSON.stringify({ library_type: lib, ordered_ids: orderedIds }) }),
  /** 工具 tab 拖动排序：提交 tools 表全部 id（含隐藏项），后端整体重写 ord */
  reorderTools: (orderedIds: string[]) => request<any>('/data/tools/order', {
    method: 'PUT', body: JSON.stringify({ ordered_ids: orderedIds }),
  }),
  /** 卡片拖动排序：只传被拖项与目标项，服务端按归属内全量顺序重排，不受分页影响 */
  reorderItems: (table: string, scope: string, movedId: string, targetId: string) =>
    request<any>(`/data/${table}/reorder`, {
      method: 'POST', body: JSON.stringify({ scope, moved_id: movedId, target_id: targetId }),
    }),
  moveFile: (id: string, groupId: string) => request<any>(`/files/${id}/group`, { method: 'PATCH', body: JSON.stringify({ group_id: groupId }) }),
  moveFiles: (ids: string[], groupId: string) => request<any>('/files/move', { method: 'POST', body: JSON.stringify({ file_ids: ids, group_id: groupId }) }),
  /** 下载导出：不打开新标签页，直接以 blob 触发浏览器下载，文件名来自后端 Content-Disposition */
  downloadExport: async (path: string) => {
    const res = await fetch(BASE + path, { credentials: 'same-origin' })
    if (!res.ok) {
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `导出失败 ${res.status}`)
    }
    await saveResponse(res)
  },
  /** 部署导出：服务端有 PDF 渲染能力时直接下载；本地缺系统库则自动降级为打印另存 PDF */
  exportDeployment: async (id: string, fmt: string, title = 'export'): Promise<'downloaded' | 'printed'> => {
    const path = `/export/deployment/${id}/${fmt}`
    if (fmt !== 'pdf') { await api.downloadExport(path); return 'downloaded' }
    const res = await fetch(BASE + path, { credentials: 'same-origin' })
    if (!res.ok) {
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `导出失败 ${res.status}`)
    }
    if (res.headers.get('X-Export-Fallback') === 'print') {
      printHtmlDocument(await res.text(), title)
      return 'printed'
    }
    await saveResponse(res)
    return 'downloaded'
  },
  /** 随记导出：批量传筛选条件由服务端取全量（不受分页影响），单条仍传 ids；PDF 缺系统库时降级打印 */
  exportNotes: async (fmt: 'md' | 'pdf', ids: string[], tab: 'excerpt' | 'arranged', title = '随记导出', filters?: Record<string, any>): Promise<'downloaded' | 'printed'> => {
    const res = await fetch(BASE + `/export/notes/${fmt}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(filters ? { tab, filters } : { ids, tab }),
    })
    if (!res.ok) {
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `导出失败 ${res.status}`)
    }
    if (fmt === 'pdf' && res.headers.get('X-Export-Fallback') === 'print') {
      printHtmlDocument(await res.text(), title)
      return 'printed'
    }
    await saveResponse(res)
    return 'downloaded'
  },
  /** 部署预览：只读拉取与导出同源的内容，不触发下载 / 打印；导出逻辑保持不变 */
  previewDeployment: async (id: string, fmt: 'md' | 'pdf'): Promise<DeploymentPreview> => {
    const res = await fetch(BASE + `/export/deployment/${id}/preview/${fmt}`, { credentials: 'same-origin' })
    if (!res.ok) {
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `预览加载失败 ${res.status}`)
    }
    if (fmt === 'md') return { kind: 'md', text: await res.text() }
    if (res.headers.get('X-Preview-Fallback') === 'html') return { kind: 'html', html: await res.text() }
    return { kind: 'pdf', blob: await res.blob() }
  },
  exportMindmap: (id: string) => api.downloadExport(`/export/mindmap/${id}/md`),
  backups: () => request<any[]>('/system/backups'),
  backup: () => request<any>('/system/backup', { method: 'POST' }),
  dailyReports: () => request<any[]>('/data/reports/daily'),
  saveDailyReport: (work_date: string, content: string) => request<any>('/data/reports/daily', { method: 'POST', body: JSON.stringify({ work_date, content }) }),
  weeklyReports: () => request<any[]>('/data/reports/weekly'),
  saveWeeklyReport: (content: string, week_label: string, week_start: string) => request<any>('/data/reports/weekly', { method: 'POST', body: JSON.stringify({ content, week_label, week_start }) }),
}
