import { matchBillPayments } from "../bills/match";
import { daysBefore } from "../dates";
import {
	type DemoBillInsert,
	TABLES_CHILD_FIRST,
	writeDemoCategoryExample,
	writeDemoReset,
	writeDemoStoreLookups,
} from "../db/demo-reset";
import { lookupTextOf } from "../lookup/lookup-text";
import {
	buildSeed,
	monthOffset,
	NETFLIX,
	RENT_CATEGORY,
	RENT_CENTS,
	RENT_PAYEE,
	SEED_LINE_GUESSES,
	SEED_STORED_LOOKUP,
	SOCCER_DAY,
	seedMerchantKey,
} from "./seed";

// Electric and Internet are unpaid on purpose (they are what Safe to spend sets aside), so their
// merchants have no charges at all: a bill whose merchant has other charges nearby would be offered
// one as "Price changed?" (spec §8.5). Netflix is the demo's one deliberate offer.
const ELECTRIC_MERCHANT = "METRO ELECTRIC CO";
const INTERNET_MERCHANT = "RIVERSIDE FIBER INTERNET";

export { TABLES_CHILD_FIRST };

/**
 * The nightly reset runs only in the demo: DEMO is "true" and no Plaid credentials exist.
 * Production always has Plaid credentials and the demo never does (spec §4), so a
 * mistaken DEMO="true" in production still cannot wipe the family's data.
 */
export function canResetDemo(env: {
	DEMO?: string;
	PLAID_SECRET?: string;
	PLAID_CLIENT_ID?: string;
}): boolean {
	return env.DEMO === "true" && !env.PLAID_SECRET && !env.PLAID_CLIENT_ID;
}

/** Wipes the database and reloads the Rivera household. Only ever called when canResetDemo(env) is true. */
export async function resetDemo(
	db: D1Database,
	today: string,
	options: { categoryExample?: boolean; storeLookups?: boolean } = {},
): Promise<void> {
	const seed = buildSeed(today);
	const todayDay = Number(today.slice(8, 10));
	// The demo's bills count as added long before its history (decision 99, #337), so every seeded occurrence is
	// judged as it was before that rule. No screen shows the day a demo bill was added.
	const addedOn = "2000-01-01";

	if (todayDay < 4) {
		const waterPayment = seed.transactions.find(
			(transaction) =>
				transaction.rawName === "GOOGLE *YOUTUBE" &&
				transaction.date.startsWith(today.slice(0, 7)),
		);

		if (waterPayment) waterPayment.date = today;
	}

	await writeDemoReset(db, {
		today,
		seed,
		bills: demoBills(today, seed.transactions),
		addedOn,
		netflixKey: seedMerchantKey(NETFLIX.rawName),
		rentKey: seedMerchantKey(RENT_PAYEE),
		rentRawName: RENT_PAYEE,
		netflixMonthOffset: monthOffset(today, 5),
		rentPayments: rentPayments(today),
		carRegMonth: monthOffset(today, 1),
	});

	if (options.categoryExample) {
		const petMonthNumber = Number(today.slice(5, 7)) - 2;

		const petYearNumber =
			Number(today.slice(0, 4)) + Math.floor((petMonthNumber - 1) / 12);

		const petMonthNumberNormalized = ((petMonthNumber - 1 + 12) % 12) + 1;
		const petYear = String(petYearNumber).padStart(4, "0");
		const petMonth = `${petYear}-${String(petMonthNumberNormalized).padStart(2, "0")}`;

		await writeDemoCategoryExample(db, petMonth);
	}

	if (options.storeLookups) {
		// Two guesses made with the store lookup's line (#988), and one stored lookup with none. Each text is the key's own
		// lookup text, never typed; the confidences are one JS number, since the answer compares them for equality.
		const lookupMonth = monthOffset(today, 2);
		const storedKey = seedMerchantKey(SEED_STORED_LOOKUP.rawName);

		await writeDemoStoreLookups(
			db,
			SEED_LINE_GUESSES.map((g) => ({
				id: g.id,
				rawName: g.rawName,
				displayName: g.displayName,
				line: g.line,
				lookupText: lookupTextOf(g.rawName),
				date: `${lookupMonth}-${g.day}`,
				cents: g.cents,
				plaidCategory: g.plaidCategory,
				confidence: g.confidence,
				categoryId: g.categoryId,
			})),
			{
				merchantKey: storedKey,
				lookupText: lookupTextOf(storedKey),
				line: SEED_STORED_LOOKUP.line,
			},
		);
	}

	await matchBillPayments(db, today);
}

/** The three rent payments to link: the period each pays, the date it carries and its amount. */
function rentPayments(today: string): [string, string, number][] {
	return [
		[monthOffset(today, 1), `${monthOffset(today, 1)}-01`, 70000],
		[monthOffset(today, 1), `${today.slice(0, 7)}-01`, 50000],
		[today.slice(0, 7), `${today.slice(0, 7)}-01`, 60000],
	];
}

function demoBills(
	today: string,
	transactions: { date: string; rawName: string; amountCents: number }[],
): DemoBillInsert[] {
	const day = Number(today.slice(8, 10));
	// The soccer payment the yearly bill is linked to, so its amount matches (src/demo/seed.ts).
	const soccerDay = SOCCER_DAY;

	const paidSoccer = {
		cents:
			transactions.find(
				(t) =>
					t.rawName === "YOUTH SOCCER LEAGUE" &&
					t.date ===
						`${monthOffset(today, 3)}-${String(soccerDay).padStart(2, "0")}`,
			)?.amountCents ?? 9000,
	};

	const paymentDay = (rawName: string) =>
		Number(
			transactions
				.filter((transaction) => transaction.rawName === rawName)
				.sort((a, b) => b.date.localeCompare(a.date))[0]
				?.date.slice(8) ?? day,
		);

	const threeDaysBeforePayment = (rawName: string) => {
		const payment = transactions
			.slice()
			.reverse()
			.find((transaction) => transaction.rawName === rawName)?.date;

		const due = new Date(`${payment ?? today}T00:00:00Z`);
		due.setUTCDate(due.getUTCDate() - 3);

		return due.getUTCDate();
	};

	// The day before Netflix's charge, wherever the seed put it (the previous month's last day, on the 1st).
	const netflixDue = daysBefore(
		transactions.find((t) => t.rawName === NETFLIX.rawName)?.date ?? today,
		1,
	);

	const plusThree = new Date(`${today}T00:00:00Z`);
	plusThree.setUTCDate(plusThree.getUTCDate() + 3);
	const dueSoon = plusThree.getUTCDate();

	return [
		{
			id: 1,
			name: "Streaming",
			amountCents: 299,
			dueDay: paymentDay("APPLE.COM/BILL"),
			frequency: "monthly",
			anchorMonth: null,
			categoryId: 5,
			merchantRawName: seedMerchantKey("APPLE.COM/BILL"),
			active: 1,
		},
		{
			id: 2,
			name: "Water",
			amountCents: 1399,
			dueDay: threeDaysBeforePayment("GOOGLE *YOUTUBE"),
			frequency: "monthly",
			anchorMonth: null,
			categoryId: 5,
			merchantRawName: seedMerchantKey("GOOGLE *YOUTUBE"),
			active: 1,
		},
		{
			id: 3,
			name: "Electric",
			amountCents: 14200,
			dueDay: day === 1 ? 28 : day - 1,
			frequency: "monthly",
			anchorMonth: null,
			categoryId: 5,
			merchantRawName: ELECTRIC_MERCHANT,
			active: 1,
		},
		// Due the day before its $17.99 charge, which is 16% over $15.49: overdue, with the charge on offer.
		{
			id: 4,
			name: "Netflix",
			amountCents: NETFLIX.billCents,
			dueDay: Number(netflixDue.slice(8)),
			frequency: "monthly",
			anchorMonth: null,
			categoryId: 5,
			merchantRawName: seedMerchantKey(NETFLIX.rawName),
			active: 1,
		},
		{
			id: 5,
			name: "Internet",
			amountCents: 6500,
			dueDay: dueSoon,
			frequency: "monthly",
			anchorMonth: null,
			categoryId: 5,
			merchantRawName: INTERNET_MERCHANT,
			active: 1,
		},
		// Yearly, paid three months ago, so its next one is upcoming (decision 62).
		{
			id: 6,
			name: "Soccer league",
			amountCents: paidSoccer.cents,
			dueDay: soccerDay,
			frequency: "yearly",
			anchorMonth: Number(monthOffset(today, 3).slice(5)),
			categoryId: 4,
			merchantRawName: seedMerchantKey("YOUTH SOCCER LEAGUE"),
			active: 1,
		},
		{
			id: 7,
			name: "Old phone plan",
			amountCents: 4500,
			dueDay: 15,
			frequency: "monthly",
			anchorMonth: null,
			categoryId: 5,
			merchantRawName: seedMerchantKey("GOOGLE *YOUTUBE"),
			active: 0,
		},
		{
			id: 8,
			name: "Daycare",
			amountCents: 24000,
			dueDay: 5,
			frequency: "weekly",
			anchorMonth: null,
			categoryId: 6,
			merchantRawName: seedMerchantKey("LITTLE SPROUTS DAYCARE"),
			active: 1,
		},
		{
			id: 9,
			name: "Rent",
			amountCents: RENT_CENTS,
			dueDay: 1,
			frequency: "monthly",
			anchorMonth: null,
			categoryId: RENT_CATEGORY,
			merchantRawName: seedMerchantKey(RENT_PAYEE),
			active: 1,
		},
	];
}
