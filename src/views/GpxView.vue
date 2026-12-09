<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowReactive, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Download, Filter, Route, Shuffle, Search, X } from 'lucide-vue-next'
import { getSupabaseClient } from '../supabase.ts'
import AddressAutocomplete from '../components/AddressAutocomplete.vue'
import ElevationProfile from '../components/ElevationProfile.vue'
import { fetchGpx, type ProfilePoint } from '../utils/gpxStats'

interface GpxTrack {
  id: string
  title: string
  file_url: string
  start_location: string | null
  end_location: string | null
  distance: number | null
  created_at: string
}

interface TrackGeometry {
  points: L.LatLngTuple[]
  bounds: L.LatLngBounds
  distanceKm: number
  elevationGain: number | null
  profile: ProfilePoint[]
}

interface DrawnTrack {
  casing: L.Polyline
  line: L.Polyline
}

const PAGE_SIZE = 15
const CONCURRENCY = 4

const route = useRoute()
const router = useRouter()
const isMyTracks = computed(() => route.query.mine === '1')

const tracks = ref<GpxTrack[]>([])
const geometries = shallowReactive(new Map<string, TrackGeometry>())
const failedIds = shallowReactive(new Set<string>())
const isLoading = ref(true)
const loadingGeometries = ref(false)
const errorMessage = ref('')
const downloadError = ref('')
const downloadingId = ref<string | null>(null)

const hoveredId = ref<string | null>(null)
const selectedId = ref<string | null>(null)
const zoneBounds = ref<L.LatLngBounds | null>(null)
const mapMoved = ref(false)

const filtersOpen = ref(false)
const startLocation = ref('')
const endLocation = ref('')
const minDistance = ref<number | null>(null)
const maxDistance = ref<number | null>(null)
const filterError = ref('')
const appliedFilters = ref({
  startLocation: '',
  endLocation: '',
  minDistance: null as number | null,
  maxDistance: null as number | null,
})

const mapContainer = ref<HTMLDivElement | null>(null)
const listElement = ref<HTMLElement | null>(null)
let map: L.Map | null = null
let layer: L.LayerGroup | null = null
let selectionFrame: L.Rectangle | null = null
let programmaticMove = false
let loadToken = 0
const drawn = new Map<string, DrawnTrack>()

const activeFilterCount = computed(() => {
  const f = appliedFilters.value
  return [f.startLocation, f.endLocation, f.minDistance, f.maxDistance].filter(
    (value) => value !== '' && value !== null,
  ).length
})

const visibleTracks = computed(() => {
  const zone = zoneBounds.value
  if (!zone) return tracks.value
  return tracks.value.filter((track) => {
    const geometry = geometries.get(track.id)
    return geometry ? zone.intersects(geometry.bounds) : false
  })
})

const drawnCount = computed(() => tracks.value.filter((t) => geometries.has(t.id)).length)
const selectedTrack = computed(() => tracks.value.find((t) => t.id === selectedId.value) ?? null)
const selectedGeometry = computed(() =>
  selectedId.value ? (geometries.get(selectedId.value) ?? null) : null,
)
const focusId = computed(() => selectedId.value ?? hoveredId.value)

// Couleur stable par tracé : angle d'or pour éviter les teintes voisines.
const colorOf = (id: string) => {
  const index = Math.max(0, tracks.value.findIndex((track) => track.id === id))
  return `hsl(${Math.round((index * 137.508) % 360)} 68% 42%)`
}

const formatDistance = (distance: number | null) =>
  distance === null ? '—' : `${Number(distance.toFixed(1))} km`

const applyStyles = () => {
  const focus = focusId.value
  drawn.forEach(({ casing, line }, id) => {
    const on = id === focus
    const dim = focus !== null && !on
    casing.setStyle({ weight: on ? 11 : 7, opacity: dim ? 0.15 : 0.95 })
    line.setStyle({ weight: on ? 6 : 4, opacity: dim ? 0.3 : 1 })
    if (on) {
      casing.bringToFront()
      line.bringToFront()
    }
  })
}

const moveMap = (action: (current: L.Map) => void) => {
  if (!map) return
  programmaticMove = true
  try {
    action(map)
  } finally {
    programmaticMove = false
  }
}

const fitAll = () => {
  const bounds = L.latLngBounds([])
  geometries.forEach((geometry, id) => {
    if (tracks.value.some((track) => track.id === id)) bounds.extend(geometry.bounds)
  })
  if (!bounds.isValid()) return
  moveMap((current) => current.fitBounds(bounds, { padding: [32, 32], animate: false }))
}

const drawTrack = (track: GpxTrack, geometry: TrackGeometry) => {
  if (!layer) return
  const casing = L.polyline(geometry.points, {
    color: '#ffffff',
    weight: 7,
    opacity: 0.95,
    lineCap: 'round',
    lineJoin: 'round',
    interactive: false,
  }).addTo(layer)
  const line = L.polyline(geometry.points, {
    color: colorOf(track.id),
    weight: 4,
    lineCap: 'round',
    lineJoin: 'round',
    bubblingMouseEvents: false,
  })
    .bindTooltip(track.title, { sticky: true, direction: 'top', offset: [0, -4] })
    .on('mouseover', () => (hoveredId.value = track.id))
    .on('mouseout', () => (hoveredId.value = null))
    .on('click', () => selectTrack(track, false))
    .addTo(layer)
  drawn.set(track.id, { casing, line })
}

const readGeometry = async (track: GpxTrack, signal: AbortSignal): Promise<TrackGeometry> => {
  const parsed = await fetchGpx(track.file_url, signal)
  const points = parsed.points as L.LatLngTuple[]
  return {
    points,
    bounds: L.latLngBounds(points),
    distanceKm: parsed.distanceKm,
    elevationGain: parsed.elevationGain,
    profile: parsed.profile,
  }
}

const loadGeometries = async (list: GpxTrack[], token: number, controller: AbortController) => {
  loadingGeometries.value = true
  const queue = [...list]
  let firstDraw = true

  const worker = async () => {
    for (let track = queue.shift(); track; track = queue.shift()) {
      if (token !== loadToken) return
      try {
        const geometry = await readGeometry(track, controller.signal)
        if (token !== loadToken) return
        geometries.set(track.id, geometry)
        drawTrack(track, geometry)
        applyStyles()
        if (firstDraw) {
          firstDraw = false
          fitAll()
        }
      } catch {
        if (token === loadToken && !controller.signal.aborted) failedIds.add(track.id)
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  if (token !== loadToken) return
  loadingGeometries.value = false
  fitAll()
  mapMoved.value = false
}

let controller: AbortController | null = null

const totalCount = ref(0)
const batchOffset = ref(0)
const hasOtherBatches = computed(() => totalCount.value > PAGE_SIZE)
const batchLabel = computed(() => {
  const from = batchOffset.value + 1
  return `${from}–${Math.min(batchOffset.value + tracks.value.length, totalCount.value)} sur ${totalCount.value}`
})

/** Charge un lot de PAGE_SIZE parcours à partir de `offset` (0 = premiers parcours). */
const fetchTracks = async (offset = 0) => {
  const token = ++loadToken
  controller?.abort()
  controller = new AbortController()

  isLoading.value = true
  errorMessage.value = ''
  tracks.value = []
  geometries.clear()
  failedIds.clear()
  drawn.clear()
  layer?.clearLayers()
  selectionFrame?.remove()
  selectionFrame = null
  selectedId.value = null
  hoveredId.value = null
  zoneBounds.value = null
  mapMoved.value = false

  try {
    const filters = appliedFilters.value
    let query = getSupabaseClient()
      .from('gpx_tracks')
      .select('id, title, file_url, start_location, end_location, distance, created_at', {
        count: 'exact',
      })
      .order('created_at', { ascending: false })

    if (isMyTracks.value) {
      const {
        data: { session },
        error: sessionError,
      } = await getSupabaseClient().auth.getSession()
      if (sessionError) throw sessionError
      if (!session) throw new Error('Connecte-toi pour consulter tes parcours GPX.')
      query = query.eq('user_id', session.user.id)
    }
    if (filters.startLocation) query = query.ilike('start_location', `%${filters.startLocation}%`)
    if (filters.endLocation) query = query.ilike('end_location', `%${filters.endLocation}%`)
    if (filters.minDistance !== null) query = query.gte('distance', filters.minDistance)
    if (filters.maxDistance !== null) query = query.lte('distance', filters.maxDistance)

    const { data, count, error } = await query.range(offset, offset + PAGE_SIZE - 1)
    if (error) throw error
    if (token !== loadToken) return
    totalCount.value = count ?? data?.length ?? 0
    batchOffset.value = offset

    tracks.value = data ?? []
    isLoading.value = false
    void loadGeometries(tracks.value, token, controller)
  } catch (error) {
    if (token !== loadToken) return
    errorMessage.value =
      error instanceof Error ? error.message : 'Impossible de charger les parcours GPX.'
    isLoading.value = false
  }
}

const updateSelectionFrame = () => {
  selectionFrame?.remove()
  selectionFrame = null
  const geometry = selectedGeometry.value
  if (!map || !geometry) return
  selectionFrame = L.rectangle(geometry.bounds.pad(0.04), {
    color: '#000000',
    weight: 3,
    fill: false,
    interactive: false,
    lineJoin: 'round',
  }).addTo(map)
}

const selectTrack = (track: GpxTrack, fly = true) => {
  selectedId.value = track.id
  const geometry = geometries.get(track.id)
  if (fly && geometry) {
    moveMap((current) =>
      current.fitBounds(geometry.bounds, {
        paddingTopLeft: [48, 48],
        paddingBottomRight: [48, 48],
        maxZoom: 14,
        animate: false,
      }),
    )
  }
  if (!fly) {
    void nextTick(() => {
      listElement.value
        ?.querySelector(`[data-track="${CSS.escape(track.id)}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }
}

const closeSelection = () => {
  selectedId.value = null
}

const searchInZone = () => {
  if (!map) return
  zoneBounds.value = map.getBounds()
  mapMoved.value = false
  if (selectedId.value && !visibleTracks.value.some((t) => t.id === selectedId.value)) {
    selectedId.value = null
  }
}

const showAll = () => {
  zoneBounds.value = null
  mapMoved.value = false
  fitAll()
}

/** Remplace les parcours affichés par le lot suivant, puis reboucle au début. */
const showOtherTracks = () => {
  const next = batchOffset.value + PAGE_SIZE
  void fetchTracks(next < totalCount.value ? next : 0)
}

const applyFilters = () => {
  filterError.value = ''
  const min = typeof minDistance.value === 'number' ? minDistance.value : null
  const max = typeof maxDistance.value === 'number' ? maxDistance.value : null
  if (min !== null && max !== null && min > max) {
    filterError.value = 'La distance minimale doit être inférieure ou égale à la distance maximale.'
    return
  }
  appliedFilters.value = {
    startLocation: startLocation.value.trim(),
    endLocation: endLocation.value.trim(),
    minDistance: min,
    maxDistance: max,
  }
  void fetchTracks()
}

const clearFilters = () => {
  startLocation.value = ''
  endLocation.value = ''
  minDistance.value = null
  maxDistance.value = null
  filterError.value = ''
  appliedFilters.value = { startLocation: '', endLocation: '', minDistance: null, maxDistance: null }
  void fetchTracks()
}

const setScope = (mine: boolean) => {
  if (mine === isMyTracks.value) return
  void router.replace({ name: 'gpx', query: mine ? { mine: '1' } : {} })
}

const downloadTrack = async (track: GpxTrack) => {
  downloadingId.value = track.id
  downloadError.value = ''
  try {
    const response = await fetch(track.file_url)
    if (!response.ok) throw new Error('Le fichier GPX ne peut pas être téléchargé.')
    const objectUrl = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = `${track.title.replace(/[^a-z0-9]+/gi, '-')}.gpx`
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(objectUrl)
  } catch (error) {
    downloadError.value =
      error instanceof Error ? error.message : 'Impossible de télécharger ce GPX.'
  } finally {
    downloadingId.value = null
  }
}

watch(focusId, applyStyles)
watch([selectedId, selectedGeometry], updateSelectionFrame)
watch(() => route.query.mine, () => void fetchTracks())

onMounted(() => {
  if (mapContainer.value) {
    map = L.map(mapContainer.value, { zoomControl: true }).setView([46.67, -1.43], 10)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map)
    layer = L.layerGroup().addTo(map)
    map.on('click', closeSelection)
    map.on('moveend', () => {
      if (!programmaticMove) mapMoved.value = true
    })
  }
  void fetchTracks()
})

onBeforeUnmount(() => {
  loadToken++
  controller?.abort()
  map?.remove()
  map = null
})
</script>

<template>
  <main class="app-page gpx-page min-h-screen px-4 pt-4 pb-28 sm:px-6">
    <header class="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h1 class="app-page-title text-2xl font-bold">Carte et GPX</h1>
      <div class="flex items-center gap-2">
        <div class="gpx-segment" role="group" aria-label="Portée des parcours">
          <button type="button" :class="{ active: !isMyTracks }" @click="setScope(false)">
            Tous
          </button>
          <button type="button" :class="{ active: isMyTracks }" @click="setScope(true)">
            Mes GPX
          </button>
        </div>
        <button
          type="button"
          class="gpx-pill gpx-filter-toggle"
          :aria-expanded="filtersOpen"
          @click="filtersOpen = !filtersOpen"
        >
          <Filter class="h-4 w-4" />
          Filtres
          <span v-if="activeFilterCount" class="gpx-badge">{{ activeFilterCount }}</span>
        </button>
        <span class="gpx-pill" aria-live="polite">
          {{ drawnCount }}/{{ tracks.length }} tracés
        </span>
        <button
          v-if="hasOtherBatches"
          type="button"
          class="gpx-pill gpx-filter-toggle gpx-other"
          :disabled="isLoading || loadingGeometries"
          :title="`Parcours ${batchLabel}`"
          @click="showOtherTracks"
        >
          <Shuffle class="h-4 w-4" />
          Afficher d’autres GPX
        </button>
      </div>
    </header>

    <form
      v-if="filtersOpen"
      class="surface-card mb-4 space-y-4 rounded-2xl p-4 shadow-sm"
      @submit.prevent="applyFilters"
    >
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <AddressAutocomplete
          id="gpx-filter-start"
          v-model="startLocation"
          label="Départ"
          placeholder="Ex. La Roche-sur-Yon"
        />
        <AddressAutocomplete
          id="gpx-filter-end"
          v-model="endLocation"
          label="Arrivée"
          placeholder="Ex. Les Sables-d’Olonne"
        />
        <label class="block text-sm font-semibold">
          Distance minimale (km)
          <input
            v-model.number="minDistance"
            type="number"
            min="0"
            step="1"
            class="mt-1 w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 outline-none focus:ring-2 focus:ring-red-500"
          />
        </label>
        <label class="block text-sm font-semibold">
          Distance maximale (km)
          <input
            v-model.number="maxDistance"
            type="number"
            min="0"
            step="1"
            class="mt-1 w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 outline-none focus:ring-2 focus:ring-red-500"
          />
        </label>
      </div>
      <p v-if="filterError" role="alert" class="text-sm text-red-500">{{ filterError }}</p>
      <div class="flex flex-wrap gap-3">
        <button type="submit" class="gpx-action gpx-action-primary">
          <Search class="h-4 w-4" />
          Filtrer
        </button>
        <button type="button" class="gpx-action" @click="clearFilters">
          <X class="h-4 w-4" />
          Effacer
        </button>
      </div>
    </form>

    <p v-if="errorMessage" role="alert" class="mb-4 rounded-xl bg-red-50 p-3 text-sm text-red-700">
      {{ errorMessage }}
    </p>
    <p v-if="downloadError" role="alert" class="mb-4 rounded-xl bg-red-50 p-3 text-sm text-red-700">
      {{ downloadError }}
    </p>

    <div class="gpx-layout">
      <section class="gpx-map-wrap" aria-label="Carte des parcours">
        <div ref="mapContainer" class="gpx-map" />
        <button
          v-if="mapMoved && !isLoading"
          type="button"
          class="gpx-search-zone"
          @click="searchInZone"
        >
          <Search class="h-4 w-4" />
          Rechercher dans cette zone
        </button>
        <div v-if="selectedTrack" class="gpx-sheet" role="dialog" :aria-label="selectedTrack.title">
          <header class="gpx-sheet-head">
            <span class="gpx-sheet-dot" :style="{ background: colorOf(selectedTrack.id) }" />
            <div class="min-w-0 flex-1">
              <h3 class="gpx-sheet-title">{{ selectedTrack.title }}</h3>
              <p class="gpx-sheet-sub">
                {{ selectedTrack.start_location || 'Départ non renseigné' }}
                <template v-if="selectedTrack.end_location"> → {{ selectedTrack.end_location }}</template>
              </p>
            </div>
            <button type="button" class="gpx-icon-btn" aria-label="Fermer" @click="closeSelection">
              <X class="h-5 w-5" />
            </button>
          </header>
          <dl class="gpx-sheet-stats">
            <div>
              <dt>Distance</dt>
              <dd>
                {{ formatDistance(selectedTrack.distance ?? selectedGeometry?.distanceKm ?? null) }}
              </dd>
            </div>
            <div>
              <dt>Dénivelé positif</dt>
              <dd>
                {{ selectedGeometry?.elevationGain != null ? `${selectedGeometry.elevationGain} m` : '—' }}
              </dd>
            </div>
          </dl>
          <ElevationProfile
            v-if="selectedGeometry && selectedGeometry.profile.length > 1"
            :profile="selectedGeometry.profile"
            :color="colorOf(selectedTrack.id)"
            class="gpx-sheet-profile"
          />
          <router-link
            :to="{ name: 'gpx-detail', params: { id: selectedTrack.id } }"
            class="gpx-sheet-cta"
          >
            <Route class="h-5 w-5" />
            Voir le parcours
          </router-link>
        </div>
        <p v-if="isLoading || loadingGeometries" class="gpx-map-status">
          Chargement des tracés...
        </p>
      </section>

      <aside class="gpx-list-panel" aria-label="Parcours visibles">
        <div class="mb-3 flex items-baseline justify-between gap-2">
          <h2 class="text-lg font-bold">
            {{ zoneBounds ? 'Parcours dans la zone' : 'Parcours visibles' }}
            <span class="gpx-muted font-medium">({{ visibleTracks.length }})</span>
          </h2>
          <button v-if="zoneBounds" type="button" class="gpx-link" @click="showAll">
            Tout afficher
          </button>
        </div>

        <ul ref="listElement" class="gpx-list">
          <li v-if="isLoading" class="gpx-muted py-6 text-center text-sm">
            Chargement des parcours...
          </li>
          <li
            v-else-if="visibleTracks.length === 0 && !errorMessage"
            class="gpx-muted py-6 text-center text-sm"
          >
            {{
              zoneBounds
                ? 'Aucun parcours dans cette zone.'
                : isMyTracks
                  ? 'Tu n’as pas encore envoyé de parcours GPX.'
                  : 'Aucun parcours ne correspond à ces filtres.'
            }}
          </li>
          <li
            v-for="track in visibleTracks"
            :key="track.id"
            :data-track="track.id"
            class="gpx-item surface-card"
            :class="{ selected: selectedId === track.id }"
            :style="{ '--track-color': colorOf(track.id) }"
            @mouseenter="hoveredId = track.id"
            @mouseleave="hoveredId = null"
          >
            <button type="button" class="gpx-item-main" @click="selectTrack(track)">
              <span class="gpx-item-top">
                <span class="gpx-item-title">{{ track.title }}</span>
                <span class="gpx-item-distance">{{ formatDistance(track.distance) }}</span>
              </span>
              <span class="gpx-item-sub">
                {{ track.start_location || 'Départ non renseigné' }}
                <template v-if="track.end_location"> → {{ track.end_location }}</template>
              </span>
              <span v-if="failedIds.has(track.id)" class="gpx-item-warn">
                Tracé illisible sur la carte
              </span>
              <span v-else-if="!geometries.has(track.id) && loadingGeometries" class="gpx-muted gpx-item-sub">
                Chargement du tracé...
              </span>
            </button>
            <div class="gpx-item-actions">
              <router-link
                :to="{ name: 'gpx-detail', params: { id: track.id } }"
                class="gpx-icon-btn"
                :aria-label="`Afficher ${track.title}`"
                title="Voir le parcours"
              >
                <Route class="h-4 w-4" />
              </router-link>
              <button
                type="button"
                class="gpx-icon-btn"
                :aria-label="`Télécharger ${track.title}`"
                :title="downloadingId === track.id ? 'Téléchargement...' : 'Télécharger le GPX'"
                :disabled="downloadingId === track.id"
                @click="downloadTrack(track)"
              >
                <Download class="h-4 w-4" />
              </button>
            </div>
          </li>
        </ul>
      </aside>
    </div>
  </main>
</template>

<style scoped>
.gpx-page {
  --gpx-green: #156555;
  --gpx-red: #661b23;
  --gpx-text: #f3f6f4;
  --gpx-muted: rgb(231 238 233 / 65%);
  --gpx-surface: rgb(255 255 255 / 8%);
  --gpx-border: rgb(255 255 255 / 14%);
  --gpx-sheet: rgb(18 24 20 / 97%);
  color: var(--gpx-text);
}

:global(.theme-light) .gpx-page {
  --gpx-text: #17211b;
  --gpx-muted: #65736a;
  --gpx-surface: rgb(255 255 255 / 90%);
  --gpx-border: rgb(33 54 40 / 12%);
  --gpx-sheet: rgb(255 255 255 / 98%);
}

.gpx-muted {
  color: var(--gpx-muted);
}

.gpx-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  min-height: 2.25rem;
  padding: 0 0.9rem;
  border: 1px solid var(--gpx-border);
  border-radius: 9999px;
  background: var(--gpx-surface);
  color: var(--gpx-text);
  font-size: 0.85rem;
  font-weight: 600;
}

.gpx-filter-toggle {
  cursor: pointer;
}

.gpx-other {
  border-color: transparent;
  background: var(--gpx-green);
  color: #fff;
}

.gpx-other:disabled {
  opacity: 0.6;
  cursor: default;
}

.gpx-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.2rem;
  height: 1.2rem;
  border-radius: 9999px;
  background: var(--gpx-red);
  color: #fff;
  font-size: 0.7rem;
}

.gpx-segment {
  display: inline-flex;
  padding: 0.2rem;
  border: 1px solid var(--gpx-border);
  border-radius: 9999px;
  background: var(--gpx-surface);
}

.gpx-segment button {
  min-height: 1.9rem;
  padding: 0 0.85rem;
  border-radius: 9999px;
  color: var(--gpx-text);
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
}

.gpx-segment button.active {
  background: var(--gpx-green);
  color: #fff;
}

.gpx-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 2.75rem;
  padding: 0 1rem;
  border: 1px solid var(--gpx-border);
  border-radius: 0.75rem;
  color: var(--gpx-text);
  font-size: 0.875rem;
  font-weight: 600;
  cursor: pointer;
}

.gpx-action-primary {
  border-color: transparent;
  background: var(--gpx-green);
  color: #fff;
}

.gpx-layout {
  display: grid;
  grid-template-columns: 1fr;
  gap: 1rem;
}

.gpx-map-wrap {
  position: relative;
  overflow: hidden;
  height: 58vh;
  min-height: 20rem;
  border: 1px solid var(--gpx-border);
  border-radius: 1.5rem;
  background: #dfe6e1;
  box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
}

.gpx-map {
  position: absolute;
  inset: 0;
  z-index: 0;
}

.gpx-search-zone {
  position: absolute;
  top: 0.9rem;
  left: 50%;
  z-index: 1000;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 2.75rem;
  padding: 0 1.3rem;
  transform: translateX(-50%);
  border-radius: 9999px;
  background: var(--gpx-red);
  box-shadow: 0 6px 18px rgb(0 0 0 / 30%);
  color: #fff;
  font-size: 0.95rem;
  font-weight: 700;
  white-space: nowrap;
  cursor: pointer;
}

.gpx-search-zone:hover {
  filter: brightness(1.15);
}

.gpx-map-status {
  position: absolute;
  bottom: 0.9rem;
  left: 0.9rem;
  z-index: 1000;
  padding: 0.4rem 0.8rem;
  border-radius: 9999px;
  background: rgb(255 255 255 / 94%);
  color: #17211b;
  font-size: 0.8rem;
  font-weight: 600;
  box-shadow: 0 2px 8px rgb(0 0 0 / 18%);
}

.gpx-list {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.gpx-item {
  position: relative;
  display: flex;
  align-items: stretch;
  gap: 0.25rem;
  padding: 0.25rem 0.5rem 0.25rem 0;
  overflow: hidden;
  border-radius: 1rem;
  border: 1px solid var(--gpx-border);
  transition:
    border-color 0.15s,
    transform 0.15s;
}

.gpx-item::before {
  content: '';
  flex: none;
  width: 0.35rem;
  margin: 0.45rem 0.4rem 0.45rem 0.55rem;
  border-radius: 9999px;
  background: var(--track-color);
}

.gpx-item.selected {
  border-color: var(--track-color);
  box-shadow: 0 0 0 1px var(--track-color);
}

.gpx-item-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
  padding: 0.6rem 0.25rem;
  text-align: left;
  color: inherit;
  cursor: pointer;
}

.gpx-item-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
}

.gpx-item-title {
  overflow: hidden;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gpx-item-distance {
  flex: none;
  font-weight: 700;
}

.gpx-item-sub {
  overflow: hidden;
  color: var(--gpx-muted);
  font-size: 0.85rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gpx-item-warn {
  color: #ef4444;
  font-size: 0.8rem;
}

.gpx-item-actions {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.2rem;
}

.gpx-icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.1rem;
  height: 2.1rem;
  border-radius: 9999px;
  color: var(--gpx-text);
  cursor: pointer;
}

.gpx-icon-btn:hover {
  background: rgb(127 127 127 / 20%);
}

.gpx-icon-btn:disabled {
  opacity: 0.5;
}

.gpx-link {
  color: var(--gpx-text);
  font-size: 0.85rem;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
}

.gpx-sheet {
  position: absolute;
  right: 0.75rem;
  bottom: 0.75rem;
  left: 0.75rem;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  max-height: calc(100% - 1.5rem);
  padding: 1rem;
  overflow-y: auto;
  border: 1px solid var(--gpx-border);
  border-radius: 1.5rem;
  background: var(--gpx-sheet);
  box-shadow: 0 12px 32px rgb(0 0 0 / 30%);
  color: var(--gpx-text);
}

.gpx-sheet-head {
  display: flex;
  align-items: flex-start;
  gap: 0.7rem;
}

.gpx-sheet-dot {
  flex: none;
  width: 0.9rem;
  height: 0.9rem;
  margin-top: 0.5rem;
  border-radius: 9999px;
}

.gpx-sheet-title {
  margin: 0;
  font-size: 1.2rem;
  font-weight: 700;
  line-height: 1.25;
}

.gpx-sheet-sub {
  margin: 0.2rem 0 0;
  color: var(--gpx-muted);
  font-size: 0.85rem;
}

.gpx-sheet-stats {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.75rem;
  margin: 0;
}

.gpx-sheet-stats dt {
  color: var(--gpx-muted);
  font-size: 0.85rem;
}

.gpx-sheet-stats dd {
  margin: 0;
  font-size: 1.5rem;
  font-weight: 700;
}

.gpx-sheet-cta {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 3rem;
  border-radius: 9999px;
  background: var(--gpx-red);
  color: #fff;
  font-weight: 700;
}

.gpx-sheet-cta:hover {
  filter: brightness(1.15);
}

@media (min-width: 640px) {
  .gpx-sheet {
    right: auto;
    width: 22rem;
  }
}

@media (min-width: 1024px) {
  .gpx-layout {
    grid-template-columns: minmax(0, 1fr) 22.5rem;
    align-items: start;
  }

  .gpx-map-wrap {
    height: calc(100vh - 11rem);
    min-height: 32rem;
  }

  .gpx-list {
    max-height: calc(100vh - 14.5rem);
    min-height: 28rem;
    overflow-y: auto;
    padding-right: 0.35rem;
  }
}
</style>
