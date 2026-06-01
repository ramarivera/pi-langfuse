import assert from "node:assert/strict";
import test from "node:test";
import extension, {
  buildOtlpTracePayload,
  createExtension,
  extensionInfo,
  type Span,
} from "../src/index.ts";

type Handler = (
  event: Record<string, unknown>,
  ctx: Record<string, unknown>,
) => Promise<void> | void;

function attrValue(span: Span | undefined, key: string): unknown {
  const value = span?.attributes.find((item) => item.key === key)?.value;
  return (
    value?.stringValue ??
    value?.intValue ??
    value?.doubleValue ??
    value?.boolValue
  );
}

test("factory exposes the extension identity", async () => {
  assert.equal(extensionInfo.name, "langfuse");

  const created = createExtension();
  assert.equal(typeof created, "function");
  assert.equal(typeof extension, "function");
});

test("payload includes Langfuse and GenAI attributes", () => {
  const payload = buildOtlpTracePayload([
    {
      traceId: "0".repeat(32),
      spanId: "1".repeat(16),
      name: "pi agent turn",
      kind: 1,
      startTimeUnixNano: "1000",
      endTimeUnixNano: "2000",
      attributes: [
        {
          key: "langfuse.observation.type",
          value: { stringValue: "generation" },
        },
        {
          key: "gen_ai.usage.input_tokens",
          value: { intValue: "10" },
        },
      ],
      status: { code: 1 },
    },
  ]);

  const span = payload.resourceSpans[0]?.scopeSpans[0]?.spans[0];
  assert.equal(span?.name, "pi agent turn");
  assert.equal(span?.attributes[0]?.key, "langfuse.observation.type");
  assert.equal(payload.resourceSpans[0]?.scopeSpans[0]?.scope.version, "0.1.1");
  assert.equal(
    payload.resourceSpans[0]?.resource.attributes.find(
      (item) => item.key === "telemetry.source",
    )?.value.stringValue,
    "pi-langfuse-extension",
  );
});

test("extension emits session root, replay spans, usage, cost, and host metadata", async () => {
  const batches: Span[][] = [];
  const handlers = new Map<string, Handler>();
  const pi = {
    on(eventName: string, handler: Handler) {
      handlers.set(eventName, handler);
    },
  };
  createExtension({
    hostName: "ramiro-macbook",
    exporter: (spans) => {
      batches.push(spans);
    },
  })(pi);

  const ctx = {
    sessionManager: {
      getSessionId: () => "pi-test-session",
      getSessionFile: () => "/tmp/pi-session.jsonl",
      getCwd: () => "/tmp/work",
    },
  };

  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("message_end")?.(
    {
      message: {
        role: "user",
        content: "hello pi",
        timestamp: 1_700_000_000_000,
      },
    },
    ctx,
  );
  await handlers.get("message_end")?.(
    {
      message: {
        role: "assistant",
        provider: "openai-codex",
        model: "gpt-5.5",
        content: [
          { type: "thinking", thinking: "brief reasoning" },
          { type: "text", text: "hello back" },
        ],
        usage: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 0,
          totalTokens: 15,
          cost: {
            input: 0.00002,
            output: 0.00004,
            cacheRead: 0.000001,
            cacheWrite: 0,
            total: 0.000061,
          },
        },
        timestamp: 1_700_000_000_100,
      },
    },
    ctx,
  );
  await handlers.get("tool_call")?.(
    {
      toolCallId: "tool-1",
      toolName: "bash",
      input: { command: "pwd" },
    },
    ctx,
  );
  await handlers.get("tool_result")?.(
    {
      toolCallId: "tool-1",
      toolName: "bash",
      input: { command: "pwd" },
      content: [{ type: "text", text: "/tmp/work" }],
      isError: false,
    },
    ctx,
  );

  const spans = batches.flat();
  const root = spans.find((span) => span.name === "pi session");
  const user = spans.find((span) => span.name === "pi user");
  const assistant = spans.find((span) => span.name === "pi assistant");
  const tool = spans.find((span) => span.name === "pi tool bash");

  assert.equal(attrValue(root, "langfuse.internal.as_root"), true);
  assert.equal(attrValue(root, "langfuse.trace.name"), "pi session");
  assert.equal(attrValue(user, "langfuse.observation.input"), "hello pi");
  assert.equal(attrValue(assistant, "langfuse.observation.type"), "generation");
  assert.equal(
    attrValue(assistant, "langfuse.observation.model.name"),
    "gpt-5.5",
  );
  assert.equal(attrValue(assistant, "gen_ai.usage.total_tokens"), "15");
  assert.match(
    String(attrValue(assistant, "langfuse.observation.cost_details")),
    /0\.000061/,
  );
  assert.equal(attrValue(tool, "langfuse.observation.output"), "/tmp/work");
  assert.equal(attrValue(tool, "host.name"), "ramiro-macbook");
  assert.equal(attrValue(tool, "langfuse.session.id"), "pi-test-session");
  assert.equal(
    attrValue(root, "langfuse.trace.metadata.project_path"),
    "/tmp/work",
  );
  assert.equal(attrValue(root, "langfuse.trace.metadata.project_name"), "work");
  assert.equal(
    attrValue(root, "langfuse.trace.metadata.project_folder"),
    "work",
  );
  assert.equal(
    attrValue(tool, "langfuse.observation.metadata.project_path"),
    "/tmp/work",
  );
  assert.equal(
    attrValue(tool, "langfuse.observation.metadata.project_name"),
    "work",
  );
  assert.equal(
    attrValue(tool, "langfuse.observation.metadata.project_folder"),
    "work",
  );
});
