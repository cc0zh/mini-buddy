import { once } from "node:events";
import http from "node:http";

// Node Fetch rejects these ports even on loopback. Ports below 1024 are excluded separately.
const badPorts = new Set([
	1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

function closeServer(server: http.Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
		server.closeAllConnections();
	});
}

/** Keep rejected allocations bound until a usable port is reserved. No probe/rebind race. */
export async function listenFetchLoopback() {
	const skipped: http.Server[] = [];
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
			return { server, baseUrl: `http://127.0.0.1:${address.port}/v1`, close };
		}
		throw new Error("Unable to allocate a Fetch-allowed loopback port.");
	} finally {
		await Promise.all(skipped.map(closeServer));
	}
}
