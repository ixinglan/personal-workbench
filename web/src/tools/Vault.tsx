import React from 'react'
import { FileLibraryPanel } from '../FileLibrary'

/** 私人档案：与资料库共用分组管理、弹窗预览、文件移动逻辑，仅名称和提示不同。 */
export function Vault() {
  return (
    <>
      <div className="card" style={{ borderLeft: '3px solid var(--cinnabar)', marginBottom: 14 }}>
        <div className="paste-hint">私人档案使用独立存储目录，不与随记资料库共享。分组可拖动排序、改名、删除；点击文件名可重命名，文件支持预览与改组。</div>
      </div>
      <FileLibraryPanel mode="vault" layout="table"
        hint="支持 PDF / 图 / MD / HTML 预览；点击文件名可原地重命名，分组相当于目录，拖动左侧条目可调整顺序。顶部可全选，批量改组或批量删除。" />
    </>
  )
}
