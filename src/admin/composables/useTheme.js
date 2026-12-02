import { computed, ref } from 'vue'

/*
 * 管理后台主题切换：独立于前台代码（不跨入口引用，免得污染移动端分包），
 * 但与前台共用 localStorage 的 reel:theme 键，切一边另一边同步生效。
 */
const THEME_KEY = 'reel:theme'
const VALID = new Set(['dark', 'light', 'auto'])
const META_BG = { dark: '#0b0b0b', light: '#f7f7f8' }

function readMode() {
  try {
    const v = localStorage.getItem(THEME_KEY)
    return VALID.has(v) ? v : 'dark'
  } catch {
    return 'dark'
  }
}

const mq = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: light)')
  : null

const systemLight = ref(!!mq?.matches)
export const themeMode = ref(readMode())
export const resolvedTheme = computed(() => {
  if (themeMode.value === 'auto') return systemLight.value ? 'light' : 'dark'
  return themeMode.value
})
export const isLight = computed(() => resolvedTheme.value === 'light')

function apply(theme) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (theme === 'light') root.dataset.theme = 'light'
  else delete root.dataset.theme
  const tc = document.querySelector('meta[name="theme-color"]')
  if (tc) tc.setAttribute('content', META_BG[theme] || META_BG.dark)
  const cs = document.querySelector('meta[name="color-scheme"]')
  if (cs) cs.setAttribute('content', theme === 'light' ? 'light' : 'dark')
}

export function setTheme(mode) {
  const next = VALID.has(mode) ? mode : 'dark'
  themeMode.value = next
  try { localStorage.setItem(THEME_KEY, next) } catch { /* 禁用存储时照常切换 */ }
  apply(resolvedTheme.value)
}

export function toggleTheme() {
  setTheme(isLight.value ? 'dark' : 'light')
}

let installed = false
export function initTheme() {
  apply(resolvedTheme.value)
  if (installed || typeof window === 'undefined') return
  installed = true
  const onMq = e => {
    systemLight.value = !!e.matches
    if (themeMode.value === 'auto') apply(resolvedTheme.value)
  }
  if (mq?.addEventListener) mq.addEventListener('change', onMq)
  else mq?.addListener?.(onMq)
  window.addEventListener('storage', e => {
    if (e.key !== null && e.key !== THEME_KEY) return
    themeMode.value = VALID.has(e.newValue) ? e.newValue : 'dark'
    apply(resolvedTheme.value)
  })
}
