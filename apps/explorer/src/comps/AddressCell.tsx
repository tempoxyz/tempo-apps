import { Link } from '@tanstack/react-router'
import type { Address } from 'ox'
import { useAddressHighlight } from '#comps/AddressHighlight'
import { Midcut } from '#comps/Midcut'
import { cx } from '#lib/css'
import { useIntegrationLabel } from '#lib/use-integration-label'

export function AddressCell(props: {
	address: Address.Address
	label?: string
	asLink?: boolean
}) {
	const { address, label, asLink = true } = props
	const { isHighlighted, handlers } = useAddressHighlight(address)
	const integrationLabel = useIntegrationLabel(address)
	const content = integrationLabel ? (
		<span className="block truncate font-sans">{integrationLabel}</span>
	) : (
		<Midcut value={address} prefix="0x" />
	)
	const title = `${label ? `${label}: ` : ''}${address}`

	if (!asLink)
		return (
			<span
				className={cx(
					'copy-14 text-accent w-full font-mono',
					isHighlighted && 'underline',
				)}
				title={title}
				{...handlers}
			>
				{content}
			</span>
		)

	return (
		<Link
			to="/address/$address"
			params={{ address }}
			preload="intent"
			className={cx(
				'copy-14 text-accent hover:text-accent/80 transition-colors press-down w-full font-mono',
				isHighlighted && 'underline',
			)}
			title={title}
			{...handlers}
		>
			{content}
		</Link>
	)
}
