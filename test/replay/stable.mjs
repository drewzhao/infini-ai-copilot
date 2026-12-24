// Local, headed Stable host test. No personal profiles, CDP, proposed APIs,
// Copilot sign-in, or GenStudio traffic. Launch without test-electron's sandbox flags.
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listen, models, protocolFor } from "./mock-server/index.mjs";
import { chatFixture } from "./fixtures/chat-completions/index.mjs";
import { messagesFixture } from "./fixtures/messages/index.mjs";
import { verifyHistory, readTurn } from "./wire-verifier/index.mjs";
import { report } from "./reports/index.mjs";

const { values } = parseArgs({
	options: {
		executable: { type: "string" },
		"require-registry": { type: "boolean" },
		version: { type: "string", default: "installed" },
		restarts: { type: "string", default: "3" },
		report: { type: "string" },
		help: { type: "boolean" },
	},
});
if (values.help) {
	console.log(
		"Usage: npm run test:replay:stable -- [--version installed|minimum|latest|insiders|x.y.z] [--executable /path/to/Code] [--require-registry] [--restarts 3] [--report PATH]"
	);
	console.log(
		"Launches isolated headed VS Code windows. Explicit version selections may download VS Code. No GenStudio calls."
	);
	process.exit(0);
}
const restarts = Number(values.restarts);
if (!Number.isInteger(restarts) || restarts < 1 || restarts > 10) throw Error("Choose 1 to 10 restarts");
const root = fileURLToPath(new URL("../../", import.meta.url));
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const version = { minimum: pkg.engines.vscode.slice(1), latest: "stable" }[values.version] ?? values.version;
if (!/^(?:installed|insiders|stable|1\.\d+\.\d+)$/.test(version)) throw Error("Unsupported version selector");
let executable =
	values.executable ??
	(version === "installed"
		? process.platform === "darwin"
			? ["Code", "Electron"]
					.map((file) => "/Applications/Visual Studio Code.app/Contents/MacOS/" + file)
					.find(existsSync)
			: undefined
		: await downloadAndUnzipVSCode({ version }));
// Some test-electron releases still return the pre-rename Electron binary.
if (!values.executable && executable && process.platform === "darwin" && !existsSync(executable)) {
	executable = ["Code", "Code - Insiders"].map((name) => join(dirname(executable), name)).find(existsSync);
}
if (!executable || !existsSync(executable)) throw Error("Supply --executable with the installed Code executable");
const folder = await mkdtemp(join(tmpdir(), "genstudio-host-"));
const profile = join(folder, "profile"),
	user = join(profile, "User"),
	workspace = join(folder, "workspace");
const records = models.map((id) => ({
	id,
	protocol: protocolFor(id),
	requestedRestarts: restarts,
	completedRestarts: 0,
	checks: [],
}));
const histories = new Map(models.map((id) => [id, []]));
let round = 0;
const server = await listen(async (path, raw, body) => {
	const row = records.find((r) => r.id === body.model);
	const ledger = histories.get(row.id);
	const step = ["ordinary", "call", "result"][ledger.length] ?? "resume";
	if (path !== (row.protocol === "chat" ? "/v1/chat/completions" : "/v1/messages") || ledger.length >= 3 + round)
		throw Error("Unexpected path or retry");
	row.checks.push({ step, ...verifyHistory(body.messages, row.protocol, ledger) });
	const fixture = row.protocol === "chat" ? chatFixture : messagesFixture;
	const sse = fixture({
		turn: ledger.length + 1,
		tool: step === "call",
		answer: step === "ordinary" ? "681" : "local-marker",
	});
	ledger.push(readTurn(sse, row.protocol));
	return sse;
});
const secret = randomBytes(32).toString("base64");
const versions = [],
	paths = [],
	storage = [],
	pids = new Set();
async function launch() {
	const resultFile = join(folder, "round-" + round + ".json");
	const args = [
		"--user-data-dir=" + profile,
		"--extensions-dir=" + join(folder, "extensions"),
		"--disable-updates",
		"--skip-welcome",
		"--skip-release-notes",
		"--disable-workspace-trust",
		"--extensionDevelopmentPath=" + root,
		"--extensionTestsPath=" + join(root, "test/replay/host.cjs"),
		workspace,
	];
	const env = Object.fromEntries(
		[
			"PATH",
			"HOME",
			"USER",
			"LANG",
			"TMPDIR",
			"TMP",
			"TEMP",
			"SystemRoot",
			"LOCALAPPDATA",
			"APPDATA",
			"DISPLAY",
			"WAYLAND_DISPLAY",
			"XDG_RUNTIME_DIR",
			"DBUS_SESSION_BUS_ADDRESS",
		]
			.filter((name) => process.env[name])
			.map((name) => [name, process.env[name]])
	);
	env.GENSTUDIO_REPLAY_HOST = JSON.stringify({
		ids: models,
		round,
		resultFile,
		apiKey: server.apiKey,
		cacheRoot: join(folder, "synthetic-store"),
		secret,
	});
	await new Promise((resolve, reject) => {
		const child = spawn(executable, args, { env, stdio: "ignore", timeout: 120000 });
		child.on("error", reject);
		child.on("exit", (code) => (code === 0 ? resolve() : reject(Error("VS Code host exited with " + code))));
	});
	const result = JSON.parse(await readFile(resultFile, "utf8"));
	if (pids.has(result.pid)) throw Error("Extension host did not restart");
	if (version.startsWith("1.") && result.version !== version) throw Error("Host version mismatch");
	if (values["require-registry"] && result.path !== "registry")
		throw Error("Model picker unavailable in this test host");
	pids.add(result.pid);
	versions.push(result.version);
	paths.push(result.path);
	storage.push({ ...result.diagnostics, cacheRoot: undefined });
	console.log("Host", result.version, storage.at(-1));
	for (const row of records) {
		if (row.checks.length !== 3 + round) throw Error("Incomplete host scenario");
		row.completedRestarts = round;
	}
}
try {
	await Promise.all([mkdir(user, { recursive: true }), mkdir(workspace)]);
	await writeFile(
		join(user, "settings.json"),
		JSON.stringify({
			"telemetry.telemetryLevel": "off",
			"genstudio.baseUrl": server.baseUrl + "/v1",
			"genstudio.anthropic.baseUrl": server.baseUrl,
			"genstudio.modelDiscoveryUrl": server.baseUrl + "/v1/models",
		})
	);
	await writeFile(
		join(user, "chatLanguageModels.json"),
		JSON.stringify([{ name: "ReplayTest", vendor: "infiniai", apiKey: server.apiKey }]),
		{ mode: 0o600 }
	);
	for (; round <= restarts; round++) await launch();
	for (const row of records) row.complete = row.checks.every((c) => !c.turnErrors);
} finally {
	server.close();
	await rm(folder, { recursive: true, force: true });
	await report("stable-synthetic-host", records, values.report, {
		harness: "none", // A test caller invokes the model registry or provider directly.
		vscode: versions[0],
		launches: versions.length,
		requested: values.version,
		paths,
		storage,
	});
}
