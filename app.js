(() => {
  "use strict";

  // Dedicated Supabase backend for AnbarShomar 2 (strictly isolated from AnbarShomar 1)
  const SUPABASE_URL = "https://vdupvivautdjgvtpgqsa.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_w95e00uYHD2gJLpHRVC9zg_yDDHgOhc";
  const ADMIN_PIN = "3723";
  const MAX_QTY_MILLI = 999999999000;

  const SESSION_KEY = "anbar2_session";
  const DEVICE_KEY = "anbar2_device_id";
  const PERIOD_KEY = "anbar2_selected_period";
  const IDB_NAME = "anbarshomar2_offline";
  const IDB_STORE = "queue";

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 10 } }
  });

  const $ = (id) => document.getElementById(id);
  let profile = loadJson(SESSION_KEY, null);
  let deviceId = getDeviceId();
  let selectedPeriodId = localStorage.getItem(PERIOD_KEY) || "";

  let companies = [];
  let periods = [];
  let warehouses = [];
  let broadcasts = [];
  let homeCompany = ""; // company.id when inside a company
  let view = "home"; // home | count | files
  let current = null; // selected warehouse row
  let products = [];
  let entries = [];
  let refItems = [];
  let refCounts = new Map();
  let round = 1;
  let selectedProductId = null;
  let busy = false;
  let toastTimer = null;
  let realtimeChannel = null;
  let rtStatus = "connecting";
  let pendingCount = 0;
  let flushingQueue = false;
  let statsCache = new Map();
  let stagedImport = null;

  const inventoryCues = `<div class="inventory-cues" aria-hidden="true"><span><svg viewBox="0 0 32 32"><path d="M3 13 16 5l13 8v15H3Z M3 13h26M11 28V17h10v11M7 18h1m16 0h1M7 22h1m16 0h1"/></svg>سوله و انبار</span><span><svg viewBox="0 0 32 32"><path d="m8 5 3 5-5 10c-2 5 1 8 6 8h8c5 0 8-3 6-8l-5-10 3-5Z M11 10h10M11 19c3-3 7-3 10 0M12 23h8"/></svg>مواد اولیه</span><span><svg viewBox="0 0 32 32"><path d="M11 6H6v23h21V6h-5M12 3h9v6h-9ZM11 15h10M11 20h10M11 25h6"/></svg>فهرست کالا</span></div>`;

  // --- Utilities ---
  function loadJson(k, fb) {
    try { const r = localStorage.getItem(k); return r ? JSON.parse(r) : fb; } catch { return fb; }
  }
  function saveJson(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  }
  function getDeviceId() {
    const makeId = () => "dev-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    try {
      let id = localStorage.getItem(DEVICE_KEY);
      if (!id) {
        id = makeId();
        localStorage.setItem(DEVICE_KEY, id);
      }
      return id;
    } catch {
      return makeId();
    }
  }
  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return "e-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }
  function esc(s) {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function en(s) {
    return String(s ?? "").replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
  }
  function fa(s) {
    return String(s ?? "").replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
  }
  function fmt(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num)) return "۰";
    const s = Number.isInteger(num) ? String(num) : String(Number(num.toFixed(3)));
    return fa(s.replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  }
  function cleanText(s) {
    return String(s ?? "").replace(/[\u200e\u200f\u202a-\u202e\ufeff]/g, "").trim();
  }
  function norm(s) {
    return en(cleanText(s)).replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\u200c/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  }
  function ident(s) {
    return en(cleanText(s)).replace(/[\u200c\s]+/g, "").trim().toLowerCase();
  }
  function safeFile(s) {
    return String(s || "export").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "_").slice(0, 80);
  }
  function fmtTime(iso) {
    if (!iso) return "";
    try {
      return new Intl.DateTimeFormat("fa-IR", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
    } catch { return iso; }
  }
  function qtyMilliFromInput(v) {
    const s = en(v).replace(/٫/g, ".").replace(/[٬,\s]/g, "").trim();
    if (!/^\d+(?:\.\d{1,3})?$/.test(s)) throw Error("تعداد باید صفر یا بیشتر، با حداکثر سه رقم اعشار باشد.");
    const [a, b = ""] = s.split(".");
    const n = Number(a) * 1000 + Number(b.padEnd(3, "0"));
    if (!Number.isSafeInteger(n) || n > MAX_QTY_MILLI) throw Error("تعداد بیش از حد مجاز است.");
    return n;
  }
  function tryQty(v) {
    try { return qtyMilliFromInput(v); } catch { return null; }
  }
  function parseStockMilli(v) {
    if (v === "" || v === null || v === undefined) return null;
    const s = en(cleanText(v)).replace(/٫/g, ".").replace(/[٬,\s]/g, "").trim();
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return null;
    const num = Number(s);
    if (!Number.isFinite(num)) return null;
    const n = Math.round(num * 1000);
    return Number.isSafeInteger(n) ? n : null;
  }
  function normalizeCalcExpr(expr) {
    return en(cleanText(expr))
      .replace(/[×xX]/g, "*")
      .replace(/[÷]/g, "/")
      .replace(/[−–—]/g, "-")
      .replace(/٫/g, ".")
      .replace(/٬/g, "")
      .replace(/\s+/g, "");
  }
  function evalCalcTokens(s) {
    let i = 0;
    const peek = () => s[i];
    const parseExpr = () => {
      let val = parseTerm();
      while (peek() === "+" || peek() === "-") {
        const op = s[i++];
        const rhs = parseTerm();
        val = op === "+" ? val + rhs : val - rhs;
      }
      return val;
    };
    const parseTerm = () => {
      let val = parseFactor();
      while (peek() === "*" || peek() === "/") {
        const op = s[i++];
        const rhs = parseFactor();
        if (op === "/") {
          if (rhs === 0) throw Error("تقسیم بر صفر مجاز نیست.");
          val = val / rhs;
        } else {
          val = val * rhs;
        }
      }
      return val;
    };
    const parseFactor = () => {
      if (peek() === "+") { i++; return parseFactor(); }
      if (peek() === "-") { i++; return -parseFactor(); }
      if (peek() === "(") {
        i++;
        const val = parseExpr();
        if (peek() !== ")") throw Error("پرانتز بسته نشده است.");
        i++;
        return val;
      }
      const m = /^\d*(?:\.\d+)?/.exec(s.slice(i));
      if (!m || !m[0] || m[0] === ".") throw Error("عبارت ماشین‌حساب کامل نیست.");
      i += m[0].length;
      const num = Number(m[0]);
      if (!Number.isFinite(num)) throw Error("عدد نامعتبر است.");
      return num;
    };
    const res = parseExpr();
    if (i !== s.length) throw Error("عبارت ماشین‌حساب کامل نیست.");
    if (!Number.isFinite(res)) throw Error("حاصل نامعتبر است.");
    return res;
  }
  function arithmetic(expr) {
    const s = normalizeCalcExpr(expr);
    if (!s) throw Error("عبارت خالی است.");
    if (!/^[\d.+\-*/()]+$/.test(s)) throw Error("عبارت ماشین‌حساب نامعتبر است.");
    const n = evalCalcTokens(s);
    if (!Number.isFinite(n) || n < 0) throw Error("حاصل باید معتبر و غیرمنفی باشد.");
    return Math.round(n * 1000) / 1000;
  }
  function calcPreviewValue(expr) {
    const s = normalizeCalcExpr(expr);
    if (!s || s === "0") return { ok: true, value: s === "0" ? 0 : null };
    try {
      const n = evalCalcTokens(s);
      if (!Number.isFinite(n)) return { ok: false, error: "حاصل نامعتبر است." };
      return { ok: true, value: Math.round(n * 1000) / 1000 };
    } catch (er) {
      if (String(er?.message || "").includes("صفر")) return { ok: false, error: er.message };
      return { ok: true, value: null };
    }
  }

  function uiIcon(kind) {
    const d = (typeof uiIconPaths !== "undefined" && uiIconPaths[kind]) || "";
    return '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="' + d + '"/></svg>';
  }
  function companyLogoUrl(c) {
    const n = norm(c?.name || "");
    if (n.includes("بسپار") && typeof LOGO_BASPAR !== "undefined") return LOGO_BASPAR;
    if (n.includes("سپید") && typeof LOGO_SEPID !== "undefined") return LOGO_SEPID;
    return null;
  }
  function canManage() { return profile?.role === "admin"; }
  function currentPeriodObj() {
    if (!periods.length) return null;
    let found = periods.find((p) => String(p.id) === String(selectedPeriodId));
    if (!found) {
      const act = periods.filter((p) => !p.is_closed);
      found = act.length ? act[0] : periods[0];
      selectedPeriodId = String(found.id);
      localStorage.setItem(PERIOD_KEY, selectedPeriodId);
    }
    return found;
  }
  function periodById(id) { return periods.find((p) => String(p.id) === String(id)) || null; }
  function companyById(id) { return companies.find((c) => String(c.id) === String(id)) || null; }
  function isCurrentClosed() { return !!(current && periodById(current.period_id)?.is_closed); }

  function toast(s, kind = "") {
    $("toast").textContent = s;
    $("toast").className = kind === "ok" ? "ok" : "";
    $("toast").hidden = false;
    const mt = $("modalToast");
    if (mt && $("modal")?.open) {
      mt.textContent = s;
      mt.className = "modal-toast" + (kind === "ok" ? " ok" : "");
      mt.hidden = false;
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      $("toast").hidden = true;
      if ($("modalToast")) $("modalToast").hidden = true;
    }, 5500);
  }

  function modal(title, body) {
    if ($("modalToast")) $("modalToast").hidden = true;
    $("modalTitle").textContent = title;
    $("modalBody").innerHTML = body;
    const dlg = $("modal");
    if (typeof dlg.showModal === "function") {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute("open", "");
      dlg.classList.add("open");
      dlg.style.display = "block";
    }
  }
  function closeModal() {
    busy = false;
    selectedProductId = null;
    if ($("modalToast")) $("modalToast").hidden = true;
    const dlg = $("modal");
    if (typeof dlg.close === "function") {
      if (dlg.open) dlg.close();
    } else {
      dlg.removeAttribute("open");
      dlg.classList.remove("open");
      dlg.style.display = "none";
    }
  }

  function guard(fn) {
    return async (...args) => {
      try { return await fn(...args); }
      catch (err) { toast(err?.message || "خطایی رخ داد."); }
    };
  }

  function updateConnectionUI() {
    const badge = $("connectionStatus");
    const line = $("syncStatus");
    if (!navigator.onLine) {
      badge.textContent = "ذخیره روی گوشی (آفلاین)";
      badge.className = "badge wait";
      if (line) line.textContent = pendingCount ? `آفلاین · ${fmt(pendingCount)} ثبت در صف ارسال.` : "آفلاین · ثبت‌ها روی گوشی ذخیره می‌شود.";
    } else if (rtStatus === "SUBSCRIBED") {
      badge.textContent = "متصل زنده (Realtime)";
      badge.className = "badge ok";
      if (line) line.textContent = pendingCount ? `متصل زنده · در حال ارسال ${fmt(pendingCount)} ثبت…` : "هم‌گام‌سازی زنده بین همه گوشی‌ها فعال است.";
    } else {
      badge.textContent = "در حال اتصال…";
      badge.className = "badge wait";
    }
    if ($("pendingCount")) $("pendingCount").textContent = fmt(pendingCount);
  }

  // --- IndexedDB Offline Queue ---
  function openIdb() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(IDB_NAME, 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains(IDB_STORE)) d.createObjectStore(IDB_STORE, { keyPath: "id" });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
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
  async function queueAll() {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const r = tx.objectStore(IDB_STORE).getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => reject(r.error);
    });
  }
  async function queueDel(id) {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function refreshPending() {
    try { pendingCount = (await queueAll()).length; } catch { pendingCount = 0; }
    updateConnectionUI();
  }
  async function flushQueue() {
    if (flushingQueue || !navigator.onLine) return;
    flushingQueue = true;
    try {
      const items = await queueAll();
      for (const it of items) {
        if (it.type === "upsert_entry") {
          const { error } = await sb.from("count_entries").upsert(it.payload, { onConflict: "id" });
          if (!error) await queueDel(it.id);
        }
      }
      await refreshPending();
    } finally {
      flushingQueue = false;
    }
  }

  // --- Supabase Data ---
  async function fetchAllRows(table, col, val, orderCol = "created_at") {
    const out = [];
    let from = 0;
    const step = 1000;
    while (true) {
      let q = sb.from(table).select("*").eq(col, val);
      if (orderCol) q = q.order(orderCol, { ascending: true });
      if (orderCol !== "id") q = q.order("id", { ascending: true });
      const { data, error } = await q.range(from, from + step - 1);
      if (error) throw error;
      if (!data || !data.length) break;
      out.push(...data);
      if (data.length < step) break;
      from += step;
    }
    return out;
  }

  async function refreshBootstrap() {
    const [cRes, pRes, wRes, bRes] = await Promise.all([
      sb.from("companies").select("*").order("created_at", { ascending: true }),
      sb.from("periods").select("*").order("created_at", { ascending: false }),
      sb.from("warehouses").select("*").order("created_at", { ascending: true }),
      sb.from("broadcasts").select("*").order("created_at", { ascending: false }).limit(1)
    ]);
    if (cRes.error) throw cRes.error;
    companies = cRes.data || [];
    periods = pRes.data || [];
    warehouses = wRes.data || [];
    broadcasts = bRes.data || [];
    await Promise.all(companies.map(async (c) => {
      const { count } = await sb.from("reference_items").select("id", { count: "exact", head: true }).eq("company_id", c.id);
      refCounts.set(c.id, count || 0);
    }));
    renderBroadcast();
    try {
      localStorage.setItem("anbar2_bootstrap", JSON.stringify({
        companies, periods, warehouses, broadcasts,
        refCounts: Array.from(refCounts.entries())
      }));
    } catch {}
  }

  function renderBroadcast() {
    const box = $("broadcastBar");
    if (!box) return;
    const bc = broadcasts[0];
    if (!bc) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.className = "broadcast-banner";
    box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;background:#fff8e6;border:1px solid #f0d78c;color:#6b4c06;border-radius:12px;padding:10px 14px;margin-bottom:10px;font-size:13px"><div><b>اعلان تیمی:</b> ${esc(bc.text)} <small class="hint">(${esc(bc.created_by)} · ${fmtTime(bc.created_at)})</small></div>${canManage() ? `<button type="button" class="plain danger" id="delBroadcastBtn">حذف</button>` : ""}</div>`;
    if ($("delBroadcastBtn")) {
      $("delBroadcastBtn").onclick = guard(async () => {
        const { error } = await sb.from("broadcasts").delete().eq("id", bc.id);
        if (error) throw error;
        broadcasts = [];
        renderBroadcast();
      });
    }
  }

  async function fetchWhStats(whId) {
    const { data, error } = await sb.rpc("get_warehouse_stats", { p_warehouse_id: whId });
    if (!error && data) {
      statsCache.set(whId, data);
      applyWhBadgeDOM(whId, data);
    }
    return statsCache.get(whId) || { total: 0, counted: 0, remaining: 0, percent: 0, counters: [] };
  }
  function getCachedWhStats(w) {
    return statsCache.get(w.id) || { total: w.product_count || 0, counted: 0, remaining: w.product_count || 0, percent: 0, counters: [] };
  }
  function applyWhBadgeDOM(whId, st) {
    const fill = document.querySelector(`[data-wh-fill="${whId}"]`);
    const pill = document.querySelector(`[data-wh-stats="${whId}"]`);
    if (fill) fill.style.width = `${st.percent || 0}%`;
    if (pill) {
      pill.textContent = `📊 ${fmt(st.percent || 0)}٪ · آمار زنده`;
      pill.className = "wh-stats-pill" + (st.percent >= 100 && st.total > 0 ? " done" : "");
    }
  }

  function startRealtime() {
    if (realtimeChannel) {
      try { sb.removeChannel(realtimeChannel); } catch {}
    }
    realtimeChannel = sb
      .channel("anbar2-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "periods" }, async () => {
        await refreshBootstrap();
        if (view === "home") renderHome();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "warehouses" }, async () => {
        await refreshBootstrap();
        if (view === "home") renderHome();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "broadcasts" }, async () => {
        await refreshBootstrap();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "products" }, (payload) => {
        if (!current) return;
        const row = payload.new?.id ? payload.new : payload.old;
        if (row && row.warehouse_id && row.warehouse_id !== current.id) return;
        if (payload.eventType === "INSERT" && payload.new && !products.some((x) => x.id === payload.new.id)) {
          products.push(payload.new);
          renderCount();
        } else if (payload.eventType === "UPDATE" && payload.new) {
          const i = products.findIndex((x) => x.id === payload.new.id);
          if (i >= 0) products[i] = payload.new; else products.push(payload.new);
          renderCount();
        } else if (payload.eventType === "DELETE" && payload.old) {
          products = products.filter((x) => x.id !== payload.old.id);
          renderCount();
        }
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "count_entries" }, (payload) => {
        const whId = payload.new?.warehouse_id || payload.old?.warehouse_id;
        if (whId) fetchWhStats(whId);
        if (!current || (whId && whId !== current.id)) return;
        if (payload.eventType === "INSERT" || payload.eventType === "UPDATE") {
          const rec = payload.new;
          const idx = entries.findIndex((x) => x.id === rec.id);
          if (idx >= 0) entries[idx] = rec; else entries.push(rec);
          renderCount();
          if ($("modal").open && selectedProductId === rec.product_id) {
            renderModalEntries(rec.product_id);
            updateStockMatchBox(rec.product_id);
          }
        } else if (payload.eventType === "DELETE" && payload.old) {
          entries = entries.filter((x) => x.id !== payload.old.id);
          renderCount();
          if ($("modal").open && selectedProductId) {
            renderModalEntries(selectedProductId);
            updateStockMatchBox(selectedProductId);
          }
        }
      })
      .subscribe((status) => {
        rtStatus = status;
        updateConnectionUI();
      });
  }

  // --- Navigation & Views ---
  function showTab(tab) {
    view = tab;
    $("tab-home").hidden = tab !== "home";
    $("warehouseShell").hidden = tab === "home";
    $("tab-count").hidden = tab !== "count";
    $("tab-files").hidden = tab !== "files";
    if ($("countTab")) $("countTab").className = tab === "count" ? "primary" : "secondary";
    if ($("filesTab")) $("filesTab").className = tab === "files" ? "primary" : "secondary";
    if (tab === "home") renderHome();
    else if (tab === "count") { renderWarehouseHeader(); renderCount(); }
    else if (tab === "files") { renderWarehouseHeader(); renderFiles(); }
  }

  function applyBrandTheme(comp) {
    const slug = comp ? (comp.slug || (norm(comp.name).includes("سپید") ? "sepid" : norm(comp.name).includes("بسپار") ? "baspar" : "")) : "";
    document.body.dataset.brand = slug;
  }

  function renderWarehouseHeader() {
    if (!current) return;
    const comp = companyById(current.company_id);
    applyBrandTheme(comp);
    const per = periodById(current.period_id);
    $("warehouseBreadcrumb").textContent = ` / ${comp?.name || ""} / ${current.name}`;
    $("warehouseCompany").textContent = `${comp?.name || ""} · ${per?.name || ""}${per?.is_closed ? " (بسته)" : ""}`;
    $("warehouseName").textContent = current.name;
    $("scopeInfo").textContent = per?.is_closed
      ? "این دوره بسته است و امکان ثبت جدید وجود ندارد."
      : current.is_onsite
      ? "انبار پای کار · افزودن کالا از مرجع شرکت و ثبت شمارش زنده."
      : products.length
      ? "متصل به Supabase Realtime — ثبت‌ها لحظه‌ای همگام می‌شود."
      : "انبار آماده است؛ فایل خام اکسل را در تب «فایل و خروجی اکسل» وارد کنید.";
  }

  function referencePanelHtml(comp) {
    const cnt = refCounts.get(comp.id) || 0;
    return `<section class="panel"><span class="eyebrow">فهرست مرجع کالاهای شرکت (جداگانه)</span><h2>فهرست مرجع ${esc(comp.name)}</h2><p class="hint">${cnt ? `${fmt(cnt)} قلم کالای مرجع ذخیره شده است.` : "هنوز فایل مرجعی برای این شرکت بارگذاری نشده است."}</p>${canManage() ? `<div class="actions"><input id="referenceRawFile" type="file" accept=".xlsx,.xls,.csv" style="flex:1"><button id="importReference" type="button" class="secondary">بارگذاری مرجع شرکت</button></div>` : ""}</section>`;
  }

  function renderHome() {
    if (!profile || view !== "home") return;
    const admin = canManage();
    const curP = currentPeriodObj();
    const comp = homeCompany ? companyById(homeCompany) : null;
    if (homeCompany && !comp) homeCompany = "";
    applyBrandTheme(comp);

    const periodWhs = curP ? warehouses.filter((w) => String(w.period_id) === String(curP.id)) : [];
    const list = comp ? periodWhs.filter((w) => String(w.company_id) === String(comp.id)) : [];

    const cards = comp
      ? list.map((w) => {
          const st = getCachedWhStats(w);
          return `<button type="button" class="card choice warehouse-card" data-open-warehouse="${esc(w.id)}"><span class="choice-symbol" aria-hidden="true">${uiIcon(w.is_onsite ? "onsite" : "warehouse")}</span><span class="choice-details"><span class="tile-caption">${esc(curP?.name || "")}${curP?.is_closed ? " · بسته" : ""}</span><strong>${esc(w.name)}</strong><small>${w.is_onsite ? "پای کار · " : ""}${fmt(w.product_count || 0)} قلم کالا</small><small class="local-note">${w.is_onsite ? "شمارش از مرجع شرکت · زنده" : w.product_count ? "آماده شمارش زنده (Realtime)" : "در انتظار فایل اکسل مدیر"}</small><span class="wh-progress-row"><span class="wh-progress"><span class="wh-progress-fill" data-wh-fill="${esc(w.id)}" style="width:${st.percent || 0}%"></span></span><span class="wh-stats-pill${st.percent >= 100 && st.total > 0 ? " done" : ""}" role="button" tabindex="0" data-wh-stats="${esc(w.id)}">📊 ${fmt(st.percent || 0)}٪ · آمار زنده</span></span></span><span class="arrow" aria-hidden="true">${uiIcon("arrow")}</span></button>`;
        }).join("")
      : companies.map((c) => {
          const logo = companyLogoUrl(c);
          const cnt = periodWhs.filter((w) => String(w.company_id) === String(c.id)).length;
          return `<button type="button" class="card choice company-card" data-company="${esc(c.id)}">${logo ? `<img class="company-logo" src="${logo}" alt="${esc(c.name)}">` : `<span class="choice-symbol" aria-hidden="true">${uiIcon("company")}</span>`}<span class="choice-details"><span class="tile-caption">انتخاب شرکت</span><strong>${esc(c.name)}</strong><small>${fmt(cnt)} انبار ثبت‌شده</small></span><span class="arrow" aria-hidden="true">${uiIcon("arrow")}</span></button>`;
        }).join("");

    const totalItems = periodWhs.reduce((sum, w) => sum + (w.product_count || 0), 0);
    const openPeriods = periods.filter((p) => !p.is_closed).length;

    const periodPanel = `<section class="period-panel"><div class="period-caption"><div><strong>دوره انبارگردانی</strong><small>انتخاب دوره فعال یا مشاهده سوابق دوره‌های گذشته</small></div></div><div class="period-bar"><select id="homePeriodSelect">${periods.length ? periods.map((p) => `<option value="${esc(p.id)}" ${curP && String(p.id) === String(curP.id) ? "selected" : ""}>${esc(p.name)}${p.is_closed ? " (بسته)" : " (باز)"}</option>`).join("") : `<option value="">هنوز دوره‌ای ساخته نشده</option>`}</select>${admin ? `<button type="button" id="homeNewPeriod">+ دوره جدید</button>${curP && !curP.is_closed ? `<button type="button" id="homeClosePeriod" class="danger">بستن همین دوره</button>` : curP ? `<button type="button" id="homeReopenPeriod">بازکردن دوره</button>` : ""}` : ""}</div></section>`;

    const kpiPanel = !comp ? `<section class="kpi-grid"><div class="kpi-card"><b>${fmt(periodWhs.length)}</b><span>انبارهای دوره</span></div><div class="kpi-card"><b>${fmt(totalItems)}</b><span>اقلام ثبت‌شده</span></div><div class="kpi-card"><b>${fmt(openPeriods)}</b><span>دوره‌های باز</span></div></section>` : "";

    const adminToolbar = admin && !comp
      ? `<div class="admin-toolbar"><button type="button" id="homeOnsiteBoth">+ انبار پای کار هر دو شرکت</button>${curP ? `<button type="button" id="homeExportPeriod">خروجی کل این دوره</button>` : ""}</div>`
      : admin && comp && curP
      ? `<div class="admin-toolbar"><button type="button" class="primary" id="homeAddWh">+ افزودن انبار</button><button type="button" class="secondary" id="homeExportCompany">↓ خروجی اکسل ${esc(comp.name)}</button></div>`
      : "";

    $("homeContent").innerHTML = `${comp ? `<div class="breadcrumb"><button type="button" class="plain" id="backCompaniesBtn">شرکت‌ها</button><span>/ ${esc(comp.name)}</span></div>` : ""}<section class="dashboard-hero"><div class="hero-content"><span class="hero-eyebrow">${uiIcon("check")} انبارشمار ۲ · زنده (Supabase)</span><div class="hero-brand-row">${comp && companyLogoUrl(comp) ? `<img class="hero-company-logo" src="${companyLogoUrl(comp)}" alt="${esc(comp.name)}">` : ""}<div><h1>${comp ? esc(comp.name) : "داده‌های انبار، در یک نگاه."}</h1><p>${comp ? "انبار موردنظر را انتخاب کنید و شمارش زنده را ادامه دهید." : "مدیریت دقیق شمارش لحظه‌ای، خروجی اکسل و دوره‌های انبارگردانی برای هر دو شرکت."}</p></div></div>${comp ? "" : inventoryCues}</div><div class="hero-ornament" aria-hidden="true"><span></span><span></span></div></section>${periodPanel}${kpiPanel}${comp ? referencePanelHtml(comp) : ""}<section class="selection-block"><div class="topline"><div><p class="eyebrow">${comp ? "مرحلهٔ ۲ از ۲" : "مرحلهٔ ۱ از ۲"}</p><h2>${comp ? "انتخاب انبار" : "انتخاب شرکت"}</h2></div>${adminToolbar}</div><div class="grid">${cards}</div>${!cards ? `<div class="empty">${comp ? "هنوز انباری برای این شرکت در این دوره وجود ندارد." : "شرکتی یافت نشد."}</div>` : ""}</section>`;

    if ($("backCompaniesBtn")) $("backCompaniesBtn").onclick = () => { homeCompany = ""; renderHome(); };
    if ($("homePeriodSelect")) $("homePeriodSelect").onchange = (e) => {
      selectedPeriodId = e.target.value;
      localStorage.setItem(PERIOD_KEY, selectedPeriodId);
      renderHome();
    };
    if ($("homeNewPeriod")) $("homeNewPeriod").onclick = guard(createPeriod);
    if ($("homeClosePeriod")) $("homeClosePeriod").onclick = guard(closePeriodModal);
    if ($("homeReopenPeriod")) $("homeReopenPeriod").onclick = guard(reopenCurrentPeriod);
    if ($("homeOnsiteBoth")) $("homeOnsiteBoth").onclick = guard(createOnsiteBoth);
    if ($("homeExportPeriod")) $("homeExportPeriod").onclick = guard(exportPeriodCsv);
    if ($("homeAddWh")) $("homeAddWh").onclick = () => openAddWarehouseModal(comp, curP);
    if ($("homeExportCompany")) $("homeExportCompany").onclick = guard(() => exportCompanyXlsx(comp, curP));
    if ($("importReference")) $("importReference").onclick = guard(() => importReferenceExcel(comp));

    document.querySelectorAll("[data-company]").forEach((btn) => {
      btn.onclick = () => { homeCompany = btn.dataset.company; renderHome(); };
    });
    document.querySelectorAll("[data-open-warehouse]").forEach((btn) => {
      btn.onclick = (e) => {
        if (e.target.closest("[data-wh-stats]")) return;
        const w = warehouses.find((x) => x.id === btn.dataset.openWarehouse);
        if (w) chooseRoundThenOpen(w);
      };
    });
    document.querySelectorAll("[data-wh-stats]").forEach((pill) => {
      pill.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        openWhStatsModal(pill.dataset.whStats);
      };
    });

    if (comp && list.length) {
      list.forEach((w) => fetchWhStats(w.id));
    }
  }

  function chooseRoundThenOpen(w) {
    const comp = companyById(w.company_id);
    const label = `${esc(comp?.name || "")} · ${esc(w.name)}`;
    modal("انتخاب نوبت شمارش", `<p class="hint" style="margin:0 0 8px">${label} — کدام شمارش را انجام می‌دهید؟</p><div class="round-pick-grid"><button type="button" class="round-pick-btn r1" data-pick-round="1"><span>شمارش اول</span><small>نوبت ۱</small></button><button type="button" class="round-pick-btn" data-pick-round="2"><span>شمارش دوم</span><small>نوبت ۲</small></button><button type="button" class="round-pick-btn" data-pick-round="3"><span>شمارش سوم</span><small>نوبت ۳</small></button></div>`);
    document.querySelectorAll("[data-pick-round]").forEach((btn) => {
      btn.onclick = guard(async () => {
        const r = Number(btn.dataset.pickRound) || 1;
        round = r;
        if ($("round")) $("round").value = String(round);
        closeModal();
        await openWarehouse(w, r);
      });
    });
  }

  const refCache = new Map();
  const refInflight = new Map();

  async function ensureRefItems(companyId, force = false) {
    if (!companyId) return [];
    const expectedCount = refCounts.get(companyId);
    if (!force && refCache.has(companyId)) {
      const cached = refCache.get(companyId);
      if (expectedCount === undefined || cached.length === expectedCount) {
        if (current && current.company_id === companyId) refItems = cached;
        return cached;
      }
    }
    const lsKey = "anbar2_ref_" + companyId;
    if (!force) {
      try {
        const raw = localStorage.getItem(lsKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && (expectedCount === undefined || parsed.length === expectedCount)) {
            refCache.set(companyId, parsed);
            if (current && current.company_id === companyId) refItems = parsed;
            return parsed;
          }
        }
      } catch {}
    }
    if (!force && refInflight.has(companyId)) return refInflight.get(companyId);
    const p = fetchAllRows("reference_items", "company_id", companyId, "name").then((rows) => {
      refCache.set(companyId, rows);
      try { localStorage.setItem(lsKey, JSON.stringify(rows)); } catch {}
      if (current && current.company_id === companyId) {
        refItems = rows;
        const menuBtn = $("pickRefMenu");
        if (menuBtn) {
          const sm = menuBtn.querySelector("small");
          if (sm) sm.textContent = `${fmt(rows.length)} قلم کالا`;
        }
      }
      return rows;
    }).finally(() => {
      refInflight.delete(companyId);
    });
    refInflight.set(companyId, p);
    return p;
  }

  let openRequestId = 0;
  async function openWarehouse(w, chosenRound = null) {
    const reqId = ++openRequestId;
    $("startup").hidden = true;
    modal("در حال بازکردن انبار…", `<p class="hint">در حال دریافت زنده فهرست کالاها و شمارش‌های «${esc(w.name)}»…</p>`);
    try {
      const [prods, ents] = await Promise.all([
        fetchAllRows("products", "warehouse_id", w.id, "source_row"),
        fetchAllRows("count_entries", "warehouse_id", w.id, "created_at")
      ]);
      if (reqId !== openRequestId) return;
      current = w;
      refItems = refCache.get(w.company_id) || [];
      products = prods;
      entries = ents;
      // Load reference catalog lazily in background so opening warehouses is instant
      ensureRefItems(w.company_id).catch(() => {});
      // merge queued offline entries
      const queued = await queueAll();
      if (reqId !== openRequestId) return;
      for (const q of queued) {
        if (q.type === "upsert_entry" && q.payload.warehouse_id === w.id) {
          const i = entries.findIndex((e) => e.id === q.payload.id);
          if (i >= 0) entries[i] = q.payload; else entries.push(q.payload);
        }
      }
      closeModal();
      showTab("count");
    } catch (err) {
      if (reqId !== openRequestId) return;
      closeModal();
      toast("خطا در بازکردن انبار: " + err.message);
    }
  }

  // --- Counting Logic ---
  function entriesFor(pid, r = round) {
    return entries.filter((e) => e.product_id === pid && Number(e.round) === Number(r));
  }
  function totalMilli(pid, r = round) {
    const list = entriesFor(pid, r);
    if (!list.length) return null;
    return list.reduce((s, e) => s + Number(e.qty_milli || 0), 0);
  }
  function discrepancyInfo(pid, r = round, addMilli = 0) {
    const p = products.find((x) => x.id === pid);
    if (!p) return null;
    const sysMilli = parseStockMilli(p.system_stock);
    if (sysMilli === null) return null;
    const base = totalMilli(pid, r);
    if (base === null && addMilli === 0) return { sysMilli, countedMilli: null, diffMilli: null, match: false, hasCount: false };
    const countedMilli = (base || 0) + addMilli;
    const diffMilli = countedMilli - sysMilli;
    return { sysMilli, countedMilli, diffMilli, match: diffMilli === 0, hasCount: true };
  }
  function updateStockMatchBox(pid) {
    const box = $("stockMatchBox");
    if (!box || !pid) return;
    const add = tryQty($("quantity")?.value);
    const info = discrepancyInfo(pid, round, add === null ? 0 : add);
    if (!info || !info.hasCount) { box.hidden = true; box.className = "match-box"; box.textContent = ""; return; }
    box.hidden = false;
    if (info.match) {
      box.className = "match-box ok";
      box.textContent = "✓ فاقد مغایرت (مطابق موجودی سیستم: " + fmt(info.sysMilli / 1000) + ")";
    } else {
      const lbl = info.diffMilli > 0 ? "اضافه +" : "کسری -";
      box.className = "match-box diff";
      box.textContent = "مغایرت: " + lbl + fmt(Math.abs(info.diffMilli) / 1000) + " · جمع شمارش: " + fmt(info.countedMilli / 1000) + " از " + fmt(info.sysMilli / 1000);
    }
  }

  function renderCount() {
    if (!current) return;
    const needsRaw = products.length === 0 && !current.is_onsite;
    $("emptyCatalog").hidden = !needsRaw;
    $("countTools").hidden = needsRaw;
    $("productCount").textContent = fmt(products.length);
    const localCount = entries.filter((e) => Number(e.round) === round && e.device_id === deviceId).length;
    $("localCount").textContent = fmt(localCount);
    $("pendingCount").textContent = fmt(pendingCount);
    $("round").value = String(round);
    const mode = $("searchMode").value;
    $("search").placeholder = mode === "tag" ? "شماره تگ…" : mode === "code" ? "کد کالا…" : "نام کالا…";
    renderSearch();
    renderRecent();
  }

  function searchProducts(q, mode) {
    const nq = norm(q);
    const iq = ident(q);
    if (!nq) return [];
    if (mode === "tag") {
      const exact = products.filter((p) => ident(p.tag) === iq);
      return exact.length ? exact : products.filter((p) => ident(p.tag).includes(iq));
    }
    if (mode === "code") return products.filter((p) => ident(p.code).includes(iq));
    return products.filter((p) => norm(p.name).includes(nq) || ident(p.code).includes(iq) || ident(p.tag).includes(iq));
  }


  function openAllProductsModal() {
    if (!current) return;
    if (!products.length) {
      toast("هنوز کالایی در این انبار ثبت نشده است.");
      return;
    }
    const sorted = products.slice().sort((a, b) => {
      const ta = Number(en(String(a.tag || "")).trim()), tb = Number(en(String(b.tag || "")).trim());
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return String(a.name || "").localeCompare(String(b.name || ""), "fa");
    });
    modal(`لیست کالاهای ${esc(current.name)} (${fmt(sorted.length)} قلم)`, `
      <input id="allProdFilter" type="search" placeholder="فیلتر سریع نام، کد یا تگ…" style="margin-bottom:8px">
      <div id="allProdList" class="row-list" style="max-height:58vh;overflow:auto"></div>
    `);
    const renderList = () => {
      const q = norm($("allProdFilter").value);
      const iq = ident($("allProdFilter").value);
      const list = !q ? sorted : sorted.filter((p) => norm(p.name).includes(q) || ident(p.code).includes(iq) || ident(p.tag).includes(iq));
      $("allProdList").innerHTML = list.slice(0, 250).map((p) => {
        const tot = totalMilli(p.id, round);
        const info = discrepancyInfo(p.id, round, 0);
        const badgeCls = info?.match ? "match" : tot === null ? "uncounted" : "";
        const badgeTxt = info?.match
          ? "✓ فاقد مغایرت · " + fmt((tot || 0) / 1000)
          : tot === null
          ? "شمارش نشده"
          : "جمع نوبت " + fmt(round) + ": " + fmt(tot / 1000);
        return `<button type="button" class="product stats-prod-row" data-pick-all="${esc(p.id)}"><div class="stats-prod-body"><div class="stats-prod-meta"><span>تگ: <code>${esc(p.tag || "—")}</code></span><span>کد: <code>${esc(p.code || "—")}</code></span>${p.system_stock !== "" ? `<span>سیستم: <code>${esc(p.system_stock)}</code></span>` : ""}</div><h3 class="stats-prod-name">${esc(p.name)}</h3><span class="count-badge ${badgeCls}">${badgeTxt}</span></div><span class="arrow stats-prod-arrow" aria-hidden="true">${uiIcon("arrow")}</span></button>`;
      }).join("") || '<p class="empty">کالایی با این فیلتر پیدا نشد.</p>';
      if (list.length > 250) $("allProdList").insertAdjacentHTML("beforeend", `<p class="hint">نمایش ۲۵۰ قلم اول از ${fmt(list.length)}؛ برای بقیه فیلتر کنید.</p>`);
      $("allProdList").querySelectorAll("[data-pick-all]").forEach((btn) => {
        btn.onclick = () => countModal(btn.dataset.pickAll);
      });
    };
    $("allProdFilter").oninput = renderList;
    renderList();
  }

  function renderSearch() {
    const q = $("search").value.trim();
    if (!q) {
      $("results").innerHTML = '<p class="empty">شماره تگ، کد یا نام کالا را جست‌وجو کنید.</p>';
      return;
    }
    const found = searchProducts(q, $("searchMode").value);
    $("results").innerHTML = found.slice(0, 40).map((p) => {
      const tot = totalMilli(p.id, round);
      const info = discrepancyInfo(p.id, round, 0);
      const badgeCls = info?.match ? "match" : tot === null ? "uncounted" : "";
      const badgeTxt = info?.match
        ? "✓ فاقد مغایرت · " + fmt((tot || 0) / 1000)
        : tot === null
        ? "شمارش نشده"
        : "جمع: " + fmt(tot / 1000) + (info ? " · سیستم: " + fmt(info.sysMilli / 1000) : "");
      return `<button type="button" class="product" data-pick="${esc(p.id)}"><div><h3>${esc(p.name)}</h3><div class="meta"><span>تگ: <code>${esc(p.tag || "—")}</code></span><span>کد: <code>${esc(p.code || "—")}</code></span>${p.system_stock !== "" ? `<span>موجودی: <code>${esc(p.system_stock)}</code></span>` : ""}</div><span class="count-badge ${badgeCls}">${badgeTxt}</span></div><span class="arrow" aria-hidden="true">${uiIcon("arrow")}</span></button>`;
    }).join("") || '<p class="empty">کالایی پیدا نشد.</p>';
    if (found.length > 40) $("results").insertAdjacentHTML("beforeend", '<p class="hint">۴۰ نتیجه اول؛ عبارت دقیق‌تری وارد کنید.</p>');
    document.querySelectorAll("[data-pick]").forEach((btn) => {
      btn.onclick = () => countModal(btn.dataset.pick);
    });
  }

  function renderRecent() {
    const seen = new Set();
    const rec = [];
    const sorted = entries.filter((e) => Number(e.round) === round).slice().sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
    for (const e of sorted) {
      if (seen.has(e.product_id)) continue;
      const p = products.find((x) => x.id === e.product_id);
      if (!p) continue;
      seen.add(e.product_id);
      rec.push({ p, e, tot: totalMilli(p.id, round) || 0 });
      if (rec.length >= 3) break;
    }
    $("recent").innerHTML = rec.map(({ p, e, tot }) => `
      <button type="button" class="recent-card" data-recent="${esc(p.id)}">
        <strong>${esc(p.name)}</strong>
        <small>تگ: ${esc(p.tag || "—")} · جمع: ${fmt(tot / 1000)}</small>
        <small class="hint">${esc(e.operator)} · ${fmtTime(e.updated_at || e.created_at)}</small>
      </button>
    `).join("") || '<p class="hint">هنوز کالایی در این نوبت شمارش نشده است.</p>';
    $("recentInfo").textContent = rec.length ? "به‌صورت زنده از همه شمارشگرها به‌روزرسانی می‌شود." : "";
    document.querySelectorAll("[data-recent]").forEach((btn) => {
      btn.onclick = () => countModal(btn.dataset.recent);
    });
  }

  // --- Count Modal (exact AnbarShomar 1 features + built-in calculator!) ---
  function renderModalEntries(pid) {
    const list = entriesFor(pid, round).slice().sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
    const tot = totalMilli(pid, round);
    if ($("tagSharedTotal")) {
      $("tagSharedTotal").innerHTML = `<div class="shared-total"><span>جمع کل این تگ (همه شمارشگرها · نوبت ${fmt(round)}):</span> <b>${tot === null ? "۰" : fmt(tot / 1000)}</b></div>`;
    }
    if (!$("entryList")) return;
    if (!list.length) {
      $("entryList").innerHTML = '<p class="hint">هنوز شمارشی در این نوبت ثبت نشده است.</p>';
      return;
    }
    $("entryList").innerHTML = list.map((e) => {
      const canEdit = !isCurrentClosed() && (canManage() || e.operator === profile.name);
      return `<div class="entry"><div class="row"><strong>${fmt(e.qty_milli / 1000)}</strong><span>${esc(e.operator)} · ${fmtTime(e.updated_at || e.created_at)}${e.revision > 1 ? ` · ویرایش ${fmt(e.revision - 1)}` : ""}</span></div>${canEdit ? `<div class="entry-actions"><button type="button" class="plain" data-edit-id="${esc(e.id)}">اصلاح</button><button type="button" class="plain" data-move-id="${esc(e.id)}">🔄 تغییر کالا</button><button type="button" class="plain danger" data-del-id="${esc(e.id)}">حذف</button></div>` : ""}<div id="edit-${esc(e.id)}"></div></div>`;
    }).join("");

    $("entryList").querySelectorAll("[data-edit-id]").forEach((b) => {
      b.onclick = () => openInlineEdit(b.dataset.editId);
    });
    $("entryList").querySelectorAll("[data-move-id]").forEach((b) => {
      b.onclick = () => reassignEntryModal(b.dataset.moveId);
    });
    $("entryList").querySelectorAll("[data-del-id]").forEach((b) => {
      b.onclick = guard(async () => {
        const eid = b.dataset.delId;
        if (!confirm("این ثبت شمارش حذف شود؟")) return;
        const { error } = await sb.from("count_entries").delete().eq("id", eid);
        if (error) throw error;
        await queueDel(eid).catch(() => {});
        await refreshPending().catch(() => {});
        entries = entries.filter((x) => x.id !== eid);
        renderCount();
        renderModalEntries(pid);
        updateStockMatchBox(pid);
        toast("حذف شد.", "ok");
      });
    });
  }

  function openInlineEdit(eid) {
    const e = entries.find((x) => x.id === eid);
    if (!e) return;
    const box = $("edit-" + eid);
    if (!box) return;
    box.innerHTML = `<label>تعداد اصلاح‌شده<input id="value-${eid}" inputmode="decimal" value="${e.qty_milli / 1000}"></label><div style="display:flex;gap:8px;margin-top:6px"><button type="button" id="correct-${eid}" class="primary" style="flex:1">ذخیرهٔ اصلاح</button><button type="button" id="reassign-${eid}" style="flex:1">🔄 تغییر کالا</button></div>`;
    $("correct-" + eid).onclick = guard(async () => {
      const m = qtyMilliFromInput($("value-" + eid).value);
      const now = new Date().toISOString();
      const ch = Array.isArray(e.changes) ? e.changes.slice() : [];
      ch.push({ by: profile.name, at: now, action: "edit", from: e.qty_milli, to: m });
      const { error } = await sb.from("count_entries").update({ qty_milli: m, revision: (e.revision || 1) + 1, changes: ch, updated_at: now }).eq("id", e.id);
      if (error) throw error;
      e.qty_milli = m; e.revision = (e.revision || 1) + 1; e.changes = ch; e.updated_at = now;
      renderCount();
      renderModalEntries(e.product_id);
      updateStockMatchBox(e.product_id);
      toast("اصلاح ثبت شد.", "ok");
    });
    if ($("reassign-" + eid)) $("reassign-" + eid).onclick = () => reassignEntryModal(eid);
  }

  function countModal(pid) {
    if (!current) return;
    const p = products.find((x) => x.id === pid);
    if (!p) return;
    selectedProductId = pid;
    const tot = totalMilli(pid, round);
    const closed = isCurrentClosed();

    modal("ثبت شمارش", `
      <h3 style="margin:0 0 6px;font-size:16px;line-height:1.5">${esc(p.name)}</h3>
      <div class="meta" style="margin-bottom:8px">
        <span>کد: <code>${esc(p.code || "—")}</code></span>
        <span>تگ: <code>${esc(p.tag || "—")}</code></span>
        ${p.system_stock !== "" ? `<span>سیستم: <b>${esc(p.system_stock)}</b></span>` : ""}
        <span>جمع نوبت ${fmt(round)}: <b id="modalRoundSum">${tot === null ? "۰" : fmt(tot / 1000)}</b></span>
      </div>
      <div id="stockMatchBox" class="match-box" hidden></div>
      ${closed ? `<p class="error">این دوره بسته است و امکان ثبت شمارش جدید وجود ندارد.</p>` : `
        <label style="margin-top:4px">تعداد جدید برای افزودن به جمع<input id="quantity" class="quantity" inputmode="decimal" autocomplete="off"></label>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button id="saveCount" type="button" class="primary" style="flex:2;min-height:48px">ثبت شمارش</button>
          <button id="calcToggle" type="button" class="secondary" style="flex:1;min-height:48px">ماشین‌حساب</button>
        </div>
        <div id="calculator" class="calc-wrap" hidden style="margin-top:8px">
          <div class="calc-display">
            <div class="calc-screen" id="calcScreen" dir="ltr">0</div>
            <div class="calc-preview" id="calcPreview" dir="ltr">= 0</div>
          </div>
          <div class="calc">${["(",")","←","C","7","8","9","÷","4","5","6","×","1","2","3","-","0",".","=","+"].map((x) => `<button type="button" data-calc="${x}" class="${["÷","×","-","+"].includes(x) ? "calc-op" : x === "=" ? "calc-eq" : x === "C" ? "calc-clr" : ""}">${x}</button>`).join("")}</div>
          <button id="useCalc" type="button" class="secondary wide" style="margin-top:8px">انتقال به تعداد</button>
        </div>
      `}
      <section class="tag-history" style="margin-top:12px">
        <div class="row"><h2>سوابق شمارش همین تگ</h2><button id="refreshTagHistory" class="plain" type="button">↻ تازه‌سازی</button></div>
        <div id="tagSharedTotal"></div>
        <div id="entryList"></div>
      </section>
      ${canManage() && p.is_reference && !closed ? `<button type="button" id="deleteRefProduct" class="danger wide" style="margin-top:8px">🗑 حذف این کالا از لیست انبار</button>` : ""}
    `);

    if ($("saveCount")) $("saveCount").onclick = guard(() => saveCount(p));
    if ($("quantity")) {
      $("quantity").oninput = () => updateStockMatchBox(pid);
      $("quantity").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); saveCount(p).catch((er) => toast(er.message)); } };
      setTimeout(() => { try { $("quantity")?.focus({ preventScroll: true }); } catch {} }, 60);
    }
    if ($("calcToggle")) {
      const calcEl = $("calculator");
      const sc = $("calcScreen");
      const pv = $("calcPreview");
      let calcExpr = "0";
      let calcHasError = false;
      const syncCalcUI = () => {
        sc.textContent = calcExpr || "0";
        if (calcHasError) return;
        const pRes = calcPreviewValue(calcExpr);
        if (!pRes.ok) {
          pv.textContent = pRes.error;
          pv.classList.add("is-error");
        } else {
          pv.classList.remove("is-error");
          pv.textContent = pRes.value === null ? "" : "= " + String(pRes.value);
        }
      };
      const showCalcError = (msg) => {
        calcHasError = true;
        pv.textContent = msg;
        pv.classList.add("is-error");
      };
      const clearCalcError = () => {
        if (calcHasError) {
          calcHasError = false;
          calcExpr = "0";
          pv.classList.remove("is-error");
        }
      };
      $("calcToggle").onclick = () => {
        calcEl.hidden = !calcEl.hidden;
        if (!calcEl.hidden) syncCalcUI();
      };
      calcEl.addEventListener("dblclick", (e) => { e.preventDefault(); });
      calcEl.querySelectorAll("[data-calc]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const k = btn.dataset.calc;
          if (k === "C") {
            calcExpr = "0";
            calcHasError = false;
            pv.classList.remove("is-error");
            syncCalcUI();
            return;
          }
          if (k === "←") {
            if (calcHasError) {
              calcExpr = "0";
              calcHasError = false;
              pv.classList.remove("is-error");
            } else {
              calcExpr = calcExpr.length > 1 ? calcExpr.slice(0, -1) : "0";
            }
            syncCalcUI();
            return;
          }
          if (k === "=") {
            try {
              const val = arithmetic(calcExpr);
              calcExpr = String(val);
              calcHasError = false;
              pv.classList.remove("is-error");
              syncCalcUI();
            } catch (er) {
              showCalcError(er?.message || "عبارت نامعتبر است.");
            }
            return;
          }
          clearCalcError();
          const ch = en(k);
          const isOp = ["+", "-", "×", "÷"].includes(ch);
          if (ch === ".") {
            const lastNum = calcExpr.split(/[+\-×÷()]/).pop() || "";
            if (lastNum.includes(".")) return;
            calcExpr = (!lastNum && (calcExpr === "0" || /[+\-×÷(]$/.test(calcExpr)))
              ? (calcExpr === "0" ? "0." : calcExpr + "0.")
              : calcExpr + ".";
          } else if (isOp) {
            if (/[+\-×÷]$/.test(calcExpr)) calcExpr = calcExpr.slice(0, -1) + ch;
            else calcExpr += ch;
          } else if (ch === "(") {
            calcExpr = calcExpr === "0" ? "(" : calcExpr + "(";
          } else if (ch === ")") {
            calcExpr = calcExpr === "0" ? ")" : calcExpr + ")";
          } else {
            calcExpr = calcExpr === "0" ? ch : calcExpr + ch;
          }
          syncCalcUI();
        });
      });
      $("useCalc").onclick = guard(() => {
        try {
          const val = arithmetic(calcExpr);
          $("quantity").value = String(val);
          calcEl.hidden = true;
          calcHasError = false;
          pv.classList.remove("is-error");
          updateStockMatchBox(pid);
        } catch (er) {
          showCalcError(er?.message || "عبارت نامعتبر است.");
          throw er;
        }
      });
    }
    if ($("refreshTagHistory")) {
      $("refreshTagHistory").onclick = guard(async () => {
        entries = await fetchAllRows("count_entries", "warehouse_id", current.id, "created_at");
        renderCount();
        renderModalEntries(pid);
        updateStockMatchBox(pid);
        toast("به‌روزرسانی شد.", "ok");
      });
    }
    if ($("deleteRefProduct")) {
      $("deleteRefProduct").onclick = guard(async () => {
        if (!canManage()) return toast("فقط مدیر مجاز به حذف کالا است.");
        if (!confirm("این کالای مرجع و شمارش‌های آن از انبار حذف شود؟")) return;
        const { error } = await sb.from("products").delete().eq("id", p.id);
        if (error) throw error;
        products = products.filter((x) => x.id !== p.id);
        entries = entries.filter((x) => x.product_id !== p.id);
        current.product_count = products.length;
        const countedSet = new Set(entries.map((e) => e.product_id));
        const total = products.length;
        const counted = products.filter((x) => countedSet.has(x.id)).length;
        const prevStats = statsCache.get(current.id) || {};
        statsCache.set(current.id, {
          ...prevStats,
          total,
          counted,
          remaining: Math.max(0, total - counted),
          percent: total ? Math.round((counted / total) * 100) : 0
        });
        await sb.from("warehouses").update({ product_count: products.length }).eq("id", current.id);
        closeModal();
        renderCount();
        toast("کالا حذف شد.", "ok");
      });
    }
    renderModalEntries(pid);
    updateStockMatchBox(pid);
  }

  async function saveCount(p) {
    if (busy) return toast("در حال ذخیره ثبت قبلی…");
    const m = qtyMilliFromInput($("quantity").value);
    busy = true;
    $("saveCount").disabled = true;
    const now = new Date().toISOString();
    const payload = {
      id: uid(),
      warehouse_id: current.id,
      company_id: current.company_id,
      product_id: p.id,
      round,
      qty_milli: m,
      operator: profile.name,
      device_id: deviceId,
      revision: 1,
      changes: [{ by: profile.name, at: now, action: "create", qty_milli: m }],
      created_at: now,
      updated_at: now
    };
    try {
      entries.push(payload);
      $("quantity").value = "";
      $("quantity").blur();
      const newSum = totalMilli(p.id, round);
      if ($("modalRoundSum")) $("modalRoundSum").textContent = newSum === null ? "۰" : fmt(newSum / 1000);
      renderCount();
      renderModalEntries(p.id);
      updateStockMatchBox(p.id);

      if (navigator.onLine) {
        const { error } = await sb.from("count_entries").upsert(payload, { onConflict: "id" });
        if (error) {
          await queuePut({ id: payload.id, type: "upsert_entry", payload });
          await refreshPending();
          toast("روی گوشی ذخیره شد؛ پس از اتصال ارسال می‌شود.", "ok");
        } else {
          toast("ثبت زنده انجام شد.", "ok");
        }
      } else {
        await queuePut({ id: payload.id, type: "upsert_entry", payload });
        await refreshPending();
        toast("آفلاین روی گوشی ذخیره شد.", "ok");
      }
      // Fast tag-by-tag flow: close modal, clear search, refresh list, softly focus search
      closeModal();
      if ($("search")) $("search").value = "";
      renderCount();
      setTimeout(() => {
        try {
          const sEl = $("search");
          if (sEl && !$("modal").open && !$("modal").classList.contains("open")) {
            sEl.focus({ preventScroll: true });
          }
        } catch {}
      }, 80);
    } finally {
      busy = false;
      if ($("saveCount")) $("saveCount").disabled = false;
    }
  }

  function reassignEntryModal(eid) {
    const e = entries.find((x) => x.id === eid);
    if (!e) return;
    modal("تغییر کالای ثبت‌شده (انتقال شمارش)", `
      <p class="hint">مقدار <b>${fmt(e.qty_milli / 1000)}</b> به کدام کالا منتقل شود؟</p>
      <input id="moveSearch" type="search" placeholder="جستجوی تگ، کد یا نام کالای مقصد…">
      <div id="moveResults" class="row-list" style="margin-top:10px;max-height:48vh;overflow:auto"></div>
    `);
    const render = () => {
      const q = $("moveSearch").value.trim();
      const list = q ? searchProducts(q, "name") : products.slice(0, 30);
      $("moveResults").innerHTML = list.filter((p) => p.id !== e.product_id).slice(0, 40).map((p) => `
        <button type="button" class="product" data-dest="${esc(p.id)}">
          <div><h3>${esc(p.name)}</h3><div class="meta"><span>تگ: <code>${esc(p.tag || "—")}</code></span><span>کد: <code>${esc(p.code || "—")}</code></span></div></div>
          <span class="arrow">${uiIcon("arrow")}</span>
        </button>
      `).join("") || '<p class="empty">کالایی پیدا نشد.</p>';
      $("moveResults").querySelectorAll("[data-dest]").forEach((btn) => {
        btn.onclick = guard(async () => {
          const destId = btn.dataset.dest;
          const now = new Date().toISOString();
          const ch = Array.isArray(e.changes) ? e.changes.slice() : [];
          ch.push({ by: profile.name, at: now, action: "reassign", from_product: e.product_id, to_product: destId });
          const { error } = await sb.from("count_entries").update({ product_id: destId, revision: (e.revision || 1) + 1, changes: ch, updated_at: now }).eq("id", e.id);
          if (error) throw error;
          e.product_id = destId; e.revision = (e.revision || 1) + 1; e.changes = ch; e.updated_at = now;
          renderCount();
          countModal(destId);
          toast("شمارش منتقل شد.", "ok");
        });
      });
    };
    $("moveSearch").oninput = render;
    render();
  }

  // --- Reference / Manual Add ---
  function additionMenu() {
    if (!current) return;
    modal("افزودن کالا", `
      <div class="round-pick-grid">
        <button type="button" class="round-pick-btn r1" id="pickRefMenu"><span>انتخاب از فهرست مرجع شرکت</span><small>${fmt(refItems.length || refCounts.get(current.company_id) || 0)} قلم کالا</small></button>
        <button type="button" class="round-pick-btn" id="pickManualMenu"><span>ثبت کالای دستی خارج از فایل</span><small>نام، کد و تگ اختیاری</small></button>
      </div>
    `);
    $("pickRefMenu").onclick = openReferenceList;
    $("pickManualMenu").onclick = openManualAddModal;
  }

  function openReferenceList() {
    modal("افزودن از فهرست مرجع شرکت", `
      <input id="refSearch" type="search" placeholder="جستجوی نام یا کد کالا…">
      <div id="refResults" class="row-list" style="margin-top:10px;max-height:50vh;overflow:auto"></div>
    `);
    if (current && (!refItems.length || refItems.length !== (refCounts.get(current.company_id) ?? refItems.length))) {
      $("refResults").innerHTML = '<p class="hint">در حال دریافت فهرست مرجع شرکت…</p>';
      ensureRefItems(current.company_id).then(() => { if ($("refSearch")) $("refSearch").dispatchEvent(new Event("input")); }).catch((e) => { if ($("refResults")) $("refResults").innerHTML = `<p class="error">خطا در دریافت مرجع: ${esc(e.message)}</p>`; });
    }
    const render = () => {
      const q = norm($("refSearch").value);
      const list = refItems.filter((r) => !q || norm(r.name).includes(q) || ident(r.code).includes(ident(q))).slice(0, 50);
      $("refResults").innerHTML = list.map((r) => `
        <button type="button" class="product" data-ref="${esc(r.id)}">
          <div><h3>${esc(r.name)}</h3><div class="meta"><span>کد: <code>${esc(r.code)}</code></span>${r.tag ? `<span>تگ: <code>${esc(r.tag)}</code></span>` : ""}</div></div>
          <span class="arrow">${uiIcon("arrow")}</span>
        </button>
      `).join("") || '<p class="empty">کالایی در فهرست مرجع پیدا نشد.</p>';
      $("refResults").querySelectorAll("[data-ref]").forEach((btn) => {
        btn.onclick = () => {
          const item = refItems.find((x) => x.id === btn.dataset.ref);
          if (item) promptRefTag(item);
        };
      });
    };
    $("refSearch").oninput = render;
    render();
  }

  function promptRefTag(item) {
    modal("تگ کالا (اختیاری)", `
      <p><b>${esc(item.name)}</b> (کد: <code>${esc(item.code)}</code>)</p>
      <label>شماره تگ (اختیاری)<input id="refAddTag" maxlength="100" dir="ltr" value="${esc(item.tag || "")}" placeholder="مثلاً: 00125"></label>
      <button type="button" id="confirmRefAdd" class="primary wide">افزودن به انبار و شروع شمارش</button>
    `);
    setTimeout(() => { try { $("refAddTag")?.focus({ preventScroll: true }); } catch {} }, 60);
    $("confirmRefAdd").onclick = guard(async () => {
      const tag = $("refAddTag").value.trim();
      if (tag && products.some((p) => p.tag && ident(p.tag) === ident(tag))) throw Error(`تگ ${tag} قبلاً در این انبار ثبت شده است.`);
      const key = `ref_${ident(item.code)}_${tag ? ident(tag) : Date.now()}`;
      const { data, error } = await sb.from("products").insert({
        warehouse_id: current.id,
        company_id: current.company_id,
        product_key: key,
        name: item.name,
        code: item.code,
        tag,
        system_stock: "",
        source_row: products.length + 1,
        is_reference: true
      }).select().single();
      if (error) throw error;
      products.push(data);
      await sb.from("warehouses").update({ product_count: products.length }).eq("id", current.id);
      current.product_count = products.length;
      renderCount();
      countModal(data.id);
      toast("کالا از مرجع اضافه شد.", "ok");
    });
  }

  function openManualAddModal() {
    modal("افزودن کالای خارج از فایل", `
      <label>نام کالا<input id="manualName" maxlength="500"></label>
      <label>کد (اختیاری)<input id="manualCode" maxlength="100" dir="ltr"></label>
      <label>تگ (اختیاری)<input id="manualTag" maxlength="100" dir="ltr"></label>
      <button id="saveManual" type="button" class="primary wide">افزودن و شمارش</button>
    `);
    $("saveManual").onclick = guard(async () => {
      const name = $("manualName").value.trim();
      const code = $("manualCode").value.trim();
      const tag = $("manualTag").value.trim();
      if (!name) throw Error("نام کالا را وارد کنید.");
      if (tag && products.some((p) => p.tag && ident(p.tag) === ident(tag))) throw Error(`تگ ${tag} قبلاً در این انبار ثبت شده است.`);
      const key = tag ? `t:${ident(tag)}` : code ? `c:${ident(code)}` : `n:${norm(name)}_${Date.now()}`;
      const { data, error } = await sb.from("products").insert({
        warehouse_id: current.id,
        company_id: current.company_id,
        product_key: key,
        name,
        code,
        tag,
        system_stock: "",
        source_row: products.length + 1,
        is_reference: true
      }).select().single();
      if (error) throw error;
      products.push(data);
      await sb.from("warehouses").update({ product_count: products.length }).eq("id", current.id);
      current.product_count = products.length;
      renderCount();
      countModal(data.id);
      toast("کالا اضافه شد.", "ok");
    });
  }

  // --- Files & Excel Import/Export with Column Mapping Preview ---
  function renderFiles() {
    if (!current) return;
    $("rawStatus").textContent = current.file_name ? `فایل: ${current.file_name} (${fmt(products.length)} قلم کالا)` : "هنوز فایل خامی برای این انبار بارگذاری نشده است.";
    $("rawImportControls").hidden = !canManage();
    $("resetRawBtn").hidden = !(canManage() && products.length > 0);
    if ($("stockPanel")) {
      $("stockPanel").hidden = !(canManage() && products.length > 0);
      const withStock = products.filter((p) => p.system_stock !== "" && p.system_stock !== null && p.system_stock !== undefined).length;
      if ($("stockStatus")) {
        $("stockStatus").textContent = withStock > 0
          ? `موجودی سیستم برای ${fmt(withStock)} از ${fmt(products.length)} قلم ثبت شده است. با بارگذاری فایل مرور تعدادی جدید، فقط ماندهٔ کالاهای همین انبار به‌روز می‌شود.`
          : "فقط موجودی کالاهایی که در لیست انبارگردانی همین انبار هستند به‌روز می‌شود؛ ردیف‌های اضافی نادیده گرفته شده و هیچ تگ یا شمارشی تغییر نمی‌کند.";
      }
    }
    $("startCounting").hidden = products.length === 0 && !current.is_onsite;
  }

  function detectCol(headers, pats) {
    for (let i = 0; i < headers.length; i++) {
      const h = norm(headers[i]);
      if (pats.some((p) => h.includes(p))) return i + 1;
    }
    return 0;
  }

  async function stageExcelImport(file, target) {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array", raw: false, codepage: 65001 });
    const sheets = wb.SheetNames.map((n, i) => ({ id: i, name: n }));
    stagedImport = { wb, sheets, fileName: file.name, target, sheetId: 0, headerRow: 1 };
    showMappingModal();
  }

  function showMappingModal() {
    const s = stagedImport;
    const sheetName = s.sheets[s.sheetId].name;
    const rows = XLSX.utils.sheet_to_json(s.wb.Sheets[sheetName], { header: 1, raw: false, defval: "" });
    const hIdx = Math.max(0, Math.min(rows.length - 1, s.headerRow - 1));
    const headings = (rows[hIdx] || []).map((x) => String(x ?? "").trim());
    const map = {
      name: detectCol(headings, ["نام کالا", "شرح کالا", "نام", "name", "description"]),
      code: detectCol(headings, ["کد کالا", "کد", "code", "sku"]),
      tag: detectCol(headings, ["شماره تگ", "تگ", "tag"]),
      stock: detectCol(headings, ["مانده (اصلی)", "مانده اصلی", "موجودی سیستم", "موجودی", "مانده", "stock", "balance", "qty"])
    };
    const preview = rows.slice(hIdx, hIdx + 6);
    const fields = [["name", "نام کالا"], ["code", "کد کالا"], ["tag", "شماره تگ"], ...(s.target === "reference" ? [] : [["stock", "موجودی سیستم"]])];

    modal(s.target === "reference" ? "ستون‌های فایل مرجع" : "تأیید ستون‌های اکسل", `
      <p class="hint">صفرهای ابتدای کد و تگ حفظ می‌شوند.</p>
      <label>برگه<select id="mapSheet">${s.sheets.map((w) => `<option value="${w.id}" ${s.sheetId === w.id ? "selected" : ""}>${esc(w.name)}</option>`).join("")}</select></label>
      <label>ردیف عنوان<input id="headerRow" type="number" min="1" max="100" value="${s.headerRow}"></label>
      <div class="mapping">${fields.map(([k, lbl]) => `<label>${lbl}<select id="map-${k}"><option value="">انتخاب نشده</option>${headings.map((h, i) => `<option value="${i + 1}" ${map[k] === i + 1 ? "selected" : ""}>${i + 1}: ${esc(h || "بدون عنوان")}</option>`).join("")}</select></label>`).join("")}</div>
      <div class="preview"><table>${preview.map((r) => "<tr>" + r.slice(0, 8).map((x) => "<td>" + esc(x) + "</td>").join("") + "</tr>").join("")}</table></div>
      <button id="confirmImport" type="button" class="primary wide">تأیید و ورود کالاها</button>
    `);

    $("mapSheet").onchange = () => { s.sheetId = Number($("mapSheet").value); s.headerRow = 1; showMappingModal(); };
    $("headerRow").onchange = () => { s.headerRow = Math.max(1, Number($("headerRow").value) || 1); showMappingModal(); };
    $("confirmImport").onclick = guard(() => commitImport(rows, hIdx));
  }

  async function commitImport(rows, hIdx) {
    const s = stagedImport;
    const nameCol = Number($("map-name").value) - 1;
    const codeCol = Number($("map-code").value) - 1;
    const tagCol = Number($("map-tag").value) - 1;
    const stockCol = s.target === "reference" ? -1 : Number($("map-stock").value) - 1;
    if (nameCol < 0) throw Error("ستون «نام کالا» الزامی است.");
    if (s.target === "reference" && codeCol < 0) throw Error("ستون «کد کالا» برای فایل مرجع الزامی است.");

    $("confirmImport").disabled = true;
    const items = [];
    for (let r = hIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const name = cleanText(row[nameCol]);
      const code = codeCol >= 0 ? cleanText(row[codeCol]) : "";
      const tag = tagCol >= 0 ? cleanText(row[tagCol]) : "";
      const stock = stockCol >= 0 ? cleanText(row[stockCol]) : "";
      if (!name && !code) continue;
      if (s.target === "reference") {
        const refCode = en(cleanText(code));
        items.push({ company_id: s.companyId, code: refCode || name, name: name || refCode, tag, updated_at: new Date().toISOString() });
      } else {
        items.push({
          warehouse_id: current.id,
          company_id: current.company_id,
          product_key: `${code || name}__${tag || r}`,
          name: name || code,
          code,
          tag,
          system_stock: stock,
          source_row: r,
          is_reference: false
        });
      }
    }
    if (!items.length) throw Error("هیچ ردیف معتبری در فایل پیدا نشد.");

    toast(`در حال ذخیره ${fmt(items.length)} ردیف…`);
    const chunk = 200;
    for (let i = 0; i < items.length; i += chunk) {
      const slice = items.slice(i, i + chunk);
      const { error } = s.target === "reference"
        ? await sb.from("reference_items").upsert(slice, { onConflict: "company_id,code" })
        : await sb.from("products").upsert(slice, { onConflict: "warehouse_id,product_key" });
      if (error) throw error;
    }

    if (s.target === "reference") {
      refCache.delete(s.companyId);
      try { localStorage.removeItem("anbar2_ref_" + s.companyId); } catch {}
      await refreshBootstrap();
      closeModal();
      renderHome();
      toast(`${fmt(items.length)} کالای مرجع ذخیره شد.`, "ok");
    } else {
      const { count } = await sb.from("products").select("id", { count: "exact", head: true }).eq("warehouse_id", current.id);
      await sb.from("warehouses").update({ file_name: s.fileName, product_count: count || items.length }).eq("id", current.id);
      current.file_name = s.fileName;
      current.product_count = count || items.length;
      products = await fetchAllRows("products", "warehouse_id", current.id, "source_row");
      closeModal();
      renderFiles();
      renderWarehouseHeader();
      toast(`${fmt(items.length)} قلم کالا بارگذاری شد.`, "ok");
    }
    stagedImport = null;
  }


  function detectExactCol(headers, exactPats, fallbackPats) {
    for (let i = 0; i < headers.length; i++) {
      const h = norm(headers[i]);
      if (exactPats.some((p) => h === p)) return i + 1;
    }
    return detectCol(headers, fallbackPats);
  }

  function cleanStockStr(v) {
    const s = en(cleanText(v)).replace(/٫/g, ".").replace(/[٬,\s]/g, "").trim();
    if (!s) return "";
    const n = Number(s);
    if (!Number.isFinite(n)) return "";
    return String(Math.round(n * 1000) / 1000);
  }

  async function stageStockMerge(file) {
    if (!current || !products.length) throw Error("ابتدا لیست انبارگردانی این انبار را وارد کنید.");
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array", raw: false, codepage: 65001 });
    const sheets = wb.SheetNames.map((n, i) => ({ id: i, name: n }));
    stagedImport = { wb, sheets, fileName: file.name, target: "stock", sheetId: 0, headerRow: 1 };
    showStockMappingModal();
  }

  function showStockMappingModal() {
    const s = stagedImport;
    const sheetName = s.sheets[s.sheetId].name;
    const rows = XLSX.utils.sheet_to_json(s.wb.Sheets[sheetName], { header: 1, raw: false, defval: "" });
    const hIdx = Math.max(0, Math.min(rows.length - 1, s.headerRow - 1));
    const headings = (rows[hIdx] || []).map((x) => cleanText(x));
    const codeColDef = detectExactCol(headings, ["کد کالا", "کد", "code"], ["کد کالا", "کد", "code", "sku"]);
    const stockColDef = detectExactCol(headings, ["مانده (اصلی)", "مانده اصلی", "موجودی سیستم", "مانده", "موجودی"], ["مانده (اصلی)", "مانده اصلی", "موجودی سیستم", "مانده", "موجودی", "balance", "stock"]);
    const preview = rows.slice(hIdx, hIdx + 6);

    modal("به‌روزرسانی موجودی سیستم از مرور تعدادی", `
      <p class="hint">فقط <b>موجودی سیستم</b> برای کالاهای منطبق در لیست انبارگردانی همین انبار به‌روز می‌شود. صفرهای ابتدای کد حفظ و ردیف‌های اضافی نادیده گرفته می‌شوند.</p>
      <label>برگه<select id="mapSheet">${s.sheets.map((w) => `<option value="${w.id}" ${s.sheetId === w.id ? "selected" : ""}>${esc(w.name)}</option>`).join("")}</select></label>
      <label>ردیف عنوان<input id="headerRow" type="number" min="1" max="100" value="${s.headerRow}"></label>
      <div class="mapping">
        <label>ستون کد کالا<select id="map-stock-code"><option value="">انتخاب نشده</option>${headings.map((h, i) => `<option value="${i + 1}" ${codeColDef === i + 1 ? "selected" : ""}>${i + 1}: ${esc(h || "بدون عنوان")}</option>`).join("")}</select></label>
        <label>ستون مانده / موجودی سیستم<select id="map-stock-val"><option value="">انتخاب نشده</option>${headings.map((h, i) => `<option value="${i + 1}" ${stockColDef === i + 1 ? "selected" : ""}>${i + 1}: ${esc(h || "بدون عنوان")}</option>`).join("")}</select></label>
      </div>
      <div id="stockPreviewSummary" class="match-box" style="margin:8px 0"></div>
      <div class="preview"><table>${preview.map((r) => "<tr>" + r.slice(0, 8).map((x) => "<td>" + esc(cleanText(x)) + "</td>").join("") + "</tr>").join("")}</table></div>
      <button id="confirmStockMerge" type="button" class="primary wide">تأیید و به‌روزرسانی موجودی سیستم</button>
    `);

    const computePreview = () => {
      const cIdx = Number($("map-stock-code").value) - 1;
      const vIdx = Number($("map-stock-val").value) - 1;
      const box = $("stockPreviewSummary");
      if (cIdx < 0 || vIdx < 0) {
        box.className = "match-box diff";
        box.textContent = "لطفاً ستون «کد کالا» و «مانده (اصلی)» را انتخاب کنید.";
        $("confirmStockMerge").disabled = true;
        return null;
      }
      const stockMap = new Map();
      let dupCount = 0;
      for (let r = hIdx + 1; r < rows.length; r++) {
        const row = rows[r] || [];
        const code = ident(row[cIdx]);
        if (!code) continue;
        const valStr = cleanStockStr(row[vIdx]);
        if (stockMap.has(code)) dupCount++;
        stockMap.set(code, valStr);
      }
      const updates = [];
      let unmatchedInv = 0;
      for (const p of products) {
        const pc = ident(p.code);
        if (pc && stockMap.has(pc)) {
          updates.push({ id: p.id, system_stock: stockMap.get(pc), old_stock: p.system_stock });
        } else {
          unmatchedInv++;
        }
      }
      const invCodes = new Set(products.map((p) => ident(p.code)).filter(Boolean));
      let extraRows = 0;
      for (const k of stockMap.keys()) if (!invCodes.has(k)) extraRows++;

      box.className = updates.length ? "match-box ok" : "match-box diff";
      box.textContent = `از ${fmt(stockMap.size)} ردیف مرور تعدادی: ${fmt(updates.length)} قلم منطبق در انبار به‌روز می‌شود · ${fmt(extraRows)} ردیف اضافی نادیده گرفته می‌شود · ${fmt(unmatchedInv)} قلم انبار بدون معادل` + (dupCount ? ` · (${fmt(dupCount)} کد تکراری)` : "");
      $("confirmStockMerge").disabled = updates.length === 0;
      return updates;
    };

    computePreview();
    $("mapSheet").onchange = () => { s.sheetId = Number($("mapSheet").value); s.headerRow = 1; showStockMappingModal(); };
    $("headerRow").onchange = () => { s.headerRow = Math.max(1, Number($("headerRow").value) || 1); showStockMappingModal(); };
    $("map-stock-code").onchange = computePreview;
    $("map-stock-val").onchange = computePreview;
    $("confirmStockMerge").onclick = guard(async () => {
      const updates = computePreview();
      if (!updates || !updates.length) throw Error("هیچ کالای منطبقی پیدا نشد.");
      $("confirmStockMerge").disabled = true;
      toast(`در حال به‌روزرسانی موجودی ${fmt(updates.length)} قلم کالا…`);
      const batchSize = 20;
      for (let i = 0; i < updates.length; i += batchSize) {
        const slice = updates.slice(i, i + batchSize);
        const results = await Promise.all(slice.map((u) =>
          sb.from("products").update({ system_stock: u.system_stock }).eq("id", u.id)
        ));
        const failed = results.find((r) => r.error);
        if (failed) throw failed.error;
      }
      const updMap = new Map(updates.map((u) => [u.id, u.system_stock]));
      for (const p of products) {
        if (updMap.has(p.id)) p.system_stock = updMap.get(p.id);
      }
      stagedImport = null;
      if ($("stockFile")) $("stockFile").value = "";
      closeModal();
      renderFiles();
      if (view === "count") renderCount();
      toast(`موجودی سیستم برای ${fmt(updates.length)} قلم کالا به‌روزرسانی شد؛ شمارش‌ها و تگ‌ها دست‌نخورده ماندند.`, "ok");
    });
  }

  async function importReferenceExcel(comp) {
    const file = $("referenceRawFile")?.files?.[0];
    if (!file) throw Error("ابتدا فایل مرجع اکسل را انتخاب کنید.");
    await stageExcelImport(file, "reference");
    if (stagedImport) stagedImport.companyId = comp.id;
  }

  async function exportExcel(localOnly = false) {
    if (!current) return;
    toast("در حال ساخت فایل اکسل…");
    const listEntries = localOnly
      ? entries.filter((e) => e.device_id === deviceId)
      : await fetchAllRows("count_entries", "warehouse_id", current.id, "created_at");
    const prodMap = new Map(products.map((p) => [p.id, p]));
    const byProdRound = new Map();
    for (const e of listEntries) {
      const k = `${e.product_id}__${e.round}`;
      byProdRound.set(k, (byProdRound.get(k) || 0) + Number(e.qty_milli || 0));
    }

    const calcDiff = (sysMilli, h, m) => (sysMilli !== null && h) ? Number(((m - sysMilli) / 1000).toFixed(3)) : "";
    const diffRows = [];
    const mainRows = products.map((p, idx) => {
      const h1 = byProdRound.has(`${p.id}__1`), h2 = byProdRound.has(`${p.id}__2`), h3 = byProdRound.has(`${p.id}__3`);
      const m1 = byProdRound.get(`${p.id}__1`) || 0;
      const m2 = byProdRound.get(`${p.id}__2`) || 0;
      const m3 = byProdRound.get(`${p.id}__3`) || 0;
      const sysMilli = parseStockMilli(p.system_stock);
      const sysVal = sysMilli !== null ? sysMilli / 1000 : "";
      const hasAny = h1 || h2 || h3;
      const lastMilli = h3 ? m3 : h2 ? m2 : h1 ? m1 : null;
      const lastVal = lastMilli !== null ? lastMilli / 1000 : "";
      const lastDiff = (sysMilli !== null && lastMilli !== null) ? Number(((lastMilli - sysMilli) / 1000).toFixed(3)) : "";
      let status = "شمارش نشده";
      if (!hasAny) status = "شمارش نشده";
      else if (sysMilli === null) status = "بدون موجودی سیستم";
      else if (lastMilli === sysMilli) status = "فاقد مغایرت";
      else status = lastMilli > sysMilli ? "اضافه (+)" : "کسری (-)";
      const obj = {
        "ردیف": idx + 1,
        "کد کالا": String(p.code || ""),
        "شماره تگ": String(p.tag || ""),
        "نام کالا": String(p.name || ""),
        "موجودی سیستم": sysVal,
        "شمارش اول": h1 ? m1 / 1000 : "",
        "شمارش دوم": h2 ? m2 / 1000 : "",
        "شمارش سوم": h3 ? m3 / 1000 : "",
        "آخرین شمارش": lastVal,
        "مغایرت نهایی": lastDiff,
        "وضعیت": status,
        "منبع": p.is_reference ? "مرجع/دستی" : "فایل انبار"
      };
      if (status === "اضافه (+)" || status === "کسری (-)" || status === "شمارش نشده") {
        const diffFinal = status === "شمارش نشده"
          ? (sysMilli !== null ? Number((-sysMilli / 1000).toFixed(3)) : "")
          : lastDiff;
        diffRows.push({
          "ردیف": diffRows.length + 1,
          "کد کالا": obj["کد کالا"],
          "شماره تگ": obj["شماره تگ"],
          "نام کالا": obj["نام کالا"],
          "موجودی سیستم": sysVal,
          "شمارش اول": obj["شمارش اول"],
          "مغایرت ش۱": calcDiff(sysMilli, h1, m1),
          "شمارش دوم": obj["شمارش دوم"],
          "مغایرت ش۲": calcDiff(sysMilli, h2, m2),
          "شمارش سوم": obj["شمارش سوم"],
          "مغایرت ش۳": calcDiff(sysMilli, h3, m3),
          "آخرین شمارش": lastVal,
          "مغایرت نهایی": diffFinal,
          "نوع مغایرت": status
        });
      }
      return obj;
    });
    diffRows.sort((a, b) => {
      const sa = en(cleanText(a["شماره تگ"]));
      const sbTag = en(cleanText(b["شماره تگ"]));
      const na = sa === "" ? NaN : Number(sa);
      const nb = sbTag === "" ? NaN : Number(sbTag);
      const fa = Number.isFinite(na), fb = Number.isFinite(nb);
      if (fa && fb) return na - nb;
      if (fa) return -1;
      if (fb) return 1;
      return sa.localeCompare(sbTag, "fa");
    });
    diffRows.forEach((r, i) => { r["ردیف"] = i + 1; });
    const detailRows = listEntries.map((e, idx) => {
      const p = prodMap.get(e.product_id);
      return {
        "ردیف": idx + 1,
        "کد کالا": String(p?.code || ""),
        "شماره تگ": String(p?.tag || ""),
        "نام کالا": String(p?.name || ""),
        "نوبت": e.round,
        "مقدار": Number(e.qty_milli || 0) / 1000,
        "شمارشگر": e.operator,
        "زمان ثبت": fmtTime(e.created_at),
        "ویرایش‌ها": Math.max(0, (e.revision || 1) - 1)
      };
    });
    const wb = XLSX.utils.book_new();
    const mWs = XLSX.utils.json_to_sheet(mainRows);
    forceTextCols(mWs, [1, 2]);
    const dWs = XLSX.utils.json_to_sheet(detailRows);
    forceTextCols(dWs, [1, 2]);
    dWs["!cols"] = [{ wch: 7 }, { wch: 22 }, { wch: 12 }, { wch: 42 }, { wch: 8 }, { wch: 11 }, { wch: 18 }, { wch: 16 }, { wch: 10 }];
    const compName = companyById(current.company_id)?.name || "company";
    mWs["!cols"] = [{ wch: 7 }, { wch: 22 }, { wch: 12 }, { wch: 42 }, { wch: 14 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 13 }, { wch: 14 }, { wch: 18 }, { wch: 12 }];
    const diffSheetData = diffRows.length ? diffRows : [{ "پیام": "هیچ کالای مغایرت‌دار یا شمارش‌نشده‌ای در این انبار وجود ندارد." }];
    const diffWs = XLSX.utils.json_to_sheet(diffSheetData);
    if (diffRows.length) {
      forceTextCols(diffWs, [1, 2]);
      diffWs["!cols"] = [{ wch: 7 }, { wch: 22 }, { wch: 12 }, { wch: 42 }, { wch: 14 }, { wch: 11 }, { wch: 12 }, { wch: 11 }, { wch: 12 }, { wch: 11 }, { wch: 12 }, { wch: 13 }, { wch: 14 }, { wch: 13 }];
    }
    XLSX.utils.book_append_sheet(wb, mWs, "خلاصه انبار");
    XLSX.utils.book_append_sheet(wb, diffWs, "مغایرت‌ها");
    XLSX.utils.book_append_sheet(wb, dWs, "ریز شمارش‌ها");
    XLSX.writeFile(wb, `${safeFile(compName)}_${safeFile(current.name)}_${localOnly ? "phone" : "all"}.xlsx`);
    toast("خروجی اکسل آماده شد.", "ok");
  }

  // --- Admin Controls ---
  async function createPeriod() {
    const name = prompt("نام دوره جدید انبارگردانی را وارد کنید (مثلاً: انبارگردانی دی ۱۴۰۵):");
    if (!name || !name.trim()) return;
    const { data, error } = await sb.from("periods").insert({ name: name.trim(), is_closed: false }).select().single();
    if (error) throw error;
    periods.unshift(data);
    selectedPeriodId = String(data.id);
    localStorage.setItem(PERIOD_KEY, selectedPeriodId);
    renderHome();
    toast("دوره جدید باز شد.", "ok");
  }

  function closePeriodModal() {
    const openPs = periods.filter((p) => !p.is_closed);
    if (!openPs.length) return toast("دوره بازی برای بستن وجود ندارد.");
    const curP = currentPeriodObj();
    modal("بستن دوره انبارگردانی", `<p class="hint" style="margin:0 0 10px">روی دوره‌ای که می‌خواهید ببندید بزنید:</p><div class="round-pick-grid">${openPs.map((op) => `<button type="button" class="round-pick-btn${curP && String(op.id) === String(curP.id) ? " r1" : ""}" data-close-pid="${esc(op.id)}"><span>بستن «${esc(op.name)}»</span><small>${curP && String(op.id) === String(curP.id) ? "دوره فعلی" : "دوره باز"}</small></button>`).join("")}</div>`);
    document.querySelectorAll("[data-close-pid]").forEach((btn) => {
      btn.onclick = guard(async () => {
        const op = openPs.find((x) => x.id === btn.dataset.closePid);
        if (!op || !confirm(`دوره «${op.name}» بسته شود؟`)) return;
        const { error } = await sb.from("periods").update({ is_closed: true, closed_at: new Date().toISOString() }).eq("id", op.id);
        if (error) throw error;
        op.is_closed = true;
        closeModal();
        renderHome();
        toast(`دوره «${op.name}» بسته شد.`, "ok");
      });
    });
  }

  async function reopenCurrentPeriod() {
    const p = currentPeriodObj();
    if (!p || !confirm(`دوره «${p.name}» دوباره باز شود؟`)) return;
    const { error } = await sb.from("periods").update({ is_closed: false, closed_at: null }).eq("id", p.id);
    if (error) throw error;
    p.is_closed = false;
    renderHome();
    toast("دوره دوباره باز شد.", "ok");
  }

  function openAddWarehouseModal(comp, curP) {
    modal(`افزودن انبار — ${comp.name}`, `
      <label>نام انبار<input id="newWhName" placeholder="مثلاً: انبار تحقیق و توسعه"></label>
      <label class="login-role"><input id="newWhOnsite" type="checkbox">انبار پای کار</label>
      <button id="saveNewWh" type="button" class="primary wide">ایجاد انبار</button>
    `);
    $("saveNewWh").onclick = guard(async () => {
      const name = $("newWhName").value.trim();
      if (!name) throw Error("نام انبار را وارد کنید.");
      const { data, error } = await sb.from("warehouses").insert({
        company_id: comp.id,
        period_id: curP.id,
        name,
        is_onsite: $("newWhOnsite").checked,
        product_count: 0
      }).select().single();
      if (error) throw error;
      warehouses.push(data);
      closeModal();
      renderHome();
      toast("انبار اضافه شد.", "ok");
    });
  }

  async function createOnsiteBoth() {
    const curP = currentPeriodObj();
    if (!curP || curP.is_closed) throw Error("یک دوره باز انتخاب کنید.");
    for (const c of companies) {
      const { error } = await sb.from("warehouses").upsert({
        company_id: c.id,
        period_id: curP.id,
        name: "انبار پای کار",
        is_onsite: true,
        product_count: 0
      }, { onConflict: "company_id,period_id,name" });
      if (error) throw error;
    }
    await refreshBootstrap();
    renderHome();
    toast("انبار پای کار برای هر دو شرکت آماده شد.", "ok");
  }

  function safeSheetName(name, used) {
    let s = String(name || "انبار").replace(/[\\/:*?\[\]]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 28) || "انبار";
    let candidate = s, i = 2;
    while (used.has(candidate)) {
      candidate = `${s.slice(0, 25)}_${i++}`;
    }
    used.add(candidate);
    return candidate;
  }

  function forceTextCols(ws, colIndices) {
    if (!ws || !ws["!ref"]) return;
    const range = XLSX.utils.decode_range(ws["!ref"]);
    for (let r = range.s.r + 1; r <= range.e.r; r++) {
      for (const c of colIndices) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        if (!cell) continue;
        cell.t = "s";
        cell.v = String(cell.v ?? "");
        cell.z = "@";
      }
    }
  }

  async function exportCompanyXlsx(comp, p) {
    if (!comp || !p) return;
    const whs = warehouses.filter((w) => String(w.period_id) === String(p.id) && String(w.company_id) === String(comp.id));
    if (!whs.length) throw Error(`در این دوره انباری برای ${comp.name} ثبت نشده است.`);
    toast(`در حال ساخت خروجی اکسل ${comp.name}…`);

    const usedNames = new Set(["خلاصه شرکت"]);
    const wb = XLSX.utils.book_new();
    const summaryRows = [];
    const whSheets = [];

    for (const w of whs) {
      const [ps, es] = await Promise.all([
        fetchAllRows("products", "warehouse_id", w.id, "source_row"),
        fetchAllRows("count_entries", "warehouse_id", w.id, "created_at")
      ]);
      const byProdRound = new Map();
      for (const e of es) {
        const k = `${e.product_id}__${e.round}`;
        byProdRound.set(k, (byProdRound.get(k) || 0) + Number(e.qty_milli || 0));
      }
      let counted1 = 0, match1 = 0, diff1 = 0;
      const rows = ps.map((x, idx) => {
        const h1 = byProdRound.has(`${x.id}__1`), h2 = byProdRound.has(`${x.id}__2`), h3 = byProdRound.has(`${x.id}__3`);
        const m1 = byProdRound.get(`${x.id}__1`) || 0;
        const m2 = byProdRound.get(`${x.id}__2`) || 0;
        const m3 = byProdRound.get(`${x.id}__3`) || 0;
        const sysMilli = parseStockMilli(x.system_stock);
        if (h1) {
          counted1++;
          if (sysMilli !== null) { if (m1 === sysMilli) match1++; else diff1++; }
        }
        return {
          "ردیف": idx + 1,
          "شماره تگ": String(x.tag ?? ""),
          "کد کالا": String(x.code ?? ""),
          "نام کالا": String(x.name ?? ""),
          "موجودی سیستم": sysMilli !== null ? sysMilli / 1000 : "",
          "شمارش ۱": h1 ? m1 / 1000 : "",
          "شمارش ۲": h2 ? m2 / 1000 : "",
          "شمارش ۳": h3 ? m3 / 1000 : "",
          "منبع": x.is_reference ? "مرجع/دستی" : "فایل انبار"
        };
      });
      summaryRows.push({
        "شرکت": comp.name,
        "انبار": w.name,
        "نوع": w.is_onsite ? "پای کار" : "معمولی",
        "تعداد کل کالا": ps.length,
        "شمارش‌شده (نوبت ۱)": counted1,
        "فاقد مغایرت (نوبت ۱)": match1,
        "مغایرت‌دار (نوبت ۱)": diff1,
        "درصد پیشرفت": ps.length ? `${Math.round((counted1 / ps.length) * 100)}%` : "0%"
      });
      const ws = XLSX.utils.json_to_sheet(rows);
      forceTextCols(ws, [1, 2]);
      ws["!cols"] = [{ wch: 7 }, { wch: 12 }, { wch: 22 }, { wch: 42 }, { wch: 14 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 12 }];
      whSheets.push({ name: safeSheetName(w.name, usedNames), ws });
    }

    const sumWs = XLSX.utils.json_to_sheet(summaryRows);
    sumWs["!cols"] = [{ wch: 16 }, { wch: 24 }, { wch: 10 }, { wch: 14 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(wb, sumWs, "خلاصه شرکت");
    for (const sh of whSheets) XLSX.utils.book_append_sheet(wb, sh.ws, sh.name);

    XLSX.writeFile(wb, `${safeFile(comp.name)}_${safeFile(p.name)}.xlsx`);
    toast(`خروجی اکسل ${comp.name} آماده شد.`, "ok");
  }

  async function exportPeriodCsv() {
    const p = currentPeriodObj();
    if (!p) return;
    const compsWithData = companies.filter((c) => warehouses.some((w) => String(w.period_id) === String(p.id) && String(w.company_id) === String(c.id)));
    if (!compsWithData.length) throw Error("در این دوره انباری برای خروجی وجود ندارد.");
    modal("خروجی اکسل تفکیک‌شده (هر شرکت جدا)", `
      <p class="hint" style="margin:0 0 10px">هر شرکت در یک فایل اکسل جداگانه (.xlsx) همراه با شیت <b>خلاصه شرکت</b> و یک <b>شیت مستقل برای هر انبار</b> ساخته می‌شود و کدهای کالا به‌صورت متن (بدون 1E+13) حفظ می‌شوند.</p>
      <div class="round-pick-grid">
        ${compsWithData.map((c) => `<button type="button" class="round-pick-btn r1" data-export-comp="${esc(c.id)}"><span>↓ ${esc(c.name)}</span><small>${fmt(warehouses.filter((w) => String(w.period_id) === String(p.id) && String(w.company_id) === String(c.id)).length)} انبار · فایل .xlsx</small></button>`).join("")}
      </div>
    `);
    document.querySelectorAll("[data-export-comp]").forEach((btn) => {
      btn.onclick = guard(async () => {
        const comp = companyById(btn.dataset.exportComp);
        closeModal();
        if (comp) await exportCompanyXlsx(comp, p);
      });
    });
  }

  let statsModalReqId = 0;
  function compareTagNumeric(a, b) {
    const sa = en(cleanText(a?.tag ?? ""));
    const sbTag = en(cleanText(b?.tag ?? ""));
    const na = sa === "" ? NaN : Number(sa);
    const nb = sbTag === "" ? NaN : Number(sbTag);
    const fa = Number.isFinite(na), fb = Number.isFinite(nb);
    if (fa && fb && na !== nb) return na - nb;
    if (fa && !fb) return -1;
    if (!fa && fb) return 1;
    return String(a?.name || "").localeCompare(String(b?.name || ""), "fa");
  }
  async function openWhStatsModal(whId) {
    const reqId = ++statsModalReqId;
    const w = warehouses.find((x) => x.id === whId);
    modal("آمار زنده: " + (w?.name || ""), '<p class="hint">در حال محاسبه آمار از دیتابیس…</p>');
    const st = await fetchWhStats(whId);
    if (reqId !== statsModalReqId) return;
    const counters = Array.isArray(st.counters) ? st.counters : [];
    modal("آمار زنده: " + (w?.name || ""), `
      <div class="kpi-grid" style="margin:0 0 12px">
        <button type="button" class="kpi-card kpi-btn" data-stats-filter="all"><b>${fmt(st.total)}</b><span>کل اقلام</span></button>
        <button type="button" class="kpi-card kpi-btn" data-stats-filter="counted"><b>${fmt(st.counted)}</b><span>شمارش‌شده</span></button>
        <button type="button" class="kpi-card kpi-btn" data-stats-filter="remaining"><b>${fmt(st.remaining)}</b><span>باقی‌مانده</span></button>
      </div>
      <div id="statsListPanel" hidden style="margin:0 0 14px">
        <div class="row" style="margin-bottom:6px;gap:8px">
          <strong id="statsListTitle" style="font-size:14px"></strong>
          <small id="statsListCount" class="hint"></small>
        </div>
        <input id="statsFilterInput" type="search" placeholder="جستجوی سریع با تگ، کد یا نام کالا…" autocomplete="off" style="margin-bottom:8px">
        <div id="statsItemList" class="stats-item-list"></div>
      </div>
      <h3 style="margin:10px 0 6px;font-size:15px">عملکرد شمارشگران</h3>
      ${counters.length ? counters.map((c) => `<div class="entry"><div class="row"><strong>${esc(c.name || "نامشخص")}</strong><span>${fmt(c.items)} قلم · ${fmt(c.entries)} ثبت</span></div></div>`).join("") : '<p class="hint">هنوز شمارشی ثبت نشده است.</p>'}
    `);

    let cachedProds = null;
    let cachedEntryMap = null;
    let activeFilter = null;
    const panel = $("statsListPanel");
    const listEl = $("statsItemList");
    const titleEl = $("statsListTitle");
    const countEl = $("statsListCount");
    const filterInput = $("statsFilterInput");
    const btns = Array.from($("modalBody").querySelectorAll("[data-stats-filter]"));

    const ensureData = async () => {
      if (cachedProds && cachedEntryMap) return true;
      panel.hidden = false;
      listEl.innerHTML = '<p class="hint">در حال دریافت لیست کامل اقلام انبار…</p>';
      const [prods, ents] = await Promise.all([
        fetchAllRows("products", "warehouse_id", whId, "source_row"),
        fetchAllRows("count_entries", "warehouse_id", whId, "created_at")
      ]);
      if (reqId !== statsModalReqId) return false;
      const map = new Map();
      for (const e of ents) {
        const cur = map.get(e.product_id) || { count: 0, totalMilli: 0 };
        cur.count += 1;
        cur.totalMilli += Number(e.qty_milli || 0);
        map.set(e.product_id, cur);
      }
      cachedProds = prods.slice().sort(compareTagNumeric);
      cachedEntryMap = map;
      return true;
    };

    const renderFilteredList = () => {
      if (!cachedProds || !cachedEntryMap || !activeFilter) return;
      const baseList = cachedProds.filter((p) => {
        const has = cachedEntryMap.has(p.id);
        if (activeFilter === "counted") return has;
        if (activeFilter === "remaining") return !has;
        return true;
      });
      const rawQ = (filterInput?.value || "").trim();
      const nq = norm(rawQ);
      const iq = ident(rawQ);
      const shown = !nq
        ? baseList
        : baseList.filter((p) => norm(p.name).includes(nq) || ident(p.code).includes(iq) || ident(p.tag).includes(iq));

      const labels = { all: "کل اقلام", counted: "اقلام شمارش‌شده", remaining: "اقلام باقی‌مانده" };
      titleEl.textContent = labels[activeFilter] || "";
      countEl.textContent = rawQ
        ? `نمایش ${fmt(shown.length)} از ${fmt(baseList.length)} قلم`
        : `${fmt(baseList.length)} قلم`;

      if (!shown.length) {
        listEl.innerHTML = '<p class="empty">موردی با این فیلتر پیدا نشد.</p>';
        return;
      }
      listEl.innerHTML = shown.slice(0, 300).map((p) => {
        const info = cachedEntryMap.get(p.id);
        const badge = info
          ? `<span class="count-badge match">شمارش‌شده · ${fmt(info.count)} ثبت · جمع: ${fmt(info.totalMilli / 1000)}</span>`
          : `<span class="count-badge uncounted">شمارش‌نشده</span>`;
        return `<button type="button" class="product stats-prod-row" data-stats-pid="${esc(p.id)}"><div class="stats-prod-body"><div class="stats-prod-meta"><span>تگ: <code>${esc(p.tag || "—")}</code></span><span>کد: <code>${esc(p.code || "—")}</code></span></div><h3 class="stats-prod-name">${esc(p.name)}</h3>${badge}</div><span class="arrow stats-prod-arrow" aria-hidden="true">${uiIcon("arrow")}</span></button>`;
      }).join("") + (shown.length > 300 ? `<p class="hint">نمایش ۳۰۰ قلم اول از ${fmt(shown.length)}؛ برای بقیه فیلتر کنید.</p>` : "");

      listEl.querySelectorAll("[data-stats-pid]").forEach((rowBtn) => {
        rowBtn.onclick = guard(async () => {
          const pid = rowBtn.dataset.statsPid;
          if (current && String(current.id) === String(whId)) {
            countModal(pid);
            return;
          }
          if (!w) return;
          await openWarehouse(w);
          if (current && String(current.id) === String(whId)) {
            countModal(pid);
          }
        });
      });
    };

    filterInput.oninput = renderFilteredList;
    btns.forEach((btn) => {
      btn.onclick = guard(async () => {
        const filter = btn.dataset.statsFilter;
        btns.forEach((b) => b.classList.toggle("is-active", b === btn));
        activeFilter = filter;
        panel.hidden = false;
        const ok = await ensureData();
        if (!ok) return;
        renderFilteredList();
      });
    });
  }

  function openBroadcastModal() {
    modal("ارسال اعلان لحظه‌ای تیم", `
      <label>متن پیام<textarea id="bcText" rows="3" style="width:100%;border-radius:10px;border:1px solid #d6e2eb;padding:10px"></textarea></label>
      <button id="sendBcBtn" type="button" class="primary wide">ارسال فوری به همه گوشی‌ها</button>
    `);
    $("sendBcBtn").onclick = guard(async () => {
      const text = $("bcText").value.trim();
      if (!text) throw Error("متن اعلان را بنویسید.");
      const { error } = await sb.from("broadcasts").insert({ text, created_by: profile.name });
      if (error) throw error;
      await refreshBootstrap();
      closeModal();
      toast("اعلان ارسال شد.", "ok");
    });
  }

  // --- Wire Events ---
  $("closeModal").onclick = closeModal;
  $("homeButton").onclick = () => { if (profile) { homeCompany = ""; showTab("home"); } };
  $("backWarehouses").onclick = () => showTab("home");
  $("backWarehousesBtn").onclick = () => showTab("home");
  $("countTab").onclick = () => showTab("count");
  $("filesTab").onclick = () => showTab("files");
  $("emptyImport").onclick = () => showTab("files");
  $("startCounting").onclick = () => showTab("count");
  if ($("showAllProductsBtn")) $("showAllProductsBtn").onclick = openAllProductsModal;
  $("manualBtn").onclick = additionMenu;
  $("exportLocal").onclick = guard(() => exportExcel(true));
  $("exportCentral").onclick = guard(() => exportExcel(false));
  $("broadcastBtn").onclick = openBroadcastModal;
  $("prepareOffline").onclick = guard(async () => { await refreshBootstrap(); await flushQueue(); toast("تازه‌سازی انجام شد.", "ok"); });
  $("syncNow").onclick = guard(async () => {
    await flushQueue();
    await refreshBootstrap();
    if (current) await openWarehouse(current);
    else renderHome();
    toast("هم‌گام‌سازی انجام شد.", "ok");
  });

  if ($("importStock")) {
    $("importStock").onclick = guard(async () => {
      const f = $("stockFile").files?.[0];
      if (!f) throw Error("ابتدا فایل مرور تعدادی (اکسل یا CSV) را انتخاب کنید.");
      await stageStockMerge(f);
    });
  }
  $("importRaw").onclick = guard(async () => {
    const f = $("rawFile").files?.[0];
    if (!f) throw Error("ابتدا فایل اکسل یا CSV را انتخاب کنید.");
    await stageExcelImport(f, "raw");
  });
  $("resetRawBtn").onclick = guard(async () => {
    if (!current || !confirm("همه کالاها و شمارش‌های این انبار حذف شود تا فایل جدید بارگذاری کنید؟")) return;
    const { error: delErr } = await sb.from("products").delete().eq("warehouse_id", current.id);
    if (delErr) throw delErr;
    const { error: updErr } = await sb.from("warehouses").update({ file_name: "", product_count: 0 }).eq("id", current.id);
    if (updErr) throw updErr;
    current.file_name = ""; current.product_count = 0; products = []; entries = [];
    statsCache.set(current.id, { total: 0, counted: 0, remaining: 0, percent: 0, counters: [] });
    renderFiles(); renderWarehouseHeader();
    toast("فایل خام حذف شد؛ می‌توانید فایل جدید وارد کنید.", "ok");
  });

  $("search").oninput = renderSearch;
  $("searchMode").onchange = () => { renderCount(); $("search").focus(); };
  $("round").onchange = (e) => { round = Number(e.target.value); renderCount(); };

  $("loginAdmin").onchange = () => {
    const show = $("loginAdmin").checked;
    $("loginCode").hidden = !show;
    $("loginCodeLabel").hidden = !show;
  };
  $("workerLogin").onclick = guard(async () => {
    const name = $("loginName").value.trim();
    if (!name) throw Error("نام و نام خانوادگی خود را وارد کنید.");
    const admin = $("loginAdmin").checked;
    if (admin && en($("loginCode").value).trim() !== ADMIN_PIN) throw Error("رمز مدیر اشتباه است.");
    profile = { name, role: admin ? "admin" : "worker" };
    saveJson(SESSION_KEY, profile);
    enterWorkspace();
  });
  $("logout").onclick = () => {
    profile = null;
    current = null;
    products = [];
    entries = [];
    localStorage.removeItem(SESSION_KEY);
    $("workspace").hidden = true;
    $("login").hidden = false;
  };

  window.addEventListener("online", () => { updateConnectionUI(); flushQueue(); });
  window.addEventListener("offline", updateConnectionUI);

  function loadCachedBootstrap() {
    try {
      const raw = localStorage.getItem("anbar2_bootstrap");
      if (!raw) return false;
      const d = JSON.parse(raw);
      if (Array.isArray(d.companies) && d.companies.length) {
        companies = d.companies;
        periods = Array.isArray(d.periods) ? d.periods : [];
        warehouses = Array.isArray(d.warehouses) ? d.warehouses : [];
        broadcasts = Array.isArray(d.broadcasts) ? d.broadcasts : [];
        refCounts = new Map(Array.isArray(d.refCounts) ? d.refCounts : []);
        return true;
      }
    } catch {}
    return false;
  }

  async function enterWorkspace() {
    $("login").hidden = true;
    $("workspace").hidden = false;
    $("accountLabel").textContent = `${profile.name} · ${canManage() ? "مدیر" : "شمارشگر"}`;
    $("broadcastBtn").hidden = !canManage();
    const hadCache = loadCachedBootstrap();
    if (hadCache) {
      renderBroadcast();
      showTab("home");
      startRealtime();
      refreshBootstrap().then(() => { if (view === "home") renderHome(); }).catch(() => {});
      flushQueue();
    } else {
      startRealtime();
      try {
        await refreshBootstrap();
      } catch (e) {
        toast("اتصال کند است؛ لطفاً دوباره تلاش کنید.");
      }
      showTab("home");
      flushQueue();
    }
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Boot
  (async () => {
    await refreshPending();
    $("startup").hidden = true;
    if (profile) await enterWorkspace();
    else $("login").hidden = false;
    updateConnectionUI();
  })();
})();
