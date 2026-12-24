// Manual UI acceptance only. No GUI automation, private commands or host DB reads.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { listen, protocolFor, forward } from "./mock-server/index.mjs";
import { verifyHistory, readTurn, visibleReply } from "./wire-verifier/index.mjs";
import { report, simulatedHarness } from "./reports/index.mjs";

export async function observe(
	id,
	restarts,
	file,
	{ rl = createInterface({ input: process.stdin, output: process.stdout }), send = forward, log = console.log } = {}
) {
	const controller = new AbortController();
	rl.on("SIGINT", () => controller.abort());
	const ask = (text) => rl.question(text, { signal: controller.signal });
	let harness = send === forward ? "unknown" : simulatedHarness;
	const root = await mkdtemp(join(tmpdir(), "genstudio-observe-"));
	const project = join(root, "project"),
		profile = join(root, "profile"),
		user = join(profile, "User");
	const marks = Array.from({ length: 5 }, () => randomBytes(6).toString("hex"));

	const ledger = [],
		checks = [],
		auxiliary = [];
	const protocol = protocolFor(id);
	const result = {
		id,
		protocol,
		requestedRestarts: restarts,
		completedRestarts: 0,
		checks,
		auxiliary,
		complete: false,
	};
	let stage,
		active = 0;
	const server = await listen(
		async (path, raw, body, sessionId) => {
			const current = stage;
			const main = Boolean(body.tools?.length);
			if (!current || current.failure || path !== (protocol === "messages" ? "/v1/messages" : "/v1/chat/completions"))
				throw Error("Unexpected request");
			// Forward only tasks explicitly tagged by the operator. Background requests
			// without the synthetic identifier are counted but never sent upstream.
			if (!raw.includes(current.tag)) {
				if (!main) auxiliary.push({ step: current.name, skipped: "untagged" });
				throw Error("Missing test marker");
			}
			if (main && active) {
				current.failure = "Concurrent main requests";
				throw Error(current.failure);
			}
			if (main) active++;
			try {
				const row = { step: current.name };
				if (main) {
					Object.assign(row, verifyHistory(body.messages, protocol, ledger));
					if (current.requests++) row.step = "follow-up";
					checks.push(row);
					if (row.turnErrors) throw Error("Unexpected replay");
				} else auxiliary.push(row);
				const reply = await send(path, raw, sessionId);
				row.status = reply.status;
				if (row.status !== 200) throw Error("Non-200 response");
				if (main) {
					const entry = readTurn(reply.sse, protocol);
					ledger.push(entry);
					row.calls = entry.ids.length;
					current.calls += row.calls;
					const answer = visibleReply(reply.sse, protocol);
					current.recalled = marks.filter((mark) => answer.includes(mark)).length;
					row.recalled = current.recalled;
				}
				return reply.sse;
			} catch {
				if (main) current.failure = "Invalid replay, HTTP or SSE failure";
				throw Error("Observation failed");
			} finally {
				if (main) active--;
			}
		},
		[id]
	);
	const stagePrompt = async (name, prompt, count) => {
		stage = { name, requests: 0, calls: 0, recalled: 0, tag: randomBytes(8).toString("hex") };
		log("Send this in Agent using", id, "\n\nTest", stage.tag, prompt, "\n");
		for (;;) {
			const line = await ask("When the reply finishes, press Enter. Type stop to abort. ");
			if (line === "stop" || stage.failure) throw Error("Step interrupted");
			if (!active && stage.requests) break;
			log("No completed main request yet. Check the selected model, Agent and prompt tag.");
		}
		if ((name === "file" && !stage.calls) || (name !== "file" && stage.calls)) throw Error("Unexpected tool usage");
		if (count !== undefined && stage.recalled !== count) throw Error("Marker recall failed");
		stage = undefined;
	};
	try {
		await Promise.all([mkdir(project), mkdir(user, { recursive: true })]);
		for (const [i, mark] of marks.entries())
			await writeFile(join(project, "part" + (i + 1) + ".txt"), "Fixture marker " + mark + "\n", { mode: 0o600 });
		const base = server.baseUrl;
		await writeFile(
			join(user, "settings.json"),
			JSON.stringify({
				"telemetry.telemetryLevel": "off",
				"update.mode": "none",
				"extensions.autoUpdate": false,
				"chat.agentHost.byokModels.enabled": true,
				"chat.sessionSync.enabled": false,
				"genstudio.baseUrl": base + "/v1",
				"genstudio.anthropic.baseUrl": base,
				"genstudio.modelDiscoveryUrl": base + "/v1/models",
			})
		);
		await writeFile(
			join(user, "chatLanguageModels.json"),
			JSON.stringify([{ vendor: "infiniai", name: "ReplayTest", apiKey: server.apiKey }]),
			{ mode: 0o600 }
		);
		log("Open only the generated test workspace. Never use a normal window. Tagged requests go to GenStudio.");
		log(
			'code --user-data-dir "' +
				profile +
				'" --extensions-dir "' +
				join(root, "extensions") +
				'" --extensionDevelopmentPath "' +
				fileURLToPath(new URL("../../", import.meta.url)) +
				'" "' +
				project +
				'"'
		);
		log("Use the ReplayTest group. Do not enter your real key or open personal files.");
		// Model traffic alone cannot identify which harness the operator selected.
		if (send === forward) {
			log("Start a new chat. Select Copilot for the regression baseline or Local for a separate comparison.");
			while (harness === "unknown") {
				const target = (await ask("Confirm Session Target (Copilot, Local, or stop): ")).trim().toLowerCase();
				if (target === "stop") throw Error("Observation canceled");
				if (target === "copilot") harness = "Copilot";
				if (target === "local") harness = "Local";
			}
			log("Keep Session Target set to", harness, "after each restart and in the fresh chat.");
		}
		await stagePrompt("ordinary", "What is 23 times 17? Give only the integer. No tools.");
		await stagePrompt("ordinary", "Add two to your answer. Use no tools.");
		const read = (i) => stagePrompt("file", "Read part" + i + ".txt with the file tool. Return only its marker.");
		for (let i = 1; i <= 4; i++) await read(i);
		const recall = "Without tools, list only the exact markers already read in this session.";
		await stagePrompt("check", recall, 4);
		for (let i = 1; i <= restarts; i++) {
			log("Fully quit the isolated application, run the same command and reopen the original chat.");
			await stagePrompt("resume", recall, i === 1 ? 4 : 5);
			result.completedRestarts++;
			if (i === 1) await read(5);
		}
		log("Start a fresh chat in the isolated workspace.");
		ledger.length = 0;
		await stagePrompt("new", "Reply only READY. No tools.", 0);
		result.complete = true;
	} catch {
		result.error = "Observation interrupted, unexpected tool or recall, or wire failure";
	} finally {
		server.close();
		if (!rl.closed && !controller.signal.aborted)
			await ask("Close the isolated application, then press Enter to delete this test profile. ").catch(() => {});
		rl.close();
		await rm(root, { recursive: true, force: true });
		const mode =
			send === forward ? `manual-${harness.toLowerCase()}-operator-attested-restarts` : "synthetic-observer-fixture";
		await report(mode, [result], file, { harness });
	}
}
