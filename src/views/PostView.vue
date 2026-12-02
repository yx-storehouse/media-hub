<script>
/*
 * 返回恢复：详情页不常驻（不在 KeepAlive 里），点进作者主页 / 视频 / 话题再按返回时，用离开前存下的
 * 帖子内容和滚动位置原样放回：不重新加载、不回到顶部，也不再记一次阅读。
 * 只在「返回到这条历史记录」时恢复（history.state.forward 有值）；重新点进来是全新的一页。
 */
const snapshots = new Map()
const SNAPSHOT_TTL = 10 * 60 * 1000
const SNAPSHOT_MAX = 8

/* 同一次打开 App 里每篇帖子只记一次阅读：读过的 id 记在 sessionStorage（取不到就只记在内存里） */
const READ_KEY = 'reel:read-posts'
const READ_MAX = 500
let readIds = null
function readSet() {
  if (!readIds) {
    try {
      readIds = new Set(JSON.parse(sessionStorage.getItem(READ_KEY) || '[]').map(String))
    } catch {
      readIds = new Set()
    }
  }
  return readIds
}
function setRead(id, on) {
  const s = readSet()
  if (on) s.add(String(id))
  else s.delete(String(id))
  try {
    sessionStorage.setItem(READ_KEY, JSON.stringify([...s].slice(-READ_MAX)))
  } catch { /* 存不了就只在内存里记 */ }
}
</script>

<script setup>
import { ref, shallowRef, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, onBeforeRouteUpdate, RouterLink } from 'vue-router'
import { getPost, viewPost, toggleFollow } from '@/api'
import { errorText, MSG } from '@/api/http'
import { useAuthStore } from '@/stores/auth'
import { usePostStore } from '@/stores/posts'
import { useBack } from '@/composables/useBack'
import { toast, toastError } from '@/composables/useToast'
import { share } from '@/composables/useShare'
import { usePageTitle } from '@/composables/usePageTitle'
import { formatCount } from '@/utils/format'
import { linkify } from '@/components/community/linkify'
import { setPostFav, favBusy } from '@/components/community/favQueue'
import LoadState from '@/components/common/LoadState.vue'
import Cover from '@/components/Cover.vue'
import Icon from '@/components/Icon.vue'
import ImageViewer from '@/components/ImageViewer.vue'
import UnfollowSheet from '@/components/creator/UnfollowSheet.vue'
import FollowBtn from '@/components/creator/FollowBtn.vue'
import ActBurst from '@/components/video/ActBurst.vue'
import RollNum from '@/components/video/RollNum.vue'
import { rememberVideo } from '@/components/video/preview'
import { haptic, reducedMotion } from '@/utils/motion'
import { cameBack, pop, vRise, dur, ease } from '@/components/home/motion'
import { useScrollEdge } from '@/components/motion/scrollEdge'
import { isDesktop } from '@/composables/useDesktop'

/*
 * 帖子详情：作者栏（关注）→ 标题、关联视频（紧跟标题）、正文、配图、话题、发布时间 →「下一篇」，底部是阅读数 / 分享 / 收藏。
 * 收藏状态和阅读数放在 stores/posts.js，社区列表（常驻）读同一份，返回列表时两边一致。
 * 配图点开是全屏大图（左右滑、双指 / 双击放大）；正文里的网址、邮箱、电话可以点。
 * 桌面布局（≥ 1024px）：作者栏和正文是居中的一栏（--desk-col），阅读数 / 分享 / 收藏挪到作者栏里（没有底部栏），
 * 配图排成网格（见 imgGrid）。
 */
defineOptions({ name: 'PostView' })

const route = useRoute()
const auth = useAuthStore()
const postStore = usePostStore()
/* 直接打开（没有上一页）时返回社区 */
const back = useBack('/community')
/* 按返回回到这一篇：恢复出来的内容不播入场 */
cameBack()

/** PostDetail（见 src/api/index.js） */
const post = shallowRef(null)
/* 浏览器标题「<帖子标题> - Reel」（分享也用帖子标题） */
usePageTitle(() => post.value?.title)
/*
 * 加载失败：{ error, text, retry }。error 交给 LoadState 说清楚原因（断网 / 超时 / 服务器出错，网络恢复后自动重试）；
 * 帖子不存在 / 已下架（4xx）重试也没用：retry 为 false，给「返回」
 */
const failed = ref(null)
const following = ref(false)
const scroller = ref(null)
/* 配图按原始比例显示：加载完读出宽高，之前先用 4:3 占位 */
const ratios = shallowRef({})
/* 同一个比例换算成 padding-top（iOS 14 / 安卓 WebView 87 不认 aspect-ratio，样式里用 ::before 撑高）：'3 / 2' → '66.6667%' */
const padOf = r => { const [w, h] = String(r || '4 / 3').split('/').map(Number); return w > 0 && h > 0 ? `${+(h / w * 100).toFixed(4)}%` : '75%' }
/* 全屏看大图：{ images, index } */
const viewer = shallowRef(null)
/* 取消关注前的确认 */
const unfollowAsk = ref(false)

const author = computed(() => post.value?.author || null)
/* 头像 + 名字进作者主页（作者已删除时 id 为空，就只是展示） */
const authorLink = computed(() => (author.value?.id != null ? { to: `/creator/${encodeURIComponent(author.value.id)}` } : null))
/* 未登录时一律不显示为已收藏（退出登录后不会留着上一个人的收藏状态） */
const stats = computed(() => {
  if (!post.value) return { faved: false, fav: 0, read: 0 }
  const s = postStore.stats(post.value)
  return auth.ready && !auth.loggedIn ? { ...s, faved: false } : s
})
const tags = computed(() => (post.value?.tags || []).map(t => String(t).replace(/^#/, '')).filter(Boolean))
/* 正文按空行分段（段内的单个换行原样显示，pre-line）；每段切成文字和链接片段 */
const paragraphs = computed(() => String(post.value?.content || '').split(/\n\s*\n/).map(s => s.trim()).filter(Boolean).map(linkify))

const videoTo = v => `/video/${encodeURIComponent(v.id)}`
const postTo = id => `/post/${encodeURIComponent(id)}`
/* 话题搜帖子（搜索页的「帖子」标签） */
const searchTo = t => ({ path: '/search', query: { q: t, type: 'post' } })

/* ---------- 加载 ---------- */

let loadSeq = 0
let currentId = route.params.id
let lastTop = 0

/*
 * 「下一篇」：旧的一篇先自己淡出（往上让一点），淡完了直接撤掉，不和骨架 / 新内容交叉淡出
 * （滚动位置要回到顶部，旧内容会错位叠在新内容下面，三层字叠在一起看不清）。
 * instant：这一次换内容不走 m-skel 的过渡（和社区换标签一样，旧内容直接撤掉）。
 */
const instant = ref(false)
const article = ref(null)
function swapNow() {
  instant.value = true
  nextTick(() => { instant.value = false })
}
let fadingEl = null
let fading = null
function fadeOld() {
  const el = article.value
  if (!post.value || !el || reducedMotion()) return null
  // 已经在淡出（淡出途中又换了一篇）：接着等它，不从头再淡一遍（会先闪回不透明）
  if (fadingEl === el) return fading
  el.style.pointerEvents = 'none'
  fadingEl = el
  // ease-out：点下去的下一帧就开始变淡；淡到 3/4 时已经几乎看不见（不到 .05），这时就可以换，不空等最后那一截
  const d = dur('--dur-1')
  const a = el.animate(
    [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translate3d(0, -12px, 0)' }],
    { duration: d, easing: ease('--ease-out'), fill: 'forwards' }
  )
  fading = new Promise(resolve => {
    a.finished.then(resolve, resolve)
    setTimeout(resolve, d * 0.75)
  })
  return fading
}

async function load(id) {
  const token = ++loadSeq
  currentId = id
  failed.value = null
  viewer.value = null
  lastTop = 0
  // 请求马上发出，旧的一篇（有的话）同时淡出；作者栏在这期间不动，局域网里一般淡完就有结果了，不会闪一下骨架
  let res = null
  const req = getPost(id).then(p => { res = { p } }, e => { res = { e } })
  const out = fadeOld()
  if (out) {
    await out
    if (token !== loadSeq) return
  }
  if (!res) {
    // 还没回来：撤掉上一篇（已经看不见了）、先放骨架，不会把旧内容当成新帖子显示
    if (post.value) swapNow()
    post.value = null
    following.value = false
    ratios.value = {}
    if (scroller.value) scroller.value.scrollTop = 0
    await req
    if (token !== loadSeq) return
  } else if (post.value) {
    // 淡出期间就回来了：旧的一篇直接换成新的（同一拍里），新的一篇从顶上浮现
    swapNow()
    ratios.value = {}
    if (scroller.value) scroller.value.scrollTop = 0
  }
  try {
    if (res.e) throw res.e
    const p = res.p
    following.value = !!p.following
    // 这次会话里第一次打开才算一次阅读：先在本地 +1，接口返回新的阅读数后以它为准
    const first = !readSet().has(String(p.id))
    postStore.patch(p.id, { faved: !!p.faved, fav: p.fav ?? 0, read: (p.read ?? 0) + (first ? 1 : 0) })
    // 减少动态效果：骨架直接换成正文（离场的骨架垫在下面也会透出一两帧）
    if (reducedMotion()) swapNow()
    post.value = p
    if (first) {
      setRead(p.id, true)
      viewPost(p.id).then(r => {
        if (typeof r?.read === 'number') postStore.patch(p.id, { read: r.read })
        else setRead(p.id, false) // 没记上（断网等）：下次打开再记
      })
    }
  } catch (e) {
    if (token !== loadSeq) return
    if (post.value) swapNow()
    post.value = null
    const missing = e?.status >= 400 && e?.status < 500 && e?.status !== 401
    failed.value = missing
      ? { error: e, text: (e.status === 400 && e.message) || '帖子不存在或已下架', retry: false }
      : { error: e || true, text: '', retry: true }
  }
}
/* 出错页的「重试」（LoadState 断网恢复、服务器恢复后也自动调它） */
const retryLoad = () => load(route.params.id)

/* 按当前账号重新取「是否关注 / 是否收藏」（不记阅读）；同时发起的几次合并成一个请求 */
let stateReq = null
function refreshState() {
  const p = post.value
  if (!p) return Promise.resolve()
  if (!stateReq) {
    stateReq = getPost(p.id)
      .then(d => {
        if (post.value?.id !== p.id) return
        if (!followBusy) following.value = !!d.following
        if (!favBusy(p.id)) postStore.patch(p.id, { faved: !!d.faved, fav: d.fav ?? 0 })
      })
      .catch(() => { /* 取不到就保持原样 */ })
      .finally(() => { stateReq = null })
  }
  return stateReq
}

/* 在本页登录 / 退出后，重新取一次「是否关注 / 是否收藏」（未登录时接口给的都是 false） */
const session = computed(() => (auth.ready ? auth.user?.id ?? 0 : null))
watch(session, (now, before) => {
  if (before !== null) refreshState() // 启动时的首次校验不算
})

function onImage(i, e) {
  const { naturalWidth: w, naturalHeight: h } = e.target
  if (w && h) ratios.value = { ...ratios.value, [i]: `${w} / ${h}` }
}

const openImage = i => { viewer.value = { images: post.value?.images || [], index: i } }
/* 大图从点的那张配图放大出来、关掉时缩回去 */
const imgBtns = []
const imageEl = i => imgBtns[i] || null

/*
 * 桌面布局（≥ 1024px）：配图排成网格——1 张按原比例（太高的限高、按比例变窄），2 张、4 张两列，3 张及以上三列
 * （格子里裁成固定比例，点开看完整的大图）。手机上不加这些类和变量，照旧一张张按原比例竖着排。
 */
const imgGrid = computed(() => {
  const n = post.value?.images?.length || 0
  return n === 1 ? 'g1' : n === 2 || n === 4 ? 'g2' : 'g3'
})
/* 单张配图的宽高比（数字）：限高时按它算宽度 */
const ratioK = r => { const [w, h] = String(r || '4 / 3').split('/').map(Number); return w > 0 && h > 0 ? +(w / h).toFixed(4) : 4 / 3 }

/*
 * 桌面布局：作者栏平时没有底线，正文从它下面滚过去时才出现细线和淡阴影（components/motion/scrollEdge.js）。
 * 手机布局不看（底线一直都在）；窗口跨过 1024px 时重新取一次。
 */
const hd = ref(null)
const edge = useScrollEdge(hd, () => (isDesktop.value ? [scroller.value] : []))
watch(isDesktop, () => nextTick(edge.refresh))

/* ---------- 关注 / 收藏：乐观更新 → 一次请求（带明确的 on）→ 以返回为准，失败回滚并提示 ---------- */

/* 操作失败的提示：统一的说法（api/http.js 的 errorText）；登录过期不提示（登录框已经弹出来了，登录后会自动补做） */
const failText = e => (!e || e.name === 'AbortError' || e.code === 'unauthorized' ? '' : errorText(e, MSG.action))

let followBusy = false
/* 从确认面板取消关注：面板收起约 200ms，提示等它让开再出来（按钮照常立刻变） */
let toastAt = 0
function unfollowFromSheet() {
  toastAt = performance.now() + 180
  setFollow(false)
}
/* 提示：刚从确认面板点的，等面板收起再出来 */
function say(msg) {
  const wait = toastAt - performance.now()
  toastAt = 0
  if (wait > 0) setTimeout(() => toast(msg), wait)
  else toast(msg)
}

async function setFollow(next) {
  const a = author.value
  if (!a || a.id == null || followBusy) return
  following.value = next
  followBusy = true
  try {
    const res = await toggleFollow(a.id, { on: next })
    const on = typeof res?.active === 'boolean' ? res.active : next
    if (author.value?.id === a.id) following.value = on
    say(on ? '已关注' : '已取消关注')
  } catch (e) {
    if (author.value?.id === a.id) following.value = !next
    const t = failText(e)
    if (t) say(t)
  } finally {
    followBusy = false
  }
}

/* 登录后补做关注：先按新账号取一次状态，已经关注过就不再重复 */
async function followAfterLogin() {
  await refreshState()
  if (following.value) toast('已关注')
  else setFollow(true)
}

function onFollow() {
  const a = author.value
  if (!a || a.id == null || followBusy) return
  if (!auth.requireLogin({ then: followAfterLogin })) return // 未登录：弹登录框，登录后自动关注
  if (following.value) unfollowAsk.value = true // 取消关注先确认
  else {
    haptic()
    setFollow(true)
  }
}

/*
 * 收藏：请求还没回来时再点也算数——界面立刻跟着变，只记下最后想要的状态，回来后和服务端不一致再补发一次
 * （components/community/favQueue.js）；提示只在这一轮结束时出一次
 */
async function setFav(on) {
  const p = post.value
  if (!p) return
  try {
    const active = await setPostFav(postStore, p, on)
    if (active !== null) toast(active ? '已收藏' : '已取消收藏')
  } catch (e) {
    toastError(e)
  }
}

/* 登录后补做收藏：同样先对一下状态 */
async function favAfterLogin() {
  await refreshState()
  if (post.value && favBusy(post.value.id)) return
  if (stats.value.faved) toast('已收藏')
  else setFav(true)
}

/* 点了收藏：胶囊变色，图标立刻弹一下（点亮时回弹 + 冒一圈小点 + 轻震，取消时轻轻一缩），数字翻过去 */
const favIcon = ref(null)
const favBurst = ref(0)
function onFav() {
  const p = post.value
  if (!p) return
  if (!auth.requireLogin({ then: favAfterLogin })) return
  const next = !stats.value.faved
  pop(favIcon.value?.$el, next)
  if (next) {
    favBurst.value++
    haptic()
  }
  setFav(next)
}

/* ---------- 返回恢复 ---------- */

/* 这条历史记录的位置：「下一篇」是替换当前记录，位置不变 */
const historyPos = window.history.state?.position ?? ''
const snapKey = id => `${historyPos}:${id}`

function saveSnapshot() {
  if (!post.value || failed.value) return
  // 「下一篇」淡出途中就离开了：屏幕上还是上一篇，不能存到新的 id 下面
  if (String(post.value.id) !== String(currentId)) return
  const key = snapKey(currentId)
  snapshots.delete(key)
  snapshots.set(key, {
    at: Date.now(),
    id: String(currentId),
    post: post.value,
    following: following.value,
    ratios: ratios.value,
    top: lastTop
  })
  while (snapshots.size > SNAPSHOT_MAX) snapshots.delete(snapshots.keys().next().value)
}

function restoreSnapshot(id) {
  const key = snapKey(id)
  const s = window.history.state?.forward ? snapshots.get(key) : null
  snapshots.delete(key)
  if (!s || s.id !== String(id) || Date.now() - s.at > SNAPSHOT_TTL) return false
  currentId = id
  post.value = s.post
  following.value = s.following
  ratios.value = s.ratios
  lastTop = s.top
  return true
}

const onScroll = () => { if (scroller.value) lastTop = scroller.value.scrollTop }

const restored = restoreSnapshot(route.params.id)
if (!restored) load(route.params.id)

onMounted(() => {
  if (!restored) return
  nextTick(() => { if (scroller.value) scroller.value.scrollTop = lastTop })
  refreshState() // 离开期间可能在别处关注 / 收藏过，静默对一下
})
onBeforeUnmount(saveSnapshot)

onBeforeRouteUpdate(to => {
  if (to.params.id !== route.params.id) load(to.params.id)
})
</script>

<template>
  <div class="page post-pg">
    <header ref="hd" class="pd-hd" :class="{ 'm-edge': isDesktop }">
      <button type="button" class="pd-back hit-44" aria-label="返回" @click="back"><Icon name="chevL" /></button>
      <template v-if="post">
        <!-- 按帖子换 key：「下一篇」换了作者时新的作者栏淡入，不是原地跳字 -->
        <component :is="authorLink ? RouterLink : 'div'" :key="`a${post.id}`" v-rise.self="{ y: 0 }" class="pd-author" v-bind="authorLink || {}">
          <Cover class="pd-av" v-bind="author?.avatar || {}" eager />
          <div class="pd-who">
            <div class="pd-nm">
              <span>{{ author?.name || '匿名用户' }}</span>
              <Icon v-if="author?.verified" name="verified" class="vf" />
            </div>
            <!-- 账号太长时只截账号，发布时间始终显示 -->
            <div class="pd-sub">
              <span v-if="author?.handle" class="hd">@{{ author.handle }}</span>
              <span v-if="post.time" class="tm">{{ post.time }}</span>
              <!-- 桌面布局：阅读数在这里（手机上在底部栏） -->
              <span v-if="isDesktop" class="rd">阅读 {{ formatCount(stats.read) }}</span>
            </div>
          </div>
        </component>
        <FollowBtn
          v-if="author && author.id != null"
          :key="`f${post.id}`"
          v-rise.self="{ y: 0 }"
          class="pd-follow hit-44y"
          :on="following"
          :aria-label="following ? `已关注 ${author.name}，点按取消关注` : `关注 ${author.name}`"
          @click="onFollow"
        />
        <!--
          桌面布局：分享 / 收藏在作者栏右边，一直看得见（手机上的底部栏不显示）；
          不放在窗口底部：桌面的提示条在内容区底部正中，会压在底栏上。和底部栏一样按帖子 id 重新挂上
        -->
        <div v-if="isDesktop" :key="`acts${post.id}`" class="pd-acts">
          <button type="button" class="pd-share m-press-sm" aria-label="分享" title="分享" @click="share({ title: post.title })"><Icon name="shareUp" /></button>
          <button type="button" class="pd-fav m-press" :class="{ on: stats.faved }" :aria-pressed="stats.faved" @click="onFav">
            <span class="ico"><Icon ref="favIcon" name="bookmark" /><ActBurst v-if="favBurst" :key="favBurst" @done="favBurst = 0" /></span>
            <span>收藏 <RollNum :value="formatCount(stats.fav)" :n="stats.fav" /></span>
          </button>
        </div>
      </template>
      <!-- 加载中：作者栏骨架 -->
      <template v-else-if="!failed">
        <div class="pd-av sk" />
        <div class="pd-who" aria-hidden="true">
          <div class="sk sk-l" style="width: 96px" />
          <div class="sk sk-s" style="width: 128px" />
        </div>
      </template>
    </header>

    <div ref="scroller" class="scroll" :aria-busy="!post && !failed" @scroll.passive="onScroll">
      <!-- 骨架原地淡出，正文浮现；「下一篇」时旧的一篇自己淡出后直接撤掉（instant），新的一篇 / 骨架在干净的底上出来 -->
      <div class="m-swap">
        <Transition name="m-skel" :css="!instant">
          <!-- 出错：统一的说法；网络问题有「重试」（并且网络恢复后自动重试），帖子不存在只给「返回」 -->
          <LoadState v-if="failed" :error="failed.error" :text="failed.text" :retry="failed.retry ? retryLoad : null">
            <button v-if="!failed.retry" type="button" class="retry" @click="back">返回</button>
          </LoadState>

          <div v-else-if="post" ref="article" :key="`post${post.id}`" v-rise.self>
            <article class="pd-body">
              <h1 class="pd-title">{{ post.title }}</h1>

              <!-- 视频帖：视频紧跟标题，点了去播放页（不用先翻过正文和所有配图） -->
              <RouterLink v-if="post.video" class="pd-video m-hold" :to="videoTo(post.video)" @click="rememberVideo(post.video)" :aria-label="`播放视频：${post.video.title || post.title}`">
                <!-- 有两张图（帖子主图 + 视频封面）时左右拼成一张：中间一道细缝，播放键压在缝上 -->
                <div v-if="post.video.frames?.length === 2" class="pd-vcv pd-split">
                  <Cover v-for="(f, i) in post.video.frames" :key="i" class="pd-half" :class="i ? 'r' : 'l'" v-bind="f" />
                  <span class="pl"><Icon name="play" /></span>
                  <span v-if="post.video.dur" class="dur">{{ post.video.dur }}</span>
                </div>
                <Cover v-else class="pd-vcv" v-bind="post.video.cover">
                  <span class="pl"><Icon name="play" /></span>
                  <span v-if="post.video.dur" class="dur">{{ post.video.dur }}</span>
                </Cover>
              </RouterLink>

              <!-- 正文：网址、邮箱、电话是链接（只切成文字和链接片段，不拼 HTML） -->
              <div v-if="paragraphs.length" class="pd-text">
                <p v-for="(para, i) in paragraphs" :key="i">
                  <template v-for="(seg, k) in para" :key="k">
                    <a
                      v-if="seg.href"
                      class="pd-link"
                      :href="seg.href"
                      :target="seg.external ? '_blank' : undefined"
                      :rel="seg.external ? 'noopener noreferrer' : undefined"
                    >{{ seg.text }}</a>
                    <template v-else>{{ seg.text }}</template>
                  </template>
                </p>
              </div>

              <!-- 配图：点开全屏看大图 -->
              <div v-if="post.images?.length" class="pd-imgs" :class="isDesktop ? imgGrid : null">
                <button
                  v-for="(img, i) in post.images"
                  :key="i"
                  :ref="el => { imgBtns[i] = el }"
                  type="button"
                  class="pd-img-b m-hold"
                  :style="isDesktop ? { '--ar-k': ratioK(ratios[i]) } : null"
                  :aria-label="`查看大图：第 ${i + 1} 张，共 ${post.images.length} 张`"
                  @click="openImage(i)"
                >
                  <!-- 桌面三列的小格子用小图（thumb）；一张、两张和手机上的整宽配图用原图 -->
                  <Cover
                    class="pd-img"
                    v-bind="img"
                    :grid="isDesktop && imgGrid === 'g3'"
                    :style="{ aspectRatio: ratios[i] || '4 / 3', '--ar-pad': padOf(ratios[i]) }"
                    @load="onImage(i, $event)"
                  />
                </button>
              </div>

              <div v-if="tags.length" class="pd-tags">
                <RouterLink v-for="t in tags" :key="t" class="pd-tag" :to="searchTo(t)">#{{ t }}</RouterLink>
              </div>
              <div v-if="post.time" class="pd-time">{{ post.time }}</div>
            </article>

            <hr class="pd-div">
            <!-- 下一篇替换当前记录：连着往下看几篇，返回键仍然直接回到进来之前的页面 -->
            <RouterLink v-if="post.next" class="pd-next m-press" :to="postTo(post.next.id)" replace>
              <div class="nx">
                <span class="lb">下一篇</span>
                <span class="tt2">{{ post.next.title }}</span>
              </div>
              <Cover v-if="post.next.thumb" class="th" v-bind="post.next.thumb" grid />
            </RouterLink>
            <div v-else class="pd-end">已经是最后一篇了</div>
            <div class="pad-b" />
          </div>

          <div v-else class="pd-body" aria-hidden="true">
            <!-- 加载中：正文骨架 -->
            <div class="sk sk-t" />
            <div class="sk sk-t" style="width: 62%" />
            <div class="sk sk-p" />
            <div class="sk sk-p" />
            <div class="sk sk-p" style="width: 80%" />
            <div class="sk sk-img" />
          </div>
        </Transition>
      </div>
    </div>

    <!-- 按帖子 id 重新挂上：「下一篇」时底栏一直在，收藏数直接换成新帖子的，不会像点了收藏那样翻过去、胶囊也不会渐变填满 -->
    <footer v-if="post && !isDesktop" :key="`bar${post.id}`" class="pd-bar">
      <span class="pd-read">阅读 {{ formatCount(stats.read) }}</span>
      <button type="button" class="pd-share m-press-sm" aria-label="分享" @click="share({ title: post.title })"><Icon name="shareUp" /></button>
      <button type="button" class="pd-fav m-press" :class="{ on: stats.faved }" :aria-pressed="stats.faved" @click="onFav">
        <span class="ico"><Icon ref="favIcon" name="bookmark" /><ActBurst v-if="favBurst" :key="favBurst" @done="favBurst = 0" /></span>
        <span>收藏 <RollNum :value="formatCount(stats.fav)" :n="stats.fav" /></span>
      </button>
    </footer>

    <ImageViewer v-if="viewer" :images="viewer.images" :index="viewer.index" :origin="imageEl" @close="viewer = null" />
    <UnfollowSheet v-model:open="unfollowAsk" :name="author?.name || ''" @confirm="unfollowFromSheet" />
  </div>
</template>

<style scoped>
/* ---------- 作者栏（在滚动区外面，始终可见） ---------- */
.pd-hd { display: flex; flex: none; align-items: center; gap: 10px; height: 66px; padding: 0 16px 0 4px; border-bottom: 1px solid var(--line); }
.pd-back { position: relative; display: grid; flex: none; place-items: center; width: 36px; height: 44px; }
.pd-back svg { width: 24px; height: 24px; stroke-width: 2.5; }
.pd-author { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; align-self: stretch; }
.pd-av { flex: none; width: 46px; height: 46px; border-radius: 50%; filter: var(--media); }
.pd-who { display: flex; flex: 1; flex-direction: column; justify-content: center; gap: 3px; min-width: 0; }
.pd-nm { display: flex; align-items: center; gap: 5px; min-width: 0; }
.pd-nm span { overflow: hidden; font-size: 17px; font-weight: 700; line-height: 23px; white-space: nowrap; text-overflow: ellipsis; }
.pd-nm .vf { width: 16px; height: 16px; }
.pd-sub { display: flex; min-width: 0; color: var(--t2); font-size: 13px; line-height: 18px; white-space: nowrap; }
.pd-sub .hd { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.pd-sub .tm { flex: none; }
.pd-sub .hd + .tm::before { content: '·'; padding: 0 4px; }
/* 关注按钮（FollowBtn）：两种文字叠在一格里，宽度不跳；32px 高，hit-44y 把能点的高度撑到 44（外观不变） */
.pd-follow {
  position: relative;
  flex: none;
  height: 32px;
  padding: 0 14px;
  border-radius: 16px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 14px;
  font-weight: 700;
}
.pd-follow.on { background: var(--chip); box-shadow: inset 0 0 0 1px var(--bdr-md); color: var(--t2); }

/*
 * 很窄的屏幕（320–360 宽）：头像小一号、间距收一点，给「@账号 · 时间」那一行多留十几像素，
 * 短账号不再被截掉（长账号照样先截账号，时间始终完整）
 */
@media (max-width: 360px) {
  .pd-hd { gap: 8px; padding-right: 12px; }
  .pd-author { gap: 8px; }
  .pd-av { width: 40px; height: 40px; }
}

/* ---------- 正文 ---------- */
.pd-body { padding: 14px 16px 0; }
.pd-title { font-size: 20px; font-weight: 700; line-height: 1.45; overflow-wrap: break-word; word-break: break-word; }
.pd-text { margin-top: 10px; color: var(--t3); font-size: 16px; line-height: 1.75; white-space: pre-line; overflow-wrap: break-word; word-break: break-word; }
.pd-text p + p { margin-top: 12px; }
.pd-video + .pd-text { margin-top: 14px; }
.pd-link { color: var(--accent); text-decoration: underline; text-decoration-color: var(--link-u); text-underline-offset: 3px; word-break: break-all; }

.pd-imgs { display: flex; flex-direction: column; gap: 14px; margin-top: 16px; }
.pd-img-b { display: block; width: 100%; border-radius: 12px; cursor: zoom-in; }
.pd-img { width: 100%; border-radius: 12px; filter: var(--media); transition: opacity var(--dur-2) var(--ease-out); }
.pd-img-b.m-pressed .pd-img { opacity: .85; transition-duration: var(--dur-1); }

.pd-video { display: block; margin-top: 14px; border-radius: 12px; }
.pd-vcv { aspect-ratio: 16 / 9; border-radius: 12px; filter: var(--media); transition: opacity var(--dur-2) var(--ease-out); }
.pd-video.m-pressed .pd-vcv { opacity: .85; transition-duration: var(--dur-1); }
/* 左右拼图：两半各自 cover 铺满，中间露出 1px 底色当作缝；高度用 padding 撑（iOS 14 不认 aspect-ratio） */
.pd-split { position: relative; overflow: hidden; aspect-ratio: auto; background: var(--bg); }
.pd-split::before { content: ''; display: block; padding-top: 56.25%; }
.pd-half { position: absolute; top: 0; bottom: 0; width: calc(50% - .5px); }
.pd-half.l { left: 0; }
.pd-half.r { right: 0; }
.pd-split .pl { z-index: 1; }
.pd-split .dur { z-index: 1; }
.pd-vcv .pl {
  position: absolute;
  left: 50%;
  top: 50%;
  display: grid;
  place-items: center;
  width: 58px;
  height: 58px;
  margin: -29px 0 0 -29px;
  border-radius: 50%;
  background: rgba(40, 40, 40, .55);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  color: #fff;
}
.pd-vcv .pl svg { width: 26px; height: 26px; margin-left: 3px; }
.pd-vcv .dur { right: 10px; bottom: 10px; height: 22px; padding: 0 7px; font-size: 12px; line-height: 22px; }

.pd-tags { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 16px; }
.pd-tag { color: var(--accent); font-size: 15px; font-weight: 500; line-height: 26px; transition: opacity var(--dur-1) var(--ease-out); }
.pd-tag:active { opacity: .6; }
.pd-time { margin-top: 10px; color: var(--t2); font-size: 13px; line-height: 18px; }

.pd-div { height: 1px; margin: 18px 0 16px; border: 0; background: var(--line); }

/* ---------- 下一篇 ---------- */
.pd-next {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0 16px;
  padding: 12px 12px 12px 14px;
  border-radius: 14px;
  background: var(--panel);
  box-shadow: inset 0 0 0 1px var(--bdr-sm);
  transition: background-color var(--dur-2) var(--ease-out);
}
/* 按下去立刻缩一点（全局 m-press）、底色变亮 */
.pd-next.m-pressed { background: var(--panel-hover); transition-duration: var(--dur-1); }
.pd-next .nx { flex: 1; min-width: 0; }
.pd-next .lb { display: block; color: var(--accent); font-size: 13px; font-weight: 700; line-height: 18px; }
.pd-next .tt2 {
  display: -webkit-box;
  margin-top: 4px;
  overflow: hidden;
  color: var(--t3);
  font-size: 15px;
  line-height: 22px;
  word-break: break-all;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.pd-next .th { flex: none; width: 96px; height: 68px; border-radius: 8px; filter: var(--media); }
.pd-end { padding: 6px 16px; color: var(--t2); font-size: 13px; text-align: center; }

/* ---------- 底部栏（在滚动区外面，不会盖住正文） ---------- */
.pd-bar {
  display: flex;
  flex: none;
  align-items: center;
  gap: 12px;
  height: calc(66px + var(--safe-b));
  padding: 0 16px var(--safe-b);
  border-top: 1px solid var(--line);
  background: var(--bg);
}
.pd-read { margin-right: auto; overflow: hidden; color: var(--t2); font-size: 14px; white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.pd-share { display: grid; flex: none; place-items: center; width: 44px; height: 44px; border-radius: 50%; box-shadow: inset 0 0 0 1px var(--bdr-strong); transition: background-color var(--dur-2) var(--ease-out); }
.pd-share svg { width: 19px; height: 19px; stroke-width: 1.9; }
.pd-share.m-pressed { background: var(--chip); transition-duration: var(--dur-1); }
.pd-fav {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
  height: 44px;
  padding: 0 20px 0 17px;
  border-radius: 22px;
  box-shadow: inset 0 0 0 1.5px var(--accent);
  color: var(--accent);
  font-size: 15px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  transition: background-color var(--dur-2) var(--ease-out), color var(--dur-2) var(--ease-out);
}
/* 收藏后胶囊填满、图标弹一下（按压缩放是全局 m-press） */
.pd-fav .ico { position: relative; display: block; }
.pd-fav svg { width: 18px; height: 18px; stroke-width: 2.2; fill: currentColor; fill-opacity: 0; transition: fill-opacity var(--dur-1) var(--ease-out); }
.pd-fav.on { background: var(--accent); color: var(--on-accent); }
.pd-fav.on svg { fill-opacity: 1; }

/* ---------- 骨架 ---------- */
.sk { border-radius: 6px; background: var(--sk); animation: sk 1.2s ease-in-out infinite; }
.pd-av.sk { border-radius: 50%; }
.sk-l { height: 16px; }
.sk-s { height: 12px; }
.sk-t { height: 22px; margin-bottom: 8px; }
.sk-p { height: 15px; margin-top: 12px; }
.sk-img { margin-top: 18px; aspect-ratio: 4 / 3; border-radius: 12px; }
@keyframes sk { 50% { opacity: .5; } }
@media (prefers-reduced-motion: reduce) {
  .sk { animation: none; }
}

/* iOS 14 / 安卓 WebView 87 不认 aspect-ratio（Safari 15、Chrome 88 才有）：里面全是绝对定位的东西，高度会是 0，用 ::before 的 padding 撑出同样的比例；.pd-split 本来就是 padding 撑的 */
@supports not (aspect-ratio: 1 / 1) {
  .pd-vcv::before { content: ''; display: block; padding-top: 56.25%; }
  .sk-img::before { content: ''; display: block; padding-top: 75%; }
  /* 配图：比例在行内样式的 --ar-pad 里 */
  .pd-img::before { content: ''; display: block; padding-top: var(--ar-pad, 75%); }
}

/*
 * ---------- 桌面布局（≥ 1024px）----------
 * 作者栏和正文是居中的一栏（--desk-col，720px），左边缘对齐（返回键往左挪出 8px，箭头和标题的左边对齐）。
 *   作者栏 72px：返回、头像 + 名字（@账号 · 时间 · 阅读数）、关注，最右边是分享 / 收藏；平时没有底线，
 *   正文滚过去时 m-edge 的细线和淡阴影出现。没有底部栏。
 *   正文：标题 26px，正文 16px / 1.8；关联视频 16:9 占满这一栏；配图排成网格（imgGrid）；「下一篇」卡片同宽。
 *   滚动区左右各留出滚动条的位置（scrollbar-gutter both-edges）：Windows 的常驻滚动条不会让正文和作者栏错开。
 */
@media (min-width: 1024px) {
  .pd-hd {
    position: relative;
    z-index: 1;
    gap: 12px;
    height: 72px;
    padding: 0 max(var(--desk-pad), calc((100% - var(--desk-col)) / 2));
    border-bottom-color: transparent;
  }
  .pd-back { width: 36px; height: 36px; margin-left: -8px; border-radius: 50%; transition: background-color var(--dur-2) var(--ease-out); }
  .pd-back svg { width: 22px; height: 22px; }
  .pd-author { flex: 0 1 auto; gap: 12px; }
  .pd-av { width: 40px; height: 40px; }
  .pd-who { gap: 2px; }
  .pd-nm span { font-size: 15px; font-weight: 600; line-height: 21px; }
  .pd-sub .hd + .rd::before, .pd-sub .tm + .rd::before { content: '·'; padding: 0 4px; }
  .pd-sub .rd { flex: none; font-variant-numeric: tabular-nums; }
  .pd-follow { height: 36px; margin-left: 4px; padding: 0 18px; border-radius: 18px; }
  .pd-acts { display: flex; flex: none; align-items: center; gap: 10px; margin-left: auto; }
  .pd-acts .pd-share { width: 36px; height: 36px; }
  .pd-acts .pd-share svg { width: 17px; height: 17px; }
  .pd-acts .pd-fav { gap: 6px; height: 36px; padding: 0 16px 0 13px; border-radius: 18px; font-size: 14px; }
  .pd-acts .pd-fav svg { width: 16px; height: 16px; }

  .post-pg .scroll { padding: 0 var(--desk-pad); scrollbar-gutter: stable both-edges; }
  .post-pg .m-swap { max-width: var(--desk-col); margin: 0 auto; }

  .pd-body { padding: 12px 0 0; }
  .pd-title { font-size: 26px; line-height: 1.4; text-wrap: balance; }
  .pd-video { margin-top: 20px; }
  .pd-video + .pd-text { margin-top: 20px; }
  .pd-text { margin-top: 14px; line-height: 1.8; }
  .pd-text p + p { margin-top: 14px; }
  .pd-vcv .pl { width: 68px; height: 68px; margin: -34px 0 0 -34px; transition: background-color var(--dur-2) var(--ease-out), transform var(--dur-2) var(--ease-out); }
  .pd-vcv .pl svg { width: 30px; height: 30px; margin-left: 4px; }
  .pd-vcv .dur { right: 12px; bottom: 12px; }

  /* 配图网格：格子里统一裁成方形（两列时 4:3），行内样式里的原始比例只给单张用 */
  .pd-imgs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 24px; }
  .pd-imgs.g2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pd-imgs.g1 { display: block; }
  .pd-imgs.g1 .pd-img-b { width: min(100%, calc(560px * var(--ar-k, 1.3333))); }
  .pd-imgs.g2 .pd-img { aspect-ratio: 4 / 3 !important; }
  .pd-imgs.g3 .pd-img { aspect-ratio: 1 / 1 !important; }
  .pd-imgs.g2 .pd-img-b, .pd-imgs.g3 .pd-img-b, .pd-imgs.g2 .pd-img, .pd-imgs.g3 .pd-img { border-radius: 10px; }

  .pd-tags { gap: 4px 16px; margin-top: 24px; }
  .pd-time { margin-top: 12px; }
  .pd-div { margin: 28px 0 20px; }
  .pd-next { gap: 16px; margin: 0; padding: 14px 14px 14px 18px; }
  .pd-next .th { width: 128px; height: 72px; }
  .pd-end { padding: 8px 0; }
  .post-pg .pad-b { height: 64px; }

  .sk-t { height: 30px; margin-bottom: 10px; }
  .sk-p { height: 16px; margin-top: 14px; }
  .sk-img { margin-top: 24px; aspect-ratio: 16 / 9; }
}
@media (min-width: 1024px) and (hover: hover) {
  .pd-back:hover, .pd-share:hover { background: var(--chip); }
  .pd-author[href]:hover .pd-nm span { text-decoration: underline; text-underline-offset: 3px; }
  .pd-follow:not(.on):hover { background: var(--accent-hover); }
  .pd-follow.on:hover { background: var(--chip-hover); color: var(--t3); }
  .pd-fav:not(.on):hover { background: var(--ghost-hover); }
  .pd-fav.on:hover { background: var(--accent-hover); }
  .pd-tag:hover { text-decoration: underline; text-underline-offset: 4px; }
  .pd-link:hover { text-decoration-color: currentColor; }
  .pd-next:hover { background: var(--panel-hover); }
  .pd-video:hover .pl { background: rgba(20, 20, 20, .72); transform: scale(1.06); }
  .pd-img > :deep(img), .pd-vcv > :deep(img), .pd-half > :deep(img) { transition: opacity var(--dur-3) var(--ease-out), filter var(--dur-3) var(--ease-out), transform var(--dur-4) var(--ease-out); }
  .pd-img > :deep(img.now), .pd-vcv > :deep(img.now), .pd-half > :deep(img.now) { transition: transform var(--dur-4) var(--ease-out); }
  .pd-img-b:hover .pd-img > :deep(img.on), .pd-video:hover .pd-vcv > :deep(img.on), .pd-video:hover .pd-half > :deep(img.on) { transform: scale(1.03); }
}
/* 老引擎（不认 aspect-ratio）的桌面布局：网格里的格子同样用 padding 撑出方形 / 4:3 */
@supports not (aspect-ratio: 1 / 1) {
  @media (min-width: 1024px) {
    .pd-imgs.g2 .pd-img::before { padding-top: 75%; }
    .pd-imgs.g3 .pd-img::before { padding-top: 100%; }
    .sk-img::before { padding-top: 56.25%; }
  }
}
</style>
