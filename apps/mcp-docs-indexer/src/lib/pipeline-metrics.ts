import { AsyncLocalStorage } from 'node:async_hooks'
import {
	createMetrics as createPipelineMetrics,
	type MetricsOptions,
	type Tags,
	type TypedMetrics as PipelineMetrics,
} from '@tempoxyz/cfwm'

type MetricsBindings = {
	METRICS_STREAM?: MetricsOptions['pipeline']
	METRICS_SCRIPT_NAME?: string
	CF_VERSION_METADATA?: { id: string }
}

type Scope = {
	pipeline: MetricsOptions['pipeline']
	scriptName: string
	scriptVersion: string | undefined
	waitUntil: (work: Promise<void>) => void
	pending: Set<() => void>
	finished: boolean
	drainQueued: boolean
}

export type TypedMetrics<T extends Record<string, Tags>> = Omit<
	PipelineMetrics<T>,
	'flush'
> & {
	flush(): void
}

const invocation = new AsyncLocalStorage<Scope>()

function drain(scope: Scope): void {
	scope.drainQueued = false
	for (const flush of scope.pending) flush()
}

export function withWorkerMetrics<R>(
	env: unknown,
	waitUntil: Scope['waitUntil'],
	run: () => R,
): R {
	// Basin wraps raw binding records in the stream's value field.
	const bindings = env as MetricsBindings | undefined
	if (!bindings?.METRICS_STREAM || !bindings.METRICS_SCRIPT_NAME) return run()
	const scope: Scope = {
		pipeline: bindings.METRICS_STREAM,
		scriptName: bindings.METRICS_SCRIPT_NAME,
		scriptVersion: bindings.CF_VERSION_METADATA?.id,
		waitUntil,
		pending: new Set(),
		finished: false,
		drainQueued: false,
	}
	function finish() {
		scope.finished = true
		drain(scope)
	}

	return invocation.run(scope, () => {
		let result: R
		try {
			result = run()
		} catch (error) {
			finish()
			throw error
		}
		waitUntil(Promise.resolve(result).then(finish, finish))
		return result
	})
}

export function createMetrics<T extends Record<string, Tags>>(options?: {
	globalTags?: Tags
}): TypedMetrics<T> {
	const collectors = new WeakMap<Scope, TypedMetrics<T>>()
	const globalTags = options?.globalTags

	function collector(scope: Scope | undefined): TypedMetrics<T> | undefined {
		if (!scope) return
		const existing = collectors.get(scope)
		if (existing) return existing
		const pipeline = createPipelineMetrics<T>({
			pipeline: scope.pipeline,
			scriptName: scope.scriptName,
			...(scope.scriptVersion ? { scriptVersion: scope.scriptVersion } : {}),
			...(globalTags ? { globalTags } : {}),
		})
		const flush = () => {
			if (!scope.pending.delete(flush)) return
			scope.waitUntil(
				pipeline.flush().catch(() => {
					console.warn('Worker metrics flush failed')
				}),
			)
		}
		const record = (write: () => void) => {
			write()
			scope.pending.add(flush)
			// Work already attached to waitUntil can record after the handler settles.
			if (scope.finished && !scope.drainQueued) {
				scope.drainQueued = true
				scope.waitUntil(Promise.resolve().then(() => drain(scope)))
			}
		}
		const metrics: TypedMetrics<T> = {
			count: (name, value, tags) =>
				record(() => pipeline.count(name, value, tags)),
			gauge: (name, value, tags) =>
				record(() => pipeline.gauge(name, value, tags)),
			histogram: (name, value, tags) =>
				record(() => pipeline.histogram(name, value, tags)),
			flush,
		}
		collectors.set(scope, metrics)
		return metrics
	}

	return {
		count: (name, value, tags) =>
			collector(invocation.getStore())?.count(name, value, tags),
		gauge: (name, value, tags) =>
			collector(invocation.getStore())?.gauge(name, value, tags),
		histogram: (name, value, tags) =>
			collector(invocation.getStore())?.histogram(name, value, tags),
		flush: () => collector(invocation.getStore())?.flush(),
	}
}
