const http = require('http');
const os = require('os');
const { Pool } = require('pg');

// pg reads PGHOST, PGPORT, PGDATABASE (ConfigMap) and PGUSER, PGPASSWORD (Secret) from env
const pool = new Pool({ connectionTimeoutMillis: 2000 });

async function init() {
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS items (id SERIAL PRIMARY KEY, name TEXT)');
    console.log('db ready');
  } catch (e) {
    console.log('db not ready:', e.message);
    setTimeout(init, 3000);
  }
}
init();

const send = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body) + '\n');
};

http.createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') return send(res, 200, { status: 'ok' });            // liveness
    if (req.url === '/ready') { await pool.query('SELECT 1'); return send(res, 200, { status: 'ready' }); } // readiness
    if (req.url === '/items' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const r = await pool.query('INSERT INTO items(name) VALUES($1) RETURNING *', [body || 'item']);
      return send(res, 201, r.rows[0]);
    }
    if (req.url === '/items') return send(res, 200, (await pool.query('SELECT * FROM items ORDER BY id')).rows);
    if (req.url === '/slow') { await new Promise(r => setTimeout(r, 70000)); return send(res, 200, { slow: true }); } // 504 demo
    send(res, 200, { app: process.env.APP_NAME, version: process.env.APP_VERSION, pod: os.hostname() });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}).listen(process.env.PORT || 3000);

process.on('SIGTERM', () => process.exit(0));
