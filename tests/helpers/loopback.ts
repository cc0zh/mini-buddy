import { once } from "node:events";
import http from "node:http";
import { onTestFinished } from "vitest";

// WHATWG Fetch forbidden ports in the Windows ephemeral range (see ab4a717).
const badPorts = new Set([
	1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

function closeServer(server: http.Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
		server.closeAllConnections();
	});
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void | Promise<void>;

/** Keep rejected allocations bound until a usable port is reserved. No probe/rebind race. */
export async function startLoopback(handler: Handler) {
	const skipped: http.Server[] = [];
	const failures: unknown[] = [];
	try {
		for (let i = 0; i < 32; i++) {
			const server = http.createServer();
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string" || address.port < 1024 || badPorts.has(address.port)) {
				skipped.push(server);
				continue;
			}
			let closing: Promise<void> | undefined;
			const close = () => {
				closing ??= closeServer(server);
				return closing;
			};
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
			return { baseUrl: `http://127.0.0.1:${address.port}/v1`, close };
		}
		throw new Error("Unable to allocate a Fetch-allowed loopback port.");
	} finally {
		await Promise.all(skipped.map(closeServer));
	}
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
