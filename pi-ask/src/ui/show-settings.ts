import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAskConfigPath, getAskConfigStore } from "../config/store.ts";
import { PICKER_OVERLAY } from "./control-panel/frame.ts";
import { AskSettingsList } from "./settings-list.ts";

export async function showAskSettings(
	ctx: Pick<ExtensionContext, "mode" | "ui">
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("/ask-settings requires interactive TUI mode.", "error");
		return;
	}
	const store = getAskConfigStore();
	const { config, notice } = await store.ensureLoaded();
	return ctx.ui.custom<void>(
		(tui, theme, _keybindings, done) =>
			new AskSettingsList(theme, {
				configPath: getAskConfigPath(),
				notice,
				onClose: () => {
					done();
				},
				onSave: (nextConfig, overwriteInvalid) => store.save(nextConfig, overwriteInvalid),
				savedConfig: config,
				tui,
			}),
		PICKER_OVERLAY
	);
}
