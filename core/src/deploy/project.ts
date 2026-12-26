/**
 * A Worker project as a site: a directory or archive carrying its own `wrangler.jsonc`.
 *
 * The manifest names the entry module, the bindings, the vars and the assets folder, so an operator
 * restates none of them. What comes out is the shape the runtime already serves: modules at the top
 * level and `assets/` beside them. A project that has not been built is built with its own
 * wrangler, which is also how a `.wrangler/deploy/config.json` redirect is followed.
 */

import { compileIgnore, isIgnored } from '../adapters/assets';
import type { SiteWorkerConfig } from '../config/types';
import type { Context } from '../context';
import { BastionError } from '../errors';
import { unpackBundle } from './bundle';
import {
	MANIFEST_NAMES,
	parseJsonc,
	planFromManifest,
	refusals,
	type BindingFinding
} from './template';

export interface BuiltProject {
	/** the directory the site's `bundle` names: modules at the top, `assets/` beside them */
	root: string;
	worker: SiteWorkerConfig;
	/** the manifest's `vars`, as the text bindings they become */
	vars: Record<string, string>;
	/** files under `assets/`, relative to it; empty for a worker with none */
	assets: string[];
	/** D1 migration files, relative to `root` */
	migrations: string[];
	refused: BindingFinding[];
	crons: string[];
}

/** where wrangler records that the config to deploy was generated somewhere else */
const REDIRECT = '.wrangler/deploy/config.json';

const MODULE_SUFFIXES = /\.(js|mjs|wasm|json|txt|lock|bin)$/;

/** what an assets-only project runs: hand every request to the assets service */
const STATIC_ENTRY = 'export default { fetch: (request, env) => env.ASSETS.fetch(request) };\n';

const invalid = (message: string) =>
	new BastionError('config-invalid', message, { next: 'bastion site add' });

const directoryOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** `base/rel` with `.` and `..` folded away */
function join(base: string, rel: string): string {
	const out: string[] = [];
	for (const part of `${rel.startsWith('/') ? '' : `${base}/`}${rel}`.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') out.pop();
		else out.push(part);
	}
	return `/${out.join('/')}`;
}

/** the config file the project deploys, following wrangler's redirect; null for a plain bundle */
export function projectManifest(ctx: Context, dir: string): string | null {
	const redirect = `${dir}/${REDIRECT}`;
	if (ctx.files.exists(redirect)) {
		const { configPath } = parseJsonc(ctx.files.readText(redirect)) as { configPath?: unknown };
		if (typeof configPath === 'string') return join(directoryOf(redirect), configPath);
	}
	const found = MANIFEST_NAMES.map((name) => `${dir}/${name}`).find((p) => ctx.files.exists(p));
	return found ?? null;
}

function filesUnder(ctx: Context, dir: string, prefix = ''): string[] {
	return ctx.files.readDir(`${dir}${prefix}`).flatMap((entry) => {
		const rel = `${prefix}/${entry.name}`;
		return entry.directory ? filesUnder(ctx, dir, rel) : [rel.slice(1)];
	});
}

/** read by the front door and never published, whatever the ignore file says */
const CONTROL_FILES = ['_headers', '_redirects'];

/** what cloudflare would take from the folder: what `.assetsignore` allows, and the control files */
function published(ctx: Context, dir: string): string[] {
	const ignore = `${dir}/.assetsignore`;
	const own = ctx.files.exists(ignore) ? ctx.files.readText(ignore) : '';
	const rules = compileIgnore(`${own}\n/.assetsignore`);
	const files = filesUnder(ctx, dir).filter(
		(file) => !CONTROL_FILES.includes(file) && !isIgnored(rules, file)
	);
	return [...files, ...CONTROL_FILES.filter((file) => ctx.files.exists(`${dir}/${file}`))];
}

/** each D1 binding's `.sql` files, copied to `migrations/<binding>/` for the server to apply */
function migrations(
	ctx: Context,
	manifest: Record<string, unknown>,
	configDir: string,
	dest: string
): string[] {
	const out: string[] = [];
	const bound = manifest['d1_databases'];
	for (const entry of Array.isArray(bound) ? (bound as Record<string, unknown>[]) : []) {
		const binding = entry?.['binding'];
		if (typeof binding !== 'string' || !/^\w+$/.test(binding)) continue;
		const stated = entry['migrations_dir'];
		const from = join(configDir, typeof stated === 'string' ? stated : 'migrations');
		if (!ctx.files.isDirectory(from)) continue;
		for (const file of ctx.files.readDir(from)) {
			if (file.directory || !file.name.endsWith('.sql')) continue;
			const rel = `migrations/${binding}/${file.name}`;
			place(ctx, `${from}/${file.name}`, `${dest}/${rel}`);
			out.push(rel);
		}
	}
	return out;
}

function place(ctx: Context, from: string, to: string): void {
	ctx.files.mkdirp(directoryOf(to));
	ctx.files.link(from, to);
}

/** `vars` as text bindings; an object would arrive at the worker as a string, so it is refused */
function textVars(manifest: Record<string, unknown>, refused: BindingFinding[]) {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(manifest['vars'] ?? {})) {
		if (['string', 'number', 'boolean'].includes(typeof value)) out[name] = String(value);
		else {
			refused.push({
				name,
				type: 'vars',
				carried: false,
				reason: 'a json var has no text form; bind it as a string and parse it in the worker'
			});
		}
	}
	return out;
}

/**
 * The top-level modules of the build, placed in `dest`.
 *
 * A project is built when a `package.json` sits beside its config, or its entry is not already a
 * module at the config's own level. A bundle shipped ready to run has neither.
 */
async function modules(
	ctx: Context,
	source: string,
	config: string,
	main: string,
	dest: string
): Promise<string> {
	const configDir = directoryOf(config);
	const entry = join(configDir, main);
	const ready =
		/\.(js|mjs)$/.test(main) &&
		directoryOf(entry) === configDir &&
		ctx.files.exists(entry) &&
		!ctx.files.exists(`${source}/package.json`);
	if (ready) {
		for (const file of ctx.files.readDir(configDir)) {
			if (file.directory || !MODULE_SUFFIXES.test(file.name)) continue;
			if (MANIFEST_NAMES.includes(file.name)) continue;
			place(ctx, `${configDir}/${file.name}`, `${dest}/${file.name}`);
		}
		return baseOf(entry);
	}

	const local = `${source}/node_modules/.bin/wrangler`;
	const wrangler = ctx.files.exists(local) ? local : 'wrangler';
	// wrangler runs a config's `build.command` in its own working directory, and a build that
	// fetches a payload takes longer than the runner's default
	const result = await ctx.runner.run(
		wrangler,
		['deploy', '--dry-run', '--outdir', dest, '--config', config],
		{ cwd: source, timeoutMs: 600_000 }
	);
	if (result.code !== 0) {
		throw invalid(
			`could not build the worker with ${wrangler}: ${result.stderr.trim() || `exit ${result.code}`}. Install wrangler here, or add the site from a built worker`
		);
	}
	const stem = baseOf(main).replace(/\.[a-z]+$/, '');
	const built = [baseOf(main), `${stem}.js`].find((name) => ctx.files.exists(`${dest}/${name}`));
	if (built === undefined) throw invalid(`the build of ${main} produced no entry module`);
	return built;
}

/**
 * Builds the site a project describes into `dest`, or answers null when `source` is not one.
 *
 * `source` is a directory or a `.tar.gz`. `dest` is emptied first, so a module a release dropped
 * does not stay behind.
 */
export async function buildProject(
	ctx: Context,
	source: string,
	dest: string
): Promise<BuiltProject | null> {
	let dir = source;
	if (!ctx.files.isDirectory(source)) {
		if (!/\.(tar\.gz|tgz)$/.test(source) || !ctx.files.exists(source)) return null;
		dir = `${dest}.source`;
		ctx.files.removeTree(dir);
		await unpackBundle(ctx, source, dir);
	}
	const config = projectManifest(ctx, dir);
	if (config === null) return null;

	const manifest = parseJsonc(ctx.files.readText(config)) as Record<string, unknown>;
	const plan = planFromManifest(manifest);
	const refused = [...refusals(plan)];
	const vars = textVars(manifest, refused);
	const assetsBlock = manifest['assets'] as { directory?: unknown } | undefined;
	const assetsFrom =
		typeof assetsBlock?.directory === 'string'
			? join(directoryOf(config), assetsBlock.directory)
			: null;
	if (assetsFrom !== null && !ctx.files.isDirectory(assetsFrom)) {
		throw invalid(`the assets directory ${assetsFrom} is not there; build the project first`);
	}

	ctx.files.removeTree(dest);
	ctx.files.mkdirp(dest);

	const main = typeof manifest['main'] === 'string' ? manifest['main'] : null;
	let entry: string;
	if (main === null) {
		if (assetsFrom === null) throw invalid(`${config} names neither main nor assets`);
		entry = 'index.js';
		ctx.files.writeText(`${dest}/${entry}`, STATIC_ENTRY);
	} else {
		entry = await modules(ctx, dir, config, main, dest);
	}

	const assets = assetsFrom === null ? [] : published(ctx, assetsFrom);
	for (const file of assets) place(ctx, `${assetsFrom}/${file}`, `${dest}/assets/${file}`);

	const worker: SiteWorkerConfig = {
		...plan.worker,
		main: entry,
		// an assets-only project has no script to name a binding, and the entry above reads ASSETS
		...(main === null ? { assets: 'ASSETS', durableObjectClass: null, kv: [] } : {})
	};
	return {
		root: dest,
		worker,
		vars,
		assets,
		migrations: migrations(ctx, manifest, directoryOf(config), dest),
		refused,
		crons: plan.crons
	};
}
