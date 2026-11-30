import { createFileRoute, Link } from '@tanstack/react-router'
import type * as React from 'react'
import { BreadcrumbsSlot } from '#comps/Breadcrumbs'
import { CopyButton } from '#comps/CopyButton'
import { Midcut } from '#comps/Midcut'
import { Receipt } from '#comps/Receipt'
import { ReceiptMark } from '#comps/ReceiptMark'
import { TxEventDescription } from '#comps/TxEventDescription'
import type { ZoneReceipt } from '#lib/server/zone-rpc'
import {
	useZoneLinkQuery,
	useZoneLinkToken,
	ZoneLinkMessage,
	zoneLinkMissingText,
} from '#lib/zone-link'

export const Route = createFileRoute('/_layout/zone/$zoneId/receipt/$hash')({
	// The token lives in the URL fragment, which only the browser can read.
	ssr: false,
	component: RouteComponent,
	head: () => ({
		title: 'Zone Receipt ⋅ Tempo Explorer',
		meta: [
			{ title: 'Zone Receipt ⋅ Tempo Explorer' },
			{ name: 'robots', content: 'noindex' },
		],
	}),
})

function RouteComponent(): React.JSX.Element {
	const { zoneId, hash } = Route.useParams()
	const token = useZoneLinkToken()
	const query = useZoneLinkQuery<{ receipt: ZoneReceipt | null }>(
		`/api/zone/${zoneId}/receipt/${hash}`,
		token,
	)

	return (
		<div className="flex w-full flex-col items-center gap-[14px] px-4 pt-20 pb-16 min-w-0 max-[800px]:pt-10">
			<BreadcrumbsSlot />
			{!token ? (
				<ZoneLinkMessage title="Authorization required">
					{zoneLinkMissingText}
				</ZoneLinkMessage>
			) : query.isPending ? (
				<ZoneLinkMessage title="Loading">
					Reading the receipt from Zone {zoneId}…
				</ZoneLinkMessage>
			) : query.isError ? (
				<ZoneLinkMessage title="Could not load receipt">
					{query.error.message}
				</ZoneLinkMessage>
			) : !query.data.receipt ? (
				<ZoneLinkMessage title="Receipt not found">
					Zone {zoneId} has no confirmed transaction {hash} sent by the
					authorized account.
				</ZoneLinkMessage>
			) : (
				<ZoneReceiptCard receipt={query.data.receipt} token={token.token} />
			)}
		</div>
	)
}

/**
 * A receipt for a private Zone transaction. Unlike the Tempo receipt it links
 * nowhere on Tempo: the block, sender and hash belong to the Zone.
 */
function ZoneReceiptCard(props: {
	receipt: ZoneReceipt
	token: string
}): React.JSX.Element {
	const { receipt, token } = props
	return (
		<div
			data-receipt
			className="flex w-[min(480px,calc(100vw-32px))] flex-col bg-surface border border-base-border shadow-sm rounded-body text-base-content"
		>
			<div className="flex items-start gap-4 sm:gap-8 px-[24px] pt-[24px] pb-[16px]">
				<div className="shrink-0">
					<ReceiptMark />
				</div>
				<div className="flex flex-col gap-[8px] font-sans copy-16 flex-1 min-w-0">
					<Row label="Zone">{receipt.zoneId}</Row>
					<Row label="Block">#{receipt.blockNumber.toString()}</Row>
					<Row label="Sender">
						<span className="font-mono min-w-0 flex-1 flex justify-end">
							<Midcut value={receipt.sender} prefix="0x" align="end" min={4} />
						</span>
					</Row>
					<Row label="Hash">
						<span className="flex min-w-0 flex-1 items-center justify-end gap-1">
							<Link
								to="/zone/$zoneId/tx/$hash"
								params={{ zoneId: receipt.zoneId, hash: receipt.hash }}
								hash={`auth=${token}`}
								className="font-mono text-accent press-down min-w-0 flex-1 flex justify-end"
								title={receipt.hash}
							>
								<Midcut value={receipt.hash} prefix="0x" align="end" min={4} />
							</Link>
							<CopyButton
								value={receipt.hash}
								ariaLabel="Copy transaction hash"
								className="shrink-0 print:hidden"
							/>
						</span>
					</Row>
					{receipt.timestamp > 0n ? (
						<Receipt.TimeRows timestamp={receipt.timestamp} />
					) : null}
					{receipt.status === 'reverted' ? (
						<Row label="Status">
							<span className="text-base-content-negative label-12">
								Failed
							</span>
						</Row>
					) : null}
				</div>
			</div>
			{receipt.events.length > 0 ? (
				<>
					<div className="border-t border-dashed border-base-border" />
					<div className="flex flex-col gap-4 px-[24px] py-[24px] font-sans copy-16 [counter-reset:event]">
						{receipt.events.map((event, index) => (
							<div
								key={`${event.type}-${index}`}
								className="[counter-increment:event] flex flex-row items-start gap-[4px] min-w-0 text-tertiary"
							>
								<div className="flex items-center before:content-[counter(event)_'.'] shrink-0 min-w-[20px]" />
								<TxEventDescription event={event} seenAs={receipt.sender} />
							</div>
						))}
					</div>
				</>
			) : null}
		</div>
	)
}

function Row(props: {
	label: string
	children: React.ReactNode
}): React.JSX.Element {
	return (
		<div className="flex justify-between items-end gap-4">
			<span className="text-tertiary shrink-0">{props.label}</span>
			<span className="text-right min-w-0 flex justify-end">
				{props.children}
			</span>
		</div>
	)
}
