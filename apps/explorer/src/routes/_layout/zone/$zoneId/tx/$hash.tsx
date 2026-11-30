import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import * as React from 'react'
import { hexToBigInt } from 'viem'
import { BreadcrumbsSlot } from '#comps/Breadcrumbs'
import { InfoCard } from '#comps/InfoCard'
import { InfoRow } from '#comps/InfoRow'
import {
	parseZoneAuthorizationToken,
	readZoneAuthorizationFragment,
	zoneAuthorizationHeader,
} from '#lib/domain/zone-auth'
import type { ZoneTransactionResponse } from '#lib/server/zone-rpc'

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

/** Reads the token from the fragment once, then removes it from the address bar. */
function takeFragmentToken(): string | undefined {
	const token = readZoneAuthorizationFragment(window.location.hash)
	if (token) {
		const { pathname, search } = window.location
		window.history.replaceState(
			window.history.state,
			'',
			`${pathname}${search}`,
		)
	}
	return token
}

function useFragmentToken() {
	const [token, setToken] = React.useState(takeFragmentToken)
	React.useEffect(() => {
		const onChange = () => {
			const next = takeFragmentToken()
			if (next) setToken(next)
		}
		window.addEventListener('hashchange', onChange)
		return () => window.removeEventListener('hashchange', onChange)
	}, [])
	return token
}

function RouteComponent(): React.JSX.Element {
	const { zoneId, hash } = Route.useParams()
	const rawToken = useFragmentToken()
	const token = rawToken ? parseZoneAuthorizationToken(rawToken) : null

	const query = useQuery({
		queryKey: ['zone-tx', zoneId, hash, token?.token],
		enabled: Boolean(token),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		queryFn: async () => {
			const response = await fetch(`/api/zone/${zoneId}/tx/${hash}`, {
				method: 'POST',
				headers: { [zoneAuthorizationHeader]: token?.token ?? '' },
			})
			const body = (await response.json()) as
				| ZoneTransactionResponse
				| { error: string }
			if ('error' in body) throw new Error(body.error)
			return body
		},
	})

	return (
		<div className="flex w-full flex-col gap-[14px] px-4 pt-20 pb-16 min-w-0 min-[1240px]:max-w-[1280px] max-[800px]:pt-10">
			<BreadcrumbsSlot />
			{!token ? (
				<Message title="Authorization required">
					Zone transactions are private. Open this page with a link that carries
					a signed authorization from the sending wallet (#auth=…).
				</Message>
			) : query.isPending ? (
				<Message title="Loading">
					Reading the transaction from Zone {zoneId}…
				</Message>
			) : query.isError ? (
				<Message title="Could not load transaction">
					{query.error.message}
				</Message>
			) : !query.data.transaction ? (
				<Message title="Transaction not found">
					Zone {zoneId} has no transaction {hash} sent by the authorized
					account.
				</Message>
			) : (
				<ZoneTransaction
					data={query.data}
					expiresAt={token.expiresAt}
					hash={hash}
				/>
			)}
		</div>
	)
}

function Message(props: {
	title: string
	children: React.ReactNode
}): React.JSX.Element {
	return (
		<div className="flex flex-1 items-center justify-center pt-20">
			<div className="text-center max-w-[560px]">
				<h1 className="heading-32 text-primary">{props.title}</h1>
				<p className="mt-2 copy-15 text-secondary break-words">
					{props.children}
				</p>
			</div>
		</div>
	)
}

function ZoneTransaction(props: {
	data: ZoneTransactionResponse
	expiresAt: number
	hash: string
}): React.JSX.Element {
	const { data, expiresAt, hash } = props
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
