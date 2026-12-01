import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createMetrics as createPipelineMetrics,
  type MetricBatch,
  type MetricsOptions,
  type Tags,
  type TypedMetrics as PipelineMetrics,
} from '@tempoxyz/cfwm'
import { Metrics as LogMetrics } from 'cloudflare-worker-metrics'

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
}

export type TypedMetrics<T extends Record<string, Tags>> = Omit<PipelineMetrics<T>, 'flush'> & {
  flush(): void
}

type Collector<T extends Record<string, Tags>> = Omit<PipelineMetrics<T>, 'flush'> & {
  flush(): void | Promise<void>
}

const invocation = new AsyncLocalStorage<Scope>()

export function withWorkerMetrics<R>(
  env: unknown,
  waitUntil: Scope['waitUntil'],
  run: () => R,
): R {
  const bindings = env as MetricsBindings | undefined
  if (!bindings?.METRICS_STREAM || !bindings.METRICS_SCRIPT_NAME) return run()
  return invocation.run(
    {
      pipeline: bindings.METRICS_STREAM,
      scriptName: bindings.METRICS_SCRIPT_NAME,
      scriptVersion: bindings.CF_VERSION_METADATA?.id,
      waitUntil,
    },
    run,
  )
}

function replayLogBatch(batch: MetricBatch): void {
  const legacy = new LogMetrics()
  for (const entry of batch.metrics) {
    if (entry.t === 'h') {
      for (const value of entry.values) legacy.histogram(entry.n, value, entry.tags)
    } else if (entry.t === 'c') {
      legacy.count(entry.n, entry.v, entry.tags)
    } else {
      legacy.gauge(entry.n, entry.v, entry.tags)
    }
  }
  legacy.flush()
}

export function createMetrics<T extends Record<string, Tags>>(
  options?: { globalTags?: Tags },
): TypedMetrics<T> {
  const legacy = new LogMetrics()
  const collectors = new WeakMap<Scope, PipelineMetrics<T>>()
  const globalTags = options?.globalTags

  const logCollector: Collector<T> = {
    count: (name, value, tags) => legacy.count(name, value, { ...globalTags, ...tags }),
    gauge: (name, value, tags) => legacy.gauge(name, value, { ...globalTags, ...tags }),
    histogram: (name, value, tags) => legacy.histogram(name, value, { ...globalTags, ...tags }),
    flush: () => legacy.flush(),
  }

  function collector(scope: Scope | undefined): Collector<T> {
    if (!scope) return logCollector
    const existing = collectors.get(scope)
    if (existing) return existing
    const metrics = createPipelineMetrics<T>({
      pipeline: scope.pipeline,
      scriptName: scope.scriptName,
      ...(scope.scriptVersion ? { scriptVersion: scope.scriptVersion } : {}),
      ...(globalTags ? { globalTags } : {}),
      fallback: replayLogBatch,
    })
    collectors.set(scope, metrics)
    return metrics
  }

  return {
    count: (name, value, tags) => collector(invocation.getStore()).count(name, value, tags),
    gauge: (name, value, tags) => collector(invocation.getStore()).gauge(name, value, tags),
    histogram: (name, value, tags) => collector(invocation.getStore()).histogram(name, value, tags),
    flush() {
      const scope = invocation.getStore()
      const pending = collector(scope).flush()
      if (scope && pending) {
        scope.waitUntil(pending.catch(() => {
          console.warn('Worker metrics flush failed')
        }))
      }
    },
  }
}
