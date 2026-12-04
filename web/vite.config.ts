import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 默认指向本地 8000；需要并行启动独立测试后端时可用 WB_API_PROXY 覆盖，
// 避免与用户已启动的服务抢端口。
const apiTarget = process.env.WB_API_PROXY || 'http://127.0.0.1:8000'
// 部署前缀：本地默认根路径；服务器 /workbench 子路径由 compose 构建参数注入
const appBase = process.env.VITE_APP_BASE || '/'

// index.html 内联 CSS/JS 里的 url() 会在外部 CSS 的 var() 处展开，
// 相对路径会按样式表而非文档解析，必须用带前缀的绝对 URL；构建时注入占位符。
const injectAppBase = {
  name: 'html-app-base',
  transformIndexHtml: {
    order: 'pre' as const,
    handler(html: string) {
      return html.replace(/__APP_BASE__/g, appBase)
    },
  },
}

export default defineConfig({
  base: appBase,
  plugins: [react(), injectAppBase],
  server: {
    proxy: { '/api': apiTarget },
  },
})
