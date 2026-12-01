import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Pager, Subtabs, SideCard, PasteTextarea, contentSummary, DetailModal, MoreMenu, toast, Select, DateField, TagField, TagTabs, parseTags, usePagination, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { title: '', description: '', priority: '中', due_date: '', scope: 'personal', status: 'todo', tags: '' }
const PRIORITY_OPTS = [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }]

/** 截止日与服务端「今天」相差的天数：<0 超期、0 今天、>0 未来；空/非法日期返回 null。 */
function dayDiff(due: string, today: string): number | null {
  const day = String(due || '').slice(0, 10)
  const base = String(today || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(base)) return null
  const [y1, m1, d1] = day.split('-').map(Number)
  const [y2, m2, d2] = base.split('-').map(Number)
  // 用 UTC 纯日期相减：排序与提醒共用服务端基准，浏览器时区不同也不会差一天
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000)
}

export function Todos() {
  const [scope, setScope] = usePersistedState('wb.ui.v1.todos.scope', 'personal', persistedValue.oneOf('personal', 'work'))
  const [view, setView] = useState<any>({
    items: [], total: 0, today: '', counts: { open: 0, recent: 0, history: 0 },
    tags: {}, all_tags: [], tag_total: 0,
  })
  const [revision, setRevision] = useState(0)
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [confirmComplete, setConfirmComplete] = useState<any>(null)
  const [tab, setTab] = usePersistedState<'open' | 'recent' | 'history'>('wb.ui.v1.todos.tab', 'open', persistedValue.oneOf('open', 'recent', 'history'))
  const [q, setQ] = usePersistedState('wb.ui.v1.todos.q', '', persistedValue.text())
  // 标签筛选按归属各自记忆：个人 / 工作互不影响，切回来恢复该归属上次选中的标签
  const [activeTags, setActiveTags] = usePersistedState<Record<string, string>>(
    'wb.ui.v1.todos.activeTags', {},
    v => v !== null && typeof v === 'object' && !Array.isArray(v)
      && Object.values(v).every(x => typeof x === 'string' && x.length <= 100)
  )
  const activeTag = activeTags[scope] || ''
  const setActiveTag = useCallback((tag: string) => {
    setActiveTags(m => ({ ...m, [scope]: tag }))
  }, [scope, setActiveTags])
  const [detail, setDetail] = useState<any>(null)
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「没有待处理事项」
  const [loaded, setLoaded] = useState(false)

  const { page, pageSize, slice, pagerProps } = usePagination(
    view.total, `wb.ui.v1.todos.${scope}.${tab}`, [q, activeTag])
  // 待办按 7 日窗口分桶，桶的划分、排序与分页都在服务端完成，前端只渲染当前页
  const filterSig = useRef<string | null>(null)
  useEffect(() => {
    let alive = true
    // 只对逐字输入的搜索词防抖；切标签 / 翻页 / 切分类立即响应
    const debounce = filterSig.current !== null && filterSig.current !== q && !!q
    filterSig.current = q
    const timer = window.setTimeout(() => {
      api.todosView(scope, { tab, q, tag: activeTag, page, size: pageSize }).then(r => {
        if (!alive) return
        setView(r); setLoaded(true)
        // 标签可能已改名 / 被删光：用本次响应的标签库校验，避免切归属时拿旧数据误清
        if (activeTag && !(r.all_tags || []).includes(activeTag)) setActiveTag('')
      }).catch((e: any) => {
        if (alive) { setLoaded(true); toast(e.message || '待办加载失败', 'error') }
      })
    }, debounce ? 180 : 0)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [scope, tab, q, activeTag, page, pageSize, revision])
  useEffect(() => {
    const h = () => setRevision(v => v + 1)
    window.addEventListener('wb-refresh', h)
    return () => window.removeEventListener('wb-refresh', h)
  }, [])
  const reload = useCallback(() => setRevision(v => v + 1), [])
  // 总览焦点清单跳转带归属：兼容「目标页刚挂载」与「目标页已挂载」两种情况
  useEffect(() => {
    const apply = (s: string) => {
      if (s !== 'personal' && s !== 'work') return
      setScope(s)
      try { sessionStorage.removeItem('wb.goto.scope') } catch { /* noop */ }
    }
    let pending = ''
    try { pending = sessionStorage.getItem('wb.goto.scope') || '' } catch { /* noop */ }
    if (pending) apply(pending)
    const h = (e: Event) => apply((e as CustomEvent<string>).detail)
    window.addEventListener('wb-set-scope', h)
    return () => window.removeEventListener('wb-set-scope', h)
  }, [setScope])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit.title?.trim()) { toast('事项不能为空'); return }
    try {
      if (edit.id) await api.update('todos', edit.id, edit)
      else await api.create('todos', edit)
      setEdit(null); reload(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const doComplete = async (it: any) => {
    await api.patch(`todos/${it.id}/complete`, { status: it.status === 'done' ? 'todo' : 'done' })
    reload(); toast(it.status === 'done' ? '已恢复' : '已完成')
  }

  const tabs = useMemo(() => [
    { key: 'open', label: '进行中', n: view.counts.open },
    { key: 'recent', label: '近7天完成', n: view.counts.recent },
    { key: 'history', label: '历史', n: view.counts.history },
  ] as const, [view.counts.open, view.counts.recent, view.counts.history])

  const allTags: string[] = view.all_tags || []
  const tagCounts: Record<string, number> = view.tags || {}
  const pageRows: any[] = slice<any>(view.items)
  const emptyText = activeTag
    ? `没有带「${activeTag}」标签的${tab === 'open' ? '待处理事项' : '完成项'}`
    : tab === 'open' ? '没有待处理事项' : tab === 'recent' ? '本周尚无完成项' : '暂无历史完成项'

  const renderList = () => {
    if (!loaded) return null
    if (pageRows.length === 0) return <div className="empty">
      {emptyText}
      {(activeTag || q) && <button type="button" className="btn btn-sm" style={{ marginLeft: 10 }}
        onClick={() => { setActiveTag(''); setQ('') }}>清除筛选</button>}
    </div>
    return <div className="scroll-list data-rows" key={page}>{pageRows.map(it => {
      const diff = tab === 'open' ? dayDiff(it.due_date || '', view.today || '') : null
      const overdue = diff !== null && diff < 0
      const dueToday = diff === 0
      const desc = contentSummary(it.description)
      const rowTags = parseTags(it.tags)
      return (
        <div key={it.id} className={`data-row ${overdue ? 'is-overdue' : dueToday ? 'due-soon' : ''} ${tab !== 'open' ? 'is-done' : ''}`}>
          {tab === 'open' && <button className="btn btn-sm" onClick={() => setConfirmComplete(it)}>完成</button>}
          <div className="data-row-text" title={`${it.title}${desc ? ` · ${desc}` : ''}${rowTags.length ? ` · #${rowTags.join(' #')}` : ''}`}>
            <strong>{it.title}</strong>
            {desc && <><span className="data-row-sep">·</span><span className="data-row-sub">{desc}</span></>}
          </div>
          <div className="data-row-meta">
            {/* 放在右侧 meta：不受标题省略号与窄屏隐藏日期影响，窄屏也能看到超期 */}
            {overdue && <span className="overdue-badge">超期 {Math.abs(diff!)} 天</span>}
            {tab === 'open' && <span className="chip">{it.priority}</span>}
            {rowTags.length > 0 && <span className="data-row-tags">
              {rowTags.slice(0, 2).map(t => (
                <button type="button" key={t} className="tag-chip" aria-pressed={activeTag === t}
                  title={activeTag === t ? `取消「${t}」筛选` : `按「${t}」筛选`}
                  style={activeTag === t ? { borderColor: 'var(--color-accent)', color: 'var(--color-accent)', background: 'var(--color-accent-soft)' } : undefined}
                  onClick={() => setActiveTag(activeTag === t ? '' : t)}>#{t}</button>
              ))}
            </span>}
            {tab === 'open' && it.due_date && <span className={`mono data-row-date ${overdue ? 'overdue-date' : dueToday ? 'due-badge' : ''}`}>{String(it.due_date).slice(0, 10)}</span>}
            {tab !== 'open' && <span className="mono data-row-date">{it.completed_at?.slice(0, 10) || '—'}</span>}
          </div>
          <div className="data-row-actions">
            <button className="btn btn-sm" onClick={() => setDetail(it)}>查看详情</button>
            <MoreMenu label={`「${it.title}」更多操作`} items={[
              { label: '编辑', onClick: () => setEdit({ ...it }) },
              ...(tab !== 'open' ? [{ label: '恢复为待办', onClick: () => { void doComplete(it) } }] : []),
              { label: '删除', danger: true, onClick: () => setConfirm(it) },
            ]} />
          </div>
        </div>
      )
    })}</div>
  }

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索待办 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建待办" title="新建待办"
            onClick={() => setEdit({ ...EMPTY, scope, tags: activeTag })}>＋ 新建</button>
        </div>

        <div className="seg-tabs" style={{ marginBottom: 8 }}>
          {tabs.map(t => (
            <button key={t.key} className={`seg-tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
              {t.label}<span className="cnt">{t.n}</span>
            </button>
          ))}
        </div>

        {/* key 随归属变化：各归属的标签顺序分别持久化；计数随当前 tab 动态刷新 */}
        <TagTabs key={scope} tags={allTags} counts={tagCounts} total={view.tag_total || 0}
          active={activeTag} onSelect={setActiveTag} orderKey={`wb.ui.v1.todos.${scope}.tagOrder`} />

        {renderList()}
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="进行中" value={view.counts.open} />
        <SideCard label="近 7 日完成" value={view.counts.recent} />
        <SideCard label="标签数" value={allTags.length} />
      </div>

      {edit && <Modal title={edit.id ? '编辑待办' : '新增待办'} onClose={() => setEdit(null)}>
        <Field label="事项"><input className="input" value={edit.title || ''} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label="优先级"><Select value={edit.priority || '中'} options={PRIORITY_OPTS} onChange={v => setEdit({ ...edit, priority: v })} /></Field>
          <Field label="截止日"><DateField value={edit.due_date || ''} onChange={v => setEdit({ ...edit, due_date: v })} placeholder="选择日期" /></Field>
        </div>
        <TagField label="标签（逗号分隔）" value={edit.tags || ''} existing={allTags}
          placeholder="例如：产品, 工具, 生活" onChange={v => setEdit({ ...edit, tags: v })} />
        <Field label="描述 / 附图"><PasteTextarea value={edit.description || ''} onChange={v => setEdit({ ...edit, description: v })} rows={6} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}

      {detail && <DetailModal title={detail.title || '待办详情'} onClose={() => setDetail(null)}
        meta={[
          { label: '优先级', value: detail.priority || '—' },
          { label: '截止日', value: detail.due_date || '—' },
          { label: '标签', value: parseTags(detail.tags).join('、') || '—' },
          { label: '完成时间', value: detail.completed_at || '—' },
        ]}
        content={detail.description} empty="无描述"
        actions={<>
          <button className="btn" onClick={() => { setEdit({ ...detail }); setDetail(null) }}>编辑</button>
          {detail.status === 'done' && <button className="btn btn-primary" onClick={() => { void doComplete(detail); setDetail(null) }}>恢复为待办</button>}
        </>} />}

      {confirmComplete && <Confirm text={`确认完成待办「${confirmComplete.title}」？`} confirmText="确认完成" onCancel={() => setConfirmComplete(null)} onConfirm={async () => { await doComplete(confirmComplete); setConfirmComplete(null) }} />}
      {confirm && <Confirm text={`删除待办「${confirm.title}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('todos', confirm.id); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
