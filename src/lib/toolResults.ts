// Result helpers shared by the tools that declare an `outputSchema`.
//
// Such a tool returns its result twice: as `structuredContent`, which the SDK
// validates against the schema and clients with structured-output support read
// directly, and as an indented JSON text block for every other client. We send
// the text block explicitly rather than letting the SDK derive it, because the
// SDK's derived block is compact JSON and the indented form is what the tools
// returned before they had schemas.

/** Success result carrying `value` as both `structuredContent` and indented JSON text. */
export function structuredResult<T extends Record<string, unknown>>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

/** Error result. Not checked against the tool's `outputSchema`. */
export function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}
