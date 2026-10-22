import { CH } from '@shared/channels'
import {
  zDataSourceCreate,
  zDataSourcePreview,
  zDataSourceTest,
  zDataSourceUpdate,
  zIdPayload
} from '@shared/schemas'
import { handle } from './handle'
import {
  createDataSource,
  listDataSources,
  previewDataSource,
  removeDataSource,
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
  handle(
    CH.datasource.preview,
    ({ id, limit }) => previewDataSource(id, limit ?? 50),
    zDataSourcePreview
  )
}
