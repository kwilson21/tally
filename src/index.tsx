// Demo, local development, and test Worker entrypoint: mounts the design system catalog alongside the live app.
import { createApp, handleScheduled } from "./app";
import { designSystem } from "./routes/design-system";

export { runScheduled } from "./app";

export { SortWorkflow } from "./sort-workflow";

export const app = createApp((instance) => {
	instance.route("/", designSystem);
});

export default {
	fetch: app.fetch,
	scheduled: handleScheduled,
} satisfies ExportedHandler<Env>;
