import type { ThemeMode } from '@shared/types'

const STORAGE_KEY = 'flowpilot.theme'

function readInitial(): ThemeMode {
  const raw = localStorage.getItem(STORAGE_KEY)
  if (
    raw === 'light' ||
    raw === 'dark' ||
    raw === 'ocean' ||
    raw === 'forest' ||
    raw === 'violet' ||
    raw === 'sunset' ||
    raw === 'chipGray' ||
    raw === 'system'
  ) return raw
  // 设计决策：默认亮色 —— Aura 的主形态是「纸白画布 + hairline 结构」，
  // 暗色是它的「表面逻辑反转」版本，因此作为等权备选（设置里一键切换）。
  return 'light'
}

export const themeMode = ref<ThemeMode>(readInitial())

const systemDark = ref(window.matchMedia('(prefers-color-scheme: dark)').matches)

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
  systemDark.value = e.matches
  if (themeMode.value === 'system') applyTheme()
})

export const isDark = computed(() =>
  themeMode.value === 'system' ? systemDark.value : themeMode.value === 'dark'
)

export const resolvedTheme = computed<Exclude<ThemeMode, 'system'>>(() => {
  if (themeMode.value === 'system') return systemDark.value ? 'dark' : 'light'
  return themeMode.value
})

export function applyTheme(): void {
  const root = document.documentElement
  root.setAttribute('data-theme', resolvedTheme.value)
  root.style.colorScheme = isDark.value ? 'dark' : 'light'
}

export function setThemeMode(mode: ThemeMode): void {
  themeMode.value = mode
  localStorage.setItem(STORAGE_KEY, mode)
  applyTheme()
}

export function toggleTheme(): void {
  setThemeMode(isDark.value ? 'light' : 'dark')
}

applyTheme()
