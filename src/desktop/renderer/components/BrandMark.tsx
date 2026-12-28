/** Original minimal companion mark for mini-buddy (independent geometric SVG). */
export function BrandMark({ size = 20 }: { size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			aria-hidden="true"
			style={{ display: "block", flexShrink: 0 }}
		>
			<rect x="2" y="2" width="20" height="20" rx="6.5" fill="var(--brand-bg)" />
			<rect x="6.5" y="7.5" width="11" height="8" rx="4" stroke="var(--brand-fg)" strokeWidth="1.7" />
			<circle cx="10.2" cy="11.5" r="1.15" fill="var(--brand-fg)" />
			<circle cx="13.8" cy="11.5" r="1.15" fill="var(--brand-dot)" />
			<path d="M9.5 18.1c1.3.7 3.7.7 5 0" stroke="var(--brand-fg)" strokeWidth="1.6" strokeLinecap="round" />
		</svg>
	);
}
