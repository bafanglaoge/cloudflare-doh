import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../_worker.js';

async function get(path, host = 'relay.example.workers.dev') {
	const ctx = createExecutionContext();
	const response = await worker.fetch(new Request('https://' + host + path), env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe('不暴露首页', () => {
	it('根路径返回 404 纯文本，且不含任何服务描述', async () => {
		const response = await get('/');
		const body = await response.text();

		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toContain('text/plain');
		expect(body).toBe('Not Found');
		expect(body.toLowerCase()).not.toContain('relay');
		expect(body).not.toContain('DNS');
	});

	it('未匹配路径同样返回 404，不回落首页', async () => {
		const response = await get('/nope', 'my-relay.workers.dev');

		expect(response.status).toBe(404);
		expect(await response.text()).toBe('Not Found');
	});

	it('任意域名下都不返回 HTML', async () => {
		for (const host of ['my-relay.workers.dev', 'dns.mydomain.com']) {
			const response = await get('/', host);
			expect(response.headers.get('content-type')).not.toContain('text/html');
		}
	});
});
