import { type ReactNode, useEffect, useRef, useState } from "react";

interface WorkbenchShellProps {
	topBar: ReactNode;
	sidebar: ReactNode;
	sidebarCollapsed: boolean;
	onSetSidebarCollapsed: (collapsed: boolean) => void;
	onSidebarOverlayChange?: (open: boolean) => void;
	sidePanel?: ReactNode;
	children: ReactNode;
}

const NARROW_BREAKPOINT = 760;

export function WorkbenchShell({
	topBar,
	sidebar,
	sidebarCollapsed,
	onSetSidebarCollapsed,
	onSidebarOverlayChange,
	sidePanel,
	children,
}: WorkbenchShellProps) {
	const [isNarrow, setIsNarrow] = useState(() =>
		typeof window !== "undefined" ? window.innerWidth < NARROW_BREAKPOINT : false,
	);
	const [peekOpen, setPeekOpen] = useState(false);
	const setCollapsedRef = useRef(onSetSidebarCollapsed);
	setCollapsedRef.current = onSetSidebarCollapsed;
	const collapsedRef = useRef(sidebarCollapsed);
	collapsedRef.current = sidebarCollapsed;
	const autoCollapsedRef = useRef(false);

	useEffect(() => {
		let prevNarrow = window.innerWidth < NARROW_BREAKPOINT;
		if (prevNarrow && !collapsedRef.current) {
			autoCollapsedRef.current = true;
			setCollapsedRef.current(true);
		}
		const onResize = () => {
			const nextNarrow = window.innerWidth < NARROW_BREAKPOINT;
			setIsNarrow(nextNarrow);
			if (nextNarrow && !prevNarrow && !collapsedRef.current) {
				autoCollapsedRef.current = true;
				setCollapsedRef.current(true);
			} else if (!nextNarrow && prevNarrow && autoCollapsedRef.current) {
				autoCollapsedRef.current = false;
				setCollapsedRef.current(false);
			}
			prevNarrow = nextNarrow;
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	useEffect(() => {
		if (!sidebarCollapsed) setPeekOpen(false);
	}, [sidebarCollapsed]);

	const showOverlaySidebar = isNarrow && !sidebarCollapsed;
	const showInlineSidebar = !isNarrow && !sidebarCollapsed;
	const sidebarOverlayActive = showOverlaySidebar || (!isNarrow && sidebarCollapsed && peekOpen);

	useEffect(() => {
		onSidebarOverlayChange?.(sidebarOverlayActive);
		return () => {
			onSidebarOverlayChange?.(false);
		};
	}, [sidebarOverlayActive, onSidebarOverlayChange]);

	return (
		<div className="flex h-full w-full flex-col overflow-hidden bg-background" data-testid="workbench-shell">
			{topBar}
			<div className="relative flex min-h-0 flex-1 gap-[var(--desk-gap)] overflow-hidden px-[var(--desk-gap)] pb-[var(--desk-gap)]">
				{!isNarrow && sidebarCollapsed && (
					<>
						<div
							className="absolute top-0 bottom-0 left-0 z-25 w-2.5"
							aria-hidden="true"
							onMouseEnter={() => setPeekOpen(true)}
						/>
						{peekOpen && (
							<aside
								className="absolute top-0 bottom-[var(--desk-gap)] left-[var(--desk-gap)] z-35 overflow-hidden rounded-[var(--sheet-radius)] border-[length:var(--border-width)] border-border-strong bg-background shadow-[var(--shadow-popover)]"
								data-testid="sidebar-peek"
								aria-label="侧边栏预览"
								onMouseLeave={() => setPeekOpen(false)}
							>
								{sidebar}
							</aside>
						)}
					</>
				)}

				{showOverlaySidebar && (
					<>
						<button
							type="button"
							className="fixed inset-0 top-[var(--topbar-h)] z-30 bg-[var(--overlay-scrim)]"
							aria-label="关闭侧边栏"
							onClick={() => onSetSidebarCollapsed(true)}
						/>
						<aside
							className="fixed top-[var(--topbar-h)] bottom-[var(--desk-gap)] left-[var(--desk-gap)] z-35 flex overflow-hidden rounded-[var(--sheet-radius)] border-[length:var(--border-width)] border-border-strong bg-background shadow-[var(--shadow-popover)]"
							aria-label="侧边栏"
						>
							{sidebar}
						</aside>
					</>
				)}

				{showInlineSidebar && (
					<aside className="relative z-20 flex h-full shrink-0" aria-label="侧边栏">
						{sidebar}
					</aside>
				)}

				<main className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--sheet-radius)] border-[length:var(--border-width)] border-border bg-card shadow-[var(--shadow-sheet)]">
					{children}
				</main>

				{sidePanel}
			</div>
		</div>
	);
}
