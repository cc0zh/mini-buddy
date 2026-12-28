import { FolderPlus, Trash2, X } from "lucide-react";
import { useState } from "react";
import type { AuthMode, DesktopConfig, DesktopConfigView, ThemeMode } from "../../shared/contracts.ts";

interface SettingsModalProps {
	config: DesktopConfigView;
	onClose: () => void;
	onSave: (next: Partial<DesktopConfig>) => Promise<{ ok: boolean; error?: string }>;
}

export function SettingsModal({ config, onClose, onSave }: SettingsModalProps) {
	const [baseUrl, setBaseUrl] = useState(config.baseUrl);
	const [modelId, setModelId] = useState(config.modelId);
	const [api, setApi] = useState(config.api);
	const [authMode, setAuthMode] = useState<AuthMode>(config.authMode);
	const [apiKeyEnv, setApiKeyEnv] = useState(config.apiKeyEnv);
	const [readDirs, setReadDirs] = useState<string[]>(config.readDirs);
	const [writeDirs, setWriteDirs] = useState<string[]>(config.writeDirs);
	const [theme, setTheme] = useState<ThemeMode>(config.theme);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();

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
			const res = await onSave({ baseUrl, modelId, api, authMode, apiKeyEnv, readDirs, writeDirs, theme });
			if (res.ok) {
				onClose();
			} else {
				setError(res.error ?? "保存失败");
			}
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="连接与目录设置">
			<div className="modal-card">
				<div className="modal-header">
					<span>连接与工作目录</span>
					<button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
						<X size={16} />
					</button>
				</div>
				<div className="modal-body">
					{error && (
						<div className="error-banner" style={{ margin: 0 }}>
							<span>{error}</span>
						</div>
					)}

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
							支持填写本地回环地址（127.0.0.1 / localhost / ::1）并选择免密钥模式；远程服务请填写环境变量名。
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
							<label htmlFor="mb-env">环境变量名（不填写、不保存密钥原文）</label>
							<input
								id="mb-env"
								type="text"
								placeholder="OPENAI_API_KEY"
								value={apiKeyEnv}
								onChange={(e) => setApiKeyEnv(e.target.value)}
							/>
							<span className="field-hint">密钥仅在主进程运行时读取，绝不回显或写入配置文件。</span>
						</div>
					)}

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
										<span title={d}>{d}</span>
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
										<span title={d}>{d}</span>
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
				</div>
				<div className="modal-footer">
					<button type="button" className="btn" onClick={onClose} disabled={saving}>
						取消
					</button>
					<button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={saving}>
						{saving ? "保存中…" : "保存并连接"}
					</button>
				</div>
			</div>
		</div>
	);
}
