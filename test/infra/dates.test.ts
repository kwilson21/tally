import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_TIME_ZONE,
	dateOfDayNumber,
	dayNumber,
	daysBefore,
	daysInMonth,
	householdToday,
	isRealDate,
	isRealMonth,
	monthName,
	monthsBefore,
	shortDay,
	shortMonthName,
	todayIn,
} from "../../src/dates";

describe("monthName", () => {
	it.each([
		["2026-09", "September"],
		["2027-01", "January"],
		["2026-12", "December"],
	])("%s is %s", (month, name) => expect(monthName(month)).toBe(name));
});

describe("todayIn", () => {
	it("is a YYYY-MM-DD string", () => {
		expect(todayIn("America/New_York")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it.each([
		// 23:30 Eastern (daylight time) on Oct 31 is already Nov 1 in UTC.
		["America/New_York", "2026-11-01T03:30:00Z", "2026-10-31"],
		["UTC", "2026-11-01T03:30:00Z", "2026-11-01"],
		// Daylight time ends Nov 1 at 2:00; after that Eastern is UTC-5.
		["America/New_York", "2026-11-02T04:59:00Z", "2026-11-01"],
		["America/New_York", "2026-11-02T05:00:00Z", "2026-11-02"],
		["Asia/Tokyo", "2026-10-31T15:00:00Z", "2026-11-01"],
		["America/Los_Angeles", "2027-01-01T07:59:00Z", "2026-12-31"],
		["America/New_York", "2028-02-29T04:59:00Z", "2028-02-28"],
	])("%s at %s is %s", (zone, instant, date) =>
		expect(todayIn(zone, new Date(instant))).toBe(date),
	);

	it("falls back to Eastern for a zone that doesn't exist", () => {
		const now = new Date("2026-11-01T03:30:00Z");
		expect(todayIn("Not/AZone", now)).toBe("2026-10-31");
		expect(todayIn("", now)).toBe("2026-10-31");
	});
});

describe("householdToday", () => {
	const NOW = new Date("2026-11-01T03:30:00Z");

	const setZone = (value: string) =>
		env.DB.prepare(
			"INSERT INTO household_settings (key, value) VALUES ('time_zone', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		)
			.bind(value)
			.run();

	afterEach(() => setZone(DEFAULT_TIME_ZONE));

	it("starts as Eastern", async () => {
		const row = await env.DB.prepare(
			"SELECT value FROM household_settings WHERE key = 'time_zone'",
		).first<{ value: string }>();

		expect(row?.value).toBe("America/New_York");
		expect(await householdToday(env.DB, NOW)).toBe("2026-10-31");
	});

	it("uses the stored time zone", async () => {
		await setZone("Asia/Tokyo");
		expect(await householdToday(env.DB, NOW)).toBe("2026-11-01");
		await setZone("America/Los_Angeles");
		expect(await householdToday(env.DB, NOW)).toBe("2026-10-31");
	});

	it("falls back to Eastern when the row is missing", async () => {
		await env.DB.prepare(
			"DELETE FROM household_settings WHERE key = 'time_zone'",
		).run();
		expect(await householdToday(env.DB, NOW)).toBe("2026-10-31");
	});

	it("falls back to Eastern when the stored zone is invalid", async () => {
		await setZone("Not/AZone");
		expect(await householdToday(env.DB, NOW)).toBe("2026-10-31");
	});

	// The real binding, with only prepare replaced: its statement throws `message` when read.
	const failing = (message: string) => {
		const fail = async () => {
			throw new Error(message);
		};
		interface FailingStatement {
			first: () => Promise<never>;
			all: () => Promise<never>;
			raw: () => Promise<never>;
			run: () => Promise<never>;
			bind: () => FailingStatement;
		}
		const statement = (): FailingStatement => ({
			first: fail,
			all: fail,
			raw: fail,
			run: fail,
			bind: statement,
		});

		return new Proxy(env.DB, {
			get: (_target, property) =>
				property === "prepare" ? statement : undefined,
		});
	};

	it("falls back to Eastern when the table doesn't exist yet", async () => {
		const unmigrated = failing(
			"D1_ERROR: no such table: household_settings: SQLITE_ERROR",
		);

		expect(await householdToday(unmigrated, NOW)).toBe("2026-10-31");
	});

	it("lets any other database error surface, rather than guessing a date", async () => {
		await expect(
			householdToday(failing("D1_ERROR: Network connection lost"), NOW),
		).rejects.toThrow("Network connection lost");
		await expect(
			householdToday(failing("D1 DB is overloaded"), NOW),
		).rejects.toThrow("overloaded");
	});

	it("reads the real clock when no time is given", async () => {
		expect(await householdToday(env.DB)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
});

describe("shortDay", () => {
	it.each([
		["2026-09-05", "2026-09-26", "Sep 5"],
		["2026-09-26", "2026-09-26", "Sep 26"],
		["2025-12-31", "2026-01-04", "Dec 31, 2025"],
	])("%s beside %s is %s", (date, beside, label) =>
		expect(shortDay(date, beside)).toBe(label),
	);
});

describe("daysBefore", () => {
	it.each([
		["2026-10-04", 5, "2026-09-29"],
		["2026-10-04", 30, "2026-09-04"],
		["2026-03-01", 1, "2026-02-28"],
		["2028-03-01", 1, "2028-02-29"],
		["2026-01-03", 5, "2025-12-29"],
	])("%s minus %i days is %s", (date, days, result) =>
		expect(daysBefore(date, days)).toBe(result),
	);
});

describe("monthsBefore", () => {
	it.each([
		["2026-10", 0, "2026-10"],
		["2026-10", 1, "2026-09"],
		["2026-10", 5, "2026-05"],
		["2026-01", 1, "2025-12"],
		["2026-03", 5, "2025-10"],
		["2026-01", 13, "2024-12"],
		["2026-12", -1, "2027-01"],
		["0100-01", 1, "0099-12"],
		["0100-01", -1, "0100-02"],
	])("%s minus %i months is %s", (month, n, expected) =>
		expect(monthsBefore(month, n)).toBe(expected),
	);
});

describe("daysInMonth", () => {
	it.each([
		["2026-01", 31],
		["2026-02", 28],
		["2028-02", 29],
		["2100-02", 28],
		["2026-04", 30],
		["2026-12", 31],
	])("%s has %i days", (month, days) => expect(daysInMonth(month)).toBe(days));
});

describe("shortMonthName", () => {
	it.each([
		["2026-05", "May"],
		["2026-09", "Sep"],
		["2027-01", "Jan"],
	])("%s is %s", (month, name) => expect(shortMonthName(month)).toBe(name));
});

describe("dayNumber and dateOfDayNumber", () => {
	it("count whole days from 1970-01-01", () => {
		expect(dayNumber("1970-01-01")).toBe(0);
		expect(dayNumber("1970-01-02")).toBe(1);
		expect(dayNumber("2026-09-22") - dayNumber("2026-09-01")).toBe(21);
		expect(dateOfDayNumber(dayNumber("2026-02-28") + 1)).toBe("2026-03-01");
	});

	it("keep a year below 100 as written, not as 19xx", () => {
		expect(dayNumber("0100-01-01") - dayNumber("0099-12-31")).toBe(1);
		expect(dateOfDayNumber(dayNumber("0099-12-31"))).toBe("0099-12-31");
	});
});

describe("isRealDate", () => {
	it.each([
		"2026-01-01",
		"2026-12-31",
		"2028-02-29",
		"2000-02-29",
		"2026-09-22",
	])("accepts the real date %s", (date) => expect(isRealDate(date)).toBe(true));

	it.each([
		"2026-02-29",
		"1900-02-29",
		"2026-04-31",
		"2026-13-01",
		"2026-00-10",
		"2026-01-00",
		"2026-01-32",
	])("refuses %s, which is not a real calendar date", (date) =>
		expect(isRealDate(date)).toBe(false),
	);

	it.each([
		"",
		"2026-1-01",
		"26-01-01",
		"2026-01-1",
		" 2026-01-01",
		"2026-01-01 ",
		"2026-01-01\n",
		"2026/01/01",
		"2026-01-01T00:00:00Z",
		"\uFF12026-01-01",
		"2026-01-0\uFF11",
	])("refuses %j, which is not YYYY-MM-DD", (date) =>
		expect(isRealDate(date)).toBe(false),
	);
});

describe("isRealMonth", () => {
	it.each(["2026-01", "2026-09", "2026-12"])(
		"accepts the real month %s",
		(month) => expect(isRealMonth(month)).toBe(true),
	);

	it.each(["2026-00", "2026-13", "2026-99"])(
		"refuses %s, which is not a month",
		(month) => expect(isRealMonth(month)).toBe(false),
	);

	it.each([
		"",
		"2026-1",
		"26-10",
		"2026-10-01",
		" 2026-10",
		"2026-10 ",
		"2026-10\n",
		"2026/10",
		"\uFF12026-10",
		"2026-1\uFF10",
	])("refuses %j, which is not YYYY-MM", (month) =>
		expect(isRealMonth(month)).toBe(false),
	);
});
