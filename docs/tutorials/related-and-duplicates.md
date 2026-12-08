# Find related articles and duplicates

In this tutorial you use the embeddings you've already stored for something other than search.
You list related articles for each article, check a new draft against the help center before
it's published, and scan the whole help center for duplicates.

It takes about 15 minutes.

## Before you start

You need the project from [Build your first hybrid search](/tutorials/getting-started), with the
database and embedding server still running, and the twelve articles from Step 1 of
[Measure and tune search quality](/tutorials/measure-search-quality). If you haven't done that
tutorial, do its Step 1 now: it adds six articles that overlap with the first six.

## Step 1: List related articles

Every indexed article already has an embedding. To find articles related to one of them, you
don't need a query: `similarTo()` searches with the article's own stored embedding and returns
the articles closest to it.

Create `related.ts`:

<!-- no-check -->

```ts
import { RagPipeline } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const pipeline = new RagPipeline({ tenantId, db, embedder });

const articles = {
  "Reset your password": "10000000-0000-0000-0000-000000000001",
  "Update your billing address": "10000000-0000-0000-0000-000000000007",
  "Invite team members": "10000000-0000-0000-0000-000000000012",
};

for (const [title, id] of Object.entries(articles)) {
  const related = await pipeline.similarTo({ sourceType: "article", sourceId: id }, { topK: 3 });
  console.log(`Related to "${title}":`);
  for (const r of related) console.log(`  ${r.score.toFixed(3)}  ${r.metadata.title}`);
}

await sql.end();
```

Run it:

::: code-group

```bash [Bun]
bun run related.ts
```

```bash [Node.js]
npx tsx related.ts
```

:::

```text
Related to "Reset your password":
  0.934  Unlock your account
  0.852  Change your email address
  0.842  Cancel your subscription
Related to "Update your billing address":
  0.912  Download invoices
  0.865  Change your email address
  0.855  Change your billing plan
Related to "Invite team members":
  0.834  Reset your password
  0.828  Unlock your account
  0.826  Change your email address
```

A few things to notice:

- **The scores are cosine similarities**, from the vector search alone. Unlike `search()`, there's
  no keyword or full-text search here and no fusion, so a score means the same thing in every
  call.
- **The article itself isn't in its own list.** `similarTo()` leaves out the reference article by
  default. The `excludeSelf` option changes that.
- **The first match is usually good.** "Unlock your account" tells you to reset your password,
  and invoices print the billing address. Further down, the matches get weaker.
- **Every article gets three matches, even when nothing is related.** "Invite team members"
  doesn't have a related article in this help center, but it still gets three.

## Step 2: Set a floor

`similarTo()` has no floor by default: its `vectorMinScore` is `0`, which is why every article
got three matches. Set `vectorMinScore` to drop matches that aren't similar enough. Change the
`similarTo()` call in `related.ts`, and print a line when nothing is left:

<!-- no-check -->

```ts
for (const [title, id] of Object.entries(articles)) {
  const related = await pipeline.similarTo(
    { sourceType: "article", sourceId: id },
    { topK: 3, vectorMinScore: 0.85 },
  );
  console.log(`Related to "${title}":`);
  for (const r of related) console.log(`  ${r.score.toFixed(3)}  ${r.metadata.title}`);
  if (related.length === 0) console.log("  (nothing similar enough)");
}
```

Run it again:

```text
Related to "Reset your password":
  0.934  Unlock your account
  0.852  Change your email address
Related to "Update your billing address":
  0.912  Download invoices
  0.865  Change your email address
  0.855  Change your billing plan
Related to "Invite team members":
  (nothing similar enough)
```

`0.85` suits this embedding model and these articles. As the previous tutorial showed, this model
gives even unrelated text a fairly high score, so its useful range is narrow. Another model needs a
different floor: look at the scores for a few articles you know well before you choose one.

## Step 3: Check a draft before you publish it

Before you publish a new article, check that the help center doesn't already have one that says
the same thing. The draft isn't indexed yet, so there's no stored embedding to start from.
Embed it yourself, and pass the vector to `findNearDuplicates()`.

Create `check-draft.ts`:

<!-- no-check -->

```ts
import { RagPipeline } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const pipeline = new RagPipeline({ tenantId, db, embedder });

const drafts = [
  {
    title: "Forgot your password?",
    body: "On the sign-in page, click Forgot password. You'll get an email with a link to reset it; the link is valid for 30 minutes. A new password needs 12 or more characters.",
  },
  {
    title: "Change the display language",
    body: "To see the app in another language, go to Settings, then Preferences, and pick a language from the list. The change applies the next time a page loads.",
  },
];

for (const draft of drafts) {
  // Embed the draft the same way the indexer embedded the articles.
  const [vector] = await embedder.embedDocuments([`${draft.title}\n\n${draft.body}`]);
  if (!vector) throw new Error("The embedder returned no vector");

  const duplicates = await pipeline.findNearDuplicates({ vector }, { threshold: 0.95 });
  console.log(`Draft "${draft.title}":`);
  for (const d of duplicates) console.log(`  possible duplicate: ${d.metadata.title} (${d.score.toFixed(3)})`);
  if (duplicates.length === 0) console.log("  no duplicates found");
}

await sql.end();
```

Run it with `bun run check-draft.ts` (or `npx tsx check-draft.ts`):

```text
Draft "Forgot your password?":
  possible duplicate: Reset your password (0.972)
Draft "Change the display language":
  no duplicates found
```

The first draft uses different words from "Reset your password", but it says the same things: the
same steps, the same 30-minute link, the same 12-character rule. The second draft is about
something the help center doesn't cover; its closest article scores only `0.821`.

`findNearDuplicates()` returns every article whose best chunk scores at or above `threshold`,
one entry per article. Two details matter here:

- **Embed the draft as a document.** `embedDocuments()` prepares text the same way the indexer
  did when it stored the articles. `embedQuery()` prepares text as a search question instead.
  `OpenAiCompatibleEmbedder` adds a different prefix to each, `passage: ` or `query: `, which
  e5 models such as `multilingual-e5-small` are trained to expect. Embedded with `embedQuery()`,
  the same draft scores `0.928` against "Reset your password" and falls below the threshold.
- **The threshold is a judgment.** Across the twelve articles, the most similar pair of
  *different* articles is "Reset your password" and "Unlock your account" at `0.934`. The rewritten
  draft scores `0.972`. A threshold of `0.95` falls between the two. Find the same two numbers for
  your own content: the closest pair you'd keep, and a pair you'd call duplicates.

## Step 4: Scan the help center for duplicates

Drafts sometimes get published anyway. Publish this one, so there's a duplicate to find. Create
`publish-draft.ts`:

<!-- no-check -->

```ts
import { Chunker, RagIndexer } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const title = "Forgot your password?";
const body =
  "On the sign-in page, click Forgot password. You'll get an email with a link to reset it; the link is valid for 30 minutes. A new password needs 12 or more characters.";

const indexer = new RagIndexer({ tenantId, db, embedder });
const chunks = new Chunker({ tokenLimit: 256 }).chunk(`${title}\n\n${body}`, { title, language: "en" });
await indexer.index("article", "10000000-0000-0000-0000-000000000013", chunks, "en");
console.log(`Published "${title}" as article 13.`);

await sql.end();
```

Run it with `bun run publish-draft.ts` (or `npx tsx publish-draft.ts`):

```text
Published "Forgot your password?" as article 13.
```

Now check every article against the others. `findNearDuplicates()` also accepts an indexed
article as its reference, and never returns the reference article itself. Create
`find-duplicates.ts`:

<!-- no-check -->

```ts
import { RagPipeline } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const pipeline = new RagPipeline({ tenantId, db, embedder });

// List the tenant's articles. In your application, this list comes from your own content store.
const articles = await sql<{ id: string; title: string }[]>`
  SELECT DISTINCT source_id::text AS id, metadata::jsonb ->> 'title' AS title
  FROM rag_documents
  WHERE tenant_id = ${tenantId} AND source_type = 'article'
  ORDER BY id`;

const reported = new Set<string>();
for (const article of articles) {
  const duplicates = await pipeline.findNearDuplicates(
    { sourceType: "article", sourceId: article.id },
    { threshold: 0.95 },
  );
  for (const d of duplicates) {
    const pair = [article.id, d.sourceId].sort().join(" ");
    if (reported.has(pair)) continue; // each pair is found twice, once from each side
    reported.add(pair);
    console.log(`${d.score.toFixed(3)}  "${article.title}" and "${d.metadata.title}"`);
  }
}
console.log(`Checked ${articles.length} articles, found ${reported.size} duplicate pair(s).`);

await sql.end();
```

Run it with `bun run find-duplicates.ts` (or `npx tsx find-duplicates.ts`):

```text
0.972  "Reset your password" and "Forgot your password?"
Checked 13 articles, found 1 duplicate pair(s).
```

The scan runs one search per article, so its cost grows with the size of the help center. For a
large collection, run it as a scheduled job rather than on every change, or check only the
articles that changed since the last run.

The articles in this tutorial each have one chunk. For a longer article, `findNearDuplicates()`
compares each of its chunks (up to the first 20) and keeps each other article's best match. Two
long articles that share a single paragraph can therefore come out as duplicates. Look at the
returned `content` and `chunkIndex` to see which part matched.

## Step 5: Remove the duplicate

Remove the copy, so the help center is back to twelve articles. Create `remove-duplicate.ts`:

<!-- no-check -->

```ts
import { RagIndexer } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const indexer = new RagIndexer({ tenantId, db, embedder });
await indexer.deleteSource("article", "10000000-0000-0000-0000-000000000013");
console.log("Removed the duplicate article.");

await sql.end();
```

Run it, then run the scan again:

```bash
bun run remove-duplicate.ts
bun run find-duplicates.ts
```

```text
Removed the duplicate article.
Checked 12 articles, found 0 duplicate pair(s).
```

`deleteSource()` removes every chunk of the article.

## What you learned

- `similarTo()` finds the articles closest to an indexed one, using its stored embeddings. No
  query and no new embedding are needed.
- These calls use the vector search alone, so their scores are cosine similarities that you can
  compare from one call to the next.
- `vectorMinScore` stops weak matches from showing up as "related".
- `findNearDuplicates()` takes either a vector or an indexed article, and returns one entry per
  article above a threshold.
- Embed new text with `embedDocuments()` when you compare it with indexed articles.
- Choose a duplicate threshold from your own content: between the closest pair you'd keep and a
  pair you'd call duplicates.

## Clean up

The next tutorial continues with this project, so keep it running if you plan to do it. When
you're finished, stop the services and delete their data:

```bash
docker compose down -v
```

## Next steps

- Every option of `similarTo()`, `searchByVector()` and `findNearDuplicates()`, including the
  `"mean"` and `"first"` reference modes for long articles:
  [RagPipeline reference](/reference/rag-pipeline#similarto).
- Copy the stored embeddings out of the database for your own analysis:
  [Export vectors](/how-to/export-vectors).
