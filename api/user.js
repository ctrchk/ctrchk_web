// /api/user.js
// Consolidated user profile endpoint.
//
//   GET  /api/user?user_id=X   → get user info (replaces get-user.js)
//   GET  /api/user?google_id=X → get user by Google ID
//   GET  /api/user?email=X     → get user by email
//   POST /api/user             → update profile (replaces update-profile.js)
//
import { query } from '../lib/db.js';
import jwt from 'jsonwebtoken';
import { buildPermissionContext, MILEAGE_RANK_LABELS, normalizeMileageRank } from '../lib/permissions.js';
import { triggerWalletPassUpdate } from '../lib/wallet-helper.js';
import crypto from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const WALLETWALLET_API_KEY = process.env.WALLETWALLET_API_KEY || "ww_live_22f7b69fddac4dd40890d494fcbc4682";
const TEMPLATE_GOLD = "https://api.walletwallet.dev/p/40c18c8f-06ba-46aa-a36d-dc83279142e3";
const TEMPLATE_SILVER = "https://api.walletwallet.dev/p/b9b7b535-2f0e-486e-81d2-d0fc86b3890f";
const TEMPLATE_BRONZE = "https://api.walletwallet.dev/p/e5940b6a-c7d2-43c6-8bcd-f6bc03183b1d";

let _ensureUsersUsernameColumnPromise = null;
async function ensureUsersUsernameColumn() {
  if (!_ensureUsersUsernameColumnPromise) {
    _ensureUsersUsernameColumnPromise = (async () => {
      await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(16);');
      await query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique ON users ((LOWER(username))) WHERE username IS NOT NULL;');
    })().catch((err) => {
      _ensureUsersUsernameColumnPromise = null;
      throw err;
    });
  }
  await _ensureUsersUsernameColumnPromise;
}

const CONQUEST_STOPS_RATIO = 0.8;

// A route is conquered when a ride completed it (all_stops) or reached at least 80% of its stops.
async function getConqueredRouteIds(userId) {
  const { rows } = await query(
    `SELECT ch.route_id,
            MAX(CASE WHEN ch.all_stops THEN 1 ELSE 0 END) AS completed_flag,
            MAX(COALESCE(ch.stops_count, 0)) AS best_stops,
            MAX(r.total_stops) AS total_stops
       FROM cycling_history ch
       LEFT JOIN (
         SELECT route_number, dept, COALESCE(jsonb_array_length(stops), 0) AS total_stops FROM routes
       ) r ON r.route_number = ch.route_id OR (r.dept || '-' || r.route_number) = ch.route_id
      WHERE ch.user_id = $1 AND ch.route_id IS NOT NULL
      GROUP BY ch.route_id`,
    [userId]
  );
  return rows
    .filter(r => Number(r.completed_flag) === 1
      || (Number(r.total_stops) > 0 && Number(r.best_stops) / Number(r.total_stops) >= CONQUEST_STOPS_RATIO))
    .map(r => r.route_id);
}

let _ensureRideTablesPromise = null;
async function ensureRideTables() {
  if (!_ensureRideTablesPromise) {
    _ensureRideTablesPromise = (async () => {
      // 1. Initial table creation
      await query(`
        CREATE TABLE IF NOT EXISTS user_friends (
          id SERIAL PRIMARY KEY,
          user_id INTEGER REFERENCES users(id),
          friend_id INTEGER REFERENCES users(id),
          status VARCHAR(20) DEFAULT 'pending',
          created_at TIMESTAMP DEFAULT NOW(),
          updated_at TIMESTAMP DEFAULT NOW(),
          UNIQUE(user_id, friend_id)
        );
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS active_rides (
          user_id INTEGER REFERENCES users(id),
          ride_type VARCHAR(20),
          state JSONB,
          updated_at TIMESTAMP DEFAULT NOW(),
          PRIMARY KEY (user_id, ride_type)
        );
      `);
      await query(`ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS xp_multiplier NUMERIC DEFAULT 1.0;`);
      await query(`ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS multiplier_expiry TIMESTAMP;`);
      await query(`
        CREATE TABLE IF NOT EXISTS badges (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          description TEXT,
          model_url_glb TEXT,
          model_url_usdz TEXT,
          image_url TEXT,
          tier VARCHAR(50),
          created_at TIMESTAMP DEFAULT NOW()
        );
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS user_badges (
          id SERIAL PRIMARY KEY,
          user_id INTEGER REFERENCES users(id),
          badge_id INTEGER REFERENCES badges(id),
          awarded_at TIMESTAMP DEFAULT NOW(),
          UNIQUE(user_id, badge_id)
        );
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS hk_challenges (
          id SERIAL PRIMARY KEY,
          tier VARCHAR(20),
          route_id VARCHAR(50),
          name VARCHAR(255),
          xp_reward INTEGER,
          coin_reward INTEGER,
          badge_id INTEGER REFERENCES badges(id),
          is_active BOOLEAN DEFAULT TRUE
        );
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS hk_challenge_stations (
          id VARCHAR(20) PRIMARY KEY,
          name_zh VARCHAR(255) NOT NULL,
          name_en VARCHAR(255),
          lat DOUBLE PRECISION NOT NULL,
          lon DOUBLE PRECISION NOT NULL,
          road_name VARCHAR(255),
          is_terminal BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMP DEFAULT NOW()
        );
      `);
      await query(`
        CREATE TABLE IF NOT EXISTS ride_rooms (
          id SERIAL PRIMARY KEY,
          room_code VARCHAR(10) UNIQUE NOT NULL,
          host_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          route_id VARCHAR(50),
          dir_index INTEGER DEFAULT 0,
          created_at TIMESTAMP DEFAULT NOW(),
          updated_at TIMESTAMP DEFAULT NOW()
        );
      `);

      // 2. Incremental schema updates (robust)
      try { await query(`ALTER TABLE ride_rooms ADD COLUMN password VARCHAR(255);`); } catch(e) {}
      try { await query(`ALTER TABLE ride_rooms ADD COLUMN status VARCHAR(20) DEFAULT 'waiting';`); } catch(e) {}
      try { await query(`ALTER TABLE ride_rooms ADD COLUMN dir_index INTEGER DEFAULT 0;`); } catch(e) {}
      try { await query(`ALTER TABLE ride_rooms ALTER COLUMN route_id TYPE VARCHAR(50);`); } catch(e) {}

      await query(`
        CREATE TABLE IF NOT EXISTS room_members (
          id SERIAL PRIMARY KEY,
          room_id INTEGER NOT NULL REFERENCES ride_rooms(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          is_ready BOOLEAN DEFAULT FALSE,
          joined_at TIMESTAMP DEFAULT NOW(),
          UNIQUE(room_id, user_id)
        );
      `);

      try { await query(`ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS verification_token VARCHAR(64) UNIQUE;`); } catch(e) {}
      try { await query(`ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS wallet_serial VARCHAR(64);`); } catch(e) {}
      try { await query(`ALTER TABLE cycling_history ADD COLUMN IF NOT EXISTS client_uuid VARCHAR(36) UNIQUE;`); } catch(e) {}
      try { await query(`ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS catalog_reward_claimed BOOLEAN DEFAULT FALSE;`); } catch(e) {}
      for (const ddl of [
        `ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS elite_score NUMERIC DEFAULT 0;`,
        `ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS elevation_gain_30 NUMERIC DEFAULT 0;`,
        `ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS consistency_days_30 INTEGER DEFAULT 0;`,
        `ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS exploration_ratio NUMERIC DEFAULT 0;`,
        `ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS community_contribution INTEGER DEFAULT 0;`,
        `ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS current_season INTEGER DEFAULT 1;`,
      ]) {
        try { await query(ddl); } catch(e) { console.warn('[ensureRideTables] column migration failed:', e.message); }
      }
      try {
        await query(`
          CREATE TABLE IF NOT EXISTS terms_agreements (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            version VARCHAR(20) NOT NULL,
            agreed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            ip_address VARCHAR(45) NOT NULL,
            UNIQUE(user_id, version)
          );
        `);
      } catch(e) {}
      try {
        await query(`
          CREATE TABLE IF NOT EXISTS tournaments (
            id SERIAL PRIMARY KEY,
            event_key VARCHAR(50) UNIQUE NOT NULL,
            title_zh VARCHAR(255) NOT NULL,
            subtitle_zh VARCHAR(255),
            description_zh TEXT,
            banner_url TEXT,
            target_rank VARCHAR(50) DEFAULT 'all',
            entry_fee_coins INTEGER DEFAULT 0,
            start_date TIMESTAMP WITH TIME ZONE,
            end_date TIMESTAMP WITH TIME ZONE,
            is_active BOOLEAN DEFAULT TRUE,
            created_at TIMESTAMP DEFAULT NOW()
          );
        `);
        await query(`
          CREATE TABLE IF NOT EXISTS user_tournaments (
            id SERIAL PRIMARY KEY,
            user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            event_key VARCHAR(50) REFERENCES tournaments(event_key) ON DELETE CASCADE,
            registered_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
            progress_data JSONB DEFAULT '{}'::jsonb,
            is_completed BOOLEAN DEFAULT FALSE,
            completed_at TIMESTAMP WITH TIME ZONE,
            UNIQUE(user_id, event_key)
          );
        `);
        await query(`
          INSERT INTO tournaments (event_key, title_zh, subtitle_zh, description_zh, banner_url, target_rank, entry_fee_coins, start_date, end_date)
          VALUES
          ('express_upgrade', '特快升卡挑戰賽', '完成指定將軍澳/港島海濱路線，直升銀卡/金卡！', '報名成功後，在活動期限內完成6次任意將軍澳或港島海濱路線（總里程>10km）即可自動升級為銀卡並贈1000XP！完成12次將軍澳路線（總里程>30km）即可自動升級金卡並贈2500XP及100里程幣！', '/images/900.jpg', 'bronze_silver', 50, '2026-08-31 00:00:00+08', '2026-12-31 23:59:59+08'),
          ('autumn_double', '秋日加倍賽', '騎行里程階段加碼，角逐 Top 3 萬分大獎！', '報名成功後至活動結束前，騎行每達10km可獲得100里程幣與500XP；每達50km可獲得1000里程幣及5000XP！活動結束時騎行最多的前3名用戶可獲2000里程幣及10000XP大獎！', '/images/914.jpg', 'all', 0, '2026-08-31 00:00:00+08', '2026-11-30 23:59:59+08'),
          ('bridge_gift', '大橋有禮', '經過跨灣大橋 LHP01 站點即送里程幣！', '活動期間每次騎行路線經過 LHP01 站點時，即可獲得額外 10 里程幣（一次騎行最多獲得一次）。', '/images/929.jpg', 'all', 0, '2026-08-31 00:00:00+08', '2027-02-28 23:59:59+08')
          ON CONFLICT (event_key) DO NOTHING;
        `);
      } catch(e) {}
      try {
        await query(`
          CREATE TABLE IF NOT EXISTS third_party_rides (
            id SERIAL PRIMARY KEY,
            user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            platform VARCHAR(50) DEFAULT 'locobike',
            img_detail TEXT,
            img_bike TEXT,
            img_history TEXT,
            bike_no VARCHAR(50),
            distance_km NUMERIC DEFAULT 0,
            status VARCHAR(20) DEFAULT 'pending',
            reject_reason TEXT,
            created_at TIMESTAMP DEFAULT NOW(),
            updated_at TIMESTAMP DEFAULT NOW()
          );
        `);
      } catch(e) {}
    })().catch(err => {
      _ensureRideTablesPromise = null;
      throw err;
    });
  }
  await _ensureRideTablesPromise;
}

function getCyclistTierByLevel(level) {
  const lv = Number(level || 1);
  if (lv >= 76) return '頂尖車手';
  if (lv >= 51) return '精英車手';
  if (lv >= 31) return '資深車手';
  if (lv >= 16) return '進階車手';
  if (lv >= 6) return '初階車手';
  return '入門車手';
}

function getTodayAndMondayStr() {
  const now = new Date();
  const hkt = new Date(now.getTime() + (8 * 60 * 60 * 1000));
  const todayStr = hkt.toISOString().slice(0, 10);

  const day = hkt.getUTCDay();
  const diff = hkt.getUTCDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(Date.UTC(hkt.getUTCFullYear(), hkt.getUTCMonth(), diff));
  const mondayStr = monday.toISOString().slice(0, 10);

  return { todayStr, mondayStr };
}

async function getTaskCurrentValue(userId, task, todayStr, mondayStr) {
  const periodDate = task.task_type === 'daily' ? todayStr : mondayStr;
  const isDaily = task.task_type === 'daily';

  if (task.task_key === 'daily_ride_once') {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS val FROM cycling_history WHERE user_id = $1 AND ride_date = $2`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }
  if (task.task_key === 'daily_ride_5km') {
    const { rows } = await query(
      `SELECT COALESCE(SUM(distance_km), 0) AS val FROM cycling_history WHERE user_id = $1 AND ride_date = $2`,
      [userId, periodDate]
    );
    return Math.floor(Number(rows[0]?.val || 0));
  }
  if (task.task_key === 'daily_reach_5stops') {
    const { rows } = await query(
      `SELECT COALESCE(SUM(stops_count), 0) AS val FROM cycling_history WHERE user_id = $1 AND ride_date = $2`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }
  if (task.task_key === 'daily_route_900') {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS val FROM cycling_history WHERE user_id = $1 AND ride_date = $2 AND (route_id = '900' OR route_id = 'tko-900') AND all_stops = TRUE`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }

  // Weekly tasks
  if (task.task_key === 'weekly_ride_3times') {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS val FROM cycling_history WHERE user_id = $1 AND ride_date >= $2`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }
  if (task.task_key === 'weekly_ride_20km') {
    const { rows } = await query(
      `SELECT COALESCE(SUM(distance_km), 0) AS val FROM cycling_history WHERE user_id = $1 AND ride_date >= $2`,
      [userId, periodDate]
    );
    return Math.floor(Number(rows[0]?.val || 0));
  }
  if (task.task_key === 'weekly_3routes') {
    const { rows } = await query(
      `SELECT COUNT(DISTINCT route_id)::int AS val FROM cycling_history WHERE user_id = $1 AND ride_date >= $2 AND route_id IS NOT NULL`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }
  if (task.task_key === 'weekly_45min_bonus') {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS val FROM cycling_history WHERE user_id = $1 AND ride_date >= $2 AND duration_minutes <= 45 AND all_stops = TRUE`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }

  // Fallbacks:
  if (task.task_key.includes('ride')) {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS val FROM cycling_history WHERE user_id = $1 AND ${isDaily ? 'ride_date = $2' : 'ride_date >= $2'}`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }
  if (task.task_key.includes('km') || task.task_key.includes('dist')) {
    const { rows } = await query(
      `SELECT COALESCE(SUM(distance_km), 0) AS val FROM cycling_history WHERE user_id = $1 AND ${isDaily ? 'ride_date = $2' : 'ride_date >= $2'}`,
      [userId, periodDate]
    );
    return Math.floor(Number(rows[0]?.val || 0));
  }
  if (task.task_key.includes('stops') || task.task_key.includes('reach')) {
    const { rows } = await query(
      `SELECT COALESCE(SUM(stops_count), 0) AS val FROM cycling_history WHERE user_id = $1 AND ${isDaily ? 'ride_date = $2' : 'ride_date >= $2'}`,
      [userId, periodDate]
    );
    return rows[0]?.val || 0;
  }

  return 0;
}

function calcCoinMultiplier(rankKey) {
  const r = String(rankKey || 'bronze').toLowerCase();
  if (r === 'gold') return 1.15;
  if (r === 'silver') return 1.05;
  return 1.0;
}

function calcLevel(xp) {
  const thresholds = [
    0, 80, 200, 380, 620, 950, 1400, 1980, 2700, 3600,
    4000, 5100, 6500, 8100, 10000, 12200, 14800, 17800, 21200, 25200,
    28200, 33000, 38300, 44200, 50600, 57800, 65500, 74100, 83500, 93900,
    98800, 110600, 123500, 137800, 153500, 170700, 189700, 210500, 233500, 258700,
    267300, 295800, 327100, 361500, 399400, 441100, 487000, 537500, 593000, 654000,
  ];
  const BASE_GAP = 61000;
  const GROWTH   = 1.10;
  const BASE_XP  = 654000;
  const BASE_LVL = 50;

  if (xp < BASE_XP) {
    let lo = 0, hi = thresholds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (thresholds[mid] <= xp) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }

  const n = BASE_LVL + Math.log(1 + (xp - BASE_XP) * (GROWTH - 1) / BASE_GAP) / Math.log(GROWTH);
  return Math.floor(n) + 1;
}

function getMileageCardByRank(rankKey) {
  return MILEAGE_RANK_LABELS[normalizeMileageRank(rankKey)] || '銅卡';
}

function getMembershipLabel(role) {
  const map = {
    junior: '普通會員',
    senior: '高級會員',
    vip: 'VIP 會員',
    admin: '管理員',
    senior_admin: '高級管理員',
  };
  return map[role] || role || '普通會員';
}

function normalizeDeptId(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return 'tko';
  if (['tko', 'tko部', 'tk', 'poa', 'hah', 'tik', 'lhp'].includes(raw)) return 'tko';
  if (['hki', 'hk', 'island', '港島', 'east'].includes(raw)) return 'hki';
  if (['st', 'shatin', '沙田'].includes(raw)) return 'st';
  if (['challenge', '全港挑戰', '挑戰', '全港挑戰部'].includes(raw)) return 'challenge';
  return raw;
}

function parseSafeJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

async function authenticate(req, res, required = true) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    if (required) {
      res.status(401).json({ message: 'Authorization header missing or invalid' });
    }
    return null;
  }
  let token = authHeader.split(' ')[1];
  if (!token || token === 'null' || token === 'undefined' || token === '""' || token === "''") {
    if (required) {
      res.status(401).json({ message: 'Token missing or invalid' });
    }
    return null;
  }
  // Deep clean token: remove quotes and whitespace
  token = token.replace(/^["']+|["']$/g, '').trim();
  if (token === 'null' || token === 'undefined') {
    if (required) res.status(401).json({ message: 'Token is literal null or undefined' });
    return null;
  }

  const JWT_SECRET = process.env.JWT_SECRET;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Ensure userId exists in decoded
    if (!decoded.userId && decoded.id) decoded.userId = decoded.id;
    return decoded;
  } catch (err) {
    if (required) {
      res.status(401).json({ message: 'Invalid or expired token: ' + err.message });
    }
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // ── GET → fetch wallet-pass ──────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'wallet-pass') {
    try {
      const { user_id, wallet } = req.query;
      if (!user_id) {
        return res.status(400).json({ message: 'user_id is required' });
      }

      const { rows } = await query(
        `SELECT u.id, u.full_name, u.username,
                gp.level, gp.mileage_rank, gp.verification_token,
                COALESCE((SELECT SUM(ch.distance_km) FROM cycling_history ch WHERE ch.user_id = u.id), 0) AS total_distance_km,
                COALESCE((SELECT SUM(ch.distance_km)
                          FROM cycling_history ch
                          WHERE ch.user_id = u.id
                            AND ch.ride_date >= (CURRENT_DATE - INTERVAL '365 days')), 0) AS rolling_distance_km
         FROM users u
         LEFT JOIN user_game_profile gp ON gp.user_id = u.id
         WHERE u.id = $1`,
        [user_id]
      );

      if (rows.length === 0) {
        return res.status(404).json({ message: 'User not found' });
      }

      const user = rows[0];
      const rank = normalizeMileageRank(user.mileage_rank || 'bronze');
      const mileage = Number(user.rolling_distance_km || 0);
      const name = user.full_name || user.username || '單車愛好者';

      // Generate or retrieve the unique secure verification token
      let token = user.verification_token;
      if (!token) {
        token = crypto.randomBytes(24).toString('hex');
        try {
          await query(
            `UPDATE user_game_profile SET verification_token = $1 WHERE user_id = $2`,
            [token, user.id]
          );
        } catch (dbErr) {
          console.error('Error generating verification token in wallet-pass:', dbErr);
        }
      }

      let templateId = TEMPLATE_BRONZE;
      let colorPreset = 'orange';
      let customColor = '#D8A56B';

      if (rank === 'gold') {
        templateId = TEMPLATE_GOLD;
        colorPreset = 'orange';
        customColor = '#F0D372';
      } else if (rank === 'silver') {
        templateId = TEMPLATE_SILVER;
        colorPreset = 'dark';
        customColor = '#D1D9DF';
      }

      let logoURL = undefined;
      const host = req.headers.host || '';
      if (host.includes('localhost') || host.includes('127.0.0.1') || host.includes('sandbox') || !host) {
        // Public fallback so developers can test locally without fetch errors
        logoURL = 'https://raw.githubusercontent.com/google/material-design-icons/master/png/maps/directions_bike/materialicons/48dp/2x/baseline_directions_bike_black_48dp.png';
      } else {
        const protocol = req.headers['x-forwarded-proto'] || 'https';
        logoURL = `${protocol}://${host}/images/logo.png`;
      }

      // Call WalletWallet API
      const response = await fetch('https://api.walletwallet.dev/api/passes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${WALLETWALLET_API_KEY}`
        },
        body: JSON.stringify({
          template: templateId,
          barcodeValue: `CTRC_VERIFY:${token}`,
          barcodeFormat: 'QR',
          logoText: 'CTRC HK',
          logoURL: logoURL,
          colorPreset: colorPreset,
          color: customColor,
          primaryFields: [
            { label: 'MEMBER', value: name }
          ],
          secondaryFields: [
            { label: 'MILEAGE', value: `${mileage.toFixed(1)} km` },
            { label: 'RANK', value: rank === 'gold' ? 'Gold 金卡' : (rank === 'silver' ? 'Silver 銀卡' : 'Bronze 銅卡') }
          ],
          headerFields: [
            { label: 'LEVEL', value: `Lv.${user.level || 1}` }
          ]
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error('WalletWallet API error:', errText);
        return res.status(500).json({ message: 'WalletWallet API error: ' + errText });
      }

      const result = await response.json();
      const passUrl = (wallet === 'google' && result.googleSaveUrl) ? result.googleSaveUrl : (result.shareUrl || result.googleSaveUrl);

      if (!passUrl) {
        return res.status(500).json({ message: 'No pass URL returned from WalletWallet API' });
      }

      // Save serialNumber to user_game_profile (Task P1-2)
      if (result.serialNumber) {
        try {
          await query(
            `UPDATE user_game_profile SET wallet_serial = $1 WHERE user_id = $2`,
            [result.serialNumber, user.id]
          );
        } catch (dbErr) {
          console.error('Error saving wallet_serial:', dbErr);
        }
      }

      res.writeHead(302, { Location: passUrl });
      return res.end();
    } catch (error) {
      console.error('WalletPass generation error:', error);
      return res.status(500).json({ message: 'Internal Server Error' });
    }
  }

  // ── GET → get-tasks ──────────────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'get-tasks') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      const userId = userData.userId;
      const { todayStr, mondayStr } = getTodayAndMondayStr();

      // Query active task definitions
      const { rows: definitions } = await query(
        `SELECT id, task_type, task_key, title_zh, title_en, description_zh, description_en, target_value, xp_reward, coin_reward
         FROM task_definitions
         WHERE is_active = TRUE`
      );

      // Query user's claimed progress
      const { rows: progressRows } = await query(
        `SELECT task_key, period_date, completed, reward_claimed
         FROM user_task_progress
         WHERE user_id = $1 AND (
           (period_date = $2 AND task_key LIKE 'daily_%') OR
           (period_date = $3 AND task_key LIKE 'weekly_%')
         )`,
        [userId, todayStr, mondayStr]
      );

      const progressMap = new Map();
      progressRows.forEach(r => progressMap.set(r.task_key, r));

      const tasksWithProgress = [];
      for (const task of definitions) {
        const key = task.task_key;
        const pRecord = progressMap.get(key);

        const curVal = await getTaskCurrentValue(userId, task, todayStr, mondayStr);
        const targetVal = task.target_value;
        const isCompleted = curVal >= targetVal || !!pRecord?.completed;
        const isClaimed = !!pRecord?.reward_claimed;

        tasksWithProgress.push({
          ...task,
          current_value: curVal,
          completed: isCompleted,
          reward_claimed: isClaimed
        });
      }

      return res.status(200).json(tasksWithProgress);
    } catch (error) {
      console.error('get-tasks error:', error);
      return res.status(500).json({ message: 'Internal Server Error' });
    }
  }

  // ── GET → ai-report ──────────────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'ai-report') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      const userId = userData.userId;

      // Look up user mileage rank
      const { rows: rankRows } = await query(
        `SELECT mileage_rank FROM user_game_profile WHERE user_id = $1`,
        [userId]
      );
      const rank = normalizeMileageRank(rankRows[0]?.mileage_rank || 'bronze');

      if (rank !== 'gold' && rank !== 'silver') {
        return res.status(403).json({ message: '此功能僅限銀卡或金卡會員使用' });
      }

      const isGold = rank === 'gold';
      const days = isGold ? 7 : 30;
      const titleText = isGold ? "每星期 AI 深度教練總結" : "每月份 AI 騎行簡報";

      const { rows: rides } = await query(
        `SELECT distance_km, duration_minutes, avg_speed_kmh, ride_date, route_name
         FROM cycling_history
         WHERE user_id = $1 AND ride_date >= CURRENT_DATE - (INTERVAL '1 day' * $2)
         ORDER BY ride_date DESC`,
        [userId, days]
      );

      const totalKm = rides.reduce((sum, r) => sum + Number(r.distance_km || 0), 0);
      const totalMin = rides.reduce((sum, r) => sum + Number(r.duration_minutes || 0), 0);
      const avgSpeed = rides.length > 0 ? (rides.reduce((sum, r) => sum + Number(r.avg_speed_kmh || 0), 0) / rides.length) : 0;

      let reportText = "";

      if (process.env.GEMINI_API_KEY) {
        try {
          const aiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;
          const prompt = `您是一位專業的城市單車教練（繁體中文/香港用語）。請根據用戶過去 ${days} 天的騎行數據生成一份【${titleText}】（250字內），包含體能評價、安全提示、改進建議。
數據如下：
- 總騎行次數：${rides.length}次
- 總里程：${totalKm.toFixed(1)}公里
- 總騎行時間：${totalMin}分鐘
- 平均時速：${avgSpeed.toFixed(1)}公里/小時`;

          const aiResp = await fetch(aiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
          });
          if (aiResp.ok) {
            const aiData = await aiResp.json();
            reportText = aiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          }
        } catch (e) {
          console.warn('Gemini API call failed, falling back to dynamic generator:', e.message);
        }
      }

      if (!reportText) {
        if (rides.length === 0) {
          reportText = `🚴 **CTRC 智慧 AI 騎行教練 - ${titleText}** 🚴\n\n「嗨，破風手！過去 ${days} 天你還沒有記錄任何單車行程。將軍澳與跨灣大橋的單車徑正在呼喚你！不論是 2 公里的地鐵接駁，還是海濱長廊的晚風漫遊，開始你的第一踩吧！建議下週給自己訂個小目標，在安全車道完成一次 3 公里的舒展騎行，建立低碳習慣。」`;
        } else {
          const speedStatus = avgSpeed >= 20 ? "飛馳破風型" : (avgSpeed >= 12 ? "穩健通勤型" : "休閒漫步型");
          const hydrationTip = totalKm >= 15 ? "長途體能消耗較大，請務必隨身補充足夠電解質與水份。" : "短途通勤良好，保持呼吸節奏。";
          reportText = `🚴 **CTRC 智慧 AI 騎行教練 - ${titleText}** 🚴\n\n「做得好！過去 ${days} 天你完成了 **${rides.length} 次**騎行，累計里程達 **${totalKm.toFixed(1)} 公里**，平均時速 **${avgSpeed.toFixed(1)} km/h**，屬於典型的**${speedStatus}**。\n\n**體能分析**：你在有氧耐力上展現出卓越的規律性。總行駛時長 **${totalMin} 分鐘** 相當於為地球減碳 **${(totalKm * 0.21).toFixed(1)} kg CO₂**。平均時速非常勻稱，心肺負荷適中，踏頻配合極佳。\n\n**安全與建議**：${hydrationTip} 近期將軍澳海濱風向有些變化，逆風段建議身體微前傾降低風阻，維持 80-90 踏頻，把體力留給跨灣大橋的緩坡段。期待看到你解鎖更長的新路網！」`;
        }
      }

      return res.status(200).json({ success: true, report: reportText });
    } catch (error) {
      console.error('AI Report error:', error);
      return res.status(500).json({ message: 'Internal Server Error' });
    }
  }

  // ── GET → get-verify-token ──────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'get-verify-token') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      await ensureRideTables();
      // Look up existing token
      const { rows } = await query(
        `SELECT verification_token FROM user_game_profile WHERE user_id = $1`,
        [userData.userId]
      );

      let token = rows[0]?.verification_token;
      if (!token) {
        // Generate new token
        token = crypto.randomBytes(24).toString('hex');
        await query(
          `UPDATE user_game_profile SET verification_token = $1 WHERE user_id = $2`,
          [token, userData.userId]
        );
      }
      return res.status(200).json({ token });
    } catch (error) {
      console.error('get-verify-token error:', error);
      return res.status(500).json({ message: 'Internal Server Error' });
    }
  }

  // ── GET → verify-user-token (For Admin Scanning) ────────────────────────
  if (req.method === 'GET' && req.query.action === 'verify-user-token') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      // Security Check: Only admin or senior_admin
      const { rows: adminRows } = await query(
        `SELECT user_role FROM users WHERE id = $1`,
        [userData.userId]
      );
      const role = adminRows[0]?.user_role || 'junior';
      if (role !== 'admin' && role !== 'senior_admin') {
        return res.status(403).json({ message: 'Permission Denied: Admins Only' });
      }

      const { token } = req.query;
      if (!token) {
        return res.status(400).json({ message: 'Token is required' });
      }
      const cleanToken = String(token).trim().toLowerCase();

      // Query the user corresponding to the token
      const { rows: userRows } = await query(
        `SELECT u.id, u.email, u.username, u.full_name, u.avatar_url,
                gp.level, gp.xp, gp.coins, gp.mileage_rank,
                COALESCE((SELECT SUM(ch.distance_km) FROM cycling_history ch WHERE ch.user_id = u.id), 0) AS total_distance_km,
                COALESCE((SELECT SUM(ch.distance_km)
                          FROM cycling_history ch
                          WHERE ch.user_id = u.id
                            AND ch.ride_date >= (CURRENT_DATE - INTERVAL '365 days')), 0) AS rolling_distance_km
         FROM user_game_profile gp
         JOIN users u ON u.id = gp.user_id
         WHERE LOWER(TRIM(gp.verification_token)) = $1`,
        [cleanToken]
      );

      if (userRows.length === 0) {
        return res.status(404).json({ message: '無效或已過期的用戶驗證碼' });
      }

      const user = userRows[0];
      user.total_distance_km = Number(user.total_distance_km || 0);
      user.rolling_distance_km = Number(user.rolling_distance_km || 0);
      user.mileage_card = getMileageCardByRank(user.mileage_rank || 'bronze');
      user.cyclist_tier = getCyclistTierByLevel(user.level || 1);

      return res.status(200).json({ user });
    } catch (error) {
      console.error('verify-user-token error:', error);
      return res.status(500).json({ message: 'Internal Server Error' });
    }
  }

  // ── GET → public route metadata (for app route list) ────────────────────
  if (req.method === 'GET' && req.query.action === 'route-data') {
    try {
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS alias VARCHAR(255)`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS bg_color VARCHAR(7)`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS unlock_type VARCHAR(20) DEFAULT 'level'`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS unlock_value INTEGER`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS gpx JSONB NOT NULL DEFAULT '[]'::jsonb`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS stops JSONB NOT NULL DEFAULT '[]'::jsonb`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS length_text VARCHAR(32)`);
      await query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS route_fare NUMERIC DEFAULT 0`);
      await query(`ALTER TABLE stations ADD COLUMN IF NOT EXISTS is_terminal BOOLEAN DEFAULT FALSE`);

      const [
        { rows: routes },
        { rows: stations },
        { rows: departments },
        { rows: bigDataStats },
        { rows: hkChallenges }
      ] = await Promise.all([
        query(
          `SELECT dept, route_number, alias, bg_color, estimated_minutes, unlock_type, unlock_value, tags, gpx, length_text, stops, rewards, route_fare
           FROM routes
           ORDER BY dept, route_number`
        ),
        query(
          `SELECT id, area, station_number, name_zh, name_en, lat, lon, road_name, is_terminal
           FROM stations`
        ),
        query(
          `SELECT dept_id, name, region, description, map_center_lat, map_center_lng, map_zoom, available, unlock_cost, promo_cost, is_promo
           FROM department_config
           ORDER BY dept_id`
        ),
        query(
          `SELECT route_id, COUNT(*) as ride_count, AVG(duration_minutes) as avg_duration
           FROM cycling_history
           WHERE route_id IS NOT NULL AND duration_minutes > 0
           GROUP BY route_id`
        ),
        query(`SELECT * FROM hk_challenges WHERE is_active = TRUE`)
      ]);

      const stationMap = new Map();
      stations.forEach(s => {
        if (s.id) {
          stationMap.set(s.id, s);
          stationMap.set(String(s.id).toUpperCase().trim(), s);
          stationMap.set(String(s.id).replace(/[^A-Za-z0-9]/g, '').toUpperCase(), s);
        }
      });

      const findStation = (key) => {
        if (!key) return null;
        if (stationMap.has(key)) return stationMap.get(key);
        const uKey = String(key).toUpperCase().trim();
        if (stationMap.has(uKey)) return stationMap.get(uKey);
        const cleanKey = uKey.replace(/[^A-Za-z0-9]/g, '');
        if (stationMap.has(cleanKey)) return stationMap.get(cleanKey);
        return stations.find(s =>
          s.id === key ||
          s.name_zh === key ||
          (s.station_number && String(s.station_number) === String(key))
        ) || null;
      };

      const terminals = stations.filter(s => s.is_terminal).map(t => ({
        id: t.id,
        name: t.name_zh,
        lat: t.lat,
        lng: t.lon,
        dept: normalizeDeptId(t.area),
      }));

      const statsMap = new Map();
      bigDataStats.forEach(s => statsMap.set(s.route_id, s));

      const challengeMap = new Map();
      hkChallenges.forEach(c => challengeMap.set(c.route_id, c));

      const resolvedRoutes = routes.map(r => {
        const fullId = `${r.dept}-${r.route_number}`;
        const stats = statsMap.get(fullId) || statsMap.get(r.route_number);

        let displayMinutes = r.estimated_minutes;
        if (stats && parseInt(stats.ride_count) >= 100) {
            displayMinutes = Math.round(parseFloat(stats.avg_duration));
        }

        let tags = [];
        if (Array.isArray(r.tags)) {
          tags = r.tags;
        } else if (r.tags) {
          try { tags = JSON.parse(r.tags); } catch (_) { tags = []; }
        }

        const isChallenge = (challengeMap.has(r.route_number) || challengeMap.has(`${r.dept}-${r.route_number}`)) && r.route_number !== '960';
        if (isChallenge && !tags.includes('全港挑戰')) {
            tags.push('全港挑戰');
        }

        const rawStops = Array.isArray(r.stops) ? r.stops : parseSafeJsonArray(r.stops);
        const rewards = typeof r.rewards === 'object' ? r.rewards : parseSafeJsonArray(r.rewards) || {};
        const perStopXp = rewards.per_stop_xp || 0;

        const resolvedStops = rawStops.map((rs, idx) => {
          const sid = rs.station_id || rs.code || rs.id;
          const st = findStation(sid);

          let direction = '↕️';
          if (rs.nature === 'start') direction = '🔴';
          else if (rs.nature === 'end') direction = '🟢';
          else if (rs.nature === 'a_direction') direction = '⬆️';
          else if (rs.nature === 'b_direction') direction = '⬇️';
          else if (idx === 0) direction = '🔴';
          else if (idx === rawStops.length - 1) direction = '🟢';

          if (st) {
            return {
              order: idx + 1,
              code: st.id,
              name: st.name_zh,
              name_en: st.name_en || '',
              road: st.road_name || '',
              direction: direction,
              nature: rs.nature || 'both',
              type: rs.type || 'standard',
              district: st.area || '',
              xp: perStopXp || 10,
              lat: Number(st.lat),
              lon: Number(st.lon),
            };
          } else if (rs.name || rs.name_zh) {
            return {
              order: idx + 1,
              code: rs.code || rs.station_id || `STOP_${idx + 1}`,
              name: rs.name || rs.name_zh,
              name_en: rs.name_en || '',
              road: rs.road || rs.road_name || '',
              direction: direction,
              nature: rs.nature || 'both',
              type: rs.type || 'standard',
              district: rs.district || rs.area || '',
              xp: rs.xp || perStopXp || 10,
              lat: Number(rs.lat || rs.latitude || 22.3083),
              lon: Number(rs.lon || rs.longitude || 114.2597),
            };
          }
          return null;
        }).filter(Boolean);

        let startStationName = null;
        let endStationName = null;
        if (resolvedStops.length > 0) {
          startStationName = resolvedStops[0].name;
          if (resolvedStops.length > 1) {
            endStationName = resolvedStops[resolvedStops.length - 1].name;
          }
        }

        return {
          route_id: r.route_number,
          dept: r.dept,
          alias: r.alias,
          bg_color: r.bg_color,
          estimated_minutes: displayMinutes,
          unlock_type: r.unlock_type || 'level',
          unlock_value: r.unlock_value,
          tags,
          gpx: Array.isArray(r.gpx) ? r.gpx : parseSafeJsonArray(r.gpx),
          stops: resolvedStops,
          start: startStationName,
          end: endStationName,
          length_text: r.length_text || null,
          route_fare: parseFloat(r.route_fare || 0),
        };
      });

      return res.status(200).json({
        routes: resolvedRoutes,
        terminals: terminals,
        departments: departments.map(d => ({
            id: d.dept_id,
            name: d.name,
            region: d.region,
            description: d.description,
            mapCenter: [d.map_center_lat, d.map_center_lng],
            mapZoom: d.map_zoom,
            available: d.available,
            unlock_cost: d.unlock_cost,
            promo_cost: d.promo_cost,
            is_promo: d.is_promo
        })),
      });
    } catch (error) {
      console.error('Get route-data error:', error);
      return res.status(500).json({ message: 'Failed to fetch route data', routes: [], terminals: [] });
    }
  }

  // ── GET → fetch user info ───────────────────────────────────────────────
  if (req.method === 'GET' && req.query.action === 'active-ride') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      await ensureRideTables();
      const type = req.query.type || 'route';
      const { rows } = await query(
        `SELECT state, updated_at FROM active_rides
         WHERE user_id = $1 AND ride_type = $2 AND updated_at >= NOW() - INTERVAL '24 hours'`,
        [userData.userId, type]
      );
      if (rows.length > 0) {
          const state = rows[0].state;
          state.updated_at = rows[0].updated_at;
          return res.status(200).json({ state });
      }
      return res.status(200).json({ state: null });
    } catch (error) {
      console.error('[active-ride GET] error:', error);
      return res.status(500).json({ message: 'Failed to fetch active ride' });
    }
  }

  if (req.method === 'GET') {
    if (req.query.action === 'friends') {
      // Allow if token is valid OR if user_id is provided (public view)
      const userData = await authenticate(req, res, false);
      if (!userData && !req.query.user_id) {
        return res.status(401).json({ message: 'Unauthorized' });
      }
      try {
        await ensureRideTables();
        const user_id = parseInt(req.query.user_id || (userData ? userData.userId : null), 10);
        if (!user_id) return res.status(400).json({ message: 'user_id required' });

        const { rows } = await query(
          `SELECT u.id, u.username, u.full_name, u.avatar_url, uf.status,
                  gp.level, gp.xp, gp.coins, gp.mileage_rank, gp.mileage_km_365
           FROM user_friends uf
           JOIN users u ON u.id = CASE WHEN uf.user_id = $1 THEN uf.friend_id ELSE uf.user_id END
           LEFT JOIN user_game_profile gp ON gp.user_id = u.id
           WHERE (uf.user_id = $1 OR uf.friend_id = $1) AND uf.status = 'accepted'`,
          [user_id]
        );
        return res.status(200).json(rows);
      } catch (error) {
        console.error('Get friends error:', error);
        return res.status(500).json({ message: 'Failed to fetch friends' });
      }
    }

    if (req.query.action === 'friend_requests') {
      const userData = await authenticate(req, res, false);
      if (!userData && !req.query.user_id) {
        return res.status(401).json({ message: 'Unauthorized' });
      }
      try {
        const user_id = parseInt(req.query.user_id || (userData ? userData.userId : null), 10);
        if (!user_id) return res.status(400).json({ message: 'user_id required' });

        const { rows } = await query(
          `SELECT u.id, u.username, u.full_name, u.avatar_url, uf.id as request_id,
                  gp.level, gp.xp, gp.mileage_rank
           FROM user_friends uf
           JOIN users u ON u.id = uf.user_id
           LEFT JOIN user_game_profile gp ON gp.user_id = u.id
           WHERE uf.friend_id = $1 AND uf.status = 'pending'`,
          [user_id]
        );
        return res.status(200).json(rows);
      } catch (error) {
        console.error('Get friend requests error:', error);
        return res.status(500).json({ message: 'Failed to fetch friend requests' });
      }
    }

    if (req.query.action === 'public-profile') {
      try {
        const user_id = parseInt(req.query.user_id, 10);
        if (isNaN(user_id)) return res.status(400).json({ message: 'user_id required' });

        const { rows } = await query(
          `SELECT u.username, u.full_name, u.avatar_url,
                  gp.level, gp.xp, gp.mileage_rank,
                  (SELECT SUM(ch.distance_km) FROM cycling_history ch WHERE ch.user_id = u.id) as total_distance_km
           FROM users u
           LEFT JOIN user_game_profile gp ON gp.user_id = u.id
           WHERE u.id = $1`,
          [user_id]
        );

        if (rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const user = rows[0];
        user.total_distance_km = Number(user.total_distance_km || 0);
        user.mileage_card = getMileageCardByRank(user.mileage_rank || 'bronze');
        user.cyclist_tier = getCyclistTierByLevel(user.level || 1);

        return res.status(200).json(user);
      } catch (error) {
        console.error('Get public-profile error:', error);
        return res.status(500).json({ message: 'Failed to fetch public profile' });
      }
    }

    if (req.query.action === 'list-rooms') {
      try {
        await ensureRideTables();
        const { rows } = await query(
          `SELECT rr.room_code, u.username as host_name, rr.route_id,
                  COALESCE((SELECT alias FROM routes WHERE route_number = rr.route_id LIMIT 1), CASE WHEN rr.route_id = 'FREE' THEN '自由模式' ELSE rr.route_id END) as route_alias,
                  (SELECT COUNT(*) FROM room_members WHERE room_id = rr.id) as member_count,
                  (rr.password IS NOT NULL AND rr.password != '') as has_password
           FROM ride_rooms rr
           JOIN users u ON rr.host_id = u.id
           WHERE rr.status = 'waiting' AND rr.updated_at >= NOW() - INTERVAL '6 hours'
           ORDER BY rr.created_at DESC`
        );
        return res.status(200).json(rows);
      } catch (error) {
        console.error('List rooms error:', error);
        return res.status(500).json({ message: 'Failed to list rooms: ' + error.message });
      }
    }

    if (req.query.action === 'room-status') {
      try {
        await ensureRideTables();
        const { room_code } = req.query;
        const { rows: roomRows } = await query(
          `SELECT rr.id, rr.status, rr.route_id, rr.dir_index FROM ride_rooms rr WHERE rr.room_code = $1`,
          [room_code]
        );
        if (roomRows.length === 0) return res.status(404).json({ message: 'Room not found' });
        const room = roomRows[0];

        const { rows: members } = await query(
          `SELECT u.username, gp.level, rm.user_id = rr.host_id as is_host
           FROM room_members rm
           JOIN users u ON rm.user_id = u.id
           JOIN ride_rooms rr ON rr.id = rm.room_id
           LEFT JOIN user_game_profile gp ON gp.user_id = u.id
           WHERE rr.room_code = $1`,
          [room_code]
        );

        const memberData = members.map(m => ({
            ...m,
            cyclist_tier: getCyclistTierByLevel(m.level || 1)
        }));

        return res.status(200).json({
            status: room.status,
            route_id: room.route_id,
            dir_index: room.dir_index || 0,
            members: memberData
        });
      } catch (error) {
        return res.status(500).json({ message: error.message });
      }
    }

    if (req.query.action === 'gpx-list') {
      try {
        const gpxDir = path.join(process.cwd(), 'gpx');
        const files = (await readdir(gpxDir, { withFileTypes: true }))
          .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.gpx'))
          .map((d) => d.name)
          .sort((a, b) => a.localeCompare(b, 'zh-Hant'));
        return res.status(200).json({ files });
      } catch (error) {
        console.error('Get gpx-list error:', error);
        return res.status(500).json({ message: 'Failed to fetch gpx list', files: [] });
      }
    }

    if (req.query.action === 'my-bug-reports') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      try {
        const { rows } = await query(
          `SELECT id, description, screenshot, page_url, status, reject_reason, created_at
           FROM bug_reports
           WHERE user_id = $1
           ORDER BY created_at DESC`,
          [userData.userId]
        );
        return res.status(200).json({ reports: rows });
      } catch (error) {
        console.error('Get my-bug-reports error:', error);
        return res.status(500).json({ message: 'Internal Server Error' });
      }
    }

    if (req.query.action === 'list-tournaments') {
      try {
        await ensureRideTables();
        const userData = await authenticate(req, res, false);
        const userId = userData ? userData.userId : null;

        const { rows: tournaments } = await query(
          `SELECT t.*,
                  ut.registered_at, ut.progress_data, ut.is_completed, ut.completed_at
           FROM tournaments t
           LEFT JOIN user_tournaments ut ON ut.event_key = t.event_key AND ut.user_id = $1
           WHERE t.is_active = TRUE AND t.end_date >= NOW()
           ORDER BY t.start_date ASC`,
          [userId]
        );

        return res.status(200).json({ tournaments });
      } catch (error) {
        console.error('list-tournaments error:', error);
        return res.status(500).json({ message: 'Internal Server Error' });
      }
    }

    if (req.query.action === 'tournament-detail') {
      const { event_key } = req.query;
      if (!event_key) return res.status(400).json({ message: 'event_key is required' });
      try {
        await ensureRideTables();
        const userData = await authenticate(req, res, false);
        const userId = userData ? userData.userId : null;

        const { rows } = await query(
          `SELECT t.*,
                  ut.registered_at, ut.progress_data, ut.is_completed, ut.completed_at
           FROM tournaments t
           LEFT JOIN user_tournaments ut ON ut.event_key = t.event_key AND ut.user_id = $1
           WHERE t.event_key = $2`,
          [userId, event_key]
        );

        if (rows.length === 0) {
          return res.status(404).json({ message: 'Tournament not found' });
        }

        return res.status(200).json({ tournament: rows[0] });
      } catch (error) {
        console.error('tournament-detail error:', error);
        return res.status(500).json({ message: 'Internal Server Error' });
      }
    }

    if (req.query.action === 'my-third-party-submissions') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      try {
        await ensureRideTables();
        const { rows } = await query(
          `SELECT id, platform, bike_no, distance_km, status, reject_reason, created_at
           FROM third_party_rides
           WHERE user_id = $1
           ORDER BY created_at DESC`,
          [userData.userId]
        );
        return res.status(200).json({ submissions: rows });
      } catch (error) {
        console.error('Get my-third-party-submissions error:', error);
        return res.status(500).json({ message: 'Internal Server Error' });
      }
    }

    // action=config → return public config (replaces config.js)
    if (req.query.action === 'config' || req.query.action === 'google-client-id') {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.status(200).json({
        googleClientId: process.env.GOOGLE_CLIENT_ID || '',
        mapboxToken: process.env.MAPBOX_TOKEN || 'pk.eyJ1IjoiY3RyY2hrIiwiYSI6ImNtcHowaGF4cjBjYW8ydHB5dG1oMnl6cDMifQ.yEFQziumf4lLCa9W0H36qw'
      });
    }

    try {
      await ensureRideTables();
      let { google_id, email, user_id } = req.query;

      if (!google_id && !email && !user_id) {
        const userData = await authenticate(req, res, false);
        if (userData && userData.userId) {
          user_id = userData.userId;
        } else {
          return res.status(400).json({ message: 'User identifier required (google_id, email, or user_id)' });
        }
      }

      // Early resolve target user_id if we have google_id or email
      let targetUserIdForGameProfile = user_id;
      if (!targetUserIdForGameProfile) {
        try {
          if (google_id) {
            const { rows } = await query('SELECT id FROM users WHERE google_id = $1', [google_id]);
            if (rows.length > 0) targetUserIdForGameProfile = rows[0].id;
          } else if (email) {
            const { rows } = await query('SELECT id FROM users WHERE email = $1', [email]);
            if (rows.length > 0) targetUserIdForGameProfile = rows[0].id;
          }
        } catch (dbErr) {
          console.error('[User GET] failed to look up user ID:', dbErr.message);
        }
      }

      if (targetUserIdForGameProfile) {
        try {
          await query(
            `INSERT INTO user_game_profile (user_id, level, xp, coins, mileage_km_365, mileage_rank, commute_streak, commute_streak_pending)
             VALUES ($1, 1, 0, 0, 0, 'bronze', 0, 0)
             ON CONFLICT (user_id) DO NOTHING`,
            [targetUserIdForGameProfile]
          );
        } catch (dbErr) {
          console.error('[User GET] failed to ensure game profile exists:', dbErr.message);
        }
      }

      let result;
      const SELECT = `SELECT u.id, u.email, u.username, u.user_role, u.full_name, u.phone, u.profile_completed,
                             u.auth_provider, u.created_at, u.email_verified, u.avatar_url,
                             gp.level, gp.xp, gp.coins, gp.mileage_rank, gp.mileage_km_365,
                             gp.commute_streak, gp.commute_streak_last_date, gp.commute_streak_pending,
                             gp.commute_streak_pending_date, gp.total_saved_fare,
                             gp.xp_multiplier, gp.multiplier_expiry,
                             gp.elite_score, gp.elevation_gain_30, gp.consistency_days_30,
                             gp.exploration_ratio, gp.community_contribution, gp.current_season,
                             gp.catalog_reward_claimed,
                             COALESCE((SELECT SUM(ch.distance_km) FROM cycling_history ch WHERE ch.user_id = u.id), 0) AS total_distance_km,
                             COALESCE((SELECT SUM(ch.distance_km)
                                       FROM cycling_history ch
                                       WHERE ch.user_id = u.id
                                         AND ch.ride_date >= (CURRENT_DATE - INTERVAL '365 days')), 0) AS rolling_distance_km
                        FROM users u
                        LEFT JOIN user_game_profile gp ON gp.user_id = u.id`;

      if (google_id) {
        result = await query(`${SELECT} WHERE u.google_id = $1`, [google_id]);
      } else if (user_id) {
        result = await query(`${SELECT} WHERE u.id = $1`, [user_id]);
      } else {
        result = await query(`${SELECT} WHERE u.email = $1`, [email]);
      }

      if (result.rows.length === 0) {
        return res.status(404).json({ message: 'User not found' });
      }

      const user = result.rows[0];

      // --- NEW MULTI-FACTOR ELITE SCORE CALCULATION & MAINTENANCE ---
      try {
        const userId = user.id;

        // 1. Mileage Factor (M): 30-day rolling mileage km * 10
        let distance30 = 0;
        try {
          const { rows: m30Rows } = await query(
            `SELECT COALESCE(SUM(distance_km), 0) AS m30
             FROM cycling_history
             WHERE user_id = $1 AND ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '30 days'`,
            [userId]
          );
          distance30 = Number(m30Rows[0]?.m30 || 0);
        } catch (mErr) {
          console.error('[Elite Score] M factor calc error:', mErr.message);
        }
        const mFactor = distance30 * 10;

        // 2. Elevation Factor (E): Per-ride real elevation gain from GPX/ride logs, falling back to route distance estimation
        let elevation30 = 0;
        try {
          const { rows: e30Rows } = await query(
            `SELECT COALESCE(SUM(CASE WHEN elevation_gain_m > 0 THEN elevation_gain_m ELSE distance_km * 18.5 END), 0) AS e30
             FROM cycling_history
             WHERE user_id = $1 AND ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '30 days'`,
            [userId]
          );
          elevation30 = Number(e30Rows[0]?.e30 || 0);
        } catch (eErr) {
          console.error('[Elite Score] E factor calc error:', eErr.message);
        }
        const eFactor = elevation30 / 5;

        // 3. Consistency Factor (C): Days with active rides in last 30 days * 15
        let consistencyDays = 0;
        try {
          const { rows: c30Rows } = await query(
            `SELECT COUNT(DISTINCT ride_date) AS c30
             FROM cycling_history
             WHERE user_id = $1 AND ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '30 days'`,
            [userId]
          );
          consistencyDays = Number(c30Rows[0]?.c30 || 0);
        } catch (cErr) {
          console.error('[Elite Score] C factor calc error:', cErr.message);
        }
        const cFactor = consistencyDays * 15;

        // 4. Achievement Factor (A): number of unlocked badges * 25 (cap at 150)
        let badgeCount = 0;
        try {
          const { rows: badgeCountRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM user_badges WHERE user_id = $1`, [userId]
          );
          badgeCount = Number(badgeCountRows[0]?.cnt || 0);
        } catch (aErr) {
          console.error('[Elite Score] A factor calc error:', aErr.message);
        }
        const aFactor = Math.min(150, badgeCount * 25);

        // 5. Exploration Factor (X): ratio of conquered route ids / total routes
        let conqueredCount = 0;
        let totalRoutesCount = 12;
        try {
          conqueredCount = (await getConqueredRouteIds(userId)).length;
          const { rows: routesCountRows } = await query('SELECT COUNT(*) AS total_count FROM routes');
          totalRoutesCount = Math.max(1, Number(routesCountRows[0]?.total_count || 12));
        } catch (xErr) {
          console.error('[Elite Score] X factor calc error:', xErr.message);
        }
        const explorationRatio = Math.min(1.0, conqueredCount / totalRoutesCount);
        const xFactor = explorationRatio * 200;

        // 6. Community / Participation Factor (P): valid bug reports + approved third-party rides + approved obstacle reports * 20
        let communityContribution = 0;
        try {
          const { rows: bugCountRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM bug_reports WHERE user_id = $1 AND status IN ('valid', 'approved', 'resolved')`, [userId]
          ).catch(() => ({ rows: [{ cnt: 0 }] }));

          const { rows: thirdPartyRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM third_party_rides WHERE user_id = $1 AND status = 'approved'`, [userId]
          ).catch(() => ({ rows: [{ cnt: 0 }] }));

          const { rows: obstacleRows } = await query(
            `SELECT COUNT(*)::int AS cnt FROM road_obstacles WHERE user_id = $1 AND status IN ('approved', 'resolved')`, [userId]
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

        // Update DB
        try {
          await query(
            `UPDATE user_game_profile
             SET elite_score = $1, elevation_gain_30 = $2, consistency_days_30 = $3,
                 exploration_ratio = $4, community_contribution = $5
             WHERE user_id = $6`,
            [totalEliteScore, elevation30, consistencyDays, explorationRatio, communityContribution, userId]
          );
        } catch (dbErr) {
          console.error('[Elite Score] failed to update user profile elite stats:', dbErr.message);
        }

        user.elite_score = totalEliteScore;
        user.elevation_gain_30 = elevation30;
        user.consistency_days_30 = consistencyDays;
        user.exploration_ratio = explorationRatio;
        user.community_contribution = communityContribution;
        user.m_factor = Math.round(mFactor);
        user.e_factor = Math.round(eFactor);
        user.c_factor = Math.round(cFactor);
        user.a_factor = Math.round(aFactor);
        user.x_factor = Math.round(xFactor);
        user.p_factor = Math.round(pFactor);
      } catch (scoreErr) {
        console.error('Error calculating elite score:', scoreErr);
      }
      if (user.level === null || user.level === undefined) {
        user.level = 1;
        user.xp = 0;
        user.coins = 0;
      }
      // Live calculate 365-day rolling mileage and total distance from cycling_history
      try {
        const { rows: distAggRows } = await query(
          `SELECT COALESCE(SUM(distance_km), 0) AS total_km,
                  COALESCE(SUM(CASE WHEN ride_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Hong_Kong')::date - INTERVAL '365 days' THEN distance_km ELSE 0 END), 0) AS rolling_365_km
           FROM cycling_history
           WHERE user_id = $1`,
          [user.id]
        );
        if (distAggRows.length > 0) {
          const liveTotalKm = Number(distAggRows[0].total_km || 0);
          const liveRollingKm = Number(distAggRows[0].rolling_365_km || 0);
          if (liveTotalKm > 0 || liveRollingKm > 0) {
            user.total_distance_km = liveTotalKm;
            user.rolling_distance_km = liveRollingKm;
          }
        }
      } catch (distErr) {
        console.warn('[UserAPI] Live distance aggregation error:', distErr.message);
      }

      user.total_distance_km = Number(user.total_distance_km || 0);
      const rollingKm = Number(user.rolling_distance_km || 0);

      // Auto-calculate and sync rank based on rolling 365-day mileage
      const calcRank = (km, prevRank) => {
        const k = Number(km || 0);
        const p = String(prevRank || 'bronze').toLowerCase();
        if (k >= 500) return 'gold';
        if (p === 'gold' && k >= 400) return 'gold';
        if (k >= 150) return 'silver';
        if (p === 'silver' && k >= 120) return 'silver';
        return 'bronze';
      };

      const computedRank = calcRank(rollingKm, user.mileage_rank);
      const storedRank = normalizeMileageRank(computedRank);
      const storedMileageKm = rollingKm;

      if (storedRank !== user.mileage_rank || Number(user.mileage_km_365) !== storedMileageKm) {
        try {
          await query(
            `UPDATE user_game_profile SET mileage_km_365 = $1, mileage_rank = $2, updated_at = NOW() WHERE user_id = $3`,
            [storedMileageKm, storedRank, user.id]
          );
        } catch (updateErr) {
          console.warn('[UserAPI] Sync profile rank error:', updateErr.message);
        }
      }

      user.mileage_rank = storedRank;
      user.mileage_km_365 = storedMileageKm;
      user.mileage_card = getMileageCardByRank(storedRank);
      user.mileage_rolling_km = rollingKm;
      user.cyclist_tier = getCyclistTierByLevel(user.level);
      user.membership_status = getMembershipLabel(user.user_role);

      const permContext = buildPermissionContext(storedRank);
      user.permissions = permContext.permissions;
      user.permission_rank = permContext.rank;

      // Fetch approaching expiry mileage (rolling mileage falling out in the next 30 days)
      try {
        const { rows: expiryRows } = await query(
          `SELECT COALESCE(SUM(distance_km), 0) AS approaching_expiry_km
           FROM cycling_history
           WHERE user_id = $1
             AND ride_date >= CURRENT_DATE - INTERVAL '365 days'
             AND ride_date < CURRENT_DATE - INTERVAL '335 days'`,
          [user.id]
        );
        user.approaching_expiry_km = Number(expiryRows[0]?.approaching_expiry_km || 0);
      } catch (e) {
        user.approaching_expiry_km = 0;
      }

      try {
        const { rows: scheduleRows } = await query(
          `SELECT (ride_date + INTERVAL '365 days')::date::text AS expiry_date,
                  COALESCE(SUM(distance_km), 0) AS distance_km
           FROM cycling_history
           WHERE user_id = $1
             AND ride_date >= CURRENT_DATE - INTERVAL '365 days'
             AND ride_date < CURRENT_DATE - INTERVAL '335 days'
           GROUP BY expiry_date
           ORDER BY expiry_date ASC`,
          [user.id]
        );
        user.expiry_schedule = scheduleRows.map(r => ({
          date: r.expiry_date,
          distance_km: Number(r.distance_km || 0)
        }));
      } catch (e) {
        user.expiry_schedule = [];
      }

      // Fetch coin-purchased route IDs for the front-end unlock cache
      try {
        const { rows: unlockedRows } = await query(
          `SELECT route_id FROM user_unlocked_routes WHERE user_id = $1 AND unlock_method = 'purchase'`,
          [user.id]
        );
        user.unlocked_coin_routes = unlockedRows.map(r => r.route_id);
      } catch (e) {
        user.unlocked_coin_routes = [];
      }

      // Fetch conquered (completed) route IDs for the collection system
      try {
        user.conquered_route_ids = await getConqueredRouteIds(user.id);
      } catch (e) {
        user.conquered_route_ids = [];
      }

      // Fetch unlocked department IDs
      try {
        const { rows: unlockedDeptRows } = await query(
          `SELECT dept_id FROM user_unlocked_departments WHERE user_id = $1`,
          [user.id]
        );
        user.unlocked_departments = unlockedDeptRows.map(r => r.dept_id);
      } catch(e) {
        user.unlocked_departments = [];
      }

      // Fetch user badges
      try {
          const { rows: badgeRows } = await query(
              `SELECT b.id, b.name, b.description, b.model_url_glb, b.model_url_usdz, b.image_url, b.tier, ub.awarded_at
               FROM user_badges ub
               JOIN badges b ON ub.badge_id = b.id
               WHERE ub.user_id = $1`,
              [user.id]
          );
          user.badges = badgeRows;
      } catch (e) {
          user.badges = [];
      }

      // Fetch if user has agreed to the latest terms
      try {
        const { rows: taRows } = await query(
          "SELECT agreed_at FROM terms_agreements WHERE user_id = $1 AND version = $2",
          [user.id, 'v2.2.0']
        );
        user.terms_agreed = taRows.length > 0;
        user.terms_version = 'v2.2.0';
      } catch (taErr) {
        user.terms_agreed = false;
        user.terms_version = 'v2.2.0';
      }

      return res.status(200).json(user);
    } catch (error) {
      console.error('Get user error:', error);
      return res.status(500).json({ message: error.message });
    }
  }

  // ── POST → update profile ───────────────────────────────────────────────
  if (req.method === 'POST' && req.body.action === 'active-ride') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      await ensureRideTables();
      const { state, share_location } = req.body || {};
      if (!state) return res.status(400).json({ message: 'State is required' });
      const type = state.type || 'route';
      await query(
        `INSERT INTO active_rides (user_id, ride_type, state, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id, ride_type) DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()`,
        [userData.userId, type, JSON.stringify(state)]
      );

      let friendsLocations = [];
      const roomCode = state.roomCode || null;

      if (roomCode) {
          // Fetch room members locations
          const { rows } = await query(
              `SELECT ar.user_id, u.username,
                      (ar.state->>'lastLat')::double precision as lat,
                      (ar.state->>'lastLon')::double precision as lng
               FROM active_rides ar
               JOIN users u ON ar.user_id = u.id
               JOIN room_members rm ON rm.user_id = ar.user_id
               JOIN ride_rooms rr ON rr.id = rm.room_id
               WHERE rr.room_code = $1
                 AND ar.updated_at >= NOW() - INTERVAL '5 minutes'`,
              [roomCode]
          );
          friendsLocations = rows;
      } else if (share_location && state.routeId) {
          // Fetch friends riding the SAME route (Legacy)
          const { rows } = await query(
              `SELECT ar.user_id, u.username,
                      (ar.state->>'lastLat')::double precision as lat,
                      (ar.state->>'lastLon')::double precision as lng
               FROM active_rides ar
               JOIN users u ON ar.user_id = u.id
               JOIN user_friends uf ON (uf.user_id = $1 AND uf.friend_id = ar.user_id)
                                    OR (uf.friend_id = $1 AND uf.user_id = ar.user_id)
               WHERE ar.ride_type = 'route'
                 AND ar.state->>'routeId' = $2
                 AND ar.user_id != $1
                 AND uf.status = 'accepted'
                 AND ar.updated_at >= NOW() - INTERVAL '5 minutes'`,
              [userData.userId, state.routeId]
          );
          friendsLocations = rows;
      }

      return res.status(200).json({ success: true, friends_locations: friendsLocations });
    } catch (error) {
      console.error('[active-ride POST] error:', error);
      return res.status(500).json({ message: 'Failed to sync active ride' });
    }
  }

  if (req.method === 'DELETE' && req.query.action === 'active-ride') {
    const userData = await authenticate(req, res);
    if (!userData) return;
    try {
      const type = req.query.type || 'route';
      await query('DELETE FROM active_rides WHERE user_id = $1 AND ride_type = $2', [userData.userId, type]);
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error('[active-ride DELETE] error:', error);
      return res.status(500).json({ message: 'Failed to clear active ride' });
    }
  }

  if (req.method === 'POST') {

    if (req.body.action === 'register-tournament') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      const { event_key } = req.body;
      if (!event_key) return res.status(400).json({ message: 'event_key is required' });

      try {
        await ensureRideTables();

        const { rows: tRows } = await query(
          `SELECT * FROM tournaments WHERE event_key = $1 AND is_active = TRUE`, [event_key]
        );
        if (tRows.length === 0) return res.status(404).json({ message: 'Tournament not found or inactive' });
        const tour = tRows[0];

        const { rows: existing } = await query(
          `SELECT id FROM user_tournaments WHERE user_id = $1 AND event_key = $2`,
          [userData.userId, event_key]
        );
        if (existing.length > 0) {
          return res.status(400).json({ message: '已報名該挑戰賽！' });
        }

        const fee = Number(tour.entry_fee_coins || 0);
        if (fee > 0) {
          const { rows: pRows } = await query(
            `SELECT coins FROM user_game_profile WHERE user_id = $1`, [userData.userId]
          );
          const currentCoins = Number(pRows[0]?.coins || 0);
          if (currentCoins < fee) {
            return res.status(400).json({ message: `里程幣不足！報名需要 ${fee} 里程幣，您當前持有 ${currentCoins} 里程幣。` });
          }

          await query(
            `UPDATE user_game_profile SET coins = coins - $1 WHERE user_id = $2`,
            [fee, userData.userId]
          );
        }

        await query(
          `INSERT INTO user_tournaments (user_id, event_key, registered_at, progress_data)
           VALUES ($1, $2, NOW(), '{}'::jsonb)`,
          [userData.userId, event_key]
        );

        return res.status(200).json({ success: true, message: '成功報名挑戰賽！' });
      } catch (error) {
        console.error('register-tournament error:', error);
        return res.status(500).json({ message: 'Internal Server Error: ' + error.message });
      }
    }

    if (req.body.action === 'submit-third-party-ride') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      const { img_detail, img_bike, img_history } = req.body;
      if (!img_detail || !img_bike || !img_history) {
        return res.status(400).json({ message: '必須提供全部三張相片（行程詳情、單車照片、30天紀錄）' });
      }

      try {
        await ensureRideTables();

        // Automatic extraction heuristic
        let extractedDist = 0;
        let extractedBikeNo = '';

        if (img_detail && typeof img_detail === 'string') {
          const kmMatch = img_detail.match(/(\d+(\.\d+)?)\s*km/i);
          if (kmMatch) extractedDist = parseFloat(kmMatch[1]);
        }
        if (img_bike && typeof img_bike === 'string') {
          const bikeMatch = img_bike.match(/([A-Z0-9]{4,10})/i);
          if (bikeMatch) extractedBikeNo = bikeMatch[1];
        }

        const { rows } = await query(
          `INSERT INTO third_party_rides (user_id, platform, img_detail, img_bike, img_history, bike_no, distance_km, status)
           VALUES ($1, 'locobike', $2, $3, $4, $5, $6, 'pending') RETURNING id`,
          [userData.userId, img_detail, img_bike, img_history, extractedBikeNo || '待確認', extractedDist || 0]
        );

        return res.status(200).json({
          success: true,
          submission_id: rows[0].id,
          extracted_bike_no: extractedBikeNo,
          extracted_distance_km: extractedDist
        });
      } catch (err) {
        console.error('submit-third-party-ride error:', err);
        return res.status(500).json({ message: 'Internal Server Error: ' + err.message });
      }
    }

    if (req.body.action === 'submit-bug-report' || req.query.action === 'submit-bug-report') {
      const userData = await authenticate(req, res, false);
      const { description, screenshot, page_url } = req.body;
      if (!description) {
        return res.status(400).json({ message: 'Missing description' });
      }
      try {
        await query(
          `INSERT INTO bug_reports (user_id, description, screenshot, page_url, status)
           VALUES ($1, $2, $3, $4, 'pending')`,
          [userData ? userData.userId : null, description, screenshot || null, page_url || null]
        );
        return res.status(200).json({ success: true });
      } catch (err) {
        console.error('submit-bug-report error:', err);
        return res.status(500).json({ message: 'Internal Server Error' });
      }
    }

    if (req.body.action === 'claim-task') {
      const userData = await authenticate(req, res);
      if (!userData) return;

      const { task_key } = req.body;
      if (!task_key) return res.status(400).json({ message: 'Missing task_key' });

      // Fetch task definition
      const { rows: taskRows } = await query(
        `SELECT task_type, target_value, xp_reward, coin_reward FROM task_definitions WHERE task_key = $1 AND is_active = TRUE`,
        [task_key]
      );
      if (taskRows.length === 0) {
        return res.status(404).json({ message: 'Task definition not found or inactive' });
      }
      const task = taskRows[0];

      const { todayStr, mondayStr } = getTodayAndMondayStr();
      const periodDate = task.task_type === 'daily' ? todayStr : mondayStr;

      // Compute current value dynamically
      const curVal = await getTaskCurrentValue(userData.userId, task, todayStr, mondayStr);
      if (curVal < task.target_value) {
        return res.status(400).json({ message: 'Task not completed yet' });
      }

      // Check if already claimed
      const { rows: existingProgress } = await query(
        `SELECT reward_claimed FROM user_task_progress WHERE user_id = $1 AND task_key = $2 AND period_date = $3`,
        [userData.userId, task_key, periodDate]
      );
      if (existingProgress.length > 0 && existingProgress[0].reward_claimed) {
        return res.status(400).json({ message: 'Reward already claimed' });
      }

      // Record claim in user_task_progress
      await query(
        `INSERT INTO user_task_progress (user_id, task_key, period_date, current_value, completed, completed_at, reward_claimed)
         VALUES ($1, $2, $3, $4, TRUE, NOW(), TRUE)
         ON CONFLICT (user_id, task_key, period_date)
         DO UPDATE SET completed = TRUE, completed_at = NOW(), reward_claimed = TRUE`,
        [userData.userId, task_key, periodDate, curVal]
      );

      // Award XP and Coins
      const profile = await query(
        `SELECT level, xp, coins, mileage_rank FROM user_game_profile WHERE user_id = $1`,
        [userData.userId]
      );
      if (profile.rows.length === 0) {
        return res.status(500).json({ message: 'User game profile not found' });
      }
      const oldProfile = profile.rows[0];
      const oldLevel = oldProfile.level;

      // Apply rank multiplier if any
      const coinMultiplier = calcCoinMultiplier(oldProfile.mileage_rank);
      const adjustedCoins = Math.floor(task.coin_reward * coinMultiplier);

      const newXp = oldProfile.xp + task.xp_reward;
      const newCoins = oldProfile.coins + adjustedCoins;
      const newLevel = calcLevel(newXp);
      const levelUp = newLevel > oldLevel;

      await query(
        `UPDATE user_game_profile
         SET level = $1, xp = $2, coins = $3, updated_at = NOW()
         WHERE user_id = $4`,
        [newLevel, newXp, newCoins, userData.userId]
      );

      // Get updated game profile
      const { rows: updatedProfile } = await query(
        `SELECT level, xp, coins, mileage_rank FROM user_game_profile WHERE user_id = $1`,
        [userData.userId]
      );

      try {
        const host = req.headers.host || '';
        const protocol = req.headers['x-forwarded-proto'] || 'https';
        triggerWalletPassUpdate(userData.userId, host, protocol).catch(err => {
          console.warn('[UserAPI] Wallet pass update trigger failed:', err.message);
        });
      } catch (e) {}

      return res.status(200).json({
        success: true,
        xp_earned: task.xp_reward,
        coins_earned: adjustedCoins,
        level_up: levelUp,
        gameProfile: updatedProfile[0]
      });
    }

    if (req.body.action === 'agree-terms') {
      await ensureRideTables();
      const userData = await authenticate(req, res);
      if (!userData) return;
      const { version } = req.body;
      if (!version) return res.status(400).json({ message: 'Version is required' });

      let ip = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
      if (ip.includes(',')) {
          ip = ip.split(',')[0].trim();
      }

      try {
        await query(
          `INSERT INTO terms_agreements (user_id, version, ip_address, agreed_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (user_id, version) DO UPDATE SET ip_address = EXCLUDED.ip_address, agreed_at = NOW()`,
          [userData.userId, version, ip]
        );

        const { rows } = await query(
          `SELECT u.id, u.email, u.username, u.user_role, u.full_name, u.profile_completed, u.email_verified, u.avatar_url, gp.mileage_rank
           FROM users u
           LEFT JOIN user_game_profile gp ON gp.user_id = u.id
           WHERE u.id = $1`,
          [userData.userId]
        );
        const userObj = rows[0];

        return res.status(200).json({
          success: true,
          user: {
            id: userObj.id,
            email: userObj.email,
            username: userObj.username || '',
            full_name: userObj.full_name || '',
            user_role: userObj.user_role || 'junior',
            role: userObj.user_role || 'junior',
            mileage_rank: userObj.mileage_rank || 'bronze',
            profile_completed: userObj.profile_completed || false,
            email_verified: userObj.email_verified || false,
            avatar_url: userObj.avatar_url || null,
            terms_agreed: true,
            terms_version: version
          }
        });
      } catch (err) {
        console.error('Failed to agree terms:', err);
        return res.status(500).json({ message: 'Internal Server Error' });
      }
    }

    if (req.body.action === 'report-obstacle') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      try {
        await query(`
          CREATE TABLE IF NOT EXISTS road_obstacles (
            id SERIAL PRIMARY KEY,
            user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            title VARCHAR(255) NOT NULL,
            description TEXT,
            latitude DOUBLE PRECISION,
            longitude DOUBLE PRECISION,
            status VARCHAR(20) DEFAULT 'pending',
            priority VARCHAR(20) DEFAULT 'standard',
            created_at TIMESTAMP DEFAULT NOW()
          );
        `);
        const { title, description, latitude, longitude } = req.body;
        if (!title) return res.status(400).json({ message: 'Title is required' });

        const { rows: rankRows } = await query(
          'SELECT mileage_rank FROM user_game_profile WHERE user_id = $1',
          [userData.userId]
        );
        const rank = rankRows[0]?.mileage_rank || 'bronze';
        const hasPriority = rank === 'silver' || rank === 'gold';
        const priority = hasPriority ? 'priority' : 'standard';

        await query(
          `INSERT INTO road_obstacles (user_id, title, description, latitude, longitude, priority)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [userData.userId, title, description, latitude || null, longitude || null, priority]
        );

        return res.status(200).json({ success: true, priority });
      } catch(e) {
        console.error('Report obstacle error:', e);
        return res.status(500).json({ message: e.message });
      }
    }

    if (req.body.action === 'add_friend') {
      try {
        const { user_id, friend_id } = req.body;
        if (!user_id || !friend_id) return res.status(400).json({ message: 'IDs required' });
        if (user_id == friend_id) return res.status(400).json({ message: 'Cannot add yourself' });

        await query(
          `INSERT INTO user_friends (user_id, friend_id, status)
           VALUES ($1, $2, 'pending')
           ON CONFLICT (user_id, friend_id) DO NOTHING`,
          [user_id, friend_id]
        );
        return res.status(200).json({ message: 'Friend request sent' });
      } catch (error) {
        return res.status(500).json({ message: error.message });
      }
    }

    if (req.body.action === 'create-room') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      try {
        await ensureRideTables();
        const { route_id, dir_index, password } = req.body;
        const roomCode = Math.random().toString(36).substring(2, 8).toUpperCase();

        const { rows: roomRows } = await query(
          `INSERT INTO ride_rooms (room_code, host_id, route_id, dir_index, password, status, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'waiting', NOW()) RETURNING id`,
          [roomCode, userData.userId, route_id, parseInt(dir_index || 0), password || null]
        );
        const roomId = roomRows[0].id;

        await query(
          `INSERT INTO room_members (room_id, user_id, is_ready)
           VALUES ($1, $2, true)`,
          [roomId, userData.userId]
        );

        return res.status(200).json({ success: true, room_code: roomCode });
      } catch (error) {
        console.error('Create room error:', error);
        return res.status(500).json({ message: 'Failed to create room: ' + error.message });
      }
    }

    if (req.body.action === 'join-room') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      try {
        await ensureRideTables();
        const { room_code, password } = req.body;

        const { rows: roomRows } = await query(
          `SELECT id, password, status, route_id FROM ride_rooms WHERE room_code = $1`,
          [room_code]
        );

        if (roomRows.length === 0) return res.status(404).json({ message: 'Room not found' });
        const room = roomRows[0];

        if (room.status !== 'waiting') return res.status(400).json({ message: 'Room already started or closed' });

        if (room.password && room.password !== password) {
          return res.status(401).json({ message: 'Incorrect password' });
        }

        await query(
          `INSERT INTO room_members (room_id, user_id)
           VALUES ($1, $2) ON CONFLICT (room_id, user_id) DO NOTHING`,
          [room.id, userData.userId]
        );

        return res.status(200).json({ success: true, route_id: room.route_id });
      } catch (error) {
        console.error('Join room error:', error);
        return res.status(500).json({ message: 'Failed to join room' });
      }
    }

    if (req.body.action === 'start-room') {
      const userData = await authenticate(req, res);
      if (!userData) return;
      try {
        await ensureRideTables();
        const { room_code } = req.body;
        await query(
          `UPDATE ride_rooms SET status = 'started', updated_at = NOW()
           WHERE room_code = $1 AND host_id = $2`,
          [room_code, userData.userId]
        );
        return res.status(200).json({ success: true });
      } catch (error) {
        console.error('Start room error:', error);
        return res.status(500).json({ message: 'Failed to start room' });
      }
    }

    if (req.body.action === 'accept_friend') {
      try {
        const { user_id, friend_id } = req.body;
        await query(
          `UPDATE user_friends SET status = 'accepted', updated_at = NOW()
           WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)`,
          [user_id, friend_id]
        );
        return res.status(200).json({ message: 'Friend request accepted' });
      } catch (error) {
        return res.status(500).json({ message: error.message });
      }
    }

    if (req.body.action === 'claim-catalog-reward') {
      try {
        const { user_id } = req.body;
        if (!user_id) return res.status(400).json({ message: 'user_id required' });

        // Ensure column exists to track claim status
        await query(`ALTER TABLE user_game_profile ADD COLUMN IF NOT EXISTS catalog_reward_claimed BOOLEAN DEFAULT FALSE`);

        const { rows } = await query(`SELECT catalog_reward_claimed FROM user_game_profile WHERE user_id = $1`, [user_id]);
        if (rows.length > 0 && rows[0].catalog_reward_claimed) {
          return res.status(400).json({ message: 'Reward already claimed' });
        }

        // Award 10,000 XP and 1,000 Coins
        await query(
          `UPDATE user_game_profile
           SET xp = xp + 10000,
               coins = coins + 1000,
               catalog_reward_claimed = TRUE
           WHERE user_id = $1`,
          [user_id]
        );

        return res.status(200).json({
          message: 'Reward claimed successfully!',
          added_xp: 10000,
          added_coins: 1000
        });
      } catch (error) {
        console.error('Claim catalog reward error:', error);
        return res.status(500).json({ message: error.message });
      }
    }

    try {
      const {
        user_id,
        google_id,
        email,
        full_name,
        phone,
        username,
        experience,
        preferred_area,
        birthdate,
        bike_type,
        avatar_url,
      } = req.body;

      if (!full_name && !Object.prototype.hasOwnProperty.call(req.body, 'avatar_url') && !Object.prototype.hasOwnProperty.call(req.body, 'username')) {
        return res.status(400).json({ message: 'Full name or username is required' });
      }

      let preferredAreaStr = '';
      if (preferred_area) {
        preferredAreaStr = Array.isArray(preferred_area)
          ? preferred_area.join(',')
          : String(preferred_area).trim();
      }

      if (!user_id && !google_id && !email) {
        return res.status(400).json({ message: 'User identifier required' });
      }

      if (Object.prototype.hasOwnProperty.call(req.body, 'username')) {
        await ensureUsersUsernameColumn();
      }

      let checkResult;
      if (user_id) {
        checkResult = await query('SELECT id, email, user_role, username FROM users WHERE id = $1', [user_id]);
      } else if (google_id) {
        checkResult = await query('SELECT id, email, user_role, username FROM users WHERE google_id = $1', [google_id]);
      } else {
        checkResult = await query('SELECT id, email, user_role, username FROM users WHERE email = $1', [email]);
      }

      if (checkResult.rows.length === 0) {
        if (google_id && email) {
          await query(
            `INSERT INTO users (
              email, google_id, user_role, full_name, phone, experience,
              preferred_area, birthdate, bike_type, profile_completed,
              profile_completion_date, auth_provider
            ) VALUES ($1, $2, 'senior', $3, $4, $5, $6, $7, $8, true, NOW(), 'google')`,
            [email, google_id, full_name, phone || null, experience, preferredAreaStr,
             birthdate || null, bike_type || null]
          );
          return res.status(201).json({
            message: 'Profile created and upgraded to senior member',
            user_role: 'senior',
          });
        }
        return res.status(404).json({ message: 'User not found' });
      }

      const currentRole = checkResult.rows[0].user_role;
      const userId = checkResult.rows[0].id;
      const currentUsername = checkResult.rows[0].username || null;
      const hasFullProfile = experience && preferredAreaStr;

      let normalizedUsername = undefined;
      if (Object.prototype.hasOwnProperty.call(req.body, 'username')) {
        normalizedUsername = String(username || '').trim();
        if (!/^[A-Za-z0-9_]{4,16}$/.test(normalizedUsername)) {
          return res.status(400).json({ message: 'Username must be 4-16 characters and only include letters, numbers, underscore' });
        }
        if (!currentUsername || currentUsername.toLowerCase() !== normalizedUsername.toLowerCase()) {
          const { rows: usernameRows } = await query(
            'SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND id != $2 LIMIT 1',
            [normalizedUsername, userId]
          );
          if (usernameRows.length > 0) {
            return res.status(409).json({ message: 'Username already exists' });
          }
        }
      }

      // Validate avatar_url if provided (must be http/https URL or data: URL, max 3MB original / ~4MB base64)
      let sanitizedAvatarUrl = undefined;
      if (Object.prototype.hasOwnProperty.call(req.body, 'avatar_url')) {
        if (!avatar_url) {
          sanitizedAvatarUrl = null;
        } else if (/^https?:\/\//i.test(avatar_url)) {
          sanitizedAvatarUrl = avatar_url.slice(0, 2048);
        } else if (/^data:image\/(jpeg|png|gif|webp);base64,/i.test(avatar_url)) {
          if (avatar_url.length > 4194304) {
            return res.status(400).json({ message: 'Avatar image too large (max 3MB)' });
          }
          sanitizedAvatarUrl = avatar_url;
        } else {
          return res.status(400).json({ message: 'Invalid avatar URL format' });
        }
      }

      // If only updating avatar, allow without full_name requirement
      if (!full_name && sanitizedAvatarUrl !== undefined) {
        await query(
          `UPDATE users SET avatar_url = $1 WHERE id = $2`,
          [sanitizedAvatarUrl, userId]
        );
        return res.status(200).json({ message: 'Avatar updated', user_role: currentRole });
      }

      if (!full_name && normalizedUsername !== undefined) {
        await query(
          `UPDATE users SET username = $1 WHERE id = $2`,
          [normalizedUsername, userId]
        );
        return res.status(200).json({ message: 'Username updated', user_role: currentRole });
      }

      if (hasFullProfile) {
        const newRole = currentRole === 'admin' ? 'admin' : 'senior';
        const profileCompleted = newRole !== 'admin';
        const params = [newRole, full_name, phone || null, experience, preferredAreaStr,
                        birthdate || null, bike_type || null, profileCompleted];
        let avatarClause = '';
        let usernameClause = '';
        if (sanitizedAvatarUrl !== undefined) {
          avatarClause = `, avatar_url = $${params.push(sanitizedAvatarUrl)}`;
        }
        if (normalizedUsername !== undefined) {
          usernameClause = `, username = $${params.push(normalizedUsername)}`;
        }
        const userIdParam = params.push(userId);
        await query(
          `UPDATE users
            SET user_role = $1, full_name = $2, phone = $3, experience = $4,
                preferred_area = $5, birthdate = $6, bike_type = $7,
                profile_completed = $8,
                profile_completion_date = CASE WHEN $8 AND profile_completion_date IS NULL THEN NOW() ELSE profile_completion_date END
                ${usernameClause}
                ${avatarClause}
            WHERE id = $${userIdParam}`,
          params
        );
        return res.status(200).json({
          message: newRole === 'senior' ? 'Profile updated and upgraded to senior member' : 'Profile updated',
          user_role: newRole,
        });
      } else {
        const params = [full_name, phone || null, birthdate || null, bike_type || null];
        let avatarClause = '';
        let usernameClause = '';
        if (sanitizedAvatarUrl !== undefined) {
          avatarClause = `, avatar_url = $${params.push(sanitizedAvatarUrl)}`;
        }
        if (normalizedUsername !== undefined) {
          usernameClause = `, username = $${params.push(normalizedUsername)}`;
        }
        const userIdParam = params.push(userId);
        await query(
          `UPDATE users
            SET full_name = $1, phone = $2, birthdate = $3, bike_type = $4
                ${usernameClause}
                ${avatarClause}
            WHERE id = $${userIdParam}`,
          params
        );
        return res.status(200).json({ message: 'Profile updated', user_role: currentRole });
      }
    } catch (error) {
      console.error('Profile update error:', error);
      return res.status(500).json({ message: error.message });
    }
  }

  return res.status(405).json({ message: 'Method Not Allowed' });
}
