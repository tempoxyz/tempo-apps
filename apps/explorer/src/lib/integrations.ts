import { queryOptions, useQuery } from '@tanstack/react-query'
import { createServerFn } from '@tanstack/react-start'
import { getTempoEnv } from '#lib/env'
import {
	getIntegrations,
	type IntegrationSource,
	type Integrations,
} from '#lib/server/integrations'

const fetchIntegrations = createServerFn({ method: 'GET' }).handler(() =>
	getIntegrations(),
)

export const integrationsQueryOptions = () =>
	queryOptions({
		queryKey: ['integrations', getTempoEnv()],
		queryFn: () => fetchIntegrations(),
		staleTime: 300_000,
		retry: false,
	})

export const useIntegration = (address: string) =>
	useQuery(integrationsQueryOptions()).data?.contracts[address.toLowerCase()]

/** A project with its contracts sorted by label, or undefined when unknown. */
export function getProject(
	{ projects, contracts }: Integrations,
	name: string,
) {
	const project = Object.hasOwn(projects, name) ? projects[name] : undefined
	return (
		project && {
			...project,
			contracts: Object.entries(contracts)
				.filter(([, contract]) => contract.project === name)
				.sort(([, a], [, b]) => a.label.localeCompare(b.label)),
		}
	)
}

export const sourceUrl = ({ repo, rev, path }: IntegrationSource) =>
	`${repo}/blob/${rev}/${path}`
