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
		<div className="k-row-menu-wrap" ref={ref}>
			<button
				type="button"
				className="k-icon-btn"
				aria-label={`更多操作：${item.label}`}
				aria-expanded={open}
				onClick={(e) => {
					e.stopPropagation();
					setOpen((v) => !v);
				}}
			>
				<AppIcon icon={MoreVerticalIcon} size={15} />
			</button>
			{open && (
				<div
					className="k-menu-pop"
					role="menu"
					onClick={(e) => e.stopPropagation()}
					onKeyDown={(e) => e.stopPropagation()}
				>
					<button
						type="button"
						role="menuitem"
						className="k-menu-item"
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
						className="k-menu-item"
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
						className="k-menu-item"
						onClick={() => {
							setOpen(false);
							onContinueEdit();
						}}
					>
						<AppIcon icon={PencilEdit02Icon} size={14} />
						<span>带着目标续改</span>
					</button>
					<div className="k-menu-divider" />
					<button
						type="button"
						role="menuitem"
						className="k-menu-item"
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
		<div className="k-page-scroll" data-testid="library-view">
			<div className="k-page-container">
				<div className="k-page-toolbar">
					<div className="k-toolbar-left">
						{showCategoryTabs ? (
							<div className="k-segmented" role="tablist" aria-label="产出分类">
								<button
									type="button"
									role="tab"
									aria-selected={tab === "all"}
									className={`k-seg-btn${tab === "all" ? " is-active" : ""}`}
									onClick={() => setTab("all")}
								>
									全部 <span className="k-seg-count">{counts.all}</span>
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "created"}
									className={`k-seg-btn${tab === "created" ? " is-active" : ""}`}
									onClick={() => setTab("created")}
								>
									新建 <span className="k-seg-count">{counts.created}</span>
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "patched"}
									className={`k-seg-btn${tab === "patched" ? " is-active" : ""}`}
									onClick={() => setTab("patched")}
								>
									已修订 <span className="k-seg-count">{counts.patched}</span>
								</button>
							</div>
						) : items.length > 1 ? (
							<span className="k-toolbar-count k-tabular">{items.length} 份文件</span>
						) : null}
					</div>
					<div className="k-page-actions">
						{showSearchBtn && (
							<button
								type="button"
								className={`k-icon-btn${searchOpen ? " is-active" : ""}`}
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
							</button>
						)}
						<div className="k-row-menu-wrap" ref={optionsRef}>
							<button
								type="button"
								className={`k-icon-btn${optionsOpen ? " is-active" : ""}`}
								aria-label="更多选项"
								aria-expanded={optionsOpen}
								title="更多选项"
								onClick={() => setOptionsOpen((v) => !v)}
							>
								<AppIcon icon={MoreHorizontalIcon} size={14.5} />
							</button>
							{optionsOpen && (
								<div className="k-menu-pop" role="menu" aria-label="成果库选项">
									<button
										type="button"
										role="menuitem"
										className="k-menu-item is-split"
										onClick={() => {
											setSortMode("recent");
											setOptionsOpen(false);
										}}
									>
										<span className="k-menu-item-left">
											<AppIcon icon={Sorting01Icon} size={14} />
											<span>按最近更新</span>
										</span>
										{sortMode === "recent" && <AppIcon icon={Tick01Icon} size={13.5} />}
									</button>
									<button
										type="button"
										role="menuitem"
										className="k-menu-item is-split"
										onClick={() => {
											setSortMode("name");
											setOptionsOpen(false);
										}}
									>
										<span className="k-menu-item-left">
											<AppIcon icon={Sorting01Icon} size={14} />
											<span>按文件名排序</span>
										</span>
										{sortMode === "name" && <AppIcon icon={Tick01Icon} size={13.5} />}
									</button>
									<div className="k-menu-divider" />
									<button
										type="button"
										role="menuitem"
										className="k-menu-item"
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
					<div className="k-inline-search">
						<AppIcon icon={Search01Icon} size={14} className="k-tone-muted" />
						<input
							ref={searchRef}
							type="text"
							placeholder="按文件名、目录或来源任务筛选…"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
						{query && (
							<button type="button" className="k-icon-btn" aria-label="清空筛选" onClick={() => setQuery("")}>
								<AppIcon icon={Cancel01Icon} size={13} />
							</button>
						)}
					</div>
				)}

				{!configured ? (
					<div className="k-empty-surface">
						<span className="k-empty-icon" aria-hidden="true">
							<AppIcon icon={Folder01Icon} size={18} />
						</span>
						<h2 className="k-empty-title">连接模型后查看产出文件</h2>
						<p className="k-empty-desc">完成模型与目录连接后，跨对话确认落盘的文件会汇总在这里。</p>
						<button type="button" className="k-btn is-primary" onClick={onOpenSettings}>
							前往设置
						</button>
					</div>
				) : loading ? (
					<div className="k-empty-inline">正在加载成果库…</div>
				) : visible.length === 0 ? (
					<div className="k-empty-surface">
						<span className="k-empty-icon" aria-hidden="true">
							<AppIcon icon={Folder01Icon} size={18} />
						</span>
						<h2 className="k-empty-title">{items.length === 0 ? "还没有已落盘的文件" : "没有匹配的文件"}</h2>
						<p className="k-empty-desc">
							{items.length === 0
								? "在对话中让 Mini Buddy 整理文档并确认写入后，会自动收录到这里。"
								: "换一个关键词或清空筛选条件试试。"}
						</p>
						{items.length > 0 && (query || tab !== "all") && (
							<button
								type="button"
								className="k-btn is-sm"
								onClick={() => {
									setQuery("");
									setTab("all");
								}}
							>
								清空筛选
							</button>
						)}
					</div>
				) : (
					<ul className="k-library-list">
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
								<li key={item.id} className="k-library-row">
									<button type="button" className="k-library-row-btn" onClick={() => onPreview(item)}>
										<span className="k-library-icon" aria-hidden="true">
											<AppIcon icon={fileIconForName(item.label)} size={16} />
										</span>
										<div className="k-library-meta">
											<div className="k-library-name-row">
												<span className="k-library-name">{item.label}</span>
												{!item.exists && <span className="k-badge is-neutral">已移走或未授权</span>}
											</div>
											<div className="k-library-sub" title={item.fullPath ?? item.path}>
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
