import { Hono } from 'hono'
import * as z from 'zod/mini'
import { Hex } from 'ox'
import { and, eq, isNull, min, or } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'

import { getRandom } from '@cloudflare/containers'
import { createPublicClient, type http, keccak256 } from 'viem'

import {
	getDb,
	formatError,
	sourcifyError,
	filterSourcesByCompilerMetadata,
	getCompilerMetadataSourcePaths,
	getCompilerMetadataVersion,
	getCreationTransactionMetadata,
	resolveSolcVersion,
	normalizeSourcePath,
	type CreationTransactionClient,
} from '#lib/utilities.ts'
import {
	codeTable,
	sourcesTable,
	contractsTable,
	signaturesTable,
	type SignatureType,
	verificationJobsTable,
	verifiedContractsTable,
	compiledContractsTable,
	contractDeploymentsTable,
	compiledContractsSourcesTable,
	compiledContractsSignaturesTable,
} from '#database/schema.ts'
import { sanitizeCompilerSettings } from '../container/compiler-settings.ts'
import {
	AuxdataStyle,
	matchBytecode,
	getSolarAuxdataVersion,
	getVyperAuxdataStyle,
	getVyperImmutableReferences,
} from '#lib/bytecode-matching.ts'
import { creationMatchColumns } from '#lib/creation-match.ts'
import type { AppEnv } from '#index.tsx'
import type { ChainRegistry } from '#lib/chain-registry.ts'
import { getLogger } from '#lib/logger.ts'
import { createRpcTransport } from '#lib/rpc.ts'
import { restoreVerifiedRuntime } from '#lib/verified-runtime.ts'
import { tempoMainnetExtended, tempoTestnetExtended } from '#wagmi.config.ts'
import {
	type CompileOutput,
	getValidationCustomCode,
	type StdJsonInput,
	VerificationJob,
	zAddress,
	zChainId,
} from '#schema.ts'

const logger = getLogger(['tempo'])
import wranglerJSON from '#wrangler.json' with { type: 'json' }

/** Whether a fetch failed because its `AbortSignal.timeout` fired. */
export function isTimeoutError(error: unknown): boolean {
	return error instanceof Error && error.name === 'TimeoutError'
}

/** Jobs older than this are considered stale and can be retried (15 minutes). */
const JOB_TTL_MS = 15 * 60 * 1_000
/** Number of container instances to load-balance across. */
const CONTAINER_INSTANCE_COUNT =
	wranglerJSON.containers.at(0)?.max_instances ?? 10
/**
 * How long the Worker waits for a container compile. The container kills its compiler after
 * 5 minutes (container/run-compiler.ts); this aborts the request a little later in case the
 * container never answers, which also kills the compiler since the container sees the disconnect.
 */
export const CONTAINER_COMPILE_TIMEOUT_MS = 6 * 60 * 1_000

/**
 * solar reports a solc-compatible version with its commit and own version as build metadata, such
 * as `0.8.38+commit.e7a91fc7.solar.0.3.0` (or `0.3.0-dev` for the solar Foundry bundles), which Forge
 * sends as `compilerVersion` for solar builds. The container compiles those with the solar build they name.
 */
function isSolarCompilerVersion(compilerVersion: string): boolean {
	return /^v?\d+\.\d+\.\d+\+commit\.[0-9a-f]{7,40}\.solar\.\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(
		compilerVersion,
	)
}

function timestampToMs(value: string): number {
	const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
	return new Date(normalized).getTime()
}

/** Upper bounds on the shape of compiler settings accepted from callers. */
const MAX_SETTINGS_DEPTH = 64
const MAX_SETTINGS_NODES = 100_000
/** Upper bound on the serialized size of compiler settings, in bytes. */
const MAX_SETTINGS_BYTES = 64 * 1024
/**
 * Bounds on the Yul optimizer step sequence. solc runs every step, and repeats
 * each bracketed group up to 12 times per nesting level, so a step's cost is
 * weighted 12^depth. solc's default sequence nests 2 deep with a weight of
 * about 1,800.
 */
const MAX_OPTIMIZER_STEPS_LENGTH = 1_024
const MAX_OPTIMIZER_STEPS_NESTING = 2
const MAX_OPTIMIZER_STEPS_WEIGHT = 4_096
const OPTIMIZER_STEPS_REPEAT = 12

/**
 * Adds an upper bound on a string's serialized JSON size in UTF-8 bytes to a
 * running total, stopping as soon as the total passes the cap. Escaped control
 * characters and lone surrogates count as 6 bytes, so the bound never
 * undercounts.
 */
function addJsonStringBytes(total: number, value: string): number {
	let bytes = total + 2
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index)
		if (code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) bytes += 6
		else if (code === 0x22 || code === 0x5c) bytes += 2
		else if (code < 0x80) bytes += 1
		else if (code < 0x800) bytes += 2
		else bytes += 3
		if (bytes > MAX_SETTINGS_BYTES) return bytes
	}
	return bytes
}

/**
 * Checks an optimizer step sequence's length, bracket nesting and weighted
 * step count, returning why it is rejected or undefined when it is accepted.
 */
function optimizerStepsError(steps: unknown): string | undefined {
	if (steps === undefined) return undefined
	if (typeof steps !== 'string')
		return 'settings.optimizer.details.yulDetails.optimizerSteps must be a string'
	if (steps.length > MAX_OPTIMIZER_STEPS_LENGTH)
		return `settings.optimizer.details.yulDetails.optimizerSteps exceeds ${MAX_OPTIMIZER_STEPS_LENGTH} characters`

	let depth = 0
	let weight = 0
	for (const char of steps) {
		if (char === '[') {
			depth += 1
			if (depth > MAX_OPTIMIZER_STEPS_NESTING)
				return `settings.optimizer.details.yulDetails.optimizerSteps nests brackets more than ${MAX_OPTIMIZER_STEPS_NESTING} deep`
		} else if (char === ']') depth = Math.max(0, depth - 1)
		else if (/[A-Za-z]/.test(char)) {
			weight += OPTIMIZER_STEPS_REPEAT ** depth
			if (weight > MAX_OPTIMIZER_STEPS_WEIGHT)
				return `settings.optimizer.details.yulDetails.optimizerSteps exceeds ${MAX_OPTIMIZER_STEPS_WEIGHT} weighted steps (each step counts ${OPTIMIZER_STEPS_REPEAT}x per enclosing bracket)`
		}
	}
	return undefined
}

/**
 * Checks compiler settings against depth, node, byte and optimizer step limits
 * without recursion, so oversized input is rejected before anything is
 * persisted. Returns why the settings are rejected, or undefined.
 */
function settingsLimitsError(root: unknown): string | undefined {
	const tooLarge = `stdJsonInput.settings exceeds the maximum nesting depth (${MAX_SETTINGS_DEPTH}) or size (${MAX_SETTINGS_NODES} values or ${MAX_SETTINGS_BYTES} bytes)`
	const pending: Array<{ value: unknown; depth: number }> = [
		{ value: root, depth: 0 },
	]
	let visited = 0
	// Upper bound on the serialized size, counted during the walk so oversized
	// input is rejected without building its JSON.
	let bytes = 0

	while (pending.length > 0) {
		const current = pending.pop()
		if (!current) break
		visited += 1
		if (current.depth > MAX_SETTINGS_DEPTH || visited > MAX_SETTINGS_NODES)
			return tooLarge

		if (typeof current.value === 'string')
			bytes = addJsonStringBytes(bytes, current.value)
		else if (typeof current.value === 'number')
			bytes += String(current.value).length + 1
		else bytes += 6

		if (typeof current.value === 'object' && current.value !== null) {
			if (Array.isArray(current.value)) {
				for (const child of current.value)
					pending.push({ value: child, depth: current.depth + 1 })
			} else {
				for (const [key, child] of Object.entries(current.value)) {
					bytes = addJsonStringBytes(bytes, key) + 1
					if (bytes > MAX_SETTINGS_BYTES) return tooLarge
					pending.push({ value: child, depth: current.depth + 1 })
				}
			}
		}

		if (bytes > MAX_SETTINGS_BYTES) return tooLarge
	}

	return optimizerStepsError(getOptimizerSteps(root))
}

/** Reads settings.optimizer.details.yulDetails.optimizerSteps, if present. */
function getOptimizerSteps(settings: unknown): unknown {
	let current: unknown = settings
	for (const key of ['optimizer', 'details', 'yulDetails', 'optimizerSteps']) {
		if (typeof current !== 'object' || current === null) return undefined
		if (Array.isArray(current) || !Object.hasOwn(current, key)) return undefined
		current = (current as Record<string, unknown>)[key]
	}
	return current
}

function sanitizeVerificationInput<T extends { stdJsonInput: StdJsonInput }>(
	input: T,
): T {
	return {
		...input,
		stdJsonInput: {
			...input.stdJsonInput,
			settings: sanitizeCompilerSettings(
				input.stdJsonInput.language,
				input.stdJsonInput.settings,
			),
		},
	}
}

/**
 * TODO:
 * - handle different solc versions
 * - routes:
 *   - /metadata/:chainId/:address
 *   - /similarity/:chainId/:address
 *   - /:verificationId
 */

/**
 * /verify:
 *
 * POST /v2/verify/{chainId}/{address}
 * POST /v2/verify/metadata/{chainId}/{address}
 * POST /v2/verify/similarity/{chainId}/{address}
 * GET  /v2/verify/{verificationId}
 *
 * (deprecated ones but still supported by foundry forge):
 *
 * POST /verify
 * POST /verify/vyper
 * POST /verify/etherscan
 * POST /verify/solc-json
 */

const verifyRoute = new Hono<AppEnv>()

// POST /v2/verify/metadata/:chainId/:address - Verify Contract (using Solidity metadata.json)
verifyRoute
	.post('/metadata/:chainId/:address', (context) =>
		sourcifyError(
			context,
			501,
			'not_implemented',
			'Metadata-based verification is not implemented',
		),
	)

	// POST /v2/verify/similarity/:chainId/:address - Verify contract via similarity search
	.post('/similarity/:chainId/:address', (context) =>
		sourcifyError(
			context,
			501,
			'not_implemented',
			'Similarity-based verification is not implemented',
		),
	)

	// POST /v2/verify/:chainId/:address - Verify Contract (Standard JSON)
	.post('/:chainId/:address', async (context) => {
		// Set while this request holds a pending job row that has not been handed
		// to a runner, so an unexpected failure can release it.
		let reservedJobId: string | undefined
		try {
			const { chainId: _chainId, address } = context.req.param()
			let body: unknown

			try {
				body = await context.req.json()
			} catch {
				return sourcifyError(context, 400, 'invalid_json', 'Invalid JSON body')
			}

			const parsedBody = z.safeParse(
				z.pick(VerificationJob, {
					stdJsonInput: true,
					compilerVersion: true,
					contractIdentifier: true,
					creationTransactionHash: true,
				}),
				body,
			)
			if (!parsedBody.success) {
				return sourcifyError(
					context,
					400,
					'missing_params',
					'stdJsonInput, compilerVersion, and contractIdentifier are required',
				)
			}

			const parsedChainId = z.safeParse(zChainId(), _chainId)
			if (!parsedChainId.success) {
				return sourcifyError(
					context,
					400,
					getValidationCustomCode(parsedChainId.error) ?? 'invalid_chain_id',
					`Invalid chainId format: ${_chainId}`,
				)
			}

			const chainId = parsedChainId.data
			const registry = context.get('chainRegistry')
			if (!registry.isSupported(chainId)) {
				return sourcifyError(
					context,
					400,
					'unsupported_chain',
					`The chain with chainId ${chainId} is not supported`,
				)
			}

			const parsedAddress = z.safeParse(zAddress({ strict: true }), address)
			if (!parsedAddress.success) {
				return sourcifyError(
					context,
					400,
					getValidationCustomCode(parsedAddress.error) ?? 'invalid_address',
					`Invalid address: ${address}`,
				)
			}
			Hex.assert(address)

			const settingsError = settingsLimitsError(
				parsedBody.data.stdJsonInput.settings,
			)
			if (settingsError) {
				return sourcifyError(context, 400, 'invalid_settings', settingsError)
			}
			const verificationInput = sanitizeVerificationInput(parsedBody.data)

			const { contractIdentifier } = parsedBody.data

			// Parse contractIdentifier to validate format
			const lastColonIndex = contractIdentifier.lastIndexOf(':')
			if (lastColonIndex === -1) {
				return sourcifyError(
					context,
					400,
					'invalid_contract_identifier',
					'contractIdentifier must be in format "path/to/Contract.sol:ContractName"',
				)
			}

			const db = getDb(context.env.CONTRACTS_DB)
			const addressBytes = Hex.toBytes(address)

			// Exact sources are terminal; only missing creation attribution may be repaired.
			const existingExactVerification = await exactVerifications(
				db,
				chainId,
				addressBytes,
			)
			const existing =
				existingExactVerification.find(
					(verification) => verification.deployment.transactionHash !== null,
				) ?? existingExactVerification.at(0)
			if (
				existing &&
				(existing.deployment.transactionHash !== null ||
					!parsedBody.data.creationTransactionHash)
			) {
				const runtimeMatch = existing?.runtimeMetadataMatch
					? 'exact matches'
					: 'match'
				const creationMatch = existing?.creationMatch
					? existing.creationMetadataMatch
						? 'exact matches'
						: 'match'
					: 'no match'
				return sourcifyError(
					context,
					409,
					'already_verified',
					`Contract ${address} on chain ${chainId} is already verified with runtimeMatch ${runtimeMatch} and creationMatch ${creationMatch}.`,
				)
			}

			if (existingExactVerification.length > 1) {
				return sourcifyError(
					context,
					409,
					'ambiguous_creation_transaction',
					'Multiple exact deployments exist for this address; creation attribution requires manual investigation.',
				)
			}

			// Check if there's already a pending job for this contract
			const existingJob = await db
				.select({
					id: verificationJobsTable.id,
					startedAt: verificationJobsTable.startedAt,
				})
				.from(verificationJobsTable)
				.where(
					and(
						eq(verificationJobsTable.chainId, chainId),
						eq(verificationJobsTable.contractAddress, addressBytes),
						isNull(verificationJobsTable.completedAt),
					),
				)
				.limit(1)

			if (existingJob.length > 0 && existingJob[0]) {
				const jobStarted = existingJob[0].startedAt
				const staleThresholdMs = Date.now() - JOB_TTL_MS
				const jobStartedMs = jobStarted ? timestampToMs(jobStarted) : 0

				if (jobStartedMs > staleThresholdMs) {
					return sourcifyError(
						context,
						429,
						'duplicate_verification_request',
						`Contract ${address} on chain ${chainId} is already being verified.`,
					)
				}

				// Expire the stale job so a new one can be created
				await db
					.update(verificationJobsTable)
					.set({
						completedAt: new Date().toISOString(),
						errorCode: 'timeout',
						errorData: JSON.stringify({
							message: `Job timed out after ${JOB_TTL_MS / 1000}s`,
						}),
					})
					.where(eq(verificationJobsTable.id, existingJob[0].id))

				logger.info('stale_job_expired', {
					jobId: existingJob[0].id,
					chainId,
					address,
				})
			}

			// Create verification job — re-check for pending jobs after insert to handle races.
			// verification_jobs has no unique constraint on (chain_id, contract_address),
			// so we guard with a select-then-insert pattern plus a post-insert duplicate check.
			const jobId = globalThis.crypto.randomUUID()
			await db.insert(verificationJobsTable).values({
				id: jobId,
				chainId,
				contractAddress: addressBytes,
				verificationEndpoint: '/v2/verify',
			})
			reservedJobId = jobId

			// Check if another job was created concurrently (first one wins)
			const concurrentJobs = await db
				.select({ id: verificationJobsTable.id })
				.from(verificationJobsTable)
				.where(
					and(
						eq(verificationJobsTable.chainId, chainId),
						eq(verificationJobsTable.contractAddress, addressBytes),
						isNull(verificationJobsTable.completedAt),
					),
				)
				.orderBy(verificationJobsTable.startedAt)
				.limit(2)

			const firstJob = concurrentJobs[0]
			if (concurrentJobs.length > 1 && firstJob && firstJob.id !== jobId) {
				// Another job was created first — clean up ours and return theirs
				await db
					.delete(verificationJobsTable)
					.where(eq(verificationJobsTable.id, jobId))
				return context.json({ verificationId: firstJob.id }, 202)
			}

			// Dispatch verification to a per-job Durable Object for durable background execution
			const doId = context.env.VERIFICATION_JOB_RUNNER.idFromName(jobId)
			const runner = context.env.VERIFICATION_JOB_RUNNER.get(doId)
			try {
				await runner.enqueue({
					jobId,
					chainId,
					address,
					...verificationInput,
				})
				reservedJobId = undefined
			} catch (enqueueError) {
				logger.error('job_enqueue_failed', {
					error: formatError(enqueueError),
					jobId,
					chainId,
					address,
				})
				await db
					.delete(verificationJobsTable)
					.where(eq(verificationJobsTable.id, jobId))
				return sourcifyError(
					context,
					500,
					'internal_error',
					'Failed to enqueue verification job',
				)
			}

			return context.json({ verificationId: jobId }, 202)
		} catch (error) {
			const { chainId, address } = context.req.param()
			logger.error('verify_contract_failed', {
				error: formatError(error),
				chainId,
				address,
			})
			if (reservedJobId) {
				try {
					await getDb(context.env.CONTRACTS_DB)
						.delete(verificationJobsTable)
						.where(eq(verificationJobsTable.id, reservedJobId))
				} catch (cleanupError) {
					logger.error('verify_contract_cleanup_failed', {
						error: formatError(cleanupError),
						jobId: reservedJobId,
					})
				}
			}
			return sourcifyError(
				context,
				500,
				'internal_error',
				'An unexpected error occurred',
			)
		}
	})

	// GET /v2/verify/:verificationId - Check verification job status
	.get('/:verificationId', async (context) => {
		try {
			const { verificationId } = context.req.param()
			const db = getDb(context.env.CONTRACTS_DB)

			// First check if this is a job ID (UUID format)
			const isJobId =
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
					verificationId,
				)

			if (isJobId) {
				// Look up the job
				const job = await db
					.select({
						id: verificationJobsTable.id,
						startedAt: verificationJobsTable.startedAt,
						completedAt: verificationJobsTable.completedAt,
						verifiedContractId: verificationJobsTable.verifiedContractId,
						errorCode: verificationJobsTable.errorCode,
						errorId: verificationJobsTable.errorId,
						errorData: verificationJobsTable.errorData,
						chainId: verificationJobsTable.chainId,
						contractAddress: verificationJobsTable.contractAddress,
					})
					.from(verificationJobsTable)
					.where(eq(verificationJobsTable.id, verificationId))
					.limit(1)

				if (job.length > 0 && job[0]) {
					const j = job[0]

					// Job not completed yet - check if stale
					if (!j.completedAt) {
						const startedAt = j.startedAt
						const staleThresholdMs = Date.now() - JOB_TTL_MS

						if (startedAt && timestampToMs(startedAt) < staleThresholdMs) {
							// Auto-expire stale job
							await db
								.update(verificationJobsTable)
								.set({
									completedAt: new Date().toISOString(),
									errorCode: 'timeout',
									errorData: JSON.stringify({
										message: `Job timed out after ${JOB_TTL_MS / 1000}s`,
									}),
								})
								.where(eq(verificationJobsTable.id, verificationId))

							return context.json({
								isJobCompleted: true,
								verificationId,
								contract: null,
								error: {
									customCode: 'timeout',
									message: `Verification job timed out. Please retry.`,
									errorId: globalThis.crypto.randomUUID(),
								},
							})
						}

						return context.json({
							isJobCompleted: false,
							verificationId,
							contract: {
								match: null,
								creationMatch: null,
								runtimeMatch: null,
								chainId: String(j.chainId),
								address: Hex.fromBytes(
									new Uint8Array(j.contractAddress as ArrayBuffer),
								),
							},
						})
					}

					// Job failed - Sourcify returns 200 even for failed jobs
					if (j.errorCode) {
						const errorData = j.errorData
							? (JSON.parse(j.errorData) as { message?: string })
							: {}
						return context.json({
							isJobCompleted: true,
							verificationId,
							contract: null,
							error: {
								customCode: j.errorCode,
								message: errorData.message ?? 'Verification failed',
								errorId: j.errorId ?? globalThis.crypto.randomUUID(),
							},
						})
					}

					// Job completed successfully - use the verifiedContractId to get details
					if (j.verifiedContractId) {
						const result = await db
							.select({
								matchId: verifiedContractsTable.id,
								verifiedAt: verifiedContractsTable.createdAt,
								runtimeMatch: verifiedContractsTable.runtimeMatch,
								creationMatch: verifiedContractsTable.creationMatch,
								runtimeMetadataMatch:
									verifiedContractsTable.runtimeMetadataMatch,
								creationMetadataMatch:
									verifiedContractsTable.creationMetadataMatch,
								chainId: contractDeploymentsTable.chainId,
								address: contractDeploymentsTable.address,
								contractName: compiledContractsTable.name,
							})
							.from(verifiedContractsTable)
							.innerJoin(
								contractDeploymentsTable,
								eq(
									verifiedContractsTable.deploymentId,
									contractDeploymentsTable.id,
								),
							)
							.innerJoin(
								compiledContractsTable,
								eq(
									verifiedContractsTable.compilationId,
									compiledContractsTable.id,
								),
							)
							.where(eq(verifiedContractsTable.id, j.verifiedContractId))
							.limit(1)

						if (result.length > 0 && result[0]) {
							const v = result[0]
							const runtimeMatchStatus = v.runtimeMetadataMatch
								? 'exact_match'
								: 'match'
							const creationMatchStatus = v.creationMatch
								? v.creationMetadataMatch
									? 'exact_match'
									: 'match'
								: null

							// Sourcify-compatible response format for completed jobs
							return context.json({
								isJobCompleted: true,
								verificationId,
								contract: {
									match: runtimeMatchStatus,
									creationMatch: creationMatchStatus,
									runtimeMatch: runtimeMatchStatus,
									matchId: String(v.matchId),
									name: v.contractName,
									chainId: String(v.chainId),
									address: Hex.fromBytes(
										new Uint8Array(v.address as ArrayBuffer),
									),
									verifiedAt: v.verifiedAt,
								},
							})
						}
					}
				}
			}

			// Not a job ID or job not found - try as verified contract ID (numeric)
			const numericId = Number(verificationId)
			if (!Number.isNaN(numericId)) {
				const result = await db
					.select({
						matchId: verifiedContractsTable.id,
						verifiedAt: verifiedContractsTable.createdAt,
						runtimeMatch: verifiedContractsTable.runtimeMatch,
						creationMatch: verifiedContractsTable.creationMatch,
						runtimeMetadataMatch: verifiedContractsTable.runtimeMetadataMatch,
						creationMetadataMatch: verifiedContractsTable.creationMetadataMatch,
						chainId: contractDeploymentsTable.chainId,
						address: contractDeploymentsTable.address,
						contractName: compiledContractsTable.name,
					})
					.from(verifiedContractsTable)
					.innerJoin(
						contractDeploymentsTable,
						eq(
							verifiedContractsTable.deploymentId,
							contractDeploymentsTable.id,
						),
					)
					.innerJoin(
						compiledContractsTable,
						eq(verifiedContractsTable.compilationId, compiledContractsTable.id),
					)
					.where(eq(verifiedContractsTable.id, numericId))
					.limit(1)

				if (result.length > 0 && result[0]) {
					const v = result[0]
					const runtimeMatchStatus = v.runtimeMetadataMatch
						? 'exact_match'
						: 'match'
					const creationMatchStatus = v.creationMatch
						? v.creationMetadataMatch
							? 'exact_match'
							: 'match'
						: null

					// Sourcify-compatible response format for completed jobs
					return context.json({
						isJobCompleted: true,
						verificationId,
						contract: {
							match: runtimeMatchStatus,
							creationMatch: creationMatchStatus,
							runtimeMatch: runtimeMatchStatus,
							matchId: String(v.matchId),
							name: v.contractName,
							chainId: String(v.chainId),
							address: Hex.fromBytes(new Uint8Array(v.address as ArrayBuffer)),
							verifiedAt: v.verifiedAt,
						},
					})
				}
			}

			return context.json(
				{
					customCode: 'not_found',
					message: `No verification job found for ID ${verificationId}`,
					errorId: globalThis.crypto.randomUUID(),
				},
				404,
			)
		} catch (error) {
			const { verificationId } = context.req.param()
			logger.error('verification_status_check_failed', {
				error: formatError(error),
				verificationId,
			})
			return context.json(
				{
					customCode: 'internal_error',
					message: 'An unexpected error occurred',
					errorId: globalThis.crypto.randomUUID(),
				},
				500,
			)
		}
	})

async function recordedCreationTransactionHash(
	db: ReturnType<typeof getDb>,
	chainId: number,
	address: Uint8Array,
): Promise<Hex.Hex | undefined> {
	const [deployment] = await db
		.select({ transactionHash: contractDeploymentsTable.transactionHash })
		.from(contractDeploymentsTable)
		.where(
			and(
				eq(contractDeploymentsTable.chainId, chainId),
				eq(contractDeploymentsTable.address, address),
			),
		)
		.limit(1)
	const hash = deployment?.transactionHash
	return hash ? Hex.fromBytes(new Uint8Array(hash as ArrayBuffer)) : undefined
}

function exactVerifications(
	db: ReturnType<typeof getDb>,
	chainId: number,
	address: Uint8Array,
) {
	return (
		db
			.select({
				// SQLite takes the other selected verification fields from this minimum's row.
				matchId: min(verifiedContractsTable.id),
				creationMatch: verifiedContractsTable.creationMatch,
				runtimeMetadataMatch: verifiedContractsTable.runtimeMetadataMatch,
				creationMetadataMatch: verifiedContractsTable.creationMetadataMatch,
				deployment: contractDeploymentsTable,
			})
			.from(verifiedContractsTable)
			.innerJoin(
				contractDeploymentsTable,
				eq(verifiedContractsTable.deploymentId, contractDeploymentsTable.id),
			)
			.where(
				and(
					eq(contractDeploymentsTable.chainId, chainId),
					eq(contractDeploymentsTable.address, address),
					or(
						eq(verifiedContractsTable.runtimeMetadataMatch, true),
						eq(verifiedContractsTable.creationMetadataMatch, true),
					),
				),
			)
			// Multiple exact compilations can describe one deployment; count deployments before limiting.
			.groupBy(contractDeploymentsTable.id)
			.limit(2)
	)
}

type PublicClientLike = CreationTransactionClient & {
	getCode: (args: { address: `0x${string}` }) => Promise<`0x${string}`>
}

type ContainerLike = {
	fetch: (request: Request) => Promise<Response>
}

type VerificationDeps = {
	getContainer?: (
		binding: Cloudflare.Env['VERIFICATION_CONTAINER'],
		name: string,
	) => ContainerLike
	createPublicClient?: (params: {
		chain: import('viem').Chain
		transport: ReturnType<typeof http>
	}) => PublicClientLike
}

async function runVerificationJob(
	env: Cloudflare.Env,
	job: VerificationJob,
	chainRegistry: ChainRegistry,
	deps?: VerificationDeps,
): Promise<void> {
	const db = getDb(env.CONTRACTS_DB)
	const { jobId, chainId, address } = job
	Hex.assert(address)
	const addressBytes = Hex.toBytes(address)
	const startTime = Date.now()

	const sanitizedBody = sanitizeVerificationInput(job)
	const { stdJsonInput, compilerVersion, contractIdentifier } = sanitizedBody
	const language = stdJsonInput.language?.toLowerCase() ?? 'solidity'
	const isVyper = language === 'vyper'

	const lastColonIndex = contractIdentifier.lastIndexOf(':')
	const contractPath = contractIdentifier.slice(0, lastColonIndex)
	const contractName = contractIdentifier.slice(lastColonIndex + 1)

	try {
		const chain = chainRegistry.getChain(chainId)
		if (!chain) {
			throw new Error(`Chain ${chainId} is not supported`)
		}
		const rpcUrl = chain.rpcUrls.default.http.at(0)
		const createClient = deps?.createPublicClient ?? createPublicClient
		const client = createClient({
			chain,
			transport: createRpcTransport(rpcUrl, chain.id, env),
		})

		const existingExact = await exactVerifications(db, chainId, addressBytes)
		const existing = existingExact[0]
		if (existing) {
			// A repair must never compile submitted sources or mutate an exact verification.
			let errorCode: string | null = null
			if (!sanitizedBody.creationTransactionHash) {
				// An exact result appearing after admission does not verify this job's sources.
				errorCode = 'already_verified'
			} else if (existingExact.length !== 1) {
				errorCode = 'ambiguous_creation_transaction'
			} else if (
				chainId !== tempoMainnetExtended.id &&
				chainId !== tempoTestnetExtended.id
			) {
				// These two chains enable Cancun at genesis; dynamic chains and devnet lack a pinned lifecycle guarantee.
				errorCode = 'unsupported_creation_lifecycle'
			} else {
				const [recorded] = await db
					.select({
						code: codeTable.code,
						transformations: verifiedContractsTable.runtimeTransformations,
						values: verifiedContractsTable.runtimeValues,
						runtimeMetadataMatch: verifiedContractsTable.runtimeMetadataMatch,
					})
					.from(contractsTable)
					.innerJoin(
						codeTable,
						eq(codeTable.codeHash, contractsTable.runtimeCodeHash),
					)
					.innerJoin(
						verifiedContractsTable,
						eq(verifiedContractsTable.id, existing.matchId ?? 0),
					)
					.where(eq(contractsTable.id, existing.deployment.contractId))
					.limit(1)
				const expectedRuntime =
					recorded?.runtimeMetadataMatch && recorded.code
						? restoreVerifiedRuntime({
								code: new Uint8Array(recorded.code as ArrayBuffer),
								transformations: recorded.transformations,
								values: recorded.values,
							})
						: null
				const proof = expectedRuntime
					? await getCreationTransactionMetadata({
							creationTransactionHash: sanitizedBody.creationTransactionHash,
							address,
							chainId,
							client,
							logContext: { jobId },
							expectedRuntime,
						})
					: null
				if (!proof) {
					errorCode = 'invalid_creation_transaction'
				} else {
					// Non-null attribution is immutable, including when a concurrent job fills it.
					const updated = await db
						.update(contractDeploymentsTable)
						.set({
							...proof,
							updatedAt: new Date().toISOString(),
							updatedBy: 'verification-api',
						})
						.where(
							and(
								eq(contractDeploymentsTable.id, existing.deployment.id),
								eq(
									contractDeploymentsTable.contractId,
									existing.deployment.contractId,
								),
								or(
									isNull(contractDeploymentsTable.transactionHash),
									eq(
										contractDeploymentsTable.transactionHash,
										proof.transactionHash,
									),
								),
								or(
									isNull(contractDeploymentsTable.blockNumber),
									eq(contractDeploymentsTable.blockNumber, proof.blockNumber),
								),
								or(
									isNull(contractDeploymentsTable.transactionIndex),
									eq(
										contractDeploymentsTable.transactionIndex,
										proof.transactionIndex,
									),
								),
								or(
									isNull(contractDeploymentsTable.deployer),
									eq(contractDeploymentsTable.deployer, proof.deployer),
								),
							),
						)
						.returning({ id: contractDeploymentsTable.id })
					if (updated.length !== 1) errorCode = 'creation_transaction_conflict'
				}
			}
			const messages: Record<string, string> = {
				unsupported_creation_lifecycle:
					'Creation metadata repair requires a chain with immutable persisted contract code from genesis. Only Tempo mainnet and testnet are supported.',
				already_verified:
					'This contract was verified before the queued job ran; this submission was not compiled or compared.',
				ambiguous_creation_transaction:
					'Multiple exact deployments exist for this address; creation attribution requires manual investigation.',
				invalid_creation_transaction:
					'The supplied transaction could not be proven to create the recorded runtime. Check stored runtime evidence, the creation hash and RPC trace availability before retrying.',
				creation_transaction_conflict:
					'The supplied creation proof conflicts with existing deployment metadata; no evidence was replaced.',
			}
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					verifiedContractId: errorCode ? null : existing.matchId,
					errorCode,
					errorId: errorCode ? globalThis.crypto.randomUUID() : null,
					errorData: errorCode
						? JSON.stringify({ message: messages[errorCode] })
						: null,
					compilationTime: Date.now() - startTime,
				})
				.where(
					and(
						eq(verificationJobsTable.id, jobId),
						// Every repair outcome preserves a result committed by an earlier execution.
						isNull(verificationJobsTable.completedAt),
					),
				)
			return
		}

		const onchainBytecode = await client.getCode({ address })
		if (!onchainBytecode || onchainBytecode === '0x') {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'contract_not_found',
					errorData: JSON.stringify({
						message: `No bytecode found at address ${address} on chain ${chainId}`,
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		// Forge reports a solc version for solar builds unless told the solar one, and recompiling solar
		// output with solc can never match, so ask for the solar build instead of a misleading no_match.
		const onchainSolarVersion =
			isVyper || isSolarCompilerVersion(compilerVersion)
				? null
				: getSolarAuxdataVersion(onchainBytecode)
		if (onchainSolarVersion) {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'solar_compiler_version_required',
					errorData: JSON.stringify({
						message: `The bytecode at ${address} was compiled by solar ${onchainSolarVersion}, but compilerVersion ${compilerVersion} names solc. Resubmit with the solar build's solc-compatible version (the Version line of \`SOLC_WRAPPER=1 solar --version\`, e.g. 0.8.38+commit.e7a91fc7.solar.0.3.0); with Forge, run forge verify-contract with --use solar.`,
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		// Compile via container (load-balanced across multiple instances)
		const compileEndpoint = isVyper
			? 'http://container/compile/vyper'
			: 'http://container/compile'

		let compileResponse: Response
		try {
			const getContainerFn = deps?.getContainer ?? null
			const container = getContainerFn
				? getContainerFn(env.VERIFICATION_CONTAINER, jobId)
				: await getRandom(env.VERIFICATION_CONTAINER, CONTAINER_INSTANCE_COUNT)

			compileResponse = await container.fetch(
				new Request(compileEndpoint, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						compilerVersion,
						contractIdentifier,
						input: stdJsonInput,
					}),
					signal: AbortSignal.timeout(CONTAINER_COMPILE_TIMEOUT_MS),
				}),
			)
		} catch (error) {
			logger.error('container_fetch_failed', {
				error: formatError(error),
				jobId,
				chainId,
				address,
			})
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: isTimeoutError(error) ? 'timeout' : 'container_error',
					errorData: JSON.stringify({
						message:
							error instanceof Error
								? error.message
								: 'Container request failed',
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		if (!compileResponse.ok) {
			const errorText = await compileResponse.text()
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode:
						compileResponse.status === 504 ? 'timeout' : 'compilation_failed',
					errorData: JSON.stringify({ message: errorText }),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		// Deliberately a cast, not a schema parse: zod objects strip unknown keys,
		// which would drop ABI fields (stateMutability, outputs, ...) before storage.
		const compileOutput = (await compileResponse.json()) as CompileOutput

		const errors =
			compileOutput.errors?.filter((e) => e.severity === 'error') ?? []
		if (errors.length > 0) {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'compilation_error',
					errorData: JSON.stringify({
						message: errors
							.map((error) => error.formattedMessage ?? error.message)
							.join('\n'),
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		// Get compiled bytecode for the target contract. When the compiler keys its output by a
		// longer path, fall back to the one output path that ends in "/<contractPath>" and holds
		// the contract, and record that path as the contract's.
		// Only own keys count, so a name such as "toString" never resolves to a prototype member.
		const outputContracts = compileOutput.contracts ?? {}
		const getCompiledContract = (outputPath: string) => {
			const contracts = Object.hasOwn(outputContracts, outputPath)
				? outputContracts[outputPath]
				: undefined
			return contracts && Object.hasOwn(contracts, contractName)
				? contracts[contractName]
				: undefined
		}
		let compiledPath = contractPath
		let compiledContract = getCompiledContract(contractPath)

		if (!compiledContract && contractPath) {
			const candidates = Object.keys(outputContracts).filter(
				(outputPath) =>
					outputPath.endsWith(`/${contractPath}`) &&
					getCompiledContract(outputPath),
			)
			const [candidate] = candidates
			if (candidates.length === 1 && candidate) {
				compiledPath = candidate
				compiledContract = getCompiledContract(candidate)
			}
		}

		if (!compiledContract) {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'contract_not_found_in_output',
					errorData: JSON.stringify({
						message: `Could not find ${contractName} in ${contractPath}`,
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		const incompleteOutput = missingCompilerOutput({
			compiledContract,
			sources: stdJsonInput.sources,
			isVyper,
		})
		if (incompleteOutput) {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'incomplete_compiler_output',
					errorData: JSON.stringify({
						message: `Compiler output for ${contractIdentifier} ${incompleteOutput}`,
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		const compilerName = isVyper
			? 'vyper'
			: isSolarCompilerVersion(compilerVersion)
				? 'solar'
				: 'solc'
		const storedCompilerVersion =
			compilerName === 'solc'
				? resolveSolcVersion(compilerVersion, compiledContract.metadata)
				: compilerVersion
		if (storedCompilerVersion === null) {
			const metadataVersion = getCompilerMetadataVersion(
				compiledContract.metadata,
			)
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'compiler_version_mismatch',
					errorData: JSON.stringify({
						message: `Requested compilerVersion ${compilerVersion} does not match compiled metadata version ${metadataVersion}`,
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		const deployedObject = compiledContract.evm.deployedBytecode.object
		const bytecodeObject = compiledContract.evm.bytecode.object
		const compiledBytecode = deployedObject.startsWith('0x')
			? deployedObject
			: `0x${deployedObject}`
		const creationBytecodeRaw = bytecodeObject.startsWith('0x')
			? bytecodeObject
			: `0x${bytecodeObject}`

		// Compare bytecodes using proper matching with transformations
		const auxdataStyle = isVyper
			? getVyperAuxdataStyle(compilerVersion)
			: AuxdataStyle.SOLIDITY

		const immutableReferences = isVyper
			? getVyperImmutableReferences(
					compilerVersion,
					creationBytecodeRaw,
					compiledBytecode,
				)
			: compiledContract.evm.deployedBytecode.immutableReferences

		const linkReferences = isVyper
			? undefined
			: compiledContract.evm.deployedBytecode.linkReferences

		const runtimeMatchResult = matchBytecode({
			onchainBytecode: onchainBytecode,
			recompiledBytecode: compiledBytecode,
			isCreation: false,
			deploymentAddress: address,
			linkReferences,
			immutableReferences,
			auxdataStyle,
			abi: compiledContract.abi,
		})

		if (runtimeMatchResult.match === null) {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'no_match',
					errorData: JSON.stringify({
						message:
							runtimeMatchResult.message ??
							'Compiled bytecode does not match on-chain bytecode',
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		const filteredSourceEntries = filterSourcesByCompilerMetadata(
			stdJsonInput.sources,
			compiledContract.metadata,
		)
		if (filteredSourceEntries === null) {
			await db
				.update(verificationJobsTable)
				.set({
					completedAt: new Date().toISOString(),
					errorCode: 'source_path_collision',
					errorData: JSON.stringify({
						message: 'Compiler source paths collide after normalization',
					}),
					compilationTime: Date.now() - startTime,
				})
				.where(eq(verificationJobsTable.id, jobId))
			return
		}

		// A recorded creation transaction is immutable, so it wins over a submitted hash: a
		// resubmission (with no hash, or a wrong one) never loses a creation match proven earlier.
		const creationTransactionHash =
			(await recordedCreationTransactionHash(db, chainId, addressBytes)) ??
			sanitizedBody.creationTransactionHash

		// Only matched source submissions may trigger optional factory tracing.
		const creationTransactionMetadata = creationTransactionHash
			? await getCreationTransactionMetadata({
					creationTransactionHash,
					address,
					chainId,
					client,
					logContext: { jobId },
				})
			: null

		// Match the deployment's initcode too, as Sourcify does, so constructor arguments are bound to the sources.
		const creationColumns = creationMatchColumns({
			onchainCreationBytecode: creationTransactionMetadata?.creationBytecode,
			recompiledCreationBytecode: creationBytecodeRaw,
			linkReferences: isVyper
				? undefined
				: compiledContract.evm.bytecode.linkReferences,
			auxdataStyle,
			abi: compiledContract.abi,
		})
		const creationMatched = creationColumns.creationMatch

		const isExactMatch = runtimeMatchResult.match === 'exact_match'
		const auditUser = 'verification-api'

		// Compute hashes for runtime bytecode
		Hex.assert(compiledBytecode)
		const runtimeBytecodeBytes = Hex.toBytes(compiledBytecode)
		const runtimeCodeHashSha256 = new Uint8Array(
			await globalThis.crypto.subtle.digest(
				'SHA-256',
				new TextEncoder().encode(compiledBytecode),
			),
		)
		const runtimeCodeHashKeccak = Hex.toBytes(keccak256(compiledBytecode))

		// Compute hashes for creation bytecode
		const creationBytecode = creationBytecodeRaw
		Hex.assert(creationBytecode)
		const creationBytecodeBytes = Hex.toBytes(creationBytecode)
		const creationCodeHashSha256 = new Uint8Array(
			await globalThis.crypto.subtle.digest(
				'SHA-256',
				new TextEncoder().encode(creationBytecode),
			),
		)
		const creationCodeHashKeccak = Hex.toBytes(keccak256(creationBytecode))

		// Insert runtime code
		await db
			.insert(codeTable)
			.values({
				codeHash: runtimeCodeHashSha256,
				codeHashKeccak: runtimeCodeHashKeccak,
				code: runtimeBytecodeBytes,
				createdBy: auditUser,
				updatedBy: auditUser,
			})
			.onConflictDoNothing()

		// Insert creation code
		await db
			.insert(codeTable)
			.values({
				codeHash: creationCodeHashSha256,
				codeHashKeccak: creationCodeHashKeccak,
				code: creationBytecodeBytes,
				createdBy: auditUser,
				updatedBy: auditUser,
			})
			.onConflictDoNothing()

		// Get or create contract (use onConflictDoNothing to handle concurrent inserts)
		let contractId: string
		const existingContract = await db
			.select({ id: contractsTable.id })
			.from(contractsTable)
			.where(eq(contractsTable.runtimeCodeHash, runtimeCodeHashSha256))
			.limit(1)

		if (existingContract.length > 0 && existingContract[0]) {
			contractId = existingContract[0].id
		} else {
			contractId = globalThis.crypto.randomUUID()
			await db
				.insert(contractsTable)
				.values({
					id: contractId,
					creationCodeHash: creationCodeHashSha256,
					runtimeCodeHash: runtimeCodeHashSha256,
					createdBy: auditUser,
					updatedBy: auditUser,
				})
				.onConflictDoNothing()

			// Re-fetch in case another request won the race
			const refetched = await db
				.select({ id: contractsTable.id })
				.from(contractsTable)
				.where(eq(contractsTable.runtimeCodeHash, runtimeCodeHashSha256))
				.limit(1)
			if (refetched[0]) contractId = refetched[0].id
		}

		// Get or create deployment (use onConflictDoNothing to handle concurrent inserts)
		let deploymentId: string
		const existingDeployment = await db
			.select({
				id: contractDeploymentsTable.id,
				contractId: contractDeploymentsTable.contractId,
				transactionHash: contractDeploymentsTable.transactionHash,
			})
			.from(contractDeploymentsTable)
			.where(
				and(
					eq(contractDeploymentsTable.chainId, chainId),
					eq(contractDeploymentsTable.address, addressBytes),
				),
			)
			.limit(1)

		if (existingDeployment.length > 0 && existingDeployment[0]) {
			deploymentId = existingDeployment[0].id
			const deploymentUpdates: Partial<
				typeof contractDeploymentsTable.$inferInsert
			> = {}

			if (
				creationTransactionMetadata &&
				existingDeployment[0].transactionHash === null
			) {
				Object.assign(deploymentUpdates, {
					transactionHash: creationTransactionMetadata.transactionHash,
					blockNumber: creationTransactionMetadata.blockNumber,
					transactionIndex: creationTransactionMetadata.transactionIndex,
					deployer: creationTransactionMetadata.deployer,
				})
			}

			if (isExactMatch && existingDeployment[0].contractId !== contractId) {
				deploymentUpdates.contractId = contractId
			}

			if (Object.keys(deploymentUpdates).length > 0) {
				await db
					.update(contractDeploymentsTable)
					.set({
						...deploymentUpdates,
						updatedAt: new Date().toISOString(),
						updatedBy: auditUser,
					})
					.where(eq(contractDeploymentsTable.id, deploymentId))
			}
		} else {
			deploymentId = globalThis.crypto.randomUUID()
			await db
				.insert(contractDeploymentsTable)
				.values({
					id: deploymentId,
					chainId: chainId,
					address: addressBytes,
					transactionHash: creationTransactionMetadata?.transactionHash ?? null,
					blockNumber: creationTransactionMetadata?.blockNumber ?? null,
					transactionIndex:
						creationTransactionMetadata?.transactionIndex ?? null,
					deployer: creationTransactionMetadata?.deployer ?? null,
					contractId,
					createdBy: auditUser,
					updatedBy: auditUser,
				})
				.onConflictDoNothing()

			// Re-fetch in case another request won the race
			const refetched = await db
				.select({ id: contractDeploymentsTable.id })
				.from(contractDeploymentsTable)
				.where(
					and(
						eq(contractDeploymentsTable.chainId, chainId),
						eq(contractDeploymentsTable.address, addressBytes),
					),
				)
				.limit(1)
			if (refetched[0]) deploymentId = refetched[0].id
		}

		// Get or create compiled contract
		const existingCompilation = await db
			.select({ id: compiledContractsTable.id })
			.from(compiledContractsTable)
			.where(
				and(
					eq(compiledContractsTable.runtimeCodeHash, runtimeCodeHashSha256),
					eq(compiledContractsTable.compiler, compilerName),
					eq(compiledContractsTable.version, storedCompilerVersion),
				),
			)
			.limit(1)

		let compilationId: string
		let shouldReplaceExistingSources = false
		if (existingCompilation.length > 0 && existingCompilation[0]) {
			compilationId = existingCompilation[0].id

			if (isExactMatch) {
				const existingVerificationMatches = await db
					.select({
						runtimeMetadataMatch: verifiedContractsTable.runtimeMetadataMatch,
					})
					.from(verifiedContractsTable)
					.where(eq(verifiedContractsTable.compilationId, compilationId))

				shouldReplaceExistingSources =
					existingVerificationMatches.length > 0 &&
					existingVerificationMatches.every(
						(match) => match.runtimeMetadataMatch !== true,
					)
			}
		} else {
			compilationId = globalThis.crypto.randomUUID()

			const creationCodeArtifacts = {
				sourceMap: compiledContract.evm.bytecode.sourceMap,
				linkReferences: isVyper
					? undefined
					: compiledContract.evm.bytecode.linkReferences,
			}
			const runtimeCodeArtifacts = {
				sourceMap: compiledContract.evm.deployedBytecode.sourceMap,
				linkReferences,
				immutableReferences,
			}

			const compilationArtifacts = {
				abi: compiledContract.abi,
				metadata: compiledContract.metadata,
				storageLayout: compiledContract.storageLayout,
				userdoc: compiledContract.userdoc,
				devdoc: compiledContract.devdoc,
			}

			await db.insert(compiledContractsTable).values({
				id: compilationId,
				compiler: compilerName,
				version: storedCompilerVersion,
				language: stdJsonInput.language,
				name: contractName,
				// Normalized like the stored source paths, so the name always points at one of them.
				fullyQualifiedName: `${normalizeSourcePath(compiledPath)}:${contractName}`,
				compilerSettings: JSON.stringify(stdJsonInput.settings),
				compilationArtifacts: JSON.stringify(compilationArtifacts),
				creationCodeHash: creationCodeHashSha256,
				creationCodeArtifacts: JSON.stringify(creationCodeArtifacts),
				runtimeCodeHash: runtimeCodeHashSha256,
				runtimeCodeArtifacts: JSON.stringify(runtimeCodeArtifacts),
				createdBy: auditUser,
				updatedBy: auditUser,
			})
		}

		const shouldInsertSources =
			existingCompilation.length === 0 || shouldReplaceExistingSources

		if (shouldReplaceExistingSources && filteredSourceEntries.length > 0) {
			await db
				.delete(compiledContractsSourcesTable)
				.where(eq(compiledContractsSourcesTable.compilationId, compilationId))
		}

		// Insert sources referenced by the compiler metadata and link them to the compilation.
		if (shouldInsertSources) {
			for (const [path, sourceData] of filteredSourceEntries) {
				const content = sourceData.content
				const contentBytes = new TextEncoder().encode(content)
				const sourceHashSha256 = new Uint8Array(
					await globalThis.crypto.subtle.digest('SHA-256', contentBytes),
				)
				const sourceHashKeccak = Hex.toBytes(
					keccak256(Hex.fromBytes(contentBytes)),
				)

				await db
					.insert(sourcesTable)
					.values({
						sourceHash: sourceHashSha256,
						sourceHashKeccak: sourceHashKeccak,
						content: content,
						createdBy: auditUser,
						updatedBy: auditUser,
					})
					.onConflictDoNothing()

				await db
					.insert(compiledContractsSourcesTable)
					.values({
						id: globalThis.crypto.randomUUID(),
						compilationId: compilationId,
						sourceHash: sourceHashSha256,
						path,
					})
					.onConflictDoNothing()
			}
		}

		// Extract and batch-insert signatures from ABI
		const signatureRows: Array<{
			signatureHash32: Uint8Array
			signature: string
		}> = []
		const signatureLinkRows: Array<{
			id: string
			compilationId: string
			signatureHash32: Uint8Array
			signatureType: SignatureType
		}> = []

		for (const item of compiledContract.abi) {
			let signatureType: SignatureType | null = null
			if (item.type === 'function') signatureType = 'function'
			else if (item.type === 'event') signatureType = 'event'
			else if (item.type === 'error') signatureType = 'error'

			if (signatureType && item.name) {
				const inputTypes = (item.inputs ?? []).map((i) => i.type).join(',')
				const signature = `${item.name}(${inputTypes})`
				const signatureHash32 = Hex.toBytes(
					keccak256(Hex.fromString(signature)),
				)
				signatureRows.push({ signatureHash32, signature })
				signatureLinkRows.push({
					id: globalThis.crypto.randomUUID(),
					compilationId,
					signatureHash32,
					signatureType,
				})
			}
		}

		if (signatureRows.length > 0) {
			// D1 limits bound parameters to 100 per statement. signaturesTable has
			// 2 bound params and compiledContractsSignaturesTable has 4, so use 25
			// rows per chunk (25 × 4 = 100) and submit them in a single D1 batch.
			const BATCH_SIZE = 25
			const statements: Array<BatchItem<'sqlite'>> = []
			for (let i = 0; i < signatureRows.length; i += BATCH_SIZE) {
				statements.push(
					db
						.insert(signaturesTable)
						.values(signatureRows.slice(i, i + BATCH_SIZE))
						.onConflictDoNothing(),
				)
			}
			for (let i = 0; i < signatureLinkRows.length; i += BATCH_SIZE) {
				statements.push(
					db
						.insert(compiledContractsSignaturesTable)
						.values(signatureLinkRows.slice(i, i + BATCH_SIZE))
						.onConflictDoNothing(),
				)
			}
			await db.batch(
				statements as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]],
			)
		}

		const runtimeValues =
			Object.keys(runtimeMatchResult.transformationValues).length > 0
				? JSON.stringify(runtimeMatchResult.transformationValues)
				: null
		const runtimeTransformations =
			runtimeMatchResult.transformations.length > 0
				? JSON.stringify(runtimeMatchResult.transformations)
				: null

		const existingVerifiedContracts = await db
			.select({
				id: verifiedContractsTable.id,
				compilationId: verifiedContractsTable.compilationId,
				creationMatch: verifiedContractsTable.creationMatch,
				runtimeMetadataMatch: verifiedContractsTable.runtimeMetadataMatch,
				creationMetadataMatch: verifiedContractsTable.creationMetadataMatch,
			})
			.from(verifiedContractsTable)
			.where(eq(verifiedContractsTable.deploymentId, deploymentId))

		const existingExactVerification = existingVerifiedContracts.find(
			(verification) =>
				verification.runtimeMetadataMatch === true ||
				verification.creationMetadataMatch === true,
		)
		const existingSameCompilationVerification = existingVerifiedContracts.find(
			(verification) => verification.compilationId === compilationId,
		)
		const existingVerification =
			existingSameCompilationVerification ?? existingVerifiedContracts.at(0)

		let verifiedContractId: number | null = null

		if (existingExactVerification) {
			verifiedContractId = existingExactVerification.id
		} else if (existingVerification && isExactMatch) {
			await db
				.update(verifiedContractsTable)
				.set({
					compilationId,
					// Keep a creation match proven for this compilation when this submission could not re-prove it.
					...(creationMatched ||
					existingVerification.compilationId !== compilationId
						? creationColumns
						: {}),
					runtimeMatch: true,
					runtimeMetadataMatch: true,
					runtimeValues,
					runtimeTransformations,
					updatedAt: new Date().toISOString(),
					updatedBy: auditUser,
				})
				.where(eq(verifiedContractsTable.id, existingVerification.id))
			verifiedContractId = existingVerification.id
		} else if (
			existingVerification &&
			creationMatched &&
			!existingVerification.creationMatch &&
			existingVerification.compilationId === compilationId
		) {
			// Same partial compilation, now with its creation input matched as well.
			await db
				.update(verifiedContractsTable)
				.set({
					...creationColumns,
					updatedAt: new Date().toISOString(),
					updatedBy: auditUser,
				})
				.where(eq(verifiedContractsTable.id, existingVerification.id))
			verifiedContractId = existingVerification.id
		} else if (existingVerification) {
			verifiedContractId = existingVerification.id
		} else {
			await db
				.insert(verifiedContractsTable)
				.values({
					deploymentId,
					compilationId,
					...creationColumns,
					runtimeMatch: true,
					runtimeMetadataMatch: isExactMatch,
					runtimeValues,
					runtimeTransformations,
					createdBy: auditUser,
					updatedBy: auditUser,
				})
				.onConflictDoNothing()

			const verificationResult = await db
				.select({ id: verifiedContractsTable.id })
				.from(verifiedContractsTable)
				.where(
					and(
						eq(verifiedContractsTable.deploymentId, deploymentId),
						eq(verifiedContractsTable.compilationId, compilationId),
					),
				)
				.limit(1)

			verifiedContractId = verificationResult.at(0)?.id ?? null
		}

		// Mark job as completed (clear any stale timeout/error fields)
		await db
			.update(verificationJobsTable)
			.set({
				completedAt: new Date().toISOString(),
				verifiedContractId,
				errorCode: null,
				errorId: null,
				errorData: null,
				compilationTime: Date.now() - startTime,
			})
			.where(eq(verificationJobsTable.id, jobId))
	} catch (error) {
		logger.error('verification_job_failed', {
			error: formatError(error),
			jobId,
			chainId,
			address,
		})
		await db
			.update(verificationJobsTable)
			.set({
				completedAt: new Date().toISOString(),
				errorCode: 'internal_error',
				errorId: globalThis.crypto.randomUUID(),
				errorData: JSON.stringify({
					message: error instanceof Error ? error.message : 'Unknown error',
				}),
				compilationTime: Date.now() - startTime,
			})
			.where(eq(verificationJobsTable.id, jobId))
	}
}

/**
 * Why a compiled contract cannot be stored, or null when it can. Every stored verification needs
 * the ABI and bytecode, and a Solidity (solc or solar) one also needs metadata naming at least one
 * submitted source, since the stored sources are the submitted ones the metadata lists. Checked
 * before anything is written, so an incomplete output never leaves a compilation behind for later
 * jobs to reuse.
 */
export function missingCompilerOutput(parameters: {
	compiledContract: unknown
	sources: Record<string, unknown>
	isVyper: boolean
}): string | null {
	const { compiledContract, sources, isVyper } = parameters
	const contract = (compiledContract ?? {}) as {
		abi?: unknown
		metadata?: unknown
		evm?: {
			bytecode?: { object?: unknown }
			deployedBytecode?: { object?: unknown }
		}
	}
	if (!Array.isArray(contract.abi)) return 'has no ABI'
	if (
		typeof contract.evm?.bytecode?.object !== 'string' ||
		typeof contract.evm?.deployedBytecode?.object !== 'string'
	)
		return 'has no bytecode'
	if (isVyper) return null
	if (typeof contract.metadata !== 'string' || contract.metadata === '')
		return 'has no metadata'
	const metadataSources = getCompilerMetadataSourcePaths(contract.metadata)
	if (![...metadataSources].some((path) => Object.hasOwn(sources, path)))
		return 'has metadata that lists none of the submitted sources'
	return null
}

export { runVerificationJob, verifyRoute }
