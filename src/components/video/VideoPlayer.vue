<script>
/*
 * 「下一个」时如果正在全屏，新的播放器挂上后接着全屏（旧播放器卸载时浏览器会退出全屏）。
 * 只认 10 秒内的标记，免得过一会儿打开别的视频时莫名其妙进了全屏。
 */
let carryFullscreenAt = 0
/*
 * 卸载后多久再释放 <video> 的地址：离开的页面还要放完转场（推入 / 返回里长的那个）。
 * 第一次挂上时读一次令牌就记住（读 CSS 变量要算样式，不在转场开始的那一刻读）；减少动态效果时没有转场，不用等。
 */
let releaseAfter = 0
/*
 * 桌面上调的音量（0–1，记在本机，换视频、下次打开都接着用）。只有桌面布局有音量条 / ↑↓ 调音量，
 * 手机上不读也不写（音量交给系统按键），这里读不到就是 1。
 */
const VOL_KEY = 'reel:volume'
let deskVolume = 1
try {
  const v = parseFloat(localStorage.getItem(VOL_KEY))
  if (Number.isFinite(v)) deskVolume = Math.max(0, Math.min(1, v))
} catch { /* 读不到就是 1 */ }
</script>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useAppStore } from '@/stores/app'
import { toast } from '@/composables/useToast'
import { useBackDismiss } from '@/composables/useBackDismiss'
import { formatClock } from '@/utils/format'
import { cssDuration, reducedMotion } from '@/utils/motion'
import { isDesktop } from '@/composables/useDesktop'
import Icon from '@/components/Icon.vue'
import Cover from '@/components/Cover.vue'
import BottomSheet from '@/components/BottomSheet.vue'
import RollNum from './RollNum.vue'
import { spinPhase } from './spin'
import { spaceToPlayer } from './mouseFocus'

/*
 * 播放页的播放器。
 * - video.src 有地址：用原生 <video> 播放（内网素材文件放好、数据库填了 playback_url 就会走这条）。
 * - video.src 为空：如实显示封面和「暂无视频源」，不假装在播（没有进度条、播放键、全屏这些控件），
 *   也不算播放、不记观看记录；「看相似推荐」让播放页滚到相似推荐。
 * - 播完：显示「重播 / 下一个」；开着自动连播时 5 秒倒计时后自动播下一个（可取消）。
 * - 手机横过来、正在播放时自动全屏，竖回去退出；浏览器不支持元素全屏时用页面内的「伪全屏」铺满屏幕。
 * 倍速、循环、自动连播是全局播放偏好（stores/app.js 的 playback，记在本机），与短视频页共用；
 * 倍速不是 1.0x 时控制栏上直接显示。started / progress 事件都带上自己的视频 id，父组件换视频时不会记错。
 *
 * 桌面布局（窗口 ≥ 1024px，用鼠标、键盘）另外有（手机上的触屏操作一点不变）：
 * - 鼠标移上去显示控制栏，不动 3 秒收起（鼠标停在控制栏上、开着设置时不收），收起时画面上不显示鼠标指针；移出画面就收起。
 * - 单击画面播放 / 暂停（暂停时中间的大播放键就是反馈），双击全屏（真全屏）。
 * - 键盘（焦点不在输入框、没开弹层）：空格 / K 播放暂停，← → 后退 / 前进 5 秒，J / L 10 秒，↑ ↓ 音量，M 静音，F 全屏，
 *   Esc 收起设置面板、取消播完后的自动连播倒计时；跳进度、调音量时画面中间偏上弹一个小标签。
 *   鼠标点过的按钮不留焦点（播放页根上的 useMouseFocusGuard，见 mouseFocus.js）：点了赞、全屏、静音以后按空格还是播放 / 暂停。
 *   控制栏按钮悬停时提示名字和快捷键（title），「播放设置」面板底下列出全部快捷键。
 * - 喇叭左边的音量条（鼠标移到喇叭上出现），进度条上指到哪显示那一刻的时间。
 * - 「播放设置」是控制栏上方的小面板（全屏时也能用），不是底部弹层。
 */
const props = defineProps({
  /** VideoDetail：{ id, src, cover, len, quality } */
  video: { type: Object, required: true },
  autoplay: { type: Boolean, default: true },
  /**
   * 先别开播（封面正从列表飞进来、播放器还藏着，见 components/motion/hero.js）：照常加载、缓冲好第一段，
   * 变回 false（落地露出来）的那一刻再自动播放——不会先出声音、也不会被看不见的那 0.3 秒吃掉开头
   */
  hold: { type: Boolean, default: false },
  /** 从第几秒开始（断点续播） */
  start: { type: Number, default: 0 },
  /** 播完后的下一个：{ video: { id, title, cover }, hint }，没有为 null */
  next: { type: Object, default: null },
  /**
   * 挂上时播放页的加载占位已经在转圈（接口慢）：开播还在等数据的话，转圈原地接上（不再等 0.25 秒、不淡入），
   * 不会消失一下又出现
   */
  spin: { type: Boolean, default: false },
  /** 桌面上的键盘快捷键生效（播放页换视频、旧播放器留着等新内容时关掉） */
  keys: { type: Boolean, default: true }
})
const emit = defineEmits({
  back: null,
  /** (id) 第一次真正开始播放（只有有片源的视频才会有） */
  started: null,
  /**
   * ({ id, sec, len, reason }) 看到第几秒：
   * reason 'tick' 播放中每隔几秒一次，'hide' 切到后台 / 关闭页面，'leave' 播放器卸载
   */
  progress: null,
  /** ({ auto }) 播下一个：auto 为 true 是倒计时到了 */
  next: null,
  /** 没有片源时点了「看相似推荐」 */
  related: null
})

const SPEEDS = ['0.5x', '0.75x', '1.0x', '1.25x', '1.5x', '2.0x']
/** 桌面：「播放设置」面板底下列出的键盘快捷键（处理在 onKey）。短视频页的 J / K 是上一条 / 下一条，这里是跳 10 秒 / 暂停 */
const KEYS = [
  { keys: ['空格', 'K'], label: '播放 / 暂停' },
  { keys: ['M'], label: '静音' },
  { keys: ['←', '→'], label: '后退 / 前进 5 秒' },
  { keys: ['F'], label: '全屏' },
  { keys: ['J', 'L'], label: '后退 / 前进 10 秒' },
  { keys: ['↑', '↓'], label: '音量' },
  { keys: ['双击画面'], label: '全屏', mouse: true }
]
const QUALITY = { sd: '标清', hd: '高清', fhd: '超清' }
/** 播完后自动播下一个前的倒计时（秒） */
const AUTO_NEXT_SEC = 5
/** 播放中每隔这么多秒往本机记一次进度 */
const TICK_SEC = 5
/** 没有片源时封面上那层遮罩的深浅（和下面 .nosrc .shade 的 rgba(0, 0, 0, .52) 一致，hero 返回时用） */
const NOSRC_DIM = 0.52

const store = useAppStore()
const box = ref(null)
const el = ref(null)
const seekEl = ref(null)

const hasSource = computed(() => !!props.video.src)
const playing = ref(false)
const duration = ref(props.video.len || 0)
const current = ref(Math.min(props.start, duration.value || props.start))
const muted = ref(false)
const waiting = ref(false)
/*
 * 缓冲转圈：在播却卡住满 0.25 秒才出现（开播、拖完进度这种一下就好的不闪）。等多久由计时器管，不用 CSS 的
 * animation-delay：「减少动态效果」时那个延迟会被清零，每次开播都会闪一下。短视频（ShortItem）同一个规矩
 */
const SPIN_MS = 250
const spinning = ref(false)
/** 转圈的样式：从占位接过来的不淡入；旋转的相位按时间对齐（和占位的转圈同一个角度，接上时不跳） */
const spinStyle = ref(null)
let spinTimer = 0
/* 占位的转圈只接开播时的这一次（真的播起来以后就按平常的规矩） */
let carrySpin = props.spin
const showSpin = carried => {
  if (spinning.value) return
  spinStyle.value = { animation: carried ? 'rot .8s linear infinite' : null, animationDelay: spinPhase() }
  spinning.value = true
}
function hideSpin() {
  clearTimeout(spinTimer)
  spinning.value = false
}
watch(() => waiting.value && playing.value, on => {
  if (!on) return hideSpin()
  clearTimeout(spinTimer)
  if (carrySpin) showSpin(true)
  else spinTimer = setTimeout(() => showSpin(false), SPIN_MS)
  carrySpin = false
})
const failed = ref(false)
/** 真全屏（Fullscreen API）/ 伪全屏（CSS 铺满屏幕，iOS 等不支持元素全屏时用） */
const fullscreen = ref(false)
const pseudoFs = ref(false)
const isFs = computed(() => fullscreen.value || pseudoFs.value)
const uiVisible = ref(true)
const sheetOpen = ref(false)
/** 桌面：控制栏上方的「播放设置」小面板（代替底部弹层） */
const popOpen = ref(false)
/** 手机真全屏时底部弹层看不到，设置按钮改成直接轮换倍速；桌面的小面板在全屏里照样能开 */
const cycleSpeed = computed(() => fullscreen.value && !isDesktop.value)
/** 桌面音量（0–1）；静音（muted）另算，取消静音回到这个音量 */
const volume = ref(deskVolume)
/** 喇叭图标：静音或者音量拉到 0 */
const silent = computed(() => muted.value || (isDesktop.value && volume.value === 0))
/** 播完了：显示「重播 / 下一个」 */
const ended = ref(false)
/** 自动播下一个的倒计时（秒），0 = 没在倒计时 */
const countdown = ref(0)
/** 「已从 x:xx 继续播放」提示 */
const resumeTip = ref(0)
const rate = computed(() => parseFloat(store.playback.speed) || 1)
const loop = computed(() => store.playback.loop)
/** 倍速不是 1.0x 时显示在设置按钮旁边，免得忘了自己调过 */
const rateLabel = computed(() => (store.playback.speed !== '1.0x' ? store.playback.speed : ''))
const qualityLabel = computed(() => QUALITY[props.video.quality] || '')
/** 进度百分比（0–100）：已播部分和圆点都用 transform 移动，播放中不触发重新排版 */
const pct = computed(() => (duration.value ? Math.min(100, (current.value / duration.value) * 100) : 0))
/** 正在拖进度条：线变粗、圆点变大 */
const seeking = ref(false)
const canPip = typeof document !== 'undefined' && (!!document.pictureInPictureEnabled ||
  (typeof HTMLVideoElement !== 'undefined' && 'webkitSetPresentationMode' in HTMLVideoElement.prototype))

/* 伪全屏和弹层一样跟随返回键：按返回先退出伪全屏 */
useBackDismiss(pseudoFs)

/* iOS Safari 只有挂了 touchstart 监听的区域才会出现 :active 按压效果 */
const noop = () => {}
/* ---------- 播放 / 暂停 ---------- */

let started = false

function markStarted() {
  if (started) return
  started = true
  emit('started', props.video.id)
}

/* 挂上时 hold 着的自动播放：等 hold 放开再播；用户在这之前自己点过播放 / 暂停就不再替他播 */
let autoplayHeld = false
/* 自动播放还没有结果（等着 hold 放开、或者 play() 还没回来）：先不显示大播放键，开播前不会闪一下「暂停着」的样子 */
const autoStarting = ref(props.autoplay && hasSource.value)
/*
 * 播着的时候又 hold 了（播放页里点相似推荐，缩略图正飞过来）：旧视频立刻停下，不会在换过去之前接着出声。
 * 不是 immediate：一挂上就 hold 着的新播放器不受影响（照常等 hold 放开再播）
 */
watch(() => props.hold, h => {
  if (h) {
    el.value?.pause()
    return
  }
  if (!autoplayHeld) return
  autoplayHeld = false
  play()
})

async function play() {
  autoplayHeld = false
  try {
    await startPlayback()
  } finally {
    autoStarting.value = false
    // 没播起来（被浏览器拦下）：占位接过来的转圈收起
    if (!playing.value) hideSpin()
  }
}

async function startPlayback() {
  const v = el.value
  if (!hasSource.value || !v) return
  clearEnd()
  if (duration.value && current.value >= duration.value) seekTo(0)
  // 上次加载失败：重新拉一次源（再失败会再次触发 onError 提示）
  if (v.error) {
    failed.value = false
    v.load()
  }
  v.playbackRate = rate.value
  try {
    await v.play()
    markStarted()
  } catch (e) {
    // 浏览器不允许有声自动播放：退成静音播放，并告诉用户怎么开声音
    if (e && e.name === 'NotAllowedError' && !v.muted) {
      muted.value = true
      v.muted = true
      try {
        await v.play()
        markStarted()
        toast('已静音播放，点右下角喇叭开启声音')
      } catch { /* 仍然被拦截：保持暂停，等用户点播放 */ }
    }
  }
}

const pause = () => el.value?.pause()
const toggle = () => (playing.value ? pause() : play())

function seekTo(t) {
  t = Math.max(0, Math.min(duration.value || 0, t))
  current.value = t
  if (el.value) el.value.currentTime = t
}

/* ---------- 播完：重播 / 下一个 ---------- */

let cdTimer = 0
/* 点了「下一个」以后，万一没换成视频，到点收起停住的倒计时（见 goNext） */
let nextTimer = 0
/** 用户点了「取消」：这次播完不再自动播 */
let cdCancelled = false

function onEnded() {
  if (loop.value) {
    seekTo(0)
    play()
    return
  }
  playing.value = false
  uiVisible.value = true
  ended.value = true
  cdCancelled = false
  // 桌面上按 → 跳到了结尾：跳进度的小标签马上收起，不压在结束画面的标题上
  clearTimeout(flashTimer)
  kflash.value = null
  seekSum = 0
  maybeCountdown()
}
function maybeCountdown() {
  if (!ended.value || countdown.value || cdCancelled || !props.next || !store.playback.autoNext) return
  countdown.value = AUTO_NEXT_SEC
  cdTimer = setInterval(() => {
    // 切到后台、开着设置面板时先停住，回来接着数
    if (document.hidden || sheetOpen.value || popOpen.value) return
    // 数到「1 秒」那一格走满就播（不先变成 0：结束画面停在这一刻等新视频换上来，见 goNext）
    if (countdown.value <= 1) goNext(true)
    else countdown.value--
  }, 1000)
}
function stopCountdown() {
  clearInterval(cdTimer)
  cdTimer = 0
  clearTimeout(nextTimer)
  countdown.value = 0
}

/*
 * 倒计时的圆环：每过一秒往前走一格（1 秒匀速过渡），和数字同步；
 * 倒计时停住时（切后台、开着设置面板）圆环也停在这一秒的末尾，回来接着走。
 * 刚开始时先画出空环，下一帧再走第一格，否则第一格没有过渡。
 */
const ringStep = ref(0)
let ringRaf = 0
watch(countdown, n => {
  cancelAnimationFrame(ringRaf)
  if (!n) {
    ringStep.value = 0
    return
  }
  const step = AUTO_NEXT_SEC - n + 1
  if (n < AUTO_NEXT_SEC) {
    ringStep.value = step
    return
  }
  ringStep.value = 0
  ringRaf = requestAnimationFrame(() => {
    ringRaf = requestAnimationFrame(() => { if (countdown.value === n) ringStep.value = step })
  })
})
/** 圆环周长（r = 16），用来算描边的偏移 */
const RING_C = 2 * Math.PI * 16
const ringOffset = computed(() => RING_C * (1 - ringStep.value / AUTO_NEXT_SEC))
function cancelCountdown() {
  cdCancelled = true
  stopCountdown()
}
function clearEnd() {
  stopCountdown()
  ended.value = false
}
function replay() {
  clearEnd()
  seekTo(0)
  play()
}
function goNext(auto = false) {
  if (!props.next) {
    stopCountdown()
    return
  }
  /*
   * 结束画面原样停在这一刻（倒计时不清零、不变回「播放下一个」）：播放页换视频时旧播放器会留到新内容回来，
   * 这期间画面不会先变一下。万一没换成（跳转失败），过一会儿再收起倒计时。
   */
  clearInterval(cdTimer)
  cdTimer = 0
  clearTimeout(nextTimer)
  nextTimer = setTimeout(stopCountdown, 1500)
  if (isFs.value) carryFullscreenAt = Date.now()
  emit('next', { auto })
}
/* 相似推荐比视频晚到，或者用户换了一批：播完的画面上跟着更新，必要时开始倒计时 */
watch(() => props.next, maybeCountdown)

/* ---------- 原生 <video> 事件（从事件对象取元素：卸载过程中模板 ref 可能已经清空） ---------- */

let startApplied = false
function onMeta(e) {
  const d = e.target.duration
  if (Number.isFinite(d) && d > 0) duration.value = d
  if (!startApplied && props.start > 0 && e.type === 'loadedmetadata') {
    startApplied = true
    const at = Math.min(props.start, duration.value)
    e.target.currentTime = at
    showResumeTip(at)
  }
}
let lastTick = 0
function onTime(e) {
  if (seeking.value) return
  current.value = e.target.currentTime
  if (playing.value && Math.abs(current.value - lastTick) >= TICK_SEC) {
    lastTick = current.value
    report('tick')
  }
}
function onPlay() {
  playing.value = true
  clearEnd()
}

/* 封面层：视频的第一帧真的送上屏幕了再淡出（有 requestVideoFrameCallback 就等它，另外最多等 250ms） */
const posterOn = ref(true)
let posterTimer = 0
function hidePoster(e) {
  if (!posterOn.value) return
  const v = e?.target
  const off = () => {
    clearTimeout(posterTimer)
    posterOn.value = false
  }
  if (v?.requestVideoFrameCallback) v.requestVideoFrameCallback(off)
  else requestAnimationFrame(off)
  clearTimeout(posterTimer)
  posterTimer = setTimeout(off, 250)
}
function onPlaying(e) {
  waiting.value = false
  carrySpin = false
  hideSpin()
  hidePoster(e)
}
function onPause() {
  playing.value = false
  hideSpin()
}
function onError(e) {
  waiting.value = false
  playing.value = false
  hideSpin()
  failed.value = true
  // 给用户看的只说结果；具体原因（地址、错误码）写到控制台，方便管理员排查
  const err = e.target.error
  console.warn('[player] 视频加载失败', props.video.src, err ? `code=${err.code} ${err.message || ''}` : '')
  toast('视频暂时无法播放，请稍后再试')
}

watch(rate, r => { if (el.value) el.value.playbackRate = r })

/* ---------- 续播提示 ---------- */

let tipTimer = 0
function showResumeTip(sec) {
  if (sec < 1) return
  resumeTip.value = sec
  clearTimeout(tipTimer)
  tipTimer = setTimeout(() => { resumeTip.value = 0 }, 5000)
}
function restart() {
  resumeTip.value = 0
  seekTo(0)
  if (!playing.value) play()
}

/* ---------- 进度上报（父组件记本机 / 服务端） ---------- */

function report(reason) {
  // 没真正播起来（没片源、自动播放被拦着没点）就不记：免得没看过的视频跑进观看记录
  if (!hasSource.value || !started) return
  emit('progress', { id: props.video.id, sec: current.value, len: duration.value, reason })
}

/* ---------- 控制栏自动隐藏 ---------- */

let hideTimer = 0
/*
 * 键盘焦点在播放器里时不自动收起，否则 Tab 过去的按钮是看不见的。
 * :focus-visible 要 Safari 15.4：更老的 Safari 里 querySelector / matches 认不出它会直接抛 SyntaxError
 * （控制栏就再也收不起来），抛错时当成「不是键盘焦点」
 */
const isFocusVisible = el => { try { return !!el?.matches(':focus-visible') } catch { return false } }
const keyboardInside = () => { try { return !!box.value?.querySelector(':focus-visible') } catch { return false } }
/* 桌面：鼠标停在控制栏上（overBar）、开着设置面板、正在拖音量条时也不收（手机上这几个一直是 false） */
let overBar = false
const holdUi = () => overBar || popOpen.value || volDrag.value
function showUi() {
  uiVisible.value = true
  clearTimeout(hideTimer)
  if (playing.value) hideTimer = setTimeout(() => { if (!keyboardInside() && !holdUi()) uiVisible.value = false }, 3000)
}
watch(playing, showUi)
/* 点画面：控制栏显示时收起，隐藏时唤出（播放 / 暂停用中间和左下角的按钮）；桌面上用鼠标点是播放 / 暂停（见 onDeskClick） */
function onSurfaceTap() {
  if (!hasSource.value) return
  if (mouseNow()) return onDeskClick()
  if (uiVisible.value && playing.value) {
    clearTimeout(hideTimer)
    uiVisible.value = false
  } else showUi()
}
function onFocusIn(e) {
  if (isFocusVisible(e.target)) showUi()
}

/* ---------- 进度条：拖动 + 键盘（可点区域比看到的线高，见 .seek::before） ---------- */

function ratioAt(e) {
  const r = seekEl.value.getBoundingClientRect()
  return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
}
function startSeek(e) {
  if (!duration.value) return
  seeking.value = true
  seekEl.value.setPointerCapture(e.pointerId)
  current.value = ratioAt(e) * duration.value
  clearTimeout(hideTimer)
}
function moveSeek(e) {
  if (seeking.value) current.value = ratioAt(e) * duration.value
  hoverSeek(e)
}
function endSeek(e) {
  if (!seeking.value) return
  seeking.value = false
  seekTo(ratioAt(e) * duration.value)
  showUi()
}
function onSeekKey(e) {
  const step = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5, PageUp: 30, PageDown: -30 }[e.key]
  let t
  if (step != null) t = current.value + step
  else if (e.key === 'Home') t = 0
  else if (e.key === 'End') t = duration.value
  else return
  e.preventDefault()
  seekTo(t)
  showUi()
}

/* ---------- 桌面：鼠标（只认真的鼠标：平板横屏也是桌面布局，手指点画面照旧是收起 / 唤出控制栏） ---------- */

/** 最近一次按下的是不是鼠标（pointerdown 记下；click 事件本身在老 Safari 上不带 pointerType） */
let pointerKind = ''
const mouseNow = () => isDesktop.value && pointerKind === 'mouse'
function onPointerDown(e) {
  pointerKind = e.pointerType || ''
  popEatClick = false
  // 设置面板开着时点了它外面（画面、控制栏的其他按钮）：先收起面板；点的是画面的话这一下不再算播放 / 暂停
  if (popOpen.value && !popEl.value?.contains(e.target) && !setBtn.value?.contains(e.target)) {
    closePop(false)
    if (!e.target.closest?.('.bar, .top')) popEatClick = true
  }
}
let popEatClick = false
/* 单击画面：播放 / 暂停（暂停时中间的大播放键出现、开播时它散开，就是这一下的反馈） */
function onDeskClick() {
  if (popEatClick) {
    popEatClick = false
    return
  }
  if (ended.value) return
  toggle()
  showUi()
}
/*
 * 双击画面：全屏 / 退出全屏（两下单击已经把播放状态切回原样了）。
 * 暂停时正中的大播放键也算画面：第一下开播、它开始散开，第二下还落在它身上（播放不变），照样进全屏
 */
function onDblClick(e) {
  if (!mouseNow() || !hasSource.value || e.target.closest?.('.bar, .top, .end, .resume, .pop, button:not(.big-play)')) return
  toggleFullscreen()
}
/* 鼠标在画面上动：显示控制栏（不动 3 秒收起）；移出画面：在播就马上收起 */
function onPointerMove(e) {
  if (e.pointerType === 'mouse' && isDesktop.value) showUi()
}
function onPointerLeave(e) {
  if (e.pointerType !== 'mouse' || !isDesktop.value) return
  overBar = false
  if (!playing.value || keyboardInside() || holdUi() || seeking.value) return
  clearTimeout(hideTimer)
  uiVisible.value = false
}
function onBarEnter(e) {
  if (e.pointerType === 'mouse') overBar = true
}
function onBarLeave(e) {
  if (e.pointerType !== 'mouse') return
  overBar = false
  showUi()
}

/* 进度条：鼠标指到哪，上面显示那一刻的时间（拖动时就是拖到的位置），线上浅一点的一截标出指到的位置 */
const hoverT = ref(-1)
const tipX = ref(0)
const TIP_HALF = 26
function hoverSeek(e) {
  if (e.pointerType !== 'mouse' || !isDesktop.value || !duration.value || !seekEl.value) return
  const r = seekEl.value.getBoundingClientRect()
  const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
  hoverT.value = p * duration.value
  // 标签不出进度条两头
  tipX.value = Math.max(TIP_HALF - 8, Math.min(r.width - TIP_HALF + 8, p * r.width))
}
const hoverPct = computed(() => (duration.value && hoverT.value >= 0 ? Math.min(100, (hoverT.value / duration.value) * 100) : 0))

/* ---------- 桌面：音量（喇叭左边的音量条；↑ ↓ 键） ---------- */

const volEl = ref(null)
const volDrag = ref(false)
/** 音量条上显示的（静音时是 0） */
const volPct = computed(() => (muted.value ? 0 : Math.round(volume.value * 100)))
let volSave = 0
function setVolume(v) {
  v = Math.round(Math.max(0, Math.min(1, v)) * 100) / 100
  volume.value = v
  if (el.value) el.value.volume = v
  // 往上调就是要声音：静音着的顺便打开
  if (v > 0 && muted.value) {
    muted.value = false
    if (el.value) el.value.muted = false
  }
  deskVolume = v
  clearTimeout(volSave)
  volSave = setTimeout(() => {
    try { localStorage.setItem(VOL_KEY, String(v)) } catch { /* 存不了就只在这次打开里有效 */ }
  }, 300)
}
function volAt(e) {
  const r = volEl.value.getBoundingClientRect()
  // 两头各留 8px 的内边距（圆点的位置），见 .vol
  return (e.clientX - r.left - 8) / Math.max(1, r.width - 16)
}
function startVol(e) {
  volDrag.value = true
  volEl.value.setPointerCapture(e.pointerId)
  setVolume(volAt(e))
}
function moveVol(e) {
  if (volDrag.value) setVolume(volAt(e))
}
function endVol() {
  if (!volDrag.value) return
  volDrag.value = false
  showUi()
}
function onVolKey(e) {
  const step = { ArrowRight: 0.05, ArrowUp: 0.05, ArrowLeft: -0.05, ArrowDown: -0.05, PageUp: 0.2, PageDown: -0.2 }[e.key]
  let v
  if (step != null) v = (muted.value ? 0 : volume.value) + step
  else if (e.key === 'Home') v = 0
  else if (e.key === 'End') v = 1
  else return
  e.preventDefault()
  setVolume(v)
  showUi()
}

/* ---------- 桌面：键盘快捷键（焦点不在输入框、没开弹层、不在导航的下拉菜单里） ---------- */

const isTyping = t => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
const SEEK_KEYS = { ArrowLeft: -5, ArrowRight: 5, j: -10, J: -10, l: 10, L: 10 }
function onKey(e) {
  if (!isDesktop.value || !props.keys || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
  const t = e.target instanceof Element ? e.target : null
  if (isTyping(t) || document.querySelector('[aria-modal="true"]') || t?.closest('[role="menu"], [role="listbox"]')) return
  const k = e.key
  if (k === 'Escape') {
    if (popOpen.value) {
      closePop(true)
      e.preventDefault()
      return
    }
    // 播完后正在倒计时自动播下一个：Esc 取消（和点「取消」一样）
    if (ended.value && countdown.value) {
      cancelCountdown()
      e.preventDefault()
      return
    }
    // 伪全屏（浏览器不给真全屏时）：Esc 退出；真全屏由浏览器自己的 Esc 退出
    if (pseudoFs.value) {
      exitFullscreen()
      e.preventDefault()
    }
    return
  }
  if (!hasSource.value) return
  if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
    // 键盘走过来的按钮：空格按它；鼠标点过、焦点还留着的（顶栏的 ☰ 等）：焦点还回去，照样播放 / 暂停（mouseFocus.js）
    if (k !== 'k' && k !== 'K' && !spaceToPlayer(t)) return
    if (!e.repeat) toggle()
  } else if (k in SEEK_KEYS) {
    // 焦点在进度条 / 音量条上：方向键归它们自己
    if (k.startsWith('Arrow') && t?.closest('[role="slider"]')) return
    seekBy(SEEK_KEYS[k])
  } else if (k === 'ArrowUp' || k === 'ArrowDown') {
    if (t?.closest('[role="slider"]')) return
    setVolume((muted.value ? 0 : volume.value) + (k === 'ArrowUp' ? 0.05 : -0.05))
    flashVolume()
  } else if (k === 'm' || k === 'M') {
    if (e.repeat) return
    toggleMute()
    flashVolume()
  } else if (k === 'f' || k === 'F') {
    if (!e.repeat) toggleFullscreen()
  } else return
  e.preventDefault()
  showUi()
}
function seekBy(d) {
  if (!duration.value || (ended.value && d > 0)) return
  // 播完以后往回跳：收起结束画面（停在那儿，按空格接着播）
  if (ended.value) clearEnd()
  seekTo(current.value + d)
  flashSeek(d)
}

/* 跳进度、调音量时的小标签：画面中间偏上（不压住暂停时的大播放键），连着按就接着显示、跳的秒数累加 */
const FLASH_MS = 700
const kflash = ref(null)
let flashTimer = 0
let seekSum = 0
let seekAt = 0
function flashKey(icon, text, back = false) {
  kflash.value = { icon, text, back }
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => { kflash.value = null }, FLASH_MS)
}
function flashSeek(d) {
  const now = performance.now()
  seekSum = kflash.value && now - seekAt < FLASH_MS && Math.sign(seekSum) === Math.sign(d) ? seekSum + d : d
  seekAt = now
  flashKey('ffwd', `${Math.abs(seekSum)} 秒`, seekSum < 0)
}
function flashVolume() {
  seekSum = 0
  flashKey(silent.value ? 'mute' : 'vol', silent.value ? '静音' : `${volPct.value}%`)
}

/* ---------- 桌面：「播放设置」小面板（控制栏上方；点外面、Esc、再点设置键收起） ---------- */

const popEl = ref(null)
const setBtn = ref(null)
/** byKey：用键盘（回车 / 空格）按的设置键 */
function togglePop(byKey = false) {
  if (popOpen.value) closePop(true)
  else {
    popOpen.value = true
    showUi()
    document.addEventListener('pointerdown', onDocDown, true)
    // 用键盘打开的：焦点进面板（选中的倍速），不用先 Tab 过控制栏上的其他按钮；用鼠标打开的焦点不动
    if (byKey) {
      nextTick(() => {
        const p = popEl.value
        ;(p?.querySelector('.opt.on') || p?.querySelector('button'))?.focus({ preventScroll: true })
      })
    }
  }
}
/** refocus：键盘 / 设置键收起时焦点回到设置键（点了别处收起时不抢焦点） */
function closePop(refocus) {
  if (!popOpen.value) return
  popOpen.value = false
  document.removeEventListener('pointerdown', onDocDown, true)
  if (refocus && popEl.value?.contains(document.activeElement)) setBtn.value?.focus({ preventScroll: true })
  showUi()
}
/* 点在播放器外面：收起（播放器里面的由 onPointerDown 管） */
function onDocDown(e) {
  if (!box.value?.contains(e.target)) closePop(false)
}
/*
 * 窗口拉窄到手机布局（< 1024px）：桌面才有的面板、小标签、进度条上的悬停位置、拖音量都收掉
 * （它们的样式只在桌面布局里，留着会在手机布局上露出没有样式的残片）
 */
watch(isDesktop, d => {
  if (d) return
  closePop(false)
  clearTimeout(flashTimer)
  kflash.value = null
  seekSum = 0
  hoverT.value = -1
  volDrag.value = false
})

/* ---------- 设置 / 循环 / 静音 ---------- */

function openSettings(e) {
  // 桌面：控制栏上方的小面板，再点一下收起。键盘按下按钮产生的 click 没有点击次数（detail 为 0），鼠标点的至少是 1
  if (isDesktop.value) {
    togglePop(e?.detail === 0)
    return
  }
  // 真全屏时底部弹层不在全屏元素里看不到，直接轮换倍速（按钮上显示当前倍速）
  if (cycleSpeed.value) {
    const next = SPEEDS[(SPEEDS.indexOf(store.playback.speed) + 1) % SPEEDS.length]
    setSpeed(next)
    return
  }
  sheetOpen.value = true
}
function setSpeed(s) {
  store.playback.speed = s
  // 桌面的小面板开着、选中的那一格就是反馈：不再弹提示，面板也不收（接着能改循环、连播）
  if (popOpen.value) return
  toast(`已切换为 ${s} 倍速`)
  flashChip(`${s} 倍速`)
  sheetOpen.value = false
}
function toggleLoop() {
  store.playback.loop = !store.playback.loop
  // 桌面的设置面板开着：开关本身就是反馈
  if (popOpen.value) return
  toast(store.playback.loop ? '已开启循环播放' : '已关闭循环播放')
  flashChip(store.playback.loop ? '循环播放 开' : '循环播放 关')
}

/* 全屏时提示条（toast）在全屏元素外面看不见：在画面上方弹一个小标签，说一下改成了什么 */
const chip = ref(null)
let chipTimer = 0
const CHIP_MS = 1200
function flashChip(text) {
  if (!isFs.value) return
  chip.value = { text, key: (chip.value?.key || 0) + 1 }
  clearTimeout(chipTimer)
  chipTimer = setTimeout(() => { chip.value = null }, CHIP_MS)
}
function toggleAutoNext() {
  store.playback.autoNext = !store.playback.autoNext
  if (store.playback.autoNext) {
    cdCancelled = false
    maybeCountdown()
  } else stopCountdown()
}
function toggleMute() {
  muted.value = !muted.value
  if (el.value) el.value.muted = muted.value
  // 桌面：音量拉到 0 以后取消静音，回到一半音量（不然点了喇叭还是没声音）
  if (!muted.value && volume.value === 0) setVolume(0.5)
}

/* ---------- 小窗 ---------- */

async function togglePip() {
  const v = el.value
  if (!v) return
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture()
    else if (document.pictureInPictureEnabled && v.requestPictureInPicture) await v.requestPictureInPicture()
    else if (v.webkitSetPresentationMode) {
      v.webkitSetPresentationMode(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture')
    } else toast('当前视频不支持小窗播放')
  } catch {
    toast('小窗播放启动失败')
  }
}

/* ---------- 全屏 ---------- */

const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null
const isLandscape = () => {
  const type = screen.orientation?.type
  if (type) return type.startsWith('landscape')
  if (typeof window.orientation === 'number') return Math.abs(window.orientation) === 90
  return window.matchMedia('(orientation: landscape)').matches
}

/* 横屏视频全屏时把屏幕转成横的；竖的视频、不支持锁定（iOS、桌面）就算了 */
function lockLandscape() {
  const v = el.value
  if (v && v.videoWidth && v.videoWidth < v.videoHeight) return
  screen.orientation?.lock?.('landscape').catch(() => {})
}

/**
 * 进入全屏。必须同步调用 requestFullscreen：转屏事件和点击给的「允许全屏」只在当下有效。
 * lock：按钮进入时锁成横屏；转屏进入时不锁，否则竖回来时检测不到，没法自动退出。
 * native：用户点了按钮时，iOS 可以退而用 <video> 自己的全屏。
 * 都不行（或者被浏览器拒绝）就用伪全屏。
 */
function enterFullscreen({ lock = false, native = false } = {}) {
  const target = box.value
  if (!target) return
  const req = target.requestFullscreen || target.webkitRequestFullscreen
  if (req) {
    let p
    try {
      p = req.call(target)
    } catch (e) {
      p = Promise.reject(e)
    }
    Promise.resolve(p).then(() => { if (lock) lockLandscape() }, () => { pseudoFs.value = true })
    return
  }
  if (native && el.value?.webkitEnterFullscreen) {
    try {
      el.value.webkitEnterFullscreen() // iOS Safari 只支持 <video> 自己全屏
      return
    } catch { /* 退成伪全屏 */ }
  }
  pseudoFs.value = true
}
function exitFullscreen() {
  if (fsElement() === box.value) (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)
  pseudoFs.value = false
}
function toggleFullscreen() {
  if (isFs.value) exitFullscreen()
  else enterFullscreen({ lock: true, native: true })
}
function onFullscreenChange() {
  fullscreen.value = fsElement() === box.value
  if (!fullscreen.value) screen.orientation?.unlock?.()
}

/* 手机横过来、正在播放（有片源）：自动全屏；竖回去：退出全屏 */
function onOrientation() {
  if (isLandscape()) {
    if (hasSource.value && playing.value && !isFs.value && !document.hidden && !sheetOpen.value) enterFullscreen()
  } else if (isFs.value) exitFullscreen()
}

/* ---------- 切后台 / 关页面：上报进度 ---------- */

function onVisibility() {
  if (document.hidden) report('hide')
}
const onPageHide = () => report('hide')

const orientationTarget = typeof screen !== 'undefined' && screen.orientation?.addEventListener ? screen.orientation : null

onMounted(() => {
  document.addEventListener('fullscreenchange', onFullscreenChange)
  document.addEventListener('webkitfullscreenchange', onFullscreenChange)
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', onPageHide)
  if (orientationTarget) orientationTarget.addEventListener('change', onOrientation)
  else window.addEventListener('orientationchange', onOrientation)
  document.addEventListener('keydown', onKey)
  // 桌面上调过的音量（手机上不动，音量交给系统按键）：短视频页的音量条也记在 reel:volume 里，按最新记下的来
  if (isDesktop.value) {
    try {
      const v = parseFloat(localStorage.getItem(VOL_KEY))
      if (Number.isFinite(v)) volume.value = deskVolume = Math.max(0, Math.min(1, v))
    } catch { /* 读不到就用这次打开时读到的 */ }
  }
  if (isDesktop.value && el.value && volume.value !== 1) el.value.volume = volume.value
  if (!releaseAfter && !reducedMotion()) releaseAfter = Math.max(cssDuration('--dur-push', 440), cssDuration('--dur-pop', 380)) + 60
  const carry = Date.now() - carryFullscreenAt < 10000
  carryFullscreenAt = 0
  if (!hasSource.value) return
  if (carry) enterFullscreen()
  if (!props.autoplay) return
  // 播放器还藏着（封面在飞）：先缓冲，露出来再播
  if (props.hold) autoplayHeld = true
  else {
    // 占位正在转圈：开播等数据的这一段转圈原地接上（不空一帧）；数据已经够了的话马上就会 playing 收起
    if (carrySpin) showSpin(true)
    play()
  }
})

/*
 * 共享元素过渡（返回时播放器缩回列表里的卡片，components/motion/hero.js）要的东西：
 * 外框、<video>，以及画面上此刻是视频画面（播过、或者拖过进度）而不是封面 / 黑屏。
 */
defineExpose({
  /** 暂停（播放页换视频、旧播放器还留着等新内容时） */
  pause,
  heroSource: () => {
    const v = el.value
    const showsVideo = !!v && hasSource.value && !posterOn.value && v.readyState >= 2
    // 没有片源时封面上压着 .nosrc .shade（rgba(0,0,0,.52)）
    return { el: box.value, video: v || null, showsVideo, dim: hasSource.value ? 0 : NOSRC_DIM }
  }
})

onBeforeUnmount(() => {
  report('leave')
  stopCountdown()
  cancelAnimationFrame(ringRaf)
  clearTimeout(hideTimer)
  clearTimeout(tipTimer)
  clearTimeout(chipTimer)
  clearTimeout(posterTimer)
  clearTimeout(spinTimer)
  clearTimeout(flashTimer)
  document.removeEventListener('keydown', onKey)
  document.removeEventListener('pointerdown', onDocDown, true)
  // 音量还没来得及记下（拖完马上换了页面）：现在记
  if (volSave) {
    clearTimeout(volSave)
    try { localStorage.setItem(VOL_KEY, String(volume.value)) } catch { /* 存不了就算了 */ }
  }
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  document.removeEventListener('webkitfullscreenchange', onFullscreenChange)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('pagehide', onPageHide)
  if (orientationTarget) orientationTarget.removeEventListener('change', onOrientation)
  else window.removeEventListener('orientationchange', onOrientation)
  if (fsElement() === box.value) {
    (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)
    screen.orientation?.unlock?.()
  }
  // 真正停掉原生视频：退出小窗、暂停、释放地址，否则离开页面后还会在后台播放 / 下载
  const v = el.value
  if (v) {
    if (document.pictureInPictureElement === v) document.exitPictureInPicture().catch(() => {})
    v.pause()
    // 释放地址推迟到页面转场放完：离开的页面滑走时还是暂停的这一帧，不会先变成黑块；已经暂停，不会出声也不会在后台播
    setTimeout(() => {
      v.removeAttribute('src')
      v.load()
    }, reducedMotion() ? 0 : releaseAfter || 500)
  }
})
</script>

<template>
  <div
    ref="box"
    class="player"
    :class="{ 'ui-on': uiVisible || !playing, fs: isFs, pseudo: pseudoFs, nosrc: !hasSource, ended, seeking }"
    @click="onSurfaceTap"
    @dblclick="onDblClick"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerleave="onPointerLeave"
    @focusin="onFocusIn"
    @touchstart.passive="noop"
  >
    <video
      v-if="hasSource"
      ref="el"
      class="media"
      :src="video.src"
      playsinline
      webkit-playsinline
      :preload="hold ? 'auto' : 'metadata'"
      :muted="muted"
      :loop="loop"
      @loadedmetadata="onMeta"
      @durationchange="onMeta"
      @timeupdate="onTime"
      @loadeddata="failed = false"
      @play="onPlay"
      @pause="onPause"
      @ended="onEnded"
      @waiting="waiting = true"
      @playing="onPlaying"
      @seeked="hidePoster"
      @error="onError"
    />
    <!--
      封面：开播（或跳到续播的位置）以前盖在画面上，和列表里的封面一样铺满（原生 poster 是 contain，会留黑边，封面加载失败时是黑的），
      视频真正出画面以后淡出。从列表飞进来的封面（hero.js）落地时和它一模一样。
    -->
    <Cover v-if="hasSource" class="media poster-l" :class="{ off: !posterOn }" v-bind="video.cover || {}" eager />
    <Cover v-else class="media poster" v-bind="video.cover" eager />

    <div class="shade" />

    <div class="top">
      <button type="button" class="back hit-44" aria-label="返回" :title="isDesktop ? '返回' : undefined" @click.stop="emit('back')"><Icon name="chevL" /></button>
      <!-- 清晰度只是说明（片源只有这一种），纯文字，不做成像按钮的胶囊 -->
      <span v-if="qualityLabel && hasSource" class="badge">{{ qualityLabel }}</span>
    </div>

    <!-- 没有片源：如实说明，不显示播放控件 -->
    <div v-if="!hasSource" class="nosrc-msg" role="status">
      <b>暂无视频源</b>
      <span>这个视频还没有上传片源<template v-if="video.len > 0"> · 时长 {{ formatClock(video.len) }}</template></span>
      <button type="button" class="ns-btn" @click.stop="emit('related')">看相似推荐</button>
    </div>

    <template v-else>
      <!-- 暂停时播放键从略大轻轻落到位；开始播放时放大淡出 -->
      <Transition name="bp">
        <button
          v-show="!playing && !ended && !autoStarting"
          type="button"
          class="big-play"
          :aria-label="failed ? '重新加载' : '播放'"
          :title="isDesktop ? (failed ? '重新加载' : '播放（空格）') : undefined"
          @click.stop="play"
        >
          <Icon :name="failed ? 'refresh' : 'play'" :class="{ retry: failed }" />
        </button>
      </Transition>
      <span v-if="failed && !playing" class="fail-tip" role="status">视频暂时无法播放，点击重试</span>
      <!-- 全屏时改倍速 / 循环：画面上方弹一个小标签（提示条在全屏里看不见） -->
      <Transition name="chip">
        <span v-if="chip" :key="chip.key" class="chip-tip" role="status">{{ chip.text }}</span>
      </Transition>
      <div v-if="spinning" class="spinner" :style="spinStyle" aria-hidden="true" />
      <!-- 桌面：键盘跳进度、调音量时的小标签 -->
      <Transition name="kf">
        <div v-if="kflash" class="kflash" role="status"><Icon :name="kflash.icon" :class="{ back: kflash.back }" />{{ kflash.text }}</div>
      </Transition>

      <!-- 续播提示：从上次的位置接着播，可以一键从头 -->
      <div v-if="resumeTip && !ended" class="resume" role="status" @click.stop>
        <span>已从 {{ formatClock(resumeTip) }} 继续播放</span>
        <button type="button" @click="restart">从头播放</button>
      </div>

      <!-- 播完：重播 / 下一个（自动连播时倒计时，可取消） -->
      <div v-if="ended" class="end" @click.stop>
        <template v-if="next">
          <div class="end-hd" role="status">
            <template v-if="countdown">{{ countdown }} 秒后播放下一个</template>
            <template v-else>下一个</template>
            <span v-if="next.hint" class="hint">· {{ next.hint }}</span>
          </div>
          <button type="button" class="end-next" :aria-label="`播放下一个：${next.video.title}`" @click="goNext(false)">
            <Cover class="end-cv" v-bind="next.video.cover || {}">
              <!-- 倒计时：封面中间一圈慢慢走满，走满就播 -->
              <span v-if="countdown" class="cd" aria-hidden="true">
                <svg viewBox="0 0 36 36"><circle class="cd-bg" cx="18" cy="18" r="16" /><circle class="cd-fg" cx="18" cy="18" r="16" :stroke-dasharray="RING_C" :style="{ strokeDashoffset: ringOffset }" /></svg>
                <Icon name="play" />
              </span>
            </Cover>
            <span class="end-tt">{{ next.video.title }}</span>
          </button>
          <div class="end-btns">
            <button type="button" @click="replay"><Icon name="refresh" />重播</button>
            <button v-if="countdown" type="button" @click="cancelCountdown">取消</button>
            <button v-else type="button" class="pri" @click="goNext(false)"><Icon name="play" />播放下一个</button>
          </div>
        </template>
        <button v-else type="button" class="end-replay" @click="replay"><Icon name="refresh" /><span>重播</span></button>
      </div>

      <!-- 控制栏隐藏时，底部留一条细进度线 -->
      <div class="mini" aria-hidden="true"><i :style="{ transform: `translateX(${pct - 100}%)` }" /></div>

      <div class="bar" @click.stop @pointerenter="onBarEnter" @pointerleave="onBarLeave">
        <div
          ref="seekEl"
          class="seek"
          role="slider"
          tabindex="0"
          aria-label="播放进度"
          aria-valuemin="0"
          :aria-valuemax="Math.round(duration)"
          :aria-valuenow="Math.round(current)"
          :aria-valuetext="`${formatClock(current)} / ${formatClock(duration)}`"
          :aria-disabled="!duration || undefined"
          @pointerdown="startSeek"
          @pointermove="moveSeek"
          @pointerup="endSeek"
          @pointercancel="endSeek"
          @pointerleave="hoverT = -1"
          @keydown="onSeekKey"
        >
          <div class="track">
            <!-- 桌面：鼠标指着的位置（浅色的一截） -->
            <b v-if="isDesktop && hoverT >= 0" :style="{ transform: `translateX(${hoverPct - 100}%)` }" />
            <i :style="{ transform: `translateX(${pct - 100}%)` }" />
          </div>
          <span class="knob-w" :style="{ transform: `translateX(${pct}%)` }"><b class="knob" /></span>
          <span v-if="isDesktop && hoverT >= 0" class="seek-tip" :style="{ transform: `translateX(${tipX}px) translateX(-50%)` }" aria-hidden="true">{{ formatClock(hoverT) }}</span>
        </div>
        <div class="ctl">
          <button type="button" :aria-label="playing ? '暂停' : '播放'" :title="isDesktop ? (playing ? '暂停（空格 / K）' : '播放（空格 / K）') : undefined" @click="toggle">
            <Icon :name="playing ? 'pause' : 'play'" />
          </button>
          <span class="time">{{ formatClock(current) }} / {{ formatClock(duration) }}</span>
          <span class="sp" />
          <button
            ref="setBtn"
            type="button"
            class="set"
            :aria-label="cycleSpeed ? `倍速 ${store.playback.speed}，点击切换` : rateLabel ? `播放设置，当前 ${rateLabel} 倍速` : '播放设置'"
            :aria-expanded="isDesktop ? popOpen : undefined"
            :title="isDesktop ? '播放设置' : undefined"
            @click="openSettings"
          >
            <Icon v-if="!cycleSpeed" name="cog" />
            <!-- 倍速一换，数字翻过去 -->
            <span v-if="cycleSpeed || rateLabel" class="rate"><RollNum :value="cycleSpeed ? store.playback.speed : rateLabel" :n="rate" /></span>
          </button>
          <!-- 竖屏时循环在「播放设置」里；手机全屏时设置面板打不开，放到控制栏上（桌面的设置面板全屏也能开） -->
          <button v-if="isFs && !isDesktop" type="button" class="loop" :class="{ on: loop }" :aria-pressed="loop" aria-label="循环播放" @click="toggleLoop"><Icon :key="loop ? 1 : 0" name="loop" /></button>
          <button type="button" class="mute" :aria-label="muted ? '打开声音' : '静音'" :title="isDesktop ? (silent ? '打开声音（M）' : '静音（M）') : undefined" @click="toggleMute">
            <Icon :name="silent ? 'mute' : 'vol'" />
          </button>
          <!-- 桌面：音量条（排在喇叭左边，鼠标移到喇叭上出现，见样式） -->
          <div
            v-if="isDesktop"
            ref="volEl"
            class="vol"
            :class="{ on: volDrag }"
            role="slider"
            tabindex="0"
            aria-label="音量"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="volPct"
            :aria-valuetext="muted ? '静音' : `${volPct}%`"
            @pointerdown="startVol"
            @pointermove="moveVol"
            @pointerup="endVol"
            @pointercancel="endVol"
            @keydown="onVolKey"
          >
            <div class="vol-track"><i :style="{ transform: `translateX(${volPct - 100}%)` }" /></div>
            <span class="vol-kw" :style="{ transform: `translateX(${volPct}%)` }"><b /></span>
          </div>
          <button v-if="canPip" type="button" class="pip" aria-label="小窗播放" :title="isDesktop ? '小窗播放' : undefined" @click="togglePip"><Icon name="pip" /></button>
          <button type="button" class="fsb" :aria-label="isFs ? '退出全屏' : '全屏'" :title="isDesktop ? (isFs ? '退出全屏（F）' : '全屏（F）') : undefined" @click="toggleFullscreen">
            <Icon :name="isFs ? 'fullscreenExit' : 'fullscreen'" />
          </button>
        </div>
      </div>

      <!-- 桌面：「播放设置」小面板（控制栏上方；全屏时也在全屏元素里，照样能用） -->
      <Transition name="pop">
        <div v-if="popOpen" ref="popEl" class="pop" role="dialog" aria-label="播放设置" @click.stop @keydown.esc.stop.prevent="closePop(true)">
          <div class="pop-hd">播放速度</div>
          <div class="opts pop-speeds">
            <button
              v-for="s in SPEEDS"
              :key="s"
              type="button"
              class="opt"
              :class="{ on: store.playback.speed === s }"
              :aria-pressed="store.playback.speed === s"
              @click="setSpeed(s)"
            >
              {{ s }}
            </button>
          </div>
          <!-- 开关和短视频的「播放设置」同一个顺序（自动连播在前）；整行都能点（开关本身的点击也冒泡到这一行） -->
          <div class="row2 sw-row" @click="toggleAutoNext">
            <span>自动连播<small>播完 5 秒后播放下一个</small></span>
            <button type="button" class="sw" :class="{ on: store.playback.autoNext }" role="switch" :aria-checked="store.playback.autoNext" aria-label="自动连播" />
          </div>
          <div class="row2 sw-row" @click="toggleLoop">
            <span>循环播放</span>
            <button type="button" class="sw" :class="{ on: loop }" role="switch" :aria-checked="loop" aria-label="循环播放" />
          </div>
          <!-- 键盘快捷键一览（短视频的播放设置里也有一份） -->
          <div class="pop-keys">
            <div class="pop-hd">键盘快捷键</div>
            <dl>
              <div v-for="k in KEYS" :key="k.keys.join() + k.label">
                <dt v-if="k.mouse" class="mouse">{{ k.keys[0] }}</dt>
                <dt v-else><kbd v-for="c in k.keys" :key="c">{{ c }}</kbd></dt>
                <dd>{{ k.label }}</dd>
              </div>
            </dl>
          </div>
        </div>
      </Transition>
    </template>

    <BottomSheet v-model:open="sheetOpen" title="播放设置">
      <div class="opts speeds">
        <button
          v-for="s in SPEEDS"
          :key="s"
          type="button"
          class="opt"
          :class="{ on: store.playback.speed === s }"
          :aria-pressed="store.playback.speed === s"
          @click="setSpeed(s)"
        >
          {{ s }}
        </button>
      </div>
      <div class="row2 sw-row" @click="toggleAutoNext">
        <span>自动连播<small>播完 5 秒后播放下一个</small></span>
        <button type="button" class="sw" :class="{ on: store.playback.autoNext }" role="switch" :aria-checked="store.playback.autoNext" aria-label="自动连播" />
      </div>
      <div class="row2 sw-row" @click="toggleLoop">
        <span>循环播放</span>
        <button type="button" class="sw" :class="{ on: loop }" role="switch" :aria-checked="loop" aria-label="循环播放" />
      </div>
    </BottomSheet>
  </div>
</template>

<style scoped>
.player {
  /* 播放器始终是暗色影院画面，内部浮层、设置小面板与焦点框不随浅色主题反黑 */
  --accent: #ffffff;
  --on-accent: #0a0a0a;
  --t1: #ffffff;
  --t2: #8c8c8c;
  --t3: #e6e6e6;
  --line: #1c1c1c;
  --chip: #161616;
  --opt: #242424;
  --sw-off: #333333;
  --bdr-sm: rgba(255, 255, 255, .06);
  position: relative;
  flex: none;
  width: 100%;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  background: #000;
  color: #fff;
  user-select: none;
  -webkit-user-select: none;
}
.player.fs { width: 100vw; height: 100vh; aspect-ratio: auto; }
/* 伪全屏：铺满整个屏幕（跳出 480 宽的应用栏），在页面之上、底部弹层和提示之下 */
.player.pseudo { position: fixed; inset: 0; z-index: 50; width: auto; height: auto; }
.media { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; filter: var(--media); }
/* 开播前的封面层（盖在 <video> 上面、控制栏下面）：出画面后淡出 */
.poster-l { pointer-events: none; transition: opacity var(--dur-2) var(--ease-out); }
.poster-l.off { opacity: 0; }

/* 上下渐暗，只在控制栏显示时出现 */
.shade {
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, rgba(0, 0, 0, .5) 0%, rgba(0, 0, 0, 0) 30%, rgba(0, 0, 0, 0) 60%, rgba(0, 0, 0, .65) 100%);
  opacity: 0;
  transition: opacity var(--dur-2) var(--ease-in);
  pointer-events: none;
}
/*
 * 控制栏：出现时顶栏从上、底栏从下滑进来一点并淡入（减速）；收起时更快地淡出、往回退一点（加速）。
 * 只动 opacity / transform，按钮在淡入的过程中就能点。
 */
.top, .bar {
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dur-2) var(--ease-in), transform var(--dur-2) var(--ease-in);
}
.top { transform: translateY(-6px); }
.bar { transform: translateY(6px); }
.ui-on .shade, .ui-on .top, .ui-on .bar { opacity: 1; }
.ui-on .top, .ui-on .bar { transform: none; transition: opacity var(--dur-3) var(--ease-out), transform var(--dur-3) var(--ease-out); }
.ui-on .shade { transition: opacity var(--dur-3) var(--ease-out); }
.ui-on .top, .ui-on .bar { pointer-events: auto; }
/* 播完时由结束画面接管，控制栏收起 */
.ended .bar, .ended .mini { display: none; }

.top { position: absolute; left: 0; right: 0; top: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; padding: 6px 12px 0 6px; }
.back { position: relative; display: grid; place-items: center; width: 40px; height: 40px; color: #fff; }
.back svg { width: 24px; height: 24px; stroke-width: 2.6; filter: drop-shadow(0 1px 3px rgba(0, 0, 0, .5)); }
/* 清晰度：只是一个说明（点了也没有别的可选），纯文字的小标签，不做成和按钮一样的描边胶囊 */
.badge {
  padding: 0 6px;
  color: rgba(255, 255, 255, .72);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  text-shadow: 0 1px 3px rgba(0, 0, 0, .6);
  pointer-events: none;
}

/* 全屏时避开刘海 / 圆角 */
.fs .top { padding-right: max(12px, env(safe-area-inset-right)); padding-left: max(6px, env(safe-area-inset-left)); padding-top: max(6px, env(safe-area-inset-top)); }
.fs .bar { padding: 0 max(6px, env(safe-area-inset-right)) max(2px, env(safe-area-inset-bottom)) max(6px, env(safe-area-inset-left)); }

/* ---------- 没有片源 ---------- */
/*
 * 遮罩从 .67 淡到 1（.67 × .52 ≈ .35，正好是加载中占位封面上那层 .ph-cv::after 的暗度）：
 * 占位换成播放器时接着那个暗度往下压，不会先亮一下再暗下去
 */
.nosrc .shade { opacity: 1; background: rgba(0, 0, 0, .52); animation: nosrc-dim var(--dur-3) var(--ease-out) backwards; }
@keyframes nosrc-dim { from { opacity: .67; } }
/* 如实说明：遮罩淡入后，标题、说明、按钮依次轻轻升上来 */
.nosrc-msg > * { animation: m-rise var(--dur-3) var(--ease-out) backwards; }
.nosrc-msg > :nth-child(2) { animation-delay: var(--stagger); }
.nosrc-msg > :nth-child(3) { animation-delay: calc(var(--stagger) * 2); }
.nosrc-msg {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 40px 24px 0;
  color: #fff;
  text-align: center;
  pointer-events: none;
}
.nosrc-msg b { font-size: 16px; font-weight: 700; line-height: 22px; text-shadow: 0 1px 4px rgba(0, 0, 0, .6); }
.nosrc-msg span { color: rgba(255, 255, 255, .78); font-size: 12px; line-height: 17px; text-shadow: 0 1px 3px rgba(0, 0, 0, .6); }
.ns-btn {
  position: relative;
  height: 32px;
  margin-top: 6px;
  padding: 0 16px;
  border-radius: 16px;
  background: rgba(255, 255, 255, .92);
  color: #0a0a0a;
  font-size: 13px;
  font-weight: 600;
  transition: transform var(--dur-2) var(--ease-spring);
  pointer-events: auto;
}
.ns-btn::after { content: ''; position: absolute; inset: -6px -4px; }
.ns-btn:active { transform: scale(var(--press-scale)); transition: transform var(--dur-1) var(--ease-out); }

.big-play {
  position: absolute;
  left: 50%;
  top: 50%;
  display: grid;
  place-items: center;
  width: 54px;
  height: 54px;
  margin: -27px 0 0 -27px;
  border-radius: 50%;
  background: rgba(30, 30, 30, .55);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  color: #fff;
  transition: transform var(--dur-2) var(--ease-spring);
}
.big-play:active { transform: scale(var(--press-scale-sm)); transition: transform var(--dur-1) var(--ease-out); }
.big-play svg { width: 24px; height: 24px; margin-left: 3px; }
.big-play svg.retry { margin-left: 0; stroke-width: 2.4; }
/*
 * 暂停：从略大淡入、落到位；开始播：轻轻放大、很快淡出（--dur-1，进场的 2/3 左右，点了就让开，不挂在画面上）。
 * 这次离场就是点按的反馈，用 ease-out 不用 ease-in：点下去的下一帧就开始散开；ease-in 前半段几乎不动，
 * 视频已经在播了、播放键还满满地挂着五六帧，像没点到。
 * 离场两条写在 .big-play:active 后面、同样的优先级：触屏点完以后 :active 还会挂一会儿，
 * 写在前面会被它的 transition（只有 transform）盖掉，透明度一帧就没了。
 */
.bp-enter-active { transition: opacity var(--dur-2) var(--ease-out), transform var(--dur-3) var(--ease-out); }
.bp-enter-from { opacity: 0; transform: scale(1.3); }
.big-play.bp-leave-active { transition: opacity var(--dur-1) var(--ease-out), transform var(--dur-1) var(--ease-out); }
.big-play.bp-leave-to { opacity: 0; transform: scale(1.2); }

/* 全屏时的倍速 / 循环小标签：顶部居中，回弹着落下，很快收起 */
.chip-tip {
  position: absolute;
  left: 50%;
  top: max(14px, env(safe-area-inset-top));
  z-index: 3;
  height: 28px;
  padding: 0 13px;
  border-radius: 14px;
  background: rgba(20, 20, 20, .78);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  line-height: 28px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  transform: translateX(-50%);
  pointer-events: none;
}
.chip-enter-active { transition: opacity var(--dur-2) var(--ease-out), transform var(--dur-3) var(--ease-spring); }
.chip-leave-active { transition: opacity var(--dur-1) var(--ease-in), transform var(--dur-1) var(--ease-in); }
.chip-enter-from { opacity: 0; transform: translate(-50%, -10px) scale(.9); }
.chip-leave-to { opacity: 0; transform: translate(-50%, -4px) scale(.96); }
.fail-tip {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(50% + 34px);
  color: rgba(255, 255, 255, .85);
  font-size: 12px;
  text-align: center;
  text-shadow: 0 1px 3px rgba(0, 0, 0, .6);
  pointer-events: none;
}

.spinner {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 34px;
  height: 34px;
  margin: -17px 0 0 -17px;
  border: 3px solid rgba(255, 255, 255, .25);
  border-top-color: #fff;
  border-radius: 50%;
  /* 一圈很淡的阴影：画面很亮（浅色视频、亮的封面）时也看得清；不偏移，跟着转也看不出来 */
  filter: drop-shadow(0 0 3px rgba(0, 0, 0, .45));
  /* 卡顿一下就好的（开播、拖完进度）不闪转圈：等 0.25 秒还在缓冲才挂上（spinning），挂上时淡入 */
  animation: rot .8s linear infinite, spin-in var(--dur-2) var(--ease-out);
}
@keyframes spin-in { from { opacity: 0; } }
/* 减少动态效果：不转，停在静止的样子 */
@media (prefers-reduced-motion: reduce) {
  .spinner { animation: none; }
}

/* ---------- 续播提示 ---------- */
/* 控制栏显示时往上让出控制栏的高度（用 transform 跟着控制栏一起滑，不改 bottom） */
.resume {
  position: absolute;
  left: 10px;
  bottom: 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 30px;
  padding: 0 4px 0 12px;
  border-radius: 15px;
  background: rgba(20, 20, 20, .82);
  color: #fff;
  font-size: 12px;
  transition: transform var(--dur-2) var(--ease-in);
  animation: m-fade var(--dur-3) var(--ease-out);
}
.resume button { position: relative; height: 24px; padding: 0 10px; border-radius: 12px; background: rgba(255, 255, 255, .16); font-weight: 600; }
.resume button::after { content: ''; position: absolute; inset: -6px -4px; }
.ui-on .resume { transform: translateY(-56px); transition: transform var(--dur-3) var(--ease-out); }

/* ---------- 结束画面 ---------- */
.end {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 40px 16px 8px;
  background: rgba(0, 0, 0, .74);
  color: #fff;
  animation: m-fade var(--dur-3) var(--ease-out);
}
/* 播完：遮罩淡入，标题、下一个、按钮依次升上来 */
.end > * { animation: m-rise var(--dur-3) var(--ease-out) backwards; }
.end > :nth-child(2) { animation-delay: var(--stagger); }
.end > :nth-child(3) { animation-delay: calc(var(--stagger) * 2); }
.end-hd { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.end-hd .hint { margin-left: 4px; color: rgba(255, 255, 255, .6); font-weight: 400; }
.end-next {
  display: flex;
  align-items: center;
  gap: 10px;
  width: min(100%, 300px);
  padding: 5px;
  border-radius: 9px;
  background: rgba(255, 255, 255, .1);
  text-align: left;
  transition: transform var(--dur-2) var(--ease-spring);
}
.end-next:active { transform: scale(var(--press-scale)); transition: transform var(--dur-1) var(--ease-out); }
.end-cv { flex: none; width: 80px; aspect-ratio: 16 / 9; border-radius: 6px; filter: var(--media); }
/* 自动播下一个的倒计时圆环：压在下一条的封面中间 */
.cd {
  position: absolute;
  left: 50%;
  top: 50%;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  margin: -15px 0 0 -15px;
  border-radius: 50%;
  background: rgba(0, 0, 0, .45);
  animation: cd-in var(--dur-3) var(--ease-spring) backwards;
}
.cd svg:first-child { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); }
.cd circle { fill: none; stroke-width: 2.5; }
.cd-bg { stroke: rgba(255, 255, 255, .28); }
/* 每一秒匀速走一格，和上面的数字同步 */
.cd-fg { stroke: #fff; stroke-linecap: round; transition: stroke-dashoffset 1s linear; }
.cd svg + svg { width: 11px; height: 11px; margin-left: 2px; color: #fff; }
@keyframes cd-in { from { opacity: 0; transform: scale(.6); } }
.end-tt {
  display: -webkit-box;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  line-height: 18px;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.end-btns { display: flex; gap: 10px; margin-top: 2px; }
.end-btns button {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 14px;
  border-radius: 16px;
  background: rgba(255, 255, 255, .14);
  font-size: 13px;
  font-weight: 600;
  transition: transform var(--dur-2) var(--ease-spring);
}
.end-btns button:active,
.end-replay:active { transform: scale(var(--press-scale)); transition: transform var(--dur-1) var(--ease-out); }
.end-btns button.pri { background: #fff; color: #0a0a0a; }
.end-btns svg { width: 15px; height: 15px; stroke-width: 2.4; }
.end-replay { display: flex; flex-direction: column; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; transition: transform var(--dur-2) var(--ease-spring); }
.end-replay svg { box-sizing: content-box; width: 24px; height: 24px; padding: 13px; border-radius: 50%; background: rgba(255, 255, 255, .14); stroke-width: 2.2; }
.fs .end-cv { width: 128px; }
.fs .end-next { width: min(100%, 420px); }
.fs .end-tt { font-size: 15px; line-height: 21px; }

.mini { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; overflow: hidden; background: rgba(255, 255, 255, .2); transition: opacity var(--dur-3) var(--ease-out); }
.mini i { position: absolute; inset: 0; background: #fff; }
.ui-on .mini { opacity: 0; transition: opacity var(--dur-2) var(--ease-in); }

.bar { position: absolute; left: 0; right: 0; bottom: 0; padding: 0 6px 2px; }
.seek { position: relative; display: flex; align-items: center; height: 18px; margin: 0 10px; border-radius: 4px; cursor: pointer; touch-action: none; }
/* 线条只有 3px，手指按的区域放大到 32px 高（全往上撑，不压住下面那排按钮：它们能点的高度要留满 44px） */
.seek::before { content: ''; position: absolute; left: -10px; right: -10px; top: -14px; bottom: 0; }
.seek:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.seek[aria-disabled] { cursor: default; }
/* 已播部分是整条白线往左挪出去的那一截；拖动时线用 scaleY 变粗、圆点回弹变大（都只动 transform） */
.track { position: relative; flex: 1; height: 3px; overflow: hidden; border-radius: 2px; background: rgba(255, 255, 255, .3); transition: transform var(--dur-2) var(--ease-out); }
.track i { position: absolute; inset: 0; border-radius: 2px; background: #fff; }
.knob-w { position: absolute; inset: 0; pointer-events: none; }
.knob { position: absolute; left: 0; top: 50%; width: 11px; height: 11px; margin: -5.5px 0 0 -5.5px; border-radius: 50%; background: #fff; box-shadow: 0 0 4px rgba(0, 0, 0, .4); transition: transform var(--dur-2) var(--ease-out); }
.seeking .track { transform: scaleY(1.67); }
.seeking .knob { transform: scale(1.4); transition: transform var(--dur-2) var(--ease-spring); }
/* 按钮能点的范围 40 × 44（图标还是 21px，看起来不变） */
.ctl { display: flex; align-items: center; height: 44px; }
.ctl button { display: grid; place-items: center; width: 40px; height: 44px; color: #fff; }
.ctl svg { width: 21px; height: 21px; stroke-width: 2; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, .4)); transition: transform var(--dur-2) var(--ease-spring); }
/* 按下图标立刻缩一下，松开回弹 */
.ctl button:active svg { transform: scale(var(--press-scale-sm)); transition: transform var(--dur-1) var(--ease-out); }
.back:active svg { transform: scale(var(--press-scale-sm)); }
.ctl .set { display: flex; gap: 3px; justify-content: center; width: auto; min-width: 40px; padding: 0 8px; }
.ctl .loop { transition: opacity var(--dur-2) var(--ease-out); }
.ctl .loop:not(.on) { opacity: .5; }
/* 切换循环：图标转一圈弹到位 */
.ctl .loop svg { animation: loop-pop var(--dur-3) var(--ease-out); }
@keyframes loop-pop { from { transform: rotate(-120deg) scale(.7); } }
.rate { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; text-shadow: 0 1px 2px rgba(0, 0, 0, .5); }
.time { margin-left: 2px; color: #fff; font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sp { flex: 1; }
.speeds { margin-bottom: 12px; }
.row2 small { display: block; margin-top: 2px; color: var(--t2); font-size: 12px; }
/* 开关那一行整行都能点 */
.sw-row { cursor: pointer; }

/* iOS 14 / 安卓 WebView 87 不认 aspect-ratio（Safari 15、Chrome 88 才有）：里面全是绝对定位的东西，高度会是 0，用 ::before 的 padding 撑出同样的比例（伪全屏 / 全屏时高度另有规定，多出来的这块被 overflow 裁掉，看不见） */
@supports not (aspect-ratio: 1 / 1) {
  .player::before { content: ''; display: block; padding-top: 56.25%; }
  .end-cv::before { content: ''; display: block; padding-top: 56.25%; }
}

/*
 * ---------- 桌面布局（窗口 ≥ 1024px）----------
 * 播放器在播放页的网格里（圆角 12px，全屏时没有）；控制栏、按钮、文字按鼠标的尺寸放大一号。
 * 控制栏右边的顺序：音量条、喇叭、设置、小窗、全屏（用 order 排，手机上的 DOM 顺序不动）；
 * 音量条平时透明、占着位置（在中间的空白里，看不出来），鼠标移到喇叭或它上面、键盘聚焦、正在拖时出现，
 * 移开后稍等一下再收起（从喇叭挪到音量条的路上不会闪没）。
 * 控制栏收起（在播、鼠标不动）时画面上不显示鼠标指针。
 */
@media (min-width: 1024px) {
  .player { border-radius: 12px; }
  .player.fs { border-radius: 0; }
  .player:not(.ui-on) { cursor: none; }

  .top { padding: 12px 14px 0 12px; }
  .back { border-radius: 50%; }
  .badge { padding: 0 4px; font-size: 13px; line-height: 20px; }

  .bar { padding: 0 12px 6px; }
  .seek { height: 22px; margin: 0 8px; }
  .seek::before { left: -8px; right: -8px; top: -8px; bottom: -2px; }
  .track { height: 4px; }
  .track b { position: absolute; inset: 0; border-radius: 2px; background: rgba(255, 255, 255, .4); }
  .knob { width: 13px; height: 13px; margin: -6.5px 0 0 -6.5px; }
  .seeking .knob { transform: scale(1.15); }
  .seeking .track { transform: scaleY(1.5); }
  .seek-tip {
    position: absolute;
    left: 0;
    bottom: 26px;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(18, 18, 18, .88);
    color: #fff;
    font-size: 12px;
    font-weight: 600;
    line-height: 18px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }

  .ctl { height: 48px; gap: 2px; }
  .ctl button { width: 40px; height: 40px; border-radius: 8px; }
  .ctl svg { width: 22px; height: 22px; }
  .ctl .set { min-width: 40px; padding: 0 9px; gap: 4px; }
  .rate { font-size: 13px; }
  .time { margin-left: 8px; font-size: 14px; }
  .ctl .mute { order: 1; }
  .ctl .set, .ctl .pip, .ctl .fsb { order: 2; }

  /* 音量条：两头各留 8px（圆点的位置），点在哪就是哪 */
  .vol {
    position: relative;
    display: flex;
    flex: none;
    align-items: center;
    width: 84px;
    height: 40px;
    padding: 0 8px;
    cursor: pointer;
    touch-action: none;
    opacity: 0;
    transform: translate3d(8px, 0, 0);
    transition: opacity var(--dur-2) var(--ease-in) var(--dur-3), transform var(--dur-2) var(--ease-in) var(--dur-3);
  }
  .mute:hover + .vol, .vol:hover, .vol.on {
    opacity: 1;
    transform: none;
    transition: opacity var(--dur-2) var(--ease-out), transform var(--dur-2) var(--ease-out);
  }
  .vol-track { position: relative; flex: 1; height: 4px; overflow: hidden; border-radius: 2px; background: rgba(255, 255, 255, .3); }
  .vol-track i { position: absolute; inset: 0; border-radius: 2px; background: #fff; }
  .vol-kw { position: absolute; left: 8px; right: 8px; top: 0; bottom: 0; pointer-events: none; }
  .vol-kw b { position: absolute; left: 0; top: 50%; width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 50%; background: #fff; box-shadow: 0 0 4px rgba(0, 0, 0, .4); }

  .big-play { width: 64px; height: 64px; margin: -32px 0 0 -32px; }
  .big-play svg { width: 28px; height: 28px; margin-left: 4px; }
  .spinner { width: 44px; height: 44px; margin: -22px 0 0 -22px; }
  .fail-tip { top: calc(50% + 44px); font-size: 13px; }
  .chip-tip { height: 32px; padding: 0 15px; border-radius: 16px; font-size: 14px; line-height: 32px; }

  .resume { left: 16px; bottom: 16px; height: 34px; padding: 0 4px 0 14px; border-radius: 17px; font-size: 13px; }
  .resume button { height: 26px; padding: 0 12px; border-radius: 13px; }
  .ui-on .resume { transform: translateY(-70px); }

  .nosrc-msg { gap: 8px; }
  .nosrc-msg b { font-size: 18px; line-height: 26px; }
  .nosrc-msg span { font-size: 14px; line-height: 20px; }
  .ns-btn { height: 36px; margin-top: 8px; padding: 0 20px; border-radius: 18px; font-size: 14px; }

  /* 播完：桌面的播放器够大，按全屏的尺寸排 */
  .end { gap: 12px; }
  .end-hd { font-size: 15px; }
  .end-next { width: min(100%, 440px); padding: 6px; border-radius: 12px; gap: 14px; }
  .end-cv { width: 144px; border-radius: 8px; }
  .end-tt { font-size: 15px; line-height: 21px; }
  .end-btns button { height: 36px; padding: 0 16px; border-radius: 18px; font-size: 14px; }
  .cd { width: 36px; height: 36px; margin: -18px 0 0 -18px; }

  /* 跳进度、调音量的小标签 */
  .kflash {
    position: absolute;
    left: 50%;
    top: calc(50% - 92px);
    z-index: 3;
    display: flex;
    align-items: center;
    gap: 7px;
    height: 40px;
    padding: 0 16px 0 13px;
    border-radius: 20px;
    background: rgba(18, 18, 18, .74);
    color: #fff;
    font-size: 15px;
    font-weight: 600;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    transform: translateX(-50%);
    pointer-events: none;
  }
  .kflash svg { width: 20px; height: 20px; stroke-width: 2.4; }
  .kflash svg.back { transform: scaleX(-1); }
  .kf-enter-active { transition: opacity var(--dur-2) var(--ease-out), transform var(--dur-spring-snappy) var(--spring-snappy); }
  .kf-leave-active { transition: opacity var(--dur-2) var(--ease-in); }
  .kf-enter-from { opacity: 0; transform: translateX(-50%) scale(.9); }
  .kf-leave-to { opacity: 0; }
  /* 跳到了结尾：结束画面出来的那一刻小标签直接不见（不和「N 秒后播放下一个」叠着淡出） */
  .ended .kflash { visibility: hidden; }

  /* 「播放设置」小面板：从设置键那一角弹出来 */
  .pop {
    position: absolute;
    right: 12px;
    bottom: 72px;
    z-index: 4;
    width: 320px;
    max-height: calc(100% - 88px);
    overflow-y: auto;
    padding: 14px 16px 4px;
    border-radius: 12px;
    background: rgba(24, 24, 24, .95);
    box-shadow: 0 0 0 1px rgba(255, 255, 255, .08), 0 12px 32px rgba(0, 0, 0, .5);
    color: #fff;
    cursor: auto;
    transform-origin: 100% 100%;
    scrollbar-width: none;
  }
  .pop::-webkit-scrollbar { display: none; }
  .pop-hd { margin-bottom: 10px; color: var(--t2); font-size: 13px; line-height: 18px; }
  .pop-speeds { grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 8px; }
  .pop .opt { height: 34px; background: rgba(255, 255, 255, .08); color: var(--t3); font-size: 14px; }
  .pop .opt.on { background: var(--accent); color: var(--on-accent); }
  .pop .row2 { height: 52px; border-color: rgba(255, 255, 255, .08); }
  /* 快捷键一览：两列（长的说明在左边一列），和短视频播放设置里的那一份同一个样子 */
  .pop-keys { padding: 12px 0 12px; }
  .pop-keys .pop-hd { margin-bottom: 8px; }
  .pop-keys dl { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr); gap: 8px 12px; }
  .pop-keys dl > div { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .pop-keys dt { display: flex; flex: none; gap: 4px; }
  .pop-keys dt.mouse { color: var(--t3); font-size: 12px; line-height: 22px; }
  .pop-keys kbd {
    min-width: 22px;
    height: 22px;
    padding: 0 5px;
    border: 1px solid #333;
    border-radius: 5px;
    background: #1a1a1a;
    color: var(--t3);
    font: 600 12px/20px var(--font);
    text-align: center;
  }
  .pop-keys dd { overflow: hidden; color: var(--t2); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
  .pop-enter-active { transition: opacity var(--dur-2) var(--ease-out), transform var(--dur-spring-snappy) var(--spring-snappy); }
  .pop-leave-active { transition: opacity var(--dur-1) var(--ease-in), transform var(--dur-1) var(--ease-in); }
  .pop-enter-from { opacity: 0; transform: translate3d(0, 6px, 0) scale(.96); }
  .pop-leave-to { opacity: 0; transform: scale(.98); }
}
/* 只有触屏的大屏（平板横过来）：没有悬停，音量条出不来，整个不要（免得点到喇叭左边的空白改了音量），音量用系统按键 */
@media (min-width: 1024px) and (hover: none) {
  .vol { display: none; }
}
@media (min-width: 1024px) and (hover: hover) {
  /* 用鼠标时进度条上的圆点平时不显示，指着进度条、拖动、键盘聚焦时才出来；线也跟着变粗 */
  .knob { transform: scale(0); }
  .seek:hover .knob { transform: scale(1); }
  .seek:hover .track { transform: scaleY(1.5); }
  .seeking .knob { transform: scale(1.15); }
  .ctl button, .back { transition: background-color var(--dur-2) var(--ease-out); }
  .ctl button:hover, .back:hover { background: rgba(255, 255, 255, .12); }
  /* 不另写 transition：会盖掉出现 / 散开（.bp-*）的过渡 */
  .big-play:hover { background: rgba(40, 40, 40, .7); }
  .ns-btn, .end-next, .end-btns button, .resume button { transition: transform var(--dur-2) var(--ease-spring), background-color var(--dur-2) var(--ease-out); }
  .ns-btn:hover { background: #fff; }
  .end-next:hover { background: rgba(255, 255, 255, .16); }
  .end-btns button:hover { background: rgba(255, 255, 255, .22); }
  .end-btns button.pri:hover { background: #e0e0e0; }
  .resume button:hover { background: rgba(255, 255, 255, .26); }
  .pop .opt:not(.on):hover { background: rgba(255, 255, 255, .14); color: #fff; }
}
/* :focus-visible 单独写（老 Safari 不认，会让同一条规则里的其他选择器一起失效）；放在最后，盖过上面悬停时藏起圆点的规则 */
@media (min-width: 1024px) {
  .seek:focus-visible .knob { transform: scale(1); }
  .vol:focus-visible { opacity: 1; transform: none; outline: 2px solid var(--accent); outline-offset: -4px; border-radius: 8px; transition: none; }
}
</style>
