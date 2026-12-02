// Production Worker entrypoint: omits the design system catalog so production ships only the live app.
import { createApp, handleScheduled } from "./app";

export { SortWorkflow } from "./sort-workflow";

const app = createApp();

export default {
	fetch: app.fetch,
	scheduled: handleScheduled,
} satisfies ExportedHandler<Env>;
