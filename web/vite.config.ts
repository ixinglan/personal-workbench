import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 默认指向本地 8000；需要并行启动独立测试后端时可用 WB_API_PROXY 覆盖，
// 避免与用户已启动的服务抢端口。
const apiTarget = process.env.WB_API_PROXY || 'http://127.0.0.1:8000'
// 部署前缀：本地默认根路径；服务器 /workbench 子路径由 compose 构建参数注入
const appBase = process.env.VITE_APP_BASE || '/'

export default defineConfig({
  base: appBase,
  plugins: [react()],
  server: {
    proxy: { '/api': apiTarget },
  },
})
