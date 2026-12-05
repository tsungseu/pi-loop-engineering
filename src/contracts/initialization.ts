import type { Digest, LoopId, MarkdownLanguage } from "./domain.js";
import type { ActivationRequest, TaskKind } from "./activation.js";
export interface InitializationGenesis {
  schema_version: 1;
  loop_id: LoopId;
  repository_id: string;
  repository_root: string;
  parent_loop_id: LoopId | null;
  markdown_language: MarkdownLanguage;
  task_kind: TaskKind;
  task: string;
  task_scope_digest: Digest;
  original_request: ActivationRequest;
  request_digest: Digest;
  digest: Digest;
}
