// Shows HX-Trigger "toast" messages and speaks "announce" messages to screen readers.
// Text only (textContent), never HTML.
// A request that fails says so too (spec §8.5, decision 72): see the htmx error listeners below. A switch whose
// auto-save fails goes back to how the page drew it, when its form carries data-switches-revert.
(() => {
	// Keep <details open> state intact across Idiomorph morph swaps (#661, #1191).
	if (globalThis.Idiomorph?.defaults?.callbacks) {
		const prevBeforeAttr =
			globalThis.Idiomorph.defaults.callbacks.beforeAttributeUpdated;
		globalThis.Idiomorph.defaults.callbacks.beforeAttributeUpdated = (
			attributeName,
			node,
			mutationType,
		) => {
			if (
				attributeName === "open" &&
				(node?.localName === "details" || node?.tagName === "DETAILS")
			) {
				return false;
			}
			return prevBeforeAttr?.(attributeName, node, mutationType);
		};
	}
	const DISPLAY_MS = 4000;
	// Settle swaps synchronously so [autofocus] and htmx:afterSettle run immediately (no .htmx-settling delay).
	if (globalThis.htmx?.config) globalThis.htmx.config.defaultSettleDelay = 0;

	// Work around idiomorph@0.8.0's isInlineSwap bug: createMorphConfig("innerHTML") returns undefined, so
	// `config?.morphStyle == null` wrongly returned true for non-morph swaps and nested OOB innerHTML targets.
	if (globalThis.htmx?.defineExtension && globalThis.Idiomorph) {
		globalThis.htmx.defineExtension("morph", {
			isInlineSwap(swapStyle) {
				return swapStyle === "morph" || swapStyle === "morph:outerHTML";
			},
			handleSwap(swapStyle, target, fragment) {
				if (swapStyle === "morph" || swapStyle === "morph:outerHTML") {
					return globalThis.Idiomorph.morph(target, fragment.children, {
						morphStyle: "outerHTML",
					});
				}
				if (swapStyle === "morph:innerHTML") {
					return globalThis.Idiomorph.morph(target, fragment.children, {
						morphStyle: "innerHTML",
					});
				}
			},
		});
	}

	// Work around htmx 2's hx-sync="...:replace" bug (#471): htmx:abort aborts the active xhr without clearing
	// queuedRequests first, so xhr.onabort's endRequestLock() immediately starts a stale queued request (e.g. a
	// count) and steals the lock before the replacing request runs. Clear queuedRequests in the capture phase
	// right before htmx's bubble listener aborts the active xhr (Node's EventTarget in unit tests lacks capture).
	const clearQueuedOnAbort = (event) => {
		const elt = event.detail?.elt ?? event.target;
		const data = elt?.["htmx-internal-data"];

		if (data?.queuedRequests) data.queuedRequests = [];
	};
	try {
		document.addEventListener("htmx:abort", clearQueuedOnAbort, true);
	} catch {
		document.addEventListener("htmx:abort", clearQueuedOnAbort);
	}

	// Work around htmx 2 losing SubmitEvent.submitter on queued form submits (#674): when an earlier queued
	// swap moves focus (focusout clears lastButtonClicked), htmx's getInputValues drops the submitter's name/value.
	// Restore the clicked submitter's parameter in htmx:configRequest if it isn't already present.
	document.addEventListener("htmx:configRequest", (event) => {
		const submitter = event.detail?.triggeringEvent?.submitter;
		const name = submitter?.getAttribute?.("name");

		if (
			name &&
			event.detail?.parameters &&
			event.detail.parameters[name] === undefined
		)
			event.detail.parameters[name] = submitter.value ?? "";
	});
	// The longest an Undo stays open, as src/undo.ts says it (test/undo-window.test.ts checks they match). The server
	// sends the time left; this only keeps a wrong header from holding a toast open longer than the window.
	const UNDO_MAX_MS = 10_000;
	const SVG_NS = "http://www.w3.org/2000/svg";
	const COULDNT_SAVE = "Couldn't save. Check your connection and try again.";
	const COULDNT_LOAD = "Couldn't load. Check your connection and try again.";

	// The alert icon from src/views/icons.tsx (test/toast-js.test.ts checks they match).
	const ALERT_PATHS = [
		"m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
		"M12 9v4",
		"M12 17h.01",
	];

	// An error is never colour alone: the alert icon, in the over token, comes before the words.
	function alertIcon() {
		const icon = document.createElement("span");
		icon.className = "shrink-0 text-over";
		const svg = document.createElementNS(SVG_NS, "svg");
		svg.setAttribute("class", "size-5");
		svg.setAttribute("viewBox", "0 0 24 24");
		svg.setAttribute("fill", "none");
		svg.setAttribute("stroke", "currentColor");
		svg.setAttribute("stroke-width", "1.75");
		svg.setAttribute("stroke-linecap", "round");
		svg.setAttribute("stroke-linejoin", "round");
		svg.setAttribute("aria-hidden", "true");

		for (const d of ALERT_PATHS) {
			const path = document.createElementNS(SVG_NS, "path");
			path.setAttribute("d", d);
			svg.append(path);
		}

		icon.append(svg);

		return icon;
	}

	// The Undo toasts on screen, each with the token its Undo posts. A newer plain or error toast never removes
	// one of them early; only an Undo's answer ends the one it answers (undoDone, below).
	const undoToasts = new WeakMap();
	// Each Undo form's button and toast, so a failed Undo request can turn its button back on while its
	// toast is still up (the error toast says to try again).
	const undoButtons = new WeakMap();

	// Toasts clear Select mode's action bar by its measured height, set on #toasts. (The toasts' own
	// height goes on the root element instead: see measureToasts.) htmx fires HX-Trigger before
	// swapping, and measures again on resize. The observer's callback only
	// measures again: calling observe() there would repeat its first notification every frame.
	function measureSelectionBar() {
		const region = document.getElementById("toasts");

		if (!region) return;
		const bar = document.getElementById("selection-bar");

		if (bar)
			region.style.setProperty(
				"--selection-bar-height",
				`${bar.offsetHeight}px`,
			);
		else region.style.removeProperty("--selection-bar-height");
	}

	// The bar wraps to more rows on a narrow phone, and rotating a phone changes its width.
	const barSize =
		typeof ResizeObserver === "function"
			? new ResizeObserver(measureSelectionBar)
			: null;

	// A phone sheet leaves room above it for the toasts on screen: app.css's --toast-top-room reads
	// --toasts-height from the root element, so the height is set there, not on #toasts or the body.
	// It's removed when no toast shows, and the sheet keeps its floor.
	function measureToasts() {
		const region = document.getElementById("toasts");

		if (!region) return;

		if (region.children.length)
			document.documentElement.style.setProperty(
				"--toasts-height",
				`${region.offsetHeight}px`,
			);
		else document.documentElement.style.removeProperty("--toasts-height");
	}

	// Toasts wrap to more lines when they're long, and rotating a phone changes their width. This is a
	// second observer, not barSize, since barSize is disconnected on every toast. Each observer follows
	// the node on the page now: a body swap or a history restore replaces #toasts, and a list change can
	// swap in a new Select bar. The callback only measures again, since calling observe() there would
	// repeat its first notification every frame.
	const toastsSize =
		typeof ResizeObserver === "function"
			? new ResizeObserver(measureToasts)
			: null;

	// The heading that takes focus when a toast hands it back. While a sheet is open the page behind it is inert,
	// so the sheet's own title takes it (its heading, not its first control: sheet.js's Tab goes on from the heading
	// to the sheet's first stop). With no sheet, the Transactions heading takes it (every Transactions page has one,
	// the first-visit page too), and a page without it, a bill's page, takes focus on its own page-title.
	function focusHeading() {
		// The open sheet is the first one with no inert ancestor: a drawing (the catalog's) sits inside one.
		const sheet = [...document.querySelectorAll("section[data-sheet]")].find(
			(node) => !node.closest("[inert]"),
		);

		const heading =
			(sheet &&
				document.getElementById(sheet.getAttribute("aria-labelledby"))) ??
			document.getElementById("transactions-title") ??
			document.getElementById("page-title");

		if (heading) {
			if (!heading.hasAttribute("tabindex"))
				heading.setAttribute("tabindex", "-1");
			heading.focus();
		}
	}

	// Focus is on nothing: a disabled Undo button drops it to the body.
	function focusLost() {
		const active = document.activeElement;

		return !active || active === document.body;
	}

	// Takes a toast off the page. Focus on the toast would be lost with it, so the heading takes it (focusHeading: the
	// open sheet's title, while a sheet is open). `lostToo` also counts focus on nothing: an Undo's answer (undoDone: a
	// restore's, or a cash or bill Undo's refusal) uses it.
	// A timer doesn't, since it would scroll the page to the heading when focus is only on the body. An answer or a
	// failure that arrives after the time has run out still moves focus left on nothing to the heading (onToast's
	// undoDone block and failed()).
	function takeOffPage(toast, lostToo = false) {
		if (toast.contains(document.activeElement) || (lostToo && focusLost()))
			focusHeading();
		endMarks(toast);
		toast.remove();
		measureToasts();
	}

	// The toast the last "toast" event made. failed() reads it straight after dispatching, since the
	// event is synchronous.
	let lastToast = null;
	// A saved row's mark (P119 A, #71, #597) belongs to one toast, the toast of the save that gave it. A reply's marks go
	// to the toast its own HX-Trigger made, which htmx sends just before that reply's swap and htmx:afterRequest. So each mark
	// belongs to the reply whose swap drew it, and a mark no reply drew goes to the next toast. A reply that sends no
	// toast gives its marks to none, and they stay until the CSS hides .saved-tick by itself. A plain or error
	// toast ends the marks of the plain toasts it replaces; an Undo toast is never replaced early, so its mark runs its
	// own ten seconds, and a later toast leaves it alone. The Likely sheet's close morphs its row back to the mark, but
	// that row's toast is gone by then (endedMarks), so htmx's afterRequest strips the mark before anything paints it. That
	// strip is unchanged. A reply's own mark is a new node, never in endedMarks, so it stays.
	const SAVED_ROWS = ".row-saved, .row-saved-undo";
	const savedRows = () => document.querySelectorAll(SAVED_ROWS);
	const markOwner = new WeakMap();
	const toastMarks = new WeakMap();
	const endedMarks = new WeakSet();
	// The marks each reply's swaps drew (keyed by xhr), and every mark a reply drew. turnToast
	// is the toast the "toast" event just made, for as long as that htmx run lasts (a microtask clears it).
	const replyMarks = new WeakMap();
	const drawnMarks = new WeakSet();
	let turnToast = null;
	let turnUndoButton = null;
	let turnUndoDone = false;

	// Ends the marks a toast owns when it goes. The owner check matters: a replaced toast's late timer must not strip a
	// row a newer toast has claimed.
	function endMarks(toast) {
		const rows = toastMarks.get(toast);

		if (!rows) return;
		toastMarks.delete(toast);

		for (const row of rows) {
			if (markOwner.get(row) !== toast) continue;
			row.classList.remove("row-saved", "row-saved-undo");
			markOwner.delete(row);
			endedMarks.add(row);
		}
	}

	function collectMarks(event) {
		const xhr = event.detail?.xhr;

		if (!xhr) return;
		const root =
			event.target?.nodeType === 1 ? event.target : event.detail?.target;

		if (root?.nodeType !== 1) return;
		const rows = replyMarks.get(xhr) ?? [];
		replyMarks.set(xhr, rows);

		// A text node has no marks. An element's own mark, and every mark inside it, is drawn by this reply.
		const marked = [...root.querySelectorAll(SAVED_ROWS)];

		if (root.matches(SAVED_ROWS)) marked.unshift(root);

		for (const row of marked) {
			if (!rows.includes(row)) rows.push(row);
			drawnMarks.add(row);
		}
	}
	document.addEventListener("htmx:afterSwap", collectMarks);
	document.addEventListener("htmx:afterSettle", collectMarks);
	document.addEventListener("htmx:afterRequest", (event) => {
		const xhr = event.detail?.xhr;
		// The reply's marks go to the toast its trigger made, when its run made one. A reply with no toast hands over none.
		const rows = xhr ? replyMarks.get(xhr) : undefined;

		if (xhr) replyMarks.delete(xhr);

		if (rows && turnToast)
			for (const row of rows) {
				markOwner.set(row, turnToast);
				endedMarks.delete(row);
				toastMarks.get(turnToast)?.push(row);
			}

		if (turnToast) {
			measureSelectionBar();
			barSize?.disconnect();
			const bar = document.getElementById("selection-bar");

			if (bar) barSize?.observe(bar);

			if (turnUndoButton?.isConnected && !turnUndoButton.disabled)
				turnUndoButton.focus();
			else if (turnUndoDone && focusLost()) focusHeading();
		}

		for (const row of savedRows())
			if (endedMarks.has(row))
				row.classList.remove("row-saved", "row-saved-undo");
	});

	// An Undo's back address: this page's own, without keys. A toast made while the keys sheet is open has ?keys in its
	// address, and an Undo pressed after the sheet closed would push that address with no sheet open (#704).
	function backAddress() {
		const query = new URLSearchParams(location.search);
		query.delete("keys");
		const search = query.toString();

		return location.pathname + (search ? `?${search}` : "");
	}

	// Both events are heard on document. htmx sends each HX-Trigger event from its request's element, or from
	// document once that element has left the page: an Undo form whose toast ends during the restore's own
	// triggers (#397). plaid-link.js sends announce from the body, and it bubbles up to document.
	const onToast = (event) => {
		const {
			message,
			type = "success",
			undo,
			undoExpiresInMs,
			undoDone,
			// Where the Undo posts: the cash-delete Undo unless the toast names another (a Not this one's, #340).
			undoAction = "/transactions/undo-cash-delete",
			// A passive Undo toast came from a background poll (the re-check's closing toast, #821): it never takes focus.
			passive = false,
			// The element the Undo's answer redraws: #page unless the toast names the page it was shown on (#842 round 2).
			undoTarget = "#page",
		} = event.detail ?? {};

		if (!message) return;

		if (undo && !(undoExpiresInMs > 0)) return;
		const toast = document.createElement("div");
		lastToast = toast;
		turnToast = toast;
		turnUndoButton = null;
		turnUndoDone = Boolean(undoDone);
		queueMicrotask(() => {
			if (turnToast === toast) {
				turnToast = null;
				turnUndoButton = null;
				turnUndoDone = false;
			}
		});
		// Marks no reply drew and no toast owns are taken here, such as a mark on the page as it loaded. A mark a reply drew
		// waits for that reply's own toast, which takes it in the finally listener above.
		const rows = [];

		for (const row of savedRows()) {
			if (markOwner.has(row) || drawnMarks.has(row)) continue;
			markOwner.set(row, toast);
			endedMarks.delete(row);
			rows.push(row);
		}

		toastMarks.set(toast, rows);
		// An Undo toast's button, focused once the toast is on the page (see the undo block below).
		let undoButton = null;
		toast.className = `${undo ? "undo-toast " : ""}min-w-0 max-w-full wrap-anywhere rounded-control border border-rule bg-paper px-4 py-3 text-sm text-ink shadow-sm`;
		toast.setAttribute("role", type === "error" ? "alert" : "status");

		if (type === "error") {
			toast.className += " flex items-start gap-2";
			const words = document.createElement("span");
			words.textContent = message;
			toast.append(alertIcon(), words);
		} else if (undo) {
			const words = document.createElement("span");
			words.textContent = message;
			// The message gives way and wraps; the Undo button keeps its one line (#821 owner feedback).
			words.className = "min-w-0";
			toast.append(words);
			toast.className +=
				" pointer-events-auto flex items-center justify-center gap-4";
			const form = document.createElement("form");
			form.method = "post";
			form.action = undoAction;
			form.setAttribute("hx-post", form.action);
			form.setAttribute("hx-target", undoTarget);
			form.setAttribute("hx-select", undoTarget);
			form.setAttribute("hx-swap", "outerHTML");

			for (const [name, value] of Object.entries({
				token: undo,
				back: backAddress(),
			})) {
				const input = document.createElement("input");
				input.type = "hidden";
				input.name = name;
				input.value = value;
				form.append(input);
			}

			const button = document.createElement("button");
			button.type = "submit";
			button.className =
				"min-h-11 shrink-0 whitespace-nowrap px-2 font-medium underline";
			button.textContent = "Undo";
			// keyboard.js presses this with u while the toast shows (decision 118, #516).
			button.setAttribute("aria-keyshortcuts", "u");
			form.addEventListener("submit", () => {
				button.disabled = true;
			});
			undoButtons.set(form, { button, toast });
			form.append(button);
			undoButton = button;
			toast.append(form);
		} else {
			toast.textContent = message;
		}

		// Only the newest plain or error toast shows: it takes the place of the ones before it. An Undo
		// toast is never removed early, so a newer toast leaves it to run its own time.
		const region = document.getElementById("toasts");

		if (!undo)
			for (const old of [...(region?.children ?? [])]) {
				if (!undoToasts.has(old)) {
					endMarks(old);
					old.remove();
				}
			}

		// The one exception: an Undo's answer names the Undo toast it answers, and that one ends now. A successful
		// Undo's toast ends its Deleted toast, since the entry is back (#397), and a refusal ends its toast too, a
		// cash entry's (#444) or a bill's (#340). The other Undo toasts run their own time. If the Undo toast's time
		// has already run out, focus left on nothing still moves to the heading (#444).
		if (undoDone) {
			const ended = [...(region?.children ?? [])].filter(
				(old) => undoToasts.get(old) === undoDone,
			);

			if (ended.length) for (const old of ended) takeOffPage(old, true);
			else if (focusLost()) focusHeading();
		}

		measureSelectionBar();
		region?.append(toast);
		// Measured after the append, so the older toasts just replaced are gone and this one is in.
		measureToasts();
		// Follow the #toasts on the page now, since a body swap can have replaced it.
		toastsSize?.disconnect();

		if (region) toastsSize?.observe(region);
		// Follow the bar that is on the page now, since a list change can have swapped it in.
		barSize?.disconnect();
		const bar = document.getElementById("selection-bar");

		if (bar) barSize?.observe(bar);

		if (undo) {
			undoToasts.set(toast, undo);
			window.htmx?.process(toast);
			// A property, not a style attribute: the page's CSP (style-src 'self') refuses the attribute.
			toast.style.setProperty(
				"--duration-undo-toast",
				`${Math.min(UNDO_MAX_MS, undoExpiresInMs)}ms`,
			);

			// The swap that removed the delete's sheet left focus nowhere, so focus moves to Undo and a keyboard
			// user can press it at once. The HX-Trigger runs after the swap (htmx's finally), so this wins over
			// any autofocus the swap set.
			if (!passive) {
				turnUndoButton = undoButton;
				undoButton?.focus();
			}
		}

		setTimeout(
			() => takeOffPage(toast),
			undo ? Math.min(UNDO_MAX_MS, undoExpiresInMs) : DISPLAY_MS,
		);
	};

	document.addEventListener("toast", onToast);

	const onAnnounce = (event) => {
		const region = document.getElementById("announcer");
		const message = event.detail?.value;

		if (!region || !message) return;
		region.textContent = "";
		requestAnimationFrame(() => {
			region.textContent = message;
		});
	};

	document.addEventListener("announce", onAnnounce);

	// A failed request shows an error toast, and the page is left as it is, so an open sheet keeps
	// what was typed (a switch's form is the one exception: failed() resets it to the drawn state).
	// htmx 2's names: htmx:sendError and htmx:timeout are requests that never got an answer (the network
	// dropped, or it timed out); htmx:responseError is any 4xx or 5xx reply left marked as an error, and
	// htmx:beforeSwap keeps 204, 304, 500, and edge 401/403/503/504 out of the page while swapping
	// server-rendered 4xx/502 messages (such as a 422 field error or a 502 unreachable bank) cleanly.
	// The words follow what was being done: a GET (a filter, opening a sheet) couldn't load; anything else couldn't save.
	// The events go to document, because htmx sends them there when their element has left the
	// page. Several at once (queued taps on a dead connection) show one toast, not a stack: an
	// identical failure within a second is dropped only while its own toast is still on screen. Once
	// another toast has replaced it, or a body swap has removed it, the failure is said again. So a
	// retry that fails a couple of seconds later is a new failure too: it replaces the toast with a
	// fresh alert (a screen reader hears it again) and a fresh 4 seconds.
	// A button that a form's hx-disabled-elt turned off for the request is focused again once htmx turns it back
	// on, so a keyboard user keeps their place after a failure (#460).
	const BURST_MS = 1000;
	// The newest failure: its words, when it was said, and its toast. One record is enough, since only
	// the newest plain or error toast is ever on screen.
	let lastFailure = null;

	function failed(detail) {
		const elt = detail?.elt ?? detail?.requestConfig?.elt;
		// A request from an element that is data-quiet says nothing when it fails: the Your banks list polls every 5 seconds
		// while a bank is read, and its next tick tries again (P140 A). Every other failed load still says so.
		if (elt?.hasAttribute?.("data-quiet")) return;
		// A switch whose auto-save failed goes back to how the page drew it (#606): its form opts in with
		// data-switches-revert, and reset() puts each control back to its drawn (default) state.
		const form = elt?.form ?? elt?.closest?.("form");

		if (form?.hasAttribute?.("data-switches-revert")) form.reset();

		const submitter =
			detail?.requestConfig?.triggeringEvent?.submitter ??
			(elt?.tagName === "BUTTON" ? elt : null);

		if (
			(elt?.hasAttribute?.("hx-disabled-elt") ||
				elt?.closest?.("[hx-disabled-elt]")) &&
			submitter
		) {
			// htmx turns the guarded buttons back on in the same turn (right after responseError or before sendError),
			// so the focus waits for that turn to end. It checks the button then: a button another request still holds
			// disabled stays disabled (htmx counts its disables) and is not focused, nor one that has left the page,
			// nor one the person has moved focus away from.
			queueMicrotask(() => {
				const active = document.activeElement;

				if (
					submitter.isConnected &&
					!submitter.disabled &&
					(!active || active === document.body)
				)
					submitter.focus();
			});
		}

		// An Undo request that failed turns its button back on while its toast is still up: the error toast
		// says to try again. The request's source element is the Undo form (elt).
		const undo = undoButtons.get(elt);

		if (undo && document.getElementById("toasts")?.contains(undo.toast)) {
			undo.button.disabled = false;

			// Focus was on Undo when it was pressed, and a disabled button dropped it, so it comes back to Undo (#397).
			// Not when the person has moved it somewhere else during the request.
			if (focusLost() || undo.toast.contains(document.activeElement))
				undo.button.focus();
		} else if (undo && focusLost()) {
			// The toast's time ran out while this Undo was being answered (#444): focus left on nothing goes to the heading.
			focusHeading();
		}

		const message =
			String(detail?.requestConfig?.verb).toUpperCase() === "GET"
				? COULDNT_LOAD
				: COULDNT_SAVE;

		// The page's own clock, not the device's: a clock moved back must not silence later failures.
		const now = performance.now();

		if (
			lastFailure?.message === message &&
			now - lastFailure.at < BURST_MS &&
			document.getElementById("toasts")?.contains(lastFailure.toast)
		)
			return;
		document.dispatchEvent(
			new CustomEvent("toast", { detail: { message, type: "error" } }),
		);
		lastFailure = { message, at: now, toast: lastToast };
	}

	// Turn htmx's own timeout off (timeout: 0 in layout.tsx) and keep the 60 seconds here: when a request's
	// timer fires it is marked as timed out, then aborted, and only a marked request's htmx:sendAbort is a
	// failure (a request replaced by hx-sync or cancelled is ignored). The timer stops when the request ends.
	const REQUEST_TIMEOUT_MS = 60000;
	const timers = new Map();
	const timedOut = new WeakSet();
	document.addEventListener("htmx:beforeRequest", (event) => {
		const xhr = event.detail?.xhr;

		if (!xhr) return;
		clearTimeout(timers.get(xhr));
		timers.set(
			xhr,
			setTimeout(() => {
				timedOut.add(xhr);
				xhr.abort?.();
			}, REQUEST_TIMEOUT_MS),
		);
	});
	document.addEventListener("htmx:afterRequest", (event) => {
		const xhr = event.detail?.xhr;

		if (!xhr) return;
		clearTimeout(timers.get(xhr));
		timers.delete(xhr);
	});
	// Older and Newer in Select mode (#456): the reply's first tick is autofocus, but the rows stay hidden until the
	// load ends, so the tick is focused on the next frame. Only a list htmx swapped in counts: a count's reply, or a
	// 500 that htmx:beforeSwap keeps out, leaves focus alone. And only when focus went with the replaced page link:
	// a person who moved to a filter during the load stays there.
	document.addEventListener("htmx:afterRequest", (event) => {
		const detail = event.detail;

		if (
			!detail?.successful ||
			detail.target?.id !== "results" ||
			detail.elt?.getAttribute?.("hx-swap") === "none"
		)
			return;
		const list = detail.target;
		requestAnimationFrame(() => {
			if (!focusLost()) return;
			list.querySelector("input[name=ids][autofocus]")?.focus();
		});
	});
	// Select all's focus across a count reply (#475). The link and the count's stand-in for it (drawn when no link is)
	// share the id select-all-link. htmx puts focus back by that id as each task of a swap lands, and the count's own
	// swap lands before the link's wrapper, so a link the count draws again finds nothing and focus falls to the body.
	// So a swap that began with focus on Select all gives it back to Select all once the swap has ended: the link, or
	// the stand-in if that is what the reply drew. A swap that began with focus anywhere else (a mouse click that left
	// it on the body, or a person who moves it during the reply) leaves focus alone.
	const selectAllSwaps = new WeakSet();
	const NO_SWAP_EDGE_ERRORS = new Set([401, 403, 503, 504]);

	document.addEventListener("htmx:beforeSwap", (event) => {
		const detail = event.detail;

		if (!detail) return;
		const xhr = detail.xhr;
		const status = xhr?.status ?? 0;
		const elt = detail.requestConfig?.elt ?? detail.elt;

		if (
			status === 204 ||
			status === 304 ||
			status === 500 ||
			NO_SWAP_EDGE_ERRORS.has(status)
		) {
			detail.shouldSwap = false;
		} else if (status >= 400) {
			const quiet = elt?.hasAttribute?.("data-quiet") ?? false;
			detail.shouldSwap = !quiet;

			if (detail.shouldSwap) detail.isError = false;
		}

		if (xhr && document.activeElement?.id === "select-all-link")
			selectAllSwaps.add(xhr);
	});
	document.addEventListener("htmx:afterSwap", (event) => {
		const xhr = event.detail?.xhr;

		if (!xhr || !selectAllSwaps.has(xhr) || !focusLost()) return;
		selectAllSwaps.delete(xhr);
		document.getElementById("select-all-link")?.focus({ preventScroll: true });
	});
	document.addEventListener("htmx:sendError", (event) => {
		const detail = event.detail;

		if (!detail?.xhr && !detail?.requestConfig) return;
		failed(detail);
	});
	document.addEventListener("htmx:timeout", (event) => {
		const detail = event.detail;

		if (!detail?.xhr && !detail?.requestConfig) return;
		failed(detail);
	});
	document.addEventListener("htmx:sendAbort", (event) => {
		const detail = event.detail;
		const xhr = detail?.xhr;

		// A request replaced by a newer one, or cancelled, is not a failure; a timeout is.
		if (!xhr || !timedOut.has(xhr)) return;
		failed(detail);
	});
	document.addEventListener("htmx:responseError", (event) => {
		const detail = event.detail;
		const code = detail?.xhr?.status;

		if (
			code === 401 ||
			code === 403 ||
			code === 500 ||
			code === 503 ||
			code === 504
		)
			failed(detail);
	});

	// A normal form redirect carries the same feedback as an HTMX response.
	const query = new URLSearchParams(location.search);
	const sent = query.get("sent");

	if (sent === "feedback") {
		const message = "Thanks. Sent.";
		document.dispatchEvent(new CustomEvent("toast", { detail: { message } }));
		document.dispatchEvent(
			new CustomEvent("announce", { detail: { value: message } }),
		);
		query.delete("sent");
		const search = query.toString();
		history.replaceState(
			history.state,
			"",
			`${location.pathname}${search ? `?${search}` : ""}${location.hash}`,
		);
	}
})();
