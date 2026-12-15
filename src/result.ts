import type { VisualArtifact, VisualDiagnostic, VisualEnvelope } from "./types.js";

export function visualOk<T>(data: T, options: {
  readonly warnings?: readonly string[];
  readonly diagnostics?: readonly VisualDiagnostic[];
  readonly artifacts?: readonly VisualArtifact[];
} = {}): VisualEnvelope<T> {
  return {
    ok: true,
    data,
    diagnostics: options.diagnostics ?? [],
    warnings: options.warnings ?? [],
    artifacts: options.artifacts ?? [],
  };
}

export function visualError<T = never>(
  code: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  warnings: readonly string[] = [],
): VisualEnvelope<T> {
  const diagnostic: VisualDiagnostic = details === undefined
    ? { severity: "error", code, message }
    : { severity: "error", code, message, details };
  return { ok: false, data: null, diagnostics: [diagnostic], warnings, artifacts: [] };
}

export function diagnostic(
  severity: VisualDiagnostic["severity"],
  code: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): VisualDiagnostic {
  return details === undefined ? { severity, code, message } : { severity, code, message, details };
}
