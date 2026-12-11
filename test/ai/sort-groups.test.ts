import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAppleCsv } from "../../src/apple-card/csv";
import { importAppleCard } from "../../src/apple-card/import";
import { householdToday } from "../../src/dates";
import { saveAiSwitches } from "../../src/db/ai-switches";
import { makeCategory } from "../../src/db/categories";
import { takeSortingTurn } from "../../src/db/sorting-turn";
import { resetDemo } from "../../src/demo/reset";
import {
	type AskResult,
	nextWait,
	type SortOptions,
	type StepRunner,
	sortGroups,
} from "../../src/sort-groups";
import { itemAt } from "../helpers/present";
import { fakeSteps } from "./fake-sort-steps";

const db = env.DB;
const TODAY = "2026-09-22";

/** A Jev reply: Eating Out at the given confidence, no flags. */
const reply = (confidence: number) =>
	new Response(
		JSON.stringify({
			answers: {
				category: { type: "choice", choice: "Eating Out", confidence },
				transfer: { type: "noul", noul: 0.01 },
				reimbursement: { type: "noul", noul: 0.01 },
				income: { type: "noul", noul: 0.01 },
			},
		}),
		{ status: 200 },
	);

/** A Jev reply that answers the details questions too, as a run that asks for details needs. */
const replyWithDetails = (person = "none") =>
	new Response(
		JSON.stringify({
			answers: {
				category: { type: "choice", choice: "Eating Out", confidence: 0.9 },
				transfer: { type: "noul", noul: 0.01 },
				reimbursement: { type: "noul", noul: 0.01 },
				income: { type: "noul", noul: 0.01 },
				kind: { type: "choice", choice: "one_off", confidence: 0.9 },
				for_person: { type: "choice", choice: person, confidence: 0.9 },
				note_worth_writing: { type: "noul", noul: 0.01 },
			},
		}),
		{ status: 200 },
	);

const withKey = { DB: db, JEV_API_KEY: "test-key" };

/** Inserts `n` unsorted purchases and returns their ids, oldest first. */
async function addWaiting(n: number): Promise<number[]> {
	const ids: number[] = [];

	for (let i = 0; i < n; i++) {
		const row = await db
			.prepare(
				"INSERT INTO transactions(account_id,date,amount_cents,raw_name) VALUES(1,?,?,?) RETURNING id",
			)
			.bind(TODAY, -500 - i, `SORT STEP ${i}`)
			.first<{ id: number }>();

		ids.push(Number(row?.id));
	}

	return ids;
}

const categoryOf = async (id: number) =>
	(
		await db
			.prepare("SELECT category_id AS c FROM transactions WHERE id = ?")
			.bind(id)
			.first<{ c: number | null }>()
	)?.c ?? null;

/** Jev calls reserved for today (the household's day), as the sorting groups count them. */
const callsUsed = async () =>
	Number(
		(
			await db
				.prepare("SELECT value FROM household_settings WHERE key = ?")
				.bind(`jev_calls_${await householdToday(db)}`)
				.first<{ value: string }>()
		)?.value ?? 0,
	);

const turnRow = () =>
	db
		.prepare("SELECT value FROM household_settings WHERE key = 'sorting_turn'")
		.first<{ value: string }>();

beforeEach(async () => {
	await resetDemo(db, TODAY);
	await saveAiSwitches(db, { details: false });
	await db
		.prepare("DELETE FROM household_settings WHERE key GLOB 'jev_calls_*'")
		.run();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const ASK = {
	retries: { limit: 0, delay: 0 },
	timeout: "1 minute",
	sensitive: "output",
};

const READ = {
	retries: { limit: 50, delay: "20 seconds", backoff: "constant" },
	timeout: "1 minute",
	sensitive: "output",
};

const RULES = {
	retries: { limit: 4, delay: "10 seconds", backoff: "constant" },
	timeout: "1 minute",
	sensitive: "output",
};

const WRITE = {
	retries: { limit: 960, delay: "1 minute", backoff: "constant" },
	timeout: "30 seconds",
	sensitive: "output",
};

const RESERVE = {
	retries: { limit: 0, delay: 0 },
	timeout: "1 minute",
	sensitive: "output",
};

describe("sortGroups with a fake step runner", () => {
	it("runs the steps in order, each with its config (rules, read, reserve, one ask per row, write)", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps();
		const fetchImpl = vi.fn(async () => reply(0.9));
		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: false,
			onlyIds: ids,
			runId: "run-14",
		});
		expect(fake.names()).toEqual([
			"rules",
			"group-1-read",
			"group-1-reserve",
			`group-1-ask-${ids[2]}`,
			`group-1-ask-${ids[1]}`,
			`group-1-ask-${ids[0]}`,
			"group-1-write",
		]);

		const config = (name: string) =>
			fake.steps.find((step) => step.name === name)?.config;

		expect(config("rules")).toEqual(RULES);
		expect(config("group-1-read")).toEqual(READ);
		expect(config("group-1-reserve")).toEqual(RESERVE);
		expect(config("group-1-write")).toEqual(WRITE);
		expect(config(`group-1-ask-${ids[2]}`)).toEqual(ASK);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
	});

	it("an ask step never throws: a failing call ends the group's asking with no retry", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps();

		const fetchImpl = vi.fn(async () => {
			throw new TypeError("network down");
		});

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-15",
		});

		const asks = fake.steps.filter((step) => step.name.includes("-ask-"));
		expect(asks).toHaveLength(1);
		expect(asks[0]?.attempts).toBe(1);
		expect(done.asked).toBe(1);
		expect(await categoryOf(itemAt(ids, 0))).toBeNull();
	});

	it("an ask step at attempt 2 makes no Jev call and gives the row no failure mark", async () => {
		const ids = await addWaiting(3);
		const second = `group-1-ask-${ids[1]}`;
		const fake = fakeSteps({ throws: { [second]: 1 } });
		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-16",
		});

		// The lost row counts as asked and stops this group's asking: the third row gets no step.
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fake.steps.find((step) => step.name === second)?.attempts).toBe(2);
		expect(fake.names()).not.toContain(`group-1-ask-${ids[0]}`);
		expect(done.asked).toBe(2);

		const failed = await db
			.prepare("SELECT jev_failed_at AS f FROM transactions WHERE id = ?")
			.bind(ids[1])
			.first<{ f: string | null }>();

		expect(failed?.f).toBeNull();
		expect(await categoryOf(itemAt(ids, 1))).toBeNull();
	});

	it("replaying the same step results makes no Jev call and writes nothing again", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps();
		const fetchImpl = vi.fn(async () => reply(0.9));

		const first = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-17",
		});

		const before = fake.steps.length;

		const again = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-17",
		});

		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(again).toEqual(first);
		const replayed = fake.steps.slice(before);
		expect(replayed.every((step) => step.cached)).toBe(true);
		expect(replayed.map((step) => step.name)).toEqual(
			fake.steps.slice(0, before).map((step) => step.name),
		);
	});

	it("a demo reset in the middle of a group makes the write change nothing", async () => {
		const ids = await addWaiting(3);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await db
						.prepare(
							"DELETE FROM household_settings WHERE key NOT GLOB 'jev_calls_*'",
						)
						.run();
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));
		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-18",
		});

		for (const id of ids) expect(await categoryOf(id)).toBeNull();

		const logged = await db
			.prepare(
				"SELECT COUNT(*) AS n FROM ai_log WHERE transaction_id IN (SELECT value FROM json_each(?))",
			)
			.bind(JSON.stringify(ids))
			.first<{ n: number }>();

		expect(logged?.n).toBe(0);
	});

	it("a read with the turn held by another group waits (throws) until the turn is free, then reads", async () => {
		const ids = await addWaiting(2);
		await db
			.prepare(
				"INSERT INTO household_settings (key, value) VALUES ('sorting_turn', ?)",
			)
			.bind(JSON.stringify({ id: "someone-else", until: Date.now() + 60_000 }))
			.run();

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-read" && attempt === 2)
					await db
						.prepare(
							"DELETE FROM household_settings WHERE key = 'sorting_turn'",
						)
						.run();
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));
		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-8",
			waitForTurn: true,
		});
		expect(
			fake.steps.find((step) => step.name === "group-1-read")?.attempts,
		).toBe(2);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("a write that finds the turn taken by another group throws and waits, then saves on its retry", async () => {
		const ids = await addWaiting(2);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				// While this group's first write is tried, another group holds the turn: the take and the release change
				// nothing, and the group's reservation record is still there, so the write throws (decision 143).
				if (name !== "group-1-write") return;

				if (attempt === 1)
					await db
						.prepare(
							"UPDATE household_settings SET value = ? WHERE key = 'sorting_turn'",
						)
						.bind(
							JSON.stringify({
								id: "someone-else",
								until: Date.now() + 60_000,
							}),
						)
						.run();

				// The other group has finished, so the turn is free for the retry.
				if (attempt === 2)
					await db
						.prepare(
							"DELETE FROM household_settings WHERE key = 'sorting_turn'",
						)
						.run();
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-write-taken",
		});

		expect(
			fake.steps.find((step) => step.name === "group-1-write")?.attempts,
		).toBe(2);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(await categoryOf(itemAt(ids, 0))).not.toBeNull();
		expect(await turnRow()).toBeNull();
	});

	it("a group whose first ask is already past its 2-minute budget asks nothing and ends the run", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-22T15:00:00Z"));
		const ids = await addWaiting(25);

		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				if (name.startsWith("group-1-ask-"))
					vi.setSystemTime(Date.now() + 3 * 60_000);
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-budget-first",
		});

		expect(done).toEqual({
			asked: 0,
			applied: 0,
			jevBusy: false,
			failed: false,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		// The group stops the run, so the same rows aren't read again by a second group in this run.
		expect(fake.names()).not.toContain("group-2-read");

		const turn = await db
			.prepare(
				"SELECT COUNT(*) AS n FROM household_settings WHERE key = 'sorting_turn'",
			)
			.first<{ n: number }>();

		expect(turn?.n).toBe(0);

		const used = await db
			.prepare(
				"SELECT value FROM household_settings WHERE key = 'jev_calls_2026-09-22'",
			)
			.first<{ value: string }>();

		expect(Number(used?.value ?? 0)).toBe(0);
	});

	it("failures carry across groups: two at the end of one group and one at the start of the next stop the run", async () => {
		const ids = await addWaiting(50);
		let calls = 0;

		const fetchImpl = vi.fn(async () => {
			calls += 1;

			return calls >= 24 && calls <= 26
				? new Response("{}", { status: 400 })
				: reply(0.9);
		});

		const fake = fakeSteps();
		await sortGroups(
			{ DB: db, JEV_API_KEY: "test-key", DEMO: "false" },
			fake.runStep,
			fetchImpl,
			{ rulesApplied: true, onlyIds: ids, runId: "run-streak" },
		);
		expect(fetchImpl).toHaveBeenCalledTimes(26);
		expect(fake.names()).toContain("group-2-write");
		expect(fake.names()).not.toContain("group-3-read");
	});

	it("a group's 2-minute budget ending after two failures keeps the streak: the next group's first failure stops the run", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-22T15:00:00Z"));
		const ids = await addWaiting(50);
		let calls = 0;

		const fetchImpl = vi.fn(async () => {
			calls += 1;

			return calls === 1 ? reply(0.9) : new Response("{}", { status: 400 });
		});

		let asks = 0;

		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				// The fourth ask of group 1 finds its 2-minute budget spent: it makes no call.
				if (name.startsWith("group-1-ask-") && ++asks === 4)
					vi.setSystemTime(Date.now() + 3 * 60_000);
			},
		});

		await sortGroups(
			{ DB: db, JEV_API_KEY: "test-key", DEMO: "false" },
			fake.runStep,
			fetchImpl,
			{ rulesApplied: true, onlyIds: ids, runId: "run-streak-budget" },
		);
		// Calls 2 and 3 (group 1) and call 4 (group 2) fail in a row: the run stops after the fourth call.
		expect(fetchImpl).toHaveBeenCalledTimes(4);
		expect(fake.names()).toContain("group-2-write");
		expect(fake.names()).not.toContain("group-3-read");
	});

	it("a read whose result is lost after its turn was taken reserves no calls again", async () => {
		const ids = await addWaiting(3);
		// The read's callback runs once more after it succeeded, as when Workflows loses its result: that run takes the
		// same turn and must not reserve the day's calls a second time.
		const fake = fakeSteps({ replayAfter: ["group-1-read"] });

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{ rulesApplied: true, onlyIds: ids, runId: "run-read-replay" },
		);

		expect(done.asked).toBe(3);
		expect(await callsUsed()).toBe(3);
	});

	it("a reserve re-run after its calls were reserved reserves no calls again", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps({ replayAfter: ["group-1-reserve"] });
		await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{ rulesApplied: true, onlyIds: ids, runId: "run-reserve-replay" },
		);
		expect(fake.names()).toContain("group-1-reserve");
		expect(await callsUsed()).toBe(3);
	});

	it("a reserve whose result is lost reserves no calls again, and its retry asks with the grant it kept", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps();
		const fetchImpl = vi.fn(async () => reply(0.9));

		// The first run commits the reservation and its result is lost, so the step runs again: the second result is the one used.
		const runStep: StepRunner = async (name, config, fn) => {
			if (name !== "group-1-reserve") return fake.runStep(name, config, fn);

			await fn({ attempt: 1 });

			return fn({ attempt: 2 });
		};

		await sortGroups(withKey, runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-reserve-kept",
		});

		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(await callsUsed()).toBe(3);
	});

	it("a reserve step that rejects grants nothing: the write releases the turn and the run stops", async () => {
		const ids = await addWaiting(3);

		// A step that rejects fails with no retry (its config's limit is 0), so its callback never runs.
		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				if (name === "group-1-reserve") throw new Error("timeout");
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-reserve-reject",
		});

		expect(done).toEqual({
			asked: 0,
			applied: 0,
			jevBusy: false,
			failed: true,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(fake.names()).toContain("group-1-write");
		expect(fake.names()).not.toContain("group-2-read");
		expect(await turnRow()).toBeNull();
		expect(await callsUsed()).toBe(0);
	});

	it("an ask step that rejects mid-group saves the answers before it, gives back the unused calls, and stops the run", async () => {
		const ids = await addWaiting(3);
		// Rows are asked newest first: the first ask answers ids[2], and the second one rejects (its timeout).
		const second = `group-1-ask-${ids[1]}`;

		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				if (name === second) throw new Error("timeout");
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-ask-reject",
		});

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(done.asked).toBe(2);
		expect(await categoryOf(itemAt(ids, 2))).not.toBeNull();
		expect(await categoryOf(itemAt(ids, 1))).toBeNull();
		expect(await categoryOf(itemAt(ids, 0))).toBeNull();
		// Three calls were reserved and two were used (one answer, one lost), so one is given back.
		expect(await callsUsed()).toBe(2);
		expect(await turnRow()).toBeNull();
		expect(fake.names()).toContain("group-1-write");
		expect(fake.names()).not.toContain(`group-1-ask-${ids[0]}`);
		expect(fake.names()).not.toContain("group-2-read");
	});

	it("a reserve step that throws after its tries is reported as failed, not as Jev busy (#1113)", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps({ fails: ["group-1-reserve"] });

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-reserve-failed",
			},
		);

		expect(done.failed).toBe(true);
		expect(done.jevBusy).toBe(false);
	});

	it("a write step that throws after its tries is reported as failed, not as Jev busy (#1113)", async () => {
		const ids = await addWaiting(3);

		const fake = fakeSteps({
			fails: ["group-1-write"],
			limits: { "group-1-write": 2 },
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-write-failed",
			},
		);

		expect(done.failed).toBe(true);
		expect(done.jevBusy).toBe(false);
	});

	it("an ask step that rejects loses its row and is not a failed group (#1113)", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps({ fails: [`group-1-ask-${ids[1]}`] });

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-ask-lost",
			},
		);

		expect(fake.names()).toContain("group-1-write");
		expect(done.failed).toBe(false);
	});

	it("a short group that runs out of its 2-minute budget after 4 asks leaves 6 rows, and the next group asks them", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-22T15:00:00Z"));
		const ids = await addWaiting(10);
		let asks = 0;

		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				// The fifth ask of group 1 finds its 2-minute budget spent.
				if (name.startsWith("group-1-ask-") && ++asks === 5)
					vi.setSystemTime(Date.now() + 3 * 60_000);
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-short-budget",
		});

		expect(
			fake.names().filter((name) => name.startsWith("group-2-ask-")),
		).toHaveLength(6);
		expect(fetchImpl).toHaveBeenCalledTimes(10);
		expect(done).toEqual({
			asked: 10,
			applied: 10,
			jevBusy: false,
			failed: false,
		});
		expect(fake.names()).not.toContain("group-3-read");
	});

	it("a short group whose first ask is already past its budget asks nothing and ends the run", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-22T15:00:00Z"));
		const ids = await addWaiting(10);

		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				if (name.startsWith("group-1-ask-"))
					vi.setSystemTime(Date.now() + 3 * 60_000);
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-short-budget-first",
		});

		expect(done).toEqual({
			asked: 0,
			applied: 0,
			jevBusy: false,
			failed: false,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(fake.names()).not.toContain("group-2-read");
		expect(await turnRow()).toBeNull();
		expect(await callsUsed()).toBe(0);
	});
});

describe("the sorting turn", () => {
	it("is taken when free, kept by its own id, and taken over once its until has passed", async () => {
		expect(await takeSortingTurn(db, "a:1")).toBe(true);
		expect(await takeSortingTurn(db, "a:1")).toBe(true);
		expect(await takeSortingTurn(db, "b:1")).toBe(false);
		await db
			.prepare(
				"UPDATE household_settings SET value = ? WHERE key = 'sorting_turn'",
			)
			.bind(JSON.stringify({ id: "a:1", until: Date.now() - 1 }))
			.run();
		expect(await takeSortingTurn(db, "b:1")).toBe(true);
	});

	it("a turn with no until can't block forever", async () => {
		await db
			.prepare(
				"INSERT INTO household_settings (key, value) VALUES ('sorting_turn', ?)",
			)
			.bind(JSON.stringify({ id: "a:1" }))
			.run();
		expect(await takeSortingTurn(db, "b:1")).toBe(true);
	});
});

describe("the household's day", () => {
	it("is read once a group: the same day's calls are reserved under the day the read used", async () => {
		const ids = await addWaiting(2);
		const fake = fakeSteps();
		await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-day",
			},
		);
		const day = await householdToday(db);

		const used = await db
			.prepare("SELECT value FROM household_settings WHERE key = ?")
			.bind(`jev_calls_${day}`)
			.first<{ value: string }>();

		expect(Number(used?.value)).toBe(2);
	});
});

/** The reservation record a group keeps for its calls (decision 143). */
const recordOf = async (turnId: string) =>
	(
		await db
			.prepare("SELECT value FROM household_settings WHERE key = ?")
			.bind(`jev_reserved_${await householdToday(db)}_${turnId}`)
			.first<{ value: string }>()
	)?.value ?? null;

/** The day's count as stored (null when there is no row), so a count of 0 can't be mistaken for no row. */
const countText = async (day: string) =>
	(
		await db
			.prepare("SELECT value FROM household_settings WHERE key = ?")
			.bind(`jev_calls_${day}`)
			.first<{ value: string }>()
	)?.value ?? null;

/** The "What AI did" rows for these transactions: one per answer that applied. */
const logged = async (ids: number[]) =>
	(
		await db
			.prepare(
				"SELECT COUNT(*) AS n FROM ai_log WHERE transaction_id IN (SELECT value FROM json_each(?))",
			)
			.bind(JSON.stringify(ids))
			.first<{ n: number }>()
	)?.n ?? 0;

const turnValue = async () =>
	(
		await db
			.prepare(
				"SELECT value FROM household_settings WHERE key = 'sorting_turn'",
			)
			.first<{ value: string }>()
	)?.value ?? null;

/** Sets a transaction field between the read and the save, the way a person or a sync would. */
const changeRow = (sql: string, ...binds: unknown[]) =>
	db
		.prepare(sql)
		.bind(...binds)
		.run();

describe("an uploaded Apple Card row is sorted with Apple's category as the hint (#731, decision 143)", () => {
	it("saves its category from one Jev call that carries Apple's category, and a second sort calls Jev no more", async () => {
		// A made-up row in Apple's layout, for the Rivera family.
		const text = [
			"Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By",
			'09/21/2026,09/22/2026,"GREENLEAF MARKET #12 100 MAIN ST SPRINGFIELD 00000 XX USA","Greenleaf Market #12","Grocery","Purchase","45.25","Pat Rivera"',
		].join("\n");

		const parsed = parseAppleCsv(text);

		if (!parsed.ok) throw new Error(parsed.error);

		const imported = await importAppleCard(db, parsed.rows, {
			by: "pat@example.test",
			today: TODAY,
			balanceCents: null,
		});

		if (!imported.ok) throw new Error(imported.error);
		const [id] = imported.addedIds;
		const fake = fakeSteps();

		const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
			reply(0.9),
		);

		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: false,
			onlyIds: [Number(id)],
			runId: "run-apple-1",
		});
		expect(await categoryOf(Number(id))).not.toBeNull();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
		expect(body.state).toMatchObject({ plaid_category: "Grocery" });

		// A fresh runner, so the second sort really reads the row again. The first runner's cached steps would replay
		// its answer, and Jev would never be asked again whether or not the save applied.
		const again = fakeSteps();
		await sortGroups(withKey, again.runStep, fetchImpl, {
			rulesApplied: false,
			onlyIds: [Number(id)],
			runId: "run-apple-2",
		});
		expect(
			again.steps.find((step) => step.name === "group-1-read")?.cached,
		).toBe(false);
		expect(again.names().some((name) => name.startsWith("group-1-ask-"))).toBe(
			false,
		);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});

describe("a save that fails keeps Jev's answers (decision 143)", () => {
	const attemptsOf = (fake: ReturnType<typeof fakeSteps>, name: string) =>
		fake.steps.find((step) => step.name === name)?.attempts;

	/** Each row's details as a save leaves them: whether they were asked, and Jev's kind and who it's for. */
	const detailsOf = async (ids: number[]) =>
		(
			await db
				.prepare(
					"SELECT id, details_asked AS detailsAsked, kind, for_person_id AS forPersonId FROM transactions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
				)
				.bind(JSON.stringify(ids))
				.all<{
					id: number;
					detailsAsked: number;
					kind: string | null;
					forPersonId: number | null;
				}>()
		).results;

	it("a save that fails is tried again with the kept answers, and Jev isn't asked again", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps({ throws: { "group-1-write": 2 } });
		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-again",
		});

		expect(done).toEqual({
			asked: 3,
			applied: 3,
			jevBusy: false,
			failed: false,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(attemptsOf(fake, "group-1-write")).toBe(3);

		for (const id of ids) expect(await categoryOf(id)).not.toBeNull();
		expect(await logged(ids)).toBe(3);
		expect(await callsUsed()).toBe(3);
		expect(await recordOf("run-again:1")).toBeNull();
		expect(await turnRow()).toBeNull();
	});

	it("a save that fails four times, then goes through, applies the kept answers without asking Jev again", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps({ throws: { "group-1-write": 4 } });
		const fetchImpl = vi.fn(async () => reply(0.9));

		const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-many-tries",
		});

		expect(done).toEqual({
			asked: 3,
			applied: 3,
			jevBusy: false,
			failed: false,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(attemptsOf(fake, "group-1-write")).toBe(5);
		expect(await logged(ids)).toBe(3);
		expect(await callsUsed()).toBe(3);
	});

	it("a save that fails every try ends the run, logs the save step's name only, and leaves its rows waiting", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const ids = await addWaiting(3);
		let turnAsRead: string | null = null;

		const fake = fakeSteps({
			// Three tries stand for the save's 960. Each one is a real batch that fails, so each is rolled back.
			limits: { "group-1-write": 2 },
			beforeAttempt: async (name, attempt) => {
				if (name !== "group-1-write") return;

				if (attempt === 1) {
					turnAsRead = await turnValue();
					await db
						.prepare(
							"CREATE TRIGGER fail_log BEFORE INSERT ON ai_log BEGIN SELECT RAISE(ABORT, 'nope'); END",
						)
						.run();
				}
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));

		try {
			const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-never-saved",
				waitForTurn: true,
			});

			expect(attemptsOf(fake, "group-1-write")).toBe(3);
			expect(
				fake.steps.find((step) => step.name === "group-1-write")?.config,
			).toEqual(WRITE);
			expect(done).toEqual({
				asked: 0,
				applied: 0,
				jevBusy: false,
				failed: true,
			});
			expect(errors.mock.calls.map((call) => call.join(" "))).toEqual([
				"sorting: save step Error",
			]);
			expect(fake.names()).not.toContain("group-2-read");
			expect(await logged(ids)).toBe(0);

			for (const id of ids) expect(await categoryOf(id)).toBeNull();
			// The save never gave the calls back, so they stay counted for the day (decision 143).
			expect(await callsUsed()).toBe(3);
			// Each failed batch rolled its take back, so the turn is as the read left it.
			expect(turnAsRead).not.toBeNull();
			expect(await turnValue()).toBe(turnAsRead);
		} finally {
			await db.prepare("DROP TRIGGER fail_log").run();
		}
	});

	it("the save is tried about once a minute for up to a day, and no second save step follows it", async () => {
		const ids = await addWaiting(1);
		const fake = fakeSteps();
		await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-config",
			},
		);
		expect(
			fake.steps.find((step) => step.name === "group-1-write")?.config,
		).toEqual(WRITE);
		expect(fake.names().some((name) => name.includes("save-again"))).toBe(
			false,
		);
	});

	it.each([
		["the save", { replayAfter: ["group-1-write"] }],
		[
			"a save that was tried again",
			{ throws: { "group-1-write": 2 }, replayAfter: ["group-1-write"] },
		],
	])(
		"replaying %s after it went through changes nothing: one log row, the unused calls given back once, the details as the first save left them, the record gone",
		async (_label, replay) => {
			await saveAiSwitches(db, { details: true });
			const ids = await addWaiting(3);
			let afterFirstSave: Awaited<ReturnType<typeof detailsOf>> | undefined;

			const fake = fakeSteps({
				...replay,
				// The second row's ask times out, so two calls are used and one is given back.
				beforeAttempt: async (name) => {
					if (name === `group-1-ask-${ids[1]}`) throw new Error("timeout");
				},
			});

			const runStep: StepRunner = async (name, config, fn) =>
				fake.runStep(name, config, async (ctx) => {
					const result = await fn(ctx);

					// Read as the first save returns, before any replay of it runs.
					if (name === "group-1-write" && afterFirstSave === undefined)
						afterFirstSave = await detailsOf(ids);

					return result;
				});

			await sortGroups(
				withKey,
				runStep,
				vi.fn(async () => replyWithDetails("person:1")),
				{
					rulesApplied: true,
					onlyIds: ids,
					runId: "run-replay",
				},
			);
			expect(await logged(ids)).toBe(1);
			expect(await callsUsed()).toBe(2);
			expect(await recordOf("run-replay:1")).toBeNull();
			expect(await turnRow()).toBeNull();
			// The answered row's details were saved once: asked, Jev's kind and who it's for.
			expect(afterFirstSave?.find((row) => row.id === ids[2])).toEqual({
				id: ids[2],
				detailsAsked: 1,
				kind: "one_off",
				forPersonId: 1,
			});
			expect(await detailsOf(ids)).toEqual(afterFirstSave);
		},
	);

	it("a replay after another group took the turn returns without throwing and saves nothing", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps();

		const runStep: StepRunner = async (name, config, fn) => {
			const result = await fake.runStep(name, config, fn);

			if (name === "group-1-write") {
				// Another group takes the turn once this save has committed; the replay must leave it alone.
				await db
					.prepare(
						"INSERT INTO household_settings (key, value) VALUES ('sorting_turn', ?)",
					)
					.bind(JSON.stringify({ id: "other:1", until: Date.now() + 60_000 }))
					.run();
				await fn({ attempt: 2 });
			}

			return result;
		};

		await expect(
			sortGroups(
				withKey,
				runStep,
				vi.fn(async () => reply(0.9)),
				{
					rulesApplied: true,
					onlyIds: ids,
					runId: "run-busy-replay",
				},
			),
		).resolves.toEqual({ asked: 3, applied: 3, jevBusy: false, failed: false });
		expect(await logged(ids)).toBe(3);
		expect(JSON.parse((await turnValue()) ?? "{}").id).toBe("other:1");
	});

	it("a save that finds another group holding the turn waits, then takes the turn back and saves", async () => {
		const ids = await addWaiting(3);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name !== "group-1-write") return;

				if (attempt === 1)
					await db
						.prepare(
							"UPDATE household_settings SET value = ? WHERE key = 'sorting_turn'",
						)
						.bind(JSON.stringify({ id: "other:1", until: Date.now() + 60_000 }))
						.run();

				if (attempt === 2)
					await db
						.prepare(
							"DELETE FROM household_settings WHERE key = 'sorting_turn'",
						)
						.run();
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-turn-wait",
			},
		);

		expect(attemptsOf(fake, "group-1-write")).toBe(2);
		expect(done).toEqual({
			asked: 3,
			applied: 3,
			jevBusy: false,
			failed: false,
		});
		expect(await logged(ids)).toBe(3);
		expect(await turnRow()).toBeNull();
	});

	it("a save batch that fails rolls its take back, so the turn is left as the group had it", async () => {
		const ids = await addWaiting(3);
		const expired = JSON.stringify({ id: "run-rollback:1", until: 0 });

		const fake = fakeSteps({
			limits: { "group-1-write": 2 },
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1) {
					// The turn ran out between the read and the save. A save that fails must not extend it.
					await changeRow(
						"UPDATE household_settings SET value = ? WHERE key = 'sorting_turn'",
						expired,
					);
					await db
						.prepare(
							"CREATE TRIGGER fail_log BEFORE INSERT ON ai_log BEGIN SELECT RAISE(ABORT, 'nope'); END",
						)
						.run();
				}
			},
		});

		try {
			await sortGroups(
				withKey,
				fake.runStep,
				vi.fn(async () => reply(0.9)),
				{
					rulesApplied: true,
					onlyIds: ids,
					runId: "run-rollback",
					// Not in-process: the turn is left as the batch left it, not released.
					waitForTurn: true,
				},
			);
			expect(await turnValue()).toBe(expired);
			expect(await takeSortingTurn(db, "other:1")).toBe(true);
			expect(await logged(ids)).toBe(0);

			for (const id of ids) expect(await categoryOf(id)).toBeNull();
		} finally {
			await db.prepare("DROP TRIGGER fail_log").run();
		}
	});

	it("a person's category set between a failed save and its next try wins", async () => {
		const ids = await addWaiting(3);

		const personalRow = await db
			.prepare(
				"SELECT id FROM categories WHERE archived = 0 ORDER BY sort_order DESC LIMIT 1",
			)
			.first<{ id: number }>();

		if (!personalRow) throw new Error("the household has no active category");

		const personal = personalRow.id;

		const fake = fakeSteps({
			throws: { "group-1-write": 1 },
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 2)
					await changeRow(
						"UPDATE transactions SET category_id = ?, category_source = 'user' WHERE id = ?",
						personal,
						ids[1],
					);
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-person",
			},
		);

		expect(await categoryOf(itemAt(ids, 1))).toBe(personal);
		expect(await logged([itemAt(ids, 1)])).toBe(0);
		expect(done.asked).toBe(3);
	});

	it("a save on the next household day dates its log rows with that day and gives back to the read's day", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-22T15:00:00Z"));
		const ids = await addWaiting(2);

		const fake = fakeSteps({
			throws: { "group-1-write": 1 },
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 2)
					vi.setSystemTime(new Date("2026-09-23T15:00:00Z"));
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-next-day",
			},
		);

		expect(done).toEqual({
			asked: 2,
			applied: 2,
			jevBusy: false,
			failed: false,
		});

		const days = await db
			.prepare(
				"SELECT DISTINCT household_day AS d FROM ai_log WHERE transaction_id IN (SELECT value FROM json_each(?))",
			)
			.bind(JSON.stringify(ids))
			.all<{ d: string }>();

		expect(days.results.map((row) => row.d)).toEqual(["2026-09-23"]);
		expect(await countText("2026-09-22")).toBe("2");
		expect(await countText("2026-09-23")).toBeNull();
	});

	it("a save after the household's time zone changed dates its log rows in the new zone, and gives back to the read's day", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// 15:00 UTC is still the 22nd in New York (the read's zone) and already the 23rd in Kiritimati (UTC+14).
		vi.setSystemTime(new Date("2026-09-22T15:00:00Z"));
		const ids = await addWaiting(2);

		const fake = fakeSteps({
			throws: { "group-1-write": 1 },
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 2)
					await changeRow(
						"UPDATE household_settings SET value = 'Pacific/Kiritimati' WHERE key = 'time_zone'",
					);
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-zone-changed",
			},
		);

		expect(done).toEqual({
			asked: 2,
			applied: 2,
			jevBusy: false,
			failed: false,
		});

		const days = await db
			.prepare(
				"SELECT DISTINCT household_day AS d FROM ai_log WHERE transaction_id IN (SELECT value FROM json_each(?))",
			)
			.bind(JSON.stringify(ids))
			.all<{ d: string }>();

		expect(days.results.map((row) => row.d)).toEqual(["2026-09-23"]);
		// The calls were reserved on the read's day, and that is still the day they are given back to.
		expect(await countText("2026-09-22")).toBe("2");
		expect(await countText("2026-09-23")).toBeNull();
	});
});

describe("a changed row keeps no answer (decision 143)", () => {
	// Each change runs between the read and the first save. A change with a third entry first sets up the row (its person or its account).
	const CHANGES: [string, string, string?][] = [
		[
			"bank text",
			"UPDATE transactions SET raw_name = 'CHANGED TEXT' WHERE id = ?",
		],
		["own name", "UPDATE transactions SET own_name = 'Mine' WHERE id = ?"],
		[
			"merchant key",
			"UPDATE transactions SET merchant_name = 'Other Store' WHERE id = ?",
		],
		[
			"merchant name",
			"INSERT INTO merchants (raw_name, display_name) VALUES ('SORT STEP 1', 'Named store') ON CONFLICT(raw_name) DO UPDATE SET display_name = 'Named store'",
		],
		[
			"amount",
			"UPDATE transactions SET amount_cents = amount_cents - 1 WHERE id = ?",
		],
		["account", "UPDATE transactions SET account_id = 2 WHERE id = ?"],
		[
			"Plaid category",
			"UPDATE transactions SET plaid_category = 'FOOD_AND_DRINK' WHERE id = ?",
		],
		// Apple's category is Jev's hint for an uploaded row (decision 143), so changing it after the read blocks the save too.
		[
			"Apple category",
			"UPDATE transactions SET apple_category = 'Dining' WHERE id = ?",
		],
		["note", "UPDATE transactions SET note = 'A new note' WHERE id = ?"],
		["kind", "UPDATE transactions SET kind = 'one_off' WHERE id = ?"],
		["who it's for", "UPDATE transactions SET for_person_id = 1 WHERE id = ?"],
		// The bank-name suggestion Jev is told when a row has no name of its own or a chosen merchant name.
		[
			"suggested name",
			"INSERT OR REPLACE INTO merchant_suggested_names (merchant_key, position, name) VALUES ('SORT STEP 1', 0, 'Corner shop')",
		],
		[
			"suggestion status",
			"INSERT INTO merchants (raw_name, suggestion_status) VALUES ('SORT STEP 1', 'pending') ON CONFLICT(raw_name) DO UPDATE SET suggestion_status = excluded.suggestion_status",
		],
		// The person Jev was told the row is for (decision 143): renamed, or removed (its row then has no person).
		[
			"person's name",
			"UPDATE household_people SET name = 'Renamed person' WHERE id = 1",
			"UPDATE transactions SET for_person_id = 1 WHERE id = ?",
		],
		[
			"person it's for",
			"DELETE FROM household_people WHERE id = 1",
			"UPDATE transactions SET for_person_id = 1 WHERE id = ?",
		],
		// The account's type Jev was told, rewritten by a Plaid sync on the same account. The row moves to account 2
		// first, so the type change leaves the other rows (on account 1) alone.
		[
			"account type",
			"UPDATE accounts SET type = 'credit' WHERE id = 2",
			"UPDATE transactions SET account_id = 2 WHERE id = ?",
		],
	];

	it.each(CHANGES)(
		"a row whose %s changed after the read keeps no answer, and the rest of the group is saved",
		async (_label, sql, before) => {
			const ids = await addWaiting(3);
			const target = itemAt(ids, 1);

			if (before) await changeRow(before, target);

			const fake = fakeSteps({
				beforeAttempt: async (name, attempt) => {
					if (name === "group-1-write" && attempt === 1)
						await changeRow(
							sql,
							...(sql.includes("WHERE id = ?") ? [target] : []),
						);
				},
			});

			const fetchImpl = vi.fn(async () => reply(0.9));

			const done = await sortGroups(withKey, fake.runStep, fetchImpl, {
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-changed",
			});

			expect(fetchImpl).toHaveBeenCalledTimes(3);
			expect(await categoryOf(target)).toBeNull();
			expect(await logged([target])).toBe(0);
			expect(await categoryOf(itemAt(ids, 0))).not.toBeNull();
			expect(await categoryOf(itemAt(ids, 2))).not.toBeNull();
			expect(done).toEqual({
				asked: 3,
				applied: 2,
				jevBusy: false,
				failed: false,
			});
			expect(await callsUsed()).toBe(3);
		},
	);

	it("a credit a person reviewed, asked only for its category, keeps no answer once its note changed", async () => {
		const ids = await addWaiting(3);
		const credit = itemAt(ids, 2);
		await changeRow(
			"UPDATE transactions SET amount_cents = -1200, income_source = 'user', credit_reviewed = 1, credit_reviewed_by = 'user' WHERE id = ?",
			credit,
		);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await changeRow(
						"UPDATE transactions SET note = 'Changed note' WHERE id = ?",
						credit,
					);
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-credit",
			},
		);

		expect(await categoryOf(credit)).toBeNull();
		expect(await logged([credit])).toBe(0);
		expect(done).toEqual({
			asked: 3,
			applied: 2,
			jevBusy: false,
			failed: false,
		});
	});

	it("a split part keeps no answer once its parent's own name changed", async () => {
		const parent = await db
			.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name, is_split, own_name) VALUES (1, ?, -1000, 'SPLIT STEP PARENT', 1, 'Parent name') RETURNING id",
			)
			.bind(TODAY)
			.first<{ id: number }>();

		if (!parent) throw new Error("the parent insert returned no row");

		const part = await db
			.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name, parent_id) VALUES (1, ?, -400, 'SPLIT STEP PARENT', ?) RETURNING id",
			)
			.bind(TODAY, parent.id)
			.first<{ id: number }>();

		if (!part) throw new Error("the part insert returned no row");

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await changeRow(
						"UPDATE transactions SET own_name = 'Changed parent' WHERE id = ?",
						parent.id,
					);
			},
		});

		const fetchImpl = vi.fn(async () => reply(0.9));
		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: [part.id],
			runId: "run-split",
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(await categoryOf(part.id)).toBeNull();
		expect(await logged([part.id])).toBe(0);
	});

	it("a row whose kind changed keeps its details waiting too", async () => {
		await saveAiSwitches(db, { details: true });
		const ids = await addWaiting(3);
		const target = itemAt(ids, 1);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await changeRow(
						"UPDATE transactions SET kind = 'one_off' WHERE id = ?",
						target,
					);
			},
		});

		await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => replyWithDetails()),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-details",
			},
		);

		const detailsAsked = async (id: number) =>
			(
				await db
					.prepare("SELECT details_asked AS d FROM transactions WHERE id = ?")
					.bind(id)
					.first<{ d: number }>()
			)?.d;

		expect(await detailsAsked(target)).toBe(0);
		expect(await detailsAsked(itemAt(ids, 0))).toBe(1);
		expect(await categoryOf(target)).toBeNull();
	});

	it("a row whose person was renamed keeps its details waiting too", async () => {
		await saveAiSwitches(db, { details: true });
		const ids = await addWaiting(3);
		const target = itemAt(ids, 1);
		await changeRow(
			"UPDATE transactions SET for_person_id = 1 WHERE id = ?",
			target,
		);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await changeRow(
						"UPDATE household_people SET name = 'Renamed person' WHERE id = 1",
					);
			},
		});

		await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => replyWithDetails()),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-person-details",
			},
		);

		const detailsAsked = async (id: number) =>
			(
				await db
					.prepare("SELECT details_asked AS d FROM transactions WHERE id = ?")
					.bind(id)
					.first<{ d: number }>()
			)?.d;

		expect(await detailsAsked(target)).toBe(0);
		expect(await detailsAsked(itemAt(ids, 0))).toBe(1);
		expect(await categoryOf(target)).toBeNull();
	});

	it("a row whose account type changed keeps its details waiting too", async () => {
		await saveAiSwitches(db, { details: true });
		const ids = await addWaiting(3);
		const target = itemAt(ids, 1);
		await changeRow(
			"UPDATE transactions SET account_id = 2 WHERE id = ?",
			target,
		);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await changeRow("UPDATE accounts SET type = 'credit' WHERE id = 2");
			},
		});

		await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => replyWithDetails()),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-account-type-details",
			},
		);

		const detailsAsked = async (id: number) =>
			(
				await db
					.prepare("SELECT details_asked AS d FROM transactions WHERE id = ?")
					.bind(id)
					.first<{ d: number }>()
			)?.d;

		expect(await detailsAsked(target)).toBe(0);
		expect(await detailsAsked(itemAt(ids, 0))).toBe(1);
		expect(await categoryOf(target)).toBeNull();
	});

	it("a plan cached before this deploy, with no seen fields, saves as it always did", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps();

		const runStep: StepRunner = async (name, config, fn) =>
			fake.runStep(name, config, async (ctx) => {
				const result = await fn(ctx);

				if (
					name === "group-1-read" &&
					isGroupRead(result) &&
					result.kind === "group"
				)
					for (const row of result.plan?.rows ?? []) delete row.seen;

				return result;
			});

		const done = await sortGroups(
			withKey,
			runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-no-seen",
			},
		);

		expect(done).toEqual({
			asked: 3,
			applied: 3,
			jevBusy: false,
			failed: false,
		});
		expect(await logged(ids)).toBe(3);
	});

	it("a plan cached before this deploy, with no seen fields, also saves its details as it always did", async () => {
		await saveAiSwitches(db, { details: true });
		const ids = await addWaiting(3);
		const fake = fakeSteps();

		const runStep: StepRunner = async (name, config, fn) =>
			fake.runStep(name, config, async (ctx) => {
				const result = await fn(ctx);

				if (
					name === "group-1-read" &&
					isGroupRead(result) &&
					result.kind === "group"
				)
					for (const row of result.plan?.rows ?? []) delete row.seen;

				return result;
			});

		await sortGroups(
			withKey,
			runStep,
			vi.fn(async () => replyWithDetails()),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-no-seen-details",
			},
		);

		const asked = await db
			.prepare(
				"SELECT COUNT(*) AS n FROM transactions WHERE id IN (SELECT value FROM json_each(?)) AND details_asked = 1",
			)
			.bind(JSON.stringify(ids))
			.first<{ n: number }>();

		expect(asked?.n).toBe(3);
	});

	it("Jev's request carries only what it was always told, never the seen fields", async () => {
		const ids = await addWaiting(2);
		const bodies: string[] = [];

		const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
			bodies.push(String(init?.body));

			return reply(0.9);
		});

		await sortGroups(withKey, fakeSteps().runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-body",
		});
		expect(bodies).toHaveLength(2);

		for (const body of bodies) {
			expect(body).not.toContain("seen");
			expect(body).not.toContain("merchantKey");
		}
	});

	it("Jev is told the categories in their sort order, not in name or insertion order", async () => {
		// Inserted in name order, so a read with no ORDER BY would list Aardvark first; its sort order puts Zulu first.
		await makeCategory(db, { name: "Aardvark Zone" });
		await makeCategory(db, { name: "Zulu Zone" });
		await db
			.prepare(
				"UPDATE categories SET sort_order = CASE name WHEN 'Zulu Zone' THEN -5 ELSE 500 END WHERE name IN ('Zulu Zone', 'Aardvark Zone')",
			)
			.run();
		const ids = await addWaiting(1);
		const bodies: string[] = [];

		const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
			bodies.push(String(init?.body));

			return reply(0.9);
		});

		await sortGroups(withKey, fakeSteps().runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-category-order",
		});

		const body = itemAt(bodies, 0);
		expect(body.indexOf("Zulu Zone")).toBeGreaterThan(-1);
		expect(body.indexOf("Zulu Zone")).toBeLessThan(
			body.indexOf("Aardvark Zone"),
		);
	});
});

/** A group read's result, as the tests look at it: its kind, and the plan's rows whose seen fields a test drops. */
type GroupRead = { kind?: string; plan?: { rows: { seen?: unknown }[] } };

/** Whether a step's result is an object, so the test can read its fields. */
function isGroupRead(value: unknown): value is GroupRead {
	return typeof value === "object" && value !== null;
}

type Answer = { choice: string; confidence: number; also?: string };

/** A Jev reply with a category answer, and the other category it names when `also` is given (the mixed trip, #233). */
const answerReply = ({ choice, confidence, also }: Answer) => {
	const category = { type: "choice", choice, confidence };

	const flags = {
		transfer: { type: "noul", noul: 0.01 },
		reimbursement: { type: "noul", noul: 0.01 },
		income: { type: "noul", noul: 0.01 },
	};

	const answers = also
		? {
				category,
				mixed: { type: "noul", noul: 0.9 },
				also_category: { type: "choice", choice: also, confidence: 0.9 },
				...flags,
			}
		: { category, ...flags };

	return new Response(JSON.stringify({ answers }), { status: 200 });
};

describe("a category archived or removed since the read keeps no answer (decision 143)", () => {
	/** Jev's answer for the row whose bank text is `bank`, and `others` for every other row. */
	const perRow = (bank: string, answer: Answer, others: Answer) =>
		vi.fn(async (_url: string, init?: RequestInit) => {
			// SAFETY: sortGroups sends Jev each row's state as JSON, and that state always carries bank_description.
			const sent = JSON.parse(String(init?.body)) as {
				state: { bank_description: string };
			};

			return answerReply(
				sent.state.bank_description === bank ? answer : others,
			);
		});

	/** What Jev's answer stored on a row: its suggested category and its category confidence (null when none). */
	const storedAnswer = (id: number) =>
		db
			.prepare(
				"SELECT jev_category_id AS suggested, category_confidence AS confidence FROM transactions WHERE id = ?",
			)
			.bind(id)
			.first<{ suggested: number | null; confidence: number | null }>();

	const GROCERIES: Answer = { choice: "Groceries", confidence: 0.9 };

	// The row whose answer names the archived category is the second one (bank text "SORT STEP 1"); the others name
	// Groceries, which stays active.
	const CASES: [string, Answer, string][] = [
		[
			"Jev's chosen category",
			{ choice: "Eating Out", confidence: 0.9 },
			"Eating Out",
		],
		[
			"Jev's suggestion",
			{ choice: "Eating Out", confidence: 0.3 },
			"Eating Out",
		],
		[
			"Jev's also category",
			{ choice: "Groceries", confidence: 0.9, also: "Eating Out" },
			"Eating Out",
		],
	];

	it.each(CASES)(
		"a row whose answer names %s, archived between the read and the save, keeps no answer and no log row, and the rest of the group is saved",
		async (_label, answer, archived) => {
			const ids = await addWaiting(3);
			const target = itemAt(ids, 1);

			const fake = fakeSteps({
				beforeAttempt: async (name, attempt) => {
					if (name === "group-1-write" && attempt === 1)
						await changeRow(
							"UPDATE categories SET archived = 1 WHERE name = ?",
							archived,
						);
				},
			});

			const done = await sortGroups(
				withKey,
				fake.runStep,
				perRow("SORT STEP 1", answer, GROCERIES),
				{ rulesApplied: true, onlyIds: ids, runId: "run-archived" },
			);

			expect(done).toEqual({
				asked: 3,
				applied: 2,
				jevBusy: false,
				failed: false,
			});
			expect(await categoryOf(target)).toBeNull();
			expect(await storedAnswer(target)).toEqual({
				suggested: null,
				confidence: null,
			});
			expect(await logged([target])).toBe(0);
			expect(await categoryOf(itemAt(ids, 0))).not.toBeNull();
			expect(await categoryOf(itemAt(ids, 2))).not.toBeNull();
			expect(await logged([itemAt(ids, 0), itemAt(ids, 2)])).toBe(2);
			expect(await callsUsed()).toBe(3);
		},
	);

	// A category made for one test and used by nothing, so removing it is what unmakeCategory does to an unused one.
	const PROBE = "Probe";

	const REMOVED: [string, Answer][] = [
		["Jev's chosen category", { choice: PROBE, confidence: 0.9 }],
		["Jev's suggestion", { choice: PROBE, confidence: 0.3 }],
		[
			"Jev's also category",
			{ choice: "Groceries", confidence: 0.9, also: PROBE },
		],
	];

	it.each(REMOVED)(
		"a row whose answer names %s, removed between the read and the save, keeps no answer and no log row, and the rest of the group is saved",
		async (_label, answer) => {
			expect((await makeCategory(db, { name: PROBE })).ok).toBe(true);
			const ids = await addWaiting(3);
			const target = itemAt(ids, 1);

			// Two tries at most: before the fix the batch fails on the removed category's foreign key every time.
			const fake = fakeSteps({
				limits: { "group-1-write": 2 },
				beforeAttempt: async (name, attempt) => {
					if (name === "group-1-write" && attempt === 1)
						await changeRow("DELETE FROM categories WHERE name = ?", PROBE);
				},
			});

			const done = await sortGroups(
				withKey,
				fake.runStep,
				perRow("SORT STEP 1", answer, GROCERIES),
				{ rulesApplied: true, onlyIds: ids, runId: "run-removed" },
			);

			// The save went through on its first try: the removed category's answer was left out, not failed.
			expect(
				fake.steps.find((step) => step.name === "group-1-write")?.attempts,
			).toBe(1);
			expect(done).toEqual({
				asked: 3,
				applied: 2,
				jevBusy: false,
				failed: false,
			});
			expect(await categoryOf(target)).toBeNull();
			expect(await storedAnswer(target)).toEqual({
				suggested: null,
				confidence: null,
			});
			expect(await logged([target])).toBe(0);
			expect(await categoryOf(itemAt(ids, 0))).not.toBeNull();
			expect(await categoryOf(itemAt(ids, 2))).not.toBeNull();
			expect(await logged([itemAt(ids, 0), itemAt(ids, 2)])).toBe(2);
			expect(await callsUsed()).toBe(3);
		},
	);

	it("a credit asked only for its category keeps no answer when its category was archived since the read", async () => {
		const ids = await addWaiting(3);
		const credit = itemAt(ids, 2);
		await changeRow(
			"UPDATE transactions SET amount_cents = -1200, income_source = 'user', credit_reviewed = 1, credit_reviewed_by = 'user' WHERE id = ?",
			credit,
		);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1)
					await changeRow(
						"UPDATE categories SET archived = 1 WHERE name = 'Eating Out'",
					);
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			perRow(
				"SORT STEP 2",
				{ choice: "Eating Out", confidence: 0.9 },
				GROCERIES,
			),
			{ rulesApplied: true, onlyIds: ids, runId: "run-archived-credit" },
		);

		expect(await categoryOf(credit)).toBeNull();
		expect(await logged([credit])).toBe(0);
		expect(done).toEqual({
			asked: 3,
			applied: 2,
			jevBusy: false,
			failed: false,
		});
	});

	it("a category archived and restored before the save still applies", async () => {
		const ids = await addWaiting(3);

		const fake = fakeSteps({
			beforeAttempt: async (name, attempt) => {
				if (name === "group-1-write" && attempt === 1) {
					await changeRow(
						"UPDATE categories SET archived = 1 WHERE name = 'Eating Out'",
					);
					await changeRow(
						"UPDATE categories SET archived = 0 WHERE name = 'Eating Out'",
					);
				}
			},
		});

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{ rulesApplied: true, onlyIds: ids, runId: "run-restored" },
		);

		expect(done).toEqual({
			asked: 3,
			applied: 3,
			jevBusy: false,
			failed: false,
		});

		for (const id of ids) expect(await categoryOf(id)).not.toBeNull();
		expect(await logged(ids)).toBe(3);
	});
});

describe("the reservation record (decision 143)", () => {
	it("a reserve that throws before its batch reserves normally when it runs again", async () => {
		const ids = await addWaiting(3);
		const fake = fakeSteps({ throws: { "group-1-reserve": 1 } });

		const done = await sortGroups(
			withKey,
			fake.runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-reserve-throw",
			},
		);

		expect(
			fake.steps.find((step) => step.name === "group-1-reserve")?.attempts,
		).toBe(2);
		expect(done).toEqual({
			asked: 3,
			applied: 3,
			jevBusy: false,
			failed: false,
		});
		expect(await callsUsed()).toBe(3);
	});

	it("a reserve that rejected after its batch gives its calls back at the save, and never writes NULL", async () => {
		const ids = await addWaiting(3);
		const day = await householdToday(db);
		// What the reserve's batch wrote before the step rejected: the day's three calls and their record.
		await db.batch([
			db
				.prepare("INSERT INTO household_settings (key, value) VALUES (?, '3')")
				.bind(`jev_calls_${day}`),
			db
				.prepare("INSERT INTO household_settings (key, value) VALUES (?, '3')")
				.bind(`jev_reserved_${day}_run-kept:1`),
		]);
		const fake = fakeSteps({ fails: ["group-1-reserve"] });
		const fetchImpl = vi.fn(async () => reply(0.9));
		await sortGroups(withKey, fake.runStep, fetchImpl, {
			rulesApplied: true,
			onlyIds: ids,
			runId: "run-kept",
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(await countText(day)).toBe("0");
		expect(await recordOf("run-kept:1")).toBeNull();
	});

	it("the save removes the group's record once it has given the calls back", async () => {
		const ids = await addWaiting(3);
		await sortGroups(
			withKey,
			fakeSteps().runStep,
			vi.fn(async () => reply(0.9)),
			{
				rulesApplied: true,
				onlyIds: ids,
				runId: "run-record-gone",
			},
		);
		expect(await recordOf("run-record-gone:1")).toBeNull();
		expect(await callsUsed()).toBe(3);
	});
});

describe("nextWait: when a busy Jev is asked again (decision 145)", () => {
	const ANSWER = {
		category: { label: "Eating Out", confidence: 0.9 },
		flags: { transfer: 0.01, reimbursement: 0.01, income: 0.01 },
	};

	const answered = (id: number): AskResult => ({
		id,
		outcome: "answered",
		answer: ANSWER,
	});

	const failed = (status: number | null, retryAfterMs?: number): AskResult => {
		if (retryAfterMs === undefined)
			return {
				id: 99,
				outcome: "failed",
				status,
				requestId: null,
				serviceWide: true,
			};

		return {
			id: 99,
			outcome: "failed",
			status,
			requestId: null,
			serviceWide: true,
			retryAfterMs,
		};
	};

	/** Groups that each only failed, one after another. */
	const failedGroups = (n: number): AskResult[][] =>
		Array.from({ length: n }, () => [failed(429)]);

	it("gives no wait with no groups, or after a clean group", () => {
		expect(nextWait([])).toBeNull();
		expect(nextWait([[answered(1), answered(2)]])).toBeNull();
	});

	it("waits 30 seconds after the first failure, for a 429, a 5xx or no response", () => {
		expect(nextWait([[failed(429)]])).toBe(30_000);
		expect(nextWait([[failed(503)]])).toBe(30_000);
		expect(nextWait([[failed(529)]])).toBe(30_000);
		expect(nextWait([[failed(null)]])).toBe(30_000);
	});

	it("doubles the wait for each group in a row that only failed: 30 s, 1 min, 2 min, 4 min, 8 min, 16 min", () => {
		expect([1, 2, 3, 4, 5, 6].map((n) => nextWait(failedGroups(n)))).toEqual([
			30_000, 60_000, 120_000, 240_000, 480_000, 960_000,
		]);
	});

	it("stops at the seventh failed group in a row", () => {
		expect(nextWait(failedGroups(7))).toBeNull();
	});

	it("starts again at 30 seconds after a group that answered some rows before it failed", () => {
		expect(nextWait([...failedGroups(2), [answered(1), failed(429)]])).toBe(
			30_000,
		);
	});

	it("a group that doesn't end on a failure breaks the streak", () => {
		expect(nextWait([[failed(429)], [answered(1)], [failed(429)]])).toBe(
			30_000,
		);
	});

	it("honours retry-after in seconds when it is longer than the backoff, and not when shorter", () => {
		expect(nextWait([[failed(429, 90_000)]])).toBe(90_000);
		expect(nextWait([[failed(429, 5_000)]])).toBe(30_000);
		expect(nextWait([...failedGroups(1), [failed(429, 90_000)]])).toBe(90_000);
	});

	it("stops when Jev asks for more than 30 minutes, and waits exactly 30 minutes", () => {
		expect(nextWait([[failed(429, 1_800_001)]])).toBeNull();
		expect(nextWait([[failed(429, 1_800_000)]])).toBe(1_800_000);
	});

	it("stops when the waits already returned plus the next would pass 60 minutes, and allows exactly 60", () => {
		expect(nextWait([[failed(429, 1_500_000)], [failed(429, 1_500_000)]])).toBe(
			1_500_000,
		);
		expect(
			nextWait([
				[failed(429, 1_500_000)],
				[failed(429, 1_500_000)],
				[failed(429, 1_500_000)],
			]),
		).toBeNull();
		expect(nextWait([[failed(429, 1_800_000)], [failed(429, 1_800_000)]])).toBe(
			1_800_000,
		);
		expect(
			nextWait([
				[failed(429, 1_800_000)],
				[failed(429, 1_800_000)],
				[failed(429, 1_800_000)],
			]),
		).toBeNull();
	});

	it("a 401 or a 403 is not retryable", () => {
		expect(nextWait([[failed(401)]])).toBeNull();
		expect(nextWait([[failed(403)]])).toBeNull();
	});

	it("gives no wait when the group's last result isn't a failure", () => {
		expect(nextWait([[failed(429), answered(2)]])).toBeNull();
		expect(nextWait([[{ id: 1, outcome: "out-of-time" }]])).toBeNull();
	});
});

describe("sortGroups waits out a busy Jev (decision 145)", () => {
	/** Records each wait the run asks for, in order. The sleep returns at once. */
	function recordingSleep() {
		const sleeps: [string, number][] = [];

		return {
			sleeps,
			sleep: async (name: string, ms: number) => {
				sleeps.push([name, ms]);
			},
		};
	}

	/** A Jev fetch: the calls numbered in `busy` answer with their response, every other call a Jev reply. */
	function jevBusyAt(busy: Record<number, () => Response>) {
		let call = 0;

		return vi.fn(async () => {
			call += 1;

			return busy[call]?.() ?? reply(0.9);
		});
	}

	const rateLimit = (retryAfter?: string) =>
		new Response("{}", {
			status: 429,
			headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
		});

	/** How many of these transactions Jev sorted. */
	const sortedByJev = async (ids: number[]) =>
		Number(
			(
				await db
					.prepare(
						"SELECT COUNT(*) AS n FROM transactions WHERE id IN (SELECT value FROM json_each(?)) AND category_source = 'jev'",
					)
					.bind(JSON.stringify(ids))
					.first<{ n: number }>()
			)?.n ?? 0,
		);

	/** How many of these transactions Jev failed on for good. */
	const failedForGood = async (ids: number[]) =>
		Number(
			(
				await db
					.prepare(
						"SELECT COUNT(*) AS n FROM transactions WHERE id IN (SELECT value FROM json_each(?)) AND jev_failed_at IS NOT NULL",
					)
					.bind(JSON.stringify(ids))
					.first<{ n: number }>()
			)?.n ?? 0,
		);

	const sortWith = (
		fake: ReturnType<typeof fakeSteps>,
		fetchImpl: Parameters<typeof sortGroups>[2],
		ids: number[],
		runId: string,
		sleep?: (name: string, ms: number) => Promise<void>,
	) => {
		const options: SortOptions = { rulesApplied: true, onlyIds: ids, runId };

		if (sleep) options.sleep = sleep;

		return sortGroups(withKey, fake.runStep, fetchImpl, options);
	};

	it("waits out a 429 and asks the row again: the 26th call answers 429, all 30 are sorted, one 30 s wait", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		const fake = fakeSteps();
		const fetchImpl = jevBusyAt({ 26: () => rateLimit("5") });
		const done = await sortWith(fake, fetchImpl, ids, "run-busy-1", sleep);
		expect(sleeps).toEqual([["wait-2", 30_000]]);
		// The row that got the 429 is read again, under the next group's step name.
		expect(fake.names()).toContain(`group-3-ask-${ids[4]}`);
		expect(done.asked).toBe(31);
		expect(fetchImpl).toHaveBeenCalledTimes(31);
		expect(await sortedByJev(ids)).toBe(30);
		expect(await failedForGood(ids)).toBe(0);
		// 30 answers and the one 429, each a call of the day.
		expect(await callsUsed()).toBe(31);
	});

	it("reports jevBusy when the run stops because nextWait says Jev stayed busy (#1113)", async () => {
		const ids = await addWaiting(3);
		const { sleeps, sleep } = recordingSleep();

		const done = await sortWith(
			fakeSteps(),
			vi.fn(async () => rateLimit("5")),
			ids,
			"run-busy-stays",
			sleep,
		);

		expect(sleeps.length).toBeGreaterThan(0);
		expect(done.jevBusy).toBe(true);
	});

	it("does not report jevBusy when the run ends for another reason", async () => {
		const ids = await addWaiting(3);
		const { sleep } = recordingSleep();

		const done = await sortWith(
			fakeSteps(),
			vi.fn(async () => reply(0.9)),
			ids,
			"run-not-busy",
			sleep,
		);

		expect(done.jevBusy).toBe(false);
	});

	it("honours a longer retry-after: a 429 with retry-after 90 waits 90 s", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		await sortWith(
			fakeSteps(),
			jevBusyAt({ 26: () => rateLimit("90") }),
			ids,
			"run-busy-90",
			sleep,
		);
		expect(sleeps).toEqual([["wait-2", 90_000]]);
	});

	it("waits after a group that answered some rows before its 429, then asks the rest", async () => {
		const ids = await addWaiting(3);
		const { sleeps, sleep } = recordingSleep();
		const fake = fakeSteps();
		const fetchImpl = jevBusyAt({ 2: () => rateLimit("5") });

		const done = await sortWith(
			fake,
			fetchImpl,
			ids,
			"run-busy-partial",
			sleep,
		);

		expect(sleeps).toEqual([["wait-1", 30_000]]);
		expect(fake.names()).toContain(`group-2-ask-${ids[1]}`);
		expect(fetchImpl).toHaveBeenCalledTimes(4);
		expect(done.asked).toBe(4);
		expect(await sortedByJev(ids)).toBe(3);
	});

	it("backs off 30 s, 1 min, 2 min, 4 min, 8 min, 16 min, then gives up: no row is failed and all wait", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		const fake = fakeSteps();
		const fetchImpl = vi.fn(async () => new Response("{}", { status: 503 }));
		await sortWith(fake, fetchImpl, ids, "run-busy-backoff", sleep);
		expect(sleeps).toEqual([
			["wait-1", 30_000],
			["wait-2", 60_000],
			["wait-3", 120_000],
			["wait-4", 240_000],
			["wait-5", 480_000],
			["wait-6", 960_000],
		]);
		expect(fetchImpl).toHaveBeenCalledTimes(7);
		expect(fake.names()).not.toContain("group-8-read");
		expect(await failedForGood(ids)).toBe(0);
		expect(await callsUsed()).toBe(7);
	});

	it("a retry-after over 30 minutes stops the run with no wait", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		const fake = fakeSteps();
		const fetchImpl = jevBusyAt({ 1: () => rateLimit("3600") });
		await sortWith(fake, fetchImpl, ids, "run-busy-long", sleep);
		expect(sleeps).toEqual([]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fake.names()).not.toContain("group-2-read");
	});

	it("a 401 still ends the run at once, with no wait", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		const fake = fakeSteps();
		const fetchImpl = vi.fn(async () => new Response("{}", { status: 401 }));
		await sortWith(fake, fetchImpl, ids, "run-busy-401", sleep);
		expect(sleeps).toEqual([]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fake.names()).not.toContain("group-2-read");
	});

	it("when the write stops the run (both Guess categories and Spot paychecks off), a 429 group waits for nothing", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();

		const fake = fakeSteps({
			beforeAttempt: async (name) => {
				if (name === "group-1-write")
					await saveAiSwitches(db, { categories: false, income: false });
			},
		});

		const fetchImpl = jevBusyAt({ 1: () => rateLimit("5") });
		await sortWith(fake, fetchImpl, ids, "run-busy-off-write", sleep);
		expect(sleeps).toEqual([]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fake.names()).not.toContain("group-2-read");
	});

	it("switches turned off during the wait end the run after the sleep, with no further call", async () => {
		const ids = await addWaiting(30);
		const sleeps: [string, number][] = [];

		const sleep = async (name: string, ms: number) => {
			sleeps.push([name, ms]);
			await saveAiSwitches(db, { categories: false, income: false });
		};

		const fake = fakeSteps();
		const fetchImpl = jevBusyAt({ 1: () => rateLimit("5") });
		await sortWith(fake, fetchImpl, ids, "run-busy-off-wait", sleep);
		expect(sleeps).toEqual([["wait-1", 30_000]]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		// The next group's read finds nothing to ask (the switches are off), so it reserves and asks nothing.
		expect(fake.names()).toContain("group-2-read");
		expect(fake.names()).not.toContain("group-2-reserve");
		expect(fake.names().some((name) => name.startsWith("group-2-ask-"))).toBe(
			false,
		);
	});

	it("without a sleeper a 429 stops the run as before (in-process)", async () => {
		const ids = await addWaiting(30);
		const fake = fakeSteps();
		const fetchImpl = jevBusyAt({ 2: () => rateLimit("5") });
		const done = await sortWith(fake, fetchImpl, ids, "run-busy-inproc");
		expect(done.asked).toBe(2);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(fake.names()).not.toContain("group-2-read");
	});

	it("a request that never got a response waits like a 429", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		let call = 0;

		const fetchImpl = vi.fn(async () => {
			call += 1;

			if (call === 1) throw new TypeError("network down");

			return reply(0.9);
		});

		await sortWith(fakeSteps(), fetchImpl, ids, "run-busy-none", sleep);
		expect(sleeps).toEqual([["wait-1", 30_000]]);
		expect(await sortedByJev(ids)).toBe(30);
	});

	it("two 429s in a row give two waits with distinct names, and every row is asked again until answered", async () => {
		const ids = await addWaiting(30);
		const { sleeps, sleep } = recordingSleep();
		const fake = fakeSteps();

		const fetchImpl = jevBusyAt({
			26: () => rateLimit("5"),
			27: () => rateLimit("5"),
		});

		await sortWith(fake, fetchImpl, ids, "run-busy-twice", sleep);
		expect(sleeps).toEqual([
			["wait-2", 30_000],
			["wait-3", 60_000],
		]);
		const names = fake.names();
		expect(new Set(names).size).toBe(names.length);
		expect(fetchImpl).toHaveBeenCalledTimes(32);
		expect(await sortedByJev(ids)).toBe(30);
	});

	it("a replayed run takes the same path: the same waits and step names, and no Jev call", async () => {
		const ids = await addWaiting(30);
		const fake = fakeSteps();
		const fetchImpl = jevBusyAt({ 26: () => rateLimit("5") });
		const first = recordingSleep();

		const done = await sortWith(
			fake,
			fetchImpl,
			ids,
			"run-busy-replay",
			first.sleep,
		);

		const before = fake.steps.length;
		const second = recordingSleep();

		const again = await sortWith(
			fake,
			fetchImpl,
			ids,
			"run-busy-replay",
			second.sleep,
		);

		expect(second.sleeps).toEqual(first.sleeps);
		expect(again).toEqual(done);
		expect(fetchImpl).toHaveBeenCalledTimes(31);
		const replayed = fake.steps.slice(before);
		expect(replayed.every((step) => step.cached)).toBe(true);
		expect(replayed.map((step) => step.name)).toEqual(
			fake.steps.slice(0, before).map((step) => step.name),
		);
	});
});
