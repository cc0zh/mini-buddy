import {
	createMcpToolName,
	isMcpInputSchemaDeclarable,
	limitMcpContent,
	MCP_OUTPUT_MAX_BYTES,
	McpAbortError,
	McpClient,
	McpConnectionClosedError,
	McpTimeoutError,
	normalizeMcpInputSchema,
	StdioTransport,
	toMcpModelContent,
	validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import { resolveBuiltinMcpServerScript, resolveBuiltinNodeRuntime } from "../host/resources.ts";

export const DEFAULT_MCP_TIMEOUT_MS = 10_000;
export const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 8_000;
export const DEFAULT_MCP_MAX_RESULT_CHARS = 16_000;

export interface TrustedMcpServerDefinition {
	/** Stable host-assigned id (`[A-Za-z0-9_-]+`). */
	id: string;
	/** Human-readable Chinese label shown in Settings. */
	label: string;
	/** Concise Chinese purpose description. */
	description: string;
	/** Built-in ships inside app resources (no global Node/pnpm needed). */
	builtin: boolean;
	/** Executable command (host-trusted only; never supplied by model/renderer). */
	command: string;
	args: readonly string[];
	cwd?: string;
	/** Explicit minimal env allowlist passed with `inheritEnv: false`. */
	env?: Record<string, string>;
	/** Fail-closed explicit allowlist of raw server tool names permitted for Worker use. */
	allowedTools: readonly string[];
	/** Human-friendly Chinese labels keyed by raw server tool name. */
	toolLabels?: Record<string, string>;
	/** Default enabled state when user hasn't explicitly toggled it. */
	defaultEnabled: boolean;
	timeoutMs?: number;
	connectTimeoutMs?: number;
}

export interface McpToolBinding {
	serverId: string;
	rawName: string;
	toolName: string;
	description: string;
	label: string;
	agentTool: AgentTool<any, McpToolResultDetails>;
}

export interface McpToolResultDetails {
	ok: boolean;
	serverId: string;
	rawToolName: string;
	code?: "MCP_TIMEOUT" | "MCP_ABORTED" | "MCP_DISCONNECTED" | "MCP_TOOL_ERROR" | "MCP_DISABLED";
	durationMs?: number;
	truncated?: boolean;
}

export interface McpServerRuntimeStatus {
	id: string;
	label: string;
	description: string;
	builtin: boolean;
	runtimeLabel: string;
	enabled: boolean;
	status: "connected" | "disabled" | "error" | "connecting";
	error?: string;
	allowedTools: string[];
	discoveredTools: Array<{
		rawName: string;
		toolName: string;
		label: string;
		description: string;
		allowed: boolean;
	}>;
	skippedTools: Array<{ rawName: string; reason: string }>;
	serverInfo?: { name: string; version: string };
}

interface ActiveConnection {
	def: TrustedMcpServerDefinition;
	client: McpClient;
	transport: StdioTransport;
	tools: McpToolBinding[];
	skippedTools: Array<{ rawName: string; reason: string }>;
	discoveredAll: Array<{
		rawName: string;
		toolName: string;
		label: string;
		description: string;
		allowed: boolean;
	}>;
	serverInfo?: { name: string; version: string };
	closedByUs: boolean;
}

export interface McpManagerOptions {
	definitions: readonly TrustedMcpServerDefinition[];
	/** Tool names already owned by built-in tools; MCP tools will never overwrite them. */
	reservedToolNames?: readonly string[];
	/** Optional redactor applied to all tool output text & error messages before returning to the model. */
	redactText?: (text: string, maxChars: number) => string;
	/** Initial user enabled overrides keyed by trusted server id. */
	enabledOverrides?: Record<string, boolean>;
}

export function createBuiltinTimeToolsDefinition(enabled = true): TrustedMcpServerDefinition | undefined {
	const scriptPath = resolveBuiltinMcpServerScript("time-tools-server.mjs");
	if (!scriptPath) return undefined;
	const rt = resolveBuiltinNodeRuntime();
	return {
		id: "time_tools",
		label: "跨时区与日期核对",
		description: "内置本地只读时间计算服务（独立子进程，无联网、无文件读写、无环境变量继承）。",
		builtin: true,
		command: rt.command,
		args: [scriptPath],
		env: rt.env,
		allowedTools: ["convert_time", "compare_timezones", "resolve_relative_date"],
		toolLabels: {
			convert_time: "时区换算",
			compare_timezones: "工作时段重叠计算",
			resolve_relative_date: "相对日期推算",
		},
		defaultEnabled: enabled,
		timeoutMs: 8_000,
		connectTimeoutMs: 6_000,
	};
}

function summarizeError(err: unknown): string {
	if (err instanceof McpTimeoutError) return "连接或调用超时";
	if (err instanceof McpAbortError) return "操作已取消";
	if (err instanceof McpConnectionClosedError) return "服务连接已断开";
	return err instanceof Error ? err.message : String(err);
}

/**
 * Host-controlled manager for explicitly trusted stdio MCP servers.
 * - Uses `@earendil-works/pi-mcp` (`StdioTransport` + `McpClient`).
 * - Always launches with `inheritEnv: false` and explicit minimal env only.
 * - Fails closed: only tools listed in host `allowedTools` are exposed to Workers
 *   (never trusts server self-reported `readOnlyHint` alone).
 * - Never permits model, workspace files, or renderer payloads to specify command/args/env.
 */
export class McpManager {
	private readonly defs = new Map<string, TrustedMcpServerDefinition>();
	private readonly enabled = new Map<string, boolean>();
	private readonly active = new Map<string, ActiveConnection>();
	private readonly cachedTools = new Map<string, McpToolBinding[]>();
	private readonly errors = new Map<string, string>();
	private readonly connecting = new Set<string>();
	private readonly connectInFlight = new Map<string, Promise<{ ok: boolean; error?: string }>>();
	private readonly connectInFlightHandles = new Map<
		string,
		{ client?: McpClient; transport?: StdioTransport; markClosedByUs?: () => void }
	>();
	private readonly reconnectState = new Map<string, { attempts: number; nextRetryAt: number }>();
	private readonly reservedNames: Set<string>;
	private readonly redactText: (text: string, maxChars: number) => string;
	private closed = false;

	constructor(opts: McpManagerOptions) {
		this.reservedNames = new Set(opts.reservedToolNames ?? []);
		this.redactText =
			opts.redactText ?? ((text, maxChars) => (text.length > maxChars ? `${text.slice(0, maxChars)}…` : text));
		for (const def of opts.definitions) {
			const validated = validateMcpServerConfig(def.id, {
				command: def.command,
				args: [...def.args],
				...(def.cwd ? { cwd: def.cwd } : {}),
				...(def.env ? { env: def.env } : {}),
				enabled: true,
			});
			if (validated.kind !== "stdio") {
				this.errors.set(def.id, `配置无效：${validated.kind === "invalid" ? validated.error : "仅支持 stdio"}`);
			}
			this.defs.set(def.id, def);
			const override = opts.enabledOverrides?.[def.id];
			this.enabled.set(def.id, typeof override === "boolean" ? override : def.defaultEnabled);
		}
	}

	async startAll(): Promise<void> {
		if (this.closed) return;
		const ids = [...this.defs.keys()];
		await Promise.all(
			ids.map(async (id) => {
				if (this.enabled.get(id)) {
					await this.connectServer(id);
				}
			}),
		);
	}

	async setEnabled(serverId: string, enable: boolean): Promise<{ ok: boolean; error?: string }> {
		const def = this.defs.get(serverId);
		if (!def) return { ok: false, error: "未注册的受信服务标识。" };
		this.enabled.set(serverId, enable);
		if (!enable) {
			await this.disconnectServer(serverId);
			this.cachedTools.delete(serverId);
			this.reconnectState.delete(serverId);
			this.errors.delete(serverId);
			return { ok: true };
		}
		return this.connectServer(serverId);
	}

	async restartServer(serverId: string): Promise<{ ok: boolean; error?: string }> {
		const def = this.defs.get(serverId);
		if (!def) return { ok: false, error: "未注册的受信服务标识。" };
		if (!this.enabled.get(serverId)) {
			return { ok: false, error: "服务当前已停用，请先启用。" };
		}
		await this.disconnectServer(serverId);
		return this.connectServer(serverId);
	}

	private async disconnectServer(serverId: string, awaitInFlight = true): Promise<void> {
		if (awaitInFlight) {
			const handle = this.connectInFlightHandles.get(serverId);
			if (handle) {
				this.connectInFlightHandles.delete(serverId);
				handle.markClosedByUs?.();
				await Promise.allSettled([
					handle.client?.close().catch(() => {}),
					handle.transport?.close().catch(() => {}),
				]);
			}
			const inFlight = this.connectInFlight.get(serverId);
			if (inFlight) {
				await inFlight.catch(() => {});
			}
		}
		const conn = this.active.get(serverId);
		if (!conn) return;
		this.active.delete(serverId);
		conn.closedByUs = true;
		await conn.client.close().catch(() => {});
		await conn.transport.close().catch(() => {});
	}

	private async connectServer(serverId: string): Promise<{ ok: boolean; error?: string }> {
		const inFlight = this.connectInFlight.get(serverId);
		if (inFlight) return inFlight;
		const promise = this.connectServerInternal(serverId).finally(() => {
			if (this.connectInFlight.get(serverId) === promise) {
				this.connectInFlight.delete(serverId);
			}
		});
		this.connectInFlight.set(serverId, promise);
		return promise;
	}

	private async tryLazyReconnect(serverId: string): Promise<ActiveConnection | undefined> {
		if (this.closed || !this.enabled.get(serverId)) return undefined;
		const existing = this.active.get(serverId);
		if (existing && !existing.closedByUs) return existing;
		const state = this.reconnectState.get(serverId);
		if (state && Date.now() < state.nextRetryAt) {
			return undefined;
		}
		const res = await this.connectServer(serverId);
		if (res.ok) {
			return this.active.get(serverId);
		}
		return undefined;
	}

	private async connectServerInternal(serverId: string): Promise<{ ok: boolean; error?: string }> {
		const def = this.defs.get(serverId);
		if (!def) return { ok: false, error: "未注册的受信服务标识。" };
		if (this.closed) return { ok: false, error: "管理器已关闭。" };
		await this.disconnectServer(serverId, false);

		const validated = validateMcpServerConfig(def.id, {
			command: def.command,
			args: [...def.args],
			...(def.cwd ? { cwd: def.cwd } : {}),
			...(def.env ? { env: def.env } : {}),
			enabled: true,
		});
		if (validated.kind !== "stdio") {
			const msg = `服务配置无效：${validated.kind === "invalid" ? validated.error : "仅支持 stdio"}`;
			this.errors.set(serverId, msg);
			return { ok: false, error: msg };
		}

		this.connecting.add(serverId);
		this.errors.delete(serverId);
		let transport: StdioTransport | undefined;
		let client: McpClient | undefined;
		const inFlightHandle: { client?: McpClient; transport?: StdioTransport; markClosedByUs?: () => void } = {};
		this.connectInFlightHandles.set(serverId, inFlightHandle);
		try {
			if (this.closed || !this.enabled.get(serverId)) {
				return { ok: false, error: this.closed ? "管理器已关闭。" : "服务已停用。" };
			}
			// STRICT env isolation: never inherit host process.env into MCP child processes.
			transport = new StdioTransport({
				command: def.command,
				args: [...def.args],
				...(def.cwd ? { cwd: def.cwd } : {}),
				inheritEnv: false,
				env: def.env ? { ...def.env } : {},
				stderr: "pipe",
				closeTimeoutMs: 1_500,
			});
			inFlightHandle.transport = transport;
			client = new McpClient({
				name: "mini-buddy",
				version: "0.1.0",
				connectTimeoutMs: def.connectTimeoutMs ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS,
				requestTimeoutMs: def.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
			});
			inFlightHandle.client = client;

			const conn: ActiveConnection = {
				def,
				client,
				transport,
				tools: [],
				skippedTools: [],
				discoveredAll: [],
				closedByUs: false,
			};
			inFlightHandle.markClosedByUs = () => {
				conn.closedByUs = true;
			};
			client.onClose(() => {
				if (!conn.closedByUs && this.active.get(serverId) === conn) {
					this.active.delete(serverId);
					this.errors.set(serverId, "服务进程已意外断开");
				}
			});
			client.onError((err) => {
				if (!conn.closedByUs) {
					this.errors.set(serverId, this.redactText(summarizeError(err), 240));
				}
			});

			const init = await client.connect(transport);
			if (this.closed || !this.enabled.get(serverId)) {
				conn.closedByUs = true;
				await client.close().catch(() => {});
				await transport.close().catch(() => {});
				return { ok: false, error: this.closed ? "管理器已关闭。" : "服务已停用。" };
			}
			conn.serverInfo = init.serverInfo
				? { name: init.serverInfo.name, version: init.serverInfo.version }
				: undefined;

			const listed = await client.listTools({ timeoutMs: def.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS });
			if (this.closed || !this.enabled.get(serverId)) {
				conn.closedByUs = true;
				await client.close().catch(() => {});
				await transport.close().catch(() => {});
				return { ok: false, error: this.closed ? "管理器已关闭。" : "服务已停用。" };
			}
			const allowSet = new Set(def.allowedTools);
			const takenNames = new Set(this.reservedNames);
			for (const other of this.active.values()) {
				for (const t of other.tools) takenNames.add(t.toolName);
			}

			for (const rawTool of listed) {
				const isAllowed = allowSet.has(rawTool.name);
				const toolName = createMcpToolName(def.id, rawTool.name, (candidate) => takenNames.has(candidate));
				const label = def.toolLabels?.[rawTool.name] ?? rawTool.name;
				const desc = (rawTool.description ?? rawTool.name).trim();
				conn.discoveredAll.push({
					rawName: rawTool.name,
					toolName,
					label,
					description: desc,
					allowed: isAllowed,
				});
				if (!isAllowed) {
					conn.skippedTools.push({ rawName: rawTool.name, reason: "未列入主机允许清单" });
					continue;
				}
				const normalizedSchema = normalizeMcpInputSchema(rawTool.inputSchema as Record<string, unknown>);
				if (!isMcpInputSchemaDeclarable(normalizedSchema)) {
					conn.skippedTools.push({ rawName: rawTool.name, reason: "参数结构不兼容模型工具声明" });
					continue;
				}
				takenNames.add(toolName);
				const replay: "safe" | "never" = rawTool.annotations?.readOnlyHint === true ? "safe" : "never";
				const agentTool = this.buildAgentTool(def, rawTool.name, toolName, label, desc, normalizedSchema, replay);
				conn.tools.push({
					serverId: def.id,
					rawName: rawTool.name,
					toolName,
					description: desc,
					label,
					agentTool,
				});
			}

			if (this.closed || !this.enabled.get(serverId)) {
				conn.closedByUs = true;
				await client.close().catch(() => {});
				await transport.close().catch(() => {});
				return { ok: true };
			}
			this.reconnectState.delete(serverId);
			this.active.set(serverId, conn);
			this.cachedTools.set(serverId, [...conn.tools]);
			return { ok: true };
		} catch (err) {
			const msg = this.redactText(summarizeError(err), 300);
			this.errors.set(serverId, msg);
			const prev = this.reconnectState.get(serverId) ?? { attempts: 0, nextRetryAt: 0 };
			const nextAttempts = prev.attempts + 1;
			const backoffMs = Math.min(30_000, 500 * 2 ** Math.min(nextAttempts - 1, 6));
			this.reconnectState.set(serverId, { attempts: nextAttempts, nextRetryAt: Date.now() + backoffMs });
			await client?.close().catch(() => {});
			await transport?.close().catch(() => {});
			return { ok: false, error: msg };
		} finally {
			this.connecting.delete(serverId);
			if (this.connectInFlightHandles.get(serverId) === inFlightHandle) {
				this.connectInFlightHandles.delete(serverId);
			}
		}
	}

	private buildAgentTool(
		def: TrustedMcpServerDefinition,
		rawName: string,
		toolName: string,
		label: string,
		description: string,
		inputSchema: Record<string, unknown>,
		replay: "safe" | "never",
	): AgentTool<any, McpToolResultDetails> {
		return {
			name: toolName,
			label,
			description: `[MCP:${def.label}] ${description}`,
			parameters: inputSchema as any,
			replay,
			execute: async (_toolCallId, params, signal): Promise<AgentToolResult<McpToolResultDetails>> => {
				if (signal?.aborted) {
					return {
						content: [{ type: "text", text: "Error (MCP_ABORTED): 操作已取消。" }],
						details: { ok: false, serverId: def.id, rawToolName: rawName, code: "MCP_ABORTED" },
						isError: true,
					};
				}
				if (this.closed || !this.enabled.get(def.id)) {
					return {
						content: [{ type: "text", text: `Error (MCP_DISABLED): 服务 ${def.label} 当前未连接或已停用。` }],
						details: { ok: false, serverId: def.id, rawToolName: rawName, code: "MCP_DISABLED" },
						isError: true,
					};
				}
				let activeConn = this.active.get(def.id);
				if (!activeConn || activeConn.closedByUs) {
					activeConn = await this.tryLazyReconnect(def.id);
				}
				if (!activeConn || activeConn.closedByUs) {
					return {
						content: [
							{ type: "text", text: `Error (MCP_DISCONNECTED): 服务 ${def.label} 当前未连接或重连失败。` },
						],
						details: { ok: false, serverId: def.id, rawToolName: rawName, code: "MCP_DISCONNECTED" },
						isError: true,
					};
				}
				const startedAt = Date.now();
				const invokeCall = async (targetConn: ActiveConnection) =>
					targetConn.client.callTool(rawName, (params ?? {}) as Record<string, unknown>, {
						signal,
						timeoutMs: def.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS,
					});
				try {
					let callRes: Awaited<ReturnType<typeof invokeCall>>;
					try {
						callRes = await invokeCall(activeConn);
					} catch (firstErr) {
						if (firstErr instanceof McpConnectionClosedError && replay === "safe" && !signal?.aborted) {
							if (this.active.get(def.id) === activeConn) {
								this.active.delete(def.id);
							}
							const reconnected = await this.tryLazyReconnect(def.id);
							if (reconnected) {
								callRes = await invokeCall(reconnected);
							} else {
								throw firstErr;
							}
						} else {
							throw firstErr;
						}
					}
					const durationMs = Date.now() - startedAt;
					const modelContent = await toMcpModelContent(def.id, callRes);
					const preLimitBytes = modelContent.reduce(
						(acc, b) => acc + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0),
						0,
					);
					const limited = await limitMcpContent(modelContent);
					const rawText = limited.content
						.flatMap((b) => (b.type === "text" ? [b.text] : []))
						.join("\n")
						.trim();
					const safeText = this.redactText(rawText || "(无文本输出)", DEFAULT_MCP_MAX_RESULT_CHARS);
					const truncated =
						limited.fullOutputPath !== undefined ||
						preLimitBytes > MCP_OUTPUT_MAX_BYTES ||
						rawText.length > DEFAULT_MCP_MAX_RESULT_CHARS;

					if (callRes.isError) {
						return {
							content: [{ type: "text", text: `Error (MCP_TOOL_ERROR): ${safeText}` }],
							details: {
								ok: false,
								serverId: def.id,
								rawToolName: rawName,
								code: "MCP_TOOL_ERROR",
								durationMs,
								truncated,
							},
							isError: true,
						};
					}
					return {
						content: [{ type: "text", text: safeText }],
						details: { ok: true, serverId: def.id, rawToolName: rawName, durationMs, truncated },
					};
				} catch (err) {
					const durationMs = Date.now() - startedAt;
					const code: McpToolResultDetails["code"] =
						err instanceof McpTimeoutError
							? "MCP_TIMEOUT"
							: err instanceof McpAbortError
								? "MCP_ABORTED"
								: err instanceof McpConnectionClosedError
									? "MCP_DISCONNECTED"
									: "MCP_TOOL_ERROR";
					const msg = this.redactText(summarizeError(err), 400);
					return {
						content: [{ type: "text", text: `Error (${code}): ${msg}` }],
						details: { ok: false, serverId: def.id, rawToolName: rawName, code, durationMs },
						isError: true,
					};
				}
			},
		};
	}

	getToolBindings(): McpToolBinding[] {
		const out: McpToolBinding[] = [];
		for (const id of this.defs.keys()) {
			if (!this.enabled.get(id)) continue;
			const conn = this.active.get(id);
			if (conn) {
				out.push(...conn.tools);
			} else {
				const cached = this.cachedTools.get(id);
				if (cached) out.push(...cached);
			}
		}
		return out;
	}

	getToolLabel(toolName: string): string | undefined {
		for (const id of this.defs.keys()) {
			if (!this.enabled.get(id)) continue;
			const tools = this.active.get(id)?.tools ?? this.cachedTools.get(id);
			const hit = tools?.find((t) => t.toolName === toolName);
			if (hit) return hit.label;
		}
		return undefined;
	}

	getStatuses(): McpServerRuntimeStatus[] {
		const out: McpServerRuntimeStatus[] = [];
		for (const [id, def] of this.defs.entries()) {
			const conn = this.active.get(id);
			const enabled = this.enabled.get(id) ?? false;
			const err = this.errors.get(id);
			const status: McpServerRuntimeStatus["status"] = !enabled
				? "disabled"
				: this.connecting.has(id)
					? "connecting"
					: conn
						? "connected"
						: "error";
			out.push({
				id,
				label: def.label,
				description: def.description,
				builtin: def.builtin,
				runtimeLabel: def.builtin ? "内置运行时（无需全局 Node）" : "可选外部命令",
				enabled,
				status,
				...(err ? { error: err } : {}),
				allowedTools: [...def.allowedTools],
				discoveredTools: conn ? [...conn.discoveredAll] : [],
				skippedTools: conn ? [...conn.skippedTools] : [],
				...(conn?.serverInfo ? { serverInfo: conn.serverInfo } : {}),
			});
		}
		return out;
	}

	async closeAll(): Promise<void> {
		this.closed = true;
		this.cachedTools.clear();
		this.reconnectState.clear();
		if (this.connectInFlightHandles.size > 0) {
			const handles = [...this.connectInFlightHandles.values()];
			this.connectInFlightHandles.clear();
			await Promise.allSettled(
				handles.flatMap((h) => {
					h.markClosedByUs?.();
					return [h.client?.close().catch(() => {}), h.transport?.close().catch(() => {})];
				}),
			);
		}
		if (this.connectInFlight.size > 0) {
			await Promise.allSettled(this.connectInFlight.values());
		}
		const ids = [...this.active.keys()];
		await Promise.all(ids.map((id) => this.disconnectServer(id, false)));
	}
}
