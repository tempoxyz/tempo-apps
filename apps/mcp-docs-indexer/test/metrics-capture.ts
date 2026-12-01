import type { MetricBatch } from '@tempoxyz/cfwm'
import { withWorkerMetrics } from '../src/lib/pipeline-metrics.js'

export function captureMetrics() {
	const batches: MetricBatch[] = []
	const pending: Promise<void>[] = []
	const bindings = {
		METRICS_SCRIPT_NAME: 'mcp-docs-indexer',
		METRICS_STREAM: {
			async send(events: MetricBatch[]) {
				batches.push(...events)
			},
		},
	}
	return {
		bindings,
		entries: () => batches.flatMap(({ metrics }) => metrics),
		async run<R>(work: () => R) {
			try {
				return await withWorkerMetrics(
					bindings,
					(promise) => pending.push(promise),
					work,
				)
			} finally {
				for (const promise of pending) await promise
			}
		},
	}
}
