/**
 * guard.js — autenticação, rate limit e cabeçalhos de segurança
 * Sem dependências externas (só node:crypto).
 */
const crypto = require("crypto");

/* chave das sessões:
   - PANEL_SECRET, se existir;
   - senão, derivada da SENHA + cookie do Roblox: trocar a PANEL_PASS derruba
     todas as sessões abertas (útil se a senha vazar);
   - nunca uma chave fixa no código (antes, sem .env, qualquer um forjava sessão). */
const SECRET = process.env.PANEL_SECRET
  || ((process.env.PANEL_PASS || process.env.ROBLOX_COOKIE)
    ? crypto.createHash("sha256").update("btd-session|" + (process.env.PANEL_PASS || "") + "|" + (process.env.ROBLOX_COOKIE || "")).digest("hex")
    : crypto.randomBytes(32).toString("hex"));
const IS_PROD = process.env.NODE_ENV === "production" || process.env.RENDER === "true";

/* ── sessão assinada (HMAC) ── */
function sign(value) {
  const sig = crypto.createHmac("sha256", SECRET).update(value).digest("base64url");
  return `${value}.${sig}`;
}
function verify(token) {
  if (!token || typeof token !== "string") return null;
  const i = token.lastIndexOf(".");
  if (i < 1) return null;
  const value = token.slice(0, i);
  const sig = token.slice(i + 1);
  const expect = crypto.createHmac("sha256", SECRET).update(value).digest("base64url");
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return value;
}

const COOKIE_NAME = "btd_session";
/* sessão por INATIVIDADE: pede a senha de novo depois de 2 h sem usar o painel.
   Enquanto a pessoa usa (clica/digita), o servidor renova o prazo. As
   atualizações automáticas em segundo plano NÃO renovam — aba esquecida aberta
   também expira. Ajuste com SESSION_IDLE_MIN no .env. */
const IDLE_MIN = Math.max(5, parseInt(process.env.SESSION_IDLE_MIN || "120", 10) || 120);
const MAX_AGE = IDLE_MIN * 60; // segundos

function parseCookies(header) {
  const out = {};
  String(header || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i < 0) return;
    const raw = p.slice(i + 1).trim();
    // cookie malformado (ex.: "%E0") fazia decodeURIComponent lançar e derrubava a requisição com 500
    try { out[p.slice(0, i).trim()] = decodeURIComponent(raw); } catch { out[p.slice(0, i).trim()] = raw; }
  });
  return out;
}

/* sessões encerradas no "Sair": ficam bloqueadas até expirar (sobrevive a restart via store) */
let store = null;
try { store = require("./store"); } catch {}
const revoked = new Map(); // id -> expira em (ms)
try {
  const salvo = store ? store.readSync("revokedSessions", {}) : {};
  for (const [id, exp] of Object.entries(salvo || {})) if (exp > Date.now()) revoked.set(id, exp);
} catch {}

/** lê o token: "u|<label>|<id>|<emitido em ms>" — devolve null se inválido/expirado/revogado */
function sessionInfo(req) {
  const c = parseCookies(req.headers.cookie);
  const tok = verify(c[COOKIE_NAME]);
  if (!tok) return null;
  const [kind, label, id, ts] = tok.split("|");
  const at = Number(ts);
  // `ts` = último uso. Sem ele (formato antigo) ou parado há mais que o limite: expira
  // no SERVIDOR, não só no navegador — cookie roubado não vale pra sempre
  if (kind !== "u" || !id || !at || Date.now() - at > MAX_AGE * 1000 || at > Date.now() + 60000) return null;
  if (revoked.has(id)) return null;
  return { label, id, at };
}

function cookieFlags() {
  // Strict: o cookie nunca vai em pedido vindo de outro site (anti-CSRF)
  return ["Path=/", "HttpOnly", "SameSite=Strict",
    ...(process.env.COOKIE_SECURE === "1" || IS_PROD ? ["Secure"] : [])];
}
function writeSession(res, label, id) {
  const token = sign(`u|${label}|${id}|${Date.now()}`);
  res.setHeader("Set-Cookie", [`${COOKIE_NAME}=${encodeURIComponent(token)}`, ...cookieFlags(), `Max-Age=${MAX_AGE}`].join("; "));
  return token;
}
function setSession(res, label) {
  return writeSession(res, label, crypto.randomBytes(16).toString("hex"));
}
function clearSession(res, req) {
  const s = req ? sessionInfo(req) : null;
  if (s) {
    revoked.set(s.id, s.at + MAX_AGE * 1000);
    for (const [id, exp] of revoked) if (exp <= Date.now()) revoked.delete(id);
    if (store) store.write("revokedSessions", Object.fromEntries(revoked)).catch(() => {});
  }
  res.setHeader("Set-Cookie", [`${COOKIE_NAME}=`, ...cookieFlags(), "Max-Age=0"].join("; "));
}

/** pedido feito de dentro do próprio servidor (bot/CSV), sem passar por proxy */
function isLocal(req) {
  const a = String((req.socket && req.socket.remoteAddress) || "");
  return !req.headers["x-forwarded-for"] && (a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1");
}
function isAuthed(req, res) {
  const s = sessionInfo(req);
  if (s) {
    // renova o prazo só com uso REAL (o painel manda X-Active quando houve clique/tecla
    // nos últimos 2 min) e no máx. 1x por minuto
    if (res && req.headers["x-active"] === "1" && Date.now() - s.at > 60000) writeSession(res, s.label, s.id);
    return true;
  }
  const h = String(req.headers.authorization || "");
  /* "Bearer <senha>" é SÓ para o bot, que roda no mesmo servidor. Antes valia
     vindo da internet também: dava pra testar senhas à vontade por qualquer
     rota da API, sem passar pelo limite de tentativas do login. */
  if (h.startsWith("Bearer ") && isLocal(req)) {
    const pass = process.env.PANEL_PASS || "";
    if (!pass) return false;
    const given = Buffer.from(h.slice(7).trim());
    const want = Buffer.from(pass);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }
  return false;
}

/** gate: tudo /api/* exige sessão, exceto a whitelist */
const OPEN_PATHS = ["/api/login", "/api/config", "/healthz"];
function authGate(req, res, next) {
  /* o Express casa rotas SEM diferenciar maiúsculas ("/API/analytics" cai em
     "/api/analytics") e aceita "%61" etc. A checagem antiga olhava o texto cru,
     então "/API/..." passava sem senha. Normaliza antes de decidir. */
  let p;
  try { p = decodeURIComponent(req.path); } catch { return res.status(400).json({ error: "bad path" }); }
  p = p.toLowerCase().replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
  if (!p.startsWith("/api") && !p.startsWith("/assets")) return next();
  // respostas da API nunca ficam guardadas em cache de navegador/proxy
  res.setHeader("Cache-Control", "no-store");
  /* anti-CSRF: pedido que MUDA algo (POST/PUT/DELETE) só vale se vier do
     próprio painel. Navegador sempre manda Origin nesses pedidos. */
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !isLocal(req)) {
    const origem = String(req.headers.origin || req.headers.referer || "");
    let hostOrigem = "";
    try { hostOrigem = origem ? new URL(origem).host : ""; } catch {}
    if (!hostOrigem || hostOrigem !== String(req.headers.host || "")) return res.status(403).json({ error: "Origem não permitida." });
  }
  if (OPEN_PATHS.includes(p)) return next();
  if (isAuthed(req, res)) return next();
  return res.status(401).json({ error: "unauthorized", auth: true });
}

/* ── IP real do cliente ──
   No Render o X-Forwarded-For chega assim: "<cliente>, <Cloudflare>, <Render>".
   Cada proxy ACRESCENTA no fim, então o começo da lista é o que o navegador
   mandou — dá pra falsificar e fugir do limite de login. Contamos do FIM:
   pulamos os proxies confiáveis (2 por padrão: Cloudflare + Render).
   Ajuste com TRUSTED_PROXY_HOPS no .env se a infraestrutura mudar. */
const PROXY_HOPS = Math.max(0, parseInt(process.env.TRUSTED_PROXY_HOPS || "2", 10) || 0);
function clientIp(req) {
  const list = String(req.headers["x-forwarded-for"] || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.length) return String(req.socket.remoteAddress || "?");
  // lista menor que o esperado: o mais à esquerda já foi gravado por um proxy nosso
  return list[Math.max(0, list.length - 1 - PROXY_HOPS)];
}

/* ── rate limit em memória ── */
function rateLimiter({ windowMs = 60000, max = 60, key = "rl" } = {}) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now - v.first > windowMs) hits.delete(k);
  }, windowMs).unref();

  return (req, res, next) => {
    const ip = clientIp(req);
    const k = ip + ":" + key;
    const now = Date.now();
    let v = hits.get(k);
    if (!v || now - v.first > windowMs) { v = { n: 0, first: now }; hits.set(k, v); }
    v.n++;
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - v.n)));
    if (v.n > max) {
      const retry = Math.ceil((windowMs - (now - v.first)) / 1000);
      res.setHeader("Retry-After", String(retry));
      return res.status(429).json({ error: "Muitas requisições. Aguarde " + retry + "s.", retryAfter: retry });
    }
    next();
  };
}

/* ── cabeçalhos ── */
function secureHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: https:",
    "connect-src 'self' https://api.ipify.org https://ipapi.co",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "));
  next();
}

/** compara strings em tempo constante */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { IDLE_MIN, IS_PROD, clientIp, isLocal, sign, verify, setSession, clearSession, isAuthed, authGate, rateLimiter, secureHeaders, safeEqual };
