/**
 * 便携模式（数据随程序走）：
 * 打包后的程序目录旁存在 `data` 目录时启用 —— 所有本应写入系统目录的用户数据
 * （Chromium userData：config.json / secure-env.json / MCP 桥接 / 日志 / 缓存）
 * 重定向到 `data/userdata`；工作区与下载目录落在 `data/workspace`、`data/downloads`
 * （见 config.service 的便携分支）。整个程序文件夹可直接拷走，数据不落系统目录。
 *
 * 为什么必须在最前面：electron-log 在模块导入期就初始化文件路径，
 * setPath 必须发生在任何 getPath('userData') 之前 —— 本模块是 main/index.ts 的第一个导入。
 *
 * 仅打包态启用（app.isPackaged）：开发态探针依赖 --user-data-dir 隔离实例，
 * 开发态若也抢设路径会破坏探针与既有开发工作区。
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

let root: string | null | undefined

/** 便携数据根目录（exe 旁的 data 目录）；未启用便携模式时返回 null */
export function portableDataDir(): string | null {
  if (root === undefined) {
    root = null
    if (app.isPackaged) {
      const candidate = join(dirname(app.getPath('exe')), 'data')
      if (existsSync(candidate)) root = candidate
    }
  }
  return root
}

const dataDir = portableDataDir()
if (dataDir) {
  // 在任何模块读取 userData 之前重定向：config.json / secure-env.json / MCP 桥接 /
  // 日志 / Chromium 缓存全部落进 data/userdata。browserDir 默认值基于 getPath('userData')，
  // 自动跟随；workspaceDir / downloadDir 的便携默认值在 config.service 处理。
  app.setPath('userData', join(dataDir, 'userdata'))
}
