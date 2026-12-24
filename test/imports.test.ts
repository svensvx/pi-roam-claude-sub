// What each side may import. Pi Roam bundles the facets: they must not import the Agent SDK, whose files and executable
// stay in the plugin's packages for the bridge. The bridge runs under plain Node from the plugin's production install,
// which has no Pi Roam package: it imports Pi Roam's types only.
// (Pi Roam's `testPlugin` can't build this repository's facets: it refuses the copies of Pi Roam's own contracts from
// the `node_modules` inside the repository. An apply in a Pi builds them.)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { PLUGIN_VERSION } from "../plugin.ts";

describe("imports", () => {
	it("keeps the Agent SDK and pi-ai's runtime out of the facets' imports", () => {
		for (const file of [
			"server.ts",
			"worker.ts",
			"web.tsx",
			"client.ts",
			"catalog.ts",
			"contract.ts",
			"messages.ts",
		]) {
			const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
			assert.doesNotMatch(text, /from "@anthropic-ai\/|from "@modelcontextprotocol\//, file);
			assert.doesNotMatch(text, /from "@earendil-works\/pi-ai/, file);
			assert.doesNotMatch(text, /^import (?!type ).*from "\.\/bridge\/(?!protocol)/m, file);
		}
	});

	it("gives the bridge only type imports of Pi Roam, which its production install does not have", () => {
		for (const file of [
			"main",
			"provider",
			"session",
			"transcript",
			"history",
			"anchors",
			"claude",
			"relay",
			"config",
			"util",
			"protocol",
		]) {
			const text = readFileSync(new URL(`../bridge/${file}.ts`, import.meta.url), "utf8");
			assert.doesNotMatch(text, /^import (?!type )[^;]*from "@earendil-works\//m, file);
			assert.doesNotMatch(text, /^import (?!type )[^;]*from "\.\.\/(?!bridge)/m, file);
		}
	});

	it("names one version everywhere", () => {
		const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
		assert.equal(JSON.parse(read("package.json")).version, PLUGIN_VERSION);
		assert.equal(JSON.parse(read("plugin.json")).version, PLUGIN_VERSION);
		assert.ok(read("CHANGELOG.md").includes(`## [${PLUGIN_VERSION}]`), "the changelog has the version");
	});
});
