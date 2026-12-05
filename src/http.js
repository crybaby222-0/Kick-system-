import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) { super(message || code); this.status = status; this.code = code; this.extra = extra; }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.otf': 'font/otf', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    const k = part.slice(0, i).trim(); const v = part.slice(i + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch { out[k] = v; } }
  }
  return out;
}

export function cookieString(name, value, { maxAgeSec, httpOnly = true, sameSite = 'Lax', secure = true, path = '/' } = {}) {
  let s = `${name}=${encodeURIComponent(value)}; Path=${path}; SameSite=${sameSite}`;
  if (maxAgeSec !== undefined) s += `; Max-Age=${maxAgeSec}`;
  if (httpOnly) s += '; HttpOnly';
  if (secure) s += '; Secure';
  return s;
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'payload_too_large', 'Corpo da requisição grande demais')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createRouter({ config }) {
  const routes = [];
  const add = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, re, keys, handler });
  };

  function clientIp(req) {
    if (config.trustProxy) {
      const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xf) return xf;
    }
    return req.socket.remoteAddress || 'unknown';
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    const send = (status, obj, headers = {}) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', ...headers, ...(res._extra || {}) });
      res.end(body);
    };
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(pathname); if (!m) continue;
        const params = {}; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        const rawBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req) : Buffer.alloc(0);
        let body = {};
        if (rawBody.length) {
          try { body = JSON.parse(rawBody.toString('utf8')); } catch { throw new HttpError(400, 'invalid_json', 'JSON inválido'); }
          if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_json', 'JSON inválido');
        }
        const cookies = parseCookies(req.headers.cookie);
        const setCookies = [];
        const ctx = {
          req, res, url, params, body, rawBody, cookies, query: Object.fromEntries(url.searchParams),
          ip: clientIp(req), path: pathname, pathWithQuery: url.pathname + url.search,
          setCookie: (c) => setCookies.push(c),
        };
        const result = await r.handler(ctx);
        const headers = setCookies.length ? { 'set-cookie': setCookies } : {};
        return send(200, result ?? { ok: true }, headers);
      }
      // arquivos estáticos
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(pathname, req, res);
      throw new HttpError(404, 'not_found', 'Rota não encontrada');
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { ok: false, error: e.code, message: e.message, ...e.extra });
      console.error('[erro]', req.method, pathname, e);
      return send(500, { ok: false, error: 'internal_error', message: 'Erro interno' });
    }
  }

  function serveStatic(pathname, req, res) {
    let rel; try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'bad_request', 'Endereço inválido'); }
    if (rel.endsWith('/')) rel += 'index.html';
    const full = path.normalize(path.join(config.publicDir, rel));
    if (!full.startsWith(config.publicDir + path.sep) && full !== config.publicDir) throw new HttpError(404, 'not_found', 'Não encontrado');
    let file = full;
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      if (path.extname(rel)) throw new HttpError(404, 'not_found', 'Não encontrado');
      file = path.join(config.publicDir, 'index.html'); // rotas do front-end
      if (!fs.existsSync(file)) throw new HttpError(404, 'not_found', 'Não encontrado');
    }
    const ext = path.extname(file).toLowerCase();
    const data = fs.readFileSync(file);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ['.otf', '.woff2', '.png', '.jpg', '.svg', '.ico'].includes(ext) ? 'public, max-age=86400' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  return { add, handle };
}
