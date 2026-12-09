<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { Calendar, Download, Flag, MapPin } from 'lucide-vue-next'
import ElevationProfile from '../components/ElevationProfile.vue'
import RideGpxMap from '../components/RideGpxMap.vue'
import { getSupabaseClient } from '../supabase.ts'
import { fetchGpx, type ParsedGpx } from '../utils/gpxStats'

interface GpxTrack {
  id: string
  title: string
  file_url: string
  start_location: string | null
  end_location: string | null
  distance: number | null
  created_at: string
}

const route = useRoute()
const track = ref<GpxTrack | null>(null)
const stats = ref<ParsedGpx | null>(null)
const isLoading = ref(true)
const errorMessage = ref('')
const isDownloading = ref(false)
const downloadError = ref('')

const distanceLabel = computed(() => {
  const value = track.value?.distance ?? stats.value?.distanceKm ?? null
  return value === null ? '—' : `${Number(value.toFixed(1))}`
})
const gainLabel = computed(() =>
  stats.value?.elevationGain != null ? `${stats.value.elevationGain}` : '—',
)
const maxAltitude = computed(() => {
  const profile = stats.value?.profile ?? []
  return profile.length ? `${Math.round(Math.max(...profile.map((p) => p.elevation)))}` : '—'
})

watch(
  () => route.params.id,
  async (id) => {
    if (typeof id !== 'string') return

    isLoading.value = true
    errorMessage.value = ''
    stats.value = null

    try {
      const { data, error } = await getSupabaseClient()
        .from('gpx_tracks')
        .select('id, title, file_url, start_location, end_location, distance, created_at')
        .eq('id', id)
        .single()

      if (error) throw error
      track.value = data
      // Les statistiques sont facultatives : une erreur de lecture ne bloque pas la page.
      fetchGpx(data.file_url)
        .then((parsed) => {
          if (track.value?.id === data.id) stats.value = parsed
        })
        .catch(() => undefined)
    } catch (error) {
      errorMessage.value =
        error instanceof Error ? error.message : 'Impossible de charger ce parcours.'
    } finally {
      isLoading.value = false
    }
  },
  { immediate: true },
)

const downloadTrack = async () => {
  if (!track.value) return

  isDownloading.value = true
  downloadError.value = ''

  try {
    const response = await fetch(track.value.file_url)
    if (!response.ok) throw new Error('Le fichier GPX ne peut pas être téléchargé.')

    const objectUrl = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = `${track.value.title.replace(/[^a-z0-9]+/gi, '-')}.gpx`
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(objectUrl)
  } catch (error) {
    downloadError.value =
      error instanceof Error ? error.message : 'Impossible de télécharger ce GPX.'
  } finally {
    isDownloading.value = false
  }
}

const formatCreatedDate = (date: string) =>
  new Date(date).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })
</script>

<template>
  <main class="app-page gpx-detail min-h-screen px-4 pt-4 pb-28 sm:px-6">
    <p v-if="isLoading" class="gpx-muted py-8 text-center text-sm">Chargement du parcours...</p>
    <p v-else-if="errorMessage" role="alert" class="rounded-xl bg-red-50 p-3 text-sm text-red-700">
      {{ errorMessage }}
    </p>

    <template v-else-if="track">
      <header class="gpx-hero surface-card">
        <div class="gpx-hero-text">
          <p class="gpx-eyebrow">Parcours GPX</p>
          <h1 class="app-page-title gpx-title">{{ track.title }}</h1>
          <ul class="gpx-meta">
            <li>
              <MapPin class="h-4 w-4" />
              {{ track.start_location || 'Départ non renseigné' }}
            </li>
            <li v-if="track.end_location">
              <Flag class="h-4 w-4" />
              {{ track.end_location }}
            </li>
            <li>
              <Calendar class="h-4 w-4" />
              Ajouté le {{ formatCreatedDate(track.created_at) }}
            </li>
          </ul>
        </div>
        <button type="button" class="gpx-cta" :disabled="isDownloading" @click="downloadTrack">
          <Download class="h-5 w-5" />
          {{ isDownloading ? 'Téléchargement...' : 'Télécharger le GPX' }}
        </button>
      </header>
      <p v-if="downloadError" role="alert" class="mb-4 text-sm text-red-500">{{ downloadError }}</p>

      <dl class="gpx-stats">
        <div class="gpx-stat surface-card">
          <dt>Distance</dt>
          <dd>{{ distanceLabel }} <small>km</small></dd>
        </div>
        <div class="gpx-stat surface-card">
          <dt>Dénivelé positif</dt>
          <dd>{{ gainLabel }} <small>m</small></dd>
        </div>
        <div class="gpx-stat surface-card">
          <dt>Altitude max</dt>
          <dd>{{ maxAltitude }} <small>m</small></dd>
        </div>
      </dl>

      <RideGpxMap :file-url="track.file_url" />

      <section
        v-if="stats && stats.profile.length > 1"
        class="gpx-profile surface-card"
        aria-label="Profil d'altitude"
      >
        <h2>Profil d'altitude</h2>
        <ElevationProfile :profile="stats.profile" color="#156555" />
      </section>
    </template>
  </main>
</template>

<style scoped>
.gpx-detail {
  --gpx-green: #156555;
  --gpx-red: #661b23;
  --gpx-muted: rgb(231 238 233 / 65%);
  color: #f3f6f4;
}

:global(.theme-light) .gpx-detail {
  --gpx-muted: #65736a;
  color: #17211b;
}

.gpx-muted {
  color: var(--gpx-muted);
}

.gpx-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1rem;
  padding: 1.4rem;
  border: 1px solid transparent;
  border-left: 0.35rem solid var(--gpx-green);
  border-radius: 1.5rem;
}

.gpx-eyebrow {
  margin: 0;
  color: var(--gpx-muted);
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.gpx-title {
  margin: 0.25rem 0 0.6rem;
  font-size: 1.75rem;
  font-weight: 800;
  line-height: 1.15;
}

.gpx-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem 1.1rem;
  margin: 0;
  padding: 0;
  color: var(--gpx-muted);
  font-size: 0.9rem;
  list-style: none;
}

.gpx-meta li {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
}

.gpx-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 3rem;
  padding: 0 1.4rem;
  border-radius: 9999px;
  background: var(--gpx-red);
  color: #fff;
  font-weight: 700;
  cursor: pointer;
}

.gpx-cta:hover {
  filter: brightness(1.15);
}

.gpx-cta:disabled {
  opacity: 0.6;
}

.gpx-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.75rem;
  margin: 0 0 1rem;
}

.gpx-stat {
  padding: 0.9rem 1rem;
  border: 1px solid transparent;
  border-top: 0.2rem solid var(--gpx-green);
  border-radius: 1.1rem;
}

.gpx-stat:nth-child(2) {
  border-top-color: var(--gpx-red);
}

.gpx-stat dt {
  color: var(--gpx-muted);
  font-size: 0.8rem;
}

.gpx-stat dd {
  margin: 0.15rem 0 0;
  font-size: 1.6rem;
  font-weight: 800;
}

.gpx-stat small {
  font-size: 0.9rem;
  font-weight: 600;
}

.gpx-profile {
  padding: 1.1rem 1.2rem;
  border: 1px solid transparent;
  border-radius: 1.5rem;
}

.gpx-profile h2 {
  margin: 0 0 0.6rem;
  font-size: 1.05rem;
  font-weight: 700;
}

@media (max-width: 480px) {
  .gpx-stats {
    gap: 0.5rem;
  }

  .gpx-stat dd {
    font-size: 1.25rem;
  }
}
</style>
