import { describe, expect, it } from 'vitest';
import { memoryAdapters } from '../../../src/adapters/build';
import { defaultConfig } from '../../../src/config/defaults';
import { writeConfig } from '../../../src/config/file';
import type { BastionConfig, SiteConfig } from '../../../src/config/types';
import { defaultContext } from '../../../src/context';
import { recordingListenerHost } from '../../../src/front/listener';
import { scriptedRunner } from '../../../src/host/exec';
import { memoryFiles } from '../../../src/host/files';
import { memoryIo } from '../../../src/io';
import { cgroupPath } from '../../../src/isolation/cgroups';
import { envSecrets, fileSecrets, tenantScope, type SecretStore } from '../../../src/secrets/store';
import { Runtime, markStale } from '../../../src/serve/runtime';
import { SessionStore } from '../../../src/serve/session';
import { siteSocket } from '../../../src/serve/sites';
import { bundleFrom } from '../../../src/serve/static';
import { TokenStore } from '../../../src/serve/tokens';

/** an absolute path, because a relative one resolves against the process working directory */
const BUNDLE = '/srv/bundle';

const LINUX = {
	'/sys/fs/cgroup/cgroup.controllers': 'cpu memory pids',
	'/proc/self/ns/net': '',
	'/sys/module/apparmor/parameters/enabled': 'Y',
	'/proc/self/status': 'Seccomp:\t2\n',
	'/dev/kvm': '',
	'/usr/bin/ip': '',
	'/usr/bin/aa-exec': '',
	'/usr/bin/systemd-run': ''
};

function harness(over: Partial<BastionConfig> = {}, seed: Record<string, string> = LINUX) {
	const config = { ...defaultConfig(), ...over };
	const files = memoryFiles(seed);
	const runner = scriptedRunner();
	const io = memoryIo();
	const ctx = {
		...defaultContext(),
		files,
		runner,
		io,
		env: { PATH: '/usr/bin' },
		now: () => 1000
	};
	const host = recordingListenerHost();
	const upstream = async () => new Response('ok');
	return { ctx, files, runner, io, host, config, upstream };
}

describe('Runtime.preflight', () => {
	it('refuses a mode this host cannot run rather than starting a weaker one', () => {
		const h = harness({ mode: 'isolated' }, {});
		// no mechanism files at all, so even on linux the mode is unavailable
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		expect(() => runtime.preflight()).toThrow(/will not run a weaker mode/);
	});

	it('refuses two tenants in solo without the acknowledgement', () => {
		const h = harness({
			mode: 'solo',
			tenants: [
				{ name: 'a', sites: [] },
				{ name: 'b', sites: [] }
			]
		});
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		expect(() => runtime.preflight()).toThrow(/not multi-tenant safe/);
	});

	it('accepts two tenants in solo once acknowledged, and still warns', () => {
		const h = harness({
			mode: 'solo',
			tenants: [
				{ name: 'a', sites: [] },
				{ name: 'b', sites: [] }
			]
		});
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			acknowledgeUnsafeMode: true,
			platform: 'linux'
		});
		expect(runtime.preflight().warnings[0]).toContain('not multi-tenant safe');
	});
});

describe('Runtime.startTenant', () => {
	function runtimeFor(mode: BastionConfig['mode']) {
		const h = harness({
			mode,
			tenants: [{ name: 'acme', sites: [], limits: { cpu: '2', memory: 4096 } }]
		});
		return {
			h,
			runtime: new Runtime(h.ctx, {
				config: h.config,
				host: h.host,
				upstream: h.upstream,
				binary: '/usr/local/bin/workerd',
				adapters: memoryAdapters,
				platform: 'linux'
			})
		};
	}

	it('creates the cgroup BEFORE the process, so the pid can be attached at once', async () => {
		const { h, runtime } = runtimeFor('solo');
		await runtime.startTenant('acme');
		expect(h.files.readText(`${cgroupPath('acme')}/memory.max`)).toBe('4096');
		expect(h.files.readText(`${cgroupPath('acme')}/cgroup.procs`)).toBe('4242');
	});

	/**
	 * The supervisor's restart loop had no caller.
	 *
	 * `startTenant` called `start()`, which spawns once and returns, so `run()` -- the loop with the
	 * backoff, the jitter and the crash-loop breaker -- was dead code and `runtime.workerd_restart`
	 * and `runtime.crash_loop` could never fire. Measured in a container: `kill -9` the tenant's
	 * workerd and eight seconds later nothing was running and every request answered 502.
	 */
	/**
	 * A tenant that stays up.
	 *
	 * The scripted spawn resolves `exited` at once, so the loop reads a clean exit, resets the
	 * attempt count and clears the pid before an assertion can see any of it. A workerd that keeps
	 * running is what every one of these is about.
	 */
	function serving(mode: BastionConfig['mode'] = 'solo') {
		const made = runtimeFor(mode);
		const spawn = made.h.runner.spawn;
		made.h.runner.spawn = (command, args, options) => ({
			...spawn(command, args, options),
			exited: new Promise<number>(() => {})
		});
		return made;
	}

	/** the same, with a site, so the adapter sockets and the generated capnp are real */
	function servingSite() {
		const h = harness({
			state: '/var/lib/bastion',
			tenants: [{ name: 'acme', sites: [{ host: 'a.example.edu', bundle: BUNDLE }] }]
		});
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		const spawn = h.runner.spawn;
		h.runner.spawn = (command, args, options) => ({
			...spawn(command, args, options),
			exited: new Promise<number>(() => {})
		});
		return {
			h,
			runtime: new Runtime(h.ctx, {
				config: h.config,
				host: h.host,
				upstream: h.upstream,
				binary: '/usr/local/bin/workerd',
				adapters: memoryAdapters,
				platform: 'linux'
			})
		};
	}

	it('drives the restart loop rather than spawning once and walking away', async () => {
		const { h, runtime } = serving();
		await runtime.startTenant('acme');
		expect(runtime.supervisorFor('acme')?.snapshot().state).toBe('running');
		expect(h.runner.calls.filter((call) => call.mode === 'spawn')).toHaveLength(1);
	});

	it('records the runtime pid, which is the only honest answer status can read', async () => {
		const { h, runtime } = serving();
		await runtime.startTenant('acme');
		expect(h.files.readText('/var/lib/bastion/tenants/acme/workerd.pid')).toBe('4242');
	});

	/**
	 * A swap is a process swap, because workerd has no in-place reload.
	 *
	 * What it buys over `restart` is the blast radius: the tenants that did not change keep their
	 * Durable Objects resident, which on a box holding a department's sites is the difference
	 * between one site blinking and all of them.
	 */
	it('starts the tenant again on the configuration now on disk', async () => {
		const { h, runtime } = serving();
		await runtime.startTenant('acme');
		const before = h.runner.calls.filter((call) => call.mode === 'spawn').length;
		await runtime.swapTenant('acme');
		expect(h.runner.calls.filter((call) => call.mode === 'spawn').length).toBe(before + 1);
		expect(runtime.supervisorFor('acme')?.snapshot().state).toBe('running');
	});

	it('takes the adapter sockets down with the old process and binds them again', async () => {
		const { h, runtime } = servingSite();
		await runtime.startTenant('acme');
		const bound = h.host.bound.length;
		await runtime.swapTenant('acme');
		expect(h.host.bound.length).toBeGreaterThan(bound);
		expect(h.host.stopped.length).toBeGreaterThan(0);
	});

	it('swaps only the tenant whose digest moved', async () => {
		const { h, runtime } = serving();
		await runtime.startTenant('acme');
		expect(await runtime.swapChanged()).toEqual([]);

		h.files.remove('/var/lib/bastion/tenants/acme/config.sha256');
		expect(await runtime.swapChanged()).toEqual(['acme']);
	});

	it('never swaps a suspended tenant; a running one is stopped instead', async () => {
		const { h, runtime } = serving();
		await runtime.startTenant('acme');
		h.files.remove('/var/lib/bastion/tenants/acme/config.sha256');
		(h.config.tenants[0] as { suspended?: boolean }).suspended = true;
		expect(await runtime.swapChanged()).toEqual([]);
		expect(runtime.running).toEqual([]);
	});

	/**
	 * The CLI is a different process, so it asks through a file under `state`.
	 *
	 * A signal carries no payload and the management API needs a credential and a listener that may
	 * be the thing that is broken. The request is removed as it is picked up, so a crash mid-swap
	 * does not replay it forever.
	 */
	it('answers nothing when no reload was asked for', async () => {
		const { runtime } = serving();
		expect(await runtime.serveReloadRequest()).toBeNull();
	});

	it('performs the swap a request asks for and writes the outcome beside it', async () => {
		const { h, runtime } = serving();
		await runtime.startTenant('acme');
		h.files.remove('/var/lib/bastion/tenants/acme/config.sha256');
		h.files.writeText('/var/lib/bastion/reload.request', '{}');

		const outcome = await runtime.serveReloadRequest();
		expect(outcome?.swapped).toEqual(['acme']);
		expect(h.files.exists('/var/lib/bastion/reload.request')).toBe(false);
		expect(JSON.parse(h.files.readText('/var/lib/bastion/reload.outcome')).swapped).toEqual([
			'acme'
		]);
	});

	/** one tenant that will not come back must not take the others with it */
	it('names a tenant whose new configuration would not start, and carries on', async () => {
		const { h, runtime } = servingSite();
		await runtime.startTenant('acme');
		h.files.remove('/var/lib/bastion/tenants/acme/config.sha256');
		// the bundle the site names is gone, so regenerating its configuration refuses
		h.files.remove(`${BUNDLE}/index.js`);
		h.files.writeText('/var/lib/bastion/reload.request', '{}');

		const outcome = await runtime.serveReloadRequest();
		expect(outcome?.swapped).toEqual([]);
		expect(outcome?.failed[0]?.tenant).toBe('acme');
	});

	it('forgets that pid once the tenant stops, so nothing reads a dead one as alive', async () => {
		const { h, runtime } = runtimeFor('solo');
		await runtime.startTenant('acme');
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(h.files.exists('/var/lib/bastion/tenants/acme/workerd.pid')).toBe(false);
	});

	/** workerd refuses to bind over a socket the dead process still holds */
	it('clears the listen socket before the spawn, not once per startTenant', async () => {
		const { h, runtime } = runtimeFor('solo');
		h.files.writeText('/var/lib/bastion/tenants/acme/http.sock', '');
		await runtime.startTenant('acme');
		expect(h.files.exists('/var/lib/bastion/tenants/acme/http.sock')).toBe(false);
	});

	it('wraps the process in hardened and leaves it bare in solo', async () => {
		const solo = runtimeFor('solo');
		await solo.runtime.startTenant('acme');
		expect(solo.h.runner.calls.find((c) => c.mode === 'spawn')?.command).toBe(
			'/usr/local/bin/workerd'
		);

		const hardened = runtimeFor('hardened');
		await hardened.runtime.startTenant('acme');
		expect(hardened.h.runner.calls.find((c) => c.mode === 'spawn')?.command).toBe(
			'systemd-run'
		);
	});

	it('creates the namespace and installs the profile only in hardened', async () => {
		const solo = runtimeFor('solo');
		await solo.runtime.startTenant('acme');
		expect(solo.h.runner.calls.map((c) => c.command)).not.toContain('ip');

		const hardened = runtimeFor('hardened');
		await hardened.runtime.startTenant('acme');
		const commands = hardened.h.runner.calls.map((c) => c.command);
		expect(commands).toContain('ip');
		expect(commands).toContain('apparmor_parser');
	});

	it('refuses a tenant that is not configured', async () => {
		const { runtime } = runtimeFor('solo');
		await expect(runtime.startTenant('ghost')).rejects.toThrow(/no tenant called/);
	});

	it('refuses to start anything with no workerd binary resolved', async () => {
		const h = harness({ tenants: [{ name: 'acme', sites: [] }] });
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await expect(runtime.startTenant('acme')).rejects.toThrow(/no workerd binary/);
	});
});

/**
 * The supervisor took a `configPath` from the first commit and nothing ever produced the file, so
 * `up` spawned workerd against a path that did not exist. These read the file off the seam.
 */
describe('Runtime.startTenant writes the config workerd is pointed at', () => {
	/**
	 * The bundle goes where the SITE says it is.
	 *
	 * This once wrote it to `${state}/tenants/<name>/bundle`, which nothing populates, and the
	 * runtime read from there too, so both halves agreed on a directory that is empty on a real
	 * box. Every `bastion up` spawned a child that died on ENOENT while the parent reported a pid.
	 */
	function withSite(site: SiteConfig) {
		const h = harness({
			state: '/var/lib/bastion',
			tenants: [{ name: 'acme', sites: [site] }]
		});
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		return {
			h,
			runtime: new Runtime(h.ctx, {
				config: h.config,
				host: h.host,
				upstream: h.upstream,
				binary: '/usr/local/bin/workerd',
				adapters: memoryAdapters,
				platform: 'linux'
			})
		};
	}

	const CAPNP = '/var/lib/bastion/tenants/acme/config.capnp';

	it('writes it before the process is spawned', async () => {
		const { h, runtime } = withSite({ host: 'api.example.edu', bundle: BUNDLE });
		await runtime.startTenant('acme');
		expect(h.files.exists(CAPNP)).toBe(true);
		expect(h.files.readText(CAPNP)).toContain('sockets = [');
	});

	it('generates an arbitrary worker with no object when the site says so', async () => {
		const { h, runtime } = withSite({
			host: 'api.example.edu',
			bundle: BUNDLE,
			worker: {
				durableObjectClass: null,
				durableObject: undefined,
				assets: undefined,
				kv: []
			}
		});
		await runtime.startTenant('acme');
		const config = h.files.readText(CAPNP);
		expect(config).not.toContain('durableObjectNamespaces');
		expect(config).toContain('cacheApiOutbound');
	});

	it('keeps the drupflare shape for a site that declares no worker block', async () => {
		const { h, runtime } = withSite({
			host: 'www.example.edu',
			bundle: BUNDLE,
			probe: 'drupflare'
		});
		await runtime.startTenant('acme');
		const config = h.files.readText(CAPNP);
		expect(config).toContain('className = "SitePhpDurableObject"');
		expect(config).toContain('kvNamespace');
	});

	it('takes the entrypoint from the bundle rather than from a fixed name', async () => {
		const { h, runtime } = withSite({ host: 'api.example.edu', bundle: BUNDLE });
		h.files.writeText(`${BUNDLE}/lib.wasm`, 'x');
		await runtime.startTenant('acme');
		const config = h.files.readText(CAPNP);
		expect(config.indexOf('index.js')).toBeLessThan(config.indexOf('lib.wasm'));
	});

	it('refuses a bundle with no entrypoint instead of writing an unstartable config', async () => {
		const { h, runtime } = withSite({ host: 'api.example.edu', bundle: BUNDLE });
		h.files.remove(`${BUNDLE}/index.js`);
		await expect(runtime.startTenant('acme')).rejects.toThrow(/no modules/);
	});

	describe('a bundle that is an archive', () => {
		const ARCHIVE = '/srv/site.tar.gz';
		const EXTRACTED = '/var/lib/bastion/tenants/acme/bundle';

		function archived(tar: (write: (name: string) => void) => Promise<number>) {
			const calls: string[][] = [];
			const { h, runtime } = withSite({ host: 'api.example.edu', bundle: ARCHIVE });
			h.files.writeText(ARCHIVE, 'archive');
			h.ctx.runner = {
				...h.runner,
				run: async (command, args) => {
					calls.push([command, ...args]);
					if (args[0] === '-tzf') {
						return { code: 0, stdout: 'assets/\nassets/a.css\nsite.js\n', stderr: '' };
					}
					return {
						code: await tar((name) => h.files.writeText(`${EXTRACTED}/${name}`, 'x')),
						stdout: '',
						stderr: 'not in gzip format'
					};
				}
			};
			return { h, runtime, calls };
		}

		it('waits for the unpack before it reads the tree', async () => {
			const { h, runtime } = archived(async (write) => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				write('site.js');
				return 0;
			});
			await runtime.startTenant('acme');
			expect(h.files.readText(CAPNP)).toContain('site.js');
		});

		it('extracts the root files and leaves the asset tree in the archive', async () => {
			const { h, runtime, calls } = archived(async (write) => {
				write('site.js');
				return 0;
			});
			await runtime.startTenant('acme');
			const extract = calls.find((call) => call[1] === '-xzf');
			expect(extract?.slice(-2)).toEqual(['--', 'site.js']);
			expect(extract).not.toContain('assets/a.css');
			expect(h.files.exists(`${EXTRACTED}/assets`)).toBe(false);
		});

		it('clears a tree an earlier start extracted, assets included', async () => {
			const { h, runtime } = archived(async (write) => {
				write('site.js');
				return 0;
			});
			h.files.writeText(`${EXTRACTED}/assets/old.css`, 'old');
			h.files.writeText(`${EXTRACTED}/gone.wasm`, 'old');
			await runtime.startTenant('acme');
			expect(h.files.exists(`${EXTRACTED}/assets/old.css`)).toBe(false);
			expect(h.files.exists(`${EXTRACTED}/gone.wasm`)).toBe(false);
		});

		it('refuses to start on a failed unpack rather than reading what it left', async () => {
			const { h, runtime } = archived(async (write) => {
				write('site.js');
				return 2;
			});
			await expect(runtime.startTenant('acme')).rejects.toMatchObject({
				code: 'bundle_invalid'
			});
			expect(h.files.exists(CAPNP)).toBe(false);
		});
	});

	it('loads the text module wrangler writes for composer.lock', async () => {
		const { h, runtime } = withSite({ host: 'api.example.edu', bundle: BUNDLE });
		h.files.writeText(`${BUNDLE}/abc-composer.lock`, '{}');
		await runtime.startTenant('acme');
		expect(h.files.readText(CAPNP)).toContain('abc-composer.lock');
	});
});

describe('Runtime.serve', () => {
	function serving() {
		const h = harness({
			tenants: [
				{
					name: 'acme',
					sites: [{ host: 'www.example.edu', bundle: BUNDLE, probe: 'drupflare' }]
				}
			]
		});
		const seen: Request[] = [];
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: async (_route, request) => {
				seen.push(request);
				return new Response('rendered');
			},
			platform: 'linux'
		});
		return { h, runtime, seen };
	}

	it('routes a request through the front door to the tenant', async () => {
		const { runtime, seen } = serving();
		const response = await runtime.serve(
			new Request('https://www.example.edu/node/1', { headers: { host: 'www.example.edu' } }),
			'203.0.113.7'
		);
		expect(response.status).toBe(200);
		expect(seen[0]?.headers.get('cf-connecting-ip')).toBe('203.0.113.7');
	});

	it('routes a site added to a running box once it reloads', async () => {
		const h = harness({ tenants: [{ name: 'acme', sites: [] }] });
		writeConfig(h.ctx, '/etc/bastion.yml', h.config);
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			configPath: '/etc/bastion.yml',
			host: h.host,
			upstream: h.upstream,
			binary: '/usr/local/bin/workerd',
			adapters: memoryAdapters,
			platform: 'linux'
		});
		const visit = () =>
			runtime.serve(
				new Request('https://new.example.edu/', { headers: { host: 'new.example.edu' } }),
				'203.0.113.7'
			);
		expect((await visit()).status).toBe(404);

		writeConfig(h.ctx, '/etc/bastion.yml', {
			...h.config,
			tenants: [{ name: 'acme', sites: [{ host: 'new.example.edu', bundle: BUNDLE }] }]
		});
		await runtime.reload();
		expect((await visit()).status).toBe(200);
	});

	it('404s an unknown host without reaching a tenant', async () => {
		const { runtime, seen } = serving();
		const response = await runtime.serve(
			new Request('https://nope.example.edu/', { headers: { host: 'nope.example.edu' } }),
			'203.0.113.7'
		);
		expect(response.status).toBe(404);
		expect(seen).toHaveLength(0);
	});

	it('answers an ACME challenge from the front door rather than a second listener', async () => {
		const { runtime } = serving();
		await runtime.challengeResponder.publish('www.example.edu', 'TOKEN', 'TOKEN.thumb');
		const response = await runtime.serve(
			new Request('http://www.example.edu/.well-known/acme-challenge/TOKEN', {
				headers: { host: 'www.example.edu' }
			}),
			'203.0.113.7'
		);
		expect(await response.text()).toBe('TOKEN.thumb');
	});

	it('404s a challenge token it never published', async () => {
		const { runtime } = serving();
		const response = await runtime.serve(
			new Request('http://www.example.edu/.well-known/acme-challenge/OTHER', {
				headers: { host: 'www.example.edu' }
			}),
			'203.0.113.7'
		);
		expect(response.status).toBe(404);
	});
});

describe('Runtime.bind', () => {
	it('always asks for reusePort, so a rebind is seamless', async () => {
		const h = harness();
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await runtime.bind('https', [{ serverName: 'a', key: 'K', cert: 'C' }]);
		expect(h.host.bound[0]?.reusePort).toBe(true);
	});

	it('drains the old listener when it rebinds, rather than leaving two', async () => {
		const h = harness();
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await runtime.bind('https', []);
		await runtime.bind('https', [{ serverName: 'a', key: 'K', cert: 'C' }]);
		expect(h.host.bound).toHaveLength(2);
		expect(h.host.stopped).toEqual([0]);
	});
});

describe('Runtime.up and down', () => {
	/** a keypair in the store, which is what an https listener needs before it may bind */
	function withCertificate(over: Partial<BastionConfig> = {}) {
		const h = harness({ tenants: [], ...over });
		const dir = `${h.config.state}/certs/www.example.edu`;
		h.files.writeText(`${dir}/key.pem`, 'KEY');
		h.files.writeText(`${dir}/fullchain.pem`, 'CERT');
		h.files.writeText(
			`${dir}/meta.json`,
			JSON.stringify({
				hosts: ['www.example.edu'],
				issuedAt: 0,
				expiresAt: 86_400_000,
				source: 'self-signed'
			})
		);
		return h;
	}

	it('binds the front door and the console, and reports what it bound', async () => {
		const h = withCertificate();
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		const state = await runtime.up();
		expect(state.listeners.map((l) => l.which)).toEqual(['http', 'https', 'management']);
	});

	/**
	 * The console was configured and never bound.
	 *
	 * `status` printed `management 127.0.0.1:8787` from the configuration and nothing was
	 * listening there, so every management route and the whole dashboard were unreachable on a
	 * running box while `serveManagement` passed its own unit tests.
	 */
	it('says plainly that a console with no certificate is plaintext on loopback', async () => {
		const h = withCertificate();
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		const state = await runtime.up();
		expect(state.warnings.join(' ')).toContain('has no certificate');
		expect(state.warnings.join(' ')).toContain('cert self-sign');
	});

	it('refuses a console off this machine with no certificate for it', async () => {
		const h = withCertificate();
		const runtime = new Runtime(h.ctx, {
			config: {
				...h.config,
				listeners: { ...h.config.listeners, management: { address: '0.0.0.0:8787' } }
			},
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await expect(runtime.up()).rejects.toThrow(/cleartext off this machine/);
	});

	/**
	 * An https listener with no keypair used to bind PLAINTEXT and report itself as https.
	 *
	 * A visitor typing the url got cleartext on the port that exists to encrypt it, and the
	 * operator read `https on 0.0.0.0:443` and believed otherwise. Nothing anywhere said so.
	 */
	it('refuses to bind https with no certificate rather than serving plaintext', async () => {
		const h = harness({ tenants: [] });
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await expect(runtime.up()).rejects.toThrow(/no certificate/);
	});

	it('names the command that produces one', async () => {
		const h = harness({ tenants: [] });
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await expect(runtime.up()).rejects.toMatchObject({ next: 'bastion cert issue' });
	});

	/**
	 * The refusal above fires after the tenants have already started, and they used to stay up.
	 *
	 * workerd kept its unix socket, so the parent could not exit, the startup grace read the live
	 * child as a healthy start and reported a pid, and the next `up` met `Address already in use`.
	 */
	function refusedStart() {
		const h = harness({ tenants: [{ name: 'acme', sites: [] }] });
		return {
			h,
			runtime: new Runtime(h.ctx, {
				config: h.config,
				host: h.host,
				upstream: h.upstream,
				binary: '/usr/local/bin/workerd',
				adapters: memoryAdapters,
				platform: 'linux'
			})
		};
	}

	it('takes the tenants back down when a listener refuses', async () => {
		const { runtime } = refusedStart();
		await expect(runtime.up()).rejects.toThrow(/no certificate/);
		expect(runtime.running).toEqual([]);
	});

	it('stops the listener it had already bound before the refusal', async () => {
		const { h, runtime } = refusedStart();
		await expect(runtime.up()).rejects.toThrow(/no certificate/);
		expect(h.host.stopped).toEqual([0]);
	});

	it('still binds http and the console when no https listener is configured', async () => {
		const h = harness({ tenants: [], listeners: { ...defaultConfig().listeners } });
		delete (h.config.listeners as { https?: unknown }).https;
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		const state = await runtime.up();
		expect(state.listeners.map((l) => l.which)).toEqual(['http', 'management']);
	});

	it('stops every listener and every tenant', async () => {
		const h = harness({ tenants: [] });
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		await runtime.bind('https', []);
		await runtime.down();
		expect(h.host.stopped).toHaveLength(1);
		expect(runtime.running).toEqual([]);
	});
});

describe('Runtime.serveManagement', () => {
	it('answers 503 rather than serving unauthenticated when sessions are not configured', async () => {
		const h = harness();
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		const response = await runtime.serveManagement(
			new Request('http://127.0.0.1:8787/api/status')
		);
		expect(response.status).toBe(503);
	});
});

describe('Runtime records what it served', () => {
	function serving() {
		const h = harness({
			tenants: [
				{
					name: 'acme',
					sites: [{ host: 'www.example.edu', bundle: BUNDLE, probe: 'drupflare' }]
				}
			]
		});
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: async () =>
				new Response('rendered', {
					headers: { 'content-length': '8', 'cf-cache-status': 'HIT' }
				}),
			platform: 'linux'
		});
		return { h, runtime };
	}

	it('records a served request rather than discarding the outcome', async () => {
		const { runtime } = serving();
		await runtime.serve(
			new Request('https://www.example.edu/', { headers: { host: 'www.example.edu' } }),
			'203.0.113.7'
		);
		const [summary] = runtime.analytics.summarise({ from: 0, to: Number.MAX_SAFE_INTEGER });
		expect(summary?.site).toBe('www.example.edu');
		expect(summary?.requests).toBe(1);
		expect(summary?.cachedFraction).toBe(1);
	});

	it('records a refusal as a refusal rather than as a site error', async () => {
		const h = harness({
			tenants: [
				{
					name: 'acme',
					sites: [{ host: 'www.example.edu', bundle: BUNDLE, probe: 'drupflare' }]
				}
			]
		});
		// the per-TENANT limit, which is refused after the route is known and so has a site
		h.config.front.rateLimit = { perIp: 1000, perTenant: 1 };
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: async () => new Response('ok'),
			platform: 'linux'
		});
		const request = () =>
			new Request('https://www.example.edu/', { headers: { host: 'www.example.edu' } });
		await runtime.serve(request(), '203.0.113.7');
		await runtime.serve(request(), '203.0.113.7');
		const [summary] = runtime.analytics.summarise({ from: 0, to: Number.MAX_SAFE_INTEGER });
		expect(summary?.refusals).toBe(1);
		expect(summary?.errors).toBe(0);
	});

	it('records nothing against a site for a request that never reached one', async () => {
		const { runtime } = serving();
		await runtime.serve(
			new Request('https://nope.example.edu/', { headers: { host: 'nope.example.edu' } }),
			'203.0.113.7'
		);
		expect(runtime.analytics.size).toBe(0);
	});

	it('counts a routeless refusal rather than losing it, because a flood of them matters', async () => {
		const { runtime } = serving();
		await runtime.serve(
			new Request('https://nope.example.edu/', { headers: { host: 'nope.example.edu' } }),
			'203.0.113.7'
		);
		expect(runtime.unattributed.get('no-route')).toBe(1);
	});

	it('counts a per-IP refusal, which is decided before there is a site to attribute it to', async () => {
		const h = harness({
			tenants: [
				{
					name: 'acme',
					sites: [{ host: 'www.example.edu', bundle: BUNDLE, probe: 'drupflare' }]
				}
			]
		});
		h.config.front.rateLimit = { perIp: 1, perTenant: 1000 };
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: async () => new Response('ok'),
			platform: 'linux'
		});
		const request = () =>
			new Request('https://www.example.edu/', { headers: { host: 'www.example.edu' } });
		await runtime.serve(request(), '203.0.113.7');
		await runtime.serve(request(), '203.0.113.7');
		expect(runtime.unattributed.get('rate-limit-ip')).toBe(1);
	});
});

/**
 * What `up` has to put on disk before workerd will start.
 *
 * Each of these was found by booting a real workerd against a generated configuration, and each
 * was invisible to every hermetic test because the rig that passed happened to satisfy it.
 */
describe('Runtime.startTenant prepares the tenant directory', () => {
	const BUNDLE_DIR = '/srv/bundle';

	function ready(over: Partial<SiteConfig> = {}) {
		const h = harness({
			state: '/var/lib/bastion',
			tenants: [
				{ name: 'acme', sites: [{ host: 'a.example.edu', bundle: BUNDLE_DIR, ...over }] }
			]
		});
		h.files.writeText(`${BUNDLE_DIR}/index.js`, 'export default {}');
		return {
			h,
			runtime: new Runtime(h.ctx, {
				config: h.config,
				host: h.host,
				upstream: h.upstream,
				binary: '/usr/local/bin/workerd',
				adapters: memoryAdapters,
				platform: 'linux'
			})
		};
	}

	const TENANT = '/var/lib/bastion/tenants/acme';

	// `Directory named "bastion_storage" not found` -- workerd refuses a disk service whose
	// directory is absent and creates none of them itself
	it('creates the directories workerd refuses to start without', async () => {
		const { h, runtime } = ready();
		await runtime.startTenant('acme');
		for (const dir of ['storage', 'assets', 'adapters']) {
			expect(h.files.isDirectory(`${TENANT}/${dir}`)).toBe(true);
		}
	});

	/**
	 * A unix socket outlives the process that bound it.
	 *
	 * workerd answers `Address already in use` rather than replacing one, so a kill, an OOM or a
	 * power loss left a file that stopped the tenant ever starting again.
	 */
	it('removes a stale listen socket left by an unclean stop', async () => {
		const { h, runtime } = ready();
		h.files.writeText(`${TENANT}/http.sock`, '');
		await runtime.startTenant('acme');
		expect(h.files.exists(`${TENANT}/http.sock`)).toBe(false);
	});

	it('removes stale adapter sockets too', async () => {
		const { h, runtime } = ready();
		h.files.writeText(`${TENANT}/adapters/kv.sock`, '');
		h.files.writeText(`${TENANT}/adapters/cache.sock`, '');
		await runtime.startTenant('acme');
		expect(h.files.exists(`${TENANT}/adapters/kv.sock`)).toBe(false);
		expect(h.files.exists(`${TENANT}/adapters/cache.sock`)).toBe(false);
	});

	/** every unix address the generated config names under `adapters/`, in bind order */
	function adapterSockets(bound: { unix?: string }[]): string[] {
		return bound
			.map((spec) => spec.unix)
			.filter((path): path is string => path !== undefined && path.includes('/adapters/'));
	}

	/**
	 * The generator wrote the adapter addresses and nothing ever bound them.
	 *
	 * So the capnp declared `external` services at sockets that did not exist, workerd started
	 * anyway because it dials one lazily, and a bundle met a connection error on its first KV read,
	 * D1 query or Cache API lookup. A worker with no bindings served perfectly, which is what let
	 * it through: the tenant came up, answered a request, and the smoke assertion passed.
	 */
	it('binds a socket for every adapter address the generated config names', async () => {
		const { h, runtime } = ready({
			worker: { kv: ['KV'], d1: ['DB'], ai: ['AI'], main: 'index.js' }
		});
		await runtime.startTenant('acme');
		const capnp = h.files.readText(`${TENANT}/config.capnp`);
		const declared = [...capnp.matchAll(/unix:([^"]*\/adapters\/[^"]+)/g)].map((m) => m[1]);
		expect(declared.length).toBeGreaterThan(0);
		expect(adapterSockets(h.host.bound).sort()).toEqual([...new Set(declared)].sort());
	});

	// a tenant that beats its own adapters up answers its first request out of an error path
	it('binds them before the process that dials them is spawned', async () => {
		const { h, runtime } = ready();
		let boundAtSpawn = -1;
		const spawn = h.runner.spawn;
		h.runner.spawn = (command, args, options) => {
			boundAtSpawn = h.host.bound.length;
			return spawn(command, args, options);
		};
		await runtime.startTenant('acme');
		expect(boundAtSpawn).toBeGreaterThan(0);
		expect(boundAtSpawn).toBe(h.host.bound.length);
	});

	/**
	 * The slot is the SOCKET, never the path.
	 *
	 * workerd addresses an `external` service by its address and then sends whatever path the
	 * runtime generates, so a KV read arrives as `GET /<key>` with nothing naming the adapter. One
	 * shared socket made every native designator indistinguishable, and a handler routing on the
	 * first path segment answered a cache lookup out of the KV store.
	 */
	it('answers each socket out of the adapter that socket belongs to', async () => {
		const { h, runtime } = ready({ worker: { kv: ['KV'], main: 'index.js' } });
		await runtime.startTenant('acme');
		const at = adapterSockets(h.host.bound).findIndex((path) => path.endsWith('/kv.sock'));
		expect(at).toBeGreaterThanOrEqual(0);

		const handler =
			h.host.handlers[h.host.bound.findIndex((s) => s.unix?.endsWith('/kv.sock'))];
		await handler?.(new Request('http://unix/greeting', { method: 'PUT', body: 'hi' }), 'unix');
		const read = await handler?.(new Request('http://unix/greeting'), 'unix');
		expect(await read?.text()).toBe('hi');
	});

	/**
	 * Cap'n Proto resolves `embed` against the directory of the capnp holding it.
	 *
	 * An absolute path is refused outright, and a bare name only resolves when the config happens
	 * to sit beside the bundle. The generated config lives under the tenant state and the bundle
	 * lives wherever the operator put it, so the two are the same directory only by accident.
	 */
	it('writes embeds relative to the config rather than to the bundle', async () => {
		const { h, runtime } = ready();
		await runtime.startTenant('acme');
		const config = h.files.readText(`${TENANT}/config.capnp`);
		expect(config).toContain('embed "../../../../../srv/bundle/index.js"');
		expect(config).not.toContain('embed "/srv');
	});

	it('names the socket the front door dials, not a second name for the same file', async () => {
		const { h, runtime } = ready();
		await runtime.startTenant('acme');
		const config = h.files.readText(`${TENANT}/config.capnp`);
		expect(config).toContain(`unix:${TENANT}/http.sock`);
	});

	// a `worker` block naming a d1 or an ai binding validated, generated nothing, and the bundle
	// found the binding missing at runtime
	it('carries every binding slot the site declared, not the first five', async () => {
		const { h, runtime } = ready({
			worker: {
				durableObjectClass: null,
				d1: ['DB'],
				ai: ['AI'],
				vectorize: ['INDEX'],
				analytics: ['AE']
			}
		});
		await runtime.startTenant('acme');
		const config = h.files.readText(`${TENANT}/config.capnp`);
		for (const name of ['DB', 'AI', 'INDEX', 'AE']) {
			expect(config).toContain(`(name = "${name}", wrapped =`);
		}
	});

	it('refuses a site whose bundle is not there rather than generating a config for it', async () => {
		const h = harness({
			state: '/var/lib/bastion',
			tenants: [{ name: 'acme', sites: [{ host: 'a.example.edu', bundle: '/srv/absent' }] }]
		});
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			binary: '/usr/local/bin/workerd',
			adapters: memoryAdapters,
			platform: 'linux'
		});
		await expect(runtime.startTenant('acme')).rejects.toThrow(/has no bundle at/);
	});
});

describe('Runtime.serveManagement', () => {
	const shell = '<!doctype html><script>1</script><div id="__nuxt"></div>';
	const dashboard = bundleFrom({
		'index.html': new TextEncoder().encode(shell),
		'_nuxt/app.js': new TextEncoder().encode('export default 1')
	});

	const runtime = () => {
		const h = harness();
		const built = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		built.attachApi(
			{},
			{ dashboard, sessions: new SessionStore(h.ctx), tokens: new TokenStore(h.ctx) }
		);
		return built;
	};

	const get = (path: string) =>
		runtime().serveManagement(new Request(`https://127.0.0.1:8787${path}`));

	it('serves the app at the root', async () => {
		const response = await get('/');
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('__nuxt');
	});

	it('serves a page route from the same shell, since the router is in the browser', async () => {
		expect(await (await get('/tenants')).text()).toContain('__nuxt');
	});

	it('nonces the shell with the value its own header announces', async () => {
		const response = await get('/');
		const announced = response.headers.get('x-bastion-nonce');
		expect(announced).toBeTruthy();
		expect(await response.text()).toContain(`<script nonce="${announced as string}"`);
	});

	it('carries the security headers rather than serving the console bare', async () => {
		const response = await get('/');
		expect(response.headers.get('content-security-policy')).toContain('nonce-');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
	});

	it('serves a built asset with its own type', async () => {
		const response = await get('/_nuxt/app.js');
		expect(response.headers.get('content-type')).toContain('javascript');
		expect(response.headers.get('cache-control')).toContain('immutable');
	});

	it('leaves /api to the api, which answers json rather than serving the app', async () => {
		const response = await get('/api/status');
		expect(response.headers.get('content-type')).toContain('application/json');
		// no credential on the request, so the api refuses it; the point is that the api saw it
		expect(response.status).toBe(401);
	});

	/** a GET is the app; anything else on a non-api path is not a page request */
	it('does not answer a POST with the app', async () => {
		const response = await runtime().serveManagement(
			new Request('https://127.0.0.1:8787/tenants', { method: 'POST' })
		);
		expect(response.headers.get('content-type')).not.toContain('text/html');
	});

	it('says so plainly when no dashboard was built into this binary', async () => {
		const h = harness();
		const bare = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			platform: 'linux'
		});
		const response = await bare.serveManagement(new Request('https://127.0.0.1:8787/'));
		expect(await response.text()).toContain('carries no dashboard');
	});
});

/**
 * Suspending a tenant has to stop it, and the flag used to stop nothing.
 *
 * `reload` skipped suspended tenants, so one that was running when it was suspended kept its
 * process and kept answering; `up` started it regardless; and the front door never read the flag.
 */
describe('Runtime suspension', () => {
	const STATE = '/var/lib/bastion';

	function suspendable() {
		const h = harness({
			state: STATE,
			listeners: { management: { address: '127.0.0.1:8787' } },
			tenants: [
				{ name: 'acme', sites: [{ host: 'www.example.edu', bundle: BUNDLE }] },
				{ name: 'beta', sites: [{ host: 'docs.example.edu', bundle: BUNDLE }] }
			]
		});
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		const spawn = h.runner.spawn;
		h.runner.spawn = (command, args, options) => ({
			...spawn(command, args, options),
			exited: new Promise<number>(() => {})
		});
		const seen: Request[] = [];
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: async (_route, request) => {
				seen.push(request);
				return new Response('rendered');
			},
			binary: '/usr/local/bin/workerd',
			adapters: memoryAdapters,
			acknowledgeUnsafeMode: true,
			platform: 'linux'
		});
		const tenant = (name: string) =>
			h.config.tenants.find((entry) => entry.name === name) as { suspended?: boolean };
		const spawns = () => h.runner.calls.filter((call) => call.mode === 'spawn').length;
		const visit = (host: string) =>
			runtime.serve(new Request(`https://${host}/`, { headers: { host } }), '203.0.113.7');
		return { h, runtime, tenant, spawns, visit, seen };
	}

	it('does not start a suspended tenant on up', async () => {
		const { runtime, tenant, spawns } = suspendable();
		tenant('beta').suspended = true;
		await runtime.up();
		expect(runtime.running).toEqual(['acme']);
		expect(spawns()).toBe(1);
	});

	it('stops a running tenant on reload once it is suspended, and only that one', async () => {
		const { h, runtime, tenant } = suspendable();
		await runtime.up();
		tenant('beta').suspended = true;

		const outcome = await runtime.reload();
		expect(outcome.stopped).toEqual(['beta']);
		expect(outcome.swapped).toEqual([]);
		expect(runtime.running).toEqual(['acme']);
		// the digest is what `reload` reads as "running", so a stopped tenant must not leave one
		expect(h.files.exists(`${STATE}/tenants/beta/config.sha256`)).toBe(false);
		expect(h.files.exists(`${STATE}/tenants/acme/config.sha256`)).toBe(true);
	});

	it('has nothing left to do the second time, so suspending twice changes nothing', async () => {
		const { runtime, tenant, spawns } = suspendable();
		await runtime.up();
		tenant('beta').suspended = true;
		await runtime.reload();
		const before = spawns();
		const again = await runtime.reload();
		expect(again.stopped).toEqual([]);
		expect(again.swapped).toEqual([]);
		expect(spawns()).toBe(before);
	});

	it('keeps the replacement pid file when the process it replaced exits late', async () => {
		const { h, runtime } = suspendable();
		const exits: ((code: number) => void)[] = [];
		const spawn = h.runner.spawn;
		h.runner.spawn = (command, args, options) => ({
			...spawn(command, args, options),
			exited: new Promise<number>((resolve) => exits.push(resolve))
		});
		await runtime.up();
		await runtime.swapTenant('acme');

		exits[0]!(0);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(h.files.exists(`${STATE}/tenants/acme/workerd.pid`)).toBe(true);
	});

	it('starts the tenant again when it is resumed', async () => {
		const { runtime, tenant, spawns } = suspendable();
		await runtime.up();
		tenant('beta').suspended = true;
		await runtime.reload();
		const before = spawns();

		delete tenant('beta').suspended;
		const outcome = await runtime.reload();
		expect(outcome.swapped).toEqual(['beta']);
		expect(runtime.running.sort()).toEqual(['acme', 'beta']);
		expect(spawns()).toBe(before + 1);
	});

	it('limits an api-driven reload to the tenant it was asked about', async () => {
		const { h, runtime, tenant } = suspendable();
		await runtime.up();
		tenant('beta').suspended = true;
		// acme is out of date too, and must not be swapped by a call about beta
		h.files.writeText(`${STATE}/tenants/acme/config.sha256`, 'stale\n');
		const outcome = await runtime.reload(['beta']);
		expect(outcome.stopped).toEqual(['beta']);
		expect(outcome.swapped).toEqual([]);
	});

	it('writes what it stopped into the outcome the CLI reads', async () => {
		const { h, runtime, tenant } = suspendable();
		await runtime.up();
		tenant('beta').suspended = true;
		h.files.writeText(`${STATE}/reload.request`, '{}');
		await runtime.serveReloadRequest();
		expect(JSON.parse(h.files.readText(`${STATE}/reload.outcome`)).stopped).toEqual(['beta']);
	});

	it('marks a running tenant out of date for a later swap, and ignores one that is not running', async () => {
		const { h, runtime } = suspendable();
		expect(markStale(h.ctx, STATE, 'acme')).toBe(false);
		await runtime.up();
		expect(markStale(h.ctx, STATE, 'acme')).toBe(true);
		expect(await runtime.swapChanged()).toEqual(['acme']);
	});

	describe('at the front door', () => {
		it('answers a suspended tenant with the neutral 503 and never reaches the tenant', async () => {
			const { runtime, tenant, visit, seen } = suspendable();
			expect((await visit('www.example.edu')).status).toBe(200);
			tenant('acme').suspended = true;

			const refused = await visit('www.example.edu');
			expect(refused.status).toBe(503);
			expect(refused.headers.get('cache-control')).toBe('no-store');
			expect(await refused.text()).not.toMatch(/acme|suspend/i);
			expect(seen).toHaveLength(1);
			expect((await visit('docs.example.edu')).status).toBe(200);
			void runtime;
		});

		it('refuses on the flag the reloaded configuration carries, with no restart of the door', async () => {
			const { tenant, visit } = suspendable();
			await visit('www.example.edu');
			tenant('acme').suspended = true;
			expect((await visit('www.example.edu')).status).toBe(503);
			delete tenant('acme').suspended;
			expect((await visit('www.example.edu')).status).toBe(200);
		});

		it('does not record a refused request as a view', async () => {
			const { runtime, tenant, visit } = suspendable();
			tenant('acme').suspended = true;
			await visit('www.example.edu');
			await visit('www.example.edu');
			// usage is built from this window, so a request that never enters it is never billed
			expect(runtime.analytics.size).toBe(0);
			expect(runtime.unattributed.get('suspended')).toBe(2);
		});
	});
});

/**
 * Each tenant's worker gets its own scope of secrets and nothing else.
 *
 * Read off the generated config, which is what workerd is actually pointed at.
 */
describe('Runtime tenant secrets', () => {
	const STATE = '/var/lib/bastion';
	const PASSPHRASE = 'a passphrase for the specs';

	function boxWith(
		secrets: (host: SecretStore) => Promise<void>,
		phrase: string | null = PASSPHRASE
	) {
		const h = harness({
			state: STATE,
			tenants: [
				{ name: 'acme', sites: [{ host: 'www.example.edu', bundle: BUNDLE }] },
				{ name: 'beta', sites: [{ host: 'docs.example.edu', bundle: BUNDLE }] }
			]
		});
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		const store = fileSecrets(h.ctx, `${STATE}/secrets.age`, PASSPHRASE);
		const ready = secrets(store);
		const runtime = () =>
			new Runtime(h.ctx, {
				config: h.config,
				host: h.host,
				upstream: h.upstream,
				binary: '/usr/local/bin/workerd',
				adapters: memoryAdapters,
				platform: 'linux',
				secrets: fileSecrets(h.ctx, `${STATE}/secrets.age`, phrase)
			});
		return { h, ready, runtime };
	}

	const capnp = (h: ReturnType<typeof harness>, tenant: string) =>
		h.files.readText(`${STATE}/tenants/${tenant}/config.capnp`);

	it('puts a tenant s secrets in its own config and no one else s, host included', async () => {
		const { h, ready, runtime } = boxWith(async (store) => {
			await store.set('NODE_KEY', 'host-only-value');
			await store.scope(tenantScope('acme')).set('SMTP_PASSWORD', 'acme-only-value');
			await store.scope(tenantScope('beta')).set('API_TOKEN', 'beta-only-value');
		});
		await ready;
		const box = runtime();
		await box.startTenant('acme');
		await box.startTenant('beta');

		const acme = capnp(h, 'acme');
		expect(acme).toContain('(name = "SMTP_PASSWORD", text = "acme-only-value")');
		for (const foreign of ['host-only-value', 'beta-only-value', 'API_TOKEN', 'NODE_KEY']) {
			expect(acme, foreign).not.toContain(foreign);
		}

		const beta = capnp(h, 'beta');
		expect(beta).toContain('(name = "API_TOKEN", text = "beta-only-value")');
		for (const foreign of ['host-only-value', 'acme-only-value', 'SMTP_PASSWORD', 'NODE_KEY']) {
			expect(beta, foreign).not.toContain(foreign);
		}
	});

	it('writes the config readable by the owner alone, since it now holds secrets', async () => {
		const { h, ready, runtime } = boxWith(async (store) => {
			await store.scope(tenantScope('acme')).set('SMTP_PASSWORD', 'acme-only-value');
		});
		await ready;
		await runtime().startTenant('acme');
		expect(h.files.mode(`${STATE}/tenants/acme/config.capnp`)).toBe(0o600);
	});

	it('starts a tenant with none when the driver cannot hold scopes', async () => {
		const h = harness({
			state: STATE,
			tenants: [{ name: 'acme', sites: [{ host: 'www.example.edu', bundle: BUNDLE }] }]
		});
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		const box = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: h.upstream,
			binary: '/usr/local/bin/workerd',
			adapters: memoryAdapters,
			platform: 'linux',
			secrets: envSecrets({ ...h.ctx, env: { BASTION_SECRET_NODE_KEY: 'host-only-value' } })
		});
		await box.startTenant('acme');
		expect(capnp(h, 'acme')).not.toContain('host-only-value');
	});

	it('warns and starts without them while the store is sealed', async () => {
		const { h, ready, runtime } = boxWith(async (store) => {
			await store.scope(tenantScope('acme')).set('SMTP_PASSWORD', 'acme-only-value');
		}, null);
		await ready;
		await runtime().startTenant('acme');
		expect(capnp(h, 'acme')).not.toContain('acme-only-value');
		expect(h.io.errText()).toContain('sealed');
	});

	it('refuses to start a tenant whose secrets will not decrypt, rather than starting it bare', async () => {
		const { ready, runtime } = boxWith(async (store) => {
			await store.scope(tenantScope('acme')).set('SMTP_PASSWORD', 'acme-only-value');
		}, 'the wrong passphrase');
		await ready;
		await expect(runtime().startTenant('acme')).rejects.toThrow(/did not decrypt/);
	});

	it('refuses a secret named like a binding the site already has', async () => {
		const { h, ready, runtime } = boxWith(async (store) => {
			await store.scope(tenantScope('acme')).set('MODE', 'from-secret');
		});
		await ready;
		(h.config.tenants[0] as { sites: SiteConfig[] }).sites[0]!.bindings = { MODE: 'from-var' };
		await expect(runtime().startTenant('acme')).rejects.toThrow(/same name as a binding/);
	});
});

describe('Runtime with several sites, limits and schedules', () => {
	const STATE = '/var/lib/bastion/tenants/acme';

	function box(tenants: BastionConfig['tenants']) {
		const h = harness({
			state: '/var/lib/bastion',
			tenants,
			// the https default would need a certificate this box does not have
			listeners: {
				http: { address: '127.0.0.1:8080' },
				management: { address: '127.0.0.1:8787' }
			}
		});
		h.files.writeText(`${BUNDLE}/index.js`, 'export default {}');
		const spawn = h.runner.spawn;
		h.runner.spawn = (command, args, options) => ({
			...spawn(command, args, options),
			exited: new Promise<number>(() => {})
		});
		let now = 0;
		h.ctx.now = () => now;
		const sent: Request[] = [];
		const runtime = new Runtime(h.ctx, {
			config: h.config,
			host: h.host,
			upstream: async (_route, request) => {
				sent.push(request);
				return new Response('ok');
			},
			binary: '/usr/local/bin/workerd',
			adapters: memoryAdapters,
			platform: 'linux',
			acknowledgeUnsafeMode: true
		});
		return {
			h,
			runtime,
			sent,
			at: (ms: number) => {
				now = ms;
			}
		};
	}

	const site = (host: string, over: Partial<SiteConfig> = {}): SiteConfig => ({
		host,
		bundle: BUNDLE,
		...over
	});

	it('runs every site of a tenant in one process, each with its own socket and state', async () => {
		const { h, runtime } = box([
			{ name: 'acme', sites: [site('a.example.edu'), site('b.example.edu')] }
		]);
		await runtime.startTenant('acme');

		const capnp = h.files.readText(`${STATE}/config.capnp`);
		expect(capnp).toContain(`unix:${STATE}/http.sock`);
		expect(capnp).toContain(`unix:${STATE}/${siteSocket('b.example.edu')}`);
		expect(capnp).toContain(`unix:${STATE}/a1/cache.sock`);
		expect(capnp).toContain('acme:a.example.edu');
		expect(capnp).toContain('acme:b.example.edu');
		expect(h.files.exists(`${STATE}/sites/b.example.edu/assets`)).toBe(true);
		expect(h.runner.calls.filter((call) => call.mode === 'spawn')).toHaveLength(1);
	});

	it('keeps the first site where its data is when the order changes', async () => {
		const { h, runtime } = box([
			{ name: 'acme', sites: [site('a.example.edu'), site('b.example.edu')] }
		]);
		await runtime.startTenant('acme');
		h.config.tenants[0]!.sites.reverse();
		await runtime.swapTenant('acme');

		expect(h.files.readText(`${STATE}/root-site`)).toBe('a.example.edu\n');
		expect(h.files.exists(`${STATE}/sites/a.example.edu`)).toBe(false);
	});

	it('runs a tenant with no limits outside a cgroup, and refuses one that has them', async () => {
		const unbounded = box([{ name: 'acme', sites: [site('a.example.edu')] }]);
		const bounded = box([
			{ name: 'acme', sites: [site('a.example.edu')], limits: { memory: 4096 } }
		]);
		for (const { h } of [unbounded, bounded]) {
			const write = h.files.writeText;
			h.files.writeText = (path, text) => {
				if (path.startsWith('/sys/fs/cgroup')) throw new Error('EROFS');
				write(path, text);
			};
		}

		await unbounded.runtime.startTenant('acme');
		expect(unbounded.h.io.errText()).toContain('outside a cgroup: EROFS');
		await expect(bounded.runtime.startTenant('acme')).rejects.toThrow(
			/cgroup cannot be written/
		);
	});

	it('comes up with the tenants that can start and names the one that cannot', async () => {
		const { runtime } = box([
			{ name: 'broken', sites: [site('b.example.edu', { bundle: '/srv/nothing' })] },
			{ name: 'acme', sites: [site('a.example.edu')] }
		]);
		const state = await runtime.up();

		expect(state.tenants).toEqual(['acme']);
		expect(state.warnings.join('\n')).toContain('tenant broken did not start');
	});

	it('calls scheduled once in each minute a cron is due', async () => {
		const { runtime, sent, at } = box([
			{
				name: 'acme',
				sites: [site('a.example.edu', { worker: { crons: ['*/5 * * * *'] } })]
			}
		]);
		await runtime.startTenant('acme');

		// the minute it started in does not fire
		await runtime.fireCrons();
		for (const ms of [60_000, 300_000, 301_000, 360_000]) {
			at(ms);
			await runtime.fireCrons();
		}

		expect(sent).toHaveLength(1);
		expect(new URL(sent[0]!.url).pathname).toBe('/cdn-cgi/handler/scheduled');
		expect(sent[0]!.headers.get('x-bastion-cron')).toMatch(/^[0-9a-f]{48}$/);
	});
});
