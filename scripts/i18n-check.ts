/**
 * i18n 键对齐检查：中英两份文案的 key 必须完全一致，否则英文界面会静默回落成中文。
 *
 * 用法：`yarn i18n:check`（用 esbuild 打包后执行，不新增依赖）。
 * 退出码 1 = 有缺键 / 多键，CI 里可以直接当门禁。
 */
import zh from '../src/renderer/src/i18n/zh-CN'
import en from '../src/renderer/src/i18n/en-US'

function flatten(source: Record<string, unknown>, prefix = ''): Map<string, string> {
  const out = new Map<string, string>()
  for (const [key, value] of Object.entries(source)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [child, text] of flatten(value as Record<string, unknown>, path)) {
        out.set(child, text)
      }
    } else {
      out.set(path, String(value))
    }
  }
  return out
}

const zhKeys = flatten(zh as Record<string, unknown>)
const enKeys = flatten(en as Record<string, unknown>)

const missingInEn = [...zhKeys.keys()].filter((key) => !enKeys.has(key)).sort()
const missingInZh = [...enKeys.keys()].filter((key) => !zhKeys.has(key)).sort()
/** 英文里仍是中文原文的条目：漏译的最直观信号 */
const untranslated = [...enKeys.entries()]
  .filter(([key, text]) => /[\u4e00-\u9fa5]/.test(text) && zhKeys.has(key))
  .map(([key]) => key)
  .sort()

console.log(`中: ${zhKeys.size} 条 / 英: ${enKeys.size} 条`)
console.log(`英文缺键 ${missingInEn.length} 条${missingInEn.length ? `：\n  ${missingInEn.slice(0, 40).join('\n  ')}` : ''}`)
console.log(`英文多键 ${missingInZh.length} 条${missingInZh.length ? `：\n  ${missingInZh.slice(0, 40).join('\n  ')}` : ''}`)
console.log(`英文未翻译（仍是中文）${untranslated.length} 条${untranslated.length ? `：\n  ${untranslated.slice(0, 40).join('\n  ')}` : ''}`)

if (missingInEn.length || missingInZh.length || untranslated.length) process.exit(1)
