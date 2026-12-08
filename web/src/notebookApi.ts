import { api, printHtmlDocument, saveResponse } from './api'
import { withBase } from './base'

export type NbFolder = {
  id: string; name: string; parent_id: string; sort_order: number
  created_at: string; updated_at: string
}

/** 列表态：不下发正文，只带一段摘要，切目录 / 排序都在前端即时完成 */
export type NbNote = {
  id: string; folder_id: string; title: string; summary: string
  sort_order: number; created_at: string; updated_at: string
}

export type NbNoteDetail = Omit<NbNote, 'summary'> & { content: string }

export type NbImage = {
  id: string; name: string; url: string; mime: string; size: number
  uploaded_at: string; library_type: 'library' | 'work_library'; alt: string
}

export type NbState = { folders: NbFolder[]; notes: NbNote[] }

export type NbSaveResult = {
  ok: boolean; id: string; title: string; folder_id: string
  sort_order: number; updated_at: string; summary: string
}

/** 服务端全文检索：ids 是全部命中笔记，items 只有前 200 条的上下文片段 */
export type NbSearchResult = {
  total: number; truncated: boolean; ids: string[]
  items: { id: string; snippet: string; hits: number }[]
}

export type NbReplaceResult = {
  ok: boolean; notes: number; hits: number; ids: string[]
}

/** 导出范围：指定笔记 / 某个目录（含子目录） / 全部 */
export type NbExportRequest = {
  format: 'md' | 'pdf'
  scope: 'notes' | 'folder' | 'all'
  ids?: string[]
  folder_id?: string
}

export type NbImportFile = { file: File; path: string }

export type NbImportResult = {
  ok: boolean; notes: number; folders: number; assets: number
  skipped: number; warnings: string[]; first_note_id: string
}

const BASE = withBase('/api/notebook')
const EXPORT_BASE = withBase('/api/export/notebook')

/** 与 api.ts 的请求约定保持一致：同源凭证、统一错误文案、423 广播私档锁定。 */
async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  })
  if (!res.ok) {
    if (res.status === 423) window.dispatchEvent(new CustomEvent('wb-vault-locked'))
    const raw = await res.text()
    let detail = ''
    try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
    throw new Error(detail || `请求失败 ${res.status}`)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

const json = (data: unknown): RequestInit => ({ body: JSON.stringify(data) })

export const notebookApi = {
  state: () => request<NbState>('/state'),
  note: (id: string) => request<NbNoteDetail>(`/notes/${encodeURIComponent(id)}`),
  images: (q: string) => request<NbImage[]>(`/images?q=${encodeURIComponent(q)}`),
  /** 正文全文检索下推到服务端：只回 id 与短片段，不把正文搬回前端 */
  search: (q: string, limit = 2000) => request<NbSearchResult>(
    `/search?q=${encodeURIComponent(q)}&limit=${limit}`),
  /** 全量替换限定在传入的检索结果 id 内，服务端单事务执行 */
  replaceAll: (q: string, replacement: string, ids: string[]) => request<NbReplaceResult>(
    '/replace', { method: 'POST', ...json({ q, replacement, ids }) }),
  /** 粘贴 / 拖入的截图仍走资料库上传，正文写 ![名](/api/files/{id}/preview) 引用 */
  uploadImage: (file: File) => api.upload(file, 'library', '', '内嵌图片'),

  createFolder: (name: string, parentId = '') => request<NbFolder>('/folders',
    { method: 'POST', ...json({ name, parent_id: parentId }) }),
  renameFolder: (id: string, name: string) => request<{ ok: boolean; name: string }>(
    `/folders/${encodeURIComponent(id)}`, { method: 'PATCH', ...json({ name }) }),
  deleteFolder: (id: string) => request<{ ok: boolean; moved: number }>(
    `/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reorderFolders: (parentId: string, orderedIds: string[]) => request<{ ok: boolean }>(
    '/folders/order', { method: 'PUT', ...json({ parent_id: parentId, ordered_ids: orderedIds }) }),

  createNote: (folderId: string, title = '', content = '') => request<NbNoteDetail>('/notes',
    { method: 'POST', ...json({ folder_id: folderId, title, content }) }),
  saveNote: (id: string, patch: { title?: string; content?: string; folder_id?: string }) =>
    request<NbSaveResult>(`/notes/${encodeURIComponent(id)}`, { method: 'PATCH', ...json(patch) }),
  deleteNote: (id: string) => request<{ ok: boolean }>(
    `/notes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reorderNotes: (data: { folder_id: string; moved_id: string; target_id: string; position: 'before' | 'after' }) =>
    request<{ ok: boolean; items: { id: string; sort_order: number }[] }>('/notes/order',
      { method: 'PUT', ...json(data) }),

  /** 导出：单篇无附件直接给 .md / .pdf，批量或带附件给 zip；PDF 缺渲染组件时降级打印 */
  exportNotes: async (req: NbExportRequest): Promise<'downloaded' | 'printed'> => {
    const res = await fetch(`${EXPORT_BASE}/${req.format}`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: req.scope, ids: req.ids || [], folder_id: req.folder_id || '' }),
    })
    if (!res.ok) {
      if (res.status === 423) window.dispatchEvent(new CustomEvent('wb-vault-locked'))
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `导出失败 ${res.status}`)
    }
    if (res.headers.get('X-Export-Fallback') === 'print') {
      printHtmlDocument(await res.text(), '笔记本导出')
      return 'printed'
    }
    await saveResponse(res)
    return 'downloaded'
  },

  /** 导入：一次带全部文件与它们的相对路径，服务端按路径还原附件引用 */
  importNotes: async (items: NbImportFile[], folderId: string,
    keepFolders: boolean): Promise<NbImportResult> => {
    const fd = new FormData()
    fd.append('folder_id', folderId)
    fd.append('keep_folders', keepFolders ? '1' : '0')
    fd.append('paths', JSON.stringify(items.map(x => x.path)))
    items.forEach(x => fd.append('files', x.file, x.file.name))
    const res = await fetch(`${BASE}/import`, {
      method: 'POST', credentials: 'same-origin', body: fd,
    })
    if (!res.ok) {
      if (res.status === 423) window.dispatchEvent(new CustomEvent('wb-vault-locked'))
      const raw = await res.text()
      let detail = ''
      try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
      throw new Error(detail || `导入失败 ${res.status}`)
    }
    return res.json()
  },
}
