// How the push rule (src/rules/push.ts) reads its facts and saves what it decides (decisions 190 and 206). The rule decides in
// TypeScript; the database only checks that what the rule read has not changed since, and raises an error when it has,
// so a device is never stored for a person removed a moment earlier, and the cap is never worked out on stale rows.
import { and, eq, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { DeviceFacts, DeviceRequest, DeviceWrite } from "../rules/push";
import type { Decided } from "../rules/terms";
import { decideAndSave, guardedSave } from "./guarded-save";
import { leftEmpty } from "./refused";
import { pushSubscriptions } from "./schema";

/** Whether the person (?1) is a member now, as SQL: 1 or 0. */
const IS_MEMBER =
	"(SELECT COUNT(*) FROM household_members WHERE email = ?1 AND removed_at IS NULL)";

/**
 * Everything the rule reads as one text, as SQL (?1 the person, ?2 the endpoint): whether they are a member, the
 * endpoint's row and its owner, and each of the person's devices with its time. The owner is in hex, so no address can
 * look like the marks between the parts.
 */
const VERSION = `(SELECT ${IS_MEMBER} || '/'
	|| COALESCE((SELECT id || ':' || hex(member_email) FROM push_subscriptions WHERE endpoint = ?2), '') || '/'
	|| COALESCE((SELECT group_concat(id || ':' || created_at, '|')
		FROM (SELECT id, created_at FROM push_subscriptions WHERE member_email = ?1 ORDER BY id)), ''))`;

/** What the push rule reads about a person and an endpoint, with its version, in one batch (one transaction). */
export async function deviceFacts(
	db: D1Database,
	member: string,
	endpoint: string,
): Promise<DeviceFacts> {
	const orm = drizzle(db);

	const isMemberExpr = sql<number>`(SELECT COUNT(*) FROM household_members WHERE email = ${member} AND removed_at IS NULL)`;

	const versionExpr = sql<string>`(SELECT ${isMemberExpr} || '/'
		|| COALESCE((SELECT id || ':' || hex(member_email) FROM push_subscriptions WHERE endpoint = ${endpoint}), '') || '/'
		|| COALESCE((SELECT group_concat(id || ':' || created_at, '|')
			FROM (SELECT id, created_at FROM push_subscriptions WHERE member_email = ${member} ORDER BY id)), ''))`;

	const [state, device, others] = await orm.batch([
		orm
			.select({
				isMember: isMemberExpr,
				version: versionExpr,
			})
			.from(sql`(SELECT 1)`),
		orm
			.select({
				id: pushSubscriptions.id,
				owner: pushSubscriptions.memberEmail,
			})
			.from(pushSubscriptions)
			.where(eq(pushSubscriptions.endpoint, endpoint)),
		orm
			.select({
				id: pushSubscriptions.id,
				createdAt: pushSubscriptions.createdAt,
			})
			.from(pushSubscriptions)
			.where(
				and(
					eq(pushSubscriptions.memberEmail, member),
					ne(pushSubscriptions.endpoint, endpoint),
				),
			),
	]);

	return {
		isMember: state[0]?.isMember === 1,
		device: device[0] ?? null,
		others,
		version: state[0]?.version ?? "",
	};
}

/**
 * The save, one batch. First the guard: it adds nothing while the stored rows are still the ones the rule read, and
 * tries to add a device for nobody when they are not. member_email is NOT NULL, so that fails the statement and the
 * whole batch with an error devicesChangedSinceRead knows (SQLite's RAISE works only inside a trigger). Then the device
 * is stored for the person as their newest, and the devices the rule named are dropped.
 */
export const deviceSaveStatements = (db: D1Database, save: DeviceWrite) => [
	db
		.prepare(
			`INSERT INTO push_subscriptions (member_email, endpoint, p256dh, auth) SELECT NULL, ?2, '', '' WHERE ${VERSION} IS NOT ?3`,
		)
		.bind(save.member, save.endpoint, save.expectedVersion),
	db
		.prepare(
			`INSERT INTO push_subscriptions (member_email, endpoint, p256dh, auth, created_at) VALUES (?1, ?2, ?3, ?4, datetime(?5))
			ON CONFLICT(endpoint) DO UPDATE SET member_email = excluded.member_email, p256dh = excluded.p256dh,
				auth = excluded.auth, created_at = excluded.created_at`,
		)
		.bind(save.member, save.endpoint, save.p256dh, save.auth, save.now),
	db
		.prepare(
			"DELETE FROM push_subscriptions WHERE member_email = ?1 AND id IN (SELECT value FROM json_each(?2))",
		)
		.bind(save.member, JSON.stringify(save.drop)),
];

/** Whether a save failed because what the rule read had changed, and not for any other reason. Only the guard can try to store a device for nobody. */
export const devicesChangedSinceRead = leftEmpty(
	"push_subscriptions",
	"member_email",
);

/**
 * Reads the facts, asks the rule and saves what it decides in one batch, asking again on fresh facts when the guard
 * raises (decideAndSave).
 */
export const decideDevice = <E>(
	db: D1Database,
	deviceRule: {
		decide: (
			request: DeviceRequest,
			facts: DeviceFacts,
		) => Decided<DeviceWrite, E> | Promise<Decided<DeviceWrite, E>>;
	},
	request: DeviceRequest,
) =>
	decideAndSave({
		facts: () => deviceFacts(db, request.member, request.endpoint),
		decide: (facts) => deviceRule.decide(request, facts),
		save: (write) =>
			guardedSave(
				() => db.batch(deviceSaveStatements(db, write)),
				devicesChangedSinceRead,
			),
		gaveUp: "The person's devices kept changing while one was being saved.",
	});

export type PushDevice = {
	id: number;
	email: string;
	endpoint: string;
	p256dh: string;
	auth: string;
};

/**
 * Every device with an active household member, at most `maxPerPerson` newest per person.
 * Stays raw: uses ROW_NUMBER() OVER (PARTITION BY ...) window function.
 */
export async function readPushDevices(
	db: D1Database,
	maxPerPerson: number,
): Promise<PushDevice[]> {
	const { results } = await db
		.prepare(
			`SELECT id, email, endpoint, p256dh, auth FROM (
				SELECT s.id, s.member_email AS email, s.endpoint, s.p256dh, s.auth,
					ROW_NUMBER() OVER (PARTITION BY s.member_email ORDER BY s.created_at DESC, s.id DESC) AS newest
				FROM push_subscriptions s JOIN household_members m ON m.email = s.member_email
			) WHERE newest <= ? ORDER BY email, id`,
		)
		.bind(maxPerPerson)
		.all<PushDevice>();

	return results;
}

/** Deletes a push subscription that returned 404/410, guarded by both id and endpoint, using Drizzle ORM. */
export async function deleteGonePushDevice(
	db: D1Database,
	id: number,
	endpoint: string,
): Promise<void> {
	await drizzle(db)
		.delete(pushSubscriptions)
		.where(
			and(
				eq(pushSubscriptions.id, id),
				eq(pushSubscriptions.endpoint, endpoint),
			),
		)
		.run();
}
