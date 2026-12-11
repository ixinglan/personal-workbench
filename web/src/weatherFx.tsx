import React, { useEffect, useRef, useState } from 'react'
import { Popover } from './components'
import {
  FX_GROUPS, FX_PRESETS, WeatherFxEngine, fxName, getWeatherFx, primeThunderAudio,
  setWeatherFx, useWeatherFx, type FxGroup, type FxPreset,
} from './weatherFxEngine'

/* 顶层特效层：挂在 .app 内（z-index 1），粒子浮在正文之上、sticky 顶栏 / 悬浮按钮 /
   portal 弹窗之下。pointer-events:none 保证所有点击穿透，canvas 不进无障碍树。 */
export function WeatherFxHost() {
  const state = useWeatherFx()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const engineRef = useRef<WeatherFxEngine | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    try {
      const engine = new WeatherFxEngine(canvas)
      engineRef.current = engine
      engine.setConfig(getWeatherFx())
    } catch { /* 不支持 2d canvas 时只保留界面，不阻塞工作台 */ }
    return () => { engineRef.current?.destroy(); engineRef.current = null }
  }, [])

  useEffect(() => { engineRef.current?.setConfig(state) }, [state])

  return <canvas ref={canvasRef}
    className={`weather-fx-canvas${state.enabled ? ' is-on' : ''}`}
    aria-hidden="true" />
}

function FxIcon({ preset }: { preset: FxPreset | null }) {
  const common = {
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const,
    focusable: false as const, 'aria-hidden': true as const,
  }
  const cloud = <path d="M6.4 14.4a3.7 3.7 0 0 1 .5-7.3 5.4 5.4 0 0 1 10.3 1.2 3.3 3.3 0 0 1 .3 6.1" />
  let body: React.ReactNode
  switch (preset) {
    case 'snow':
      body = <>
        <path d="M12 2.6v18.8M4.9 6.7l14.2 10.6M4.9 17.3 19.1 6.7" />
        <path d="m9.4 4.7 2.6 1.4 2.6-1.4M9.4 19.3l2.6-1.4 2.6 1.4M4.3 10.1l.3 2.9 2.5-1.5M19.7 13.9l-.3-2.9-2.5 1.5M4.3 13.9l2.5-1.5.3 2.9M19.7 10.1l-2.5 1.5-.3-2.9" />
      </>
      break
    case 'breeze':
      body = <>
        <path d="M3 8.4h10.6a2.8 2.8 0 1 0-2.8-2.8" />
        <path d="M3 12.2h15a2.9 2.9 0 1 1-2.9 2.9" />
        <path d="M3 16h6.8" />
        <circle cx="19.4" cy="6.2" r="1.3" />
      </>
      break
    case 'drizzle':
      body = <>{cloud}<path d="m8.4 17.2-1 2.3M12.4 17.2l-1 2.3M16.4 17.2l-1 2.3" /></>
      break
    case 'downpour':
      body = <>{cloud}<path d="m7.8 16.4-2.4 4.6M12.4 16.4 10 21M17 16.4l-2.4 4.6" /></>
      break
    case 'storm':
      body = <>{cloud}<path d="m13.2 13.4-3.4 4.6h3l-1 3.8 4.6-5.8h-3l1.4-2.6" /></>
      break
    case 'fireflies':
      body = <>
        <path d="m11 3.4 1.5 4.3 4.3 1.5-4.3 1.5L11 15l-1.5-4.3L5.2 9.2l4.3-1.5z" />
        <circle cx="18" cy="16.6" r="1.4" />
        <circle cx="5.6" cy="17.6" r="1" />
        <path d="M18.8 4.2v2M17.8 5.2h2" />
      </>
      break
    case 'frost':
      body = <>
        <path d="M4 4h16v16H4zM12 4v16M4 12h16" />
        <path d="m4 4 4.5 4.5M4 4l3.2 1.1M4 4l1.1 3.2M20 20l-4.5-4.5M20 20l-3.2-1.1M20 20l-1.1-3.2" />
        <path d="m20 4-3 3M4 20l3-3" />
      </>
      break
    case 'mist':
      body = <>
        <path d="M2.5 8c3-2 5.5-2 8.5 0s5.5 2 8.5 0M2.5 12.5c3-2 5.5-2 8.5 0s5.5 2 8.5 0M2.5 17c3-2 5.5-2 8.5 0s5.5 2 8.5 0" />
      </>
      break
    case 'aurora':
      body = <>
        <path d="M2 9.5c4-5 7 4.5 11 0s6-4 9-1M2 15.5c4-5 7 4.5 11 0s6-4 9-1" />
        <path d="M19 4v2.4M17.8 5.2h2.4M5 3v2" />
      </>
      break
    case 'starry':
      body = <>
        <path d="m3.5 4.5 6.5 6.5" />
        <path d="m17 3.4 1 2.7 2.7 1-2.7 1-1 2.7-1-2.7-2.7-1 2.7-1z" />
        <circle cx="7" cy="18" r="1" /><circle cx="13.5" cy="17" r=".8" />
      </>
      break
    case 'dust':
      body = <>
        <path d="M3.5 3h5l8 18h-5z" />
        <circle cx="7.4" cy="9" r=".9" /><circle cx="9.6" cy="14" r=".9" /><circle cx="11.6" cy="18" r=".9" />
        <path d="M18 5v3M16.5 6.5h3" />
      </>
      break
    case 'autumn':
      body = <>
        <path d="M19.5 4.5c-8.4 0-13.5 3.4-13.5 9.2a5.4 5.4 0 0 0 5.4 5.4c6.2 0 8.1-6.2 8.1-14.6Z" />
        <path d="M5 20c3-4.5 6.4-7.2 10.6-9.2" />
      </>
      break
    case 'stardust':
      body = <>
        <path d="M5 3.2 17.6 12l-6 1.1 2.6 5.8-2.5 1.1-2.6-5.8-4.5 4z" />
        <path d="M19 3v3M17.5 4.5h3" /><circle cx="19.5" cy="12" r=".9" />
      </>
      break
    default:
      body = <>
        <path d="m12 3.2 1.6 4.7 4.7 1.6-4.7 1.6L12 15.8l-1.6-4.7L5.7 9.5l4.7-1.6z" />
        <path d="M18.4 15.4v3.2M16.8 17h3.2" />
        <circle cx="5.8" cy="18.2" r="1" />
      </>
  }
  return <svg {...common}>{body}</svg>
}

function intensityLabel(v: number) {
  if (v < 35) return '轻柔'
  if (v < 72) return '适中'
  return '尽兴'
}

/** 顶栏触发器 + 玻璃质感选择面板：复用全站 Popover 的定位、Esc 与外部点击关闭。 */
export function WeatherFxMenu() {
  const state = useWeatherFx()
  const [open, setOpen] = useState(false)
  // 打开时自动落在当前特效所属分组，不必每次从「天气」翻起
  const [tab, setTab] = useState<FxGroup>('weather')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [reduce, setReduce] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = (e: MediaQueryListEvent) => setReduce(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const pick = (id: FxPreset) => {
    if (state.enabled && state.preset === id) setWeatherFx({ enabled: false })
    else setWeatherFx({ preset: id, enabled: true })
  }
  const activeMeta = FX_PRESETS.find(p => p.id === state.preset)
  const selectedHint = activeMeta?.hint

  return <>
    <button type="button" ref={triggerRef}
      className={`btn btn-sm fx-trigger${state.enabled ? ' is-on' : ''}`}
      onClick={() => {
        if (!open) setTab(FX_PRESETS.find(p => p.id === state.preset)?.group ?? 'weather')
        setOpen(v => !v)
      }}
      aria-expanded={open} aria-haspopup="dialog"
      aria-label={`氛围特效：${state.enabled ? fxName(state.preset) : '已关闭'}`}
      title="氛围特效">
      <span className="fx-trigger-ico" aria-hidden="true"><FxIcon preset={state.enabled ? state.preset : null} /></span>
      <span>{state.enabled ? fxName(state.preset) : '氛围'}</span>
      <i className="fx-trigger-dot" aria-hidden="true" />
    </button>
    {open && (
      <Popover anchorRef={triggerRef} onClose={() => setOpen(false)}
        className="fx-pop" align="right" minWidth={322} maxHeight={660}
        role="dialog" label="氛围特效">
        <div className="fx-panel">
          <div className="fx-panel-head">
            <div>
              <span className="fx-eyebrow">ATMOSPHERE</span>
              <h2>氛围特效</h2>
              <p>给工作台加一层氛围，随时可关</p>
            </div>
            <button type="button"
              className={`fx-switch${state.enabled ? ' is-on' : ''}`}
              role="switch" aria-checked={state.enabled} aria-label="开启或关闭氛围特效"
              onClick={() => setWeatherFx({ enabled: !state.enabled })}>
              <i aria-hidden="true" />
            </button>
          </div>

          <div className="fx-tabs" role="tablist" aria-label="特效分类">
            {FX_GROUPS.map(g => (
              <button key={g.id} type="button" role="tab" aria-selected={tab === g.id}
                className={`fx-tab${tab === g.id ? ' is-active' : ''}`}
                onClick={() => setTab(g.id)}>
                {g.name}<span className="fx-tab-cnt">{FX_PRESETS.filter(p => p.group === g.id).length}</span>
              </button>
            ))}
          </div>
          <div className={`fx-grid${state.enabled ? '' : ' is-idle'}`} role="group"
            aria-label={`${FX_GROUPS.find(g => g.id === tab)?.name}特效`}>
            {FX_PRESETS.filter(p => p.group === tab).map(p => {
              const active = state.enabled && state.preset === p.id
              return (
                <button type="button" key={p.id}
                  className={`fx-card fx-card--${p.id}${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  title={active ? `再次点击关闭${p.name}` : p.desc}
                  onClick={() => pick(p.id)}>
                  <span className="fx-card-ico" aria-hidden="true"><FxIcon preset={p.id} /></span>
                  <span className="fx-card-name">{p.name}</span>
                  <span className="fx-card-desc">{p.desc}</span>
                  <span className="fx-card-check" aria-hidden="true">✓</span>
                </button>
              )
            })}
          </div>

          <div className="fx-control">
            <div className="fx-control-head">
              <span>强度</span><strong>{intensityLabel(state.intensity)}</strong>
            </div>
            <input type="range" min={10} max={100} step={5} value={state.intensity}
              aria-label="特效强度"
              style={{ '--fx-fill': `${(state.intensity - 10) / 90 * 100}%` } as React.CSSProperties}
              onChange={e => setWeatherFx({ intensity: Number(e.target.value) })} />
            <div className="fx-scale" aria-hidden="true"><span>轻柔</span><span>适中</span><span>尽兴</span></div>
          </div>

          {state.enabled && selectedHint && activeMeta?.group === tab && (
            <p className="fx-hint">{selectedHint}</p>
          )}

          <div className="fx-option">
            <div>
              <strong>开启时切换暗色</strong>
              <small>暗色下光效更明显，之后可手动切回</small>
            </div>
            <button type="button"
              className={`fx-switch fx-switch-sm${state.autoDark ? ' is-on' : ''}`}
              role="switch" aria-checked={state.autoDark} aria-label="开启特效时切换暗色模式"
              onClick={() => setWeatherFx({ autoDark: !state.autoDark })}>
              <i aria-hidden="true" />
            </button>
          </div>

          {state.preset === 'storm' && (
            <div className="fx-sound">
              <div><strong>雷声</strong><small>闪电后延迟传来，默认关闭</small></div>
              <button type="button"
                className={`fx-switch fx-switch-sm${state.sound ? ' is-on' : ''}`}
                role="switch" aria-checked={state.sound} aria-label="雷声音效"
                onClick={() => {
                  if (!state.sound) primeThunderAudio()
                  setWeatherFx({ sound: !state.sound })
                }}>
                <i aria-hidden="true" />
              </button>
            </div>
          )}

          <p className="fx-note">
            {reduce
              ? '系统开启了「减弱动效」，粒子密度、速度与闪光已自动降级。'
              : '特效浮在内容之上，不拦截点击；选择会自动保存。'}
          </p>
        </div>
      </Popover>
    )}
  </>
}
