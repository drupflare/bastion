import { createHash } from 'node:crypto';
import { SECRET_FILES } from '../adapters/assets';
import {
	applyStaticHeaders,
	parseHeaders,
	parseRedirects,
	redirectTarget
} from '../adapters/static-rules';
import type { Context } from '../context';

const TYPES: Record<string, string> = {
	css: 'text/css; charset=utf-8',
	js: 'text/javascript; charset=utf-8',
	mjs: 'text/javascript; charset=utf-8',
	json: 'application/json',
	map: 'application/json',
	html: 'text/html; charset=utf-8',
	txt: 'text/plain; charset=utf-8',
	xml: 'application/xml',
	svg: 'image/svg+xml',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	ico: 'image/x-icon',
	woff: 'font/woff',
	woff2: 'font/woff2',
	ttf: 'font/ttf',
	otf: 'font/otf',
	wasm: 'application/wasm',
	pdf: 'application/pdf',
	mp4: 'video/mp4',
	webm: 'video/webm'
};

/** the file a request path names inside the folder, or null for a path that is not exactly one file */
function fileFor(dir: string, pathname: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	if (decoded.includes('\\') || decoded.includes('\0')) return null;
	const segments = decoded.split('/').slice(1);
	if (segments.length === 0) return null;
	for (const segment of segments) {
		if (segment === '' || segment === '.' || segment === '..') return null;
	}
	return `${dir}/${segments.join('/')}`;
}

/** a path, then the pages cloudflare serves for a path that names no file of its own */
function candidates(pathname: string): string[] {
	if (pathname.endsWith('/')) return [`${pathname}index.html`];
	if (pathname.slice(pathname.lastIndexOf('/') + 1).includes('.')) return [pathname];
	return [pathname, `${pathname}.html`, `${pathname}/index.html`];
}

function rules<T>(ctx: Context, path: string, parse: (text: string) => T[]): T[] {
	return ctx.files.exists(path) ? parse(ctx.files.readText(path)) : [];
}

/** the first candidate that is a file the folder may give out */
function servable(ctx: Context, dir: string, pathname: string): string | null {
	for (const path of candidates(pathname)) {
		const file = fileFor(dir, path);
		if (file === null || SECRET_FILES.some((pattern) => pattern.test(file))) continue;
		// read by bastion, never published
		if (file === `${dir}/_headers` || file === `${dir}/_redirects`) continue;
		if (ctx.files.exists(file) && !ctx.files.isDirectory(file)) return file;
	}
	return null;
}

/**
 * Answers a request from a site's placed asset folder, the way Workers Assets answers before the
 * worker runs, applying the folder's `_redirects` and `_headers`. Null when the folder has nothing
 * to say about the path.
 *
 * Without it the front door hands every request to workerd, which has the folder only as the
 * ASSETS binding, so a page's styles and scripts reach the worker as routes it does not have.
 * Only GET and HEAD are answered, and a validator lets a browser revalidate for a 304.
 */
export function assetResponse(ctx: Context, dir: string, request: Request): Response | null {
	if (request.method !== 'GET' && request.method !== 'HEAD') return null;
	const url = new URL(request.url);
	// cloudflare reserves this prefix, and a `/*` redirect must not swallow a scheduled call
	if (url.pathname.startsWith('/cdn-cgi/')) return null;

	const moved = redirectTarget(rules(ctx, `${dir}/_redirects`, parseRedirects), url);
	if (moved !== null && moved.status !== 200) {
		return new Response(null, { status: moved.status, headers: { location: moved.location } });
	}
	const file = servable(
		ctx,
		dir,
		moved === null ? url.pathname : new URL(moved.location, url).pathname
	);
	if (file === null) return null;
	const bytes = ctx.files.readBytes(file);
	const etag = `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
	const headers = new Headers({
		'cache-control': 'public, max-age=0, must-revalidate',
		'content-type':
			TYPES[file.slice(file.lastIndexOf('.') + 1).toLowerCase()] ??
			'application/octet-stream',
		etag,
		'x-content-type-options': 'nosniff'
	});
	applyStaticHeaders(headers, rules(ctx, `${dir}/_headers`, parseHeaders), url);
	if (request.headers.get('if-none-match') === etag)
		return new Response(null, { status: 304, headers });
	headers.set('content-length', String(bytes.byteLength));
	return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers });
}
