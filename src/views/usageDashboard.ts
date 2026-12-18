import * as vscode from "vscode";

import { ChatUsageEvent, GenStudioChatModelProvider } from "../provider";
import { summarizeUsage, type RoutedUsage } from "../usageMetrics";

const STATE_KEY = "infiniai.usageRecords.v1";
const MAX_RECORDS = 10000;

interface UsageRecord extends RoutedUsage {
	readonly ts: number;
	readonly modelId: string;
	readonly totalInput?: boolean;
}

function csvLabel(label: string): string {
	const safe = /^\s*[=+@-]/.test(label) ? "'" + label : label;
	return /[,"\n\r]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

export class GenStudioUsageDashboardProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = "infiniai.usageView";

	private _view?: vscode.WebviewView;
	private readonly _disposables: vscode.Disposable[] = [];
	private _records: UsageRecord[];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: GenStudioChatModelProvider
	) {
		this._records = this.loadRecords();
		this._disposables.push(
			provider.onDidConsumeUsage((event) => this.handleUsage(event)),
			vscode.window.onDidChangeActiveColorTheme(() => this.postRender())
		);
	}

	dispose(): void {
		for (const d of this._disposables) {
			d.dispose();
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this._view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [],
		};
		webviewView.webview.html = this.renderHtml(webviewView.webview);

		webviewView.webview.onDidReceiveMessage((message) => this.handleMessage(message), undefined, this._disposables);

		webviewView.onDidDispose(
			() => {
				this._view = undefined;
			},
			undefined,
			this._disposables
		);

		this.postRender();
	}

	private handleUsage(event: ChatUsageEvent): void {
		this._records.push({
			ts: event.timestamp,
			modelId: event.modelId,
			transport: event.transport,
			inputTokens: event.inputTokens,
			outputTokens: event.outputTokens,
			cachedTokens: event.cachedTokens,
			cacheWriteTokens: event.cacheWriteTokens,
			ttftMs: event.ttftMs,
			totalInput: true,
		});
		if (this._records.length > MAX_RECORDS) {
			this._records.splice(0, this._records.length - MAX_RECORDS);
		}
		void this.persistRecords();
		this.postRender();
	}

	private loadRecords(): UsageRecord[] {
		const raw = this.context.globalState.get<UsageRecord[]>(STATE_KEY, []);
		if (!Array.isArray(raw)) {
			return [];
		}
		// Older Messages records only stored the uncached input and read count.
		// Recover the known portion once. Missing writes keep them out of ratios.
		return raw
			.slice(-MAX_RECORDS)
			.map((r) =>
				r.transport === "anthropic" && !r.totalInput
					? { ...r, inputTokens: r.inputTokens + (r.cachedTokens ?? 0), totalInput: true }
					: r
			);
	}

	private persistRecords(): Thenable<void> {
		return this.context.globalState.update(STATE_KEY, this._records);
	}

	private async handleMessage(message: { type?: string }): Promise<void> {
		switch (message?.type) {
			case "ready":
				this.postRender();
				return;
			case "reset": {
				await this.confirmAndResetRecords();
				return;
			}
			case "export": {
				await this.exportCsv();
				return;
			}
		}
	}

	private async confirmAndResetRecords(): Promise<void> {
		const confirm = vscode.l10n.t("Reset");
		const choice = await vscode.window.showWarningMessage(
			vscode.l10n.t("Clear all locally recorded usage data?"),
			{ modal: true },
			confirm
		);
		if (choice !== confirm) {
			return;
		}
		this._records = [];
		await this.persistRecords();
		this.postRender();
	}

	private async exportCsv(): Promise<void> {
		if (this._records.length === 0) {
			void vscode.window.showInformationMessage(vscode.l10n.t("No usage data to export."));
			return;
		}
		const target = await vscode.window.showSaveDialog({
			defaultUri: vscode.Uri.file("genstudio-usage.csv"),
			filters: { CSV: ["csv"] },
			saveLabel: vscode.l10n.t("Export"),
		});
		if (!target) {
			return;
		}
		const header =
			"timestamp,iso,model,transport,input_tokens,output_tokens,cached_tokens,cache_write_tokens,uncached_input_tokens,cache_read_share,ttft_ms\n";
		const rows = this._records
			.map((r) => {
				const iso = new Date(r.ts).toISOString();
				const { uncached, readShare } = summarizeUsage([r]);
				return [
					r.ts,
					iso,
					csvLabel(r.modelId),
					csvLabel(r.transport),
					r.inputTokens,
					r.outputTokens,
					r.cachedTokens,
					r.cacheWriteTokens,
					uncached,
					readShare,
					r.ttftMs,
				].join(",");
			})
			.join("\n");
		const data = Buffer.from(header + rows + "\n", "utf8");
		await vscode.workspace.fs.writeFile(target, data);
		void vscode.window.showInformationMessage(vscode.l10n.t("Usage data exported."));
	}

	private postRender(): void {
		if (!this._view) {
			return;
		}
		const summary = this.summarize(this._records);
		void this._view.webview.postMessage({
			type: "render",
			records: this._records
				.slice(-200)
				.reverse()
				.map((r) => ({ ts: r.ts, modelId: r.modelId, transport: r.transport, ...summarizeUsage([r]) })),
			summary,
			labels: this.labels(),
		});
	}

	private summarize(records: readonly UsageRecord[]) {
		const cutoff = Date.now() - 24 * 60 * 60 * 1000;
		const byRoute = new Map<string, UsageRecord[]>();
		for (const r of records) {
			const key = JSON.stringify([r.modelId, r.transport]);
			const group = byRoute.get(key);
			if (group) group.push(r);
			else byRoute.set(key, [r]);
		}
		return {
			total: summarizeUsage(records),
			last24h: summarizeUsage(records.filter((record) => record.ts >= cutoff)),
			byModel: Array.from(byRoute.values())
				.map((group) => ({ modelId: group[0].modelId, transport: group[0].transport, ...summarizeUsage(group) }))
				.sort((a, b) => b.input + b.output - (a.input + a.output))
				.slice(0, 10),
		};
	}

	private labels(): Record<string, string> {
		return {
			title: vscode.l10n.t("Local Usage"),
			subtitle: vscode.l10n.t(
				"Cache data is reported by the model service. Dashes indicate unavailable data. Read share is weighted by input tokens for requests with complete cache counts."
			),
			cacheWrite: vscode.l10n.t("Cache writes"),
			share: vscode.l10n.t("Cache read share"),
			uncached: vscode.l10n.t("Uncached input"),
			coverage: vscode.l10n.t("Cache coverage"),
			ttft: vscode.l10n.t("First token (ms)"),
			totalRequests: vscode.l10n.t("Requests"),
			totalInput: vscode.l10n.t("Input tokens"),
			totalOutput: vscode.l10n.t("Output tokens"),
			totalCached: vscode.l10n.t("Cached tokens"),
			last24hHeader: vscode.l10n.t("Last 24 hours"),
			byModelHeader: vscode.l10n.t("Top models"),
			recentHeader: vscode.l10n.t("Recent requests"),
			reset: vscode.l10n.t("Reset"),
			exportCsv: vscode.l10n.t("Export CSV"),
			empty: vscode.l10n.t("No usage data yet. Send a chat request to start tracking."),
			comingSoon: vscode.l10n.t("Account-level totals (Coming soon)"),
		};
	}

	private renderHtml(webview: vscode.Webview): string {
		const cspSource = webview.cspSource;
		const nonce = randomNonce();
		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
	body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 8px 12px; font-size: var(--vscode-font-size); }
	h2 { font-size: 1.1em; margin: 0 0 4px; }
	p.sub { color: var(--vscode-descriptionForeground); margin: 0 0 12px; }
	.row { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
	.card { flex: 1 1 100px; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-editorWidget-border); border-radius: 4px; padding: 8px; min-width: 100px; }
	.card .label { color: var(--vscode-descriptionForeground); font-size: 0.85em; }
	.card .value { font-size: 1.3em; font-weight: 600; margin-top: 2px; }
	section { margin-top: 16px; }
	section h3 { font-size: 0.95em; margin: 0 0 6px; }
	details { border-top: 1px solid var(--vscode-editorWidget-border); padding: 6px 0; }
	summary { cursor: pointer; overflow-wrap: anywhere; }
	summary small { display: block; margin: 3px 0 0 14px; color: var(--vscode-descriptionForeground); }
	dl { display: grid; grid-template-columns: 1fr auto; gap: 4px; margin: 8px 0 0 14px; }
	dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
	.actions { display: flex; gap: 8px; margin: 8px 0 16px; }
	button { font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 4px 10px; border-radius: 2px; cursor: pointer; }
	button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
	button:hover { background: var(--vscode-button-hoverBackground); }
	.empty { color: var(--vscode-descriptionForeground); font-style: italic; }
	.coming-soon { opacity: 0.55; pointer-events: none; border: 1px dashed var(--vscode-editorWidget-border); padding: 8px; border-radius: 4px; margin-top: 12px; font-size: 0.85em; }
</style>
</head>
<body>
	<h2 id="title"></h2>
	<p class="sub" id="subtitle"></p>
	<div class="actions">
		<button id="exportBtn"></button>
		<button id="resetBtn" class="secondary"></button>
	</div>
	<div class="row" id="totals"></div>
	<section>
		<h3 id="last24Header"></h3>
		<div class="row" id="last24"></div>
	</section>
	<section>
		<h3 id="byModelHeader"></h3>
		<div id="byModel"></div>
	</section>
	<section>
		<h3 id="recentHeader"></h3>
		<div id="recent"></div>
	</section>
	<div class="coming-soon" id="comingSoon"></div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		let labels = {};

		function fmt(n) { return n == null ? '—' : n.toLocaleString(); }
		function share(row) {
			return row.readShare == null ? '—' : row.readShare.toLocaleString(undefined, {style:'percent', maximumFractionDigits:1});
		}
		function add(parent, tag, text, cls) {
			const node = document.createElement(tag);
			if (text != null) node.textContent = text;
			if (cls) node.className = cls;
			parent.appendChild(node);
			return node;
		}
		function stats(row) {
			return [
				[labels.totalRequests, fmt(row.requests)],
				[labels.totalInput, fmt(row.input)],
				[labels.totalOutput, fmt(row.output)],
				[labels.totalCached, fmt(row.cached)],
				[labels.cacheWrite, fmt(row.written)],
				[labels.uncached, fmt(row.uncached)],
				[labels.share, share(row)],
				[labels.coverage, fmt(row.covered) + ' / ' + fmt(row.requests)],
				[labels.ttft, fmt(row.meanTtftMs)],
			];
		}

		function renderCards(id, row) {
			const target = document.getElementById(id);
			target.replaceChildren();
			const items = stats(row);
			const visible = id === 'last24' ? [items[0],items[1],items[2],items[6]] : items;
			for (const [label, value] of visible) {
				const card = add(target, 'div', null, 'card');
				add(card, 'div', label, 'label');
				add(card, 'div', value, 'value');
			}
		}

		// Disclosure rows keep each model/protocol pair readable in a narrow sidebar.
		function renderRows(id, records) {
			const target = document.getElementById(id);
			target.replaceChildren();
			if (!records.length) add(target, 'p', labels.empty, 'empty');
			for (const r of records) {
				const row = add(target, 'details');
				const summary = add(row, 'summary', r.modelId + ' · ' + (r.transport === 'vertex' ? 'Gemini' : r.transport));
				const title = r.ts != null ? new Date(r.ts).toLocaleString() : labels.totalRequests + ' ' + fmt(r.requests);
				add(summary, 'small', title + ' · ' + labels.share + ' ' + share(r));
				row.addEventListener('toggle', () => {
					const list = add(row, 'dl');
					for (const [label, value] of stats(r)) {
						add(list, 'dt', label);
						add(list, 'dd', value);
					}
				}, { once: true });
			}
		}

		function applyLabels() {
			document.getElementById('title').textContent = labels.title;
			document.getElementById('subtitle').textContent = labels.subtitle;
			document.getElementById('exportBtn').textContent = labels.exportCsv;
			document.getElementById('resetBtn').textContent = labels.reset;
			document.getElementById('last24Header').textContent = labels.last24hHeader;
			document.getElementById('byModelHeader').textContent = labels.byModelHeader;
			document.getElementById('recentHeader').textContent = labels.recentHeader;
			document.getElementById('comingSoon').textContent = labels.comingSoon;
		}

		document.getElementById('exportBtn').addEventListener('click', () => vscode.postMessage({ type: 'export' }));
		document.getElementById('resetBtn').addEventListener('click', () => {
			vscode.postMessage({ type: 'reset' });
		});

		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (msg.type !== 'render') return;
			labels = msg.labels;
			applyLabels();
			renderCards('totals', msg.summary.total);
			renderCards('last24', msg.summary.last24h);
			renderRows('byModel', msg.summary.byModel);
			renderRows('recent', msg.records);
		});

		vscode.postMessage({ type: 'ready' });
	</script>
</body>
</html>`;
	}
}

function randomNonce(): string {
	const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
	let result = "";
	for (let i = 0; i < 32; i++) {
		result += chars[Math.floor(Math.random() * chars.length)];
	}
	return result;
}

export function registerGenStudioUsageDashboard(
	context: vscode.ExtensionContext,
	provider: GenStudioChatModelProvider
): vscode.Disposable {
	const dashboard = new GenStudioUsageDashboardProvider(context, provider);
	const registration = vscode.window.registerWebviewViewProvider(GenStudioUsageDashboardProvider.viewType, dashboard);
	return vscode.Disposable.from(registration, dashboard);
}
