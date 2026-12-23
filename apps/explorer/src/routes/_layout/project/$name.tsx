import { createFileRoute, notFound } from '@tanstack/react-router'
import { Github } from '@tempoxyz/ds/icons'
import { DataGrid } from '#comps/DataGrid'
import { Midcut } from '#comps/Midcut'
import { NotFound } from '#comps/NotFound'
import { Sections } from '#comps/Sections'
import { useMediaQuery } from '#lib/hooks'
import {
	getProject,
	integrationsQueryOptions,
	sourceUrl,
} from '#lib/integrations'

export const Route = createFileRoute('/_layout/project/$name')({
	component: ProjectPage,
	notFoundComponent: ({ data }) => (
		<NotFound
			title="Project Not Found"
			message="The project is not registered on this network."
			data={data as NotFound.NotFoundData}
		/>
	),
	loader: async ({ context, params }) => {
		const project = getProject(
			await context.queryClient.ensureQueryData(integrationsQueryOptions()),
			params.name,
		)
		if (!project) throw notFound()
		return project
	},
	head: ({ loaderData }) => {
		const title = `${loaderData?.displayName ?? 'Project'} – Tempo Explorer`
		const description = `Browse ${loaderData?.displayName ?? 'project'} contracts on Tempo.`
		return {
			meta: [
				{ title },
				{ name: 'description', content: description },
				{ property: 'og:title', content: title },
				{ property: 'og:description', content: description },
			],
		}
	},
})

function ProjectPage(): React.JSX.Element {
	const { displayName, repos, contracts } = Route.useLoaderData()
	const mode = useMediaQuery('(max-width: 799px)') ? 'stacked' : 'tabs'

	const columns: DataGrid.Column[] = [
		{ label: 'Contract', align: 'start', width: '2fr', minWidth: 200 },
		{ label: 'Address', align: 'start', width: '2fr', minWidth: 160 },
		{ label: 'Source', align: 'end', width: '2fr', minWidth: 160 },
	]

	return (
		<div className="flex flex-col gap-6 px-4 pt-8 sm:pt-20 pb-16 max-w-[1200px] mx-auto w-full">
			<div className="flex flex-col gap-3 pl-[17px] sm:flex-row sm:items-center sm:justify-between">
				<h1 className="text-[24px] sm:text-[32px] leading-tight tracking-[-0.02em] font-semibold text-primary">
					{displayName}
				</h1>
				{repos.length > 0 && (
					<div className="-ml-[17px] sm:ml-0 flex flex-wrap gap-2 sm:justify-end">
						{repos.map((repo) => (
							<a
								key={repo}
								href={repo}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex items-center gap-1.5 rounded-full border border-card-border bg-card px-4 py-1 copy-13 text-secondary hover:text-primary press-down"
							>
								<Github className="size-3.5" />
								{repo.replace('https://github.com/', '')}
							</a>
						))}
					</div>
				)}
			</div>
			<Sections.Context.Provider value={{ mode }}>
				<section className="w-full overflow-x-auto rounded-body border border-card-border bg-card font-sans">
					<DataGrid
						columns={{ stacked: columns.slice(0, 1), tabs: columns }}
						items={(gridMode) =>
							contracts.map(([address, { label, source }]) => {
								const cells = [
									<span key="label" className="truncate">
										{label}
									</span>,
									<span key="address" className="font-mono text-accent w-full">
										<Midcut value={address} prefix="0x" />
									</span>,
									source ? (
										<a
											key="source"
											href={sourceUrl(source)}
											target="_blank"
											rel="noopener noreferrer"
											className="text-accent hover:underline press-down truncate"
											title={source.path}
										>
											{source.path}
										</a>
									) : (
										<span key="source" className="text-tertiary">
											—
										</span>
									),
								]
								return {
									key: address,
									cells:
										gridMode === 'stacked'
											? [
													<div
														key="contract"
														className="flex flex-col min-w-0 gap-1"
													>
														{cells}
													</div>,
												]
											: cells,
									link: {
										href: `/address/${address}`,
										title: `View ${label}`,
									},
								}
							})
						}
						totalItems={contracts.length}
						page={1}
						pagination={null}
					/>
				</section>
			</Sections.Context.Provider>
		</div>
	)
}
