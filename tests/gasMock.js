// 在 Node 中模擬 Apps Script 執行環境（SpreadsheetApp、Utilities、CacheService…），
// 讓 gas/Code.gs 原封不動地在本機執行，用於自動化測試。
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

function makeSheet(name) {
  const data = []; // 二維陣列，data[r][c]，r/c 從 0 起算
  const sheet = {
    _data: data,
    getName: () => name,
    getMaxRows: () => 1000,
    getLastRow: () => {
      for (let r = data.length - 1; r >= 0; r--) if ((data[r] || []).some((v) => v !== "" && v != null)) return r + 1;
      return 0;
    },
    setFrozenRows() {},
    deleteRow(r) { data.splice(r - 1, 1); },
    getRange(row, col, nr = 1, nc = 1) {
      const range = {
        setNumberFormat() { return range; },
        setFontWeight() { return range; },
        setValues(vals) {
          if (vals.length !== nr || vals.some((v) => v.length !== nc)) throw new Error(`setValues 尺寸不符 ${name}`);
          for (let i = 0; i < nr; i++) {
            data[row - 1 + i] = data[row - 1 + i] || [];
            for (let j = 0; j < nc; j++) data[row - 1 + i][col - 1 + j] = vals[i][j];
          }
          return range;
        },
        getValues() {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const r = [];
            for (let j = 0; j < nc; j++) { const v = (data[row - 1 + i] || [])[col - 1 + j]; r.push(v === undefined ? "" : v); }
            out.push(r);
          }
          return out;
        },
        clearContent() {
          for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (data[row - 1 + i]) data[row - 1 + i][col - 1 + j] = "";
          return range;
        },
      };
      return range;
    },
  };
  return sheet;
}

function createGas() {
  const sheets = new Map();
  const spreadsheet = {
    getSheets: () => [...sheets.values()],
    getSheetByName: (n) => sheets.get(n) || null,
    insertSheet: (n) => { const s = makeSheet(n); sheets.set(n, s); return s; },
  };
  const cacheStore = new Map();
  const ctx = {
    console,
    JSON, Date, Math, String, Number, Object, Array, Error, RegExp,
    SpreadsheetApp: { getActiveSpreadsheet: () => spreadsheet, openById: () => spreadsheet },
    ContentService: {
      MimeType: { JSON: "json" },
      createTextOutput: (t) => ({ _text: t, setMimeType() { return this; } }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cacheStore.has(k) ? cacheStore.get(k) : null),
        put: (k, v) => cacheStore.set(k, String(v)),
        remove: (k) => cacheStore.delete(k),
      }),
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      DigestAlgorithm: { SHA_256: "sha256" },
      Charset: { UTF_8: "utf8" },
      computeDigest: (alg, s) => [...crypto.createHash(alg).update(String(s), "utf8").digest()].map((b) => (b > 127 ? b - 256 : b)),
      base64Encode: (bytes) => Buffer.from(bytes.map((b) => (b + 256) % 256)).toString("base64"),
      formatDate: (d) => d.toISOString().slice(0, 10),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "gas", "Code.gs"), "utf8"), ctx, { filename: "Code.gs" });
  return {
    ctx, sheets, cacheStore,
    call(action, payload, token) {
      const out = ctx.doPost({ postData: { contents: JSON.stringify({ action, payload, token }) } });
      return JSON.parse(out._text);
    },
    raw(body) {
      return ctx.doPost({ postData: { contents: body } })._text;
    },
  };
}

module.exports = { createGas };
