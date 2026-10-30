import type { ThemeMode } from '@shared/types'

const STORAGE_KEY = 'flowpilot.theme'

/**
 * 主题三档：明亮 / 暗黑 / 暖色调（chipGray，暖灰 Cursor 风）。
 * 「跟随系统」档已移除：存量 'system' 值统一归一化为明亮。
 */
function normalizeTheme(mode: ThemeMode): Exclude<ThemeMode, 'system'> {
  return mode === 'system' ? 'light' : mode
}

function readInitial(): ThemeMode {
  const raw = localStorage.getItem(STORAGE_KEY)
  if (
    raw === 'light' ||
    raw === 'dark' ||
    raw === 'ocean' ||
    raw === 'forest' ||
    raw === 'violet' ||
    raw === 'sunset' ||
    raw === 'chipGray'
  ) return raw
  // 设计决策：默认亮色 —— Aura 的主形态是「纸白画布 + hairline 结构」，
  // 暗色是它的「表面逻辑反转」版本，因此作为等权备选（设置里一键切换）。
  return 'light'
}

export const themeMode = ref<ThemeMode>(readInitial())

export const isDark = computed(() => themeMode.value === 'dark')

export const resolvedTheme = computed<Exclude<ThemeMode, 'system'>>(() =>
  normalizeTheme(themeMode.value)
)

export function applyTheme(): void {
  const root = document.documentElement
  root.setAttribute('data-theme', resolvedTheme.value)
  root.style.colorScheme = isDark.value ? 'dark' : 'light'
}

export function setThemeMode(mode: ThemeMode): void {
  themeMode.value = normalizeTheme(mode)
  localStorage.setItem(STORAGE_KEY, themeMode.value)
  applyTheme()
}

/**
 * 主题切换按钮的三态循环：明亮 → 暗黑 → 暖色调 → 明亮。
 * 彩色主题（ocean 等）不参与循环——从它们出发一律回到明亮。
 */
export function cycleTheme(): void {
  const current = themeMode.value
  setThemeMode(current === 'light' ? 'dark' : current === 'dark' ? 'chipGray' : 'light')
}

/** 循环的下一个主题（决定切换按钮的图标与提示文案） */
export const nextTheme = computed<ThemeMode>(() => {
  const current = themeMode.value
  return current === 'light' ? 'dark' : current === 'dark' ? 'chipGray' : 'light'
})

applyTheme()
