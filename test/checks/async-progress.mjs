#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	moduleCache: true,
});
const { buildSubagentToolDefinition } = await jiti.import(
	resolve("src/orchestrate/tool-executor.ts"),
);
const { default: registerSubagentEngine } = await jiti.import(
	resolve("src/index.ts"),
);
const { attachProgress, bindProgress, getProgress, resetProgress } =
	await jiti.import(resolve("src/live-progress.ts"));

const tempRoot = await mkdtemp(join(tmpdir(), "pi-delegator-async-progress-"));
try {
	const cwd = join(tempRoot, "workspace");
	const runId = "run_async_progress";
	const attemptId = "attempt_async_progress";
	const attemptDir = join(
		cwd,
		".pi",
		"agent",
		"runs",
		runId,
		"attempts",
		attemptId,
	);
	await mkdir(attemptDir, { recursive: true });
	await writeFile(
		join(cwd, ".pi", "agent", "runs", runId, "run.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId,
			mode: "single",
			status: "running",
			backend: "headless",
			startedAt: new Date(Date.now() - 2_000).toISOString(),
			latestAttemptId: attemptId,
			attempts: [],
		}),
	);
	await writeFile(
		join(attemptDir, "pi-events.jsonl"),
		JSON.stringify({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "still working" },
		}) + "\n",
	);

	const toolCallId = "async-progress-call";
	attachProgress(toolCallId, cwd, () => {});
	bindProgress(
		toolCallId,
		cwd,
		runId,
		attemptId,
		Date.now() - 2_000,
	);
	await sleep(1_400);
	const before = getProgress(toolCallId);
	assert.equal(before?.status, "running");
	assert.equal(before?.lastLine, "still working");

	const tool = buildSubagentToolDefinition("async progress check", []);
	const theme = {
		fg: (_color, text) => text,
		bold: (text) => text,
	};
	tool.renderResult(
		{
			content: [{ type: "text", text: "started" }],
			details: { result: { status: "running", runId, attemptId } },
			isError: false,
		},
		{ isPartial: false },
		theme,
		{ toolCallId, args: { action: "run", task: "keep running" }, cwd },
	);

	const after = getProgress(toolCallId);
	assert.equal(
		after?.status,
		"running",
		"an async launch result must not settle the live progress row",
	);
	assert.equal(after?.lastLine, "still working");

	const handlers = new Map();
	registerSubagentEngine({
		on(name, handler) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		registerShortcut() {},
		registerTool() {},
	});
	const onToolEnd = handlers.get("tool_execution_end");
	assert.equal(typeof onToolEnd, "function");
	onToolEnd({
		toolName: "subagent",
		toolCallId,
		result: { details: { result: { status: "running", runId, attemptId } } },
		isError: false,
	});
	assert.equal(
		getProgress(toolCallId)?.status,
		"running",
		"the host's launch completion must not settle an async run",
	);
	onToolEnd({
		toolName: "subagent",
		toolCallId,
		result: { details: { result: { status: "completed", runId, attemptId } } },
		isError: false,
	});
	assert.equal(
		getProgress(toolCallId)?.status,
		"completed",
		"a terminal result must still settle the row",
	);

	console.log(
		JSON.stringify(
			{
				name: "check-async-progress",
				status: "completed",
				progressStatus: after?.status,
			},
			null,
			2,
		),
	);
} finally {
	resetProgress();
	await rm(tempRoot, { recursive: true, force: true });
}
