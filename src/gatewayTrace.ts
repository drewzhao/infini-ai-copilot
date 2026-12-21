/**
 * Gateway trace identifiers, most useful first. The GenStudio gateway returns
 * `traceresponse` (W3C Trace Context) on every response, success or failure;
 * the request-id variants differ per route.
 */
const GATEWAY_TRACE_HEADER_NAMES = [
	"traceresponse",
	"traceparent",
	"x-maas-request-id",
	"x-request-id",
	"request-id",
] as const;

/**
 * Formats gateway trace identifiers from response headers so users can quote
 * them when reporting issues. Returns an empty string when none are present.
 */
export function formatGatewayTraceContext(headers: Headers): string {
	const parts: string[] = [];
	for (const name of GATEWAY_TRACE_HEADER_NAMES) {
		const value = headers.get(name);
		// Never copy arbitrary response header values to logs or error reports.
		if (
			value &&
			/^(?:[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}|(?:req[_-])?[0-9a-f]{16,64}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9]{12,}[a-zA-Z0-9]{0,64})$/i.test(
				value
			)
		) {
			parts.push(`${name}=${value}`);
		}
	}
	return parts.join(" ");
}
