const http = require("http");

const port = process.env.PORT || 3000;
const simulateFail = process.env.SIMULATE_FAIL === "true";
const appVersion = process.env.APP_VERSION || "dev";

const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    if (simulateFail) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "unhealthy", version: appVersion }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", version: appVersion }));
    return;
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(`Minimal Node.js service (${appVersion})\n`);
});

server.listen(port, () => {
  console.log(`Listening on changeed port :${port}`);
});