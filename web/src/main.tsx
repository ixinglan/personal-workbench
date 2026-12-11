import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ImageViewerHost } from './components'

/* CSS 加载顺序决定覆盖是否生效：第三方 → 插件 → 字体 → 全站样式 */
import 'mind-elixir/style'
import '@mind-elixir/node-menu/dist/style.css'
import '@fontsource-variable/noto-sans-sc/wght.css'
import '@fontsource-variable/noto-serif-sc/wght.css'
import '@fontsource-variable/bodoni-moda/wght.css'
import '@fontsource-variable/bodoni-moda/wght-italic.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './styles.css'
import './weatherFx.css'

createRoot(document.getElementById('root')!).render(
  <React.StrictMode><App /><ImageViewerHost /></React.StrictMode>
)
