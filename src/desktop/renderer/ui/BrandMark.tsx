/**
 * Original geometric Mini Buddy mark — clean rounded companion tile with an emerald status eye.
 */
export function BrandMark({ size = 28 }: { size?: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="mb-brand-mark">
			<rect
				x="2"
				y="2"
				width="28"
				height="28"
				rx="9"
				fill="var(--primary-btn-bg)"
				stroke="var(--border-strong)"
				strokeWidth="1"
			/>
			<rect
				x="7.5"
				y="9.5"
				width="17"
				height="12"
				rx="6"
				fill="none"
				stroke="var(--primary-btn-text)"
				strokeWidth="2.1"
			/>
			<circle cx="13" cy="15.5" r="1.8" fill="var(--primary-btn-text)" />
			<circle cx="19" cy="15.5" r="2.1" fill="#38b679" />
			<path
				d="M12.2 24.4c1.9 1.1 5.7 1.1 7.6 0"
				stroke="var(--primary-btn-text)"
				strokeWidth="1.9"
				strokeLinecap="round"
			/>
		</svg>
	);
}
