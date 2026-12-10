#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	attachProgress,
	getProgress,
	resetProgress,
} from "../../src/live-progress.ts";
import { workerScript } from "../../src/runners/tmux.ts";

const tempRoot = await mkdtemp(join(tmpdir(), "pi-delegator-tmux-streaming-"));
try {
	const fakePi = join(tempRoot, "fake-pi.mjs");
	await writeFile(
		fakePi,
		`const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ type: "message_start", message: { role: "assistant", content: [] } });
emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "visible thinking delta" } });
emit({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "visible live delta" } });
emit({ type: "message_update", assistantMessageEvent: { type: "snapshot", contentIndex: 0, text: "x".repeat(128 * 1024) } });
emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "true" } });
emit({ type: "message_end", message: { role: "assistant", content: [] } });
emit({ type: "agent_end", messages: [] });
`,
		"utf8",
	);

	const cwd = join(tempRoot, "workspace");
	const runId = "run_tmux_streaming";
	const attemptId = "attempt_tmux_streaming";
	const runDir = join(cwd, ".pi", "agent", "runs", runId);
	const attemptDir = join(runDir, "attempts", attemptId);
	await mkdir(attemptDir, { recursive: true });

	const eventPath = join(attemptDir, "pi-events.jsonl");
	const stderrPath = join(tempRoot, "stderr.log");
	const metaPath = join(tempRoot, "worker-meta.json");
	const activityPath = join(tempRoot, "activity.timestamp");
	const scriptPath = join(tempRoot, "worker.mjs");
	await writeFile(
		scriptPath,
		workerScript(
			[process.execPath, fakePi],
			cwd,
			eventPath,
			stderrPath,
			metaPath,
			activityPath,
		),
	);

	await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [scriptPath], {
			cwd: tempRoot,
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.on("error", reject);
		child.on("close", resolve);
	});

	const meta = JSON.parse(await readFile(metaPath, "utf8"));
	assert.equal(meta.status, "completed");

	const eventsText = await readFile(eventPath, "utf8");
	const events = eventsText
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const deltas = events.filter((event) => event.type === "message_update");
	assert.deepEqual(deltas, [
		{
			type: "message_update",
			assistantMessageEvent: {
				type: "thinking_delta",
				contentIndex: 0,
				delta: "visible thinking delta",
			},
		},
		{
			type: "message_update",
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "visible live delta",
			},
		},
	]);
	assert.equal(
		eventsText.includes("x".repeat(1024)),
		false,
		"cumulative snapshots must stay out of pi-events.jsonl",
	);

	const filter = events.find(
		(event) => event.type === "pi-subagent.stdout_filter",
	);
	assert.ok(filter, "omitted snapshots should be accounted for");
	assert.equal(filter.omitted.messageUpdateEvents, 1);

	await writeFile(
		join(runDir, "run.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId,
			mode: "single",
			status: "running",
			backend: "tmux",
			startedAt: new Date(Date.now() - 1_000).toISOString(),
			latestAttemptId: attemptId,
			attempts: [],
		}),
	);
	attachProgress("tmux-streaming-call", cwd, () => {});
	await sleep(1_400);
	const progress = getProgress("tmux-streaming-call");
	assert.equal(
		progress?.lastLine,
		"visible live delta",
		"the persisted delta must reach the live progress row",
	);

	console.log(
		JSON.stringify(
			{
				name: "check-tmux-streaming",
				status: "completed",
				deltas: deltas.length,
				lastLine: progress?.lastLine,
				eventTypes: events.map((event) => event.type),
			},
			null,
			2,
		),
	);
} finally {
	resetProgress();
	await rm(tempRoot, { recursive: true, force: true });
}
