import { Link } from '@tanstack/react-router'
import { Tag } from 'regen-ui'
import { cx } from '#lib/css'

/** A project tag, linking to the project page when `name` is set. */
export function ProjectTag(props: ProjectTag.Props) {
	const { name, displayName } = props
	const tag = <Tag className="shrink-0">{displayName}</Tag>
	if (!name) return tag
	return (
		<Link
			to="/project/$name"
			params={{ name }}
			className="shrink-0 press-down"
			title={`View ${displayName}`}
		>
			{tag}
		</Link>
	)
}

export declare namespace ProjectTag {
	type Props = { name?: string | undefined; displayName: string }
}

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
			{project && <ProjectTag displayName={project} />}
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
