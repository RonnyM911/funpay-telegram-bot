(() => {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    try { tg.ready(); tg.expand(); } catch (_) {}
  }

  function getInitData() {
    if (tg && tg.initData) {
      try { sessionStorage.setItem("fp_init_data", tg.initData); } catch (_) {}
      return tg.initData;
    }
    try {
      const hashParams = new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
      const fromHash = hashParams.get("tgWebAppData") || "";
      if (fromHash) {
        sessionStorage.setItem("fp_init_data", fromHash);
        return fromHash;
      }
      const searchParams = new URLSearchParams(window.location.search || "");
      const fromQuery = searchParams.get("tgWebAppData") || "";
      if (fromQuery) {
        sessionStorage.setItem("fp_init_data", fromQuery);
        return fromQuery;
      }
      return sessionStorage.getItem("fp_init_data") || "";
    } catch (_) {
      return "";
    }
  }

  const state = {
    tab: "chats",
    subView: null, // { type: 'chat'|'order'|'lot'|'ticket'|'more_sub', ... }
    bootstrap: null,
    chats: [],
    chatFilter: "all",
    chatQuery: "",
    activeChatId: null,
    activeChatName: "",
    activeChatAvatar: "",
    activeChatOnline: false,
    activeChatOnlineStatus: "",
    topAvatarSig: "",
    activeChatMsgs: [],
    activeChatSig: "",
    activeChatLoaded: false,
    activeChatLoadError: "",
    activeChatNote: null,
    frontendRev: "",
    pendingReloadRev: "",
    lastBootId: "",
    botOffline: false,
    bootFailed: false,
    pulseFailCount: 0,
    savedTopSub: "",
    analysis: null,
    analysisFilter: "all",
    analysisScroll: 0,
    pendingImages: [], // прикреплённые фото текущего чата: { id, file, url, status, ... }
    justSent: [],      // свои тексты, отправленные только что (пока их нет в истории FunPay)
    ordersType: "sales",
    ordersState: "",
    ordersQuery: "",
    ordersList: [],
    lotsData: { lots: [], nodes: [], raise_due_count: 0, raise_next_ts: 0 },
    lotsMode: "funpay",
    lotsState: "all",
    lotsNode: "",
    lotsQuery: "",
    lotsSelected: new Set(),
    blruState: null,
    blruFilter: "ready",
    blruLevelFilter: "all",
    blruQuery: "",
    blruAdvOpen: false,
    tickets: [],
    profile: null,
    statsHistory: null,
    statsDay: "",
    statsChartRange: "14d",
    statsTopRange: "all",
    statsDayCache: {},
    statsDayLoading: "",
    finance: null,
    botStatus: null,
    moreSub: "overview",
    pollTimer: null,
    liveRun: null,
    restoreScroll: null, // прокрутка, которую нужно вернуть списку после «назад»
    listScroll: 0,       // где был прокручен список, когда с него ушли в чат / заказ
    blruSig: "",
    shellSig: "",
    orderSig: "",
    lastRevs: null,
  };

  // Реальное время: push-пульс (/api/live/pulse раз в 2 с из RAM) мгновенно триггерит
  // обновление открытого экрана при любом событии бота, плюс частый фоновый fallback.
  const LIVE = {
    pulse: 3500,     // ревизии событий из RAM (0 запросов в FunPay)
    chat: 4000,      // открытый чат (отправка обновляет сразу из ответа POST)
    chats: 5000,     // список чатов
    blru: 4000,      // очередь автовыставления BlRu
    orders: 7000,    // заказы
    order: 7000,     // карточка заказа
    lots: 15000,     // лоты
    tickets: 10000,  // список заявок
    ticket: 4000,    // переписка тикета
    stats: 10000,    // профиль / финансы / отзывы (событийно через pulse + быстрый 10с fallback из RAM)
    bot: 3000,       // статус и логи бота
    analysis: 15000, // анализ проблемных чатов
  };

  function updateBlruBadge(data) {
    const el = $("badge-blru");
    if (!el) return;
    const cnt = data && data.counts ? Number(data.counts.eligible_ready ?? data.counts.ready ?? 0) : 0;
    if (cnt > 0) {
      el.textContent = cnt > 99 ? "99+" : String(cnt);
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  }

  // Мобильная клавиатура прячет нижнюю панель, чтобы не перекрывать поля; колесо мыши скроллит .pills
  document.addEventListener("focusin", (e) => {
    const t = e.target;
    if (!t || !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (t.type === "checkbox" || t.type === "color" || t.type === "file") return;
    if (t.id !== "chat-input" && window.innerWidth <= 640) document.body.classList.add("kb-open");
  });
  document.addEventListener("focusout", () => {
    setTimeout(() => {
      const a = document.activeElement;
      if (!a || !/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.type === "checkbox") {
        document.body.classList.remove("kb-open");
      }
    }, 80);
  });
  document.addEventListener("wheel", (e) => {
    const pills = e.target && e.target.closest ? e.target.closest(".pills") : null;
    if (!pills || pills.classList.contains("pills-wrap")) return;
    if (pills.scrollWidth > pills.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      pills.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });

  const UI_PREFS_KEY = "fp_ui_prefs_v1";
  const DEFAULT_UI_PREFS = {
    theme: "midnight",
    accent: "#3b82f6",
    wallpaper: "glow",
    radius: 16,
    fontSize: 14.5,
    compact: false,
    highContrast: true,
    showAvatars: true,
  };
  const THEME_PRESETS = [
    { id: "midnight", name: "Полуночный", tag: "Тёмная • синий", bg2: "#080d14", bg: "#151f2e", inBg: "#1c293c", dot: "#3b82f6", bar: "#0f1722", light: false },
    { id: "amoled", name: "AMOLED Чёрная", tag: "OLED • неон", bg2: "#000000", bg: "#0e1117", inBg: "#141a24", dot: "#38bdf8", bar: "#07090e", light: false },
    { id: "graphite", name: "Тёплый графит", tag: "Тёмная • янтарь", bg2: "#11100f", bg: "#1c1a17", inBg: "#26231e", dot: "#f59e0b", bar: "#181613", light: false },
    { id: "emerald", name: "Изумрудный лес", tag: "Тёмная • мята", bg2: "#06100c", bg: "#0d1f19", inBg: "#122921", dot: "#10b981", bar: "#091813", light: false },
    { id: "amethyst", name: "Аметист", tag: "Тёмная • неон", bg2: "#0c0716", bg: "#171029", inBg: "#21173b", dot: "#a855f7", bar: "#120c21", light: false },
    { id: "crimson", name: "Рубин", tag: "Тёмная • кармин", bg2: "#11070b", bg: "#1f0f15", inBg: "#2a141c", dot: "#f43f5e", bar: "#1a0c11", light: false },
    { id: "cyber", name: "Ночной Токио", tag: "Кибер • бирюза", bg2: "#060918", bg: "#0e1530", inBg: "#152047", dot: "#06b6d4", bar: "#0b1127", light: false },
    { id: "tgdark", name: "Синий Telegram", tag: "Классика TG", bg2: "#0e1621", bg: "#17212b", inBg: "#1f2d3d", dot: "#52a3f5", bar: "#17212b", light: false },
    { id: "light", name: "Кристальная", tag: "Светлая • чёткая", bg2: "#e7edf5", bg: "#ffffff", inBg: "#ffffff", dot: "#2563eb", bar: "#ffffff", light: true },
    { id: "warm", name: "Тёплая бумага", tag: "Сепия • мягкая", bg2: "#efe6d8", bg: "#fcf8f1", inBg: "#fffcf7", dot: "#d97706", bar: "#fcf8f1", light: true },
    { id: "lavender", name: "Лаванда", tag: "Светлая • нежная", bg2: "#ebe7f8", bg: "#ffffff", inBg: "#ffffff", dot: "#7c3aed", bar: "#ffffff", light: true },
    { id: "telegram", name: "Авто (Telegram)", tag: "Как в клиенте", bg2: "#17212b", bg: "#22303f", inBg: "#28384a", dot: "#60a5fa", bar: "#17212b", light: false },
  ];
  const ACCENT_PRESETS = [
    { id: "#3b82f6", name: "Синий" },
    { id: "#0ea5e9", name: "Голубой" },
    { id: "#8b5cf6", name: "Фиолетовый" },
    { id: "#d946ef", name: "Маджента" },
    { id: "#f43f5e", name: "Малина" },
    { id: "#f97316", name: "Оранжевый" },
    { id: "#f59e0b", name: "Янтарь" },
    { id: "#10b981", name: "Изумруд" },
    { id: "#14b8a6", name: "Бирюза" },
    { id: "#64748b", name: "Графит" },
  ];

  function loadUiPrefs() {
    try {
      const raw = localStorage.getItem(UI_PREFS_KEY);
      return raw ? { ...DEFAULT_UI_PREFS, ...JSON.parse(raw) } : { ...DEFAULT_UI_PREFS };
    } catch (_) {
      return { ...DEFAULT_UI_PREFS };
    }
  }
  function saveUiPrefs(prefs) {
    try { localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs)); } catch (_) {}
  }
  function hexToRgba(hex, alpha) {
    const m = String(hex || "").replace("#", "").match(/^([0-9a-f]{6})$/i);
    if (!m) return `rgba(59, 130, 246, ${alpha})`;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  function shadeHex(hex, delta) {
    const m = String(hex || "").replace("#", "").match(/^([0-9a-f]{6})$/i);
    if (!m) return "#2563eb";
    const n = parseInt(m[1], 16);
    const clamp = (v) => Math.max(0, Math.min(255, v));
    const r = clamp(((n >> 16) & 255) + delta);
    const g = clamp(((n >> 8) & 255) + delta);
    const b = clamp((n & 255) + delta);
    return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  function contrastForHex(hex) {
    const m = String(hex || "").replace("#", "").match(/^([0-9a-f]{6})$/i);
    if (!m) return { text: "#ffffff", meta: "rgba(255, 255, 255, 0.78)" };
    const n = parseInt(m[1], 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    const yiq = (r * 299 + g * 587 + b * 114) / 1000;
    return yiq >= 166
      ? { text: "#0f172a", meta: "rgba(15, 23, 42, 0.68)" }
      : { text: "#ffffff", meta: "rgba(255, 255, 255, 0.78)" };
  }
  function applyUiPrefs(prefs = loadUiPrefs()) {
    const root = document.documentElement;
    const body = document.body;
    root.dataset.theme = prefs.theme || "midnight";
    root.dataset.hc = prefs.highContrast ? "1" : "0";
    const preset = THEME_PRESETS.find((t) => t.id === root.dataset.theme);
    const isTgLight = root.dataset.theme === "telegram" && tg && tg.colorScheme === "light";
    root.dataset.light = (preset?.light || isTgLight) ? "1" : "0";
    const accent = /^#[0-9a-f]{6}$/i.test(prefs.accent || "") ? prefs.accent : "#3b82f6";
    const cInfo = contrastForHex(accent);
    root.style.setProperty("--accent", accent);
    root.style.setProperty("--accent-2", shadeHex(accent, -28));
    root.style.setProperty("--accent-soft", hexToRgba(accent, 0.18));
    root.style.setProperty("--accent-text", cInfo.text);
    root.style.setProperty("--bubble-out-text", cInfo.text);
    root.style.setProperty("--bubble-meta-out", cInfo.meta);
    root.style.setProperty("--bubble-radius", `${Number(prefs.radius) || 16}px`);
    root.style.setProperty("--card-radius", `${Math.min(18, Math.max(10, (Number(prefs.radius) || 16) - 1))}px`);
    root.style.setProperty("--msg-font-size", `${Number(prefs.fontSize) || 14.5}px`);
    body.dataset.wallpaper = prefs.wallpaper || "glow";
    body.classList.toggle("compact", Boolean(prefs.compact));
    body.classList.toggle("no-avatars", prefs.showAvatars === false);

    try {
      if (tg && preset && root.dataset.theme !== "telegram") {
        if (typeof tg.setHeaderColor === "function") tg.setHeaderColor(preset.bar);
        if (typeof tg.setBackgroundColor === "function") tg.setBackgroundColor(preset.bg2);
      }
    } catch (_) {}
    return prefs;
  }
  applyUiPrefs();

  const CACHE_PREFIX = "fp_cache_v2:";
  const memCache = new Map();
  function getCached(key) {
    if (memCache.has(key)) return memCache.get(key);
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      memCache.set(key, parsed);
      return parsed;
    } catch (_) {
      return null;
    }
  }
  function setCached(key, val) {
    memCache.set(key, val);
    try {
      localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(val));
    } catch (_) {}
  }
  function invalidateCachePrefix(prefix) {
    for (const k of Array.from(memCache.keys())) {
      if (k.startsWith(prefix)) memCache.delete(k);
    }
    try {
      const fullPref = CACHE_PREFIX + prefix;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(fullPref)) localStorage.removeItem(k);
      }
    } catch (_) {}
  }

  const $ = (id) => document.getElementById(id);
  const view = $("view");
  const topTitle = $("topbar-title");
  const topSub = $("topbar-sub");
  const topAvatar = $("topbar-avatar");
  const topActions = $("topbar-actions");
  const btnBack = $("btn-back");
  const tabbar = $("tabbar");

  // Единая нормализация и токен-поиск (без учёта #, ё/е, с поддержкой раскладки EN<->RU и нескольких слов)
  const _EN_KB = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
  const _RU_KB = "йцукенгшщзхъфывапролджэячсмитьбюё";
  const _EN_TO_RU = Object.fromEntries([..._EN_KB].map((c, i) => [c, _RU_KB[i]]));
  const _RU_TO_EN = Object.fromEntries([..._RU_KB].map((c, i) => [c, _EN_KB[i]]));
  function searchNorm(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/ё/g, "е");
  }
  function swapKbLayout(tok) {
    const low = searchNorm(tok);
    if (/[а-я]/.test(low)) return [...low].map((ch) => _RU_TO_EN[ch] || ch).join("");
    if (/[a-z]/.test(low)) return [...low].map((ch) => _EN_TO_RU[ch] || ch).join("");
    return low;
  }
  function searchTokens(query) {
    return searchNorm(query).split(/[\s,]+/).map((p) => p.replace(/^#+/, "").trim()).filter(Boolean);
  }
  function searchMatch(haystack, query) {
    const toks = searchTokens(query);
    if (!toks.length) return true;
    const hay = searchNorm(haystack);
    return toks.every((tok) => {
      if (hay.includes(tok)) return true;
      const sw = swapKbLayout(tok);
      return sw.length >= 2 && sw !== tok && hay.includes(sw);
    });
  }
  function searchBoxHtml(id, placeholder, value) {
    return `
      <div class="search-wrap">
        <input id="${id}" class="search-input" type="search" enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="${esc(placeholder)}" value="${esc(value || "")}" />
        <button id="${id}-clear" class="search-clear ${value ? "" : "hidden"}" type="button" title="Очистить поиск">✕</button>
      </div>`;
  }
  function bindSearchBox(id, setVal, onInstant, onRemote = null, delayMs = 280) {
    const inp = $(id);
    const clr = $(`${id}-clear`);
    if (!inp) return;
    let deb = null;
    const syncClear = (v) => { if (clr) clr.classList.toggle("hidden", !v); };
    inp.oninput = (e) => {
      const val = e.target.value;
      setVal(val);
      syncClear(val);
      if (onInstant) onInstant();
      if (onRemote) {
        clearTimeout(deb);
        if (!val.trim()) onRemote();
        else deb = setTimeout(() => onRemote(), delayMs);
      }
    };
    inp.onsearch = () => {
      if (!inp.value && onRemote) {
        clearTimeout(deb);
        setVal("");
        syncClear("");
        if (onInstant) onInstant();
        onRemote();
      }
    };
    inp.onkeydown = (e) => {
      if (e.key === "Enter" && onRemote) {
        clearTimeout(deb);
        onRemote();
      } else if (e.key === "Escape" && inp.value) {
        e.preventDefault();
        if (clr) clr.click();
      }
    };
    if (clr) {
      clr.onclick = () => {
        haptic("light");
        clearTimeout(deb);
        setVal("");
        inp.value = "";
        syncClear("");
        if (onInstant) onInstant();
        if (onRemote) onRemote();
        inp.focus();
      };
    }
  }

  const SVG_ICONS = {
    refresh: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
    attach: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
    bolt: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`,
    send: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
    dots: `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`,
    key: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>`,
    plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
    trash: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
    eye: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
    edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>`,
    external: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
    settings: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  };

  async function withBtnBusy(btn, busyLabel, fn) {
    if (!btn || btn.disabled) return;
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    if (busyLabel) btn.textContent = busyLabel;
    try {
      return await fn();
    } finally {
      if (btn && document.contains(btn)) {
        btn.disabled = false;
        btn.innerHTML = prevHtml;
      }
    }
  }
  function openExternalUrl(url) {
    if (!url) return;
    try {
      if (tg && typeof tg.openLink === "function") tg.openLink(url);
      else window.open(url, "_blank", "noopener");
    } catch (_) {
      window.open(url, "_blank", "noopener");
    }
  }

  function haptic(kind = "light") {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (kind === "ok" || kind === "err") tg.HapticFeedback.notificationOccurred(kind === "ok" ? "success" : "error");
      else tg.HapticFeedback.impactOccurred(kind);
    } catch (_) {}
  }

  let toastTimer = null;
  function toast(msg, ms = 2400) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function copyText(txt, label = "Скопировано", btnEl = null) {
    const val = String(txt || "");
    if (!val) return;
    const markBtn = () => {
      if (!btnEl || !document.contains(btnEl)) return;
      const old = btnEl.textContent;
      btnEl.classList.add("copied");
      btnEl.textContent = "✓";
      setTimeout(() => {
        if (document.contains(btnEl)) {
          btnEl.classList.remove("copied");
          btnEl.textContent = old;
        }
      }, 1200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(val).then(() => { haptic("ok"); markBtn(); toast(`📋 ${label}`); }).catch(() => fallbackCopy(val, label, markBtn));
    } else {
      fallbackCopy(val, label, markBtn);
    }
  }
  function fallbackCopy(val, label, onDone = null) {
    const ta = document.createElement("textarea");
    ta.value = val;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); haptic("ok"); if (onDone) onDone(); toast(`📋 ${label}`); } catch (_) {}
    ta.remove();
  }

  let revCheckBusy = false;
  function maybePerformPendingReload() {
    const rev = state.pendingReloadRev;
    if (!rev) return;
    if (typingGuard() || (typeof orderDraftGuard === "function" && orderDraftGuard())) return;
    try {
      if (sessionStorage.getItem("fp_reload_attempted_rev") === rev) {
        state.pendingReloadRev = "";
        return;
      }
      sessionStorage.setItem("fp_reload_attempted_rev", rev);
    } catch (_) {}
    state.pendingReloadRev = "";
    invalidateCachePrefix("");
    toast("🔄 Обновляю Mini App...", 1500);
    setTimeout(() => {
      try {
        const u = new URL(window.location.href);
        u.searchParams.set("_rv", rev);
        window.location.replace(u.toString());
      } catch (_) {
        window.location.reload();
      }
    }, 250);
  }
  function checkFrontendRev(rev) {
    const r = String(rev || "").trim();
    if (!r) return;
    if (!state.frontendRev) {
      state.frontendRev = r;
      return;
    }
    if (r === state.frontendRev || state.pendingReloadRev === r || revCheckBusy) return;
    revCheckBusy = true;
    fetch("/miniapp-version", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((j) => {
        const confirmed = String((j && j.rev) || "").trim();
        if (confirmed && confirmed !== state.frontendRev) {
          state.pendingReloadRev = confirmed;
          maybePerformPendingReload();
        }
      })
      .catch(() => {})
      .finally(() => { revCheckBusy = false; });
  }

  async function api(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const isIdempotent = method === "GET" || method === "HEAD";
    const maxAttempts = isIdempotent ? 2 : 1;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Для фоновых опросов ставим таймаут: зависший запрос не должен останавливать живое обновление
      const ctrl = opts.timeout ? new AbortController() : null;
      const killer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeout) : null;
      try {
        const headers = {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": getInitData(),
          ...(opts.headers || {}),
        };
        const res = await fetch(path, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          cache: "no-store",
          signal: ctrl ? ctrl.signal : undefined,
        });
        checkFrontendRev(res.headers && res.headers.get ? res.headers.get("x-miniapp-rev") : "");
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch (_) {
          const err = new Error(`HTTP ${res.status}`);
          if (res.status >= 500 && attempt < maxAttempts) { lastErr = err; await new Promise((r) => setTimeout(r, 400)); continue; }
          throw err;
        }
        if (!res.ok || !json.ok) {
          const err = new Error(json.error || `Ошибка HTTP ${res.status}`);
          err.data = json;
          if ((json.retryable || res.status >= 502) && attempt < maxAttempts) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, 450));
            continue;
          }
          throw err;
        }
        return json.data;
      } catch (e) {
        lastErr = e;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        throw e;
      } finally {
        if (killer) clearTimeout(killer);
      }
    }
    throw lastErr || new Error("Ошибка сети");
  }

  // Читает картинку и сжимает до maxDim по большей стороне. JPEG — маленький (для отправки),
  // PNG — без потерь (запасной вариант, если FunPay не примет JPEG).
  function compressImageToBase64(file, maxDim = 1600, quality = 0.82, fmt = "jpeg") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Файл не является изображением"));
        img.onload = () => {
          try {
            let { width, height } = img;
            if (!width || !height) throw new Error("Пустое изображение");
            if (width > maxDim || height > maxDim) {
              const k = Math.min(maxDim / width, maxDim / height);
              width = Math.max(1, Math.round(width * k));
              height = Math.max(1, Math.round(height * k));
            }
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext("2d");
            const png = fmt === "png";
            if (!png) {
              ctx.fillStyle = "#ffffff"; // JPEG не хранит прозрачность — подкладываем белый фон
              ctx.fillRect(0, 0, width, height);
            }
            ctx.drawImage(img, 0, 0, width, height);
            const dataUrl = canvas.toDataURL(png ? "image/png" : "image/jpeg", quality);
            if (!dataUrl || dataUrl.length < 60) throw new Error("Не удалось обработать изображение");
            resolve({
              base64: dataUrl.split(",")[1],
              filename: (file.name || "photo").replace(/\.[^.]+$/, "") + (png ? ".png" : ".jpg"),
              mime: png ? "image/png" : "image/jpeg",
            });
          } catch (e) { reject(e instanceof Error ? e : new Error(String(e))); }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // Modal helpers
  function openModal(title, bodyHtml, onMount) {
    const sheet = $("modal-sheet");
    sheet.innerHTML = `<div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" id="modal-x">✕</button></div><div id="modal-body">${bodyHtml}</div>`;
    $("modal-backdrop").classList.remove("hidden");
    $("modal-x").onclick = closeModal;
    if (onMount) onMount($("modal-body"));
  }
  function closeModal() {
    $("modal-backdrop").classList.add("hidden");
    $("modal-sheet").innerHTML = "";
  }
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });

  const lb = {
    scale: 1,
    deg: 0,
    tx: 0,
    ty: 0,
    drag: false,
    moved: false,
    sx: 0,
    sy: 0,
    stx: 0,
    sty: 0,
    pinchDist: 0,
    pinchScale: 1,
    lastTapTs: 0,
    src: "",
  };

  function getLightboxFitSize() {
    const img = $("lightbox-img");
    const stage = $("lb-stage");
    if (!img || !stage) return { w: 300, h: 200 };
    const rect = stage.getBoundingClientRect();
    const sw = Math.max(120, rect.width - 8);
    const sh = Math.max(120, rect.height - 8);
    const nw = img.naturalWidth || sw;
    const nh = img.naturalHeight || sh;
    const rotated = (lb.deg % 180) !== 0;
    const k = rotated ? Math.min(sw / nh, sh / nw) : Math.min(sw / nw, sh / nh);
    return {
      w: Math.max(40, Math.round(nw * k)),
      h: Math.max(40, Math.round(nh * k)),
      sw,
      sh,
      rotated,
    };
  }

  function renderLightboxTransform(smooth = false) {
    const img = $("lightbox-img");
    const stage = $("lb-stage");
    const lbl = $("lb-reset");
    if (!img || !stage) return;
    const fit = getLightboxFitSize();
    const drawW = Math.round(fit.w * lb.scale);
    const drawH = Math.round(fit.h * lb.scale);
    img.style.width = `${drawW}px`;
    img.style.height = `${drawH}px`;
    img.style.maxWidth = "none";
    img.style.maxHeight = "none";

    const visW = fit.rotated ? drawH : drawW;
    const visH = fit.rotated ? drawW : drawH;
    if (lb.scale <= 1.01) {
      lb.scale = 1;
      lb.tx = 0;
      lb.ty = 0;
    } else {
      const maxX = Math.max(0, (visW - fit.sw * 0.55) / 2 + 40);
      const maxY = Math.max(0, (visH - fit.sh * 0.55) / 2 + 40);
      lb.tx = Math.max(-maxX, Math.min(maxX, lb.tx));
      lb.ty = Math.max(-maxY, Math.min(maxY, lb.ty));
    }
    img.style.transition = smooth ? "width 140ms ease-out, height 140ms ease-out, transform 140ms ease-out" : "none";
    img.style.transform = `translate3d(${Math.round(lb.tx)}px, ${Math.round(lb.ty)}px, 0) rotate(${lb.deg}deg)`;
    stage.classList.toggle("zoomed", lb.scale > 1.01);
    stage.classList.toggle("dragging", lb.drag && lb.scale > 1.01);
    if (lbl) lbl.textContent = `${Math.round(lb.scale * 100)}%`;
  }

  function setLightboxZoom(nextScale, focusClientX = null, focusClientY = null, smooth = true) {
    const clamped = Math.max(1, Math.min(6, Number(nextScale) || 1));
    const stage = $("lb-stage");
    if (stage && focusClientX !== null && focusClientY !== null && clamped > 1.01 && lb.scale !== clamped) {
      const rect = stage.getBoundingClientRect();
      const dx = focusClientX - (rect.left + rect.width / 2);
      const dy = focusClientY - (rect.top + rect.height / 2);
      const ratio = clamped / lb.scale;
      lb.tx = dx - (dx - lb.tx) * ratio;
      lb.ty = dy - (dy - lb.ty) * ratio;
    }
    lb.scale = clamped;
    renderLightboxTransform(smooth);
  }

  function closeLightbox() {
    $("lightbox").classList.add("hidden");
    lb.scale = 1;
    lb.deg = 0;
    lb.tx = 0;
    lb.ty = 0;
    lb.drag = false;
  }

  function openLightbox(src) {
    lb.src = String(src || "");
    lb.scale = 1;
    lb.deg = 0;
    lb.tx = 0;
    lb.ty = 0;
    const img = $("lightbox-img");
    img.onload = () => {
      if (!$("lightbox").classList.contains("hidden")) renderLightboxTransform(false);
    };
    img.src = lb.src;
    const openBtn = $("lb-open");
    if (openBtn) openBtn.classList.toggle("hidden", !/^https?:\/\//i.test(lb.src));
    $("lightbox").classList.remove("hidden");
    renderLightboxTransform(false);
  }

  (() => {
    const box = $("lightbox");
    const stage = $("lb-stage");
    const img = $("lightbox-img");
    if (!box || !stage || !img) return;
    $("lb-close").onclick = closeLightbox;
    $("lb-in").onclick = () => setLightboxZoom(lb.scale >= 5 ? 6 : lb.scale + 0.85);
    $("lb-out").onclick = () => setLightboxZoom(lb.scale <= 1.3 ? 1 : lb.scale - 0.85);
    $("lb-rot").onclick = () => {
      lb.deg = (lb.deg + 90) % 360;
      lb.tx = 0;
      lb.ty = 0;
      renderLightboxTransform(true);
    };
    $("lb-reset").onclick = () => {
      if (lb.scale > 1.05) setLightboxZoom(1);
      else setLightboxZoom(2.5);
    };
    $("lb-open").onclick = () => { if (lb.src) openExternalUrl(lb.src); };
    $("lb-bar").onclick = (e) => e.stopPropagation();
    window.addEventListener("resize", () => {
      if (!box.classList.contains("hidden")) renderLightboxTransform(false);
    });

    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      setLightboxZoom(lb.scale * factor, e.clientX, e.clientY, false);
    }, { passive: false });

    stage.addEventListener("dblclick", (e) => {
      e.preventDefault();
      if (lb.scale > 1.1) setLightboxZoom(1);
      else setLightboxZoom(2.8, e.clientX, e.clientY);
    });

    stage.addEventListener("click", (e) => {
      if (lb.scale <= 1.01 && e.target === stage && !lb.moved) closeLightbox();
    });

    stage.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || lb.scale <= 1.01) return;
      e.preventDefault();
      lb.drag = true;
      lb.moved = false;
      lb.sx = e.clientX;
      lb.sy = e.clientY;
      lb.stx = lb.tx;
      lb.sty = lb.ty;
      renderLightboxTransform(false);
    });
    window.addEventListener("mousemove", (e) => {
      if (!lb.drag) return;
      const dx = e.clientX - lb.sx;
      const dy = e.clientY - lb.sy;
      if (Math.hypot(dx, dy) > 3) lb.moved = true;
      lb.tx = lb.stx + dx;
      lb.ty = lb.sty + dy;
      renderLightboxTransform(false);
    });
    window.addEventListener("mouseup", () => {
      if (!lb.drag) return;
      lb.drag = false;
      renderLightboxTransform(false);
    });

    const touchDist = (ts) => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
    stage.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        lb.drag = false;
        lb.pinchDist = touchDist(e.touches);
        lb.pinchScale = lb.scale;
      } else if (e.touches.length === 1) {
        const now = Date.now();
        if (now - lb.lastTapTs < 280) {
          lb.lastTapTs = 0;
          const t = e.touches[0];
          if (lb.scale > 1.1) setLightboxZoom(1);
          else setLightboxZoom(2.8, t.clientX, t.clientY);
          return;
        }
        lb.lastTapTs = now;
        if (lb.scale > 1.01) {
          lb.drag = true;
          lb.moved = false;
          lb.sx = e.touches[0].clientX;
          lb.sy = e.touches[0].clientY;
          lb.stx = lb.tx;
          lb.sty = lb.ty;
        }
      }
    }, { passive: true });
    stage.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && lb.pinchDist > 0) {
        e.preventDefault();
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        setLightboxZoom(lb.pinchScale * (touchDist(e.touches) / lb.pinchDist), cx, cy, false);
      } else if (e.touches.length === 1 && lb.drag && lb.scale > 1.01) {
        e.preventDefault();
        const dx = e.touches[0].clientX - lb.sx;
        const dy = e.touches[0].clientY - lb.sy;
        if (Math.hypot(dx, dy) > 4) lb.moved = true;
        lb.tx = lb.stx + dx;
        lb.ty = lb.sty + dy;
        renderLightboxTransform(false);
      }
    }, { passive: false });
    stage.addEventListener("touchend", () => { lb.drag = false; lb.pinchDist = 0; }, { passive: true });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !box.classList.contains("hidden")) closeLightbox();
    });
  })();

  // Navigation
  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    state.liveRun = null;
    state.restoreScroll = null;
  }

  // Экран не должен дёргаться при живом обновлении. #view прокручивается, и замена innerHTML
  // сбрасывает прокрутку наверх. Поэтому: данные не изменились — DOM не трогаем; изменились —
  // перерисовываем, возвращая прокрутку на место. Возвращает true, если перерисовали.
  function redrawStable(box, sig, html) {
    if (!box) return false;
    if (box.dataset.redrawSig === sig) return false;
    box.dataset.redrawSig = sig;
    const top = state.restoreScroll !== null ? state.restoreScroll : view.scrollTop;
    state.restoreScroll = null;
    box.innerHTML = html;
    view.scrollTop = top;
    return true;
  }

  // Полная замена контейнера с очисткой подписи redrawStable, чтобы возврат на прошлый экран не пропускал перерисовку.
  function resetBoxHtml(box, html) {
    if (!box) return;
    delete box.dataset.redrawSig;
    box.innerHTML = html;
  }

  // Полная замена экрана. defer=true — прокрутку возвращаем не сейчас (экран ещё пустой),
  // а при первой перерисовке списка внутри него.
  function setViewHtml(html, defer = false) {
    const top = state.restoreScroll !== null ? state.restoreScroll : view.scrollTop;
    state.restoreScroll = defer ? top : null;
    resetBoxHtml(view, html);
    if (!defer) view.scrollTop = top;
  }

  // Пользователь печатает в поле формы на этом экране — перерисовка собьёт ввод.
  // Поле поиска (.search-input) живёт в .sticky-tools вне #chats-list/#orders-list — ему обновление списка не мешает.
  function typingGuard() {
    const ae = document.activeElement;
    if (!ae || !view.contains(ae)) return false;
    if (ae.classList && ae.classList.contains("search-input")) return false;
    if (ae.tagName === "TEXTAREA" || ae.tagName === "SELECT") return true;
    return (ae.tagName === "INPUT") && !["checkbox", "radio", "button"].includes(ae.type) && String(ae.value || "").trim() !== "";
  }

  // Живое обновление: экран сам говорит, как молча обновить свои данные, пока он открыт.
  // guard() === true — сейчас не время (например, пользователь редактирует форму).
  // stillHere() === false — экран уже закрыли, пока он догружался; тогда чужой таймер не трогаем.
  function startLiveRefresh(fn, everyMs, guard = typingGuard, stillHere = null) {
    if (stillHere && !stillHere()) return;
    stopPolling();
    let running = false;
    let queued = false;
    const run = async () => {
      if (document.hidden) return;
      if (running) { queued = true; return; }
      if (stillHere && !stillHere()) return;
      if (guard && guard()) return;
      running = true;
      try { await fn(); } catch (_) { /* фоновый опрос молчит об ошибках */ }
      finally {
        running = false;
        if (queued && !document.hidden && (!stillHere || stillHere())) {
          queued = false;
          setTimeout(run, 120);
        } else {
          queued = false;
        }
      }
    };
    state.liveRun = run;
    state.pollTimer = setInterval(run, everyMs);
  }

  const onTab = (tab) => () => state.tab === tab && !state.subView;

  // Вернулись в приложение — сразу подтягиваем свежее, не ждём таймер
  const triggerLiveNow = () => { if (!document.hidden && state.liveRun) state.liveRun(); };
  document.addEventListener("visibilitychange", triggerLiveNow);
  window.addEventListener("focus", triggerLiveNow);
  if (tg && typeof tg.onEvent === "function") {
    try { tg.onEvent("activated", triggerLiveNow); } catch (_) {}
  }

  function setHeader(title, sub = "", actionsHtml = "", showBack = false, avatarHtml = "") {
    topTitle.textContent = title;
    topSub.textContent = sub;
    topActions.innerHTML = actionsHtml;
    if (topAvatar) {
      if (avatarHtml) {
        topAvatar.innerHTML = avatarHtml;
        topAvatar.classList.remove("hidden");
      } else {
        topAvatar.innerHTML = "";
        topAvatar.classList.add("hidden");
      }
    }
    btnBack.classList.toggle("hidden", !showBack);
    if (tg && tg.BackButton) {
      if (showBack) tg.BackButton.show();
      else tg.BackButton.hide();
    }
    tabbar.classList.toggle("hidden", showBack && state.subView && state.subView.type === "chat");
  }

  function goBack() {
    haptic("light");
    const ret = state.subView && state.subView.returnTo;
    stopPolling();
    state.subView = null;
    state.activeChatId = null;
    view.classList.remove("chat-mode");
    if (ret && ret.type === "analysis") {
      state.restoreScroll = state.analysisScroll || 0;
      openAnalysis(false);
      return;
    }
    if (ret && ret.type === "chat" && ret.chatId) {
      openChat(Number(ret.chatId), ret.chatName || "", ret.chatAvatar || "", ret.prevReturnTo || null);
      return;
    }
    if (ret && ret.type === "ticket" && ret.ticketId) {
      openTicketDetail(Number(ret.ticketId));
      return;
    }
    state.restoreScroll = state.listScroll; // список ждёт там, где его оставили
    renderTab(state.tab, false);
  }
  btnBack.onclick = goBack;
  if (tg && tg.BackButton) tg.BackButton.onClick(goBack);

  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.onclick = () => {
      haptic("light");
      stopPolling();
      state.subView = null;
      state.activeChatId = null;
      view.classList.remove("chat-mode");
      view.scrollTop = 0;
      switchTab(b.dataset.tab);
    };
  });

  function selectTabOnly(tab) {
    state.tab = tab;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  }

  function switchTab(tab) {
    selectTabOnly(tab);
    renderTab(tab, false);
  }

  function avatarColor(name) {
    const cols = [
      "linear-gradient(135deg,#5a9bd5,#3a74ad)",
      "linear-gradient(135deg,#e06c75,#b84550)",
      "linear-gradient(135deg,#52b788,#2d8a61)",
      "linear-gradient(135deg,#d19a66,#ad6d36)",
      "linear-gradient(135deg,#b57edc,#8046ab)",
      "linear-gradient(135deg,#4db6ac,#29857c)",
      "linear-gradient(135deg,#e5b567,#bd842d)",
    ];
    let h = 0;
    for (let i = 0; i < (name || "").length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
    return cols[Math.abs(h) % cols.length];
  }

  function renderAvatar(name, avatarUrl = "", size = 44) {
    const init = (name || "?").replace(/^[^A-Za-zА-Яа-я0-9]+/, "").slice(0, 2).toUpperCase() || "?";
    const fsz = Math.max(12, Math.round(size * 0.37));
    const fbStyle = `background:${avatarColor(name)};font-size:${fsz}px`;
    if (avatarUrl) {
      return `<div class="avatar-wrap" style="width:${size}px;height:${size}px"><img class="avatar-img" src="${esc(avatarUrl)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='flex'" /><span class="avatar-fb" style="display:none;${fbStyle}">${esc(init)}</span></div>`;
    }
    return `<div class="avatar-wrap" style="width:${size}px;height:${size}px"><span class="avatar-fb" style="${fbStyle}">${esc(init)}</span></div>`;
  }

  function openSettingsPage() {
    haptic("light");
    stopPolling();
    state.subView = null;
    state.activeChatId = null;
    state.moreSub = "settings";
    view.classList.remove("chat-mode");
    view.scrollTop = 0;
    switchTab("more");
  }

  // ==================== TAB 1: CHATS ====================
  // Метки продавца (те же, что в NOTES бота): [значение, подпись]
  const NOTE_TAG_CHIPS = [
    ["check", "🔍 Проверить"],
    ["video", "📹 Жду видео"],
    ["wait", "🟡 Жду покупателя"],
    ["dispute", "🔴 Спор"],
    ["refund", "💸 Возврат"],
    ["done", "🟢 Решено"],
  ];
  const NOTE_TAG_LABEL = Object.fromEntries(NOTE_TAG_CHIPS);

  function noteBadgesHtml(c) {
    const out = [];
    if (c.tag) out.push(`<span class="tag ${c.tag === "done" ? "ok" : (["dispute", "refund"].includes(c.tag) ? "esc" : "pause")}">${esc(c.tag_emoji || "")} ${esc(c.tag_label || NOTE_TAG_LABEL[c.tag] || c.tag)}</span>`);
    if (c.note) out.push(`<span class="tag muted-t">📝</span>`);
    return out.join("");
  }

  async function renderChatsTab(force = false) {
    const anCnt = state.analysis && Array.isArray(state.analysis.items) && state.analysis.items.length ? ` (${state.analysis.items.length})` : "";
    setHeader("Чаты", state.bootstrap ? `${state.bootstrap.username} • ${Math.round(state.bootstrap.balance?.rub || 0)} ₽` : "", `<button class="chip-btn" id="act-analysis" title="Найти нерешённые споры">🔎 Анализ${anCnt}</button><button class="icon-btn" id="act-settings" title="Настройки">${SVG_ICONS.settings}</button><button class="icon-btn" id="act-refresh" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("act-settings").onclick = openSettingsPage;
    $("act-refresh").onclick = async () => {
      const btn = $("act-refresh");
      if (btn) btn.classList.add("spinning");
      try {
        await loadChats(true, Boolean(state.chats && state.chats.length), true);
      } finally {
        if ($("act-refresh")) $("act-refresh").classList.remove("spinning");
      }
    };
    $("act-analysis").onclick = () => openAnalysis(false);

    const f = state.chatFilter;
    const isTagF = f.startsWith("tag:");
    let tagsOpen = isTagF;
    try {
      if (!tagsOpen) tagsOpen = localStorage.getItem("fp_miniapp_chat_tags_open") === "1";
    } catch {}
    const activeTagLabel = isTagF ? (NOTE_TAG_LABEL[f.slice(4)] || f.slice(4)) : "";
    const tagToggleText = () => {
      const arrow = tagsOpen ? "▴" : "▾";
      return activeTagLabel ? `${activeTagLabel} ${arrow}` : `🏷 Метки ${arrow}`;
    };
    setViewHtml(`
      <div class="sticky-tools">
        ${searchBoxHtml("chat-q", "Поиск: ник, #заказ, текст, заметка, метка...", state.chatQuery)}
        <div class="pills pills-wrap">
          <button class="pill ${f === "all" ? "active" : ""}" data-f="all">Все</button>
          <button class="pill ${f === "unread" ? "active" : ""}" data-f="unread">Непрочитанные</button>
          <button class="pill ${f === "escalated" ? "active" : ""}" data-f="escalated">🆘 Зовут</button>
          <button class="pill ${f === "notes" ? "active" : ""}" data-f="notes">📝 Заметки</button>
          <button class="pill ${f === "open" ? "active" : ""}" data-f="open">⏳ Открытые</button>
          <button id="chat-tags-btn" class="pill ${isTagF ? "active" : ""}" type="button">${esc(tagToggleText())}</button>
        </div>
        <div id="chat-tag-tray" class="tag-tray ${tagsOpen ? "" : "hidden"}">
          <div class="pills pills-wrap" style="padding-top:0">
            ${NOTE_TAG_CHIPS.map(([v, lbl]) => `<button class="pill ${f === `tag:${v}` ? "active" : ""}" data-f="tag:${v}">${lbl}</button>`).join("")}
            ${isTagF ? `<button class="pill" data-f="all" title="Сбросить фильтр метки">✕ Все</button>` : ""}
          </div>
        </div>
      </div>
      <div id="chats-list" class="list"><div class="center-msg">Загружаю чаты...</div></div>
    `, true);
    bindSearchBox("chat-q", (v) => { state.chatQuery = v; }, drawChatsList, () => loadChats(false), 280);
    const syncChatFilterPills = () => {
      const curF = state.chatFilter;
      const curIsTag = curF.startsWith("tag:");
      const lbl = curIsTag ? (NOTE_TAG_LABEL[curF.slice(4)] || curF.slice(4)) : "";
      view.querySelectorAll(".pill[data-f]").forEach((x) => {
        const isResetAll = x.dataset.f === "all" && x.closest("#chat-tag-tray");
        x.classList.toggle("active", !isResetAll && x.dataset.f === curF);
      });
      const tBtn = $("chat-tags-btn");
      if (tBtn) {
        tBtn.classList.toggle("active", curIsTag);
        tBtn.textContent = `${lbl || "🏷 Метки"} ${tagsOpen ? "▴" : "▾"}`;
      }
      const trayPills = view.querySelector("#chat-tag-tray .pills");
      if (trayPills) {
        const oldReset = trayPills.querySelector("[data-f='all']");
        if (curIsTag && !oldReset) {
          const rb = document.createElement("button");
          rb.className = "pill";
          rb.dataset.f = "all";
          rb.textContent = "✕ Сбросить";
          rb.onclick = () => {
            haptic("light");
            state.chatFilter = "all";
            syncChatFilterPills();
            loadChats(false);
          };
          trayPills.appendChild(rb);
        } else if (!curIsTag && oldReset) {
          oldReset.remove();
        }
      }
    };
    const tagsBtn = $("chat-tags-btn");
    const tagTray = $("chat-tag-tray");
    if (tagsBtn && tagTray) {
      tagsBtn.onclick = () => {
        haptic("light");
        tagsOpen = !tagsOpen;
        tagTray.classList.toggle("hidden", !tagsOpen);
        try { localStorage.setItem("fp_miniapp_chat_tags_open", tagsOpen ? "1" : "0"); } catch {}
        syncChatFilterPills();
      };
    }
    view.querySelectorAll(".pill[data-f]").forEach((p) => {
      p.onclick = () => {
        haptic("light");
        const nextF = p.dataset.f;
        state.chatFilter = (nextF !== "all" && state.chatFilter === nextF) ? "all" : nextF;
        syncChatFilterPills();
        loadChats(false);
      };
    });

    await loadChats(force);
    // Список чатов живёт сам: новые сообщения, непрочитанные и статусы AI подтягиваются без перезагрузки
    startLiveRefresh(() => loadChats(false, true), LIVE.chats, typingGuard, onTab("chats"));
  }

  function applyChatsPayload(data, fromQuery = "") {
    const isSearch = Boolean(String(fromQuery || "").trim());
    state.chatsSearchResult = isSearch;
    if (!isSearch && data && Array.isArray(data.chats)) {
      state.chatsFullByFilter = state.chatsFullByFilter || {};
      state.chatsFullByFilter[state.chatFilter] = data;
    }
    state.chats = data.chats || [];
    const b = $("badge-chats");
    if (b) {
      if (data.unread_total > 0) {
        b.textContent = data.unread_total > 99 ? "99+" : String(data.unread_total);
        b.classList.remove("hidden");
      } else b.classList.add("hidden");
    }
    drawChatsList();
  }

  async function loadChats(force = false, silent = false, manualToast = false) {
    const reqFilter = state.chatFilter;
    const reqQuery = state.chatQuery;
    const reqSeq = (state.chatLoadSeq = (state.chatLoadSeq || 0) + 1);
    const qTrim = reqQuery.trim();
    const cKey = `chats:${reqFilter}`;
    const cached = !force && !qTrim ? getCached(cKey) : null;
    if (cached && !silent) {
      applyChatsPayload(cached, "");
    } else if (!silent) {
      // Мгновенное переключение фильтра поверх уже загруженного chats:all без показа чужих чатов от предыдущего фильтра
      const allSnap = getCached("chats:all");
      const openSet = new Set(["check", "video", "wait", "dispute", "refund"]);
      if (allSnap && Array.isArray(allSnap.chats) && reqFilter !== "all") {
        const filtered = allSnap.chats.filter((c) => {
          if (reqFilter === "unread") return Boolean(c.unread);
          if (reqFilter === "escalated") return Boolean(c.escalated);
          if (reqFilter === "notes") return Boolean(c.note || c.tag);
          if (reqFilter.startsWith("tag:")) return c.tag === reqFilter.slice(4);
          if (reqFilter === "open") {
            if (c.tag === "done") return false;
            return openSet.has(c.tag) || Boolean(c.note) || Boolean(c.escalated) || Number(c.unconfirmed || 0) > 0;
          }
          return true;
        });
        applyChatsPayload({ ...allSnap, chats: filtered }, "");
      } else if ($("chats-list") && !qTrim && reqFilter !== "all") {
        redrawStable($("chats-list"), `loading:${reqFilter}`, `<div class="center-msg">Загружаю чаты…</div>`);
      }
    }
    try {
      const data = await api(`/api/chats?filter=${encodeURIComponent(reqFilter)}&q=${encodeURIComponent(reqQuery)}&refresh=${force ? 1 : 0}`, { timeout: silent ? 20000 : 45000 });
      if (!qTrim) setCached(cKey, data);
      if (reqSeq !== state.chatLoadSeq) return;
      if (state.tab === "chats" && !state.subView && state.chatFilter === reqFilter && state.chatQuery === reqQuery) {
        applyChatsPayload(data, reqQuery);
      }
      if (manualToast) toast("✅ Чаты обновлены", 1400);
    } catch (e) {
      if (manualToast) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (reqSeq === state.chatLoadSeq && !silent && !cached && state.chatFilter === reqFilter && $("chats-list")) {
        redrawStable($("chats-list"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
      }
    }
  }

  function drawChatsList() {
    const box = $("chats-list");
    if (!box) return;
    const q = state.chatQuery.trim();
    if (!q && state.chatsSearchResult) {
      const snap = (state.chatsFullByFilter && state.chatsFullByFilter[state.chatFilter]) || getCached(`chats:${state.chatFilter}`);
      if (snap && Array.isArray(snap.chats)) {
        state.chats = snap.chats;
        state.chatsSearchResult = false;
      }
    }
    const list = state.chats.filter((c) => {
      if (!q) return true;
      const hay = [
        c.id,
        c.name,
        c.last_text,
        c.note,
        c.tag,
        c.tag_label,
        c.matched_order,
        ...(Array.isArray(c.order_ids) ? c.order_ids : []),
        c.match_snippet,
      ].filter(Boolean).join(" ");
      return searchMatch(hay, q);
    });
    if (!list.length) {
      const hintBtn = (q && state.chatFilter !== "all")
        ? `<div style="margin-top:10px"><button id="chat-search-all" class="chip-btn" type="button">🔎 Искать во «Все»</button></div>`
        : "";
      redrawStable(box, `none:${state.chatFilter}:${q}`, `<div class="center-msg">Чатов не найдено${hintBtn}</div>`);
      if ($("chat-search-all")) {
        $("chat-search-all").onclick = () => { state.chatFilter = "all"; renderChatsTab(false); };
      }
      return;
    }
    const sig = JSON.stringify([q, state.chatFilter, list.map((c) => [c.id, c.name, c.avatar, c.last_text, c.unread, c.time, c.tag, c.tag_label, c.tag_emoji, c.note, c.escalated, c.ai_paused, c.ai_muted, c.banned, c.online, c.online_status, c.unconfirmed, c.matched_order, c.match_snippet])]);
    const changed = redrawStable(box, sig, list.map((c) => {
      const badges = [
        c.matched_order ? `<span class="tag ok">📦 #${esc(c.matched_order)}</span>` : "",
        noteBadgesHtml(c),
        Number(c.unconfirmed || 0) > 0 ? `<span class="tag pause">⏳ ${Number(c.unconfirmed)} зак.</span>` : "",
        c.online ? `<span class="tag ok">онлайн</span>` : "",
        c.escalated ? `<span class="tag esc">SOS</span>` : "",
        c.ai_paused ? `<span class="tag pause">пауза AI</span>` : "",
        c.ai_muted ? `<span class="tag muted-t">мут AI</span>` : "",
        c.banned ? `<span class="tag esc">бан</span>` : "",
      ].join("");
      const snipHtml = (c.match_snippet && c.match_snippet !== c.last_text)
        ? `<div class="small muted">💬 ${esc(c.match_snippet)}</div>`
        : "";
      return `
        <div class="chat-row ${c.unread ? "unread" : ""}" data-cid="${c.id}" data-name="${esc(c.name)}" data-av="${esc(c.avatar || "")}">
          <div class="av-box">${renderAvatar(c.name, c.avatar || "", 46)}${c.online ? `<span class="online-dot" title="В сети"></span>` : ""}</div>
          <div class="chat-main">
            <div class="chat-top">
              <div class="chat-name"><span>${esc(c.name)}</span>${badges}</div>
              <div class="chat-time">${esc(c.time)}</div>
            </div>
            ${c.note ? `<div class="small chat-note-line">📝 ${esc(c.note)}</div>` : ""}
            ${snipHtml}
            <div class="chat-bot">
              <div class="chat-preview">${esc(c.last_text || "—")}</div>
              ${c.unread ? `<span class="dot-unread"></span>` : ""}
            </div>
          </div>
          <button class="icon-btn chat-note-btn" data-note="${c.id}" title="Заметка и метка">📝</button>
        </div>`;
    }).join(""));
    if (!changed) return; // живое обновление ничего не поменяло — DOM и обработчики не трогаем
    box.querySelectorAll(".chat-row").forEach((el) => {
      el.onclick = () => openChat(Number(el.dataset.cid), el.dataset.name, el.dataset.av || "");
    });
    box.querySelectorAll("[data-note]").forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const c = list.find((x) => String(x.id) === b.dataset.note);
        if (c) openChatNoteModal(c.id, c.name);
      };
    });
  }

  // ---- Заметка / метка по чату ----
  function openChatNoteModal(chatId, chatName, current = null) {
    const cur = current || (state.chats || []).find((x) => Number(x.id) === Number(chatId)) || {};
    openNoteModal("chats", chatId, chatName, cur, () => {
      if (state.subView && state.subView.type === "analysis") {
        state.analysis = null;
        openAnalysis(false);
        return;
      }
      if (state.tab === "chats" && !state.subView) loadChats(false);
      if (state.activeChatId === Number(chatId)) refreshActiveChat(false, true);
    });
  }

  function openNoteModal(kind, id, title, cur, after) {
    let tag = cur.tag || "";
    const picked = (body) => {
      body.querySelectorAll("[data-nt]").forEach((b) => {
        b.classList.toggle("active", b.dataset.nt === tag);
        b.classList.toggle("tag-picked", b.dataset.nt === tag);
      });
    };
    openModal(`📝 Заметка • ${title}`, `
      <div class="small muted" style="margin-bottom:8px">Заметка видна только тебе и ИИ: ИИ учитывает её (и метку), когда отвечает покупателю. Метку можно задать и хэштегом в тексте: <code>#спор</code> <code>#видео</code> <code>#готово</code>.</div>
      <div class="field">
        <textarea id="note-txt" rows="3" placeholder="Например: выдал замену 03.12, ждём подтверждение…">${esc(cur.note || "")}</textarea>
      </div>
      <div class="small muted" style="font-weight:600;margin-bottom:6px">Метка:</div>
      <div style="display:flex;flex-wrap:wrap;gap:6px">
        ${NOTE_TAG_CHIPS.map(([v, lbl]) => `<button class="chip-btn ${v === "done" ? "success" : (v === "dispute" || v === "refund" ? "danger" : "")}" data-nt="${v}">${lbl}</button>`).join("")}
      </div>
      <div class="row-actions" style="margin-top:12px">
        <button class="chip-btn danger" id="note-del">${SVG_ICONS.trash}<span>Удалить</span></button>
        <button class="chip-btn primary" id="note-save" style="flex:1">💾 Сохранить</button>
      </div>
    `, (body) => {
      picked(body);
      body.querySelectorAll("[data-nt]").forEach((b) => {
        b.onclick = () => { tag = tag === b.dataset.nt ? "" : b.dataset.nt; haptic("light"); picked(body); };
      });
      const save = async (noteText, noteTag) => {
        try {
          await api(`/api/${kind}/${id}/note`, { method: "POST", body: { note: noteText, tag: noteTag } });
          if (kind === "chats") invalidateCachePrefix("chats:");
          haptic("ok");
          toast("📝 Заметка сохранена — ИИ будет её учитывать");
          closeModal();
          if (after) after();
        } catch (err) { toast(`⚠️ ${err.message}`); }
      };
      $("note-save").onclick = () => save($("note-txt").value, tag);
      $("note-del").onclick = () => save("", "");
    });
  }

  // ---- Возврат по последнему заказу покупателя: два шага, отменить нельзя ----
  async function openLastOrderRefundModal(chatId, buyerName) {
    openModal("💸 Возврат", `<div class="center-msg">Ищу последний заказ покупателя...</div>`);
    let orders = [];
    try {
      const buyerQ = buyerName && !String(buyerName).startsWith("Chat #") ? buyerName : "";
      const data = await api(`/api/chats/${chatId}/orders?buyer=${encodeURIComponent(buyerQ)}&force=1&_=${Date.now()}`, { timeout: 45000 });
      orders = data.orders || [];
    } catch (err) {
      if ($("modal-body")) $("modal-body").innerHTML = `<div class="center-msg">⚠️ ${esc(err.message)}</div>`;
      return;
    }
    const o = orders.find((x) => x.id !== "CHAT" && String(x.status || "").toUpperCase() !== "REFUNDED");
    if (!o) {
      if ($("modal-body")) $("modal-body").innerHTML = `<div class="center-msg">У <b>${esc(buyerName)}</b> нет заказов, доступных для возврата.</div>`;
      return;
    }
    openModal("💸 Подтвердить возврат", `
      <p>Вернуть покупателю <b>${esc(buyerName)}</b> деньги по заказу <b>#${esc(o.id)}</b>${o.price ? ` (${esc(o.price)} ₽)` : ""}?</p>
      <p class="small muted">${esc(o.title || "")}</p>
      <div class="small" style="background:rgba(240,90,90,.12);border:1px solid rgba(240,90,90,.35);border-radius:10px;padding:8px 10px;margin:8px 0">⚠️ Возврат нельзя отменить. Убедись, что спор действительно требует возврата.</div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="btn secondary" id="rf-no" style="flex:1">Отмена</button>
        <button class="btn danger" id="rf-yes" style="flex:2">Да, вернуть деньги</button>
      </div>`, () => {
      $("rf-no").onclick = closeModal;
      $("rf-yes").onclick = async () => {
        $("rf-yes").disabled = true;
        try {
          await api(`/api/orders/${o.id}/refund`, { method: "POST", body: { confirm: true }, timeout: 60000 });
          haptic("ok");
          toast("✅ Возврат оформлен");
          closeModal();
          if (state.activeChatId === Number(chatId)) refreshActiveChat(false, true);
        } catch (err) {
          haptic("err");
          if ($("rf-yes")) $("rf-yes").disabled = false;
          toast(`⚠️ ${err.message}`);
        }
      };
    });
  }

  // ---- «Анализ»: чаты с нерешённым спором/проблемой ----
  const ANALYSIS_KIND_LABEL = {
    buyer_waiting: { cls: "esc", label: "🔴 Покупатель ждёт ответа" },
    seller_called: { cls: "esc", label: "🆘 ИИ позвал тебя — ответь сам" },
    arbitration: { cls: "esc", label: "⚖️ Арбитраж / запрос подтверждения" },
    open_note: { cls: "pause", label: "🏷 Открытая метка" },
    answered: { cls: "pause", label: "🟡 Отвечено — контроль" },
    unknown: { cls: "muted-t", label: "❓ Не удалось прочитать чат" },
  };

  function analysisCard(it) {
    const p = it.problem || {};
    const kind = ANALYSIS_KIND_LABEL[p.kind] || { cls: "", label: p.kind || "" };
    const ago = p.since_min === null || p.since_min === undefined ? "" : fmtAgo(p.since_min);
    const online = it.online ? `<span class="tag ok">🟢 онлайн</span>` : `<span class="tag muted-t">⚪ ${esc(it.status || "не в сети")}</span>`;
    return `
      <div class="card" data-an="${it.id}">
        <div style="display:flex;gap:10px;align-items:center">
          ${renderAvatar(it.name, it.avatar || "", 40)}
          <div style="flex:1;min-width:0">
            <div class="card-title" style="font-size:15px">${esc(it.name)} ${online}</div>
            <div class="small muted">${ago ? `последнее сообщение ${ago} · ` : ""}незакрытых заказов: <b>${Number(it.unconfirmed || 0)}</b></div>
          </div>
        </div>
        <div style="margin-top:8px"><span class="tag ${kind.cls}">${kind.label}</span>${it.tag ? `<span class="tag pause">${esc(it.tag_emoji || "")} ${esc(it.tag_label || "")}</span>` : ""}</div>
        ${p.last_buyer ? `<div class="small" style="margin-top:6px"><b>Покупатель:</b> ${esc(p.last_buyer)}</div>` : ""}
        ${p.last_mine ? `<div class="small muted" style="margin-top:2px"><b>Ты / ИИ:</b> ${esc(p.last_mine)}</div>` : ""}
        ${it.note ? `<div class="small" style="margin-top:4px">📝 ${esc(it.note)}</div>` : ""}
        <div class="row-actions" style="margin-top:10px">
          <button class="chip-btn primary" data-an-chat="${it.id}" data-an-name="${esc(it.name)}" data-an-av="${esc(it.avatar || "")}">💬 Открыть чат</button>
          <button class="chip-btn" data-an-note="${it.id}">📝 Заметка</button>
          <button class="chip-btn success" data-an-done="${it.id}">✅ Решено</button>
        </div>
      </div>`;
  }

  function fmtAgo(min) {
    if (min < 1) return "только что";
    if (min < 60) return `${min} мин назад`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h} ч назад`;
    const d = Math.floor(h / 24);
    return `${d} ${d % 10 === 1 && d % 100 !== 11 ? "день" : (d % 10 >= 2 && d % 10 <= 4 && (d % 100 < 10 || d % 100 >= 20) ? "дня" : "дней")} назад`;
  }

  async function openAnalysis(force = false, silent = false) {
    if (!silent) {
      haptic("light");
      stopPolling();
      if (!state.subView || state.subView.type !== "analysis") {
        state.listScroll = view.scrollTop;
      }
      state.subView = { type: "analysis" };
      state.activeChatId = null;
      view.classList.remove("chat-mode");
    }

    const draw = (data) => {
      if (!state.subView || state.subView.type !== "analysis") return;
      const allItems = data.items || [];
      const flt = state.analysisFilter || "all";
      const matchF = (it) => {
        const k = (it.problem || {}).kind;
        if (flt === "waiting") return k === "buyer_waiting";
        if (flt === "arb") return k === "seller_called" || k === "arbitration";
        if (flt === "notes") return k === "open_note" || Boolean(it.tag || it.note);
        if (flt === "answered") return k === "answered";
        return true;
      };
      const items = allItems.filter(matchF);
      const ageMin = data.generated_at ? Math.max(0, Math.floor((Date.now() - Number(data.generated_at) * 1000) / 60000)) : 0;
      const ageLbl = ageMin < 1 ? "только что" : `${ageMin} мин назад`;
      setHeader(
        "🔎 Анализ чатов",
        allItems.length ? `Проблемных: ${allItems.length} · проверено ${data.scanned || "?"} · ${ageLbl}` : `Всё чисто · проверено ${data.scanned || "?"} · ${ageLbl}`,
        `<button class="icon-btn" id="an-ref" title="Пересканировать">${SVG_ICONS.refresh}</button>`,
        true
      );
      const cntW = allItems.filter((x) => (x.problem || {}).kind === "buyer_waiting").length;
      const cntA = allItems.filter((x) => ["seller_called", "arbitration"].includes((x.problem || {}).kind)).length;
      const cntN = allItems.filter((x) => (x.problem || {}).kind === "open_note" || x.tag || x.note).length;
      const cntAns = allItems.filter((x) => (x.problem || {}).kind === "answered").length;
      const pillsHtml = `
        <div class="sticky-tools">
          <div class="pills pills-wrap" style="padding-top:0">
            <button class="pill ${flt === "all" ? "active" : ""}" data-af="all">Все (${allItems.length})</button>
            <button class="pill ${flt === "waiting" ? "active" : ""}" data-af="waiting">🔴 Ждут (${cntW})</button>
            <button class="pill ${flt === "arb" ? "active" : ""}" data-af="arb">⚖️ Зовут/арб (${cntA})</button>
            <button class="pill ${flt === "notes" ? "active" : ""}" data-af="notes">🏷 Метки (${cntN})</button>
            <button class="pill ${flt === "answered" ? "active" : ""}" data-af="answered">🟡 Отвечено (${cntAns})</button>
          </div>
        </div>`;
      const prevTop = view.scrollTop;
      if (!$("an-root")) delete view.dataset.redrawSig;
      if (!allItems.length) {
        redrawStable(view, `an:empty:${flt}:${allItems.length}:${data.scanned}`, `<div id="an-root">` + pillsHtml + `<div class="center-msg">✅ Нерешённых споров нет среди ${esc(data.scanned || "?")} чатов.<br><span class="small muted">Проверяются жалобы, скриншоты, неотвеченные вопросы, эскалации ИИ, запросы подтверждения FunPay и открытые метки.</span></div></div>`);
      } else if (!items.length) {
        redrawStable(view, `an:flt:${flt}:${allItems.length}:${data.scanned}`, `<div id="an-root">` + pillsHtml + `<div class="center-msg">В этом фильтре пусто. Нажми «Все (${allItems.length})».</div></div>`);
      } else {
        redrawStable(view, `an:list:${flt}:${JSON.stringify(items.map((x) => [x.id, x.tag, x.note, (x.problem || {}).kind, x.unread]))}`, `<div id="an-root">` + pillsHtml + `<div class="list">` + items.map(analysisCard).join("") + `</div></div>`);
        if (state.restoreScroll !== null) {
          view.scrollTop = state.restoreScroll;
          state.restoreScroll = null;
        } else if (silent) {
          view.scrollTop = prevTop;
        }
        view.querySelectorAll("[data-an-chat]").forEach((b) => {
          b.onclick = () => {
            state.analysisScroll = view.scrollTop;
            openChat(Number(b.dataset.anChat), b.dataset.anName, b.dataset.anAv || "", { type: "analysis" });
          };
        });
        view.querySelectorAll("[data-an-note]").forEach((b) => {
          b.onclick = () => {
            const it = items.find((x) => String(x.id) === b.dataset.anNote);
            if (it) openChatNoteModal(it.id, it.name, it);
          };
        });
        view.querySelectorAll("[data-an-done]").forEach((b) => {
          b.onclick = async () => {
            const it = items.find((x) => String(x.id) === b.dataset.anDone);
            if (!it) return;
            b.disabled = true;
            try {
              await api(`/api/chats/${it.id}/note`, { method: "POST", body: { note: it.note || "", tag: "done" } });
              haptic("ok");
              toast(`✅ ${it.name}: помечено решённым`);
              if (state.analysis && Array.isArray(state.analysis.items)) {
                state.analysis.items = state.analysis.items.filter((x) => Number(x.id) !== Number(it.id));
              }
              draw(state.analysis || { items: [], scanned: data.scanned, generated_at: data.generated_at });
            } catch (err) { b.disabled = false; toast(`⚠️ ${err.message}`); }
          };
        });
      }
      view.querySelectorAll("[data-af]").forEach((p) => {
        p.onclick = () => {
          haptic("light");
          state.analysisFilter = p.dataset.af;
          draw(data);
        };
      });
      const ref = $("an-ref");
      if (ref) ref.onclick = () => openAnalysis(true, false);
    };

    const startAnalysisPolling = () => startLiveRefresh(
      () => openAnalysis(false, true),
      LIVE.analysis,
      typingGuard,
      () => Boolean(state.subView) && state.subView.type === "analysis",
    );

    const fresh = state.analysis && Date.now() - Number(state.analysis.generated_at || 0) * 1000 < 300000;
    if (!force && !silent && fresh) {
      draw(state.analysis);
      startAnalysisPolling();
      return;
    }
    if (!silent) {
      setHeader("🔎 Анализ чатов", "Запускаю проверку…", "", true);
      resetBoxHtml(view, `<div id="an-prog" class="center-msg">🔎 Проверяю последние чаты, арбитраж, заметки и статусы покупателей…</div>`);
    }
    try {
      let data = await api(`/api/chats/analysis?refresh=${force ? 1 : 0}&async=1`, { timeout: silent ? 20000 : 30000 });
      if (data && data.async && data.job_id) {
        const jid = data.job_id;
        for (let step = 0; ; step++) {
          if (!state.subView || state.subView.type !== "analysis") return;
          await new Promise((r) => setTimeout(r, step === 0 ? 180 : 550));
          if (!state.subView || state.subView.type !== "analysis") return;
          const j = await api(`/api/jobs/${jid}`, { timeout: 20000 });
          const pEl = !silent ? $("an-prog") : null;
          if (pEl && j.total) {
            pEl.textContent = `🔎 Проверяю чаты: ${j.done || 0} / ${j.total}...`;
            setHeader("🔎 Анализ чатов", `Проверено ${j.done || 0} из ${j.total}…`, "", true);
          }
          if (j.status === "done") {
            data = j.result || { items: [], scanned: j.total || 0, generated_at: Date.now() / 1000 };
            break;
          }
          if (j.status === "error") {
            throw new Error(j.error || "Ошибка анализа чатов");
          }
        }
      }
      if (!state.subView || state.subView.type !== "analysis") return;
      state.analysis = data;
      draw(data);
      if (!silent) startAnalysisPolling();
    } catch (e) {
      if (silent || !state.subView || state.subView.type !== "analysis") return;
      resetBoxHtml(view, `<div class="center-msg">⚠️ ${esc(e.message)}<br><button class="chip-btn" id="an-retry" style="margin-top:10px">Повторить</button></div>`);
      $("an-retry").onclick = () => openAnalysis(true, false);
    }
  }

  function classifySysMsg(m) {
    const raw = String(m.text || "").trim();
    const low = raw.toLowerCase();
    const mOrd = raw.match(/#([A-Z0-9]{5,12})/i);
    const oid = mOrd ? `#${mOrd[1].toUpperCase()}` : "";
    if (/отмен[уе]\s+заказа|запрос\s+на\s+возврат|от\s+покупателя\s+поступил\s+запрос/i.test(raw)) {
      return {
        card: true, tone: "err", title: `⚖️ Арбитраж: покупатель просит возврат ${oid}`.trim(),
        summary: "Покупатель запросил отмену заказа и возврат средств: сотрудник FunPay подключится к спору за 3–5 суток.",
        full: raw,
      };
    }
    if (/запрос\s+на\s+подтверждение/i.test(raw)) {
      return {
        card: true, tone: "warn", title: `⏳ Запрос на подтверждение заказа ${oid}`.trim(),
        summary: "Запрос на подтверждение отправлен в FunPay: сотрудник закроет заказ за 3–5 суток, либо покупатель подтвердит сам.",
        full: raw,
      };
    }
    if (/передан\s+на\s+рассмотрение|ответственный\s+сотрудник/i.test(raw)) {
      return {
        card: true, tone: "warn", title: `⚖️ Заказ передан на рассмотрение ${oid}`.trim(),
        summary: "Заказ передан в арбитраж FunPay: ответственный сотрудник подключится к чату в течение 3–5 суток.",
        full: raw,
      };
    }
    if (/вернул деньги|возврат|часть средств по заказу/i.test(low)) {
      return { card: true, tone: "err", title: `💸 Возврат средств ${oid}`.trim(), summary: raw, full: "" };
    }
    if (/подтвердил успешное выполнение заказа/i.test(low)) {
      return { card: true, tone: "ok", title: `✅ Заказ подтверждён ${oid}`.trim(), summary: raw, full: "" };
    }
    if (/оплатил заказ/i.test(low)) {
      return { card: true, tone: "info", title: `💳 Оплата заказа ${oid}`.trim(), summary: raw, full: "" };
    }
    if (/отзыв к заказу|ответил на отзыв/i.test(low)) {
      return { card: true, tone: "ok", title: `⭐ Отзыв по заказу ${oid}`.trim(), summary: raw, full: "" };
    }
    if (/discord|дискорд|нарушением правил|жалоб|заблокир|поддержк/i.test(low)) {
      return { card: true, tone: "warn", title: "🛡 Системное предупреждение FunPay", summary: raw, full: "" };
    }
    if (raw.length >= 85 || raw.includes("\n")) {
      return { card: true, tone: "info", title: "ℹ️ Сообщение FunPay", summary: raw, full: "" };
    }
    return { card: false, text: raw };
  }

  function computeReadMarks(msgs) {
    let lastInIdx = -1;
    let lastConfirmIdx = -1;
    let lastOutIdx = -1;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m.is_system && !m.from_me) lastInIdx = i;
      if (m.is_system && /подтвердил успешное выполнение|отзыв к заказу|ответил на отзыв/i.test(String(m.text || ""))) {
        lastConfirmIdx = i;
      }
      if (m.from_me && !m.pending) lastOutIdx = i;
    }
    const activityAfterIdx = Math.max(lastInIdx, lastConfirmIdx);
    const meta = state.activeChatMeta || {};
    const onl = Boolean(meta.online);
    const lastSeen = Number(meta.last_seen_ts || 0);

    return msgs.map((m, idx) => {
      if (!m.from_me || m.is_system) return null;
      if (m.pending) {
        return { icon: "⏳", cls: "pending", lbl: "", title: "Отправляется на FunPay..." };
      }
      if (idx < activityAfterIdx) {
        return { icon: "✓✓", cls: "read", lbl: "", title: "Покупатель отвечал / закрывал заказ после этого сообщения — точно видел" };
      }
      if (idx === lastOutIdx) {
        if (onl) {
          return { icon: "✓", cls: "online", lbl: "в сети", title: "Покупатель сейчас онлайн на FunPay (площадка не отслеживает открытие чата)" };
        }
        const mTs = Number(m.ts || 0);
        if (lastSeen > 0 && mTs > 0 && lastSeen < mTs - 60) {
          return { icon: "✓", cls: "unread", lbl: "не заходил", title: "Последний визит на FunPay был раньше отправки — точно ещё не видел" };
        }
        if (lastSeen > 0 && mTs > 0 && lastSeen >= mTs - 60) {
          return { icon: "✓", cls: "seen-site", lbl: "был на сайте", title: "Заходил на FunPay после отправки, но ответа пока нет (прочтение FunPay не показывает)" };
        }
      }
      return { icon: "✓", cls: "sent", lbl: "", title: "Доставлено на FunPay" };
    });
  }

  function applyMetaContent(metaEl, m, readMark) {
    const timeStr = m.time ? String(m.time) : (m.pending ? "отправляется…" : "");
    let html = timeStr ? `<span>${esc(timeStr)}</span>` : "";
    if (readMark) {
      const lbl = readMark.lbl ? `<span class="msg-tick-lbl">· ${esc(readMark.lbl)}</span>` : "";
      html += `<span class="msg-tick ${esc(readMark.cls || "sent")}" title="${esc(readMark.title || "")}">${esc(readMark.icon)}${lbl}</span>`;
    }
    metaEl.innerHTML = html;
  }

  function buildMsgNode(m, senderKey, grp, readMark = null) {
    const el = document.createElement("div");
    el.dataset.mid = String(m.id || "");
    if (m.is_system) {
      const meta = classifySysMsg(m);
      if (!meta.card) {
        el.className = "msg-sys";
        el.textContent = meta.text;
        return el;
      }
      el.className = `msg-sys-card ${meta.tone || "info"}`;
      const showMore = meta.full && meta.full !== meta.summary;
      el.innerHTML = `
        <div class="sys-head"><span>${esc(meta.title)}</span>${m.time ? `<span class="sys-time">${esc(m.time)}</span>` : ""}</div>
        <div class="sys-summary">${esc(meta.summary)}</div>
        ${showMore ? `<details class="sys-more"><summary>Полный текст FunPay ▾</summary><div class="sys-full">${esc(meta.full)}</div></details>` : ""}
      `;
      return el;
    }
    el.className = `bubble ${senderKey}${grp}${m.pending ? " pending" : ""}`;
    if (m.image) {
      const wrap = document.createElement("div");
      wrap.className = "img-wrap";
      const im = document.createElement("img");
      im.src = m.image;
      im.dataset.full = m.image;
      im.loading = "lazy";
      im.decoding = "async";
      im.referrerPolicy = "no-referrer";
      im.onload = () => { im.classList.add("loaded"); wrap.classList.add("loaded"); };
      im.onclick = () => openLightbox(im.dataset.full);
      if (im.complete) { im.classList.add("loaded"); wrap.classList.add("loaded"); }
      wrap.appendChild(im);
      el.appendChild(wrap);
    }
    if (m.text) {
      const txt = document.createElement("div");
      txt.className = "bubble-text";
      txt.textContent = m.text;
      el.appendChild(txt);
    }
    if (m.time || readMark) {
      const meta = document.createElement("div");
      meta.className = "bubble-meta";
      applyMetaContent(meta, m, readMark);
      el.appendChild(meta);
    }
    return el;
  }

  function msgRenderSig(m, senderKey, grp, readMark = null) {
    const rmKey = readMark ? `${readMark.cls}|${readMark.icon}|${readMark.lbl || ""}` : "";
    return `${m.is_system ? 1 : 0}|${senderKey}|${grp}|${m.pending ? 1 : 0}|${m.image || ""}|${m.text || ""}|${m.time || ""}|${rmKey}`;
  }

  function renderChatMessages(box, msgs, scrollBottom) {
    if (!box) return;
    if (!msgs.length) {
      if (!state.activeChatLoaded) {
        if (state.activeChatLoadError) {
          box.innerHTML = `<div class="center-msg"><div>⚠️ Не удалось загрузить переписку<br><span class="small muted">${esc(state.activeChatLoadError)}</span></div><button type="button" class="chip-btn primary" id="btn-retry-chat" style="margin-top:10px">↻ Повторить</button></div>`;
          const rb = $("btn-retry-chat");
          if (rb) rb.onclick = () => {
            state.activeChatLoadError = "";
            renderActive(false, true);
            refreshActiveChat(true, false, { swr: false, fast: true });
          };
        } else {
          box.innerHTML = `<div class="center-msg">Загружаю переписку...</div>`;
        }
        return;
      }
      box.innerHTML = `<div class="center-msg">Сообщений нет</div>`;
      return;
    }
    const prevNearBottom = scrollBottom || (box.scrollHeight - box.scrollTop - box.clientHeight < 100);
    const existing = new Map();
    Array.from(box.children).forEach((ch) => {
      if (ch.dataset && ch.dataset.mid) existing.set(ch.dataset.mid, ch);
      else ch.remove();
    });

    const frag = document.createDocumentFragment();
    if (!state.activeChatLoaded) {
      const banner = document.createElement("div");
      banner.className = "center-msg";
      banner.style.padding = "8px 12px";
      banner.style.fontSize = "12.5px";
      if (state.activeChatLoadError) {
        banner.innerHTML = `⚠️ История не загружена (${esc(state.activeChatLoadError)}) <button type="button" class="chip-btn" id="btn-retry-chat" style="margin-left:6px;padding:3px 9px;font-size:12px">↻ Повторить</button>`;
      } else {
        banner.textContent = "⏳ Загружаю историю переписки…";
      }
      frag.appendChild(banner);
    }

    let lastSenderKey = null;
    const readMarks = computeReadMarks(msgs);
    msgs.forEach((m, idx) => {
      const midKey = String(m.id || `idx-${idx}`);
      const senderKey = m.is_system ? "sys" : (m.from_me ? "me" : "in");
      const grp = (!m.is_system && senderKey !== lastSenderKey) ? " group-start" : "";
      lastSenderKey = senderKey;
      const readMark = readMarks[idx];
      const sig = msgRenderSig(m, senderKey, grp, readMark);
      let node = existing.get(midKey);
      if (node && node.dataset.rsig === sig) {
        existing.delete(midKey);
      } else if (node && !m.is_system && node.dataset.imgSrc === (m.image || "") && ((m.image || "") || node.querySelector(".bubble-meta"))) {
        // Не пересоздаём DOM/картинку при обновлении галочки прочтения — обновляем только meta/pending
        node.className = `bubble ${senderKey}${grp}${m.pending ? " pending" : ""}`;
        const meta = node.querySelector(".bubble-meta");
        if (meta && (m.time || readMark)) applyMetaContent(meta, m, readMark);
        node.dataset.rsig = sig;
        existing.delete(midKey);
      } else {
        if (node) existing.delete(midKey);
        node = buildMsgNode(m, senderKey, grp, readMark);
        node.dataset.mid = midKey;
        node.dataset.rsig = sig;
        node.dataset.imgSrc = m.image || "";
      }
      frag.appendChild(node);
    });
    existing.forEach((oldNode) => oldNode.remove());
    box.appendChild(frag);
    const rbTop = $("btn-retry-chat");
    if (rbTop) rbTop.onclick = () => {
      state.activeChatLoadError = "";
      renderActive(false, true);
      refreshActiveChat(true, false, { swr: false, fast: true });
    };
    if (prevNearBottom) {
      requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
    }
  }

  // Список не изменился — не трогаем DOM: иначе картинки в пузырях мигают на каждом опросе
  function chatSig(msgs) {
    const cm = state.activeChatMeta || {};
    return `${state.activeChatLoaded ? 1 : 0}|${state.activeChatLoadError || ""}|${cm.online ? 1 : 0}|${Number(cm.last_seen_ts || 0)}\n` + msgs.map((m) => `${m.id}|${m.from_me ? 1 : 0}|${m.is_system ? 1 : 0}|${m.text || ""}|${m.image || ""}|${m.time || ""}|${Number(m.ts || 0)}|${m.pending ? 1 : 0}`).join("\n");
  }

  const normTxt = (t) => String(t || "").replace(/\s+/g, " ").trim();

  // То, что показываем в переписке: история FunPay + только что отправленное, которого в ней ещё нет
  function visibleChatMsgs() {
    const msgs = state.activeChatMsgs || [];
    const out = msgs.slice();
    const now = Date.now();
    const myTexts = new Set(msgs.filter((m) => m.from_me && m.text).slice(-12).map((m) => normTxt(m.text)));
    state.justSent = state.justSent.filter((j) => (now - j.ts < (j.inFlight ? 55000 : 25000)) && !myTexts.has(normTxt(j.text)));
    state.justSent.forEach((j) => {
      out.push({ id: j.id, from_me: true, text: j.text, time: "отправляется…", pending: true });
    });
    let changed = false;
    state.pendingImages.forEach((p) => {
      if (p.settled) return;
      if (p.status === "sent" && now - (p.sentAt || 0) > 30000) { p.settled = true; changed = true; return; }
      if (p.status === "sending" || p.status === "sent") {
        out.push({ id: p.id, from_me: true, image: p.url, text: "", time: p.status === "sending" ? "отправляется…" : "", pending: true });
      }
    });
    if (changed) drawAttachBar();
    return out;
  }

  function lastChatMsgId() {
    const msgs = state.activeChatMsgs || [];
    return msgs.length ? Number(msgs[msgs.length - 1].id) || 0 : 0;
  }

  function renderActive(scrollBottom = false, force = false) {
    const list = visibleChatMsgs();
    const sig = chatSig(list);
    if (!force && sig === state.activeChatSig) return false;
    state.activeChatSig = sig;
    renderChatMessages($("msg-list"), list, scrollBottom);
    return true;
  }

  async function openChat(chatId, chatName = "", chatAvatar = "", returnTo = null) {
    haptic("light");
    stopPolling();
    state.listScroll = view.scrollTop;
    let cachedHit = (state.chats || []).find((x) => Number(x.id) === Number(chatId));
    if (!cachedHit) {
      const cachedList = getCached("chats:all");
      if (cachedList && Array.isArray(cachedList.chats)) {
        cachedHit = cachedList.chats.find((x) => Number(x.id) === Number(chatId));
      }
    }
    if (!chatName && cachedHit && cachedHit.name) chatName = cachedHit.name;
    if (!chatAvatar && cachedHit && cachedHit.avatar) chatAvatar = cachedHit.avatar;
    state.subView = { type: "chat", chatId, chatName, returnTo };
    state.activeChatId = chatId;
    state.activeChatName = chatName || `Chat #${chatId}`;
    state.activeChatAvatar = chatAvatar || "";
    state.topAvatarSig = `${state.activeChatName}|${state.activeChatAvatar}`;
    state.activeChatMsgs = [];
    state.activeChatSig = "";
    state.activeChatNote = cachedHit ? { note: cachedHit.note || "", tag: cachedHit.tag || "", tag_label: cachedHit.tag_label || "" } : null;
    const cachedChat = getCached(`chat:${chatId}`);
    const hasLocalCache = Boolean(cachedChat && Array.isArray(cachedChat.messages) && cachedChat.messages.length);
    state.activeChatLoaded = hasLocalCache;
    state.activeChatLoadError = "";
    state.activeChatMeta = {
      banned: Boolean(cachedHit?.banned),
      online: Boolean(cachedHit?.online || cachedChat?.online),
      online_status: cachedHit?.online_status || cachedChat?.online_status || "",
      last_seen_ts: Number(cachedChat?.last_seen_ts || 0),
      ai_paused_sec: 0,
      ai_muted_sec: 0,
      escalated: Boolean(cachedHit?.escalated),
      note: cachedHit?.note || "",
      tag: cachedHit?.tag || "",
      tag_label: cachedHit?.tag_label || "",
      tag_emoji: cachedHit?.tag_emoji || "",
    };
    state.pendingImages = [];
    state.justSent = [];
    const initSub = cachedHit?.online
      ? "🟢 В сети"
      : (cachedHit?.online_status
        ? `⚪ ${cachedHit.online_status}`
        : (cachedChat?.online ? "🟢 В сети" : (cachedChat?.online_status ? `⚪ ${cachedChat.online_status}` : "Обновляю...")));

    view.classList.add("chat-mode");
    setHeader(
      state.activeChatName,
      initSub,
      `<button class="chip-btn primary" id="btn-chat-creds">${SVG_ICONS.key}<span>Заказ</span></button><button class="icon-btn" id="btn-chat-menu" title="Действия">${SVG_ICONS.dots}</button>`,
      true,
      renderAvatar(state.activeChatName, chatAvatar, 36)
    );
    $("btn-chat-creds").onclick = () => openChatOrdersDrawer(chatId, state.activeChatName);
    $("btn-chat-menu").onclick = () => openChatActionsModal(chatId, state.activeChatName);

    resetBoxHtml(view, `
      <div id="msg-list" class="msg-list"><div class="center-msg">Загружаю переписку...</div></div>
      <div id="attach-bar" class="attach-bar hidden"></div>
      <div class="composer">
        <input id="chat-file" type="file" accept="image/*" multiple class="hidden" />
        <button id="btn-attach" class="icon-btn" title="Отправить фото">${SVG_ICONS.attach}</button>
        <button id="btn-presets" class="icon-btn" title="Шаблоны">${SVG_ICONS.bolt}</button>
        <textarea id="chat-input" rows="1" placeholder="Написать сообщение..."></textarea>
        <button id="btn-send" class="send-btn" title="Отправить">${SVG_ICONS.send}</button>
      </div>
    `);

    const inp = $("chat-input");
    const resizeInp = () => {
      inp.style.height = "auto";
      inp.style.height = Math.min(inp.scrollHeight, 112) + "px";
    };
    inp.addEventListener("input", resizeInp);

    const doSend = async () => {
      const txt = inp.value.trim();
      const hasImages = state.pendingImages.some((p) => p.status === "ready" || p.status === "error");
      if (!txt && !hasImages) return;
      if (txt) {
        inp.value = "";
        resizeInp();
        // Сразу показываем своё сообщение, не ждём ответа сервера
        const j = { id: `local-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, text: txt, ts: Date.now(), inFlight: true };
        state.justSent.push(j);
        renderActive(true, true);
        try {
          const sentRes = await api(`/api/chats/${chatId}/messages`, { method: "POST", body: { text: txt }, timeout: 45000 });
          j.inFlight = false;
          haptic("ok");
          const cMsg = sentRes && sentRes.message;
          if (cMsg && state.activeChatId === chatId) {
            state.justSent = state.justSent.filter((x) => x !== j);
            state.confirmedLocalMsgs = (state.confirmedLocalMsgs || []).filter((x) => Date.now() - (x.savedAt || 0) < 15000);
            state.confirmedLocalMsgs.push({ chatId, msg: cMsg, savedAt: Date.now() });
            const arr = state.activeChatMsgs || [];
            if (!cMsg.id || !arr.some((m) => Number(m.id) === Number(cMsg.id))) {
              state.activeChatMsgs = [...arr, cMsg];
            }
            renderActive(true, true);
            refreshActiveChat(!state.activeChatLoaded, true);
          } else {
            await refreshActiveChat(true);
          }
        } catch (e) {
          j.inFlight = false;
          // Перед откатом проверяем, не дошло ли сообщение до FunPay при таймауте прокси
          let delivered = false;
          try {
            const checkData = await refreshActiveChat(false, true, { swr: false, fast: true });
            const msgsAfter = (checkData && Array.isArray(checkData.messages)) ? checkData.messages : state.activeChatMsgs;
            delivered = (msgsAfter || []).slice(-6).some((m) => m.from_me && normTxt(m.text) === normTxt(txt));
          } catch (_) {}
          state.justSent = state.justSent.filter((x) => x !== j);
          if (delivered) {
            haptic("ok");
          } else {
            if (!inp.value.trim()) {
              inp.value = txt;
              resizeInp();
            }
            haptic("err");
            toast(`⚠️ ${e.message}`);
          }
          renderActive(true, true);
        }
      }
      if (hasImages) await sendPendingImages();
    };
    $("btn-send").onclick = doSend;
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (inp.value.trim() || state.pendingImages.some((p) => p.status === "ready" || p.status === "error")) doSend();
      }
    });
    $("btn-attach").onclick = () => $("chat-file").click();

    // ---- Фото: предпросмотр → отправка. Файлы можно выбрать, вставить из буфера или перетащить ----
    const takeFiles = (files) => {
      const imgs = Array.from(files || []).filter((f) => f && /^image\//.test(f.type));
      if (!imgs.length) return;
      if (state.activeChatId !== chatId) return;
      addPendingImages(imgs.slice(0, 6));
      haptic("light");
    };
    $("chat-file").onchange = (e) => {
      const fs = e.target.files;
      e.target.value = "";
      takeFiles(fs);
    };
    inp.addEventListener("paste", (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && files.length) {
        e.preventDefault();
        takeFiles(files);
      }
    });
    if (!view.dataset.dropBound) {
      view.dataset.dropBound = "1";
      const hasFiles = (e) => Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files"));
      view.addEventListener("dragover", (e) => {
        if (!state.activeChatId || !hasFiles(e)) return;
        e.preventDefault();
        view.querySelector(".composer").classList.add("drag-over");
      });
      view.addEventListener("dragleave", (e) => {
        const c = view.querySelector(".composer");
        if (c) c.classList.remove("drag-over");
      });
      view.addEventListener("drop", (e) => {
        const c = view.querySelector(".composer");
        if (c) c.classList.remove("drag-over");
        if (state.activeChatId && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          e.preventDefault();
          takeFiles(e.dataTransfer.files);
        }
      });
    }
    $("btn-presets").onclick = () => {
      const presets = (state.bootstrap && state.bootstrap.presets) || [];
      if (!presets.length) return toast("Шаблоны не заданы");
      openModal("⚡ Быстрые ответы", presets.map((p, i) => {
        const lbl = typeof p === "string" ? `Шаблон ${i + 1}` : (p.label || `Шаблон ${i + 1}`);
        const txt = typeof p === "string" ? p : (p.text || "");
        return `<button class="btn secondary" style="margin-bottom:8px;text-align:left;font-weight:400" data-pi="${i}"><div style="font-weight:600;margin-bottom:2px">${esc(lbl)}</div><div class="small muted">${esc(txt)}</div></button>`;
      }).join(""), (body) => {
        body.querySelectorAll("button").forEach((b) => {
          b.onclick = () => {
            const p = presets[Number(b.dataset.pi)];
            inp.value = typeof p === "string" ? p : (p.text || "");
            resizeInp();
            closeModal();
            inp.focus();
          };
        });
      });
    };

    const chatOpenToken = (state.chatOpenSeq = (state.chatOpenSeq || 0) + 1);
    if (hasLocalCache) {
      state.activeChatMsgs = cachedChat.messages;
      renderActive(true, true);
    }

    // Открытый чат начинает живой опрос сразу, не дожидаясь первого ответа (чтобы при сбое не зависал на 28 с)
    state.chatInitInFlight = chatOpenToken;
    startLiveRefresh(
      () => refreshActiveChat(!state.activeChatLoaded, state.activeChatLoaded, { fast: true }),
      LIVE.chat,
      () => Boolean(state.chatFetchInFlight || state.chatInitInFlight === chatOpenToken),
      () => state.activeChatId === chatId
    );

    const firstRes = await refreshActiveChat(!hasLocalCache, hasLocalCache, { swr: !hasLocalCache, fast: true, token: chatOpenToken, timeoutMs: hasLocalCache ? 16000 : 12000 });
    if (state.chatInitInFlight === chatOpenToken) state.chatInitInFlight = 0;
    if (state.activeChatId !== chatId || state.chatOpenSeq !== chatOpenToken) return;
    if (firstRes && firstRes.stale) {
      refreshActiveChat(false, true, { swr: false, fast: true, token: chatOpenToken });
    } else if (!firstRes && !state.activeChatLoaded) {
      setTimeout(() => {
        if (state.activeChatId === chatId && state.chatOpenSeq === chatOpenToken && !state.activeChatLoaded && !state.chatFetchInFlight) {
          refreshActiveChat(false, false, { swr: false, fast: true, token: chatOpenToken, timeoutMs: 16000 });
        }
      }, 700);
    }
  }

  // ---- Прикреплённые фото: панель предпросмотра над полем ввода ----
  function addPendingImages(files) {
    const first = state.pendingImages.length === 0;
    files.forEach((file) => {
      state.pendingImages.push({
        id: `img-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        file,
        url: URL.createObjectURL(file),
        status: "ready",
        error: "",
        payload: null,
      });
    });
    drawAttachBar();
    if (first) toast("Фото прикреплено — проверь превью и нажми «Отправить»", 2600);
  }

  function removePendingImage(id) {
    const idx = state.pendingImages.findIndex((p) => p.id === id);
    if (idx < 0 || state.pendingImages[idx].status === "sending") return;
    URL.revokeObjectURL(state.pendingImages[idx].url);
    state.pendingImages.splice(idx, 1);
    drawAttachBar();
    renderActive(true, true);
  }

  function drawAttachBar() {
    const bar = $("attach-bar");
    if (!bar) return;
    const items = state.pendingImages;
    if (!items.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    bar.classList.remove("hidden");
    const busy = items.some((p) => p.status === "sending");
    const toSend = items.filter((p) => p.status === "ready" || p.status === "error").length;
    bar.innerHTML = `
      <div class="attach-thumbs">${items.map((p) => `
        <div class="attach-thumb ${p.status}" data-pid="${p.id}" title="${esc(p.status === "error" ? p.error : "Открыть превью")}">
          <img src="${p.url}" alt="" decoding="async" />
          ${p.status === "sending" ? `<span class="attach-spin"></span>` : ""}
          ${p.status === "sent" ? `<span class="attach-ok">✓</span>` : ""}
          ${p.status === "error" ? `<span class="attach-err">!</span>` : ""}
          ${p.status !== "sending" ? `<button class="attach-x" data-px="${p.id}" title="Убрать">✕</button>` : ""}
        </div>`).join("")}</div>
      <div class="attach-actions">
        <button class="chip-btn" id="attach-clear">Убрать все</button>
        <button class="chip-btn primary" id="attach-send" ${busy || !toSend ? "disabled" : ""}>${SVG_ICONS.send}<span>${toSend ? `Отправить (${toSend})` : "Отправлено"}</span></button>
      </div>`;
    bar.querySelectorAll(".attach-thumb").forEach((el) => {
      el.onclick = () => {
        const p = state.pendingImages.find((x) => x.id === el.dataset.pid);
        if (!p) return;
        if (p.status === "error") { sendPendingImages(); return; }
        openLightbox(p.url);
      };
    });
    bar.querySelectorAll("[data-px]").forEach((b) => { b.onclick = (e) => { e.stopPropagation(); removePendingImage(b.dataset.px); }; });
    const clear = $("attach-clear");
    if (clear) clear.onclick = () => { state.pendingImages.slice().forEach((p) => removePendingImage(p.id)); };
    const send = $("attach-send");
    if (send) send.onclick = () => sendPendingImages();
  }

  async function sendPendingImages() {
    const chatId = state.activeChatId;
    if (!chatId) return;
    for (const p of state.pendingImages.slice()) {
      if (p.status !== "ready" && p.status !== "error") continue;
      if (state.activeChatId !== chatId) return;
      p.status = "sending";
      p.error = "";
      p.afterId = lastChatMsgId();
      drawAttachBar();
      renderActive(true, true);
      try {
        const upRes = await uploadPendingImage(chatId, p);
        p.status = "sent";
        p.sentAt = Date.now();
        haptic("ok");
        const cMsg = upRes && upRes.message;
        if (cMsg && cMsg.id) {
          p.settled = true;
          if (state.activeChatId === chatId) {
            state.confirmedLocalMsgs = (state.confirmedLocalMsgs || []).filter((x) => Date.now() - (x.savedAt || 0) < 15000);
            state.confirmedLocalMsgs.push({ chatId, msg: cMsg, savedAt: Date.now() });
            const arr = state.activeChatMsgs || [];
            if (!arr.some((m) => Number(m.id) === Number(cMsg.id))) {
              state.activeChatMsgs = [...arr, cMsg];
            }
            refreshActiveChat(false, true);
          }
        } else {
          await settleSentImage(chatId, p);
        }
      } catch (err) {
        p.status = "error";
        p.error = err.message;
        haptic("err");
        toast(`⚠️ Фото не отправлено: ${err.message}`, 5000);
      }
      if (state.activeChatId === chatId) {
        drawAttachBar();
        renderActive(true, true);
      }
    }
    setTimeout(clearSentImages, 1500);
  }

  async function uploadPendingImage(chatId, p) {
    if (!p.payload) p.payload = await compressImageToBase64(p.file);
    const post = () => api(`/api/chats/${chatId}/image`, {
      method: "POST",
      body: { image_base64: p.payload.base64, filename: p.payload.filename },
      timeout: 90000,
    });
    try {
      return await post();
    } catch (err) {
      if (!(err.data && err.data.retry_png) || p.triedPng) throw err;
      // FunPay не принял JPEG — пересобираем то же фото в PNG и пробуем ещё раз
      p.triedPng = true;
      p.payload = await compressImageToBase64(p.file, 1280, 0.9, "png");
      return await post();
    }
  }

  // Ждём, пока отправленное фото появится в истории FunPay, — тогда убираем «оптимистичный» пузырь
  async function settleSentImage(chatId, p) {
    for (let i = 0; i < 3; i++) {
      await refreshActiveChat(true);
      const lastImg = (state.activeChatMsgs || []).filter((m) => m.from_me && m.image).slice(-1)[0];
      if (lastImg && Number(lastImg.id) > Number(p.afterId || 0)) {
        p.settled = true;
        return true;
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    return false;
  }

  function clearSentImages() {
    const now = Date.now();
    let changed = false;
    state.pendingImages.slice().forEach((p) => {
      if (p.status === "sent" && (p.settled || now - (p.sentAt || 0) > 8000)) {
        URL.revokeObjectURL(p.url);
        state.pendingImages.splice(state.pendingImages.indexOf(p), 1);
        changed = true;
      }
    });
    if (changed) {
      drawAttachBar();
      renderActive(true, true);
    }
  }

  async function refreshActiveChat(scrollBottom = false, silent = false, opts = {}) {
    const cid = state.activeChatId;
    if (!cid || !state.subView || state.subView.type !== "chat" || Number(state.subView.chatId) !== Number(cid)) return null;
    const swr = Boolean(opts && opts.swr);
    const fast = opts && opts.fast !== undefined ? Boolean(opts.fast) : true;
    const openTok = opts && opts.token;
    const reqTimeout = Number((opts && opts.timeoutMs) || (silent ? 16000 : 22000));
    const qsParts = [];
    if (fast) qsParts.push("fast=1");
    if (swr) qsParts.push("swr=1");
    const qStr = qsParts.length ? `?${qsParts.join("&")}` : "";
    if (!swr) state.chatFetchInFlight = (state.chatFetchInFlight || 0) + 1;
    try {
      const data = await api(`/api/chats/${cid}/messages${qStr}`, { timeout: reqTimeout });
      if (state.activeChatId !== cid || !state.subView || state.subView.type !== "chat" || Number(state.subView.chatId) !== Number(cid) || !$("msg-list")) return null;
      if (openTok && state.chatOpenSeq && openTok !== state.chatOpenSeq) return null;
      state.activeChatLoaded = true;
      state.activeChatLoadError = "";
      state.activeChatName = data.chat_name || state.activeChatName;
      if (data.avatar) state.activeChatAvatar = data.avatar;
      const avSig = `${state.activeChatName}|${state.activeChatAvatar || ""}`;
      if (topAvatar && avSig !== state.topAvatarSig) {
        state.topAvatarSig = avSig;
        topAvatar.innerHTML = renderAvatar(state.activeChatName, state.activeChatAvatar || "", 36);
        topAvatar.classList.remove("hidden");
      }
      const subParts = [];
      if (data.online) subParts.push("🟢 В сети");
      else if (data.online_status) subParts.push(`⚪ ${data.online_status}`);
      if (data.tag) subParts.push(`${data.tag_emoji || "🏷"} ${data.tag_label || NOTE_TAG_LABEL[data.tag] || data.tag}`);
      if (data.escalated) subParts.push("SOS • зовёт продавца");
      if (data.ai_paused_sec > 0) subParts.push(`AI на паузе ${Math.ceil(data.ai_paused_sec / 60)} мин`);
      if (data.ai_muted_sec > 0) subParts.push(`AI замьючен`);
      if (data.banned) subParts.push("Забанен");
      if (data.stale && !subParts.length) subParts.push("Обновляю...");
      state.activeChatNote = { note: data.note || "", tag: data.tag || "", tag_label: data.tag_label || "" };
      state.activeChatMeta = {
        banned: Boolean(data.banned),
        online: Boolean(data.online),
        online_status: data.online_status || "",
        last_seen_ts: Number(data.last_seen_ts || 0),
        ai_paused_sec: Number(data.ai_paused_sec || 0),
        ai_muted_sec: Number(data.ai_muted_sec || 0),
        escalated: Boolean(data.escalated),
        note: data.note || "",
        tag: data.tag || "",
        tag_label: data.tag_label || "",
        tag_emoji: data.tag_emoji || "",
      };
      topTitle.textContent = state.activeChatName;
      topSub.textContent = subParts.join(" • ") || "FunPay чат";

      const prevCount = state.activeChatMsgs.length;
      const prevLastId = lastChatMsgId();
      const srvMsgs = Array.isArray(data.messages) ? data.messages.slice() : [];
      const srvIds = new Set(srvMsgs.map((m) => Number(m.id || 0)).filter((x) => x > 0));
      const nowMs = Date.now();
      state.confirmedLocalMsgs = (state.confirmedLocalMsgs || []).filter((x) => {
        if (nowMs - (x.savedAt || 0) >= 15000) return false;
        if (Number(x.chatId) === Number(cid) && x.msg && Number(x.msg.id || 0) > 0 && srvIds.has(Number(x.msg.id))) {
          return false;
        }
        return true;
      });
      state.confirmedLocalMsgs.forEach((x) => {
        if (Number(x.chatId) === Number(cid) && x.msg) {
          srvMsgs.push(x.msg);
        }
      });
      state.activeChatMsgs = srvMsgs;
      setCached(`chat:${cid}`, { ...data, stale: false, messages: srvMsgs });
      const hasNewMsg = !prevCount && state.activeChatMsgs.length > 0;
      renderActive(scrollBottom || hasNewMsg);
      return data;
    } catch (e) {
      if (state.activeChatId === cid && !state.activeChatLoaded) {
        state.activeChatLoadError = e.message || "Ошибка сети";
        if (topSub && topSub.textContent === "Обновляю...") topSub.textContent = "⚠️ Нет ответа • повторяю...";
        renderActive(false, true);
      } else if (state.activeChatId === cid && topSub && topSub.textContent === "Обновляю...") {
        topSub.textContent = "FunPay чат";
      }
      if (!silent && !state.activeChatMsgs.length) toast(`⚠️ ${e.message}`);
      return null;
    } finally {
      if (!swr) state.chatFetchInFlight = Math.max(0, (state.chatFetchInFlight || 1) - 1);
    }
  }

  async function openChatOrdersDrawer(chatId, buyerName) {
    const cleanBuyer = buyerName && !String(buyerName).startsWith("Chat #") ? buyerName : "";
    openModal(`🔑 Данные заказов — ${cleanBuyer || `#${chatId}`}`, `<div class="center-msg">Ищу заказы и данные аккаунта...</div>`);
    try {
      const data = await api(`/api/chats/${chatId}/orders?buyer=${encodeURIComponent(cleanBuyer)}&force=1&_=${Date.now()}`);
      const orders = data.orders || [];
      const resolvedBuyer = data.buyer || cleanBuyer || `#${chatId}`;
      const body = $("modal-body");
      const titleEl = $("modal-sheet")?.querySelector(".modal-title");
      if (titleEl && orders.length) titleEl.textContent = `🔑 Заказы (${orders.length}) — ${resolvedBuyer}`;
      if (!body) return;
      if (!orders.length) {
        body.innerHTML = `<div class="center-msg">Заказов от <b>${esc(resolvedBuyer)}</b> пока не найдено (возможно, это предпродажный диалог).</div>
          <div style="text-align:center;margin-top:8px"><button class="chip-btn" id="ord-refresh">🔄 Обновить</button></div>`;
        if ($("ord-refresh")) $("ord-refresh").onclick = () => openChatOrdersDrawer(chatId, resolvedBuyer);
        return;
      }
      body.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <span class="small muted">Найдено заказов: <b>${orders.length}</b></span>
          <button class="chip-btn" id="ord-refresh">🔄 Обновить</button>
        </div>
      ` + orders.map((o) => {
        const credsHtml = (o.credentials || []).map((c) => `
          <div class="cred-box">
            ${c.nick ? `<div class="cred-line"><div><div class="small muted">Ник</div><div class="cred-val">${esc(c.nick)}</div></div><button class="copy-btn" data-copy="${esc(c.nick)}" data-lbl="Ник скопирован">Копировать</button></div>` : ""}
            ${c.password ? `<div class="cred-line"><div><div class="small muted">Пароль</div><div class="cred-val">${esc(c.password)}</div></div><button class="copy-btn" data-copy="${esc(c.password)}" data-lbl="Пароль скопирован">Копировать</button></div>` : ""}
            ${c.server ? `<div class="cred-line"><div><div class="small muted">Сервер</div><div class="cred-val">${esc(c.server)}</div></div><button class="copy-btn" data-copy="${esc(c.server)}" data-lbl="Сервер скопирован">Копировать</button></div>` : ""}
            ${!c.nick && !c.password && c.raw ? `<div class="cred-val">${esc(c.raw)}</div>` : ""}
          </div>`).join("");
        return `
          <div class="card" style="margin:0 0 10px">
            <div class="card-title">#${esc(o.id)} <span class="tag ok">${esc(o.status || "Заказ")}</span></div>
            <div class="small muted">${esc(o.title || "")}${o.price ? ` • ${o.price} ₽` : ""}</div>
            ${credsHtml || `<div class="small muted" style="margin-top:6px">Данные автовыдачи не распарсились — открой заказ целиком.</div>`}
            <div class="row-actions">
              ${o.id !== "CHAT" ? `<button class="chip-btn primary" data-open-ord="${esc(o.id)}">📦 Открыть заказ #${esc(o.id)}</button>` : ""}
            </div>
          </div>`;
      }).join("");
      if ($("ord-refresh")) $("ord-refresh").onclick = () => openChatOrdersDrawer(chatId, resolvedBuyer);
      body.querySelectorAll("[data-copy]").forEach((b) => { b.onclick = () => copyText(b.dataset.copy, b.dataset.lbl); });
      body.querySelectorAll("[data-open-ord]").forEach((b) => {
        b.onclick = () => {
          const retChat = {
            type: "chat",
            chatId: Number(chatId),
            chatName: resolvedBuyer,
            chatAvatar: state.activeChatAvatar || "",
            prevReturnTo: state.subView && state.subView.returnTo ? state.subView.returnTo : null,
          };
          closeModal();
          openOrderDetail(b.dataset.openOrd, false, false, retChat);
        };
      });
    } catch (e) {
      if ($("modal-body")) $("modal-body").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  function syncChatBanCache(chatId, isBanned) {
    const cidNum = Number(chatId);
    if (state.activeChatMeta) state.activeChatMeta.banned = Boolean(isBanned);
    if (Array.isArray(state.chats)) {
      state.chats = state.chats.map((c) => (Number(c.id) === cidNum ? { ...c, banned: Boolean(isBanned) } : c));
    }
    const cachedChat = getCached(`chat:${chatId}`);
    if (cachedChat && typeof cachedChat === "object") {
      cachedChat.banned = Boolean(isBanned);
      setCached(`chat:${chatId}`, cachedChat);
    }
    invalidateCachePrefix("chats:");
  }

  function openChatActionsModal(chatId, buyerName) {
    const cachedChat = getCached(`chat:${chatId}`) || {};
    const listHit = (state.chats || []).find((x) => Number(x.id) === Number(chatId)) || {};
    const meta = {
      banned: Boolean(state.activeChatMeta?.banned ?? cachedChat.banned ?? listHit.banned),
      ai_paused_sec: Number(state.activeChatMeta?.ai_paused_sec ?? cachedChat.ai_paused_sec ?? 0),
      ai_muted_sec: Number(state.activeChatMeta?.ai_muted_sec ?? cachedChat.ai_muted_sec ?? 0),
      escalated: Boolean(state.activeChatMeta?.escalated ?? cachedChat.escalated),
      note: state.activeChatMeta?.note ?? state.activeChatNote?.note ?? cachedChat.note ?? "",
      tag: state.activeChatMeta?.tag ?? state.activeChatNote?.tag ?? cachedChat.tag ?? "",
      tag_label: state.activeChatMeta?.tag_label ?? state.activeChatNote?.tag_label ?? cachedChat.tag_label ?? "",
      tag_emoji: state.activeChatMeta?.tag_emoji ?? cachedChat.tag_emoji ?? "",
    };
    const isPaused = meta.ai_paused_sec > 0;
    const isMuted = meta.ai_muted_sec > 0;
    const hasNote = Boolean((meta.note || "").trim() || meta.tag);
    const pills = [];
    if (meta.banned) pills.push(`<span class="action-pill danger">🚫 Покупатель в бане</span>`);
    if (isPaused) pills.push(`<span class="action-pill warn">⏸ Пауза AI (${Math.ceil(meta.ai_paused_sec / 60)} мин)</span>`);
    if (isMuted) pills.push(`<span class="action-pill warn">🔇 AI замьючен (${Math.ceil(meta.ai_muted_sec / 60)} мин)</span>`);
    if (!meta.banned && !isPaused && !isMuted) pills.push(`<span class="action-pill ok">🟢 AI активен</span>`);
    if (meta.escalated) pills.push(`<span class="action-pill danger">🆘 Зовёт продавца</span>`);
    if (hasNote) {
      const tagTxt = meta.tag ? `${meta.tag_emoji || "🏷"} ${esc(meta.tag_label || NOTE_TAG_LABEL[meta.tag] || meta.tag)}` : "📝 Есть заметка";
      pills.push(`<span class="action-pill">${tagTxt}</span>`);
    }

    const aiPausedOrMuted = isPaused || isMuted || meta.escalated;
    const banBtnClass = meta.banned ? "btn success" : "btn danger";
    const banBtnText = meta.banned ? "✅ Разбанить покупателя" : "🚫 Забанить покупателя";
    const banHint = meta.banned
      ? "Сейчас бот игнорирует сообщения и не шлёт уведомления по этому покупателю."
      : "После бана бот перестанет отвечать этому покупателю и присылать уведомления.";

    openModal(`Действия — ${buyerName}`, `
      <div class="action-status-bar">${pills.join("")}</div>
      <div class="action-section">
        <div class="action-section-title">🤖 Автоответчик AI</div>
        <div class="action-grid-2">
          <button class="btn secondary ${isPaused ? "is-active" : ""}" data-ai="pause">⏸ Пауза 30 мин</button>
          <button class="btn secondary ${isMuted ? "is-active" : ""}" data-ai="mute">🔇 Мьют 1 час</button>
        </div>
        <button class="btn ${aiPausedOrMuted ? "success" : "secondary"}" style="margin-top:8px" data-ai="resume">▶️ Включить / сбросить паузу AI</button>
      </div>
      <div class="action-section">
        <div class="action-section-title">💬 Чат и заказы</div>
        <div class="action-grid-2">
          <button class="btn secondary ${hasNote ? "is-active" : ""}" id="btn-chat-note">📝 ${hasNote ? "Изм. заметку" : "Заметка / метка"}</button>
          <button class="btn secondary" id="btn-chat-refund">💸 Возврат заказа</button>
        </div>
        <a class="btn secondary" style="margin-top:8px;text-align:center;text-decoration:none" target="_blank" href="https://funpay.com/chat/?node=${chatId}">🔗 Открыть переписку на FunPay</a>
      </div>
      <div class="action-section">
        <div class="action-section-title">🛡 Модерация</div>
        <button class="${banBtnClass}" id="btn-ban-toggle">${banBtnText}</button>
        <div class="action-hint">${banHint}</div>
      </div>`, (body) => {
      $("btn-chat-note").onclick = () => {
        const cur = state.activeChatNote || {};
        openChatNoteModal(chatId, buyerName, cur);
      };
      $("btn-chat-refund").onclick = () => openLastOrderRefundModal(chatId, buyerName);
      body.querySelectorAll("[data-ai]").forEach((b) => {
        b.onclick = async () => {
          b.disabled = true;
          try {
            const act = b.dataset.ai;
            const res = await api(`/api/chats/${chatId}/ai`, { method: "POST", body: { action: act } });
            if (state.activeChatMeta && res) {
              state.activeChatMeta.ai_paused_sec = Number(res.ai_paused_sec || 0);
              state.activeChatMeta.ai_muted_sec = Number(res.ai_muted_sec || 0);
              if (act === "resume") state.activeChatMeta.escalated = false;
            }
            toast(act === "resume" ? "▶️ AI снова активен" : act === "pause" ? "⏸ AI на паузе 30 мин" : "🔇 AI замьючен на 1 час");
            closeModal();
            refreshActiveChat(false);
          } catch (e) {
            b.disabled = false;
            toast(`⚠️ ${e.message}`);
          }
        };
      });
      $("btn-ban-toggle").onclick = async () => {
        const btn = $("btn-ban-toggle");
        const targetBanned = !meta.banned;
        if (btn) btn.disabled = true;
        try {
          await api(`/api/chats/${chatId}/ban`, { method: "POST", body: { banned: targetBanned, name: buyerName } });
          syncChatBanCache(chatId, targetBanned);
          toast(targetBanned ? "🚫 Покупатель забанен" : "✅ Покупатель разбанен");
          closeModal();
          refreshActiveChat(false);
        } catch (e) {
          if (btn) btn.disabled = false;
          toast(`⚠️ ${e.message}`);
        }
      };
    });
  }

  // ==================== TAB 2: ORDERS ====================
  async function renderOrdersTab(force = false) {
    setHeader("Заказы", "Продажи и покупки", `<button class="icon-btn" id="ord-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("ord-ref").onclick = async () => {
      const btn = $("ord-ref");
      if (btn) btn.classList.add("spinning");
      try {
        await loadOrders(true, Boolean(state.ordersList && state.ordersList.length), true);
      } finally {
        if ($("ord-ref")) $("ord-ref").classList.remove("spinning");
      }
    };

    setViewHtml(`
      <div class="sticky-tools">
        <div class="pills" style="padding-top:0;margin-bottom:8px">
          <button class="pill ${state.ordersType === "sales" ? "active" : ""}" data-t="sales">💰 Продажи</button>
          <button class="pill ${state.ordersType === "purchases" ? "active" : ""}" data-t="purchases">🛍 Покупки</button>
        </div>
        ${searchBoxHtml("ord-q", "Поиск: #заказ, ник, пароль, сервер, покупатель...", state.ordersQuery)}
        <div class="pills pills-wrap">
          <button class="pill ${state.ordersState === "" ? "active" : ""}" data-s="">Все</button>
          <button class="pill ${state.ordersState === "paid" ? "active" : ""}" data-s="paid">Оплачен</button>
          <button class="pill ${state.ordersState === "closed" ? "active" : ""}" data-s="closed">Закрыт</button>
          <button class="pill ${state.ordersState === "refunded" ? "active" : ""}" data-s="refunded">Возврат</button>
        </div>
      </div>
      <div id="orders-list"><div class="center-msg">Загружаю заказы...</div></div>
    `, true);
    bindSearchBox(
      "ord-q",
      (v) => { state.ordersQuery = v; },
      () => drawOrdersList($("orders-list")),
      () => loadOrders(false),
      280
    );
    view.querySelectorAll("[data-t]").forEach((b) => {
      b.onclick = () => { state.ordersType = b.dataset.t; renderOrdersTab(false); };
    });
    view.querySelectorAll("[data-s]").forEach((b) => {
      b.onclick = () => { state.ordersState = b.dataset.s; renderOrdersTab(false); };
    });
    await loadOrders(force);
    // Новые заказы и смена статусов появляются в списке сами
    startLiveRefresh(() => loadOrders(false, true), LIVE.orders, typingGuard, onTab("orders"));
  }

  function drawOrdersList(box) {
    if (!box) return;
    const q = state.ordersQuery.trim();
    const cKey = `orders:${state.ordersType}:${state.ordersState}`;
    if (!q && state.ordersSearchResult) {
      const snap = (state.ordersFullByKey && state.ordersFullByKey[cKey]) || getCached(cKey);
      if (snap && Array.isArray(snap.orders)) {
        state.ordersList = snap.orders;
        state.ordersSearchResult = false;
      }
    }
    const list = (state.ordersList || []).filter((o) => {
      if (!q) return true;
      const hay = [o.id, o.description, o.buyer, o.seller, o.date, o.status_text, o.creds_preview].filter(Boolean).join(" ");
      return searchMatch(hay, q);
    });
    if (!list.length) {
      const hintBtn = (q && state.ordersState !== "")
        ? `<div style="margin-top:10px"><button id="ord-search-all" class="chip-btn" type="button">🔎 Искать во «Все»</button></div>`
        : "";
      redrawStable(box, `none:${state.ordersState}:${q}`, `<div class="center-msg">Заказов не найдено${hintBtn}</div>`);
      if ($("ord-search-all")) {
        $("ord-search-all").onclick = () => { state.ordersState = ""; renderOrdersTab(false); };
      }
      return;
    }
    const changed = redrawStable(box, JSON.stringify([state.ordersType, q, list]), list.map((o) => {
      const stCls = o.state === "paid" ? "pause" : (o.state === "refunded" ? "esc" : "ok");
      const stLbl = o.status_text || (o.state === "paid" ? "Оплачен" : o.state === "refunded" ? "Возврат" : "Закрыт");
      const who = state.ordersType === "sales" ? o.buyer : o.seller;
      return `
        <div class="card" data-oid="${esc(o.id)}" style="cursor:pointer">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <div class="card-title">#${esc(o.id)} <span class="tag ${stCls}">${esc(stLbl)}</span></div>
            <div style="font-weight:700">${esc(o.price)} ${esc(o.currency || "")}</div>
          </div>
          <div class="small" style="margin:3px 0">${esc(o.description)}</div>
          <div class="small muted">${esc(who)} • ${esc(o.date)}${o.creds_preview ? ` • 🔑 ${esc(o.creds_preview)}` : ""}</div>
        </div>`;
    }).join(""));
    if (!changed) return;
    box.querySelectorAll("[data-oid]").forEach((el) => {
      el.onclick = () => openOrderDetail(el.dataset.oid);
    });
  }

  async function loadOrders(force = false, silent = false, manualToast = false) {
    const box = $("orders-list");
    if (!box) return;
    const reqType = state.ordersType;
    const reqState = state.ordersState;
    const reqQuery = state.ordersQuery;
    const reqSeq = (state.ordersLoadSeq = (state.ordersLoadSeq || 0) + 1);
    const qTrim = reqQuery.trim();
    const cKey = `orders:${reqType}:${reqState}`;
    const cached = !force && !qTrim ? getCached(cKey) : null;
    if (cached && !silent) {
      state.ordersSearchResult = false;
      state.ordersFullByKey = state.ordersFullByKey || {};
      state.ordersFullByKey[cKey] = cached;
      state.ordersList = cached.orders || [];
      drawOrdersList(box);
    }
    try {
      const d = await api(`/api/orders?type=${reqType}&state=${reqState}&q=${encodeURIComponent(reqQuery)}&refresh=${force ? 1 : 0}`, { timeout: silent ? 20000 : 45000 });
      if (!qTrim) {
        setCached(cKey, d);
        state.ordersFullByKey = state.ordersFullByKey || {};
        state.ordersFullByKey[cKey] = d;
      }
      if (reqSeq !== state.ordersLoadSeq) return;
      if (state.tab === "orders" && !state.subView && state.ordersType === reqType && state.ordersState === reqState && state.ordersQuery === reqQuery) {
        state.ordersSearchResult = Boolean(qTrim);
        state.ordersList = d.orders || [];
        drawOrdersList($("orders-list"));
      }
      if (manualToast) toast("✅ Заказы обновлены", 1400);
    } catch (e) {
      if (manualToast) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached && $("orders-list")) {
        redrawStable($("orders-list"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
      }
    }
  }

  // В карточке заказа черновик ответа на отзыв: не перерисовываем, пока он не сохранён
  function orderDraftGuard() {
    if (typingGuard()) return true;
    const ta = $("rev-reply-txt");
    return Boolean(ta && ta.value !== (ta.dataset.orig || ""));
  }

  async function openOrderDetail(orderId, silent = false, manualForce = false, returnTo = null) {
    const savedReturnTo = returnTo || (state.subView && state.subView.type === "order" ? state.subView.returnTo : null);
    if (!silent) {
      haptic("light");
      stopPolling();
      state.activeChatId = null;
      state.chatOpenSeq = (state.chatOpenSeq || 0) + 1;
      state.listScroll = view.scrollTop;
      state.subView = { type: "order", orderId, returnTo: savedReturnTo };
      view.classList.remove("chat-mode");
      setHeader(`Заказ #${orderId}`, "Загружаю детали...", `<button class="icon-btn" id="od-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, true);
      resetBoxHtml(view, `<div class="center-msg">Загружаю заказ #${esc(orderId)}...</div>`);
    }
    if (manualForce && $("od-ref")) $("od-ref").classList.add("spinning");
    const wasDescOpen = Boolean(silent && view.querySelector(".ord-desc-details") && view.querySelector(".ord-desc-details").open);
    try {
      const o = await api(`/api/orders/${encodeURIComponent(orderId)}`, { timeout: silent ? 25000 : 60000 });
      if (!state.subView || state.subView.type !== "order" || state.subView.orderId !== orderId) return;
      const oSig = JSON.stringify(o);
      if (manualForce) toast("✅ Заказ обновлён", 1400);
      // Фоновый опрос ничего не поменял — карточку (и её прокрутку) не трогаем
      if (silent && state.orderSig === oSig && $("btn-ord-ticket")) return;
      state.orderSig = oSig;
      setHeader(`Заказ #${o.id}`, `${o.status} • ${o.sum} ${o.currency}`, `<button class="icon-btn" id="od-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, true);
      if ($("od-ref")) $("od-ref").onclick = () => openOrderDetail(o.id, true, true, savedReturnTo);
      const credsHtml = (o.credentials || []).map((c) => `
        <div class="cred-box">
          ${c.nick ? `<div class="cred-line"><div><div class="small muted">Ник</div><div class="cred-val">${esc(c.nick)}</div></div><button class="copy-btn" data-copy="${esc(c.nick)}" data-lbl="Ник скопирован">Копировать</button></div>` : ""}
          ${c.password ? `<div class="cred-line"><div><div class="small muted">Пароль</div><div class="cred-val">${esc(c.password)}</div></div><button class="copy-btn" data-copy="${esc(c.password)}" data-lbl="Пароль скопирован">Копировать</button></div>` : ""}
          ${c.server ? `<div class="cred-line"><div><div class="small muted">Сервер</div><div class="cred-val">${esc(c.server)}</div></div><button class="copy-btn" data-copy="${esc(c.server)}" data-lbl="Сервер скопирован">Копировать</button></div>` : ""}
        </div>`).join("");

      const revTickets = Array.isArray(o.review_ticket_history) ? o.review_ticket_history : [];
      const revTicketsHtml = revTickets.length ? `
        <div class="row-actions" style="margin-top:8px">
          ${revTickets.map((tid) => `<button class="chip-btn" data-rev-tid="${Number(tid)}">🎫 Тикет #${Number(tid)}</button>`).join("")}
        </div>` : "";
      const revHtml = o.review ? `
        <div class="card">
          <div class="card-title">⭐ Отзыв (${"★".repeat(o.review.stars || 5)} ${o.review.stars || 5}/5)</div>
          <div style="margin:6px 0">${esc(o.review.text || "(без текста)")}</div>
          ${o.review.reply ? `<div class="cred-box"><div class="small muted">Твой ответ:</div><div>${esc(o.review.reply)}</div></div>` : ""}
          ${revTicketsHtml}
          <div class="field" style="margin-top:10px">
            <textarea id="rev-reply-txt" placeholder="Написать или изменить ответ на отзыв...">${esc(o.review.reply || "")}</textarea>
          </div>
          <div class="row-actions">
            <button class="chip-btn primary" id="btn-rev-save">💾 Сохранить ответ</button>
            ${Number(o.review.stars || 5) <= 4 ? `<button class="chip-btn warn" id="btn-rev-ai-ticket">🤖 Написать тикет ИИ</button>` : ""}
            ${o.review.reply ? `<button class="chip-btn danger" id="btn-rev-del">🗑 Удалить ответ</button>` : ""}
          </div>
        </div>` : "";

      const descHtml = o.full_description
        ? (o.full_description.length > 180
          ? `<details class="ord-desc-details"><summary>📄 Описание лота</summary><div class="small muted" style="margin-top:6px">${esc(o.full_description)}</div></details>`
          : `<div class="small muted" style="margin-top:8px">${esc(o.full_description)}</div>`)
        : "";

      const previewMsgs = Array.isArray(o.chat_preview) ? o.chat_preview : [];
      const chatPreviewHtml = (previewMsgs.length || o.chat_id) ? `
        <div class="card">
          <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span>💬 Переписка по заказу</span>
            ${previewMsgs.length ? `<span class="small muted">последние ${previewMsgs.length}</span>` : ""}
          </div>
          ${previewMsgs.length ? `
            <div class="ord-chat-list">
              ${previewMsgs.map((m) => {
                const cls = m.is_staff ? "staff" : (m.is_sys ? "sys" : (m.is_mine ? "mine" : "buyer"));
                const body = `${m.is_img ? "📸 [скриншот] " : ""}${m.text || ""}`.trim();
                return `
                  <div class="ord-chat-msg ${cls}">
                    <div class="ord-chat-meta">
                      <b>${esc(m.author || (m.is_mine ? "Вы" : o.buyer))}</b>
                      ${m.time ? `<span class="muted">${esc(m.time)}</span>` : ""}
                    </div>
                    <div class="ord-chat-txt">${esc(body)}</div>
                  </div>`;
              }).join("")}
            </div>` : `<div class="small muted">Сообщений в карточке заказа не найдено — открой полный чат.</div>`}
          ${o.chat_id ? `
            <div class="row-actions" style="margin-top:10px">
              <button class="chip-btn primary" id="btn-ord-chat-2">💬 Открыть весь чат и ответить</button>
            </div>` : ""}
        </div>` : "";

      setViewHtml(`
        <div class="card">
          <div class="card-title">${esc(o.title || "Заказ")}</div>
          <div class="card-row"><span class="muted">Покупатель</span><b>${esc(o.buyer)}</b></div>
          <div class="card-row"><span class="muted">Сумма</span><b>${o.sum} ${esc(o.currency)}</b></div>
          <div class="card-row"><span class="muted">Статус</span><b>${esc(o.status)}</b></div>
          <div class="row-actions">
            ${o.chat_id ? `<button class="chip-btn primary" id="btn-ord-chat">💬 Открыть чат</button>` : ""}
            <button class="chip-btn" id="btn-ord-ticket">🎫 Заявка в поддержку</button>
            ${o.status !== "REFUNDED" ? `<button class="chip-btn danger" id="btn-ord-refund">💸 Вернуть деньги</button>` : ""}
          </div>
          ${descHtml}
        </div>
        ${chatPreviewHtml}
        <div class="card">
          <div class="card-title">🔑 Данные аккаунта / автовыдача</div>
          ${credsHtml || `<div class="small muted">${o.raw_delivery ? esc(o.raw_delivery) : "Нет распарсенных данных"}</div>`}
        </div>
        <div class="card">
          <div class="card-title">📝 Заметка по заказу ${o.tag ? `<span class="tag ${o.tag === "done" ? "ok" : "pause"}">${esc(o.tag_emoji || "")} ${esc(o.tag_label || "")}</span>` : ""}</div>
          <div class="small ${o.note ? "" : "muted"}">${o.note ? esc(o.note) : "Заметки нет — добавь, например: «замена выдана 03.12, спор закрыт». ИИ видит её в чате покупателя."}</div>
          <div class="row-actions" style="margin-top:8px">
            <button class="chip-btn" id="btn-ord-note">📝 ${o.note || o.tag ? "Изменить заметку" : "Добавить заметку"}</button>
          </div>
        </div>
        ${revHtml}
      `);
      if (wasDescOpen && view.querySelector(".ord-desc-details")) {
        view.querySelector(".ord-desc-details").open = true;
      }
      view.querySelectorAll("[data-copy]").forEach((b) => { b.onclick = () => copyText(b.dataset.copy, b.dataset.lbl); });
      const goChat = () => openChat(Number(o.chat_id), o.buyer, "", { type: "order", orderId: o.id });
      if ($("btn-ord-chat")) $("btn-ord-chat").onclick = goChat;
      if ($("btn-ord-chat-2")) $("btn-ord-chat-2").onclick = goChat;
      $("btn-ord-ticket").onclick = () => openNewTicketModal(o.id, o.buyer);
      if ($("btn-ord-note")) {
        $("btn-ord-note").onclick = () => openNoteModal("orders", o.id, `заказ #${o.id}`, { note: o.note || "", tag: o.tag || "" }, () => openOrderDetail(o.id));
      }
      if ($("btn-ord-refund")) {
        $("btn-ord-refund").onclick = () => openModal("Подтвердить возврат", `
          <p>Вернуть покупателю <b>${esc(o.buyer)}</b> сумму <b>${o.sum} ${esc(o.currency)}</b> по заказу <b>#${esc(o.id)}</b>?</p>
          <div style="display:flex;gap:8px;margin-top:12px">
            <button class="btn secondary" id="rf-no">Отмена</button>
            <button class="btn danger" id="rf-yes">Да, вернуть</button>
          </div>`, () => {
          $("rf-no").onclick = closeModal;
          $("rf-yes").onclick = async () => {
            try {
              await api(`/api/orders/${o.id}/refund`, { method: "POST", body: { confirm: true } });
              haptic("ok");
              toast("✅ Возврат оформлен");
              closeModal();
              openOrderDetail(o.id);
            } catch (e) { haptic("err"); toast(`⚠️ ${e.message}`); }
          };
        });
      }
      if ($("btn-rev-save")) {
        $("btn-rev-save").onclick = async () => {
          try {
            await api(`/api/orders/${o.id}/review`, { method: "POST", body: { text: $("rev-reply-txt").value } });
            haptic("ok"); toast("✅ Ответ на отзыв сохранён"); openOrderDetail(o.id);
          } catch (e) { toast(`⚠️ ${e.message}`); }
        };
      }
      if ($("btn-rev-del")) {
        $("btn-rev-del").onclick = async () => {
          try {
            await api(`/api/orders/${o.id}/review`, { method: "DELETE" });
            haptic("ok"); toast("🗑 Ответ удалён"); openOrderDetail(o.id);
          } catch (e) { toast(`⚠️ ${e.message}`); }
        };
      }
      if ($("btn-rev-ai-ticket")) {
        $("btn-rev-ai-ticket").onclick = () => openReviewAiTicketModal(o.id, o.buyer, o.review, () => openOrderDetail(o.id));
      }
      view.querySelectorAll("[data-rev-tid]").forEach((b) => {
        b.onclick = () => openTicketDetail(Number(b.dataset.revTid));
      });
      if ($("rev-reply-txt")) $("rev-reply-txt").dataset.orig = $("rev-reply-txt").value;
      // Статус заказа и отзыв появляются сами, пока карточка открыта
      startLiveRefresh(
        () => openOrderDetail(orderId, true),
        LIVE.order,
        orderDraftGuard,
        () => Boolean(state.subView) && state.subView.type === "order" && state.subView.orderId === orderId,
      );
    } catch (e) {
      if (manualForce) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (silent) return;
      resetBoxHtml(view, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    } finally {
      if (manualForce && $("od-ref")) $("od-ref").classList.remove("spinning");
    }
  }

  // ==================== TAB 3: LOTS ====================
  async function renderLotsTab(force = false) {
    setHeader("Лоты • Black Russia", "Все слоты по Black Russia", `<button class="chip-btn primary" id="lot-new">${SVG_ICONS.plus}<span>Новый</span></button><button class="icon-btn" id="lot-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("lot-ref").onclick = async () => {
      const btn = $("lot-ref");
      if (btn) btn.classList.add("spinning");
      try {
        await loadLots(true, Boolean(state.lotsData && state.lotsData.lots && state.lotsData.lots.length), true);
      } finally {
        if ($("lot-ref")) $("lot-ref").classList.remove("spinning");
      }
    };
    $("lot-new").onclick = openNewLotPicker;

    setViewHtml(`
      <div class="sticky-tools">
        <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
          <button class="chip-btn success" id="btn-raise-all">⬆️ Поднять все</button>
          <button class="chip-btn" id="btn-bulk-price">💰 Массовая цена (<span id="sel-cnt">${state.lotsSelected.size}</span>)</button>
        </div>
        ${searchBoxHtml("lot-q", "Поиск: сервер, лот, #ID, цена, статус...", state.lotsQuery)}
        <div class="pills pills-wrap">
          <button class="pill ${state.lotsState === "all" ? "active" : ""}" data-ls="all">Все</button>
          <button class="pill ${state.lotsState === "active" ? "active" : ""}" data-ls="active">Активные</button>
          <button class="pill ${state.lotsState === "inactive" ? "active" : ""}" data-ls="inactive">Выключенные</button>
          <button class="pill ${state.lotsState === "empty" ? "active" : ""}" data-ls="empty">Пустые (0 шт)</button>
        </div>
      </div>
      <div id="lots-list"><div class="center-msg">Загружаю лоты Black Russia...</div></div>
    `, true);
    bindSearchBox("lot-q", (v) => { state.lotsQuery = v; }, drawLots);
    view.querySelectorAll("[data-ls]").forEach((p) => {
      p.onclick = () => { state.lotsState = p.dataset.ls; renderLotsTab(false); };
    });
    $("btn-raise-all").onclick = () => withBtnBusy($("btn-raise-all"), "⏳ Поднимаю...", async () => {
      try {
        const r = await api("/api/lots/raise", { method: "POST" });
        haptic("ok");
        toast(`⬆️ Поднято: ${r.raised}, на кулдауне: ${r.on_cooldown} из ${r.total}`);
      } catch (e) { toast(`⚠️ ${e.message}`); }
    });
    $("btn-bulk-price").onclick = openBulkPriceModal;

    await loadLots(force);
    // Лоты обновляются сами: проданные/удалённые исчезают, количество в шапке актуальное
    startLiveRefresh(() => loadLots(false, true), LIVE.lots, typingGuard, onTab("lots"));
  }

  async function loadLots(force = false, silent = false, manualToast = false) {
    if (!$("lots-list")) return;
    const cKey = `lots:br:${state.lotsState}`;
    const cached = !force ? getCached(cKey) : null;
    if (cached && !silent) {
      state.lotsData = cached;
      topSub.textContent = `Black Russia • ${cached.total} шт.`;
      drawLots();
    }
    try {
      const fresh = await api(`/api/lots?scope=br&state=${state.lotsState}&refresh=${force ? 1 : 0}`, { timeout: silent ? 25000 : 60000 });
      setCached(cKey, fresh);
      if (state.tab === "lots" && !state.subView) {
        state.lotsData = fresh;
        topSub.textContent = `Black Russia • ${fresh.total} шт.`;
        drawLots();
      }
      if (manualToast) toast("✅ Лоты обновлены", 1400);
    } catch (e) {
      if (manualToast) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached && $("lots-list")) {
        redrawStable($("lots-list"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
      }
    }
  }

  function drawLots() {
    const box = $("lots-list");
    if (!box) return;
    const q = state.lotsQuery.trim();
    const list = (state.lotsData.lots || []).filter((l) => {
      if (!q) return true;
      const nTitle = (l.node_title && l.node_title !== "Ваши предложения") ? l.node_title : "Аккаунты Black Russia";
      const hay = [
        l.title,
        l.server,
        nTitle,
        l.id,
        l.price,
        l.buyer_price_str,
        l.amount,
        l.active ? "активен" : "выкл выключен",
        l.is_empty ? "пустой 0 шт" : "",
      ].filter(Boolean).join(" ");
      return searchMatch(hay, q);
    });
    if (!list.length) {
      const hintBtn = (q && state.lotsState !== "all")
        ? `<div style="margin-top:10px"><button id="lot-search-all" class="chip-btn" type="button">🔎 Искать во «Все»</button></div>`
        : "";
      redrawStable(box, `none:${state.lotsState}:${q}`, `<div class="center-msg">Лотов Black Russia не найдено${hintBtn}</div>`);
      if ($("lot-search-all")) {
        $("lot-search-all").onclick = () => { state.lotsState = "all"; renderLotsTab(false); };
      }
      return;
    }
    const changed = redrawStable(box, JSON.stringify([q, [...state.lotsSelected], list.map((l) => [l.id, l.title, l.price, l.buyer_price_str, l.server, l.node_title, l.amount, l.active, l.is_empty])]), list.map((l) => {
      const nTitle = (l.node_title && l.node_title !== "Ваши предложения") ? l.node_title : "Аккаунты Black Russia";
      return `
      <div class="card card-clickable" style="display:flex;gap:10px;align-items:flex-start">
        <input type="checkbox" class="lot-check" data-chk="${l.id}" ${state.lotsSelected.has(l.id) ? "checked" : ""} />
        <div style="flex:1;min-width:0;cursor:pointer" data-edit-lot="${l.id}" data-node="${l.node_id}">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
            <div class="card-title" style="font-size:14px">${esc(l.title)}</div>
            <div style="text-align:right;white-space:nowrap;flex-shrink:0">
              <div style="font-weight:700">${esc(l.price)}</div>
              ${l.buyer_price_str ? `<div class="small muted" style="font-size:11px;margin-top:2px">Покуп.: <b style="color:var(--link)">${esc(l.buyer_price_str)}</b></div>` : ""}
            </div>
          </div>
          <div class="small muted">
            ${l.server ? `${esc(l.server)} • ` : ""}${esc(nTitle)} • Кол-во: <b>${esc(l.amount || "—")}</b>
            ${!l.active ? `<span class="tag pause">Выкл</span>` : ""}
            ${l.is_empty ? `<span class="tag esc">0 шт</span>` : ""}
          </div>
          <div class="row-actions" style="margin-top:8px">
            <button class="chip-btn primary" type="button" data-edit-lot-btn="${l.id}" data-node="${l.node_id}">${SVG_ICONS.edit}<span>Настроить лот #${l.id}</span></button>
            <button class="chip-btn" type="button" data-open-fp-lot="${l.id}">${SVG_ICONS.external}<span>FunPay</span></button>
          </div>
        </div>
      </div>`;
    }).join(""));
    if (!changed) return;
    box.querySelectorAll("[data-chk]").forEach((cb) => {
      cb.onchange = () => {
        const lid = Number(cb.dataset.chk);
        if (cb.checked) state.lotsSelected.add(lid); else state.lotsSelected.delete(lid);
        if ($("sel-cnt")) $("sel-cnt").textContent = String(state.lotsSelected.size);
      };
    });
    box.querySelectorAll("[data-edit-lot]").forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest("[data-open-fp-lot]")) return;
        openLotEditor(Number(el.dataset.node), Number(el.dataset.editLot));
      };
    });
    box.querySelectorAll("[data-edit-lot-btn]").forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); openLotEditor(Number(b.dataset.node), Number(b.dataset.editLotBtn)); };
    });
    box.querySelectorAll("[data-open-fp-lot]").forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); openExternalUrl(`https://funpay.com/lots/offer?id=${b.dataset.openFpLot}`); };
    });
  }

  // 0 = уровень аккаунта не распознан ПК — показываем как «LVL ?», чтобы не путать с реальным нулём
  function blruLvlLabel(lv) {
    return Number(lv) === 0 ? "LVL ?" : `${lv} LVL`;
  }

  const DEFAULT_WEALTH_TIERS = [
    { min_k: 0, price: 19 },
    { min_k: 100, price: 21 },
    { min_k: 350, price: 22 },
    { min_k: 550, price: 24 },
  ];

  // Значения полей настроек 24/7 на момент отрисовки: если отличаются — пользователь
  // прямо сейчас их правит, и живое обновление не должно перерисовывать форму у него под руками
  const BLRU_CFG_FIELDS = "#blru-enabled, #blru-base-price, #blru-max-slots, [data-lp], #blru-wp-enabled, #blru-wp-metric, [data-wp-min], [data-wp-price], #blru-order, #blru-min-bal, #blru-interval, #blru-tpl";

  function blruFormSignature() {
    const fieldSig = Array.from(view.querySelectorAll(BLRU_CFG_FIELDS))
      .map((el) => (el.type === "checkbox" ? (el.checked ? "1" : "0") : String(el.value || "")))
      .join("\u0001");
    const wpLvls = Array.from(view.querySelectorAll("[data-wplvl].active"))
      .map((el) => el.dataset.wplvl)
      .join(",");
    return `${fieldSig}\u0002${wpLvls}`;
  }

  function blruLiveGuard() {
    return typingGuard() || Boolean(state.blruWpDirty) || blruFormSignature() !== state.blruSig;
  }

  const onBlruTab = () => (state.tab === "blru" || (state.tab === "lots" && state.lotsMode === "blru")) && !state.subView;

  async function renderBlruQueueView(force = false, silent = false, manualToast = false) {
    if (!silent) {
      setHeader("Автовыставление • BlRu", "Очередь и настройки 24/7", `<button class="chip-btn" id="blru-sync-info">🔗 ПК</button><button class="icon-btn" id="lot-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
      $("lot-ref").onclick = async () => {
        const btn = $("lot-ref");
        if (btn) btn.classList.add("spinning");
        try {
          await renderBlruQueueView(true, Boolean(state.blruState), true);
        } finally {
          if ($("lot-ref")) $("lot-ref").classList.remove("spinning");
        }
      };
      $("blru-sync-info").onclick = openBlruSyncModal;

      const cached = !force ? (state.blruState || getCached("blru:state")) : null;
      if (cached) {
        state.blruState = cached;
        updateBlruBadge(cached);
        drawBlruQueueShell(cached);
      } else {
        resetBoxHtml(view, `<div class="center-msg">Загружаю базу аккаунтов BlRu...</div>`);
      }
    }
    try {
      const fresh = await api(`/api/blru/state?refresh=${force ? 1 : 0}`, { timeout: silent ? 15000 : 45000 });
      state.blruState = fresh;
      setCached("blru:state", fresh);
      updateBlruBadge(fresh);
      if (onBlruTab()) {
        drawBlruQueueShell(fresh);
      }
      if (manualToast) toast("✅ Очередь обновлена", 1400);
    } catch (e) {
      if (manualToast) {
        toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
        return;
      }
      if (silent) return;
      if (!state.blruState && !$("blru-list")) {
        resetBoxHtml(view, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
      } else {
        toast(`⚠️ ${e.message}`);
      }
    }
    // Очередь живёт сама: новые аккаунты с ПК, выставленные лоты и ошибки видны сразу
    if (!silent || force) startLiveRefresh(() => renderBlruQueueView(false, true), LIVE.blru, blruLiveGuard, onBlruTab);
  }

  function drawBlruQueueShell(data) {
    const hadQFocus = document.activeElement && document.activeElement.id === "blru-q";
    // Экран целиком выводится из данных: если они не изменились — ничего не перерисовываем
    // (и не сбиваем прокрутку, несохранённые правки полей и открытый «Ещё настройки»)
    const shellSig = JSON.stringify([
      data.accounts, data.counts, data.settings, data.events, data.pending_deletions,
      data.sync?.funpay_total_lots, data.sync?.funpay_active_lots, data.sync?.last_autolist_status, data.sync?.last_autolist_error,
      state.blruFilter, state.blruLevelFilter, state.blruQuery, state.blruAdvOpen,
    ]);
    if (state.shellSig === shellSig && $("blru-list") && view.contains($("blru-list"))) return;
    state.shellSig = shellSig;
    const st = data.settings || {};
    const cnt = data.counts || {};
    const syncInfo = data.sync || {};
    const lvlCounts = cnt.level_counts || {};
    const allowedLvls = Array.isArray(st.allowed_levels) ? st.allowed_levels.map(Number) : [];
    const lvlPrices = st.level_prices || {};
    const wp = st.wealth_pricing || {};
    const wpEnabled = Boolean(wp.enabled);
    const wpMetric = wp.metric === "balance" ? "balance" : "total";
    const wpLevels = Array.isArray(wp.levels) ? wp.levels.map(Number) : [3];
    const wpTiers = (Array.isArray(wp.tiers) && wp.tiers.length) ? wp.tiers : DEFAULT_WEALTH_TIERS;
    const wpRawByLvl = (wp.tiers_by_level && typeof wp.tiers_by_level === "object") ? wp.tiers_by_level : {};
    const allLevelsSet = new Set([2, 3, 4, 5, 6]);
    Object.keys(lvlCounts).forEach((k) => { const n = Number(k); if (n > 0) allLevelsSet.add(n); });
    Object.keys(lvlPrices).forEach((k) => { const n = Number(k); if (n > 0) allLevelsSet.add(n); });
    allowedLvls.forEach((n) => { if (n > 0) allLevelsSet.add(n); });
    // 0 = уровень не распознан ПК: чип нужен, чтобы такие аккаунты можно было включить в фильтр
    if ((data.accounts || []).some((a) => Number(a.level || 0) === 0)) allLevelsSet.add(0);
    const allLevels = Array.from(allLevelsSet).sort((a, b) => a - b);
    const readyTotal = cnt.ready || 0;
    const readyEligible = cnt.eligible_ready ?? readyTotal;
    const skippedCnt = Math.max(0, readyTotal - readyEligible);
    const fpTotal = syncInfo.funpay_total_lots != null ? Number(syncInfo.funpay_total_lots) : null;
    const targetSlots = Number(st.target_active_slots || 20);
    const extraFpLots = fpTotal != null ? Math.max(0, fpTotal - Number(cnt.on_sale || 0)) : 0;
    const autoErr = String(syncInfo.last_autolist_error || "").trim();

    const statusMap = {
      ready: { label: "В очереди", cls: "" },
      on_sale: { label: "На продаже", cls: "ok" },
      sold: { label: "Продан", cls: "esc" },
      refunded: { label: "Возврат", cls: "pause" },
      paused: { label: "Пауза", cls: "pause" },
      error: { label: "Ошибка", cls: "esc" },
    };

    setViewHtml(`
      <div class="sticky-tools no-sticky">
        ${searchBoxHtml("blru-q", "Поиск: ник, сервер, #заказ, LVL, цена...", state.blruQuery)}
        <div class="pills pills-wrap">
          <button class="pill ${state.blruFilter === "ready" ? "active" : ""}" data-bf="ready">В очереди (${readyEligible})</button>
          ${skippedCnt ? `<button class="pill ${state.blruFilter === "skipped" ? "active" : ""}" data-bf="skipped">⏸ Не под фильтр (${skippedCnt})</button>` : ""}
          <button class="pill ${state.blruFilter === "on_sale" ? "active" : ""}" data-bf="on_sale">На продаже (${cnt.on_sale || 0})</button>
          <button class="pill ${state.blruFilter === "sold" ? "active" : ""}" data-bf="sold">Проданы (${cnt.sold || 0})</button>
          <button class="pill ${state.blruFilter === "other" ? "active" : ""}" data-bf="other">Пауза / Ошибки (${(cnt.paused || 0) + (cnt.error || 0) + (cnt.refunded || 0)})</button>
          <button class="pill ${state.blruFilter === "all" ? "active" : ""}" data-bf="all">Все (${cnt.total || 0})</button>
        </div>
        <div class="pills pills-wrap" style="padding-top:6px">
          <button class="pill ${state.blruLevelFilter === "all" ? "active" : ""}" data-blf="all">Все LVL</button>
          ${allLevels.map((lv) => {
            const lc = lvlCounts[String(lv)];
            const qCnt = lc ? ` (${lc.ready}/${lc.total})` : "";
            return `<button class="pill ${String(state.blruLevelFilter) === String(lv) ? "active" : ""}" data-blf="${lv}">${blruLvlLabel(lv)}${qCnt}</button>`;
          }).join("")}
        </div>
      </div>

      <div class="card">
        <div class="switch-row" style="padding-top:0">
          <div>
            <b>🤖 Автовыставление 24/7</b>
            <div class="small muted">Под фильтр сейчас: <b>${readyEligible}</b> в очереди${skippedCnt ? ` · <b>${skippedCnt}</b> не ${skippedCnt === 1 ? "проходит" : "проходят"} фильтр` : ""}</div>
          </div>
          <input id="blru-enabled" type="checkbox" ${st.enabled ? "checked" : ""} />
        </div>

        <div style="margin-top:8px">
          <div class="small muted" style="font-weight:600;margin-bottom:6px">🎯 Какие уровни выставлять (можно несколько):</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            <button class="lvl-chip ${allowedLvls.length === 0 ? "active" : ""}" data-alvl="all">Все уровни</button>
            ${allLevels.map((lv) => `
              <button class="lvl-chip ${allowedLvls.includes(lv) ? "active" : ""}" data-alvl="${lv}">${blruLvlLabel(lv)}</button>
            `).join("")}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px">
          <div class="field" style="margin:0">
            <label>Базовая цена (₽)</label>
            <input id="blru-base-price" type="number" inputmode="numeric" min="1" max="99999" value="${esc(st.base_price || 30)}" />
          </div>
          <div class="field" style="margin:0">
            <label>Лимит слотов</label>
            <input id="blru-max-slots" type="number" inputmode="numeric" min="1" max="100" value="${esc(st.target_active_slots || 20)}" />
          </div>
        </div>

        <div style="margin-top:10px">
          <div class="small muted" style="font-weight:600">💰 Своя цена для каждого уровня (пусто = базовая ${esc(st.base_price || 30)} ₽):</div>
          <div class="lvl-price-grid">
            ${allLevels.filter((lv) => lv > 0).slice(0, 6).map((lv) => `
              <div class="lvl-price-item">
                <span class="small"><b>${lv} LVL</b></span>
                <input type="number" inputmode="numeric" min="0" max="99999" data-lp="${lv}" value="${esc(lvlPrices[String(lv)] || "")}" placeholder="${esc(st.base_price || 30)}" />
              </div>
            `).join("")}
          </div>
        </div>

        <div class="wp-box ${wpEnabled ? "active" : ""}" id="blru-wp-box">
          <div class="switch-row" style="padding:0">
            <div>
              <b>💎 Умная цена от валюты и имущки</b>
              <div class="small muted">Дешёвые уходят быстрее (19 ₽), с норм лутом дороже (21–24 ₽)</div>
            </div>
            <input id="blru-wp-enabled" type="checkbox" ${wpEnabled ? "checked" : ""} />
          </div>
          <div id="blru-wp-body" class="${wpEnabled ? "" : "hidden"}" style="margin-top:8px">
            <div class="field" style="margin-bottom:8px">
              <label>По чему считать ценность</label>
              <select id="blru-wp-metric">
                <option value="total" ${wpMetric === "total" ? "selected" : ""}>Баланс + Имущество (рекомендуется)</option>
                <option value="balance" ${wpMetric === "balance" ? "selected" : ""}>Только валюта на балансе</option>
              </select>
            </div>
            <div style="margin-bottom:8px">
              <div class="small muted" style="font-weight:600;margin-bottom:4px">Для каких уровней (пусто = все, можно несколько):</div>
              <div style="display:flex;flex-wrap:wrap;gap:6px">
                ${allLevels.filter((lv) => lv > 0).slice(0, 5).map((lv) => `
                  <button type="button" class="lvl-chip ${wpLevels.includes(lv) ? "active" : ""}" data-wplvl="${lv}">${lv} LVL</button>
                `).join("")}
              </div>
            </div>
            <div style="margin-bottom:6px">
              <div class="small muted" style="font-weight:600;margin-bottom:4px">Пороги «От (тыс. ₽) → Цена (₽)» для уровня:</div>
              <div id="blru-wp-tabs" style="display:flex;flex-wrap:wrap;gap:6px"></div>
            </div>
            <div id="blru-wp-rows" class="wp-rows"></div>
            <div class="row-actions" style="margin-top:8px">
              <button type="button" class="chip-btn" id="blru-wp-add">➕ Ступень</button>
              <button type="button" class="chip-btn" id="blru-wp-preset">↺ Пресет</button>
            </div>
            <div id="blru-wp-preview" class="wp-preview muted"></div>
          </div>
        </div>

        <details id="blru-adv" class="adv-box" ${state.blruAdvOpen ? "open" : ""}>
          <summary>⚙️ Ещё настройки (очередь, мин. баланс, шаблон)</summary>
          <div style="margin-top:8px">
            <div class="field">
              <label>Порядок выставления</label>
              <select id="blru-order">
                <option value="fifo" ${st.queue_order === "fifo" ? "selected" : ""}>Сначала старые (FIFO)</option>
                <option value="newest" ${st.queue_order === "newest" ? "selected" : ""}>Сначала новые</option>
                <option value="level_desc" ${st.queue_order === "level_desc" ? "selected" : ""}>Сначала высокий LVL</option>
                <option value="level_asc" ${st.queue_order === "level_asc" ? "selected" : ""}>Сначала низкий LVL</option>
                <option value="balance_desc" ${st.queue_order === "balance_desc" ? "selected" : ""}>Сначала больше баланс</option>
              </select>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <div class="field">
                <label>Мин. баланс (тыс. ₽)</label>
                <input id="blru-min-bal" type="number" inputmode="numeric" min="0" max="999999" value="${esc(st.min_balance_k || 0)}" />
              </div>
              <div class="field">
                <label>Пауза лотов (сек)</label>
                <input id="blru-interval" type="number" inputmode="decimal" min="2" max="120" value="${esc(st.min_interval_sec || 6)}" />
              </div>
            </div>
            <div class="field" style="margin-bottom:4px">
              <label>Свой шаблон лота (пусто = стандартный)</label>
              <textarea id="blru-tpl" style="min-height:70px" placeholder="Оставь пустым для стандартного шаблона"></textarea>
            </div>
          </div>
        </details>

        <div class="row-actions" style="margin-top:10px">
          <button class="chip-btn primary" id="blru-save-cfg">💾 Сохранить настройки</button>
          <button class="chip-btn" id="blru-apply-live">🔄 Цены на FunPay</button>
        </div>
        <div class="row-actions" style="margin-top:8px">
          <button class="chip-btn success" id="blru-pub-one">🚀 Выставить...</button>
          <button class="chip-btn" id="blru-fill-slots">⚡ Заполнить слоты</button>
          <button class="chip-btn" id="blru-reconcile">🛡 Сверить</button>
        </div>
        ${fpTotal != null ? `<div class="small muted" style="margin-top:8px">📦 На FunPay сейчас: <b>${fpTotal}/${targetSlots}</b> лотов${extraFpLots > 0 ? ` (${cnt.on_sale || 0} из BlRu + <b>${extraFpLots}</b> сторонних/на паузе)` : ""}</div>` : ""}
        ${autoErr ? `<div class="small" style="margin-top:6px;color:var(--danger)">⚠️ <b>Автовыставление:</b> ${esc(autoErr)}</div>` : ""}
        ${cnt.pending_delete ? `<div class="small" style="margin-top:6px;color:var(--warn)">⏳ Ожидает подтверждения удаления проданных лотов: <b>${cnt.pending_delete}</b></div>` : ""}
      </div>

      <div id="blru-list"></div>

      ${(data.events || []).length ? `
        <div class="card">
          <div class="card-title">📜 Журнал автовыставления</div>
          <div class="small muted" style="display:flex;flex-direction:column;gap:4px">
            ${(data.events || []).slice(0, 10).map((ev) => `<div><b>${esc((ev.time || "").slice(11, 16))}</b> · ${esc(ev.text)}</div>`).join("")}
          </div>
        </div>` : ""}
    `);
    if ($("blru-tpl")) $("blru-tpl").value = st.lot_template || "";
    if ($("blru-adv")) $("blru-adv").ontoggle = (e) => { state.blruAdvOpen = e.target.open; };
    // Пустая строка поиска была в фокусе (открыта клавиатура) — возвращаем фокус, чтобы её не закрыло
    if (hadQFocus) {
      const qEl = $("blru-q");
      if (qEl) {
        qEl.focus();
        const pos = qEl.value.length;
        try { qEl.setSelectionRange(pos, pos); } catch (_) {}
      }
    }

    view.querySelectorAll("[data-bf]").forEach((p) => {
      p.onclick = () => {
        state.blruFilter = p.dataset.bf;
        drawBlruList(data, statusMap);
        view.querySelectorAll("[data-bf]").forEach((x) => x.classList.toggle("active", x.dataset.bf === state.blruFilter));
      };
    });
    view.querySelectorAll("[data-blf]").forEach((p) => {
      p.onclick = () => {
        state.blruLevelFilter = p.dataset.blf;
        drawBlruList(data, statusMap);
        view.querySelectorAll("[data-blf]").forEach((x) => x.classList.toggle("active", x.dataset.blf === state.blruLevelFilter));
      };
    });
    bindSearchBox("blru-q", (v) => { state.blruQuery = v; }, () => drawBlruList(data, statusMap));

    view.querySelectorAll("[data-alvl]").forEach((b) => {
      b.onclick = async () => {
        const val = b.dataset.alvl;
        let next = [];
        if (val !== "all") {
          const num = Number(val);
          next = allowedLvls.includes(num) ? allowedLvls.filter((x) => x !== num) : [...allowedLvls, num].sort((a, c) => a - c);
        }
        try {
          await api("/api/blru/settings", { method: "POST", body: { allowed_levels: next } });
          haptic("ok");
          toast(next.length ? `🎯 Уровни: ${next.map(blruLvlLabel).join(", ")}` : "🎯 Выставляются все уровни");
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      };
    });

    $("blru-enabled").onchange = async (e) => {
      const nextVal = e.target.checked;
      e.target.disabled = true;
      try {
        await api("/api/blru/settings", { method: "POST", body: { enabled: nextVal } });
        haptic("ok");
        toast(nextVal ? "🤖 Автовыставление 24/7 включено" : "⏸ Автовыставление выключено");
        renderBlruQueueView(true);
      } catch (err) {
        e.target.checked = !nextVal;
        e.target.disabled = false;
        toast(`⚠️ ${err.message}`);
      }
    };
    state.blruWpDirty = false;
    const wpCommonTiers = wpTiers.map((t) => ({ min_k: Number(t.min_k || 0), price: Number(t.price || 19) }));
    const wpByLvl = {};
    Object.entries(wpRawByLvl).forEach(([k, arr]) => {
      if (Array.isArray(arr) && arr.length) {
        wpByLvl[String(k)] = arr.map((t) => ({ min_k: Number(t.min_k || 0), price: Number(t.price || 19) }));
      }
    });
    if (!wpByLvl["3"] && wpLevels.includes(3)) {
      wpByLvl["3"] = wpCommonTiers.map((t) => ({ ...t }));
    }
    let wpEditTab = wpLevels.length ? String(wpLevels[0]) : "all";

    const getLevelBasePrice = (lv) => {
      const inp = view.querySelector(`[data-lp="${lv}"]`);
      const v = inp ? Number(inp.value || 0) : Number(lvlPrices[String(lv)] || 0);
      if (v > 0) return v;
      const bp = Number($("blru-base-price")?.value || st.base_price || 21);
      return bp > 0 ? bp : 21;
    };

    const defaultTiersForLevel = (lvKey) => {
      if (lvKey === "all" || Number(lvKey) === 3) {
        return DEFAULT_WEALTH_TIERS.map((t) => ({ ...t }));
      }
      const baseP = getLevelBasePrice(Number(lvKey));
      return DEFAULT_WEALTH_TIERS.map((t) => ({
        min_k: t.min_k,
        price: Math.max(1, baseP + (t.price - 19)),
      }));
    };

    const getActiveWpLevels = () => Array.from(view.querySelectorAll("[data-wplvl].active"))
      .map((el) => Number(el.dataset.wplvl))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    const readDomRowsTiers = () => {
      const tiers = [];
      view.querySelectorAll("#blru-wp-rows .wp-row").forEach((row) => {
        const minEl = row.querySelector("[data-wp-min]");
        const prEl = row.querySelector("[data-wp-price]");
        const minK = Math.max(0, Math.round(Number(minEl?.value || 0)));
        const price = Math.round(Number(prEl?.value || 0));
        if (price >= 1 && price <= 99999) tiers.push({ min_k: minK, price });
      });
      tiers.sort((a, b) => a.min_k - b.min_k);
      return tiers;
    };

    const syncCurrentTabTiers = () => {
      const rows = readDomRowsTiers();
      if (!rows.length) return;
      if (wpEditTab === "all") {
        wpCommonTiers.splice(0, wpCommonTiers.length, ...rows);
      } else {
        wpByLvl[wpEditTab] = rows;
      }
    };

    const getTiersForTab = (tabKey) => {
      if (tabKey === "all") return wpCommonTiers;
      if (!wpByLvl[tabKey] || !wpByLvl[tabKey].length) {
        wpByLvl[tabKey] = defaultTiersForLevel(tabKey);
      }
      return wpByLvl[tabKey];
    };

    const readWpPayload = () => {
      syncCurrentTabTiers();
      const enabled = Boolean($("blru-wp-enabled")?.checked);
      const metric = $("blru-wp-metric")?.value === "balance" ? "balance" : "total";
      const levels = getActiveWpLevels();
      const tiersByLevelOut = {};
      const keysToSave = new Set(Object.keys(wpByLvl));
      levels.forEach((lv) => keysToSave.add(String(lv)));
      keysToSave.forEach((k) => {
        const list = wpByLvl[k];
        if (Array.isArray(list) && list.length) {
          tiersByLevelOut[k] = [...list].sort((a, b) => a.min_k - b.min_k);
        }
      });
      const fallbackTiers = (tiersByLevelOut["3"] && tiersByLevelOut["3"].length)
        ? tiersByLevelOut["3"]
        : (wpCommonTiers.length ? wpCommonTiers : DEFAULT_WEALTH_TIERS);
      return {
        enabled,
        metric,
        levels,
        tiers: fallbackTiers.map((t) => ({ ...t })),
        tiers_by_level: tiersByLevelOut,
      };
    };

    const updateWpPresetLabel = () => {
      const btn = $("blru-wp-preset");
      if (!btn) return;
      const sample = defaultTiersForLevel(wpEditTab);
      const lbl = wpEditTab === "all" ? "общий" : `${wpEditTab} LVL`;
      btn.textContent = `↺ Пресет ${lbl} (${sample.map((t) => t.price).join(" / ")} ₽)`;
    };

    const updateWpPreview = () => {
      const box = $("blru-wp-preview");
      if (!box) return;
      const cfg = readWpPayload();
      const pool = (data.accounts || []).filter((a) => {
        if (!["ready", "on_sale"].includes(a.status)) return false;
        if (cfg.levels.length && !cfg.levels.includes(Number(a.level || 0))) return false;
        return true;
      });
      if (!pool.length) {
        box.textContent = "В очереди и на продаже пока нет подходящих аккаунтов для превью.";
        return;
      }
      const grouped = new Map();
      for (const a of pool) {
        const lv = Number(a.level || 0);
        const tiers = (cfg.tiers_by_level && cfg.tiers_by_level[String(lv)]) || cfg.tiers;
        const sorted = [...tiers].sort((x, y) => x.min_k - y.min_k);
        const cashK = Math.max(0, Math.floor(Number(a.balance || 0) / 1000));
        const valK = cfg.metric === "balance" ? cashK : Math.max(0, Number(a.total_wealth_k ?? (cashK + Math.floor(Number(a.property_num || 0) / 1000))));
        let matched = null;
        for (let i = sorted.length - 1; i >= 0; i--) {
          if (valK >= sorted[i].min_k) { matched = sorted[i].price; break; }
        }
        if (!grouped.has(lv)) grouped.set(lv, { n: 0, prices: new Map(), fell: 0 });
        const g = grouped.get(lv);
        g.n++;
        if (matched != null) g.prices.set(matched, (g.prices.get(matched) || 0) + 1);
        else g.fell++;
      }
      const lines = Array.from(grouped.entries()).sort((a, b) => a[0] - b[0]).map(([lv, g]) => {
        const parts = Array.from(g.prices.entries()).sort((a, b) => a[0] - b[0]).map(([p, n]) => `<b>${p} ₽</b> (${n})`);
        if (g.fell > 0) parts.push(`обычная (${g.fell})`);
        return `<div><b>${esc(blruLvlLabel(lv))}</b> (${g.n} шт): ${parts.join(" · ")}</div>`;
      });
      box.innerHTML = lines.join("");
    };

    const drawWpRows = (tiersList) => {
      const box = $("blru-wp-rows");
      if (!box) return;
      box.innerHTML = (tiersList || []).map((t) => `
        <div class="wp-row">
          <span class="wp-row-lbl">От</span>
          <input type="number" inputmode="numeric" min="0" max="999999" data-wp-min value="${esc(t.min_k ?? 0)}" />
          <span class="wp-row-lbl">К →</span>
          <input type="number" inputmode="numeric" min="1" max="99999" data-wp-price value="${esc(t.price ?? 21)}" />
          <span class="wp-row-lbl">₽</span>
          <button type="button" class="wp-del" title="Удалить ступень">✕</button>
        </div>
      `).join("");
      box.querySelectorAll("input").forEach((inp) => {
        inp.oninput = () => { state.blruWpDirty = true; updateWpPreview(); };
      });
      box.querySelectorAll(".wp-del").forEach((btn) => {
        btn.onclick = () => {
          if (box.querySelectorAll(".wp-row").length <= 1) return toast("Нужна хотя бы 1 ступень");
          state.blruWpDirty = true;
          btn.closest(".wp-row")?.remove();
          updateWpPreview();
        };
      });
      updateWpPreview();
    };

    const drawWpTabs = () => {
      const tabsBox = $("blru-wp-tabs");
      if (!tabsBox) return;
      const activeLvls = getActiveWpLevels();
      const tabKeys = activeLvls.length ? activeLvls.map(String) : ["all", ...allLevels.filter((lv) => lv > 0).slice(0, 4).map(String)];
      if (!tabKeys.includes(wpEditTab)) wpEditTab = tabKeys[0];
      tabsBox.innerHTML = tabKeys.map((k) => {
        const label = k === "all" ? "Все (общие)" : `${k} LVL`;
        const rows = getTiersForTab(k);
        const minP = rows.length ? Math.min(...rows.map((r) => r.price)) : "";
        const hint = minP ? ` · от ${minP}₽` : "";
        return `<button type="button" class="lvl-chip ${wpEditTab === k ? "active" : ""}" data-wptab="${k}">${label}${hint}</button>`;
      }).join("");
      tabsBox.querySelectorAll("[data-wptab]").forEach((tb) => {
        tb.onclick = () => {
          syncCurrentTabTiers();
          wpEditTab = tb.dataset.wptab;
          drawWpTabs();
          drawWpRows(getTiersForTab(wpEditTab));
          updateWpPresetLabel();
        };
      });
      updateWpPresetLabel();
    };

    drawWpTabs();
    drawWpRows(getTiersForTab(wpEditTab));
    if ($("blru-wp-enabled")) {
      $("blru-wp-enabled").onchange = (e) => {
        state.blruWpDirty = true;
        const on = e.target.checked;
        $("blru-wp-box")?.classList.toggle("active", on);
        $("blru-wp-body")?.classList.toggle("hidden", !on);
        updateWpPreview();
      };
    }
    if ($("blru-wp-metric")) {
      $("blru-wp-metric").onchange = () => { state.blruWpDirty = true; updateWpPreview(); };
    }
    view.querySelectorAll("[data-wplvl]").forEach((b) => {
      b.onclick = () => {
        syncCurrentTabTiers();
        state.blruWpDirty = true;
        const lvKey = String(b.dataset.wplvl);
        const turningOn = !b.classList.contains("active");
        b.classList.toggle("active");
        if (turningOn) {
          if (!wpByLvl[lvKey] || !wpByLvl[lvKey].length) {
            wpByLvl[lvKey] = defaultTiersForLevel(lvKey);
          }
          wpEditTab = lvKey;
        }
        drawWpTabs();
        drawWpRows(getTiersForTab(wpEditTab));
        updateWpPreview();
      };
    });
    if ($("blru-wp-add")) {
      $("blru-wp-add").onclick = () => {
        state.blruWpDirty = true;
        syncCurrentTabTiers();
        const cur = [...getTiersForTab(wpEditTab)];
        const last = cur[cur.length - 1] || { min_k: 0, price: getLevelBasePrice(Number(wpEditTab) || 3) };
        cur.push({ min_k: last.min_k + 150, price: last.price + 2 });
        if (wpEditTab === "all") wpCommonTiers.splice(0, wpCommonTiers.length, ...cur);
        else wpByLvl[wpEditTab] = cur;
        drawWpTabs();
        drawWpRows(cur);
      };
    }
    if ($("blru-wp-preset")) {
      $("blru-wp-preset").onclick = () => {
        state.blruWpDirty = true;
        if ($("blru-wp-metric")) $("blru-wp-metric").value = "total";
        const nextRows = defaultTiersForLevel(wpEditTab);
        if (wpEditTab === "all") wpCommonTiers.splice(0, wpCommonTiers.length, ...nextRows);
        else wpByLvl[wpEditTab] = nextRows;
        drawWpTabs();
        drawWpRows(nextRows);
        const lbl = wpEditTab === "all" ? "общий" : `${wpEditTab} LVL`;
        toast(`↺ Подставлен пресет ${lbl} (${nextRows.map((t) => t.price).join(" / ")} ₽)`);
      };
    }

    $("blru-save-cfg").onclick = async () => {
      const bp = Number($("blru-base-price").value || 0);
      const ms = Number($("blru-max-slots").value || 20);
      if (bp < 1) return toast("Укажи базовую цену >= 1 ₽");
      const levelPricesPayload = {};
      view.querySelectorAll("[data-lp]").forEach((inp) => {
        const v = Number(inp.value || 0);
        if (v > 0) levelPricesPayload[inp.dataset.lp] = v;
      });
      const patch = {
        base_price: bp,
        target_active_slots: ms,
        level_prices: levelPricesPayload,
        wealth_pricing: readWpPayload(),
        queue_order: $("blru-order") ? $("blru-order").value : st.queue_order,
        min_balance_k: $("blru-min-bal") ? Number($("blru-min-bal").value || 0) : st.min_balance_k,
        min_interval_sec: $("blru-interval") ? Number($("blru-interval").value || 6) : st.min_interval_sec,
        lot_template: $("blru-tpl") ? $("blru-tpl").value : st.lot_template,
      };
      $("blru-save-cfg").disabled = true;
      try {
        await api("/api/blru/settings", { method: "POST", body: patch });
        state.blruWpDirty = false;
        haptic("ok");
        toast(`💾 Сохранено! База ${bp} ₽, слотов ${ms}`);
        renderBlruQueueView(true);
      } catch (err) {
        if ($("blru-save-cfg")) $("blru-save-cfg").disabled = false;
        toast(`⚠️ ${err.message}`);
      }
    };
    $("blru-apply-live").onclick = async () => {
      const btn = $("blru-apply-live");
      btn.disabled = true;
      toast("💰 Обновляю цены на активных лотах FunPay...");
      try {
        const r = await api("/api/blru/prices/apply-live", { method: "POST", body: {} });
        haptic("ok");
        toast(r.updated ? `✅ Обновлено лотов: ${r.updated}` : `ℹ️ ${r.message || "Активных лотов BlRu не найдено"}`);
      } catch (err) {
        toast(`⚠️ ${err.message}`);
      } finally {
        if ($("blru-apply-live")) $("blru-apply-live").disabled = false;
      }
    };
    const blruBlockMsg = (code, errTxt = "", curLots = null, maxSlots = null) => {
      if (errTxt) return errTxt;
      const map = {
        slots_full: curLots != null && maxSlots ? `На FunPay уже заняты все ${curLots}/${maxSlots} слотов` : "Все слоты на FunPay заняты",
        slot_limit: "Достигнут лимит лотов FunPay в разделе — удалите лишние лоты",
        form_unavailable: "FunPay не открыл форму создания лота",
        pending_delete: "Ожидается удаление проданного лота с FunPay",
        empty_lots_remaining: "На FunPay остались пустые лоты (0 шт.)",
        interval_cooldown: "Пауза между выставлениями ещё не прошла",
        limit_cooldown: "Временная пауза после ограничения FunPay",
        filtered_empty: "Нет готовых аккаунтов под выбранный фильтр уровней/баланса",
        queue_empty: "Очередь готовых аккаунтов пуста",
        funpay_error: "FunPay отклонил сохранение лота",
        rate_limit: "FunPay ограничил частоту запросов (HTTP 429)",
      };
      return map[code] || code || "слоты заполнены";
    };
    $("blru-pub-one").onclick = () => {
      const avail = Number(cnt.eligible_ready ?? cnt.ready ?? 0);
      const fullWarn = fpTotal != null && fpTotal >= targetSlots
        ? `<div class="small" style="margin-bottom:8px;color:var(--warn)">⚠️ На FunPay уже занято <b>${fpTotal}/${targetSlots}</b> слотов — удалите лишние лоты или увеличьте лимит.</div>`
        : "";
      openModal("🚀 Выставить аккаунты", `
        ${fullWarn}
        <div class="small muted" style="margin-bottom:8px">Доступно под текущий фильтр уровней: <b>${avail}</b> шт.</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
          ${[1, 3, 5, 10].map((n) => `<button class="chip-btn" data-qpub="${n}">${n} шт.</button>`).join("")}
          <button class="chip-btn success" id="bp-pub-fill">⚡ Все свободные</button>
        </div>
        <div class="field"><label>Или своё количество (1–50)</label><input id="bp-pub-cnt" type="number" inputmode="numeric" min="1" max="50" value="${Math.max(1, Math.min(avail || 5, 5))}" /></div>
        <div id="bp-pub-st" class="small muted" style="margin-bottom:10px"></div>
        <button class="btn" id="bp-pub-go">🚀 Выставить выбранное количество</button>
      `, () => {
        const pollJob = (jid, statusEl) => {
          const t = setInterval(async () => {
            try {
              const j = await api(`/api/jobs/${jid}`);
              if (statusEl) statusEl.textContent = `Публикую: ${j.done || 0}/${j.total || "?"}...`;
              if (j.status !== "running") {
                clearInterval(t);
                haptic("ok");
                const pc = Number(j.published_count || (j.ok || []).length || 0);
                toast(pc ? `✅ Выставлено аккаунтов: ${pc}` : `⚠️ ${(j.errors || [j.blocked_reason || "Не удалось выставить"])[0]}`);
                closeModal();
                renderBlruQueueView(true);
              }
            } catch (_) { clearInterval(t); }
          }, 1200);
        };
        const runCount = async (num) => {
          const n = Math.max(1, Math.min(50, Number(num || 1)));
          const stEl = $("bp-pub-st");
          if (stEl) stEl.textContent = `⏳ Запускаю публикацию (${n} шт.)...`;
          if ($("bp-pub-go")) $("bp-pub-go").disabled = true;
          try {
            const r = await api("/api/blru/publish", { method: "POST", body: { count: n, async: n > 1 } });
            if (r.job_id) {
              pollJob(r.job_id, stEl);
            } else {
              haptic(r.published_count > 0 ? "ok" : "light");
              toast(r.published_count > 0 ? `✅ Выставлено: ${r.published_count}` : `⚠️ ${(r.errors || ["Не удалось выставить"])[0]}`);
              closeModal();
              renderBlruQueueView(true);
            }
          } catch (err) {
            if ($("bp-pub-go")) $("bp-pub-go").disabled = false;
            toast(`⚠️ ${err.message}`);
          }
        };
        $("modal-body").querySelectorAll("[data-qpub]").forEach((b) => {
          b.onclick = () => runCount(Number(b.dataset.qpub));
        });
        $("bp-pub-fill").onclick = () => { closeModal(); $("blru-fill-slots").click(); };
        $("bp-pub-go").onclick = () => runCount($("bp-pub-cnt").value);
      });
    };
    $("blru-fill-slots").onclick = async () => {
      const btn = $("blru-fill-slots");
      btn.disabled = true;
      toast("⚡ Заполняю все свободные слоты до лимита...");
      try {
        const r = await api("/api/blru/reconcile", { method: "POST", body: { fill: true, max_publish: 50, async: true } });
        if (r.job_id) {
          const t = setInterval(async () => {
            try {
              const j = await api(`/api/jobs/${r.job_id}`);
              if (j.status !== "running") {
                clearInterval(t);
                haptic("ok");
                const pc = Number(j.published_count || 0);
                const err0 = (j.errors || [])[0] || "";
                const reason = blruBlockMsg(j.blocked_reason, err0, j.funpay_total_lots ?? j.active_lots, j.target_slots || targetSlots);
                toast(pc ? `✅ Выставлено ${pc} акк.` : `ℹ️ ${reason}`);
                renderBlruQueueView(true);
              }
            } catch (_) { clearInterval(t); }
          }, 1500);
        } else {
          const n = (r.published || []).length;
          haptic("ok");
          const reason = blruBlockMsg(r.blocked_reason, r.last_error || "", r.funpay_total_lots ?? r.active_lots, r.target_slots || targetSlots);
          toast(n ? `✅ Выставлено ${n} акк.` : `ℹ️ ${reason}`);
          renderBlruQueueView(true);
        }
      } catch (err) {
        if ($("blru-fill-slots")) $("blru-fill-slots").disabled = false;
        toast(`⚠️ ${err.message}`);
      }
    };
    $("blru-reconcile").onclick = () => withBtnBusy($("blru-reconcile"), "⏳ Сверяю...", async () => {
      try {
        const r = await api("/api/blru/reconcile", { method: "POST", body: { fill: false } });
        haptic("ok");
        toast(`🔄 Активных: ${r.active_lots} • В очереди: ${r.counts?.ready ?? 0}`);
        renderBlruQueueView(true);
      } catch (err) { toast(`⚠️ ${err.message}`); }
    });

    drawBlruList(data, statusMap);
    state.blruSig = blruFormSignature();
  }

  function drawBlruList(data, statusMap = null) {
    const box = $("blru-list");
    if (!box) return;
    const map = statusMap || {
      ready: { label: "В очереди", cls: "" },
      on_sale: { label: "На продаже", cls: "ok" },
      sold: { label: "Продан", cls: "esc" },
      refunded: { label: "Возврат", cls: "pause" },
      paused: { label: "Пауза", cls: "pause" },
      error: { label: "Ошибка", cls: "esc" },
    };
    const q = state.blruQuery.trim();
    const blruMatch = (a) => {
      if (!q) return true;
      const hay = [
        a.nickname,
        a.server,
        a.offer_id,
        a.order_id,
        a.buyer,
        a.level ? `${a.level} lvl ${a.level} ур` : "lvl ?",
        a.money_str,
        a.property_str,
        a.price != null ? `${a.price} ₽` : "",
        a.note,
        a.error,
        a.status,
      ].filter(Boolean).join(" ");
      return searchMatch(hay, q);
    };
    const list = (data.accounts || []).filter((a) => {
      if (state.blruFilter === "other") {
        if (!["paused", "error", "refunded"].includes(a.status)) return false;
      } else if (state.blruFilter === "ready") {
        // В очереди показываем только тех, кого 24/7 реально возьмёт следующим
        if (a.status !== "ready" || a.eligible === false) return false;
      } else if (state.blruFilter === "skipped") {
        if (a.status !== "ready" || a.eligible !== false) return false;
      } else if (state.blruFilter !== "all" && a.status !== state.blruFilter) {
        return false;
      }
      if (state.blruLevelFilter !== "all" && Number(a.level || 0) !== Number(state.blruLevelFilter)) {
        return false;
      }
      return blruMatch(a);
    });
    if (!list.length) {
      const allMatches = q ? (data.accounts || []).filter(blruMatch).length : 0;
      const emptyMsg = q
        ? (allMatches && (state.blruFilter !== "all" || state.blruLevelFilter !== "all")
          ? `В этой вкладке не найдено (во «Все»: ${allMatches})<div style="margin-top:10px"><button id="blru-search-all" class="chip-btn" type="button">🔎 Показать во «Все»</button></div>`
          : "Аккаунтов по запросу не найдено")
        : (state.blruFilter === "ready"
          ? "Очередь пуста — новые аккаунты с ПК попадут сюда сами и выставятся автоматически"
          : (state.blruFilter === "skipped" ? "Все аккаунты из очереди проходят фильтр" : "Нет аккаунтов в этой категории"));
      redrawStable(box, `none:${state.blruFilter}:${state.blruLevelFilter}:${q}:${allMatches}`, `<div class="center-msg">${emptyMsg}</div>`);
      if ($("blru-search-all")) {
        $("blru-search-all").onclick = () => {
          state.blruFilter = "all";
          state.blruLevelFilter = "all";
          view.querySelectorAll("[data-bf]").forEach((x) => x.classList.toggle("active", x.dataset.bf === "all"));
          view.querySelectorAll("[data-blf]").forEach((x) => x.classList.toggle("active", x.dataset.blf === "all"));
          drawBlruList(data, statusMap);
        };
      }
      return;
    }
    const changed = redrawStable(box, JSON.stringify(list), list.map((a) => {
      const isOffFilter = a.status === "ready" && a.eligible === false;
      const stInfo = isOffFilter ? { label: "Вне фильтра", cls: "pause" } : (map[a.status] || { label: a.status, cls: "" });
      const wpMetric = data.settings?.wealth_pricing?.metric === "balance" ? "по балансу" : "по капиталу";
      const pTag = a.price_source === "custom"
        ? "своя цена"
        : (a.price_source === "wealth"
          ? `${wpMetric}${a.wealth_k != null ? ` · ${a.wealth_k}К` : ""}`
          : (a.price_source === "level" ? `цена ${blruLvlLabel(a.level)}` : ""));
      const skippedNote = a.status === "ready" && a.eligible === false
        ? `<div class="small" style="color:var(--warn);margin-top:3px">⏸ Не под фильтр 24/7 (${Number(a.level || 0) === 0 ? "уровень не распознан — включи «LVL ?»" : "уровень или баланс вне фильтра"}). 24/7 его не тронет, выставить можно вручную.</div>`
        : "";
      return `
        <div class="card card-clickable" data-bp-card="${esc(a.fp_key)}">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
            <div>
              <div class="card-title" style="font-size:15px">${esc(a.nickname)} <span class="muted">• ${esc(a.server)}</span></div>
              <div class="small muted">${Number(a.level || 0) === 0 ? "LVL ? (не распознан)" : `LVL ${esc(a.level)}`} • Баланс: ${esc(a.money_str)}${a.property_str && a.property_str !== "0К" ? ` • Имущка: ${esc(a.property_str)}` : ""}</div>
              ${a.bonuses && a.bonuses !== "без бонусов" ? `<div class="small muted">${esc(a.bonuses)}</div>` : ""}
            </div>
            <div style="text-align:right;white-space:nowrap">
              <div style="font-weight:700">${esc(a.effective_price)} ₽</div>
              <span class="tag ${stInfo.cls}">${esc(stInfo.label)}</span>
              ${pTag ? `<div class="small muted" style="font-size:11px">${esc(pTag)}</div>` : ""}
            </div>
          </div>
          ${skippedNote}
          ${a.last_error ? `<div class="small" style="color:var(--danger);margin-top:4px">⚠️ ${esc(a.last_error)}</div>` : ""}
          ${a.order_id ? `<div class="small muted" style="margin-top:4px">Заказ #${esc(a.order_id)}${a.buyer ? ` • ${esc(a.buyer)}` : ""}</div>` : ""}
          <div class="row-actions" style="margin-top:8px">
            <button class="chip-btn primary" type="button" data-bp-open="${esc(a.fp_key)}" title="Пароль, настройки и предпросмотр лота">${SVG_ICONS.eye}<span>Лот и инфо</span></button>
            <button class="chip-btn" type="button" data-bp-price="${esc(a.fp_key)}">💰 Цена</button>
            ${["ready", "paused", "error"].includes(a.status) ? `<button class="chip-btn success" type="button" data-bp-pub="${esc(a.fp_key)}">🚀 Выставить</button>` : ""}
            ${a.status === "ready" ? `<button class="chip-btn warn" type="button" data-bp-stat="${esc(a.fp_key)}" data-to="paused">⏸ Пауза</button>` : ""}
            ${["paused", "error"].includes(a.status) ? `<button class="chip-btn" type="button" data-bp-stat="${esc(a.fp_key)}" data-to="ready">▶ В очередь</button>` : ""}
            ${a.status === "on_sale" && a.offer_id ? `<button class="chip-btn" type="button" data-bp-lot="${esc(a.offer_id)}">${SVG_ICONS.edit}<span>На FunPay #${esc(a.offer_id)}</span></button>` : ""}
            <button class="chip-btn danger icon-pill" type="button" data-bp-del="${esc(a.fp_key)}" title="Удалить аккаунт из очереди">${SVG_ICONS.trash}</button>
          </div>
        </div>
      `;
    }).join(""));
    if (!changed) return;

    box.querySelectorAll("[data-bp-card]").forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest(".row-actions button")) return;
        openBlruAccountDetailModal(card.dataset.bpCard);
      };
    });
    box.querySelectorAll("[data-bp-open]").forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); openBlruAccountDetailModal(b.dataset.bpOpen); };
    });
    box.querySelectorAll("[data-bp-price]").forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const acc = (data.accounts || []).find((x) => x.fp_key === b.dataset.bpPrice);
        if (acc) openBlruAccountPriceModal(acc);
      };
    });
    box.querySelectorAll("[data-bp-pub]").forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        withBtnBusy(b, "⏳ Публикую...", async () => {
          try {
            const r = await api("/api/blru/publish", { method: "POST", body: { fp_key: b.dataset.bpPub } });
            if (r.published_count > 0) { haptic("ok"); toast("✅ Лот опубликован!"); }
            else { toast(`⚠️ ${(r.errors || ["Ошибка"])[0]}`); }
            renderBlruQueueView(true);
          } catch (err) { toast(`⚠️ ${err.message}`); }
        });
      };
    });
    box.querySelectorAll("[data-bp-stat]").forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        withBtnBusy(b, "⏳...", async () => {
          try {
            await api("/api/blru/account/status", { method: "POST", body: { fp_key: b.dataset.bpStat, status: b.dataset.to } });
            haptic("ok");
            renderBlruQueueView(true);
          } catch (err) { toast(`⚠️ ${err.message}`); }
        });
      };
    });
    box.querySelectorAll("[data-bp-lot]").forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); openLotEditor(1442, Number(b.dataset.bpLot)); };
    });
    box.querySelectorAll("[data-bp-del]").forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        if (!confirm(`Удалить аккаунт ${b.dataset.bpDel} из очереди 24/7 бота?`)) return;
        withBtnBusy(b, "⏳", async () => {
          try {
            await api("/api/blru/account/status", { method: "POST", body: { fp_key: b.dataset.bpDel, status: "delete" } });
            haptic("ok");
            toast("🗑 Удалено");
            renderBlruQueueView(true);
          } catch (err) { toast(`⚠️ ${err.message}`); }
        });
      };
    });
  }

  async function openBlruAccountDetailModal(fpKey) {
    haptic("light");
    openModal("👁 Лот и настройки аккаунта", `<div class="center-msg">Загружаю карточку аккаунта...</div>`);
    try {
      const a = await api(`/api/blru/account?fp_key=${encodeURIComponent(fpKey)}`);
      const stLabels = {
        ready: { label: "В очереди", cls: "" },
        on_sale: { label: "На продаже", cls: "ok" },
        sold: { label: "Продан", cls: "esc" },
        refunded: { label: "Возврат", cls: "pause" },
        paused: { label: "Пауза", cls: "pause" },
        error: { label: "Ошибка", cls: "esc" },
      };
      const stInfo = stLabels[a.status] || { label: a.status, cls: "" };
      const buyerApprox = Math.round(Number(a.effective_price || 0) * getObservedBuyerRatio());
      const pv = a.lot_preview || {};
      const wpMetric = state.blruState?.settings?.wealth_pricing?.metric === "balance" ? "по балансу" : "по капиталу";
      const pTag = a.price_source === "custom"
        ? "индивидуальная"
        : (a.price_source === "wealth"
          ? `${wpMetric}${a.wealth_k != null ? ` · ${a.wealth_k}К` : ""}`
          : (a.price_source === "level" ? `для ${blruLvlLabel(a.level)}` : "базовая"));
      const mh = $("modal-sheet")?.querySelector(".modal-head h3");
      if (mh) mh.textContent = `${a.nickname} • ${a.server}`;

      $("modal-body").innerHTML = `
        <div class="row-actions" style="margin-top:0;margin-bottom:8px;align-items:center">
          <span class="tag ${stInfo.cls}">${esc(stInfo.label)}</span>
          <span class="tag ${a.eligible ? "ok" : "pause"}">${esc(a.eligibility_reason || (a.eligible ? "Готов 24/7" : "Вне фильтра"))}</span>
          ${a.offer_id ? `<span class="tag muted-t">Лот #${esc(a.offer_id)}</span>` : ""}
          ${a.order_id ? `<button class="chip-btn" type="button" id="blru-dt-ord">📦 #${esc(a.order_id)}</button>` : ""}
        </div>

        ${a.last_error ? `<div class="small" style="color:var(--danger);margin-bottom:8px">⚠️ Ошибка: ${esc(a.last_error)}${a.fail_count ? ` (попыток: ${a.fail_count})` : ""}</div>` : ""}

        <div class="cred-box">
          <div class="cred-line">
            <span class="small muted">Цена продавцу</span>
            <span><b>${esc(a.effective_price)} ₽</b> <span class="small muted">(${esc(pTag)}, покуп. ~${buyerApprox} ₽)</span></span>
          </div>
          <div class="cred-line">
            <span class="small muted">Ник</span>
            <div style="display:flex;gap:6px;align-items:center">
              <span class="cred-val">${esc(a.nickname)}</span>
              <button class="copy-btn" type="button" id="blru-cp-nick">📋</button>
            </div>
          </div>
          <div class="cred-line">
            <span class="small muted">Пароль</span>
            <div style="display:flex;gap:6px;align-items:center">
              <span class="cred-val" id="blru-dt-pw" data-shown="0">••••••••</span>
              <button class="copy-btn" type="button" id="blru-pw-vis">👁</button>
              <button class="copy-btn" type="button" id="blru-cp-pw">📋</button>
            </div>
          </div>
          <div class="cred-line"><span class="small muted">Сервер / Уровень</span><span><b>${esc(a.server)}</b> • <b>${blruLvlLabel(a.level)}</b></span></div>
          <div class="cred-line"><span class="small muted">Баланс</span><b>${esc(a.money_str)}</b></div>
          <div class="cred-line"><span class="small muted">Имущество</span><span><b>${esc(a.property_str && a.property_str !== "0К" ? a.property_str : "Нет")}</b>${a.property && a.property !== "NONE" && !String(a.property_str || "").includes(a.property) ? ` <span class="small muted">(${esc(a.property)})</span>` : ""}</span></div>
          <div class="cred-line"><span class="small muted">Добыча / бонусы</span><span class="small">${esc(a.bonuses || "—")}</span></div>
          <div class="cred-line">
            <span class="small muted">Даты</span>
            <span class="small muted">доб. ${esc((a.created_at || "—").slice(0, 16))}${a.listed_at ? ` · выст. ${esc(a.listed_at.slice(0, 16))}` : ""}${a.sold_at ? ` · прод. ${esc(a.sold_at.slice(0, 16))}` : ""}</span>
          </div>
        </div>

        <div class="card" style="margin:10px 0 0;padding:11px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px">
            <b style="font-size:13.5px">📋 Предпросмотр лота FunPay</b>
            <span class="tag muted-t">${a.using_custom_template ? "Свой шаблон" : "Стандарт"}</span>
          </div>
          <div class="small muted" style="font-weight:600">Заголовок (${esc((pv.summary_ru || "").length)}/100):</div>
          <div style="display:flex;gap:6px;align-items:center;margin-top:3px">
            <div style="flex:1;font-weight:600;font-size:13px">${esc(pv.summary_ru || "—")}</div>
            <button class="copy-btn" type="button" id="blru-cp-sum">📋</button>
          </div>
          <div class="small muted" style="font-weight:600;margin-top:8px">Строка автовыдачи (secrets):</div>
          <div style="display:flex;gap:6px;align-items:center;margin-top:3px">
            <div class="mono" style="flex:1;font-size:12px;word-break:break-all">${esc(pv.secrets || "—")}</div>
            <button class="copy-btn" type="button" id="blru-cp-sec">📋</button>
          </div>
          <details class="adv-box" style="margin-top:8px;padding-top:6px">
            <summary>📝 Подробное описание лота (RU)</summary>
            <div style="display:flex;justify-content:flex-end;margin-top:6px"><button class="copy-btn" type="button" id="blru-cp-desc">📋 Копировать описание</button></div>
            <pre class="preview-pre">${esc(pv.desc_ru || "—")}</pre>
          </details>
        </div>

        <details class="adv-box" style="margin-top:10px">
          <summary>✏️ Изменить данные / цену аккаунта</summary>
          <div style="margin-top:8px">
            <div class="field"><label>Пароль</label><input id="blru-ed-pw" type="text" value="${esc(a.password)}" /></div>
            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
              <div class="field"><label>LVL</label><input id="blru-ed-lvl" type="number" min="0" max="999" value="${esc(a.level)}" /></div>
              <div class="field"><label>Баланс (₽)</label><input id="blru-ed-bal" type="number" min="0" value="${esc(a.balance)}" /></div>
              <div class="field"><label>Своя цена (₽)</label><input id="blru-ed-pr" type="number" min="0" placeholder="авто" value="${esc(a.price_override || "")}" /></div>
            </div>
            <div class="field"><label>Имущество (property)</label><input id="blru-ed-prop" type="text" value="${esc(a.property || "NONE")}" /></div>
            <button class="btn" id="blru-ed-save" type="button">💾 Сохранить параметры</button>
          </div>
        </details>

        <div class="row-actions" style="margin-top:12px">
          <button class="chip-btn" type="button" id="blru-dt-price">💰 Цена</button>
          ${["ready", "paused", "error"].includes(a.status) ? `<button class="chip-btn success" type="button" id="blru-dt-pub">🚀 Выставить</button>` : ""}
          ${a.status === "on_sale" && a.offer_id ? `<button class="chip-btn primary" type="button" id="blru-dt-fpedit">${SVG_ICONS.edit}<span>Редактор FunPay</span></button>` : ""}
          ${a.funpay_url ? `<button class="chip-btn" type="button" id="blru-dt-fpurl">${SVG_ICONS.external}<span>На FunPay</span></button>` : ""}
          ${a.status === "ready" ? `<button class="chip-btn warn" type="button" id="blru-dt-pause">⏸ Пауза</button>` : ""}
          ${["paused", "error"].includes(a.status) ? `<button class="chip-btn" type="button" id="blru-dt-ready">▶ В очередь</button>` : ""}
          <button class="chip-btn danger" type="button" id="blru-dt-del">${SVG_ICONS.trash}<span>Удалить</span></button>
        </div>
      `;

      $("blru-cp-nick").onclick = (e) => copyText(a.nickname, "Ник скопирован", e.currentTarget);
      $("blru-cp-pw").onclick = (e) => copyText(a.password, "Пароль скопирован", e.currentTarget);
      $("blru-cp-sum").onclick = (e) => copyText(pv.summary_ru || "", "Заголовок скопирован", e.currentTarget);
      $("blru-cp-sec").onclick = (e) => copyText(pv.secrets || "", "Строка автовыдачи скопирована", e.currentTarget);
      $("blru-cp-desc").onclick = (e) => copyText(pv.desc_ru || "", "Описание скопировано", e.currentTarget);
      $("blru-pw-vis").onclick = () => {
        const pwEl = $("blru-dt-pw");
        if (!pwEl) return;
        const next = pwEl.dataset.shown !== "1";
        pwEl.dataset.shown = next ? "1" : "0";
        pwEl.textContent = next ? (a.password || "—") : "••••••••";
      };
      if ($("blru-dt-ord")) $("blru-dt-ord").onclick = () => { closeModal(); openOrderDetail(a.order_id); };
      if ($("blru-dt-fpurl")) $("blru-dt-fpurl").onclick = () => openExternalUrl(a.funpay_url);
      if ($("blru-dt-fpedit")) $("blru-dt-fpedit").onclick = () => openLotEditor(1442, Number(a.offer_id));
      $("blru-dt-price").onclick = () => openBlruAccountPriceModal(a);

      $("blru-ed-save").onclick = () => withBtnBusy($("blru-ed-save"), "⏳ Сохраняю...", async () => {
        try {
          await api("/api/blru/account/update", {
            method: "POST",
            body: {
              fp_key: a.fp_key,
              password: $("blru-ed-pw").value,
              level: $("blru-ed-lvl").value,
              balance: $("blru-ed-bal").value,
              property: $("blru-ed-prop").value,
              price_override: $("blru-ed-pr").value,
            },
          });
          haptic("ok");
          toast("✅ Данные аккаунта обновлены");
          openBlruAccountDetailModal(a.fp_key);
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      });

      if ($("blru-dt-pub")) {
        $("blru-dt-pub").onclick = () => withBtnBusy($("blru-dt-pub"), "⏳ Публикую...", async () => {
          try {
            const r = await api("/api/blru/publish", { method: "POST", body: { fp_key: a.fp_key } });
            if (r.published_count > 0) { haptic("ok"); toast("✅ Лот опубликован!"); closeModal(); }
            else { toast(`⚠️ ${(r.errors || ["Ошибка"])[0]}`); }
            renderBlruQueueView(true);
          } catch (err) { toast(`⚠️ ${err.message}`); }
        });
      }
      const changeStatus = (btn, toStatus) => withBtnBusy(btn, "⏳...", async () => {
        try {
          await api("/api/blru/account/status", { method: "POST", body: { fp_key: a.fp_key, status: toStatus } });
          haptic("ok");
          if (toStatus === "delete") { toast("🗑 Удалено"); closeModal(); }
          else openBlruAccountDetailModal(a.fp_key);
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      });
      if ($("blru-dt-pause")) $("blru-dt-pause").onclick = (e) => changeStatus(e.currentTarget, "paused");
      if ($("blru-dt-ready")) $("blru-dt-ready").onclick = (e) => changeStatus(e.currentTarget, "ready");
      $("blru-dt-del").onclick = (e) => {
        if (!confirm(`Удалить аккаунт ${a.nickname} из очереди 24/7 бота?`)) return;
        changeStatus(e.currentTarget, "delete");
      };
    } catch (e) {
      $("modal-body").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  function openBlruAccountPriceModal(acc) {
    const isOnSale = acc.status === "on_sale" && acc.offer_id;
    const baseP = state.blruState?.settings?.base_price || 30;
    openModal(`💰 Цена • ${acc.nickname}`, `
      <div class="small muted" style="margin-bottom:8px">${esc(acc.server)} • LVL ${esc(acc.level)} • Баланс ${esc(acc.money_str)}${acc.property_str && acc.property_str !== "0К" ? ` • Имущка ${esc(acc.property_str)}` : ""}</div>
      <div class="field">
        <label>Индивидуальная цена (₽) — оставь пусто или 0 для авто-цены (${esc(acc.effective_price || baseP)} ₽)</label>
        <input id="blru-acc-p" type="number" min="0" max="99999" value="${esc(acc.price_override || "")}" placeholder="${esc(acc.effective_price || baseP)}" />
      </div>
      ${isOnSale ? `
        <div class="switch-row" style="padding:4px 0 10px">
          <span>Обновить сразу на активном лоте #${esc(acc.offer_id)}</span>
          <input id="blru-acc-live" type="checkbox" checked />
        </div>` : ""}
      <div class="row-actions">
        <button class="btn" id="blru-acc-save" style="flex:1">Сохранить</button>
        <button class="btn secondary" id="blru-acc-reset" style="width:auto">Сбросить на авто</button>
      </div>
    `, () => {
      const savePrice = async (val) => {
        try {
          const r = await api("/api/blru/account/price", {
            method: "POST",
            body: {
              fp_key: acc.fp_key,
              price: val,
              apply_live: isOnSale ? Boolean($("blru-acc-live")?.checked) : false,
            },
          });
          haptic("ok");
          toast(r.live_updated ? `✅ Цена ${r.effective_price} ₽ сохранена и обновлена на FunPay` : `✅ Цена: ${r.effective_price} ₽`);
          closeModal();
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      };
      $("blru-acc-save").onclick = () => savePrice($("blru-acc-p").value);
      $("blru-acc-reset").onclick = () => savePrice(null);
    });
  }

  async function openBlruSyncModal() {
    if (!(state.blruState && state.blruState.sync && state.blruState.sync.token)) {
      try {
        const fresh = await api("/api/blru/state");
        state.blruState = fresh;
        setCached("blru:state", fresh);
      } catch (err) {
        return toast(`⚠️ ${err.message}`);
      }
    }
    const sync = state.blruState?.sync || {};
    const origin = window.location.origin;
    openModal("🔗 Подключение ПК (BlRu)", `
      <div class="small muted" style="margin-bottom:10px">
        Укажи эти параметры в программе <b>BlRu</b> (вкладка FunPay → Настройки), чтобы нафармленные аккаунты автоматически попадали в 24/7 бота.
      </div>
      <div class="field">
        <label>URL сервера / Mini App</label>
        <input id="blru-sync-url" type="text" readonly value="${esc(origin)}" />
      </div>
      <div class="field">
        <label>Sync Token</label>
        <input id="blru-sync-tok" type="text" readonly value="${esc(sync.token || "")}" />
      </div>
      <div class="row-actions">
        <button class="btn secondary" id="blru-copy-url" style="flex:1">📋 Копировать URL</button>
        <button class="btn" id="blru-copy-tok" style="flex:1">🔑 Копировать токен</button>
      </div>
      ${sync.last_pc_sync_at ? `<div class="small muted" style="margin-top:10px">Последняя синхронизация ПК: ${esc(sync.last_pc_sync_at)}</div>` : ""}
      ${sync.last_reconcile_at ? `<div class="small muted">Последняя сверка FunPay: ${esc(sync.last_reconcile_at)}</div>` : ""}
    `, () => {
      $("blru-copy-url").onclick = () => copyText(origin, "URL скопирован");
      $("blru-copy-tok").onclick = () => copyText(sync.token || "", "Sync Token скопирован");
    });
  }

  function openNewLotPicker() {
    const nodes = state.lotsData.nodes || [];
    openModal("➕ Новый лот — выбери раздел", `
      <div class="field">
        <label>Твои разделы FunPay</label>
        <select id="new-lot-node">
          ${nodes.map((n) => `<option value="${n.id}">${esc(n.title)} (#${n.id})</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label>Или введи node_id вручную (необязательно)</label>
        <input id="new-lot-custom" type="number" placeholder="Например: 1442" />
      </div>
      <button class="btn" id="btn-go-new-lot">Открыть форму создания</button>
    `, () => {
      $("btn-go-new-lot").onclick = () => {
        const nid = Number($("new-lot-custom").value || $("new-lot-node").value || 0);
        if (!nid) return toast("Укажи раздел");
        closeModal();
        openLotEditor(nid, 0);
      };
    });
  }

  function getObservedBuyerRatio() {
    const samples = (state.lotsData.lots || [])
      .filter((l) => Number(l.price_num) > 0 && Number(l.buyer_price) > 0 && Number(l.buyer_price) >= Number(l.price_num))
      .map((l) => Number(l.buyer_price) / Number(l.price_num));
    if (!samples.length) return 1.10;
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  }

  function attachBuyerPricePreview(inputEl, boxEl, nodeId = 1442) {
    if (!inputEl || !boxEl) return;
    let timer = null;
    let seq = 0;
    const render = async () => {
      const raw = String(inputEl.value || "").replace(",", ".").trim();
      const val = parseFloat(raw);
      if (!raw || !Number.isFinite(val) || val <= 0) {
        boxEl.innerHTML = `<div class="cred-box" style="margin-top:4px;padding:8px 10px"><span class="small muted">Введи цену — здесь сразу покажется цена у покупателя</span></div>`;
        return;
      }
      const mySeq = ++seq;
      const approx = (val * getObservedBuyerRatio()).toFixed(2);
      boxEl.innerHTML = `
        <div class="cred-box" style="margin-top:4px;padding:8px 10px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span class="small muted">Цена покупателю (примерно):</span>
            <b style="color:var(--link);font-size:14px">~ ${approx} ₽</b>
          </div>
          <div class="small muted" style="margin-top:2px">Уточняю точный расчёт FunPay...</div>
        </div>
      `;
      try {
        const res = await api(`/api/lots/calc?node=${nodeId || 1442}&price=${encodeURIComponent(val)}`);
        if (mySeq !== seq) return;
        if (!res || !res.buyer_price_str) {
          boxEl.innerHTML = `
            <div class="cred-box" style="margin-top:4px;padding:8px 10px">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                <span class="small muted">Цена покупателю (ориентир):</span>
                <b style="color:var(--link);font-size:14px">~ ${approx} ₽</b>
              </div>
            </div>
          `;
          return;
        }
        const rubMethods = (res.methods || []).filter((m) => /₽|rub|руб/i.test(m.unit || "")).slice(0, 4);
        boxEl.innerHTML = `
          <div class="cred-box" style="margin-top:4px;padding:8px 10px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
              <span class="small muted">Цена покупателю (от):</span>
              <b style="color:var(--link);font-size:14px">${esc(res.buyer_price_str)}</b>
            </div>
            ${rubMethods.length ? `<div class="small muted" style="margin-top:4px;line-height:1.35">${rubMethods.map((m) => `${esc(m.name)}: <b>${esc(m.price)} ${esc(m.unit)}</b>`).join(" • ")}</div>` : ""}
          </div>
        `;
      } catch (_) {
        if (mySeq === seq) {
          boxEl.innerHTML = `
            <div class="cred-box" style="margin-top:4px;padding:8px 10px">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                <span class="small muted">Цена покупателю (ориентир):</span>
                <b style="color:var(--link);font-size:14px">~ ${approx} ₽</b>
              </div>
            </div>
          `;
        }
      }
    };
    inputEl.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(render, 200);
    });
    render();
  }

  async function openLotEditor(nodeId, offerId) {
    haptic("light");
    openModal(offerId ? `Редактировать лот #${offerId}` : `Новый лот (раздел #${nodeId})`, `<div class="center-msg">Загружаю поля формы FunPay...</div>`);
    try {
      const f = await api(`/api/lots/form?node=${nodeId}&offer=${offerId}`);
      const extraHtml = (f.fields || []).map((fld) => {
        if (fld.kind === "select") {
          return `<div class="field"><label>${esc(fld.label)}</label><select data-extra="${esc(fld.name)}">${fld.options.map((o) => `<option value="${esc(o.value)}" ${o.value === fld.value ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select></div>`;
        }
        if (fld.kind === "checkbox") {
          return `<div class="switch-row"><span>${esc(fld.label)}</span><input type="checkbox" data-extra-cb="${esc(fld.name)}" ${fld.value ? "checked" : ""} /></div>`;
        }
        return `<div class="field"><label>${esc(fld.label)}</label><input type="text" data-extra="${esc(fld.name)}" value="${esc(fld.value)}" /></div>`;
      }).join("");
      const secLines = (f.secrets || "").split(/\r?\n/).filter((x) => x.trim()).length;

      $("modal-body").innerHTML = `
        <div class="row-actions" style="margin-top:0;margin-bottom:10px;justify-content:space-between;align-items:center">
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <span class="tag ${f.active ? "ok" : "pause"}">${f.active ? "Активен" : "Выключен"}</span>
            <span class="tag muted-t">${f.auto_delivery ? "Автовыдача" : "Ручная выдача"}</span>
            ${offerId ? `<span class="tag muted-t">#${offerId}</span>` : ""}
          </div>
          ${offerId ? `<button class="chip-btn" type="button" id="lf-open-fp">${SVG_ICONS.external}<span>На FunPay</span></button>` : ""}
        </div>
        <div class="field"><label>Краткое описание (RU)</label><input id="lf-sum-ru" type="text" value="${esc(f.summary_ru)}" /></div>
        <div class="field"><label>Подробное описание (RU)</label><textarea id="lf-desc-ru">${esc(f.desc_ru)}</textarea></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <div class="field"><label>Цена продавцу (₽)</label><input id="lf-price" type="text" value="${esc(f.price)}" /></div>
          <div class="field"><label>Наличие</label><input id="lf-amt" type="text" value="${esc(f.amount)}" /></div>
        </div>
        <div id="lf-calc" style="margin:-4px 0 10px"></div>
        <div class="switch-row"><span>Лот активен</span><input id="lf-active" type="checkbox" ${f.active ? "checked" : ""} /></div>
        <div class="switch-row"><span>Автовыдача</span><input id="lf-ad" type="checkbox" ${f.auto_delivery ? "checked" : ""} /></div>
        <div class="field" style="margin-top:8px">
          <label>Строки автовыдачи (secrets) — <span id="sec-cnt">${secLines}</span> шт.</label>
          <textarea id="lf-secrets" class="mono" style="min-height:110px">${esc(f.secrets)}</textarea>
        </div>
        ${extraHtml}
        <div style="display:flex;gap:8px;margin-top:12px">
          <button class="btn" id="lf-save" style="flex:1">💾 Сохранить</button>
          ${offerId ? `<button class="btn danger" id="lf-del" style="width:auto;padding:10px 14px" title="Удалить лот">${SVG_ICONS.trash}</button>` : ""}
        </div>
      `;
      if ($("lf-open-fp")) $("lf-open-fp").onclick = () => openExternalUrl(`https://funpay.com/lots/offer?id=${offerId}`);
      $("lf-secrets").oninput = () => {
        $("sec-cnt").textContent = String($("lf-secrets").value.split(/\r?\n/).filter((x) => x.trim()).length);
      };
      attachBuyerPricePreview($("lf-price"), $("lf-calc"), f.node_id || nodeId || 1442);
      $("lf-save").onclick = async () => {
        const extra_fields = {};
        $("modal-body").querySelectorAll("[data-extra]").forEach((el) => { extra_fields[el.dataset.extra] = el.value; });
        $("modal-body").querySelectorAll("[data-extra-cb]").forEach((el) => { extra_fields[el.dataset.extraCb] = el.checked; });
        $("lf-save").disabled = true;
        try {
          await api("/api/lots/save", {
            method: "POST",
            body: {
              node_id: f.node_id, offer_id: f.offer_id,
              summary_ru: $("lf-sum-ru").value, desc_ru: $("lf-desc-ru").value,
              price: $("lf-price").value, amount: $("lf-amt").value,
              active: $("lf-active").checked, auto_delivery: $("lf-ad").checked,
              secrets: $("lf-secrets").value, extra_fields,
            },
          });
          haptic("ok"); toast("✅ Лот сохранён!"); closeModal(); renderLotsTab(true);
        } catch (e) {
          $("lf-save").disabled = false; haptic("err"); toast(`⚠️ ${e.message}`);
        }
      };
      if ($("lf-del")) {
        $("lf-del").onclick = () => {
          if (!confirm(`Удалить лот #${offerId} с FunPay?`)) return;
          api("/api/lots/save", { method: "POST", body: { node_id: f.node_id, offer_id: f.offer_id, deleted: true, confirm: true } })
            .then(() => { haptic("ok"); toast("🗑 Лот удалён"); closeModal(); renderLotsTab(true); })
            .catch((e) => toast(`⚠️ ${e.message}`));
        };
      }
    } catch (e) {
      $("modal-body").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  function openBulkPriceModal() {
    const ids = Array.from(state.lotsSelected);
    if (!ids.length) return toast("Сначала отметь галочками нужные лоты");
    const selLots = (state.lotsData.lots || []).filter((x) => state.lotsSelected.has(x.id));
    const firstLot = selLots[0];
    const calcNode = (firstLot && firstLot.node_id) ? firstLot.node_id : 1442;
    const prefill = selLots.length === 1 && firstLot && firstLot.price_num ? String(firstLot.price_num) : "";
    openModal(`💰 Массовая цена (${ids.length} лотов)`, `
      <div class="field"><label>Новая цена (получишь на счёт, ₽)</label><input id="bp-val" type="number" step="0.01" placeholder="Например: 25" value="${esc(prefill)}" /></div>
      <div id="bp-calc" style="margin:-4px 0 10px"></div>
      <div id="bp-status" class="small muted" style="margin-bottom:10px"></div>
      <button class="btn" id="bp-go">Применить к ${ids.length} лотам</button>
    `, () => {
      attachBuyerPricePreview($("bp-val"), $("bp-calc"), calcNode);
      $("bp-go").onclick = async () => {
        const pr = $("bp-val").value;
        if (!pr || Number(pr) <= 0) return toast("Введи цену > 0");
        $("bp-go").disabled = true;
        try {
          const r = await api("/api/lots/bulk-price", { method: "POST", body: { lot_ids: ids, price: pr } });
          const jid = r.job_id;
          const timer = setInterval(async () => {
            try {
              const j = await api(`/api/jobs/${jid}`);
              if ($("bp-status")) $("bp-status").textContent = `Прогресс: ${j.done}/${j.total}...`;
              if (j.status !== "running") {
                clearInterval(timer);
                haptic("ok");
                toast(`✅ Обновлено: ${(j.ok || []).length}, ошибок: ${(j.errors || []).length}`);
                state.lotsSelected.clear();
                closeModal();
                renderLotsTab(true);
              }
            } catch (_) { clearInterval(timer); }
          }, 1200);
        } catch (e) { $("bp-go").disabled = false; toast(`⚠️ ${e.message}`); }
      };
    });
  }

  // ==================== TAB 4: SUPPORT TICKETS ====================
  function ticketStatusBucket(status) {
    const s = String(status || "").toLowerCase().replace(/ё/g, "е");
    if (/решен|закрыт/.test(s)) return "done";
    if (/ожидан/.test(s)) return "wait";
    return "open";
  }

  function drawTicketsList(box) {
    if (!box) return;
    const all = state.tickets || [];
    const flt = state.ticketsFilter || "all";
    const q = (state.ticketsQuery || "").trim().toLowerCase().replace(/^#/, "");

    const cntAll = all.length;
    const cntOpen = all.filter((t) => ticketStatusBucket(t.status) === "open").length;
    const cntWait = all.filter((t) => ticketStatusBucket(t.status) === "wait").length;
    const cntDone = all.filter((t) => ticketStatusBucket(t.status) === "done").length;

    const pillsBox = $("tickets-pills");
    if (pillsBox) {
      const specs = [
        ["all", `Все (${cntAll})`],
        ["open", `🔔 Открытые (${cntOpen})`],
        ["wait", `⏳ В ожидании (${cntWait})`],
        ["done", `✅ Решённые (${cntDone})`],
      ];
      pillsBox.innerHTML = specs.map(([k, lbl]) =>
        `<button class="pill ${flt === k ? "active" : ""}" data-tf="${k}">${lbl}</button>`
      ).join("");
      pillsBox.querySelectorAll("[data-tf]").forEach((b) => {
        b.onclick = () => {
          haptic("light");
          const next = b.dataset.tf;
          state.ticketsFilter = (next !== "all" && state.ticketsFilter === next) ? "all" : next;
          drawTicketsList(box);
        };
      });
    }

    const filtered = all.filter((t) => {
      if (flt !== "all" && ticketStatusBucket(t.status) !== flt) return false;
      if (q) {
        const hay = [t.id, t.subject, t.status, t.updated, t.order_id, t.search_text].filter(Boolean).join(" ");
        if (!searchMatch(hay, q)) return false;
      }
      return true;
    });

    if (!all.length) {
      redrawStable(box, "none", `<div class="center-msg">Заявок пока нет</div>`);
      return;
    }
    if (!filtered.length) {
      const allBtn = flt !== "all"
        ? `<div style="margin-top:10px"><button id="t-search-all" class="chip-btn" type="button">🔎 Показать во «Все (${all.length})»</button></div>`
        : "";
      redrawStable(box, `empty:${flt}:${q}`, `<div class="center-msg">Заявок не найдено${allBtn}</div>`);
      if ($("t-search-all")) {
        $("t-search-all").onclick = () => { state.ticketsFilter = "all"; drawTicketsList(box); };
      }
      return;
    }
    const sig = JSON.stringify([flt, q, filtered]);
    const changed = redrawStable(box, sig, filtered.map((t) => {
      const bkt = ticketStatusBucket(t.status);
      const stCls = bkt === "done" ? "ok" : bkt === "wait" ? "pause" : "esc";
      return `
        <div class="card ticket-card st-${bkt}" data-tid="${t.id}">
          <div class="ticket-top">
            <div class="ticket-id-wrap">
              <span class="card-title mono">#${t.id}</span>
              <span class="tag ${stCls}">${esc(t.status)}</span>
              ${t.order_id ? `<span class="tag ok">#${esc(t.order_id)}</span>` : ""}
            </div>
            <div class="ticket-date">${esc(t.updated || "")}</div>
          </div>
          <div class="ticket-subj">${esc(t.subject)}</div>
        </div>`;
    }).join(""));
    if (!changed) return;
    box.querySelectorAll("[data-tid]").forEach((el) => {
      el.onclick = () => openTicketDetail(Number(el.dataset.tid));
    });
  }

  async function renderTicketsTab(force = false) {
    setHeader("Запросы", "support.funpay.com", `<button class="chip-btn primary" id="t-new">${SVG_ICONS.plus}<span>Заявка</span></button><button class="icon-btn" id="t-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("t-ref").onclick = async () => {
      const btn = $("t-ref");
      if (btn) btn.classList.add("spinning");
      try {
        await loadTickets(true, Boolean(state.tickets && state.tickets.length), true);
      } finally {
        if ($("t-ref")) $("t-ref").classList.remove("spinning");
      }
    };
    $("t-new").onclick = () => openNewTicketModal("", "");
    if (!state.ticketsFilter) state.ticketsFilter = "all";
    if (typeof state.ticketsQuery !== "string") state.ticketsQuery = "";
    setViewHtml(`
      <div class="sticky-tools">
        ${searchBoxHtml("t-q", "Поиск: #тикет, #заказ, тема, покупатель...", state.ticketsQuery)}
        <div id="tickets-pills" class="pills pills-wrap"></div>
      </div>
      <div id="tickets-list" class="list"><div class="center-msg">Загружаю заявки...</div></div>
    `, true);
    bindSearchBox("t-q", (v) => { state.ticketsQuery = v; }, () => drawTicketsList($("tickets-list")));
    await loadTickets(force);
    startLiveRefresh(() => loadTickets(false, true), LIVE.tickets, typingGuard, onTab("tickets"));
  }

  async function loadTickets(force = false, silent = false, manualToast = false) {
    if (!$("tickets-list")) return;
    const cached = !force ? getCached("tickets") : null;
    if (cached && !silent) {
      state.tickets = cached.tickets || [];
      drawTicketsList($("tickets-list"));
    }
    try {
      const d = await api(`/api/tickets?refresh=${force ? 1 : 0}`, { timeout: silent ? 25000 : 60000 });
      setCached("tickets", d);
      if (state.tab === "tickets" && !state.subView) {
        state.tickets = d.tickets || [];
        drawTicketsList($("tickets-list"));
      }
      if (manualToast) toast("✅ Заявки обновлены", 1400);
    } catch (e) {
      if (manualToast) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached && $("tickets-list")) {
        redrawStable($("tickets-list"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
      }
    }
  }

  async function viewTicketAttachment(attUrl) {
    try {
      toast("Загружаю вложение...");
      const r = await api(`/api/tickets/attachment?url=${encodeURIComponent(attUrl)}`, { timeout: 25000 });
      if (r && r.data_url && String(r.mime || "").startsWith("image/")) {
        showLightbox(r.data_url);
        return;
      }
      window.open(attUrl, "_blank", "noopener");
    } catch (e) {
      toast(`⚠️ ${e.message}`);
    }
  }

  async function openTicketDetail(ticketId, silent = false, manualForce = false) {
    if (!silent) {
      haptic("light");
      stopPolling();
      state.activeChatId = null;
      state.chatOpenSeq = (state.chatOpenSeq || 0) + 1;
      state.listScroll = view.scrollTop;
      state.subView = { type: "ticket", ticketId };
      setHeader(`Заявка #${ticketId}`, "support.funpay.com", `<button class="icon-btn" id="td-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, true);
      $("td-ref").onclick = () => openTicketDetail(ticketId, false, true);
      resetBoxHtml(view, `<div class="center-msg">Загружаю переписку тикета #${ticketId}...</div>`);
    }
    if (manualForce && ($("td-ref2") || $("td-ref"))) ($("td-ref2") || $("td-ref")).classList.add("spinning");
    try {
      const t = await api(`/api/tickets/${ticketId}?refresh=${manualForce ? 1 : 0}`, { timeout: silent ? 15000 : 45000 });
      if (!state.subView || state.subView.type !== "ticket" || Number(state.subView.ticketId) !== Number(ticketId)) return;
      const stBkt = ticketStatusBucket(t.status);
      const stCls = stBkt === "done" ? "ok" : stBkt === "wait" ? "pause" : "esc";
      if (!silent) {
        setHeader(`Заявка #${t.id}`, `${t.status || "Поддержка"} • в реальном времени`, `<button class="icon-btn" id="td-ref2" title="Обновить">${SVG_ICONS.refresh}</button>`, true);
        if ($("td-ref2")) $("td-ref2").onclick = () => openTicketDetail(ticketId, true, true);
      } else {
        topSub.textContent = `${t.status || "Поддержка"} • в реальном времени`;
      }
      if (manualForce) toast("✅ Заявка обновлена", 1400);
      const myName = (state.bootstrap?.username || "").toLowerCase();
      const msgsHtml = (t.comments || []).map((c) => {
        const aLow = String(c.author || "").toLowerCase();
        const isMe = myName && aLow.includes(myName);
        const roleBadge = isMe
          ? `<span class="tag ok">👤 Вы</span>`
          : `<span class="tag pause">🛡 Поддержка</span>`;
        return `
          <div class="card comment-card ${isMe ? "is-me" : "is-support"}">
            <div class="comment-head">
              <div class="small muted" style="font-weight:600">${esc(c.author || "—")}</div>
              ${roleBadge}
            </div>
            <div class="comment-body">${esc(c.text)}</div>
            ${(c.attachments || []).length ? `<div class="row-actions">${c.attachments.map((u, i) => `<button class="chip-btn" type="button" data-att="${esc(u)}">🖼 Вложение ${i + 1}</button>`).join("")}</div>` : ""}
          </div>`;
      }).join("");
      const orderBtnsHtml = (t.orders || []).length
        ? `<div class="row-actions">${t.orders.map((o) => `<button class="chip-btn" type="button" data-toid="${esc(o)}">📦 #${esc(o)}</button>`).join("")}</div>`
        : "";
      const headHtml = `
        <div class="card ticket-card st-${stBkt}">
          <div class="ticket-top">
            <div class="card-title" style="overflow-wrap:anywhere">${esc(t.title)}</div>
            ${t.status ? `<span class="tag ${stCls}">${esc(t.status)}</span>` : ""}
          </div>
          ${orderBtnsHtml}
        </div>`;

      // При тихом обновлении обновляем только шапку и комментарии, не трогая форму набора ответа
      const headBox = silent ? $("td-head-box") : null;
      const msgsBox = silent ? $("td-msgs-box") : null;
      if (silent && headBox && msgsBox) {
        redrawStable(headBox, JSON.stringify([t.status, t.title, t.orders]), headHtml);
        redrawStable(msgsBox, JSON.stringify(t.comments || []), msgsHtml);
        view.querySelectorAll("[data-att]").forEach((b) => { b.onclick = () => viewTicketAttachment(b.dataset.att); });
        view.querySelectorAll("[data-toid]").forEach((b) => { b.onclick = () => openOrderDetail(b.dataset.toid, false, false, { type: "ticket", ticketId }); });
        return;
      }

      const quickTemplates = [
        ["⏳ Не подтверждает", "Здравствуйте! Покупатель так и не вышел на связь и не подтвердил заказ, прошу закрыть заказ в нашу пользу."],
        ["📎 Добавил детали", "Здравствуйте! Прикрепляю дополнительные скриншоты и пояснения по заказу."],
        ["✅ Вопрос решён", "Здравствуйте! Вопрос с покупателем уже решён, заявку можно закрывать. Спасибо!"],
      ];
      const replyForm = t.can_reply ? `
        <div class="card">
          <div class="small muted" style="margin-bottom:6px;font-weight:600">Быстрые ответы</div>
          <div class="pills pills-wrap" style="padding-top:0;margin-bottom:8px">
            ${quickTemplates.map(([lbl], idx) => `<button class="pill" type="button" data-tq="${idx}">${lbl}</button>`).join("")}
          </div>
          <div class="field"><label>Ответить в поддержку</label><textarea id="tr-msg" placeholder="Текст ответа..."></textarea></div>
          <input id="tr-file" type="file" accept="image/*" multiple class="hidden" />
          <div id="tr-files-lbl" class="small muted" style="margin-bottom:8px"></div>
          <div style="display:flex;gap:8px">
            <button class="btn secondary" id="tr-add-file" style="width:auto">📎 Скриншот</button>
            <button class="btn" id="tr-send">Отправить ответ</button>
          </div>
        </div>` : `<div class="center-msg">Тикет закрыт для ответов</div>`;
      resetBoxHtml(view, `
        <div class="list">
          <div id="td-head-box" data-sig="${esc(JSON.stringify([t.status, t.title, t.orders]))}">${headHtml}</div>
          <div id="td-msgs-box" data-sig="${esc(JSON.stringify(t.comments || []))}">${msgsHtml}</div>
          ${replyForm}
        </div>
      `);
      view.querySelectorAll("[data-att]").forEach((b) => {
        b.onclick = () => viewTicketAttachment(b.dataset.att);
      });
      view.querySelectorAll("[data-toid]").forEach((b) => {
        b.onclick = () => openOrderDetail(b.dataset.toid, false, false, { type: "ticket", ticketId });
      });
      view.querySelectorAll("[data-tq]").forEach((b) => {
        b.onclick = () => {
          const idx = Number(b.dataset.tq);
          const ta = $("tr-msg");
          if (ta && quickTemplates[idx]) {
            ta.value = quickTemplates[idx][1];
            ta.focus();
          }
        };
      });
      let queuedAtts = [];
      if ($("tr-add-file")) {
        $("tr-add-file").onclick = () => $("tr-file").click();
        $("tr-file").onchange = async (e) => {
          for (const f of Array.from(e.target.files || [])) {
            try { queuedAtts.push(await compressImageToBase64(f)); } catch (err) { toast(`⚠️ ${err.message}`); }
          }
          e.target.value = "";
          $("tr-files-lbl").textContent = queuedAtts.length ? `Прикреплено скриншотов: ${queuedAtts.length}` : "";
        };
        $("tr-send").onclick = async () => {
          $("tr-send").disabled = true;
          try {
            await api(`/api/tickets/${ticketId}/reply`, { method: "POST", body: { message: $("tr-msg").value, attachments: queuedAtts } });
            haptic("ok"); toast("✅ Ответ отправлен!"); openTicketDetail(ticketId, false);
          } catch (e) { $("tr-send").disabled = false; toast(`⚠️ ${e.message}`); }
        };
      }
      startLiveRefresh(
        () => openTicketDetail(ticketId, true),
        LIVE.ticket,
        typingGuard,
        () => Boolean(state.subView) && state.subView.type === "ticket" && Number(state.subView.ticketId) === Number(ticketId),
      );
    } catch (e) {
      if (manualForce) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (silent) return;
      resetBoxHtml(view, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    } finally {
      if (manualForce) {
        if ($("td-ref2")) $("td-ref2").classList.remove("spinning");
        if ($("td-ref")) $("td-ref").classList.remove("spinning");
      }
    }
  }

  function openNewTicketModal(prefillOid = "", prefillBuyer = "") {
    let atts = [];
    openModal("🎫 Новая заявка в поддержку", `
      <div class="field">
        <label>Тема обращения</label>
        <select id="nt-topic">
          <option value="201">Покупатель забыл подтвердить заказ</option>
          <option value="202" ${prefillOid ? "" : "selected"}>Проблема с покупателем в заказе</option>
          <option value="203">Пожаловаться на отзыв покупателя</option>
        </select>
      </div>
      <div class="field"><label>Номер заказа</label><input id="nt-oid" type="text" placeholder="Например: CARSWCGY" value="${esc(prefillOid)}" /></div>
      <div class="field"><label>Сообщение</label><textarea id="nt-msg" placeholder="Опишите ситуацию...">${prefillOid ? `Здравствуйте! Заказ #${prefillOid} (покупатель ${prefillBuyer}). ` : ""}</textarea></div>
      <input id="nt-file" type="file" accept="image/*" multiple class="hidden" />
      <div id="nt-flbl" class="small muted" style="margin-bottom:8px"></div>
      <div style="display:flex;gap:8px">
        <button class="btn secondary" id="nt-add-f" style="width:auto">📎 Скрин</button>
        <button class="btn" id="nt-go">Создать заявку</button>
      </div>
    `, () => {
      $("nt-add-f").onclick = () => $("nt-file").click();
      $("nt-file").onchange = async (e) => {
        for (const f of Array.from(e.target.files || [])) {
          try { atts.push(await compressImageToBase64(f)); } catch (err) { toast(`⚠️ ${err.message}`); }
        }
        e.target.value = "";
        $("nt-flbl").textContent = atts.length ? `Прикреплено: ${atts.length}` : "";
      };
      $("nt-go").onclick = async () => {
        $("nt-go").disabled = true;
        try {
          const r = await api("/api/tickets", {
            method: "POST",
            body: { mode: "custom", topic_id: $("nt-topic").value, order_id: $("nt-oid").value, message: $("nt-msg").value, attachments: atts },
          });
          haptic("ok");
          toast(`✅ Заявка #${r.ticket_id || ""} создана!`);
          closeModal();
          if (state.tab === "tickets") renderTicketsTab(true);
        } catch (e) { $("nt-go").disabled = false; toast(`⚠️ ${e.message}`); }
      };
    });
  }

  function openReviewAiTicketModal(orderId, buyer = "", reviewObj = null, onSubmitted = null) {
    const oid = String(orderId || "").trim().replace(/^#/, "").toUpperCase();
    const st = Number((reviewObj && reviewObj.stars) || 1);
    const revTxt = (reviewObj && reviewObj.text) || "";
    const verdictMap = {
      strong: ["ok", "🟢 Высокие шансы"],
      medium: ["warn", "🟡 Средние шансы"],
      appeal: ["warn", "🟠 Повторный тикет / апелляция"],
      weak: ["danger", "🔴 Сложный случай"],
    };

    openModal(`🤖 ИИ-тикет на отзыв #${oid}`, `
      <div class="small muted" style="margin-bottom:8px">
        ${buyer ? `<b>${esc(buyer)}</b> • ` : ""}<span style="color:#f5c542">${"★".repeat(st)}${"☆".repeat(Math.max(0, 5 - st))}</span>
        ${revTxt ? `<div style="margin-top:4px;color:var(--text)">«${esc(revTxt)}»</div>` : ""}
      </div>
      <div id="rait-meta" class="cred-box small">⏳ ИИ изучает переписку, скриншоты и предыдущие тикеты…</div>
      <div id="rait-prev" class="small muted" style="margin:6px 0"></div>
      <div class="field" style="margin-top:8px">
        <label>Пожелание / акцент для ИИ (необязательно)</label>
        <input id="rait-hint" type="text" placeholder="Например: прошло 48ч без доказательств / мат в отзыве" />
      </div>
      <div class="field">
        <label>Текст тикета в поддержку (можно отредактировать перед отправкой)</label>
        <textarea id="rait-body" style="min-height:175px" placeholder="Формирую текст обращения..."></textarea>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn secondary" id="rait-regen" style="flex:1;min-width:130px" disabled>🔄 Переписать ИИ</button>
        <button class="btn" id="rait-send" style="flex:1;min-width:150px" disabled>🚀 Отправить тикет</button>
      </div>
    `, () => {
      const loadDraft = async () => {
        $("rait-regen").disabled = true;
        $("rait-send").disabled = true;
        $("rait-meta").innerHTML = "⏳ ИИ изучает переписку, скриншоты и прошлые тикеты…";
        try {
          const hint = ($("rait-hint")?.value || "").trim();
          const d = await api(`/api/reviews/${encodeURIComponent(oid)}/ai-ticket/draft`, {
            method: "POST",
            body: { hint },
            timeout: 90000,
          });
          if (!$("rait-body")) return;
          $("rait-body").value = d.ticket_body || "";
          const [cls, vLbl] = verdictMap[d.verdict] || ["warn", "🟡 Оценка ИИ"];
          $("rait-meta").innerHTML = `<span class="tag ${cls}">${vLbl}</span> <span style="margin-left:6px">${esc(d.summary || "")}</span>`;
          const prev = Array.isArray(d.previous_tickets) ? d.previous_tickets : [];
          if (prev.length) {
            $("rait-prev").innerHTML = "📚 Прошлые тикеты: " + prev.map((t) => {
              const sup = t.last_support_text ? ` — ${esc(t.last_support_author || "Саппорт")}: «${esc(String(t.last_support_text).slice(0, 110))}…»` : "";
              return `<div style="margin-top:3px">• <b>#${t.id}</b> (${esc(t.status || "?")})${sup}</div>`;
            }).join("");
          } else {
            $("rait-prev").innerHTML = "📚 Ранее тикетов по этому заказу не найдено.";
          }
          $("rait-regen").disabled = false;
          $("rait-send").disabled = false;
        } catch (e) {
          if ($("rait-meta")) $("rait-meta").innerHTML = `⚠️ Ошибка генерации: ${esc(e.message)}<div class="small muted" style="margin-top:4px">Нажми «🔄 Переписать ИИ» или введи текст ниже вручную.</div>`;
          if ($("rait-body") && !$("rait-body").value) $("rait-body").placeholder = "Не удалось сгенерировать автоматически — нажми «🔄 Переписать ИИ» или введи текст вручную...";
          if ($("rait-regen")) $("rait-regen").disabled = false;
          if ($("rait-send")) $("rait-send").disabled = false;
        }
      };

      $("rait-regen").onclick = loadDraft;
      $("rait-send").onclick = async () => {
        const bodyTxt = ($("rait-body")?.value || "").trim();
        if (bodyTxt.length < 20) { toast("⚠️ Сначала дождитесь текста или введите его"); return; }
        $("rait-send").disabled = true;
        $("rait-regen").disabled = true;
        $("rait-send").textContent = "Отправляю...";
        try {
          const hint = ($("rait-hint")?.value || "").trim();
          const res = await api(`/api/reviews/${encodeURIComponent(oid)}/ai-ticket/submit`, {
            method: "POST",
            body: { ticket_body: bodyTxt, hint },
            timeout: 60000,
          });
          haptic("ok");
          const tid = res.ticket_id;
          toast(`✅ Тикет #${tid || ""} отправлен в поддержку!`);
          closeModal();
          if (typeof onSubmitted === "function") onSubmitted(res);
          if (state.tab === "tickets") renderTicketsTab(true);
        } catch (e) {
          haptic("err");
          toast(`⚠️ ${e.message}`);
          if ($("rait-send")) {
            $("rait-send").disabled = false;
            $("rait-regen").disabled = false;
            $("rait-send").textContent = "🚀 Отправить тикет";
          }
        }
      };

      loadDraft();
    });
  }

  function balHasValue(b) {
    if (!b || typeof b !== "object") return false;
    return Number(b.rub || 0) > 0 || Number(b.usd || 0) > 0 || Number(b.eur || 0) > 0 || Number(b.avail_rub || 0) > 0;
  }

  function bestCachedBalance(prevBal) {
    const candidates = [
      prevBal,
      state.profile?.balance,
      state.bootstrap?.balance,
      state.finance?.balance,
      getCached("profile")?.balance,
      getCached("bootstrap")?.balance,
      getCached("finance")?.balance,
    ];
    return candidates.find((b) => balHasValue(b)) || null;
  }

  function preserveBalance(nextBal, prevBal) {
    const fallback = bestCachedBalance(prevBal);
    if (!nextBal || typeof nextBal !== "object") {
      return fallback ? { ...fallback, stale: true } : { rub: 0, usd: 0, eur: 0, ok: false, stale: true };
    }
    if (balHasValue(nextBal)) {
      if (state.bootstrap && typeof state.bootstrap === "object") {
        state.bootstrap.balance = nextBal;
      }
      return nextBal;
    }
    if (!nextBal.confirmed_zero && fallback) {
      return { ...fallback, stale: true };
    }
    return nextBal;
  }

  // ==================== TAB 5: PROFILE / FINANCE / REVIEWS / BOT / SETTINGS ====================
  async function renderMoreTab(force = false) {
    const subTxt = state.bootstrap?.username ? `${state.bootstrap.username} • в реальном времени` : "в реальном времени";
    setHeader("Профиль и бот", subTxt, `<button class="icon-btn" id="m-settings" title="Настройки">${SVG_ICONS.settings}</button><button class="icon-btn" id="m-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("m-settings").onclick = () => { state.moreSub = "settings"; renderMoreTab(false); };

    const loadCurrentSub = async (isForce) => {
      const s = state.moreSub;
      const btn = $("m-ref");
      if (isForce && btn) btn.classList.add("spinning");
      try {
        if (s === "overview") await drawProfileOverview(isForce);
        else if (s === "stats") await drawStatsHistory(isForce);
        else if (s === "finance") await drawFinance(isForce);
        else if (s === "reviews") await drawReviews(isForce);
        else if (s === "settings") drawSettings();
        else await drawBotControl(false, isForce);
      } finally {
        if ($("m-ref")) $("m-ref").classList.remove("spinning");
      }
    };
    $("m-ref").onclick = () => loadCurrentSub(true);

    if (!$("more-body")) {
      setViewHtml(`
        <div class="sticky-tools">
          <div class="pills pills-wrap" style="padding-top:0">
            <button class="pill ${state.moreSub === "overview" ? "active" : ""}" data-ms="overview">📊 Профиль</button>
            <button class="pill ${state.moreSub === "stats" ? "active" : ""}" data-ms="stats">📈 Статистика</button>
            <button class="pill ${state.moreSub === "finance" ? "active" : ""}" data-ms="finance">💳 Финансы</button>
            <button class="pill ${state.moreSub === "reviews" ? "active" : ""}" data-ms="reviews">⭐ Отзывы</button>
            <button class="pill ${state.moreSub === "bot" ? "active" : ""}" data-ms="bot">🤖 Бот и AI</button>
            <button class="pill ${state.moreSub === "settings" ? "active" : ""}" data-ms="settings">🎨 Настройки</button>
          </div>
        </div>
        <div id="more-body"><div class="center-msg">Загружаю...</div></div>
      `, true);
    } else {
      view.querySelectorAll("[data-ms]").forEach((b) => { b.classList.toggle("active", b.dataset.ms === state.moreSub); });
    }
    view.querySelectorAll("[data-ms]").forEach((b) => {
      b.onclick = () => { haptic("light"); stopPolling(); state.subView = null; state.activeChatId = null; view.scrollTop = 0; state.moreSub = b.dataset.ms; if ($("more-body")) resetBoxHtml($("more-body"), `<div class="center-msg">Загружаю...</div>`); renderMoreTab(false); };
    });

    // Запускаем автообновление сразу, не дожидаясь ответа сети
    const sub = state.moreSub;
    const here = () => onTab("more")() && state.moreSub === sub;
    if (sub === "overview") startLiveRefresh(() => drawProfileOverview(false, true), LIVE.stats, typingGuard, here);
    else if (sub === "stats") startLiveRefresh(() => drawStatsHistory(false, true), LIVE.stats, typingGuard, here);
    else if (sub === "finance") startLiveRefresh(() => drawFinance(false, true), LIVE.stats, typingGuard, here);
    else if (sub === "reviews") startLiveRefresh(() => drawReviews(false, true), LIVE.stats, typingGuard, here);
    else if (sub === "bot") startLiveRefresh(() => drawBotControl(true), LIVE.bot, botControlGuard, here);

    await loadCurrentSub(force);
  }

  // Пока идёт тест ответа ИИ (ввели фразу или читают результат) — панель не перерисовываем
  function botControlGuard() {
    if (typingGuard()) return true;
    const q = $("ai-test-in");
    const out = $("ai-test-out");
    return Boolean((q && String(q.value || "").trim()) || (out && String(out.textContent || "").trim()));
  }

  function renderProfileBox(box, p, syncing = false) {
    if (!box || !p) return;
    const st = p.stats || {};
    const hasStats = Object.keys(st).length > 0;
    const day = st.today || st.day || {};
    const calWk = st.cal_week || st.week || {};
    const mo = st.month || {};
    const daySum = day.revenue ?? day.sum ?? 0;
    const calWkSum = calWk.revenue ?? calWk.sum ?? 0;
    const moSum = mo.revenue ?? mo.sum ?? 0;
    const pendCnt = st.pending_total ?? st.unconfirmed ?? 0;
    const updTs = p.updated_at ? new Date(Number(p.updated_at) * 1000) : new Date();
    const updStr = `${String(updTs.getHours()).padStart(2, "0")}:${String(updTs.getMinutes()).padStart(2, "0")}:${String(updTs.getSeconds()).padStart(2, "0")}`;
    const syncBadge = syncing ? " • обновляю…" : "";
    const balStale = p.balance && (p.balance.stale || p.balance.ok === false) ? ` <span class="small muted">(кэш)</span>` : "";
    const rubTotal = Number(p.balance?.rub || 0);
    const hasAvail = p.balance && p.balance.avail_rub != null && Number.isFinite(Number(p.balance.avail_rub));
    const rubAvail = hasAvail ? Number(p.balance.avail_rub) : rubTotal;
    const rubHold = Math.max(0, rubTotal - rubAvail);
    const showSplit = hasAvail && Math.abs(rubTotal - rubAvail) >= 0.01;
    const moHint = st.early_stop ? ` (неполн.)` : "";
    redrawStable(box, JSON.stringify({ p, syncing }), `
      <div class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <div style="display:flex;align-items:center;gap:12px">
            ${renderAvatar(p.username || "FP", p.avatar || "", 52)}
            <div>
              <div class="card-title" style="font-size:17px">${esc(p.username)}</div>
              <div class="small muted">⭐ ${esc(p.rating || "—")} • ${esc(p.reviews_count || "")}</div>
            </div>
          </div>
          <span class="small muted" style="white-space:nowrap;display:inline-flex;align-items:center;gap:5px"><span class="live-dot"></span>${updStr}${syncBadge}</span>
        </div>
        <div class="cred-box" style="margin-top:10px">
          <div class="cred-line"><span>Баланс ₽${balStale}</span><b style="font-size:17px">${rubTotal.toFixed(2)} ₽</b></div>
          ${showSplit ? `<div class="cred-line"><span class="small muted">Доступно к выводу</span><b>${rubAvail.toFixed(2)} ₽</b></div>` : ""}
          ${showSplit && rubHold >= 0.01 ? `<div class="cred-line"><span class="small muted">В удержании</span><span class="small muted">${rubHold.toFixed(2)} ₽</span></div>` : ""}
          ${p.balance?.usd ? `<div class="cred-line"><span>USD</span><b>${p.balance.usd.toFixed(2)} $</b></div>` : ""}
          ${p.balance?.eur ? `<div class="cred-line"><span>EUR</span><b>${p.balance.eur.toFixed(2)} €</b></div>` : ""}
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat-card"><div class="small muted">Сегодня</div><div class="stat-val">${hasStats ? Math.round(daySum) + " ₽" : "…"}</div><div class="small muted">${hasStats ? (day.sold || 0) + " продаж" : "обновляю…"}</div></div>
        <div class="stat-card"><div class="small muted">За неделю</div><div class="stat-val">${hasStats ? Math.round(calWkSum) + " ₽" : "…"}</div><div class="small muted">${hasStats ? (calWk.sold || 0) + " продаж" : "обновляю…"}</div></div>
        <div class="stat-card"><div class="small muted">За месяц${moHint}</div><div class="stat-val">${hasStats ? Math.round(moSum) + " ₽" : "…"}</div><div class="small muted">${hasStats ? (mo.sold || 0) + " продаж" : "обновляю…"}</div></div>
        <div class="stat-card"><div class="small muted">Неподтвержд.</div><div class="stat-val">${hasStats ? pendCnt : "…"}</div><div class="small muted">${hasStats ? "в ожидании" : "обновляю…"}</div></div>
      </div>
      <div class="card">
        <div class="card-title">🏆 Топ серверов (30 дн)</div>
        ${(p.top_servers || []).length
          ? p.top_servers.map((s) => `<div class="card-row"><span>${esc(s.server)}</span><b>${s.count} шт • ${Math.round((s.revenue ?? s.sum) || 0)} ₽</b></div>`).join("")
          : `<div class="small muted">${hasStats ? "Нет данных" : "Загрузка статистики…"}</div>`}
        <button type="button" class="stats-cta-btn" id="btn-open-full-stats">
          <span>📈 Вся статистика с начала и выбор дня</span>
          <span>→</span>
        </button>
      </div>
    `);
    const goStats = $("btn-open-full-stats");
    if (goStats) {
      goStats.onclick = () => {
        haptic("light");
        stopPolling();
        state.moreSub = "stats";
        if ($("more-body")) resetBoxHtml($("more-body"), `<div class="center-msg">Загружаю статистику...</div>`);
        renderMoreTab(false);
      };
    }
  }

  async function drawProfileOverview(force, silent = false) {
    const box = $("more-body");
    if (!box) return;
    let cached = state.profile || getCached("profile");
    if (cached && state.bootstrap?.balance && Number(state.bootstrap.server_time || 0) >= Number(cached.updated_at || 0)) {
      cached = { ...cached, balance: preserveBalance(state.bootstrap.balance, cached.balance) };
    }
    const prevStatsOk = cached && cached.stats && Object.keys(cached.stats).length > 0;
    const cacheAgeSec = cached?.updated_at ? (Date.now() / 1000 - Number(cached.updated_at)) : 1e9;
    const showSyncHint = Boolean(cached && !silent && (force || cacheAgeSec > 60));
    if (cached && !silent) {
      state.profile = cached;
      renderProfileBox(box, cached, showSyncHint);
    }
    if (showSyncHint && $("m-ref")) $("m-ref").classList.add("spinning");
    try {
      const p = await api(`/api/profile?refresh=${force ? 1 : 0}`, { timeout: silent ? 25000 : 45000 });
      const newStatsOk = p && p.stats && Object.keys(p.stats).length > 0;
      if (!newStatsOk && prevStatsOk) {
        p.stats = cached.stats;
        if (!(p.top_servers || []).length && (cached.top_servers || []).length) p.top_servers = cached.top_servers;
      }
      p.balance = preserveBalance(p.balance, cached?.balance);
      state.profile = p;
      if (state.bootstrap && p.balance) {
        state.bootstrap.balance = preserveBalance(p.balance, state.bootstrap.balance);
        setCached("bootstrap", state.bootstrap);
      }
      if (newStatsOk || !prevStatsOk) setCached("profile", p);
      if (state.tab === "more" && state.moreSub === "overview" && !state.subView) {
        renderProfileBox($("more-body"), p, false);
      }
      if (force) toast("✅ Профиль обновлён", 1500);
    } catch (e) {
      if (cached && state.tab === "more" && state.moreSub === "overview" && !state.subView) {
        renderProfileBox($("more-body"), cached, false);
      }
      if (force) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached && $("more-body")) redrawStable($("more-body"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    } finally {
      if (!force && $("m-ref")) $("m-ref").classList.remove("spinning");
    }
  }

  function shiftIsoDay(isoDay, deltaDays) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay || ""));
    if (!m) return String(isoDay || "");
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + deltaDays * 86400000;
    const d = new Date(t);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }

  function fmtRuDay(isoDay, withWd = false) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay || ""));
    if (!m) return String(isoDay || "—");
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    const mos = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
    const wds = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
    const base = `${Number(m[3])} ${mos[d.getUTCMonth()] || m[2]} ${m[1]}`;
    return withWd ? `${base} (${wds[d.getUTCDay()]})` : base;
  }

  function orderStatusBadge(st) {
    const s = String(st || "").toLowerCase();
    if (s === "paid") return `<span class="badge-pill warn">⏳ Ожидает</span>`;
    if (s === "refunded") return `<span class="badge-pill danger">↩️ Возврат</span>`;
    return `<span class="badge-pill ok">✅ Закрыт</span>`;
  }

  async function loadStatsDayOrders(dayStr) {
    if (!dayStr || state.statsDayLoading === dayStr) return;
    state.statsDayLoading = dayStr;
    try {
      const res = await api(`/api/stats/day?date=${encodeURIComponent(dayStr)}`, { timeout: 12000 });
      if (res && Array.isArray(res.orders)) {
        state.statsDayCache[dayStr] = res;
      }
    } catch (_) {
      state.statsDayCache[dayStr] = { day: dayStr, orders: [], error: true };
    } finally {
      if (state.statsDayLoading === dayStr) state.statsDayLoading = "";
      if (state.tab === "more" && state.moreSub === "stats" && !state.subView && state.statsHistory) {
        renderStatsHistoryBox($("more-body"), state.statsHistory, false);
      }
    }
  }

  function renderStatsHistoryBox(box, h, syncing = false) {
    if (!box || !h) return;
    const sum = h.summary || {};
    const daysMap = h.days || {};
    const todayDay = h.today_day || new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
    const firstDay = sum.first_day || todayDay;
    if (!state.statsDay || state.statsDay > todayDay) state.statsDay = todayDay;
    const selDay = state.statsDay;

    const recentOrders = (h.recent_orders_by_day || {})[selDay];
    const cachedDay = state.statsDayCache[selDay];
    const dayInfo = daysMap[selDay] || { revenue: 0, earned: 0, refund: 0, sold: 0, closed: 0, paid: 0, refunded: 0, avg_check: 0, servers: [] };
    const dayHasOrders = (Number(dayInfo.sold || 0) + Number(dayInfo.refunded || 0)) > 0;
    const dayOrders = Array.isArray(recentOrders) ? recentOrders : (cachedDay && Array.isArray(cachedDay.orders) ? cachedDay.orders : null);
    if (dayHasOrders && dayOrders === null && state.statsDayLoading !== selDay) {
      loadStatsDayOrders(selDay);
    }

    // Построение ряда дней для интерактивного графика
    const cr = state.statsChartRange || "14d";
    const chartDays = [];
    if (cr === "month") {
      const ym = selDay.slice(0, 7);
      const [yy, mm] = ym.split("-").map(Number);
      const daysInMo = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
      for (let d = 1; d <= daysInMo; d++) {
        const ds = `${ym}-${String(d).padStart(2, "0")}`;
        if (ds > todayDay) break;
        if (firstDay && ds < firstDay && ds < selDay) continue;
        chartDays.push(ds);
      }
      if (!chartDays.length) chartDays.push(selDay);
    } else {
      const span = cr === "30d" ? 30 : 14;
      for (let i = span - 1; i >= 0; i--) {
        const ds = shiftIsoDay(todayDay, -i);
        chartDays.push(ds);
      }
    }
    let chartMax = 1;
    let chartRevSum = 0;
    let chartSoldSum = 0;
    chartDays.forEach((ds) => {
      const rec = daysMap[ds];
      const r = rec ? Math.max(0, Number(rec.revenue || 0)) : 0;
      if (r > chartMax) chartMax = r;
      if (rec) {
        chartRevSum += Number(rec.revenue || 0);
        chartSoldSum += Number(rec.sold || 0);
      }
    });

    const best = sum.best_day || null;
    const yestDay = shiftIsoDay(todayDay, -1);
    const prev2Day = shiftIsoDay(todayDay, -2);
    const topRange = state.statsTopRange || "all";
    const srvList = ((h.servers || {})[topRange]) || [];
    const srvMax = srvList.length ? Math.max(1, Number(srvList[0].revenue || 0)) : 1;
    const months = h.months || [];
    const moMax = months.length ? Math.max(1, ...months.map((m) => Number(m.revenue || 0))) : 1;

    const statusLine = h.complete
      ? `✅ Black Russia с ${fmtRuDay(firstDay)} • ${sum.total_sold || 0} продаж (${h.total_orders || 0} зак.)`
      : `⏳ Докачиваю историю Black Russia (сейчас ${h.total_orders || 0} зак.)…`;
    const updTs = h.updated_at ? new Date(Number(h.updated_at) * 1000) : new Date();
    const updStr = `${String(updTs.getHours()).padStart(2, "0")}:${String(updTs.getMinutes()).padStart(2, "0")}`;

    const sig = JSON.stringify({
      selDay,
      cr,
      topRange,
      syncing,
      upd: h.updated_at,
      total: h.total_orders,
      complete: h.complete,
      dayOrdLen: dayOrders ? dayOrders.length : -1,
      dayLoading: state.statsDayLoading === selDay,
    });

    const prevBars = box.querySelector(".stats-bars");
    const prevBarsScroll = prevBars ? prevBars.scrollLeft : null;

    redrawStable(box, sig, `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="small muted">${statusLine}${syncing ? " • обновляю…" : ""}</div>
          <span class="small muted">${updStr}</span>
        </div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div class="card-title">📅 Статистика за день</div>
          <div style="font-size:20px;font-weight:800;letter-spacing:-0.02em">${Math.round(dayInfo.revenue || 0)} ₽</div>
        </div>
        <div class="small muted" style="margin-top:2px">${fmtRuDay(selDay, true)}${dayInfo.refund > 0 ? ` • возвраты −${Math.round(dayInfo.refund)} ₽` : ""}</div>

        <div class="day-picker-row">
          <button type="button" class="day-nav-btn" id="st-prev-day" ${selDay <= firstDay ? "disabled" : ""} title="Предыдущий день">◀</button>
          <input type="date" id="st-day-pick" class="day-date-input" value="${esc(selDay)}" min="${esc(firstDay)}" max="${esc(todayDay)}" />
          <button type="button" class="day-nav-btn" id="st-next-day" ${selDay >= todayDay ? "disabled" : ""} title="Следующий день">▶</button>
        </div>

        <div class="pills pills-wrap" style="padding:8px 0 2px;gap:6px">
          <button type="button" class="pill ${selDay === todayDay ? "active" : ""}" data-stday="${esc(todayDay)}">Сегодня</button>
          <button type="button" class="pill ${selDay === yestDay ? "active" : ""}" data-stday="${esc(yestDay)}">Вчера</button>
          <button type="button" class="pill ${selDay === prev2Day ? "active" : ""}" data-stday="${esc(prev2Day)}">Позавчера</button>
          ${best ? `<button type="button" class="pill ${selDay === best.day ? "active" : ""}" data-stday="${esc(best.day)}">🏆 Рекорд (${fmtRuDay(best.day).split(" ").slice(0, 2).join(" ")})</button>` : ""}
        </div>

        <div class="stat-grid-3">
          <div class="stat-mini"><div class="lbl">Продажи</div><div class="val">${dayInfo.sold || 0} шт</div></div>
          <div class="stat-mini"><div class="lbl">Ср. чек</div><div class="val">${Math.round(dayInfo.avg_check || 0)} ₽</div></div>
          <div class="stat-mini"><div class="lbl">Ожид / Возвр</div><div class="val">${dayInfo.paid || 0} / ${dayInfo.refunded || 0}</div></div>
        </div>

        ${(dayInfo.servers || []).length ? `
          <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:9px">
            ${dayInfo.servers.map((s) => `<span class="badge-pill">${esc(s.server)}: ${s.count} шт • ${Math.round(s.revenue || 0)} ₽</span>`).join("")}
          </div>` : ""}

        <div style="margin-top:10px;border-top:1px solid var(--border);padding-top:8px">
          <div class="small muted" style="font-weight:600">Заказы за ${fmtRuDay(selDay)}${dayOrders ? ` (${dayOrders.length})` : ""}</div>
          ${!dayHasOrders
            ? `<div class="small muted" style="margin-top:5px">За этот день продаж не было.</div>`
            : dayOrders === null
              ? `<div class="small muted" style="margin-top:5px">⏳ Загружаю заказы дня…</div>`
              : `<div class="day-orders-list">
                  ${dayOrders.map((o) => `
                    <div class="day-order-item" data-stoid="${esc(o.id)}">
                      <div style="min-width:0">
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                          <b>#${esc(o.id)}</b>
                          <span class="small muted">${esc(o.hm || "")}</span>
                          ${orderStatusBadge(o.status)}
                        </div>
                        <div class="small muted" style="margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(o.server || "ПРОЧЕЕ")} • ${esc(o.buyer || "покупатель")}</div>
                      </div>
                      <b style="white-space:nowrap;font-size:14px">${Math.round(o.price || 0)} ₽</b>
                    </div>
                  `).join("")}
                </div>`
          }
        </div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <div class="card-title">📊 График по дням</div>
            <div class="small muted">За период: ${Math.round(chartRevSum)} ₽ • ${chartSoldSum} продаж (тап по столбцу — выбрать день)</div>
          </div>
          <div class="pills" style="padding:0;gap:5px">
            <button type="button" class="pill ${cr === "14d" ? "active" : ""}" data-stcr="14d">14д</button>
            <button type="button" class="pill ${cr === "30d" ? "active" : ""}" data-stcr="30d">30д</button>
            <button type="button" class="pill ${cr === "month" ? "active" : ""}" data-stcr="month">Месяц</button>
          </div>
        </div>
        <div class="stats-bars">
          ${chartDays.map((ds) => {
            const r = daysMap[ds] ? Math.max(0, Number(daysMap[ds].revenue || 0)) : 0;
            const hPct = r > 0 ? Math.max(8, Math.round((r / chartMax) * 100)) : 0;
            const dNum = Number(ds.slice(8, 10));
            const isSel = ds === selDay;
            const isBest = best && ds === best.day;
            const cls = [r <= 0 ? "zero" : "", isBest ? "best" : "", isSel ? "active" : ""].filter(Boolean).join(" ");
            return `
              <div class="stats-bar-col ${cls}" data-stbar="${esc(ds)}" title="${esc(ds)}: ${Math.round(r)} ₽">
                <div class="stats-bar" style="height:${hPct}%"></div>
                <div class="stats-bar-lbl">${dNum}</div>
              </div>`;
          }).join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-title">💎 Вся статистика Black Russia</div>
        <div class="cred-box" style="margin-top:8px">
          <div class="cred-line"><span>Чистая выручка</span><b style="font-size:18px">${Math.round(sum.total_revenue || 0)} ₽</b></div>
          ${sum.total_refund > 0 ? `<div class="cred-line"><span class="small muted">Оборот / Возвраты</span><span class="small muted">${Math.round(sum.total_earned || 0)} ₽ / −${Math.round(sum.total_refund || 0)} ₽ (${sum.refunded || 0} шт)</span></div>` : ""}
          <div class="cred-line"><span class="small muted">Всего продаж</span><b>${sum.total_sold || 0} шт (${sum.closed || 0} закр., ${sum.paid || 0} ожид.)</b></div>
          <div class="cred-line"><span class="small muted">Средний чек</span><b>${Math.round(sum.avg_check || 0)} ₽</b></div>
          <div class="cred-line"><span class="small muted">В среднем в день</span><b>${Math.round(sum.avg_per_cal_day || 0)} ₽ <span class="small muted">(в активный: ${Math.round(sum.avg_per_active_day || 0)} ₽)</span></b></div>
          <div class="cred-line"><span class="small muted">Старт продаж</span><b>${fmtRuDay(sum.first_day)} <span class="small muted">(${sum.days_total || 0} дн., активных ${sum.days_active || 0})</span></b></div>
          ${best ? `<div class="cred-line clickable-row" id="st-best-row"><span class="small muted">🏆 Рекордный день</span><b>${fmtRuDay(best.day)} • ${Math.round(best.revenue || 0)} ₽ (${best.sold} шт)</b></div>` : ""}
          <div class="cred-line"><span class="small muted">Покупателей</span><b>${sum.unique_buyers || 0} <span class="small muted">(повторных: ${sum.repeat_buyers || 0})</span></b></div>
          ${sum.top_buyer ? `<div class="cred-line"><span class="small muted">Топ-покупатель</span><b>${esc(sum.top_buyer.name)} • ${sum.top_buyer.count} зак. (${Math.round(sum.top_buyer.revenue || 0)} ₽)</b></div>` : ""}
        </div>
      </div>

      <div class="card">
        <div class="card-title">🗓 По месяцам (с самого начала)</div>
        ${months.length ? months.map((m) => {
          const wPct = Math.max(4, Math.round((Number(m.revenue || 0) / moMax) * 100));
          return `
            <div class="srv-bar-row clickable-row" data-stmo="${esc(m.month)}">
              <div class="srv-bar-top">
                <b>${esc(m.label)}</b>
                <b>${Math.round(m.revenue || 0)} ₽</b>
              </div>
              <div class="small muted" style="margin-top:2px">${m.sold || 0} продаж • ср. ${Math.round(m.avg_check || 0)} ₽ • актив. дн.: ${m.days_active || 0}${m.refunded ? ` • возвр.: ${m.refunded}` : ""}</div>
              <div class="srv-bar-track"><div class="srv-bar-fill" style="width:${wPct}%"></div></div>
            </div>`;
        }).join("") : `<div class="small muted" style="margin-top:6px">Пока нет данных.</div>`}
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="card-title">🏆 Топ серверов</div>
          <div class="pills" style="padding:0;gap:5px">
            <button type="button" class="pill ${topRange === "all" ? "active" : ""}" data-sttr="all">Всё время</button>
            <button type="button" class="pill ${topRange === "30d" ? "active" : ""}" data-sttr="30d">30д</button>
            <button type="button" class="pill ${topRange === "7d" ? "active" : ""}" data-sttr="7d">7д</button>
          </div>
        </div>
        ${srvList.length ? srvList.map((s) => {
          const wPct = Math.max(4, Math.round((Number(s.revenue || 0) / srvMax) * 100));
          return `
            <div class="srv-bar-row">
              <div class="srv-bar-top">
                <span><b>${esc(s.server)}</b> <span class="small muted">(${s.share_pct}%)</span></span>
                <b>${s.count} шт • ${Math.round(s.revenue || 0)} ₽</b>
              </div>
              <div class="small muted" style="margin-top:2px">ср. ${Math.round(s.avg_price || 0)} ₽${s.refunded ? ` • возвратов: ${s.refunded}` : ""}</div>
              <div class="srv-bar-track"><div class="srv-bar-fill" style="width:${wPct}%"></div></div>
            </div>`;
        }).join("") : `<div class="small muted" style="margin-top:6px">Нет продаж за выбранный период.</div>`}
      </div>
    `);

    const barsEl = box.querySelector(".stats-bars");
    if (barsEl) {
      if (prevBarsScroll !== null) barsEl.scrollLeft = prevBarsScroll;
      else barsEl.scrollLeft = barsEl.scrollWidth;
    }

    const pickDay = (d) => {
      if (!d) return;
      let target = d;
      if (firstDay && target < firstDay) target = firstDay;
      if (target > todayDay) target = todayDay;
      haptic("light");
      state.statsDay = target;
      renderStatsHistoryBox(box, h, syncing);
    };

    const inp = $("st-day-pick");
    if (inp) inp.onchange = () => pickDay(inp.value);
    if ($("st-prev-day")) $("st-prev-day").onclick = () => pickDay(shiftIsoDay(selDay, -1));
    if ($("st-next-day")) $("st-next-day").onclick = () => pickDay(shiftIsoDay(selDay, 1));
    if ($("st-best-row") && best) $("st-best-row").onclick = () => pickDay(best.day);

    box.querySelectorAll("[data-stday]").forEach((b) => { b.onclick = () => pickDay(b.dataset.stday); });
    box.querySelectorAll("[data-stbar]").forEach((b) => { b.onclick = () => pickDay(b.dataset.stbar); });
    box.querySelectorAll("[data-stcr]").forEach((b) => {
      b.onclick = () => { haptic("light"); state.statsChartRange = b.dataset.stcr; renderStatsHistoryBox(box, h, syncing); };
    });
    box.querySelectorAll("[data-sttr]").forEach((b) => {
      b.onclick = () => { haptic("light"); state.statsTopRange = b.dataset.sttr; renderStatsHistoryBox(box, h, syncing); };
    });
    box.querySelectorAll("[data-stmo]").forEach((row) => {
      row.onclick = () => {
        const ym = row.dataset.stmo;
        const firstInMo = Object.keys(daysMap).filter((k) => k.startsWith(ym)).sort().pop() || `${ym}-01`;
        haptic("light");
        state.statsChartRange = "month";
        state.statsDay = firstInMo;
        renderStatsHistoryBox(box, h, syncing);
      };
    });
    box.querySelectorAll("[data-stoid]").forEach((row) => {
      row.onclick = () => openOrderDetail(row.dataset.stoid);
    });
  }

  async function drawStatsHistory(force, silent = false) {
    const box = $("more-body");
    if (!box) return;
    const cached = state.statsHistory || getCached("stats:history");
    const ageSec = cached?.updated_at ? (Date.now() / 1000 - Number(cached.updated_at)) : 1e9;
    const showSync = Boolean(cached && !silent && (force || ageSec > 60 || !cached.complete));
    if (cached && !silent) {
      state.statsHistory = cached;
      renderStatsHistoryBox(box, cached, showSync);
    }
    if (showSync && $("m-ref")) $("m-ref").classList.add("spinning");
    try {
      const h = await api(`/api/stats/history?refresh=${force ? 1 : 0}`, { timeout: silent ? 25000 : 45000 });
      state.statsHistory = h;
      setCached("stats:history", h);
      if (state.tab === "more" && state.moreSub === "stats" && !state.subView) {
        renderStatsHistoryBox($("more-body"), h, false);
      }
      if (force) toast("✅ Статистика обновлена", 1500);
    } catch (e) {
      if (cached && state.tab === "more" && state.moreSub === "stats" && !state.subView) {
        renderStatsHistoryBox($("more-body"), cached, false);
      }
      if (force) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached && $("more-body")) redrawStable($("more-body"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    } finally {
      if (!force && $("m-ref")) $("m-ref").classList.remove("spinning");
    }
  }

  function renderFinanceBox(box, f) {
    if (!box || !f) return;
    const changed = redrawStable(box, JSON.stringify(f), `
      <div class="card">
        <div class="card-title">Баланс: ${(f.balance?.rub || 0).toFixed(2)} ₽</div>
        <div class="small muted" style="margin-top:4px">История операций с FunPay (вывод выполняется на сайте из-за подтверждения по почте).</div>
        <div class="row-actions"><a class="chip-btn" href="https://funpay.com/account/balance" target="_blank">🔗 Страница баланса на FunPay</a></div>
      </div>
      ${(f.transactions || []).map((t) => `
        <div class="card" ${t.order_id ? `data-foid="${esc(t.order_id)}" style="cursor:pointer"` : ""}>
          <div style="display:flex;justify-content:space-between">
            <div class="card-title" style="font-size:14px">${esc(t.title)}</div>
            <b style="color:${t.amount.includes("-") ? "var(--danger)" : "var(--success)"}">${esc(t.amount)}</b>
          </div>
          <div class="small muted">${esc(t.date)} • ${esc(t.status)}</div>
        </div>`).join("") || `<div class="center-msg">Операций нет</div>`}
    `);
    if (changed) box.querySelectorAll("[data-foid]").forEach((el) => { el.onclick = () => openOrderDetail(el.dataset.foid); });
  }

  async function drawFinance(force, silent = false) {
    const box = $("more-body");
    if (!box) return;
    const cached = state.finance || getCached("finance");
    if (cached && !silent) {
      state.finance = cached;
      renderFinanceBox(box, cached);
    }
    try {
      const f = await api(`/api/finance?refresh=${force ? 1 : 0}`, { timeout: silent ? 25000 : 45000 });
      f.balance = preserveBalance(f.balance, cached?.balance);
      state.finance = f;
      setCached("finance", f);
      if (state.tab === "more" && state.moreSub === "finance" && !state.subView) {
        renderFinanceBox($("more-body"), f);
      }
      if (force) toast("✅ Финансы обновлены", 1400);
    } catch (e) {
      if (force) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached && $("more-body")) redrawStable($("more-body"), `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    }
  }

  function renderReviewsBox(box, p) {
    if (!box || !p) return;
    if (!state.reviewsFilter) state.reviewsFilter = "bad";
    const allRevs = p.reviews || [];
    const badRevs = p.bad_reviews || allRevs.filter((r) => Number(r.stars || 5) <= 3);
    const flt = state.reviewsFilter === "all" ? "all" : "bad";
    const list = flt === "bad" ? badRevs : allRevs;
    const sig = JSON.stringify([flt, allRevs.length, badRevs.length, list]);
    const barHtml = `
      <div class="pills" style="margin-bottom:10px;padding-top:0">
        <button class="pill ${flt === "bad" ? "active" : ""}" data-rv-flt="bad">⚠️ Плохие ≤3★ (${badRevs.length})</button>
        <button class="pill ${flt === "all" ? "active" : ""}" data-rv-flt="all">Все последние (${allRevs.length})</button>
      </div>`;
    const cardsHtml = list.map((r, idx) => {
      const oid = String(r.order_id || "").toUpperCase();
      const stars = Number(r.stars || 5);
      const tHist = Array.isArray(r.ticket_history) ? r.ticket_history : [];
      const ticketsRow = tHist.length ? `<div class="row-actions" style="margin-top:6px">${tHist.map((tid) => `<button class="chip-btn" data-rev-open-tid="${Number(tid)}">🎫 Тикет #${Number(tid)}</button>`).join("")}</div>` : "";
      const actionsRow = (oid && stars <= 4) ? `
        <div class="row-actions" style="margin-top:8px">
          <button class="chip-btn warn" data-rev-ai-idx="${idx}">🤖 Написать тикет ИИ</button>
          <button class="chip-btn" data-roid="${esc(oid)}">📦 Заказ #${esc(oid)}</button>
        </div>` : "";
      return `
        <div class="card" ${oid && stars > 4 ? `data-roid="${esc(oid)}" style="cursor:pointer"` : ""}>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <b>${esc(r.author || "Покупатель")}</b>
            <span style="color:#f5c542">${"★".repeat(stars)}${"☆".repeat(Math.max(0, 5 - stars))}</span>
          </div>
          <div class="small muted">${oid ? `#${esc(oid)} • ` : ""}${esc(r.date || "")}${r.detail ? ` • ${esc(r.detail)}` : ""}</div>
          <div style="margin-top:6px">${esc(r.text || "(без текста)")}</div>
          ${r.reply ? `<div class="cred-box small" style="margin-top:6px"><b>Твой ответ:</b> ${esc(r.reply)}</div>` : ""}
          ${ticketsRow}
          ${actionsRow}
        </div>`;
    }).join("") || `<div class="center-msg">${flt === "bad" ? "✅ Плохих отзывов (≤3★) нет" : "Отзывов нет"}</div>`;

    const changed = redrawStable(box, sig, barHtml + cardsHtml);
    if (changed) {
      box.querySelectorAll("[data-rv-flt]").forEach((btn) => {
        btn.onclick = () => {
          state.reviewsFilter = btn.dataset.rvFlt;
          renderReviewsBox(box, p);
        };
      });
      box.querySelectorAll("[data-roid]").forEach((el) => {
        el.onclick = () => openOrderDetail(el.dataset.roid);
      });
      box.querySelectorAll("[data-rev-open-tid]").forEach((el) => {
        el.onclick = (e) => { e.stopPropagation(); openTicketDetail(Number(el.dataset.revOpenTid)); };
      });
      box.querySelectorAll("[data-rev-ai-idx]").forEach((el) => {
        el.onclick = (e) => {
          e.stopPropagation();
          const rv = list[Number(el.dataset.revAiIdx)];
          if (!rv || !rv.order_id) return;
          openReviewAiTicketModal(rv.order_id, rv.author || "", rv, () => drawReviews(true, false));
        };
      });
    }
  }

  async function drawReviews(force, silent = false) {
    const box = $("more-body");
    if (!box) return;
    const cached = state.profile || getCached("profile");
    const prevStatsOk = Boolean(cached && cached.stats && Object.keys(cached.stats).length > 0);
    if (cached && !silent) {
      state.profile = cached;
      renderReviewsBox(box, cached);
    }
    if (force && $("m-ref")) $("m-ref").classList.add("spinning");
    try {
      const p = await api(`/api/profile?refresh=${force ? 1 : 0}`, { timeout: silent ? 25000 : 45000 });
      const newStatsOk = Boolean(p && p.stats && Object.keys(p.stats).length > 0);
      if (!newStatsOk && prevStatsOk) {
        p.stats = cached.stats;
        if (!(p.top_servers || []).length && (cached.top_servers || []).length) p.top_servers = cached.top_servers;
      }
      p.balance = preserveBalance(p.balance, cached?.balance);
      state.profile = p;
      setCached("profile", p);
      if (state.tab === "more" && state.moreSub === "reviews" && !state.subView) {
        renderReviewsBox($("more-body"), p);
      }
      if (force) toast("✅ Отзывы обновлены", 1400);
    } catch (e) {
      if (force) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached) redrawStable(box, `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    } finally {
      if (force && $("m-ref")) $("m-ref").classList.remove("spinning");
    }
  }

  function renderBotCtrlBox(box, st, logs, keepLogTop) {
    if (!box || !st) return;
    const botSig = JSON.stringify([st.ai_enabled, st.purge_enabled, st.ram_mb, st.ai_chats, st.bans, logs.lines || []]);
    if (box.dataset.botSig === botSig && $("log-box")) return;
    box.dataset.botSig = botSig;
    const upMin = Math.floor((st.uptime_sec || 0) / 60);
    box.innerHTML = `
      <div class="card">
        <div class="card-title">🤖 Управление ботом</div>
        <div class="card-row"><span class="muted">Аптайм</span><b>${Math.floor(upMin / 60)} ч ${upMin % 60} м</b></div>
        ${st.ram_mb ? `<div class="card-row"><span class="muted">Память (Kerit)</span><b>${st.ram_mb} / 256 МБ</b></div>` : ""}
        <div class="switch-row">
          <span><b>AI-автоответчик</b></span>
          <input id="sw-ai" type="checkbox" ${st.ai_enabled ? "checked" : ""} />
        </div>
        <div class="switch-row">
          <span><b>Автоудаление пустых лотов</b></span>
          <input id="sw-purge" type="checkbox" ${st.purge_enabled ? "checked" : ""} />
        </div>
        <div class="row-actions">
          <button class="chip-btn" id="btn-purge-now">🧹 Удалить пустые сейчас</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">🧪 Тест ответа ИИ</div>
        <div class="field"><input id="ai-test-in" type="text" placeholder="Фраза покупателя (напр: я купил где пароль)" /></div>
        <div class="switch-row" style="padding:2px 0 8px"><span class="small muted">Симулировать наличие заказа</span><input id="ai-test-ord" type="checkbox" /></div>
        <button class="btn secondary" id="btn-ai-test">Проверить ответ</button>
        <div id="ai-test-out" class="small" style="margin-top:8px"></div>
      </div>

      ${(st.ai_chats || []).length ? `
        <div class="card">
          <div class="card-title">Активные паузы / эскалации AI</div>
          ${st.ai_chats.map((c) => `
            <div class="card-row">
              <div><b>${esc(c.name)}</b><div class="small muted">${c.escalated ? "🆘 эскалация " : ""}${c.paused_sec ? `пауза ${Math.ceil(c.paused_sec / 60)}м ` : ""}${c.muted_sec ? `мут ${Math.ceil(c.muted_sec / 60)}м` : ""}</div></div>
              <button class="chip-btn" data-reset-ai="${c.chat_id}">Сбросить</button>
            </div>`).join("")}
        </div>` : ""}

      ${(st.bans || []).length ? `
        <div class="card">
          <div class="card-title">🚫 Бан-лист (${st.bans.length})</div>
          ${st.bans.map((b) => `
            <div class="card-row"><span>${esc(b.name)}</span><button class="chip-btn" data-unban="${b.chat_id}">Разбанить</button></div>`).join("")}
        </div>` : ""}

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <div class="card-title" style="margin:0">📜 Логи (bot.log)</div>
          <button class="chip-btn" id="btn-log-ref">🔄</button>
        </div>
        <div class="log-box" id="log-box">${esc((logs.lines || []).join("\n"))}</div>
      </div>
    `;
    $("log-box").scrollTop = keepLogTop === null ? $("log-box").scrollHeight : keepLogTop;
    $("sw-ai").onchange = async (e) => {
      try { await api("/api/bot/ai-toggle", { method: "POST", body: { enabled: e.target.checked } }); haptic("ok"); toast(e.target.checked ? "🤖 AI включён" : "AI выключен"); }
      catch (err) { toast(`⚠️ ${err.message}`); }
    };
    $("sw-purge").onchange = async (e) => {
      try { await api("/api/bot/purge-toggle", { method: "POST", body: { enabled: e.target.checked } }); haptic("ok"); toast(e.target.checked ? "🧹 Автоочистка вкл" : "Автоочистка выкл"); }
      catch (err) { toast(`⚠️ ${err.message}`); }
    };
    $("btn-purge-now").onclick = async () => {
      toast("⏳ Проверяю пустые лоты...");
      try { const r = await api("/api/bot/purge-empty", { method: "POST" }); haptic("ok"); toast(`🧹 Удалено: ${(r.result || []).length}`); }
      catch (err) { toast(`⚠️ ${err.message}`); }
    };
    $("btn-ai-test").onclick = async () => {
      const q = $("ai-test-in").value.trim();
      if (!q) return;
      $("ai-test-out").textContent = "⏳ Генерирую...";
      try {
        const r = await api("/api/bot/ai-test", { method: "POST", body: { text: q, has_order: $("ai-test-ord").checked } });
        $("ai-test-out").innerHTML = `<div class="cred-box"><div class="small muted">${esc(r.source)} (${esc(r.reason)})${r.escalated ? " • 🆘 зовёт продавца" : ""}</div><div style="margin-top:4px">${esc(r.reply)}</div></div>`;
      } catch (err) { $("ai-test-out").textContent = `⚠️ ${err.message}`; }
    };
    box.querySelectorAll("[data-reset-ai]").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/chats/${b.dataset.resetAi}/ai`, { method: "POST", body: { action: "reset" } });
        toast("✅ Сброшено"); drawBotControl();
      };
    });
    box.querySelectorAll("[data-unban]").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/chats/${b.dataset.unban}/ban`, { method: "POST", body: { banned: false } });
        toast("✅ Разбанен"); drawBotControl();
      };
    });
    $("btn-log-ref").onclick = () => drawBotControl(false, true);
  }

  async function drawBotControl(silent = false, force = false) {
    const box = $("more-body");
    if (!box) return;
    // Читает логи, прокрутив вверх, — возвращаем на то же место после обновления
    const prevLog = $("log-box");
    const keepLogTop = (silent || force) && prevLog && prevLog.scrollTop + prevLog.clientHeight < prevLog.scrollHeight - 40
      ? prevLog.scrollTop
      : null;
    const cached = (!silent && !force) ? getCached("bot_ctrl") : null;
    if (cached && cached.st && !silent) {
      renderBotCtrlBox(box, cached.st, cached.logs || { lines: [] }, keepLogTop);
    }
    try {
      const [st, logs] = await Promise.all([
        api("/api/bot/status", { timeout: silent ? 15000 : 45000 }),
        api("/api/bot/logs?lines=100", { timeout: silent ? 15000 : 45000 }).catch((logErr) => ({ lines: [`⚠️ Не удалось загрузить логи: ${logErr.message}`] })),
      ]);
      setCached("bot_ctrl", { st, logs });
      if (state.tab === "more" && state.moreSub === "bot" && !state.subView) {
        renderBotCtrlBox($("more-body"), st, logs, keepLogTop);
      }
      if (force) toast("✅ Статус и логи обновлены", 1400);
    } catch (e) {
      if (force) toast(`⚠️ Не удалось обновить: ${e.message}`, 3500);
      if (!silent && !cached) redrawStable(box, `err:${Date.now()}`, `<div class="center-msg">⚠️ ${esc(e.message)}</div>`);
    }
  }

  function drawSettings() {
    const box = $("more-body");
    if (!box) return;
    let prefs = loadUiPrefs();

    const wallpapers = [
      { id: "glow", label: "Свечение" },
      { id: "aurora", label: "Аврора" },
      { id: "dots", label: "Точки" },
      { id: "grid", label: "Сетка" },
      { id: "diag", label: "Штрихи" },
      { id: "none", label: "Чистый" },
    ];
    const radii = [
      { v: 10, label: "Острые" },
      { v: 16, label: "Средние" },
      { v: 22, label: "Мягкие" },
    ];
    const fonts = [
      { v: 13.5, label: "Мелкий" },
      { v: 14.5, label: "Обычный" },
      { v: 16, label: "Крупный" },
    ];

    box.innerHTML = `
      <div class="card">
        <div class="card-title">👀 Предпросмотр чата</div>
        <div class="preview-chat">
          <div class="msg-sys">Сегодня</div>
          <div class="bubble in group-start">
            <div class="bubble-text">Привет! Заказ ещё актуален?</div>
            <div class="bubble-meta">22:14</div>
          </div>
          <div class="bubble me group-start">
            <div class="bubble-text">Да, всё готово, вот данные 👇</div>
            <div class="bubble-meta">22:15</div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">🎨 Тема интерфейса</div>
        <div class="small muted" style="margin-top:2px">Подбирает палитру интерфейса и фирменный цвет чата</div>
        <div class="theme-grid">
          ${THEME_PRESETS.map((t) => `
            <button class="theme-card ${prefs.theme === t.id ? "active" : ""}" data-set-theme="${t.id}">
              <span class="theme-mini" style="background:${t.bg2};--t-dot:${t.dot}">
                <span class="theme-mini-top" style="background:${t.bar}"></span>
                <span class="theme-mini-body">
                  <span class="theme-mini-in" style="background:${t.inBg || t.bg}"></span>
                  <span class="theme-mini-out" style="background:${t.dot}"></span>
                </span>
              </span>
              <span class="theme-card-info">
                <span class="theme-card-name">${esc(t.name)}</span>
                <span class="theme-card-tag">${esc(t.tag || "")}</span>
              </span>
            </button>
          `).join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-title">✨ Акцент и цвет моих сообщений</div>
        <div class="swatch-row">
          ${ACCENT_PRESETS.map((c) => `
            <button class="swatch ${String(prefs.accent).toLowerCase() === c.id ? "active" : ""}" data-set-accent="${c.id}" style="background:${c.id}" title="${esc(c.name)}"></button>
          `).join("")}
          <label class="color-picker-wrap" title="Свой цвет">
            <input id="custom-accent-picker" type="color" value="${esc(prefs.accent || "#3b82f6")}" />
          </label>
        </div>

        <div class="card-title" style="margin-top:14px">🖼 Фон чата</div>
        <div class="seg-group cols-3">
          ${wallpapers.map((w) => `
            <button class="seg-btn ${prefs.wallpaper === w.id ? "active" : ""}" data-set-wp="${w.id}">${esc(w.label)}</button>
          `).join("")}
        </div>

        <div class="card-title" style="margin-top:14px">🫧 Скругление пузырей</div>
        <div class="seg-group">
          ${radii.map((r) => `
            <button class="seg-btn ${Number(prefs.radius) === r.v ? "active" : ""}" data-set-rad="${r.v}">${esc(r.label)}</button>
          `).join("")}
        </div>

        <div class="card-title" style="margin-top:14px">🔤 Размер текста в чате</div>
        <div class="seg-group">
          ${fonts.map((f) => `
            <button class="seg-btn ${Number(prefs.fontSize) === f.v ? "active" : ""}" data-set-fs="${f.v}">${esc(f.label)}</button>
          `).join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-title">⚙️ Детали интерфейса</div>
        <div class="switch-row">
          <div>
            <b>Выделять границы и пузыри</b>
            <div class="small muted">Чёткие рамки, чтобы ничего не сливалось</div>
          </div>
          <input id="set-hc" type="checkbox" ${prefs.highContrast ? "checked" : ""} />
        </div>
        <div class="switch-row">
          <div>
            <b>Компактный режим списков</b>
            <div class="small muted">Больше чатов и заказов на экране</div>
          </div>
          <input id="set-compact" type="checkbox" ${prefs.compact ? "checked" : ""} />
        </div>
        <div class="switch-row">
          <div>
            <b>Аватарки в списке чатов</b>
            <div class="small muted">Показывать фото или инициалы покупателей</div>
          </div>
          <input id="set-avatars" type="checkbox" ${prefs.showAvatars !== false ? "checked" : ""} />
        </div>
        <div class="row-actions" style="margin-top:12px">
          <button class="btn secondary" id="btn-reset-ui">Сбросить оформление по умолчанию</button>
        </div>
      </div>
    `;

    const updatePrefs = (patch, rerender = true) => {
      prefs = { ...loadUiPrefs(), ...patch };
      saveUiPrefs(prefs);
      applyUiPrefs(prefs);
      haptic("light");
      if (rerender) drawSettings();
    };

    box.querySelectorAll("[data-set-theme]").forEach((b) => {
      b.onclick = () => {
        const t = THEME_PRESETS.find((x) => x.id === b.dataset.setTheme);
        const patch = { theme: b.dataset.setTheme };
        if (t && t.dot) patch.accent = t.dot;
        updatePrefs(patch);
      };
    });
    box.querySelectorAll("[data-set-accent]").forEach((b) => {
      b.onclick = () => updatePrefs({ accent: b.dataset.setAccent });
    });
    const picker = $("custom-accent-picker");
    if (picker) {
      picker.oninput = (e) => {
        prefs = { ...loadUiPrefs(), accent: e.target.value };
        saveUiPrefs(prefs);
        applyUiPrefs(prefs);
        box.querySelectorAll("[data-set-accent]").forEach((x) => x.classList.remove("active"));
      };
    }
    box.querySelectorAll("[data-set-wp]").forEach((b) => {
      b.onclick = () => updatePrefs({ wallpaper: b.dataset.setWp });
    });
    box.querySelectorAll("[data-set-rad]").forEach((b) => {
      b.onclick = () => updatePrefs({ radius: Number(b.dataset.setRad) });
    });
    box.querySelectorAll("[data-set-fs]").forEach((b) => {
      b.onclick = () => updatePrefs({ fontSize: Number(b.dataset.setFs) });
    });
    $("set-hc").onchange = (e) => updatePrefs({ highContrast: e.target.checked }, false);
    $("set-compact").onchange = (e) => updatePrefs({ compact: e.target.checked }, false);
    $("set-avatars").onchange = (e) => updatePrefs({ showAvatars: e.target.checked }, false);
    $("btn-reset-ui").onclick = () => {
      saveUiPrefs({ ...DEFAULT_UI_PREFS });
      applyUiPrefs({ ...DEFAULT_UI_PREFS });
      haptic("ok");
      toast("Сброшено по умолчанию");
      drawSettings();
    };
  }

  function renderTab(tab, force) {
    if (tab === "chats") renderChatsTab(force);
    else if (tab === "orders") renderOrdersTab(force);
    else if (tab === "lots") renderLotsTab(force);
    else if (tab === "blru") renderBlruQueueView(force);
    else if (tab === "tickets") renderTicketsTab(force);
    else renderMoreTab(force);
  }

  function resolveDeepLink() {
    const sp = new URLSearchParams(window.location.search || "");
    const rawHash = (window.location.hash || "").replace(/^#/, "");
    const hp = new URLSearchParams(rawHash.includes("=") ? rawHash : "");
    const path = (window.location.pathname || "").replace(/\/+$/, "");

    let tab = sp.get("tab") || hp.get("tab") || "";
    let chatId = sp.get("chat_id") || hp.get("chat_id") || "";
    let chatName = sp.get("name") || hp.get("name") || "";
    let orderId = sp.get("order_id") || hp.get("order_id") || "";
    let ticketId = sp.get("ticket_id") || hp.get("ticket_id") || "";

    // Путь вида /open/chat/123, /open/order/ABC, /open/ticket/99, /open/blru
    let m;
    if ((m = path.match(/^\/(?:open\/)?chat\/(\d+)$/i))) {
      tab = "chat"; chatId = chatId || m[1];
    } else if ((m = path.match(/^\/(?:open\/)?order\/([A-Za-z0-9]+)$/i))) {
      tab = "order"; orderId = orderId || m[1];
    } else if ((m = path.match(/^\/(?:open\/)?ticket\/(\d+)$/i))) {
      tab = "ticket"; ticketId = ticketId || m[1];
    } else if ((m = path.match(/^\/open\/(orders|lots|blru|tickets|more|chats)$/i))) {
      tab = tab || m[1].toLowerCase();
    }

    // Fallback: start_param из Telegram Mini App (?tgWebAppStartParam / initDataUnsafe.start_param)
    const startParam = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param)
      || sp.get("tgWebAppStartParam") || hp.get("tgWebAppStartParam") || "";
    if (!tab && startParam) {
      if ((m = startParam.match(/^chat[_:](\d+)$/i))) { tab = "chat"; chatId = m[1]; }
      else if ((m = startParam.match(/^order[_:]([A-Za-z0-9]+)$/i))) { tab = "order"; orderId = m[1]; }
      else if ((m = startParam.match(/^ticket[_:](\d+)$/i))) { tab = "ticket"; ticketId = m[1]; }
      else if (["orders", "lots", "blru", "tickets", "more", "chats"].includes(startParam.toLowerCase())) {
        tab = startParam.toLowerCase();
      }
    }
    return { tab, chatId, chatName, orderId, ticketId };
  }

  function applyDeepLink(fallbackHome = false) {
    const dl = resolveDeepLink();
    if (dl.tab === "chat" && dl.chatId) {
      selectTabOnly("chats");
      openChat(Number(dl.chatId), dl.chatName || "");
      return true;
    }
    if (dl.tab === "order" && dl.orderId) {
      selectTabOnly("orders");
      openOrderDetail(dl.orderId);
      return true;
    }
    if (dl.tab === "ticket" && dl.ticketId) {
      selectTabOnly("tickets");
      openTicketDetail(Number(dl.ticketId));
      return true;
    }
    if (dl.tab && ["orders", "lots", "blru", "tickets", "more", "chats"].includes(dl.tab)) {
      switchTab(dl.tab);
      return true;
    }
    if (fallbackHome) switchTab("chats");
    return false;
  }

  // ==================== BOOT & DEEP LINKS ====================
  async function init() {
    const cachedBoot = getCached("bootstrap");
    if (cachedBoot) state.bootstrap = cachedBoot;
    const cachedBlru = getCached("blru:state");
    if (cachedBlru) { state.blruState = cachedBlru; updateBlruBadge(cachedBlru); }

    const applyFreshProfileSnap = (prof) => {
      if (!prof || typeof prof !== "object") return;
      const prevP = state.profile || getCached("profile");
      prof.balance = preserveBalance(prof.balance, prevP?.balance);
      if ((!prof.stats || !Object.keys(prof.stats).length) && prevP?.stats && Object.keys(prevP.stats).length) {
        prof.stats = prevP.stats;
      }
      state.profile = prof;
      if (prof.stats && Object.keys(prof.stats).length) setCached("profile", prof);
      if (state.bootstrap && prof.balance) {
        state.bootstrap.balance = preserveBalance(prof.balance, state.bootstrap.balance);
        setCached("bootstrap", state.bootstrap);
        if (state.tab === "chats" && !state.subView && topSub) {
          topSub.textContent = `${state.bootstrap.username} • ${Math.round(state.bootstrap.balance?.rub || 0)} ₽`;
        }
      }
      if (state.tab === "more" && state.moreSub === "overview" && !state.subView && $("more-body")) {
        renderProfileBox($("more-body"), prof, false);
      } else if (state.tab === "more" && state.moreSub === "reviews" && !state.subView && $("more-body")) {
        renderReviewsBox($("more-body"), prof);
      }
    };

    api("/api/bootstrap").then((b) => {
      state.bootFailed = false;
      if (b && typeof b === "object") b.balance = preserveBalance(b.balance, cachedBoot?.balance);
      state.bootstrap = b;
      setCached("bootstrap", b);
      if (b && b.profile && typeof b.profile === "object") {
        applyFreshProfileSnap(b.profile);
      } else {
        api("/api/profile", { timeout: 25000 }).then(applyFreshProfileSnap).catch(() => {});
      }
      if (state.tab === "chats" && !state.subView && topSub) {
        topSub.textContent = `${b.username} • ${Math.round(b.balance?.rub || 0)} ₽`;
      } else if (state.tab === "more" && !state.subView && topSub) {
        topSub.textContent = b.username ? `${b.username} • в реальном времени` : "в реальном времени";
      }
    }).catch((e) => {
      state.bootFailed = true;
      if (!state.bootstrap) toast(`⚠️ ${e.message}`, 4000);
    });

    api("/api/blru/state").then((bs) => {
      state.blruState = bs;
      setCached("blru:state", bs);
      updateBlruBadge(bs);
    }).catch(() => {});

    setTimeout(() => {
      const ch = getCached("stats:history");
      if (!ch || !ch.complete || (Date.now() / 1000 - Number(ch.updated_at || 0)) > 60) {
        api("/api/stats/history", { timeout: 25000 }).then((h) => {
          if (h && h.summary) {
            state.statsHistory = h;
            setCached("stats:history", h);
          }
        }).catch(() => {});
      }
    }, 1200);

    applyDeepLink(true);
    window.addEventListener("hashchange", () => { applyDeepLink(false); });

    // Real-time поток событий (/api/live/pulse каждые 2 с из RAM):
    // при любом изменении на бэкенде мгновенно обновляет открытый экран и бейджи.
    let pulseBusy = false;
    const activeLiveTopics = () => {
      if (state.subView) {
        if (state.subView.type === "chat") return ["chats"];
        if (state.subView.type === "order") return ["orders", "profile"];
        if (state.subView.type === "ticket") return ["tickets"];
        if (state.subView.type === "analysis") return ["analysis", "chats"];
      }
      if (state.tab === "chats") return ["chats", "profile"];
      if (state.tab === "orders") return ["orders"];
      if (state.tab === "lots") return ["lots"];
      if (state.tab === "blru") return ["blru"];
      if (state.tab === "tickets") return ["tickets"];
      if (state.tab === "more") return state.moreSub === "bot" ? ["bot"] : ["profile"];
      return [];
    };
    const refreshAfterBotRestart = (bootChanged) => {
      invalidateCachePrefix("");
      if (topSub && state.savedTopSub && topSub.textContent === "🔄 Бот перезапускается...") {
        topSub.textContent = state.savedTopSub;
      }
      toast(bootChanged ? "🟢 Бот перезапущен — данные обновлены" : "🟢 Связь с ботом восстановлена", 2200);
      api("/api/bootstrap", { timeout: 15000 }).then((b) => {
        if (!b || typeof b !== "object") return;
        state.bootstrap = b;
        setCached("bootstrap", b);
        if (b.profile && typeof b.profile === "object") applyFreshProfileSnap(b.profile);
        if (state.tab === "chats" && !state.subView && topSub) {
          topSub.textContent = `${b.username} • ${Math.round(b.balance?.rub || 0)} ₽`;
        } else if (state.tab === "more" && !state.subView && topSub) {
          topSub.textContent = b.username ? `${b.username} • в реальном времени` : "в реальном времени";
        }
      }).catch(() => {});
      api("/api/blru/state", { timeout: 10000 }).then((bs) => {
        state.blruState = bs;
        setCached("blru:state", bs);
        updateBlruBadge(bs);
      }).catch(() => {});
      if (state.subView) {
        if (state.subView.type === "chat" && state.activeChatId) refreshActiveChat(false, true);
        else if (state.subView.type === "order") openOrderDetail(state.subView.orderId, true);
        else if (state.subView.type === "ticket") openTicketDetail(state.subView.ticketId, true);
        else if (state.subView.type === "analysis") openAnalysis(true);
      } else {
        if (state.tab === "chats") loadChats(true, false);
        else if (state.tab === "orders") loadOrders(true, false);
        else if (state.tab === "lots") loadLots(true, false);
        else if (state.tab === "blru") renderBlruQueueView(true);
        else if (state.tab === "tickets") loadTickets(true, false);
        else if (state.tab === "more") renderMoreTab(true);
      }
    };

    const runPulse = async () => {
      maybePerformPendingReload();
      if (pulseBusy || document.hidden) return;
      pulseBusy = true;
      try {
        const p = await api("/api/live/pulse", { timeout: 4500 });
        if (!p || !p.rev) return;
        const wasOffline = state.botOffline;
        state.botOffline = false;
        state.pulseFailCount = 0;

        const newBoot = String(p.boot_id || "").trim();
        const bootChanged = Boolean(state.lastBootId && newBoot && newBoot !== state.lastBootId);
        const recovered = Boolean(wasOffline || (state.bootFailed && newBoot));
        if (newBoot) state.lastBootId = newBoot;

        if (typeof p.unread_total === "number") {
          const b = $("badge-chats");
          if (b) {
            if (p.unread_total > 0) {
              b.textContent = p.unread_total > 99 ? "99+" : String(p.unread_total);
              b.classList.remove("hidden");
            } else b.classList.add("hidden");
          }
        }
        if (typeof p.blru_ready === "number") {
          const eb = $("badge-blru");
          if (eb) {
            if (p.blru_ready > 0) {
              eb.textContent = p.blru_ready > 99 ? "99+" : String(p.blru_ready);
              eb.classList.remove("hidden");
            } else eb.classList.add("hidden");
          }
        }
        if (bootChanged || recovered) {
          state.bootFailed = false;
          state.lastRevs = p.rev;
          refreshAfterBotRestart(bootChanged);
          return;
        }
        const prev = state.lastRevs;
        state.lastRevs = p.rev;
        if (!prev) return;

        if (p.rev.blru !== prev.blru && state.tab !== "blru") {
          api("/api/blru/state", { timeout: 6000 }).then((bs) => {
            state.blruState = bs;
            setCached("blru:state", bs);
            updateBlruBadge(bs);
          }).catch(() => {});
        }
        if (p.rev.profile !== prev.profile && !(state.tab === "more" && (state.moreSub === "overview" || state.moreSub === "reviews") && !state.subView)) {
          api("/api/profile", { timeout: 15000 }).then(applyFreshProfileSnap).catch(() => {});
        }
        if (p.rev.profile !== prev.profile && state.tab === "more" && state.moreSub === "stats" && !state.subView) {
          drawStatsHistory(false, true);
        }
        const topics = activeLiveTopics();
        if (topics.some((t) => p.rev[t] !== prev[t]) && state.liveRun) {
          state.liveRun();
        }
      } catch (_) {
        state.pulseFailCount = (state.pulseFailCount || 0) + 1;
        if (state.pulseFailCount >= 2 && !state.botOffline) {
          state.botOffline = true;
          if (topSub && topSub.textContent !== "🔄 Бот перезапускается...") {
            state.savedTopSub = topSub.textContent;
            topSub.textContent = "🔄 Бот перезапускается...";
          }
        }
        if (state.pulseFailCount % 3 === 0) {
          fetch("/miniapp-version", { cache: "no-store" })
            .then((r) => (r.ok ? r.json() : null))
            .then((j) => { if (j && j.rev) checkFrontendRev(j.rev); })
            .catch(() => {});
        }
      } finally {
        pulseBusy = false;
      }
    };
    setInterval(runPulse, LIVE.pulse);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) runPulse(); });
  }

  init();
})();
