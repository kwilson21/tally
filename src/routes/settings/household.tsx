import { type Context, Hono } from "hono";
import { actor } from "../../actor";
import {
	type AiSwitches,
	readAiSwitches,
	switchNamed,
} from "../../db/ai-switches";
import {
	addPersonStatements,
	addressFacts,
	aiSwitchesFacts,
	aiSwitchesStatements,
	bankSignInEmailsStatements,
	decideSetting,
	noFacts,
	personFacts,
	personNameTaken,
	removeAddressStatements,
	removePersonStatements,
	renamePersonStatements,
	timeZoneStatements,
} from "../../db/settings-saves";
import { suggestionQueue } from "../../db/suggestions-queue";
import { readAtEdge } from "../../edge";
import {
	PersonName,
	rowIdOrZero,
	SignInAddress,
	textOf,
} from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { reconnectRecipients } from "../../reconnect/reminders";
import {
	addPerson,
	removePerson,
	removeSignInAddress,
	renamePerson,
	saveAiSwitches as saveAiSwitchesRule,
	saveBankSignInEmails as saveBankSignInEmailsRule,
	saveTimeZone as saveTimeZoneRule,
} from "../../rules/settings";
import { parseTimeZone, zoneLabel } from "../../settings/time-zones";
import {
	AI_FEATURES,
	type App,
	DRAWN_ON,
	done,
	drawnOnOf,
	FLIPPED,
	LOOKUP_GREYED,
	renderPage,
	SORT_GREYED,
} from "./pages";

export const householdRoutes = new Hono<App>();

householdRoutes.post("/settings/ai", async (c) => {
	const form = await c.req.formData();

	// SAFETY: the keys are AI_FEATURES' own keys, so the record holds exactly the switches a Partial<AiSwitches> names.
	const next = Object.fromEntries(
		AI_FEATURES.map((f) => [f.key, form.get(f.key) === "on"]),
	) as Partial<AiSwitches>;

	if (form.get(SORT_GREYED) === "1") delete next.sortOnArrival;

	// A greyed lookup switch posts nothing, so the save leaves it as it was saved (#988).
	if (form.get(LOOKUP_GREYED) === "1") delete next.lookupStores;
	const waitingBefore = (await suggestionQueue(c.env.DB)).length;
	const before = await readAiSwitches(c.env.DB);

	const drawn = String(
		form.get(DRAWN_ON) ?? drawnOnOf({ ...before, lookupStores: false }),
	).split(" ");

	const posted = AI_FEATURES.find((f) => f.key === form.get(FLIPPED))?.key;

	await decideSetting(
		c.env.DB,
		saveAiSwitchesRule,
		{
			posted: next,
			drawnOn: drawn.flatMap((name) => switchNamed(name) ?? []),
			flipped: posted,
		},
		aiSwitchesFacts,
		aiSwitchesStatements,
	);
	const now = await readAiSwitches(c.env.DB);

	const flipped =
		posted ??
		AI_FEATURES.find(
			(f) => f.key in next && next[f.key] !== drawn.includes(f.key),
		)?.key;

	const waitingAfter = (await suggestionQueue(c.env.DB, now)).length;

	const states = AI_FEATURES.flatMap((f) =>
		f.key !== "lookupStores" || before.lookupStores !== now.lookupStores
			? [`${f.spoken} ${now[f.key] ? "on" : "off"}`]
			: [],
	).join(", ");

	const spoken = states.charAt(0).toUpperCase() + states.slice(1);

	const band =
		waitingAfter === waitingBefore
			? ""
			: waitingAfter === 0
				? " Nothing to check."
				: ` ${waitingAfter} ${waitingAfter === 1 ? "suggestion" : "suggestions"} to check.`;

	return done(
		c,
		"Saved AI suggestions",
		`Saved AI suggestions. ${spoken}.${band}`,
		{ page: "ai", aiFocus: flipped },
	);
});

householdRoutes.post("/settings/bank-sign-in-emails", async (c) => {
	const form = await c.req.formData();

	if (form.has("remove"))
		return removeBankSignInEmail(c, textOf(form.get("remove")));
	const on = form.get("enabled") === "on";
	await decideSetting(
		c.env.DB,
		saveBankSignInEmailsRule,
		{ on },
		noFacts,
		bankSignInEmailsStatements,
	);

	return done(
		c,
		"Saved bank sign-in emails",
		`Bank sign-in emails ${on ? "On" : "Off"}.`,
		{
			page: "household",
			focus: "bank-sign-in-email-switch",
			bankSignInEmailsOpen: true,
		},
	);
});

async function removeBankSignInEmail(c: Context<App>, posted: string) {
	const read = readAtEdge(SignInAddress, posted);

	if (!read.ok) return bankSignInEmailError(c, read.say, 400);
	const email = read.value;

	const removeResult = await decideSetting(
		c.env.DB,
		removeSignInAddress,
		{ email, now: Date.now() },
		(db) => addressFacts(db, email),
		removeAddressStatements,
	);

	if (!removeResult.ok)
		return bankSignInEmailError(c, removeResult.error.say, 404);

	const remaining = (await reconnectRecipients(c.env.DB)).results.map(
		({ email: address }) => address,
	);

	const before = remaining.filter((address) => address < email).length;
	const focusEmail = remaining[before] ?? remaining[before - 1];

	return done(
		c,
		"Removed address",
		"Removed this sign-in address from bank sign-in emails.",
		{
			page: "household",
			focus: focusEmail
				? "bank-sign-in-email-remove"
				: "bank-sign-in-email-summary",
			bankSignInEmailsOpen: true,
			bankSignInEmailFocusEmail: focusEmail,
		},
	);
}

function bankSignInEmailError(
	c: Context<App>,
	message: string,
	status: 400 | 404,
) {
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message, type: "error" }, announce: message }),
	);

	return renderPage(c, "household", {
		bankSignInEmailError: message,
		status,
		bankSignInEmailsOpen: true,
		focus: "bank-sign-in-email-summary",
	});
}

householdRoutes.post("/settings/people", async (c) => {
	const form = await c.req.formData();

	const action = form.has("remove")
		? "remove"
		: String(form.get("action") ?? "");

	const nameValue = textOf(form.get("name"));
	const id = rowIdOrZero(textOf(form.get("person_id")));

	if (action === "remove") {
		if (id <= 1) return c.text("Not found", 404);

		const removeResult = await decideSetting(
			c.env.DB,
			removePerson,
			{ id, who: actor(c) },
			(db) => personFacts(db, id),
			removePersonStatements,
		);

		if (!removeResult.ok) return c.notFound();

		const removed = {
			name:
				removeResult.value.decided.kind === "write"
					? removeResult.value.decided.save.name
					: "",
			count: removeResult.value.saved?.[1]?.meta.changes ?? 0,
		};
		const person = { name: removed.name };
		const { count } = removed;

		return done(
			c,
			`Removed ${person.name}`,
			`Removed ${person.name}. ${count} ${count === 1 ? "purchase" : "purchases"} for ${person.name} now say no one.`,
			{ page: "people", peopleAddOpen: true, peopleFocus: true },
		);
	}

	const typed = readAtEdge(PersonName, nameValue);

	if (!typed.ok)
		return renderPage(c, "people", {
			peopleOpen: action === "rename" ? id : undefined,
			peopleErrorPersonId: action === "rename" ? id : undefined,
			peopleAddOpen: action !== "rename",
			peopleError: typed.say,
			peopleValue: nameValue,
			status: 422,
		});
	const name = typed.value;

	if (action === "add") {
		const addResult = await decideSetting(
			c.env.DB,
			addPerson,
			{ name },
			noFacts,
			addPersonStatements,
			personNameTaken,
		);

		if (!addResult.ok)
			return renderPage(c, "people", {
				peopleAddOpen: true,
				peopleError: addResult.error.say,
				peopleValue: nameValue,
				status: 422,
			});
		const { saved } = addResult.value;
		const added = Number(saved?.[0]?.meta.last_row_id);

		return done(c, `Added ${name}`, `Added ${name} to your household.`, {
			page: "people",
			peopleAddOpen: true,
			peopleFocus: true,
			saved: { kind: "person", id: added },
		});
	}

	if (action === "rename" && id > 1) {
		const renameResult = await decideSetting(
			c.env.DB,
			renamePerson,
			{ id, name },
			(db) => personFacts(db, id),
			renamePersonStatements,
			personNameTaken,
		);

		if (!renameResult.ok) {
			if (renameResult.error._tag === "PersonGone") return c.notFound();

			return renderPage(c, "people", {
				peopleOpen: id,
				peopleErrorPersonId: id,
				peopleError: renameResult.error.say,
				peopleValue: nameValue,
				status: 422,
			});
		}

		return done(c, `Renamed to ${name}`, `Renamed this person to ${name}.`, {
			page: "people",
			peopleOpen: id,
			peopleFocus: true,
			saved: { kind: "person", id },
		});
	}

	return c.text("Choose add, rename or remove.", 400);
});

householdRoutes.post("/settings/time-zone", async (c) => {
	const parsed = parseTimeZone(await c.req.formData());

	if (!parsed.ok)
		return renderPage(c, "household", { zoneError: parsed.error, status: 422 });
	await decideSetting(
		c.env.DB,
		saveTimeZoneRule,
		{ zone: parsed.zone },
		noFacts,
		timeZoneStatements,
	);

	return done(
		c,
		"Saved time zone",
		`Saved time zone. Months and bills now follow ${zoneLabel(parsed.zone)} time.`,
		{
			focus: "zone",
			page: "household",
			timeZone: parsed.zone,
			saved: { kind: "zone" },
		},
	);
});
