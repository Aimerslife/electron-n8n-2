import { CH } from '@shared/channels'
import { zKeyPayload } from '@shared/schemas'
import { handle } from './handle'
import { httpCacheDao } from '../store/dao/http-cache.dao'

/**
 * 请求流响应缓存的 IPC：列表（编辑器「缓存数据」栏）+ 单条删除。
 * 刻意不做写入/编辑 —— 缓存的写入/失效完全由执行器按请求语义管理，
 * 编辑器侧手动改缓存会造成「屏幕上的数据」与「下游拿到的数据」分叉。
 */
export function registerHttpIpc(): void {
  handle(CH.http.cacheList, () => httpCacheDao.list())
  handle(
    CH.http.cacheRemove,
    ({ key }) => {
      httpCacheDao.remove(key)
    },
    zKeyPayload
  )
}
