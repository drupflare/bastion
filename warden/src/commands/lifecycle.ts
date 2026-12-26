import type { Context } from '@drupflare/bastion';
import {
	ACKNOWLEDGE_FLAG,
	assertModeSafe,
	BastionError,
	bunListenerHost,
	clusterHeartbeat,
	defaultConfig,
	HEARTBEAT_MS,
	http3Warning,
	modeAvailable,
	preflight,
	resolveBinary,
	Runtime,
	SessionStore,
	socketPaths,
	TokenStore,
	unixUpstream,
	writeConfig
} from '@drupflare/bastion';
import { apiHandlers } from '../api/handlers';
import { liveHandlers } from '../api/live';
import { dashboardAssets } from '../dashboard';
import { MANUAL, manualTopics, renderTopic } from '../manual';
import { startFleetLink } from '../pair';
import { COMMANDS, GLOBAL_OPTIONS, type CommandSpec } from '../registry';
import { emit, load, type Globals } from '../state';

/**
 * How long `up` waits for the child to say its tenants and listeners are up.
 *
 * It used to believe a child still alive after 1.5s, so a start that died on the second tenant was
 * reported as running.
 */
const STARTUP_TIMEOUT_MS = 120_000;
const STARTUP_POLL_MS = 50;

/** written by `serve` once it is serving, naming its pid and what did not start */
const READY_FILE = 'bastion.ready';

/**
 * How much of the log a failed start puts back on the terminal.
 *
 * Enough for a refusal and its `next:` line, short enough that a crash loop does not bury the
 * command that produced it. The whole file is still there and `up` names it.
 */
const STARTUP_LOG_LINES = 12;

/**
 * How often the box checks itself.
 *
 * Every condition a tripwire covers moves on the scale of minutes or slower: a disk filling, a
 * certificate approaching its ladder, a tenant crash-looping into the breaker. Sweeping per request
 * would cost something on the hot path and answer no faster.
 *
 * A second rather than a minute because the same tick also picks up a reload request, and an
 * operator who typed `bastion reload` is waiting at a terminal. The sweep itself is a handful of
 * comparisons over a snapshot, so the cost of the shorter period is nothing.
 */
const SWEEP_INTERVAL_MS = 1000;

export function runInit(ctx: Context, globals: Globals & { force?: boolean }): void {
	const path = globals.config ?? `${ctx.cwd}/bastion.yml`;
	if (ctx.files.exists(path) && globals.force !== true) {
		throw new BastionError('usage', `${path} already exists; pass --force to overwrite it`);
	}
	const config = defaultConfig();
	writeConfig(ctx, path, config);

	// the default state directory needs privileges an `init` may not have. Writing the file and
	// naming what is left to do beats refusing, because the operator now has something to edit
	let state: string | null = null;
	try {
		ctx.files.mkdirp(config.state);
		state = config.state;
	} catch {
		ctx.io.err(
			`could not create ${config.state}. Either run this as a user that can, or set ` +
				'`state:` in the file just written to a directory you own'
		);
	}
	emit(ctx, globals, { wrote: path, state }, () =>
		[
			`wrote ${path}`,
			state === null ? 'the state directory was NOT created' : `state directory ${state}`,
			'',
			'next: bastion doctor'
		].join('\n')
	);
}

/**
 * Whether the operator accepted that this mode puts no security boundary between tenants.
 *
 * Its own flag rather than `--yes`. The refusal already told the operator to pass
 * `--i-understand-this-is-not-multi-tenant-safe`, and that flag was registered on no command, so
 * following the instruction answered `unknown option` and the escape hatch the message promised did
 * not exist. `--yes` is typed reflexively in a provisioning script; accepting a security boundary
 * should not ride on it.
 */
function acknowledged(globals: Globals): boolean {
	const key = ACKNOWLEDGE_FLAG.replace(/^--/, '').replace(/-(\w)/g, (_all, c: string) =>
		c.toUpperCase()
	);
	return (globals as unknown as Record<string, unknown>)[key] === true;
}

/**
 * The checks `up` and `serve` run before anything binds.
 *
 * The mode refusal is here rather than deeper because it must happen before a single tenant starts:
 * a box that came up and then refused would already have served requests under the weaker boundary.
 */
export function preflightForStart(
	ctx: Context,
	globals: Globals & { mode?: string }
): {
	mode: string;
	warnings: string[];
} {
	const loaded = load(ctx, globals);
	const mode = (globals.mode ?? loaded.config.mode) as typeof loaded.config.mode;
	const report = preflight(ctx);
	const availability = modeAvailable(report, mode);
	if (!availability.ok) {
		throw new BastionError('preflight-unsupported', availability.message, {
			next: 'bastion doctor'
		});
	}
	const safety = assertModeSafe(mode, loaded.config.tenants.length, acknowledged(globals));
	const warnings: string[] = [];
	if (safety.warned) warnings.push(safety.warning);
	const h3 = http3Warning(loaded.config);
	if (h3 !== null) warnings.push(h3);
	return { mode, warnings };
}

/**
 * Builds the runtime `serve` and `up` both drive.
 *
 * The listener host is resolved at call time rather than imported, so the gate lane typechecks and
 * runs under node with this never called; every spec drives `Runtime` with a recording host.
 */
export function buildRuntime(ctx: Context, globals: Globals & { mode?: string }): Runtime {
	const loaded = load(ctx, globals);
	const config =
		globals.mode === undefined
			? loaded.config
			: { ...loaded.config, mode: globals.mode as typeof loaded.config.mode };
	// a missing binary is not fatal here: the front door still serves and `doctor` says what is
	// absent, which is more useful than refusing to start at all. `isolated` does not look for one
	// at all, because the runtime rides in the guest image and a host that carries workerd anyway
	// is holding the binary the VM boundary exists to contain
	let binary: string | null = null;
	if (config.mode !== 'isolated') {
		try {
			binary = resolveBinary(ctx, {
				state: loaded.state,
				// the published digest when the operator configured one; without it the check
				// falls back to what this box recorded when the binary was staged
				pin: {
					version: config.runtime.workerd.version,
					...(config.runtime.workerd.digest === undefined
						? {}
						: { digest: config.runtime.workerd.digest })
				},
				floor: config.runtime.floors.workerd,
				verify: config.runtime.workerd.verify
			}).path;
		} catch (e) {
			ctx.io.err(e instanceof Error ? e.message : String(e));
		}
	}
	const runtime = new Runtime(ctx, {
		config,
		host: bunListenerHost(),
		upstream: unixUpstream(ctx, socketPaths(loaded.state, ctx.files)),
		acknowledgeUnsafeMode: acknowledged(globals),
		// so a reload can read the file again rather than comparing the startup config with itself
		...(loaded.path === null ? {} : { configPath: loaded.path }),
		...(binary === null ? {} : { binary }),
		// only `isolated` boots guests, and it refuses by name when this is absent
		...(config.runtime.guest === undefined ? {} : { guestImage: config.runtime.guest })
	});
	// without these the management listener answers 503 to everything and the dashboard renders
	// against nothing; the handlers run the same commands the CLI does, under the same config
	const commands = apiHandlers({
		...globals,
		...(loaded.path === null ? {} : { config: loaded.path })
	});
	runtime.attachApi(
		// live handlers over command-backed ones: the analytics window is held by THIS process and
		// a second process asking the same question has nothing to read
		{ ...commands, ...liveHandlers(runtime, commands) },
		{
			sessions: new SessionStore(ctx, loaded.state),
			tokens: new TokenStore(ctx, loaded.state),
			dashboard: dashboardAssets()
		}
	);
	return runtime;
}

export async function runServe(ctx: Context, globals: Globals & { mode?: string }): Promise<void> {
	const loaded = load(ctx, globals);
	const { warnings } = preflightForStart(ctx, globals);
	for (const warning of warnings) ctx.io.err(warning);

	const runtime = buildRuntime(ctx, globals);
	const state = await runtime.up();
	ctx.files.writeText(
		`${loaded.state}/${READY_FILE}`,
		JSON.stringify({ pid: process.pid, warnings: state.warnings })
	);
	emit(ctx, globals, state, () =>
		[
			`mode ${state.mode}`,
			`${state.tenants.length} tenants running`,
			// the management listener is in `state.listeners` now that `up` actually binds it, so
			// printing it again from the configuration said it twice
			...state.listeners.map((listener) => `${listener.which} on ${listener.address}`)
		].join('\n')
	);

	// the sweep is what turns a tripwire from a table entry into a finding on disk. On a timer
	// rather than on every request: the conditions are a disk filling, a certificate approaching
	// and a tenant crash-looping, none of which move per request
	runtime.health();
	// the link dials only once `pair` has written a record, so a box that never paired is untouched
	const link = startFleetLink(ctx, globals, runtime);
	const sweeping = setInterval(() => {
		link.sync().catch((error: unknown) => {
			ctx.io.err(`pairing: ${error instanceof Error ? error.message : String(error)}`);
		});
		try {
			runtime.health();
			// the same timer picks up a reload the CLI asked for: a poll cannot miss the way an
			// inotify watch on a network filesystem can, and a missed one is a swap that silently
			// never happens
			void runtime.serveReloadRequest();
			// and reads the live nftables table, which is the only way `egress.policy_drift` ever
			// gets an input; the reading lands in the next sweep rather than this one
			void runtime.refreshEgress();
			// a certificate issued or renewed since start is bound without a restart
			runtime.rebindCertificates().catch((error: unknown) => {
				ctx.io.err(
					`certificates: ${error instanceof Error ? error.message : String(error)}`
				);
			});
			runtime.fireCrons().catch((error: unknown) => {
				ctx.io.err(`cron: ${error instanceof Error ? error.message : String(error)}`);
			});
		} catch (error) {
			// a probe that throws must not take the box down with it; it is diagnostics
			ctx.io.err(
				`health sweep failed: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}, SWEEP_INTERVAL_MS);
	sweeping.unref?.();

	// a child tells the control node it is alive and learns its placement back. Failing is not
	// fatal: the node keeps serving what it already holds and `cluster status` reports the staleness
	const child = loaded.config.cluster?.role === 'child';
	const beating = child
		? setInterval(() => {
				void clusterHeartbeat(ctx, loaded.state).then((answer) => {
					if (!answer.reached && answer.reason !== '') {
						ctx.io.err(`heartbeat: ${answer.reason}`);
					}
				});
			}, HEARTBEAT_MS)
		: null;
	beating?.unref?.();

	// serve runs in the foreground; a unit file is what restarts it
	await new Promise<void>((resolve) => {
		const stop = (): void => {
			clearInterval(sweeping);
			link.stop();
			void runtime.down().then(resolve);
		};
		process.once('SIGTERM', stop);
		process.once('SIGINT', stop);
	});
}

export function runManual(
	ctx: Context,
	globals: Globals & { list?: boolean },
	topic?: string
): void {
	if (globals.list === true || topic === undefined) {
		emit(ctx, globals, { topics: manualTopics() }, () =>
			manualTopics()
				.map((entry) => `${entry.id.padEnd(16)}  ${entry.title}`)
				.join('\n')
		);
		return;
	}
	const rendered = renderTopic(topic);
	if (rendered === null) {
		throw new BastionError('usage', `there is no manual topic called ${topic}`, {
			next: 'bastion manual --list'
		});
	}
	ctx.io.out(rendered);
}

export function runCompletion(ctx: Context, _globals: Globals, shell: string): void {
	const names = COMMANDS.map((command) => command.name);
	const roots = [...new Set(names.map((name) => name.split(' ')[0] as string))];
	if (shell === 'bash') {
		ctx.io.out(
			[
				'_bastion_completion() {',
				`  local words="${roots.join(' ')}"`,
				'  COMPREPLY=( $(compgen -W "$words" -- "${COMP_WORDS[COMP_CWORD]}") )',
				'}',
				'complete -F _bastion_completion bastion warden'
			].join('\n')
		);
		return;
	}
	if (shell === 'zsh') {
		ctx.io.out(
			['#compdef bastion warden', `_arguments '1:command:(${roots.join(' ')})'`].join('\n')
		);
		return;
	}
	if (shell === 'fish') {
		ctx.io.out(
			roots
				.map((root) => `complete -c bastion -n "__fish_use_subcommand" -a ${root}`)
				.join('\n')
		);
		return;
	}
	throw new BastionError('usage', `no completion script for ${shell}; try bash, zsh or fish`);
}

/**
 * The reference `docs:cli` writes and CI compares against.
 *
 * Takes the list of commands that actually have an implementation rather than reading the whole
 * table, so the reference never documents something that answers an error.
 */
export function commandReference(specs: CommandSpec[]): string {
	const lines: string[] = [
		'# Commands',
		'',
		'Generated from the command definitions by `bun run docs:cli`. CI fails when it drifts, so',
		'this file cannot disagree with the program.',
		'',
		'## Global Flags',
		'',
		'| flag | meaning |',
		'| --- | --- |',
		...GLOBAL_OPTIONS.map((option) => `| \`${option.flags}\` | ${option.description} |`),
		'',
		'## Exit Codes',
		'',
		'| code | meaning |',
		'| --- | --- |',
		'| 0 | it worked |',
		'| 1 | it could not run |',
		'| 2 | the input or the configuration is wrong |',
		'| 3 | it ran and found something |',
		''
	];

	const groups = [...new Set(specs.map((command) => command.group))];
	for (const group of groups) {
		lines.push(`## ${group.charAt(0).toUpperCase()}${group.slice(1)}`, '');
		for (const command of specs.filter((command) => command.group === group)) {
			const args = (command.args ?? [])
				.map((arg) => (arg.required ? `<${arg.name}>` : `[${arg.name}]`))
				.join(' ');
			lines.push(`### \`bastion ${command.name}${args === '' ? '' : ` ${args}`}\``, '');
			lines.push(command.description, '');
			if ((command.args ?? []).length > 0) {
				lines.push('| argument | required | meaning |', '| --- | --- | --- |');
				for (const arg of command.args ?? []) {
					lines.push(
						`| \`${arg.name}\` | ${arg.required ? 'yes' : 'no'} | ${arg.description} |`
					);
				}
				lines.push('');
			}
			if ((command.options ?? []).length > 0) {
				lines.push('| flag | meaning |', '| --- | --- |');
				for (const option of command.options ?? []) {
					lines.push(`| \`${option.flags}\` | ${option.description} |`);
				}
				lines.push('');
			}
			lines.push(`Documented in \`bastion manual ${command.manual}\`.`, '');
		}
	}
	return `${lines.join('\n').trimEnd()}\n`;
}

export { MANUAL };

function pidFile(state: string): string {
	return `${state}/bastion.pid`;
}

/**
 * Starts `serve` in the background and records its pid.
 *
 * A pidfile rather than a socket handshake, because the thing `down` has to reach may be wedged,
 * and a wedged process still has a pid. The file is removed by `down` rather than by the process,
 * so a crash leaves it behind and `up` can tell a stale one from a live one.
 */
export async function runUp(
	ctx: Context,
	globals: Globals & { mode?: string; dashboard?: boolean }
): Promise<number> {
	const loaded = load(ctx, globals);
	const path = pidFile(loaded.state);
	if (ctx.files.exists(path)) {
		const existing = Number(ctx.files.readText(path).trim());
		if (ctx.runner.signal(existing, 0) !== 'gone') {
			ctx.io.err(`bastion is already running as pid ${existing}`);
			return 2;
		}
		ctx.io.err(`removing a stale pidfile for ${existing}`);
		ctx.files.remove(path);
	}

	// the preflight runs HERE rather than in the child, so a refusal reaches the operator's
	// terminal instead of a log file they have not opened yet
	const { warnings } = preflightForStart(ctx, globals);
	for (const warning of warnings) ctx.io.err(warning);

	// everything the child needs to reach the same decision this process just did. The
	// acknowledgement was accepted here and not passed on, so `up` printed the warning and then
	// spawned a `serve` nobody had told, which refused and took the box down with it
	const argv = ['serve'];
	if (globals.mode !== undefined) argv.push('--mode', globals.mode);
	if (globals.config !== undefined) argv.push('--config', globals.config);
	if (acknowledged(globals)) argv.push(ACKNOWLEDGE_FLAG);

	// detached, with its output in a file; inheriting hands the child this process's stdout, so
	// nothing reading it gets EOF while a process meant to outlive `up` holds the other end
	const log = `${loaded.state}/logs/serve.log`;
	const ready = `${loaded.state}/${READY_FILE}`;
	ctx.files.remove(ready);
	const started = ctx.runner.spawn(process.execPath, argv, { logFile: log });
	if (started.pid !== null) ctx.files.writeText(path, String(started.pid));

	// without this, a child that dies on its configuration still leaves `up` reporting a pid and
	// exiting 0, and whatever it printed goes to a terminal nobody is reading
	let died: number | null = null;
	void started.exited.then((code) => (died = code));
	interface Ready {
		pid?: number;
		warnings?: string[];
	}
	let answer: Ready | null = null;
	for (let waited = 0; waited < STARTUP_TIMEOUT_MS; waited += STARTUP_POLL_MS) {
		if (ctx.files.exists(ready)) {
			const said: Ready = JSON.parse(ctx.files.readText(ready) || '{}');
			if (said.pid === started.pid) answer = said;
		}
		if (answer !== null || died !== null) break;
		await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_MS));
	}
	if (answer === null && died === null) {
		ctx.io.err(
			`bastion is still starting after ${STARTUP_TIMEOUT_MS / 1000}s as pid ${started.pid}; ` +
				`watch ${log}`
		);
		return 3;
	}
	if (answer === null) {
		ctx.files.remove(path);
		// the refusal is in the log rather than on this terminal, and the child is dead so the
		// file is complete; read it back to where an operator is already looking
		const said = ctx.files.exists(log)
			? ctx.files.readText(log).trimEnd().split('\n').slice(-STARTUP_LOG_LINES)
			: [];
		for (const line of said) ctx.io.err(line);
		throw new BastionError(
			'workerd-boot',
			`bastion exited ${died} during startup; the rest is in ${log}`,
			{ next: 'bastion logs' }
		);
	}

	// what only the child could find out, such as a tenant that did not start
	for (const warning of answer.warnings ?? []) {
		if (warnings.includes(warning)) continue;
		warnings.push(warning);
		ctx.io.err(warning);
	}
	emit(ctx, globals, { pid: started.pid, state: loaded.state, log, warnings }, () =>
		[
			`bastion is running as pid ${started.pid ?? '(unknown)'}`,
			globals.dashboard === false
				? 'the dashboard was not started'
				: `dashboard on ${loaded.config.listeners.management.address}`,
			`logging to ${log}`
		].join('\n')
	);
	return 0;
}

export async function runDown(ctx: Context, globals: Globals): Promise<number> {
	const loaded = load(ctx, globals);
	const path = pidFile(loaded.state);
	if (!ctx.files.exists(path)) {
		ctx.io.err('bastion is not running, or it was not started with `bastion up`');
		return 2;
	}
	const pid = Number(ctx.files.readText(path).trim());
	const outcome = ctx.runner.signal(pid, 'SIGTERM');

	// the pidfile is the only handle on a process bastion may not signal, so a refusal keeps it
	if (outcome === 'refused') {
		throw new BastionError(
			'permission-denied',
			`bastion is running as pid ${pid} and this user may not signal it`,
			{ next: 'sudo bastion down' }
		);
	}

	ctx.files.remove(path);
	emit(ctx, globals, { stopped: pid, outcome }, () =>
		outcome === 'gone'
			? `pid ${pid} had already exited; removed the pidfile`
			: `asked pid ${pid} to stop`
	);
	return 0;
}

export async function runRestart(
	ctx: Context,
	globals: Globals & { mode?: string }
): Promise<number> {
	await runDown(ctx, globals);
	return runUp(ctx, globals);
}
