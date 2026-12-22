// The provider kind on the page: its title and icon. No look of its own: the interface's Settings
// face shows its login, models and prompt cache settings.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { NeurologyIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { ClaudeSubKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	thingPage(self, ClaudeSubKind, {
		title: messages.message("kindTitle"),
		icon: NeurologyIcon,
		views: [],
		configuration: true,
	});
	self.contribute(Translations, messages.translations);
});
