import type { JsonRpcRequest } from './mcp.js'
import { metricToolName } from './metrics.js'

type JsonRpcResponse = {
	result?: unknown
	error?: unknown
}

type PostHogEnv = {
	POSTHOG_PROJECT_API_KEY?: string
	POSTHOG_HOST?: string
}

const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com'

export function captureMcpAnalytics(
	body: JsonRpcRequest | undefined,
	response: Response,
	env: PostHogEnv,
	ctx: ExecutionContext,
): void {
	if (!env.POSTHOG_PROJECT_API_KEY || !body?.method) return

	ctx.waitUntil(
		captureMcpAnalyticsAsync(body, response, env).catch(() => undefined),
	)
}

async function captureMcpAnalyticsAsync(
	body: JsonRpcRequest,
	response: Response,
	env: PostHogEnv,
): Promise<void> {
	if (!env.POSTHOG_PROJECT_API_KEY || !body.method) return
	const event = eventFor(body.method)
	if (!event) return
	const responseBody = await parseJsonRpcResponse(response)
	// Only send fixed labels and outcome metadata, never caller-provided identifiers or content.
	const properties = {
		$process_person_profile: false,
		$mcp_method: body.method,
		$mcp_is_error:
			!response.ok ||
			Boolean(responseBody?.error) ||
			resultIsError(responseBody?.result),
		mcp_server: 'tempo-docs-indexer',
		...(body.method === 'tools/call'
			? { $mcp_tool_name: metricToolName(body.params?.name) }
			: {}),
	}

	await posthogCapture(env, {
		api_key: env.POSTHOG_PROJECT_API_KEY,
		event,
		distinct_id: 'anonymous',
		properties,
	})
}

async function parseJsonRpcResponse(
	response: Response,
): Promise<JsonRpcResponse | undefined> {
	try {
		const text = await response.clone().text()
		const payload = text.startsWith('event: message')
			? text.match(/^data: (.*)$/m)?.[1]
			: text
		if (!payload) return undefined
		return JSON.parse(payload) as JsonRpcResponse
	} catch {
		return undefined
	}
}

function eventFor(method: string): string | undefined {
	if (method === 'initialize') return '$mcp_initialize'
	if (method === 'tools/list') return '$mcp_tools_list'
	if (method === 'tools/call') return '$mcp_tool_call'
	if (method === 'resources/list') return '$mcp_resources_list'
	if (method === 'resources/read') return '$mcp_resource_read'
	if (method === 'resources/templates/list')
		return '$mcp_resource_templates_list'
	return undefined
}

function resultIsError(result: unknown): boolean {
	return (
		typeof result === 'object' &&
		result !== null &&
		'isError' in result &&
		(result as { isError?: unknown }).isError === true
	)
}

async function posthogCapture(
	env: PostHogEnv,
	payload: {
		api_key: string
		event: string
		distinct_id: string
		properties: unknown
	},
): Promise<void> {
	await fetch(`${env.POSTHOG_HOST ?? DEFAULT_POSTHOG_HOST}/capture/`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload),
	})
}
