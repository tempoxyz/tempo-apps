import { useRouter } from '@tanstack/react-router'
import * as React from 'react'

export function useIsMounted() {
	const [isMounted, setIsMounted] = React.useState(false)

	React.useEffect(() => {
		setIsMounted(true)
	}, [])

	return isMounted
}

/** Whether `timeout` ms have passed since mount or since `key` last changed. */
export function useElapsed(props: useElapsed.Props) {
	const { key, timeout } = props

	const [elapsedKey, setElapsedKey] = React.useState<string | null>(null)

	React.useEffect(() => {
		const timer = setTimeout(() => setElapsedKey(key), timeout)
		return () => {
			clearTimeout(timer)
			// Start over if this key comes back later.
			setElapsedKey(null)
		}
	}, [key, timeout])

	return elapsedKey === key
}

export declare namespace useElapsed {
	type Props = {
		key: string
		timeout: number
	}
}

export function useCopy(props: useCopy.Props = { timeout: 800 }) {
	const { timeout } = props

	const [notifying, setNotifying] = React.useState(false)
	const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)

	const copy: useCopy.Result['copy'] = React.useCallback(
		async (value: string) => {
			if (timer.current) clearTimeout(timer.current)
			try {
				if (!navigator.clipboard) throw new Error('Clipboard API not supported')
				await navigator.clipboard.writeText(value)
				setNotifying(true)
				timer.current = setTimeout(() => setNotifying(false), timeout)
			} catch (error) {
				console.error('Failed to copy text: ', error)
			}
		},
		[timeout],
	)

	return { copy, notifying }
}

export declare namespace useCopy {
	type Props = {
		timeout?: number | undefined
	}

	type Result = {
		copy: (value: string) => Promise<void>
		notifying: boolean
	}
}

export function useMediaQuery(query: string) {
	// Use null to indicate "unknown" state during SSR
	const [matches, setMatches] = React.useState<boolean | null>(null)

	React.useEffect(() => {
		const mediaQuery = window.matchMedia(query)
		setMatches(mediaQuery.matches)

		const handler = (e: MediaQueryListEvent) => setMatches(e.matches)
		mediaQuery.addEventListener('change', handler)
		return () => mediaQuery.removeEventListener('change', handler)
	}, [query])

	// Return false during SSR/initial render to ensure consistent hydration
	return matches ?? false
}

export function useCopyPermalink(props: useCopyPermalink.Props) {
	const { fragment } = props

	const { copy: copyLink, notifying: linkNotifying } = useCopy({
		timeout: 2_000,
	})

	const handleCopyPermalink = React.useCallback(() => {
		const url = new URL(window.location.href)
		url.hash = fragment
		void copyLink(url.toString())
	}, [fragment, copyLink])

	return { copyLink, linkNotifying, handleCopyPermalink }
}

export declare namespace useCopyPermalink {
	type Props = {
		fragment: string
	}

	type Result = {
		linkNotifying: boolean
		handleCopyPermalink: () => Promise<void>
		copyLink?: (value: string) => Promise<void>
	}
}

export function useDownload(props: useDownload.Props) {
	const { value, filename, contentType } = props

	const download = React.useCallback(() => {
		if (!value || typeof window === 'undefined') return

		const blob = new Blob([value], { type: contentType })
		const url = URL.createObjectURL(blob)

		const anchor = document.createElement('a')
		anchor.href = url
		anchor.download = filename

		document.body.appendChild(anchor)
		anchor.click()
		document.body.removeChild(anchor)
		URL.revokeObjectURL(url)
	}, [value, filename, contentType])

	return { download }
}

export declare namespace useDownload {
	type Props = {
		value: string
		filename: string
		contentType:
			| 'text/csv'
			| 'text/plain'
			| 'application/json'
			| 'application/pdf'
	}
}

export function useKeyboardShortcut(shortcuts: Record<string, () => void>) {
	React.useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			const target = event.target as HTMLElement
			const key = event.key.toLowerCase()
			const shortcutKey =
				(event.metaKey || event.ctrlKey) && !event.altKey ? `mod+${key}` : key
			const supportsModifiedShortcut = shortcutKey in shortcuts
			if (
				!supportsModifiedShortcut &&
				(target.tagName === 'INPUT' ||
					target.tagName === 'TEXTAREA' ||
					target.isContentEditable)
			) {
				return
			}
			if (
				(supportsModifiedShortcut || (!event.metaKey && !event.ctrlKey)) &&
				!event.altKey &&
				shortcutKey in shortcuts
			) {
				event.preventDefault()
				shortcuts[shortcutKey]?.()
			}
		}
		window.addEventListener('keydown', handleKeyDown)
		return () => window.removeEventListener('keydown', handleKeyDown)
	}, [shortcuts])
}

export function usePermalinkHighlight(props: usePermalinkHighlight.Props) {
	const { elementId, highlightDuration = 2_000, onTargetChange } = props

	const [hash, setHash] = React.useState<string | null>(null)

	React.useEffect(() => {
		setHash(window.location.hash)

		const handleHashChange = () => setHash(window.location.hash)
		window.addEventListener('hashchange', handleHashChange)
		return () => window.removeEventListener('hashchange', handleHashChange)
	}, [])

	React.useEffect(() => {
		if (hash === null) return

		const isTarget = hash === `#${elementId}`
		if (!isTarget) return

		onTargetChange?.(true)

		const highlightClasses = [
			'ring-1',
			'ring-accent',
			'ring-offset-1',
			'transition-shadow',
			'duration-500',
		] as const

		let highlightTimer: ReturnType<typeof setTimeout> | undefined
		let fadeTimer: ReturnType<typeof setTimeout> | undefined
		let initialTimer: ReturnType<typeof setTimeout> | undefined
		let observerCleanup: (() => void) | undefined
		let highlightedElement: HTMLElement | undefined

		const removeHighlightClasses = () => {
			if (!highlightedElement) return
			highlightedElement.classList.remove(
				...highlightClasses,
				'ring-transparent',
			)
		}

		const scrollAndHighlight = (element: HTMLElement) => {
			highlightedElement = element
			element.scrollIntoView({ behavior: 'smooth', block: 'center' })
			element.classList.add(...highlightClasses)
			highlightTimer = setTimeout(() => {
				element.classList.remove('ring-accent')
				element.classList.add('ring-transparent')
				fadeTimer = setTimeout(() => {
					element.classList.remove(...highlightClasses, 'ring-transparent')
				}, 500)
			}, highlightDuration)
		}

		const element = document.getElementById(elementId)
		if (element) {
			initialTimer = setTimeout(() => scrollAndHighlight(element), 100)
		} else {
			const observer = new MutationObserver(() => {
				const el = document.getElementById(elementId)
				if (el) {
					observer.disconnect()
					scrollAndHighlight(el)
				}
			})

			observer.observe(document.body, { childList: true, subtree: true })
			observerCleanup = () => observer.disconnect()
		}

		return () => {
			clearTimeout(initialTimer)
			clearTimeout(highlightTimer)
			clearTimeout(fadeTimer)
			removeHighlightClasses()
			observerCleanup?.()
		}
	}, [elementId, highlightDuration, onTargetChange, hash])
}

export declare namespace usePermalinkHighlight {
	type Props = {
		elementId: string
		highlightDuration?: number
		onTargetChange?: (isTarget: boolean) => void
	}
}

export function useRoutePrefetch(options: useRoutePrefetch.Options) {
	const { to, params, delay, enabled = true } = options
	const router = useRouter()
	const prefetchDelay = delay ?? router.options.defaultPreloadDelay ?? 150
	const timeoutRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	)

	const cancel = React.useCallback(() => {
		if (timeoutRef.current) {
			clearTimeout(timeoutRef.current)
			timeoutRef.current = undefined
		}
	}, [])

	const prefetch = React.useCallback(() => {
		if (!enabled) return
		cancel()
		timeoutRef.current = setTimeout(() => {
			router.preloadRoute({ to, params } as never).catch(() => {})
		}, prefetchDelay)
	}, [enabled, cancel, router, to, params, prefetchDelay])

	React.useEffect(() => cancel, [cancel])

	return React.useMemo(() => ({ prefetch, cancel }), [prefetch, cancel])
}

export declare namespace useRoutePrefetch {
	type Options = {
		to: string
		params: Record<string, string>
		delay?: number
		enabled?: boolean
	}
}

/**
 * Props for a clickable table row that navigates like a link: client-side
 * on a plain click, in a new tab on a modifier or middle click. Links and
 * buttons inside the row handle their own clicks.
 */
export function useRowLink(): (href: string) => useRowLink.Props {
	const router = useRouter()
	return (href) => {
		const open = (event: React.MouseEvent<HTMLTableRowElement>) => {
			if ((event.target as HTMLElement).closest('a, button')) return
			// A click that ends a text selection inside the row keeps it.
			const selection = window.getSelection()
			if (
				selection &&
				!selection.isCollapsed &&
				event.currentTarget.contains(selection.anchorNode)
			)
				return
			// Right, back and forward buttons keep their own behaviour.
			if (event.button !== 0 && event.button !== 1) return
			// Another site's page opens in a new tab, as its link does.
			if (
				event.button === 1 ||
				event.metaKey ||
				event.ctrlKey ||
				event.shiftKey ||
				/^https?:\/\//.test(href)
			) {
				window.open(href, '_blank', 'noopener')
				return
			}
			if (event.button === 0) void router.navigate({ to: href })
		}
		return { 'data-href': href, onClick: open, onAuxClick: open }
	}
}

export declare namespace useRowLink {
	type Props = {
		'data-href': string
		onClick: (event: React.MouseEvent<HTMLTableRowElement>) => void
		onAuxClick: (event: React.MouseEvent<HTMLTableRowElement>) => void
	}
}
