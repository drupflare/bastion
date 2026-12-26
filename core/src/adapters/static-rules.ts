/**
 * Cloudflare's `_headers` and `_redirects`, for the files bastion serves itself. Neither applies to
 * a response the worker generates.
 */

export interface Pattern {
	regex: RegExp;
	/** written as `https://host/path`, so it is matched against the host as well */
	absolute: boolean;
}

export interface HeaderBlock {
	source: string;
	pattern: Pattern;
	set: [string, string][];
	detach: string[];
}

export interface Redirect {
	pattern: Pattern;
	to: string;
	status: number;
}

const STATUSES = [200, 301, 302, 303, 307, 308];

/** `*` is the splat and `:name` a placeholder; null for a pattern that repeats a name */
function compile(source: string): Pattern | null {
	const absolute = source.startsWith('https://');
	const text = absolute ? source.slice('https://'.length) : source;
	const slash = absolute ? text.indexOf('/') : 0;
	let out = '';
	let at = 0;
	for (const token of text.split(/(\*|:[A-Za-z]\w*)/)) {
		if (token === '*') out += '(?<splat>.*)';
		else if (/^:[A-Za-z]\w*$/.test(token))
			out += `(?<${token.slice(1)}>[^/${at < slash ? '.' : ''}]+)`;
		else out += token.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
		at += token.length;
	}
	try {
		return { regex: new RegExp(`^${out}$`), absolute };
	} catch {
		return null;
	}
}

function match(pattern: Pattern, url: URL): Record<string, string> | null {
	const found = pattern.regex.exec(
		pattern.absolute ? `${url.hostname}${url.pathname}` : url.pathname
	);
	return found === null ? null : { ...found.groups };
}

const fill = (value: string, groups: Record<string, string>) =>
	value.replace(/:([A-Za-z]\w*)/g, (all, name: string) => groups[name] ?? all);

const lines = (text: string) =>
	text.split('\n').filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));

export function parseHeaders(text: string): HeaderBlock[] {
	const blocks: HeaderBlock[] = [];
	let current: HeaderBlock | null = null;
	for (const line of lines(text)) {
		if (!/^\s/.test(line)) {
			const source = line.trim();
			const pattern = compile(source);
			current = pattern === null ? null : { source, pattern, set: [], detach: [] };
			if (current !== null) blocks.push(current);
			continue;
		}
		if (current === null) continue;
		const entry = line.trim();
		if (entry.startsWith('! ')) {
			current.detach.push(entry.slice(2).trim());
			continue;
		}
		const colon = entry.indexOf(':');
		if (colon > 0)
			current.set.push([entry.slice(0, colon).trim(), entry.slice(colon + 1).trim()]);
	}
	// rules apply in the byte order of their patterns, not the order they are written in
	return blocks.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

/** the defaults with every matching block applied; a name two blocks set is joined with a comma */
export function applyStaticHeaders(headers: Headers, blocks: HeaderBlock[], url: URL): Headers {
	const own = new Set<string>();
	for (const block of blocks) {
		const groups = match(block.pattern, url);
		if (groups === null) continue;
		for (const name of block.detach) {
			headers.delete(name);
			own.delete(name.toLowerCase());
		}
		for (const [name, value] of block.set) {
			try {
				if (own.has(name.toLowerCase())) headers.append(name, fill(value, groups));
				else headers.set(name, fill(value, groups));
				own.add(name.toLowerCase());
			} catch {
				// a line that is not a header is ignored, as cloudflare ignores it
			}
		}
	}
	return headers;
}

export function parseRedirects(text: string): Redirect[] {
	return lines(text).flatMap((line) => {
		const [from, to, code] = line.trim().split(/\s+/);
		const status = code === undefined ? 302 : Number(code);
		const pattern = from === undefined ? null : compile(from);
		return pattern === null || to === undefined || !STATUSES.includes(status)
			? []
			: [{ pattern, to, status }];
	});
}

/** the first rule that matches wins; the request's query carries over unless the target has one */
export function redirectTarget(
	rules: Redirect[],
	url: URL
): { location: string; status: number } | null {
	for (const rule of rules) {
		const groups = match(rule.pattern, url);
		if (groups === null) continue;
		const to = fill(rule.to, groups);
		const location = to.includes('?') || to.includes('#') ? to : `${to}${url.search}`;
		return { location, status: rule.status };
	}
	return null;
}
