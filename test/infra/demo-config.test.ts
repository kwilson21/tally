import { describe, expect, it } from "vitest";
import rawWranglerConfig from "../../wrangler.jsonc?raw";
import { present } from "../helpers/present";

type D1Config = {
	binding: string;
	database_name: string;
	database_id: string;
};

type WorkflowConfig = {
	name: string;
	binding: string;
	class_name: string;
	script_name?: string;
	default_retention?: {
		success_retention?: string | number;
		error_retention?: string | number;
	};
};

type RouteConfig = {
	pattern: string;
	custom_domain?: boolean;
};

type WorkerEnvConfig = {
	name: string;
	main: string;
	workers_dev?: boolean;
	preview_urls?: boolean;
	routes?: RouteConfig[];
	triggers?: { crons?: string[] };
	vars?: Record<string, string>;
	d1_databases?: D1Config[];
	workflows?: WorkflowConfig[];
	ai?: { binding: string };
	assets?: { directory: string; binding?: string };
	send_email?: { name: string }[];
};

type WranglerConfig = WorkerEnvConfig & {
	compatibility_date: string;
	env: {
		demo: WorkerEnvConfig;
		production: WorkerEnvConfig;
	};
};

function stripJsonc(source: string): string {
	let withoutComments = "";
	let inString = false;
	let escaped = false;

	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i] ?? "";
		const next = source[i + 1] ?? "";

		if (inString) {
			withoutComments += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}

		if (ch === '"') {
			inString = true;
			withoutComments += ch;
			continue;
		}

		if (ch === "/" && next === "/") {
			while (i + 1 < source.length && source[i + 1] !== "\n") i += 1;
			continue;
		}

		if (ch === "/" && next === "*") {
			i += 2;
			while (
				i < source.length &&
				!(source[i] === "*" && source[i + 1] === "/")
			) {
				i += 1;
			}
			i += 1;
			continue;
		}

		withoutComments += ch;
	}

	let out = "";
	inString = false;
	escaped = false;

	for (let i = 0; i < withoutComments.length; i += 1) {
		const ch = withoutComments[i] ?? "";

		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}

		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}

		if (ch === ",") {
			let j = i + 1;
			while (j < withoutComments.length && /\s/.test(withoutComments[j] ?? ""))
				j += 1;
			const following = withoutComments[j];
			if (following === "}" || following === "]") continue;
		}

		out += ch;
	}

	return out;
}

const config = JSON.parse(stripJsonc(rawWranglerConfig)) as WranglerConfig;
const { env: _, ...local } = config;
const demo = config.env.demo;
const production = config.env.production;

const sortWorkflow = (worker: WorkerEnvConfig) =>
	present(worker.workflows?.find((workflow) => workflow.binding === "SORT"));

describe("demo environment config", () => {
	it("runs as the demo", () => {
		expect(demo.vars?.DEMO).toBe("true");
	});

	it("never mentions Plaid, so it can't hold Plaid settings", () => {
		expect(JSON.stringify(demo)).not.toMatch(/plaid/i);
	});

	it("binds only the demo database", () => {
		const databases = present(demo.d1_databases);

		expect(databases).toHaveLength(1);
		expect(databases[0]).toEqual({
			binding: "DB",
			database_name: "tally-demo",
			database_id: "ce0d954f-0f85-46bf-9a25-0890c589e383",
		});
	});

	it("is served only at its custom domain", () => {
		expect(demo.routes).toEqual([
			{ pattern: "tally-demo.thesuperhuman.us", custom_domain: true },
		]);
		expect(demo.workers_dev).toBe(false);
		expect(demo.preview_urls).toBe(false);
	});

	it("resets, sorts and names in one run nightly at 09:00 UTC", () => {
		expect(present(demo.triggers?.crons)).toEqual(["0 9 * * *"]);
	});

	it("keeps crons out of local dev and other environments", () => {
		expect("triggers" in local).toBe(false);
	});
});

describe("production environment config (#23)", () => {
	it("is not the demo, so the nightly reset can never run here", () => {
		expect(production.vars?.DEMO).toBe("false");
	});

	it("binds its own database, never the demo's", () => {
		const databases = present(production.d1_databases);

		expect(databases).toHaveLength(1);
		expect(databases[0]).toEqual({
			binding: "DB",
			database_name: "tally-production",
			database_id: "97a4d15e-58a4-4067-b74e-6101195c6493",
		});
		expect(databases[0]?.database_id).not.toBe(
			present(demo.d1_databases)[0]?.database_id,
		);
	});

	it("is served only at tally.thesuperhuman.us, never finance.*", () => {
		expect(production.routes).toEqual([
			{ pattern: "tally.thesuperhuman.us", custom_domain: true },
		]);
		expect(production.workers_dev).toBe(false);
		expect(production.preview_urls).toBe(false);
		expect(JSON.stringify(production)).not.toContain("finance.");
	});

	// Decision 139: the night is one Workflow that the 09:00 run starts; reconnect reminders have a dedicated invocation.
	it("runs the sync and the night's Workflow at 09:00 UTC, then reconnect reminders at 10:00, with no sort runs between them (decision 139)", () => {
		// Plus the minute's ready email alone, which starts no sort (decision 146).
		expect(present(production.triggers?.crons)).toEqual([
			"0 9 * * *",
			"0 10 * * *",
			"* * * * *",
		]);
	});

	it("binds Workers AI for merchant names (#33) in production and the demo, not in local development", () => {
		expect(production.ai).toEqual({ binding: "AI" });
		expect(demo.ai).toEqual({ binding: "AI" });
		expect("ai" in local).toBe(false);
	});

	it("holds no secrets or Plaid settings; those go in with wrangler secret put", () => {
		expect(JSON.stringify(production)).not.toMatch(
			/plaid|secret|token|jev|access_aud|team_domain/i,
		);
	});

	it("omits the design system entrypoint from production and keeps EMAIL there only", () => {
		expect(local.main).toBe("src/index.tsx");
		expect(demo.main).toBe("src/index.tsx");
		expect(production.main).toBe("src/entry-prod.ts");
		expect(production.send_email).toEqual([{ name: "EMAIL" }]);
		expect("send_email" in demo).toBe(false);
		expect("send_email" in local).toBe(false);
	});
});

describe("each mode is its own Worker", () => {
	it("names a different Worker, database and Workflow in each mode, so one can never deploy over another", () => {
		const modes = [local, demo, production];

		expect(new Set(modes.map((worker) => worker.name)).size).toBe(3);
		expect(
			new Set(
				modes.map((worker) => present(worker.d1_databases)[0]?.database_id),
			).size,
		).toBe(3);
		expect(new Set(modes.map((worker) => sortWorkflow(worker).name)).size).toBe(
			3,
		);
	});

	it("points each Workflow binding at its own Worker with 3-day retention", () => {
		for (const worker of [local, demo, production]) {
			const sort = sortWorkflow(worker);
			expect(sort.script_name).toBe(worker.name);
			expect(sort.class_name).toBe("SortWorkflow");
			expect(sort.default_retention).toEqual({
				success_retention: "3 days",
				error_retention: "3 days",
			});
		}
	});
});
