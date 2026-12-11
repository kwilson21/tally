import { describe, expect, it } from "vitest";
import { AI_SWITCHES_ALL_ON, saveAiSwitches } from "../../src/db/ai-switches";
import { merchantsToAsk } from "../../src/db/merchant-names";
import {
	dontUseStatements,
	dropLineStatements,
} from "../../src/db/store-lookups";
import { claimNext, type LookupEnv } from "../../src/lookup/run";
import { suggestMerchantNames } from "../../src/suggest-names-pending";
import { fakeAi as aiFake } from "../helpers/doubles";
import {
	assertMerchantInvariants,
	type MerchantSeed,
	seedMerchant,
} from "../helpers/merchants";
import { asksAgain, expectCleared } from "./lookup-line-fixture";
import {
	addRow,
	dayCount,
	db,
	eligibleStore,
	fakeAi,
	fakeSearch,
	gateEnv,
	LINE,
	lookupRow,
	lookupRunSetup,
	makePrivate,
	runInstance,
	setDayCount,
	storeName,
	textOf,
	violations,
} from "./lookup-run-setup";

// The line drop (#1040, rule 7, spec §7 "The states"): a found store that becomes private loses its line, and its open
// line-backed guesses are cleared in the same batch. dropLineStatements is the statement set the privacy skip and
// "Don't use this" share. These tests run the real claim (claimNext) through the lookup's own harness.

/** A merchant row as the withdraw leaves it: its status, whether Workers AI was asked, its display name and its names. */
async function merchantRow(key: string) {
	const row = await db
		.prepare(
			"SELECT suggestion_status AS status, names_asked AS namesAsked, display_name AS displayName FROM merchants WHERE raw_name = ?",
		)
		.bind(key)
		.first<{
			status: string;
			namesAsked: number;
			displayName: string | null;
		}>();

	const { results } = await db
		.prepare(
			"SELECT name FROM merchant_suggested_names WHERE merchant_key = ? ORDER BY position",
		)
		.bind(key)
		.all<{ name: string }>();

	return {
		status: row?.status,
		namesAsked: row?.namesAsked === 1,
		displayName: row?.displayName ?? null,
		names: results.map((r) => r.name),
	};
}

/** The first unarchived category: the one a line-backed guess names as its Eating Out (the lookup-run harness's food). */
async function foodId(): Promise<number> {
	const row = await db
		.prepare("SELECT id FROM categories WHERE archived = 0 ORDER BY id LIMIT 1")
		.first<{ id: number }>();

	return Number(row?.id);
}

/**
 * A row under `name` that holds a line-backed guess (a Maybe at `confidence`), and its lookup answer under the store's text.
 * "stale" copies a lower confidence than the row holds, so the guess does not match its copies (the row keeps its kept).
 */
async function standingRow(
	name: string,
	{
		confidence = 0.9,
		line = "k1",
	}: { confidence?: number; line?: "k1" | "stale" } = {},
): Promise<number> {
	const food = await foodId();

	const id = await addRow({
		raw_name: name,
		merchant_name: name,
		jev_category_id: food,
		jev_mixed: 0.6,
		category_confidence: confidence,
	});

	const copy =
		line === "stale" ? Math.round((confidence - 0.05) * 100) / 100 : confidence;

	await db
		.prepare(
			"INSERT INTO lookup_answers (transaction_id, lookup_text, kept, kept_category_id, kept_confidence) VALUES (?, ?, 1, ?, ?)",
		)
		.bind(id, textOf(name), food, copy)
		.run();

	return id;
}

/** The lookup answer of a row, as stored, or null. */
async function answerOf(id: number) {
	return db
		.prepare(
			"SELECT transaction_id, lookup_text, kept, kept_category_id, kept_confidence FROM lookup_answers WHERE transaction_id = ?",
		)
		.bind(id)
		.first<{
			transaction_id: number;
			lookup_text: string;
			kept: number;
			kept_category_id: number | null;
			kept_confidence: number | null;
		}>();
}

/** A row as stored, for "left untouched" checks. */
async function txOf(id: number) {
	return db
		.prepare("SELECT * FROM transactions WHERE id = ?")
		.bind(id)
		.first<Record<string, string | number | null>>();
}

describe("dropLineStatements", () => {
	lookupRunSetup();

	// 11. Texts T and O are dropped; X is not. The statements, the chunks and the counts are as the brief states them.
	it("11. dropLineStatements: T's standing row is cleared; T's stale and person-filed rows keep their rows, kept 0; O's standing row is cleared; X is unchanged; 1001 texts give 12 statements, four per chunk; duplicates collapse; [] gives []", async () => {
		const food = await foodId();
		// The person-filed row comes first: its own write fires the trigger, which must not see the line rows below.

		const t3 = await addRow({
			raw_name: storeName(0),
			merchant_name: storeName(0),
			category_id: food,
			category_source: "user",
		});

		await db
			.prepare(
				"INSERT INTO lookup_answers (transaction_id, lookup_text, kept, kept_category_id, kept_confidence) VALUES (?, ?, 1, ?, 0.9)",
			)
			.bind(t3, textOf(storeName(0)), food)
			.run();
		const t1 = await standingRow(storeName(0));
		const t2 = await standingRow(storeName(0), { line: "stale" });
		const o1 = await standingRow(storeName(1));
		const x1 = await standingRow(storeName(2));
		const t2Before = await txOf(t2);
		const x1Before = await txOf(x1);

		const statements = dropLineStatements(db, [
			textOf(storeName(0)),
			textOf(storeName(1)),
		]);

		const results = await db.batch(statements);

		expect(statements).toHaveLength(4);
		await expectCleared(t1);
		expect((await answerOf(t2))?.kept).toBe(0);
		expect(await txOf(t2)).toEqual(t2Before);
		expect((await answerOf(t3))?.kept).toBe(0);
		expect((await txOf(t3))?.category_id).toBe(food);
		await expectCleared(o1);
		expect((await answerOf(x1))?.kept).toBe(1);
		expect(await txOf(x1)).toEqual(x1Before);

		// The kept statement reports the rows that had kept 1 (t1, t2, t3 and o1).
		expect(results[1]?.meta.changes).toBe(4);

		expect(
			dropLineStatements(
				db,
				Array.from({ length: 1001 }, (_, i) => `text ${i}`),
			),
		).toHaveLength(12);
		expect(
			dropLineStatements(db, [textOf(storeName(0)), textOf(storeName(0))]),
		).toHaveLength(4);
		// 501 copies of one text are one text: without the dedupe, 501 entries make two chunks, eight statements.
		expect(
			dropLineStatements(
				db,
				Array.from({ length: 501 }, () => textOf(storeName(0))),
			),
		).toHaveLength(4);
		expect(dropLineStatements(db, [])).toEqual([]);
	});
	// 15. Truth table 3: what the line drop does to a key's merchant row (the withdraw and the sweep), D1 to D6.
	it.each([
		{
			name: "D1: pending, a Workers AI name that is not its key is withdrawn",
			merchant: { status: "pending", names: ["Zed Cafe"] },
			after: {
				status: "none",
				namesAsked: false,
				displayName: null,
				names: [],
			},
		},
		{
			name: "D2: pending, its one name is its key (Plaid's) and stays",
			merchant: { status: "pending", names: ["ZED CAFE"] },
			after: {
				status: "pending",
				namesAsked: false,
				displayName: null,
				names: ["ZED CAFE"],
			},
		},
		{
			name: "D3: accepted stays",
			merchant: { status: "accepted", names: ["Zed Cafe"] },
			after: {
				status: "accepted",
				namesAsked: false,
				displayName: null,
				names: ["Zed Cafe"],
			},
		},
		{
			name: "D3: rejected stays",
			merchant: { status: "rejected", names: ["Zed Cafe"] },
			after: {
				status: "rejected",
				namesAsked: false,
				displayName: null,
				names: ["Zed Cafe"],
			},
		},
		{
			name: "D4: a display name set stays",
			merchant: { status: "pending", names: ["Zed Cafe"], displayName: "Zed" },
			after: {
				status: "pending",
				namesAsked: false,
				displayName: "Zed",
				names: ["Zed Cafe"],
			},
		},
		{
			name: "D5: asked with nothing usable stays",
			merchant: { status: "none", names: [], namesAsked: true },
			after: { status: "none", namesAsked: true, displayName: null, names: [] },
		},
		{
			name: "D6: a row on a key of another text stays",
			merchant: { status: "pending", names: ["Zed Cafe"] },
			otherText: true,
			after: {
				status: "pending",
				namesAsked: false,
				displayName: null,
				names: ["Zed Cafe"],
			},
		},
	])("15. removalClearsName, $name", async ({ merchant, otherText, after }) => {
		// SAFETY: the row's fields are the seed's own (status, names, namesAsked, displayName); only the key is added here.
		await seedMerchant(db, { ...merchant, key: "ZED CAFE" } as MerchantSeed);
		await db
			.prepare(
				"INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private) VALUES (?, ?, 0)",
			)
			.bind("ZED CAFE", otherText ? "other text" : "zed cafe")
			.run();

		await db.batch(dropLineStatements(db, ["zed cafe"]));

		expect(await merchantRow("ZED CAFE")).toEqual(after);
		await assertMerchantInvariants(db);
	});
});

describe("rule 7 and #1040, through the run", () => {
	lookupRunSetup();

	// 12. A found store that becomes private through a flag loses its line in the run's privacy skip, and its open guesses too.
	it("12. a found store flagged private: its line is dropped, its standing row is cleared with kept 0 and asked again, its stale row keeps its row with kept 0, another store is unchanged, and no fetch is made (mutation: the drop not appended)", async () => {
		await eligibleStore(storeName(0));
		await eligibleStore(storeName(1));

		await runInstance({
			search: fakeSearch([textOf(storeName(0)), textOf(storeName(1))]),
			ai: fakeAi([textOf(storeName(0)), textOf(storeName(1))]).ai,
			runId: "run-1",
		});

		const s1 = await standingRow(storeName(0));
		const s2 = await standingRow(storeName(0), { line: "stale" });
		await addRow({ raw_name: storeName(0), flag_transfer: 1 });
		const other = await standingRow(storeName(1));
		const otherBefore = await txOf(other);
		const s2Before = await txOf(s2);

		const search = fakeSearch([]);

		await runInstance({ search, ai: fakeAi([]).ai, runId: "run-2" });

		expect(search.queries).toEqual([]);
		expect(await lookupRow(textOf(storeName(0)))).toMatchObject({
			status: "skipped",
			line: null,
		});
		await expectCleared(s1);
		expect(await asksAgain(s1)).toBe(true);
		expect(await txOf(s2)).toEqual(s2Before);
		expect((await answerOf(s2))?.kept).toBe(0);
		expect(await txOf(other)).toEqual(otherBefore);
		expect((await answerOf(other))?.kept).toBe(1);
		expect(violations).toEqual([]);
	});
});

describe("the claim's result index, with the drops in the batch", () => {
	lookupRunSetup();

	// 13. The claim is read at the right index when the privacy skip drops a store with no answers (claimIndex a).
	it("13. claimIndex (a): a found private store with no answers is skipped, and the claim for an eligible store still lands (mutation: the index computed before the drops reads the kept statement and returns null)", async () => {
		await eligibleStore(storeName(0));
		await runInstance({
			search: fakeSearch([textOf(storeName(0))]),
			ai: fakeAi([textOf(storeName(0))]).ai,
			runId: "run-1",
		});
		await makePrivate(storeName(0));

		await eligibleStore(storeName(1));

		// Run 1's search for P took one of the day's counts, so the claim for E is counted on top of it.
		const countBefore = await dayCount();
		const ai = fakeAi([]);

		// SAFETY: gateEnv gives the database, the gate's cap and the AI binding, the only keys a claim reads.
		const claim = await claimNext(gateEnv(ai.ai) as LookupEnv, {
			token: "claim-13",
			bySync: false,
		});

		expect(claim?.text).toBe(textOf(storeName(1)));
		expect(await dayCount()).toBe(countBefore + 1);
	});

	// 14. The claim is read at the right index when the privacy skip drops a store with a standing row (claimIndex b).
	it("14. claimIndex (b): a found private store with a standing row is skipped, its row cleared with kept 0, and no claim lands at the day's cap (mutation: the index computed before the drops reads the kept statement and returns the eligible claim)", async () => {
		await eligibleStore(storeName(0));
		await runInstance({
			search: fakeSearch([textOf(storeName(0))]),
			ai: fakeAi([textOf(storeName(0))]).ai,
			runId: "run-1",
		});
		await makePrivate(storeName(0));

		const s = await standingRow(storeName(0));

		await eligibleStore(storeName(1));
		await setDayCount(300);

		const ai = fakeAi([]);

		// SAFETY: gateEnv gives the database, the gate's cap and the AI binding, the only keys a claim reads.
		const claim = await claimNext(gateEnv(ai.ai) as LookupEnv, {
			token: "claim-14",
			bySync: false,
		});

		expect(claim).toBeNull();
		expect(await lookupRow(textOf(storeName(0)))).toMatchObject({
			status: "skipped",
		});
		await expectCleared(s);
		expect((await answerOf(s))?.kept).toBe(0);
	});
});

describe("the privacy drop runs whatever the switches say", () => {
	lookupRunSetup();

	// A found store that turns private loses its line and its open guesses even while the lookup's search is off: the privacy
	// part runs whenever the lookup step does, and only the claim waits for the switches.
	it.each([
		["the lookup switch off", { lookupStores: false }, false],
		["Guess categories off", { categories: false }, false],
		["Spot paychecks off", { income: false }, false],
		[
			"a sync instance with Sort right away off",
			{ sortOnArrival: false },
			true,
		],
	] as const)(
		"%s: a found private store is skipped and its line dropped, with no claim and no count",
		async (_label, off, bySync) => {
			await eligibleStore(storeName(0));
			await runInstance({
				search: fakeSearch([textOf(storeName(0))]),
				ai: fakeAi([textOf(storeName(0))]).ai,
				runId: "run-1",
			});

			const s = await standingRow(storeName(0));
			await makePrivate(storeName(0));
			await eligibleStore(storeName(1));
			await saveAiSwitches(db, { ...AI_SWITCHES_ALL_ON, ...off });

			const countBefore = await dayCount();
			const ai = fakeAi([]);

			// SAFETY: gateEnv gives the database, the gate's cap and the AI binding, the only keys a claim reads.
			const claim = await claimNext(gateEnv(ai.ai) as LookupEnv, {
				token: "claim-off",
				bySync,
			});

			expect(claim).toBeNull();
			expect(await lookupRow(textOf(storeName(0)))).toMatchObject({
				status: "skipped",
				line: null,
			});
			await expectCleared(s);
			expect((await answerOf(s))?.kept).toBe(0);
			expect(await lookupRow(textOf(storeName(1)))).toBeNull();
			expect(await dayCount()).toBe(countBefore);
			expect(ai.stores).toEqual([]);
		},
	);
});

describe("a found store flagged private, through the claim", () => {
	lookupRunSetup();

	// 16. The claim's privacy skip drops the line and withdraws the unchosen Workers AI name in the same batch (BUG_KEEP_NAME);
	// the name run then asks the store again, with no line.
	it("16. a found store flagged private loses its unchosen Workers AI name in the claim's batch, and is asked again with no line", async () => {
		const name = storeName(0);

		// The demo's own charges would be asked about too: this test asks about its one store only.
		await db.batch([
			db.prepare("DELETE FROM bill_payments"),
			db.prepare("DELETE FROM transactions"),
			db.prepare("DELETE FROM merchant_suggested_names"),
			db.prepare("DELETE FROM merchants"),
		]);
		await addRow({ raw_name: name });
		await db
			.prepare(
				"INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private) VALUES (?, ?, 0)",
			)
			.bind(name, textOf(name))
			.run();
		await db
			.prepare(
				"INSERT INTO merchant_lookups (lookup_text, status, line) VALUES (?, 'found', ?)",
			)
			.bind(textOf(name), LINE)
			.run();
		await seedMerchant(db, {
			key: name,
			status: "pending",
			names: ["Tidy Name"],
		});
		await makePrivate(name);

		const requests: string[] = [];

		const ai = aiFake(
			async (_model: string, input: { messages: { content: string }[] }) => {
				requests.push(input.messages[1]?.content ?? "");

				return { response: "Tidy Name" };
			},
		);

		await claimNext(gateEnv(ai), { token: "run-1", bySync: false });

		const row = await db
			.prepare(
				"SELECT suggestion_status AS status, names_asked AS namesAsked FROM merchants WHERE raw_name = ?",
			)
			.bind(name)
			.first<{ status: string; namesAsked: number }>();

		expect(row).toEqual({ status: "none", namesAsked: 0 });
		expect(
			(
				await db
					.prepare(
						"SELECT COUNT(*) AS n FROM merchant_suggested_names WHERE merchant_key = ?",
					)
					.bind(name)
					.first<{ n: number }>()
			)?.n,
		).toBe(0);

		await suggestMerchantNames(gateEnv(ai));

		expect(requests).toEqual([`Bank text: ${name}`]);
	});
});

// #1188: sync copies a waiting bank text's guessed names onto the Plaid-named key its charges carry. That key's own lookup
// text can differ from the bank text's, so a drop of the bank text's line must reach the key through its charges.
// T is the bank text (lookup text L, line found) and PLAID the Plaid-named key with its own lookup text. Each test's
// charges say which key they carry. The drop runs through "Don't use this" or through the privacy skip.
const PLAID = "Alder Coffee Co";
const GUESS = "Alder Cafe Tidy";
const T = storeName(0);
const L = textOf(T);

async function seedPlaidCase(): Promise<void> {
	await db.batch([
		db.prepare("DELETE FROM bill_payments"),
		db.prepare("DELETE FROM transactions"),
		db.prepare("DELETE FROM merchant_suggested_names"),
		db.prepare("DELETE FROM merchants"),
	]);
	await db
		.prepare(
			"INSERT INTO merchant_lookups (lookup_text, status, line) VALUES (?, 'found', ?)",
		)
		.bind(L, LINE)
		.run();
	await db
		.prepare(
			"INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private) VALUES (?, ?, 0)",
		)
		.bind(T, L)
		.run();
	await db
		.prepare(
			"INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private) VALUES (?, ?, 0)",
		)
		.bind(PLAID, textOf(PLAID))
		.run();
	// An unnamed charge keeps T a bank text that charges still read (and keeps L pickable for the privacy skip).
	await addRow({ raw_name: T });
	await addRow({ raw_name: T, merchant_name: PLAID });
	await seedMerchant(db, { key: T, status: "pending", names: [GUESS] });
	await seedMerchant(db, { key: PLAID, status: "pending", names: [GUESS] });
}

/** Drops L as "Don't use this" does (dontUseStatements). */
async function dropByDontUse(): Promise<void> {
	await db.batch(dontUseStatements(db, L));
}

/** Drops L as the privacy skip does: T is flagged private, and a claim skips the found store. */
async function dropByPrivacySkip(): Promise<void> {
	await makePrivate(T);

	// SAFETY: gateEnv gives the database, the gate's cap and the AI binding, the only keys a claim reads.
	await claimNext(gateEnv(fakeAi([]).ai) as LookupEnv, {
		token: "claim-1188",
		bySync: false,
	});
}

describe("a line drop reaches a guess copied to a Plaid-named key (#1188)", () => {
	lookupRunSetup();

	// 1. The issue's case: the Plaid-named key's copied guess is withdrawn with the bank text's, through either drop.
	it.each([
		["Don't use this", dropByDontUse],
		["the privacy skip", dropByPrivacySkip],
	] as const)(
		"1. %s: the Plaid-named key and its bank text are both 'none' with no names and not asked (mutation: the old withdraw, which reaches only keys whose own lookup text is dropped)",
		async (_how, drop) => {
			await seedPlaidCase();
			await drop();

			const none = {
				status: "none",
				namesAsked: false,
				displayName: null,
				names: [],
			};

			expect(await merchantRow(PLAID)).toEqual(none);
			expect(await merchantRow(T)).toEqual(none);
			await assertMerchantInvariants(db);
		},
	);

	// 2. A display name a person chose stays.
	it("2. a Plaid-named key with a display name a person chose keeps its names and status (mutation: the withdraw without its display_name guard)", async () => {
		await seedPlaidCase();
		await seedMerchant(db, {
			key: PLAID,
			status: "pending",
			names: [GUESS],
			displayName: "Alder Coffee",
		});

		await db.batch(dontUseStatements(db, L));

		expect(await merchantRow(PLAID)).toEqual({
			status: "pending",
			namesAsked: false,
			displayName: "Alder Coffee",
			names: [GUESS],
		});
		await assertMerchantInvariants(db);
	});

	// 3. A decided key keeps its status and its names.
	it("3. a Plaid-named key whose suggestion is accepted keeps its status and names (mutation: the withdraw without its status guard)", async () => {
		await seedPlaidCase();
		await seedMerchant(db, { key: PLAID, status: "accepted", names: [GUESS] });

		await db.batch(dontUseStatements(db, L));

		expect(await merchantRow(PLAID)).toEqual({
			status: "accepted",
			namesAsked: false,
			displayName: null,
			names: [GUESS],
		});
		await assertMerchantInvariants(db);
	});

	// 4. A key none of whose charges has a bank text of L is out of reach: its names stay.
	it("4. a key with no charge under a bank text of L keeps its names (mutation: the widened set taken from every key's merchant row, not from the charges of L's bank texts)", async () => {
		await seedPlaidCase();
		const OTHER = "Birch Market Co";
		await db
			.prepare(
				"INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private) VALUES (?, ?, 0)",
			)
			.bind(OTHER, textOf(OTHER))
			.run();
		await addRow({ raw_name: "Birch Bank Text", merchant_name: OTHER });
		await seedMerchant(db, { key: OTHER, status: "pending", names: [GUESS] });

		await db.batch(dontUseStatements(db, L));

		expect(await merchantRow(OTHER)).toEqual({
			status: "pending",
			namesAsked: false,
			displayName: null,
			names: [GUESS],
		});
		await assertMerchantInvariants(db);
	});

	// 7. A pending key whose only name is its own key (Plaid's name) stays.
	it("7. a Plaid-named key whose only name is its own key stays pending with that name (mutation: the withdraw without its 'a name that is not its key' condition)", async () => {
		await seedPlaidCase();
		await seedMerchant(db, { key: PLAID, status: "pending", names: [PLAID] });

		await db.batch(dontUseStatements(db, L));

		expect(await merchantRow(PLAID)).toEqual({
			status: "pending",
			namesAsked: false,
			displayName: null,
			names: [PLAID],
		});
		await assertMerchantInvariants(db);
	});

	// 8. The accepted over-reach: the key also has a charge under a text that is not dropped, and its guess came from that one.
	it("8. a key with charges under the dropped text and under another text, whose guess came from the other, is withdrawn (pins the accepted over-reach in the brief)", async () => {
		await seedPlaidCase();
		const OTHER_TEXT = storeName(1);
		await db
			.prepare(
				"INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private) VALUES (?, ?, 0)",
			)
			.bind(OTHER_TEXT, textOf(OTHER_TEXT))
			.run();
		await addRow({ raw_name: OTHER_TEXT, merchant_name: PLAID });

		await db.batch(dontUseStatements(db, L));

		expect(await merchantRow(PLAID)).toEqual({
			status: "none",
			namesAsked: false,
			displayName: null,
			names: [],
		});
		await assertMerchantInvariants(db);
	});

	// 9. The key is also a bank text of an unnamed charge: it is withdrawn, and the name run asks for it again.
	it("9. a key that is also a bank text of an unnamed charge is withdrawn, and merchantsToAsk lists it again", async () => {
		await seedPlaidCase();
		await addRow({ raw_name: PLAID });

		await db.batch(dontUseStatements(db, L));

		expect(await merchantRow(PLAID)).toEqual({
			status: "none",
			namesAsked: false,
			displayName: null,
			names: [],
		});
		expect(await merchantsToAsk(db, 1000)).toContain(PLAID);
		await assertMerchantInvariants(db);
	});

	// 10. Many charges and a split part under T: the key is withdrawn once, with no error.
	it("10. a key with many charges and a split part under the dropped text is withdrawn once, with no error", async () => {
		await seedPlaidCase();

		for (let i = 0; i < 5; i += 1) {
			await addRow({ raw_name: T, merchant_name: PLAID });
		}

		const parent = await addRow({
			raw_name: "Alder Market",
			merchant_name: PLAID,
		});

		await addRow({ raw_name: T, merchant_name: PLAID, parent_id: parent });

		await expect(db.batch(dontUseStatements(db, L))).resolves.toBeDefined();

		expect(await merchantRow(PLAID)).toEqual({
			status: "none",
			namesAsked: false,
			displayName: null,
			names: [],
		});
		await assertMerchantInvariants(db);
	});
});
