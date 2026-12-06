/** Conservative synthetic-input policy, shared by validation and diagnostics. */
const SECRET_SHAPE =
  /(?:AKIA|ASIA|ghp_|gho_|ghs_|sk-|xox[abprs]-|AIza|eyJ)[A-Za-z0-9_./+=-]*|[A-Za-z0-9_-]{24,}/i;

/** Inspect escaped components too, without making malformed escapes an exemption. */
export function hasSecretShape(text: string): boolean {
  let current = text;
  for (let round = 0; round <= 3; round++) {
    if (SECRET_SHAPE.test(current)) return true;
    const next = current.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === current) break;
    current = next;
  }
  return false;
}

/** Redact before truncation, quoting or case folding can hide a token's shape. */
export function redactSecretText(text: string): string {
  return hasSecretShape(text) ? "[REDACTED]" : text;
}
