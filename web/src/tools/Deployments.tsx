import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { DeploymentPreview } from '../api'
import { renderMarkdown } from '../FileLibrary'
import { Modal, Field, Confirm, PasteTextarea, RichText, SideCard, toast, Select, DateField, CopyBtn, Popover, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { title: '', env_type: '生产', server_id: '', target: '', version: '', executed_at: '', executor: '', result: '成功', tags: '', note: '' }
const EMPTY_STEP = { step_title: '', step_kind: '文档', command: '', expected: '', actual: '', note: '' }
const ENV_OPTS = [{ value: '生产', label: '生产' }, { value: '测试', label: '测试' }, { value: '预发', label: '预发' }]
const RESULT_OPTS = [{ value: '成功', label: '成功' }, { value: '失败', label: '失败' }, { value: '回滚', label: '回滚' }]
const STEP_KIND_OPTS = [
  { value: '文档', label: '文档' }, { value: 'Shell', label: 'Shell' }, { value: 'Python', label: 'Python' },
  { value: 'JavaScript', label: 'JavaScript' }, { value: 'SQL', label: 'SQL' },
  { value: 'YAML', label: 'YAML' }, { value: 'Dockerfile', label: 'Dockerfile' }, { value: '其他', label: '其他' },
]
const parseTags = (s?: string) => (s || '').split(/[,，\s]+/).filter(Boolean)
/** 与后端 _normalize_executed_at 同规则：统一成 YYYY-MM-DDTHH:mm，非法值交给后端提示。 */
const normalizeExecutedAt = (v: any) => {
  const raw = String(v || '').trim()
  if (!raw) return ''
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?$/.exec(raw)
  return m ? `${m[1]}T${m[2] || '00:00'}` : raw
}

/** 导出下拉：合并 MD/PDF，点击后不打开新标签页 */
function ExportMenu({ id, title, size = 'sm' }: { id: string; title: string; size?: 'sm' | 'md' }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const run = async (fmt: 'md' | 'pdf') => {
    setBusy(fmt); setOpen(false)
    try {
      const mode = await api.exportDeployment(id, fmt, title)
      toast(mode === 'printed'
        ? '已打开打印窗口，目标选择「另存为 PDF」即可保存'
        : `已导出 ${fmt.toUpperCase()}（${title}）`)
    } catch (e: any) { toast(e.message, 'error') }
    finally { setBusy('') }
  }
  return (
    <div className="export-pop" ref={ref}>
      <button type="button" className={size === 'sm' ? 'btn btn-sm' : 'btn'}
        aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(v => !v)} disabled={!!busy}>{busy ? '导出中…' : '导出 ▾'}</button>
      {open && (
        <Popover anchorRef={ref} onClose={() => setOpen(false)} className="sel-menu" align="right" minWidth={120} role="menu">
          <button type="button" className="sel-item" onClick={() => run('md')}>MD</button>
          <button type="button" className="sel-item" onClick={() => run('pdf')}>PDF</button>
        </Popover>
      )}
    </div>
  )
}

type PreviewFormat = 'md' | 'pdf'

/**
 * 部署预览（独立于导出）：Markdown 排版 / 源码 与 PDF 版式两种形式，
 * 内容都来自后端与导出相同的生成函数，切换格式时各自只请求一次。
 */
function DeploymentPreviewModal({ id, title, onClose }: { id: string; title: string; onClose: () => void }) {
  // 记住上次看的格式，下次打开直接进入；与资料库视图偏好同一套持久化方式
  const [format, setFormat] = usePersistedState<PreviewFormat>(
    'wb.ui.v1.deployments.previewFormat', 'md', persistedValue.oneOf('md', 'pdf'),
  )
  const [mdMode, setMdMode] = useState<'rendered' | 'source'>('rendered')
  const [cache, setCache] = useState<Partial<Record<PreviewFormat, DeploymentPreview>>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [rendered, setRendered] = useState('')
  const [rendering, setRendering] = useState(false)
  const [pdfUrl, setPdfUrl] = useState('')

  useEffect(() => {
    if (cache[format]) return
    let active = true
    setLoading(true)
    setError('')
    void api.previewDeployment(id, format)
      .then(data => { if (active) setCache(c => ({ ...c, [format]: data })) })
      .catch((e: any) => { if (active) setError(e?.message || '预览加载失败') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [id, format, cache])

  const mdData = cache.md
  useEffect(() => {
    if (format !== 'md' || mdMode !== 'rendered' || mdData?.kind !== 'md') return
    let active = true
    setRendering(true)
    void renderMarkdown(mdData.text)
      .then(h => { if (active) setRendered(h) })
      .catch(() => { if (active) setError('Markdown 排版生成失败，可切换「源码」查看') })
      .finally(() => { if (active) setRendering(false) })
    return () => { active = false }
  }, [format, mdMode, mdData])

  // blob URL 只在预览弹窗存活期间有效，关掉即释放；来回切换格式不重复生成
  const pdfData = cache.pdf
  useEffect(() => {
    if (pdfData?.kind !== 'pdf') return
    const url = URL.createObjectURL(pdfData.blob)
    setPdfUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [pdfData])

  const switchFormat = (next: PreviewFormat) => { setError(''); setFormat(next) }
  const retry = () => { setError(''); setCache(c => ({ ...c, [format]: undefined })) }

  let body: React.ReactNode
  if (loading) {
    body = <div className="file-preview-status" role="status">正在生成预览…</div>
  } else if (error) {
    body = <div className="deployment-preview-error empty" role="alert">
      <span>{error}</span>
      <button type="button" className="btn btn-sm" onClick={retry}>重试</button>
    </div>
  } else if (format === 'md') {
    if (mdData?.kind !== 'md') body = null
    else if (mdMode === 'source') body = <pre className="file-preview-text">{mdData.text}</pre>
    else if (rendering) body = <div className="file-preview-status" role="status">正在生成排版…</div>
    else body = <article className="markdown-preview" aria-label="Markdown 排版预览"
      dangerouslySetInnerHTML={{ __html: rendered }} />
  } else if (pdfData?.kind === 'pdf') {
    body = <iframe className="deployment-preview-frame" src={pdfUrl} title={`${title} · PDF 预览`} />
  } else if (pdfData?.kind === 'html') {
    // 服务端无 PDF 渲染能力：同一份导出 HTML 套 A4 纸张，sandbox 隔离脚本与同源访问
    body = <iframe className="deployment-preview-frame" srcDoc={pdfData.html} sandbox=""
      title={`${title} · PDF 版式预览`} />
  }

  const isRendered = format === 'md' && mdMode === 'rendered' && !loading && !error
  return (
    <Modal title={`预览 · ${title}`} onClose={onClose} className="deployment-preview-modal">
      <div className="file-preview-toolbar">
        <span className="file-preview-toolbar-label">预览形式</span>
        <div className="view-switch file-preview-switch" role="group" aria-label="预览形式">
          <button type="button" className={format === 'md' ? 'is-active' : ''} aria-pressed={format === 'md'}
            onClick={() => switchFormat('md')}>Markdown</button>
          <button type="button" className={format === 'pdf' ? 'is-active' : ''} aria-pressed={format === 'pdf'}
            onClick={() => switchFormat('pdf')}>PDF 版式</button>
        </div>
        {format === 'md'
          ? <button type="button" className="btn btn-sm" style={{ marginLeft: 'auto' }}
              onClick={() => setMdMode(m => m === 'rendered' ? 'source' : 'rendered')}>
              {mdMode === 'rendered' ? '查看源码' : '返回排版'}
            </button>
          : <span className="paste-hint file-preview-hint">
              {pdfData?.kind === 'html' ? '当前环境未启用 PDF 渲染 · 展示 A4 打印版式' : '与导出的 PDF 同源渲染'}
            </span>}
      </div>
      <div className={`deployment-preview-body ${isRendered ? 'is-rendered' : ''} ${format === 'pdf' ? 'is-document' : ''}`}>{body}</div>
      <div className="modal-foot">
        <button type="button" className="btn btn-primary" onClick={onClose}>关闭</button>
      </div>
    </Modal>
  )
}

export function Deployments() {
  const [items, setItems] = useState<any[]>([])
  const [selected, setSelected] = useState<any>(null)
  const [steps, setSteps] = useState<any[]>([])
  const [edit, setEdit] = useState<any>(null)
  const [stepEdit, setStepEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [preview, setPreview] = useState<any>(null)
  const [q, setQ] = usePersistedState('wb.ui.v1.deployments.q', '', persistedValue.text())
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.deployments.activeTag', '', persistedValue.text(100))
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「尚无部署记录」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.list('deployments', { size: 500 }).then(r => {
    setItems(r.items)
    setActiveTag(t => {
      if (!t) return t
      const all = new Set<string>()
      r.items.forEach((it: any) => parseTags(it.tags).forEach(x => all.add(x)))
      return all.has(t) ? t : ''
    })
  }).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])
  const loadSteps = (id: string) => api.list('deployment_steps', { deployment_id: id, size: 500 }).then(r => setSteps(r.items.sort((a: any, b: any) => a.seq - b.seq)))
  useEffect(() => { if (selected) loadSteps(selected.id) }, [selected])

  const { saving, run } = useSaving()
  const saveDep = () => run(async () => {
    if (!edit.title?.trim()) { toast('标题不能为空'); return }
    try {
      const payload = { ...edit, executed_at: normalizeExecutedAt(edit.executed_at) }
      if (edit.id) { const r = await api.update('deployments', edit.id, payload); setSelected(r) }
      else { const r = await api.create('deployments', payload); setSelected(r) }
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const saveStep = () => run(async () => {
    if (!stepEdit) return
    if (!stepEdit.step_title?.trim() && !stepEdit.command?.trim()) { toast('步骤标题或内容至少填一项'); return }
    // 删除中间步骤后 seq 会有空洞，用现存最大序号 +1，避免生成重复序号
    const maxSeq = steps.reduce((n, s) => Math.max(n, Number(s.seq) || 0), 0)
    const data = { ...stepEdit, deployment_id: selected.id, seq: stepEdit.seq || maxSeq + 1 }
    try {
      if (stepEdit.id) await api.update('deployment_steps', stepEdit.id, data)
      else await api.create('deployment_steps', data)
      setStepEdit(null); await loadSteps(selected.id); toast('步骤已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const delStep = async (s: any) => {
    await api.remove('deployment_steps', s.id); await loadSteps(selected.id); toast('步骤已删除')
  }

  const tagCounts = items.reduce((m: any, it) => {
    parseTags(it.tags).forEach(t => { m[t] = (m[t] || 0) + 1 })
    return m
  }, {})
  const tags = Object.keys(tagCounts).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const filtered = items.filter(it => {
    const hitTag = !activeTag || parseTags(it.tags).includes(activeTag)
    const hitQ = !q || [it.title, it.target, it.version, it.tags]
      .some(v => (v || '').toLowerCase().includes(q.toLowerCase()))
    return hitTag && hitQ
  })

  return (
    <div className="layout">
      <div className="main-col">
        {!selected ? <>
          <div className="toolbar">
            <input className="input" placeholder="搜索部署记录 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
            <button className="btn btn-primary" aria-label="新建部署记录" title="新建部署记录" onClick={() => setEdit({ ...EMPTY })}>＋ 新建</button>
          </div>
          {tags.length > 0 && (
            <div className="subtabs tag-tabs" role="tablist" aria-label="标签筛选">
              <button type="button" role="tab" aria-selected={activeTag === ''}
                className={`subtab ${activeTag === '' ? 'active' : ''}`} onClick={() => setActiveTag('')}>
                全部<span className="cnt">{items.length}</span>
              </button>
              {tags.map(t => (
                <button type="button" role="tab" key={t} aria-selected={activeTag === t}
                  className={`subtab ${activeTag === t ? 'active' : ''}`} onClick={() => setActiveTag(t)}>
                  {t}<span className="cnt">{tagCounts[t]}</span>
                </button>
              ))}
            </div>
          )}
          {!loaded ? null : filtered.length === 0 ? <div className="empty">尚无部署记录 · 一次部署即一份可复用指导文档</div> : <div className="table-scroll scroll-list"><table className="table">
            <thead><tr><th>#</th><th>标题</th><th>环境</th><th>对象/版本</th><th>标签</th><th>结果</th><th>时间</th><th>操作</th></tr></thead>
            <tbody>{filtered.map((it, i) => <tr key={it.id}>
              <td className="rownum">{String(i + 1).padStart(2, '0')}</td>
              <td><button className="btn btn-sm" style={{ border: 'none', padding: 0 }} onClick={() => setSelected(it)}>{it.title}</button></td>
              <td>{it.env_type || '—'}</td><td className="mono">{it.target} {it.version}</td>
              <td><span className="tag-cell">
                {parseTags(it.tags).map(t => <button type="button" key={t} className="tag-chip" onClick={() => setActiveTag(t)}>{t}</button>)}
                {!parseTags(it.tags).length && '—'}
              </span></td>
              <td>{it.result || '—'}</td><td className="mono">{it.executed_at?.slice(0, 10) || '—'}</td>
              <td><div className="actions">
                <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                <button className="btn btn-sm" onClick={() => setPreview(it)}>预览</button>
                <ExportMenu id={it.id} title={it.title} />
                <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
              </div></td>
            </tr>)}</tbody>
          </table></div>}
        </> : <>
          <div className="toolbar">
            <button className="btn" onClick={() => setSelected(null)}>← 返回列表</button>
            <span style={{ fontWeight: 600 }}>{selected.title}</span>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button className="btn btn-sm" onClick={() => setPreview(selected)}>预览</button>
              <ExportMenu id={selected.id} title={selected.title} />
            </div>
          </div>
          <div className="card" style={{ marginBottom: 12 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(140px,1fr))', gap: 8 }}>
              {[['环境', selected.env_type], ['关联服务器', selected.server_id], ['部署对象', selected.target], ['版本', selected.version], ['执行人', selected.executor], ['结果', selected.result]].map(([k, v]) => <div key={k}>
                <div className="metric-label">{k}</div><div>{v || '—'}</div>
              </div>)}
            </div>
            {selected.note && <div style={{ marginTop: 8, fontSize: 14 }}><RichText value={selected.note} /></div>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 10 }}>
            <strong>部署步骤</strong>
            <button className="btn btn-sm btn-primary" style={{ marginLeft: 'auto' }} onClick={() => setStepEdit({ ...EMPTY_STEP, seq: steps.length + 1 })}>＋ 添加步骤</button>
          </div>
          {steps.length === 0 ? <div className="empty">还没有步骤 · 添加后可逐步记录命令与结果</div> : <div className="steps scroll-list">
            {steps.map(s => <div key={s.id} className="step">
              <div className="step-num">{s.seq}</div>
              <div className="card" style={{ padding: 12 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><strong style={{ flex: 1 }}>{s.step_title || '步骤'}</strong>
                  <button className="btn btn-sm" onClick={() => setStepEdit({ ...s })}>编辑</button>
                  <button className="btn btn-sm btn-danger" onClick={() => setConfirm({ ...s, _step: true })}>删除</button>
                </div>
                {s.command && <div className={`step-content ${s.step_kind && s.step_kind !== '文档' ? 'is-code' : ''}`} style={{ marginTop: 8 }}>
                  <span className="step-kind">{s.step_kind || '文档'}</span>
                  <CopyBtn text={s.command} label="内容" />
                  {s.step_kind === '文档' && s.command.includes('![')
                    ? <RichText value={s.command} />
                    : <pre>{s.command}</pre>}
                </div>}
                <div style={{ display: 'flex', gap: 16, marginTop: 8, fontSize: 12 }}>
                  {s.expected && <span><b>预期：</b>{s.expected}</span>}
                  {s.actual && <span><b>实际：</b>{s.actual}</span>}
                </div>
                {s.note && <div style={{ marginTop: 6, fontSize: 14 }}><RichText value={s.note} /></div>}
              </div>
            </div>)}
          </div>}
        </>}
      </div>
      <div className="side"><SideCard label="记录数" value={items.length} hint="可预览、可导出指导文档" /><div className="paste-hint">步骤以时间线呈现，命令可一键复制；「预览」可在 Markdown 排版与 PDF 版式间切换，导出 MD / PDF 后可直接作为部署指导文档，文件名用部署名。</div></div>

      {edit && <Modal title={edit.id ? '编辑部署记录' : '新建部署记录'} onClose={() => setEdit(null)}>
        <Field label="标题"><input className="input" value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label="环境类型"><Select value={edit.env_type} options={ENV_OPTS} onChange={v => setEdit({ ...edit, env_type: v })} /></Field>
          <Field label="关联服务器"><input className="input" value={edit.server_id} onChange={e => setEdit({ ...edit, server_id: e.target.value })} placeholder="IP 或名称" /></Field>
          <Field label="部署对象"><input className="input" value={edit.target} onChange={e => setEdit({ ...edit, target: e.target.value })} /></Field>
          <Field label="版本"><input className="input" value={edit.version} onChange={e => setEdit({ ...edit, version: e.target.value })} /></Field>
          <Field label="执行时间"><DateField withTime value={edit.executed_at || ''} onChange={v => setEdit({ ...edit, executed_at: v })} placeholder="选择日期与时间" /></Field>
          <Field label="执行人"><input className="input" value={edit.executor} onChange={e => setEdit({ ...edit, executor: e.target.value })} /></Field>
          <Field label="结果"><Select value={edit.result} options={RESULT_OPTS} onChange={v => setEdit({ ...edit, result: v })} /></Field>
          <Field label="标签"><input className="input" value={edit.tags} onChange={e => setEdit({ ...edit, tags: e.target.value })} /></Field>
        </div>
        <Field label="总备注"><PasteTextarea value={edit.note || ''} onChange={v => setEdit({ ...edit, note: v })} rows={6} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={saveDep}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}

      {stepEdit && <Modal title={stepEdit.id ? '编辑步骤' : '添加步骤'} onClose={() => setStepEdit(null)}>
        <Field label="步骤标题"><input className="input" value={stepEdit.step_title || ''} onChange={e => setStepEdit({ ...stepEdit, step_title: e.target.value })} placeholder={`步骤 ${stepEdit.seq || steps.length + 1}`} /></Field>
        <Field label="类型"><Select value={stepEdit.step_kind || '文档'} options={STEP_KIND_OPTS} onChange={v => setStepEdit({ ...stepEdit, step_kind: v })} /></Field>
        <Field label="内容 / 脚本"><PasteTextarea value={stepEdit.command || ''} onChange={v => setStepEdit({ ...stepEdit, command: v })} rows={7} className={stepEdit.step_kind !== '文档' ? 'code-input' : ''} /></Field>
        <div className="form-grid">
          <Field label="预期结果"><input className="input" value={stepEdit.expected || ''} onChange={e => setStepEdit({ ...stepEdit, expected: e.target.value })} /></Field>
          <Field label="实际结果"><input className="input" value={stepEdit.actual || ''} onChange={e => setStepEdit({ ...stepEdit, actual: e.target.value })} /></Field>
        </div>
        <Field label="备注"><PasteTextarea value={stepEdit.note || ''} onChange={v => setStepEdit({ ...stepEdit, note: v })} rows={4} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setStepEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={saveStep}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}

      {confirm && <Confirm text={confirm._step ? `删除该部署步骤？` : `删除部署记录「${confirm.title}」及其全部步骤？`} onCancel={() => setConfirm(null)} onConfirm={async () => {
        if (confirm._step) { await delStep(confirm); setConfirm(null) }
        else { await api.remove('deployments', confirm.id); setConfirm(null); await load(); toast('已删除') }
      }} />}
      {preview && <DeploymentPreviewModal key={preview.id} id={preview.id} title={preview.title} onClose={() => setPreview(null)} />}
    </div>
  )
}
