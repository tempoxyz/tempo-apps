import { Link } from '@tanstack/react-router'
import type { Address as AddressType } from 'ox'
import { useAddressHighlight } from '#comps/AddressHighlight'
import { Midcut } from '#comps/Midcut'
import { cx } from '#lib/css'
import { getAddressLabel } from '#lib/domain/address-book.ts'

export function Address(props: Address.Props) {
	const {
		address,
		align,
		chars = 3,
		className,
		label: label_,
		search,
		self,
		title,
	} = props
	const label = label_ ?? getAddressLabel(address)
	const { isHighlighted, handlers } = useAddressHighlight(address)
	return (
		<>
			<Link
				to="/address/$address"
				params={{ address }}
				search={search}
				title={title ?? (label ? address : undefined)}
				preload="intent"
				className={cx(
					'text-accent press-down hover:underline font-mono inline-flex min-w-0',
					align === 'end' && 'w-full justify-end',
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
			{self && <span className="text-tertiary"> (self)</span>}
		</>
	)
}

/**
 * An address as text: its address book name when it has one, otherwise the
 * shortened hex.
 */
export function AddressText(props: AddressText.Props): React.JSX.Element {
	const { address, align, min } = props
	const label = getAddressLabel(address)
	if (label) return <span className="font-sans truncate">{label}</span>
	return <Midcut value={address} prefix="0x" align={align} min={min} />
}

export declare namespace AddressText {
	type Props = {
		address: AddressType.Address
		align?: Midcut.Props['align']
		min?: number | undefined
	}
}

export namespace Address {
	export interface Props {
		address: AddressType.Address
		align?: Midcut.Props['align']
		chars?: number
		className?: string
		/** A name shown instead of the address. Defaults to its address book name. */
		label?: string | undefined
		search?: Record<string, unknown>
		self?: boolean
		title?: string
	}
}
