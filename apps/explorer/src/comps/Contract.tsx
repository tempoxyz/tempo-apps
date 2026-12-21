import type { Address } from 'ox'
import * as React from 'react'
import type { Abi } from 'viem'
import { Link } from '@tanstack/react-router'
import { useBytecode, usePublicClient } from 'wagmi'
import { ConnectWallet } from '#comps/ConnectWallet.tsx'
import { AbiViewer } from '#comps/ContractAbi.tsx'
import { ContractReader } from '#comps/ContractReader.tsx'
import { SourceSection } from '#comps/ContractSource.tsx'
import { ContractWriter } from '#comps/ContractWriter.tsx'
import { cx } from '#lib/css'
import { ellipsis } from '#lib/chars.ts'
import type { ContractSource } from '#lib/domain/contract-source.ts'
import {
	autoloadAbi,
	getContractAbi,
	isInferredAbi,
	resolveInteractAbi,
} from '#lib/domain/contracts.ts'
import {
	detectProxy,
	type ProxyInfo,
	type ProxyType,
} from '#lib/domain/proxy.ts'
import { isTip20Address } from '#lib/domain/tip20.ts'
import { useCopy, useDownload } from '#lib/hooks.ts'
import ChevronDownIcon from '~icons/lucide/chevron-down'
import CopyIcon from '~icons/lucide/copy'
import DownloadIcon from '~icons/lucide/download'
import ExternalLinkIcon from '~icons/lucide/external-link'

const proxyTypeUrls: Record<ProxyType, string> = {
	'EIP-1967': 'https://eips.ethereum.org/EIPS/eip-1967',
	'EIP-1822': 'https://eips.ethereum.org/EIPS/eip-1822',
	Beacon: 'https://eips.ethereum.org/EIPS/eip-1967#beacon-contract-address',
	Legacy: 'https://docs.openzeppelin.com/contracts/4.x/api/proxy',
	'EIP-1167': 'https://eips.ethereum.org/EIPS/eip-1167',
}

function proxyTypeUrl(type: ProxyType | undefined): string {
	return type ? proxyTypeUrls[type] : proxyTypeUrls['EIP-1967']
}

function hasFunctions(abi: Abi | null | undefined): abi is Abi {
	return Boolean(abi?.some((item) => item.type === 'function'))
}

function functionKey(item: Abi[number]): string | null {
	if (item.type !== 'function') return null
	return `${item.name}(${item.inputs.map((input) => input.type).join(',')})`
}

/** True when `abi` has a function that `other` lacks. */
function hasFunctionsMissingFrom(abi: Abi, other: Abi): boolean {
	const otherKeys = new Set(other.map(functionKey))
	return abi.some((item) => {
		const key = functionKey(item)
		return key !== null && !otherKeys.has(key)
	})
}

function InferredAbiNotice({ abi }: { abi: Abi }): React.JSX.Element | null {
	if (!isInferredAbi(abi)) return null
	return (
		<p className="px-[16px] py-[10px] text-[13px] text-secondary border-b border-dashed border-distinct">
			Inferred ABI: function names, read/write classifications, and return types
			may be incomplete or incorrect. Verify the contract source for an accurate
			ABI.
		</p>
	)
}

/**
 * One line of how a verified contract was compiled: compiler and version, language, optimizer,
 * EVM version and how its bytecode matched.
 */
function CompilationSummary(props: {
	source: ContractSource
}): React.JSX.Element | null {
	const { source } = props
	if (source.kind !== 'verified') return null
	const { compilation } = source
	const settings = compilation.compilerSettings
	const items: Array<{ label: string; value: string }> = [
		{
			label: 'Compiler',
			value: `${compilation.compiler} ${compilation.compilerVersion}`,
		},
		{ label: 'Language', value: compilation.language },
	]
	if (settings.optimizer)
		items.push({
			label: 'Optimizer',
			value: settings.optimizer.enabled
				? `${settings.optimizer.runs} runs`
				: 'off',
		})
	if (settings.evmVersion)
		items.push({ label: 'EVM', value: settings.evmVersion })
	if (settings.viaIR) items.push({ label: 'Via IR', value: 'yes' })
	const match = source.runtimeMatch ?? source.match
	if (match)
		items.push({
			label: 'Match',
			value: match === 'exact_match' ? 'exact' : 'partial',
		})
	return (
		<section
			aria-label="Compilation"
			className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px] px-[16px] py-[10px] copy-13 border-b border-solid border-distinct"
		>
			{items.map((item) => (
				<span key={item.label} className="whitespace-nowrap">
					<span className="text-tertiary">{item.label}</span>{' '}
					<span className="text-secondary font-mono break-all whitespace-normal">
						{item.value}
					</span>
				</span>
			))}
		</section>
	)
}

/**
 * Contract tab content - shows ABI and Source
 */
export function ContractTabContent(props: {
	address: Address.Address
	abi?: Abi
	docsUrl?: string
	isLoadingContractInfo?: boolean
	source?: ContractSource
}) {
	const { address, docsUrl, source } = props
	const isTip20 = isTip20Address(address)

	const { copy: copyAbi, notifying: copiedAbi } = useCopy({ timeout: 2_000 })

	const [abiExpanded, setAbiExpanded] = React.useState(false)
	const abi = props.abi ?? getContractAbi(address)

	const handleCopyAbi = React.useCallback(() => {
		if (!abi) return
		void copyAbi(JSON.stringify(abi, null, 2))
	}, [abi, copyAbi])

	const { download: downloadAbi } = useDownload({
		contentType: 'application/json',
		value: JSON.stringify(abi, null, 2),
		filename: `${address.toLowerCase()}-abi.json`,
	})

	if (!abi) {
		return (
			<div className="rounded-body bg-card-header p-[18px] h-full">
				<p className="copy-14 font-medium text-tertiary">
					{props.isLoadingContractInfo
						? `Loading contract information${ellipsis}`
						: 'No ABI available for this contract.'}
				</p>
			</div>
		)
	}

	return (
		<div className="flex flex-col h-full [&>*:last-child]:border-b-transparent">
			{/* TIP-20 Banner */}
			{isTip20 && (
				<div className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px] px-[16px] py-[10px] copy-13 text-secondary border-b border-solid border-distinct">
					<span className="whitespace-nowrap">TIP-20 Native Precompile</span>
					<span className="text-tertiary">·</span>
					<a
						href="https://tempo.xyz/developers/docs/protocol/tip20/spec/#tip20"
						target="_blank"
						rel="noopener noreferrer"
						className="text-accent hover:underline whitespace-nowrap"
					>
						Spec
					</a>
					<a
						href="https://github.com/tempoxyz/tempo/tree/main/crates/precompiles/src/tip20"
						target="_blank"
						rel="noopener noreferrer"
						className="text-accent hover:underline whitespace-nowrap"
					>
						Rust
					</a>
				</div>
			)}

			{/* Source Section */}
			{source && <CompilationSummary source={source} />}
			{source && <SourceSection {...source} docsUrl={docsUrl} />}

			{/* ABI Section */}
			<InferredAbiNotice abi={abi} />
			<CollapsibleSection
				first={!isTip20}
				title={<span title="Contract ABI">ABI</span>}
				expanded={abiExpanded}
				onToggle={() => setAbiExpanded(!abiExpanded)}
				actions={
					<>
						{copiedAbi && <span className="label-12 select-none">copied</span>}
						<button
							type="button"
							onClick={handleCopyAbi}
							className="press-down cursor-pointer hover:text-secondary p-[4px]"
							title="Copy ABI"
						>
							<CopyIcon className="size-[14px]" />
						</button>
						<button
							type="button"
							onClick={downloadAbi}
							className="press-down cursor-pointer hover:text-secondary p-[4px]"
							title="Download ABI"
						>
							<DownloadIcon className="size-[14px]" />
						</button>
						{docsUrl && !source && (
							<a
								href={docsUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="label-12 text-accent hover:underline press-down inline-flex items-center gap-[4px]"
							>
								Docs
								<ExternalLinkIcon className="size-[12px]" />
							</a>
						)}
					</>
				}
			>
				<AbiViewer abi={abi} enabled={abiExpanded} />
			</CollapsibleSection>

			{/* Bytecode Section - hidden for TIP-20 */}
			{!isTip20 && <BytecodeSection address={address} />}
		</div>
	)
}

/**
 * Collapsible section component
 */
export function CollapsibleSection(props: {
	title: React.ReactNode
	expanded: boolean
	onToggle: () => void
	actions?: React.ReactNode
	children: React.ReactNode
	first?: boolean
}) {
	const { title, expanded, onToggle, actions, children, first } = props

	return (
		<div className="flex flex-col border-b border-solid border-distinct">
			<div className="flex items-center h-auto py-[6px] shrink-0">
				<button
					type="button"
					onClick={onToggle}
					className={cx(
						'flex items-center gap-[8px] h-full pl-[16px] cursor-pointer press-down focus-visible:-outline-offset-2! py-[6px]',
						actions ? 'pr-[12px]' : 'flex-1 pr-[16px]',
						first && 'focus-visible:rounded-tl-body!',
						first && !actions && 'focus-visible:rounded-tr-body!',
					)}
				>
					<span className="copy-14 text-tertiary whitespace-nowrap font-sans">
						{title}
					</span>
					<ChevronDownIcon
						className={cx(
							'size-[14px] text-tertiary',
							!expanded && '-rotate-90',
						)}
					/>
				</button>
				{actions && (
					<div className="flex-1 min-w-0 flex items-stretch justify-end gap-[8px] text-tertiary px-[12px]">
						{actions}
					</div>
				)}
			</div>
			<div className={cx(!expanded && 'hidden')}>{children}</div>
		</div>
	)
}

/**
 * Bytecode section - shows raw bytecode
 */
function BytecodeSection(props: { address: Address.Address }) {
	const { address } = props
	const [expanded, setExpanded] = React.useState(false)
	const { copy, notifying } = useCopy({ timeout: 2000 })

	const { data: bytecode } = useBytecode({ address })

	const handleCopy = React.useCallback(() => {
		if (bytecode) void copy(bytecode)
	}, [bytecode, copy])

	const { download: downloadBytecode } = useDownload({
		value: bytecode ?? '',
		contentType: 'text/plain',
		filename: `${address.toLowerCase()}-bytecode.txt`,
	})

	return (
		<CollapsibleSection
			title="Bytecode"
			expanded={expanded}
			onToggle={() => setExpanded(!expanded)}
			actions={
				<>
					{notifying && <span className="label-12 select-none">copied</span>}
					<button
						type="button"
						onClick={handleCopy}
						className="press-down cursor-pointer hover:text-secondary p-[4px]"
						title="Copy bytecode"
					>
						<CopyIcon className="size-[14px]" />
					</button>
					<button
						type="button"
						onClick={downloadBytecode}
						className="press-down cursor-pointer hover:text-secondary p-[4px]"
						title="Download bytecode"
					>
						<DownloadIcon className="size-[14px]" />
					</button>
				</>
			}
		>
			<div className="max-h-[280px] overflow-auto px-[18px] py-[12px]">
				<pre
					className="label-12 text-primary break-all whitespace-pre-wrap"
					suppressHydrationWarning
				>
					{bytecode ?? `Loading${ellipsis}`}
				</pre>
			</div>
		</CollapsibleSection>
	)
}

/**
 * Interact tab content - shows Read and Write contract functions
 * Supports proxy passthrough - detects proxy contracts and fetches implementation ABI
 * Also allows interacting with the proxy contract's own functions
 */
export function InteractTabContent(props: {
	address: Address.Address
	abi?: Abi
	docsUrl?: string
	isLoadingContractInfo?: boolean
}) {
	const { address, docsUrl } = props
	const publicClient = usePublicClient()

	const [readExpanded, setReadExpanded] = React.useState(true)
	const [writeExpanded, setWriteExpanded] = React.useState(true)
	const [proxyFunctionsExpanded, setProxyFunctionsExpanded] =
		React.useState(false)
	const [proxyInfo, setProxyInfo] = React.useState<ProxyInfo | null>(null)
	const [implAbi, setImplAbi] = React.useState<Abi | null>(null)
	const [proxyAbi, setProxyAbi] = React.useState<Abi | null>(null)
	const [isLoadingProxy, setIsLoadingProxy] = React.useState(false)
	// An unverified proxy claim only drives the forms after the user opts in.
	const [trustUnverifiedProxy, setTrustUnverifiedProxy] = React.useState(false)

	// Detect proxy and load implementation ABI
	React.useEffect(() => {
		if (!publicClient) return

		const loadProxyInfo = async () => {
			setIsLoadingProxy(true)
			setProxyInfo(null)
			setImplAbi(null)
			setProxyAbi(null)
			setTrustUnverifiedProxy(false)
			try {
				const proxy = await detectProxy(publicClient, address)
				setProxyInfo(proxy)

				// If it's a proxy, load both implementation and proxy ABIs
				if (proxy.isProxy && proxy.implementationAddress) {
					const [loadedImplAbi, loadedProxyAbi] = await Promise.all([
						autoloadAbi(proxy.implementationAddress, { followProxies: false }),
						autoloadAbi(address, { followProxies: false }),
					])
					if (loadedImplAbi) setImplAbi(loadedImplAbi)
					if (loadedProxyAbi) setProxyAbi(loadedProxyAbi)
				}
			} catch {
				// Ignore proxy detection errors
			} finally {
				setIsLoadingProxy(false)
			}
		}

		void loadProxyInfo()
	}, [publicClient, address])

	const isProxy = proxyInfo?.isProxy ?? false
	const delegationVerified = proxyInfo?.delegationVerified ?? false
	const implementationAddress = proxyInfo?.implementationAddress
	// Event-only ABIs (bundled for log decoding) can't drive forms.
	const implHasFunctions = hasFunctions(implAbi)
	const useImplementationAbi =
		isProxy && implHasFunctions && (delegationVerified || trustUnverifiedProxy)
	// The route's ABI may come from whatsabi following the same proxy claim, so
	// an unverified proxy falls back to its own ABI, loaded without following.
	const holdBackProxyClaim =
		isProxy && !delegationVerified && !trustUnverifiedProxy

	const abi = resolveInteractAbi({
		address,
		abi: holdBackProxyClaim ? (proxyAbi ?? undefined) : props.abi,
		implementationAbi: useImplementationAbi ? implAbi : null,
	})

	const unverifiedProxyBanner = isProxy &&
		implementationAddress &&
		!delegationVerified && (
			<div className="flex flex-col gap-[6px] px-[16px] py-[10px] bg-warning-subtle border-b border-solid border-warning copy-13">
				<div className="flex flex-wrap items-center gap-[8px]">
					<span className="inline-flex items-center px-[6px] py-[2px] rounded border border-warning text-warning label-12 font-medium">
						Unverified proxy
					</span>
					<span className="text-secondary">Claims implementation:</span>
					<Link
						to="/address/$address"
						params={{ address: implementationAddress }}
						search={{ tab: 'interact' }}
						className="font-mono label-12 text-accent hover:underline"
					>
						{implementationAddress.slice(0, 10)}...
						{implementationAddress.slice(-8)}
					</Link>
				</div>
				<p className="text-secondary">
					This contract's {proxyInfo?.type} storage or implementation() call
					names that address, but its code isn't a known proxy, so the explorer
					can't confirm calls are forwarded there. Transactions go to this
					contract's own code.
				</p>
				{implHasFunctions && (
					<button
						type="button"
						onClick={() => setTrustUnverifiedProxy(!trustUnverifiedProxy)}
						className="w-fit text-accent hover:underline cursor-pointer press-down label-12"
					>
						{trustUnverifiedProxy
							? 'Show this contract’s own ABI'
							: 'Use the implementation ABI anyway'}
					</button>
				)}
			</div>
		)

	if (props.isLoadingContractInfo || isLoadingProxy) {
		return (
			<div className="rounded-body bg-card-header p-[18px] h-full">
				<p className="copy-14 font-medium text-tertiary">
					Loading contract information{ellipsis}
				</p>
			</div>
		)
	}

	if (!abi) {
		return (
			<div className="flex flex-col h-full">
				{unverifiedProxyBanner}
				<div className="rounded-body bg-card-header p-[18px] h-full">
					<p className="copy-14 font-medium text-tertiary">
						No ABI available for this contract.
					</p>
				</div>
			</div>
		)
	}

	const viaProxy = useImplementationAbi
	// Show the proxy's own functions only when they aren't already the main
	// forms and add something the implementation ABI doesn't have.
	const showProxyFunctions =
		isProxy &&
		proxyAbi !== null &&
		abi !== proxyAbi &&
		hasFunctionsMissingFrom(proxyAbi, abi)

	return (
		<div className="flex flex-col h-full [&>*:last-child]:border-b-transparent">
			{/* Proxy Info Banner */}
			{unverifiedProxyBanner}
			{isProxy && implementationAddress && delegationVerified && (
				<div className="flex items-center gap-[8px] px-[16px] py-[10px] bg-accent/10 border-b border-solid border-distinct copy-13">
					<a
						href={proxyTypeUrl(proxyInfo?.type)}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex items-center gap-[4px] px-[6px] py-[2px] bg-accent/20 text-accent hover:bg-accent/30 rounded label-12 font-medium transition-colors"
					>
						{proxyInfo?.type} Proxy
						<ExternalLinkIcon className="size-[10px]" />
					</a>
					<span className="text-secondary">Implementation:</span>
					<Link
						to="/address/$address"
						params={{ address: implementationAddress }}
						search={{ tab: 'interact' }}
						className="font-mono label-12 text-accent hover:underline"
					>
						{implementationAddress.slice(0, 10)}...
						{implementationAddress.slice(-8)}
					</Link>
				</div>
			)}

			{/* Write Contract Section (Implementation functions via proxy) */}
			<InferredAbiNotice abi={abi} />
			<CollapsibleSection
				first={!isProxy}
				title={viaProxy ? 'Write (via Proxy)' : 'Write'}
				expanded={writeExpanded}
				onToggle={() => setWriteExpanded(!writeExpanded)}
				actions={<ConnectWallet />}
			>
				<div className="px-[10px] pb-[10px]">
					<ContractWriter address={address} abi={abi} />
				</div>
			</CollapsibleSection>

			{/* Read Contract Section (Implementation functions via proxy) */}
			<CollapsibleSection
				title={viaProxy ? 'Read (via Proxy)' : 'Read'}
				expanded={readExpanded}
				onToggle={() => setReadExpanded(!readExpanded)}
			>
				<div className="px-[10px] pb-[10px]">
					<ContractReader address={address} abi={abi} docsUrl={docsUrl} />
				</div>
			</CollapsibleSection>

			{/* Proxy Contract Functions Section */}
			{showProxyFunctions && (
				<CollapsibleSection
					title="Proxy Contract Functions"
					expanded={proxyFunctionsExpanded}
					onToggle={() => setProxyFunctionsExpanded(!proxyFunctionsExpanded)}
					actions={
						<span className="label-12 text-secondary">
							Direct proxy functions
						</span>
					}
				>
					<div className="px-[10px] pb-[10px] flex flex-col gap-[12px]">
						<div className="label-12 text-secondary px-[6px] py-[4px] bg-warning-subtle rounded border border-warning">
							These are functions defined on the proxy contract itself, not the
							implementation.
						</div>
						<InferredAbiNotice abi={proxyAbi} />
						<ContractReader address={address} abi={proxyAbi} />
						<ContractWriter address={address} abi={proxyAbi} />
					</div>
				</CollapsibleSection>
			)}
		</div>
	)
}
