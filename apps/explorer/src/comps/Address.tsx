import { Link } from '@tanstack/react-router'
import type { Address as AddressType } from 'ox'
import { useAddressHighlight } from '#comps/AddressHighlight'
import { ProjectTag } from '#comps/ProjectTag'
import { Midcut } from '#comps/Midcut'
import { cx } from '#lib/css'
import { useIntegration } from '#lib/integrations'

export function Address(props: Address.Props) {
	const {
		address,
		align,
		chars = 3,
		className,
		label: explicitLabel,
		search,
		self,
		title,
	} = props
	const integration = useIntegration(address)
	const label = explicitLabel ?? integration?.label
	const { isHighlighted, handlers } = useAddressHighlight(address)
	const tagged = !explicitLabel && integration
	const link = (
		<Link
			to="/address/$address"
			params={{ address }}
			search={search}
			title={title ?? (label ? address : undefined)}
			preload="intent"
			className={cx(
				'text-accent press-down hover:underline font-mono inline-flex min-w-0',
				align === 'end' && !tagged && 'w-full justify-end',
				isHighlighted && 'underline',
				className,
			)}
			{...handlers}
		>
			{label ? (
				<span className="font-sans truncate">{label}</span>
			) : (
				<Midcut align={align} min={chars} prefix="0x" value={address} />
			)}
		</Link>
	)
	return (
		<>
			{tagged ? (
				<span
					className={cx(
						'inline-flex min-w-0 items-center gap-[6px]',
						align === 'end' && 'w-full justify-end',
					)}
				>
					<ProjectTag name={tagged.project} displayName={tagged.displayName} />
					{link}
				</span>
			) : (
				link
			)}
			{self && <span className="text-tertiary"> (self)</span>}
		</>
	)
}

export namespace Address {
	export interface Props {
		address: AddressType.Address
		align?: Midcut.Props['align']
		chars?: number
		className?: string
		/** A known name shown instead of the address, such as a system contract's. */
		label?: string | undefined
		search?: Record<string, unknown>
		self?: boolean
		title?: string
	}
}
