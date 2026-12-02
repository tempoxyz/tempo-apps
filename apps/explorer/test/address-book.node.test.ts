import { describe, expect, it } from 'vitest'
import { Addresses } from 'viem/tempo'
import {
	addressBook,
	getAddressBookEntry,
	getAddressLabel,
} from '#lib/domain/address-book.ts'

describe('address book', () => {
	it('names system contracts and precompiles, case-insensitively', () => {
		expect(getAddressLabel(Addresses.feeManager)).toBe('Fee Manager')
		expect(getAddressLabel(Addresses.stablecoinDex)).toBe('Stablecoin Exchange')
		expect(getAddressLabel(Addresses.accountKeychain)).toBe('Account Keychain')
		expect(getAddressLabel('0xFEEC000000000000000000000000000000000000')).toBe(
			'Fee Manager',
		)
		expect(getAddressLabel('0x0000000000000000000000000000000000000001')).toBe(
			'ecRecover',
		)
	})

	it('names pathUSD and the Tempo API fee payer', () => {
		expect(getAddressLabel(Addresses.pathUsd)).toBe('pathUSD')
		expect(getAddressLabel('0x58AA7CE42E1D13B2919E2AC7E006C4FBC171442C')).toBe(
			'Tempo API Fee Payer',
		)
	})

	it('leaves other TIP-20 tokens to their own names', () => {
		expect(
			getAddressLabel('0x20c0000000000000000000000000000000000001'),
		).toBeUndefined()
	})

	it('names zone portals by zone', () => {
		expect(getAddressLabel('0x5ad0000000000000000000000000000000000007')).toBe(
			'Zone 7 Portal',
		)
		expect(getAddressBookEntry(undefined)).toBeUndefined()
	})

	it('leaves unknown addresses unlabeled', () => {
		expect(
			getAddressLabel('0x1234567890123456789012345678901234567890'),
		).toBeUndefined()
	})

	it('keys every entry by its lowercase address', () => {
		for (const [key, entry] of addressBook) {
			expect(key).toBe(entry.address.toLowerCase())
			expect(entry.name.length).toBeGreaterThan(0)
		}
	})
})
