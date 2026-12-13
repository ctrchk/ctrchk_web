const SEARCH_URL = 'https://www.map.gov.hk/gs/api/v1.0.0/locationSearch';
const TRANSFORM_URL = 'https://www.geodetic.gov.hk/transform/v2/';
const CACHE_TTL_MS = 5 * 60 * 1000;
const searchCache = new Map();

function isInsideTseungKwanO(lon, lat) {
  return lon >= 114.23 && lon <= 114.29 && lat >= 22.27 && lat <= 22.34;
}

async function convertCoordinate(item) {
  const easting = Number(item.x);
  const northing = Number(item.y);
  if (!Number.isFinite(easting) || !Number.isFinite(northing)) return null;

  const url = new URL(TRANSFORM_URL);
  url.searchParams.set('inSys', 'hkgrid');
  url.searchParams.set('outSys', 'wgsgeog');
  url.searchParams.set('e', String(easting));
  url.searchParams.set('n', String(northing));

  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) return null;
  const transformed = await response.json();
  const lat = Number(transformed.wgsLat);
  const lon = Number(transformed.wgsLong);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !isInsideTseungKwanO(lon, lat)) return null;

  return {
    name: String(item.nameZH || item.nameEN || '').slice(0, 120),
    address: String(item.addressZH || item.addressEN || '').slice(0, 180),
    district: String(item.districtZH || '').slice(0, 40),
    lat,
    lon,
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  if (req.method !== 'GET') return res.status(405).json({ results: [] });

  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (query.length < 2 || query.length > 100) {
    return res.status(400).json({ message: 'Search query must be 2 to 100 characters.', results: [] });
  }

  const cacheKey = query.toLocaleLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS) {
    return res.status(200).json({ results: cached.results });
  }

  try {
    const upstreamUrl = new URL(SEARCH_URL);
    upstreamUrl.searchParams.set('q', query);
    const upstream = await fetch(upstreamUrl, { signal: AbortSignal.timeout(5000) });
    if (!upstream.ok) return res.status(502).json({ message: 'Location search is temporarily unavailable.', results: [] });

    const payload = await upstream.json();
    const candidates = (Array.isArray(payload) ? payload : [])
      .filter(item => item && item.districtZH === '西貢區')
      .slice(0, 12);
    const converted = await Promise.all(candidates.map(item => convertCoordinate(item).catch(() => null)));
    const results = converted.filter(Boolean).slice(0, 8);
    searchCache.set(cacheKey, { results, savedAt: Date.now() });
    if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
    return res.status(200).json({ results });
  } catch (error) {
    console.warn('[LocationSearch] Upstream request failed:', error.message);
    return res.status(502).json({ message: 'Location search is temporarily unavailable.', results: [] });
  }
}
