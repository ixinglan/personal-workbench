export interface SvgNode {
  id: string
  text: string
  children?: SvgNode[]
  me?: Record<string, any>
}

export interface MindmapSvg {
  svg: string
  width: number
  height: number
}

type Side = -1 | 0 | 1
type Layout = 'left' | 'right' | 'side' | 'down'

interface Box {
  node: SvgNode
  parent: Box | null
  children: Box[]
  depth: number
  side: Side
  color: string
  lines: string[]
  fontSize: number
  lineHeight: number
  padX: number
  padY: number
  w: number
  h: number
  x: number
  y: number
  sh: number
  sw: number
}

const ME_LEFT = 0
const ME_RIGHT = 1
const ME_SIDE = 2
const ME_DOWN = 3
const PALETTE = ['#6B7412', '#2F6A5E', '#9A4F22', '#4B5159']
const FONT = "'Noto Sans CJK SC','PingFang SC','Arial',sans-serif"
const MAX_TEXT_WIDTH = 190
const GAP_X = 76
const GAP_Y = 18
const PADDING = 48
const BG = '#F5F2EA'
const ACCENT = '#C7452B'
const TEXT = '#1F1E1B'

let measureCtx: CanvasRenderingContext2D | null = null
function ctx() {
  if (measureCtx) return measureCtx
  if (typeof document === 'undefined') return null
  measureCtx = document.createElement('canvas').getContext('2d')
  return measureCtx
}

function measure(text: string, fontSize: number) {
  const c = ctx()
  if (!c) return text.length * fontSize * 0.6
  c.font = `${fontSize}px ${FONT}`
  return c.measureText(text).width
}

function wrap(text: string, fontSize: number) {
  const out: string[] = []
  for (const paragraph of (text || ' ').split('\n')) {
    let line = ''
    for (const ch of Array.from(paragraph)) {
      const next = line + ch
      if (line && measure(next, fontSize) > MAX_TEXT_WIDTH) {
        out.push(line)
        line = ch
      } else line = next
    }
    out.push(line || ' ')
  }
  return out
}

function escapeXml(s: string) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!))
}

function layoutOf(direction: any): Layout {
  if (direction === ME_LEFT) return 'left'
  if (direction === ME_RIGHT) return 'right'
  if (direction === ME_DOWN) return 'down'
  return 'side'
}

function createBox(
  node: SvgNode, depth: number, parent: Box | null, side: Side,
  colorIndex: number, layout: Layout,
): Box {
  const fontSize = depth === 0 ? 17 : depth === 1 ? 14 : 13
  const lineHeight = fontSize + 6
  const lines = wrap(node.text || '', fontSize)
  const textWidth = Math.max(1, ...lines.map(l => measure(l, fontSize)))
  const padX = depth === 0 ? 18 : 14
  const padY = depth === 0 ? 12 : 9
  // 测量字体与最终渲染字体可能略有差异，留 8px 余量避免文字贴边
  const w = Math.max(depth === 0 ? 96 : 72, Math.min(MAX_TEXT_WIDTH + padX * 2 + 8, textWidth + padX * 2 + 8))
  const h = lines.length * lineHeight + padY * 2
  const color = PALETTE[colorIndex % PALETTE.length]

  const box: Box = {
    node, parent, children: [], depth, side, color, lines, fontSize, lineHeight,
    padX, padY, w, h, x: 0, y: 0, sh: h, sw: w,
  }

  const kids = node.children || []
  // 与 mind-elixir layout() 的左右分配保持一致：优先补人少的一侧、左侧优先，
  // 且节点自带的 side（拖拽 / 插入时写下的 direction）最高优先，预览导出才不会左右颠倒。
  let lhs = 0, rhs = 0
  kids.forEach((child, i) => {
    let childSide: Side = side
    let childColor = colorIndex
    if (depth === 0) {
      if (layout === 'left') childSide = -1
      else if (layout === 'right') childSide = 1
      else if (layout === 'down') childSide = 0
      else if (child.me?.side === 0) childSide = -1
      else if (child.me?.side === 1) childSide = 1
      else childSide = lhs <= rhs ? -1 : 1
      if (childSide === -1) lhs++
      else if (childSide === 1) rhs++
      childColor = i
    }
    box.children.push(createBox(child, depth + 1, box, childSide, childColor, layout))
  })
  return box
}

function measureHorizontal(box: Box) {
  const heights = box.children.map(measureHorizontal)
  box.sh = heights.length
    ? Math.max(box.h, heights.reduce((a, b) => a + b, 0) + GAP_Y * (heights.length - 1))
    : box.h
  return box.sh
}

function measureDown(box: Box) {
  const widths = box.children.map(measureDown)
  box.sw = widths.length
    ? Math.max(box.w, widths.reduce((a, b) => a + b, 0) + GAP_X * (widths.length - 1))
    : box.w
  return box.sw
}

function placeHorizontal(box: Box, x: number, y: number) {
  box.x = x
  box.y = y + (box.sh - box.h) / 2
  let cy = y
  box.children.forEach(child => {
    const cx = child.side === 1 ? x + box.w + GAP_X : x - GAP_X - child.w
    placeHorizontal(child, cx, cy)
    cy += child.sh + GAP_Y
  })
}

function placeDown(box: Box, x: number, y: number) {
  box.x = x + (box.sw - box.w) / 2
  box.y = y
  let cx = x
  box.children.forEach(child => {
    placeDown(child, cx, y + box.h + GAP_Y)
    cx += child.sw + GAP_X
  })
}

function boxesOf(root: Box): Box[] {
  const out: Box[] = []
  const walk = (b: Box) => { out.push(b); b.children.forEach(walk) }
  walk(root)
  return out
}

function connector(parent: Box, child: Box) {
  if (child.side === 0) {
    const sx = parent.x + parent.w / 2, sy = parent.y + parent.h
    const ex = child.x + child.w / 2, ey = child.y
    const my = sy + Math.min(18, Math.max(8, (ey - sy) / 2))
    return `M ${sx} ${sy} V ${my} H ${ex} V ${ey}`
  }
  const sx = child.side === 1 ? parent.x + parent.w : parent.x
  const sy = parent.y + parent.h / 2
  const ex = child.side === 1 ? child.x : child.x + child.w
  const ey = child.y + child.h / 2
  if (child.depth === 1) {
    const k = sx + child.side * 18
    const d = ey > sy ? 10 : -10
    if (Math.abs(ey - sy) < 20) return `M ${sx} ${sy} H ${ex}`
    return `M ${sx} ${sy} H ${k} L ${k + child.side * 10} ${sy + d} V ${ey - d} L ${k} ${ey} H ${ex}`
  }
  const k = (sx + ex) / 2
  return `M ${sx} ${sy} H ${k} V ${ey} H ${ex}`
}

function nodeMarkup(b: Box) {
  const isRoot = b.depth === 0
  const isMain = b.depth === 1
  const fill = isRoot ? ACCENT : isMain ? '#FFFFFF' : '#FBF9F4'
  const stroke = isRoot ? ACCENT : b.color
  const textFill = isRoot ? '#FFFFFF' : TEXT
  const strokeWidth = isMain ? 2 : 1
  const baseline = b.y + b.padY + b.fontSize * 0.82
  const tspans = b.lines.map((line, i) =>
    `<tspan x="${b.x + b.w / 2}" y="${baseline + i * b.lineHeight}">${escapeXml(line)}</tspan>`).join('')
  return `<g>`
    + `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="5" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`
    + `<text text-anchor="middle" fill="${textFill}" font-family="${FONT}" font-size="${b.fontSize}" font-weight="${isRoot ? 600 : 400}">${tspans}</text>`
    + `</g>`
}

/** 按 mind-elixir 的方向与双侧/单侧/向下布局，生成与编辑器同形态的静态 SVG。 */
export function buildMindmapSvg(tree: SvgNode): MindmapSvg {
  const layout = layoutOf(tree.me?.direction ?? ME_SIDE)
  const root = createBox(tree, 0, null, 0, 0, layout)

  if (layout === 'down') {
    measureDown(root)
    placeDown(root, 0, 0)
  } else {
    measureHorizontal(root)
    const groups: Record<'left' | 'right', Box[]> = {
      left: root.children.filter(c => c.side === -1),
      right: root.children.filter(c => c.side === 1),
    }
    const heightOf = (list: Box[]) => list.reduce((s, b) => s + b.sh, 0) + GAP_Y * Math.max(0, list.length - 1)
    const contentH = Math.max(root.h, heightOf(groups.left), heightOf(groups.right))
    root.x = 0
    root.y = (contentH - root.h) / 2
    for (const key of ['left', 'right'] as const) {
      const list = groups[key]
      const groupH = heightOf(list)
      let cy = (contentH - groupH) / 2
      list.forEach(child => {
        const cx = key === 'right' ? root.x + root.w + GAP_X : root.x - GAP_X - child.w
        placeHorizontal(child, cx, cy)
        cy += child.sh + GAP_Y
      })
    }
  }

  const all = boxesOf(root)
  const minX = Math.min(...all.map(b => b.x))
  const minY = Math.min(...all.map(b => b.y))
  const maxX = Math.max(...all.map(b => b.x + b.w))
  const maxY = Math.max(...all.map(b => b.y + b.h))
  const dx = PADDING - minX
  const dy = PADDING - minY
  all.forEach(b => { b.x += dx; b.y += dy })
  const width = Math.ceil(maxX - minX + PADDING * 2)
  const height = Math.ceil(maxY - minY + PADDING * 2)

  const paths = all.filter(b => b.parent).map(b =>
    `<path d="${connector(b.parent!, b)}" fill="none" stroke="${b.color}" stroke-width="${b.depth === 1 ? 2.2 : 1.5}" stroke-linecap="round" stroke-linejoin="round" opacity="0.85"/>`).join('')
  const nodes = all.map(nodeMarkup).join('')

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="脑图">`
    + `<defs><pattern id="mm-svg-dots" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#D6D1C4"/></pattern></defs>`
    + `<rect width="${width}" height="${height}" fill="${BG}"/>`
    + `<rect width="${width}" height="${height}" fill="url(#mm-svg-dots)"/>`
    + `<g>${paths}</g><g>${nodes}</g></svg>`
  return { svg, width, height }
}

export function svgToDataUrl(svg: string) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

function safeName(name: string) {
  return (name || 'mindmap').replace(/[\\/:*?"<>|]/g, '-').slice(0, 80)
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function downloadSvg(result: MindmapSvg, name: string) {
  triggerDownload(new Blob([result.svg], { type: 'image/svg+xml;charset=utf-8' }), `${safeName(name)}.svg`)
}

export function downloadPng(result: MindmapSvg, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // 用同源 Blob URL：data: SVG 在部分浏览器会把 canvas 标记为 tainted，导致 toBlob 抛错
    const url = URL.createObjectURL(new Blob([result.svg], { type: 'image/svg+xml;charset=utf-8' }))
    const release = () => URL.revokeObjectURL(url)
    const img = new Image()
    img.onload = () => {
      try {
        // 2 倍图，但限制画布边长，超大脑图不触发浏览器 canvas 尺寸上限
        const scale = Math.max(0.1, Math.min(2, 8192 / Math.max(result.width, result.height)))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(result.width * scale))
        canvas.height = Math.max(1, Math.round(result.height * scale))
        const c = canvas.getContext('2d')
        if (!c) { release(); reject(new Error('无法创建画布')); return }
        c.fillStyle = BG
        c.fillRect(0, 0, canvas.width, canvas.height)
        c.drawImage(img, 0, 0, canvas.width, canvas.height)
        canvas.toBlob(png => {
          release()
          if (!png) { reject(new Error('PNG 生成失败')); return }
          triggerDownload(png, `${safeName(name)}.png`)
          resolve()
        }, 'image/png')
      } catch (e) { release(); reject(e) }
    }
    img.onerror = () => { release(); reject(new Error('SVG 渲染失败')) }
    img.src = url
  })
}
