// Deterministic, CUID-compatible identifiers let subsequent offline edits refer
// to a newly created row before the server has seen its creation request.
export function syncId(operation: string) {
  return "c" + operation.replaceAll("-", "");
}
