<script>
/*
 * 这次打开 App 以来已经「依次升上来」过的相似推荐（视频 id:第几批）：
 * 返回到同一个视频、或者同一批再显示一次时不再重播入场动画。
 */
const shownRelated = new Set()
</script>

<script setup>
import { ref, shallowRef, computed, watch, nextTick, reactive, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter, onBeforeRouteUpdate, onBeforeRouteLeave } from 'vue-router'
import {
  getVideo, getRelatedVideos, getCreator, toggleVideoLike, toggleVideoDislike, toggleVideoFav, toggleFollow, addHistory, isDemoId
} from '@/api'
import { MSG } from '@/api/http'
import { useAuthStore } from '@/stores/auth'
import { useVideoStore } from '@/stores/videos'
import { useBack } from '@/composables/useBack'
import { toast, toastError } from '@/composables/useToast'
import { share } from '@/composables/useShare'
import { usePageTitle } from '@/composables/usePageTitle'
import { formatCount, formatDate } from '@/utils/format'
import { cssDuration, cssEasing, haptic, reducedMotion, scrollBehavior } from '@/utils/motion'
import Icon from '@/components/Icon.vue'
import Cover from '@/components/Cover.vue'
import LoadState from '@/components/common/LoadState.vue'
import VideoPlayer from '@/components/video/VideoPlayer.vue'
import RelatedVideo from '@/components/video/RelatedVideo.vue'
import ActBurst from '@/components/video/ActBurst.vue'
import RollNum from '@/components/video/RollNum.vue'
import { pickResume, setResume } from '@/components/video/resume'
import { peekVideo, rememberVideo } from '@/components/video/preview'
import { parseList, nextInList, playable } from '@/components/video/playlist'
import { useMouseFocusGuard } from '@/components/video/mouseFocus'
import { spinPhase } from '@/components/video/spin'
import { twoCol } from '@/components/video/deskLayout'
import { claimHero, claimRelatedHero, armHeroBack } from '@/components/motion/hero'
import { isDesktop } from '@/composables/useDesktop'

/*
 * 播放页：播放器 → 标题、数据、作者（关注）、简介、热门榜 / 所属专题、标签 → 相似推荐，底部赞 / 不喜欢 / 收藏 / 分享。
 * - 续播：本机和服务端记录里取更新的一份（resume.js）；播放中、切后台、离开时都记进度。
 * - 播完的「下一个」：地址里带了列表（专题「播放全部」，见 playlist.js）就是列表里往后第一条有片源的，否则是相似推荐里
 *   第一条有片源的（hasSrc，服务端把有片源的排在前面）；都没有片源时结束画面只有「重播」，不倒计时、不会连到「暂无视频源」上。
 *   跳过去替换当前记录，连着看几个以后，返回键仍然回到进来之前的页面。
 * - 在本页登录 / 退出后重新取一次自己的赞 / 收藏 / 关注状态；没登录时点的操作，登录后补做。
 *   赞 / 收藏的最新状态记到 stores/videos.js：短视频页（常驻）返回时据此更新同一条。
 * - 加载失败用 LoadState：统一的说法，连不上 / 服务器出错时联网、过一会儿会自己重试；视频不存在（4xx）不重试。
 * - 浏览器标题是视频标题（usePageTitle）。
 * - 本页里换视频（相似推荐、下一个、自动连播）：新视频的详情回来之前旧内容先留着（播放器立刻停、旧内容的操作不再生效），
 *   回来时一次换成新内容，不会先闪一下骨架屏、底部操作栏也不会消失又出现（见 load 的 keepMs）。
 *   接口慢：播放器那一块先换成新视频的封面（飞过来的缩略图落地时、或者 0.25 秒后），旧的信息区等满 0.25 秒才变暗，
 *   新内容回来时就地亮起来；等了 1 秒还没回来才换成骨架屏（STALE_MS）。
 * - 桌面布局（窗口 ≥ 1024px）：整页自己滚动（播放器跟着内容滚走），够宽时分两栏——左边播放器和信息、
 *   操作按钮是作者那一行右边的一排，右边相似推荐（右栏自己滚，整页一般不滚，见 onPageWheel）；窄一点是单栏。
 *   排版全在下面的桌面样式里，尺寸规则见 components/video/deskLayout.js；播放器的鼠标、键盘操作见 VideoPlayer.vue。
 */
defineOptions({ name: 'VideoView' })

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const videoStore = useVideoStore()
const back = useBack()

const video = shallowRef(null)
const related = shallowRef([])
/* 加载中先显示列表里带过来的封面和标题（preview.js） */
const preview = shallowRef(peekVideo(route.params.id))
/* 加载失败：{ error, retry }，交给 LoadState 显示；retry 只在可能是网络问题时有（视频不存在重试也没用） */
const failed = ref(null)
const scroller = ref(null)
const relatedEl = ref(null)
/* 滚动的是哪一层：手机上是播放器下面的 .scroll，桌面布局上是整页（.scroll 不再是盒子，见桌面样式） */
const scrollEl = () => (isDesktop.value ? root.value : scroller.value)
/* 相似推荐一批几条：桌面上右栏（或单栏的两列）更长，一批 12 条；手机照旧 6 条 */
const relatedLimit = () => (isDesktop.value ? 12 : 6)
/* 换一批：batch 递增；relatedKey 让新的一批重新挂上，riseRelated 决定这一批要不要依次升上来 */
const batch = ref(0)
const relatedKey = ref(0)
const riseRelated = ref(false)
/** 新的一批相似推荐到了：同一个视频的同一批这次打开 App 里只升上来一次 */
function showRelated(id, b) {
  const key = `${id}:${b}`
  riseRelated.value = !shownRelated.has(key)
  shownRelated.add(key)
  relatedKey.value++
  // 桌面两栏：右栏自己滚，新的一批（换了视频、换一批）从头看起
  if (twoCol.value) nextTick(() => { if (relatedEl.value) relatedEl.value.scrollTop = 0 })
}
const spinning = ref(false)
const tagsOpen = ref(false)
const descOpen = ref(false)
/** 从第几秒开始播（每次加载算一次） */
const startSec = ref(0)
/** 列表（专题「播放全部」）里的下一条：{ video, query } */
const listNext = shallowRef(null)
/** 作者的详细信息（认证、粉丝数）和是否已关注：视频详情里只有名字和头像，另取一次 */
const creatorInfo = shallowRef(null)
const following = ref(false)

const tags = computed(() => (video.value?.tags || []).map(t => String(t).replace(/^#/, '')))
const creator = computed(() => (video.value?.creator?.id != null ? video.value.creator : null))
const description = computed(() => String(video.value?.description || '').trim())
/* 所属专题：只认路由能打开的 id（数字，或演示数据的 demo:数字） */
const topicTo = computed(() => {
  const v = video.value
  return v?.topicName && /^(\d+|demo:\d+)$/.test(String(v.topicId ?? '')) ? `/topic/${encodeURIComponent(v.topicId)}` : null
})

usePageTitle(() => video.value?.title)

/** 播完后的下一个（给播放器显示）：{ video, query, hint }；只挑有片源的（没有就是 null，结束画面只有「重播」） */
const nextItem = computed(() => {
  const cur = video.value
  if (!cur) return null
  if (listNext.value) return { video: listNext.value.video, query: listNext.value.query, hint: '专题下一条' }
  const r = related.value.find(v => String(v.id) !== String(cur.id) && playable(v))
  return r ? { video: r, query: null, hint: '相似推荐' } : null
})

/* ---------- 加载 ---------- */

/*
 * 本页里换视频、新内容还没回来的这一会儿：旧内容还显示着，但播放器已经停了，赞 / 收藏 / 关注 / 分享 / 换一批 / 标签
 * 都不生效（旧播放器、信息区不接手指，返回键除外；相似推荐照样能点，换成点的那一个）。
 * 分三步，接口越慢走得越远，新内容一回来就停（同一次渲染里换成新内容）：
 *  1. 播放器那一块换成新视频的占位（playerPh）：缩略图飞过来的落地那一刻（没飞的话等 keepMs），封面和落地的缩略图一模一样
 *  2. 等满 DIM_MS（和缓冲转圈同一个规矩）旧的信息区、相似推荐、操作栏变暗（dim）；新内容回来时就地亮起来
 *  3. 等满 STALE_MS 还没回来：旧内容整个撤掉，换成新视频的占位和骨架（标题已经是新的）
 */
const switching = ref(false)
const playerPh = ref(false)
const dim = ref(false)
/** 飞上去的那条相似推荐：旧列表还留着时它的缩略图一直空着（画面上只有飞上去的那一份） */
const flownId = ref(null)
/** 骨架屏撤掉旧内容以后，新内容回来时操作栏淡入（只在这种时候，第一次打开、返回时照常直接出现） */
const actsIn = ref(false)
const DIM_MS = 250
const STALE_MS = 1000
let keepTimer = 0
let dimTimer = 0
let staleTimer = 0

/*
 * 占位上的转圈：占位露出来满 DIM_MS 还在等才出现（和播放器的缓冲转圈同一个规矩，接口很快回来时什么也看不到）。
 * 用计时器而不是 CSS 的 animation-delay：「减少动态效果」时那个延迟会被清零，每次打开都会闪一下转圈
 */
const phSpin = ref(false)
/** 旋转相位按时间对齐：新视频回来、换成播放器时，播放器接着转（:spin）的转圈和它同一个角度 */
const phSpinStyle = shallowRef(null)
let phSpinTimer = 0
/* flush post：新视频回来的那次渲染里 phSpin 还是 true，播放器挂上时能知道占位正在转圈 */
watch(() => (!video.value || playerPh.value) && !failed.value, on => {
  clearTimeout(phSpinTimer)
  if (!on) phSpin.value = false
  else if (!phSpin.value) {
    phSpinTimer = setTimeout(() => {
      phSpinStyle.value = { animationDelay: spinPhase() }
      phSpin.value = true
    }, DIM_MS)
  }
}, { immediate: true, flush: 'post' })

/** 换成 id 这个视频：收起展开、清掉列表的下一条；换的是另一个视频时撤掉旧内容（播放器停下、操作栏撤掉），加载期间显示占位 */
function resetFor(id) {
  tagsOpen.value = false
  descOpen.value = false
  batch.value = 0
  listNext.value = null
  if (String(video.value?.id) !== String(id)) {
    video.value = null
    related.value = []
    creatorInfo.value = null
    following.value = false
    preview.value = peekVideo(id)
  }
}
/** 停掉换视频的这一段（不动内容）：计时器清掉，变暗、空着的缩略图、播放器的占位都撤掉 */
function stopSwitch() {
  clearTimeout(keepTimer)
  clearTimeout(dimTimer)
  clearTimeout(staleTimer)
  switching.value = false
  playerPh.value = false
  dim.value = false
  flownId.value = null
}
/** 留着旧内容等新视频的这一段结束：撤掉旧的、换成 id 的占位（新内容到了时紧接着就填上，同一次渲染） */
function endSwitch(id) {
  if (!switching.value) return stopSwitch()
  stopSwitch()
  resetFor(id)
}

let loadSeq = 0
/**
 * keepMs：本页里换视频时旧播放器最多留多久（0 = 不留，立刻显示占位）。本地接口一般几十毫秒就回来，
 * 留着旧内容就不会在中间闪一下骨架屏；慢的话按上面的三步走。
 */
async function load(id, query = route.query, { keepMs = 0 } = {}) {
  const token = ++loadSeq
  failed.value = null
  clearTimeout(keepTimer)
  clearTimeout(dimTimer)
  clearTimeout(staleTimer)
  if (keepMs > 0 && video.value && String(video.value.id) !== String(id)) {
    // 已经在换（连点了两条相似推荐）：播放器那一块已经是占位的话就留着，只换成新这条的封面，旧播放器不会再露出来
    switching.value = true
    preview.value = peekVideo(id)
    playerRef.value?.pause?.()
    keepTimer = setTimeout(() => { if (token === loadSeq) playerPh.value = true }, keepMs)
    dimTimer = setTimeout(() => { if (token === loadSeq) dim.value = true }, DIM_MS)
    staleTimer = setTimeout(() => {
      if (token !== loadSeq || !switching.value) return
      endSwitch(id)
      actsIn.value = true
    }, STALE_MS)
  } else {
    // 换回正在显示的这个视频（换的途中按了返回）：旧播放器已经撤掉的话从刚才看到的地方接着播
    if (playerPh.value && String(video.value?.id) === String(id)) startSec.value = pickResume(video.value)
    stopSwitch()
    resetFor(id)
  }
  try {
    // 相似推荐取不到不影响看视频
    const [v, list] = await Promise.all([getVideo(id), getRelatedVideos(id, { batch: 0, limit: relatedLimit() }).catch(() => [])])
    if (token !== loadSeq) return
    // 还是同一个视频（重新取了一次）：不回到顶部
    const same = String(video.value?.id) === String(v.id)
    // 留着的旧内容在这一次渲染里直接换成新的：中间没有骨架屏那一帧；变暗的地方就地亮起来
    endSwitch(id)
    if (!same) startSec.value = pickResume(v)
    video.value = v
    noteState(v)
    related.value = list
    showRelated(v.id, 0)
    const s = scrollEl()
    if (s && !same) s.scrollTop = 0
    loadCreator(v)
    loadListNext(parseList(query), v.id)
    await nextTick()
    measure()
  } catch (e) {
    if (token !== loadSeq) return
    // 失败时不能留着旧视频（旧播放器、操作栏还在）：撤掉，显示失败
    endSwitch(id)
    actsIn.value = false
    // 说法统一由 LoadState（errorText）给：断网、超时、服务器出错各有一句，4xx 用接口的说明（「视频不存在或已下架」）
    const missing = e?.status >= 400 && e?.status < 500 && e?.status !== 401
    failed.value = { error: e || true, retry: !missing }
  }
}
/* 出错页的「重试」（LoadState 联网、过一会儿也会自己调它） */
const reload = () => load(route.params.id)

async function loadCreator(v) {
  const c = v.creator
  if (!c || c.id == null) return
  try {
    const d = await getCreator(c.id)
    if (video.value?.creator?.id !== c.id) return
    creatorInfo.value = { verified: !!d.verified, followers: d.followers ?? null }
    following.value = !!d.following
  } catch { /* 取不到就只显示名字和头像 */ }
}

async function loadListNext(list, id) {
  if (!list) return
  try {
    const n = await nextInList(list)
    if (String(video.value?.id) !== String(id)) return
    listNext.value = n && String(n.video.id) !== String(id) ? n : null
  } catch { /* 取不到就播相似推荐 */ }
}

async function shuffle() {
  const id = video.value?.id
  if (id == null || switching.value) return
  const b = ++batch.value
  spinning.value = true
  try {
    const list = await getRelatedVideos(id, { batch: b, limit: relatedLimit() })
    if (b !== batch.value || id !== video.value?.id) return false
    related.value = list
    showRelated(id, b)
    return true
  } catch (e) {
    toastError(e, MSG.load)
    return false
  }
}
/*
 * 桌面：列表最后的「换一批」（右栏滚到底不用再回到顶上去点）。两栏时新的一批在右栏从头显示（showRelated）；
 * 单栏时从页面底下换的，滚回这一块的开头看新的一批
 */
async function moreRelated() {
  if (!(await shuffle()) || twoCol.value) return
  const s = scrollEl()
  const r = relatedEl.value
  if (!s || !r) return
  const top = r.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop - 24
  if (top < s.scrollTop) s.scrollTo({ top: Math.max(0, top), behavior: scrollBehavior() })
}

load(route.params.id)
/* 第几次「缩略图飞过来」：连点两条相似推荐时，前一条的浮层被打断也会回调落地，那时已经归新的这次管 */
let hopSeq = 0
onBeforeRouteUpdate(to => {
  if (to.params.id === route.params.id) return
  // 封面还在往播放器飞就换了视频：浮层原地淡出
  inbound?.abort()
  // 点相似推荐过来的：缩略图正飞向播放器，新视频的播放器先藏着，落地时露出来
  const hop = claimRelatedHero(to.params.id)
  if (hop) {
    const seq = ++hopSeq
    heroHold.value = true
    hop.land(() => {
      if (seq !== hopSeq) return
      // 落地时新内容还没回来：播放器那一块换成新视频的占位（和落地的缩略图一样），旧视频的播放器不会再露出来；
      // 信息区接着留着等（见 load）。中途按返回回到了正在显示的视频（不在换了）就照常露出它的播放器
      if (switching.value) playerPh.value = true
      heroHold.value = false
    })
  }
  // 旧播放器留着等新的：缩略图在飞就留到落地（400ms 是兜底），没飞（下一个、自动连播）留 250ms，和缓冲转圈同一个规矩
  load(to.params.id, to.query, { keepMs: hop ? 400 : 250 })
  // 飞上去的那条在旧列表里一直空着（load 开始换以后才记，换回正在显示的视频时不记）
  if (hop && switching.value) flownId.value = String(to.params.id)
})

/* ---------- 共享元素过渡：从列表卡片飞进来、返回时缩回去（components/motion/hero.js） ---------- */

const root = ref(null)
const playerRef = ref(null)
/* 这一页是从卡片飞进来的：飞行期间播放器先藏着（照常挂载、加载、缓冲），落地时露出来并从头开播（:hold） */
const inbound = claimHero(route.params.id)
const heroHold = ref(!!inbound)
/* 从哪张卡片来的：返回到那一页、还是同一个视频时，播放器缩回那张卡片 */
const heroOrigin = inbound?.origin || null
onMounted(() => {
  inbound?.land(root.value?.firstElementChild, () => { heroHold.value = false })
})
/* 起飞那一刻的播放器：有画面就带上此刻的画面；还在加载就是占位的封面 */
function heroSource() {
  const p = playerRef.value?.heroSource?.()
  if (p?.el) return { ...p, cover: video.value?.cover || preview.value?.cover }
  const el = root.value?.firstElementChild
  // 加载中的占位：封面上压着 .ph-cv::after 的 rgba(0,0,0,.35)
  return el ? { el, cover: preview.value?.cover, dim: preview.value?.cover ? 0.35 : 0 } : null
}
onBeforeRouteLeave(to => {
  // 正在换视频（旧内容还留着）：按地址里的新视频算，和以前换视频时一样不缩回卡片
  armHeroBack(router, to, heroOrigin, heroSource, switching.value ? route.params.id : (video.value?.id ?? route.params.id))
})

/* ---------- 播完：下一个（替换当前记录） ---------- */

function playNext() {
  const n = nextItem.value
  if (!n) return
  rememberVideo(n.video)
  router.replace({ path: `/video/${encodeURIComponent(n.video.id)}`, query: n.query || {} })
}

/* 没有片源时「看相似推荐」：滚到相似推荐 */
/*
 * 桌面上：两栏时相似推荐本来就在右边（滚回顶上就是），单栏时滚到它上面留出页面顶部的留白；
 * 两种都让这一块轻轻亮一下（pingRelated），点了按钮总能看到落在哪儿
 */
const pingRelated = ref(false)
function scrollToRelated() {
  const s = scrollEl()
  const r = relatedEl.value
  if (!s || !r) return
  if (!related.value.length) toast('暂时没有相似推荐')
  let top = r.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop
  if (isDesktop.value) {
    top = twoCol.value ? 0 : Math.max(0, top - 24)
    // 两栏：右栏自己也滚回顶上
    if (twoCol.value) r.scrollTo({ top: 0, behavior: scrollBehavior() })
    pingRelated.value = false
    requestAnimationFrame(() => { pingRelated.value = true })
  }
  s.scrollTo({ top, behavior: scrollBehavior() })
}

/*
 * 桌面两栏：相似推荐在右栏自己滚，整页一般不滚（见桌面样式）。
 * 滚轮停在播放器、信息区上而整页滚不动时，转给右栏——在页面哪儿滚都能往下翻相似推荐。
 * 整页自己还能滚（左栏比一屏高）、指着的东西自己能滚（播放设置面板）、播放器全屏时照常。
 * 鼠标滚轮一格一大步：接着上一步还没滚到的位置往后算、平滑过去；触控板的连续小步直接跟手。
 */
const canScroll = (el, dy) => (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1)
let wheelTo = -1
let wheelAt = 0
function onPageWheel(e) {
  const r = relatedEl.value
  const s = root.value
  if (!twoCol.value || !r || !s || e.ctrlKey || e.defaultPrevented) return
  const t = e.target instanceof Element ? e.target : null
  if (!t || r.contains(t) || t.closest('.fs')) return
  let dy = e.deltaY
  if (e.deltaMode === 1) dy *= 40
  else if (e.deltaMode === 2) dy *= r.clientHeight
  if (!dy || Math.abs(dy) < Math.abs(e.deltaX) || canScroll(s, dy)) return
  for (let el = t; el && el !== s; el = el.parentElement) {
    if (canScroll(el, dy) && /auto|scroll/.test(getComputedStyle(el).overflowY)) return
  }
  const max = r.scrollHeight - r.clientHeight
  if (max <= 0) return
  const now = performance.now()
  const from = wheelTo >= 0 && now - wheelAt < 400 ? wheelTo : r.scrollTop
  wheelTo = Math.max(0, Math.min(max, from + dy))
  wheelAt = now
  r.scrollTo({ top: wheelTo, behavior: Math.abs(dy) >= 50 ? scrollBehavior() : 'auto' })
}

/* ---------- 观看记录 / 续播进度（服务端只记登录用户；本机都记） ---------- */

/* 直接打开播放页（刷新、书签）时，视频可能在登录状态校验完之前就开播了：等校验完再决定记不记 */
const authReady = () => (auth.ready ? Promise.resolve() : new Promise(resolve => {
  const stop = watch(() => auth.ready, ok => {
    if (!ok) return
    stop()
    resolve()
  })
}))

/* 播放器自己报 id：换视频时旧播放器卸载那一刻 video.value 已经是新视频了 */
async function onStarted(id) {
  await authReady()
  if (auth.loggedIn && !isDemoId(id)) addHistory(id, 0).catch(() => {})
}
let lastReport = ''
function onProgress({ id, sec, len, reason }) {
  setResume(id, sec, len)
  if (reason === 'tick' || !auth.loggedIn || isDemoId(id) || sec <= 3) return
  const s = Math.floor(sec)
  // 切后台紧接着关页面会报两次同一个位置，只发一次
  const key = `${id}:${s}`
  if (key === lastReport) return
  lastReport = key
  addHistory(id, s, { progressOnly: true, keepalive: reason === 'hide' }).catch(() => {})
}

/* ---------- 登录状态变了：重新取自己的赞 / 收藏 / 关注状态（未登录时接口给的都是 false） ---------- */

const session = computed(() => (auth.ready ? auth.user?.id ?? 0 : null))
/* 登录后「补做操作」和这里会同时要状态：同一个视频、同一个登录只请求一次 */
const inflight = new Map()
function syncState() {
  const v = video.value
  if (!v) return Promise.resolve()
  const key = `${v.id}|${session.value}`
  if (inflight.has(key)) return inflight.get(key)
  const p = Promise.allSettled([
    getVideo(v.id).then(d => {
      // 赞 / 收藏正在和服务端同步（见 interact）：那边会以服务端为准收尾，这里不去盖掉界面上刚点的
      if (String(video.value?.id) !== String(v.id) || reconciling === v.id) return
      video.value = { ...video.value, liked: !!d.liked, disliked: !!d.disliked, faved: !!d.faved, likeCount: d.likeCount, favCount: d.favCount }
      noteState(video.value)
    }),
    loadCreator(v)
  ]).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}
watch(session, (now, before) => {
  if (before !== null) syncState() // 启动时的首次校验不算
})

/* ---------- 赞 / 不喜欢 / 收藏：界面立刻变 → 请求一个一个发，直到服务端和界面上想要的一致 → 失败回到服务端确认过的状态 ---------- */

/*
 * 点一下界面立刻变（乐观更新）。上一个请求还没回来又点了（网慢时连点两下想「点亮再取消」）：不再悄悄忽略，界面照样跟着变，
 * 只是先不发；那个请求回来后，服务端的状态和界面上想要的不一样就再补发一次 { on: 想要的状态 }（接口是幂等的开 / 关），
 * 直到一致——连点两下的结果就是原样，和用户想的一样。
 * 赞和不喜欢互斥由服务端保证（点亮一个时另一个熄掉）；赞数以服务端返回的为准，收藏数接口不返回，按点的算。
 * 失败：回到服务端最后确认的状态，提示一下（toastError：登录过期时登录框已经弹出来了，不再提示）。
 */
const TOGGLE = { like: toggleVideoLike, dislike: toggleVideoDislike, fav: toggleVideoFav }
const FIELD = { like: 'liked', dislike: 'disliked', fav: 'faved' }
const COUNT = { like: 'likeCount', fav: 'favCount' }
/** 正在和服务端同步赞 / 收藏的视频 id（同一时间只有一个同步在跑） */
let reconciling = null

function patch(kind, on, into) {
  into[FIELD[kind]] = on
  if (COUNT[kind]) into[COUNT[kind]] = Math.max(0, (into[COUNT[kind]] ?? 0) + (on ? 1 : -1))
}
const pick = v => ({ liked: !!v.liked, disliked: !!v.disliked, faved: !!v.faved, likeCount: v.likeCount, favCount: v.favCount })
/* 记到 stores/videos.js：短视频页回来时同一条跟着变 */
const noteState = v => { if (v) videoStore.note(v.id, pick(v)) }

function interact(kind) {
  const v = video.value
  if (!v || switching.value) return
  // 未登录：弹登录框，登录后补做这一下
  if (!auth.requireLogin({ then: () => afterLogin(kind, v.id) })) return

  const next = !v[FIELD[kind]]
  // 赞和不喜欢互斥：点亮一个时，另一个若亮着就一起熄掉
  const other = next && kind === 'like' && v.disliked ? 'dislike' : next && kind === 'dislike' && v.liked ? 'like' : null
  const updated = { ...v }
  patch(kind, next, updated)
  if (other) patch(other, false, updated)
  video.value = updated
  // 没在同步：点之前的样子就是服务端确认过的状态，从它开始；在同步的话，那边每回来一个请求都会再对一遍
  if (reconciling == null) reconcile(v)
}

/** 下一个要发的请求：界面上想要的（want）和服务端的（srv）哪里不一样；一样了返回 null。先点亮（顺带熄掉互斥的那个，少发一次） */
function nextStep(want, srv) {
  if (!!want.faved !== srv.faved) return { kind: 'fav', on: !!want.faved }
  if (want.liked && !srv.liked) return { kind: 'like', on: true }
  if (want.disliked && !srv.disliked) return { kind: 'dislike', on: true }
  if (!want.liked && srv.liked) return { kind: 'like', on: false }
  if (!want.disliked && srv.disliked) return { kind: 'dislike', on: false }
  return null
}

/** base：开始同步时服务端确认过的状态（这一串点击之前界面上的样子） */
async function reconcile(base) {
  const id = base.id
  const same = () => String(video.value?.id) === String(id)
  const srv = { liked: !!base.liked, disliked: !!base.disliked, faved: !!base.faved, likeCount: base.likeCount ?? 0 }
  let favSent = false
  reconciling = id
  try {
    // 最多补发几次（每一下点击最多多一个请求；防止状态来回跳时停不下来）
    for (let n = 0; n < 8 && same(); n++) {
      const step = nextStep(video.value, srv)
      if (!step) break
      const res = await TOGGLE[step.kind](id, { on: step.on })
      if (step.kind === 'fav') {
        srv.faved = typeof res?.active === 'boolean' ? res.active : step.on
        favSent = true
      } else {
        // 服务端返回了两者的最新状态就以它为准（演示数据可能只给 active）
        const on = typeof res?.active === 'boolean' ? res.active : step.on
        srv[FIELD[step.kind]] = on
        if (on) srv[step.kind === 'like' ? 'disliked' : 'liked'] = false
        if (typeof res?.liked === 'boolean') srv.liked = res.liked
        if (typeof res?.disliked === 'boolean') srv.disliked = res.disliked
        if (typeof res?.likeCount === 'number') srv.likeCount = res.likeCount
      }
    }
    // 换了视频：已经发出去的照样生效，界面上已经不是它了
    if (!same()) return
    // 一致了：以服务端为准收尾（赞数用服务端的）
    video.value = { ...video.value, liked: srv.liked, disliked: srv.disliked, faved: srv.faved, likeCount: srv.likeCount }
    noteState(video.value)
    if (favSent) toast(srv.faved ? '已收藏' : '已取消收藏')
  } catch (e) {
    if (same()) {
      // 回到服务端最后确认的状态（收藏数按差了几个往回算）
      const cur = video.value
      const favCount = Math.max(0, (cur.favCount ?? 0) + (srv.faved === !!cur.faved ? 0 : srv.faved ? 1 : -1))
      video.value = { ...cur, liked: srv.liked, disliked: srv.disliked, faved: srv.faved, likeCount: srv.likeCount, favCount }
      noteState(video.value)
    }
    toastError(e)
  } finally {
    if (reconciling === id) reconciling = null
  }
}

/* 登录后补做：先拿到自己真实的状态，已经是点亮的就不再点（否则会把原本的赞 / 收藏取消掉） */
async function afterLogin(kind, id) {
  await syncState()
  const v = video.value
  if (!v || String(v.id) !== String(id)) return
  if (v[FIELD[kind]]) {
    if (kind === 'fav') toast('已收藏')
    return
  }
  interact(kind)
}

/* ---------- 底部操作栏的动效（和短视频右侧按钮同一套） ---------- */

/*
 * 按下立刻缩一下（CSS :active）；状态真的变了才弹：点亮是回弹 + 赞 / 收藏冒一圈小点并轻震，熄掉是轻轻一缩。
 * 没登录会先弹登录框，所以先记下「刚点过」，等状态真的变了再动（请求中连点也是每一下都变）；登录后补做的那一下不动。
 * fx[kind] = { kind: 'on' | 'off' | 'tap', key }：key 递增会重新挂上图标，连点时从头播。
 */
const fx = reactive({})
const rings = reactive({})
const tappedAt = {}
const TAP_FX_MS = 600
function playFx(id, kind) {
  fx[id] = { kind, key: (fx[id]?.key || 0) + 1 }
}
function tapAct(kind) {
  if (switching.value) return
  tappedAt[kind] = performance.now()
  interact(kind)
}
function tapShare() {
  if (switching.value) return
  playFx('share', 'tap')
  share({ title: video.value?.title })
}
for (const kind of ['like', 'fav', 'dislike']) {
  watch(() => !!video.value?.[FIELD[kind]], on => {
    if (performance.now() - (tappedAt[kind] ?? -Infinity) > TAP_FX_MS) return
    tappedAt[kind] = -Infinity
    playFx(kind, on ? 'on' : 'off')
    if (on && kind !== 'dislike') {
      rings[kind] = (rings[kind] || 0) + 1
      haptic()
    }
  })
}
const fxClass = id => (fx[id] ? `fx-${fx[id].kind}` : null)
function endFx(id, e) {
  if (e.target === e.currentTarget) fx[id] = null
}

/* ---------- 关注作者 ---------- */

/** 点了关注 / 取消关注：按钮回弹一下（动画播完清掉） */
const followPop = ref(false)
let followBusy = false
async function onFollow() {
  const c = creator.value
  if (!c || followBusy || switching.value) return
  if (!auth.requireLogin({ then: () => afterLoginFollow(c.id) })) return
  const next = !following.value
  following.value = next
  followPop.value = true
  if (next) haptic()
  followBusy = true
  try {
    const res = await toggleFollow(c.id, { on: next })
    const on = typeof res?.active === 'boolean' ? res.active : next
    if (creator.value?.id === c.id) {
      following.value = on
      if (typeof res?.followers === 'number' && creatorInfo.value) creatorInfo.value = { ...creatorInfo.value, followers: res.followers }
    }
    toast(on ? '已关注' : '已取消关注')
  } catch (e) {
    if (creator.value?.id === c.id) following.value = !next
    toastError(e)
  } finally {
    followBusy = false
  }
}
async function afterLoginFollow(id) {
  await syncState()
  if (creator.value?.id !== id) return
  if (following.value) toast('已关注')
  else onFollow()
}

const searchTag = t => { if (!switching.value) router.push({ path: '/search', query: { q: t } }) }

/* ---------- 「展开」只在放不下时出现（标签一行、简介三行） ---------- */

const tagList = ref(null)
const canExpand = ref(false)
const descEl = ref(null)
const canExpandDesc = ref(false)
function measure() {
  const t = tagList.value
  if (t && !tagsOpen.value) canExpand.value = t.scrollWidth > t.clientWidth + 1
  const d = descEl.value
  // 桌面上栏宽，分了段的简介收起时并成一段常常也放得下三行：照样给「展开」，展开看分段的原样
  if (d && !descOpen.value) canExpandDesc.value = d.scrollHeight > d.clientHeight + 1 || (isDesktop.value && /\n/.test(description.value))
  fitRelated()
}
/*
 * 桌面两栏：右栏自己滚，经典滚动条（Windows）会占掉右栏的宽度。量出滚动条有多宽（--r-sb），盒子往右边的留白里
 * 多伸出这么多，列表本身还是正好占满右栏、和左边对称（最多 12px：两边留白至少 24px，盒子本来就多伸出了 12px）
 */
function fitRelated() {
  const r = relatedEl.value
  if (!r) return
  const sb = twoCol.value ? Math.min(12, Math.round(r.offsetWidth - r.clientWidth)) : 0
  const v = sb >= 3 ? `${sb}px` : ''
  if (r.style.getPropertyValue('--r-sb') !== v) r.style.setProperty('--r-sb', v)
}
let ro = null
onMounted(() => {
  if ('ResizeObserver' in window) {
    ro = new ResizeObserver(() => measure())
    if (scroller.value) ro.observe(scroller.value)
    // 桌面布局上 .scroll 没有盒子（量不到大小）：整页的大小变了也重新量
    if (root.value) ro.observe(root.value)
    // 右栏出现 / 收起滚动条（内容区变窄 / 变宽）、高度变了：重新量滚动条
    if (relatedEl.value) ro.observe(relatedEl.value)
  }
})
watch(relatedEl, (el, old) => {
  if (old) ro?.unobserve(old)
  if (el) ro?.observe(el)
}, { flush: 'post' })
onBeforeUnmount(() => {
  ro?.disconnect()
  clearTimeout(keepTimer)
  clearTimeout(dimTimer)
  clearTimeout(staleTimer)
  clearTimeout(phSpinTimer)
})

/*
 * 展开 / 收起（标签、简介）：先量好切换前后的高度，再在这一小块上做一次高度过渡，
 * 下面的内容跟着平滑移动，不是一下子跳过去。减少动态效果时直接切换。
 */
const tagsEl = ref(null)
async function animateHeight(el, change) {
  if (!el || !el.animate || reducedMotion()) {
    change()
    return
  }
  // 上一次还没播完就又点：从当前看到的高度接着过渡
  const from = el.getBoundingClientRect().height
  el._heightAnim?.cancel()
  change()
  await nextTick()
  const to = el.getBoundingClientRect().height
  if (Math.abs(to - from) < 1) return
  el.style.overflow = 'hidden'
  const a = el.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: cssDuration('--dur-3'), easing: cssEasing('--ease-out') })
  el._heightAnim = a
  a.onfinish = a.oncancel = () => {
    if (el._heightAnim !== a) return
    el._heightAnim = null
    el.style.overflow = ''
  }
}
const toggleTags = () => animateHeight(tagsEl.value, () => { tagsOpen.value = !tagsOpen.value })
const toggleDesc = () => animateHeight(descEl.value, () => { descOpen.value = !descOpen.value })

/* iOS Safari 只有挂了 touchstart 监听的区域才会出现 :active 按压效果 */
const noop = () => {}

/* 桌面：鼠标点过的按钮（赞、收藏、全屏、换一批……）不留焦点，之后按空格还是播放 / 暂停（components/video/mouseFocus.js） */
const focusGuard = useMouseFocusGuard(root)
</script>

<template>
  <div
    ref="root"
    class="page video"
    :class="{ 'hero-hold': heroHold, switching, dim, v2: twoCol }"
    @touchstart.passive="noop"
    @wheel.passive="onPageWheel"
    @pointerdown.capture="focusGuard.onPointerDown"
    @focusin="focusGuard.onFocusIn"
  >
    <VideoPlayer
      v-if="video && !playerPh"
      ref="playerRef"
      :key="video.id"
      :video="video"
      :start="startSec"
      :next="nextItem"
      :hold="heroHold"
      :spin="phSpin"
      :keys="!switching"
      @back="back"
      @started="onStarted"
      @progress="onProgress"
      @next="playNext"
      @related="scrollToRelated"
    />
    <!-- 加载中 / 失败时的占位：有列表带过来的封面就先显示；保留返回键，用户随时能离开 -->
    <div v-else class="player-ph" :aria-busy="!failed">
      <Cover v-if="preview?.cover && !failed" class="ph-cv" v-bind="preview.cover" eager />
      <div v-if="phSpin" class="ph-spin" :style="phSpinStyle" aria-hidden="true" />
      <button type="button" class="ph-back hit-44" aria-label="返回" @click="back"><Icon name="chevL" /></button>
    </div>

    <div ref="scroller" class="scroll">
      <LoadState v-if="failed" :error="failed.error" :retry="failed.retry ? reload : null" />

      <template v-else-if="video">
        <section class="info">
          <h1 class="v-title">{{ video.title }}</h1>
          <div class="v-meta">
            <span>发行: {{ formatDate(video.publishedAt) }}</span>
            <span>播放: {{ formatCount(video.playCount) }}次</span>
            <span>收藏: {{ formatCount(video.favCount) }}次</span>
          </div>

          <!-- 作者：头像 + 名字进主页，右边关注 -->
          <div v-if="creator" class="au">
            <RouterLink class="au-link" :to="`/creator/${encodeURIComponent(creator.id)}`">
              <Cover class="au-av" v-bind="creator.avatar || {}" />
              <div class="au-who">
                <div class="au-nm">
                  <span>{{ creator.name || '未命名创作者' }}</span>
                  <Icon v-if="creatorInfo?.verified" name="verified" class="vf" />
                </div>
                <div class="au-sub">
                  <template v-if="creatorInfo?.followers != null">{{ formatCount(creatorInfo.followers) }} 粉丝</template>
                  <template v-else-if="creator.handle">@{{ creator.handle }}</template>
                </div>
              </div>
            </RouterLink>
            <button
              type="button"
              class="au-follow"
              :class="{ on: following, pop: followPop }"
              :aria-pressed="following"
              @click="onFollow"
              @animationend.self="followPop = false"
            >
              <template v-if="following">已关注</template>
              <template v-else><Icon name="plus" />关注</template>
            </button>
          </div>

          <!-- 简介：超过三行可以展开 -->
          <div v-if="description" class="desc" :class="{ open: descOpen }">
            <p ref="descEl" class="desc-t">{{ description }}</p>
            <button v-if="canExpandDesc || descOpen" type="button" class="more" :aria-expanded="descOpen" @click="toggleDesc">
              {{ descOpen ? '收起' : '展开' }}<Icon name="chevD" />
            </button>
          </div>

          <!-- 热门榜名次（目前没有榜单页，只是标识）、所属专题 -->
          <div v-if="video.rank || topicTo" class="v-chips">
            <span v-if="video.rank" class="rank"><Icon name="flame" class="fl" />热门榜 No.{{ video.rank }}</span>
            <RouterLink v-if="topicTo" class="topic" :to="topicTo">
              <span class="lb">专题</span><span class="nm">{{ video.topicName }}</span><Icon name="chevR" />
            </RouterLink>
          </div>

          <div v-if="tags.length" ref="tagsEl" class="v-tags" :class="{ open: tagsOpen }">
            <span class="lb">标签:</span>
            <div ref="tagList" class="list">
              <button v-for="t in tags" :key="t" type="button" class="tag" @click="searchTag(t)">{{ t }}</button>
            </div>
            <button v-if="canExpand || tagsOpen" type="button" class="more" :aria-expanded="tagsOpen" @click="toggleTags">
              {{ tagsOpen ? '收起' : '展开' }}<Icon name="chevD" />
            </button>
          </div>
        </section>

        <section ref="relatedEl" class="related" :class="{ ping: pingRelated }" @animationend.self="pingRelated = false">
          <div class="r-hd">
            <h2 class="r-t">相似推荐</h2>
            <button type="button" class="r-more" :class="{ spin: spinning }" @click="shuffle" @animationend="spinning = false">
              <Icon name="refresh" />换一批
            </button>
          </div>
          <!-- 每一批第一次出现时一条条错开升上来（最多错开前 8 条），返回再看同一批不重播 -->
          <div :key="relatedKey" class="r-list" :class="{ rise: riseRelated }">
            <RelatedVideo v-for="(v, i) in related" :key="v.id" :video="v" :away="flownId === String(v.id)" :style="{ '--i': Math.min(i, 7) }" />
            <div v-if="!related.length" class="r-empty">暂时没有相似推荐</div>
          </div>
          <!-- 桌面：列表到底了，就地换一批（不用回到顶上去点） -->
          <button v-if="isDesktop && related.length" type="button" class="r-foot" :class="{ spin: spinning }" @click="moreRelated" @animationend="spinning = false">
            <Icon name="refresh" />换一批
          </button>
        </section>
        <div class="pad-b" />
      </template>

      <!-- 加载中：信息区骨架（有列表带过来的标题就先显示标题） -->
      <template v-else>
        <div class="info" aria-hidden="true">
          <h1 v-if="preview?.title" class="v-title">{{ preview.title }}</h1>
          <div v-else class="sk sk-t" />
          <div class="sk sk-m" />
          <div class="au">
            <div class="au-av sk" />
            <div class="au-who">
              <div class="sk sk-l" style="width: 96px" />
              <div class="sk sk-s" style="width: 64px" />
            </div>
            <!-- 桌面：作者右边那一排操作按钮的位置 -->
            <div v-if="isDesktop" class="sk-acts"><div class="sk" /><div class="sk" /><div class="sk" /></div>
          </div>
          <div class="sk sk-m" style="width: 70%" />
          <div v-for="i in 3" :key="i" class="sk-row">
            <div class="sk sk-cv" />
            <div class="sk-col">
              <div class="sk sk-l" />
              <div class="sk sk-s" style="width: 50%" />
            </div>
          </div>
        </div>
        <!-- 桌面：相似推荐的骨架（两栏时在右栏，单栏时在信息下面；上面那三行手机的骨架桌面上不显示） -->
        <div v-if="isDesktop" class="sk-side" aria-hidden="true">
          <div class="sk sk-h" />
          <div class="sk-list">
            <div v-for="i in 8" :key="i" class="sk-row">
              <div class="sk sk-cv" />
              <div class="sk-col">
                <div class="sk sk-l" />
                <div class="sk sk-l" style="width: 70%" />
                <div class="sk sk-s" style="width: 40%" />
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!--
      操作栏本身一直留着（换视频等新内容时在这里变暗、再就地亮起来）；数字按视频 id 重新挂上：换视频时直接换成新视频的，
      不会像点了赞那样翻过去
    -->
    <nav v-if="video" class="acts" :class="{ 'acts-in': actsIn }" aria-label="视频操作" @animationend.self="actsIn = false">
      <button type="button" :class="{ on: video.liked }" :aria-pressed="!!video.liked" :aria-label="`点赞 ${video.likeCount ?? 0}`" @click="tapAct('like')">
        <span class="ico">
          <Icon :key="fx.like?.key || 0" name="thumbUp" :class="fxClass('like')" @animationend="endFx('like', $event)" />
          <ActBurst v-if="rings.like" :key="rings.like" @done="rings.like = 0" />
        </span>
        <RollNum :key="video.id" :value="formatCount(video.likeCount)" :n="video.likeCount ?? 0" />
      </button>
      <button type="button" :class="{ on: video.disliked }" :aria-pressed="!!video.disliked" @click="tapAct('dislike')">
        <span class="ico"><Icon :key="fx.dislike?.key || 0" name="thumbDown" :class="fxClass('dislike')" @animationend="endFx('dislike', $event)" /></span>
        <span>不喜欢</span>
      </button>
      <button type="button" :class="{ on: video.faved }" :aria-pressed="!!video.faved" :aria-label="`收藏 ${video.favCount ?? 0}`" @click="tapAct('fav')">
        <span class="ico">
          <Icon :key="fx.fav?.key || 0" name="heart" :class="fxClass('fav')" @animationend="endFx('fav', $event)" />
          <ActBurst v-if="rings.fav" :key="rings.fav" @done="rings.fav = 0" />
        </span>
        <RollNum :key="video.id" :value="formatCount(video.favCount)" :n="video.favCount ?? 0" />
      </button>
      <button type="button" @click="tapShare">
        <span class="ico"><Icon :key="fx.share?.key || 0" name="shareNodes" :class="fxClass('share')" @animationend="endFx('share', $event)" /></span>
        <span>分享</span>
      </button>
    </nav>
  </div>
</template>

<style scoped>
.page.video { background: var(--bg); }
/* 封面正从列表飞过来：播放器（或加载中的占位）先藏着，落地时由浮层原样接上 */
.video.hero-hold > .player, .video.hero-hold > .player-ph { opacity: 0; }
/*
 * 换视频、旧内容还留着的那一会儿：旧播放器（重播、下一个、控制栏）、信息区、「换一批」和底部操作栏不接手指，
 * 返回键照常能点；相似推荐照样能点（换成点的那一个）
 */
.video.switching > .acts, .video.switching > .player, .video.switching > .player :deep(*),
.video.switching .info, .video.switching .r-hd { pointer-events: none; }
.video.switching > .player.ui-on :deep(.back) { pointer-events: auto; }
/*
 * 等了 0.25 秒新内容还没回来：旧的信息区、相似推荐、操作栏变暗；新内容回来时（同一个元素里换了内容）就地亮起来，
 * 骨架屏顶上来时也是从暗处亮起来。很快回来的话还没开始变暗就换好了，什么也看不到
 */
.video > .scroll, .video > .acts { transition: opacity var(--dur-2) var(--ease-out); }
.video.dim > .scroll, .video.dim > .acts { opacity: .4; transition-duration: var(--dur-3); }
/* 骨架屏撤掉了旧的操作栏：新内容回来时操作栏淡入 */
.acts.acts-in { animation: m-fade var(--dur-2) var(--ease-out); }

.player-ph { position: relative; flex: none; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; background: #000; }
.ph-cv { position: absolute; inset: 0; filter: var(--media); }
.ph-cv::after { content: ''; position: absolute; inset: 0; background: rgba(0, 0, 0, .35); }
/* 和播放器的缓冲转圈（.spinner）一样大、一样等 0.25 秒还在加载才淡入（phSpin）：接口很快回来时不闪，换成播放器时大小不跳 */
.ph-spin {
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
  animation: rot .8s linear infinite, ph-spin-in var(--dur-2) var(--ease-out);
}
@keyframes ph-spin-in { from { opacity: 0; } }
.ph-back { position: absolute; left: 6px; top: 6px; display: grid; place-items: center; width: 40px; height: 40px; color: #fff; }
.ph-back svg { width: 24px; height: 24px; stroke-width: 2.6; filter: drop-shadow(0 1px 3px rgba(0, 0, 0, .5)); }

/* ---------- 标题 / 数据 / 标签 ---------- */
.info { padding: 14px 14px 0; }
.v-title { font-size: 17px; font-weight: 700; line-height: 25px; word-break: break-all; }
.v-meta { display: grid; grid-template-columns: repeat(3, 1fr); column-gap: 8px; margin-top: 8px; color: var(--t2); font-size: 13px; line-height: 20px; }
.v-meta span { white-space: nowrap; }

/* ---------- 作者 ---------- */
.au { display: flex; align-items: center; gap: 10px; margin-top: 12px; }
.au-link { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; }
.au-av { flex: none; width: 38px; height: 38px; border-radius: 50%; filter: var(--media); }
.au-who { display: flex; flex: 1; flex-direction: column; justify-content: center; gap: 3px; min-width: 0; }
.au-nm { display: flex; align-items: center; gap: 4px; min-width: 0; }
.au-nm span { overflow: hidden; font-size: 15px; font-weight: 600; line-height: 20px; white-space: nowrap; text-overflow: ellipsis; }
.au-nm .vf { width: 14px; height: 14px; }
.au-sub { overflow: hidden; color: var(--t2); font-size: 12px; line-height: 16px; white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.au-follow {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  gap: 3px;
  height: 30px;
  padding: 0 14px 0 11px;
  border-radius: 15px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 13px;
  font-weight: 700;
}
.au-follow::after { content: ''; position: absolute; inset: -7px -4px; }
.au-follow svg { width: 13px; height: 13px; stroke-width: 3; }
.au-follow.on { padding: 0 13px; background: var(--chip); box-shadow: inset 0 0 0 1px var(--bdr-md); color: var(--t2); font-weight: 500; }
.au-follow { transition: transform var(--dur-2) var(--ease-spring); }
.au-follow:active { transform: scale(var(--press-scale)); transition: transform var(--dur-1) var(--ease-out); }
/* 关注 / 取消关注：先缩一下再回弹到位，盖住文字和底色的切换 */
.au-follow.pop { animation: follow-pop var(--dur-3) var(--ease-out); }
@keyframes follow-pop {
  0% { transform: scale(.86); }
  55% { transform: scale(1.06); }
  100% { transform: scale(1); }
}

/* ---------- 简介 ---------- */
.desc { margin-top: 10px; }
.desc-t {
  display: -webkit-box;
  overflow: hidden;
  color: var(--t3);
  font-size: 13px;
  line-height: 20px;
  overflow-wrap: break-word;
  word-break: break-word;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}
/* 收起时分段并成一段（空行不占折叠的行数），展开后按原样分段 */
.desc.open .desc-t { display: block; white-space: pre-line; -webkit-line-clamp: unset; }
.desc .more { margin-top: 2px; }

/* ---------- 热门榜 / 所属专题 ---------- */
.v-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.rank, .topic {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  height: 28px;
  padding: 0 11px;
  border: 1px solid var(--line-strong);
  border-radius: 14px;
  background: var(--rank-bg);
  font-size: 13px;
}
.rank { color: var(--t1); font-weight: 700; }
.rank .fl { width: 12px; height: 14px; }
.topic { position: relative; color: var(--t1); }
.topic::after { content: ''; position: absolute; inset: -8px -2px; }
.topic .lb { flex: none; color: var(--t2); }
.topic .nm { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.topic svg { width: 12px; height: 12px; margin-right: -3px; color: var(--t2); stroke-width: 2.6; }
.topic:active { background: var(--line); }

.v-tags { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
.v-tags .lb { flex: none; color: var(--t2); font-size: 13px; }
.v-tags .list { display: flex; flex: 1; gap: 7px; min-width: 0; overflow: hidden; }
.v-tags.open { align-items: flex-start; }
.v-tags.open .lb { line-height: 24px; }
.v-tags.open .list { flex-wrap: wrap; }
/*
 * 标签只有 24px 高：能点的范围上下撑到 44px（左右只撑到间距的一半）。收起时标签那一行 overflow: hidden，
 * 给它上下各 10px 的内边距（再用负外边距收回，排版不变），撑出去的部分在裁切范围里；展开（折行）时上下只撑到行距的一半
 */
.v-tags .list { padding: 10px 0; margin: -10px 0; }
.tag { position: relative; flex: none; height: 24px; padding: 0 11px; border-radius: 12px; background: var(--chip); color: var(--t-tag); font-size: 12px; }
.tag::after { content: ''; position: absolute; inset: -10px -3px; }
.v-tags.open .tag::after { inset: -3px; }
.tag:active { background: var(--ctrl); }
.more { position: relative; display: flex; flex: none; align-items: center; gap: 2px; height: 24px; color: var(--t1); font-size: 13px; font-weight: 500; }
.more::after { content: ''; position: absolute; inset: -10px -6px; }
.more svg { width: 13px; height: 13px; stroke-width: 2.6; transition: transform var(--dur-3) var(--ease-in-out); }
.v-tags.open .more svg, .desc.open .more svg { transform: rotate(180deg); }

/* ---------- 相似推荐 ---------- */
.related { margin-top: 16px; padding: 4px 0 6px; border-radius: 14px 14px 0 0; background: var(--panel); }
.r-hd { display: flex; align-items: center; justify-content: space-between; height: 48px; padding: 0 14px 0 12px; }
.r-t { display: flex; align-items: center; gap: 6px; font-size: 16px; font-weight: 600; }
.r-t::before { content: ''; width: 3px; height: 16px; border-radius: 2px; background: var(--accent); }
.r-more { position: relative; display: flex; align-items: center; gap: 4px; color: var(--t1); font-size: 13px; }
.r-more svg { width: 13px; height: 13px; }
.r-more::after { content: ''; position: absolute; inset: -12px -10px; }
.r-list { display: flex; flex-direction: column; gap: 14px; }
/* 一条条错开升上来（--i 由模板给，最多错开前 8 条）；不挡点击 */
.r-list.rise > * { animation: m-rise var(--dur-3) var(--ease-out) backwards; animation-delay: calc(var(--i, 0) * var(--stagger)); }
.r-empty { padding: 18px 0 24px; color: var(--t2); font-size: 13px; text-align: center; }

/* ---------- 底部操作栏 ---------- */
.acts {
  display: grid;
  flex: none;
  grid-template-columns: repeat(4, 1fr);
  height: calc(56px + var(--safe-b));
  padding-bottom: var(--safe-b);
  border-top: 1px solid var(--line);
  background: var(--bg);
}
.acts button { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; color: var(--t2); font-size: 11px; font-variant-numeric: tabular-nums; transition: color var(--dur-1) var(--ease-out); }
/* 图标外面包一层：按压缩放在外层，状态动画在图标上，两者叠加互不打断 */
.acts .ico { position: relative; display: block; width: 23px; height: 23px; transition: transform var(--dur-2) var(--ease-spring); }
.acts button:active .ico { transform: scale(var(--press-scale-sm)); transition: transform var(--dur-1) var(--ease-out); }
/* 填充用 fill-opacity 过渡（fill 从 none 到颜色没法渐变） */
.acts svg { width: 23px; height: 23px; fill: currentColor; fill-opacity: 0; stroke-width: 1.8; transition: fill-opacity var(--dur-1) var(--ease-out); }
.acts .on { color: var(--t1); }
.acts .on svg { fill-opacity: 1; }
/* 点亮：先缩一下再回弹放大；熄掉：轻轻一缩；分享：小弹一下 */
.acts svg.fx-on { animation: act-on var(--dur-3) var(--ease-out); }
.acts svg.fx-off { animation: act-off var(--dur-2) var(--ease-out); }
.acts svg.fx-tap { animation: act-tap var(--dur-3) var(--ease-spring); }
@keyframes act-on {
  0% { transform: scale(.6); }
  50% { transform: scale(1.22); }
  100% { transform: scale(1); }
}
@keyframes act-off {
  50% { transform: scale(.82); }
}
@keyframes act-tap {
  from { transform: scale(.82); }
}

/* ---------- 骨架 ---------- */
.sk { border-radius: 6px; background: var(--sk); animation: sk 1.2s ease-in-out infinite; }
.au-av.sk { border-radius: 50%; }
.sk-t { height: 22px; width: 82%; }
.sk-m { height: 14px; margin-top: 12px; }
.sk-l { height: 15px; }
.sk-s { height: 12px; }
.sk-row { display: flex; gap: 11px; margin-top: 18px; }
.sk-cv { flex: none; width: 142px; aspect-ratio: 16 / 10; border-radius: 7px; }
.sk-col { display: flex; flex: 1; flex-direction: column; gap: 8px; padding-top: 2px; }
@keyframes sk { 50% { opacity: .5; } }
@media (prefers-reduced-motion: reduce) {
  .sk, .ph-spin { animation: none; }
  /* 变暗 / 亮起来直接到位（极短的过渡也会先画一帧暗的新内容） */
  .video > .scroll, .video > .acts { transition: none; }
}

/* iOS 14 / 安卓 WebView 87 不认 aspect-ratio（Safari 15、Chrome 88 才有）：里面全是绝对定位的东西，高度会是 0，用 ::before 的 padding 撑出同样的比例 */
@supports not (aspect-ratio: 1 / 1) {
  .player-ph::before { content: ''; display: block; padding-top: 56.25%; }
  .sk-cv::before { content: ''; display: block; padding-top: 62.5%; }
}

/*
 * ---------- 桌面布局（窗口 ≥ 1024px）----------
 * 整页（.page.video）是一个网格、自己滚动：播放器跟着内容一起滚走（和视频网站一样）。.scroll、.info 不再是盒子
 * （display: contents），标题、数据、作者、简介……直接排进网格的各行；手机上的底部操作栏变成作者那一行右边的一排按钮。
 *   单栏：播放器 → 标题 → 数据 → 作者 + 操作 → 简介 → 热门榜 / 专题 → 标签 → 相似推荐（紧凑的两列）
 *   两栏（.v2，页面够宽，见 components/video/deskLayout.js）：右栏是相似推荐，绝对定位在右栏里、从播放器顶上到窗口底，
 *   不撑高左栏的任何一行；列表比这一栏长时在栏里自己滚（播放器和信息不跟着滚走）。
 * 列宽：左栏（播放器）宽 --v-main = min(能给的宽, (窗口高 − 顶栏 − 170px) × 16/9)，至少 480px——整个播放器连同标题都在
 * 一屏里；左右两边的留白 --v-gut 把两栏（连同中间 24px）一起居中，内容最宽 --desk-max。左栏里再分出一列 auto 给操作按钮
 * （按钮多宽就多宽），作者占剩下的。百分比都按页面去掉滚动条的宽度算。数改了要同步 deskLayout.js（hero 估计落点用）。
 */
@media (min-width: 1024px) {
  .page.video {
    --v-in: calc(min(100%, var(--desk-max)) - 2 * var(--desk-pad));
    --v-aside: 0px;
    --v-main: min(calc(var(--v-in) - var(--v-aside)), max(480px, calc((100vh - var(--desk-top) - 170px) * 16 / 9)));
    --v-gut: max(var(--desk-pad), calc((100% - var(--v-main) - var(--v-aside)) / 2));
    display: grid;
    grid-template-columns: [full-start] var(--v-gut) [main-start] minmax(0, 1fr) [acts-start] auto [acts-end main-end] var(--v-gut) [full-end];
    /*
     * 每一行按内容的高度（max-content）：页面本身高度是定的，auto 行在内容比页面高时会被压扁——
     * 播放器 overflow: hidden，最小高度算 0，会被压到比自己矮、标题跑到播放器后面去
     */
    grid-auto-rows: max-content;
    align-content: start;
    padding: 24px 0 0;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    /* 细的深色滚动条（和 styles/base.css 里桌面的 .scroll 一样） */
    scrollbar-width: thin;
    scrollbar-color: var(--sb) transparent;
  }
  .page.video::-webkit-scrollbar { width: 10px; height: 10px; }
  .page.video::-webkit-scrollbar-track, .page.video::-webkit-scrollbar-corner { background: transparent; }
  .page.video::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 5px; background: var(--sb) padding-box; }
  .page.video::-webkit-scrollbar-thumb:hover { background-color: var(--sb-hover); }
  .page.video.v2 {
    --v-side: clamp(360px, 28%, 400px);
    --v-aside: calc(24px + var(--v-side));
    grid-template-columns:
      [full-start] var(--v-gut) [main-start] minmax(0, 1fr) [acts-start] auto [acts-end main-end]
      24px [side-start] var(--v-side) [side-end] var(--v-gut) [full-end];
  }

  /* 拆开的两层：子元素直接排进网格（变暗改在各行上做，见下面） */
  .video > .scroll, .video .info:not([aria-hidden]) { display: contents; }
  .video.dim > .scroll { opacity: 1; }
  .video > .player, .video > .player-ph { grid-column: main; grid-row: 1; min-width: 0; }
  .player-ph { border-radius: 12px; }
  .ph-back { left: 12px; top: 12px; border-radius: 50%; }
  /* 和播放器的缓冲转圈（桌面上 44px）一样大 */
  .ph-spin { width: 44px; height: 44px; margin: -22px 0 0 -22px; }

  .v-title { grid-column: main; grid-row: 2; min-width: 0; margin-top: 16px; font-size: 20px; font-weight: 600; line-height: 28px; word-break: normal; overflow-wrap: break-word; }
  .v-meta { grid-column: main; grid-row: 3; display: flex; flex-wrap: wrap; gap: 0 20px; margin-top: 4px; }
  .info:not([aria-hidden]) > .au { grid-column: main-start / acts-start; grid-row: 4; align-self: center; min-width: 0; margin: 16px 24px 0 0; }
  .desc { grid-column: main; grid-row: 5; min-width: 0; margin-top: 16px; padding: 12px 16px; border-radius: 12px; background: var(--chip); }
  .v-chips { grid-column: main; grid-row: 6; min-width: 0; margin-top: 16px; }
  .v-tags { grid-column: main; grid-row: 7; min-width: 0; margin-top: 14px; }
  .related { grid-column: main; grid-row: 8; min-width: 0; margin-top: 36px; padding: 0; border-radius: 0; background: none; }
  .pad-b { grid-column: main; grid-row: 9; height: 48px; }
  /* 加载失败 / 视频不存在：说明和「重试」放在黑色的播放器占位正中（和播放器里的提示一个位置），不在下面空着一大块 */
  .video .empty { position: relative; z-index: 1; grid-column: main; grid-row: 1; align-self: center; padding: 0 24px; color: rgba(255, 255, 255, .78); }
  .video .empty :deep(.retry) { height: 34px; margin-top: 16px; padding: 0 20px; border-radius: 17px; background: rgba(255, 255, 255, .14); color: #fff; font-size: 14px; }

  /* ---- 作者 ---- */
  .au { gap: 12px; }
  .au-link { flex: 0 1 auto; gap: 12px; }
  .au-av { width: 40px; height: 40px; }
  .au-who { gap: 2px; }
  .au-nm span { font-size: 16px; line-height: 22px; }
  .au-nm .vf { width: 15px; height: 15px; }
  .au-sub { font-size: 13px; line-height: 18px; }
  .au-follow { height: 36px; margin-left: 12px; padding: 0 18px 0 14px; border-radius: 18px; font-size: 14px; }
  .au-follow.on { padding: 0 18px; }
  .au-follow svg { width: 14px; height: 14px; }
  .au-follow::after { display: none; }

  /* ---- 操作：作者那一行右边的一排胶囊按钮（赞 | 不喜欢 连成一个） ---- */
  .video > .acts {
    grid-column: acts;
    grid-row: 4;
    align-self: center;
    display: flex;
    gap: 8px;
    height: auto;
    margin-top: 16px;
    padding: 0;
    border-top: 0;
    background: none;
  }
  .acts button { flex-direction: row; gap: 6px; height: 36px; padding: 0 16px 0 12px; border-radius: 18px; background: var(--field); color: var(--t1); font-size: 14px; font-weight: 500; white-space: nowrap; }
  .acts .ico, .acts svg { width: 20px; height: 20px; }
  .acts button:first-child { padding-right: 14px; border-radius: 18px 0 0 18px; }
  .acts button:nth-child(2) { position: relative; margin-left: -8px; padding: 0 14px 0 13px; border-radius: 0 18px 18px 0; }
  .acts button:nth-child(2)::before { content: ''; position: absolute; left: 0; top: 9px; bottom: 9px; width: 1px; background: var(--bdr-hi); }
  /* 「不喜欢」只留图标（字给读屏，按钮的名字不变） */
  .acts button:nth-child(2) > span:last-child { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

  /* ---- 简介 / 榜单 / 标签 ---- */
  .desc-t { color: var(--t3); font-size: 14px; line-height: 22px; }
  .desc .more { margin-top: 6px; }
  .rank, .topic { height: 32px; padding: 0 13px; border-radius: 16px; font-size: 14px; }
  .topic::after { display: none; }
  .v-tags .lb { font-size: 14px; }
  .v-tags.open .lb { line-height: 28px; }
  .v-tags .list { gap: 8px; }
  .tag { height: 28px; padding: 0 12px; border-radius: 14px; font-size: 13px; }
  .more { height: 28px; font-size: 14px; }
  /* 鼠标用不着撑大的点按范围（悬停的范围也跟着变大会显得怪） */
  .v-tags .list { padding: 0; margin: 0; }
  .tag::after, .more::after { display: none; }

  /* ---- 相似推荐：单栏时在信息下面排成两列；两栏时在右栏 ---- */
  .r-hd { height: 40px; margin-bottom: 8px; padding: 0; }
  .r-t { font-size: 16px; line-height: 24px; }
  .r-more { height: 32px; margin-right: -12px; padding: 0 12px; border-radius: 16px; font-size: 14px; }
  .r-more svg { width: 14px; height: 14px; }
  .r-more::after { display: none; }
  .r-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 4px 24px; }
  .r-empty { grid-column: 1 / -1; padding: 40px 0; font-size: 14px; }
  /*
   * 两栏：右栏从播放器顶上一直到窗口底（左栏比一屏高时和左栏一样高），相似推荐在里面自己滚——往下翻的时候播放器和信息
   * 一直留在原处，整页一般不滚，不会只剩右边一列、左边空着一大块（在左边滚滚轮也是翻右栏，见 onPageWheel）。
   * 盒子往上、往左右各多伸出 12px，「换一批」、悬停的浅底、「看相似推荐」的亮底不会被滚动区裁掉；右边再让出滚动条的宽度
   * （--r-sb，见 fitRelated），列表还是正好占满右栏。标题那一行收矮成 24px：字的顶边、竖条的顶边和播放器的顶边对齐。
   * 骨架照同样的位置排、超出一屏的裁掉（加载中整页也不出滚动条）。
   */
  .v2 .related, .v2 .sk-side {
    position: absolute;
    top: -12px;
    bottom: 0;
    left: -12px;
    right: calc(-12px - var(--r-sb, 0px));
    grid-column: side;
    grid-row: 1 / 10;
    min-height: calc(100vh - var(--desk-top) - 12px);
    margin: 0;
    padding: 8px 12px 24px;
  }
  .v2 .related { overflow-x: hidden; overflow-y: auto; scrollbar-width: thin; scrollbar-color: var(--sb) transparent; }
  .v2 .related::-webkit-scrollbar { width: 10px; height: 10px; }
  .v2 .related::-webkit-scrollbar-track, .v2 .related::-webkit-scrollbar-corner { background: transparent; }
  .v2 .related::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 5px; background: var(--sb) padding-box; }
  .v2 .related::-webkit-scrollbar-thumb:hover { background-color: var(--sb-hover); }
  .v2 .sk-side { overflow: hidden; }
  .v2 .r-hd { height: 24px; margin-bottom: 16px; }
  .v2 .sk-side .sk-h { height: 16px; margin: 4px 0 20px; }
  .v2 .r-list { display: flex; flex-direction: column; gap: 4px; }
  /* 列表最后的「换一批」：安静的一条描边按钮 */
  .r-foot {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    max-width: 400px;
    height: 36px;
    margin: 12px auto 0;
    border: 1px solid var(--line-strong);
    border-radius: 18px;
    color: var(--t2);
    font-size: 14px;
  }
  .r-foot svg { width: 14px; height: 14px; }
  .video.switching .r-foot { pointer-events: none; }
  /* 「看相似推荐」：这一块的底子亮一下再暗下去（只动透明度） */
  .related { position: relative; }
  .v2 .related { position: absolute; }
  .related::before { content: ''; position: absolute; inset: -8px -12px 0; border-radius: 16px; background: var(--bdr-sm); opacity: 0; pointer-events: none; }
  .v2 .related::before { inset: 0 0 12px; }
  .related.ping::before { animation: r-ping 1.2s var(--ease-out); }
  @keyframes r-ping { 18% { opacity: 1; } 100% { opacity: 0; } }

  /* ---- 换视频、等新内容的那一会儿：桌面上 .scroll 没有盒子，变暗改在各行上 ---- */
  .video .info > *, .video .related { transition: opacity var(--dur-2) var(--ease-out); }
  .video.dim .info > *, .video.dim .related { opacity: .4; transition-duration: var(--dur-3); }

  /* ---- 骨架：信息区按桌面的样子排（标题、数据、作者 + 右边的按钮、简介），相似推荐的骨架另外一块 ---- */
  .info[aria-hidden] { grid-column: main; grid-row: 2; min-width: 0; padding: 0; }
  .info[aria-hidden] .sk-t { height: 24px; width: 64%; margin: 18px 0 2px; }
  .info[aria-hidden] .sk-m { height: 14px; width: 36%; margin-top: 12px; }
  .info[aria-hidden] .au { margin-top: 18px; }
  .info[aria-hidden] .au ~ .sk-m { height: 64px; margin-top: 18px; border-radius: 12px; }
  .info[aria-hidden] .sk-row { display: none; }
  .sk-acts { display: flex; flex: none; gap: 8px; }
  .sk-acts .sk { width: 88px; height: 36px; border-radius: 18px; }
  .sk-acts .sk:first-child { width: 124px; }
  .sk-side { grid-column: main; grid-row: 8; min-width: 0; margin-top: 36px; }
  .sk-side .sk-h { width: 88px; height: 20px; margin: 10px 0 18px; }
  .sk-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 4px 24px; }
  .v2 .sk-list { display: flex; flex-direction: column; gap: 4px; }
  .sk-side .sk-row { gap: 12px; margin: 0; padding: 6px 0; }
  .sk-side .sk-cv { width: 168px; aspect-ratio: 16 / 9; border-radius: 8px; }
  .sk-side .sk-col { gap: 8px; padding-top: 2px; }
  .sk-side .sk-l { height: 14px; }
}
@media (min-width: 1024px) and (hover: hover) {
  .acts button { transition: color var(--dur-1) var(--ease-out), background-color var(--dur-2) var(--ease-out); }
  .acts button:hover { background: var(--soft-hover); }
  .au-follow { transition: transform var(--dur-2) var(--ease-spring), background-color var(--dur-2) var(--ease-out), color var(--dur-2) var(--ease-out); }
  .au-follow:hover { background: var(--accent-hover); }
  .au-follow.on:hover { background: var(--ctrl); color: var(--t3); }
  .au-sub { transition: color var(--dur-2) var(--ease-out); }
  .au-link:hover .au-sub { color: var(--t3); }
  .tag, .topic, .r-more, .r-foot, .ph-back { transition: background-color var(--dur-2) var(--ease-out), color var(--dur-2) var(--ease-out); }
  .tag:hover { background: var(--ctrl); color: var(--t3); }
  .topic:hover, .r-more:hover { background: var(--line); }
  .r-foot:hover { background: var(--line); color: var(--t1); }
  .ph-back:hover { background: rgba(255, 255, 255, .12); }
  .video .empty :deep(.retry:hover) { background: rgba(255, 255, 255, .22); color: #fff; }
  .more { transition: opacity var(--dur-2) var(--ease-out); }
  .more:hover { opacity: .72; }
}
@media (min-width: 1024px) and (prefers-reduced-motion: reduce) {
  .video .info > *, .video .related { transition: none; }
}
@media (min-width: 1024px) {
  @supports not (aspect-ratio: 1 / 1) {
    .sk-side .sk-cv::before { padding-top: 56.25%; }
  }
  /* 有工具栏会伸缩的浏览器（平板横屏）：右栏按实际看得见的高度到底，不比页面长出一截（整页不出滚动） */
  @supports (height: 100dvh) {
    .v2 .related, .v2 .sk-side { min-height: calc(100dvh - var(--desk-top) - 12px); }
  }
}
</style>
