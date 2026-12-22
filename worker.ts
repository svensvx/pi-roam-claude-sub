// The provider kind on a session's worker: Pi Roam's pi-ai provider, whose requests go to the
// Claude bridge process (`bridge/main.ts`). The helper runs the Claude Agent SDK on the plugin's
// own installed dependencies; the facet bundles neither the SDK nor pi-ai's runtime.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { SessionSettings, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { ClaudeSubKind } from "./contract.ts";
import { claudeSubPlugin } from "./plugin.ts";
import { createBridge } from "./src/bridge.ts";

/** The settings registry as the worker reads it (`SessionSettings`). */
type SettingsValue = { readonly value: SessionSettings | undefined | null };

/** Claude Code's working folder: the session's location folder on this machine when it exists, else the home folder. */
function sessionFolder(settings: SettingsValue): string {
	const now = settings.value;
	const folder = now?.known ? now.location?.folder : undefined;
	return folder !== undefined && existsSync(folder) ? folder : homedir();
}

export default defineFacet((host, self) => {
	thingHarness(self, ClaudeSubKind);
	// Bound to this plugin's folder by the facet loader: the helper script to fork.
	const scriptPath = pluginFile("bridge/main.ts");
	contribute(host, claudeSubPlugin.id("transport"), (part) => {
		const settings = part.registry(SessionSettings);
		const bridge = part.open(
			async () => createBridge(scriptPath, { cwd: () => sessionFolder(settings) }),
			(value) => value.close(),
		);
		part.contribute(ModelProviderCode, [{ kind: ClaudeSubKind.name, load: async () => bridge.value.provider }]);
	});
});
