import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import migration from "../../migrations/0005_default_categories.sql?raw";
import { resetDemo } from "../../src/demo/reset";
import { ICON_NAMES } from "../../src/views/layout/icons";

const db = env.DB;

/** The migration's statements, without comments. */
const statements = migration
	.split("\n")
	.filter((line) => !line.startsWith("--"))
	.join("\n")
	.split(";")
	.map((s) => s.trim())
	.filter(Boolean);

const categories = async () =>
	(
		await db
			.prepare(
				"SELECT name, icon, color, sort_order AS sortOrder, archived FROM categories ORDER BY sort_order",
			)
			.all<{
				name: string;
				icon: string;
				color: string;
				sortOrder: number;
				archived: number;
			}>()
	).results;

describe("migration 0005: default categories (spec §7, decision 32)", () => {
	it("gives a new, empty database the 14 default categories, in order, with no budgets", async () => {
		// The tests' database gets every migration before any data, like production.
		const rows = await categories();
		expect(rows.map((c) => c.name)).toEqual([
			"Groceries",
			"Eating Out",
			"Gas",
			"Car & Transport",
			"Rent",
			"Utilities",
			"Subscriptions",
			"Shopping",
			"Personal Care",
			"Health",
			"Entertainment",
			"Kids",
			"Date Night",
			"Donations & Charity",
		]);
		expect(rows.map((c) => c.sortOrder)).toEqual(rows.map((_, i) => i + 1));
		expect(rows.every((c) => c.archived === 0)).toBe(true);

		for (const c of rows) {
			expect(ICON_NAMES).toContain(c.icon);
			expect(c.color).toMatch(/^cat-(blue|plum|slate|ochre|brown)$/);
		}

		const budgets = await db
			.prepare("SELECT COUNT(*) AS n FROM budget_amounts")
			.first<{ n: number }>();

		expect(budgets?.n).toBe(0);
	});

	it("leaves a database that already has categories alone, like the demo's", async () => {
		await resetDemo(db, "2026-09-22");
		const before = await categories();

		for (const sql of statements) await db.prepare(sql).run();
		expect(await categories()).toEqual(before);
	});

	it("renames a later category whose name differs only in capitals, so the unique index can always be made", async () => {
		await resetDemo(db, "2026-09-22");
		// A database from before this migration could hold both.
		await db.prepare("DROP INDEX categories_name_nocase").run();
		await db
			.prepare(
				"INSERT INTO categories (id, name, icon, color) VALUES (8, 'gas', 'tag', 'cat-blue')",
			)
			.run();

		for (const sql of statements) await db.prepare(sql).run();
		const names = (await categories()).map((c) => c.name);
		expect(names).toContain("Gas");
		expect(names).toContain("gas (8)");
		await expect(
			db
				.prepare(
					"INSERT INTO categories (name, icon, color) VALUES ('GAS', 'tag', 'cat-blue')",
				)
				.run(),
		).rejects.toThrow(/UNIQUE/);
	});

	it("adds random letters to a renamed category's id if its new name was already taken", async () => {
		await resetDemo(db, "2026-09-22");
		await db.prepare("DROP INDEX categories_name_nocase").run();
		await db
			.prepare(
				"INSERT INTO categories (id, name, icon, color) VALUES (8, 'gas', 'tag', 'cat-blue'), (9, 'gas (8)', 'tag', 'cat-blue')",
			)
			.run();

		for (const sql of statements) await db.prepare(sql).run();
		const names = (await categories()).map((c) => c.name);
		expect(names).toContain("Gas");
		// The name someone chose stays; only the generated one moves.
		expect(names).toContain("gas (8)");
		expect(names.some((n) => /^gas \(8-[0-9a-f]{8}\)$/.test(n))).toBe(true);
	});

	it("shortens a long renamed name so it stays within the form's 40 characters", async () => {
		await resetDemo(db, "2026-09-22");
		await db.prepare("DROP INDEX categories_name_nocase").run();
		const long = "Weekend Trips And Family Outings Budget!"; // 40 characters
		await db
			.prepare(
				"INSERT INTO categories (id, name, icon, color) VALUES (8, ?, 'tag', 'cat-blue'), (9, ?, 'tag', 'cat-blue')",
			)
			.bind(long, long.toLowerCase())
			.run();

		for (const sql of statements) await db.prepare(sql).run();
		const names = (await categories()).map((c) => c.name);
		expect(names).toContain(long);
		expect(names).toContain("weekend trips and family outings bud (9)");
	});
});
