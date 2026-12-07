import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArticleFile } from "../src/article";
import {
  buscarCitaEnFuentes,
  construirVentanas,
  costeJevEur,
  crearRegistroJev,
  descargarFuente,
  esUrlNoDescargable,
  evaluarRespuestasJev,
  extraerAfirmaciones,
  formatearResumenJev,
  htmlATexto,
  leerHistorialJev,
  lineaResumenParaArticulo,
  pareceBloqueada,
  registrarHistorialJev,
  resumenPuenteJev,
  resumenQueuedJev,
  terminosDeAfirmaciones,
  verificarArticuloConJev,
  verificarCifrasEnCodigo,
  type ChoiceAnswer,
} from "../src/jev-verificar";

function articuloEjemplo(overrides: Partial<ArticleFile> = {}): ArticleFile {
  return {
    guardado: "https://x.com/acme/status/1234567890",
    origen: "guardado",
    en: {
      slug: "acme-launches-open-weights-model",
      category: "AI",
      title: "Acme launches open-weights model with 42% lower inference cost",
      shortTitle: "Acme cuts inference cost 42%",
      subtitle: "The new release cuts latency in half for enterprise teams",
      excerpt: "Acme released a faster open-weights model aimed at enterprise workloads.",
      intro:
        "Acme announced its latest open-weights model on Tuesday, cutting inference cost by 42% and halving median latency for production API workloads across cloud deployments.",
      keyPoints: [
        "Acme's new model lowers inference cost by 42% compared with v2",
        "Weights ship under the Apache 2.0 license today",
        "Enterprise partners ran pilot deployments across 180 teams",
      ],
      sections: [
        {
          title: "What changed under the hood",
          body:
            'Acme redesigned the attention layer to cut memory bandwidth.\n\n%% 42% | Reported reduction in inference cost over Acme v2\n\n> "We built this release so teams can self-host without paying frontier prices." — Maya Lin, Acme CTO',
        },
        {
          title: "Rollout and availability",
          body:
            "The Apache 2.0 weights are available immediately, following pilot deployments across 180 enterprise engineering teams.",
        },
      ],
      readTime: "4 min read",
      importance: 6,
    },
    es: {
      title: "Acme lanza un modelo abierto",
      shortTitle: "Acme rebaja un 42% la inferencia",
      subtitle: "Reduce el coste un 42%",
      excerpt: "Resumen.",
      intro: "Intro.",
      keyPoints: ["a", "b", "c"],
      sections: [{ title: "s1", body: "b1" }, { title: "s2", body: "b2" }],
    },
    fr: {
      title: "Acme lance un modèle ouvert",
      shortTitle: "Acme réduit l'inférence de 42 %",
      subtitle: "Réduit le coût de 42%",
      excerpt: "Résumé.",
      intro: "Intro.",
      keyPoints: ["a", "b", "c"],
      sections: [{ title: "s1", body: "b1" }, { title: "s2", body: "b2" }],
    },
    hilo: {
      hook: "Acme just dropped an Apache 2.0 model that cuts inference costs by 42%.",
      context: "Context line.",
      reaction: "Reaction line.",
      explainer: "Explainer line.",
      punchy: "180 enterprise teams tested it before public release.",
    },
    diagrama: {
      diagram_type: "flow",
      title: "How Acme serves requests",
      flow_steps: [
        { label: "Prompt", detail: "User request" },
        { label: "Model", detail: "42% cheaper" },
        { label: "Output", detail: "Fast reply" },
      ],
    },
    fuentes: [
      { title: "Acme Blog", url: "https://acme.example.com/blog/open-weights" },
      { title: "Acme Tweet", url: "https://x.com/acme/status/1234567890" },
    ],
    portada: {
      imagen: "https://acme.example.com/hero.jpg",
      pagina: "https://acme.example.com/blog/open-weights",
      fuente: "official-site",
      credito: "Acme",
    },
    ...overrides,
  };
}

describe("lib/jev-verificar (puro)", () => {
  it("limpia HTML quitando scripts, estilos y nav, y decodifica entidades", () => {
    const html = `
      <html><head><style>.a{color:red}</style><script>alert(1)</script></head>
      <body><nav>Menu</nav><article><h1>Acme &amp; Co</h1><p>Cost fell by 42% &mdash; &quot;fast&quot;.</p></article>
      <footer>Copyright</footer></body></html>
    `;
    const txt = htmlATexto(html);
    assert.ok(txt.includes("Acme & Co"));
    assert.ok(txt.includes('42% — "fast".'));
    assert.ok(!txt.includes("alert(1)"));
    assert.ok(!txt.includes("Menu"));
    assert.ok(!txt.includes("Copyright"));
  });

  it("detecta bloqueos Cloudflare/paywall, hosts sociales, binarios y direcciones locales/privadas (SSRF)", () => {
    assert.equal(pareceBloqueada("Just a moment... Verify you are human | Cloudflare", 200), true);
    assert.equal(pareceBloqueada("Too short", 200), true);
    assert.equal(pareceBloqueada("Acme announced a major release today. ".repeat(20), 200), false);
    assert.equal(esUrlNoDescargable("https://x.com/acme/status/123"), true);
    assert.equal(esUrlNoDescargable("https://acme.example.com/paper.pdf"), true);
    assert.equal(esUrlNoDescargable("http://localhost:3000/admin"), true);
    assert.equal(esUrlNoDescargable("http://127.0.0.1/secret"), true);
    assert.equal(esUrlNoDescargable("http://192.168.1.10/status"), true);
    assert.equal(esUrlNoDescargable("http://10.0.0.5/internal"), true);
    assert.equal(esUrlNoDescargable("http://172.20.0.4/api"), true);
    assert.equal(esUrlNoDescargable("http://100.80.1.2/tailnet"), true);
    assert.equal(esUrlNoDescargable("https://server.tail123.ts.net/"), true);
    assert.equal(esUrlNoDescargable("http://[::1]:8080/"), true);
    assert.equal(esUrlNoDescargable("https://acme.example.com/blog/post"), false);
  });

  it("recorta páginas largas manteniendo entradilla, cita literal prioritaria y términos equilibrados", () => {
    const cita = '"We built this release so teams can self-host without paying frontier prices." — Maya Lin';
    const largo =
      "Intro text. " +
      "filler ".repeat(1800) +
      "Apache 2.0 release saves 42% cost. " +
      "filler ".repeat(1800) +
      'Maya Lin said: "We built this release so teams can self-host without paying frontier prices." ' +
      "filler ".repeat(400);
    const hallazgo = buscarCitaEnFuentes(cita, [largo]);
    assert.equal(hallazgo.encontrada, true);
    assert.ok(hallazgo.posicionesPorFuente[0] > 10_000);

    const terminos = terminosDeAfirmaciones(extraerAfirmaciones(articuloEjemplo()));
    assert.ok(terminos.includes("self-host") || terminos.includes("frontier"));

    const recorte = construirVentanas(largo, ["apache"], 250, 3200, [hallazgo.posicionesPorFuente[0]]);
    assert.ok(recorte.length <= 3200);
    assert.ok(recorte.includes("Intro text."));
    assert.ok(recorte.includes("self-host without paying frontier prices"));
  });

  it("extrae titular, puntos clave, cita literal, cifra destacada e hilo", () => {
    const afs = extraerAfirmaciones(articuloEjemplo());
    assert.deepEqual(
      afs.map((x) => x.id),
      ["titular", "punto_1", "punto_2", "punto_3", "cifra", "cita", "hilo_hook", "hilo_punchy"],
    );
  });

  it("comprueba cifras con magnitud/unidad y separadores de miles sin falsos avisos ni falsos silencios", () => {
    // 1) Aviso en 85%, ignora fecha de calendario (November 23) y año simple (2026)
    const a = articuloEjemplo();
    a.en.title = "Acme launches model in 2026 with 85% lower inference cost on November 23";
    const avisos1 = verificarCifrasEnCodigo(a, ["Acme cut inference cost by 42% in benchmarks."]);
    assert.ok(avisos1.some((x) => x.includes("85%")));
    assert.ok(!avisos1.some((x) => x.includes("23")));
    assert.ok(!avisos1.some((x) => x.includes("2026")));
    assert.ok(!avisos1.some((x) => x.includes("42%")));

    // 2) Un dígito + unidad ($5 Billion, 3 Million, €2 Billion) presente en el cuerpo -> 0 falsos avisos
    const b = articuloEjemplo();
    b.en.title = "Startup raises $5 Billion after reaching 3 Million users and €2 Billion revenue";
    b.en.intro = "The company raised $5 billion, reached 3,000,000 users, and hit €2B in annual revenue with 42% savings.";
    b.en.keyPoints = ["Funding reached $5B across global investors"];
    b.hilo = null;
    const avisos2 = verificarCifrasEnCodigo(b, ["42% cost drop"]);
    assert.equal(avisos2.length, 0, `No debía avisar: ${avisos2.join("; ")}`);

    // 3) Confusión de magnitud ($50 Billion vs $50 million), «2,000» vs «2,500», «1,200,000» partido y % vs million
    const c = articuloEjemplo();
    c.en.title = "Firm commits $50 Billion for 2,000 GPUs and 1,200,000 tokens at 42%";
    c.en.intro = "The plan totals $50 million for 2,500 GPUs and 1,200 clusters across 42 million users.";
    c.en.sections = [{ title: "Details", body: "Only $50 million and 2,500 GPUs were confirmed." }];
    c.en.keyPoints = [];
    c.hilo = null;
    const avisos3 = verificarCifrasEnCodigo(c, []);
    assert.ok(avisos3.some((x) => x.includes("$50 Billion")), "Debe pillar $50 Billion vs $50 million");
    assert.ok(avisos3.some((x) => x.includes("2,000")), "Debe pillar 2,000 sin confundirlo con año");
    assert.ok(avisos3.some((x) => x.includes("1,200,000")), "Debe pillar 1,200,000 entero sin partirlo en 1,200 y 000");
    assert.ok(avisos3.some((x) => x.includes("42%")), "Debe pillar 42% frente a 42 million");

    // 4) 1,200,000 equivale a 1.2 million y rango "$50 to $60 billion" cubre "$50 billion"
    const d = articuloEjemplo();
    d.en.title = "Platform serves 1,200,000 devs with $50 Billion budget";
    d.en.shortTitle = "Platform serves 1.2M devs";
    d.en.intro = "The platform now serves 1.2 million developers with between $50 and $60 billion committed.";
    d.en.sections = [{ title: "Details", body: "Confirmed across 1.2 million active accounts." }];
    d.en.keyPoints = [];
    d.hilo = null;
    const avisos4 = verificarCifrasEnCodigo(d, []);
    assert.equal(avisos4.length, 0, `Equivalencias válidas no deben avisar: ${avisos4.join("; ")}`);
  });

  it("la cifra del mini titular (29-11-2026) también tiene que estar en el cuerpo; sin mini titular no se revisa", () => {
    const a = articuloEjemplo();
    a.en.shortTitle = "Acme wants $80M from Apple";
    const avisos = verificarCifrasEnCodigo(a, []);
    assert.ok(avisos.some((x) => x.startsWith("Mini titular:") && x.includes("$80M")), avisos.join("; "));

    assert.ok(!verificarCifrasEnCodigo(articuloEjemplo(), []).some((x) => x.startsWith("Mini titular:")));
    const antiguo = articuloEjemplo();
    antiguo.en.shortTitle = "";
    assert.ok(!verificarCifrasEnCodigo(antiguo, []).some((x) => x.startsWith("Mini titular:")));
  });

  it("las cifras del gancho (29-11-2026) también tienen que estar en el cuerpo; sin gancho no se revisa", () => {
    const cifra = articuloEjemplo();
    cifra.en.hook = { kind: "figure", value: "$80M", label: "is what Acme wants from Apple" };
    assert.ok(verificarCifrasEnCodigo(cifra, []).some((x) => x.startsWith("Gancho:") && x.includes("$80M")));
    const duelo = articuloEjemplo();
    duelo.en.hook = { kind: "duel", a: "Acme", b: "Apple", stake: "A fine of $80M" };
    assert.ok(verificarCifrasEnCodigo(duelo, []).some((x) => x.startsWith("Gancho:") && x.includes("$80M")));
    const cita = articuloEjemplo();
    cita.en.hook = { kind: "quote", text: "We will pay $80M if we must", by: "Acme's CEO" };
    assert.ok(verificarCifrasEnCodigo(cita, []).some((x) => x.startsWith("Gancho:") && x.includes("$80M")));
    assert.ok(!verificarCifrasEnCodigo(articuloEjemplo(), []).some((x) => x.startsWith("Gancho:")));
  });

  it("en modo observación (por defecto) no frena guardar pero registra lo que habría bloqueado; con bloquear=true bloquea excepto cifra", () => {
    const afs = [...extraerAfirmaciones(articuloEjemplo()).slice(0, 4), extraerAfirmaciones(articuloEjemplo())[4]];
    const answers: Record<string, ChoiceAnswer> = {
      titular: { type: "choice", choice: "says_nothing", confidence: 0.88, probabilities: { says_nothing: 0.88, supports: 0.1, contradicts: 0.02 } },
      punto_1: { type: "choice", choice: "contradicts", confidence: 0.84, probabilities: { contradicts: 0.84, says_nothing: 0.1, supports: 0.06 } },
      punto_2: { type: "choice", choice: "contradicts", confidence: 0.7999, probabilities: { contradicts: 0.7999, says_nothing: 0.15, supports: 0.05 } },
      punto_3: { type: "choice", choice: "supports", confidence: 0.93, probabilities: { supports: 0.93, says_nothing: 0.05, contradicts: 0.02 } },
      cifra: { type: "choice", choice: "contradicts", confidence: 0.95, probabilities: { contradicts: 0.95, says_nothing: 0.03, supports: 0.02 } },
    };

    // Modo observación (default): estado = "ok", pero `bloqueos` conserva punto_1 (y NO cifra)
    const obs = evaluarRespuestasJev(afs, answers, 1, 2, ["Acme Tweet"], "jev-1.14.0", 900, [], { bloquear: false });
    assert.equal(obs.estado, "ok");
    assert.equal(obs.bloqueos.length, 1);
    assert.ok(obs.bloqueos[0].includes("Punto clave 1"));
    assert.ok(obs.avisos.some((x) => x.includes("Cifra destacada")), "cifra pasa a aviso suave, nunca bloqueo");
    assert.ok(obs.avisos.some((x) => x.includes("confianza 0.79")), "0.7999 se imprime como 0.79, no 0.80");
    assert.ok(formatearResumenJev(obs).some((l) => l.includes("observación, habría bloqueado")));
    assert.ok(lineaResumenParaArticulo(obs).includes("OK-OBS (1 habrían bloqueado)"));

    // Modo bloqueo activo: estado = "bloqueado" por punto_1, sigue excluyendo cifra del bloqueo
    const bloq = evaluarRespuestasJev(afs, answers, 1, 2, ["Acme Tweet"], "jev-1.14.0", 900, [], { bloquear: true });
    assert.equal(bloq.estado, "bloqueado");
    assert.equal(bloq.bloqueos.length, 1);
    assert.ok(bloq.bloqueos[0].includes("Punto clave 1"));
  });

  it("trata respuestas vacías, parciales o con choice desconocido como estado caído", () => {
    const afs = extraerAfirmaciones(articuloEjemplo()).slice(0, 3);
    const vacia = evaluarRespuestasJev(afs, {}, 1, 1, [], "jev-1.14.0", 500);
    assert.equal(vacia.estado, "caido");
    assert.ok(vacia.error?.includes("faltan 3/3"));

    const parcial = evaluarRespuestasJev(
      afs,
      { titular: { type: "choice", choice: "supports", confidence: 0.9, probabilities: { supports: 0.9 } } },
      1, 1, [], "jev-1.14.0", 500,
    );
    assert.equal(parcial.estado, "caido");
    assert.ok(parcial.error?.includes("faltan 2/3"));

    const rara = evaluarRespuestasJev(
      afs.slice(0, 1),
      { titular: { type: "choice", choice: "maybe", confidence: 0.9, probabilities: { maybe: 0.9 } } },
      1, 1, [], "jev-1.14.0", 500,
    );
    assert.equal(rara.estado, "caido");
    assert.ok(rara.error?.includes("valores no válidos"));
  });

  it("evita falsos avisos en cita literal cuando ya se halló en código o hay fuentes no descargables (como X)", () => {
    const citaAf = extraerAfirmaciones(articuloEjemplo()).filter((x) => x.tipo === "cita");
    const ans: Record<string, ChoiceAnswer> = {
      cita: { type: "choice", choice: "says_nothing", confidence: 1.0, probabilities: { says_nothing: 1.0 } },
    };
    const conFalloX = evaluarRespuestasJev(citaAf, ans, 1, 2, ["Acme Tweet (host no descargable)"], "jev-1.14.0", 300);
    assert.equal(conFalloX.avisos.length, 0);

    const encontradaEnCodigo = evaluarRespuestasJev(citaAf, ans, 1, 1, [], "jev-1.14.0", 300, [], { citaEncontradaEnCodigo: true });
    assert.equal(encontradaEnCodigo.avisos.length, 0);

    const sinFalloNiHallazgo = evaluarRespuestasJev(citaAf, ans, 1, 1, [], "jev-1.14.0", 300, [], { citaEncontradaEnCodigo: false });
    assert.equal(sinFalloNiHallazgo.avisos.length, 1);
    assert.ok(sinFalloNiHallazgo.avisos[0].includes("Cita literal"));
  });
});

describe("lib/jev-verificar (integración con fetch simulado y caché)", () => {
  it("descarga fuentes priorizando `guardado`, llama a Jev una vez y reutiliza caché solo en ok", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsn-jev-"));
    try {
      const cachePath = join(dir, ".jev-cache.json");
      let jevCalls = 0;
      const fetchedUrls: string[] = [];
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/v1/systemone")) {
          jevCalls++;
          const afs = extraerAfirmaciones(articuloEjemplo());
          const answers = Object.fromEntries(
            afs.map((af) => [
              af.id,
              { type: "choice", choice: "supports", confidence: 0.91, probabilities: { supports: 0.91, says_nothing: 0.07, contradicts: 0.02 } },
            ]),
          );
          return new Response(JSON.stringify({ model: "jev-1.14.0", usage: { input_tokens: 1200 }, answers }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          `<html><body><article>${"Acme released an Apache 2.0 open-weights model cutting inference cost by 42% after 180 enterprise pilots. Maya Lin said they built it so teams can self-host without frontier prices. ".repeat(5)}</article></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      };

      // `guardado` descargable con 5 fuentes extra -> `guardado` debe entrar entre las 5 primeras
      const a = articuloEjemplo({
        guardado: "https://primary.example.com/announcement",
        fuentes: [
          { title: "S1", url: "https://s1.example.com/a" },
          { title: "S2", url: "https://s2.example.com/b" },
          { title: "S3", url: "https://s3.example.com/c" },
          { title: "S4", url: "https://s4.example.com/d" },
          { title: "S5", url: "https://s5.example.com/e" },
        ],
      });
      const r1 = await verificarArticuloConJev(a, { cachePath, fetchImpl: fakeFetch, apiKey: "test-key", saltarEnv: true });
      assert.equal(r1.estado, "ok");
      assert.ok(fetchedUrls.includes("https://primary.example.com/announcement"), "`guardado` debe descargarse primero");
      assert.ok(!fetchedUrls.includes("https://s5.example.com/e"), "la sexta fuente se recorta por tope de 5");
      assert.equal(jevCalls, 1);

      // Segunda llamada con mismo contenido -> sale de caché
      const r2 = await verificarArticuloConJev(a, { cachePath, fetchImpl: fakeFetch, apiKey: "test-key", saltarEnv: true });
      assert.equal(r2.estado, "ok");
      assert.equal(r2.desdeCache, true);
      assert.equal(jevCalls, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nunca cachea un veredicto bloqueado ni una respuesta vacía de Jev", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsn-jev-nocache-"));
    try {
      const cachePath = join(dir, ".jev-cache.json");
      let jevCalls = 0;
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/v1/systemone")) {
          jevCalls++;
          const afs = extraerAfirmaciones(articuloEjemplo());
          const answers = Object.fromEntries(
            afs.map((af) => [
              af.id,
              { type: "choice", choice: af.id === "titular" ? "contradicts" : "supports", confidence: 0.92, probabilities: { contradicts: 0.92, supports: 0.05 } },
            ]),
          );
          return new Response(JSON.stringify({ model: "jev-1.14.0", usage: { input_tokens: 900 }, answers }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(`<article>${"Acme released an open-weights model with 42% lower cost. ".repeat(12)}</article>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      };

      const a = articuloEjemplo();
      const b1 = await verificarArticuloConJev(a, { cachePath, fetchImpl: fakeFetch, apiKey: "test-key", saltarEnv: true, bloquear: true });
      const b2 = await verificarArticuloConJev(a, { cachePath, fetchImpl: fakeFetch, apiKey: "test-key", saltarEnv: true, bloquear: true });
      assert.equal(b1.estado, "bloqueado");
      assert.equal(b2.estado, "bloqueado");
      assert.equal(b2.desdeCache, undefined);
      assert.equal(jevCalls, 2, "Un bloqueo nunca debe cachearse");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bloquea redirecciones hacia hosts locales o privados (SSRF)", async () => {
    let llamoLocal = false;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("127.0.0.1")) {
        llamoLocal = true;
        return new Response("SECRET", { status: 200 });
      }
      return new Response("", { status: 302, headers: { location: "http://127.0.0.1:8080/secret" } });
    };
    const d = await descargarFuente("https://acme.example.com/redirect", "Redirect", fakeFetch);
    assert.equal(d.ok, false);
    assert.equal(llamoLocal, false);
    assert.ok(d.motivo?.includes("no permitido"));
  });

  it("no bloquea si todas las fuentes dan 403/paywall, si Jev devuelve 500/vacío o falta la clave (fail-open)", async () => {
    const fake403: typeof fetch = async () => new Response("Forbidden", { status: 403 });
    const res403 = await verificarArticuloConJev(articuloEjemplo(), { fetchImpl: fake403, apiKey: "test-key", saltarEnv: true });
    assert.equal(res403.estado, "sin_fuentes");
    assert.equal(res403.bloqueos.length, 0);

    const fake500: typeof fetch = async (input) => {
      if (String(input).includes("/v1/systemone")) return new Response("Server Error", { status: 500 });
      return new Response(`<article>${"Acme released an open-weights model with 42% lower cost. ".repeat(12)}</article>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    const r500 = await verificarArticuloConJev(articuloEjemplo(), { fetchImpl: fake500, apiKey: "test-key", saltarEnv: true });
    assert.equal(r500.estado, "caido");
    assert.equal(r500.bloqueos.length, 0);

    const fakeEmpty: typeof fetch = async (input) => {
      if (String(input).includes("/v1/systemone")) {
        return new Response(JSON.stringify({ model: "jev-1.14.0", usage: { input_tokens: 100 }, answers: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(`<article>${"Acme released an open-weights model with 42% lower cost. ".repeat(12)}</article>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    const rEmpty = await verificarArticuloConJev(articuloEjemplo(), { fetchImpl: fakeEmpty, apiKey: "test-key", saltarEnv: true });
    assert.equal(rEmpty.estado, "caido");
    assert.equal(rEmpty.bloqueos.length, 0);

    const rNoKey = await verificarArticuloConJev(articuloEjemplo(), { fetchImpl: fake500, apiKey: null, saltarEnv: true });
    assert.equal(rNoKey.estado, "caido");
    assert.equal(rNoKey.bloqueos.length, 0);
  });

  it("registra historial JSONL, resumen del puente sin mezclar auditorías, y tarifa de respaldo para jev-*", () => {
    const dir = mkdtempSync(join(tmpdir(), "tsn-jev-hist-"));
    try {
      const ruta = join(dir, "jev-historial.jsonl");
      const okRes = evaluarRespuestasJev(
        extraerAfirmaciones(articuloEjemplo()).slice(0, 2),
        {
          titular: { type: "choice", choice: "supports", confidence: 0.96, probabilities: { supports: 0.96 } },
          punto_1: { type: "choice", choice: "supports", confidence: 0.91, probabilities: { supports: 0.91 } },
        },
        2, 2, [], "jev-1.14.0", 10_000,
      );
      const bloqRes = evaluarRespuestasJev(
        extraerAfirmaciones(articuloEjemplo()).slice(0, 1),
        {
          titular: { type: "choice", choice: "contradicts", confidence: 0.89, probabilities: { contradicts: 0.89 } },
        },
        1, 1, [], "jev-1.14.0", 5_000, [], { bloquear: true },
      );
      registrarHistorialJev(ruta, crearRegistroJev(okRes, { dia: "2026-11-25", pasada: "manana", slug: "slug-ok", titulo: "Title OK", modo: "seco", cuando: "2026-11-25T09:59:00Z" }));
      registrarHistorialJev(ruta, crearRegistroJev(okRes, { dia: "2026-11-25", pasada: "manana", slug: "slug-ok", titulo: "Title OK", modo: "guardar", cuando: "2026-11-25T10:00:00Z" }));
      registrarHistorialJev(ruta, crearRegistroJev(bloqRes, { dia: "2026-11-25", pasada: "tarde", slug: "slug-bad", titulo: "Title Bad", modo: "seco", cuando: "2026-11-25T16:00:00Z" }));
      registrarHistorialJev(ruta, crearRegistroJev(okRes, { dia: "2026-11-25", pasada: "auditoria", slug: "slug-audit", titulo: "Audit", modo: "verificar", cuando: "2026-11-25T16:05:00Z" }));

      const hist = leerHistorialJev(ruta, 10);
      assert.equal(hist.length, 4);
      assert.equal(hist[0].slug, "slug-audit"); // más reciente primero

      const puente = resumenPuenteJev(hist, "2026-11-25");
      // En `hoy` no entra `verificar` y `slug-ok` (seco + guardar) se deduplica a 1
      assert.equal(puente.hoy.total, 2);
      assert.equal(puente.hoy.ok, 1);
      assert.equal(puente.hoy.bloqueados, 1);
      assert.equal(puente.hoy.tokens, 25_000);
      assert.ok(puente.hoy.costeEur > 0);

      const q = resumenQueuedJev(okRes);
      assert.equal(q.respaldadas, 2);
      assert.equal(q.fuentes_ok, 2);
      assert.ok(lineaResumenParaArticulo(okRes).includes("[Jev jev-1.14.0 · OK 2/2"));

      // Standalone repo: the newspaper's cost ledger (lib/ai-usage) is not here; the same tariff is checked on costeJevEur.
      assert.ok(Math.abs(costeJevEur(1_000_000) - 0.042 * 0.86) < 1e-6);
      assert.ok(readFileSync(ruta, "utf8").includes("slug-ok"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
