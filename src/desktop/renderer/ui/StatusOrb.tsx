import { memo, useEffect, useRef } from "react";

export type StatusOrbTone = "offline" | "idle" | "working" | "waiting" | "error";

interface OrbPalette {
	c1: readonly [number, number, number];
	c2: readonly [number, number, number];
	c3: readonly [number, number, number];
	glow: number;
	speed: number;
}

const PALETTES: Record<StatusOrbTone, OrbPalette> = {
	idle: {
		c1: [45, 212, 191],
		c2: [56, 189, 248],
		c3: [22, 163, 114],
		glow: 0.34,
		speed: 1.1,
	},
	working: {
		c1: [59, 130, 246],
		c2: [20, 184, 166],
		c3: [99, 102, 241],
		glow: 0.48,
		speed: 2.3,
	},
	waiting: {
		c1: [245, 158, 11],
		c2: [251, 191, 36],
		c3: [234, 120, 48],
		glow: 0.44,
		speed: 1.6,
	},
	error: {
		c1: [239, 68, 68],
		c2: [248, 113, 113],
		c3: [220, 76, 76],
		glow: 0.4,
		speed: 1.2,
	},
	offline: {
		c1: [161, 161, 170],
		c2: [113, 113, 122],
		c3: [180, 184, 192],
		glow: 0.16,
		speed: 0.4,
	},
};

function drawOrb(
	ctx: CanvasRenderingContext2D,
	stage: number,
	palette: OrbPalette,
	phase: number,
	isDark: boolean,
): void {
	const cx = stage / 2;
	const cy = stage / 2;
	const r = stage * 0.255;

	ctx.clearRect(0, 0, stage, stage);

	// Soft ambient halo
	const [r1, g1, b1] = palette.c1;
	const [r2, g2, b2] = palette.c2;
	const [r3, g3, b3] = palette.c3;
	const halo = ctx.createRadialGradient(cx, cy, r * 0.3, cx, cy, r * 1.85);
	halo.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${palette.glow * (isDark ? 0.78 : 0.52)})`);
	halo.addColorStop(0.55, `rgba(${r2}, ${g2}, ${b2}, ${palette.glow * (isDark ? 0.3 : 0.18)})`);
	halo.addColorStop(1, "rgba(0,0,0,0)");
	ctx.fillStyle = halo;
	ctx.beginPath();
	ctx.arc(cx, cy, r * 1.85, 0, Math.PI * 2);
	ctx.fill();

	// Clipped fluid glass sphere
	ctx.save();
	ctx.beginPath();
	ctx.arc(cx, cy, r, 0, Math.PI * 2);
	ctx.clip();

	const baseGrad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
	baseGrad.addColorStop(0, `rgb(${r1}, ${g1}, ${b1})`);
	baseGrad.addColorStop(0.55, `rgb(${r2}, ${g2}, ${b2})`);
	baseGrad.addColorStop(1, `rgb(${r3}, ${g3}, ${b3})`);
	ctx.fillStyle = baseGrad;
	ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

	// Gentle internal aurora swirl
	const ox1 = Math.cos(phase) * r * 0.36;
	const oy1 = Math.sin(phase * 0.9) * r * 0.32;
	const swirl1 = ctx.createRadialGradient(cx + ox1, cy + oy1, 0, cx + ox1, cy + oy1, r * 1.05);
	swirl1.addColorStop(0, `rgba(${r3}, ${g3}, ${b3}, 0.85)`);
	swirl1.addColorStop(1, "rgba(255,255,255,0)");
	ctx.fillStyle = swirl1;
	ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

	const ox2 = Math.cos(phase * 1.3 + 2.2) * r * 0.34;
	const oy2 = Math.sin(phase * 1.1 + 1.4) * r * 0.34;
	const swirl2 = ctx.createRadialGradient(cx + ox2, cy + oy2, 0, cx + ox2, cy + oy2, r * 0.9);
	swirl2.addColorStop(0, "rgba(255, 255, 255, 0.55)");
	swirl2.addColorStop(1, "rgba(255, 255, 255, 0)");
	ctx.fillStyle = swirl2;
	ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

	// Specular top-left glass highlight
	const spec = ctx.createRadialGradient(cx - r * 0.34, cy - r * 0.38, 0, cx - r * 0.25, cy - r * 0.28, r * 0.72);
	spec.addColorStop(0, "rgba(255, 255, 255, 0.72)");
	spec.addColorStop(0.5, "rgba(255, 255, 255, 0.14)");
	spec.addColorStop(1, "rgba(255, 255, 255, 0)");
	ctx.fillStyle = spec;
	ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
	ctx.restore();

	// Crisp hairline rim
	ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.2)" : "rgba(255, 255, 255, 0.55)";
	ctx.lineWidth = 0.8;
	ctx.beginPath();
	ctx.arc(cx, cy, r - 0.4, 0, Math.PI * 2);
	ctx.stroke();
}

/**
 * Lightweight OPC-inspired fluid aurora status orb for the TitleBar capsule.
 * Renders a static high-craft frame under prefers-reduced-motion and pauses when hidden.
 */
export const StatusOrb = memo(function StatusOrb({ tone, size = 18 }: { tone: StatusOrbTone; size?: number }) {
	const stage = size * 2;
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return undefined;
		const ctx = canvas.getContext("2d");
		if (!ctx) return undefined;

		const mq =
			typeof window !== "undefined" && typeof window.matchMedia === "function"
				? window.matchMedia("(prefers-reduced-motion: reduce)")
				: null;

		const paint = (phase: number) => {
			const dpr = Math.min(window.devicePixelRatio || 1, 3);
			const backing = Math.round(stage * dpr);
			if (canvas.width !== backing || canvas.height !== backing) {
				canvas.width = backing;
				canvas.height = backing;
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			const isDark = document.documentElement.dataset.theme === "dark";
			drawOrb(ctx, stage, PALETTES[tone], phase, isDark);
		};

		let rafId: number | null = null;
		let phase = 0.85;
		let lastTs: number | null = null;

		const stop = () => {
			if (rafId !== null) {
				window.cancelAnimationFrame(rafId);
				rafId = null;
			}
			lastTs = null;
		};

		const tick = (ts: number) => {
			if (document.hidden || mq?.matches || tone === "offline") {
				paint(phase);
				stop();
				return;
			}
			const dt = lastTs === null ? 0.016 : Math.min((ts - lastTs) / 1000, 0.06);
			lastTs = ts;
			phase += dt * PALETTES[tone].speed;
			paint(phase);
			rafId = window.requestAnimationFrame(tick);
		};

		const start = () => {
			if (document.hidden || mq?.matches || tone === "offline") {
				paint(phase);
				return;
			}
			if (rafId === null) {
				lastTs = null;
				rafId = window.requestAnimationFrame(tick);
			}
		};

		const onVis = () => {
			if (document.hidden) stop();
			else start();
		};
		const onMotion = () => {
			if (mq?.matches) {
				stop();
				paint(phase);
			} else {
				start();
			}
		};
		const obs =
			typeof MutationObserver === "function"
				? new MutationObserver(() => {
						if (mq?.matches || tone === "offline") paint(phase);
					})
				: null;
		obs?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
		document.addEventListener("visibilitychange", onVis);
		mq?.addEventListener("change", onMotion);

		start();
		return () => {
			stop();
			obs?.disconnect();
			document.removeEventListener("visibilitychange", onVis);
			mq?.removeEventListener("change", onMotion);
		};
	}, [stage, tone]);

	return (
		<span
			className={`mb-status-orb is-${tone}`}
			style={{ width: `${size}px`, height: `${size}px` }}
			aria-hidden="true"
		>
			<canvas
				ref={canvasRef}
				className="mb-status-orb-canvas"
				style={{ width: `${stage}px`, height: `${stage}px` }}
			/>
		</span>
	);
});
