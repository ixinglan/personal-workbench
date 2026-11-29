import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Pager, PasteTextarea, TagField, TagTabs, parseTags, contentSummary, DetailModal, MoreMenu, SideCard, toast, usePagedList, useSaving, usePersistedState, persistedValue } from '../components'

// 灵感不再区分个人 / 工作；「状态 / 完成备忘」不在弹窗里编辑，但「已成文」标记保留。
// scope 仅为兼容历史数据保留。
const EMPTY = { content: '', tags: '', scope: 'personal' }

export function Ideas() {
  const [quick, setQuick] = useState('')
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [detail, setDetail] = useState<any>(null)
  const [q, setQ] = usePersistedState('wb.ui.v1.ideas.q', '', persistedValue.text())
  const [showDone, setShowDone] = usePersistedState('wb.ui.v1.ideas.showDone', false, persistedValue.bool)
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.ideas.activeTag', '', persistedValue.text(100))

  const { items, page, slice, pagerProps, loaded, meta, metaReady, reload } = usePagedList('ideas',
    { q, tag: activeTag, hide_done: showDone ? '' : '1' },
    'wb.ui.v1.ideas', [q, activeTag, showDone])
  // 恢复的标签可能已被删除或改名：元数据就绪后校验一次，失效则回到「全部」
  useEffect(() => {
    if (metaReady && activeTag && !meta.all_tags.includes(activeTag)) setActiveTag('')
  }, [metaReady, meta.all_tags, activeTag, setActiveTag])

  const { saving, run } = useSaving()
  const save = (data: any): Promise<boolean | undefined> => run(async () => {
    if (!data.content?.trim()) { toast('内容不能为空'); return false }
    const payload: any = { content: data.content, tags: data.tags || '', scope: data.scope || 'personal' }
    if (!data.id) payload.done_flag = '0'
    try {
      if (data.id) await api.update('ideas', data.id, payload)
      else await api.create('ideas', payload)
      setEdit(null); reload(); toast('已保存')
      return true
    } catch (e: any) { toast(e.message, 'error'); return false }
  })

  const quickSave = async () => {
    if (!quick.trim()) return
    // 只有落库成功才清空速记输入，失败时保留内容方便重试
    if (await save({ ...EMPTY, content: quick.trim() })) setQuick('')
  }

  const markDone = async (it: any) => {
    await api.patch(`ideas/${it.id}/done`, { done_flag: it.done_flag === '1' ? 0 : 1, done_note: it.done_note || '' })
    reload(); toast(it.done_flag === '1' ? '已取消标记' : '已标记成文')
  }

  const tagCounts = meta.tags
  const allTags = meta.all_tags
  const pageRows = slice(items)

  return (
    <div className="layout">
      <div className="main-col">
        <div className="card" style={{ marginBottom: 12 }}>
          <PasteTextarea compact rows={2} value={quick} onChange={setQuick}
            placeholder="灵感一闪，随手记下… 可直接粘贴截图（⌘/Ctrl + Enter 保存）"
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void quickSave() } }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="btn btn-primary" onClick={() => void quickSave()}>记下</button>
          </div>
        </div>
        <div className="toolbar">
          <input className="input" placeholder="搜索灵感 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className={`chip ${showDone ? 'active' : ''}`} onClick={() => setShowDone(v => !v)}>显示已成文</button>
          <button className="btn btn-primary" aria-label="新建灵感" title="新建灵感"
            onClick={() => setEdit({ ...EMPTY, tags: activeTag })}>＋ 新建</button>
        </div>
        <TagTabs tags={allTags} counts={tagCounts} total={meta.total} active={activeTag}
          onSelect={setActiveTag} orderKey="wb.ui.v1.ideas.tagOrder" />
        {!loaded ? null : items.length === 0 ? <div className="empty">还没有灵感 · 顶部随手记一行，或直接粘贴一张截图</div> : (
          <div className="scroll-list data-rows" key={page}>
            {pageRows.map(it => {
              const summary = contentSummary(it.content) || '（无内容）'
              const done = it.done_flag === '1'
              const rowTags = parseTags(it.tags)
              return (
                <div key={it.id} className={`data-row ${done ? 'is-done' : ''}`}>
                  <div className="data-row-text" title={summary}>
                    <span>{summary}</span>
                    {rowTags.length > 0 && <span className="data-row-sub"> · {rowTags.join(' / ')}</span>}
                  </div>
                  <div className="data-row-meta">
                    {rowTags.length > 0 && <span className="data-row-tags">
                      {rowTags.slice(0, 2).map(t => (
                        <button type="button" key={t} className="tag-chip" onClick={() => setActiveTag(t)}>#{t}</button>
                      ))}
                    </span>}
                    <span className="mono data-row-date">{it.created_at?.slice(0, 10)}</span>
                  </div>
                  <div className="data-row-actions">
                    <button className="btn btn-sm" onClick={() => void markDone(it)}>{done ? '↺ 取消标记' : '✓ 已成文'}</button>
                    <button className="btn btn-sm" onClick={() => setDetail(it)}>查看详情</button>
                    <MoreMenu items={[
                      { label: '编辑', onClick: () => setEdit({ ...it }) },
                      { label: '删除', danger: true, onClick: () => setConfirm(it) },
                    ]} />
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="灵感总数" value={meta.total_all} hint="持续积累" />
        <SideCard label="已成文" value={meta.done['1'] || 0} hint="已打标" />
        <SideCard label="标签数" value={allTags.length} hint="按标签快速筛选" />
      </div>

      {edit && <Modal title={edit.id ? '编辑灵感' : '新增灵感'} onClose={() => setEdit(null)}>
        <Field label="内容"><PasteTextarea value={edit.content || ''} onChange={v => setEdit({ ...edit, content: v })} rows={7} /></Field>
        <TagField label="标签（逗号分隔）" value={edit.tags || ''} existing={allTags}
          placeholder="例如：产品, 工具, 灵感" onChange={v => setEdit({ ...edit, tags: v })} />
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={() => save(edit)}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {detail && <DetailModal title={detail.done_flag === '1' ? '灵感详情 · 已成文' : '灵感详情'} onClose={() => setDetail(null)}
        meta={[
          { label: '创建', value: detail.created_at?.slice(0, 10) || '—' },
          { label: '状态', value: detail.done_flag === '1' ? '已成文' : '待成文' },
          { label: '标签', value: parseTags(detail.tags).join('、') || '—' },
        ]}
        content={detail.content} empty="无内容"
        actions={<>
          <button className="btn" onClick={() => { setEdit({ ...detail }); setDetail(null) }}>编辑</button>
          <button className="btn btn-primary" onClick={() => { void markDone(detail); setDetail(null) }}>
            {detail.done_flag === '1' ? '取消成文标记' : '标记已成文'}
          </button>
        </>} />}
      {confirm && <Confirm text="确定删除这条灵感？" onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('ideas', confirm.id); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
