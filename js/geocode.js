// Address -> coordinates using Geoapify (https://www.geoapify.com).
// Each shot is looked up once; results are saved to Supabase by app.js, so the
// lookup is never repeated across devices. Results that are too vague (suburb,
// postcode, city level) or too far from the suburb are rejected and the shot
// stays "Location not placed" rather than getting a misleading pin.
//
// suggest() powers the "Add a shot" search box. There the photographer picks the
// result themselves, so results aren't filtered by type or distance.

const ENDPOINT = 'https://api.geoapify.com/v1/geocode/search';
const AUTOCOMPLETE = 'https://api.geoapify.com/v1/geocode/autocomplete';
const VAGUE_TYPES = new Set(['country', 'state', 'county', 'city', 'suburb', 'district', 'postcode', 'unknown']);
export const MAX_DISTANCE_KM = 20;
export const MIN_CONFIDENCE = 0.5;

export class GeoError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

export function validLatLng(lat, lng) {
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0);
}

export function distanceKm(a, b) {
  const R = 6371;
  const rad = d => d * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// "SD-Foodworks Elwood Villa..." -> "Foodworks Elwood Villa"
export function cleanName(name) {
  return String(name || '').replace(/^[A-Z]{2,5}\s*-\s*/, '').replace(/(\.\.\.|…)\s*$/, '').replace(/\s+/g, ' ').trim();
}

export function buildQueries(shot, suburb) {
  const queries = [];
  if (shot.address) queries.push(shot.address);
  const name = cleanName(shot.location_name);
  if (name.length >= 3 && suburb) {
    const q = `${name}, ${suburb}`;
    if (!queries.includes(q)) queries.push(q);
  }
  return queries;
}

/** Returns {lat,lng} if the result is specific enough and near the suburb, else null. */
export function acceptResult(result, centre) {
  if (!result) return null;
  const lat = Number(result.lat);
  const lng = Number(result.lon);
  if (!validLatLng(lat, lng)) return null;
  if (VAGUE_TYPES.has(result.result_type)) return null;
  const confidence = result.rank && typeof result.rank.confidence === 'number' ? result.rank.confidence : 1;
  if (confidence < MIN_CONFIDENCE) return null;
  if (centre && distanceKm(centre, { lat, lng }) > MAX_DISTANCE_KM) return null;
  return { lat, lng };
}

/** Turns an autocomplete result into {lat,lng,label,sub,address}, or null if unusable. */
export function toSuggestion(r) {
  if (!r) return null;
  const lat = Number(r.lat);
  const lng = Number(r.lon);
  if (!validLatLng(lat, lng)) return null;
  const label = String(r.name || r.address_line1 || r.formatted || '').trim();
  if (!label) return null;
  const sub = String(r.name ? (r.formatted || '') : (r.address_line2 || '')).trim();
  return { lat, lng, label, sub: sub === label ? '' : sub, address: String(r.formatted || label).trim() };
}

export function createGeocoder({ key, fetchImpl, delayMs = 260, sleep } = {}) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const wait = sleep || (ms => new Promise(r => setTimeout(r, ms)));
  let last = 0;

  async function request(endpoint, params, signal) {
    const gap = last + delayMs - Date.now();
    if (gap > 0) await wait(gap); // stay well under the free plan's 5 requests/second
    last = Date.now();
    if (signal && signal.aborted) throw new GeoError('aborted', 'Stopped');
    const p = new URLSearchParams({ ...params, format: 'json', filter: 'countrycode:au', apiKey: key });
    let res;
    try { res = await doFetch(`${endpoint}?${p}`, { signal }); }
    catch (_) {
      if (signal && signal.aborted) throw new GeoError('aborted', 'Stopped');
      throw new GeoError('network', 'Network unavailable');
    }
    if (res.status === 429) throw new GeoError('quota', 'Daily location lookup limit reached');
    if (res.status === 401 || res.status === 403) throw new GeoError('key', 'Location lookup key is missing or not allowed for this site');
    if (!res.ok) throw new GeoError('server', 'Location lookup service had a problem');
    const data = await res.json();
    return (data && Array.isArray(data.results)) ? data.results : [];
  }

  async function search(text, centre, signal) {
    const params = { text, limit: '1' };
    if (centre) params.bias = `proximity:${centre.lng},${centre.lat}`;
    return (await request(ENDPOINT, params, signal))[0] || null;
  }

  return {
    /** Centre of the suburb, used to reject far-away matches. */
    async locateSuburb(suburb, signal) {
      const r = await search(/australia/i.test(suburb) ? suburb : `${suburb}, Australia`, null, signal);
      if (!r) return null;
      const lat = Number(r.lat);
      const lng = Number(r.lon);
      return validLatLng(lat, lng) ? { lat, lng } : null;
    },
    /** Tries the WE address first, then the shot name + suburb. */
    async locateShot(shot, suburb, centre, signal) {
      for (const text of buildQueries(shot, suburb)) {
        const hit = acceptResult(await search(text, centre, signal), centre);
        if (hit) return hit;
      }
      return null;
    },
    /** Search-as-you-type for the "Add a shot" form. Nearest to the suburb first. */
    async suggest(text, centre, signal) {
      const params = { text, limit: '6' };
      if (centre) params.bias = `proximity:${centre.lng},${centre.lat}`;
      const out = [];
      for (const r of await request(AUTOCOMPLETE, params, signal)) {
        const s = toSuggestion(r);
        if (s && !out.some(o => o.address === s.address)) out.push(s);
      }
      return out;
    },
  };
}
