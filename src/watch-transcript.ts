// Transcript reconstruction for `/subagent watch`.
//
// Persisted pi-events and live in-memory events are rebuilt into dense
// assistant/tool items the host components can render safely. Compact
// persisted events drop block-start events, so deltas can reference content
// slots whose placeholders were never created; normalization and delta
// padding below keep every array dense (a hole crashes the host's
// AssistantMessageComponent, which dereferences content[i].type unguarded).

import { readFile, stat } from "node:fs/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Minimal view of a run + live progress for the modal. */
export interface TranscriptTool {
	type: "tool";
	toolCallId: string;
	toolName: string;
	args: unknown;
	result?: unknown;
	isError: boolean;
	isPartial: boolean;
	updateCount: number;
	progressChars: number;
}

export type TranscriptItem =
	| { type: "assistant"; message: AssistantMessage; streaming: boolean }
	| TranscriptTool;

const MAX_TRANSCRIPT_CONTENT_BLOCKS = 256;
const MAX_CACHED_PERSISTED_TRANSCRIPTS = 8;
const persistedTranscriptCache = new Map<string, TranscriptItem[]>();

export function normalizeContentBlock(
	value: unknown,
): Record<string, unknown> | undefined {
	if (!isRecord(value) || typeof value.type !== "string") return undefined;
	const block: Record<string, unknown> = { ...value };
	if (block.type === "text" && typeof block.text !== "string") block.text = "";
	if (block.type === "thinking" && typeof block.thinking !== "string")
		block.thinking = "";
	return block;
}

/**
 * Rebuild an assistant message the host component can render safely.
 * AssistantMessageComponent dereferences every content slot's `type` (and
 * the `text`/`thinking` strings) without guards, so a sparse array or a
 * malformed block crashes the whole TUI render. Compact persisted events
 * drop block-start events, so deltas can legitimately reference a slot
 * whose placeholder was never created; normalization plus delta padding
 * below keep the array dense.
 */
export function normalizeAssistantMessage(
	value: unknown,
): AssistantMessage | undefined {
	if (!isRecord(value) || value.role !== "assistant") return undefined;
	const rawContent = Array.isArray(value.content) ? value.content : [];
	const content = rawContent
		.flatMap((entry) => {
			const block = normalizeContentBlock(entry);
			return block === undefined ? [] : [block];
		})
		.slice(0, MAX_TRANSCRIPT_CONTENT_BLOCKS);
	return { ...value, content } as unknown as AssistantMessage;
}

function applyContentDelta(
	message: AssistantMessage,
	update: Record<string, unknown>,
	delta: string,
): void {
	const blockType = update.type === "text_delta" ? "text" : "thinking";
	const field = blockType === "text" ? "text" : "thinking";
	const newBlock = (): Record<string, unknown> =>
		blockType === "text" ? { type: "text", text: delta } : { type: "thinking", thinking: delta };
	const holder = message as unknown as { content?: unknown };
	if (!Array.isArray(holder.content)) holder.content = [];
	const content = holder.content as Array<Record<string, unknown>>;
	const hint = update.contentIndex;
	let index =
		typeof hint === "number" && Number.isSafeInteger(hint) && hint >= 0
			? hint
			: -1;
	// An implausible index must not materialise a huge sparse array (the host
	// component would loop over it on every render); merge into the last
	// block of the same kind, or append, instead.
	if (index > MAX_TRANSCRIPT_CONTENT_BLOCKS) index = -1;
	if (index === -1) {
		const last = content.at(-1);
		if (isRecord(last) && last.type === blockType) {
			last[field] = `${typeof last[field] === "string" ? last[field] : ""}${delta}`;
		} else if (content.length < MAX_TRANSCRIPT_CONTENT_BLOCKS) {
			content.push(newBlock());
		}
		return;
	}
	// Pad omitted earlier blocks (dropped thinking/tool-call starts) with
	// empty placeholders so indices stay aligned without leaving holes.
	while (content.length < index) content.push({ type: "text", text: "" });
	const part = content[index] as unknown;
	if (part === undefined) {
		content[index] = newBlock();
	} else if (isRecord(part) && part.type === blockType) {
		part[field] = `${typeof part[field] === "string" ? part[field] : ""}${delta}`;
	} else if (
		isRecord(part) &&
		((part.type === "text" && part.text === "") ||
			(part.type === "thinking" && part.thinking === ""))
	) {
		content[index] = newBlock();
	} else if (content.length < MAX_TRANSCRIPT_CONTENT_BLOCKS) {
		content.push(newBlock());
	}
}

export async function readPiTranscript(
	file: string,
	liveEvents: Record<string, unknown>[] = [],
): Promise<TranscriptItem[]> {
	if (liveEvents.length > 0) return buildTranscriptItems(file, liveEvents);
	// The watch modal reloads every second; re-reading and re-parsing the
	// whole persisted event file on each poll stalls the host while a run is
	// idle. Serve unchanged files (same inode/size/mtime) from a small cache.
	const info = await stat(file).catch(() => null);
	const cacheKey =
		info === null ? null : `${file}\0${info.ino}\0${info.size}\0${info.mtimeMs}`;
	if (cacheKey !== null) {
		const cached = persistedTranscriptCache.get(cacheKey);
		if (cached !== undefined) return structuredClone(cached);
	}
	const items = await buildTranscriptItems(file, liveEvents);
	if (cacheKey !== null) {
		persistedTranscriptCache.set(cacheKey, items);
		while (persistedTranscriptCache.size > MAX_CACHED_PERSISTED_TRANSCRIPTS) {
			const oldest = persistedTranscriptCache.keys().next().value;
			if (oldest === undefined) break;
			persistedTranscriptCache.delete(oldest);
		}
		return structuredClone(items);
	}
	return items;
}

async function buildTranscriptItems(
	file: string,
	liveEvents: Record<string, unknown>[] = [],
): Promise<TranscriptItem[]> {
	const persistedText =
		liveEvents.length === 0 ? await readFile(file, "utf8").catch(() => "") : "";
	if (liveEvents.length === 0 && persistedText.length === 0) return [];
	const items: TranscriptItem[] = [];
	const tools = new Map<string, TranscriptTool>();
	const events =
		liveEvents.length > 0
			? liveEvents
			: persistedText
					.split(/\r?\n/)
					.filter((line) => line.length > 0)
					.flatMap((line) => {
						try {
							return [JSON.parse(line) as Record<string, unknown>];
						} catch {
							return [];
						}
					});
	for (const event of events) {
		if (
			(event.type === "message_start" || event.type === "message_end") &&
			isRecord(event.message) &&
			event.message.role === "assistant"
		) {
			const normalized = normalizeAssistantMessage(event.message);
			if (normalized === undefined) continue;
			const existing = items.findLast(
				(item) => item.type === "assistant" && item.streaming,
			);
			if (event.type === "message_end" && existing?.type === "assistant") {
				if (normalized.content.length > 0) existing.message = normalized;
				existing.streaming = false;
			} else if (event.type === "message_start") {
				items.push({
					type: "assistant",
					message: normalized,
					streaming: true,
				});
			}
			continue;
		}
		if (event.type === "message_update" && isRecord(event.assistantMessageEvent)) {
			const update = event.assistantMessageEvent;
			if (
				(update.type === "text_delta" || update.type === "thinking_delta") &&
				typeof update.delta === "string"
			) {
				const current = items.findLast(
					(item) => item.type === "assistant" && item.streaming,
				);
				if (current?.type === "assistant")
					applyContentDelta(current.message, update, update.delta);
			}
			continue;
		}
		if (event.type === "tool_execution_start" && typeof event.toolCallId === "string") {
			const tool: TranscriptTool = {
				type: "tool",
				toolCallId: event.toolCallId,
				toolName: typeof event.toolName === "string" ? event.toolName : "tool",
				args: event.args ?? {},
				isError: false,
				isPartial: true,
				updateCount: 0,
				progressChars: 0,
			};
			tools.set(tool.toolCallId, tool);
			items.push(tool);
			continue;
		}
		if (
			(event.type === "tool_execution_update" || event.type === "tool_execution_end") &&
			typeof event.toolCallId === "string"
		) {
			const tool = tools.get(event.toolCallId);
			if (tool === undefined) continue;
			if (event.type === "tool_execution_update") tool.updateCount += 1;
			if (typeof event.progressChars === "number")
				tool.progressChars = Math.max(tool.progressChars, event.progressChars);
			tool.result =
				event.type === "tool_execution_update" ? event.partialResult : event.result;
			tool.isPartial = event.type === "tool_execution_update";
			tool.isError = event.type === "tool_execution_end" && event.isError === true;
		}
	}
	return items.slice(-20);
}

