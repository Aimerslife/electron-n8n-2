import { CH } from '@shared/channels'
import {
  zDataSourceCreate,
  zDataSourceDraftPreview,
  zDataSourcePreview,
  zDataSourceReportTest,
  zDataSourceTest,
  zDataSourceUpdate,
  zIdPayload
} from '@shared/schemas'
import { handle } from './handle'
import {
  createDataSource,
  findDataSourceReferences,
  listDataSources,
  previewDataSource,
  previewViewDraft,
  removeDataSource,
  reportDataSourceTest,
  testDataSource,
  updateDataSource
} from '../services/datasource.service'
import { invalidateBoardQueryCache } from '../services/dashboard.service'

/** M7 数据连接器 IPC */
export function registerDataSourceIpc(): void {
  handle(CH.datasource.list, () => listDataSources())
  // 连接器内容变了，看板取数缓存里的旧结果立即失效（否则 5s TTL 内还会拿到旧数据）
  handle(
    CH.datasource.create,
    (payload) => {
      const created = createDataSource(payload)
      invalidateBoardQueryCache()
      return created
    },
    zDataSourceCreate
  )
  handle(
    CH.datasource.update,
    (payload) => {
      const updated = updateDataSource(payload)
      invalidateBoardQueryCache()
      return updated
    },
    zDataSourceUpdate
  )
  handle(
    CH.datasource.remove,
    ({ id }) => {
      const removed = removeDataSource(id)
      invalidateBoardQueryCache()
      return removed
    },
    zIdPayload
  )
  handle(CH.datasource.test, (payload) => testDataSource(payload), zDataSourceTest)
  handle(CH.datasource.reportTest, (payload) => reportDataSourceTest(payload), zDataSourceReportTest)
  handle(CH.datasource.references, ({ id }) => findDataSourceReferences(id), zIdPayload)
  handle(
    CH.datasource.preview,
    ({ id, limit }) => previewDataSource(id, limit ?? 50),
    zDataSourcePreview
  )
  handle(
    CH.datasource.draftPreview,
    (payload) => previewViewDraft({ ...payload, limit: payload.limit ?? 50 }),
    zDataSourceDraftPreview
  )
}
