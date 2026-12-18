import { randomUUID } from "crypto";
import { mkdir, readdir, rename, rm, rmdir, writeFile } from "fs/promises";
import { join } from "path";
import { setTimeout as sleep } from "timers/promises";

function hasCode(error: unknown, ...codes: string[]): boolean {
	return codes.includes((error as NodeJS.ErrnoException).code ?? "");
}

// The lock is published as a populated directory by atomic rename. When a
// process dies, only its unique marker can be unlinked. A racing new owner's
// nonempty directory can never be removed by an old owner or another waiter.
async function release(lock: string, owner: string): Promise<void> {
	await rm(join(lock, owner), { force: true });
	try {
		await rmdir(lock);
	} catch (error) {
		if (!hasCode(error, "ENOENT", "ENOTEMPTY", "EEXIST")) throw error;
	}
}

async function reclaimDeadOwner(lock: string): Promise<void> {
	const owners = await readdir(lock).catch(() => []);
	if (owners.length !== 1) return;
	const match = /^(\d+)-[a-f0-9-]{36}$/.exec(owners[0]);
	if (!match) return;
	try {
		process.kill(Number(match[1]), 0);
	} catch (error) {
		if (hasCode(error, "ESRCH")) await release(lock, owners[0]);
	}
}

/** One short local critical section per disk mutation across extension hosts. */
export async function withReplayLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
	await mkdir(root, { recursive: true, mode: 0o700 });
	const lock = join(root, ".thinking-replay.lock");
	const owner = `${process.pid}-${randomUUID()}`;
	const stage = lock + "." + owner;
	await mkdir(stage, { mode: 0o700 });
	try {
		await writeFile(join(stage, owner), "", { flag: "wx", mode: 0o600 });
		const deadline = Date.now() + 5000;
		for (;;) {
			try {
				await rename(stage, lock);
				break;
			} catch (error) {
				if (!hasCode(error, "ENOTEMPTY", "EEXIST", "EPERM", "EACCES") || Date.now() >= deadline) throw error;
				await reclaimDeadOwner(lock);
				await sleep(10);
			}
		}
	} catch (error) {
		await rm(stage, { recursive: true, force: true });
		throw error;
	}
	try {
		return await operation();
	} finally {
		await release(lock, owner);
	}
}
