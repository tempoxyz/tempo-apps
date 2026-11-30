import { createFileRoute, Link } from '@tanstack/react-router'
import type * as React from 'react'
import { hexToBigInt } from 'viem'
import { BreadcrumbsSlot } from '#comps/Breadcrumbs'
import { InfoCard } from '#comps/InfoCard'
import { InfoRow } from '#comps/InfoRow'
import type { ZoneTransactionResponse } from '#lib/server/zone-rpc'
import {
	useZoneLinkQuery,
	useZoneLinkToken,
	ZoneLinkMessage,
	zoneLinkMissingText,
} from '#lib/zone-link'

export const Route = createFileRoute('/_layout/zone/$zoneId/tx/$hash')({
	// The token lives in the URL fragment, which only the browser can read.
	ssr: false,
	component: RouteComponent,
	head: () => ({
		title: 'Zone Transaction ⋅ Tempo Explorer',
		meta: [
			{ title: 'Zone Transaction ⋅ Tempo Explorer' },
			{ name: 'robots', content: 'noindex' },
		],
	}),
})

function RouteComponent(): React.JSX.Element {
	const { zoneId, hash } = Route.useParams()
	const token = useZoneLinkToken()
	const query = useZoneLinkQuery<ZoneTransactionResponse>(
		`/api/zone/${zoneId}/tx/${hash}`,
		token,
	)

	return (
		<div className="flex w-full flex-col gap-[14px] px-4 pt-20 pb-16 min-w-0 min-[1240px]:max-w-[1280px] max-[800px]:pt-10">
			<BreadcrumbsSlot />
			{!token ? (
				<ZoneLinkMessage title="Authorization required">
					{zoneLinkMissingText}
				</ZoneLinkMessage>
			) : query.isPending ? (
				<ZoneLinkMessage title="Loading">
					Reading the transaction from Zone {zoneId}…
				</ZoneLinkMessage>
			) : query.isError ? (
				<ZoneLinkMessage title="Could not load transaction">
					{query.error.message}
				</ZoneLinkMessage>
			) : !query.data.transaction ? (
				<ZoneLinkMessage title="Transaction not found">
					Zone {zoneId} has no transaction {hash} sent by the authorized
					account.
				</ZoneLinkMessage>
			) : (
				<ZoneTransaction
					data={query.data}
					expiresAt={token.expiresAt}
					hash={hash}
					token={token.token}
				/>
			)}
		</div>
	)
}

function ZoneTransaction(props: {
	data: ZoneTransactionResponse
	expiresAt: number
	hash: string
	token: string
}): React.JSX.Element {
	const { data, expiresAt, hash, token } = props
	const transaction = data.transaction
	const receipt = data.receipt
	if (!transaction) throw new Error('expected transaction')

	const status = !receipt
		? 'Pending'
		: receipt.status === '0x1'
			? 'Success'
			: 'Failed'
	const mono = 'font-mono'

	return (
		<>
			<InfoCard
				title={<InfoCard.Title>Zone {data.zoneId} Transaction</InfoCard.Title>}
				className="self-start w-full"
				sections={[
					{ label: 'Status', value: <span>{status}</span> },
					{
						label: 'Authorized until',
						value: <span>{new Date(expiresAt * 1000).toLocaleString()}</span>,
					},
					...(receipt
						? [
								{
									label: 'Receipt',
									value: (
										<Link
											to="/zone/$zoneId/receipt/$hash"
											params={{ zoneId: data.zoneId, hash }}
											hash={`auth=${token}`}
											className="text-accent press-down"
										>
											View receipt
										</Link>
									),
								},
							]
						: []),
				]}
			/>
			<section className="rounded-body border border-card-border bg-card overflow-hidden">
				<InfoRow label="Hash" stackOnMobile>
					<span className={mono}>{hash}</span>
				</InfoRow>
				<InfoRow label="Block" stackOnMobile>
					<span className={mono}>
						{transaction.blockNumber
							? hexToBigInt(transaction.blockNumber).toString()
							: 'Pending'}
					</span>
				</InfoRow>
				<InfoRow label="From" stackOnMobile>
					<span className={mono}>{transaction.from}</span>
				</InfoRow>
				<InfoRow label="To" stackOnMobile>
					<span className={mono}>{transaction.to ?? '—'}</span>
				</InfoRow>
				<InfoRow label="Nonce" stackOnMobile>
					<span className={mono}>
						{hexToBigInt(transaction.nonce).toString()}
					</span>
				</InfoRow>
				{receipt ? (
					<InfoRow label="Gas used" stackOnMobile>
						<span className={mono}>
							{hexToBigInt(receipt.gasUsed).toString()}
						</span>
					</InfoRow>
				) : null}
				<InfoRow label="Input" stackOnMobile>
					<span className={mono}>{transaction.input}</span>
				</InfoRow>
			</section>
			{receipt && receipt.logs.length > 0 ? (
				<section className="rounded-body border border-card-border bg-card overflow-hidden">
					{receipt.logs.map((log) => (
						<InfoRow
							key={log.logIndex ?? `${log.address}-${log.data}`}
							label={`Log ${log.logIndex ? hexToBigInt(log.logIndex) : ''}`}
							stackOnMobile
						>
							<div className={`${mono} flex flex-col gap-1`}>
								<span>{log.address}</span>
								{log.topics.map((topic, index) => (
									<span key={`${index}-${topic}`} className="text-tertiary">
										{topic}
									</span>
								))}
								<span className="text-secondary">{log.data}</span>
							</div>
						</InfoRow>
					))}
				</section>
			) : null}
		</>
	)
}
