import type { SearchRequest } from "./index.ts";

/** Pi logins that can spend ChatGPT plan quota, with the only endpoints their credentials may reach. */
export const CHATGPT_ROUTES = [
	{ provider: "openai-codex", api: "openai-codex-responses", base: "https://chatgpt.com/backend-api", path: "/codex/responses" },
	{ provider: "openai", api: "openai-responses", base: "https://api.openai.com/v1", path: "/responses" },
];

export function hasChatGptLogin(registry: SearchRequest["modelRegistry"]): boolean {
	return registry?.getAll?.().some((model) => CHATGPT_ROUTES.some(({ provider, api }) =>
		model.provider === provider && model.api === api && registry.isUsingOAuth(model))) ?? false;
}
