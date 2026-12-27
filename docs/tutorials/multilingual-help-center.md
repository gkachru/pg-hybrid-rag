# Search a multilingual help center

In this tutorial you search a help center that is mostly in English, with a few articles
translated into Spanish. People ask in Spanish, in Portuguese, or with just an error code. You
detect the language of each question, search that language first, and fall back to the others in
order. You also choose the score that decides whether a language has an answer.

It takes about 20 minutes.

## Before you start

You need:

- The project from [Build your first hybrid search](/tutorials/getting-started), with the
  database and embedding server still running.
- The twelve articles from Step 1 of [Measure and tune search quality](/tutorials/measure-search-quality),
  and the reranker service and `reranker.ts` from Step 6 of the same tutorial.
- A version of pg-hybrid-rag later than 0.7.0. Language fallback isn't in 0.7.0.

If you did [Plug in another chunking library](/tutorials/plug-in-a-chunking-library), make sure
you removed its notes in Step 7, or your results will differ from the ones shown here.

## Step 1: Add the Spanish articles

Three of the twelve articles have a Spanish version. Create `translated-articles.ts`:

<!-- no-check -->

```ts
import { Chunker, RagIndexer } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const articles = [
  {
    id: "20000000-0000-0000-0000-000000000001",
    title: "Restablecer la contraseña",
    body: "Si olvidaste tu contraseña, abre la página de inicio de sesión y elige Olvidé mi contraseña. Te enviamos por correo un enlace que caduca a los 30 minutos. La contraseña debe tener al menos 12 caracteres.",
  },
  {
    id: "20000000-0000-0000-0000-000000000008",
    title: "Cancelar la suscripción",
    body: "Para detener los cobros futuros, abre la página Facturación y elige Cancelar suscripción. Conservas el acceso hasta el final del ciclo de facturación actual.",
  },
  {
    id: "20000000-0000-0000-0000-000000000011",
    title: "Descargar facturas",
    body: "Cada pago genera una factura. Abre la página Facturación y elige Facturas para descargar cualquiera de ellas en PDF.",
  },
];

const chunker = new Chunker({ tokenLimit: 256 });
const indexer = new RagIndexer({ tenantId, db, embedder });

for (const article of articles) {
  const chunks = chunker.chunk(`${article.title}\n\n${article.body}`, {
    title: article.title,
    language: "es",
  });
  const count = await indexer.index("article", article.id, chunks, "es");
  console.log(`Indexed "${article.title}" (${count} chunk${count === 1 ? "" : "s"})`);
}

await sql.end();
```

Run it with `bun run translated-articles.ts` (or `npx tsx translated-articles.ts`):

```text
Indexed "Restablecer la contraseña" (1 chunk)
Indexed "Cancelar la suscripción" (1 chunk)
Indexed "Descargar facturas" (1 chunk)
```

Two details matter here:

- **The language is `"es"`**, both in the chunk metadata and in the `index()` call. It selects the
  Spanish word rules, and it's the code you search for later.
- **Each translation has its own source ID.** Indexing a source replaces its old chunks, so
  reusing the English article's ID would delete the English version.

## Step 2: Install a language detector

The library has no dependencies, so it doesn't include a language detector. You choose one and
pass it in. This tutorial uses [`eld`](https://www.npmjs.com/package/eld), which runs in your own
process and needs no API:

::: code-group

```bash [Bun]
bun add eld
```

```bash [Node.js]
npm install eld
```

:::

Create `languages.ts`, a pipeline that has both the detector and the reranker:

<!-- no-check -->

```ts
import { eld } from "eld/large";
import { EldLanguageDetector, RagPipeline } from "pg-hybrid-rag";
import { reranker } from "./reranker";
import { db, embedder, tenantId } from "./setup";

export const pipeline = new RagPipeline({
  tenantId,
  db,
  embedder,
  reranker,
  languageDetector: new EldLanguageDetector({ eld, languages: ["en", "es", "pt"] }),
  logger: { info: () => {}, warn: (details, message) => console.warn(message, details) },
});
```

`languages: ["en", "es", "pt"]` limits the detector to the languages you expect. Short questions
give it little to work with, and fewer choices mean fewer mistakes.

The `logger` prints a warning if the detector or the reranker fails. The search carries on
without them, so you wouldn't notice otherwise.

## Step 3: See what an ordinary search does

Before you add the fallback, look at the two choices you have without it: search every article,
or only the Spanish ones. Create `ordinary.ts`:

<!-- no-check -->

```ts
import { sql } from "./db";
import { pipeline } from "./languages";

const question = process.argv[2] ?? "¿Cómo descargo una factura?";

for (const languages of [undefined, ["es"]]) {
  const results = await pipeline.search(question, { language: "es", languages, topK: 3 });
  console.log(languages ? "Spanish articles only:" : "All articles:");
  for (const r of results) console.log(`  ${r.metadata.language}  ${r.metadata.title}`);
}

await sql.end();
```

Ask how to change your email address, which only an English article explains:

```bash
bun run ordinary.ts "¿Cómo cambio mi dirección de correo electrónico?"
```

```text
All articles:
  en  Change your email address
  es  Restablecer la contraseña
  es  Cancelar la suscripción
Spanish articles only:
  es  Restablecer la contraseña
  es  Cancelar la suscripción
  es  Descargar facturas
```

Neither is what you want. Searching everything finds the right article, because the embedding
model understands both languages, but it mixes languages and adds two unrelated articles.
Searching only Spanish returns three articles that don't answer the question.

You want Spanish when Spanish has the answer, and English when it doesn't. For that, the search
needs a way to tell an answer from the nearest unrelated article.

## Step 4: Look at the scores

The reranker scores how well an article answers a question, on a scale from 0 to 1. Print its
best score in each language, for questions the help center can answer and for some it can't.

Create `scores.ts`:

<!-- no-check -->

```ts
import { sql } from "./db";
import { pipeline } from "./languages";

const questions = [
  // Answered in the help center
  "¿Cómo descargo una factura?",
  "¿Cómo cambio mi dirección de correo electrónico?",
  "¿Cómo invito a un compañero a mi equipo?",
  "Como faço para cancelar minha assinatura?",
  "Como exporto os meus dados?",
  "ERR-4012",
  // Not answered anywhere
  "¿Cómo cambio el idioma de la aplicación?",
  "Como mudo o idioma do aplicativo?",
];

for (const question of questions) {
  const { diagnostics } = await pipeline.searchWithDiagnostics(question, {
    language: "auto",
    fallbackLanguages: ["es", "en"],
    rerank: true,
    minMatch: { vector: 2, reranker: 2 }, // out of reach, so every language is searched
  });
  const fallback = diagnostics.languageFallback;
  console.log(`${question} (${fallback?.queryLanguage ?? "language unknown"})`);
  for (const step of fallback?.steps ?? []) {
    const score = step.topScores.reranker;
    console.log(`  ${step.language}  ${score === undefined ? "nothing found" : score.toFixed(4)}`);
  }
}

await sql.end();
```

`fallbackLanguages` lists the languages to try after the question's own. Normally the search
stops at the first language with a match. `minMatch` sets the score a match needs, and a score of
2 is impossible, so here every language is searched and reports its best score.

```bash
bun run scores.ts
```

```text
¿Cómo descargo una factura? (es)
  es  0.9871
  en  0.0007
¿Cómo cambio mi dirección de correo electrónico? (es)
  es  0.0629
  en  0.8583
¿Cómo invito a un compañero a mi equipo? (es)
  es  nothing found
  en  0.0144
Como faço para cancelar minha assinatura? (pt)
  pt  nothing found
  es  0.8543
  en  0.9837
Como exporto os meus dados? (pt)
  pt  nothing found
  es  0.0007
  en  0.0004
ERR-4012 (language unknown)
  es  nothing found
  en  0.9998
¿Cómo cambio el idioma de la aplicación? (es)
  es  0.0000
  en  nothing found
Como mudo o idioma do aplicativo? (pt)
  pt  nothing found
  es  0.0000
  en  nothing found
```

Read it in two parts:

- **In the question's own language**, the right article scores 0.9871 (the invoice question), and
  the best wrong one 0.0629 (the email question). A threshold of 0.5 separates them easily.
- **In another language**, right articles can score much lower. "Invite team members" is the right
  answer to the third question and scores only 0.0144. A threshold of 0.5 would reject it.

That's why there are two thresholds. Here, 0.01 for other languages accepts the right article at
0.0144 and rejects the wrong ones, which score 0.0007 or less.

One question has no good threshold. "Como exporto os meus dados?" asks how to export your data,
and there is an English article about that, but the reranker gives it 0.0004. Step 6 comes back
to this.

## Step 5: Search with fallback

Create `ask-any-language.ts`, with the two thresholds:

<!-- no-check -->

```ts
import { sql } from "./db";
import { pipeline } from "./languages";

const question = process.argv[2] ?? "¿Cómo descargo una factura?";

const { results, diagnostics } = await pipeline.searchWithDiagnostics(question, {
  language: "auto", // ask the detector
  fallbackLanguages: ["es", "en"], // then Spanish, then English
  topK: 3,
  rerank: true,
  minMatch: { reranker: 0.5, vector: 0.85 }, // in the question's own language
  fallbackMinMatch: { reranker: 0.01 }, // in any other language
});

const fallback = diagnostics.languageFallback;
console.log(question);
console.log(`  question language: ${fallback?.queryLanguage ?? "unknown"}`);
console.log(`  searched: ${fallback?.steps.map((step) => step.language).join(", ")}`);
console.log(`  answered in: ${fallback?.matchedLanguage ?? "no language"}`);
for (const r of results) console.log(`  ${r.score.toFixed(4)}  ${r.metadata.title}`);

await sql.end();
```

The `vector: 0.85` threshold is the backup for when the reranker is down. It compares the
embedding similarity, which separates right from wrong less reliably.

Start with a question that has a Spanish answer:

```bash
bun run ask-any-language.ts "¿Cómo descargo una factura?"
```

```text
¿Cómo descargo una factura?
  question language: es
  searched: es
  answered in: es
  0.9871  Descargar facturas
```

Spanish has a match, so English is never searched. Now try the others:

```bash
bun run ask-any-language.ts "¿Cómo cambio mi dirección de correo electrónico?"
bun run ask-any-language.ts "Como faço para cancelar minha assinatura?"
bun run ask-any-language.ts "ERR-4012"
bun run ask-any-language.ts "¿Cómo cambio el idioma de la aplicación?"
```

```text
¿Cómo cambio mi dirección de correo electrónico?
  question language: es
  searched: es, en
  answered in: en
  0.8583  Change your email address
  0.0713  Update your billing address
Como faço para cancelar minha assinatura?
  question language: pt
  searched: pt, es
  answered in: es
  0.8543  Cancelar la suscripción
  0.0140  Restablecer la contraseña
ERR-4012
  question language: unknown
  searched: es, en
  answered in: en
  0.9998  Error ERR-4012 during checkout
¿Cómo cambio el idioma de la aplicación?
  question language: es
  searched: es, en
  answered in: no language
```

- **The email question** finds no Spanish article above 0.5, so the search moves on to English.
- **The Portuguese question** finds no Portuguese articles at all. Spanish is next in the list,
  and a Portuguese speaker is likely to follow it more easily than English.
- **The error code** has no language. The detector says so instead of guessing, and the search
  starts at the first fallback.
- **The display-language question** has no answer in the help center, and the search returns
  nothing. Your application can now say "we couldn't find an answer" instead of showing an
  unrelated article.

The low threshold has a price: in the second and third results, an unrelated article also passes
0.01. The right one is still first by a wide margin. To drop the rest, add
`rerankerMinRelativeScore: 0.1`, which removes results below a tenth of the best score.

## Step 6: Read the result with care

Ask the question that had no good threshold:

```bash
bun run ask-any-language.ts "Como exporto os meus dados?"
```

```text
Como exporto os meus dados?
  question language: pt
  searched: pt, es, en
  answered in: no language
```

The English article "Export your data" answers this, and the search missed it. Lowering the
threshold to 0.0004 would let almost anything through. Better options are:

- **Use a reranker trained for more languages.** `BAAI/bge-reranker-base`, used here because it's
  small, was trained mainly on Chinese and English. `BAAI/bge-reranker-v2-m3` is a multilingual
  model, but it needs far more memory and is best run on a GPU.
- **Translate the question** before each fallback search. See
  [Translate the query](/how-to/multilingual-search#translate-the-query).
- **Translate the article**, if many people ask in that language.

Before you use thresholds like these in production:

- Choose them from more questions. The value 0.01 rests on a single right answer at 0.0144.
  Include questions your content can't answer, as you did here.
- Choose them again when you change the reranker. Every model has its own scale.
- Pass the user's language when you know it, for example from their account settings, instead of
  `"auto"`. Detection of short questions is never fully reliable.

## What you learned

- `fallbackLanguages` searches one language at a time and stops at the first one with a match.
- `minMatch` decides what a match is. `fallbackMinMatch` sets a lower bar for other languages,
  where right answers get lower scores.
- Setting the thresholds out of reach shows the best score in every language, which is how you
  choose them.
- A detector can answer "unknown", and the search then starts at the first fallback.
- When no language has a match, the result is empty instead of wrong.

## Clean up

When you're finished, stop the services and delete their data:

```bash
docker compose down -v
```

## Next steps

- All the options, starting thresholds for other models, and translation:
  [Fall back to other languages](/how-to/multilingual-search#fall-back-to-other-languages).
- If a language model reads the results, search every language instead of stopping at the first:
  [Send multilingual results to an LLM](/how-to/multilingual-search#send-multilingual-results-to-an-llm).
- When the wrong language answers, or none does:
  [Troubleshoot searches](/how-to/troubleshooting#language-fallback).
