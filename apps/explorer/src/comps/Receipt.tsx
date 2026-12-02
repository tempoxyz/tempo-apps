import { ClientOnly, Link } from '@tanstack/react-router'
import type { Address, Hex } from 'ox'
import * as Value from 'ox/Value'
import { AddressText } from '#comps/Address'
import { Amount } from '#comps/Amount'
import { CopyButton } from '#comps/CopyButton'
import { Midcut } from '#comps/Midcut'
import { ReceiptMark } from '#comps/ReceiptMark'
import { useTokenListMembership } from '#comps/TokenListMembership'
import { TxEventDescription, TxEventMemoLine } from '#comps/TxEventDescription'
import type { KnownEvent } from '#lib/domain/known-events'
import { isReceiptEventVisible } from '#lib/domain/receipt-presentation'
import {
	getReceiptDistinctSideAmount,
	getReceiptEventNote,
	getReceiptNotePresentation,
	getReceiptTransferPresentation,
	type ReceiptNotePresentation,
} from '#lib/domain/receipt-ui'
import { DateFormatter, PriceFormatter } from '#lib/formatting'
import { useCopy } from '#lib/hooks'
import {
	areUsdPricedTokens,
	hasTokenAmount,
	isUsdPricedToken,
} from '#lib/pricing'
import { getFeeTokenForChain } from '#lib/fee-token'
import { getTempoChain } from '#wagmi.config.ts'
import BracesIcon from '~icons/lucide/braces'
import DownloadIcon from '~icons/lucide/download'
import FileTextIcon from '~icons/lucide/file-text'
import ShareIcon from '~icons/lucide/share-2'

const TEMPO_CHAIN_ID = getTempoChain().id
const TEMPO_FEE_TOKEN = getFeeTokenForChain(TEMPO_CHAIN_ID)

export function Receipt(props: Receipt.Props): React.JSX.Element {
	const {
		blockNumber,
		sender,
		hash,
		timestamp,
		status,
		events = [],
		fee,
		total,
		feeDisplay,
		totalDisplay,
		feeBreakdown = [],
		exportSearch = '',
	} = props
	const copyShare = useCopy({ timeout: 2_000 })
	const { isTokenListed } = useTokenListMembership()

	const hasFee = feeDisplay !== undefined || (fee !== undefined && fee !== null)
	const hasTotal =
		totalDisplay !== undefined || (total !== undefined && total !== null)
	const visibleFeeBreakdown = feeBreakdown.filter(
		(item) => !item.payer || item.payer.toLowerCase() === sender.toLowerCase(),
	)
	const showFeeBreakdown = visibleFeeBreakdown.length > 0
	const showSingleFee = feeBreakdown.length === 0 && hasFee
	const showUsdFeePrefix = TEMPO_FEE_TOKEN
		? isTokenListed(TEMPO_CHAIN_ID, TEMPO_FEE_TOKEN)
		: true
	const filteredEvents = events
		.filter(isReceiptEventVisible)
		.map(getReceiptTransferPresentation)
	const handleShare = async () => {
		const url = new URL(
			`/receipt/${hash}${exportSearch}`,
			window.location.origin,
		).toString()
		if (navigator.share) {
			try {
				await navigator.share({ title: 'Tempo receipt', url })
				return
			} catch (error) {
				if (error instanceof DOMException && error.name === 'AbortError') return
			}
		}
		await copyShare.copy(url)
	}

	return (
		<>
			<div
				data-receipt
				className="flex w-[min(480px,calc(100vw-32px))] flex-col bg-surface border border-base-border border-b-0 shadow-sm rounded-body rounded-br-none rounded-bl-none text-base-content"
			>
				<div className="flex items-start gap-4 sm:gap-8 px-[24px] pt-[24px] pb-[16px]">
					<div className="shrink-0">
						<ReceiptMark />
					</div>
					<div className="flex flex-col gap-[8px] font-sans copy-16 flex-1 min-w-0">
						<div className="flex justify-between items-end">
							<span className="text-tertiary">Block</span>
							<Link
								to="/block/$id"
								params={{ id: blockNumber.toString() }}
								className="text-accent text-right before:content-['#'] press-down"
							>
								{String(blockNumber)}
							</Link>
						</div>
						<div className="flex justify-between items-end gap-4">
							<span className="text-tertiary shrink-0">Sender</span>
							<Link
								to="/address/$address"
								params={{ address: sender }}
								className="font-mono text-accent text-right press-down min-w-0 flex-1 flex justify-end"
								title={sender}
							>
								<AddressText address={sender} align="end" min={4} />
							</Link>
						</div>
						<div className="flex justify-between items-center gap-4">
							<span className="text-tertiary shrink-0">Hash</span>
							<div className="flex min-w-0 flex-1 items-center justify-end gap-1">
								<Link
									to="/tx/$hash"
									params={{ hash }}
									className="font-mono text-accent text-right press-down min-w-0 flex-1 flex justify-end"
									title={hash}
								>
									<Midcut value={hash} prefix="0x" align="end" min={4} />
								</Link>
								<CopyButton
									value={hash}
									ariaLabel="Copy transaction hash"
									className="shrink-0 print:hidden"
								/>
							</div>
						</div>
						<ClientOnly
							fallback={<Receipt.TimeRows timestamp={timestamp} utc />}
						>
							<Receipt.TimeRows timestamp={timestamp} />
						</ClientOnly>
						{status === 'reverted' && (
							<div className="flex justify-between items-end">
								<span className="text-tertiary">Status</span>
								<span className="text-base-content-negative label-12">
									Failed
								</span>
							</div>
						)}
					</div>
				</div>
				{filteredEvents.length > 0 && (
					<>
						<div className="border-t border-dashed border-base-border" />
						<div className="flex flex-col gap-4 px-[24px] py-[24px] font-sans copy-16 [counter-reset:event]">
							{filteredEvents.map((event, index) => {
								// Only a distinct aggregate needs a second amount beside the description.
								const amountParts = event.parts.filter(
									(part) => part.type === 'amount',
								)
								const displayTotalAmount = event.totalAmount
								const amountTokens = displayTotalAmount
									? [displayTotalAmount]
									: amountParts.flatMap((part) =>
											part.type === 'amount' ? [part.value] : [],
										)
								const showUsdPrefix =
									amountTokens.length > 0
										? areUsdPricedTokens(
												TEMPO_CHAIN_ID,
												amountTokens,
												isTokenListed,
											)
										: TEMPO_FEE_TOKEN
											? isTokenListed(TEMPO_CHAIN_ID, TEMPO_FEE_TOKEN)
											: true
								const sideAmount = getReceiptDistinctSideAmount(event)
								const eventNote = getReceiptEventNote(event.note, {
									blockNumber,
									hash,
									timestamp,
								})
								return (
									<div
										key={`${event.type}-${index}`}
										className="[counter-increment:event]"
									>
										<div className="flex flex-col gap-[8px]">
											<div
												className={
													sideAmount
														? 'grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-[10px]'
														: 'min-w-0'
												}
											>
												<div className="flex flex-row items-start gap-[4px] grow min-w-0 text-tertiary">
													<div className="flex items-center text-tertiary before:content-[counter(event)_'.'] shrink-0 min-w-[20px]"></div>
													<TxEventDescription event={event} />
												</div>
												{sideAmount ? (
													<div className="flex items-start justify-end min-w-0">
														<Amount
															{...sideAmount}
															infinite={null}
															prefix={showUsdPrefix ? '$' : undefined}
															short
														/>
													</div>
												) : null}
											</div>
											{eventNote &&
												(typeof eventNote === 'string' ? (
													<TxEventMemoLine
														memo={eventNote}
														className="pl-[24px]"
													/>
												) : (
													<div className="flex flex-row items-center pl-[24px] gap-[11px] overflow-hidden">
														<div className="border-l border-base-border pl-[10px] w-full">
															<div className="flex flex-col gap-1 text-primary copy-14">
																{eventNote.map(([label, part], index) => {
																	const key = `${label}${index}`
																	const note = getReceiptNotePresentation(
																		label,
																		part,
																	)
																	if (
																		(label === 'from' || label === 'to') &&
																		part.type === 'account'
																	) {
																		return (
																			<div key={key} className="min-w-0">
																				<TxEventDescription
																					event={{
																						type: 'blocked transfer address',
																						parts: [
																							{ type: 'text', value: label },
																							part,
																						],
																					}}
																				/>
																			</div>
																		)
																	}

																	return (
																		<div
																			key={key}
																			className="flex gap-2 min-w-0"
																		>
																			<div className="text-tertiary shrink-0">
																				{note.kind === 'time' ? (
																					<ClientOnly fallback="Time (UTC)">
																						{note.label}
																					</ClientOnly>
																				) : (
																					note.label
																				)}
																				{!(
																					part.type === 'text' &&
																					part.value === ''
																				) && ':'}
																			</div>
																			{!(
																				part.type === 'text' &&
																				part.value === ''
																			) && (
																				<div className="min-w-0 flex-1">
																					<Receipt.NoteValue note={note} />
																				</div>
																			)}
																		</div>
																	)
																})}
															</div>
														</div>
													</div>
												))}
										</div>
									</div>
								)
							})}
						</div>
					</>
				)}
				{(showFeeBreakdown || showSingleFee || hasTotal) && (
					<>
						<div className="border-t border-dashed border-base-border" />
						<div className="flex flex-col gap-2 px-[24px] py-[24px] font-sans copy-15">
							{showFeeBreakdown
								? visibleFeeBreakdown.map((item, index) => {
										const showUsdPrefix = hasTokenAmount(item)
											? isUsdPricedToken(TEMPO_CHAIN_ID, item, isTokenListed)
											: showUsdFeePrefix
										const formattedAmount =
											item.display ??
											(showUsdPrefix
												? PriceFormatter.format(item.amount, {
														decimals: item.decimals,
														format: 'short',
													})
												: PriceFormatter.formatAmountShort(
														Value.format(item.amount, item.decimals),
													))
										return (
											<div
												key={`${item.token ?? item.symbol ?? 'fee'}-${index}`}
												className="flex flex-wrap gap-2 items-center justify-between"
											>
												<span className="text-tertiary">
													Fee{' '}
													{item.symbol && (
														<span>
															(
															{item.token ? (
																<Link
																	to="/token/$address"
																	params={{ address: item.token }}
																	className="text-base-content-positive press-down"
																>
																	{item.symbol}
																</Link>
															) : (
																<span className="text-base-content-positive">
																	{item.symbol}
																</span>
															)}
															)
														</span>
													)}
												</span>
												<div className="flex items-center gap-2">
													<span>{formattedAmount}</span>
												</div>
											</div>
										)
									})
								: showSingleFee && (
										<div className="flex justify-between items-center">
											<span className="text-tertiary">Fee</span>
											<span className="text-right">
												{feeDisplay ??
													(showUsdFeePrefix
														? PriceFormatter.format(fee ?? 0, {
																format: 'short',
															})
														: PriceFormatter.formatAmountShort(
																String(fee ?? 0),
															))}
											</span>
										</div>
									)}
							{hasTotal && (
								<div className="flex justify-between items-center">
									<span className="heading-16 text-primary">Total</span>
									<span className="heading-20 text-right tabular-nums">
										{totalDisplay ??
											(showUsdFeePrefix
												? PriceFormatter.format(total ?? 0, { format: 'short' })
												: PriceFormatter.formatAmountShort(String(total ?? 0)))}
									</span>
								</div>
							)}
						</div>
					</>
				)}
			</div>

			<div className="flex flex-col items-center -mt-8 w-full print:hidden">
				<div className="w-[min(480px,calc(100vw-32px))]">
					<div className="grid grid-cols-4 border border-base-border bg-base-plane-interactive button-14 text-secondary">
						<button
							type="button"
							onClick={() => void handleShare()}
							className="inline-flex h-[40px] items-center justify-center gap-[6px] border-r border-base-border transition-colors press-down hover:bg-base-plane hover:text-primary"
						>
							<ShareIcon className="size-[13px]" />
							<span>{copyShare.notifying ? 'Copied' : 'Share'}</span>
						</button>
						<Receipt.ExportLink
							hash={hash}
							format="pdf"
							exportSearch={exportSearch}
						/>
						<Receipt.ExportLink
							hash={hash}
							format="txt"
							exportSearch={exportSearch}
						/>
						<Receipt.ExportLink
							hash={hash}
							format="json"
							exportSearch={exportSearch}
						/>
					</div>
					<Link
						to="/tx/$hash"
						params={{ hash }}
						className="press-down button-14 font-sans px-[12px] py-[12px] flex items-center justify-center gap-[8px] bg-base-plane-interactive border border-base-border rounded-bl-body! rounded-br-body! hover:bg-base-plane text-tertiary hover:text-primary transition-[background-color,color] duration-100 -mt-px focus-visible:-outline-offset-2!"
					>
						<span>View transaction</span>
						<span aria-hidden="true">→</span>
					</Link>
				</div>
			</div>
		</>
	)
}

export namespace Receipt {
	export function TimeRows(props: TimeRows.Props): React.JSX.Element {
		const { timestamp, utc = false } = props
		const iso = new Date(Number(timestamp) * 1_000).toISOString()
		const date = utc
			? iso.slice(0, 10)
			: DateFormatter.formatTimestampDate(timestamp)
		const time = utc
			? { time: iso.slice(11, 19), timezone: 'UTC', offset: '' }
			: DateFormatter.formatTimestampTime(timestamp)
		return (
			<>
				<div className="flex justify-between items-end">
					<span className="text-tertiary">Date</span>
					<time dateTime={iso} className="text-right">
						{date}
					</time>
				</div>
				<div className="flex justify-between items-end">
					<span className="text-tertiary">Time</span>
					<time dateTime={iso} className="text-right">
						{time.time} {time.timezone}
						<span className="text-tertiary">{time.offset}</span>
					</time>
				</div>
			</>
		)
	}

	export namespace TimeRows {
		export interface Props {
			timestamp: bigint
			utc?: boolean | undefined
		}
	}

	export function NoteTime(props: NoteTime.Props): React.JSX.Element {
		const { timestamp, iso, utc = false } = props
		if (utc)
			return (
				<time dateTime={iso} title={iso}>
					{DateFormatter.formatUtcTimestamp(timestamp)} UTC
				</time>
			)
		const time = DateFormatter.formatTimestampTime(timestamp)
		return (
			<time dateTime={iso} title={iso}>
				{DateFormatter.formatTimestampDate(timestamp)} · {time.time}{' '}
				{time.timezone}
				{time.offset}
			</time>
		)
	}

	export namespace NoteTime {
		export interface Props extends TimeRows.Props {
			iso: string
		}
	}

	export function NoteValue(props: NoteValue.Props): React.JSX.Element {
		const { note } = props
		if (note.kind === 'block')
			return (
				<Link
					to="/block/$id"
					params={{ id: note.id }}
					className="text-accent press-down"
				>
					{BigInt(note.id).toLocaleString()}
				</Link>
			)
		if (note.kind === 'transaction')
			return (
				<Link
					to="/tx/$hash"
					params={{ hash: note.hash }}
					className="font-mono text-accent press-down flex min-w-0"
					title={note.hash}
				>
					<Midcut value={note.hash} prefix="0x" min={4} />
				</Link>
			)
		if (note.kind === 'time')
			return (
				<ClientOnly
					fallback={
						<Receipt.NoteTime timestamp={note.timestamp} iso={note.iso} utc />
					}
				>
					<Receipt.NoteTime timestamp={note.timestamp} iso={note.iso} />
				</ClientOnly>
			)
		return <TxEventDescription.Part part={note.part} />
	}

	export namespace NoteValue {
		export interface Props {
			note: ReceiptNotePresentation
		}
	}

	export interface Props {
		blockNumber: bigint
		sender: Address.Address
		hash: Hex.Hex
		timestamp: bigint
		status?: 'success' | 'reverted'
		events?: KnownEvent[]
		fee?: number
		feeDisplay?: string
		total?: number
		totalDisplay?: string
		feeBreakdown?: FeeBreakdownItem[]
		exportSearch?: string | undefined
	}

	export interface FeeBreakdownItem {
		amount: bigint
		decimals: number
		currency: string
		symbol?: string
		token?: Address.Address
		payer?: Address.Address
		display?: string
	}

	export function ExportLink(props: ExportLink.Props): React.JSX.Element {
		const { hash, format, exportSearch = '' } = props
		const icon =
			format === 'pdf' ? (
				<DownloadIcon className="size-[13px]" />
			) : format === 'txt' ? (
				<FileTextIcon className="size-[13px]" />
			) : (
				<BracesIcon className="size-[13px]" />
			)

		return (
			<a
				href={`/receipt/${hash}.${format}${exportSearch}`}
				className="inline-flex h-[40px] items-center justify-center gap-[6px] border-r border-base-border transition-colors press-down last:border-r-0 hover:bg-base-plane hover:text-primary"
			>
				{icon}
				<span>{format.toUpperCase()}</span>
			</a>
		)
	}

	export namespace ExportLink {
		export interface Props {
			hash: Hex.Hex
			format: 'pdf' | 'txt' | 'json'
			exportSearch?: string | undefined
		}
	}
}
