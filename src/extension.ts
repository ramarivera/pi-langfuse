import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

export type ExtensionInfo = {
  name: string;
  description: string;
};

type AttributeValue = string | number | boolean;

type UsageStats = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: {
    input?: number;
    output?: number;
    total?: number;
  };
};

type ModelIdentity = {
  provider?: string;
  id?: string;
};

type PiContext = {
  cwd?: string;
  model?: ModelIdentity;
  sessionManager?: {
    getSessionFile?(): string | undefined;
  };
};

type PiApi = {
  on(
    eventName: string,
    handler: (
      event: Record<string, unknown>,
      ctx: PiContext,
    ) => Promise<void> | void,
  ): void;
};

type ToolCallState = {
  spanId: string;
  name: string;
  startTimeUnixNano: string;
};

type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{
    key: string;
    value: {
      stringValue?: string;
      intValue?: string;
      doubleValue?: number;
      boolValue?: boolean;
    };
  }>;
  status?: {
    code: number;
    message?: string;
  };
};

type OtlpAttribute = Span["attributes"][number];

const DEFAULT_ENDPOINT = "http://127.0.0.1:14318/v1/traces";
const STATUS_OK = 1;
const STATUS_ERROR = 2;
const SPAN_KIND_INTERNAL = 1;

export const extensionInfo: ExtensionInfo = {
  name: "langfuse",
  description:
    "Pi extension that exports model usage and tool activity to Langfuse via OpenTelemetry",
};

function nowUnixNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeUsage(value: unknown): UsageStats | undefined {
  const usage = asRecord(value);
  if (!usage) return undefined;

  const cost = asRecord(usage.cost);
  return {
    input: asNumber(usage.input),
    output: asNumber(usage.output),
    cacheRead: asNumber(usage.cacheRead),
    cacheWrite: asNumber(usage.cacheWrite),
    cost: cost
      ? {
          input: asNumber(cost.input),
          output: asNumber(cost.output),
          total: asNumber(cost.total),
        }
      : undefined,
  };
}

function totalTokens(usage: UsageStats | undefined): number | undefined {
  if (!usage) return undefined;
  const total =
    (usage.input ?? 0) +
    (usage.output ?? 0) +
    (usage.cacheRead ?? 0) +
    (usage.cacheWrite ?? 0);
  return total > 0 ? total : undefined;
}

function attr(
  key: string,
  value: AttributeValue | undefined,
): OtlpAttribute | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    if (Number.isInteger(value))
      return { key, value: { intValue: value.toString() } };
    return { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: value } };
}

function attrs(
  values: Record<string, AttributeValue | undefined>,
): Span["attributes"] {
  return Object.entries(values)
    .map(([key, value]) => attr(key, value))
    .filter((value): value is OtlpAttribute => value !== undefined);
}

function stringifySample(
  value: unknown,
  maxLength = 16_000,
): string | undefined {
  if (value === undefined) return undefined;
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function makeSpan(input: {
  traceId: string;
  spanId?: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  attributes?: Record<string, AttributeValue | undefined>;
  statusCode?: number;
  statusMessage?: string;
}): Span {
  return {
    traceId: input.traceId,
    spanId: input.spanId ?? newSpanId(),
    parentSpanId: input.parentSpanId,
    name: input.name,
    kind: SPAN_KIND_INTERNAL,
    startTimeUnixNano: input.startTimeUnixNano ?? nowUnixNano(),
    endTimeUnixNano: input.endTimeUnixNano ?? nowUnixNano(),
    attributes: attrs(input.attributes ?? {}),
    status: {
      code: input.statusCode ?? STATUS_OK,
      message: input.statusMessage,
    },
  };
}

export function buildOtlpTracePayload(spans: Span[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: attrs({
            "service.name": process.env.PI_LANGFUSE_SERVICE_NAME ?? "pi",
            "service.namespace": "toolbox",
            "host.name": hostname(),
          }),
        },
        scopeSpans: [
          {
            scope: {
              name: "@ramarivera/pi-langfuse",
              version: "0.0.1",
            },
            spans,
          },
        ],
      },
    ],
  };
}

async function exportSpans(spans: Span[]): Promise<void> {
  if (process.env.PI_LANGFUSE_ENABLED === "false" || spans.length === 0) return;

  const endpoint =
    process.env.PI_LANGFUSE_OTLP_ENDPOINT ??
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    DEFAULT_ENDPOINT;
  try {
    await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildOtlpTracePayload(spans)),
    });
  } catch {
    // Telemetry must never interrupt Pi inference or tool execution.
  }
}

export function createExtension() {
  return function piLangfuse(pi: PiApi) {
    let traceId = newTraceId();
    let agentSpanId = newSpanId();
    let agentStartTimeUnixNano = nowUnixNano();
    let lastAssistantUsage: UsageStats | undefined;
    const toolCalls = new Map<string, ToolCallState>();

    pi.on("agent_start", async () => {
      traceId = newTraceId();
      agentSpanId = newSpanId();
      agentStartTimeUnixNano = nowUnixNano();
      lastAssistantUsage = undefined;
      toolCalls.clear();
    });

    pi.on("message_end", async (event) => {
      const message = asRecord(event.message);
      if (message?.role !== "assistant") return;
      lastAssistantUsage = normalizeUsage(message.usage);
    });

    pi.on("tool_call", async (event) => {
      const toolCallId =
        typeof event.toolCallId === "string" ? event.toolCallId : newSpanId();
      const toolName =
        typeof event.toolName === "string" ? event.toolName : "tool";
      toolCalls.set(toolCallId, {
        spanId: newSpanId(),
        name: toolName,
        startTimeUnixNano: nowUnixNano(),
      });
    });

    pi.on("tool_result", async (event) => {
      const toolCallId =
        typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      const state = toolCallId ? toolCalls.get(toolCallId) : undefined;
      const toolName =
        state?.name ??
        (typeof event.toolName === "string" ? event.toolName : "tool");
      const isError = event.isError === true;

      await exportSpans([
        makeSpan({
          traceId,
          spanId: state?.spanId,
          parentSpanId: agentSpanId,
          name: `tool ${toolName}`,
          startTimeUnixNano: state?.startTimeUnixNano,
          attributes: {
            "langfuse.observation.type": "SPAN",
            "gen_ai.system": "pi",
            "gen_ai.tool.name": toolName,
            "tool.call.id": toolCallId,
            "tool.input": stringifySample(event.input),
            "tool.result": stringifySample(event.content),
            "tool.success": !isError,
            "code.filepath": process.cwd(),
          },
          statusCode: isError ? STATUS_ERROR : STATUS_OK,
        }),
      ]);

      if (toolCallId) toolCalls.delete(toolCallId);
    });

    pi.on("agent_end", async () => {
      const usage = lastAssistantUsage;
      const model = process.env.PI_LANGFUSE_MODEL;
      await exportSpans([
        makeSpan({
          traceId,
          spanId: agentSpanId,
          name: "pi agent turn",
          startTimeUnixNano: agentStartTimeUnixNano,
          attributes: {
            "langfuse.observation.type": "GENERATION",
            "langfuse.environment":
              process.env.PI_LANGFUSE_ENVIRONMENT ?? "local",
            "gen_ai.system": "pi",
            "gen_ai.operation.name": "chat",
            "gen_ai.request.model": model,
            "llm.model_name": model,
            "gen_ai.usage.input_tokens": usage?.input,
            "gen_ai.usage.output_tokens": usage?.output,
            "gen_ai.usage.total_tokens": totalTokens(usage),
            "gen_ai.usage.cache_read_tokens": usage?.cacheRead,
            "gen_ai.usage.cache_write_tokens": usage?.cacheWrite,
            "gen_ai.usage.cost": usage?.cost?.total,
            "code.filepath": process.cwd(),
          },
        }),
      ]);
    });
  };
}
