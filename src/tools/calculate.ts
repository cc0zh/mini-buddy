import { obj, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";

export const DEFAULT_MAX_EXPRESSION_LENGTH = 256;
export const DEFAULT_MAX_TOKENS = 128;
export const DEFAULT_MAX_DEPTH = 32;
export const DEFAULT_MAX_OPERATIONS = 128;
export const DEFAULT_MAX_EXPONENT = 1000;

export interface CalculateLimits {
	maxExpressionLength?: number;
	maxTokens?: number;
	maxDepth?: number;
	maxOperations?: number;
	maxExponent?: number;
}

export interface CalculateDetails {
	ok: boolean;
	expression: string;
	value?: number;
	code?:
		| "INVALID_INPUT"
		| "EXPRESSION_TOO_LONG"
		| "TOO_MANY_TOKENS"
		| "MAX_DEPTH_EXCEEDED"
		| "TOO_MANY_OPERATIONS"
		| "EXPONENT_OUT_OF_BOUNDS"
		| "DIVISION_BY_ZERO"
		| "NON_FINITE_RESULT"
		| "SYNTAX_ERROR"
		| "ABORTED";
}

type Token =
	| { type: "number"; value: number; raw: string }
	| { type: "op"; value: "+" | "-" | "*" | "/" | "%" | "^" }
	| { type: "lparen" }
	| { type: "rparen" };

function buildCalculateParameters(maxExpressionLength: number) {
	return obj({
		expression: str({
			minLength: 1,
			maxLength: maxExpressionLength,
			description:
				"Restricted arithmetic expression using base-10 numbers, whitespace, parentheses (), and binary/unary operators + - * / % ^ (IEEE 754 double precision). No variables, functions, or code execution.",
		}),
	});
}

type CalculateParametersSchema = ReturnType<typeof buildCalculateParameters>;

class CalcError extends Error {
	readonly code: NonNullable<CalculateDetails["code"]>;

	constructor(code: NonNullable<CalculateDetails["code"]>, message: string) {
		super(message);
		this.name = "CalcError";
		this.code = code;
	}
}

function normalizePositiveLimit(value: number | undefined, fallback: number, name: string): number {
	const resolved = value ?? fallback;
	if (!Number.isSafeInteger(resolved) || resolved <= 0) {
		throw new Error(`Invalid calculate limit ${name}: expected a positive safe integer.`);
	}
	return resolved;
}

function isDigit(ch: string): boolean {
	return ch >= "0" && ch <= "9";
}

function tokenize(expression: string, maxTokens: number): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	const n = expression.length;

	while (i < n) {
		const ch = expression[i];
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
			i++;
			continue;
		}
		if (tokens.length >= maxTokens) {
			throw new CalcError("TOO_MANY_TOKENS", `Expression exceeds maximum token limit (${maxTokens}).`);
		}
		if (ch === "(") {
			tokens.push({ type: "lparen" });
			i++;
			continue;
		}
		if (ch === ")") {
			tokens.push({ type: "rparen" });
			i++;
			continue;
		}
		if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
			tokens.push({ type: "op", value: ch });
			i++;
			continue;
		}
		if (isDigit(ch) || ch === ".") {
			const start = i;
			let sawDigits = false;
			while (i < n && isDigit(expression[i])) {
				sawDigits = true;
				i++;
			}
			if (i < n && expression[i] === ".") {
				i++;
				while (i < n && isDigit(expression[i])) {
					sawDigits = true;
					i++;
				}
			}
			if (!sawDigits) {
				throw new CalcError("SYNTAX_ERROR", `Invalid number literal at position ${start}.`);
			}
			// Reject second decimal point like "1.2.3".
			if (i < n && expression[i] === ".") {
				throw new CalcError("SYNTAX_ERROR", `Unexpected "." in number literal at position ${i}.`);
			}
			// Optional base-10 scientific exponent (e.g. 1e5, 2.5E-3).
			if (i < n && (expression[i] === "e" || expression[i] === "E")) {
				const expStart = i;
				i++;
				if (i < n && (expression[i] === "+" || expression[i] === "-")) {
					i++;
				}
				let sawExpDigits = false;
				while (i < n && isDigit(expression[i])) {
					sawExpDigits = true;
					i++;
				}
				if (!sawExpDigits) {
					throw new CalcError("SYNTAX_ERROR", `Invalid exponent in number literal at position ${expStart}.`);
				}
			}
			// Reject immediately following identifier chars (e.g. "0x10", "12abc", "1e2x").
			if (i < n && /[a-zA-Z_$]/.test(expression[i])) {
				throw new CalcError("SYNTAX_ERROR", `Unsupported suffix or literal at position ${i}.`);
			}
			const raw = expression.slice(start, i);
			const value = Number(raw);
			if (!Number.isFinite(value)) {
				throw new CalcError("NON_FINITE_RESULT", `Number literal "${raw}" is not finite.`);
			}
			tokens.push({ type: "number", value: Object.is(value, -0) ? 0 : value, raw });
			continue;
		}
		throw new CalcError("SYNTAX_ERROR", `Disallowed character "${ch}" at position ${i}.`);
	}

	return tokens;
}

function assertFinite(value: number): number {
	if (!Number.isFinite(value)) {
		throw new CalcError(
			"NON_FINITE_RESULT",
			"Calculation produced a non-finite value (overflow or undefined result).",
		);
	}
	return Object.is(value, -0) ? 0 : value;
}

/**
 * Parse and evaluate a restricted basic arithmetic expression without eval/Function/vm.
 */
export function evaluateArithmetic(expression: string, limits?: CalculateLimits): number {
	const maxExpressionLength = normalizePositiveLimit(
		limits?.maxExpressionLength,
		DEFAULT_MAX_EXPRESSION_LENGTH,
		"maxExpressionLength",
	);
	const maxTokens = normalizePositiveLimit(limits?.maxTokens, DEFAULT_MAX_TOKENS, "maxTokens");
	const maxDepth = normalizePositiveLimit(limits?.maxDepth, DEFAULT_MAX_DEPTH, "maxDepth");
	const maxOperations = normalizePositiveLimit(limits?.maxOperations, DEFAULT_MAX_OPERATIONS, "maxOperations");
	const maxExponent = normalizePositiveLimit(limits?.maxExponent, DEFAULT_MAX_EXPONENT, "maxExponent");

	if (typeof expression !== "string") {
		throw new CalcError("INVALID_INPUT", "Expression must be a string.");
	}
	if (expression.length > maxExpressionLength) {
		throw new CalcError(
			"EXPRESSION_TOO_LONG",
			`Expression exceeds maximum length (${maxExpressionLength} characters).`,
		);
	}
	if (expression.trim().length === 0) {
		throw new CalcError("INVALID_INPUT", "Expression must not be empty or whitespace-only.");
	}

	const tokens = tokenize(expression, maxTokens);
	let pos = 0;
	let operations = 0;
	let depth = 0;

	const countOp = () => {
		operations++;
		if (operations > maxOperations) {
			throw new CalcError("TOO_MANY_OPERATIONS", `Expression exceeds maximum operation limit (${maxOperations}).`);
		}
	};

	const enterDepth = () => {
		depth++;
		if (depth > maxDepth) {
			throw new CalcError("MAX_DEPTH_EXCEEDED", `Expression exceeds maximum nesting depth (${maxDepth}).`);
		}
	};

	const leaveDepth = () => {
		depth--;
	};

	const peek = (): Token | undefined => tokens[pos];

	const parseExpression = (): number => {
		let left = parseTerm();
		while (true) {
			const tok = peek();
			if (!tok || tok.type !== "op" || (tok.value !== "+" && tok.value !== "-")) {
				break;
			}
			pos++;
			const right = parseTerm();
			countOp();
			left = assertFinite(tok.value === "+" ? left + right : left - right);
		}
		return left;
	};

	const parseTerm = (): number => {
		let left = parseUnary();
		while (true) {
			const tok = peek();
			if (!tok || tok.type !== "op" || (tok.value !== "*" && tok.value !== "/" && tok.value !== "%")) {
				break;
			}
			pos++;
			const right = parseUnary();
			countOp();
			if (tok.value === "*") {
				left = assertFinite(left * right);
			} else if (tok.value === "/") {
				if (right === 0) {
					throw new CalcError("DIVISION_BY_ZERO", "Division by zero is not allowed.");
				}
				left = assertFinite(left / right);
			} else {
				if (right === 0) {
					throw new CalcError("DIVISION_BY_ZERO", "Modulo by zero is not allowed.");
				}
				left = assertFinite(left % right);
			}
		}
		return left;
	};

	// Standard mathematical precedence: -2^2 === -(2^2) === -4, 2^-3 === 0.125, 2^3^2 === 512.
	const parseUnary = (): number => {
		const tok = peek();
		if (tok?.type === "op" && (tok.value === "+" || tok.value === "-")) {
			enterDepth();
			try {
				pos++;
				const operand = parseUnary();
				if (tok.value === "-") {
					countOp();
					return assertFinite(-operand);
				}
				return assertFinite(operand);
			} finally {
				leaveDepth();
			}
		}
		return parsePower();
	};

	const parsePower = (): number => {
		const base = parsePrimary();
		const tok = peek();
		if (tok?.type === "op" && tok.value === "^") {
			enterDepth();
			try {
				pos++;
				const exponent = parseUnary();
				countOp();
				if (Math.abs(exponent) > maxExponent) {
					throw new CalcError(
						"EXPONENT_OUT_OF_BOUNDS",
						`Exponent magnitude exceeds maximum allowed value (${maxExponent}).`,
					);
				}
				if (base === 0 && exponent < 0) {
					throw new CalcError("DIVISION_BY_ZERO", "Zero cannot be raised to a negative power.");
				}
				const result = base ** exponent;
				return assertFinite(result);
			} finally {
				leaveDepth();
			}
		}
		return base;
	};

	const parsePrimary = (): number => {
		const tok = peek();
		if (!tok) {
			throw new CalcError("SYNTAX_ERROR", "Unexpected end of expression.");
		}
		if (tok.type === "number") {
			pos++;
			return tok.value;
		}
		if (tok.type === "lparen") {
			enterDepth();
			try {
				pos++;
				const value = parseExpression();
				const closing = peek();
				if (!closing || closing.type !== "rparen") {
					throw new CalcError("SYNTAX_ERROR", 'Missing closing parenthesis ")".');
				}
				pos++;
				return value;
			} finally {
				leaveDepth();
			}
		}
		throw new CalcError("SYNTAX_ERROR", `Unexpected token at position ${pos}.`);
	};

	const result = parseExpression();
	if (pos < tokens.length) {
		throw new CalcError("SYNTAX_ERROR", `Unexpected trailing token at position ${pos}.`);
	}
	return assertFinite(result);
}

/**
 * Create the restricted arithmetic `calculate` tool.
 */
export function createCalculateTool(limits?: CalculateLimits): AgentTool<CalculateParametersSchema, CalculateDetails> {
	const maxExpressionLength = normalizePositiveLimit(
		limits?.maxExpressionLength,
		DEFAULT_MAX_EXPRESSION_LENGTH,
		"maxExpressionLength",
	);
	const resolvedLimits: CalculateLimits = {
		...limits,
		maxExpressionLength,
	};
	const parameters = buildCalculateParameters(maxExpressionLength);

	return {
		name: "calculate",
		label: "Calculate",
		description:
			"Evaluate a restricted basic arithmetic expression (+ - * / % ^ and parentheses, IEEE 754 double precision). Rejects variables, functions, code execution, division by zero, non-finite values, and oversized inputs.",
		parameters,
		replay: "safe",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<CalculateDetails>> {
			const expr = typeof params.expression === "string" ? params.expression : "";
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "Error (ABORTED): Operation aborted." }],
					details: { ok: false, expression: expr, code: "ABORTED" },
					isError: true,
				};
			}
			try {
				const value = evaluateArithmetic(expr, resolvedLimits);
				return {
					content: [{ type: "text", text: String(value) }],
					details: { ok: true, expression: expr, value },
				};
			} catch (err) {
				const code = err instanceof CalcError ? err.code : "SYNTAX_ERROR";
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Error (${code}): ${message}` }],
					details: { ok: false, expression: expr, code },
					isError: true,
				};
			}
		},
	};
}
