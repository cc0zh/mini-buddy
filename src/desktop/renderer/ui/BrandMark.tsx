import { useId } from "react";

/**
 * Refined Mini Buddy companion emblem — warm jade glass squircle with soft inner
 * depth and an approachable minimalist face, calibrated for 20px–52px sizes.
 */
export function BrandMark({ size = 28 }: { size?: number }) {
	const uid = useId().replace(/:/g, "");
	const bgId = `mb-bg-${uid}`;
	const sheenId = `mb-sheen-${uid}`;

	return (
		<svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true" className="mb-brand-mark">
			<defs>
				<linearGradient id={bgId} x1="4" y1="3" x2="32" y2="33" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="#26a96c" />
					<stop offset="52%" stopColor="#168352" />
					<stop offset="100%" stopColor="#0f5f3c" />
				</linearGradient>
				<radialGradient
					id={sheenId}
					cx="0"
					cy="0"
					r="1"
					gradientUnits="userSpaceOnUse"
					gradientTransform="translate(12 8) rotate(50) scale(22 20)"
				>
					<stop offset="0%" stopColor="#ffffff" stopOpacity="0.34" />
					<stop offset="55%" stopColor="#ffffff" stopOpacity="0.06" />
					<stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
				</radialGradient>
			</defs>
			<rect x="2" y="2" width="32" height="32" rx="10.5" fill={`url(#${bgId})`} />
			<rect x="2" y="2" width="32" height="32" rx="10.5" fill={`url(#${sheenId})`} />
			<rect x="2.5" y="2.5" width="31" height="31" rx="10" stroke="#ffffff" strokeOpacity="0.22" strokeWidth="1" />
			{/* Soft frosted companion visor */}
			<rect x="8.5" y="11" width="19" height="12.5" rx="6.25" fill="#ffffff" fillOpacity="0.94" />
			{/* Expressive warm eyes */}
			<circle cx="14.2" cy="17.2" r="2" fill="#145338" />
			<circle cx="21.8" cy="17.2" r="2" fill="#145338" />
			<circle cx="13.5" cy="16.5" r="0.65" fill="#ffffff" />
			<circle cx="21.1" cy="16.5" r="0.65" fill="#ffffff" />
			{/* Subtle companion smile */}
			<path
				d="M14.4 26.8c2.1 1.25 5.1 1.25 7.2 0"
				stroke="#ffffff"
				strokeOpacity="0.9"
				strokeWidth="1.8"
				strokeLinecap="round"
			/>
		</svg>
	);
}
