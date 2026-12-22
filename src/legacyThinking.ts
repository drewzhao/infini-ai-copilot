import { createHash } from "node:crypto";
import type { Memento } from "vscode";
import { shouldDisableThinking } from "./thinkingMode";

// The literal default exposed before 0.7.0. Future safety rules must not turn
// a newer, intentional genstudio override into an upgrade candidate.
const formerDefault = ["mimo-v2-pro", "mimo-v2.5-pro", "mimo-v2.5", "mimo-v2-omni", "mimo-v2-flash", "deepseek-v4*"];
const stateKey = "genstudio.legacyThinking.v1";
type Scope = "workspaceFolder" | "workspace" | "global";
type Values = Partial<Record<`${Scope}Value`, unknown>>;
type Decision = { key: string; restored: string[] };

// Preserve the original namespace for diagnostics. As in brandConfiguration,
// the most specific explicit array wins, including an empty override.
function resolveRule(current?: Values, legacy?: Values) {
	for (const scope of ["workspaceFolder", "workspace", "global"] as const) {
		const field = `${scope}Value` as const;
		const useLegacy = current?.[field] === undefined;
		const patterns = useLegacy ? legacy?.[field] : current?.[field];
		if (patterns === undefined) continue;
		if (!Array.isArray(patterns) || !patterns.every((value) => typeof value === "string")) return;
		const source = useLegacy ? "infiniai.disableThinkingForModels" : "genstudio.disableThinkingForModels";
		const canReview = scope === "global" && (useLegacy || JSON.stringify(patterns) === JSON.stringify(formerDefault));
		const key = canReview
			? createHash("sha256")
					.update(JSON.stringify([source, patterns]))
					.digest("hex")
			: undefined;
		return { scope, source, patterns, key } as const;
	}
}

interface ReviewHost {
	inspect(brand: "infiniai" | "genstudio"): Values | undefined;
	confirm(source: string, models: readonly string[]): Promise<boolean>;
	restored(): void;
	failed(): void;
}

export class LegacyThinking {
	private rule: ReturnType<typeof resolveRule>;
	private prompted?: string;

	constructor(
		private readonly state: Pick<Memento, "get" | "update">,
		private readonly host: ReviewHost
	) {
		this.reload();
	}

	reload() {
		this.rule = resolveRule(this.host.inspect("genstudio"), this.host.inspect("infiniai"));
	}

	private match(id: string) {
		return this.rule && shouldDisableThinking(id, this.rule.patterns) ? this.rule : undefined;
	}

	source(id: string) {
		return this.match(id)?.source;
	}

	scope(id: string) {
		return this.match(id)?.scope;
	}

	pattern(id: string): string | undefined {
		return this.rule?.patterns.find((pattern) => shouldDisableThinking(id, [pattern]));
	}

	private decision() {
		if (!this.rule?.key) return;
		const saved = this.state.get<Decision>(stateKey);
		if (saved?.key === this.rule.key && Array.isArray(saved.restored)) return saved;
	}

	restoredModels(): string[] {
		return this.decision()?.restored ?? [];
	}

	isRestored(id: string) {
		return this.restoredModels().includes(id);
	}

	// Only the provider knows which visible, supported routes would benefit.
	// Save the exact preview, never the wildcard or later discoveries.
	async review(visibleConflicts: readonly string[]) {
		const rule = this.rule;
		if (!rule?.key || this.prompted === rule.key || this.decision()) return;
		const models = [...new Set(visibleConflicts)].filter((id) => this.match(id)).sort();
		if (!models.length) return;
		this.prompted = rule.key;
		try {
			const restore = await this.host.confirm(rule.source, models);
			// A new setting or a decision from another window supersedes this preview.
			if (this.rule?.key !== rule.key || this.decision()) return;
			await this.state.update(stateKey, { key: rule.key, restored: restore ? models : [] });
			if (restore && this.rule?.key === rule.key) this.host.restored();
		} catch {
			this.host.failed();
		}
	}
}
