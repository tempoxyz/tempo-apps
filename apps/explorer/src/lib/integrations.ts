import { queryOptions, useQuery } from '@tanstack/react-query'
import { getTempoEnv } from '#lib/env'
import {
	empty,
	fetchIntegrations,
	type IntegrationSource,
	type Integrations,
	shortLabel,
} from '#lib/server/integrations'

export const integrationsQueryOptions = () =>
	queryOptions({
		queryKey: ['integrations', getTempoEnv()],
		queryFn: () => fetchIntegrations(),
		staleTime: 300_000,
		retry: false,
	})

/** A registered contract with its project's display name. */
export function useIntegration(address: string) {
	const { projects, contracts } =
		useQuery(integrationsQueryOptions()).data ?? empty
	const contract = contracts[address.toLowerCase()]
	const displayName = contract && projects[contract.project]?.displayName
	return (
		contract && {
			...contract,
			label: shortLabel(contract.label, displayName),
			displayName,
		}
	)
}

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

export { shortLabel }

export const sourceUrl = ({ repo, rev, path }: IntegrationSource) =>
	`${repo}/blob/${rev}/${path}`
