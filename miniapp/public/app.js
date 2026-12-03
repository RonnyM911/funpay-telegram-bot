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
    activeChatMsgs: [],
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
    finance: null,
    botStatus: null,
    moreSub: "overview",
    pollTimer: null,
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
    if (t.id !== "chat-input") document.body.classList.add("kb-open");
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
    { id: "midnight", name: "Контрастная", bg2: "#080d14", bg: "#151f2e", dot: "#3b82f6", bar: "#0f1722" },
    { id: "amoled", name: "AMOLED Чёрная", bg2: "#000000", bg: "#12161f", dot: "#3b82f6", bar: "#090c12" },
    { id: "tgdark", name: "Синий Telegram", bg2: "#0e1621", bg: "#17212b", dot: "#60a5fa", bar: "#17212b" },
    { id: "light", name: "Светлая", bg2: "#e7edf5", bg: "#ffffff", dot: "#2563eb", bar: "#ffffff" },
    { id: "telegram", name: "Авто (Telegram)", bg2: "#17212b", bg: "#22303f", dot: "#60a5fa", bar: "#17212b" },
  ];
  const ACCENT_PRESETS = [
    { id: "#3b82f6", name: "Синий" },
    { id: "#8b5cf6", name: "Фиолетовый" },
    { id: "#10b981", name: "Изумруд" },
    { id: "#06b6d4", name: "Бирюза" },
    { id: "#f43f5e", name: "Малина" },
    { id: "#f59e0b", name: "Янтарь" },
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
  function applyUiPrefs(prefs = loadUiPrefs()) {
    const root = document.documentElement;
    const body = document.body;
    root.dataset.theme = prefs.theme || "midnight";
    root.dataset.hc = prefs.highContrast ? "1" : "0";
    const accent = /^#[0-9a-f]{6}$/i.test(prefs.accent || "") ? prefs.accent : "#3b82f6";
    root.style.setProperty("--accent", accent);
    root.style.setProperty("--accent-2", shadeHex(accent, -26));
    root.style.setProperty("--accent-soft", hexToRgba(accent, 0.18));
    root.style.setProperty("--bubble-radius", `${Number(prefs.radius) || 16}px`);
    root.style.setProperty("--card-radius", `${Math.min(18, Math.max(10, (Number(prefs.radius) || 16) - 1))}px`);
    root.style.setProperty("--msg-font-size", `${Number(prefs.fontSize) || 14.5}px`);
    body.dataset.wallpaper = prefs.wallpaper || "glow";
    body.classList.toggle("compact", Boolean(prefs.compact));
    body.classList.toggle("no-avatars", prefs.showAvatars === false);

    const preset = THEME_PRESETS.find((t) => t.id === root.dataset.theme);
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

  const $ = (id) => document.getElementById(id);
  const view = $("view");
  const topTitle = $("topbar-title");
  const topSub = $("topbar-sub");
  const topAvatar = $("topbar-avatar");
  const topActions = $("topbar-actions");
  const btnBack = $("btn-back");
  const tabbar = $("tabbar");

  const SVG_ICONS = {
    refresh: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
    attach: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
    bolt: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`,
    send: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
    dots: `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`,
    key: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>`,
    plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
    settings: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  };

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

  function copyText(txt, label = "Скопировано") {
    const val = String(txt || "");
    if (!val) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(val).then(() => { haptic("ok"); toast(`📋 ${label}`); }).catch(() => fallbackCopy(val, label));
    } else {
      fallbackCopy(val, label);
    }
  }
  function fallbackCopy(val, label) {
    const ta = document.createElement("textarea");
    ta.value = val;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); haptic("ok"); toast(`📋 ${label}`); } catch (_) {}
    ta.remove();
  }

  async function api(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const isIdempotent = method === "GET" || method === "HEAD";
    const maxAttempts = isIdempotent ? 2 : 1;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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
        });
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch (_) {
          const err = new Error(`HTTP ${res.status}`);
          if (res.status >= 500 && attempt < maxAttempts) { lastErr = err; await new Promise((r) => setTimeout(r, 400)); continue; }
          throw err;
        }
        if (!res.ok || !json.ok) {
          const err = new Error(json.error || `Ошибка HTTP ${res.status}`);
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
      }
    }
    throw lastErr || new Error("Ошибка сети");
  }

  function compressImageToBase64(file, maxDim = 1600, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Файл не является изображением"));
        img.onload = () => {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            const k = Math.min(maxDim / width, maxDim / height);
            width = Math.round(width * k);
            height = Math.round(height * k);
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL("image/jpeg", quality);
          resolve({
            base64: dataUrl.split(",")[1],
            filename: (file.name || "photo").replace(/\.[^.]+$/, "") + ".jpg",
            mime: "image/jpeg",
          });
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

  function openLightbox(src) {
    $("lightbox-img").src = src;
    $("lightbox").classList.remove("hidden");
  }
  $("lightbox").onclick = () => $("lightbox").classList.add("hidden");

  // Navigation
  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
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
    stopPolling();
    state.subView = null;
    state.activeChatId = null;
    view.classList.remove("chat-mode");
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
      switchTab(b.dataset.tab);
    };
  });

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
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
    switchTab("more");
  }

  // ==================== TAB 1: CHATS ====================
  async function renderChatsTab(force = false) {
    setHeader("Чаты", state.bootstrap ? `${state.bootstrap.username} • ${Math.round(state.bootstrap.balance?.rub || 0)} ₽` : "", `<button class="icon-btn" id="act-settings" title="Настройки">${SVG_ICONS.settings}</button><button class="icon-btn" id="act-refresh" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("act-settings").onclick = openSettingsPage;
    $("act-refresh").onclick = () => renderChatsTab(true);

    view.innerHTML = `
      <div class="sticky-tools">
        <input id="chat-q" class="search-input" type="text" placeholder="Поиск чата или текста..." value="${esc(state.chatQuery)}" />
        <div class="pills">
          <button class="pill ${state.chatFilter === "all" ? "active" : ""}" data-f="all">Все</button>
          <button class="pill ${state.chatFilter === "unread" ? "active" : ""}" data-f="unread">Непрочитанные</button>
          <button class="pill ${state.chatFilter === "escalated" ? "active" : ""}" data-f="escalated">🆘 Зовут тебя</button>
        </div>
      </div>
      <div id="chats-list" class="list"><div class="center-msg">Загружаю чаты...</div></div>
    `;
    $("chat-q").oninput = (e) => { state.chatQuery = e.target.value; drawChatsList(); };
    view.querySelectorAll(".pill").forEach((p) => {
      p.onclick = () => {
        state.chatFilter = p.dataset.f;
        view.querySelectorAll(".pill").forEach((x) => x.classList.toggle("active", x.dataset.f === state.chatFilter));
        loadChats(false);
      };
    });

    await loadChats(force);
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (state.tab === "chats" && !state.subView) loadChats(false, true);
    }, 15000);
  }

  function applyChatsPayload(data) {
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

  async function loadChats(force = false, silent = false) {
    const qTrim = state.chatQuery.trim();
    const cKey = `chats:${state.chatFilter}`;
    const cached = !force && !qTrim ? getCached(cKey) : null;
    if (cached && !silent) {
      applyChatsPayload(cached);
    }
    try {
      const data = await api(`/api/chats?filter=${encodeURIComponent(state.chatFilter)}&q=${encodeURIComponent(state.chatQuery)}&refresh=${force ? 1 : 0}`);
      if (!qTrim) setCached(cKey, data);
      if (state.tab === "chats" && !state.subView) applyChatsPayload(data);
    } catch (e) {
      if (!silent && !cached && $("chats-list")) {
        $("chats-list").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
      }
    }
  }

  function drawChatsList() {
    const box = $("chats-list");
    if (!box) return;
    const q = state.chatQuery.trim().toLowerCase();
    const list = state.chats.filter((c) => !q || c.name.toLowerCase().includes(q) || c.last_text.toLowerCase().includes(q));
    if (!list.length) {
      box.innerHTML = `<div class="center-msg">Чатов не найдено</div>`;
      return;
    }
    box.innerHTML = list.map((c) => {
      const badges = [
        c.escalated ? `<span class="tag esc">SOS</span>` : "",
        c.ai_paused ? `<span class="tag pause">пауза AI</span>` : "",
        c.ai_muted ? `<span class="tag muted-t">мут AI</span>` : "",
        c.banned ? `<span class="tag esc">бан</span>` : "",
      ].join("");
      return `
        <div class="chat-row ${c.unread ? "unread" : ""}" data-cid="${c.id}" data-name="${esc(c.name)}" data-av="${esc(c.avatar || "")}">
          ${renderAvatar(c.name, c.avatar || "", 46)}
          <div class="chat-main">
            <div class="chat-top">
              <div class="chat-name"><span>${esc(c.name)}</span>${badges}</div>
              <div class="chat-time">${esc(c.time)}</div>
            </div>
            <div class="chat-bot">
              <div class="chat-preview">${esc(c.last_text || "—")}</div>
              ${c.unread ? `<span class="dot-unread"></span>` : ""}
            </div>
          </div>
        </div>`;
    }).join("");
    box.querySelectorAll(".chat-row").forEach((el) => {
      el.onclick = () => openChat(Number(el.dataset.cid), el.dataset.name, el.dataset.av || "");
    });
  }

  function renderChatMessages(box, msgs, scrollBottom) {
    if (!box) return;
    if (!msgs.length) {
      box.innerHTML = `<div class="center-msg">Сообщений нет</div>`;
      return;
    }
    const prevNearBottom = scrollBottom || (box.scrollHeight - box.scrollTop - box.clientHeight < 100);
    let lastSenderKey = null;
    box.innerHTML = msgs.map((m) => {
      if (m.is_system) {
        lastSenderKey = "sys";
        return `<div class="msg-sys">${esc(m.text)}</div>`;
      }
      const senderKey = m.from_me ? "me" : "in";
      const grp = senderKey !== lastSenderKey ? " group-start" : "";
      lastSenderKey = senderKey;
      const imgHtml = m.image ? `<img src="${esc(m.image)}" data-full="${esc(m.image)}" loading="lazy" />` : "";
      const txtHtml = m.text ? `<div class="bubble-text">${esc(m.text)}</div>` : "";
      const timeHtml = m.time ? `<div class="bubble-meta">${esc(m.time)}</div>` : "";
      return `<div class="bubble ${senderKey}${grp}">${imgHtml}${txtHtml}${timeHtml}</div>`;
    }).join("");
    box.querySelectorAll("img[data-full]").forEach((im) => { im.onclick = () => openLightbox(im.dataset.full); });
    if (prevNearBottom) {
      requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
    }
  }

  async function openChat(chatId, chatName = "", chatAvatar = "") {
    haptic("light");
    stopPolling();
    if (!chatAvatar) {
      const hit = (state.chats || []).find((x) => Number(x.id) === Number(chatId));
      if (hit && hit.avatar) chatAvatar = hit.avatar;
    }
    state.subView = { type: "chat", chatId, chatName };
    state.activeChatId = chatId;
    state.activeChatName = chatName || `Chat #${chatId}`;
    state.activeChatMsgs = [];

    view.classList.add("chat-mode");
    setHeader(
      state.activeChatName,
      "Загружаю сообщения...",
      `<button class="chip-btn primary" id="btn-chat-creds">${SVG_ICONS.key}<span>Заказ</span></button><button class="icon-btn" id="btn-chat-menu" title="Действия">${SVG_ICONS.dots}</button>`,
      true,
      renderAvatar(state.activeChatName, chatAvatar, 36)
    );
    $("btn-chat-creds").onclick = () => openChatOrdersDrawer(chatId, state.activeChatName);
    $("btn-chat-menu").onclick = () => openChatActionsModal(chatId, state.activeChatName);

    view.innerHTML = `
      <div id="msg-list" class="msg-list"><div class="center-msg">Загружаю переписку...</div></div>
      <div class="composer">
        <input id="chat-file" type="file" accept="image/*" class="hidden" />
        <button id="btn-attach" class="icon-btn" title="Отправить фото">${SVG_ICONS.attach}</button>
        <button id="btn-presets" class="icon-btn" title="Шаблоны">${SVG_ICONS.bolt}</button>
        <textarea id="chat-input" rows="1" placeholder="Написать сообщение..."></textarea>
        <button id="btn-send" class="send-btn" title="Отправить">${SVG_ICONS.send}</button>
      </div>
    `;

    const inp = $("chat-input");
    const resizeInp = () => {
      inp.style.height = "auto";
      inp.style.height = Math.min(inp.scrollHeight, 112) + "px";
    };
    inp.addEventListener("input", resizeInp);

    const doSend = async () => {
      const txt = inp.value.trim();
      if (!txt) return;
      inp.value = "";
      resizeInp();
      try {
        await api(`/api/chats/${chatId}/messages`, { method: "POST", body: { text: txt } });
        haptic("ok");
        await refreshActiveChat(true);
      } catch (e) {
        inp.value = txt;
        resizeInp();
        haptic("err");
        toast(`⚠️ ${e.message}`);
      }
    };
    $("btn-send").onclick = doSend;
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); doSend(); }
    });
    $("btn-attach").onclick = () => $("chat-file").click();
    $("chat-file").onchange = async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!f) return;
      toast("⏳ Загружаю фото...");
      try {
        const comp = await compressImageToBase64(f);
        await api(`/api/chats/${chatId}/image`, { method: "POST", body: { image_base64: comp.base64, filename: comp.filename } });
        haptic("ok");
        toast("✅ Фото отправлено");
        await refreshActiveChat(true);
      } catch (err) {
        haptic("err");
        toast(`⚠️ ${err.message}`);
      }
    };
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

    const cachedChat = getCached(`chat:${chatId}`);
    if (cachedChat && Array.isArray(cachedChat.messages)) {
      state.activeChatMsgs = cachedChat.messages;
      renderChatMessages($("msg-list"), state.activeChatMsgs, true);
    }

    await refreshActiveChat(true);
    state.pollTimer = setInterval(() => {
      if (state.activeChatId === chatId) refreshActiveChat(false, true);
    }, 4500);
  }

  async function refreshActiveChat(scrollBottom = false, silent = false) {
    const cid = state.activeChatId;
    if (!cid) return;
    try {
      const data = await api(`/api/chats/${cid}/messages`);
      if (state.activeChatId !== cid) return;
      state.activeChatName = data.chat_name || state.activeChatName;
      if (data.avatar && topAvatar) {
        topAvatar.innerHTML = renderAvatar(state.activeChatName, data.avatar, 36);
        topAvatar.classList.remove("hidden");
      }
      const subParts = [];
      if (data.escalated) subParts.push("SOS • зовёт продавца");
      if (data.ai_paused_sec > 0) subParts.push(`AI на паузе ${Math.ceil(data.ai_paused_sec / 60)} мин`);
      if (data.ai_muted_sec > 0) subParts.push(`AI замьючен`);
      if (data.banned) subParts.push("Забанен");
      topTitle.textContent = state.activeChatName;
      topSub.textContent = subParts.join(" • ") || "FunPay чат";

      const prevCount = state.activeChatMsgs.length;
      state.activeChatMsgs = data.messages || [];
      setCached(`chat:${cid}`, data);
      const box = $("msg-list");
      renderChatMessages(box, state.activeChatMsgs, scrollBottom || state.activeChatMsgs.length > prevCount);
    } catch (e) {
      if (!silent && !state.activeChatMsgs.length) toast(`⚠️ ${e.message}`);
    }
  }

  async function openChatOrdersDrawer(chatId, buyerName) {
    openModal(`🔑 Данные заказов — ${buyerName}`, `<div class="center-msg">Ищу заказы и данные аккаунта...</div>`);
    try {
      const data = await api(`/api/chats/${chatId}/orders?buyer=${encodeURIComponent(buyerName)}`);
      const orders = data.orders || [];
      const body = $("modal-body");
      if (!body) return;
      if (!orders.length) {
        body.innerHTML = `<div class="center-msg">Заказов от <b>${esc(buyerName)}</b> пока не найдено (возможно, это предпродажный диалог).</div>`;
        return;
      }
      body.innerHTML = orders.map((o) => {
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
      body.querySelectorAll("[data-copy]").forEach((b) => { b.onclick = () => copyText(b.dataset.copy, b.dataset.lbl); });
      body.querySelectorAll("[data-open-ord]").forEach((b) => {
        b.onclick = () => { closeModal(); openOrderDetail(b.dataset.openOrd); };
      });
    } catch (e) {
      if ($("modal-body")) $("modal-body").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  function openChatActionsModal(chatId, buyerName) {
    openModal(`Действия — ${buyerName}`, `
      <div style="display:flex;flex-direction:column;gap:8px">
        <button class="btn secondary" data-ai="pause">⏸ Пауза AI в этом чате (30 мин)</button>
        <button class="btn secondary" data-ai="resume">▶️ Включить / сбросить паузу AI</button>
        <button class="btn secondary" data-ai="mute">🔇 Замьютить AI на 1 час</button>
        <button class="btn danger" id="btn-ban-toggle">🚫 Забанить покупателя</button>
        <a class="btn secondary" style="text-align:center;text-decoration:none" target="_blank" href="https://funpay.com/chat/?node=${chatId}">🔗 Открыть на FunPay</a>
      </div>`, (body) => {
      body.querySelectorAll("[data-ai]").forEach((b) => {
        b.onclick = async () => {
          try {
            await api(`/api/chats/${chatId}/ai`, { method: "POST", body: { action: b.dataset.ai } });
            toast("✅ Обновлено");
            closeModal();
            refreshActiveChat(false);
          } catch (e) { toast(`⚠️ ${e.message}`); }
        };
      });
      $("btn-ban-toggle").onclick = async () => {
        try {
          await api(`/api/chats/${chatId}/ban`, { method: "POST", body: { banned: true, name: buyerName } });
          toast("🚫 Забанен");
          closeModal();
          refreshActiveChat(false);
        } catch (e) { toast(`⚠️ ${e.message}`); }
      };
    });
  }

  // ==================== TAB 2: ORDERS ====================
  async function renderOrdersTab(force = false) {
    setHeader("Заказы", "Продажи и покупки", `<button class="icon-btn" id="ord-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("ord-ref").onclick = () => renderOrdersTab(true);

    view.innerHTML = `
      <div class="sticky-tools">
        <div class="pills" style="padding-top:0;margin-bottom:8px">
          <button class="pill ${state.ordersType === "sales" ? "active" : ""}" data-t="sales">💰 Продажи</button>
          <button class="pill ${state.ordersType === "purchases" ? "active" : ""}" data-t="purchases">🛍 Покупки</button>
        </div>
        <input id="ord-q" class="search-input" type="text" placeholder="Поиск: #номер, ник, пароль, сервер, покупатель..." value="${esc(state.ordersQuery)}" />
        <div class="pills">
          <button class="pill ${state.ordersState === "" ? "active" : ""}" data-s="">Все</button>
          <button class="pill ${state.ordersState === "paid" ? "active" : ""}" data-s="paid">Оплачен</button>
          <button class="pill ${state.ordersState === "closed" ? "active" : ""}" data-s="closed">Закрыт</button>
          <button class="pill ${state.ordersState === "refunded" ? "active" : ""}" data-s="refunded">Возврат</button>
        </div>
      </div>
      <div id="orders-list"><div class="center-msg">Загружаю заказы...</div></div>
    `;
    let deb;
    $("ord-q").oninput = (e) => {
      state.ordersQuery = e.target.value;
      clearTimeout(deb);
      deb = setTimeout(() => loadOrders(false), 300);
    };
    view.querySelectorAll("[data-t]").forEach((b) => {
      b.onclick = () => { state.ordersType = b.dataset.t; renderOrdersTab(false); };
    });
    view.querySelectorAll("[data-s]").forEach((b) => {
      b.onclick = () => { state.ordersState = b.dataset.s; renderOrdersTab(false); };
    });
    await loadOrders(force);
  }

  function drawOrdersList(box) {
    if (!box) return;
    if (!state.ordersList.length) {
      box.innerHTML = `<div class="center-msg">Заказов не найдено</div>`;
      return;
    }
    box.innerHTML = state.ordersList.map((o) => {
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
    }).join("");
    box.querySelectorAll("[data-oid]").forEach((el) => {
      el.onclick = () => openOrderDetail(el.dataset.oid);
    });
  }

  async function loadOrders(force = false) {
    const box = $("orders-list");
    if (!box) return;
    const qTrim = state.ordersQuery.trim();
    const cKey = `orders:${state.ordersType}:${state.ordersState}`;
    const cached = !force && !qTrim ? getCached(cKey) : null;
    if (cached) {
      state.ordersList = cached.orders || [];
      drawOrdersList(box);
    }
    try {
      const d = await api(`/api/orders?type=${state.ordersType}&state=${state.ordersState}&q=${encodeURIComponent(state.ordersQuery)}&refresh=${force ? 1 : 0}`);
      if (!qTrim) setCached(cKey, d);
      if (state.tab === "orders" && !state.subView) {
        state.ordersList = d.orders || [];
        drawOrdersList($("orders-list"));
      }
    } catch (e) {
      if (!cached && $("orders-list")) {
        $("orders-list").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
      }
    }
  }

  async function openOrderDetail(orderId) {
    haptic("light");
    stopPolling();
    state.subView = { type: "order", orderId };
    view.classList.remove("chat-mode");
    setHeader(`Заказ #${orderId}`, "Загружаю детали...", "", true);
    view.innerHTML = `<div class="center-msg">Загружаю заказ #${esc(orderId)}...</div>`;
    try {
      const o = await api(`/api/orders/${encodeURIComponent(orderId)}`);
      setHeader(`Заказ #${o.id}`, `${o.status} • ${o.sum} ${o.currency}`, "", true);
      const credsHtml = (o.credentials || []).map((c) => `
        <div class="cred-box">
          ${c.nick ? `<div class="cred-line"><div><div class="small muted">Ник</div><div class="cred-val">${esc(c.nick)}</div></div><button class="copy-btn" data-copy="${esc(c.nick)}" data-lbl="Ник скопирован">Копировать</button></div>` : ""}
          ${c.password ? `<div class="cred-line"><div><div class="small muted">Пароль</div><div class="cred-val">${esc(c.password)}</div></div><button class="copy-btn" data-copy="${esc(c.password)}" data-lbl="Пароль скопирован">Копировать</button></div>` : ""}
          ${c.server ? `<div class="cred-line"><div><div class="small muted">Сервер</div><div class="cred-val">${esc(c.server)}</div></div><button class="copy-btn" data-copy="${esc(c.server)}" data-lbl="Сервер скопирован">Копировать</button></div>` : ""}
        </div>`).join("");

      const revHtml = o.review ? `
        <div class="card">
          <div class="card-title">⭐ Отзыв (${"★".repeat(o.review.stars || 5)} ${o.review.stars || 5}/5)</div>
          <div style="margin:6px 0">${esc(o.review.text || "(без текста)")}</div>
          ${o.review.reply ? `<div class="cred-box"><div class="small muted">Твой ответ:</div><div>${esc(o.review.reply)}</div></div>` : ""}
          <div class="field" style="margin-top:10px">
            <textarea id="rev-reply-txt" placeholder="Написать или изменить ответ на отзыв...">${esc(o.review.reply || "")}</textarea>
          </div>
          <div class="row-actions">
            <button class="chip-btn primary" id="btn-rev-save">💾 Сохранить ответ</button>
            ${o.review.reply ? `<button class="chip-btn danger" id="btn-rev-del">🗑 Удалить ответ</button>` : ""}
          </div>
        </div>` : "";

      view.innerHTML = `
        <div class="card">
          <div class="card-title">${esc(o.title || "Заказ")}</div>
          <div class="card-row"><span class="muted">Покупатель</span><b>${esc(o.buyer)}</b></div>
          <div class="card-row"><span class="muted">Сумма</span><b>${o.sum} ${esc(o.currency)}</b></div>
          <div class="card-row"><span class="muted">Статус</span><b>${esc(o.status)}</b></div>
          ${o.full_description ? `<div class="small muted" style="margin-top:8px">${esc(o.full_description)}</div>` : ""}
          <div class="row-actions">
            ${o.chat_id ? `<button class="chip-btn primary" id="btn-ord-chat">💬 Открыть чат</button>` : ""}
            <button class="chip-btn" id="btn-ord-ticket">🎫 Заявка в поддержку</button>
            ${o.status !== "REFUNDED" ? `<button class="chip-btn danger" id="btn-ord-refund">💸 Вернуть деньги</button>` : ""}
          </div>
        </div>
        <div class="card">
          <div class="card-title">🔑 Данные аккаунта / автовыдача</div>
          ${credsHtml || `<div class="small muted">${o.raw_delivery ? esc(o.raw_delivery) : "Нет распарсенных данных"}</div>`}
        </div>
        ${revHtml}
      `;
      view.querySelectorAll("[data-copy]").forEach((b) => { b.onclick = () => copyText(b.dataset.copy, b.dataset.lbl); });
      if ($("btn-ord-chat")) $("btn-ord-chat").onclick = () => openChat(Number(o.chat_id), o.buyer);
      $("btn-ord-ticket").onclick = () => openNewTicketModal(o.id, o.buyer);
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
    } catch (e) {
      view.innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  // ==================== TAB 3: LOTS ====================
  async function renderLotsTab(force = false) {
    setHeader("Лоты • Black Russia", "Все слоты по Black Russia", `<button class="chip-btn primary" id="lot-new">${SVG_ICONS.plus}<span>Новый</span></button><button class="icon-btn" id="lot-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("lot-ref").onclick = () => renderLotsTab(true);
    $("lot-new").onclick = openNewLotPicker;

    view.innerHTML = `
      <div class="sticky-tools">
        <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
          <button class="chip-btn success" id="btn-raise-all">⬆️ Поднять все</button>
          <button class="chip-btn" id="btn-bulk-price">💰 Массовая цена (<span id="sel-cnt">${state.lotsSelected.size}</span>)</button>
        </div>
        <input id="lot-q" class="search-input" type="text" placeholder="Поиск по серверу (Yellow, Black...), нику или ID..." value="${esc(state.lotsQuery)}" />
        <div class="pills pills-wrap">
          <button class="pill ${state.lotsState === "all" ? "active" : ""}" data-ls="all">Все</button>
          <button class="pill ${state.lotsState === "active" ? "active" : ""}" data-ls="active">Активные</button>
          <button class="pill ${state.lotsState === "inactive" ? "active" : ""}" data-ls="inactive">Выключенные</button>
          <button class="pill ${state.lotsState === "empty" ? "active" : ""}" data-ls="empty">Пустые (0 шт)</button>
        </div>
      </div>
      <div id="lots-list"><div class="center-msg">Загружаю лоты Black Russia...</div></div>
    `;
    $("lot-q").oninput = (e) => { state.lotsQuery = e.target.value; drawLots(); };
    view.querySelectorAll("[data-ls]").forEach((p) => {
      p.onclick = () => { state.lotsState = p.dataset.ls; renderLotsTab(false); };
    });
    $("btn-raise-all").onclick = async () => {
      toast("⏳ Поднимаю лоты...");
      try {
        const r = await api("/api/lots/raise", { method: "POST" });
        haptic("ok");
        toast(`⬆️ Поднято: ${r.raised}, на кулдауне: ${r.on_cooldown} из ${r.total}`);
      } catch (e) { toast(`⚠️ ${e.message}`); }
    };
    $("btn-bulk-price").onclick = openBulkPriceModal;

    const cKey = `lots:br:${state.lotsState}`;
    const cached = !force ? getCached(cKey) : null;
    if (cached) {
      state.lotsData = cached;
      topSub.textContent = `Black Russia • ${cached.total} шт.`;
      drawLots();
    }
    try {
      const fresh = await api(`/api/lots?scope=br&state=${state.lotsState}&refresh=${force ? 1 : 0}`);
      setCached(cKey, fresh);
      if (state.tab === "lots" && !state.subView) {
        state.lotsData = fresh;
        topSub.textContent = `Black Russia • ${fresh.total} шт.`;
        drawLots();
      }
    } catch (e) {
      if (!cached && $("lots-list")) {
        $("lots-list").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
      }
    }
  }

  function drawLots() {
    const box = $("lots-list");
    if (!box) return;
    const q = state.lotsQuery.trim().toLowerCase();
    const list = (state.lotsData.lots || []).filter((l) => {
      const nTitle = (l.node_title && l.node_title !== "Ваши предложения") ? l.node_title : "Аккаунты Black Russia";
      return !q || l.title.toLowerCase().includes(q) || l.server.toLowerCase().includes(q) || nTitle.toLowerCase().includes(q) || String(l.id).includes(q);
    });
    if (!list.length) {
      box.innerHTML = `<div class="center-msg">Лотов Black Russia не найдено</div>`;
      return;
    }
    box.innerHTML = list.map((l) => {
      const nTitle = (l.node_title && l.node_title !== "Ваши предложения") ? l.node_title : "Аккаунты Black Russia";
      return `
      <div class="card" style="display:flex;gap:10px;align-items:flex-start">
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
        </div>
      </div>`;
    }).join("");
    box.querySelectorAll("[data-chk]").forEach((cb) => {
      cb.onchange = () => {
        const lid = Number(cb.dataset.chk);
        if (cb.checked) state.lotsSelected.add(lid); else state.lotsSelected.delete(lid);
        if ($("sel-cnt")) $("sel-cnt").textContent = String(state.lotsSelected.size);
      };
    });
    box.querySelectorAll("[data-edit-lot]").forEach((el) => {
      el.onclick = () => openLotEditor(Number(el.dataset.node), Number(el.dataset.editLot));
    });
  }

  async function renderBlruQueueView(force = false) {
    setHeader("Автовыставление • BlRu", "Очередь и настройки 24/7", `<button class="chip-btn" id="blru-sync-info">🔗 ПК</button><button class="icon-btn" id="lot-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("lot-ref").onclick = () => renderBlruQueueView(true);
    $("blru-sync-info").onclick = openBlruSyncModal;

    const cached = !force ? (state.blruState || getCached("blru:state")) : null;
    if (cached) {
      state.blruState = cached;
      updateBlruBadge(cached);
      drawBlruQueueShell(cached);
    } else {
      view.innerHTML = `<div class="center-msg">Загружаю базу аккаунтов BlRu...</div>`;
    }
    try {
      const fresh = await api("/api/blru/state");
      state.blruState = fresh;
      setCached("blru:state", fresh);
      updateBlruBadge(fresh);
      if ((state.tab === "blru" || (state.tab === "lots" && state.lotsMode === "blru")) && !state.subView) {
        drawBlruQueueShell(fresh);
      }
    } catch (e) {
      if (!cached) {
        view.innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
      } else {
        toast(`⚠️ ${e.message}`);
      }
    }
  }

  function drawBlruQueueShell(data) {
    const st = data.settings || {};
    const cnt = data.counts || {};
    const lvlCounts = cnt.level_counts || {};
    const allowedLvls = Array.isArray(st.allowed_levels) ? st.allowed_levels.map(Number) : [];
    const lvlPrices = st.level_prices || {};
    const allLevelsSet = new Set([2, 3, 4, 5, 6]);
    Object.keys(lvlCounts).forEach((k) => { const n = Number(k); if (n > 0) allLevelsSet.add(n); });
    Object.keys(lvlPrices).forEach((k) => { const n = Number(k); if (n > 0) allLevelsSet.add(n); });
    allowedLvls.forEach((n) => { if (n > 0) allLevelsSet.add(n); });
    const allLevels = Array.from(allLevelsSet).sort((a, b) => a - b);

    const statusMap = {
      ready: { label: "В очереди", cls: "" },
      on_sale: { label: "На продаже", cls: "ok" },
      sold: { label: "Продан", cls: "esc" },
      refunded: { label: "Возврат", cls: "pause" },
      paused: { label: "Пауза", cls: "pause" },
      error: { label: "Ошибка", cls: "esc" },
    };

    view.innerHTML = `
      <div class="sticky-tools no-sticky">
        <input id="blru-q" class="search-input" type="text" placeholder="Поиск по нику, серверу или заказу..." value="${esc(state.blruQuery)}" />
        <div class="pills pills-wrap">
          <button class="pill ${state.blruFilter === "ready" ? "active" : ""}" data-bf="ready">В очереди (${cnt.ready || 0})</button>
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
            return `<button class="pill ${String(state.blruLevelFilter) === String(lv) ? "active" : ""}" data-blf="${lv}">${lv} LVL${qCnt}</button>`;
          }).join("")}
        </div>
      </div>

      <div class="card">
        <div class="switch-row" style="padding-top:0">
          <div>
            <b>🤖 Автовыставление 24/7</b>
            <div class="small muted">Под фильтр сейчас: <b>${cnt.eligible_ready ?? cnt.ready ?? 0}</b> из ${cnt.ready || 0} в очереди</div>
          </div>
          <input id="blru-enabled" type="checkbox" ${st.enabled ? "checked" : ""} />
        </div>

        <div style="margin-top:8px">
          <div class="small muted" style="font-weight:600;margin-bottom:6px">🎯 Какие уровни выставлять (можно несколько):</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            <button class="lvl-chip ${allowedLvls.length === 0 ? "active" : ""}" data-alvl="all">Все уровни</button>
            ${allLevels.map((lv) => `
              <button class="lvl-chip ${allowedLvls.includes(lv) ? "active" : ""}" data-alvl="${lv}">${lv} LVL</button>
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
            ${allLevels.slice(0, 6).map((lv) => `
              <div class="lvl-price-item">
                <span class="small"><b>${lv} LVL</b></span>
                <input type="number" inputmode="numeric" min="0" max="99999" data-lp="${lv}" value="${esc(lvlPrices[String(lv)] || "")}" placeholder="${esc(st.base_price || 30)}" />
              </div>
            `).join("")}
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
              <textarea id="blru-tpl" style="min-height:70px" placeholder="Оставь пустым для стандартного шаблона">{${""}</textarea>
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
        ${cnt.pending_delete ? `<div class="small" style="margin-top:8px;color:var(--warn)">⏳ Ожидает подтверждения удаления проданных лотов: <b>${cnt.pending_delete}</b></div>` : ""}
      </div>

      <div id="blru-list"></div>

      ${(data.events || []).length ? `
        <div class="card">
          <div class="card-title">📜 Журнал автовыставления</div>
          <div class="small muted" style="display:flex;flex-direction:column;gap:4px">
            ${(data.events || []).slice(0, 10).map((ev) => `<div><b>${esc((ev.time || "").slice(11, 16))}</b> · ${esc(ev.text)}</div>`).join("")}
          </div>
        </div>` : ""}
    `;
    if ($("blru-tpl")) $("blru-tpl").value = st.lot_template || "";
    if ($("blru-adv")) $("blru-adv").ontoggle = (e) => { state.blruAdvOpen = e.target.open; };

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
    $("blru-q").oninput = (e) => { state.blruQuery = e.target.value; drawBlruList(data, statusMap); };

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
          toast(next.length ? `🎯 Уровни: ${next.join(", ")} LVL` : "🎯 Выставляются все уровни");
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
        queue_order: $("blru-order") ? $("blru-order").value : st.queue_order,
        min_balance_k: $("blru-min-bal") ? Number($("blru-min-bal").value || 0) : st.min_balance_k,
        min_interval_sec: $("blru-interval") ? Number($("blru-interval").value || 6) : st.min_interval_sec,
        lot_template: $("blru-tpl") ? $("blru-tpl").value : st.lot_template,
      };
      $("blru-save-cfg").disabled = true;
      try {
        await api("/api/blru/settings", { method: "POST", body: patch });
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
    $("blru-pub-one").onclick = () => {
      const avail = Number(cnt.eligible_ready ?? cnt.ready ?? 0);
      openModal("🚀 Выставить аккаунты", `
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
                toast(pc ? `✅ Выставлено ${pc} акк.` : `ℹ️ Активных: ${j.active_lots ?? "?"} (${j.blocked_reason || "слоты заполнены"})`);
                renderBlruQueueView(true);
              }
            } catch (_) { clearInterval(t); }
          }, 1500);
        } else {
          const n = (r.published || []).length;
          haptic("ok");
          toast(n ? `✅ Выставлено ${n} акк.` : `ℹ️ Активных: ${r.active_lots} (${r.blocked_reason || "ок"})`);
          renderBlruQueueView(true);
        }
      } catch (err) {
        if ($("blru-fill-slots")) $("blru-fill-slots").disabled = false;
        toast(`⚠️ ${err.message}`);
      }
    };
    $("blru-reconcile").onclick = async () => {
      toast("🔄 Сверяю базу с FunPay...");
      try {
        const r = await api("/api/blru/reconcile", { method: "POST", body: { fill: false } });
        haptic("ok");
        toast(`🔄 Активных: ${r.active_lots} • В очереди: ${r.counts?.ready ?? 0}`);
        renderBlruQueueView(true);
      } catch (err) { toast(`⚠️ ${err.message}`); }
    };

    drawBlruList(data, statusMap);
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
    const q = state.blruQuery.trim().toLowerCase();
    const list = (data.accounts || []).filter((a) => {
      if (state.blruFilter === "other") {
        if (!["paused", "error", "refunded"].includes(a.status)) return false;
      } else if (state.blruFilter !== "all" && a.status !== state.blruFilter) {
        return false;
      }
      if (state.blruLevelFilter !== "all" && Number(a.level || 0) !== Number(state.blruLevelFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        a.nickname.toLowerCase().includes(q)
        || a.server.toLowerCase().includes(q)
        || String(a.offer_id || "").includes(q)
        || String(a.order_id || "").toLowerCase().includes(q)
      );
    });
    if (!list.length) {
      box.innerHTML = `<div class="center-msg">Нет аккаунтов в этой категории</div>`;
      return;
    }
    box.innerHTML = list.map((a) => {
      const stInfo = map[a.status] || { label: a.status, cls: "" };
      const pTag = a.price_source === "custom" ? "своя цена" : (a.price_source === "level" ? `цена ${a.level} LVL` : "");
      const skippedNote = a.status === "ready" && a.eligible === false ? `<div class="small" style="color:var(--warn);margin-top:3px">⏸ Не проходит текущий фильтр 24/7</div>` : "";
      return `
        <div class="card">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
            <div>
              <div class="card-title" style="font-size:15px">${esc(a.nickname)} <span class="muted">• ${esc(a.server)}</span></div>
              <div class="small muted">LVL ${esc(a.level)} • Баланс: ${esc(a.money_str)}${a.property_str && a.property_str !== "0К" ? ` • Имущка: ${esc(a.property_str)}` : ""}</div>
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
            <button class="chip-btn" data-bp-price="${esc(a.fp_key)}">💰 Цена</button>
            ${["ready", "paused", "error"].includes(a.status) ? `<button class="chip-btn success" data-bp-pub="${esc(a.fp_key)}">🚀 Выставить</button>` : ""}
            ${a.status === "ready" ? `<button class="chip-btn" data-bp-stat="${esc(a.fp_key)}" data-to="paused">⏸ Пауза</button>` : ""}
            ${["paused", "error"].includes(a.status) ? `<button class="chip-btn" data-bp-stat="${esc(a.fp_key)}" data-to="ready">▶ В очередь</button>` : ""}
            ${a.status === "on_sale" && a.offer_id ? `<button class="chip-btn" data-bp-lot="${esc(a.offer_id)}">✏️ Лот #${esc(a.offer_id)}</button>` : ""}
            <button class="chip-btn danger" data-bp-del="${esc(a.fp_key)}">🗑</button>
          </div>
        </div>
      `;
    }).join("");

    box.querySelectorAll("[data-bp-price]").forEach((b) => {
      b.onclick = () => {
        const acc = (data.accounts || []).find((x) => x.fp_key === b.dataset.bpPrice);
        if (acc) openBlruAccountPriceModal(acc);
      };
    });
    box.querySelectorAll("[data-bp-pub]").forEach((b) => {
      b.onclick = async () => {
        toast("🚀 Выставляю аккаунт на FunPay...");
        try {
          const r = await api("/api/blru/publish", { method: "POST", body: { fp_key: b.dataset.bpPub } });
          if (r.published_count > 0) { haptic("ok"); toast("✅ Лот опубликован!"); }
          else { toast(`⚠️ ${(r.errors || ["Ошибка"])[0]}`); }
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      };
    });
    box.querySelectorAll("[data-bp-stat]").forEach((b) => {
      b.onclick = async () => {
        try {
          await api("/api/blru/account/status", { method: "POST", body: { fp_key: b.dataset.bpStat, status: b.dataset.to } });
          haptic("ok");
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      };
    });
    box.querySelectorAll("[data-bp-lot]").forEach((b) => {
      b.onclick = () => openLotEditor(1442, Number(b.dataset.bpLot));
    });
    box.querySelectorAll("[data-bp-del]").forEach((b) => {
      b.onclick = async () => {
        if (!confirm(`Удалить аккаунт ${b.dataset.bpDel} из очереди 24/7 бота?`)) return;
        try {
          await api("/api/blru/account/status", { method: "POST", body: { fp_key: b.dataset.bpDel, status: "delete" } });
          haptic("ok");
          toast("🗑 Удалено");
          renderBlruQueueView(true);
        } catch (err) { toast(`⚠️ ${err.message}`); }
      };
    });
  }

  function openBlruAccountPriceModal(acc) {
    const isOnSale = acc.status === "on_sale" && acc.offer_id;
    const baseP = state.blruState?.settings?.base_price || 30;
    openModal(`💰 Цена • ${acc.nickname}`, `
      <div class="small muted" style="margin-bottom:8px">${esc(acc.server)} • LVL ${esc(acc.level)} • Баланс ${esc(acc.money_str)}</div>
      <div class="field">
        <label>Индивидуальная цена (₽) — оставь пусто или 0 для базовой (${esc(baseP)} ₽)</label>
        <input id="blru-acc-p" type="number" min="0" max="99999" value="${esc(acc.price_override || "")}" placeholder="${esc(baseP)}" />
      </div>
      ${isOnSale ? `
        <div class="switch-row" style="padding:4px 0 10px">
          <span>Обновить сразу на активном лоте #${esc(acc.offer_id)}</span>
          <input id="blru-acc-live" type="checkbox" checked />
        </div>` : ""}
      <div class="row-actions">
        <button class="btn" id="blru-acc-save" style="flex:1">Сохранить</button>
        <button class="btn secondary" id="blru-acc-reset" style="width:auto">Сбросить на базовую</button>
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
          <button class="btn" id="lf-save">💾 Сохранить</button>
          ${offerId ? `<button class="btn danger" id="lf-del" style="width:auto;padding:12px 16px">🗑</button>` : ""}
        </div>
      `;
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
  function drawTicketsList(box) {
    if (!box) return;
    if (!state.tickets.length) {
      box.innerHTML = `<div class="center-msg">Заявок пока нет</div>`;
      return;
    }
    box.innerHTML = state.tickets.map((t) => {
      const stCls = /решен|закрыт/i.test(t.status) ? "ok" : /ожидан/i.test(t.status) ? "pause" : "esc";
      return `
        <div class="card" data-tid="${t.id}" style="cursor:pointer">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <div class="card-title">#${t.id} <span class="tag ${stCls}">${esc(t.status)}</span></div>
            <div class="small muted">${esc(t.updated)}</div>
          </div>
          <div class="small" style="margin-top:3px">${esc(t.subject)}</div>
        </div>`;
    }).join("");
    box.querySelectorAll("[data-tid]").forEach((el) => {
      el.onclick = () => openTicketDetail(Number(el.dataset.tid));
    });
  }

  async function renderTicketsTab(force = false) {
    setHeader("Запросы", "support.funpay.com", `<button class="chip-btn primary" id="t-new">${SVG_ICONS.plus}<span>Заявка</span></button><button class="icon-btn" id="t-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("t-ref").onclick = () => renderTicketsTab(true);
    $("t-new").onclick = () => openNewTicketModal("", "");
    view.innerHTML = `<div id="tickets-list"><div class="center-msg">Загружаю заявки...</div></div>`;
    const cached = !force ? getCached("tickets") : null;
    if (cached) {
      state.tickets = cached.tickets || [];
      drawTicketsList($("tickets-list"));
    }
    try {
      const d = await api(`/api/tickets?refresh=${force ? 1 : 0}`);
      setCached("tickets", d);
      if (state.tab === "tickets" && !state.subView) {
        state.tickets = d.tickets || [];
        drawTicketsList($("tickets-list"));
      }
    } catch (e) {
      if (!cached && $("tickets-list")) {
        $("tickets-list").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
      }
    }
  }

  async function openTicketDetail(ticketId) {
    haptic("light");
    state.subView = { type: "ticket", ticketId };
    setHeader(`Заявка #${ticketId}`, "support.funpay.com", "", true);
    view.innerHTML = `<div class="center-msg">Загружаю переписку тикета #${ticketId}...</div>`;
    try {
      const t = await api(`/api/tickets/${ticketId}`);
      setHeader(`Заявка #${t.id}`, t.status || "Поддержка", "", true);
      const msgsHtml = (t.comments || []).map((c) => `
        <div class="card">
          <div class="small muted" style="font-weight:600;margin-bottom:4px">${esc(c.author)}</div>
          <div style="white-space:pre-wrap">${esc(c.text)}</div>
          ${(c.attachments || []).length ? `<div class="row-actions">${c.attachments.map((u, i) => `<a class="chip-btn" href="${esc(u)}" target="_blank">📎 Вложение ${i + 1}</a>`).join("")}</div>` : ""}
        </div>`).join("");
      const replyForm = t.can_reply ? `
        <div class="card">
          <div class="field"><label>Ответить в поддержку</label><textarea id="tr-msg" placeholder="Текст ответа..."></textarea></div>
          <input id="tr-file" type="file" accept="image/*" multiple class="hidden" />
          <div id="tr-files-lbl" class="small muted" style="margin-bottom:8px"></div>
          <div style="display:flex;gap:8px">
            <button class="btn secondary" id="tr-add-file" style="width:auto">📎 Скриншот</button>
            <button class="btn" id="tr-send">Отправить ответ</button>
          </div>
        </div>` : `<div class="center-msg">Тикет закрыт для ответов</div>`;
      view.innerHTML = `
        <div class="card"><div class="card-title">${esc(t.title)}</div>${(t.orders || []).length ? `<div class="small muted">Заказы: ${t.orders.map((o) => `#${esc(o)}`).join(", ")}</div>` : ""}</div>
        ${msgsHtml}
        ${replyForm}
      `;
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
            haptic("ok"); toast("✅ Ответ отправлен!"); openTicketDetail(ticketId);
          } catch (e) { $("tr-send").disabled = false; toast(`⚠️ ${e.message}`); }
        };
      }
    } catch (e) {
      view.innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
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

  // ==================== TAB 5: PROFILE / FINANCE / REVIEWS / BOT / SETTINGS ====================
  async function renderMoreTab(force = false) {
    setHeader("Профиль и бот", state.bootstrap ? state.bootstrap.username : "", `<button class="icon-btn" id="m-settings" title="Настройки">${SVG_ICONS.settings}</button><button class="icon-btn" id="m-ref" title="Обновить">${SVG_ICONS.refresh}</button>`, false);
    $("m-settings").onclick = () => { state.moreSub = "settings"; renderMoreTab(false); };
    $("m-ref").onclick = () => renderMoreTab(true);

    view.innerHTML = `
      <div class="sticky-tools">
        <div class="pills pills-wrap" style="padding-top:0">
          <button class="pill ${state.moreSub === "overview" ? "active" : ""}" data-ms="overview">📊 Профиль</button>
          <button class="pill ${state.moreSub === "finance" ? "active" : ""}" data-ms="finance">💳 Финансы</button>
          <button class="pill ${state.moreSub === "reviews" ? "active" : ""}" data-ms="reviews">⭐ Отзывы</button>
          <button class="pill ${state.moreSub === "bot" ? "active" : ""}" data-ms="bot">🤖 Бот и AI</button>
          <button class="pill ${state.moreSub === "settings" ? "active" : ""}" data-ms="settings">🎨 Настройки</button>
        </div>
      </div>
      <div id="more-body"><div class="center-msg">Загружаю...</div></div>
    `;
    view.querySelectorAll("[data-ms]").forEach((b) => {
      b.onclick = () => { state.moreSub = b.dataset.ms; renderMoreTab(false); };
    });

    if (state.moreSub === "overview") await drawProfileOverview(force);
    else if (state.moreSub === "finance") await drawFinance(force);
    else if (state.moreSub === "reviews") await drawReviews(force);
    else if (state.moreSub === "settings") drawSettings();
    else await drawBotControl();
  }

  function renderProfileBox(box, p) {
    if (!box || !p) return;
    const st = p.stats || {};
    const day = st.today || st.day || {}; const wk = st.week || {}; const mo = st.month || {};
    const daySum = day.revenue ?? day.sum ?? 0;
    const wkSum = wk.revenue ?? wk.sum ?? 0;
    const moSum = mo.revenue ?? mo.sum ?? 0;
    const pendCnt = st.pending_total ?? st.unconfirmed ?? 0;
    box.innerHTML = `
      <div class="card">
        <div style="display:flex;align-items:center;gap:12px">
          ${renderAvatar(p.username || "FP", p.avatar || "", 52)}
          <div>
            <div class="card-title" style="font-size:17px">${esc(p.username)}</div>
            <div class="small muted">⭐ ${esc(p.rating || "—")} • ${esc(p.reviews_count || "")}</div>
          </div>
        </div>
        <div class="cred-box" style="margin-top:10px">
          <div class="cred-line"><span>Баланс ₽</span><b style="font-size:17px">${(p.balance?.rub || 0).toFixed(2)} ₽</b></div>
          ${p.balance?.usd ? `<div class="cred-line"><span>USD</span><b>${p.balance.usd.toFixed(2)} $</b></div>` : ""}
          ${p.balance?.eur ? `<div class="cred-line"><span>EUR</span><b>${p.balance.eur.toFixed(2)} €</b></div>` : ""}
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat-card"><div class="small muted">Сегодня</div><div class="stat-val">${Math.round(daySum)} ₽</div><div class="small muted">${day.sold || 0} продаж</div></div>
        <div class="stat-card"><div class="small muted">За 7 дней</div><div class="stat-val">${Math.round(wkSum)} ₽</div><div class="small muted">${wk.sold || 0} продаж</div></div>
        <div class="stat-card"><div class="small muted">За месяц</div><div class="stat-val">${Math.round(moSum)} ₽</div><div class="small muted">${mo.sold || 0} продаж</div></div>
        <div class="stat-card"><div class="small muted">Неподтвержд.</div><div class="stat-val">${pendCnt}</div><div class="small muted">в ожидании</div></div>
      </div>
      <div class="card">
        <div class="card-title">🏆 Топ серверов (30 дн)</div>
        ${(p.top_servers || []).length
          ? p.top_servers.map((s) => `<div class="card-row"><span>${esc(s.server)}</span><b>${s.count} шт • ${Math.round((s.revenue ?? s.sum) || 0)} ₽</b></div>`).join("")
          : `<div class="small muted">Нет данных</div>`}
      </div>
    `;
  }

  async function drawProfileOverview(force) {
    const box = $("more-body");
    const cached = !force ? (state.profile || getCached("profile")) : null;
    if (cached) {
      state.profile = cached;
      renderProfileBox(box, cached);
    }
    try {
      const p = await api(`/api/profile?refresh=${force ? 1 : 0}`);
      state.profile = p;
      setCached("profile", p);
      if (state.tab === "more" && state.moreSub === "overview" && !state.subView) {
        renderProfileBox($("more-body"), p);
      }
    } catch (e) {
      if (!cached && $("more-body")) $("more-body").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  function renderFinanceBox(box, f) {
    if (!box || !f) return;
    box.innerHTML = `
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
    `;
    box.querySelectorAll("[data-foid]").forEach((el) => { el.onclick = () => openOrderDetail(el.dataset.foid); });
  }

  async function drawFinance(force) {
    const box = $("more-body");
    const cached = !force ? (state.finance || getCached("finance")) : null;
    if (cached) {
      state.finance = cached;
      renderFinanceBox(box, cached);
    }
    try {
      const f = await api(`/api/finance?refresh=${force ? 1 : 0}`);
      state.finance = f;
      setCached("finance", f);
      if (state.tab === "more" && state.moreSub === "finance" && !state.subView) {
        renderFinanceBox($("more-body"), f);
      }
    } catch (e) {
      if (!cached && $("more-body")) $("more-body").innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`;
    }
  }

  async function drawReviews(force) {
    const box = $("more-body");
    try {
      const p = state.profile && !force ? state.profile : await api(`/api/profile?refresh=${force ? 1 : 0}`);
      state.profile = p;
      box.innerHTML = (p.reviews || []).map((r) => `
        <div class="card" ${r.order_id ? `data-roid="${esc(r.order_id)}" style="cursor:pointer"` : ""}>
          <div style="display:flex;justify-content:space-between">
            <b>${esc(r.author || "Покупатель")}</b>
            <span style="color:#f5c542">${"★".repeat(r.stars)}${"☆".repeat(5 - r.stars)}</span>
          </div>
          <div class="small muted">${r.order_id ? `#${esc(r.order_id)} • ` : ""}${esc(r.date)} • ${esc(r.detail)}</div>
          <div style="margin-top:6px">${esc(r.text || "(без текста)")}</div>
          ${r.reply ? `<div class="cred-box small"><b>Твой ответ:</b> ${esc(r.reply)}</div>` : ""}
        </div>`).join("") || `<div class="center-msg">Отзывов нет</div>`;
      box.querySelectorAll("[data-roid]").forEach((el) => { el.onclick = () => openOrderDetail(el.dataset.roid); });
    } catch (e) { box.innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`; }
  }

  async function drawBotControl() {
    const box = $("more-body");
    try {
      const [st, logs] = await Promise.all([
        api("/api/bot/status"),
        api("/api/bot/logs?lines=100").catch((logErr) => ({ lines: [`⚠️ Не удалось загрузить логи: ${logErr.message}`] })),
      ]);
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
      $("log-box").scrollTop = $("log-box").scrollHeight;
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
      $("btn-log-ref").onclick = () => drawBotControl();
    } catch (e) { box.innerHTML = `<div class="center-msg">⚠️ ${esc(e.message)}</div>`; }
  }

  function drawSettings() {
    const box = $("more-body");
    if (!box) return;
    let prefs = loadUiPrefs();

    const wallpapers = [
      { id: "glow", label: "Свечение" },
      { id: "dots", label: "Точки" },
      { id: "grid", label: "Сетка" },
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
        <div class="theme-grid">
          ${THEME_PRESETS.map((t) => `
            <button class="theme-card ${prefs.theme === t.id ? "active" : ""}" data-set-theme="${t.id}">
              <span class="theme-swatch" style="background:${t.bg2}">
                <span class="theme-swatch-dot" style="background:${t.bg}"></span>
              </span>
              <span>${esc(t.name)}</span>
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
        <div class="seg-group cols-4">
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
      b.onclick = () => updatePrefs({ theme: b.dataset.setTheme });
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

  // ==================== BOOT & DEEP LINKS ====================
  async function init() {
    const cachedBoot = getCached("bootstrap");
    if (cachedBoot) state.bootstrap = cachedBoot;
    const cachedBlru = getCached("blru:state");
    if (cachedBlru) { state.blruState = cachedBlru; updateBlruBadge(cachedBlru); }

    api("/api/bootstrap").then((b) => {
      state.bootstrap = b;
      setCached("bootstrap", b);
      if (state.tab === "chats" && !state.subView && topSub) {
        topSub.textContent = `${b.username} • ${Math.round(b.balance?.rub || 0)} ₽`;
      } else if (state.tab === "more" && !state.subView && topSub) {
        topSub.textContent = b.username || "";
      }
    }).catch((e) => {
      if (!state.bootstrap) toast(`⚠️ ${e.message}`, 4000);
    });

    api("/api/blru/state").then((bs) => {
      state.blruState = bs;
      setCached("blru:state", bs);
      updateBlruBadge(bs);
    }).catch(() => {});

    const sp = new URLSearchParams(window.location.search);
    const tab = sp.get("tab");
    if (tab === "chat" && sp.get("chat_id")) {
      switchTab("chats");
      openChat(Number(sp.get("chat_id")), sp.get("name") || "");
    } else if (tab === "order" && sp.get("order_id")) {
      switchTab("orders");
      openOrderDetail(sp.get("order_id"));
    } else if (tab === "ticket" && sp.get("ticket_id")) {
      switchTab("tickets");
      openTicketDetail(Number(sp.get("ticket_id")));
    } else {
      switchTab("chats");
    }
  }

  init();
})();
