import type { Digest } from "./domain.js";
import type { EvidenceProbe } from "./harness.js";

export interface Ros2NativeEnvironmentRequest {
  schema_version: 1;
  profile: "ros2-native";
  ros_distro: "humble";
  compiler: "/usr/bin/c++" | "/usr/bin/g++";
  requirements: { cmake_packages: readonly string[]; pkg_config_packages: readonly string[]; python_modules: readonly string[] };
  runtime_probe: "build-only" | "ros2-loopback";
}
export interface ValidationClosureEntry {
  path: string;
  kind: "file" | "symlink";
  digest: Digest;
  mode: number;
  target?: string;
  original_target?: string;
}
export interface ResolvedValidationEnvironment {
  request: Ros2NativeEnvironmentRequest;
  request_digest: Digest;
  profile_digest: Digest;
  environment_digest: Digest;
  closure_manifest_digest: Digest;
  root: string;
  entries: readonly ValidationClosureEntry[];
  metadata: Readonly<Record<string, Digest>>;
  environment: Readonly<Record<string, string>>;
}
export interface ValidationReadinessReceipt {
  schema_version: 1;
  profile: "ros2-native";
  request: Ros2NativeEnvironmentRequest;
  request_digest: Digest;
  profile_digest: Digest;
  environment_digest: Digest;
  closure_manifest_digest: Digest;
  status: "READY" | "NOT_READY";
  probes: readonly (EvidenceProbe & { stage: "ISOLATION_SETUP" | "TOOLS" | "DEPENDENCIES" | "CMAKE_BUILD" | "ROS_RUNTIME" })[];
  failure_stage: "DEPENDENCY_RESOLUTION" | "ISOLATION_SETUP" | "TOOLS" | "DEPENDENCIES" | "CMAKE_BUILD" | "ROS_RUNTIME" | null;
  diagnostics: readonly string[];
  digest: Digest;
}
