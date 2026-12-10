import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { interruptRun } from "./interrupt.ts";
import { isSafeId } from "../core/identifiers.ts";
import { currentSessionIdFromCtx } from "../watch.ts";
import {
	listSessionRunRefs,
	resolveSessionRunTarget,
	scanCwdRunRefs,
	type SessionRunRef,
} from "../session-runs.ts";

async function activeSessionRuns(
	ctx: ExtensionCommandContext,
): Promise<Array<{ runId: string; status: string; ref: SessionRunRef }>> {
	const sessionId = currentSessionIdFromCtx(ctx);
	const isActive = (ref: SessionRunRef): boolean =>
		ref.status === "running" || ref.status === "pending";
	const refs =
		sessionId === undefined
			? await scanCwdRunRefs(ctx.cwd)
			: await listSessionRunRefs(ctx.cwd, sessionId);
	let active = refs.filter(isActive);
	if (active.length === 0 && sessionId !== undefined) {
		// Legacy runs without session metadata cannot be attributed to a
		// session; keep them killable from the session cwd instead of
		// silently ignoring a still-running worker.
		active = (await scanCwdRunRefs(ctx.cwd)).filter(
			(ref) => ref.parentSessionId === undefined && isActive(ref),
		);
	}
	return active.map((ref) => ({ runId: ref.runId, status: ref.status, ref }));
}

async function killSubagent(
	ctx: ExtensionCommandContext,
	runId: string,
	ref?: SessionRunRef,
): Promise<Awaited<ReturnType<typeof interruptRun>>> {
	return await interruptRun({
		cwd: ref?.cwd ?? ctx.cwd,
		runsDir: ref?.runsDir,
		runId,
		reason: "killed via /subagent kill",
	});
}

function notifyKillResult(
	ctx: ExtensionCommandContext,
	result: Awaited<ReturnType<typeof interruptRun>>,
): void {
	const prefix = `Subagent ${result.runId}`;
	if (result.status === "interrupt-requested") {
		ctx.ui.notify?.(`${prefix}: kill requested.`, "info");
		return;
	}
	if (result.status === "already-terminal") {
		ctx.ui.notify?.(`${prefix}: already finished.`, "info");
		return;
	}
	if (result.status === "not-found") {
		ctx.ui.notify?.(`${prefix}: run not found.`, "warning");
		return;
	}
	ctx.ui.notify?.(`${prefix}: kill is unsupported for this run.`, "warning");
}

async function handleKillCommand(
	args: string,
	ctx: ExtensionCommandContext,
): Promise<boolean> {
	const match = /^kill(?:\s+(\S+))?$/.exec(args);
	if (match === null) return false;
	const target = match[1];
	const numericTarget = target !== undefined && /^[0-9]+$/.test(target);
	if (
		target !== undefined &&
		target !== "all" &&
		!numericTarget &&
		!isSafeId(target)
	) {
		ctx.ui.notify?.(
			"Invalid subagent target. Use a session number, a run ID, or all.",
			"warning",
		);
		return true;
	}
	if (numericTarget && (!Number.isSafeInteger(Number(target)) || Number(target) < 1)) {
		ctx.ui.notify?.(
			"Invalid subagent number. Use a positive session number, a run ID, or all.",
			"warning",
		);
		return true;
	}

	if (target !== undefined && target !== "all") {
		const sessionId = currentSessionIdFromCtx(ctx);
		const resolution = await resolveSessionRunTarget(
			ctx.cwd,
			sessionId,
			numericTarget ? Number(target) : target,
		);
		if (resolution.target === null) {
			ctx.ui.notify?.(
				numericTarget
					? `Subagent #${target} was not found in this session.`
					: `Subagent ${target}: run not found.`,
				"warning",
			);
			return true;
		}
		const { ref } = resolution.target;
		const result = await killSubagent(ctx, ref.runId, ref);
		notifyKillResult(ctx, result);
		return true;
	}

	const active = await activeSessionRuns(ctx);
	if (target === undefined && active.length === 0) {
		ctx.ui.notify?.("No active subagent runs to kill.", "info");
		return true;
	}
	if (target === undefined && active.length > 1) {
		ctx.ui.notify?.(
			"Multiple active subagents found. Use `/subagent kill <number|runId>` or `/subagent kill all`.",
			"warning",
		);
		return true;
	}
	const targets = target === "all" ? active : [active[0]!];
	if (targets.length === 0) {
		ctx.ui.notify?.("No active subagent runs to kill.", "info");
		return true;
	}
	if (targets.length === 1 && target !== "all") {
		const only = targets[0]!;
		const result = await killSubagent(ctx, only.runId, only.ref);
		notifyKillResult(ctx, result);
		return true;
	}
	const results = await Promise.all(
		targets.map(async (entry) => {
			try {
				return await killSubagent(ctx, entry.runId, entry.ref);
			} catch {
				return null;
			}
		}),
	);
	const requested = results.filter(
		(result) => result?.status === "interrupt-requested",
	).length;
	const alreadyFinished = results.filter(
		(result) => result?.status === "already-terminal",
	).length;
	const unsupported = results.filter(
		(result) => result?.status === "unsupported",
	).length;
	const notFoundOrFailed = results.length - requested - alreadyFinished - unsupported;
	const details = [`${requested} kill requested`];
	if (alreadyFinished > 0) details.push(`${alreadyFinished} already finished`);
	if (unsupported > 0) details.push(`${unsupported} unsupported`);
	if (notFoundOrFailed > 0) details.push(`${notFoundOrFailed} failed or not found`);
	ctx.ui.notify?.(
		`Kill all: ${details.join(", ")}.`,
		notFoundOrFailed > 0 ? "warning" : "info",
	);
	return true;
}

export {
	activeSessionRuns,
	killSubagent,
	notifyKillResult,
	handleKillCommand,
};
