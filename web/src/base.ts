/// <reference types="vite/client" />

/** 站点部署前缀：本地根路径为 ''，/workbench 子路径部署时为 '/workbench'。
 *  Vite 按 base 在构建时注入 import.meta.env.BASE_URL；所有站内绝对路径统一走 withBase，
 *  避免硬编码 /api、/assets、/favicon 在子路径部署时打到主域根路径。 */
export const APP_BASE = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '')

export const withBase = (path: string): string => `${APP_BASE}${path}`

/** 正文里存的是根路径 /api/files/...（含历史数据），渲染时才补部署前缀；
 *  外部链接、data/blob URL 与已带前缀的地址原样返回，避免重复叠加。 */
export const withBaseUrl = (url: string): string => {
  if (!APP_BASE || !url.startsWith('/') || url.startsWith('//')) return url
  if (url === APP_BASE || url.startsWith(`${APP_BASE}/`)) return url
  return `${APP_BASE}${url}`
}
