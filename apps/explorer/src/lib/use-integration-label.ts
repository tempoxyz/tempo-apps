import { useQuery } from '@tanstack/react-query'
import { getTempoEnv } from '#lib/env'
import { fetchIntegrationLabels } from '#lib/server/integration-labels'

export function useIntegrationLabel(address: string): string | undefined {
	const { data } = useQuery({
		queryKey: ['integration-labels', getTempoEnv()],
		queryFn: () => fetchIntegrationLabels(),
		staleTime: 300_000,
		retry: false,
	})
	return data?.[address.toLowerCase()]
}
