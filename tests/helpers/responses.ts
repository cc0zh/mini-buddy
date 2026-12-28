import type { ServerResponse } from "node:http";

export function sse(res: ServerResponse, event: string, data: unknown) {
	res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function sendHttpError(res: ServerResponse, status: number, message: string) {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: { message, type: "invalid_request_error" } }));
}

interface ToolCall {
	id: string;
	name: string;
	args: Record<string, unknown>;
}

/** Only ordinary, completed Responses streams. Tests own unusual ordering and incomplete streams. */
export function responses(inputTokens = 10, outputTokens = 5, messageId = "msg_1") {
	function complete(res: ServerResponse, id: string) {
		const usage = {
			input_tokens: inputTokens,
			output_tokens: outputTokens,
			total_tokens: inputTokens + outputTokens,
		};
		sse(res, "response.completed", { type: "response.completed", response: { id, status: "completed", usage } });
		res.end();
	}

	function sendCalls(res: ServerResponse, calls: ToolCall[], id: string) {
		res.writeHead(200, { "content-type": "text/event-stream" });
		calls.forEach((call, output_index) => {
			const raw = JSON.stringify(call.args);
			const item = { id: `fc_${call.id}`, type: "function_call", call_id: call.id, name: call.name };
			sse(res, "response.output_item.added", {
				type: "response.output_item.added",
				output_index,
				item: { ...item, arguments: "", status: "in_progress" },
			});
			sse(res, "response.function_call_arguments.delta", {
				type: "response.function_call_arguments.delta",
				item_id: item.id,
				output_index,
				delta: raw,
			});
			sse(res, "response.output_item.done", {
				type: "response.output_item.done",
				output_index,
				item: { ...item, arguments: raw, status: "completed" },
			});
		});
		complete(res, id);
	}

	function sendCall(res: ServerResponse, callId: string, name: string, args: ToolCall["args"], id: string) {
		sendCalls(res, [{ id: callId, name, args }], id);
	}

	function sendText(res: ServerResponse, chunks: string | string[], id: string) {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const deltas = typeof chunks === "string" ? [chunks] : chunks;
		const item = { id: messageId, type: "message", role: "assistant" };
		sse(res, "response.output_item.added", {
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		});
		for (const delta of deltas) {
			sse(res, "response.output_text.delta", {
				type: "response.output_text.delta",
				item_id: messageId,
				output_index: 0,
				content_index: 0,
				delta,
			});
		}
		sse(res, "response.output_item.done", {
			type: "response.output_item.done",
			output_index: 0,
			item: {
				...item,
				status: "completed",
				content: [{ type: "output_text", text: deltas.join(""), annotations: [] }],
			},
		});
		complete(res, id);
	}
	return { sendCalls, sendCall, sendText };
}

export const { sendCalls, sendCall, sendText } = responses();
