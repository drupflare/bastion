/**
 * Cron triggers.
 *
 * workerd has no scheduler and calling `scheduled()` from outside it needs an `--experimental` flag
 * bastion does not pass. So a site with crons gets a generated entry module in front of its own,
 * which turns one authenticated request from this process into a `scheduled()` call.
 *
 * The expression syntax is Cloudflare's: five fields, UTC, and weekdays 1 (Sunday) to 7.
 */

import { BastionError } from '../errors';

export const CRON_PATH = '/cdn-cgi/handler/scheduled';
export const CRON_HEADER = 'x-bastion-cron';
export const CRON_TOKEN_VAR = 'BASTION_CRON_TOKEN';
export const CRON_MODULE = 'bastion-cron.js';

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const DAYS = 'sun mon tue wed thu fri sat'.split(' ');

const refuse = (expression: string) =>
	new BastionError('config-invalid', `\`${expression}\` is not a cron expression`, {
		next: 'bastion site show'
	});

function numberOf(text: string, names: readonly string[]): number {
	const named = names.indexOf(text.toLowerCase());
	return named >= 0 ? named + 1 : /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

/** the values one comma-separated field allows, or null where the text is not one */
function values(
	text: string,
	min: number,
	max: number,
	names: readonly string[] = []
): Set<number> | null {
	const out = new Set<number>();
	for (const part of text.split(',')) {
		const [range = '', stepText, extra] = part.split('/');
		const step = stepText === undefined ? 1 : numberOf(stepText, []);
		let from = min;
		let to = max;
		if (range !== '*' && range !== '?') {
			const [a = '', b] = range.split('-');
			from = numberOf(a, names);
			to = b !== undefined ? numberOf(b, names) : stepText !== undefined ? max : from;
		}
		if (extra !== undefined || !(step >= 1) || !(from >= min && to <= max && from <= to))
			return null;
		for (let value = from; value <= to; value += step) out.add(value);
	}
	return out;
}

type DayRule = (day: number, weekday: number, last: number) => boolean;

/** the weekday (1 = Sunday) of another day in the same month */
const weekdayOf = (day: number, known: number, knownWeekday: number) =>
	((((knownWeekday - 1 + (day - known)) % 7) + 7) % 7) + 1;

/** the monday-to-friday day nearest `target` without leaving the month */
function nearestWeekday(target: number, day: number, weekday: number, last: number): number {
	const on = weekdayOf(target, day, weekday);
	if (on === 7) return target === 1 ? 3 : target - 1;
	if (on === 1) return target === last ? target - 2 : target + 1;
	return target;
}

function dayOfMonth(part: string): DayRule | null {
	const upper = part.toUpperCase();
	if (upper === 'L') return (day, _, last) => day === last;
	if (upper === 'LW')
		return (day, weekday, last) => day === nearestWeekday(last, day, weekday, last);
	const near = /^(\d{1,2})W$/.exec(upper);
	if (near !== null) {
		const target = Number(near[1]);
		if (target < 1 || target > 31) return null;
		return (day, weekday, last) =>
			target <= last && day === nearestWeekday(target, day, weekday, last);
	}
	const set = values(part, 1, 31);
	return set === null ? null : (day) => set.has(day);
}

function dayOfWeek(part: string): DayRule | null {
	if (part.toUpperCase() === 'L') return (_, weekday) => weekday === 7;
	const final = /^(\w+?)L$/i.exec(part);
	const nth = /^(\w+)#([1-5])$/.exec(part);
	const anchor = final?.[1] ?? nth?.[1];
	if (anchor !== undefined) {
		const want = numberOf(anchor, DAYS);
		if (!(want >= 1 && want <= 7)) return null;
		if (final !== null) return (day, weekday, last) => weekday === want && day + 7 > last;
		return (day, weekday) => weekday === want && Math.ceil(day / 7) === Number(nth?.[2]);
	}
	const set = values(part, 1, 7, DAYS);
	return set === null ? null : (_, weekday) => set.has(weekday);
}

/** whether an expression fires in the minute holding `at`; throws on one it cannot read */
export function parseCron(expression: string): (at: Date) => boolean {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) throw refuse(expression);
	const [minuteText, hourText, dayText, monthText, weekText] = fields as [
		string,
		string,
		string,
		string,
		string
	];
	const minutes = values(minuteText, 0, 59);
	const hours = values(hourText, 0, 23);
	const months = values(monthText, 1, 12, MONTHS);
	const any = (text: string) => text === '*' || text === '?';
	const rules = (text: string, rule: (part: string) => DayRule | null): DayRule => {
		const parts = text.split(',').map(rule);
		if (parts.some((part) => part === null)) throw refuse(expression);
		return (day, weekday, last) => parts.some((part) => (part as DayRule)(day, weekday, last));
	};
	const byDate = rules(dayText, dayOfMonth);
	const byWeek = rules(weekText, dayOfWeek);
	if (minutes === null || hours === null || months === null) throw refuse(expression);

	return (at) => {
		if (!minutes.has(at.getUTCMinutes()) || !hours.has(at.getUTCHours())) return false;
		if (!months.has(at.getUTCMonth() + 1)) return false;
		const day = at.getUTCDate();
		const weekday = at.getUTCDay() + 1;
		const last = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
		const date = byDate(day, weekday, last);
		const week = byWeek(day, weekday, last);
		// as in every cron: when both days are restricted, either one fires it
		return any(dayText) || any(weekText) ? date && week : date || week;
	};
}

/**
 * The entry module for a site with crons. It re-exports the site's classes and forwards every
 * handler, so the only new behaviour is the authenticated scheduled path.
 */
export function cronEntry(main: string): string {
	const from = JSON.stringify(`./${main}`);
	return `import base from ${from};
export * from ${from};

const fired = (request, env) =>
	request.headers.get('${CRON_HEADER}') === env.${CRON_TOKEN_VAR} &&
	new URL(request.url).pathname === '${CRON_PATH}';
const controller = (request) => {
	const query = new URL(request.url).searchParams;
	return {
		cron: query.get('cron'),
		scheduledTime: Number(query.get('time')),
		type: 'scheduled',
		noRetry() {}
	};
};

let entry;
if (typeof base === 'function') {
	entry = class extends base {
		async fetch(request) {
			if (!fired(request, this.env)) return super.fetch(request);
			await this.scheduled(controller(request));
			return new Response('ok');
		}
	};
} else {
	entry = {
		async fetch(request, env, ctx) {
			if (!fired(request, env)) return base.fetch(request, env, ctx);
			await base.scheduled(controller(request), env, ctx);
			return new Response('ok');
		}
	};
	for (const name of ['queue', 'tail', 'trace', 'email', 'test']) {
		if (typeof base[name] === 'function') entry[name] = (...args) => base[name](...args);
	}
}
export default entry;
`;
}
