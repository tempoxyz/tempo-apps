import semver from 'semver'
import * as CBOR from 'cbor-x/decode'
import { AbiParameters, Hash, Hex } from 'ox'

import type { ImmutableReferences, LinkReferences } from '#schema.ts'

// ============================================================================
// Types
// ============================================================================

export type TransformationType =
	| 'constructorArguments'
	| 'library'
	| 'immutable'
	| 'cborAuxdata'
	| 'callProtection'

export interface Transformation {
	type: 'insert' | 'replace'
	reason: TransformationType
	offset: number
	id?: string
}

export interface TransformationValues {
	constructorArguments?: string
	callProtection?: string
	libraries?: Record<string, string>
	immutables?: Record<string, string>
	cborAuxdata?: Record<string, string>
}

export type {
	ImmutableReference,
	ImmutableReferences,
	LinkReference,
	LinkReferences,
} from '#schema.ts'

export interface CborAuxdataPosition {
	offset: number
	value: string
}

export type CborAuxdataPositions = Record<string, CborAuxdataPosition>

export interface BytecodeMatchResult {
	match: 'exact_match' | 'match' | null
	transformations: Transformation[]
	transformationValues: TransformationValues
	libraryMap?: Record<string, string>
	message?: string
}

export interface SolidityDecodedAuxdata {
	ipfs?: string
	solcVersion?: string
	bzzr0?: string
	bzzr1?: string
	experimental?: boolean
}

export interface VyperDecodedAuxdata {
	integrity?: string
	runtimeSize?: number
	dataSizes?: number[]
	immutableSize?: number
	vyperVersion: string
}

export enum AuxdataStyle {
	SOLIDITY = 'solidity',
	VYPER = 'vyper',
	VYPER_LT_0_3_10 = 'vyper_lt_0_3_10',
	VYPER_LT_0_3_5 = 'vyper_lt_0_3_5',
}

// ============================================================================
// CBOR Auxdata Utilities
// ============================================================================

/**
 * Determines the auxdata style for a Vyper compiler version.
 */
export function getVyperAuxdataStyle(
	compilerVersion: string,
):
	| AuxdataStyle.VYPER
	| AuxdataStyle.VYPER_LT_0_3_10
	| AuxdataStyle.VYPER_LT_0_3_5 {
	const version = semver.valid(semver.coerce(compilerVersion))

	if (!version) return AuxdataStyle.VYPER
	if (semver.lt(version, '0.3.5')) return AuxdataStyle.VYPER_LT_0_3_5
	if (semver.lt(version, '0.3.10')) return AuxdataStyle.VYPER_LT_0_3_10

	return AuxdataStyle.VYPER
}

/**
 * Splits bytecode into execution bytecode and CBOR auxdata.
 * Supports both Solidity and Vyper auxdata formats.
 * Format: <execution bytecode><cbor data><2 byte length>
 */
export function splitAuxdata(
	bytecode: string,
	auxdataStyle: AuxdataStyle = AuxdataStyle.SOLIDITY,
): {
	executionBytecode: string
	auxdata: string | null
	cborLength: number
	cborLengthHex: string
} {
	if (!bytecode || bytecode.length < 4) {
		return {
			executionBytecode: bytecode,
			auxdata: null,
			cborLength: 0,
			cborLengthHex: '',
		}
	}

	const code = bytecode.startsWith('0x') ? bytecode : `0x${bytecode}`
	const bytesLength = 4 // 2 bytes = 4 hex chars

	// Vyper < 0.3.5 has fixed 22-byte (11 bytes = 22 hex chars) auxdata with no length suffix
	if (auxdataStyle === AuxdataStyle.VYPER_LT_0_3_5) {
		const fixedAuxdataLength = 22
		if (code.length <= fixedAuxdataLength + 2) {
			return {
				executionBytecode: code,
				auxdata: null,
				cborLength: 0,
				cborLengthHex: '',
			}
		}
		const auxdata = code.slice(-fixedAuxdataLength)
		const executionBytecode = code.slice(0, -fixedAuxdataLength)

		// Validate it's CBOR encoded
		if (isCborEncoded(auxdata)) {
			return {
				executionBytecode,
				auxdata,
				cborLength: fixedAuxdataLength / 2,
				cborLengthHex: '',
			}
		}
		return {
			executionBytecode: code,
			auxdata: null,
			cborLength: 0,
			cborLengthHex: '',
		}
	}

	// All other formats have a 2-byte length suffix
	const cborLengthHex = code.slice(-bytesLength)
	const cborBytesLength = Number.parseInt(cborLengthHex, 16) * 2

	// Validate length
	if (
		cborBytesLength <= 0 ||
		code.length - bytesLength - cborBytesLength <= 0
	) {
		return {
			executionBytecode: code,
			auxdata: null,
			cborLength: 0,
			cborLengthHex: '',
		}
	}

	let auxdata: string
	let executionBytecode: string

	switch (auxdataStyle) {
		case AuxdataStyle.VYPER: {
			// Vyper >= 0.3.10: length bytes include themselves in the count
			auxdata = code.slice(
				code.length - cborBytesLength,
				code.length - bytesLength,
			)
			executionBytecode = code.slice(0, code.length - cborBytesLength)
			break
		}
		default: {
			// Solidity and Vyper < 0.3.10: length bytes don't include themselves
			auxdata = code.slice(
				code.length - bytesLength - cborBytesLength,
				code.length - bytesLength,
			)
			executionBytecode = code.slice(
				0,
				code.length - bytesLength - cborBytesLength,
			)
			break
		}
	}

	// Validate it's CBOR encoded
	if (isCborEncoded(auxdata)) {
		return {
			executionBytecode,
			auxdata,
			cborLength: cborBytesLength / 2,
			cborLengthHex,
		}
	}

	return {
		executionBytecode: code,
		auxdata: null,
		cborLength: 0,
		cborLengthHex: '',
	}
}

/**
 * Returns the solar version recorded in a bytecode's CBOR auxdata (solar writes a `solar` key
 * where solc writes `solc`), or null when the bytecode was not compiled by solar.
 */
export function getSolarAuxdataVersion(bytecode: string): string | null {
	const { auxdata } = splitAuxdata(bytecode, AuxdataStyle.SOLIDITY)
	if (!auxdata) return null
	try {
		const decoded = CBOR.decode(Hex.toBytes(`0x${auxdata}`)) as unknown
		const solar =
			decoded instanceof Map
				? decoded.get('solar')
				: typeof decoded === 'object' && decoded !== null
					? (decoded as Record<string, unknown>).solar
					: undefined
		// solar 0.2 writes its version as 3 bytes, like solc; later builds write a string such as
		// `0.3.0-dev+commit.a2b44354`.
		if (typeof solar === 'string' && solar.length > 0) return solar
		if (!(solar instanceof Uint8Array) || solar.length !== 3) return null
		return Array.from(solar).join('.')
	} catch {
		return null
	}
}

/**
 * Whether two decoded CBOR values have the same structure: maps with the same keys, arrays of the
 * same length, byte strings of the same length and scalars of the same type. Values may differ,
 * as hashes and compiler versions do between builds of the same code.
 */
function sameCborShape(a: unknown, b: unknown): boolean {
	if (a instanceof Uint8Array || b instanceof Uint8Array)
		return (
			a instanceof Uint8Array &&
			b instanceof Uint8Array &&
			a.length === b.length
		)
	if (Array.isArray(a) || Array.isArray(b))
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((value, index) => sameCborShape(value, b[index]))
		)
	if (a instanceof Map || b instanceof Map) {
		if (!(a instanceof Map && b instanceof Map) || a.size !== b.size)
			return false
		for (const [key, value] of a) {
			if (!b.has(key) || !sameCborShape(value, b.get(key))) return false
		}
		return true
	}
	if (
		a !== null &&
		b !== null &&
		typeof a === 'object' &&
		typeof b === 'object'
	) {
		const aRecord = a as Record<string, unknown>
		const bRecord = b as Record<string, unknown>
		const keys = Object.keys(aRecord)
		return (
			keys.length === Object.keys(bRecord).length &&
			keys.every(
				(key) =>
					Object.hasOwn(bRecord, key) &&
					sameCborShape(aRecord[key], bRecord[key]),
			)
		)
	}
	return typeof a === typeof b && (a === null) === (b === null)
}

/**
 * Whether deployed auxdata is the compiled auxdata with only its hash contents changed.
 */
function isSameAuxdataShape(onchain: string, recompiled: string): boolean {
	if (onchain.length !== recompiled.length) return false
	try {
		return sameCborShape(
			CBOR.decode(Hex.toBytes(`0x${onchain}`)),
			CBOR.decode(Hex.toBytes(`0x${recompiled}`)),
		)
	} catch {
		return false
	}
}

/**
 * Attempts to decode the auxdata to verify if it's CBOR-encoded.
 */
function isCborEncoded(auxdata: string): boolean {
	try {
		CBOR.decode(Hex.toBytes(`0x${auxdata}`))
		return true
	} catch {
		return false
	}
}

/**
 * Decodes Vyper CBOR auxdata and returns parsed metadata.
 */
export function decodeVyperAuxdata(
	bytecode: string,
	auxdataStyle: AuxdataStyle,
): VyperDecodedAuxdata {
	const { auxdata } = splitAuxdata(bytecode, auxdataStyle)
	if (!auxdata) throw new Error('Auxdata is not in the bytecode')

	const cborDecodedObject = CBOR.decode(Hex.toBytes(`0x${auxdata}`)) as unknown

	if (auxdataStyle === AuxdataStyle.VYPER) {
		// Vyper >= 0.3.10 stores auxdata as an array
		if (Array.isArray(cborDecodedObject)) {
			const lastElement = cborDecodedObject.at(-1) as { vyper: number[] }
			const compilerVersion = lastElement.vyper.join('.')

			if (semver.gte(compilerVersion, '0.4.1')) {
				// >= 0.4.1: [integrity, runtimeSize, dataSizes, immutableSize, {vyper: [v]}]
				return {
					integrity: cborDecodedObject[0] as string,
					runtimeSize: cborDecodedObject[1] as number,
					dataSizes: cborDecodedObject[2] as number[],
					immutableSize: cborDecodedObject[3] as number,
					vyperVersion: compilerVersion,
				}
			}
			// >= 0.3.10: [runtimeSize, dataSizes, immutableSize, {vyper: [v]}]
			return {
				runtimeSize: cborDecodedObject[0] as number,
				dataSizes: cborDecodedObject[1] as number[],
				immutableSize: cborDecodedObject[2] as number,
				vyperVersion: compilerVersion,
			}
		}
		throw new Error('Invalid Vyper auxdata format for version >= 0.3.10')
	}

	// Vyper < 0.3.10: just {vyper: [0, 3, 8]}
	const decoded = cborDecodedObject as { vyper?: number[] } | null
	if (decoded?.vyper) return { vyperVersion: decoded.vyper.join('.') }

	throw new Error('Invalid Vyper auxdata format')
}

/**
 * Computes immutable references for Vyper contracts.
 * Vyper appends immutables at the end of runtime bytecode (unlike Solidity which has fixed offsets).
 */
export function getVyperImmutableReferences(
	compilerVersion: string,
	creationBytecode: string,
	runtimeBytecode: string,
): ImmutableReferences {
	const auxdataStyle = getVyperAuxdataStyle(compilerVersion)

	// Only Vyper >= 0.3.10 has immutable size in auxdata
	if (auxdataStyle !== AuxdataStyle.VYPER) return {}

	try {
		const decoded = decodeVyperAuxdata(creationBytecode, auxdataStyle)
		if (decoded.immutableSize && decoded.immutableSize > 0) {
			const runtimeLength = runtimeBytecode.startsWith('0x')
				? (runtimeBytecode.length - 2) / 2
				: runtimeBytecode.length / 2
			return {
				'0': [
					{
						length: decoded.immutableSize,
						start: runtimeLength,
					},
				],
			}
		}
	} catch {
		// Cannot decode auxdata, return empty
	}

	return {}
}

/**
 * Check if bytecode has CBOR auxdata with a content hash.
 * Solidity stores content hashes under ipfs/bzzr keys. Newer Vyper versions
 * store an integrity hash as the first CBOR array entry.
 */
export function hasContentHash(
	bytecode: string,
	auxdataStyle: AuxdataStyle = AuxdataStyle.SOLIDITY,
): boolean {
	const { auxdata } = splitAuxdata(bytecode, auxdataStyle)
	if (!auxdata) return false

	try {
		const decoded = CBOR.decode(Hex.toBytes(`0x${auxdata}`)) as unknown
		if (decoded instanceof Map) {
			return decoded.has('ipfs') || decoded.has('bzzr0') || decoded.has('bzzr1')
		}
		if (typeof decoded === 'object' && decoded !== null) {
			if (Array.isArray(decoded)) {
				return (
					auxdataStyle === AuxdataStyle.VYPER && typeof decoded[0] === 'string'
				)
			}

			return (
				Object.hasOwn(decoded, 'ipfs') ||
				Object.hasOwn(decoded, 'bzzr0') ||
				Object.hasOwn(decoded, 'bzzr1')
			)
		}
	} catch {
		// Fall back to marker checks below.
	}

	// Look for IPFS marker: "ipfs" in CBOR = 6469706673.
	// Look for bzzr0/bzzr1 markers by their ASCII hex encodings.
	const lower = auxdata.toLowerCase()
	return (
		lower.includes('6970667358') || // ipfs
		lower.includes('627a7a7230') || // bzzr0
		lower.includes('627a7a7231') // bzzr1
	)
}

// ============================================================================
// Library Placeholder Handling
// ============================================================================

/**
 * Library placeholders in unlinked bytecode look like:
 * - Post v0.5.0: __$<keccak256(fqn).slice(0,34)>$__
 * - Pre v0.5.0: __<fqn padded to 36 chars>__
 * - Zeroed: 0x0000000000000000000000000000000000000000 (40 zeros)
 */
export function extractLibrariesTransformation(
	recompiledBytecode: string,
	onchainBytecode: string,
	linkReferences?: LinkReferences,
): {
	populatedBytecode: string
	transformations: Transformation[]
	transformationValues: TransformationValues
	libraryMap: Record<string, string>
} {
	const transformations: Transformation[] = []
	const transformationValues: TransformationValues = {}
	const libraryMap: Record<string, string> = {}

	if (!linkReferences || Object.keys(linkReferences).length === 0) {
		return {
			populatedBytecode: recompiledBytecode,
			transformations,
			transformationValues,
			libraryMap,
		}
	}

	let populatedBytecode = recompiledBytecode

	for (const file of Object.keys(linkReferences)) {
		const fileRefs = linkReferences[file]
		if (!fileRefs) continue

		for (const lib of Object.keys(fileRefs)) {
			const libRefs = fileRefs[lib]
			if (!libRefs) continue

			const fqn = `${file}:${lib}` // Fully Qualified Name

			for (const ref of libRefs) {
				const { start, length } = ref
				const strStart = start * 2 + 2 // Each byte = 2 hex chars, +2 for 0x
				const strLength = length * 2

				const placeholder = populatedBytecode.slice(
					strStart,
					strStart + strLength,
				)

				// Calculate expected placeholders
				const fqnHash = Hash.keccak256(Hex.fromString(fqn))
				const postV050Placeholder = `__$${fqnHash.slice(2, 36)}$__`
				const trimmedFQN = fqn.slice(0, 36)
				const preV050Placeholder = `__${trimmedFQN.padEnd(38, '_')}`
				const zeroedPlaceholder = '0'.repeat(40)

				// Validate placeholder matches expected format
				if (
					placeholder !== postV050Placeholder &&
					placeholder !== preV050Placeholder &&
					placeholder !== zeroedPlaceholder
				) {
					throw new Error(
						`Library placeholder mismatch for ${fqn}: got ${placeholder}`,
					)
				}

				// Extract actual library address from onchain bytecode
				const actualAddress = onchainBytecode.slice(
					strStart,
					strStart + strLength,
				)
				// Every reference to one library must link the same address.
				const linked = libraryMap[fqn]
				if (
					linked !== undefined &&
					linked.toLowerCase() !== `0x${actualAddress}`.toLowerCase()
				)
					throw new Error(`Library ${fqn} is linked at conflicting addresses`)
				libraryMap[fqn] = `0x${actualAddress}`

				// Replace placeholder with actual address
				populatedBytecode =
					populatedBytecode.slice(0, strStart) +
					actualAddress +
					populatedBytecode.slice(strStart + strLength)

				transformations.push({
					type: 'replace',
					reason: 'library',
					offset: start,
					id: fqn,
				})

				transformationValues.libraries ??= {}
				transformationValues.libraries[fqn] = `0x${actualAddress}`
			}
		}
	}

	return {
		populatedBytecode,
		transformations,
		transformationValues,
		libraryMap,
	}
}

// ============================================================================
// Immutable Variable Handling
// ============================================================================

/**
 * Immutable variables are replaced with zeros in compiled bytecode.
 * We need to extract their actual values from onchain bytecode and
 * replace the zeros with those values for matching.
 *
 * For Solidity: immutables are at fixed offsets, we replace zeros with actual values.
 * For Vyper: immutables are appended at the end of runtime bytecode, we insert them.
 */
export function extractImmutablesTransformation(
	recompiledBytecode: string,
	onchainBytecode: string,
	immutableReferences?: ImmutableReferences,
	auxdataStyle: AuxdataStyle = AuxdataStyle.SOLIDITY,
): {
	populatedBytecode: string
	transformations: Transformation[]
	transformationValues: TransformationValues
} {
	const transformations: Transformation[] = []
	const transformationValues: TransformationValues = {}

	if (!immutableReferences || Object.keys(immutableReferences).length === 0) {
		return {
			populatedBytecode: recompiledBytecode,
			transformations,
			transformationValues,
		}
	}

	// Remove 0x prefix for manipulation
	let bytecodeNoPrefix = recompiledBytecode.startsWith('0x')
		? recompiledBytecode.slice(2)
		: recompiledBytecode
	const onchainNoPrefix = onchainBytecode.startsWith('0x')
		? onchainBytecode.slice(2)
		: onchainBytecode

	const isVyper =
		auxdataStyle === AuxdataStyle.VYPER ||
		auxdataStyle === AuxdataStyle.VYPER_LT_0_3_10 ||
		auxdataStyle === AuxdataStyle.VYPER_LT_0_3_5

	for (const astId of Object.keys(immutableReferences)) {
		const refs = immutableReferences[astId]
		if (!refs) continue

		for (const ref of refs) {
			const { start, length } = ref
			const strStart = start * 2
			const strLength = length * 2

			// Extract immutable value from onchain bytecode
			const immutableValue = onchainNoPrefix.slice(
				strStart,
				strStart + strLength,
			)

			if (isVyper) {
				// Vyper: immutables are appended at the end, insert them
				bytecodeNoPrefix += immutableValue

				transformations.push({
					type: 'insert',
					reason: 'immutable',
					offset: start,
					id: astId,
				})
			} else {
				// Solidity: immutables are at fixed offsets, replace zeros with actual value
				bytecodeNoPrefix =
					bytecodeNoPrefix.slice(0, strStart) +
					immutableValue +
					bytecodeNoPrefix.slice(strStart + strLength)

				transformations.push({
					type: 'replace',
					reason: 'immutable',
					offset: start,
					id: astId,
				})
			}

			transformationValues.immutables ??= {}
			transformationValues.immutables[astId] = `0x${immutableValue}`
		}
	}

	return {
		populatedBytecode: `0x${bytecodeNoPrefix}`,
		transformations,
		transformationValues,
	}
}

// ============================================================================
// Call Protection Handling (for Libraries)
// ============================================================================

/**
 * Libraries deployed as standalone contracts have "call protection"
 * at the start: PUSH20 followed by the library address (20 bytes of zeros in compiled).
 * Format: 0x73 + 20 bytes (address) at position 0
 */
export function extractCallProtectionTransformation(
	recompiledBytecode: string,
	onchainBytecode: string,
): {
	populatedBytecode: string
	transformations: Transformation[]
	transformationValues: TransformationValues
} {
	const transformations: Transformation[] = []
	const transformationValues: TransformationValues = {}

	// PUSH20 opcode (0x73) followed by 20 zero bytes
	const callProtectionPlaceholder = `0x73${'00'.repeat(20)}`

	if (
		recompiledBytecode.toLowerCase().startsWith(callProtectionPlaceholder) &&
		onchainBytecode.slice(0, 4).toLowerCase() === '0x73' &&
		onchainBytecode.length >= callProtectionPlaceholder.length
	) {
		const actualAddress = onchainBytecode.slice(
			4,
			callProtectionPlaceholder.length,
		)

		transformations.push({
			type: 'replace',
			reason: 'callProtection',
			offset: 1, // After the PUSH20 opcode
		})
		transformationValues.callProtection = `0x${actualAddress}`

		const populatedBytecode =
			recompiledBytecode.slice(0, 4) +
			actualAddress +
			recompiledBytecode.slice(callProtectionPlaceholder.length)

		return { populatedBytecode, transformations, transformationValues }
	}

	return {
		populatedBytecode: recompiledBytecode,
		transformations,
		transformationValues,
	}
}

// ============================================================================
// Constructor Arguments Handling
// ============================================================================

/**
 * Constructor arguments are ABI-encoded and appended to creation bytecode.
 * To match, we extract them from the difference in bytecode lengths.
 * `valid` is false when trailing bytes exist that the constructor ABI does not
 * account for (no constructor inputs, or bytes that do not re-encode identically),
 * which must fail a creation match as Sourcify does.
 */
export function extractConstructorArgumentsTransformation(
	recompiledCreationBytecode: string,
	onchainCreationBytecode: string,
	abi: {
		type: string
		inputs?: { type: string; name?: string }[]
	}[],
): {
	populatedBytecode: string
	transformations: Transformation[]
	transformationValues: TransformationValues
	constructorArguments: string | null
	valid: boolean
} {
	const transformations: Transformation[] = []
	const transformationValues: TransformationValues = {}

	// If lengths are equal, no constructor arguments: valid only for a constructor without inputs,
	// since every ABI input encodes to at least one 32-byte word.
	if (onchainCreationBytecode.length === recompiledCreationBytecode.length) {
		const inputs = abi.find((item) => item.type === 'constructor')?.inputs
		return {
			populatedBytecode: recompiledCreationBytecode,
			transformations,
			transformationValues,
			constructorArguments: null,
			valid: !inputs || inputs.length === 0,
		}
	}

	// Extract potential constructor arguments
	const argsHex = onchainCreationBytecode.slice(
		recompiledCreationBytecode.length,
	)
	const constructorArguments = `0x${argsHex}` as const

	// Find constructor in ABI
	const constructorAbi = abi.find((item) => item.type === 'constructor')
	if (!constructorAbi?.inputs || constructorAbi.inputs.length === 0) {
		// No constructor params expected but we have extra bytes: the creation input
		// carries data the compiled contract does not account for.
		return {
			populatedBytecode: recompiledCreationBytecode,
			transformations,
			transformationValues,
			constructorArguments,
			valid: false,
		}
	}

	// Validate by decoding and re-encoding
	try {
		// The full inputs, so tuple and tuple-array parameters keep their components. Strings are
		// checked as bytes, which share their ABI layout, since decoding a string drops NUL bytes.
		const inputs = constructorAbi.inputs.map(stringsAsBytes)
		// Reject non-canonical layouts (aliased or out-of-order tails) before decoding, so decoding
		// work stays proportional to the argument size.
		if (!hasCanonicalLayout(inputs, Hex.toBytes(constructorArguments)))
			throw new Error('Constructor arguments are not canonically encoded')
		const paramTypes = inputs as unknown as AbiParameters.AbiParameters

		const decoded = AbiParameters.decode(paramTypes, constructorArguments)
		const reencoded = AbiParameters.encode(paramTypes, decoded)

		if (reencoded.toLowerCase() !== constructorArguments.toLowerCase()) {
			throw new Error('Constructor arguments mismatch after re-encoding')
		}

		transformations.push({
			type: 'insert',
			reason: 'constructorArguments',
			offset: (recompiledCreationBytecode.length - 2) / 2, // Offset in bytes
		})
		transformationValues.constructorArguments = constructorArguments

		return {
			populatedBytecode: recompiledCreationBytecode,
			transformations,
			transformationValues,
			constructorArguments,
			valid: true,
		}
	} catch {
		// Failed to decode/validate constructor arguments
		return {
			populatedBytecode: recompiledCreationBytecode,
			transformations,
			transformationValues,
			constructorArguments,
			valid: false,
		}
	}
}

type AbiInput = { type: string; name?: string; components?: AbiInput[] }

const WORD = 32

/** The element type and length (null for a dynamic array) of an array type, or null. */
function arrayType(
	input: AbiInput,
): { element: AbiInput; length: number | null } | null {
	const match = /^(.*)\[(\d*)\]$/.exec(input.type)
	if (!match) return null
	return {
		element: { ...input, type: match[1] ?? '' },
		length: match[2] ? Number(match[2]) : null,
	}
}

function isDynamic(input: AbiInput): boolean {
	if (input.type === 'bytes' || input.type === 'string') return true
	const array = arrayType(input)
	if (array) return array.length === null || isDynamic(array.element)
	if (input.type === 'tuple')
		return (input.components ?? []).some((component) => isDynamic(component))
	return false
}

function staticSize(input: AbiInput): number {
	const array = arrayType(input)
	if (array) return (array.length ?? 0) * staticSize(array.element)
	if (input.type === 'tuple')
		return (input.components ?? []).reduce(
			(size, component) => size + staticSize(component),
			0,
		)
	return WORD
}

/**
 * Whether `data` is the canonical ABI encoding layout of `inputs`: every dynamic offset points at
 * the next tail in order, no tail overlaps another, and nothing trails. Values are not decoded.
 */
function hasCanonicalLayout(inputs: AbiInput[], data: Uint8Array): boolean {
	const readLength = (position: number): number | null => {
		if (position + WORD > data.length) return null
		let value = 0
		for (let i = position; i < position + WORD; i++) {
			const byte = data[i] ?? 0
			if (i < position + WORD - 6 && byte !== 0) return null
			value = value * 256 + byte
		}
		return value
	}

	// Returns the bytes a sequence encoding starting at `base` spans, or null when not canonical.
	const sequence = (items: AbiInput[], base: number): number | null => {
		let head = 0
		for (const item of items) head += isDynamic(item) ? WORD : staticSize(item)
		let cursor = base + head
		if (cursor > data.length) return null
		let position = base
		for (const item of items) {
			if (!isDynamic(item)) {
				position += staticSize(item)
				continue
			}
			if (readLength(position) !== cursor - base) return null
			const size = tail(item, cursor)
			if (size === null) return null
			cursor += size
			position += WORD
		}
		return cursor - base
	}

	const tail = (item: AbiInput, position: number): number | null => {
		if (item.type === 'bytes' || item.type === 'string') {
			const length = readLength(position)
			if (length === null) return null
			const size = WORD + Math.ceil(length / WORD) * WORD
			return position + size <= data.length ? size : null
		}
		const array = arrayType(item)
		if (array) {
			let count = array.length
			let start = position
			let prefix = 0
			if (count === null) {
				count = readLength(position)
				// Each element takes at least one word, which bounds the count by the input size.
				if (count === null || count * WORD > data.length - position - WORD)
					return count === 0 ? WORD : null
				start += WORD
				prefix = WORD
			}
			const size = sequence(Array(count).fill(array.element), start)
			return size === null ? null : prefix + size
		}
		return sequence(item.components ?? [], position)
	}

	return sequence(inputs, 0) === data.length
}

/**
 * The types alone, recursively through tuple components, with string (and string array) types
 * replaced by bytes. Names are dropped so field names such as __proto__ never affect decoding.
 */
function stringsAsBytes(input: AbiInput): AbiInput {
	return {
		type: input.type.replace(/^string(?=$|\[)/, 'bytes'),
		...(input.components
			? { components: input.components.map(stringsAsBytes) }
			: {}),
	}
}

// ============================================================================
// CBOR Auxdata Transformation
// ============================================================================

/**
 * Replace CBOR auxdata sections in recompiled bytecode with values from onchain.
 * This allows partial matching when only metadata differs.
 */
export function extractAuxdataTransformation(
	recompiledBytecode: string,
	onchainBytecode: string,
	cborAuxdataPositions?: CborAuxdataPositions,
): {
	populatedBytecode: string
	transformations: Transformation[]
	transformationValues: TransformationValues
} {
	const transformations: Transformation[] = []
	const transformationValues: TransformationValues = {}

	if (!cborAuxdataPositions || Object.keys(cborAuxdataPositions).length === 0) {
		return {
			populatedBytecode: recompiledBytecode,
			transformations,
			transformationValues,
		}
	}

	let populatedBytecode = recompiledBytecode

	for (const [id, auxdata] of Object.entries(cborAuxdataPositions)) {
		const { offset, value } = auxdata
		const strStart = offset * 2 + 2 // +2 for 0x
		const strEnd = strStart + value.length - 2 // -2 because value includes 0x

		// Get corresponding section from onchain bytecode
		const onchainAuxdata = onchainBytecode.slice(strStart, strEnd)

		if (onchainAuxdata.length === 0) {
			// Onchain bytecode might have auxdata disabled (has 0xff terminator)
			// Remove the auxdata section entirely
			populatedBytecode =
				populatedBytecode.slice(0, strStart - 2) +
				populatedBytecode.slice(strEnd)
		} else {
			// Replace with onchain auxdata
			populatedBytecode =
				populatedBytecode.slice(0, strStart) +
				onchainAuxdata +
				populatedBytecode.slice(strEnd)
		}

		transformations.push({
			type: 'replace',
			reason: 'cborAuxdata',
			offset,
			id,
		})

		transformationValues.cborAuxdata ??= {}
		transformationValues.cborAuxdata[id] = `0x${onchainAuxdata}`
	}

	return {
		populatedBytecode,
		transformations,
		transformationValues,
	}
}

// ============================================================================
// Main Bytecode Matching
// ============================================================================

export interface MatchBytecodeOptions {
	onchainBytecode: string
	recompiledBytecode: string
	isCreation: boolean
	/** Required when matching a deployed library's call-protection address. */
	deploymentAddress?: string
	linkReferences?: LinkReferences
	immutableReferences?: ImmutableReferences
	cborAuxdataPositions?: CborAuxdataPositions
	auxdataStyle?: AuxdataStyle
	abi?: {
		type: string
		inputs?: { type: string; name?: string }[]
	}[]
}

/**
 * Main function to match recompiled bytecode against onchain bytecode.
 * Handles libraries, immutables, call protection, constructor args, and metadata.
 */
export function matchBytecode(
	options: MatchBytecodeOptions,
): BytecodeMatchResult {
	const {
		onchainBytecode,
		recompiledBytecode,
		isCreation,
		deploymentAddress,
		linkReferences,
		immutableReferences,
		cborAuxdataPositions,
		auxdataStyle = AuxdataStyle.SOLIDITY,
		abi,
	} = options

	// Interfaces and abstract contracts compile to empty bytecode: there is nothing to verify.
	if (recompiledBytecode.replace(/^0x/i, '') === '') {
		return {
			match: null,
			transformations: [],
			transformationValues: {},
			message: 'Compiled contract has no bytecode to verify',
		}
	}

	const allTransformations: Transformation[] = []
	const allTransformationValues: TransformationValues = {}
	let populatedBytecode = recompiledBytecode
	let libraryMap: Record<string, string> = {}

	// 1. Handle call protection (runtime only, for libraries)
	if (!isCreation) {
		const callProtectionResult = extractCallProtectionTransformation(
			populatedBytecode,
			onchainBytecode,
		)
		if (
			callProtectionResult.transformations.length > 0 &&
			callProtectionResult.transformationValues.callProtection?.toLowerCase() !==
				deploymentAddress?.toLowerCase()
		) {
			return {
				match: null,
				transformations: [],
				transformationValues: {},
				message:
					'Library call protection address does not match deployment address',
			}
		}
		populatedBytecode = callProtectionResult.populatedBytecode
		allTransformations.push(...callProtectionResult.transformations)
		Object.assign(
			allTransformationValues,
			callProtectionResult.transformationValues,
		)
	}

	// 2. Handle immutables (runtime only)
	if (!isCreation && immutableReferences) {
		const immutablesResult = extractImmutablesTransformation(
			populatedBytecode,
			onchainBytecode,
			immutableReferences,
			auxdataStyle,
		)
		populatedBytecode = immutablesResult.populatedBytecode
		allTransformations.push(...immutablesResult.transformations)
		Object.assign(
			allTransformationValues,
			immutablesResult.transformationValues,
		)
	}

	// 3. Handle library placeholders (both creation and runtime)
	if (linkReferences) {
		let librariesResult: ReturnType<typeof extractLibrariesTransformation>
		try {
			librariesResult = extractLibrariesTransformation(
				populatedBytecode,
				onchainBytecode,
				linkReferences,
			)
		} catch (error) {
			return {
				...noMatch(),
				message: error instanceof Error ? error.message : String(error),
			}
		}
		populatedBytecode = librariesResult.populatedBytecode
		allTransformations.push(...librariesResult.transformations)
		Object.assign(allTransformationValues, librariesResult.transformationValues)
		libraryMap = librariesResult.libraryMap
	}

	// 4. Check for direct match
	const doBytecodesMatch = isCreation
		? onchainBytecode.toLowerCase().startsWith(populatedBytecode.toLowerCase())
		: populatedBytecode.toLowerCase() === onchainBytecode.toLowerCase()

	if (doBytecodesMatch) {
		// Check if this is a "perfect" match (has valid content hash) or "partial" (no hash)
		const isPerfect = hasContentHash(recompiledBytecode, auxdataStyle)

		// For creation bytecode, the remaining input must be the ABI-encoded constructor arguments
		if (isCreation) {
			const constructorResult = extractConstructorArgumentsTransformation(
				populatedBytecode,
				onchainBytecode,
				abi ?? [],
			)
			if (!constructorResult.valid) return constructorArgumentsMismatch()
			allTransformations.push(...constructorResult.transformations)
			Object.assign(
				allTransformationValues,
				constructorResult.transformationValues,
			)
		}

		return {
			match: isPerfect ? 'exact_match' : 'match',
			transformations: allTransformations,
			transformationValues: allTransformationValues,
			libraryMap: Object.keys(libraryMap).length > 0 ? libraryMap : undefined,
		}
	}

	// 5. Try matching without auxdata (partial match)
	if (isCreation)
		return matchCreationIgnoringAuxdata({
			onchainBytecode,
			populatedBytecode,
			auxdataStyle,
			abi,
			transformations: allTransformations,
			transformationValues: allTransformationValues,
			libraryMap,
		})

	const recompiledSplit = splitAuxdata(populatedBytecode, auxdataStyle)
	const onchainSplit = splitAuxdata(onchainBytecode, auxdataStyle)

	// Strip the onchain auxdata only when the compiler output carries auxdata of its own and
	// executable code remains, so trailing bytes that merely decode as CBOR are never ignored.
	// Deployed code must also carry auxdata of the compiled shape: the metadata hash may differ,
	// but any other tail is code the recompilation does not account for.
	const canIgnoreAuxdata =
		recompiledSplit.auxdata !== null &&
		onchainSplit.auxdata !== null &&
		recompiledSplit.executionBytecode.replace(/^0x/i, '') !== '' &&
		(isCreation ||
			isSameAuxdataShape(onchainSplit.auxdata, recompiledSplit.auxdata))

	const executionMatch =
		canIgnoreAuxdata &&
		recompiledSplit.executionBytecode.toLowerCase() ===
			onchainSplit.executionBytecode.toLowerCase()

	if (executionMatch) {
		// Handle CBOR auxdata positions if provided
		if (cborAuxdataPositions) {
			const auxdataResult = extractAuxdataTransformation(
				populatedBytecode,
				onchainBytecode,
				cborAuxdataPositions,
			)
			allTransformations.push(...auxdataResult.transformations)
			Object.assign(allTransformationValues, auxdataResult.transformationValues)
		}

		return {
			match: 'match',
			transformations: allTransformations,
			transformationValues: allTransformationValues,
			libraryMap: Object.keys(libraryMap).length > 0 ? libraryMap : undefined,
		}
	}

	// No match found
	return noMatch()
}

function noMatch(): BytecodeMatchResult {
	return {
		match: null,
		transformations: [],
		transformationValues: {},
		message: 'Bytecodes do not match after all transformations',
	}
}

function constructorArgumentsMismatch(): BytecodeMatchResult {
	return {
		match: null,
		transformations: [],
		transformationValues: {},
		message:
			'Creation input after the compiled bytecode is not ABI-encoded constructor arguments',
	}
}

/**
 * Partial creation match: the onchain creation input must start with the recompiled
 * creation bytecode minus its trailing auxdata, carry well-formed auxdata of the same
 * length in its place, and end with ABI-encoded constructor arguments.
 */
function matchCreationIgnoringAuxdata(options: {
	onchainBytecode: string
	populatedBytecode: string
	auxdataStyle: AuxdataStyle
	abi: MatchBytecodeOptions['abi']
	transformations: Transformation[]
	transformationValues: TransformationValues
	libraryMap: Record<string, string>
}): BytecodeMatchResult {
	const { onchainBytecode, populatedBytecode, auxdataStyle, abi, libraryMap } =
		options
	const recompiledSplit = splitAuxdata(populatedBytecode, auxdataStyle)
	if (
		recompiledSplit.auxdata === null ||
		recompiledSplit.executionBytecode.replace(/^0x/i, '') === '' ||
		onchainBytecode.length < populatedBytecode.length
	)
		return noMatch()

	// The onchain counterpart of the recompiled bytecode, auxdata included, before the arguments.
	const onchainCompiledPart = onchainBytecode.slice(0, populatedBytecode.length)
	const onchainSplit = splitAuxdata(onchainCompiledPart, auxdataStyle)
	if (
		onchainSplit.auxdata === null ||
		onchainSplit.executionBytecode.toLowerCase() !==
			recompiledSplit.executionBytecode.toLowerCase()
	)
		return noMatch()

	const constructorResult = extractConstructorArgumentsTransformation(
		populatedBytecode,
		onchainBytecode,
		abi ?? [],
	)
	if (!constructorResult.valid) return constructorArgumentsMismatch()

	const auxdataOffset = (recompiledSplit.executionBytecode.length - 2) / 2
	const transformations: Transformation[] = [
		...options.transformations,
		{ type: 'replace', reason: 'cborAuxdata', offset: auxdataOffset, id: '1' },
		...constructorResult.transformations,
	]
	const transformationValues: TransformationValues = {
		...options.transformationValues,
		...constructorResult.transformationValues,
		cborAuxdata: {
			...options.transformationValues.cborAuxdata,
			'1': `0x${onchainCompiledPart.slice(recompiledSplit.executionBytecode.length)}`,
		},
	}

	return {
		match: 'match',
		transformations,
		transformationValues,
		libraryMap: Object.keys(libraryMap).length > 0 ? libraryMap : undefined,
	}
}
