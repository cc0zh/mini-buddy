/**
 * Lightweight, zero-dependency, CSP-safe Mermaid parser and SVG layout engine.
 * Produces pure declarative SVG geometry (no DOM APIs, no innerHTML, no eval).
 * Supports: flowchart/graph (TD/TB/LR/RL/BT), sequenceDiagram, pie, and stateDiagram(-v2).
 */

export type MermaidDiagramKind = "flowchart" | "sequence" | "pie" | "state";

export type MermaidNodeShape = "rect" | "round" | "stadium" | "diamond" | "circle" | "database" | "start" | "end";

export interface MermaidSvgNode {
	id: string;
	label: string;
	shape: MermaidNodeShape;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface MermaidSvgEdge {
	id: string;
	path: string;
	dashed?: boolean;
	thick?: boolean;
	arrow: boolean;
	label?: string;
	labelX?: number;
	labelY?: number;
}

export interface MermaidSvgSubgraph {
	id: string;
	label: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface MermaidSvgLifeline {
	id: string;
	label: string;
	x: number;
	topY: number;
	bottomY: number;
	width: number;
	height: number;
}

export interface MermaidSvgPieSlice {
	label: string;
	value: number;
	percentage: number;
	path: string;
	colorIndex: number;
}

export interface MermaidSvgScene {
	kind: MermaidDiagramKind;
	title?: string;
	width: number;
	height: number;
	subgraphs: MermaidSvgSubgraph[];
	nodes: MermaidSvgNode[];
	edges: MermaidSvgEdge[];
	lifelines: MermaidSvgLifeline[];
	pieSlices: MermaidSvgPieSlice[];
	pieCenter?: { cx: number; cy: number; r: number };
}

export type MermaidParseResult = { ok: true; scene: MermaidSvgScene } | { ok: false; error: string };

const MAX_MERMAID_SOURCE_CHARS = 32_000;
const MAX_MERMAID_NODES = 120;
const MAX_MERMAID_EDGES = 240;

function stripCommentsAndEmpty(source: string): string[] {
	return source
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.replace(/%%.*$/, "").trim())
		.filter((line) => line.length > 0);
}

function estimateTextWidth(text: string): number {
	let units = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		units += code > 0x2e80 ? 1.75 : 1;
	}
	return Math.max(64, Math.min(240, Math.round(units * 7.6 + 26)));
}

function cleanLabel(raw: string): string {
	const t = raw.trim();
	if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
		return t.slice(1, -1).trim();
	}
	return t;
}

interface FlowNodeDef {
	id: string;
	label: string;
	shape: MermaidNodeShape;
	subgraphId?: string;
}

interface FlowEdgeDef {
	from: string;
	to: string;
	label?: string;
	dashed?: boolean;
	thick?: boolean;
	arrow: boolean;
}

function parseNodeToken(raw: string): { id: string; label?: string; shape?: MermaidNodeShape } | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;

	const patterns: Array<{ re: RegExp; shape: MermaidNodeShape }> = [
		{ re: /^([A-Za-z0-9_.-]+)\s*\(\[(.+?)\]\)$/, shape: "stadium" },
		{ re: /^([A-Za-z0-9_.-]+)\s*\(\((.+?)\)\)$/, shape: "circle" },
		{ re: /^([A-Za-z0-9_.-]+)\s*\[\((.+?)\)\]$/, shape: "database" },
		{ re: /^([A-Za-z0-9_.-]+)\s*\[(.+?)\]$/, shape: "rect" },
		{ re: /^([A-Za-z0-9_.-]+)\s*\((.+?)\)$/, shape: "round" },
		{ re: /^([A-Za-z0-9_.-]+)\s*\{(.+?)\}$/, shape: "diamond" },
		{ re: /^([A-Za-z0-9_.-]+)$/, shape: "rect" },
	];

	for (const { re, shape } of patterns) {
		const m = re.exec(trimmed);
		if (m) {
			return {
				id: m[1]!,
				...(m[2] !== undefined ? { label: cleanLabel(m[2]), shape } : {}),
			};
		}
	}
	return null;
}

function parseFlowchart(lines: string[]): MermaidParseResult {
	const header = lines[0]!;
	const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
	const direction = (dirMatch?.[1]?.toUpperCase() ?? "TD") as "TD" | "TB" | "BT" | "LR" | "RL";
	const horizontal = direction === "LR" || direction === "RL";
	const reversed = direction === "BT" || direction === "RL";

	const nodeMap = new Map<string, FlowNodeDef>();
	const edges: FlowEdgeDef[] = [];
	const subgraphs = new Map<string, { id: string; label: string; nodeIds: Set<string> }>();
	const subgraphStack: string[] = [];

	const ensureNode = (raw: string): FlowNodeDef | null => {
		const parsed = parseNodeToken(raw);
		if (!parsed) return null;
		let existing = nodeMap.get(parsed.id);
		if (!existing) {
			if (nodeMap.size >= MAX_MERMAID_NODES) return null;
			existing = {
				id: parsed.id,
				label: parsed.label ?? parsed.id,
				shape: parsed.shape ?? "rect",
				subgraphId: subgraphStack[subgraphStack.length - 1],
			};
			nodeMap.set(parsed.id, existing);
		} else {
			if (parsed.label !== undefined) existing.label = parsed.label;
			if (parsed.shape !== undefined) existing.shape = parsed.shape;
			if (!existing.subgraphId && subgraphStack.length > 0) {
				existing.subgraphId = subgraphStack[subgraphStack.length - 1];
			}
		}
		const activeSg = subgraphStack[subgraphStack.length - 1];
		if (activeSg) subgraphs.get(activeSg)?.nodeIds.add(existing.id);
		return existing;
	};

	// Edge matcher supporting: -->, ---, -.->, ==>, -->|label|, -- label -->
	const edgeRe = /^(.+?)\s*(?:--\s+([^->=]+?)\s+(-->|==>|-?\.->|---)|(-->|==>|-?\.->|---)(?:\|([^|]+)\|)?)\s*(.+)$/;

	for (let i = 1; i < lines.length; i++) {
		const rawLine = lines[i]!.replace(/;$/, "").trim();
		if (!rawLine) continue;
		if (/^(classDef|class|style|linkStyle|click|direction)\b/i.test(rawLine)) continue;

		const sgMatch =
			/^subgraph\s+([A-Za-z0-9_.-]+)(?:\s*\[(.+?)\])?\s*$/i.exec(rawLine) ?? /^subgraph\s+(.+)$/i.exec(rawLine);
		if (sgMatch) {
			const sgId = sgMatch[1]!.replace(/\s+/g, "_");
			const sgLabel = cleanLabel(sgMatch[2] ?? sgMatch[1]!);
			if (!subgraphs.has(sgId)) {
				subgraphs.set(sgId, { id: sgId, label: sgLabel, nodeIds: new Set() });
			}
			subgraphStack.push(sgId);
			continue;
		}
		if (/^end$/i.test(rawLine)) {
			subgraphStack.pop();
			continue;
		}

		const m = edgeRe.exec(rawLine);
		if (m) {
			const leftRaw = m[1]!.trim();
			const inlineLabel = m[2]?.trim();
			const op = (m[3] ?? m[4] ?? "-->").trim();
			const pipeLabel = m[5]?.trim();
			const rightRaw = m[6]!.trim();
			const leftNode = ensureNode(leftRaw);
			const rightNode = ensureNode(rightRaw);
			if (leftNode && rightNode && edges.length < MAX_MERMAID_EDGES) {
				edges.push({
					from: leftNode.id,
					to: rightNode.id,
					label: cleanLabel(pipeLabel ?? inlineLabel ?? "") || undefined,
					dashed: op.includes("."),
					thick: op.startsWith("=="),
					arrow: op.endsWith(">"),
				});
			}
			continue;
		}

		ensureNode(rawLine);
	}

	if (nodeMap.size === 0) {
		return { ok: false, error: "未在 flowchart / graph 中解析到有效节点。" };
	}

	return { ok: true, scene: layoutDirectedGraph("flowchart", nodeMap, edges, subgraphs, horizontal, reversed) };
}

function parseStateDiagram(lines: string[]): MermaidParseResult {
	const nodeMap = new Map<string, FlowNodeDef>();
	const edges: FlowEdgeDef[] = [];
	const subgraphs = new Map<string, { id: string; label: string; nodeIds: Set<string> }>();
	let startIdx = 0;
	let endIdx = 0;

	const ensureState = (raw: string, role: "from" | "to"): FlowNodeDef | null => {
		const trimmed = raw.trim();
		if (trimmed === "[*]") {
			const id = role === "from" ? `__start_${++startIdx}` : `__end_${++endIdx}`;
			const def: FlowNodeDef = { id, label: "", shape: role === "from" ? "start" : "end" };
			nodeMap.set(id, def);
			return def;
		}
		if (!nodeMap.has(trimmed)) {
			if (nodeMap.size >= MAX_MERMAID_NODES) return null;
			nodeMap.set(trimmed, { id: trimmed, label: trimmed, shape: "round" });
		}
		return nodeMap.get(trimmed)!;
	};

	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^(direction|note|end\s+note)/i.test(line)) continue;
		const aliasMatch = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line);
		if (aliasMatch) {
			nodeMap.set(aliasMatch[2]!, { id: aliasMatch[2]!, label: aliasMatch[1]!, shape: "round" });
			continue;
		}
		const transMatch = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
		if (transMatch) {
			const from = ensureState(transMatch[1]!, "from");
			const to = ensureState(transMatch[2]!, "to");
			if (from && to && edges.length < MAX_MERMAID_EDGES) {
				edges.push({
					from: from.id,
					to: to.id,
					label: transMatch[3]?.trim() || undefined,
					arrow: true,
				});
			}
		}
	}

	if (nodeMap.size === 0) {
		return { ok: false, error: "未在 stateDiagram 中解析到有效状态或转换。" };
	}

	return { ok: true, scene: layoutDirectedGraph("state", nodeMap, edges, subgraphs, false, false) };
}

function layoutDirectedGraph(
	kind: "flowchart" | "state",
	nodeMap: Map<string, FlowNodeDef>,
	edges: FlowEdgeDef[],
	subgraphs: Map<string, { id: string; label: string; nodeIds: Set<string> }>,
	horizontal: boolean,
	reversed: boolean,
): MermaidSvgScene {
	const nodes = Array.from(nodeMap.values());
	const inDegree = new Map<string, number>();
	const adj = new Map<string, string[]>();
	for (const n of nodes) {
		inDegree.set(n.id, 0);
		adj.set(n.id, []);
	}
	for (const e of edges) {
		if (e.from === e.to) continue;
		adj.get(e.from)?.push(e.to);
		inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
	}

	// Longest-path topological rank assignment (with cycle protection)
	const rank = new Map<string, number>();
	const queue: string[] = [];
	for (const n of nodes) {
		if ((inDegree.get(n.id) ?? 0) === 0) {
			rank.set(n.id, 0);
			queue.push(n.id);
		}
	}
	if (queue.length === 0 && nodes.length > 0) {
		rank.set(nodes[0]!.id, 0);
		queue.push(nodes[0]!.id);
	}

	let visits = 0;
	const maxVisits = nodes.length * nodes.length + 16;
	while (queue.length > 0 && visits < maxVisits) {
		visits++;
		const cur = queue.shift()!;
		const curRank = rank.get(cur) ?? 0;
		for (const next of adj.get(cur) ?? []) {
			const prevRank = rank.get(next);
			if (prevRank === undefined || (prevRank < curRank + 1 && curRank + 1 < nodes.length)) {
				rank.set(next, curRank + 1);
				queue.push(next);
			}
		}
	}
	for (const n of nodes) {
		if (!rank.has(n.id)) rank.set(n.id, 0);
	}

	const maxRank = Math.max(0, ...Array.from(rank.values()));
	const layers: FlowNodeDef[][] = Array.from({ length: maxRank + 1 }, () => []);
	for (const n of nodes) {
		const r = reversed ? maxRank - (rank.get(n.id) ?? 0) : (rank.get(n.id) ?? 0);
		layers[r]!.push(n);
	}

	const padX = 28;
	const padY = 28;
	const gapPrimary = horizontal ? 64 : 54;
	const gapCross = horizontal ? 30 : 34;

	const nodeDims = new Map<string, { w: number; h: number }>();
	for (const n of nodes) {
		if (n.shape === "start" || n.shape === "end") {
			nodeDims.set(n.id, { w: 22, h: 22 });
		} else if (n.shape === "diamond") {
			const w = Math.max(88, estimateTextWidth(n.label) + 20);
			nodeDims.set(n.id, { w, h: 48 });
		} else if (n.shape === "circle") {
			const d = Math.max(48, Math.min(92, estimateTextWidth(n.label)));
			nodeDims.set(n.id, { w: d, h: d });
		} else {
			nodeDims.set(n.id, { w: estimateTextWidth(n.label), h: 38 });
		}
	}

	// Compute layer sizes along primary and cross axes
	const layerCrossSizes = layers.map((layer) => {
		const sum = layer.reduce((acc, n) => {
			const d = nodeDims.get(n.id)!;
			return acc + (horizontal ? d.h : d.w);
		}, 0);
		return sum + Math.max(0, layer.length - 1) * gapCross;
	});
	const maxCross = Math.max(120, ...layerCrossSizes);

	const svgNodes = new Map<string, MermaidSvgNode>();
	let primaryCursor = horizontal ? padX : padY;

	for (let r = 0; r < layers.length; r++) {
		const layer = layers[r]!;
		const layerThick = Math.max(
			38,
			...layer.map((n) => {
				const d = nodeDims.get(n.id)!;
				return horizontal ? d.w : d.h;
			}),
		);
		const crossTotal = layerCrossSizes[r]!;
		let crossCursor = (horizontal ? padY : padX) + Math.round((maxCross - crossTotal) / 2);

		for (const n of layer) {
			const d = nodeDims.get(n.id)!;
			const x = horizontal ? primaryCursor + Math.round((layerThick - d.w) / 2) : crossCursor;
			const y = horizontal ? crossCursor : primaryCursor + Math.round((layerThick - d.h) / 2);
			svgNodes.set(n.id, {
				id: n.id,
				label: n.label,
				shape: n.shape,
				x,
				y,
				width: d.w,
				height: d.h,
			});
			crossCursor += (horizontal ? d.h : d.w) + gapCross;
		}
		primaryCursor += layerThick + gapPrimary;
	}

	const totalPrimary = Math.max(120, primaryCursor - gapPrimary + (horizontal ? padX : padY));
	const totalCross = maxCross + (horizontal ? padY : padX) * 2;
	const width = horizontal ? totalPrimary : totalCross;
	const height = horizontal ? totalCross : totalPrimary;

	const svgSubgraphs: MermaidSvgSubgraph[] = [];
	for (const sg of subgraphs.values()) {
		const members = Array.from(sg.nodeIds)
			.map((id) => svgNodes.get(id))
			.filter((n): n is MermaidSvgNode => Boolean(n));
		if (members.length === 0) continue;
		const minX = Math.min(...members.map((m) => m.x)) - 14;
		const minY = Math.min(...members.map((m) => m.y)) - 26;
		const maxX = Math.max(...members.map((m) => m.x + m.width)) + 14;
		const maxY = Math.max(...members.map((m) => m.y + m.height)) + 14;
		svgSubgraphs.push({
			id: sg.id,
			label: sg.label,
			x: Math.max(6, minX),
			y: Math.max(6, minY),
			width: maxX - Math.max(6, minX),
			height: maxY - Math.max(6, minY),
		});
	}

	const svgEdges: MermaidSvgEdge[] = [];
	for (let idx = 0; idx < edges.length; idx++) {
		const e = edges[idx]!;
		const from = svgNodes.get(e.from);
		const to = svgNodes.get(e.to);
		if (!from || !to) continue;

		let x1: number;
		let y1: number;
		let x2: number;
		let y2: number;
		let dPath: string;

		if (e.from === e.to) {
			x1 = from.x + from.width;
			y1 = from.y + from.height / 2 - 6;
			x2 = from.x + from.width;
			y2 = from.y + from.height / 2 + 6;
			dPath = `M ${x1} ${y1} C ${x1 + 36} ${y1 - 20}, ${x2 + 36} ${y2 + 20}, ${x2} ${y2}`;
		} else if (horizontal) {
			const forward = to.x >= from.x;
			x1 = forward ? from.x + from.width : from.x;
			y1 = from.y + from.height / 2;
			x2 = forward ? to.x : to.x + to.width;
			y2 = to.y + to.height / 2;
			const midX = Math.round((x1 + x2) / 2);
			dPath = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
		} else {
			const forward = to.y >= from.y;
			x1 = from.x + from.width / 2;
			y1 = forward ? from.y + from.height : from.y;
			x2 = to.x + to.width / 2;
			y2 = forward ? to.y : to.y + to.height;
			const midY = Math.round((y1 + y2) / 2);
			dPath = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
		}

		svgEdges.push({
			id: `e_${idx}`,
			path: dPath,
			dashed: e.dashed,
			thick: e.thick,
			arrow: e.arrow,
			...(e.label
				? {
						label: e.label,
						labelX: Math.round((x1 + x2) / 2),
						labelY: Math.round((y1 + y2) / 2) - 4,
					}
				: {}),
		});
	}

	return {
		kind,
		width,
		height,
		subgraphs: svgSubgraphs,
		nodes: Array.from(svgNodes.values()),
		edges: svgEdges,
		lifelines: [],
		pieSlices: [],
	};
}

function parseSequenceDiagram(lines: string[]): MermaidParseResult {
	const participants: Array<{ id: string; label: string }> = [];
	const participantSet = new Set<string>();
	const messages: Array<{ from: string; to: string; label: string; dashed: boolean }> = [];

	const ensureParticipant = (id: string, label?: string) => {
		const cleanId = id.trim();
		if (!cleanId) return;
		if (!participantSet.has(cleanId)) {
			if (participants.length >= 24) return;
			participantSet.add(cleanId);
			participants.push({ id: cleanId, label: label?.trim() || cleanId });
		} else if (label?.trim()) {
			const existing = participants.find((p) => p.id === cleanId);
			if (existing) existing.label = label.trim();
		}
	};

	const msgRe =
		/^([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*:\s*(.*)$/;
	const partRe = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i;

	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		const pm = partRe.exec(line);
		if (pm) {
			ensureParticipant(pm[1]!, pm[2]);
			continue;
		}
		const mm = msgRe.exec(line);
		if (mm) {
			ensureParticipant(mm[1]!);
			ensureParticipant(mm[3]!);
			if (messages.length < MAX_MERMAID_EDGES) {
				messages.push({
					from: mm[1]!,
					to: mm[3]!,
					label: mm[4]!.trim(),
					dashed: mm[2]!.startsWith("--"),
				});
			}
		}
	}

	if (participants.length === 0) {
		return { ok: false, error: "未在 sequenceDiagram 中解析到参与者或消息。" };
	}

	const colWidth = 152;
	const boxHeight = 34;
	const topY = 20;
	const rowGap = 44;
	const padX = 24;
	const width = Math.max(260, participants.length * colWidth + padX * 2);
	const bodyStartY = topY + boxHeight + 28;
	const bottomY = bodyStartY + Math.max(1, messages.length) * rowGap + 18;
	const height = bottomY + 24;

	const xById = new Map<string, number>();
	const lifelines: MermaidSvgLifeline[] = participants.map((p, idx) => {
		const bw = Math.min(136, estimateTextWidth(p.label));
		const cx = padX + idx * colWidth + Math.round(colWidth / 2);
		xById.set(p.id, cx);
		return {
			id: p.id,
			label: p.label,
			x: cx,
			topY,
			bottomY,
			width: bw,
			height: boxHeight,
		};
	});

	const svgEdges: MermaidSvgEdge[] = messages.map((m, idx) => {
		const y = bodyStartY + idx * rowGap;
		const x1 = xById.get(m.from) ?? padX;
		const x2 = xById.get(m.to) ?? padX;
		const path =
			m.from === m.to
				? `M ${x1} ${y} L ${x1 + 38} ${y} L ${x1 + 38} ${y + 18} L ${x1 + 4} ${y + 18}`
				: `M ${x1} ${y} L ${x2} ${y}`;
		return {
			id: `seq_${idx}`,
			path,
			dashed: m.dashed,
			arrow: true,
			label: m.label,
			labelX: m.from === m.to ? x1 + 44 : Math.round((x1 + x2) / 2),
			labelY: y - 6,
		};
	});

	return {
		ok: true,
		scene: {
			kind: "sequence",
			width,
			height,
			subgraphs: [],
			nodes: [],
			edges: svgEdges,
			lifelines,
			pieSlices: [],
		},
	};
}

function parsePieDiagram(lines: string[]): MermaidParseResult {
	let title: string | undefined;
	const titleMatch = /^pie(?:\s+showData)?(?:\s+title\s+(.+))?$/i.exec(lines[0]!);
	if (titleMatch?.[1]) title = titleMatch[1].trim();

	const entries: Array<{ label: string; value: number }> = [];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		const tm = /^title\s+(.+)$/i.exec(line);
		if (tm) {
			title = tm[1]!.trim();
			continue;
		}
		const em = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line);
		if (em) {
			const val = Number.parseFloat(em[2]!);
			if (Number.isFinite(val) && val > 0) {
				entries.push({ label: em[1]!, value: val });
			}
		}
	}

	if (entries.length === 0) {
		return { ok: false, error: "未在 pie 图表中解析到有效数据项。" };
	}

	const total = entries.reduce((acc, e) => acc + e.value, 0);
	const cx = 120;
	const cy = title ? 136 : 112;
	const r = 82;
	let angle = -Math.PI / 2;

	const pieSlices: MermaidSvgPieSlice[] = entries.map((e, idx) => {
		const ratio = e.value / total;
		const sweep = ratio * Math.PI * 2;
		const startX = cx + r * Math.cos(angle);
		const startY = cy + r * Math.sin(angle);
		const endAngle = angle + sweep;
		const endX = cx + r * Math.cos(endAngle);
		const endY = cy + r * Math.sin(endAngle);
		const largeArc = sweep > Math.PI ? 1 : 0;
		const path =
			entries.length === 1
				? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
				: `M ${cx} ${cy} L ${startX.toFixed(2)} ${startY.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${endX.toFixed(2)} ${endY.toFixed(2)} Z`;
		angle = endAngle;
		return {
			label: e.label,
			value: e.value,
			percentage: Math.round(ratio * 1000) / 10,
			path,
			colorIndex: idx,
		};
	});

	const height = Math.max(cy + r + 24, (title ? 48 : 24) + entries.length * 24 + 24);
	return {
		ok: true,
		scene: {
			kind: "pie",
			...(title ? { title } : {}),
			width: 420,
			height,
			subgraphs: [],
			nodes: [],
			edges: [],
			lifelines: [],
			pieSlices,
			pieCenter: { cx, cy, r },
		},
	};
}

export function parseMermaidDiagram(source: string): MermaidParseResult {
	if (!source || !source.trim()) {
		return { ok: false, error: "Mermaid 图表内容为空。" };
	}
	if (source.length > MAX_MERMAID_SOURCE_CHARS) {
		return { ok: false, error: `Mermaid 源码超过长度上限（${MAX_MERMAID_SOURCE_CHARS} 字符）。` };
	}
	const lines = stripCommentsAndEmpty(source);
	if (lines.length === 0) {
		return { ok: false, error: "Mermaid 图表内容为空。" };
	}

	const first = lines[0]!;
	if (/^(?:flowchart|graph)\b/i.test(first)) {
		return parseFlowchart(lines);
	}
	if (/^sequenceDiagram\b/i.test(first)) {
		return parseSequenceDiagram(lines);
	}
	if (/^pie\b/i.test(first)) {
		return parsePieDiagram(lines);
	}
	if (/^stateDiagram(?:-v2)?\b/i.test(first)) {
		return parseStateDiagram(lines);
	}
	return {
		ok: false,
		error: `暂不支持此 Mermaid 图表类型（${first.slice(0, 40)}）；当前支持 flowchart / graph、sequenceDiagram、pie、stateDiagram。`,
	};
}
