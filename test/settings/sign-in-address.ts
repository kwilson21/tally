// Removes a sign-in address the way the settings screen does: through its rule and its save (the live path), with the
// time passed in. Tests use this instead of writing the member's rows by hand.
import {
	addressFacts,
	decideSetting,
	removeAddressStatements,
} from "../../src/db/settings-saves";
import { removeSignInAddress } from "../../src/rules/settings";

/**
 * Marks the address removed at `nowMs` and drops its devices' push subscriptions, in one batch. False when the address is
 * not one of the household's; nothing is written then.
 */
export const removeAddressOn = async (
	db: D1Database,
	email: string,
	nowMs: number,
) => {
	const result = await decideSetting(
		db,
		removeSignInAddress,
		{ email, now: nowMs },
		(d) => addressFacts(d, email),
		removeAddressStatements,
	);
	if (!result.ok) {
		if (result.error._tag === "AddressNotFound") return false;
		throw result.error;
	}
	return true;
};
