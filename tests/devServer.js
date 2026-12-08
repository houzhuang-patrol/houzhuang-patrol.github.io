// 本機預覽：node tests/devServer.js [port]
// 以 gasMock 模擬後端（資料只存在記憶體），前端由儲存庫根目錄提供。
const http = require("http");
const fs = require("fs");
const path = require("path");
const { createGas } = require("./gasMock");

function startServer(port = 0) {
  const gas = createGas();
  const root = path.join(__dirname, "..");
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(gas.raw(body));
      });
      return;
    }
    let p = decodeURIComponent(req.url.split("?")[0]);
    if (p === "/") p = "/index.html";
    if (p === "/config.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.end('window.PATROL_API_URL = "/api";');
      return;
    }
    const file = path.join(root, path.normalize(p));
    if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": (types[path.extname(file)] || "application/octet-stream") + "; charset=utf-8" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(port, () => resolve({ server, gas, port: server.address().port })));
}

module.exports = { startServer };

if (require.main === module) {
  startServer(Number(process.argv[2]) || 8787).then(({ port }) => console.log(`http://localhost:${port}/`));
}
