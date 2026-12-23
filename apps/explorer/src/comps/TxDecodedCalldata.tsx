import type { AbiFunction } from 'abitype'
import { useMemo, useState } from 'react'
import { decodeAbiParameters, parseAbiItem, slice } from 'viem'
import type { Abi, Address, Hex } from 'viem'
import { AbiArgument } from '#comps/AbiArgument'
import { getAbiItem, getContractInfo } from '#lib/domain/contracts'
import { useCopy, useElapsed } from '#lib/hooks'
import { useAutoloadAbi, useLookupSignature } from '#lib/queries'
import CopyIcon from '~icons/lucide/copy'

const abiWaitMs = 3_000

export function TxDecodedCalldata(props: TxDecodedCalldata.Props) {
	const { address, data } = props
	const selector = slice(data, 0, 4)
	const copySignature = useCopy()
	const copyRaw = useCopy()
	const [showRaw, setShowRaw] = useState(false)

	const {
		data: autoloadAbi,
		fetchStatus,
		isPending,
	} = useAutoloadAbi({
		address,
		enabled: Boolean(data) && data !== '0x',
	})
	const hasWaited = useElapsed({
		key: `${address}:${fetchStatus}`,
		timeout: abiWaitMs,
	})
	// Wait for the ABI so a looked-up signature is not shown in its place. The
	// wait is limited because the lookup can be slow or never finish.
	const isAwaitingAbi =
		isPending &&
		(fetchStatus === 'paused' || (fetchStatus === 'fetching' && !hasWaited))

	const { data: signature, isFetched } = useLookupSignature({
		selector,
	})

	const signatureAbi = useMemo(() => {
		if (!signature) return
		try {
			return [parseAbiItem(`function ${signature}`) as AbiFunction] as const
		} catch {
			// Fall back to raw calldata when the looked-up signature does not parse.
			return undefined
		}
	}, [signature])

	const contractAbiItem = useMemo(() => {
		const contractAbi = address ? getContractInfo(address)?.abi : undefined
		return (
			contractAbi &&
			(getAbiItem({
				abi: contractAbi,
				selector,
			}) as AbiFunction)
		)
	}, [address, selector])

	const abiItem = useMemo(() => {
		const autoloadAbiItem =
			autoloadAbi &&
			(getAbiItem({
				abi: autoloadAbi as unknown as Abi,
				selector,
			}) as AbiFunction)

		const signatureAbiItem =
			signatureAbi &&
			(getAbiItem({
				abi: signatureAbi,
				selector,
			}) as AbiFunction)

		// Items inferred from bytecode carry the selector they were found by. Their
		// names and inputs are guesses, unlike those of a verified ABI.
		const isInferred = autoloadAbiItem && 'selector' in autoloadAbiItem
		const verifiedAbiItem = isInferred ? undefined : autoloadAbiItem

		// Selectors are not unique, so a looked-up signature is only a fallback.
		return (
			contractAbiItem || verifiedAbiItem || signatureAbiItem || autoloadAbiItem
		)
	}, [autoloadAbi, contractAbiItem, signatureAbi, selector])

	const rawArgs = abiItem && data.length > 10 ? slice(data, 4) : undefined
	const { args } = useMemo(() => {
		if (abiItem && rawArgs && 'name' in abiItem && 'inputs' in abiItem) {
			try {
				return {
					args: decodeAbiParameters(abiItem.inputs, rawArgs),
				}
			} catch {
				// Leave arguments undecoded when the selected ABI does not match the calldata.
			}
		}
		return { args: undefined }
	}, [abiItem, rawArgs])

	// A built-in ABI always wins, so it does not wait for either lookup.
	const isAwaitingLookup = !contractAbiItem && (!isFetched || isAwaitingAbi)

	if (isAwaitingLookup || !abiItem)
		return (
			<div className="bg-distinct rounded-body overflow-hidden">
				<div className="relative px-[10px] py-[8px]">
					<pre className="label-12 text-primary break-all whitespace-pre-wrap font-mono max-h-[300px] overflow-auto pr-[40px]">
						{data}
					</pre>
					<div className="absolute top-[8px] right-[10px] flex items-center gap-[4px] text-tertiary bg-distinct pl-[8px]">
						{copyRaw.notifying && (
							<span className="label-12 select-none">copied</span>
						)}
						<button
							type="button"
							className="press-down cursor-pointer hover:text-secondary p-[4px]"
							onClick={() => copyRaw.copy(data)}
							title="Copy raw data"
						>
							<CopyIcon className="size-[14px]" />
						</button>
					</div>
				</div>
			</div>
		)

	return (
		<div className="flex flex-col gap-[8px]">
			<div className="bg-distinct rounded-body overflow-hidden">
				<div className="flex items-center justify-between px-[10px] py-[8px] border-b border-card-border">
					<code className="label-12 text-primary font-sans">
						<span className="text-base-content-positive">
							{'name' in abiItem ? (
								abiItem.name
							) : (
								<span className="font-mono">{selector}</span>
							)}
						</span>
						<span className="text-secondary">(</span>
						{abiItem.inputs?.map((input, i) => (
							<span key={`${input.type}-${input.name ?? i}`}>
								{i > 0 && <span className="text-secondary">, </span>}
								<span className="text-secondary">{input.type}</span>
								{input.name && (
									<span className="text-primary"> {input.name}</span>
								)}
							</span>
						))}
						<span className="text-secondary">)</span>
					</code>
					<div className="flex items-center gap-[4px] text-tertiary">
						{copySignature.notifying && (
							<span className="label-12 select-none">copied</span>
						)}
						<button
							type="button"
							className="press-down cursor-pointer hover:text-secondary p-[4px]"
							onClick={() =>
								copySignature.copy(
									`${abiItem.name}(${abiItem.inputs?.map((input) => `${input.type}${input.name ? ` ${input.name}` : ''}`).join(', ') ?? ''})`,
								)
							}
							title="Copy signature"
						>
							<CopyIcon className="size-[14px]" />
						</button>
					</div>
				</div>
				{args && args.length > 0 && (
					<div className="divide-y divide-card-border">
						{abiItem.inputs?.map((input, i) => (
							<AbiArgument
								key={`${input.type}-${input.name ?? i}`}
								input={input}
								value={args[i]}
							/>
						))}
					</div>
				)}
			</div>
			<button
				type="button"
				onClick={() => setShowRaw(!showRaw)}
				className="label-12 text-accent bg-accent/10 hover:bg-accent/15 rounded-button px-[10px] py-[4px] cursor-pointer press-down w-fit"
			>
				{showRaw ? 'Hide' : 'Show'} raw
			</button>
			{showRaw && (
				<div className="bg-distinct rounded-body overflow-hidden">
					<div className="relative px-[10px] py-[8px]">
						<pre className="label-12 text-primary break-all whitespace-pre-wrap font-mono max-h-[300px] overflow-auto pr-[40px]">
							{data}
						</pre>
						<div className="absolute top-[8px] right-[10px] flex items-center gap-[4px] text-tertiary bg-distinct pl-[8px]">
							{copyRaw.notifying && (
								<span className="label-12 select-none">copied</span>
							)}
							<button
								type="button"
								className="press-down cursor-pointer hover:text-secondary p-[4px]"
								onClick={() => copyRaw.copy(data)}
								title="Copy raw data"
							>
								<CopyIcon className="size-[14px]" />
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	)
}

export namespace TxDecodedCalldata {
	export interface Props {
		address?: Address | null
		data: Hex
	}
}
