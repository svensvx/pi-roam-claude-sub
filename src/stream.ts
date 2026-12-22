// A minimal event stream with pi-ai's `AssistantMessageEventStream` shape. The provider code runs
// in the bridge process (`bridge/main.ts`), which has no pi-ai runtime: the worker facet forwards
// these events into the host's stream.

import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-roam/v1/worker";

export class AssistantEventStream {
	private queue: AssistantMessageEvent[] = [];
	private waiters: ((r: IteratorResult<AssistantMessageEvent>) => void)[] = [];
	private complete = false;
	private readonly resultPromise: Promise<AssistantMessage>;
	private resolveResult: (message: AssistantMessage) => void = () => {};

	constructor() {
		this.resultPromise = new Promise((resolve) => {
			this.resolveResult = resolve;
		});
	}

	push(event: AssistantMessageEvent): void {
		if (this.complete) return;
		if (event.type === "done" || event.type === "error") {
			this.complete = true;
			this.resolveResult(event.type === "done" ? event.message : event.error);
		}
		const waiter = this.waiters.shift();
		if (waiter) waiter({ value: event, done: false });
		else this.queue.push(event);
	}

	end(result?: AssistantMessage): void {
		this.complete = true;
		if (result !== undefined) this.resolveResult(result);
		for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true });
	}

	result(): Promise<AssistantMessage> {
		return this.resultPromise;
	}

	async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		for (;;) {
			if (this.queue.length > 0) {
				yield this.queue.shift() as AssistantMessageEvent;
				continue;
			}
			if (this.complete) return;
			const next = await new Promise<IteratorResult<AssistantMessageEvent>>((resolve) => {
				this.waiters.push(resolve);
			});
			if (next.done) return;
			yield next.value;
		}
	}
}

export function createAssistantMessageEventStream(): AssistantEventStream {
	return new AssistantEventStream();
}
