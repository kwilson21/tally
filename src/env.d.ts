// Augments the generated Worker Env with deploy-time `--var APP_VERSION` and Workers AI
// (omitted from top-level wrangler.jsonc so local dev and tests stay AI-free).
declare namespace Cloudflare {
	interface Env {
		AI?: Ai;
		APP_VERSION?: string;
	}
}

interface Env {
	AI?: Ai;
	APP_VERSION?: string;
}
