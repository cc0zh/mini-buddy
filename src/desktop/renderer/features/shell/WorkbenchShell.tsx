import { type ReactNode, useEffect, useRef, useState } from "react";

interface WorkbenchShellProps {
	topBar: ReactNode;
	sidebar: ReactNode;
	sidebarCollapsed: boolean;
	onSetSidebarCollapsed: (collapsed: boolean) => void;
	sidePanel?: ReactNode;
	children: ReactNode;
}

const NARROW_BREAKPOINT = 760;

export function WorkbenchShell({
	topBar,
	sidebar,
	sidebarCollapsed,
	onSetSidebarCollapsed,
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

	return (
		<div className="mb-workbench" data-testid="workbench-shell">
			{topBar}
			<div className="mb-desk-body">
				{!isNarrow && sidebarCollapsed && (
					<>
						<div className="mb-sidebar-hover-zone" aria-hidden="true" onMouseEnter={() => setPeekOpen(true)} />
						{peekOpen && (
							<aside
								className="mb-sidebar-peek"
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
							className="mb-drawer-scrim"
							aria-label="关闭侧边栏"
							onClick={() => onSetSidebarCollapsed(true)}
						/>
						<aside className="mb-sidebar-wrap is-overlay" aria-label="侧边栏">
							{sidebar}
						</aside>
					</>
				)}

				{showInlineSidebar && (
					<aside className="mb-sidebar-wrap" aria-label="侧边栏">
						{sidebar}
					</aside>
				)}

				<main className="mb-main-sheet">{children}</main>

				{sidePanel}
			</div>
		</div>
	);
}
