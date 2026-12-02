<script setup>
import { ref, reactive, shallowRef, computed, watch, nextTick, onMounted, onActivated, onDeactivated, useTemplateRef } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { getProfile } from '@/api'
import { ApiError, errorText, isNetworkError, MSG } from '@/api/http'
import { useAuthStore } from '@/stores/auth'
import { toast } from '@/composables/useToast'
import { useKeepScroll } from '@/composables/useKeepScroll'
import { useBackDismiss } from '@/composables/useBackDismiss'
import { useReconnect, isOffline } from '@/composables/useReconnect'
import Cover from '@/components/Cover.vue'
import Icon from '@/components/Icon.vue'
import ConfirmSheet from '@/components/me/ConfirmSheet.vue'
import AboutSheet from '@/components/me/AboutSheet.vue'
import BottomSheet from '@/components/BottomSheet.vue'
import { themeMode, themeLabel, isLight, setTheme, THEME_OPTIONS } from '@/composables/useTheme'
import { countUp } from '@/components/home/motion'
import { inApp, openServerSettings, hasAndroidApk, APK_URL } from '@/utils/shell'
import { isDesktop } from '@/composables/useDesktop'
import { trapTab } from '@/components/desk/modal'

defineOptions({ name: 'MeView' })

/*
 * 菜单项：都是做好了的功能（没做的入口不放：点了只提示「即将上线」的格子不如没有）。
 *   to：进对应页面（login 的要先登录）；about：打开「关于 Reel」（版本、服务器地址）
 * 片库在手机上只有首页右上角一个入口、桌面上在左侧导航最下面，这里也放一个（和观看历史放在一起）
 */
const CELLS = [
  { icon: 'iHistory', label: '观看历史', to: '/history', login: true },
  { icon: 'library', label: '片库', to: '/library' },
  { icon: 'iInfo', label: '关于 Reel', about: true }
]

/* 统计行的三格：接口还没回来 / 未登录时也占住位置，点了先登录，登录后进对应页面 */
const STAT_SLOTS = [
  { key: 'history', label: '观看历史', to: '/history' },
  { key: 'favs', label: '我的收藏', to: '/favorites' },
  { key: 'follows', label: '我的关注', to: '/follows' }
]

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const profile = shallowRef(null)
/* 取「我的」数据失败的错误（还没有数字可显示时才记）：页面照常显示，只在统计下面说一句、带「重试」，并自动重试 */
const loadErr = shallowRef(null)
const retrying = ref(false)
const scroller = useTemplateRef('scroller')
useKeepScroll(scroller)

/*
 * v-count：统计数字。第一次拿到（从「-」变成数字）时从 0 数上去；之后数字变了（切回本页时的静默刷新）
 * 从旧的数到新的；页面收起着的时候直接换。数字由这里写，Vue 不管这个元素的文字。
 */
const vCount = {
  mounted(el, { value }) {
    el.textContent = String(value)
  },
  updated(el, { value, oldValue }) {
    if (value === oldValue) return
    const to = Number(value)
    const from = oldValue === '-' || oldValue == null ? 0 : Number(oldValue)
    if (el.isConnected && Number.isFinite(to) && Number.isFinite(from) && to > 0) countUp(el, to, { from })
    else {
      cancelAnimationFrame(el._countRaf)
      el.textContent = String(value)
    }
  },
  unmounted(el) {
    cancelAnimationFrame(el._countRaf)
  }
}

/* 桌面布局：登录了但没有头像时，和顶栏右上角一样显示名字的第一个字 */
const initial = computed(() => [...(auth.displayName || '?').trim()][0] || '?')

/* 头像：「我的」接口的，还没取到（或取失败）时用登录信息里的（同一张），不会先空一下再换 */
const avatar = computed(() => {
  const a = profile.value?.avatar || auth.user?.avatar
  return a?.src || a?.fallback ? a : null
})

/*
 * 有令牌，但服务器暂时连不上、本机又没有缓存的账号信息（老版本登录的）：不显示「未登录」，
 * 说明登录状态稍后会自己恢复（auth store 隔一会儿、联网时、回到前台时会再核对）
 */
const restoring = computed(() => !auth.loggedIn && auth.restoring)

/* 连不上、超时、服务器出错这一类才自动重试、断网时换说法（4xx 是接口正常的答复，重试也一样） */
const recoverable = e => !!e && (isNetworkError(e) || !(e instanceof ApiError))

/* 统计下面那一句出错说明：断网时说「连上网后会自动重新加载」 */
const loadErrText = computed(() => {
  const e = loadErr.value
  if (!e) return ''
  if (isOffline.value && recoverable(e)) return MSG.offline
  return errorText(e)
})

const stats = computed(() => {
  const got = profile.value?.stats || []
  return STAT_SLOTS.map(slot => {
    const s = got.find(x => x.key === slot.key)
    return { ...slot, ...s, value: auth.loggedIn && s ? s.value : '-' }
  })
})

/*
 * 取头像、统计数字。失败了页面照常显示（头部用登录信息，统计是「-」），统计下面说一句并带「重试」；
 * 连不上 / 服务器出错时自动重试（联网时、页面看得见时隔一会儿，见 useReconnect）。
 * silent：切回本页时的静默刷新，失败就保留原来的数字（还没有数字时照样说明）
 */
let loadSeq = 0
async function load({ silent = false } = {}) {
  const token = ++loadSeq
  if (!auth.loggedIn) { profile.value = null; loadErr.value = null; return }
  try {
    const p = await getProfile()
    if (token !== loadSeq) return
    profile.value = p
    loadErr.value = null
  } catch (e) {
    // 登录过期：登录框已经弹出来了（重新登录后这一页会跟着刷新）；取消的请求不用管
    if (token !== loadSeq || e?.code === 'unauthorized' || e?.name === 'AbortError') return
    if (!silent || !profile.value) loadErr.value = e
  }
}

/* 「重试」按钮：重试期间按钮变灰，不重复发 */
async function retry() {
  if (retrying.value) return
  retrying.value = true
  try {
    await load()
  } finally {
    retrying.value = false
  }
}
useReconnect(retry, () => auth.loggedIn && recoverable(loadErr.value))

/* 需要登录的入口：未登录先弹登录框，登录后直接进去 */
function go(to) {
  if (!auth.requireLogin(to)) return
  router.push(to)
}

const aboutOpen = ref(false)
const themeOpen = ref(false)

function pickTheme(mode) {
  setTheme(mode)
  themeOpen.value = false
}

function open(cell) {
  if (cell.about) aboutOpen.value = true
  else if (cell.login) go(cell.to)
  else router.push(cell.to)
}

/* ---------- App 相关：App 里可以换服务器；安卓浏览器里服务器上有安装包时可以下载 App ---------- */

const serverHost = location.host
const showApk = ref(false)
hasAndroidApk().then(ok => { showApk.value = ok })

/* ---------- 退出登录：先确认 ---------- */

const askLogout = ref(false)

async function signOut() {
  await auth.logout()
  profile.value = null
  toast('已退出登录')
}

/* ---------- 修改密码 ---------- */

const PWD_FIELDS = [
  { key: 'old', label: '原密码', autocomplete: 'current-password', placeholder: '输入现在的密码', enter: 'next' },
  { key: 'next', label: '新密码', autocomplete: 'new-password', placeholder: '至少 8 位', enter: 'next' },
  { key: 'again', label: '确认新密码', autocomplete: 'new-password', placeholder: '再输一次新密码', enter: 'done' }
]
const pwdOpen = ref(false)
useBackDismiss(pwdOpen) // 返回键只关改密码弹层
const pwd = reactive({ old: '', next: '', again: '' })
const shown = reactive({ old: false, next: false, again: false })
const errs = reactive({ old: '', next: '', again: '' })
const formErr = ref('')
const changing = ref(false)
const inputs = {}
let returnFocus = null
/* 桌面上改密码是居中的对话框：键盘 Tab 只在它里面循环（components/desk/modal.js） */
const pwdSheet = ref(null)
const onPwdKey = e => { if (isDesktop.value) trapTab(e, pwdSheet.value) }

function resetPwd() {
  for (const f of PWD_FIELDS) {
    pwd[f.key] = ''
    shown[f.key] = false
    errs[f.key] = ''
  }
  formErr.value = ''
}

function openPwd() {
  resetPwd()
  returnFocus = document.activeElement
  pwdOpen.value = true
  // preventScroll：弹层这时还在屏幕下面（升起动画的起点），不然浏览器会把整个页面往上滚一截再晃回来；
  // 不认这个参数的老 iOS 聚焦后把外壳拨回原位（和 LoginSheet 一样）
  nextTick(() => {
    inputs.old?.focus({ preventScroll: true })
    const app = document.getElementById('app')
    if (app?.scrollTop) app.scrollTop = 0
  })
}

/* 关掉时清空输入（密码不留在页面里），焦点还给「修改密码」那一行 */
watch(pwdOpen, isOpen => {
  if (isOpen) return
  resetPwd()
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true })
  returnFocus = null
})
watch(() => route.fullPath, () => { pwdOpen.value = false })
onDeactivated(() => { pwdOpen.value = false; askLogout.value = false })

function onInput(key) {
  errs[key] = ''
  formErr.value = ''
}

/* 回车：跳到下一个框，最后一个框提交 */
function onEnter(i) {
  const nextField = PWD_FIELDS[i + 1]
  if (nextField) inputs[nextField.key]?.focus()
  else submitPwd()
}

function check() {
  if (!pwd.old) errs.old = '请输入原密码'
  if (pwd.next.length < 8) errs.next = pwd.next ? '新密码至少 8 位' : '请输入新密码'
  else if (pwd.next === pwd.old) errs.next = '新密码不能和原密码一样'
  if (!errs.next) {
    if (!pwd.again) errs.again = '请再输一次新密码'
    else if (pwd.again !== pwd.next) errs.again = '两次输入的新密码不一致'
  }
  const bad = PWD_FIELDS.find(f => errs[f.key])
  if (bad) inputs[bad.key]?.focus()
  return !bad
}

async function submitPwd() {
  if (changing.value) return
  for (const f of PWD_FIELDS) errs[f.key] = ''
  formErr.value = ''
  if (!check()) return
  changing.value = true
  let refocus = null
  try {
    await auth.changePassword(pwd.old, pwd.next)
    pwdOpen.value = false
    toast('密码已修改，其他设备需重新登录')
  } catch (e) {
    // 原密码不对：提示放在原密码下面；其他错误（网络等）放在按钮上面
    if (/原密码/.test(e?.message || '')) {
      errs.old = e.message
      refocus = 'old'
    } else {
      formErr.value = errorText(e, '修改失败，请稍后重试')
    }
  } finally {
    changing.value = false
  }
  // 提交期间输入框是禁用的，等恢复了再把焦点放回去
  if (refocus) nextTick(() => inputs[refocus]?.focus())
}

onMounted(load)
/* 登录 / 退出后刷新这一页 */
watch(() => auth.loggedIn, () => load())
/* 切回「我的」时静默刷新计数（在别处收藏、关注、看过之后数字是新的） */
let mounted = false
onActivated(() => {
  if (mounted) load({ silent: true })
  mounted = true
})
</script>

<template>
  <div class="page me">
    <!-- 「我的」数据取不到时页面照常显示（头部用登录信息、统计是「-」，统计下面说明并能重试），菜单、退出登录都在 -->
    <div ref="scroller" class="scroll">
      <!--
        桌面布局（≥ 1024px）：整页是居中的一栏（.desk-col，内容 720px）；头像、名字和下面三格统计拼成一张账号卡片。
        手机上这一层没有任何样式（不影响原来的排版）
      -->
      <div class="me-col desk-col">
        <!-- 有令牌但服务器暂时连不上、本机没有账号信息：不说「未登录」，登录状态稍后自己恢复（也可以点「重试」马上再核对） -->
        <div v-if="restoring" class="me-top" role="status">
          <div class="me-av guest"><Icon name="tMe" /></div>
          <div class="me-who">
            <div class="me-nm">暂时连不上</div>
            <div class="me-id">登录状态稍后恢复</div>
          </div>
          <button type="button" class="me-login soft hit-44y m-press" @click="auth.verify()">重试</button>
        </div>

        <!-- 未登录：一个入口，点开登录弹层 -->
        <div v-else-if="!auth.loggedIn" class="me-top">
          <div class="me-av guest"><Icon name="tMe" /></div>
          <div>
            <div class="me-nm">未登录</div>
            <div class="me-id">登录后可收藏、同步观看记录</div>
          </div>
          <button type="button" class="me-login hit-44y m-press" @click="auth.requireLogin()">登录</button>
        </div>

        <div v-else class="me-top">
          <Cover v-if="avatar" class="me-av" v-bind="avatar" eager />
          <div v-else-if="isDesktop" class="me-av ini" aria-hidden="true">{{ initial }}</div>
          <div v-else class="me-av guest"><Icon name="tMe" /></div>
          <div class="me-who">
            <div class="me-nm">{{ auth.displayName }}</div>
            <div class="me-id">
              账号 {{ auth.user?.uid }}
              <em v-if="auth.isAdmin" class="role">管理员</em>
            </div>
          </div>
        </div>

        <!-- 观看历史 / 我的收藏 / 我的关注：数字是实时统计，点进对应列表 -->
        <nav class="me-stat" aria-label="我的内容">
          <template v-for="s in stats" :key="s.key">
            <RouterLink v-if="auth.loggedIn" class="m-hold" :to="s.to">
              <b v-count="s.value" />
              <span>{{ s.label }}</span>
            </RouterLink>
            <button v-else type="button" class="m-hold" @click="go(s.to)">
              <b v-count="s.value" />
              <span>{{ s.label }}</span>
            </button>
          </template>
        </nav>

        <!-- 统计数字取不到：说一句（统一的说法，见 api/http.js）+「重试」；连不上 / 服务器出错时还会自己重试 -->
        <div v-if="loadErr && auth.loggedIn" class="me-err" role="alert">
          <span>{{ loadErrText }}</span>
          <button type="button" class="me-retry hit-44y" :disabled="retrying" @click="retry">重试</button>
        </div>

        <div class="me-list">
          <button v-for="c in CELLS" :key="c.label" type="button" class="m-hold me-cell" :aria-haspopup="c.about ? 'dialog' : undefined" @click="open(c)">
            <Icon :name="c.icon" />
            <span>{{ c.label }}</span>
            <Icon name="chevR" class="go" />
          </button>
          <button type="button" class="m-hold me-cell" aria-haspopup="dialog" @click="themeOpen = true">
            <Icon :name="isLight ? 'sun' : 'moon'" />
            <span>外观主题</span>
            <em class="me-sub">{{ themeLabel }}</em>
            <Icon name="chevR" class="go" />
          </button>
        </div>

        <!-- App 里：回到 App 的启动页换服务器地址；安卓浏览器里：下载安卓 App（服务器上有安装包时） -->
        <div v-if="inApp || showApk" class="me-list">
          <button v-if="inApp" class="m-hold me-cell" @click="openServerSettings">
            <Icon name="refresh" />
            <span>切换服务器</span>
            <em class="me-sub">{{ serverHost }}</em>
            <Icon name="chevR" class="go" />
          </button>
          <a v-else class="m-hold me-cell" :href="APK_URL" download="Reel.apk">
            <Icon name="iDownload" />
            <span>下载安卓 App</span>
            <Icon name="chevR" class="go" />
          </a>
        </div>

        <!-- 账号相关：管理入口、修改密码；退出登录单独放在最下面，点了先确认，避免误触 -->
        <template v-if="auth.loggedIn">
          <div class="me-list">
            <!--
              管理后台是独立页面（admin.html，桌面布局），新窗口打开，不打断手机端的浏览状态。
              桌面上标明「新标签页打开」，箭头换成外链图标（和顶栏头像菜单里的一样）
            -->
            <a v-if="auth.isAdmin" class="m-hold me-cell" href="./admin.html" target="_blank" rel="noopener">
              <Icon name="gear" />
              <span>管理后台</span>
              <em v-if="isDesktop" class="me-sub">桌面版 · 新标签页打开</em>
              <Icon :name="isDesktop ? 'external' : 'chevR'" class="go" />
            </a>
            <button v-if="auth.isAdmin" class="m-hold me-cell" @click="router.push('/admin/users')">
              <Icon name="iHelp" />
              <span>账号管理</span>
              <Icon name="chevR" class="go" />
            </button>
            <button class="m-hold me-cell" @click="openPwd">
              <Icon name="lock" />
              <span>修改密码</span>
              <Icon name="chevR" class="go" />
            </button>
          </div>
        </template>
        <!-- 服务器连不上时也能在本机退出登录（令牌只在本机清掉，见 auth.logout） -->
        <div v-if="auth.loggedIn || restoring" class="me-list">
          <button class="m-hold me-cell me-out" @click="askLogout = true">退出登录</button>
        </div>
      </div>
      <div class="pad-b" />
    </div>

    <ConfirmSheet
      v-model:open="askLogout"
      title="退出登录？"
      text="退出后需要重新输入账号和密码才能登录。"
      ok="退出登录"
      danger
      @confirm="signOut"
    />

    <!-- 关于 Reel：版本、服务器地址（components/me/AboutSheet.vue） -->
    <AboutSheet v-model:open="aboutOpen" />

    <!-- 外观主题：深色 / 浅色 / 跟随系统 -->
    <BottomSheet v-model:open="themeOpen" title="外观主题">
      <div class="opts theme-opts" role="radiogroup" aria-label="外观主题">
        <button
          v-for="o in THEME_OPTIONS"
          :key="o.value"
          type="button"
          role="radio"
          class="opt"
          :class="{ on: themeMode === o.value }"
          :aria-checked="themeMode === o.value"
          @click="pickTheme(o.value)"
        >
          {{ o.label }}
        </button>
      </div>
      <p class="theme-hint">支持在深色与浅色间随时切换，视频播放器与全屏大图保持暗色画面。</p>
    </BottomSheet>

    <!-- 改密码：独立的小弹层；每个框上面有常驻的标签，出错提示就在出错的框下面 -->
    <Teleport to="#app">
      <Transition name="sheet-mask">
        <div v-if="pwdOpen" class="mask" @click="pwdOpen = false" />
      </Transition>
      <Transition name="sheet">
        <div v-if="pwdOpen" ref="pwdSheet" class="sheet pwd" role="dialog" aria-modal="true" aria-labelledby="pwd-title" @keydown.esc="pwdOpen = false" @keydown="onPwdKey">
          <div class="grab" />
          <h4 id="pwd-title">修改密码</h4>
          <form class="pwd-form" novalidate @submit.prevent="submitPwd">
            <!-- 给浏览器的密码管理用：这是哪个账号的密码 -->
            <input type="text" name="username" autocomplete="username" :value="auth.user?.uid || ''" readonly hidden>
            <div v-for="(f, i) in PWD_FIELDS" :key="f.key" class="pf" :class="{ bad: errs[f.key] }">
              <label class="pf-lb" :for="`pwd-${f.key}`">{{ f.label }}</label>
              <div class="pf-box">
                <input
                  :id="`pwd-${f.key}`"
                  :ref="el => { inputs[f.key] = el }"
                  v-model="pwd[f.key]"
                  :type="shown[f.key] ? 'text' : 'password'"
                  :name="f.key === 'old' ? 'current-password' : `new-password-${i}`"
                  :autocomplete="f.autocomplete"
                  :placeholder="f.placeholder"
                  :enterkeyhint="f.enter"
                  autocapitalize="off"
                  spellcheck="false"
                  :disabled="changing"
                  :aria-invalid="!!errs[f.key]"
                  :aria-describedby="errs[f.key] ? `pwd-${f.key}-err` : undefined"
                  @input="onInput(f.key)"
                  @keydown.enter.prevent="onEnter(i)"
                >
                <button
                  type="button"
                  class="pf-eye"
                  :aria-pressed="shown[f.key]"
                  :aria-label="`${shown[f.key] ? '隐藏' : '显示'}${f.label}`"
                  @click="shown[f.key] = !shown[f.key]"
                >
                  {{ shown[f.key] ? '隐藏' : '显示' }}
                </button>
              </div>
              <p v-if="errs[f.key]" :id="`pwd-${f.key}-err`" class="pf-err" role="alert">{{ errs[f.key] }}</p>
            </div>
            <p v-if="formErr" class="pf-err form" role="alert">{{ formErr }}</p>
            <button class="pwd-btn m-press" type="submit" :disabled="changing">{{ changing ? '提交中…' : '确认修改' }}</button>
            <p class="pwd-hint">修改成功后，其他设备需要重新登录。</p>
          </form>
          <!-- 桌面对话框右上角的关闭按钮（放在最后：Tab 先到输入框；样式在 BottomSheet.vue） -->
          <button v-if="isDesktop" type="button" class="sheet-x" aria-label="关闭" title="关闭" @click="pwdOpen = false"><Icon name="close" /></button>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.me-top { display: flex; align-items: center; gap: 14px; padding: 22px 14px 0; }
.me-av { flex: none; width: 64px; height: 64px; border-radius: 50%; box-shadow: 0 0 0 2px var(--av-ring); filter: var(--media); }
.me-av.guest { display: grid; place-items: center; background: var(--field); box-shadow: none; }
.me-av.guest svg { width: 28px; height: 28px; color: var(--t2); }
.me-who { min-width: 0; }
.me-nm { overflow: hidden; font-size: 18px; font-weight: 700; line-height: 26px; text-overflow: ellipsis; white-space: nowrap; }
.me-id { display: flex; align-items: center; gap: 8px; color: var(--t2); font-size: 12px; line-height: 18px; }
.me-id em { height: 16px; padding: 0 6px; border-radius: 8px; background: var(--soft); font-size: 10.5px; font-style: normal; line-height: 16px; }
.me-id em.role { background: var(--accent); color: var(--on-accent); font-weight: 600; }
/* 按钮 30px 高：hit-44y 把能点的范围上下撑到 44px（外观不变） */
.me-login { position: relative; flex: none; height: 30px; margin-left: auto; padding: 0 16px; border-radius: 15px; background: var(--accent); color: var(--on-accent); font-size: 13px; font-weight: 700; }
/* 登录状态恢复中的「重试」：次要按钮（灰底白字），不和「登录」混 */
.me-login.soft { background: var(--chip); color: var(--t1); font-weight: 600; }

/* 每一格一样宽，格数跟着接口走 */
.me-stat { display: grid; grid-auto-columns: 1fr; grid-auto-flow: column; margin: 20px 14px 0; padding: 6px 0; border-radius: 12px; background: var(--panel); }
.me-stat > * { display: block; padding: 8px 0; text-align: center; cursor: pointer; transition: opacity var(--dur-2) var(--ease-out); }
/* 按下的那一帧就变（全局按压反馈 m-hold 加的 .m-pressed，至少留够按下的时长）；:active 在安卓上要等识别成点击才有 */
.me-stat > .m-pressed { opacity: .6; transition-duration: var(--dur-1); }
.me-stat b { display: block; font-size: 17px; font-weight: 700; line-height: 22px; font-variant-numeric: tabular-nums; }
.me-stat span { color: var(--t2); font-size: 12px; }
.me-stat :focus-visible { outline-offset: -2px; }

/*
 * 统计数字取不到时：统计下面一行小字 +「重试」（和出错页的重试按钮同一个样子）。
 * 上下各留 14px：按钮的点按范围（hit-44y，上下各撑 7px）正好撑到间距的一半，不压到统计格和下面的菜单
 */
.me-err { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 6px 12px; margin: 14px 14px 0; color: var(--t2); font-size: 12.5px; line-height: 18px; text-align: center; }
.me-retry { position: relative; flex: none; height: 30px; padding: 0 16px; border-radius: 15px; background: var(--chip); color: var(--t1); font-size: 13px; transition: opacity var(--dur-1) var(--ease-out); }
/* 重试中变灰：满 0.25 秒还没结果才变（自动重试很快失败时按钮不闪） */
.me-retry:disabled { opacity: .5; transition-delay: .25s; }

.me-list { margin: 14px 14px 0; border-radius: 12px; background: var(--panel); overflow: hidden; }
.me-cell { display: flex; align-items: center; gap: 12px; width: 100%; height: 50px; padding: 0 14px; border-bottom: 1px solid var(--line); font-size: 14px; text-align: left; transition: background-color var(--dur-2) var(--ease-out); }
.me-cell:last-child { border: 0; }
.me-cell > svg:first-child { width: 20px; height: 20px; color: var(--t2); }
.me-cell .go { width: 15px; height: 15px; margin-left: auto; color: var(--t-go); }
.me-cell.m-pressed { background: var(--chip); transition-duration: var(--dur-1); }
.me-cell .go { transition: transform var(--dur-2) var(--ease-out); }
.me-cell.m-pressed .go { transform: translateX(2px); }
.me-cell:focus-visible { outline-offset: -2px; }
.me-out { justify-content: center; color: var(--t2); }
.me-sub { overflow: hidden; min-width: 0; margin-left: auto; color: var(--t2); font-size: 12px; font-style: normal; text-overflow: ellipsis; white-space: nowrap; }
.me-sub + .go { flex: none; margin-left: 6px; }

/* ---- 改密码 ---- */
.pwd { padding-bottom: calc(22px + var(--safe-b)); }
.pwd-form { display: flex; flex-direction: column; gap: 12px; }
.pf-lb { display: block; margin-bottom: 6px; color: var(--t2); font-size: 12.5px; line-height: 18px; }
.pf-box { display: flex; align-items: center; height: 44px; border-radius: 10px; background: var(--field); transition: box-shadow var(--dur-2) var(--ease-out); }
.pf-box:focus-within { box-shadow: inset 0 0 0 1px var(--bdr-strong); }
.pf.bad .pf-box { box-shadow: inset 0 0 0 1px var(--danger-ring); }
.pf-box input { flex: 1; min-width: 0; height: 100%; padding: 0 0 0 14px; border: 0; background: none; color: var(--t1); font-size: 15px; }
.pf-box input::placeholder { color: var(--t-ph); }
.pf-box input:disabled { opacity: .6; }
.pf-eye { flex: none; height: 100%; padding: 0 14px; color: var(--t2); font-size: 13px; }
.pf-eye[aria-pressed="true"] { color: var(--t1); }
.pf-eye:focus-visible { outline-offset: -2px; }
/* 出错提示从上面轻轻落下 */
.pf-err { margin-top: 6px; color: var(--danger-err); font-size: 12.5px; line-height: 18px; animation: m-rise var(--dur-2) var(--ease-out); --rise: -4px; }
.pf-err.form { margin-top: 0; }
.pwd-btn { height: 44px; margin-top: 4px; border-radius: 10px; background: var(--accent); color: var(--on-accent); font-size: 15px; font-weight: 700; transition: opacity var(--dur-2) var(--ease-out); }
.pwd-btn:disabled { opacity: .55; }
.pwd-hint { color: var(--t2); font-size: 12px; line-height: 18px; text-align: center; }
.theme-opts { grid-template-columns: repeat(3, 1fr); }
.theme-hint { margin-top: 12px; color: var(--t2); font-size: 12px; line-height: 18px; }

/*
 * ---- 桌面布局（≥ 1024px）----
 * 居中的一栏（.desk-col，内容 720px）：上面是账号卡片（头像、名字、角色 + 三格统计，一张卡片），下面是菜单分组。
 * 能点的格子鼠标移上去底色亮一点；字号按桌面的字阶（名字 20px、正文 14px、说明 13px）。
 */
@media (min-width: 1024px) {
  .me-col { padding-top: 32px; padding-bottom: 32px; }
  .me-top { gap: 20px; padding: 28px 28px 24px; border-radius: 16px 16px 0 0; background: var(--panel); }
  .me-av { width: 72px; height: 72px; }
  .me-av.guest svg { width: 32px; height: 32px; }
  .me-av.ini { display: grid; place-items: center; background: var(--ctrl-hover); box-shadow: none; color: var(--t1); font-size: 28px; font-weight: 600; }
  .me-nm { font-size: 20px; font-weight: 600; line-height: 28px; }
  .me-id { margin-top: 2px; font-size: 13px; line-height: 20px; }
  .me-id em { height: 20px; padding: 0 8px; border-radius: 10px; font-size: 12px; line-height: 20px; }
  .me-login { height: 36px; padding: 0 24px; border-radius: 18px; font-size: 14px; }
  /* 卡片底色（--panel）上 --chip 几乎看不出来：次要按钮用亮一档的灰底（同确认对话框的「取消」） */
  .me-login.soft { background: var(--ctrl); }

  /* 统计三格接在账号卡片下面（同一张卡片，中间一道细线） */
  .me-stat { column-gap: 8px; margin: 0; padding: 12px; border-top: 1px solid var(--line); border-radius: 0 0 16px 16px; }
  .me-stat > * { padding: 12px 0; border-radius: 12px; }
  .me-stat b { font-size: 22px; font-weight: 600; line-height: 30px; }
  .me-stat span { font-size: 13px; line-height: 20px; }

  .me-list { margin: 16px 0 0; border-radius: 16px; }
  .me-cell { gap: 14px; height: 52px; padding: 0 20px; }
  .me-cell .go { width: 16px; height: 16px; }
  .me-sub { font-size: 13px; }
  .me-err { margin: 16px 0 0; font-size: 13px; line-height: 20px; }
  .me-retry { height: 32px; padding: 0 18px; border-radius: 16px; }

  /* 改密码对话框：底边距和其他对话框一致（手机上要让出底部安全区） */
  .pwd { padding-bottom: 24px; }
  .pf-lb { font-size: 13px; }
  .pf-err { font-size: 13px; }
  .pwd-hint { font-size: 13px; line-height: 20px; }
}
@media (min-width: 1024px) and (hover: hover) {
  .me-stat > *:hover { background: var(--panel-hover); }
  .me-stat > * { transition: opacity var(--dur-2) var(--ease-out), background-color var(--dur-2) var(--ease-out); }
  .me-cell:hover { background: var(--panel-hover); }
  .me-cell:hover .go { color: var(--t2); transform: translateX(2px); }
  .me-out:hover { color: var(--t1); }
  .me-login { transition: opacity var(--dur-2) var(--ease-out); }
  .me-login:hover { opacity: .88; }
  .me-login.soft { transition: background-color var(--dur-2) var(--ease-out); }
  .me-login.soft:hover { opacity: 1; background: var(--ctrl-hover); }
  .me-retry { transition: background-color var(--dur-2) var(--ease-out), opacity var(--dur-1) var(--ease-out); }
  .me-retry:not(:disabled):hover { background: var(--chip-hover); }
  .pf-eye { transition: color var(--dur-2) var(--ease-out); }
  .pf-eye:hover { color: var(--t1); }
  .pwd-btn:not(:disabled):hover { opacity: .88; }
}
</style>
