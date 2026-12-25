// Apply the same checks to authored TypeScript and to the JavaScript shipped in the VSIX.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const metadataFields = ["targetChatSessionType", "requiresAuthorization", "isDefault", "editTools"];
export const capabilityFields = ["apiType", "adaptiveThinking"];

const blocked = new Set([
	...metadataFields,
	"COPILOT_STRIP_REASONING_ON_RESUME",
	"LanguageModelChatApiType",
	"LanguageModelProxy",
	"chatParticipantAdditions",
	"defaultChatParticipant",
	"languageModelProxy",
	"LanguageModelChatMessage2",
	"LanguageModelToolResultPart2",
	"LanguageModelToolResult2",
	"LanguageModelTextPart2",
	"LanguageModelDataPart2",
	"LanguageModelPartAudience",
	"getModelProxy",
	"registerLanguageModelProxyProvider",
	"registerIgnoredFileProvider",
	"createChatParticipant",
	"createDynamicChatParticipant",
]);

// Limit the provisional probe to its current consumers. vsce's ZIP reader
// normalizes entry names to lower case.
const probeConsumers = new Map([
	["commonapi", "getThinkingPartCtor"],
	["openai/openaiapi", "getThinkingPartCtor"],
	["anthropic/anthropicapi", "getThinkingPartCtor"],
	["provider", "hasThinkingPartApi"],
]);

export function manifestViolations(manifest) {
	const violations = [];
	if (Object.hasOwn(manifest, "enabledApiProposals")) violations.push("enabledApiProposals");
	if (JSON.stringify(manifest).includes("enableProposedApi")) violations.push("enableProposedApi");
	for (const dependency of manifest.extensionDependencies ?? []) {
		if (/^github\.copilot(?:-chat)?$/i.test(dependency)) violations.push(dependency);
	}
	return violations;
}

function nameOf(node) {
	if (!node) return;
	if (ts.isElementAccessExpression(node)) return node.argumentExpression.text;
	if (ts.isComputedPropertyName(node)) return node.expression.text;
	return node.name?.text ?? node.text;
}

// These names are also valid protocol fields. Check the containing object or
// member access, so a payload.apiType value inside a model is not a violation.
function isCapability(node) {
	let member = node.parent;
	if (ts.isComputedPropertyName(member)) member = member.parent;
	if (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) {
		return nameOf(member.expression) === "capabilities";
	}
	if (ts.isBindingElement(member)) {
		return nameOf(member.parent.parent.initializer) === "capabilities";
	}
	if (!ts.isPropertyAssignment(member) && !ts.isShorthandPropertyAssignment(member) && !ts.isPropertySignature(member)) {
		return false;
	}
	if (nameOf(member.name) !== node.text) return false;
	// Account for conditional spreads such as { capabilities: { ...(flag && { apiType }) } }.
	let container = member.parent.parent;
	while (
		ts.isParenthesizedExpression(container) ||
		ts.isConditionalExpression(container) ||
		ts.isAsExpression(container) ||
		(ts.isBinaryExpression(container) && container.operatorToken.kind !== ts.SyntaxKind.EqualsToken) ||
		ts.isSpreadAssignment(container) ||
		ts.isObjectLiteralExpression(container)
	) {
		container = container.parent;
	}
	return nameOf(container.name ?? container.left) === "capabilities";
}

export function runtimeViolations(file, content) {
	const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
	const id = file.toLowerCase().replaceAll("\\", "/").replace(/^(?:extension\/out|src)\//, "").replace(/\.[jt]s$/, "");
	const consumer = probeConsumers.get(id);
	const violations = source.parseDiagnostics.map((diagnostic) => `${file}: ${diagnostic.messageText}`);
	let lookups = 0;
	let calls = 0;
	function visit(node) {
		if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
			const key = node.text;
			let invalid = blocked.has(key) || key.startsWith("vscode.proposed.");
			if (capabilityFields.includes(key)) invalid = isCapability(node);
			if (key === "LanguageModelThinkingPart") {
				// The two converters also have a type-only cast, erased by tsc.
				const cast = ts.isQualifiedName(node.parent) && (id === "openai/openaiapi" || id === "anthropic/anthropicapi");
				invalid = !cast && (id !== "proposedapi" || (!ts.isQualifiedName(node.parent) && ++lookups > 2));
			}
			if (/(^|\/)proposedApi(?:\.js)?$/i.test(key)) invalid = !consumer;
			if ((key === "getThinkingPartCtor" || key === "hasThinkingPartApi") && id !== "proposedapi") {
				invalid = key !== consumer || (!ts.isImportSpecifier(node.parent) && ++calls > (id === "provider" ? 2 : 1));
			}
			if (invalid) {
				const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
				violations.push(`${file}:${line + 1}: ${key}`);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return violations;
}

export function sourceViolations(root) {
	const src = path.join(root, "src");
	const violations = [];
	for (const file of readdirSync(src, { recursive: true })) {
		if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
		const text = readFileSync(path.join(src, file), "utf8");
		if (file.endsWith(".d.ts")) {
			if (file === "vscode.proposed.languageModelThinkingPart.d.ts") continue;
			if (/^vscode\.proposed\./i.test(path.basename(file)) || /declare\s+module\s+["']vscode["']/.test(text)) {
				violations.push(`Unexpected VS Code declaration: ${file}`);
			}
		} else {
			violations.push(...runtimeViolations("src/" + file, text));
		}
	}
	const launch = readFileSync(path.join(root, ".vscode", "launch.json"), "utf8");
	if (launch.includes("--enable-proposed-api")) violations.push(".vscode/launch.json: --enable-proposed-api");
	return violations;
}
