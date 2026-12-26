import { describe, expect, it } from 'vitest';
import { defaultContext } from '../../../src/context';
import { sqlStore } from '../../../src/drivers/sql-store';
import { sqliteClient } from '../../../src/drivers/sqlite-sql';
import { memoryFiles } from '../../../src/host/files';
import { memoryIo } from '../../../src/io';
import { applyMigrations } from '../../../src/serve/migrations';

function box(files: Record<string, string>) {
	const ctx = { ...defaultContext(), files: memoryFiles(files), io: memoryIo() };
	const store = sqlStore('sqlite', sqliteClient(':memory:'));
	return { ctx, store, run: () => applyMigrations(ctx, store, '/b', ['DB']) };
}

describe('applyMigrations', () => {
	it('applies each file once, in name order', async () => {
		const { store, run } = box({
			'/b/migrations/DB/0002_row.sql': 'INSERT INTO a VALUES (1);',
			'/b/migrations/DB/0001_table.sql': 'CREATE TABLE a (id);\nCREATE TABLE b (id)'
		});

		expect(await run()).toEqual(['0001_table.sql', '0002_row.sql']);
		expect(await run()).toEqual([]);
		expect((await store.query('SELECT count(*) AS n FROM a')).rows[0]?.['n']).toBe(1);
	});

	it('rolls a failed file back and names it', async () => {
		const { store, run } = box({
			'/b/migrations/DB/0001_bad.sql': 'CREATE TABLE a (id);\nNOT SQL;'
		});

		await expect(run()).rejects.toThrow(/0001_bad\.sql failed/);
		const tables = await store.query("SELECT name FROM sqlite_master WHERE name = 'a'");
		expect(tables.rows).toEqual([]);
	});

	it('does nothing for a bundle with no migrations', async () => {
		expect(await box({ '/b/index.js': '' }).run()).toEqual([]);
	});
});
