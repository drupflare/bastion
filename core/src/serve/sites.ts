/**
 * Where each of a tenant's sites keeps its files and listens. One workerd per tenant holds every
 * site; what separates them is a state directory and a socket each.
 */

import { createHash } from 'node:crypto';
import type { CapnpConfig, ServiceSpec } from '../capnp/generate';
import type { TenantConfig } from '../config/types';
import type { FileHost } from '../host/files';

/** names the site that uses the tenant directory itself */
export const ROOT_SITE = 'root-site';

/** the socket of a site that is not the tenant's first */
export function siteSocket(host: string): string {
	return `${createHash('sha256').update(host).digest('hex').slice(0, 10)}.sock`;
}

/**
 * The directory holding one site's state. The first site a tenant ran keeps the tenant directory,
 * so what it stored before stays where it is; every other site has its own under `sites/`. The
 * choice is written down, so removing or reordering sites moves nothing.
 */
export function siteDir(
	files: FileHost,
	tenantDir: string,
	tenant: TenantConfig,
	host: string
): string {
	const marker = `${tenantDir}/${ROOT_SITE}`;
	let root = files.exists(marker) ? files.readText(marker).trim() : null;
	if (root === null) {
		root = tenant.sites[0]?.host ?? host;
		files.mkdirp(tenantDir);
		files.writeText(marker, `${root}\n`);
	}
	if (root === host) return tenantDir;
	const own = `${tenantDir}/sites/${host}`;
	files.mkdirp(own);
	return own;
}

/** the services every site of a tenant shares rather than holding one each */
const SHARED = new Set(['bastion_storage', 'bastion_outbound']);

/**
 * Joins one config per site into the tenant's. Every service after the first site's is suffixed,
 * along with whatever names it; durable object storage is one directory, separated by unique key.
 */
export function mergePlans(plans: CapnpConfig[]): CapnpConfig {
	const services: ServiceSpec[] = [];
	const sockets: CapnpConfig['sockets'] = [];
	const modules = new Map<string, NonNullable<CapnpConfig['extensionModules']>[number]>();

	for (const [index, plan] of plans.entries()) {
		const named = (name: string) =>
			index === 0 || SHARED.has(name) ? name : `${name}_${index}`;
		for (const service of plan.services) {
			if (services.some((held) => held.name === named(service.name))) continue;
			if (service.kind !== 'worker') {
				services.push({ ...service, name: named(service.name) });
				continue;
			}
			services.push({
				...service,
				name: named(service.name),
				...(service.cacheApiOutbound === undefined
					? {}
					: { cacheApiOutbound: named(service.cacheApiOutbound) }),
				...(service.globalOutbound === undefined
					? {}
					: { globalOutbound: named(service.globalOutbound) }),
				...(service.bindings === undefined
					? {}
					: {
							bindings: service.bindings.map((binding) => {
								if (binding.kind === 'wrapped') {
									return {
										...binding,
										innerBindings: binding.innerBindings.map((inner) =>
											'service' in inner
												? { ...inner, service: named(inner.service) }
												: inner
										)
									};
								}
								return 'service' in binding
									? { ...binding, service: named(binding.service) }
									: binding;
							})
						})
			});
		}
		for (const socket of plan.sockets) {
			sockets.push({ ...socket, name: named(socket.name), service: named(socket.service) });
		}
		for (const module of plan.extensionModules ?? []) modules.set(module.name, module);
	}

	return modules.size === 0
		? { services, sockets }
		: { services, sockets, extensionModules: [...modules.values()] };
}
