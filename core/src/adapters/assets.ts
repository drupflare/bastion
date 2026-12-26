import { extname, normalize, resolve } from 'node:path';
import { PROBE_PROFILES, type ProbeProfile } from '../config/profiles';
import type { FileHost } from '../host/files';

/**
 * Content types bastion serves, by extension.
 *
 * A bare `DiskDirectory` answers everything `application/octet-stream`, which breaks every
 * stylesheet and script on a rendered page. Anything absent from this table is not servable at
 * all rather than guessed at.
 */
export const CONTENT_TYPES: Record<string, string> = {
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
	'.html': 'text/html; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8',
	'.xml': 'application/xml; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.eot': 'application/vnd.ms-fontobject',
	'.pdf': 'application/pdf',
	'.wasm': 'application/wasm',
	// the drupflare payload ships its per-file pack as `drupal-pf/core.pf.bin`, and a site cannot
	// boot without it: the worker reads the json and the bin together and refuses the pair when
	// either is missing
	'.bin': 'application/octet-stream'
};

/**
 * Paths never served, whatever the ignore file says.
 *
 * The smoke lane served `/drupal/site.sqlite` publicly -- the whole site database -- because a
 * bare disk service has no opinion about what it holds. These patterns are the floor under the
 * per-profile ignore list, so a missing or malformed ignore file cannot open them.
 */
export const SECRET_FILES = [
	/(^|\/)\.[^/]+$/, // dotfiles
	/\.sqlite(-wal|-shm|-journal)?$/i,
	/\.(db|sql|pem|key|p12|pfx|env)$/i
];

export const NEVER_SERVED = [
	...SECRET_FILES,
	/(^|\/)(node_modules|vendor)\//,
	/^\/?_(headers|redirects)$/
];

export type AssetProfile = ProbeProfile;

/** the probe profile table, which is the one place a CMS is named */
export const ASSET_PROFILES = PROBE_PROFILES;

/** one ignore rule; `negate` is a leading `!`, which brings back what an earlier rule hid */
export interface IgnoreRule {
	pattern: RegExp;
	negate: boolean;
}

/** one ignore rule per line; `*` matches within a segment and `**` across them */
export function compileIgnore(contents: string): IgnoreRule[] {
	return contents
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'))
		.map((raw) => {
			const negate = raw.startsWith('!');
			const line = negate ? raw.slice(1) : raw;
			// as in a gitignore, a name with no slash before its end matches at any depth
			const depth = line.replace(/\/$/, '').includes('/') ? '' : '(?:.*/)?';
			const anchored = line.startsWith('/') ? line.slice(1) : line;
			const escaped = anchored
				.replace(/[.+^${}()|[\]\\]/g, '\\$&')
				.replace(/\*\*/g, '\u0000')
				.replace(/\*/g, '[^/]*')
				.replace(/\u0000/g, '.*');
			const suffix = line.endsWith('/') ? '.*' : '(/.*)?';
			return { pattern: new RegExp(`^/?${depth}${escaped}${suffix}$`), negate };
		});
}

/**
 * Whether the rules hide a path. The last rule that matches decides, as in a gitignore: a
 * drupflare payload hides everything with `/*` and brings its shipping set back with `!` lines, so
 * a matcher that read `!/drupal-sql/` as a pattern hid the whole tree and the site never migrated.
 */
export function isIgnored(rules: readonly IgnoreRule[], path: string): boolean {
	let hidden = false;
	for (const rule of rules) if (rule.pattern.test(path)) hidden = !rule.negate;
	return hidden;
}

export interface AssetResolver {
	(path: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
}

/**
 * Resolves an asset path against a directory, applying the floor, the ignore list and a real
 * content type.
 *
 * Path traversal is refused by resolving and then checking containment, rather than by filtering
 * `..` out of the input: a filter is a list of the tricks someone thought of.
 */
export function assetResolver(
	files: FileHost,
	root: string,
	profile: AssetProfile = ASSET_PROFILES.generic as AssetProfile
): AssetResolver {
	const base = resolve(root);
	const ignorePath = `${base}/${profile.ignoreFile}`;
	const ignore = files.exists(ignorePath) ? compileIgnore(files.readText(ignorePath)) : [];

	const read = (clean: string) => {
		if (NEVER_SERVED.some((p) => p.test(clean))) return null;
		if (isIgnored(ignore, clean)) return null;

		const full = resolve(base, `.${clean.startsWith('/') ? clean : `/${clean}`}`);
		if (full !== base && !full.startsWith(`${base}/`)) return null;
		if (!files.exists(full) || files.isDirectory(full)) return null;

		const contentType = CONTENT_TYPES[extname(full).toLowerCase()];
		// an unknown extension is not servable; guessing is how a database becomes a download
		if (contentType === undefined) return null;
		return { bytes: files.readBytes(full), contentType };
	};

	return async (path: string) => {
		const clean = normalize(path);
		// the pages Cloudflare's default html handling serves for a path with no file of its own
		const candidates = clean.endsWith('/')
			? [`${clean}index.html`]
			: extname(clean) === ''
				? [`${clean}.html`, `${clean}/index.html`]
				: [clean];
		for (const candidate of candidates) {
			const found = read(candidate);
			if (found !== null) return found;
		}
		return null;
	};
}
