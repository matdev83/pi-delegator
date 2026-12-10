import { readOutputPreview, type OutputPreview } from "../output-preview.ts";

// Leaf module for the shared subagent tool contract. Everything here is the
// single home of constants, type guards, and result-shaping helpers that the
// orchestrate modules (lifecycle, tool-executor, result-compact,
// kill-orchestrator) share. It must never import from those modules, or the
// re-export hub (tool-executor) closes an import cycle.

export const TOOL_NAME = "subagent";
export const AGENT_TASK_KEYS = [
	"agent",
	"task",
	"roleContext",
	"agentScope",
	"confirmProjectAgents",
];
export const SUPPORTED_KEYS = new Set([
	"backend",
	"visible",
	"sandbox",
	"agent",
	"task",
	"roleContext",
	"agentScope",
	"confirmProjectAgents",
	"mode",
	"tasks",
	"concurrency",
	"failFast",
	"cancelSiblingsOnFailure",
	"asyncDependency",
	"workspace",
	"worktree",
	"worktreePolicy",
	"cwd",
	"async",
	"onComplete",
	"model",
	"tools",
	"systemPrompt",
	"skills",
	"extensions",
	"runsDir",
	"correlationId",
	"captureToolCalls",
	"inactivityTimeoutSeconds",
	"recoveryInactivitySeconds",
	"thinking",
	"thinkingLevel",
	"reasoningLevel",
	"action",
	"runId",
	"attemptId",
	"taskId",
	"pollIntervalMs",
	"reason",
	"signal",
	"scope",
	"limit",
]);

export interface ToolTextContent {
	type: "text";
	text: string;
}

export interface ToolResult {
	content: ToolTextContent[];
	details: unknown;
	isError: boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when a tool-result `details` payload still represents active runs. */
export function resultPayloadIsRunning(payload: unknown): boolean {
	if (!isRecord(payload)) return false;
	if (isRecord(payload.result) && payload.result.status === "running")
		return true;
	return (
		Array.isArray(payload.results) &&
		payload.results.some(
			(entry) => isRecord(entry) && entry.status === "running",
		)
	);
}

/** True when the host's terminal tool result only launched durable runs. */
export function toolResultIsRunning(result: unknown): boolean {
	return isRecord(result) && resultPayloadIsRunning(result.details);
}

/** Custom-message type used to deliver async completion notices to the model. */
export const SUBAGENT_COMPLETION_MESSAGE_TYPE = "subagent-completed";

export interface SubagentCompletionMessage {
	customType: typeof SUBAGENT_COMPLETION_MESSAGE_TYPE;
	content: string;
	display: boolean;
	details: unknown;
}

/** Structural subset of the host `ExtensionAPI` needed for completion notices. */
export interface SubagentMessageSender {
	sendMessage?: (
		message: SubagentCompletionMessage,
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
		},
	) => void | Promise<void>;
}

/**
 * Whether finishing this run should push a notice into the parent session.
 * Async launches notify by default; `onComplete: "detach"` is the explicit
 * fire-and-forget opt-out, while `"notify"` always notifies.
 */
export function completionNotificationWanted(input: {
	async?: boolean;
	onComplete?: string;
}): boolean {
	if (input.onComplete === "detach") return false;
	return input.onComplete === "notify" || input.async === true;
}

export function hasAnyKey(
	input: Record<string, unknown>,
	keys: readonly string[],
): boolean {
	return keys.some((key) => Object.hasOwn(input, key));
}

export function formatKeyList(keys: readonly string[]): string {
	return keys.map((key) => `"${key}"`).join(", ");
}

export function textResult(
	payload: unknown,
	isError: boolean,
	details?: unknown,
): ToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details,
		isError,
	};
}

export function displayText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.replace(/\s+/g, " ").trim();
	if (!normalized) return undefined;
	return normalized.length <= maxLength
		? normalized
		: `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

export async function addOutputPreview<T extends { logs?: readonly { type: string; path: string; artifactCwd?: string }[]; }>(
	snapshot: T | null,
): Promise<(T & Partial<OutputPreview>) | null> {
	if (snapshot === null) return null;
	const preview = await readOutputPreview(
		snapshot.logs?.find((log) => log.artifactCwd)?.artifactCwd ?? process.cwd(),
		snapshot.logs ?? [],
	);
	return preview === undefined ? snapshot : { ...snapshot, ...preview };
}
