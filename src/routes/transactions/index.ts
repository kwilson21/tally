import { Hono } from "hono";
import { cash } from "./cash";
import { edit } from "./edit";
import { likely } from "./likely";
import { list } from "./list";
import { select } from "./select";
import type { App } from "./shared";
import { split, splitRefusedError } from "./split";

export const transactions = new Hono<App>();

transactions.route("/", list);
transactions.route("/", select);
transactions.route("/", cash);
transactions.route("/", likely);
transactions.route("/", split);
transactions.route("/", edit);

export { splitRefusedError };
