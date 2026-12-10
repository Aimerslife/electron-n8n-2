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

/** M7 数据连接器 IPC */
export function registerDataSourceIpc(): void {
  handle(CH.datasource.list, () => listDataSources())
  handle(CH.datasource.create, (payload) => createDataSource(payload), zDataSourceCreate)
  handle(CH.datasource.update, (payload) => updateDataSource(payload), zDataSourceUpdate)
  handle(CH.datasource.remove, ({ id }) => removeDataSource(id), zIdPayload)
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
