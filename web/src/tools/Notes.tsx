import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Pager, Subtabs, PasteTextarea, Popover, SideCard, TagField, TagTabs, contentSummary, DetailModal, MoreMenu, parseContent, parseTags, toast, Select, usePagination, useSaving, usePersistedState, persistedValue } from '../components'
import { FileLibraryPanel } from '../FileLibrary'

const EMPTY = { title: '', content: '', source: '', tags: 'personal', done_flag: '0', done_note: '', images: '' }
const TAG_OPTS = [
  { value: 'personal', label: '个人' },
  { value: 'work', label: '工作' },
]
const SCOPE_KEYS = ['personal', 'work']

// notes.tags 同时承载「归属」与自由标签：归属仍用 personal/work，其余都是可筛选标签
const freeTags = (s?: string) => parseTags(s).filter(t => !SCOPE_KEYS.includes(t))
const scopeOf = (s?: string) => parseTags(s).find(t => SCOPE_KEYS.includes(t)) || 'personal'
const joinTags = (scope: string, tags: string) => [scope, ...freeTags(tags)].join(', ')

/** 随记与资料：未整理 / 已整理 / 资料库 / 工作资料库 四子标签 */
export function Notes() {
  const [tab, setTab] = usePersistedState('wb.ui.v1.notes.tab', 'excerpt', persistedValue.oneOf('excerpt', 'arranged', 'library', 'work'))
  return (
    <>
      <Subtabs items={[
        { key: 'excerpt', label: '未整理' },
        { key: 'arranged', label: '已整理' },
        { key: 'library', label: '资料库' },
        { key: 'work', label: '工作资料库' },
      ]} value={tab} onChange={setTab} />
      {(tab === 'excerpt' || tab === 'arranged')
        ? <Excerpts tab={tab as 'excerpt' | 'arranged'} />
        : <FileLibraryPanel key={tab === 'work' ? 'work_library' : 'library'} mode={tab === 'work' ? 'work_library' : 'library'} />}
    </>
  )
}

function Excerpts({ tab }: { tab: 'excerpt' | 'arranged' }) {
  const [items, setItems] = useState<any[]>([])
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [detail, setDetail] = useState<any>(null)
  const [q, setQ] = usePersistedState('wb.ui.v1.notes.excerpts.q', '', persistedValue.text())
  const [scope, setScope] = usePersistedState('wb.ui.v1.notes.excerpts.scope', 'all', persistedValue.oneOf('all', 'personal', 'work'))
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.notes.excerpts.activeTag', '', persistedValue.text(100))
  // 首次数据返回前不渲染空状态，避免切子标签时闪一下「尚无摘录」
  const [loaded, setLoaded] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState('')
  const exportRef = useRef<HTMLDivElement>(null)

  const load = () => api.list('notes', { size: 500 }).then(r => {
    setItems(r.items)
    // 恢复的标签可能已被删改：数据回来后校验一次，失效则回到「全部」
    setActiveTag(t => {
      if (!t) return t
      const all = new Set(r.items.flatMap((i: any) => freeTags(i.tags)))
      return all.has(t) ? t : ''
    })
  }).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit.content?.trim()) { toast('内容不能为空'); return }
    const urls = parseContent(edit.content || '')
      .filter((p): p is { url: string; alt: string; raw: string } => typeof p !== 'string')
      .map(p => p.url).join(',')
    const payload = { ...edit, images: urls }
    try {
      if (edit.id) await api.update('notes', edit.id, payload)
      else await api.create('notes', payload)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const mark = async (it: any) => {
    await api.patch(`notes/${it.id}/done`, { done_flag: it.done_flag === '1' ? 0 : 1, done_note: it.done_note || '' })
    await load(); toast(it.done_flag === '1' ? '已移回未整理' : '已标记整理完成')
  }

  /** 新建时按当前归属与标签预填：选中「工作」就是工作，当前标签也自动带上 */
  const openNew = () => setEdit({
    ...EMPTY,
    tags: joinTags(scope === 'all' ? 'personal' : scope, activeTag),
  })

  const expected = tab === 'arranged' ? '1' : '0'
  const baseList = items.filter(i => {
    const hitState = (i.done_flag || '0') === expected
    const tags = parseTags(i.tags)
    return hitState && (scope === 'all' || tags.includes(scope))
  })
  const tagCounts = baseList.reduce((m: Record<string, number>, i) => {
    freeTags(i.tags).forEach(t => { m[t] = (m[t] || 0) + 1 })
    return m
  }, {})
  // 快填列出全模块已有标签（跨子标签、跨归属）；筛选栏计数按当前维度
  const allTags = Array.from(new Set(items.flatMap(i => freeTags(i.tags))))
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const filtered = baseList.filter(i => {
    const tags = parseTags(i.tags)
    const hitTag = !activeTag || tags.includes(activeTag)
    const needle = q.toLowerCase()
    const hitQ = !needle || (i.title || '').toLowerCase().includes(needle)
      || (i.content || '').toLowerCase().includes(needle)
    return hitTag && hitQ
  })
  // 分页 key 带子标签与归属：切 tab 再切回仍停在原来的页码；导出仍用 filtered 全量
  const { page, slice, pagerProps } = usePagination(filtered.length,
    `wb.ui.v1.notes.${tab}.${scope}`, [q, activeTag])
  const pageRows = slice(filtered)
  // 统计口径与待办一致：全量计数不随搜索 / 归属筛选变化，「当前显示」单独列出
  const unarranged = items.filter(i => (i.done_flag || '0') === '0').length
  const arranged = items.filter(i => (i.done_flag || '0') === '1').length

  /** 导出当前筛选结果（或单条）：顺序与页面一致，PDF 降级时打开打印窗口 */
  const runExport = async (fmt: 'md' | 'pdf', rows: any[] = filtered) => {
    setExportOpen(false)
    if (!rows.length) { toast('当前没有可导出的摘录', 'error'); return }
    setExportBusy(fmt)
    try {
      const label = tab === 'arranged' ? '已整理' : '未整理'
      const title = rows.length === 1 && rows[0].title ? `随记-${rows[0].title}` : `随记-${label}`
      const mode = await api.exportNotes(fmt, rows.map(i => i.id), tab, title)
      toast(mode === 'printed'
        ? '已打开打印窗口，目标选择「另存为 PDF」即可保存'
        : `已导出 ${fmt.toUpperCase()}（${rows.length} 条）`)
    } catch (e: any) { toast(e.message, 'error') }
    finally { setExportBusy('') }
  }

  return (
    <div className="layout">
      <div className="main-col">
        <div className="toolbar">
          <input className="input" placeholder="搜索摘录" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className={`chip ${scope === 'personal' ? 'active' : ''}`} onClick={() => setScope(s => s === 'personal' ? 'all' : 'personal')}>个人</button>
          <button className={`chip ${scope === 'work' ? 'active' : ''}`} onClick={() => setScope(s => s === 'work' ? 'all' : 'work')}>工作</button>
          <div className="export-pop" ref={exportRef}>
            <button type="button" className="btn btn-sm" disabled={!!exportBusy}
              title="导出当前筛选结果" aria-label="导出当前筛选结果"
              onClick={() => setExportOpen(v => !v)}>{exportBusy ? '导出中…' : '导出 ▾'}</button>
            {exportOpen && <Popover anchorRef={exportRef} onClose={() => setExportOpen(false)}
              className="sel-menu" align="right" minWidth={150} role="menu">
              <button type="button" className="sel-item" onClick={() => void runExport('md')}>Markdown (.md)</button>
              <button type="button" className="sel-item" onClick={() => void runExport('pdf')}>PDF</button>
            </Popover>}
          </div>
          <button className="btn btn-primary" aria-label="新建摘录" title="新建摘录" onClick={openNew}>＋ 新建</button>
        </div>
        <TagTabs tags={allTags} counts={tagCounts} total={baseList.length} active={activeTag}
          onSelect={setActiveTag} orderKey="wb.ui.v1.notes.excerpts.tagOrder" />
        {!loaded ? null : filtered.length === 0
          ? <div className="empty">{tab === 'arranged' ? '还没有已整理的摘录' : '尚无摘录 · 复制粘贴的内容可在这里暂存为草稿'}</div>
          : <div className="scroll-list data-rows" key={page}>
            {pageRows.map(it => {
              const summary = contentSummary(it.content) || '（无内容）'
              const rowTags = freeTags(it.tags)
              return (
                <div key={it.id} className={`data-row ${tab === 'arranged' ? 'is-arranged' : ''}`}>
                  <div className="data-row-text" title={`${it.title || '未命名摘录'} · ${summary}`}>
                    <strong>{it.title || '未命名摘录'}</strong>
                    <span className="data-row-sep">·</span>
                    <span className="data-row-sub">{summary}</span>
                  </div>
                  <div className="data-row-meta">
                    <span className="arranged-tag">{tab === 'arranged' ? '✓ 已整理' : '○ 未整理'}</span>
                    <span className="chip">{scopeOf(it.tags) === 'work' ? '工作' : '个人'}</span>
                    {rowTags.length > 0 && <span className="data-row-tags">
                      {rowTags.map(t => <button type="button" key={t} className="tag-chip"
                        onClick={() => setActiveTag(t)}>#{t}</button>)}
                    </span>}
                  </div>
                  <div className="data-row-actions">
                    <button className="btn btn-sm" onClick={() => void mark(it)}>{tab === 'arranged' ? '↺ 移回未整理' : '✓ 标记已整理'}</button>
                    <button className="btn btn-sm" onClick={() => setDetail(it)}>查看详情</button>
                    <MoreMenu items={[
                      { label: '编辑', onClick: () => setEdit({ ...it }) },
                      { label: '导出 MD', onClick: () => void runExport('md', [it]) },
                      { label: '导出 PDF', onClick: () => void runExport('pdf', [it]) },
                      { label: '删除', danger: true, onClick: () => setConfirm(it) },
                    ]} />
                  </div>
                </div>
              )
            })}
          </div>}
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="未整理" value={unarranged} hint={scope === 'all' ? '全部' : scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="已整理" value={arranged} hint="已归档" />
        <SideCard label="当前显示" value={filtered.length} hint="含搜索与筛选" />
      </div>
      {edit && <Modal title={edit.id ? '编辑摘录' : '新增摘录'} onClose={() => setEdit(null)}>
        <Field label="标题"><input className="input" value={edit.title || ''} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label="来源"><input className="input" value={edit.source || ''} onChange={e => setEdit({ ...edit, source: e.target.value })} /></Field>
          <Field label="归属">
            <Select value={scopeOf(edit.tags)} options={TAG_OPTS}
              onChange={v => setEdit({ ...edit, tags: joinTags(v, edit.tags) })} />
          </Field>
        </div>
        <TagField value={freeTags(edit.tags).join(', ')} existing={allTags}
          placeholder="多个标签用逗号分隔，例如：产品, 灵感"
          onChange={v => setEdit({ ...edit, tags: joinTags(scopeOf(edit.tags), v) })} />
        <Field label="内容 / 摘录"><PasteTextarea value={edit.content || ''} onChange={v => setEdit({ ...edit, content: v })} rows={6} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {detail && <DetailModal title={detail.title || '未命名摘录'} onClose={() => setDetail(null)}
        meta={[
          { label: '状态', value: detail.done_flag === '1' ? '已整理' : '未整理' },
          { label: '归属', value: scopeOf(detail.tags) === 'work' ? '工作' : '个人' },
          { label: '标签', value: freeTags(detail.tags).join('、') || '—' },
          { label: '来源', value: detail.source || '—' },
        ]}
        content={detail.content} empty="无内容"
        actions={<>
          <button className="btn" onClick={() => { setEdit({ ...detail }); setDetail(null) }}>编辑</button>
          <button className="btn btn-primary" onClick={() => { void mark(detail); setDetail(null) }}>
            {detail.done_flag === '1' ? '移回未整理' : '标记已整理'}
          </button>
        </>} />}
      {confirm && <Confirm text="确定删除这条摘录？" onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('notes', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
