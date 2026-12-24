"use strict";

/* ============================================================
 * 巡堂紀錄系統 前端
 * 後端：Google Apps Script（gas/Code.gs），網址設定於 config.js
 * ============================================================ */

const API_URL = window.PATROL_API_URL || "";
const TOKEN_KEY = "patrol.token";
const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
const GRADE_NAMES = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
// 視為「正常」的代碼；其餘代碼（A-3、B-2、B-3、C 類…）在畫面與查詢中標示為需關注。
// 舊版後端沒有「正常」設定時的預設
const LEGACY_NORMAL = new Set(["A-1", "A-2", "B-1"]);
function isNormalCode(code) {
  const c = state.codes.find((x) => x.code === code);
  if (c && typeof c.normal === "boolean") return c.normal;
  return LEGACY_NORMAL.has(code);
}
function periodLabel(p, compact) {
  if (Number(p) === 0) return "早修";
  return compact ? `第${p}節` : `第 ${p} 節`;
}
// 依目前時間預選節次（只是預設值，老師仍可自行點選）。
// 上下課時間在「管理 → 設定」修改，一行一節，例如「早修 07:50-08:30」「1 08:40-09:20」。
// 上一節下課後就切到下一節（下課與午休時間顯示即將開始的那一節）；早修只有課表裡有早修的課時才會出現。
const FALLBACK_PERIOD_TIMES = "早修 08:00-08:40\n1 08:50-09:30\n2 09:40-10:20\n3 10:40-11:20\n4 11:30-12:10\n5 13:30-14:10\n6 14:20-15:00\n7 15:10-15:50";

/** 解析上下課時間：回傳 [{ p, start, end }]，依時間排序。 */
function parsePeriodTimes(text) {
  const out = [];
  String(text || "").split(/\n/).forEach((line) => {
    const m = /^\s*(早修|早|第?\s*(\d+)\s*節?)\s*[:：]?\s*(\d{1,2})[:：](\d{2})\s*[-~～－到至]\s*(\d{1,2})[:：](\d{2})/.exec(line);
    if (!m) return;
    out.push({ p: m[2] ? Number(m[2]) : 0, start: `${pad2(Number(m[3]))}:${m[4]}`, end: `${pad2(Number(m[5]))}:${m[6]}` });
  });
  return out.sort((a, b) => (a.start < b.start ? -1 : 1));
}

/** 每一節的「顯示時段」：從上一節下課到本節下課；第一節從 00:00、最後一節到 24:00。 */
function periodWindows() {
  const list = parsePeriodTimes(state.settings.periodTimes || FALLBACK_PERIOD_TIMES);
  const use = list.length ? list : parsePeriodTimes(FALLBACK_PERIOD_TIMES);
  return use.map((x, i) => [x.p, i ? use[i - 1].end : "00:00", i === use.length - 1 ? "24:00" : x.end]);
}

const state = {
  token: localStorage.getItem(TOKEN_KEY) || "",
  user: null,
  settings: {},
  codes: [],
  users: [],
  semesters: [],          // [{ id, label, startDate, endDate, lessons }]，新的在前
  ttCache: new Map(),     // 學期 id → 課表列
  ttSemId: "",            // 目前畫面使用的課表屬於哪個學期
  tt: new Map(),          // "週|節|年|班" → { teacher, subject }
  classes: [],            // [{ grade, classNo }]
  ttRows: [],
  maxPeriod: 7,
  date: "",
  period: 1,
  dayRecords: [],
  dayRecordsDate: "",
  form: null,
  timetablePending: null,
};

/* ---------------- 小工具 ---------------- */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function pad2(n) { return String(n).padStart(2, "0"); }
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function thisMonth() { return todayStr().slice(0, 7); }
function weekdayOf(dateStr) { return new Date(dateStr + "T00:00:00").getDay(); }
function monthRange(month) { return { from: `${month}-01`, to: `${month}-31` }; }
const SPECIAL_GRADE = 20; // 培力班
function specialNames() { return splitList(state.settings.specialClasses || ""); }
function className(grade, classNo) {
  if (Number(grade) === SPECIAL_GRADE) return specialNames()[classNo - 1] || `培力${classNo}`;
  return `${grade}-${classNo}`;
}
/** 報表上的任課教師：代課、調課時在姓名後註明。 */
const STATUS_TEXT = { sub: "代課", swap: "調課" };
function teacherText(r) {
  const tag = STATUS_TEXT[r.status];
  return tag ? `${r.teacher || ""}（${tag}）` : r.teacher || "";
}
/** 手動班級的分組標題：取名稱的共同開頭，例如「培力A班、培力B班」→「培力班」；沒有共同開頭時為「其他班級」。 */
function specialTitle() {
  const names = specialNames();
  if (!names.length) return "其他班級";
  let pre = names[0];
  names.forEach((n) => { while (pre && !n.startsWith(pre)) pre = pre.slice(0, -1); });
  pre = pre.replace(/[A-Za-z0-9一二三四五六七八九十甲乙丙丁]*班?$/, "");
  return pre.length >= 2 ? `${pre}班` : "其他班級";
}
function gradeTitle(g) { return Number(g) === SPECIAL_GRADE ? specialTitle() : `${GRADE_NAMES[g] || g} 年級`; }
/** 課表裡的班級，加上設定中的培力班（排在最後）。 */
function classesOf(rows) {
  const cls = new Map();
  rows.forEach(([, , g, c]) => cls.set(`${g}|${c}`, { grade: g, classNo: c }));
  specialNames().forEach((_, i) => { const k = `${SPECIAL_GRADE}|${i + 1}`; if (!cls.has(k)) cls.set(k, { grade: SPECIAL_GRADE, classNo: i + 1 }); });
  return [...cls.values()].sort((a, b) => a.grade - b.grade || a.classNo - b.classNo);
}
function codesOf(rec) { return rec.codes ? rec.codes.split(",").filter(Boolean) : []; }
function splitList(s) { return String(s || "").split(/[,，]/).map((x) => x.trim()).filter(Boolean); }
function isFlagged(rec) { return codesOf(rec).some((c) => !isNormalCode(c)); }
/** 需關注代碼的記錄文字，例如「教學異常待觀察、學生干擾秩序」。 */
function flagText(rec) {
  return codesOf(rec).filter((c) => !isNormalCode(c)).map((c) => state.codes.find((x) => x.code === c)?.fact || c).join("、");
}
function userLabel(u) { return u ? `${u.title ? u.title + " " : ""}${u.name}` : ""; }

let toastTimer = null;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 4500 : 2200);
}

let busyCount = 0;
function setBusy(on) {
  busyCount += on ? 1 : -1;
  $("#busy").hidden = busyCount <= 0;
}

async function api(action, payload = {}, { quiet = false } = {}) {
  if (!quiet) setBusy(true);
  try {
    let res;
    try {
      res = await fetch(API_URL, { method: "POST", body: JSON.stringify({ action, payload, token: state.token }) });
    } catch (err) {
      throw new Error("無法連線到伺服器，請確認網路是否正常");
    }
    const body = await res.json().catch(() => ({ ok: false, error: `伺服器回應格式錯誤（HTTP ${res.status}）` }));
    if (!body.ok) {
      if (body.code === "AUTH") {
        logoutLocal();
        throw new Error(body.error || "請重新登入");
      }
      throw new Error(body.error || "操作失敗");
    }
    return body.data;
  } finally {
    if (!quiet) setBusy(false);
  }
}

function formData(form) {
  const o = {};
  new FormData(form).forEach((v, k) => { o[k] = typeof v === "string" ? v.trim() : v; });
  return o;
}

function showFormError(form, msg) {
  const el = $("[data-error]", form);
  if (el) el.textContent = msg || "";
}

/* ---------------- 啟動與登入 ---------------- */

function showView(id) {
  ["viewLogin", "viewSetup", "viewRegister", "viewConfig", "app"].forEach((v) => { $("#" + v).hidden = v !== id; });
}

async function start() {
  if (!API_URL) { showView("viewConfig"); return; }
  if (state.token) {
    try {
      await loadInit();
      enterApp();
      return;
    } catch (err) {
      if (state.token) { toast(err.message, true); }
    }
  }
  try {
    const b = await api("bootstrap");
    $$("[data-school]").forEach((el) => { el.textContent = b.schoolName || ""; });
    $("#toRegister").hidden = !b.signupEnabled;
    showView(b.needsSetup ? "viewSetup" : "viewLogin");
  } catch (err) {
    showView("viewLogin");
    toast(err.message, true);
  }
}

function logoutLocal() {
  state.token = "";
  localStorage.removeItem(TOKEN_KEY);
  state.user = null;
  showView("viewLogin");
}

async function afterAuth(result) {
  state.token = result.token;
  localStorage.setItem(TOKEN_KEY, result.token);
  if (result.init) applyInit(result.init); else await loadInit();
  enterApp();
}

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  showFormError(form, "");
  try {
    await afterAuth(await api("login", { ...formData(form), date: state.date || todayStr() }));
    form.reset();
  } catch (err) { showFormError(form, err.message); }
});

$("#toRegister").addEventListener("click", (e) => { e.preventDefault(); showView("viewRegister"); });
$("#toLogin").addEventListener("click", (e) => { e.preventDefault(); showView("viewLogin"); });

$("#registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  showFormError(form, "");
  const { password2, ...d } = formData(form);
  if (d.password !== password2) { showFormError(form, "兩次輸入的密碼不一樣"); return; }
  try {
    await afterAuth(await api("register", { ...d, date: state.date || todayStr() }));
    form.reset();
    toast("註冊完成，歡迎加入巡堂！");
  } catch (err) { showFormError(form, err.message); }
});

$("#setupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  showFormError(form, "");
  try {
    await afterAuth(await api("setupAdmin", { ...formData(form), date: state.date || todayStr() }));
  } catch (err) { showFormError(form, err.message); }
});

async function loadInit() {
  // 一次取回基本資料與今天的巡堂紀錄，少一次連線
  applyInit(await api("init", { date: state.date || todayStr() }));
}

function applyInit(d) {
  state.user = d.user;
  state.settings = d.settings;
  state.codes = d.codes;
  state.users = d.users;
  state.initDay = d.day || "";
  state.initDayRecords = d.dayRecords || [];
  state.semesters = d.semesters || [];
  state.ttCache = new Map();
  if (d.timetableSemesterId) state.ttCache.set(d.timetableSemesterId, d.timetable);
  state.ttSemId = d.timetableSemesterId || "";
  setTimetable(d.timetable);
}

/** 日期所屬的學期；不在任何學期內時，取開始日在它之前最近的學期。 */
function semesterOf(date) {
  const list = state.semesters;
  return list.find((s) => s.startDate <= date && date <= s.endDate)
    || list.find((s) => s.startDate <= date)
    || list[list.length - 1] || null;
}

/** 切換到某日期所屬學期的課表（需要時向伺服器讀取）。 */
async function useSemesterFor(date) {
  const sem = semesterOf(date);
  const id = sem ? sem.id : "";
  if (id === state.ttSemId) return;
  if (id && !state.ttCache.has(id)) state.ttCache.set(id, await api("getTimetable", { semesterId: id }, { quiet: true }));
  state.ttSemId = id;
  setTimetable(state.ttCache.get(id) || []);
}

function setTimetable(rows) {
  state.tt = new Map();
  let maxP = 0;
  rows.forEach(([wd, p, g, c, teacher, subject]) => {
    state.tt.set(`${wd}|${p}|${g}|${c}`, { teacher, subject });
    if (p > maxP) maxP = p;
  });
  state.classes = rows.length ? classesOf(rows) : [];
  state.hasMorning = rows.some((r) => r[1] === 0);
  if (!state.hasMorning && state.period === 0) state.period = 1;
  state.maxPeriod = maxP || 7;
  state.ttRows = rows;
}

function lookupTT(dateStr, period, grade, classNo) {
  return state.tt.get(`${weekdayOf(dateStr)}|${period}|${grade}|${classNo}`) || null;
}

function enterApp() {
  showView("app");
  const u = state.user;
  $("#topUser").textContent = `${state.settings.schoolName}・${userLabel(u)}`;
  $("[data-admin]").hidden = u.role !== "admin";
  $("#meName").textContent = userLabel(u);
  $("#meInfo").textContent = `帳號：${u.username}・${u.role === "admin" ? "管理員" : "巡堂人員"}`;
  // 換人登入時清掉上一位使用者的畫面狀態
  $$("#adminNav button").forEach((b) => b.classList.toggle("active", b.dataset.sub === "alerts"));
  $$("#tabAdmin .sub").forEach((s) => { s.hidden = s.dataset.sub !== "alerts"; });
  if (u.role === "admin") refreshAlertBadge();
  $("#qUser").innerHTML = "";
  if (!state.date || state.autoDate !== false) { state.date = todayStr(); state.autoDate = true; }
  state.dayRecords = state.initDay === state.date ? state.initDayRecords : [];
  state.dayRecordsDate = state.initDay === state.date ? state.date : "";
  state.freshDay = !!state.dayRecordsDate; // 剛登入時已帶回今天的紀錄，不必再問一次
  state.initDay = "";
  $("#pDate").value = state.date;
  state.period = guessPeriod();
  switchTab("Patrol");
}

/** 依現在時間推算第幾節（放學後停在最後一節）。 */
function periodNow() {
  const d = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const wins = periodWindows();
  const hit = wins.find(([, s, e]) => hm >= s && hm < e);
  const lastP = wins[wins.length - 1];
  let p = hit ? hit[0] : hm >= lastP[2] ? lastP[0] : 1;
  if (p === 0 && !state.hasMorning) p = 1;
  return Math.min(p, state.maxPeriod);
}
function guessPeriod() {
  state.lastAutoPeriod = periodNow();
  return state.lastAutoPeriod;
}

/**
 * 日期與節次跟著時間走：
 * - 打鐘換節時自動跳到新的一節（手動點選的節次，維持到下一次換節）。
 * - 過了午夜自動換成今天（手動選了別的日期時不換）。
 * 每 30 秒檢查一次；手機從背景切回來時也會馬上檢查。
 */
function followClock() {
  if (!state.user || $("#app").hidden || !$("#recSheet").hidden) return;
  const today = todayStr();
  if (state.autoDate && state.date !== today) {
    state.date = today;
    $("#pDate").value = today;
    state.lastAutoPeriod = periodNow();
    state.period = state.lastAutoPeriod;
    if (!$("#tabPatrol").hidden) loadDay(true);
    return;
  }
  const p = periodNow();
  if (state.date === today && p !== state.lastAutoPeriod) {
    state.lastAutoPeriod = p;
    state.period = p;
    if (!$("#tabPatrol").hidden) { renderPatrol(); toast(`已切換到${periodLabel(p)}`); }
  }
}
setInterval(followClock, 30000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) followClock(); });

/* ---------------- 分頁切換 ---------------- */

function switchTab(name) {
  $$(".tab").forEach((t) => { t.hidden = t.id !== "tab" + name; });
  $$("#tabbar button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  window.scrollTo(0, 0);
  if (name === "Patrol") loadDay(true);
  if (name === "Mine") loadMine();
  if (name === "Admin") switchSub($("#adminNav .active")?.dataset.sub || "alerts");
}

$("#tabbar").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (b) switchTab(b.dataset.tab);
});

/* ---------------- 巡堂 ---------------- */

$("#pDate").addEventListener("change", (e) => {
  state.date = e.target.value || todayStr();
  state.autoDate = state.date === todayStr();
  loadDay(true);
});

async function loadDay(force) {
  if (state.freshDay) { state.freshDay = false; force = false; }
  if (force || state.dayRecordsDate !== state.date) {
    try { await useSemesterFor(state.date); } catch (err) { toast(err.message, true); }
    renderPatrol();
    try {
      state.dayRecords = await api("getDay", { date: state.date }, { quiet: state.dayRecords.length > 0 });
      state.dayRecordsDate = state.date;
    } catch (err) { toast(err.message, true); }
  }
  renderPatrol();
}

// 預設值班：依帳號職稱自動對應（職稱在「設定」修改）；管理員在「值班」頁手動指定的人優先。
function dutyTitle(weekday) {
  const list = splitList(state.settings.dutyTitles ?? "教務主任,總務主任,輔導主任,學務主任,教學組長");
  return list[weekday - 1] || "";
}

function dutyUser(weekday) {
  let duty = {};
  try { duty = JSON.parse(state.settings.duty || "{}"); } catch (e) { /* ignore */ }
  const active = state.users.filter((u) => u.active);
  return active.find((u) => u.id === duty[weekday])
    || (dutyTitle(weekday) && active.find((u) => u.title === dutyTitle(weekday)))
    || null;
}

function recordsFor(period) {
  return state.dayRecords.filter((r) => r.date === state.date && r.period === period);
}

function recordForClass(period, grade, classNo) {
  const list = recordsFor(period).filter((r) => r.grade === grade && r.classNo === classNo);
  return list.find((r) => r.userId === state.user.id) || list[0] || null;
}

function renderPatrol() {
  const wd = weekdayOf(state.date);
  $("#pWeekday").textContent = "週" + WEEKDAY_NAMES[wd];
  const sem = semesterOf(state.date);
  $("#pSemester").textContent = sem ? sem.label : "尚未設定學期";
  const duty = dutyUser(wd);
  const dutyEl = $("#pDuty");
  if (wd === 0 || wd === 6) {
    dutyEl.textContent = "假日沒有課表資料";
    dutyEl.className = "duty other";
  } else if (duty) {
    const mine = duty.id === state.user.id;
    dutyEl.innerHTML = `本日值班：<strong>${esc(userLabel(duty))}</strong>${mine ? "" : "（您目前為代巡，紀錄會記在您的名下）"}`;
    dutyEl.className = mine ? "duty" : "duty other";
  } else {
    dutyEl.textContent = "本日未設定值班人員";
    dutyEl.className = "duty";
  }

  const periodsEl = $("#pPeriods");
  const plist = Array.from({ length: state.maxPeriod }, (_, i) => i + 1);
  if (state.hasMorning) plist.unshift(0);
  periodsEl.style.gridTemplateColumns = `repeat(${plist.length}, 1fr)`;
  periodsEl.innerHTML = plist.map((p) => {
    const n = new Set(recordsFor(p).map((r) => `${r.grade}-${r.classNo}`)).size;
    const big = p === 0 ? '<span class="pm">早修</span>' : p;
    return `<button data-p="${p}" class="${p === state.period ? "active" : ""}">${big}<small>${n ? n + " 班" : p === 0 ? "&nbsp;" : "節"}</small></button>`;
  }).join("");

  const grid = $("#pGrid");
  if (!state.classes.length) {
    grid.innerHTML = `<div class="card empty">這個學期還沒有匯入課表。${state.user.role === "admin" ? "請到「管理 → 學期與課表」匯入。" : "請管理員先匯入課表。"}</div>`;
    $("#pProgress").textContent = "";
    $("#pBar").style.width = "0%";
    $("#pDone").hidden = true;
    $("#pBulk").hidden = true;
    return;
  }

  let withClass = 0, doneWithClass = 0;
  const grades = new Map();
  state.classes.forEach((c) => {
    if (!grades.has(c.grade)) grades.set(c.grade, []);
    grades.get(c.grade).push(c);
  });
  let html = "";
  grades.forEach((list, g) => {
    html += `<div class="grade${g === SPECIAL_GRADE ? " special" : ""}"><div class="grade-title">${gradeTitle(g)}</div><div class="classes">`;
    list.forEach((c) => {
      const tt = lookupTT(state.date, state.period, c.grade, c.classNo);
      const rec = recordForClass(state.period, c.grade, c.classNo);
      if (tt) { withClass++; if (rec) doneWithClass++; }
      let cls = "cls", sub = tt ? tt.subject : "無課", mark = "";
      if (rec) {
        const flag = isFlagged(rec);
        cls += flag ? " flag" : " done";
        sub = flag ? flagText(rec) : codesOf(rec).join(" ") || "已記錄";
        mark = flag ? "⚠" : "✓";
      } else if (!tt) cls += " noclass";
      html += `<button class="${cls}" data-g="${c.grade}" data-c="${c.classNo}"><div class="cn">${className(c.grade, c.classNo)}</div><div class="cs">${esc(sub)}</div>${mark ? `<span class="mark">${mark}</span>` : ""}</button>`;
    });
    html += "</div></div>";
  });
  grid.innerHTML = html;
  $("#pProgress").textContent = `${periodLabel(state.period)}：本節有課 ${withClass} 班，已記錄 ${doneWithClass} 班`;
  $("#pBar").style.width = withClass ? `${Math.round((doneWithClass / withClass) * 100)}%` : "0%";
  const remaining = withClass - doneWithClass;
  $("#pDone").hidden = !(withClass && remaining <= 0);
  $("#pBulk").hidden = remaining <= 0;
  $("#pBulk").textContent = `其餘 ${remaining} 個有課班級全部記為正常（${defaultCodes().join("、")}）`;
}

$("#pPeriods").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-p]");
  if (!b) return;
  state.period = Number(b.dataset.p);
  renderPatrol();
});

$("#pGrid").addEventListener("click", (e) => {
  const b = e.target.closest("button.cls");
  if (!b) return;
  const grade = Number(b.dataset.g), classNo = Number(b.dataset.c);
  const rec = recordForClass(state.period, grade, classNo);
  if (rec && rec.userId !== state.user.id && state.user.role !== "admin") {
    toast(`此班本節已由 ${rec.userName} 記錄`);
    return;
  }
  const tt = lookupTT(state.date, state.period, grade, classNo);
  openRecordForm(rec || {
    date: state.date, period: state.period, grade, classNo,
    subject: tt ? tt.subject : "", teacher: tt ? tt.teacher : "",
    codes: defaultCodes().join(","), fact: "", note: "", liaison: "",
  }, () => renderPatrol());
});

function defaultCodes() {
  const out = [];
  ["A", "B"].forEach((cat) => {
    const c = state.codes.find((x) => x.category === cat && isNormalCode(x.code)) || state.codes.find((x) => x.category === cat);
    if (c) out.push(c.code);
  });
  return out;
}

function composeFact(codes) {
  return codes.map((c) => state.codes.find((x) => x.code === c)?.fact).filter(Boolean).join("\n");
}

$("#pBulk").addEventListener("click", async () => {
  const codes = defaultCodes();
  const targets = state.classes.filter((c) =>
    lookupTT(state.date, state.period, c.grade, c.classNo) && !recordForClass(state.period, c.grade, c.classNo));
  if (!targets.length) return;
  const names = targets.map((c) => className(c.grade, c.classNo)).join("、");
  if (!confirm(`將${periodLabel(state.period)}以下 ${targets.length} 個班級記為「${codes.join("、")}」：\n${names}\n\n確定嗎？`)) return;
  const records = targets.map((c) => {
    const tt = lookupTT(state.date, state.period, c.grade, c.classNo);
    return {
      date: state.date, period: state.period, grade: c.grade, classNo: c.classNo,
      subject: tt.subject, teacher: tt.teacher, codes, fact: composeFact(codes), note: "", liaison: [],
    };
  });
  try {
    const saved = await api("saveRecords", { records });
    mergeDayRecords(saved);
    renderPatrol();
    toast(`已記錄 ${saved.length} 個班級`);
  } catch (err) { toast(err.message, true); }
});

function mergeDayRecords(saved) {
  saved.forEach((r) => {
    const i = state.dayRecords.findIndex((x) => x.id === r.id);
    if (i >= 0) state.dayRecords[i] = r; else if (r.date === state.dayRecordsDate) state.dayRecords.push(r);
  });
}

/* ---------------- 紀錄表單 ---------------- */

function openRecordForm(rec, onDone) {
  const codes = codesOf(rec);
  state.form = {
    rec, onDone,
    codes: new Set(codes),
    liaison: new Set((rec.liaison || "").split(",").filter(Boolean)),
    autoFact: !rec.id || rec.fact === composeFact(codes),
  };
  const wd = weekdayOf(rec.date);
  $("#fTitle").textContent = `${className(rec.grade, rec.classNo)}　${periodLabel(rec.period)}`;
  $("#fSub").textContent = `${rec.date.slice(5).replace("-", "/")}（${WEEKDAY_NAMES[wd]}）${rec.id && rec.userId !== state.user.id ? "・巡堂人員：" + rec.userName : ""}`;
  const orig = lookupTT(rec.date, rec.period, rec.grade, rec.classNo);
  state.form.orig = orig || { subject: "", teacher: "" };
  state.form.status = rec.status || "";
  $("#fSubject").value = rec.subject || "";
  $("#fTeacher").value = rec.teacher || "";
  renderStatus();
  $("#fNote").value = rec.note || "";
  $("#fFact").value = rec.id ? rec.fact : composeFact(codes);
  $("#fDelete").hidden = !rec.id;
  $("#fError").textContent = "";
  renderFormChips();
  $("#recSheet").hidden = false;
}

function renderFormChips() {
  const f = state.form;
  const cats = [["A", "教學（A 類，擇一）"], ["B", "學生（B 類，擇一）"], ["C", "其他狀況（C 類，可複選）"]];
  const known = new Set(cats.map((c) => c[0]));
  const extraCats = [...new Set(state.codes.map((c) => c.category))].filter((c) => !known.has(c));
  extraCats.forEach((c) => cats.push([c, `${c} 類（可複選）`]));
  $("#fCodes").innerHTML = cats.map(([cat, title]) => {
    const list = state.codes.filter((c) => c.category === cat);
    if (!list.length) return "";
    return `<div class="code-group"><div class="field-label">${esc(title)}</div><div class="chips grid3">${list.map((c) =>
      `<button type="button" class="chip code${f.codes.has(c.code) ? " on" : ""}${isNormalCode(c.code) ? "" : " bad"}" data-code="${esc(c.code)}" data-cat="${esc(cat)}"><b>${esc(c.code)}</b><span>${esc(c.fact || c.label)}</span></button>`
    ).join("")}</div></div>`;
  }).join("");
  const opts = (state.settings.liaisonOptions || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  $("#fLiaison").innerHTML = opts.map((o) =>
    `<button type="button" class="chip${f.liaison.has(o) ? " on" : ""}" data-l="${esc(o)}">${esc(o)}</button>`).join("");
}

/* 上課狀況：照課表／代課／已調課 */
function renderStatus() {
  const f = state.form, st = f.status;
  $$("#fStatus [data-st]").forEach((b) => b.classList.toggle("on", b.dataset.st === st));
  $("#fSubjectLabel").textContent = st === "swap" ? "調課後的科目" : "上課科目";
  $("#fTeacherLabel").textContent = st === "sub" ? "代課教師" : st === "swap" ? "調課後的教師" : "任課教師";
  $("#fTeacher").placeholder = st === "sub" ? "代課老師姓名（不知道可留空）" : "";
  const o = f.orig;
  $("#fOrig").hidden = !st || !(o.subject || o.teacher);
  $("#fOrig").textContent = `原課表：${o.subject || "—"}／${o.teacher || "—"}`;
}
$("#fStatus").addEventListener("click", (e) => {
  const b = e.target.closest("[data-st]");
  if (!b) return;
  const f = state.form, st = b.dataset.st;
  if (st === f.status) return;
  f.status = st;
  if (st === "") { $("#fSubject").value = f.orig.subject; $("#fTeacher").value = f.orig.teacher; }
  if (st === "sub") { if (!$("#fSubject").value) $("#fSubject").value = f.orig.subject; $("#fTeacher").value = ""; $("#fTeacher").focus(); }
  if (st === "swap") { $("#fSubject").value = ""; $("#fTeacher").value = ""; $("#fSubject").focus(); }
  renderStatus();
});

$("#fCodes").addEventListener("click", (e) => {
  const b = e.target.closest("[data-code]");
  if (!b) return;
  const f = state.form;
  const code = b.dataset.code, cat = b.dataset.cat;
  const single = cat === "A" || cat === "B";
  if (f.codes.has(code)) {
    f.codes.delete(code);
  } else {
    if (single) state.codes.filter((c) => c.category === cat).forEach((c) => f.codes.delete(c.code));
    f.codes.add(code);
  }
  if (f.autoFact) $("#fFact").value = composeFact(orderedCodes(f.codes));
  renderFormChips();
});

$("#fFact").addEventListener("input", () => { state.form.autoFact = false; });

$("#fLiaison").addEventListener("click", (e) => {
  const b = e.target.closest("[data-l]");
  if (!b) return;
  const s = state.form.liaison;
  s.has(b.dataset.l) ? s.delete(b.dataset.l) : s.add(b.dataset.l);
  renderFormChips();
});

function orderedCodes(set) {
  return state.codes.map((c) => c.code).filter((c) => set.has(c));
}

$("#fSave").addEventListener("click", async () => {
  const f = state.form;
  const codes = orderedCodes(f.codes);
  if (!codes.length) { $("#fError").textContent = "請至少選擇一個事實代碼"; return; }
  if (codes.some((c) => !isNormalCode(c)) && !$("#fNote").value.trim()) {
    if (!confirm("您選了需關注的代碼，但沒有填寫備註。\n建議記錄對象、時間、地點與處理情形。\n\n仍要直接儲存嗎？")) return;
  }
  const rec = {
    id: f.rec.id || undefined,
    date: f.rec.date, period: f.rec.period, grade: f.rec.grade, classNo: f.rec.classNo,
    subject: $("#fSubject").value, teacher: $("#fTeacher").value, status: f.status,
    codes, fact: $("#fFact").value, note: $("#fNote").value, liaison: [...f.liaison],
  };
  try {
    const saved = await api("saveRecords", { records: [rec] });
    mergeDayRecords(saved);
    closeSheet("#recSheet");
    toast(`已儲存 ${className(rec.grade, rec.classNo)}`);
    f.onDone && f.onDone(saved[0]);
  } catch (err) { $("#fError").textContent = err.message; }
});

$("#fDelete").addEventListener("click", async () => {
  const f = state.form;
  if (!confirm(`確定刪除 ${className(f.rec.grade, f.rec.classNo)} ${periodLabel(f.rec.period)}的紀錄？`)) return;
  try {
    await api("deleteRecord", { id: f.rec.id, date: f.rec.date });
    state.dayRecords = state.dayRecords.filter((r) => r.id !== f.rec.id);
    closeSheet("#recSheet");
    toast("已刪除");
    f.onDone && f.onDone(null);
  } catch (err) { $("#fError").textContent = err.message; }
});

function closeSheet(sel) { $(sel).hidden = true; }
$$(".sheet-backdrop").forEach((bd) => {
  bd.addEventListener("click", (e) => {
    if (e.target === bd || e.target.closest("[data-close]")) bd.hidden = true;
  });
});

/* ---------------- 紀錄清單（我的紀錄／紀錄查詢） ---------------- */

function renderRecordList(container, records, { showUser = false } = {}) {
  if (!records.length) { container.innerHTML = `<div class="card empty">沒有紀錄</div>`; return; }
  const byDate = new Map();
  records.forEach((r) => {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  });
  let html = "";
  [...byDate.keys()].sort().reverse().forEach((d) => {
    const list = byDate.get(d);
    html += `<div class="day-group"><div class="day-title">${d.slice(5).replace("-", "/")}（${WEEKDAY_NAMES[weekdayOf(d)]}）・${list.length} 筆</div>`;
    list.forEach((r) => {
      const extra = [r.note, r.liaison ? "會辦：" + r.liaison.replace(/,/g, "、") : ""].filter(Boolean).join("　");
      html += `<div class="rec${isFlagged(r) ? " flag" : ""}" data-id="${esc(r.id)}">
        <div class="rc">${className(r.grade, r.classNo)}<div class="rm">${periodLabel(r.period, true)}</div></div>
        <div class="rd"><div>${esc(codesOf(r).join(" "))}　${esc(r.subject)}　${esc(teacherText(r))}</div>
        ${extra ? `<div class="rm">${esc(extra)}</div>` : ""}
        ${showUser ? `<div class="rm">${esc(r.userName)}</div>` : ""}</div></div>`;
    });
    html += "</div>";
  });
  container.innerHTML = html;
  container.onclick = (e) => {
    const el = e.target.closest(".rec");
    if (!el) return;
    const rec = records.find((r) => r.id === el.dataset.id);
    if (rec.userId !== state.user.id && state.user.role !== "admin") return;
    openRecordForm(rec, (saved) => {
      const i = records.findIndex((r) => r.id === rec.id);
      if (saved) records[i] = saved; else records.splice(i, 1);
      renderRecordList(container, records, { showUser });
      state.dayRecordsDate = "";
    });
  };
}

$("#mMonth").addEventListener("change", loadMine);
async function loadMine() {
  if (!$("#mMonth").value) $("#mMonth").value = thisMonth();
  try {
    const recs = await api("listRecords", monthRange($("#mMonth").value));
    renderRecordList($("#mList"), recs);
  } catch (err) { toast(err.message, true); }
}

/* ---------------- 管理 ---------------- */

$("#adminNav").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-sub]");
  if (b) switchSub(b.dataset.sub);
});

function switchSub(name) {
  $$("#adminNav button").forEach((b) => b.classList.toggle("active", b.dataset.sub === name));
  $$("#tabAdmin .sub").forEach((s) => { s.hidden = s.dataset.sub !== name; });
  ({ alerts: loadAlerts, report: initReport, records: loadQuery, history: initHistory, users: loadUsers, duty: renderDuty, timetable: renderSemesters, settings: renderSettings })[name]();
}

/* ---------------- 需關注 ---------------- */

const SEEN_KEY = "patrol.seenAlerts";
function seenAlerts() {
  try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || "[]")); } catch (e) { return new Set(); }
}
function markAlertsSeen(recs) {
  const seen = seenAlerts();
  recs.forEach((r) => seen.add(r.id));
  localStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-500)));
}
function daysAgo(n) {
  const d = new Date(); d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 管理分頁上的紅點：近 14 天還沒看過的需關注紀錄數。背景讀取，不影響開啟速度。 */
async function refreshAlertBadge() {
  try {
    const recs = (await api("listRecords", { from: daysAgo(14), to: todayStr() }, { quiet: true })).filter(isFlagged);
    const seen = seenAlerts();
    setAlertBadge(recs.filter((r) => !seen.has(r.id)).length);
  } catch (e) { /* 只是提示，失敗就不顯示 */ }
}
function setAlertBadge(n) {
  $$("[data-badge]").forEach((el) => { el.textContent = n > 99 ? "99+" : n; el.hidden = !n; });
}

function alertRange() {
  const v = $("#aRange").value;
  if (v === "month") return [`${thisMonth()}-01`, todayStr()];
  if (v === "sem") { const s = semesterOf(todayStr()); return s ? [s.startDate, s.endDate] : [daysAgo(180), todayStr()]; }
  return [daysAgo(Number(v)), todayStr()];
}

async function loadAlerts() {
  const [from, to] = alertRange();
  try {
    const recs = (await api("listRecords", { from, to })).filter(isFlagged)
      .sort((a, b) => (a.date === b.date ? b.period - a.period : a.date < b.date ? 1 : -1));
    const seen = seenAlerts();
    $("#aCount").textContent = recs.length ? `共 ${recs.length} 筆需關注` : "";
    $("#aList").innerHTML = recs.map((r) => {
      const isNew = !seen.has(r.id);
      const flags = codesOf(r).filter((c) => !isNormalCode(c)).map((c) => `<span class="alert-code">${esc(c)} ${esc(state.codes.find((x) => x.code === c)?.fact || "")}</span>`).join("");
      return `<div class="card alert-item${isNew ? " new" : ""}" data-id="${esc(r.id)}">
        <div class="alert-head"><strong>${className(r.grade, r.classNo)}</strong>　${r.date.slice(5).replace("-", "/")}（${WEEKDAY_NAMES[weekdayOf(r.date)]}）${periodLabel(r.period)}
          ${isNew ? '<span class="tag new">新</span>' : ""}</div>
        <div class="muted">${esc(r.subject)}　${esc(teacherText(r))}</div>
        <div class="alert-codes">${flags}</div>
        ${r.note ? `<div class="alert-note">${esc(r.note)}</div>` : '<div class="muted">（未填備註）</div>'}
        <div class="muted">${r.liaison ? `會辦：${esc(r.liaison.replace(/,/g, "、"))}　` : ""}巡堂：${esc(r.userName)}</div>
      </div>`;
    }).join("") || `<div class="card empty">🐬 這段期間沒有需關注的紀錄</div>`;
    $("#aList").onclick = (e) => {
      const el = e.target.closest(".alert-item");
      if (!el) return;
      const rec = recs.find((r) => r.id === el.dataset.id);
      openRecordForm(rec, () => { state.dayRecordsDate = ""; loadAlerts(); });
    };
    markAlertsSeen(recs);
    refreshAlertBadge();
  } catch (err) { toast(err.message, true); }
}
$("#aRange").addEventListener("change", loadAlerts);

function userOptions(includeAll, allLabel, includeInactive = false) {
  const list = state.users.filter((u) => u.active || includeInactive);
  return (includeAll ? `<option value="">${allLabel}</option>` : "") +
    list.map((u) => `<option value="${esc(u.id)}">${esc(userLabel(u))}</option>`).join("");
}

/* 紀錄查詢 */
function initQueryFilters() {
  if (!$("#qMonth").value) $("#qMonth").value = thisMonth();
  if (!$("#qUser").options.length) $("#qUser").innerHTML = userOptions(true, "全部人員");
}
["#qMonth", "#qUser", "#qAbnormal"].forEach((s) => $(s).addEventListener("change", loadQuery));
async function loadQuery() {
  initQueryFilters();
  try {
    let recs = await api("listRecords", { ...monthRange($("#qMonth").value), userId: $("#qUser").value });
    if ($("#qAbnormal").checked) recs = recs.filter(isFlagged);
    renderRecordList($("#qList"), recs, { showUser: true });
  } catch (err) { toast(err.message, true); }
}

/* 帳號 */
let usersCache = [];
function renderSignup() {
  const code = state.settings.signupCode || "";
  $("#uSignup").value = code;
  $("#uSignupState").innerHTML = code
    ? `<span class="tag ok">開放中</span> 登入畫面會出現「我要註冊」，輸入註冊碼「${esc(code)}」即可自己建立帳號。`
    : `<span class="tag off">未開放</span> 填入註冊碼並儲存後，其他主任就能自己設定帳號密碼。`;
}
$("#uSignupSave").addEventListener("click", async () => {
  const code = $("#uSignup").value.trim();
  if (code && code.length < 4) { toast("註冊碼至少 4 個字", true); return; }
  try {
    state.settings = await api("saveSettings", { signupCode: code });
    renderSignup();
    toast(code ? "已開放自行註冊" : "已關閉自行註冊");
  } catch (err) { toast(err.message, true); }
});
$("#uSignupOff").addEventListener("click", () => { $("#uSignup").value = ""; $("#uSignupSave").click(); });

async function loadUsers() {
  renderSignup();
  try {
    usersCache = await api("listUsers");
    $("#uList").innerHTML = usersCache.map((u) => `
      <div class="list-item">
        <div><strong>${esc(u.name)}</strong>${u.title ? `　${esc(u.title)}` : ""}
          ${u.role === "admin" ? '<span class="tag admin">管理員</span>' : ""}${u.active ? "" : '<span class="tag off">停用</span>'}
          <div class="muted">帳號：${esc(u.username)}</div></div>
        <button class="btn sm" data-uid="${esc(u.id)}">編輯</button>
      </div>`).join("") || `<div class="empty">尚無帳號</div>`;
  } catch (err) { toast(err.message, true); }
}

$("#uAdd").addEventListener("click", () => openUserForm(null));
$("#uList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-uid]");
  if (b) openUserForm(usersCache.find((u) => u.id === b.dataset.uid));
});

let editingUser = null;
function openUserForm(u) {
  editingUser = u;
  const form = $("#userForm");
  form.reset();
  showFormError(form, "");
  $("#uTitle").textContent = u ? "編輯帳號" : "新增帳號";
  $("#uPwLabel").textContent = u ? "重設密碼（不改請留空）" : "密碼（至少 6 字元）";
  const self = u && u.id === state.user.id;
  $("#uActiveWrap").hidden = !u || self;
  $("#uRoleNote").hidden = self;
  if (u) {
    form.username.value = u.username;
    form.name.value = u.name;
    form.title.value = u.title;
    form.active.checked = u.active;
  }
  $("#userSheet").hidden = false;
}

$("#userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const d = formData(form);
  const payload = { ...d, active: editingUser ? form.active.checked : true };
  if (editingUser) payload.id = editingUser.id;
  if (!payload.password) delete payload.password;
  try {
    await api("saveUser", payload);
    closeSheet("#userSheet");
    toast("已儲存帳號");
    await loadUsers();
    state.users = (await api("init", {}, { quiet: true })).users;
    $("#qUser").innerHTML = "";
  } catch (err) { showFormError(form, err.message); }
});

/* 值班 */
function renderDuty() {
  const titles = [1, 2, 3, 4, 5].map((d) => `${WEEKDAY_NAMES[d]}：${dutyTitle(d) || "未設定"}`).join("、");
  $("#dHint").textContent = `系統會依帳號的職稱自動排好（${titles}；職稱可在「設定」修改）。要換人時直接在下面改選，按「儲存值班表」即可。其他人也可以代巡，紀錄會記在實際登入的人名下。`;
  $("#dList").innerHTML = [1, 2, 3, 4, 5].map((wd) => `
    <label>星期${WEEKDAY_NAMES[wd]}${dutyTitle(wd) ? `（預設：${esc(dutyTitle(wd))}）` : ""}<select data-wd="${wd}"><option value="">（未指定）</option>${userOptions(false)}</select></label>`).join("");
  $$("#dList select").forEach((s) => { s.value = dutyUser(Number(s.dataset.wd))?.id || ""; });
}

$("#dSave").addEventListener("click", async () => {
  const duty = {};
  $$("#dList select").forEach((s) => { if (s.value) duty[s.dataset.wd] = s.value; });
  try {
    state.settings = await api("saveSettings", { duty: JSON.stringify(duty) });
    toast("已儲存值班表");
  } catch (err) { toast(err.message, true); }
});

/* 設定 */
function renderSettings() {
  const s = state.settings;
  $("#sSchool").value = s.schoolName || "";
  $("#sNotes").value = s.reportNotes || "";
  $("#sSign").value = s.signTitles || "";
  $("#sLiaison").value = s.liaisonOptions || "";
  $("#sSpecial").value = s.specialClasses || "";
  $("#sPeriods").value = s.periodTimes || FALLBACK_PERIOD_TIMES;
  $("#sDutyTitles").value = s.dutyTitles ?? "";
  renderCodeEditor(state.codes);
}

$("#sSave").addEventListener("click", async () => {
  const bad = $("#sPeriods").value.split("\n").filter((l) => l.trim() && !parsePeriodTimes(l).length);
  if (bad.length) { toast(`上下課時間看不懂：「${bad[0].trim()}」，請寫成「1 08:40-09:20」`, true); return; }
  try {
    state.settings = await api("saveSettings", {
      schoolName: $("#sSchool").value.trim(),
      reportNotes: $("#sNotes").value.trim(), signTitles: $("#sSign").value.trim(), liaisonOptions: $("#sLiaison").value.trim(),
      specialClasses: $("#sSpecial").value.trim(),
      periodTimes: $("#sPeriods").value.trim(), dutyTitles: $("#sDutyTitles").value.trim(),
    });
    $("#topUser").textContent = `${state.settings.schoolName}・${userLabel(state.user)}`;
    toast("已儲存設定");
  } catch (err) { toast(err.message, true); }
});

function renderCodeEditor(codes, sort = true) {
  if (sort) codes = [...codes].sort(compareCodes); // 打開與儲存後依代碼排序；新增中的列不移動
  $("#cList").innerHTML = `<div class="code-edit muted"><span>代碼</span><span>說明（報表下方）</span><span>記錄文字</span><span>正常</span><span></span></div>` +
    codes.map((c) => `<div class="code-edit">
      <input data-k="code" value="${esc(c.code)}"><input data-k="label" value="${esc(c.label)}"><input data-k="fact" value="${esc(c.fact)}">
      <input type="checkbox" data-k="normal" title="正常（不勾＝需關注）"${(typeof c.normal === "boolean" ? c.normal : isNormalCode(c.code)) ? " checked" : ""}>
      <button class="icon-btn" data-del title="刪除">✕</button></div>`).join("");
}
function readCodeEditor() {
  return $$("#cList .code-edit").filter((row) => $("input", row)).map((row) => {
    const o = {};
    $$("input", row).forEach((i) => { o[i.dataset.k] = i.type === "checkbox" ? i.checked : i.value.trim(); });
    o.category = (o.code[0] || "").toUpperCase();
    return o;
  });
}
$("#cList").addEventListener("click", (e) => {
  if (e.target.closest("[data-del]")) e.target.closest(".code-edit").remove();
});
/** 事實代碼依類別（A、B、C…）再依編號排序，A-10 排在 A-9 後面。 */
function compareCodes(a, b) {
  const pa = /^([A-Za-z]*)\D*(\d*)/.exec(a.code || ""), pb = /^([A-Za-z]*)\D*(\d*)/.exec(b.code || "");
  const ca = pa[1].toUpperCase(), cb = pb[1].toUpperCase();
  if (ca !== cb) return ca < cb ? -1 : 1;
  const na = pa[2] === "" ? Infinity : Number(pa[2]), nb = pb[2] === "" ? Infinity : Number(pb[2]);
  if (na !== nb) return na - nb;
  return (a.code || "").localeCompare(b.code || "");
}
$("#cAdd").addEventListener("click", () => {
  renderCodeEditor([...readCodeEditor(), { code: "", label: "", fact: "" }], false);
});
$("#cSave").addEventListener("click", async () => {
  try {
    const codes = readCodeEditor().filter((c) => c.code || c.label).sort(compareCodes);
    state.codes = await api("saveCodes", { codes });
    renderCodeEditor(state.codes);
    toast("已儲存事實代碼");
  } catch (err) { toast(err.message, true); }
});

/* ---------------- 課表匯入 ---------------- */

const CN_NUM = { "零": 0, "〇": 0, "一": 1, "二": 2, "兩": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10, "日": 7, "天": 7 };
function parseNum(s) {
  s = String(s ?? "").trim();
  const m = s.match(/\d+/);
  if (m) return Number(m[0]);
  const chars = s.replace(/[第週周星期年級班節禮拜]/g, "");
  if (!chars) return NaN;
  if (chars === "十") return 10;
  if (chars.startsWith("十")) return 10 + (CN_NUM[chars[1]] || 0);
  if (chars.length === 2 && chars[1] === "十") return CN_NUM[chars[0]] * 10;
  if (chars.length === 3 && chars[1] === "十") return CN_NUM[chars[0]] * 10 + CN_NUM[chars[2]];
  return CN_NUM[chars[0]] ?? NaN;
}
function parseWeekday(s) {
  const t = String(s ?? "").trim().toLowerCase();
  const en = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].findIndex((d) => t.startsWith(d));
  if (en >= 0) return en;
  return parseNum(t);
}

function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}

function decodeText(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, ""); }
  catch (e) { return new TextDecoder("big5").decode(buf); }
}

function loadSheetJS() {
  if (window.XLSX) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("無法載入 Excel 讀取元件，請改用 CSV 檔"));
    document.head.appendChild(s);
  });
}

const TT_FIELDS = [
  ["weekday", /星期|週次|週別|weekday|day/i, "星期"],
  ["period", /節/, "節次"],
  ["grade", /年級/, "年級"],
  ["classNo", /班/, "班級"],
  ["teacher", /教師|老師|teacher/i, "教師姓名"],
  ["subject", /課程|科目|課名|subject/i, "課程名稱"],
];

function parseTimetable(rows) {
  const header = rows[0].map((h) => String(h).trim());
  const idx = {}, used = new Set();
  TT_FIELDS.forEach(([key, re]) => {
    const i = header.findIndex((h, j) => !used.has(j) && re.test(h));
    if (i >= 0) { idx[key] = i; used.add(i); }
  });
  const missing = TT_FIELDS.filter(([k]) => idx[k] === undefined).map((f) => f[2]);
  if (missing.length) throw new Error(`找不到這些欄位：${missing.join("、")}。目前的表頭是：${header.join("、")}`);
  const out = [], errors = [], seen = new Map();
  rows.slice(1).forEach((r, n) => {
    const wd = parseWeekday(r[idx.weekday]), g = parseNum(r[idx.grade]), c = parseNum(r[idx.classNo]);
    const p = /早/.test(String(r[idx.period] ?? "")) ? 0 : parseNum(r[idx.period]);
    if (!(wd >= 1 && wd <= 5) || !(p >= 0 && p <= 10) || !(g >= 1) || !(c >= 1)) {
      errors.push(`第 ${n + 2} 列：${r.join(" / ")}`);
      return;
    }
    const key = `${wd}|${p}|${g}|${c}`;
    const teacher = String(r[idx.teacher] ?? "").trim(), subject = String(r[idx.subject] ?? "").trim();
    if (seen.has(key)) {
      // 同一班同一節有兩筆（例如分組上課）：合併教師與科目。
      const prev = out[seen.get(key)];
      if (teacher && !prev[4].split("、").includes(teacher)) prev[4] += "、" + teacher;
      if (subject && !prev[5].split("、").includes(subject)) prev[5] += "、" + subject;
      return;
    }
    seen.set(key, out.length);
    out.push([wd, p, g, c, teacher, subject]);
  });
  return { rows: out, errors };
}

$("#tFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const prev = $("#tPreview");
  prev.innerHTML = "";
  try {
    const buf = await file.arrayBuffer();
    let rows;
    if (/\.xlsx?$/i.test(file.name)) {
      await loadSheetJS();
      const wb = window.XLSX.read(buf, { type: "array" });
      rows = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", raw: false });
    } else {
      rows = parseCSV(decodeText(buf));
    }
    if (rows.length < 2) throw new Error("檔案沒有資料");
    const result = parseTimetable(rows);
    state.timetablePending = result.rows;
    const classes = new Map();
    result.rows.forEach(([, , g, c]) => classes.set(`${g}-${c}`, g));
    const perGrade = {};
    classes.forEach((g) => { perGrade[g] = (perGrade[g] || 0) + 1; });
    prev.innerHTML = `
      <p>讀取到 <strong>${result.rows.length}</strong> 筆課程、<strong>${classes.size}</strong> 個班級：
      ${Object.keys(perGrade).sort().map((g) => `${GRADE_NAMES[g] || g}年級 ${perGrade[g]} 班`).join("、")}</p>
      <table class="simple"><tr><th>星期</th><th>節</th><th>班級</th><th>科目</th><th>教師</th></tr>
      ${result.rows.slice(0, 5).map((r) => `<tr><td>${WEEKDAY_NAMES[r[0]]}</td><td>${r[1]}</td><td>${r[2]}-${r[3]}</td><td>${esc(r[5])}</td><td>${esc(r[4])}</td></tr>`).join("")}
      <tr><td colspan="5" class="muted">…（只顯示前 5 筆）</td></tr></table>
      ${result.errors.length ? `<p class="form-error">有 ${result.errors.length} 列無法辨識，將略過：<br>${result.errors.slice(0, 5).map(esc).join("<br>")}</p>` : ""}
      <button class="btn primary block" id="tConfirm">確認匯入到「${esc(semLabel($("#tSem").value))}」（取代該學期課表）</button>`;
  } catch (err) {
    state.timetablePending = null;
    prev.innerHTML = `<p class="form-error">${esc(err.message)}</p>`;
  }
});

$("#tPreview").addEventListener("click", async (e) => {
  if (!e.target.closest("#tConfirm") || !state.timetablePending) return;
  const semesterId = $("#tSem").value;
  try {
    const r = await api("importTimetable", { semesterId, rows: state.timetablePending });
    state.semesters = r.semesters;
    state.ttCache.set(semesterId, state.timetablePending);
    if (semesterId === state.ttSemId) setTimetable(state.timetablePending);
    state.timetablePending = null;
    $("#tPreview").innerHTML = `<p>✓ 已匯入 ${r.lessons} 筆課程到「${esc(semLabel(semesterId))}」。</p>`;
    $("#tFile").value = "";
    renderSemesters();
  } catch (err) { toast(err.message, true); }
});

/* ---------------- 學期 ---------------- */

function semLabel(id) { return state.semesters.find((s) => s.id === id)?.label || ""; }
function semOptions(selected) {
  return state.semesters.map((s) => `<option value="${esc(s.id)}"${s.id === selected ? " selected" : ""}>${esc(s.label)}</option>`).join("");
}
function rocRange(from, to) {
  const f = (d) => `${Number(d.slice(0, 4)) - 1911}/${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
  return `${f(from)}～${f(to)}`;
}

function renderSemesters() {
  const cur = semesterOf(todayStr());
  $("#semList").innerHTML = state.semesters.map((s) => `
    <div class="list-item">
      <div><strong>${esc(s.label)}</strong>${cur && cur.id === s.id ? '<span class="tag admin">本學期</span>' : ""}
        <div class="muted">${rocRange(s.startDate, s.endDate)}・課表 ${s.lessons ? `${s.lessons} 筆` : '<span class="warn">尚未匯入</span>'}</div></div>
      <button class="btn sm" data-sem="${esc(s.id)}">編輯</button>
    </div>`).join("") || `<div class="empty">尚無學期</div>`;
  const keep = $("#tSem").value || (cur && cur.id);
  $("#tSem").innerHTML = semOptions(keep);
  const keepView = $("#tViewSem").value || (cur && cur.id);
  $("#tViewSem").innerHTML = semOptions(keepView);
  renderTimetableInfo();
}

$("#semList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sem]");
  if (b) openSemesterForm(state.semesters.find((s) => s.id === b.dataset.sem));
});
$("#semAdd").addEventListener("click", () => openSemesterForm(null));

let editingSem = null;
function openSemesterForm(sem) {
  editingSem = sem;
  const f = $("#semForm");
  f.reset();
  showFormError(f, "");
  $("#semTitle").textContent = sem ? "編輯學期" : "新增學期";
  $("#semDelete").hidden = !sem;
  $("#semQuick").hidden = !!sem;
  if (sem) {
    f.label.value = sem.label; f.startDate.value = sem.startDate; f.endDate.value = sem.endDate;
  } else {
    // 預設為最新學期的下一個學期
    const latest = state.semesters[0];
    const m = latest && /(\d+)\D*?第\s*([12])/.exec(latest.label);
    f.year.value = m ? (m[2] === "1" ? m[1] : Number(m[1]) + 1) : new Date().getFullYear() - 1911;
    f.term.value = m ? (m[2] === "1" ? "2" : "1") : "1";
    fillSemesterDefaults();
  }
  $("#semSheet").hidden = false;
}

function fillSemesterDefaults() {
  const f = $("#semForm");
  const y = Number(f.year.value), t = f.term.value;
  if (!y) return;
  f.label.value = `${y} 學年度第 ${t} 學期`;
  const ad = y + 1911;
  f.startDate.value = t === "1" ? `${ad}-08-01` : `${ad + 1}-02-01`;
  f.endDate.value = t === "1" ? `${ad + 1}-01-31` : `${ad + 1}-07-31`;
}
$("#semForm").year.addEventListener("input", fillSemesterDefaults);
$("#semForm").term.addEventListener("change", fillSemesterDefaults);

$("#semForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    state.semesters = await api("saveSemester", {
      id: editingSem ? editingSem.id : undefined, label: f.label.value.trim(), startDate: f.startDate.value, endDate: f.endDate.value,
    });
    closeSheet("#semSheet");
    toast("已儲存學期");
    state.ttSemId = "__reload__";
    renderSemesters();
  } catch (err) { showFormError(f, err.message); }
});

$("#semDelete").addEventListener("click", async () => {
  if (!editingSem) return;
  if (!confirm(`確定刪除「${editingSem.label}」？\n\n這個學期的課表會一起刪除；巡堂紀錄依日期保存，不會被刪除。`)) return;
  try {
    state.semesters = await api("deleteSemester", { id: editingSem.id });
    state.ttCache.delete(editingSem.id);
    closeSheet("#semSheet");
    toast("已刪除學期");
    state.ttSemId = "__reload__";
    renderSemesters();
  } catch (err) { showFormError($("#semForm"), err.message); }
});

$("#tViewSem").addEventListener("change", renderTimetableInfo);

async function renderTimetableInfo() {
  const el = $("#tCurrent");
  const id = $("#tViewSem").value;
  $("#tFixCard").hidden = !id;
  if (!id) { el.innerHTML = `<p class="muted">請先新增學期。</p>`; return; }
  let rows = state.ttCache.get(id);
  if (!rows) {
    try { rows = await api("getTimetable", { semesterId: id }); state.ttCache.set(id, rows); }
    catch (err) { el.innerHTML = `<p class="form-error">${esc(err.message)}</p>`; return; }
  }
  const classes = classesOf(rows);
  const keep = $("#tClass")?.value;
  el.innerHTML = `<p class="muted">${rows.length ? `共 ${rows.length} 筆課程。` : "這個學期尚未匯入課表，可以先手動新增手動班級的課。"}
      選擇班級查看週課表，<strong>點格子可以新增或修改</strong>該節的科目與教師（手動班級在選單最下面）。</p>
    <label>班級<select id="tClass">${classes.map(({ grade: g, classNo: c }) => `<option value="${g}|${c}">${className(g, c)}</option>`).join("")}</select></label>
    <div id="tGrid" style="overflow-x:auto;margin-top:8px"></div>`;
  if (keep && classes.some((c) => `${c.grade}|${c.classNo}` === keep)) $("#tClass").value = keep;
  $("#tClass").addEventListener("change", () => drawTimetableGrid(id));
  drawTimetableGrid(id);
  fillTeacherFix(rows);
}

function drawTimetableGrid(semId) {
  const rows = state.ttCache.get(semId) || [];
  const [g, c] = $("#tClass").value.split("|").map(Number);
  const tt = new Map();
  let maxP = 7;
  rows.forEach(([wd, p, rg, rc, teacher, subject]) => {
    maxP = Math.max(maxP, p);
    if (rg === g && rc === c) tt.set(`${wd}|${p}`, { teacher, subject });
  });
  let html = `<table class="simple tt-edit"><tr><th>節</th>${[1, 2, 3, 4, 5].map((d) => `<th>${WEEKDAY_NAMES[d]}</th>`).join("")}</tr>`;
  for (let p = 0; p <= maxP; p++) {
    html += `<tr><td>${p === 0 ? "早修" : p}</td>${[1, 2, 3, 4, 5].map((d) => {
      const t = tt.get(`${d}|${p}`);
      const body = t ? lessonPairs(t.subject, t.teacher).map(([s, te]) => `<div>${esc(s)}<div class="muted">${esc(te)}</div></div>`).join("") : '<span class="tt-add">＋</span>';
      return `<td class="tt-cell" data-d="${d}" data-p="${p}">${body}</td>`;
    }).join("")}</tr>`;
  }
  $("#tGrid").innerHTML = html + "</table>";
  $("#tGrid").onclick = (e) => {
    const cell = e.target.closest(".tt-cell");
    if (!cell) return;
    const d = Number(cell.dataset.d), p = Number(cell.dataset.p);
    openLessonForm({ semesterId: semId, weekday: d, period: p, grade: g, classNo: c, ...(tt.get(`${d}|${p}`) || { subject: "", teacher: "" }) });
  };
}

/** 一節有多位老師時，科目與教師用「、」分隔，依順序一一對應。 */
function lessonPairs(subject, teacher) {
  const s = String(subject || "").split("、"), t = String(teacher || "").split("、");
  return Array.from({ length: Math.max(s.length, t.length) }, (_, i) => [s[i] || "", t[i] || ""]).filter(([a, b]) => a || b);
}

function pairRow(subject = "", teacher = "", n = 1) {
  return `<div class="pair"><div class="pair-no">${n}</div>
    <label class="grow">科目<input data-k="subject" value="${esc(subject)}" autocomplete="off"></label>
    <label class="grow">任課教師<input data-k="teacher" value="${esc(teacher)}" autocomplete="off"></label></div>`;
}

let editingLesson = null;
function openLessonForm(l) {
  editingLesson = l;
  const f = $("#lessonForm");
  showFormError(f, "");
  $("#lessonTitle").textContent = `${className(l.grade, l.classNo)}　星期${WEEKDAY_NAMES[l.weekday]} ${periodLabel(l.period)}`;
  const pairs = lessonPairs(l.subject, l.teacher);
  // 手動班級（例如培力班）預設兩位老師的欄位
  while (pairs.length < (l.grade === SPECIAL_GRADE ? 2 : 1)) pairs.push(["", ""]);
  $("#lessonPairs").innerHTML = pairs.map(([s, t], i) => pairRow(s, t, i + 1)).join("");
  $("#lessonClear").hidden = !(l.subject || l.teacher);
  $("#lessonSheet").hidden = false;
  $("#lessonPairs input").focus();
}
$("#lessonAddPair").addEventListener("click", () => {
  const n = $$("#lessonPairs .pair").length + 1;
  $("#lessonPairs").insertAdjacentHTML("beforeend", pairRow("", "", n));
});

async function saveLesson(subject, teacher) {
  const l = editingLesson;
  try {
    const r = await api("saveLesson", { ...l, subject, teacher });
    applyTimetable(l.semesterId, r.timetable);
    state.semesters = r.semesters;
    closeSheet("#lessonSheet");
    toast(subject || teacher ? "已儲存" : "已清除這一節");
    renderSemesters();
  } catch (err) { showFormError($("#lessonForm"), err.message); }
}
$("#lessonForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const pairs = $$("#lessonPairs .pair").map((row) => [$('[data-k="subject"]', row).value.trim().replace(/、/g, " "), $('[data-k="teacher"]', row).value.trim().replace(/、/g, " ")])
    .filter(([s, t]) => s || t);
  saveLesson(pairs.map((x) => x[0]).join("、"), pairs.map((x) => x[1]).join("、"));
});
$("#lessonClear").addEventListener("click", () => saveLesson("", ""));

/** 更新快取中的課表；若是巡堂畫面正在用的學期，也一併更新。 */
function applyTimetable(semId, rows) {
  state.ttCache.set(semId, rows);
  if (semId === state.ttSemId) {
    const auto = state.period === state.lastAutoPeriod;
    setTimetable(rows);
    if (auto) state.period = guessPeriod(); // 例如剛新增早修的課
    state.dayRecordsDate = "";
  }
}

/* 更正教師姓名 */
function teacherNames(rows) {
  const set = new Set();
  rows.forEach((r) => String(r[4] || "").split(/[、,，/\s]+/).forEach((n) => { if (n) set.add(n); }));
  return [...set].sort((a, b) => a.localeCompare(b, "zh-Hant"));
}
function fillTeacherFix(rows) {
  const names = teacherNames(rows);
  $("#fixFrom").innerHTML = `<option value="">請選擇要更正的老師</option>` + names.map((n) => `<option>${esc(n)}</option>`).join("");
  $("#fixTo").value = "";
}
$("#fixFrom").addEventListener("change", () => { $("#fixTo").value = $("#fixFrom").value; $("#fixTo").focus(); });
$("#fixSave").addEventListener("click", async () => {
  const semesterId = $("#tViewSem").value;
  const from = $("#fixFrom").value, to = $("#fixTo").value.trim();
  if (!from) { toast("請先選擇要更正的老師", true); return; }
  if (!to || to === from) { toast("請輸入正確的姓名", true); return; }
  try {
    const r = await api("renameTeacher", { semesterId, from, to, records: $("#fixRecords").checked });
    applyTimetable(semesterId, r.timetable);
    state.settings = (await api("init", { date: state.date }, { quiet: true })).settings;
    toast(`已更正：課表 ${r.lessons} 節${$("#fixRecords").checked ? `、巡堂紀錄 ${r.records} 筆` : ""}`);
    renderTimetableInfo();
  } catch (err) { toast(err.message, true); }
});

/* ---------------- 月報表 ---------------- */

function initReport() {
  if (!$("#rMonth").value) $("#rMonth").value = thisMonth();
  const cur = $("#rUser").value;
  $("#rUser").innerHTML = userOptions(true, "全部人員（每人一份）");
  $("#rUser").value = cur;
}

/**
 * 報表範圍：月份（"2026-11"）或整個學期（學期物件）。
 * 標題中的學期名稱取自該範圍所屬的學期。
 */
function reportRange(month, sem) {
  const md = (d) => `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8))} 日`;
  if (sem) {
    const short = semesterShort(sem.label);
    return {
      from: sem.startDate, to: sem.endDate, semLabel: sem.label,
      periodText: `${rocRange(sem.startDate, sem.endDate)}（全學期）`,
      excelPeriod: `全學期　【 ${Number(sem.startDate.slice(0, 4)) - 1911} 年 ${md(sem.startDate)}至 ${Number(sem.endDate.slice(0, 4)) - 1911} 年 ${md(sem.endDate)} 】`,
      fileTag: `${short ? short + "_" : ""}全學期`, emptyText: "本學期無巡堂紀錄",
    };
  }
  const [y, m] = month.split("-").map(Number);
  const from = `${month}-01`, to = `${month}-${pad2(new Date(y, m, 0).getDate())}`;
  const label = semesterOf(from)?.label || "";
  const short = semesterShort(label);
  return {
    from, to, semLabel: label,
    periodText: `${y - 1911} 年 ${md(from)}至 ${md(to)}`,
    excelPeriod: `${y - 1911} 年 ${m} 月　【 ${md(from)}至 ${md(to)} 】`,
    fileTag: `${short ? short + "_" : ""}${m}月`, emptyText: "本月無巡堂紀錄",
  };
}

/** 讀取報表資料：每位巡堂人員一組 { person, recs }。 */
async function loadReportData(range, userId) {
  const recs = await api("listRecords", { from: range.from, to: range.to, userId });
  let people;
  if (userId) {
    people = [state.users.find((u) => u.id === userId)];
  } else {
    const ids = [...new Set(recs.map((r) => r.userId))];
    people = ids.map((id) => state.users.find((u) => u.id === id) || { id, name: recs.find((r) => r.userId === id).userName, title: "" });
    if (!people.length) throw new Error("這段期間沒有任何巡堂紀錄");
  }
  return { ...range, groups: people.map((p) => ({ person: p, recs: recs.filter((r) => r.userId === p.id) })) };
}

function monthReportArgs() {
  const month = $("#rMonth").value;
  if (!month) throw new Error("請選擇月份");
  return [reportRange(month), $("#rUser").value];
}

let lastReport = null;
function showPrint(report) {
  lastReport = report;
  $("#printPages").innerHTML = report.groups.map((g) => renderReportPage(report, g.person, g.recs)).join("");
  document.body.classList.add("printing");
  $("#printView").hidden = false;
  $("#app").hidden = true;
  window.scrollTo(0, 0);
}

$("#rMake").addEventListener("click", async () => {
  try { showPrint(await loadReportData(...monthReportArgs())); } catch (err) { toast(err.message, true); }
});
$("#rExcel").addEventListener("click", async () => {
  try { await exportExcel(await loadReportData(...monthReportArgs())); } catch (err) { toast(err.message, true); }
});
$("#printExcel").addEventListener("click", async () => {
  try { await exportExcel(lastReport); } catch (err) { toast(err.message, true); }
});

/* ---------------- 歷史資料 ---------------- */

function initHistory() {
  const cur = semesterOf(todayStr());
  // 預設選上一個學期（沒有就選本學期）
  const idx = state.semesters.findIndex((x) => cur && x.id === cur.id);
  const def = state.semesters[idx + 1] || cur;
  const keep = $("#hSem").value || (def && def.id);
  $("#hSem").innerHTML = state.semesters.map((x) => `<option value="${esc(x.id)}"${x.id === keep ? " selected" : ""}>${esc(x.label)}${cur && x.id === cur.id ? "（本學期）" : ""}</option>`).join("");
  const u = $("#hUser").value;
  $("#hUser").innerHTML = userOptions(true, "全部人員", true);
  $("#hUser").value = u;
  fillHistoryMonths();
}

function fillHistoryMonths() {
  const sem = state.semesters.find((x) => x.id === $("#hSem").value);
  if (!sem) { $("#hMonth").innerHTML = ""; return; }
  const opts = [`<option value="">全學期</option>`];
  let [y, m] = sem.startDate.split("-").map(Number);
  const [ey, em] = sem.endDate.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    opts.push(`<option value="${y}-${pad2(m)}">${y - 1911} 年 ${m} 月</option>`);
    m++; if (m > 12) { m = 1; y++; }
  }
  $("#hMonth").innerHTML = opts.join("");
  $("#hList").innerHTML = "";
}
$("#hSem").addEventListener("change", fillHistoryMonths);

function historyArgs() {
  const sem = state.semesters.find((x) => x.id === $("#hSem").value);
  if (!sem) throw new Error("請選擇學期");
  const month = $("#hMonth").value;
  return [month ? reportRange(month) : reportRange(null, sem), $("#hUser").value];
}

$("#hView").addEventListener("click", async () => {
  try {
    const [range, userId] = historyArgs();
    let recs = await api("listRecords", { from: range.from, to: range.to, userId });
    if ($("#hAbnormal").checked) recs = recs.filter(isFlagged);
    $("#hCount").textContent = `共 ${recs.length} 筆紀錄${recs.length ? `，其中 ${recs.filter(isFlagged).length} 筆需關注` : ""}`;
    renderRecordList($("#hList"), recs, { showUser: true });
  } catch (err) { toast(err.message, true); }
});
$("#hPrint").addEventListener("click", async () => {
  try { showPrint(await loadReportData(...historyArgs())); } catch (err) { toast(err.message, true); }
});
$("#hExcel").addEventListener("click", async () => {
  try { await exportExcel(await loadReportData(...historyArgs())); } catch (err) { toast(err.message, true); }
});

$("#printBack").addEventListener("click", () => {
  document.body.classList.remove("printing");
  $("#printView").hidden = true;
  $("#app").hidden = false;
});
$("#printGo").addEventListener("click", () => window.print());

function renderReportPage(report, person, recs) {
  const s = state.settings;
  const cols = [["日期", 8], ["星期", 6], ["節次", 7], ["班級", 6], ["上課科目", 11], ["任課教師", 9], ["事實<br>代碼", 7], ["教學事實記錄", 21], ["備註", 25]];
  const body = recs.length ? recs.map((r) => {
    const note = [r.note, r.liaison ? "會辦：" + r.liaison.replace(/,/g, "、") : ""].filter(Boolean).join("\n");
    return `<tr><td>${Number(r.date.slice(5, 7))}/${Number(r.date.slice(8))}</td><td>${WEEKDAY_NAMES[weekdayOf(r.date)]}</td>
      <td>${periodLabel(r.period, true)}</td><td>${className(r.grade, r.classNo)}</td><td>${esc(r.subject)}</td><td>${esc(teacherText(r))}</td>
      <td class="pre">${esc(codesOf(r).join("\n"))}</td><td class="pre">${esc(r.fact)}</td><td class="pre l">${esc(note)}</td></tr>`;
  }).join("") : `<tr class="rpt-empty"><td colspan="9">${report.emptyText}</td></tr>`;

  const legend = state.codes.map((c) => `<div>${esc(c.code)} ${esc(c.label)}</div>`).join("");
  const notes = (s.reportNotes || "").split("\n").map((x) => x.trim()).filter(Boolean);
  const titles = (s.signTitles || "").split(/[,，]/).map((x) => x.trim()).filter(Boolean);
  const signCols = Math.max(titles.length, 1);

  return `<div class="page">
    <table class="rpt">
      <colgroup>${cols.map(([, w]) => `<col style="width:${w}%">`).join("")}</colgroup>
      <thead>
        <tr><th colspan="9" class="rpt-title">${esc(s.schoolName)}　${esc(report.semLabel)}【巡堂記錄表】</th></tr>
        <tr><th colspan="9" class="rpt-sub">巡堂人員：${esc(userLabel(person))}　　　期間：${report.periodText}　　　共 ${recs.length} 筆</th></tr>
        <tr>${cols.map(([h]) => `<th class="h">${h}</th>`).join("")}</tr>
      </thead>
      <tbody>${body}</tbody>
    </table>
    <table class="rpt-foot">
      <tr><td colspan="${signCols}">
        說明：<ol class="notes"><li>事實代碼<div class="legend">${legend}</div></li>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ol>
      </td></tr>
      <tr class="sign-row">${titles.map((t) => `<td><span class="t">${esc(t)}</span></td>`).join("")}</tr>
    </table>
  </div>`;
}

/* ---------------- 匯出 Excel ---------------- */

function loadExcelJS() {
  if (window.ExcelJS) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js";
    s.onload = resolve;
    s.onerror = () => reject(new Error("無法載入 Excel 元件，請確認網路連線後再試一次"));
    document.head.appendChild(s);
  });
}

/** 學期簡稱，例如「115 學年度第 1 學期」→「115上」。 */
function semesterShort(label) {
  const m = /(\d+)\D*?第\s*([12一二上下])/.exec(label || "");
  if (!m) return "";
  return m[1] + ("1一上".includes(m[2]) ? "上" : "下");
}

/** 會辦欄：勾選本月紀錄中出現過的會辦單位；班級導師會列出班級。 */
function liaisonText(recs) {
  const used = new Map();
  recs.forEach((r) => splitList(r.liaison).forEach((l) => {
    if (!used.has(l)) used.set(l, new Set());
    used.get(l).add(className(r.grade, r.classNo));
  }));
  const opts = splitList(state.settings.liaisonOptions);
  const lines = [];
  const homeroom = opts.find((o) => o.includes("導師"));
  if (homeroom) {
    lines.push(used.has(homeroom) ? `☑ ${[...used.get(homeroom)].join("、")} 班導師` : "□＿＿＿＿＿＿班導師");
  }
  lines.push(opts.filter((o) => o !== homeroom).map((o) => `${used.has(o) ? "☑" : "□"}${o}`).join("　"));
  return lines.join("\n");
}

function codeLegend() {
  const cats = [...new Set(state.codes.map((c) => c.category))];
  const cols = cats.map((cat) => state.codes.filter((c) => c.category === cat).map((c) => `${c.code} ${c.label}`));
  const width = cols.map((col) => Math.max(...col.map((x) => x.length)));
  const rows = Math.max(0, ...cols.map((c) => c.length));
  const lines = [];
  for (let i = 0; i < rows; i++) {
    lines.push("        " + cols.map((col, j) => (col[i] || "").padEnd(width[j] + 2, "　")).join("").trimEnd());
  }
  return lines.join("\n");
}

async function exportExcel(report) {
  if (!report) throw new Error("請先產生報表");
  await loadExcelJS();
  const s = state.settings;
  const font = { name: "標楷體", size: 12 };
  const thin = { style: "thin" };
  const border = { top: thin, left: thin, bottom: thin, right: thin };
  const wb = new window.ExcelJS.Workbook();
  const used = new Set();

  const put = (ws, r1, c1, r2, c2, value, style = {}) => {
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
      const cell = ws.getCell(r, c);
      cell.font = { ...font, ...(style.font || {}) };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true, ...(style.alignment || {}) };
      if (style.border !== false) cell.border = border;
      if (style.fill) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: style.fill } };
    }
    if (r1 !== r2 || c1 !== c2) ws.mergeCells(r1, c1, r2, c2);
    const cell = ws.getCell(r1, c1);
    cell.value = value;
    if (style.numFmt) cell.numFmt = style.numFmt;
    return cell;
  };

  report.groups.forEach(({ person, recs }) => {
    let name = (person.name || "巡堂人員").replace(/[\[\]:*?/\\]/g, "").slice(0, 28) || "巡堂人員";
    for (let i = 2; used.has(name); i++) name = `${name.replace(/\(\d+\)$/, "")}(${i})`;
    used.add(name);
    const ws = wb.addWorksheet(name, {
      pageSetup: {
        paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true,
        margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
      },
    });
    ws.pageSetup.printTitlesRow = "1:2";
    [13.6, 4.4, 7.4, 6.9, 11, 9.3, 6.9, 17.3, 20, 29].forEach((w, i) => { ws.getColumn(i + 1).width = w; });

    put(ws, 1, 1, 1, 10,
      `${s.schoolName}　${report.semLabel}【巡堂記錄表】　${report.excelPeriod}`,
      { font: { size: 14, bold: true }, border: false });
    ws.getRow(1).height = 30;

    const heads = ["日期", "星期", "節次", "班級", "上課科目", "任課教師", "事實\n代碼", "教學事實記錄"];
    heads.forEach((h, i) => put(ws, 2, i + 1, 2, i + 1, h, { font: { bold: true }, fill: "FFF0F0F0" }));
    put(ws, 2, 9, 2, 10, "備註", { font: { bold: true }, fill: "FFF0F0F0" });
    ws.getRow(2).height = 34;

    let row = 3;
    if (!recs.length) {
      put(ws, row, 1, row, 10, report.emptyText);
      ws.getRow(row).height = 40;
      row++;
    }
    recs.forEach((r) => {
      const [ry, rm, rd] = r.date.split("-").map(Number);
      const note = [r.note, r.liaison ? "會辦：" + splitList(r.liaison).join("、") : ""].filter(Boolean).join("\n");
      put(ws, row, 1, row, 1, new Date(Date.UTC(ry, rm - 1, rd)), { numFmt: "m/d" });
      put(ws, row, 2, row, 2, WEEKDAY_NAMES[weekdayOf(r.date)]);
      put(ws, row, 3, row, 3, periodLabel(r.period, true));
      put(ws, row, 4, row, 4, className(r.grade, r.classNo));
      put(ws, row, 5, row, 5, r.subject);
      put(ws, row, 6, row, 6, teacherText(r));
      put(ws, row, 7, row, 7, codesOf(r).join("\n"));
      put(ws, row, 8, row, 8, r.fact, { alignment: { horizontal: "left" } });
      put(ws, row, 9, row, 10, note, { alignment: { horizontal: note ? "left" : "center" } });
      const lines = Math.max(codesOf(r).length, (r.fact || "").split("\n").length, Math.ceil(note.length / 24) + (r.liaison ? 1 : 0), 2);
      ws.getRow(row).height = Math.max(40, lines * 18 + 6);
      row++;
    });

    const notes = (s.reportNotes || "").split("\n").map((x) => x.trim()).filter(Boolean);
    const remark = ["備註：1.事實代碼", codeLegend(), ...notes.map((n, i) => `     ${i + 2}.${n}`)].join("\n");
    put(ws, row, 1, row, 10, remark, { font: { size: 11 }, alignment: { horizontal: "left", vertical: "top" } });
    ws.getRow(row).height = Math.max(60, remark.split("\n").length * 17 + 10);
    row++;

    put(ws, row, 1, row, 7, "會辦人員（若無則免會辦）", { font: { bold: true } });
    put(ws, row, 8, row, 10, "簽名欄", { font: { bold: true } });
    ws.getRow(row).height = 22;
    row++;
    put(ws, row, 1, row, 7, liaisonText(recs), { alignment: { horizontal: "left" } });
    put(ws, row, 8, row, 10, "");
    ws.getRow(row).height = 48;
    row++;

    const titles = splitList(s.signTitles);
    const spans = titles.length === 4 ? [[1, 3], [4, 6], [7, 8], [9, 10]]
      : titles.map((_, i) => [Math.floor((i * 10) / titles.length) + 1, Math.floor(((i + 1) * 10) / titles.length)]);
    titles.forEach((t, i) => put(ws, row, spans[i][0], row, spans[i][1], `${t}：`, { alignment: { horizontal: "left", vertical: "top" } }));
    ws.getRow(row).height = 56;
  });

  const buf = await wb.xlsx.writeBuffer();
  const one = report.groups.length === 1 ? `_${report.groups[0].person.name}` : "";
  const fileName = `巡堂記錄表_${report.fileTag}${one}.xlsx`;
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 10000);
  toast(`已下載 ${fileName}`);
}

/* ---------------- 帳號 ---------------- */

$("#pwForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  showFormError(form, "");
  try {
    await api("changePassword", formData(form));
    form.reset();
    toast("密碼已變更");
  } catch (err) { showFormError(form, err.message); }
});

$("#topLogout").addEventListener("click", () => $("#logoutBtn").click());
$("#logoutBtn").addEventListener("click", async () => {
  if (!confirm("確定要登出嗎？")) return;
  try { await api("logout"); } catch (e) { /* 即使失敗也清除本機登入 */ }
  logoutLocal();
});

start();
