import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import {
  HarnessDriverClient,
  type BrokerEvent,
  type ListAgent,
  type RuntimeSpawnOptions,
  type SendMessageInput,
  type SpawnedAgentHandle,
  type SpawnPtyInput,
} from '@agent-relay/harness-driver';
import { RelayCast, RelayError, type AgentClient } from '@relaycast/sdk';

const BROKER_CONNECTION_FILENAME = 'connection.json';
const SHARED_BROKER_LOCK_DIRNAME = '.relayflows-start.lock';
const SHARED_BROKER_LEASE_DIRNAME = 'relayflows-runs';
const SHARED_BROKER_OWNER_FILENAME = 'relayflows-owner.json';
const SHARED_BROKER_LOCK_POLL_MS = 200;
const SHARED_BROKER_DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const BROKER_OPERATION_MAX_ATTEMPTS = 3;
const BROKER_OPERATION_RETRY_DELAY_MS = 1_000;
/**
 * Workspace provisioning runs BEFORE step one, so a single transient failure
 * there kills the whole run with zero steps executed and an error that says
 * nothing about the user's flow ("Service Unavailable"). Relaycast sheds load
 * with 503 under database pressure, which is exactly the shape worth retrying.
 */
const WORKSPACE_PROVISION_MAX_ATTEMPTS = 4;
const WORKSPACE_PROVISION_RETRY_DELAY_MS = 1_000;
const WORKSPACE_PROVISION_MAX_RETRY_AFTER_MS = 15_000;
/**
 * Broker startup also registers with Relaycast, so it fails the same way and
 * for the same reason as workspace provisioning — before step one, taking the
 * whole run with it.
 */
const BROKER_SPAWN_MAX_ATTEMPTS = 3;
const BROKER_SPAWN_RETRY_DELAY_MS = 2_000;

/** One engine origin for workspace, observer, broker, and child-agent calls. */
export const DEFAULT_RELAYCAST_BASE_URL = 'https://api.relaycast.dev';

/**
 * Names the setup call that failed, so a pre-step-one failure is diagnosable
 * from the run record alone.
 *
 * A bare `Service Unavailable` in a failed run is unattributable: three
 * separate calls happen before the first step (workspace provisioning, observer
 * minting, broker startup) and any of them can produce it. On 2026-09-10 that
 * ambiguity meant the failing call had to be GUESSED from a run record, which
 * is a poor basis for choosing what to fix.
 */
export function describeSetupFailure(stage: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const tagged = new Error(`[setup:${stage}] ${message}`);
  if (error instanceof Error && error.stack) tagged.stack = error.stack;
  (tagged as { cause?: unknown }).cause = error;
  (tagged as { setupStage?: string }).setupStage = stage;
  return tagged;
}

/**
 * Resolve and validate the Relaycast engine origin once at the runner boundary.
 *
 * The broker has a different hosted default than RelayFlows, so omitting this
 * value from its environment can pair a freshly-created workspace with the
 * wrong engine. Empty values retain the broker's "unset" semantics; malformed
 * non-empty values fail before credentials are sent anywhere.
 */
export function resolveRelaycastBaseUrl(
  optionEnv: Record<string, string | undefined>,
  processEnv: Record<string, string | undefined> = {}
): string {
  const configured = [
    optionEnv.RELAYCAST_BASE_URL,
    optionEnv.RELAY_BASE_URL,
    processEnv.RELAYCAST_BASE_URL,
    processEnv.RELAY_BASE_URL,
  ]
    .map((value) => value?.trim())
    .find((value): value is string => Boolean(value));
  const value = configured ?? DEFAULT_RELAYCAST_BASE_URL;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid Relaycast base URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Relaycast base URL must use http or https: ${value}`);
  }
  if (!parsed.hostname) {
    throw new Error(`Relaycast base URL must include a hostname: ${value}`);
  }
  const isLoopbackHost =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]' ||
    parsed.hostname.endsWith('.localhost');
  if (parsed.protocol === 'http:' && !isLoopbackHost) {
    throw new Error(`Relaycast base URL must use https except for loopback hosts: ${value}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Relaycast base URL must not include a query or fragment: ${value}`);
  }

  // URL#origin normalizes hostname casing and removes default ports. Keep a
  // configured path (some self-hosted deployments mount the API below one),
  // while removing insignificant trailing slashes.
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export type BrokerTransportMode = 'legacy' | 'shadow' | 'adapter';

export interface BrokerRunContext {
  runId: string;
  brokerName: string;
  channel: string;
  relaycastDisabled: boolean;
}

export interface BrokerTransportHooks {
  onEvent: (event: BrokerEvent) => void;
  onLog: (message: string) => void;
  getActiveAgentNames: () => string[];
}

/** Broker-owned lifecycle handle returned to the workflow runtime. */
export interface BrokerAgentHandle {
  readonly name: string;
  readonly runtime: SpawnedAgentHandle['runtime'];
  readonly exitCode: number | undefined;
  readonly exitSignal: string | undefined;
  waitForExit(timeoutMs?: number): ReturnType<SpawnedAgentHandle['waitForExit']>;
  waitForIdle(timeoutMs?: number): ReturnType<SpawnedAgentHandle['waitForIdle']>;
  release(reason?: string): Promise<{ name: string }>;
}

/**
 * Broker transport boundary used by WorkflowRunner.
 *
 * Implementations own broker connection/recovery, event subscription, worker
 * lifecycle operations, Relaycast messaging, and shared lock/lease files.
 */
export interface BrokerTransportPort {
  readonly mode: BrokerTransportMode;
  readonly apiKey: string | undefined;
  readonly apiKeyAutoCreated: boolean;
  readonly connected: boolean;
  ensureApiKey(channel: string): Promise<void>;
  /**
   * Forget a workspace key this transport auto-created for the finished run.
   * Caller-supplied keys (RELAY_API_KEY) are kept; they are re-read anyway.
   */
  releaseRunApiKey(): void;
  start(context: BrokerRunContext, hooks: BrokerTransportHooks): Promise<void>;
  spawnPty(input: SpawnPtyInput, operation: string): Promise<BrokerAgentHandle>;
  listAgents(operation: string): Promise<ListAgent[]>;
  release(name: string, reason: string | undefined, operation: string): Promise<{ name: string }>;
  sendMessage(input: SendMessageInput, operation: string): Promise<{ event_id: string; targets: string[] }>;
  /** Returns `pty` when written to stdin and `message` for the compatibility fallback. */
  sendInput(name: string, text: string, operation: string): Promise<'pty' | 'message'>;
  createAndJoinChannel(channel: string, topic?: string): Promise<void>;
  startExternalAgentHeartbeat(name: string, persona?: string): Promise<(() => void) | undefined>;
  inviteAgent(channel: string, name: string): Promise<void>;
  postToChannel(channel: string, text: string): Promise<void>;
  shutdown(): Promise<void>;
}

export interface HarnessBrokerTransportOptions {
  mode?: BrokerTransportMode;
  cwd: string;
  relay?: RuntimeSpawnOptions;
  resolveRelayEnv?: () => NodeJS.ProcessEnv | undefined;
  /** Runner log sink, used before `start()` supplies hooks (e.g. provisioning retries). */
  onLog?: (message: string) => void;
  /** Current run's abort signal; setup retries stop as soon as it fires. */
  getAbortSignal?: () => AbortSignal | undefined;
}

interface BrokerConnectionFile {
  url: string;
  api_key: string;
  pid: number;
  port?: number;
}

interface SharedBrokerLease {
  stateDir: string;
  connectionPath: string;
  ownerPath: string;
  leasePath: string;
  startedBroker: boolean;
}

function parseBrokerConnectionFile(raw: string): BrokerConnectionFile | null {
  try {
    const conn = JSON.parse(raw);
    if (
      typeof conn.url === 'string' &&
      typeof conn.api_key === 'string' &&
      typeof conn.pid === 'number' &&
      conn.pid > 0
    ) {
      return conn as BrokerConnectionFile;
    }
  } catch {
    // Invalid JSON is handled as no reusable broker.
  }
  return null;
}

function readBrokerConnectionFile(connectionPath: string): BrokerConnectionFile | null {
  try {
    return parseBrokerConnectionFile(readFileSync(connectionPath, 'utf-8'));
  } catch {
    return null;
  }
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function safeUnlinkSync(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Best-effort cleanup.
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve the rollout selector without changing the legacy default. */
export function resolveBrokerTransportMode(
  explicitMode?: BrokerTransportMode,
  env: NodeJS.ProcessEnv = process.env
): BrokerTransportMode {
  const candidate = explicitMode ?? env.RELAYFLOWS_INTEGRATION_TRANSPORT ?? 'legacy';
  if (candidate === 'legacy' || candidate === 'shadow' || candidate === 'adapter') {
    return candidate;
  }
  throw new Error(
    `Invalid broker transport mode "${candidate}". Expected legacy, shadow, or adapter.`
  );
}

class HarnessBrokerAgentHandle implements BrokerAgentHandle {
  constructor(private readonly inner: SpawnedAgentHandle) {}

  get name(): string {
    return this.inner.name;
  }

  get runtime(): SpawnedAgentHandle['runtime'] {
    return this.inner.runtime;
  }

  get exitCode(): number | undefined {
    return this.inner.exitCode;
  }

  get exitSignal(): string | undefined {
    return this.inner.exitSignal;
  }

  waitForExit(timeoutMs?: number): ReturnType<SpawnedAgentHandle['waitForExit']> {
    return this.inner.waitForExit(timeoutMs);
  }

  waitForIdle(timeoutMs?: number): ReturnType<SpawnedAgentHandle['waitForIdle']> {
    return this.inner.waitForIdle(timeoutMs);
  }

  release(reason?: string): Promise<{ name: string }> {
    return this.inner.release(reason);
  }
}

/** Legacy-compatible transport backed by the published harness-driver and Relaycast SDK. */
export class HarnessBrokerTransport implements BrokerTransportPort {
  readonly mode: BrokerTransportMode;
  private readonly cwd: string;
  private readonly relayOptions: RuntimeSpawnOptions;
  private readonly resolveRelayEnv: () => NodeJS.ProcessEnv | undefined;
  private readonly onLog?: (message: string) => void;
  private readonly getAbortSignal: () => AbortSignal | undefined;
  private relay?: HarnessDriverClient;
  private context?: BrokerRunContext;
  private hooks?: BrokerTransportHooks;
  private recoveryPromise?: Promise<void>;
  private relaycast?: RelayCast;
  private relaycastAgent?: AgentClient;
  private _apiKey?: string;
  private _apiKeyAutoCreated = false;
  /** @internal retained for focused lock/lease tests. */
  private sharedBrokerLease?: SharedBrokerLease;
  private listenerDisposers: Array<() => void> = [];

  constructor(options: HarnessBrokerTransportOptions) {
    this.mode = options.mode ?? 'legacy';
    this.cwd = options.cwd;
    this.relayOptions = options.relay ?? {};
    this.resolveRelayEnv = options.resolveRelayEnv ?? (() => undefined);
    this.onLog = options.onLog;
    this.getAbortSignal = options.getAbortSignal ?? (() => undefined);
  }

  get apiKey(): string | undefined {
    return this._apiKey;
  }

  get apiKeyAutoCreated(): boolean {
    return this._apiKeyAutoCreated;
  }

  get connected(): boolean {
    return this.relay !== undefined;
  }

  async ensureApiKey(channel: string): Promise<void> {
    if (this._apiKey) return;

    const envKey = this.relayOptions.env?.RELAY_API_KEY ?? process.env.RELAY_API_KEY;
    if (envKey) {
      this._apiKey = envKey;
      return;
    }

    // Always create a fresh workspace — each run gets full isolation.
    const workspaceName = `relay-${channel}-${randomBytes(4).toString('hex')}`;
    const baseUrl = this.getRelaycastBaseUrl();
    const signal = this.getAbortSignal();

    // Retry transient upstream failures. This call happens before any step
    // runs, so giving up here fails the run with zero steps and an opaque
    // message. A 5xx or a dropped connection is the service shedding load, not
    // a problem with the flow; a 4xx is the caller's fault and must not retry.
    //
    // The BODY READ is inside the attempt on purpose. `fetch` resolves as soon
    // as headers arrive, so a connection that drops mid-body rejects at
    // `res.json()` — after the loop, if parsing sits outside it — and that
    // transient failure would kill the run exactly like an unretried 503.
    let parsed: Record<string, any> | undefined;
    let failure: { kind: 'network'; error: unknown } | { kind: 'http'; status: number; detail: string } | undefined;
    for (let attempt = 1; attempt <= WORKSPACE_PROVISION_MAX_ATTEMPTS; attempt++) {
      // Both must be cleared per attempt. Leaving a previous response in scope
      // makes a later network rejection read the OLD response's `Retry-After`,
      // so a stale 3600s header would stall every subsequent retry instead of
      // applying the intended linear backoff.
      let res: Response | undefined;
      failure = undefined;
      try {
        res = await fetch(`${baseUrl}/v1/workspaces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: workspaceName }),
          ...(signal ? { signal } : {}),
        });
        if (res.ok) {
          parsed = (await res.json()) as Record<string, any>;
        } else {
          failure = { kind: 'http', status: res.status, detail: await res.text() };
        }
      } catch (error) {
        failure = { kind: 'network', error };
      }

      if (!failure) break;
      const retryable = failure.kind === 'network' || failure.status >= 500;
      if (!retryable || attempt >= WORKSPACE_PROVISION_MAX_ATTEMPTS) break;

      // Honour Retry-After only from THIS attempt's response, capped so a large
      // or malformed value cannot stall the run indefinitely.
      const retryAfterMs =
        failure.kind === 'http' ? this.parseRetryAfterMs(res?.headers?.get('retry-after')) : undefined;
      const backoffMs = WORKSPACE_PROVISION_RETRY_DELAY_MS * attempt;
      const reason = failure.kind === 'network' ? 'network error' : `HTTP ${failure.status}`;
      this.log(
        `Relaycast workspace provisioning failed (${reason}); retrying ${attempt}/${WORKSPACE_PROVISION_MAX_ATTEMPTS - 1}...`
      );
      await this.abortableDelay(Math.max(retryAfterMs ?? 0, backoffMs));
      // An abort during the delay must not start another provisioning request.
      this.checkAborted();
    }

    if (failure?.kind === 'network') {
      const message =
        failure.error instanceof Error ? failure.error.message : String(failure.error);
      throw describeSetupFailure(
        'workspace-provisioning',
        new Error(
          `Failed to reach Relaycast to create a workspace after ${WORKSPACE_PROVISION_MAX_ATTEMPTS} attempts: ${message}`
        )
      );
    }
    if (failure?.kind === 'http') {
      const suffix =
        failure.status >= 500
          ? ` (still failing after ${WORKSPACE_PROVISION_MAX_ATTEMPTS} attempts; Relaycast is shedding load, not a problem with this flow)`
          : '';
      throw describeSetupFailure(
        'workspace-provisioning',
        new Error(`Failed to auto-create Relaycast workspace: ${failure.status} ${failure.detail}${suffix}`)
      );
    }
    if (!parsed) {
      throw describeSetupFailure(
        'workspace-provisioning',
        new Error('Failed to auto-create Relaycast workspace: no response')
      );
    }

    const body = parsed;
    const data = (body.data ?? body) as Record<string, any>;
    const apiKey = data.api_key as string;

    if (!apiKey) {
      throw new Error('Relaycast workspace response missing api_key');
    }

    this._apiKey = apiKey;
    this._apiKeyAutoCreated = true;

    // Best-effort: push the key to a co-running dashboard (agent-relay up) so it
    // can make Relaycast API calls without any file or manual env var setup.
    const dashboardPort = process.env.AGENT_RELAY_DASHBOARD_PORT || '3888';
    fetch(`http://127.0.0.1:${dashboardPort}/api/relay-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
      .then((res) => {
        if (!res.ok) {
          console.warn(`[WorkflowRunner] dashboard key push failed: HTTP ${res.status}`);
        }
      })
      .catch(() => {
        // Dashboard not running — silently ignore.
      });
  }

  releaseRunApiKey(): void {
    if (!this._apiKeyAutoCreated) return;
    this._apiKey = undefined;
    this._apiKeyAutoCreated = false;
  }

  async start(context: BrokerRunContext, hooks: BrokerTransportHooks): Promise<void> {
    this.context = context;
    this.hooks = hooks;
    this.relaycast = undefined;
    this.relaycastAgent = undefined;
    await this.startOrReuseSharedBroker(context);
    if (!this.relay) {
      throw new Error('Broker client was not initialized');
    }
    this.wireRelayClient();
  }

  async spawnPty(input: SpawnPtyInput, operation: string): Promise<BrokerAgentHandle> {
    const handle = await this.withBrokerRecovery(operation, (relay) => relay.spawnPty(input));
    return new HarnessBrokerAgentHandle(handle);
  }

  listAgents(operation: string): Promise<ListAgent[]> {
    return this.withBrokerRecovery(operation, (relay) => relay.listAgents());
  }

  release(name: string, reason: string | undefined, operation: string): Promise<{ name: string }> {
    return this.withBrokerRecovery(operation, (relay) => relay.release(name, reason));
  }

  sendMessage(
    input: SendMessageInput,
    operation: string
  ): Promise<{ event_id: string; targets: string[] }> {
    return this.withBrokerRecovery(operation, (relay) => relay.sendMessage(input));
  }

  async sendInput(name: string, text: string, operation: string): Promise<'pty' | 'message'> {
    const relay = this.relay;
    if (!relay) {
      throw new Error(`Broker unavailable while ${operation}`);
    }
    if (typeof relay.sendInput === 'function') {
      await relay.sendInput(name, `${text}\r`);
      return 'pty';
    }
    await this.sendMessage({ from: 'workflow-runner', to: name, text }, operation);
    return 'message';
  }

  async createAndJoinChannel(channel: string, topic?: string): Promise<void> {
    const agent = await this.ensureRelaycastRunnerAgent();
    try {
      await agent.channels.create({ name: channel, ...(topic ? { topic } : {}) });
    } catch (error) {
      if (!(error instanceof RelayError && error.code === 'name_conflict')) {
        throw error;
      }
    }
    await agent.channels.join(channel);
  }

  async startExternalAgentHeartbeat(
    name: string,
    persona?: string
  ): Promise<(() => void) | undefined> {
    const agent = await this.registerRelaycastExternalAgent(name, persona);
    if (!agent) return undefined;
    const beat = () => {
      agent.heartbeat().catch(() => {});
    };
    const timer = setInterval(beat, 30_000);
    timer.unref();
    beat();
    return () => clearInterval(timer);
  }

  async inviteAgent(channel: string, name: string): Promise<void> {
    const agent = await this.ensureRelaycastRunnerAgent();
    await agent.channels.invite(channel, name);
  }

  async postToChannel(channel: string, text: string): Promise<void> {
    const agent = await this.ensureRelaycastRunnerAgent();
    await agent.send(channel, text);
  }

  async shutdown(): Promise<void> {
    this.clearRelayListeners();
    const relay = this.relay;
    const lease = this.sharedBrokerLease;
    this.sharedBrokerLease = undefined;
    this.relay = undefined;
    this.recoveryPromise = undefined;

    if (!relay) {
      if (lease) safeUnlinkSync(lease.leasePath);
      this.resetRunState();
      return;
    }

    if (!lease) {
      await relay.shutdown();
      this.resetRunState();
      return;
    }

    safeUnlinkSync(lease.leasePath);
    const liveLeases = this.countLiveSharedBrokerLeases(lease.stateDir);
    if (liveLeases === 0 && (lease.startedBroker || this.isWorkflowOwnedSharedBroker(lease))) {
      await relay.shutdown();
      safeUnlinkSync(lease.connectionPath);
      safeUnlinkSync(lease.ownerPath);
    } else {
      this.disconnectRelayClient(relay);
    }
    this.resetRunState();
  }

  private log(message: string): void {
    if (this.hooks) this.hooks.onLog(message);
    else this.onLog?.(message);
  }

  /** Plain backoff sleep; a method so focused tests can skip real waits. */
  private delay(ms: number): Promise<void> {
    return sleepMs(ms);
  }

  private checkAborted(): void {
    if (this.getAbortSignal()?.aborted) {
      throw new Error('Workflow aborted');
    }
  }

  /**
   * A delay that gives up as soon as the run is aborted.
   *
   * Retry backoff must not outlive a cancellation: with a clamped 15s
   * `Retry-After` plus linear backoff, a plain delay would keep an aborted run
   * sleeping for tens of seconds and then issue another request.
   */
  private abortableDelay(ms: number): Promise<void> {
    const signal = this.getAbortSignal();
    if (!signal) return this.delay(ms);
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Parse a Retry-After header. Supports both forms in RFC 9110: delay-seconds
   * and an HTTP-date. Returns undefined when absent or unparseable, and clamps
   * to a ceiling so a hostile or mistaken value cannot stall a run.
   */
  private parseRetryAfterMs(header: string | null | undefined): number | undefined {
    if (!header) return undefined;
    const trimmed = header.trim();
    if (!trimmed) return undefined;
    const seconds = Number(trimmed);
    const ms = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(trimmed) - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return undefined;
    return Math.min(ms, WORKSPACE_PROVISION_MAX_RETRY_AFTER_MS);
  }

  private disconnectRelayClient(relay: HarnessDriverClient): void {
    const disconnect = (relay as { disconnect?: () => void }).disconnect;
    if (typeof disconnect === 'function') {
      disconnect.call(relay);
    }
  }

  private resetRunState(): void {
    this.context = undefined;
    this.hooks = undefined;
    this.relaycast = undefined;
    this.relaycastAgent = undefined;
  }

  private wireRelayClient(): void {
    const relay = this.relay;
    const hooks = this.hooks;
    if (!relay || !hooks) return;
    this.clearRelayListeners();
    this.listenerDisposers.push(relay.onEvent(hooks.onEvent));
    const unsubBrokerExit = relay.onBrokerExit?.((info) => {
      if (this.relay?.brokerPid === info.pid) {
        this.relay = undefined;
      }
      hooks.onLog(
        `Broker exited (pid: ${info.pid ?? '?'}, code: ${info.code ?? '?'}, signal: ${info.signal ?? '?'})`
      );
    });
    if (unsubBrokerExit) this.listenerDisposers.push(unsubBrokerExit);
    relay.connectEvents();
  }

  private clearRelayListeners(): void {
    for (const dispose of this.listenerDisposers) {
      try {
        dispose();
      } catch {
        // Best-effort event cleanup.
      }
    }
    this.listenerDisposers = [];
  }

  private isRetryableProtocolError(error: unknown): boolean {
    const candidate = error as { retryable?: unknown; status?: unknown; message?: unknown } | undefined;
    if (candidate?.retryable === true) return true;
    if (typeof candidate?.status === 'number' && candidate.status >= 500) return true;
    const message = typeof candidate?.message === 'string' ? candidate.message : '';
    return /\b(fetch failed|econn|enotfound|eai_again|socket hang up|network|service unavailable|timed out)\b/i.test(
      message
    );
  }

  private async recoverBroker(reason: string): Promise<void> {
    const context = this.context;
    const hooks = this.hooks;
    if (!context || !hooks) {
      throw new Error(`Broker unavailable and no recovery context exists (${reason})`);
    }
    if (this.recoveryPromise) {
      await this.recoveryPromise;
      return;
    }
    const activeAgents = hooks.getActiveAgentNames();
    if (activeAgents.length > 0) {
      throw new Error(
        `Broker recovery is unsafe while ${activeAgents.length} agent${activeAgents.length === 1 ? ' is' : 's are'} still active: ${activeAgents.slice(0, 3).join(', ')}`
      );
    }

    this.recoveryPromise = (async () => {
      hooks.onLog(`Broker unavailable (${reason}); restarting...`);
      await this.shutdown().catch(() => undefined);
      await this.start(context, hooks);
      hooks.onLog('Broker restarted');
    })();
    try {
      await this.recoveryPromise;
    } finally {
      this.recoveryPromise = undefined;
    }
  }

  private async withBrokerRecovery<T>(
    operation: string,
    work: (relay: HarnessDriverClient) => Promise<T>
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= BROKER_OPERATION_MAX_ATTEMPTS; attempt++) {
      const relay = this.relay;
      if (!relay) {
        lastError = new Error(`Broker unavailable while ${operation}`);
      } else {
        try {
          return await work(relay);
        } catch (error) {
          lastError = error;
          if (!this.isRetryableProtocolError(error)) throw error;
        }
      }
      if (attempt >= BROKER_OPERATION_MAX_ATTEMPTS) break;
      await this.recoverBroker(`${operation} failed`);
      await sleepMs(BROKER_OPERATION_RETRY_DELAY_MS * attempt);
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Broker operation failed during ${operation}: ${message}`);
  }

  private getBrokerCwd(): string {
    return this.relayOptions.cwd ?? this.cwd;
  }

  private getBrokerStateDir(brokerCwd: string): string {
    const configured =
      this.relayOptions.binaryArgs?.stateDir ??
      this.relayOptions.env?.AGENT_RELAY_STATE_DIR ??
      process.env.AGENT_RELAY_STATE_DIR;
    return path.resolve(configured ?? path.join(brokerCwd, '.agentworkforce', 'relay'));
  }

  private async tryConnectSharedBroker(
    connectionPath: string,
    brokerCwd: string,
    expectedBaseUrl?: string,
    allowRetireMismatch = false
  ): Promise<HarnessDriverClient | null> {
    const conn = readBrokerConnectionFile(connectionPath);
    if (!conn) {
      return null;
    }

    if (!isPidRunning(conn.pid)) {
      safeUnlinkSync(connectionPath);
      return null;
    }

    let client: HarnessDriverClient;
    try {
      client = HarnessDriverClient.connect({ cwd: brokerCwd, connectionPath });
      await client.getStatus();
    } catch {
      return null;
    }

    if (expectedBaseUrl !== undefined) {
      // `relay_base_url` was added to the broker session after the pinned
      // harness-driver release. Treat its absence as an older broker's
      // missing capability; brokers that report an origin are checked
      // strictly so a known mismatch is never reused.
      const getSession = (client as { getSession?: () => Promise<unknown> }).getSession;
      if (typeof getSession === 'function') {
        let session: unknown;
        try {
          session = await getSession.call(client);
        } catch {
          this.disconnectRelayClient(client);
          return null;
        }
        const reportedRelayBaseUrl =
          session && typeof session === 'object' && 'relay_base_url' in session
            ? (session as { relay_base_url?: unknown }).relay_base_url
            : undefined;
        if (typeof reportedRelayBaseUrl === 'string' && reportedRelayBaseUrl.trim()) {
          let reportedBaseUrl: string;
          try {
            reportedBaseUrl = resolveRelaycastBaseUrl({
              RELAYCAST_BASE_URL: reportedRelayBaseUrl,
            });
          } catch {
            if (allowRetireMismatch) {
              await this.retireMismatchedSharedBroker(client, connectionPath, expectedBaseUrl);
              return null;
            }
            this.disconnectRelayClient(client);
            return null;
          }
          if (reportedBaseUrl !== expectedBaseUrl) {
            if (allowRetireMismatch) {
              await this.retireMismatchedSharedBroker(client, connectionPath, expectedBaseUrl);
              return null;
            }
            this.disconnectRelayClient(client);
            return null;
          }
        }
      }
    }
    return client;
  }

  private async retireMismatchedSharedBroker(
    relay: HarnessDriverClient,
    connectionPath: string,
    expectedBaseUrl: string
  ): Promise<void> {
    const lease = this.sharedBrokerLease;
    const otherLiveLeases = lease
      ? this.countLiveSharedBrokerLeases(lease.stateDir, lease.leasePath)
      : 0;
    const workflowOwned = lease ? this.isWorkflowOwnedSharedBroker(lease) : false;
    if (!lease || otherLiveLeases > 0 || !workflowOwned) {
      // The locked probe owns a live transport even when replacement is
      // refused; release it before propagating the fail-closed error.
      this.disconnectRelayClient(relay);
      throw new Error(
        `Cannot replace shared broker for ${expectedBaseUrl}: it is still in use or not workflow-owned`
      );
    }

    try {
      await relay.shutdown();
    } catch (error) {
      this.disconnectRelayClient(relay);
      throw error;
    }
    safeUnlinkSync(connectionPath);
    safeUnlinkSync(lease.ownerPath);
  }

  private async acquireSharedBrokerStartLock(
    stateDir: string,
    startupTimeoutMs: number
  ): Promise<() => void> {
    mkdirSync(stateDir, { recursive: true });
    const lockDir = path.join(stateDir, SHARED_BROKER_LOCK_DIRNAME);
    const deadline = Date.now() + Math.max(startupTimeoutMs + 5_000, 10_000);
    const staleAfterMs = Math.max(startupTimeoutMs * 2, 30_000);
    for (;;) {
      try {
        mkdirSync(lockDir);
        writeFileSync(
          path.join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
          'utf-8'
        );
        return () => rmSync(lockDir, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      try {
        const stats = statSync(lockDir);
        if (Date.now() - stats.mtimeMs > staleAfterMs) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for shared broker startup lock at ${lockDir}`);
      }
      await sleepMs(SHARED_BROKER_LOCK_POLL_MS);
    }
  }

  private createSharedBrokerLease(
    stateDir: string,
    connectionPath: string,
    runId: string,
    startedBroker: boolean
  ): SharedBrokerLease {
    const leaseDir = path.join(stateDir, SHARED_BROKER_LEASE_DIRNAME);
    const ownerPath = path.join(stateDir, SHARED_BROKER_OWNER_FILENAME);
    mkdirSync(leaseDir, { recursive: true });
    const leasePath = path.join(
      leaseDir,
      `${process.pid}-${runId}-${randomBytes(4).toString('hex')}.json`
    );
    writeFileSync(
      leasePath,
      JSON.stringify({ pid: process.pid, runId, startedBroker, createdAt: new Date().toISOString() }),
      'utf-8'
    );
    return { stateDir, connectionPath, ownerPath, leasePath, startedBroker };
  }

  private writeSharedBrokerOwner(lease: SharedBrokerLease): void {
    const conn = readBrokerConnectionFile(lease.connectionPath);
    writeFileSync(
      lease.ownerPath,
      JSON.stringify({ pid: conn?.pid, createdByPid: process.pid, createdAt: new Date().toISOString() }),
      'utf-8'
    );
  }

  private isWorkflowOwnedSharedBroker(lease: SharedBrokerLease): boolean {
    const conn = readBrokerConnectionFile(lease.connectionPath);
    if (!conn) return false;
    try {
      const owner = JSON.parse(readFileSync(lease.ownerPath, 'utf-8')) as { pid?: unknown };
      return owner.pid === conn.pid;
    } catch {
      return false;
    }
  }

  private countLiveSharedBrokerLeases(stateDir: string, excludeLeasePath?: string): number {
    const leaseDir = path.join(stateDir, SHARED_BROKER_LEASE_DIRNAME);
    let entries: Dirent[];
    try {
      entries = readdirSync(leaseDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let live = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const leasePath = path.join(leaseDir, entry.name);
      if (excludeLeasePath && path.resolve(leasePath) === path.resolve(excludeLeasePath)) {
        continue;
      }
      try {
        const lease = JSON.parse(readFileSync(leasePath, 'utf-8')) as { pid?: unknown };
        if (typeof lease.pid === 'number' && lease.pid > 0 && isPidRunning(lease.pid)) {
          live += 1;
        } else {
          safeUnlinkSync(leasePath);
        }
      } catch {
        safeUnlinkSync(leasePath);
      }
    }
    return live;
  }

  private async startOrReuseSharedBroker(context: BrokerRunContext): Promise<void> {
    const brokerCwd = this.getBrokerCwd();
    const stateDir = this.getBrokerStateDir(brokerCwd);
    const connectionPath = path.join(stateDir, BROKER_CONNECTION_FILENAME);
    const startupTimeoutMs =
      this.relayOptions.startupTimeoutMs ?? SHARED_BROKER_DEFAULT_STARTUP_TIMEOUT_MS;
    const expectedBaseUrl = context.relaycastDisabled ? undefined : this.getRelaycastBaseUrl();
    const lease = this.createSharedBrokerLease(stateDir, connectionPath, context.runId, false);
    this.sharedBrokerLease = lease;

    const existing = await this.tryConnectSharedBroker(connectionPath, brokerCwd, expectedBaseUrl);
    if (existing) {
      this.log('Reusing shared broker...');
      this.relay = existing;
      return;
    }

    const releaseLock = await this.acquireSharedBrokerStartLock(stateDir, startupTimeoutMs);
    try {
      const lockedExisting = await this.tryConnectSharedBroker(
        connectionPath,
        brokerCwd,
        expectedBaseUrl,
        true
      );
      if (lockedExisting) {
        this.log('Reusing shared broker...');
        this.relay = lockedExisting;
        return;
      }

      this.log('Starting broker...');
      // relayOptions.env is the caller-configured base (credentials, runtime
      // settings); resolveRelayEnv is the runner's richer per-run resolution
      // and wins where both define a key. Without the base merge, an embedder
      // passing relay.env but no resolveRelayEnv loses its environment.
      const relayEnv: NodeJS.ProcessEnv = {
        ...(this.relayOptions.env ?? {}),
        ...(this.resolveRelayEnv() ?? {}),
        AGENT_RELAY_STATE_DIR: stateDir,
        // Harness-driver/broker has its own hosted default. Always pass the
        // runner's resolved origin so auto-created keys and broker auth land
        // on the same engine, including the default path.
        ...(expectedBaseUrl
          ? { RELAYCAST_BASE_URL: expectedBaseUrl, RELAY_BASE_URL: expectedBaseUrl }
          : {}),
      };
      // Broker startup registers with Relaycast, so it sheds load the same way
      // workspace provisioning does — and it runs before step one, so an
      // unretried blip fails the whole run with zero steps executed.
      const spawnBroker = () =>
        HarnessDriverClient.spawn({
          ...this.relayOptions,
          cwd: brokerCwd,
          brokerName: context.brokerName,
          channels: context.relaycastDisabled ? [] : [context.channel],
          binaryArgs: { ...(this.relayOptions.binaryArgs ?? {}), persist: true, stateDir },
          env: relayEnv,
          requestTimeoutMs: this.relayOptions.requestTimeoutMs ?? 120_000,
          onStderr: (line: string) => {
            const trimmed = line.trim();
            if (!trimmed || (trimmed.startsWith('{') && trimmed.endsWith('}'))) return;
            console.log(`${chalk.dim.yellow('[broker]')} ${line}`);
          },
        });

      let spawnError: unknown;
      for (let attempt = 1; attempt <= BROKER_SPAWN_MAX_ATTEMPTS; attempt++) {
        try {
          this.relay = await spawnBroker();
          spawnError = undefined;
          break;
        } catch (error) {
          spawnError = error;
          // Only transient protocol/network failures are worth another go; a
          // misconfiguration fails identically every time and retrying it just
          // delays a real error behind a longer wait.
          if (!this.isRetryableProtocolError(error) || attempt >= BROKER_SPAWN_MAX_ATTEMPTS) break;
          this.log(
            `Broker startup failed (${error instanceof Error ? error.message : String(error)}); retrying ${attempt}/${BROKER_SPAWN_MAX_ATTEMPTS - 1}...`
          );
          await this.abortableDelay(BROKER_SPAWN_RETRY_DELAY_MS * attempt);
          this.checkAborted();
        }
      }
      if (spawnError !== undefined) {
        throw describeSetupFailure('broker-startup', spawnError);
      }

      lease.startedBroker = true;
      this.writeSharedBrokerOwner(lease);
    } finally {
      releaseLock();
    }
  }

  private getRelaycastBaseUrl(): string {
    return resolveRelaycastBaseUrl(this.relayOptions.env ?? {}, process.env);
  }

  private getRelaycastClient(): RelayCast {
    if (!this._apiKey) throw new Error('No Relaycast API key available');
    if (!this.relaycast) {
      this.relaycast = new RelayCast({ apiKey: this._apiKey, baseUrl: this.getRelaycastBaseUrl() });
    }
    return this.relaycast;
  }

  private async ensureRelaycastRunnerAgent(): Promise<AgentClient> {
    if (this.relaycastAgent) return this.relaycastAgent;
    const rc = this.getRelaycastClient();
    let registration;
    try {
      registration = await rc.agents.register({ name: 'WorkflowRunner', type: 'agent' });
    } catch (error) {
      if (error instanceof RelayError && error.code === 'name_conflict') {
        registration = await rc.agents.register({
          name: `WorkflowRunner-${randomBytes(4).toString('hex')}`,
          type: 'agent',
        });
      } else {
        throw error;
      }
    }
    this.relaycastAgent = rc.as(registration.token);
    return this.relaycastAgent;
  }

  private async registerRelaycastExternalAgent(
    name: string,
    persona?: string
  ): Promise<AgentClient | null> {
    const rc = this.getRelaycastClient();
    try {
      const registration = await rc.agents.register({
        name,
        type: 'agent',
        ...(persona ? { persona } : {}),
      });
      return rc.as(registration.token);
    } catch (error) {
      if (error instanceof RelayError && error.code === 'name_conflict') return null;
      throw error;
    }
  }
}
