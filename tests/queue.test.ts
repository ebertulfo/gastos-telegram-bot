import { describe, expect, it, vi, beforeEach } from "vitest";
import { handleParseQueueBatch } from "../src/queue";
import type { Env, ParseQueueMessage } from "../src/types";

// Mock the SDK
vi.mock("@openai/agents", () => {
  // Create a mock stream that yields events and has completed/finalOutput/rawResponses
  function createMockStream() {
    const events: any[] = [];
    return {
      [Symbol.asyncIterator]: async function* () {
        for (const event of events) {
          yield event;
        }
      },
      completed: Promise.resolve(),
      finalOutput: "Logged: PHP 150.00 | Food | lunch",
      rawResponses: [{ usage: { totalTokens: 500 } }],
    };
  }

  return {
    run: vi.fn().mockImplementation(() => Promise.resolve(createMockStream())),
    setDefaultModelProvider: vi.fn(),
    getGlobalTraceProvider: vi.fn(() => ({
      forceFlush: vi.fn().mockResolvedValue(undefined),
    })),
    addTraceProcessor: vi.fn(),
  };
});

vi.mock("@openai/agents-openai", () => ({
  OpenAIProvider: vi.fn(),
}));

// Mock agent creation
vi.mock("../src/ai/agent", () => ({
  createGastosAgent: vi.fn(() => ({ name: "gastos" })),
}));

// Mock session
vi.mock("../src/ai/session", () => ({
  D1Session: vi.fn().mockImplementation(() => ({})),
}));

// Mock Telegram to prevent real network calls
vi.mock("../src/telegram/messages", () => ({
  sendTelegramChatMessage: vi.fn().mockResolvedValue(undefined),
  sendChatAction: vi.fn().mockResolvedValue(undefined),
  sendMessageDraft: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/telegram/streaming", () => ({
  StreamingReplyManager: vi.fn().mockImplementation(() => ({
    started: false,
    sendDraft: vi.fn().mockResolvedValue(undefined),
    appendText: vi.fn().mockResolvedValue(undefined),
    finalize: vi.fn().mockResolvedValue(undefined),
  })),
  getToolStatusText: vi.fn().mockReturnValue("Working on it..."),
}));

// Mock quotas
vi.mock("../src/db/quotas", () => ({
  checkAndRefreshTokenQuota: vi.fn().mockResolvedValue(true),
  incrementTokenUsage: vi.fn().mockResolvedValue(undefined),
}));

const userMockState = vi.hoisted(() => ({
  currentUser: {
    id: 7,
    telegram_user_id: 7,
    telegram_chat_id: 12345,
    timezone: "Asia/Manila" as string | null,
    currency: "PHP" as string | null,
    onboarding_step: "completed",
    tier: "free" as "free" | "premium",
  },
}));

vi.mock("../src/db/users", () => ({
  getUserById: vi.fn().mockImplementation(async () => userMockState.currentUser),
}));

// Mock transcription
vi.mock("../src/ai/openai", () => ({
  transcribeR2Audio: vi.fn().mockResolvedValue("coffee 5 dollars"),
}));

// Mock expenses DB (getRecentExpenses is called to build agent context)
vi.mock("../src/db/expenses", () => ({
  getRecentExpenses: vi.fn().mockResolvedValue([]),
  getTopUserTags: vi.fn().mockResolvedValue([]),
}));

function createEnv(): Env {
  return {
    APP_ENV: "test",
    TELEGRAM_BOT_TOKEN: "token",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    OPENAI_API_KEY: "test-openai-key",
    DB: { prepare: vi.fn() } as unknown as D1Database,
    MEDIA_BUCKET: {
      get: vi.fn().mockResolvedValue({
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
        httpMetadata: { contentType: "image/jpeg" },
      }),
    } as unknown as R2Bucket,
    VECTORIZE: { upsert: vi.fn(), query: vi.fn(), deleteByIds: vi.fn() } as unknown as VectorizeIndex,
    RATE_LIMITER: {} as unknown as KVNamespace,
    INGEST_QUEUE: {} as Queue,
  };
}

describe("queue processMessage via SDK agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userMockState.currentUser = {
      id: 7,
      telegram_user_id: 7,
      telegram_chat_id: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      onboarding_step: "completed",
      tier: "free",
    };
  });

  it("processes a text message through the agent and acks", async () => {
    const { run } = await import("@openai/agents");

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      text: "coffee 150",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    expect(ack).toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ name: "gastos" }),
      "coffee 150",
      expect.objectContaining({ maxTurns: 10, stream: true }),
    );

    const { StreamingReplyManager } = await import("../src/telegram/streaming");
    expect(StreamingReplyManager).toHaveBeenCalledWith(env, 12345);

    const managerInstance = vi.mocked(StreamingReplyManager).mock.results[0].value;
    expect(managerInstance.finalize).toHaveBeenCalledWith(
      "Logged: PHP 150.00 | Food | lunch",
    );
  });

  it("reloads current user profile instead of trusting queued profile fields", async () => {
    const { createGastosAgent } = await import("../src/ai/agent");
    const { checkAndRefreshTokenQuota } = await import("../src/db/quotas");
    userMockState.currentUser = {
      id: 7,
      telegram_user_id: 7,
      telegram_chat_id: 12345,
      timezone: "Asia/Singapore",
      currency: "SGD",
      onboarding_step: "completed",
      tier: "premium",
    };

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      text: "coffee 150",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    expect(ack).toHaveBeenCalled();
    expect(checkAndRefreshTokenQuota).toHaveBeenCalledWith(env.DB, 7, 12345, "premium");
    expect(createGastosAgent).toHaveBeenCalledWith(
      env,
      7,
      12345,
      "Asia/Singapore",
      "SGD",
      undefined,
      undefined,
      [],
      false,
    );
  });

  it("notifies user and acks on agent failure (no silent retry-then-drop)", async () => {
    const { run } = await import("@openai/agents");
    const { sendTelegramChatMessage } = await import("../src/telegram/messages");
    vi.mocked(run).mockRejectedValueOnce(new Error("model error"));

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      text: "coffee 150",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    // User gets notified instead of silent retry-then-drop
    expect(ack).toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(sendTelegramChatMessage).toHaveBeenCalledWith(
      env,
      12345,
      expect.stringContaining("wrong"),
    );
  });

  it("sends quota exceeded message without running the agent", async () => {
    const { run } = await import("@openai/agents");
    const { checkAndRefreshTokenQuota } = await import("../src/db/quotas");
    const { sendTelegramChatMessage } = await import("../src/telegram/messages");

    vi.mocked(checkAndRefreshTokenQuota).mockResolvedValueOnce(false);

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      text: "coffee 150",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    expect(ack).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(sendTelegramChatMessage).toHaveBeenCalledWith(
      env,
      12345,
      expect.stringContaining("limit"),
    );
  });

  // Regression guard: useResponses:false causes gpt-5-mini to leak reasoning tokens
  // into delta.content. The Responses API (default) separates them structurally.
  it("does not configure OpenAIProvider with useResponses:false", async () => {
    const { OpenAIProvider } = await import("@openai/agents-openai");

    const ack = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      text: "coffee 150",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry: vi.fn() }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    const callArgs = vi.mocked(OpenAIProvider).mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty("useResponses", false);
  });

  it("processes a voice message by transcribing first", async () => {
    const { run } = await import("@openai/agents");

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      r2ObjectKey: "voice/abc.ogg",
      mediaType: "voice",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    expect(ack).toHaveBeenCalled();
    // Voice should be transcribed then passed as string
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ name: "gastos" }),
      "coffee 5 dollars",
      expect.objectContaining({ maxTurns: 10, stream: true }),
    );
  });

  it("processes a photo message with multimodal input", async () => {
    const { run } = await import("@openai/agents");

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      r2ObjectKey: "photos/receipt.jpg",
      mediaType: "photo",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    expect(ack).toHaveBeenCalled();
    // Photo should be passed as AgentInputItem[] with input_image
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ name: "gastos" }),
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: expect.arrayContaining([
            expect.objectContaining({ type: "input_image" }),
          ]),
        }),
      ]),
      expect.objectContaining({ maxTurns: 10, stream: true }),
    );
  });

  it("does not run the agent when a photo message has no R2 object key", async () => {
    const { run } = await import("@openai/agents");
    const { sendTelegramChatMessage } = await import("../src/telegram/messages");

    const ack = vi.fn();
    const retry = vi.fn();
    const env = createEnv();

    const body: ParseQueueMessage = {
      userId: 7,
      telegramId: 12345,
      timezone: "Asia/Manila",
      currency: "PHP",
      tier: "free",
      mediaType: "photo",
    };

    await handleParseQueueBatch(
      {
        messages: [{ body, ack, retry }],
      } as unknown as MessageBatch<ParseQueueMessage>,
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

    expect(ack).toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(sendTelegramChatMessage).toHaveBeenCalledWith(
      env,
      12345,
      expect.stringContaining("image"),
    );
  });
});
