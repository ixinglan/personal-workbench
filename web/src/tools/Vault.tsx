import React from 'react'
import { FileLibraryPanel } from '../FileLibrary'

/** 私人档案：与资料库共用分组管理、弹窗预览与文件移动逻辑，使用独立存储目录。 */
export function Vault() {
  return <FileLibraryPanel mode="vault" layout="table" />
}
