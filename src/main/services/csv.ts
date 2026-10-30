/**
 * CSV 解析（引号 / 转义 / CRLF / 字段内换行 / 分隔符探测）。
 * 独立成模块的原因：datasource.service 顶层 import 了 electron，
 * 单测环境拉不动 —— 纯逻辑放这里，`yarn test` 可以直接覆盖。
 */
export type CsvRow = Record<string, unknown>

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const candidates = [',', ';', '\t']
  let best = ','
  let bestCount = -1
  for (const sep of candidates) {
    // 引号内的分隔符不算：粗略按「去掉引号段」统计
    const cleaned = firstLine.replace(/"[^"]*"/g, '')
    const count = cleaned.split(sep).length - 1
    if (count > bestCount) {
      best = sep
      bestCount = count
    }
  }
  return bestCount <= 0 ? ',' : best
}

export function parseCsv(
  text: string,
  options: { delimiter?: string; header?: boolean } = {}
): { columns: string[]; rows: CsvRow[] } {
  const delimiter = options.delimiter && options.delimiter !== 'auto' ? options.delimiter : detectDelimiter(text)
  const useHeader = options.header !== false

  const records: string[][] = []
  let field = ''
  let record: string[] = []
  let inQuotes = false
  let started = false

  const pushField = (): void => {
    record.push(field)
    field = ''
  }
  const pushRecord = (): void => {
    pushField()
    // 跳过完全空行（CRLF 尾部）
    if (!(record.length === 1 && record[0] === '')) records.push(record)
    record = []
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
      started = true
      continue
    }
    if (ch === delimiter) {
      pushField()
      started = true
      continue
    }
    if (ch === '\n') {
      if (started || field) pushRecord()
      started = false
      continue
    }
    if (ch === '\r') continue
    field += ch
    started = true
  }
  if (field || record.length || started) pushRecord()

  if (!records.length) return { columns: [], rows: [] }

  if (useHeader) {
    const columns = records.shift()!.map((name, index) => name.trim() || `列${index + 1}`)
    const rows = records.map((cells) => {
      const row: CsvRow = {}
      columns.forEach((column, index) => {
        row[column] = cells[index] ?? ''
      })
      return row
    })
    return { columns, rows }
  }

  const width = Math.max(...records.map((cells) => cells.length))
  const columns = Array.from({ length: width }, (_, index) => `列${index + 1}`)
  const rows = records.map((cells) => {
    const row: CsvRow = {}
    columns.forEach((column, index) => {
      row[column] = cells[index] ?? ''
    })
    return row
  })
  return { columns, rows }
}
