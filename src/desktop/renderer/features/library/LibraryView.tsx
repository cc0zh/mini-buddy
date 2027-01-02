import {
	Cancel01Icon,
	Copy01Icon,
	Folder01Icon,
	MoreHorizontalIcon,
	MoreVerticalIcon,
	PencilEdit02Icon,
	RefreshIcon,
	Search01Icon,
	Sorting01Icon,
	Tick01Icon,
	ViewIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type { LibraryArtifactView } from "../../../shared/contracts.ts";
import { formatFileSize, formatRelativeTime, shouldShowOwnerTitle } from "../../lib/format.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";

interface LibraryViewProps {
	configured: boolean;
	onPreview: (art: LibraryArtifactView) => void;
	onReveal: (art: LibraryArtifactView) => void;
	onContinueEdit: (art: LibraryArtifactView) => void;
	onOpenSettings: () => void;
}

type LibraryTab = "all" | "created" | "patched";
type SortMode = "recent" | "name";

function RowMenu({
	item,
	onPreview,
	onReveal,
	onContinueEdit,
}: {
	item: LibraryArtifactView;
	onPreview: () => void;
	onReveal: () => void;
	onContinueEdit: () => void;
}) {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return;
		const onDown = (e: PointerEvent) => {
			if (!ref.current?.contains(e.target as Node)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	return (
		<div className="relative" ref={ref}>
			<Button
				variant="ghost"
				size="icon-sm"
				className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
				aria-label={`更多操作：${item.label}`}
				aria-expanded={open}
				onClick={(e) => {
					e.stopPropagation();
					setOpen((v) => !v);
				}}
			>
				<AppIcon icon={MoreVerticalIcon} size={15} />
			</Button>
			{open && (
				<div
					className="absolute top-[calc(100%+4px)] right-0 z-40 flex min-w-[164px] flex-col gap-px rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border-strong bg-card p-1 shadow-[var(--shadow-popover)]"
					role="menu"
					onClick={(e) => e.stopPropagation()}
					onKeyDown={(e) => e.stopPropagation()}
				>
					<button
						type="button"
						role="menuitem"
						className="flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
						onClick={() => {
							setOpen(false);
							onPreview();
						}}
					>
						<AppIcon icon={ViewIcon} size={14} />
						<span>预览内容</span>
					</button>
					<button
						type="button"
						role="menuitem"
						className="flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
						disabled={!item.exists}
						onClick={() => {
							setOpen(false);
							onReveal();
						}}
					>
						<AppIcon icon={Folder01Icon} size={14} />
						<span>在文件夹中显示</span>
					</button>
					<button
						type="button"
						role="menuitem"
						className="flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
						onClick={() => {
							setOpen(false);
							onContinueEdit();
						}}
					>
						<AppIcon icon={PencilEdit02Icon} size={14} />
						<span>带着目标续改</span>
					</button>
					<div className="my-1 h-[var(--border-width)] bg-border" />
					<button
						type="button"
						role="menuitem"
						className="flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
						onClick={() => {
							setOpen(false);
							void navigator.clipboard?.writeText(item.fullPath ?? item.path);
						}}
					>
						<AppIcon icon={Copy01Icon} size={14} />
						<span>复制文件路径</span>
					</button>
				</div>
			)}
		</div>
	);
}

export function LibraryView({ configured, onPreview, onReveal, onContinueEdit, onOpenSettings }: LibraryViewProps) {
	const [items, setItems] = useState<LibraryArtifactView[]>([]);
	const [tab, setTab] = useState<LibraryTab>("all");
	const [sortMode, setSortMode] = useState<SortMode>("recent");
	const [query, setQuery] = useState("");
	const [searchOpen, setSearchOpen] = useState(false);
	const [optionsOpen, setOptionsOpen] = useState(false);
	const [loading, setLoading] = useState(true);
	const searchRef = useRef<HTMLInputElement>(null);
	const optionsRef = useRef<HTMLDivElement>(null);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await window.miniBuddy.listLibraryArtifacts();
			setItems(res);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		if (searchOpen) searchRef.current?.focus();
	}, [searchOpen]);

	useEffect(() => {
		if (!optionsOpen) return;
		const onDown = (e: PointerEvent) => {
			if (!optionsRef.current?.contains(e.target as Node)) setOptionsOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOptionsOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [optionsOpen]);

	const counts = useMemo(
		() => ({
			all: items.length,
			created: items.filter((i) => i.kind === "created").length,
			patched: items.filter((i) => i.kind === "patched").length,
		}),
		[items],
	);

	const visible = useMemo(() => {
		const q = query.trim().toLowerCase();
		const filtered = items.filter((item) => {
			if (tab !== "all" && item.kind !== tab) return false;
			if (!q) return true;
			const hay =
				`${item.label} ${item.path} ${item.rootLabel ?? ""} ${item.ownerTitle} ${item.workerTitle}`.toLowerCase();
			return hay.includes(q);
		});
		if (sortMode === "name") {
			return [...filtered].sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
		}
		return filtered;
	}, [items, tab, query, sortMode]);

	const showCategoryTabs = items.length > 1 && counts.created > 0 && counts.patched > 0;
	const showSearchBtn = items.length > 1 || Boolean(query);

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3.5 pb-6" data-testid="library-view">
			<div className="k-page-container mx-auto flex w-full max-w-[var(--page-max-w)] flex-col gap-3">
				<div className="flex min-h-7 flex-wrap items-center justify-between gap-2.5">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
						{showCategoryTabs ? (
							<div
								className="inline-flex items-center gap-0.5 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary p-0.5"
								role="tablist"
								aria-label="产出分类"
							>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "all"}
									className={cn(
										"inline-flex h-6 items-center gap-[5px] rounded-[6px] px-[9px] text-[calc(var(--ui-px)-1px)] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
										tab === "all" &&
											"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
									)}
									onClick={() => setTab("all")}
								>
									全部{" "}
									<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
										{counts.all}
									</span>
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "created"}
									className={cn(
										"inline-flex h-6 items-center gap-[5px] rounded-[6px] px-[9px] text-[calc(var(--ui-px)-1px)] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
										tab === "created" &&
											"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
									)}
									onClick={() => setTab("created")}
								>
									新建{" "}
									<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
										{counts.created}
									</span>
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "patched"}
									className={cn(
										"inline-flex h-6 items-center gap-[5px] rounded-[6px] px-[9px] text-[calc(var(--ui-px)-1px)] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
										tab === "patched" &&
											"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
									)}
									onClick={() => setTab("patched")}
								>
									已修订{" "}
									<span className="text-[calc(var(--ui-px)-2px)] tabular-nums text-muted-foreground">
										{counts.patched}
									</span>
								</button>
							</div>
						) : items.length > 1 ? (
							<span className="text-[calc(var(--ui-px)-1px)] tabular-nums text-muted-foreground">
								{items.length} 份文件
							</span>
						) : null}
					</div>
					<div className="flex items-center gap-2">
						{showSearchBtn && (
							<Button
								variant="ghost"
								size="icon-sm"
								className={cn(
									"text-[var(--text-secondary)] hover:text-[var(--text-strong)]",
									searchOpen && "bg-[var(--bg-active)] text-[var(--text-strong)]",
								)}
								aria-label="搜索产出文件"
								title="搜索产出文件"
								onClick={() => {
									setSearchOpen((v) => {
										if (v) setQuery("");
										return !v;
									});
								}}
							>
								<AppIcon icon={Search01Icon} size={14.5} />
							</Button>
						)}
						<div className="relative" ref={optionsRef}>
							<Button
								variant="ghost"
								size="icon-sm"
								className={cn(
									"text-[var(--text-secondary)] hover:text-[var(--text-strong)]",
									optionsOpen && "bg-[var(--bg-active)] text-[var(--text-strong)]",
								)}
								aria-label="更多选项"
								aria-expanded={optionsOpen}
								title="更多选项"
								onClick={() => setOptionsOpen((v) => !v)}
							>
								<AppIcon icon={MoreHorizontalIcon} size={14.5} />
							</Button>
							{optionsOpen && (
								<div
									className="absolute top-[calc(100%+4px)] right-0 z-40 flex min-w-[164px] flex-col gap-px rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border-strong bg-card p-1 shadow-[var(--shadow-popover)]"
									role="menu"
									aria-label="成果库选项"
								>
									<button
										type="button"
										role="menuitem"
										className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
										onClick={() => {
											setSortMode("recent");
											setOptionsOpen(false);
										}}
									>
										<span className="inline-flex items-center gap-2">
											<AppIcon icon={Sorting01Icon} size={14} />
											<span>按最近更新</span>
										</span>
										{sortMode === "recent" && <AppIcon icon={Tick01Icon} size={13.5} />}
									</button>
									<button
										type="button"
										role="menuitem"
										className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
										onClick={() => {
											setSortMode("name");
											setOptionsOpen(false);
										}}
									>
										<span className="inline-flex items-center gap-2">
											<AppIcon icon={Sorting01Icon} size={14} />
											<span>按文件名排序</span>
										</span>
										{sortMode === "name" && <AppIcon icon={Tick01Icon} size={13.5} />}
									</button>
									<div className="my-1 h-[var(--border-width)] bg-border" />
									<button
										type="button"
										role="menuitem"
										className="flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[calc(var(--ui-px)-0.5px)] text-foreground transition-colors hover:enabled:bg-accent"
										onClick={() => {
											setOptionsOpen(false);
											void load();
										}}
									>
										<AppIcon icon={RefreshIcon} size={14} />
										<span>刷新列表</span>
									</button>
								</div>
							)}
						</div>
					</div>
				</div>

				{searchOpen && (
					<div className="flex h-[30px] items-center gap-[7px] rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border-strong bg-card px-[9px]">
						<AppIcon icon={Search01Icon} size={14} className="shrink-0 text-muted-foreground" />
						<input
							ref={searchRef}
							type="text"
							className="min-w-0 flex-1 border-none bg-transparent outline-none placeholder:text-muted-foreground"
							placeholder="按文件名、目录或来源任务筛选…"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
						{query && (
							<Button
								variant="ghost"
								size="icon-sm"
								className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
								aria-label="清空筛选"
								onClick={() => setQuery("")}
							>
								<AppIcon icon={Cancel01Icon} size={13} />
							</Button>
						)}
					</div>
				)}

				{!configured ? (
					<div className="flex flex-col items-center gap-2.5 rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border bg-secondary px-6 py-9 text-center">
						<span
							className="inline-flex size-9 items-center justify-center rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card text-[var(--text-secondary)]"
							aria-hidden="true"
						>
							<AppIcon icon={Folder01Icon} size={18} />
						</span>
						<h2 className="m-0 text-[calc(var(--ui-px)+2px)] font-semibold text-[var(--text-strong)]">
							连接模型后查看产出文件
						</h2>
						<p className="m-0 max-w-[440px] text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">
							完成模型与目录连接后，跨对话确认落盘的文件会汇总在这里。
						</p>
						<Button variant="default" onClick={onOpenSettings}>
							前往设置
						</Button>
					</div>
				) : loading ? (
					<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
						正在加载成果库…
					</div>
				) : visible.length === 0 ? (
					<div className="flex flex-col items-center gap-2.5 rounded-[var(--radius-lg)] border-[length:var(--border-width)] border-border bg-secondary px-6 py-9 text-center">
						<span
							className="inline-flex size-9 items-center justify-center rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card text-[var(--text-secondary)]"
							aria-hidden="true"
						>
							<AppIcon icon={Folder01Icon} size={18} />
						</span>
						<h2 className="m-0 text-[calc(var(--ui-px)+2px)] font-semibold text-[var(--text-strong)]">
							{items.length === 0 ? "还没有已落盘的文件" : "没有匹配的文件"}
						</h2>
						<p className="m-0 max-w-[440px] text-[calc(var(--ui-px)-0.5px)] text-[var(--text-secondary)]">
							{items.length === 0
								? "在对话中让 Mini Buddy 整理文档并确认写入后，会自动收录到这里。"
								: "换一个关键词或清空筛选条件试试。"}
						</p>
						{items.length > 0 && (query || tab !== "all") && (
							<Button
								variant="outline"
								size="sm"
								onClick={() => {
									setQuery("");
									setTab("all");
								}}
							>
								清空筛选
							</Button>
						)}
					</div>
				) : (
					<ul className="m-0 list-none overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card p-0">
						{visible.map((item) => {
							const rootTag = item.displayRoot || item.rootLabel || "";
							const originLabel = `${item.workerTitle}${
								shouldShowOwnerTitle(item.workerTitle, item.ownerTitle) ? `（${item.ownerTitle}）` : ""
							}`;
							const subParts = [
								rootTag,
								originLabel,
								item.kind === "created" ? "新建" : "修订",
								item.bytes !== undefined ? formatFileSize(item.bytes) : "",
								item.updatedAt ? formatRelativeTime(item.updatedAt) : "",
							].filter(Boolean);
							return (
								<li
									key={item.id}
									className="k-library-row flex items-center gap-2 border-b-[length:var(--border-width)] border-border px-2.5 py-1.5 transition-colors last:border-b-0 hover:bg-secondary"
								>
									<button
										type="button"
										className="k-library-row-btn flex min-w-0 flex-1 items-center gap-[9px] text-left"
										onClick={() => onPreview(item)}
									>
										<span
											className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary text-[var(--text-secondary)]"
											aria-hidden="true"
										>
											<AppIcon icon={fileIconForName(item.label)} size={16} />
										</span>
										<div className="flex min-w-0 flex-1 flex-col gap-0.5">
											<div className="flex items-center gap-1.5">
												<span className="truncate font-medium text-[var(--text-strong)]">{item.label}</span>
												{!item.exists && <Badge variant="secondary">已移走或未授权</Badge>}
											</div>
											<div
												className="truncate text-[11.5px] tabular-nums text-muted-foreground"
												title={item.fullPath ?? item.path}
											>
												{subParts.join(" · ")}
											</div>
										</div>
									</button>
									<RowMenu
										item={item}
										onPreview={() => onPreview(item)}
										onReveal={() => onReveal(item)}
										onContinueEdit={() => onContinueEdit(item)}
									/>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
