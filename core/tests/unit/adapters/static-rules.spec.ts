import { describe, expect, it } from 'vitest';
import {
	applyStaticHeaders,
	parseHeaders,
	parseRedirects,
	redirectTarget
} from '../../../src/adapters/static-rules';

const url = (path: string) => new URL(`https://www.example.edu${path}`);

describe('_headers', () => {
	const rules = parseHeaders(
		[
			'# comment',
			'/core/*',
			'  Cache-Control: public, max-age=60',
			'/core/private/*',
			'  ! Cache-Control',
			'  X-Name: :splat',
			'/*',
			'  X-Robots-Tag: noindex',
			'/core/*.js',
			'  X-Robots-Tag: nofollow',
			'https://:sub.example.edu/who',
			'  X-Sub: :sub'
		].join('\n')
	);
	const applied = (path: string) =>
		applyStaticHeaders(new Headers({ 'cache-control': 'max-age=0' }), rules, url(path));

	it('replaces a default and joins what two rules both set', () => {
		const headers = applied('/core/a.js');
		expect(headers.get('cache-control')).toBe('public, max-age=60');
		expect(headers.get('x-robots-tag')).toBe('noindex, nofollow');
	});

	it('detaches with ! and fills a splat', () => {
		const headers = applied('/core/private/a.css');
		expect(headers.get('cache-control')).toBeNull();
		expect(headers.get('x-name')).toBe('a.css');
	});

	it('matches an absolute pattern against the host', () => {
		expect(applied('/who').get('x-sub')).toBe('www');
	});

	it('keeps the defaults for a path no rule names', () => {
		expect(applied('/other').get('cache-control')).toBe('max-age=0');
	});
});

describe('_redirects', () => {
	const rules = parseRedirects(
		[
			'/old /new 301',
			'/blog/:year/* /posts/:year/:splat',
			'/app/* /index.html 200',
			'/bad /x 404',
			'/short'
		].join('\n')
	);

	it('takes the first rule that matches, defaulting to 302 and keeping the query', () => {
		expect(redirectTarget(rules, url('/old?a=1'))).toEqual({
			location: '/new?a=1',
			status: 301
		});
		expect(redirectTarget(rules, url('/blog/2026/a/b'))).toEqual({
			location: '/posts/2026/a/b',
			status: 302
		});
		expect(redirectTarget(rules, url('/app/x'))?.status).toBe(200);
	});

	it('ignores a line with a status it cannot serve or no target', () => {
		expect(rules).toHaveLength(3);
		expect(redirectTarget(rules, url('/bad'))).toBeNull();
	});
});
