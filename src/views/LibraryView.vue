<script>
/*
 * 返回恢复（做法同 CreatorView）：片库不常驻，点进专题再返回时，用离开前的列表和滚动位置原样放回，
 * 不重新请求，也不回到顶部。只在「返回到这条历史记录」时恢复（history.state.forward 有值）。
 */
const snapshots = new Map()
const SNAPSHOT_TTL = 10 * 60 * 1000
const SNAPSHOT_MAX = 4
</script>

<script setup>
import { ref, shallowRef, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { getLibrary } from '@/api'
import BackHeader from '@/components/BackHeader.vue'
import Cover from '@/components/Cover.vue'
import LoadState from '@/components/common/LoadState.vue'
import { cameBack, vRise } from '@/components/home/motion'

defineOptions({ name: 'LibraryView' })

/* 按返回回到片库：恢复出来的列表不播入场 */
cameBack()

const scrollEl = ref(null)
/* null = 还没取到（显示骨架） */
const categories = shallowRef(null)
/* 最近一次取失败的错误；重试期间先留着（自动重试时不会闪一下骨架），取到了才清掉 */
const error = shallowRef(null)
let lastTop = 0
let loadSeq = 0

async function load() {
  const token = ++loadSeq
  try {
    const list = await getLibrary()
    if (token !== loadSeq) return
    categories.value = list
    error.value = null
  } catch (e) {
    if (token === loadSeq) error.value = e
  }
}

function onScroll() {
  if (scrollEl.value) lastTop = scrollEl.value.scrollTop
}

/* ---------- 返回恢复 ---------- */

const snapKey = window.history.state?.position ?? ''

function saveSnapshot() {
  if (!categories.value || error.value) return
  snapshots.delete(snapKey)
  snapshots.set(snapKey, { at: Date.now(), categories: categories.value, top: lastTop })
  while (snapshots.size > SNAPSHOT_MAX) snapshots.delete(snapshots.keys().next().value)
}

function restoreSnapshot() {
  const s = window.history.state?.forward ? snapshots.get(snapKey) : null
  snapshots.delete(snapKey)
  if (!s || Date.now() - s.at > SNAPSHOT_TTL) return false
  categories.value = s.categories
  lastTop = s.top
  return true
}

const restored = restoreSnapshot()
if (!restored) load()

onMounted(() => {
  if (restored) nextTick(() => { if (scrollEl.value) scrollEl.value.scrollTop = lastTop })
})
onBeforeUnmount(saveSnapshot)
</script>

<template>
  <div class="page library">
    <BackHeader title="片库" />
    <!-- 取不到：统一的说法 +「重试」，联网 / 隔一会儿会自己重试 -->
    <LoadState v-if="error" :error="error" :retry="load" />
    <div v-else ref="scrollEl" class="scroll" @scroll.passive="onScroll">
      <!-- 骨架原地淡出，专题瓷砖一块块淡入、从略小放大到原位 -->
      <div class="m-swap">
        <Transition name="m-skel">
          <div v-if="!categories" class="cat-grid" aria-hidden="true">
            <div v-for="i in 8" :key="i" class="cat sk" />
          </div>
          <div v-else-if="!categories.length" v-rise.self class="empty">片库里还没有专题</div>
          <div v-else v-rise="{ y: 0, scale: 0.94 }" class="cat-grid">
            <RouterLink v-for="c in categories" :key="c.id" class="cat-l m-press" :to="`/topic/${c.id}`">
              <Cover class="cat" v-bind="c.cover">
                <b>{{ c.name }}</b>
                <span>{{ c.count }}部</span>
              </Cover>
            </RouterLink>
          </div>
        </Transition>
      </div>
      <div class="pad-b" />
    </div>
  </div>
</template>

<style scoped>
.cat-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px 14px; padding: 14px; }
.cat {
  display: flex;
  align-items: flex-end;
  aspect-ratio: 16 / 8;
  padding: 10px 12px;
  border-radius: 10px;
  filter: var(--media);
}
/* 按下去立刻缩一点，松手回弹（全局 m-press） */
.cat-l { display: block; border-radius: 10px; }
/* bottom shade for the label; z-index keeps it (and the text) above the lazily loaded photo */
.cat::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 1;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0) 30%, rgba(0, 0, 0, .65));
}
.cat b { position: relative; z-index: 1; color: #fff; font-size: 14px; font-weight: 700; }
.cat span { position: relative; z-index: 1; margin-left: auto; color: #fff; font-size: 11px; opacity: .78; }
/* 骨架：和卡片一样大的灰块 */
.cat.sk { position: relative; background: var(--sk); animation: sk 1.2s ease-in-out infinite; }
.cat.sk::before { content: none; }
@keyframes sk { 50% { opacity: .5; } }
@media (prefers-reduced-motion: reduce) {
  .cat.sk { animation: none; }
}

/* iOS 14 / 安卓 WebView 87 不认 aspect-ratio（Safari 15、Chrome 88 才有）：里面全是绝对定位的东西，高度会是 0，用 ::before 的 padding 撑出同样的比例；卡片 16:8 是 flex 容器（::before 已经是阴影），用 ::after 当 0 宽的一项撑高：它的 padding 按内容宽（总宽 - 24px）算，calc(50% - 8px) 正好是总宽 / 2 再减上下 20px */
@supports not (aspect-ratio: 1 / 1) {
  .cat::after { content: ''; flex: none; width: 0; padding-top: calc(50% - 8px); }
}

/*
 * ---- 桌面布局（≥ 1024px）----
 * 专题瓷砖按 260px 起自动排列数（1024 宽 3 列、1440 宽 4 列、1920 宽 6 列），比例换成 16:9（2:1 在宽屏上像一条条横幅）；
 * 网格和 BackHeader 的标题左右对齐（最宽 --desk-max，左右 --desk-pad）。鼠标移上去照片在圆角里放大一点。
 */
@media (min-width: 1024px) {
  .cat-grid {
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 20px 16px;
    max-width: var(--desk-max);
    margin: 0 auto;
    padding: 8px var(--desk-pad) 24px;
  }
  .cat { aspect-ratio: 16 / 9; padding: 14px 16px; border-radius: 12px; }
  .cat-l { border-radius: 12px; }
  /* 名字最多两行（很长的专题名不会把整张卡片铺满），「n部」不折行 */
  .cat b {
    display: -webkit-box;
    min-width: 0;
    overflow: hidden;
    font-size: 16px;
    line-height: 22px;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }
  .cat span { flex: none; padding-left: 12px; font-size: 13px; line-height: 22px; white-space: nowrap; }
  /* 老引擎的比例兜底跟着比例、内边距改：总高 = 宽 × 9 / 16（padding 按内容宽 = 总宽 - 32px 算） */
  @supports not (aspect-ratio: 1 / 1) {
    .cat::after { padding-top: calc(56.25% - 10px); }
  }
}
@media (min-width: 1024px) and (hover: hover) {
  /* 照片在 Cover 组件里（不带本组件的 scoped 标记）：用 :deep 选到；缓存里直接显示的图（.now）也要有放大的过渡 */
  .cat :deep(img) { transition: opacity var(--dur-3) var(--ease-out), filter var(--dur-3) var(--ease-out), transform var(--dur-4) var(--ease-out); }
  .cat :deep(img.now) { transition: transform var(--dur-4) var(--ease-out); }
  .cat-l:hover .cat :deep(img) { transform: scale(1.04); }
}
</style>
