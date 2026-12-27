# Plug in another chunking library

In this tutorial you index a document with a chunker from another library, Chonkie's
`RecursiveChunker`, instead of the built-in `Chunker`. You wrap it so it returns the chunks the
indexer expects, compare how the two chunkers split the same document, and check which one
finds more answers.

It takes about 15 minutes.

## Before you start

You need the project from [Build your first hybrid search](/tutorials/getting-started), with the
database and embedding server still running. You don't need the articles from the other
tutorials: this one indexes its own document and searches only that document.

This tutorial was tested with `@chonkiejs/core` 0.0.12 and `@chonkiejs/token` 0.0.4. Chonkie
hasn't reached version 1.0, so a later version may change its API.

## Step 1: Install Chonkie

`@chonkiejs/core` contains the chunkers. `@chonkiejs/token` lets them count tokens with a
Hugging Face tokenizer, the same way your embedding model counts them.

::: code-group

```bash [Bun]
bun add @chonkiejs/core @chonkiejs/token
```

```bash [Node.js]
npm install @chonkiejs/core @chonkiejs/token
```

:::

Bun may report that it blocked postinstall scripts for `onnxruntime-node` and `protobufjs`. The
tokenizer in this tutorial works without them.

## Step 2: Write a document

A short article fits in one chunk, so chunking makes no difference to it. Use something longer:
notes from a support call that cover four topics, one per paragraph. Create `call-note.ts`:

<!-- no-check -->

```ts
// Notes from one support call. Each paragraph covers one topic.
export const callNote = [
  "The customer could not sign in after changing their phone. Their authenticator app was on the old phone, so they could not enter a two-factor code. They had already tried the code from their text messages, but text messages are not enabled on their account. We explained that recovery codes let them sign in without the app. Each recovery code works once, and the account came with ten of them. They found their recovery codes in a password manager and signed in with the first one. They then scanned a new QR code under Settings, then Security, to move two-factor authentication to the new phone. We suggested they generate a fresh set of recovery codes, because one of the old ones was now used.",
  "Next, the customer asked why their last invoice showed an old company address. Their company moved offices in March. Invoices take the address from the billing profile at the time they are issued. Nobody had updated the billing profile after the move. We updated the address under Billing details while they watched. Past invoices keep the old address, but every new invoice will use the new one. If they need a corrected copy of an old invoice for their accountant, they can ask support to reissue it. Reissued invoices keep their original number and date.",
  "Finally, the customer wanted to add two colleagues to their workspace. Only owners and admins can invite people, and the customer was an admin. They sent the invitations from Settings, then Team. Each invitation stays valid for seven days, so the colleagues should accept them this week. New members join with the Member role by default. The customer can change a role later from the same Team page. Their plan includes ten seats, and these two colleagues bring them to eight.",
  "Before ending the call, the customer mentioned that exports were slow. Their last data export took almost an hour to arrive. Exports include every project and every invoice, so large workspaces take longer. We prepare the archive in the background and email a download link when it is ready. The link stays valid for 48 hours. We suggested exporting single projects when they only need part of the data, because those exports finish in minutes.",
].join("\n\n");
```

## Step 3: Wrap the chunker

`RagIndexer.index()` doesn't care which chunker you use. It takes an array of `Chunk` objects,
each with the chunk's text as `content`, a zero-based `index` and `metadata`. To use another
chunker, convert its output to that shape.

Create `recursive-chunker.ts`:

<!-- no-check -->

```ts
import { RecursiveChunker, Tokenizer } from "@chonkiejs/core";
import type { Chunk } from "pg-hybrid-rag";

// Count tokens with the embedding model's own tokenizer, so a chunk size of 128 means
// 128 tokens to the model. The first run downloads the tokenizer from Hugging Face.
export const tokenizer = await Tokenizer.create("intfloat/multilingual-e5-small");

const recursive = await RecursiveChunker.create({ chunkSize: 128, tokenizer });

// Chonkie's chunk() is async, so this is an async function that returns the same
// Chunk objects as the built-in Chunker.
export async function chunkRecursive(text: string, metadata: Record<string, string>): Promise<Chunk[]> {
  const pieces = await recursive.chunk(text);
  return pieces.map((piece, index) => ({ content: piece.text.trim(), index, metadata }));
}
```

A few details:

- **The tokenizer.** Without one, `RecursiveChunker` counts characters, so `chunkSize: 128` would
  mean 128 characters. With the embedding model's tokenizer, chunk sizes match what the model
  sees.
- **`trim()`.** Chonkie's chunks join back into the original text exactly, so each chunk ends with
  the space or blank line that followed it. `trim()` removes it.
- **`metadata`.** Every chunk gets the same metadata. Include `language`: the indexer stores it
  with each chunk, and the full-text search uses it to pick the stemming rules.

The library also has a `ChunkingProvider` interface, which the built-in `Chunker` implements.
Its `chunk()` method is synchronous, and `RecursiveChunker.chunk()` returns a promise, so the
wrapper is a plain async function instead. Nothing in the library calls a `ChunkingProvider`, so
you lose nothing. Chonkie's `FastChunker`, `CodeChunker` and `TableChunker` have a synchronous
`chunk()`; you can wrap one of those as a `ChunkingProvider` if you need one.

## Step 4: Compare the chunks

Chunk the note with both chunkers and print each chunk's size and its first and last words.
Both use a limit of 128 tokens. Create `compare-chunks.ts`:

<!-- no-check -->

```ts
import { Chunker } from "pg-hybrid-rag";
import { callNote } from "./call-note";
import { chunkRecursive, tokenizer } from "./recursive-chunker";

const metadata = { title: "Call note", language: "en" };
const builtin = new Chunker({ tokenLimit: 128 }).chunk(callNote, metadata);
const recursive = await chunkRecursive(callNote, metadata);

function show(name: string, chunks: { content: string }[]) {
  console.log(`${name}: ${chunks.length} chunks`);
  chunks.forEach((c, i) => {
    const words = c.content.split(" ");
    const start = words.slice(0, 4).join(" ");
    const end = words.slice(-4).join(" ");
    const tokens = tokenizer.countTokens(c.content);
    console.log(`  #${i}  ${String(tokens).padStart(3)} tokens  ${start} ... ${end}`);
  });
}

show("Built-in Chunker", builtin);
show("Chonkie RecursiveChunker", recursive);
```

Run it:

::: code-group

```bash [Bun]
bun run compare-chunks.ts
```

```bash [Node.js]
npx tsx compare-chunks.ts
```

:::

```text
Built-in Chunker: 8 chunks
  #0   85 tokens  The customer could not ... with ten of them.
  #1   87 tokens  app. Each recovery code ... ones was now used.
  #2   89 tokens  a fresh set of ... details while they watched.
  #3   79 tokens  the move. We updated ... original number and date.
  #4   90 tokens  to reissue it. Reissued ... Member role by default.
  #5   47 tokens  accept them this week. ... bring them to eight.
  #6   89 tokens  plan includes ten seats, ... valid for 48 hours.
  #7   44 tokens  email a download link ... exports finish in minutes.
Chonkie RecursiveChunker: 6 chunks
  #0  103 tokens  The customer could not ... with the first one.
  #1   52 tokens  They then scanned a ... ones was now used.
  #2   93 tokens  Next, the customer asked ... use the new one.
  #3   42 tokens  If they need a ... original number and date.
  #4  102 tokens  Finally, the customer wanted ... bring them to eight.
  #5   98 tokens  Before ending the call, ... exports finish in minutes.
```

The two chunkers split the note differently:

- **The built-in `Chunker` overlaps its chunks.** Each chunk after the first starts with the end
  of the previous one, often in the middle of a sentence ("app. Each recovery code"). It ends a
  chunk at a paragraph end when the next paragraph doesn't fit, but the overlap still carries the
  end of one topic into the next chunk: chunk #2 starts with the end of the recovery-code topic
  and continues with the invoice, and chunks #4 and #6 cross the next two topic changes the same
  way. Paragraphs short enough to fit together share a chunk; none of these four is.
- **The built-in chunks are smaller than the limit.** In token mode, `Chunker` estimates tokens
  from the number of characters and leaves a safety margin, so the largest chunk here is 90
  tokens.
- **`RecursiveChunker` keeps each paragraph together when it fits.** The third and fourth
  paragraphs are under 128 tokens and become one chunk each. The first two are longer, so each is
  split at a sentence boundary. No chunk crosses a topic change, and there's no overlap.

## Step 5: Compare search results

Chunks that look cleaner don't necessarily find more answers. Index the note twice, once with
each chunker, and ask eight questions that the note answers. For each question, check whether
the top search result contains the sentence with the answer.

Create `compare-search.ts`:

<!-- no-check -->

```ts
import { Chunker, RagIndexer, RagPipeline } from "pg-hybrid-rag";
import { callNote } from "./call-note";
import { sql } from "./db";
import { chunkRecursive } from "./recursive-chunker";
import { db, embedder, tenantId } from "./setup";

const noteId = "20000000-0000-0000-0000-000000000001";
const metadata = { title: "Call note", language: "en" };

// Index the same note twice, once per chunker, under two source types.
const indexer = new RagIndexer({ tenantId, db, embedder });
await indexer.index("note-builtin", noteId, new Chunker({ tokenLimit: 128 }).chunk(callNote, metadata), "en");
await indexer.index("note-recursive", noteId, await chunkRecursive(callNote, metadata), "en");

// Each question, with a sentence from the note that answers it.
const questions = [
  { q: "Can I use a recovery code more than once?", answer: "Each recovery code works once" },
  { q: "How do I move two-factor authentication to a new phone?", answer: "scanned a new QR code" },
  { q: "Why does my invoice show our old address?", answer: "Invoices take the address from the billing profile" },
  { q: "Can I get a corrected copy of an old invoice?", answer: "ask support to reissue it" },
  { q: "What role do new members get?", answer: "Member role by default" },
  { q: "How long is a team invitation valid?", answer: "valid for seven days" },
  { q: "How long does the export download link last?", answer: "valid for 48 hours" },
  { q: "Why is my data export slow?", answer: "large workspaces take longer" },
];

// Does the top result contain the answer?
const pipeline = new RagPipeline({ tenantId, db, embedder });
async function answered(sourceType: string, q: string, answer: string) {
  const [top] = await pipeline.search(q, { language: "en", topK: 1, sourceTypes: [sourceType] });
  return top?.content.includes(answer) ? `yes (#${top.chunkIndex})` : `no (#${top?.chunkIndex})`;
}

const totals = { builtin: 0, recursive: 0 };
console.log(`${"Question".padEnd(56)}${"Built-in".padEnd(11)}Recursive`);
for (const { q, answer } of questions) {
  const builtin = await answered("note-builtin", q, answer);
  const recursive = await answered("note-recursive", q, answer);
  if (builtin.startsWith("yes")) totals.builtin++;
  if (recursive.startsWith("yes")) totals.recursive++;
  console.log(`${q.padEnd(56)}${builtin.padEnd(11)}${recursive}`);
}
console.log(`${"Answer in the top result".padEnd(56)}${`${totals.builtin} of 8`.padEnd(11)}${totals.recursive} of 8`);

await sql.end();
```

The `sourceTypes` option limits each search to one copy of the note. Run it with
`bun run compare-search.ts` (or `npx tsx compare-search.ts`):

```text
Question                                                Built-in   Recursive
Can I use a recovery code more than once?               yes (#1)   no (#1)
How do I move two-factor authentication to a new phone? yes (#1)   yes (#1)
Why does my invoice show our old address?               yes (#2)   yes (#2)
Can I get a corrected copy of an old invoice?           yes (#3)   yes (#3)
What role do new members get?                           yes (#5)   yes (#4)
How long is a team invitation valid?                    yes (#4)   yes (#4)
How long does the export download link last?            yes (#6)   yes (#5)
Why is my data export slow?                             yes (#6)   yes (#5)
Answer in the top result                                8 of 8     7 of 8
```

The number in brackets is the chunk the search returned. The two chunkers differ on one
question, "Can I use a recovery code more than once?":

- With `RecursiveChunker`, the answer, "Each recovery code works once", is in chunk #0, among
  sentences about the sign-in problem. The search returned chunk #1, which is about generating
  new recovery codes and doesn't contain the answer.
- With the built-in `Chunker`, the overlap copies that sentence to the start of chunk #1, so the
  chunk about recovery codes contains it.

## Step 6: Read the result with care

The built-in `Chunker` scored one question higher, but that isn't a reason to prefer it:

- **The sample is small.** One document and eight questions can show you how two chunkers
  behave, but a difference of one question can change with a different document or different
  wording.
- **Each chunker has a strength.** Overlap gives a sentence near a chunk boundary a second
  chance to be found, as it did here. Chunks that stay inside one topic make sense on their own,
  which matters when you show a chunk to a user or send it to a language model, as in
  [Answer questions with an LLM](/tutorials/answer-questions-with-an-llm). Built-in chunk #4
  starts with the end of the invoice topic and continues with team invitations.
- **Measure with your own content.** To choose a chunker, index a sample of your documents with
  each one and score them against questions with known answers, as in
  [Measure and tune search quality](/tutorials/measure-search-quality).

When you change chunkers, index every source again. `index()` replaces a source's old chunks,
so you don't need to delete them first.

::: tip Why not a semantic chunker?
Chonkie also has a `SemanticChunker`. It embeds each sentence and splits where neighboring
sentences are least similar. It was tried on this note while this tutorial was written, and none
of the settings tried split the note at all three topic changes. With
`multilingual-e5-small`, and also with `bge-m3`, the two sentences on either side of "Next, the
customer asked…" were more similar to each other than some pairs of sentences within one topic.
A semantic chunker can still suit your content, but check where it splits before you rely on it.
:::

## Step 7: Remove the notes

Remove both copies of the note. Create `remove-notes.ts`:

<!-- no-check -->

```ts
import { RagIndexer } from "pg-hybrid-rag";
import { sql } from "./db";
import { db, embedder, tenantId } from "./setup";

const indexer = new RagIndexer({ tenantId, db, embedder });
for (const sourceType of ["note-builtin", "note-recursive"]) {
  await indexer.deleteSource(sourceType, "20000000-0000-0000-0000-000000000001");
}
console.log("Removed both copies of the call note.");

await sql.end();
```

Run it with `bun run remove-notes.ts` (or `npx tsx remove-notes.ts`):

```text
Removed both copies of the call note.
```

## What you learned

- `RagIndexer.index()` accepts chunks from any chunker. Convert each chunk to a `Chunk` with
  `content`, a zero-based `index` and `metadata` that includes `language`.
- An async chunker needs only an async function around it. A `ChunkingProvider` is optional.
- Give the chunker the embedding model's tokenizer, so its chunk size is measured in the
  model's tokens.
- The built-in `Chunker` splits at paragraph and sentence ends, but its overlap carries the end
  of one topic into the next chunk. `RecursiveChunker` keeps paragraphs and sentences together
  and doesn't overlap.
- Compare chunkers on your own content and questions before you switch, and re-index every
  source when you do.

## Clean up

The next tutorial continues with this project, so keep the services running if you plan to do it.
When you're finished with the project, stop the services and delete their data:

```bash
docker compose down -v
```

## Next steps

- Continue with [Search a multilingual help center](/tutorials/multilingual-help-center), which
  builds on this project.
- Write a chunker of your own, for example one that splits Markdown at headings:
  [Chunk and index documents](/how-to/index-documents#use-your-own-chunker).
- Token mode, overlap and the size guarantees of the built-in `Chunker`:
  [Chunker reference](/reference/chunker).
- Chonkie's other chunkers and their options: the [Chonkie documentation](https://docs.chonkie.ai).
