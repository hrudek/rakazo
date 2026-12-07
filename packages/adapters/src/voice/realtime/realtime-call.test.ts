import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mintRealtimeCall,
  RealtimeModelInvalidError,
  realtimeModelValue,
} from "./realtime-call.js";

const KEY = "sk-test-realtime-key-1234567890";

afterEach(() => vi.unstubAllGlobals());

function mint(response: Response, overrides: Partial<Parameters<typeof mintRealtimeCall>[0]> = {}) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  const result = mintRealtimeCall({
    provider: "openai",
    apiKey: KEY,
    model: "gpt-realtime",
    voice: "cedar",
    bot: { name: "Helper", description: "Runs the house." },
    language: "de-DE",
    ...overrides,
  });
  return { fetchMock, result };
}

describe("mintRealtimeCall", () => {
  it("sends the key only to the provider and returns only the ephemeral secret", async () => {
    const { fetchMock, result } = mint(
      Response.json({ value: "ek_abc", expires_at: 1_900_000_000, session: { id: "sess" } }),
    );
    const minted = await result;
    expect(minted).toEqual({
      clientSecret: "ek_abc",
      expiresAt: 1_900_000_000,
      callsUrl: "https://api.openai.com/v1/realtime/calls",
      model: "gpt-realtime",
    });
    expect(JSON.stringify(minted)).not.toContain(KEY);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(init.body).not.toContain(KEY);
    const body = JSON.parse(init.body);
    expect(body.session).toMatchObject({
      type: "realtime",
      model: "gpt-realtime",
      audio: {
        input: {
          transcription: { language: "de" },
          turn_detection: { type: "server_vad", interrupt_response: true, create_response: true },
        },
        output: { voice: "cedar" },
      },
    });
    expect(body.session.tools.map((tool: { name: string }) => tool.name)).toEqual(["ask_bot"]);
    expect(body.session.instructions).toContain('"Helper"');
    expect(body.session.tool_choice).toBe("auto");
    expect(body.session.instructions).toContain("call ask_bot in that same response");
    expect(body.session.tools[0].description).toContain("nothing happens unless you call this");
    expect(body.session.reasoning).toBeUndefined();
  });

  it("falls back to a realtime voice and keeps reasoning minimal on reasoning models", async () => {
    const { fetchMock, result } = mint(Response.json({ value: "ek_abc" }), {
      voice: "onyx",
      model: "gpt-realtime-2.1",
    });
    await result;
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.session.audio.output.voice).toBe("marin");
    expect(body.session.reasoning).toEqual({ effort: "minimal" });
  });

  it("refuses a reply that is not an ephemeral secret", async () => {
    const { result } = mint(Response.json({ value: KEY }));
    await expect(result).rejects.toThrow("no client secret");
  });

  it("reports a rejected key without echoing it", async () => {
    const { result } = mint(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const error = await result.catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(KEY);
  });
});

describe("realtimeModelValue", () => {
  it("turns realtime off with null and picks the default for blank", () => {
    expect(realtimeModelValue("openai", null)).toBeNull();
    expect(realtimeModelValue("openai", "  ")).toBe("gpt-realtime");
    expect(realtimeModelValue("openai", " gpt-realtime-mini ")).toBe("gpt-realtime-mini");
  });

  it.each([
    ["openai", "gpt realtime"],
    ["openai", "../x"],
    ["openai", "x".repeat(65)],
    ["elevenlabs", "gpt-realtime"],
  ])("refuses %s model %j", (provider, model) => {
    expect(() => realtimeModelValue(provider, model)).toThrow(RealtimeModelInvalidError);
  });
});
