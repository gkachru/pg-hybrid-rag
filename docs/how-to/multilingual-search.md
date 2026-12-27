# Search across languages

This guide shows how to search a corpus that holds more than one language: setting the query language, scoping or widening the search across document languages, falling back to other languages, normalizing text, detecting a query's language, and adding a Postgres stemmer for a language the library does not map yet.

For why full-text search works per language while the vector leg can cross languages, see [Language processing](/explanation/language-processing).

## Before you begin

- Index every chunk with its language. `RagIndexer.index()` stamps each row with `chunk.metadata.language`, falling back to the `language` argument. See [Index documents](/how-to/index-documents).
- For cross-language retrieval, use a multilingual embedding model. See [Configure embeddings](/how-to/configure-embeddings).

## Set the query language

Every search needs a query language. Set `language`, or pass a `languages` filter with exactly one entry. `search()` throws before any embedding or database work if neither is set.

```ts
import { RagPipeline } from "pg-hybrid-rag";

declare const pipeline: RagPipeline;

// Query language set explicitly
await pipeline.search("comment changer mon mot de passe", { language: "fr" });

// A single-entry languages filter also sets the query language
await pipeline.search("comment changer mon mot de passe", { languages: ["fr"] });
```

The two options do different jobs:

| Option | What it controls |
| --- | --- |
| `language` | How the query is processed. It selects the Postgres text search config for the full-text leg (`rag_fts_config(language)`), the BM25 partial index when you use `Bm25Fts`, and the pg_bigm keyword path for CJK codes when `cjk: true`. It is also passed to your `Normalizer`, `Segmenter` and filter model. It does not filter documents on its own. |
| `languages` | Which documents are searched. All three legs add `WHERE language = ANY(...)`. A single entry also becomes the query language when `language` is unset. |

## Search one language

Pass the language as a one-entry filter. Only documents indexed with that exact code are searched.

```ts
await pipeline.search("cómo cambiar la contraseña", { languages: ["es"] });
```

Codes are matched exactly. A document indexed as `es-MX` is not returned by `languages: ["es"]`; list every code you index, for example `languages: ["es", "es-MX"]`, and then set `language` too (see below).

::: warning Use codes from the mapped list
The full-text config (`rag_fts_config`), `Bm25Fts` index routing and CJK pg_bigm routing also compare the code exactly, against fixed lists (see [Languages](/reference/languages#language-codes)). A code with an unlisted region or a different case, such as `en-GB`, `pt-BR`, `zh-TW` or `EN`, gets the unstemmed `simple` config, the `simple` BM25 index and the pg_trgm keyword path. `LanguageNormalizer`, `IntlSegmenterAdapter`, the chunker's token-limit sizing and `recommendForLanguage().needsNormalization` use the base code instead (`pt-BR` → `pt`). `recommendForLanguage()` reports `stemming` and `isCjk` for the exact code, the way the database routes it, so `recommendForLanguage("pt-BR").stemming` is `"none"`. Index and search with mapped codes such as `en` or `pt`.
:::

## Search several languages

A multi-entry `languages` filter does not infer a query language, so set `language` as well:

```ts
await pipeline.search("cómo cambiar la contraseña", {
  language: "es",
  languages: ["es", "es-MX", "en"],
});
```

## Search across all languages

Omit `languages` and set `language` to the language of the query:

```ts
await pipeline.search("how do I reset my password", { language: "en" });
```

What each leg contributes across languages:

| Leg | Cross-language behavior |
| --- | --- |
| Vector | Matches documents in other languages when the embedding model is multilingual. |
| Keyword (pg_trgm) | Matches shared character sequences, such as product names, codes and loanwords, in any language. |
| Full-text (`TsvectorFts`) | Parses the query with the query language's config. Matches mainly documents in the same language. |
| Full-text (`Bm25Fts`) | Searches only documents in the query language's BM25 group. See [Use BM25 ranking](/how-to/bm25). |

## Detect the query language

When you do not know the user's language, `detectLanguage(text)` guesses it from the Unicode script:

```ts
import { detectLanguage } from "pg-hybrid-rag";

declare const userLocale: string | undefined;

const language = userLocale ?? detectLanguage(query);
await pipeline.search(query, { language });
```

Know its limits before you rely on it:

- It returns one of `en`, `hi`, `hinglish`, `ar`, `th`, `zh`, `ja`, `ko`.
- It cannot tell apart languages that share a script. Any Latin-script text, and empty text, returns `en`.
- Text that is at least half Han characters, with no kana or Hangul, returns `zh`. Kana means `ja` and Hangul means `ko`, even mixed with Latin text.
- Mixed Devanagari and Latin text returns `hinglish`. No stemmer is mapped to that code, and no document is indexed with it unless you do so. Map it to a code you index (for example `hi`) before you use it as a filter.

Prefer a language you already know, such as the user's locale or the language of the page they are on, and use detection as a fallback. To tell apart languages that share a script, plug in a [language detector](#detect-the-language).

## Fall back to other languages

Use this when users ask in any language but your content exists in only some of them. `fallbackLanguages` searches one language at a time: first the query's own language, then each fallback in order. The search stops at the first language with a good enough match and returns only that language's results.

```ts
const { results, diagnostics } = await pipeline.searchWithDiagnostics(
  "comment activer l'itinérance",
  {
    language: "fr", // or "auto", see below
    fallbackLanguages: ["ar", "en"], // regional first, then global
    vectorMinScore: 0.3,
    minMatch: { vector: 0.5, keyword: 0.9 }, // starting values for bge-m3, see "Set the thresholds"
  },
);

console.log(diagnostics.languageFallback?.matchedLanguage); // "fr", "ar", "en" or null
```

What to expect:

- Results below the threshold are dropped. If French has two good matches and `topK` is 5, you get two results; the search does not top up from Arabic.
- If no language has a match, the result is an empty list.
- Each step uses that language's stemming, normalization, segmentation and index routing.
- A base code covers its regional variants on the [mapped list](/reference/languages#language-codes) (`"es"` searches `es`, `es-ES` and `es-MX`). A regional code covers itself and its base (`"en-US"` searches `en-US` and `en`).
- A regional code that is not on the mapped list is stemmed differently from its base, so it gets its own step first: `"pt-BR"` searches `pt-BR`, then `pt` and `pt-PT`. A base code does not cover such variants: use `["pt", "pt-BR"]` to search both.
- Each extra step adds a database search, and a rerank when `rerank` is on. The query is embedded once unless it is translated.

### Set the thresholds

Vector search always returns its nearest chunks, relevant or not, so `minMatch` is what makes the chain move on. It is required.

| Field | Compared with | Notes |
| --- | --- | --- |
| `reranker` | The reranker's score | When it is set and reranking succeeds, it decides alone. |
| `vector` | Raw cosine similarity | A result passes on `vector` or `keyword`. At least one of the two is required, because they decide when reranking is off or fails. |
| `keyword` | Raw keyword-leg score | A high value such as `0.9` lets exact codes and product names through. |

A result found only by the full-text leg never counts as a match, because full-text scores have no fixed scale.

`fallbackMinMatch` overrides `minMatch`, field by field, for steps in a language other than the query's, and for every step when the query's language is unknown. Set it when you rerank without translating the query: correct matches then get much lower reranker scores across languages. Lowering the `vector` threshold for fallbacks finds more answers too, but lets many more wrong ones through (see the table below).

`vectorMinScore` and `keywordMinScore` still apply first, so they must not be above the thresholds. The default `vectorMinScore` of `0.8` is too high for most embedders here; the search throws if it exceeds `minMatch.vector`.

Starting points for `BAAI/bge-m3` and `BAAI/bge-reranker-v2-m3`:

| Setup | Query's language | Other languages |
| --- | --- | --- |
| With reranking (recommended) | `reranker: 0.5` | `reranker: 0.05` |
| With reranking and a `queryTranslator` | `reranker: 0.5` | `reranker: 0.5` |
| No reranking, encyclopedia-style text | `vector: 0.5` | `vector: 0.5` |
| No reranking, FAQ content with questions indexed | `vector: 0.65` | Not measured |

Without reranking, the thresholds trade missed answers against wrong ones. These figures are for the vector score alone, on 1,190 public questions in six languages, each threshold tuned on one part of the articles and measured on the rest:

| Query's language / other languages | Right, answer in the query's language | Right, answer only in another language | Wrong answer when none exists |
| --- | --- | --- | --- |
| `0.50` / `0.50` | 84% | 52% | 27% |
| `0.53` / `0.51` | 70% | 56% | 20% |
| `0.57` / `0.54` | 60% | 44% | 11% |

::: warning Calibrate on your own content
These values come from small tests on public question-answering data and two FAQ sets. Vector scores separate good matches from bad ones only moderately. In a separate end-to-end test with 203 questions, searches with reranking at `0.5` / `0.05` answered 80% of the questions whose answer was only in another language, and gave a wrong answer to 10% of those the content could not answer. The right value depends on the content. Run a sample of real queries, including some your content cannot answer, and compare `diagnostics.languageFallback.steps[].topScores` between the two groups. Set the thresholds high for that run (for example `vector: 1, reranker: 1`), so that no step matches and every language reports its scores.
:::

### Detect the language

Set `language: "auto"` and give the pipeline a `languageDetector`. The library has no runtime dependencies, so you install the detector. `EldLanguageDetector` wraps the [`eld`](https://www.npmjs.com/package/eld) package (2.1.0 or later):

<!-- no-check -->
```ts
import { eld } from "eld/large";
import { EldLanguageDetector, RagPipeline } from "pg-hybrid-rag";

const pipeline = new RagPipeline({
  tenantId,
  db,
  embedder,
  languageDetector: new EldLanguageDetector({ eld, languages: ["en", "ar", "th", "es"] }),
});

await pipeline.search(query, {
  language: "auto",
  fallbackLanguages: ["ar", "en"],
  vectorMinScore: 0.3,
  minMatch: { vector: 0.5, keyword: 0.9 },
});
```

List only the languages you expect; short queries are easily mistaken for a close language otherwise. When the detector is unsure, as with "iPhone 15", the search starts at the first fallback.

Detection of short queries is never fully reliable. Pass a known `language`, such as the user's locale, whenever you have one. Keep your global language in `fallbackLanguages`, so that a wrong guess still reaches it. Hindi or Arabic typed in Latin letters is detected as some other language, often with high confidence; use your own detector for that.

Any object with a `detect` method works:

```ts
import type { LanguageDetector } from "pg-hybrid-rag";

declare const classify: (text: string) => Promise<{ language: string; confidence: number }>;

const languageDetector: LanguageDetector = {
  async detect(text) {
    const { language, confidence } = await classify(text);
    return confidence > 0.8 ? language : null; // null = unsure
  },
};
```

Return the codes your documents are indexed with: `es`, not `spa`. Detection runs before the first search, so a slow detector delays every `"auto"` query. `languageDetectionTimeoutMs` (default `500`) bounds it.

### Translate the query

With a multilingual embedder the original query already finds content in other languages. A `queryTranslator` improves this: each step in another language then uses the translated query for the embedding, the lexical legs and the reranker. In the end-to-end test above it raised the share of correct fallback answers from 65% to 74% without reranking; with reranking the gain was small (80% to 84%). That test used human translations, so expect less from a machine translator.

```ts
import { OpenAiCompatibleTranslator, RagPipeline } from "pg-hybrid-rag";

declare const apiKey: string;

const pipeline = new RagPipeline({
  tenantId,
  db,
  embedder,
  queryTranslator: new OpenAiCompatibleTranslator({
    baseUrl: "https://api.example.com/v1",
    model: "your-fast-model",
    apiKey,
  }),
  queryTranslationTimeoutMs: 1000, // the default, 500, is too short for many hosted models
});
```

- A translated query is in the language of the content, so its scores are not lower. Do not loosen the threshold for it: with `reranker: 0.05`, translated queries got a wrong answer to 28% of the unanswerable questions, against 14% with `0.5`, for the same share of correct answers.
- It adds one translation call and one embedding call per fallback step, and nothing when the query's own language answers. Steps run one after another, so a search that reaches a second fallback waits for two translations.
- If translation fails or exceeds `queryTranslationTimeoutMs` (default `500`), that step uses the original query and logs a warning.
- Measure your model's latency and set the timeout above it. In a test of 7,200 calls to a small hosted model (Gemini 3.5 Flash Lite through OpenRouter), about one in five finished within 500 ms and 94% within 1,000 ms. With the default timeout, most of those steps would have searched with the original query.
- The user's query text is sent to the translation service. Check that your data policy allows it.
- To use another service, implement `QueryTranslator`: `translate(query, { from, to, signal })` returns the translated text. `from` is `null` when the query's language is unknown.

## Send multilingual results to an LLM

If a language model reads the results and writes the answer, stopping at the first matching language can cost you the answer: a plausible but wrong chunk in the first language ends the chain, and the model never sees the right one. The model can ignore a chunk that doesn't help, but it can't use one that search didn't return.

Instead, take the top results from every language and let the model choose. Run one ordinary search per language, without `fallbackLanguages`:

```ts
import type { RagResult } from "pg-hybrid-rag";

async function searchEachLanguage(question: string, languages: string[], perLanguage = 2) {
  const found = await Promise.all(
    languages.map((language) =>
      pipeline.search(question, {
        language, // this language's stemming and index routing
        languages: [language], // only this language's documents
        topK: perLanguage,
        vectorMinScore: 0.3, // low: the model decides what is relevant
      }),
    ),
  );
  return found.flatMap((results, i) => results.map((result) => ({ language: languages[i], result })));
}

function buildPrompt(question: string, sources: Array<{ language: string; result: RagResult }>) {
  const numbered = sources.map((s, i) => `[${i + 1}] (${s.language}) ${s.result.content}`);
  return `Sources:\n\n${numbered.join("\n\n")}\n\nQuestion: ${question}`;
}

const systemPrompt = `Answer in the language of the question.
Use only the numbered sources, and cite each fact with its source number, like [1].
If sources disagree, prefer the ones listed first.
If the sources do not contain the answer, say that you could not find it.`;

const sources = await searchEachLanguage(query, ["fr", "ar", "en"]); // most preferred first
const prompt = buildPrompt(query, sources);
```

List the languages in order of preference: the user's own language first, then the order you would use for `fallbackLanguages`. The sources keep that order, which is what "prefer the ones listed first" relies on.

How often the chunk with the answer reached the prompt, using the vector score alone on the 1,190 questions above:

| Approach | Answer only in another language |
| --- | --- |
| Stop at the first language with a match (`0.55` / `0.45`) | 69% |
| Top 1 from each of three languages | 92% |
| Top 2 from each | 97% |
| Top 3 from each | 98% |

These were small collections of 60 to 180 passages per language. Expect lower figures on a large one, and raise `perLanguage` if your own evaluation shows misses.

What it costs:

- **More database work and a longer prompt.** Every search queries every language, and the query is embedded once per search. If that matters, wrap your embedder in a small cache.
- **More reliance on the model to say no.** Unrelated chunks always reach it. Test it with questions your content can't answer before you go live. A reranker with `rerankerMinAbsoluteScore` removes most unrelated chunks first; see [Rerank results](/how-to/rerank#drop-unrelated-results).

Use `fallbackLanguages` when people read the search results directly, or when the prompt must stay short. For the prompt, citations and "I don't know" handling step by step, see the tutorial [Answer questions with an LLM](/tutorials/answer-questions-with-an-llm).

## Normalize text for lexical matching

`LanguageNormalizer` folds spelling variants so the keyword and full-text legs match them. It applies Arabic folds (diacritics, tatweel, alef variants, alef maqsura to yeh, taa marbuta to heh, Arabic-Indic digits to ASCII), folds Thai digits and drops the Thai repetition mark ๆ (mai yamok), and applies Unicode NFC to every other language. Because ๆ is dropped from both the indexed text and the query, `อื่นๆ`, `อื่น ๆ` and `อื่น` match each other in the keyword leg. Re-index Thai sources after upgrading so their stored text is normalized the same way.

Pass the same normalizer to the indexer and the pipeline. The indexer applies it to `content_normalized`; the pipeline applies it to the lexical query. Neither the stored `content`, the embedding, nor the reranker input is changed.

```ts
import { LanguageNormalizer, RagIndexer, RagPipeline } from "pg-hybrid-rag";

const normalizer = new LanguageNormalizer();
// Arabic folds can be switched off individually (both default to true):
// new LanguageNormalizer({ foldAlefMaqsura: false, foldTaaMarbuta: false });

const indexer = new RagIndexer({ tenantId, db, embedder, normalizer });
const pipeline = new RagPipeline({ tenantId, db, embedder, normalizer });
```

::: warning Re-index after you add or change a normalizer
Rows indexed earlier keep their old `content_normalized`. Re-index those sources so stored text and queries are folded the same way.
:::

To plug in your own rules, implement the `Normalizer` interface: `normalize(text, language)` returns a string or a promise of one. Return the input unchanged for languages you do not handle, and keep the output deterministic so indexing and querying agree.

### Rewrite the query per search

`RagSearchOptions.normalizer` is a different hook. It runs on every search before stop-word removal, receives the lowercased, punctuation-stripped query, and its output also feeds the embedding and the reranker. Use it for query rewriting such as abbreviation expansion. It must be synchronous. If it returns an empty string, the pipeline keeps the text it had before the call.

```ts
const abbreviations: Record<string, string> = { acct: "account", pwd: "password" };

await pipeline.search("reset acct pwd", {
  language: "en",
  normalizer: {
    normalize: (text) =>
      text
        .split(" ")
        .map((word) => abbreviations[word] ?? word)
        .join(" "),
  },
});
```

## Add a stemmer for a new language

The `rag_fts_config(lang)` SQL function maps language codes to Postgres text search configs. Codes it does not list use `simple`, which lowercases and tokenizes without stemming. The current mapping is in [Languages](/reference/languages). To stem another language that Postgres supports:

1. Check that Postgres has a config for the language:

   ```sql
   SELECT cfgname FROM pg_ts_config ORDER BY cfgname;
   ```

2. Replace the function. Keep every existing mapping and add yours. The body below is the library's current mapping (from `sql/014_arabic_fts.sql`) plus Dutch:

   ```sql
   CREATE OR REPLACE FUNCTION rag_fts_config(lang TEXT) RETURNS regconfig AS $$
   BEGIN
     RETURN CASE
       WHEN lang IN ('en', 'en-US', 'en-IN') THEN 'english'
       WHEN lang IN ('es', 'es-ES', 'es-MX') THEN 'spanish'
       WHEN lang IN ('fr', 'fr-FR')          THEN 'french'
       WHEN lang IN ('de', 'de-DE')          THEN 'german'
       WHEN lang IN ('it', 'it-IT')          THEN 'italian'
       WHEN lang IN ('pt', 'pt-PT')          THEN 'portuguese'
       WHEN lang IN ('ro', 'ro-RO')          THEN 'romanian'
       WHEN lang IN ('ar', 'ar-SA', 'ar-EG') THEN 'arabic'
       WHEN lang IN ('nl', 'nl-NL')          THEN 'dutch'
       ELSE 'simple'
     END;
   END;
   $$ LANGUAGE plpgsql IMMUTABLE;
   ```

3. Rebuild the stored tsvectors for rows in that language. The trigger only runs on insert and update, so existing rows keep their `simple` tsvectors until you do this:

   ```sql
   UPDATE rag_documents
   SET content_tsvector = to_tsvector(rag_fts_config(language), COALESCE(content_normalized, content))
   WHERE language IN ('nl', 'nl-NL');
   ```

   With row-level security enabled, run this as a role that can see every tenant's rows.

4. Search with the new code, for example `{ language: "nl" }`.

::: warning Library upgrades can replace your function
A later library migration that redefines `rag_fts_config` overwrites your version. After each upgrade, check whether a migration touched the function and re-apply your mapping if so.
:::

This changes only the tsvector full-text leg. The `Bm25Fts` partial indexes have fixed language groups, so a new language stays on the unstemmed `simple` BM25 index. `recommendForLanguage(code).stemming` also keeps reporting `"none"` for it.

## Related

- [Search a multilingual help center](/tutorials/multilingual-help-center), a step-by-step tutorial
- [Troubleshoot searches](/how-to/troubleshooting#language-fallback)
- [Search Chinese, Japanese, Korean, and Thai text](/how-to/cjk-and-segmentation)
- [Manage stop words and synonyms](/how-to/stop-words-and-synonyms)
- [Languages reference](/reference/languages)
- [Language processing](/explanation/language-processing)
