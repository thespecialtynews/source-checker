/* Verificador factual con Jev (TypeSafe AI) para The Specialty News (25 Nov 2026).
 *
 * Dos capas antes de publicar un artículo (`scripts/periodico.ts guardar` y `verificar`):
 *   1. Código puro (`verificarCifrasEnCodigo` y búsqueda literal de citas): comprueba
 *      consistencia numérica interna (con magnitud/unidad y miles) y busca la cita literal
 *      en el texto entero de las fuentes descargadas, porque Jev no es fiable con aritmética
 *      ni fechas.
 *   2. Jev (`POST /v1/systemone`, una sola llamada paralela de preguntas `choice`): baja las
 *      fuentes públicas del artículo y contrasta titular, puntos clave, cita literal, cifra
 *      grande e hilo de X contra ventanas equilibradas del texto real de las fuentes.
 *
 * Política decidida por Oliver (25-11-2026):
 *   - Modo observación por defecto mientras se calibran umbrales en pasadas reales: nunca
 *     frena `guardar`; imprime `JEV-AVISO (observación, habría bloqueado)` y registra en el
 *     historial lo que habría bloqueado. Activar bloqueo real con `PERIODICO_JEV_BLOQUEAR=1`.
 *   - Cuando el bloqueo está activo, solo bloquea (`CORRIGE`) contradicciones claras
 *     (`contradicts`, confianza ≥ 0,80) en afirmaciones no numéricas (nunca en `cifra`), y
 *     nunca cachea un veredicto `bloqueado`.
 *   - Fail-open total si Jev está caído, devuelve respuesta vacía/incompleta o falta la clave.
 *   - Cero dependencias externas: usa `fetch` nativo de Node y lee `TYPESAFE_API_KEY` o el
 *     Llavero de macOS (`typesafe-api-key`). */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ArticleFile } from "./article";

export const JEV_MODEL = process.env.JEV_VERIFY_MODEL || "jev-1.14.0";
export const JEV_BASE_URL = (process.env.TYPESAFE_BASE_URL || "https://api.typesafe.ai").replace(/\/+$/, "");
export const JEV_LLAVERO = "typesafe-api-key";
export const JEV_HISTORIAL_PATH = "periodico/jev-historial.jsonl";
export const JEV_PRECIO_USD_MILLON = 0.042;
const USD_A_EUR = 0.86;

export const UMBRAL_BLOQUEO_CONTRADICCION = 0.80;
export const UMBRAL_AVISO_CONTRADICCION = 0.50;
export const UMBRAL_AVISO_SIN_MENCION = 0.80;

const MAX_FUENTES_BAJAR = 5;
const MAX_REDIRECTS = 4;
const MAX_BYTES_PAGINA = 1_500_000;
const TIMEOUT_PAGINA_MS = 12_000;
const TIMEOUT_JEV_MS = 20_000;
const MIN_CHARS_FUENTE = 250;
const MAX_CHARS_EVIDENCIA = 28_000;

const VALID_CHOICES = new Set(["says_nothing", "supports", "contradicts"]);

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BLOQUEO_RE =
  /you have been blocked|attention required!? \| cloudflare|just a moment\.\.\.|verify(?:ing)? you are (?:a )?human|access denied|too many requests|enable javascript and cookies to continue|checking your browser|subscribe to read the full|sign in to continue reading|please disable your ad blocker/i;

const NO_DESCARGABLE_HOST_RE = /(?:^|\.)(?:x\.com|twitter\.com|t\.co|youtube\.com|youtu\.be)$/i;
const HOST_INTERNO_RE = /(?:^|\.)(?:localhost|local|internal|home\.arpa|ts\.net)$/i;
const BINARIO_RE = /\.(?:pdf|jpe?g|png|webp|gif|svg|mp4|mov|mp3|zip|gz)(?:\?.*)?$/i;

export type TipoAfirmacion = "titular" | "punto" | "cita" | "cifra" | "hilo";

export interface Afirmacion {
  id: string;
  tipo: TipoAfirmacion;
  etiqueta: string;
  texto: string;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface SystemOneResponse {
  model?: string;
  usage?: { input_tokens?: number | null };
  answers: Record<string, ChoiceAnswer>;
}

export interface FuenteDescargada {
  url: string;
  title: string;
  ok: boolean;
  texto: string;
  motivo?: string;
}

export interface VerificacionDetalle {
  id: string;
  tipo: TipoAfirmacion;
  etiqueta: string;
  texto: string;
  veredicto: string;
  confianza: number;
}

export interface VerificacionResultado {
  estado: "ok" | "bloqueado" | "sin_fuentes" | "caido" | "omitido";
  modelo: string;
  tokens: number;
  fuentesOk: number;
  fuentesTotal: number;
  fuentesFallidas: string[];
  respaldadas: number;
  contradichas: number;
  sinMencion: number;
  bloqueos: string[];
  avisos: string[];
  detalles: VerificacionDetalle[];
  desdeCache?: boolean;
  error?: string;
}

export function modoBloqueoActivo(override?: boolean): boolean {
  if (override !== undefined) return override;
  return process.env.PERIODICO_JEV_BLOQUEAR === "1";
}

/* ── HTML a texto, SSRF y ventanas (puro) ── */

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', hellip: "...",
};

export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    const low = code.toLowerCase();
    if (low in ENTITIES) return ENTITIES[low];
    if (low.startsWith("#x")) {
      const n = Number.parseInt(low.slice(2), 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    if (low.startsWith("#")) {
      const n = Number.parseInt(low.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

export function htmlATexto(html: string): string {
  if (!html) return "";
  const cleaned = html
    .replace(/<(script|style|noscript|svg|template|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?(?:p|div|section|article|main|h[1-6]|li|tr|blockquote|br|hr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const decoded = decodeHtmlEntities(cleaned);
  return decoded
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function pareceBloqueada(texto: string, status = 200): boolean {
  if (status >= 400) return true;
  const t = texto.trim();
  if (t.length < MIN_CHARS_FUENTE) return true;
  if (t.length < 1800 && BLOQUEO_RE.test(t)) return true;
  return false;
}

function esIpPrivadaOLocal(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return true;
  if (HOST_INTERNO_RE.test(host)) return true;
  if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  const v4 = host.startsWith("::ffff:") ? host.slice(7) : host;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    return false;
  }
  // Host sin punto (ej. nombres internos de red local) o IP numérica entera
  if (!host.includes(".") && !host.includes(":")) return true;
  if (/^\d+$/.test(host)) return true;
  return false;
}

export function esUrlNoDescargable(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    if (esIpPrivadaOLocal(u.hostname)) return true;
    if (NO_DESCARGABLE_HOST_RE.test(u.hostname)) return true;
    if (BINARIO_RE.test(u.pathname)) return true;
    return false;
  } catch {
    return true;
  }
}

const STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "from", "this", "into", "over", "after", "more", "than",
  "will", "have", "has", "are", "was", "were", "its", "their", "about", "what", "when", "where",
  "which", "while", "how", "new", "now", "says", "said", "also", "been", "being", "could", "would",
  "they", "them", "there", "these", "those", "only", "just", "very", "much", "some", "other",
]);

export function terminosClave(texto: string, max = 24): string[] {
  const palabras = texto.toLowerCase().match(/[a-z0-9][a-z0-9.-]{2,}/g) ?? [];
  const vistas = new Set<string>();
  const out: string[] = [];
  for (const w of palabras) {
    if (STOPWORDS.has(w) || vistas.has(w)) continue;
    vistas.add(w);
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

export function terminosDeAfirmaciones(afirmaciones: readonly Afirmacion[]): string[] {
  const vistas = new Set<string>();
  const out: string[] = [];
  // Reparto equilibrado por afirmación para que la cita literal y el hilo no queden fuera
  for (const af of afirmaciones) {
    const cupo = af.tipo === "cita" ? 8 : 6;
    let cogidos = 0;
    for (const w of terminosClave(af.texto, 16)) {
      if (vistas.has(w)) continue;
      vistas.add(w);
      out.push(w);
      cogidos++;
      if (cogidos >= cupo || out.length >= 48) break;
    }
    if (out.length >= 48) break;
  }
  return out;
}

function normalizarParaCita(s: string): string {
  return s
    .toLowerCase()
    .replace(/[“”„«»"]/g, " ")
    .replace(/[‘’`']/g, "'")
    .replace(/[^a-z0-9']+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extraerTextoCita(citaBruta: string): string {
  // Quita atribución final tras «—» / «–» / « - » y comillas exteriores
  const sinAutor = citaBruta.split(/\s+[—–-]\s+/)[0] ?? citaBruta;
  return sinAutor.replace(/^[\s"“”«»']+/, "").replace(/[\s"“”«»']+$/, "").trim();
}

/**
 * Busca la cita literal directamente en los textos completos de las fuentes (antes de recortar
 * ventanas). Devuelve si aparece y las posiciones aproximadas de coincidencia por fuente para
 * garantizar que caen dentro de las ventanas enviadas a Jev.
 */
export function buscarCitaEnFuentes(
  citaBruta: string,
  textosFuentes: readonly string[],
): { encontrada: boolean; posicionesPorFuente: number[] } {
  const limpia = extraerTextoCita(citaBruta);
  const normCita = normalizarParaCita(limpia);
  const posicionesPorFuente = textosFuentes.map(() => -1);
  if (normCita.length < 15) return { encontrada: false, posicionesPorFuente };

  const palabras = normCita.split(" ").filter((w) => w.length >= 3);
  if (palabras.length < 3) return { encontrada: false, posicionesPorFuente };

  // Anclas de 4 palabras consecutivas (o la cita entera si es corta) para localizar la zona exacta
  const anclas: string[] = [];
  if (palabras.length <= 5) {
    anclas.push(palabras.join(" "));
  } else {
    anclas.push(palabras.slice(0, 4).join(" "));
    const mid = Math.floor(palabras.length / 2) - 2;
    if (mid > 0) anclas.push(palabras.slice(mid, mid + 4).join(" "));
    anclas.push(palabras.slice(-4).join(" "));
  }

  let encontrada = false;
  for (let i = 0; i < textosFuentes.length; i++) {
    const raw = textosFuentes[i];
    const normFuente = normalizarParaCita(raw);
    const idxExacto = normFuente.indexOf(normCita);
    if (idxExacto >= 0) {
      encontrada = true;
      posicionesPorFuente[i] = Math.floor((idxExacto / Math.max(1, normFuente.length)) * raw.length);
      continue;
    }
    // Coincidencia parcial robusta (cuando hay elipsis o ligeros cambios de puntuación)
    for (const ancla of anclas) {
      const idx = normFuente.indexOf(ancla);
      if (idx < 0) continue;
      const ventana = normFuente.slice(Math.max(0, idx - 120), Math.min(normFuente.length, idx + normCita.length + 180));
      const coincidentes = palabras.filter((w) => ventana.includes(w)).length;
      if (coincidentes / palabras.length >= 0.75) {
        encontrada = true;
        posicionesPorFuente[i] = Math.floor((idx / Math.max(1, normFuente.length)) * raw.length);
        break;
      }
    }
  }
  return { encontrada, posicionesPorFuente };
}

export function construirVentanas(
  texto: string,
  terminos: string[],
  radio = 900,
  maximo = 7000,
  posicionesPrioritarias: number[] = [],
): string {
  if (texto.length <= maximo) return texto;
  const low = texto.toLowerCase();
  const prioritarias = posicionesPrioritarias.filter((p) => p >= 0 && p < texto.length);
  const posiciones: number[] = [];
  for (const term of terminos) {
    const idx = low.indexOf(term.toLowerCase());
    if (idx >= 0) posiciones.push(idx);
  }
  if (!posiciones.length && !prioritarias.length) return texto.slice(0, maximo);

  // Siempre incluimos la entradilla, luego las ventanas prioritarias (ej. cita literal) y el resto
  const rangos: [number, number][] = [[0, Math.min(texto.length, 1500)]];
  const anadirRango = (pos: number, r: number) => {
    const ini = Math.max(0, pos - r);
    const fin = Math.min(texto.length, pos + r);
    for (const prev of rangos) {
      if (ini <= prev[1] + 120 && fin >= prev[0] - 120) {
        prev[0] = Math.min(prev[0], ini);
        prev[1] = Math.max(prev[1], fin);
        return;
      }
    }
    rangos.push([ini, fin]);
  };
  for (const pos of prioritarias) anadirRango(pos, Math.min(radio, 700));
  for (const pos of posiciones.sort((a, b) => a - b)) anadirRango(pos, radio);

  // Construimos respetando el orden prioritario (entradilla + cita) para que no las recorte el tope
  let out = "";
  for (const [ini, fin] of rangos) {
    const trozo = texto.slice(ini, fin).trim();
    if (!trozo) continue;
    const sep = out ? "\n[...]\n" : "";
    if (out.length + sep.length + trozo.length > maximo) {
      const queda = maximo - out.length - sep.length;
      if (queda > 200) out += sep + trozo.slice(0, queda);
      break;
    }
    out += sep + trozo;
  }
  return out || texto.slice(0, maximo);
}

/* ── Extracción de afirmaciones y capa 1 en código (puro) ── */

export function extraerAfirmaciones(a: ArticleFile): Afirmacion[] {
  const out: Afirmacion[] = [
    {
      id: "titular",
      tipo: "titular",
      etiqueta: "Titular y subtítulo",
      texto: `${a.en.title.trim()} — ${a.en.subtitle.trim()}`,
    },
  ];
  a.en.keyPoints.forEach((kp, i) => {
    const t = kp.trim();
    if (t) {
      out.push({ id: `punto_${i + 1}`, tipo: "punto", etiqueta: `Punto clave ${i + 1}`, texto: t });
    }
  });
  for (const sec of a.en.sections) {
    for (const para of sec.body.split("\n\n").map((p) => p.trim()).filter(Boolean)) {
      if (para.startsWith("> ") && !out.some((x) => x.tipo === "cita")) {
        out.push({ id: "cita", tipo: "cita", etiqueta: "Cita literal", texto: para.slice(2).trim() });
      } else if (para.startsWith("%% ") && !out.some((x) => x.tipo === "cifra")) {
        out.push({ id: "cifra", tipo: "cifra", etiqueta: "Cifra destacada", texto: para.slice(3).trim() });
      }
    }
  }
  if (a.hilo?.hook?.trim()) {
    out.push({ id: "hilo_hook", tipo: "hilo", etiqueta: "Hilo de X (gancho)", texto: a.hilo.hook.trim() });
  }
  if (a.hilo?.punchy?.trim()) {
    out.push({ id: "hilo_punchy", tipo: "hilo", etiqueta: "Hilo de X (cierre)", texto: a.hilo.punchy.trim() });
  }
  return out;
}

const FECHA_MES_RE =
  /\b(?:jan(?:uary|\.)?|feb(?:ruary|\.)?|mar(?:ch|\.)?|apr(?:il|\.)?|may|jun(?:e|\.)?|jul(?:y|\.)?|aug(?:ust|\.)?|sep(?:t(?:ember)?|\.)?|oct(?:ober|\.)?|nov(?:ember|\.)?|dec(?:ember|\.)?)\s+\d{1,2}(?:st|nd|rd|th)?\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary|\.)?|feb(?:ruary|\.)?|mar(?:ch|\.)?|apr(?:il|\.)?|may|jun(?:e|\.)?|jul(?:y|\.)?|aug(?:ust|\.)?|sep(?:t(?:ember)?|\.)?|oct(?:ober|\.)?|nov(?:ember|\.)?|dec(?:ember|\.)?)\b/gi;

const NUMERO_RE =
  /(?<![a-zA-Z0-9.])([$€£¥]?)(?:\b|(?=\d))(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?!\.\d)(?:\s*(%|percent\b|trillion\b|billion\b|million\b|thousand\b|bn\b|mn\b|[bmk]\b))?/gi;

const RANGO_UNIDAD_RE =
  /([$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:-|–|—|to|and)\s*([$€£¥]?\d+(?:,\d{3})*(?:\.\d+)?)\s*(%|percent\b|trillion\b|billion\b|million\b|thousand\b|bn\b|mn\b|[bmk]\b)/gi;

type UnidadCanon = "" | "%" | "k" | "m" | "b" | "t";

interface NumeroCanon {
  raw: string;
  clave: string;
  esPorcentaje: boolean;
}

const ESCALA_FACTOR: Record<Exclude<UnidadCanon, "%">, number> = {
  "": 1,
  k: 1e3,
  m: 1e6,
  b: 1e9,
  t: 1e12,
};

function normalizarUnidad(u: string | undefined): UnidadCanon {
  const low = (u ?? "").toLowerCase().trim();
  if (!low) return "";
  if (low === "%" || low === "percent") return "%";
  if (low === "k" || low === "thousand") return "k";
  if (low === "m" || low === "mn" || low === "million") return "m";
  if (low === "b" || low === "bn" || low === "billion") return "b";
  if (low === "t" || low === "trillion") return "t";
  return "";
}

function claveEscalada(valor: number, unidad: UnidadCanon): string {
  if (unidad === "%") {
    return `%:${Math.round(valor * 1000) / 1000}`;
  }
  const escalado = valor * ESCALA_FACTOR[unidad];
  return `n:${Math.round(escalado * 1000) / 1000}`;
}

function extraerNumeros(texto: string, incluirTodosParaReferencia: boolean): NumeroCanon[] {
  const preparado = incluirTodosParaReferencia
    ? texto.replace(RANGO_UNIDAD_RE, "$1 $3 to $2 $3")
    : texto.replace(FECHA_MES_RE, " ");
  const out: NumeroCanon[] = [];
  const vistos = new Set<string>();
  NUMERO_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMERO_RE.exec(preparado)) !== null) {
    const raw = m[0].trim();
    const simbolo = m[1] ?? "";
    const entera = m[2] ?? "";
    const frac = m[3];
    const unidad = normalizarUnidad(m[4]);
    const tieneComa = entera.includes(",");
    const numStr = frac !== undefined ? `${entera.replace(/,/g, "")}.${frac}` : entera.replace(/,/g, "");
    const valor = Number(numStr);
    if (!Number.isFinite(valor)) continue;

    if (!incluirTodosParaReferencia) {
      // Ignoramos años simples sin coma, símbolo ni unidad (2025, 2026), pero NO «2,000» ni «$2025»
      if (!tieneComa && !simbolo && !unidad && frac === undefined && /^(?:19|20)\d{2}$/.test(entera)) {
        continue;
      }
      // Ignoramos números de 1 dígito sin símbolo ni unidad (demasiado genéricos), pero NO «$5 Billion» ni «3 Million»
      if (!simbolo && !unidad && frac === undefined && /^\d$/.test(entera)) {
        continue;
      }
    }

    const clave = claveEscalada(valor, unidad);
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    out.push({ raw, clave, esPorcentaje: unidad === "%" });
  }
  return out;
}

/**
 * Capa 1 (código puro): comprueba que las cifras llamativas del titular, mini titular, puntos clave, bloque `%%` e hilo
 * aparecen en el propio cuerpo del artículo (y avisa si la cifra destacada no figura en ninguna fuente descargada).
 */
export function verificarCifrasEnCodigo(a: ArticleFile, textosFuentes: string[]): string[] {
  const avisos: string[] = [];
  const cuerpo = [a.en.intro, ...a.en.sections.map((s) => `${s.title} ${s.body}`)].join("\n");
  const clavesCuerpo = new Set(extraerNumeros(cuerpo, true).map((n) => n.clave));

  const revisar = (etiqueta: string, texto: string) => {
    for (const num of extraerNumeros(texto, false)) {
      if (!clavesCuerpo.has(num.clave)) {
        avisos.push(`${etiqueta}: la cifra «${num.raw}» no aparece en el cuerpo del artículo`);
      }
    }
  };
  revisar("Titular", a.en.title);
  // The stories strip's mini headline (29 Nov 2026) carries the figure too; older stories have none.
  if (a.en.shortTitle?.trim()) revisar("Mini titular", a.en.shortTitle);
  // The stories viewer's hook (29 Nov 2026), when the story has one: its figure, quote or stake carry figures too.
  const hook = a.en.hook;
  if (hook?.kind === "figure") revisar("Gancho", `${hook.value} ${hook.label}`);
  else if (hook?.kind === "quote") revisar("Gancho", hook.text);
  else if (hook?.kind === "duel") revisar("Gancho", `${hook.a} vs ${hook.b}: ${hook.stake}`);
  a.en.keyPoints.forEach((kp, i) => revisar(`Punto clave ${i + 1}`, kp));
  if (a.hilo?.hook) revisar("Hilo de X (gancho)", a.hilo.hook);
  if (a.hilo?.punchy) revisar("Hilo de X (cierre)", a.hilo.punchy);

  if (textosFuentes.length > 0) {
    const clavesFuentes = new Set(extraerNumeros(textosFuentes.join("\n"), true).map((n) => n.clave));
    for (const sec of a.en.sections) {
      for (const para of sec.body.split("\n\n").map((p) => p.trim())) {
        if (!para.startsWith("%% ")) continue;
        const valor = para.slice(3).split("|")[0]?.trim() ?? "";
        for (const num of extraerNumeros(valor, false)) {
          if (!clavesFuentes.has(num.clave)) {
            avisos.push(`Cifra destacada «${valor}»: no se encontró literalmente en las fuentes descargadas (comprueba la fuente primaria)`);
          }
        }
      }
    }
  }
  return avisos;
}

/* ── Preguntas y veredicto de Jev (puro) ── */

const CRITERIOS_CITA = {
  // Opción prudente siempre primero (Jev tiene un ligero sesgo hacia la primera opción)
  says_nothing:
    "The downloaded source texts do not mention or address this claim (for example, the detail may come from another source or a paywalled section).",
  supports:
    "The downloaded source texts state the claim or directly imply that it is true (reasonable journalistic paraphrase, rounding, or timezone/calendar date differences count as supported).",
  contradicts:
    "The downloaded source texts explicitly state the opposite of the claim, give a clearly conflicting entity, outcome, or fact, or show that the claim is false. Do NOT choose contradicts solely over minor arithmetic rounding or date/timezone wording.",
} as const;

export function construirPreguntasVerificacion(afirmaciones: Afirmacion[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const af of afirmaciones) {
    out[af.id] = {
      type: "choice",
      instructions: {
        claim_type: af.tipo,
        claim: af.texto,
        question:
          "Using ONLY the downloaded texts in `sources` (do not use outside memory), how do the sources relate to `claim`?",
      },
      criteria: CRITERIOS_CITA,
    };
  }
  return out;
}

function formatearConfianzaBajoUmbral(conf: number): string {
  const trunc = Math.floor(conf * 100) / 100;
  return Math.min(UMBRAL_BLOQUEO_CONTRADICCION - 0.01, trunc).toFixed(2);
}

export interface EvaluarOpciones {
  bloquear?: boolean;
  citaEncontradaEnCodigo?: boolean;
}

export function evaluarRespuestasJev(
  afirmaciones: Afirmacion[],
  answers: Record<string, ChoiceAnswer>,
  fuentesOk: number,
  fuentesTotal: number,
  fuentesFallidas: string[],
  modelo: string,
  tokens: number,
  avisosCodigo: string[] = [],
  opciones: EvaluarOpciones = {},
): VerificacionResultado {
  const bloquear = modoBloqueoActivo(opciones.bloquear);
  const faltantes: string[] = [];
  const invalidas: string[] = [];

  for (const af of afirmaciones) {
    const ans = answers?.[af.id];
    if (!ans || ans.type !== "choice") {
      faltantes.push(af.id);
      continue;
    }
    const choice = String(ans.choice ?? "");
    const conf = Number(ans.confidence);
    if (!VALID_CHOICES.has(choice) || !Number.isFinite(conf) || conf < 0 || conf > 1) {
      invalidas.push(`${af.id}=${choice || "?"}`);
    }
  }

  if (afirmaciones.length > 0 && (faltantes.length > 0 || invalidas.length > 0)) {
    const motivo = [
      faltantes.length ? `faltan ${faltantes.length}/${afirmaciones.length} respuestas` : "",
      invalidas.length ? `valores no válidos (${invalidas.slice(0, 3).join(", ")})` : "",
    ].filter(Boolean).join("; ");
    return {
      estado: "caido",
      modelo,
      tokens,
      fuentesOk,
      fuentesTotal,
      fuentesFallidas,
      respaldadas: 0,
      contradichas: 0,
      sinMencion: 0,
      bloqueos: [],
      avisos: [...avisosCodigo, `Jev devolvió una respuesta vacía o incompleta (${motivo})`],
      detalles: [],
      error: `respuesta incompleta (${motivo})`,
    };
  }

  const bloqueos: string[] = [];
  const avisos: string[] = [...avisosCodigo];
  const detalles: VerificacionDetalle[] = [];
  let respaldadas = 0;
  let contradichas = 0;
  let sinMencion = 0;

  for (const af of afirmaciones) {
    const ans = answers[af.id];
    const conf = Number(ans.confidence);
    const choice = String(ans.choice);
    detalles.push({
      id: af.id,
      tipo: af.tipo,
      etiqueta: af.etiqueta,
      texto: af.texto,
      veredicto: choice,
      confianza: Math.round(conf * 100) / 100,
    });
    if (choice === "supports") {
      respaldadas++;
    } else if (choice === "contradicts") {
      contradichas++;
      const corto = af.texto.length > 110 ? `${af.texto.slice(0, 107)}...` : af.texto;
      // `cifra` nunca bloquea: Jev no es fiable con aritmética/fechas (se avisa en código y como aviso suave)
      if (af.tipo !== "cifra" && conf >= UMBRAL_BLOQUEO_CONTRADICCION) {
        bloqueos.push(`${af.etiqueta} contradice las fuentes (confianza ${conf.toFixed(2)}): «${corto}»`);
      } else if (conf >= UMBRAL_AVISO_CONTRADICCION) {
        const confTxt = af.tipo === "cifra" ? conf.toFixed(2) : formatearConfianzaBajoUmbral(conf);
        avisos.push(`${af.etiqueta}: posible contradicción con las fuentes (confianza ${confTxt}): «${corto}»`);
      }
    } else {
      sinMencion++;
      if (af.tipo === "titular" && conf >= UMBRAL_AVISO_SIN_MENCION) {
        const corto = af.texto.length > 100 ? `${af.texto.slice(0, 97)}...` : af.texto;
        avisos.push(`${af.etiqueta}: no aparece respaldado en las fuentes descargadas (confianza ${conf.toFixed(2)}): «${corto}»`);
      } else if (
        af.tipo === "cita" &&
        conf >= UMBRAL_AVISO_SIN_MENCION &&
        !opciones.citaEncontradaEnCodigo &&
        fuentesFallidas.length === 0
      ) {
        const corto = af.texto.length > 100 ? `${af.texto.slice(0, 97)}...` : af.texto;
        avisos.push(`${af.etiqueta}: no aparece respaldado en las fuentes descargadas (confianza ${conf.toFixed(2)}): «${corto}»`);
      }
    }
  }

  return {
    estado: bloquear && bloqueos.length > 0 ? "bloqueado" : "ok",
    modelo,
    tokens,
    fuentesOk,
    fuentesTotal,
    fuentesFallidas,
    respaldadas,
    contradichas,
    sinMencion,
    bloqueos,
    avisos,
    detalles,
  };
}

export function hashVerificacion(a: ArticleFile, bloquear = modoBloqueoActivo()): string {
  const payload = JSON.stringify({
    en: a.en,
    hilo: a.hilo ?? null,
    fuentes: a.fuentes,
    guardado: a.guardado,
    bloquear,
  });
  return createHash("sha1").update(payload).digest("hex").slice(0, 16);
}

/* ── Red y Llavero (con inyección de dependencias para tests) ── */

export function obtenerClaveTypeSafe(): string | null {
  const envKey = process.env.TYPESAFE_API_KEY?.trim();
  if (envKey) return envKey;
  try {
    const out = execFileSync("/usr/bin/security", ["find-generic-password", "-s", JEV_LLAVERO, "-w"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export async function descargarFuente(
  url: string,
  title: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FuenteDescargada> {
  if (esUrlNoDescargable(url)) {
    return { url, title, ok: false, texto: "", motivo: "host/tipo no descargable por HTTP plano" };
  }
  try {
    let actual = url;
    let res: Response | null = null;
    for (let saltos = 0; saltos <= MAX_REDIRECTS; saltos++) {
      res = await fetchImpl(actual, {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_PAGINA_MS),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        const destino = new URL(loc, actual).toString();
        if (esUrlNoDescargable(destino)) {
          return { url, title, ok: false, texto: "", motivo: "redirección a host no permitido" };
        }
        actual = destino;
        continue;
      }
      break;
    }
    if (!res) {
      return { url, title, ok: false, texto: "", motivo: "sin respuesta HTTP" };
    }
    if (!res.ok) {
      return { url, title, ok: false, texto: "", motivo: `HTTP ${res.status}` };
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct && !ct.includes("html") && !ct.includes("text") && !ct.includes("xml") && !ct.includes("json")) {
      return { url, title, ok: false, texto: "", motivo: `tipo ${ct.split(";")[0]}` };
    }
    const raw = (await res.text()).slice(0, MAX_BYTES_PAGINA);
    const texto = ct.includes("html") || /<html|<body|<p\b/i.test(raw) ? htmlATexto(raw) : raw.trim();
    if (pareceBloqueada(texto, res.status)) {
      return { url, title, ok: false, texto: "", motivo: "paywall, Cloudflare o texto insuficiente" };
    }
    return { url, title, ok: true, texto };
  } catch (err) {
    return { url, title, ok: false, texto: "", motivo: err instanceof Error ? err.message : String(err) };
  }
}

export async function llamarJevSystemOne(
  state: unknown,
  questions: Record<string, Record<string, unknown>>,
  opts: { apiKey: string; model?: string; baseUrl?: string; fetchImpl?: typeof fetch },
): Promise<SystemOneResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.baseUrl ?? JEV_BASE_URL).replace(/\/+$/, "");
  const model = opts.model ?? JEV_MODEL;
  const body = JSON.stringify({ model, state, questions });

  let ultimoError = "error desconocido";
  for (let intento = 0; intento < 2; intento++) {
    try {
      const res = await fetchImpl(`${baseUrl}/v1/systemone`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_JEV_MS),
      });
      if (res.ok) {
        return (await res.json()) as SystemOneResponse;
      }
      const txt = (await res.text().catch(() => "")).slice(0, 180);
      ultimoError = `HTTP ${res.status}${txt ? `: ${txt}` : ""}`;
      if (res.status !== 429 && res.status < 500) break;
    } catch (err) {
      ultimoError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(ultimoError);
}

export interface VerifyOptions {
  cachePath?: string;
  fetchImpl?: typeof fetch;
  apiKey?: string | null;
  model?: string;
  saltarEnv?: boolean;
  bloquear?: boolean;
}

function leerCache(cachePath: string | undefined, hash: string): VerificacionResultado | null {
  if (!cachePath || !existsSync(cachePath)) return null;
  try {
    const data = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, VerificacionResultado>;
    const hit = data[hash];
    // Nunca devolvemos de caché un bloqueo ni un estado caído
    if (hit && hit.estado === "ok") {
      return { ...hit, desdeCache: true };
    }
  } catch {
    // caché corrupta: se ignora y se rehace
  }
  return null;
}

function guardarCache(cachePath: string | undefined, hash: string, res: VerificacionResultado): void {
  if (!cachePath || res.estado !== "ok") return;
  try {
    let data: Record<string, VerificacionResultado> = {};
    if (existsSync(cachePath)) {
      try {
        data = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, VerificacionResultado>;
      } catch {
        data = {};
      }
    }
    data[hash] = res;
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch {
    // no pasa nada si la caché no se puede guardar
  }
}

export async function verificarArticuloConJev(
  a: ArticleFile,
  opts: VerifyOptions = {},
): Promise<VerificacionResultado> {
  if (!opts.saltarEnv && process.env.PERIODICO_SIN_JEV === "1") {
    return {
      estado: "omitido",
      modelo: opts.model ?? JEV_MODEL,
      tokens: 0,
      fuentesOk: 0,
      fuentesTotal: a.fuentes.length,
      fuentesFallidas: [],
      respaldadas: 0,
      contradichas: 0,
      sinMencion: 0,
      bloqueos: [],
      avisos: [],
      detalles: [],
    };
  }

  const bloquear = modoBloqueoActivo(opts.bloquear);
  const hash = hashVerificacion(a, bloquear);
  const cached = leerCache(opts.cachePath, hash);
  if (cached) return cached;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const candidatas: { url: string; title: string }[] = [];
  const vistas = new Set<string>();
  const anadir = (url: string, title: string) => {
    const u = url?.trim();
    if (!u || vistas.has(u)) return;
    vistas.add(u);
    candidatas.push({ url: u, title: title?.trim() || u });
  };
  // La fuente primaria (`guardado`) va primero si es descargable, para no caer fuera del tope de 5
  if (a.guardado && !esUrlNoDescargable(a.guardado)) anadir(a.guardado, "Primary source");
  for (const f of a.fuentes) anadir(f.url, f.title);

  const descargadas = await Promise.all(
    candidatas.slice(0, MAX_FUENTES_BAJAR).map((c) => descargarFuente(c.url, c.title, fetchImpl)),
  );
  const ok = descargadas.filter((d) => d.ok);
  const fallidas = descargadas
    .filter((d) => !d.ok)
    .map((d) => `${d.title} (${d.motivo ?? "sin acceso"})`);
  // Si `guardado` era de X/YouTube, contarlo como fuente no descargable para no emitir falsos avisos en citas de X
  if (a.guardado && esUrlNoDescargable(a.guardado) && !vistas.has(a.guardado.trim())) {
    fallidas.push("Primary post (host no descargable)");
  }

  const textosOk = ok.map((d) => d.texto);
  const avisosCodigo = verificarCifrasEnCodigo(a, textosOk);

  if (ok.length === 0) {
    return {
      estado: "sin_fuentes",
      modelo: opts.model ?? JEV_MODEL,
      tokens: 0,
      fuentesOk: 0,
      fuentesTotal: descargadas.length,
      fuentesFallidas: fallidas,
      respaldadas: 0,
      contradichas: 0,
      sinMencion: 0,
      bloqueos: [],
      avisos: [
        ...avisosCodigo,
        `no se pudo descargar ninguna fuente para contrastar con Jev (${fallidas.join("; ") || "sin URLs descargables"})`,
      ],
      detalles: [],
    };
  }

  const apiKey = opts.apiKey !== undefined ? opts.apiKey : obtenerClaveTypeSafe();
  if (!apiKey) {
    return {
      estado: "caido",
      modelo: opts.model ?? JEV_MODEL,
      tokens: 0,
      fuentesOk: ok.length,
      fuentesTotal: descargadas.length,
      fuentesFallidas: fallidas,
      respaldadas: 0,
      contradichas: 0,
      sinMencion: 0,
      bloqueos: [],
      avisos: [...avisosCodigo, `falta la clave «${JEV_LLAVERO}» en el Llavero o TYPESAFE_API_KEY`],
      detalles: [],
      error: "sin clave",
    };
  }

  const afirmaciones = extraerAfirmaciones(a);
  const citaAf = afirmaciones.find((x) => x.tipo === "cita");
  const citaEnFuentes = citaAf ? buscarCitaEnFuentes(citaAf.texto, textosOk) : { encontrada: false, posicionesPorFuente: textosOk.map(() => -1) };

  const terminos = terminosDeAfirmaciones(afirmaciones);
  const porFuente = Math.max(3500, Math.floor(MAX_CHARS_EVIDENCIA / ok.length));
  const fuentesState = ok.map((d, idx) => ({
    title: d.title,
    url: d.url,
    text: construirVentanas(
      d.texto,
      terminos,
      900,
      porFuente,
      citaEnFuentes.posicionesPorFuente[idx] >= 0 ? [citaEnFuentes.posicionesPorFuente[idx]] : [],
    ),
  }));

  try {
    const resp = await llamarJevSystemOne(
      { sources: fuentesState },
      construirPreguntasVerificacion(afirmaciones),
      { apiKey, model: opts.model ?? JEV_MODEL, fetchImpl },
    );
    const res = evaluarRespuestasJev(
      afirmaciones,
      resp.answers ?? {},
      ok.length,
      descargadas.length,
      fallidas,
      resp.model || opts.model || JEV_MODEL,
      Number(resp.usage?.input_tokens ?? 0),
      avisosCodigo,
      { bloquear, citaEncontradaEnCodigo: citaEnFuentes.encontrada },
    );
    guardarCache(opts.cachePath, hash, res);
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      estado: "caido",
      modelo: opts.model ?? JEV_MODEL,
      tokens: 0,
      fuentesOk: ok.length,
      fuentesTotal: descargadas.length,
      fuentesFallidas: fallidas,
      respaldadas: 0,
      contradichas: 0,
      sinMencion: 0,
      bloqueos: [],
      avisos: [...avisosCodigo, `Jev no respondió (${msg})`],
      detalles: [],
      error: msg,
    };
  }
}

export function formatearResumenJev(r: VerificacionResultado): string[] {
  if (r.estado === "omitido") return [];
  const lineas: string[] = [];
  if (r.estado === "caido") {
    lineas.push(`JEV-AVISO: verificador no disponible (${r.error ?? "sin respuesta"}); sigo sin bloqueo.`);
  } else if (r.estado === "sin_fuentes") {
    lineas.push(`JEV-AVISO: no se descargó ninguna fuente comprobable (${r.fuentesTotal} intentadas); sigo sin bloqueo.`);
  } else {
    const cacheTag = r.desdeCache ? " · caché" : "";
    const etiquetaEstado =
      r.estado === "bloqueado"
        ? "BLOQUEO"
        : r.bloqueos.length > 0
          ? "OK (observación)"
          : "OK";
    lineas.push(
      `JEV ${etiquetaEstado}: ${r.respaldadas}/${r.detalles.length} afirmaciones respaldadas` +
      ` en ${r.fuentesOk}/${r.fuentesTotal} fuentes` +
      `${r.contradichas ? ` · ${r.contradichas} contradicción(es)` : ""}` +
      `${r.tokens ? ` (${r.tokens} tokens, ${r.modelo})` : ""}${cacheTag}`,
    );
  }
  if (r.estado === "ok" && r.bloqueos.length > 0) {
    for (const b of r.bloqueos) lineas.push(`JEV-AVISO (observación, habría bloqueado): ${b}`);
  }
  for (const a of r.avisos) lineas.push(`JEV-AVISO: ${a}`);
  return lineas;
}

/* ── Trazabilidad e historial (para controlar lo que hace Jev a futuro) ── */

export interface ResumenJevQueued {
  estado: VerificacionResultado["estado"];
  modelo: string;
  respaldadas: number;
  total: number;
  contradichas: number;
  avisos: number;
  fuentes_ok: number;
  fuentes_total: number;
  tokens: number;
}

export interface RegistroJev {
  cuando: string;
  dia: string;
  pasada: string;
  modo: "seco" | "guardar" | "verificar";
  slug: string;
  titulo: string;
  estado: VerificacionResultado["estado"];
  modelo: string;
  tokens: number;
  coste_eur: number;
  fuentes_ok: number;
  fuentes_total: number;
  respaldadas: number;
  total_afirmaciones: number;
  contradichas: number;
  sin_mencion: number;
  bloqueos: string[];
  avisos: string[];
  error?: string;
}

export interface ResumenPuenteJev {
  hoy: {
    total: number;
    ok: number;
    bloqueados: number;
    conAvisos: number;
    sinFuentes: number;
    caidos: number;
    tokens: number;
    costeEur: number;
  };
  ultimas: RegistroJev[];
}

export function costeJevEur(tokens: number): number {
  return Math.round(((Math.max(0, tokens) / 1_000_000) * JEV_PRECIO_USD_MILLON * USD_A_EUR) * 1_000_000) / 1_000_000;
}

export function resumenQueuedJev(r: VerificacionResultado): ResumenJevQueued {
  return {
    estado: r.estado,
    modelo: r.modelo,
    respaldadas: r.respaldadas,
    total: r.detalles.length,
    contradichas: r.contradichas,
    avisos: r.avisos.length + (r.estado === "ok" ? r.bloqueos.length : 0),
    fuentes_ok: r.fuentesOk,
    fuentes_total: r.fuentesTotal,
    tokens: r.tokens,
  };
}

export function lineaResumenParaArticulo(r: VerificacionResultado): string {
  if (r.estado === "omitido") return "";
  if (r.estado === "caido") return `[Jev ${r.modelo} · caído: ${r.error ?? "sin respuesta"}]`;
  if (r.estado === "sin_fuentes") return `[Jev ${r.modelo} · sin fuentes descargables (0/${r.fuentesTotal})]`;
  const estadoTxt =
    r.estado === "bloqueado"
      ? "BLOQUEO"
      : r.bloqueos.length > 0
        ? `OK-OBS (${r.bloqueos.length} habrían bloqueado)`
        : "OK";
  return `[Jev ${r.modelo} · ${estadoTxt} ${r.respaldadas}/${r.detalles.length} en ${r.fuentesOk}/${r.fuentesTotal} fuentes · ${r.avisos.length} avisos · ${r.tokens} tok]`;
}

export function crearRegistroJev(
  r: VerificacionResultado,
  meta: { dia: string; pasada: string; slug: string; titulo: string; modo: RegistroJev["modo"]; cuando?: string },
): RegistroJev {
  return {
    cuando: meta.cuando ?? new Date().toISOString(),
    dia: meta.dia,
    pasada: meta.pasada,
    modo: meta.modo,
    slug: meta.slug,
    titulo: meta.titulo.slice(0, 140),
    estado: r.estado,
    modelo: r.modelo,
    tokens: r.tokens,
    coste_eur: costeJevEur(r.tokens),
    fuentes_ok: r.fuentesOk,
    fuentes_total: r.fuentesTotal,
    respaldadas: r.respaldadas,
    total_afirmaciones: r.detalles.length,
    contradichas: r.contradichas,
    sin_mencion: r.sinMencion,
    bloqueos: r.bloqueos.slice(0, 6),
    avisos: r.avisos.slice(0, 6),
    ...(r.error ? { error: r.error.slice(0, 140) } : {}),
  };
}

export function registrarHistorialJev(ruta: string, reg: RegistroJev): void {
  try {
    mkdirSync(dirname(ruta), { recursive: true });
    appendFileSync(ruta, JSON.stringify(reg) + "\n", "utf8");
  } catch {
    // El historial nunca frena la publicación
  }
}

export function leerHistorialJev(ruta: string, limite = 50): RegistroJev[] {
  if (!existsSync(ruta)) return [];
  try {
    const lineas = readFileSync(ruta, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    const parsed: RegistroJev[] = [];
    for (const l of lineas) {
      try {
        const obj = JSON.parse(l) as RegistroJev;
        if (obj && typeof obj.slug === "string" && typeof obj.estado === "string") parsed.push(obj);
      } catch {
        // línea corrupta ignorada
      }
    }
    return parsed.slice(-Math.max(1, limite)).reverse();
  } catch {
    return [];
  }
}

export function resumenPuenteJev(registros: readonly RegistroJev[], fechaHoy: string, maxUltimas = 30): ResumenPuenteJev {
  // En `hoy` contamos solo la redacción del día (`guardar` y `seco`, no auditorías manuales `verificar`),
  // deduplicando por slug (prefiriendo `guardar` sobre `seco` y el más reciente primero).
  const hoyProd = registros.filter((r) => r.dia === fechaHoy && (r.modo === "guardar" || r.modo === "seco"));
  const porSlug = new Map<string, RegistroJev>();
  for (const r of hoyProd) {
    const prev = porSlug.get(r.slug);
    if (!prev || (prev.modo === "seco" && r.modo === "guardar")) {
      porSlug.set(r.slug, r);
    }
  }
  const unicos = [...porSlug.values()];
  const tokensHoy = hoyProd.reduce((s, r) => s + (r.tokens || 0), 0);
  return {
    hoy: {
      total: unicos.length,
      ok: unicos.filter((r) => r.estado === "ok").length,
      bloqueados: unicos.filter((r) => r.estado === "bloqueado").length,
      conAvisos: unicos.filter((r) => (r.avisos?.length ?? 0) > 0 || (r.bloqueos?.length ?? 0) > 0).length,
      sinFuentes: unicos.filter((r) => r.estado === "sin_fuentes").length,
      caidos: unicos.filter((r) => r.estado === "caido").length,
      tokens: tokensHoy,
      costeEur: costeJevEur(tokensHoy),
    },
    ultimas: registros.slice(0, maxUltimas),
  };
}
