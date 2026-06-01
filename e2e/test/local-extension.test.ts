import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import extension, {
  extensionInfo,
} from "../../.pi/extensions/langfuse/index.ts";

test("e2e fixture imports the live local .pi extension shim", async () => {
  const settingsPath = path.join(
    process.cwd(),
    "e2e",
    ".pi",
    "agent",
    "settings.json",
  );
  assert.equal(existsSync(settingsPath), true);

  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(settings.extensions, [
    "../../.pi/extensions/langfuse/index.ts",
  ]);
  assert.equal(typeof extension, "function");
  assert.equal(
    extensionInfo.description,
    "Pi extension that exports full session traces, tool activity, usage, and costs to Langfuse",
  );
});

test("Pi SDK discovers and binds the local langfuse extension shim", async () => {
  const agentDir = path.join(process.cwd(), "e2e", ".pi", "agent");
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });

  await loader.reload();
  const extensions = loader.getExtensions();
  assert.deepEqual(extensions.errors, []);
  assert.equal(
    extensions.extensions.some((item) =>
      item.path.endsWith(".pi/extensions/langfuse/index.ts"),
    ),
    true,
  );

  const { session } = await createAgentSession({
    cwd: process.cwd(),
    agentDir,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(process.cwd()),
    noTools: "all",
  });

  await session.bindExtensions({});
  assert.equal(session.hasExtensionHandlers("message_end"), true);
  assert.equal(session.hasExtensionHandlers("tool_result"), true);
  session.dispose();
});
