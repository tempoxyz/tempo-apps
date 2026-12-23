import { Link } from '@tanstack/react-router'
import { Tag } from 'regen-ui'

/** A project tag, linking to the project page when `name` is set. */
export function ProjectTag(props: ProjectTag.Props): React.JSX.Element {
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
