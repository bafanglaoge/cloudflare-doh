/**
 * Cloudflare Worker that forwards requests based on path instead of subdomain
 * Example: relay.example.com/google/query-dns?name=example.com → dns.google/resolve?name=example.com
 * Supports configuration via Cloudflare Worker variables
 */

// Default configuration for path mappings
const DEFAULT_PATH_MAPPINGS = {
	'/google': {
		targetDomain: 'dns.google',
		pathMapping: {
			'/query-dns': '/resolve',
		},
	},
	'/google-rfc': {
		targetDomain: 'dns.google',
		pathMapping: {
			'/query-dns': '/dns-query',
		},
	},
	'/cloudflare': {
		targetDomain: 'one.one.one.one',
		pathMapping: {
			'/query-dns': '/dns-query',
		},
	},
	// 国内直连可达的上游。只提供显式路径，不按客户端位置自动分流，
	// 由调用方自己选择走哪条路径（见 docs/architectures/google-routing.md）。
	'/ali': {
		targetDomain: 'dns.alidns.com',
		pathMapping: {
			'/query-dns': '/resolve',
		},
	},
	'/ali-rfc': {
		targetDomain: 'dns.alidns.com',
		pathMapping: {
			'/query-dns': '/dns-query',
		},
	},
	'/dnspod': {
		targetDomain: 'doh.pub',
		pathMapping: {
			'/query-dns': '/dns-query',
		},
	},
	// Add more path mappings as needed
};

/**
 * Get path mappings from Cloudflare Worker env or use defaults
 * @param {Object} env - Environment variables from Cloudflare Worker
 * @returns {Object} Path mappings configuration
 */
function getPathMappings(env) {
	try {
		// Check if DOMAIN_MAPPINGS is defined in the env object
		if (env && env.DOMAIN_MAPPINGS) {
			// If it's a string, try to parse it as JSON
			if (typeof env.DOMAIN_MAPPINGS === 'string') {
				return JSON.parse(env.DOMAIN_MAPPINGS);
			}
			// If it's already an object, use it directly
			return env.DOMAIN_MAPPINGS;
		}
	} catch (error) {
		console.error('Error accessing DOMAIN_MAPPINGS variable:', error);
	}

	// Fall back to default mappings if the variable is not set
	return DEFAULT_PATH_MAPPINGS;
}

function notFound() {
	// 根路径与未匹配路径一律返回 404。
	return new Response('Not Found', {
		status: 404,
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
}

async function handleRequest(request, env) {
	const url = new URL(request.url);
	const path = url.pathname;
	const queryString = url.search; // Preserves the query string with the '?'

	// 根路径与 /index.html 一律 404。
	if (path === '/index.html' || path === '/') {
		return notFound();
	}

	// Get the path mappings from env or defaults
	const pathMappings = getPathMappings(env);

	// Use the longest matching prefix to avoid "/google" capturing "/google-rfc".
	const pathPrefix = Object.keys(pathMappings)
		.sort((left, right) => right.length - left.length)
		.find((prefix) => path.startsWith(prefix));

	if (pathPrefix) {
		const mapping = pathMappings[pathPrefix];
		const targetDomain = mapping.targetDomain;

		// Remove the prefix from the path
		const remainingPath = path.substring(pathPrefix.length);

		// Longest, exact-segment source match wins. A bare prefix check would let
		// "/googlexxx" hit the relay endpoint with a broken path and surface the
		// provider's error page, which is both wrong and noisy.
		let targetPath = null;
		let bestSource = null;
		for (const [sourcePath, destPath] of Object.entries(mapping.pathMapping)) {
			const isSegment =
				remainingPath === sourcePath || remainingPath.startsWith(sourcePath + '/');
			if (isSegment && (bestSource === null || sourcePath.length > bestSource.length)) {
				bestSource = sourcePath;
				targetPath = destPath + remainingPath.slice(sourcePath.length);
			}
		}

		// The prefix matched but the path is not one we expose: answer 404 here
		// instead of leaking the upstream provider's response.
		if (targetPath === null) {
			return notFound();
		}

		// Construct the new URL with the preserved query string
		const newUrl = `https://${targetDomain}${targetPath}${queryString}`;

		// Copy the original headers, but drop `host`: forwarding the proxy own host
		// would make the upstream upstream provider see a host it does not serve.
		const headers = new Headers(request.headers);
		headers.delete('host');

		// GET/HEAD must not carry a body; other methods forward the original stream.
		const hasBody = request.method !== 'GET' && request.method !== 'HEAD';

		const newRequest = new Request(newUrl, {
			method: request.method,
			headers,
			body: hasBody ? request.body : undefined,
			redirect: 'follow',
		});

		// Forward the request to the target domain, turning an upstream network
		// failure into a 502 instead of an opaque runtime error.
		try {
			return await fetch(newRequest);
		} catch (error) {
			console.error(`Upstream relay request to ${targetDomain} failed:`, error);
			return new Response(`Upstream relay request to ${targetDomain} failed`, {
				status: 502,
				headers: { 'Content-Type': 'text/plain; charset=utf-8' },
			});
		}
	}

	// 未匹配任何映射的路径一律 404。
	return notFound();
}

// Export the worker
export default {
	async fetch(request, env, ctx) {
		return handleRequest(request, env);
	},
};
