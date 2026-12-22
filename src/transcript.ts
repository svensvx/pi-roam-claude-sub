// The transcript helpers the provider uses, as pi-ai's `utils/transcript` and `utils/text` define
// them (version 1.10/1.11: positional system messages with sections and tool changes). This is a
// local copy on purpose: the provider runs in the bridge process (`bridge/main.ts`), which has no
// pi-ai runtime. `test/unit.test.ts` pins these helpers to Pi Roam's own.

import type {
	Message,
	SystemMessage,
	TextContent,
	Tool,
	ToolReference,
	TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";

/** All text of a message's content, joined. */
export function contentText(content: string | (TextContent | { type: string })[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** Render a system message as a complete prompt: its content followed by its sections. */
export function getSystemMessageText(message: SystemMessage): string {
	const parts = [contentText(message.content)];
	for (const text of Object.values(message.sections ?? {})) {
		if (text !== null) parts.push(text);
	}
	return parts.filter((part) => part.length > 0).join("\n\n");
}

/** Render a later system message for APIs that accept system messages mid-conversation. */
export function renderSystemMessageUpdate(message: SystemMessage): string {
	const parts: string[] = [];
	const text = contentText(message.content);
	if (text.length > 0) parts.push(text);
	for (const [name, value] of Object.entries(message.sections ?? {})) {
		parts.push(
			value === null
				? `Removed system prompt section "${name}".`
				: `Updated system prompt section "${name}":\n\n${value}`,
		);
	}
	return parts.join("\n\n");
}

function isSystemMessage(message: Message): message is SystemMessage {
	return message.role === "system";
}

/** The leading system message, if the transcript starts with one. */
export function getInitialSystemMessage(messages: readonly Message[]): SystemMessage | undefined {
	const first = messages[0];
	return first !== undefined && isSystemMessage(first) ? first : undefined;
}

/** The tools available after applying every transcript delta in order. */
export function getCurrentTools(messages: readonly Message[]): Tool[] {
	const tools = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	return [...tools.values()];
}

/** Replay every system message into one leading system message holding the current prompt and tools. */
export function getCurrentSystemMessage(messages: readonly Message[]): SystemMessage | undefined {
	const content: string[] = [];
	const sections = new Map<string, string>();
	let timestamp: number | undefined;
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		timestamp ??= message.timestamp;
		const text = contentText(message.content);
		if (text.length > 0) content.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
	}
	const tools = getCurrentTools(messages);
	if (timestamp === undefined && tools.length === 0) return undefined;
	return {
		role: "system",
		content: content.join("\n\n"),
		...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
		...(tools.length > 0 ? { toolsAdded: tools } : {}),
		timestamp: timestamp ?? 0,
	};
}

/** Rebuild the transcript for APIs without mid-conversation system messages. */
export function collapseSystemMessages(context: TranscriptContext): { messages: Message[] } {
	const head = getCurrentSystemMessage(context.messages);
	const messages = context.messages.filter((message) => !isSystemMessage(message));
	return { messages: head ? [head, ...messages] : messages };
}

/** A tool's declaration to the model: its parameters as plain JSON, no metadata. */
export function toToolDeclaration(tool: Tool): Tool {
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters ?? {})),
		...(tool.constrainedSampling === undefined ? {} : { constrainedSampling: tool.constrainedSampling }),
	};
}

export type { ToolReference };
