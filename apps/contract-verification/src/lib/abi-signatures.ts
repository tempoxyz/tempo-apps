export function formatAbiParameterType(parameter: unknown): string | null {
	if (!isRecord(parameter) || typeof parameter.type !== 'string') return null

	if (parameter.type === 'tuple' || parameter.type.startsWith('tuple[')) {
		const components = Array.isArray(parameter.components)
			? parameter.components
			: []
		const suffix = parameter.type.slice('tuple'.length)
		return `(${formatAbiParameterTypes(components)})${suffix}`
	}

	return parameter.type
}

/** Formats a canonical signature, expanding tuples into their component types. */
export function formatAbiSignature(name: string, inputs: unknown): string {
	return `${name}(${formatAbiParameterTypes(Array.isArray(inputs) ? inputs : [])})`
}

function formatAbiParameterTypes(parameters: unknown[]): string {
	return parameters
		.map((parameter) => formatAbiParameterType(parameter))
		.filter((type): type is string => type !== null)
		.join(',')
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
