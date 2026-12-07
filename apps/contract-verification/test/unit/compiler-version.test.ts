import { describe, expect, it } from 'vitest'
import {
	cleanSolcVersion,
	parseSolarVersion,
	findDownloadableSolarBuild,
	findPinnedSolarBuild,
	findVyperDownload,
} from '../../container/compiler.ts'

describe('cleanSolcVersion', () => {
	it('accepts version without prefix', () => {
		expect(cleanSolcVersion('0.8.19+commit.7dd6d404')).toBe(
			'0.8.19+commit.7dd6d404',
		)
	})

	it('strips v prefix', () => {
		expect(cleanSolcVersion('v0.8.19+commit.7dd6d404')).toBe(
			'0.8.19+commit.7dd6d404',
		)
	})

	it('accepts version without commit hash', () => {
		expect(cleanSolcVersion('0.8.26')).toBe('0.8.26')
	})

	it('strips v prefix from version without commit hash', () => {
		expect(cleanSolcVersion('v0.8.26')).toBe('0.8.26')
	})

	it('throws on invalid version', () => {
		expect(() => cleanSolcVersion('invalid')).toThrow(
			'Unsupported compilerVersion',
		)
	})
})

describe('parseSolarVersion', () => {
	it('parses the version solar reports as a solc wrapper', () => {
		expect(parseSolarVersion('0.8.36+commit.d83529b.solar.0.2.0')).toEqual({
			solcVersion: '0.8.36',
			commit: 'd83529b',
			solarVersion: '0.2.0',
		})
	})

	it('parses releases and the development build Foundry bundles', () => {
		expect(parseSolarVersion('0.8.38+commit.e7a91fc7.solar.0.3.0')).toEqual({
			solcVersion: '0.8.38',
			commit: 'e7a91fc7',
			solarVersion: '0.3.0',
		})
		expect(parseSolarVersion('0.8.38+commit.a2b44354.solar.0.3.0-dev')).toEqual(
			{
				solcVersion: '0.8.38',
				commit: 'a2b44354',
				solarVersion: '0.3.0-dev',
			},
		)
	})

	it('returns null for solc versions', () => {
		expect(parseSolarVersion('0.8.36+commit.1835d247')).toBeNull()
		expect(parseSolarVersion('0.8.26')).toBeNull()
		expect(parseSolarVersion('0.2.0')).toBeNull()
	})
})

describe('findPinnedSolarBuild', () => {
	const builds = [
		{ rev: 'd83529bcb2f8a911607e43ba4bb2e316d9ac78a4', version: '0.2.0' },
		{ rev: 'a1f81d071a85b2f6c36cd67fb2fd9d4503477169', version: '0.2.0' },
	]

	it('resolves an abbreviated commit to its pinned full revision', () => {
		expect(
			findPinnedSolarBuild('0.8.36+commit.d83529b.solar.0.2.0', builds),
		).toMatchObject({
			rev: 'd83529bcb2f8a911607e43ba4bb2e316d9ac78a4',
			solcVersion: '0.8.36',
		})
	})

	it('pins the build Earn uses', () => {
		expect(findPinnedSolarBuild('0.8.36+commit.d83529b.solar.0.2.0')?.rev).toBe(
			'd83529bcb2f8a911607e43ba4bb2e316d9ac78a4',
		)
	})

	it('leaves releases and other commits to be downloaded', () => {
		expect(
			findPinnedSolarBuild('0.8.36+commit.0123456.solar.0.2.0', builds),
		).toBeNull()
		expect(
			findPinnedSolarBuild('0.8.38+commit.e7a91fc7.solar.0.3.0', builds),
		).toBeNull()
		expect(
			findPinnedSolarBuild('0.8.38+commit.a2b44354.solar.0.3.0-dev', builds),
		).toBeNull()
	})

	it('does not use a pinned commit for another solar version', () => {
		expect(
			findPinnedSolarBuild('0.8.36+commit.d83529b.solar.0.1.8', builds),
		).toBeNull()
	})

	it('rejects solc versions', () => {
		expect(() =>
			findPinnedSolarBuild('0.8.36+commit.1835d247', builds),
		).toThrow('Not a solar compilerVersion')
	})
})

describe('findDownloadableSolarBuild', () => {
	it('finds the solar 0.3.0 release and the build Foundry bundles', () => {
		expect(
			findDownloadableSolarBuild('0.8.38+commit.e7a91fc7.solar.0.3.0')?.rev,
		).toBe('e7a91fc70f29dc8d0c236d56a2aa7706dc2555cf')
		expect(
			findDownloadableSolarBuild('0.8.38+commit.a2b44354.solar.0.3.0-dev')
				?.sha256,
		).toMatch(/^[0-9a-f]{64}$/)
	})

	it('finds the solar 0.3.1 release', () => {
		expect(
			findDownloadableSolarBuild('0.8.38+commit.a849fe3d.solar.0.3.1'),
		).toMatchObject({
			rev: 'a849fe3d14dd46c133efeba197b4838f07c107b5',
			sha256:
				'87d110b3425ded4117cb119826d5ffc6d997b8d2ad251c4e32bfd9c08ca788d9',
			version: '0.3.1',
		})
		expect(
			findDownloadableSolarBuild('0.8.38+commit.a849fe3d.solar.0.3.1-dev'),
		).toBeNull()
	})

	it('accepts a full 40-character commit', () => {
		expect(
			findDownloadableSolarBuild(
				'0.8.38+commit.e7a91fc70f29dc8d0c236d56a2aa7706dc2555cf.solar.0.3.0',
			)?.version,
		).toBe('0.3.0')
	})

	it('refuses builds without a pinned checksum', () => {
		expect(
			findDownloadableSolarBuild('0.8.38+commit.deadbeef.solar.0.3.0'),
		).toBeNull()
		expect(
			findDownloadableSolarBuild('0.8.38+commit.e7a91fc7.solar.0.3.1'),
		).toBeNull()
	})
})

describe('findVyperDownload', () => {
	it('finds a release by version, with or without prefix and commit', () => {
		const expected = {
			version: '0.3.10',
			asset: 'vyper.0.3.10+commit.91361694.linux',
			sha256:
				'df50fe2d8f5c305abbefb589bcea14019dd3f1012ed1baa717035167a6ddc1c5',
		}
		expect(findVyperDownload('0.3.10')).toEqual(expected)
		expect(findVyperDownload('v0.3.10')).toEqual(expected)
		expect(findVyperDownload('0.3.10+commit.91361694')).toEqual(expected)
		expect(findVyperDownload('0.3.10+commit.9136')).toEqual(expected)
	})

	it('returns null for a version without a pinned release', () => {
		expect(findVyperDownload('0.3.5')).toBeNull()
		expect(findVyperDownload('9.9.9')).toBeNull()
	})

	it('returns null when the commit does not match the release', () => {
		expect(findVyperDownload('0.3.10+commit.deadbeef')).toBeNull()
	})

	it('returns null for malformed versions', () => {
		expect(findVyperDownload('0.3.10/../../x')).toBeNull()
		expect(findVyperDownload('latest')).toBeNull()
	})

	it('accepts a release whose asset carries no commit', () => {
		expect(findVyperDownload('0.3.1')?.asset).toBe('vyper.0.3.1.linux')
	})

	it('pins every release to a Linux asset and a SHA-256', () => {
		for (const version of ['0.2.0', '0.3.9', '0.4.3']) {
			const download = findVyperDownload(version)
			expect(download?.asset).toMatch(/^vyper\.\d+\.\d+\.\d+.*\.linux$/)
			expect(download?.sha256).toMatch(/^[0-9a-f]{64}$/)
		}
	})
})
