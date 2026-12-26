import { describe, expect, it } from 'vitest';
import { assetResolver } from '../../../src/adapters/assets';
import { defaultContext, type Context } from '../../../src/context';
import { buildProject, projectManifest } from '../../../src/deploy/project';
import { scriptedRunner } from '../../../src/host/exec';
import { memoryFiles } from '../../../src/host/files';

const CONFIG = JSON.stringify({
	name: 'app',
	main: 'index.js',
	compatibility_date: '2026-08-01',
	vars: { CMS: 'drupal', LIMIT: 4, NESTED: { a: 1 } },
	kv_namespaces: [{ binding: 'CONFIG_KV' }],
	durable_objects: { bindings: [{ name: 'SITE', class_name: 'Site' }] },
	assets: { directory: './public', binding: 'ASSETS' },
	triggers: { crons: ['*/5 * * * *'] }
});

function ctxWith(seed: Record<string, string>, runner = scriptedRunner()): Context {
	return { ...defaultContext(), files: memoryFiles(seed), runner };
}

const BUILT = {
	'/p/wrangler.jsonc': CONFIG,
	'/p/index.js': 'export default {}',
	'/p/a.wasm': 'w',
	'/p/index.js.map': '{}',
	'/p/public/app.css': 'body{}',
	'/p/public/img/logo.svg': '<svg/>'
};

describe('buildProject', () => {
	it('answers null for a plain module bundle', async () => {
		expect(await buildProject(ctxWith({ '/p/site.js': 'x' }), '/p', '/d')).toBeNull();
		expect(await buildProject(ctxWith({}), '/nothing.tar.gz', '/d')).toBeNull();
	});

	it('takes the entry, bindings, vars and assets from the manifest of a built worker', async () => {
		const ctx = ctxWith(BUILT);
		const built = (await buildProject(ctx, '/p', '/d'))!;

		expect(built.root).toBe('/d');
		expect(built.worker).toMatchObject({
			main: 'index.js',
			durableObject: 'SITE',
			durableObjectClass: 'Site',
			assets: 'ASSETS',
			kv: ['CONFIG_KV'],
			compatibilityDate: '2026-08-01'
		});
		// an object var has no text form, so it is named rather than stringified
		expect(built.vars).toEqual({ CMS: 'drupal', LIMIT: '4' });
		expect(built.refused.map((r) => r.name)).toContain('NESTED');
		expect(built.crons).toEqual(['*/5 * * * *']);
		expect(built.assets.sort()).toEqual(['app.css', 'img/logo.svg']);
		expect(ctx.files.exists('/d/assets/img/logo.svg')).toBe(true);
		expect(ctx.files.exists('/d/index.js')).toBe(true);
		expect(ctx.files.exists('/d/a.wasm')).toBe(true);
		expect(ctx.files.exists('/d/wrangler.jsonc')).toBe(false);
		expect(ctx.files.exists('/d/index.js.map')).toBe(false);
	});

	it('leaves out what .assetsignore hides, at any depth, and keeps the control files', async () => {
		const ctx = ctxWith({
			...BUILT,
			'/p/public/.assetsignore': '*.map\n/drupal/site.sqlite\n',
			'/p/public/_headers': '/*',
			'/p/public/_redirects': '/a /b',
			'/p/public/core/x.js.map': '{}',
			'/p/public/drupal/site.sqlite': 'db'
		});
		const built = (await buildProject(ctx, '/p', '/d'))!;

		expect(built.assets.sort()).toEqual(['_headers', '_redirects', 'app.css', 'img/logo.svg']);
		expect(ctx.files.exists('/d/assets/drupal/site.sqlite')).toBe(false);
	});

	it('carries every durable object class, the crons and each D1 binding migrations', async () => {
		const ctx = ctxWith({
			'/p/wrangler.jsonc': JSON.stringify({
				main: 'index.js',
				durable_objects: {
					bindings: [
						{ name: 'SITE', class_name: 'Site' },
						{ name: 'LANES', class_name: 'Lane' }
					]
				},
				d1_databases: [{ binding: 'DB', migrations_dir: 'sql' }, { binding: 'EMPTY' }],
				triggers: { crons: ['0 3 * * *'] }
			}),
			'/p/index.js': 'export default {}',
			'/p/sql/0001_first.sql': 'CREATE TABLE a (id);',
			'/p/sql/README.md': 'no'
		});
		const built = (await buildProject(ctx, '/p', '/d'))!;

		expect(built.worker.objects).toEqual([{ binding: 'LANES', className: 'Lane' }]);
		expect(built.worker.crons).toEqual(['0 3 * * *']);
		expect(built.migrations).toEqual(['migrations/DB/0001_first.sql']);
		expect(ctx.files.exists('/d/migrations/DB/0001_first.sql')).toBe(true);
	});

	it('gives an assets-only project an entry that serves them', async () => {
		const ctx = ctxWith({
			'/p/wrangler.json': JSON.stringify({ assets: { directory: 'dist' } }),
			'/p/dist/index.html': '<h1>hi</h1>'
		});
		const built = (await buildProject(ctx, '/p', '/d'))!;

		expect(built.worker).toMatchObject({
			main: 'index.js',
			assets: 'ASSETS',
			durableObjectClass: null
		});
		expect(ctx.files.readText('/d/index.js')).toContain('env.ASSETS.fetch(request)');
		expect(built.assets).toEqual(['index.html']);
	});

	it('builds an unbuilt project with its own wrangler', async () => {
		const seed = {
			'/p/package.json': '{}',
			'/p/wrangler.jsonc': JSON.stringify({ main: 'src/site.ts' }),
			'/p/node_modules/.bin/wrangler': '#!'
		};
		const command =
			'/p/node_modules/.bin/wrangler deploy --dry-run --outdir /d --config /p/wrangler.jsonc';
		const files = memoryFiles(seed);
		const runner = scriptedRunner({
			[command]: () => {
				files.writeText('/d/site.js', 'built');
				return { code: 0, stdout: '', stderr: '' };
			}
		});
		const built = (await buildProject({ ...defaultContext(), files, runner }, '/p', '/d'))!;

		expect(built.worker.main).toBe('site.js');
		expect(built.worker.durableObjectClass).toBeNull();
		// a config's own build command runs where the project is
		expect(runner.calls[0]?.options.cwd).toBe('/p');
	});

	it('says what to install when the build cannot run', async () => {
		const missing = scriptedRunner({
			'wrangler deploy --dry-run --outdir /d --config /p/wrangler.jsonc': () => ({
				code: 127,
				stdout: '',
				stderr: 'wrangler: not found'
			})
		});
		const ctx = ctxWith(
			{
				'/p/package.json': '{}',
				'/p/wrangler.jsonc': JSON.stringify({ main: 'src/index.ts' })
			},
			missing
		);
		await expect(buildProject(ctx, '/p', '/d')).rejects.toThrow(/Install wrangler/);
	});

	it('follows the redirect a framework build writes', async () => {
		const ctx = ctxWith({
			'/p/wrangler.jsonc': '{}',
			'/p/.wrangler/deploy/config.json': '{"configPath":"../../.output/server/wrangler.json"}'
		});
		expect(projectManifest(ctx, '/p')).toBe('/p/.output/server/wrangler.json');
	});

	it('refuses a manifest naming assets that were never built', async () => {
		const ctx = ctxWith({
			'/p/wrangler.jsonc': JSON.stringify({ assets: { directory: 'dist' } })
		});
		await expect(buildProject(ctx, '/p', '/d')).rejects.toThrow(/build the project first/);
	});
});

describe('the pages an assets folder serves', () => {
	const resolver = assetResolver(
		memoryFiles({
			'/a/index.html': 'home',
			'/a/about.html': 'about',
			'/a/docs/index.html': 'docs',
			'/a/app.css': 'body{}'
		}),
		'/a'
	);

	it.each([
		['/', 'home'],
		['/about', 'about'],
		['/docs', 'docs'],
		['/docs/', 'docs'],
		['/app.css', 'body{}']
	])('serves %s', async (path, body) => {
		const found = await resolver(path);
		expect(new TextDecoder().decode(found!.bytes)).toBe(body);
	});

	it('answers nothing for a path with no page', async () => {
		expect(await resolver('/missing')).toBeNull();
	});
});
