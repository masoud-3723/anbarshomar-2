(() => {
  "use strict";

  // Dedicated Supabase backend for AnbarShomar 2 (strictly isolated from AnbarShomar 1)
  const SUPABASE_URL = "https://vdupvivautdjgvtpgqsa.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_w95e00uYHD2gJLpHRVC9zg_yDDHgOhc";
  const ADMIN_PIN = "3723";

  const SESSION_KEY = "anbar2_session";
  const DEVICE_KEY = "anbar2_device_id";
  const STATE_PREF_KEY = "anbar2_prefs";
  const IDB_NAME = "anbarshomar2_offline";
  const IDB_STORE = "queue";

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 10 } }
  });

  const $ = (sel, root = document) => root.querySelector(sel);
  const appEl = $("#app");
  const modal = $("#modal");
  const modalBody = $("#modalBody");
  const modalToast = $("#modalToast");
  const toastEl = $("#toast");
  const connEl = $("#connection");
  const pendingPill = $("#pendingPill");
  const logoutBtn = $("#logoutBtn");

  let toastTimer = null;
  let modalToastTimer = null;
  let realtimeChannel = null;
  let flushingQueue = false;
  let statsCache = new Map();

  const state = {
    session: loadJson(SESSION_KEY, null),
    deviceId: getDeviceId(),
    prefs: loadJson(STATE_PREF_KEY, { companyId: "", periodId: "", round: 1 }),
    companies: [],
    periods: [],
    warehouses: [],
    broadcasts: [],
    selectedCompanyId: "",
    selectedPeriodId: "",
    currentWarehouse: null,
    products: [],
    entries: [],
    refItems: [],
    round: 1,
    search: "",
    statusFilter: "all",
    pendingCount: 0,
    online: navigator.onLine,
    rtStatus: "connecting",
    modalProductId: null,
    busy: false
  };

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  function getDeviceId() {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = "dev-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  function makeUuid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return "e-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toEnDigits(str) {
    return String(str ?? "")
      .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))
      .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
  }

  function toFaDigits(str) {
    return String(str ?? "").replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
  }

  function fmtNum(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "۰";
    const s = Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)));
    return toFaDigits(s.replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  }

  function fmtMilli(milli) {
    return fmtNum(Number(milli || 0) / 1000);
  }

  function parseQtyMilli(raw) {
    const cleaned = toEnDigits(raw).replace(/[,٬\s]/g, "").replace(/٫/g, ".");
    if (!cleaned || isNaN(Number(cleaned))) return null;
    const val = Number(cleaned);
    if (val < 0 || !Number.isFinite(val)) return null;
    return Math.round(val * 1000);
  }

  function normText(s) {
    return toEnDigits(String(s ?? ""))
      .replace(/ي/g, "ی")
      .replace(/ك/g, "ک")
      .replace(/\u200c/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function fmtTime(iso) {
    if (!iso) return "";
    try {
      return new Intl.DateTimeFormat("fa-IR", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  }

  function notify(msg, type = "") {
    if (modal.open) {
      clearTimeout(modalToastTimer);
      modalToast.textContent = msg;
      modalToast.className = "modal-toast " + type;
      modalToast.hidden = false;
      modalToastTimer = setTimeout(() => { modalToast.hidden = true; }, 3200);
      return;
    }
    clearTimeout(toastTimer);
    toastEl.textContent = msg;
    toastEl.className = type;
    toastEl.hidden = false;
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
  }

  function updateConnectionUI() {
    if (!navigator.onLine) {
      connEl.textContent = "آفلاین (ذخیره روی گوشی)";
      connEl.className = "offline";
    } else if (state.rtStatus === "SUBSCRIBED") {
      connEl.textContent = "متصل زنده (Realtime)";
      connEl.className = "";
    } else {
      connEl.textContent = "در حال اتصال…";
      connEl.className = "connecting";
    }
    if (state.pendingCount > 0) {
      pendingPill.textContent = `${fmtNum(state.pendingCount)} ثبت در صف ارسال`;
      pendingPill.hidden = false;
    } else {
      pendingPill.hidden = true;
    }
  }

  function isAdmin() {
    return state.session && state.session.role === "admin";
  }

  function currentCompany() {
    return state.companies.find((c) => c.id === state.selectedCompanyId) || null;
  }

  function currentPeriod() {
    return state.periods.find((p) => p.id === state.selectedPeriodId) || null;
  }

  function isPeriodClosed() {
    const p = currentPeriod();
    return !!(p && p.is_closed);
  }

  // IndexedDB offline queue
  function openIdb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function queuePut(item) {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function queueGetAll() {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function queueDelete(id) {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function refreshPendingCount() {
    try {
      const items = await queueGetAll();
      state.pendingCount = items.length;
    } catch {
      state.pendingCount = 0;
    }
    updateConnectionUI();
  }

  async function flushQueue() {
    if (flushingQueue || !navigator.onLine) return;
    flushingQueue = true;
    try {
      const items = await queueGetAll();
      if (!items.length) return;
      for (const item of items) {
        if (item.type === "upsert_entry") {
          const { error } = await sb.from("count_entries").upsert(item.payload, { onConflict: "id" });
          if (!error) await queueDelete(item.id);
        }
      }
      await refreshPendingCount();
      if (state.currentWarehouse) await loadWarehouseData(state.currentWarehouse.id, true);
    } finally {
      flushingQueue = false;
    }
  }

  // Modal helpers
  function openModal(html) {
    modalToast.hidden = true;
    modalBody.innerHTML = html;
    if (!modal.open) modal.showModal();
  }

  function closeModal() {
    state.modalProductId = null;
    modalToast.hidden = true;
    if (modal.open) modal.close();
  }

  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  // Realtime subscription
  function startRealtime() {
    if (realtimeChannel) {
      try { sb.removeChannel(realtimeChannel); } catch {}
    }
    realtimeChannel = sb
      .channel("anbarshomar2-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "periods" }, async () => {
        await loadBootstrapData();
        if (!state.currentWarehouse) renderHome();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "warehouses" }, async () => {
        await loadBootstrapData();
        if (!state.currentWarehouse) renderHome();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "broadcasts" }, async () => {
        await loadBroadcasts();
        if (!state.currentWarehouse) renderHome();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "products" }, (payload) => {
        const whId = state.currentWarehouse?.id;
        if (!whId) return;
        const row = payload.new?.id ? payload.new : payload.old;
        if (row && row.warehouse_id && row.warehouse_id !== whId) return;
        if (payload.eventType === "INSERT" && payload.new) {
          if (!state.products.some((p) => p.id === payload.new.id)) {
            state.products.push(payload.new);
            renderWarehouseView(true);
          }
        } else if (payload.eventType === "UPDATE" && payload.new) {
          const i = state.products.findIndex((p) => p.id === payload.new.id);
          if (i >= 0) state.products[i] = payload.new;
          else state.products.push(payload.new);
          renderWarehouseView(true);
        } else if (payload.eventType === "DELETE" && payload.old) {
          state.products = state.products.filter((p) => p.id !== payload.old.id);
          renderWarehouseView(true);
        }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "count_entries" }, (payload) => {
        const whId = payload.new?.warehouse_id || payload.old?.warehouse_id;
        if (whId) fetchWarehouseStats(whId, true);
        if (!state.currentWarehouse || (whId && whId !== state.currentWarehouse.id)) return;
        if (payload.eventType === "INSERT" || payload.eventType === "UPDATE") {
          const rec = payload.new;
          const idx = state.entries.findIndex((e) => e.id === rec.id);
          if (idx >= 0) state.entries[idx] = rec;
          else state.entries.push(rec);
          renderWarehouseView(true);
          if (modal.open && state.modalProductId === rec.product_id) {
            refreshModalEntries(rec.product_id);
          }
        } else if (payload.eventType === "DELETE" && payload.old) {
          state.entries = state.entries.filter((e) => e.id !== payload.old.id);
          renderWarehouseView(true);
          if (modal.open && state.modalProductId) {
            refreshModalEntries(state.modalProductId);
          }
        }
      })
      .subscribe((status) => {
        state.rtStatus = status;
        updateConnectionUI();
      });
  }

  // Data loading
  async function loadBroadcasts() {
    const { data } = await sb.from("broadcasts").select("*").order("created_at", { ascending: false }).limit(1);
    state.broadcasts = data || [];
  }

  async function loadBootstrapData() {
    const [compRes, perRes, whRes] = await Promise.all([
      sb.from("companies").select("*").order("created_at", { ascending: true }),
      sb.from("periods").select("*").order("created_at", { ascending: false }),
      sb.from("warehouses").select("*").order("created_at", { ascending: true })
    ]);
    await loadBroadcasts();

    if (compRes.error) {
      notify("خطا در خواندن شرکت‌ها: " + compRes.error.message, "error");
      return;
    }
    state.companies = compRes.data || [];
    state.periods = perRes.data || [];
    state.warehouses = whRes.data || [];

    if (!state.selectedCompanyId || !state.companies.some((c) => c.id === state.selectedCompanyId)) {
      const pref = state.companies.find((c) => c.id === state.prefs.companyId);
      state.selectedCompanyId = pref ? pref.id : (state.companies[0]?.id || "");
    }
    if (!state.selectedPeriodId || !state.periods.some((p) => p.id === state.selectedPeriodId)) {
      const pref = state.periods.find((p) => p.id === state.prefs.periodId);
      const open = state.periods.find((p) => !p.is_closed);
      state.selectedPeriodId = pref ? pref.id : (open?.id || state.periods[0]?.id || "");
    }
    savePrefs();
  }

  function savePrefs() {
    state.prefs = {
      companyId: state.selectedCompanyId,
      periodId: state.selectedPeriodId,
      round: state.round
    };
    saveJson(STATE_PREF_KEY, state.prefs);
  }

  async function fetchWarehouseStats(whId, render = false) {
    const { data, error } = await sb.rpc("get_warehouse_stats", { p_warehouse_id: whId });
    if (!error && data) {
      statsCache.set(whId, data);
      if (render && !state.currentWarehouse) {
        const card = document.querySelector(`[data-wh-stats="${whId}"]`);
        if (card) {
          card.innerHTML = statsMiniHtml(data);
        }
      }
    }
    return statsCache.get(whId) || { total: 0, counted: 0, remaining: 0, percent: 0, counters: [] };
  }

  function statsMiniHtml(st) {
    const total = Number(st?.total || 0);
    const counted = Number(st?.counted || 0);
    const rem = Number(st?.remaining || Math.max(0, total - counted));
    const pct = Number(st?.percent || 0);
    return `
      <div class="progress-wrap"><div class="progress-bar" style="width:${pct}%"></div></div>
      <div class="stats-mini">
        <span>شمارش‌شده: <b>${fmtNum(counted)}</b> از ${fmtNum(total)}</span>
        <span>باقی‌مانده: <b>${fmtNum(rem)}</b> (${fmtNum(pct)}٪)</span>
      </div>
    `;
  }

  async function fetchAllRows(table, matchCol, matchVal, orderCol = "created_at") {
    const out = [];
    const step = 1000;
    let from = 0;
    while (true) {
      const { data, error } = await sb
        .from(table)
        .select("*")
        .eq(matchCol, matchVal)
        .order(orderCol, { ascending: true })
        .range(from, from + step - 1);
      if (error) throw error;
      if (!data || !data.length) break;
      out.push(...data);
      if (data.length < step) break;
      from += step;
    }
    return out;
  }

  async function loadWarehouseData(whId, silent = false) {
    if (!silent) {
      appEl.innerHTML = `<div class="loading">در حال دریافت کالاها و شمارش‌های زنده…</div>`;
    }
    try {
      const [products, entries, refItems] = await Promise.all([
        fetchAllRows("products", "warehouse_id", whId, "source_row"),
        fetchAllRows("count_entries", "warehouse_id", whId, "created_at"),
        fetchAllRows("reference_items", "company_id", state.selectedCompanyId, "name")
      ]);
      state.products = products;
      state.entries = entries;
      state.refItems = refItems;
      await mergeQueuedEntriesIntoState(whId);
      renderWarehouseView();
    } catch (err) {
      notify("خطا در بارگذاری انبار: " + err.message, "error");
      renderHome();
    }
  }

  async function mergeQueuedEntriesIntoState(whId) {
    try {
      const items = await queueGetAll();
      for (const item of items) {
        if (item.type === "upsert_entry" && item.payload.warehouse_id === whId) {
          const i = state.entries.findIndex((e) => e.id === item.payload.id);
          if (i >= 0) state.entries[i] = item.payload;
          else state.entries.push(item.payload);
        }
      }
    } catch {}
  }

  // Login screen
  function renderLogin() {
    logoutBtn.hidden = true;
    appEl.innerHTML = `
      <div class="login-card">
        <span class="badge-v2">نسخه ۲ — کاملاً مجزا روی Supabase Realtime</span>
        <h1>ورود به انبارشمار ۲</h1>
        <p class="muted">ثبت‌ها به‌صورت لحظه‌ای بین همه گوشی‌ها و مدیر همگام می‌شود.</p>
        <div class="role-tabs">
          <button type="button" id="tabCounter" class="active-pill">شمارشگر</button>
          <button type="button" id="tabAdmin">مدیر سیستم</button>
        </div>
        <form id="loginForm">
          <div class="form-group">
            <label for="loginName">نام شما</label>
            <input id="loginName" type="text" placeholder="مثلاً: مرادی یا امیرحسین" required />
          </div>
          <div class="form-group" id="pinGroup" hidden>
            <label for="loginPin">رمز مدیر</label>
            <input id="loginPin" type="password" inputmode="numeric" placeholder="****" class="ltr" />
          </div>
          <button type="submit" class="primary" style="width:100%">ورود به سامانه</button>
        </form>
      </div>
    `;

    let role = "counter";
    const tabCounter = $("#tabCounter");
    const tabAdmin = $("#tabAdmin");
    const pinGroup = $("#pinGroup");
    const nameInput = $("#loginName");
    const pinInput = $("#loginPin");

    const lastName = localStorage.getItem("anbar2_last_name") || "";
    if (lastName) nameInput.value = lastName;

    tabCounter.onclick = () => {
      role = "counter";
      tabCounter.classList.add("active-pill");
      tabAdmin.classList.remove("active-pill");
      pinGroup.hidden = true;
    };
    tabAdmin.onclick = () => {
      role = "admin";
      tabAdmin.classList.add("active-pill");
      tabCounter.classList.remove("active-pill");
      pinGroup.hidden = false;
      pinInput.focus();
    };

    $("#loginForm").onsubmit = async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      if (!name) return notify("لطفاً نام خود را وارد کنید.", "error");
      if (role === "admin" && toEnDigits(pinInput.value).trim() !== ADMIN_PIN) {
        return notify("رمز مدیر اشتباه است.", "error");
      }
      localStorage.setItem("anbar2_last_name", name);
      state.session = { name, role };
      saveJson(SESSION_KEY, state.session);
      logoutBtn.hidden = false;
      await loadBootstrapData();
      startRealtime();
      renderHome();
      flushQueue();
    };
  }

  // Home dashboard
  function renderHome() {
    state.currentWarehouse = null;
    logoutBtn.hidden = false;
    const comp = currentCompany();
    const period = currentPeriod();
    const whs = state.warehouses.filter(
      (w) => w.company_id === state.selectedCompanyId && w.period_id === state.selectedPeriodId
    );
    const bc = state.broadcasts[0];

    appEl.innerHTML = `
      ${bc ? `
        <div class="broadcast-banner">
          <div><b>اعلان تیمی:</b> ${esc(bc.text)} <span class="muted">(${esc(bc.created_by)} · ${fmtTime(bc.created_at)})</span></div>
          ${isAdmin() ? `<button class="small danger" id="clearBroadcastBtn" type="button">حذف</button>` : ""}
        </div>
      ` : ""}

      <section class="hero">
        <div>
          <span class="hero-chip">انبارشمار ۲ · کاملاً جدا از نسخه ۱</span>
          <h1>${esc(comp ? comp.name : "انتخاب شرکت")}</h1>
          <p>دوره فعال: <b>${esc(period ? period.name : "تعریف نشده")}</b> ${period?.is_closed ? " (بسته)" : ""} · کاربر: <b>${esc(state.session.name)}</b> (${isAdmin() ? "مدیر" : "شمارشگر"})</p>
        </div>
        ${isAdmin() ? `
          <div class="actions">
            <button type="button" class="small" id="broadcastBtn">ارسال اعلان</button>
            <button type="button" class="small" id="refCatalogBtn">فهرست مرجع ${esc(comp?.name || "")}</button>
          </div>
        ` : ""}
      </section>

      <div class="panel">
        <div class="company-tabs">
          ${state.companies.map((c) => `
            <button type="button" class="company-tab ${c.id === state.selectedCompanyId ? "active" : ""}" data-company="${c.id}">
              ${esc(c.name)}
            </button>
          `).join("")}
        </div>
        <div class="period-row">
          <label for="periodSelect" style="margin:0;white-space:nowrap">دوره انبارگردانی:</label>
          <select id="periodSelect">
            ${state.periods.length
              ? state.periods.map((p) => `<option value="${p.id}" ${p.id === state.selectedPeriodId ? "selected" : ""}>${esc(p.name)}${p.is_closed ? " (بسته)" : ""}</option>`).join("")
              : `<option value="">هنوز دوره‌ای ساخته نشده</option>`}
          </select>
          ${isAdmin() ? `
            <button type="button" class="small primary" id="newPeriodBtn">دوره جدید</button>
            ${period ? `<button type="button" class="small" id="togglePeriodBtn">${period.is_closed ? "بازگشایی دوره" : "بستن دوره"}</button>` : ""}
            ${period ? `<button type="button" class="small primary" id="newWarehouseBtn">+ انبار جدید</button>` : ""}
          ` : ""}
        </div>
      </div>

      ${!period ? `
        <div class="empty">
          ${isAdmin() ? "برای شروع، روی دکمه «دوره جدید» بزنید." : "هنوز دوره انبارگردانی توسط مدیر تعریف نشده است."}
        </div>
      ` : whs.length === 0 ? `
        <div class="empty">
          برای <b>${esc(comp?.name || "")}</b> در دوره <b>${esc(period.name)}</b> هنوز انباری تعریف نشده است.
          ${isAdmin() ? `<div style="margin-top:12px"><button type="button" class="primary" id="newWarehouseEmptyBtn">+ ساخت اولین انبار</button></div>` : ""}
        </div>
      ` : `
        <div class="wh-grid">
          ${whs.map((w) => {
            const st = statsCache.get(w.id) || { total: w.product_count || 0, counted: 0, remaining: w.product_count || 0, percent: 0 };
            return `
              <div class="wh-card">
                <div class="wh-card-top">
                  <div>
                    <h3>${esc(w.name)}</h3>
                    <div class="muted">${fmtNum(w.product_count || 0)} قلم کالا ${w.file_name ? `· ${esc(w.file_name)}` : ""}</div>
                  </div>
                  <div class="actions" style="gap:4px">
                    ${w.is_onsite ? `<span class="tag-pill onsite">پای کار</span>` : ""}
                    ${period.is_closed ? `<span class="tag-pill closed">بسته</span>` : `<span class="tag-pill">زنده</span>`}
                  </div>
                </div>
                <div data-wh-stats="${w.id}">${statsMiniHtml(st)}</div>
                <div class="wh-card-foot">
                  <button type="button" class="primary" data-open-wh="${w.id}">ورود به شمارش</button>
                  <button type="button" class="small" data-stats-wh="${w.id}">آمار لحظه‌ای</button>
                  ${isAdmin() ? `<button type="button" class="small" data-import-wh="${w.id}">آپلود اکسل</button>` : ""}
                  <button type="button" class="small" data-export-wh="${w.id}">خروجی اکسل</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `}

      <div class="footer-note">انبارشمار ۲ · دیتابیس اختصاصی Supabase (بسپار شیمی و سپید شیمی کاملاً تفکیک‌شده)</div>
    `;

    // Bind events
    document.querySelectorAll("[data-company]").forEach((btn) => {
      btn.onclick = () => {
        state.selectedCompanyId = btn.dataset.company;
        savePrefs();
        renderHome();
      };
    });

    const periodSel = $("#periodSelect");
    if (periodSel) {
      periodSel.onchange = () => {
        state.selectedPeriodId = periodSel.value;
        savePrefs();
        renderHome();
      };
    }

    if ($("#newPeriodBtn")) $("#newPeriodBtn").onclick = openNewPeriodModal;
    if ($("#togglePeriodBtn")) $("#togglePeriodBtn").onclick = toggleCurrentPeriod;
    if ($("#newWarehouseBtn")) $("#newWarehouseBtn").onclick = openNewWarehouseModal;
    if ($("#newWarehouseEmptyBtn")) $("#newWarehouseEmptyBtn").onclick = openNewWarehouseModal;
    if ($("#broadcastBtn")) $("#broadcastBtn").onclick = openBroadcastModal;
    if ($("#refCatalogBtn")) $("#refCatalogBtn").onclick = openRefCatalogModal;
    if ($("#clearBroadcastBtn")) {
      $("#clearBroadcastBtn").onclick = async () => {
        if (!bc) return;
        const { error } = await sb.from("broadcasts").delete().eq("id", bc.id);
        if (error) return notify(error.message, "error");
        await loadBroadcasts();
        renderHome();
      };
    }

    document.querySelectorAll("[data-open-wh]").forEach((btn) => {
      btn.onclick = () => {
        const wh = state.warehouses.find((w) => w.id === btn.dataset.openWh);
        if (wh) {
          state.currentWarehouse = wh;
          state.search = "";
          state.statusFilter = "all";
          loadWarehouseData(wh.id);
        }
      };
    });

    document.querySelectorAll("[data-stats-wh]").forEach((btn) => {
      btn.onclick = () => openWarehouseStatsModal(btn.dataset.statsWh);
    });

    document.querySelectorAll("[data-import-wh]").forEach((btn) => {
      btn.onclick = () => {
        const wh = state.warehouses.find((w) => w.id === btn.dataset.importWh);
        if (wh) openImportExcelModal(wh);
      };
    });

    document.querySelectorAll("[data-export-wh]").forEach((btn) => {
      btn.onclick = () => {
        const wh = state.warehouses.find((w) => w.id === btn.dataset.exportWh);
        if (wh) exportWarehouseExcel(wh);
      };
    });

    // Fetch live stats for all visible warehouses
    whs.forEach((w) => fetchWarehouseStats(w.id, true));
  }

  // Warehouse Counting View
  function getProductEntries(productId, round = null) {
    return state.entries.filter(
      (e) => e.product_id === productId && (round === null || Number(e.round) === Number(round))
    );
  }

  function sumMilli(list) {
    return list.reduce((s, e) => s + Number(e.qty_milli || 0), 0);
  }

  function renderWarehouseView(preserveFocus = false) {
    const wh = state.currentWarehouse;
    if (!wh) return renderHome();
    const activeId = preserveFocus ? document.activeElement?.id : null;
    const selStart = preserveFocus && document.activeElement?.selectionStart;

    const roundEntries = state.entries.filter((e) => Number(e.round) === Number(state.round));
    const totalsByProd = new Map();
    for (const e of roundEntries) {
      totalsByProd.set(e.product_id, (totalsByProd.get(e.product_id) || 0) + Number(e.qty_milli || 0));
    }

    const q = normText(state.search);
    const filtered = state.products.filter((p) => {
      const hasCount = totalsByProd.has(p.id);
      if (state.statusFilter === "counted" && !hasCount) return false;
      if (state.statusFilter === "uncounted" && hasCount) return false;
      if (!q) return true;
      return (
        normText(p.name).includes(q) ||
        normText(p.code).includes(q) ||
        normText(p.tag).includes(q)
      );
    });

    const totalCount = state.products.length;
    const countedCount = totalsByProd.size;
    const remCount = Math.max(0, totalCount - countedCount);
    const pct = totalCount > 0 ? Math.round((countedCount / totalCount) * 100) : 0;

    appEl.innerHTML = `
      <div class="topbar-nav">
        <div class="actions">
          <button type="button" class="small" id="backHomeBtn">← بازگشت به انبارها</button>
          <strong style="font-size:17px;color:var(--navy)">${esc(wh.name)}</strong>
          ${isPeriodClosed() ? `<span class="tag-pill closed">دوره بسته</span>` : ""}
        </div>
        <div class="round-switch" role="group" aria-label="انتخاب دور شمارش">
          ${[1, 2, 3].map((r) => `<button type="button" data-round="${r}" class="${state.round === r ? "active" : ""}">دور ${fmtNum(r)}</button>`).join("")}
        </div>
      </div>

      <div class="kpi-strip">
        <div class="kpi-box"><b>${fmtNum(totalCount)}</b><span>کل اقلام</span></div>
        <div class="kpi-box"><b>${fmtNum(countedCount)}</b><span>شمارش‌شده (دور ${fmtNum(state.round)})</span></div>
        <div class="kpi-box"><b>${fmtNum(remCount)}</b><span>باقی‌مانده</span></div>
        <div class="kpi-box"><b>${fmtNum(pct)}٪</b><span>پیشرفت</span></div>
      </div>

      <div class="toolbar">
        <input id="searchInput" type="search" placeholder="جستجو با نام کالا، کد کالا یا شماره تگ…" value="${esc(state.search)}" />
        <select id="statusFilter">
          <option value="all" ${state.statusFilter === "all" ? "selected" : ""}>همه اقلام</option>
          <option value="uncounted" ${state.statusFilter === "uncounted" ? "selected" : ""}>باقی‌مانده</option>
          <option value="counted" ${state.statusFilter === "counted" ? "selected" : ""}>شمارش‌شده</option>
        </select>
        <button type="button" class="primary" id="addFromRefBtn">+ از فهرست مرجع</button>
      </div>

      <div class="actions" style="margin-bottom:12px">
        <button type="button" class="small" id="whStatsBtn">آمار شمارشگران</button>
        ${isAdmin() ? `<button type="button" class="small" id="whImportBtn">آپلود فایل اکسل</button>` : ""}
        <button type="button" class="small" id="whExportBtn">خروجی اکسل</button>
        <span class="muted" style="margin-right:auto">نمایش ${fmtNum(Math.min(filtered.length, 200))} از ${fmtNum(filtered.length)} قلم</span>
      </div>

      ${filtered.length === 0 ? `
        <div class="empty">کالایی با این جستجو/فیلتر پیدا نشد.</div>
      ` : `
        <div class="product-list">
          ${filtered.slice(0, 200).map((p) => {
            const m = totalsByProd.get(p.id);
            const counted = m !== undefined;
            return `
              <button type="button" class="product-row" data-prod="${p.id}">
                <div class="product-info">
                  <h4>${esc(p.name)}</h4>
                  <div class="product-meta">
                    ${p.code ? `<span>کد: <b class="ltr">${esc(p.code)}</b></span>` : ""}
                    ${p.tag ? `<span>تگ: <b class="ltr">${esc(p.tag)}</b></span>` : ""}
                    ${p.system_stock ? `<span>موجودی سیستم: <b class="ltr">${esc(p.system_stock)}</b></span>` : ""}
                    ${p.is_reference ? `<span class="tag-pill">مرجع</span>` : ""}
                  </div>
                </div>
                <span class="count-badge ${counted ? "" : "uncounted"}">${counted ? fmtMilli(m) : "ثبت نشده"}</span>
              </button>
            `;
          }).join("")}
        </div>
      `}
    `;

    $("#backHomeBtn").onclick = () => renderHome();
    $("#whStatsBtn").onclick = () => openWarehouseStatsModal(wh.id);
    if ($("#whImportBtn")) $("#whImportBtn").onclick = () => openImportExcelModal(wh);
    $("#whExportBtn").onclick = () => exportWarehouseExcel(wh);
    $("#addFromRefBtn").onclick = () => openAddFromRefModal(wh);

    document.querySelectorAll("[data-round]").forEach((btn) => {
      btn.onclick = () => {
        state.round = Number(btn.dataset.round);
        savePrefs();
        renderWarehouseView();
      };
    });

    const searchInput = $("#searchInput");
    searchInput.oninput = () => {
      state.search = searchInput.value;
      renderWarehouseView(true);
    };
    $("#statusFilter").onchange = (e) => {
      state.statusFilter = e.target.value;
      renderWarehouseView();
    };

    document.querySelectorAll("[data-prod]").forEach((btn) => {
      btn.onclick = () => openCountModal(btn.dataset.prod);
    });

    if (activeId === "searchInput" && searchInput) {
      searchInput.focus();
      try {
        if (typeof selStart === "number") searchInput.setSelectionRange(selStart, selStart);
      } catch {}
    }
  }

  // Count Modal
  function buildEntriesHtml(productId) {
    const entries = getProductEntries(productId, state.round);
    if (!entries.length) return `<p class="muted">هنوز ثبتی در دور ${fmtNum(state.round)} برای این کالا انجام نشده است.</p>`;
    return entries.slice().reverse().map((e) => {
      const canEdit = isAdmin() || e.operator === state.session.name;
      return `
        <div class="entry-item">
          <div>
            <span class="entry-qty">${fmtMilli(e.qty_milli)}</span>
            <small>${esc(e.operator)} · ${fmtTime(e.updated_at || e.created_at)} ${e.revision > 1 ? `(ویرایش ${fmtNum(e.revision - 1)})` : ""}</small>
          </div>
          <div class="actions" style="gap:5px">
            ${canEdit && !isPeriodClosed() ? `<button type="button" class="small" data-edit-entry="${e.id}">ویرایش</button>` : ""}
            ${isAdmin() && !isPeriodClosed() ? `<button type="button" class="small" data-move-entry="${e.id}">انتقال</button>` : ""}
            ${isAdmin() && !isPeriodClosed() ? `<button type="button" class="small danger" data-del-entry="${e.id}">حذف</button>` : ""}
          </div>
        </div>
      `;
    }).join("");
  }

  function refreshModalEntries(productId) {
    const totalEl = $("#modalTotal");
    const box = $("#modalEntriesBox");
    if (totalEl) totalEl.textContent = fmtMilli(sumMilli(getProductEntries(productId, state.round)));
    if (box) {
      box.innerHTML = buildEntriesHtml(productId);
      bindEntryButtons(productId);
    }
  }

  function bindEntryButtons(productId) {
    modalBody.querySelectorAll("[data-edit-entry]").forEach((btn) => {
      btn.onclick = () => openEditEntryModal(btn.dataset.editEntry, productId);
    });
    modalBody.querySelectorAll("[data-move-entry]").forEach((btn) => {
      btn.onclick = () => openReassignEntryModal(btn.dataset.moveEntry);
    });
    modalBody.querySelectorAll("[data-del-entry]").forEach((btn) => {
      btn.onclick = async () => {
        const entryId = btn.dataset.delEntry;
        if (!confirm("این ردیف شمارش حذف شود؟")) return;
        const { error } = await sb.from("count_entries").delete().eq("id", entryId);
        if (error) return notify("خطا در حذف: " + error.message, "error");
        state.entries = state.entries.filter((e) => e.id !== entryId);
        renderWarehouseView();
        refreshModalEntries(productId);
        notify("حذف شد.", "ok");
      };
    });
  }

  function openCountModal(productId) {
    const p = state.products.find((x) => x.id === productId);
    if (!p) return;
    state.modalProductId = productId;
    const total = sumMilli(getProductEntries(productId, state.round));
    const closed = isPeriodClosed();

    openModal(`
      <div class="dialog-head">
        <h3>${esc(p.name)}</h3>
        <button type="button" class="small" id="closeModalBtn">بستن</button>
      </div>
      <div class="product-meta">
        ${p.code ? `<span>کد: <b class="ltr">${esc(p.code)}</b></span>` : ""}
        ${p.tag ? `<span>تگ: <b class="ltr">${esc(p.tag)}</b></span>` : ""}
        ${p.system_stock ? `<span>موجودی سیستم: <b class="ltr">${esc(p.system_stock)}</b></span>` : ""}
        <span class="tag-pill">دور ${fmtNum(state.round)}</span>
      </div>
      <div class="total-line">
        <span>جمع شمارش‌شده این دور:</span>
        <strong id="modalTotal">${fmtMilli(total)}</strong>
      </div>
      ${closed ? `<p class="muted" style="color:var(--err-ink)">این دوره بسته است و امکان ثبت جدید وجود ندارد.</p>` : `
        <form id="countForm">
          <label for="qtyInput">مقدار شمارش جدید (به جمع اضافه می‌شود)</label>
          <input id="qtyInput" class="qty-input" type="text" inputmode="decimal" placeholder="0" autocomplete="off" />
          <button type="submit" id="saveCountBtn" class="primary" style="width:100%;min-height:50px">ثبت شمارش</button>
        </form>
      `}
      ${isAdmin() && p.is_reference && !closed ? `
        <div style="margin-top:10px">
          <button type="button" class="small danger" id="delRefProdBtn">حذف این کالای مرجع از انبار</button>
        </div>
      ` : ""}
      <div class="entry-list">
        <label style="margin-bottom:6px">ریز ثبت‌های دور ${fmtNum(state.round)}</label>
        <div id="modalEntriesBox">${buildEntriesHtml(productId)}</div>
      </div>
    `);

    $("#closeModalBtn").onclick = closeModal;
    bindEntryButtons(productId);

    if ($("#delRefProdBtn")) {
      $("#delRefProdBtn").onclick = async () => {
        if (!confirm("این کالای اضافه‌شده از مرجع (و شمارش‌های آن) از انبار حذف شود؟")) return;
        const { error } = await sb.from("products").delete().eq("id", p.id);
        if (error) return notify(error.message, "error");
        state.products = state.products.filter((x) => x.id !== p.id);
        state.entries = state.entries.filter((e) => e.product_id !== p.id);
        closeModal();
        renderWarehouseView();
        notify("کالای مرجع حذف شد.", "ok");
      };
    }

    const qtyInput = $("#qtyInput");
    if (qtyInput) {
      setTimeout(() => qtyInput.focus({ preventScroll: true }), 60);
      $("#countForm").onsubmit = async (e) => {
        e.preventDefault();
        if (state.busy) return;
        const milli = parseQtyMilli(qtyInput.value);
        if (milli === null) return notify("مقدار عددی معتبر وارد کنید.", "error");
        state.busy = true;
        $("#saveCountBtn").disabled = true;

        const now = new Date().toISOString();
        const payload = {
          id: makeUuid(),
          warehouse_id: state.currentWarehouse.id,
          company_id: state.selectedCompanyId,
          product_id: p.id,
          round: state.round,
          qty_milli: milli,
          operator: state.session.name,
          device_id: state.deviceId,
          revision: 1,
          changes: [{ by: state.session.name, at: now, action: "create", qty_milli: milli }],
          created_at: now,
          updated_at: now
        };

        try {
          // Optimistic update immediately
          state.entries.push(payload);
          qtyInput.value = "";
          qtyInput.blur();
          refreshModalEntries(p.id);
          renderWarehouseView();

          if (navigator.onLine) {
            const { error } = await sb.from("count_entries").upsert(payload, { onConflict: "id" });
            if (error) {
              await queuePut({ id: payload.id, type: "upsert_entry", payload });
              await refreshPendingCount();
              notify("روی گوشی ذخیره شد؛ پس از پایداری اینترنت ارسال می‌شود.", "ok");
            } else {
              notify("ثبت زنده انجام شد.", "ok");
            }
          } else {
            await queuePut({ id: payload.id, type: "upsert_entry", payload });
            await refreshPendingCount();
            notify("آفلاین روی گوشی ذخیره شد.", "ok");
          }
        } finally {
          state.busy = false;
          if ($("#saveCountBtn")) $("#saveCountBtn").disabled = false;
        }
      };
    }
  }

  function openEditEntryModal(entryId, productId) {
    const entry = state.entries.find((e) => e.id === entryId);
    if (!entry) return;
    openModal(`
      <div class="dialog-head">
        <h3>ویرایش مقدار شمارش</h3>
        <button type="button" class="small" id="backCountBtn">بازگشت</button>
      </div>
      <form id="editEntryForm">
        <label for="editQtyInput">مقدار جدید (قبلی: ${fmtMilli(entry.qty_milli)})</label>
        <input id="editQtyInput" class="qty-input" type="text" inputmode="decimal" value="${Number(entry.qty_milli) / 1000}" />
        <button type="submit" class="primary" style="width:100%">ذخیره ویرایش</button>
      </form>
    `);
    $("#backCountBtn").onclick = () => openCountModal(productId);
    $("#editEntryForm").onsubmit = async (e) => {
      e.preventDefault();
      const milli = parseQtyMilli($("#editQtyInput").value);
      if (milli === null) return notify("مقدار معتبر نیست.", "error");
      const now = new Date().toISOString();
      const changes = Array.isArray(entry.changes) ? entry.changes.slice() : [];
      changes.push({ by: state.session.name, at: now, action: "edit", from: entry.qty_milli, to: milli });
      const { error } = await sb
        .from("count_entries")
        .update({ qty_milli: milli, revision: (entry.revision || 1) + 1, changes, updated_at: now })
        .eq("id", entry.id);
      if (error) return notify("خطا در ویرایش: " + error.message, "error");
      entry.qty_milli = milli;
      entry.revision = (entry.revision || 1) + 1;
      entry.changes = changes;
      entry.updated_at = now;
      renderWarehouseView();
      openCountModal(productId);
      notify("ویرایش ثبت شد.", "ok");
    };
  }

  function openReassignEntryModal(entryId) {
    const entry = state.entries.find((e) => e.id === entryId);
    if (!entry) return;
    openModal(`
      <div class="dialog-head">
        <h3>انتقال شمارش (${fmtMilli(entry.qty_milli)}) به کالای دیگر</h3>
        <button type="button" class="small" id="cancelMoveBtn">بستن</button>
      </div>
      <input id="moveSearch" type="search" placeholder="جستجوی کالای مقصد با نام / کد / تگ…" />
      <div id="moveResults" class="entry-list" style="max-height:50vh;overflow:auto"></div>
    `);
    $("#cancelMoveBtn").onclick = () => openCountModal(entry.product_id);
    const renderMoveList = () => {
      const q = normText($("#moveSearch").value);
      const list = state.products.filter((p) => {
        if (p.id === entry.product_id) return false;
        if (!q) return true;
        return normText(p.name).includes(q) || normText(p.code).includes(q) || normText(p.tag).includes(q);
      }).slice(0, 40);
      $("#moveResults").innerHTML = list.map((p) => `
        <button type="button" class="product-row" data-dest="${p.id}">
          <div class="product-info">
            <h4>${esc(p.name)}</h4>
            <div class="product-meta">کد: ${esc(p.code || "-")} · تگ: ${esc(p.tag || "-")}</div>
          </div>
          <span class="tag-pill">انتقال</span>
        </button>
      `).join("") || `<p class="muted">کالایی پیدا نشد.</p>`;

      modalBody.querySelectorAll("[data-dest]").forEach((btn) => {
        btn.onclick = async () => {
          const destId = btn.dataset.dest;
          const now = new Date().toISOString();
          const changes = Array.isArray(entry.changes) ? entry.changes.slice() : [];
          changes.push({ by: state.session.name, at: now, action: "reassign", from_product: entry.product_id, to_product: destId });
          const { error } = await sb
            .from("count_entries")
            .update({ product_id: destId, revision: (entry.revision || 1) + 1, changes, updated_at: now })
            .eq("id", entry.id);
          if (error) return notify(error.message, "error");
          entry.product_id = destId;
          entry.revision = (entry.revision || 1) + 1;
          entry.changes = changes;
          entry.updated_at = now;
          renderWarehouseView();
          openCountModal(destId);
          notify("شمارش به کالای جدید منتقل شد.", "ok");
        };
      });
    };
    $("#moveSearch").oninput = renderMoveList;
    renderMoveList();
  }

  // Stats RPC Modal
  async function openWarehouseStatsModal(whId) {
    const wh = state.warehouses.find((w) => w.id === whId);
    openModal(`
      <div class="dialog-head">
        <h3>آمار زنده: ${esc(wh?.name || "")}</h3>
        <button type="button" class="small" onclick="document.getElementById('modal').close()">بستن</button>
      </div>
      <div class="loading" style="padding:20px">در حال محاسبه آمار از سرور…</div>
    `);
    const st = await fetchWarehouseStats(whId, true);
    const counters = Array.isArray(st.counters) ? st.counters : [];
    openModal(`
      <div class="dialog-head">
        <h3>آمار زنده: ${esc(wh?.name || "")}</h3>
        <button type="button" class="small" id="closeStatsBtn">بستن</button>
      </div>
      ${statsMiniHtml(st)}
      <div style="margin-top:14px">
        <label>عملکرد شمارشگران</label>
        ${counters.length ? `
          <div class="counter-list">
            ${counters.map((c) => `
              <div class="counter-row">
                <b>${esc(c.name || "نامشخص")}</b>
                <span class="muted">${fmtNum(c.items)} قلم · ${fmtNum(c.entries)} ثبت</span>
              </div>
            `).join("")}
          </div>
        ` : `<p class="muted">هنوز شمارشی برای این انبار ثبت نشده است.</p>`}
      </div>
    `);
    $("#closeStatsBtn").onclick = closeModal;
  }

  // Admin Modals
  function openNewPeriodModal() {
    openModal(`
      <div class="dialog-head">
        <h3>ساخت دوره انبارگردانی جدید</h3>
        <button type="button" class="small" id="closePBtn">بستن</button>
      </div>
      <form id="newPeriodForm">
        <div class="form-group">
          <label for="periodNameInput">نام دوره</label>
          <input id="periodNameInput" type="text" placeholder="مثلاً: انبارگردانی دی ۱۴۰۵" required />
        </div>
        <button type="submit" class="primary" style="width:100%">ایجاد دوره</button>
      </form>
    `);
    $("#closePBtn").onclick = closeModal;
    $("#newPeriodForm").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#periodNameInput").value.trim();
      if (!name) return;
      const { data, error } = await sb.from("periods").insert({ name, is_closed: false }).select().single();
      if (error) return notify(error.message, "error");
      state.periods.unshift(data);
      state.selectedPeriodId = data.id;
      savePrefs();
      closeModal();
      renderHome();
      notify("دوره جدید ساخته شد.", "ok");
    };
  }

  async function toggleCurrentPeriod() {
    const p = currentPeriod();
    if (!p) return;
    const next = !p.is_closed;
    if (!confirm(next ? `دوره «${p.name}» بسته شود؟` : `دوره «${p.name}» دوباره باز شود؟`)) return;
    const { error } = await sb
      .from("periods")
      .update({ is_closed: next, closed_at: next ? new Date().toISOString() : null })
      .eq("id", p.id);
    if (error) return notify(error.message, "error");
    p.is_closed = next;
    renderHome();
    notify(next ? "دوره بسته شد." : "دوره بازگشایی شد.", "ok");
  }

  function openNewWarehouseModal() {
    openModal(`
      <div class="dialog-head">
        <h3>ساخت انبار جدید (${esc(currentCompany()?.name || "")})</h3>
        <button type="button" class="small" id="closeWBtn">بستن</button>
      </div>
      <form id="newWhForm">
        <div class="form-group">
          <label for="whNameInput">نام انبار</label>
          <input id="whNameInput" type="text" placeholder="مثلاً: انبار تحقیق و توسعه" required />
        </div>
        <div class="form-group" style="display:flex;align-items:center;gap:8px">
          <input id="whOnsiteInput" type="checkbox" style="width:20px;min-height:20px" />
          <label for="whOnsiteInput" style="margin:0">انبار پای کار</label>
        </div>
        <button type="submit" class="primary" style="width:100%">ایجاد انبار</button>
      </form>
    `);
    $("#closeWBtn").onclick = closeModal;
    $("#newWhForm").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#whNameInput").value.trim();
      const is_onsite = $("#whOnsiteInput").checked;
      if (!name) return;
      const { data, error } = await sb
        .from("warehouses")
        .insert({
          company_id: state.selectedCompanyId,
          period_id: state.selectedPeriodId,
          name,
          is_onsite,
          product_count: 0
        })
        .select()
        .single();
      if (error) return notify(error.message, "error");
      state.warehouses.push(data);
      closeModal();
      renderHome();
      notify("انبار جدید اضافه شد.", "ok");
    };
  }

  function openBroadcastModal() {
    openModal(`
      <div class="dialog-head">
        <h3>ارسال اعلان لحظه‌ای به همه گوشی‌ها</h3>
        <button type="button" class="small" id="closeBBtn">بستن</button>
      </div>
      <form id="bcForm">
        <div class="form-group">
          <label for="bcText">متن پیام</label>
          <textarea id="bcText" rows="3" placeholder="مثلاً: لطفاً شمارش انبار پای کار را تا ساعت ۴ تکمیل کنید." required></textarea>
        </div>
        <button type="submit" class="primary" style="width:100%">ارسال فوری</button>
      </form>
    `);
    $("#closeBBtn").onclick = closeModal;
    $("#bcForm").onsubmit = async (e) => {
      e.preventDefault();
      const text = $("#bcText").value.trim();
      if (!text) return;
      const { error } = await sb.from("broadcasts").insert({ text, created_by: state.session.name });
      if (error) return notify(error.message, "error");
      await loadBroadcasts();
      closeModal();
      renderHome();
      notify("اعلان برای همه ارسال شد.", "ok");
    };
  }

  // Excel Parsing Helpers (preserve leading zeros!)
  function detectCol(headers, patterns) {
    for (let i = 0; i < headers.length; i++) {
      const h = normText(headers[i]);
      if (patterns.some((pat) => h.includes(pat))) return i;
    }
    return -1;
  }

  async function readExcelRows(file) {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array", raw: false, codepage: 65001 });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
  }

  function openImportExcelModal(wh) {
    openModal(`
      <div class="dialog-head">
        <h3>آپلود فایل اکسل / CSV — ${esc(wh.name)}</h3>
        <button type="button" class="small" id="closeImpBtn">بستن</button>
      </div>
      <p class="muted">ستون‌های «نام کالا»، «کد کالا»، «شماره تگ» و «موجودی سیستم» خودکار تشخیص داده می‌شوند و صفر ابتدای کد/تگ حفظ می‌شود.</p>
      <div class="form-group">
        <label for="excelFileInput">انتخاب فایل (.xlsx / .xls / .csv)</label>
        <input id="excelFileInput" type="file" accept=".xlsx,.xls,.csv" />
      </div>
      <button type="button" class="primary" id="startImportBtn" style="width:100%">شروع بارگذاری در دیتابیس</button>
      <div id="impStatus" class="muted" style="margin-top:10px"></div>
    `);
    $("#closeImpBtn").onclick = closeModal;
    $("#startImportBtn").onclick = async () => {
      const file = $("#excelFileInput").files?.[0];
      if (!file) return notify("یک فایل اکسل یا CSV انتخاب کنید.", "error");
      const statusEl = $("#impStatus");
      $("#startImportBtn").disabled = true;
      statusEl.textContent = "در حال خواندن فایل…";
      try {
        const rows = await readExcelRows(file);
        if (rows.length < 2) throw new Error("فایل خالی است یا ردیف داده ندارد.");
        const headers = rows[0].map((x) => String(x ?? "").trim());
        const nameIdx = detectCol(headers, ["نام کالا", "شرح کالا", "نام", "name", "description"]);
        const codeIdx = detectCol(headers, ["کد کالا", "کد", "code", "sku"]);
        const tagIdx = detectCol(headers, ["شماره تگ", "تگ", "tag"]);
        const stockIdx = detectCol(headers, ["موجودی سیستم", "موجودی", "stock", "qty"]);
        if (nameIdx < 0 && codeIdx < 0) throw new Error("ستون نام کالا یا کد کالا پیدا نشد.");

        const items = [];
        for (let r = 1; r < rows.length; r++) {
          const row = rows[r];
          const name = String(nameIdx >= 0 ? row[nameIdx] : "").trim();
          const code = String(codeIdx >= 0 ? row[codeIdx] : "").trim();
          const tag = String(tagIdx >= 0 ? row[tagIdx] : "").trim();
          const stock = String(stockIdx >= 0 ? row[stockIdx] : "").trim();
          if (!name && !code) continue;
          const productKey = `${code || name}__${tag || r}`;
          items.push({
            warehouse_id: wh.id,
            company_id: wh.company_id,
            product_key: productKey,
            name: name || code,
            code,
            tag,
            system_stock: stock,
            source_row: r,
            is_reference: false
          });
        }
        if (!items.length) throw new Error("هیچ ردیف معتبری پیدا نشد.");

        statusEl.textContent = `در حال ذخیره ${fmtNum(items.length)} قلم کالا در Supabase…`;
        const chunkSize = 200;
        for (let i = 0; i < items.length; i += chunkSize) {
          const chunk = items.slice(i, i + chunkSize);
          const { error } = await sb.from("products").upsert(chunk, { onConflict: "warehouse_id,product_key" });
          if (error) throw error;
          statusEl.textContent = `ذخیره شد: ${fmtNum(Math.min(i + chunkSize, items.length))} از ${fmtNum(items.length)}`;
        }

        const { count } = await sb.from("products").select("id", { count: "exact", head: true }).eq("warehouse_id", wh.id);
        await sb.from("warehouses").update({ file_name: file.name, product_count: count || items.length }).eq("id", wh.id);
        wh.file_name = file.name;
        wh.product_count = count || items.length;

        notify(`${fmtNum(items.length)} قلم کالا با موفقیت بارگذاری شد.`, "ok");
        closeModal();
        await loadBootstrapData();
        if (state.currentWarehouse?.id === wh.id) await loadWarehouseData(wh.id);
        else renderHome();
      } catch (err) {
        statusEl.textContent = "";
        notify("خطا در آپلود: " + err.message, "error");
        $("#startImportBtn").disabled = false;
      }
    };
  }

  function openRefCatalogModal() {
    const comp = currentCompany();
    openModal(`
      <div class="dialog-head">
        <h3>فهرست مرجع ${esc(comp?.name || "")}</h3>
        <button type="button" class="small" id="closeRefBtn">بستن</button>
      </div>
      <p class="muted">کالاهای مرجع برای هر شرکت کاملاً جدا هستند و با فایل اکسل/CSV قابل به‌روزرسانی‌اند.</p>
      <div class="form-group">
        <label for="refFileInput">آپلود اکسل / CSV فهرست مرجع</label>
        <input id="refFileInput" type="file" accept=".xlsx,.xls,.csv" />
      </div>
      <button type="button" class="primary" id="startRefImpBtn" style="width:100%">بارگذاری فهرست مرجع</button>
      <div id="refStatus" class="muted" style="margin-top:10px"></div>
    `);
    $("#closeRefBtn").onclick = closeModal;
    $("#startRefImpBtn").onclick = async () => {
      const file = $("#refFileInput").files?.[0];
      if (!file) return notify("یک فایل انتخاب کنید.", "error");
      $("#startRefImpBtn").disabled = true;
      const stEl = $("#refStatus");
      try {
        const rows = await readExcelRows(file);
        const headers = rows[0].map((x) => String(x ?? "").trim());
        const nameIdx = detectCol(headers, ["نام کالا", "شرح کالا", "نام", "name"]);
        const codeIdx = detectCol(headers, ["کد کالا", "کد", "code"]);
        const tagIdx = detectCol(headers, ["شماره تگ", "تگ", "tag"]);
        if (codeIdx < 0 || nameIdx < 0) throw new Error("ستون‌های کد کالا و نام کالا لازم هستند.");

        const items = [];
        for (let r = 1; r < rows.length; r++) {
          const code = String(rows[r][codeIdx] ?? "").trim();
          const name = String(rows[r][nameIdx] ?? "").trim();
          const tag = String(tagIdx >= 0 ? rows[r][tagIdx] : "").trim();
          if (!code || !name) continue;
          items.push({ company_id: state.selectedCompanyId, code, name, tag, updated_at: new Date().toISOString() });
        }
        for (let i = 0; i < items.length; i += 200) {
          const { error } = await sb.from("reference_items").upsert(items.slice(i, i + 200), { onConflict: "company_id,code" });
          if (error) throw error;
          stEl.textContent = `ذخیره شد: ${fmtNum(Math.min(i + 200, items.length))} از ${fmtNum(items.length)}`;
        }
        notify(`${fmtNum(items.length)} کالای مرجع ذخیره شد.`, "ok");
        closeModal();
      } catch (err) {
        notify("خطا: " + err.message, "error");
        $("#startRefImpBtn").disabled = false;
      }
    };
  }

  function openAddFromRefModal(wh) {
    openModal(`
      <div class="dialog-head">
        <h3>افزودن کالا از فهرست مرجع</h3>
        <button type="button" class="small" id="closeAddRefBtn">بستن</button>
      </div>
      <input id="refSearchInput" type="search" placeholder="جستجو با نام یا کد در فهرست مرجع…" />
      <div id="refResults" class="entry-list" style="max-height:52vh;overflow:auto"></div>
    `);
    $("#closeAddRefBtn").onclick = closeModal;

    const renderList = () => {
      const q = normText($("#refSearchInput").value);
      const list = state.refItems.filter((r) => !q || normText(r.name).includes(q) || normText(r.code).includes(q)).slice(0, 50);
      $("#refResults").innerHTML = list.map((r) => `
        <button type="button" class="product-row" data-pick-ref="${r.id}">
          <div class="product-info">
            <h4>${esc(r.name)}</h4>
            <div class="product-meta">کد: <b class="ltr">${esc(r.code)}</b></div>
          </div>
          <span class="tag-pill">انتخاب</span>
        </button>
      `).join("") || `<p class="muted">کالایی در فهرست مرجع پیدا نشد.</p>`;

      modalBody.querySelectorAll("[data-pick-ref]").forEach((btn) => {
        btn.onclick = () => {
          const item = state.refItems.find((x) => x.id === btn.dataset.pickRef);
          if (item) openRefTagPrompt(wh, item);
        };
      });
    };
    $("#refSearchInput").oninput = renderList;
    renderList();
  }

  function openRefTagPrompt(wh, item) {
    openModal(`
      <div class="dialog-head">
        <h3>افزودن به ${esc(wh.name)}</h3>
        <button type="button" class="small" id="backRefListBtn">بازگشت</button>
      </div>
      <p><b>${esc(item.name)}</b> (کد: <span class="ltr">${esc(item.code)}</span>)</p>
      <form id="refAddForm">
        <div class="form-group">
          <label for="refAddTag">شماره تگ (اختیاری)</label>
          <input id="refAddTag" type="text" class="ltr" placeholder="مثلاً: 00125" value="${esc(item.tag || "")}" />
        </div>
        <button type="submit" class="primary" style="width:100%">افزودن به انبار و شروع شمارش</button>
      </form>
    `);
    $("#backRefListBtn").onclick = () => openAddFromRefModal(wh);
    $("#refAddForm").onsubmit = async (e) => {
      e.preventDefault();
      const tag = $("#refAddTag").value.trim();
      if (tag && state.products.some((p) => p.tag && p.tag.trim() === tag)) {
        return notify(`تگ ${tag} قبلاً در این انبار ثبت شده است.`, "error");
      }
      const productKey = `ref_${item.code}_${tag || Date.now()}`;
      const { data, error } = await sb
        .from("products")
        .insert({
          warehouse_id: wh.id,
          company_id: wh.company_id,
          product_key: productKey,
          name: item.name,
          code: item.code,
          tag,
          system_stock: "",
          source_row: state.products.length + 1,
          is_reference: true
        })
        .select()
        .single();
      if (error) return notify(error.message, "error");
      state.products.push(data);
      await sb.from("warehouses").update({ product_count: state.products.length }).eq("id", wh.id);
      wh.product_count = state.products.length;
      renderWarehouseView();
      openCountModal(data.id);
      notify("کالا از مرجع اضافه شد.", "ok");
    };
  }

  // Excel Export (Main summary + ریز شمارش‌ها)
  async function exportWarehouseExcel(wh) {
    try {
      notify("در حال ساخت فایل اکسل…");
      const [products, entries] = await Promise.all([
        fetchAllRows("products", "warehouse_id", wh.id, "source_row"),
        fetchAllRows("count_entries", "warehouse_id", wh.id, "created_at")
      ]);
      const prodMap = new Map(products.map((p) => [p.id, p]));
      const byProdRound = new Map();
      for (const e of entries) {
        const key = `${e.product_id}__${e.round}`;
        byProdRound.set(key, (byProdRound.get(key) || 0) + Number(e.qty_milli || 0));
      }

      const mainRows = products.map((p, idx) => {
        const r1 = (byProdRound.get(`${p.id}__1`) || 0) / 1000;
        const r2 = (byProdRound.get(`${p.id}__2`) || 0) / 1000;
        const r3 = (byProdRound.get(`${p.id}__3`) || 0) / 1000;
        const hasR3 = byProdRound.has(`${p.id}__3`);
        const hasR2 = byProdRound.has(`${p.id}__2`);
        const hasR1 = byProdRound.has(`${p.id}__1`);
        const finalQty = hasR3 ? r3 : hasR2 ? r2 : hasR1 ? r1 : "";
        return {
          "ردیف": idx + 1,
          "کد کالا": String(p.code || ""),
          "شماره تگ": String(p.tag || ""),
          "نام کالا": String(p.name || ""),
          "موجودی سیستم": String(p.system_stock || ""),
          "شمارش دور ۱": hasR1 ? r1 : "",
          "شمارش دور ۲": hasR2 ? r2 : "",
          "شمارش دور ۳": hasR3 ? r3 : "",
          "مقدار نهایی": finalQty,
          "منبع": p.is_reference ? "مرجع" : "فایل انبار"
        };
      });

      const detailRows = entries.map((e, idx) => {
        const p = prodMap.get(e.product_id);
        return {
          "ردیف": idx + 1,
          "کد کالا": String(p?.code || ""),
          "شماره تگ": String(p?.tag || ""),
          "نام کالا": String(p?.name || ""),
          "دور": e.round,
          "مقدار": Number(e.qty_milli || 0) / 1000,
          "شمارشگر": e.operator,
          "زمان ثبت": fmtTime(e.created_at),
          "تعداد ویرایش": Math.max(0, (e.revision || 1) - 1)
        };
      });

      const wb = XLSX.utils.book_new();
      const ws1 = XLSX.utils.json_to_sheet(mainRows);
      const ws2 = XLSX.utils.json_to_sheet(detailRows);
      XLSX.utils.book_append_sheet(wb, ws1, "خلاصه انبار");
      XLSX.utils.book_append_sheet(wb, ws2, "ریز شمارش‌ها");
      XLSX.writeFile(wb, `AnbarShomar2_${wh.name.replace(/\s+/g, "_")}.xlsx`);
      notify("فایل اکسل دانلود شد.", "ok");
    } catch (err) {
      notify("خطا در خروجی اکسل: " + err.message, "error");
    }
  }

  // Global events
  $("#brandHome").onclick = (e) => {
    e.preventDefault();
    if (state.session) renderHome();
  };
  logoutBtn.onclick = () => {
    state.session = null;
    localStorage.removeItem(SESSION_KEY);
    renderLogin();
  };
  window.addEventListener("online", () => {
    state.online = true;
    updateConnectionUI();
    flushQueue();
  });
  window.addEventListener("offline", () => {
    state.online = false;
    updateConnectionUI();
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Boot
  (async function init() {
    await refreshPendingCount();
    if (!state.session) {
      renderLogin();
      return;
    }
    state.round = Number(state.prefs.round || 1);
    logoutBtn.hidden = false;
    await loadBootstrapData();
    startRealtime();
    renderHome();
    flushQueue();
  })();
})();
