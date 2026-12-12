import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../_worker.js';

/**
 * 这些测试覆盖转发语义的边界：host 头、请求体、上游故障与路径匹配。
 * 核心转发规则见 test/index.spec.js。
 */
async function forward(requestUrl, init = {}) {
	const fetchSpy = vi
		.spyOn(globalThis, 'fetch')
		.mockResolvedValue(new Response('ok', { status: 200 }));
	const request = new Request(requestUrl, init);
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return { response, fetchSpy };
}

describe('请求头处理', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('不把代理自身的 host 头转发给上游', async () => {
		const { fetchSpy } = await forward('https://proxy.example.com/google/query-dns?name=example.com', {
			headers: { host: 'proxy.example.com', accept: 'application/dns-json' },
		});

		const forwarded = fetchSpy.mock.calls[0][0];
		expect(forwarded.headers.get('host')).toBeNull();
		// 其他头必须保留
		expect(forwarded.headers.get('accept')).toBe('application/dns-json');
	});

	it('保留客户端的 accept 头以区分 JSON 与 RFC 8484', async () => {
		const { fetchSpy } = await forward('https://proxy.example.com/google-rfc/query-dns', {
			headers: { accept: 'application/dns-message' },
		});

		expect(fetchSpy.mock.calls[0][0].headers.get('accept')).toBe('application/dns-message');
	});
});

describe('请求体转发', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('POST 的二进制 DNS 报文完整转发', async () => {
		const payload = new Uint8Array([0, 1, 2, 3, 4, 5]);
		const { fetchSpy } = await forward('https://proxy.example.com/google-rfc/query-dns', {
			method: 'POST',
			headers: { 'content-type': 'application/dns-message' },
			body: payload,
		});

		const forwarded = fetchSpy.mock.calls[0][0];
		expect(forwarded.method).toBe('POST');
		expect(forwarded.headers.get('content-type')).toBe('application/dns-message');
		expect(Array.from(new Uint8Array(await forwarded.arrayBuffer()))).toEqual([...payload]);
	});

	it('GET 请求不携带 body', async () => {
		const { fetchSpy } = await forward('https://proxy.example.com/google/query-dns?name=example.com');

		expect(fetchSpy.mock.calls[0][0].body).toBeNull();
	});
});

describe('路径匹配', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('最长前缀优先，/google-rfc 不会被 /google 截获', async () => {
		const { fetchSpy } = await forward(
			'https://proxy.example.com/google-rfc/query-dns?dns=AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE'
		);

		expect(fetchSpy.mock.calls[0][0].url).toBe(
			'https://dns.google/dns-query?dns=AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE'
		);
	});

	it('根路径返回 404，不暴露首页', async () => {
		const { response, fetchSpy } = await forward('https://proxy.example.com/');

		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toContain('text/plain');
		// 不泄露任何服务信息，也不允许有人据此判断这是什么
		expect(await response.clone().text()).toBe('Not Found');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('未匹配的路径返回 404', async () => {
		const { response, fetchSpy } = await forward('https://proxy.example.com/unknown/path');

		expect(response.status).toBe(404);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
	it('/index.html 同样返回 404', async () => {
		const { response, fetchSpy } = await forward('https://proxy.example.com/index.html');

		expect(response.status).toBe(404);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
	it('路径段只是前缀相似时不转发，直接 404', async () => {
		// /googlexxx 曾因前缀匹配被转发到 dns.google/googlexxx，结果返回上游错误页
		for (const path of ['/googlexxx', '/aliname', '/dnspodx/query-dns']) {
			const { response, fetchSpy } = await forward('https://proxy.example.com' + path);

			expect(response.status, path).toBe(404);
			expect(fetchSpy, path).not.toHaveBeenCalled();
		}
	});
});

describe('上游故障', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('上游 fetch 抛错时返回 502 而不是 500', async () => {
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network unreachable'));
		const request = new Request('https://proxy.example.com/google/query-dns?name=example.com');
		const ctx = createExecutionContext();

		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(502);
		expect(await response.text()).toContain('dns.google');
	});
});
