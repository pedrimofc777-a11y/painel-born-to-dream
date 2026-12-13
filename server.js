require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const { log } = require("./lib/logger");
const guard = require("./lib/guard");
const store = require("./lib/store");
const { expo, delay } = require("./lib/backoff");
const L = log("server");

/* rede de segurança: um erro esquecido numa rota async NÃO pode derrubar o
   painel + bot inteiros (o Node encerra o processo por padrão). Registra e segue. */
process.on("unhandledRejection", (e) => { try { L.error("erro não tratado (servidor seguiu no ar)", { err: e && (e.message || String(e)) }); } catch {} });
const app = express();
app.disable("x-powered-by"); // não anuncia "Express" pra quem estiver sondando
app.use(express.json({ limit: "256kb" }));
const PORT = process.env.PORT || 3000;
const GROUP_ID = process.env.ROBLOX_GROUP_ID || "190007685";
/* várias chaves do Open Cloud: ROBLOX_API_KEY, ROBLOX_API_KEY_2, ROBLOX_API_KEY_3.
   Cada chamada tenta uma por uma até achar a que tem a permissão. */
const API_KEYS = ["ROBLOX_API_KEY", "ROBLOX_API_KEY_2", "ROBLOX_API_KEY_3"]
  .map((name) => ({ name, key: String(process.env[name] || "").trim() }))
  .filter((k) => k.key);
const API_KEY = API_KEYS.length ? API_KEYS[0].key : "";
const COOKIE_RAW = process.env.ROBLOX_COOKIE || "";
const PANEL_PASS = process.env.PANEL_PASS || "";
if (!PANEL_PASS && process.env.NODE_ENV === "production") {
  L.warn("PANEL_PASS não definido — defina uma senha no .env para proteger o painel");
}
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const AI_PROVIDER = (process.env.AI_PROVIDER || "").toLowerCase();
const WA_PHONE = (process.env.WA_PHONE || "").split(",").map((s) => s.replace(/\D/g, "")).filter(Boolean);
const WA_APIKEY = (process.env.WA_APIKEY || "").split(",").map((s) => s.trim()).filter(Boolean);
// Cada número precisa da PRÓPRIA chave (ative cada um no bot, na mesma ordem).
// Ex: WA_PHONE=5511A,5522B + WA_APIKEY=chaveA,chaveB
async function sendWhats(text) {
  if (!WA_PHONE.length || !WA_APIKEY.length) return { ok: false, error: "no-config" };
  let ok = 0, err = null, resposta = "";
  for (let i = 0; i < WA_PHONE.length; i++) {
    const apikey = WA_APIKEY[i] || WA_APIKEY[0];
    try {
      /* codificação de formulário (espaço = "+"): o CallMeBot às vezes não decodificava
         o %XX do encodeURIComponent e a mensagem chegava cheia de %F0%9F... */
      const url = "https://api.callmebot.com/whatsapp.php?" + new URLSearchParams({ phone: WA_PHONE[i], text: text.slice(0, 700), apikey }).toString();
      const r = await fetch(url);
      const body = await r.text().catch(() => "");
      const limpo = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      resposta = limpo.slice(0, 300); // o que o CallMeBot disse (aparece no /zap)
      if (r.ok && !/error|not authorized|not allowed|invalid|blocked|limit/i.test(limpo.slice(0, 300))) { ok++; }
      else { err = (limpo.slice(0, 160) || ("http-" + r.status)); L.warn("whats: CallMeBot recusou", { numero: "…" + WA_PHONE[i].slice(-4), status: r.status, resposta: err }); }
    } catch (e) { err = e.message; L.warn("whats: falha de rede", { err: e.message }); }
    if (i < WA_PHONE.length - 1) await new Promise((rr) => setTimeout(rr, 6000));
  }
  waStatus.ultimoEnvio = { at: Date.now(), ok: !!ok, erro: ok ? null : err, resposta };
  return ok ? { ok: true, resposta } : { ok: false, error: err, resposta };
}
/* diagnóstico do WhatsApp: cada etapa fica registrada (antes falhava calado) */
const waStatus = { ultimaLeitura: null, ultimoEnvio: null, vendasAvisadas: 0 };
/* ── textos do WhatsApp (formatação do próprio WhatsApp: *negrito* _itálico_) ── */
const WA_LINHA = "- - - - - - - - - -"; // traço simples: os ━ viravam %E2%94%81 x15 e estouravam a mensagem
const fmtBR = (n) => Number(n || 0).toLocaleString("pt-BR");
const corta = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
function emNatal() { const md = spDateKey(new Date()).slice(5); return md >= "12-01" || md <= "01-06"; }
/** vendas de HOJE (SP): arquivo + as que acabaram de chegar, sem contar 2x */
function vendasHoje(extra) {
  const hoje = spDateKey(new Date());
  const vistas = new Set(); let n = 0, robux = 0;
  for (const t of [...(extra || []), ...arquivo.txs]) {
    if (spDateKey(t.created) !== hoje || vistas.has(t.created)) continue;
    vistas.add(t.created); n++; robux += getRobux(t);
  }
  return { n, robux };
}
function waVendaTexto(t, recentes) {
  const a = getAsset(t), ag = t.agent || {};
  const quando = new Date(t.created).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const h = vendasHoje(recentes);
  return [
    (emNatal() ? "🎄💰" : "💰") + " *VENDA NOVA — Born to Dream*",
    WA_LINHA,
    `🛍️ *Item:* ${corta(a.name, 60)}`,
    `👤 *Comprador:* ${ag.name || "?"}`,
    `💎 *Valor:* R$ ${fmtBR(getRobux(t))}`,
    `🕒 *Horário:* ${quando} (SP)`,
    WA_LINHA,
    `📊 *Hoje:* ${fmtBR(h.n)} venda(s) • R$ ${fmtBR(h.robux)}`,
    a.id ? `🔗 roblox.com/catalog/${a.id}` : "",
  ].filter(Boolean).join("\n");
}
function waRelatorioTexto(d) {
  const br = (k) => `${k.slice(8, 10)}/${k.slice(5, 7)}`;
  const dv = d.sales - d.prevSales, dr = d.robux - d.prevRobux;
  const pct = d.prevRobux ? Math.round((dr / d.prevRobux) * 100) : null;
  const seta = dr > 0 ? "📈" : dr < 0 ? "📉" : "➖";
  const sinal = (v) => (v >= 0 ? "+" : "") + fmtBR(v);
  const top = (d.top || []).slice(0, 3).map((x, i) => `${["🥇", "🥈", "🥉"][i]} ${corta(x.name, 40)} — ${x.vendas}x (R$ ${fmtBR(x.robux)})`);
  return [
    `📊 *RELATÓRIO DIÁRIO — ${br(d.date)}*`,
    "_Born to Dream_",
    WA_LINHA,
    `🛒 *Vendas:* ${fmtBR(d.sales)}`,
    `💰 *Total:* R$ ${fmtBR(d.robux)}`,
    `🎯 *Ticket médio:* R$ ${fmtBR(d.ticket)}`,
    `👥 *Compradores:* ${fmtBR(d.compradores)}  •  📦 *Itens:* ${fmtBR(d.distintos)}`,
    `🕐 *Melhor horário:* ${d.melhorHora >= 0 ? String(d.melhorHora).padStart(2, "0") + "h" : "—"}`,
    "",
    `📅 *Dia anterior (${br(d.prevDate)}):* ${fmtBR(d.prevSales)} vendas • R$ ${fmtBR(d.prevRobux)}`,
    `${seta} ${sinal(dv)} vendas | R$ ${sinal(dr)}${pct != null ? ` (${pct >= 0 ? "+" : ""}${pct}%)` : ""}`,
    ...(top.length ? ["", "🏆 *Top do dia*", ...top] : []),
    WA_LINHA,
    d.parcial ? "⚠️ _Leitura parcial (Roblox limitando)_" : null,
    emNatal() ? "🎄 _Boas festas!_" : null,
  ].filter((l) => l !== null).join("\n");
}
/* relatório do dia no WhatsApp às 00h00 (SP) — mesmo cálculo do Discord */
let waRepTimer = null;
async function waMandarRelatorio(dateKey) {
  const jaFoi = await store.read("waRepDia", null);
  if (jaFoi === dateKey) return;
  for (let i = 0; i < 3; i++) {
    try {
      const d = await buildDailyReport(dateKey);
      if (d && !d.error) {
        const s = await sendWhats(waRelatorioTexto(d));
        L.info("whats relatório", { dia: dateKey, ok: s.ok, err: s.error });
        if (s.ok) await store.write("waRepDia", dateKey);
        return;
      }
    } catch (e) { L.warn("whats relatório falhou", { err: e && e.message }); }
    await delay(60000);
  }
}
function waAgendarRelatorio() {
  clearTimeout(waRepTimer);
  const spMs = Date.now() - 3 * 3600 * 1000; // relógio de SP (UTC-3, sem horário de verão)
  const d = new Date(spMs);
  const prox = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  waRepTimer = setTimeout(() => {
    waMandarRelatorio(spDateKey(Date.now() - 86400000)).catch(() => {});
    waAgendarRelatorio();
  }, Math.max(3000, prox - spMs + 30000)); // 00h00m30
}

/** a cada 1 hora: 1 mensagem com todas as vendas que chegaram nesse tempo */
async function waResumo() {
  if (!WA_PHONE.length || !WA_APIKEY.length) return;
  try {
    const fila = (await store.read("waFila", [])) || [];
    if (!fila.length) return;
    const tot = fila.reduce((s, x) => s + (Number(x.robux) || 0), 0);
    const itens = {};
    fila.forEach((x) => { itens[x.item] = (itens[x.item] || 0) + 1; });
    const top = Object.entries(itens).sort((p, q) => q[1] - p[1]).slice(0, 5).map(([n, c]) => `• ${corta(n, 40)} (${c}x)`).join("\n");
    const h = vendasHoje();
    const texto = `${emNatal() ? "🎄" : "💰"} *VENDAS - última hora*\n${WA_LINHA}\n` +
      `🛒 *${fila.length} venda(s)* • *R$ ${fmtBR(tot)}*\n${top}\n${WA_LINHA}\n📊 Hoje: ${fmtBR(h.n)} vendas • R$ ${fmtBR(h.robux)}`;
    const s = await sendWhats(texto);
    L.info("whats resumo", { vendas: fila.length, ok: s.ok, err: s.error });
    if (s.ok) { waStatus.vendasAvisadas += fila.length; await store.write("waFila", []); }
  } catch (e) { L.warn("wa-resumo", { err: e.message }); }
}
async function waPoll() {
  if (!WA_PHONE.length || !WA_APIKEY.length || !COOKIE_RAW) return;
  try {
    const url = `https://economy.roblox.com/v2/groups/${encodeURIComponent(GROUP_ID)}/transactions?transactionType=Sale&limit=10`;
    const r = await economyFetch(url);
    const d = await readJson(r);
    waStatus.ultimaLeitura = { at: Date.now(), ok: r.ok, status: r.status };
    if (!r.ok) { if (r.status !== 429) L.warn("whats: Roblox não entregou as vendas", { status: r.status }); return; }
    if (!Array.isArray(d.data) || !d.data.length) return;
    /* o Roblox devolve id 0 em todas as vendas de grupo: comparar por t.id travava
       o aviso pra sempre. Usa txKey (o `created`). Valor antigo ("0") conta como 1ª leitura. */
    let lastSeen = await store.read("lastSaleId", null);
    if (lastSeen && !String(lastSeen).includes("T")) lastSeen = null;
    const newOnes = [];
    for (const t of d.data.slice(0, 5)) {
      if (lastSeen && txKey(t) === String(lastSeen)) break;
      newOnes.unshift(t);
    }
    await store.write("lastSaleId", txKey(d.data[0]));
    if (!lastSeen) return;
    /* não manda 1 mensagem por venda (o CallMeBot grátis tem cota pequena):
       guarda na fila e manda 1 RESUMO por hora (waResumo) */
    if (newOnes.length) {
      const fila = (await store.read("waFila", [])) || [];
      for (const t of newOnes) { const a = getAsset(t); fila.push({ created: t.created, item: a.name, robux: getRobux(t), comprador: (t.agent || {}).name || "?" }); }
      await store.write("waFila", fila.slice(-500));
    }
  } catch (e) { L.warn("wa-poll", { err: e.message }); }
}
async function askFreeAI(message, ctx) {
  // Pollinations: IA gratuita, sem chave (https://pollinations.ai)
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 30000);
    const snap = `Grupo Roblox ${ctx.gr.name || ""}: ${ctx.gr.memberCount ?? "?"} membros, dono ${ctx.gr.owner ? ctx.gr.owner.displayName : "?"}. 30d: ${ctx.ga.sales} vendas, ${ctx.ga.salesTotalRobux} total, ticket ${ctx.ga.ticketMedio}. Hoje: ${ctx.todayTx.length} vendas. Saldo ${ctx.ba.disponivel ?? "?"}, pendente ${ctx.ba.pendente ?? "?"}. Top: ${(ctx.ga.ranking || []).slice(0, 3).map((p) => `${p.name} (${p.vendas}x)`).join("; ")}.`;
    const prompt = `Responda em português, curto e direto, só com estes dados: ${snap} Pergunta: ${message}`;
    const r = await fetch("https://text.pollinations.ai/" + encodeURIComponent(prompt), { signal: ctrl.signal });
    clearTimeout(to);
    const t = (await r.text()).trim();
    return t ? t.slice(0, 900) : null;
  } catch { return null; }
}

// ── middlewares globais ──
app.use(guard.secureHeaders);
app.set("trust proxy", 1);
app.use(guard.rateLimiter({ windowMs: 60000, max: 300, key: "global" }));
// arquivos estáticos ANTES do auth (senão nem a tela de login carrega)
app.use(express.static(path.join(__dirname, "public")));
// login lento de propósito (anti força bruta)
app.use("/api/login", guard.rateLimiter({ windowMs: 300000, max: 12, key: "login" }));
// rotas que batem no Roblox / OpenAI: mais restritas
app.use("/api/analytics", guard.rateLimiter({ windowMs: 60000, max: 30, key: "analytics" }));
app.use("/api/chat", guard.rateLimiter({ windowMs: 60000, max: 12, key: "chat" }));
app.use("/api/chat-room", guard.rateLimiter({ windowMs: 60000, max: 20, key: "chatroom" }));
// 120/min: a lista "TODOS" carrega ~100 páginas (10 mil membros) a ~1 página/s
app.use("/api/members", guard.rateLimiter({ windowMs: 60000, max: 120, key: "members" }));
app.use("/api/members/search", guard.rateLimiter({ windowMs: 60000, max: 30, key: "search" }));
app.use("/api/user/lookup", guard.rateLimiter({ windowMs: 60000, max: 40, key: "lookup" }));
app.use("/api/product", guard.rateLimiter({ windowMs: 60000, max: 40, key: "product" }));
app.use("/api/pending", guard.rateLimiter({ windowMs: 60000, max: 20, key: "pending" }));
app.use("/api/access-log", guard.rateLimiter({ windowMs: 60000, max: 10, key: "accesslog" }));
// autenticação: tudo /api/* fechado, exceto whitelist
app.use(guard.authGate);

const DATA_DIR = path.join(__dirname, "data");
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
const CACHE_FILE = path.join(DATA_DIR, "cache.json");
function loadDiskCache() { return loadJsonFile(CACHE_FILE, {}); }
function saveDiskCache(patch) {
  try {
    const c = loadJsonFile(CACHE_FILE, {});
    Object.assign(c, patch);
    const keys = Object.keys(c).filter((k) => k.startsWith("analytics:")).sort();
    while (keys.length > 4) delete c[keys.shift()];
    if (JSON.stringify(c).length > 2500000) {
      for (const k of Object.keys(c).filter((k) => k.startsWith("analytics:"))) delete c[k];
    }
    saveJsonFile(CACHE_FILE, c);
  } catch {}
}
const EVENTS_FILE = path.join(DATA_DIR, "events.json");
const SNAP_FILE = path.join(DATA_DIR, "snapshot.json");
const CHAT_FILE = path.join(DATA_DIR, "room.json");
// chat ao vivo do site (salvo no servidor, todos veem)
app.get("/api/chat-room", (req, res) => {
  const log = loadJsonFile(CHAT_FILE, []);
  const since = Number(req.query.since || 0);
  res.json({ messages: log.filter((m) => m.at > since).slice(-50) });
});
const chatRL = new Map();
app.post("/api/chat-room", (req, res) => {
  const ip = guard.clientIp(req);
  const now = Date.now();
  const t = chatRL.get(ip) || { n: 0, first: now };
  if (now - t.first > 10000) { t.n = 0; t.first = now; }
  t.n++; chatRL.set(ip, t);
  if (t.n > 5) return res.status(429).json({ error: "Devagar! Aguarde alguns segundos." });
  const body = req.body || {};
  const name = String(body.name || "").slice(0, 20).trim() || "Anônimo";
  const text = String(body.text || "").slice(0, 300).trim();
  if (!text) return res.status(400).json({ error: "Mensagem vazia." });
  const log = loadJsonFile(CHAT_FILE, []);
  log.push({ name, text, at: now });
  saveJsonFile(CHAT_FILE, log.slice(-100));
  res.json({ ok: true });
});

function loadJsonFile(f, fb) {
  try {
    if (!fs.existsSync(f)) return fb;
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch { return fb; }
}
function saveJsonFile(f, v) {
  try { fs.writeFileSync(f, JSON.stringify(v, null, 1)); } catch {}
}
function logEvent(type, text, extra = {}) {
  const ev = loadJsonFile(EVENTS_FILE, []);
  ev.unshift({ at: new Date().toISOString(), type, text, ...extra });
  saveJsonFile(EVENTS_FILE, ev.slice(0, 300));
}

function spNow() {
  return new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function buildCookieHeader() {
  const v = (COOKIE_RAW || "").trim();
  if (!v) return "";
  if (v.includes(".ROBLOSECURITY")) return v.includes("=") && v.includes(";") ? v : `.ROBLOSECURITY=${v.split("=").pop()}`;
  return `.ROBLOSECURITY=${v}`;
}

let csrfCache = "";
// fila única: 1 chamada autenticada por vez, com respiro (IP compartilhado sofre 429)
let ecoChain = Promise.resolve();
let ecoGap = 1200; // ajusta sozinho: sobe quando o Roblox reclama, desce quando tá calmo
let eco429 = 0;
function economyFetch(url, opts = {}) {
  const p = ecoChain.then(() => economyFetchInner(url, opts));
  ecoChain = p.catch(() => {}).then(() => new Promise((r) => setTimeout(r, ecoGap)));
  return p;
}
async function economyFetchInner(url, opts = {}) {
  const cookie = buildCookieHeader();
  if (!cookie) {
    const e = new Error("Conexão com o Roblox indisponível no servidor.");
    e.code = "NO_COOKIE";
    throw e;
  }
  const doFetch = async (csrf) => {
    const headers = {
      Cookie: cookie,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(csrf ? { "X-CSRF-TOKEN": csrf } : {}),
      ...(opts.headers || {}),
    };
    return fetch(url, { ...opts, headers });
  };
  let res = await doFetch(csrfCache);
  if (res.status === 429) {
    eco429++;
    ecoGap = Math.min(ecoGap * 1.5, 6000); // desacelera a fila inteira
    const wait = Math.min((parseFloat(res.headers.get("retry-after") || "5") || 5) * 1000, 30000);
    L.warn("429 do Roblox — desacelerando", { gapMs: Math.round(ecoGap), wait });
    await new Promise((r) => setTimeout(r, wait));
    res = await doFetch(csrfCache);
  } else if (eco429 > 0) {
    eco429--;
    if (eco429 === 0) ecoGap = Math.max(1200, ecoGap * 0.85); // volta a acelerar devagar
  }
  if (res.status === 403) {
    const newToken = res.headers.get("x-csrf-token");
    if (newToken) {
      csrfCache = newToken;
      res = await doFetch(newToken);
    }
  }
  return res;
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}
async function pubGet(url, tries = 3) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      const d = await readJson(r);
      if (r.ok) return { ok: true, data: d };
      last = { status: r.status, data: d };
      if (r.status !== 429 && r.status < 500) break;
    } catch (e) { last = { error: e.message }; }
    await new Promise((rr) => setTimeout(rr, 1500 * (i + 1)));
  }
  return { ok: false, ...(last || { error: "falha de rede" }) };
}
/** GET no Open Cloud tentando cada chave; 401/403 = essa chave não tem a permissão, tenta a próxima */
async function cloudGet(pathUrl) {
  let last = { ok: false, status: 0, data: null, key: null };
  for (const k of API_KEYS) {
    try {
      const r = await fetch("https://apis.roblox.com" + pathUrl, { headers: { "x-api-key": k.key, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
      const data = await readJson(r);
      last = { ok: r.ok, status: r.status, data, key: k.name };
      if (r.ok || (r.status !== 401 && r.status !== 403)) return last;
    } catch (e) { last = { ok: false, status: 0, data: { error: e.message }, key: k.name }; }
  }
  return last;
}
// cache curto: evita martelar o Roblox (que limita e devolve vazio)
const cache = new Map();
let cacheHits = 0, cacheMisses = 0;
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) { cacheHits++; return { ...(hit.data), cached: true }; }
  cacheMisses++;
  const data = await fn();
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  return data;
}
function sumRevenue(summary = {}) {
  const keys = ["itemSaleRobux", "recurringRobuxStipend", "tradeSystemRobux", "purchasedRobux", "individualToGroupRobux"];
  return keys.reduce((a, k) => a + (Number(summary[k]) || 0), 0);
}
function getRobux(t = {}) {
  if (t.currency && typeof t.currency.amount !== "undefined") return Number(t.currency.amount) || 0;
  return Number(t.currencyAmount ?? t.robux ?? t.amount ?? 0) || 0;
}
function getAsset(t = {}) {
  const d = t.details || t.assetDetails || {};
  return { name: d.name || t.assetName || "Item", id: d.id ?? t.assetId ?? null };
}

/* ── chave estável por venda ──
   O Roblox devolve id: 0 em TODAS as transações de grupo, entao o "id" nunca
   servia para detectar venda nova (o bot parava de avisar e o site travava na
   mesma venda). Usamos o `created` (ms): é unico, ordenado (ISO ordena em
   ordem lexicografica) e ja vem em todas as linhas. */
function txKey(t) { return String(t.created || t.id || ""); }
function mapTx(t) {
  const a = getAsset(t);
  return {
    id: txKey(t), created: t.created, robux: getRobux(t),
    assetName: a.name, assetId: a.id,
    buyerName: t.agent?.name || null, buyerId: t.agent?.id || null, buyerType: t.agent?.type || null,
  };
}

/* contador de falhas seguidas por período (backoff) */
const partialFails = new Map();
setInterval(() => { if (partialFails.size > 40) partialFails.clear(); }, 10 * 60 * 1000).unref();

/* ── healthcheck (monitorar uptime) ──
   aberto sem senha: pra quem não está logado mostra só "ok" (não entrega
   detalhes do servidor pra quem está sondando). */
app.get("/healthz", (req, res) => {
  if (!guard.isAuthed(req)) return res.json({ ok: true });
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    store: store.status(),
    cache: { mem: cache.size, hits: cacheHits, misses: cacheMisses },
    roblox: COOKIE_RAW ? "cookie-ok" : "sem-cookie",
    ia: !!OPENAI_API_KEY || AI_PROVIDER !== "off", // sem chave usa a IA gratuita
    iaFonte: OPENAI_API_KEY ? "openai" : AI_PROVIDER === "off" ? "desligada" : (POLL_KEY ? "pollinations (com chave)" : "pollinations (gratuita, com limite)"),
  });
});

/* ─- login ── */
app.get("/api/me", (req, res) => {
  res.json({ authed: true, since: Date.now() });
});

/* ── log de login num webhook do Discord SEPARADO (LOGIN_WEBHOOK_URL no .env) ──
   O link do webhook NUNCA vai no código: o repositório é público e quem tiver o
   link posta no canal. Senha: mostra a das tentativas ERRADAS; na certa mostra
   "correta (oculta)" — mandar a PANEL_PASS pro Discord vazaria a senha. */
const LOGIN_WEBHOOK_URL = (process.env.LOGIN_WEBHOOK_URL || "").trim();
let loginHookChain = Promise.resolve(); // fila: respeita o limite do webhook em rajada
function loginWebhook(req, ok, pass) {
  if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(LOGIN_WEBHOOK_URL)) return;
  const ip = guard.clientIp(req);
  const ua = String(req.headers["user-agent"] || "?").slice(0, 200);
  const when = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  // tira crases e quebras: a senha aparece crua dentro de `código`, sem virar formatação
  const senha = ok ? "✅ correta (oculta)" : "`" + (pass.replace(/[`\r\n]/g, "·").slice(0, 80) || "(vazia)") + "`";
  loginHookChain = loginHookChain.then(async () => {
    let geo = null;
    try { geo = await geoLookup(ip); } catch {}
    const onde = geo ? [geo.city, geo.region, geo.country].filter(Boolean).join(", ") : "indisponível";
    const body = {
      username: "Login do painel",
      embeds: [{
        title: ok ? "🔓 Login com sucesso" : "⛔ Tentativa de login falhou",
        color: ok ? 0x3ba55d : 0xe74c3c,
        fields: [
          { name: "IP", value: "`" + ip + "`", inline: true },
          { name: "Local aproximado", value: onde, inline: true },
          { name: "Hora (SP)", value: when, inline: true },
          { name: "Senha usada", value: senha, inline: false },
          { name: "Dispositivo", value: ua, inline: false },
        ],
        timestamp: new Date().toISOString(),
      }],
    };
    const r = await fetch(LOGIN_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (r.status === 429) await delay(Math.min((Number(r.headers.get("retry-after")) || 2) * 1000, 10000));
    else if (!r.ok) L.warn("webhook de login falhou", { status: r.status });
    await delay(600);
  }).catch((e) => L.warn("webhook de login falhou", { err: e && e.message }));
}

/* bloqueio de força bruta:
   - por IP: 5 erros seguidos = bloqueado 15 min; cada novo bloqueio dobra (até 24 h);
   - geral: se o painel inteiro levar 30+ erros em 15 min (ataque de muitos IPs),
     todo erro passa a demorar 5 s. Quem acerta a senha não é afetado. */
const loginFalhas = new Map(); // ip -> { n, bloqueios, ate }
let falhasGerais = [];
setInterval(() => { const agora = Date.now(); for (const [ip, v] of loginFalhas) if (v.ate < agora && agora - (v.ult || 0) > 24 * 3600 * 1000) loginFalhas.delete(ip); }, 30 * 60 * 1000).unref();
if (PANEL_PASS && PANEL_PASS.length < 10) L.warn("SENHA FRACA: a PANEL_PASS tem menos de 10 caracteres. Use uma senha longa (12+), com letras, números e símbolos.");
app.post("/api/login", (req, res) => {
  const pass = String((req.body || {}).password || "").slice(0, 200);
  if (!PANEL_PASS) {
    return res.status(503).json({ error: "Painel sem senha configurada. Defina PANEL_PASS no .env e reinicie." });
  }
  const ip = guard.clientIp(req);
  const reg = loginFalhas.get(ip) || { n: 0, bloqueios: 0, ate: 0 };
  if (reg.ate > Date.now()) {
    const min = Math.ceil((reg.ate - Date.now()) / 60000);
    return res.status(429).json({ error: `Muitas tentativas erradas. Tente de novo em ${min} min.` });
  }
  if (!guard.safeEqual(pass, PANEL_PASS)) {
    reg.n++; reg.ult = Date.now();
    if (reg.n >= 5) { reg.bloqueios++; reg.n = 0; reg.ate = Date.now() + Math.min(24 * 60, 15 * 2 ** (reg.bloqueios - 1)) * 60000; L.warn("IP bloqueado no login", { ip, min: Math.round((reg.ate - Date.now()) / 60000) }); }
    loginFalhas.set(ip, reg);
    falhasGerais = falhasGerais.filter((t) => Date.now() - t < 15 * 60000); falhasGerais.push(Date.now());
    L.warn("login falhou", { ip });
    loginWebhook(req, false, pass);
    // atraso: 1 s normal, 5 s se o painel estiver sob ataque
    return setTimeout(() => res.status(401).json({ error: "Senha incorreta." }), falhasGerais.length >= 30 ? 5000 : 1000);
  }
  loginFalhas.delete(ip);
  guard.setSession(res, "painel");
  L.info("login ok", { ip: guard.clientIp(req) });
  loginWebhook(req, true, "");
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  guard.clearSession(res, req); // invalida a sessão no servidor, não só apaga o cookie
  // apaga o cache offline do painel (vendas, saldo...) neste navegador
  res.setHeader("Clear-Site-Data", '"cache", "storage"');
  res.json({ ok: true });
});

/* ── metas configuráveis ── */
const DEFAULT_GOALS = { goals: [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000], period: 30 };
app.get("/api/goals", async (_req, res) => {
  const g = await store.read("goals", DEFAULT_GOALS);
  res.json(g && Array.isArray(g.goals) ? g : DEFAULT_GOALS);
});
app.put("/api/goals", async (req, res) => {
  const goals = (Array.isArray(req.body && req.body.goals) ? req.body.goals : [])
    .map((n) => Math.max(1, Math.min(1000000, Math.round(Number(n) || 0))))
    .filter((n) => n > 0)
    .sort((a, b) => a - b)
    .slice(0, 20);
  const period = Math.max(1, Math.min(365, Math.round(Number((req.body || {}).period) || 30)));
  const saved = await store.write("goals", { goals, period });
  L.info("metas atualizadas", saved);
  res.json(saved);
});

/* ── exportar CSV (planilha de vendas) ── */
function csvCell(v) {
  let s = v == null ? "" : String(v);
  // anti "fórmula maliciosa": nome de item começando com = + - @ viraria fórmula no Excel
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
app.get("/api/export/csv", async (req, res) => {
  const days = Math.max(1, Math.min(365, parseInt(req.query.days, 10) || 30));
  const q = req.query.start && req.query.end
    ? `start=${encodeURIComponent(String(req.query.start))}&end=${encodeURIComponent(String(req.query.end))}`
    : `days=${days}`;
  try {
    const r = await fetch("http://127.0.0.1:" + PORT + "/api/analytics?" + q, { headers: { cookie: req.headers.cookie || "", authorization: req.headers.authorization || "" } });
    const a = await r.json();
    const rows = [["Data", "Hora", "Item", "ID do item", "Comprador", "ID do comprador", "Robux"]];
    /* salesList = TODAS as vendas do período (sem cap de 2500). Antes ia em
       transactions, que tem só 100 — e ainda por cima era o cru, sem nome. */
    const lista = (a.salesList && a.salesList.length ? a.salesList : a.transactions) || [];
    lista.forEach((t) => {
      const d = new Date(t.created);
      const sp = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).formatToParts(d);
      const g = (ty) => (sp.find((p) => p.type === ty) || {}).value || "";
      rows.push([
        `${g("day")}/${g("month")}/${g("year")}`,
        `${g("hour")}:${g("minute")}`,
        t.assetName || "", t.assetId || "", t.buyerName || "", t.buyerId || "", t.robux || 0,
      ]);
    });
    const csv = "\uFEFF" + rows.map((r2) => r2.map(csvCell).join(";")).join("\r\n");
    const fname = `vendas-${q.replace(/[^a-z0-9=]/gi, "-")}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
    res.send(csv);
    L.info("csv exportado", { rows: rows.length - 1, q });
  } catch (e) {
    L.warn("csv falhou", { err: e && e.message });
    res.status(500).json({ error: "Falha ao gerar o CSV." });
  }
});

app.get("/api/config", (_req, res) => {
  res.json({ groupId: GROUP_ID });
});

// ---------- grupo ----------
/* Membros ficavam em 0: no Render o Roblox devolve 429 pra chamada pública
   (IP compartilhado), depois de um deploy não há cópia salva, a rota respondia
   erro e o painel mostrava `memberCount ?? 0`. Agora tenta, em ordem:
   memória → pública → pública com o cookie do servidor → Open Cloud (ROBLOX_API_KEY,
   que antes era buscada e IGNORADA) → soma do cargo base → último valor salvo. */
const GROUP_URL = `https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}`;
let groupMem = null; // { at, data }
function groupFromV1(d) {
  return {
    id: String(d.id), displayName: d.name, name: d.name,
    memberCount: d.memberCount, description: d.description,
    owner: d.owner, shout: d.shout,
  };
}
async function fetchGroupInfo() {
  // 1) pública (2 tentativas rápidas)
  const g = await pubGet(GROUP_URL, 2);
  if (g.ok && g.data && g.data.memberCount != null) return { ...groupFromV1(g.data), fonte: "publica" };
  // 2) mesma API com o cookie do servidor (limite por conta, não por IP)
  const cookie = buildCookieHeader();
  if (cookie) {
    try {
      const r = await fetch(GROUP_URL, { headers: { Cookie: cookie, Accept: "application/json" } });
      const d = await readJson(r);
      if (r.ok && d.memberCount != null) return { ...groupFromV1(d), fonte: "cookie" };
    } catch {}
  }
  // 3) Open Cloud (qualquer uma das chaves configuradas)
  if (API_KEYS.length) {
    try {
      const { ok, data: d } = await cloudGet(`/cloud/v2/groups/${encodeURIComponent(GROUP_ID)}`);
      if (ok && d.memberCount != null) {
        const ownerId = String(d.owner || "").split("/").pop();
        return {
          id: String(d.id || GROUP_ID), displayName: d.displayName, name: d.displayName,
          memberCount: Number(d.memberCount), description: d.description,
          owner: ownerId ? { userId: Number(ownerId), username: null, displayName: null } : null,
          shout: null, fonte: "opencloud",
        };
      }
    } catch {}
  }
  // 4) cargo base (rota de cargos é outra API e costuma passar quando a do grupo é limitada)
  try {
    const rr = await pubGet(`${GROUP_URL}/roles`, 1);
    const roles = (rr.ok && rr.data && rr.data.roles) || [];
    const base = roles.find((x) => x.isBase) || roles.slice().sort((a, b) => (b.memberCount || 0) - (a.memberCount || 0))[0];
    if (base && base.memberCount != null) {
      return { id: String(GROUP_ID), displayName: null, name: null, memberCount: base.memberCount, owner: null, fonte: "cargos" };
    }
  } catch {}
  return null;
}
app.get("/api/group", async (_req, res) => {
  if (groupMem && Date.now() - groupMem.at < 120000) return res.json(groupMem.data);
  const saved = groupMem ? groupMem.data : (loadDiskCache().group || {}).data || (await store.read("group", null));
  try {
    const got = await fetchGroupInfo();
    if (got) {
      // fonte parcial (Open Cloud/cargos) não tem tudo: completa com o último salvo
      const out = { ...(saved || {}), ...Object.fromEntries(Object.entries(got).filter(([, v]) => v != null)), savedAt: new Date().toISOString() };
      if (got.owner && !got.owner.username && saved && saved.owner) out.owner = saved.owner;
      groupMem = { at: Date.now(), data: out };
      saveDiskCache({ group: { at: Date.now(), data: out } });
      store.write("group", out).catch(() => {});
      return res.json(out);
    }
  } catch (e) { L.warn("grupo falhou", { err: e && e.message }); }
  if (saved && saved.memberCount != null) return res.json({ ...saved, stale: true });
  return res.status(503).json({ error: "Roblox indisponível agora. Tente em instantes.", retryAfter: 30000 });
});

app.get("/api/roles", async (_req, res) => {
  try {
    const data = await cached("roles", 600000, async () => {
      const g = await pubGet(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/roles`);
      if (!g.ok) return { error: true };
      return g.data;
    });
    if (data.error) return res.status(503).json({ error: "Falha ao listar cargos." });
    return res.json(data);
  } catch {
    return res.status(500).json({ error: "Falha ao falar com o Roblox." });
  }
});

app.get("/api/members", async (req, res) => {
  const roleId = req.query.roleId;
  if (!roleId) return res.status(400).json({ error: "Informe o cargo." });
  const limit = Math.min(Math.max(parseInt(req.query.limit || "50", 10) || 50, 10), 100);
  const cursor = req.query.cursor || "";
  try {
    const url = new URL(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/roles/${encodeURIComponent(roleId)}/users`);
    url.searchParams.set("limit", String(limit));
    if (cursor) url.searchParams.set("cursor", cursor);
    const r = await fetch(url.toString());
    const data = await readJson(r);
    if (!r.ok) return res.status(r.status).json({ error: "Falha ao listar membros." });
    return res.json(data);
  } catch {
    return res.status(500).json({ error: "Falha ao falar com o Roblox." });
  }
});

// Pesquisa global sem precisar escolher cargo: varre os cargos e filtra por nome.
app.get("/api/members/search", async (req, res) => {
  const q = (req.query.q || "").toString().toLowerCase().trim();
  if (q.length < 2) return res.status(400).json({ error: "Digite ao menos 2 letras." });
  try {
    const rr = await fetch(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/roles`);
    const roles = await readJson(rr);
    const out = [];
    for (const role of (roles.roles || [])) {
      let cursor = "";
      for (let p = 0; p < 6 && out.length < 60; p++) {
        const url = new URL(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/roles/${role.id}/users`);
        url.searchParams.set("limit", "100");
        if (cursor) url.searchParams.set("cursor", cursor);
        const r = await fetch(url.toString());
        const d = await readJson(r);
        if (!r.ok) break;
        for (const u of (d.data || [])) {
          if ((u.username || "").toLowerCase().includes(q) || (u.displayName || "").toLowerCase().includes(q)) {
            out.push({ userId: u.userId, username: u.username, displayName: u.displayName, role: role.name, roleId: role.id });
            if (out.length >= 60) break;
          }
        }
        cursor = d.nextPageCursor || "";
        if (!cursor) break;
      }
      if (out.length >= 60) break;
    }
    return res.json({ q: req.query.q, results: out });
  } catch {
    return res.status(500).json({ error: "Falha ao pesquisar." });
  }
});

// (a rota antiga /api/audit, que só repassava o JSON cru do Roblox, foi trocada
//  pela versão traduzida e guardada mais abaixo — seção "LOGS DO GRUPO")

// Eventos locais (entradas/saídas detetadas + produtos novos)
app.get("/api/events", (_req, res) => {
  res.json({ events: loadJsonFile(EVENTS_FILE, []) });
});

// Saldo do grupo: disponível + pendente (sessão do servidor)
app.get("/api/balance", async (_req, res) => {
  try {
    const out = await cached("balance", 300000, async () => {
      const r = await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/currency`);
      const cur = await readJson(r);
      if (!r.ok) return { error: true };
      const m = await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Month`);
      const sum = await readJson(m);
      return {
        disponivel: Number(cur.robux) || 0,
        pendente: Number(sum.pendingRobux) || 0,
      };
    });
    if (out.error) {
      const saved = loadDiskCache().balance;
      if (saved) return res.json({ ...saved.data, stale: true });
      return res.status(503).json({ error: "Saldo indisponível no momento." });
    }
    saveDiskCache({ balance: { at: Date.now(), data: out } });
    return res.json(out);
  } catch (e) {
    if (e.code === "NO_COOKIE") return res.status(503).json({ error: e.message });
    return res.status(500).json({ error: "Falha interna." });
  }
});

// Perfil completo de 1 pessoa (público): id, nomes, bio, conta, amizades
app.get("/api/user/lookup", async (req, res) => {
  const q = (req.query.q || "").toString().trim().replace(/^@/, "");
  if (!q) return res.status(400).json({ error: "Digite um nome ou ID." });
  try {
    let id = /^\d+$/.test(q) ? q : null;
    if (!id) {
      const r = await fetch("https://users.roblox.com/v1/usernames/users", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usernames: [q], excludeBannedUsers: false }),
      });
      const d = await readJson(r);
      if (!r.ok || !d.data || !d.data.length) return res.status(404).json({ error: "Usuário não encontrado." });
      id = String(d.data[0].id);
    }
    const [u, friends, followers, followings] = await Promise.all([
      readJson(await fetch(`https://users.roblox.com/v1/users/${id}`)),
      readJson(await fetch(`https://friends.roblox.com/v1/users/${id}/friends/count`)).catch(() => ({})),
      readJson(await fetch(`https://friends.roblox.com/v1/users/${id}/followers/count`)).catch(() => ({})),
      readJson(await fetch(`https://friends.roblox.com/v1/users/${id}/followings/count`)).catch(() => ({})),
    ]);
    if (!u || !u.id) return res.status(404).json({ error: "Usuário não encontrado." });
    let avatar = null;
    try {
      const ar = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${u.id}&size=150x150&format=Png&isCircular=false`);
      const ad = await readJson(ar);
      if (ad.data && ad.data[0]) avatar = ad.data[0].imageUrl || null;
    } catch {}
    return res.json({
      id: u.id, username: u.name, displayName: u.displayName,
      bio: u.description || "", created: u.created,
      banned: Boolean(u.isBanned), verified: Boolean(u.hasVerifiedBadge),
      friends: friends.count ?? null, followers: followers.count ?? null, following: followings.count ?? null,
      avatar, profile: `https://www.roblox.com/users/${u.id}/profile`,
    });
  } catch {
    return res.status(500).json({ error: "Falha ao buscar perfil." });
  }
});
// ---------- receita / transações ----------
app.get("/api/revenue/:timeFrame", async (req, res) => {
  const tf = req.params.timeFrame;
  if (!["Day", "Week", "Month", "Year"].includes(tf)) {
    return res.status(400).json({ error: "Período inválido." });
  }
  try {
    const r = await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/${tf}`);
    const data = await readJson(r);
    if (!r.ok) return res.status(r.status).json({ error: "Dados indisponíveis no momento." });
    return res.json({ timeFrame: tf, total: sumRevenue(data), ...data });
  } catch (e) {
    if (e.code === "NO_COOKIE") return res.status(503).json({ error: e.message });
    return res.status(500).json({ error: "Falha interna." });
  }
});

const VALID_TX = new Set(["Sale", "Payout", "AffiliateSale", "GroupPayout", "AdImpression", "AdClick", "PremiumPayout", "RecurringPayment", "RevenueShare"]);
app.get("/api/transactions", async (req, res) => {
  const transactionType = req.query.transactionType || "Sale";
  const limit = Math.min(Math.max(parseInt(req.query.limit || "100", 10) || 100, 1), 100);
  const cursor = req.query.cursor || "";
  if (!VALID_TX.has(transactionType)) return res.status(400).json({ error: "Tipo inválido." });
  try {
    const url = new URL(`https://economy.roblox.com/v2/groups/${encodeURIComponent(GROUP_ID)}/transactions`);
    url.searchParams.set("transactionType", transactionType);
    url.searchParams.set("limit", String(limit));
    if (cursor) url.searchParams.set("cursor", cursor);
    const r = await economyFetch(url.toString());
    const data = await readJson(r);
    if (!r.ok) return res.status(r.status).json({ error: "Dados indisponíveis no momento." });
    return res.json(data);
  } catch (e) {
    if (e.code === "NO_COOKIE") return res.status(503).json({ error: e.message });
    return res.status(500).json({ error: "Falha interna." });
  }
});

function spDateKey(d) {
  try { return new Date(d).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }); }
  catch { return new Date(d).toISOString().slice(0, 10); }
}
function spHour(d) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false }).formatToParts(new Date(d));
    return (parseInt((parts.find((p) => p.type === "hour") || {}).value || "0", 10) || 0) % 24;
  } catch { return new Date(d).getHours(); }
}
function spWeekdayShort(dateKey) {
  try {
    return new Date(dateKey + "T12:00:00").toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "short" }).replace(".", "");
  } catch { return ""; }
}

async function fetchSalesPages(maxPages = 10, untilDate = null, cursor0 = "") {
  const txs = [];
  let cursor = String(cursor0 || ""); // cursor da PRÓXIMA página a buscar
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`https://economy.roblox.com/v2/groups/${encodeURIComponent(GROUP_ID)}/transactions`);
    url.searchParams.set("transactionType", "Sale");
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    let r = await economyFetch(url.toString());
    let d = await readJson(r);
    if (!r.ok && [429, 500, 502, 503].includes(r.status)) {
      await new Promise((rr) => setTimeout(rr, 4000)); // 1 tentativa extra
      r = await economyFetch(url.toString());
      d = await readJson(r);
    }
    if (!r.ok) {
      /* NÃO é tudo-ou-nada: se já coletamos páginas, devolve o que temos
         marcado como parcial. Um 429 na página 12 não pode zerar as 11 anteriores.
         `cursor` aponta para a página que FALTOU — dá pra retomar exatamente dali. */
      if (txs.length > 0) {
        L.warn("vendas parcial: falha na página " + (page + 1) + "/" + maxPages, { status: r.status, txs: txs.length });
        return { txs, partial: true, status: r.status, cursor };
      }
      return { error: { status: r.status, data: d }, cursor };
    }
    const items = Array.isArray(d.data) ? d.data : [];
    for (const t of items) txs.push(t);
    cursor = d.nextPageCursor || "";
    if (!cursor) break;
    // para cedo: já passou do início do filtro
    if (untilDate && items.length) {
      const last = new Date(items[items.length - 1].created);
      if (!isNaN(last) && last < untilDate) break;
    }
  }
  return { txs, cursor };
}

/* ═══════════════════════════════════════════════════════════════════════
   ARQUIVO DE VENDAS  —  tira o cap de 2500 / 2499
   ────────────────────────────────────────────────────────────────────────
   O Roblox devolve 100 transações por página e NÃO tem filtro de data:
   cobrir 90 dias são ~250 páginas. Antes a gente refazia 25 páginas a cada
   minuto, então:
     • o número travava em 2500 (25 páginas × 100) — e em 2499 quando o 429
       derrubava a última página;
     • a fila do economy ficava saturada por minutos (era isso que atrasava
       a "última venda" em 5-7 min).
   Agora acumulamos:
     • topo : só as páginas NOVAS de cada rodada (1 página = 100 vendas ≈
              8 h de vendas do grupo → folga enorme, nunca abre buraco);
     • fundo: continua do cursor SALVO, em blocos pequenos, em 2º plano.
   Depois do varredura inicial cada rodada custa UMA requisição: a fila
   respira e os números não têm mais cap (até 90 dias).
   ═══════════════════════════════════════════════════════════════════════ */
const ARQ_FILE = path.join(DATA_DIR, "arquivo.json");
const ARQ_MAX_DIAS = 90;    // o painel deixa escolher até 90 dias
const ARQ_CHEIA = 30;       // páginas no primeiro preenchimento (≈ as 25 de antes)
const ARQ_BLOCO = 6;        // páginas por bloco do varredor de fundo
const ARQ_RESPIRO = 15000;  // pausa entre blocos (deixa o topo respirar)
const arquivo = { txs: [], cursor: "", feito: false, rodando: false, salvoEm: 0 };
try {
  const j = JSON.parse(fs.readFileSync(ARQ_FILE, "utf8"));
  if (Array.isArray(j.txs)) {
    arquivo.txs = j.txs;
    arquivo.cursor = typeof j.cursor === "string" ? j.cursor : "";
    arquivo.feito = !!j.feito;
  }
} catch {}
/** transação compacta: só o que o painel/bot usam (~230 B contra ~600 B cru) */
function compactTx(t) {
  const d = t.details || t.assetDetails || {};
  const a = t.agent || {};
  return {
    created: t.created,
    currencyAmount: getRobux(t),
    details: { id: d.id ?? t.assetId ?? null, name: d.name || t.assetName || "Item" },
    agent: { id: a.id ?? null, name: a.name ?? null, type: a.type ?? null },
    isPending: !!t.isPending,
  };
}
const cmpDesc = (a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0);
/** corta o que já passou de 90 dias (o fundo anda sozinho com o tempo) */
function recortarArquivo() {
  if (arquivo.txs.length < 2) return;
  const corte = Date.now() - (ARQ_MAX_DIAS + 3) * 86400000;
  let i = arquivo.txs.length - 1;
  while (i >= 0 && (Date.parse(arquivo.txs[i].created) || 0) < corte) i--;
  if (i < arquivo.txs.length - 1) arquivo.txs = arquivo.txs.slice(0, i + 1); // pode ficar vazio
}
/**
 * Junta novas transações no arquivo SEM repetir nenhuma.
 * Contagem por `created` (não Set): duas vendas no mesmo milissegundo são
 * preservadas — só descartamos as que já estão na mesma quantidade.
 */
function fundir(novas) {
  if (!novas || !novas.length) return;
  if (!arquivo.txs.length) { arquivo.txs = novas.slice(); recortarArquivo(); return; }
  const cont = new Map();
  for (const t of arquivo.txs) cont.set(t.created, (cont.get(t.created) || 0) + 1);
  const novos = [];
  for (const t of novas) {
    const n = cont.get(t.created) || 0;
    if (n > 0) cont.set(t.created, n - 1); // já temos uma igual
    else novos.push(t);
  }
  if (novos.length) arquivo.txs = novos.concat(arquivo.txs).sort(cmpDesc);
  recortarArquivo();
}
/** dias de vendas cobertos do fundo até agora (serve pro painel avisar) */
function arquivoDias() {
  if (!arquivo.txs.length) return 0;
  const b = Date.parse(arquivo.txs[arquivo.txs.length - 1].created);
  if (isNaN(b)) return 0;
  return Math.max(0, (Date.now() - b) / 86400000);
}
/** profundidade real da varredura (topo do arquivo até o fundo) */
function varreduraDias() {
  if (arquivo.txs.length < 2) return 0;
  const a = Date.parse(arquivo.txs[0].created);
  const b = Date.parse(arquivo.txs[arquivo.txs.length - 1].created);
  if (isNaN(a) || isNaN(b)) return 0;
  return Math.max(0, (a - b) / 86400000);
}
/** grava o arquivo (compacto, atômico) — só muda de verdade no varredor */
function salvarArquivo(force) {
  if (!force && Date.now() - arquivo.salvoEm < 120000) return;
  arquivo.salvoEm = Date.now();
  try {
    const tmp = ARQ_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ txs: arquivo.txs, cursor: arquivo.cursor, feito: arquivo.feito }));
    fs.renameSync(tmp, ARQ_FILE);
  } catch (e) { L.warn("não gravou arquivo.json", { err: e && e.message }); }
}
/** quantas páginas do TOPO precisamos para não abrir buraco no arquivo */
function paginasTopo() {
  if (!arquivo.txs.length) return ARQ_CHEIA;
  const t = Date.parse(arquivo.txs[0].created);
  if (isNaN(t)) return ARQ_CHEIA;
  const horas = (Date.now() - t) / 3600000;
  if (horas > 24 * 14) { // sumiu há 2+ semanas: sai mais barato refazer do zero
    arquivo.txs = []; arquivo.cursor = ""; arquivo.feito = false;
    return ARQ_CHEIA;
  }
  if (horas <= 1) return 1;
  /* teto conservador de 25 vendas/hora (o grupo faz ~276/dia): 1 página
     cobre 100 vendas ≈ 4 h nesse teto, então uma rodada de 1 min nunca abre buraco. */
  return Math.max(1, Math.min(240, Math.ceil((horas * 25) / 100) + 1));
}
/** quanto do histórico o arquivo cobre pro período pedido (o painel avisa) */
function profundidade(dayKeys) {
  const dias = arquivoDias();
  return {
    profundidade: Math.floor(dias),
    historiaCompleta: !!(dayKeys && dayKeys.length) && dias >= dayKeys.length - 1,
  };
}
/** varre o fundo em blocos, SEM travar quem pediu dado */
async function estenderArquivo() {
  if (arquivo.rodando || arquivo.feito) return;
  arquivo.rodando = true;
  try {
    let parado = 0;
    while (!arquivo.feito) {
      const r = await fetchSalesPages(ARQ_BLOCO, null, arquivo.cursor);
      if (r.error) {
        const st = r.error.status;
        if (st === 400 || st === 404 || st === 410) {
          L.warn("varredura: cursor recusado pelo Roblox, reinicia do topo", { status: st });
          arquivo.cursor = ""; // refaz do topo (fundir é idempotente)
        } else {
          L.warn("varredura: página falhou, tenta de novo na próxima rodada", { status: st });
        }
        break;
      }
      if (r.txs && r.txs.length) fundir(r.txs.map(compactTx));
      arquivo.cursor = r.cursor || "";
      if (!r.cursor) arquivo.feito = true;                    // acabou o histórico
      else if (varreduraDias() >= ARQ_MAX_DIAS) arquivo.feito = true; // cobriu 90 dias
      if (!r.txs || !r.txs.length) {
        if (++parado > 3) arquivo.feito = true; // a API não entrega mais nada
      } else parado = 0;
      salvarArquivo();
      if (arquivo.feito) break;
      await new Promise((rr) => setTimeout(rr, ARQ_RESPIRO));
    }
  } catch (e) {
    L.warn("varredura do arquivo falhou", { err: e && e.message });
  } finally {
    arquivo.rodando = false;
    if (arquivo.feito) { arquivo.salvoEm = 0; salvarArquivo(true); } // só ao concluir
  }
}

// GET /api/analytics?days=7 | ?start=2026-09-01&end=2026-10-07
/* ═══════════ dedupe: 1 busca em voo por chave (evita rajada de rede) ═══════════ */
const inflight = new Map();
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
const FULL_TTL = 60 * 1000; // 60s: mesmo ritmo de 1 minuto que funcionava antes
let fullSaleErr = null;
const refreshing = new Set(); // akeys com refresh em voo (evita rajada no cold start)
/**
 * Bus grande ÚNICA: 25 páginas de vendas, sem parar cedo.
 * analytics, pendente e produto derivam dela — evita as 3 buscas separadas
 * que cavavam 429. Mas o TTL é de 60s: o painel atualiza a cada 1 minuto,
 * que é o tempo que o Roblox aguenta sem limitar.
 */
function salesFull() {
  return once("sales:full", async () => {
    /* topo: só as páginas novas desde a última rodada (1 = 100 vendas ≈ 8 h).
       O resto está no arquivo, então uma rodada passa a custar UMA chamada. */
    const vazio = !arquivo.txs.length;
    const got = await fetchSalesPages(paginasTopo(), null, "");
    if (got.txs && got.txs.length) fundir(got.txs.map(compactTx));
    if (vazio && !arquivo.rodando) arquivo.cursor = got.cursor || "";
    if (!arquivo.txs.length) return got.error ? got : { txs: [] }; // nada ainda
    salvarArquivo();
    if (!arquivo.feito) estenderArquivo().catch(() => {}); // fundo em 2º plano
    if (got.error) return { txs: arquivo.txs, partial: true, status: got.error.status };
    return { txs: arquivo.txs, partial: !!got.partial, status: got.status };
  });
}
/** atualiza em 2º plano: nunca bloqueia quem pediu dado */
function refreshSalesInBackground() {
  if (inflight.has("sales:full")) return; // já tem uma busca em voo
  salesFull().then((data) => {
    if (data.error) { fullSaleErr = data.error; L.warn("refresh de vendas falhou", { status: data.error.status }); }
    else { cache.set("sales:full", { at: Date.now(), data }); fullSaleErr = null; }
  }).catch(() => {});
}
/**
 * Busca grande com cache, padrão stale-while-revalidate:
 *  - dado fresco (TTL)  -> devolve na hora;
 *  - dado velho         -> devolve na hora e REFRESHA em 2º plano;
 *  - nada               -> busca e espera (só no primeiro acesso).
 * Um erro NUNCA sobrescreve um dado bom no cache (senão o painel "esvazia").
 */
async function salesCached() {
  const hit = cache.get("sales:full");
  const now = Date.now();
  if (hit && now - hit.at < FULL_TTL) return hit.data;
  if (!hit) {
    const data = await salesFull(); // frio: sem o que servir, precisa esperar
    if (!data.error) { cache.set("sales:full", { at: now, data }); fullSaleErr = null; }
    else fullSaleErr = data.error;
    return data;
  }
  refreshSalesInBackground();
  return { ...hit.data, stale: true };
}

/**
 * Busca GARANTIDAMENTE NOVA: espera a busca em voo terminar e dispara outra.
 * Só assim o Roblox lê a página 1 DEPOIS do horário pedido — usado pelo
 * relatório das 00h, para as vendas das 23:59 caírem no dia certo.
 * Com intervalo mínimo de 90s para não saturar a fila do economy.
 */
let ultimaBuscaNova = 0;
async function salesFresh() {
  const noIntervalo = Date.now() - ultimaBuscaNova < 90 * 1000;
  const voando = inflight.get("sales:full");
  if (voando) { try { await voando; } catch {} } // nunca reusa dado lido antes do horário pedido
  if (noIntervalo) return salesCached();
  ultimaBuscaNova = Date.now();
  const data = await salesFull();
  if (!data.error) { cache.set("sales:full", { at: Date.now(), data }); fullSaleErr = null; }
  else fullSaleErr = data.error;
  return data;
}

app.get("/api/analytics", async (req, res) => {
  if (!COOKIE_RAW) {
    return res.status(503).json({ available: false, reason: "Conexão com o Roblox indisponível no servidor." });
  }
  let dayKeys = [];
  let label = "";
  if (req.query.start && req.query.end) {
    const s = new Date(req.query.start + "T12:00:00"), e = new Date(req.query.end + "T12:00:00");
    if (isNaN(s) || isNaN(e) || e < s) return res.status(400).json({ error: "Datas inválidas." });
    const diff = Math.min(Math.round((e - s) / 86400000) + 1, 90);
    for (let i = 0; i < diff; i++) {
      const d = new Date(s); d.setDate(s.getDate() + i);
      dayKeys.push(spDateKey(d));
    }
    label = `${req.query.start} → ${req.query.end}`;
  } else {
    let days = parseInt(req.query.days || "7", 10);
    if (isNaN(days) || days < 1) days = 7;
    if (days > 90) days = 90;
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      dayKeys.push(spDateKey(d));
    }
    label = `${dayKeys.length} dias`;
  }
  const akey = "analytics:" + (req.query.start && req.query.end ? req.query.start + "_" + req.query.end : "d" + dayKeys.length);
  const attl = dayKeys.length <= 7 ? 60000 : dayKeys.length <= 30 ? 180000 : 300000;
  const hitA = cache.get(akey);
  if (hitA && Date.now() - hitA.at < attl) return res.json({ ...hitA.data, cached: true });

  /* padrão stale-while-revalidate: se existe QUALQUER dado salvo (memória ou
     disco), entrega na hora e atualiza em 2º plano. Só bloqueia quando não há
     nada (primeiro acesso). Assim o bot/painel nunca fica 30-150s preso. */
  const staleObj = hitA ? hitA.data : (await store.read(akey, null));
  if (staleObj && staleObj.available) {
    // marcado como "stale" até a leitura nova chegar (o bot espera por ela)
    cache.set(akey, { at: Date.now(), data: { ...staleObj, stale: true } });
    /* guardado: sem isso cada pedido (site + bot, a cada 30-60s) disparava um
       refresh novo enquanto o anterior ainda corria -> fila do Roblox lotada. */
    if (!refreshing.has(akey)) {
      refreshing.add(akey);
      refreshAnalytics(akey, dayKeys, label).finally(() => refreshing.delete(akey)).catch(() => {});
    }
    return res.json({ ...staleObj, stale: true });
  }
  /* cold start (nada salvo ainda): NÃO bloqueia. Dispara a busca em 2º plano e
     devolve "parcial" imediato — o painel mostra "Sincronizando" e refaz em
     instantes; o bot responde na hora em vez de travar 30-150s no Roblox. */
  if (!refreshing.has(akey)) {
    refreshing.add(akey);
    refreshAnalytics(akey, dayKeys, label).finally(() => refreshing.delete(akey)).catch(() => {});
  }
  return res.json({
    available: true, partial: true, sales: null, days: dayKeys.length, range: label,
    official: null, byDay: [], byHour: [], transactions: [], salesList: [], ranking: [], todayList: [],
    retryAfter: 20000, ...profundidade(dayKeys),
  });
});

/* busca os dados do Roblox e monta o payload. usado pela rota e pelo refresh em 2o plano */
async function refreshAnalytics(akey, dayKeys, label) {
  const fails = partialFails.get(akey) || 0;
  try {
  const official = await cached("official", 180000, async () => {
      const [dayR, weekR, monthR] = await Promise.all([
        economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Day`),
        economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Week`),
        economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Month`),
      ]);
      return {
        day: dayR.ok ? sumRevenue(await readJson(dayR)) : null,
        week: weekR.ok ? sumRevenue(await readJson(weekR)) : null,
        month: monthR.ok ? sumRevenue(await readJson(monthR)) : null,
      };
    });
    const got = await salesCached();
    if (got.error) {
      L.warn("falha ao buscar vendas", { status: got.error.status });
      partialFails.set(akey, fails + 1);
      const wait = expo(fails, 15000, 300000);
      const out = { available: true, partial: true, days: dayKeys.length, range: label, official, sales: null, ticketMedio: null, byDay: [], byHour: [], transactions: [], txError: got.error.status || "?", retryAfter: wait, ...profundidade(dayKeys) };
      cache.set(akey, { at: Date.now(), data: out });
      return out;
    }
    partialFails.delete(akey);
    partialFails.delete(akey);
    const txs = got.txs;
    const set = new Set(dayKeys);
    const todaySp = spDateKey(new Date());
    const inPeriod = txs.filter((t) => set.has(spDateKey(t.created)));
    const todayTxs = txs.filter((t) => spDateKey(t.created) === todaySp);
    /* dia incompleto: se a venda MAIS ANTIGA que temos ainda é de hoje, o começo
       do dia não foi lido (ex.: Render acordou e o Roblox limitou na 1ª página
       = exatamente 100 vendas). Aí o "vendas hoje" é só um mínimo, não o total. */
    const hojeIncompleto = !!(txs.length && spDateKey(txs[txs.length - 1].created) >= todaySp);
    const sales = inPeriod.length;
    const totalRobux = inPeriod.reduce((a, t) => a + getRobux(t), 0);
    const revenueToday = todayTxs.reduce((a, t) => a + getRobux(t), 0);
    const ticketMedio = sales ? Math.round((totalRobux / sales) * 100) / 100 : 0;
    const byDayMap = Object.fromEntries(dayKeys.map((k) => [k, 0]));
    inPeriod.forEach((t) => {
      const k = spDateKey(t.created);
      if (k in byDayMap) byDayMap[k] += getRobux(t);
    });
    const byDay = dayKeys.map((k) => ({ date: k, label: `${k.slice(8, 10)}/${k.slice(5, 7)}`, weekday: spWeekdayShort(k), robux: byDayMap[k] || 0 }));
    const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, "0")}h`, robux: 0 }));
    todayTxs.forEach((t) => { byHour[spHour(t.created)].robux += getRobux(t); });
    /* histograma por hora de TODO o período — o bot usa nos "melhores horários"
       sem precisar baixar a lista inteira de transações. */
    const byHourPeriodo = Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, "0")}h`, n: 0, robux: 0 }));
    inPeriod.forEach((t) => { const h = spHour(t.created); byHourPeriodo[h].n++; byHourPeriodo[h].robux += getRobux(t); });
    const transactions = txs.slice(0, 100).map(mapTx);
    /* Só a LISTA de linhas tem limite (ela é o payload bruto que viaja a cada
       atualização e é salva em disco). Vendas, total, por-dia, ranking e
       ticket vêm do arquivo INTEIRO — sem cap de 2500. */
    const LISTA_MAX = 5000;
    const salesList = inPeriod.slice(0, LISTA_MAX).map(mapTx);
    const rankMap = {};
    inPeriod.forEach((t) => {
      const a = getAsset(t);
      const key = `${a.id}|||${a.name}`;
      rankMap[key] = rankMap[key] || { name: a.name, assetId: a.id, vendas: 0, robux: 0, days: {}, buyers: [] };
      rankMap[key].vendas += 1;
      rankMap[key].robux += getRobux(t);
      const dk = spDateKey(t.created);
      rankMap[key].days[dk] = (rankMap[key].days[dk] || 0) + getRobux(t);
      if (rankMap[key].buyers.length < 10 && t.agent?.name) rankMap[key].buyers.push({ name: t.agent.name, id: t.agent.id || null, at: t.created });
    });
    // ranking COMPLETO do período (antes só o top 10: a aba Produtos escondia o resto)
    const ranking = Object.values(rankMap).sort((a, b) => b.robux - a.robux);

    // produtos vistos: só registra em silêncio (o aviso de item novo sai pela venda real, no vigia)
    try {
      const snap = loadJsonFile(SNAP_FILE, { products: [] });
      const known = new Set(snap.products || []);
      for (const p of ranking) {
        if (p.assetId && !known.has(String(p.assetId))) {
          logEvent("produto", `Novo item à venda: ${p.name}`, { assetId: p.assetId });
          known.add(String(p.assetId));
        }
      }
      snap.products = [...known].slice(-300);
      snap.at = new Date().toISOString();
      saveJsonFile(SNAP_FILE, snap);
    } catch {}

    const out = {
      available: true, days: dayKeys.length, range: label, today: todaySp,
      revenueToday, todayCount: todayTxs.length, hojeIncompleto, revenuePeriod: totalRobux, official,
      sales, salesTotalRobux: totalRobux, ticketMedio, savedAt: new Date().toISOString(),
      byDay, byHour, byHourPeriodo, transactions, salesList, ranking,
      todayList: todayTxs.slice(0, 500).map(mapTx),
      listaCortada: salesList.length < inPeriod.length,
      ...profundidade(dayKeys),
    };
    /* grava em memória + disco + KV (se ligado).
       A lista de linhas fica de fora do disco: 90 dias são ~25 mil vendas e
       o store.json é reescrito a cada gravação. Depois do restart o painel
       recarrega os totais na hora e a lista completa volta em 1 rodada. */
    const salvo = out.salesList.length > 600 ? { ...out, salesList: out.salesList.slice(0, 600), listaCortada: true } : out;
    cache.set(akey, { at: Date.now(), data: out });
    saveDiskCache({ [akey]: { at: Date.now(), data: salvo } });
    store.write(akey, salvo).catch(() => {});
    return out;
  } catch (e) {
    if (e && e.code === "NO_COOKIE") {
      const err = new Error(e.message); err.code = "NO_COOKIE"; throw err;
    }
    L.warn("analytics falhou", { err: e && e.message });
    throw e;
  }
}

// Universos (experiências) do grupo + passes de jogo — só leitura pública
app.get("/api/universes", async (_req, res) => {
  try {
    const r = await fetch(`https://games.roblox.com/v2/groups/${encodeURIComponent(GROUP_ID)}/games?limit=50`);
    const d = await readJson(r);
    if (!r.ok) return res.status(r.status).json({ error: "Falha ao listar universos." });
    return res.json({ data: (d.data || []).map((g) => ({ universeId: g.id, name: g.name })) });
  } catch {
    return res.status(500).json({ error: "Falha interna." });
  }
});
app.get("/api/game-passes", async (req, res) => {
  const universeId = req.query.universeId;
  if (!universeId) return res.status(400).json({ error: "Informe universeId." });
  try {
    const r = await fetch(`https://games.roblox.com/v1/games/${encodeURIComponent(universeId)}/game-passes?limit=100`);
    const d = await readJson(r);
    if (!r.ok) return res.status(r.status).json({ error: "Falha ao listar passes." });
    return res.json(d);
  } catch {
    return res.status(500).json({ error: "Falha interna." });
  }
});
// Leitura rápida (10 últimas vendas) para o site mostrar a última venda na hora
app.get("/api/latest", async (_req, res) => {
  try {
    const out = await cached("latest", 45000, async () => {
      const url = `https://economy.roblox.com/v2/groups/${encodeURIComponent(GROUP_ID)}/transactions?transactionType=Sale&limit=10`;
      const r = await economyFetch(url);
      const d = await readJson(r);
      if (!r.ok) return { error: true };
      /* devolve as 10 vendas frescas: o site usa isso pra atualizar a
         mini-lista "Últimas vendas" em ~45s sem refazer o dashboard todo. */
      const txs = (d.data || []).map(mapTx);
      return {
        firstId: txs.length ? txs[0].id : null,
        count: txs.length,
        transactions: txs,
        today: spDateKey(new Date()),
      };
    });
    if (out.error) return res.status(503).json({ error: "Indisponível." });
    return res.json(out);
  } catch (e) {
    if (e.code === "NO_COOKIE") return res.status(503).json({ error: e.message });
    return res.status(500).json({ error: "Falha interna." });
  }
});

/* ── Relatório de um dia (o bot manda às 00h) ──
   Diferente do /api/analytics, AQUI a busca é nova e é esperada: as 25 páginas
   são lidas depois da virada, então as vendas das 23:59 entram no dia certo.
   Pode levar 1-3 min (fila do Roblox) — o bot espera com timeout maior. */
/** monta o relatório de um dia — usado pelo Discord (/api/daily-report) e pelo WhatsApp das 00h */
async function buildDailyReport(dateKey) {
  const y = new Date(dateKey + "T12:00:00"); y.setDate(y.getDate() - 1);
  const prevKey = spDateKey(y);
  const got = await salesFresh();
  const txs = got.txs || [];
  if (got.error && !txs.length) return { error: true, status: got.error.status };
  {
    const doDia = txs.filter((t) => spDateKey(t.created) === dateKey);
    const doAnterior = txs.filter((t) => spDateKey(t.created) === prevKey);
    const soma = (l) => l.reduce((s, t) => s + getRobux(t), 0);
    const horas = Array.from({ length: 24 }, () => 0);
    doDia.forEach((t) => { horas[spHour(t.created)] += getRobux(t); });
    const melhor = doDia.length ? horas.indexOf(Math.max(...horas)) : -1;
    const rk = {};
    doDia.forEach((t) => {
      const a = getAsset(t); const k = String(a.id) + "|" + a.name;
      rk[k] = rk[k] || { name: a.name, assetId: a.id, vendas: 0, robux: 0 };
      rk[k].vendas++; rk[k].robux += getRobux(t);
    });
    const top = Object.values(rk).sort((a, b) => b.robux - a.robux).slice(0, 5);
    const compradores = new Set(doDia.map((t) => t.agent && t.agent.name).filter(Boolean)).size;
    return {
      date: dateKey, prevDate: prevKey,
      sales: doDia.length, robux: soma(doDia),
      ticket: doDia.length ? Math.round((soma(doDia) / doDia.length) * 100) / 100 : 0,
      prevSales: doAnterior.length, prevRobux: soma(doAnterior),
      melhorHora: melhor, horas, top, distintos: Object.keys(rk).length, compradores,
      parcial: !!got.partial, savedAt: new Date().toISOString(),
    };
  }
}
app.get("/api/daily-report", async (req, res) => {
  if (!COOKIE_RAW) return res.status(503).json({ error: "Conexão com o Roblox indisponível no servidor." });
  const dateKey = req.query.date || spDateKey(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return res.status(400).json({ error: "Data inválida." });
  try {
    const d = await buildDailyReport(dateKey);
    if (d.error) return res.status(503).json({ error: "Dados indisponíveis.", status: d.status });
    return res.json(d);
  } catch (e) {
    L.warn("daily-report falhou", { err: e && e.message });
    return res.status(500).json({ error: "Falha interna." });
  }
});
/** pendente OFICIAL do Roblox (resumo do mês) — bate com o valor do grupo.
 *  O valor do cartão vem daqui: é um saldo, não depende das páginas que o 429
 *  deixa de entregar (a soma das transações flutuava: 42k -> 30k -> ...). */
async function officialPendingRobux() {
  const o = await cached("sum:pending", 300000, async () => {
    const r = await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Month`);
    if (!r.ok) return { robux: null };
    const s = await readJson(r);
    return { robux: Number(s.pendingRobux) || 0 };
  });
  return o && o.robux != null ? o.robux : null;
}
/** aplica o valor OFICIAL ao payload e destrava a contagem.
 *  A soma bruta conta TODA transação da janela (não só as realmente em hold),
 *  então ela só serve pra tirar o PREÇO MÉDIO. A contagem é o valor oficial
 *  ÷ preço médio — é o número que já aparecia no painel e que bate com o
 *  saldo do Roblox (usar o max() inflaria com o arquivo de 90 dias). */
function applyOfficialPending(out, auth) {
  if (auth == null) return out;
  const media = out.pendingCount > 0 && out.pendingRobux > 0 ? out.pendingRobux / out.pendingCount : 0;
  out.pendingRobux = auth;
  out.totalPending = auth;
  out.oficial = true;
  if (media > 0) out.pendingCount = Math.max(1, Math.round(auth / media));
  return out;
}

// Robux a liberar (hold de ~30 dias): agrupa por DATA DE LIBERAÇÃO
// venda do dia 10 -> cai no dia 10 do mes seguinte. Mostra o pendente mais proximo.
app.get("/api/pending", async (req, res) => {
  // só devolve salvo na hora se tiver menos de 3 min (senão espera o fresco,
  // que é o ritmo de 1 minuto que o Roblox aguenta)
  if (!req.query.fresh) {
    const saved = await store.read("pending", null);
    if (saved && saved.data && saved.data.savedAt && Date.now() - new Date(saved.data.savedAt).getTime() < 3 * 60 * 1000) {
      res.json(saved.data);
      return;
    }
  }
  try {
    /* valor OFICIAL do Roblox (1 chamada cacheada de 5 min) — é um saldo, então
       não sofre o 429 nem "abaixa" sozinho como a soma das transações fazia. */
    const auth = await officialPendingRobux();
    const got = req.query.fresh ? await salesFull() : await salesCached();
    if (got.error) {
      /* sem transações agora: ainda devolve o valor oficial (não mostra 0 nem trava). */
      if (auth != null) {
        const out = { pendingRobux: auth, totalPending: auth, pendingCount: 0, upcoming: [], porData: [], oficial: true, stale: true, retryAfter: 60000 };
        await store.write("pending", { at: Date.now(), data: out });
        return res.json(out);
      }
      const saved = await store.read("pending", null);
      if (saved && saved.data) return res.json({ ...saved.data, stale: true, retryAfter: 60000 });
      return res.status(503).json({ error: "Dados indisponíveis agora (limite do Roblox).", retryAfter: 60000 });
    }
    const out = buildPending(got.txs);
    /* o valor vem OFICIAL do Roblox e a contagem = valor ÷ preço médio
       (applyOfficialPending). A soma bruta só serve pra achar a média. */
    applyOfficialPending(out, auth);
    await store.write("pending", { at: Date.now(), data: out });
    return res.json(out);
  } catch (e) {
    if (e && e.code === "NO_COOKIE") {
      const saved = await store.read("pending", null);
      if (saved && saved.data) return res.json({ ...saved.data, stale: true, noCookie: true });
      return res.status(503).json({ error: "Cookie do Roblox não configurado no servidor.", noCookie: true });
    }
    L.warn("pending falhou", { err: e && e.message });
    const saved = await store.read("pending", null);
    if (saved && saved.data) return res.json({ ...saved.data, stale: true });
    return res.status(500).json({ error: "Falha interna." });
  }
});

/** recalcula pendentes/previsão e guarda (usado pelo boot) */
async function refreshPending() {
  const got = await salesCached();
  if (got.error) throw Object.assign(new Error("roblox indisponível"), { code: "ROBLOX" });
  const out = buildPending(got.txs);
  applyOfficialPending(out, await officialPendingRobux());
  await store.write("pending", { at: Date.now(), data: out });
  return out;
}

/** monta o payload de pendentes/previsão a partir das transações */
function buildPending(txs) {
    const now = new Date();
    /* hold de ~30 dias: transação mais velha que isso já caiu. Sem este corte
       o arquivo (que agora guarda até 90 dias) inflaria a contagem. */
    const corte = now.getTime() - 30 * 86400000;
    const rel = {};
    let pendingCount = 0, pendingRobux = 0;
    const pendList = [];
    for (const t of txs) {
      if (!t.isPending) continue;
      if ((Date.parse(t.created) || 0) < corte) continue;
      pendingCount++;
      const robux = getRobux(t);
      pendingRobux += robux;
      const created = new Date(t.created);
      const release = new Date(created.getTime() + 30 * 86400000);
      const k = spDateKey(release);
      rel[k] = (rel[k] || 0) + robux;
      pendList.push({ created: spDateKey(created), release: k, assetName: getAsset(t).name, assetId: getAsset(t).id, robux });
    }
    const today = spDateKey(now);
    const future = Object.entries(rel).filter(([k]) => k >= today).sort((a, b) => a[0].localeCompare(b[0]));
    const past = Object.entries(rel).filter(([k]) => k < today).sort((a, b) => b[0].localeCompare(a[0]));
    const proximo = future[0] || past[0] || null;
    const daysTo = proximo ? Math.round((new Date(proximo[0] + "T00:00:00") - new Date(today + "T00:00:00")) / 86400000) : null;
    const upcoming = future.slice(0, 8).map(([date, robux]) => ({ date, robux }));
    return {
      oldestDate: proximo ? proximo[0] : null,
      oldestRobux: proximo ? proximo[1] : 0,
      upcoming, pendingCount, totalPending: pendingRobux, pendingRobux,
      lastDate: future.length ? future[future.length - 1][0] : (past.length ? past[0][0] : null),
      proximo: proximo ? { date: proximo[0], robux: proximo[1], emDias: daysTo } : null,
      atrasado: past.length ? { date: past[0][0], robux: past[0][1] } : null,
      porData: [...future.slice(0, 12), ...past.slice(0, 4)].map(([date, robux]) => ({ date, robux, futuro: date >= today })),
      items: pendList.slice(0, 400), // só debug: painel e bot usam porData/upcoming
      savedAt: new Date().toISOString(),
    };
}

/* ── log de acesso (lista pro comando /ips) ── */
/* ── geolocalização ESTIMADA por IP (só pro /ips do bot) ──
   Guarda por IP (nunca repete consulta) e persiste no store (data/store.json).
   Se o serviço cair, mostra "localização indisponível" em vez de travar. */
const geoMem = new Map(); // ip -> { at, val }
const isPrivateIp = (ip) => !ip || /^(localhost|127\.|::1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\?|unknown)/i.test(String(ip).trim());
async function geoLookup(ip) {
  const key = String(ip || "").trim();
  if (isPrivateIp(key)) return null;
  const m = geoMem.get(key);
  if (m && Date.now() - m.at < (m.val ? 24 * 3600e3 : 15 * 60e3)) return m.val;
  try {
    const saved = await store.read("geo:" + key, null);
    if (saved && saved.val && Date.now() - (saved.at || 0) < 24 * 3600e3) {
      geoMem.set(key, { at: saved.at, val: saved.val });
      return saved.val;
    }
  } catch {}
  let val = null;
  try {
    const r = await fetch("https://ipwho.is/" + encodeURIComponent(key), { signal: AbortSignal.timeout(7000) });
    const d = await r.json();
    if (d && d.success !== false && (d.city || d.region)) {
      val = { city: d.city || null, region: d.region || null, country: d.country || null, cc: d.country_code || null };
    }
  } catch {}
  if (!val) {
    try {
      const r2 = await fetch("https://ipapi.co/" + encodeURIComponent(key) + "/json/", { signal: AbortSignal.timeout(7000) });
      const d2 = await r2.json();
      if (d2 && !d2.error && (d2.city || d2.region)) {
        val = { city: d2.city || null, region: d2.region || null, country: d2.country_name || null, cc: d2.country_code || null };
      }
    } catch {}
  }
  geoMem.set(key, { at: Date.now(), val });
  if (val) store.write("geo:" + key, { at: Date.now(), val }).catch(() => {});
  return val;
}

app.get("/api/access-log", async (req, res) => {
  const log = await store.read("accessLog", []);
  /* IPs DISTINTOS: o log vem do mais recente pra mais antigo, entao a primeira
     aparência de cada IP já é o acesso mais novo dele. */
  const uniq = new Map();
  for (const e of log) {
    const ip = String((e && e.ip) || "?");
    if (uniq.has(ip)) { uniq.get(ip).count++; continue; }
    uniq.set(ip, { ip, count: 1, when: (e && e.when) || "", page: (e && e.page) || "", ua: (e && e.ua) || "" });
  }
  const unique = [...uniq.values()].sort((a, b) => b.count - a.count).slice(0, 25);
  try {
    await Promise.all(unique.map(async (u) => { u.geo = await geoLookup(u.ip); }));
  } catch {}
  res.json({ items: log.slice(0, 30), unique, total: log.length });
});

/* ── log de acesso (avisa no Discord quando alguem entra no painel) ── */
const acessoAvisado = new Map(); // "ip|navegador" -> último aviso (ms); sobrevive a restart
store.read("acessoAvisado", {}).then((o) => { for (const [k, t] of Object.entries(o || {})) if (Date.now() - t < 2 * 3600 * 1000) acessoAvisado.set(k, t); }).catch(() => {});
app.post("/api/access-log", async (req, res) => {
  const ip = guard.clientIp(req);
  const ua =String(req.headers["user-agent"] || "?").slice(0, 180);
  const page = String((req.body || {}).page || "/").slice(0, 60);
  const when = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  res.json({ ok: true });
  L.info("acesso ao painel", { ip, page });
  try {
    const log = await store.read("accessLog", []);
    log.unshift({ ip, ua, page, when });
    await store.write("accessLog", log.slice(0, 200));
  } catch {}
  /* o painel registra a cada página aberta/recarregada: o Discord só recebe
     1 aviso por pessoa (mesmo IP + mesmo navegador) a cada 2 h. O log do
     /ips continua contando todos os acessos. */
  const dk = ip + "|" + ua;
  const ult = acessoAvisado.get(dk) || 0;
  if (Date.now() - ult < 2 * 3600 * 1000) return;
  acessoAvisado.set(dk, Date.now());
  for (const [k, t] of acessoAvisado) if (Date.now() - t > 2 * 3600 * 1000) acessoAvisado.delete(k);
  store.write("acessoAvisado", Object.fromEntries(acessoAvisado)).catch(() => {});
  /* o aviso antigo "ACESSO AO PAINEL" no canal do bot foi DESLIGADO: os logins
     agora vão só pelo webhook próprio (LOGIN_WEBHOOK_URL). Para religar, use
     ACCESS_NOTIFY=1 no .env. O /ips continua registrando tudo. */
  if (process.env.ACCESS_NOTIFY === "1" && global.__btdNotifyAccess) {
    let geo = null;
    try { geo = await geoLookup(ip); } catch {}
    setTimeout(() => { try { global.__btdNotifyAccess({ ip, ua, page, when, geo }); } catch {} }, 300);
  }
});

/* ═══════════ CATÁLOGO: todos os itens publicados pelo grupo ═══════════
   Antes o bot só conhecia os itens que apareciam no top 10 de vendas de 30
   dias — item recém-publicado (sem venda ainda) nunca aparecia no /produto.
   Agora lemos o catálogo inteiro do grupo e relemos a cada 10 min: item novo
   entra sozinho na lista e é anunciado no Discord. */
const CATALOG_URL = `https://catalog.roblox.com/v2/search/items/details?CreatorType=2&CreatorTargetId=${encodeURIComponent(GROUP_ID)}&Limit=120&SortType=3&IncludeNotForSale=true`;
const catalogo = { items: [], at: 0, rodando: false };
try {
  const salvo = loadJsonFile(path.join(DATA_DIR, "catalog.json"), null);
  if (salvo && Array.isArray(salvo.items)) { catalogo.items = salvo.items; catalogo.at = salvo.at || 0; }
} catch {}
function compactItem(i) {
  return {
    id: String(i.id), name: i.name || "Item", price: i.price ?? i.lowestPrice ?? null,
    created: i.itemCreatedUtc || null, type: (i.taxonomy && i.taxonomy[0] && i.taxonomy[0].taxonomyName) || null,
    favorites: i.favoriteCount ?? null, itemType: i.itemType || "Asset",
    // à venda de verdade: tem preço e não está "fora de venda" (UGC de teste vem isOffSale + sem preço)
    venda: !i.isOffSale && (i.price ?? i.lowestPrice) != null,
  };
}
/** item à venda? (itens salvos antes deste campo existir: decide pelo preço) */
const aVenda = (i) => (i.venda != null ? !!i.venda : i.price != null);
async function refreshCatalog() {
  if (catalogo.rodando) return catalogo.items;
  catalogo.rodando = true;
  try {
    const todos = new Map();
    let cursor = "";
    for (let pag = 0; pag < 25; pag++) {
      const g = await pubGet(CATALOG_URL + (cursor ? "&Cursor=" + encodeURIComponent(cursor) : ""), 3);
      if (!g.ok) {
        L.warn("catálogo: página falhou", { pag: pag + 1, status: g.status });
        if (!todos.size) return catalogo.items; // nada lido: mantém a lista anterior
        break;                                   // parcial: junta com a anterior abaixo
      }
      for (const i of (g.data.data || [])) todos.set(String(i.id), compactItem(i));
      cursor = g.data.nextPageCursor || "";
      if (!cursor) break;
      await delay(800);
    }
    const parcial = !!cursor;
    const antes = new Set(catalogo.items.map((i) => i.id));
    const antesVenda = new Set(catalogo.items.filter(aVenda).map((i) => i.id));
    // leitura parcial nunca APAGA item: só acrescenta/atualiza
    if (parcial) for (const i of catalogo.items) if (!todos.has(i.id)) todos.set(i.id, i);
    const lista = [...todos.values()].sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
    // anuncia quando o item ENTRA À VENDA (teste fora de venda não é anunciado;
    // quando você coloca à venda depois, aí sim avisa). 1ª leitura não anuncia nada.
    const novos = antes.size ? lista.filter((i) => aVenda(i) && !antesVenda.has(i.id)) : [];
    catalogo.items = lista; catalogo.at = Date.now();
    saveJsonFile(path.join(DATA_DIR, "catalog.json"), { items: lista, at: catalogo.at });
    store.write("catalog", { items: lista, at: catalogo.at }).catch(() => {});
    for (const i of novos.slice(0, 10)) {
      logEvent("produto", `Novo item publicado: ${i.name}`, { assetId: i.id });
      if (global.__btdNotifyNewItem) { try { await global.__btdNotifyNewItem(i); } catch {} }
    }
    if (novos.length) L.info("catálogo: itens novos", { n: novos.length });
    return lista;
  } catch (e) {
    L.warn("catálogo falhou", { err: e && e.message });
    return catalogo.items;
  } finally { catalogo.rodando = false; }
}
// GET /api/catalog?q=texto  — lista de itens do grupo (mais novos primeiro)
app.get("/api/catalog", async (req, res) => {
  if (!catalogo.items.length) {
    const salvo = await store.read("catalog", null);
    if (salvo && Array.isArray(salvo.items) && salvo.items.length) { catalogo.items = salvo.items; catalogo.at = salvo.at || 0; }
    else await refreshCatalog();
  } else if (Date.now() - catalogo.at > 10 * 60 * 1000) refreshCatalog().catch(() => {});
  const q = String(req.query.q || "").toLowerCase().trim();
  const lim = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 500);
  // padrão: só UGC à venda (os de teste/fora de venda ficam de fora). ?todos=1 mostra tudo.
  const base = req.query.todos === "1" ? catalogo.items : catalogo.items.filter(aVenda);
  const items = q ? base.filter((i) => i.name.toLowerCase().includes(q) || i.id === q) : base;
  res.json({ total: base.length, at: catalogo.at, items: items.slice(0, lim) });
});

/* ═══════════ LOGS DO GRUPO (registro de auditoria do Roblox) ═══════════
   Tudo que é feito no grupo: saques/gastos de Robux, troca de cargo, pedidos
   aceitos/recusados, expulsões, itens criados/configurados, mural etc.
   Lido com o cookie do dono (a mesma conexão das vendas) a cada 2 min. */
const AUDIT_URL = `https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/audit-log?limit=100&sortOrder=Desc`;
const auditoria = { items: [], at: 0, erro: null, fonte: null, rodando: false, pronto: false };
const AUDIT_MAX = 1000;
const nomeTipo = (t) => String(t || "").replace(/[\s_-]/g, "").toLowerCase();
const dv = (d, ...ks) => { for (const k of ks) if (d && d[k] != null && d[k] !== "") return d[k]; return null; };
/** traduz uma entrada do Roblox: { emoji, cat, titulo, texto } */
function descreverAudit(tipo, d) {
  const t = nomeTipo(tipo);
  const alvo = dv(d, "TargetName", "TargetUserName", "UserName") || (dv(d, "TargetId") ? "#" + dv(d, "TargetId") : "");
  const item = dv(d, "AssetName", "ItemName", "TargetName") || (dv(d, "AssetId") ? "#" + dv(d, "AssetId") : "");
  const valor = dv(d, "Amount");
  const moeda = valor != null ? (String(dv(d, "CurrencyType") || "").match(/1|robux/i) || !dv(d, "CurrencyType") ? "R$ " : "") + Number(valor).toLocaleString("pt-BR") : "";
  if (t.includes("payout")) return { emoji: "💸", cat: "dinheiro", saque: true, valor: valor != null ? Number(valor) || 0 : null, titulo: "Saque / pagamento", texto: [moeda, alvo && "para " + alvo, dv(d, "ItemDescription")].filter(Boolean).join(" • ") };
  if (t === "spendgroupfunds") {
    const desc = String(dv(d, "ItemDescription") || "");
    const saque = /payout|pagamento|saque/i.test(desc);
    // "one-time payout of Robux from group funds to Fulano (168)" → "R$ 168 para Fulano"
    const para = (desc.match(/\bto\s+(.+?)(?:\s*\(\s*[\d.,]+\s*\))?\s*$/i) || [])[1];
    return { emoji: saque ? "💸" : "🧾", cat: "dinheiro", saque, valor: valor != null ? Number(valor) || 0 : null, titulo: saque ? "Saque / pagamento" : "Gasto de Robux do grupo", texto: saque && para ? `${moeda} para ${para}` : [moeda, desc].filter(Boolean).join(" • ") };
  }
  if (t === "adjustcurrencyamounts") return { emoji: "💱", cat: "dinheiro", titulo: "Ajuste de saldo", texto: moeda };
  if (t === "assignrole" || t === "unassignrole") return { emoji: "🎖️", cat: "cargos", titulo: t === "assignrole" ? "Deu cargo" : "Tirou cargo", texto: `${dv(d, "RoleSetName", "NewRoleSetName", "RoleName") || "?"} ${t === "assignrole" ? "→" : "de"} ${alvo || "?"}` };
  if (t === "buyad" || t === "buyclan") return { emoji: "🧾", cat: "dinheiro", titulo: t === "buyad" ? "Comprou anúncio" : "Comprou clã", texto: [moeda, dv(d, "AdName")].filter(Boolean).join(" • ") };
  if (t === "changename" || t === "changedescription") return { emoji: "✏️", cat: "grupo", titulo: t === "changename" ? "Mudou o nome do grupo" : "Mudou a descrição", texto: String(dv(d, "NewName", "NewDescription") || "").slice(0, 150) };
  if (t === "changerank") return { emoji: "🎖️", cat: "cargos", titulo: "Mudou o cargo", texto: `${alvo}: ${dv(d, "OldRoleSetName") || "?"} → ${dv(d, "NewRoleSetName") || "?"}` };
  if (t.startsWith("updateroleset") || t.includes("roleset") || t.includes("role")) return { emoji: "🛠️", cat: "cargos", titulo: "Editou cargo", texto: [dv(d, "RoleSetName", "NewRoleSetName", "Name"), dv(d, "OldRank") != null ? `rank ${dv(d, "OldRank")} → ${dv(d, "NewRank")}` : ""].filter(Boolean).join(" • ") };
  if (t === "acceptjoinrequest") return { emoji: "✅", cat: "membros", titulo: "Aceitou pedido de entrada", texto: alvo };
  if (t === "declinejoinrequest") return { emoji: "⛔", cat: "membros", titulo: "Recusou pedido de entrada", texto: alvo };
  if (t === "removemember") return { emoji: "🚪", cat: "membros", titulo: "Expulsou do grupo", texto: alvo };
  if (t === "banmember" || t.includes("ban")) return { emoji: "🔨", cat: "membros", titulo: t.includes("unban") ? "Desbaniu" : "Baniu do grupo", texto: alvo };
  if (t === "poststatus" || t.includes("shout")) return { emoji: "📢", cat: "grupo", titulo: "Mensagem no mural", texto: String(dv(d, "Text") || "(apagou o mural)").slice(0, 200) };
  if (t === "deletepost") return { emoji: "🗑️", cat: "grupo", titulo: "Apagou post do mural", texto: [alvo, String(dv(d, "PostDesc") || "").slice(0, 120)].filter(Boolean).join(" • ") };
  if (t.startsWith("create") && (t.includes("item") || t.includes("asset"))) return { emoji: "🆕", cat: "itens", titulo: "Criou item", texto: item };
  if (t.includes("item") || t.includes("asset")) return { emoji: "⚙️", cat: "itens", titulo: "Configurou item", texto: item };
  if (t.includes("owner") || t === "claim" || t === "abandon") return { emoji: "👑", cat: "grupo", titulo: "Dono do grupo", texto: alvo || tipo };
  if (t === "rename" || t.includes("description") || t.includes("icon")) return { emoji: "✏️", cat: "grupo", titulo: "Editou o grupo", texto: String(dv(d, "NewName", "NewDescription") || tipo).slice(0, 150) };
  if (t === "lock" || t === "unlock") return { emoji: t === "lock" ? "🔒" : "🔓", cat: "grupo", titulo: t === "lock" ? "Trancou o grupo" : "Destrancou o grupo", texto: "" };
  if (t.includes("ally") || t.includes("enemy")) return { emoji: "🤝", cat: "grupo", titulo: tipo, texto: dv(d, "TargetGroupName") || "" };
  if (t.includes("game") || t.includes("place") || t.includes("badge") || t.includes("product") || t.includes("pass")) return { emoji: "🎮", cat: "itens", titulo: tipo, texto: item };
  // tipo desconhecido: mostra o que der
  const resto = Object.entries(d || {}).filter(([, v]) => v != null && typeof v !== "object").slice(0, 4).map(([k, v]) => `${k}: ${v}`).join(" • ");
  return { emoji: "📝", cat: "outros", titulo: tipo || "Ação", texto: resto.slice(0, 200) };
}
function compactAudit(e) {
  const u = (e.actor && e.actor.user) || {};
  const role = (e.actor && e.actor.role) || {};
  const d = e.description || {};
  const info = descreverAudit(e.actionType, d);
  return {
    key: [e.created, nomeTipo(e.actionType), u.userId, JSON.stringify(d)].join("|"),
    created: e.created, tipo: e.actionType,
    ator: { id: u.userId || null, nome: u.username || u.displayName || "?", cargo: role.name || null },
    alvoId: dv(d, "TargetId") || null, assetId: dv(d, "AssetId") || null,
    ...info,
  };
}
/* entradas/saídas de membros: o registro do Roblox NÃO guarda quem entra ou sai
   (só expulsão, ban e pedido aceito/recusado). Então o painel olha os membros
   mais novos do grupo a cada leitura e anota quem apareceu; se o total cair,
   anota quantos saíram. */
async function membrosNovos() {
  try {
    const st = (await store.read("membrosRecentes", null)) || null;
    const [ru, rg] = await Promise.all([
      fetch(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/users?limit=100&sortOrder=Desc`, { signal: AbortSignal.timeout(15000) }),
      fetch(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}`, { signal: AbortSignal.timeout(15000) }),
    ]);
    if (!ru.ok) return;
    const lista = ((await readJson(ru)).data || []).filter((m) => m && m.user && m.user.userId);
    const total = rg.ok ? Number((await readJson(rg)).memberCount) || null : null;
    const ids = lista.map((m) => String(m.user.userId));
    if (!st) { await store.write("membrosRecentes", { ids, total }); return; } // 1ª vez: só guarda
    const antes = new Set(st.ids || []);
    const agora = new Date().toISOString();
    const novos = [];
    for (const m of lista) {
      if (antes.has(String(m.user.userId))) break; // lista vem do mais novo pro mais antigo
      novos.push({
        key: "membro|" + m.user.userId + "|" + agora.slice(0, 10), created: agora, tipo: "MemberJoined",
        ator: { id: m.user.userId, nome: m.user.username || m.user.displayName || "?", cargo: (m.role && m.role.name) || null },
        alvoId: m.user.userId, assetId: null, emoji: "🙋", cat: "membros", titulo: "Entrou no grupo",
        texto: (m.user.displayName && m.user.displayName !== m.user.username ? m.user.displayName + " • " : "") + "cargo " + ((m.role && m.role.name) || "?"),
      });
    }
    if (novos.length > 50) novos.length = 0; // lista trocou demais (erro/limpeza): não inventa entradas
    // saídas: total esperado (antes + entradas) maior que o total atual
    if (total != null && st.total != null) {
      const sairam = st.total + novos.length - total;
      if (sairam > 0 && sairam < 500) novos.push({ key: "saida|" + agora, created: agora, tipo: "MemberLeft", ator: { id: null, nome: "Roblox", cargo: null }, alvoId: null, assetId: null, emoji: "🚶", cat: "membros", titulo: sairam === 1 ? "1 membro saiu do grupo" : `${sairam} membros saíram do grupo`, texto: `agora são ${total.toLocaleString("pt-BR")} membros` });
    }
    await store.write("membrosRecentes", { ids: [...ids, ...(st.ids || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, 300), total: total != null ? total : st.total });
    if (novos.length) {
      const vistos = new Set(auditoria.items.map((x) => x.key));
      const add = novos.filter((x) => !vistos.has(x.key));
      auditoria.items = [...add, ...auditoria.items].sort((a, b) => String(b.created).localeCompare(String(a.created))).slice(0, AUDIT_MAX);
      await store.write("groupAudit", { items: auditoria.items, at: auditoria.at || Date.now() });
      if (add.length) L.info("membros: entradas/saídas", { n: add.length });
    }
  } catch (e) { L.warn("membros novos falhou", { err: e && e.message }); }
}
async function refreshAudit() {
  if (auditoria.rodando) return;
  auditoria.rodando = true;
  try {
    if (!auditoria.pronto) {
      const salvo = await store.read("groupAudit", null);
      if (salvo && Array.isArray(salvo.items)) { auditoria.items = salvo.items; auditoria.at = salvo.at || 0; }
      auditoria.pronto = true;
    }
    await membrosNovos();
    let lista = null;
    if (COOKIE_RAW) {
      try {
        const r = await economyFetch(AUDIT_URL);
        const d = await readJson(r);
        if (r.ok && Array.isArray(d.data)) { lista = d.data; auditoria.fonte = "cookie"; }
        else auditoria.erro = r.status === 403 ? "A conta do cookie não tem permissão de ver o registro de auditoria do grupo." : `Roblox respondeu ${r.status}.`;
      } catch (e) { auditoria.erro = e.code === "NO_COOKIE" ? "Sem ROBLOX_COOKIE no servidor." : e.message; }
    } else auditoria.erro = "Sem ROBLOX_COOKIE no servidor.";
    if (!lista && API_KEYS.length) {
      // reserva: mesma rota pela API legada com chave (só funciona se a chave tiver a permissão)
      const g = await cloudGet(`/legacy-groups/v1/groups/${encodeURIComponent(GROUP_ID)}/audit-log?limit=100&sortOrder=Desc`);
      if (g.ok && g.data && Array.isArray(g.data.data)) { lista = g.data.data; auditoria.fonte = "chave"; }
    }
    if (!lista) return;
    auditoria.erro = null;
    const vistos = new Set(auditoria.items.map((x) => x.key));
    const primeira = !auditoria.items.length; // 1ª leitura: só guarda, não anuncia o histórico inteiro
    const novos = lista.map(compactAudit).filter((x) => !vistos.has(x.key));
    if (novos.length) {
      auditoria.items = [...novos, ...auditoria.items]
        .sort((a, b) => String(b.created).localeCompare(String(a.created)))
        .slice(0, AUDIT_MAX);
    }
    auditoria.at = Date.now();
    await store.write("groupAudit", { items: auditoria.items, at: auditoria.at });
    if (!primeira && novos.length) {
      const recentes = novos.filter((x) => Date.now() - new Date(x.created).getTime() < 6 * 3600 * 1000).reverse().slice(-10);
      for (const x of recentes) {
        logEvent("grupo", `${x.titulo}: ${x.texto}`.slice(0, 200), { ator: x.ator.nome });
        if (global.__btdNotifyAudit) { try { await global.__btdNotifyAudit(x); } catch {} }
      }
      L.info("logs do grupo: novidades", { n: novos.length });
    }
  } catch (e) {
    L.warn("logs do grupo falharam", { err: e && e.message });
  } finally { auditoria.rodando = false; }
}
// saques do mês (resumo oficial do Roblox)
async function saquesDoMes() {
  // (o cache espalha objetos: devolve { valor } e não um número solto)
  const o = await cached("saquesMes", 10 * 60 * 1000, async () => {
    if (!COOKIE_RAW) return { valor: null };
    const r = await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Month`);
    if (!r.ok) return { valor: null };
    const d = await readJson(r);
    return { valor: d && d.groupPayouts != null ? Math.abs(Number(d.groupPayouts) || 0) : null };
  }).catch(() => ({ valor: null }));
  return o.valor;
}
// GET /api/audit?cat=dinheiro|cargos|membros|itens|grupo|outros&q=&limit=
app.get("/api/audit", async (req, res) => {
  try {
    if (!auditoria.pronto || Date.now() - auditoria.at > 2 * 60 * 1000) await refreshAudit();
    const cat = String(req.query.cat || "").toLowerCase();
    const q = String(req.query.q || "").toLowerCase().trim();
    const lim = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), AUDIT_MAX);
    let items = auditoria.items;
    if (cat) items = items.filter((x) => x.cat === cat);
    if (q) items = items.filter((x) => (x.ator.nome + " " + x.titulo + " " + x.texto).toLowerCase().includes(q));
    const porCat = {};
    const mes = spDateKey(new Date()).slice(0, 7), hoje = spDateKey(new Date());
    let saqMes = 0, saqQtd = 0, acoesHoje = 0;
    for (const x of auditoria.items) {
      porCat[x.cat] = (porCat[x.cat] || 0) + 1;
      const dia = spDateKey(x.created);
      if (dia === hoje) acoesHoje++;
      // saques somados do PRÓPRIO log (o resumo do Roblox nem sempre traz esse total)
      const ehSaque = x.saque != null ? x.saque : /saque/i.test(x.titulo || "");
      if (ehSaque && dia.slice(0, 7) === mes) {
        saqQtd++;
        saqMes += x.valor != null ? x.valor : Number(String(x.texto || "").replace(/^R\$\s*/, "").split(/\s/)[0].replace(/\./g, "").replace(",", ".")) || 0;
      }
    }
    const resumo = saqQtd ? null : await saquesDoMes();
    const ultimaAcao = (auditoria.items.find((x) => x.cat !== "membros") || {}).created || null;
    res.json({ total: auditoria.items.length, at: auditoria.at, erro: auditoria.erro, fonte: auditoria.fonte, porCat, acoesHoje, ultimaAcao,
      saquesMes: saqQtd ? saqMes : resumo, saquesQtd: saqQtd, items: items.slice(0, lim) });
  } catch (e) {
    L.warn("audit falhou", { err: e && e.message });
    res.status(500).json({ error: "Falha interna." });
  }
});
// GET /api/keys — o que cada chave do Open Cloud consegue fazer (nunca devolve a chave)
/* WhatsApp: estado de cada etapa + mensagem de teste (usado pelo /zap do bot) */
app.get("/api/wa/status", (_req, res) => {
  res.json({ configurado: !!(WA_PHONE.length && WA_APIKEY.length), numeros: WA_PHONE.length, chaves: WA_APIKEY.length, cookie: !!COOKIE_RAW,
    numeroFinal: WA_PHONE[0] ? "…" + WA_PHONE[0].slice(-4) : null, numeroDigitos: WA_PHONE[0] ? WA_PHONE[0].length : 0, ...waStatus });
});
let waTesteEm = 0;
app.post("/api/wa/test", async (_req, res) => {
  if (!WA_PHONE.length || !WA_APIKEY.length) return res.json({ ok: false, error: "WA_PHONE / WA_APIKEY não configurados no Render." });
  if (Date.now() - waTesteEm < 60000) return res.json({ ok: false, error: "Espere 1 minuto entre testes (limite do CallMeBot)." });
  waTesteEm = Date.now();
  const s = await sendWhats("✅ Teste do painel Born to Dream: o WhatsApp está funcionando.");
  res.json(s);
});
app.get("/api/keys", async (req, res) => {
  try {
    const out = await cached("apiKeysCheck", 10 * 60 * 1000, async () => {
      const gid = encodeURIComponent(GROUP_ID);
      const testes = [
        ["Dados do grupo (groups: read)", `/cloud/v2/groups/${gid}`],
        ["Pedidos de entrada (groups: read)", `/cloud/v2/groups/${gid}/join-requests?maxPageSize=1`],
        ["Cargos (groups: read)", `/cloud/v2/groups/${gid}/roles?maxPageSize=1`],
        ["Fórum do grupo (group-forums: read)", `/cloud/v2/groups/${gid}/forum-categories?maxPageSize=1`],
      ];
      const chaves = [];
      for (const k of API_KEYS) {
        const res2 = [];
        for (const [nome, p] of testes) {
          let st = 0;
          try { st = (await fetch("https://apis.roblox.com" + p, { headers: { "x-api-key": k.key }, signal: AbortSignal.timeout(12000) })).status; } catch {}
          res2.push({ nome, ok: st >= 200 && st < 300, status: st, msg: st >= 200 && st < 300 ? "liberado" : st === 401 ? "chave inválida/expirada" : st === 403 ? "sem essa permissão" : st === 429 ? "Roblox limitou, tente depois" : st ? "erro " + st : "sem resposta" });
        }
        chaves.push({ nome: k.name, testes: res2 });
      }
      return { chaves, cookie: !!COOKIE_RAW, at: Date.now() };
    });
    res.json(out);
  } catch (e) { res.status(500).json({ error: "Falha interna." }); }
});

// Histórico de um comprador (nome ou ID) em todo o arquivo de vendas (até 90 dias)
app.get("/api/buyer", async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/^@/, "").toLowerCase();
  if (!q) return res.status(400).json({ error: "Informe o nome ou ID." });
  try {
    const got = await salesCached();
    if (got.error) return res.status(503).json({ error: "Dados indisponíveis." });
    const list = got.txs.filter((t) => {
      const a = t.agent || {};
      return String(a.id || "") === q || String(a.name || "").toLowerCase() === q;
    });
    const itens = {};
    for (const t of list) {
      const a = getAsset(t); const k = String(a.id);
      itens[k] = itens[k] || { assetId: a.id, name: a.name, vendas: 0, robux: 0 };
      itens[k].vendas++; itens[k].robux += getRobux(t);
    }
    const first = list[0] && list[0].agent;
    res.json({
      q, buyerName: first ? first.name : null, buyerId: first ? first.id : null,
      compras: list.length, robux: list.reduce((s, t) => s + getRobux(t), 0),
      ultima: list[0] ? list[0].created : null, primeira: list.length ? list[list.length - 1].created : null,
      itens: Object.values(itens).sort((a, b) => b.robux - a.robux),
      dias: Math.floor(arquivoDias()),
    });
  } catch (e) {
    if (e && e.code === "NO_COOKIE") return res.status(503).json({ error: e.message });
    res.status(500).json({ error: "Falha interna." });
  }
});

// Vendas de um produto (dias + compradores)
app.get("/api/product/:assetId/sales", async (req, res) => {
  try {
    /* sai do ARQUIVO (90 dias) em vez de refazer 10 páginas a cada 3 min:
       era 3,3 chamadas/min só pra isso, e ainda assim cobria ~3,6 dias. */
    const got = await salesCached();
    if (got.error) return res.status(503).json({ error: "Dados indisponíveis." });
    const id = String(req.params.assetId);
    let list = got.txs.filter((t) => String(getAsset(t).id) === id);
    let range = "todo o tempo";
    if (req.query.start && req.query.end) {
      range = `${req.query.start} → ${req.query.end}`;
      list = list.filter((t) => { const k = spDateKey(t.created); return k >= req.query.start && k <= req.query.end; });
    } else if (req.query.days) {
      let days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 90);
      const cut = new Date(); cut.setDate(cut.getDate() - (days - 1));
      const startK = spDateKey(cut);
      range = `${days} dias`;
      list = list.filter((t) => spDateKey(t.created) >= startK);
    }
    const byDay = {};
    const buyers = list.map((t) => ({ name: t.agent?.name || "—", id: t.agent?.id || null, at: t.created, robux: getRobux(t) }));
    list.forEach((t) => {
      const k = spDateKey(t.created);
      byDay[k] = byDay[k] || { date: k, vendas: 0, robux: 0 };
      byDay[k].vendas += 1; byDay[k].robux += getRobux(t);
    });
    // item sem venda ainda (ex.: recém-publicado): nome/preço vêm do catálogo
    const cat = catalogo.items.find((i) => i.id === id) || null;
    const a = list.length ? getAsset(list[0]) : { name: cat ? cat.name : "Item", id };
    return res.json({ assetId: id, name: a.name, price: cat ? cat.price : null, created: cat ? cat.created : null, tipo: cat ? cat.type : null, range, vendas: list.length, robux: list.reduce((s, t) => s + getRobux(t), 0), byDay: Object.values(byDay).sort((x, y) => x.date.localeCompare(y.date)), buyers: buyers.slice(0, 100) });
  } catch {
    return res.status(500).json({ error: "Falha interna." });
  }
});

// Análise completa do dia (a assistente mostra no painel)
async function buildDaily(dateKey) {
  // usa o cache grande (25 páginas) em vez de uma busca nova de 5: mesmo dado,
  // MUITO mais completo e sem gastar fila do Roblox a cada chamada do painel
  const got = await salesCached();
  if (got.error) return { error: true };
  const txs = got.txs;
  const y = new Date(dateKey + "T12:00:00"); y.setDate(y.getDate() - 1);
  const yKey = spDateKey(y);
  const today = txs.filter((t) => spDateKey(t.created) === dateKey);
  const yest = txs.filter((t) => spDateKey(t.created) === yKey);
  const sum = (l) => l.reduce((s, t) => s + getRobux(t), 0);
  const hours = Array.from({ length: 24 }, () => 0);
  today.forEach((t) => { hours[spHour(t.created)] += getRobux(t); });
  const bh = hours.indexOf(Math.max(...hours, 0));
  const rk = {};
  today.forEach((t) => { const a = getAsset(t); const k = String(a.id) + a.name; rk[k] = rk[k] || { name: a.name, vendas: 0, robux: 0 }; rk[k].vendas++; rk[k].robux += getRobux(t); });
  const top = Object.values(rk).sort((a, b) => b.robux - a.robux)[0] || null;
  return {
    date: dateKey, sales: today.length, total: sum(today),
    ticket: today.length ? Math.round((sum(today) / today.length) * 100) / 100 : 0,
    ySales: yest.length, yTotal: sum(yest),
    bestHour: today.length ? `${String(bh).padStart(2, "0")}h` : null,
    top, distinct: Object.keys(rk).length,
  };
}
app.get("/api/daily-summary", async (req, res) => {
  // sem try/catch, uma falha do Roblox aqui virava "unhandled rejection" e DERRUBAVA o servidor
  try {
    const d = await buildDaily(req.query.date || spDateKey(new Date()));
    if (d.error) return res.status(503).json({ error: "Dados indisponíveis." });
    res.json(d);
  } catch (e) {
    if (e && e.code === "NO_COOKIE") return res.status(503).json({ error: e.message });
    L.warn("daily-summary falhou", { err: e && e.message });
    res.status(500).json({ error: "Falha interna." });
  }
});
// IA real (opcional): se OPENAI_API_KEY estiver no .env, responde com contexto vivo do grupo
async function askAI(history, message, ctx) {
  if (!OPENAI_API_KEY) return null;
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    const snap = {
      grupo: ctx.gr.name || null, membros: ctx.gr.memberCount ?? null,
      dono: ctx.gr.owner ? `${ctx.gr.owner.displayName} (@${ctx.gr.owner.username})` : null,
      vendas30d: ctx.ga.sales, total30d: ctx.ga.salesTotalRobux, ticket: ctx.ga.ticketMedio,
      hoje: { vendas: ctx.todayTx.length, total: ctx.todayTx.reduce((s, t) => s + getRobux(t), 0) },
      saldo: ctx.ba.disponivel ?? null, pendente: ctx.ba.pendente ?? null,
      top: (ctx.ga.ranking || []).slice(0, 5).map((p) => `${p.name} (${p.vendas}x, ${p.robux})`),
      ultima: ctx.last ? `${ctx.last.assetName} para ${ctx.last.buyerName} em ${ctx.last.created} (${ctx.last.robux})` : null,
    };
    const msgs = [
      { role: "system", content: "Você é a assistente do painel Born to Dream (grupo Roblox, valores em Robux, horário America/Sao_Paulo). Responda em português, curto e direto, usando SÓ os dados abaixo. Se não souber, diga. Dados: " + JSON.stringify(snap) },
      ...(Array.isArray(history) ? history.slice(-6).map((m) => ({ role: m.role === "u" ? "user" : "assistant", content: String(m.text || "").slice(0, 500) })) : []),
      { role: "user", content: message.slice(0, 500) },
    ];
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + OPENAI_API_KEY },
      body: JSON.stringify({ model: OPENAI_MODEL, messages: msgs, max_tokens: 300, temperature: 0.3 }),
    });
    clearTimeout(to);
    const d = await readJson(r);
    const txt = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    return txt ? txt.trim().slice(0, 900) : null;
  } catch { return null; }
}
/* ═══════════ ASSISTENTE: conversa salva por usuário + IA com tudo do grupo ═══════════
   - cada navegador tem um "chatId" (fica no aparelho); a conversa é guardada no
     servidor com esse id e volta quando a pessoa abre o painel de novo;
   - a IA recebe um retrato COMPLETO e atual do grupo (vendas de hoje/ontem/7/30/90
     dias, horários, itens, compradores, saldo, pendentes, catálogo, logs, membros)
     + a data/hora de agora;
   - perguntas sobre coisas de fora (notícias, cotação, Roblox em geral...) usam
     pesquisa na internet quando a IA configurada permite. */
const POLL_KEY = process.env.POLLINATIONS_KEY || process.env.POLLINATIONS_API_KEY || "";
const validCid = (c) => /^[a-z0-9]{8,40}$/i.test(String(c || ""));
async function lerChat(cid) { return validCid(cid) ? (await store.read("chat:" + cid, [])) || [] : []; }
async function salvarChat(cid, pergunta, resposta) {
  if (!validCid(cid)) return;
  const h = await lerChat(cid);
  h.push({ role: "u", text: String(pergunta).slice(0, 1500), at: Date.now() }, { role: "b", text: String(resposta).slice(0, 4000), at: Date.now() });
  await store.write("chat:" + cid, h.slice(-120));
}
app.get("/api/chat/history", async (req, res) => {
  res.json({ items: await lerChat(req.query.cid) });
});
app.delete("/api/chat/history", async (req, res) => {
  if (validCid(req.query.cid)) await store.write("chat:" + req.query.cid, []);
  res.json({ ok: true });
});
const precisaWeb = (q) => /\b(noticia|noticias|novidade|cotacao|dolar|euro|bitcoin|clima|previsao do tempo|pesquis|google|internet|site|atualiza|update|evento|lancamento|quem e|o que e|como funciona|preco do|quanto custa|roblox (anunciou|lancou|mudou)|tendencia|trend|hoje no mundo)\b/.test(q);
function retratoGrupo(txs, gr, ba) {
  const hoje = spDateKey(new Date());
  const diaN = (n) => spDateKey(new Date(Date.now() - n * 86400000));
  const soma = (l) => l.reduce((s, t) => s + getRobux(t), 0);
  const janela = (n) => { const c = diaN(n - 1); const l = txs.filter((t) => spDateKey(t.created) >= c); return { vendas: l.length, robux: soma(l), ticket: l.length ? Math.round((soma(l) / l.length) * 100) / 100 : 0 }; };
  const deDia = (k) => { const l = txs.filter((t) => spDateKey(t.created) === k); return { vendas: l.length, robux: soma(l) }; };
  const c30 = diaN(29), m30 = txs.filter((t) => spDateKey(t.created) >= c30);
  const rk = {}, bu = {}, hr = Array.from({ length: 24 }, () => ({ v: 0, r: 0 })), dia = {};
  m30.forEach((t) => {
    const a = getAsset(t), ag = t.agent || {};
    rk[a.name] = rk[a.name] || { item: a.name, vendas: 0, robux: 0 }; rk[a.name].vendas++; rk[a.name].robux += getRobux(t);
    const b = ag.name || "?"; bu[b] = bu[b] || { comprador: b, compras: 0, robux: 0 }; bu[b].compras++; bu[b].robux += getRobux(t);
    const h = spHour(t.created); hr[h].v++; hr[h].r += getRobux(t);
    const k = spDateKey(t.created); dia[k] = (dia[k] || 0) + getRobux(t);
  });
  const ult = txs.slice(0, 15).map((t) => { const a = getAsset(t); return { item: a.name, comprador: (t.agent || {}).name, robux: getRobux(t), quando: new Date(t.created).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) }; });
  const pend = txs.filter((t) => t.isPending);
  const libera = {};
  pend.forEach((t) => { const k = spDateKey(new Date(new Date(t.created).getTime() + 30 * 86400000)); libera[k] = (libera[k] || 0) + getRobux(t); });
  const aVendaLista = catalogo.items.filter(aVenda);
  const vendidos = new Set(Object.keys(rk));
  return {
    agora: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " (horário de Brasília)",
    grupo: { nome: gr.name || gr.displayName || "Born to Dream", id: GROUP_ID, membros: gr.memberCount ?? null, dono: gr.owner ? `${gr.owner.displayName} (@${gr.owner.username})` : null, descricao: String(gr.description || "").slice(0, 300), mural: gr.shout ? String(gr.shout.body || "").slice(0, 200) : null },
    dinheiro: { saldoDisponivel: ba.disponivel, pendenteTotal: ba.pendente, proximasLiberacoes: Object.entries(libera).sort().slice(0, 8).map(([d, r]) => ({ data: d, robux: r })) },
    vendas: { hoje: deDia(hoje), ontem: deDia(diaN(1)), ultimos7: janela(7), ultimos30: janela(30), ultimos90: janela(90), historicoLidoDias: arquivoDias ? arquivoDias() : null },
    porDia30: Object.entries(dia).sort().map(([d, r]) => ({ d, r })),
    porHora30: hr.map((x, i) => ({ h: i, vendas: x.v, robux: x.r })).filter((x) => x.vendas),
    topItens30: Object.values(rk).sort((a, b) => b.robux - a.robux).slice(0, 15),
    topCompradores30: Object.values(bu).sort((a, b) => b.robux - a.robux).slice(0, 10),
    ultimasVendas: ult,
    catalogo: { itensAVenda: aVendaLista.length, maisNovos: aVendaLista.slice(0, 10).map((i) => ({ nome: i.name, preco: i.price, publicado: i.created })), semVenda30d: aVendaLista.filter((i) => !vendidos.has(i.name)).length },
    logsDoGrupo: auditoria.items.slice(0, 20).map((x) => ({ acao: x.titulo, detalhe: x.texto, por: x.ator.nome, quando: x.created })),
  };
}
async function perguntarIA(historico, pergunta, retrato, web) {
  const sistema = "Você é a assistente do painel do grupo Roblox \"Born to Dream\" (loja de UGC: cabelos e acessórios). " +
    "Responda em português do Brasil, de forma clara e direta (pode usar listas curtas). Valores são Robux (o painel mostra como R$). " +
    "Use os DADOS ATUAIS abaixo para qualquer pergunta sobre o grupo — eles são a verdade e foram lidos agora. " +
    "Para perguntas de fora do grupo, use seu conhecimento" + (web ? " e a pesquisa na internet" : "") + "; se algo depender de informação recente que você não tem, diga isso. " +
    "Nunca invente números do grupo. DADOS ATUAIS: " + JSON.stringify(retrato);
  const hist = (historico || []).slice(-12).map((m) => ({ role: m.role === "u" ? "user" : "assistant", content: String(m.text || "").slice(0, 1500) }));
  const msgs = [{ role: "system", content: sistema }, ...hist, { role: "user", content: String(pergunta).slice(0, 1500) }];
  // 1) OpenAI (com pesquisa na web quando a pergunta pede)
  if (OPENAI_API_KEY) {
    try {
      if (web) {
        const r = await fetch("https://api.openai.com/v1/responses", {
          method: "POST", signal: AbortSignal.timeout(25000),
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + OPENAI_API_KEY },
          body: JSON.stringify({ model: OPENAI_MODEL, input: msgs, tools: [{ type: "web_search_preview" }], max_output_tokens: 700 }),
        });
        const d = await readJson(r);
        const txt = d.output_text || (d.output || []).flatMap((o) => o.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("\n");
        if (r.ok && txt) return { texto: txt.trim(), fonte: "openai+web" };
      }
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", signal: AbortSignal.timeout(25000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + OPENAI_API_KEY },
        body: JSON.stringify({ model: OPENAI_MODEL, messages: msgs, max_tokens: 700, temperature: 0.4 }),
      });
      const d = await readJson(r);
      const txt = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
      if (txt) return { texto: txt.trim(), fonte: "openai" };
    } catch (e) { L.warn("IA openai falhou", { err: e && e.message }); }
  }
  // 2) Pollinations (gratuita; com POLLINATIONS_KEY fica sem limite e pesquisa na web)
  if (AI_PROVIDER !== "off") {
    for (const model of web && POLL_KEY ? ["searchgpt", "openai"] : ["openai"]) {
      try {
        const r = await fetch("https://text.pollinations.ai/openai", {
          method: "POST", signal: AbortSignal.timeout(25000),
          headers: { "Content-Type": "application/json", ...(POLL_KEY ? { Authorization: "Bearer " + POLL_KEY } : {}) },
          body: JSON.stringify({ model, messages: msgs, private: true }),
        });
        if (r.status === 402 || r.status === 429) return { ocupada: true };
        const d = await readJson(r);
        const txt = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
        if (r.ok && txt) return { texto: String(txt).trim(), fonte: "pollinations" + (model === "searchgpt" ? "+web" : "") };
      } catch (e) { L.warn("IA pollinations falhou", { err: e && e.message }); }
    }
  }
  return null;
}

// Conversa com a assistente (usa os números reais do grupo)
app.post("/api/chat", async (req, res) => {
  const raw = ((req.body || {}).message || "").toString();
  const cid = (req.body || {}).chatId;
  // toda resposta (IA ou regra pronta) fica salva na conversa desse usuário
  const jsonOrig = res.json.bind(res);
  res.json = (o) => { if (o && o.reply && raw.trim()) salvarChat(cid, raw, o.reply).catch(() => {}); return jsonOrig(o); };
  const q = raw.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const has = (...words) => words.some((w) => q.includes(w.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")));
  try {
    /* usa o arquivo de vendas em cache: antes cada mensagem do chat fazia 10
       chamadas novas ao Roblox e derrubava a fila com 429. */
    const got = await Promise.race([salesCached(), new Promise((r) => setTimeout(() => r({ txs: [] }), 15000))]);
    const txs = got.txs || [];
    const cutoff = spDateKey(new Date(Date.now() - 30 * 86400000));
    const m30 = txs.filter((t) => spDateKey(t.created) >= cutoff);
    const ga = {
      sales: m30.length,
      salesTotalRobux: m30.reduce((s, t) => s + getRobux(t), 0),
      transactions: txs.slice(0, 5).map((t) => { const a = getAsset(t); return { assetName: a.name, buyerName: (t.agent || {}).name, created: t.created, robux: getRobux(t) }; }),
    };
    ga.ticketMedio = ga.sales ? Math.round((ga.salesTotalRobux / ga.sales) * 100) / 100 : 0;
    const dayMap = {};
    m30.forEach((t) => { const k = spDateKey(t.created); dayMap[k] = (dayMap[k] || 0) + getRobux(t); });
    ga.byDay = Object.entries(dayMap).map(([date, robux]) => ({ date, weekday: spWeekdayShort(date), robux })).sort((a, b) => b.robux - a.robux);
    const rk = {};
    m30.forEach((t) => { const a = getAsset(t); const k = String(a.id) + a.name; rk[k] = rk[k] || { name: a.name, vendas: 0, robux: 0 }; rk[k].vendas++; rk[k].robux += getRobux(t); });
    ga.ranking = Object.values(rk).sort((a, b) => b.robux - a.robux);
    /* prazo curto em cada busca: se o Roblox estiver lento/limitando, a
       assistente responde com o que tiver (antes ficava "digitando" pra sempre) */
    const comPrazo = (p, ms, reserva) => Promise.race([p.catch(() => reserva), new Promise((r) => setTimeout(() => r(reserva), ms))]);
    const [gr, ba] = await Promise.all([
      comPrazo(cached("chatGrupo", 10 * 60 * 1000, async () => readJson(await fetch(`https://groups.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}`, { signal: AbortSignal.timeout(8000) }))), 8000, {}),
      comPrazo(cached("chatSaldo", 3 * 60 * 1000, async () => {
        const cur = await readJson(await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/currency`));
        const msum = await readJson(await economyFetch(`https://economy.roblox.com/v1/groups/${encodeURIComponent(GROUP_ID)}/revenue/summary/Month`));
        return { disponivel: Number(cur.robux) || 0, pendente: Number(msum.pendingRobux) || 0 };
      }), 8000, { disponivel: null, pendente: null }),
    ]);
    // pendente mais antigo (base do "cai amanhã")
    const pend = txs.filter((t) => t.isPending).sort((a, b) => new Date(a.created) - new Date(b.created));
    const oldestPend = pend[0] || null;
    const oldestRelease = oldestPend ? spDateKey(new Date(new Date(oldestPend.created).getTime() + 30 * 86400000)) : null;
    const todaySp = spDateKey(new Date());
    const todayTx = txs.filter((t) => spDateKey(t.created) === todaySp);
    const best = (ga.byDay || [])[0];
    const top = (ga.ranking || [])[0];
    const last = (ga.transactions || [])[0];
    if (!q.trim()) return res.json({ reply: "O que quer saber sobre o grupo?" });
    {
      let retrato = null;
      try { retrato = retratoGrupo(txs, gr, ba); } catch (e) { L.warn("retrato do grupo falhou", { err: e && e.message }); }
      const historico = validCid(cid) ? await lerChat(cid) : (Array.isArray(req.body.history) ? req.body.history : []);
      const ai = retrato ? await perguntarIA(historico, raw, retrato, precisaWeb(q)) : null;
      if (ai && ai.texto) return res.json({ reply: ai.texto.slice(0, 4000), ia: true, fonte: ai.fonte });
      if (ai && ai.ocupada) var iaOcupada = true; // segue nas respostas prontas abaixo
    }
    if (has("ultim") && has("venda")) {
      const t = (ga.transactions || [])[0];
      if (!t) return res.json({ reply: "Ainda não encontrei vendas recentes." });
      const dt = new Date(t.created).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      return res.json({ reply: `A última venda foi "${t.assetName}" para ${t.buyerName || "?"} às ${dt}, no valor de ${t.robux}.` });
    }
    if (has("saldo", "disponível", "disponivel", "quanto tem", "caixa")) {
      if (ba.disponivel == null) return res.json({ reply: "Não consegui ver o saldo agora. Tente de novo em instantes." });
      return res.json({ reply: `O grupo tem ${ba.disponivel} disponíveis e ${ba.pendente ?? "?"} pendentes.` });
    }
    if (has("pendente", "quando cai", "quando libera", "libera", "caira", "cairá", "receber", "liberação", "liberacao") || (has("cai", "cair") && has("robux", "venda", "dia", "quando"))) {
      if (!oldestPend) return res.json({ reply: "Não há vendas pendentes no momento." });
      const a = getAsset(oldestPend);
      const sameDay = pend.filter((t) => spDateKey(new Date(new Date(t.created).getTime() + 30 * 86400000)) === oldestRelease);
      const tot = sameDay.reduce((s, t) => s + getRobux(t), 0);
      return res.json({ reply: `A liberação mais próxima é ${oldestRelease}: ${tot} de ${sameDay.length} venda(s) (a mais antiga é "${a.name}"). No total há ${pend.length} vendas pendentes.` });
    }
    if (has("ontem")) {
      const y = new Date(); y.setDate(y.getDate() - 1);
      const yKey = spDateKey(y);
      const yl = txs.filter((t) => spDateKey(t.created) === yKey);
      const yt = yl.reduce((s, t) => s + getRobux(t), 0);
      return res.json({ reply: `Ontem (${yKey}) foram ${yl.length} vendas somando ${yt}.` });
    }
    if (has("quem mais comprou", "melhor cliente", "maior comprador", "top comprador")) {
      const buyers = {};
      m30.forEach((t) => { const n = (t.agent || {}).name || "?"; buyers[n] = buyers[n] || { name: n, id: (t.agent || {}).id, vendas: 0, robux: 0 }; buyers[n].vendas++; buyers[n].robux += getRobux(t); });
      const tb = Object.values(buyers).sort((a, b) => b.robux - a.robux)[0];
      return res.json({ reply: tb ? `Quem mais comprou nos últimos 30 dias foi ${tb.name} (${tb.vendas}x, ${tb.robux} no total).` : "Sem vendas nos últimos 30 dias." });
    }
    if (has("pior dia", "dia ruim", "dia fraco")) {
      const w = (ga.byDay || [])[0] ? [...ga.byDay].sort((x, y) => x.robux - y.robux)[0] : null;
      return res.json({ reply: w ? `O pior dia dos últimos 30 dias foi ${w.date} (${w.weekday}) com ${w.robux}.` : "Ainda sem dados suficientes." });
    }
    if (has("menos vendido", "vende menos", "pior item", "pior produto")) {
      const w = [...(ga.ranking || [])].sort((a, b) => a.robux - b.robux)[0];
      return res.json({ reply: w ? `O item mais fraco dos últimos 30 dias é "${w.name}" (${w.vendas}x, ${w.robux}).` : "Sem vendas nos últimos 30 dias." });
    }
    if (has("essa semana", "esta semana", "7 dias", "ultimos 7")) {
      return res.json({ reply: `Nos últimos 7 dias: use o filtro "7 dias" na Dashboard. Nos últimos 30 dias foram ${ga.sales} vendas somando ${ga.salesTotalRobux}.` });
    }
    if (has("ajuda", "help", "o que voce sabe", "o que você sabe", "comandos")) {
      return res.json({ reply: "Sei responder: última venda, vendas de hoje/ontem, melhor e pior dia, top e pior produto, quem mais comprou, saldo e pendentes, quando libera, membros, dono e resumo geral." });
    }
    if (has("resumo", "como está", "como esta", "situação", "situacao", "geral")) {
      return res.json({ reply: `Resumo: ${gr.name || "grupo"} com ${gr.memberCount ?? "?"} membros. 30 dias: ${ga.sales} vendas, ${ga.salesTotalRobux} no total, ticket ${ga.ticketMedio}. Saldo: ${ba.disponivel ?? "?"} disponíveis e ${ba.pendente ?? "?"} pendentes. Top item: ${top ? `"${top.name}" (${top.vendas} vendas)` : "—"}.` });
    }
    if (has("membro", "quantos", "tamanho")) {
      return res.json({ reply: `O grupo ${gr.name || ""} tem ${gr.memberCount ?? "?"} membros. O dono é ${gr.owner ? gr.owner.displayName + " (@" + gr.owner.username + ")" : "desconhecido"}.` });
    }
    if (has("dono", "owner", "criador")) {
      return res.json({ reply: gr.owner ? `O dono é ${gr.owner.displayName} (@${gr.owner.username}).` : "Não consegui ver o dono agora." });
    }
    if (has("produto", "item", "mais vendido", "top")) {
      if (!top) return res.json({ reply: "Sem vendas nos últimos 30 dias." });
      return res.json({ reply: `O item mais vendido dos últimos 30 dias é "${top.name}" com ${top.vendas} vendas e ${top.robux} no total.` });
    }
    if (has("ticket", "médio", "medio", "preço", "preco")) {
      return res.json({ reply: `Ticket médio dos últimos 30 dias: ${ga.ticketMedio ?? "?"} por venda, em ${ga.sales ?? "?"} vendas.` });
    }
    if ((has("que dia") || has("qual a data") || has("data de hoje")) && !has("cai", "cair", "libera", "pendente")) {
      return res.json({ reply: `Hoje é ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" })}.` });
    }
    if (has("hoje", "dia de hoje") && !has("horario") && !has("horário") && !has("hora")) {
      return res.json({ reply: `Hoje já foram ${todayTx.reduce((s, t) => s + getRobux(t), 0)} em ${todayTx.length} vendas.` });
    }
    if (has("melhor", "dia bom", "quando")) {
      return res.json({ reply: best ? `O melhor dia dos últimos 30 dias foi ${best.date} (${best.weekday}) com ${best.robux}.` : "Ainda sem dados suficientes." });
    }
    if (has("caiu", "queda", "pior", "deca", "erro", "ruim", "piora")) {
      return res.json({ reply: "Abra a aba Assistente: ela compara as metades do período e aponta queda em %, dia zerado e concentração num item só. Quedas costumam vir de item fora do ar, preço alterado ou falta de divulgação no melhor horário." });
    }
    if (has("hora", "horario", "horário")) {
      if (has("ultim")) {
        if (!last) return res.json({ reply: "Ainda não encontrei vendas recentes." });
        const dt = new Date(last.created).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
        return res.json({ reply: `A última venda foi às ${dt}: "${last.assetName}" para ${last.buyerName || "?"} (${last.robux}).` });
      }
      const hours = Array.from({ length: 24 }, () => 0);
      todayTx.forEach((t) => {
        try {
          const h = parseInt(new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false }).format(new Date(t.created)), 10) || 0;
          hours[h % 24] += getRobux(t);
        } catch {}
      });
      const tot = hours.reduce((s, v) => s + v, 0);
      if (!tot) return res.json({ reply: "Sem vendas hoje ainda." });
      const bh = hours.indexOf(Math.max(...hours));
      return res.json({ reply: `O melhor horário de hoje foi ${String(bh).padStart(2, "0")}h com ${hours[bh]}.` });
    }
    if (has("o que vendeu hoje", "vendeu hoje")) {
      const items = {};
      todayTx.forEach((t) => { const a = getAsset(t); items[a.name] = (items[a.name] || 0) + 1; });
      const top3 = Object.entries(items).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, c]) => `${n} (${c}x)`).join(", ");
      return res.json({ reply: todayTx.length ? `Hoje: ${todayTx.length} vendas — ${top3}.` : "Nenhuma venda hoje ainda." });
    }
    if (has("projecao", "previsao", "fim do mes", "fechar o mes")) {
      const nowSp = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
      const day = nowSp.getDate(), dim = new Date(nowSp.getFullYear(), nowSp.getMonth() + 1, 0).getDate();
      const pace = ga.salesTotalRobux / Math.max(day, 1) * dim;
      return res.json({ reply: `No ritmo atual (${ga.salesTotalRobux} em ${day} dias), o mês fecharia com cerca de ${Math.round(pace)}.` });
    }
    if (has("comparar", "comparado", "diferenca", "evolucao")) {
      const days = ga.byDay || [];
      const h = Math.floor(days.length / 2);
      const s1 = days.slice(0, h).reduce((s, d) => s + d.robux, 0), s2 = days.slice(h).reduce((s, d) => s + d.robux, 0);
      return res.json({ reply: `Primeira metade: ${s1}. Segunda metade: ${s2} (${s2 >= s1 ? "+" : ""}${s2 - s1}).` });
    }
    if (has("top 3", "3 mais")) {
      const t3 = (ga.ranking || []).slice(0, 3).map((p, i) => `${i + 1}. ${p.name} (${p.vendas}x)`);
      return res.json({ reply: t3.length ? "Top 3: " + t3.join(" • ") : "Sem vendas no período." });
    }
    if (has("quantos itens", "quantos produtos")) {
      return res.json({ reply: `${(ga.ranking || []).length} itens diferentes vendidos nos últimos 30 dias.` });
    }
    if (has("venda", "vendeu", "total", "fatur")) {
      return res.json({ reply: `Últimos 30 dias: ${ga.sales ?? "?"} vendas somando ${ga.salesTotalRobux ?? "?"}.` });
    }
    if (has("oi", "ola", "olá", "bom dia", "boa", "e ai", "e aí")) {
      return res.json({ reply: "Olá! Pergunte sobre saldo, membros, dono, produtos, ticket médio, melhor dia ou vendas de hoje." });
    }
    if (typeof iaOcupada !== "undefined" && iaOcupada) return res.json({ reply: "A IA gratuita está ocupada (limite de 1 resposta a cada ~45 s). Tente de novo em 1 minuto — ou coloque uma POLLINATIONS_KEY/OPENAI_API_KEY no Render para responder sem limite." });
    return res.json({ reply: "Posso responder sobre: última venda, hoje/ontem, melhor e pior dia, top 3, quem mais comprou, saldo, pendentes, quando libera, projeção do mês, membros, dono e resumo. O que quer saber?" });
  } catch { return res.json({ reply: "Tive um problema ao buscar os números. Tente de novo em instantes." }); }
});

/* 404 de API antes do catch-all (evita HTML com 200 em rota inexistente) */
app.use("/api", (req, res) => {
  res.status(404).json({ error: "Rota não encontrada: " + req.path });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  L.info(`dashboard no ar em http://localhost:${PORT}`, { grupo: GROUP_ID, store: store.status() });
  store.syncFromKV(["goals", "snapshot", "events", "pending", "analytics:d1", "analytics:d7", "analytics:d30"]).then((n) => {
    if (n) L.info("espelho KV sincronizado", { chaves: n });
  }).catch(() => {});
  // bot do Discord (comandos + avisos de venda + IP de acesso)
  const tok = !!process.env.DISCORD_TOKEN, ch = !!process.env.DISCORD_CHANNEL_ID;
  if (tok && ch) {
    L.info("bot do Discord: iniciando", { guild: process.env.DISCORD_GUILD_ID ? "sim" : "nao (comandos globais)" });
    try {
      require("./discord-bot")({
        port: PORT,
        token: process.env.DISCORD_TOKEN,
        channelId: process.env.DISCORD_CHANNEL_ID,
        // canal separado para os logs do grupo (opcional; sem ele vai no canal principal)
        logsChannelId: process.env.DISCORD_LOGS_CHANNEL_ID || "",
        guildId: process.env.DISCORD_GUILD_ID || "",
        panelPass: PANEL_PASS,
      });
    } catch (e) { L.error("bot do Discord falhou ao iniciar", { err: e.message }); }
  } else {
    L.warn("bot do Discord desligado", { temToken: tok, temCanal: ch });
  }
  // UMA busca grande no boot alimenta analytics + pendente + produto.
  // antes eram 3 buscas separadas (40+ requisições seguidas) e cavava 429 no Roblox.
  if (COOKIE_RAW) {
    const boot = async () => {
      const t0 = Date.now();
      const got = await salesCached();
      if (got.error) { L.warn("aquecendo: Roblox recusou", { status: got.error.status }); return; }
      const n = got.txs.length;
      try { await refreshPending(); L.info("pendentes calculados no boot", { ms: Date.now() - t0 }); }
      catch (e) { L.warn("pendentes no boot falharam", { err: e.message }); }
      L.info("cache aquecido", { vendas: n, ms: Date.now() - t0 });
      // reaquecer depois que o Roblox respira (5 min = TTL do cache)
      setInterval(async () => {
        try {
          const g = await salesCached();
          if (!g.error) await refreshPending();
        } catch {}
      }, 5 * 60 * 1000);
    };
    setTimeout(boot, 2500);
  }
  // catálogo de itens do grupo: lê no boot e a cada 10 min (item novo entra sozinho)
  setTimeout(async () => {
    // com Upstash ligado, a lista sobrevive ao deploy: itens publicados com o site fora do ar são anunciados
    if (!catalogo.items.length) {
      try { const s = await store.read("catalog", null); if (s && Array.isArray(s.items)) { catalogo.items = s.items; catalogo.at = s.at || 0; } } catch {}
    }
    refreshCatalog().catch(() => {});
  }, 5000);
  setInterval(() => refreshCatalog().catch(() => {}), 10 * 60 * 1000);
  // logs do grupo (saques, cargos, pedidos...) a cada 2 min
  setTimeout(() => refreshAudit().catch(() => {}), 20000);
  setInterval(() => refreshAudit().catch(() => {}), 2 * 60 * 1000);
  // avisos de venda no WhatsApp (CallMeBot)
  if (WA_PHONE.length && WA_APIKEY.length && COOKIE_RAW) {
    L.info(`WhatsApp: ok (${WA_PHONE.length} número(s))`);
    setTimeout(waPoll, 60000);
    setInterval(waPoll, 60 * 1000); // 1 minuto: pega a venda rapido sem martelar
    setInterval(waResumo, 60 * 60 * 1000); // 1 resumo por hora
    waAgendarRelatorio();
    // reiniciou entre 00h e 01h e o de ontem não saiu? manda agora
    const hSP = Number(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false })) % 24;
    if (hSP < 1) setTimeout(() => waMandarRelatorio(spDateKey(Date.now() - 86400000)).catch(() => {}), 90000);
  } else {
    console.log("WhatsApp: desligado (WA_PHONE/WA_APIKEY)");
  }
});
