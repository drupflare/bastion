import { describe, expect, it } from 'vitest';
import { cronEntry, parseCron } from '../../../src/serve/cron';

/** 2026-12-25 is a friday, the last one of that month */
const at = (iso: string) => new Date(`${iso}:00Z`);

describe('parseCron', () => {
	it.each([
		['*/5 * * * *', '2026-12-25T10:35', true],
		['*/5 * * * *', '2026-12-25T10:36', false],
		['*/45 * * * *', '2026-12-25T10:45', true],
		['0 17 * * 1', '2026-12-27T17:00', true],
		['0 17 * * sun', '2026-12-27T17:00', true],
		['10 7 * * 2-6', '2026-12-25T07:10', true],
		['10 7 * * mon-fri', '2026-12-26T07:10', false],
		['0 0 1 JAN *', '2027-01-01T00:00', true],
		['0 0 L * *', '2026-12-31T00:00', true],
		['0 0 LW * *', '2026-12-31T00:00', true],
		// the 26th is a saturday, so the nearest weekday is the friday before
		['0 0 26W * *', '2026-12-25T00:00', true],
		['0 18 * * friL', '2026-12-25T18:00', true],
		['0 18 * * 6L', '2026-12-18T18:00', false],
		['0 18 * * fri#4', '2026-12-25T18:00', true],
		// both days restricted, so either one fires it
		['0 0 1 * fri', '2026-12-25T00:00', true],
		['0 0 1 * fri', '2026-12-01T00:00', true],
		['0 0 1 * fri', '2026-12-02T00:00', false]
	])('%s at %s is %s', (expression, when, due) => {
		expect(parseCron(expression)(at(when))).toBe(due);
	});

	it.each([
		'* * * *',
		'60 * * * *',
		'* 24 * * *',
		'* * 0 * *',
		'* * * 13 *',
		'* * * * 0',
		'* * * * 8',
		'*/0 * * * *',
		'5-1 * * * *',
		'* * * * funday'
	])('refuses %s', (expression) => {
		expect(() => parseCron(expression)).toThrow(/not a cron expression/);
	});
});

describe('cronEntry', () => {
	/** runs the generated module with `site` as the module it imports */
	async function load(site: string) {
		const own = `data:text/javascript,${encodeURIComponent(site)}`;
		const source = cronEntry('index.js').replaceAll('"./index.js"', JSON.stringify(own));
		return (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default;
	}

	const call = (token: string) =>
		new Request('http://a.test/cdn-cgi/handler/scheduled?cron=*&time=60000', {
			headers: { 'x-bastion-cron': token }
		});

	const SITE = `const seen = [];
export default {
	fetch: () => new Response('site'),
	scheduled: (event) => { seen.push(event.cron + ':' + event.scheduledTime); },
	queue: () => 'queued',
	seen
};`;

	it('calls scheduled for the right token and hands every other request to the site', async () => {
		const entry = await load(SITE);
		const env = { BASTION_CRON_TOKEN: 'secret' };

		expect(await (await entry.fetch(call('secret'), env)).text()).toBe('ok');
		expect(await (await entry.fetch(call('guess'), env)).text()).toBe('site');
		expect(entry.queue()).toBe('queued');
	});

	it('wraps a class export without losing its fetch', async () => {
		const entry = await load(`export default class {
	constructor(env) { this.env = env; this.ran = 0; }
	fetch() { return new Response('class'); }
	scheduled() { this.ran += 1; }
}`);
		const site = new entry({ BASTION_CRON_TOKEN: 'secret' });

		expect(await (await site.fetch(call('secret'))).text()).toBe('ok');
		expect(site.ran).toBe(1);
		expect(await (await site.fetch(call('guess'))).text()).toBe('class');
	});
});
