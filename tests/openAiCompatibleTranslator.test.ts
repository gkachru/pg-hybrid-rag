import { afterEach, describe, expect, it, mock } from "bun:test";
import {
  OpenAiCompatibleTranslator,
  TranslatorApiError,
  TranslatorResponseError,
} from "../src/adapters/OpenAiCompatibleTranslator.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ctx = { tenantId: "secret-tenant", from: "fr", to: "ar-SA" };

function stub(content: unknown, status = 200) {
  const f = mock(
    async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status }),
  );
  globalThis.fetch = f as unknown as typeof fetch;
  return f;
}

const mk = (overrides = {}) =>
  new OpenAiCompatibleTranslator({ baseUrl: "http://x/v1", model: "m", ...overrides });

describe("OpenAiCompatibleTranslator", () => {
  it("sends the query as the user message and names both languages", async () => {
    const f = stub(" تجوال \n");
    const signal = new AbortController().signal;
    expect(await mk({ apiKey: "k" }).translate("itinérance", { ...ctx, signal })).toBe("تجوال");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("http://x/v1/chat/completions");
    expect(init.signal).toBe(signal);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
    const body = JSON.parse(init.body as string);
    expect(body.temperature).toBe(0);
    expect("max_tokens" in body).toBe(false);
    expect(body.messages[0].content).toContain("from French [fr] into Arabic (Saudi Arabia)");
    expect(body.messages[1]).toEqual({ role: "user", content: "itinérance" });
    expect(init.body as string).not.toContain("secret-tenant");
  });

  it("omits an unknown source language and passes a code without a name through", async () => {
    const f = stub("x");
    await mk({ systemPrompt: "Custom.", maxTokens: 64 }).translate("q", {
      ...ctx,
      from: null,
      to: "not a tag",
    });
    const body = JSON.parse(f.mock.calls[0][1].body as string);
    expect(body.messages[0].content).toBe("Custom.\n\nTranslate into not a tag.");
    expect(body.max_tokens).toBe(64);
  });

  it("throws on an error status and on a response without text", async () => {
    stub("x", 503);
    await expect(mk().translate("q", ctx)).rejects.toBeInstanceOf(TranslatorApiError);
    for (const content of ["  ", null]) {
      stub(content);
      await expect(mk().translate("q", ctx)).rejects.toBeInstanceOf(TranslatorResponseError);
    }
  });

  it("rejects an invalid maxTokens", () => {
    expect(() => mk({ maxTokens: 0 })).toThrow(/positive integer/);
  });
});
