import { createHash } from "node:crypto";

/** An unbounded queue with one reader. After `close`, the reader gets the queued items, then the end. */
export class AsyncQueue<T> implements AsyncIterable<T> {
	#items: T[] = [];
	#waiters: ((item: T | undefined) => void)[] = [];
	#closed = false;

	push(item: T): void {
		if (this.#closed) return;
		const waiter = this.#waiters.shift();
		if (waiter) waiter(item);
		else this.#items.push(item);
	}

	close(): void {
		this.#closed = true;
		for (const waiter of this.#waiters.splice(0)) waiter(undefined);
	}

	/** The next item; `undefined` once the queue is closed and empty. Rejects when `signal` aborts first. */
	next(signal?: AbortSignal): Promise<T | undefined> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift());
		if (this.#closed) return Promise.resolve(undefined);
		if (signal?.aborted) return Promise.reject(new Error("aborted"));
		return new Promise((resolve, reject) => {
			const waiter = (item: T | undefined) => {
				signal?.removeEventListener("abort", onAbort);
				resolve(item);
			};
			const onAbort = () => {
				const index = this.#waiters.indexOf(waiter);
				if (index >= 0) this.#waiters.splice(index, 1);
				reject(new Error("aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#waiters.push(waiter);
		});
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		for (;;) {
			const item = await this.next();
			if (item === undefined) return;
			yield item;
		}
	}
}

/** JSON with sorted object keys, so equal values give equal text whatever their key order. */
export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((k) => record[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

/** A short SHA-256 hash of `text` (128 bits, hex). */
export function sha(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
