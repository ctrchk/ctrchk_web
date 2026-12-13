// /api/getHistory.js
import { query } from '../lib/db.js';
import jwt from 'jsonwebtoken';
import { syncDiscordRolesForUser } from '../lib/discord-role-sync.js';
import { triggerWalletPassUpdate } from '../lib/wallet-helper.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Maximum bonus coins a client can claim per ride (prevents abuse)
const MAX_BONUS_COINS_PER_RIDE = 20;
const STREAK_REPAIR_COST = 100;
const MAX_AVG_SPEED_KMH = 45;
const RANDOM_BONUS_MIN = 1;
const RANDOM_BONUS_MAX = 10;
const XP_MODE_MULTIPLIER = {
  tourism: 1.5,
  commuter: 1.0,
  drt: 1.0,
  free: 0.8,
};

function normalizeRideMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (['tourism', 'tour', '旅遊'].includes(m)) return 'tourism';
  if (['commuter', 'commute', '通勤', 'mixed', '混合', 'drt'].includes(m)) return 'commuter';
  if (['free', 'free_mode', 'free-mode', 'navigation', 'nav', '自由'].includes(m)) return 'free';
  return 'commuter';
}

function calcMileageRank(rollingKm, previousRank) {
  const km = Number(rollingKm || 0);
  const prev = String(previousRank || 'bronze').toLowerCase();
  if (km >= 500) return 'gold';
  if (prev === 'gold' && km >= 400) return 'gold';
  if (km >= 150) return 'silver';
  if (prev === 'silver' && km >= 120) return 'silver';
  return 'bronze';
}

function calcCoinMultiplier(rankKey) {
  if (rankKey === 'gold') return 1.15;
  if (rankKey === 'silver') return 1.05;
  return 1.0;
}

// 28-day daily check-in reward table — must match tasks.html CHECKIN_REWARDS
// Each entry: [xp, coins]. Index 0 is unused (days are 1-indexed).
const CHECKIN_REWARDS = [
  null,
  [20, 0],    // Day 1
  [30, 2],    // Day 2
  [50, 2],    // Day 3
  [70, 3],    // Day 4
  [80, 3],    // Day 5
  [100, 3],   // Day 6
  [200, 10],  // Day 7  ★
  [150, 5],   // Day 8
  [180, 8],   // Day 9
  [200, 8],   // Day 10
  [225, 8],   // Day 11
  [250, 8],   // Day 12
  [250, 10],  // Day 13
  [500, 20],  // Day 14 ★★
  [260, 10],  // Day 15
  [280, 11],  // Day 16
  [300, 12],  // Day 17
  [320, 13],  // Day 18
  [340, 14],  // Day 19
  [360, 15],  // Day 20
  [600, 30],  // Day 21 ★★★
  [375, 15],  // Day 22
  [400, 16],  // Day 23
  [425, 17],  // Day 24
  [450, 18],  // Day 25
  [475, 19],  // Day 26
  [500, 20],  // Day 27
  [1000, 100],// Day 28 ★★★★
];

// Calculate check-in streak ending at yesterday (i.e. consecutive days before today)
async function calcCheckinStreak(userId, todayStr) {
  const { rows } = await query(
    'SELECT checkin_date::text AS d FROM user_daily_checkins WHERE user_id = $1 ORDER BY checkin_date DESC',
    [userId]
  );
  const dateSet = new Set(rows.map(r => r.d.slice(0, 10)));
  const oneDayMs = 86400000;
  let streak = 0;
  let check = new Date(todayStr + 'T00:00:00Z');
  check = new Date(check.getTime() - oneDayMs); // start from yesterday
  for (let i = 0; i < 366; i++) {
    const key = check.toISOString().slice(0, 10);
    if (dateSet.has(key)) {
      streak++;
      check = new Date(check.getTime() - oneDayMs);
    } else {
      break;
    }
  }
  return streak;
}

// 通用 JWT 驗證中介函數
async function authenticate(req, res) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ message: 'Authorization header missing or invalid' });
    return null;
  }
  let token = authHeader.split(' ')[1];
  if (!token || token === 'null' || token === 'undefined') {
    res.status(401).json({ message: 'Token missing or invalid' });
    return null;
  }
  token = token.replace(/^["'](.+(?=["']$))["']$/, '$1');

  const JWT_SECRET = process.env.JWT_SECRET;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    return decoded;
  } catch (err) {
    res.status(401).json({ message: 'Invalid or expired token' });
    return null;
  }
}

// 根據累計 XP 計算等級（50 級設計，無硬性上限）
function calcLevel(xp) {
  const thresholds = [
    0, 80, 200, 380, 620, 950, 1400, 1980, 2700, 3600,
    4000, 5100, 6500, 8100, 10000, 12200, 14800, 17800, 21200, 25200,
    28200, 33000, 38300, 44200, 50600, 57800, 65500, 74100, 83500, 93900,
    98800, 110600, 123500, 137800, 153500, 170700, 189700, 210500, 233500, 258700,
    267300, 295800, 327100, 361500, 399400, 441100, 487000, 537500, 593000, 654000,
  ];
  const BASE_GAP = 61000;   // gap entering L50→L51
  const GROWTH   = 1.10;    // 10% growth per level beyond L50
  const BASE_XP  = 654000;  // XP required for L50
  const BASE_LVL = 50;

  if (xp < BASE_XP) {
    // Binary search within the fixed table
    let lo = 0, hi = thresholds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (thresholds[mid] <= xp) lo = mid; else hi = mid - 1;
    }
    return lo + 1; // 1-indexed
  }

  // For levels beyond L50, use the geometric series formula:
  // threshold(n) = BASE_XP + BASE_GAP * (GROWTH^(n-BASE_LVL) - 1) / (GROWTH - 1)
  // Solving for n:  n = BASE_LVL + log(1 + (xp - BASE_XP) * (GROWTH-1) / BASE_GAP) / log(GROWTH)
  const n = BASE_LVL + Math.log(1 + (xp - BASE_XP) * (GROWTH - 1) / BASE_GAP) / Math.log(GROWTH);
  return Math.floor(n) + 1;
}

// 確保用戶有遊戲進度記錄（若無則初始化）
async function ensureGameProfile(userId) {
  const { rows } = await query(
    `SELECT level, xp, coins, mileage_km_365, mileage_rank,
            commute_streak, commute_streak_last_date, commute_streak_pending, commute_streak_pending_date, total_saved_fare
     FROM user_game_profile WHERE user_id = $1`,
    [userId]
  );
  if (rows.length > 0) return rows[0];
  await query(
    `INSERT INTO user_game_profile
      (user_id, level, xp, coins, mileage_km_365, mileage_rank, commute_streak, commute_streak_pending)
     VALUES ($1, 1, 0, 0, 0, 'bronze', 0, 0) ON CONFLICT DO NOTHING`,
    [userId]
  );
  return {
    level: 1,
    xp: 0,
    coins: 0,
    mileage_km_365: 0,
    mileage_rank: 'bronze',
    commute_streak: 0,
    commute_streak_pending: 0,
  };
}

async function getRollingMileageKm(userId) {
  const { rows } = await query(
    `SELECT COALESCE(SUM(distance_km), 0) AS total
     FROM cycling_history
     WHERE user_id = $1 AND ride_date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '365 days')`,
    [userId]
  );
  return Number(rows[0]?.total || 0);
}

async function updateMileageProfile(userId, previousRank) {
  const rollingKm = await getRollingMileageKm(userId);
  const newRank = calcMileageRank(rollingKm, previousRank);
  await query(
    `UPDATE user_game_profile
     SET mileage_km_365 = $1, mileage_rank = $2, updated_at = NOW()
     WHERE user_id = $3`,
    [rollingKm, newRank, userId]
  );
  return { rollingKm, rank: newRank };
}

async function triggerDiscordBotSyncForUser(userId) {
  const endpoint = process.env.DISCORD_BOT_SYNC_ENDPOINT;
  const token = process.env.DISCORD_BOT_SYNC_TOKEN;
  if (!endpoint || !token) {
    console.info('[getHistory] Discord sync skipped: missing endpoint or token');
    return;
  }
  try {
    const { rows } = await query('SELECT discord_id FROM users WHERE id = $1', [userId]);
    const discordId = rows[0]?.discord_id;
    if (!discordId) return;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ userId, discordId }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      console.warn(`[getHistory] Discord bot sync failed: ${resp.status} ${body.slice(0, 300)}`);
    }
  } catch (e) {
    console.warn('[getHistory] Failed to trigger Discord bot sync:', e.message);
  }
}

// --- Task P0-5: Anti-Cheat Map-Matching and Sliding Window Speed Helpers ---
let cycTrackGeojson = null;

function parseCoord(pt) {
  if (!pt || pt.length < 2) return null;
  let lat, lon, time = null;
  // If coordinates are in [lng, lat] (like GeoJSON / nav.html) or [lat, lng] (like ride.html)
  if (pt[0] > 110) {
    lon = pt[0];
    lat = pt[1];
  } else {
    lat = pt[0];
    lon = pt[1];
  }
  if (pt.length >= 3) {
    time = pt[2];
  }
  return { lat, lon, time };
}

function calculateHaversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth's radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function checkSlidingWindowSpeed(coords) {
  if (!coords || coords.length < 5) return { exceeds: false };

  const normalized = coords.map(parseCoord).filter(Boolean);
  if (normalized.length < 5) return { exceeds: false };

  const hasTimestamps = normalized.every(p => p.time !== null);
  if (!hasTimestamps) return { exceeds: false };

  for (let i = 0; i <= normalized.length - 5; i++) {
    let windowDist = 0;
    for (let j = i; j < i + 4; j++) {
      windowDist += calculateHaversineDistance(
        normalized[j].lat, normalized[j].lon,
        normalized[j + 1].lat, normalized[j + 1].lon
      );
    }
    const windowTimeMs = normalized[i + 4].time - normalized[i].time;
    if (windowTimeMs > 0) {
      const windowSpeedKmh = windowDist / (windowTimeMs / 3600000);
      if (windowSpeedKmh > MAX_AVG_SPEED_KMH) {
        return { exceeds: true, speed: windowSpeedKmh };
      }
    }
  }
  return { exceeds: false };
}

function getFeatureBbox(feature) {
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  const processCoord = (c) => {
    const lon = c[0], lat = c[1];
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  };

  if (feature.geometry.type === 'LineString') {
    feature.geometry.coordinates.forEach(processCoord);
  } else if (feature.geometry.type === 'MultiLineString') {
    feature.geometry.coordinates.forEach(line => line.forEach(processCoord));
  } else if (feature.geometry.type === 'Point') {
    processCoord(feature.geometry.coordinates);
  }
  return { minLat, maxLat, minLon, maxLon };
}

async function getCycTrackGeojson() {
  if (cycTrackGeojson) return cycTrackGeojson;
  try {
    const filePath = path.join(process.cwd(), 'CYCFACI.gdb_CYCTRACK_converted.geojson');
    const content = await readFile(filePath, 'utf8');
    const geojson = JSON.parse(content);

    // Pre-calculate bboxes for fast filtering
    geojson.features.forEach(f => {
      f.bbox = getFeatureBbox(f);
    });

    cycTrackGeojson = geojson;
    return cycTrackGeojson;
  } catch (err) {
    console.error('Failed to load CYCTRACK geojson:', err);
    return null;
  }
}

function getDistanceToSegment(py, px, lat1, lon1, lat2, lon2) {
  const latToMeters = 111000;
  const lonToMeters = 111000 * Math.cos(py * Math.PI / 180);

  const py_m = py * latToMeters;
  const px_m = px * lonToMeters;
  const y1 = lat1 * latToMeters;
  const x1 = lon1 * lonToMeters;
  const y2 = lat2 * latToMeters;
  const x2 = lon2 * lonToMeters;

  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;

  if (l2 === 0) {
    return Math.sqrt((px_m - x1) * (px_m - x1) + (py_m - y1) * (py_m - y1));
  }

  let t = ((px_m - x1) * dx + (py_m - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));

  const proj_x = x1 + t * dx;
  const proj_y = y1 + t * dy;

  return Math.sqrt((px_m - proj_x) * (px_m - proj_x) + (py_m - proj_y) * (py_m - proj_y));
}

function getDistanceToLineString(py, px, coords) {
  let minD = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    const d = getDistanceToSegment(py, px, coords[i][1], coords[i][0], coords[i+1][1], coords[i+1][0]);
    if (d < minD) minD = d;
  }
  return minD;
}

function getDistanceToFeature(py, px, feature) {
  if (feature.geometry.type === 'LineString') {
    return getDistanceToLineString(py, px, feature.geometry.coordinates);
  } else if (feature.geometry.type === 'MultiLineString') {
    let minD = Infinity;
    feature.geometry.coordinates.forEach(line => {
      const d = getDistanceToLineString(py, px, line);
      if (d < minD) minD = d;
    });
    return minD;
  }
  return Infinity;
}

async function calculateMapMatchingCoverage(coords) {
  const normalized = coords.map(parseCoord).filter(Boolean);
  if (normalized.length === 0) return 1.0;

  const cycTrack = await getCycTrackGeojson();
  if (!cycTrack) return 1.0;

  let trackMinLat = Infinity, trackMaxLat = -Infinity, trackMinLon = Infinity, trackMaxLon = -Infinity;
  normalized.forEach(p => {
    if (p.lat < trackMinLat) trackMinLat = p.lat;
    if (p.lat > trackMaxLat) trackMaxLat = p.lat;
    if (p.lon < trackMinLon) trackMinLon = p.lon;
    if (p.lon > trackMaxLon) trackMaxLon = p.lon;
  });

  const margin = 0.005; // ~500m padding
  const limitMinLat = trackMinLat - margin;
  const limitMaxLat = trackMaxLat + margin;
  const limitMinLon = trackMinLon - margin;
  const limitMaxLon = trackMaxLon + margin;

  const candidateFeatures = cycTrack.features.filter(f => {
    return f.bbox.maxLat >= limitMinLat && f.bbox.minLat <= limitMaxLat &&
           f.bbox.maxLon >= limitMinLon && f.bbox.minLon <= limitMaxLon;
  });

  if (candidateFeatures.length === 0) return 0.0;

  let closeCount = 0;
  normalized.forEach(pt => {
    let minD = Infinity;
    for (const f of candidateFeatures) {
      const d = getDistanceToFeature(pt.lat, pt.lon, f);
      if (d < minD) {
        minD = d;
        if (minD <= 50) break; // within 50m of any cycle track segment
      }
    }
    if (minD <= 50) {
      closeCount++;
    }
  });

  return closeCount / normalized.length;
}

async function tableExists(tableName) {
  try {
    const { rows } = await query('SELECT to_regclass($1) AS reg', [`public.${tableName}`]);
    return !!rows[0]?.reg;
  } catch (_) {
    return false;
  }
}

export default async function handler(req, res) {
  // CORS headers for PWA
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const userData = await authenticate(req, res);
  if (!userData) return;

  // ── GET：騎行詳情 ──────────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'detail') {
    try {
      const { id } = req.query;
      if (!id) return res.status(400).json({ message: 'Missing ride ID' });

      const { rows } = await query(
        `SELECT id, ride_date, distance_km, route_name, route_id,
                start_time, end_time, duration_minutes, avg_speed_kmh,
                stops_reached, stops_count, all_stops, districts_count,
                xp_earned, gpx_track, source, anti_cheat, anti_cheat_reason,
                random_bonus_xp, random_bonus_coins
         FROM cycling_history
         WHERE user_id = $1 AND id = $2`,
        [userData.userId, id]
      );

      if (rows.length === 0) {
        return res.status(404).json({ message: 'Ride not found' });
      }

      return res.status(200).json(rows[0]);
    } catch (error) {
      console.error('[detail] error:', error);
      return res.status(500).json({ message: 'Failed to fetch ride detail' });
    }
  }

  // ── GET：排行榜 ──────────────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'leaderboard') {
    try {
      const routeId = req.query.route_id || null;
      const hasCyclingHistory = await tableExists('cycling_history');
      if (!hasCyclingHistory) {
        return res.status(200).json({ rankings: [], my_rank: null });
      }

      let rankingsQuery, rankingsParams;
      if (routeId) {
        rankingsQuery = `
          SELECT u.id AS user_id,
                 COALESCE(u.username, u.full_name, '匿名騎手') AS display_name,
                 u.avatar_url,
                 COUNT(*)::int AS rides,
                 ROUND(SUM(ch.distance_km)::numeric, 1) AS total_distance,
                 ROUND(AVG(ch.avg_speed_kmh)::numeric, 1) AS avg_speed
          FROM cycling_history ch
          JOIN users u ON ch.user_id = u.id
          WHERE ch.route_id = $1
            AND ch.distance_km > 0
          GROUP BY u.id, u.username, u.full_name, u.avatar_url
          ORDER BY total_distance DESC
          LIMIT 20`;
        rankingsParams = [routeId];
      } else {
        rankingsQuery = `
          SELECT u.id AS user_id,
                 COALESCE(u.username, u.full_name, '匿名騎手') AS display_name,
                 u.avatar_url,
                 COUNT(*)::int AS rides,
                 ROUND(SUM(ch.distance_km)::numeric, 1) AS total_distance,
                 ROUND(AVG(ch.avg_speed_kmh)::numeric, 1) AS avg_speed
          FROM cycling_history ch
          JOIN users u ON ch.user_id = u.id
          WHERE ch.distance_km > 0
          GROUP BY u.id, u.username, u.full_name, u.avatar_url
          ORDER BY total_distance DESC
          LIMIT 20`;
        rankingsParams = [];
      }

      const { rows: rankings } = await query(rankingsQuery, rankingsParams);

      // Find current user's rank
      let myRank = null;
      const myIdx = rankings.findIndex(r => r.user_id === userData.userId);
      if (myIdx >= 0) {
        myRank = myIdx + 1;
      } else {
        // User not in top 20 – compute their actual rank
        let myStatsQuery, myStatsParams;
        if (routeId) {
          myStatsQuery = `
            SELECT ROUND(SUM(distance_km)::numeric, 1) AS total_distance
            FROM cycling_history
            WHERE user_id = $1 AND route_id = $2 AND distance_km > 0`;
          myStatsParams = [userData.userId, routeId];
        } else {
          myStatsQuery = `
            SELECT ROUND(SUM(distance_km)::numeric, 1) AS total_distance
            FROM cycling_history
            WHERE user_id = $1 AND distance_km > 0`;
          myStatsParams = [userData.userId];
        }
        const { rows: myStats } = await query(myStatsQuery, myStatsParams);
        const myDist = parseFloat(myStats[0]?.total_distance || 0);
        if (myDist > 0) {
          let rankQuery, rankParams;
          if (routeId) {
            rankQuery = `
              SELECT COUNT(*)::int AS rank_above FROM (
                SELECT user_id, SUM(distance_km) AS td
                FROM cycling_history
                WHERE route_id = $1 AND distance_km > 0
                GROUP BY user_id
                HAVING SUM(distance_km) > $2
              ) ranked`;
            rankParams = [routeId, myDist];
          } else {
            rankQuery = `
              SELECT COUNT(*)::int AS rank_above FROM (
                SELECT user_id, SUM(distance_km) AS td
                FROM cycling_history
                WHERE distance_km > 0
                GROUP BY user_id
                HAVING SUM(distance_km) > $1
              ) ranked`;
            rankParams = [myDist];
          }
          const { rows: rankRows } = await query(rankQuery, rankParams);
          myRank = (rankRows[0]?.rank_above || 0) + 1;
        }
      }

      return res.status(200).json({
        rankings: rankings.map((r, i) => ({
          rank: i + 1,
          user_id: r.user_id,
          display_name: r.display_name,
          avatar_url: r.avatar_url || null,
          rides: r.rides,
          total_distance: parseFloat(r.total_distance) || 0,
          avg_speed: parseFloat(r.avg_speed) || null,
          is_me: r.user_id === userData.userId,
        })),
        my_rank: myRank,
      });
    } catch (error) {
      console.error('[leaderboard] error:', error);
      return res.status(500).json({ message: 'Failed to fetch leaderboard' });
    }
  }

  // ── GET：騎行歷史（含遊戲進度）──────────────────────────────────────
  if (req.method === 'GET') {
    try {
      const hasCyclingHistory = await tableExists('cycling_history');
      const hasDailyCheckins = await tableExists('user_daily_checkins');

      const history = hasCyclingHistory
        ? (await query(
            `SELECT id, ride_date, distance_km, route_name, route_id,
                    start_time, duration_minutes, avg_speed_kmh, stops_reached,
                    stops_count, all_stops, districts_count, xp_earned, source
             FROM cycling_history
             WHERE user_id = $1
             ORDER BY ride_date DESC, created_at DESC`,
            [userData.userId]
          )).rows
        : [];
      const normalizedHistory = history.map((h) => {
        const stopsArr = Array.isArray(h.stops_reached) ? h.stops_reached : [];
        return {
          route_id: h.route_id,
          date: h.ride_date,
          start_time: h.start_time || null,
          duration_minutes: h.duration_minutes || 0,
          distance_km: Number(h.distance_km || 0),
          stops_count: Number.isFinite(h.stops_count) ? h.stops_count : stopsArr.length,
          stops_reached: stopsArr,
          all_stops: !!h.all_stops,
          districts_count: Number.isFinite(h.districts_count) ? h.districts_count : 0,
        };
      });

      const checkins = hasDailyCheckins
        ? (await query(
            `SELECT checkin_date::text AS checkin_date
             FROM user_daily_checkins
             WHERE user_id = $1
             ORDER BY checkin_date DESC
             LIMIT 90`,
            [userData.userId]
          )).rows
        : [];

      // 附帶遊戲進度（方便前端一次性獲取）
      let gameProfile = null;
      try {
        gameProfile = await ensureGameProfile(userData.userId);
        if (gameProfile) {
          gameProfile.mileage_rolling_km = await getRollingMileageKm(userData.userId);
          const { rows: badgeRows } = await query('SELECT badge_id FROM user_badges WHERE user_id = $1', [userData.userId]);
          gameProfile.earned_badge_ids = badgeRows.map(r => r.badge_id);
        }
      } catch (e) {
        // game tables 可能尚未建立；忽略錯誤
      }

      // 附帶最新用戶頭像（前端可用於更新 localStorage 快取）
      let avatar_url = null;
      try {
        const { rows: avatarRows } = await query(
          'SELECT avatar_url FROM users WHERE id = $1',
          [userData.userId]
        );
        avatar_url = avatarRows[0]?.avatar_url || null;
      } catch (e) { /* 忽略 */ }

      return res.status(200).json({ history, normalized_history: normalizedHistory, checkins, gameProfile, avatar_url });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Failed to fetch history' });
    }
  }

  // ── POST：提交新騎行紀錄 or 每日簽到 ────────────────────────────────────
  if (req.method === 'POST') {
    // ── POST?action=repair-streak：里程幣修復連勝 ───────────────────────
    if (req.query.action === 'repair-streak') {
      try {
        const profile = await ensureGameProfile(userData.userId);
        const pending = Number(profile.commute_streak_pending || 0);
        const pendingDate = profile.commute_streak_pending_date
          ? new Date(profile.commute_streak_pending_date).toISOString().slice(0, 10)
          : null;
        const today = new Date().toISOString().slice(0, 10);
        if (!pending || pendingDate !== today) {
          return res.status(400).json({ message: '沒有可修復的連勝記錄' });
        }
        if (profile.coins < STREAK_REPAIR_COST) {
          return res.status(400).json({ message: '里程幣不足', required: STREAK_REPAIR_COST, current: profile.coins });
        }
        const newCoins = profile.coins - STREAK_REPAIR_COST;
        const newStreak = pending + 1;
        await query(
          `UPDATE user_game_profile
           SET coins = $1,
               commute_streak = $2,
               commute_streak_pending = 0,
               commute_streak_pending_date = NULL,
               updated_at = NOW()
           WHERE user_id = $3`,
          [newCoins, newStreak, userData.userId]
        );
        return res.status(200).json({
          success: true,
          commute_streak: newStreak,
          coins: newCoins,
        });
      } catch (error) {
        console.error('[repair-streak] error:', error);
        return res.status(500).json({ message: 'Failed to repair streak' });
      }
    }

    // ── POST?action=purchase-route：里程幣購買路線 ──────────────────────
    if (req.query.action === 'purchase-route') {
      try {
        const { route_id } = req.body || {};
        if (!route_id) {
          return res.status(400).json({ message: 'route_id is required' });
        }

        // Fetch route cost from routes_config
        const { rows: cfgRows } = await query(
          'SELECT route_id, unlock_cost, is_special FROM routes_config WHERE route_id = $1',
          [route_id]
        );
        if (cfgRows.length === 0 || !cfgRows[0].is_special) {
          return res.status(400).json({ message: 'Route not available for purchase' });
        }
        const cost = parseInt(cfgRows[0].unlock_cost || 0, 10);

        // Fetch profile once for both the already-unlocked check and coin check
        const profile = await ensureGameProfile(userData.userId);

        // Check if already unlocked
        const { rows: existing } = await query(
          'SELECT id FROM user_unlocked_routes WHERE user_id = $1 AND route_id = $2',
          [userData.userId, route_id]
        );
        if (existing.length > 0) {
          return res.status(200).json({
            already_unlocked: true,
            gameProfile: profile,
          });
        }

        // Ensure user has enough coins
        if (profile.coins < cost) {
          return res.status(400).json({
            message: '里程幣不足',
            required: cost,
            current: profile.coins,
          });
        }

        // Deduct coins and record purchase
        const newCoins = profile.coins - cost;
        await query(
          `UPDATE user_game_profile SET coins = $1, updated_at = NOW() WHERE user_id = $2`,
          [newCoins, userData.userId]
        );
        await query(
          `INSERT INTO user_unlocked_routes (user_id, route_id, unlock_method)
           VALUES ($1, $2, 'purchase') ON CONFLICT (user_id, route_id) DO NOTHING`,
          [userData.userId, route_id]
        );

        return res.status(200).json({
          success: true,
          coins_spent: cost,
          gameProfile: { ...profile, coins: newCoins },
        });
      } catch (error) {
        console.error('[purchase-route] error:', error);
        return res.status(500).json({ message: 'Failed to process purchase' });
      }
    }

    // ── POST?action=purchase-department：里程幣解鎖部門 ──────────────────────
    if (req.query.action === 'purchase-department') {
      try {
        const { dept_id } = req.body || {};
        if (!dept_id) return res.status(400).json({ message: 'Missing dept_id' });

        // Fetch department config
        const { rows: deptRows } = await query(
          'SELECT dept_id, unlock_cost, promo_cost, is_promo FROM department_config WHERE dept_id = $1',
          [dept_id]
        );
        if (!deptRows.length) return res.status(400).json({ message: 'Department not found' });

        const deptCfg = deptRows[0];
        const cost = deptCfg.is_promo && deptCfg.promo_cost != null
          ? parseInt(deptCfg.promo_cost, 10)
          : parseInt(deptCfg.unlock_cost, 10);

        const profile = await ensureGameProfile(userData.userId);

        // Check if already unlocked
        const { rows: existRows } = await query(
          'SELECT id FROM user_unlocked_departments WHERE user_id = $1 AND dept_id = $2',
          [userData.userId, dept_id]
        );
        if (existRows.length) {
          return res.status(200).json({ already_unlocked: true, gameProfile: profile });
        }

        if (profile.coins < cost) {
          return res.status(400).json({ message: '里程幣不足', required: cost, current: profile.coins });
        }

        const newCoins = profile.coins - cost;
        await query(
          `UPDATE user_game_profile SET coins = $1, updated_at = NOW() WHERE user_id = $2`,
          [newCoins, userData.userId]
        );
        await query(
          `INSERT INTO user_unlocked_departments (user_id, dept_id, unlock_method) VALUES ($1, $2, 'purchase') ON CONFLICT DO NOTHING`,
          [userData.userId, dept_id]
        );

        return res.status(200).json({
          dept_id,
          coins_spent: cost,
          gameProfile: { ...profile, coins: newCoins },
        });
      } catch (error) {
        console.error('[purchase-department] error:', error);
        return res.status(500).json({ message: 'Failed to process department purchase' });
      }
    }

    // ── POST?action=checkin：每日簽到 ──────────────────────────────────
    if (req.query.action === 'checkin') {
      try {
        const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC

        // Check if already checked in today
        const { rows: existing } = await query(
          'SELECT id, xp_earned, coins_earned, streak_day FROM user_daily_checkins WHERE user_id = $1 AND checkin_date = $2',
          [userData.userId, today]
        );
        if (existing.length > 0) {
          const profile = await ensureGameProfile(userData.userId);
          return res.status(200).json({
            already_checked_in: true,
            xp_earned: existing[0].xp_earned,
            coins_earned: existing[0].coins_earned,
            streak: existing[0].streak_day,
            gameProfile: profile,
          });
        }

        // Calculate streak (consecutive days ending yesterday)
        const streak = await calcCheckinStreak(userData.userId, today);
        const newStreak = streak + 1;
        const cycleDay = ((newStreak - 1) % 28) + 1;
        const [xpEarned, coinsEarned] = CHECKIN_REWARDS[cycleDay] || [20, 0];

        // Record check-in
        const insertedCheckin = await query(
          `INSERT INTO user_daily_checkins (user_id, checkin_date, xp_earned, coins_earned, streak_day)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (user_id, checkin_date) DO NOTHING
           RETURNING id`,
          [userData.userId, today, xpEarned, coinsEarned, newStreak]
        );
        if (insertedCheckin.rows.length === 0) {
          const { rows: concurrentCheckin } = await query(
            'SELECT xp_earned, coins_earned, streak_day FROM user_daily_checkins WHERE user_id = $1 AND checkin_date = $2',
            [userData.userId, today]
          );
          const profile = await ensureGameProfile(userData.userId);
          return res.status(200).json({
            already_checked_in: true,
            xp_earned: concurrentCheckin[0]?.xp_earned || 0,
            coins_earned: concurrentCheckin[0]?.coins_earned || 0,
            streak: concurrentCheckin[0]?.streak_day || 0,
            gameProfile: profile,
          });
        }

        // Update game profile
        const profile = await ensureGameProfile(userData.userId);
        const oldLevel = profile.level;
        const mileageRank = calcMileageRank(profile.mileage_km_365, profile.mileage_rank);
        const coinMultiplier = calcCoinMultiplier(mileageRank);
        const adjustedCoinsEarned = Math.floor(coinsEarned * coinMultiplier);
        const newXp = profile.xp + xpEarned;
        const newCoins = profile.coins + adjustedCoinsEarned;
        const newLevel = calcLevel(newXp);
        const levelUp = newLevel > oldLevel;

        await query(
          `INSERT INTO user_game_profile (user_id, level, xp, coins, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (user_id) DO UPDATE
             SET level = $2, xp = $3, coins = $4, updated_at = NOW()`,
          [userData.userId, newLevel, newXp, newCoins]
        );
        try {
          await processTournamentProgressOnRide(userData.userId, {
            route_id,
            distance_km: distKmVal,
            stops_reached,
            ride_mode: normalizedRideMode,
            dept
          });
        } catch(e) {
          console.warn('[TournamentProcess] Error:', e.message);
        }

        await triggerDiscordBotSyncForUser(userData.userId);
        syncDiscordRolesForUser(userData.userId).catch(e =>
          console.warn('[getHistory] Discord role sync failed:', e.message)
        );

        const gameProfile = { level: newLevel, xp: newXp, coins: newCoins, mileage_rank: mileageRank };
        return res.status(200).json({
          success: true,
          xp_earned: xpEarned,
          coins_earned: adjustedCoinsEarned,
          coin_multiplier: coinMultiplier,
          streak: newStreak,
          cycle_day: cycleDay,
          level_up: levelUp,
          gameProfile,
        });
      } catch (error) {
        console.error('[checkin] error:', error);
        return res.status(500).json({ message: 'Failed to process check-in' });
      }
    }

    try {
      const {
        route_id,
        route_name,
        ride_date,
        start_time,
        end_time,
        distance_km,
        duration_minutes,
        avg_speed_kmh,
        stops_reached,
        stops_count,
        all_stops,
        districts_count,
        gpx_track,
        source = 'pwa',
        ride_mode,
        xp_earned_override,   // per-stop + district-change XP calculated client-side
        bonus_coins,          // e.g. +5 for finishing within 45 min
        miles_reward_override, // new mileage coin reward: km * 0.8
        anti_bus_flag,
        anti_bus_reason,
        client_uuid,          // Task P0-4 unique client_uuid
      } = req.body || {};

      if (!ride_date) {
        return res.status(400).json({ message: 'ride_date is required' });
      }

      // Check if client_uuid has already been successfully synced to prevent duplicates (Task P0-4)
      if (client_uuid) {
        const { rows: existingUUID } = await query(
          'SELECT id, xp_earned, random_bonus_coins FROM cycling_history WHERE client_uuid = $1',
          [client_uuid]
        );
        if (existingUUID.length > 0) {
          const profile = await ensureGameProfile(userData.userId);
          return res.status(200).json({
            success: true,
            already_synced: true,
            ride_id: existingUUID[0].id,
            xp_earned: existingUUID[0].xp_earned,
            coins: profile.coins,
            level: profile.level,
            xp: profile.xp,
          });
        }
      }

      const avgSpeedValue = parseFloat(avg_speed_kmh) || 0;
      let isCheat = false;
      let antiCheatReason = '';

      // 1. Sliding window speed check (Task P0-5)
      if (gpx_track && Array.isArray(gpx_track)) {
        const windowSpeed = checkSlidingWindowSpeed(gpx_track);
        if (windowSpeed.exceeds) {
          isCheat = true;
          antiCheatReason = `偵測到瞬時/滑動時速達 ${windowSpeed.speed.toFixed(1)} km/h（超過限速 ${MAX_AVG_SPEED_KMH} km/h）`;
        }
      }

      // 2. Average speed check
      if (!isCheat && avgSpeedValue > MAX_AVG_SPEED_KMH) {
        isCheat = true;
        antiCheatReason = `偵測到均速 ${avgSpeedValue} km/h（超過 ${MAX_AVG_SPEED_KMH} km/h）`;
      }

      // 3. Map-matching coverage check (Task P0-5)
      const normMode = normalizeRideMode(ride_mode);
      const isFree = normMode === 'free';
      if (!isCheat && !isFree && gpx_track && Array.isArray(gpx_track) && gpx_track.length > 5) {
        const coverage = await calculateMapMatchingCoverage(gpx_track);
        if (coverage < 0.60) {
          isCheat = true;
          antiCheatReason = `軌跡與全港單車徑偏離過大（覆蓋率僅 ${(coverage * 100).toFixed(1)}%，低於 60% 限值），疑似公路開車或搭乘公共交通`;
        }
      }

      if (!isCheat && anti_bus_flag) {
        isCheat = true;
        antiCheatReason = anti_bus_reason || '偵測到疑似高速公路/隧道軌跡重合';
      }

      if (isCheat && antiCheatReason) {
        let profile = { level: 1, xp: 0, coins: 0, mileage_rank: 'bronze', mileage_km_365: 0 };
        try { profile = await ensureGameProfile(userData.userId); } catch (e) {}
        return res.status(200).json({
          success: true,
          voided: true,
          warning: `🚍 反作弊系統啟動：${antiCheatReason}。本次行程作廢，請用雙腳與意志力再挑戰一次！`,
          xp_earned: 0,
          level: profile.level,
          xp: profile.xp,
          coins: profile.coins,
          level_up: false,
          coins_earned: 0,
          bonus_coins_earned: 0,
          random_bonus_xp: 0,
          random_bonus_coins: 0,
        });
      }

      // 騎行過濾：過短騎行 (少於 0.2km) 不予紀錄
      const distKmVal = parseFloat(distance_km) || 0;
      const durationMinsVal = parseInt(duration_minutes, 10) || 0;
      if (distKmVal < 0.2) {
        return res.status(200).json({ success: true, voided: true, message: '行程過短 (少於 0.2km)，不予紀錄' });
      }
      const isValidRide = distKmVal >= 1.0 || durationMinsVal >= 3;

      // 0. 計算已省車資 (Saved Fare)
      let savedFare = 0;
      if (normMode === 'free') {
          savedFare = distKmVal;
      } else if (route_id) {
          try {
              const { rows: routeRows } = await query(
                  'SELECT route_fare, jsonb_array_length(stops) as total_stops FROM routes WHERE route_number = $1 OR (dept || \'-\' || route_number) = $1 LIMIT 1',
                  [route_id]
              );
              if (routeRows.length > 0) {
                  const fare = parseFloat(routeRows[0].route_fare || 0);
                  const totalStops = parseInt(routeRows[0].total_stops || 0) || 1;
                  const reachedCount = Number.isFinite(stops_count) ? stops_count : (Array.isArray(stops_reached) ? stops_reached.length : 0);
                  // 如果是完成全程 (all_stops 為 true)，直接給全額車資
                  if (all_stops) {
                      savedFare = fare;
                  } else {
                      savedFare = fare * (reachedCount / totalStops);
                  }
              }
          } catch (e) {
              console.warn('[getHistory] Failed to fetch route fare:', e.message);
          }
      }

      // 1. 取得路線 XP 獎勵
      let xpReward = 0;
      let maxXpForRoute = Infinity;
      const normalizedRideMode = normalizeRideMode(ride_mode);

      if (normalizedRideMode === 'free') {
          // Free Mode: Reward based strictly on distance (20 XP per km)
          // Award XP proportionally for any distance >= 0.2km
          xpReward = Math.round(distKmVal * 20);
          if (typeof xp_earned_override === 'number' && xp_earned_override > 0) {
            xpReward = Math.max(xpReward, Math.round(xp_earned_override));
          }
      } else {
          // Route Mode: Reward based strictly on stops
          try {
            const { rows: cfg } = await query(
              'SELECT xp_reward FROM routes_config WHERE route_id = $1',
              [route_id]
            );
            if (cfg.length > 0) {
              maxXpForRoute = cfg[0].xp_reward;
              xpReward = cfg[0].xp_reward;
            } else {
              // Fallback for route mode: based on reached stops count (e.g. 10 XP per stop)
              const reachedCount = Number.isFinite(stops_count) ? stops_count : (Array.isArray(stops_reached) ? stops_reached.length : 0);
              xpReward = Math.max(reachedCount * 10, Math.round(distKmVal * 15));
              maxXpForRoute = Math.max(xpReward + 50, 200);
            }
          } catch (e) { xpReward = Math.max(20, Math.round(distKmVal * 15)); }

          // If client provides a computed XP, use the higher value (capped at the route's configured max).
          if (typeof xp_earned_override === 'number' && xp_earned_override > 0) {
            xpReward = Math.max(xpReward, Math.min(Math.round(xp_earned_override), maxXpForRoute));
          } else {
            xpReward = Math.max(xpReward, Math.round(distKmVal * 15));
          }
      }

      let isDoubleEventActive = false;
      if (route_id && normalizedRideMode !== 'free') {
          try {
              const { rows: routeTagsRows } = await query(
                  `SELECT tags FROM routes WHERE route_number = $1 OR (dept || '-' || route_number) = $1 LIMIT 1`,
                  [route_id]
              );
              if (routeTagsRows.length > 0) {
                  let tags = routeTagsRows[0].tags || [];
                  if (typeof tags === 'string') {
                      try { tags = JSON.parse(tags); } catch(_) { tags = []; }
                  }
                  if (Array.isArray(tags) && tags.includes('雙倍里程')) {
                      const hktDay = new Date(new Date().getTime() + 8 * 3600000).getUTCDay();
                      const isWeekend = hktDay === 0 || hktDay === 6;
                      const isFriday = hktDay === 5;
                      const { rows: rankRows } = await query(
                          'SELECT mileage_rank FROM user_game_profile WHERE user_id = $1',
                          [userData.userId]
                      );
                      const isGold = rankRows[0]?.mileage_rank === 'gold';
                      if (isWeekend || (isFriday && isGold)) {
                          isDoubleEventActive = true;
                      }
                  }
              }
          } catch(e) {
              console.warn('[getHistory] Failed to check double event:', e.message);
          }
      }

      if (isDoubleEventActive) {
          xpReward *= 2;
      }

      // Apply ride mode multiplier:
      // tourism x1.5, commuter/DRT x1.0, free x0.8 (rounded to nearest integer)
      // 0.1 Check for active user multiplier
      let userMultiplier = 1.0;
      try {
          const { rows: profileRows } = await query(
              'SELECT xp_multiplier FROM user_game_profile WHERE user_id = $1 AND (multiplier_expiry IS NULL OR multiplier_expiry > NOW())',
              [userData.userId]
          );
          if (profileRows.length > 0) userMultiplier = parseFloat(profileRows[0].xp_multiplier || 1.0);
      } catch (e) {}

      const modeMultiplier = XP_MODE_MULTIPLIER[normalizedRideMode] ?? 1.0;
      xpReward = Math.max(0, Math.round(xpReward * modeMultiplier * userMultiplier));

      const randomBonus = isValidRide ? (Math.floor(Math.random() * (RANDOM_BONUS_MAX - RANDOM_BONUS_MIN + 1)) + RANDOM_BONUS_MIN) : 0;
      const randomBonusXp = randomBonus;
      const randomBonusCoins = randomBonus;
      xpReward += randomBonusXp;

      // 2. 插入騎行記錄
      const { rows: newRide } = await query(
          `INSERT INTO cycling_history
            (user_id, ride_date, distance_km, route_name, route_id,
             start_time, end_time, duration_minutes, avg_speed_kmh,
             stops_reached, stops_count, all_stops, districts_count, xp_earned, gpx_track, source,
             anti_cheat, anti_cheat_reason, random_bonus_xp, random_bonus_coins, client_uuid)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
          RETURNING id`,
        [
          userData.userId,
          ride_date,
          distance_km || null,
          route_name || null,
          route_id || null,
          start_time || null,
          end_time || null,
          duration_minutes || null,
          avg_speed_kmh || null,
          stops_reached ? JSON.stringify(stops_reached) : null,
          Number.isFinite(stops_count) ? Math.max(0, parseInt(stops_count, 10)) : (Array.isArray(stops_reached) ? stops_reached.length : 0),
          !!all_stops,
          Number.isFinite(districts_count) ? Math.max(0, parseInt(districts_count, 10)) : 0,
          xpReward,
          gpx_track ? (typeof gpx_track === 'string' ? gpx_track : JSON.stringify(gpx_track)) : null,
          source,
          false,
          null,
          randomBonusXp,
          randomBonusCoins,
          client_uuid || null,
        ]
      );
      const rideId = newRide[0].id;

      // 清除未完成騎行記錄
      try {
        const type = ride_mode === 'nav' ? 'navigation' : 'route';
        await query('DELETE FROM active_rides WHERE user_id = $1 AND ride_type = $2', [userData.userId, type]);
      } catch (e) {
        console.warn('[getHistory] Failed to clear active ride:', e.message);
      }

      // 3. 更新遊戲進度
      let gameResult = { level: 1, xp: xpReward, coins: 0, level_up: false, coins_earned: 0, unlocked_routes: [] };
      try {
        const profile = await ensureGameProfile(userData.userId);
        const oldLevel = profile.level;
        const newXp = profile.xp + xpReward;
        const newLevel = calcLevel(newXp);
        let coinsEarned = 0;
        let levelUp = newLevel > oldLevel;

        // Recalculate Elite Score stats
        const { rows: m30Rows } = await query(
          `SELECT COALESCE(SUM(distance_km), 0) AS m30
           FROM cycling_history
           WHERE user_id = $1 AND ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '30 days'`,
          [userData.userId]
        );
        const distance30 = Number(m30Rows[0]?.m30 || 0) + distKmVal;
        const mFactor = distance30 * 10;

        const { rows: e30Rows } = await query(
          `SELECT COALESCE(SUM(CASE WHEN elevation_gain_m > 0 THEN elevation_gain_m ELSE distance_km * 18.5 END), 0) AS e30
           FROM cycling_history
           WHERE user_id = $1 AND ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '30 days'`,
          [userData.userId]
        );
        const elevation30 = Number(e30Rows[0]?.e30 || 0) + (distKmVal * 18.5);
        const eFactor = elevation30 / 5;

        const { rows: c30Rows } = await query(
          `SELECT COUNT(DISTINCT ride_date) AS c30
           FROM cycling_history
           WHERE user_id = $1 AND ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '30 days'`,
          [userData.userId]
        );
        const consistencyDays = Number(c30Rows[0]?.c30 || 0) + 1;
        const cFactor = consistencyDays * 15;

        // 4. Achievement Factor (A): number of unlocked badges * 25 (cap at 150)
        const { rows: badgeCountRows } = await query(
          `SELECT COUNT(*)::int AS cnt FROM user_badges WHERE user_id = $1`, [userData.userId]
        );
        const badgeCount = Number(badgeCountRows[0]?.cnt || 0);
        const aFactor = Math.min(150, badgeCount * 25);

        // Fetch user routes
        const { rows: routesCountRows } = await query('SELECT COUNT(*) AS total_count FROM routes');
        const totalRoutesCount = Math.max(1, Number(routesCountRows[0]?.total_count || 12));
        const { rows: conqueredRows } = await query(
          `SELECT DISTINCT route_id FROM cycling_history WHERE user_id = $1 AND route_id IS NOT NULL`,
          [userData.userId]
        );
        const conqueredCount = conqueredRows.length;
        const explorationRatio = Math.min(1.0, conqueredCount / totalRoutesCount);
        const xFactor = explorationRatio * 200;

        let communityContribution = 0;
        try {
          const { rows: bugCountRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM bug_reports WHERE user_id = $1 AND status IN ('valid', 'approved', 'resolved')`, [userData.userId]
          ).catch(() => ({ rows: [{ cnt: 0 }] }));

          const { rows: thirdPartyRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM third_party_rides WHERE user_id = $1 AND status = 'approved'`, [userData.userId]
          ).catch(() => ({ rows: [{ cnt: 0 }] }));

          const { rows: obstacleRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM road_obstacles WHERE user_id = $1 AND status IN ('approved', 'resolved')`, [userData.userId]
          ).catch(() => ({ rows: [{ cnt: 0 }] }));

          const validBugReportsCount = Number(bugCountRows[0]?.cnt || 0);
          const approvedThirdPartyCount = Number(thirdPartyRows[0]?.cnt || 0);
          const approvedObstaclesCount = Number(obstacleRows[0]?.cnt || 0);

          communityContribution = validBugReportsCount + approvedThirdPartyCount + approvedObstaclesCount;
        } catch (pErr) {
          console.error('[Elite Score] P factor calc error:', pErr.message);
        }
        const pFactor = communityContribution * 20;

        const totalEliteScore = Math.round(mFactor + eFactor + cFactor + aFactor + xFactor + pFactor);

        await query(
          `UPDATE user_game_profile
           SET elite_score = $1, elevation_gain_30 = $2, consistency_days_30 = $3,
               exploration_ratio = $4, community_contribution = $5
           WHERE user_id = $6`,
          [totalEliteScore, elevation30, consistencyDays, explorationRatio, communityContribution, userData.userId]
        );

        if (levelUp) {
          // 累計升級獎勵里程幣
          const { rows: levelRows } = await query(
            'SELECT SUM(coins_reward) AS total FROM level_config WHERE level > $1 AND level <= $2',
            [oldLevel, newLevel]
          );
          coinsEarned = parseInt(levelRows[0]?.total || 0);
        }

        // 45分鐘內完成路線的額外里程幣獎勵（客戶端傳入）
        const bonusCoinsEarned = (typeof bonus_coins === 'number' && bonus_coins > 0)
          ? Math.min(bonus_coins, MAX_BONUS_COINS_PER_RIDE)  // cap to prevent abuse
          : 0;

        // New mileage coin reward:
        // Free Mode: 10km = 5 Coins (0.5 coins per km)
        // Only award coins if dist >= 1km
        let mileageReward = 0;
        if (distKmVal < 1.0) {
            mileageReward = 0;
        } else if (normalizedRideMode === 'free') {
            mileageReward = distKmVal * 0.5;
        } else if (typeof miles_reward_override === 'number') {
            mileageReward = miles_reward_override;
        } else {
            mileageReward = distKmVal * 0.8;
        }

        if (isDoubleEventActive) {
            mileageReward *= 2;
        }

        if (bonusCoinsEarned > 0 && isValidRide) {
          coinsEarned += bonusCoinsEarned;
        }
        coinsEarned += mileageReward;
        coinsEarned += randomBonusCoins;

        const mileageUpdate = await updateMileageProfile(userData.userId, profile.mileage_rank);
        const coinMultiplier = calcCoinMultiplier(mileageUpdate.rank);
        const adjustedCoinsEarned = Math.floor(coinsEarned * coinMultiplier);
        const newCoins = profile.coins + adjustedCoinsEarned;

        let commuteStreak = Number(profile.commute_streak || 0);
        let commuteLastDate = profile.commute_streak_last_date
          ? new Date(profile.commute_streak_last_date).toISOString().slice(0, 10)
          : null;
        let commutePending = Number(profile.commute_streak_pending || 0);
        let commutePendingDate = profile.commute_streak_pending_date
          ? new Date(profile.commute_streak_pending_date).toISOString().slice(0, 10)
          : null;
        let streakBroken = false;
        const rideDateKey = String(ride_date).slice(0, 10);

        if (commutePendingDate && commutePendingDate !== rideDateKey) {
          commutePending = 0;
          commutePendingDate = null;
        }

        if (normalizedRideMode === 'commuter') {
          if (!commuteLastDate) {
            commuteStreak = 1;
          } else {
            const lastDateObj = new Date(commuteLastDate + 'T00:00:00Z');
            const rideDateObj = new Date(rideDateKey + 'T00:00:00Z');
            const diffDays = Math.round((rideDateObj - lastDateObj) / 86400000);
            if (diffDays === 0) {
              // same day, keep streak
            } else if (diffDays === 1) {
              commuteStreak += 1;
            } else if (diffDays > 1) {
              commutePending = commuteStreak;
              commutePendingDate = rideDateKey;
              commuteStreak = 1;
              streakBroken = commutePending > 0;
            }
          }
          commuteLastDate = rideDateKey;
        }

        await query(
          `INSERT INTO user_game_profile
             (user_id, level, xp, coins, mileage_km_365, mileage_rank,
              commute_streak, commute_streak_last_date, commute_streak_pending, commute_streak_pending_date, total_saved_fare, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
           ON CONFLICT (user_id) DO UPDATE
             SET level = $2, xp = $3, coins = $4,
                 mileage_km_365 = $5, mileage_rank = $6,
                 commute_streak = $7, commute_streak_last_date = $8,
                 commute_streak_pending = $9, commute_streak_pending_date = $10,
                 total_saved_fare = user_game_profile.total_saved_fare + EXCLUDED.total_saved_fare,
                 updated_at = NOW()`,
          [
            userData.userId,
            newLevel,
            newXp,
            newCoins,
            mileageUpdate.rollingKm,
            mileageUpdate.rank,
            commuteStreak,
            commuteLastDate,
            commutePending,
            commutePendingDate,
            savedFare,
          ]
        );

        let finalXpEarned = xpReward;
        let finalCoinsEarned = adjustedCoinsEarned;
        let challengeInfo = {};

        // --- 全港挑戰部 (HK Challenge) Rewards Logic (Redesigned) ---
        // 30km: 4000 XP, 250 Coins
        // 60km: 10000 XP, 1000 Coins
        // 100km: 25000 XP, 5000 Coins, x1.5 Multiplier (1 Year)

        // HK Challenge rewards are only for route-based rides, and route 960 is excluded.
        const is960 = route_id === '960' || route_id === 'tko-960';
        const challenges = (normalizedRideMode !== 'free' && !is960) ? [
            { id: 'hk_30k', dist: 30, xp: 4000, coins: 250 },
            { id: 'hk_60k', dist: 60, xp: 10000, coins: 1000 },
            { id: 'hk_100k', dist: 100, xp: 25000, coins: 5000, multiplier: 1.5 }
        ] : [];

        // Unified Badge Awarding Logic
        const { rows: lifetimeRows } = await query('SELECT SUM(distance_km) as total FROM cycling_history WHERE user_id = $1', [userData.userId]);
        const totalLifetimeKm = parseFloat(lifetimeRows[0].total || 0);

        const possibleBadges = [
            ...challenges,
            { id: 'accumulated_50km', type: 'total_dist', threshold: 50, xp: 1000, coins: 100 },
            { id: 'experience_5km', type: 'single_dist', threshold: 5, xp: 500, coins: 50 }
        ];

        for (const b of possibleBadges) {
            let qualified = false;
            if (b.dist && distKmVal >= b.dist) qualified = true;
            else if (b.type === 'total_dist' && totalLifetimeKm >= b.threshold) qualified = true;
            else if (b.type === 'single_dist' && distKmVal >= b.threshold) qualified = true;

            if (qualified) {
                const { rows: existing } = await query(
                    'SELECT id FROM user_badges WHERE user_id = $1 AND badge_id = (SELECT id FROM badges WHERE tier = $2 LIMIT 1)',
                    [userData.userId, b.id]
                );

                if (existing.length === 0) {
                    const { rows: badgeRows } = await query('SELECT id FROM badges WHERE tier = $1 LIMIT 1', [b.id]);
                    if (badgeRows.length > 0) {
                        const badgeId = badgeRows[0].id;
                        await query('INSERT INTO user_badges (user_id, badge_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userData.userId, badgeId]);

                        let multiplierUpdate = '';
                        if (b.multiplier) {
                            multiplierUpdate = `, xp_multiplier = ${b.multiplier}, multiplier_expiry = NOW() + INTERVAL '1 year'`;
                        }

                        await query(
                            `UPDATE user_game_profile SET xp = xp + $1, coins = coins + $2 ${multiplierUpdate} WHERE user_id = $3`,
                            [b.xp || 0, b.coins || 0, userData.userId]
                        );

                        finalXpEarned += (b.xp || 0);
                        finalCoinsEarned += (b.coins || 0);

                        if (b.dist) { // It's an HK Challenge
                            challengeInfo = {
                                challenge_completed: b.id,
                                challenge_reward_xp: b.xp,
                                challenge_reward_coins: b.coins,
                                xp_multiplier_activated: !!b.multiplier
                            };
                        }
                    }
                }
            }
        }
        await triggerDiscordBotSyncForUser(userData.userId);
        syncDiscordRolesForUser(userData.userId).catch(e =>
          console.warn('[getHistory] Discord role sync failed:', e.message)
        );

        gameResult = {
          level: newLevel,
          xp: newXp,
          xp_earned: finalXpEarned,
          ride_mode: normalizedRideMode,
          xp_multiplier: userMultiplier,
          coins: newCoins,
          level_up: levelUp,
          coins_earned: finalCoinsEarned,
          bonus_coins_earned: bonusCoinsEarned,
          random_bonus_xp: randomBonusXp,
          random_bonus_coins: randomBonusCoins,
          coin_multiplier: coinMultiplier,
          mileage_rank: mileageUpdate.rank,
          mileage_km_365: mileageUpdate.rollingKm,
          elite_score: totalEliteScore,
          m_factor: Math.round(mFactor),
          e_factor: Math.round(eFactor),
          c_factor: Math.round(cFactor),
          a_factor: Math.round(aFactor),
          x_factor: Math.round(xFactor),
          p_factor: Math.round(pFactor),
          commute_streak: commuteStreak,
          total_saved_fare: parseFloat(((profile.total_saved_fare || 0) + savedFare).toFixed(1)),
          saved_fare_earned: parseFloat(savedFare.toFixed(1)),
          streak_broken: streakBroken,
          streak_repair_available: streakBroken && newCoins >= STREAK_REPAIR_COST && commutePending > 0,
          streak_repair_cost: STREAK_REPAIR_COST,
          unlocked_routes: [],
          ...challengeInfo
        };
      } catch (e) {
        console.warn('[getHistory POST] Game profile update skipped:', e.message);
      }

      // Trigger Wallet pass real-time update push asynchronously (Task P1-2)
      try {
        const host = req.headers.host || '';
        const protocol = req.headers['x-forwarded-proto'] || 'https';
        triggerWalletPassUpdate(userData.userId, host, protocol).catch(err => {
          console.warn('[getHistory] Wallet pass update trigger failed:', err.message);
        });
      } catch (e) {
        console.warn('[getHistory] Wallet pass update trigger skipped:', e.message);
      }

      return res.status(201).json({
        success: true,
        ride_id: rideId,
        ...gameResult,
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Failed to submit ride' });
    }
  }

  return res.status(405).json({ message: 'Method Not Allowed' });
}

async function processTournamentProgressOnRide(userId, rideData) {
  try {
    const { rows: userEvents } = await query(
      `SELECT ut.*, t.title_zh, t.target_rank, t.start_date, t.end_date
       FROM user_tournaments ut
       JOIN tournaments t ON t.event_key = ut.event_key
       WHERE ut.user_id = $1 AND ut.is_completed = FALSE AND t.is_active = TRUE AND t.end_date >= NOW()`,
      [userId]
    );

    for (const ut of userEvents) {
      const key = ut.event_key;
      let progress = ut.progress_data || {};

      if (key === 'express_upgrade') {
        const dept = String(rideData.dept || '').toLowerCase();
        const isTargetRoute = dept === 'tko' || dept === 'hki' || (rideData.route_id && (rideData.route_id.includes('900') || rideData.route_id.includes('914') || rideData.route_id.includes('929')));

        if (isTargetRoute) {
          progress.tko_rides = (progress.tko_rides || 0) + 1;
          progress.tko_distance = (progress.tko_distance || 0) + Number(rideData.distance_km || 0);

          const { rows: rankRows } = await query('SELECT mileage_rank FROM user_game_profile WHERE user_id = $1', [userId]);
          const currentRank = rankRows[0]?.mileage_rank || 'bronze';

          let autoUpgradeRank = null;
          let bonusXp = 0;
          let bonusCoins = 0;

          if (currentRank === 'bronze' && progress.tko_rides >= 6 && progress.tko_distance >= 10) {
            autoUpgradeRank = 'silver';
            bonusXp = 1000;
          } else if ((currentRank === 'bronze' || currentRank === 'silver') && progress.tko_rides >= 12 && progress.tko_distance >= 30) {
            autoUpgradeRank = 'gold';
            bonusXp = 2500;
            bonusCoins = 100;
          }

          if (autoUpgradeRank) {
            await query(
              `UPDATE user_game_profile
               SET mileage_rank = $1, xp = xp + $2, coins = coins + $3, updated_at = NOW()
               WHERE user_id = $4`,
              [autoUpgradeRank, bonusXp, bonusCoins, userId]
            );
            await query(
              `UPDATE user_tournaments
               SET is_completed = TRUE, completed_at = NOW(), progress_data = $1
               WHERE id = $2`,
              [JSON.stringify(progress), ut.id]
            );
          } else {
            await query(
              `UPDATE user_tournaments SET progress_data = $1 WHERE id = $2`,
              [JSON.stringify(progress), ut.id]
            );
          }
        }
      } else if (key === 'autumn_double') {
        const newDist = (progress.total_distance || 0) + Number(rideData.distance_km || 0);
        const old10Milestone = Math.floor((progress.total_distance || 0) / 10);
        const new10Milestone = Math.floor(newDist / 10);
        const milestone10Gained = Math.max(0, new10Milestone - old10Milestone);

        const old50Milestone = Math.floor((progress.total_distance || 0) / 50);
        const new50Milestone = Math.floor(newDist / 50);
        const milestone50Gained = Math.max(0, new50Milestone - old50Milestone);

        const addedCoins = (milestone10Gained * 100) + (milestone50Gained * 1000);
        const addedXp = (milestone10Gained * 500) + (milestone50Gained * 5000);

        progress.total_distance = newDist;

        if (addedCoins > 0 || addedXp > 0) {
          await query(
            `UPDATE user_game_profile SET xp = xp + $1, coins = coins + $2, updated_at = NOW() WHERE user_id = $3`,
            [addedXp, addedCoins, userId]
          );
        }
        await query(
          `UPDATE user_tournaments SET progress_data = $1 WHERE id = $2`,
          [JSON.stringify(progress), ut.id]
        );
      } else if (key === 'bridge_gift') {
        const stops = Array.isArray(rideData.stops_reached) ? rideData.stops_reached : [];
        const passedLhp01 = stops.some(s => String(s).toUpperCase().includes('LHP01') || String(s).toUpperCase().includes('LHP 01') || String(s).toUpperCase().includes('LHP-01') || String(s).includes('康城'));

        if (passedLhp01) {
          progress.lhp01_claims = (progress.lhp01_claims || 0) + 1;
          await query(
            `UPDATE user_game_profile SET coins = coins + 10, updated_at = NOW() WHERE user_id = $1`,
            [userId]
          );
          await query(
            `UPDATE user_tournaments SET progress_data = $1 WHERE id = $2`,
            [JSON.stringify(progress), ut.id]
          );
        }
      }
    }
  } catch (e) {
    console.warn('[TournamentProgress] error:', e.message);
  }
}
