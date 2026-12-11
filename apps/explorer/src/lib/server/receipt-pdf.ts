import type { Browser, HTTPRequest, Page } from '@cloudflare/puppeteer'

/** How long the receipt page may take to fire `load`. */
export const navigationTimeoutMs = 15_000

/** How long to wait after `load` for the page's own requests to settle. */
export const settleTimeoutMs = 5_000

export type RenderOptions = {
	/** A launched browser. `render` closes it, whatever happens. */
	browser: Browser
	/** Request headers to forward to the receipt page. */
	headers?: Record<string, string> | undefined
	/** The receipt page to print. */
	url: string
	/**
	 * Paths of requests the page makes after loading whose responses change
	 * what it shows. `render` waits for each before printing, up to
	 * `navigationTimeoutMs + settleTimeoutMs`, then prints anyway.
	 */
	waitForResponses?: ReadonlyArray<string> | undefined
}

/**
 * Prints a receipt page to an A4 PDF, then closes the browser.
 *
 * The receipt page is server-rendered, so this waits for `load` and gives the
 * network a bounded time to settle instead of waiting for `networkidle0`.
 * Embedded frames are not loaded: the wallet connector's iframe adds nothing
 * to the PDF, and its telemetry never lets the network go idle. Waiting for
 * `networkidle0` made every render time out, and the browser was then left
 * open until Browser Rendering closed it for idling.
 */
export async function render(options: RenderOptions): Promise<Uint8Array> {
	const { browser, headers, url, waitForResponses = [] } = options
	try {
		const page = await browser.newPage()
		if (headers && Object.keys(headers).length > 0)
			await page.setExtraHTTPHeaders(headers)

		await page.setRequestInterception(true)
		page.on('request', (request) => {
			const resolution = isFrameNavigation(page, request)
				? request.abort()
				: request.continue()
			resolution.catch(() => {})
		})

		// Listen before navigating, so a response that arrives early isn't missed.
		const responses = waitForResponses.map((pathname) =>
			page
				.waitForResponse(
					(response) => new URL(response.url()).pathname === pathname,
					{ timeout: navigationTimeoutMs + settleTimeoutMs },
				)
				.catch(() => undefined),
		)

		await page.goto(url, { waitUntil: 'load', timeout: navigationTimeoutMs })
		await Promise.all(responses)
		await page
			.waitForNetworkIdle({ idleTime: 500, timeout: settleTimeoutMs })
			.catch(() => {})
		await page.evaluate(() => document.fonts.ready.then(() => undefined))

		return await page.pdf({ printBackground: true, format: 'A4' })
	} finally {
		await browser.close().catch(() => {})
	}
}

function isFrameNavigation(page: Page, request: HTTPRequest): boolean {
	return request.isNavigationRequest() && request.frame() !== page.mainFrame()
}

/** Seconds until a limited client may export again: the limiter's period. */
export const rateLimitRetryAfterSeconds = 60

export const rateLimitMessage =
	'You can download one receipt PDF per minute. Please wait a minute, then try again.'

export type RateLimitedOptions = {
	/** The request's Accept header, lowercased. */
	accept: string
	/** The receipt's transaction hash, already validated as 32 bytes of hex. */
	hash: `0x${string}`
}

/**
 * The response for a client over the receipt PDF limit
 * (`RECEIPT_PDF_RATE_LIMITER`: one export per IP per minute). Browsers get a
 * short page that explains the limit and links back to the receipt. Other
 * clients get the same message as plain text.
 */
export function rateLimited(options: RateLimitedOptions): Response {
	const { accept, hash } = options
	const headers = {
		'Cache-Control': 'no-store',
		'Retry-After': String(rateLimitRetryAfterSeconds),
	}
	if (!accept.includes('text/html'))
		return new Response(`${rateLimitMessage}\n`, {
			status: 429,
			headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
		})
	return new Response(rateLimitedPage(hash), {
		status: 429,
		headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
	})
}

function rateLimitedPage(hash: `0x${string}`): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Please wait a minute · Tempo Explorer</title>
<style>
:root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; }
main { max-width: 420px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 12px; }
p { margin: 0 0 12px; line-height: 1.5; }
.muted { opacity: 0.7; }
a { color: inherit; }
</style>
</head>
<body>
<main>
<h1>Please wait a minute</h1>
<p>${rateLimitMessage}</p>
<p class="muted">You can still view the receipt, or export it as text or JSON.</p>
<p><a href="/receipt/${hash}">Back to the receipt</a></p>
</main>
</body>
</html>
`
}
