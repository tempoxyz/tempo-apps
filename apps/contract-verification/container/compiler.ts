import * as NodeFS from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'

import solarBuilds from './solar-builds.json' with { type: 'json' }
import solarDownloads from './solar-downloads.json' with { type: 'json' }
import vyperDownloads from './vyper-downloads.json' with { type: 'json' }

const GITHUB_BASE_URL = 'https://github.com'

const SOLC_CACHE_DIR = '/tmp/solc-cache'
const SOLC_BINARIES_URL = 'https://binaries.soliditylang.org'
const SOLC_GITHUB_RELEASES_URL = `${GITHUB_BASE_URL}/argotorg/solidity/releases/download`

const VYPER_CACHE_DIR = '/tmp/vyper-cache'
const VYPER_GITHUB_RELEASES_URL = `${GITHUB_BASE_URL}/vyperlang/vyper/releases/download`

// A download, body included, that takes longer fails, so a stalled install shared by concurrent
// requests is dropped and the next request starts over instead of waiting on it.
const DOWNLOAD_TIMEOUT_MS = 120_000

export async function getSolcPath(requestedVersion: string) {
	const version = cleanSolcVersion(requestedVersion)
	const tagVersion = version.split('+')[0] ?? version

	await NodeFS.mkdir(SOLC_CACHE_DIR, { recursive: true })

	// Key the cache by release tag so tag-only and +commit.<hex> requests share one binary per release.
	// Share an in-flight download only between identical versions: the mirror fallback URL is built
	// from the full version, so one request's bad suffix must not fail another's install.
	const fsPath = `${SOLC_CACHE_DIR}/solc-${tagVersion}`
	return installOnce(fsPath, () => downloadSolc(version, tagVersion), version)
}

async function downloadSolc(
	version: string,
	tagVersion: string,
): Promise<Uint8Array> {
	// 3. Download solc: try GitHub releases first, then fall back to solc-bin mirror.
	// GitHub: https://github.com/argotorg/solidity/releases/download/v${tagVersion}/solc-static-linux
	// Mirror: https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v${version}
	let response: Response

	const githubUrl = `${SOLC_GITHUB_RELEASES_URL}/v${tagVersion}/solc-static-linux`
	response = await fetch(githubUrl, {
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	})

	if (!response.ok) {
		console.warn(
			`GitHub download failed for ${version} (${githubUrl}): ${response.status}`,
		)

		const binariesUrl = `${SOLC_BINARIES_URL}/linux-amd64/solc-linux-amd64-v${version}`
		const fallbackResponse = await fetch(binariesUrl, {
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		})

		if (!fallbackResponse.ok) {
			throw new Error(
				`Failed to download solc ${version}: GitHub ${response.status}, binaries.soliditylang.org ${fallbackResponse.status}`,
			)
		}

		response = fallbackResponse
	}

	return new Uint8Array(await response.arrayBuffer())
}

export async function getVyperPath(requestedVersion: string) {
	const download = findVyperDownload(requestedVersion)
	if (!download)
		throw new Error(`Unsupported Vyper version: ${requestedVersion}`)

	await NodeFS.mkdir(VYPER_CACHE_DIR, { recursive: true })
	const fsPath = `${VYPER_CACHE_DIR}/vyper-${download.version}`
	return installOnce(fsPath, async () => {
		const url = `${VYPER_GITHUB_RELEASES_URL}/v${download.version}/${encodeURIComponent(download.asset)}`
		const response = await fetch(url, {
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		})
		if (!response.ok)
			throw new Error(
				`Failed to download Vyper ${download.version}: ${url} returned ${response.status}`,
			)
		const binary = new Uint8Array(await response.arrayBuffer())
		// Check the binary before it is written executable, let alone run.
		const digest = sha256Hex(binary)
		if (digest !== download.sha256)
			throw new Error(
				`Downloaded Vyper ${download.version} has SHA-256 ${digest}, expected ${download.sha256}`,
			)
		return binary
	})
}

export type VyperDownload = {
	/** The release version, such as 0.4.3. */
	version: string
	/** The release's Linux asset, such as vyper.0.4.3+commit.bff19ea2.linux. */
	asset: string
	/** SHA-256 of that asset. */
	sha256: string
}

/**
 * Finds the Vyper release a compilerVersion names (0.3.10, v0.3.10 or 0.3.10+commit.<hex>) among
 * the releases in `vyper-downloads.json`, each pinned to its Linux asset and that asset's SHA-256.
 * A commit, when given, must agree with the release's. Returns null for any other version, so no
 * download is attempted for it.
 */
export function findVyperDownload(
	requestedVersion: string,
	downloads: readonly VyperDownload[] = vyperDownloads,
): VyperDownload | null {
	const match = /^v?(\d+\.\d+\.\d+)(?:\+commit\.([0-9a-f]+))?$/.exec(
		requestedVersion,
	)
	if (!match) return null
	const [, version, commit] = match
	const download = downloads.find((entry) => entry.version === version)
	if (!download) return null
	const releaseCommit = /\+commit\.([0-9a-f]+)\.linux$/.exec(
		download.asset,
	)?.[1]
	if (
		commit &&
		releaseCommit &&
		!commit.startsWith(releaseCommit) &&
		!releaseCommit.startsWith(commit)
	)
		return null
	return download
}

// One install per compiler binary per instance, shared by concurrent requests.
const installsInFlight = new Map<string, Promise<string>>()

/**
 * Returns `fsPath`, first installing the binary `download` returns there when it is missing.
 * Concurrent calls for one path share a single download, and the binary is written executable
 * under a unique name and renamed into place, so a file at `fsPath` is always complete and no
 * request runs, or overwrites, a half-written one. `inFlightKey` narrows which concurrent calls
 * share a download (defaults to `fsPath`).
 */
async function installOnce(
	fsPath: string,
	download: () => Promise<Uint8Array>,
	inFlightKey = fsPath,
): Promise<string> {
	const stat = await Bun.file(fsPath)
		.stat()
		.catch(() => null)
	if (stat?.size) return fsPath

	let install = installsInFlight.get(inFlightKey)
	if (!install) {
		install = download()
			.then((binary) => writeExecutable(fsPath, binary))
			.finally(() => installsInFlight.delete(inFlightKey))
		installsInFlight.set(inFlightKey, install)
	}
	return install
}

async function writeExecutable(
	fsPath: string,
	binary: Uint8Array,
): Promise<string> {
	const tmpPath = `${fsPath}.${crypto.randomUUID()}.tmp`
	try {
		await Bun.write(tmpPath, binary)
		await NodeFS.chmod(tmpPath, 0o755)
		await NodeFS.rename(tmpPath, fsPath)
	} finally {
		await NodeFS.rm(tmpPath, { force: true })
	}
	return fsPath
}

/** Strip leading `v` prefix and validate solc semver+commit format. Returns the cleaned version or throws. */
export function cleanSolcVersion(requestedVersion: string): string {
	const cleaned = requestedVersion.replace(/^v/, '')
	const match = /^0\.\d+\.\d+(?:\+commit\.[0-9a-f]{8})?$/.exec(cleaned)
	if (!match)
		throw new Error(`Unsupported compilerVersion: ${requestedVersion}`)
	return match[0]
}

export type SolarBuild = {
	/** Full git commit of paradigmxyz/solar that the build was installed from. */
	rev: string
	/** solar's own package version, which its metadata and CBOR auxdata report. */
	version: string
}

export type SolarVersion = {
	/** The solc version solar presents itself as (`SOLC_WRAPPER_VERSION`). */
	solcVersion: string
	/** The abbreviated solar commit from its version string. */
	commit: string
	/** solar's own package version, such as 0.3.0, or 0.3.0-dev for a build that is not a release. */
	solarVersion: string
}

/**
 * Parses the solc-compatible version solar reports with `SOLC_WRAPPER=1`, which Forge sends as
 * `compilerVersion` for solar builds, such as `0.8.38+commit.e7a91fc7.solar.0.3.0` or, for the
 * solar Foundry bundles, `0.8.38+commit.a2b44354.solar.0.3.0-dev`. Returns null for any other
 * compiler version.
 */
export function parseSolarVersion(
	compilerVersion: string,
): SolarVersion | null {
	const match =
		/^v?(\d+\.\d+\.\d+)\+commit\.([0-9a-f]{7,40})\.solar\.(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(
			compilerVersion,
		)
	if (!match) return null
	const [, solcVersion, commit, solarVersion] = match
	if (!solcVersion || !commit || !solarVersion) return null
	return { solcVersion, commit, solarVersion }
}

const SOLAR_CACHE_DIR = '/tmp/solar-cache'
// Static musl build: runs on the distroless image natively, and through QEMU on arm64 hosts.
const SOLAR_PLATFORM = 'x86_64-unknown-linux-musl'
const SOLAR_GITHUB_RELEASES_URL = `${GITHUB_BASE_URL}/paradigmxyz/solar/releases/download`
// Sourcify's copies of solar builds that are not a release, such as the one Foundry bundles
// (`forge --use solar`), named solar-<platform>-v<version>+commit.<8-char commit>.
const SOLAR_DEV_BUILDS_URL =
	'https://storage.googleapis.com/solar-dev-binary/solar'

export type SolarDownload = SolarBuild & {
	/** SHA-256 of the x86_64-unknown-linux-musl solar binary (for a release, the one in its archive). */
	sha256: string
}

/**
 * Finds the solar build a version string names among `builds`, matching its (possibly abbreviated)
 * commit against each build's full revision. Returns null when none, or more than one, matches.
 */
function findSolarBuild<build extends SolarBuild>(
	compilerVersion: string,
	builds: readonly build[],
): (build & SolarVersion) | null {
	const parsed = parseSolarVersion(compilerVersion)
	if (!parsed)
		throw new Error(`Not a solar compilerVersion: ${compilerVersion}`)
	const matches = builds.filter(
		(build) =>
			build.rev.startsWith(parsed.commit) &&
			build.version === parsed.solarVersion,
	)
	const [build] = matches
	if (!build || matches.length > 1) return null
	return { ...build, ...parsed }
}

/**
 * Finds the pinned solar build a version string names, among the builds in `solar-builds.json`,
 * which the Dockerfile compiles from source for commits solar published no binary of. Returns null
 * when none is pinned.
 */
export function findPinnedSolarBuild(
	compilerVersion: string,
	builds: readonly SolarBuild[] = solarBuilds,
): (SolarBuild & SolarVersion) | null {
	return findSolarBuild(compilerVersion, builds)
}

/**
 * Finds the downloadable solar build a version string names, among the builds in
 * `solar-downloads.json`: solar releases and Sourcify's copies of development builds, each pinned
 * to the SHA-256 of its binary. Returns null when none is listed.
 */
export function findDownloadableSolarBuild(
	compilerVersion: string,
	builds: readonly SolarDownload[] = solarDownloads,
): (SolarDownload & SolarVersion) | null {
	return findSolarBuild(compilerVersion, builds)
}

// One download per build per instance, shared by concurrent requests.
const solarDownloadsInFlight = new Map<string, Promise<string>>()

/**
 * Path to the solar binary for a solar compilerVersion: a pinned build from `solar-builds.json`
 * (built from source by the Dockerfile), or a build listed in `solar-downloads.json`, downloaded once
 * from solar's GitHub releases or Sourcify's copies of development builds and used only when its
 * SHA-256 matches the pinned one. Any other solar version is refused without a download.
 */
export async function getSolarPath(compilerVersion: string) {
	const pinned = findPinnedSolarBuild(compilerVersion)
	if (pinned) {
		// The Dockerfile installs each pinned build as /opt/solar/<rev>/bin/solar.
		const installDir = Bun.env.SOLAR_INSTALL_DIR ?? '/opt/solar'
		const fsPath = `${installDir}/${pinned.rev}/bin/solar`
		const stat = await Bun.file(fsPath)
			.stat()
			.catch(() => null)
		if (!stat?.size)
			throw new Error(`solar ${pinned.rev} is not installed at ${fsPath}`)
		return { path: fsPath, version: pinned as SolarVersion }
	}

	const download = findDownloadableSolarBuild(compilerVersion)
	if (!download) {
		const parsed = parseSolarVersion(compilerVersion)
		const supported = [...solarBuilds, ...solarDownloads]
			.map((build) => `${build.rev.slice(0, 8)} (${build.version})`)
			.join(', ')
		throw new Error(
			`Unsupported solar build ${parsed?.commit} (${parsed?.solarVersion}); supported builds: ${supported}`,
		)
	}

	let path = solarDownloadsInFlight.get(download.rev)
	if (!path) {
		path = installSolarDownload(download).finally(() =>
			solarDownloadsInFlight.delete(download.rev),
		)
		solarDownloadsInFlight.set(download.rev, path)
	}
	return { path: await path, version: download as SolarVersion }
}

async function installSolarDownload(download: SolarDownload): Promise<string> {
	const cacheDir = Bun.env.SOLAR_CACHE_DIR ?? SOLAR_CACHE_DIR
	await NodeFS.mkdir(cacheDir, { recursive: true })
	const fsPath = `${cacheDir}/solar-${download.version}-${download.rev}`
	const cached = await Bun.file(fsPath)
		.bytes()
		.catch(() => null)
	if (cached && sha256Hex(cached) === download.sha256) return fsPath

	const binary = await downloadSolar(download)
	// Check the binary before it is written executable, let alone run.
	const digest = sha256Hex(binary)
	if (digest !== download.sha256)
		throw new Error(
			`Downloaded solar ${download.version}+commit.${download.rev.slice(0, 8)} has SHA-256 ${digest}, expected ${download.sha256}`,
		)
	// Write under a unique name and rename, so a parallel request never runs a half-written binary.
	return writeExecutable(fsPath, binary)
}

async function downloadSolar(download: SolarDownload): Promise<Uint8Array> {
	if (!download.version.includes('-')) {
		const url = `${SOLAR_GITHUB_RELEASES_URL}/v${download.version}/solar-${SOLAR_PLATFORM}.tar.gz`
		const response = await fetch(url, {
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		})
		if (!response.ok)
			throw new Error(
				`Failed to download solar ${download.version}: ${url} returned ${response.status}`,
			)
		const binary = extractFileFromTarGz(
			new Uint8Array(await response.arrayBuffer()),
			`solar-${SOLAR_PLATFORM}/solar`,
		)
		if (!binary) throw new Error(`No solar binary in ${url}`)
		return binary
	}
	const fileName = `solar-${SOLAR_PLATFORM}-v${download.version}+commit.${download.rev.slice(0, 8)}`
	const url = `${SOLAR_DEV_BUILDS_URL}/${encodeURIComponent(fileName)}`
	const response = await fetch(url, {
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	})
	if (!response.ok)
		throw new Error(
			`Failed to download solar ${download.version}+commit.${download.rev.slice(0, 8)}: ${url} returned ${response.status}`,
		)
	return new Uint8Array(await response.arrayBuffer())
}

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
}

/** Returns one regular file of a .tar.gz archive (ustar, as solar's release archives are). */
export function extractFileFromTarGz(
	archive: Uint8Array,
	filePath: string,
): Uint8Array | undefined {
	const tar = gunzipSync(archive)
	const decoder = new TextDecoder()
	const readString = (start: number, length: number) => {
		const field = tar.subarray(start, start + length)
		const end = field.indexOf(0)
		return decoder.decode(end === -1 ? field : field.subarray(0, end))
	}
	let offset = 0
	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512)
		// Two empty blocks end the archive.
		if (header.every((byte) => byte === 0)) break
		const name = readString(offset, 100)
		const prefix = readString(offset + 345, 155)
		const size = Number.parseInt(readString(offset + 124, 12).trim() || '0', 8)
		const type = String.fromCharCode(header[156] ?? 0)
		const dataStart = offset + 512
		if (
			(type === '0' || type === '\0') &&
			(prefix ? `${prefix}/${name}` : name) === filePath
		)
			return tar.slice(dataStart, dataStart + size)
		offset = dataStart + Math.ceil(size / 512) * 512
	}
	return undefined
}
