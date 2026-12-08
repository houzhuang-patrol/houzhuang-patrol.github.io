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
  ok(gas.call("importTimetable", { rows: [[4, 3, 1, 1, "陳老師", "國語"], [4, 3, 1, 2, "林老師", "數學"]] }, adminToken));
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
  const [edited] = ok(gas.call("saveRecords", { records: [{ ...pRec, codes: ["A-2", "B-1"] }] }, adminToken));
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

test("不合法的請求內容", () => {
  assert.strictEqual(JSON.parse(gas.raw("not json")).ok, false);
  assert.strictEqual(gas.call("nope", {}).ok, false);
});

console.log(`\n全部 ${passed} 項測試通過`);
