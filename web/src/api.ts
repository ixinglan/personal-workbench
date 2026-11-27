import type { Item, Page } from './types'

const BASE = '/api'

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  })
  if (!res.ok) {
    // Response body 只能读一次：先取文本，再尝试解析 JSON，避免二次读取抛错吞掉原文
    const raw = await res.text()
    let detail = ''
    try { detail = JSON.parse(raw).detail || raw } catch { detail = raw }
    throw new Error(detail || `请求失败 ${res.status}`)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

export const api = {
  health: () => request<any>('/health'),
  authStatus: () => request<any>('/auth/status'),
  login: (password: string) => request<any>('/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  setup: (password: string) => request<any>('/auth/setup', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request<any>('/auth/logout', { method: 'POST' }),
  list: <T = any>(table: string, params: Record<string, any> = {}) => {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])).toString()
    return request<Page<T>>(`/data/${table}${qs ? '?' + qs : ''}`)
  },
  create: (table: string, data: any) => request<Item>(`/data/${table}`, { method: 'POST', body: JSON.stringify(data) }),
  update: (table: string, id: string, data: any) => request<Item>(`/data/${table}/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  remove: (table: string, id: string) => request<any>(`/data/${table}/${id}`, { method: 'DELETE' }),
  patch: (path: string, data: any) => request<any>(`/data/${path}`, { method: 'PATCH', body: JSON.stringify(data) }),
  todosView: (scope: string) => request<any>(`/data/todos/view/${scope}`),
  overview: () => request<any>('/data/overview'),
  upload: async (file: File, libraryType = 'library', groupId = '', note = '') => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('library_type', libraryType)
    fd.append('group_id', groupId)
    fd.append('note', note)
    const res = await fetch('/api/files/upload', { method: 'POST', credentials: 'same-origin', body: fd })
    if (!res.ok) throw new Error((await res.json()).detail || '上传失败')
    return res.json()
  },
  listFiles: (lib: string, groupId = '', ungrouped = false) =>
    request<any[]>(`/files/list/${lib}${ungrouped ? '?ungrouped=1' : groupId ? '?group_id=' + encodeURIComponent(groupId) : ''}`),
  deleteFile: (id: string) => request<any>(`/files/${id}`, { method: 'DELETE' }),
  listGroups: (lib: string) => request<any[]>(`/files/groups/${lib}`),
  createGroup: (name: string, lib: string) => request<any>('/files/groups', { method: 'POST', body: JSON.stringify({ name, library_type: lib }) }),
  renameGroup: (id: string, name: string, lib: string) => request<any>(`/files/groups/${id}`, { method: 'PATCH', body: JSON.stringify({ name, library_type: lib }) }),
  deleteGroup: (id: string) => request<any>(`/files/groups/${id}`, { method: 'DELETE' }),
  reorderGroups: (lib: string, orderedIds: string[]) => request<any>('/files/groups/order', { method: 'PUT', body: JSON.stringify({ library_type: lib, ordered_ids: orderedIds }) }),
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
    const blob = await res.blob()
    const cd = res.headers.get('Content-Disposition') || ''
    const m = /filename="?([^";]+)"?/.exec(cd)
    const name = m ? m[1] : 'export'
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = name
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  },
  exportDeployment: (id: string, fmt: string) => api.downloadExport(`/export/deployment/${id}/${fmt}`),
  exportMindmap: (id: string) => api.downloadExport(`/export/mindmap/${id}/md`),
  backups: () => request<any[]>('/system/backups'),
  backup: () => request<any>('/system/backup', { method: 'POST' }),
  dailyReports: () => request<any[]>('/data/reports/daily'),
  saveDailyReport: (work_date: string, content: string) => request<any>('/data/reports/daily', { method: 'POST', body: JSON.stringify({ work_date, content }) }),
  weeklyReports: () => request<any[]>('/data/reports/weekly'),
  saveWeeklyReport: (content: string, week_label: string, week_start: string) => request<any>('/data/reports/weekly', { method: 'POST', body: JSON.stringify({ content, week_label, week_start }) }),
}
