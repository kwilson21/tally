import { Hono } from "hono";
import { categoryRoutes } from "./categories";
import { householdRoutes } from "./household";
import { learnedRoutes } from "./learned";
import { type App, pageRoutes } from "./pages";
import { suggestionRoutes } from "./suggestions";

export const settings = new Hono<App>();

settings.route("/", pageRoutes);
settings.route("/", categoryRoutes);
settings.route("/", suggestionRoutes);
settings.route("/", learnedRoutes);
settings.route("/", householdRoutes);
