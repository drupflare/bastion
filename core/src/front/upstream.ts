import type { Context } from '../context';
import type { FileHost } from '../host/files';
import { siteSocket } from '../serve/sites';
import { assetResponse } from './assets';
import type { Route } from './router';

export interface UpstreamPaths {
	/** the unix socket a tenant's workerd listens on for this site */
	socketFor(tenant: string, site?: string): string;
	/** the folder of static files a site was placed with, answered before the worker */
	assetsFor?(tenant: string, site?: string): string;
}

/**
 * Proxies a sanitised request to the tenant's workerd.
 *
 * Over a unix socket rather than a loopback port: a port is reachable by every other tenant on the
 * box, and the whole point of one process per tenant is that they cannot address each other. The
 * socket lives in the tenant's own state directory, which its AppArmor profile is the only one to
 * grant.
 *
 * The URL's host is replaced with a placeholder because the socket decides the destination, and
 * the real Host rides in the header, byte-identical to what arrived. That is the value Drupal
 * derives its session cookie name from.
 */
export function unixUpstream(ctx: Context, paths: UpstreamPaths) {
	return async (route: Route, request: Request, client: string): Promise<Response> => {
		void client;
		const folder = paths.assetsFor?.(route.tenant, route.site);
		if (folder !== undefined) {
			const asset = assetResponse(ctx, folder, request);
			if (asset !== null) return asset;
		}
		const url = new URL(request.url);
		const target = `http://localhost${url.pathname}${url.search}`;
		return ctx.fetch(target, {
			method: request.method,
			headers: request.headers,
			...(request.body === null ? {} : { body: request.body, duplex: 'half' }),
			redirect: 'manual',
			// bun reads this; under node the dispatcher is supplied by the caller's fetch seam
			unix: paths.socketFor(route.tenant, route.site)
		} as RequestInit);
	};
}

/** the file name both halves agree on: the generator writes it and the front door dials it */
export const TENANT_SOCKET = 'http.sock';

/**
 * Where each tenant's socket lives, derived from the state directory rather than configured.
 *
 * The name has to match what `planSite` writes into `sockets[0].address`, which is `http.sock`.
 * This said `workerd.sock`, so the front door dialled a path nothing ever bound and answered 502
 * `the site is not answering` for every request, with workerd running correctly the whole time.
 * Two names for one socket, neither of them wrong on its own.
 */
export function socketPaths(state: string, files?: FileHost): UpstreamPaths {
	const tenantDir = (tenant: string) => `${state}/tenants/${tenant}`;
	// a tenant's first site keeps the plain names; any other has its own, which the runtime made
	const own = (path: string) => (files?.exists(path) === true ? path : null);
	return {
		socketFor: (tenant, site) =>
			(site === undefined ? null : own(`${tenantDir(tenant)}/${siteSocket(site)}`)) ??
			`${tenantDir(tenant)}/${TENANT_SOCKET}`,
		assetsFor: (tenant, site) => {
			const held = site === undefined ? null : own(`${tenantDir(tenant)}/sites/${site}`);
			return `${held ?? tenantDir(tenant)}/assets`;
		}
	};
}
