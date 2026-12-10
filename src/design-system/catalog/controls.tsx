import { formatCents } from "../../money";
import type { NetWorthView } from "../../net-worth";
import { closingToast, FINISHED_ANNOUNCEMENT } from "../../resort-toast";
import { nameForm, parseCategory } from "../../settings/category-form";
import { AccountRow } from "../../views/accounts/account-row";
import { AccountsTop } from "../../views/accounts/accounts-top";
import { AppleCardGroup } from "../../views/accounts/apple-card-group";
import { AppleCardRemove } from "../../views/accounts/apple-card-remove";
import { AppleCardSheet } from "../../views/accounts/apple-card-sheet";
import { BankGroup } from "../../views/accounts/bank-group";
import { BankSignInEmails } from "../../views/accounts/bank-sign-in-emails";
import { LinkBankButton, LinkBankError } from "../../views/accounts/link-bank";
import { AddCategoryRow, CategoryRow } from "../../views/home/category-row";
import { NetWorthChart } from "../../views/home/net-worth-chart";
import { ErrorPage } from "../../views/layout/error-page";
import { FeedbackButton } from "../../views/layout/feedback-button";
import { FeedbackForm } from "../../views/layout/feedback-form";
import { Icon } from "../../views/layout/icons";
import { ViewLinks } from "../../views/layout/view-links";
import { AiTally } from "../../views/settings/ai-tally";
import { CategoryIcon } from "../../views/settings/category";
import { HouseholdPeople } from "../../views/settings/household-people";
import { LearnedPage } from "../../views/settings/learned-page";
import { MerchantRules } from "../../views/settings/merchant-rules";
import {
	SettingsContents,
	SubpageHead,
	settingsPlaces,
} from "../../views/settings/settings-pages";
import { TimeZoneRow } from "../../views/settings/time-zone-row";
import { RecheckLine } from "../../views/suggestions/recheck-line";
import { CashForm } from "../../views/transactions/cash-form";
import { MerchantRuleTick } from "../../views/transactions/merchant-rule-tick";
import { MixedTripLine } from "../../views/transactions/mixed-trip-line";
import {
	NameChoices,
	OWN_VALUE,
	pickValue,
	STORE_VALUE,
} from "../../views/transactions/name-choices";
import {
	NEW_CATEGORY_GROUP,
	NewCategoryChip,
	NewCategoryName,
} from "../../views/transactions/new-category-choice";
import { SplitForm } from "../../views/transactions/split-form";
import { sheetAttrs } from "../../views/ui/bottom-sheet";
import { Button } from "../../views/ui/button";
import { Chip } from "../../views/ui/chip";
import { DetailRow } from "../../views/ui/detail-row";
import { FileField } from "../../views/ui/file-field";
import { FilterSelect } from "../../views/ui/filter-select";
import { MoneyInput } from "../../views/ui/money-input";
import { SelectField } from "../../views/ui/select-field";
import { Switch } from "../../views/ui/switch";
import { TextInput } from "../../views/ui/text-input";
import {
	BANKS,
	CHECKING,
	CREDIT_CARD,
	MONEY_STATES,
	NET_WORTH_CENTS,
	NET_WORTH_VIEWS,
} from "../mock";
import {
	PhoneFrame,
	Specimen,
	State,
	UseSpec,
	type UseSpecText,
} from "../specimen";

import { Group, Picture, whole } from "./foundation";

const FILE_FIELD_SPEC: UseSpecText = {
	purpose:
		"Let a person choose the file to upload, with its label, hint and error read in that order. Apple Card's CSV now; receipts' file input shares it later (§8.9).",
	affordance:
		"A labeled file input: the browser's own file button, 44px tall, with the chosen file's name beside it. The hint sits under it.",
	states:
		"Empty: the label and the hint. With an error: the server's words under the field in role=alert, in over, and the field shakes once. No file chosen is a server error, not a browser one.",
	feedback:
		"The error comes back with the form's answer and the focus moves to the field. The field is not required, so no browser bubble replaces the words.",
	input:
		"Touch: the file button opens the phone's Files. Keyboard: Tab reaches it; Enter or Space opens the picker. Screen reader: the label, then the hint, then the error, which is announced once.",
	motion:
		"The error shakes once, as TextInput's does (150 ms). Reduced motion keeps it still.",
	edges:
		"The server never checks the file's type or its name, since iPhone Files may send another type. The file is read and thrown away. A file over 1 MB is refused with its own words, after the request's size is checked.",
	words:
		"Label: “Apple Card file (CSV)”. Hint: “On card.apple.com or in Wallet: Export Transactions, pick the dates, then CSV.” Errors: “Choose the CSV file Apple exported.”, “This file is over 1 MB. An Apple Card CSV is far smaller, so check it's the right file.”, and “This isn't an Apple Card CSV. In Wallet or on card.apple.com, choose Export Transactions and pick CSV.”",
};

// AppleCardSheet's use spec (P141 B, spec §8.10): the sheet Accounts opens for Apple Card's file and balance.
const APPLE_CARD_SHEET_SPEC: UseSpecText = {
	purpose:
		"Upload the file Apple exports, and optionally the balance in Wallet, from Accounts. In the demo it adds the sample file instead.",
	affordance:
		"A sheet over Accounts, titled Apple Card with the card icon: the file field, the balance field, then Cancel and Upload. On a phone it rises from the bottom; on a desktop it is a panel on the right.",
	states:
		"Empty, before the first upload. Each refusal keeps the sheet open with its error under its field: the file's words under the file field, the balance's under the balance. Both wrong: both show and focus goes to the file. Uploading: the submit reads “Uploading…”. The demo: no fields, and the submit reads “Add the sample”.",
	feedback:
		"Success: Accounts redraws with the sheet closed, the address is /accounts, focus goes to Upload a file, and a toast and the announcer say what was added. A refusal redraws the sheet with its error and no toast, so the alert is announced once. Cancel closes the sheet, and with JavaScript it says “Apple Card upload cancelled.”",
	input:
		"Touch: every field and button is 44px tall. Keyboard: Tab goes through the fields and buttons, and Escape closes the sheet (sheet.js). Screen reader: the title, then the intro, then each field with its hint and its error.",
	motion:
		"The sheet rises and its backdrop fades in over 200 ms; reduced motion shows it in place. The busy ring turns while the upload is sent.",
	edges:
		"A request with no Content-Length, or one over 1,100,000 bytes, is refused before its body is read. A file over 1 MB is refused after it is read. A typed credit keeps its minus. Nothing is saved on any refusal. Each refusal keeps the typed balance, but not the file, which the browser can't refill.",
	words:
		"Title “Apple Card”. Intro: “Upload the file Apple exports. Tally adds the ones it doesn't have yet.” Balance: “Balance in Wallet”, with the hint “Optional. Left blank, Oct 12's balance stays. For a credit, type a minus first.” or, before one counts, “Optional. For a credit, type a minus first.” Demo: “In the demo, Tally uses a sample file.” and “Add the sample”.",
};

// AppleCardRemove's use spec (spec §8.10): Remove Apple Card's page, drawn as Disconnect's is.
const APPLE_CARD_REMOVE_SPEC: UseSpecText = {
	purpose:
		"Take Apple Card out of net worth from Accounts' Manage. Its rows stay unless the box is ticked, so past months still add up.",
	affordance:
		"A page with its heading, one sentence on how many transactions stay, a chip that also deletes them, then Remove beside a text Cancel.",
	states:
		"Keeping the rows is the default, with the box unticked. Ticked, the card's transactions, balances and account go for good. A card already removed in another tab says so and changes nothing. A failure draws the page again with its words in role=alert and the box as it was.",
	feedback:
		"Remove goes back to Accounts with a toast: “Removed Apple Card.” or “Removed Apple Card and deleted its transactions.” Cancel goes back to Accounts and changes nothing.",
	input:
		"Touch: the chip and both buttons are 44px tall. Keyboard: Tab goes through the chip, Remove and Cancel, and Space ticks the chip. Screen reader: the heading, then the sentence, then the chip with its hint read as its description.",
	motion:
		"None of its own: the page changes at once, and the toast arrives as any toast does.",
	edges:
		"Without JavaScript Remove posts and is redirected to Accounts. The demo has no Remove: its page is not found, and its group has no Manage. A card removed in another tab says it's already removed.",
	words:
		"Heading: “Remove Apple Card?”. Body: “Tally leaves it out of net worth. Its 12 transactions stay, so past months still add up, unless you tick the box below.” Chip: “Also delete its transactions”, with “This deletes them for good.” under it. Buttons: “Remove” and “Cancel”. Failure: “Couldn't remove Apple Card. Try again.”",
};

const APPLE_CARD_CLOSE_ATTRS = {
	"hx-get": "/accounts?focus=apple-card",
	"hx-target": "#accounts-summary",
	"hx-select": "#accounts-summary",
	"hx-swap": "outerHTML",
	"hx-push-url": "/accounts",
};

const SWITCH_SPEC: UseSpecText = {
	purpose:
		"Let a person turn one thing on or off and see which, in words. It's the control for the AI suggestions in Settings, where the household chooses what Tally may suggest.",
	affordance:
		"A track with a knob, and “On” or “Off” written beside it, so the state never rests on color or position alone. The whole row is the target, 44px tall, with the pointer hand. Off is a pale track with the knob on the left; on is an ink track with the knob on the right.",
	states:
		"Off: pale track, ink knob left, the word Off. On: ink track, paper knob right, the word On. Hover: no change (touch has none). Focus: the focus-visible ring around the row, for the keyboard. Pressed: it turns at once, with no separate pressed look. Disabled (greyed out, P86 A): the label and the word go muted, the track keeps a rule-coloured edge with a muted knob, the checkbox is disabled so it posts nothing, the row isn't a pointer target, and a muted line under it says what it needs, so the greying never rests on color alone; it still shows its saved On or Off, and the form's Save leaves that setting as it was. Loading, done and error: not applicable. A switch changes nothing until its form's Save, which has its own busy and error states.",
	feedback:
		"The track, knob and word change the moment it is tapped. Nothing is saved until Save is pressed. Then the toast says what was saved, the announcer reads every switch's state, and focus returns to Save. Without JavaScript Save posts the form and the page comes back at the group.",
	input:
		"Touch: the whole 44px row. Keyboard: Tab to it, Space turns it. Screen reader: “Income, switch, on”, then its muted line. The On and Off words and the track are hidden from it, because it already says its state.",
	motion:
		"The knob slides in 150 ms, ease-out, and the track and knob swap tones as it goes; the word changes from On to Off (or back) at the same moment. The classes are switch-track and switch-knob in app.css, on the confirmation token. Reduced motion shows the end state at once, with nothing moving.",
	edges:
		"A long name or line wraps beside the switch and never under it; the word and the track keep their width. With no muted line it is the name alone. No JavaScript: it's a plain checkbox that posts “on” when on and nothing when off, so the server reads a field left out as off, and the form always carries the whole group. At 320px the row still fits the name, word and track side by side.",
	words:
		"The label is the person's word for the feature (“Categories and exclusions”, “Income”), never the name of the AI behind it. The state is exactly “On” or “Off”, never “Enabled” or “Disabled”. Save's words: Save · Saving… · Toast: Saved AI suggestions · Announced: Saved AI suggestions. Categories and exclusions on, income off.",
};

// The Name row's use spec (decision 64, P29 A, decision 80, P87 B, decision 101): every line answered before the owner signs it off.
const NAME_CHOICES_SPEC: UseSpecText = {
	purpose:
		"Let a person decide what a transaction's name is: one of the suggested names, the store's own name, or a name they type. Nothing is renamed until they choose one and save.",
	affordance:
		"One ticked list, one choice per line: each suggested name, with Tally's guess and a Why? under it (or “From your bank” in muted words for the name the bank sent); the store's own name, with “The bank says” and the bank's text under it; and “Type your own”, which opens a field called “Your own name”. Each line is a real radio, 44px tall. Nothing is ticked at rest, so saving the panel for another reason never renames anything. Ticking a name shows the Rename list (its own spec).",
	states:
		"Resting: nothing ticked, the field empty. Ticked: the radio shows an ink fill and a check, and a screen reader hears it checked, so the choice is never color alone. A typed name counts only while “Type your own” is ticked. Focus: the focus-visible ring on the radio or the field. Error: a message in role=alert. A choice error (“Pick a name, keep the bank's, or type your own.”, “Pick one of the names shown.”) sits under the list, so it shows whatever is ticked; an error about the typed name (“Type a name here, or pick one above.”, “Keep the name under 80 characters.”) sits under the field, which shows only while “Type your own” is ticked. The name group is described by the message; what was ticked and typed stays. Disabled and loading: not applicable; the form's Save shows its busy state.",
	feedback:
		"Saving swaps the panel back with a toast that says what was done (“Renamed 9 transactions to Blue Bottle Coffee”, “Saved Dog bed.”), and the announcer repeats it. Without JavaScript Save posts and redirects.",
	input:
		"Touch: every line and the field are 44px tall. Keyboard: Tab to the group, the arrow keys move between the choices, Tab on to the field. Screen reader: “Blue Bottle Coffee, radio button, not checked”, then “Tally's guess”; the store's own line reads its name, then “The bank says …”; “Type your own, radio button”; then “Your own name, edit”.",
	motion: "None added. Reduced motion changes nothing.",
	edges:
		"A very long name wraps inside its line and is never cut off. Only the ticked choice counts: a name typed without “Type your own” is ignored, and emptying the field under it is an error, since clearing a name is the store's own name. With the names switch off, Tally's guesses are not listed, and the store's own choice turns down no guess a person can't see. A stale page can't choose a suggestion that isn't offered any more. No JavaScript: plain radio buttons and a text field in a form.",
	words:
		"Name · Tally's guess · From your bank · Why? · {Blue bottle cof} · The bank says {SQ *BLUE BOTTLE COF 0412} · Type your own · Your own name · Errors: Type a name here, or pick one above. · Keep the name under 80 characters. · Pick one of the names shown. · Settings: Pick a name, keep the bank's, or type your own. Never the name of the AI behind it.",
};

// The rule tick's use spec (#353, decision 101): a rule is made only when the person ticks it.
const MERCHANT_RULE_TICK_SPEC: UseSpecText = {
	purpose:
		"Let a person decide, in the edit panel, whether this category becomes the store's rule for next time. Saving the panel for another reason never makes a rule.",
	affordance:
		"A plain row above Save, the round mark Select mode uses: an empty ring when unticked, a check in an ink ring when ticked. The words “Use this category for Local Bakery from now on” sit beside it, with a muted hint under them: “Leave it unticked to change just this one.” When a rule already matches the transaction the row opens ticked, and the hint reads “Local Bakery is always Groceries. Untick it and save to remove the rule.” The whole row is one label of 44px or more.",
	states:
		"Unticked (the default), ticked, and focus: the round mark takes the focus-visible ring when the checkbox has keyboard focus. The check mark shows while ticked, so the state is never color alone. Disabled and loading: none; Save shows its busy state. A linked refund has no row at all.",
	feedback:
		"Saving the panel says what was done in its toast, as the rest of the panel does. Without JavaScript the tick posts with Save and the panel is drawn again if a field is wrong.",
	input:
		"Tap anywhere on the row to tick it. Tab reaches the checkbox, Space toggles it, and the focus ring shows on the round mark. Screen reader: “Use this category for Local Bakery from now on, checkbox, not checked”, then the hint through aria-describedby.",
	motion: "None added. Reduced motion changes nothing.",
	edges:
		"Ticking it on a transaction that doesn't match the rule changes the store's rule. A ticked row saved with another category changes the rule to that category, and the row opens ticked again with the new words. Unticking a matching rule and saving removes it, and the words under the row say so.",
	words:
		"Use this category for {Local Bakery} from now on · Leave it unticked to change just this one. · {Local Bakery} is always {Groceries}. Untick it and save to remove the rule.",
};

// The Rename list's use spec (decision 101, Name row round 2 A): every line answered before the owner signs it off.
const RENAME_CHOICES_SPEC: UseSpecText = {
	purpose:
		"Let a person choose whether a name is for this one transaction or for the whole merchant, and see what that changes before they save.",
	affordance:
		"A second short list under the ticked name: “This one only”, ticked by default, and “All 23 from Amazon” (“Both from Amazon” for two, “This one and later ones” for one). Each choice says what it changes in muted words under it. Under This one only: “The other 22 stay as they are.”, and “Tally guesses its category again.” when the category is Tally's or empty. Under All: “Dog bed is replaced.” when this transaction has its own name, “Dog bed (Oct 2) keeps its own name.” for each other one that has, and “And any that come later.” from two up. Each choice is a real radio, 44px tall.",
	states:
		"Hidden until a name is ticked, so nothing shows at rest. Shown: “This one only” ticked, and “All” ticked by a tap. Focus: the focus-visible ring on each choice. Disabled, loading and error: not applicable.",
	feedback:
		"The toast says the name the row shows once saved, as the Name row does: a split part under a purchase with its own name says that name, since All doesn't reach it. The counts are said before saving, in the words above, never afterwards.",
	input:
		"Keyboard: Tab to the choices and the arrow keys move between them. Screen reader: each choice is read with its muted lines, for example “All 23 from Amazon, radio button, not checked, Dog bed is replaced.”",
	motion: "None.",
	edges:
		"With no other transaction from the merchant, the “The other …” line is left out. “Tally guesses its category again.” shows only while category guesses are on (the Categories and exclusions switch is on, and the key is set). A split purchase counts once. Other own-named transactions keep their names (a split part with its own name too, though the count leaves parts out), and this transaction's name is replaced by All. The counts are what the change really does: All never says “All 1”. No JavaScript: the list is drawn with the Name row, and CSS shows it while a name is ticked.",
	words:
		"Rename · This one only · The other {22} stay as they are. · The other 1 stays as it is. · Tally guesses its category again. · All {23} from {Amazon} · This one and later ones · Both from {Amazon} · this one too · {Dog bed} is replaced. · {Dog bed} ({Oct 2}) keeps its own name. · And any that come later.",
};

const DETAIL_ROW_SPEC: UseSpecText = {
	purpose:
		"Let a person keep or change one of the four transaction details in the edit panel.",
	affordance:
		"A ruled disclosure row names the detail and its source at the left, with the current value at the right. An unkept guess has a muted dashed underline; a guessed name also has the sparkles icon. With Fill in details off, unkept guesses are hidden while kept values remain visible. After the four rows comes Looks right, then the muted category explainer and a WhyLink, then category choices.",
	states:
		"Closed: label, source and value are visible. Open: the row's plain field or choices appear below it. A saved guess stays dashed until kept; editing one row clears only that row's guess flag.",
	feedback:
		"After the four rows, Looks right keeps the values posted in the form; the muted category explainer and WhyLink come next, then category choices. Kind and For each offer an empty choice to clear a value. The person edits one or more rows and presses the panel's one Save. The server announces the saved change and focuses the list row.",
	input:
		"Touch: the row and its choices are at least 44px tall. Keyboard: summary opens with Enter or Space; native fields and choices remain reachable. Screen reader: the label, source, value and disclosure state are read in order.",
	motion:
		"The chevron turns in 150 ms; reduced motion shows the open state at once.",
	edges:
		"An empty detail stays empty until a person fills it. An empty detail has no source line. Kind offers Not known, and For offers No one, distinct from Everyone. A missing household list prompts Settings. No JavaScript: native details, labeled fields, chips and the panel form.",
	words:
		"Name · What it was · Kind · For · Tally's guess · From your bank · Your choice · Looks right.",
};

const HOUSEHOLD_PEOPLE_SPEC: UseSpecText = {
	purpose:
		"Let anyone in the shared household add, rename or remove the names used by a transaction's For choice.",
	affordance:
		"A ruled list under Household. Each name is a disclosure row with a chevron; a terracotta Add a person row opens a labeled name field with Add and Cancel.",
	states:
		"Closed rows show each name. An open row has its name field, Save and Remove. Add opens its own field. Everyone is always first and cannot be changed or removed. Errors stay beside the field in role=alert.",
	feedback:
		"Each form posts without JavaScript. Rejected names stay in their fields. The people list swaps in place, an aria-live announcement gives the change, and focus returns to the changed row or section heading. Removing a name clears it from marked purchases and says how many.",
	input:
		"Touch targets are at least 44px. Keyboard opens disclosures with Enter or Space and reaches every labeled field and action. Screen readers hear each person's name and the expanded state.",
	motion:
		"The chevron turns in 150 ms; reduced motion shows the open state at once.",
	edges:
		"Names are household labels, not logins. Everyone is always available. Empty names and duplicates are refused. No JavaScript: native disclosures and plain form posts.",
	words:
		"People · Everyone · Add a person · Name · Add · Save · Remove · Cancel.",
};

// The BottomSheet's use spec: every line answered, with its motion (decisions 76 and 80, P74 A, P85 A).
const BOTTOM_SHEET_SPEC: UseSpecText = {
	purpose:
		"Make one change over the list it came from, without leaving it: a transaction's edit panel, a budget, adding cash.",
	affordance:
		"A dimmed backdrop (ink at 30%) over the page, and on it a paper sheet with curved top corners against a phone's bottom edge, or a panel against the right edge on desktop. The page behind stays in view, so it reads as over the list. Cancel, a secondary button, closes it, and so do the backdrop and Escape.",
	states:
		"Closed: not drawn. Opening: the motion below. Open: the sheet and backdrop at rest. Loading and error belong to the form inside (a Save that is pending, a field's error in role=alert); a failed request leaves the sheet as it is, with what was typed, and a toast says so. Hover, pressed and disabled: not applicable to the sheet itself.",
	feedback:
		"It opens when a row is tapped, and focus moves in by autofocus (the title or the first field), so a screen reader starts there; if nothing in the sheet took focus, sheet.js puts it on the title. Cancel or the backdrop bring back the page it was opened from, with focus on what opened it (a row or a button); a save does the same with a toast and an announcement.",
	input:
		"Touch: the backdrop is the whole page behind the sheet, and Cancel is 44px tall. Keyboard: Escape closes the sheet the way Cancel does, Tab stays inside it (from its last control to an Undo toast on screen, if any, then back to its first, and the other way with Shift; a radio group is one stop), and the backdrop is out of the Tab order because Cancel does the same. Screen reader: a modal dialog named by the sheet's heading, with the page behind it inert. The toasts stay usable. Without sheet.js (decision 109), see the edges.",
	motion:
		"It arrives in 200 ms, ease-out. On a phone the sheet rises from the bottom edge while its backdrop fades in; at desktop width (1024px and up) the panel slides in from the right edge while its backdrop fades in. The classes are fade-in and sheet-panel in app.css, on the rising token. Closing is at once. It plays only when it opens: a swap that draws the open sheet again (a field's error, the delete question, Add a part, Keep it) leaves it still, so an error never looks like the sheet closing and opening, and the field's own shake is seen. Reduced motion shows the sheet and backdrop at once, with nothing moving.",
	edges:
		"Tall content scrolls inside the sheet (at most 90% of the screen's height on a phone, and always leaving room at its top for the toasts on screen, an Undo toast and an error toast together included, with the floor unchanged (decision 101); the full height on desktop), and the safe areas keep it clear of a notch and the home indicator. Without sheet.js it is today's page region, not a modal: Cancel and the backdrop are links that close it, Escape does nothing, and the page behind stays in reach.",
	words:
		"The backdrop's name for a screen reader is “Close”. The sheet is named by its title (the category, the transaction's name); every other word is its form's.",
};

// The Toast's use spec: every line answered, with its motion (decision 76, P74 A).
const TOAST_SPEC: UseSpecText = {
	purpose:
		"Tell a person that what they just did worked, or didn't, in one sentence, without taking them anywhere.",
	affordance:
		"A small paper pill with a hairline rule and the only lift Tally allows. It sits in Tally's frame, never over the page: on a phone, above the tab bar, at the top edge while a sheet is open, and 12 px above the action bar in Select mode, whatever its height (the bar is two lines, and taller when either wraps on a narrow phone); on desktop, beside the sidebar at the bottom. It isn't a control, so nothing about it looks pressable. An error one leads with the alert icon in the over token, so it is never colour alone.",
	states:
		"Success: the words. A deleted cash entry, or a payment a person said Not this one to, adds a 44px Undo button for the time left on its ten-second server token. Error: the alert icon, then the words. Other messages stay for 4 seconds. Only the newest plain or error toast shows; an Undo toast is never removed early, except by its own answer: a restore's “… is back.” toast or a refused Undo ends the toast it answers.",
	feedback:
		"It appears after an HTMX change (HX-Trigger toast) or a failed request, and the announcer says the same words (announce), so a screen reader hears it. Focus stays where it was, except for three Undo rules: when an Undo toast appears (after a delete), focus moves to its Undo button; when it ends with focus still on Undo, focus moves to the Transactions heading (on the first-visit page too) or, on a bill's page, to its page title, and an answer or failed request that arrives after its ten seconds ran out still moves focus left on nothing there (#444); after a restore, focus is on the restored entry's row when the list shows it, and otherwise the heading takes it as the Deleted toast ends; after an Undo of a Not this one, focus is on that month's Not this one button. Taps pass through the toast, so a Save under it can be tapped again.",
	input:
		"Undo is a labeled form button, usable by touch or keyboard; while its request is in flight it is off, and a request that fails turns it back on while the toast is still up, with focus back on it unless the person has moved focus elsewhere. Other toast content takes no focus. Screen reader: success is role=status and errors role=alert; the announcer region says the HX-Trigger announce text.",
	motion:
		"It fades in and rises 8 px in 150 ms, ease-out, then fades out in 150 ms. An ordinary toast stays for toast.js's DISPLAY_MS of 4 seconds and is invisible 150 ms before the script takes it out. An Undo toast uses its remaining server token time (up to 10 seconds) and the same 150 ms fade at either end. Reduced motion shows it at once with nothing moving.",
	edges:
		"Long words wrap inside the pill. An Undo toast's message wraps, and its Undo label never does: the button is shrink-0 and nowrap, so “Undo” stays on one line on a phone and on desktop (#821). It sits above an open sheet (z-60), at the top edge on a phone while a sheet is open, and that sheet leaves room for every toast on screen, an Undo toast and an error toast together included, with the floor unchanged; Undo posts the token once and refreshes the list. A burst of identical failures shows one. Without JavaScript there is no toast: the page comes back showing the change.",
	words:
		"A success says what was saved (“Saved Groceries' budget.”); deletion says “Deleted Farmers market, $20.00.” with Undo, a Not this one says “Payment unlinked” with Undo, and the announcer adds “Undo for 10 seconds.” A failed request says “Couldn't save. Check your connection and try again.” (“Couldn't load…” for a GET). A missing page says “This page isn't here.”",
};

// RecheckLine's use spec (decision 159): the progress sentence the person sees while a re-sort runs.
const RECHECK_LINE_SPEC: UseSpecText = {
	purpose:
		"Show that Tally is still working after a Create, in one sentence, so the person sees it respond without waiting on it.",
	affordance:
		"None: it is a sentence, not a control, so nothing about it looks pressable. A ring turns beside it while the run goes.",
	states:
		"Running: “Tally is re-checking… N done”, with N from 0 up to the run's total and never past it. Finished: the sentence is gone, and the closing toast says what moved. Nothing is drawn when no run is going.",
	feedback:
		"The sentence's count changes every 2 seconds while the run goes, and that count is aria-hidden, so it isn't read each time. A visually hidden polite status beside it holds the count only at each quarter of the run: “4 of 14 done.”, “7 of 14 done.”, “11 of 14 done.”. The words are the count it has when the quarter is crossed, so a jump from 0 to 5 speaks “5 of 14 done.”, never a lower number than the one shown. Between quarters the poll sends nothing to that region, so nothing is spoken. The Create's own announcement says “Tally is re-checking related rows.” at the start, and the end is announced with the closing toast or “Tally finished re-checking.”. Never a list.",
	input:
		"Nothing to press. It is not focusable and takes no keys. Screen reader: the hidden status speaks a quarter's words, once; the ring is hidden from assistive technology.",
	motion:
		"The ring turns in --duration-spin (700 ms) and stops under reduced motion, as every busy ring does. The count changes in place with no fade.",
	edges:
		"Zero done shows zero; a count past the total is clamped to the total. A failed poll (a dropped connection or a 5xx) says nothing, and the next poll tries again. Without JavaScript the line is drawn once and does not move on.",
	words:
		"“Tally is re-checking… 6 done” (the count in its own tabular figures). At the start, the Create's announcement: “Tally is re-checking related rows.” At the end: “Tally finished re-checking.” when nothing moved.",
};

// The closing toast's use spec (decision 160): the existing Toast with its own Undo.
const RECHECK_TOAST_SPEC: UseSpecText = {
	purpose:
		"Say what the re-check moved and how many rows still need the person's answer, with a way to put the moved rows back.",
	affordance:
		"The Toast's own look (see Toast): a paper pill in Tally's frame. Its Undo is a plain underlined 44px button, as the other Undo toasts have.",
	states:
		"Moved, one destination: “Moved 14 to Books & audio. 3 need your answer.” Moved, several: “Moved 14 rows. 3 need your answer.” Nothing moved but some waiting: “Nothing moved. 3 need your answer.” Nothing moved and nothing waiting: no toast. Undo shows only when rows moved, for ten seconds.",
	feedback:
		"It appears when the poll sees the run finish, the first time only. Its announcer text is the same words. It is passive: a background poll never moves focus onto its Undo, so the person's place on the page stays where it was, and Undo is one Tab away. Its Undo redraws the page the line sat on (`undoTarget`: the suggestions, organize or categories page's own element; `#page` by default for other Undo toasts). Undo answers with “Put 14 back.”, or “Put 12 back. 2 changed since, so they stayed.” when some rows changed since the run, or “Too late to undo that.” once the ten seconds have passed.",
	input:
		"Undo is a labeled form button, usable by touch or keyboard, and it is off while its request is in flight. Screen reader: success is status, an expired Undo is an alert.",
	motion:
		"As the Toast: a fade and an 8 px rise in 150 ms, held for the ten seconds Undo is open, then a fade out. Reduced motion shows it at once.",
	edges:
		"A category name is shown as the family typed it, wrapped between words. The message gives way and wraps; the Undo label never breaks, so “Undo” stays on one line at 390 px and at 1280 px (its button is shrink-0 and nowrap). A run that moved nothing has no Undo button. Pluralisation: “1 needs your answer”, “1 row”, “Moved 1 to …”.",
	words:
		"“Moved 14 to Books & audio. 3 need your answer.” · “Moved 14 rows. 3 need your answer.” · “Nothing moved. 3 need your answer.” · “Put 14 back.” · “Too late to undo that.”",
};

// SelectField's use spec: the one select look every select on the app shares (DESIGN.md: no native select arrows).
const SELECT_FIELD_SPEC: UseSpecText = {
	purpose:
		"Let a person choose one thing from a short list in a form or a filter bar, with a real select that opens the way their device opens one.",
	affordance:
		"A pill, a bordered field or a ledger line, with a chevron at its end that points down. The chevron is Tally's own, centred at the text's inset, so it lines up with the text's edge.",
	states:
		"Rest: the chosen option, or the first when none is chosen. Focus: the focus-visible ring on the select. Dashed: a choice Tally guessed, until a person picks. Disabled, loading and error: not applicable here; a form's error is drawn by its field.",
	feedback:
		"The choice applies as the form or list says it does. The chevron takes no clicks, so a tap on it opens the select.",
	input:
		"Touch: the whole 44px field opens the picker. Keyboard: Tab to it; arrow keys or typing change it. Screen reader: the label's words, then the chosen option, as a combo box.",
	motion: "None. The browser draws its own list.",
	edges:
		"A long option shortens inside its field (truncate, max-w-full) and never pushes the page sideways. Without JavaScript it works the same, since it is a real select.",
	words:
		"The labels come from the field they belong to (Month, Time zone, How often); the options are the words the rest of the app uses.",
};

// The FilterSelect's use spec (P63 A, P64 B): every line answered before the owner signs it off.
const FILTER_SELECT_SPEC: UseSpecText = {
	purpose:
		"Let a person narrow a list by one thing: Transactions' Month, Category, Account and Show. Several sit side by side, and the list and its count follow each choice.",
	affordance:
		"A pill with a thin rule, the chosen option in ink and our own chevron at its end (SelectField, centred at the text's inset), 44px tall. It is a real select, so a phone opens its own picker. It reads as a pill like a Chip, because it narrows the list the way a Chip does.",
	states:
		"Rest: the chosen option, or the first (“All categories”, “All accounts”, “All”) when none is chosen. Open: the browser's own list. Focus: the focus-visible ring, for the keyboard. Hover, pressed, disabled, loading and error: not applicable. The list swaps as the choice changes, and a choice that can't be made isn't offered.",
	feedback:
		"With JavaScript the list and its count swap in place a moment after a choice and the page's address follows, so the view can be shared. The count above the list names the choice (“12 transactions in Chase Card ••9921, October”), which is what a screen reader announces. Without JavaScript the Apply filters button submits the same form.",
	input:
		"Touch: the whole 44px pill. Keyboard: Tab to it, arrow keys or typing the first letters change it. Screen reader: “Account, combo box, Chase Card ••9921”; its label is read but never shown, since the chosen option already says what it is.",
	motion: "None. The browser draws its own list.",
	edges:
		"A long option shortens inside its pill (max width is its row), so a long account name never pushes the page sideways; at 320px the pills wrap to the next row. A disconnected bank's account says “· Disconnected” in words after its name. A saved link to an account that's since been removed keeps it as the choice, named by its id (“account 999”), so the pill shows the filter the list is using. Month lists only months with transactions, then “All months”. Without JavaScript it is a plain select inside a form that submits.",
	words:
		"Month: {October} · All months. Category: All categories · {the household's categories}. Account: All accounts · {Chase Card ••9921} · {Cash} · {Old Savings ••3340 · Disconnected}. Show: All · Spending · Income · Refunds · Excluded.",
};

// The search across every month's use spec (P65 A, P66 A, #211): every line answered before the owner signs it off.
const SEARCH_EVERY_MONTH_SPEC: UseSpecText = {
	purpose:
		"Let a person search the whole list for a category's name, an amount or a merchant, without first finding the month it happened in. The count says what matched.",
	affordance:
		"The search box and Month sit as they are today. The count line above the list names the search, and under it a text link “Only October” appears while the search runs in every month.",
	states:
		"Typed into an empty box on this month: the list looks in every month, Month shows “All months” and the count says “in all months”. Picking a month: it narrows the search and stays while typing, from an empty box too, this month included. Emptying the box: back to this month. “Only October”: shown only while the search runs in every month; the link is 44px tall and has the focus-visible ring. Disabled, loading and error: not applicable.",
	feedback:
		"The count is the page's aria-live line, so each change of search or month is announced with its new text. The Month choice follows the month a search resolves, and the address follows it, so a reload shows the same list. Without JavaScript a search looks in the month the form sends, since there is no page to come from.",
	input:
		"Touch: the link is 44px tall. Keyboard: Tab to “Only October” and press Enter. The link goes once it has narrowed the search, and focus moves to the count, which reads the new list. Screen reader: the count reads “5 transactions matching “costco” in all months”, then “Only October, link”.",
	motion: "None. The list swaps in place, as it does for a filter change.",
	edges:
		"A plain number such as 42 finds amounts from $42.00 to $42.99 and names or notes with those digits. $42 and 42.17 find amounts only, and 42.17 is exact to the cent, money out and money in alike. A plain number names its amount in the count only when every row matched by it; a row that matched a name or a note too leaves the amount out. Text that is a category's name finds its rows, and the count says “(category)”. A search across every month with a category or an account picked keeps those in the count.",
	words:
		"“5 transactions matching “costco” in all months” · “2 transactions matching “42.17” (amount $42.17) in all months” · “2 transactions matching “$42” (amounts $42.00 to $42.99) in October” · “2 transactions matching “42” in October” when a row matched by name too · “3 transactions matching “groceries” (category) in all months” · “Only October”.",
};

// The demo's two view links' use spec (decisions 73, 79 and 103, P44 A): every line answered before the owner signs it off.
const VIEW_LINKS_SPEC: UseSpecText = {
	purpose:
		"Let a visitor to the demo see the same Transactions list as the bank sends it, next to what Tally made of it, so they can see what Tally did for them. It exists only in the demo.",
	affordance:
		"Two links in words under the page title with a dot between them: “With Tally · Without Tally”. The one you're on is ink and semibold with no underline; the other is a terracotta link, as every link is. Each is 44px tall.",
	states:
		"Current: ink, semibold, not underlined, and aria-current=“page”, so the state is also in words for a screen reader, not weight and color alone. The other: terracotta. Hover: no change (touch has none). Focus: the focus-visible ring. Pressed: the page loads. Disabled, loading, done and error: not applicable, since a link either goes or it doesn't.",
	feedback:
		"A link loads the same page in the other view. The rows change, and the result count, which is the page's live line, ends “, as the bank sends them” (or stops saying it), so it always says which view is shown. The raw view adds one muted line under the count. Nothing else changes: Home's numbers never do. Search and filters stay as they were, and paging starts again at the first page. A filter change updates both links, so they never name a stale filter.",
	input:
		"Touch: each link is 44px tall, and the dot and the gap keep the two apart. Keyboard: Tab to each, Enter follows it. Screen reader: “View, navigation”, then “With Tally, current page, link” and “Without Tally, link”; the dot is hidden from it.",
	motion: "None added. Reduced motion changes nothing.",
	edges:
		"Demo only: the family app has neither the links nor the view, and ignores ?raw=1. No JavaScript: they are plain links. On a 320px phone both still fit on one line, and larger text wraps them onto a second line rather than cutting them off. A search or filter in the address stays when you switch. The note under the count names the demo's own transfer to Savings and paycheck, because that is what its data has.",
	words:
		"View (the nav's name) · With Tally · Without Tally · the count ends “, as the bank sends them” · “No clean names or categories, and the transfer to Savings and the paycheck both count in Spent.” Never the name of the AI behind it.",
};

// The time zone row's use spec (decision 72, P35 A): every line answered before the owner signs it off.
const TIME_ZONE_SPEC: UseSpecText = {
	purpose:
		"Let the household choose the time zone Tally uses for “today”, so a new month starts and a bill falls due at the household's own midnight. It's the one row in Settings' Household group.",
	affordance:
		"A row like a category row: “Time zone” at the left, the zone's everyday name at the right (“Eastern”), and a chevron at the far end. The whole row is the target, 44px tall, with the pointer hand. Opened, it holds a select of the six US zones and then “Other time zones”, a muted line saying what the zone decides, Save as the primary button and Cancel as the secondary one.",
	states:
		"Closed: the row with the saved zone's name. Open: the chevron turned down and the form below. Hover: no change (touch has none). Focus: the focus-visible ring on the row, the select and each button, for the keyboard. Save: rest, pressed, and “Saving…” with the spinner, disabled while it saves. Error: the row opens, the select takes the error look with its words under it in role=alert, and nothing was saved. Disabled and done: not applicable; a saved zone shows as the new name.",
	feedback:
		"Save: the group swaps in place and comes back closed with the new name at the right, a toast says “Saved time zone”, the announcer says “Saved time zone. Months and bills now follow Central time.”, and focus goes to the row, since the swap replaced Save. Cancel closes the row with focus on it. Without JavaScript Save posts the form and Settings comes back at the group. Nothing changes until Save.",
	input:
		"Touch: the row, the select and both buttons are 44px tall, and a phone opens its own picker for the select. Keyboard: Tab to the row, Enter or Space opens it; Tab to the select and choose with the arrow keys or by typing a name; Tab to Save and press Enter. Screen reader: “Time zone, Eastern, button, collapsed”; then the select, named “Time zone” and described by its muted line (and by its error).",
	motion:
		"The chevron turns a quarter turn as the row opens. Reduced motion shows the end state at once. Nothing else moves.",
	edges:
		"Only a zone the select offers is saved: a post that names another comes back with the error and changes nothing. Saving the zone that's already saved is fine. The zone changes only “today”; a transaction's own date is never converted. A saved zone the select doesn't offer still shows its city at the right, and the select starts on Eastern. At 320px the name and the zone sit side by side. No JavaScript: it's a plain details element and a form that posts.",
	words:
		"Time zone · {Eastern} (Eastern, Central, Mountain, Pacific, Alaska, Hawaii; the others by city) · Other time zones · Decides when a new month starts and when a bill is due. Transactions keep the bank's dates. · Save · Saving… · Cancel · Toast: Saved time zone · Announced: Saved time zone. Months and bills now follow {Central} time. · Error: Choose a time zone from the list.",
};

const BUTTON_SPEC: UseSpecText = {
	purpose:
		"Do the main action, a secondary alternative, or a quiet text action.",
	affordance:
		"A filled, outlined, or terracotta label looks actionable without hover.",
	states:
		"Rest, focus, disabled, and loading apply; hover and pressed use the browser defaults. Loading disables submit actions and swaps their label for a spinner and action-specific word; the button may grow to fit it, and done and error appear in the result.",
	feedback:
		"A form action immediately shows its busy label and cannot be submitted twice; then the destination or result appears, focus follows changed content, and HTMX announces the result.",
	input:
		"Every target is at least 44px; Tab focuses it, Enter or Space activates a button, and a screen reader announces its name, role, and disabled state.",
	motion:
		"The loading ring spins until the request ends; with reduced motion it stays still while the busy words remain visible.",
	edges:
		"Long labels may wrap, and a longer loading label may make the button grow during the request. A slow request stays disabled and busy; without JavaScript the form submits normally and no busy label shows.",
	words:
		"Use a short verb phrase such as Save, Cancel, Archive, Restore, or Add category. Place one primary button per screen or sheet, at the end of the form, with Cancel beside it.",
};

const TEXT_INPUT_SPEC: UseSpecText = {
	purpose: "Enter or change one short piece of text.",
	affordance:
		"A labeled bordered field shows where to type without relying on hover.",
	states:
		"Rest, focus, filled, error, and disabled apply; error shakes once when returned, while hover, pressed, loading, and done are not separate field states.",
	feedback:
		"Typing appears immediately; validation shakes the invalid field once, shows an error below it, and a screen reader hears the error as an alert.",
	input:
		"The field is at least 44px high; tap or Tab focuses it, typing edits it, and a screen reader announces its label, value, and invalid or disabled state.",
	motion:
		"An invalid field shakes horizontally once for 300ms; with reduced motion it does not move and the error still appears.",
	edges:
		"Empty and long values use validation and the length limit; a disabled field cannot be edited; without JavaScript the form submits normally, errors still read clearly, and no busy label shows.",
	words:
		"The visible label names the value; errors say what to do, for example Give the category a name.",
};

const NEW_CATEGORY_SPEC: UseSpecText = {
	purpose:
		"Make a category while categorizing, from the category chips, without leaving the panel.",
	affordance:
		"New category is one more chip, with a plus and terracotta words, so it reads as a category choice.",
	states:
		"Chip rest and checked apply; the name field is shown while the chip is chosen and folded away otherwise, and its empty, filled and error states apply.",
	feedback:
		"Choosing New category opens the name field under the chips in place; choosing another chip folds it away with no server call; a taken name, an empty name or a full list shows its error under the field, announced as an alert, and saves nothing.",
	input:
		"Chip and field are at least 44px tall; Tab reaches the chip, then the field while it is open; a screen reader hears New category, the field's label and its hint.",
	motion:
		"The field opens and folds without motion, so reduced motion changes nothing; an error shakes the field once, as any field does.",
	edges:
		"A typed name counts only while New category is chosen; where :has() isn't supported the field stays visible, so a name can still be typed; the name is limited to 40 characters.",
	words:
		"The field is labelled New category name; its hint says where the category goes, for this transaction or these transactions.",
};

const MONEY_SPEC: UseSpecText = {
	purpose:
		"Set an amount in dollars and cents by typing, by small steps, or with one tap on an amount Tally already knows.",
	affordance:
		"A round −$1 and +$1 either side of a box, with ▲ and ▼ cent arrows inside its right edge. Under it, centred chips: Round to $X when there are cents, and Last month: $X and 3-month average: $X when they're above $0.",
	states:
		"Empty: a muted 0.00 in the box, and − and ▼ are off. $0: − and ▼ are off. With cents: Round to appears. Equal to a chip: that chip is ticked, with a check and its words in ink. After Round to: it stays ticked until the amount changes again. Unreadable text: all four steps are off, and Round to is hidden.",
	feedback:
		"Each step or chip says the new amount in the announcer, as “$1,234.50”, and each press replaces the last announcement. A refused amount shows its words in the field's error line, in role=alert, and Save refuses it there.",
	input:
		"Touch: every button and cent arrow is 44px. Keyboard: Tab goes −$1, the field, ▲, ▼, +$1, then the chips left to right. In the field, ↑ and ↓ change the amount by 1¢, and Shift+↑ and Shift+↓ by $1. Alt, Ctrl and Cmd arrows are left to the browser, and Enter submits. A typed third decimal is refused, with the box and the caret left as they were; a pasted 12.345 is cut to 12.34. Screen reader: “Budget from October on, edit text, 612.45”; “Decrease Budget from October on by $1”; “Last month: $571.80, toggle button, pressed”. The $ is hidden.",
	motion:
		"An error shakes the box once, and reduced motion turns that off. Nothing else moves: a chip's check appears at once.",
	edges:
		"Empty counts as $0 for the steps: + gives $1.00, ▲ gives $0.01, and ↓ does nothing. The floor is $0 and the box has no ceiling of its own, so Save refuses an amount over the limit with its own words. Round to offers the next dollar whenever there are cents. Without JavaScript the buttons and chips are hidden and the field works alone.",
	words:
		"“Decrease Budget from October on by $1”, “Increase … by 1 cent”, and the chips' own words: Round to $X, Last month: $X, 3-month average: $X.",
};

export function Controls() {
	return (
		<Group id="controls" title="Controls">
			<Specimen
				id="button"
				title="Button"
				tier="visual"
				components={["Button"]}
				sentence="A primary, secondary, or quiet text action, rendered as a button or link."
			>
				<div class="flex flex-wrap gap-3">
					{(["primary", "secondary", "text", "quiet"] as const).map((kind) => (
						<>
							<State label={`${kind}, rest`}>
								<Button kind={kind} type="button">
									{kind === "primary"
										? "Save"
										: kind === "secondary"
											? "Cancel"
											: kind === "quiet"
												? "Remove"
												: "Archive"}
								</Button>
							</State>
							<State label={`${kind}, disabled`}>
								<Button kind={kind} type="button" disabled>
									{kind === "primary"
										? "Save"
										: kind === "secondary"
											? "Cancel"
											: kind === "quiet"
												? "Remove"
												: "Archive"}
								</Button>
							</State>
						</>
					))}
				</div>
				<State label="primary, busy">
					<div class="htmx-request">
						<Button type="button" busyLabel="Saving…">
							Save
						</Button>
					</div>
				</State>
				<UseSpec spec={BUTTON_SPEC} />
			</Specimen>
			<Specimen
				id="text-input"
				title="TextInput"
				tier="visual"
				components={["TextInput"]}
				sentence="A labeled single-line text field with accessible error and disabled states."
			>
				<div class="grid gap-4 sm:grid-cols-2">
					<State label="Rest">
						<TextInput id="ds-input-rest" label="Name" name="rest" />
					</State>
					<State label="Filled">
						<TextInput
							id="ds-input-filled"
							label="Name"
							name="filled"
							value="Groceries"
						/>
					</State>
					<State label="Error">
						<TextInput
							id="ds-input-error"
							label="Name"
							name="error"
							error="Give the category a name."
						/>
					</State>
					<State label="Disabled">
						<TextInput
							id="ds-input-disabled"
							label="Name"
							name="disabled"
							value="Groceries"
							disabled
						/>
					</State>
				</div>
				<UseSpec spec={TEXT_INPUT_SPEC} />
			</Specimen>
			<Specimen
				id="new-category-choice"
				title="NewCategoryChoice"
				tier="interactive"
				components={["NewCategoryChoice", "Chip", "TextInput", "CategoryIcon"]}
				sentence="The last category chip, New category, opens a name field under the chips while it is chosen; choosing another chip folds the field away. The fold is CSS, so it works here without the server."
			>
				<State label="New category chosen, name empty">
					<fieldset
						class={`flex max-w-xl flex-col gap-2 ${NEW_CATEGORY_GROUP}`}
					>
						<legend class="text-base text-ink">Category</legend>
						<div class="flex flex-wrap gap-2">
							<Chip
								type="radio"
								name="ds-category-empty"
								value="Groceries"
								icon={<CategoryIcon icon="groceries" color="cat-blue" />}
							>
								Groceries
							</Chip>
							<NewCategoryChip checked name="ds-category-empty" />
						</div>
						<NewCategoryName
							id="ds-new-category-empty"
							hint="Added to your categories and used for this transaction."
						/>
					</fieldset>
				</State>
				<State label="New category chosen, name taken">
					<fieldset
						class={`flex max-w-xl flex-col gap-2 ${NEW_CATEGORY_GROUP}`}
					>
						<legend class="text-base text-ink">Category</legend>
						<div class="flex flex-wrap gap-2">
							<Chip
								type="radio"
								name="ds-category-taken"
								value="Groceries"
								icon={<CategoryIcon icon="groceries" color="cat-blue" />}
							>
								Groceries
							</Chip>
							<NewCategoryChip checked name="ds-category-taken" />
						</div>
						<NewCategoryName
							id="ds-new-category-taken"
							value="groceries"
							hint="Added to your categories and used for this transaction."
							error="That name is taken."
						/>
					</fieldset>
				</State>
				<State label="Another chip chosen: the name field folds away">
					<fieldset
						class={`flex max-w-xl flex-col gap-2 ${NEW_CATEGORY_GROUP}`}
					>
						<legend class="text-base text-ink">Category</legend>
						<div class="flex flex-wrap gap-2">
							<Chip
								type="radio"
								name="ds-category-folded"
								value="Groceries"
								checked
								icon={<CategoryIcon icon="groceries" color="cat-blue" />}
							>
								Groceries
							</Chip>
							<NewCategoryChip name="ds-category-folded" />
						</div>
						<NewCategoryName
							id="ds-new-category-folded"
							hint="Added to your categories and used for this transaction."
						/>
					</fieldset>
				</State>
				<UseSpec spec={NEW_CATEGORY_SPEC} />
			</Specimen>
			<Specimen
				id="chip"
				title="Chip"
				tier="interactive"
				components={["Chip"]}
				sentence="A pill-shaped checkbox or radio; the real input is visually hidden but keyboard-reachable. A checkbox chip shows a check mark while on, so its state isn't color alone."
			>
				<fieldset>
					<legend class="text-sm font-medium text-muted">
						Radio chips: pick one (arrow keys move)
					</legend>
					<div class="mt-2 flex flex-wrap gap-2">
						<Chip
							type="radio"
							name="ds-category"
							value="groceries"
							checked
							icon={<CategoryIcon icon="groceries" color="cat-blue" />}
						>
							Groceries
						</Chip>
						<Chip
							type="radio"
							name="ds-category"
							value="eating-out"
							icon={<CategoryIcon icon="eating-out" color="cat-plum" />}
						>
							Eating out
						</Chip>
						<Chip
							type="radio"
							name="ds-category"
							value="gas"
							icon={<CategoryIcon icon="gas" color="cat-slate" />}
						>
							Gas
						</Chip>
					</div>
				</fieldset>
				<fieldset>
					<legend class="text-sm font-medium text-muted">
						Checkbox chips: toggles, on and off
					</legend>
					<div class="mt-2 flex flex-wrap gap-2">
						<Chip type="checkbox" name="ds-exclude" value="1">
							Exclude from budget
						</Chip>
					</div>
				</fieldset>
				<fieldset>
					<legend class="text-sm font-medium text-muted">
						A checkbox chip that answers an alert: unticked, tied to the alert
						line, then ticked, with the line gone (a bill over $100,000)
					</legend>
					<div class="mt-2 flex flex-col gap-2">
						<p id="ds-confirm-alert" role="alert" class="text-sm text-over">
							$150,000.00 is a lot for a bill.
						</p>
						<div class="flex flex-wrap gap-2">
							<Chip
								type="checkbox"
								name="ds-confirm"
								value="15000000"
								describedBy="ds-confirm-alert"
							>
								Yes, $150,000.00 is right
							</Chip>
							<Chip
								type="checkbox"
								name="ds-confirmed"
								value="15000000"
								checked
							>
								Yes, $150,000.00 is right
							</Chip>
						</div>
					</div>
				</fieldset>
				<fieldset disabled>
					<legend class="text-sm font-medium text-muted">
						Disabled: a refund linked to a purchase counts in its purchase's
						category
					</legend>
					<div class="mt-2 flex flex-wrap gap-2">
						<Chip
							type="radio"
							name="ds-category-disabled"
							value="groceries"
							checked
							icon={<CategoryIcon icon="groceries" color="cat-blue" />}
						>
							Groceries
						</Chip>
						<Chip
							type="radio"
							name="ds-category-disabled"
							value="gas"
							icon={<CategoryIcon icon="gas" color="cat-slate" />}
						>
							Gas
						</Chip>
					</div>
				</fieldset>
			</Specimen>
			<Specimen
				id="filter-select"
				title="FilterSelect"
				tier="interactive"
				components={["FilterSelect"]}
				sentence="A pill-shaped choice that narrows a list: Transactions' Month, Category, Account and Show (P63 A, P64 B). A real select with a label only a screen reader hears."
			>
				<State label="Transactions' filter bar at rest: Month, Category, Account and Show (the selects open here; only Transactions filters a list)">
					<div class="flex max-w-3xl flex-wrap gap-2">
						<FilterSelect
							id="ds-filter-month"
							name="ds-month"
							label="Month"
							options={[
								{ value: "2026-10", label: "October" },
								{ value: "2026-09", label: "September" },
								{ value: "all", label: "All months" },
							]}
							selected="2026-10"
						/>
						<FilterSelect
							id="ds-filter-category"
							name="ds-category"
							label="Category"
							options={[
								{ value: "", label: "All categories" },
								{ value: 1, label: "Groceries" },
								{ value: 2, label: "Eating Out" },
							]}
							selected={null}
						/>
						<FilterSelect
							id="ds-filter-account"
							name="ds-account"
							label="Account"
							options={[
								{ value: "", label: "All accounts" },
								{ value: 3, label: "Chase Card ••9921" },
								{ value: 5, label: "Old Savings ••3340 · Disconnected" },
								{ value: 4, label: "Cash" },
							]}
							selected={null}
						/>
						<FilterSelect
							id="ds-filter-show"
							name="ds-show"
							label="Show"
							options={[
								{ value: "all", label: "All" },
								{ value: "spending", label: "Spending" },
								{ value: "income", label: "Income" },
								{ value: "refunds", label: "Refunds" },
								{ value: "excluded", label: "Excluded" },
							]}
							selected="all"
						/>
					</div>
				</State>
				<State label="With choices made: a category, an account and Show Income">
					<div class="flex max-w-3xl flex-wrap gap-2">
						<FilterSelect
							id="ds-filter-month-set"
							name="ds-month-set"
							label="Month"
							options={[
								{ value: "2026-10", label: "October" },
								{ value: "all", label: "All months" },
							]}
							selected="all"
						/>
						<FilterSelect
							id="ds-filter-category-set"
							name="ds-category-set"
							label="Category"
							options={[
								{ value: "", label: "All categories" },
								{ value: 1, label: "Groceries" },
							]}
							selected={1}
						/>
						<FilterSelect
							id="ds-filter-account-set"
							name="ds-account-set"
							label="Account"
							options={[
								{ value: "", label: "All accounts" },
								{ value: 3, label: "Chase Card ••9921" },
							]}
							selected={3}
						/>
						<FilterSelect
							id="ds-filter-show-set"
							name="ds-show-set"
							label="Show"
							options={[
								{ value: "all", label: "All" },
								{ value: "income", label: "Income" },
							]}
							selected="income"
						/>
					</div>
				</State>
				<State label="On a narrow phone (320px): a long account name shortens inside its pill and the pills wrap">
					<div class="flex w-[320px] max-w-full flex-wrap gap-2">
						<FilterSelect
							id="ds-filter-month-narrow"
							name="ds-month-narrow"
							label="Month"
							options={[{ value: "2026-10", label: "October" }]}
							selected="2026-10"
						/>
						<FilterSelect
							id="ds-filter-account-narrow"
							name="ds-account-narrow"
							label="Account"
							options={[
								{
									value: 3,
									label: "Chase Sapphire Preferred Rewards Credit Card ••9921",
								},
							]}
							selected={3}
						/>
					</div>
				</State>
				<UseSpec spec={FILTER_SELECT_SPEC} />
			</Specimen>
			<Specimen
				id="select-field"
				title="SelectField"
				tier="interactive"
				components={["SelectField"]}
				sentence="The one native select look: a real select with our own centred chevron at the text's inset, in a pill, a control or a ledger line, so no browser arrow shows."
			>
				<State label="Three looks and a guess: a pill (FilterSelect), a bordered control (a form's Month or time zone), a ledger line (DueRow's pickers) and a dashed guess (split's category)">
					<div class="flex flex-wrap items-center gap-3">
						<label for="ds-select-pill" class="sr-only">
							Month
						</label>
						<SelectField
							variant="pill"
							id="ds-select-pill"
							name="ds-select-pill"
						>
							<option value="1" selected>
								October
							</option>
						</SelectField>
						<label for="ds-select-control" class="sr-only">
							Time zone
						</label>
						<SelectField
							variant="control"
							id="ds-select-control"
							name="ds-select-control"
						>
							<option value="1" selected>
								Eastern
							</option>
						</SelectField>
						<label for="ds-select-ledger" class="sr-only">
							How often
						</label>
						<SelectField
							variant="ledger"
							id="ds-select-ledger"
							name="ds-select-ledger"
						>
							<option value="monthly" selected>
								every month
							</option>
						</SelectField>
						<label for="ds-select-guess" class="sr-only">
							Part 1 category, Tally's guess
						</label>
						<SelectField
							variant="pill"
							id="ds-select-guess"
							name="ds-select-guess"
							dashed
						>
							<option value="1" selected>
								Groceries · Suggested
							</option>
						</SelectField>
					</div>
				</State>
				<UseSpec spec={SELECT_FIELD_SPEC} />
			</Specimen>
			<Specimen
				id="search-every-month"
				title="Search across every month"
				tier="interactive"
				components={["Button"]}
				sentence="A search typed into an empty box looks in every month, and the count names what it matched; under the count, “Only October” narrows it to this month (P65 A, P66 A, #211)."
			>
				<State label="Typed into an empty box on this month: the count says in all months, and Only October is offered">
					<div class="max-w-3xl">
						<p class="text-sm text-muted">
							5 transactions matching “costco” in all months
						</p>
						<Button kind="text" href="#search-every-month" class="-ml-2">
							Only October
						</Button>
					</div>
				</State>
				<State label="Narrowed to October: the count says October, and the link is gone">
					<p class="max-w-3xl text-sm text-muted">
						1 transaction matching “costco” in October
					</p>
				</State>
				<State label="An amount: a number with cents names the cents; a whole dollar names the dollar; a plain number that also matched a name names no amount">
					<div class="max-w-3xl space-y-1 text-sm text-muted">
						<p>2 transactions matching “42.17” (amount $42.17) in all months</p>
						<p>
							2 transactions matching “$42” (amounts $42.00 to $42.99) in
							October
						</p>
						<p>2 transactions matching “42” in October</p>
					</div>
				</State>
				<State label="A category's name: the count says (category)">
					<p class="max-w-3xl text-sm text-muted">
						3 transactions matching “groceries” (category) in all months
					</p>
				</State>
				<UseSpec spec={SEARCH_EVERY_MONTH_SPEC} />
			</Specimen>
			<Specimen
				id="view-links"
				title="ViewLinks"
				tier="visual"
				components={["ViewLinks"]}
				sentence="The demo's “See it without AI” (decisions 73, 79 and 103, P44 A): two plain links under the Transactions title, “With Tally · Without Tally”, that switch the list between what Tally made of it and the bank's own data. The current one is ink and semibold; the other is a terracotta link. They are real links to the demo's Transactions."
			>
				<State label="Tally's list: “With Tally” is current">
					<ViewLinks
						id="ds-view-made"
						current="made"
						madeHref="/transactions"
						bankHref="/transactions?raw=1"
					/>
				</State>
				<State label="The bank's list (?raw=1): “Without Tally” is current">
					<ViewLinks
						id="ds-view-bank"
						current="bank"
						madeHref="/transactions"
						bankHref="/transactions?raw=1"
					/>
				</State>
				<State label="On a narrow phone (320px): both links still fit on one line">
					<div class="w-[320px] max-w-full">
						<ViewLinks
							id="ds-view-narrow"
							current="bank"
							madeHref="/transactions"
							bankHref="/transactions?raw=1"
						/>
					</div>
				</State>
				<UseSpec spec={VIEW_LINKS_SPEC} />
			</Specimen>
			<Specimen
				id="switch"
				title="Switch"
				tier="interactive"
				components={["Switch"]}
				sentence="A real checkbox drawn as a switch, with On or Off in words beside it (decision 73, P41 B). It works without JavaScript, and its whole 44px row is the target."
			>
				<State label="Off, on, and with no muted line (tap one: it turns here as it does in Settings)">
					<ul class="max-w-xl divide-y divide-rule border-y border-rule">
						<li>
							<Switch
								id="ds-switch-off"
								name="ds-switch-off"
								label="Income"
								hint="Spots paychecks and other money coming in."
							/>
						</li>
						<li>
							<Switch
								id="ds-switch-on"
								name="ds-switch-on"
								label="Categories and exclusions"
								hint="Picks categories, and leaves out transfers and reimbursements."
								checked
							/>
						</li>
						<li>
							<Switch
								id="ds-switch-plain"
								name="ds-switch-plain"
								label="Income"
								checked
							/>
						</li>
					</ul>
				</State>
				<State label="Greyed out (it needs another switch on): still shows its saved On or Off, says what it needs, and can't be turned">
					<ul class="max-w-xl divide-y divide-rule border-y border-rule">
						<li>
							<Switch
								id="ds-switch-greyed-on"
								name="ds-switch-greyed-on"
								label="Sort new transactions as they arrive"
								hint="Sorts them right after each sync, not only overnight."
								checked
								disabled
								note="Needs Categories and exclusions or Income on."
							/>
						</li>
						<li>
							<Switch
								id="ds-switch-greyed-off"
								name="ds-switch-greyed-off"
								label="Sort new transactions as they arrive"
								hint="Sorts them right after each sync, not only overnight."
								disabled
								note="Needs Categories and exclusions or Income on."
							/>
						</li>
					</ul>
				</State>
				<State label="Look up new stores on the web: on, and greyed with the note it needs (the store lookup's switch, #988)">
					<ul class="max-w-xl divide-y divide-rule border-y border-rule">
						<li>
							<Switch
								id="ds-switch-lookup-on"
								name="ds-switch-lookup-on"
								label="Look up new stores on the web"
								hint="Searches the web once for a store, to help guess its category and name. Only the store's name as your bank gives it is sent, with numbers taken out."
								checked
							/>
						</li>
						<li>
							<Switch
								id="ds-switch-lookup-greyed"
								name="ds-switch-lookup-greyed"
								label="Look up new stores on the web"
								hint="Searches the web once for a store, to help guess its category and name. Only the store's name as your bank gives it is sent, with numbers taken out."
								checked
								disabled
								note="Needs Categories and exclusions and Income on."
							/>
						</li>
					</ul>
				</State>
				<State label="On a narrow phone (320px): the name wraps, and the word and the track keep their place">
					<div class="w-[320px] max-w-full border-y border-rule">
						<Switch
							id="ds-switch-narrow"
							name="ds-switch-narrow"
							label="Categories and exclusions"
							hint="Picks categories, and leaves out transfers and reimbursements."
							checked
						/>
					</div>
				</State>
				<UseSpec spec={SWITCH_SPEC} />
			</Specimen>
			<Specimen
				id="name-choices"
				title="NameChoices"
				tier="interactive"
				components={["NameChoices", "RenameChoices"]}
				sentence="Choosing what a transaction is called (P29 A, decision 64, decision 101): one ticked list, one choice per line, with each suggested name and where it came from under it (P87 B, decision 80: “Tally's guess”, or “From your bank”), the store's own name, and “Type your own”. Nothing is ticked to start with, so nothing is renamed until a person decides. Ticking a name shows the Rename list, “This one only” or “All N from the store”, and each choice says what it changes."
			>
				<State label="Three guesses waiting: nothing chosen yet (tap one: it fills as it does in the edit panel)">
					<div class="max-w-xl">
						<NameChoices
							id="ds-names-three"
							radioName="ds-names-three"
							names={["Blue Bottle Coffee", "Blue Bottle", "Blue Bottle Cafe"]}
							source="tally"
							tidied="Blue bottle cof"
							rawName="SQ *BLUE BOTTLE COF 0412"
						/>
					</div>
				</State>
				<State label="One guess, for one transaction, with it chosen">
					<div class="max-w-xl">
						<NameChoices
							id="ds-names-one"
							radioName="ds-names-one"
							names={["DoorDash"]}
							source="tally"
							tidied="Doordash taco"
							rawName="DOORDASH*TACO 8821"
							picked={pickValue("DoorDash")}
						/>
					</div>
				</State>
				<State label="A name the bank sent: “From your bank” in muted words, no icon and no Why?">
					<div class="max-w-xl">
						<NameChoices
							id="ds-names-bank"
							radioName="ds-names-bank"
							names={["Blue Bottle Coffee"]}
							source="bank"
							tidied="Blue bottle cof"
							rawName="SQ *BLUE BOTTLE COF 0412"
						/>
					</div>
				</State>
				<State label="Nothing chosen, and the choice error under the list, above the hidden field">
					<div class="max-w-xl">
						<NameChoices
							id="ds-names-error"
							radioName="ds-names-error"
							names={["Craft Supply Co", "Craft Supply"]}
							source="tally"
							tidied="Craftsupply"
							rawName="SP * CRAFTSUPPLY"
							error="Pick a name, keep the bank's, or type your own."
						/>
					</div>
				</State>
				<State label="Type your own ticked and the field empty: the error under the field, which stays open">
					<div class="max-w-xl">
						<NameChoices
							id="ds-own-error"
							radioName="ds-own-error"
							names={["Craft Supply Co", "Craft Supply"]}
							source="tally"
							tidied="Craftsupply"
							rawName="SP * CRAFTSUPPLY"
							picked={OWN_VALUE}
							error="Type a name here, or pick one above."
						/>
					</div>
				</State>
				<State label="On a narrow phone (320px): long names wrap inside their choices">
					<div class="w-[320px] max-w-full">
						<NameChoices
							id="ds-names-narrow"
							radioName="ds-names-narrow"
							names={[
								"A very long guessed store name for the neighborhood market",
							]}
							source="tally"
							tidied="A very long tidied name the bank sent for a neighborhood market"
							rawName="SQ *A VERY LONG TIDIED NAME THE BANK SENT FOR A NEIGHBORHOOD MARKET"
						/>
						<NameChoices
							id="ds-names-unbroken"
							radioName="ds-names-unbroken"
							names={["The Store"]}
							source="bank"
							tidied="https://example.com/this-is-a-long-unbroken-name-for-the-bank"
							rawName="https://example.com/this-is-a-long-unbroken-name-for-the-bank"
						/>
					</div>
				</State>
				<State label="Type your own ticked, nothing suggested: the Rename list shows, This one only ticked, with the other 22 unchanged">
					<div class="max-w-xl">
						<NameChoices
							id="ds-rename-one"
							radioName="ds-rename-one"
							names={[]}
							source="tally"
							tidied="Amazon mktpl"
							rawName="AMAZON MKTPL*2K4"
							picked={OWN_VALUE}
							own="Dog bed"
							rename={{
								merchant: "Amazon",
								total: 23,
								owned: [],
								thisOwn: null,
								tallyCategory: false,
								excludeCounts: true,
								linkHolds: false,
								reviewLifts: false,
								today: "2026-10-11",
								scope: "one",
								scopeName: "ds-rename-one-scope",
							}}
						/>
					</div>
				</State>
				<State label="Exclude ticked on a row Tally could guess again: the Rename list shows, This one only ticked, and the re-guess note stays hidden until Exclude is unticked">
					<div class="group/edit flex max-w-xl flex-col gap-3">
						<Switch
							id="ds-rename-excluded-switch"
							name="excluded"
							value="1"
							label="Exclude from budget"
							hint="It won't count in Spent or any budget."
							checked
						/>
						<NameChoices
							id="ds-rename-excluded"
							radioName="ds-rename-excluded"
							names={[]}
							source="tally"
							tidied="Amazon mktpl"
							rawName="AMAZON MKTPL*2K4"
							picked={OWN_VALUE}
							own="Dog bed"
							rename={{
								merchant: "Amazon",
								total: 23,
								owned: [],
								thisOwn: null,
								tallyCategory: true,
								excludeCounts: true,
								linkHolds: false,
								reviewLifts: false,
								today: "2026-10-11",
								scope: "one",
								scopeName: "ds-rename-excluded-scope",
							}}
						/>
					</div>
				</State>
				<State label="A suggestion ticked on a row Tally sorted, with the All line counting the own names it keeps">
					<div class="max-w-xl">
						<NameChoices
							id="ds-rename-all"
							radioName="ds-rename-all"
							names={["Dog bed"]}
							source="tally"
							tidied="Amazon mktpl"
							rawName="AMAZON MKTPL*2K4"
							picked={pickValue("Dog bed")}
							rename={{
								merchant: "Amazon",
								total: 23,
								owned: [{ name: "Dog bed", date: "2026-10-02" }],
								thisOwn: null,
								tallyCategory: true,
								excludeCounts: true,
								linkHolds: false,
								reviewLifts: false,
								today: "2026-10-11",
								scope: "all",
								scopeName: "ds-rename-all-scope",
							}}
						/>
					</div>
				</State>
				<State label="Two Amazon purchases, this one's own name is replaced by All: Both from, and no later-ones line for one">
					<div class="max-w-xl">
						<NameChoices
							id="ds-rename-both"
							radioName="ds-rename-both"
							names={[]}
							source="tally"
							tidied="Amazon mktpl"
							rawName="AMAZON MKTPL*2K4"
							picked={STORE_VALUE}
							rename={{
								merchant: "Amazon",
								total: 2,
								owned: [],
								thisOwn: "Dog bed",
								tallyCategory: false,
								excludeCounts: true,
								linkHolds: false,
								reviewLifts: false,
								today: "2026-10-11",
								scope: "all",
								scopeName: "ds-rename-both-scope",
							}}
						/>
					</div>
				</State>
				<UseSpec spec={NAME_CHOICES_SPEC} />
				<UseSpec spec={RENAME_CHOICES_SPEC} />
			</Specimen>
			<Specimen
				id="merchant-rule-tick"
				title="MerchantRuleTick"
				tier="interactive"
				components={["MerchantRuleTick"]}
				sentence="The edit panel's rule tick (#353, decision 101): a plain row above Save, with Select mode's round mark, in place of the pill “Always for this merchant”. Unticked, it makes no rule; ticked, it makes this category the store's rule. Unticked is the default, so saving the panel for another reason never makes a rule."
			>
				<State label="Unticked, for a store with no rule: the hint says leaving it unticked changes just this one">
					<div class="max-w-xl">
						<MerchantRuleTick
							id="ds-rule-none"
							merchant="Local Bakery"
							checked={false}
						/>
					</div>
				</State>
				<State label="Ticked, because a rule already matches this transaction: the hint says what unticking does">
					<div class="max-w-xl">
						<MerchantRuleTick
							id="ds-rule-matched"
							merchant="Local Bakery"
							checked
							ruleCategory="Groceries"
						/>
					</div>
				</State>
				<UseSpec spec={MERCHANT_RULE_TICK_SPEC} />
			</Specimen>
			<Specimen
				id="detail-row"
				title="Transaction detail row"
				tier="interactive"
				components={["DetailRow"]}
				sentence="One of the four details in a transaction's edit panel, dashed until a person keeps it (P89 A, decisions 64 and 81)."
			>
				<div class="max-w-xl divide-y divide-rule border-y border-rule">
					<State label="Tally's guessed note and kind stay dashed until kept">
						<DetailRow
							id="ds-detail-note"
							label="What it was"
							value="Coffee with a friend"
							source="guess"
							guessed
							open
						>
							<TextInput
								id="ds-detail-note-input"
								name="note"
								label="What it was"
								value="Coffee with a friend"
							/>
						</DetailRow>
						<DetailRow
							id="ds-detail-kind"
							label="Kind"
							value="One-off"
							source="guess"
							guessed
						>
							<div class="flex flex-wrap gap-2">
								{["Subscription", "One-off", "Bill", "Transfer"].map((kind) => (
									<Chip type="radio" name="ds-kind" value={kind}>
										{kind}
									</Chip>
								))}
							</div>
						</DetailRow>
					</State>
					<State label="An empty Kind shows Add, with no source line">
						<DetailRow id="ds-detail-empty-kind" label="Kind" value={null} />
					</State>
					<State label="Name the bank sent, and a choice a person kept">
						<DetailRow
							id="ds-detail-bank-name"
							label="Name"
							value="Blue Bottle Coffee"
							source="bank"
							guessed
						/>
						<DetailRow
							id="ds-detail-person"
							label="For"
							value="Kids"
							source="person"
						>
							<div class="flex flex-wrap gap-2">
								{["Everyone", "Kids", "Morgan"].map((person) => (
									<Chip type="radio" name="ds-for" value={person}>
										{person}
									</Chip>
								))}
							</div>
						</DetailRow>
					</State>
				</div>
				<UseSpec spec={DETAIL_ROW_SPEC} />
			</Specimen>
			<Specimen
				id="household-people"
				title="Household people"
				tier="visual"
				components={["HouseholdPeople"]}
				sentence="Names a transaction can be for, shared by the household and never used as logins (P89 A, decision 81)."
			>
				<State label="Saved, held still: Morgan's chevron gives way to the pencil tick, with Kids open (P119 A, #71)">
					<div inert class="max-w-3xl border-t border-rule">
						<HouseholdPeople
							head={<SubpageHead title="People" titleId="people-title" />}
							people={[
								{ id: 1, name: "Everyone" },
								{ id: 2, name: "Kids" },
								{ id: 3, name: "Morgan" },
							]}
							openId={2}
							addOpen
							saved={{ id: 3, mark: "held" }}
						/>
					</div>
				</State>
				<UseSpec spec={HOUSEHOLD_PEOPLE_SPEC} />
			</Specimen>
			<Specimen
				id="time-zone-row"
				title="TimeZoneRow"
				tier="visual"
				components={["TimeZoneRow"]}
				sentence="Settings' Household row (decision 72, P35 A): “Time zone” with the zone's everyday name at the right and a chevron, which opens to a select and Save. It works without JavaScript."
			>
				<State label="Closed, as Settings draws it">
					<div inert class="max-w-3xl border-t border-rule">
						<TimeZoneRow
							id="ds-zone-closed"
							zone="America/New_York"
							action="#"
							back="#"
							backSwap="#"
						/>
					</div>
				</State>
				<State label="Open: the select, what the zone decides, and Save and Cancel">
					<div inert class="max-w-3xl border-t border-rule">
						<TimeZoneRow
							id="ds-zone-open"
							zone="America/Chicago"
							open
							action="#"
							back="#"
							backSwap="#"
						/>
					</div>
				</State>
				<State label="With an error: the row opens, and the words sit under the select in role=“alert”">
					<div inert class="max-w-3xl border-t border-rule">
						<TimeZoneRow
							id="ds-zone-error"
							zone="America/Chicago"
							error="Choose a time zone from the list."
							action="#"
							back="#"
							backSwap="#"
						/>
					</div>
				</State>
				<State label="On a narrow phone (320px), with a longer name">
					<div inert class="w-[320px] max-w-full border-t border-rule">
						<TimeZoneRow
							id="ds-zone-narrow"
							zone="America/Puerto_Rico"
							action="#"
							back="#"
							backSwap="#"
						/>
					</div>
				</State>
				<State label="Saved, held still: the pencil tick in the chevron's place, as the toast stays (P119 A, #71)">
					<div inert class="max-w-3xl border-t border-rule">
						<TimeZoneRow
							id="ds-zone-saved"
							zone="America/New_York"
							saved="held"
							action="#"
							back="#"
							backSwap="#"
						/>
					</div>
				</State>
				<UseSpec spec={TIME_ZONE_SPEC} />
			</Specimen>
			<Specimen
				id="form-field"
				title="FormField"
				tier="visual"
				components={["FormField"]}
				sentence="A labeled control, with its error shown in role=“alert”."
			>
				{(
					[
						["Default", "ds-name", "Groceries", undefined],
						["With an error", "ds-name-error", "", "Give the category a name."],
					] as const
				).map(([label, id, value, error]) => (
					<State label={label}>
						<TextInput
							id={id}
							label="Name"
							value={value}
							autocomplete="off"
							error={error}
							class="sm:max-w-sm"
						/>
					</State>
				))}
			</Specimen>
			<Specimen
				id="cash-form"
				title="Add cash"
				tier="visual"
				components={["CashForm"]}
				sentence="P21's edit-panel-shaped form adds cash spending. P71 reuses its Amount and Date fields in the cash entry's edit panel, with errors beneath the fields. An amount that breaks a split's parts shows its error under Amount, with Change the parts below it. It opens with the amount blank, as Add a bill does (#342)."
			>
				<State label="Add cash">
					<div
						inert
						class="max-w-3xl rounded-sheet border border-rule bg-paper p-5"
					>
						<Button kind="secondary" type="button" class="gap-2">
							<Icon name="plus" class="size-5" />
							Add cash
						</Button>
						<h4 class="mt-6 font-serif text-4xl font-semibold">
							Add cash spending
						</h4>
						<CashForm
							today="2026-09-29"
							values={{
								date: "2026-09-29",
								amount: "20.00",
								merchant: "Farmers market",
								category: "1",
								note: "Peaches and eggs",
							}}
							categories={[
								{
									id: 1,
									name: "Groceries",
									icon: "groceries",
									color: "cat-blue",
								},
								{
									id: 2,
									name: "Eating Out",
									icon: "eating-out",
									color: "cat-plum",
								},
							]}
							action="#"
						/>
					</div>
				</State>
				<State label="As it opens: the amount is blank, as Add a bill's is">
					<div
						inert
						class="max-w-3xl rounded-sheet border border-rule bg-paper p-5"
					>
						<h4 class="font-serif text-4xl font-semibold">Add cash spending</h4>
						<CashForm
							today="2026-09-29"
							values={{
								date: "2026-09-29",
								amount: "",
								merchant: "",
								category: "",
								note: "",
							}}
							categories={[
								{
									id: 1,
									name: "Groceries",
									icon: "groceries",
									color: "cat-blue",
								},
								{
									id: 2,
									name: "Eating Out",
									icon: "eating-out",
									color: "cat-plum",
								},
							]}
							action="#"
						/>
					</div>
				</State>
				<State label="Edit panel: the amount breaks its split's parts">
					<div
						inert
						class="flex max-w-3xl flex-col gap-3 rounded-sheet border border-rule bg-paper p-5"
					>
						<MoneyInput
							id="ds-cash-edit-amount"
							name="amount"
							label="Amount"
							value="100.00"
							error="The parts add up to $90.00. Change them to match $100.00."
						/>
						<Button kind="secondary" type="button" class="w-full">
							Change the parts
						</Button>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="split-form"
				title="SplitForm"
				tier="visual"
				components={["SplitForm"]}
				sentence="Category and amount parts with a live, worded line that says what remains or confirms the total. Change the parts (a split cash entry whose amount changed) opens with the new total at the top, the saved parts filled in, the muted line about the mismatch, and the live line against the new total. A split of a purchase with a linked refund asks which part each refund goes with, or Not linked; the chooser's chips follow each part's category and amount, and Save split waits until every refund has an answer that fits."
			>
				<State label="A new split, with $25.42 left to assign">
					<div inert>
						<SplitForm
							id={1}
							parentCents={18742}
							categories={[
								{ id: 1, name: "Groceries" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "1", amount: "150.00" },
								{ category: "5", amount: "12.00" },
							]}
							today="2026-10-14"
							back="/transactions"
						/>
					</div>
				</State>
				<State label="Change the parts: the new total is $100.00, the saved parts are $60.00 and $30.00">
					<div inert>
						<SplitForm
							id={1}
							parentCents={9000}
							totalCents={10000}
							amountWas={9000}
							categories={[
								{ id: 1, name: "Groceries" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "1", amount: "60.00", partId: 201 },
								{ category: "5", amount: "30.00", partId: 202 },
							]}
							today="2026-10-14"
							back="/transactions"
						/>
					</div>
				</State>
				<State label="Change the parts with part 2 on Household, now archived: it keeps that category on its own row only">
					<div inert>
						<SplitForm
							id={1}
							parentCents={9000}
							totalCents={10000}
							amountWas={9000}
							categories={[{ id: 1, name: "Groceries" }]}
							values={[
								{ category: "1", amount: "60.00", partId: 201 },
								{
									category: "5",
									amount: "40.00",
									partId: 202,
									kept: { id: 5, name: "Household" },
								},
							]}
							today="2026-10-14"
							back="/transactions"
						/>
					</div>
				</State>
				<State label="Change the parts refused: linked refunds of $85.00 are more than the new $80.00">
					<div inert>
						<SplitForm
							id={1}
							parentCents={9000}
							totalCents={8000}
							amountWas={9000}
							categories={[
								{ id: 1, name: "Groceries" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "1", amount: "50.00", partId: 201 },
								{ category: "5", amount: "30.00", partId: 202 },
							]}
							today="2026-10-14"
							back="/transactions"
							error="Linked refunds add up to $85.00, so the amount can't be less than that."
						/>
					</div>
				</State>
				<State label="A trip that looks mixed: Tally's guess, Groceries and Household, both parts dashed, the amounts empty and $214.36 left to assign">
					<div inert>
						<SplitForm
							id={1}
							parentCents={21436}
							categories={[
								{ id: 1, name: "Groceries" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "1", amount: "", guess: "1" },
								{ category: "5", amount: "", guess: "5" },
							]}
							today="2026-10-14"
							back="/transactions"
							guessLabel="Groceries and Household"
						/>
					</div>
				</State>
				<State label="The same split once Household's amount is typed: Household is solid, Groceries is still Tally's guess">
					<div inert>
						<SplitForm
							id={1}
							parentCents={21436}
							categories={[
								{ id: 1, name: "Groceries" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "1", amount: "", guess: "1" },
								{ category: "5", amount: "70.00" },
							]}
							today="2026-10-14"
							back="/transactions"
							guessLabel="Groceries and Household"
						/>
					</div>
				</State>
				<State label="A split with two linked refunds: the first is answered, Kids; the second is still open">
					<div inert>
						<SplitForm
							id={1}
							parentCents={10000}
							categories={[
								{ id: 4, name: "Kids" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "4", amount: "60.00" },
								{ category: "5", amount: "40.00" },
							]}
							refunds={[
								{ id: 1, date: "2026-10-05", amountCents: -4500 },
								{ id: 2, date: "2026-10-06", amountCents: -2000 },
							]}
							choices={{ 1: "0" }}
							today="2026-10-14"
							back="/transactions"
						/>
					</div>
				</State>
				<State label="A refund too big for its part: the refund is $45.00, and Household is only $40.00">
					<div inert>
						<SplitForm
							id={1}
							parentCents={10000}
							categories={[
								{ id: 4, name: "Kids" },
								{ id: 5, name: "Household" },
							]}
							values={[
								{ category: "4", amount: "60.00" },
								{ category: "5", amount: "40.00" },
							]}
							refunds={[{ id: 1, date: "2026-10-05", amountCents: -4500 }]}
							choices={{ 1: "1" }}
							today="2026-10-14"
							back="/transactions"
							error="The refund is $45.00, and Household is only $40.00."
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				tier="visual"
				id="mixed-trip-line"
				title="Split this one? (a trip that looks mixed)"
				components={["MixedTripLine", "Button"]}
				sentence="The quiet line under the edit panel's category chips on a trip Jev says looks mixed and no person has categorized: the two categories Jev named, then Split this one? in terracotta. Its link opens the split with Tally's guesses above."
			>
				<State label="Under the category chips: This trip looks like Groceries and Household. Split this one?">
					<div inert>
						<MixedTripLine
							first="Groceries"
							second="Household"
							href="/transactions"
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="money-input"
				title="MoneyInput"
				tier="interactive"
				components={["MoneyInput"]}
				sentence="The owner's hero amount from the original app: ±$1 round buttons, ▲▼ cent arrows inside the field, Round-to, Last-month and 3-month-average chips. The average appears with three finished months and positive spending. Try the buttons, the chips and the ↑ ↓ keys."
			>
				{MONEY_STATES.map((s) => (
					<State label={s.label}>
						<MoneyInput {...s.props} />
					</State>
				))}
				<UseSpec spec={MONEY_SPEC} />
			</Specimen>
		</Group>
	);
}

export function Feedback() {
	return (
		<Group id="feedback" title="Feedback and sheets">
			<Specimen
				id="feedback-button"
				title="FeedbackButton"
				tier="visual"
				components={["FeedbackButton"]}
				sentence="A shadowless pill links to the feedback form, which records the page it came from. On a phone it sits in the top line beside the wordmark; on desktop it is in the sidebar."
			>
				<p class="text-muted">
					The real button sits in this page's top line on a phone, beside the
					wordmark, and in the sidebar on desktop; this specimen is shown in
					place.
				</p>
				{/* Only a picture here: the working button is in the top line. */}
				<div inert>
					<FeedbackButton />
				</div>
			</Specimen>
			<Specimen
				id="feedback-form"
				title="FeedbackForm"
				tier="visual"
				components={["FeedbackForm"]}
				sentence="New feedback stores a random one-hour limiter token, report details and submission time in Cloudflare D1; it does not store the verified sign-in email. Private GitHub filing omits the token and submission time. Replay is absent, and the layout preview is hard-disabled."
			>
				{/* Only the form is inert: its title and sentence stay readable to screen readers. */}
				<div inert>
					<FeedbackForm
						diagnosticsEnabled
						values={{ type: "Bug", feeling: "Okay", message: "", from: "/" }}
					/>
				</div>
			</Specimen>
			<Specimen
				id="toast"
				title="Toast"
				tier="interactive"
				components={["Toast"]}
				sentence="After an HTMX change the server sends HX-Trigger with toast and announce; toast.js shows the message for four seconds, fading in and out, and the announcer reads it. An error toast speaks as an alert and leads with the alert icon in the over token, so it is never colour alone; the same toast appears, over an open sheet too, when a request fails (the connection drops or the server sends a 500). These buttons send the same events."
			>
				<div class="flex flex-wrap gap-3">
					<Button
						type="button"
						kind="secondary"
						data-ds-toast="success"
						data-ds-message="Saved Groceries' budget."
					>
						Show a saved toast
					</Button>
					<Button
						type="button"
						kind="secondary"
						data-ds-toast="success"
						data-ds-message="ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQRSTUV"
					>
						Show a 48-character name
					</Button>
					<Button
						type="button"
						kind="secondary"
						data-ds-toast="error"
						data-ds-message="Couldn't save. Check your connection and try again."
					>
						Show an error toast
					</Button>
					<Button
						type="button"
						kind="secondary"
						data-ds-toast="success"
						data-ds-message="Deleted Farmers market, $20.00."
						data-ds-undo="catalog-demo-token"
						data-ds-undo-expires-in-ms="10000"
					>
						Show an Undo toast
					</Button>
					<Button
						type="button"
						kind="secondary"
						data-ds-toast="success"
						data-ds-message="Payment unlinked"
						data-ds-undo="catalog-demo-token"
						data-ds-undo-expires-in-ms="10000"
						data-ds-undo-action="/bills/1/undo-unlink"
					>
						Show a Payment unlinked toast
					</Button>
				</div>
				<UseSpec spec={TOAST_SPEC} />
			</Specimen>
			<Specimen
				id="recheck-line"
				title="RecheckLine"
				tier="visual"
				components={["RecheckLine"]}
				sentence="The re-sort's progress (decision 159): after a Create that makes a category, one quiet sentence on the page the person lands on, while Tally re-checks the related rows it could now belong to. It shows the count, never a list, and it is drawn as a plain sentence beside a ring that stops under reduced motion. It polls every 2 seconds in the app, and this picture does not poll."
			>
				<div class="grid gap-6 lg:grid-cols-2">
					<State label="Starting: nothing done yet">
						<RecheckLine
							polls={false}
							run={{ id: "catalog-run", done: 0, total: 14 }}
						/>
					</State>
					<State label="Mid-run: six of fourteen done">
						<RecheckLine
							polls={false}
							run={{ id: "catalog-run", done: 6, total: 14 }}
						/>
					</State>
				</div>
				<UseSpec spec={RECHECK_LINE_SPEC} />
			</Specimen>
			<Specimen
				id="recheck-toast"
				title="Closing toast"
				tier="interactive"
				components={["Toast"]}
				sentence="The re-sort's closing toast (decision 160), the existing Toast with its Undo: one destination, several destinations, a single row, and nothing moved with rows still waiting. Undo appears only when rows moved, and reverses only those rows, for ten seconds. These buttons send the same events the answer sends."
			>
				<div class="flex flex-wrap gap-3">
					{(() => {
						const single = closingToast({
							moved: 14,
							needAnswer: 3,
							byCategory: [{ name: "Books & audio", count: 14 }],
						});

						const several = closingToast({
							moved: 14,
							needAnswer: 3,
							byCategory: [
								{ name: "Books & audio", count: 9 },
								{ name: "Gifts", count: 5 },
							],
						});

						const one = closingToast({
							moved: 1,
							needAnswer: 1,
							byCategory: [{ name: "Books & audio", count: 1 }],
						});

						const none = closingToast({
							moved: 0,
							needAnswer: 3,
							byCategory: [],
						});

						return [single, several, one, none].map((words) =>
							words ? (
								<Button
									type="button"
									kind="secondary"
									data-ds-toast={words.type}
									data-ds-message={words.message}
									data-ds-passive="true"
									{...(words.undo
										? {
												"data-ds-undo": "catalog-demo-token",
												"data-ds-undo-expires-in-ms": "10000",
												"data-ds-undo-action": "/resort/undo",
											}
										: {})}
								>
									{words.undo
										? "Show a closing toast with Undo"
										: "Show a closing toast"}
									: {words.message}
								</Button>
							) : null,
						);
					})()}
				</div>
				<p class="mt-4 text-sm text-muted">
					Nothing moved and nothing waits ends with no toast: the line just
					goes, and the announcer says “{FINISHED_ANNOUNCEMENT}”
				</p>
				<UseSpec spec={RECHECK_TOAST_SPEC} />
			</Specimen>
			<Specimen
				id="error-pages"
				title="ErrorPage"
				tier="visual"
				components={["ErrorPage"]}
				sentence="The app's own 404 and 500 pages (decision 72, P39 C), drawn inside the Layout so the navigation is there and nobody is stuck: the ledger drawing large, a serif number, one sentence and a way back. The 500 never shows what failed."
			>
				<div class="grid gap-6 lg:grid-cols-2">
					<State label="404: a link that goes nowhere. Go to Home is the way back.">
						<Picture label="The 404 page: the ledger drawing, 404, This page isn't here. and a Go to Home button.">
							<ErrorPage kind="404" />
						</Picture>
					</State>
					<State label="500: a mistake on Tally's side. Try again retries a failed page on its address, or a failed form post on the page the form was on.">
						<Picture label="The 500 page: the ledger drawing, 500, Something went wrong on our side. Nothing you did. Your data is safe; try again in a minute. and the buttons Try again and Go to Home.">
							<ErrorPage kind="500" retryHref="#error-pages" />
						</Picture>
					</State>
					<State label="500 with no page to retry: a form post that sent no usable Referer. Go to Home is the one button.">
						<Picture label="The 500 page with no Try again: the ledger drawing, 500, Something went wrong on our side. Nothing you did. Your data is safe; try again in a minute. and a Go to Home button.">
							<ErrorPage kind="500" />
						</Picture>
					</State>
				</div>
				<p class="max-w-prose text-muted">
					An htmx request that gets a 404 or a 500 swaps nothing in: the page
					stays as it was, so an open sheet stays open with what was typed. The
					404 says "This page isn't here." in the error toast; the 500 says, in
					the same toast, "Couldn't save. Check your connection and try again."
					(or "Couldn't load…" when the request was a GET, such as a filter or
					opening a sheet). A dropped connection says the same.
				</p>
			</Specimen>
			<Specimen
				id="bottom-sheet"
				title="BottomSheet"
				tier="visual"
				components={["BottomSheet"]}
				sentence="A modal over the list (bottom sheet on phones, right-hand panel on desktop) with a dimmed backdrop, closed by Escape, Cancel or the backdrop; without its script, a page region."
			>
				<p>
					It covers the page, so it has a page of its own:{" "}
					<a
						href="/design-system/bottom-sheet"
						class="inline-flex min-h-11 items-center"
					>
						see the bottom sheet
					</a>
					. Opening it plays its motion: it rises from the bottom on a phone and
					slides in from the right at desktop width, its backdrop fading in.
				</p>
				<UseSpec spec={BOTTOM_SHEET_SPEC} />
			</Specimen>
		</Group>
	);
}

/** The keys (#72, decisions 109 and 118): the chip, the ledger, the details in the foot and in More, and the sheet's body. */

const chartWords = (view: NetWorthView) =>
	view.kind === "line"
		? view.description
		: [view.sentence, view.note].filter(Boolean).join(" ");

/** What a picture of Accounts shows, in words, from the same data it draws. */
function describeAccounts() {
	return [
		"Accounts",
		`Net worth ${whole(NET_WORTH_CENTS)}`,
		chartWords(NET_WORTH_VIEWS.rising),
		"Sync now",
		...BANKS.map(
			(b) =>
				`${b.name}, Synced 12 minutes ago: ${b.accounts
					.map(
						(a) =>
							`${a.name} ending in ${a.mask} ${formatCents(a.isLiability ? -a.balanceCents : a.balanceCents)}`,
					)
					.join(
						", ",
					)}${b.needsAttention ? ". Needs attention: sign in again. Fix connection" : ""}`,
		),
		"Link a bank",
	].join(". ");
}

/**
 * The Accounts screen as the app will draw it (round 5 study, spec §8).
 * Sync now carries the app's id in one picture only, so the page has no duplicate id.
 */
export function AccountsSketch({ syncId }: { syncId?: string }) {
	return (
		<>
			<AccountsTop
				netWorthCents={NET_WORTH_CENTS}
				history={NET_WORTH_VIEWS.rising}
				action={
					<div class="mt-4">
						<Button
							id={syncId}
							kind="secondary"
							type="button"
							busyLabel="Syncing…"
						>
							Sync now
						</Button>
					</div>
				}
			/>
			{BANKS.map((b) => (
				<BankGroup
					name={b.name}
					accounts={b.accounts}
					needsAttention={b.needsAttention}
					lastSyncedAt="2026-09-28 11:48:00"
					now={new Date("2026-09-28T12:00:00Z")}
					manageHref="/accounts/1/disconnect"
				/>
			))}
			<Button type="button" class="mt-8">
				Link a bank
			</Button>
		</>
	);
}

export function AccountsGroup() {
	return (
		<Group id="accounts" title="Accounts">
			<Specimen
				id="accounts-screen"
				title="AccountsTop, SyncNow, BankGroup and AccountRow"
				tier="visual"
				components={["AccountsTop", "SyncNow", "BankGroup", "AccountRow"]}
				sentence="The Accounts screen from the round 5 study: Net worth as the serif headline over the net-worth chart (P25 A, below), then accounts grouped by bank, each with a muted Synced … line, and debt shown negative. A bank whose login needs fixing says so in words with an alert icon and offers Fix connection; Manage is a no-JavaScript disclosure containing the secondary Disconnect this bank action; a disconnected bank keeps its accounts and says Disconnected in muted words, with no Synced line, Manage or Fix connection. Link a bank is the primary button. Sync now, a secondary button under the title, syncs every healthy bank at most once a minute; while pending it says Syncing…, success shows a toast of what arrived (N new transactions, Nothing new, or Already synced a moment ago) and refreshes the banks, and failure puts one alert naming the bank above the summary. Fix connection requests a fresh update-mode Plaid Link session when clicked; while pending it is disabled and says Fixing…, success shows a Fixed bank toast and refreshes the banks, and failure puts an alert beside that bank's button. Link a bank requests a secure Plaid Link session and opens it; while a request is pending the button is disabled and says Linking…, success shows a Linked bank toast and refreshes the banks, and failure puts an alert beside the button."
			>
				<State label="A phone's first screen (390×844, less the tab bar)">
					<PhoneFrame
						label={`Accounts on a phone, top to bottom: ${describeAccounts()}`}
					>
						<AccountsSketch syncId="sync-now" />
					</PhoneFrame>
				</State>
				<State label="Desktop">
					<Picture
						label={`Accounts on desktop, top to bottom: ${describeAccounts()}`}
					>
						<AccountsSketch />
					</Picture>
				</State>
				<State label="A disconnected bank, its history kept">
					<div class="max-w-xl">
						<BankGroup
							name="Old Harbor Bank"
							accounts={[CHECKING]}
							disconnected
							manageHref="/accounts/1/disconnect"
						/>
					</div>
				</State>
				<State label="AccountRow on its own: a bank account, and a credit card whose debt shows negative">
					<ul class="max-w-xl divide-y divide-rule">
						<AccountRow {...CHECKING} />
						<AccountRow {...CREDIT_CARD} />
					</ul>
				</State>
			</Specimen>
			<Specimen
				id="apple-card-group"
				title="AppleCardGroup"
				tier="visual"
				components={["AppleCardGroup", "FileField", "AppleCardSheet"]}
				sentence="Apple Card's group on Accounts, drawn as a bank's group is (P141 B, spec §8.10): its name, “Updated through Oct 18” (or “Removed”), one row with the card icon and its balance, the Upload button under it and Manage holding Remove Apple Card. With no balance counting, the row has no amount, and a line says the card isn't in net worth yet."
			>
				<State label="With a balance: “Balance as of Oct 18”, the owed amount drawn as a card's balance">
					<div class="max-w-xl">
						<AppleCardGroup
							card={{
								balanceCents: 124018,
								balanceOn: "2026-10-18",
								through: "2026-10-18",
								removed: false,
							}}
							today="2026-10-21"
						/>
					</div>
				</State>
				<State label="Before the first upload: no card yet, so only the buttons row is drawn, with the error region under it">
					<div class="max-w-xl">
						<div class="mt-8 flex flex-wrap items-center gap-3">
							<LinkBankButton />
							<Button
								kind="secondary"
								href="/accounts/apple-card"
								{...sheetAttrs("/accounts/apple-card")}
							>
								Add Apple Card
							</Button>
						</div>
						<LinkBankError />
					</div>
				</State>
				<State label="No balance yet: no amount, and the line says it isn't in net worth">
					<div class="max-w-xl">
						<AppleCardGroup
							card={{
								balanceCents: 0,
								balanceOn: null,
								through: "2026-10-18",
								removed: false,
							}}
							today="2026-10-21"
						/>
					</div>
				</State>
				<State label="Removed: “Removed” in place of the date, no amount, no Upload and no Manage">
					<div class="max-w-xl">
						<AppleCardGroup
							card={{
								balanceCents: 124018,
								balanceOn: null,
								through: "2026-10-18",
								removed: true,
							}}
							today="2026-10-21"
						/>
					</div>
				</State>
				<State label="The demo: the same group, with no Manage">
					<div class="max-w-xl">
						<AppleCardGroup
							card={{
								balanceCents: 124018,
								balanceOn: "2026-09-22",
								through: "2026-09-22",
								removed: false,
							}}
							today="2026-09-22"
							demo
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="file-field"
				title="FileField"
				tier="visual"
				components={["FileField"]}
				sentence="A labeled file input for an upload (Apple Card's CSV, and receipts' file later), built on FormField: its label, its hint, then its error in role=alert, with a 44px file button that takes only the page's tokens."
			>
				<State label="Empty, with its hint">
					<div class="max-w-xl">
						<FileField
							id="ds-apple-card-file"
							name="file"
							label="Apple Card file (CSV)"
							hint="On card.apple.com or in Wallet: Export Transactions, pick the dates, then CSV."
						/>
					</div>
				</State>
				<State label="With an error under it, in role=alert">
					<div class="max-w-xl">
						<FileField
							id="ds-apple-card-file-error"
							name="file"
							label="Apple Card file (CSV)"
							hint="On card.apple.com or in Wallet: Export Transactions, pick the dates, then CSV."
							error="This isn't an Apple Card CSV. In Wallet or on card.apple.com, choose Export Transactions and pick CSV."
						/>
					</div>
				</State>
				<UseSpec spec={FILE_FIELD_SPEC} />
			</Specimen>
			<Specimen
				id="apple-card-sheet"
				title="AppleCardSheet"
				tier="visual"
				components={["AppleCardSheet"]}
				sentence="The sheet that uploads Apple Card's file and balance (P141 B, spec §8.10): the card icon and title, the intro, the file field, the balance field, then Cancel and the submit. Drawn inert, as Savings' sheet is, so no field can take focus here."
			>
				<State label="Before the first upload, with no balance counting yet">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-empty"
							today="2026-10-21"
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="With a balance counting: its hint names the day of the balance it keeps">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-balance"
							today="2026-10-21"
							balance="1,240.18"
							balanceOn="2026-10-18"
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: no file chosen">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-no-file"
							today="2026-10-21"
							fileError="Choose the CSV file Apple exported."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: the size gate couldn't tell the request's size, so the file is asked for again">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-size"
							today="2026-10-21"
							fileError="Tally couldn't tell how big this file is. Try the upload again."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: the file is over 1 MB">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-too-big"
							today="2026-10-21"
							fileError="This file is over 1 MB. An Apple Card CSV is far smaller, so check it's the right file."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: not Apple's file">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-not-apple"
							today="2026-10-21"
							fileError="This isn't an Apple Card CSV. In Wallet or on card.apple.com, choose Export Transactions and pick CSV."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: a row that can't be read, which names the row">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-bad-row"
							today="2026-10-21"
							fileError="Row 14's amount can't be read. Nothing was added."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: no bank linked yet, so Tally's history has no start">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-no-bank"
							today="2026-10-21"
							fileError="Link a bank first. Tally's history starts with your bank's."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Error: a balance that can't be read, under its field">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-bad-balance"
							today="2026-10-21"
							balance="12.3.4"
							balanceOn="2026-10-18"
							balanceError="Enter the balance as dollars, like 1,240.18, or with a minus for a credit."
							focus="balance"
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="Both wrong: both errors show, and focus goes to the file">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-both"
							today="2026-10-21"
							fileError="Choose the CSV file Apple exported."
							balance="12.3.4"
							balanceError="Enter the balance as dollars, like 1,240.18, or with a minus for a credit."
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<State label="The demo: no file and no balance field, and the submit adds the sample">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<AppleCardSheet
							id="ds-apple-card-demo"
							demo
							today="2026-09-22"
							closeHref="/accounts?focus=apple-card"
							closeAttrs={APPLE_CARD_CLOSE_ATTRS}
						/>
					</div>
				</State>
				<UseSpec spec={APPLE_CARD_SHEET_SPEC} />
			</Specimen>
			<Specimen
				id="apple-card-remove"
				title="AppleCardRemove"
				tier="visual"
				components={["AppleCardRemove"]}
				sentence="Remove Apple Card's page (spec §8.10), drawn as Disconnect's is: its heading, one sentence on how many transactions stay, the chip that also deletes them with its hint, then Remove and Cancel. A failed remove draws the page again with its words in role=alert. Drawn inert, so the form posts nowhere here."
			>
				<State label="Keeping the rows, twelve transactions stay: the box unticked">
					<div inert class="max-w-xl">
						<AppleCardRemove id="ds-apple-card-remove-twelve" count={12} />
					</div>
				</State>
				<State label="One transaction stays, in the singular">
					<div inert class="max-w-xl">
						<AppleCardRemove id="ds-apple-card-remove-one" count={1} />
					</div>
				</State>
				<State label="Also deleting them: the box ticked, so the card's transactions go with it">
					<div inert class="max-w-xl">
						<AppleCardRemove
							id="ds-apple-card-remove-ticked"
							count={12}
							deleteHistory
						/>
					</div>
				</State>
				<State label="A failed remove: the page again, with its words in role=alert above the form">
					<div inert class="max-w-xl">
						<AppleCardRemove
							id="ds-apple-card-remove-failed"
							count={12}
							deleteHistory
							error="Couldn't remove Apple Card. Try again."
						/>
					</div>
				</State>
				<UseSpec spec={APPLE_CARD_REMOVE_SPEC} />
			</Specimen>
			<Specimen
				id="net-worth-chart"
				title="NetWorthChart"
				tier="visual"
				components={["NetWorthChart"]}
				sentence="The line under Accounts' headline (P25 A, P26 A, P31). Code writes the change in a sentence in the status sentence's voice (Up $3,600 since May., Down $1,200 since May., or No change since May.; a history that began this month names the day, Up $120 since Oct 1.) followed by a terracotta Why? that goes to the Net worth section of How Tally works, then one server-drawn line through the last 6 months of net worth on the ledger rules, with its first and last day under it in muted words (May, Today). It has no amounts, axis or hover: the headline and the sentence carry the numbers, and the picture is an SVG with a text alternative that says the same in dollars. Net worth is every account's balance with debt subtracted, leaving out the Cash account and disconnected banks, read from one balance a day recorded when a sync refreshes balances; each counted account counts from its first balance, so the line keeps its past months and steps on the day an account is added, down for a card's balance owed and up for a bank's cash; the sentence names it after the change, as in “Up $2,360 since May. You added Apple Card on Oct 1.” or “You linked Wells Fargo on Oct 1.”; an account with no balance yet is left out of the line until its first one, so until then the line can end apart from the headline, and it meets the headline once every account has one. Under two days of balances it is the five empty rules with a sentence and a note on when the chart starts (as P31 drew it). There is nothing to tap: a sync redraws it with the rest of Accounts, and the sync's toast is what is announced. Account rows keep today's balance only."
			>
				<State label="Six months, up (P25 A), at a phone's width">
					<div class="w-[358px] max-w-full">
						<Picture
							label={`Net worth chart on a phone: ${chartWords(NET_WORTH_VIEWS.rising)}`}
						>
							<NetWorthChart view={NET_WORTH_VIEWS.rising} />
						</Picture>
					</div>
				</State>
				<State label="The same on desktop: the line stretches to the page's width, and its strokes and dot stay the same size">
					<Picture
						label={`Net worth chart on desktop: ${chartWords(NET_WORTH_VIEWS.rising)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.rising} />
					</Picture>
				</State>
				<State label="Six months, down">
					<Picture
						label={`Net worth chart: ${chartWords(NET_WORTH_VIEWS.falling)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.falling} />
					</Picture>
				</State>
				<State label="A history that began this month: the line starts on a day">
					<Picture
						label={`Net worth chart: ${chartWords(NET_WORTH_VIEWS.startedThisMonth)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.startedThisMonth} />
					</Picture>
				</State>
				<State label="The first day (P31): when the chart starts">
					<Picture
						label={`Net worth chart: ${chartWords(NET_WORTH_VIEWS.firstDay)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.firstDay} />
					</Picture>
				</State>
				<State label="An account added: Apple Card's balance owed steps the line down on its first day, and the sentence names it">
					<Picture
						label={`Net worth chart: ${chartWords(NET_WORTH_VIEWS.cardAdded)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.cardAdded} />
					</Picture>
				</State>
				<State label="A bank linked: its cash steps the line up">
					<Picture
						label={`Net worth chart: ${chartWords(NET_WORTH_VIEWS.bankLinked)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.bankLinked} />
					</Picture>
				</State>
				<State label="Before any balance is recorded">
					<Picture
						label={`Net worth chart: ${chartWords(NET_WORTH_VIEWS.none)}`}
					>
						<NetWorthChart view={NET_WORTH_VIEWS.none} />
					</Picture>
				</State>
			</Specimen>
		</Group>
	);
}

// ---------------------------------------------------------------------------------------------
// Trends (spec §8.3; P23 D, P24 A, P31, P33 A): every part drawn from the same page the app builds.

/** The catalog's full Trends sample, narrowed: a sample that isn't a full page is a mistake here. */

export function SettingsGroup() {
	// The server's own words for an empty name, so the catalog can't drift from what Settings says.
	const blank = parseCategory(nameForm(""), [], null);

	return (
		<Group id="settings" title="Settings">
			<Specimen
				id="settings-contents"
				title="Settings contents page"
				tier="visual"
				components={["SettingsContents", "ContentsList", "Band"]}
				sentence="Settings is a short contents page drawn like More (P122 A, decision 120): each section's icon, its name, what it holds and a live count on a dotted leader, with the suggestions Band above the list. Each row opens its own page."
			>
				<State label="The demo's counts, with five suggestions to check">
					<SettingsContents
						waiting={5}
						places={settingsPlaces({
							categories: { count: 7, budgetCents: 394000 },
							merchants: 3,
							learned: 4,
							zone: "America/New_York",
							bankEmailsOn: true,
							people: 0,
							aiOff: 0,
							sorted: 23,
							month: "2026-10",
						})}
					/>
				</State>
				<State label="Some switches off, two people, and no suggestions waiting">
					<SettingsContents
						waiting={0}
						places={settingsPlaces({
							categories: { count: 1, budgetCents: null },
							merchants: 1,
							learned: 0,
							zone: "America/Chicago",
							bankEmailsOn: false,
							people: 2,
							aiOff: 2,
							sorted: 1,
							month: "2026-10",
						})}
					/>
				</State>
			</Specimen>
			<Specimen
				id="settings-subpage"
				title="Settings subpage head"
				tier="visual"
				components={["SubpageHead", "Switch"]}
				sentence="Each Settings section is its own page: Settings is the first link, in reading order, then the section's name as the one h1 and its content. A switch in it saves when flipped (decision 120)."
			>
				<State label="Household, with the bank sign-in emails switch just flipped on">
					<SubpageHead title="Household" titleId="catalog-household-title" />
					<div inert class="mt-4">
						<Switch
							id="catalog-emails-switch"
							name="enabled"
							label="Bank sign-in emails"
							checked
							autofocus
						/>
					</div>
				</State>
				<State label="Categories">
					<SubpageHead title="Categories" titleId="catalog-categories-title" />
				</State>
				<State label="AI suggestions">
					<SubpageHead
						title="AI suggestions"
						titleId="catalog-ai-suggestions-title"
					/>
				</State>
				<State label="Your data">
					<SubpageHead title="Your data" titleId="catalog-your-data-title" />
				</State>
			</Specimen>
			<Specimen
				id="reconnect-reminders"
				title="Bank sign-in emails"
				tier="visual"
				components={["BankSignInEmails", "TimeZoneRow", "Switch", "Button"]}
				sentence="Under Household, after the time zone: one household switch, the people it goes to as round initials, and a “Who gets them” disclosure listing each address with Remove."
			>
				<State label="On, three people">
					<div inert class="max-w-3xl border-t border-rule">
						<TimeZoneRow
							id="catalog-time-zone"
							zone="America/New_York"
							action="#"
							back="#"
							backSwap="#"
						/>
						<BankSignInEmails
							on
							recipients={[
								"alex@example.com",
								"sam@example.com",
								"jo@example.com",
							]}
							open
							action="#"
						/>
					</div>
				</State>
				<UseSpec spec={SWITCH_SPEC} />
			</Specimen>
			<Specimen
				id="merchant-rules-list"
				title="Merchant rules"
				tier="visual"
				components={["MerchantRules"]}
				sentence="One place for what Tally does on its own and what it won't suggest. The merchant list is A to Z, with search above 20 merchants."
			>
				<State label="More than 20 merchants · search and count">
					<MerchantRules
						id="catalog-merchant-rules"
						head={
							<SubpageHead
								title="Tally's rules"
								titleId="catalog-merchant-rules-title"
							/>
						}
						today="2026-10-10"
						total={34}
						rules={[
							{
								merchantKey: "COSTCO",
								merchant: "Costco",
								categoryId: 1,
								category: "Groceries",
								icon: "groceries",
								color: "cat-blue",
								archived: false,
								transactions: 23,
							},
						]}
					/>
				</State>
			</Specimen>
			<Specimen
				id="learned-lines"
				title="What Tally has learned"
				tier="visual"
				components={["LearnedPage", "EmptyState", "Button"]}
				sentence="Settings' page of what Tally learned from answers (decisions 162 and 163): an intro, then one bordered line for each text and the category a person chose, with its count and a quiet Forget. A text that isn't vague also has Change, which opens in place into its category select, the sentence “From now on … goes here every time.”, Save and Cancel. A line a rule made says Your rule. Forget undoes within ten seconds. Empty, it says Nothing yet."
			>
				<State label="Four lines, one with a long unbroken name, one a rule">
					<div inert>
						<LearnedPage
							id="catalog-learned-lines"
							titleId="catalog-learned-lines-title"
							categories={[
								{ id: 40, name: "Books & audio" },
								{ id: 11, name: "Entertainment" },
								{ id: 1, name: "Groceries" },
							]}
							lines={[
								{
									cleanedText: "audible",
									name: "Audible",
									categoryId: 40,
									categoryName: "Books & audio",
									icon: "entertainment",
									color: "cat-plum",
									answers: 3,
									vague: false,
								},
								{
									cleanedText: "apple.com/bill",
									name: "Apple.com/bill",
									categoryId: 11,
									categoryName: "Entertainment",
									icon: "entertainment",
									color: "cat-blue",
									answers: 2,
									vague: true,
								},
								{
									cleanedText: "netflix.com",
									name: "Netflix.com",
									categoryId: 11,
									categoryName: "Entertainment",
									icon: "entertainment",
									color: "cat-blue",
									answers: 1,
									vague: false,
									rule: true,
								},
								{
									cleanedText: "supercalifragilisticexpialidociousmerchantname",
									name: "Supercalifragilisticexpialidociousmerchantname",
									categoryId: 11,
									categoryName: "Entertainment",
									icon: "entertainment",
									color: "cat-blue",
									answers: 4,
									vague: false,
								},
							]}
						/>
					</div>
				</State>
				<State label="Change open on a line, its select on the line's category">
					<div inert>
						<LearnedPage
							id="catalog-learned-change"
							titleId="catalog-learned-change-title"
							change={{ cleanedText: "audible" }}
							categories={[
								{ id: 40, name: "Books & audio" },
								{ id: 11, name: "Entertainment" },
								{ id: 1, name: "Groceries" },
							]}
							lines={[
								{
									cleanedText: "audible",
									name: "Audible",
									categoryId: 40,
									categoryName: "Books & audio",
									icon: "books",
									color: "cat-plum",
									answers: 3,
									vague: false,
								},
								{
									cleanedText: "apple.com/bill",
									name: "Apple.com/bill",
									categoryId: 11,
									categoryName: "Entertainment",
									icon: "entertainment",
									color: "cat-blue",
									answers: 2,
									vague: true,
								},
							]}
						/>
					</div>
				</State>
				<State label="Change refused: the line stays open with the alert">
					<div inert>
						<LearnedPage
							id="catalog-learned-change-error"
							titleId="catalog-learned-change-error-title"
							change={{
								cleanedText: "audible",
								error: "Choose a category.",
							}}
							categories={[
								{ id: 40, name: "Books & audio" },
								{ id: 11, name: "Entertainment" },
								{ id: 1, name: "Groceries" },
							]}
							lines={[
								{
									cleanedText: "audible",
									name: "Audible",
									categoryId: 40,
									categoryName: "Books & audio",
									icon: "books",
									color: "cat-plum",
									answers: 3,
									vague: false,
								},
							]}
						/>
					</div>
				</State>
				<State label="Nothing yet">
					<div inert>
						<LearnedPage
							id="catalog-learned-empty"
							titleId="catalog-learned-empty-title"
							lines={[]}
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="ai-tally"
				title="What AI did"
				tier="visual"
				components={["AiTally", "WhyLink"]}
				sentence="The tally under the AI suggestions switches: a muted “In October”, three short lines and a Why?. A switched-off feature keeps its line, in muted words, so the lines never change shape."
			>
				<State label="This month, every feature on">
					<div class="max-w-xl">
						<AiTally
							tally={{
								month: "2026-10",
								sorted: 84,
								changed: 5,
								named: 12,
								paychecks: 2,
							}}
							switches={{ names: true, categories: true, income: true }}
						/>
					</div>
				</State>
				<State label="Paychecks switched off: its line says Paychecks · Off">
					<div class="max-w-xl">
						<AiTally
							tally={{
								month: "2026-10",
								sorted: 84,
								changed: 5,
								named: 12,
								paychecks: 2,
							}}
							switches={{ names: true, categories: true, income: false }}
						/>
					</div>
				</State>
				<State label="Names switched off: its line says Suggest store names · Off">
					<div class="max-w-xl">
						<AiTally
							tally={{
								month: "2026-10",
								sorted: 84,
								changed: 5,
								named: 12,
								paychecks: 2,
							}}
							switches={{ names: false, categories: true, income: true }}
						/>
					</div>
				</State>
				<State label="Early in a month with nothing yet: last month's, labelled with its name">
					<div class="max-w-xl">
						<AiTally
							tally={{
								month: "2026-09",
								sorted: 61,
								changed: 3,
								named: 4,
								paychecks: 1,
							}}
							switches={{ names: true, categories: true, income: true }}
						/>
					</div>
				</State>
				<State label="No AI work yet: every line is zero">
					<div class="max-w-xl">
						<AiTally
							tally={{
								month: "2026-10",
								sorted: 0,
								changed: 0,
								named: 0,
								paychecks: 0,
							}}
							switches={{ names: true, categories: true, income: true }}
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="category-row"
				title="CategoryRow"
				tier="visual"
				components={["CategoryRow", "AddCategoryRow", "TextInput", "Button"]}
				sentence="Settings' category list: a closed row shows its icon, name and this month's budget, or No budget. Open, it shows its Name field, Save, Cancel and Archive, and the moves, with Move up off the first row and Move down off the last. A name left empty says so in words, and Add category opens at the end of the list. A category its rename just saved holds the pencil tick in its chevron's place for the toast's stay (P119 A, #71)."
			>
				<State label="Closed: one with a budget, one with No budget">
					<div inert class="max-w-3xl border-t border-rule">
						<CategoryRow
							category={{
								id: 11,
								name: "Groceries",
								icon: "groceries",
								color: "cat-blue",
								budgetCents: 70000,
							}}
							first
							last={false}
							open={false}
							focus={false}
						/>
						<CategoryRow
							category={{
								id: 12,
								name: "Household",
								icon: "household",
								color: "cat-plum",
								budgetCents: null,
							}}
							first={false}
							last
							open={false}
							focus={false}
						/>
					</div>
				</State>
				<State label="First row open: no Move up">
					<div inert class="max-w-3xl border-t border-rule">
						<CategoryRow
							category={{
								id: 21,
								name: "Groceries",
								icon: "groceries",
								color: "cat-blue",
								budgetCents: 70000,
							}}
							first
							last={false}
							open
							focus={false}
						/>
					</div>
				</State>
				<State label="Last row open: no Move down">
					<div inert class="max-w-3xl border-t border-rule">
						<CategoryRow
							category={{
								id: 31,
								name: "Household",
								icon: "household",
								color: "cat-plum",
								budgetCents: null,
							}}
							first={false}
							last
							open
							focus={false}
						/>
					</div>
				</State>
				<State label="A name left empty: the row stays open and says why">
					<div inert class="max-w-3xl border-t border-rule">
						<CategoryRow
							category={{
								id: 41,
								name: "Rent",
								icon: "household",
								color: "cat-blue",
								budgetCents: 150000,
							}}
							first={false}
							last={false}
							open
							focus={false}
							values={{ name: "" }}
							errors={blank.ok ? {} : blank.errors}
						/>
					</div>
				</State>
				<State label="Add category open">
					<div inert class="max-w-3xl border-t border-rule">
						<AddCategoryRow open />
					</div>
				</State>
				<State label="Saved, held still: the pencil tick in the chevron's place, as the toast stays (P119 A)">
					<div inert class="max-w-3xl border-t border-rule">
						<CategoryRow
							category={{
								id: 51,
								name: "Groceries",
								icon: "groceries",
								color: "cat-blue",
								budgetCents: 70000,
							}}
							first
							last={false}
							open={false}
							focus={false}
							saved="held"
						/>
					</div>
				</State>
			</Specimen>
		</Group>
	);
}
