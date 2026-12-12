// CTRC HK Service Worker — PWA 離線緩存
// Version: 2.4.4

const CACHE_NAME = 'ctrchk-v13';
const STATIC_CACHE = 'ctrchk-static-v13';
const DYNAMIC_CACHE = 'ctrchk-dynamic-v13';

// 預緩存的靜態資源（核心 shell）
const PRECACHE_URLS = [
  '/',
  '/routes',
  '/dashboard',
  '/login',
  '/ride',
  '/nav',
  '/chat',
  '/tasks',
  '/forum',
  '/leaderboard',
  '/mileage',
  '/profile',
  '/verify-user.html',
  '/css/main.css',
  '/js/main.js',
  '/js/login.js',
  '/js/pwa.js',
  '/header.html',
  '/manifest.json',
  '/routes.json',
  '/images/icon-192.png',
  '/images/icon-512.png',
];

// ── 安裝階段：預緩存靜態資源 ──────────────────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => {
      return cache.addAll(PRECACHE_URLS).catch((err) => {
        console.warn('[SW] Precache partial failure:', err);
      });
    })
  );
  self.skipWaiting();
});

// ── 啟動階段：清理舊緩存並通知所有客戶端更新 ────────────────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name !== STATIC_CACHE && name !== DYNAMIC_CACHE)
          .map((name) => caches.delete(name))
      );
    }).then(() => {
      // 通知所有客戶端新版本已就緒，觸發頁面重載
      return self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    }).then((clients) => {
      clients.forEach((client) => client.postMessage({ type: 'SW_UPDATED' }));
    })
  );
  self.clients.claim();
});

// ── 攔截網絡請求：Cache-first for statics, Network-first for API ────────────
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // 只處理同源請求（跳過第三方 CDN 等）
  if (url.origin !== self.location.origin) return;

  // 導航請求 (HTML 頁面)：Network-first with offline fallback
  // 徹底解決 iOS Safari "Response served by service worker has redirections" 報錯
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok && !res.redirected) {
            const clone = res.clone();
            caches.open(STATIC_CACHE).then((cache) => cache.put(request, clone));
          }
          return res;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // API 請求：Network-first，失敗時返回錯誤提示
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          // 緩存成功的 GET 回應（供離線使用）
          // 注意：不能緩存 redirected 響應
          if (request.method === 'GET' && res.ok && !res.redirected) {
            const clone = res.clone();
            caches.open(DYNAMIC_CACHE).then((cache) => cache.put(request, clone));
          }
          // 修復 Safari: "Response served by service worker has redirections"
          if (res.redirected) {
            return new Response(res.body, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers
            });
          }
          return res;
        })
        .catch(() =>
          caches.match(request).then(
            (cached) =>
              cached ||
              new Response(JSON.stringify({ message: '離線模式，無法連接伺服器' }), {
                status: 503,
                headers: { 'Content-Type': 'application/json' },
              })
          )
        )
    );
    return;
  }

  // 路線資料：Network-first，確保管理員修改的路線能即時生效；離線時才使用緩存
  if (url.pathname === '/routes.json') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok && !res.redirected) {
            const clone = res.clone();
            caches.open(STATIC_CACHE).then((cache) => cache.put(request, clone));
          }
          return res;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // GPX 文件：Cache-first（GPX 不常變動）
  if (url.pathname.startsWith('/gpx/')) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res.redirected) {
            return new Response(res.body, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers
            });
          }
          if (res.ok && !res.redirected) {
            const clone = res.clone();
            caches.open(DYNAMIC_CACHE).then((cache) => cache.put(request, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  // 圖片：Cache-first
  if (
    url.pathname.startsWith('/images/') ||
    request.destination === 'image'
  ) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res.redirected) {
            return new Response(res.body, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers
            });
          }
          if (res.ok && !res.redirected) {
            const clone = res.clone();
            caches.open(DYNAMIC_CACHE).then((cache) => cache.put(request, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  // 其他靜態資源與 HTML/導航頁面（HTML/CSS/JS）：全面採用極速 Stale-While-Revalidate (SWR) 策略
  // 緩存存在時「立即返回」，並在背景更新快取，消除網絡延遲，徹底解決 PWA 反應慢和載入舊版問題
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((res) => {
          // 修復 Safari: "Response served by service worker has redirections"
          // 如果是導航請求且發生重定向，必須重新構建響應以清除重定向標誌，否則 Safari 會報錯
          if (res.redirected) {
            return new Response(res.body, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers
            });
          }

          if (res.ok) {
            const clone = res.clone();
            caches.open(STATIC_CACHE).then((cache) => cache.put(request, clone));
          }
          return res;
        })
        .catch((err) => {
          console.warn('[SW] Fetch failed, fallback to cache:', err);
          return cached;
        });

      return cached || networkFetch;
    })
  );
});

// ── 推送通知處理 ──────────────────────────────────────────────────────────
self.addEventListener('push', (event) => {
  if (!event.data) return;

  const data = event.data.json();
  const title = data.title || '🚏';
  const options = {
    body: data.body || '',
    icon: '/images/icon-192.png',
    badge: '/images/icon-192.png',
    tag: data.tag || 'ctrc-notification',
    data: data.url ? { url: data.url } : {},
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// 點擊通知時跳轉
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(clients.openWindow(url));
});
