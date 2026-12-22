// The maker of the plugin's names: each is `<name>.<short>` (writing-plugins.md, step 1). A module of its own that
// imports nothing of the plugin's, so every file declaring a name imports it without a cycle.

import { plugin } from "@earendil-works/pi-roam/v1";

// The maker of the plugin's names.
export const claudeSubPlugin = plugin("svx.claude-sub");

/** The plugin's version, as `package.json` and `plugin.json` have it (`test/imports.test.ts` keeps them equal). */
export const PLUGIN_VERSION = "0.1.0";
