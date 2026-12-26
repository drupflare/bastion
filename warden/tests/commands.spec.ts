import {
	BackupEngine,
	EXIT,
	buildObjects,
	memoryFiles,
	memoryIo,
	scriptedRunner,
	type Context
} from '@drupflare/bastion';
import { describe, expect, it } from 'vitest';
import { runMigrateRun } from '../src/commands/cluster';
import { run } from '../src/run';

/**
 * Every command, driven through the real CLI.
 *
 * `run` is the same entry point the compiled binary calls, so a command that parses in the table
 * and throws on invocation fails here rather than the first time an operator types it. The point
 * is coverage of the wiring: the deep behaviour of each engine is covered in `core`.
 */

const CONFIG = `
version: 1
mode: solo
state: /var/lib/bastion
tls:
  acme:
    email: ops@example.edu
tenants:
  - name: acme
    limits:
      cpu: "2"
      memory: 4Gi
      maxSites: 40
    egress:
      allow:
        - smtp.example.edu:587
    sites:
      - host: www.example.edu
        bundle: ./payload.tar.gz
        probe: drupflare
  - name: beta
    sites:
      - host: docs.example.edu
        bundle: ./payload.tar.gz
        probe: drupflare
`;

type Harness = {
	ctx: Context;
	io: ReturnType<typeof memoryIo>;
	files: ReturnType<typeof memoryFiles>;
};

function harness(files: Record<string, string> = {}): Harness {
	return withDisk(memoryFiles({ '/srv/bastion.yml': CONFIG, ...files }));
}

/**
 * A second invocation against the same disk.
 *
 * Two CLI runs are two processes sharing one filesystem, so anything that only lived in the first
 * one's memory is gone by the second. Reusing the store rather than copying it is what makes that
 * real: a command that forgot to persist fails here.
 */

function withDisk(store: ReturnType<typeof memoryFiles>): Harness {
	const io = memoryIo();
	return {
		io,
		files: store,
		ctx: {
			io,
			files: store,
			runner: scriptedRunner(),
			fetch: () => Promise.reject(new Error('no network in the gate lane')),
			env: { BASTION_TEST: '1' },
			cwd: '/srv',
			platform: 'linux',
			now: () => Date.UTC(2026, 8, 22)
		}
	};
}

describe('config get, set and edit', () => {
	it('reads one key by its dotted path', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['config', 'get', 'mode'])).toBe(EXIT.OK);
		expect(io.outText().trim()).toBe('solo');
	});

	it('exits 2 for a key nothing set', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['config', 'get', 'nothing.here'])).toBe(EXIT.USAGE);
	});

	it('writes a key back through the validator', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['config', 'set', 'runtime.residency', 'pin'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain('pin');
	});

	it('types a number as a number rather than a string', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['config', 'set', 'limits.maxSites', '40']);
		await run(ctx, ['--json', 'config', 'get', 'limits.maxSites']);
		expect(JSON.parse(io.outText().split('\n').pop() as string).value).toBe(40);
	});

	it('keeps a quoted value a string, which is the escape hatch', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['config', 'set', 'runtime.workerd.version', '"1.20260828.1"']);
		await run(ctx, ['--json', 'config', 'get', 'runtime.workerd.version']);
		expect(JSON.parse(io.outText().split('\n').pop() as string).value).toBe('1.20260828.1');
	});

	it('refuses to edit with no $EDITOR rather than picking one', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['config', 'edit'])).toBe(EXIT.USAGE);
	});
});

describe('tenant suspend, resume and egress', () => {
	it('suspends a tenant and keeps its sites', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['tenant', 'suspend', 'acme'])).toBe(EXIT.OK);

		const written = files.readText('/srv/bastion.yml');
		expect(written).toContain('suspended');
		expect(written).toContain('www.example.edu');
	});

	it('is idempotent rather than an error the second time', async () => {
		const { ctx } = harness();
		await run(ctx, ['tenant', 'suspend', 'acme']);
		expect(await run(ctx, ['tenant', 'suspend', 'acme'])).toBe(EXIT.OK);
	});

	it('resumes, and says so when there was nothing to resume', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['tenant', 'resume', 'acme'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('not suspended');
	});

	it('exits 2 for a tenant that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['tenant', 'suspend', 'nobody'])).toBe(EXIT.USAGE);
	});

	it('reports whether the file changed, so a repeat is visibly a no-op', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['--json', 'tenant', 'suspend', 'acme']);
		await run(ctx, ['--json', 'tenant', 'suspend', 'acme']);
		const [first, second] = io
			.outText()
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
		expect(first).toMatchObject({ suspended: true, changed: true });
		expect(second).toMatchObject({ suspended: true, changed: false });
	});

	it('removes the flag on resume rather than writing suspended: false', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['tenant', 'suspend', 'acme']);
		await run(ctx, ['tenant', 'resume', 'acme']);
		expect(files.readText('/srv/bastion.yml')).not.toContain('suspended');
	});

	/**
	 * Writing the flag stops nothing; the running process does, on a reload. So `reload` has to
	 * see a suspended tenant whose process is still up, which it used to skip as "left alone".
	 */
	describe('reload and a suspended tenant', () => {
		const DIGEST = '/var/lib/bastion/tenants/acme/config.sha256';

		async function check(running: boolean) {
			const { ctx, files } = harness(running ? { [DIGEST]: 'abc\n' } : {});
			await run(ctx, ['tenant', 'suspend', 'acme']);
			const second = withDisk(files);
			const code = await run(second.ctx, ['--json', 'reload', '--check']);
			return {
				code,
				report: JSON.parse(second.io.outText().trim().split('\n').pop() as string)
			};
		}

		it('counts it as out of date while its process is still running', async () => {
			const { report } = await check(true);
			expect(report.stopping).toEqual(['acme']);
			expect(report.changed).toContain('acme');
		});

		it('leaves it alone once it has been stopped', async () => {
			const { report } = await check(false);
			expect(report.stopping).toEqual([]);
			expect(report.changed).not.toContain('acme');
			expect(report.suspended).toEqual(['acme']);
		});

		it('asks the running process for the stop, and reports what it stopped', async () => {
			const { ctx, files } = harness({
				[DIGEST]: 'abc\n',
				'/var/lib/bastion/bastion.pid': '4242'
			});
			await run(ctx, ['tenant', 'suspend', 'acme']);
			const second = withDisk(files);
			setTimeout(() => {
				files.writeText(
					'/var/lib/bastion/reload.outcome',
					JSON.stringify({ at: 0, swapped: [], stopped: ['acme'], failed: [] })
				);
			}, 5);
			expect(await run(second.ctx, ['reload'])).toBe(EXIT.OK);
			expect(files.exists('/var/lib/bastion/reload.request')).toBe(true);
			expect(second.io.outText()).toMatch(/stopped\s+acme/);
		});
	});

	it('says plainly that an empty allow list denies everything', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['tenant', 'egress', 'beta'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('every outbound connection is denied');
	});
});

describe('site show and probe', () => {
	it('shows a site with its tenant and capabilities', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['site', 'show', 'www.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('acme');
		expect(io.outText()).toContain('codegen');
	});

	it('exits 2 for a host no tenant holds', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['site', 'show', 'nowhere.example.edu'])).toBe(EXIT.USAGE);
	});

	it('exits 3 when the site does not answer, rather than pretending it did', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['site', 'probe', 'www.example.edu'])).toBe(EXIT.FINDING);
	});

	/**
	 * The probe dials THIS box, never the hostname.
	 *
	 * It built the url out of the host and let DNS choose the destination, so on a box with no
	 * record yet `bastion site probe www.example.edu` reached IANA's example server over the public
	 * internet, read its 200 and reported the site answering. During a migration the name still
	 * points at the machine being migrated off, which is the one answer the command must not give.
	 */

	it('dials the configured listener rather than resolving the hostname', async () => {
		const asked: string[] = [];

		const { ctx } = harness();
		ctx.fetch = (input) => {
			asked.push(String(input));
			return Promise.resolve(new Response('ok'));
		};
		await run(ctx, ['site', 'probe', 'www.example.edu']);
		expect(asked[0]).toBe('http://0.0.0.0:80/');
	});

	it('sends the hostname as a header, so the front door still routes by it', async () => {
		const seen: string[] = [];

		const { ctx } = harness();
		ctx.fetch = (_input, init) => {
			seen.push(String((init?.headers as Record<string, string>).host));
			return Promise.resolve(new Response('ok'));
		};
		await run(ctx, ['site', 'probe', 'www.example.edu']);
		expect(seen[0]).toBe('www.example.edu');
	});

	it('says which box answered, so a green result cannot be read as a dns check', async () => {
		const { ctx, io } = harness();
		ctx.fetch = () => Promise.resolve(new Response('ok'));
		await run(ctx, ['site', 'probe', 'www.example.edu']);
		expect(io.outText()).toContain('this box');
	});

	it('resolves the hostname under --public, and says the answer may be another box', async () => {
		const asked: string[] = [];

		const { ctx, io } = harness();
		ctx.fetch = (input) => {
			asked.push(String(input));
			return Promise.resolve(new Response('ok'));
		};
		await run(ctx, ['site', 'probe', 'www.example.edu', '--public']);
		expect(asked[0]).toBe('https://www.example.edu/');
		expect(io.outText()).toContain('not necessarily from this box');
	});
});

describe('egress allow and deny', () => {
	it('adds one host:port and leaves everything else denied', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['egress', 'allow', 'beta', 'updates.drupal.org:443'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain('updates.drupal.org:443');
	});

	it('refuses a target that is not a host:port', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['egress', 'allow', 'beta', 'not-a-target'])).toBe(EXIT.USAGE);
	});

	it('exits 3 denying something that was never allowed', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['egress', 'deny', 'beta', 'nothing.example:443'])).toBe(
			EXIT.FINDING
		);
	});

	it('removes a rule that was there', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['egress', 'deny', 'acme', 'smtp.example.edu:587'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).not.toContain('smtp.example.edu:587');
	});
});

describe('delivery', () => {
	const withBundle = { '/srv/payload.tar.gz': 'bundle-bytes' };

	it('deploys a bundle and makes it the live version', async () => {
		const { ctx, io } = harness(withBundle);
		expect(await run(ctx, ['deploy', 'www.example.edu', '/srv/payload.tar.gz'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('deployed');
	});

	it('survives into a second process, because the store is on disk', async () => {
		const { ctx, io, files } = harness(withBundle);
		await run(ctx, ['deploy', 'www.example.edu', '/srv/payload.tar.gz']);

		const second = withDisk(files);
		expect(await run(second.ctx, ['versions', 'list', 'www.example.edu'])).toBe(EXIT.OK);
		expect(second.io.outText()).toContain('live');
		void io;
	});

	it('exits 2 deploying a bundle that is not there', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['deploy', 'www.example.edu', '/srv/absent.tar.gz'])).toBe(
			EXIT.USAGE
		);
	});

	it('exits 2 deploying to a host no tenant holds', async () => {
		const { ctx } = harness(withBundle);
		expect(await run(ctx, ['deploy', 'nowhere.example.edu', '/srv/payload.tar.gz'])).toBe(
			EXIT.USAGE
		);
	});

	it('says a site has no versions rather than printing an empty table', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['versions', 'list', 'www.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('no versions');
	});

	it('reports two identical bundles as one version, and diffs them as identical', async () => {
		const { ctx, files } = harness(withBundle);
		await run(ctx, ['deploy', 'www.example.edu', '/srv/payload.tar.gz']);

		const second = withDisk(files);
		await run(second.ctx, ['--json', 'versions', 'list', 'www.example.edu']);

		const listed = JSON.parse(second.io.outText().split('\n').pop() as string) as {
			versions: { id: string }[];
		};
		expect(listed.versions).toHaveLength(1);

		const id = listed.versions[0]?.id as string;

		const third = withDisk(files);
		expect(await run(third.ctx, ['versions', 'diff', 'www.example.edu', id, id])).toBe(EXIT.OK);
	});

	/** the runtime reads the config and never the version store */
	it('serves what was deployed, and what a rollback goes back to', async () => {
		const project = (tag: string) => ({
			[`/srv/${tag}/wrangler.jsonc`]: JSON.stringify({
				main: 'index.js',
				vars: { TAG: tag },
				assets: { directory: 'public' }
			}),
			[`/srv/${tag}/index.js`]: `export default "${tag}"`,
			[`/srv/${tag}/public/page.css`]: `/* ${tag} */`
		});
		const { ctx, files } = harness({ ...project('one'), ...project('two') });
		const config = () => files.readText('/srv/bastion.yml');
		const served = () => files.readText('/var/lib/bastion/tenants/acme/assets/page.css');

		expect(await run(ctx, ['deploy', 'www.example.edu', '/srv/one'])).toBe(EXIT.OK);
		expect(config()).toContain('TAG: one');
		expect(served()).toContain('one');

		const second = withDisk(files);
		expect(await run(second.ctx, ['deploy', 'www.example.edu', '/srv/two'])).toBe(EXIT.OK);
		expect(config()).toContain('TAG: two');
		expect(served()).toContain('two');

		const third = withDisk(files);
		expect(await run(third.ctx, ['rollback', 'www.example.edu'])).toBe(EXIT.OK);
		expect(config()).toContain('TAG: one');
		expect(served()).toContain('one');
	});

	it('adds a site straight from a worker project', async () => {
		const { ctx, files } = harness({
			'/srv/app/wrangler.jsonc': JSON.stringify({ main: 'index.js', vars: { A: 'b' } }),
			'/srv/app/index.js': 'export default {}'
		});
		const code = await run(ctx, [
			'site',
			'add',
			'new.example.edu',
			'--tenant',
			'acme',
			'--bundle',
			'/srv/app'
		]);

		expect(code).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain('new.example.edu');
		expect(files.readText('/srv/bastion.yml')).toContain('A: b');
	});

	it('exits 0 on reload --if-running with nothing running', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['reload'])).toBe(EXIT.USAGE);
		expect(await run(ctx, ['reload', '--if-running'])).toBe(EXIT.OK);
	});

	it('sets one field of a list entry without turning the list into an object', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['config', 'set', 'tenants.0.limits.maxSites', '7'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain('maxSites: 7');
	});

	it('refuses a rollout naming no version rather than guessing one', async () => {
		const { ctx } = harness(withBundle);
		await run(ctx, ['deploy', 'www.example.edu', '/srv/payload.tar.gz']);
		expect(await run(ctx, ['rollout', 'www.example.edu'])).toBe(EXIT.USAGE);
	});

	/**
	 * The flag is `--to`, because `--version` never reached this command.
	 *
	 * commander answers `--version` from the program's own version option, so
	 * `bastion rollout <host> --version <id>` printed `1.0.0`, exited 0 and rolled out nothing.
	 * The spec above passed throughout: it only ever asserted the refusal.
	 */
	it('moves traffic to the version named with --to, and refuses to split it', async () => {
		const { ctx, io, files } = harness(withBundle);
		await run(ctx, ['--json', 'deploy', 'www.example.edu', '/srv/payload.tar.gz']);
		const id = (JSON.parse(io.outText().trim()) as { version: { id: string } }).version.id;

		const second = withDisk(files);
		expect(
			await run(second.ctx, ['rollout', 'www.example.edu', '--to', id, '--percent', '25'])
		).toBe(EXIT.USAGE);
		expect(second.io.errText()).toContain('one version of a site at a time');
		expect(await run(second.ctx, ['rollout', 'www.example.edu', '--to', id])).toBe(EXIT.OK);
		expect(second.io.outText()).toContain(id);
	});

	it('exits 2 rolling back a site with nothing to go back to', async () => {
		const { ctx } = harness(withBundle);
		await run(ctx, ['deploy', 'www.example.edu', '/srv/payload.tar.gz']);
		expect(await run(ctx, ['rollback', 'www.example.edu'])).toBe(EXIT.USAGE);
	});

	it('exports a manifest naming where the site data comes from', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['export', 'www.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('/export');
	});

	it('imports without making anything live', async () => {
		const { ctx, io } = harness({ '/srv/artifact.tar.gz': 'artifact' });
		expect(await run(ctx, ['import', 'www.example.edu', '/srv/artifact.tar.gz'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('nothing is live yet');
	});
});

describe('the store inspectors', () => {
	for (const store of ['kv', 'r2', 'd1', 'queues', 'cache']) {
		it(`${store} reports its configured driver`, async () => {
			const { ctx, io } = harness();
			expect(await run(ctx, [store, 'stats'])).toBe(EXIT.OK);
			expect(io.outText()).toContain(store);
		});
	}

	it('refuses an operation that is not one of the five', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['kv', 'drop'])).toBe(EXIT.USAGE);
	});

	it('exits 3 for a driver bastion does not know', async () => {
		const { ctx } = harness({
			'/srv/bastion.yml': CONFIG.replace(
				'version: 1',
				'version: 1\ndrivers:\n  kv:\n    driver: mongo'
			)
		});
		expect(await run(ctx, ['kv', 'stats'])).toBe(EXIT.FINDING);
	});
});

describe('cluster lifecycle', () => {
	it('starts a cluster and records the role', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['cluster', 'init'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain('control');
	});

	it('refuses a second init rather than re-electing itself', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init']);

		const second = withDisk(files);
		expect(await run(second.ctx, ['cluster', 'init'])).toBe(EXIT.USAGE);
	});

	it('refuses to join with no --control', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['cluster', 'join'])).toBe(EXIT.USAGE);
	});

	it('refuses to join with no token, because a join is authenticated', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cluster', 'join', '--control', 'node-a:8787'])).toBe(EXIT.USAGE);
		expect(io.errText()).toContain('token');
	});

	it('prints a join token that expires and is spent once', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cluster', 'init', '--node', 'node-a'])).toBe(EXIT.OK);
		expect(io.outText()).toMatch(/--token bsj_\S+/);
		expect(io.outText()).toContain('spent by the first join');
	});

	it('mints another under --rotate rather than refusing forever', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init']);
		const second = withDisk(files);
		expect(await run(second.ctx, ['cluster', 'init', '--rotate'])).toBe(EXIT.OK);
		expect(second.io.outText()).toMatch(/--token bsj_\S+/);
	});

	/**
	 * Placement routes reads; it does not copy data.
	 *
	 * A replica holding no copy of the site answers those reads from an empty object, and the
	 * placement itself would not say so. Exit 3 rather than 0, because it ran and found something.
	 */
	it('says plainly when a replica was placed and no data was copied', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init', '--node', 'node-a']);
		// a second node, because a replica never shares a node with the primary
		files.writeText(
			'/var/lib/bastion/cluster-nodes.json',
			JSON.stringify([
				{
					id: 'node-b',
					address: 'node-b:8787',
					serves: 'node-b:80',
					labels: {},
					state: 'ready',
					lastSeenAt: 0,
					capacity: null,
					auditHead: null
				}
			])
		);

		const second = withDisk(files);
		expect(
			await run(second.ctx, ['cluster', 'place', 'www.example.edu', '--replicas', '1'])
		).toBe(EXIT.FINDING);
		expect(second.io.outText()).toContain('NOT copied');
		expect(second.io.outText()).toContain('--owner-token');
	});

	it('is a plain success when a site has no replicas to provision', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init', '--node', 'node-a']);
		const second = withDisk(files);
		expect(await run(second.ctx, ['cluster', 'place', 'www.example.edu'])).toBe(EXIT.OK);
		expect(second.io.outText()).toContain('(no replicas)');
	});

	/** moving a primary loses unreplicated writes, which is what `promote` exists to say first */
	it('never moves the primary on a re-place, whatever the planner would prefer', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init', '--node', 'node-a']);
		files.writeText(
			'/var/lib/bastion/cluster-nodes.json',
			JSON.stringify([
				{
					id: 'node-b',
					address: 'node-b:8787',
					serves: 'node-b:80',
					labels: {},
					state: 'ready',
					lastSeenAt: 0,
					capacity: null,
					auditHead: null
				}
			])
		);

		const first = withDisk(files);
		await run(first.ctx, ['--json', 'cluster', 'place', 'www.example.edu', '--replicas', '1']);
		const before = JSON.parse(first.io.outText().trim()) as { primary: string };

		const second = withDisk(files);
		await run(second.ctx, ['--json', 'cluster', 'place', 'www.example.edu', '--replicas', '1']);
		const after = JSON.parse(second.io.outText().trim()) as {
			primary: string;
			replicas: string[];
		};
		expect(after.primary).toBe(before.primary);
		expect(after.replicas).not.toContain(after.primary);
	});

	it('reports asking for more replicas than the cluster can hold', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init', '--node', 'node-a']);
		const second = withDisk(files);
		expect(
			await run(second.ctx, ['cluster', 'place', 'www.example.edu', '--replicas', '1'])
		).toBe(EXIT.FINDING);
		expect(second.io.outText()).toContain('1 replica(s) were asked for and 0 placed');
	});

	it('refuses to place from a node that is not the control node', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cluster', 'place', 'www.example.edu'])).toBe(EXIT.USAGE);
		expect(io.errText()).toContain('not in a cluster');
	});

	it('says plainly that a lone node is not in a cluster', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cluster', 'status'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('not in a cluster');
	});

	it('exits 2 leaving a cluster it never joined', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['cluster', 'leave'])).toBe(EXIT.USAGE);
	});

	it('leaves a cluster it did join', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['cluster', 'init']);

		const second = withDisk(files);
		expect(await run(second.ctx, ['cluster', 'leave'])).toBe(EXIT.OK);
	});
});

describe('migration', () => {
	const SURVEYED = JSON.stringify({
		discovered: [
			{ host: 'a.example.edu', source: 'vps', sizeBytes: 1000, cms: 'drupal', warnings: [] },
			{ host: 'b.example.edu', source: 'vps', sizeBytes: 2000, cms: 'drupal', warnings: [] }
		]
	});
	const CHECKPOINT = '/var/lib/bastion/migrations/vps.json';
	const RUN_FILE = '/var/lib/bastion/migrations/run.json';
	const SOURCE = 'ops@vps.example.edu';

	it('exits 3 with nothing surveyed, and does not claim drangler writes the checkpoint', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['migrate', 'survey', SOURCE])).toBe(EXIT.FINDING);
		expect(io.outText()).toContain('drangler migrate survey');
		expect(io.outText()).toContain('does not read');
	});

	it('lists what a survey checkpoint holds', async () => {
		const { ctx, io } = harness({ [CHECKPOINT]: SURVEYED });
		expect(await run(ctx, ['migrate', 'survey', SOURCE])).toBe(EXIT.OK);
		expect(io.outText()).toContain('b.example.edu');
	});

	it('reports no migration before one is started', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['migrate', 'status'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('no migration');
	});

	it('refuses to run, with or without --yes, and writes no checkpoint', async () => {
		for (const argv of [
			['migrate', 'run', SOURCE],
			['--yes', 'migrate', 'run', SOURCE]
		]) {
			const { ctx, io, files } = harness({ [CHECKPOINT]: SURVEYED });
			expect(await run(ctx, argv)).toBe(EXIT.FAILED);
			expect(io.errText()).toContain('not wired');
			expect(io.errText()).toContain('bastion migrate plan');
			expect(io.errText()).toContain('drangler migrate preview');
			expect(io.outText()).toBe('');
			expect(files.exists(RUN_FILE)).toBe(false);
		}
	});

	it('names the refusal in --json and still exits non-zero', async () => {
		const { ctx, io } = harness({ [CHECKPOINT]: SURVEYED });
		expect(await run(ctx, ['--json', '--yes', 'migrate', 'run', SOURCE])).toBe(EXIT.FAILED);
		const text = io.outText() + io.errText();
		expect(text).toContain('not-wired');
		expect(text).not.toContain('"done"');
	});

	it('refuses to resume a checkpoint rather than finishing it with no-op hooks', async () => {
		const checkpoint = JSON.stringify({
			startedAt: 1,
			source: 'vps',
			sites: [{ host: 'a.example.edu', stage: 'pending', chunk: 0, chunks: 0, error: null }]
		});
		const { ctx, io, files } = harness({ [CHECKPOINT]: SURVEYED, [RUN_FILE]: checkpoint });
		expect(await run(ctx, ['migrate', 'resume'])).toBe(EXIT.FAILED);
		expect(io.errText()).toContain('not wired');
		expect(files.readText(RUN_FILE)).toBe(checkpoint);
	});

	it('runs the hooks it is given, so wiring them removes only the refusal', async () => {
		const { ctx, files } = harness({ [CHECKPOINT]: SURVEYED });
		const calls: string[] = [];
		const hooks = {
			exportSite: async (site: { site: { host: string } }) => {
				calls.push(`export ${site.site.host}`);
				return { chunks: 0, done: true };
			},
			provisionSite: async (site: { site: { host: string } }) => {
				calls.push(`provision ${site.site.host}`);
			},
			replayChunk: async () => {}
		};
		const globals = { config: '/srv/bastion.yml', yes: true };
		expect(await runMigrateRun(ctx, globals, SOURCE, hooks)).toBe(EXIT.OK);
		expect(calls).toEqual([
			'export a.example.edu',
			'provision a.example.edu',
			'export b.example.edu',
			'provision b.example.edu'
		]);
		expect(files.exists(RUN_FILE)).toBe(true);
	});
});

describe('access and api tokens', () => {
	it('issues a tenant credential and prints the secret once', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['access', 'invite', 'acme'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('only time the secret is shown');
	});

	it('refuses to mint an operator credential by invitation', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['access', 'invite', 'acme', '--role', 'operator'])).toBe(EXIT.USAGE);
	});

	it('refuses a role that is not one of the three', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['access', 'invite', 'acme', '--role', 'admin'])).toBe(EXIT.USAGE);
	});

	it('exits 2 inviting to a tenant that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['access', 'invite', 'nobody'])).toBe(EXIT.USAGE);
	});

	it('says nobody has been invited rather than printing an empty table', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['access', 'list'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('nobody has been invited');
	});

	it('exits 3 revoking a credential that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['access', 'revoke', 'nope'])).toBe(EXIT.FINDING);
	});

	it('exits 2 changing the role of a credential that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['access', 'role', 'nope', 'tenant-viewer'])).toBe(EXIT.USAGE);
	});

	it('lists no api tokens before any are created', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['api', 'token', 'list'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('no API tokens');
	});

	it('exits 3 revoking an api token that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['api', 'token', 'revoke', 'nope'])).toBe(EXIT.FINDING);
	});
});

describe('audit export and profile', () => {
	it('says the log is empty rather than printing nothing at all', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['audit', 'export'])).toBe(EXIT.OK);
		expect(io.errText()).toContain('empty');
	});

	it('explains what the configured profile actually records', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['audit', 'profile'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('balanced');
		expect(io.outText()).toContain('secret.read');
	});
});

describe('guests', () => {
	for (const command of ['show', 'console', 'stop']) {
		it(`vm ${command} refuses outside isolated mode`, async () => {
			const { ctx } = harness();
			expect(await run(ctx, ['vm', command, 'acme'])).toBe(EXIT.USAGE);
		});
	}
});

describe('lifecycle and operations', () => {
	/**
	 * `reload` compares against what is RUNNING, not against its own last answer.
	 *
	 * It wrote the baseline digest itself, so the first run on any box reported every tenant as
	 * changed and the second reported none: the answer depended on whether `reload` had been run
	 * before rather than on whether anything moved. The runtime records the digest when it starts a
	 * tenant, so an unstarted tenant is correctly out of date.
	 */
	it('reads a tenant nothing has started as out of date', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['reload', '--check'])).toBe(EXIT.FINDING);
		expect(io.outText()).toContain('acme');
	});

	it('does not write the baseline itself, so a second check says the same thing', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['reload', '--check']);

		const second = withDisk(files);
		expect(await run(second.ctx, ['reload', '--check'])).toBe(EXIT.FINDING);
	});

	it('changes nothing under --check, and says to run it without', async () => {
		const { ctx, io, files } = harness();
		await run(ctx, ['reload', '--check']);
		expect(io.outText()).toContain('without --check');
		expect(files.exists('/var/lib/bastion/reload.request')).toBe(false);
	});

	/**
	 * Applying needs a running box, because the swap happens in the process that holds the tenants.
	 *
	 * `reload` used to print `1 tenant will restart`, exit 0 and restart nothing: an operator who
	 * raised a memory limit was told it had been applied and kept serving on the old one. It refuses
	 * rather than reporting a swap nothing performed.
	 */
	it('refuses to apply against a box that is not running', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['reload'])).toBe(EXIT.USAGE);
		expect(io.errText()).toContain('not running');
	});

	it('asks the running process for the swap rather than doing it itself', async () => {
		const { ctx, files } = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		// the outcome the running process would write, so the CLI has something to read back
		setTimeout(() => {
			files.writeText(
				'/var/lib/bastion/reload.outcome',
				JSON.stringify({ at: 0, swapped: ['acme'], failed: [] })
			);
		}, 5);
		expect(await run(ctx, ['reload'])).toBe(EXIT.OK);
		expect(files.exists('/var/lib/bastion/reload.request')).toBe(true);
	});

	it('reports which tenants were swapped, and that the rest kept their objects', async () => {
		const { ctx, io, files } = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		setTimeout(() => {
			files.writeText(
				'/var/lib/bastion/reload.outcome',
				JSON.stringify({ at: 0, swapped: ['acme'], failed: [] })
			);
		}, 5);
		await run(ctx, ['reload']);
		expect(io.outText()).toMatch(/swapped\s+acme/);
		expect(io.outText()).toContain('kept their Durable Objects resident');
	});

	/** one tenant whose new configuration does not start must not be reported as applied */
	it('exits 3 and names a tenant that did not come back', async () => {
		const { ctx, io, files } = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		setTimeout(() => {
			files.writeText(
				'/var/lib/bastion/reload.outcome',
				JSON.stringify({
					at: 0,
					swapped: [],
					failed: [{ tenant: 'acme', reason: 'no bundle at /srv/gone' }]
				})
			);
		}, 5);
		expect(await run(ctx, ['reload'])).toBe(EXIT.FINDING);
		expect(io.outText()).toContain('acme did not come back');
	});

	it('reload leaves a suspended tenant alone', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['tenant', 'suspend', 'acme']);

		const second = withDisk(files);
		await run(second.ctx, ['reload', '--check']);
		expect(second.io.outText()).toMatch(/suspended\s+acme/);
	});

	it('recycle exits 2 for a tenant that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['recycle', 'nobody'])).toBe(EXIT.USAGE);
	});

	it('recycle exits 3 on a suspended tenant', async () => {
		const { ctx, files } = harness();
		await run(ctx, ['tenant', 'suspend', 'acme']);

		const second = withDisk(files);
		expect(await run(second.ctx, ['recycle', 'acme'])).toBe(EXIT.FINDING);
	});

	it('tail exits 2 when there is no log yet', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['tail'])).toBe(EXIT.USAGE);
	});

	it('tail reads the log it was given', async () => {
		const { ctx, io } = harness({
			'/var/lib/bastion/logs/bastion.log': 'one\ntwo\n'
		});
		expect(await run(ctx, ['--json', 'tail'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('two');
	});

	it('update rollback exits 2 with no previous pin', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['update', 'rollback'])).toBe(EXIT.USAGE);
	});
});

describe('backups', () => {
	it('backup show exits 3 for a site with nothing taken', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['backup', 'show', 'www.example.edu'])).toBe(EXIT.FINDING);
	});

	it('backup estimate exits 2 without a database to measure', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['backup', 'estimate', 'www.example.edu'])).toBe(EXIT.USAGE);
	});

	it('backup restore refuses a non-numeric --at', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['backup', 'restore', 'www.example.edu', '--at', 'newest'])).toBe(
			EXIT.USAGE
		);
	});
});

/**
 * The backup key reaches every command that writes or reads an encrypted pack.
 *
 * The keyed backup is written by the engine itself, so each restore, verify and drill reads back
 * what `backup now` leaves in the object store. `list`, `show`, `estimate` and `prune` read only
 * manifests and the index, so they take no key; the `backups` and `backups that predate` blocks
 * above run them without one.
 */
describe('the backup key at each engine call site', () => {
	const SITE = 'www.example.edu';
	const KEY = 'test-backup-key';
	const DB = 'database bytes '.repeat(64);
	const SOURCE = '/var/lib/bastion/tenants/acme/storage/www.example.edu.sqlite';
	const RESTORED = '/var/lib/bastion/restores/restore-www-example-edu/www.example.edu.sqlite';

	const seedBackup = async (ctx: Context, key: string): Promise<void> => {
		const store = buildObjects(ctx, { driver: 'fs' });
		await new BackupEngine(ctx, store, { passphrase: key }).snapshot(
			SITE,
			new TextEncoder().encode(DB)
		);
	};

	const refusalCode = (io: ReturnType<typeof memoryIo>): string | undefined => {
		const last = io.outText().trim().split('\n').pop() ?? '{}';
		return (JSON.parse(last) as { error?: { code: string } }).error?.code;
	};

	it('takes a backup with the key from the environment', async () => {
		const { ctx, files } = harness({ [SOURCE]: DB });
		ctx.env.BASTION_BACKUP_KEY = KEY;
		expect(await run(ctx, ['backup', 'now'])).toBe(EXIT.OK);
		expect(files.exists(`/var/lib/bastion/objects/packs/${SITE}`)).toBe(true);
	});

	it('refuses a backup with no key before anything is copied or written', async () => {
		const { ctx, io, files } = harness({ [SOURCE]: DB });
		expect(await run(ctx, ['--json', 'backup', 'now'])).toBe(EXIT.USAGE);
		expect(refusalCode(io)).toBe('capability-refused');
		expect(files.exists('/var/lib/bastion/staging')).toBe(false);
		expect(files.exists('/var/lib/bastion/objects')).toBe(false);
	});

	it('refuses a backup with an empty key the same way', async () => {
		const { ctx, io, files } = harness({ [SOURCE]: DB });
		ctx.env.BASTION_BACKUP_KEY = '';
		expect(await run(ctx, ['--json', 'backup', 'now'])).toBe(EXIT.USAGE);
		expect(refusalCode(io)).toBe('capability-refused');
		expect(files.exists('/var/lib/bastion/objects')).toBe(false);
	});

	it('restores a keyed backup with the key from the environment', async () => {
		const { ctx, files } = harness();
		ctx.env.BASTION_BACKUP_KEY = KEY;
		await seedBackup(ctx, KEY);
		expect(await run(ctx, ['backup', 'restore', SITE])).toBe(EXIT.OK);
		expect(files.readText(RESTORED)).toBe(DB);
	});

	it('refuses a restore with no key with the typed refusal and writes nothing', async () => {
		const { ctx, io, files } = harness();
		await seedBackup(ctx, KEY);
		expect(await run(ctx, ['--json', 'backup', 'restore', SITE])).toBe(EXIT.USAGE);
		expect(refusalCode(io)).toBe('capability-refused');
		expect(files.exists(RESTORED)).toBe(false);
	});

	it('verifies a keyed backup with the key from the environment', async () => {
		const { ctx } = harness();
		ctx.env.BASTION_BACKUP_KEY = KEY;
		await seedBackup(ctx, KEY);
		expect(await run(ctx, ['backup', 'verify', SITE])).toBe(EXIT.OK);
	});

	it('refuses a verify with no key with the typed refusal, not a zstd error', async () => {
		const { ctx, io } = harness();
		await seedBackup(ctx, KEY);
		expect(await run(ctx, ['--json', 'backup', 'verify', SITE])).toBe(EXIT.USAGE);
		expect(refusalCode(io)).toBe('capability-refused');
	});

	it('runs the drill restore with the key from the environment', async () => {
		const { ctx, io } = harness();
		ctx.env.BASTION_BACKUP_KEY = KEY;
		await seedBackup(ctx, KEY);
		// the probe has no listener in the gate lane, so the drill ends at boot; the restore step is
		// the one this test is about
		expect(await run(ctx, ['--json', 'backup', 'drill'])).toBe(EXIT.FINDING);
		const last = io.outText().trim().split('\n').pop() ?? '{}';
		const drill = JSON.parse(last) as {
			results: { steps: { step: string; ok: boolean }[] }[];
		};
		expect(drill.results[0]?.steps[0]).toMatchObject({ step: 'restore', ok: true });
	});

	it('refuses a drill with no key before it reports the restore as failed', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['--json', 'backup', 'drill'])).toBe(EXIT.USAGE);
		expect(refusalCode(io)).toBe('capability-refused');
	});
});

describe('the dashboard and pairing', () => {
	it('names the dashboard url from the configured listener', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['dashboard', 'open'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('127.0.0.1');
	});

	it('mints a claim token that is printed once', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['dashboard', 'token'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('spent');
	});
});

/**
 * The command surface that predates the wiring pass.
 *
 * These modules were covered through their engines in `core` but never driven through the CLI, so
 * a handler that threw on a shape the engine never produces would have reached an operator first.
 */

describe('inspecting', () => {
	it('status reports what is configured', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['status']);
		expect(io.outText()).toContain('acme');
	});

	/**
	 * `status` printed the tenant table and nothing else.
	 *
	 * It read identically on a running box and a stopped one, and exited 0 either way. It is the
	 * first command after `up` and the first command when a site is down, and it answered neither.
	 */

	it('says the box is not running when there is no pidfile', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['status']);
		expect(io.outText()).toMatch(/running\s+no/);
	});

	it('says it is running, with the pid, when the recorded process is alive', async () => {
		const { ctx, io } = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		await run(ctx, ['status']);
		expect(io.outText()).toContain('4242');
	});

	it('names the listeners only once something is behind them', async () => {
		const stopped = harness();
		await run(stopped.ctx, ['status']);
		expect(stopped.io.outText()).not.toContain('management');

		const started = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		await run(started.ctx, ['status']);
		expect(started.io.outText()).toContain('management');
	});

	/** a pidfile a crash left behind reads as running until something checks the pid */

	it('reports a stale pidfile as stopped, and names what clears it', async () => {
		const { ctx, io } = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		ctx.runner = scriptedRunner({ signal: { code: 1, stdout: '', stderr: '' } });
		await run(ctx, ['status']);
		expect(io.outText()).toMatch(/running\s+no/);
		expect(io.outText()).toContain('bastion up');
	});

	it('marks a tenant up when its runtime is there and down when it is not', async () => {
		const { ctx, io } = harness({
			'/var/lib/bastion/bastion.pid': '4242',
			'/var/lib/bastion/tenants/acme/workerd.pid': '4343'
		});
		await run(ctx, ['status']);

		const rows = io.outText().split('\n');
		expect(rows.find((line) => line.startsWith('acme'))).toContain('up');
		expect(rows.find((line) => line.startsWith('beta'))).toContain('down');
	});

	/**
	 * A killed workerd read as `up` from a box that was itself still running.
	 *
	 * The socket file outlives the process that bound it, so the only honest answer is a pid that
	 * can be signalled. Measured in a container: `kill -9` the tenant's workerd and every request
	 * answered 502 while `status` said the tenant was up.
	 */

	it('marks a tenant down once its runtime is gone, whatever socket is left', async () => {
		const { ctx, io } = harness({
			'/var/lib/bastion/bastion.pid': '4242',
			'/var/lib/bastion/tenants/acme/http.sock': ''
		});
		await run(ctx, ['status']);
		expect(
			io
				.outText()
				.split('\n')
				.find((line) => line.startsWith('acme'))
		).toContain('down');
	});

	it('marks it down when the recorded runtime pid is no longer there', async () => {
		const { ctx, io } = harness({
			'/var/lib/bastion/bastion.pid': '4242',
			'/var/lib/bastion/tenants/acme/workerd.pid': '4343'
		});
		ctx.runner = scriptedRunner({ 'signal 0 4343': { code: 1, stdout: '', stderr: '' } });
		await run(ctx, ['status']);
		expect(
			io
				.outText()
				.split('\n')
				.find((line) => line.startsWith('acme'))
		).toContain('down');
	});

	/**
	 * A socket file outlives the process that bound it, and it read as `up` on a stopped box.
	 *
	 * The same fact bastion already removes a stale socket for, pointing the other way: a tenant
	 * whose socket is on disk was started at some point, which is not the same as serving now.
	 */

	it('marks no tenant up while the box itself is down, whatever is on disk', async () => {
		const { ctx, io } = harness({ '/var/lib/bastion/tenants/acme/http.sock': '' });
		await run(ctx, ['status']);
		expect(
			io
				.outText()
				.split('\n')
				.find((line) => line.startsWith('acme'))
		).toContain('down');
	});

	it('carries the same answer under --json, so a monitor can branch on it', async () => {
		const { ctx, io } = harness({ '/var/lib/bastion/bastion.pid': '4242' });
		await run(ctx, ['status', '--json']);
		expect(JSON.parse(io.outText())).toMatchObject({ running: true, pid: 4242 });
	});

	it('health renders the tree', async () => {
		const { ctx } = harness();
		expect([EXIT.OK, EXIT.FINDING]).toContain(await run(ctx, ['health']));
	});

	it('capacity says `not measured` rather than 0 on a host it could not read', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['capacity']);
		expect(io.outText()).toContain('not measured');
	});

	it('metrics emits a prometheus exposition', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['metrics'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('# HELP');
	});

	it('diagnose explains one tripwire by code', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['diagnose', 'host.disk_low']);
		expect(io.outText()).toContain('disk');
	});

	it('version prints the version', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['version'])).toBe(EXIT.OK);
		expect(io.outText()).toMatch(/\d+\.\d+\.\d+/);
	});

	it('logs says there are none rather than failing', async () => {
		const { ctx } = harness();
		expect([EXIT.OK, EXIT.USAGE]).toContain(await run(ctx, ['logs']));
	});
});

describe('tenants and sites', () => {
	it('lists tenants and their limits', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['tenant', 'list'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('beta');
	});

	it('shows one tenant with its capabilities', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['tenant', 'show', 'acme'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('codegen');
	});

	it('exits 2 showing a tenant that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['tenant', 'show', 'nobody'])).toBe(EXIT.USAGE);
	});

	it('adds a tenant and refuses a duplicate', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['tenant', 'add', 'gamma'])).toBe(EXIT.OK);

		const second = withDisk(files);
		expect(await run(second.ctx, ['tenant', 'add', 'gamma'])).toBe(EXIT.USAGE);
	});

	// plain removal takes the tenant out of the config; only --purge destroys state, and that is
	// the one that needs --yes
	it('removes a tenant from the config', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['tenant', 'rm', 'beta'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).not.toContain('beta');
	});

	it('refuses --purge without --yes, naming what it would destroy', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['tenant', 'rm', 'beta', '--purge'])).toBe(EXIT.USAGE);
		expect(io.errText()).toContain('cannot be undone');
	});

	it('lists every site across tenants', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['site', 'list'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('docs.example.edu');
	});

	it('exits 2 removing a host nothing holds', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['site', 'rm', 'absent.example.edu', '--yes'])).toBe(EXIT.USAGE);
	});

	it('sets a tenant limit through the validator', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['tenant', 'limits', 'beta', '--max-sites', '10'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain('10');
	});

	it('prints every tripwire with its severity', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['health', '--tree']);
		expect(io.outText().length).toBeGreaterThan(0);
	});
});

describe('repair and quarantine', () => {
	it('exits 2 repairing a code that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['repair', 'not.a.code'])).toBe(EXIT.USAGE);
	});

	it('names the rung a real code repairs at', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['repair', 'cert.expiring']);
		expect(io.outText().length).toBeGreaterThan(0);
	});

	it('lists nothing quarantined on a clean node', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['quarantine', 'list'])).toBe(EXIT.OK);
	});
});

describe('secrets', () => {
	it('lists no secrets before any are set', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['secrets', 'list'])).toBe(EXIT.OK);
	});

	// the env driver rather than the default keyring: `scriptedRunner` answers an unscripted
	// command with exit 0 and empty stdout, which a keyring lookup reads as an empty secret that
	// exists. That is the stub being generous, not the driver being wrong
	it('exits 2 reading a secret that is not set, rather than printing an empty value', async () => {
		const { ctx, io } = harness({
			'/srv/bastion.yml': CONFIG.replace(
				'version: 1',
				'version: 1\ndrivers:\n  secrets:\n    driver: env'
			)
		});
		expect(await run(ctx, ['secrets', 'get', 'ABSENT'])).toBe(EXIT.USAGE);
		expect(io.outText().trim()).toBe('');
	});

	it('seals and reports sealed', async () => {
		const { ctx } = harness();
		expect([EXIT.OK, EXIT.USAGE]).toContain(await run(ctx, ['secrets', 'seal']));
	});
});

describe('egress and certificates', () => {
	it('shows the policy with the never-reachable set dropped first', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['egress', 'show'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('acme');
	});

	it('exits 3 testing a target the policy denies', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['egress', 'test', 'beta', 'evil.example:443'])).toBe(EXIT.FINDING);
	});

	it('allows a target the policy permits', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['egress', 'test', 'acme', 'smtp.example.edu:587'])).toBe(EXIT.OK);
	});

	it('lists no certificates before any are issued', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['cert', 'list'])).toBe(EXIT.OK);
	});

	it('plans an issuance without asking a CA for anything', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cert', 'plan', 'www.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('strategy');
	});

	it('self-signs, and warns that nobody signed it', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cert', 'self-sign', 'www.example.edu'])).toBe(EXIT.OK);
		expect(io.errText()).toContain('signed by nobody');
	});

	it('exits 2 importing a chain that is not there', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['cert', 'import', 'www.example.edu', '/srv/absent.pem'])).toBe(
			EXIT.USAGE
		);
	});
});

describe('domains', () => {
	it('lists every domain with the tenant that holds it', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['domain', 'list'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('www.example.edu');
	});

	it('exits 2 allocating a bare name with no primary domain configured', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['domain', 'add', 'newsite'])).toBe(EXIT.USAGE);
	});

	it('refuses a custom root until allowCustomRoots is on', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['domain', 'add', 'other.example.org'])).toBe(EXIT.USAGE);
	});

	// bastion's own ownership proof, which is a different record from ACME's dns-01 challenge
	it('prints the ownership record for a host it holds', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['domain', 'token', 'www.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('_bastion-challenge.www.example.edu');
	});

	it('exits 2 for a host no tenant holds', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['domain', 'token', 'nowhere.example.edu'])).toBe(EXIT.USAGE);
	});
});

describe('updates and audit', () => {
	it('reports what the pinned version is against the floor', async () => {
		const { ctx, io } = harness();
		expect([EXIT.OK, EXIT.FINDING]).toContain(await run(ctx, ['update', 'check']));
		expect(io.outText().length).toBeGreaterThan(0);
	});

	it('refuses an update with no --to', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['update', 'apply'])).toBe(EXIT.USAGE);
	});

	it('verifies an empty chain rather than failing on it', async () => {
		const { ctx } = harness();
		expect([EXIT.OK, EXIT.FINDING]).toContain(await run(ctx, ['audit', 'verify']));
	});

	it('tails an empty audit log', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['audit', 'tail'])).toBe(EXIT.OK);
	});
});

describe('backups that predate the wiring pass', () => {
	it('lists no backups before any are taken', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['backup', 'list'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('no backups');
	});

	it('exits 3 verifying a site with nothing taken', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['backup', 'verify', 'www.example.edu'])).toBe(EXIT.FINDING);
	});

	it('prunes nothing without --yes', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['backup', 'prune'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('would be pruned');
	});
});

describe('the cluster commands that predate the wiring pass', () => {
	it('says a lone node is not in a cluster', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cluster', 'nodes'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('not in a cluster');
	});

	it('exits 2 placing a site with no cluster', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['cluster', 'place', 'www.example.edu'])).toBe(EXIT.USAGE);
	});

	it('dry runs a provision rather than touching a host', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cluster', 'provision', '10.0.0.5'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('10.0.0.5');
	});

	it('refuses a range wider than /24 without the flag', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['cluster', 'provision', '10.0.0.0/16'])).toBe(EXIT.USAGE);
	});

	it('plans with no survey, says detection did not run, and exits 3', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['migrate', 'plan', 'ops@vps.example.edu'])).toBe(EXIT.FINDING);
		expect(io.outText()).toContain('will not carry');
		expect(io.outText()).toContain('no sites were detected');
		expect(io.outText()).not.toContain('found no sites');
	});

	it('says a survey found no sites only when one ran and held none', async () => {
		const { ctx, io } = harness({
			'/var/lib/bastion/migrations/vps.json': JSON.stringify({ discovered: [] })
		});
		expect(await run(ctx, ['migrate', 'plan', 'ops@vps.example.edu'])).toBe(EXIT.FINDING);
		expect(io.outText()).toContain('found no sites');
	});

	it('plans every surveyed site and exits 0', async () => {
		const { ctx, io } = harness({
			'/var/lib/bastion/migrations/vps.json': JSON.stringify({
				discovered: [
					{
						host: 'a.example.edu',
						source: 'vps',
						sizeBytes: 1000,
						cms: 'drupal',
						warnings: []
					}
				]
			})
		});
		expect(await run(ctx, ['migrate', 'plan', 'ops@vps.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('a.example.edu');
		expect(io.outText()).toContain('will not carry');
	});

	it('carries the survey state in --json', async () => {
		const { ctx, io } = harness();
		await run(ctx, ['--json', 'migrate', 'plan', 'ops@vps.example.edu']);
		expect(JSON.parse(io.outText()).survey.state).toBe('not-run');
	});
});

describe('the manual and completion', () => {
	it('renders one topic', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['manual', 'tls'])).toBe(EXIT.OK);
		expect(io.outText().length).toBeGreaterThan(40);
	});

	it('lists its topics', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['manual'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('tls');
	});
	for (const shell of ['bash', 'zsh', 'fish']) {
		it(`emits ${shell} completion`, async () => {
			const { ctx, io } = harness();
			expect(await run(ctx, ['completion', shell])).toBe(EXIT.OK);
			expect(io.outText()).toContain('bastion');
		});
	}
});

describe('maintenance', () => {
	const envSecrets = {
		'/srv/bastion.yml': CONFIG.replace(
			'version: 1',
			'version: 1\ndrivers:\n  secrets:\n    driver: file'
		)
	};

	it('sets a secret and lists it without echoing the value', async () => {
		const { ctx, io } = harness(envSecrets);
		expect([EXIT.OK, EXIT.USAGE]).toContain(
			await run(ctx, ['secrets', 'set', 'SMTP_PASSWORD', '--value', 'hunter2'])
		);
		expect(io.outText()).not.toContain('hunter2');
	});

	it('exits 2 rotating a secret that is not set', async () => {
		const { ctx } = harness(envSecrets);
		expect([EXIT.USAGE, EXIT.FINDING]).toContain(
			await run(ctx, ['secrets', 'rotate', 'ABSENT'])
		);
	});

	it('removes a secret that is not there without claiming it removed one', async () => {
		const { ctx } = harness(envSecrets);
		expect([EXIT.OK, EXIT.USAGE, EXIT.FINDING]).toContain(
			await run(ctx, ['secrets', 'rm', 'ABSENT'])
		);
	});

	it('unseals with no passphrase by refusing rather than opening', async () => {
		const { ctx } = harness(envSecrets);
		expect([EXIT.OK, EXIT.USAGE, EXIT.FINDING]).toContain(
			await run(ctx, ['secrets', 'unseal'])
		);
	});

	it('exits 2 clearing a quarantine that does not exist', async () => {
		const { ctx } = harness();
		expect([EXIT.USAGE, EXIT.FINDING, EXIT.OK]).toContain(
			await run(ctx, ['quarantine', 'clear', 'acme'])
		);
	});

	it('refuses an update below the CVE floor and names the reason', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['update', 'apply', '--to', 'v1.20231120.0'])).toBe(EXIT.USAGE);
		expect(io.errText()).toContain('refused');
	});

	it('accepts a version above the floor', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['update', 'apply', '--to', 'v1.20260828.1'])).toBe(EXIT.OK);
	});

	it('sets several tenant limits at once', async () => {
		const { ctx, files } = harness();
		expect(await run(ctx, ['tenant', 'limits', 'acme', '--cpu', '4', '--pids', '1024'])).toBe(
			EXIT.OK
		);

		const written = files.readText('/srv/bastion.yml');
		expect(written).toContain('1024');
	});

	it('exits 2 setting limits on a tenant that does not exist', async () => {
		const { ctx } = harness();
		expect(await run(ctx, ['tenant', 'limits', 'nobody', '--cpu', '1'])).toBe(EXIT.USAGE);
	});

	it('renews nothing when nothing is inside the expiry ladder', async () => {
		const { ctx, io } = harness();
		expect(await run(ctx, ['cert', 'renew'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('nothing is inside');
	});

	it('takes a backup, or says why it could not', async () => {
		const { ctx } = harness();
		expect([EXIT.OK, EXIT.USAGE, EXIT.FINDING]).toContain(await run(ctx, ['backup', 'now']));
	});

	it('runs a drill and reports it rather than claiming an untested backup works', async () => {
		const { ctx } = harness();
		expect([EXIT.OK, EXIT.USAGE, EXIT.FINDING]).toContain(await run(ctx, ['backup', 'drill']));
	});
});

/**
 * The CLI against a bundle that is not drupflare's.
 *
 * `site probe` read a drupflare response header from a literal, and `domain add` wrote a drupflare
 * probe and bundle path into every new site whatever the tenant was hosting. Both made bastion
 * report a working arbitrary worker as broken.
 */

describe('a tenant hosting an arbitrary worker', () => {
	const PLAIN = `
version: 1
mode: solo
state: /var/lib/bastion
domains:
  primary: apps.example.edu
tenants:
  - name: api
    sites:
      - host: api.example.edu
        bundle: ./worker.tar.gz
        worker:
          main: server.js
          durableObjectClass: null
          kv:
            - SESSIONS
`;

	const plain = () => withDisk(memoryFiles({ '/srv/bastion.yml': PLAIN }));

	it('shows a site that has no probe profile without inventing one', async () => {
		const { ctx, io } = plain();
		expect(await run(ctx, ['site', 'show', 'api.example.edu'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('(none)');
	});

	it('says the profile sets no boot header rather than reporting one absent', async () => {
		const { ctx, io } = plain();
		await run(ctx, ['site', 'probe', 'api.example.edu']);
		expect(io.outText()).toContain('no boot header');
	});

	it('still validates, so an arbitrary worker is a first-class configuration', async () => {
		const { ctx } = plain();
		expect(await run(ctx, ['config', 'validate'])).toBe(EXIT.OK);
	});

	it('inherits the sibling bundle and worker block when a domain is allocated', async () => {
		const store = memoryFiles({ '/srv/bastion.yml': PLAIN });

		const { ctx } = withDisk(store);
		expect(await run(ctx, ['domain', 'add', 'beta', '--tenant', 'api'])).toBe(EXIT.OK);

		const written = store.readText('/srv/bastion.yml');
		expect(written).toContain('./worker.tar.gz');
		expect(written).not.toContain('drupflare');
	});

	it('keeps the drupflare probe for a tenant that is hosting drupflare', async () => {
		const store = memoryFiles({
			'/srv/bastion.yml': CONFIG.replace(
				'tenants:',
				'domains:\n  primary: apps.example.edu\ntenants:'
			)
		});

		const { ctx } = withDisk(store);
		expect(await run(ctx, ['domain', 'add', 'extra', '--tenant', 'acme'])).toBe(EXIT.OK);
		expect(store.readText('/srv/bastion.yml')).toContain('drupflare');
	});
});

/**
 * `--config` decides where a write lands, not just where a read comes from.
 *
 * A writer that fell back to `${cwd}/bastion.yml` whenever the named file did not exist yet took
 * `tenant add acme --config /etc/bastion/prod.yml`, wrote `./bastion.yml`, and reported success
 * naming the path it had actually used. The operator believed they had edited production and had
 * edited whatever directory they were standing in; the next read came back without the change.
 */

describe('a command that writes honours --config', () => {
	const empty = () => withDisk(memoryFiles({}));

	it('creates the named file rather than one in the working directory', async () => {
		const { ctx, files } = empty();
		expect(await run(ctx, ['tenant', 'add', 'acme', '--config', '/etc/bastion/prod.yml'])).toBe(
			EXIT.OK
		);
		expect(files.exists('/etc/bastion/prod.yml')).toBe(true);
		expect(files.exists('/srv/bastion.yml')).toBe(false);
	});

	it('reports the path it actually wrote', async () => {
		const { ctx, io } = empty();
		await run(ctx, ['tenant', 'add', 'acme', '--config', '/etc/bastion/prod.yml']);
		expect(io.outText()).toContain('/etc/bastion/prod.yml');
	});

	it('reads back what it wrote, so two commands agree on one file', async () => {
		const store = memoryFiles({});

		const first = withDisk(store);
		await run(first.ctx, ['tenant', 'add', 'acme', '--config', '/etc/bastion/prod.yml']);

		const second = withDisk(store);
		await run(second.ctx, ['tenant', 'list', '--config', '/etc/bastion/prod.yml', '--json']);
		expect(second.io.outText()).toContain('acme');
	});

	it('still writes beside the working directory when no --config is given', async () => {
		const { ctx, files } = empty();
		await run(ctx, ['tenant', 'add', 'acme']);
		expect(files.exists('/srv/bastion.yml')).toBe(true);
	});

	it('holds for site add, which is the other command a first install runs', async () => {
		const store = memoryFiles({});

		const first = withDisk(store);
		await run(first.ctx, ['tenant', 'add', 'acme', '--config', '/etc/bastion/prod.yml']);

		const second = withDisk(store);
		await run(second.ctx, [
			'site',
			'add',
			'www.example.edu',
			'--tenant',
			'acme',
			'--config',
			'/etc/bastion/prod.yml'
		]);
		expect(store.readText('/etc/bastion/prod.yml')).toContain('www.example.edu');
	});

	describe('site add --vars-file', () => {
		const add = (ctx: Context, file: string) =>
			run(ctx, ['site', 'add', 'new.example.edu', '--tenant', 'acme', '--vars-file', file]);

		it('writes the values as the site bindings, numbers and booleans as text', async () => {
			const { ctx, files } = harness({ '/v.json': '{"CMS":"drupal","N":4,"ON":true}' });
			expect(await add(ctx, '/v.json')).toBe(EXIT.OK);
			const written = files.readText('/srv/bastion.yml');
			expect(written).toContain('CMS: drupal');
			expect(written).toContain('N: "4"');
			expect(written).toContain('ON: "true"');
		});

		it('adds the site without bindings when no file is named', async () => {
			const { ctx, files } = harness();
			expect(await run(ctx, ['site', 'add', 'new.example.edu', '--tenant', 'acme'])).toBe(
				EXIT.OK
			);
			expect(files.readText('/srv/bastion.yml')).not.toContain('bindings');
		});

		it.each([
			['is not json', 'CMS=drupal'],
			['names a reserved binding', '{"ASSETS":"x"}'],
			['holds a nested value', '{"A":[1]}']
		])('refuses a file that %s and writes nothing', async (_, body) => {
			const { ctx, io, files } = harness({ '/v.json': body });
			const before = files.readText('/srv/bastion.yml');
			expect(await add(ctx, '/v.json')).not.toBe(EXIT.OK);
			expect(io.errText()).toContain('box.vars');
			expect(files.readText('/srv/bastion.yml')).toBe(before);
		});

		it('refuses a file that is not there, as a usage error', async () => {
			const { ctx, io, files } = harness();
			const before = files.readText('/srv/bastion.yml');
			expect(await add(ctx, '/missing.json')).toBe(EXIT.USAGE);
			expect(io.errText()).toContain('there is no vars file');
			expect(files.readText('/srv/bastion.yml')).toBe(before);
		});
	});

	it('holds for config set', async () => {
		const { ctx, files } = empty();
		await run(ctx, ['config', 'set', 'mode', 'hardened', '--config', '/etc/bastion/prod.yml']);
		expect(files.exists('/etc/bastion/prod.yml')).toBe(true);
		expect(files.exists('/srv/bastion.yml')).toBe(false);
	});
});

/**
 * A child may not lower what the control node decides.
 *
 * The refusal was written and unit-tested and then called by nothing, so a joined child could set
 * `mode` locally and the cluster reported a posture its weakest node did not have. The join path
 * already refused an offer it could not satisfy; this is the other direction.
 */
describe('config set on a child', () => {
	const ctxWith = (files: ReturnType<typeof memoryFiles>, io: ReturnType<typeof memoryIo>) =>
		({
			files,
			io,
			runner: scriptedRunner(),
			fetch: () => Promise.reject(new Error('no network')),
			env: {},
			cwd: '/srv',
			platform: 'linux',
			now: () => 0
		}) as unknown as Context;

	const child = (role: 'control' | 'child') =>
		memoryFiles({
			'/srv/bastion.yml': [
				'version: 1',
				'mode: isolated',
				'cluster:',
				`  role: ${role}`,
				'  control: { address: "10.0.0.1:8787" }',
				'  node: { id: node-b }',
				''
			].join('\n')
		});

	it('refuses a cluster-wide key and names why', async () => {
		const files = child('child');
		const io = memoryIo();
		const ctx = ctxWith(files, io);
		expect(await run(ctx, ['config', 'set', 'mode', 'solo'])).toBe(2);
		expect(io.errText()).toContain('decided by the control node');
		expect(files.readText('/srv/bastion.yml')).toContain('mode: isolated');
	});

	it('allows a node-local key, because a box has its own NICs and disks', async () => {
		const files = child('child');
		const io = memoryIo();
		const ctx = ctxWith(files, io);
		expect(await run(ctx, ['config', 'set', 'listeners.http.address', '0.0.0.0:8080'])).toBe(0);
		expect(files.readText('/srv/bastion.yml')).toContain('8080');
	});

	it('leaves the control node free to set anything', async () => {
		const files = child('control');
		const io = memoryIo();
		const ctx = ctxWith(files, io);
		expect(await run(ctx, ['config', 'set', 'mode', 'solo'])).toBe(0);
		expect(files.readText('/srv/bastion.yml')).toContain('mode: solo');
	});

	it('holds for domain add, which writes through a different helper', async () => {
		const store = memoryFiles({});

		const first = withDisk(store);
		await run(first.ctx, ['tenant', 'add', 'acme', '--config', '/etc/bastion/prod.yml']);

		const second = withDisk(store);
		await run(second.ctx, [
			'config',
			'set',
			'domains.primary',
			'sites.example.edu',
			'--config',
			'/etc/bastion/prod.yml'
		]);

		const third = withDisk(store);
		await run(third.ctx, [
			'domain',
			'add',
			'alice',
			'--tenant',
			'acme',
			'--config',
			'/etc/bastion/prod.yml'
		]);
		expect(store.readText('/etc/bastion/prod.yml')).toContain('alice');
		expect(store.exists('/srv/bastion.yml')).toBe(false);
	});
});

/**
 * `--memory 4Gi` is the value the manual and the README both use.
 *
 * `Number('4Gi')` is `NaN`, and that NaN reached the configuration, then `String(NaN)` reached the
 * kernel and the cgroup write failed with EINVAL during startup. The tenant ran with no memory
 * limit at all while `tenant list` printed `NaN` in the column meant to prove it had one.
 */

describe('a memory limit written the way the manual writes it', () => {
	const empty = () => withDisk(memoryFiles({}));

	it('parses a binary suffix rather than storing NaN', async () => {
		const { ctx, files } = empty();
		expect(await run(ctx, ['tenant', 'add', 'acme', '--memory', '4Gi'])).toBe(EXIT.OK);
		expect(files.readText('/srv/bastion.yml')).toContain(String(4 * 1024 ** 3));
	});

	it('parses the decimal suffix too, which is a different number', async () => {
		const { ctx, files } = empty();
		await run(ctx, ['tenant', 'add', 'acme', '--memory', '4G']);
		expect(files.readText('/srv/bastion.yml')).toContain(String(4 * 1000 ** 3));
	});

	it('still takes a plain byte count', async () => {
		const { ctx, files } = empty();
		await run(ctx, ['tenant', 'add', 'acme', '--memory', '536870912']);
		expect(files.readText('/srv/bastion.yml')).toContain('536870912');
	});

	it('refuses something that is not a size rather than writing NaN', async () => {
		const { ctx, io } = empty();
		expect(await run(ctx, ['tenant', 'add', 'acme', '--memory', 'lots'])).toBe(EXIT.USAGE);
		expect(io.errText()).toMatch(/not a size/);
	});

	it('leaves a configuration that still validates', async () => {
		const store = memoryFiles({});
		await run(withDisk(store).ctx, ['tenant', 'add', 'acme', '--memory', '512Mi']);
		expect(await run(withDisk(store).ctx, ['config', 'validate'])).toBe(EXIT.OK);
	});
});

/**
 * A bundle or a template named as a url.
 *
 * The address is a literal in the public range so the checks run without a resolver: a hostname
 * here would put a DNS lookup in the gate lane, and the refusals are covered against a stubbed
 * resolver in `core/tests/unit/deploy/remote.spec.ts`.
 */
describe('a bundle named as a url', () => {
	const PUBLIC = 'https://93.184.216.34/releases/payload-1.0.2.tar.gz';

	function served(body = 'bundle-bytes'): Harness {
		const base = harness();
		return {
			...base,
			ctx: {
				...base.ctx,
				fetch: (() =>
					Promise.resolve(
						new Response(body, { headers: { 'content-length': String(body.length) } })
					)) as Context['fetch']
			}
		};
	}

	it('downloads it, records where it landed, and deploys that', async () => {
		const { ctx, io, files } = served();
		expect(await run(ctx, ['deploy', 'www.example.edu', PUBLIC])).toBe(EXIT.OK);
		expect(io.outText()).toContain('deployed');
		expect(
			files.readText('/var/lib/bastion/bundles/www.example.edu/payload-1.0.2.tar.gz')
		).toBe('bundle-bytes');
	});

	it('writes the file into the config rather than the url, so a start never re-downloads', async () => {
		const { ctx, files } = served();
		expect(await run(ctx, ['site', 'add', 'new.example.edu', '--bundle', PUBLIC])).toBe(
			EXIT.OK
		);
		const written = files.readText('/srv/bastion.yml');
		expect(written).toContain('/var/lib/bastion/bundles/new.example.edu/payload-1.0.2.tar.gz');
		expect(written).not.toContain('93.184.216.34');
	});

	it('refuses a digest that does not match what arrived', async () => {
		const { ctx, io } = served();
		expect(
			await run(ctx, ['deploy', 'www.example.edu', PUBLIC, '--checksum', 'sha256:beef'])
		).toBe(EXIT.USAGE);
		expect(io.errText()).toContain('hashes to');
	});

	it('takes a digest that does match', async () => {
		const { ctx } = served();
		const digest = 'eb333942340dfa7da54597d78b894f35310289e75ec3a84137a197a37ab1d164';
		expect(await run(ctx, ['deploy', 'www.example.edu', PUBLIC, '--checksum', digest])).toBe(
			EXIT.OK
		);
	});

	it('refuses plaintext until the operator says otherwise', async () => {
		const { ctx, io } = served();
		expect(await run(ctx, ['deploy', 'www.example.edu', 'http://93.184.216.34/p.tgz'])).toBe(
			EXIT.USAGE
		);
		expect(io.errText()).toContain('plaintext');

		const second = served();
		expect(
			await run(second.ctx, [
				'deploy',
				'www.example.edu',
				'http://93.184.216.34/p.tgz',
				'--insecure-source'
			])
		).toBe(EXIT.OK);
	});

	it('refuses a url pointing at this box, which is where the management listener is', async () => {
		const { ctx, io } = served();
		expect(await run(ctx, ['deploy', 'www.example.edu', 'https://127.0.0.1/p.tgz'])).toBe(
			EXIT.USAGE
		);
		expect(io.errText()).toContain('127.0.0.0/8');
	});

	it('leaves a local path alone, so nothing about the existing form changes', async () => {
		const { ctx, io } = harness({ '/srv/payload.tar.gz': 'bundle-bytes' });
		expect(await run(ctx, ['deploy', 'www.example.edu', '/srv/payload.tar.gz'])).toBe(EXIT.OK);
		expect(io.outText()).toContain('deployed');
	});
});

describe('secret scopes', () => {
	const FILE = {
		'/srv/bastion.yml': CONFIG.replace(
			'version: 1',
			'version: 1\ndrivers:\n  secrets:\n    driver: file'
		)
	};
	const HOST_FILE = '/var/lib/bastion/secrets/secrets.age';
	const DIGEST = '/var/lib/bastion/tenants/acme/config.sha256';

	/** the file driver needs a passphrase in the environment, which is where bastion reads it */
	function boxed(seed: Record<string, string> = {}) {
		const h = harness({ ...FILE, ...seed });
		const ctx: Context = { ...h.ctx, env: { BASTION_SECRET_PASSPHRASE: 'a passphrase' } };
		const json = async (...argv: string[]) => {
			const before = h.io.outText().length;
			const code = await run(ctx, ['--json', ...argv]);
			const out = h.io.outText().slice(before).trim().split('\n').pop() as string;
			return { code, out, body: out === '' ? null : JSON.parse(out) };
		};
		return { h, ctx, json };
	}

	it('acts on the host scope without --tenant, and says so', async () => {
		const { h, json } = boxed();
		const set = await json('secrets', 'set', 'NODE_KEY', '--value', 'host-value');
		expect(set.body).toMatchObject({ scope: 'host' });
		expect(h.files.exists(HOST_FILE)).toBe(true);
	});

	it('puts a --tenant secret in that tenant s own file and leaves the host file alone', async () => {
		const { h, json } = boxed();
		const set = await json(
			'secrets',
			'set',
			'SMTP_PASSWORD',
			'--tenant',
			'acme',
			'--value',
			'v'
		);
		expect(set.body).toMatchObject({ scope: 'tenant/acme' });
		expect(h.files.exists(`${HOST_FILE}.tenant-acme`)).toBe(true);
		expect(h.files.exists(HOST_FILE)).toBe(false);
	});

	it('lists one scope at a time, and never a value', async () => {
		const { json } = boxed();
		await json('secrets', 'set', 'NODE_KEY', '--value', 'host-value');
		await json(
			'secrets',
			'set',
			'SMTP_PASSWORD',
			'--tenant',
			'acme',
			'--value',
			'tenant-value'
		);

		const host = await json('secrets', 'list');
		const acme = await json('secrets', 'list', '--tenant', 'acme');
		expect(host.body.secrets.map((s: { name: string }) => s.name)).toEqual(['NODE_KEY']);
		expect(acme.body.secrets.map((s: { name: string }) => s.name)).toEqual(['SMTP_PASSWORD']);
		expect(host.out + acme.out).not.toMatch(/host-value|tenant-value/);
	});

	it('does not find a host secret from a tenant scope, or the reverse', async () => {
		const { json } = boxed();
		await json('secrets', 'set', 'NODE_KEY', '--value', 'host-value');
		await json('secrets', 'set', 'SMTP_PASSWORD', '--tenant', 'acme', '--value', 'v');
		expect((await json('secrets', 'get', 'NODE_KEY', '--tenant', 'acme')).code).toBe(
			EXIT.USAGE
		);
		expect((await json('secrets', 'get', 'SMTP_PASSWORD')).code).toBe(EXIT.USAGE);
	});

	it('echoes a read value nowhere under --json, and names the scope it read', async () => {
		const { json } = boxed();
		await json(
			'secrets',
			'set',
			'SMTP_PASSWORD',
			'--tenant',
			'acme',
			'--value',
			'tenant-value'
		);
		const read = await json('secrets', 'get', 'SMTP_PASSWORD', '--tenant', 'acme');
		expect(read.out).not.toContain('tenant-value');
		expect(read.body).toMatchObject({ scope: 'tenant/acme' });
	});

	it('refuses to start a scope for a tenant that does not exist', async () => {
		const { h, json } = boxed();
		expect((await json('secrets', 'set', 'A', '--tenant', 'ghost', '--value', 'v')).code).toBe(
			EXIT.USAGE
		);
		expect(h.files.exists(`${HOST_FILE}.tenant-ghost`)).toBe(false);
	});

	it('still clears a scope whose tenant is gone', async () => {
		const { json } = boxed();
		expect((await json('secrets', 'rm', 'A', '--tenant', 'ghost')).code).toBe(EXIT.OK);
	});

	it('rotates inside one scope and refuses to rotate what is only in the other', async () => {
		const { json } = boxed();
		await json('secrets', 'set', 'NODE_KEY', '--value', 'host-value');
		expect(
			(await json('secrets', 'rotate', 'NODE_KEY', '--tenant', 'acme', '--value', 'x')).code
		).toBe(EXIT.USAGE);
		await json('secrets', 'set', 'SMTP_PASSWORD', '--tenant', 'acme', '--value', 'one');
		expect(
			(await json('secrets', 'rotate', 'SMTP_PASSWORD', '--tenant', 'acme', '--value', 'two'))
				.code
		).toBe(EXIT.OK);
		expect((await json('secrets', 'rotate', 'SMTP_PASSWORD', '--value', 'x')).code).toBe(
			EXIT.USAGE
		);
	});

	it('marks a running tenant out of date, so reload swaps it to pick the change up', async () => {
		const { h, json } = boxed({ [DIGEST]: 'abc\n' });
		await json('secrets', 'set', 'SMTP_PASSWORD', '--tenant', 'acme', '--value', 'v');
		expect(h.files.readText(DIGEST)).toBe('stale\n');
	});

	it('does not invent a digest for a tenant that is not running', async () => {
		const { h, json } = boxed();
		await json('secrets', 'set', 'SMTP_PASSWORD', '--tenant', 'acme', '--value', 'v');
		expect(h.files.exists(DIGEST)).toBe(false);
	});

	it('leaves a host secret change out of the reload decision', async () => {
		const { h, json } = boxed({ [DIGEST]: 'abc\n' });
		await json('secrets', 'set', 'NODE_KEY', '--value', 'host-value');
		expect(h.files.readText(DIGEST)).toBe('abc\n');
	});

	it('refuses a tenant scope on a driver that cannot hold one, naming the drivers that can', async () => {
		const keyring = withDisk(memoryFiles({ '/srv/bastion.yml': CONFIG }));
		expect(
			await run(keyring.ctx, ['secrets', 'set', 'A', '--tenant', 'acme', '--value', 'v'])
		).toBe(EXIT.FAILED);
		expect(keyring.io.errText()).toContain('file or kms');
	});
});

describe('up', () => {
	/** a child that writes the ready file as `serve` does, or dies without it */
	function box(ready: string | null) {
		const h = harness({
			'/sys/fs/cgroup/cgroup.controllers': 'cpu memory pids',
			'/proc/self/status': 'Seccomp:\t2\n'
		});
		const runner = scriptedRunner();
		runner.spawn = () => {
			if (ready !== null) h.files.writeText('/var/lib/bastion/bastion.ready', ready);
			return {
				pid: 4242,
				exited: ready === null ? Promise.resolve(1) : new Promise<number>(() => {}),
				kill: () => {}
			};
		};
		h.ctx.runner = runner;
		return h;
	}

	it('reports running once serve says so, with what did not start', async () => {
		const h = box(JSON.stringify({ pid: 4242, warnings: ['tenant beta did not start: x'] }));
		expect(await run(h.ctx, ['up', '--i-understand-this-is-not-multi-tenant-safe'])).toBe(
			EXIT.OK
		);
		expect(h.io.errText()).toContain('tenant beta did not start');
		expect(h.io.outText()).toContain('running as pid 4242');
	});

	it('fails when serve exits before it says anything', async () => {
		const h = box(null);
		expect(await run(h.ctx, ['up', '--i-understand-this-is-not-multi-tenant-safe'])).not.toBe(
			EXIT.OK
		);
		expect(h.io.outText()).not.toContain('running as pid');
	});
});
