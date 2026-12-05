/** Observational process telemetry; missing measurements remain null. */
export interface ActivityUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  total_tokens: number | null;
}
export interface ActivityArtifactRef { path: string; digest: string; bytes: number; source_digest?: string; truncated?: boolean }
