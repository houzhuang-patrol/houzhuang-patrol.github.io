// 後端 API 測試：node tests/api.test.js
const assert = require("assert");
const { createGas } = require("./gasMock");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("✓", name);
}

const gas = createGas();
const ok = (res) => { assert.ok(res.ok, res.error); return res.data; };

let adminToken, patrolToken, patrolId;

test("首次使用需要建立管理員", () => {
  assert.strictEqual(ok(gas.call("bootstrap")).needsSetup, true);
  const r = ok(gas.call("setupAdmin", { username: "admin", name: "王組長", title: "教學組長", password: "secret1" }));
  adminToken = r.token;
  assert.strictEqual(r.user.role, "admin");
  assert.strictEqual(ok(gas.call("bootstrap")).needsSetup, false);
  assert.strictEqual(gas.call("setupAdmin", { username: "x", name: "x", password: "secret1" }).ok, false);
});

test("登入：密碼錯誤被拒，正確可登入", () => {
  assert.strictEqual(gas.call("login", { username: "admin", password: "wrong!" }).ok, false);
  assert.ok(ok(gas.call("login", { username: "ADMIN", password: "secret1" })).token);
});

test("未登入呼叫回傳 AUTH", () => {
  const r = gas.call("init", {}, "bad-token");
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, "AUTH");
});

test("管理員新增巡堂人員；帳號不可重複；巡堂人員不能管理", () => {
  const u = ok(gas.call("saveUser", { username: "t01", name: "李主任", title: "教務主任", role: "patrol", password: "pass123" }, adminToken));
  patrolId = u.id;
  assert.strictEqual(gas.call("saveUser", { username: "T01", name: "x", password: "pass123" }, adminToken).ok, false);
  patrolToken = ok(gas.call("login", { username: "t01", password: "pass123" })).token;
  assert.strictEqual(gas.call("listUsers", {}, patrolToken).ok, false);
  assert.strictEqual(gas.call("importTimetable", { rows: [[1, 1, 1, 1, "a", "b"]] }, patrolToken).ok, false);
});

test("匯入課表並由 init 取回；預設代碼與設定存在", () => {
  const sem = ok(gas.call("init", {}, adminToken)).semesters[0];
  assert.strictEqual(sem.label, "115 學年度第 1 學期");
  assert.strictEqual(sem.startDate, "2026-08-01");
  assert.strictEqual(sem.endDate, "2027-01-31");
  assert.strictEqual(gas.call("importTimetable", { rows: [[4, 3, 1, 1, "x", "y"]] }, adminToken).ok, false); // 沒指定學期
  ok(gas.call("importTimetable", { semesterId: sem.id, rows: [[4, 3, 1, 1, "陳老師", "國語"], [4, 3, 1, 2, "林老師", "數學"]] }, adminToken));
  const d = ok(gas.call("init", {}, patrolToken));
  assert.deepStrictEqual(d.timetable[0], [4, 3, 1, 1, "陳老師", "國語"]);
  assert.strictEqual(d.codes.length, 8);
  assert.strictEqual(d.settings.schoolName, "苗栗縣頭份市后庄國小");
});

test("新增紀錄；同日同節同班再存會更新而不重複", () => {
  const base = { date: "2026-11-19", period: 3, grade: 1, classNo: 1, subject: "國語", teacher: "陳老師", codes: ["A-1", "B-1"], fact: "按表上課\n學生專心學習" };
  const [r1] = ok(gas.call("saveRecords", { records: [base] }, patrolToken));
  assert.strictEqual(r1.weekday, 4);
  const [r2] = ok(gas.call("saveRecords", { records: [{ ...base, codes: ["A-1", "B-2"], note: "後排講話" }] }, patrolToken));
  assert.strictEqual(r1.id, r2.id);
  const day = ok(gas.call("getDay", { date: "2026-11-19" }, patrolToken));
  assert.strictEqual(day.length, 1);
  assert.strictEqual(day[0].codes, "A-1,B-2");
  assert.strictEqual(day[0].userName, "李主任");
});

test("不存在的代碼會被濾掉", () => {
  const [r] = ok(gas.call("saveRecords", { records: [{ date: "2026-11-19", period: 3, grade: 1, classNo: 2, codes: ["A-1", "Z-9"] }] }, patrolToken));
  assert.strictEqual(r.codes, "A-1");
});

test("巡堂人員只看得到、改得到自己的紀錄；管理員可看全部", () => {
  ok(gas.call("saveRecords", { records: [{ date: "2026-11-20", period: 1, grade: 1, classNo: 1, codes: ["A-1"] }] }, adminToken));
  const mine = ok(gas.call("listRecords", { from: "2026-11-01", to: "2026-11-31" }, patrolToken));
  assert.ok(mine.every((r) => r.userId === patrolId));
  const all = ok(gas.call("listRecords", { from: "2026-11-01", to: "2026-11-31" }, adminToken));
  assert.strictEqual(all.length, 3);
  const adminRec = all.find((r) => r.userName === "王組長");
  assert.strictEqual(gas.call("deleteRecord", { id: adminRec.id }, patrolToken).ok, false);
  assert.strictEqual(gas.call("saveRecords", { records: [{ ...adminRec, codes: ["A-3"] }] }, patrolToken).ok, false);
  // 管理員修改別人的紀錄，紀錄仍屬於原巡堂人員
  const pRec = all.find((r) => r.userId === patrolId && r.classNo === 1);
  const [edited] = ok(gas.call("saveRecords", { records: [{ ...pRec, codes: ["A-1", "B-2"] }] }, adminToken));
  assert.strictEqual(edited.userId, patrolId);
  const filtered = ok(gas.call("listRecords", { from: "2026-11-01", to: "2026-11-31", userId: patrolId }, adminToken));
  assert.strictEqual(filtered.length, 2);
});

test("刪除紀錄", () => {
  const all = ok(gas.call("listRecords", { from: "2026-11-01", to: "2026-11-31" }, adminToken));
  ok(gas.call("deleteRecord", { id: all[0].id }, adminToken));
  assert.strictEqual(ok(gas.call("listRecords", { from: "2026-11-01", to: "2026-11-31" }, adminToken)).length, 2);
});

test("設定與事實代碼可修改", () => {
  const s = ok(gas.call("saveSettings", { reportNotes: "第一點\n第二點", duty: JSON.stringify({ 1: patrolId }) }, adminToken));
  assert.strictEqual(s.reportNotes, "第一點\n第二點");
  assert.strictEqual(JSON.parse(ok(gas.call("init", {}, patrolToken)).settings.duty)[1], patrolId);
  const codes = ok(gas.call("saveCodes", { codes: [{ code: "A-1", label: "正常", fact: "按表上課" }, { code: "B-1", label: "專心", fact: "專心" }] }, adminToken));
  assert.strictEqual(codes.length, 2);
  assert.strictEqual(gas.call("saveCodes", { codes: [{ code: "A-1", label: "x" }, { code: "A-1", label: "y" }] }, adminToken).ok, false);
});

test("學期：新增、不可重疊、各學期課表分開、刪除", () => {
  const first = ok(gas.call("init", {}, adminToken)).semesters[0];
  assert.strictEqual(gas.call("saveSemester", { label: "115 學年度第 2 學期", startDate: "2027-01-15", endDate: "2027-07-31" }, adminToken).ok, false);
  const sems = ok(gas.call("saveSemester", { label: "115 學年度第 2 學期", startDate: "2027-02-01", endDate: "2027-07-31" }, adminToken));
  assert.strictEqual(sems.length, 2);
  assert.strictEqual(sems[0].label, "115 學年度第 2 學期"); // 新的在前
  const second = sems[0];
  ok(gas.call("importTimetable", { semesterId: second.id, rows: [[1, 1, 1, 1, "新老師", "英語"]] }, adminToken));
  assert.strictEqual(ok(gas.call("getTimetable", { semesterId: first.id }, patrolToken)).length, 2);
  assert.deepStrictEqual(ok(gas.call("getTimetable", { semesterId: second.id }, patrolToken)), [[1, 1, 1, 1, "新老師", "英語"]]);
  // init 取今天（2026 年 12 月）所在學期的課表
  const d = ok(gas.call("init", {}, patrolToken));
  assert.strictEqual(d.timetableSemesterId, first.id);
  assert.strictEqual(d.timetable.length, 2);
  ok(gas.call("saveSemester", { id: second.id, label: "115 學年度第 2 學期", startDate: "2027-02-02", endDate: "2027-07-30" }, adminToken));
  const after = ok(gas.call("deleteSemester", { id: second.id }, adminToken));
  assert.strictEqual(after.length, 1);
  assert.strictEqual(ok(gas.call("getTimetable", { semesterId: second.id }, adminToken)).length, 0);
  assert.strictEqual(gas.call("deleteSemester", { id: first.id }, adminToken).ok, false); // 至少保留一個
  assert.strictEqual(gas.call("saveSemester", { label: "x", startDate: "2027-02-01", endDate: "2027-07-31" }, patrolToken).ok, false);
});

test("自行註冊：未設註冊碼不開放；註冊碼錯誤被拒；成功後為巡堂人員", () => {
  assert.strictEqual(ok(gas.call("bootstrap")).signupEnabled, false);
  assert.strictEqual(gas.call("register", { code: "", username: "z1", name: "趙主任", password: "abcdef" }).ok, false);
  ok(gas.call("saveSettings", { signupCode: "hz2026" }, adminToken));
  assert.strictEqual(ok(gas.call("bootstrap")).signupEnabled, true);
  assert.strictEqual(gas.call("register", { code: "wrong", username: "z1", name: "趙主任", password: "abcdef" }).ok, false);
  assert.strictEqual(gas.call("register", { code: "hz2026", username: "admin", name: "x", password: "abcdef" }).ok, false);
  const r = ok(gas.call("register", { code: "hz2026", username: "z1", name: "趙主任", title: "輔導主任", password: "abcdef" }));
  assert.strictEqual(r.user.role, "patrol");
  assert.strictEqual(r.user.title, "輔導主任");
  ok(gas.call("login", { username: "z1", password: "abcdef" }));
  // 註冊碼只有管理員看得到
  assert.strictEqual(ok(gas.call("init", {}, r.token)).settings.signupCode, undefined);
  assert.strictEqual(ok(gas.call("init", {}, adminToken)).settings.signupCode, "hz2026");
});

test("舊版資料升級：沒有學期欄位的課表自動歸到第一個學期", () => {
  const { createGas } = require("./gasMock");
  const old = createGas();
  // 模擬舊版：先建立分頁，再拿掉 Semesters、把課表改成舊表頭（沒有 semesterId）
  old.call("bootstrap");
  old.sheets.delete("Semesters");
  const tt = old.sheets.get("Timetable");
  tt._data.length = 0;
  tt._data.push(["weekday", "period", "grade", "classNo", "teacher", "subject"], ["2", "1", "3", "4", "舊老師", "數學"]);
  old.cacheStore.clear(); // 模擬貼上新版程式：快取是全新的
  const t = ok(old.call("setupAdmin", { username: "a", name: "a", password: "secret1" })).token;
  const d = ok(old.call("init", {}, t));
  assert.strictEqual(d.semesters.length, 1);
  assert.deepStrictEqual(d.timetable, [[2, 1, 3, 4, "舊老師", "數學"]]);
  assert.strictEqual(tt._data[0][6], "semesterId");
});

test("停用帳號後無法使用；重設密碼生效；變更密碼", () => {
  ok(gas.call("saveUser", { id: patrolId, username: "t01", name: "李主任", role: "patrol", active: false }, adminToken));
  // 快取中的 session 仍會在讀取使用者時被擋下
  assert.strictEqual(gas.call("init", {}, patrolToken).code, "AUTH");
  assert.strictEqual(gas.call("login", { username: "t01", password: "pass123" }).ok, false);
  ok(gas.call("saveUser", { id: patrolId, username: "t01", name: "李主任", role: "patrol", active: true, password: "newpass1" }, adminToken));
  const t = ok(gas.call("login", { username: "t01", password: "newpass1" })).token;
  assert.strictEqual(gas.call("changePassword", { oldPassword: "nope", newPassword: "abcdef" }, t).ok, false);
  ok(gas.call("changePassword", { oldPassword: "newpass1", newPassword: "abcdef" }, t));
  ok(gas.call("login", { username: "t01", password: "abcdef" }));
});

test("管理員不能停用自己", () => {
  const me = ok(gas.call("init", {}, adminToken)).user;
  assert.strictEqual(gas.call("saveUser", { id: me.id, username: "admin", name: "王組長", role: "admin", active: false }, adminToken).ok, false);
  // 不能把別人設成管理員（管理權限只有管理員本人）
  const boss = ok(gas.call("saveUser", { username: "boss", name: "校長", title: "校長", role: "admin", password: "pass123" }, adminToken));
  assert.strictEqual(boss.role, "patrol");
  const bossToken = ok(gas.call("login", { username: "boss", password: "pass123" })).token;
  assert.strictEqual(gas.call("listUsers", {}, bossToken).ok, false);
  assert.strictEqual(gas.call("saveSettings", { schoolName: "x" }, bossToken).ok, false);
  assert.strictEqual(ok(gas.call("saveUser", { id: me.id, username: "admin", name: "王組長", role: "patrol", active: true }, adminToken)).role, "admin");
});

test("登出後 token 失效", () => {
  const t = ok(gas.call("login", { username: "admin", password: "secret1" })).token;
  ok(gas.call("logout", {}, t));
  assert.strictEqual(gas.call("init", {}, t).code, "AUTH");
});

test("連續輸錯 5 次密碼會暫時鎖定", () => {
  for (let i = 0; i < 5; i++) gas.call("login", { username: "admin", password: "bad" });
  const r = gas.call("login", { username: "admin", password: "secret1" });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /過多/);
});

test("紀錄日期不照順序（補登舊日期）也能正確讀取", () => {
  const mk = (date, g) => ({ date, period: 5, grade: g, classNo: 9, codes: ["A-1", "B-1"] });
  ok(gas.call("saveRecords", { records: [mk("2026-03-10", 1), mk("2026-03-02", 2), mk("2026-03-20", 3), mk("2026-03-02", 4)] }, adminToken));
  assert.deepStrictEqual(ok(gas.call("getDay", { date: "2026-03-02" }, adminToken)).map((r) => r.grade).sort(), [2, 4]);
  assert.deepStrictEqual(ok(gas.call("listRecords", { from: "2026-03-01", to: "2026-03-15" }, adminToken)).map((r) => r.grade), [2, 4, 1]);
  // 同一天同班再存一次是更新，不會多一筆
  ok(gas.call("saveRecords", { records: [{ ...mk("2026-03-02", 2), fact: "已更新" }] }, adminToken));
  const day = ok(gas.call("getDay", { date: "2026-03-02" }, adminToken));
  assert.strictEqual(day.length, 2);
  const rec = day.find((r) => r.grade === 2);
  assert.strictEqual(rec.fact, "已更新");
  ok(gas.call("deleteRecord", { id: rec.id, date: rec.date }, adminToken));
  assert.strictEqual(ok(gas.call("getDay", { date: "2026-03-02" }, adminToken)).length, 1);
  const init = ok(gas.call("init", { date: "2026-03-20" }, adminToken));
  assert.deepStrictEqual(init.dayRecords.map((r) => r.grade), [3]);
});

test("培力班：手動新增課表、可記錄、重新匯入全校課表時保留", () => {
  const init = ok(gas.call("init", {}, adminToken));
  const semesterId = init.timetableSemesterId;
  let r = ok(gas.call("saveLesson", { semesterId, weekday: 2, period: 3, grade: 20, classNo: 1, subject: "數學培力", teacher: "張老師" }, adminToken));
  assert.ok(r.timetable.some((t) => t[2] === 20 && t[3] === 1 && t[5] === "數學培力"));
  // 再存一次是修改，不會多一筆
  r = ok(gas.call("saveLesson", { semesterId, weekday: 2, period: 3, grade: 20, classNo: 1, subject: "國語培力", teacher: "張老師" }, adminToken));
  assert.strictEqual(r.timetable.filter((t) => t[2] === 20).length, 1);
  ok(gas.call("saveRecords", { records: [{ date: "2026-12-08", period: 3, grade: 20, classNo: 1, codes: ["A-1", "B-1"] }] }, adminToken));
  assert.strictEqual(gas.call("saveRecords", { records: [{ date: "2026-12-08", period: 3, grade: 15, classNo: 1 }] }, adminToken).ok, false);
  ok(gas.call("importTimetable", { semesterId, rows: [[1, 1, 1, 1, "林老師", "國語"]] }, adminToken));
  const tt = ok(gas.call("getTimetable", { semesterId }, adminToken));
  assert.deepStrictEqual(tt.filter((t) => t[2] === 20), [[2, 3, 20, 1, "張老師", "國語培力"]]);
  // 早修（節次 0）、同一節兩位老師
  r = ok(gas.call("saveLesson", { semesterId, weekday: 2, period: 0, grade: 20, classNo: 2, subject: "國語、數學", teacher: "王老師、李老師" }, adminToken));
  assert.ok(r.timetable.some((t) => t[1] === 0 && t[4] === "王老師、李老師"));
  ok(gas.call("saveRecords", { records: [{ date: "2026-12-08", period: 0, grade: 20, classNo: 2, codes: ["A-1", "B-1"] }] }, adminToken));
  assert.ok(ok(gas.call("getDay", { date: "2026-12-08" }, adminToken)).some((x) => x.period === 0 && x.grade === 20));
  ok(gas.call("saveLesson", { semesterId, weekday: 2, period: 0, grade: 20, classNo: 2, subject: "", teacher: "" }, adminToken));
  // 清除這一節
  r = ok(gas.call("saveLesson", { semesterId, weekday: 2, period: 3, grade: 20, classNo: 1, subject: "", teacher: "" }, adminToken));
  assert.strictEqual(r.timetable.filter((t) => t[2] === 20).length, 0);
  assert.strictEqual(gas.call("saveLesson", { semesterId, weekday: 2, period: 3, grade: 20, classNo: 1, subject: "x" }, patrolToken).ok, false);
});

test("更正教師姓名：課表、巡堂紀錄一起改，之後匯入自動套用", () => {
  const init = ok(gas.call("init", {}, adminToken));
  const semesterId = init.timetableSemesterId;
  ok(gas.call("importTimetable", { semesterId, rows: [[1, 1, 1, 1, "林?芳", "國語"], [1, 2, 1, 1, "王大明、林?芳", "協同"], [1, 3, 1, 1, "林?芳華", "數學"]] }, adminToken));
  ok(gas.call("saveRecords", { records: [{ date: "2026-12-07", period: 1, grade: 1, classNo: 1, teacher: "林?芳", subject: "國語", codes: ["A-1", "B-1"] }] }, adminToken));
  const r = ok(gas.call("renameTeacher", { semesterId, from: "林?芳", to: "林𣿬芳", records: true }, adminToken));
  assert.strictEqual(r.lessons, 2);
  assert.strictEqual(r.records, 1);
  assert.deepStrictEqual(r.timetable.map((t) => t[4]), ["林𣿬芳", "王大明、林𣿬芳", "林?芳華"]);
  assert.strictEqual(ok(gas.call("getDay", { date: "2026-12-07" }, adminToken)).find((x) => x.period === 1 && x.grade === 1).teacher, "林𣿬芳");
  ok(gas.call("importTimetable", { semesterId, rows: [[3, 1, 2, 1, "林?芳", "國語"]] }, adminToken));
  assert.strictEqual(ok(gas.call("getTimetable", { semesterId }, adminToken))[0][4], "林𣿬芳");
  assert.strictEqual(gas.call("renameTeacher", { semesterId, from: "沒有這人", to: "x" }, adminToken).ok, false);
});

test("代課、調課：記錄上課狀況", () => {
  const saved = ok(gas.call("saveRecords", { records: [
    { date: "2026-12-09", period: 2, grade: 3, classNo: 3, subject: "國語", teacher: "代課張老師", status: "sub", codes: ["A-1", "B-1"] },
    { date: "2026-12-09", period: 3, grade: 3, classNo: 3, subject: "體育", teacher: "李老師", status: "swap", codes: ["A-1", "B-1"] },
    { date: "2026-12-09", period: 4, grade: 3, classNo: 3, subject: "數學", teacher: "王老師", status: "亂填", codes: ["A-1", "B-1"] },
  ] }, adminToken));
  assert.deepStrictEqual(saved.map((r) => r.status), ["sub", "swap", ""]);
  const day = ok(gas.call("getDay", { date: "2026-12-09" }, adminToken)).filter((r) => r.grade === 3 && r.classNo === 3);
  assert.deepStrictEqual(day.map((r) => r.status).sort(), ["", "sub", "swap"]);
});

test("舊版紀錄表自動加上「上課狀況」欄位", () => {
  const { createGas } = require("./gasMock");
  const old = createGas();
  old.call("bootstrap");
  const rs = old.sheets.get("Records");
  rs._data[0].pop(); // 拿掉 status 表頭，模擬舊版
  old.cacheStore.clear();
  old.call("bootstrap");
  assert.strictEqual(rs._data[0][16], "status");
});

test("事實代碼可設定哪些是正常；舊資料沿用預設", () => {
  const { createGas } = require("./gasMock");
  const g = createGas();
  const t = ok(g.call("setupAdmin", { username: "a", name: "a", password: "secret1" })).token;
  let codes = ok(g.call("init", {}, t)).codes;
  assert.deepStrictEqual(codes.filter((c) => c.normal).map((c) => c.code), ["A-1", "A-2", "B-1"]);
  codes = ok(g.call("saveCodes", { codes: [
    { code: "A-1", label: "正常", fact: "按表上課", normal: true },
    { code: "A-2", label: "與課表不符", fact: "授課科目與課表不相符", normal: false },
    { code: "A-3", label: "表現良好", fact: "教學表現良好", normal: true },
  ] }, t));
  assert.deepStrictEqual(codes.map((c) => c.normal), [true, false, true]);
  // 舊版分頁沒有 normal 欄：補上表頭，空白時沿用預設
  const cs = g.sheets.get("Codes");
  cs._data[0].pop(); cs._data.slice(1).forEach((r) => { r.length = 5; });
  g.cacheStore.clear();
  codes = ok(g.call("init", {}, t)).codes;
  assert.strictEqual(cs._data[0][5], "normal");
  assert.deepStrictEqual(codes.map((c) => c.normal), [true, true, false]);
});

test("不合法的請求內容", () => {
  assert.strictEqual(JSON.parse(gas.raw("not json")).ok, false);
  assert.strictEqual(gas.call("nope", {}).ok, false);
});

console.log(`\n全部 ${passed} 項測試通過`);
