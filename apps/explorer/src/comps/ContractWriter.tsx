import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { Address } from 'ox'
import { getSignature } from 'ox/AbiItem'
import * as React from 'react'
import type { Abi, AbiFunction, Hex } from 'viem'
import { encodeFunctionData } from 'viem'
import { useConnection, useWriteContract } from 'wagmi'
import { cx } from '#lib/css'
import {
	bindFunction,
	getFunctionKey,
	getFunctionSelector,
	getInputType,
	getPlaceholder,
	getWriteFunctions,
	areWriteArgsFilled,
	isArrayType,
	parseWriteArgs,
	type WriteFunction,
} from '#lib/domain/contracts'
import { useCopy, useCopyPermalink, usePermalinkHighlight } from '#lib/hooks'
import CheckIcon from '~icons/lucide/check'
import ChevronDownIcon from '~icons/lucide/chevron-down'
import CopyIcon from '~icons/lucide/copy'
import FlaskIcon from '~icons/lucide/flask-conical'
import LinkIcon from '~icons/lucide/link'
import PlayIcon from '~icons/lucide/play'
import { getTempoChain } from '#wagmi.config.ts'

const TEMPO_CHAIN_ID = getTempoChain().id

function getWriteErrorMessage(err: Error): string {
	// Walk the cause chain to find the deepest shortMessage/message
	let deepest = err as Error & { shortMessage?: string }
	let current: unknown = err
	while (
		current &&
		typeof current === 'object' &&
		'cause' in current &&
		current.cause instanceof Error
	) {
		current = current.cause
		deepest = current as Error & { shortMessage?: string }
	}

	const message =
		(err as Error & { shortMessage?: string }).shortMessage ??
		deepest.shortMessage ??
		deepest.message ??
		err.message ??
		'Transaction failed'

	if (/unknown reason|reverted/i.test(message)) {
		return `${message}. This usually means the caller is not authorized (e.g. only the contract owner/admin can execute this function).`
	}

	return message
}

export function ContractWriter(props: ContractWriter.Props) {
	const { address, abi } = props

	const key = React.useId()

	const writeFunctions = getWriteFunctions(abi)

	return (
		<div className="flex flex-col gap-[12px]">
			{writeFunctions.map((fn) => (
				<WriteContractFunction
					key={`${getFunctionKey(fn)}-${key}`}
					address={address}
					abi={abi}
					fn={fn}
				/>
			))}

			{writeFunctions.length === 0 && (
				<p className="copy-13 text-tertiary">No write functions available.</p>
			)}
		</div>
	)
}

export declare namespace ContractWriter {
	interface Props {
		address: Address.Address
		abi: Abi
	}
}

function getFunctionDisplaySignature(fn: AbiFunction): string {
	if (fn.name) return getSignature(fn).replace(/,/g, ', ')
	const selector = getFunctionSelector(fn)
	const inputs = fn.inputs?.map((i) => i.type).join(', ') ?? ''
	return `${selector}(${inputs})`
}

function getMethodWithSelector(fn: AbiFunction): string {
	const selector = getFunctionSelector(fn)
	const name = fn.name || selector
	return `${name} (${selector})`
}

function WriteContractFunction(props: {
	address: Address.Address
	abi: Abi
	fn: WriteFunction
}) {
	const { fn } = props
	const bound = React.useMemo(
		() => bindFunction(fn, props.abi),
		[fn, props.abi],
	)
	// Arguments are kept by position and the native amount on its own, so no
	// parameter name (`value`, empty, missing or repeated) can share a field
	// with another argument or with the amount sent.
	const [args, setArgs] = React.useState<string[]>([])
	const [nativeValue, setNativeValue] = React.useState('')
	const { copy, notifying: copyNotifying } = useCopy({ timeout: 2_000 })

	const selector = getFunctionSelector(fn)
	const fnId = `write-${fn.name || selector}`

	const [isExpanded, setIsExpanded] = React.useState(false)
	const handleTargetChange = React.useCallback(
		(isTarget: boolean) => isTarget && setIsExpanded(true),
		[],
	)
	usePermalinkHighlight({ elementId: fnId, onTargetChange: handleTargetChange })

	const handleArgChange = (index: number, value: string) => {
		setArgs((prev) => {
			const next = [...prev]
			next[index] = value
			return next
		})
	}

	const allInputsFilled = areWriteArgsFilled(fn.inputs ?? [], args)

	const parsedArgs = React.useMemo(
		() => parseWriteArgs(fn.inputs ?? [], args),
		[fn.inputs, args],
	)

	const handleCopyMethod = (event: React.MouseEvent) => {
		event.stopPropagation()
		void copy(getMethodWithSelector(fn))
	}

	/**
	 * Calldata for the Simulate link. Falls back to the bare selector when the
	 * arguments aren't filled in yet, so the link is never dead.
	 */
	const simulateCalldata = React.useMemo(() => {
		if (allInputsFilled && !parsedArgs.error)
			try {
				return encodeFunctionData({
					abi: bound.abi,
					functionName: bound.functionName,
					args: parsedArgs.args,
				})
			} catch {
				// Fall through to the selector.
			}
		return selector as Hex
	}, [allInputsFilled, parsedArgs, bound, selector])

	const { linkNotifying, handleCopyPermalink } = useCopyPermalink({
		fragment: fnId,
	})

	const isPayable = fn.stateMutability === 'payable'
	const hasInputs = fn.inputs.length > 0 || isPayable

	const connection = useConnection()
	const onTempo = connection.chainId === TEMPO_CHAIN_ID
	const queryClient = useQueryClient()

	const writeContract = useWriteContract({
		mutation: {
			onSuccess: () =>
				queryClient
					.invalidateQueries({ queryKey: ['readContract'] })
					.then(() =>
						queryClient.refetchQueries({ queryKey: ['readContract'] }),
					),
		},
	})

	return (
		<div
			id={fnId}
			className="rounded-body border border-card-border bg-surface overflow-hidden"
		>
			<div className="w-full flex items-center justify-between">
				<button
					type="button"
					onClick={() => hasInputs && setIsExpanded(!isExpanded)}
					className={cx(
						'min-w-0 flex-1 text-left flex flex-wrap items-center gap-[8px] h-full py-[10px] pl-[12px] focus-visible:-outline-offset-2! focus-visible:rounded-l-body!',
						hasInputs && 'cursor-pointer press-down',
					)}
				>
					<span className="min-w-0 label-12 text-secondary font-mono [overflow-wrap:anywhere]">
						{getFunctionDisplaySignature(fn)}
					</span>
					{isPayable && (
						<span className="shrink-0 label-12 px-[6px] py-[2px] rounded-[4px] bg-warning-subtle text-warning font-medium">
							payable
						</span>
					)}
				</button>
				<div className="flex items-center pl-[12px] shrink-0">
					<button
						type="button"
						onClick={handleCopyMethod}
						title={copyNotifying ? 'Copied!' : 'Copy method name'}
						className="cursor-pointer press-down text-tertiary hover:text-primary h-full py-[10px] px-[4px] focus-visible:-outline-offset-2!"
					>
						{copyNotifying ? (
							<CheckIcon className="w-[12px] h-[12px]" />
						) : (
							<CopyIcon className="w-[12px] h-[12px]" />
						)}
					</button>
					<button
						type="button"
						onClick={(event) => {
							event.stopPropagation()
							void handleCopyPermalink()
						}}
						title={linkNotifying ? 'Copied!' : 'Copy permalink'}
						className={cx(
							'cursor-pointer press-down text-tertiary hover:text-primary h-full py-[10px] pl-[4px] focus-visible:-outline-offset-2!',
							connection.status !== 'connected' && !hasInputs
								? 'pr-[12px]'
								: 'pr-[4px]',
						)}
					>
						{linkNotifying ? (
							<CheckIcon className="w-[12px] h-[12px]" />
						) : (
							<LinkIcon className="w-[12px] h-[12px]" />
						)}
					</button>
					{/* Simulate is available whether or not a wallet is connected —
					    checking what a write would do is the step *before* signing, and
					    gating it on a connection put the safe option behind the risky
					    one. Args are optional: an unfilled form still simulates the
					    selector, which is enough to see who is allowed to call it. */}
					<Link
						to="/simulate"
						search={{
							to: props.address,
							data: simulateCalldata,
							...(connection.address ? { from: connection.address } : {}),
							...(isPayable && nativeValue ? { value: nativeValue } : {}),
						}}
						title="Simulate this call without signing"
						onClick={(event) => event.stopPropagation()}
						className={cx(
							'text-tertiary hover:text-accent cursor-pointer press-down h-full py-[10px] pl-[4px] focus-visible:-outline-offset-2!',
							connection.status === 'connected' || hasInputs
								? 'pr-[4px]'
								: 'pr-[12px]',
						)}
					>
						<FlaskIcon className="size-[14px]" />
					</Link>
					{connection.status === 'connected' && (
						<button
							type="button"
							title={
								onTempo ? 'Execute' : 'Switch your wallet to Tempo to execute'
							}
							disabled={
								!onTempo ||
								writeContract.isPending ||
								(hasInputs && !allInputsFilled)
							}
							className={cx(
								'text-accent cursor-pointer press-down h-full py-[10px] pl-[4px] focus-visible:-outline-offset-2!',
								hasInputs ? 'pr-[4px]' : 'pr-[12px]',
								(!onTempo ||
									writeContract.isPending ||
									(hasInputs && !allInputsFilled)) &&
									'opacity-50 cursor-not-allowed',
							)}
							onClick={() =>
								onTempo &&
								writeContract.mutate({
									// Pin the chain: wagmi otherwise sends on whatever network
									// the wallet is on, where this address may hold other code.
									chainId: TEMPO_CHAIN_ID,
									address: props.address,
									abi: bound.abi,
									functionName: bound.functionName,
									args: parsedArgs.args,
									value: isPayable
										? nativeValue
											? BigInt(nativeValue)
											: undefined
										: undefined,
								})
							}
						>
							<PlayIcon className="size-[14px]" />
						</button>
					)}
					{hasInputs && (
						<button
							type="button"
							className="text-secondary cursor-pointer press-down h-full py-[10px] pl-[4px] pr-[12px] focus-visible:-outline-offset-2!"
							aria-label={isExpanded ? 'Collapse function' : 'Expand function'}
							aria-expanded={isExpanded}
							onClick={() => setIsExpanded(!isExpanded)}
						>
							<ChevronDownIcon
								className={cx('w-[14px] h-[14px]', isExpanded && 'rotate-180')}
							/>
						</button>
					)}
				</div>
			</div>

			{isExpanded && (
				<div className="border-t border-card-border px-[12px] py-[10px] flex flex-col gap-[10px]">
					{isPayable && (
						<FunctionInput
							label="Value (wei)"
							value={nativeValue}
							input={{ name: 'value', type: 'uint256' }}
							onChange={setNativeValue}
						/>
					)}

					{fn.inputs.map((input, index) => (
						<FunctionInput
							key={index}
							input={input}
							value={args[index] ?? ''}
							onChange={(value) => handleArgChange(index, value)}
						/>
					))}

					{parsedArgs.error && (
						<div className="p-2.5 rounded-body bg-negative-subtle border border-negative">
							<p className="label-12 text-negative">{parsedArgs.error}</p>
						</div>
					)}

					{writeContract.error && (
						<div className="p-2.5 rounded-body bg-negative-subtle border border-negative">
							<p className="label-12 text-negative">
								{getWriteErrorMessage(writeContract.error)}
							</p>
						</div>
					)}

					{writeContract.isSuccess && writeContract.data && (
						<div className="p-2.5 rounded-body bg-positive-subtle border border-positive/20">
							<p className="label-12 text-positive font-mono break-all">
								tx:{' '}
								<Link
									to="/receipt/$hash"
									params={{ hash: writeContract.data }}
									className="underline hover:text-positive"
								>
									{writeContract.data}
								</Link>
							</p>
						</div>
					)}
				</div>
			)}
		</div>
	)
}

function FunctionInput(props: {
	input: { name?: string; type: string }
	value: string
	onChange: (value: string) => void
	label?: string
}) {
	const { input, value, onChange, label } = props
	const inputId = React.useId()
	const inputType = getInputType(input.type)
	const placeholder = getPlaceholder(input as { name: string; type: string })

	const displayLabel = label ?? input.name ?? 'value'

	if (inputType === 'checkbox') {
		return (
			<div className="flex items-center gap-[8px]">
				<input
					id={inputId}
					type="checkbox"
					checked={value === 'true'}
					onChange={(e) => onChange(e.target.checked ? 'true' : 'false')}
					className="w-[16px] h-[16px] rounded border-base-border"
				/>
				<label htmlFor={inputId} className="label-12 text-primary font-sans">
					{displayLabel} <span className="text-secondary">({input.type})</span>
				</label>
			</div>
		)
	}

	if (inputType === 'textarea' || isArrayType(input.type)) {
		return (
			<div className="flex flex-col gap-[4px]">
				<label htmlFor={inputId} className="label-12 text-primary font-sans">
					{displayLabel} <span className="text-secondary">({input.type})</span>
				</label>
				<textarea
					id={inputId}
					value={value}
					onChange={(e) => onChange(e.target.value)}
					placeholder={placeholder}
					rows={3}
					className="w-full rounded-body border border-base-border bg-alt px-[10px] py-[6px] copy-13 text-primary placeholder:text-secondary focus-visible:outline-1 focus-visible:outline-focus resize-none font-mono"
				/>
			</div>
		)
	}

	return (
		<div className="flex flex-col gap-[4px]">
			<label htmlFor={inputId} className="label-12 text-primary font-sans">
				{displayLabel} <span className="text-secondary">({input.type})</span>
			</label>
			<input
				autoCorrect="off"
				autoComplete="off"
				spellCheck={false}
				autoCapitalize="off"
				type="text"
				id={inputId}
				placeholder={placeholder}
				onChange={(event) => onChange(event.target.value)}
				className="w-full rounded-body border border-base-border bg-alt px-[10px] py-[6px] copy-13 text-primary placeholder:text-secondary focus-visible:outline-1 focus-visible:outline-focus font-mono"
			/>
		</div>
	)
}
