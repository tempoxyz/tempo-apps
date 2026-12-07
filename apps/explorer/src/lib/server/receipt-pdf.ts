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
