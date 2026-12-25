import type { BastionConfig, BuiltProject, Context, Version } from '@drupflare/bastion';
import {
	BastionError,
	VersionStore,
	buildProject,
	installAssets,
	pickVersion,
	pullBundle,
	tenantAssets,
	verifyAssets,
	versionId,
	writeConfig
} from '@drupflare/bastion';
import { downloadOptions } from '../download';
import { kv, table } from '../format';
import { emit, load, writePath, type Globals, type Loaded } from '../state';

// #region a site from a worker project

/** builds `source` when it is a worker project with its own `wrangler.jsonc`; null otherwise */
export async function projectFor(
	ctx: Context,
	loaded: Loaded,
	host: string,
	source: string
): Promise<BuiltProject | null> {
	const home = `${loaded.state}/bundles/${host}`;
	const at = source.startsWith('/') ? source : `${ctx.cwd}/${source.replace(/^\.\//, '')}`;
	const built = await buildProject(ctx, at, `${home}/building`);
	if (built !== null) {
		// kept under its content address, so an earlier version's files are never written over
		const root = `${home}/${versionId(versionPayload(ctx, at, built))}`;
		if (ctx.files.exists(root)) ctx.files.removeTree(built.root);
		else ctx.files.rename(built.root, root);
		built.root = root;
	}
	for (const finding of built?.refused ?? []) {
		ctx.io.err(`not carried: ${finding.name} (${finding.type}) -- ${finding.reason}`);
	}
	if (built !== null && built.crons.length > 0) {
		ctx.io.err(
			`not scheduled: ${built.crons.join(', ')} -- bastion has no cron scheduler, so these never fire`
		);
	}
	return built;
}

/** the bytes a version is addressed by: the archive, or every file of a project directory */
export function versionPayload(ctx: Context, source: string, built: BuiltProject | null) {
	if (built === null || !ctx.files.isDirectory(source)) return ctx.files.readBytes(source);
	const names = ctx.files
		.readDir(built.root)
		.filter((entry) => !entry.directory)
		.map((entry) => entry.name);
	const files = [...names, ...built.assets.map((asset) => `assets/${asset}`)].sort();
	return new Uint8Array(
		Buffer.concat(
			files.flatMap((name) => [
				Buffer.from(`${name}\0`),
				ctx.files.readBytes(`${built.root}/${name}`)
			])
		)
	);
}

/** what a version needs to be served again after a rollback */
export function annotationsFor(bundle: string, built: BuiltProject | null): Record<string, string> {
	if (built === null) return { bundle };
	return { bundle, worker: JSON.stringify(built.worker), vars: JSON.stringify(built.vars) };
}

/**
 * Makes a version the one the site runs: its bundle, bindings and assets.
 *
 * The runtime reads the site's config and never the version store, so recording a deployment alone
 * changed nothing that was served. A tenant has one assets folder and its first site owns it.
 */
export function activate(
	ctx: Context,
	globals: Globals,
	loaded: Loaded,
	host: string,
	version: Version
): void {
	const { bundle, worker, vars } = version.annotations;
	if (bundle === undefined || !ctx.files.exists(bundle)) return;
	const tenant = loaded.config.tenants.find((t) => t.sites.some((s) => s.host === host));
	if (tenant === undefined) return;

	const config: BastionConfig = {
		...loaded.config,
		tenants: loaded.config.tenants.map((entry) => ({
			...entry,
			sites: entry.sites.map((site) =>
				site.host !== host
					? site
					: {
							...site,
							bundle,
							...(worker === undefined
								? {}
								: {
										worker: JSON.parse(worker),
										// what the operator set stays; what the manifest says wins
										bindings: {
											...site.bindings,
											...JSON.parse(vars ?? '{}')
										}
									})
						}
			)
		}))
	};

	const owns = tenant.sites[0]?.host === host;
	const install =
		worker !== undefined && owns && ctx.files.isDirectory(`${bundle}/assets`)
			? installAssets(
					ctx,
					`${bundle}/assets`,
					tenantAssets(loaded.state, tenant.name),
					verifyAssets(ctx, bundle) ?? []
				)
			: null;
	try {
		writeConfig(ctx, writePath(ctx, globals, loaded), config);
		install?.commit();
	} catch (error) {
		install?.rollback();
		throw error;
	}
}

/** adds the version, deploys it and activates it against the config as it is now */
export function recordVersion(
	ctx: Context,
	globals: Globals,
	host: string,
	source: string,
	built: BuiltProject
): void {
	const loaded = load(ctx, globals);
	const versions = store(ctx, loaded);
	const payload = versionPayload(ctx, source, built);
	const annotations = annotationsFor(built.root, built);
	const version = versions.add(host, payload, 'operator', ctx.now(), annotations);
	versions.deploy(host, version.id, 'operator', ctx.now());
	activate(ctx, globals, loaded, host, version);
}

// #endregion

/** one store per state directory, so two processes see the same versions */
function store(ctx: Context, loaded: Loaded): VersionStore {
	return new VersionStore({ ctx, path: `${loaded.state}/versions.json` });
}

function siteOrRefuse(loaded: Loaded, host: string): { tenant: string; host: string } {
	for (const tenant of loaded.config.tenants) {
		for (const site of tenant.sites) {
			if (site.host === host) return { tenant: tenant.name, host };
		}
	}
	throw new BastionError('usage', `no tenant holds ${host}`, { next: 'bastion site list' });
}

const bytes = (n: number): string =>
	n < 1024
		? `${n} B`
		: n < 1024 ** 2
			? `${(n / 1024).toFixed(1)} KiB`
			: `${(n / 1024 ** 2).toFixed(1)} MiB`;

export async function runDeploy(
	ctx: Context,
	globals: Globals & { checksum?: string; insecureSource?: boolean },
	host: string,
	source: string
): Promise<void> {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	const pulled = await pullBundle(ctx, source, {
		dest: `${loaded.state}/bundles/${host}`,
		...downloadOptions(globals)
	});
	if (!ctx.files.exists(pulled.path)) {
		throw new BastionError('usage', `${pulled.path} is not there`);
	}
	const built = await projectFor(ctx, loaded, host, pulled.path);
	const bundle = built?.root ?? pulled.path;
	const payload = versionPayload(ctx, pulled.path, built);
	const versions = store(ctx, loaded);
	const version = versions.add(
		host,
		payload,
		'operator',
		ctx.now(),
		annotationsFor(bundle, built)
	);
	const deployment = versions.deploy(host, version.id, 'operator', ctx.now());
	activate(ctx, globals, loaded, host, version);
	emit(ctx, globals, { version, deployment }, () =>
		kv([
			['deployed', host],
			['version', version.id],
			['size', bytes(version.bytes)],
			['from', bundle]
		])
	);
}

export function runVersionList(ctx: Context, globals: Globals, host: string): void {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	const versions = store(ctx, loaded);
	const all = versions.list(host);
	const current = versions.deployment(host);
	emit(ctx, globals, { versions: all, deployment: current }, () =>
		all.length === 0
			? `${host} has no versions; run \`bastion deploy ${host} <bundle>\``
			: table(
					['version', 'size', 'uploaded', 'state'],
					all.map((version) => [
						version.id,
						bytes(version.bytes),
						new Date(version.uploadedAt).toISOString(),
						state(version, current)
					])
				)
	);
}

function state(
	version: Version,
	current: { current: string; split: { version: string; percent: number } | null } | null
): string {
	if (current === null) return '';
	if (current.current === version.id) return 'live';
	if (current.split?.version === version.id) return `${current.split.percent}% split`;
	return '';
}

export function runVersionShow(ctx: Context, globals: Globals, host: string, id: string): void {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	const version = store(ctx, loaded).get(host, id);
	if (version === null) {
		throw new BastionError('usage', `${host} has no version ${id}`, {
			next: `bastion version list ${host}`
		});
	}
	emit(ctx, globals, version, () =>
		kv([
			['version', version.id],
			['site', version.site],
			['size', bytes(version.bytes)],
			['uploaded', new Date(version.uploadedAt).toISOString()],
			['by', version.uploadedBy],
			...Object.entries(version.annotations)
		])
	);
}

/**
 * What differs between two versions.
 *
 * bastion stores the content address and the size rather than the bundle, so this compares what it
 * holds and says so, instead of implying a file diff it cannot produce.
 */
export function runVersionDiff(
	ctx: Context,
	globals: Globals,
	host: string,
	from: string,
	to: string
): number {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	const versions = store(ctx, loaded);
	const left = versions.get(host, from);
	const right = versions.get(host, to);
	for (const [id, found] of [
		[from, left],
		[to, right]
	] as const) {
		if (found === null) throw new BastionError('usage', `${host} has no version ${id}`);
	}
	const same = left?.id === right?.id;
	const report = {
		host,
		from: left,
		to: right,
		identical: same,
		bytesDelta: (right?.bytes ?? 0) - (left?.bytes ?? 0)
	};
	emit(ctx, globals, report, () =>
		[
			kv([
				['site', host],
				['from', `${left?.id} (${bytes(left?.bytes ?? 0)})`],
				['to', `${right?.id} (${bytes(right?.bytes ?? 0)})`],
				['size change', `${report.bytesDelta >= 0 ? '+' : ''}${report.bytesDelta} bytes`]
			]),
			'',
			same
				? 'these are the same bundle: the content address matches'
				: 'these are different bundles. bastion stores the address, not the contents, so ' +
					'compare the artifacts themselves for a file-level diff'
		].join('\n')
	);
	return same ? 0 : 3;
}

export function runVersionPin(ctx: Context, globals: Globals, host: string, id: string): void {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	const versions = store(ctx, loaded);
	const deployment = versions.deploy(host, id, 'operator', ctx.now());
	activate(ctx, globals, loaded, host, versions.get(host, id) as Version);
	emit(ctx, globals, deployment, () =>
		kv([
			['pinned', host],
			['version', deployment.current],
			['split', 'cleared']
		])
	);
}

export function runRollout(
	ctx: Context,
	globals: Globals & { to?: string; percent?: string },
	host: string
): void {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	// `--to` rather than `--version`, which commander answers from the program's own version flag:
	// `bastion rollout <host> --version <id>` printed the bastion version and rolled out nothing
	if (globals.to === undefined) {
		throw new BastionError('usage', 'name the version to roll out with --to');
	}
	const percent = Number(globals.percent ?? '10');
	const versions = store(ctx, loaded);
	const deployment = versions.rollout(host, globals.to, percent, 'operator', ctx.now());
	// shown against a real key, so the split reads as the router will actually apply it
	const sample = pickVersion(deployment, 'example-session');
	emit(ctx, globals, { deployment, sample }, () =>
		kv([
			['site', host],
			['current', deployment.current],
			['canary', deployment.split?.version ?? '(none)'],
			['share', `${deployment.split?.percent ?? 0}%`],
			['a sample session goes to', sample]
		])
	);
}

export function runRollback(ctx: Context, globals: Globals & { to?: string }, host: string): void {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	const versions = store(ctx, loaded);
	const deployment = versions.rollback(
		host,
		'operator',
		ctx.now(),
		...(globals.to === undefined ? [] : [globals.to])
	);
	activate(ctx, globals, loaded, host, versions.get(host, deployment.current) as Version);
	emit(ctx, globals, deployment, () =>
		kv([
			['rolled back', host],
			['now serving', deployment.current]
		])
	);
}

/**
 * The portable artifact, which is the same one a migration reads.
 *
 * bastion writes the manifest it can produce offline and names the route that carries the site's
 * own data, rather than pretending the CLI can dump a running Durable Object without the site.
 */
export function runExport(ctx: Context, globals: Globals, host: string): void {
	const loaded = load(ctx, globals);
	const site = siteOrRefuse(loaded, host);
	const versions = store(ctx, loaded);
	const artifact = {
		host,
		tenant: site.tenant,
		exportedAt: ctx.now(),
		versions: versions.list(host),
		deployment: versions.deployment(host),
		source: `${host}/export`
	};
	emit(ctx, globals, artifact, () =>
		[
			kv([
				['site', host],
				['tenant', site.tenant],
				['versions', String(artifact.versions.length)],
				['live', artifact.deployment?.current ?? '(nothing deployed)']
			]),
			'',
			`the site's own content comes from GET https://${host}/export with the owner token; ` +
				'this manifest is the plane half'
		].join('\n')
	);
}

export function runImport(ctx: Context, globals: Globals, host: string, artifact: string): void {
	const loaded = load(ctx, globals);
	siteOrRefuse(loaded, host);
	if (!ctx.files.exists(artifact)) {
		throw new BastionError('usage', `${artifact} is not there`);
	}
	const payload = ctx.files.readBytes(artifact);
	const versions = store(ctx, loaded);
	const version = versions.add(host, payload, 'operator', ctx.now(), { imported: artifact });
	emit(ctx, globals, { host, version }, () =>
		[
			kv([
				['imported', host],
				['version', version.id],
				['size', bytes(version.bytes)]
			]),
			'',
			`nothing is live yet: run \`bastion version pin ${host} ${version.id}\``
		].join('\n')
	);
}
