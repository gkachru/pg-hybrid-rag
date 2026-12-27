# Answer questions with an LLM

In this tutorial you turn search results into written answers. You run a language model on your
own machine with LM Studio, send it the articles that the search finds, and have it answer with
citations that point back to those articles. Then you make it say "I don't know" when the help
center has no answer, and keep unrelated articles out of the prompt.

It takes about 20 minutes, plus the time to download a model.

## Before you start

You need:

- The project from [Build your first hybrid search](/tutorials/getting-started), with the
  database and embedding server still running.
- The twelve articles from Step 1 of [Measure and tune search quality](/tutorials/measure-search-quality).
- The reranker service and `reranker.ts` from Step 6 of the same tutorial. You use them in
  Step 6 of this one.
- [LM Studio](https://lmstudio.ai), installed. It runs language models locally and serves them
  through an OpenAI-compatible API. You don't need an API key.

This tutorial was tested with the `qwen/qwen3.5-9b` model, a 6.55 GB download. A different model
works too, but its answers will be worded differently from the ones shown here.

## Step 1: Start the model server

Download the model, load it into memory and start LM Studio's local server. You can do this in
the LM Studio app, or with its `lms` command-line tool:

```bash
lms get qwen/qwen3.5-9b
lms load qwen/qwen3.5-9b
lms server start
```

Check that the server is up and the model is loaded:

```bash
curl -s http://localhost:1234/v1/models
```

The response lists `qwen/qwen3.5-9b` among the models.

## Step 2: Call the model from code

The library doesn't call language models; it finds the text you give to one. The call itself is
a plain HTTP request to the OpenAI-compatible chat completions endpoint.

Create `llm.ts`:

```ts
// LM Studio's local server speaks the OpenAI chat completions API.
const LLM_URL = "http://localhost:1234/v1/chat/completions";
const LLM_MODEL = "qwen/qwen3.5-9b";

export type Message = { role: "system" | "user" | "assistant"; content: string };

export async function chat(messages: Message[]): Promise<string> {
  const res = await fetch(LLM_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: LLM_MODEL, messages, temperature: 0 }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`LM Studio returned ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  const answer = body.choices[0]?.message.content;
  if (answer === undefined) throw new Error("LM Studio returned no choices");
  return answer.trim();
}
```

`temperature: 0` makes the model pick its most likely words, so running the same question twice
gives the same answer. That makes the changes in the next steps easier to compare.

## Step 3: Answer a question from the search results

To answer a question, search for it, put the results into the prompt as numbered sources, and
tell the model to use only those sources.

Create `ask.ts`:

<!-- no-check -->

```ts
import { RagPipeline, type RagResult } from "pg-hybrid-rag";
import { sql } from "./db";
import { chat } from "./llm";
import { db, embedder, tenantId } from "./setup";

const pipeline = new RagPipeline({ tenantId, db, embedder });

const SYSTEM_PROMPT = `You answer questions for a help center.
Use only the numbered sources you are given. Cite each fact with its source number, like [1].
If the sources do not contain the answer, reply exactly: I don't know.`;

function buildPrompt(question: string, sources: RagResult[]): string {
  const numbered = sources.map((s, i) => `[${i + 1}] ${s.content}`).join("\n\n");
  return `Sources:\n\n${numbered}\n\nQuestion: ${question}`;
}

const question = process.argv[2] ?? "How long does a password reset link stay valid?";
const sources = await pipeline.search(question, { language: "en", topK: 3 });

const answer = await chat([
  { role: "system", content: SYSTEM_PROMPT },
  { role: "user", content: buildPrompt(question, sources) },
]);

console.log(`Question: ${question}\n`);
console.log(`Answer: ${answer}\n`);
console.log("Sources sent:");
sources.forEach((s, i) => console.log(`  [${i + 1}] ${s.score.toFixed(4)}  ${s.metadata.title}`));

await sql.end();
```

Run it:

```bash
bun run ask.ts
```

```text
Question: How long does a password reset link stay valid?

Answer: A password reset link stays valid for 30 minutes [1].

Sources sent:
  [1] 0.0328  Reset your password
  [2] 0.0161  Unlock your account
  [3] 0.0159  Invite team members
```

The answer comes from the "Reset your password" article, and the model cites it as `[1]`. The
other two sources have nothing to do with the question. The search always returns up to `topK`
results, related or not, and the model ignored them this time. Step 6 keeps them out of the
prompt.

## Step 4: Show which articles the answer cites

The reader of an answer wants to know where it came from. The numbers in the answer point into
the list of sources you sent, so you can turn each one back into an article.

Add a `citations()` function to `ask.ts`, below `buildPrompt()`:

<!-- no-check -->

```ts
// Returns the sources the answer cites, in order, and any citation numbers that match no source.
function citations(answer: string, sources: RagResult[]) {
  const cited: RagResult[] = [];
  const unknown: number[] = [];
  for (const match of answer.matchAll(/\[(\d+)\]/g)) {
    const n = Number(match[1]);
    const source = sources[n - 1];
    if (!source) unknown.push(n);
    else if (!cited.includes(source)) cited.push(source);
  }
  return { cited, unknown };
}
```

Then replace the two lines that print the sources, `console.log("Sources sent:")` and the
`forEach` below it, with:

<!-- no-check -->

```ts
const { cited, unknown } = citations(answer, sources);
console.log(`Sources cited (${cited.length} of ${sources.length} sent):`);
for (const s of cited) console.log(`  ${s.metadata.title}`);
if (unknown.length > 0) console.log(`Citations with no matching source: ${unknown.join(", ")}`);
```

A model can cite a number you never sent, so `citations()` reports those instead of dropping them
silently. If it happens often, the model isn't following the prompt and you should try another
one.

Ask a question that needs two articles:

```bash
bun run ask.ts "How do I download an invoice that shows my new billing address?"
```

```text
Question: How do I download an invoice that shows my new billing address?

Answer: To download an invoice that shows your new billing address, follow these steps:

1.  **Update your billing address first:** Go to the Billing page, choose "Billing details," and edit your address. Note that while future invoices will use the new address, past invoices will keep the old one [1].
2.  **Download the invoice:** Open the Billing page again and choose "Invoices" to download any of them as a PDF. These downloaded invoices list your billing address [2].

Sources cited (2 of 3 sent):
  Update your billing address
  Download invoices
```

The answer combines two articles and cites each one for its own part.

## Step 5: Ask something the help center doesn't cover

None of the twelve articles says how to change the display language. Ask anyway:

```bash
bun run ask.ts "How do I change the display language?"
```

```text
Question: How do I change the display language?

Answer: I don't know.

Sources cited (0 of 2 sent):
```

The model followed the instruction in the system prompt. Without that instruction, a model tends
to write a plausible answer from what it learned in training, which for your product is likely
to be wrong.

Notice that the search still sent two articles, "Change your email address" and "Change your
billing plan". The search returns the closest articles it has, even when none of them is close.
The model was the only thing that stopped them from turning into an answer.

## Step 6: Keep unrelated articles out of the prompt

It's safer to stop unrelated articles before they reach the model. Fewer, better sources also
make the prompt shorter.

Your first thought may be `minRelevance`, which drops results that score below a fraction of the
top result. With `minRelevance: 0.5`, the password question keeps only "Reset your password",
because the other two score about half as much as the top result (0.0161 / 0.0328 = 0.49). But
the display-language question still sends both articles: they score 0.0164 and 0.0161, so the
second is 98% of the first. `minRelevance` compares results with each other, so it can't tell you
that all of them are unrelated.

For that you need a score on a fixed scale. The reranker from
[Measure and tune search quality](/tutorials/measure-search-quality#step-6-add-a-reranker) gives
one: it scores how well each article answers the question. These are its scores for the
questions in this tutorial:

| Question | Article | Reranker score |
|---|---|---|
| How long does a password reset link stay valid? | Reset your password | 0.9908 |
| | Unlock your account | 0.0660 |
| | Invite team members | 0.0028 |
| Can I get back my projects after deleting my account? | Delete your account | 0.9880 |
| | Cancel your subscription | 0.7454 |
| | Unlock your account | 0.0005 |
| How do I change the display language? | Change your email address | 0.0002 |
| | Change your billing plan | 0.0001 |
| How do I download an invoice that shows my new billing address? | Update your billing address | 0.9960 |
| | Download invoices | 0.9956 |
| | Change your email address | 0.0197 |

Every article that answers its question, or is closely related to it, scores 0.7454 or more,
and every other article scores 0.0660 or less. A floor of 0.1 sits between the two groups.

In `ask.ts`, import the reranker and give it to the pipeline:

<!-- no-check -->

```ts
import { reranker } from "./reranker";

const pipeline = new RagPipeline({ tenantId, db, embedder, reranker });
```

Then replace the `search()` call with one that reranks, applies the floor, and doesn't call the
model at all when no article passes it:

<!-- no-check -->

```ts
const sources = await pipeline.search(question, {
  language: "en",
  topK: 3,
  rerank: true,
  rerankerMinAbsoluteScore: 0.1, // drop sources the reranker scores below 0.1
});

if (sources.length === 0) {
  console.log(`Question: ${question}\n`);
  console.log("Answer: I don't know. (No source passed the cutoff, so the model was not called.)");
  await sql.end();
  process.exit(0);
}
```

Run the password and display-language questions again, and one about deleting an account:

```bash
bun run ask.ts "How long does a password reset link stay valid?"
bun run ask.ts "Can I get back my projects after deleting my account?"
bun run ask.ts "How do I change the display language?"
```

```text
Question: How long does a password reset link stay valid?

Answer: A password reset link stays valid for 30 minutes [1].

Sources cited (1 of 1 sent):
  Reset your password

Question: Can I get back my projects after deleting my account?

Answer: No, you cannot get back your projects after deleting your account. Deleting your account removes your projects permanently [1].

Sources cited (1 of 2 sent):
  Delete your account

Question: How do I change the display language?

Answer: I don't know. (No source passed the cutoff, so the model was not called.)
```

The password question now sends one source instead of three. The account question sends two:
"Cancel your subscription" passed the floor because it mentions what happens to your projects,
and the model didn't need it. The display-language question never reaches the model.

## Step 7: Read the result with care

The floor of 0.1 comes from eleven scores for four questions. It's a starting point, not a
setting you can rely on yet. Before you use one in production:

- Choose it from a larger set of questions, like the evaluation set in
  [Measure and tune search quality](/tutorials/measure-search-quality). Too high a floor drops
  articles the answer needs, and the model then says "I don't know" to questions your help
  center does answer.
- Reranker scores depend on the model. These come from `BAAI/bge-reranker-base`; another
  reranker needs its own floor.
- The floor already fails one question from the evaluation set. For "close my account for
  good", the reranker scores "Delete your account", the right article, at 0.0742, so every
  source falls below 0.1 and `ask.ts` answers "I don't know" without calling the model.
- If the reranker fails, the pipeline returns the results without reranking, so the floor
  doesn't apply. It does this silently unless you pass a `logger` to `RagPipeline`. Keep the
  "I don't know" instruction in the prompt as a second line of defense.
- The article text goes into the prompt as is. Anyone who can write an article can put
  instructions in it that the model may follow. Index only content you trust, or treat answers
  from user-written content with the same caution as the content itself.

## What you learned

- The library finds the sources; your code builds the prompt and calls the model. Any
  OpenAI-compatible server, such as LM Studio, works with a plain `fetch`.
- Numbering the sources lets the model cite them, and lets you turn each citation back into an
  article.
- An instruction to say "I don't know" stops the model from answering from its own knowledge
  when the sources don't cover the question.
- `minRelevance` compares results with each other, so it can't detect that all of them are
  unrelated. A reranker floor, `rerankerMinAbsoluteScore`, can.
- When no source passes the floor, skip the model and answer "I don't know" yourself.

## Clean up

To stop the model server and free the memory the model uses:

```bash
lms server stop
lms unload qwen/qwen3.5-9b
```

The next tutorial continues with this project, so keep the database and embedding server
running if you plan to do it. When you're finished, stop the other services and delete their
data:

```bash
docker compose down -v
```

## Next steps

- If your content is in several languages:
  [Send multilingual results to an LLM](/how-to/multilingual-search#send-multilingual-results-to-an-llm).
- How the relative and absolute reranker cutoffs work, and how to choose them:
  [Rerank results](/how-to/rerank#drop-unrelated-results).
- Every search option, including `minRelevance` and the reranking options:
  [RagPipeline reference](/reference/rag-pipeline#search-options).
- How fusion combines the three search legs, and what the reranker adds:
  [Fusion and reranking](/explanation/fusion-and-reranking).
