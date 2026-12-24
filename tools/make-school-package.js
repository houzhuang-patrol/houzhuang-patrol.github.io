// 產生「他校架設套件」：node tools/make-school-package.js [輸出資料夾]
// 內容：網站檔案（config.js 留空）、通用版 Code.gs（不含本校名稱與作息）、架設說明.html，並壓成 zip。
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.join(__dirname, "..");
const outRoot = path.resolve(process.argv[2] || path.join(root, "dist"));
const name = "巡堂系統架設套件";
const out = path.join(outRoot, name);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, "網站"), { recursive: true });
fs.mkdirSync(path.join(out, "後端"), { recursive: true });

for (const f of ["index.html", "app.js", "style.css"]) {
  fs.copyFileSync(path.join(root, f), path.join(out, "網站", f));
}
fs.writeFileSync(path.join(out, "網站", "config.js"),
  "// 把 Google Apps Script 部署後得到的網址（結尾是 /exec）貼在下面的引號中間。\n" +
  'window.PATROL_API_URL = "";\n');

const GENERIC_PROFILE = `// ===== 學校預設值 開始（他校架設套件會換成通用值；架設後都可在網站「設定」修改）=====
var SCHOOL_PROFILE = {
  schoolName: "",
  semesterLabel: "",
  specialClasses: "",
  periodTimes: "1 08:40-09:20\\n2 09:30-10:10\\n3 10:30-11:10\\n4 11:20-12:00\\n5 13:30-14:10\\n6 14:20-15:00\\n7 15:10-15:50",
  dutyTitles: "教務主任,總務主任,輔導主任,學務主任,教學組長",
};
// ===== 學校預設值 結束 =====`;
const code = fs.readFileSync(path.join(root, "gas", "Code.gs"), "utf8");
const re = /\/\/ ===== 學校預設值 開始[\s\S]*?\/\/ ===== 學校預設值 結束 =====/;
if (!re.test(code)) throw new Error("Code.gs 找不到學校預設值區塊");
const generic = code.replace(re, GENERIC_PROFILE);
for (const word of ["后庄", "頭份", "苗栗", "培力"]) {
  const hit = generic.split("\n").find((l) => l.includes(word) && !/^\s*\/\//.test(l) && !/^\s*\*/.test(l));
  if (hit && !hit.includes("SPECIAL_GRADE")) throw new Error(`通用版 Code.gs 仍含有本校資料：${hit.trim()}`);
}
fs.writeFileSync(path.join(out, "後端", "Code.gs"), generic);
fs.copyFileSync(path.join(__dirname, "架設說明.html"), path.join(out, "架設說明.html"));

const zipPath = path.join(outRoot, `${name}.zip`);
fs.rmSync(zipPath, { force: true });
execFileSync("zip", ["-qr", zipPath, name], { cwd: outRoot });
console.log(zipPath);
