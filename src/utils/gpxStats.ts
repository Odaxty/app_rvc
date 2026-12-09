import { gpx as parseGpx } from '@tmcw/togeojson'

export interface ProfilePoint {
  /** Distance cumulée en km. */
  distance: number
  /** Altitude en mètres. */
  elevation: number
}

export interface ParsedGpx {
  /** Points [latitude, longitude] allégés pour l'affichage. */
  points: [number, number][]
  distanceKm: number
  /** Dénivelé positif en mètres, null si le GPX n'a pas d'altitude. */
  elevationGain: number | null
  /** Profil d'altitude échantillonné, vide si le GPX n'a pas d'altitude. */
  profile: ProfilePoint[]
}

const EARTH_RADIUS_KM = 6371
const toRad = (degrees: number) => (degrees * Math.PI) / 180

const haversine = (a: [number, number], b: [number, number]) => {
  const dLat = toRad(b[0] - a[0])
  const dLon = toRad(b[1] - a[1])
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h))
}

export const parseGpxText = (text: string, maxPoints = 400, profileSize = 120): ParsedGpx => {
  const xml = new DOMParser().parseFromString(text, 'application/xml')
  if (xml.querySelector('parsererror')) throw new Error('Le fichier GPX est invalide.')

  const coords: [number, number][] = []
  const elevations: (number | null)[] = []
  for (const feature of parseGpx(xml).features) {
    const geometry = feature.geometry
    const lines =
      geometry.type === 'LineString'
        ? [geometry.coordinates]
        : geometry.type === 'MultiLineString'
          ? geometry.coordinates
          : []
    for (const line of lines) {
      for (const [longitude, latitude, altitude] of line) {
        if (longitude === undefined || latitude === undefined) continue
        coords.push([latitude, longitude])
        elevations.push(typeof altitude === 'number' ? altitude : null)
      }
    }
  }
  if (coords.length < 2) throw new Error('La trace GPX ne contient pas assez de points.')

  const cumulative: number[] = [0]
  for (let i = 1; i < coords.length; i++) {
    cumulative.push((cumulative[i - 1] ?? 0) + haversine(coords[i - 1]!, coords[i]!))
  }
  const distanceKm = cumulative[cumulative.length - 1] ?? 0

  const step = Math.max(1, Math.ceil(coords.length / maxPoints))
  const points = coords.filter((_, i) => i % step === 0 || i === coords.length - 1)

  const hasElevation = elevations.every((value) => value !== null)
  let elevationGain: number | null = null
  const profile: ProfilePoint[] = []

  if (hasElevation) {
    const raw = elevations as number[]
    // Lissage (moyenne glissante) puis seuil d'hystérésis pour ignorer le bruit GPS.
    const radius = Math.max(1, Math.round(raw.length / 400))
    const smooth = raw.map((_, i) => {
      let sum = 0
      let n = 0
      for (let j = Math.max(0, i - radius); j <= Math.min(raw.length - 1, i + radius); j++) {
        sum += raw[j]!
        n++
      }
      return sum / n
    })
    let gain = 0
    let reference = smooth[0] ?? 0
    for (const value of smooth) {
      if (value - reference >= 3) {
        gain += value - reference
        reference = value
      } else if (reference - value >= 3) {
        reference = value
      }
    }
    elevationGain = Math.round(gain)

    const profileStep = Math.max(1, Math.floor(smooth.length / profileSize))
    for (let i = 0; i < smooth.length; i += profileStep) {
      profile.push({ distance: cumulative[i] ?? 0, elevation: smooth[i] ?? 0 })
    }
    const last = smooth.length - 1
    if ((profile[profile.length - 1]?.distance ?? 0) < (cumulative[last] ?? 0)) {
      profile.push({ distance: cumulative[last] ?? 0, elevation: smooth[last] ?? 0 })
    }
  }

  return { points, distanceKm, elevationGain, profile }
}

export const fetchGpx = async (url: string, signal?: AbortSignal): Promise<ParsedGpx> => {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('Impossible de télécharger la trace GPX.')
  return parseGpxText(await response.text())
}
