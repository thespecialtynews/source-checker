/* Figures from the checker's log (data/jev-historial.jsonl), one JSON line per run.
 *
 *   npx tsx scripts/stats.ts                                  # the whole log
 *   npx tsx scripts/stats.ts --from 2026-11-30 --to 2026-12-06
 *   npx tsx scripts/stats.ts --file path/to/other-log.jsonl
 *
 * A "run" is one pass of the checker over one story; the same story (same slug) is often checked
 * several times while it is being written. Dates are the log's `dia` field (the newspaper's day,
 * Europe/Madrid), both ends included. */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { leerHistorialJev, type RegistroJev } from "../src/jev-verificar";

export const DEFAULT_LOG = fileURLToPath(new URL("../data/jev-historial.jsonl", import.meta.url));

export interface Stats {
  from: string;
  to: string;
  runs: number;
  stories: number;
  claims: number;
  supported: number;
  notFound: number;
  contradicted: number;
  /** Stories with at least one run where a claim crossed the block threshold (observation mode: none was stopped). */
  storiesWouldBlock: number;
  sources: number;
  sourcesNotDownloaded: number;
  tokens: number;
  costEur: number;
  /** Stories checked more than once in the range: their first run against their last one. */
  repeated: {
    stories: number;
    contradictedFirst: number;
    contradictedLast: number;
    supportedFirst: number;
    supportedLast: number;
    claimsFirst: number;
    claimsLast: number;
  };
}

/** Reads every valid line of the log, oldest first. */
export function readLog(path: string): RegistroJev[] {
  return leerHistorialJev(path, Number.POSITIVE_INFINITY).sort((a, b) => a.cuando.localeCompare(b.cuando));
}

export function computeStats(entries: readonly RegistroJev[], range: { from?: string; to?: string } = {}): Stats {
  const days = entries.map((e) => e.dia).sort();
  const from = range.from ?? days[0] ?? "";
  const to = range.to ?? days[days.length - 1] ?? "";
  const runs = entries
    .filter((e) => e.dia >= from && e.dia <= to)
    .sort((a, b) => a.cuando.localeCompare(b.cuando));

  const sum = (pick: (e: RegistroJev) => number) => runs.reduce((s, e) => s + (pick(e) || 0), 0);

  const bySlug = new Map<string, RegistroJev[]>();
  for (const e of runs) {
    const list = bySlug.get(e.slug) ?? [];
    list.push(e);
    bySlug.set(e.slug, list);
  }
  const multi = [...bySlug.values()].filter((list) => list.length > 1);
  const first = multi.map((list) => list[0]);
  const last = multi.map((list) => list[list.length - 1]);
  const sumOf = (list: RegistroJev[], pick: (e: RegistroJev) => number) => list.reduce((s, e) => s + (pick(e) || 0), 0);

  return {
    from,
    to,
    runs: runs.length,
    stories: bySlug.size,
    claims: sum((e) => e.total_afirmaciones),
    supported: sum((e) => e.respaldadas),
    notFound: sum((e) => e.sin_mencion),
    contradicted: sum((e) => e.contradichas),
    storiesWouldBlock: new Set(runs.filter((e) => (e.bloqueos?.length ?? 0) > 0).map((e) => e.slug)).size,
    sources: sum((e) => e.fuentes_total),
    sourcesNotDownloaded: sum((e) => e.fuentes_total - e.fuentes_ok),
    tokens: sum((e) => e.tokens),
    costEur: Math.round(sum((e) => e.coste_eur) * 1_000_000) / 1_000_000,
    repeated: {
      stories: multi.length,
      contradictedFirst: sumOf(first, (e) => e.contradichas),
      contradictedLast: sumOf(last, (e) => e.contradichas),
      supportedFirst: sumOf(first, (e) => e.respaldadas),
      supportedLast: sumOf(last, (e) => e.respaldadas),
      claimsFirst: sumOf(first, (e) => e.total_afirmaciones),
      claimsLast: sumOf(last, (e) => e.total_afirmaciones),
    },
  };
}

const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "-");

export function formatStats(s: Stats): string {
  const r = s.repeated;
  return [
    `Range: ${s.from} to ${s.to}`,
    `Runs: ${s.runs}`,
    `Stories: ${s.stories}`,
    `Claims checked: ${s.claims}`,
    `  supported:    ${s.supported} (${pct(s.supported, s.claims)})`,
    `  not found:    ${s.notFound} (${pct(s.notFound, s.claims)})`,
    `  contradicted: ${s.contradicted} (${pct(s.contradicted, s.claims)})`,
    `Stories the block would have stopped: ${s.storiesWouldBlock}`,
    `Sources not downloaded: ${s.sourcesNotDownloaded} of ${s.sources} (${pct(s.sourcesNotDownloaded, s.sources)})`,
    `Cost: EUR ${s.costEur.toFixed(6)} (${s.tokens} input tokens)`,
    `Stories with more than one run: ${r.stories}`,
    `  contradicted, first run -> last run: ${r.contradictedFirst} -> ${r.contradictedLast}`,
    `  supported, first run -> last run:    ${r.supportedFirst} of ${r.claimsFirst} -> ${r.supportedLast} of ${r.claimsLast}`,
  ].join("\n");
}

function parseArgs(argv: string[]): { from?: string; to?: string; file: string } {
  const out: { from?: string; to?: string; file: string } = { file: DEFAULT_LOG };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag === "--from" || flag === "--to") && value) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${flag} expects a date like 2026-11-30, got "${value}"`);
      out[flag === "--from" ? "from" : "to"] = value;
      i++;
    } else if (flag === "--file" && value) {
      out.file = resolve(value);
      i++;
    } else {
      throw new Error(`Unknown argument "${flag}". Usage: stats.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--file log.jsonl]`);
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (!existsSync(args.file)) throw new Error(`Log not found: ${args.file}`);
    console.log(formatStats(computeStats(readLog(args.file), args)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
