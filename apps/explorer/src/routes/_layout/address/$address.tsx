import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
	ClientOnly,
	createFileRoute,
	Link,
	notFound,
	redirect,
	rootRouteId,
	stripSearchParams,
	useLocation,
	useNavigate,
} from '@tanstack/react-router'
import * as Address from 'ox/Address'
import * as Hex from 'ox/Hex'
import * as React from 'react'
import { formatUnits } from 'viem'
import type { Config } from 'wagmi'
import { Actions, Hooks } from 'wagmi/tempo'
import * as z from 'zod/mini'
import { accountFilterSearchSchema } from '#lib/domain/account-filter'
import { Amount } from '#comps/Amount'
import { AccountCard } from '#comps/AccountCard'
import { WalletActions } from '#comps/WalletActions'
import { ValidatorFees } from '#comps/ValidatorFees'
import { ValidatorCard } from '#comps/ValidatorCard'
import {
	useVaultForAddress,
	VaultPageLink,
	VaultTabContent,
} from '#comps/VaultTab'
import { AddressCell } from '#comps/AddressCell'
import { BalanceCell, TransferAmountCell } from '#comps/AmountCell'
import { BreadcrumbsSlot } from '#comps/Breadcrumbs'
import { ContractTabContent, InteractTabContent } from '#comps/Contract'
import { Tip20TokenTabContent } from '#comps/Tip20ContractInfo'
import { DataGrid } from '#comps/DataGrid'
import { InfoCard } from '#comps/InfoCard'
import { Pagination } from '#comps/Pagination'
import { Midcut } from '#comps/Midcut'
import { NotFound } from '#comps/NotFound'
import { RelativeTime } from '#comps/RelativeTime'
import { Sections } from '#comps/Sections'
import {
	TimeColumnHeader,
	type TimeFormat,
	useTimeFormat,
} from '#comps/TimeFormat'
import { TimestampCell } from '#comps/TimestampCell'
import { TokenIcon } from '#comps/TokenIcon'
import {
	AssetName,
	AssetSymbol,
	AssetIdentity,
	AssetCurrency,
	AssetAmount,
	AssetValue,
} from '#comps/AssetCells'
import { useTokenListMembership } from '#comps/TokenListMembership'
import { TransactionCell } from '#comps/TransactionCell'
import {
	TransactionDescription,
	TransactionTimestamp,
} from '#comps/TxTransactionRow'
import { TxEventDescription } from '#comps/TxEventDescription'
import type { KnownEvent } from '#lib/domain/known-events'
import {
	calculateKnownEventsTotal,
	NORMALIZED_KNOWN_EVENT_TOTAL_DECIMALS,
} from '#lib/domain/known-event-totals'
import { TransactionFilters, TransferFilters } from '#comps/TransactionFilters'
import { cx } from '#lib/css'
import { useLiveFeed } from '#lib/use-live-feed'
import { useAddressLive } from '#lib/use-address-live'
import { mergeLiveRows } from '#lib/sse'
import {
	type AssetData,
	type BalancesResponse,
	balancesQueryOptions,
	calculateTotalHoldings,
	useBalancesData,
} from '#lib/address-balances'
import {
	getVirtualAddressParts,
	normalizeSearchInput,
} from '#lib/tempo-address'
import type { AccountType } from '#lib/account'
import { PREFETCH_PAGE_COUNT } from '#lib/constants'
import {
	type ContractSource,
	useContractSourceQueryOptions,
} from '#lib/domain/contract-source'
import {
	type ContractInfo,
	extractContractAbi,
	getContractInfo,
} from '#lib/domain/contracts'
import * as Tip20 from '#lib/domain/tip20'
import { useErc20Metadata } from '#lib/erc20'
import {
	addressTabSchema,
	resolveAddressTab,
	resolveContractHashTab,
	type AddressTab as TabValue,
} from '#lib/domain/address-tabs'
import { HexFormatter, PriceFormatter } from '#lib/formatting'
import { useCopy, useIsMounted, useMediaQuery } from '#lib/hooks'
import {
	buildAddressDescription,
	buildAddressOgImageUrl,
	buildZonePortalOgImageUrl,
	buildTokenDescription,
	buildTokenOgImageUrl,
} from '#lib/og'
import { type HistoryResponse, historyQueryOptions } from '#lib/queries/account'
import { downloadTransactionsCsv } from '#lib/transactions-csv'
import { validatorFeesQueryOptions } from '#lib/queries/validator-fees'
import {
	accountTransfersQueryOptions,
	holdersQueryOptions,
	transfersQueryOptions,
} from '#lib/queries/tokens'
import { areUsdPricedTokens } from '#lib/pricing'
import { fetchAddressMetadata } from '#lib/server/address-metadata'
import { getFeeTokenForChain } from '#lib/fee-token'
import {
	type ZonePortalActivityKind,
	type ZonePortalBatchReference,
	type ZonePortalOverview,
	isZonePortalAddress,
} from '#lib/domain/zones'
import {
	zonePortalActivityQueryOptions,
	zonePortalOverviewQueryOptions,
} from '#lib/zone-portal'
import { getTempoChain, getWagmiConfig } from '#wagmi.config.ts'
import type { EnrichedTransaction } from '#routes/api/address/history/$address.ts'
import ChevronFirst from '~icons/lucide/chevron-first'
import ChevronLast from '~icons/lucide/chevron-last'
import ChevronLeft from '~icons/lucide/chevron-left'
import ChevronRight from '~icons/lucide/chevron-right'
import EyeIcon from '~icons/lucide/eye'
import EyeOffIcon from '~icons/lucide/eye-off'
import CopyIcon from '~icons/lucide/copy'
import DownloadIcon from '~icons/lucide/download'
import PlayIcon from '~icons/lucide/play'
import XIcon from '~icons/lucide/x'

type TokenMetadata = Actions.token.getMetadata.ReturnValue

const TEMPO_CHAIN_ID = getTempoChain().id
const TEMPO_FEE_TOKEN = getFeeTokenForChain(TEMPO_CHAIN_ID)

const defaultSearchValues = {
	page: 1,
	limit: 10,
	live: false,
} as const

const ASSETS_PER_PAGE = 10
const HISTORY_PAGE_SIZE = 10

type HistoryPosition = {
	order: 'asc' | 'desc'
	cursor?: string | undefined
}

function getHistoryStatePage(state: object): number | undefined {
	if (!('addressHistoryPage' in state)) return undefined
	return typeof state.addressHistoryPage === 'number'
		? state.addressHistoryPage
		: undefined
}

function getHistoryNavigation(
	position: HistoryPosition,
	data: HistoryResponse | undefined,
): { previous?: HistoryPosition; next?: HistoryPosition } {
	if (!data) return {}

	if (position.order === 'desc') {
		return {
			previous:
				position.cursor && data.reverseCursor
					? { order: 'asc', cursor: data.reverseCursor }
					: undefined,
			next: data.nextCursor
				? { order: 'desc', cursor: data.nextCursor }
				: undefined,
		}
	}

	return {
		previous: data.nextCursor
			? { order: 'asc', cursor: data.nextCursor }
			: undefined,
		next:
			position.cursor && data.reverseCursor
				? { order: 'desc', cursor: data.reverseCursor }
				: undefined,
	}
}

export const Route = createFileRoute('/_layout/address/$address')({
	component: RouteComponent,
	beforeLoad: ({ params, search }) => {
		const normalized = normalizeSearchInput(params.address)
		const tab = resolveAddressTab(search.tab, Tip20.isTip20Address(normalized))
		const page = tab === 'transactions' ? 1 : search.page
		if (normalized !== params.address || page !== search.page) {
			throw redirect({
				to: '/address/$address',
				params: { address: normalized },
				search: { ...search, page },
			})
		}
	},
	notFoundComponent: ({ data }) => (
		<NotFound
			title="Address Not Found"
			message="The address is invalid or could not be found."
			data={data as NotFound.NotFoundData}
		/>
	),
	validateSearch: z.object({
		page: z.prefault(z.number(), defaultSearchValues.page),
		cursor: z.optional(z.string()),
		order: z.optional(z.enum(['asc', 'desc'])),
		limit: z.prefault(
			z.pipe(
				z.number(),
				z.transform((val) => Math.min(10, Math.max(5, val))),
			),
			defaultSearchValues.limit,
		),
		tab: addressTabSchema,
		source: z.catch(z.optional(z.string()), undefined),
		line: z.catch(z.optional(z.coerce.number()), undefined),
		end: z.catch(z.optional(z.coerce.number()), undefined),
		live: z.prefault(z.boolean(), false),
		a: accountFilterSearchSchema,
		status: z.optional(z.enum(['success', 'reverted'])),
		dir: z.optional(z.enum(['sent', 'received'])),
		transferDirection: z.optional(z.enum(['in', 'out'])),
		period: z.optional(z.enum(['24h', '7d'])),
		hideSubmitBatches: z.optional(z.boolean()),
		voucher: z.optional(
			z.object({
				final_voucher: z.optional(z.string()),
				packet_size: z.optional(z.coerce.number()),
				number: z.optional(z.coerce.number()),
				input_amount: z.optional(z.coerce.number()),
				output_amount: z.optional(z.coerce.number()),
			}),
		),
	}),
	search: {
		middlewares: [stripSearchParams(defaultSearchValues)],
	},
	loaderDeps: ({
		search: { page, limit, live, tab, a, status, dir, period },
	}) => ({
		page,
		limit,
		live,
		tab,
		a,
		status,
		dir,
		period,
	}),
	loader: async ({ deps: { page, limit, live, a }, params }) => {
		const { address } = params
		// Only throw notFound for truly invalid addresses
		if (!Address.validate(address))
			throw notFound({
				routeId: rootRouteId,
				data: { error: 'Invalid address format' },
			})

		const offset = (page - 1) * limit
		const account =
			a && Address.validate(a) ? (a as Address.Address) : undefined

		const knownContractInfo = getContractInfo(address)
		const isKnownTokenAddress =
			Tip20.isTip20Address(address) || knownContractInfo?.category === 'token'

		// Add timeout to prevent SSR from hanging on slow queries
		const QUERY_TIMEOUT_MS = 3_000
		const timeout = <T,>(
			promise: Promise<T>,
			ms: number,
		): Promise<T | undefined> =>
			Promise.race([
				promise,
				new Promise<undefined>((r) => setTimeout(() => r(undefined), ms)),
			])

		const config = getWagmiConfig()

		// TIP-20 addresses have a reserved prefix, and legacy tokens are listed in
		// the contract registry. Avoid probing arbitrary accounts for token methods:
		// those calls run until the full timeout and block the initial Worker HTML.
		const tokenMetadataPromise = isKnownTokenAddress
			? timeout(
					Actions.token
						.getMetadata(config as Config, { token: address })
						.catch(() => null),
					QUERY_TIMEOUT_MS,
				)
			: Promise.resolve(null)
		const tokenLogoURIPromise = isKnownTokenAddress
			? timeout(
					Tip20.fetchLogoURI(config as Config, address as Address.Address),
					QUERY_TIMEOUT_MS,
				)
			: Promise.resolve(undefined)

		const [tokenMetadata, tokenLogoURI] = await Promise.all([
			tokenMetadataPromise,
			tokenLogoURIPromise,
		])

		// Unknown account types are enriched after hydration by address metadata.
		// A bytecode RPC here would put that enrichment back on the critical path.
		const accountType = (
			knownContractInfo ? 'contract' : 'empty'
		) as AccountType

		// check if it's a known contract from our registry
		const contractInfo = knownContractInfo
		const isKnownToken = isKnownTokenAddress
		const isToken =
			isKnownToken || (tokenMetadata !== null && tokenMetadata !== undefined)
		const contractSource: ContractSource | undefined = undefined
		// History is fetched in the browser. A Worker self-fetch here reaches the
		// timeout and delays the entire HTML response.
		const transactionsData: HistoryResponse | undefined = undefined
		const balancesData: BalancesResponse | undefined = undefined
		const ogMeta: Awaited<ReturnType<typeof fetchAddressMetadata>> | undefined =
			undefined

		return {
			live,
			address,
			page,
			limit,
			offset,
			account,
			accountType,
			isToken,
			tokenMetadata,
			tokenLogoURI,
			contractInfo,
			contractSource,
			transactionsData,
			balancesData,
			ogMeta,
		}
	},
	head: ({ params, loaderData }) => {
		// Never retry timed-out enrichment while generating metadata. The head
		// must be available with the initial response; richer data can load in
		// the page after hydration.
		const accountType = loaderData?.accountType ?? 'empty'
		const isToken = loaderData?.isToken ?? false
		const tokenMeta = loaderData?.tokenMetadata

		const label = isToken
			? 'Token'
			: accountType === 'contract'
				? 'Contract'
				: accountType === 'account'
					? 'Account'
					: 'Address'
		const contractInfo = loaderData?.contractInfo
		const contractName = !isToken ? contractInfo?.name : undefined
		const title = `${contractName ?? `${label} ${HexFormatter.truncate(params.address as Hex.Hex)}`} ⋅ Tempo Explorer`

		let description: string
		let ogImageUrl: string

		if (isToken && tokenMeta) {
			const decimals = tokenMeta.decimals ?? 18
			const totalSupply = tokenMeta.totalSupply
				? Number.parseFloat(formatUnits(tokenMeta.totalSupply, decimals))
				: 0

			const formatSupply = (n: number): string => {
				if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`
				if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
				if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
				if (n >= 1e3)
					return n.toLocaleString('en-US', { maximumFractionDigits: 0 })
				return n.toFixed(2)
			}

			const supply = formatSupply(totalSupply)
			const chainId = getTempoChain().id

			description = buildTokenDescription({
				name: tokenMeta.name ?? '—',
				symbol: tokenMeta.symbol,
				supply,
			})

			ogImageUrl = buildTokenOgImageUrl({
				address: params.address,
				chainId,
				name: tokenMeta.name,
				symbol: tokenMeta.symbol,
				supply,
				currency: tokenMeta.currency ?? undefined,
				holders: undefined,
				created: undefined,
			})
		} else if (isZonePortalAddress(params.address as Address.Address)) {
			description =
				'View Zone Portal deposits, withdrawals, batches, and token balances on Tempo Explorer.'
			ogImageUrl = buildZonePortalOgImageUrl(params.address)
		} else {
			// Activity and balances load after hydration. Missing data is not zero.
			description = contractInfo?.description
				? `${contractInfo.description}. View contract activity on Tempo Explorer.`
				: buildAddressDescription(null, params.address)

			ogImageUrl = buildAddressOgImageUrl({
				address: params.address,
				accountType,
				contractName: contractInfo?.name,
				contractDescription: contractInfo?.description,
			})
		}

		return {
			title,
			meta: [
				{ title },
				{ name: 'description', content: description },
				{ property: 'og:title', content: title },
				{ property: 'og:description', content: description },
				{ name: 'twitter:description', content: description },
				{ property: 'og:image', content: ogImageUrl },
				{ property: 'og:image:type', content: 'image/webp' },
				{ property: 'og:image:width', content: '1200' },
				{ property: 'og:image:height', content: '630' },
				{ name: 'twitter:card', content: 'summary_large_image' },
				{ name: 'twitter:image', content: ogImageUrl },
			],
		}
	},
})

function RouteComponent() {
	const navigate = useNavigate()
	const location = useLocation()
	const { address } = Route.useParams()
	const {
		page,
		cursor,
		order,
		tab: requestedTab,
		source,
		line,
		live,
		limit,
		status,
		dir,
		period,
		hideSubmitBatches: hideSubmitBatchesSearch,
		transferDirection,
	} = Route.useSearch()
	const tab = resolveAddressTab(
		requestedTab ?? (source || line !== undefined ? 'contract' : undefined),
		Tip20.isTip20Address(address),
	)
	const {
		accountType,
		isToken: isKnownToken,
		tokenMetadata: initialTokenMetadata,
		tokenLogoURI,
		account,
		contractInfo,
		contractSource,
		transactionsData,
		balancesData,
	} = Route.useLoaderData()

	Address.assert(address)
	const isMounted = useIsMounted()
	const isTip20 = Tip20.isTip20Address(address)
	// Recover token identity in the browser if the loader's bounded RPC timed out.
	const { data: queriedTokenMetadata } = Hooks.token.useGetMetadata({
		token: address,
		query: {
			enabled: isMounted && isKnownToken && !initialTokenMetadata,
			initialData: initialTokenMetadata ?? undefined,
		},
	})
	// Plain ERC-20s have no reserved prefix: probe their metadata after
	// hydration and treat the address as a token when it answers.
	const { data: erc20Metadata } = useErc20Metadata(address, {
		enabled: isMounted && !isKnownToken,
	})
	const isToken = isKnownToken || erc20Metadata !== undefined
	const tokenMetadata =
		initialTokenMetadata ?? queriedTokenMetadata ?? erc20Metadata
	const isZonePortal = isZonePortalAddress(address)
	const hideSubmitBatches = isZonePortal && hideSubmitBatchesSearch === true
	const [portalLive, setPortalLive] = React.useState(true)
	const { data: zonePortalOverview } = useQuery({
		...zonePortalOverviewQueryOptions(address),
		enabled: isMounted && isZonePortal,
		refetchInterval: portalLive ? 4_000 : false,
	})

	const { data: addressMetadata } = useQuery({
		...addressMetadataQueryOptions(address),
		enabled: isMounted,
	})

	const hash = location.hash

	// Track which hash we've already redirected for (prevents re-redirect when
	// user manually switches tabs, but allows redirect for new hash values)
	const redirectedForHashRef = React.useRef<string | null>(null)

	const resolvedAccountType = addressMetadata?.accountType ?? accountType
	const isContract = resolvedAccountType === 'contract'

	React.useEffect(() => {
		// Only redirect if:
		// 1. We have a hash
		// 2. Address is a contract
		// 3. Haven't already redirected for this specific hash
		if (!hash || !isContract || redirectedForHashRef.current === hash) return

		// Determine which tab the hash should navigate to
		const targetTab = resolveContractHashTab(hash)
		if (tab === targetTab) return

		redirectedForHashRef.current = hash
		navigate({
			to: '.',
			search: { page: 1, tab: targetTab, limit },
			hash,
			replace: true,
			resetScroll: false,
		})
	}, [hash, isContract, tab, navigate, limit])

	// Build visible tabs based on address type
	const { data: validatorFees } = useQuery({
		...validatorFeesQueryOptions(address),
		enabled: isMounted && !isTip20,
	})
	const hasUnclaimedFees = (validatorFees?.fees.length ?? 0) > 0
	const vault = useVaultForAddress(address)
	const isVault = !isTip20 && Boolean(vault)
	const visibleTabs: TabValue[] = React.useMemo(() => {
		const tabs: TabValue[] = isZonePortal
			? ['deposits', 'withdrawals', 'batches', 'transactions']
			: ['transactions']
		if (!isTip20) {
			tabs.push('transfers', 'holdings')
			if (hasUnclaimedFees) tabs.push('fees')
		}
		if (isToken) {
			if (!tabs.includes('transfers')) tabs.push('transfers')
			tabs.push('holders')
		}
		if (isTip20) {
			tabs.push('token')
		}
		if (isVault) {
			tabs.push('vault')
		}
		if (isContract) {
			tabs.push('contract', 'interact')
		}
		return tabs
	}, [isToken, isTip20, isContract, isZonePortal, hasUnclaimedFees, isVault])

	const setActiveSection = React.useCallback(
		(newIndex: number) => {
			const newTab = visibleTabs[newIndex] ?? 'transactions'
			navigate({
				to: '.',
				search: (prev) => ({
					...prev,
					page: 1,
					cursor: undefined,
					order: newTab === 'transactions' ? 'desc' : undefined,
					tab: newTab,
				}),
				resetScroll: false,
			})
		},
		[navigate, visibleTabs],
	)

	const setStatus = React.useCallback(
		(newStatus: 'success' | 'reverted' | undefined) => {
			navigate({
				to: '.',
				search: (prev) => ({
					...prev,
					page: 1,
					cursor: undefined,
					order: 'desc',
					status: newStatus,
				}),
				resetScroll: false,
			})
		},
		[navigate],
	)

	const setTransferDirection = React.useCallback(
		(direction: 'in' | 'out' | undefined) => {
			navigate({
				to: '.',
				search: (prev) => ({ ...prev, page: 1, transferDirection: direction }),
				resetScroll: false,
			})
		},
		[navigate],
	)

	const setPeriod = React.useCallback(
		(newPeriod: '24h' | '7d' | undefined) => {
			navigate({
				to: '.',
				search: (prev) => ({
					...prev,
					page: 1,
					cursor: undefined,
					order: 'desc',
					period: newPeriod,
				}),
				resetScroll: false,
			})
		},
		[navigate],
	)

	const activeSection =
		visibleTabs.indexOf(tab) !== -1 ? visibleTabs.indexOf(tab) : 0

	const setHideSubmitBatches = React.useCallback(
		(hide: boolean) => {
			navigate({
				to: '.',
				search: (prev) => ({
					...prev,
					page: 1,
					cursor: undefined,
					order: 'desc',
					hideSubmitBatches: hide || undefined,
				}),
				resetScroll: false,
			})
		},
		[navigate],
	)
	const clearTransactionFilters = React.useCallback(() => {
		navigate({
			to: '.',
			search: (prev) => ({
				...prev,
				page: 1,
				cursor: undefined,
				order: 'desc',
				status: undefined,
				period: undefined,
				hideSubmitBatches: undefined,
			}),
			resetScroll: false,
		})
	}, [navigate])

	const { data: assetsData, isLoading: assetsLoading } = useBalancesData(
		address,
		balancesData,
		// Holdings is shown for every non-TIP-20 address, plain ERC-20s included.
		isMounted && !isTip20,
	)
	// Warm the first page of every non-active tab once the active tab has had a
	// moment to start loading, so switching tabs is instant. Runs once per
	// address; the short delay keeps it from competing with the active request.
	const queryClient = useQueryClient()
	const prefetchedRef = React.useRef<string | null>(null)
	React.useEffect(() => {
		if (prefetchedRef.current === address) return
		// Keep the transfers request isolated from slower history/holder queries.
		// Those tabs fetch normally when the user opens them.
		if (tab === 'transfers') return

		const after =
			period === '24h'
				? Math.floor(Date.now() / 1000) - 86400
				: period === '7d'
					? Math.floor(Date.now() / 1000) - 7 * 86400
					: undefined

		const timer = setTimeout(() => {
			prefetchedRef.current = address

			if (tab !== 'transactions')
				for (const order of ['desc', 'asc'] as const)
					void queryClient.prefetchQuery(
						historyQueryOptions({
							address,
							limit: HISTORY_PAGE_SIZE,
							order,
							status,
							hideSubmitBatches,
							include:
								dir === 'sent'
									? 'sent'
									: dir === 'received'
										? 'received'
										: 'all',
							after,
						}),
					)

			if (visibleTabs.includes('transfers')) {
				if (isToken)
					void queryClient.prefetchQuery(
						transfersQueryOptions({ address, page: 1, limit, account }),
					)
				else
					void queryClient.prefetchQuery(
						accountTransfersQueryOptions({
							account: address,
							page: 1,
							limit,
							direction: transferDirection,
						}),
					)
			}

			if (isToken && tab !== 'holders')
				void queryClient.prefetchQuery(
					holdersQueryOptions({ address, page: 1, limit }),
				)

			if (!isTip20 && tab !== 'holdings')
				void queryClient.prefetchQuery(balancesQueryOptions(address))
		}, 500)

		return () => clearTimeout(timer)
	}, [
		account,
		address,
		dir,
		transferDirection,
		isToken,
		limit,
		period,
		hideSubmitBatches,
		queryClient,
		status,
		tab,
		visibleTabs,
		isTip20,
	])

	return (
		<div
			className={cx(
				'max-[800px]:flex max-[800px]:flex-col max-[800px]:pt-10 max-[800px]:pb-8 w-full',
				'grid w-full pt-20 pb-16 px-4 gap-3.5 min-w-0 grid-cols-[auto_1fr] min-[1240px]:max-w-7xl',
			)}
		>
			<BreadcrumbsSlot className="col-span-full" />
			<AccountCardWithTimestamps
				address={address}
				assetsData={assetsData}
				accountType={accountType}
				addressMetadata={addressMetadata}
				isToken={isToken}
				tokenMetadata={tokenMetadata}
				tokenLogoURI={tokenLogoURI}
				isZonePortal={isZonePortal}
				zonePortalOverview={zonePortalOverview}
			/>
			<SectionsWrapper
				address={address}
				page={page}
				cursor={cursor}
				order={order}
				limit={limit}
				activeSection={activeSection}
				onSectionChange={setActiveSection}
				contractInfo={contractInfo}
				contractSource={contractSource}
				initialData={transactionsData}
				assetsData={assetsData}
				assetsLoading={assetsLoading}
				live={live}
				isContract={isContract}
				isToken={isToken}
				tokenMetadata={tokenMetadata}
				account={account}
				visibleTabs={visibleTabs}
				status={status}
				onStatusChange={setStatus}
				transferDirection={transferDirection}
				onTransferDirectionChange={setTransferDirection}
				dir={dir}
				period={period}
				onPeriodChange={setPeriod}
				hideSubmitBatches={hideSubmitBatches}
				onHideSubmitBatchesChange={
					isZonePortal ? setHideSubmitBatches : undefined
				}
				onClearTransactionFilters={clearTransactionFilters}
				zonePortalOverview={zonePortalOverview}
				portalLive={portalLive}
				onPortalLiveChange={setPortalLive}
			/>
		</div>
	)
}

/**
 * Shared by the route loader (OG meta) and the header component: one cache
 * entry per address, so search-param navigations (paging, tab switches)
 * never block on the slow metadata counts.
 */
function addressMetadataQueryOptions(address: Address.Address) {
	return {
		queryKey: ['address-metadata', address] as const,
		queryFn: () => fetchAddressMetadata({ data: address }),
		staleTime: 30_000,
	}
}

function AccountCardWithTimestamps(props: {
	address: Address.Address
	assetsData: AssetData[]
	accountType?: AccountType
	addressMetadata?: Awaited<ReturnType<typeof fetchAddressMetadata>>
	isZonePortal: boolean
	isToken?: boolean
	tokenLogoURI?: string | undefined
	tokenMetadata?: TokenMetadata | null
	zonePortalOverview?: ZonePortalOverview | undefined
}) {
	const {
		address,
		assetsData,
		accountType: initialAccountType,
		addressMetadata,
		isZonePortal,
		isToken,
		tokenLogoURI,
		tokenMetadata,
		zonePortalOverview,
	} = props

	const resolvedAccountType = addressMetadata?.accountType ?? initialAccountType
	const isTip20 = Tip20.isTip20Address(address)
	const createdTimestamp =
		addressMetadata?.createdTimestamp != null
			? BigInt(addressMetadata.createdTimestamp)
			: undefined

	const virtualAddressParts = getVirtualAddressParts(address)
	const { isTokenListed } = useTokenListMembership()
	const totalValue = React.useMemo(
		() =>
			calculateTotalHoldings(assetsData, {
				isTokenListed: (tokenAddress) =>
					isTokenListed(TEMPO_CHAIN_ID, tokenAddress),
			}),
		[assetsData, isTokenListed],
	)

	if (isZonePortal)
		return (
			<ZonePortalCard
				address={address}
				createdTimestamp={createdTimestamp}
				lastActivityTimestamp={
					addressMetadata?.lastActivityTimestamp
						? BigInt(addressMetadata.lastActivityTimestamp)
						: undefined
				}
				overview={zonePortalOverview}
			/>
		)

	return (
		<div className="min-[800px]:self-start flex flex-col gap-2">
			<AccountCard
				address={address}
				createdTimestamp={createdTimestamp}
				lastActivityTimestamp={
					addressMetadata?.lastActivityTimestamp
						? BigInt(addressMetadata.lastActivityTimestamp)
						: undefined
				}
				totalValue={totalValue}
				hideHoldings={isTip20}
				accountType={resolvedAccountType}
				isToken={isToken}
				tokenLogoURI={tokenLogoURI}
				tokenName={tokenMetadata?.name}
				tokenSymbol={tokenMetadata?.symbol}
				virtualAddressParts={virtualAddressParts}
			/>
			{!isTip20 && <ValidatorCard address={address} />}
			{/* Wallets need a symbol to add a token, and only TIP-20s can pay
			fees, so a symbol-less ERC-20 has no wallet action to offer. */}
			{isToken && (isTip20 || Boolean(tokenMetadata?.symbol)) && (
				<ClientOnly fallback={null}>
					<WalletActions
						address={address}
						symbol={tokenMetadata?.symbol}
						decimals={tokenMetadata?.decimals}
						image={Tip20.resolveLogoURI(tokenLogoURI)}
						feeToken={isTip20}
					/>
				</ClientOnly>
			)}
		</div>
	)
}

type ZonePortalCardProps = {
	address: Address.Address
	createdTimestamp?: bigint | undefined
	lastActivityTimestamp?: bigint | undefined
	overview?: ZonePortalOverview | undefined
}

function ZonePortalCard(props: ZonePortalCardProps): React.JSX.Element {
	const { address, createdTimestamp, lastActivityTimestamp, overview } = props
	const { copy, notifying } = useCopy()
	const numberFormat = React.useMemo(() => new Intl.NumberFormat('en-US'), [])

	return (
		<InfoCard
			title={<InfoCard.Title>Zone Portal</InfoCard.Title>}
			className="min-[800px]:self-start min-[1240px]:w-[258px]"
			sections={[
				<button
					key="address"
					type="button"
					onClick={() => copy(address)}
					className="w-full text-left cursor-pointer press-down text-tertiary"
					title={address}
				>
					<div className="flex items-center gap-[8px] mb-[8px]">
						<span className="copy-13 font-normal">Address</span>
						<div className="relative flex items-center">
							<CopyIcon className="size-3" />
							{notifying && (
								<span className="absolute left-[calc(100%+8px)] copy-13 ">
									copied
								</span>
							)}
						</div>
					</div>
					<p className="max-w-[21ch] break-all font-mono copy-14 text-primary">
						{address}
					</p>
				</button>,
				<div key="balances" className="w-full min-w-0">
					<p className="mb-2 copy-13 text-tertiary">Balances</p>
					<div className="flex flex-col gap-2">
						{overview ? (
							overview.assets.map((asset) => (
								<div
									key={asset.address}
									className="flex min-w-0 items-center justify-between gap-2 copy-13"
								>
									<Link
										to="/token/$address"
										params={{ address: asset.address }}
										className="flex min-w-0 items-center gap-1.5 text-base-content-positive press-down"
									>
										<TokenIcon address={asset.address} name={asset.symbol} />
										<span className="truncate">{asset.symbol}</span>
									</Link>
									<Amount.Base
										value={BigInt(asset.balance)}
										decimals={asset.decimals}
										short
										shortMaximumFractionDigits={6}
									/>
								</div>
							))
						) : (
							<span className="copy-13 text-tertiary">…</span>
						)}
					</div>
				</div>,
				{
					label: 'Deposits',
					value: overview ? (
						<span className="copy-13 text-primary">
							{numberFormat.format(overview.counts.deposits)}
						</span>
					) : (
						<span className="copy-13 text-tertiary">…</span>
					),
				},
				{
					label: 'Withdrawals',
					value: overview ? (
						<span className="copy-13 text-primary">
							{numberFormat.format(overview.counts.withdrawals)}
						</span>
					) : (
						<span className="copy-13 text-tertiary">…</span>
					),
				},
				{
					label: 'Active',
					value: lastActivityTimestamp ? (
						<RelativeTime
							timestamp={lastActivityTimestamp}
							className="copy-13 text-primary"
						/>
					) : (
						<span className="copy-13 text-tertiary">…</span>
					),
				},
				{
					label: 'Created',
					value: createdTimestamp ? (
						<RelativeTime
							timestamp={createdTimestamp}
							className="copy-13 text-primary"
						/>
					) : (
						<span className="copy-13 text-tertiary">…</span>
					),
				},
			]}
		/>
	)
}

function SectionsWrapper(props: {
	address: Address.Address
	page: number
	cursor?: string | undefined
	order?: 'asc' | 'desc' | undefined
	limit: number
	activeSection: number
	onSectionChange: (index: number) => void
	contractInfo: ContractInfo | undefined
	contractSource?: ContractSource | undefined
	initialData: HistoryResponse | undefined
	assetsData: AssetData[]
	assetsLoading: boolean
	live: boolean
	isContract: boolean
	isToken: boolean
	tokenMetadata?: TokenMetadata | null
	account?: Address.Address
	visibleTabs: TabValue[]
	status?: 'success' | 'reverted' | undefined
	onStatusChange: (status: 'success' | 'reverted' | undefined) => void
	transferDirection?: 'in' | 'out' | undefined
	onTransferDirectionChange: (direction: 'in' | 'out' | undefined) => void
	dir?: 'sent' | 'received' | undefined
	period?: '24h' | '7d' | undefined
	onPeriodChange: (period: '24h' | '7d' | undefined) => void
	hideSubmitBatches: boolean
	onHideSubmitBatchesChange?: ((hide: boolean) => void) | undefined
	onClearTransactionFilters: () => void
	zonePortalOverview?: ZonePortalOverview | undefined
	portalLive: boolean
	onPortalLiveChange: (live: boolean) => void
}) {
	const {
		address,
		page,
		cursor,
		order,
		limit,
		activeSection,
		onSectionChange,
		contractInfo,
		contractSource,
		initialData,
		assetsData,
		assetsLoading,
		live,
		isContract,
		isToken,
		tokenMetadata,
		account,
		visibleTabs,
		status,
		onStatusChange,
		transferDirection,
		onTransferDirectionChange,
		dir,
		period,
		onPeriodChange,
		hideSubmitBatches,
		onHideSubmitBatchesChange,
		onClearTransactionFilters,
		zonePortalOverview,
		portalLive,
		onPortalLiveChange,
	} = props
	const { timeFormat, cycleTimeFormat, formatLabel } = useTimeFormat()
	const { voucher } = Route.useSearch()

	const after = React.useMemo(() => {
		if (period === '24h') return Math.floor(Date.now() / 1000) - 86400
		if (period === '7d') return Math.floor(Date.now() / 1000) - 7 * 86400
		return undefined
	}, [period])

	const include =
		dir === 'sent' ? 'sent' : dir === 'received' ? 'received' : ('all' as const)

	// Track hydration to avoid SSR/client mismatch with query data
	const isMounted = useIsMounted()

	const vault = useVaultForAddress(address)
	const isTransactionsTabActive = visibleTabs[activeSection] === 'transactions'
	const isTransfersTabActive = visibleTabs[activeSection] === 'transfers'
	const isHoldersTabActive = visibleTabs[activeSection] === 'holders'
	const isContractTabActive = visibleTabs[activeSection] === 'contract'
	const activeTab = visibleTabs[activeSection]
	const isZonePortalTab =
		activeTab === 'deposits' ||
		activeTab === 'withdrawals' ||
		activeTab === 'batches'
	const zonePortalKind: ZonePortalActivityKind = isZonePortalTab
		? activeTab
		: 'deposits'
	const queryClient = useQueryClient()
	const [isExporting, setIsExporting] = React.useState(false)
	const [exportProgress, setExportProgress] = React.useState<{
		pages: number
		transactions: number
	} | null>(null)
	const [exportError, setExportError] = React.useState<string | null>(null)
	const zonePortalActivityQuery = useQuery({
		...zonePortalActivityQueryOptions({
			address,
			kind: zonePortalKind,
			page,
			limit,
		}),
		enabled: isMounted && isZonePortalTab,
		refetchInterval: portalLive && page === 1 ? 4_000 : false,
	})

	// Fetch readable source first so highlighting never delays contract data.
	const contractSourceQuery = useQuery({
		...useContractSourceQueryOptions({ address, highlight: false }),
		initialData: contractSource,
		enabled: isMounted && isContract,
	})
	// Progressively replace plain source with server-highlighted output only when
	// it is about to be rendered.
	const highlightedContractSourceQuery = useQuery({
		...useContractSourceQueryOptions({ address, highlight: true }),
		enabled:
			isMounted &&
			isContract &&
			isContractTabActive &&
			Boolean(contractSourceQuery.data),
	})
	// Use SSR data until mounted to avoid hydration mismatch, then use query data
	const resolvedContractSource = isMounted
		? (highlightedContractSourceQuery.data ??
			contractSourceQuery.data ??
			undefined)
		: contractSource

	const extractedAbiQuery = useQuery({
		queryKey: ['contract-abi', address],
		queryFn: () => extractContractAbi(address),
		staleTime: Number.POSITIVE_INFINITY,
		enabled:
			isMounted &&
			isContract &&
			!contractInfo?.abi &&
			!contractSourceQuery.data?.abi,
	})

	const resolvedAbi =
		resolvedContractSource?.abi ?? contractInfo?.abi ?? extractedAbiQuery.data
	const isLoadingContractInfo =
		isContract &&
		!resolvedAbi &&
		(!isMounted ||
			contractSourceQuery.isLoading ||
			contractSourceQuery.isFetching ||
			extractedAbiQuery.isLoading ||
			extractedAbiQuery.isFetching)

	const historyOrder = order ?? 'desc'
	const isLatestHistoryPosition =
		historyOrder === 'desc' && cursor === undefined

	const getHistoryQueryOptions = React.useCallback(
		(position: HistoryPosition) =>
			historyQueryOptions({
				address,
				limit: HISTORY_PAGE_SIZE,
				order: position.order,
				cursor: position.cursor,
				status,
				hideSubmitBatches,
				include,
				after,
			}),
		[address, after, include, status, hideSubmitBatches],
	)

	const exportTransactions = React.useCallback(async () => {
		if (isExporting) return
		setIsExporting(true)
		setExportError(null)
		setExportProgress({ pages: 0, transactions: 0 })
		try {
			const exported: EnrichedTransaction[] = []
			const hashes = new Set<string>()
			const cursors = new Set<string>()
			let position: HistoryPosition = { order: 'desc' }
			let pages = 0

			while (true) {
				if (position.cursor) {
					if (cursors.has(position.cursor))
						throw new Error('Transaction history returned a repeated cursor.')
					cursors.add(position.cursor)
				}
				const result = await queryClient.fetchQuery(
					getHistoryQueryOptions(position),
				)
				if (result.error) throw new Error(result.error)
				pages += 1
				for (const transaction of result.transactions) {
					if (hashes.has(transaction.hash)) continue
					hashes.add(transaction.hash)
					exported.push(transaction)
				}
				setExportProgress({ pages, transactions: exported.length })
				if (!result.nextCursor) break
				position = { order: 'desc', cursor: result.nextCursor }
			}

			downloadTransactionsCsv(exported, `transactions-${address}.csv`)
		} catch (error) {
			setExportError(
				error instanceof Error
					? error.message
					: 'Failed to export transactions.',
			)
		} finally {
			setIsExporting(false)
		}
	}, [address, getHistoryQueryOptions, isExporting, queryClient])

	const feedScope = JSON.stringify([
		address,
		activeTab,
		page,
		cursor,
		order,
		limit,
		account,
		status,
		transferDirection,
		dir,
		period,
		hideSubmitBatches,
	])
	const feedEligible = isTransactionsTabActive
		? isLatestHistoryPosition
		: isTransfersTabActive && page === 1
	const feed = useLiveFeed(feedScope, feedEligible, live)

	const latestHistoryQuery = useQuery({
		...historyQueryOptions({
			address,
			limit: HISTORY_PAGE_SIZE,
			order: 'desc',
			status,
			hideSubmitBatches,
			include,
			after,
		}),
		initialData,
		enabled:
			isMounted && (isTransactionsTabActive || initialData !== undefined),
		refetchInterval: false,
		refetchOnWindowFocus: false,
		retry: false,
	})
	const latestHistoryData = latestHistoryQuery.data
	const total = latestHistoryData?.total ?? undefined
	const countCapped = latestHistoryData?.countCapped ?? false
	const selectedHistoryQuery = useQuery({
		...getHistoryQueryOptions({ order: historyOrder, cursor }),
		enabled: isMounted && isTransactionsTabActive && !isLatestHistoryPosition,
	})

	const activeHistoryQuery = isLatestHistoryPosition
		? latestHistoryQuery
		: selectedHistoryQuery
	const historyData = activeHistoryQuery.data
	const error = activeHistoryQuery.isPending ? null : activeHistoryQuery.error
	const transactions = historyData?.transactions ?? []

	// Token transfers query
	const transfersPage = isTransfersTabActive ? page : 1
	const {
		data: transfersData,
		isPending: isTransfersPending,
		isFetching: isTransfersFetching,
		error: tokenTransfersError,
		refetch: refetchTransfers,
	} = useQuery({
		...transfersQueryOptions({
			address,
			page: transfersPage,
			limit,
			account,
		}),
		enabled: isMounted && isToken && isTransfersTabActive,
		refetchInterval: false,
		refetchOnWindowFocus: false,
		retry: false,
	})

	// Account-scoped transfers query (non-token addresses): the D2 split moved
	// transfer-touched rows out of the transactions feed into this view.
	const {
		data: accountTransfersData,
		isPending: isAccountTransfersPending,
		isFetching: isAccountTransfersFetching,
		error: accountTransfersError,
		refetch: refetchAccountTransfers,
	} = useQuery({
		...accountTransfersQueryOptions({
			account: address,
			page: transfersPage,
			limit,
			direction: transferDirection,
		}),
		enabled: isMounted && !isToken && isTransfersTabActive,
		refetchInterval: false,
		refetchOnWindowFocus: false,
		retry: false,
	})

	const liveParams = new URLSearchParams({
		kind: isTransactionsTabActive
			? 'transactions'
			: isToken
				? 'token-transfers'
				: 'account-transfers',
		limit: String(isTransactionsTabActive ? HISTORY_PAGE_SIZE : limit),
		include,
	})
	if (account) liveParams.set('account', account)
	if (transferDirection) liveParams.set('direction', transferDirection)
	if (status) liveParams.set('status', status)
	if (after) liveParams.set('after', String(after))
	if (hideSubmitBatches) liveParams.set('hideSubmitBatches', 'true')
	const streamError = useAddressLive(
		`/api/address/live/${address}?${liveParams}`,
		feed.live,
		(update) => {
			if (update.kind === 'transactions') {
				queryClient.setQueryData(
					getHistoryQueryOptions({ order: 'desc' }).queryKey,
					(old) => {
						const transactions = mergeLiveRows(
							old?.transactions ?? [],
							update.rows,
							(row) => row.hash,
							HISTORY_PAGE_SIZE,
						)
						const last = transactions.at(-1)
						const first = transactions[0]
						const cursorFor = (row: typeof last) =>
							row?.transactionIndex !== undefined
								? btoa(
										JSON.stringify([
											Number(BigInt(row.blockNumber)),
											row.transactionIndex,
										]),
									)
								: undefined
						return {
							total: null,
							limit: HISTORY_PAGE_SIZE,
							nextCursor: null,
							reverseCursor: null,
							countCapped: false,
							...old,
							transactions,
							error: null,
							...(cursorFor(last)
								? { nextCursor: cursorFor(last) ?? null }
								: {}),
							...(cursorFor(first)
								? { reverseCursor: cursorFor(first) ?? null }
								: {}),
						}
					},
				)
			} else if (update.kind === 'token-transfers') {
				queryClient.setQueryData(
					transfersQueryOptions({ address, page: 1, limit, account }).queryKey,
					(old) => ({
						total: 0,
						totalCapped: true,
						...old,
						transfers: mergeLiveRows(
							old?.transfers ?? [],
							update.rows,
							(row) => row.id,
							limit,
						),
					}),
				)
			} else {
				queryClient.setQueryData(
					accountTransfersQueryOptions({
						account: address,
						page: 1,
						limit,
						direction: transferDirection,
					}).queryKey,
					(old) => ({
						total: 0,
						totalCapped: true,
						...old,
						transfers: mergeLiveRows(
							old?.transfers ?? [],
							update.rows,
							(row) => row.id,
							limit,
						),
					}),
				)
			}
		},
		feed.stop,
	)

	const feedError = isTransactionsTabActive
		? latestHistoryQuery.error || latestHistoryQuery.data?.error
		: isToken
			? tokenTransfersError
			: accountTransfersError
	React.useEffect(() => {
		if (feedError) feed.stop()
	}, [feedError, feed.stop])

	const liveControl = (
		<>
			{streamError && (
				<span role="status" className="label-12 text-negative">
					{streamError}
				</span>
			)}
			<button
				type="button"
				aria-pressed={feed.live}
				disabled={!feedEligible}
				title={
					!feedEligible
						? 'Live updates are available on the newest page'
						: feed.live
							? 'Pause live updates'
							: 'Start live updates; pauses when you leave this tab'
				}
				onClick={() => {
					if (feed.live) {
						feed.stop()
						return
					}
					feed.start()
				}}
				className={cx(
					'ml-auto flex shrink-0 items-center gap-[4px] px-[6px] py-[2px] rounded-[4px] label-12 font-medium press-down disabled:opacity-50 disabled:cursor-not-allowed',
					feed.live
						? 'bg-positive/10 text-positive hover:bg-positive/20'
						: 'bg-base-alt text-tertiary hover:bg-base-alt/80',
				)}
			>
				{feed.live ? (
					<>
						<span className="relative flex size-2">
							<span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-positive opacity-75" />
							<span className="relative inline-flex rounded-full size-2 bg-positive" />
						</span>
						<span>Live</span>
					</>
				) : (
					<>
						<PlayIcon className="size-3" />
						<span>Paused</span>
					</>
				)}
			</button>
		</>
	)

	const {
		transfers = [],
		total: transfersTotal = 0,
		totalCapped: transfersTotalCapped = false,
	} = transfersData ?? {}

	const {
		total: accountTransfersTotal = 0,
		totalCapped: accountTransfersTotalCapped = false,
	} = accountTransfersData ?? {}

	// Token holders query
	const holdersPage = isHoldersTabActive ? page : 1
	const {
		data: holdersData,
		isPending: isHoldersPending,
		isFetching: isHoldersFetching,
	} = useQuery({
		...holdersQueryOptions({
			address,
			page: holdersPage,
			limit,
		}),
		enabled: isMounted && isToken && isHoldersTabActive,
	})

	const {
		holders = [],
		total: holdersTotal = 0,
		totalCapped: holdersTotalCapped = false,
		totalBalance: holdersTotalBalance = '0',
		unavailable: holdersUnavailable = false,
	} = holdersData ?? {}

	// Only use after mount AND when the latest edge has loaded to avoid showing
	// a stale count while filters change.
	const totalTrxCount = isMounted && latestHistoryData ? total : undefined
	const historyPageCount =
		totalTrxCount === undefined
			? undefined
			: Math.max(1, Math.ceil(totalTrxCount / HISTORY_PAGE_SIZE))

	const isTransactionsLoading =
		isTransactionsTabActive &&
		!error &&
		(activeHistoryQuery.isPending || !historyData)
	const isTransactionsFetching =
		isTransactionsTabActive &&
		activeHistoryQuery.isFetching &&
		!isTransactionsLoading
	const transfersError = isToken ? tokenTransfersError : accountTransfersError
	const refetchActiveTransfers = isToken
		? refetchTransfers
		: refetchAccountTransfers
	const isTransfersLoading = isToken
		? isTransfersTabActive &&
			!transfersError &&
			(isTransfersPending || !transfersData)
		: isTransfersTabActive &&
			!transfersError &&
			(isAccountTransfersPending || !accountTransfersData)
	const isTransfersFetchingNext = isToken
		? isTransfersTabActive && isTransfersFetching && !isTransfersLoading
		: isTransfersTabActive && isAccountTransfersFetching && !isTransfersLoading
	const isHoldersLoading =
		isHoldersTabActive && (isHoldersPending || !holdersData)
	const isHoldersFetchingNext =
		isHoldersTabActive && isHoldersFetching && !isHoldersLoading

	const prefetchTransactionPages = React.useCallback(
		(initialPosition: HistoryPosition) => {
			if (!isTransactionsTabActive) return

			void (async () => {
				let position = initialPosition
				for (let i = 0; i < PREFETCH_PAGE_COUNT; i++) {
					const next = await queryClient.fetchQuery(
						getHistoryQueryOptions(position),
					)
					if (!next.nextCursor) break
					position = { order: position.order, cursor: next.nextCursor }
				}
			})().catch(() => {})
		},
		[getHistoryQueryOptions, isTransactionsTabActive, queryClient],
	)

	const prefetchTransfersNextPage = React.useCallback(() => {
		if (!isToken || !isTransfersTabActive) return

		for (let i = 1; i <= PREFETCH_PAGE_COUNT; i++) {
			const nextPage = page + i
			const hasNextPage =
				transfersTotalCapped || nextPage <= Math.ceil(transfersTotal / limit)
			if (!hasNextPage) break

			void queryClient
				.prefetchQuery(
					transfersQueryOptions({
						address,
						page: nextPage,
						limit,
						account,
					}),
				)
				.catch(() => {})
		}
	}, [
		account,
		address,
		isToken,
		isTransfersTabActive,
		limit,
		page,
		queryClient,
		transfersTotal,
		transfersTotalCapped,
	])

	const prefetchAccountTransfersNextPage = React.useCallback(() => {
		if (isToken || !isTransfersTabActive) return

		for (let i = 1; i <= PREFETCH_PAGE_COUNT; i++) {
			const nextPage = page + i
			const hasNextPage =
				accountTransfersTotalCapped ||
				nextPage <= Math.ceil(accountTransfersTotal / limit)
			if (!hasNextPage) break

			void queryClient
				.prefetchQuery(
					accountTransfersQueryOptions({
						account: address,
						page: nextPage,
						limit,
						direction: transferDirection,
					}),
				)
				.catch(() => {})
		}
	}, [
		accountTransfersTotal,
		accountTransfersTotalCapped,
		transferDirection,
		address,
		isToken,
		isTransfersTabActive,
		limit,
		page,
		queryClient,
	])

	const prefetchHoldersNextPage = React.useCallback(() => {
		if (!isToken || !isHoldersTabActive) return

		for (let i = 1; i <= PREFETCH_PAGE_COUNT; i++) {
			const nextPage = page + i
			const hasNextPage =
				holdersTotalCapped || nextPage <= Math.ceil(holdersTotal / limit)
			if (!hasNextPage) break

			void queryClient
				.prefetchQuery(
					holdersQueryOptions({
						address,
						page: nextPage,
						limit,
					}),
				)
				.catch(() => {})
		}
	}, [
		address,
		holdersTotal,
		holdersTotalCapped,
		isHoldersTabActive,
		isToken,
		limit,
		page,
		queryClient,
	])

	const isMobile = useMediaQuery('(max-width: 799px)')
	const mode = isMobile ? 'stacked' : 'tabs'

	// Show error state for API failures (instead of crashing the whole page)
	const transactionsError = error ? (
		<div className="rounded-body bg-card-header p-4.5">
			<p className="copy-14 font-medium text-negative">
				Failed to load transaction history
			</p>
			<p className="label-12 text-tertiary mt-1">
				{error instanceof Error ? error.message : 'Unknown error'}
			</p>
		</div>
	) : null

	const transactionsColumns: DataGrid.Column[] = [
		{
			label: (
				<TimeColumnHeader
					label="Time"
					formatLabel={formatLabel}
					onCycle={cycleTimeFormat}
					className="text-secondary hover:text-accent cursor-pointer transition-colors"
				/>
			),
			align: 'start',
			minWidth: 86,
			width: '0.5fr',
		},
		{ label: 'Description', align: 'start', minWidth: 260, width: '2fr' },
		{ label: 'Hash', align: 'end', minWidth: 112, width: '1fr' },
		{ label: 'Fee', align: 'end', minWidth: 64, width: '0.5fr' },
		{ label: 'Total', align: 'end', minWidth: 72, width: '0.5fr' },
	]

	const transfersColumns: DataGrid.Column[] = [
		{
			label: (
				<TimeColumnHeader
					label="Time"
					formatLabel={formatLabel}
					onCycle={cycleTimeFormat}
					className="text-secondary hover:text-accent cursor-pointer transition-colors"
				/>
			),
			align: 'start',
			minWidth: 100,
		},
		{ label: 'Transaction', align: 'start', minWidth: 120 },
		{ label: 'From', align: 'start', minWidth: 140 },
		{ label: 'To', align: 'start', minWidth: 140 },
		{ label: 'Amount', align: 'end', width: 'max-content' },
	]

	const accountTransfersColumns: DataGrid.Column[] = [
		...transfersColumns.slice(0, 4),
		{ label: 'Asset', align: 'start', minWidth: 90 },
		{ label: 'Amount', align: 'end', width: 'max-content' },
	]

	const holdersColumns: DataGrid.Column[] = [
		{ label: 'Address', align: 'start', minWidth: 140 },
		{ label: 'Balance', align: 'end', minWidth: 120 },
		{ label: 'Percentage', align: 'end', minWidth: 100 },
	]

	const zoneTimeColumn: DataGrid.Column = {
		label: (
			<TimeColumnHeader
				label="Time"
				formatLabel={formatLabel}
				onCycle={cycleTimeFormat}
				className="cursor-pointer text-secondary transition-colors hover:text-accent"
			/>
		),
		align: 'start',
		minWidth: 86,
		width: '0.6fr',
	}

	const zoneDepositColumns: DataGrid.Column[] = [
		zoneTimeColumn,
		{ label: 'Asset / amount', align: 'start', minWidth: 160, width: '1.2fr' },
		{ label: 'From', align: 'start', minWidth: 135, width: '1fr' },
		{
			label: (
				<InfoColumnLabel
					label="Processed in"
					info="An accepted checkpoint proves that the zone has processed the deposit. Pending means no accepted checkpoint includes it yet."
				/>
			),
			align: 'start',
			minWidth: 145,
			width: '0.8fr',
		},
		{ label: 'Hash', align: 'end', minWidth: 120, width: '1fr' },
	]

	const zoneWithdrawalColumns: DataGrid.Column[] = [
		zoneTimeColumn,
		{ label: 'Asset / amount', align: 'start', minWidth: 160, width: '1.2fr' },
		{ label: 'Recipient', align: 'start', minWidth: 135, width: '1fr' },
		{
			label: (
				<InfoColumnLabel
					label="Processed in"
					info="The checkpoint that proves this withdrawal and queues it for processing on Tempo."
				/>
			),
			align: 'start',
			minWidth: 145,
			width: '0.8fr',
		},
		{ label: 'Hash', align: 'end', minWidth: 120, width: '1fr' },
	]

	const zoneBatchColumns: DataGrid.Column[] = [
		{
			label: (
				<InfoColumnLabel
					label="Checkpoint"
					info="A checkpoint proves the zone’s execution progress to Tempo without publishing its transaction data."
				/>
			),
			align: 'start',
			minWidth: 115,
			width: '0.7fr',
		},
		{
			label: 'Transaction hash',
			align: 'start',
			minWidth: 180,
			width: '1.5fr',
		},
		{
			...zoneTimeColumn,
			label: (
				<TimeColumnHeader
					label="Submitted"
					formatLabel={formatLabel}
					onCycle={cycleTimeFormat}
					className="cursor-pointer text-secondary transition-colors hover:text-accent"
				/>
			),
		},
		{
			label: (
				<InfoColumnLabel
					label="Deposits processed through"
					info="The highest public deposit number processed by the zone and proven by this checkpoint. A dash means no deposit has been processed yet."
				/>
			),
			align: 'start',
			minWidth: 200,
			width: '0.9fr',
		},
		{
			label: (
				<InfoColumnLabel
					label="Withdrawal queue"
					info="The queue index assigned when this checkpoint adds withdrawals. A dash means the checkpoint added none."
				/>
			),
			align: 'start',
			minWidth: 145,
			width: '1.1fr',
		},
	]

	const zonePortalContextual = (
		<button
			type="button"
			onClick={() => onPortalLiveChange(!portalLive)}
			className={cx(
				'flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 label-12 font-medium press-down',
				portalLive
					? 'bg-positive/10 text-positive hover:bg-positive/20'
					: 'bg-base-alt text-tertiary hover:bg-base-alt/80',
			)}
			title={portalLive ? 'Pause live updates' : 'Resume live updates'}
		>
			{portalLive ? (
				<>
					<span className="relative flex size-2">
						<span className="absolute inline-flex size-full animate-ping rounded-full bg-positive opacity-75" />
						<span className="relative inline-flex size-2 rounded-full bg-positive" />
					</span>
					<span>Live</span>
				</>
			) : (
				<>
					<PlayIcon className="size-3" />
					<span>Paused</span>
				</>
			)}
		</button>
	)

	const zonePortalError = zonePortalActivityQuery.error ? (
		<div className="rounded-body bg-card-header p-4.5">
			<p className="copy-14 font-medium text-negative">
				Zone activity is temporarily unavailable
			</p>
			<p className="mt-1 label-12 text-tertiary">
				{zonePortalActivityQuery.error instanceof Error
					? zonePortalActivityQuery.error.message
					: 'Unknown error'}
			</p>
		</div>
	) : null

	// Holdings uses local pagination state (decoupled from URL `page` param)
	const [holdingsPage, setHoldingsPage] = React.useState(1)
	const [showAllHoldings, setShowAllHoldings] = React.useState(false)
	// Account transfers amount column: currency display ($1.23) vs token amount.
	const [transferAmountDisplay, setTransferAmountDisplay] = React.useState<
		'currency' | 'token'
	>('currency')
	const prevAddressRef = React.useRef(address)
	if (prevAddressRef.current !== address) {
		prevAddressRef.current = address
		setHoldingsPage(1)
		setShowAllHoldings(false)
	}

	const { isTokenListed: isHoldingTokenListed } = useTokenListMembership()
	const { listedAssets, unlistedAssets } = React.useMemo(() => {
		const listed: AssetData[] = []
		const unlisted: AssetData[] = []
		for (const asset of assetsData) {
			if (isHoldingTokenListed(TEMPO_CHAIN_ID, asset.address)) {
				listed.push(asset)
			} else {
				unlisted.push(asset)
			}
		}
		return { listedAssets: listed, unlistedAssets: unlisted }
	}, [assetsData, isHoldingTokenListed])

	const visibleAssets = showAllHoldings ? assetsData : listedAssets
	const hasUnlisted = unlistedAssets.length > 0

	// Clamp page when asset count shrinks (e.g. after a refetch or filter toggle)
	const maxHoldingsPage = Math.max(
		1,
		Math.ceil(visibleAssets.length / ASSETS_PER_PAGE),
	)
	if (holdingsPage > maxHoldingsPage) {
		setHoldingsPage(maxHoldingsPage)
	}

	// Build sections based on visible tabs
	const sections = visibleTabs.map((tabName) => {
		switch (tabName) {
			case 'deposits': {
				const deposits =
					zonePortalActivityQuery.data?.items.filter(
						(item) => item.kind === 'deposit',
					) ?? []
				const total = zonePortalActivityQuery.data?.total ?? 0
				return {
					title: 'Deposits',
					totalItems: zonePortalOverview?.counts.deposits,
					itemsLabel: 'deposits',
					contextual: zonePortalContextual,
					content: zonePortalError ?? (
						<DataGrid
							columns={{
								stacked: zoneDepositColumns,
								tabs: zoneDepositColumns,
							}}
							items={() =>
								deposits.map((deposit) => ({
									key: `${deposit.transactionHash}-${deposit.timestamp}`,
									cells: [
										<TimestampCell
											key="time"
											timestamp={BigInt(deposit.timestamp)}
											link={`/receipt/${deposit.transactionHash}`}
											format={timeFormat}
										/>,
										<Amount
											key="amount"
											value={deposit.amount}
											token={deposit.token}
										/>,
										<AddressCell
											key="from"
											address={deposit.sender}
											label="From"
										/>,
										<ProcessedInBatchCell
											key="batch"
											batch={deposit.processedInBatch}
											fallback="Pending"
										/>,
										<LinkedTransactionHash
											key="hash"
											hash={deposit.transactionHash}
										/>,
									],
									link: {
										href: `/receipt/${deposit.transactionHash}`,
										title: `View receipt ${deposit.transactionHash}`,
									},
								}))
							}
							totalItems={total}
							displayCount={total}
							page={page}
							fetching={zonePortalActivityQuery.isFetching}
							loading={zonePortalActivityQuery.isPending}
							itemsLabel="deposits"
							itemsPerPage={limit}
							pagination="simple"
							emptyState="No deposits found."
						/>
					),
				}
			}
			case 'withdrawals': {
				const withdrawals =
					zonePortalActivityQuery.data?.items.filter(
						(item) => item.kind === 'withdrawal',
					) ?? []
				const total = zonePortalActivityQuery.data?.total ?? 0
				return {
					title: 'Withdrawals',
					totalItems: zonePortalOverview?.counts.withdrawals,
					itemsLabel: 'withdrawals',
					contextual: zonePortalContextual,
					content: zonePortalError ?? (
						<DataGrid
							columns={{
								stacked: zoneWithdrawalColumns,
								tabs: zoneWithdrawalColumns,
							}}
							items={() =>
								withdrawals.map((withdrawal) => ({
									key: `${withdrawal.transactionHash}-${withdrawal.timestamp}`,
									cells: [
										<TimestampCell
											key="time"
											timestamp={BigInt(withdrawal.timestamp)}
											link={`/receipt/${withdrawal.transactionHash}`}
											format={timeFormat}
										/>,
										<Amount
											key="amount"
											value={withdrawal.amount}
											token={withdrawal.token}
										/>,
										<AddressCell
											key="to"
											address={withdrawal.recipient}
											label="To"
										/>,
										<ProcessedInBatchCell
											key="batch"
											batch={withdrawal.processedInBatch}
											fallback="—"
										/>,
										<LinkedTransactionHash
											key="hash"
											hash={withdrawal.transactionHash}
										/>,
									],
									link: {
										href: `/receipt/${withdrawal.transactionHash}`,
										title: `View receipt ${withdrawal.transactionHash}`,
									},
								}))
							}
							totalItems={total}
							displayCount={total}
							page={page}
							fetching={zonePortalActivityQuery.isFetching}
							loading={zonePortalActivityQuery.isPending}
							itemsLabel="withdrawals"
							itemsPerPage={limit}
							pagination="simple"
							emptyState="No withdrawals found."
						/>
					),
				}
			}
			case 'batches': {
				const batches =
					zonePortalActivityQuery.data?.items.filter(
						(item) => item.kind === 'batch',
					) ?? []
				const total = zonePortalActivityQuery.data?.total ?? 0
				return {
					title: 'Checkpoints',
					totalItems: zonePortalOverview?.counts.batches,
					itemsLabel: 'checkpoints',
					contextual: zonePortalContextual,
					content: zonePortalError ?? (
						<DataGrid
							columns={{
								stacked: zoneBatchColumns,
								tabs: zoneBatchColumns,
							}}
							items={() =>
								batches.map((batch) => ({
									key: batch.transactionHash,
									cells: [
										<span key="batch" className="whitespace-nowrap font-mono">
											#{batch.batchIndex}
										</span>,
										<LinkedTransactionHash
											key="hash"
											hash={batch.transactionHash}
											prominent
										/>,
										<TimestampCell
											key="time"
											timestamp={BigInt(batch.timestamp)}
											link={`/receipt/${batch.transactionHash}`}
											format={timeFormat}
										/>,
										<span key="deposit" className="copy-13 text-primary">
											{batch.lastProcessedDepositNumber === '0'
												? '—'
												: `#${batch.lastProcessedDepositNumber}`}
										</span>,
										<span key="queue" className="copy-13 text-primary">
											{batch.withdrawalQueueIndex
												? `#${batch.withdrawalQueueIndex}`
												: '—'}
										</span>,
									],
									link: {
										href: `/receipt/${batch.transactionHash}`,
										title: `View receipt ${batch.transactionHash}`,
									},
								}))
							}
							totalItems={total}
							displayCount={total}
							page={page}
							fetching={zonePortalActivityQuery.isFetching}
							loading={zonePortalActivityQuery.isPending}
							itemsLabel="checkpoints"
							itemsPerPage={limit}
							pagination="simple"
							emptyState="No checkpoints found."
						/>
					),
				}
			}
			case 'transactions':
				return {
					title: 'Transactions',
					totalItems: totalTrxCount ?? transactions.length,
					itemsLabel: 'transactions',
					contextual: (
						<div className="flex flex-wrap items-center gap-3">
							<TransactionFilters
								status={status}
								period={period}
								onStatusChange={onStatusChange}
								onPeriodChange={onPeriodChange}
								hideSubmitBatches={hideSubmitBatches}
								onHideSubmitBatchesChange={onHideSubmitBatchesChange}
								onClearAll={onClearTransactionFilters}
							/>
							<button
								type="button"
								onClick={() => void exportTransactions()}
								disabled={isExporting || isTransactionsLoading}
								aria-busy={isExporting}
								className="flex shrink-0 items-center gap-[6px] rounded-[4px] bg-base-alt px-[8px] py-[4px] label-12 font-medium text-secondary hover:bg-base-alt/80 press-down disabled:cursor-not-allowed disabled:opacity-50"
							>
								<DownloadIcon className="size-3" />
								{isExporting ? 'Exporting…' : 'Export CSV'}
							</button>
							{liveControl}
							{isExporting && exportProgress && (
								<span role="status" className="label-12 text-tertiary">
									Fetching page {exportProgress.pages} (
									{exportProgress.transactions} transactions)…
								</span>
							)}
							{exportError && (
								<span role="alert" className="label-12 text-negative">
									{exportError}
								</span>
							)}
						</div>
					),
					content: transactionsError ?? (
						<DataGrid
							liveScope={feed.live ? feedScope : undefined}
							columns={{
								stacked: transactionsColumns,
								tabs: transactionsColumns,
							}}
							items={() =>
								transactions.map((transaction) => {
									const isVoucherMatch =
										voucher?.final_voucher &&
										transaction.hash.toLowerCase() ===
											voucher.final_voucher.toLowerCase()
									return {
										key: transaction.hash,
										cells: [
											<TransactionTimeCell
												key="time"
												timestamp={transaction.timestamp}
												hash={transaction.hash}
												format={timeFormat}
											/>,
											<TransactionDescCell
												key="desc"
												transaction={transaction}
												accountAddress={address}
											/>,
											<Midcut
												key="hash"
												value={transaction.hash}
												prefix="0x"
												align="end"
											/>,
											<TransactionFeeCell
												key="fee"
												gasUsed={transaction.gasUsed}
												effectiveGasPrice={transaction.effectiveGasPrice}
											/>,
											<TransactionTotalCell
												key="total"
												transaction={transaction}
											/>,
										],
										link: {
											href: `/receipt/${transaction.hash}`,
											title: `View receipt ${transaction.hash}`,
										},
										expanded: isVoucherMatch ? (
											<StreamedPaymentReceipt
												transaction={transaction}
												packetSize={voucher.packet_size ?? 0}
												packetCount={voucher.number ?? 0}
												inputAmount={voucher.input_amount}
												outputAmount={voucher.output_amount}
											/>
										) : undefined,
									}
								})
							}
							totalItems={totalTrxCount ?? transactions.length}
							page={1}
							fetching={isTransactionsFetching}
							loading={isTransactionsLoading}
							itemsLabel="transactions"
							itemsPerPage={HISTORY_PAGE_SIZE}
							pagination={
								<div className="flex flex-col items-center sm:flex-row gap-[12px] border-t border-solid border-card-border px-[16px] py-[12px] label-12 text-tertiary sm:justify-between">
									<HistoryPagination
										position={{ order: historyOrder, cursor }}
										data={historyData}
										pageCount={historyPageCount}
										pageCountCapped={countCapped}
										onPrefetch={prefetchTransactionPages}
									/>
									{hideSubmitBatches ? (
										<span>Submit batches hidden</span>
									) : (
										<Pagination.Count
											totalItems={totalTrxCount ?? 0}
											itemsLabel="transactions"
											loading={totalTrxCount === undefined}
											capped={countCapped}
										/>
									)}
								</div>
							}
							emptyState={
								status || dir || period || hideSubmitBatches
									? 'No matching transactions found.'
									: 'No transactions found.'
							}
						/>
					),
				}
			case 'fees':
				return {
					title: 'Unclaimed Fees',
					content: (
						<ValidatorFees address={address} active={activeTab === 'fees'} />
					),
				}
			case 'holdings': {
				const holdingsPages = Math.ceil(visibleAssets.length / ASSETS_PER_PAGE)
				return {
					title: 'Holdings',
					totalItems: visibleAssets.length,
					itemsLabel: 'assets',
					content: (
						<DataGrid
							columns={{
								stacked: [
									{ label: 'Token', align: 'start', width: '1fr' },
									{ label: 'Amount', align: 'end', width: '1fr' },
								],
								tabs: [
									{ label: 'Name', align: 'start', width: '1fr' },
									{ label: 'Ticker', align: 'start', width: '0.5fr' },
									{ label: 'Currency', align: 'start', width: '0.5fr' },
									{ label: 'Amount', align: 'end', width: '0.5fr' },
									{ label: 'Value', align: 'end', width: '0.5fr' },
								],
							}}
							items={(mode) =>
								visibleAssets
									.slice(
										(holdingsPage - 1) * ASSETS_PER_PAGE,
										holdingsPage * ASSETS_PER_PAGE,
									)
									.map((asset) => ({
										className: 'copy-13',
										cells:
											mode === 'stacked'
												? [
														<AssetIdentity key="name" asset={asset} />,
														<AssetAmount
															key="amount"
															asset={asset}
															multiline
														/>,
													]
												: [
														<AssetName key="name" asset={asset} />,
														<AssetSymbol key="symbol" asset={asset} />,
														<AssetCurrency key="currency" asset={asset} />,
														<AssetAmount key="amount" asset={asset} />,
														<AssetValue key="value" asset={asset} />,
													],
										link: {
											href: `/address/${asset.address}?tab=transfers` as const,
											search: { a: address },
											title: `View token ${asset.address}`,
										},
									}))
							}
							totalItems={visibleAssets.length}
							displayCount={visibleAssets.length}
							page={holdingsPage}
							itemsLabel="assets"
							itemsPerPage={ASSETS_PER_PAGE}
							pagination={
								<HoldingsFooter
									page={holdingsPage}
									pages={holdingsPages}
									totalItems={visibleAssets.length}
									onPageChange={setHoldingsPage}
									hasUnlisted={hasUnlisted}
									showAll={showAllHoldings}
									unlistedCount={unlistedAssets.length}
									onToggleShowAll={() => {
										setShowAllHoldings((prev) => !prev)
										setHoldingsPage(1)
									}}
								/>
							}
							loading={assetsLoading}
							emptyState="No assets found."
						/>
					),
				}
			}
			case 'transfers': {
				const filters = !isToken && (
					<TransferFilters
						direction={transferDirection}
						onDirectionChange={onTransferDirectionChange}
					/>
				)
				if (transfersError) {
					return {
						title: 'Transfers',
						itemsLabel: 'transfers',
						contextual: (
							<div className="flex items-center gap-3">
								{filters}
								{liveControl}
							</div>
						),
						content: (
							<div className="rounded-body bg-card-header p-4.5">
								<p className="copy-14 font-medium text-negative">
									Transfers are temporarily unavailable
								</p>
								<p className="mt-1 label-12 text-tertiary">
									The Tempo API could not complete this request.
								</p>
								<button
									type="button"
									className="mt-3 rounded-body bg-distinct px-3 py-1.5 label-12 text-primary transition-colors hover:bg-base-alt"
									onClick={() => void refetchActiveTransfers()}
								>
									Try again
								</button>
							</div>
						),
					}
				}
				if (!isToken) {
					// Account-scoped view: rows span multiple tokens, so amounts
					// carry per-row token metadata.
					const accountTransfers = accountTransfersData?.transfers ?? []
					const accountTotal = accountTransfersData?.total ?? 0
					const accountTotalCapped = accountTransfersData?.totalCapped ?? false
					return {
						title: 'Transfers',
						totalItems:
							accountTransfersData &&
							(accountTotalCapped ? '10k+' : accountTotal),
						itemsLabel: 'transfers',
						contextual: (
							<div className="flex items-center gap-3">
								{filters}
								{liveControl}
							</div>
						),
						content: (
							<DataGrid
								liveScope={feed.live ? feedScope : undefined}
								columns={{
									stacked: accountTransfersColumns,
									tabs: accountTransfersColumns,
								}}
								items={() => {
									const validTransfers = accountTransfers.flatMap(
										(transfer) => {
											const timestamp = parseTimestampBigInt(transfer.timestamp)
											const value = parseOptionalBigInt(transfer.value)
											if (timestamp === null || value === null) return []

											return [{ transfer, timestamp, value }]
										},
									)

									return validTransfers.map(
										({ transfer, timestamp, value }) => {
											const isSender = Address.isEqual(transfer.from, address)
											const isRecipient = Address.isEqual(transfer.to, address)
											const direction =
												isSender && isRecipient
													? ('self' as const)
													: isSender
														? ('out' as const)
														: ('in' as const)

											return {
												key: transfer.id,
												cells: [
													<TimestampCell
														key="time"
														timestamp={timestamp}
														link={`/receipt/${transfer.transactionHash}`}
														format={timeFormat}
													/>,
													<TransactionCell
														key="tx"
														hash={transfer.transactionHash}
													/>,
													<AddressCell
														key="from"
														address={transfer.from}
														label="From"
													/>,
													<AddressCell
														key="to"
														address={transfer.to}
														label="To"
													/>,
													<Link
														key="asset"
														to="/address/$address"
														params={{ address: transfer.token.address }}
														title={transfer.token.address}
														preload="intent"
														className="flex items-center gap-[6px] label-12 text-primary hover:text-accent transition-colors press-down"
													>
														<TokenIcon address={transfer.token.address} />
														<span>
															{transfer.token.symbol ??
																`${transfer.token.address.slice(0, 6)}…${transfer.token.address.slice(-4)}`}
														</span>
													</Link>,
													<TransferAmountCell
														key="amount"
														value={value}
														direction={direction}
														display={transferAmountDisplay}
														onToggleDisplay={() =>
															setTransferAmountDisplay((previous) =>
																previous === 'currency' ? 'token' : 'currency',
															)
														}
														decimals={transfer.token.decimals}
														symbol={transfer.token.symbol}
														currency={
															isHoldingTokenListed(
																TEMPO_CHAIN_ID,
																transfer.token.address,
															)
																? transfer.token.currency
																: undefined
														}
													/>,
												],
												link: {
													href: `/receipt/${transfer.transactionHash}`,
													title: `View receipt ${transfer.transactionHash}`,
												},
											}
										},
									)
								}}
								totalItems={accountTotal}
								displayCount={accountTotal}
								displayCountCapped={accountTotalCapped}
								page={page}
								fetching={isTransfersFetchingNext}
								loading={isTransfersLoading}
								itemsLabel="transfers"
								itemsPerPage={limit}
								pagination="simple"
								onPrefetchNextPage={prefetchAccountTransfersNextPage}
								emptyState="No transfers found."
							/>
						),
					}
				}
				return {
					title: 'Transfers',
					totalItems:
						transfersData && (transfersTotalCapped ? '100k+' : transfersTotal),
					itemsLabel: 'transfers',
					contextual: (
						<div className="flex items-center gap-3">
							{account && (
								<FilterIndicator account={account} tokenAddress={address} />
							)}
							{liveControl}
						</div>
					),
					content: (
						<DataGrid
							liveScope={feed.live ? feedScope : undefined}
							columns={{
								stacked: transfersColumns,
								tabs: transfersColumns,
							}}
							items={() => {
								const validTransfers = transfers.flatMap((transfer) => {
									const timestamp = parseTimestampBigInt(transfer.timestamp)
									const value = parseOptionalBigInt(transfer.value)
									if (timestamp === null || value === null) return []

									return [{ transfer, timestamp, value }]
								})

								return validTransfers.map(({ transfer, timestamp, value }) => ({
									key: transfer.id,
									cells: [
										<TimestampCell
											key="time"
											timestamp={timestamp}
											link={`/receipt/${transfer.transactionHash}`}
											format={timeFormat}
										/>,
										<TransactionCell
											key="tx"
											hash={transfer.transactionHash}
										/>,
										<AddressCell
											key="from"
											address={transfer.from}
											label="From"
										/>,
										<AddressCell key="to" address={transfer.to} label="To" />,
										<TransferAmountCell
											key="amount"
											value={value}
											display={transferAmountDisplay}
											onToggleDisplay={() =>
												setTransferAmountDisplay((previous) =>
													previous === 'currency' ? 'token' : 'currency',
												)
											}
											decimals={tokenMetadata?.decimals}
											symbol={tokenMetadata?.symbol}
											currency={
												isHoldingTokenListed(TEMPO_CHAIN_ID, address)
													? tokenMetadata?.currency
													: undefined
											}
										/>,
									],
									link: {
										href: `/receipt/${transfer.transactionHash}`,
										title: `View receipt ${transfer.transactionHash}`,
									},
								}))
							}}
							totalItems={transfersTotal}
							displayCount={transfersTotal}
							displayCountCapped={transfersTotalCapped}
							page={page}
							fetching={isTransfersFetchingNext}
							loading={isTransfersLoading}
							itemsLabel="transfers"
							itemsPerPage={limit}
							pagination="simple"
							onPrefetchNextPage={prefetchTransfersNextPage}
							emptyState="No transfers found."
						/>
					),
				}
			}
			case 'holders':
				return {
					title: 'Holders',
					totalItems:
						holdersData && !holdersUnavailable
							? holdersTotalCapped
								? '100k+'
								: holdersTotal
							: undefined,
					itemsLabel: 'holders',
					content: (
						<DataGrid
							columns={{
								stacked: holdersColumns,
								tabs: holdersColumns,
							}}
							items={() => {
								const totalBalanceBn = BigInt(holdersTotalBalance)
								const onChainSupply = tokenMetadata?.totalSupply ?? 0n
								const supplyDenominator =
									totalBalanceBn > onChainSupply
										? totalBalanceBn
										: onChainSupply
								return holders.map((holder) => {
									const percentage =
										supplyDenominator > 0n
											? Number(
													(BigInt(holder.balance) * 10_000n) /
														supplyDenominator,
												) / 100
											: 0
									return {
										cells: [
											<AddressCell key="address" address={holder.address} />,
											<BalanceCell
												key="balance"
												balance={holder.balance}
												decimals={tokenMetadata?.decimals}
											/>,
											<span key="percentage" className="label-12 text-primary">
												{percentage.toFixed(2)}%
											</span>,
										],
										link: {
											href: `/address/${address}?tab=transfers&a=${holder.address}`,
											title: `View transfers for ${holder.address}`,
										},
									}
								})
							}}
							totalItems={holdersTotal}
							displayCount={holdersTotal}
							displayCountCapped={holdersTotalCapped}
							page={page}
							fetching={isHoldersFetchingNext}
							loading={isHoldersLoading}
							itemsLabel="holders"
							itemsPerPage={limit}
							pagination="simple"
							onPrefetchNextPage={prefetchHoldersNextPage}
							emptyState={
								holdersUnavailable
									? "Holders are unavailable: this token's balances can't be rebuilt from its transfer history."
									: 'No holders found.'
							}
						/>
					),
				}
			case 'token':
				return {
					title: 'Token',
					totalItems: 0,
					itemsLabel: 'items',
					content: <Tip20TokenTabContent address={address} />,
				}
			case 'vault':
				return {
					title: 'Vault',
					totalItems: 0,
					itemsLabel: 'items',
					contextual: vault ? <VaultPageLink vault={vault} /> : null,
					content: vault ? (
						<VaultTabContent vault={vault} address={address} />
					) : null,
				}
			case 'contract':
				return {
					title: 'Contract',
					totalItems: 0,
					itemsLabel: 'items',
					content: (
						<ContractTabContent
							address={address}
							abi={resolvedAbi}
							docsUrl={
								resolvedContractSource?.kind === 'native'
									? resolvedContractSource.docsUrl
									: contractInfo?.docsUrl
							}
							isLoadingContractInfo={isLoadingContractInfo}
							source={resolvedContractSource}
						/>
					),
				}
			case 'interact':
				return {
					title: 'Interact',
					totalItems: 0,
					itemsLabel: 'functions',
					content: (
						<InteractTabContent
							address={address}
							abi={resolvedAbi}
							docsUrl={
								resolvedContractSource?.kind === 'native'
									? resolvedContractSource.docsUrl
									: contractInfo?.docsUrl
							}
							isLoadingContractInfo={isLoadingContractInfo}
						/>
					),
				}
			default:
				return {
					title: 'Unknown',
					totalItems: 0,
					itemsLabel: 'items',
					content: null,
				}
		}
	})

	return (
		<Sections
			key={address}
			mode={mode}
			sections={sections}
			defaultExpandedSection={
				Tip20.isTip20Address(address)
					? sections[activeSection]?.title
					: undefined
			}
			activeSection={activeSection}
			onSectionChange={onSectionChange}
		/>
	)
}

type InfoColumnLabelProps = { label: string; info: string }

function InfoColumnLabel(props: InfoColumnLabelProps): React.JSX.Element {
	return (
		<span className="inline-flex items-center gap-1">
			<span>{props.label}</span>
			<span
				className="cursor-help label-12 text-tertiary"
				title={props.info}
				role="img"
				aria-label={props.info}
			>
				ⓘ
			</span>
		</span>
	)
}

type ProcessedInBatchCellProps = {
	batch: ZonePortalBatchReference | null
	fallback: string
}

function ProcessedInBatchCell(
	props: ProcessedInBatchCellProps,
): React.JSX.Element {
	if (!props.batch) {
		return (
			<span className="whitespace-nowrap copy-13 text-tertiary">
				{props.fallback}
			</span>
		)
	}

	return (
		<span className="whitespace-nowrap copy-13">
			Checkpoint{' '}
			<Link
				to="/receipt/$hash"
				params={{ hash: props.batch.transactionHash }}
				preload="intent"
				className="text-accent transition-colors hover:text-accent/80 press-down"
				title={`View checkpoint #${props.batch.index}`}
			>
				#{props.batch.index}
			</Link>
		</span>
	)
}

type LinkedTransactionHashProps = { hash: Hex.Hex; prominent?: boolean }

function LinkedTransactionHash(
	props: LinkedTransactionHashProps,
): React.JSX.Element {
	return (
		<Link
			to="/receipt/$hash"
			params={{ hash: props.hash }}
			preload="intent"
			className={cx(
				'w-full copy-13 press-down',
				props.prominent
					? 'font-medium text-accent transition-colors hover:text-accent/80'
					: 'text-tertiary',
			)}
			title={props.hash}
		>
			<Midcut
				value={props.hash}
				prefix="0x"
				align={props.prominent ? 'start' : 'end'}
			/>
		</Link>
	)
}

function TransactionTimeCell(props: {
	timestamp: number
	hash: Hex.Hex
	format: TimeFormat
}) {
	const { timestamp, hash, format } = props
	const safeTimestamp = Number.isFinite(timestamp) ? Math.trunc(timestamp) : 0
	return (
		<TransactionTimestamp
			timestamp={BigInt(safeTimestamp)}
			link={`/receipt/${hash}`}
			format={format}
		/>
	)
}

function parseOptionalBigInt(
	value: string | number | bigint | null | undefined,
): bigint | null {
	if (value === null || value === undefined) return null
	if (typeof value === 'bigint') return value
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return null
		return BigInt(Math.trunc(value))
	}
	try {
		return BigInt(value)
	} catch {
		return null
	}
}

function parseTimestampBigInt(value: string | null | undefined): bigint | null {
	if (!value) return null

	const direct = parseOptionalBigInt(value)
	if (direct !== null) return direct

	const parsedDate = Date.parse(value)
	if (Number.isFinite(parsedDate)) {
		return BigInt(Math.floor(parsedDate / 1000))
	}

	return null
}

function TransactionDescCell(props: {
	transaction: EnrichedTransaction
	accountAddress: Address.Address
}) {
	const { transaction, accountAddress } = props
	if (!transaction.knownEvents.length) {
		return <span className="text-secondary">No events</span>
	}
	return (
		<TransactionDescription
			transaction={
				transaction as unknown as Parameters<
					typeof TransactionDescription
				>[0]['transaction']
			}
			knownEvents={transaction.knownEvents}
			transactionReceipt={undefined}
			accountAddress={accountAddress}
		/>
	)
}

function TransactionFeeCell(props: {
	gasUsed: string
	effectiveGasPrice: string
}) {
	const { isTokenListed } = useTokenListMembership()
	const fee =
		Hex.toBigInt(props.gasUsed as Hex.Hex) *
		Hex.toBigInt(props.effectiveGasPrice as Hex.Hex)
	const feeRaw = formatUnits(fee, 18)
	const showUsdPrefix = TEMPO_FEE_TOKEN
		? isTokenListed(TEMPO_CHAIN_ID, TEMPO_FEE_TOKEN)
		: true
	const feeDisplay = showUsdPrefix
		? PriceFormatter.format(fee, { decimals: 18, format: 'short' })
		: PriceFormatter.formatAmountShort(feeRaw)
	return <span className="text-tertiary">{feeDisplay}</span>
}

function TransactionTotalCell(props: { transaction: EnrichedTransaction }) {
	const { transaction } = props
	const { isTokenListed } = useTokenListMembership()

	const events = React.useMemo(() => {
		return transaction.knownEvents.filter((event) => event.type !== 'approval')
	}, [transaction.knownEvents])
	const eventTokens = React.useMemo(
		() =>
			events.flatMap((event) =>
				event.parts.flatMap((part) =>
					part.type === 'amount' ? [part.value] : [],
				),
			),
		[events],
	)
	const showUsdPrefix =
		eventTokens.length > 0
			? areUsdPricedTokens(TEMPO_CHAIN_ID, eventTokens, isTokenListed)
			: TEMPO_FEE_TOKEN
				? isTokenListed(TEMPO_CHAIN_ID, TEMPO_FEE_TOKEN)
				: true

	const infiniteLabel = <span className="text-secondary">−</span>

	const hasAmounts = events.some((event) =>
		event.parts.some((part) => part.type === 'amount'),
	)
	if (!hasAmounts)
		return (
			<Amount.Base
				value={0n}
				decimals={0}
				prefix={showUsdPrefix ? '$' : undefined}
				short
				infinite={infiniteLabel}
			/>
		)

	const normalizedDecimals = NORMALIZED_KNOWN_EVENT_TOTAL_DECIMALS
	const totalValue = calculateKnownEventsTotal(events)
	if (totalValue === undefined || !showUsdPrefix)
		return (
			<span className="text-tertiary" title="No comparable payment total">
				—
			</span>
		)

	if (totalValue === 0n) {
		const value = transaction.value
			? Hex.toBigInt(transaction.value as Hex.Hex)
			: 0n
		if (value === 0n) return <span className="text-tertiary">—</span>
		return (
			<Amount.Base
				value={value}
				decimals={18}
				infinite={infiniteLabel}
				prefix={showUsdPrefix ? '$' : undefined}
				short
			/>
		)
	}

	return (
		<Amount.Base
			value={totalValue}
			decimals={normalizedDecimals}
			infinite={infiniteLabel}
			prefix={showUsdPrefix ? '$' : undefined}
			short
		/>
	)
}

export function HistoryPagination(
	props: HistoryPagination.Props,
): React.JSX.Element {
	const { position, data, pageCount, pageCountCapped, onPrefetch } = props
	const location = useLocation()
	const navigation = getHistoryNavigation(position, data)
	const previousRef = useHistoryPrefetchRef(navigation.previous, onPrefetch)
	const nextRef = useHistoryPrefetchRef(navigation.next, onPrefetch)
	const isFirst = position.order === 'desc' && position.cursor === undefined
	const isLast = position.order === 'asc' && position.cursor === undefined
	const isOnlyPage = position.cursor === undefined && data?.nextCursor === null
	const currentPage = isFirst
		? 1
		: isLast && !pageCountCapped
			? pageCount
			: getHistoryStatePage(location.state)
	const buttonClass = cx(
		'rounded-button border border-base-border hover:bg-alt flex items-center justify-center cursor-pointer active:translate-y-[0.5px] aria-disabled:cursor-not-allowed aria-disabled:opacity-50 size-[24px] text-primary',
	)

	return (
		<div className="flex items-center justify-center sm:justify-start gap-[6px]">
			<Link
				to="."
				resetScroll={false}
				search={(previous) => ({
					...previous,
					page: 1,
					cursor: undefined,
					order: 'desc',
				})}
				state={(previous) => ({
					...previous,
					addressHistoryPage: 1,
				})}
				disabled={isFirst || isOnlyPage}
				className={buttonClass}
				title="First page"
			>
				<ChevronFirst className="size-[14px]" />
			</Link>
			<Link
				ref={previousRef}
				to="."
				preload="viewport"
				resetScroll={false}
				search={(previous) => ({
					...previous,
					page: 1,
					cursor: navigation.previous?.cursor,
					order: navigation.previous?.order,
				})}
				state={(previous) => ({
					...previous,
					addressHistoryPage:
						currentPage === undefined
							? undefined
							: Math.max(1, currentPage - 1),
				})}
				disabled={!navigation.previous}
				className={buttonClass}
				title="Previous page"
			>
				<ChevronLeft className="size-[14px]" />
			</Link>
			<span className="text-tertiary font-medium tabular-nums px-[4px] whitespace-nowrap">
				<span className="text-primary">
					{currentPage === undefined
						? '?'
						: Pagination.numFormat.format(currentPage)}
				</span>
				{' of '}
				{pageCount === undefined ? (
					'…'
				) : (
					<>
						{pageCountCapped && '> '}
						{Pagination.numFormat.format(pageCount)}
					</>
				)}
			</span>
			<Link
				ref={nextRef}
				to="."
				preload="viewport"
				resetScroll={false}
				search={(previous) => ({
					...previous,
					page: 1,
					cursor: navigation.next?.cursor,
					order: navigation.next?.order,
				})}
				state={(previous) => ({
					...previous,
					addressHistoryPage:
						currentPage === undefined ? undefined : currentPage + 1,
				})}
				disabled={!navigation.next}
				className={buttonClass}
				title="Next page"
			>
				<ChevronRight className="size-[14px]" />
			</Link>
			<Link
				to="."
				resetScroll={false}
				search={(previous) => ({
					...previous,
					page: 1,
					cursor: undefined,
					order: 'asc',
				})}
				state={(previous) => ({
					...previous,
					addressHistoryPage: pageCountCapped ? undefined : pageCount,
				})}
				disabled={isLast || isOnlyPage}
				className={buttonClass}
				title="Last page"
			>
				<ChevronLast className="size-[14px]" />
			</Link>
		</div>
	)
}

export declare namespace HistoryPagination {
	type Props = {
		position: HistoryPosition
		data: HistoryResponse | undefined
		pageCount: number | undefined
		pageCountCapped: boolean
		onPrefetch: (position: HistoryPosition) => void
	}
}

function useHistoryPrefetchRef(
	position: HistoryPosition | undefined,
	onPrefetch: (position: HistoryPosition) => void,
): React.RefObject<HTMLAnchorElement | null> {
	const ref = React.useRef<HTMLAnchorElement>(null)
	const order = position?.order
	const cursor = position?.cursor

	React.useEffect(() => {
		const element = ref.current
		if (!element || !order) return

		const observer = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting) return
			onPrefetch({ order, cursor })
			observer.disconnect()
		})
		observer.observe(element)
		return () => observer.disconnect()
	}, [cursor, onPrefetch, order])

	return ref
}

function HoldingsFooter(props: {
	page: number
	pages: number
	totalItems: number
	onPageChange: (page: number) => void
	hasUnlisted: boolean
	showAll: boolean
	unlistedCount: number
	onToggleShowAll: () => void
}) {
	const {
		page,
		pages,
		totalItems,
		onPageChange,
		hasUnlisted,
		showAll,
		unlistedCount,
		onToggleShowAll,
	} = props
	const btnClass = cx(
		'rounded-button border border-base-border hover:bg-alt flex items-center justify-center cursor-pointer active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-50 size-[24px] text-primary',
	)
	return (
		<div className="flex flex-col gap-0 border-t border-solid border-card-border">
			{pages > 1 && (
				<div className="flex flex-col items-center sm:flex-row gap-[12px] px-[16px] py-[12px] label-12 text-tertiary sm:justify-between">
					<div className="flex items-center justify-center sm:justify-start gap-[6px]">
						<button
							type="button"
							onClick={() => onPageChange(1)}
							disabled={page <= 1}
							className={btnClass}
							title="First page"
						>
							<ChevronFirst className="size-[14px]" />
						</button>
						<button
							type="button"
							onClick={() => onPageChange(page - 1)}
							disabled={page <= 1}
							className={btnClass}
							title="Previous page"
						>
							<ChevronLeft className="size-[14px]" />
						</button>
						<span className="text-tertiary font-medium tabular-nums px-[4px] whitespace-nowrap">
							<span className="text-primary">
								{Pagination.numFormat.format(page)}
							</span>
							{' of '}
							{Pagination.numFormat.format(pages)}
						</span>
						<button
							type="button"
							onClick={() => onPageChange(page + 1)}
							disabled={page >= pages}
							className={btnClass}
							title="Next page"
						>
							<ChevronRight className="size-[14px]" />
						</button>
						<button
							type="button"
							onClick={() => onPageChange(pages)}
							disabled={page >= pages}
							className={btnClass}
							title="Last page"
						>
							<ChevronLast className="size-[14px]" />
						</button>
					</div>
					<Pagination.Count
						totalItems={totalItems}
						itemsLabel={Pagination.pluralize(totalItems, 'assets')}
					/>
				</div>
			)}
			{hasUnlisted && (
				<div
					className={cx(
						'flex items-center justify-center px-[16px] py-[10px] label-12',
						pages > 1 && 'border-t border-solid border-card-border',
					)}
				>
					<button
						type="button"
						onClick={onToggleShowAll}
						className="inline-flex items-center gap-1.5 text-tertiary hover:text-secondary transition-colors cursor-pointer"
					>
						{showAll ? (
							<>
								<EyeOffIcon className="size-[14px]" />
								Hide {unlistedCount} unverified{' '}
								{unlistedCount === 1 ? 'token' : 'tokens'}
							</>
						) : (
							<>
								<EyeIcon className="size-[14px]" />
								Show {unlistedCount} unverified{' '}
								{unlistedCount === 1 ? 'token' : 'tokens'}
							</>
						)}
					</button>
				</div>
			)}
		</div>
	)
}

function FilterIndicator(props: {
	account: Address.Address
	tokenAddress: Address.Address
}) {
	const { account, tokenAddress } = props
	return (
		<div className="flex items-center gap-2 label-12">
			<span className="text-tertiary">Filtered:</span>
			<Link
				to="/address/$address"
				params={{ address: account }}
				className="text-accent press-down font-mono"
				title={account}
			>
				<Midcut value={account} prefix="0x" />
			</Link>
			<Link
				to="/address/$address"
				params={{ address: tokenAddress }}
				search={{ tab: 'transfers' }}
				className="text-tertiary press-down"
				title="Clear filter"
			>
				<XIcon className="size-3.5 translate-y-px" />
			</Link>
		</div>
	)
}

// Deterministic per-row coin-flip so SSR and client render agree
function seededBool(i: number): boolean {
	let x = (i ^ 0xdeadbeef) >>> 0
	x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0
	x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0
	return ((x ^ (x >>> 16)) & 1) === 0
}

function StreamedPaymentReceipt(props: {
	transaction: EnrichedTransaction
	packetSize: number
	packetCount: number
	inputAmount?: number
	outputAmount?: number
}) {
	const { transaction, packetSize, packetCount, inputAmount, outputAmount } =
		props

	const makeAmountPart = (amount: number): KnownEvent['parts'] =>
		TEMPO_FEE_TOKEN
			? [
					{
						type: 'amount',
						value: {
							value: BigInt(Math.round(amount * 1_000_000)),
							decimals: 6,
							token: TEMPO_FEE_TOKEN,
						},
					},
				]
			: []

	const defaultAmountParts = makeAmountPart(packetSize)
	const inputAmountParts =
		inputAmount !== undefined ? makeAmountPart(inputAmount) : defaultAmountParts
	const outputAmountParts =
		outputAmount !== undefined
			? makeAmountPart(outputAmount)
			: defaultAmountParts

	const hasAlternating = inputAmount !== undefined || outputAmount !== undefined

	const digits = String(packetCount).length

	return (
		<div className="pb-4 font-sans copy-13">
			{/* On-chain settlement — visually part of the main row */}
			<div className="bg-base-alt -mx-[16px] px-[16px] py-[10px] border-b-2 border-base-border flex items-center">
				<span
					className="text-tertiary tabular-nums text-right shrink-0 mr-[10px]"
					style={{ minWidth: `${digits}ch` }}
				>
					↓
				</span>
				<span className="label-12 text-accent shrink-0 w-[64px] italic">
					on-chain
				</span>
				{transaction.knownEvents
					.filter(
						(e) => e.type === 'settle channel' || e.type === 'close channel',
					)
					.map((e, i) => (
						<TxEventDescription key={i} event={e} />
					))}
			</div>

			{/* Off-chain section header */}
			<div className="flex items-center gap-[8px] pt-[12px] pb-[6px] label-12 text-tertiary r">
				<span>off-chain vouchers</span>
				<span className="flex-1 border-t border-solid border-distinct" />
				<span>{packetCount.toLocaleString()}</span>
			</div>

			{/* Off-chain voucher rows — capped at 3000 to prevent render crashes */}
			{Array.from({ length: Math.min(packetCount, 3000) }, (_, i) => {
				const amountParts = hasAlternating
					? seededBool(i)
						? inputAmountParts
						: outputAmountParts
					: defaultAmountParts
				return (
					<div
						key={i}
						className="flex items-center py-[9px] border-b border-solid border-distinct"
					>
						<span
							className="text-tertiary tabular-nums text-right shrink-0 mr-[10px]"
							style={{ minWidth: `${digits}ch` }}
						>
							{i + 1}
						</span>
						<span className="label-12 text-tertiary shrink-0 w-[64px]">
							off-chain
						</span>
						<div className="flex items-center gap-[10px] ml-auto">
							<TxEventDescription.Part
								part={{ type: 'action', value: 'Pay' }}
							/>
							{amountParts.map((p, j) => (
								<TxEventDescription.Part key={j} part={p} />
							))}
						</div>
					</div>
				)
			})}
		</div>
	)
}
