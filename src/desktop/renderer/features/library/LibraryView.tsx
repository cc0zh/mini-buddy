import { Copy, Eye, FolderOpen, MoreVertical, Quote, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LibraryArtifactView } from "../../../shared/contracts.ts";
import { formatFileSize, formatRelativeTime, shouldShowOwnerTitle } from "../../lib/format.ts";
import { FileTypeIcon } from "../../ui/FileTypeIcon.tsx";

interface LibraryViewProps {
	configured: boolean;
	onPreview: (art: LibraryArtifactView) => void;
	onReveal: (art: LibraryArtifactView) => void;
	onContinueEdit: (art: LibraryArtifactView) => void;
	onOpenSettings: () => void;
}

type LibraryTab = "all" | "created" | "patched";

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
		<div className="mb-row-menu-wrap" ref={ref}>
			<button
				type="button"
				className="mb-icon-btn"
				aria-label={`更多操作：${item.label}`}
				aria-expanded={open}
				onClick={(e) => {
					e.stopPropagation();
					setOpen((v) => !v);
				}}
			>
				<MoreVertical size={16} />
			</button>
			{open && (
				<div
					className="mb-menu-pop"
					role="menu"
					onClick={(e) => e.stopPropagation()}
					onKeyDown={(e) => e.stopPropagation()}
				>
					<button
						type="button"
						role="menuitem"
						className="mb-menu-item"
						onClick={() => {
							setOpen(false);
							onPreview();
						}}
					>
						<Eye size={14} />
						<span>预览内容</span>
					</button>
					<button
						type="button"
						role="menuitem"
						className="mb-menu-item"
						disabled={!item.exists}
						onClick={() => {
							setOpen(false);
							onReveal();
						}}
					>
						<FolderOpen size={14} />
						<span>在文件夹中显示</span>
					</button>
					<button
						type="button"
						role="menuitem"
						className="mb-menu-item"
						onClick={() => {
							setOpen(false);
							onContinueEdit();
						}}
					>
						<Quote size={14} />
						<span>带着目标续改</span>
					</button>
					<div className="mb-menu-divider" />
					<button
						type="button"
						role="menuitem"
						className="mb-menu-item"
						onClick={() => {
							setOpen(false);
							void navigator.clipboard?.writeText(item.fullPath ?? item.path);
						}}
					>
						<Copy size={14} />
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
	const [query, setQuery] = useState("");
	const [searchOpen, setSearchOpen] = useState(false);
	const [loading, setLoading] = useState(true);
	const searchRef = useRef<HTMLInputElement>(null);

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
		return items.filter((item) => {
			if (tab !== "all" && item.kind !== tab) return false;
			if (!q) return true;
			const hay =
				`${item.label} ${item.path} ${item.rootLabel ?? ""} ${item.ownerTitle} ${item.workerTitle}`.toLowerCase();
			return hay.includes(q);
		});
	}, [items, tab, query]);
	const showCategoryTabs = items.length > 1 && counts.created > 0 && counts.patched > 0;
	const showSearchBtn = items.length > 1 || Boolean(query);

	return (
		<div className="mb-page-scroll" data-testid="library-view">
			<div className="mb-page-container is-library">
				<div className="mb-page-header">
					<div>
						<h1 className="mb-page-title">成果库</h1>
						{items.length > 1 && <p className="mb-page-subtitle">{items.length} 份已落盘文件</p>}
					</div>
					<div className="mb-page-actions">
						{showSearchBtn && (
							<button
								type="button"
								className={`mb-circle-btn${searchOpen ? " is-active" : ""}`}
								aria-label="搜索产出文件"
								title="搜索产出文件"
								onClick={() => {
									setSearchOpen((v) => {
										if (v) setQuery("");
										return !v;
									});
								}}
							>
								<Search size={15} />
							</button>
						)}
						<button
							type="button"
							className="mb-circle-btn"
							aria-label="刷新成果库"
							title="刷新"
							onClick={() => void load()}
						>
							<RefreshCw size={15} />
						</button>
					</div>
				</div>

				{searchOpen && (
					<div className="mb-inline-search">
						<Search size={14} className="mb-tone-muted" />
						<input
							ref={searchRef}
							type="text"
							placeholder="按文件名、目录或来源任务筛选…"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
						{query && (
							<button type="button" className="mb-icon-btn" aria-label="清空筛选" onClick={() => setQuery("")}>
								<X size={13} />
							</button>
						)}
					</div>
				)}

				{showCategoryTabs && (
					<div className="mb-pill-tabs" role="tablist" aria-label="产出分类">
						<button
							type="button"
							role="tab"
							aria-selected={tab === "all"}
							className={`mb-pill-tab${tab === "all" ? " is-active" : ""}`}
							onClick={() => setTab("all")}
						>
							全部 <span className="mb-tab-count">{counts.all}</span>
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={tab === "created"}
							className={`mb-pill-tab${tab === "created" ? " is-active" : ""}`}
							onClick={() => setTab("created")}
						>
							新建 <span className="mb-tab-count">{counts.created}</span>
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={tab === "patched"}
							className={`mb-pill-tab${tab === "patched" ? " is-active" : ""}`}
							onClick={() => setTab("patched")}
						>
							已修订 <span className="mb-tab-count">{counts.patched}</span>
						</button>
					</div>
				)}

				{!configured ? (
					<div className="mb-empty-card">
						<p>尚未完成模型与目录连接，连接后即可查看跨对话的真实产出文件。</p>
						<button type="button" className="mb-btn is-primary" onClick={onOpenSettings}>
							前往设置
						</button>
					</div>
				) : loading ? (
					<div className="mb-empty-inline">正在加载成果库…</div>
				) : visible.length === 0 ? (
					<div className="mb-empty-card">
						<p>
							{items.length === 0
								? "还没有已确认落盘的文件。在对话中让 Mini Buddy 整理文档并允许写入后，会出现在这里。"
								: "没有匹配当前筛选条件的产出文件。"}
						</p>
						{items.length > 0 && (query || tab !== "all") && (
							<button
								type="button"
								className="mb-btn is-sm"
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
					<ul className="mb-library-list">
						{visible.map((item) => (
							<li key={item.id} className="mb-library-row">
								<button type="button" className="mb-library-row-btn" onClick={() => onPreview(item)}>
									<FileTypeIcon filename={item.label} size={19} />
									<div className="mb-library-meta">
										<div className="mb-library-name-row">
											<span className="mb-library-name">{item.label}</span>
											{(item.displayRoot || item.rootLabel) && (
												<span className="mb-root-tag">{item.displayRoot ?? item.rootLabel}</span>
											)}
											{!item.exists && <span className="mb-badge is-neutral">已移走或未授权</span>}
										</div>
										<div className="mb-library-sub" title={item.fullPath ?? item.path}>
											{item.workerTitle}
											{shouldShowOwnerTitle(item.workerTitle, item.ownerTitle)
												? `（${item.ownerTitle}）`
												: ""}
											{item.kind === "created" ? " · 新建" : " · 修订"}
											{item.bytes !== undefined ? ` · ${formatFileSize(item.bytes)}` : ""}
											{item.updatedAt ? ` · ${formatRelativeTime(item.updatedAt)}` : ""}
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
						))}
					</ul>
				)}
			</div>
		</div>
	);
}
