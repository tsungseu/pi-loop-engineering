import { lstat, mkdir, readFile, readdir, readlink, realpath, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { arch, release } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { LoopError, sha256Hex, type Digest } from "../contracts/domain.js";
import type { Ros2NativeEnvironmentRequest, ResolvedValidationEnvironment, ValidationClosureEntry, ValidationReadinessReceipt } from "../contracts/validation-environment.js";
import { canonicalJsonBytes } from "./atomic-json.js";
import { validateSchema } from "./schema.js";
import { assertIsolationAvailable, createIsolationContext, ISOLATED_ENVIRONMENT, runIsolatedCommand, type IsolationContext } from "./isolated-command.js";
import { probePassed, probeRecord } from "./system-cxx.js";

export type { Ros2NativeEnvironmentRequest, ResolvedValidationEnvironment, ValidationReadinessReceipt } from "../contracts/validation-environment.js";
const PROFILE_REVISION = 1;
const PACKAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_+.-]{0,95}$/u;
const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/u;
const ROOT = "/opt/ros/humble";
const MAX_FILES = 100_000;
const MAX_BYTES = 4 * 1024 * 1024 * 1024;
const BASE_PACKAGES = ["bubblewrap", "bash", "dash", "coreutils", "findutils", "grep", "sed", "cmake", "make", "gcc", "g++", "libc6-dev", "pkg-config", "python3", "python3-colcon-core", "ros-humble-ament-cmake", "ros-humble-rosidl-default-generators", "ros-humble-geometry-msgs"];
const MODULE_PACKAGES: Readonly<Record<string, string>> = { Threads: "libc6-dev", OpenSSL: "libssl-dev", LibArchive: "libarchive-dev", PkgConfig: "pkg-config", Python3: "python3" };
const PYTHON_PROBE = "import importlib,json,sys\nfor name in json.loads(sys.argv[1]): importlib.import_module(name)\n";
const CPP_PROBE = "#include <chrono>\n#include <thread>\n#include <geometry_msgs/msg/point.hpp>\nint main(){int n=0; std::thread t([&]{n=17;});t.join(); geometry_msgs::msg::Point p;p.x=n;return p.x==17?0:1;}\n";
const RUNTIME_PROBE = "import rclpy\nfrom std_msgs.msg import String\nrclpy.init()\nn=rclpy.create_node('loop_environment_probe')\nseen=[]\ns=n.create_subscription(String,'loop_environment_probe',lambda m:seen.append(m.data),10)\np=n.create_publisher(String,'loop_environment_probe',10)\nfor i in range(100):\n p.publish(String(data='ready')); rclpy.spin_once(n,timeout_sec=0.05)\n if seen: break\nn.destroy_node();rclpy.shutdown()\nassert 'ready' in seen, 'private ROS loopback did not exchange a message'\n";
function digest(value: unknown): Digest { return sha256Hex(canonicalJsonBytes(value)); }
function fail(message: string, details: Record<string, unknown> = {}): never { throw new LoopError("ISOLATION_UNAVAILABLE", message, { stage: "DEPENDENCY_RESOLUTION", ...details }); }
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
}
export function validateValidationEnvironmentRequest(request: Ros2NativeEnvironmentRequest): void {
  validateSchema("validation-environment", request);
  if (!exact(request, ["schema_version", "profile", "ros_distro", "compiler", "requirements", "runtime_probe"]) || request.schema_version !== 1 || request.profile !== "ros2-native" || request.ros_distro !== "humble" || !["/usr/bin/c++", "/usr/bin/g++"].includes(request.compiler) || !["build-only", "ros2-loopback"].includes(request.runtime_probe)
    || !exact(request.requirements, ["cmake_packages", "pkg_config_packages", "python_modules"])) throw new LoopError("SCHEMA_INVALID", "Invalid bounded ros2-native validation environment.");
  for (const [key, names] of Object.entries(request.requirements)) {
    const pattern = key === "python_modules" ? MODULE_NAME : PACKAGE_NAME;
    if (!Array.isArray(names) || names.length > 64 || new Set(names).size !== names.length || names.some(name => typeof name !== "string" || !pattern.test(name))) throw new LoopError("SCHEMA_INVALID", "Validation dependencies must be unique bounded package/module names.");
  }
}
export function validationEnvironmentRequestDigest(request: Ros2NativeEnvironmentRequest): Digest { validateValidationEnvironmentRequest(request); return digest(request); }
function profileDigest(): Digest { return digest({ revision: PROFILE_REVISION, resolver_digest: sha256Hex(readFileSync(new URL(import.meta.url))), isolation_runner_digest: sha256Hex(readFileSync(new URL("./isolated-command.js", import.meta.url))), base: BASE_PACKAGES, module_packages: MODULE_PACKAGES, python_probe: PYTHON_PROBE, cpp_probe: CPP_PROBE, runtime_probe: RUNTIME_PROBE, isolation: "LINUX_BWRAP_READ_ONLY_SEALED_CLOSURE", platform: process.platform, architecture: arch(), kernel: release() }); }
function normalize(path: string): string {
  const normalized = posix.normalize(path);
  if (normalized !== path || path.includes("\0")) fail("Noncanonical dependency path.");
  return path.replace(/^\/(bin|sbin|lib|lib64)(?=\/|$)/u, "/usr/$1");
}
function allowed(path: string): boolean {
  return /^\/usr\/(bin|lib|lib64|include|share)(\/|$)/u.test(path) || path === ROOT || path.startsWith(`${ROOT}/`);
}
function included(path: string): boolean {
  // Debian's sitecustomize alias points into mutable /etc host integration
  // (e.g. apport). It is not part of this deterministic Python environment.
  return allowed(path) && !/^\/usr\/lib\/python\d+\.\d+\/sitecustomize\.py$/u.test(path) && !/^\/usr\/share\/(doc|man|locale|icons|fonts|mime|lintian|bug)(\/|$)/u.test(path);
}
interface PackageInfo { name: string; key: string; dependencies: string[][]; provides: string[]; listPath: string; paths: string[]; }
async function installedPackages(): Promise<{ packages: Map<string, PackageInfo>; metadata: Record<string, Digest> }> {
  const status = await readFile("/var/lib/dpkg/status", "utf8").catch(() => fail("ros2-native requires an installed Debian/Ubuntu package database."));
  const listNames = new Set(await readdir("/var/lib/dpkg/info"));
  const packages = new Map<string, PackageInfo>();
  for (const paragraph of status.split(/\n\n/u)) {
    const fields = Object.fromEntries([...paragraph.matchAll(/^([A-Za-z-]+): (.*(?:\n .*)*)/gmu)].map(match => [match[1]!, match[2]!.replace(/\n /gu, " ")]));
    if (fields.Status !== "install ok installed" || !fields.Package) continue;
    const name = fields.Package; const key = `${name}:${fields.Architecture ?? ""}`;
    const filename = listNames.has(`${key}.list`) ? `${key}.list` : `${name}.list`;
    if (!listNames.has(filename)) continue;
    const listPath = `/var/lib/dpkg/info/${filename}`;
    const paths = (await readFile(listPath, "utf8")).split("\n").filter(path => path.startsWith("/") && path !== "/.");
    const names = (text: string) => text.split("|").map(value => value.trim().split(/[\s(:]/u)[0]!).filter(Boolean);
    packages.set(name, { name, key, listPath, paths, provides: (fields.Provides ?? "").split(",").flatMap(names), dependencies: [fields.Depends, fields["Pre-Depends"]].filter(Boolean).join(",").split(",").filter(Boolean).map(names) });
  }
  return { packages, metadata: { "/var/lib/dpkg/status": sha256Hex(status) } };
}
async function closure(request: Ros2NativeEnvironmentRequest): Promise<{ paths: string[]; metadata: Record<string, Digest> }> {
  const { packages, metadata } = await installedPackages();
  const providers = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const pkg of packages.values()) {
    for (const name of pkg.provides) if (!providers.has(name)) providers.set(name, pkg.name);
    for (const path of pkg.paths) if (included(normalize(path))) owners.set(normalize(path), pkg.name);
  }
  const packageFor = (name: string): string | undefined => packages.has(name) ? name : providers.get(name);
  const requested = [...BASE_PACKAGES, ...[...packages.keys()].filter(name => name.startsWith("python3-colcon-"))];
  if (request.runtime_probe === "ros2-loopback") requested.push("ros-humble-rclpy", "ros-humble-std-msgs");
  const matchPackage = (description: string, predicate: (path: string) => boolean): string => {
    for (const pkg of packages.values()) if (pkg.paths.some(path => included(normalize(path)) && predicate(path))) return pkg.name;
    return fail(`Installed dependency is missing: ${description}.`);
  };
  for (const name of request.requirements.cmake_packages) requested.push(MODULE_PACKAGES[name] ?? matchPackage(`CMake ${name}`, path => path.endsWith(`/${name}Config.cmake`) || path.endsWith(`/${name}-config.cmake`)));
  for (const name of request.requirements.pkg_config_packages) requested.push(matchPackage(`pkg-config ${name}`, path => path.endsWith(`/pkgconfig/${name}.pc`)));
  for (const name of request.requirements.python_modules) {
    const pathName = name.replaceAll(".", "/");
    requested.push(matchPackage(`Python ${name}`, path => path.endsWith(`/${pathName}.py`) || path.endsWith(`/${pathName}/__init__.py`) || path.includes(`/${pathName}.cpython-`)));
  }
  const selected = new Set<string>(); const paths = new Set<string>();
  while (requested.length) {
    const requestedName = requested.shift()!; const name = packageFor(requestedName);
    if (!name) fail(`Installed dependency package is missing: ${requestedName}.`);
    if (selected.has(name)) continue;
    selected.add(name);
    const pkg = packages.get(name)!;
    metadata[pkg.listPath] = sha256Hex(await readFile(pkg.listPath));
    for (const alternatives of pkg.dependencies) {
      const dependency = alternatives.map(packageFor).find(Boolean);
      if (!dependency) fail(`Installed dependency closure is incomplete for ${name}: ${alternatives.join(" | ")}.`);
      requested.push(dependency);
    }
    for (const original of pkg.paths) {
      const path = normalize(original);
      if (!included(path)) continue;
      const info = await lstat(path).catch(() => null);
      if (!info) fail(`Installed package file is missing: ${path}.`);
      if (info.isDirectory()) continue;
      if (!info.isFile() && !info.isSymbolicLink()) fail(`Special dependency file is forbidden: ${path}.`);
      if (info.isSymbolicLink()) {
        const target = normalize(await realpath(path).catch(() => fail(`Broken dependency link: ${path}.`)));
        if (!allowed(target)) fail(`Dependency link escapes approved prefixes: ${path}.`);
        const targetInfo = await lstat(target);
        if (targetInfo.isDirectory()) continue; // Package directory aliases are not needed for canonical tool paths.
        const owner = owners.get(target);
        if (!owner) fail(`Dependency link target is not package-owned: ${path}.`);
        requested.push(owner);
        paths.add(target);
      }
      paths.add(path);
      if (paths.size > MAX_FILES) fail("Dependency closure exceeds its file bound.");
    }
  }
  // Alternative compiler names traverse /etc/alternatives on the host. Copy only
  // their canonical approved target, never mount the alternatives directory.
  for (const path of [request.compiler, "/usr/bin/cc", "/usr/bin/python3", "/usr/bin/colcon", "/usr/bin/bwrap"]) {
    const target = normalize(await realpath(path).catch(() => fail(`Required system executable is missing: ${path}.`)));
    if (!allowed(target)) fail(`System executable escapes approved prefixes: ${path}.`);
    paths.add(path); paths.add(target);
  }
  // ldconfig/update-alternatives creates SONAME aliases absent from dpkg .list
  // files (notably BLAS used by rosidl's numpy). Admit only aliases whose exact
  // canonical file is already in the selected package closure; /etc is never
  // exposed and unrelated installed libraries cannot join the environment.
  const multiarch = process.arch === "x64" ? "x86_64-linux-gnu" : process.arch === "arm64" ? "aarch64-linux-gnu" : null;
  if (!multiarch) fail("ros2-native supports only native x86_64 and aarch64 Debian/Ubuntu layouts.");
  for (const directory of ["/usr/lib", "/usr/lib64", `/usr/lib/${multiarch}`]) {
    for (const item of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (!item.isSymbolicLink()) continue;
      const path = join(directory, item.name);
      const target = await realpath(path).catch(() => null);
      if (target !== null && paths.has(normalize(target)) && (await lstat(target)).isFile()) paths.add(path);
    }
  }
  return { paths: [...paths].sort(), metadata };
}
async function entryFor(path: string): Promise<ValidationClosureEntry> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) {
    const original = await readlink(path); const target = normalize(await realpath(path));
    if (!allowed(target) || !(await lstat(target)).isFile()) fail(`Unsupported dependency link: ${path}.`);
    return { path, kind: "symlink", digest: digest({ original, target }), mode: 0o777, target, original_target: original };
  }
  if (!info.isFile() || info.size > 256 * 1024 * 1024) fail(`Invalid or oversized dependency file: ${path}.`);
  if (normalize(await realpath(path)) !== path) fail(`Dependency parent alias escapes its canonical package path: ${path}.`);
  return { path, kind: "file", digest: sha256Hex(await readFile(path)), mode: info.mode & 0o555 };
}
/** Resolve installed dependencies only. All writes stay below a fresh caller-owned scratch root. */
export async function resolveValidationEnvironment(request: Ros2NativeEnvironmentRequest, options: { scratch_root: string }): Promise<ResolvedValidationEnvironment> {
  validateValidationEnvironmentRequest(request);
  if (process.platform !== "linux") fail("ros2-native requires Linux.");
  const requestCopy = JSON.parse(JSON.stringify(request)) as Ros2NativeEnvironmentRequest;
  const { paths, metadata } = await closure(requestCopy);
  const root = resolve(options.scratch_root, "environment"); await mkdir(root, { mode: 0o700 });
  const entries: ValidationClosureEntry[] = []; let bytes = 0;
  for (const path of paths) {
    const entry = await entryFor(path); entries.push(entry);
    const target = join(root, path); await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (entry.kind === "symlink") await symlink(entry.target!, target);
    else {
      const content = await readFile(path); bytes += content.length;
      if (bytes > MAX_BYTES) fail("Dependency closure exceeds its byte bound.");
      if (sha256Hex(content) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Dependency changed while sealing environment.");
      await writeFile(target, content, { flag: "wx", mode: entry.mode });
    }
  }
  for (const name of ["bin", "lib", "lib64"]) { await mkdir(join(root, "usr", name), { recursive: true }); await symlink(`usr/${name}`, join(root, name)); }
  const pythonRoots = new Set(entries.map(entry => entry.path.match(/^(\/opt\/ros\/humble\/(?:local\/)?lib\/python\d+\.\d+\/(?:dist|site)-packages)\//u)?.[1]).filter((value): value is string => value !== undefined));
  const environment = { ...ISOLATED_ENVIRONMENT, PATH: `${ROOT}/bin:/usr/bin:/bin`, ROS_DISTRO: "humble", ROS_VERSION: "2", ROS_PYTHON_VERSION: "3", AMENT_PREFIX_PATH: ROOT, CMAKE_PREFIX_PATH: ROOT, COLCON_PREFIX_PATH: ROOT, LD_LIBRARY_PATH: `${ROOT}/lib`, PYTHONPATH: [...pythonRoots].sort().join(":"), PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", ROS_HOME: "/scratch/ros", ROS_LOG_DIR: "/scratch/ros/log", ROS_LOCALHOST_ONLY: "1", ROS_DOMAIN_ID: "197" };
  const profile_digest = profileDigest(); const closure_manifest_digest = digest({ entries, metadata });
  const result = { request: requestCopy, request_digest: validationEnvironmentRequestDigest(requestCopy), profile_digest, closure_manifest_digest, environment_digest: digest({ profile_digest, closure_manifest_digest, environment }), root, entries, metadata, environment };
  await assertResolvedEnvironment(result, false);
  return result;
}
async function assertResolvedEnvironment(resolved: ResolvedValidationEnvironment, host: boolean): Promise<void> {
  if (resolved.request_digest !== validationEnvironmentRequestDigest(resolved.request) || resolved.profile_digest !== profileDigest() || resolved.closure_manifest_digest !== digest({ entries: resolved.entries, metadata: resolved.metadata }) || resolved.environment_digest !== digest({ profile_digest: resolved.profile_digest, closure_manifest_digest: resolved.closure_manifest_digest, environment: resolved.environment })) throw new LoopError("HARNESS_DRIFT", "Validation environment identity changed.");
  if (host) {
    const current = await closure(resolved.request).catch(() => { throw new LoopError("HARNESS_DRIFT", "Installed dependency closure is no longer available."); });
    if (digest(current.paths) !== digest(resolved.entries.map(entry => entry.path)) || digest(current.metadata) !== digest(resolved.metadata)) throw new LoopError("HARNESS_DRIFT", "Installed dependency closure membership changed after readiness.");
  }
  // Detect additions as well as removals, and reject substituted parent links
  // before reading any purported sealed file through them.
  const expected = new Map<string, "file" | "symlink" | "directory">();
  for (const entry of resolved.entries) {
    if (expected.has(entry.path)) throw new LoopError("HARNESS_DRIFT", "Duplicate validation closure entry.");
    expected.set(entry.path, entry.kind);
    for (let parent = posix.dirname(entry.path); parent !== "/"; parent = posix.dirname(parent)) {
      if (expected.has(parent) && expected.get(parent) !== "directory") throw new LoopError("HARNESS_DRIFT", "Dependency parent is not a directory.");
      expected.set(parent, "directory");
    }
  }
  for (const name of ["bin", "lib", "lib64"]) { expected.set(`/${name}`, "symlink"); expected.set(`/usr/${name}`, "directory"); }
  if (!(await lstat(resolved.root)).isDirectory() || await realpath(resolved.root) !== resolved.root) throw new LoopError("HARNESS_DRIFT", "Validation closure root changed.");
  const visited = new Set<string>();
  const walk = async (directory: string): Promise<void> => {
    for (const item of await readdir(join(resolved.root, directory), { withFileTypes: true })) {
      const path = posix.join(directory, item.name);
      const kind = item.isSymbolicLink() ? "symlink" : item.isDirectory() ? "directory" : item.isFile() ? "file" : "special";
      if (expected.get(path) !== kind) throw new LoopError("HARNESS_DRIFT", "Sealed dependency tree has an unexpected or substituted entry.", { path });
      visited.add(path);
      if (kind === "directory") await walk(path);
    }
  };
  await walk("/");
  if (visited.size !== expected.size) throw new LoopError("HARNESS_DRIFT", "Sealed dependency tree is incomplete.");
  for (const name of ["bin", "lib", "lib64"]) if (await readlink(join(resolved.root, name)) !== `usr/${name}`) throw new LoopError("HARNESS_DRIFT", "Sealed system alias changed.");
  for (const entry of resolved.entries) {
    if (normalize(entry.path) !== entry.path || !allowed(entry.path)) throw new LoopError("HARNESS_DRIFT", "Validation closure path escaped its profile.");
    const path = join(resolved.root, entry.path); const info = await lstat(path).catch(() => null);
    if (entry.kind === "symlink") {
      if (!info?.isSymbolicLink() || await readlink(path) !== entry.target) throw new LoopError("HARNESS_DRIFT", "Sealed dependency link changed.");
    } else if (!info?.isFile() || (info.mode & 0o777) !== entry.mode || sha256Hex(await readFile(path)) !== entry.digest) throw new LoopError("HARNESS_DRIFT", "Sealed dependency bytes or permissions changed.");
    if (host && digest(await entryFor(entry.path).catch(() => null)) !== digest(entry)) throw new LoopError("HARNESS_DRIFT", "Installed dependency changed after readiness.");
  }
  if (host) for (const [path, expected] of Object.entries(resolved.metadata)) if (sha256Hex(await readFile(path).catch(() => Buffer.alloc(0))) !== expected) throw new LoopError("HARNESS_DRIFT", "Installed package metadata changed after readiness.");
}
export async function createValidationIsolationContext(resolved: ResolvedValidationEnvironment, source: string, scratch: string, executable: string): Promise<IsolationContext> {
  const path = normalize(executable);
  const entry = resolved.entries.find(item => item.path === path);
  if (!entry) fail(`Requested executable is outside the sealed dependency closure: ${executable}.`);
  const canonical = entry.target ?? entry.path;
  const context = await createIsolationContext(source, scratch, join(resolved.root, canonical));
  context.invocationPath = path;
  context.validationEnvironment = { root: resolved.root, environment: resolved.environment };
  return context;
}
function receipt(resolved: ResolvedValidationEnvironment, probes: ValidationReadinessReceipt["probes"], failure_stage: ValidationReadinessReceipt["failure_stage"], diagnostics: readonly string[]): ValidationReadinessReceipt {
  const content = { schema_version: 1 as const, profile: "ros2-native" as const, request: resolved.request, request_digest: resolved.request_digest, profile_digest: resolved.profile_digest, environment_digest: resolved.environment_digest, closure_manifest_digest: resolved.closure_manifest_digest, status: failure_stage === null ? "READY" as const : "NOT_READY" as const, probes, failure_stage, diagnostics };
  return { ...content, digest: digest(content) };
}
export function unavailableValidationEnvironment(request: Ros2NativeEnvironmentRequest, error: unknown): ValidationReadinessReceipt {
  const request_digest = validationEnvironmentRequestDigest(request); const profile_digest = profileDigest(); const empty = digest([]);
  const stage = error instanceof LoopError && error.details.stage === "ISOLATION_SETUP" ? "ISOLATION_SETUP" : "DEPENDENCY_RESOLUTION";
  return receipt({ request, request_digest, profile_digest, environment_digest: digest({ profile_digest, request_digest, unavailable: true }), closure_manifest_digest: empty, root: "", entries: [], metadata: {}, environment: {} }, [], stage, [error instanceof Error ? error.message : String(error), ...(error instanceof LoopError ? [JSON.stringify(error.details)] : [])]);
}
/** The probes use only plugin-owned source; actual project failures never become environment failures. */
export async function preflightValidationEnvironment(resolved: ResolvedValidationEnvironment, options: { timeout_ms: number }): Promise<ValidationReadinessReceipt> {
  if (!Number.isSafeInteger(options.timeout_ms) || options.timeout_ms < 1 || options.timeout_ms > 1_800_000) throw new LoopError("SCHEMA_INVALID", "Invalid environment probe timeout.");
  await assertResolvedEnvironment(resolved, true);
  const source = join(dirname(resolved.root), "probe-source"); const scratch = join(dirname(resolved.root), "probe-scratch");
  await mkdir(source, { mode: 0o700 }); await mkdir(scratch, { mode: 0o700 });
  const context = await createValidationIsolationContext(resolved, source, scratch, "/usr/bin/bash");
  const probes: ValidationReadinessReceipt["probes"][number][] = [];
  try { await assertIsolationAvailable(context); }
  catch (error) {
    const details = error instanceof LoopError ? error.details : {};
    if (details.probe) probes.push({ stage: "ISOLATION_SETUP", ...(details.probe as Omit<ValidationReadinessReceipt["probes"][number], "stage">) });
    return receipt(resolved, probes, "ISOLATION_SETUP", [error instanceof Error ? error.message : String(error), JSON.stringify(details)]);
  }
  const run = async (stage: ValidationReadinessReceipt["probes"][number]["stage"], script: string, timeout: number) => {
    const args = ["--noprofile", "--norc", "-eu", "-c", script];
    const capture = await runIsolatedCommand(context, args, Math.min(options.timeout_ms, timeout), 131072, 131072);
    const probe = { stage, ...probeRecord(["/usr/bin/bash", ...args], capture) }; probes.push(probe); return probePassed(probe);
  };
  if (!await run("TOOLS", `${resolved.request.compiler} --version\n/usr/bin/cc --version\n/usr/bin/cmake --version\n/usr/bin/python3 --version\n/usr/bin/colcon --help >/dev/null`, 15000)) return receipt(resolved, probes, "TOOLS", []);
  await writeFile(join(source, "imports.py"), PYTHON_PROBE, { flag: "wx" });
  const modules = [...new Set(["ament_package", "em", "colcon_core", ...resolved.request.requirements.python_modules])];
  const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const pkgCommand = resolved.request.requirements.pkg_config_packages.length ? `/usr/bin/pkg-config --exists ${resolved.request.requirements.pkg_config_packages.map(shellQuote).join(" ")}` : ":";
  if (!await run("DEPENDENCIES", `/usr/bin/python3 /source/imports.py ${shellQuote(JSON.stringify(modules))}\n${pkgCommand}`, 15000)) return receipt(resolved, probes, "DEPENDENCIES", []);
  await mkdir(join(source, "msg"));
  await writeFile(join(source, "msg/Probe.msg"), "geometry_msgs/Point point\n", { flag: "wx" });
  await writeFile(join(source, "package.xml"), '<package format="3"><name>loop_environment_probe</name><version>0.0.0</version><description>Isolated dependency smoke</description><maintainer email="nobody@invalid.local">Loop</maintainer><license>MIT</license><buildtool_depend>ament_cmake</buildtool_depend><build_depend>rosidl_default_generators</build_depend><depend>geometry_msgs</depend><exec_depend>rosidl_default_runtime</exec_depend><member_of_group>rosidl_interface_packages</member_of_group><export><build_type>ament_cmake</build_type></export></package>', { flag: "wx" });
  const packages = [...new Set(["ament_cmake", "rosidl_default_generators", "geometry_msgs", ...resolved.request.requirements.cmake_packages])];
  const links = resolved.request.requirements.cmake_packages.map(name => `if(TARGET ${name}::${name})\n target_link_libraries(smoke ${name}::${name})\nelseif(TARGET ${name})\n target_link_libraries(smoke ${name})\nelseif(DEFINED ${name}_LIBRARIES)\n target_link_libraries(smoke \u0024{${name}_LIBRARIES})\nendif()\nif(DEFINED ${name}_TARGETS)\n target_link_libraries(smoke \u0024{${name}_TARGETS})\nendif()`);
  if (packages.includes("OpenSSL")) links.push("target_link_libraries(smoke OpenSSL::Crypto)");
  const pkgChecks = resolved.request.requirements.pkg_config_packages.map((name, index) => `pkg_check_modules(loop_pkg_${index} REQUIRED IMPORTED_TARGET ${name})\ntarget_link_libraries(smoke PkgConfig::loop_pkg_${index})`);
  await writeFile(join(source, "CMakeLists.txt"), `cmake_minimum_required(VERSION 3.16)\nproject(loop_environment_probe LANGUAGES C CXX)\nset(CMAKE_CXX_STANDARD 17)\n${packages.map(name => `find_package(${name} REQUIRED)`).join("\n")}\nfind_package(Threads REQUIRED)\nfind_package(PkgConfig REQUIRED)\nrosidl_generate_interfaces(\u0024{PROJECT_NAME} "msg/Probe.msg" DEPENDENCIES geometry_msgs)\nadd_executable(smoke smoke.cpp)\nament_target_dependencies(smoke geometry_msgs)\ntarget_link_libraries(smoke Threads::Threads)\ntarget_link_options(smoke PRIVATE -Wl,--no-as-needed)\n${links.join("\n")}\n${pkgChecks.join("\n")}\nament_package()\n`, { flag: "wx" });
  await writeFile(join(source, "smoke.cpp"), CPP_PROBE, { flag: "wx" });
  const script = `/usr/bin/colcon --log-base /scratch/log build --base-paths /source --build-base /scratch/build --install-base /scratch/install --packages-select loop_environment_probe --executor sequential --cmake-args -DBUILD_TESTING=OFF -DCMAKE_CXX_COMPILER=${resolved.request.compiler}\n/scratch/build/loop_environment_probe/smoke`;
  if (!await run("CMAKE_BUILD", script, 120000)) return receipt(resolved, probes, "CMAKE_BUILD", []);
  if (resolved.request.runtime_probe === "ros2-loopback") {
    await writeFile(join(source, "runtime.py"), RUNTIME_PROBE, { flag: "wx" });
    if (!await run("ROS_RUNTIME", "/usr/bin/python3 /source/runtime.py", 15000)) return receipt(resolved, probes, "ROS_RUNTIME", []);
  }
  await assertResolvedEnvironment(resolved, true);
  return receipt(resolved, probes, null, []);
}
export async function assertValidationEnvironmentCurrent(resolved: ResolvedValidationEnvironment, readiness: ValidationReadinessReceipt): Promise<void> {
  const { digest: expected, ...content } = readiness;
  if (digest(content) !== expected || readiness.status !== "READY" || readiness.environment_digest !== resolved.environment_digest || readiness.request_digest !== resolved.request_digest || readiness.profile_digest !== resolved.profile_digest || readiness.closure_manifest_digest !== resolved.closure_manifest_digest || readiness.failure_stage !== null || !readiness.probes.every(probePassed)) throw new LoopError("HARNESS_DRIFT", "Validation readiness is absent, failed, stale or altered.");
  const stages = readiness.probes.map(probe => probe.stage);
  if (stages.join(",") !== (resolved.request.runtime_probe === "ros2-loopback" ? "TOOLS,DEPENDENCIES,CMAKE_BUILD,ROS_RUNTIME" : "TOOLS,DEPENDENCIES,CMAKE_BUILD")) throw new LoopError("HARNESS_DRIFT", "Validation readiness has incomplete probes.");
  await assertResolvedEnvironment(resolved, true);
}
