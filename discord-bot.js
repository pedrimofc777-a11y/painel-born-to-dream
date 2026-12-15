// Bot do Discord: comandos + aviso de venda + aviso de IP de acesso.
// Roda no mesmo processo do painel.
const fs = require("fs");
const path = require("path");
const { Client, GatewayIntentBits, REST, Routes, EmbedBuilder, Events, AttachmentBuilder } = require("discord.js");
let card = null;
try { card = require("./lib/card"); } catch { card = null; }

/** coloca o cartão-gráfico (PNG) no embed. Se a imagem não puder ser gerada,
    o embed sai com o texto de reserva — o comando nunca fica sem resposta. */
function comGrafico(e, spec, textoReserva) {
  let png = null;
  try { png = card ? card.renderCard(spec) : null; } catch { png = null; }
  if (png) {
    // nome único por imagem: o Discord nunca mostra uma versão antiga em cache
    const nome = `grafico-${Date.now()}.png`;
    e.setImage("attachment://" + nome).setTimestamp(new Date());
    return { embeds: [e], files: [new AttachmentBuilder(png, { name: nome })] };
  }
  if (textoReserva) e.setDescription(((e.data && e.data.description ? e.data.description + "\n\n" : "") + textoReserva).slice(0, 3900));
  return { embeds: [e] };
}
/* cartão das liberações de Robux pendentes (por data) */
function cartaoPendente(p) {
  const fut = (p.porData || p.upcoming || []).filter((u) => u.futuro !== false).slice(0, 14);
  const b = (k) => `${String(k).slice(8, 10)}/${String(k).slice(5, 7)}`;
  const total = p.pendingRobux ?? p.totalPending ?? 0;
  return {
    title: "Robux a cair", subtitle: "pendentes por data de liberação",
    big: Math.round(Number(total || 0)).toLocaleString("pt-BR") + " Robux", bigLabel: "total que ainda vai cair na conta",
    stats: [["Próximo", p.proximo ? b(p.proximo.date) : "—", "dia da próxima liberação"], ["Valor", p.proximo ? Math.round(Number(p.proximo.robux || 0)).toLocaleString("pt-BR") + " Robux" : "—", "quanto cai nesse dia"], ["Em", p.proximo && p.proximo.emDias != null ? p.proximo.emDias + " dias" : "—", "quanto falta"]],
    chart: { type: "bars", labels: fut.map((u) => b(u.date)), values: fut.map((u) => u.robux), highlight: 0 }, tag: "pendentes",
  };
}
const corta2 = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const barrasTexto = (lista, rot, val, fmt, n = 14) => {
  const max = Math.max(...lista.map(val), 1);
  return lista.map((x) => `\`${rot(x)}\` ${val(x) ? "▓".repeat(Math.max(1, Math.round((val(x) / max) * n))) : "·"} ${fmt(x)}`).join("\n");
};

const DATA = path.join(__dirname, "data");
const STATE = path.join(DATA, "bot.json");
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } };
const save = (s) => { try { fs.writeFileSync(STATE, JSON.stringify(s)); } catch {} };

const SP = "America/Sao_Paulo";

const COMMANDS = [
  { name: "hoje", description: "Vendas de hoje" },
  { name: "ultima", description: "Última venda registrada" },
  { name: "vendas", description: "Resumo de vendas de um período", options: [{ name: "dias", description: "Dias (1-90)", type: 4, required: false, min_value: 1, max_value: 90 }] },
  { name: "saldo", description: "Saldo disponível e pendente" },
  { name: "pendentes", description: "Próximas liberações de robux" },
  { name: "previsao", description: "Previsão de robux a cair" },
  { name: "ranking", description: "Top produtos do período" },
  { name: "compradores", description: "Quem mais comprou" },
  { name: "ticket", description: "Ticket médio" },
  { name: "meta", description: "Progresso das metas do painel" },
  { name: "evolucao", description: "Vendas dia a dia (gráfico)" },
  { name: "horario", description: "Melhores horários de venda" },
  { name: "resumo", description: "Resumo geral do grupo" },
  { name: "status", description: "Saúde dos dados do painel" },
  { name: "relatorio", description: "Relatório completo de um dia", options: [{ name: "data", description: "Data no formato AAAA-MM-DD", type: 3, required: false }] },
  { name: "membros", description: "Membros e dono do grupo" },
  { name: "produto", description: "Detalhe de qualquer item do grupo", options: [{ name: "nome", description: "Digite para buscar (todos os itens publicados)", type: 3, required: true, autocomplete: true }] },
  { name: "itens", description: "Lista dos itens publicados pelo grupo (mais novos primeiro)", options: [{ name: "busca", description: "Filtrar pelo nome", type: 3, required: false }] },
  { name: "semana", description: "Esta semana x semana passada" },
  { name: "comparar", description: "Últimos N dias x os N dias anteriores", options: [{ name: "dias", description: "Dias (1-45)", type: 4, required: false, min_value: 1, max_value: 45 }] },
  { name: "cliente", description: "Histórico de compras de um comprador", options: [{ name: "usuario", description: "Nome do usuário no Roblox ou ID", type: 3, required: true }] },
  { name: "semvenda", description: "Itens publicados sem nenhuma venda em 30 dias" },
  { name: "recorde", description: "Melhor dia e melhor horário dos últimos 90 dias" },
  { name: "projecao", description: "Previsão de fechamento do mês" },
  { name: "perfil", description: "Perfil de um usuário do Roblox", options: [{ name: "usuario", description: "Nome ou ID", type: 3, required: true }] },
  { name: "natal", description: "Contagem para o Natal e vendas de dezembro 🎄" },
  { name: "logs", description: "Últimas ações no grupo: saques, cargos, pedidos, itens…", options: [{ name: "tipo", description: "Filtrar por tipo", type: 3, required: false, choices: [
    { name: "💰 Dinheiro (saques/gastos)", value: "dinheiro" }, { name: "🎖️ Cargos", value: "cargos" }, { name: "👥 Membros", value: "membros" },
    { name: "📦 Itens", value: "itens" }, { name: "🏠 Grupo", value: "grupo" }, { name: "📝 Outros", value: "outros" }] }] },
  // só quem pode "Gerenciar servidor" vê (32 = ManageGuild); a resposta só a pessoa vê
  { name: "zap", description: "Testa o aviso no WhatsApp e mostra o que está acontecendo (só admins)", default_member_permissions: "32" },
  { name: "ips", description: "IPs distintos que acessaram o painel (só admins)", default_member_permissions: "32" },
  { name: "ajuda", description: "Lista de comandos" },
];

/* ═══════════ visual: todo comando sai num embed padronizado ═══════════ */
const C = { vendas: 0xff7a00, acesso: 0x3ba55d, info: 0x5865f2, alerta: 0xf1c40f, erro: 0xe74c3c, meta: 0x9b59b6 };
const fmtN = (n) => Number(n || 0).toLocaleString("pt-BR");
// valores do grupo são Robux: inteiro + "Robux" (sem "R$" e sem centavos)
const fmtR = (n) => fmtN(Math.round(Number(n || 0))) + " Robux";
const horaSP = (d) => new Date(d == null ? Date.now() : d).toLocaleTimeString("pt-BR", { timeZone: SP, hour: "2-digit", minute: "2-digit" });
const emb = (cor, titulo, desc) => {
  const e = new EmbedBuilder().setColor(cor).setTitle(titulo).setFooter({ text: "Born to Dream • " + horaSP() });
  if (desc) e.setDescription(String(desc).slice(0, 3900));
  return e;
};
const sincronizando = () => emb(C.alerta, "⏳  Sincronizando…", "O Roblox ainda está entregando os dados.\nTente de novo em **30 segundos**.");
const falha = () => emb(C.erro, "😵  Não consegui buscar", "O Roblox limitou a consulta. Tente de novo em **1 minuto**.");
function barra(p, n = 10) {
  const f = Math.max(0, Math.min(n, Math.round((Number(p) || 0) * n)));
  return "▰".repeat(f) + "▱".repeat(n - f);
}
const seta = (v) => (v > 0 ? "🔺" : v < 0 ? "🔻" : "➖");
function diaSP(ts) {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: SP, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts)); }
  catch { return new Date(ts).toISOString().slice(0, 10); }
}
function horaSPnum(ts) {
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: SP, hour: "numeric", hour12: false }).formatToParts(new Date(ts));
    return parseInt((p.find((x) => x.type === "hour") || {}).value || "0", 10) || 0;
  } catch { return 0; }
}
const brl = (key) => `${String(key).slice(8, 10)}/${String(key).slice(5, 7)}`;

/* foto do item. O Roblox às vezes responde "Pending" (ainda gerando) ou 429
   (limite) e a foto vinha vazia: agora tenta até 4x com espera e guarda as
   fotos que já achou (a mesma foto não é pedida de novo). */
const thumbCache = new Map();
async function thumb(assetId) {
  if (!assetId) return null;
  const id = String(assetId);
  if (thumbCache.has(id)) return thumbCache.get(id);
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch("https://thumbnails.roblox.com/v1/assets?assetIds=" + encodeURIComponent(id) + "&size=420x420&format=Png&isCircular=false", { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const d = await r.json();
        const x = d.data && d.data[0];
        if (x && x.imageUrl && x.state === "Completed") {
          thumbCache.set(id, x.imageUrl);
          if (thumbCache.size > 500) thumbCache.delete(thumbCache.keys().next().value);
          return x.imageUrl;
        }
        if (x && x.state === "Blocked") return null; // moderada: não adianta insistir
      }
    } catch {}
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  return null;
}

const natalAgora = () => { const md = diaSP(Date.now()).slice(5); return md >= "12-01" || md <= "01-06"; };
function saleEmbed(t, todayCount, img, titulo, todayRobux, incompleto) {
  const natal = natalAgora();
  const cor = natal ? 0x1f9d55 : C.vendas;
  const ts = Math.floor(new Date(t.created).getTime() / 1000);
  const itemLink = t.assetId ? "https://www.roblox.com/catalog/" + t.assetId + "/x" : null;
  const nome = String(t.assetName || "Item").slice(0, 80);
  const comprador = t.buyerId ? "[" + (t.buyerName || "?") + "](https://www.roblox.com/users/" + t.buyerId + "/profile)" : (t.buyerName || "?");
  const e = new EmbedBuilder()
    .setColor(cor)
    .setAuthor({ name: (titulo ? titulo.replace(/^\S+\s+/, "") : "NOVA VENDA") + (natal ? "  🎄" : "  ✨") })
    .setTitle((titulo ? titulo.split(/\s+/)[0] : "💸") + "  " + nome)
    .setTimestamp(new Date(t.created))
    .setFooter({ text: "Born to Dream" + (natal ? " • Boas festas! 🎁" : " • obrigado pela venda!") });
  if (itemLink) e.setURL(itemLink);
  // <t:...> o Discord mostra no fuso de QUEM está lendo — não fica mais "12:36" pra quem está em outro fuso
  e.setDescription(
    `## 💎 ${fmtR(t.robux)}\n` +
    `👤 **Comprador:** ${comprador}\n` +
    `🕒 **Quando:** <t:${ts}:t> • <t:${ts}:R>`
  );
  if (todayCount != null) {
    e.addFields(
      // "+" = o painel ainda está lendo o começo do dia (o número é um mínimo)
      { name: "📊 Vendas hoje", value: "**" + fmtN(todayCount) + (incompleto ? "+" : "") + "**", inline: true },
      { name: "💰 Total hoje", value: todayRobux != null ? "**" + fmtR(todayRobux) + (incompleto ? "+" : "") + "**" : "—", inline: true },
      { name: "🎯 Ticket médio", value: todayRobux != null && todayCount ? fmtR(todayRobux / todayCount) : "—", inline: true }
    );
  }
  if (img) e.setThumbnail(img);
  return e;
}

/* log do grupo (saque, cargo, pedido...) — cores por categoria */
const COR_LOG = { dinheiro: 0x2ecc71, cargos: 0x9b59b6, membros: 0x3498db, itens: 0xff7a00, grupo: 0xf1c40f, outros: 0x95a5a6 };
const NOME_CAT = { dinheiro: "💰 Dinheiro", cargos: "🎖️ Cargos", membros: "👥 Membros", itens: "📦 Itens", grupo: "🏠 Grupo", outros: "📝 Outros" };
function auditEmbed(x) {
  const ts = Math.floor(new Date(x.created).getTime() / 1000);
  const ator = x.ator && x.ator.id ? `[${x.ator.nome}](https://www.roblox.com/users/${x.ator.id}/profile)` : ((x.ator && x.ator.nome) || "?");
  const e = new EmbedBuilder()
    .setColor(COR_LOG[x.cat] || COR_LOG.outros)
    .setAuthor({ name: "📜 LOG DO GRUPO • " + (NOME_CAT[x.cat] || "Outros") })
    .setTitle(x.emoji + "  " + x.titulo)
    .setDescription((x.texto ? "**" + String(x.texto).slice(0, 900) + "**\n\n" : "") + `👤 **Por:** ${ator}${x.ator && x.ator.cargo ? " (" + x.ator.cargo + ")" : ""}\n🕒 **Quando:** <t:${ts}:f> • <t:${ts}:R>`)
    .setTimestamp(new Date(x.created))
    .setFooter({ text: "Born to Dream • registro de auditoria" });
  if (x.assetId) e.setURL("https://www.roblox.com/catalog/" + x.assetId + "/x");
  return e;
}

/* localização estimada do IP (o servidor já devolve `geo` pronto) */
function ondeTexto(g) {
  if (!g) return "localização indisponível";
  const local = g.city && g.region && g.city !== g.region ? g.city + ", " + g.region : (g.city || g.region);
  if (!local) return "localização indisponível";
  const fora = g.cc && g.cc !== "BR" && g.country ? " • " + g.country : "";
  return "Aproximadamente " + local + fora;
}

/* relatório do dia — usado no /relatorio e no aviso automático das 00h */
function relatorioEmbed(d) {
  const e = emb(C.vendas, "📊  RELATÓRIO DIÁRIO — " + brl(d.date));
  e.setDescription(
    `**${fmtN(d.sales)} vendas** • **${fmtR(d.robux)}** • ticket **${fmtR(d.ticket)}**\n` +
    `**${fmtN(d.compradores)}** comprador(es) • **${fmtN(d.distintos)}** item(ns) distintos`
  );
  const dv = (d.sales || 0) - (d.prevSales || 0);
  const dr = (d.robux || 0) - (d.prevRobux || 0);
  e.addFields(
    { name: "Dia anterior (" + brl(d.prevDate) + ")", value: `${fmtN(d.prevSales)} vendas • ${fmtR(d.prevRobux)}\n${seta(dv)} ${dv >= 0 ? "+" : ""}${fmtN(dv)} vendas\n${seta(dr)} ${dr >= 0 ? "+" : ""}${fmtR(dr)}`, inline: true },
    { name: "🕐 Melhor horário", value: d.melhorHora >= 0 ? String(d.melhorHora).padStart(2, "0") + "h" : "—", inline: true }
  );
  if (d.top && d.top.length) {
    e.addFields({
      name: "🏆  Top do dia",
      value: d.top.slice(0, 3).map((t, i) => `${i + 1}. **${t.name}** — ${fmtN(t.vendas)}x (${fmtR(t.robux)})`).join("\n").slice(0, 1000),
    });
  }
  if (d.parcial) e.addFields({ name: "⚠️  Aviso", value: "Leitura parcial (Roblox limitando) — pode faltar vendas do fim do dia.", inline: false });
  return e;
}

module.exports = function startBot(opts) {
  const port = opts.port;
  const token = opts.token;
  const channelId = opts.channelId;
  const guildId = opts.guildId;

  const say = (m) => console.log("[discord-bot] " + m);
  // o bot fala com a API local como qualquer cliente: manda o Bearer (PANEL_PASS).
  // o timeout evita o comando ficar preso em "pensando..." se o Roblox demorar.
  const apiPost = async (p, timeout = 60000) => {
    const r = await fetch("http://127.0.0.1:" + port + p, {
      method: "POST",
      headers: { "x-bot": "1", "content-type": "application/json", authorization: "Bearer " + (opts.panelPass || process.env.PANEL_PASS || "") },
      body: "{}", signal: AbortSignal.timeout(timeout),
    });
    return r.json();
  };
  const api1 = async (p, timeout) => {
    const r = await fetch("http://127.0.0.1:" + port + p, {
      headers: { "x-bot": "1", authorization: "Bearer " + (opts.panelPass || process.env.PANEL_PASS || "") },
      signal: AbortSignal.timeout(timeout),
    });
    return r.json();
  };
  /* dados SEMPRE atualizados: se o servidor devolveu a cópia guardada
     ("stale") enquanto busca a nova no Roblox, espera a leitura nova
     (até ~45 s) antes de montar a resposta/imagem. */
  const api = async (p, timeout = 30000) => {
    let d = await api1(p, timeout);
    let bom = d && !d.error ? d : null; // melhor resposta válida até agora
    const fim = Date.now() + 45000;
    while (d && (d.stale || d.error) && !d.partial && Date.now() < fim) {
      // respeita o limite de pedidos do servidor (retryAfter vem em segundos)
      const espera = d.error && d.retryAfter ? Math.min(15, Number(d.retryAfter) || 5) * 1000 : 5000;
      await new Promise((r) => setTimeout(r, espera));
      try { d = await api1(p, timeout); } catch { break; }
      if (d && !d.error) bom = d;
    }
    return d && !d.error ? d : bom || d;
  };

  let client = null;
  let tentativas = 0;
  let pollTimer = null;
  let watchdog = null;
  let repTimer = null;

  /* Client NOVO por tentativa: reutilizar um Client destruído
     faz o Discord identificar 2x e derrubar a sessão. */
  function novoClient() {
    const c = new Client({ intents: [GatewayIntentBits.Guilds] });

    c.once(Events.ClientReady, async () => {
      tentativas = 0; // conectou: zera o contador (senão o 1º reconnect já "desiste")
      if (watchdog) { clearTimeout(watchdog); watchdog = null; }
      say("logado como " + c.user.tag + " - " + c.guilds.cache.size + " servidor(es)");
      try {
        const rest = new REST({ version: "10" }).setToken(token);
        if (guildId) {
          await rest.put(Routes.applicationGuildCommands(c.user.id, guildId), { body: COMMANDS });
          say("comandos registrados no servidor (instantaneo)");
        } else {
          await rest.put(Routes.applicationCommands(c.user.id), { body: COMMANDS });
          say("comandos globais (demoram ate 1h)");
        }
      } catch (e) { say("comandos: " + e.message); }
      say("vigia de vendas ligado (1 min)");
      if (pollTimer) clearInterval(pollTimer);
      setTimeout(poll, 30000);
      pollTimer = setInterval(poll, 60000);
      // relatório automático do dia às 00h (São Paulo)
      agendarRelatorio();
      try {
        const st = load();
        const ontem = diaSP(Date.now() - 86400000);
        if (horaSPnum(Date.now()) < 1 && st.repDia !== ontem) {
          say("recuperando relatorio das 00h de " + ontem);
          setTimeout(() => mandarRelatorioDiario(ontem).catch(() => {}), 8000);
        }
      } catch {}
    });

    c.on(Events.Error, (e) => say("ERRO: " + e.message));
    c.on(Events.Warn, (e) => say("aviso: " + e.message));
    c.on(Events.ShardError, (e) => say("shard: " + e.message));
    c.on(Events.ShardDisconnect, (_e, code) => {
      const motivo = code === 4004 ? " (TOKEN INVALIDO)" : code === 4010 ? " (SHARD INVALIDO)" : code === 4014 ? " (INTENT NAO PERMITIDA)" : "";
      say("desconectou codigo " + code + motivo);
    });
    c.on(Events.ShardReconnecting, () => say("reconectando..."));
    c.on(Events.ShardResume, () => say("sessao retomada"));
    c.on(Events.Invalidated, () => say("sessao invalidada - token revogado, gere outro"));
    c.on(Events.InteractionCreate, (it) => tratarInteracao(it));
    return c;
  }

  /* Reconexão robusta:
     - NUNCA desiste (o bot reconecta sozinho pra sempre, com backoff).
     - O watchdog só dispara uma nova tentativa se ainda NÃO estiver pronto;
       ao conectar (ClientReady) ele é cancelado, então um READY lento não
       derruba mais um client que estava funcionando. */
  function entrar() {
    tentativas++;
    if (client) { try { client.destroy(); } catch {} }
    client = novoClient();
    say("tentativa " + tentativas + " - conectando...");
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (client && client.isReady && client.isReady()) return; // já logou; watchdog vira no-op
      const espera = Math.min(15000 + tentativas * 5000, 60000); // backoff suave
      say("ainda nao conectou em 20s - nova tentativa em " + Math.round(espera / 1000) + "s");
      // derruba o client travado agora e espera o backoff (antes tentava na hora, sem esperar)
      try { client.destroy(); } catch {}
      client = null;
      setTimeout(entrar, espera);
    }, 20000);
    if (watchdog.unref) watchdog.unref();
    const este = client;
    client.login(token).then(
      () => say("token aceito, aguardando READY..."),
      (e) => {
        if (client !== este) return; // client já foi trocado pelo watchdog: não agenda 2ª tentativa
        if (watchdog) { clearTimeout(watchdog); watchdog = null; }
        say("LOGIN FALHOU: " + e.message + " - nova em 30s");
        setTimeout(entrar, 30000);
      }
    );
  }

  async function notifyAccess(info) {
    if (!channelId || !client) return;
    try {
      const ch = await client.channels.fetch(channelId).catch(() => null);
      if (!ch || !ch.isTextBased()) return;
      const em = emb(C.acesso, "🔐  ACESSO AO PAINEL")
        .setTimestamp(new Date())
        .addFields(
          { name: "IP", value: "`" + info.ip + "`", inline: true },
          { name: "Onde (estimado)", value: ondeTexto(info.geo), inline: true },
          { name: "Quando", value: info.when, inline: true },
          { name: "Página", value: "`" + info.page + "`", inline: true },
          { name: "Dispositivo", value: (info.ua || "?").slice(0, 300) }
        );
      await ch.send({ embeds: [em] });
    } catch {}
  }
  global.__btdNotifyAccess = notifyAccess;

  /* item novo publicado no grupo (o servidor relê o catálogo a cada 10 min) */
  async function notifyNewItem(i) {
    if (!channelId || !client || !client.isReady()) return;
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased()) return;
    const e = emb(C.meta, "🆕  ITEM NOVO PUBLICADO")
      .setURL("https://www.roblox.com/catalog/" + i.id + "/x")
      .setDescription("**" + i.name + "**")
      .addFields(
        { name: "Preço", value: i.price != null ? fmtR(i.price) : "—", inline: true },
        { name: "Tipo", value: i.type || "—", inline: true },
        { name: "Publicado", value: i.created ? horaSP(new Date(i.created)) + " (SP)" : "—", inline: true }
      );
    const img = await thumb(i.id);
    if (img) e.setThumbnail(img);
    await ch.send({ embeds: [e] });
  }
  global.__btdNotifyNewItem = notifyNewItem;

  /* log novo do grupo — vai no DISCORD_LOGS_CHANNEL_ID (ou no canal principal) */
  async function notifyAudit(x) {
    const alvo = opts.logsChannelId || channelId;
    if (!alvo || !client || !client.isReady()) return;
    const ch = await client.channels.fetch(alvo).catch(() => null);
    if (!ch || !ch.isTextBased()) return;
    await ch.send({ embeds: [auditEmbed(x)] });
  }
  global.__btdNotifyAudit = notifyAudit;

  let pollRodando = false;
  async function poll() {
    if (pollRodando) return; // uma leitura por vez: duas ao mesmo tempo avisavam a mesma venda 2x
    pollRodando = true;
    try {
      if (!channelId || !client || !client.isReady()) return;
      const ch = await client.channels.fetch(channelId).catch(() => null);
      if (!ch || !ch.isTextBased()) return;
      const a = await api1("/api/analytics?days=1", 30000); // aviso de venda: sem esperar
      if (!a || !a.transactions || !a.transactions.length) return;
      const st = load();
      // lista de ids ja vistos (migra do formato antigo "last")
      let seen = Array.isArray(st.seen) ? st.seen.map(String) : [];
      if (!seen.length && st.last) seen = [String(st.last)];
      /* o Roblox devolve id 0 em TODAS as transações de grupo: a lista antiga
         ficava ["0","0",...] e travava o aviso pra SEMPRE. Se for esse caso, zera. */
      if (seen.length && seen.every((s) => s === "0" || s === "null" || s === "undefined")) seen = [];
      const seenSet = new Set(seen);
      const isFirst = seenSet.size === 0;
      const now = Date.now();
      // na primeira leitura apos deploy, avisa vendas dos ultimos 15 min
      // (pega vendas que aconteceram durante o deploy); depois, avisa
      // tudo que ainda nao foi visto e tenha ate 3h (evita spam antigo)
      const maxAge = isFirst ? 15 * 60 * 1000 : 3 * 3600 * 1000;
      const fresh = a.transactions
        .filter((t) => !seenSet.has(String(t.id)))
        .filter((t) => {
          const ts = new Date(t.created).getTime();
          return !isNaN(ts) && now - ts >= 0 && now - ts < maxAge;
        })
        .reverse()
        .slice(-3);
      /* JUNTA com o que já foi visto (antes substituía): na hora do relatório o
         painel entrega por instantes uma lista mais antiga, o bot "esquecia" as
         vendas novas e avisava de novo — mesma venda, mesmo valor, 2x. */
      st.seen = [...a.transactions.slice(0, 100).map((t) => String(t.id)), ...seen].filter((v, i, l) => l.indexOf(v) === i).slice(0, 600);
      delete st.last;
      save(st);
      for (const t of fresh) {
        /* total ATÉ ESTA venda: quando várias chegam na mesma leitura, cada aviso
           mostrava o mesmo "Total hoje" repetido. Tira as vendas de hoje mais novas que ela. */
        // usa o "hoje" do PRÓPRIO dado (antes misturava o relógio do bot e dava "1 venda" perto da meia-noite)
        const hojeK = a.today || diaSP(Date.now());
        const lista = Array.isArray(a.todayList) ? a.todayList : [];
        let nAte, rAte;
        if (lista.length && lista.length < 500 && !a.hojeIncompleto) {
          const ate = lista.filter((x) => x.created <= t.created);
          nAte = ate.length || 1; rAte = ate.reduce((s, x) => s + (Number(x.robux) || 0), 0);
        } else {
          const depois = (a.transactions || []).filter((x) => x.created > t.created && diaSP(new Date(x.created).getTime()) === hojeK);
          nAte = Math.max(1, (a.todayCount || 0) - depois.length);
          rAte = Math.max(0, (a.revenueToday || 0) - depois.reduce((s, x) => s + (Number(x.robux) || 0), 0));
        }
        await ch.send({ content: "@everyone", embeds: [saleEmbed(t, nAte, await thumb(t.assetId), null, rAte, a.hojeIncompleto)] });
      }
      if (fresh.length) say(fresh.length + " venda(s) avisada(s)");
    } catch (e) { say("poll: " + e.message); }
    finally { pollRodando = false; }
  }

  /* ═══════════ relatório do dia (automático às 00h) ═══════════ */
  async function montarRelatorio(dateKey, tentativas) {
    for (let i = 0; i < tentativas; i++) {
      try {
        // timeout longo: o servidor faz uma busca NOVA de 25 páginas e espera
        const d = await api("/api/daily-report?date=" + encodeURIComponent(dateKey), 300000);
        if (d && !d.error && typeof d.sales === "number") {
          // devolve a mensagem pronta (embed + imagem do relatório)
          const dr = (d.robux || 0) - (d.prevRobux || 0);
          return comGrafico(relatorioEmbed(d), {
            title: "Relatório diário", subtitle: brl(d.date) + " • vendas por hora (SP)",
            big: fmtR(d.robux), bigLabel: fmtN(d.sales) + " vendas no dia",
            stats: [["Ticket médio", fmtR(d.ticket), "média por venda"], ["Compradores", fmtN(d.compradores), "pessoas diferentes"], ["x dia anterior", (dr >= 0 ? "+" : "") + fmtR(dr), "diferença p/ ontem"]],
            chart: { type: "bars", labels: (d.horas || []).map((_, i) => String(i).padStart(2, "0") + "h"), values: d.horas || [] }, tag: "relatório",
            date: brl(d.date) + "/" + String(d.date).slice(0, 4),
          });
        }
        say("relatorio tentativa " + (i + 1) + ": sem dados");
      } catch (e) {
        say("relatorio tentativa " + (i + 1) + ": " + ((e && e.message) || e));
      }
      if (i < tentativas - 1) await new Promise((r) => setTimeout(r, 60000));
    }
    return null;
  }

  async function mandarRelatorioDiario(dateKey) {
    if (!channelId || !client || !client.isReady()) return;
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased()) return;
    const em = await montarRelatorio(dateKey, 3);
    if (!em) { say("relatorio de " + dateKey + " nao foi possivel gerar"); return; }
    await ch.send(em);
    const st = load(); st.repDia = dateKey; save(st);
    say("relatorio de " + dateKey + " enviado");
  }

  function agendarRelatorio() {
    if (repTimer) clearTimeout(repTimer);
    const spMs = Date.now() - 3 * 3600 * 1000; // agora em horario de Sao Paulo (UTC-3)
    const d = new Date(spMs);
    const prox = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    const espera = Math.max(3000, prox - spMs + 20000); // 00h00m20 de SP
    repTimer = setTimeout(() => {
      try {
        const alvo = diaSP(Date.now() - 86400000);
        say("relatorio das 00h: " + alvo);
        mandarRelatorioDiario(alvo).catch((e) => say("relatorio: " + ((e && e.message) || e)));
      } catch (e) { say("relatorio: " + ((e && e.message) || e)); }
      agendarRelatorio();
    }, espera);
    if (repTimer.unref) repTimer.unref();
  }

  async function tratarInteracao(it) {
    if (it.isAutocomplete()) {
      try {
        if (it.commandName === "produto") {
          /* lista = catálogo INTEIRO do grupo (antes: só o top 10 de vendas de 30 dias,
             por isso item novo não aparecia). O Discord mostra no máximo 25. */
          const q = (it.options.getFocused() || "").trim();
          const c = await api1("/api/catalog?limit=25&q=" + encodeURIComponent(q), 2500);
          await it.respond((c.items || []).slice(0, 25).map((r) => ({
            name: String(r.name).slice(0, 100),
            value: String(r.id).slice(0, 100),
          })));
        } else { await it.respond([]); }
      } catch { try { await it.respond([]); } catch {} }
      return;
    }
    if (!it.isChatInputCommand()) return;
    const n = it.commandName;
    const SENSIVEL = n === "ips" || n === "zap"; // IPs de quem acessou o painel
    try {
      // dados sensíveis: resposta que SÓ quem pediu vê (64 = mensagem efêmera)
      await it.deferReply(SENSIVEL ? { flags: 64 } : undefined);
    } catch (de) { say("deferReply falhou: " + de.message); return; }
    // dupla checagem: mesmo que alguém libere o comando no Discord, exige "Gerenciar servidor"
    if (SENSIVEL && !(it.memberPermissions && it.memberPermissions.has(32n))) {
      return void await it.editReply({ content: "🔒 Só administradores do servidor podem usar esse comando." }).catch(() => {});
    }
    try {
      if (n === "hoje") {
        const a = await api("/api/analytics?days=1");
        if (a.partial || a.sales == null) return void await it.editReply({ embeds: [sincronizando()] });
        const t = (a.transactions || [])[0];
        const e = emb(C.vendas, "🛒  VENDAS DE HOJE",
          `**${fmtN(a.todayCount)} vendas** • **${fmtR(a.revenueToday)}**`);
        e.addFields({ name: "Ticket médio", value: a.ticketMedio ? fmtR(a.ticketMedio) : "—", inline: true });
        if (t) e.addFields({ name: "Última venda", value: `${t.assetName || "?"} — ${fmtR(t.robux)}\n${horaSP(new Date(t.created))} (SP)`, inline: false });
        const hh = (a.byHour || []).slice(0, 24);
        await it.editReply(comGrafico(e, {
          title: "Vendas de hoje", subtitle: brl(diaSP(Date.now())) + " • por hora (SP)",
          big: fmtR(a.revenueToday), bigLabel: fmtN(a.todayCount) + (a.hojeIncompleto ? "+ vendas hoje (ainda lendo o começo do dia)" : " vendas hoje"),
          stats: [["Ticket médio", a.ticketMedio ? fmtR(a.ticketMedio) : "—", "total ÷ nº de vendas"], ["Última venda", t ? horaSP(new Date(t.created)) : "—", "horário (Brasília)"]],
          chart: { type: "bars", labels: hh.map((h) => h.label), values: hh.map((h) => h.robux) }, tag: "hoje",
        }));

      } else if (n === "ultima") {
        const a = await api("/api/analytics?days=1");
        const t = (a.transactions || [])[0];
        if (!t) return void await it.editReply({ embeds: [emb(C.vendas, "💸  Sem vendas", "Ainda não há nenhuma venda registrada.")] });
        await it.editReply({ embeds: [saleEmbed(t, a.todayCount, await thumb(t.assetId), "🧾  ÚLTIMA VENDA", a.revenueToday, a.hojeIncompleto)] });

      } else if (n === "vendas") {
        const d = Math.min(Math.max(it.options.getInteger("dias") || 7, 1), 90);
        const a = await api("/api/analytics?days=" + d);
        if (a.partial || a.sales == null) return void await it.editReply({ embeds: [sincronizando()] });
        const e = emb(C.vendas, `📈  VENDAS — ${d} DIA${d > 1 ? "S" : ""}`,
          `**${fmtN(a.sales)} vendas** • **${fmtR(a.salesTotalRobux)}**`);
        e.addFields(
          { name: "Ticket médio", value: a.ticketMedio ? fmtR(a.ticketMedio) : "—", inline: true },
          { name: "Por dia", value: (a.sales ? Math.round((a.sales / a.days) * 10) / 10 : 0) + " vendas", inline: true },
          { name: "Robux por dia", value: fmtR(a.days ? a.salesTotalRobux / a.days : 0), inline: true }
        );
        const dv = a.byDay || [];
        await it.editReply(comGrafico(e, {
          title: "Vendas", subtitle: `últimos ${d} dia${d > 1 ? "s" : ""}`,
          big: fmtR(a.salesTotalRobux), bigLabel: fmtN(a.sales) + " vendas no período",
          stats: [["Ticket médio", a.ticketMedio ? fmtR(a.ticketMedio) : "—", "total ÷ nº de vendas"], ["Por dia", fmtR(a.days ? a.salesTotalRobux / a.days : 0), "média de cada dia"]],
          chart: { type: "bars", labels: dv.map((x) => x.label), values: dv.map((x) => x.robux) }, tag: "vendas",
        }));

      } else if (n === "saldo") {
        const [b, p] = [await api("/api/balance"), await api("/api/pending")];
        const prox = p.proximo ? `${brl(p.proximo.date)} • ${fmtR(p.proximo.robux)}${p.proximo.emDias != null ? ` (em ${p.proximo.emDias}d)` : ""}` : "—";
        const e = emb(C.info, "🏦  SALDO DO GRUPO")
          .addFields(
            { name: "💰 Disponível", value: b.disponivel != null ? fmtN(b.disponivel) : "—", inline: true },
            { name: "⏳ Pendente", value: fmtR(p.pendingRobux ?? p.totalPending ?? 0), inline: true },
            { name: "📥 Próximo a cair", value: prox, inline: false }
          );
        await it.editReply({ embeds: [e] });

      } else if (n === "pendentes") {
        const p = await api("/api/pending");
        const lista = (p.porData || p.upcoming || []).slice(0, 8);
        const e = emb(C.alerta, "⏳  PRÓXIMAS LIBERAÇÕES",
          `**Total pendente:** ${fmtR(p.pendingRobux ?? p.totalPending ?? 0)}`);
        if (lista.length) {
          e.addFields({
            name: "Por data",
            value: lista.map((u) => `**${brl(u.date)}** — ${fmtR(u.robux)}${u.emDias != null ? ` • ${u.emDias}d` : ""}`).join("\n").slice(0, 1000),
          });
        } else e.setDescription(`**Total pendente:** ${fmtR(p.pendingRobux ?? p.totalPending ?? 0)}\nSem liberações agendadas no momento.`);
        await it.editReply(lista.length ? comGrafico(e, cartaoPendente(p)) : { embeds: [e] });

      } else if (n === "ranking") {
        const a = await api("/api/analytics?days=30");
        if (!a.ranking || !a.ranking.length) return void await it.editReply({ embeds: [emb(C.vendas, "🏆  Ranking", "Sem vendas no período.")] });
        const top8 = a.ranking.slice(0, 8);
        const textoRank = top8.map((r, i) => `${["🥇","🥈","🥉"][i] || (i + 1) + "."} **${r.name}**\n     ${fmtN(r.vendas)} vendas • ${fmtR(r.robux)}`).join("\n");
        const e = emb(C.vendas, "🏆  TOP PRODUTOS — 30 DIAS", "🥇 **" + top8[0].name + "** lidera com " + fmtR(top8[0].robux));
        await it.editReply(comGrafico(e, {
          title: "Top produtos", subtitle: "últimos 30 dias",
          big: fmtR(top8.reduce((s, r) => s + (r.robux || 0), 0)), bigLabel: "total do top " + top8.length,
          chart: { type: "rows", ranked: true, rows: top8.map((r) => ({ label: r.name, value: r.robux, text: `${fmtN(r.vendas)}x • ${fmtR(r.robux)}` })) }, tag: "ranking",
        }, textoRank));

      } else if (n === "compradores") {
        const a = await api("/api/analytics?days=30");
        const by = {};
        /* salesList = vendas do período inteiro (transactions tem só 100) */
        for (const t of (a.salesList && a.salesList.length ? a.salesList : (a.transactions || []))) {
          const nm = t.buyerName || "?";
          by[nm] = by[nm] || { name: nm, id: t.buyerId, vendas: 0, robux: 0 };
          by[nm].vendas++; by[nm].robux += t.robux || 0;
        }
        const top = Object.values(by).sort((x, y) => y.robux - x.robux).slice(0, 8);
        if (!top.length) return void await it.editReply({ embeds: [emb(C.vendas, "🛒  Compradores", "Sem compradores ainda.")] });
        const e = emb(C.vendas, "🛒  TOP COMPRADORES — 30 DIAS",
          top.map((b, i) => `${["🥇","🥈","🥉"][i] || (i + 1) + "."} ${b.id ? `[${b.name}](https://www.roblox.com/users/${b.id}/profile)` : b.name} — ${b.vendas}x • ${fmtR(b.robux)}`).join("\n"));
        await it.editReply(comGrafico(e, {
          title: "Top compradores", subtitle: "últimos 30 dias",
          big: top[0].name, bigLabel: "maior comprador • " + fmtR(top[0].robux),
          chart: { type: "rows", ranked: true, rows: top.map((b) => ({ label: b.name, value: b.robux, text: `${b.vendas}x • ${fmtR(b.robux)}` })) }, tag: "compradores",
        }));

      } else if (n === "ticket") {
        const a = await api("/api/analytics?days=30");
        if (a.partial || a.sales == null) return void await it.editReply({ embeds: [sincronizando()] });
        const e = emb(C.vendas, "🎯  TICKET MÉDIO — 30 DIAS",
          `**${fmtR(a.ticketMedio)}** por venda`)
          .addFields(
            { name: "Vendas", value: fmtN(a.sales), inline: true },
            { name: "Total", value: fmtR(a.salesTotalRobux), inline: true },
            { name: "Por dia", value: fmtR(a.days ? a.salesTotalRobux / a.days : 0), inline: true }
          );
        await it.editReply({ embeds: [e] });

      } else if (n === "meta") {
        const g = await api("/api/goals");
        const periodo = Math.min(Math.max(Number(g.period) || 30, 1), 90);
        const a = await api("/api/analytics?days=" + periodo);
        const metas = (g.goals || []);
        if (!metas.length) return void await it.editReply({ embeds: [emb(C.meta, "🎯  Metas", "Nenhuma meta definida no painel ainda.")] });
        if (a.partial || a.sales == null) return void await it.editReply({ embeds: [sincronizando()] });
        const atual = a.salesTotalRobux || 0;
        const e = emb(C.meta, `🎯  METAS — ${periodo} DIAS`);
        const linhas = metas.slice(0, 12).map((m) => {
          const pct = m > 0 ? atual / m : 0;
          const batida = atual >= m;
          return `${batida ? "✅" : "▫️"} **${fmtR(m)}** ${barra(pct)} ${Math.min(100, Math.round(pct * 100))}%`;
        }).join("\n");
        e.setDescription(`Atual: **${fmtR(atual)}** em **${fmtN(a.sales)} vendas**`);
        const falta = metas.find((m) => atual < m);
        if (falta) e.addFields({ name: "Próxima meta", value: `Faltam **${fmtR(falta - atual)}**`, inline: true });
        await it.editReply(comGrafico(e, {
          title: "Metas", subtitle: `últimos ${periodo} dias`,
          big: fmtR(atual), bigLabel: fmtN(a.sales) + " vendas no período",
          stats: [["Batidas", `${metas.filter((m) => atual >= m).length}/${metas.length}`], [falta ? "Falta p/ próxima" : "Próxima", falta ? fmtR(falta - atual) : "todas ✓", "pra bater a próxima meta"]],
          chart: { type: "rows", rows: metas.slice(0, 8).map((m) => ({ label: "Meta " + fmtR(m), value: Math.min(atual, m), max: m, done: atual >= m, text: Math.min(100, Math.round((m > 0 ? atual / m : 0) * 100)) + "%" })) }, tag: "metas",
        }, linhas));

      } else if (n === "evolucao") {
        const a = await api("/api/analytics?days=14");
        const dias = a.byDay || [];
        if (!dias.length) return void await it.editReply({ embeds: [sincronizando()] });
        const max = Math.max(...dias.map((x) => x.robux || 0), 1);
        const textoEvo = dias.map((x) => `**${x.weekday}** \`${x.label}\` ${x.robux ? "▓".repeat(Math.max(1, Math.round((x.robux / max) * 14))) : "·"} ${fmtR(x.robux)}`).join("\n");
        const e = emb(C.vendas, "📉  EVOLUÇÃO — 14 DIAS");
        const total = dias.reduce((s, x) => s + (x.robux || 0), 0);
        const melhorDia = dias.slice().sort((x, y) => (y.robux || 0) - (x.robux || 0))[0];
        e.addFields({ name: "Total do período", value: fmtR(total) + " • média " + fmtR(total / dias.length), inline: true });
        await it.editReply(comGrafico(e, {
          title: "Evolução", subtitle: "últimos 14 dias • robux por dia",
          big: fmtR(total), bigLabel: "total no período",
          stats: [["Média por dia", fmtR(total / dias.length), "total ÷ dias"], ["Melhor dia", melhorDia ? melhorDia.label : "—", "dia que mais vendeu"]],
          chart: { type: "bars", labels: dias.map((x) => x.label), values: dias.map((x) => x.robux) }, tag: "evolução",
        }, textoEvo));

      } else if (n === "horario") {
        const a = await api("/api/analytics?days=30");
        /* byHourPeriodo vem do servidor com TODAS as vendas do período (a lista
           de linhas é cortada em 5000 pra não pesar o payload). */
        let horas = (a.byHourPeriodo || []).map((h) => ({ n: h.n || 0, r: h.robux || 0 }));
        if (!horas.some((h) => h.n)) {
          const txs = a.salesList || a.transactions || [];
          if (!txs.length) return void await it.editReply({ embeds: [sincronizando()] });
          horas = Array.from({ length: 24 }, () => ({ n: 0, r: 0 }));
          const fmtH = new Intl.DateTimeFormat("en-US", { timeZone: SP, hour: "numeric", hour12: false });
          for (const t of txs) {
            const p = fmtH.formatToParts(new Date(t.created));
            const h = (parseInt((p.find((x) => x.type === "hour") || {}).value || "0", 10) || 0) % 24;
            horas[h].n++; horas[h].r += t.robux || 0;
          }
        }
        const comDados = horas.map((h, i) => ({ i, n: h.n, r: h.r })).filter((h) => h.n > 0);
        if (!comDados.length) return void await it.editReply({ embeds: [emb(C.vendas, "🕐  Horários", "Sem vendas no período.")] });
        const max = Math.max(...comDados.map((h) => h.r), 1);
        const melhor = comDados.slice().sort((x, y) => y.r - x.r)[0];
        const textoHoras = comDados.map((h) => `\`${String(h.i).padStart(2, "0")}h\` ${h.r ? "▓".repeat(Math.max(1, Math.round((h.r / max) * 14))) : "·"} ${fmtN(h.n)}x • ${fmtR(h.r)}`).join("\n");
        const e = emb(C.vendas, "🕐  MELHORES HORÁRIOS — 30 DIAS (horário de SP)");
        e.addFields({ name: "🏆 Pico", value: `${String(melhor.i).padStart(2, "0")}h — ${fmtN(melhor.n)} vendas • ${fmtR(melhor.r)}`, inline: true });
        await it.editReply(comGrafico(e, {
          title: "Melhores horários", subtitle: "últimos 30 dias • horário de SP",
          big: String(melhor.i).padStart(2, "0") + "h", bigLabel: "horário de pico",
          stats: [["Vendas no pico", fmtN(melhor.n), "nesse horário, 30 dias"], ["Robux no pico", fmtR(melhor.r), "nesse horário, 30 dias"], ["Total 30d", fmtR(horas.reduce((s, h) => s + h.r, 0)), "todas as horas"]],
          chart: { type: "bars", labels: horas.map((_, i) => String(i).padStart(2, "0") + "h"), values: horas.map((h) => h.r) }, tag: "horários",
        }, textoHoras));

      } else if (n === "status") {
        const a = await api("/api/analytics?days=1");
        let p = null, b = null;
        try { p = await api("/api/pending"); } catch {}
        try { b = await api("/api/balance"); } catch {}
        const salvo = a.savedAt ? new Date(a.savedAt) : null;
        const min = salvo ? Math.max(0, Math.round((Date.now() - salvo) / 60000)) : null;
        const estado = a.txError ? `⚠️ erro ${a.txError}` : a.partial ? "⚠️ parcial — Roblox limitando" : a.stale ? "🟡 cache antigo, atualizando" : "✅ fresco";
        const e = emb(C.info, "🩺  SAÚDE DOS DADOS", `**Estado:** ${estado}`);
        e.addFields(
          { name: "Última leitura", value: salvo ? `${horaSP(salvo)} (SP) • há ${min} min` : "—", inline: true },
          { name: "Vendas hoje", value: `${fmtN(a.todayCount)}${a.hojeIncompleto ? "+" : ""} • ${fmtR(a.revenueToday)}${a.hojeIncompleto ? "+" : ""}`, inline: true },
          { name: "Histórico", value: a.historiaCompleta === false ? `⏳ completando (${a.profundidade ?? 0} dias)` : `${a.profundidade ?? 0} dias sem cap`, inline: true },
          { name: "Pendente", value: p ? fmtR(p.pendingRobux ?? p.totalPending) : "—", inline: true },
          { name: "Disponível", value: b && b.disponivel != null ? fmtN(b.disponivel) : "—", inline: true },
          { name: "Aviso", value: min != null && min > 3 ? "Dados com mais de 3 min — o Roblox pode estar limitando." : "Atualizando normalmente.", inline: false }
        );
        await it.editReply({ embeds: [e] });

      } else if (n === "relatorio") {
        const pedida = (it.options.getString("data") || "").trim();
        const dateKey = pedida || diaSP(Date.now() - 86400000);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
          return void await it.editReply({ embeds: [emb(C.erro, "🗓  Data inválida", "Use o formato **AAAA-MM-DD**, ex.: `2026-11-02`.")] });
        }
        const em = await montarRelatorio(dateKey, 1);
        await it.editReply(em || { embeds: [falha()] });

      } else if (n === "membros") {
        const g = await api("/api/group");
        if (!g || g.error || g.memberCount == null) return void await it.editReply({ embeds: [falha()] }); // não mostra "0 membros"
        const e = emb(C.info, "👥  GRUPO", `**${g.displayName || "—"}**`)
          .addFields(
            { name: "Membros", value: fmtN(g.memberCount), inline: true },
            { name: "Dono", value: g.owner ? `${g.owner.displayName} (@${g.owner.username})` : "—", inline: true },
            { name: "ID", value: String(g.id || "—"), inline: true }
          );
        await it.editReply({ embeds: [e] });

      } else if (n === "previsao") {
        const p = await api("/api/pending");
        const e = emb(C.alerta, "🔮  PREVISÃO DE ROBUX A CAIR",
          `**Total pendente:** ${fmtR(p.totalPending ?? p.pendingRobux ?? 0)}\n` +
          `**Próximo:** ${p.proximo ? `${brl(p.proximo.date)} — ${fmtR(p.proximo.robux)}${p.proximo.emDias != null ? ` (em ${p.proximo.emDias} dias)` : ""}` : "—"}`);
        const lista = (p.porData || []).slice(0, 10);
        if (lista.length) {
          e.addFields({
            name: "📅 Por data de liberação",
            value: lista.map((u) => `**${brl(u.date)}** — ${fmtR(u.robux)}`).join("\n").slice(0, 1000),
          });
        }
        await it.editReply(lista.length ? comGrafico(e, cartaoPendente(p)) : { embeds: [e] });

      } else if (n === "resumo") {
        const [a, g, b, p] = [await api("/api/analytics?days=7"), await api("/api/group"), await api("/api/balance"), await api("/api/pending")];
        const e = emb(C.vendas, `📋  RESUMO — ${g.displayName || "Grupo"}`);
        e.setDescription(`**7 dias:** ${fmtN(a.sales)} vendas • ${fmtR(a.salesTotalRobux)}\n**Hoje:** ${fmtN(a.todayCount)} vendas • ${fmtR(a.revenueToday)}`);
        e.addFields(
          { name: "👥 Membros", value: fmtN(g.memberCount), inline: true },
          { name: "💰 Disponível", value: b.disponivel != null ? fmtN(b.disponivel) : "—", inline: true },
          { name: "⏳ Pendente", value: fmtR(p.pendingRobux ?? p.totalPending ?? 0), inline: true },
          { name: "🎯 Ticket 7d", value: a.ticketMedio ? fmtR(a.ticketMedio) : "—", inline: true }
        );
        await it.editReply({ embeds: [e] });

      } else if (n === "ajuda") {
        const e = emb(C.info, "📖  COMANDOS DO BOT", [
          "**🛒 Vendas**",
          "`/hoje` vendas de hoje • `/ultima` última venda • `/vendas 30` período • `/ticket` ticket médio",
          "`/ranking` top produtos • `/compradores` quem mais comprou",
          "`/produto` detalhe de qualquer item • `/itens` todos os itens publicados",
          "",
          "**💵 Dinheiro**",
          "`/saldo` disponível e pendente • `/pendentes` próximas liberações • `/previsao` robux a cair",
          "`/meta` progresso das metas do painel",
          "",
          "**📊 Análise**",
          "`/evolucao` vendas dia a dia • `/horario` melhores horários • `/relatorio` relatório de um dia",
          "`/semana` esta x passada • `/comparar` N dias x anteriores • `/recorde` recordes de 90 dias",
          "`/projecao` fechamento do mês • `/semvenda` itens parados • `/cliente` histórico de um comprador",
          "`/status` saúde dos dados • `/resumo` resumo geral do grupo",
          "",
          "**🎄 Extras**",
          "`/perfil` perfil de um usuário do Roblox • `/natal` contagem pro Natal e vendas de dezembro",
          "",
          "**🌐 Painel**",
          "`/logs` saques, cargos e ações no grupo • `/ips` IPs distintos que entraram • `/zap` testa o WhatsApp • `/membros` membros e dono • `/ajuda` esta lista",
        ].join("\n"));
        await it.editReply({ embeds: [e] });

      } else if (n === "semana" || n === "comparar") {
        const N = n === "semana" ? 7 : Math.min(Math.max(it.options.getInteger("dias") || 7, 1), 45);
        const a = await api("/api/analytics?days=" + (N * 2));
        const dias = a.byDay || [];
        if (a.partial || dias.length < N * 2) return void await it.editReply({ embeds: [sincronizando()] });
        const antes = dias.slice(0, N), agora = dias.slice(N);
        const s1 = antes.reduce((s, x) => s + (x.robux || 0), 0), s2 = agora.reduce((s, x) => s + (x.robux || 0), 0);
        const dif = s2 - s1, pct = s1 ? Math.round((dif / s1) * 100) : null;
        const titulo = n === "semana" ? "📆  ESTA SEMANA x SEMANA PASSADA" : `⚖️  ÚLTIMOS ${N} DIAS x ${N} ANTERIORES`;
        const e = emb(dif >= 0 ? C.acesso : C.erro, titulo,
          `${seta(dif)} **${dif >= 0 ? "+" : ""}${fmtR(dif)}**${pct != null ? ` (${pct >= 0 ? "+" : ""}${pct}%)` : ""}`)
          .addFields(
            { name: `Agora (${brl(agora[0].date)}–${brl(agora[agora.length - 1].date)})`, value: fmtR(s2) + " • média " + fmtR(s2 / N) + "/dia", inline: false },
            { name: `Antes (${brl(antes[0].date)}–${brl(antes[antes.length - 1].date)})`, value: fmtR(s1) + " • média " + fmtR(s1 / N) + "/dia", inline: false }
          );
        await it.editReply(comGrafico(e, {
          title: n === "semana" ? "Esta semana x passada" : `Últimos ${N} dias x anteriores`,
          subtitle: `${brl(agora[0].date)}–${brl(agora[agora.length - 1].date)} contra ${brl(antes[0].date)}–${brl(antes[antes.length - 1].date)}`,
          big: (dif >= 0 ? "+" : "") + fmtR(dif), bigLabel: pct != null ? `${pct >= 0 ? "+" : ""}${pct}% de diferença` : "diferença",
          stats: [["Média agora", fmtR(s2 / N), `por dia, últimos ${N} dias`], ["Média antes", fmtR(s1 / N), `por dia, ${N} dias antes`]],
          chart: { type: "compare", a: { label: "Agora", value: s2 }, b: { label: "Antes", value: s1 } }, tag: "comparação",
        }));

      } else if (n === "cliente") {
        const u = it.options.getString("usuario", true).trim();
        const d = await api("/api/buyer?q=" + encodeURIComponent(u), 60000);
        if (!d || d.error) return void await it.editReply({ embeds: [falha()] });
        if (!d.compras) return void await it.editReply({ embeds: [emb(C.info, "🛍️  " + u, `Nenhuma compra de **${u}** no histórico lido (${Math.max(1, d.dias || 0)} dia(s), até 90).`)] });
        const nome = d.buyerId ? `[${d.buyerName}](https://www.roblox.com/users/${d.buyerId}/profile)` : d.buyerName;
        const e = emb(C.vendas, "🛍️  CLIENTE — " + d.buyerName, nome)
          .addFields(
            { name: "Compras", value: fmtN(d.compras), inline: true },
            { name: "Total gasto", value: fmtR(d.robux), inline: true },
            { name: "Ticket", value: fmtR(d.robux / d.compras), inline: true },
            { name: "Primeira", value: d.primeira ? brl(diaSP(d.primeira)) : "—", inline: true },
            { name: "Última", value: d.ultima ? brl(diaSP(d.ultima)) + " " + horaSP(new Date(d.ultima)) : "—", inline: true },
            { name: "Itens comprados", value: d.itens.slice(0, 10).map((x) => `• ${x.name} — ${x.vendas}x (${fmtR(x.robux)})`).join("\n").slice(0, 1000) || "—", inline: false }
          );
        await it.editReply({ embeds: [e] });

      } else if (n === "semvenda") {
        const [c, a] = [await api("/api/catalog"), await api("/api/analytics?days=30")];
        if (a.partial || a.sales == null) return void await it.editReply({ embeds: [sincronizando()] });
        const vendidos = new Set((a.ranking || []).map((r) => String(r.assetId)));
        const parados = (c.items || []).filter((i) => !vendidos.has(String(i.id)));
        if (!parados.length) return void await it.editReply({ embeds: [emb(C.acesso, "✅  Todos vendendo", "Todos os " + fmtN((c.items || []).length) + " itens venderam nos últimos 30 dias.")] });
        const e = emb(C.alerta, "😴  ITENS SEM VENDA — 30 DIAS",
          `**${fmtN(parados.length)}** de ${fmtN((c.items || []).length)} itens sem nenhuma venda.\n\n` +
          parados.slice(0, 20).map((i) => `• [${i.name.slice(0, 60)}](https://www.roblox.com/catalog/${i.id}/x)`).join("\n"));
        if (parados.length > 20) e.addFields({ name: "…", value: "e mais " + fmtN(parados.length - 20) + " itens.", inline: false });
        await it.editReply({ embeds: [e] });

      } else if (n === "recorde") {
        const a = await api("/api/analytics?days=90", 60000);
        const dias = a.byDay || [];
        if (a.partial || !dias.length) return void await it.editReply({ embeds: [sincronizando()] });
        const top = dias.slice().sort((x, y) => y.robux - x.robux)[0];
        const h = (a.byHourPeriodo || []).slice().sort((x, y) => y.robux - x.robux)[0];
        const item = (a.ranking || [])[0];
        const e = emb(C.meta, "🏆  RECORDES — " + a.days + " DIAS")
          .addFields(
            { name: "Melhor dia", value: top && top.robux ? `${brl(top.date)} (${top.weekday}) — ${fmtR(top.robux)}` : "—", inline: false },
            { name: "Melhor horário", value: h && h.robux ? `${h.label} — ${fmtN(h.n)} vendas • ${fmtR(h.robux)}` : "—", inline: false },
            { name: "Item campeão", value: item ? `${item.name} — ${fmtN(item.vendas)}x • ${fmtR(item.robux)}` : "—", inline: false }
          );
        if (a.historiaCompleta === false) e.addFields({ name: "⏳", value: `Histórico ainda completando (${a.profundidade ?? 0} dias lidos).`, inline: false });
        const ordem = dias.slice().sort((x, y) => String(x.date).localeCompare(String(y.date)));
        await it.editReply(comGrafico(e, {
          title: "Recordes", subtitle: `últimos ${a.days} dias • robux por dia`,
          big: top && top.robux ? fmtR(top.robux) : "—", bigLabel: top ? "melhor dia • " + brl(top.date) : "melhor dia",
          stats: [["Melhor horário", h && h.robux ? h.label : "—"], ["Item campeão", item ? fmtN(item.vendas) + "x" : "—"]],
          chart: { type: "bars", labels: ordem.map((x) => x.label || brl(x.date)), values: ordem.map((x) => x.robux), highlight: ordem.indexOf(top) }, tag: "recordes",
        }));

      } else if (n === "projecao") {
        const hoje = diaSP(Date.now());
        const ini = hoje.slice(0, 8) + "01";
        const a = await api(`/api/analytics?start=${ini}&end=${hoje}`, 60000);
        if (a.partial || a.salesTotalRobux == null) return void await it.editReply({ embeds: [sincronizando()] });
        const [yy, mm, dd] = hoje.split("-").map(Number);
        const noMes = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
        const media = a.salesTotalRobux / dd;
        const e = emb(C.meta, "🔮  PROJEÇÃO DO MÊS")
          .setDescription(`No ritmo atual o mês fecha em **${fmtR(media * noMes)}**.\n-# Conta: média por dia (${fmtR(media)}) × ${noMes} dias do mês.`)
          .addFields(
            { name: "Até agora", value: `${fmtR(a.salesTotalRobux)} em ${dd} dia(s)`, inline: true },
            { name: "Média por dia", value: fmtR(media), inline: true },
            { name: "Faltam", value: `${noMes - dd} dia(s)`, inline: true }
          );
        // dias já vendidos + dias que faltam (projetados pela média)
        const reais = (a.byDay || []).slice().sort((x, y) => String(x.date).localeCompare(String(y.date)));
        const labels = [], vals = [];
        for (let i = 1; i <= noMes; i++) {
          const k = `${hoje.slice(0, 8)}${String(i).padStart(2, "0")}`;
          const r = reais.find((x) => x.date === k);
          labels.push(String(i).padStart(2, "0")); vals.push(i <= dd ? (r ? r.robux : 0) : 0);
        }
        await it.editReply(comGrafico(e, {
          title: "Projeção do mês", subtitle: `${dd} de ${noMes} dias • robux por dia`,
          big: fmtR(media * noMes), bigLabel: `previsão do mês = média/dia × ${noMes} dias`,
          stats: [["Até agora", fmtR(a.salesTotalRobux), `vendido de 1º até dia ${dd}`], ["Média/dia", fmtR(media), `até agora ÷ ${dd} dias`], ["Faltam", `${noMes - dd} dias`, "até o fim do mês"]],
          chart: { type: "bars", labels, values: vals }, tag: "projeção",
        }));

      } else if (n === "perfil") {
        const u = it.options.getString("usuario", true).trim();
        const p = await api("/api/user/lookup?q=" + encodeURIComponent(u));
        if (!p || p.error) return void await it.editReply({ embeds: [emb(C.erro, "🔍  Não encontrado", "Não achei **" + u + "** no Roblox.")] });
        const e = emb(C.info, "👤  " + p.displayName + " (@" + p.username + ")")
          .setURL(p.profile)
          .addFields(
            { name: "ID", value: String(p.id), inline: true },
            { name: "Conta criada", value: p.created ? new Date(p.created).toLocaleDateString("pt-BR", { timeZone: SP }) : "—", inline: true },
            { name: "Amigos • Seguidores", value: `${fmtN(p.friends)} • ${fmtN(p.followers)}`, inline: true }
          );
        if (p.bio) e.setDescription(p.bio.slice(0, 300));
        if (p.banned) e.addFields({ name: "⚠️", value: "Conta banida", inline: true });
        if (p.avatar) e.setThumbnail(p.avatar);
        await it.editReply({ embeds: [e] });

      } else if (n === "natal") {
        const hoje = diaSP(Date.now());
        const ano = Number(hoje.slice(0, 4));
        const alvo = hoje > `${ano}-12-25` ? `${ano + 1}-12-25` : `${ano}-12-25`;
        const faltam = Math.round((Date.parse(alvo + "T00:00:00Z") - Date.parse(hoje + "T00:00:00Z")) / 86400000);
        const e = emb(0xc0392b, "🎄  NATAL BORN TO DREAM",
          faltam === 0 ? "**🎅 Feliz Natal!** Hoje é dia 25!" : `Faltam **${faltam} dia(s)** para o Natal! 🎁`);
        if (hoje.slice(5, 7) === "12") {
          const a = await api(`/api/analytics?start=${ano}-12-01&end=${hoje}`, 60000);
          if (!a.partial && a.salesTotalRobux != null) {
            e.addFields(
              { name: "❄️ Vendas em dezembro", value: `${fmtN(a.sales)} vendas • ${fmtR(a.salesTotalRobux)}`, inline: false },
              { name: "🎁 Item mais pedido", value: (a.ranking || [])[0] ? `${a.ranking[0].name} — ${fmtN(a.ranking[0].vendas)}x` : "—", inline: false }
            );
          }
        }
        await it.editReply({ embeds: [e] });

      } else if (n === "itens") {
        const busca = (it.options.getString("busca") || "").trim();
        const c = await api("/api/catalog?q=" + encodeURIComponent(busca));
        const lista = c.items || [];
        if (!lista.length) return void await it.editReply({ embeds: [emb(C.info, "📦  Itens", busca ? "Nenhum item com **" + busca + "** no nome." : "Catálogo ainda carregando. Tente em 30 segundos.")] });
        const linhas = lista.slice(0, 20).map((r) => {
          const dt = r.created ? brl(diaSP(r.created)) : "—";
          return "`" + dt + "` [" + r.name.slice(0, 60) + "](https://www.roblox.com/catalog/" + r.id + "/x)";
        });
        const e = emb(C.info, "📦  ITENS DO GRUPO" + (busca ? " — \"" + busca + "\"" : ""),
          "**" + fmtN(lista.length) + "** item(ns)" + (busca ? " encontrados" : " publicados") + " • mais novos primeiro\n\n" + linhas.join("\n"));
        if (lista.length > 20) e.addFields({ name: "…", value: "Mostrando 20 de " + fmtN(lista.length) + ". Use `/itens busca:` ou `/produto` para achar um item.", inline: false });
        if (c.at) e.addFields({ name: "Lista atualizada", value: horaSP(c.at) + " (SP) • atualiza sozinha a cada 10 min", inline: false });
        await it.editReply({ embeds: [e] });

      } else if (n === "logs") {
        const tipo = it.options.getString("tipo") || "";
        const a = await api("/api/audit?limit=15" + (tipo ? "&cat=" + encodeURIComponent(tipo) : ""), 60000);
        const lista = (a && a.items) || [];
        const e = emb(COR_LOG[tipo] || C.info, "📜  LOGS DO GRUPO" + (tipo ? " — " + NOME_CAT[tipo] : ""));
        if (!lista.length) {
          e.setDescription(a && a.erro ? "⚠️ " + a.erro : "Nenhuma ação registrada" + (tipo ? " desse tipo" : "") + " ainda.");
        } else {
          e.setDescription(lista.map((x) => {
            const ts = Math.floor(new Date(x.created).getTime() / 1000);
            return `${x.emoji} **${x.titulo}**${x.texto ? " — " + String(x.texto).slice(0, 90) : ""}\n└ por **${x.ator.nome}** • <t:${ts}:R>`;
          }).join("\n").slice(0, 3900));
        }
        if (a && a.saquesMes != null) e.addFields({ name: "💸 Saques no mês", value: fmtR(a.saquesMes), inline: true });
        if (a && a.total) e.addFields({ name: "Registros guardados", value: fmtN(a.total), inline: true });
        await it.editReply({ embeds: [e] });

      } else if (n === "zap") {
        const st = await api1("/api/wa/status", 15000);
        const quando = (x) => x && x.at ? horaSP(new Date(x.at)) + " (SP)" : "nunca";
        const teste = st.configurado ? await apiPost("/api/wa/test", 60000).catch((e) => ({ ok: false, error: e.message })) : null;
        const e = emb(teste && teste.ok ? C.acesso : C.erro, "📱  WHATSAPP",
          !st.configurado ? "❌ **WA_PHONE / WA_APIKEY não estão configurados no Render.**"
            : teste.ok ? "✅ **O CallMeBot aceitou a mensagem.** Confira o seu WhatsApp.\n**Resposta do CallMeBot:** " + String(teste.resposta || "(vazia)").slice(0, 300)
            : "❌ **O teste falhou:** " + String(teste.error || "?").slice(0, 300));
        e.addFields(
          { name: "Números / chaves", value: `${st.numeros} / ${st.chaves}`, inline: true },
          { name: "Número configurado", value: st.numeroFinal ? `termina em ${st.numeroFinal.slice(1)} (${st.numeroDigitos} dígitos)` : "—", inline: true },
          { name: "Leitura de vendas (Roblox)", value: st.ultimaLeitura ? `${st.ultimaLeitura.ok ? "✅" : "⚠️ " + st.ultimaLeitura.status} • ${quando(st.ultimaLeitura)}` : "ainda não leu", inline: true },
          { name: "Último envio", value: st.ultimoEnvio ? `${st.ultimoEnvio.ok ? "✅" : "❌ " + String(st.ultimoEnvio.erro || "").slice(0, 150)} • ${quando(st.ultimoEnvio)}` : "nenhum desde o último deploy", inline: false },
          { name: "Vendas avisadas desde o deploy", value: String(st.vendasAvisadas || 0), inline: true },
        );
        await it.editReply({ embeds: [e] });

      } else if (n === "ips") {
        const a = await api("/api/access-log", 60000);
        const uniq = a.unique || [];
        if (!uniq.length) {
          return void await it.editReply({ embeds: [emb(C.acesso, "🌐  ACESSOS AO PAINEL", "Nenhum acesso registrado ainda.")] });
        }
        const total = uniq.reduce((s, u) => s + (u.count || 0), 0);
        const linhas = uniq.slice(0, 20).map((u) => `\`${u.ip}\` — ${ondeTexto(u.geo)} (${u.count}x)`);
        const e = emb(C.acesso, "🌐  IPs QUE ACESSARAM O PAINEL",
          `**${uniq.length} IP(s) distinto(s)** • ${fmtN(total)} acesso(s)\n\n${linhas.join("\n")}`);
        const primeiro = uniq[0];
        if (primeiro && primeiro.when) e.addFields({ name: "Último acesso", value: `${primeiro.when} • \`${primeiro.ip}\``, inline: true });
        await it.editReply({ embeds: [e] });

      } else if (n === "produto") {
        const raw = it.options.getString("nome", true).trim();
        // procura no catálogo inteiro (id vindo do autocomplete, ou nome digitado)
        const c = await api("/api/catalog");
        const itens = c.items || [];
        let hit = itens.find((r) => r.id === raw);
        if (!hit) hit = itens.find((r) => r.name.toLowerCase() === raw.toLowerCase())
          || itens.find((r) => r.name.toLowerCase().includes(raw.toLowerCase()));
        if (!hit && /^\d+$/.test(raw)) hit = { id: raw, name: "Item " + raw, price: null }; // id fora da lista: tenta mesmo assim
        if (!hit) return void await it.editReply({ embeds: [emb(C.erro, "🔍  Item não encontrado", "Não achei esse item entre os " + fmtN(itens.length) + " itens do grupo.")] });
        let d;
        try { d = await api("/api/product/" + hit.id + "/sales?days=30", 60000); } catch { d = null; }
        if (!d || d.error) d = { vendas: 0, robux: 0, buyers: [], byDay: [], semDados: true }; // item sem venda/sem dados ainda
        const img = await thumb(hit.id);
        const e = emb(C.vendas, "📦  " + (hit.name || d.name))
          .setURL("https://www.roblox.com/catalog/" + hit.id + "/x")
          .addFields(
            { name: "Preço", value: hit.price != null ? fmtR(hit.price) : "—", inline: true },
            { name: "Publicado", value: hit.created ? new Date(hit.created).toLocaleDateString("pt-BR", { timeZone: SP }) : "—", inline: true },
            { name: "Tipo", value: hit.type || "—", inline: true },
            { name: "Vendas (30d)", value: fmtN(d.vendas), inline: true },
            { name: "Total (30d)", value: fmtR(d.robux), inline: true },
            { name: "Ticket", value: d.vendas ? fmtR(d.robux / d.vendas) : "—", inline: true },
            { name: "Top comprador", value: (d.buyers || [])[0] ? d.buyers[0].name : "—", inline: true }
          );
        if (d.semDados) e.addFields({ name: "ℹ️", value: "Vendas indisponíveis agora (Roblox limitando). Tente de novo em 1 min.", inline: false });
        else if (!d.vendas) e.addFields({ name: "ℹ️", value: "Nenhuma venda nos últimos 30 dias ainda.", inline: false });
        // últimos 14 dias, inclusive os sem venda
        const ult = [];
        for (let i = 13; i >= 0; i--) {
          const k = diaSP(Date.now() - i * 86400000);
          const r = (d.byDay || []).find((x) => x.date === k);
          ult.push({ k, robux: r ? r.robux || 0 : 0 });
        }
        if (img) e.setThumbnail(img);
        await it.editReply(comGrafico(e, {
          title: corta2(hit.name || d.name || "Item", 34), subtitle: "últimos 14 dias • robux por dia",
          big: fmtR(d.robux), bigLabel: fmtN(d.vendas) + " vendas em 30 dias",
          stats: [["Preço", hit.price != null ? fmtR(hit.price) : "—", "preço na loja"], ["Ticket", d.vendas ? fmtR(d.robux / d.vendas) : "—", "média que o grupo recebe"]],
          chart: { type: "bars", labels: ult.map((x) => brl(x.k)), values: ult.map((x) => x.robux) }, tag: "produto",
        }));
      }
    } catch (e) {
      say("handler: " + ((e && e.message) || e));
      try {
        if (it.deferred || it.replied) await it.editReply({ embeds: [falha()] });
        else await it.reply({ content: "Falha ao buscar. Tente de novo.", ephemeral: true });
      } catch {}
    }
  }

  say("iniciando login - token com " + String(token || "").length + " caracteres");
  if (String(token || "").split(".").length !== 3) {
    say("AVISO: token nao tem formato de bot (3 partes). Confira se nao copiou o Client Secret.");
  }
  entrar();
};
