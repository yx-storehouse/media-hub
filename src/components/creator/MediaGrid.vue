<script setup>
import Cover from '@/components/Cover.vue'
import Icon from '@/components/Icon.vue'
// 点进播放页时先记下封面和标题，播放页加载期间先显示它们（见 components/video/preview.js）
import { rememberVideo } from '@/components/video/preview'

/*
 * 创作者主页「媒体」：三列正方形照片墙，格子之间 2px，左右贴边。
 *   视频格（.mg-video）：右下角一个小播放三角 + 时长，点了进播放页
 *   图片格（帖子的图、图集的图）：点了发 open(item)，由页面打开全屏看大图（图集的图看那个图集，见 CreatorView）
 *
 *   <MediaGrid ref="grid" :items="media.list" @open="openImage" />
 *   grid.value.tile(item.id)    // 某一格的元素：看大图从这一格放大出来、关掉时缩回这一格
 *
 * 结构（给动效挂钩子用）：.mg 网格 > .mg-t 一格（按住时全局 m-hold 加 .m-pressed）> .mg-cv 封面 + .mg-meta 视频角标。
 * 正方形用 padding 撑高（iOS 14 不认 aspect-ratio）。
 * 格子里放小图（接口的 cover.thumb，长边约 480、短边至少 360；没有小图时用原图），原图只在全屏看大图时用（ImageViewer 拿的是 cover.src）。
 */
defineProps({
  /** MediaItem[]：{ id, kind: 'image' | 'video', cover, title, postId, videoId, albumId, albumIndex, dur }（见 src/api/index.js） */
  items: { type: Array, required: true }
})
const emit = defineEmits(['open'])

/* 每一格的元素，按 item.id 存（视频格是 RouterLink，取它的 <a>） */
const tiles = new Map()
function setTile(id, el) {
  const node = el?.$el ?? el
  if (node) tiles.set(id, node)
  else tiles.delete(id)
}
defineExpose({ tile: id => tiles.get(id) || null })

/* 格子里的图：有小图用小图（一格一百多 CSS 像素，原图动辄一两千像素、几百 KB），占位图照旧 */
const small = c => c?.thumb || c?.src || null

const videoTo = m => `/video/${encodeURIComponent(m.videoId)}`
const remember = m => rememberVideo({ id: m.videoId, title: m.title, cover: m.cover, dur: m.dur })
const videoLabel = m => `播放视频：${m.title || '未命名'}${m.dur ? `，时长 ${m.dur}` : ''}`
</script>

<template>
  <div class="mg">
    <template v-for="m in items" :key="m.id">
      <RouterLink
        v-if="m.kind === 'video'"
        :ref="el => setTile(m.id, el)"
        class="mg-t mg-video m-hold"
        :to="videoTo(m)"
        :aria-label="videoLabel(m)"
        @click="remember(m)"
      >
        <Cover class="mg-cv" :src="small(m.cover)" :fallback="m.cover?.fallback || null" />
        <span class="mg-meta" aria-hidden="true">
          <Icon name="play" />
          <span v-if="m.dur">{{ m.dur }}</span>
        </span>
      </RouterLink>
      <button
        v-else
        :ref="el => setTile(m.id, el)"
        type="button"
        class="mg-t m-hold"
        :aria-label="`查看大图：${m.title || '图片'}`"
        @click="emit('open', m)"
      >
        <Cover class="mg-cv" :src="small(m.cover)" :fallback="m.cover?.fallback || null" />
      </button>
    </template>
  </div>
</template>

<style scoped>
.mg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 2px; }
.mg-t {
  position: relative;
  display: block;
  min-width: 0;
  overflow: hidden;
  background: var(--cover-bg);
  -webkit-tap-highlight-color: transparent;
}
.mg-t::before { content: ''; display: block; padding-top: 100%; }
.mg-cv {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  filter: var(--media);
  transition: opacity var(--dur-2) var(--ease-out);
}
/* 按住：封面压暗一点（缩放留给格子本身，不让 2px 的缝跟着变） */
.mg-t.m-pressed .mg-cv { opacity: .72; transition-duration: var(--dur-1); }
.mg-t:focus-visible { outline-offset: -3px; }

/* 视频格：底部一层淡淡的暗角托住白字 */
.mg-video::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 42%;
  background: linear-gradient(to top, rgba(0, 0, 0, .52), rgba(0, 0, 0, 0));
  pointer-events: none;
}
.mg-meta {
  position: absolute;
  right: 6px;
  bottom: 5px;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 3px;
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 1px 2px rgba(0, 0, 0, .4);
}
.mg-meta svg { flex: none; width: 10px; height: 10px; }

/*
 * 桌面布局（≥ 1024px）：照片墙不再贴边，和网格同宽、左右对齐；格子按 180px 起自动排列数（1440 宽 6 列，1920 宽 8 列），
 * 缝 6px、小圆角。鼠标移上去照片在格子里放大一点（只放大加载好的照片，占位图不动）。
 */
@media (min-width: 1024px) {
  .mg {
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: 6px;
    max-width: var(--desk-max);
    margin: 0 auto;
    padding: 0 var(--desk-pad);
  }
  .mg-t { border-radius: 8px; }
  .mg-t:focus-visible { outline-offset: 2px; }
  .mg-meta { right: 8px; bottom: 7px; gap: 4px; font-size: 12px; line-height: 16px; }
  .mg-meta svg { width: 11px; height: 11px; }
}
@media (min-width: 1024px) and (hover: hover) {
  /* 照片在 Cover 组件里（不带本组件的 scoped 标记）：用 :deep 选到 */
  .mg-cv :deep(img) { transition: opacity var(--dur-3) var(--ease-out), filter var(--dur-3) var(--ease-out), transform var(--dur-4) var(--ease-out); }
  .mg-cv :deep(img.now) { transition: transform var(--dur-4) var(--ease-out); }
  .mg-t:hover .mg-cv :deep(img) { transform: scale(1.04); }
}
</style>
