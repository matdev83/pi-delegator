import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type, type TSchema } from "typebox";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	applyAgentRuntimeDefaults,
	loadAgentByName,
	type AgentDefinition,
} from "../agents.ts";
import {
	catalogEntries,
	discoverSubagentCatalog,
	formatAgentCatalogText,
} from "../catalog.ts";
import {
	appendRunEvent,
	createAttemptArtifactStore,
	readRunRecord,
	setRunDependency,
	type ArtifactRef,
	type ResultEnvelope,
	type ResultMetadata,
	type ToolResultBudgetMetadata,
} from "../artifacts/index.ts";
import {
	AGENT_SCOPES,
	ASYNC_DEPENDENCIES,
	BACKENDS,
	EXECUTION_MODES,
	ON_COMPLETE_ACTIONS,
	THINKING_LEVELS,
	WORKSPACE_MODES,
	WORKTREE_POLICIES,
	DEFAULT_INACTIVITY_TIMEOUT_SECONDS,
	DEFAULT_RECOVERY_INACTIVITY_SECONDS,
	type ExecutionMode,
	type ResolveInput,
	type ResolveValidationFailure,
	type ResolvedBackend,
} from "../core/constants.ts";
import { resolveBackend } from "../core/resolver.ts";
import { isSafeId } from "../core/identifiers.ts";
import { clip, visibleLength } from "../core/text-width.ts";
import { validateResolveInput } from "../core/validation.ts";
import {
	startAsyncParallelSubagentRuns,
	startAsyncSubagentRun,
	armCompletionMonitorForRun,
} from "./async.ts";
import { interruptRun } from "./interrupt.ts";
import { reconcileSubagentRun } from "./reconcile.ts";
import { resolveRunRef, listRunLocators } from "./run-ref.ts";
import {
	DEFAULT_PARALLEL_CONCURRENCY,
	runParallelSubagentTasks,
	runSubagentTask,
} from "./run.ts";
import {
	getRunLogs,
	getRunStatus,
	isTerminalStatus,
	waitForRun,
} from "./status.ts";
import { showSubagentPanel } from "../panel.ts";
import {
	attachProgress,
	bindProgress,
	formatProgress,
	getProgress,
	resetProgress,
	settleProgress,
	type LiveProgress,
} from "../live-progress.ts";
import { resetLiveTranscripts } from "../live-transcript.ts";
import {
	currentSessionIdFromCtx,
	listSessionRuns,
	openSubagentWatch,
	registerSubagentWatchShortcuts,
} from "../watch.ts";
import { listSessionRunRefs } from "../session-runs.ts";
import { WorkspacePolicyError } from "../workspace/worktree.ts";
import {
	SingleLineComponent,
	HiddenComponent,
	ProgressLineComponent,
	subagentNumberSuffix,
	formatSessionOrdinals,
	resetWidgetOrdinals,
	widgetOrdinalFor,
} from "../core/components.ts";
import { lifecycleAction, InputValidationError } from "./lifecycle.ts";
import {
	TOOL_NAME,
	isRecord,
	resultPayloadIsRunning,
	textResult,
	completionNotificationWanted,
	SUBAGENT_COMPLETION_MESSAGE_TYPE,
	type SubagentMessageSender,
	type ToolTextContent,
} from "./tool-contract.ts";
import {
	OUTPUT_PREVIEW_MAX_BYTES,
	OUTPUT_PREVIEW_TOTAL_MAX_BYTES,
	readOutputPreview,
	type OutputPreview,
} from "../output-preview.ts";
import {
	resultSummary,
	artifactSummary,
	compactResult,
	compactResults,
	subagentCallSummary,
	validationFailure,
	executionMode,
	unsupportedPathError,
	writeUnsupportedResult,
	isRunAction,
	isLogsAction,
	agentRequests,
} from "./result-compact.ts";
import type {
	ToolUpdateCallback,
	NotificationContext,
	ProjectAgentApprovalContext,
	AgentRequest,
} from "./result-compact.ts";
import {
	activeSessionRuns,
	killSubagent,
	notifyKillResult,
	handleKillCommand,
} from "./kill-orchestrator.ts";

const SANDBOX_SCHEMA = Type.Union(
	[
		Type.Boolean(),
		Type.Null(),
		Type.Object({
			allowedDomains: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						'Network domains the sandboxed child may reach, e.g. "api.anthropic.com" or "*.npmjs.org". Model-backed sandboxed runs must include their provider endpoint. Omitted means deny-all network.',
				}),
			),
		}),
	],
	{
		description:
			"true = offline OS sandbox; { allowedDomains: [...] } = sandbox with explicit network egress; false/null = no sandbox.",
	},
);
const SUBAGENT_TASK_SCHEMA = Type.Object({
	agent: Type.Optional(Type.String({ minLength: 1 })),
	task: Type.Optional(Type.String({ minLength: 1 })),
	roleContext: Type.Optional(Type.String({ minLength: 1 })),
	agentScope: Type.Optional(
		Type.Union(AGENT_SCOPES.map((value) => Type.Literal(value))),
	),
	confirmProjectAgents: Type.Optional(Type.Boolean()),
	sandbox: Type.Optional(SANDBOX_SCHEMA),
	visible: Type.Optional(Type.Boolean()),
	cwd: Type.Optional(Type.String({ minLength: 1 })),
	model: Type.Optional(Type.String({ minLength: 1 })),
	thinking: Type.Optional(
		Type.Union(THINKING_LEVELS.map((value) => Type.Literal(value))),
	),
	tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	systemPrompt: Type.Optional(Type.String({ minLength: 1 })),
	skills: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	extensions: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	captureToolCalls: Type.Optional(
		Type.Boolean({
			description:
				"Capture redacted child tool-call telemetry as artifacts. Default false.",
		}),
	),
	inactivityTimeoutSeconds: Type.Optional(
		Type.Number({
			minimum: 0,
			description: `Maximum idle time in seconds without transcript, tool, output, or worker activity. Default ${DEFAULT_INACTIVITY_TIMEOUT_SECONDS} seconds; set to 0 to disable.`,
		}),
	),
	recoveryInactivitySeconds: Type.Optional(
		Type.Number({
			minimum: 0,
			description: `Idle time in seconds before the subagent is probed with a session finish prompt (inline backend only). Default ${DEFAULT_RECOVERY_INACTIVITY_SECONDS} seconds; set to 0 to disable.`,
		}),
	),
});

interface ToolResultEnvelopeContent {
	type: "result_envelope";
	resultEnvelope: ResultEnvelope;
}

interface ToolResultDetails {
	resolved?: ResolvedBackend;
	waited?: {
		backend: string;
		status: string;
		outcome: string;
		snapshot: string[];
	};
}

function getExecuteParams(first: unknown, second: unknown): unknown {
	return second === undefined ? first : second;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
	return isRecord(value) && typeof value.aborted === "boolean";
}

function normalizeExecuteArgs(args: unknown[]): {
	params: unknown;
	toolCallId?: string;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateCallback;
	ctx?: unknown;
} {
	const [first, second, third, fourth, fifth] = args;
	const params = getExecuteParams(first, second);

	// Pi has shipped both execute(toolCallId, params, signal, onUpdate, ctx)
	// and execute(toolCallId, params, onUpdate, ctx, signal) call orders. Support
	// both so context-scoped metadata (cwd/session) and cancellation survive either
	// host version.
	if (typeof third === "function") {
		return {
			params,
			...(typeof first === "string" ? { toolCallId: first } : {}),
			onUpdate: third as ToolUpdateCallback,
			ctx: fourth,
			...(isAbortSignalLike(fifth) ? { signal: fifth } : {}),
		};
	}

	if (isAbortSignalLike(fifth) && !isAbortSignalLike(third)) {
		return {
			params,
			...(typeof first === "string" ? { toolCallId: first } : {}),
			signal: fifth,
			...(typeof fourth === "function"
				? { onUpdate: fourth as ToolUpdateCallback }
				: { ctx: fourth }),
		};
	}

	return {
		params,
		...(typeof first === "string" ? { toolCallId: first } : {}),
		...(isAbortSignalLike(third) ? { signal: third } : {}),
		...(typeof fourth === "function"
			? { onUpdate: fourth as ToolUpdateCallback }
			: {}),
		ctx: fifth,
	};
}

function getCwd(ctx: unknown): string {
	if (isRecord(ctx) && typeof ctx.cwd === "string" && ctx.cwd.length > 0)
		return ctx.cwd;
	return process.cwd();
}

function parentSessionIdFromCtx(ctx: unknown): string | undefined {
	if (!isRecord(ctx)) return undefined;
	const sessionManager = ctx.sessionManager;
	if (
		!isRecord(sessionManager) ||
		typeof sessionManager.getSessionId !== "function"
	)
		return undefined;
	try {
		const id = (sessionManager.getSessionId as () => unknown)();
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

/**
 * `provider/id` of the model the host Pi session is currently running.
 *
 * A run that names no model must not fall back to the legacy
 * `settings.defaultModel`: Pi 1.0's own session does not honour that key, so the
 * value is routinely stale or points at a provider registered by an extension
 * (which an inline worker's private model runtime cannot authenticate against).
 * Inheriting the host model keeps agentless runs on a model the parent session
 * has already proven it can use.
 */
function hostModelRefFromCtx(ctx: unknown): string | undefined {
	if (!isRecord(ctx)) return undefined;
	const model = ctx.model;
	if (!isRecord(model)) return undefined;
	const { provider, id } = model as { provider?: unknown; id?: unknown };
	if (typeof provider !== "string" || provider.length === 0) return undefined;
	if (typeof id !== "string" || id.length === 0) return undefined;
	return `${provider}/${id}`;
}

async function maybeConfirmProjectAgents(
	input: ResolveInput,
	cwd: string,
	ctx?: ProjectAgentApprovalContext,
): Promise<void> {
	const projectAgents: AgentDefinition[] = [];
	for (const request of agentRequests(input)) {
		if (
			request.confirmProjectAgents === false ||
			request.agentScope === "global"
		)
			continue;
		const requestCwd = resolve(cwd, request.cwd ?? ".");
		const agent = await loadAgentByName(
			request.agent,
			requestCwd,
			request.agentScope,
		);
		if (
			agent?.source === "project" &&
			!projectAgents.some(
				(candidate) => candidate.sourcePath === agent.sourcePath,
			)
		) {
			projectAgents.push(agent);
		}
	}
	if (projectAgents.length === 0) return;

	const names = projectAgents.map((agent) => agent.displayName).join(", ");
	const sources = projectAgents.map((agent) => agent.sourcePath).join("\n");
	if (ctx?.hasUI && ctx.ui?.confirm) {
		const approved = await ctx.ui.confirm(
			"Run project-local subagent definitions?",
			`Agents: ${names}\nSources:\n${sources}\n\nProject agents are repository-controlled. Continue only for trusted repositories.`,
		);
		if (!approved)
			throw new Error(
				"Canceled: project-local subagent definitions were not approved.",
			);
		return;
	}

	throw new Error(
		"Project-local subagent definitions require interactive approval or confirmProjectAgents:false.",
	);
}


async function sessionOrdinalForRun(
	cwd: string,
	runsDir: string | undefined,
	runId: string,
): Promise<number | undefined> {
	try {
		const record = await readRunRecord({ cwd, runsDir, runId });
		return record?.sessionOrdinal;
	} catch {
		return undefined;
	}
}

async function completionPayload(result: ResultEnvelope, mode: ExecutionMode, runsDir?: string) {
	const outputPreview = await readOutputPreview(
		result.cwd,
		result.artifacts,
	);
	const sessionOrdinal = await sessionOrdinalForRun(
		result.cwd,
		runsDir,
		result.runId,
	);
	return {
		tool: TOOL_NAME,
		event: "complete",
		mode,
		runId: result.runId,
		attemptId: result.attemptId,
		...(sessionOrdinal === undefined ? {} : { sessionOrdinal }),
		backend: result.backend,
		status: result.status,
		failureKind: result.failureKind,
		durationMs: result.durationMs,
		...(outputPreview === undefined ? {} : outputPreview),
		artifacts: artifactSummary(result.artifacts),
	};
}

async function notifyCompletion(
	input: ResolveInput,
	result: ResultEnvelope,
	mode: ExecutionMode,
	ctx?: NotificationContext,
	sender?: SubagentMessageSender,
): Promise<number> {
	if (!completionNotificationWanted(input)) return 0;
	const payload = await completionPayload(result, mode, input.runsDir);
	const label =
		payload.sessionOrdinal === undefined
			? `subagent ${result.runId}/${result.attemptId}`
			: `subagent #${payload.sessionOrdinal} (${result.runId}/${result.attemptId})`;
	let updatesSent = 0;
	const sendMessage = sender?.sendMessage ?? ctx?.sendMessage;
	if (typeof sendMessage === "function") {
		try {
			const duration =
				typeof result.durationMs === "number" && result.durationMs > 0
					? ` after ${Math.max(1, Math.round(result.durationMs / 1000))}s`
					: "";
			const lines = [
				`Background ${label} ${result.status} via the ${result.backend} backend${duration}.`,
				...(result.failureKind
					? [`Failure kind: ${result.failureKind}.`]
					: []),
				...(typeof payload.output === "string" && payload.output.trim().length > 0
					? ["", "Output preview:", payload.output.trim()]
					: []),
				"",
				`Inspect it with subagent {action:"status",runId:"${result.runId}"} or {action:"wait",runId:"${result.runId}"} (the session number also works); do not re-run the task.`,
			];
			await sendMessage(
				{
					customType: SUBAGENT_COMPLETION_MESSAGE_TYPE,
					content: lines.join("\n"),
					display: true,
					details: payload,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
			updatesSent += 1;
		} catch {
			// Completion notifications must not change the task result.
		}
	}
	try {
		ctx?.ui?.notify?.(
			`${label} ${result.status}`,
			result.status === "completed" ? "info" : "warning",
		);
		if (ctx?.ui?.notify) updatesSent += 1;
	} catch {
		// Completion notifications must not change the task result.
	}
	return updatesSent;
}

/**
 * Re-arm completion monitors for this session's durable async runs after a
 * host restart. Still-running runs always re-arm and deliver when they
 * finish. A run that is already terminal only (re)delivers when its launch
 * recorded a pending marker (`completion.notified === false` on the run
 * record): runs finished before that marker existed, synchronously
 * delivered runs, and detached runs have no marker, and resurrecting them
 * on session start would spam long-gone completions into the resumed
 * session. Delivery records `completion.notified` on both the result and
 * the run record so notices are not repeated.
 */
export async function resumePendingCompletionNotifications(
	sender: SubagentMessageSender | undefined,
	ctx: unknown,
): Promise<void> {
	if (!isRecord(ctx) || typeof ctx.cwd !== "string") return;
	const sessionId = currentSessionIdFromCtx(
		ctx as unknown as Parameters<typeof currentSessionIdFromCtx>[0],
	);
	if (sessionId === undefined) return;
	const refs = await listSessionRunRefs(ctx.cwd, sessionId).catch(() => []);
	for (const ref of refs.slice(-100)) {
		try {
			const record = await readRunRecord({
				cwd: ref.cwd,
				runsDir: ref.runsDir,
				runId: ref.runId,
			});
			if (record?.latestAttemptId === undefined || record.latestAttemptId === null) continue;
			if (
				isTerminalStatus(record.status) &&
				record.completion?.notified !== false
			)
				continue;
			const workerRaw = await readFile(
				join(
					ref.cwd,
					ref.runsDir,
					ref.runId,
					"attempts",
					record.latestAttemptId,
					"worker.json",
				),
				"utf8",
			).catch(() => null);
			if (workerRaw === null) continue;
			const parsed: unknown = JSON.parse(workerRaw);
			const input = isRecord(parsed) && isRecord(parsed.input) ? parsed.input : null;
			if (input === null) continue;
			const mode = record.mode === "parallel" ? "parallel" : "single";
			await armCompletionMonitorForRun({
				cwd: ref.cwd,
				runsDir: ref.runsDir,
				runId: ref.runId,
				attemptId: record.latestAttemptId,
				input: input as ResolveInput,
				mode,
				onComplete: (completed, completedMode) =>
					notifyCompletion(
						input as ResolveInput,
						completed,
						completedMode,
						ctx as NotificationContext,
						sender,
					),
			});
		} catch {
			// Resume must never break session startup, nor block other runs.
		}
	}
}

export function buildSubagentToolDefinition(
	description: string,
	promptGuidelines: string[],
	definitionOptions?: { messageSender?: SubagentMessageSender },
): ToolDefinition {
	return {
		name: TOOL_NAME,
		label: "Subagent",
		description,
		promptGuidelines,
		parameters: Type.Object({
			backend: Type.Optional(
				Type.Union(BACKENDS.map((value) => Type.Literal(value))),
			),
			visible: Type.Optional(Type.Boolean()),
			sandbox: Type.Optional(SANDBOX_SCHEMA),
			agent: Type.Optional(Type.String({ minLength: 1 })),
			task: Type.Optional(Type.String({ minLength: 1 })),
			roleContext: Type.Optional(Type.String({ minLength: 1 })),
			agentScope: Type.Optional(
				Type.Union(AGENT_SCOPES.map((value) => Type.Literal(value))),
			),
			confirmProjectAgents: Type.Optional(Type.Boolean()),
			mode: Type.Optional(
				Type.Union(EXECUTION_MODES.map((value) => Type.Literal(value))),
			),
			tasks: Type.Optional(Type.Array(SUBAGENT_TASK_SCHEMA, { minItems: 1 })),
			concurrency: Type.Optional(
				Type.Number({
					minimum: 1,
					description: `Maximum parallel runs to launch at once. Default ${DEFAULT_PARALLEL_CONCURRENCY}.`,
				}),
			),
			failFast: Type.Optional(
				Type.Boolean({
					description:
						"For synchronous parallel runs, stop scheduling additional siblings after the first failed result.",
				}),
			),
			cancelSiblingsOnFailure: Type.Optional(
				Type.Boolean({
					description:
						"For synchronous parallel runs, abort already-running siblings after the first failed result. Implies fail-fast scheduling.",
				}),
			),
			asyncDependency: Type.Optional(
				Type.Union(
					ASYNC_DEPENDENCIES.map((value) => Type.Literal(value)),
					{
						description:
							"Whether an async run is needed before final, background, or unclassified.",
					},
				),
			),
			workspace: Type.Optional(
				Type.Union([
					Type.Union(WORKSPACE_MODES.map((value) => Type.Literal(value))),
					Type.Object({
						mode: Type.Optional(
							Type.Union(WORKSPACE_MODES.map((value) => Type.Literal(value))),
						),
						path: Type.Optional(Type.String({ minLength: 1 })),
					}),
				]),
			),
			worktree: Type.Optional(
				Type.Union([Type.Boolean(), Type.String({ minLength: 1 })]),
			),
			worktreePolicy: Type.Optional(
				Type.Union(WORKTREE_POLICIES.map((value) => Type.Literal(value))),
			),
			cwd: Type.Optional(Type.String({ minLength: 1 })),
			inactivityTimeoutSeconds: Type.Optional(
				Type.Number({
					minimum: 0,
					description: `Maximum idle time in seconds without transcript, tool, output, or worker activity. Default ${DEFAULT_INACTIVITY_TIMEOUT_SECONDS} seconds; set to 0 to disable.`,
				}),
			),
			recoveryInactivitySeconds: Type.Optional(
				Type.Number({
					minimum: 0,
					description: `Idle time in seconds before the subagent is probed with a session finish prompt (inline backend only). Default ${DEFAULT_RECOVERY_INACTIVITY_SECONDS} seconds; set to 0 to disable.`,
				}),
			),
			async: Type.Optional(Type.Boolean()),
			onComplete: Type.Optional(
				Type.Union(ON_COMPLETE_ACTIONS.map((value) => Type.Literal(value))),
			),
			model: Type.Optional(
				Type.String({
					minLength: 1,
					description:
						"Optional Pi model pattern or provider/model id for model-backed subagents.",
				}),
			),
			tools: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						"Optional tool allowlist. With a named agent this may only narrow the agent-declared tools. Use [] to disable tools.",
				}),
			),
			systemPrompt: Type.Optional(
				Type.String({
					minLength: 1,
					description:
						"Optional compiled system prompt. When provided, it replaces the named agent prompt body but not agent frontmatter policy.",
				}),
			),
			skills: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						"Additional Pi skill paths to load. Omit to use ambient discovery; pass [] to disable child skills.",
				}),
			),
			extensions: Type.Optional(
				Type.Array(Type.String({ minLength: 1 }), {
					description:
						"Additional Pi extension paths to load. Omit to use ambient discovery; pass [] to disable child extensions.",
				}),
			),
			runsDir: Type.Optional(
				Type.String({
					minLength: 1,
					description: "Safe relative run/artifact root under cwd.",
				}),
			),
			correlationId: Type.Optional(
				Type.String({
					minLength: 1,
					description: "External correlation label; no aggregation semantics.",
				}),
			),
			captureToolCalls: Type.Optional(
				Type.Boolean({
					description:
						"Capture redacted child tool-call telemetry (tool names, durations, statuses; no args/results) as run artifacts. Default false.",
				}),
			),
			thinking: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((value) => Type.Literal(value)),
					{ description: "Optional Pi thinking/reasoning level." },
				),
			),
			thinkingLevel: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((value) => Type.Literal(value)),
					{ description: "Alias for thinking." },
				),
			),
			reasoningLevel: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((value) => Type.Literal(value)),
					{ description: "Alias for thinking." },
				),
			),
			action: Type.Optional(
				Type.Union(
					[
						Type.Literal("run"),
						Type.Literal("agents"),
						Type.Literal("runs"),
						Type.Literal("status"),
						Type.Literal("logs"),
						Type.Literal("wait"),
						Type.Literal("interrupt"),
						Type.Literal("mark-background"),
						Type.Literal("reconcile"),
					],
					{
						default: "run",
						description:
							'What to do. Default "run" starts a new subagent. agents lists discovered profiles. status/logs/wait/interrupt/mark-background/reconcile operate on an existing runId.',
					},
				),
			),
			runId: Type.Optional(Type.String({ minLength: 1 })),
			attemptId: Type.Optional(Type.String({ minLength: 1 })),
			taskId: Type.Optional(
				Type.String({
					minLength: 1,
					description: "Deprecated alias for attemptId when reading old runs.",
				}),
			),
			pollIntervalMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
			reason: Type.Optional(Type.String({ minLength: 1 })),
			signal: Type.Optional(
				Type.Union([
					Type.Literal("SIGINT"),
					Type.Literal("SIGTERM"),
					Type.Literal("SIGKILL"),
				]),
			),
			scope: Type.Optional(
				Type.Union(
					[
						Type.Literal("session"),
						Type.Literal("cwd"),
						Type.Literal("all"),
					],
					{
						description:
							'With action:"runs", restrict the listing to the current session (default), the current cwd, or all located runs. Ignored otherwise.',
					},
				),
			),
			limit: Type.Optional(
				Type.Number({
					minimum: 1,
					maximum: 50,
					description:
						"With action:\"runs\", maximum number of runs to return (default 10, max 50). Ignored otherwise.",
				}),
			),
		}),
		renderCall(args, theme, context) {
			if (isLogsAction(args)) return new HiddenComponent();
			const widgetOrdinal = isRunAction(args)
				? widgetOrdinalFor(context?.toolCallId)
				: undefined;
			const summary = subagentCallSummary(args);
			const rest = summary.startsWith("subagent ")
				? summary.slice("subagent ".length)
				: summary;
			const makeBase = (progress: LiveProgress | undefined) => {
				const hasPersistedNumber =
					progress?.sessionOrdinal !== undefined ||
					(progress?.sessionOrdinals?.length ?? 0) > 0;
				const numberSource = hasPersistedNumber
					? progress
					: widgetOrdinal === undefined
						? progress
						: ({ ...progress, sessionOrdinal: widgetOrdinal } as LiveProgress);
				const title = theme.fg(
					"toolTitle",
					theme.bold(`subagent${subagentNumberSuffix(numberSource)}`),
				);
				return `${title} ${theme.fg("muted", rest)}`;
			};
			if (
				isRunAction(args) &&
				context?.toolCallId &&
				typeof context.invalidate === "function"
			) {
				// Pi may reuse the render-context object while redrawing multiple tool
				// rows. Capture per-execution values now; retaining `context` would let
				// an older component follow a later call after the host mutates it.
				const toolCallId = context.toolCallId;
				const invalidate = context.invalidate;
				const requestedCwd =
					isRecord(args) &&
					typeof args.cwd === "string" &&
					args.cwd.length > 0
						? args.cwd
						: context.cwd;
				attachProgress(toolCallId, requestedCwd, () => invalidate());
				return new ProgressLineComponent(makeBase, toolCallId);
			}
			return new SingleLineComponent(makeBase(undefined));
		},
		renderResult(result, options, theme, context) {
			const payload = result.details ?? (() => {
				const text = result.content.find(
					(item): item is ToolTextContent => item.type === "text",
				)?.text;
				if (text === undefined) return undefined;
				try {
					return JSON.parse(text) as unknown;
				} catch {
					return text;
				}
			})();
			const summary = resultSummary(
				isRecord(payload) && "result" in payload ? payload.result : payload,
			);
			const settledStatus =
				isRecord(payload) && "result" in payload && isRecord(payload.result)
					? payload.result.status
					: isRecord(payload)
						? payload.status
					: undefined;
			const runningLaunch =
				!result.isError && resultPayloadIsRunning(payload);
			if (!options.isPartial && context?.toolCallId && !runningLaunch) {
				const terminalStatus =
					settledStatus === "failed" ||
					settledStatus === "cancelled" ||
					settledStatus === "completed"
						? settledStatus
						: "completed";
				settleProgress(context.toolCallId, terminalStatus);
			}
			if (
				isLogsAction(context?.args) ||
				(isRecord(payload) && payload.action === "logs")
			)
				return new HiddenComponent();
			const color = options.isPartial
				? "warning"
				: settledStatus === "failed" ||
					settledStatus === "cancelled" ||
					settledStatus === "not-found"
					? "error"
					: "success";
			const ordinalSuffix = (): string => {
				const fromNumbers = (value: unknown): number[] | undefined => {
					if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
						return undefined;
					return [value];
				};
				if (isRecord(payload)) {
					if (Array.isArray(payload.sessionOrdinals)) {
						const ordinals = payload.sessionOrdinals.flatMap(
							(value) => fromNumbers(value) ?? [],
						);
						if (ordinals.length > 0) return formatSessionOrdinals(ordinals);
					}
					const direct =
						fromNumbers(payload.sessionOrdinal) ??
						fromNumbers(isRecord(payload.result) ? payload.result.sessionOrdinal : undefined) ??
						fromNumbers(isRecord(payload.snapshot) ? payload.snapshot.sessionOrdinal : undefined) ??
						fromNumbers(
							isRecord(payload.waited) && isRecord(payload.waited.snapshot)
								? payload.waited.snapshot.sessionOrdinal
								: undefined,
						);
					if (direct !== undefined) return formatSessionOrdinals(direct);
					if (Array.isArray(payload.results)) {
						const ordinals = payload.results.flatMap((entry) =>
							isRecord(entry) ? (fromNumbers(entry.sessionOrdinal) ?? []) : [],
						);
						if (ordinals.length > 0) return formatSessionOrdinals(ordinals);
					}
				}
				const progress = context?.toolCallId
					? getProgress(context.toolCallId)
					: undefined;
				const progressOrdinals =
					progress?.sessionOrdinals ??
					(progress?.sessionOrdinal === undefined
						? undefined
						: [progress.sessionOrdinal]);
				if (progressOrdinals !== undefined && progressOrdinals.length > 0)
					return formatSessionOrdinals(progressOrdinals);
				const isRunPayload = !(
					isRecord(payload) &&
					typeof payload.action === "string" &&
					payload.action !== "run"
				);
				if (isRunPayload) {
					const widgetOrdinal = widgetOrdinalFor(context?.toolCallId);
					if (widgetOrdinal !== undefined)
						return formatSessionOrdinals([widgetOrdinal]);
				}
				return "";
			};
			const numberSuffix = ordinalSuffix();
			const displaySummary =
				numberSuffix === "" ? summary : `subagent${numberSuffix} · ${summary}`;
			return new SingleLineComponent(theme.fg(color, displaySummary));
		},
		async execute(...executeArgs: unknown[]) {
			const { params, toolCallId, signal, onUpdate, ctx } =
				normalizeExecuteArgs(executeArgs);
			const cwd = getCwd(ctx);

			try {
				const raw = isRecord(params) ? params : {};
				if (isRunAction(raw)) widgetOrdinalFor(toolCallId);
				const parentSessionId = parentSessionIdFromCtx(ctx);
				const lifecycle = await lifecycleAction(raw, cwd, parentSessionId);
				if (lifecycle !== null) return lifecycle;

				const validation = validateResolveInput(params);
				if (!validation.ok) return validationFailure(validation.failure);

				if (parentSessionId !== undefined)
					validation.input.parentSessionId = parentSessionId;
				const profileCwd = resolve(validation.input.cwd ?? cwd);
				const profiled = await applyAgentRuntimeDefaults(
					validation.input,
					profileCwd,
				);
				Object.assign(validation.input, profiled.input);
				// Injected, not model-settable: only consulted when neither the
				// call nor the agent profile names a model.
				if (validation.input.hostModel === undefined)
					validation.input.hostModel = hostModelRefFromCtx(ctx);

				const resolved = resolveBackend(validation.input);
				if (resolved.status === "failed") return validationFailure(resolved);

				const unsupportedError = unsupportedPathError(
					raw,
					validation.input,
					resolved.backend,
				);
				if (unsupportedError) {
					const result = await writeUnsupportedResult(
						cwd,
						resolved.backend,
						validation.input,
					);
					return textResult(await compactResult(result, unsupportedError), true, {
						result,
						resolved,
					});
				}

				const runCwd = validation.input.cwd ?? cwd;
				const onRunStarted =
					toolCallId === undefined
						? undefined
						: ({
									runId,
									attemptId,
									cwd: bindingCwd,
									startedAt,
								}: {
									runId: string;
									attemptId: string;
									cwd: string;
									startedAt: Date;
								}) =>
									bindProgress(
										toolCallId,
										bindingCwd,
									runId,
									attemptId,
									startedAt.getTime(),
								);
				await maybeConfirmProjectAgents(
					validation.input,
					runCwd,
					ctx as ProjectAgentApprovalContext,
				);
				const mode = executionMode(validation.input);
				const asyncRequested =
					validation.input.async === true ||
					validation.input.onComplete === "detach" ||
					validation.input.onComplete === "notify";
				if (mode === "parallel") {
					const parallel = asyncRequested
						? await startAsyncParallelSubagentRuns(
								validation.input,
								runCwd,
								signal,
								(completed, completedMode) =>
									notifyCompletion(
										validation.input,
										completed,
										completedMode,
										ctx as NotificationContext,
										definitionOptions?.messageSender,
									),
								onRunStarted,
							)
						: await runParallelSubagentTasks(validation.input, runCwd, signal, {
								onRunStarted,
							});
					const compactRuns = await compactResults(parallel.results);
					const ordinals = await Promise.all(
						parallel.results.map((entry) =>
							sessionOrdinalForRun(entry.cwd, validation.input.runsDir, entry.runId),
						),
					);
					const runs = compactRuns.map((entry, index) =>
						ordinals[index] === undefined
							? entry
							: { ...entry, sessionOrdinal: ordinals[index] },
					);
					const sessionOrdinals = ordinals.filter(
						(value): value is number => value !== undefined,
					);
					const failed =
						!asyncRequested &&
						(parallel.failFastTriggered ||
							parallel.results.some((result) => result.status !== "completed"));
					const parallelStatus = failed
						? "failed"
						: asyncRequested
							? "running"
							: "completed";
					return textResult(
						{
							tool: TOOL_NAME,
							mode: "parallel",
							status: parallelStatus,
							runIds: parallel.runIds,
							...(sessionOrdinals.length > 0 ? { sessionOrdinals } : {}),
							concurrencyLimit: parallel.concurrency,
							totalTasks: parallel.totalTasks,
							startedCount: parallel.startedCount,
							skippedCount: parallel.skippedCount,
							failFastTriggered: parallel.failFastTriggered,
							runs,
						},
						failed,
						{
							results: parallel.results,
							resolved,
							status: parallelStatus,
							...(sessionOrdinals.length > 0 ? { sessionOrdinals } : {}),
						},
					);
				}

				if (asyncRequested) {
					const result = await startAsyncSubagentRun({
						input: validation.input,
						cwd: runCwd,
						backend: resolved.backend,
						signal,
						onRunStarted,
						onComplete: (completed, completedMode) =>
							notifyCompletion(
								validation.input,
								completed,
								completedMode,
								ctx as NotificationContext,
								definitionOptions?.messageSender,
							),
					});
					const sessionOrdinal = await sessionOrdinalForRun(
						result.cwd,
						validation.input.runsDir,
						result.runId,
					);
					const compact = await compactResult(result);
					return textResult(
						sessionOrdinal === undefined
							? compact
							: { ...compact, sessionOrdinal },
						false,
						{
							result,
							resolved,
							...(sessionOrdinal === undefined ? {} : { sessionOrdinal }),
						},
					);
				}

				const result = await runSubagentTask({
					input: validation.input,
					cwd: runCwd,
					signal,
					onRunStarted,
				});
				const sessionOrdinal = await sessionOrdinalForRun(
					result.cwd,
					validation.input.runsDir,
					result.runId,
				);
				const compact = await compactResult(result);
				return textResult(
					sessionOrdinal === undefined
						? compact
						: { ...compact, sessionOrdinal },
					result.status !== "completed",
					{
						result,
						resolved,
						...(sessionOrdinal === undefined ? {} : { sessionOrdinal }),
					},
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const failureKind =
					error instanceof WorkspacePolicyError ||
					error instanceof InputValidationError
						? error.failureKind
						: typeof error === "object" &&
								error !== null &&
								(error as { failureKind?: unknown }).failureKind ===
									"validation"
							? "validation"
							: "internal";
				return textResult(
					{
						tool: TOOL_NAME,
						status: "failed",
						failureKind,
						error: message,
					},
					true,
				);
			}
		},
	};
}


export {
	resultSummary,
	artifactSummary,
	compactResult,
	compactResults,
	subagentCallSummary,
	validationFailure,
	executionMode,
	unsupportedPathError,
	writeUnsupportedResult,
	isRunAction,
	isLogsAction,
	agentRequests,
} from "./result-compact.ts";
export type {
	ToolUpdateCallback,
	NotificationContext,
	ProjectAgentApprovalContext,
	AgentRequest,
} from "./result-compact.ts";
export {
	TOOL_NAME,
	isRecord,
	resultPayloadIsRunning,
	toolResultIsRunning,
	textResult,
	displayText,
	addOutputPreview,
	completionNotificationWanted,
	SUBAGENT_COMPLETION_MESSAGE_TYPE,
	type SubagentMessageSender,
} from "./tool-contract.ts";
export {
	activeSessionRuns,
	killSubagent,
	notifyKillResult,
	handleKillCommand,
} from "./kill-orchestrator.ts";
