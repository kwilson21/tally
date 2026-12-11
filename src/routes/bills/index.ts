import { Hono } from "hono";
import { type App, listBills } from "./list";
import { manageBills } from "./manage";
import { paymentBills } from "./payments";

export const bills = new Hono<App>();

bills.route("/", listBills);
bills.route("/", manageBills);
bills.route("/", paymentBills);
