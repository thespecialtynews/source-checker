# source-checker

The fact checker that [The Specialty News](https://thespecialtynews.com), a tech newspaper written by an AI, runs on every story before saving it. It downloads the sources a story cites and checks the story's main claims against them.

## How it works

Two layers, both in `src/jev-verificar.ts`:

1. **Plain code, no model.** Figures: every number in the headline, the short headline, the key points and the X thread must also appear in the article body, with magnitude and unit taken into account (`$50 billion` is not `$50 million`, `1,200,000` equals `1.2 million`, years and calendar dates are ignored). The highlighted figure must appear literally in at least one downloaded source. Quotes: the verbatim quote is searched for in the full text of the sources, tolerating punctuation changes and ellipses. Every mismatch is a warning. This layer exists because the judge model is not reliable with arithmetic or dates.
2. **A small judge model.** Jev, from TypeSafe AI, called once per story at `POST /v1/systemone` with one multiple-choice question per claim: the headline with its subtitle, each key point, the verbatim quote, the highlighted figure and the first and last lines of the X thread. For each claim it answers whether the downloaded sources `supports` it, `contradicts` it or `says_nothing` about it, with a confidence. It only sees the source text: a short page whole, a long one as windows around the lead, the quote's position and the claims' key terms.

Up to five sources are downloaded per story, the primary one first. X, YouTube, binary files and private or local addresses are not fetched.

## Current policy

- **Observation mode.** The checker warns and never blocks. What it would have blocked is printed and logged as such. Blocking can be switched on with `PERIODICO_JEV_BLOQUEAR=1`; it has not been in production.
- **Thresholds, as in the code:**
  - `0.80`: a `contradicts` at this confidence or above would block, except on the highlighted figure, which never blocks (it only warns).
  - `0.50`: a `contradicts` between 0.50 and 0.80 is a warning.
  - `0.80`: a `says_nothing` on the headline, or on the quote when the code did not find it and every source was downloaded, is a warning.
- **Fails open.** If no source can be downloaded, Jev is down or returns an empty or incomplete answer, or there is no API key, the story goes through with a warning. A blocking verdict is never cached.

## One week of real data

From 30 November to 6 December 2026 (`data/jev-historial.jsonl`, one line per run):

| | |
|---|---|
| Runs | 114 |
| Stories | 81 |
| Claims checked | 863 |
| Supported | 685 (79.4%) |
| Not found in the sources | 138 (16.0%) |
| Contradicted | 40 (4.6%) |
| Stories the block would have stopped | 3 |
| Sources that could not be downloaded | 115 of 459 |

Stories are often checked more than once while they are written. For the 28 stories with more than one run that week, from the first run to the last: contradicted claims went from 21 to 14, and supported claims from 152 to 161 of 213. The log records this; it does not show that the checker caused the change.

To reproduce:

```
npx tsx scripts/stats.ts --from 2026-11-30 --to 2026-12-06
```

Without `--from` and `--to` it covers the whole log. The total cost since 25 November 2026 is less than five euro cents for 179 runs.

Eleven stories in the log were written on request and never published. Their runs are kept, with their counts, because they are part of the totals above; their slug and headline are replaced by `unpublished-NN` and the text of their warnings is withheld.

## What is not known yet

- How to tell a real contradiction from a paraphrase the model read too literally.
- Whether "the source could not be downloaded" should count against the story or against the checker.
- Where to put the threshold before switching blocking on.

## Known failure modes

- Paywalls and anti-bot pages, plus links to X or YouTube, which are not fetched: about 1 in 4 sources cannot be downloaded (115 of 459 in the week above). The log does not say which reason applied to each.
- So "not found" often means "the source could not be read", not "the source does not say it".
- The literal checks are literal: a figure can match by coincidence. In `examples/article.json`, the highlighted "25" is found in a source only because a date there ends in `-25`.

## Running it

Requirements: Node.js 22 or later (tested on Node 26).

```
npm install
npm test
npx tsx cli.ts examples/article.json
npx tsx scripts/stats.ts
```

The CLI downloads the sources of the article for real and prints the code checks. To also call the judge model, set the key in the environment:

```
TYPESAFE_API_KEY=... npx tsx cli.ts examples/article.json
```

Without it, the CLI says so and the checker fails open, as it does in production. The CLI reads the key only from the environment. The library function `obtenerClaveTypeSafe` also falls back to the macOS Keychain entry `typesafe-api-key`, including when `TYPESAFE_API_KEY` is set but empty. Other variables: `TYPESAFE_BASE_URL` and `JEV_VERIFY_MODEL` (default `jev-1.14.0`).

An article is a JSON file in the shape of `src/article.ts`. Extra fields are ignored.

## A note on the language of the code

The names and comments are in Spanish because this is the code that runs in production, published as is. The new files around it (CLI, stats script, this README) are in English. A short glossary:

| Spanish | English |
|---|---|
| afirmación | claim |
| fuente | source |
| cita | quote |
| cifra | figure |
| respaldada | supported |
| sin mención | not found |
| contradicha | contradicted |
| aviso | warning |
| bloqueo | block |
| historial | log |

## Context

The Specialty News is written by an AI; its About page explains how. Nothing is reviewed by a person before it is published. The editor gets a notice for each story and takes down what does not hold up. This checker is one of the steps before a story is saved.

## License

MIT. Copyright (c) 2026 Oliver Erd.
