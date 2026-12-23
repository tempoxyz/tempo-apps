import type * as Hex from 'ox/Hex'
import * as OxHex from 'ox/Hex'

const decoder = new TextDecoder('utf-8', { fatal: true })
const mppAttributionPrefix = '0xef1ed712'

/** Returns true when text has C0/C1 control or Unicode text-direction characters. */
export function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index)
		if (
			(code >= 0x00 && code <= 0x1f) ||
			(code >= 0x7f && code <= 0x9f) ||
			code === 0x061c ||
			code === 0x200e ||
			code === 0x200f ||
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069)
		)
			return true
	}

	return false
}

/**
 * Decodes TransferWithMemo bytes for UI display.
 * Returns undefined for empty/binary payloads to avoid rendering gibberish.
 */
export function decodeMemoForDisplay(memo: Hex.Hex): string | undefined {
	if (isMppAttributionMemo(memo)) return undefined

	const bytes = OxHex.toBytes(memo)
	const displayBytes = bytes.filter((byte) => byte !== 0)

	if (displayBytes.length === 0) return undefined

	let decoded: string
	try {
		decoded = decoder.decode(displayBytes)
	} catch {
		return undefined
	}

	const normalized = decoded.replace(/\s+/g, ' ').trim()
	if (!normalized) return undefined

	if (hasControlCharacter(normalized)) return undefined

	return normalized
}

/** Returns true when a memo uses the MPP attribution memo format. */
export function isMppAttributionMemo(memo: Hex.Hex): boolean {
	return (
		OxHex.size(memo) === 32 &&
		memo.toLowerCase().startsWith(mppAttributionPrefix)
	)
}
