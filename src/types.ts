import type { SecurityOptions, SecurityPolicy } from "./security-policy";
import type { OsvStore } from "./osv-store";
import type { LocalPackages } from "./local-packages";
import type { GitHubReleaseRule } from "./github-release-policy";
import type { SyncedReleases } from "./release-sync";
import type { PackageSources } from "./package-sources";

export type MiopaMode = "record" | "enforce" | "through";

export type PinRule = {
  kind: "pin";
  integrity?: string;
  value: string;
  [key: string]: unknown;
};

export type RangeRule = {
  kind: "range";
  value: string;
  [key: string]: unknown;
};

export type PassRule = {
  kind: "pass";
  [key: string]: unknown;
};

export type ManualRule = PinRule | RangeRule | PassRule;
export type AllowlistRule = ManualRule | PinRule;

export type AllowlistPackageEntry = {
  manual?: ManualRule[];
  generated: PinRule[];
  [key: string]: unknown;
};

export type Allowlist = {
  $schema?: string;
  packages: Record<string, AllowlistPackageEntry>;
  [key: string]: unknown;
};

export type AllowDecision = {
  allowed: boolean;
  matchedRule?: string;
  matchedRuleKind?: "pin" | "range" | "pass";
  packageName: string;
};

export type NpmAuthEntry = {
  registryKey: string;
  token?: string;
  auth?: string;
  username?: string;
  password?: string;
};

export type NpmConfig = {
  defaultRegistry: string;
  scopeRegistries: Record<string, string>;
  authEntries: NpmAuthEntry[];
};

export type StartCommandOptions = {
  unreserve?: string[];
  sharedPolicy?: import("./policy-source").SharedPolicySource;
  security?: SecurityOptions;
  mode: MiopaMode;
  githubReleases?: Record<string, GitHubReleaseRule>;
  packageSources?: Record<string, string>;
  allowlistPath?: string;
  configPath: string;
  exposeRequestIdHeader: boolean;
  host: string;
  localDir?: string;
  logFilePath?: string;
  port: number;
  upstreamRegistry?: string;
  cwd: string;
};

export type GenerateAllowlistCommandOptions = {
  cwd: string;
  logsPath?: string;
  lockfilePath?: string;
  projectsPath?: string;
  outPath: string;
  plan?: boolean;
  apply?: string;
  json?: boolean;
  serverDir?: string;
  config?: string;
  policyFile?: string;
};

export type AuditEvent = {
  event:
    | "metadata_allowed"
    | "metadata_blocked"
    | "tarball_allowed"
    | "tarball_head"
    | "tarball_blocked"
    | "source_blocked"
    | "passthrough";
  timestamp: string;
  requestId: string;
  package: string | null;
  version: string | null;
  mode: MiopaMode;
  upstream: string;
  registryOrigin?: string;
  reason: string;
  statusCode?: number;
  matchedRule?: string;
  userAgent?: string | null;
  requestPath?: string;
  requestedSpec?: string | null;
};

export type RuntimeContext = {
  credentialVariables?: ReadonlySet<string>;
  security?: SecurityPolicy;
  osv?: OsvStore;
  rules: import("./registry-rules").RegistryRules;
  releaseCache: SyncedReleases;
  localPackages: LocalPackages;
  packageSources: PackageSources;
  reassign(sources: StartCommandOptions["packageSources"], releaseNames: Iterable<string>): PackageSources;
  logger: {
    log(event: AuditEvent): void;
    close(): Promise<void>;
  };
  mode: MiopaMode;
  npmConfig: NpmConfig;
  options: import("./policy-document").EffectiveOptions;
};
