import { BookOpen, Folder, FolderPlus, RefreshCw, ShieldCheck, Trash2, Wrench, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
	AuthMode,
	CapabilitiesView,
	DesktopConfig,
	DesktopConfigView,
	McpServerView,
	ThemeMode,
} from "../../shared/contracts.ts";
import { WebSettingsSection } from "./WebSettingsSection.tsx";

export type SettingsTab = "model" | "folders" | "capabilities";

interface SettingsModalProps {
	config: DesktopConfigView;
	initialTab?: SettingsTab;
	onClose: () => void;
	onSave: (next: Partial<DesktopConfig>) => Promise<{ ok: boolean; error?: string }>;
}

const MCP_STATUS_LABEL: Record<McpServerView["status"], string> = {
	connected: "已连接",
	disabled: "已停用",
	error: "连接失败",
	connecting: "待连接",
};

const MCP_STATUS_CLASS: Record<McpServerView["status"], string> = {
	connected: "pill green",
	disabled: "pill",
	error: "pill red",
	connecting: "pill amber",
};

const SKILL_DISPLAY_NAME: Record<string, string> = {
	"meeting-brief": "会议简报整理",
	"source-fact-check": "来源核查与修订",
	pdf: "PDF 读取与处理",
	docx: "Word (DOCX) 文档处理",
	xlsx: "Excel (XLSX) 表格处理",
	pptx: "PowerPoint (PPTX) 演示文稿处理",
};

export function SettingsModal({ config, initialTab = "model", onClose, onSave }: SettingsModalProps) {
	const [tab, setTab] = useState<SettingsTab>(initialTab);
	const [baseUrl, setBaseUrl] = useState(config.baseUrl);
	const [modelId, setModelId] = useState(config.modelId);
	const [api, setApi] = useState(config.api);
	const [authMode, setAuthMode] = useState<AuthMode>(config.authMode);
	const [apiKeyEnv, setApiKeyEnv] = useState(config.apiKeyEnv);
	const [readDirs, setReadDirs] = useState<string[]>(config.readDirs);
	const [writeDirs, setWriteDirs] = useState<string[]>(config.writeDirs);
	const [theme, setTheme] = useState<ThemeMode>(config.theme);
	const [supportsVision, setSupportsVision] = useState(config.supportsVision === true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();

	const [caps, setCaps] = useState<CapabilitiesView | null>(null);
	const [capBusyId, setCapBusyId] = useState<string | null>(null);
	const [capError, setCapError] = useState<string | undefined>();

	const loadCaps = useCallback(async () => {
		const res = await window.miniBuddy.getCapabilities();
		setCaps(res);
	}, []);

	useEffect(() => {
		if (tab === "capabilities") {
			void loadCaps();
		}
	}, [tab, loadCaps]);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !saving) onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose, saving]);

	const pickDir = async (kind: "read" | "write") => {
		const res = await window.miniBuddy.pickDirectory(kind);
		if (!res.ok || res.paths.length === 0) return;
		if (kind === "read") {
			setReadDirs((prev) => Array.from(new Set([...prev, ...res.paths])));
		} else {
			setWriteDirs((prev) => Array.from(new Set([...prev, ...res.paths])));
		}
	};

	const submit = async () => {
		setSaving(true);
		setError(undefined);
		try {
			const res = await onSave({
				baseUrl,
				modelId,
				api,
				authMode,
				apiKeyEnv,
				readDirs,
				writeDirs,
				theme,
				supportsVision,
			});
			if (res.ok) {
				onClose();
			} else {
				setError(res.error ?? "保存失败");
			}
		} finally {
			setSaving(false);
		}
	};

	const toggleShell = async () => {
		if (!caps) return;
		setCapBusyId("__shell__");
		setCapError(undefined);
		try {
			const res = await window.miniBuddy.setShellEnabled(!caps.shellEnabled);
			if (!res.ok) setCapError(res.error ?? "切换本机 Shell 失败");
			await loadCaps();
		} finally {
			setCapBusyId(null);
		}
	};

	const toggleRunCode = async () => {
		if (!caps) return;
		setCapBusyId("__run_code__");
		setCapError(undefined);
		try {
			const res = await window.miniBuddy.setCodeExecutionEnabled(!caps.codeExecutionEnabled);
			if (!res.ok) setCapError(res.error ?? "切换代码沙箱失败");
			await loadCaps();
		} finally {
			setCapBusyId(null);
		}
	};

	const toggleMcp = async (srv: McpServerView) => {
		setCapBusyId(srv.id);
		setCapError(undefined);
		try {
			const res = await window.miniBuddy.setMcpServerEnabled(srv.id, !srv.enabled);
			if (!res.ok) setCapError(res.error ?? "切换失败");
			await loadCaps();
		} finally {
			setCapBusyId(null);
		}
	};

	const retryMcp = async (srv: McpServerView) => {
		setCapBusyId(srv.id);
		setCapError(undefined);
		try {
			const res = await window.miniBuddy.restartMcpServer(srv.id);
			if (!res.ok) setCapError(res.error ?? "重连失败");
			await loadCaps();
		} finally {
			setCapBusyId(null);
		}
	};

	const saveWebPatch = async (patch: Partial<DesktopConfig>) => {
		const res = await onSave(patch);
		await loadCaps();
		return res;
	};

	return (
		<div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="设置">
			<div className="modal-card modal-card-wide">
				<div className="modal-header">
					<span>设置</span>
					<button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
						<X size={16} />
					</button>
				</div>

				<div className="settings-tabs" role="tablist" aria-label="设置分组">
					<button
						type="button"
						role="tab"
						aria-selected={tab === "model"}
						className={`panel-tab${tab === "model" ? " active" : ""}`}
						onClick={() => setTab("model")}
					>
						模型与连接
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "folders"}
						className={`panel-tab${tab === "folders" ? " active" : ""}`}
						onClick={() => setTab("folders")}
					>
						工作目录
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "capabilities"}
						className={`panel-tab${tab === "capabilities" ? " active" : ""}`}
						onClick={() => setTab("capabilities")}
					>
						工具与技能
					</button>
				</div>

				<div className="modal-body">
					{error && (
						<div className="error-banner" style={{ margin: 0 }}>
							<span>{error}</span>
						</div>
					)}

					{tab === "model" && (
						<>
							<div className="field">
								<label htmlFor="mb-base-url">模型服务地址（OpenAI 兼容）</label>
								<input
									id="mb-base-url"
									type="text"
									placeholder="http://127.0.0.1:8080/v1"
									value={baseUrl}
									onChange={(e) => setBaseUrl(e.target.value)}
								/>
								<span className="field-hint">
									支持填写本地回环地址（127.0.0.1 / localhost /
									::1）并选择免密钥模式；远程服务请填写环境变量名。
								</span>
							</div>

							<div className="field-row">
								<div className="field">
									<label htmlFor="mb-model">模型名称</label>
									<input
										id="mb-model"
										type="text"
										placeholder="例如 gpt-4o-mini 或本地模型名"
										value={modelId}
										onChange={(e) => setModelId(e.target.value)}
									/>
								</div>
								<div className="field">
									<label htmlFor="mb-api">协议</label>
									<select id="mb-api" value={api} onChange={(e) => setApi(e.target.value as typeof api)}>
										<option value="openai-responses">openai-responses</option>
										<option value="openai-completions">openai-completions</option>
									</select>
								</div>
							</div>

							<div className="field-row">
								<div className="field">
									<label htmlFor="mb-auth-mode">认证方式</label>
									<select
										id="mb-auth-mode"
										value={authMode}
										onChange={(e) => setAuthMode(e.target.value as AuthMode)}
									>
										<option value="keyless">免密钥（仅本机回环）</option>
										<option value="env">读取环境变量名</option>
									</select>
								</div>
								<div className="field">
									<label htmlFor="mb-theme">外观主题</label>
									<select id="mb-theme" value={theme} onChange={(e) => setTheme(e.target.value as ThemeMode)}>
										<option value="system">跟随系统</option>
										<option value="light">浅色</option>
										<option value="dark">深色</option>
									</select>
								</div>
							</div>

							{authMode === "env" && (
								<div className="field">
									<label htmlFor="mb-env">环境变量名（只填名称，切勿粘贴密钥原文）</label>
									<input
										id="mb-env"
										type="text"
										placeholder="OPENAI_API_KEY"
										value={apiKeyEnv}
										onChange={(e) => setApiKeyEnv(e.target.value)}
									/>
									<span className="field-hint">
										只填写如 OPENAI_API_KEY
										的变量名，不要直接粘贴密钥。程序仅在启动时从所在系统或终端环境读取该变量，不会写入配置文件；新增或修改环境变量后需重启应用生效。
									</span>
								</div>
							)}

							<div className="field">
								<label
									htmlFor="mb-supports-vision"
									style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
								>
									<input
										id="mb-supports-vision"
										type="checkbox"
										checked={supportsVision}
										onChange={(e) => setSupportsVision(e.target.checked)}
									/>
									<span>模型支持图片输入（视觉能力）</span>
								</label>
								<span className="field-hint">
									默认关闭。仅当所填模型确认支持视觉图片输入时开启；关闭时 Worker
									读取图片会自动安全降级为元数据，绝不向纯文本模型发送图片或 base64。
								</span>
							</div>
						</>
					)}

					{tab === "folders" && (
						<>
							<div className="field">
								<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
									<span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--text-secondary)" }}>
										只读资料目录
									</span>
									<button
										type="button"
										className="btn"
										style={{ height: 26, fontSize: 12 }}
										onClick={() => void pickDir("read")}
									>
										<FolderPlus size={13} />
										<span>添加目录</span>
									</button>
								</div>
								<div className="dir-list">
									{readDirs.length === 0 ? (
										<span className="field-hint">尚未授权只读目录</span>
									) : (
										readDirs.map((d) => (
											<div key={d} className="dir-item">
												<div className="dir-item-main">
													<Folder size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
													<span title={d}>{d}</span>
												</div>
												<button
													type="button"
													className="icon-btn"
													style={{ width: 22, height: 22 }}
													aria-label={`移除 ${d}`}
													onClick={() => setReadDirs((prev) => prev.filter((x) => x !== d))}
												>
													<Trash2 size={12} />
												</button>
											</div>
										))
									)}
								</div>
							</div>

							<div className="field">
								<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
									<span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--text-secondary)" }}>
										可写工作目录（新建或修改需经你审批）
									</span>
									<button
										type="button"
										className="btn"
										style={{ height: 26, fontSize: 12 }}
										onClick={() => void pickDir("write")}
									>
										<FolderPlus size={13} />
										<span>添加目录</span>
									</button>
								</div>
								<div className="dir-list">
									{writeDirs.length === 0 ? (
										<span className="field-hint">尚未授权可写目录（仅可对话或只读分析）</span>
									) : (
										writeDirs.map((d) => (
											<div key={d} className="dir-item">
												<div className="dir-item-main">
													<Folder size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
													<span title={d}>{d}</span>
												</div>
												<button
													type="button"
													className="icon-btn"
													style={{ width: 22, height: 22 }}
													aria-label={`移除 ${d}`}
													onClick={() => setWriteDirs((prev) => prev.filter((x) => x !== d))}
												>
													<Trash2 size={12} />
												</button>
											</div>
										))
									)}
								</div>
							</div>
						</>
					)}

					{tab === "capabilities" && (
						<div className="cap-list">
							{capError && (
								<div className="error-banner" style={{ margin: 0 }}>
									<span>{capError}</span>
								</div>
							)}

							<div className="cap-trust-note">
								<ShieldCheck size={14} style={{ flexShrink: 0, marginTop: 1 }} />
								<span>
									各项能力仅按你的授权开关下放给
									Worker，秘书始终不直接执行工具。内置扩展工具与整理方法为只读；联网访问仅限公开
									HTTP(S)；文件新建/修改与本机 Shell（默认关闭，当前用户权限执行、非文件沙箱）均须你逐次审批。
								</span>
							</div>

							<WebSettingsSection config={config} webCaps={caps?.web} onSaveWeb={saveWebPatch} />

							<div className="cap-section">
								<div className="cap-section-title">
									<Wrench size={13} />
									<span>本地扩展工具</span>
								</div>
								{!caps ? (
									<div className="field-hint">正在读取当前能力状态…</div>
								) : caps.mcpServers.length === 0 ? (
									<div className="field-hint">当前未开启扩展工具，普通对话与文件整理仍可正常使用。</div>
								) : (
									caps.mcpServers.map((srv) => (
										<div key={srv.id} className="cap-card" data-testid={`mcp-server-${srv.id}`}>
											<div className="cap-card-head">
												<div className="cap-badges">
													<strong>{srv.label}</strong>
													<span className={MCP_STATUS_CLASS[srv.status]}>
														{MCP_STATUS_LABEL[srv.status]}
													</span>
													<span className="pill">{srv.builtin ? "内置只读" : "可选外部"}</span>
												</div>
												<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
													{srv.enabled && srv.status === "error" && (
														<button
															type="button"
															className="btn btn-sm"
															disabled={capBusyId === srv.id}
															onClick={() => void retryMcp(srv)}
														>
															<RefreshCw size={12} />
															<span>重试</span>
														</button>
													)}
													<button
														type="button"
														className={`btn btn-sm${srv.enabled ? "" : " btn-primary"}`}
														disabled={capBusyId === srv.id}
														onClick={() => void toggleMcp(srv)}
													>
														{srv.enabled ? "停用" : "启用"}
													</button>
												</div>
											</div>
											<div className="field-hint">
												{srv.builtin
													? "用于在本地精确换算不同时区、夏令时、工作重叠时段与相对日期，无需联网。"
													: srv.description}
											</div>
											{srv.error && (
												<div className="field-hint" style={{ color: "var(--accent-red)" }}>
													异常：{srv.error}
												</div>
											)}
											{srv.discoveredTools.length > 0 && (
												<div className="cap-tool-pills">
													{srv.discoveredTools.map((t) => (
														<span
															key={t.toolName}
															className={`pill${t.allowed ? " blue" : ""}`}
															title={t.allowed ? t.description : "当前未开放使用"}
														>
															{t.label}
														</span>
													))}
												</div>
											)}
											<details className="memory-details">
												<summary>技术详情</summary>
												<div className="memory-details-body">
													<span className="tool-item-tech">服务标识：{srv.id}</span>
													<span className="tool-item-tech">运行方式：{srv.runtimeLabel}</span>
													{srv.serverInfo && (
														<span className="tool-item-tech">
															{srv.serverInfo.name} v{srv.serverInfo.version}
														</span>
													)}
												</div>
											</details>
										</div>
									))
								)}
							</div>

							<div className="cap-section">
								<div className="cap-section-title">
									<BookOpen size={13} />
									<span>内置整理方法</span>
								</div>
								{!caps || caps.skills.length === 0 ? (
									<div className="field-hint">暂未发现内置整理方法。</div>
								) : (
									caps.skills.map((sk) => (
										<div key={sk.name} className="cap-card" data-testid={`skill-item-${sk.name}`}>
											<div className="cap-card-head">
												<div className="cap-badges">
													<strong>{SKILL_DISPLAY_NAME[sk.name] ?? sk.name}</strong>
													<span className="pill green">只读可用</span>
												</div>
											</div>
											<div className="field-hint">{sk.description}</div>
											<details className="memory-details">
												<summary>技术详情</summary>
												<div className="memory-details-body">
													<span className="tool-item-tech">方法标识：{sk.name}</span>
												</div>
											</details>
										</div>
									))
								)}
							</div>

							{caps && (
								<div className="cap-section">
									<div className="cap-section-title">
										<Wrench size={13} />
										<span>Worker 执行能力（默认关闭 · 秘书不可用）</span>
									</div>

									<div className="cap-card" data-testid="cap-shell-card">
										<div className="cap-card-head">
											<div className="cap-badges">
												<strong>受控本机 Shell</strong>
												<span className={caps.shellEnabled ? "pill amber" : "pill"}>
													{caps.shellEnabled ? "已启用（逐次审批）" : "已关闭"}
												</span>
												<span className="pill">{caps.shellDialectLabel}</span>
											</div>
											<button
												type="button"
												className={`btn btn-sm${caps.shellEnabled ? "" : " btn-primary"}`}
												data-testid="toggle-shell-btn"
												disabled={capBusyId === "__shell__"}
												onClick={() => void toggleShell()}
											>
												{caps.shellEnabled ? "关闭" : "启用"}
											</button>
										</div>
										<div className="field-hint">
											仅在 Worker 内按你的逐次人工审批执行命令。
											<strong>注意：这是本机当前用户权限执行，并非文件沙箱</strong>；
											起始工作目录限定在已授权文件夹且最小化继承环境，但命令本身仍可能访问目录外文件或网络。
											{!caps.shellAvailable ? "（请先在「工作目录」中添加至少一个目录。）" : ""}
										</div>
									</div>

									<div className="cap-card" data-testid="cap-run-code-card">
										<div className="cap-card-head">
											<div className="cap-badges">
												<strong>隔离 JS 编程式调用（run_code）</strong>
												<span className={caps.codeExecutionEnabled ? "pill green" : "pill"}>
													{caps.codeExecutionEnabled ? "已启用" : "已关闭"}
												</span>
												<span className="pill">QuickJS WASM Worker</span>
											</div>
											<button
												type="button"
												className={`btn btn-sm${caps.codeExecutionEnabled ? "" : " btn-primary"}`}
												data-testid="toggle-run-code-btn"
												disabled={capBusyId === "__run_code__"}
												onClick={() => void toggleRunCode()}
											>
												{caps.codeExecutionEnabled ? "关闭" : "启用"}
											</button>
										</div>
										<div className="field-hint">
											在独立 QuickJS WebAssembly Worker 中运行受限
											JavaScript，循环筛选并聚合多次只读工具结果，避免大量原文进入上下文。
											不暴露文件系统、宿主环境或原生网络；明确拒绝
											shell、写入、审批、记忆、委派和嵌套代码调用。
										</div>
									</div>
								</div>
							)}

							{caps && (
								<div className="cap-section">
									<div className="cap-section-title">基础文件与计算能力</div>
									<div className="cap-tool-pills">
										<span className={`pill${caps.hasReadDirs ? " green" : ""}`}>
											文件读取：{caps.hasReadDirs ? "已授权" : "未授权目录"}
										</span>
										<span className={`pill${caps.hasWriteDirs ? " green" : ""}`}>
											写入/修改（需确认）：{caps.hasWriteDirs ? "已授权" : "未授权目录"}
										</span>
										<span className={`pill${caps.hasCalculate ? " green" : ""}`}>
											算术核对：{caps.hasCalculate ? "可用" : "随目录开启"}
										</span>
									</div>
								</div>
							)}
						</div>
					)}
				</div>

				<div className="modal-footer">
					<button type="button" className="btn" onClick={onClose} disabled={saving}>
						{tab === "capabilities" ? "关闭" : "取消"}
					</button>
					{tab !== "capabilities" && (
						<button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={saving}>
							{saving ? "保存中…" : "保存并连接"}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
