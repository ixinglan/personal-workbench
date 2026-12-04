import { api } from './api'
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

const BASE = withBase('/api/notebook')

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
}
