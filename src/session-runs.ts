import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { listRunLocators } from "./orchestrate/run-ref.ts";

const RUNS_DIR = ".pi/agent/runs";

export async function readJson(file: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(file, "utf8"));
	} catch {
		return null;
	}
}

/** Lightweight identity of one durable run, independent of any one cwd. */
export interface SessionRunRef {
	runId: string;
	cwd: string;
	runsDir: string;
	status: string;
	startedAt: number;
	sessionOrdinal?: number;
	parentSessionId?: string;
}

export interface ResolvedSessionRunTarget {
	ref: SessionRunRef;
	/** Persisted session ordinal, else the 1-based chronological position in its resolution scope. */
	number: number;
}

export interface SessionRunResolution {
	target: ResolvedSessionRunTarget | null;
	hasAnyRuns: boolean;
}

function compareRunRefsOldest(a: SessionRunRef, b: SessionRunRef): number {
	if (
		a.sessionOrdinal !== undefined &&
		b.sessionOrdinal !== undefined &&
		a.sessionOrdinal !== b.sessionOrdinal
	)
		return a.sessionOrdinal - b.sessionOrdinal;
	return a.startedAt - b.startedAt || a.runId.localeCompare(b.runId);
}

function sessionRunRefFromRecord(
	cwd: string,
	runsDir: string,
	record: Record<string, unknown>,
): SessionRunRef | null {
	if (typeof record.runId !== "string") return null;
	const startedAt = Date.parse(
		typeof record.startedAt === "string" ? record.startedAt : "",
	);
	if (!Number.isFinite(startedAt)) return null;
	return {
		runId: record.runId,
		cwd,
		runsDir,
		status: typeof record.status === "string" ? record.status : "running",
		startedAt,
		...(
			typeof record.sessionOrdinal === "number" &&
			Number.isInteger(record.sessionOrdinal) &&
			record.sessionOrdinal > 0
				? { sessionOrdinal: record.sessionOrdinal }
				: {}
		),
		...(
			typeof record.parentSessionId === "string" &&
			record.parentSessionId.length > 0
				? { parentSessionId: record.parentSessionId }
				: {}
		),
	};
}

/** Scan one cwd's default runs directory for light run refs, oldest first. */
export async function scanCwdRunRefs(cwd: string): Promise<SessionRunRef[]> {
	const runsRoot = join(cwd, RUNS_DIR);
	const names = await readdir(runsRoot, { withFileTypes: true }).catch(
		() => [],
	);
	const refs: SessionRunRef[] = [];
	for (const name of names) {
		if (!name.isDirectory()) continue;
		const raw = await readJson(join(runsRoot, name.name, "run.json"));
		if (raw === null || typeof raw !== "object") continue;
		const ref = sessionRunRefFromRecord(
			cwd,
			RUNS_DIR,
			raw as Record<string, unknown>,
		);
		if (ref !== null) refs.push(ref);
	}
	refs.sort(compareRunRefsOldest);
	return refs;
}

/**
 * List one session's runs oldest-first, across every cwd the session
 * launched into. Runs are found both in the session cwd's runs directory and
 * through the global run locator index, so a run launched with a task cwd in
 * another worktree is still part of its launching session.
 */
export async function listSessionRunRefs(
	cwd: string,
	sessionId: string,
): Promise<SessionRunRef[]> {
	const byRunId = new Map<string, SessionRunRef>();
	const add = (ref: SessionRunRef): void => {
		if (!byRunId.has(ref.runId)) byRunId.set(ref.runId, ref);
	};
	for (const ref of await scanCwdRunRefs(cwd)) {
		if (ref.parentSessionId === sessionId) add(ref);
	}
	const { locators } = await listRunLocators().catch(() => ({
		locators: [] as Awaited<ReturnType<typeof listRunLocators>>["locators"],
	}));
	for (const locator of locators) {
		if (locator.parentSessionId !== sessionId || byRunId.has(locator.runId))
			continue;
		const runsDir = locator.runsDir ?? RUNS_DIR;
		const raw = await readJson(
			join(locator.cwd, runsDir, locator.runId, "run.json"),
		);
		if (raw === null || typeof raw !== "object") continue;
		const ref = sessionRunRefFromRecord(
			locator.cwd,
			runsDir,
			raw as Record<string, unknown>,
		);
		if (ref !== null) add({ ...ref, parentSessionId: ref.parentSessionId ?? locator.parentSessionId });
	}
	return [...byRunId.values()].sort(compareRunRefsOldest);
}

/**
 * Resolve a subagent target — a one-based session number, an explicit runId,
 * or the `"latest"` sentinel — within the current session. Session runs are
 * searched across cwds (see {@link listSessionRunRefs}); explicit runIds from
 * a different session are never exposed. Legacy runs without session metadata
 * fall back to positional resolution inside the session cwd.
 */
export async function resolveSessionRunTarget(
	cwd: string,
	sessionId: string | undefined,
	target: number | string,
): Promise<SessionRunResolution> {
	let cwdRefs: SessionRunRef[] | undefined;
	const loadCwdRefs = async (): Promise<SessionRunRef[]> =>
		(cwdRefs ??= await scanCwdRunRefs(cwd));
	const sessionRefs =
		sessionId !== undefined
			? await listSessionRunRefs(cwd, sessionId)
			: await loadCwdRefs();
	let hasAnyRuns = sessionRefs.length > 0;
	const displayNumber = (
		refs: SessionRunRef[],
		ref: SessionRunRef,
	): number => ref.sessionOrdinal ?? refs.indexOf(ref) + 1;

	if (typeof target === "number") {
		if (sessionId !== undefined) {
			const hit = sessionRefs.find(
				(ref) => ref.sessionOrdinal === target,
			);
			if (hit !== undefined)
				return { target: { ref: hit, number: target }, hasAnyRuns };
			if (sessionRefs.length > 0) {
				if (
					sessionRefs.every((ref) => ref.sessionOrdinal === undefined)
				) {
					const byPosition = sessionRefs[target - 1];
					return byPosition === undefined
						? { target: null, hasAnyRuns }
						: { target: { ref: byPosition, number: target }, hasAnyRuns };
				}
				return { target: null, hasAnyRuns };
			}
		}
		const refs = sessionId === undefined ? sessionRefs : await loadCwdRefs();
		hasAnyRuns ||= refs.length > 0;
		const byPosition = refs[target - 1];
		return byPosition === undefined
			? { target: null, hasAnyRuns }
			: { target: { ref: byPosition, number: target }, hasAnyRuns };
	}

	if (target === "latest") {
		const hit = sessionRefs.at(-1);
		if (hit !== undefined)
			return {
				target: { ref: hit, number: displayNumber(sessionRefs, hit) },
				hasAnyRuns,
			};
		const refs = await loadCwdRefs();
		hasAnyRuns ||= refs.length > 0;
		const fallback = refs.at(-1);
		return fallback === undefined
			? { target: null, hasAnyRuns }
			: {
					target: { ref: fallback, number: displayNumber(refs, fallback) },
					hasAnyRuns,
			};
	}

	const hit = sessionRefs.find((ref) => ref.runId === target);
	if (hit !== undefined)
		return {
			target: { ref: hit, number: displayNumber(sessionRefs, hit) },
			hasAnyRuns,
		};
	const refs = await loadCwdRefs();
	hasAnyRuns ||= refs.length > 0;
	const legacyHit = refs.find((ref) => ref.runId === target);
	if (
		legacyHit !== undefined &&
		(sessionId === undefined || legacyHit.parentSessionId === undefined)
	)
		return {
			target: {
				ref: legacyHit,
				number: displayNumber(refs, legacyHit),
			},
			hasAnyRuns,
		};
	return { target: null, hasAnyRuns };
}

