/** 背景壁纸：与 blog-site 同一套「默认本地图 + 按需取图 + sessionStorage seed」策略。
 *  上游接口经本站 /api/bg/image 同源代理，见 app/background.py 与 index.html 内联脚本。 */

export type BgMode = 'wallpaper' | 'solid'

declare global {
  interface Window {
    wbBgUrlFor?: (seed: string) => string
    wbBgSet?: (seed: string) => string
    wbBgReset?: () => void
    wbBgSetMode?: (mode: BgMode) => void
  }
}

const MODE_KEY = 'wb.bg.mode'

export function wallpaperMode(): BgMode {
  try { return localStorage.getItem(MODE_KEY) === 'solid' ? 'solid' : 'wallpaper' } catch { return 'wallpaper' }
}

export function setWallpaperMode(mode: BgMode): void {
  try { localStorage.setItem(MODE_KEY, mode) } catch { /* 隐私模式下忽略 */ }
  window.wbBgSetMode?.(mode)
}

/** 点「换一张」：先预加载并解码，成功才替换 CSS 变量，失败保留当前背景。 */
export async function refreshWallpaper(): Promise<boolean> {
  const urlFor = window.wbBgUrlFor
  const setSeed = window.wbBgSet
  if (!urlFor || !setSeed) return false

  const seed = Math.random().toString(36).slice(2)
  const url = urlFor(seed)
  const img = new Image()
  let timer = 0

  const decoded = new Promise<void>((resolve, reject) => {
    img.onerror = () => reject(new Error('壁纸加载失败'))
    img.src = url
    if (typeof img.decode === 'function') {
      img.decode().then(() => resolve(), () => reject(new Error('壁纸解码失败')))
    } else {
      img.onload = () => resolve()
    }
  })
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error('壁纸加载超时')), 15000)
  })

  try {
    await Promise.race([decoded, timeout])
  } catch {
    return false
  } finally {
    window.clearTimeout(timer)
  }

  setSeed(seed)
  return true
}

export function resetWallpaper(): void {
  window.wbBgReset?.()
}
