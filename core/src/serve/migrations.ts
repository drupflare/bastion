/**
 * A project's D1 migrations, applied to the tenant's SQL store before its worker starts.
 *
 * They are tracked in `d1_migrations`, the table wrangler uses, so a site moved here from
 * Cloudflare with its database does not run them twice.
 */

import type { SqlStore } from '../adapters/sql';
import type { Context } from '../context';
import { BastionError } from '../errors';

/** applies what `<bundle>/migrations/<binding>/` holds and the store has not run; returns names */
export async function applyMigrations(
	ctx: Context,
	store: SqlStore,
	bundle: string,
	bindings: readonly string[]
): Promise<string[]> {
	const pending = bindings.flatMap((binding) => {
		const dir = `${bundle}/migrations/${binding}`;
		if (!ctx.files.isDirectory(dir)) return [];
		return ctx.files
			.readDir(dir)
			.filter((entry) => !entry.directory && entry.name.endsWith('.sql'))
			.map((entry) => entry.name)
			.sort()
			.map((name) => ({ name, path: `${dir}/${name}` }));
	});
	if (pending.length === 0) return [];
	if (store.script === undefined) {
		ctx.io.err(`${store.id()} cannot run a script, so apply the D1 migrations yourself`);
		return [];
	}

	await store.query(
		'CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
			'name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)'
	);
	const done = await store.query('SELECT name FROM d1_migrations');
	const ran = new Set(done.rows.map((row) => String(row['name'])));

	const applied: string[] = [];
	for (const { name, path } of pending) {
		if (ran.has(name)) continue;
		const quoted = name.replaceAll("'", "''");
		try {
			await store.script(
				`BEGIN;\n${ctx.files.readText(path)}\n;\n` +
					`INSERT INTO d1_migrations (name) VALUES ('${quoted}');\nCOMMIT;`
			);
		} catch (error) {
			await store.script('ROLLBACK').catch(() => undefined);
			throw new BastionError(
				'config-invalid',
				`the migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
				{ next: 'bastion logs' }
			);
		}
		applied.push(name);
		ran.add(name);
	}
	return applied;
}
