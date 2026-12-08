# Measure and tune search quality

In this tutorial you find out how well your search works, and then try to make it better. You
write a short list of questions, each paired with the article that answers it, and a script that
scores the search against that list. Then you change one setting at a time, see what each change
does to the score, find out why a question fails, and fix it with a reranker.

It takes about 25 minutes, plus a few minutes to download the reranking model.

## Before you start

Complete [Build your first hybrid search](/tutorials/getting-started) first. You need its
project folder, with the database and embedding server still running. If you've also done
[Filter results with metadata](/tutorials/metadata-filters), that's fine: the attributes don't
affect anything here.

## Step 1: Add more articles

With six articles that are each about something different, almost any search finds the right
one. Real help centers have articles that overlap: two about billing, two about the account,
several that mention passwords. Add six more articles that overlap with the first six.

Create `more-articles.ts`:

<!-- no-check -->

```ts
import { Chunker, RagIndexer } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const articles = [
  {
    id: "10000000-0000-0000-0000-000000000007",
    title: "Update your billing address",
    body: "The address on your invoices comes from your billing profile. Open the Billing page, choose Billing details, and edit the address. New invoices use the new address; past invoices keep the old one.",
  },
  {
    id: "10000000-0000-0000-0000-000000000008",
    title: "Cancel your subscription",
    body: "To stop future charges, open the Billing page and choose Cancel subscription. You keep access until the end of the current billing cycle. Your projects stay in your account until you delete it.",
  },
  {
    id: "10000000-0000-0000-0000-000000000009",
    title: "Change your email address",
    body: "To sign in with a different email, go to Settings, then Profile, and enter the new address. We send a confirmation link to it, and the change applies once you open the link.",
  },
  {
    id: "10000000-0000-0000-0000-000000000010",
    title: "Unlock your account",
    body: "After five failed sign-in attempts we lock the account for 15 minutes. Wait for the lock to expire, or reset your password to unlock it right away.",
  },
  {
    id: "10000000-0000-0000-0000-000000000011",
    title: "Download invoices",
    body: "Every payment produces an invoice. Open the Billing page and choose Invoices to download any of them as a PDF. Invoices list your billing address and tax ID.",
  },
  {
    id: "10000000-0000-0000-0000-000000000012",
    title: "Invite team members",
    body: "Owners and admins can add people to a workspace. Go to Settings, then Team, and enter their email addresses. Each person gets an invitation that is valid for seven days.",
  },
];

const chunker = new Chunker({ tokenLimit: 256 });
const indexer = new RagIndexer({ tenantId, db, embedder });

for (const article of articles) {
  const chunks = chunker.chunk(`${article.title}\n\n${article.body}`, {
    title: article.title,
    language: "en",
  });
  const count = await indexer.index("article", article.id, chunks, "en");
  console.log(`Indexed "${article.title}" (${count} chunk${count === 1 ? "" : "s"})`);
}

await sql.end();
```

Run it with `bun run more-articles.ts` (or `npx tsx more-articles.ts`):

```text
Indexed "Update your billing address" (1 chunk)
Indexed "Cancel your subscription" (1 chunk)
Indexed "Change your email address" (1 chunk)
Indexed "Unlock your account" (1 chunk)
Indexed "Download invoices" (1 chunk)
Indexed "Invite team members" (1 chunk)
```

The help center now has twelve articles.

## Step 2: Write down what a good answer is

To measure search quality you need questions whose right answer you already know. Write them
the way users ask, not the way the articles are titled: users rarely know the words an article
uses.

Create `eval-set.ts`:

<!-- no-check -->

```ts
// Each case is a question in a user's own words and the article that answers it.
const article = (n: number) => `10000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

export const cases = [
  { query: "i forgot my password", expected: article(1) },
  { query: "pasword reset", expected: article(1) },
  { query: "authenticator app setup", expected: article(2) },
  { query: "ERR-4012", expected: article(3) },
  { query: "my card was declined when paying", expected: article(3) },
  { query: "move to a cheaper plan", expected: article(4) },
  { query: "get a copy of everything I stored", expected: article(5) },
  { query: "close my account for good", expected: article(6) },
  { query: "the address printed on my invoices is wrong", expected: article(7) },
  { query: "stop paying for the service", expected: article(8) },
  { query: "use a new email to log in", expected: article(9) },
  { query: "locked out after too many tries", expected: article(10) },
  { query: "where is the PDF receipt for my payment", expected: article(11) },
  { query: "add a colleague to my workspace", expected: article(12) },
];
```

The list mixes the kinds of question from the first tutorial: an exact code, a typo, and many
paraphrases that share few words with their article. Each case names the article by its source
ID rather than by its text, so the list stays valid if you later change how articles are split
into chunks.

## Step 3: Score the search

Two numbers describe how well the search answers this list:

- **hit@1** counts the questions whose expected article comes first.
- **MRR** (mean reciprocal rank) gives each question `1 / rank` of its expected article, or `0`
  if the article isn't in the results, and averages them. It's `1.0` when every answer comes
  first. An answer in second place counts `0.5`, so MRR also rewards near misses.

Create `evaluate.ts`:

<!-- no-check -->

```ts
import { RagPipeline, type RagSearchOptions } from "pg-hybrid-rag";
import { sql } from "./db";
import { cases } from "./eval-set";
import { db, embedder, tenantId } from "./setup";

const pipeline = new RagPipeline({ tenantId, db, embedder });

async function evaluate(label: string, options: RagSearchOptions = {}) {
  let hits = 0;
  let reciprocalRanks = 0;
  const misses: string[] = [];

  for (const c of cases) {
    const results = await pipeline.search(c.query, { ...options, language: "en", topK: 5 });
    const rank = results.findIndex((r) => r.sourceId === c.expected) + 1; // 0 means not found
    if (rank === 1) hits++;
    if (rank > 0) reciprocalRanks += 1 / rank;
    if (rank !== 1) {
      const where = rank > 0 ? `rank ${rank}` : "not found";
      misses.push(`  "${c.query}": ${where}, top result: ${results[0]?.metadata.title ?? "none"}`);
    }
  }

  const mrr = reciprocalRanks / cases.length;
  console.log(`${label.padEnd(26)} hit@1 ${hits}/${cases.length}  MRR ${mrr.toFixed(3)}`);
  for (const miss of misses) console.log(miss);
}

await evaluate("Default settings");

await sql.end();
```

Run it:

::: code-group

```bash [Bun]
bun run evaluate.ts
```

```bash [Node.js]
npx tsx evaluate.ts
```

:::

```text
Default settings           hit@1 13/14  MRR 0.952
  "close my account for good": rank 3, top result: Unlock your account
```

This is your **baseline**. Thirteen of the fourteen answers come first. The one miss is in third
place, so it adds `1/3` to the total: `(13 + 1/3) / 14 = 0.952`.

Keep the baseline. Every change you try from here on is judged against it.

## Step 4: Find out why a question fails

Each result says which of the three searches found it, where each one ranked it, and the raw
score each one gave it. Use that to see why "close my account for good" misses.

Create `inspect.ts`:

<!-- no-check -->

```ts
import { type LegName, RagPipeline } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const pipeline = new RagPipeline({ tenantId, db, embedder });

const query = process.argv[2] ?? "close my account for good";
const results = await pipeline.search(query, { language: "en", topK: 5 });

console.log(`Results for "${query}":`);
for (const r of results) {
  const legs = Object.entries(r.legRanks ?? {}).map(([leg, rank]) => {
    const score = r.legScores?.[leg as LegName];
    return `${leg} #${rank} (${score?.toFixed(3)})`;
  });
  console.log(`  ${r.score.toFixed(4)}  ${String(r.metadata.title).padEnd(26)} ${legs.join(", ")}`);
}

await sql.end();
```

Run it with `bun run inspect.ts` (or `npx tsx inspect.ts`):

```text
Results for "close my account for good":
  0.0323  Unlock your account        vector #3 (0.821), keyword #1 (0.462)
  0.0164  Cancel your subscription   vector #1 (0.831)
  0.0161  Delete your account        vector #2 (0.828)
  0.0156  Reset your password        vector #4 (0.808)
```

`legRanks` and `legScores` hold, for each search (a **leg**) that found the result, its rank and
its raw score. Here they show two separate problems:

- **The keyword search** found only "Unlock your account". Its text says "we lock the account
  for 15 minutes", which matches two query words in a row, "account for". The other articles
  contain only "account", which scores below the keyword search's threshold. Two searches found
  "Unlock your account", so it collects score from both and wins.
- **The vector search** prefers "Cancel your subscription" over "Delete your account", by
  `0.831` to `0.828`. The embedding model barely tells the two apart.

The full-text search found nothing: it requires every remaining query word, and no article
contains "close", "account" and "good" together.

## Step 5: Change one setting at a time

Now try settings that might help. Change one thing per run, so that you know which change caused
which effect. Add these lines to `evaluate.ts`, after the baseline and before `await sql.end()`:

<!-- no-check -->

```ts
await evaluate("Vector floor 0.85", { vectorMinScore: 0.85 });
await evaluate("Vector floor 0.9", { vectorMinScore: 0.9 });
await evaluate("Vector search only", { keywordWeight: 0, ftsWeight: 0 });
await evaluate("Keyword and full-text only", { vectorWeight: 0 });
await evaluate("Linear fusion", { fusion: "linear" });
```

Run `evaluate.ts` again:

```text
Default settings           hit@1 13/14  MRR 0.952
  "close my account for good": rank 3, top result: Unlock your account
Vector floor 0.85          hit@1 10/14  MRR 0.714
  "move to a cheaper plan": not found, top result: none
  "get a copy of everything I stored": not found, top result: none
  "close my account for good": not found, top result: Unlock your account
  "locked out after too many tries": not found, top result: none
Vector floor 0.9           hit@1 7/14  MRR 0.500
  "move to a cheaper plan": not found, top result: none
  "get a copy of everything I stored": not found, top result: none
  "close my account for good": not found, top result: Unlock your account
  "stop paying for the service": not found, top result: none
  "use a new email to log in": not found, top result: none
  "locked out after too many tries": not found, top result: none
  "where is the PDF receipt for my payment": not found, top result: none
Vector search only         hit@1 13/14  MRR 0.964
  "close my account for good": rank 2, top result: Cancel your subscription
Keyword and full-text only hit@1 7/14  MRR 0.500
  "move to a cheaper plan": not found, top result: none
  "get a copy of everything I stored": not found, top result: none
  "close my account for good": not found, top result: Unlock your account
  "stop paying for the service": not found, top result: none
  "use a new email to log in": not found, top result: none
  "locked out after too many tries": not found, top result: none
  "where is the PDF receipt for my payment": not found, top result: none
Linear fusion              hit@1 13/14  MRR 0.952
  "close my account for good": rank 3, top result: Unlock your account
```

Here's what each change did:

- **`vectorMinScore`** is the lowest similarity the vector search accepts. The default is `0.8`.
  With this model, the least similar article for each of these questions still scores between
  `0.73` and `0.79`, and the expected articles score between `0.81` and `0.90`. The scores sit in
  a narrow band, so raising the floor to `0.85` already drops four expected articles from the
  results, three of which were in first place. At `0.9` the vector search returns almost
  nothing. Other embedding models score on a different scale: check this setting whenever you
  change models.
- **Turning off legs** shows what each one contributes. The keyword and full-text searches alone
  find only seven answers: the other seven questions don't share enough words with their
  articles. The
  vector search alone moves the failing question up to second place, but it isn't a reliable
  fix: a single search has no backup when it gets a query wrong, such as a code or a rare word
  that the embedding model doesn't know.
- **Linear fusion** combines the searches by their scores instead of their ranks. It gave the
  same result as the default on this list.

None of these settings moves "Delete your account" to first place, because the problem is in the
signals themselves: one search is misled by a shared word, and the other can't separate the two
articles. When that happens, you need a model that reads the question and each article together.

## Step 6: Add a reranker

A **reranker** (also called a cross-encoder) takes the question and one candidate text at a time
and scores how well the text answers the question. It's slower than an embedding comparison, so
it only reorders the few candidates that the hybrid search has already found.

Add a reranking service to `docker-compose.yml`, below the `embeddings` service:

```yaml
  reranker:
    image: ghcr.io/huggingface/text-embeddings-inference:cpu-1.9
    command: ["--model-id", "BAAI/bge-reranker-base"]
    ports:
      - "8081:80"
```

Start it:

```bash
docker compose up -d
```

The first start downloads about 1 GB. When this command prints `200`, the reranker is ready:

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8081/health
```

pg-hybrid-rag doesn't call reranking services itself. You give it a `RerankerProvider`: an object
with a `rerank` method that sends the candidates to your service and returns them with new
scores. Create `reranker.ts`:

<!-- no-check -->

```ts
import type { RagResult, RerankerProvider } from "pg-hybrid-rag";

export const reranker: RerankerProvider = {
  async rerank(query, results, topN) {
    const res = await fetch("http://localhost:8081/rerank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, texts: results.map((r) => r.content), truncate: true }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Reranker returned ${res.status}`);
    // The service returns { index, score } for each text, where index points into `texts`.
    const ranked = (await res.json()) as Array<{ index: number; score: number }>;
    const scored: RagResult[] = [];
    for (const r of ranked) {
      const original = results[r.index];
      if (original) scored.push({ ...original, score: r.score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, topN);
  },
};
```

In `evaluate.ts`, import the reranker and pass it to the pipeline:

<!-- no-check -->

```ts
import { reranker } from "./reranker";

const pipeline = new RagPipeline({ tenantId, db, embedder, reranker });
```

A pipeline with a reranker still only uses it when a search asks for it, so the earlier runs
don't change. Add one more line before `await sql.end()`:

<!-- no-check -->

```ts
await evaluate("Reranked", { rerank: true });
```

Run `evaluate.ts` again. The last line is new:

```text
Reranked                   hit@1 14/14  MRR 1.000
```

Every expected article now comes first. If a search with `rerank: true` can't reach the
reranker, the pipeline returns the hybrid results instead, so a reranker outage makes results
worse but doesn't break search. It does this silently unless you pass a `logger` to
`RagPipeline`, which then receives a warning.

## Step 7: Read the result with care

Before you keep a change, check how much evidence you have:

- **One question is a big step on a small list.** With fourteen questions, each one is worth
  about 7 points of hit@1. The reranker fixed exactly one question. That's a real fix for that
  question, but it doesn't prove the reranker helps across all of your users' questions.
- **Look at the margins.** In `inspect.ts`, import the reranker, pass it to the pipeline, and
  add `rerank: true` to the search options. Run it again:

  ```text
  Results for "close my account for good":
    0.0742  Delete your account        vector #2 (0.828)
    0.0613  Unlock your account        vector #3 (0.821), keyword #1 (0.462)
    0.0278  Cancel your subscription   vector #1 (0.831)
    0.0032  Reset your password        vector #4 (0.808)
  ```

  The first column is now the reranker's score, and the legs still show what the hybrid search
  found. "Delete your account" leads "Unlock your account" by a narrow margin, and a slightly
  different wording could flip it.
- **Count the cost.** Reranking adds a model call to every search. Measure the latency on your
  own hardware before you turn it on everywhere.

To trust a change, grow the list. A few dozen real questions from your search logs or support
tickets show large effects; you need more to see small ones. Re-run the whole list whenever you
change the embedding model, the chunking, or the database or extension versions.

## What you learned

- A list of questions with known answers turns "search seems fine" into numbers you can compare.
- hit@1 counts answers in first place; MRR also gives credit for answers lower down.
- `legRanks` and `legScores` show which searches found a result, so you can see why a question
  fails before you change anything.
- `vectorMinScore` must match your embedding model's score range. Too high a floor quietly
  turns off the vector search.
- A reranker can fix questions that no setting can, at the cost of a model call per search.

## Clean up

The next tutorials continue with this project, so keep it running if you plan to do them. When
you're finished, stop the services and delete their data:

```bash
docker compose down -v
```

## Next steps

- Every relevance setting, with guidance for each: [Tune relevance](/how-to/tune-relevance).
- Rerank more candidates and drop unrelated results: [Rerank results](/how-to/rerank).
- Why ranks and scores are fused the way they are:
  [Fusion and reranking](/explanation/fusion-and-reranking).
