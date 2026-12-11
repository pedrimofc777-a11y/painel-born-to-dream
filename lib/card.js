/* ═══════════ CARTÃO-GRÁFICO DO BOT (imagem PNG) ═══════════
   Monta um SVG no estilo "cartão" (fundo preto, borda em degradê
   laranja → rosa → roxo, números grandes em Oswald, logo do grupo no canto)
   e converte para PNG com o resvg (binário pronto para Linux/Windows,
   sem depender de fontes do sistema: as fontes vão junto no projeto).

   renderCard({
     title, subtitle,           // cabeçalho
     big, bigLabel,             // número de destaque (ex.: "R$ 1.734")
     chart: { type: "bars", labels, values, highlight, fmt }      // colunas
          | { type: "rows", rows: [{ label, value, max, text }] } // barras deitadas
          | { type: "compare", a: {label, value}, b: {label, value}, fmt },
     stats: [[rótulo, valor], ...],   // até 4 "chips" embaixo do número
     tag, date                  // rodapé
   }) -> Buffer (PNG)  |  null se não der para gerar (o bot cai no texto)
*/
const fs = require("fs");
const path = require("path");

let Resvg = null;
try { ({ Resvg } = require("@resvg/resvg-js")); } catch { Resvg = null; }

const FONT_DIR = path.join(__dirname, "..", "node_modules", "@expo-google-fonts");
const FONTS = [
  "oswald/700Bold/Oswald_700Bold.ttf", "oswald/500Medium/Oswald_500Medium.ttf",
  "inter/400Regular/Inter_400Regular.ttf", "inter/600SemiBold/Inter_600SemiBold.ttf",
  "inter/700Bold/Inter_700Bold.ttf", "inter/800ExtraBold/Inter_800ExtraBold.ttf",
].map((f) => path.join(FONT_DIR, f)).filter((f) => { try { return fs.existsSync(f); } catch { return false; } });

let LOGO = "";
try { LOGO = "data:image/png;base64," + fs.readFileSync(path.join(__dirname, "..", "public", "logo.png")).toString("base64"); } catch {}

const W = 1600, H = 900;
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const corta = (s, n) => { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const fmtN = (n) => Number(n || 0).toLocaleString("pt-BR", { maximumFractionDigits: 2 });
// valores em Robux: número inteiro + "Robux" (sem "R$", sem centavos)
const fmtR = (n) => fmtN(Math.round(Number(n || 0))) + " Robux";
// converte qualquer "R$ 1.234,56" que sobrar num texto para "1.235 Robux"
const robux = (s) => String(s == null ? "" : s).replace(/R\$\s?([+-]?[\d.]+(?:,\d+)?)/g, (_, n) => fmtN(Math.round(Number(n.replace(/\./g, "").replace(",", ".")) || 0)) + " Robux");
// separa "1.234 Robux" em número + unidade (a unidade sai menor ao lado)
const parteUn = (s) => { const m = /^(.*?)\s(Robux(?:\/dia)?)$/.exec(String(s)); return m ? [m[1], m[2]] : [String(s), ""]; };
const curto = (n) => { n = Number(n || 0); return n >= 1e6 ? fmtN(Math.round(n / 1e5) / 10) + "M" : n >= 1e4 ? fmtN(Math.round(n / 100) / 10) + "k" : fmtN(Math.round(n)); };

/* largura aproximada do texto (sem medir fonte): bom o bastante pra centralizar/cortar */
const larg = (s, px, fator = 0.56) => String(s).length * px * fator;

function defs() {
  return `<defs>
  <linearGradient id="borda" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#ffb36b"/><stop offset=".45" stop-color="#ee5bd8"/><stop offset="1" stop-color="#7c4dff"/>
  </linearGradient>
  <linearGradient id="barra" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ff6ad5"/><stop offset="1" stop-color="#7c4dff"/>
  </linearGradient>
  <linearGradient id="barraTop" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fff1c9"/><stop offset="1" stop-color="#ffb36b"/>
  </linearGradient>
  <linearGradient id="barraH" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#7c4dff"/><stop offset="1" stop-color="#ff6ad5"/>
  </linearGradient>
  <linearGradient id="creme" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#ffe2a8"/>
  </linearGradient>
  <radialGradient id="brilho" cx=".5" cy=".55" r=".6">
    <stop offset="0" stop-color="#2a1140" stop-opacity=".9"/><stop offset="1" stop-color="#050507" stop-opacity="0"/>
  </radialGradient>
  <clipPath id="clipLogo"><rect x="26" y="26" width="132" height="132" rx="30"/></clipPath>
  <clipPath id="clipLogoP"><rect x="60" y="${H - 86}" width="48" height="48" rx="12"/></clipPath>
</defs>`;
}

function moldura() {
  return `<rect x="0" y="0" width="${W}" height="${H}" rx="40" fill="#050507"/>
<rect x="0" y="0" width="${W}" height="${H}" rx="40" fill="url(#brilho)"/>
<rect x="4" y="4" width="${W - 8}" height="${H - 8}" rx="37" fill="none" stroke="url(#borda)" stroke-width="7"/>
<path d="M 8 140 L 8 45 Q 8 8 45 8 L 170 8 L 170 140 Q 170 170 140 170 L 38 170 Q 8 170 8 140 Z" fill="#121217"/>
${LOGO ? `<image href="${LOGO}" x="26" y="26" width="132" height="132" clip-path="url(#clipLogo)" preserveAspectRatio="xMidYMid slice"/>` : `<text x="89" y="118" font-family="Inter" font-weight="800" font-size="72" fill="#ee5bd8" text-anchor="middle">B</text>`}`;
}

function cabecalho(title, subtitle) {
  return `<text x="210" y="82" font-family="Inter" font-weight="800" font-size="50" fill="#ffffff">${esc(corta(title, 46))}</text>
<text x="212" y="128" font-family="Inter" font-weight="600" font-size="24" fill="#8f8f9c" letter-spacing="5">${esc(corta(String(subtitle || "").toUpperCase(), 70))}</text>`;
}

function destaque(big, bigLabel, stats) {
  let s = "";
  let largBig = 0;
  if (big != null) {
    const [num, un] = parteUn(robux(big));
    const n = corta(num, 12);
    largBig = larg(n, 128, 0.5) + (un ? larg(" " + un, 54, 0.52) : 0);
    s += `<text x="70" y="290" font-family="Oswald" font-weight="700" font-size="128" fill="url(#creme)">${esc(n)}${un ? `<tspan font-size="54" fill="#ffe2a8" dx="14">${esc(un)}</tspan>` : ""}</text>`;
  }
  // chips de números ao lado do destaque (3º item opcional = explicação curta embaixo)
  const lista = (stats || []).slice(0, 4);
  const x0 = big != null ? Math.max(70 + largBig + 60, 600) : 70;
  if (big != null && bigLabel) {
    // texto embaixo do número: quebra em 2 linhas se não couber antes dos quadrinhos
    const cabe = lista.length ? Math.floor((x0 - 74 - 24) / 15.5) : 80;
    const txt = robux(bigLabel).toUpperCase();
    let l1 = txt, l2 = "";
    if (txt.length > cabe) { const corte = txt.lastIndexOf(" ", cabe); l1 = txt.slice(0, corte > 0 ? corte : cabe); l2 = corta(txt.slice(l1.length).trim(), cabe); }
    s += `<text x="74" y="334" font-family="Inter" font-weight="600" font-size="22" fill="#8f8f9c" letter-spacing="3">${esc(l1)}</text>`;
    if (l2) s += `<text x="74" y="364" font-family="Inter" font-weight="600" font-size="22" fill="#8f8f9c" letter-spacing="3">${esc(l2)}</text>`;
  }
  const wChip = Math.min(250, (W - 70 - x0) / Math.max(1, lista.length) - 16);
  lista.forEach(([rot, val, dica], i) => {
    const x = x0 + i * (wChip + 16);
    const [num, un] = parteUn(robux(val));
    const tamNum = num.length > 7 ? 40 : 50;
    s += `<rect x="${x}" y="172" width="${wChip}" height="${dica ? 196 : 164}" rx="22" fill="#111116" stroke="#26232f" stroke-width="2"/>
<text x="${x + 22}" y="212" font-family="Inter" font-weight="600" font-size="18" fill="#8f8f9c" letter-spacing="3">${esc(corta(String(rot).toUpperCase(), Math.floor(wChip / 13)))}</text>
<text x="${x + 22}" y="272" font-family="Oswald" font-weight="700" font-size="${tamNum}" fill="#ffffff">${esc(corta(num, Math.floor(wChip / (tamNum * 0.52))))}</text>
${un ? `<text x="${x + 22}" y="306" font-family="Inter" font-weight="700" font-size="20" fill="#ffe2a8" letter-spacing="1">${esc(un)}</text>` : ""}
${dica ? `<text x="${x + 22}" y="344" font-family="Inter" font-weight="500" font-size="16" fill="#7d7a8c">${esc(corta(dica, Math.floor(wChip / 8.4)))}</text>` : ""}`;
  });
  return s;
}

/* área do gráfico: x 70..1530, y 390..760 */
const CX = 70, CW = W - 140, CY = 392, CH = 370;

function colunas(ch) {
  const vals = (ch.values || []).map((v) => Number(v) || 0);
  const n = vals.length;
  if (!n) return `<text x="${W / 2}" y="${CY + CH / 2}" font-family="Inter" font-weight="600" font-size="30" fill="#8f8f9c" text-anchor="middle">Sem dados no período</text>`;
  const max = Math.max(...vals, 1);
  const hi = ch.highlight != null ? ch.highlight : vals.indexOf(Math.max(...vals));
  const gap = n > 40 ? 3 : n > 20 ? 8 : 16;
  const bw = Math.max(4, (CW - gap * (n - 1)) / n);
  const base = CY + CH - 46; // espaço pros rótulos embaixo
  const alt = CH - 46 - 40;  // espaço pro valor em cima
  const fmt = ch.fmt || curto;
  const mostraValor = n <= 16;
  const passoRot = n > 31 ? Math.ceil(n / 15) : n > 16 ? 2 : 1;
  let s = `<line x1="${CX}" y1="${base + 0.5}" x2="${CX + CW}" y2="${base + 0.5}" stroke="#26232f" stroke-width="2"/>`;
  // linhas-guia
  for (let g = 1; g <= 3; g++) {
    const y = base - (alt * g) / 3;
    s += `<line x1="${CX}" y1="${y}" x2="${CX + CW}" y2="${y}" stroke="#1a1822" stroke-width="2" stroke-dasharray="6 10"/>`;
  }
  vals.forEach((v, i) => {
    const x = CX + i * (bw + gap);
    const h = v > 0 ? Math.max(6, (v / max) * alt) : 3;
    const r = Math.min(10, bw / 2);
    s += `<rect x="${x}" y="${base - h}" width="${bw}" height="${h}" rx="${r}" fill="${i === hi && v > 0 ? "url(#barraTop)" : v > 0 ? "url(#barra)" : "#1f1d27"}"/>`;
    if (mostraValor && v > 0) s += `<text x="${x + bw / 2}" y="${base - h - 12}" font-family="Oswald" font-weight="500" font-size="${bw > 70 ? 26 : 21}" fill="${i === hi ? "#ffe2a8" : "#d7d3e3"}" text-anchor="middle">${esc(fmt(v))}</text>`;
    if (i % passoRot === 0 || i === n - 1) s += `<text x="${x + bw / 2}" y="${base + 34}" font-family="Inter" font-weight="600" font-size="${n > 24 ? 17 : 20}" fill="${i === hi ? "#ffe2a8" : "#8f8f9c"}" text-anchor="middle">${esc(corta((ch.labels || [])[i] || "", 8))}</text>`;
  });
  return s;
}

function linhas(ch) {
  const rows = (ch.rows || []).slice(0, 8);
  if (!rows.length) return `<text x="${W / 2}" y="${CY + CH / 2}" font-family="Inter" font-weight="600" font-size="30" fill="#8f8f9c" text-anchor="middle">Sem dados no período</text>`;
  const maxGeral = Math.max(...rows.map((r) => Number(r.max != null ? r.max : r.value) || 0), 1);
  const rh = Math.min(64, CH / rows.length);
  const xBar = CX + 560, wBar = CW - 560 - 250;
  let s = "";
  rows.forEach((r, i) => {
    const y = CY + i * rh;
    const max = r.max != null ? Math.max(Number(r.max) || 1, 1) : maxGeral;
    const p = Math.max(0, Math.min(1, (Number(r.value) || 0) / max));
    const medalha = ["#ffd36b", "#d9dce6", "#e0a06b"][i];
    s += `<text x="${CX}" y="${y + rh / 2 + 10}" font-family="Oswald" font-weight="700" font-size="30" fill="${ch.ranked && medalha ? medalha : "#5f5b6e"}">${ch.ranked ? i + 1 : "•"}</text>
<text x="${CX + 50}" y="${y + rh / 2 + 9}" font-family="Inter" font-weight="700" font-size="25" fill="#ffffff">${esc(corta(r.label, 36))}</text>
<rect x="${xBar}" y="${y + rh / 2 - 13}" width="${wBar}" height="26" rx="13" fill="#17151f"/>
<rect x="${xBar}" y="${y + rh / 2 - 13}" width="${Math.max(p > 0 ? 26 : 0, wBar * p)}" height="26" rx="13" fill="${r.done || (ch.ranked && i === 0) ? "url(#barraTop)" : "url(#barraH)"}"/>
<text x="${CX + CW}" y="${y + rh / 2 + 10}" font-family="Oswald" font-weight="500" font-size="28" fill="${r.done ? "#ffe2a8" : "#e8e4f2"}" text-anchor="end">${esc(corta(r.text != null ? robux(r.text) : fmtN(r.value), 20))}</text>`;
  });
  return s;
}

function comparar(ch) {
  const a = ch.a || {}, b = ch.b || {};
  const max = Math.max(Number(a.value) || 0, Number(b.value) || 0, 1);
  const fmt = ch.fmt || fmtR;
  const bh = 90, wMax = CW - 420;
  let s = "";
  [[a, 0, "url(#barraTop)"], [b, 1, "url(#barraH)"]].forEach(([x, i, cor]) => {
    const y = CY + 50 + i * 160;
    const w = Math.max(30, ((Number(x.value) || 0) / max) * wMax);
    s += `<text x="${CX}" y="${y - 16}" font-family="Inter" font-weight="600" font-size="24" fill="#8f8f9c" letter-spacing="4">${esc(corta(String(x.label || "").toUpperCase(), 50))}</text>
<rect x="${CX}" y="${y}" width="${wMax}" height="${bh}" rx="24" fill="#14121b"/>
<rect x="${CX}" y="${y}" width="${w}" height="${bh}" rx="24" fill="${cor}"/>
<text x="${CX + CW}" y="${y + bh / 2 + 22}" font-family="Oswald" font-weight="700" font-size="58" fill="#ffffff" text-anchor="end">${esc(robux(fmt(x.value)))}</text>`;
  });
  return s;
}

function rodape(tag, date) {
  return `${LOGO ? `<image href="${LOGO}" x="60" y="${H - 86}" width="48" height="48" clip-path="url(#clipLogoP)" preserveAspectRatio="xMidYMid slice"/>` : ""}
<text x="124" y="${H - 50}" font-family="Inter" font-weight="800" font-size="30" fill="#ffffff">Born to Dream</text>
<text x="352" y="${H - 51}" font-family="Inter" font-weight="600" font-size="22" fill="#8f8f9c" letter-spacing="4">·  ${esc(corta(String(tag || "").toUpperCase(), 40))}</text>
<text x="${W - 60}" y="${H - 44}" font-family="Oswald" font-weight="700" font-size="48" fill="#ffffff" text-anchor="end">${esc(date || "")}</text>`;
}

function agoraSP() {
  const d = new Date();
  const data = d.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const hora = d.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
  return `${data} • ${hora}`;
}

function buildSvg(o) {
  const ch = o.chart || {};
  const corpo = ch.type === "rows" ? linhas(ch) : ch.type === "compare" ? comparar(ch) : colunas(ch);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
${defs()}${moldura()}${cabecalho(o.title, o.subtitle)}${destaque(o.big, o.bigLabel, o.stats)}
<g>${corpo}</g>
<line x1="60" y1="${H - 118}" x2="${W - 60}" y2="${H - 118}" stroke="#1c1a24" stroke-width="2"/>
${rodape(o.tag, o.date || agoraSP())}
</svg>`;
}

function renderCard(o) {
  if (!Resvg) return null;
  try {
    const svg = buildSvg(o || {});
    const r = new Resvg(svg, {
      fitTo: { mode: "width", value: W },
      font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: "Inter" },
      background: "rgba(0,0,0,0)",
    });
    return r.render().asPng();
  } catch (e) {
    console.log("[card] falhou: " + (e && e.message));
    return null;
  }
}

module.exports = { renderCard, buildSvg, fmtR, fmtN, curto, disponivel: () => !!Resvg && FONTS.length > 0 };
