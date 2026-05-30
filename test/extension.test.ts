import assert from "node:assert/strict";
import test from "node:test";
import extension, {
  buildOtlpTracePayload,
  createExtension,
  extensionInfo,
} from "../src/index.ts";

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
          value: { stringValue: "GENERATION" },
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
});
