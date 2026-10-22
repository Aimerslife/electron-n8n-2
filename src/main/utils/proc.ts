/**
 * 进程树工具。
 *
 * 用途：把「某次运行 / 某个浏览器」真正占用的进程认领下来，从而给出**按运行归因**的资源数字。
 * Playwright 不暴露 Browser 的 pid，但浏览器是主进程的子进程 ——
 * 「启动前后子孙 pid 快照的差集」就是它的进程树，这也是本模块存在的原因。
 */
import pidtree from 'pidtree'

/** 某个 pid 的全部子孙（不含自身） */
export async function listDescendants(rootPid: number): Promise<number[]> {
  try {
    const pids = await pidtree(rootPid, { root: true })
    return pids.filter((pid) => pid !== rootPid)
  } catch {
    // 进程可能已退出
    return []
  }
}

/** 给定 pid 集合展开成「含各自子孙」的集合（去重） */
export async function expandTree(pids: number[]): Promise<number[]> {
  const out = new Set<number>()
  for (const pid of pids) {
    out.add(pid)
    for (const child of await listDescendants(pid)) out.add(child)
  }
  return [...out]
}
