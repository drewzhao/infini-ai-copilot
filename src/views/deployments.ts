import * as vscode from "vscode";
import { DEPLOYMENTS_KEY, Deployments, deployment } from "../deployments";
import { makeProfile, CLOUD_GATEWAY } from "../providerProfile";

export function registerDeployments(secrets: vscode.SecretStorage, deploys: Deployments, changed: () => void) {
	const t = vscode.l10n.t;
	return vscode.Disposable.from(
		secrets.onDidChange((event) => {
			if (event.key === DEPLOYMENTS_KEY) changed();
		}),
		vscode.commands.registerCommand("genstudio.manageDeployments", async () => {
			const profiles = await deploys.list();
			const pick = await vscode.window.showQuickPick(
				[
					{ label: t("Add a deployment or account"), index: -1 },
					...profiles.map(({ profile }, index) => ({
						label: profile.displayName,
						description: profile.gateway,
						index,
					})),
				],
				{ placeHolder: t("Manage additional GenStudio deployments") }
			);
			if (!pick) return;
			const previous = profiles[pick.index];
			if (previous) {
				const update = t("Replace API Key"),
					remove = t("Remove deployment");
				const action = await vscode.window.showQuickPick([update, remove], {
					placeHolder: previous.profile.displayName,
				});
				if (!action) return;
				if (action === remove) {
					if (
						(await vscode.window.showWarningMessage(
							t("Remove {0} and its saved API Key from this device?", previous.profile.displayName),
							{ modal: true },
							remove
						)) === remove
					)
						await deploys.remove(previous);
					return;
				}
			}
			const name =
				previous?.profile.displayName ??
				(
					await vscode.window.showInputBox({
						prompt: t("Name shown next to this deployment's models"),
						ignoreFocusOut: true,
					})
				)?.trim();
			if (!name) return;
			const root =
				previous?.profile.gateway ??
				(
					await vscode.window.showInputBox({
						prompt: t("GenStudio gateway URL, including the MaaS path"),
						value: CLOUD_GATEWAY,
						ignoreFocusOut: true,
						validateInput: (value) => {
							try {
								makeProfile("check", name, value);
								return undefined;
							} catch {
								return t("Enter the HTTPS gateway root without an API operation or credentials.");
							}
						},
					})
				)?.trim();
			if (!root) return;
			const { gateway } = makeProfile("check", name, root);
			const key = await vscode.window.showInputBox({
				prompt: t("API Key for {0}. This deployment uses one key for discovery and inference.", gateway),
				password: true,
				ignoreFocusOut: true,
			});
			if (!key?.trim()) return;
			await deploys.save(deployment(name, gateway, key, previous?.profile.id), previous);
		})
	);
}
