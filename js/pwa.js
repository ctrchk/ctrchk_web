// js/pwa.js — CTRC HK PWA 輔助功能
// 負責：Service Worker 註冊、安裝提示、推送通知、GPS 狀態顯示
// Phase 1: PWA / Web separation — .app-only elements visible only in app,
//          .web-only elements visible only in browser.

(function () {
  'use strict';

  // ── Permission context (Mileage rank) ───────────────────────────────────
  const MILEAGE_RANKS = ['bronze', 'silver', 'gold'];
  const PERMISSION_DEFS = [
    { id: 1, key: 'nav_2d_basic', rank: 'bronze', label: '基礎 2D 單車徑導航' },
    { id: 2, key: 'ride_basic_stats', rank: 'bronze', label: '基礎個人騎行與連勝數據紀錄' },
    { id: 3, key: 'weather_basic', rank: 'bronze', label: '即時天氣資訊入口' },
    { id: 4, key: 'poster_basic', rank: 'bronze', label: '騎行戰績海報（標準版）' },
    { id: 5, key: 'discord_basic', rank: 'bronze', label: 'Discord 基礎頻道訪問權' },
    { id: 6, key: 'reward_variable', rank: 'bronze', label: '騎行完成隨機獎勵（XP/里程幣）' },
    { id: 7, key: 'map_cycparkspace', rank: 'bronze', label: 'CYCPARKSPACE 單車泊位圖層' },
    { id: 8, key: 'theme_silver', rank: 'silver', label: '銀卡專屬介面主題與動態頭像框（銀白微發光圈）' },
    { id: 9, key: 'nav_multistop', rank: 'silver', label: '多站點自訂路線規劃（最多 5 站）' },
    { id: 10, key: 'weather_heavy_rain_alert', rank: 'silver', label: '惡劣天氣提醒與暴雨警告' },
    { id: 11, key: 'poster_no_watermark', rank: 'silver', label: '高清海報（減少水印）' },
    { id: 12, key: 'coin_bonus_silver', rank: 'silver', label: '里程幣收益永久加成 +5%' },
    { id: 13, key: 'map_issue_report', rank: 'silver', label: '路面障礙優先審核權' },
    { id: 14, key: 'monthly_ai_report', rank: 'silver', label: '每月份 AI 騎行簡報' },
    { id: 15, key: 'discord_silver_role', rank: 'silver', label: 'Discord「銀色破風手」身分組' },
    { id: 26, key: 'map_cycramp', rank: 'silver', label: '無障礙斜坡與Ramp圖層' },
    { id: 16, key: 'map_3d_gold', rank: 'gold', label: '進階地圖視覺' },
    { id: 17, key: 'theme_gold', rank: 'gold', label: '金卡專屬介面主題與 3D 黑曜石流金框' },
    { id: 18, key: 'poster_gold_copy', rank: 'gold', label: '海報進階文案樣式' },
    { id: 19, key: 'coin_bonus_gold', rank: 'gold', label: '里程幣收益永久加成 +15%' },
    { id: 20, key: 'route_naming_rights', rank: 'gold', label: '路線建議命名提案（提交審核）' },
    { id: 21, key: 'weather_radar_5min', rank: 'gold', label: '5 分鐘降雨雷達（規劃中）' },
    { id: 22, key: 'beta_priority', rank: 'gold', label: '新功能 Beta 優先體驗' },
    { id: 23, key: 'discord_emergency', rank: 'gold', label: '客服快速協助通道（規劃中）' },
    { id: 24, key: 'weekend_double_preview', rank: 'gold', label: '週末雙倍里程活動優先通知' },
    { id: 25, key: 'discord_gold_role', rank: 'gold', label: 'Discord「黃金領騎」稱號及身份組' },
    { id: 27, key: 'weekly_ai_report', rank: 'gold', label: '每星期 AI 深度教練總結' },
  ];

  function normalizeRank(rankInput) {
    const raw = String(rankInput || '').toLowerCase();
    if (raw.includes('gold') || raw.includes('金')) return 'gold';
    if (raw.includes('silver') || raw.includes('銀')) return 'silver';
    if (raw.includes('bronze') || raw.includes('銅')) return 'bronze';
    return 'bronze';
  }

  function buildPermissionContext(rankInput) {
    const rank = normalizeRank(rankInput);
    const rankIndex = MILEAGE_RANKS.indexOf(rank);
    const permissions = {};
    const list = PERMISSION_DEFS.map((def) => {
      const enabled = rankIndex >= MILEAGE_RANKS.indexOf(def.rank);
      permissions[def.key] = enabled;
      return Object.assign({}, def, { enabled });
    });
    return { rank, permissions, list };
  }

  function getStoredUser() {
    try {
      const raw = localStorage.getItem('user');
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function resolvePermissionContext() {
    const user = getStoredUser() || {};
    const rank = user.permission_rank || user.mileage_rank || user.mileage_card || 'bronze';
    return buildPermissionContext(rank);
  }

  function applyMembershipTheme(context) {
    if (!document.body || !context) return;
    if (!isStandalone) {
      document.body.classList.remove('rank-silver', 'rank-gold');
      return;
    }
    const rank = String(context.rank || '').toLowerCase();
    const silverEnabled = localStorage.getItem('silverThemeDisabled') !== '1';
    const goldEnabled = localStorage.getItem('goldThemeDisabled') !== '1';
    document.body.classList.remove('rank-silver', 'rank-gold');
    if (rank === 'gold' && context.permissions.theme_gold && goldEnabled) {
      document.body.classList.add('rank-gold');
      // When gold theme is active, force dark mode
      const currentTheme = localStorage.getItem('appTheme');
      if (currentTheme !== 'dark') {
          localStorage.setItem('appTheme', 'dark');
      }
      document.body.classList.add('app-theme-explicit');
      document.body.classList.remove('app-light-theme');
    } else {
        // Restore theme if gold theme is NOT active
        const storedTheme = localStorage.getItem('appTheme');
        if (storedTheme === 'light') {
            document.body.classList.add('app-theme-explicit', 'app-light-theme');
        } else if (storedTheme === 'dark') {
            document.body.classList.add('app-theme-explicit');
            document.body.classList.remove('app-light-theme');
        }
    }

    if (rank === 'silver' && context.permissions.theme_silver && silverEnabled) {
      document.body.classList.add('rank-silver');
    }
  }
  function refreshMembershipTheme() {
    window.CTRCHK_PERMISSION_CONTEXT = resolvePermissionContext();
    applyMembershipTheme(window.CTRCHK_PERMISSION_CONTEXT);
  }

  window.CTRCHK_PERMISSION_DEFS = PERMISSION_DEFS;
  window.CTRCHK_PERMISSION_CONTEXT = resolvePermissionContext();
  window.getPermissionContext = resolvePermissionContext;
  window.refreshMembershipTheme = refreshMembershipTheme;
  window.hasPermission = function (key) {
    const ctx = window.CTRCHK_PERMISSION_CONTEXT || resolvePermissionContext();
    return !!(ctx.permissions && ctx.permissions[key]);
  };

  /**
   * 根據等級獲取車手稱號
   * @param {number} level
   * @returns {string}
   */
  window.getCyclistTier = function (level) {
    const lv = parseInt(level || 1, 10);
    if (lv >= 76) return '頂尖車手';
    if (lv >= 51) return '精英車手';
    if (lv >= 31) return '資深車手';
    if (lv >= 16) return '進階車手';
    if (lv >= 6) return '初階車手';
    return '入門車手';
  };

  // ── Detect standalone (installed PWA) mode ──────────────────────────────
  // Chrome/Android: matchMedia('(display-mode: standalone)')
  // iOS Safari: navigator.standalone === true
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  window.CTRCHK_IS_STANDALONE = isStandalone;

  if (isStandalone) {
    // Apply to body once DOM is ready (body may not exist at script parse time).
    // The onReady() handler below does the definitive class addition; this is
    // an early hint for inline scripts that run before DOMContentLoaded.
    if (document.body) {
      document.body.classList.add('is-pwa');
    }
  }

  // ── Service Worker 註冊 ─────────────────────────────────────────────────
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => {
          console.log('[PWA] Service Worker 已註冊:', reg.scope);
        })
        .catch((err) => {
          console.warn('[PWA] Service Worker 註冊失敗:', err);
        });
    });

    // 監聽 Service Worker 更新通知，自動重載頁面以載入最新版本
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'SW_UPDATED') {
        // 避免重複重載（同一頁面只重載一次）
        if (!sessionStorage.getItem('sw-reloaded')) {
          sessionStorage.setItem('sw-reloaded', '1');
          const toast = document.createElement('div');
          toast.textContent = '✨ 新版本已準備好，正在更新...';
          toast.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:5.8em;z-index:2000;background:#6dba65;color:#121f14;padding:0.55em 1em;border-radius:999px;font-size:0.82em;font-weight:700;box-shadow:0 4px 16px rgba(0,0,0,.3);';
          document.body.appendChild(toast);
          setTimeout(() => window.location.reload(), 700);
        }
      }
    });
  }

  // ── App bottom navigation bar (injected only in standalone mode) ─────────
  function injectAppBottomNav() {
    if (document.getElementById('app-bottom-nav')) return; // already injected

    const isEn = window.location.pathname.startsWith('/en') ||
                 document.documentElement.lang === 'en' ||
                 localStorage.getItem('appLang') === 'en';

    const isLoggedIn = !!localStorage.getItem('accessToken');

    // New nav order: 主頁 | 任務 | 騎行 | 導航 | 我的
    const links = isEn
      ? [
          { href: '/en',        icon: 'fa-home',            label: 'Home' },
          { href: '/tasks',     icon: 'fa-tasks',            label: 'Tasks' },
          { href: '/en/routes', icon: 'fa-biking',           label: 'Ride' },
          { href: '/nav',       icon: 'fa-map-marked-alt',   label: 'Nav' },
          isLoggedIn
            ? { href: '/dashboard', icon: 'fa-user-circle', label: 'My' }
            : { href: '/login',   icon: 'fa-sign-in-alt',  label: 'Sign In' },
        ]
      : [
          { href: '/',             icon: 'fa-home',            label: '主頁' },
          { href: '/tasks',        icon: 'fa-tasks',            label: '任務' },
          { href: '/routes',       icon: 'fa-biking',           label: '騎行' },
          { href: '/nav',          icon: 'fa-map-marked-alt',   label: '導航' },
          isLoggedIn
            ? { href: '/dashboard',      icon: 'fa-user-circle', label: '我的' }
            : { href: '/login',        icon: 'fa-sign-in-alt',  label: '登入' },
        ];

    const currentPath = window.location.pathname.replace(/\/$/, '') || '/';

    const nav = document.createElement('nav');
    nav.id = 'app-bottom-nav';
    nav.setAttribute('aria-label', isEn ? 'App navigation' : 'App 導航');

    links.forEach(({ href, icon, label }) => {
      const a = document.createElement('a');
      a.href = href;
      const normalised = href.replace(/\/$/, '') || '/';
      if (currentPath === normalised || (normalised !== '/' && currentPath.startsWith(normalised))) {
        a.classList.add('active');
      }
      a.innerHTML = `<i class="fas ${icon}"></i><span>${label}</span>`;
      nav.appendChild(a);
    });

    // Disable long-press menus, link dragging, and magnifiers on the bottom nav to feel completely native
    nav.addEventListener('contextmenu', e => e.preventDefault());
    nav.addEventListener('dragstart', e => e.preventDefault());

    // Setup interactive smooth dragging/sliding with a magnifier feel (iOS Liquid Glass design)
    setupBottomNavDragging(nav);

    document.body.appendChild(nav);

    // Hide bottom nav if we are not on one of the main tabs
    const mainTabs = ['/', '/index', '/index.html', '/tasks', '/tasks.html', '/routes', '/routes.html', '/nav', '/nav.html', '/dashboard', '/dashboard.html', '/mileage', '/mileage.html', '/profile', '/profile.html', '/weather', '/weather.html', '/leaderboard', '/leaderboard.html', '/chat', '/chat.html', '/login', '/login.html', '/en', '/en/routes'];
    const currentPathClean = currentPath.split('?')[0].split('#')[0];
    if (!mainTabs.includes(currentPathClean)) {
        nav.style.display = 'none';
    }

    // Animate active liquid bubble on load
    setTimeout(updateLiquidBubble, 50);
  }

  function setupBottomNavDragging(nav) {
    if (!nav) return;

    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let originalActiveLink = null;
    let currentHoveredLink = null;
    let isPointerDown = false;

    // Cache variables to prevent layout thrashing during drag gestures
    let cachedNavRect = null;
    let cachedBubbleWidth = 0;
    let cachedLinksData = [];
    let bubbleEl = null;

    function getPointerX(e) {
      if (e.touches && e.touches.length > 0) {
        return e.touches[0].clientX;
      }
      return e.clientX;
    }

    function getPointerY(e) {
      if (e.touches && e.touches.length > 0) {
        return e.touches[0].clientY;
      }
      return e.clientY;
    }

    function onStart(e) {
      if (e.button && e.button !== 0) return; // ignore right click
      isPointerDown = true;
      originalActiveLink = nav.querySelector('a.active');
      startX = getPointerX(e);
      startY = getPointerY(e);
      isDragging = false;
      currentHoveredLink = originalActiveLink;

      // Cache layout geometry on start to prevent layout thrashing during onMove
      cachedNavRect = nav.getBoundingClientRect();
      bubbleEl = nav.querySelector('.liquid-nav-bubble');
      if (bubbleEl) {
        cachedBubbleWidth = bubbleEl.getBoundingClientRect().width || (cachedNavRect.width / 5);
      } else {
        cachedBubbleWidth = cachedNavRect.width / 5;
      }

      const links = Array.from(nav.querySelectorAll('a'));
      cachedLinksData = links.map(link => {
        const rect = link.getBoundingClientRect();
        return {
          element: link,
          center: rect.left + rect.width / 2
        };
      });
    }

    function onMove(e) {
      if (!isPointerDown) return;

      const clientX = getPointerX(e);
      const clientY = getPointerY(e);

      const dx = clientX - startX;
      const dy = clientY - startY;
      const distance = Math.hypot(dx, dy);

      if (!isDragging && distance > 8) {
        isDragging = true;
        nav.classList.add('dragging');
      }

      if (isDragging) {
        if (e.cancelable) e.preventDefault();

        if (!cachedNavRect) {
          cachedNavRect = nav.getBoundingClientRect();
        }

        let localX = clientX - cachedNavRect.left;
        localX = Math.max(0, Math.min(localX, cachedNavRect.width));

        if (bubbleEl) {
          let bubbleLeft = localX - cachedBubbleWidth / 2;
          bubbleLeft = Math.max(0, Math.min(bubbleLeft, cachedNavRect.width - cachedBubbleWidth));

          bubbleEl.style.transition = 'none';
          bubbleEl.style.transform = `translate3d(${bubbleLeft}px, 0, 0) scale(1.16)`;
          bubbleEl.style.opacity = '1';
        }

        let closestLink = null;
        let minDistance = Infinity;

        cachedLinksData.forEach(item => {
          const dist = Math.abs(clientX - item.center);
          if (dist < minDistance) {
            minDistance = dist;
            closestLink = item.element;
          }
        });

        if (closestLink && closestLink !== currentHoveredLink) {
          cachedLinksData.forEach(item => {
            item.element.classList.remove('drag-hover');
            item.element.classList.remove('active');
          });
          currentHoveredLink = closestLink;
          currentHoveredLink.classList.add('drag-hover');
          currentHoveredLink.classList.add('active');
        }
      }
    }

    function onEnd(e) {
      if (!isPointerDown) return;
      isPointerDown = false;

      if (isDragging) {
        if (e.cancelable) e.preventDefault();
        nav.classList.remove('dragging');

        cachedLinksData.forEach(item => {
          item.element.classList.remove('drag-hover');
        });

        if (currentHoveredLink) {
          const href = currentHoveredLink.getAttribute('href');
          if (href) {
            if (window.switchToTab) {
              window.switchToTab(href);
            } else {
              currentHoveredLink.click();
            }
          }
        } else if (originalActiveLink) {
          originalActiveLink.classList.add('active');
        }

        if (bubbleEl) {
          bubbleEl.style.transition = '';
        }
        setTimeout(updateLiquidBubble, 30);
      } else {
        if (bubbleEl) {
          bubbleEl.style.transition = '';
        }
        nav.classList.remove('dragging');
        cachedLinksData.forEach(item => item.element.classList.remove('drag-hover'));
      }
      isDragging = false;

      // Clean up cached references
      cachedNavRect = null;
      cachedBubbleWidth = 0;
      cachedLinksData = [];
      bubbleEl = null;
    }

    // Touch events for mobile support (cancelable on touchmove to prevent scroll/magnifier)
    nav.addEventListener('touchstart', onStart, { passive: true });
    nav.addEventListener('touchmove', onMove, { passive: false });
    nav.addEventListener('touchend', onEnd, { passive: false });
    nav.addEventListener('touchcancel', onEnd, { passive: false });

    // Desktop mouse events
    nav.addEventListener('mousedown', onStart);
    window.addEventListener('mousemove', onMove, { passive: false });
    window.addEventListener('mouseup', onEnd);
  }

  // ── SPA (Single Page Application) Keep-Alive Core ─────────────────────────
  const spaTabs = {}; // url -> { element: HTMLElement, type: 'native'|'iframe' }

  function initPwaSpaSystem() {
    if (!isStandalone) return;

    // Check if we are inside an iframe (child page of the SPA)
    if (window.parent !== window) {
      document.documentElement.classList.add('in-spa-iframe');
      document.body.classList.add('in-spa-iframe');

      // Intercept any clicks on main tab links inside the iframe and delegate to parent
      document.addEventListener('click', function(e) {
        const a = e.target.closest('a');
        if (!a) return;

        const href = a.getAttribute('href');
        if (!href) return;

        // Handle only same-origin/internal links
        let targetUrl = href;
        if (href.startsWith('http://') || href.startsWith('https://')) {
          const urlObj = new URL(href);
          if (urlObj.origin === window.location.origin) {
            targetUrl = urlObj.pathname + urlObj.search + urlObj.hash;
          } else {
            return; // external
          }
        }

        const cleanUrl = targetUrl.split('#')[0].split('?')[0].replace(/\/$/, '') || '/';
        const mainTabs = ['/', '/index', '/index.html', '/tasks', '/tasks.html', '/routes', '/routes.html', '/nav', '/nav.html', '/dashboard', '/dashboard.html', '/mileage', '/mileage.html', '/profile', '/profile.html', '/weather', '/weather.html', '/leaderboard', '/leaderboard.html', '/chat', '/chat.html', '/login', '/login.html', '/en', '/en/routes'];

        if (mainTabs.includes(cleanUrl)) {
          e.preventDefault();
          try {
            window.parent.switchToTab(targetUrl);
          } catch (err) {
            window.parent.location.href = targetUrl;
          }
        }
      });
      return; // child iframes do not need the shell logic below
    }

    // --- Parent (Shell) Logic ---
    const initialUrl = window.location.pathname.replace(/\/$/, '') || '/';

    // Create viewport container
    const viewport = document.createElement('div');
    viewport.id = 'spa-viewport';

    // Create initial native content wrapper
    const initialTab = document.createElement('div');
    initialTab.id = 'spa-tab-initial';
    initialTab.className = 'spa-tab-content active';
    initialTab.dataset.url = initialUrl;

    // Move existing body content into the initial native tab wrapper
    const children = Array.from(document.body.childNodes);
    children.forEach(child => {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const id = child.id;
        const tag = child.tagName.toLowerCase();
        if (
          id === 'app-bottom-nav' ||
          id === 'app-splash' ||
          id === 'notificationModal' ||
          id === 'global-terms-agreement-modal' ||
          id === 'ctrchk-beta-welcome-modal' ||
          tag === 'script' ||
          tag === 'link' ||
          tag === 'style'
        ) {
          return; // preserve these elements in the parent root body
        }
      }
      initialTab.appendChild(child);
    });

    viewport.appendChild(initialTab);
    document.body.insertBefore(viewport, document.getElementById('app-bottom-nav'));

    // Register the initial tab as 'native' type so we don't reload it!
    spaTabs[initialUrl] = {
      element: initialTab,
      type: 'native'
    };

    // Listen for broadcast/postMessage events and forward to all loaded iframe tabs
    window.addEventListener('message', function(event) {
      if (event.data && (event.data.type === 'MILEAGE_UPDATED' || event.data.type === 'ROUTE_UPDATED')) {
        Object.values(spaTabs).forEach(tabObj => {
          if (tabObj.type === 'iframe' && tabObj.iframe && tabObj.iframe.contentWindow) {
            try {
              tabObj.iframe.contentWindow.postMessage(event.data, '*');
            } catch (e) {}
          }
        });
      }
    });

    // Expose switchToTab on parent window for children to call
    window.switchToTab = function(targetUrl, isPopState = false) {
      const cleanUrl = targetUrl.split('#')[0].split('?')[0].replace(/\/$/, '') || '/';

      const activeTabEl = document.querySelector('.spa-tab-content.active');
      let targetTabObj = spaTabs[cleanUrl];

      // If we don't have this tab registered yet, dynamically create a Keep-Alive iframe
      if (!targetTabObj) {
        const iframeTab = document.createElement('div');
        iframeTab.className = 'spa-tab-content';
        iframeTab.dataset.url = cleanUrl;

        // Resolve Clean URLs (e.g. /tasks) to physical .html files for local servers
        let iframeSrc = targetUrl;
        const pathParts = cleanUrl.split('/');
        const lastPart = pathParts[pathParts.length - 1];
        if (lastPart && !lastPart.includes('.')) {
          const mainPages = ['/tasks', '/routes', '/nav', '/dashboard', '/login', '/en/routes', '/mileage', '/weather', '/chat', '/profile', '/leaderboard'];
          if (mainPages.includes(cleanUrl)) {
            iframeSrc = cleanUrl + '.html' + (targetUrl.includes('?') ? '?' + targetUrl.split('?')[1] : '');
          }
        }

        const iframe = document.createElement('iframe');
        iframe.src = iframeSrc;
        iframe.className = 'spa-page-iframe';
        iframe.setAttribute('allow', 'identity-credentials-get; clipboard-read; clipboard-write');
        iframe.style.cssText = 'width:100%; height:100%; border:none; display:block;';

        iframeTab.appendChild(iframe);
        document.getElementById('spa-viewport').appendChild(iframeTab);

        targetTabObj = {
          element: iframeTab,
          type: 'iframe',
          iframe: iframe
        };
        spaTabs[cleanUrl] = targetTabObj;
      }

      const targetTabEl = targetTabObj.element;
      if (activeTabEl === targetTabEl) return;

      // Animate transition between outgoing and incoming tabs (iOS 26 cinematic transition)
      if (activeTabEl) {
        activeTabEl.classList.remove('active');
        activeTabEl.classList.add('spa-tab-exit');
        activeTabEl.style.display = 'block';
        activeTabEl.style.zIndex = '5';
      }

      targetTabEl.style.display = 'block';
      targetTabEl.style.zIndex = '10';
      targetTabEl.classList.add('spa-tab-enter');

      // Trigger browser style recalculation
      targetTabEl.offsetHeight;

      targetTabEl.classList.add('active');

      // Notify the newly activated tab (if it's an iframe) that it has become active
      if (targetTabObj.type === 'iframe' && targetTabObj.iframe && targetTabObj.iframe.contentWindow) {
        try {
          targetTabObj.iframe.contentWindow.postMessage({ type: 'TAB_ACTIVATED', url: cleanUrl }, '*');
        } catch (e) {}
      } else if (targetTabObj.type === 'native') {
        window.dispatchEvent(new CustomEvent('tabactivated', { detail: { url: cleanUrl } }));
      }

      setTimeout(() => {
        if (activeTabEl) {
          activeTabEl.style.display = 'none';
          activeTabEl.classList.remove('spa-tab-exit');
        }
        targetTabEl.classList.remove('spa-tab-enter');
      }, 380);

      // Update browser history/address bar URL (unless called from back/forward popstate)
      if (!isPopState) {
        history.pushState(null, '', targetUrl);
      }

      // Sync bottom navigation active states and bubble indicator
      updateAppBottomNavActiveState(cleanUrl);

      // Ensure navigation locks are removed when switching tabs
      document.body.classList.remove('is-navigating');

      // Show/hide bottom nav bar dynamically based on whether it is a main tab or sub-page
      const mainTabs = ['/', '/index', '/index.html', '/tasks', '/tasks.html', '/routes', '/routes.html', '/nav', '/nav.html', '/dashboard', '/dashboard.html', '/mileage', '/mileage.html', '/profile', '/profile.html', '/weather', '/weather.html', '/leaderboard', '/leaderboard.html', '/chat', '/chat.html', '/login', '/login.html', '/en', '/en/routes'];
      const nav = document.getElementById('app-bottom-nav');
      if (nav) {
          const isMainTab = mainTabs.includes(cleanUrl);
          nav.style.display = isMainTab ? 'flex' : 'none';
      }
    };

    // Listen to browser Back and Forward navigation events
    window.addEventListener('popstate', function() {
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      window.switchToTab(currentUrl, true);
    });

    // Intercept clicks on links globally
    document.addEventListener('click', function(e) {
      const a = e.target.closest('a');
      if (!a) return;

      const href = a.getAttribute('href');
      if (!href) return;

      // Internal links only
      if (href.startsWith('http://') || href.startsWith('https://')) {
        const urlObj = new URL(href);
        if (urlObj.origin !== window.location.origin) {
          return; // external
        }
      }

      if (a.hasAttribute('download') || a.getAttribute('target') === '_blank') {
        return; // skip special behaviors
      }

      e.preventDefault();
      const targetUrl = a.pathname + a.search + a.hash;
      window.switchToTab(targetUrl);
    });
  }

  function normalizeTabPath(urlPath) {
    if (!urlPath) return '/';
    let clean = urlPath.split('?')[0].split('#')[0].replace(/\/$/, '') || '/';
    if (clean.endsWith('.html')) clean = clean.slice(0, -5);
    if (!clean) clean = '/';
    return clean;
  }

  function getTabCategory(urlPath) {
    const norm = normalizeTabPath(urlPath);
    if (['/dashboard', '/profile', '/mileage', '/settings', '/login'].includes(norm)) return 'my';
    if (['/tasks'].includes(norm)) return 'tasks';
    if (['/routes', '/route_detail', '/ride', '/en/routes'].includes(norm)) return 'ride';
    if (['/nav'].includes(norm)) return 'nav';
    if (['/', '/index', '/en'].includes(norm)) return 'home';
    return 'other';
  }

  function isMainTabPath(urlPath) {
    const category = getTabCategory(urlPath);
    return ['home', 'tasks', 'ride', 'nav', 'my'].includes(category);
  }

  // Update bottom navigation elements
  function updateAppBottomNavActiveState(activeUrl) {
    const nav = document.getElementById('app-bottom-nav');
    if (!nav) return;

    const currentCat = getTabCategory(activeUrl);

    const links = nav.querySelectorAll('a');
    links.forEach(a => {
      a.classList.remove('active');
      const href = a.getAttribute('href');
      const linkCat = getTabCategory(href);
      if (currentCat === linkCat) {
        a.classList.add('active');
      }
    });

    updateLiquidBubble();
  }

  // Sliding glass bubble indicator
  function updateLiquidBubble() {
    const nav = document.getElementById('app-bottom-nav');
    if (!nav) return;

    let bubble = nav.querySelector('.liquid-nav-bubble');
    if (!bubble) {
      bubble = document.createElement('div');
      bubble.className = 'liquid-nav-bubble';
      nav.appendChild(bubble);
    }

    const activeLink = nav.querySelector('a.active');
    if (!activeLink) {
      bubble.style.opacity = '0';
      return;
    }

    const activeRect = activeLink.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();

    const left = activeRect.left - navRect.left;
    const width = activeRect.width;
    const height = activeRect.height;
    const top = activeRect.top - navRect.top;

    bubble.style.opacity = '1';
    bubble.style.width = width + 'px';
    bubble.style.height = height + 'px';
    bubble.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  window.addEventListener('resize', updateLiquidBubble);

  // ── iOS Liquid Glass detection ──────────────────────────────────────────
  // iOS 26+ introduces "Liquid Glass" as the system design language.
  // We detect iOS 26+ by parsing the user agent, then apply glass morphism
  // styles via the `liquid-glass` body class when running as an installed PWA.
  function detectLiquidGlass() {
    if (!isStandalone) return; // only apply in installed PWA mode
    const ua = navigator.userAgent || '';
    // iOS version detection: "iPhone OS 26_x" or "CPU OS 26_x" in UA string
    const iosMatch = ua.match(/(?:iPhone|iPad|iPod).*?OS (\d+)[_ ]/i) ||
                     ua.match(/CPU OS (\d+)[_ ]/i);
    const iosVersion = iosMatch ? parseInt(iosMatch[1], 10) : 0;
    if (iosVersion >= 26) {
      document.body.classList.add('liquid-glass');
      localStorage.setItem('liquid-glass-enabled', '1');
    } else if (localStorage.getItem('liquid-glass-enabled') === '1') {
      // Honour preference set in a previous session on the same device
      document.body.classList.add('liquid-glass');
    }
  }

  // ── 「加至主屏幕」安裝提示（web browser only） ────────────────────────────
  let deferredPrompt = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    // Don't show in standalone mode — user already installed the app
    if (!isStandalone) {
      deferredPrompt = e;
      showInstallBanner();
    }
  });

  function showInstallBanner() {
    // 避免重複顯示（已安裝或用戶已關閉）
    if (localStorage.getItem('pwa-install-dismissed')) return;
    // Never show in the installed app
    if (isStandalone) return;

    // URL path is the primary signal; HTML lang attribute is a fallback
    const isEn = window.location.pathname.startsWith('/en') ||
                 document.documentElement.lang === 'en' ||
                 localStorage.getItem('appLang') === 'en';
    const bannerText = isEn
      ? '📱 Add 城市運輸單車 to your home screen for an app experience!'
      : '📱 將城市運輸單車加至主屏幕，享受 App 體驗！';
    const installLabel = isEn ? 'Install' : '安裝';
    const dismissLabel = isEn ? 'Close' : '關閉';

    const banner = document.createElement('div');
    banner.id = 'pwa-install-banner';
    banner.innerHTML = `
      <span>${bannerText}</span>
      <button id="pwa-install-btn" style="margin-left:1em;padding:0.3em 1em;background:#BFE340;color:#2c3e50;border:none;border-radius:4px;cursor:pointer;font-weight:bold;">${installLabel}</button>
      <button id="pwa-install-dismiss" style="margin-left:0.5em;background:transparent;border:none;cursor:pointer;color:#ccc;font-size:1.2em;" aria-label="${dismissLabel}">✕</button>
    `;
    Object.assign(banner.style, {
      position: 'fixed',
      bottom: '0',
      left: '0',
      right: '0',
      background: '#2c3e50',
      color: '#fff',
      padding: '1em 1.5em',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: '9999',
      flexWrap: 'wrap',
      gap: '0.5em',
    });

    document.body.appendChild(banner);

    document.getElementById('pwa-install-btn').addEventListener('click', async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      deferredPrompt = null;
      banner.remove();
      if (outcome === 'accepted') {
        localStorage.setItem('pwa-install-dismissed', '1');
      }
    });

    document.getElementById('pwa-install-dismiss').addEventListener('click', () => {
      banner.remove();
      localStorage.setItem('pwa-install-dismissed', '1');
    });
  }

  // ── Initialise on DOM ready ───────────────────────────────────────────────
  function onReady(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  function injectBackArrow() {
    if (!isStandalone) return;
    const path = window.location.pathname.replace(/\/$/, '') || '/';
    const mainTabs = ['/', '/index', '/index.html', '/tasks', '/tasks.html', '/routes', '/routes.html', '/nav', '/nav.html', '/dashboard', '/dashboard.html', '/mileage', '/mileage.html', '/profile', '/profile.html', '/weather', '/weather.html', '/leaderboard', '/leaderboard.html', '/chat', '/chat.html', '/login', '/login.html', '/en', '/en/routes'];

    if (mainTabs.includes(path)) return;
    if (document.getElementById('pwa-back-arrow-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'pwa-back-arrow-btn';
    btn.className = 'btn-click-effect';
    btn.style.cssText = `
      position: fixed;
      left: 16px;
      top: calc(env(safe-area-inset-top) + 16px);
      z-index: 99999;
      background: rgba(18, 31, 20, 0.75);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.2);
      color: var(--app-accent, #BFE340);
      width: 40px;
      height: 40px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 12px rgba(0,0,0,0.3);
      cursor: pointer;
      font-size: 1.1em;
      transition: transform 0.2s, background-color 0.2s;
    `;
    btn.innerHTML = `<i class="fas fa-arrow-left"></i>`;
    btn.title = '返回';

    btn.addEventListener('click', () => {
      const currentCleanPath = path.split('?')[0];
      if (currentCleanPath === '/profile' || currentCleanPath === '/profile.html' || currentCleanPath === '/profile-setup' || currentCleanPath === '/profile-setup.html') {
        if (window.parent && window.parent.switchToTab) {
          try {
            window.parent.switchToTab('/dashboard.html');
            return;
          } catch(e) {}
        }
        window.location.href = '/dashboard.html';
        return;
      }

      try {
        if (window.parent && window.parent !== window) {
          window.parent.history.back();
        } else {
          window.history.back();
        }
      } catch (e) {
        window.history.back();
      }
    });

    document.body.appendChild(btn);
  }

  onReady(() => {
    // Ensure body class is set (body is now definitely available)
    if (isStandalone) {
      document.body.classList.add('is-pwa');
      document.body.classList.add('liquid-glass'); // Always enable liquid-glass in Standalone App Mode!
      injectAppBottomNav();
      // Update theme-color meta tag to dark app theme
      const themeColorMeta = document.querySelector('meta[name="theme-color"]');
      if (themeColorMeta) themeColorMeta.setAttribute('content', '#121f14');
      // Apply iOS Liquid Glass if applicable
      detectLiquidGlass();

      // Initialize PWA-only Keep-Alive SPA System
      initPwaSpaSystem();

      // Inject Bug Report button
      injectPwaBugReportButton();

      // Inject Back Arrow button
      injectBackArrow();
    }
    // Apply mileage-rank theme only in installed app mode
    refreshMembershipTheme();
  });
  window.addEventListener('pageshow', refreshMembershipTheme);
  window.addEventListener('storage', (event) => {
    if (event.key === 'user' || event.key === 'silverThemeDisabled' || event.key === 'goldThemeDisabled') {
      refreshMembershipTheme();
    }
  });

  function injectPwaBugReportButton() {
    // Strictly prevent duplicate buttons across iframes, parent, or window frames
    if (window.parent !== window || window.self !== window.top || window.frameElement) return;
    if (document.getElementById('pwa-bug-report-btn')) return;
    if (window.top && window.top.document && window.top.document.getElementById('pwa-bug-report-btn')) return;

    // Inject styles
    const style = document.createElement('style');
    style.textContent = `
      #pwa-bug-report-btn {
        position: fixed;
        left: calc(100vw - 66px);
        top: 40%;
        z-index: 99999;
        background: var(--app-accent, #BFE340);
        color: #121f14;
        border: 1px solid rgba(255, 255, 255, 0.2);
        border-radius: 50%;
        width: 50px;
        height: 50px;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 4px 16px rgba(0,0,0,0.3);
        cursor: pointer;
        font-size: 1.4em;
        transition: transform 0.2s, background-color 0.2s, left 0.3s cubic-bezier(0.25, 1, 0.5, 1);
        touch-action: none;
      }
      #pwa-bug-report-btn:hover {
        transform: scale(1.05);
      }
      #pwa-bug-report-btn:active {
        transform: translateY(-50%) scale(0.9);
      }
      .bug-modal-overlay {
        position: fixed;
        inset: 0;
        z-index: 100000;
        background: rgba(0,0,0,0.75);
        backdrop-filter: blur(8px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        animation: fadeInBug 0.25s ease-out;
      }
      .bug-modal-card {
        background: #121f14;
        border: 1px solid #2d4d2d;
        border-radius: 16px;
        width: 100%;
        max-width: 440px;
        padding: 24px;
        box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        color: #e8f5e9;
        animation: slideUpBug 0.3s cubic-bezier(0.25, 1, 0.5, 1);
      }
      .bug-modal-title {
        font-size: 1.25em;
        font-weight: bold;
        color: var(--app-accent, #BFE340);
        margin-bottom: 16px;
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .bug-screenshot-container {
        width: 100%;
        max-height: 180px;
        overflow: hidden;
        border: 1px solid #2d4d2d;
        border-radius: 8px;
        background: #0d1a12;
        margin-bottom: 16px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .bug-screenshot-preview {
        width: 100%;
        height: auto;
        max-height: 180px;
        object-fit: contain;
      }
      .bug-textarea {
        width: 100%;
        height: 100px;
        padding: 12px;
        border: 1px solid #2d4d2d;
        border-radius: 8px;
        background: #0d1a12;
        color: #fff;
        font-size: 0.95em;
        resize: none;
        margin-bottom: 16px;
        box-sizing: border-box;
      }
      .bug-textarea:focus {
        outline: none;
        border-color: var(--app-accent, #BFE340);
      }
      .bug-buttons {
        display: flex;
        gap: 12px;
      }
      .bug-btn {
        flex: 1;
        padding: 12px;
        border-radius: 8px;
        border: none;
        font-weight: bold;
        cursor: pointer;
        transition: opacity 0.2s;
      }
      .bug-btn-cancel {
        background: rgba(255,255,255,0.1) !important;
        color: #a8d8a0 !important;
      }
      .bug-btn-submit {
        background: var(--app-accent, #BFE340) !important;
        color: #121f14 !important;
      }
      .bug-btn:active {
        opacity: 0.8;
      }
      @keyframes fadeInBug {
        from { opacity: 0; } to { opacity: 1; }
      }
      @keyframes slideUpBug {
        from { transform: translateY(20px); } to { transform: translateY(0); }
      }

      /* High contrast theme overrides for bug modal */
      body.rank-gold .bug-modal-card {
        border-color: #F0D372 !important;
      }
      body.rank-gold .bug-modal-card .bug-btn-submit {
        background-color: #F0D372 !important;
        color: #000000 !important;
        border: none !important;
        font-weight: 900 !important;
      }
      body.rank-gold .bug-modal-card .bug-btn-cancel {
        background-color: rgba(255,255,255,0.1) !important;
        color: #F0D372 !important;
        border: 1px solid rgba(240,211,114,0.3) !important;
      }
    `;
    document.head.appendChild(style);

    const btn = document.createElement('div');
    btn.id = 'pwa-bug-report-btn';
    btn.innerHTML = `<i class="fas fa-bug"></i>`;
    btn.title = '回報問題（可自由拖曳靠邊）';

    // Drag and Snap to Edge functionality
    let isDraggingBugBtn = false;
    let hasMovedBugBtn = false;
    let startX = 0, startY = 0;
    let initialLeft = 0, initialTop = 0;

    function onPointerDown(e) {
      if (e.button && e.button !== 0) return;
      isDraggingBugBtn = true;
      hasMovedBugBtn = false;
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      startX = clientX;
      startY = clientY;

      const rect = btn.getBoundingClientRect();
      initialLeft = rect.left;
      initialTop = rect.top;

      btn.style.transition = 'none';
      btn.style.right = 'auto';
      btn.style.transform = 'none';
      btn.style.left = initialLeft + 'px';
      btn.style.top = initialTop + 'px';
    }

    function onPointerMove(e) {
      if (!isDraggingBugBtn) return;
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;

      const dx = clientX - startX;
      const dy = clientY - startY;

      if (Math.hypot(dx, dy) > 5) {
        hasMovedBugBtn = true;
      }

      if (hasMovedBugBtn) {
        if (e.cancelable) e.preventDefault();
        const newLeft = Math.max(-28, Math.min(window.innerWidth - 22, initialLeft + dx));
        const newTop = Math.max(8, Math.min(window.innerHeight - 58, initialTop + dy));
        btn.style.left = newLeft + 'px';
        btn.style.top = newTop + 'px';
      }
    }

    function onPointerUp() {
      if (!isDraggingBugBtn) return;
      isDraggingBugBtn = false;

      btn.style.transition = 'left 0.3s cubic-bezier(0.25, 1, 0.5, 1), top 0.3s cubic-bezier(0.25, 1, 0.5, 1)';
      const rect = btn.getBoundingClientRect();

      // Only partially hide when explicitly dragged near the screen edge (within 30px)
      if (rect.left < 30) {
        btn.style.left = '-28px';
      } else if (rect.right > window.innerWidth - 30) {
        btn.style.left = (window.innerWidth - 22) + 'px';
      }
    }

    btn.addEventListener('touchstart', onPointerDown, { passive: true });
    window.addEventListener('touchmove', onPointerMove, { passive: false });
    window.addEventListener('touchend', onPointerUp);

    btn.addEventListener('mousedown', onPointerDown);
    window.addEventListener('mousemove', onPointerMove);
    window.addEventListener('mouseup', onPointerUp);

    btn.addEventListener('click', (e) => {
      if (hasMovedBugBtn) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      btn.style.pointerEvents = 'none';
      btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i>`;

      loadHtml2Canvas(() => {
        let targetEl = document.body;
        const activeTabEl = document.querySelector('.spa-tab-content.active');
        if (activeTabEl) {
          const iframe = activeTabEl.querySelector('iframe');
          if (iframe && iframe.contentDocument && iframe.contentDocument.body) {
            targetEl = iframe.contentDocument.body;
          } else {
            targetEl = activeTabEl;
          }
        }

        window.html2canvas(targetEl, {
          useCORS: true,
          allowTaint: true,
          logging: false,
          ignoreElements: (element) => {
            return element.id === 'pwa-bug-report-btn' || element.classList.contains('bug-modal-overlay');
          }
        }).then(canvas => {
          downscaleCanvas(canvas, 800, (dataUrl) => {
            btn.style.pointerEvents = 'auto';
            btn.innerHTML = `<i class="fas fa-bug"></i>`;
            showBugReportModal(dataUrl);
          });
        }).catch(err => {
          console.error('Screenshot failed:', err);
          btn.style.pointerEvents = 'auto';
          btn.innerHTML = `<i class="fas fa-bug"></i>`;
          alert('截圖失敗，您仍可提交問題描述。');
          showBugReportModal(null);
        });
      });
    });

    document.body.appendChild(btn);
  }

  function loadHtml2Canvas(callback) {
    if (window.html2canvas) {
      callback();
      return;
    }
    const s = document.createElement('script');
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js";
    s.onload = callback;
    document.head.appendChild(s);
  }

  function downscaleCanvas(canvas, maxWidth, callback) {
    const width = canvas.width;
    const height = canvas.height;
    if (width <= maxWidth) {
      callback(canvas.toDataURL('image/jpeg', 0.6));
      return;
    }
    const ratio = maxWidth / width;
    const newWidth = maxWidth;
    const newHeight = height * ratio;

    const resCanvas = document.createElement('canvas');
    resCanvas.width = newWidth;
    resCanvas.height = newHeight;
    const ctx = resCanvas.getContext('2d');
    ctx.drawImage(canvas, 0, 0, newWidth, newHeight);
    callback(resCanvas.toDataURL('image/jpeg', 0.6));
  }

  function showBugReportModal(screenshotDataUrl) {
    // Remove existing
    const existing = document.querySelector('.bug-modal-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.className = 'bug-modal-overlay';

    const card = document.createElement('div');
    card.className = 'bug-modal-card';

    // Get active URL
    let pageUrl = window.location.pathname + window.location.search;
    const activeTabEl = document.querySelector('.spa-tab-content.active');
    if (activeTabEl) {
      const iframe = activeTabEl.querySelector('iframe');
      if (iframe) {
        try {
          const loc = iframe.contentWindow.location;
          pageUrl = loc.pathname + loc.search;
        } catch (_) {
          pageUrl = activeTabEl.dataset.url || pageUrl;
        }
      } else {
        pageUrl = activeTabEl.dataset.url || pageUrl;
      }
    }

    let screenshotHtml = '';
    if (screenshotDataUrl) {
      screenshotHtml = `
        <div class="bug-screenshot-container">
          <img src="${screenshotDataUrl}" class="bug-screenshot-preview" alt="Screenshot Preview">
        </div>
      `;
    }

    card.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
        <div class="bug-modal-title" style="margin-bottom: 0;">
          <i class="fas fa-bug"></i> 回報 Beta 版問題
        </div>
        <button class="bug-btn-history" style="background: rgba(255,255,255,0.1); color: #a8d8a0; border: 1px solid rgba(255,255,255,0.2); padding: 6px 12px; border-radius: 12px; font-size: 0.8em; font-weight: bold; cursor: pointer; display: flex; align-items: center; gap: 6px;">
          <i class="fas fa-history"></i> 報告記錄
        </button>
      </div>
      <div style="font-size: 0.82em; color: var(--app-accent, #BFE340); font-weight: bold; margin-bottom: 12px; background: rgba(191,227,64,0.1); padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(191,227,64,0.2); display: flex; align-items: center; gap: 6px;">
        <i class="fas fa-coins"></i> 成功報告經審核屬實可增加 Elite Score！
      </div>
      <div style="font-size: 0.82em; color: #a8d8a0; margin-bottom: 12px;">
        目前頁面：<code style="font-family: monospace; background: rgba(0,0,0,0.3); padding: 2px 6px; border-radius: 4px;">${pageUrl}</code>
      </div>
      <div id="bug-report-form-body">
        ${screenshotHtml}
        <textarea class="bug-textarea" placeholder="請詳細描述您遇到的問題、操作步驟或錯誤說明..." required></textarea>
      </div>
      <div id="bug-report-history-body" style="display: none; max-height: 240px; overflow-y: auto; margin-bottom: 16px; padding-right: 4px;">
        <div style="text-align: center; color: rgba(255,255,255,0.5); font-size: 0.9em; padding: 20px 0;">載入記錄中...</div>
      </div>
      <div class="bug-buttons">
        <button class="bug-btn bug-btn-cancel">取消</button>
        <button class="bug-btn bug-btn-submit">提交問題</button>
      </div>
    `;

    overlay.appendChild(card);
    document.body.appendChild(overlay);

    const formBody = card.querySelector('#bug-report-form-body');
    const historyBody = card.querySelector('#bug-report-history-body');
    const historyBtn = card.querySelector('.bug-btn-history');
    let historyLoaded = false;

    historyBtn.onclick = async () => {
      if (historyBody.style.display === 'none') {
        formBody.style.display = 'none';
        historyBody.style.display = 'block';
        historyBtn.innerHTML = `<i class="fas fa-edit"></i> 返回表格`;

        if (!historyLoaded) {
          const token = localStorage.getItem('accessToken') || '';
          try {
            const res = await fetch('/api/user?action=my-bug-reports', {
              headers: token ? { 'Authorization': `Bearer ${token}` } : {}
            });
            const data = await res.json();
            const reports = data.reports || [];
            if (reports.length === 0) {
              historyBody.innerHTML = `<div style="text-align: center; color: rgba(255,255,255,0.5); font-size: 0.85em; padding: 20px 0;">尚無回報紀錄</div>`;
            } else {
              historyBody.innerHTML = reports.map(r => {
                let badge = '<span style="color:#f1c232; font-weight:bold;">⏳ 審核中</span>';
                if (r.status === 'valid' || r.status === 'approved' || r.status === 'resolved') {
                  badge = '<span style="color:#2ecc71; font-weight:bold;">✅ 屬實 (+20 P分)</span>';
                } else if (r.status === 'invalid' || r.status === 'rejected') {
                  badge = `<span style="color:#e74c3c; font-weight:bold;">❌ 不屬實${r.reject_reason ? ' (' + r.reject_reason + ')' : ''}</span>`;
                }
                const dateStr = new Date(r.created_at).toLocaleDateString('zh-HK');
                return `
                  <div style="background: rgba(0,0,0,0.25); border: 1px solid rgba(255,255,255,0.08); padding: 10px 12px; border-radius: 8px; margin-bottom: 8px; font-size: 0.85em;">
                    <div style="display: flex; justify-content: space-between; margin-bottom: 4px;">
                      <span style="opacity: 0.6; font-size: 0.8em;">${dateStr}</span>
                      ${badge}
                    </div>
                    <div style="color: #fff; line-height: 1.4;">${r.description || ''}</div>
                  </div>
                `;
              }).join('');
            }
            historyLoaded = true;
          } catch(e) {
            historyBody.innerHTML = `<div style="text-align: center; color: #e74c3c; font-size: 0.85em; padding: 20px 0;">載入歷史紀錄失敗</div>`;
          }
        }
      } else {
        formBody.style.display = 'block';
        historyBody.style.display = 'none';
        historyBtn.innerHTML = `<i class="fas fa-history"></i> 報告記錄`;
      }
    };

    const textarea = card.querySelector('.bug-textarea');
    textarea.focus();

    card.querySelector('.bug-btn-cancel').onclick = () => {
      overlay.remove();
    };

    card.querySelector('.bug-btn-submit').onclick = async () => {
      const desc = textarea.value.trim();
      if (!desc) {
        alert('請填寫問題說明！');
        return;
      }

      const submitBtn = card.querySelector('.bug-btn-submit');
      submitBtn.disabled = true;
      submitBtn.textContent = '提交中...';

      const token = localStorage.getItem('accessToken') || '';
      try {
        const response = await fetch('/api/user?action=submit-bug-report', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { 'Authorization': `Bearer ${token}` } : {})
          },
          body: JSON.stringify({
            action: 'submit-bug-report',
            description: desc,
            screenshot: screenshotDataUrl || null,
            page_url: pageUrl
          })
        });

        const data = await response.json();
        if (response.ok) {
          alert('問題回報成功！感謝您的反饋！');
          overlay.remove();
        } else {
          alert('提交失敗: ' + (data.message || '未知錯誤'));
          submitBtn.disabled = false;
          submitBtn.textContent = '提交問題';
        }
      } catch (err) {
        alert('提交出錯: ' + err.message);
        submitBtn.disabled = false;
        submitBtn.textContent = '提交問題';
      }
    };
  }

  // ── 推送通知權限申請 ────────────────────────────────────────────────────
  async function requestNotificationPermission() {
    if (!('Notification' in window)) return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;

    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      // Subscribe to server-side push now that permission is granted
      subscribeToPush();
    }
    return permission === 'granted';
  }

  // 顯示本地通知（報站用）
  function sendLocalNotification(title, body, tag) {
    if (Notification.permission !== 'granted') return;
    new Notification(title, {
      body,
      icon: '/images/icon-192.png',
      badge: '/images/icon-192.png',
      tag: tag || 'ctrc-stop',
    });
  }

  // ── 每日簽到提醒 ──────────────────────────────────────────────────────────
  // Schedules a daily check-in reminder notification using setTimeout.
  // The reminder fires once per day if the user hasn't checked in yet.
  // Reminders are ON by default; disabled only when the user explicitly turns
  // them off (checkinReminderDisabled==='1') or turns off all notifications
  // (pushNotificationsDisabled==='1').
  function scheduleDailyCheckinReminder() {
    if (!('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    if (localStorage.getItem('pushNotificationsDisabled') === '1') return;
    if (localStorage.getItem('checkinReminderDisabled') === '1') return;

    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);

    // Don't remind if already checked in today
    try {
      const checkins = JSON.parse(localStorage.getItem('dailyCheckins') || '{}');
      if (checkins[todayKey]) return;
    } catch (_) {}

    // Schedule reminder for 09:00 today; if already past, skip to tomorrow
    let target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0, 0);
    if (target <= now) {
      // Already past 9am — schedule for tomorrow
      target.setDate(target.getDate() + 1);
    }

    const delay = target.getTime() - now.getTime();
    setTimeout(() => {
      // Re-check: user may have changed settings between scheduling and firing
      const todayKeyNow = new Date().toISOString().slice(0, 10);
      try {
        const checkins = JSON.parse(localStorage.getItem('dailyCheckins') || '{}');
        if (checkins[todayKeyNow]) return; // already done
      } catch (_) {}
      if (localStorage.getItem('pushNotificationsDisabled') === '1') return;
      if (localStorage.getItem('checkinReminderDisabled') === '1') return;
      sendLocalNotification(
        '🗓️ 別忘了今日簽到！',
        '連續簽到可解鎖豐厚 XP 及里程幣獎勵，快來打卡吧！',
        'ctrc-checkin-reminder'
      );
      // Re-schedule for tomorrow
      scheduleDailyCheckinReminder();
    }, delay);
  }

  async function maybeShowDailyCheckinPrompt() {
    if (!isStandalone || !localStorage.getItem('accessToken')) return;

    const today = new Date().toISOString().slice(0, 10);
    const promptKey = 'dailyCheckinPromptDate';
    if (localStorage.getItem(promptKey) === today || document.getElementById('daily-checkin-prompt')) return;

    const token = localStorage.getItem('accessToken');
    localStorage.setItem(promptKey, today);
    let progress;
    try {
      const response = await fetch('/api/getHistory', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      if (!response.ok) {
        localStorage.removeItem(promptKey);
        return;
      }
      progress = await response.json();
    } catch (error) {
      localStorage.removeItem(promptKey);
      console.warn('[Checkin] Unable to verify today\'s status:', error);
      return;
    }

    const checkins = Array.isArray(progress.checkins) ? progress.checkins : [];
    const alreadyCheckedIn = checkins.some((item) => String(item.checkin_date || '').slice(0, 10) === today);
    if (alreadyCheckedIn) {
      localStorage.setItem(promptKey, today);
      return;
    }

    localStorage.setItem(promptKey, today);
    const overlay = document.createElement('div');
    overlay.id = 'daily-checkin-prompt';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'daily-checkin-title');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(5,12,8,.78);backdrop-filter:blur(10px);';

    const panel = document.createElement('section');
    panel.style.cssText = 'width:min(100%,380px);padding:28px;border-radius:22px;border:1px solid rgba(191,227,64,.35);background:#14241a;color:#f5f7f2;box-shadow:0 18px 60px rgba(0,0,0,.4);text-align:center;font-family:inherit;';
    panel.innerHTML = '<p style="margin:0 0 8px;color:#bfe340;font-size:12px;font-weight:800;letter-spacing:.12em;">每日獎勵</p><h2 id="daily-checkin-title" style="margin:0 0 10px;font-size:24px;line-height:1.35;">今日簽到</h2><p id="daily-checkin-message" style="margin:0 0 22px;color:rgba(245,247,242,.75);line-height:1.6;">完成簽到即可領取今日 XP 與里程幣獎勵。</p><button id="daily-checkin-claim" type="button" style="width:100%;min-height:48px;border:0;border-radius:13px;background:#bfe340;color:#14241a;font-size:16px;font-weight:800;cursor:pointer;">簽到並領取獎勵</button><button id="daily-checkin-dismiss" type="button" style="margin-top:10px;width:100%;min-height:44px;border:1px solid rgba(245,247,242,.2);border-radius:13px;background:transparent;color:#f5f7f2;font-size:14px;cursor:pointer;">稍後再說</button>';
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    const claimButton = panel.querySelector('#daily-checkin-claim');
    const dismissButton = panel.querySelector('#daily-checkin-dismiss');
    const message = panel.querySelector('#daily-checkin-message');
    dismissButton.addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) overlay.remove();
    });
    let checkinCompleted = false;
    claimButton.focus();
    claimButton.addEventListener('click', async () => {
      if (checkinCompleted) {
        overlay.remove();
        return;
      }
      claimButton.disabled = true;
      claimButton.textContent = '簽到處理中…';
      try {
        const response = await fetch('/api/getHistory?action=checkin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ checkin_date: today }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || '簽到失敗');

        const xp = Number(result.xp_earned || 0);
        const coins = Number(result.coins_earned || 0);
        const localCheckins = JSON.parse(localStorage.getItem('dailyCheckins') || '{}');
        localCheckins[today] = new Date().toISOString();
        localStorage.setItem('dailyCheckins', JSON.stringify(localCheckins));
        if (result.gameProfile) localStorage.setItem('gameProfile', JSON.stringify(result.gameProfile));
        message.textContent = `簽到成功，獲得 ${xp} XP 及 ${coins} 里程幣。`;
        checkinCompleted = true;
        claimButton.textContent = '完成';
        claimButton.disabled = false;
        dismissButton.style.display = 'none';
        if (typeof window.broadcastMileageUpdate === 'function') window.broadcastMileageUpdate({ source: 'daily_checkin' });
      } catch (error) {
        claimButton.disabled = false;
        claimButton.textContent = '重試簽到';
        message.textContent = error.message || '簽到失敗，請稍後重試。';
      }
    });
  }

  // Kick off reminder scheduling and push subscription when the page loads.
  // Notifications are ON by default: automatically request permission if not
  // yet asked, and subscribe to push unless the user has opted out.
  window.addEventListener('load', () => {
    maybeShowDailyCheckinPrompt();

    // One-time migration: re-enable push notifications for all existing users.
    // Any previous opt-out (pushNotificationsDisabled='1') is cleared so that
    // every user starts fresh with notifications enabled by default.
    // The 'notifReset_v1' key can be removed from this migration block after
    // most active users have visited once (e.g. after ~6 months).
    if (!localStorage.getItem('notifReset_v1')) {
      localStorage.removeItem('pushNotificationsDisabled');
      localStorage.setItem('notifReset_v1', '1');
    }

    if (localStorage.getItem('pushNotificationsDisabled') === '1') return;
    if (!('Notification' in window)) return;

    if (Notification.permission === 'granted') {
      subscribeToPush();
      scheduleDailyCheckinReminder();
      checkHkoWeatherWarnings();
    } else if (Notification.permission !== 'denied') {
      // Auto-request permission on first visit (default ON behavior)
      requestNotificationPermission().then((granted) => {
        if (granted) {
          scheduleDailyCheckinReminder();
          checkHkoWeatherWarnings();
        }
      });
    }
  });

  // ── Web Push 訂閱 ─────────────────────────────────────────────────────────
  // Subscribes the current device to server-side Web Push notifications
  // using the VAPID public key. The subscription is sent to /api/push
  // so the server can send push notifications even when the app is closed.

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
  }

  async function subscribeToPush() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    if (Notification.permission !== 'granted') return;

    try {
      // Fetch the server-side VAPID public key
      const keyRes = await fetch('/api/push');
      if (!keyRes.ok) return;
      const { publicKey } = await keyRes.json();
      if (!publicKey) return;

      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }

      const token = localStorage.getItem('accessToken') || '';
      await fetch('/api/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ action: 'subscribe', subscription: sub.toJSON() }),
      });
    } catch (err) {
      console.warn('Push subscription failed:', err);
    }
  }

  // ── Web Push 退訂 ─────────────────────────────────────────────────────────
  // Unsubscribes the current device from server-side Web Push notifications
  // and removes the stored subscription from the server.
  async function unsubscribeFromPush() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe();
        const token = localStorage.getItem('accessToken') || '';
        await fetch('/api/push', {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ endpoint }),
        });
      }
    } catch (err) {
      console.warn('Push unsubscribe failed:', err);
    }
  }

  // ── 階段性位置權限詢問 ────────────────────────────────────────────────────
  /**
   * 詢問位置權限。如果本會話（Session）已同意過，則直接執行回調。
   * @param {Function} onAllowed 同意後執行的函數
   * @param {Function} onDenied 拒絕或關閉後執行的函數
   */
  window.confirmLocationPermission = function(onAllowed, onDenied) {
    if (sessionStorage.getItem('locationApproved') === '1') {
      if (onAllowed) onAllowed();
      return;
    }

    const modal = document.createElement('div');
    modal.id = 'location-confirm-modal';
    modal.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;padding:2em;backdrop-filter:blur(5px);';

    const inner = document.createElement('div');
    inner.style.cssText = 'background:var(--app-bg-card, #1e3820);border:1px solid var(--app-border, #2d4d2d);border-radius:18px;padding:1.8em;max-width:320px;text-align:center;color:var(--app-text-primary, #e8f5e9);box-shadow:0 10px 30px rgba(0,0,0,0.5);';

    inner.innerHTML = `
      <div style="font-size:3em;margin-bottom:0.3em;">📍</div>
      <h3 style="margin-bottom:0.6em;color:var(--app-accent, #6dba65);">允許使用位置</h3>
      <p style="font-size:0.9em;opacity:0.85;line-height:1.5;margin-bottom:1.5em;">為了提供精確的天氣資訊、導航以及記錄你的騎行軌跡，我們需要獲取你的即時位置。</p>
      <div style="display:flex;gap:0.8em;">
        <button id="loc-btn-no" style="flex:1;background:rgba(255,255,255,0.1);color:var(--app-text-secondary, #a8d8a0);border:none;padding:0.8em;border-radius:10px;font-weight:bold;cursor:pointer;">暫不允許</button>
        <button id="loc-btn-yes" style="flex:1;background:var(--app-accent, #6dba65);color:#121f14;border:none;padding:0.8em;border-radius:10px;font-weight:bold;cursor:pointer;">好，沒問題</button>
      </div>
    `;

    modal.appendChild(inner);
    document.body.appendChild(modal);

    const cleanup = () => {
      if (document.body.contains(modal)) {
        document.body.removeChild(modal);
      }
    };

    document.getElementById('loc-btn-yes').onclick = () => {
      sessionStorage.setItem('locationApproved', '1');
      cleanup();
      if (onAllowed) onAllowed();
    };

    document.getElementById('loc-btn-no').onclick = () => {
      cleanup();
      if (onDenied) onDenied();
    };
  };

  // ── 天文台警告與安全提醒通知 ──────────────────────────────────────────────
  async function checkHkoWeatherWarnings() {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (localStorage.getItem('pushNotificationsDisabled') === '1') return;

    try {
      let resp = await fetch('/api/_weather/warnsum').catch(() => null);
      if (!resp || !resp.ok) {
        resp = await fetch('https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=tc').catch(() => null);
      }
      if (!resp || !resp.ok) return;

      const data = await resp.json();
      const currentMap = {}; // categoryKey -> levelName

      if (data && typeof data === 'object') {
        Object.entries(data).forEach(([key, w]) => {
          if (!w || !w.name) return;
          const name = String(w.name || '').trim();
          const code = String(key || w.code || '').toUpperCase();

          let cat = 'OTHER';
          if (code.includes('TYPH') || name.includes('熱帶氣旋') || name.includes('風球') || name.includes('颱風')) {
            cat = 'TYPHOON';
          } else if (code.includes('RAIN') || name.includes('暴雨') || name.includes('大雨')) {
            cat = 'RAIN';
          } else if (code.includes('TS') || name.includes('雷暴')) {
            cat = 'THUNDERSTORM';
          } else if (code.includes('HOT') || name.includes('酷熱')) {
            cat = 'VERY_HOT';
          } else if (code.includes('COLD') || name.includes('寒冷')) {
            cat = 'COLD';
          } else if (code.includes('FIRE') || name.includes('火危')) {
            cat = 'FIRE';
          } else if (code.includes('WIND') || name.includes('季候風')) {
            cat = 'MONSOON';
          }

          currentMap[cat] = name;
        });
      }

      let lastMap = {};
      try {
        const stored = localStorage.getItem('hko_active_warnings_state');
        if (stored) lastMap = JSON.parse(stored);
      } catch (_) {}

      // Compare currentMap with lastMap
      const categories = new Set([...Object.keys(currentMap), ...Object.keys(lastMap)]);

      categories.forEach(cat => {
        const currentLevel = currentMap[cat];
        const lastLevel = lastMap[cat];

        if (currentLevel && !lastLevel) {
          // 1. Newly issued
          let title = `⚠️ 天文台發出【${currentLevel}】`;
          let body = `安全提醒：${currentLevel}生效中，請注意騎行安全。`;
          if (cat === 'TYPHOON') {
            body += `\n🚨 颱風信號生效：將軍澳跨灣大橋單車徑可能實施封路措施，請留意最新路況。`;
          } else if (cat === 'RAIN') {
            body = `暴雨警告生效：請盡量避免戶外騎行，路面濕滑滑倒風險極高！`;
          } else if (cat === 'THUNDERSTORM') {
            body = `雷暴警告生效：切勿在空曠地方停留，請盡快前往安全室內暫避！`;
          }
          sendLocalNotification(title, body, `hko-warn-${cat}`);
        } else if (currentLevel && lastLevel && currentLevel !== lastLevel) {
          // 2. Level upgraded/downgraded
          let title = `🔄 天文台警告變更：【${currentLevel}】`;
          let body = `氣象警告等級已有變更（由「${lastLevel}」調整為「${currentLevel}」）。請評估路況並注意個人安全。`;
          if (cat === 'TYPHOON') {
            body += `\n🚨 將軍澳跨灣大橋單車徑封路措施可能隨時調整，請關注交通消息。`;
          }
          sendLocalNotification(title, body, `hko-warn-${cat}`);
        } else if (!currentLevel && lastLevel) {
          // 3. Cancelled/cleared
          let title = `✅ 天文台【${lastLevel}】已解除`;
          let body = `好消息：先前發出的${lastLevel}已告解除。請繼續留意天氣狀況，祝您騎行愉快！`;
          sendLocalNotification(title, body, `hko-warn-${cat}`);
        }
      });

      localStorage.setItem('hko_active_warnings_state', JSON.stringify(currentMap));
    } catch (e) {
      console.warn('[PWA] Failed to check HKO weather warnings:', e);
    }
  }

  // ── 公開 API ─────────────────────────────────────────────────────────────
  window.CTRCHK_PWA = {
    isStandalone,
    requestNotificationPermission,
    sendLocalNotification,
    scheduleDailyCheckinReminder,
    checkHkoWeatherWarnings,
    subscribeToPush,
    unsubscribeFromPush,
    // Manually enable/disable Liquid Glass (for settings UI)
    enableLiquidGlass() {
      document.body.classList.add('liquid-glass');
      localStorage.setItem('liquid-glass-enabled', '1');
    },
    disableLiquidGlass() {
      document.body.classList.remove('liquid-glass');
      localStorage.removeItem('liquid-glass-enabled');
    },
    get isLiquidGlass() {
      return document.body.classList.contains('liquid-glass');
    },
  };
})();
