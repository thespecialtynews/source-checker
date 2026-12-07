import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RegistroJev } from "../src/jev-verificar";
import { computeStats, DEFAULT_LOG, readLog } from "../scripts/stats";

function run(over: Partial<RegistroJev>): RegistroJev {
  return {
    cuando: "2026-12-01T10:00:00.000Z",
    dia: "2026-12-01",
    pasada: "manana",
    modo: "seco",
    slug: "a",
    titulo: "A",
    estado: "ok",
    modelo: "jev-1.14.0",
    tokens: 1000,
    coste_eur: 0.0001,
    fuentes_ok: 3,
    fuentes_total: 4,
    respaldadas: 5,
    total_afirmaciones: 8,
    contradichas: 2,
    sin_mencion: 1,
    bloqueos: [],
    avisos: [],
    ...over,
  };
}

describe("scripts/stats", () => {
  it("adds up the runs in the range and compares each repeated story's first and last run", () => {
    const log = [
      // Out of range: ignored.
      run({ dia: "2026-11-29", cuando: "2026-11-29T10:00:00.000Z", slug: "old" }),
      // Story "a", checked twice; listed last-first on purpose, order comes from `cuando`.
      run({ cuando: "2026-12-01T12:00:00.000Z", slug: "a", respaldadas: 7, contradichas: 0, sin_mencion: 1 }),
      run({ cuando: "2026-12-01T10:00:00.000Z", slug: "a", bloqueos: ["Titular contradice las fuentes"] }),
      // Story "b", once, with every source downloaded.
      run({ dia: "2026-12-02", cuando: "2026-12-02T09:00:00.000Z", slug: "b", fuentes_ok: 4 }),
    ];
    const s = computeStats(log, { from: "2026-11-30", to: "2026-12-06" });
    assert.equal(s.runs, 3);
    assert.equal(s.stories, 2);
    assert.equal(s.claims, 24);
    assert.equal(s.supported, 17);
    assert.equal(s.contradicted, 4);
    assert.equal(s.notFound, 3);
    assert.equal(s.storiesWouldBlock, 1);
    assert.equal(s.sources, 12);
    assert.equal(s.sourcesNotDownloaded, 2);
    assert.deepEqual(s.repeated, {
      stories: 1,
      contradictedFirst: 2,
      contradictedLast: 0,
      supportedFirst: 5,
      supportedLast: 7,
      claimsFirst: 8,
      claimsLast: 8,
    });
  });

  it("gives the README's figures for the week of 30 Nov to 6 Dec 2026 from the real log", () => {
    const s = computeStats(readLog(DEFAULT_LOG), { from: "2026-11-30", to: "2026-12-06" });
    assert.equal(s.runs, 114);
    assert.equal(s.stories, 81);
    assert.equal(s.claims, 863);
    assert.equal(s.supported, 685);
    assert.equal(s.notFound, 138);
    assert.equal(s.contradicted, 40);
    assert.equal(s.storiesWouldBlock, 3);
    assert.equal(s.sourcesNotDownloaded, 115);
    assert.equal(s.sources, 459);
    assert.equal(s.repeated.stories, 28);
    assert.equal(s.repeated.contradictedFirst, 21);
    assert.equal(s.repeated.contradictedLast, 14);
    assert.equal(s.repeated.supportedFirst, 152);
    assert.equal(s.repeated.supportedLast, 161);
    assert.equal(s.repeated.claimsLast, 213);
  });
});
