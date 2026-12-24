/**
 * 巡堂紀錄系統 — Google Apps Script 後端（單一檔案）
 *
 * 使用方式（詳見 README.md）：
 *   1. 建立一個新的 Google 試算表 → 擴充功能 → Apps Script。
 *   2. 把本檔全部內容貼到 Code.gs（取代原本內容）→ 儲存。
 *   3. 部署 → 新增部署作業 → 網頁應用程式；執行身分「我」、存取權「所有人」。
 *   4. 把部署得到的網址貼到前端 config.js。
 *
 * 所需分頁會在第一次呼叫時自動建立，不需要手動建立。
 *
 * 前端一律用 POST，body 為純文字 JSON：{ action, payload, token }。
 * 不設自訂 Content-Type，瀏覽器不會送 CORS preflight（Apps Script 無法處理 OPTIONS）。
 */

// 若此腳本不是從試算表「擴充功能 → Apps Script」建立的（獨立專案），
// 請在這裡填入試算表 ID；從試算表建立的話留空即可。
var SPREADSHEET_ID = "";

var TZ = "Asia/Taipei";
var SESSION_DAYS = 60;
var HASH_ROUNDS = 100;

var SCHEMAS = {
  Users: ["id", "username", "name", "title", "role", "active", "salt", "hash", "createdAt", "updatedAt"],
  Sessions: ["token", "userId", "expiresAt"],
  Settings: ["key", "value"],
  Codes: ["code", "category", "label", "fact", "sort", "normal"], // normal：1 正常、0 需關注
  // 每個學期一份課表（以 semesterId 區分）；巡堂日期落在哪個學期，就用那個學期的課表。
  Semesters: ["id", "label", "startDate", "endDate", "createdAt"],
  Timetable: ["weekday", "period", "grade", "classNo", "teacher", "subject", "semesterId"],
  Records: [
    "id", "date", "weekday", "period", "grade", "classNo", "subject", "teacher",
    "codes", "fact", "note", "liaison", "userId", "userName", "createdAt", "updatedAt",
    "status", // 空白：照課表；sub：代課；swap：已調課
  ],
  ChangeLog: ["at", "userName", "action", "detail"],
};

var DEFAULT_CODES = [
  ["A-1", "A", "教學正常，按課表上課", "按表上課", 1],
  ["A-2", "A", "教學表現良好，具特色", "教學表現良好", 2],
  ["A-3", "A", "教學異常，待持續觀察", "教學異常待觀察", 3],
  ["B-1", "B", "學生上課專心學習", "學生專心學習", 4],
  ["B-2", "B", "學生上課干擾秩序", "學生干擾秩序", 5],
  ["B-3", "B", "學生上課未能專注", "學生未能專注", 6],
  ["C-1", "C", "校園安全及偶發事件處理", "校園安全／偶發事件", 7],
  ["C-2", "C", "環境衛生待清理", "環境衛生待清理", 8],
];
// 舊版沒有「正常」欄時，沿用原本的預設
var LEGACY_NORMAL = { "A-1": true, "A-2": true, "B-1": true };

// 培力班等不在全校課表裡的班級，以「年級 20」存放，班號 1、2、3… 對應設定中的名稱。
var SPECIAL_GRADE = 20;
// 節次 0 代表早修。

// ===== 學校預設值 開始（他校架設套件會換成通用值；架設後都可在網站「設定」修改）=====
var SCHOOL_PROFILE = {
  schoolName: "苗栗縣頭份市后庄國小",
  semesterLabel: "115 學年度第 1 學期",
  specialClasses: "培力A班,培力B班,培力C班",
  periodTimes: "早修 08:00-08:40\n1 08:50-09:30\n2 09:40-10:20\n3 10:40-11:20\n4 11:30-12:10\n5 13:30-14:10\n6 14:20-15:00\n7 15:10-15:50",
  dutyTitles: "教務主任,總務主任,輔導主任,學務主任,教學組長",
};
// ===== 學校預設值 結束 =====

var DEFAULT_SETTINGS = {
  schoolName: SCHOOL_PROFILE.schoolName,
  semesterLabel: SCHOOL_PROFILE.semesterLabel,
  reportNotes:
    "巡堂人員發現狀況時，請協助立即處理或通知相關處室處理，並詳實記錄對象、時間與地點。\n" +
    "班級如外出未關閉門窗、電源等，請通知該班或導師協助提醒。",
  signTitles: "巡堂人員,教學組長,教務主任,校長",
  liaisonOptions: "班級導師,教務處,學務處,輔導室,總務處",
  duty: "{}",
  // 自行註冊用的註冊碼；留空表示不開放自行註冊。
  signupCode: "",
  specialClasses: SCHOOL_PROFILE.specialClasses,
  periodTimes: SCHOOL_PROFILE.periodTimes, // 上下課時間，一行一節：「早修 07:50-08:30」「1 08:40-09:20」
  dutyTitles: SCHOOL_PROFILE.dutyTitles,   // 週一到週五預設值班的職稱
  teacherFix: "{}", // 教師姓名更正對照（錯字 → 正確），匯入新課表時自動套用
};

// ---------------------------------------------------------------- 進入點

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return respond({ ok: false, error: "無法解析請求內容" });
  }
  return respond(handle(body.action, body.payload || {}, body.token || ""));
}

function doGet() {
  return respond({ ok: true, data: { message: "巡堂紀錄系統 API 運作中" } });
}

function respond(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function handle(action, payload, token) {
  try {
    _sheets = {};
    ensureSheets();
    var route = ROUTES[action];
    if (!route) throw new Error("未知的操作：" + action);
    var user = null;
    if (route.auth !== "none") {
      user = authenticate(token);
      if (route.auth === "admin" && user.role !== "admin") throw new Error("只有管理員可以執行此操作");
    }
    var run = function () { return route.fn(payload, user, token); };
    var data = route.write ? withLock(run) : run();
    return { ok: true, data: data === undefined ? null : data };
  } catch (err) {
    var msg = err && err.message ? err.message : String(err);
    return { ok: false, error: msg, code: err && err.code ? err.code : undefined };
  }
}

var ROUTES = {
  bootstrap: { auth: "none", fn: apiBootstrap },
  setupAdmin: { auth: "none", write: true, fn: apiSetupAdmin },
  login: { auth: "none", write: true, fn: apiLogin },
  logout: { auth: "user", write: true, fn: apiLogout },
  init: { auth: "user", fn: apiInit },
  register: { auth: "none", write: true, fn: apiRegister },
  changePassword: { auth: "user", write: true, fn: apiChangePassword },
  getTimetable: { auth: "user", fn: apiGetTimetable },
  getDay: { auth: "user", fn: apiGetDay },
  saveRecords: { auth: "user", write: true, fn: apiSaveRecords },
  deleteRecord: { auth: "user", write: true, fn: apiDeleteRecord },
  listRecords: { auth: "user", fn: apiListRecords },
  listUsers: { auth: "admin", fn: apiListUsers },
  saveUser: { auth: "admin", write: true, fn: apiSaveUser },
  saveSettings: { auth: "admin", write: true, fn: apiSaveSettings },
  saveCodes: { auth: "admin", write: true, fn: apiSaveCodes },
  importTimetable: { auth: "admin", write: true, fn: apiImportTimetable },
  saveSemester: { auth: "admin", write: true, fn: apiSaveSemester },
  deleteSemester: { auth: "admin", write: true, fn: apiDeleteSemester },
  saveLesson: { auth: "admin", write: true, fn: apiSaveLesson },
  renameTeacher: { auth: "admin", write: true, fn: apiRenameTeacher },
};

function withLock(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error("系統忙碌中，請稍後再試一次");
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- 試算表存取

var _ss = null;
function ss() {
  if (!_ss) _ss = SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet();
  return _ss;
}

var SCHEMA_VERSION = "5";

function ensureSheets() {
  var cache = CacheService.getScriptCache();
  var flag = "schema-ok:" + SCHEMA_VERSION;
  if (cache.get(flag)) return;
  ensureSheetsNow();
  cache.put(flag, "1", 600);
}

function ensureSheetsNow() {
  var existing = {};
  ss().getSheets().forEach(function (s) { existing[s.getName()] = s; });
  Object.keys(SCHEMAS).forEach(function (name) {
    if (existing[name]) {
      // 舊版分頁缺少新欄位時補上表頭（例如課表新增 semesterId）
      var sh = existing[name];
      var cols = SCHEMAS[name].length;
      var head = sh.getRange(1, 1, 1, cols).getValues()[0];
      if (head[cols - 1] !== SCHEMAS[name][cols - 1]) {
        sh.getRange(1, 1, sh.getMaxRows(), cols).setNumberFormat("@");
        sh.getRange(1, 1, 1, cols).setValues([SCHEMAS[name]]).setFontWeight("bold");
      }
      return;
    }
    var sheet = ss().insertSheet(name);
    var cols = SCHEMAS[name].length;
    // 整欄設為純文字，避免「1-1」「2026-11-19」被試算表自動轉成日期。
    sheet.getRange(1, 1, sheet.getMaxRows(), cols).setNumberFormat("@");
    sheet.getRange(1, 1, 1, cols).setValues([SCHEMAS[name]]).setFontWeight("bold");
    sheet.setFrozenRows(1);
    if (name === "Codes") {
      writeAll("Codes", DEFAULT_CODES.map(function (c) {
        return { code: c[0], category: c[1], label: c[2], fact: c[3], sort: c[4], normal: LEGACY_NORMAL[c[0]] ? "1" : "0" };
      }));
    }
    if (name === "Settings") {
      writeAll("Settings", Object.keys(DEFAULT_SETTINGS).map(function (k) {
        return { key: k, value: DEFAULT_SETTINGS[k] };
      }));
    }
    if (name === "Semesters") migrateFirstSemester();
  });
}

/**
 * 第一次建立學期分頁時：依設定中的學期名稱建立第一個學期，
 * 並把舊版（沒有學期欄位）的課表歸到這個學期。
 */
function migrateFirstSemester() {
  var label = getSettings().semesterLabel || currentSemesterLabel();
  var range = semesterRange(label);
  var sem = { id: newId(), label: label, startDate: range[0], endDate: range[1], createdAt: nowIso() };
  appendRows("Semesters", [sem]);
  if (!sheet("Timetable")) return;
  var tt = readAll("Timetable");
  if (tt.length && tt.some(function (t) { return !t.semesterId; })) {
    writeAll("Timetable", tt.map(function (t) { if (!t.semesterId) t.semesterId = sem.id; return t; }));
  }
}

/** 依今天日期推算目前的學期名稱，例如 2026-12 →「115 學年度第 1 學期」。 */
function currentSemesterLabel() {
  var today = Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd");
  var y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  if (m >= 8) return (y - 1911) + " 學年度第 1 學期";
  if (m === 1) return (y - 1912) + " 學年度第 1 學期";
  return (y - 1912) + " 學年度第 2 學期";
}

/** 依學期名稱推算起訖日：第 1 學期 8/1～隔年 1/31，第 2 學期 2/1～7/31。 */
function semesterRange(label) {
  var m = /(\d+)\D*?第\s*([12一二上下])/.exec(String(label || ""));
  var year = m ? Number(m[1]) + 1911 : new Date().getFullYear();
  var first = !m || "1一上".indexOf(m[2]) >= 0;
  return first ? [year + "-08-01", (year + 1) + "-01-31"] : [(year + 1) + "-02-01", (year + 1) + "-07-31"];
}

var _sheets = {};
function sheet(name) {
  if (!_sheets[name]) _sheets[name] = ss().getSheetByName(name);
  return _sheets[name];
}

// 小分頁（帳號、設定、代碼、學期）放快取：每次寫入就換版本號，不會讀到舊資料；
// 直接在試算表手動修改時，最多 10 分鐘後生效。
var CACHED_TABLES = { Users: true, Settings: true, Codes: true, Semesters: true };

function tableVersion(name) {
  return CacheService.getScriptCache().get("v:" + name) || "0";
}

function bumpTable(name) {
  if (CACHED_TABLES[name]) CacheService.getScriptCache().put("v:" + name, newId(), 21600);
}

function cellStr(v) {
  if (v === null || v === undefined) return "";
  if (Object.prototype.toString.call(v) === "[object Date]") return Utilities.formatDate(v, TZ, "yyyy-MM-dd");
  return String(v);
}

/** 讀整個分頁為物件陣列；每列帶 _row（試算表列號，從 2 開始）。 */
function readAll(name) {
  if (!CACHED_TABLES[name]) return readSheet(name);
  var cache = CacheService.getScriptCache();
  var key = "t:" + name + ":" + tableVersion(name);
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var rows = readSheet(name);
  try { cache.put(key, JSON.stringify(rows), 600); } catch (e) { /* 太大就不快取 */ }
  return rows;
}

function readSheet(name) {
  var sh = sheet(name);
  var last = sh.getLastRow();
  if (last < 2) return [];
  var cols = SCHEMAS[name];
  var values = sh.getRange(2, 1, last - 1, cols.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (row.join("") === "") continue;
    var obj = { _row: i + 2 };
    for (var j = 0; j < cols.length; j++) obj[cols[j]] = cellStr(row[j]);
    out.push(obj);
  }
  return out;
}

function toRow(name, obj) {
  return SCHEMAS[name].map(function (c) {
    var v = obj[c];
    return v === null || v === undefined ? "" : String(v);
  });
}

function appendRows(name, objs) {
  if (!objs.length) return;
  var sh = sheet(name);
  var range = sh.getRange(sh.getLastRow() + 1, 1, objs.length, SCHEMAS[name].length);
  range.setNumberFormat("@");
  range.setValues(objs.map(function (o) { return toRow(name, o); }));
  bumpTable(name);
}

function updateRow(name, obj) {
  sheet(name).getRange(obj._row, 1, 1, SCHEMAS[name].length).setValues([toRow(name, obj)]);
  bumpTable(name);
}

function deleteRowAt(name, rowNum) {
  sheet(name).deleteRow(rowNum);
  bumpTable(name);
}

/** 以 objs 取代整個分頁內容（保留表頭）。 */
function writeAll(name, objs) {
  var sh = sheet(name);
  var cols = SCHEMAS[name].length;
  var last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, cols).clearContent();
  if (objs.length) {
    var range = sh.getRange(2, 1, objs.length, cols);
    range.setNumberFormat("@");
    range.setValues(objs.map(function (o) { return toRow(name, o); }));
  }
  bumpTable(name);
}

/**
 * 只讀日期落在 from～to 之間的巡堂紀錄。
 * 先只讀「日期」一欄，再讀符合的那一段列，不必每次讀完整個紀錄表。
 */
function readRecords(from, to) {
  var sh = sheet("Records");
  var last = sh.getLastRow();
  if (last < 2) return [];
  var cols = SCHEMAS.Records;
  var dateCol = cols.indexOf("date");
  var dates = sh.getRange(2, dateCol + 1, last - 1, 1).getValues();
  var first = -1, end = -1;
  for (var i = 0; i < dates.length; i++) {
    var d = cellStr(dates[i][0]);
    if (d >= from && d <= to) { if (first < 0) first = i; end = i; }
  }
  if (first < 0) return [];
  var values = sh.getRange(first + 2, 1, end - first + 1, cols.length).getValues();
  var out = [];
  for (var r = 0; r < values.length; r++) {
    var obj = { _row: first + r + 2 };
    for (var j = 0; j < cols.length; j++) obj[cols[j]] = cellStr(values[r][j]);
    if (obj.date >= from && obj.date <= to) out.push(obj);
  }
  return out;
}

function logChange(user, action, detail) {
  appendRows("ChangeLog", [{ at: nowIso(), userName: user ? user.name : "", action: action, detail: detail || "" }]);
}

// ---------------------------------------------------------------- 工具

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return Utilities.getUuid();
}

function hashPassword(password, salt) {
  var data = salt + "|" + password;
  var bytes = null;
  for (var i = 0; i < HASH_ROUNDS; i++) {
    bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes ? Utilities.base64Encode(bytes) + data : data, Utilities.Charset.UTF_8);
  }
  return Utilities.base64Encode(bytes);
}

function fail(msg, code) {
  var e = new Error(msg);
  if (code) e.code = code;
  return e;
}

function requireStr(v, label) {
  var s = String(v === undefined || v === null ? "" : v).trim();
  if (!s) throw fail("請填寫" + label);
  return s;
}

function checkPassword(pw) {
  if (String(pw || "").length < 6) throw fail("密碼至少需要 6 個字元");
}

function isDateStr(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s));
}

function publicUser(u) {
  return { id: u.id, username: u.username, name: u.name, title: u.title, role: u.role, active: u.active === "1" };
}

function getSettings() {
  var out = {};
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) { out[k] = DEFAULT_SETTINGS[k]; });
  readAll("Settings").forEach(function (r) { out[r.key] = r.value; });
  return out;
}

function getCodes() {
  return readAll("Codes")
    .map(function (c) {
      var normal = c.normal === "" ? !!LEGACY_NORMAL[c.code] : c.normal === "1";
      return { code: c.code, category: c.category, label: c.label, fact: c.fact, sort: Number(c.sort) || 0, normal: normal };
    })
    .sort(function (a, b) { return a.sort - b.sort; });
}

// ---------------------------------------------------------------- 驗證

function authenticate(token) {
  if (!token) throw fail("請先登入", "AUTH");
  var cache = CacheService.getScriptCache();
  var cached = cache.get("s:" + token);
  var userId = null;
  if (cached) {
    userId = cached;
  } else {
    var now = nowIso();
    readAll("Sessions").forEach(function (s) {
      if (s.token === token && s.expiresAt > now) userId = s.userId;
    });
    if (userId) cache.put("s:" + token, userId, 600);
  }
  if (!userId) throw fail("登入已過期，請重新登入", "AUTH");
  var user = null;
  readAll("Users").forEach(function (u) { if (u.id === userId) user = u; });
  if (!user || user.active !== "1") {
    cache.remove("s:" + token);
    throw fail("此帳號已停用，請洽管理員", "AUTH");
  }
  return user;
}

function createSession(userId) {
  var token = newId().replace(/-/g, "") + newId().replace(/-/g, "");
  var cache = CacheService.getScriptCache();
  // 過期的登入紀錄一天清一次就好，平常只加一列
  if (!cache.get("sess-clean")) {
    var now = nowIso();
    writeAll("Sessions", readAll("Sessions").filter(function (s) { return s.expiresAt > now; }));
    cache.put("sess-clean", "1", 86400);
  }
  appendRows("Sessions", [{ token: token, userId: userId, expiresAt: new Date(Date.now() + SESSION_DAYS * 86400000).toISOString() }]);
  cache.put("s:" + token, userId, 600);
  return token;
}

/** 登入成功：連同基本資料一起回傳，前端不必再問一次。 */
function authResult(user, p) {
  return { token: createSession(user.id), user: publicUser(user), init: apiInit(p || {}, user) };
}

function apiBootstrap() {
  var s = getSettings();
  return { needsSetup: readAll("Users").length === 0, schoolName: s.schoolName, signupEnabled: !!String(s.signupCode || "").trim() };
}

/** 自行註冊：需輸入管理員設定的註冊碼，建立的帳號為巡堂人員。 */
function apiRegister(p) {
  var code = String(getSettings().signupCode || "").trim();
  if (!code) throw fail("目前未開放自行註冊，請洽管理員");
  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get("reg-fail") || 0);
  if (fails >= 10) throw fail("註冊碼錯誤次數過多，請 5 分鐘後再試");
  if (String(p.code || "").trim() !== code) {
    cache.put("reg-fail", String(fails + 1), 300);
    throw fail("註冊碼不正確");
  }
  var username = requireStr(p.username, "帳號");
  var name = requireStr(p.name, "姓名");
  checkPassword(p.password);
  readAll("Users").forEach(function (u) {
    if (u.username.toLowerCase() === username.toLowerCase()) throw fail("帳號「" + username + "」已經有人使用，請換一個");
  });
  var salt = newId();
  var user = {
    id: newId(), username: username, name: name, title: String(p.title || "").trim(), role: "patrol", active: "1",
    salt: salt, hash: hashPassword(p.password, salt), createdAt: nowIso(), updatedAt: nowIso(),
  };
  appendRows("Users", [user]);
  logChange(user, "自行註冊", username);
  return authResult(user, p);
}

function apiSetupAdmin(p) {
  if (readAll("Users").length > 0) throw fail("系統已設定過管理員，請直接登入");
  var username = requireStr(p.username, "帳號");
  var name = requireStr(p.name, "姓名");
  checkPassword(p.password);
  var salt = newId();
  var user = {
    id: newId(), username: username, name: name, title: String(p.title || "").trim(), role: "admin", active: "1",
    salt: salt, hash: hashPassword(p.password, salt), createdAt: nowIso(), updatedAt: nowIso(),
  };
  appendRows("Users", [user]);
  if (String(p.schoolName || "").trim()) apiSaveSettings({ schoolName: String(p.schoolName).trim() }, user);
  logChange(user, "建立管理員", username);
  return authResult(user, p);
}

function apiLogin(p) {
  var username = requireStr(p.username, "帳號");
  var cache = CacheService.getScriptCache();
  var failKey = "f:" + username.toLowerCase();
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= 5) throw fail("密碼錯誤次數過多，請 5 分鐘後再試");
  var user = null;
  readAll("Users").forEach(function (u) { if (u.username.toLowerCase() === username.toLowerCase()) user = u; });
  if (!user || hashPassword(String(p.password || ""), user.salt) !== user.hash) {
    cache.put(failKey, String(fails + 1), 300);
    throw fail("帳號或密碼錯誤");
  }
  if (user.active !== "1") throw fail("此帳號已停用，請洽管理員");
  cache.remove(failKey);
  return authResult(user, p);
}

function apiLogout(p, user, token) {
  CacheService.getScriptCache().remove("s:" + token);
  writeAll("Sessions", readAll("Sessions").filter(function (s) { return s.token !== token; }));
  return true;
}

function apiChangePassword(p, user) {
  if (hashPassword(String(p.oldPassword || ""), user.salt) !== user.hash) throw fail("目前密碼不正確");
  checkPassword(p.newPassword);
  user.salt = newId();
  user.hash = hashPassword(p.newPassword, user.salt);
  user.updatedAt = nowIso();
  updateRow("Users", user);
  logChange(user, "變更密碼", user.username);
  return true;
}

// ---------------------------------------------------------------- 主要資料

function apiInit(p, user) {
  var users = readAll("Users").map(publicUser);
  var settings = getSettings();
  if (user.role !== "admin") delete settings.signupCode;
  var tt = readAll("Timetable");
  var semesters = getSemesters(tt);
  var today = Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd");
  var current = semesterOf(semesters, today);
  var day = isDateStr(p.date) ? p.date : "";
  return {
    day: day,
    dayRecords: day ? readRecords(day, day).map(publicRecord) : null,
    user: publicUser(user),
    settings: settings,
    codes: getCodes(),
    // 只給前端需要的欄位（姓名、職稱），值班表與報表要用。
    users: users.map(function (u) { return { id: u.id, name: u.name, title: u.title, active: u.active }; }),
    semesters: semesters,
    timetableSemesterId: current ? current.id : "",
    timetable: current ? timetableOf(current.id, tt) : [],
  };
}

function getSemesters(tt) {
  var counts = {};
  (tt || readAll("Timetable")).forEach(function (t) { counts[t.semesterId] = (counts[t.semesterId] || 0) + 1; });
  return readAll("Semesters")
    .map(function (s) { return { id: s.id, label: s.label, startDate: s.startDate, endDate: s.endDate, lessons: counts[s.id] || 0 }; })
    .sort(function (a, b) { return a.startDate < b.startDate ? 1 : -1; });
}

/** 日期所屬的學期；不在任何學期內時，取開始日在它之前最近的學期。 */
function semesterOf(semesters, date) {
  var hit = null;
  semesters.forEach(function (s) { if (!hit && s.startDate <= date && date <= s.endDate) hit = s; });
  if (hit) return hit;
  semesters.forEach(function (s) { if (!hit && s.startDate <= date) hit = s; });
  return hit || semesters[semesters.length - 1] || null;
}

function timetableOf(semesterId, tt) {
  return (tt || readAll("Timetable"))
    .filter(function (t) { return t.semesterId === semesterId; })
    .map(function (t) { return [Number(t.weekday), Number(t.period), Number(t.grade), Number(t.classNo), t.teacher, t.subject]; });
}

function apiGetTimetable(p) {
  return timetableOf(String(p.semesterId || ""));
}

function publicRecord(r) {
  var o = {};
  SCHEMAS.Records.forEach(function (c) { o[c] = r[c]; });
  o.period = Number(r.period);
  o.grade = Number(r.grade);
  o.classNo = Number(r.classNo);
  o.weekday = Number(r.weekday);
  return o;
}

function apiGetDay(p) {
  if (!isDateStr(p.date)) throw fail("日期格式錯誤");
  return readRecords(p.date, p.date).map(publicRecord);
}

function apiListRecords(p, user) {
  var from = p.from, to = p.to;
  if (!isDateStr(from) || !isDateStr(to)) throw fail("日期格式錯誤");
  var userId = user.role === "admin" ? (p.userId || "") : user.id;
  return readRecords(from, to)
    .filter(function (r) { return !userId || r.userId === userId; })
    .map(publicRecord)
    .sort(function (a, b) {
      return a.date < b.date ? -1 : a.date > b.date ? 1 : a.period - b.period || a.grade - b.grade || a.classNo - b.classNo;
    });
}

/**
 * 新增或更新多筆巡堂紀錄。
 * 有 id → 更新該筆；沒有 id → 依（日期、節次、班級、巡堂人員）找既有紀錄，有就更新、沒有就新增。
 */
function apiSaveRecords(p, user) {
  var items = p.records || [];
  if (!items.length) return [];
  var codes = {};
  getCodes().forEach(function (c) { codes[c.code] = true; });
  var from = "9999", to = "0000";
  items.forEach(function (it) {
    if (!isDateStr(it.date)) throw fail("日期格式錯誤");
    if (it.date < from) from = it.date;
    if (it.date > to) to = it.date;
  });
  var all = readRecords(from, to);
  // 修改的紀錄若不在這段日期內（例如改了日期），才讀整個紀錄表
  var ids = {};
  all.forEach(function (r) { ids[r.id] = true; });
  if (items.some(function (it) { return it.id && !ids[it.id]; })) all = readAll("Records");
  var byId = {}, byKey = {};
  all.forEach(function (r) {
    byId[r.id] = r;
    byKey[[r.date, r.period, r.grade, r.classNo, r.userId].join("|")] = r;
  });
  var now = nowIso();
  var toAppend = [], saved = [];
  items.forEach(function (it) {
    if (!isDateStr(it.date)) throw fail("日期格式錯誤");
    var period = Number(it.period), grade = Number(it.grade), classNo = Number(it.classNo);
    if (!(period >= 0 && period <= 10) || !validGrade(grade) || !(classNo >= 1 && classNo <= 99)) throw fail("節次或班級資料錯誤");
    var codeList = (it.codes || []).filter(function (c) { return codes[c]; });
    var weekday = new Date(it.date + "T00:00:00Z").getUTCDay();
    var existing = it.id ? byId[it.id] : null;
    if (it.id && !existing) throw fail("找不到要修改的紀錄（可能已被刪除），請重新整理");
    if (existing && user.role !== "admin" && existing.userId !== user.id) throw fail("只能修改自己的紀錄");
    var ownerId = existing ? existing.userId : user.id;
    var ownerName = existing ? existing.userName : user.name;
    if (!existing) existing = byKey[[it.date, period, grade, classNo, ownerId].join("|")] || null;
    var rec = {
      id: existing ? existing.id : newId(),
      date: it.date, weekday: weekday, period: period, grade: grade, classNo: classNo,
      subject: String(it.subject || "").trim(), teacher: String(it.teacher || "").trim(),
      codes: codeList.join(","), fact: String(it.fact || "").trim(), note: String(it.note || "").trim(),
      liaison: (it.liaison || []).join(","),
      status: it.status === "sub" || it.status === "swap" ? it.status : "",
      userId: ownerId, userName: ownerName,
      createdAt: existing ? existing.createdAt : now, updatedAt: now,
    };
    if (existing) {
      rec._row = existing._row;
      updateRow("Records", rec);
    } else {
      toAppend.push(rec);
      byKey[[rec.date, period, grade, classNo, ownerId].join("|")] = rec;
    }
    saved.push(rec);
  });
  appendRows("Records", toAppend);
  return saved.map(publicRecord);
}

function apiDeleteRecord(p, user) {
  var target = null;
  var find = function (list) { list.forEach(function (r) { if (r.id === p.id) target = r; }); };
  if (isDateStr(p.date)) find(readRecords(p.date, p.date));
  if (!target) find(readAll("Records"));
  if (!target) throw fail("找不到這筆紀錄，可能已被刪除");
  if (user.role !== "admin" && target.userId !== user.id) throw fail("只能刪除自己的紀錄");
  deleteRowAt("Records", target._row);
  logChange(user, "刪除紀錄", [target.date, "第" + target.period + "節", target.grade + "-" + target.classNo, target.userName, target.codes].join(" "));
  return true;
}

// ---------------------------------------------------------------- 管理

function apiListUsers() {
  return readAll("Users").map(publicUser);
}

function apiSaveUser(p, admin) {
  var users = readAll("Users");
  var username = requireStr(p.username, "帳號");
  var name = requireStr(p.name, "姓名");
  // 管理權限只屬於管理員本人，其他帳號（含校長）一律為巡堂人員
  var role = p.id === admin.id ? "admin" : "patrol";
  users.forEach(function (u) {
    if (u.id !== p.id && u.username.toLowerCase() === username.toLowerCase()) throw fail("帳號「" + username + "」已經有人使用");
  });
  var now = nowIso();
  if (p.id) {
    var u = null;
    users.forEach(function (x) { if (x.id === p.id) u = x; });
    if (!u) throw fail("找不到此帳號");
    var active = p.active === false ? "0" : "1";
    if (u.id === admin.id && active !== "1") throw fail("不能停用自己的帳號");
    u.username = username; u.name = name; u.title = String(p.title || "").trim(); u.role = role; u.active = active;
    if (p.password) {
      checkPassword(p.password);
      u.salt = newId();
      u.hash = hashPassword(p.password, u.salt);
    }
    u.updatedAt = now;
    updateRow("Users", u);
    logChange(admin, "修改帳號", username + (p.password ? "（重設密碼）" : ""));
    return publicUser(u);
  }
  checkPassword(p.password);
  var salt = newId();
  var nu = {
    id: newId(), username: username, name: name, title: String(p.title || "").trim(), role: role, active: "1",
    salt: salt, hash: hashPassword(p.password, salt), createdAt: now, updatedAt: now,
  };
  appendRows("Users", [nu]);
  logChange(admin, "新增帳號", username);
  return publicUser(nu);
}

function apiSaveSettings(p, admin) {
  var cur = getSettings();
  Object.keys(DEFAULT_SETTINGS).forEach(function (k) {
    if (p[k] !== undefined) cur[k] = k === "duty" && typeof p[k] !== "string" ? JSON.stringify(p[k]) : String(p[k]);
  });
  writeAll("Settings", Object.keys(cur).map(function (k) { return { key: k, value: cur[k] }; }));
  logChange(admin, "修改設定", Object.keys(p).join(","));
  return cur;
}

function apiSaveCodes(p, admin) {
  var list = p.codes || [];
  var seen = {};
  var rows = list.map(function (c, i) {
    var code = requireStr(c.code, "代碼");
    if (seen[code]) throw fail("代碼「" + code + "」重複");
    seen[code] = true;
    var cat = String(c.category || code.charAt(0)).toUpperCase();
    return { code: code, category: cat, label: requireStr(c.label, "代碼說明"), fact: String(c.fact || c.label).trim(), sort: i + 1, normal: c.normal ? "1" : "0" };
  });
  if (!rows.length) throw fail("至少需要一個事實代碼");
  writeAll("Codes", rows);
  logChange(admin, "修改事實代碼", rows.length + " 個");
  return getCodes();
}

function validGrade(g) {
  return (g >= 1 && g <= 12) || g === SPECIAL_GRADE;
}

function teacherFixMap() {
  try { return JSON.parse(getSettings().teacherFix || "{}") || {}; } catch (e) { return {}; }
}

/** 把教師欄（可能有多位老師，用頓號、逗號、斜線分隔）中的某個姓名換掉。 */
function replaceTeacher(text, map) {
  return String(text || "").split(/([、,，\/\s]+)/).map(function (t) {
    return Object.prototype.hasOwnProperty.call(map, t) ? map[t] : t;
  }).join("");
}

function apiImportTimetable(p, admin) {
  var fix = teacherFixMap();
  var rows = (p.rows || []).map(function (r) {
    var o = { weekday: Number(r[0]), period: Number(r[1]), grade: Number(r[2]), classNo: Number(r[3]), teacher: replaceTeacher(r[4], fix), subject: String(r[5] || "") };
    if (!(o.weekday >= 1 && o.weekday <= 5) || !(o.period >= 0 && o.period <= 10) || !(o.grade >= 1) || !(o.classNo >= 1)) {
      throw fail("課表資料有誤：" + JSON.stringify(r));
    }
    return o;
  });
  if (!rows.length) throw fail("課表沒有任何資料");
  var sem = null;
  readAll("Semesters").forEach(function (s) { if (s.id === p.semesterId) sem = s; });
  if (!sem) throw fail("請先選擇要匯入的學期");
  rows.forEach(function (r) { r.semesterId = sem.id; });
  // 培力班是手動新增的，重新匯入全校課表時保留
  var others = readAll("Timetable").filter(function (t) { return t.semesterId !== sem.id || Number(t.grade) === SPECIAL_GRADE; });
  writeAll("Timetable", others.concat(rows));
  logChange(admin, "匯入課表", sem.label + " " + rows.length + " 筆");
  return { lessons: rows.length, semesters: getSemesters() };
}

function findSemester(id) {
  var sem = null;
  readAll("Semesters").forEach(function (s) { if (s.id === id) sem = s; });
  if (!sem) throw fail("找不到這個學期");
  return sem;
}

/** 新增、修改或清除課表中的一節（科目與教師都空白就是清除）。 */
function apiSaveLesson(p, admin) {
  var sem = findSemester(p.semesterId);
  var wd = Number(p.weekday), period = Number(p.period), grade = Number(p.grade), classNo = Number(p.classNo);
  if (!(wd >= 1 && wd <= 5) || !(period >= 0 && period <= 10) || !validGrade(grade) || !(classNo >= 1 && classNo <= 99)) throw fail("節次或班級資料錯誤");
  var subject = String(p.subject || "").trim(), teacher = String(p.teacher || "").trim();
  var hit = null;
  readAll("Timetable").forEach(function (t) {
    if (t.semesterId === sem.id && Number(t.weekday) === wd && Number(t.period) === period && Number(t.grade) === grade && Number(t.classNo) === classNo) hit = t;
  });
  if (hit && (subject || teacher)) {
    hit.subject = subject; hit.teacher = teacher;
    updateRow("Timetable", hit);
  } else if (hit) {
    deleteRowAt("Timetable", hit._row);
  } else if (subject || teacher) {
    appendRows("Timetable", [{ weekday: wd, period: period, grade: grade, classNo: classNo, teacher: teacher, subject: subject, semesterId: sem.id }]);
  }
  return { timetable: timetableOf(sem.id), semesters: getSemesters() };
}

/**
 * 更正教師姓名：整個學期課表一起改，可選擇同時更正這學期已存的巡堂紀錄。
 * 並記住這個更正，之後匯入新課表時自動套用。
 */
function apiRenameTeacher(p, admin) {
  var sem = findSemester(p.semesterId);
  var from = requireStr(p.from, "原本的姓名");
  var to = requireStr(p.to, "正確的姓名");
  if (from === to) throw fail("姓名沒有改變");
  var map = {};
  map[from] = to;
  var lessons = 0;
  var tt = readAll("Timetable").map(function (t) {
    if (t.semesterId !== sem.id) return t;
    var n = replaceTeacher(t.teacher, map);
    if (n !== t.teacher) { t.teacher = n; lessons++; }
    return t;
  });
  if (lessons) writeAll("Timetable", tt);
  var records = 0;
  if (p.records) {
    var list = readRecords(sem.startDate, sem.endDate).filter(function (r) { return replaceTeacher(r.teacher, map) !== r.teacher; });
    if (list.length) {
      var first = list[0]._row, last = list[list.length - 1]._row;
      var col = SCHEMAS.Records.indexOf("teacher");
      var range = sheet("Records").getRange(first, 1, last - first + 1, SCHEMAS.Records.length);
      var values = range.getValues();
      list.forEach(function (r) { values[r._row - first][col] = replaceTeacher(r.teacher, map); });
      range.setValues(values);
      records = list.length;
    }
  }
  if (!lessons && !records) throw fail("找不到「" + from + "」");
  var fix = teacherFixMap();
  Object.keys(fix).forEach(function (k) { if (fix[k] === from) fix[k] = to; });
  fix[from] = to;
  apiSaveSettings({ teacherFix: JSON.stringify(fix) }, admin);
  logChange(admin, "更正教師姓名", sem.label + " " + from + " → " + to + "（課表 " + lessons + " 節、紀錄 " + records + " 筆）");
  return { lessons: lessons, records: records, timetable: timetableOf(sem.id) };
}

/** 新增或修改學期。起訖日不可與其他學期重疊。 */
function apiSaveSemester(p, admin) {
  var label = requireStr(p.label, "學期名稱");
  if (!isDateStr(p.startDate) || !isDateStr(p.endDate) || p.startDate > p.endDate) throw fail("學期起訖日期不正確");
  var all = readAll("Semesters");
  all.forEach(function (s) {
    if (s.id === p.id) return;
    if (s.label === label) throw fail("已經有「" + label + "」這個學期");
    if (p.startDate <= s.endDate && s.startDate <= p.endDate) throw fail("日期與「" + s.label + "」重疊（" + s.startDate + "～" + s.endDate + "）");
  });
  if (p.id) {
    var cur = null;
    all.forEach(function (s) { if (s.id === p.id) cur = s; });
    if (!cur) throw fail("找不到這個學期");
    cur.label = label; cur.startDate = p.startDate; cur.endDate = p.endDate;
    updateRow("Semesters", cur);
  } else {
    appendRows("Semesters", [{ id: newId(), label: label, startDate: p.startDate, endDate: p.endDate, createdAt: nowIso() }]);
  }
  logChange(admin, p.id ? "修改學期" : "新增學期", label + " " + p.startDate + "～" + p.endDate);
  return getSemesters();
}

/** 刪除學期（連同它的課表）。巡堂紀錄依日期保存，不會被刪除。 */
function apiDeleteSemester(p, admin) {
  var all = readAll("Semesters");
  var target = null;
  all.forEach(function (s) { if (s.id === p.id) target = s; });
  if (!target) throw fail("找不到這個學期");
  if (all.length <= 1) throw fail("至少要保留一個學期");
  writeAll("Semesters", all.filter(function (s) { return s.id !== target.id; }));
  writeAll("Timetable", readAll("Timetable").filter(function (t) { return t.semesterId !== target.id; }));
  logChange(admin, "刪除學期", target.label);
  return getSemesters();
}
