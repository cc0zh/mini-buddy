import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class RuntimeBusyError extends Error {
	public readonly holderPid?: number;
	public readonly lockPath: string;

	constructor(message: string, lockPath: string, holderPid?: number) {
		super(message);
		this.name = "RuntimeBusyError";
		this.lockPath = lockPath;
		this.holderPid = holderPid;
	}
}

interface LockPayload {
	pid: number;
	token: string;
	startedAt: number;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// EPERM means the process exists but belongs to another privilege boundary.
		return code === "EPERM";
	}
}

function readLock(lockPath: string): LockPayload | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockPayload>;
		if (typeof parsed.pid === "number" && typeof parsed.token === "string") {
			return { pid: parsed.pid, token: parsed.token, startedAt: Number(parsed.startedAt ?? 0) };
		}
	} catch {
		// Unreadable or disappearing lock file.
	}
	return undefined;
}

export interface OwnerLockHandle {
	release(): void;
}

const FRESH_EMPTY_LOCK_GRACE_MS = 500;
const HARDLINK_UNSUPPORTED_CODES = new Set(["EPERM", "EXDEV", "ENOTSUP", "ENOSYS", "EROFS"]);

function tryClaimLockAtomically(lockPath: string, token: string, payload: string): void {
	const tmpPath = `${lockPath}.${process.pid}.${token}.tmp`;
	fs.writeFileSync(tmpPath, payload, { encoding: "utf8", flag: "wx" });
	try {
		fs.linkSync(tmpPath, lockPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code && HARDLINK_UNSUPPORTED_CODES.has(code)) {
			// Fallback for filesystems where hardlinks are not supported.
			const fd = fs.openSync(lockPath, "wx");
			try {
				fs.writeFileSync(fd, payload, "utf8");
			} finally {
				fs.closeSync(fd);
			}
			return;
		}
		throw err;
	} finally {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// Temp file already cleaned up.
		}
	}
}

function isFreshEmptyLockFile(lockPath: string): boolean {
	try {
		const stat = fs.statSync(lockPath);
		return stat.size === 0 && Date.now() - stat.mtimeMs < FRESH_EMPTY_LOCK_GRACE_MS;
	} catch {
		return false;
	}
}

/**
 * Simple single-owner advisory lock file (`${dbPath}.lock`) using atomic temp-file + `linkSync`
 * (with `O_CREAT | O_EXCL` + mtime grace fallback if hardlinks are unsupported).
 * Prevents a second Runtime process from marking an active owner's `running` tasks `interrupted`.
 * Automatically reclaims stale locks left by dead PIDs (e.g. after SIGKILL).
 */
export function acquireOwnerLock(dbPath: string): OwnerLockHandle {
	if (dbPath === ":memory:") {
		return { release: () => {} };
	}
	const resolved = path.resolve(dbPath);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	const lockPath = `${resolved}.lock`;
	const token = randomUUID();
	const payload = JSON.stringify({ pid: process.pid, token, startedAt: Date.now() } satisfies LockPayload);

	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			tryClaimLockAtomically(lockPath, token, payload);
			let released = false;
			return {
				release: () => {
					if (released) return;
					released = true;
					const current = readLock(lockPath);
					if (current && current.token === token) {
						try {
							fs.unlinkSync(lockPath);
						} catch {
							// Already removed.
						}
					}
				},
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			const existing = readLock(lockPath);
			if (existing && isProcessAlive(existing.pid)) {
				throw new RuntimeBusyError(
					`Runtime database is already owned by active process pid=${existing.pid}. Open with { readOnly: true } to inspect safely.`,
					lockPath,
					existing.pid,
				);
			}
			if (!existing && isFreshEmptyLockFile(lockPath)) {
				throw new RuntimeBusyError(
					`Runtime database lock at ${lockPath} is currently being initialized by another process. Open with { readOnly: true } to inspect safely.`,
					lockPath,
				);
			}
			// Stale lock left by a crashed process: remove once and retry acquisition.
			try {
				fs.unlinkSync(lockPath);
			} catch (unlinkErr) {
				if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
					throw new RuntimeBusyError(
						`Unable to clear stale Runtime lock at ${lockPath}.`,
						lockPath,
						existing?.pid,
					);
				}
			}
		}
	}

	throw new RuntimeBusyError(
		`Runtime database lock contention at ${lockPath}. Open with { readOnly: true } to inspect safely.`,
		lockPath,
	);
}
