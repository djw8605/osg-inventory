/* eslint-disable @typescript-eslint/no-explicit-any */
export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: any;
  data?: Record<string, string>;
  [k: string]: unknown;
}

export interface EntryPoint {
  cluster: string;
  namespace: string;
  path: string;
  enabled: boolean;
  note?: string;
}

export interface HelmRepoConfig {
  name: string;
  namespace?: string;
  url: string;
}

export interface InventoryConfig {
  repo: { url: string; branch: string };
  entrypoints: EntryPoint[];
  kubeconfigs: Record<string, string>;
  helmRepositories: HelmRepoConfig[];
}

export type RootOrigin = "entrypoint" | "flux-kustomization" | "helmrelease";

export interface RootSummary {
  cluster: string;
  namespace: string;
  path: string;
  origin: RootOrigin;
  parent?: string;
  status: "ok" | "failed";
}

export interface Located {
  obj: K8sObject;
  cluster: string;
  namespace: string;
  rootPath: string;
  /** Root paths from the entry point down to rootPath (entry → Flux hop → HelmRelease). */
  rootChain?: string[];
}

export interface RenderError {
  cluster: string;
  namespace: string;
  path: string;
  stage: "kustomize" | "helm" | "hop";
  object?: string;
  message: string;
}

export type EndpointType = "http" | "tcp" | "loadbalancer" | "host";

export interface PortInfo {
  port: number;
  protocol: string;
  name?: string;
}

export interface ContainerInfo {
  name: string;
  image: string;
  primary: boolean;
  command?: string[];
  args?: string[];
  ports: { name?: string; containerPort: number; hostPort?: number; protocol?: string }[];
  env: { name: string; value?: string; from?: string }[];
  mounts: {
    mountPath: string;
    configMap?: string;
    secret?: string;
    configMapData?: Record<string, string>;
  }[];
}

export interface BackendWorkload {
  kind: string;
  name: string;
  containers: ContainerInfo[];
  customResource?: { kind: string; name: string; version?: string; spec: unknown };
}

export interface Backend {
  services: { name: string; port: string | number }[];
  workloads: BackendWorkload[];
  unresolved?: string;
}

export interface EndpointDetail {
  hosts: string[];
  paths: string[];
  ports: PortInfo[];
  tls: boolean;
}

export interface EndpointRecord {
  key: string;
  cluster: string;
  namespace: string;
  sourceKind: string;
  sourceName: string;
  sourcePath: string;
  type: EndpointType;
  address: string;
  addressSource?: string;
  detail: EndpointDetail;
  backend: Backend;
  primaryImage?: string;
  notes: string[];
  contextHash: string;
  /** Root paths this endpoint was reached through; a failure of any of them keeps it. */
  rootChain?: string[];
}

export interface EndpointRow extends EndpointRecord {
  id: number;
  currentScanId: number | null;
  firstSeen: string;
  lastSeen: string;
  removedAt: string | null;
  nextScanAt: string | null;
  needsRescan: boolean;
  lastScannedAt: string | null;
  scanFailures: number;
}

export type Role = "server" | "framework" | "runtime" | "application" | "proxy" | "sidecar";
export type Confidence = "high" | "medium" | "low";

export interface Component {
  container: string;
  name: string;
  displayName: string;
  version: string | null;
  role: Role;
  evidence: string;
  confidence: Confidence;
  unverified: boolean;
}

export interface ScanOutput {
  summary: string;
  components: Component[];
}

export interface WorkerEnv {
  inventoryConfig: string;
  gitSshKeyPath?: string;
  repoPath?: string;
  syncIntervalMs: number;
  scanIntervalMs: number;
  rescanAfterMs: number;
  nrpApiBase: string;
  nrpApiKey?: string;
  nrpModel?: string;
  dbPath: string;
  workDir: string;
  /** Scratch space for pulled image layouts; an emptyDir in Kubernetes, never the database volume. */
  tmpDir: string;
  /** CycloneDX SBOMs the scans write, one per image digest, for Dependency-Track. */
  sbomDir: string;
  registryAuth?: string;
  /** Set when DT_URL and DT_API_KEY are: the worker loads the inventory into Dependency-Track. */
  dependencyTrack?: { url: string; apiKey: string; intervalMs: number };
  /** Set when BACKUP_S3_URL is: the worker uploads snapshots of the database to that bucket. */
  backup?: {
    endpoint: string;
    bucket: string;
    prefix: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    intervalMs: number;
  };
}
