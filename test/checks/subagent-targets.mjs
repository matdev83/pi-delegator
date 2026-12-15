#!/usr/bin/env node
// Regression check: every /subagent target accepts a session number OR a runId,
// resolved against the current session across cwds; settled tool rows always
// show the session number; async completion notices reach the model via
// pi.sendMessage (not just a user toast).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: false, moduleCache: false });
const mod = await jiti.import(resolve("src/index.ts"));
const register = mod.default ?? mod;
const { resumePendingCompletionNotifications, SUBAGENT_COMPLETION_MESSAGE_TYPE } =
	await jiti.import(resolve("src/orchestrate/tool-executor.ts"));

const root = await mkdtemp(join(tmpdir(), "pi-subagent-targets-"));
const indexDir = join(root, "run-index");
process.env.PI_SUBAGENT_RUN_INDEX_DIR = indexDir;
const sessionCwd = join(root, "session-workspace");
const worktreeCwd = join(root, "worktrees", "wt-targets");
await mkdir(sessionCwd, { recursive: true });
await mkdir(worktreeCwd, { recursive: true });
const SESSION = "session-targets-1";
const startedAt = new Date(Date.now() - 60_000).toISOString();

async function seedRun(cwd, runId, attemptId, options = {}) {
	const status = options.status ?? "running";
	const attemptDir = join(cwd, ".pi/agent/runs", runId, "attempts", attemptId);
	await mkdir(attemptDir, { recursive: true });
	const resultRel = `.pi/agent/runs/${runId}/attempts/${attemptId}/result.json`;
	const outputRel = `.pi/agent/runs/${runId}/attempts/${attemptId}/output.log`;
	await writeFile(join(cwd, outputRel), `${options.log ?? "seeded output"}\n`);
	await writeFile(
		join(cwd, resultRel),
		JSON.stringify({
			schemaVersion: 2, runId, attemptId, backend: "headless", status,
			failureKind: null, cwd, startedAt,
			completedAt: status === "running" ? null : new Date().toISOString(),
			durationMs: status === "running" ? null : 5000,
			workspace: { mode: "shared", cwd }, sandbox: { enabled: false },
			exitCode: status === "running" ? null : 0, signal: null,
			metadata: { contextLengthExceeded: false },
			artifacts: [
				{ type: "output", path: outputRel },
				{ type: "result", path: resultRel },
			],
			...(options.completion ? { completion: options.completion } : {}),
		}, null, 2) + "\n",
	);
	if (options.workerInput !== undefined) {
		await writeFile(
			join(attemptDir, "worker.json"),
			JSON.stringify({ runId, attemptId, input: options.workerInput, cwd }, null, 2) + "\n",
		);
	}
	await writeFile(
		join(cwd, ".pi/agent/runs", runId, "run.json"),
		JSON.stringify({
			schemaVersion: 2, runId, mode: "single", status, backend: "headless",
			parentSessionId: options.parentSessionId ?? SESSION,
			...(options.sessionOrdinal === undefined ? {} : { sessionOrdinal: options.sessionOrdinal }),
			...(options.recordCompletion === undefined ? {} : { completion: options.recordCompletion }),
			cwd, runsDir: ".pi/agent/runs", startedAt, updatedAt: startedAt,
			completedAt: status === "running" ? null : new Date().toISOString(),
			activeAttemptId: status === "running" ? attemptId : null,
			latestAttemptId: attemptId,
			attempts: [{
				attemptId, status, backend: "headless", startedAt, updatedAt: startedAt,
				completedAt: status === "running" ? null : new Date().toISOString(),
				artifactCwd: cwd, resultPath: resultRel, outputPath: outputRel,
			}],
		}, null, 2) + "\n",
	);
	await mkdir(indexDir, { recursive: true });
	await writeFile(
		join(indexDir, `${runId}.json`),
		JSON.stringify({
			schemaVersion: 1, runId, cwd,
			parentSessionId: options.parentSessionId ?? SESSION,
			updatedAt: startedAt,
		}, null, 2) + "\n",
	);
}

await seedRun(sessionCwd, "run_local_one", "attempt_local_1", { sessionOrdinal: 1 });
await seedRun(worktreeCwd, "run_wt_two", "attempt_wt_2", { sessionOrdinal: 2 });
await seedRun(worktreeCwd, "run_foreign", "attempt_foreign", {
	sessionOrdinal: 9,
	parentSessionId: "session-other",
	status: "completed",
});

let registeredTool;
let registeredCommand;
let messageRenderer;
register({
	registerTool(tool) { registeredTool = tool; },
	registerCommand(name, command) { registeredCommand = { name, ...command }; },
	registerMessageRenderer(customType, renderer) { messageRenderer = { customType, renderer }; },
	on() {},
	registerShortcut() {},
	getActiveTools: () => ["subagent"],
	setActiveTools() {},
});
assert.ok(registeredTool && registeredCommand, "tool and command register");

const notifications = [];
function commandCtx(cwd = sessionCwd) {
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		sessionManager: { getSessionId: () => SESSION },
		ui: {
			notify(message, level) { notifications.push({ message, level }); },
			async custom(factory) {
				return await factory(
					{ requestRender() {}, terminal: { write() {} } },
					{ fg: (_c, t) => t, bold: (t) => t },
					{},
					() => {},
				);
			},
		},
	};
}
async function runCommand(args) {
	notifications.length = 0;
	let component;
	const ctx = commandCtx();
	const originalCustom = ctx.ui.custom;
	ctx.ui.custom = async (factory, options) => {
		component = await originalCustom(factory, options);
		return component;
	};
	await registeredCommand.handler(args, ctx);
	return { component, notes: [...notifications] };
}

// --- /subagent kill accepts number and runId, same-cwd and cross-cwd ---
{
	const byNumber = await runCommand("kill 1");
	assert.doesNotMatch(byNumber.notes.at(-1)?.message ?? "", /run not found/, "kill <number> in session cwd resolves");
	assert.match(byNumber.notes.at(-1)?.message ?? "", /run_local_one/, "kill <number> reports the resolved run");
	const byRunIdCrossCwd = await runCommand("kill run_wt_two");
	assert.doesNotMatch(byRunIdCrossCwd.notes.at(-1)?.message ?? "", /run not found/, "kill <runId> resolves across cwds via locator");
	assert.match(byRunIdCrossCwd.notes.at(-1)?.message ?? "", /run_wt_two/);
	const byNumberCrossCwd = await runCommand("kill 2");
	assert.match(byNumberCrossCwd.notes.at(-1)?.message ?? "", /run_wt_two/, "kill <number> resolves across cwds");
	const unknownNumber = await runCommand("kill 99");
	assert.match(unknownNumber.notes.at(-1)?.message ?? "", /Subagent #99 was not found in this session/, "unknown kill number says so plainly");
	const foreign = await runCommand("kill run_foreign");
	assert.match(foreign.notes.at(-1)?.message ?? "", /run not found/, "kill does not expose another session's run by id");
}

// --- /subagent watch accepts number and runId, same-cwd and cross-cwd ---
{
	for (const args of ["watch 1", "watch 2", "watch run_wt_two", "watch run_local_one"]) {
		const { component, notes } = await runCommand(args);
		assert.ok(component, `${args} should open the watcher`);
		const text = component.render(100).join("\n");
		component.handleInput("q");
		component.dispose?.();
		assert.doesNotMatch(notes.map((n) => n.message).join("\n"), /not found/, `${args} should not report not-found`);
		assert.ok(
			text.includes("run_local_one") || text.includes("run_wt_two"),
			`${args} watcher shows the resolved run`,
		);
	}
	const unknown = await runCommand("watch 99");
	assert.equal(unknown.component, undefined, "watch <unknown number> does not open");
	assert.match(unknown.notes.at(-1)?.message ?? "", /Subagent #99 was not found in this session/);
	const foreign = await runCommand("watch run_foreign");
	assert.equal(foreign.component, undefined, "watch <runId> does not expose another session's run");
	assert.match(foreign.notes.at(-1)?.message ?? "", /not found in this session/);
}

// --- Tool lifecycle actions accept number and runId ---
{
	const ctx = { cwd: sessionCwd, sessionManager: { getSessionId: () => SESSION } };
	const byNumber = await registeredTool.execute(
		"targets-status-number",
		{ action: "status", runId: "2" },
		() => {},
		ctx,
		new AbortController().signal,
	);
	const byNumberPayload = JSON.parse(byNumber.content[0].text);
	assert.equal(byNumberPayload.status, "running");
	assert.equal(byNumberPayload.snapshot?.runId, "run_wt_two", "status <number> resolves cross-cwd");
	assert.equal(byNumberPayload.snapshot?.sessionOrdinal, 2, "snapshot carries the session number");

	const byRunId = await registeredTool.execute(
		"targets-status-runid",
		{ action: "status", runId: "run_wt_two" },
		() => {},
		ctx,
		new AbortController().signal,
	);
	assert.equal(JSON.parse(byRunId.content[0].text).snapshot?.runId, "run_wt_two", "status <runId> still resolves");

	const unknown = await registeredTool.execute(
		"targets-status-unknown",
		{ action: "status", runId: "99" },
		() => {},
		ctx,
		new AbortController().signal,
	);
	assert.equal(unknown.isError, true, "status <unknown number> is an error, not a silent miss");
	assert.match(unknown.content[0].text, /No subagent #99 found in this session/);
}

// --- Settled tool rows always show the session number ---
{
	const theme = { fg: (_c, t) => t, bold: (t) => t };
	const render = (result, context) =>
		registeredTool.renderResult(result, { expanded: false, isPartial: false }, theme, context).render(120).join("");

	const completed = render(
		{ content: [{ type: "text", text: "{}" }], details: { result: { status: "completed", backend: "headless", runId: "run_wt_two" }, sessionOrdinal: 2 }, isError: false },
		{ toolCallId: "targets-row-1", args: { task: "x" }, cwd: sessionCwd },
	);
	assert.match(completed, /^subagent #2 · Completed · headless · run_wt_two$/, "settled single row shows #N");

	const launched = render(
		{ content: [{ type: "text", text: "{}" }], details: { result: { status: "running", backend: "headless", runId: "run_wt_two" }, sessionOrdinal: 2 }, isError: false },
		{ toolCallId: "targets-row-2", args: { async: true, task: "x" }, cwd: sessionCwd },
	);
	assert.match(launched, /^subagent #2 · Started · headless · run_wt_two$/, "async launch row shows #N");

	const parallel = render(
		{ content: [{ type: "text", text: "{}" }], details: { results: [{ status: "completed" }, { status: "completed" }], status: "completed", sessionOrdinals: [2, 3] }, isError: false },
		{ toolCallId: "targets-row-3", args: { mode: "parallel", tasks: [{ task: "a" }, { task: "b" }] }, cwd: sessionCwd },
	);
	assert.match(parallel, /^subagent #2–#3 · Completed · 2 runs$/, "settled parallel row shows the ordinal range");

	const lifecycle = render(
		{ content: [{ type: "text", text: "{}" }], details: { snapshot: { runId: "run_wt_two", status: "running", sessionOrdinal: 2 } }, isError: false },
		{ toolCallId: "targets-row-4", args: { action: "status", runId: "2" }, cwd: sessionCwd },
	);
	assert.match(lifecycle, /^subagent #2 · /, "lifecycle result row shows the target run's #N");
}

// --- Async completion notices reach the model via sendMessage ---
{
	await seedRun(worktreeCwd, "run_async_notice", "attempt_async_notice", {
		status: "completed",
		sessionOrdinal: 3,
		log: "async notice output",
		workerInput: { async: true, task: "notice task" },
		// Launch recorded the pending marker on the run record (current code).
		recordCompletion: { onComplete: null, notified: false, updatesSent: 0 },
	});
	await seedRun(worktreeCwd, "run_async_old", "attempt_async_old", {
		status: "completed",
		sessionOrdinal: 6,
		log: "long-gone output",
		workerInput: { async: true, task: "old task" },
		// No launch marker and no result completion: a run finished long
		// before pending markers existed. Resume must never resurrect it.
	});
	await seedRun(worktreeCwd, "run_async_recorded", "attempt_async_recorded", {
		status: "completed",
		sessionOrdinal: 7,
		workerInput: { async: true, task: "already recorded" },
		recordCompletion: { onComplete: null, notified: false, updatesSent: 0 },
		completion: { onComplete: null, notified: true, updatesSent: 1 },
	});
	await seedRun(worktreeCwd, "run_async_detached", "attempt_async_detached", {
		status: "completed",
		sessionOrdinal: 4,
		workerInput: { async: true, onComplete: "detach", task: "quiet task" },
	});
	await seedRun(worktreeCwd, "run_async_already", "attempt_async_already", {
		status: "completed",
		sessionOrdinal: 5,
		workerInput: { onComplete: "notify", task: "already told" },
		completion: { onComplete: "notify", notified: true, updatesSent: 1 },
	});

	const sent = [];
	const sender = {
		sendMessage(message, options) { sent.push({ message, options }); },
	};
	const ctx = { cwd: sessionCwd, sessionManager: { getSessionId: () => SESSION } };
	await resumePendingCompletionNotifications(sender, ctx);

	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && sent.length === 0) await sleep(50);
	assert.equal(sent.length, 1, "exactly one completion notice is delivered");
	const notice = sent[0];
	assert.equal(notice.message.customType, SUBAGENT_COMPLETION_MESSAGE_TYPE);
	assert.equal(notice.message.display, true);
	assert.match(notice.message.content, /subagent #3 \(run_async_notice\/attempt_async_notice\) completed/);
	assert.match(notice.message.content, /run_async_notice/, "notice tells the model which run finished");
	assert.match(notice.message.content, /async notice output/, "notice includes the bounded output preview");
	assert.equal(notice.options?.triggerTurn, true, "notice wakes an idle session");
	assert.equal(notice.options?.deliverAs, "followUp", "notice queues behind the current turn");
	assert.equal(notice.message.details?.sessionOrdinal, 3);

	const resultAfter = JSON.parse(await readFile(
		join(worktreeCwd, ".pi/agent/runs/run_async_notice/attempts/attempt_async_notice/result.json"),
		"utf8",
	));
	assert.equal(resultAfter.completion?.notified, true, "delivery is recorded on the run result");
	let recordAfter = null;
	const recordDeadline = Date.now() + 10_000;
	while (Date.now() < recordDeadline) {
		recordAfter = JSON.parse(await readFile(
			join(worktreeCwd, ".pi/agent/runs/run_async_notice/run.json"),
			"utf8",
		));
		if (recordAfter.completion?.notified === true) break;
		await sleep(50);
	}
	assert.equal(recordAfter?.completion?.notified, true, "delivery is recorded on the run record");

	await resumePendingCompletionNotifications(sender, ctx);
	await sleep(750);
	assert.equal(sent.length, 1, "resume does not redeliver recorded, detached, or long-gone (markerless) notices");

	// A still-running legacy run (no launch marker) re-arms on resume and
	// delivers when it actually finishes during this host's life.
	await seedRun(worktreeCwd, "run_async_running", "attempt_async_running", {
		status: "running",
		sessionOrdinal: 8,
		log: "running output",
		workerInput: { async: true, task: "still running task" },
	});
	await resumePendingCompletionNotifications(sender, ctx);
	await sleep(750);
	assert.equal(sent.length, 1, "still-running run does not notify before it finishes");
	const runningAttemptDir = join(worktreeCwd, ".pi/agent/runs/run_async_running/attempts/attempt_async_running");
	const finishedResult = JSON.parse(await readFile(join(runningAttemptDir, "result.json"), "utf8"));
	finishedResult.status = "completed";
	finishedResult.completedAt = new Date().toISOString();
	finishedResult.exitCode = 0;
	await writeFile(join(runningAttemptDir, "result.json"), `${JSON.stringify(finishedResult, null, 2)}\n`);
	const runningRecord = JSON.parse(await readFile(join(worktreeCwd, ".pi/agent/runs/run_async_running/run.json"), "utf8"));
	runningRecord.status = "completed";
	runningRecord.completedAt = new Date().toISOString();
	runningRecord.activeAttemptId = null;
	runningRecord.attempts[0].status = "completed";
	runningRecord.attempts[0].completedAt = runningRecord.completedAt;
	await writeFile(join(worktreeCwd, ".pi/agent/runs/run_async_running/run.json"), `${JSON.stringify(runningRecord, null, 2)}\n`);
	const runningDeadline = Date.now() + 10_000;
	while (Date.now() < runningDeadline && sent.length === 1) await sleep(50);
	assert.equal(sent.length, 2, "re-armed still-running run notifies when it finishes");
	assert.match(sent[1].message.content, /run_async_running/, "second notice is the formerly-running run");
	assert.doesNotMatch(sent[1].message.content, /run_async_old/, "long-gone run stays silent");
	let runningRecordAfter = null;
	const runningRecordDeadline = Date.now() + 10_000;
	while (Date.now() < runningRecordDeadline) {
		runningRecordAfter = JSON.parse(await readFile(join(worktreeCwd, ".pi/agent/runs/run_async_running/run.json"), "utf8"));
		if (runningRecordAfter.completion?.notified === true) break;
		await sleep(50);
	}
	assert.equal(runningRecordAfter?.completion?.notified, true, "re-armed delivery records the run-record marker");

	assert.equal(messageRenderer?.customType, SUBAGENT_COMPLETION_MESSAGE_TYPE, "completion message renderer registers");
	const rendered = messageRenderer.renderer(
		{ customType: SUBAGENT_COMPLETION_MESSAGE_TYPE, content: notice.message.content, display: true, details: notice.message.details },
		{ expanded: false },
		{ fg: (_c, t) => t, bold: (t) => t },
	);
	assert.match(rendered.render(100).join("\n"), /subagent #3 completed/, "renderer shows #N and status");
}

await rm(root, { recursive: true, force: true });
console.log(JSON.stringify({ name: "check-subagent-targets", status: "completed" }, null, 2));
process.exit(0);
