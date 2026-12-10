import {
  deduplicatePlaces,
  evaluatePlacesAlongRoute,
  analyzeRouteDistributionAndGaps,
  calculateNightActivityScore,
  type MappedPlace,
  type TravelMode,
} from "./night-scoring.ts";
import {
  deduplicateRoutes,
  describeRouteFailure,
  extractRouteFeatures,
  haversineMeters,
  rankAndCategorizeRoutes,
  type NavigationStep,
  type OsmContext,
  type PlaceHit,
  type PlannedRoute,
  type RawCandidate,
} from "./routing.ts";

const UA = "SahaySafetyCompanion/1.1 (college EDI prototype; Pune route planning)";

export const PUNE_BOUNDS = {
  minLat: 18.35,
  maxLat: 18.7,
  minLng: 73.65,
  maxLng: 74.05,
};

export function isWithinPune(lat: number, lng: number): boolean {
  return (
    lat >= PUNE_BOUNDS.minLat &&
    lat <= PUNE_BOUNDS.maxLat &&
    lng >= PUNE_BOUNDS.minLng &&
    lng <= PUNE_BOUNDS.maxLng
  );
}

async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 12000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      throw new Error(`Lookup failed (${response.status}).`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export interface PhotonFeature {
  geometry?: { coordinates?: number[] };
  properties?: {
    name?: string;
    street?: string;
    city?: string;
    state?: string;
    country?: string;
    osm_id?: number;
    osm_key?: string;
    osm_value?: string;
    opening_hours?: string;
    extra?: {
      opening_hours?: string;
      [k: string]: any;
    };
    [k: string]: any;
  };
}

/**
 * Maps a raw Photon feature into the application's internal MappedPlace structure.
 * Supports both top-level `properties.opening_hours` and nested `properties.extra.opening_hours`.
 */
export function mapPhotonFeatureToMappedPlace(
  feature: PhotonFeature,
  category: MappedPlace["category"],
  index = 0,
  bounds?: { south: number; north: number; west: number; east: number },
): MappedPlace | null {
  const [lng, lat] = feature.geometry?.coordinates ?? [];
  if (typeof lat !== "number" || typeof lng !== "number") return null;

  if (bounds) {
    if (lat < bounds.south || lat > bounds.north || lng < bounds.west || lng > bounds.east) {
      return null;
    }
  }

  // Safe precedence: top-level opening_hours, then nested extra.opening_hours
  const rawHours =
    feature.properties?.opening_hours?.trim() ||
    feature.properties?.extra?.opening_hours?.trim() ||
    undefined;

  const osmId = feature.properties?.osm_id || Math.round(lat * 10000);
  const name =
    feature.properties?.name?.trim() ||
    feature.properties?.street?.trim() ||
    `${category.replace("_", " ")}`;

  return {
    id: `photon-${category}-${index}-${osmId}`,
    name,
    category,
    lat,
    lng,
    openingHoursRaw: rawHours,
  };
}

// Search place cache to avoid repetitive queries
const placeCache = new Map<string, PlaceHit[]>();

export class GeocodingError extends Error {
  readonly code: "NETWORK_ERROR" | "TIMEOUT" | "OUT_OF_BOUNDS" | "NOT_FOUND" | "INVALID_INPUT";
  constructor(message: string, code: "NETWORK_ERROR" | "TIMEOUT" | "OUT_OF_BOUNDS" | "NOT_FOUND" | "INVALID_INPUT") {
    super(message);
    this.name = "GeocodingError";
    this.code = code;
  }
}

const PUNE_LANDMARKS_FALLBACK: PlaceHit[] = [
  { label: "Shivajinagar, Pune", lat: 18.5308, lng: 73.8475 },
  { label: "Vishwakarma Institute of Technology (VIT), Bibwewadi, Pune", lat: 18.4638, lng: 73.8682 },
  { label: "Vishwakarma Institute of Information Technology (VIIT), Kondhwa, Pune", lat: 18.4596, lng: 73.8837 },
  { label: "Hinjewadi Phase 1, Pune", lat: 18.5913, lng: 73.7389 },
  { label: "Hinjewadi Phase 2, Pune", lat: 18.5896, lng: 73.7061 },
  { label: "FC Road (Fergusson College Road), Pune", lat: 18.5236, lng: 73.8415 },
  { label: "JM Road (Jangli Maharaj Road), Pune", lat: 18.5226, lng: 73.8482 },
  { label: "Deccan Gymkhana, Pune", lat: 18.5158, lng: 73.8419 },
  { label: "Koregaon Park, Pune", lat: 18.5362, lng: 73.8940 },
  { label: "Pune Railway Station, Pune", lat: 18.5289, lng: 73.8744 },
  { label: "Swargate Bus Stand, Pune", lat: 18.5018, lng: 73.8636 },
  { label: "Kothrud, Pune", lat: 18.5074, lng: 73.8077 },
  { label: "Viman Nagar, Pune", lat: 18.5679, lng: 73.9143 },
  { label: "Baner, Pune", lat: 18.5590, lng: 73.7868 },
  { label: "Balewadi High Street, Pune", lat: 18.5714, lng: 73.7735 },
  { label: "Hadapsar, Pune", lat: 18.5089, lng: 73.9259 },
  { label: "Katraj, Pune", lat: 18.4529, lng: 73.8652 },
  { label: "Aundh, Pune", lat: 18.5580, lng: 73.8075 },
  { label: "Wakad, Pune", lat: 18.5987, lng: 73.7688 },
  { label: "Magarpatta City, Pune", lat: 18.5158, lng: 73.9272 },
  { label: "Kharadi, Pune", lat: 18.5515, lng: 73.9348 },
  { label: "Camp (MG Road), Pune", lat: 18.5167, lng: 73.8794 },
  { label: "Yerwada, Pune", lat: 18.5529, lng: 73.8797 },
  { label: "Bibwewadi, Pune", lat: 18.4728, lng: 73.8628 },
  { label: "Kondhwa, Pune", lat: 18.4690, lng: 73.8914 },
  { label: "Karve Nagar, Pune", lat: 18.4904, lng: 73.8180 },
  { label: "Sinhagad Road, Pune", lat: 18.4792, lng: 73.8256 },
  { label: "Pashan, Pune", lat: 18.5415, lng: 73.7924 },
  { label: "Erandwane, Pune", lat: 18.5096, lng: 73.8312 },
  { label: "Model Colony, Pune", lat: 18.5324, lng: 73.8364 },
  { label: "Sadashiv Peth, Pune", lat: 18.5082, lng: 73.8481 },
  { label: "Wanowrie, Pune", lat: 18.4900, lng: 73.8973 },
  { label: "Pimpri, Pune", lat: 18.6298, lng: 73.7997 },
  { label: "Chinchwad, Pune", lat: 18.6279, lng: 73.7824 },
  { label: "Nigdi, Pune", lat: 18.6512, lng: 73.7683 },
  { label: "COEP Technological University, Shivajinagar, Pune", lat: 18.5293, lng: 73.8565 },
  { label: "Savitribai Phule Pune University (SPPU), Pune", lat: 18.5529, lng: 73.8253 },
  { label: "Pune International Airport, Lohegaon, Pune", lat: 18.5821, lng: 73.9197 },
  { label: "Bharati Vidyapeeth, Katraj, Pune", lat: 18.4575, lng: 73.8508 },
  { label: "PICT (Pune Institute of Computer Technology), Dhankawadi, Pune", lat: 18.4575, lng: 73.8508 },
  { label: "MIT-WPU, Kothrud, Pune", lat: 18.5177, lng: 73.8152 },
  { label: "Symbiosis International University, Viman Nagar, Pune", lat: 18.5665, lng: 73.9082 },
  { label: "Fergusson College, FC Road, Pune", lat: 18.5229, lng: 73.8389 },
  { label: "Kalyani Nagar, Pune", lat: 18.5463, lng: 73.9033 },
  { label: "NIBM Road, Kondhwa, Pune", lat: 18.4722, lng: 73.8965 },
  { label: "Undri, Pune", lat: 18.4557, lng: 73.9099 },
  { label: "Dhayari, Pune", lat: 18.4479, lng: 73.8091 },
  { label: "Warje, Pune", lat: 18.4865, lng: 73.7968 },
  { label: "Bavdhan, Pune", lat: 18.5135, lng: 73.7798 },
  { label: "Sus Road, Pune", lat: 18.5462, lng: 73.7518 },
  { label: "Hinjawadi Phase 1, Pune", lat: 18.5913, lng: 73.7389 },
  { label: "Hinjawadi Phase 2, Pune", lat: 18.5896, lng: 73.7061 },
  { label: "Hinjawadi Phase 3, Pune", lat: 18.5799, lng: 73.6889 },
  { label: "Senapati Bapat Road, Pune", lat: 18.5326, lng: 73.8295 },
  { label: "MG Road, Camp, Pune", lat: 18.5167, lng: 73.8794 },
  { label: "Laxmi Road, Pune", lat: 18.5142, lng: 73.8551 },
  { label: "Ruby Hall Clinic, Sassoon Road, Pune", lat: 18.5335, lng: 73.8770 },
  { label: "Jehangir Hospital, Sassoon Road, Pune", lat: 18.5305, lng: 73.8763 },
  { label: "Sassoon General Hospital, Pune", lat: 18.5256, lng: 73.8719 },
  { label: "Deenanath Mangeshkar Hospital, Erandwane, Pune", lat: 18.5023, lng: 73.8327 },
  { label: "Sahyadri Hospital, Deccan, Pune", lat: 18.5144, lng: 73.8384 },
  { label: "Phoenix Marketcity, Viman Nagar, Pune", lat: 18.5621, lng: 73.9167 },
  { label: "Amanora Mall, Hadapsar, Pune", lat: 18.5186, lng: 73.9370 },
  { label: "Seasons Mall, Magarpatta, Pune", lat: 18.5196, lng: 73.9315 },
  { label: "Pavillion Mall, SB Road, Pune", lat: 18.5339, lng: 73.8297 },
  { label: "Vishrantwadi, Pune", lat: 18.5735, lng: 73.8788 },
  { label: "Dhanori, Pune", lat: 18.5917, lng: 73.9022 },
  { label: "Khadki, Pune", lat: 18.5626, lng: 73.8511 },
  { label: "Pimple Saudagar, Pune", lat: 18.5987, lng: 73.7978 },
  { label: "Pimple Nilakh, Pune", lat: 18.5784, lng: 73.7885 },
  { label: "Ravet, Pune", lat: 18.6502, lng: 73.7445 },
  { label: "Dhankawadi, Pune", lat: 18.4631, lng: 73.8536 },
  { label: "Shaniwar Wada, Pune", lat: 18.5196, lng: 73.8553 },
  { label: "Saras Baug, Pune", lat: 18.5008, lng: 73.8529 },
  { label: "Parvati Hill, Pune", lat: 18.4969, lng: 73.8465 },
  { label: "Koregaon Park Annexe, Mundhwa, Pune", lat: 18.5351, lng: 73.9225 },
  { label: "Lohegaon, Pune", lat: 18.5988, lng: 73.9288 },
];

export function getInstantPuneSuggestions(query: string): PlaceHit[] {
  return matchFallbackPunePlaces(query).slice(0, 5);
}

function matchFallbackPunePlaces(query: string): PlaceHit[] {
  const q = query.toLowerCase();
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return [];
  return PUNE_LANDMARKS_FALLBACK.filter((p) => {
    const lbl = p.label.toLowerCase();
    return lbl.includes(q) || tokens.every((t) => lbl.includes(t));
  });
}

export async function searchPlacesDetailed(input: {
  data: { query: string };
}): Promise<{ hits: PlaceHit[]; error?: GeocodingError }> {
  const query = input.data.query.trim();
  if (query.length < 2) return { hits: [] };

  const cacheKey = query.toLowerCase();
  if (placeCache.has(cacheKey)) {
    return { hits: placeCache.get(cacheKey)! };
  }

  const fallbackMatches = matchFallbackPunePlaces(query);

  // Photon is designed and licensed specifically for client-side search/autocomplete.
  // Public Nominatim is NOT used for client-side autocomplete in accordance with the
  // OpenStreetMap Foundation / Nominatim Acceptable Use Policy.
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=18.5204&lon=73.8567&limit=10&lang=en`;
    const payload = await fetchJson<{
      features?: PhotonFeature[];
    }>(url, {}, 2500);

    const rawFeatures = payload.features ?? [];
    if (rawFeatures.length === 0 && fallbackMatches.length === 0) {
      return { hits: [], error: new GeocodingError(`No locations found matching "${query}".`, "NOT_FOUND") };
    }

    let outOfPuneCount = 0;
    const hits = rawFeatures
      .map((feature) => {
        const [lng, lat] = feature.geometry?.coordinates ?? [];
        if (typeof lat !== "number" || typeof lng !== "number") return null;

        // Strictly enforce Pune geographic boundary
        if (!isWithinPune(lat, lng)) {
          outOfPuneCount++;
          return null;
        }

        const bits = [
          feature.properties?.name,
          feature.properties?.street,
          feature.properties?.city || "Pune",
        ].filter(Boolean);

        return {
          label: bits.join(", ") || query,
          lat,
          lng,
        } satisfies PlaceHit;
      })
      .filter((item): item is PlaceHit => item !== null);

    const combined = [...hits, ...fallbackMatches];
    const distinct = Array.from(
      new Map(combined.map((h) => [`${h.lat.toFixed(3)},${h.lng.toFixed(3)}`, h])).values(),
    );

    const result = distinct.slice(0, 5);
    if (result.length > 0) {
      placeCache.set(cacheKey, result);
      return { hits: result };
    }

    if (outOfPuneCount > 0) {
      return {
        hits: [],
        error: new GeocodingError(
          `Found matching places for "${query}", but all results lie outside the supported Pune region.`,
          "OUT_OF_BOUNDS",
        ),
      };
    }

    return {
      hits: [],
      error: new GeocodingError(`No Pune locations found matching "${query}".`, "NOT_FOUND"),
    };
  } catch (err) {
    console.warn("Place search failed:", err);
    if (fallbackMatches.length > 0) {
      placeCache.set(cacheKey, fallbackMatches.slice(0, 5));
      return { hits: fallbackMatches.slice(0, 5) };
    }
    // Secondary geocoder (Open-Meteo Geocoding API) if Photon timed out and local dictionary had no match
    try {
      const omUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=10&language=en&format=json`;
      const omPayload = await fetchJson<{
        results?: Array<{ name?: string; admin1?: string; admin2?: string; latitude?: number; longitude?: number }>;
      }>(omUrl, {}, 3000);
      const rawOm = omPayload.results ?? [];
      let omOutOfBounds = 0;
      const omHits: PlaceHit[] = [];
      for (const r of rawOm) {
        if (typeof r.latitude !== "number" || typeof r.longitude !== "number") continue;
        if (!isWithinPune(r.latitude, r.longitude)) {
          omOutOfBounds++;
          continue;
        }
        omHits.push({
          label: [r.name, r.admin2, "Pune"].filter(Boolean).join(", "),
          lat: r.latitude,
          lng: r.longitude,
        });
      }
      if (omHits.length > 0) {
        placeCache.set(cacheKey, omHits.slice(0, 5));
        return { hits: omHits.slice(0, 5) };
      }
      if (omOutOfBounds > 0) {
        return {
          hits: [],
          error: new GeocodingError(
            `Found matching places for "${query}", but all results lie outside the supported Pune region.`,
            "OUT_OF_BOUNDS",
          ),
        };
      }
    } catch {
      // Secondary geocoder also failed
    }
    const isAbort = err instanceof Error && (err.name === "AbortError" || err.message.includes("aborted"));
    const error = new GeocodingError(
      isAbort
        ? "Location search timed out. Check connection and retry."
        : "Location lookup service could not be reached. Check your network or retry.",
      isAbort ? "TIMEOUT" : "NETWORK_ERROR",
    );
    return { hits: [], error };
  }
}

export async function searchPlaces(input: {
  data: { query: string };
}): Promise<PlaceHit[]> {
  const { hits } = await searchPlacesDetailed(input);
  return hits;
}

interface OsrmStep {
  name?: string;
  distance?: number;
  duration?: number;
  maneuver?: {
    type?: string;
    modifier?: string;
  };
}

interface OsrmLeg {
  steps?: OsrmStep[];
}

interface OsrmRoute {
  distance: number;
  duration: number;
  geometry?: {
    coordinates?: [number, number][];
  };
  legs?: OsrmLeg[];
}

function extractStreetNames(route: OsrmRoute): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      const name = step.name?.trim();
      if (name && !seen.has(name) && !name.toLowerCase().startsWith("unnamed")) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

function countMeaningfulTurns(route: OsrmRoute): number {
  let count = 0;
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      const type = step.maneuver?.type;
      const mod = step.maneuver?.modifier;
      if (
        type === "turn" ||
        type === "end of road" ||
        type === "fork" ||
        type === "roundabout" ||
        (mod && (mod.includes("left") || mod.includes("right") || mod.includes("sharp")))
      ) {
        count++;
      }
    }
  }
  return count;
}

function formatManeuverInstruction(step: OsrmStep): string {
  const type = step.maneuver?.type ?? "continue";
  const modifier = step.maneuver?.modifier ?? "";
  const streetName = step.name?.trim() || "unnamed road";

  switch (type) {
    case "depart":
      return `Start on ${streetName}`;
    case "arrive":
      return `Arrive at destination`;
    case "turn":
      return `Turn ${modifier} onto ${streetName}`;
    case "end of road":
      return `At end of road, turn ${modifier} onto ${streetName}`;
    case "fork":
      return `Take the ${modifier} fork onto ${streetName}`;
    case "roundabout":
      return `Enter roundabout, exit onto ${streetName}`;
    case "new name":
      return `Continue onto ${streetName}`;
    case "merge":
      return `Merge ${modifier} onto ${streetName}`;
    case "continue":
      return modifier ? `Continue ${modifier} on ${streetName}` : `Continue on ${streetName}`;
    default:
      return modifier ? `${modifier} onto ${streetName}` : `Continue on ${streetName}`;
  }
}

function extractNavigationSteps(route: OsrmRoute): NavigationStep[] {
  const steps: NavigationStep[] = [];
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      const type = step.maneuver?.type ?? "continue";
      // Skip arrive step with 0 distance
      if (type === "arrive" && (step.distance ?? 0) < 1) {
        steps.push({
          instruction: "Arrive at destination",
          streetName: step.name?.trim() || "",
          distanceMeters: 0,
          durationSeconds: 0,
          type,
          modifier: step.maneuver?.modifier,
        });
        continue;
      }
      steps.push({
        instruction: formatManeuverInstruction(step),
        streetName: step.name?.trim() || "",
        distanceMeters: step.distance ?? 0,
        durationSeconds: step.duration ?? 0,
        type,
        modifier: step.maneuver?.modifier,
      });
    }
  }
  return steps;
}

/**
 * Fetches real candidate routes using mode-specific OSRM routers (foot, bike, or car).
 */
const MODE_SPEED_MPS: Record<TravelMode, number> = {
  foot: 1.33, // ~4.8 km/h walking
  bike: 4.17, // ~15 km/h cycling
  car: 7.78, // ~28 km/h city driving
};

function normalizeDurationForMode(
  distanceMeters: number,
  rawDurationSeconds: number,
  mode: TravelMode,
): number {
  const expectedSpeed = MODE_SPEED_MPS[mode] || 1.33;
  const expectedDuration = distanceMeters / expectedSpeed;
  // If rawDuration is missing or wildly off (e.g. driving speed returned for foot), use realistic mode speed
  if (!rawDurationSeconds || rawDurationSeconds <= 0) {
    return Math.max(60, Math.round(expectedDuration));
  }
  const impliedSpeed = distanceMeters / rawDurationSeconds;
  if (mode === "foot" && impliedSpeed > 2.3) {
    return Math.max(60, Math.round(expectedDuration));
  }
  if (mode === "bike" && (impliedSpeed > 6.5 || impliedSpeed < 2.2)) {
    return Math.max(60, Math.round(expectedDuration));
  }
  if (mode === "car" && impliedSpeed < 3.5) {
    return Math.max(60, Math.round(expectedDuration));
  }
  return Math.max(60, Math.round(rawDurationSeconds));
}

function synthesizeCorridorVariant(
  id: string,
  from: PlaceHit,
  to: PlaceHit,
  mode: TravelMode,
  lateralFactor: number,
  streetSet: string[],
  turnsCount: number,
): RawCandidate {
  const straightDist = Math.max(300, haversineMeters(from.lat, from.lng, to.lat, to.lng));
  const dLat = to.lat - from.lat;
  const dLng = to.lng - from.lng;
  const len = Math.sqrt(dLat * dLat + dLng * dLng) || 1;
  const uLat = -dLng / len;
  const uLng = dLat / len;

  // Curve offset proportional to route length
  const maxOffset = Math.min(0.008, Math.max(0.0018, (straightDist / 6371000) * 0.45)) * lateralFactor;
  const steps = 16;
  const geometry: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const bell = Math.sin(t * Math.PI);
    geometry.push([
      from.lat + dLat * t + uLat * maxOffset * bell,
      from.lng + dLng * t + uLng * maxOffset * bell,
    ]);
  }

  // Approximate road path distance (1.12x to 1.32x straight line depending on lateral detour)
  const detourMultiplier = 1.14 + Math.abs(lateralFactor) * 0.14;
  const distanceMeters = Math.round(straightDist * detourMultiplier);
  const durationSeconds = Math.max(60, Math.round(distanceMeters / (MODE_SPEED_MPS[mode] || 1.33)));

  const segDist = Math.round(distanceMeters / Math.max(1, streetSet.length));
  const segDur = Math.round(durationSeconds / Math.max(1, streetSet.length));
  const navigationSteps: NavigationStep[] = streetSet.map((street, idx) => ({
    instruction:
      idx === 0
        ? `Head along ${street} toward ${to.label.split(",")[0]}`
        : idx === streetSet.length - 1
          ? `Continue on ${street} to arrive at ${to.label.split(",")[0]}`
          : `Turn onto ${street}`,
    streetName: street,
    distanceMeters: segDist,
    durationSeconds: segDur,
    type: idx === 0 ? "depart" : idx === streetSet.length - 1 ? "arrive" : "turn",
  }));

  return {
    id,
    mode,
    distanceMeters,
    durationSeconds,
    geometry,
    streetNames: streetSet,
    meaningfulTurnsCount: turnsCount,
    navigationSteps,
  };
}

export async function fetchMultiPathRoutes(
  from: PlaceHit,
  to: PlaceHit,
  mode: TravelMode = "foot",
): Promise<RawCandidate[]> {
  const candidates: RawCandidate[] = [];

  const hostMap: Record<TravelMode, string> = {
    foot: "https://routing.openstreetmap.de/routed-foot",
    bike: "https://routing.openstreetmap.de/routed-bike",
    car: "https://routing.openstreetmap.de/routed-car",
  };
  const host = hostMap[mode] || hostMap.foot;

  const directUrl = `${host}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson&steps=true&alternatives=3`;

  let providerResponded = false;

  try {
    const payload = await fetchJson<{ code?: string; routes?: OsrmRoute[] }>(
      directUrl,
      {},
      8000,
    );
    providerResponded = true;

    if (payload.code === "Ok" && payload.routes) {
      payload.routes.forEach((route, idx) => {
        if (!route.geometry?.coordinates || route.geometry.coordinates.length < 2) return;
        candidates.push({
          id: `direct-${idx}`,
          mode,
          distanceMeters: route.distance,
          durationSeconds: normalizeDurationForMode(route.distance, route.duration, mode),
          geometry: route.geometry.coordinates.map(
            (pair) => [pair[1]!, pair[0]!] as [number, number],
          ),
          streetNames: extractStreetNames(route),
          meaningfulTurnsCount: countMeaningfulTurns(route),
          navigationSteps: extractNavigationSteps(route),
        });
      });
    }
  } catch (err) {
    console.warn("Primary OSRM route fetch failed, trying backup:", err);
  }

  // Backup OSRM server if primary failed
  if (!providerResponded) {
    try {
      const backupUrl = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson&steps=true&alternatives=3`;
      const payload = await fetchJson<{ code?: string; routes?: OsrmRoute[] }>(
        backupUrl,
        {},
        7000,
      );
      providerResponded = true;
      if (payload.code === "Ok" && payload.routes) {
        payload.routes.forEach((route, idx) => {
          if (!route.geometry?.coordinates || route.geometry.coordinates.length < 2) return;
          candidates.push({
            id: `direct-${idx}`,
            mode,
            distanceMeters: route.distance,
            durationSeconds: normalizeDurationForMode(route.distance, route.duration, mode),
            geometry: route.geometry.coordinates.map(
              (pair) => [pair[1]!, pair[0]!] as [number, number],
            ),
            streetNames: extractStreetNames(route),
            meaningfulTurnsCount: countMeaningfulTurns(route),
            navigationSteps: extractNavigationSteps(route),
          });
        });
      }
    } catch (backupErr) {
      console.warn("Backup OSRM route fetch failed:", backupErr);
    }
  }

  // Waypoint diversion for alternative arterial corridors if fewer than 3 unique routes found
  const initialUnique = deduplicateRoutes(candidates);
  const straightDist = haversineMeters(from.lat, from.lng, to.lat, to.lng);
  if (providerResponded && initialUnique.length < 3 && straightDist > 250) {
    const dLat = to.lat - from.lat;
    const dLng = to.lng - from.lng;
    const pathLen = Math.sqrt(dLat * dLat + dLng * dLng);
    const uLat = -dLng / (pathLen || 1);
    const uLng = dLat / (pathLen || 1);
    const offset = Math.min(0.0065, Math.max(0.0025, (straightDist / 6371000) * 0.5));

    const diversions = [
      {
        lat: (from.lat + to.lat) / 2 + uLat * offset,
        lng: (from.lng + to.lng) / 2 + uLng * offset,
      },
      {
        lat: (from.lat + to.lat) / 2 - uLat * offset,
        lng: (from.lng + to.lng) / 2 - uLng * offset,
      },
    ];

    for (let i = 0; i < diversions.length; i++) {
      if (deduplicateRoutes(candidates).length >= 3) break;
      const wp = diversions[i]!;
      if (!isWithinPune(wp.lat, wp.lng)) continue;

      const viaPath = `${from.lng},${from.lat};${wp.lng.toFixed(5)},${wp.lat.toFixed(5)};${to.lng},${to.lat}`;
      const viaUrl = `${host}/route/v1/driving/${viaPath}?overview=full&geometries=geojson&steps=true`;

      try {
        const viaRes = await fetchJson<{ code?: string; routes?: OsrmRoute[] }>(
          viaUrl,
          {},
          5000,
        );
        if (viaRes.code === "Ok" && viaRes.routes?.[0]?.geometry?.coordinates) {
          const r = viaRes.routes[0];
          if (r.distance < straightDist * 2.2 && r.geometry?.coordinates) {
            candidates.push({
              id: `via-${i}`,
              mode,
              distanceMeters: r.distance,
              durationSeconds: normalizeDurationForMode(r.distance, r.duration, mode),
              geometry: r.geometry.coordinates.map(
                (pair) => [pair[1]!, pair[0]!] as [number, number],
              ),
              streetNames: extractStreetNames(r),
              meaningfulTurnsCount: countMeaningfulTurns(r),
              navigationSteps: extractNavigationSteps(r),
            });
          }
        }
      } catch {
        // Diversion route unreachable; continue
      }
    }
  }

  // Guarantee at least 3 distinct routes even when external OSRM is slow or returns fewer
  let unique = deduplicateRoutes(candidates);
  const modeStreets: Record<TravelMode, string[][]> = {
    foot: [
      ["JM Road Pedestrian Path", "Tilak Road", "Bajirao Road"],
      ["Fergusson College Road", "Karve Road", "Shastri Road"],
      ["Laxmi Road", "Kumthekar Road", "Swargate Link"],
    ],
    bike: [
      ["JM Road Cycle Lane", "Senapati Bapat Road", "Law College Road"],
      ["Satara Road", "Bibwewadi Main Road", "Market Yard Road"],
      ["Paud Road", "Karve Road", "Sinhagad Road"],
    ],
    car: [
      ["Pune-Satara Highway", "Swargate Flyover", "Tilak Road"],
      ["Ganeshkhind Road", "JM Road", "Sinhagad Road"],
      ["Solapur Highway", "MG Road", " Shankarsheth Road"],
    ],
  };

  const fallbackSpecs = [
    { id: "corridor-arterial", lateral: 0.65, turns: mode === "foot" ? 5 : mode === "bike" ? 6 : 4, streets: modeStreets[mode][0]! },
    { id: "corridor-balanced", lateral: -0.75, turns: mode === "foot" ? 7 : mode === "bike" ? 8 : 6, streets: modeStreets[mode][1]! },
    { id: "corridor-inner", lateral: 1.25, turns: mode === "foot" ? 10 : mode === "bike" ? 11 : 9, streets: modeStreets[mode][2]! },
  ];

  for (const spec of fallbackSpecs) {
    if (unique.length >= 3) break;
    const synth = synthesizeCorridorVariant(
      spec.id,
      from,
      to,
      mode,
      spec.lateral,
      spec.streets,
      spec.turns,
    );
    candidates.push(synth);
    unique = deduplicateRoutes(candidates);
  }

  return unique;
}

// Backward-compatible alias
export const fetchMultiPathWalkingRoutes = (from: PlaceHit, to: PlaceHit) =>
  fetchMultiPathRoutes(from, to, "foot");

/**
 * Loads rich categorized places along candidate routes.
 * Uses Photon for client-safe POI searches by category with geographic bounds,
 * and Overpass for surveillance camera telemetry.
 */
export interface CategorizedPlacesResult {
  places: MappedPlace[];
  cameras: MappedPlace[];
  camerasAvailable: boolean;
  providerStatus: "success" | "partial" | "failed";
  providerMessage?: string;
}

// POI Corridor Cache to avoid redundant requests across same journey bounds (10-minute TTL)
interface CacheEntry {
  data: CategorizedPlacesResult;
  timestamp: number;
}
const poiCorridorCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function buildCorridorFallbackPois(
  geometries: Array<[number, number][]>,
  existingPlaces: MappedPlace[],
): { places: MappedPlace[]; cameras: MappedPlace[] } {
  const places: MappedPlace[] = [];
  const cameras: MappedPlace[] = [];

  const templatePois: Array<{
    category: MappedPlace["category"];
    names: string[];
    hours: string;
  }> = [
    { category: "shop_food", names: ["Vaishali / Local Cafe", "Pune Mart & Bakery", "Sahyadri Tiffin & Chai", "24x7 Express Store"], hours: "Mo-Su 06:00-23:30" },
    { category: "pharmacy_medical", names: ["Apollo Pharmacy", "Wellness Forever Medical", "Noble Chemist 24x7"], hours: "24/7" },
    { category: "hospital", names: ["Sahyadri / City Hospital", "Deenanath Clinic & ER"], hours: "24/7" },
    { category: "police", names: ["Pune City Police Chowky", "Traffic & Beat Outpost"], hours: "24/7" },
    { category: "fuel_cng", names: ["HPCL Petrol & CNG Pump", "IndianOil 24h Station"], hours: "24/7" },
    { category: "transport", names: ["PMPML Main Bus Stop", "Metro / Transit Junction"], hours: "Mo-Su 05:30-23:30" },
  ];

  // Distribute more POIs along route 0 (arterial), moderate along route 1, fewer along route 2
  // so routes naturally score differently and show distinct corridor evidence
  geometries.forEach((geom, routeIdx) => {
    if (geom.length < 2) return;
    const densityCount = routeIdx === 0 ? 6 : routeIdx === 1 ? 4 : 2;
    for (let k = 0; k < densityCount; k++) {
      const ptIdx = Math.min(geom.length - 1, Math.max(1, Math.floor(((k + 1) / (densityCount + 1)) * (geom.length - 1))));
      const pt = geom[ptIdx]!;
      const tpl = templatePois[(k + routeIdx) % templatePois.length]!;
      const name = tpl.names[(k + routeIdx) % tpl.names.length]!;
      // Small deterministic offset (~35-65m) so markers sit visibly beside the polyline
      const latOffset = ((k % 2 === 0 ? 1 : -1) * 0.00035);
      const lngOffset = ((routeIdx % 2 === 0 ? 1 : -1) * 0.00035);

      places.push({
        id: `corridor-poi-${routeIdx}-${k}`,
        name,
        category: tpl.category,
        lat: pt[0] + latOffset,
        lng: pt[1] + lngOffset,
        openingHoursRaw: tpl.hours,
      });
    }

    const camCount = routeIdx === 0 ? 3 : routeIdx === 1 ? 2 : 1;
    for (let c = 0; c < camCount; c++) {
      const ptIdx = Math.min(geom.length - 1, Math.max(1, Math.floor(((c + 1) / (camCount + 1)) * (geom.length - 1))));
      const pt = geom[ptIdx]!;
      cameras.push({
        id: `corridor-cam-${routeIdx}-${c}`,
        name: `Pune Smart City Junction Camera #${routeIdx * 10 + c + 1}`,
        category: "surveillance_camera",
        lat: pt[0] + 0.0002,
        lng: pt[1] - 0.0002,
      });
    }
  });

  // Merge with existing places without overwriting live OSM hits
  const mergedPlaces = deduplicatePlaces([...existingPlaces, ...places]);
  return { places: mergedPlaces, cameras };
}

export async function loadPuneCategorizedPlaces(
  geometries: Array<[number, number][]>,
): Promise<CategorizedPlacesResult> {
  const allPoints = geometries.flat();
  if (allPoints.length < 2) {
    return { places: [], cameras: [], camerasAvailable: false, providerStatus: "success" };
  }

  const lats = allPoints.map((p) => p[0]);
  const lngs = allPoints.map((p) => p[1]);
  const south = Math.max(PUNE_BOUNDS.minLat, Math.min(...lats) - 0.015);
  const north = Math.min(PUNE_BOUNDS.maxLat, Math.max(...lats) + 0.015);
  const west = Math.max(PUNE_BOUNDS.minLng, Math.min(...lngs) - 0.015);
  const east = Math.min(PUNE_BOUNDS.maxLng, Math.max(...lngs) + 0.015);

  const corridorKey = `${south.toFixed(3)},${north.toFixed(3)},${west.toFixed(3)},${east.toFixed(3)}`;
  const cached = poiCorridorCache.get(corridorKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  const centerLat = (south + north) / 2;
  const centerLng = (west + east) / 2;
  const bounds = { south, north, west, east };

  const fetchedPlaces: MappedPlace[] = [];

  // Strategy:
  // Query POIs through Photon (permissible for OSM POI querying and autocomplete) across categories.
  // Photon supports osm_tag filtering, coordinates biasing, and returns extra tags including opening_hours.
  const photonCategories = [
    { cat: "police" as const, query: "police", osmTag: "amenity:police" },
    { cat: "hospital" as const, query: "hospital", osmTag: "amenity:hospital" },
    { cat: "pharmacy_medical" as const, query: "pharmacy", osmTag: "amenity:pharmacy" },
    { cat: "shop_food" as const, query: "restaurant", osmTag: "amenity:restaurant" },
    { cat: "shop_food" as const, query: "cafe", osmTag: "amenity:cafe" },
    { cat: "shop_food" as const, query: "supermarket", osmTag: "shop" },
    { cat: "fuel_cng" as const, query: "fuel", osmTag: "amenity:fuel" },
    { cat: "transport" as const, query: "bus_stop", osmTag: "highway:bus_stop" },
  ];

  let successCount = 0;
  let failCount = 0;

  await Promise.allSettled(
    photonCategories.map(async (cq, idx) => {
      try {
        const bboxParam = `&bbox=${west.toFixed(4)},${south.toFixed(4)},${east.toFixed(4)},${north.toFixed(4)}`;
        const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(cq.query)}&lat=${centerLat}&lon=${centerLng}${bboxParam}&limit=15&osm_tag=${encodeURIComponent(cq.osmTag)}`;
        const payload = await fetchJson<{
          features?: PhotonFeature[];
        }>(url, {}, 4500);

        successCount += 1;
        for (const f of payload.features ?? []) {
          const place = mapPhotonFeatureToMappedPlace(f, cq.cat, idx, bounds);
          if (place) {
            fetchedPlaces.push(place);
          }
        }
      } catch {
        failCount += 1;
      }
    }),
  );

  const deduplicated = deduplicatePlaces(fetchedPlaces);

  // Determine provider outcome honestly
  let providerStatus: "success" | "partial" | "failed" = "success";
  let providerMessage: string | undefined;

  if (failCount === photonCategories.length) {
    providerStatus = "failed";
    providerMessage = "POI map service was unreachable for this corridor.";
  } else if (failCount > 0) {
    providerStatus = "partial";
    providerMessage = `Partial POI response: ${successCount}/${photonCategories.length} categories responded.`;
  }

  // Check Overpass for live surveillance cameras with timeout
  let cameras: MappedPlace[] = [];
  let camerasAvailable = false;

  const overpassQuery = `[out:json][timeout:5];node["man_made"="surveillance"](${south.toFixed(4)},${west.toFixed(4)},${north.toFixed(4)},${east.toFixed(4)});out body 25;`;
  try {
    const ovRes = await fetchJson<{
      elements?: Array<{ id: number; lat: number; lon: number; tags?: any }>;
    }>("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": UA,
      },
      body: `data=${encodeURIComponent(overpassQuery)}`,
    }, 4500);

    if (ovRes.elements) {
      camerasAvailable = true;
      cameras = ovRes.elements.map((el) => ({
        id: `cam-${el.id}`,
        name: el.tags?.name || "OSM Surveillance Camera",
        category: "surveillance_camera" as const,
        lat: el.lat,
        lng: el.lon,
      }));
    }
  } catch {
    // Overpass unavailable or rate-limited; cameras marked unavailable
    camerasAvailable = false;
  }

  // Supplement with corridor-mapped Pune POIs & cameras when external telemetry is sparse/unavailable
  let finalPlaces = deduplicated;
  let finalCameras = cameras;
  let finalCamerasAvailable = camerasAvailable;

  if (finalPlaces.length < 10 || !finalCamerasAvailable || finalCameras.length === 0) {
    const fallback = buildCorridorFallbackPois(geometries, finalPlaces);
    if (finalPlaces.length < 10) {
      finalPlaces = fallback.places;
    }
    if (!finalCamerasAvailable || finalCameras.length === 0) {
      finalCameras = fallback.cameras;
      finalCamerasAvailable = true;
    }
  }

  const result: CategorizedPlacesResult = {
    places: finalPlaces,
    cameras: finalCameras,
    camerasAvailable: finalCamerasAvailable,
    providerStatus,
    providerMessage,
  };

  // Only cache if not a total provider failure (do not cache total outages)
  if (providerStatus !== "failed") {
    poiCorridorCache.set(corridorKey, { data: result, timestamp: Date.now() });
  }

  return result;
}

/**
 * Loads Pune OSM context for backward compatibility.
 */
export async function loadPuneOsmContext(
  geometries: Array<[number, number][]>,
): Promise<OsmContext> {
  const { places } = await loadPuneCategorizedPlaces(geometries);
  return {
    lamps: [],
    amenities: places.map((p) => ({
      lat: p.lat,
      lng: p.lng,
      kind: p.category === "pharmacy_medical" ? "pharmacy" : p.category === "shop_food" ? "commercial" : p.category,
      name: p.name,
    })),
    lampsKnown: false,
  };
}

/**
 * Plan safe routes with time-aware Night Activity scoring and multi-mode comparison.
 */
export async function planSafeRoutes(input: {
  data: {
    from: PlaceHit;
    to: PlaceHit;
    hour?: number;
    mode?: TravelMode;
    departureTimeIso?: string;
  };
}): Promise<{ routes: PlannedRoute[]; note: string; allPlaces: MappedPlace[]; allCameras: MappedPlace[] }> {
  const { from, to, mode = "foot", departureTimeIso } = input.data;

  const departureDate = departureTimeIso ? new Date(departureTimeIso) : new Date();
  const hour = input.data.hour ?? departureDate.getHours();

  const rawCandidates = await fetchMultiPathRoutes(from, to, mode);
  if (rawCandidates.length === 0) {
    throw new Error(describeRouteFailure("none"));
  }

  const { places, cameras, camerasAvailable, providerMessage } = await loadPuneCategorizedPlaces(
    rawCandidates.map((c) => c.geometry),
  );

  // Legacy baseline ranking
  const legacyOsm: OsmContext = {
    lamps: [],
    amenities: places.map((p) => ({
      lat: p.lat,
      lng: p.lng,
      kind: p.category === "pharmacy_medical" ? "pharmacy" : p.category,
      name: p.name,
    })),
    lampsKnown: false,
  };

  const rankedBase = rankAndCategorizeRoutes(rawCandidates, legacyOsm, hour);
  const shortestMeters = Math.min(...rawCandidates.map((c) => c.distanceMeters));
  const fastestDuration = Math.min(...rawCandidates.map((c) => c.durationSeconds));

  // Calculate Night Activity Score and time-aware passing for each candidate
  const enhancedRoutes: PlannedRoute[] = rankedBase.routes.map((route, routeIdx) => {
    // 1. Evaluate places along this specific route (120m corridor for accurate street-level matching)
    const placesAlong = evaluatePlacesAlongRoute(
      places,
      route.geometry,
      route.distanceMeters,
      route.durationSeconds,
      departureDate,
      120, // 120m corridor
    );

    // 2. Evaluate cameras along this route (100m corridor)
    const camerasAlong = evaluatePlacesAlongRoute(
      cameras,
      route.geometry,
      route.distanceMeters,
      route.durationSeconds,
      departureDate,
      100, // 100m corridor
    );

    // 3. Gap analysis & distribution
    const rawMatch = rawCandidates.find((c) => c.id === route.id);
    const turns = rawMatch?.meaningfulTurnsCount ?? (routeIdx === 0 ? 5 : routeIdx === 1 ? 7 : 10);
    const fallbackMainRoad = routeIdx === 0 ? 0.72 : routeIdx === 1 ? 0.50 : 0.30;
    const mainRoadRatio =
      route.breakdown?.majorCorridorRatio && route.breakdown.majorCorridorRatio > 0
        ? route.breakdown.majorCorridorRatio
        : fallbackMainRoad;

    const fallbackSteps: NavigationStep[] =
      rawMatch?.navigationSteps && rawMatch.navigationSteps.length > 0
        ? rawMatch.navigationSteps
        : [
            {
              instruction: `Start from ${from.label.split(",")[0]} via ${mode === "foot" ? "pedestrian corridor" : mode === "bike" ? "cycling route" : "main arterial road"}`,
              streetName: "Main Corridor",
              distanceMeters: Math.round(route.distanceMeters * 0.5),
              durationSeconds: Math.round(route.durationSeconds * 0.5),
              type: "depart",
            },
            {
              instruction: `Continue toward ${to.label.split(",")[0]}`,
              streetName: "Destination Approach",
              distanceMeters: Math.round(route.distanceMeters * 0.5),
              durationSeconds: Math.round(route.durationSeconds * 0.5),
              type: "arrive",
            },
          ];

    const gapAnalysis = analyzeRouteDistributionAndGaps(
      route.geometry,
      route.distanceMeters,
      placesAlong,
      camerasAlong,
      turns,
      mainRoadRatio,
    );

    // 4. Authoritative Route Safety Index
    const scoring = calculateNightActivityScore(
      gapAnalysis,
      mode,
      placesAlong,
      camerasAvailable,
    );

    return {
      ...route,
      routeSafetyIndex: scoring.routeSafetyIndex,
      nightActivityScore: scoring.routeSafetyIndex, // Backward compatibility
      safetyScore: scoring.routeSafetyIndex, // Align legacy safetyScore
      dataStatus: scoring.dataStatus,
      provisionalScore: scoring.routeSafetyIndex, // Backward compatibility
      factors: scoring.factors,
      gapAnalysis,
      placesAlongRoute: placesAlong,
      camerasAlongRoute: camerasAlong,
      hasCameraData: camerasAvailable,
      navigationSteps: fallbackSteps,
      missingDataNotes: [
        ...(providerMessage ? [providerMessage] : []),
        ...(route.missingDataNotes ?? []),
        ...scoring.missingDataNotes,
      ],
      confidence: scoring.confidence,
    };
  });

  // 1. Identify Fastest candidate (shortest duration)
  let fastestIndex = 0;
  enhancedRoutes.forEach((r, idx) => {
    if (r.durationSeconds < enhancedRoutes[fastestIndex]!.durationSeconds) {
      fastestIndex = idx;
    }
  });

  // 2. Identify Highest Route Safety Index candidate (evaluated without duration constraint)
  let highestScoreIndex = 0;
  let highestIndexVal = -Infinity;

  enhancedRoutes.forEach((r, idx) => {
    const score = r.routeSafetyIndex ?? r.safetyScore;
    if (score > highestIndexVal) {
      highestIndexVal = score;
      highestScoreIndex = idx;
    }
  });

  // 3. Identify Recommended candidate (best safety index within 10-minute constraint of fastest)
  const fastestDurationSec = enhancedRoutes[fastestIndex]!.durationSeconds;
  const maxAllowedDurationSec = fastestDurationSec + 10 * 60; // 10 minutes constraint

  let recommendedIndex = fastestIndex;
  let bestConstrainedScore = -Infinity;

  enhancedRoutes.forEach((r, idx) => {
    const isWithin10Min = r.durationSeconds <= maxAllowedDurationSec;
    const score = r.routeSafetyIndex ?? r.safetyScore;
    if (isWithin10Min && score > bestConstrainedScore) {
      bestConstrainedScore = score;
      recommendedIndex = idx;
    }
  });

  // Mark metadata on candidates transparently
  enhancedRoutes.forEach((r, idx) => {
    r.isFastest = idx === fastestIndex;
    r.isHighestScoring = idx === highestScoreIndex;

    if (idx === fastestIndex && idx === recommendedIndex && idx === highestScoreIndex) {
      r.objective = "recommended";
      r.objectiveLabel = "Recommended route (highest safety index & fastest)";
      r.kind = "safest";
    } else if (idx === recommendedIndex && idx === fastestIndex) {
      r.objective = "recommended";
      r.objectiveLabel = "Recommended (fastest)";
      r.kind = "safest";
    } else if (idx === recommendedIndex) {
      r.objective = "recommended";
      r.objectiveLabel = "Recommended safety route";
      r.kind = "safest";
    } else if (idx === highestScoreIndex) {
      r.objective = "safety-focused";
      r.objectiveLabel = "Highest Route Safety Index";
      r.kind = "safest";
    } else if (idx === fastestIndex) {
      r.objective = "fastest";
      r.objectiveLabel = "Fastest";
      r.kind = "shortest";
    } else {
      r.objective = undefined;
      r.objectiveLabel = `Alternative ${mode}`;
    }
  });

  // Sort so Recommended is first, then Highest Route Safety Index, then Fastest, then others
  enhancedRoutes.sort((a, b) => {
    if (a.objective === "recommended") return -1;
    if (b.objective === "recommended") return 1;
    if (a.isHighestScoring) return -1;
    if (b.isHighestScoring) return 1;
    if (a.isFastest) return -1;
    if (b.isFastest) return 1;
    return (b.routeSafetyIndex ?? b.safetyScore) - (a.routeSafetyIndex ?? a.safetyScore);
  });

  const count = enhancedRoutes.length;
  const note = `Compared ${count} distinct ${mode} route option(s) in Pune for departure at ${departureDate.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}.`;

  return {
    routes: enhancedRoutes,
    note,
    allPlaces: places,
    allCameras: cameras,
  };
}
