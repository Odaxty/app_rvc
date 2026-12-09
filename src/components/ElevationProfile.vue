<script setup lang="ts">
import { computed } from 'vue'
import type { ProfilePoint } from '../utils/gpxStats'

const props = withDefaults(defineProps<{ profile: ProfilePoint[]; color?: string }>(), {
  color: '#156555',
})

const W = 400
const H = 110

const geometry = computed(() => {
  const data = props.profile
  if (data.length < 2) return null
  const elevations = data.map((p) => p.elevation)
  const min = Math.min(...elevations)
  const max = Math.max(...elevations)
  const total = data[data.length - 1]!.distance || 1
  const span = Math.max(max - min, 10)
  const coords = data.map((p) => [
    (p.distance / total) * W,
    H - 4 - ((p.elevation - min) / span) * (H - 12),
  ])
  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x!.toFixed(1)} ${y!.toFixed(1)}`).join(' ')
  return { line, area: `${line} L${W} ${H} L0 ${H} Z`, min, max, total }
})
</script>

<template>
  <figure v-if="geometry" class="elevation-profile">
    <svg
      :viewBox="`0 0 ${W} ${H}`"
      preserveAspectRatio="none"
      role="img"
      aria-label="Profil d'altitude"
    >
      <path :d="geometry.area" :fill="color" fill-opacity="0.16" />
      <path
        :d="geometry.line"
        fill="none"
        :stroke="color"
        stroke-width="2.5"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
      />
    </svg>
    <figcaption>
      <span>0 km</span>
      <span>{{ Math.round(geometry.min) }} à {{ Math.round(geometry.max) }} m</span>
      <span>{{ geometry.total.toFixed(1) }} km</span>
    </figcaption>
  </figure>
</template>

<style scoped>
.elevation-profile {
  margin: 0;
}

svg {
  display: block;
  width: 100%;
  height: 6.5rem;
}

figcaption {
  display: flex;
  justify-content: space-between;
  margin-top: 0.3rem;
  font-size: 0.8rem;
  opacity: 0.7;
}
</style>
