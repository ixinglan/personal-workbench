import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Pager, Subtabs, PasteTextarea, Popover, SideCard, TagField, TagTabs, contentSummary, DetailModal, MoreMenu, parseContent, parseTags, toast, Select, usePagedList, useSaving, usePersistedState, persistedValue } from '../components'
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
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [detail, setDetail] = useState<any>(null)
  const [q, setQ] = usePersistedState('wb.ui.v1.notes.excerpts.q', '', persistedValue.text())
  const [scope, setScope] = usePersistedState('wb.ui.v1.notes.excerpts.scope', 'all', persistedValue.oneOf('all', 'personal', 'work'))
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.notes.excerpts.activeTag', '', persistedValue.text(100))
  const [exportOpen, setExportOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState('')
  const exportRef = useRef<HTMLDivElement>(null)

  // notes 的归属与自由标签都存在 tags 里：后端按 token 精确匹配，与页面口径一致
  const filters = {
    q, tag: activeTag,
    scope: scope === 'all' ? '' : scope,
    done_flag: tab === 'arranged' ? '1' : '0',
  }
  const { items, total, page, slice, pagerProps, loaded, meta, metaReady, reload } = usePagedList('notes',
    filters, `wb.ui.v1.notes.${tab}.${scope}`, [q, activeTag])
  // 标签只在当前分类 + 归属下有效：切维度后残留的标签会自动回到「全部」，避免整页假空
  useEffect(() => {
    if (metaReady && activeTag && !(activeTag in meta.tags)) setActiveTag('')
  }, [metaReady, meta.tags, activeTag, setActiveTag])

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
      setEdit(null); reload(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const mark = async (it: any) => {
    await api.patch(`notes/${it.id}/done`, { done_flag: it.done_flag === '1' ? 0 : 1, done_note: it.done_note || '' })
    reload(); toast(it.done_flag === '1' ? '已移回未整理' : '已标记整理完成')
  }

  /** 新建时按当前归属与标签预填：选中「工作」就是工作，当前标签也自动带上 */
  const openNew = () => setEdit({
    ...EMPTY,
    tags: joinTags(scope === 'all' ? 'personal' : scope, activeTag),
  })

  const tagCounts = Object.fromEntries(
    Object.entries(meta.tags).filter(([t]) => !SCOPE_KEYS.includes(t))
  )
  // 快填列出全模块自由标签（跨子标签、跨归属）；筛选栏计数按当前维度
  const allTags = meta.all_tags.filter(t => !SCOPE_KEYS.includes(t))
  const pageRows = slice(items)
  // 未整理 / 已整理按当前归属全量计数，「当前显示」含搜索与标签筛选
  const unarranged = meta.done['0'] || 0
  const arranged = meta.done['1'] || 0

  /** 导出当前筛选结果（或单条）：批量把筛选条件交给服务端取全量，不受分页限制 */
  const runExport = async (fmt: 'md' | 'pdf', single?: any) => {
    setExportOpen(false)
    const count = single ? 1 : total
    if (!count) { toast('当前没有可导出的摘录', 'error'); return }
    setExportBusy(fmt)
    try {
      const label = tab === 'arranged' ? '已整理' : '未整理'
      const title = single && single.title ? `随记-${single.title}` : `随记-${label}`
      const mode = single
        ? await api.exportNotes(fmt, [single.id], tab, title)
        : await api.exportNotes(fmt, [], tab, title, filters)
      toast(mode === 'printed'
        ? '已打开打印窗口，目标选择「另存为 PDF」即可保存'
        : `已导出 ${fmt.toUpperCase()}（${count} 条）`)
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
        <TagTabs tags={allTags} counts={tagCounts} total={meta.total} active={activeTag}
          onSelect={setActiveTag} orderKey="wb.ui.v1.notes.excerpts.tagOrder" />
        {!loaded ? null : items.length === 0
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
                      { label: '导出 MD', onClick: () => void runExport('md', it) },
                      { label: '导出 PDF', onClick: () => void runExport('pdf', it) },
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
        <SideCard label="当前显示" value={total} hint="含搜索与筛选" />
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
      {confirm && <Confirm text="确定删除这条摘录？" onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('notes', confirm.id); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
