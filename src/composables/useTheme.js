import { computed, ref } from 'vue'

/*
 * 外观主题（深色 / 浅色 / 跟随系统）：
 *   - 偏好存在 localStorage 的 reel:theme（默认 'dark'，保持原有黑色主题不变）；
 *   - 同步写到 <html data-theme="light">（深色时移除属性，走 :root 默认令牌）与 <meta name="theme-color">；
 *   - 监听系统配色变化（mode === 'auto'）及跨标签页 storage 事件（含管理后台 admin.html，共用同一个 key）；
 *   - index.html 里有一小段同步脚本在首帧渲染前就加上 data-theme，刷新 / 冷启动不会先闪一下黑底或白底。
 */
export const THEME_KEY = 'reel:theme'
export const THEME_OPTIONS = [
  { value: 'dark', label: '深色' },
  { value: 'light', label: '浅色' },
  { value: 'auto', label: '跟随系统' }
]

const VALID = new Set(['dark', 'light', 'auto'])
const META_BG = { dark: '#0a0a0a', light: '#ffffff' }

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
export const themeLabel = computed(() => THEME_OPTIONS.find(o => o.value === themeMode.value)?.label || '深色')

function apply(theme) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (theme === 'light') root.dataset.theme = 'light'
  else delete root.dataset.theme
  const tc = document.querySelector('meta[name="theme-color"]')
  if (tc) tc.setAttribute('content', META_BG[theme] || META_BG.dark)
}

export function setTheme(mode) {
  const next = VALID.has(mode) ? mode : 'dark'
  themeMode.value = next
  try { localStorage.setItem(THEME_KEY, next) } catch { /* 隐私模式 / 禁用存储时照常切换 */ }
  apply(resolvedTheme.value)
}

/** 在当前实际呈现的深 / 浅色之间一键切换 */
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
