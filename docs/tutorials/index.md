# Tutorials

Tutorials are lessons. Each one takes you from an empty folder to a working result, one step
at a time, and explains just enough to keep you moving. Follow them in order.

| Tutorial | You will | Time |
|---|---|---|
| [Build your first hybrid search](/tutorials/getting-started) | Run PostgreSQL and an embedding server locally, create the schema, index six articles and search them. | About 20 minutes |
| [Filter results with metadata](/tutorials/metadata-filters) | Attach typed attributes to the articles, filter searches by category, date and plan, and inspect the tenant's metadata catalog. | About 15 minutes |
| [Measure and tune search quality](/tutorials/measure-search-quality) | Score the search against questions with known answers, find out why a question fails, compare settings, and fix the failure with a reranker. | About 25 minutes |
| [Find related articles and duplicates](/tutorials/related-and-duplicates) | List related articles from stored embeddings, check a draft for duplicates before publishing, and scan the help center for duplicate pairs. | About 15 minutes |
| [Answer questions with an LLM](/tutorials/answer-questions-with-an-llm) | Run a language model locally with LM Studio, answer questions from the search results with citations, and keep unrelated articles out of the prompt. | About 20 minutes, plus a model download |
| [Plug in another chunking library](/tutorials/plug-in-a-chunking-library) | Index a document with Chonkie's `RecursiveChunker`, compare its chunks with the built-in `Chunker`, and check which one finds more answers. | About 15 minutes |
| [Search a multilingual help center](/tutorials/multilingual-help-center) | Detect the language of a question, search that language first, fall back to others in order, and choose the score that counts as a match. | About 20 minutes |

Every tutorial runs entirely on your machine with Docker or Podman, and the LLM tutorial also uses
LM Studio. You don't need an API key.

When you've finished, the [how-to guides](/how-to/) cover the tasks you'll meet when you use
the library in your own application.
