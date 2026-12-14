// formatError.ts — shared defensive error stringifier for paperclip-backup.
//
// Used by both the worker (cleanup data providers, offsite-walk catches)
// and the React UI (settings/error panels) so any thrown or rejected value
// — Error, plain object, string, number, null, undefined — renders as a
// human-readable string instead of `[object Object]`. JSON.stringify is
// the last-resort fallback for plain objects; trivial `{}` outputs are
// rejected in favor of `String(err)` because a JSON roundtrip never
// produces the original identity, only its enumerable properties, and
// an empty result is never more informative than the toString fallback.

export function formatError(err: unknown): string {
  if (err == null) return String(err);
  if (typeof err === "string") return err;
  if (
    typeof err === "number" ||
    typeof err === "boolean" ||
    typeof err === "bigint"
  ) {
    return String(err);
  }
  if (err instanceof Error) return err.message || err.name || "Error";
  try {
    const j = JSON.stringify(err);
    if (j && j !== "{}") return j;
  } catch {
    // fall through — circular structure or BigInt
  }
  return String(err);
}
