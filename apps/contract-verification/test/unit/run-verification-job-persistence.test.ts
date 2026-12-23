import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { env } from 'cloudflare:test'
import { Hash, Hex } from 'ox'
import { describe, expect, it } from 'vitest'

import * as DB from '#database/schema.ts'
import { ChainRegistry } from '#lib/chain-registry.ts'
import { runVerificationJob as runVerificationJobWithRegistry } from '#route.verify.ts'
import { staticChains } from '#wagmi.config.ts'

// Tests exercise the job directly against the static chain registry.
const runVerificationJob = (
	jobEnv: Parameters<typeof runVerificationJobWithRegistry>[0],
	job: Parameters<typeof runVerificationJobWithRegistry>[1],
	deps?: Parameters<typeof runVerificationJobWithRegistry>[3],
) =>
	runVerificationJobWithRegistry(
		jobEnv,
		job,
		ChainRegistry.fromStatic(staticChains),
		deps,
	)
import { counterFixture, counterSource } from '../fixtures/counter.fixture.ts'

const JOB_DEFAULTS = {
	chainId: counterFixture.chainId,
	address: counterFixture.address,
	stdJsonInput: counterFixture.stdJsonInput,
	compilerVersion: counterFixture.compilerVersion,
	contractIdentifier: counterFixture.contractIdentifier,
} as const

async function insertJobRow(jobId: string) {
	const db = drizzle(env.CONTRACTS_DB)
	await db.insert(DB.verificationJobsTable).values({
		id: jobId,
		chainId: JOB_DEFAULTS.chainId,
		contractAddress: Hex.toBytes(JOB_DEFAULTS.address),
		verificationEndpoint: '/v2/verify',
	})
}

async function getJobRow(jobId: string) {
	const db = drizzle(env.CONTRACTS_DB)
	const rows = await db
		.select()
		.from(DB.verificationJobsTable)
		.where(eq(DB.verificationJobsTable.id, jobId))
		.limit(1)
	return rows.at(0) ?? null
}

function makeContainerStub(solcOutput?: unknown) {
	return {
		getContainer: () => ({
			fetch: async (request: Request) => {
				const url = new URL(request.url)
				if (request.method === 'POST' && url.pathname === '/compile') {
					return Response.json(solcOutput ?? counterFixture.solcOutput, {
						status: 200,
					})
				}
				throw new Error(
					`Unexpected container request: ${request.method} ${url.pathname}`,
				)
			},
		}),
	}
}

function makeClientStub() {
	return {
		createPublicClient: () => ({
			getCode: async () => counterFixture.onchainRuntimeBytecode,
		}),
	}
}

/**
 * Compile output whose contract metadata lists `sourcePath` instead of
 * "Counter.sol" — mirrors real solc output, where metadata.sources uses the
 * submitted source keys. Sources not listed in the compiler metadata are
 * excluded from persistence (source-injection hardening).
 */
function solcOutputWithMetadataSource(sourcePath: string) {
	const entry = counterFixture.solcOutput.contracts['Counter.sol']?.Counter
	if (!entry) throw new Error('fixture contract entry missing')
	const metadata = JSON.parse(entry.metadata) as {
		sources: Record<string, unknown>
	}
	metadata.sources = { [sourcePath]: metadata.sources['Counter.sol'] }
	return {
		...counterFixture.solcOutput,
		contracts: {
			'Counter.sol': {
				Counter: { ...entry, metadata: JSON.stringify(metadata) },
			},
		},
	}
}

// ---------------------------------------------------------------------------
// 1. Suffix-path contract lookup fallback
// ---------------------------------------------------------------------------
describe('runVerificationJob – suffix-path contract lookup fallback', () => {
	it('finds the contract when the compiler output uses a prefixed path', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		// Build a solcOutput where the contract is stored under a prefixed path
		// e.g. "project/Counter.sol" instead of "Counter.sol"
		const originalEntry =
			counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!originalEntry) throw new Error('fixture contract entry missing')

		const prefixedOutput = {
			...counterFixture.solcOutput,
			contracts: {
				// Remove the original key; use a prefixed version only
				'project/Counter.sol': {
					Counter: originalEntry,
				},
			},
		}

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub(prefixedOutput),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBeNull()
		expect(job?.verifiedContractId).not.toBeNull()
	})

	it('finds the contract when the output path ends with /contractPath', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const originalEntry =
			counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!originalEntry) throw new Error('fixture contract entry missing')

		const prefixedOutput = {
			...counterFixture.solcOutput,
			contracts: {
				'/home/user/repo/src/Counter.sol': {
					Counter: originalEntry,
				},
			},
		}

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub(prefixedOutput),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBeNull()
		expect(job?.verifiedContractId).not.toBeNull()
	})

	it('returns contract_not_found_in_output when no suffix match exists', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const originalEntry =
			counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!originalEntry) throw new Error('fixture contract entry missing')

		const unrelatedOutput = {
			...counterFixture.solcOutput,
			contracts: {
				'OtherFile.sol': {
					Counter: originalEntry,
				},
			},
		}

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub(unrelatedOutput),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBe('contract_not_found_in_output')
	})
})

describe('runVerificationJob – resolved contract path', () => {
	const originalEntry =
		counterFixture.solcOutput.contracts['Counter.sol']?.Counter
	if (!originalEntry) throw new Error('fixture contract entry missing')

	async function runWithOutputPaths(
		outputPaths: string[],
		contractIdentifier: string = JOB_DEFAULTS.contractIdentifier,
	) {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)
		const output = {
			...counterFixture.solcOutput,
			contracts: Object.fromEntries(
				outputPaths.map((path) => [path, { Counter: originalEntry }]),
			),
		}
		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId, contractIdentifier },
			{ ...makeClientStub(), ...makeContainerStub(output) },
		)
		return getJobRow(jobId)
	}

	it('stores the output path the contract was found under', async () => {
		const job = await runWithOutputPaths(['project/Counter.sol'])
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const [compilation] = await db.select().from(DB.compiledContractsTable)
		expect(compilation?.fullyQualifiedName).toBe('project/Counter.sol:Counter')
	})

	it('stores an absolute output path normalized like its sources', async () => {
		const job = await runWithOutputPaths(
			['/home/user/repo/src/Counter.sol'],
			'src/Counter.sol:Counter',
		)
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const [compilation] = await db.select().from(DB.compiledContractsTable)
		expect(compilation?.fullyQualifiedName).toBe('src/Counter.sol:Counter')
	})

	it('does not match an output path that only ends with the same characters', async () => {
		const job = await runWithOutputPaths(['MyCounter.sol'])
		expect(job?.errorCode).toBe('contract_not_found_in_output')
	})

	it('does not match any output path for an empty contract path', async () => {
		const job = await runWithOutputPaths(['project/Counter.sol'], ':Counter')
		expect(job?.errorCode).toBe('contract_not_found_in_output')
	})

	it('does not pick between several output paths ending with the contract path', async () => {
		const job = await runWithOutputPaths(['a/Counter.sol', 'b/Counter.sol'])
		expect(job?.errorCode).toBe('contract_not_found_in_output')

		const db = drizzle(env.CONTRACTS_DB)
		expect(await db.select().from(DB.compiledContractsTable)).toHaveLength(0)
	})

	it('counts only output paths that hold the contract name as their own key', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)
		const output = {
			...counterFixture.solcOutput,
			contracts: {
				'a/Counter.sol': { toString: originalEntry },
				'b/Counter.sol': { Counter: originalEntry },
			},
		}
		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId, contractIdentifier: 'Counter.sol:toString' },
			{ ...makeClientStub(), ...makeContainerStub(output) },
		)
		expect((await getJobRow(jobId))?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const [compilation] = await db.select().from(DB.compiledContractsTable)
		expect(compilation?.fullyQualifiedName).toBe('a/Counter.sol:toString')
	})
})

// ---------------------------------------------------------------------------
// 2. Signature persistence for mixed ABI items (function/event/error)
// ---------------------------------------------------------------------------
describe('runVerificationJob – compiled_contracts_signatures persistence', () => {
	it('persists canonical signatures for tuple parameters', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const originalEntry =
			counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!originalEntry) throw new Error('fixture contract entry missing')

		const pair = [{ type: 'address' }, { type: 'uint256' }]
		const abi = [
			{
				type: 'function',
				name: 'submit',
				inputs: [{ type: 'tuple', components: pair }, { type: 'bool' }],
			},
			{
				type: 'event',
				name: 'Orders',
				inputs: [{ type: 'tuple[]', components: pair }],
			},
			{
				type: 'error',
				name: 'InvalidOrders',
				inputs: [
					{
						type: 'tuple[2][]',
						components: [
							{ type: 'bytes32' },
							{ type: 'tuple', components: pair },
						],
					},
				],
			},
		]

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub({
					...counterFixture.solcOutput,
					contracts: { 'Counter.sol': { Counter: { ...originalEntry, abi } } },
				}),
			},
		)
		expect((await getJobRow(jobId))?.errorCode).toBeNull()

		const rows = await drizzle(env.CONTRACTS_DB)
			.select({
				signature: DB.signaturesTable.signature,
				hash: DB.signaturesTable.signatureHash32,
			})
			.from(DB.signaturesTable)
		expect(rows.map((row) => row.signature).toSorted()).toEqual([
			'InvalidOrders((bytes32,(address,uint256))[2][])',
			'Orders((address,uint256)[])',
			'submit((address,uint256),bool)',
		])
		for (const row of rows) {
			expect(Hex.fromBytes(new Uint8Array(row.hash as ArrayBuffer))).toBe(
				Hash.keccak256(Hex.fromString(row.signature)),
			)
		}
	})

	it('replaces unexpanded tuple signatures when a compilation is reused', async () => {
		const db = drizzle(env.CONTRACTS_DB)
		const entry = counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!entry) throw new Error('fixture contract entry missing')

		const pair = [{ type: 'address' }, { type: 'uint256' }]
		const abi = [
			{
				type: 'function',
				name: 'submit',
				inputs: [{ type: 'tuple', components: pair }],
			},
			{
				type: 'event',
				name: 'Orders',
				inputs: [{ type: 'tuple[]', components: pair }],
			},
			{ type: 'function', name: 'count', inputs: [] },
		]
		const verify = async (address: `0x${string}`) => {
			const jobId = globalThis.crypto.randomUUID()
			await insertJobRow(jobId)
			await runVerificationJob(
				env,
				{ ...JOB_DEFAULTS, address, jobId },
				{
					...makeClientStub(),
					...makeContainerStub({
						...counterFixture.solcOutput,
						contracts: { 'Counter.sol': { Counter: { ...entry, abi } } },
					}),
				},
			)
			expect((await getJobRow(jobId))?.errorCode).toBeNull()
		}
		const link = async (
			compilationId: string,
			signature: string,
			signatureType: DB.SignatureType,
		) => {
			const signatureHash32 = Hex.toBytes(
				Hash.keccak256(Hex.fromString(signature)),
			)
			await db
				.insert(DB.signaturesTable)
				.values({ signatureHash32, signature })
				.onConflictDoNothing()
			await db.insert(DB.compiledContractsSignaturesTable).values({
				id: globalThis.crypto.randomUUID(),
				compilationId,
				signatureHash32,
				signatureType,
			})
		}
		const linked = async (compilationId: string) =>
			(
				await db
					.select({ signature: DB.signaturesTable.signature })
					.from(DB.compiledContractsSignaturesTable)
					.innerJoin(
						DB.signaturesTable,
						eq(
							DB.compiledContractsSignaturesTable.signatureHash32,
							DB.signaturesTable.signatureHash32,
						),
					)
					.where(
						eq(
							DB.compiledContractsSignaturesTable.compilationId,
							compilationId,
						),
					)
			)
				.map((row) => row.signature)
				.toSorted()

		await verify(JOB_DEFAULTS.address)
		const [compilation] = await db.select().from(DB.compiledContractsTable)
		if (!compilation) throw new Error('compilation missing')
		const otherId = globalThis.crypto.randomUUID()
		await db.insert(DB.compiledContractsTable).values({
			...compilation,
			id: otherId,
			version: 'other',
		})

		// Restore the rows as they were stored before tuples were expanded.
		await db.delete(DB.compiledContractsSignaturesTable)
		await link(compilation.id, 'submit(tuple)', 'function')
		await link(compilation.id, 'Orders(tuple[])', 'event')
		await link(compilation.id, 'unrelated(uint256)', 'error')
		await link(otherId, 'submit(tuple)', 'function')

		await verify('0x3333333333333333333333333333333333333333')

		expect(await db.select().from(DB.verifiedContractsTable)).toHaveLength(2)
		expect(await linked(compilation.id)).toEqual([
			'Orders((address,uint256)[])',
			'count()',
			'submit((address,uint256))',
			'unrelated(uint256)',
		])
		expect(await linked(otherId)).toEqual(['submit(tuple)'])
	})

	it('persists function, event, and error signatures from ABI', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		// Extend the Counter ABI with a custom error
		const originalEntry =
			counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!originalEntry) throw new Error('fixture contract entry missing')

		const extendedAbi = [
			...originalEntry.abi,
			{
				inputs: [
					{ internalType: 'uint256', name: 'requested', type: 'uint256' },
					{ internalType: 'uint256', name: 'available', type: 'uint256' },
				],
				name: 'InsufficientBalance',
				type: 'error',
			},
		]

		const solcOutputWithError = {
			...counterFixture.solcOutput,
			contracts: {
				'Counter.sol': {
					Counter: {
						...originalEntry,
						abi: extendedAbi,
					},
				},
			},
		}

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub(solcOutputWithError),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)

		// Query all signatures linked to this compilation
		const sigLinks = await db
			.select({
				signature: DB.signaturesTable.signature,
				signatureType: DB.compiledContractsSignaturesTable.signatureType,
			})
			.from(DB.compiledContractsSignaturesTable)
			.innerJoin(
				DB.signaturesTable,
				eq(
					DB.compiledContractsSignaturesTable.signatureHash32,
					DB.signaturesTable.signatureHash32,
				),
			)

		const byType = (t: string) => sigLinks.filter((s) => s.signatureType === t)

		const functions = byType('function')
		const events = byType('event')
		const errors = byType('error')

		// The Counter ABI has these named items:
		// functions: count(), decrement(), increment(), owner(), setCount(uint256)
		// events:    CountChanged(uint256)
		// errors:    InsufficientBalance(uint256,uint256) (added above)
		expect(functions.map((f) => f.signature).sort()).toEqual([
			'count()',
			'decrement()',
			'increment()',
			'owner()',
			'setCount(uint256)',
		])

		expect(events.map((e) => e.signature)).toEqual(['CountChanged(uint256)'])

		expect(errors.map((e) => e.signature)).toEqual([
			'InsufficientBalance(uint256,uint256)',
		])
	})
})

// ---------------------------------------------------------------------------
// 3. Source path normalization persistence for odd input paths
// ---------------------------------------------------------------------------
describe('runVerificationJob – source path normalization persistence', () => {
	it('normalizes absolute source paths before persisting to compiled_contracts_sources', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		// Use an absolute path as the source key
		const oddSourcePath = '/home/user/project/src/Counter.sol'
		const stdJsonInputWithAbsPath = {
			...counterFixture.stdJsonInput,
			sources: {
				[oddSourcePath]: { content: counterSource },
			},
		}

		// The compiler output still references "Counter.sol" in its contracts map
		await runVerificationJob(
			env,
			{
				...JOB_DEFAULTS,
				jobId,
				stdJsonInput: stdJsonInputWithAbsPath,
			},
			{
				...makeClientStub(),
				...makeContainerStub(solcOutputWithMetadataSource(oddSourcePath)),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const sources = await db
			.select({ path: DB.compiledContractsSourcesTable.path })
			.from(DB.compiledContractsSourcesTable)

		expect(sources).toHaveLength(1)
		// normalizeSourcePath strips the prefix up to /src/ yielding "src/Counter.sol"
		expect(sources[0]?.path).toBe('src/Counter.sol')
	})

	it('preserves relative paths that are already clean', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub(),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const sources = await db
			.select({ path: DB.compiledContractsSourcesTable.path })
			.from(DB.compiledContractsSourcesTable)

		expect(sources).toHaveLength(1)
		// "Counter.sol" is already relative, should pass through unchanged
		expect(sources[0]?.path).toBe('Counter.sol')
	})

	it('normalizes /contracts/ prefix in source paths', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const oddSourcePath = '/opt/build/contracts/Counter.sol'
		const stdJsonInputWithAbsPath = {
			...counterFixture.stdJsonInput,
			sources: {
				[oddSourcePath]: { content: counterSource },
			},
		}

		await runVerificationJob(
			env,
			{
				...JOB_DEFAULTS,
				jobId,
				stdJsonInput: stdJsonInputWithAbsPath,
			},
			{
				...makeClientStub(),
				...makeContainerStub(solcOutputWithMetadataSource(oddSourcePath)),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const sources = await db
			.select({ path: DB.compiledContractsSourcesTable.path })
			.from(DB.compiledContractsSourcesTable)

		expect(sources).toHaveLength(1)
		expect(sources[0]?.path).toBe('contracts/Counter.sol')
	})

	it('falls back to filename for unrecognized absolute paths', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const oddSourcePath = '/weird/deep/nested/Counter.sol'
		const stdJsonInputWithAbsPath = {
			...counterFixture.stdJsonInput,
			sources: {
				[oddSourcePath]: { content: counterSource },
			},
		}

		await runVerificationJob(
			env,
			{
				...JOB_DEFAULTS,
				jobId,
				stdJsonInput: stdJsonInputWithAbsPath,
			},
			{
				...makeClientStub(),
				...makeContainerStub(solcOutputWithMetadataSource(oddSourcePath)),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.errorCode).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const sources = await db
			.select({ path: DB.compiledContractsSourcesTable.path })
			.from(DB.compiledContractsSourcesTable)

		expect(sources).toHaveLength(1)
		// No recognized pattern → falls back to filename
		expect(sources[0]?.path).toBe('Counter.sol')
	})

	it('does not publish a compilation when compiler source paths collide', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const decoyPath = '/decoy/src/Counter.sol'
		const compiledPath = '/attacker/src/Counter.sol'
		const output = solcOutputWithMetadataSource(compiledPath)
		const contract = output.contracts['Counter.sol']?.Counter
		if (!contract) throw new Error('fixture contract entry missing')
		const metadata = JSON.parse(contract.metadata) as {
			sources: Record<string, unknown>
		}
		metadata.sources = {
			[decoyPath]: metadata.sources[compiledPath],
			[compiledPath]: metadata.sources[compiledPath],
		}

		await runVerificationJob(
			env,
			{
				...JOB_DEFAULTS,
				jobId,
				stdJsonInput: {
					...counterFixture.stdJsonInput,
					sources: {
						[decoyPath]: {
							content:
								'contract Counter { function count() public pure returns (uint256) { return 0; } }',
						},
						[compiledPath]: { content: counterSource },
					},
				},
			},
			{
				...makeClientStub(),
				...makeContainerStub({
					...output,
					contracts: {
						'Counter.sol': {
							Counter: { ...contract, metadata: JSON.stringify(metadata) },
						},
					},
				}),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.errorCode).toBe('source_path_collision')
		expect(job?.verifiedContractId).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		expect(await db.select().from(DB.verifiedContractsTable)).toHaveLength(0)
		expect(await db.select().from(DB.compiledContractsTable)).toHaveLength(0)
	})
})

describe('runVerificationJob – incomplete compiler output', () => {
	const entry = counterFixture.solcOutput.contracts['Counter.sol']?.Counter
	if (!entry) throw new Error('fixture contract entry missing')

	async function runWithContract(contract: Record<string, unknown>) {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)
		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub({
					...counterFixture.solcOutput,
					contracts: { 'Counter.sol': { Counter: contract } },
				}),
			},
		)
		return getJobRow(jobId)
	}

	async function expectNothingStored() {
		const db = drizzle(env.CONTRACTS_DB)
		expect(await db.select().from(DB.compiledContractsTable)).toHaveLength(0)
		expect(await db.select().from(DB.verifiedContractsTable)).toHaveLength(0)
		expect(
			await db.select().from(DB.compiledContractsSourcesTable),
		).toHaveLength(0)
	}

	it('stores nothing when the output has no ABI', async () => {
		const { abi: _, ...contract } = entry
		const job = await runWithContract(contract)
		expect(job?.errorCode).toBe('incomplete_compiler_output')
		expect(job?.verifiedContractId).toBeNull()
		await expectNothingStored()
	})

	it('stores nothing when the ABI is not an array', async () => {
		const job = await runWithContract({ ...entry, abi: {} })
		expect(job?.errorCode).toBe('incomplete_compiler_output')
		await expectNothingStored()
	})

	it('stores nothing when the output has no metadata', async () => {
		const { metadata: _, ...contract } = entry
		const job = await runWithContract(contract)
		expect(job?.errorCode).toBe('incomplete_compiler_output')
		await expectNothingStored()
	})

	it('stores nothing when the metadata lists none of the submitted sources', async () => {
		const metadata = JSON.parse(entry.metadata) as {
			sources: Record<string, unknown>
		}
		metadata.sources = { 'Other.sol': metadata.sources['Counter.sol'] }
		const job = await runWithContract({
			...entry,
			metadata: JSON.stringify(metadata),
		})
		expect(job?.errorCode).toBe('incomplete_compiler_output')
		await expectNothingStored()
	})

	it('verifies a later complete submission of the same bytecode', async () => {
		const { abi: _, ...contract } = entry
		await runWithContract(contract)

		const job = await runWithContract(entry)
		expect(job?.errorCode).toBeNull()
		expect(job?.verifiedContractId).not.toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const [compilation] = await db.select().from(DB.compiledContractsTable)
		const artifacts = JSON.parse(compilation?.compilationArtifacts ?? '{}') as {
			abi?: unknown
		}
		expect(artifacts.abi).toBeInstanceOf(Array)
		expect(
			await db.select().from(DB.compiledContractsSourcesTable),
		).toHaveLength(1)
	})
})

// ---------------------------------------------------------------------------
// 4. ABI with unsupported / malformed items
// ---------------------------------------------------------------------------
describe('runVerificationJob – ABI with unsupported/malformed items', () => {
	it('skips constructor, receive, and fallback ABI items without failing', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const originalEntry =
			counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!originalEntry) throw new Error('fixture contract entry missing')

		// Build an ABI that includes unsupported types alongside real ones
		const mixedAbi = [
			// constructor – no name, no signature
			{
				inputs: [
					{ internalType: 'uint256', name: 'initialCount', type: 'uint256' },
				],
				stateMutability: 'nonpayable',
				type: 'constructor',
			},
			// receive – no name, no signature
			{ stateMutability: 'payable', type: 'receive' },
			// fallback – no name, no signature
			{ stateMutability: 'nonpayable', type: 'fallback' },
			// a valid function
			{
				inputs: [],
				name: 'count',
				outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
				stateMutability: 'view',
				type: 'function',
			},
			// a valid event
			{
				anonymous: false,
				inputs: [
					{
						indexed: false,
						internalType: 'uint256',
						name: 'newCount',
						type: 'uint256',
					},
				],
				name: 'CountChanged',
				type: 'event',
			},
			// an item with an unknown type (future-proofing)
			{
				inputs: [],
				name: 'SomeFutureThing',
				type: 'someFutureType',
			},
		]

		const solcOutputMixed = {
			...counterFixture.solcOutput,
			contracts: {
				'Counter.sol': {
					Counter: {
						...originalEntry,
						abi: mixedAbi,
					},
				},
			},
		}

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				...makeClientStub(),
				...makeContainerStub(solcOutputMixed),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBeNull()
		expect(job?.verifiedContractId).not.toBeNull()

		// Only the function and event should have signatures persisted
		const db = drizzle(env.CONTRACTS_DB)
		const sigLinks = await db
			.select({
				signature: DB.signaturesTable.signature,
				signatureType: DB.compiledContractsSignaturesTable.signatureType,
			})
			.from(DB.compiledContractsSignaturesTable)
			.innerJoin(
				DB.signaturesTable,
				eq(
					DB.compiledContractsSignaturesTable.signatureHash32,
					DB.signaturesTable.signatureHash32,
				),
			)

		expect(sigLinks).toHaveLength(2)
		const signatures = sigLinks.map((s) => s.signature).sort()
		expect(signatures).toEqual(['CountChanged(uint256)', 'count()'])
	})
})

describe('runVerificationJob – library call protection', () => {
	it.each([
		{ embeddedAddress: counterFixture.address.slice(2), expectedError: null },
		{ embeddedAddress: 'ff'.repeat(20), expectedError: 'no_match' },
	])('only verifies a library whose embedded address belongs to its deployment ($expectedError)', async ({
		embeddedAddress,
		expectedError,
	}) => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		const contract = counterFixture.solcOutput.contracts['Counter.sol']?.Counter
		if (!contract) throw new Error('fixture contract entry missing')
		const runtime = contract.evm.deployedBytecode.object
		const onchainBytecode = `0x73${embeddedAddress}${runtime}` as const
		const output = {
			...counterFixture.solcOutput,
			contracts: {
				'Counter.sol': {
					Counter: {
						...contract,
						evm: {
							...contract.evm,
							deployedBytecode: {
								...contract.evm.deployedBytecode,
								object: `73${'00'.repeat(20)}${runtime}`,
							},
						},
					},
				},
			},
		}

		await runVerificationJob(
			env,
			{ ...JOB_DEFAULTS, jobId },
			{
				createPublicClient: () => ({ getCode: async () => onchainBytecode }),
				...makeContainerStub(output),
			},
		)

		const job = await getJobRow(jobId)
		expect(job?.errorCode).toBe(expectedError)
		expect(job?.verifiedContractId === null).toBe(expectedError !== null)
		const db = drizzle(env.CONTRACTS_DB)
		expect(await db.select().from(DB.verifiedContractsTable)).toHaveLength(
			expectedError === null ? 1 : 0,
		)
	})
})

describe('runVerificationJob – solc version normalization and validation', () => {
	it('rejects a bogus commit suffix without persisting a compilation', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		await runVerificationJob(
			env,
			{
				...JOB_DEFAULTS,
				jobId,
				compilerVersion: '0.8.30+commit.deadbeef',
			},
			{ ...makeClientStub(), ...makeContainerStub() },
		)

		const job = await getJobRow(jobId)
		expect(job?.completedAt).not.toBeNull()
		expect(job?.errorCode).toBe('compiler_version_mismatch')
		expect(job?.verifiedContractId).toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		expect(await db.select().from(DB.compiledContractsTable)).toHaveLength(0)
		expect(await db.select().from(DB.verifiedContractsTable)).toHaveLength(0)
	})

	it('stores the canonical version from compiler metadata when a tag-only version is submitted', async () => {
		const jobId = globalThis.crypto.randomUUID()
		await insertJobRow(jobId)

		await runVerificationJob(
			env,
			{
				...JOB_DEFAULTS,
				jobId,
				compilerVersion: 'v0.8.30',
			},
			{ ...makeClientStub(), ...makeContainerStub() },
		)

		const job = await getJobRow(jobId)
		expect(job?.errorCode).toBeNull()
		expect(job?.verifiedContractId).not.toBeNull()

		const db = drizzle(env.CONTRACTS_DB)
		const [compilation] = await db.select().from(DB.compiledContractsTable)
		expect(compilation?.version).toBe('0.8.30+commit.73712a01')
	})
})
