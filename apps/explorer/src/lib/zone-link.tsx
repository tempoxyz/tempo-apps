import { useQuery } from '@tanstack/react-query'
import * as Json from 'ox/Json'
import * as React from 'react'
import {
	parseZoneAuthorizationToken,
	readZoneAuthorizationFragment,
	type ZoneAuthorizationToken,
	zoneAuthorizationHeader,
} from '#lib/domain/zone-auth'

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

/** The Zone link token, kept only in memory once read from the URL fragment. */
export function useZoneLinkToken(): ZoneAuthorizationToken | null {
	const [raw, setRaw] = React.useState(takeFragmentToken)
	React.useEffect(() => {
		const onChange = () => {
			const next = takeFragmentToken()
			if (next) setRaw(next)
		}
		window.addEventListener('hashchange', onChange)
		return () => window.removeEventListener('hashchange', onChange)
	}, [])
	return React.useMemo(
		() => (raw ? parseZoneAuthorizationToken(raw) : null),
		[raw],
	)
}

/** POSTs to a Zone link API route once, with the token in its header. */
export function useZoneLinkQuery<data>(
	path: string,
	token: ZoneAuthorizationToken | null,
) {
	return useQuery({
		queryKey: ['zone-link', path, token?.token],
		enabled: Boolean(token),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		queryFn: async () => {
			const response = await fetch(path, {
				method: 'POST',
				headers: { [zoneAuthorizationHeader]: token?.token ?? '' },
			})
			const body = Json.parse(await response.text()) as data | { error: string }
			if (body && typeof body === 'object' && 'error' in body)
				throw new Error(body.error)
			return body as data
		},
	})
}

export function ZoneLinkMessage(props: {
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

export const zoneLinkMissingText =
	'Zone transactions are private. Open this page with a link that carries a signed authorization from the sending wallet (#auth=…).'
