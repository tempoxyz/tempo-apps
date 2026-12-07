import type { Browser, HTTPRequest } from '@cloudflare/puppeteer'
import { describe, expect, it, vi } from 'vitest'
import * as ReceiptPdf from '#lib/server/receipt-pdf'

const url = 'https://explore.tempo.xyz/receipt/0xabc?plain='

function fakeBrowser(
	options: {
		goto?: () => Promise<unknown>
		idle?: () => Promise<unknown>
	} = {},
) {
	const mainFrame = { name: 'main' }
	const listeners: Array<(request: HTTPRequest) => void> = []
	const page = {
		evaluate: vi.fn(async () => undefined),
		goto: vi.fn(options.goto ?? (async () => null)),
		mainFrame: () => mainFrame,
		on: vi.fn((event: string, listener: (request: HTTPRequest) => void) => {
			if (event === 'request') listeners.push(listener)
		}),
		pdf: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
		setExtraHTTPHeaders: vi.fn(async () => undefined),
		setRequestInterception: vi.fn(async () => undefined),
		waitForNetworkIdle: vi.fn(options.idle ?? (async () => undefined)),
		waitForResponse: vi.fn(
			(
				_predicate: (response: { url(): string }) => boolean,
				_options: unknown,
			) => (options.response ?? (async () => ({})))(),
		),
	}
	const browser = {
		close: vi.fn(async () => undefined),
		newPage: vi.fn(async () => page),
	}
	const request = (navigation: boolean, frame: unknown) => {
		const req = {
			abort: vi.fn(async () => undefined),
			continue: vi.fn(async () => undefined),
			frame: () => frame,
			isNavigationRequest: () => navigation,
		}
		for (const listener of listeners) listener(req as unknown as HTTPRequest)
		return req
	}
	return {
		browser,
		mainFrame,
		page,
		request,
		asBrowser: browser as unknown as Browser,
	}
}

describe('ReceiptPdf.render', () => {
	it('closes the browser when the receipt page never loads', async () => {
		const fake = fakeBrowser({
			goto: async () => {
				throw new Error('Navigation timeout of 15000 ms exceeded')
			},
		})
		await expect(
			ReceiptPdf.render({ browser: fake.asBrowser, url }),
		).rejects.toThrow('Navigation timeout')
		expect(fake.browser.close).toHaveBeenCalledOnce()
		expect(fake.page.pdf).not.toHaveBeenCalled()
	})

	it('waits for load with a bounded timeout instead of networkidle0', async () => {
		const fake = fakeBrowser()
		await ReceiptPdf.render({ browser: fake.asBrowser, url })
		expect(fake.page.goto).toHaveBeenCalledWith(url, {
			waitUntil: 'load',
			timeout: ReceiptPdf.navigationTimeoutMs,
		})
		expect(fake.page.waitForNetworkIdle).toHaveBeenCalledWith({
			idleTime: 500,
			timeout: ReceiptPdf.settleTimeoutMs,
		})
	})

	it('prints and closes even when the network never settles', async () => {
		const fake = fakeBrowser({
			idle: async () => {
				throw new Error('Timed out after waiting 5000ms')
			},
		})
		const pdf = await ReceiptPdf.render({ browser: fake.asBrowser, url })
		expect(Array.from(pdf)).toEqual([37, 80, 68, 70])
		expect(fake.browser.close).toHaveBeenCalledOnce()
	})

	it('skips embedded frames and lets the page and its assets load', async () => {
		const fake = fakeBrowser()
		await ReceiptPdf.render({ browser: fake.asBrowser, url })
		expect(fake.page.setRequestInterception).toHaveBeenCalledWith(true)

		const iframe = fake.request(true, { name: 'wallet iframe' })
		expect(iframe.abort).toHaveBeenCalledOnce()
		expect(iframe.continue).not.toHaveBeenCalled()

		const document = fake.request(true, fake.mainFrame)
		const asset = fake.request(false, { name: 'wallet iframe' })
		for (const request of [document, asset]) {
			expect(request.continue).toHaveBeenCalledOnce()
			expect(request.abort).not.toHaveBeenCalled()
		}
	})

	it('forwards request headers only when there are some', async () => {
		const withHeaders = fakeBrowser()
		await ReceiptPdf.render({
			browser: withHeaders.asBrowser,
			headers: { cookie: 'a=b' },
			url,
		})
		expect(withHeaders.page.setExtraHTTPHeaders).toHaveBeenCalledWith({
			cookie: 'a=b',
		})

		const without = fakeBrowser()
		await ReceiptPdf.render({ browser: without.asBrowser, headers: {}, url })
		expect(without.page.setExtraHTTPHeaders).not.toHaveBeenCalled()
	})

	it('waits for the listed responses, matched by path, before printing', async () => {
		let arrive = () => {}
		const fake = fakeBrowser({
			response: () => new Promise<void>((resolve) => (arrive = resolve)),
		})
		const rendering = ReceiptPdf.render({
			browser: fake.asBrowser,
			url,
			waitForResponses: ['/api/verified-tokens'],
		})
		await vi.waitFor(() => expect(fake.page.goto).toHaveBeenCalled())
		expect(fake.page.waitForResponse).toHaveBeenCalledOnce()
		expect(fake.page.pdf).not.toHaveBeenCalled()

		const [predicate, options] = fake.page.waitForResponse.mock.calls[0] ?? []
		const response = (href: string) => ({ url: () => href })
		expect(
			predicate?.(response('https://explore.tempo.xyz/api/verified-tokens')),
		).toBe(true)
		expect(
			predicate?.(response('https://explore.tempo.xyz/api/verified-tokens-v2')),
		).toBe(false)
		expect(options).toEqual({
			timeout: ReceiptPdf.navigationTimeoutMs + ReceiptPdf.settleTimeoutMs,
		})

		arrive()
		await rendering
		expect(fake.page.pdf).toHaveBeenCalledOnce()
		expect(fake.browser.close).toHaveBeenCalledOnce()
	})

	it('prints anyway when a listed response never arrives', async () => {
		const fake = fakeBrowser({
			response: async () => {
				throw new Error('Timed out after waiting 20000ms')
			},
		})
		await ReceiptPdf.render({
			browser: fake.asBrowser,
			url,
			waitForResponses: ['/api/verified-tokens'],
		})
		expect(fake.page.pdf).toHaveBeenCalledOnce()
		expect(fake.browser.close).toHaveBeenCalledOnce()
	})
})

describe('ReceiptPdf.rateLimited', () => {
	const hash =
		'0x0ead6bb918ebbef38b0954b87adb4ef647f735f8f865bfb28da2cccfe840aaa8' as const

	it('shows browsers a page that explains the limit and links back to the receipt', async () => {
		const response = ReceiptPdf.rateLimited({
			accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
			hash,
		})
		expect(response.status).toBe(429)
		expect(response.headers.get('content-type')).toBe(
			'text/html; charset=utf-8',
		)
		expect(response.headers.get('retry-after')).toBe('60')
		expect(response.headers.get('cache-control')).toBe('no-store')
		const html = await response.text()
		expect(html).toContain(ReceiptPdf.rateLimitMessage)
		expect(html).toContain(`<a href="/receipt/${hash}">Back to the receipt</a>`)
	})

	it.each([
		'*/*',
		'application/pdf',
		'',
	])('gives other clients (Accept: %j) the message as plain text', async (accept) => {
		const response = ReceiptPdf.rateLimited({ accept, hash })
		expect(response.status).toBe(429)
		expect(response.headers.get('content-type')).toBe(
			'text/plain; charset=utf-8',
		)
		expect(response.headers.get('retry-after')).toBe('60')
		expect(await response.text()).toBe(`${ReceiptPdf.rateLimitMessage}\n`)
	})
})
