import { parseArgs } from "node:util";
import { models, providerModels } from "./mock-server/index.mjs";
import { runSession } from "./scenarios/session.mjs";
import { report, simulatedHarness } from "./reports/index.mjs";

const { values } = parseArgs({
	options: {
		observe: { type: "boolean" },
		live: { type: "boolean" },
		model: { type: "string" },
		sessions: { type: "string", default: "1" },
		restarts: { type: "string", default: "3" },
		report: { type: "string" },
		help: { type: "boolean" },
	},
});
if (values.help) {
	console.log(
		"Usage: npm run test:replay:genstudio -- [--live] [--observe] [--model ID] [--sessions 1] [--restarts 3] [--report PATH]"
	);
	console.log(
		"Without --live only prints the plan. With --live uses GENSTUDIO_API_KEY for billable requests to cloud.infini-ai.com."
	);
	process.exit(0);
}
const supported = values.observe ? models : providerModels;
if (values.model && !supported.includes(values.model)) throw Error("Unsupported model");
const ids = values.model ? [values.model] : supported;
const sessions = Number(values.sessions),
	restarts = Number(values.restarts);
if (![sessions, restarts].every((n) => Number.isInteger(n) && n >= 1 && n <= 10))
	throw Error("Choose 1 to 10 sessions and restarts.");
if (values.observe) {
	if (!values.model || sessions !== 1) throw Error("--observe requires one --model and one session");
	if (!values.live)
		console.log("Dry run. With --live, confirm the VS Code Session Target (Copilot or Local) before testing.");
	else {
		if (!process.env.GENSTUDIO_API_KEY || !process.stdin.isTTY)
			throw Error("Manual observation requires an interactive shell and GENSTUDIO_API_KEY");
		const { observe } = await import("./observe.mjs");
		await observe(values.model, restarts, values.report);
	}
} else {
	console.log("Provider process restarts, synthetic host history and session hint. Not a Copilot UI session.");
	console.log(
		ids.join(", "),
		sessions,
		"session(s) each,",
		restarts,
		"restart(s),",
		ids.length * sessions * (4 + restarts),
		"planned API requests."
	);
	if (!values.live) {
		console.log("Dry run. Use --live to authorize real traffic.");
		process.exit(0);
	}
	if (!process.env.GENSTUDIO_API_KEY) throw Error("Set GENSTUDIO_API_KEY to authorize real traffic.");
	const results = [];
	for (const id of ids) {
		for (let s = 0; s < sessions; s++) results.push(await runSession({ id, live: true, restarts }));
	}
	await report("genstudio-provider", results, values.report, { harness: simulatedHarness });
}
