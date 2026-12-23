import { Link } from '@tanstack/react-router'
import type { Address } from 'ox'
import { useAddressHighlight } from '#comps/AddressHighlight'
import { ProjectTag } from '#comps/IntegrationLabel'
import { Midcut } from '#comps/Midcut'
import { cx } from '#lib/css'
import { useIntegration } from '#lib/integrations'

export function AddressCell(props: {
	address: Address.Address
	label?: string
	asLink?: boolean
}) {
	const { address, label, asLink = true } = props
	const { isHighlighted, handlers } = useAddressHighlight(address)
	const integration = useIntegration(address)
	const content = integration ? (
		<span className="block truncate font-sans">{integration.label}</span>
	) : (
		<Midcut value={address} prefix="0x" />
	)
	const title = `${label ? `${label}: ` : ''}${address}`

	const cell = asLink ? (
		<Link
			to="/address/$address"
			params={{ address }}
			preload="intent"
			className={cx(
				'copy-14 text-accent hover:text-accent/80 transition-colors press-down w-full min-w-0 font-mono',
				isHighlighted && 'underline',
			)}
			title={title}
			{...handlers}
		>
			{content}
		</Link>
	) : (
		<span
			className={cx(
				'copy-14 text-accent w-full min-w-0 font-mono',
				isHighlighted && 'underline',
			)}
			title={title}
			{...handlers}
		>
			{content}
		</span>
	)

	if (!integration?.displayName) return cell
	return (
		<span className="flex w-full min-w-0 items-center gap-[6px]">
			<ProjectTag
				name={integration.project}
				displayName={integration.displayName}
			/>
			{cell}
		</span>
	)
}
