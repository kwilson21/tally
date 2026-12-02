// Minimal Node built-in declarations for the Node-hosted verification tests (the project does not install @types/node).
declare module "node:fs" {
	export function readdirSync(
		path: string,
		options: { encoding: "utf8"; recursive?: boolean },
	): string[];
	export function readFileSync(path: string | URL, encoding: "utf8"): string;
}

declare module "node:fs/promises" {
	export function readFile(
		path: string | URL,
		encoding: "utf8",
	): Promise<string>;
}

declare module "node:path" {
	export const sep: string;
	export const posix: { join(...paths: string[]): string };
	export function join(...paths: string[]): string;

	const path: {
		sep: string;
		posix: { join(...paths: string[]): string };
		join(...paths: string[]): string;
	};

	export default path;
}

declare module "node:vm" {
	export function runInNewContext<T>(code: string, contextObject?: T): void;
}

interface ImportMeta {
	readonly dirname: string;
}
