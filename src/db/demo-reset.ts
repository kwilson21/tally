import { and, eq, getTableName, ne, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import { DEFAULT_TIME_ZONE } from "../dates";
import type { buildSeed, SeedBalance } from "../demo/seed";
import { nameKey } from "../settings/category-form";
import {
	accounts,
	aiLog,
	balanceHistory,
	bankTextRules,
	billAmounts,
	billPayments,
	bills,
	budgetAmounts,
	cashDeleteHolds,
	categories,
	categoryArchivePeriods,
	categorySuggestions,
	documents,
	feedback,
	forgottenTexts,
	householdMembers,
	householdPeople,
	householdSettings,
	lookupAnswers,
	lookupCleared,
	lookupSecondClaims,
	maybeAnswers,
	maybeNames,
	merchantLookups,
	merchantLookupTexts,
	merchantNameFailures,
	merchantSuggestedNames,
	merchants,
	neverSuggestRules,
	plaidItems,
	plannedDeleteHolds,
	plannedExpenses,
	pushSubscriptions,
	savingsGoalAmounts,
	transactions,
} from "./schema";

// The tables the reset empties, child to parent (a table's rows go before the rows it references). The
// names come from the table objects, so a table is named once, where its schema is.
const TABLE_OBJECTS_CHILD_FIRST = [
	feedback,
	forgottenTexts,
	bankTextRules,
	aiLog,
	maybeAnswers,
	maybeNames,
	cashDeleteHolds,
	plannedDeleteHolds,
	billPayments,
	plannedExpenses,
	neverSuggestRules,
	billAmounts,
	documents,
	balanceHistory,
	lookupAnswers,
	lookupCleared,
	lookupSecondClaims,
	transactions,
	householdPeople,
	categorySuggestions,
	bills,
	budgetAmounts,
	categoryArchivePeriods,
	savingsGoalAmounts,
	merchantNameFailures,
	merchantSuggestedNames,
	merchantLookupTexts,
	merchantLookups,
	merchants,
	categories,
	accounts,
	plaidItems,
	pushSubscriptions,
	householdMembers,
] as const;

export const TABLES_CHILD_FIRST: string[] = TABLE_OBJECTS_CHILD_FIRST.map(
	(table) => getTableName(table),
);

export type DemoBillInsert = typeof bills.$inferInsert;

const BALANCES_PER_STATEMENT = 33; // 3 bound values each, under D1's limit of 100 per statement

type Orm = ReturnType<typeof drizzle>;

function balanceHistoryStatements(
	orm: Orm,
	balances: SeedBalance[],
): BatchItem<"sqlite">[] {
	const statements: BatchItem<"sqlite">[] = [];

	for (let i = 0; i < balances.length; i += BALANCES_PER_STATEMENT) {
		const chunk = balances.slice(i, i + BALANCES_PER_STATEMENT);
		statements.push(
			orm.insert(balanceHistory).values(
				chunk.map((b) => ({
					accountId: b.accountId,
					date: b.date,
					balanceCents: b.balanceCents,
				})),
			),
		);
	}

	return statements;
}

/**
 * One ai_log row per transaction that `filed` selects, of the given kind, dated by the transaction. A select lists
 * every column in table order, so the id and the created_at are written as their defaults.
 */
function tallyFromJev(orm: Orm, kind: "category" | "income", filed: SQL) {
	return orm.insert(aiLog).select(
		orm
			.select({
				id: sql`NULL`.as("id"),
				kind: sql`${kind}`.as("kind"),
				transactionId: transactions.id,
				merchantRawName: sql`NULL`.as("merchant_raw_name"),
				householdDay: transactions.date,
				createdAt: sql`(datetime('now'))`.as("created_at"),
			})
			.from(transactions)
			.where(filed),
	);
}

/** Writes the wiped & re-seeded demo database rows in a single Drizzle batch. */
export async function writeDemoReset(
	db: D1Database,
	input: {
		today: string;
		seed: ReturnType<typeof buildSeed>;
		bills: DemoBillInsert[];
		addedOn: string;
		netflixKey: string;
		rentKey: string;
		rentRawName: string;
		netflixMonthOffset: string;
		rentPayments: [string, string, number][];
		carRegMonth: string;
	},
): Promise<void> {
	const {
		today,
		seed,
		bills: billRows,
		addedOn,
		netflixKey,
		rentKey,
		rentRawName,
		netflixMonthOffset,
		rentPayments,
		carRegMonth,
	} = input;

	const orm = drizzle(db);
	const b = (v: boolean) => (v ? 1 : 0);

	await orm.batch([
		// The household's choices go back to the start (the AI switches are all on, and a missing
		// row means on), except how many calls Jev has had today: that is the day's, not a choice, so a
		// second run on the same household day can't spend the demo's cap over again (spec §8.6).
		orm
			.delete(householdSettings)
			.where(sql`${householdSettings.key} NOT GLOB ${"jev_calls_*"}`),
		...TABLE_OBJECTS_CHILD_FIRST.map((table) => orm.delete(table)),
		orm.insert(householdPeople).values({ id: 1, name: "Everyone" }),
		// The demo's time zone goes back to the default, like everything else a visitor can change.
		orm
			.insert(householdSettings)
			.values({ key: "time_zone", value: DEFAULT_TIME_ZONE }),
		...seed.categories.map((c) =>
			orm.insert(categories).values({
				id: c.id,
				name: c.name,
				nameKey: nameKey(c.name),
				icon: c.icon,
				color: c.color,
				sortOrder: c.sortOrder,
			}),
		),
		// An empty token: the demo has no Plaid credentials, so nothing ever tries to use it.
		...seed.banks.map((bank) =>
			orm.insert(plaidItems).values({
				id: bank.id,
				accessTokenEncrypted: sql`X''`,
				institutionName: bank.name,
				linkedBy: "demo",
				lastSyncedAt: sql`datetime('now')`,
				lastSyncAttemptAt: sql`datetime('now')`,
			}),
		),
		...seed.accounts.map((a) =>
			orm.insert(accounts).values({
				id: a.id,
				plaidItemId: a.bankId,
				name: a.name,
				mask: a.mask,
				type: a.type,
				subtype: a.subtype,
				isLiability: b(a.isLiability),
				balanceCents: a.balanceCents,
			}),
		),
		// The net-worth chart's six months, a few dozen rows per statement: D1 allows 100 bound values in one.
		...balanceHistoryStatements(orm, seed.balanceHistory),
		...seed.merchants.map((m) =>
			orm.insert(merchants).values({
				rawName: m.key,
				displayName: m.displayName,
				defaultCategoryId: m.defaultCategoryId,
				notABill: m.notABill ? 1 : 0,
				suggestionStatus:
					(m.suggestedNames?.length ?? 0) > 0 ? "pending" : "none",
			}),
		),
		// A seeded suggestion's names, one row per name (at most three), as a person would have them waiting.
		...seed.merchants.flatMap((m) =>
			(m.suggestedNames ?? []).slice(0, 3).map((name, position) =>
				orm.insert(merchantSuggestedNames).values({
					merchantKey: m.key,
					position,
					name,
				}),
			),
		),
		...seed.budgetAmounts.map((a) =>
			orm.insert(budgetAmounts).values({
				categoryId: a.categoryId,
				effectiveMonth: a.effectiveMonth,
				amountCents: a.amountCents,
			}),
		),
		...seed.transactions.map((t) =>
			orm.insert(transactions).values({
				id: t.id,
				accountId: t.accountId,
				date: t.date,
				amountCents: t.amountCents,
				rawName: t.rawName,
				merchantName: t.merchantName ?? null,
				categoryId: t.categoryId,
				categorySource: t.categorySource,
				categoryConfidence: t.categoryConfidence,
				// The seed's Jev-categorized rows are Jev's picks, so they carry a matching pick.
				jevCategoryId: t.categorySource === "jev" ? t.categoryId : null,
				flagTransfer: b(t.flagTransfer),
				flagReimbursement: b(t.flagReimbursement),
				flagIncome: b(t.flagIncome),
				excluded: b(t.excluded),
				isSplit: b(t.isSplit),
				parentId: t.parentId ?? null,
				refundOfId: t.refundOfId ?? null,
				incomeSource: t.flagIncome ? "jev" : null,
				creditReviewed: 1,
				creditReviewedBy: null,
				updatedBy: "demo",
			}),
		),
		// The seed's own Tally work (spec §8.6), read from the rows just inserted above: each transaction Jev
		// gave a category or marked as income, dated by the transaction, so the demo's tally shows the family's work.
		tallyFromJev(orm, "category", eq(transactions.categorySource, "jev")),
		tallyFromJev(orm, "income", eq(transactions.incomeSource, "jev")),
		...billRows.map((bill) => orm.insert(bills).values({ ...bill, addedOn })),
		// Each bill's first amount row (decision 101), as migration 0044 gives one: this month, so a bill has
		// no earlier price. Netflix's is from the seed's first month instead, so its earlier price is there
		// and its history appears once a visitor accepts the price offer.
		orm.insert(billAmounts).select(
			orm
				.select({
					billId: bills.id,
					effectiveMonth: sql`${today.slice(0, 7)}`.as("effective_month"),
					amountCents: bills.amountCents,
				})
				.from(bills)
				.where(ne(bills.merchantRawName, netflixKey)),
		),
		orm.insert(billAmounts).select(
			orm
				.select({
					billId: bills.id,
					effectiveMonth: sql`${netflixMonthOffset}`.as("effective_month"),
					amountCents: bills.amountCents,
				})
				.from(bills)
				.where(eq(bills.merchantRawName, netflixKey)),
		),
		// Rent's payments are linked by hand (#205, decision 101): two last month make it Paid, and this month's one
		// leaves it part paid. The late one dates this month's 1st but pays last month, so two payments share that date
		// and each is matched on its bank text, date and amount, which the seed's own transactions carry.
		...rentPayments.map(([period, date, cents]) =>
			orm.insert(billPayments).select(
				orm
					.select({
						id: sql`NULL`.as("id"),
						billId: bills.id,
						period: sql`${period}`.as("period"),
						transactionId: transactions.id,
						matchedBy: sql`'user'`.as("matched_by"),
						status: sql`'linked'`.as("status"),
						createdAt: sql`(datetime('now'))`.as("created_at"),
						undoToken: sql`NULL`.as("undo_token"),
					})
					.from(bills)
					.crossJoin(transactions)
					.where(
						and(
							eq(bills.merchantRawName, rentKey),
							eq(transactions.rawName, rentRawName),
							eq(transactions.date, date),
							eq(transactions.amountCents, cents),
						),
					),
			),
		),
		// Planned one-time expenses (#202): one set aside this month, and one from last month still unpaid, so Bills shows
		// its Band ("Car registration wasn't paid") and Safe to spend sets both aside.
		orm.insert(plannedExpenses).values({
			name: "Lawn service",
			amountCents: 9000,
			month: today.slice(0, 7),
			createdBy: "demo",
		}),
		orm.insert(plannedExpenses).values({
			name: "Car registration",
			amountCents: 18000,
			month: carRegMonth,
			createdBy: "demo",
		}),
	]);
}

/** Inserts the Pet Care category suggestion and its three charges for the category example option. */
export async function writeDemoCategoryExample(
	db: D1Database,
	petMonth: string,
): Promise<void> {
	const orm = drizzle(db);

	await orm.insert(merchants).values([
		{ rawName: "Chewy", displayName: "Chewy", notABill: 1 },
		{ rawName: "Petsmart", displayName: "Petsmart", notABill: 1 },
		{
			rawName: "Banfield Pet Hospital",
			displayName: "Banfield Pet Hospital",
			notABill: 1,
		},
	]);

	const petSuggestion = await orm
		.insert(categorySuggestions)
		.values({ name: "Pet Care", status: "pending" })
		.returning({ id: categorySuggestions.id })
		.get();

	// One statement per charge, in one batch: a transaction row binds more values than D1 allows for three rows in one statement.
	const petCharge = (
		raw: string,
		merchant: string,
		cents: number,
		day: number,
	) =>
		orm.insert(transactions).values({
			accountId: 1,
			date: `${petMonth}-${String(day).padStart(2, "0")}`,
			amountCents: cents,
			rawName: raw,
			merchantName: merchant,
			plaidCategory: "GENERAL_MERCHANDISE",
			categoryConfidence: 0.95,
			jevNoneFit: 1,
			categorySuggestionId: petSuggestion?.id ?? null,
			updatedBy: "demo",
		});

	await orm.batch([
		petCharge("CHEWY.COM", "Chewy", 6412, 8),
		petCharge("PETSMART 0412", "Petsmart", 2399, 14),
		petCharge("BANFIELD PET HOSPITAL", "Banfield Pet Hospital", 18900, 21),
	]);
}

/** Inserts the store lookup example rows for the storeLookups option. */
export async function writeDemoStoreLookups(
	db: D1Database,
	rows: {
		id: number;
		rawName: string;
		displayName: string;
		line: string;
		lookupText: string;
		date: string;
		cents: number;
		plaidCategory: string;
		confidence: number;
		categoryId: number;
	}[],
	stored: {
		merchantKey: string;
		lookupText: string;
		line: string;
	},
): Promise<void> {
	const orm = drizzle(db);

	const lineStatements: BatchItem<"sqlite">[] = rows.flatMap(
		(g): BatchItem<"sqlite">[] => [
			orm.insert(merchants).values({
				rawName: g.rawName,
				displayName: g.displayName,
				notABill: 1,
			}),
			orm.insert(merchantLookups).values({
				lookupText: g.lookupText,
				status: "found",
				line: g.line,
				attempts: 0,
			}),
			orm.insert(merchantLookupTexts).values({
				merchantKey: g.rawName,
				lookupText: g.lookupText,
				isPrivate: 0,
			}),
			orm.insert(transactions).values({
				id: g.id,
				accountId: 3,
				date: g.date,
				amountCents: g.cents,
				rawName: g.rawName,
				plaidCategory: g.plaidCategory,
				categoryConfidence: g.confidence,
				jevCategoryId: g.categoryId,
				updatedBy: "demo",
			}),
			orm.insert(lookupAnswers).values({
				transactionId: g.id,
				lookupText: g.lookupText,
				kept: 1,
				keptCategoryId: g.categoryId,
				keptConfidence: g.confidence,
			}),
		],
	);

	const writes: BatchItem<"sqlite">[] = [
		...lineStatements,
		orm.insert(merchantLookups).values({
			lookupText: stored.lookupText,
			status: "found",
			line: stored.line,
			attempts: 0,
		}),
		orm.insert(merchantLookupTexts).values({
			merchantKey: stored.merchantKey,
			lookupText: stored.lookupText,
			isPrivate: 0,
		}),
	];

	// SAFETY: the list holds the inserts above, every one a batch item, and it is never empty (the stored lookup adds two).
	await orm.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
}
