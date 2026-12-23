import { Tag } from 'regen-ui'
import { cx } from '#lib/css'

/** A registry label with its project name shown as a tag. */
export function IntegrationLabel(props: IntegrationLabel.Props) {
	const { label, project, className } = props
	return (
		<span
			className={cx(
				'inline-flex min-w-0 items-center gap-[6px] font-sans',
				className,
			)}
		>
			{project && <Tag className="shrink-0">{project}</Tag>}
			<span className="truncate">{label}</span>
		</span>
	)
}

export declare namespace IntegrationLabel {
	type Props = {
		label: string
		project?: string | undefined
		className?: string | undefined
	}
}
