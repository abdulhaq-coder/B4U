const EARTH_RADIUS_KM = 6371;
const KM_PER_DEG_LAT = 111.32;

export interface GeoBoundingBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

/**
 * Computes a latitude/longitude bounding box around (lat, lng) for a given radius in km.
 * Used to pre-filter rows via B-tree composite index before exact Haversine distance sorting.
 */
export function computeBoundingBox(lat: number, lng: number, radiusKm: number): GeoBoundingBox {
  const latDelta = radiusKm / KM_PER_DEG_LAT;
  const cosLat = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const lngDelta = radiusKm / (KM_PER_DEG_LAT * cosLat);

  return {
    minLat: Math.max(-90, lat - latDelta),
    maxLat: Math.min(90, lat + latDelta),
    minLng: Math.max(-180, lng - lngDelta),
    maxLng: Math.min(180, lng + lngDelta),
  };
}

/**
 * Computes exact great-circle distance in kilometers using the Haversine formula,
 * rounded to `decimals` decimal places (default 1, e.g. 2.4).
 */
export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  decimals = 1,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const factor = Math.pow(10, decimals);
  return Math.round(EARTH_RADIUS_KM * c * factor) / factor;
}
