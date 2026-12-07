/* Run the source checker on one article.
 *
 *   npx tsx cli.ts examples/article.json
 *   TYPESAFE_API_KEY=... npx tsx cli.ts examples/article.json
 *
 * The article is a JSON file in the shape of `ArticleFile` (src/article.ts). The sources it cites are
 * downloaded for real. Without TYPESAFE_API_KEY the judge model (Jev) is not called: the checker fails
 * open, as it does in production, and only the code checks (figures and the verbatim quote) run.
 *
 * Unlike the newspaper, this CLI reads the key only from the environment, never from the macOS
 * Keychain, so running it never spends anyone's quota by surprise. */

import { existsSync, readFileSync } from "node:fs";
import type { ArticleFile } from "./src/article";
import {
  buscarCitaEnFuentes,
  descargarFuente,
  esUrlNoDescargable,
  extraerAfirmaciones,
  formatearResumenJev,
  verificarArticuloConJev,
  verificarCifrasEnCodigo,
  type FuenteDescargada,
} from "./src/jev-verificar";

const MAX_SOURCES = 5; // same cap as the checker (MAX_FUENTES_BAJAR)

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readArticle(path: string): ArticleFile {
  if (!existsSync(path)) fail(`File not found: ${path}`);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    fail(`Not valid JSON: ${path} (${err instanceof Error ? err.message : String(err)})`);
  }
  const a = data as Partial<ArticleFile>;
  const problems: string[] = [];
  if (typeof a?.guardado !== "string") problems.push("`guardado` (primary source URL) must be a string");
  if (!Array.isArray(a?.fuentes)) problems.push("`fuentes` must be an array of { title, url }");
  const en = a?.en;
  if (!en || typeof en !== "object") problems.push("`en` (the English article) is missing");
  else {
    for (const key of ["title", "subtitle", "intro"] as const) {
      if (typeof en[key] !== "string") problems.push(`\`en.${key}\` must be a string`);
    }
    if (!Array.isArray(en.keyPoints)) problems.push("`en.keyPoints` must be an array of strings");
    if (!Array.isArray(en.sections)) problems.push("`en.sections` must be an array of { title, body }");
  }
  if (problems.length) fail(`Not an article in the ArticleFile shape (see src/article.ts):\n  - ${problems.join("\n  - ")}`);
  return a as ArticleFile;
}

/** The same source list the checker builds: the primary source first when it is a plain web page, no repeats, at most five. */
function sourceCandidates(a: ArticleFile): { url: string; title: string }[] {
  const out: { url: string; title: string }[] = [];
  const seen = new Set<string>();
  const add = (url: string, title: string) => {
    const u = url?.trim();
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, title: title?.trim() || u });
  };
  if (a.guardado && !esUrlNoDescargable(a.guardado)) add(a.guardado, "Primary source");
  for (const f of a.fuentes) add(f.url, f.title);
  return out.slice(0, MAX_SOURCES);
}

/** fetch that downloads each page once and replays it afterwards, so the checker reuses what the CLI already fetched. */
function fetchOnce(): typeof fetch {
  const pages = new Map<string, Response>();
  return async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const key = String(input instanceof Request ? input.url : input);
    if (method !== "GET") return fetch(input, init);
    const hit = pages.get(key);
    if (hit) return hit.clone();
    const res = await fetch(input, init);
    pages.set(key, res.clone());
    return res;
  };
}

const short = (s: string, n = 100) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

async function main() {
  const path = process.argv[2];
  if (!path || path === "-h" || path === "--help") {
    console.log("Usage: npx tsx cli.ts <article.json>\nSet TYPESAFE_API_KEY to also run the judge model (Jev).");
    process.exit(path ? 0 : 1);
  }
  const article = readArticle(path);
  const apiKey = process.env.TYPESAFE_API_KEY?.trim() || null;
  const fetchImpl = fetchOnce();

  console.log(`Article: ${article.en.title}\n`);

  console.log("Claims the judge model is asked about:");
  for (const c of extraerAfirmaciones(article)) console.log(`  - [${c.tipo}] ${short(c.texto)}`);

  console.log("\nSources:");
  const candidates = sourceCandidates(article);
  const downloaded: FuenteDescargada[] = await Promise.all(candidates.map((c) => descargarFuente(c.url, c.title, fetchImpl)));
  for (const d of downloaded) {
    console.log(`  ${d.ok ? "ok    " : "failed"} ${d.url}${d.ok ? ` (${d.texto.length} chars of text)` : ` (${d.motivo ?? "no access"})`}`);
  }
  if (article.guardado && esUrlNoDescargable(article.guardado)) {
    console.log(`  skip   ${article.guardado} (X, YouTube or a file: not downloadable as a plain page)`);
  }
  const texts = downloaded.filter((d) => d.ok).map((d) => d.texto);

  console.log("\nCode checks (no model involved):");
  const figures = verificarCifrasEnCodigo(article, texts);
  if (figures.length === 0) {
    console.log(
      "  Figures: no warnings. Every figure in the headline, key points and thread appears in the body" +
        (texts.length
          ? ",\n           and the highlighted figure appears somewhere in the sources (a literal match, not a check of meaning)."
          : ".\n           The highlighted figure was not looked up: no source could be downloaded."),
    );
  }
  else for (const w of figures) console.log(`  Figures: ${w}`);
  const quote = extraerAfirmaciones(article).find((c) => c.tipo === "cita");
  if (!quote) {
    console.log("  Quote: the article has no verbatim quote (a body paragraph starting with \"> \").");
  } else if (texts.length === 0) {
    console.log("  Quote: no source could be downloaded, so it could not be looked up.");
  } else {
    const found = buscarCitaEnFuentes(quote.texto, texts);
    const where = found.posicionesPorFuente
      .map((pos, i) => (pos >= 0 ? downloaded.filter((d) => d.ok)[i].url : ""))
      .filter(Boolean);
    console.log(
      found.encontrada
        ? `  Quote: found verbatim in ${where.join(", ")}`
        : "  Quote: not found verbatim in the downloaded sources.",
    );
  }

  if (!apiKey) {
    console.log(
      "\nJudge model: TYPESAFE_API_KEY is not set, so Jev was not called. The checker fails open:" +
        "\nit reports itself as unavailable and never blocks the article. Only the code checks above ran.",
    );
  }

  const result = await verificarArticuloConJev(article, { apiKey, fetchImpl, saltarEnv: true });

  if (result.detalles.length) {
    console.log("\nJudge model verdicts:");
    for (const d of result.detalles) console.log(`  ${d.veredicto.padEnd(12)} ${d.confianza.toFixed(2)}  ${d.etiqueta}: ${short(d.texto, 80)}`);
  }

  console.log("\nChecker output, verbatim (Spanish, as the newspaper's pipeline prints it):");
  for (const line of formatearResumenJev(result)) console.log(`  ${line}`);
  console.log(`\nState: ${result.estado}`);
}

main().catch((err) => fail(err instanceof Error ? err.stack ?? err.message : String(err)));
