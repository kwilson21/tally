import type { Child } from "hono/jsx";
import { Icon } from "../layout/icons";

type Props = {
	type: "checkbox" | "radio";
	name: string;
	value: string;
	checked?: boolean;
	dashed?: boolean;
	/** On one radio of a group, makes choosing one of them required. */
	required?: boolean;
	autofocus?: boolean;
	/** The id of a hint that explains this choice (aria-describedby). */
	describedBy?: string;
	/** A class the input carries beside sr-only, for a hook a form's CSS reads (name-choices.tsx). */
	inputClass?: string;
	/** The form the input belongs to, by its id, when that is not the form it sits in (Select mode's filters, #383). */
	form?: string;
	icon?: Child;
	children?: Child;
	"hx-get"?: string;
	"hx-include"?: string;
	"hx-target"?: string;
	"hx-swap"?: string;
};

/** A pill-shaped checkbox or radio: the real input is visually hidden but keyboard-reachable; the pill shows its state. */
export function Chip({
	type,
	name,
	value,
	checked,
	dashed = false,
	describedBy,
	inputClass,
	icon,
	children,
	...inputAttrs
}: Props) {
	return (
		<label
			class={`group inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-2 whitespace-normal rounded-full border ${dashed ? "border-dashed border-ink" : "border-rule"} px-4 text-base text-ink break-normal has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-40 has-[:checked]:border-ink has-[:checked]:bg-band has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent`}
		>
			<input
				type={type}
				name={name}
				value={value}
				checked={checked}
				aria-describedby={describedBy}
				class={inputClass ? `sr-only ${inputClass}` : "sr-only"}
				{...inputAttrs}
			/>
			{/* A switched-on toggle also shows a check mark, so its state isn't color alone (DESIGN.md). */}
			{type === "checkbox" && (
				<span class="hidden group-has-[:checked]:inline-flex">
					<Icon name="check" class="size-4" />
				</span>
			)}
			{icon}
			{/* The label's words wrap between words; one word too long for the pill ends in an ellipsis, never mid-word. */}
			{children && (
				<span class="min-w-0 overflow-hidden text-ellipsis">{children}</span>
			)}
		</label>
	);
}
