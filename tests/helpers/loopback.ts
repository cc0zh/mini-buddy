import type http from "node:http";
import { onTestFinished } from "vitest";
import { listenFetchLoopback } from "../../src/dev/loopback.ts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void | Promise<void>;

export async function startLoopback(handler: Handler) {
	const failures: unknown[] = [];
	const { server, baseUrl, close } = await listenFetchLoopback();
	onTestFinished(async () => {
		await close();
		// A failed assertion inside an HTTP handler must still fail the owning test.
		if (failures.length) throw new AggregateError(failures, "Loopback request failed");
	});
	server.on("request", (req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", async () => {
			try {
				await handler(req, res, Buffer.concat(chunks).toString("utf8"));
			} catch (error) {
				failures.push(error);
				if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
				if (!res.writableEnded) res.end(JSON.stringify({ error: { message: String(error) } }));
			}
		});
	});
	return { baseUrl, close };
}

export type JsonHandler<T = Record<string, any>> = (
	body: T,
	res: http.ServerResponse,
	index: number,
	raw: string,
) => void | Promise<void>;

export async function startJsonGateway<T = Record<string, any>>(handler: JsonHandler<T>) {
	const requests: T[] = [];
	const gateway = await startLoopback((_req, res, raw) => {
		const body = JSON.parse(raw || "{}") as T;
		const index = requests.push(body) - 1;
		return handler(body, res, index, raw);
	});
	return { ...gateway, requests };
}
