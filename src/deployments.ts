import type { ProtocolSwitchTransport } from "./route";
import { randomUUID } from "node:crypto";
import type * as vscode from "vscode";
import { makeProfile, type ProviderProfile } from "./providerProfile";

export interface Deployment {
	readonly profile: ProviderProfile;
	readonly apiKey: string;
}

// Keep each endpoint and its credential together, outside of settings, sync,
// workspaces and model catalogues. No run-time dependence on a VS Code group name.
export const DEPLOYMENTS_KEY = "genstudio.deployments.v1";
type Secrets = Pick<vscode.SecretStorage, "get" | "store" | "delete">;

export function deployment(name: string, base: string, apiKey: string, id: string = randomUUID()): Deployment {
	if (
		!/^[a-f0-9-]{36}$/.test(id) ||
		!name.trim() ||
		name.length > 80 ||
		/[\r\n]/.test(name) ||
		!apiKey.trim() ||
		/\s/.test(apiKey.trim())
	)
		throw new Error("Invalid GenStudio deployment.");
	return { profile: makeProfile(id, name.trim(), base), apiKey: apiKey.trim() };
}

export class Deployments {
	constructor(private readonly secrets: Secrets) {}
	async list(): Promise<Deployment[]> {
		const raw = await this.secrets.get(DEPLOYMENTS_KEY);
		if (raw === undefined) return [];
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!Array.isArray(parsed)) throw new Error();
			const seen = new Set<string>();
			return parsed.map((row) => {
				if (typeof row?.id !== "string" || seen.has(row.id)) throw new Error();
				seen.add(row.id);
				const item = deployment(row.name, row.gateway, row.apiKey, row.id);
				if (row.routes === undefined) return item;
				if (!Array.isArray(row.routes)) throw new Error();
				const routes = row.routes.map((route: { pattern: string; transport: ProtocolSwitchTransport }) => {
					if (
						typeof route.pattern !== "string" ||
						!route.pattern.trim() ||
						route.pattern.includes("*") ||
						!["openai", "responses", "anthropic", "vertex"].includes(route.transport)
					)
						throw new Error();
					return { pattern: route.pattern, transport: route.transport };
				});
				return { ...item, profile: { ...item.profile, routes } };
			});
		} catch {
			throw new Error("Unable to read GenStudio deployments from secret storage.");
		}
	}
	async save(next: Deployment, previous?: Deployment) {
		const list = await this.list();
		if (
			list.some(
				(d) =>
					d.profile.displayName.toLowerCase() === next.profile.displayName.toLowerCase() &&
					d.profile.id !== previous?.profile.id
			)
		) {
			throw new Error("A GenStudio deployment with this name already exists.");
		}
		if (previous) {
			if (
				previous.profile.id !== next.profile.id ||
				previous.profile.gateway !== next.profile.gateway ||
				!list.some((d) => sameDeployment(d, previous))
			)
				throw new Error("GenStudio deployment changed. Try again.");
		} else if (list.some((d) => d.profile.id === next.profile.id)) throw new Error("Duplicate deployment identifier.");
		const saved = previous ? { ...next, profile: { ...next.profile, routes: previous.profile.routes } } : next;
		await this.write([...list.filter((d) => d.profile.id !== next.profile.id), saved]);
	}
	async switchProtocol(id: string, model: string, transport?: ProtocolSwitchTransport) {
		const list = await this.list();
		const index = list.findIndex((d) => d.profile.id === id);
		if (index < 0 || !model.trim() || model.includes("*"))
			throw new Error("GenStudio deployment or model not available.");
		const item = list[index];
		const routes = (item.profile.routes ?? []).filter((r) => r.pattern !== model);
		if (transport) routes.push({ pattern: model, transport });
		list[index] = { ...item, profile: { ...item.profile, routes } };
		await this.write(list);
	}
	async remove(previous: Deployment) {
		const list = await this.list();
		if (!list.some((d) => sameDeployment(d, previous))) throw new Error("GenStudio deployment changed. Try again.");
		await this.write(list.filter((d) => d.profile.id !== previous.profile.id));
	}
	private async write(list: Deployment[]) {
		if (!list.length) return this.secrets.delete(DEPLOYMENTS_KEY);
		await this.secrets.store(
			DEPLOYMENTS_KEY,
			JSON.stringify(
				list.map(({ profile, apiKey }) => ({
					id: profile.id,
					name: profile.displayName,
					gateway: profile.gateway,
					apiKey,
					routes: profile.routes,
				}))
			)
		);
	}
}

export function sameDeployment(a: Deployment, b: Deployment): boolean {
	return (
		a.profile.id === b.profile.id &&
		a.profile.gateway === b.profile.gateway &&
		a.apiKey === b.apiKey &&
		JSON.stringify(a.profile.routes ?? []) === JSON.stringify(b.profile.routes ?? [])
	);
}
