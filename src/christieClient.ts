import * as dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import * as net from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export type ChristiePowerStatus =
  | 'OFF'
  | 'ON'
  | 'COOLING'
  | 'WARMING'
  | 'AUTO_SHUTDOWN'
  | 'EMERGENCY_SHUTDOWN';

export interface ChristieClientConfig {
  host: string;
  port?: number; // Default: 3002
  mac?: string;
  pollInterval?: number; // seconds, default: 10
  reconnectInterval?: number; // seconds, default: 5
  socketTimeoutMs?: number; // ms, default: 3000
  cooldownGraceSeconds?: number; // seconds, default: 60
  treatCode10AsOn?: boolean; // Whether (PWR!10) outside cooldown should be treated as ON (default: true)
  inputCommandType?: 'SIN' | 'SIN+MAIN' | 'CHA'; // Default: 'SIN'
  onCommand?: string; // Optional custom override, default: '(PWR 1)'
  offCommand?: string; // Optional custom override, default: '(PWR 0)'
  stateCommand?: string; // Optional custom override, default: '(PWR?)'
}

export interface ChristieState {
  power: boolean;
  powerStatus: ChristiePowerStatus;
  rawPowerCode: string | null;
  cooldownRemainingSeconds: number;
  shutterClosed: boolean;
  freeze: boolean;
  osd: boolean;
  pip: boolean;
  currentInput: number;
  currentChannel: number;
  currentTestPattern: number | string;
  currentLensMemory: number;
  currentSizeMode: number;
  lightPower: number; // 0 - 100%
  brightness: number; // 0 - 100%
  contrast: number; // 0 - 100%
  sharpness: number;
  colorSaturation: number;
  gamma: number | string;
  zoom: number;
  focus: number;
  lensHorizontalShift: number;
  lensVerticalShift: number;
  keystone: number;
  warpMap: number;
  edgeBlend: number;
  lampHours: number | null;
  model: string | null;
  serialNumber: string | null;
  firmware: string | null;
  customStates: Map<string, boolean>;
}

export interface LoggerLike {
  info(message: string, ...parameters: unknown[]): void;
  warn(message: string, ...parameters: unknown[]): void;
  error(message: string, ...parameters: unknown[]): void;
  debug(message: string, ...parameters: unknown[]): void;
}

/**
 * Christie Digital Serial / TCP Protocol Client (Default Port 3002).
 *
 * Implements the full Christie ASCII parenthesized command protocol:
 * - Commands: `(CMD <value>)\r\n` or `(CMD+SUB <value>)\r\n`
 * - Queries:  `(CMD?)\r\n` or `(CMD+SUB?)\r\n`
 * - Replies:  `(CMD!<value>)` or `(CMD!<value> "<description>")`
 */
export interface WolTarget {
  broadcastAddress: string;
  localAddress?: string;
  interfaceName?: string;
}

export interface SendWakeOnLanOptions {
  ports?: number[];
  burstCount?: number;
  burstIntervalMs?: number;
  targets?: WolTarget[];
}

export interface SendWakeOnLanResult {
  mac: string;
  targets: string[];
  ports: number[];
  burstCount: number;
  packetsSent: number;
  errors: string[];
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const trimmed = address.trim();
  if (!/^[0-9.]+$/.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (part === '' || (part.length > 1 && part.startsWith('0'))) {
      return null;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/**
 * Computes the directed IPv4 subnet broadcast address from an interface IP and netmask
 * (e.g. `172.16.1.24` + `255.255.255.0` -> `172.16.1.255`).
 */
export function computeIpv4BroadcastAddress(ip: string, netmask: string): string | null {
  const ipOctets = parseIpv4Octets(ip);
  const maskOctets = parseIpv4Octets(netmask);
  if (!ipOctets || !maskOctets) {
    return null;
  }
  return ipOctets
    .map((octet, idx) => (octet | (~maskOctets[idx] & 0xff)) & 0xff)
    .join('.');
}

function isSameIpv4Subnet(ipA: string, ipB: string, netmask: string): boolean {
  const a = parseIpv4Octets(ipA);
  const b = parseIpv4Octets(ipB);
  const mask = parseIpv4Octets(netmask);
  if (!a || !b || !mask) {
    return false;
  }
  return a.every((octet, idx) => (octet & mask[idx]) === (b[idx] & mask[idx]));
}

/**
 * Builds an ordered, deduplicated list of Wake-on-LAN broadcast targets across all active
 * non-internal IPv4 interfaces so WoL works reliably on macOS LaunchDaemons and multi-homed hosts.
 */
export function resolveWolTargets(
  targetHost?: string,
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
): WolTarget[] {
  const ifaces = interfaces ?? networkInterfaces();
  const targetOctets = targetHost ? parseIpv4Octets(targetHost) : null;

  const sameSubnetTargets: WolTarget[] = [];
  const otherInterfaceTargets: WolTarget[] = [];
  const limitedBoundTargets: WolTarget[] = [];
  let hasSameSubnetInterface = false;

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    for (const info of entries || []) {
      const family = info.family as string | number;
      if ((family !== 'IPv4' && family !== 4) || info.internal) {
        continue;
      }
      const broadcast = computeIpv4BroadcastAddress(info.address, info.netmask);
      if (!broadcast) {
        continue;
      }
      const isLinkLocal = info.address.startsWith('169.254.');
      const sameSubnet = Boolean(targetHost && targetOctets && isSameIpv4Subnet(info.address, targetHost, info.netmask));
      const directedTarget: WolTarget = {
        broadcastAddress: broadcast,
        localAddress: info.address,
        interfaceName: ifaceName,
      };

      if (sameSubnet) {
        hasSameSubnetInterface = true;
        sameSubnetTargets.push(directedTarget);
        limitedBoundTargets.push({
          broadcastAddress: '255.255.255.255',
          localAddress: info.address,
          interfaceName: ifaceName,
        });
      } else if (!isLinkLocal) {
        otherInterfaceTargets.push(directedTarget);
      }
    }
  }

  const ordered: WolTarget[] = [
    ...sameSubnetTargets,
    ...otherInterfaceTargets,
    ...limitedBoundTargets,
  ];

  if (targetOctets && !hasSameSubnetInterface) {
    ordered.push({
      broadcastAddress: `${targetOctets[0]}.${targetOctets[1]}.${targetOctets[2]}.255`,
    });
  }

  ordered.push({ broadcastAddress: '255.255.255.255' });

  const seen = new Set<string>();
  const deduped: WolTarget[] = [];
  for (const target of ordered) {
    const key = `${target.localAddress ?? '*'}->${target.broadcastAddress}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(target);
  }

  return deduped;
}

/**
 * Validates that an IPv4 address has exactly 4 octets between 0 and 255.
 * Also permits standard RFC 1123 hostnames (e.g. christie.local).
 */
export function validateChristieHost(host: string): { valid: boolean; reason?: string } {
  if (typeof host !== 'string' || !host.trim()) {
    return { valid: false, reason: 'Host is empty or undefined.' };
  }
  const trimmed = host.trim();

  // If host contains only digits and dots, it is an IPv4 address attempt
  if (/^[0-9.]+$/.test(trimmed)) {
    const octets = trimmed.split('.');
    if (octets.length !== 4) {
      return {
        valid: false,
        reason: `Invalid IPv4 address '${trimmed}': an IPv4 address must contain exactly 4 octets (found ${octets.length}). Example: 172.16.1.247`,
      };
    }
    for (let i = 0; i < octets.length; i++) {
      const octet = octets[i];
      if (octet === '' || isNaN(Number(octet))) {
        return {
          valid: false,
          reason: `Invalid IPv4 address '${trimmed}': octet #${i + 1} is empty or non-numeric.`,
        };
      }
      const num = Number(octet);
      if (num < 0 || num > 255) {
        return {
          valid: false,
          reason: `Invalid IPv4 address '${trimmed}': octet #${i + 1} ('${octet}') is out of range 0-255.`,
        };
      }
      if (octet.length > 1 && octet.startsWith('0')) {
        return {
          valid: false,
          reason: `Invalid IPv4 address '${trimmed}': octet #${i + 1} ('${octet}') cannot have leading zeroes.`,
        };
      }
    }
    return { valid: true };
  }

  // Otherwise hostname / FQDN validation:
  const parts = trimmed.split('.');
  if (parts.some((p) => p.length === 0)) {
    return { valid: false, reason: `Invalid hostname '${trimmed}': consecutive or trailing dots.` };
  }
  const lastPart = parts[parts.length - 1];
  if (/^[0-9]+$/.test(lastPart)) {
    return {
      valid: false,
      reason: `Invalid host '${trimmed}': looks like an incomplete IPv4 address with ${parts.length} octets. IPv4 addresses must have exactly 4 octets.`,
    };
  }

  return { valid: true };
}

export class ChristieClient extends EventEmitter {
  private socket: net.Socket | null = null;
  private isConnecting = false;
  private isDestroyed = false;
  private buffer = '';
  private commandQueue: string[] = [];
  private reconnectTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private transitionTimer?: NodeJS.Timeout;
  private connectTimeoutTimer?: NodeJS.Timeout;
  private initialPollTimer?: NodeJS.Timeout;
  private deferredPowerOnTimer?: NodeJS.Timeout;
  private deferredPowerOnPending = false;
  private powerTransitionTarget: boolean | null = null;
  private powerTransitionUntil = 0;
  private lastPowerOffAt = 0;
  private cooldownUntil = 0;
  private cooldownLoggedForCycle = false;
  private cooldownQueryAttemptedForCycle = false;
  private cooldownQuerySupported: boolean | null = null;
  private pendingPowerOnCommand: string | null = null;
  private pendingPowerOnRetries = 0;
  private lastPowerOnWriteAt = 0;
  private awaitingResponse = false;
  private lastDataReceivedAt = 0;
  private lastProbeSentAt = 0;
  private heartbeatActive = false;
  private expectedPowerState: 'on' | 'off' = 'off';
  private heartbeatLogState: 'awaiting-success' | 'logged-success' | 'awaiting-expected-failure' | 'logged-failure' = 'logged-failure';
  private onCommandSentAt = 0;

  public readonly config: Required<ChristieClientConfig>;
  public state: ChristieState = {
    power: false,
    powerStatus: 'OFF',
    rawPowerCode: null,
    cooldownRemainingSeconds: 0,
    shutterClosed: false,
    freeze: false,
    osd: true,
    pip: false,
    currentInput: 1,
    currentChannel: 1,
    currentTestPattern: 0,
    currentLensMemory: 1,
    currentSizeMode: 1,
    lightPower: 100,
    brightness: 50,
    contrast: 50,
    sharpness: 50,
    colorSaturation: 50,
    gamma: 0,
    zoom: 0,
    focus: 0,
    lensHorizontalShift: 0,
    lensVerticalShift: 0,
    keystone: 0,
    warpMap: 0,
    edgeBlend: 0,
    lampHours: null,
    model: null,
    serialNumber: null,
    firmware: null,
    customStates: new Map(),
  };

  constructor(
    config: ChristieClientConfig,
    private readonly log: LoggerLike,
  ) {
    super();
    const validation = validateChristieHost(config.host);
    if (!validation.valid) {
      this.log.error(`[${config.host}] ${validation.reason}`);
      throw new Error(`[ChristieClient] ${validation.reason}`);
    }

    const parsedCooldown =
      config.cooldownGraceSeconds !== undefined ? Number(config.cooldownGraceSeconds) : 60;
    const cooldownGraceSeconds =
      Number.isFinite(parsedCooldown) && parsedCooldown >= 0 ? parsedCooldown : 60;

    this.config = {
      host: config.host,
      port: config.port || 3002,
      mac: config.mac || '',
      pollInterval: config.pollInterval || 10,
      reconnectInterval: config.reconnectInterval || 5,
      socketTimeoutMs: config.socketTimeoutMs || 3000,
      cooldownGraceSeconds,
      treatCode10AsOn: config.treatCode10AsOn !== undefined ? config.treatCode10AsOn : true,
      inputCommandType: config.inputCommandType || 'SIN',
      onCommand: (typeof config.onCommand === 'string' ? config.onCommand.trim() : '') || '(PWR 1)',
      offCommand: (typeof config.offCommand === 'string' ? config.offCommand.trim() : '') || '(PWR 0)',
      stateCommand: (typeof config.stateCommand === 'string' ? config.stateCommand.trim() : '') || '(PWR?)',
    };
  }

  public start(): void {
    this.isDestroyed = false;
    // Query projector state once at startup so HomeKit reflects actual hardware state
    // without starting continuous heartbeat probing if the projector is off/standby.
    queueMicrotask(() => {
      void this.probeInitialState();
    });
  }

  private async probeInitialState(): Promise<void> {
    if (
      this.isDestroyed ||
      this.heartbeatActive ||
      this.socket ||
      this.isConnecting ||
      this.powerTransitionTarget === true
    ) {
      return;
    }
    try {
      const response = await this.sendOneShot(this.config.stateCommand);
      if (this.isDestroyed || !response) {
        return;
      }
      this.handleIncomingData(response);
      if (this.state.power && !this.heartbeatActive) {
        this.beginHeartbeatProbing();
      }
    } catch {
      // Projector may be powered off / unreachable at startup; heartbeat probing remains inactive until ON.
    }
  }

  public stop(): void {
    this.isDestroyed = true;
    this.heartbeatActive = false;
    this.deferredPowerOnPending = false;
    this.clearTimers();
    this.disconnect();
  }

  public restart(): void {
    this.log.info(`[${this.config.host}] Restarting Christie projector client connection...`);
    this.stop();
    this.isDestroyed = false;
    this.beginHeartbeatProbing();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.transitionTimer) {
      clearInterval(this.transitionTimer);
      this.transitionTimer = undefined;
    }
    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = undefined;
    }
    if (this.initialPollTimer) {
      clearTimeout(this.initialPollTimer);
      this.initialPollTimer = undefined;
    }
    if (this.deferredPowerOnTimer) {
      clearTimeout(this.deferredPowerOnTimer);
      this.deferredPowerOnTimer = undefined;
    }
  }

  private clearTransitionTimer(): void {
    if (this.transitionTimer) {
      clearInterval(this.transitionTimer);
      this.transitionTimer = undefined;
    }
  }

  public isCooldownActive(): boolean {
    return this.cooldownUntil > Date.now();
  }

  public getRemainingCooldownMs(): number {
    return Math.max(0, this.cooldownUntil - Date.now());
  }

  public isPowerOnDeferred(): boolean {
    return this.deferredPowerOnPending;
  }

  private beginHeartbeatProbing(): void {
    this.heartbeatActive = true;
    this.expectedPowerState = 'on';
    this.heartbeatLogState = 'awaiting-success';
    this.onCommandSentAt = Date.now();
    this.startPolling();
    this.connect();
  }

  private recordHeartbeatSuccess(): void {
    if (!this.heartbeatActive) {
      return;
    }
    if (this.heartbeatLogState !== 'logged-success') {
      if (this.expectedPowerState === 'off') {
        this.log.info(
          `[${this.config.host}] Heartbeat succeeded (unexpected state change while in OFF state) — unit is online.`,
        );
        this.expectedPowerState = 'on';
      } else {
        this.log.info(`[${this.config.host}] Heartbeat succeeded — unit is online and responding.`);
      }
      this.heartbeatLogState = 'logged-success';
    }
  }

  private recordHeartbeatFailure(): void {
    if (!this.heartbeatActive) {
      return;
    }
    if (this.expectedPowerState === 'off') {
      if (this.heartbeatLogState !== 'logged-failure') {
        this.log.info(
          `[${this.config.host}] Heartbeat failed as expected in OFF state — quietly probing until next ON command or state change.`,
        );
        this.heartbeatLogState = 'logged-failure';
      }
    } else {
      const bootGraceExpired =
        this.heartbeatLogState === 'awaiting-success' &&
        this.onCommandSentAt > 0 &&
        Date.now() - this.onCommandSentAt > this.config.cooldownGraceSeconds * 1000;
      if (this.heartbeatLogState === 'logged-success' || bootGraceExpired) {
        this.log.warn(
          `[${this.config.host}] Heartbeat failed in ON state — quietly probing until next ON command or state change.`,
        );
        this.heartbeatLogState = 'logged-failure';
      }
    }
  }

  public isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && !this.isConnecting;
  }

  /**
   * Formats a Christie ASCII command ensuring enclosing parentheses `(...)`.
   */
  public static formatCommand(rawCommand: string): string {
    const trimmed = rawCommand.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
      return trimmed;
    }
    return `(${trimmed})`;
  }

  /**
   * Sends a one-shot query/command over a dedicated short-lived TCP connection
   * (equivalent to `printf '(PWR?)\r\n' | nc -w 3 <host> 3002`) and resolves with the reply.
   */
  public sendOneShot(rawCommand: string, timeoutMs = this.config.socketTimeoutMs): Promise<string> {
    const formatted = ChristieClient.formatCommand(rawCommand);
    return new Promise((resolve) => {
      const client = new net.Socket();
      let settled = false;
      let rxData = '';

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          client.removeAllListeners();
          client.destroy();
        } catch {
          // ignore
        }
        if (rxData.trim().length > 0) {
          this.handleIncomingData(rxData);
        }
        resolve(rxData.trim());
      };

      client.setTimeout(timeoutMs);

      client.on('connect', () => {
        client.write(`${formatted}\r\n`);
      });

      client.on('data', (chunk: Buffer) => {
        rxData += chunk.toString('utf8');
        if (rxData.includes(')') || rxData.includes('\n')) {
          finish();
        }
      });

      client.on('timeout', () => finish());
      client.on('error', () => finish());
      client.on('close', () => finish());

      client.connect(this.config.port, this.config.host);
    });
  }

  /**
   * Actively probes whether the Christie projector is responding on port 3002.
   */
  public async checkIfResponding(timeoutMs = this.config.socketTimeoutMs): Promise<boolean> {
    const response = await this.sendOneShot(this.config.stateCommand, timeoutMs);
    return response.length > 0;
  }

  // --- Connection Management ---

  private connect(): void {
    if (this.isDestroyed || !this.heartbeatActive || this.socket || this.isConnecting) {
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    this.isConnecting = true;
    this.awaitingResponse = true;
    this.log.debug(`[${this.config.host}] Connecting to Christie Projector at ${this.config.host}:${this.config.port}...`);

    const socket = new net.Socket();
    this.socket = socket;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10000);
    socket.setTimeout(Math.max(15000, this.config.pollInterval * 2000));

    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
    }
    this.connectTimeoutTimer = setTimeout(() => {
      this.connectTimeoutTimer = undefined;
      if (this.isConnecting) {
        if (this.powerTransitionTarget !== null && Date.now() < this.powerTransitionUntil) {
          this.log.warn(
            `[${this.config.host}:${this.config.port}] TCP connect timed out while sending power ${this.powerTransitionTarget ? 'ON' : 'OFF'}.`,
          );
        } else {
          this.log.debug(`[${this.config.host}] Connect attempt timed out`);
        }
        this.handleSocketClose();
      }
    }, 5000);

    socket.on('connect', () => {
      if (this.connectTimeoutTimer) {
        clearTimeout(this.connectTimeoutTimer);
        this.connectTimeoutTimer = undefined;
      }
      this.isConnecting = false;
      this.lastProbeSentAt = Date.now();
      this.log.debug(`[${this.config.host}] TCP connected to Christie Projector on port ${this.config.port}`);

      const hadQueuedCommands = this.commandQueue.length > 0;
      // Flush any commands queued while connecting
      while (this.commandQueue.length > 0) {
        const nextCmd = this.commandQueue.shift()!;
        this.writeToSocket(nextCmd);
      }

      // Defer initial status polling slightly when a queued command (such as (PWR 1))
      // was just flushed so it is sent cleanly in its own TCP packet rather than
      // coalesced with (PWR?)/(SHU?)/(SIN?)/(FRZ?) queries.
      if (hadQueuedCommands) {
        if (this.initialPollTimer) {
          clearTimeout(this.initialPollTimer);
        }
        this.initialPollTimer = setTimeout(() => {
          this.initialPollTimer = undefined;
          if (!this.isDestroyed && this.isConnected()) {
            this.pollStatus();
          }
        }, 150);
      } else {
        this.pollStatus();
      }
    });

    socket.on('data', (data: Buffer) => {
      this.handleIncomingData(data.toString('utf8'));
    });

    socket.on('timeout', () => {
      if (this.isConnecting || !this.state.power) {
        this.log.debug(`[${this.config.host}] Socket timeout while in standby/connecting — closing socket`);
        this.handleSocketClose();
        return;
      }
      this.log.debug(`[${this.config.host}] Socket idle timeout — polling power status...`);
      this.lastProbeSentAt = Date.now();
      this.queryPower();
    });

    socket.on('error', (err: Error) => {
      if (this.powerTransitionTarget !== null && Date.now() < this.powerTransitionUntil) {
        this.log.warn(
          `[${this.config.host}:${this.config.port}] TCP error during power ${this.powerTransitionTarget ? 'ON' : 'OFF'}: ${err.message}`,
        );
      } else {
        this.log.debug(`[${this.config.host}] Socket error: ${err.message}`);
      }
    });

    socket.on('close', (hadError: boolean) => {
      this.log.debug(`[${this.config.host}] Socket closed (hadError: ${hadError})`);
      this.handleSocketClose();
    });

    socket.connect(this.config.port, this.config.host);
  }

  private disconnect(): void {
    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = undefined;
    }
    if (this.initialPollTimer) {
      clearTimeout(this.initialPollTimer);
      this.initialPollTimer = undefined;
    }
    if (this.socket) {
      const sock = this.socket;
      const wasConnecting = this.isConnecting;
      this.socket = null;
      try {
        sock.removeAllListeners();
        sock.on('error', () => {/* ignore late socket errors after disconnect */});
        if (!wasConnecting && !sock.destroyed && sock.writable) {
          sock.end();
          const forceDestroy = setTimeout(() => {
            if (!sock.destroyed) {
              sock.destroy();
            }
          }, 150);
          forceDestroy.unref();
        } else {
          sock.destroy();
        }
      } catch {
        // ignore errors on tear-down
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
    }
    this.isConnecting = false;
    this.awaitingResponse = false;
    this.lastProbeSentAt = 0;
  }

  private handleSocketClose(): void {
    const prevPower = this.state.power;
    const withinPowerOnGrace =
      (this.powerTransitionTarget === true && Date.now() < this.powerTransitionUntil) ||
      this.deferredPowerOnPending;

    if (
      this.pendingPowerOnCommand &&
      this.pendingPowerOnRetries > 0 &&
      withinPowerOnGrace &&
      this.lastPowerOnWriteAt > 0 &&
      this.lastDataReceivedAt < this.lastPowerOnWriteAt
    ) {
      this.pendingPowerOnRetries -= 1;
      if (!this.commandQueue.includes(this.pendingPowerOnCommand)) {
        this.commandQueue.unshift(this.pendingPowerOnCommand);
      }
      this.log.warn(
        `[${this.config.host}:${this.config.port}] Connection closed before projector acknowledged ${this.pendingPowerOnCommand} — will retry on reconnect (${this.pendingPowerOnRetries} attempt(s) left).`,
      );
    }

    this.disconnect();
    this.recordHeartbeatFailure();
    if (prevPower && !withinPowerOnGrace) {
      this.state.power = false;
      this.state.powerStatus = 'OFF';
      this.emit('powerChange', false);
    }
    this.emit('disconnected');

    if (!this.isDestroyed && this.heartbeatActive) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.connect();
      }, this.config.reconnectInterval * 1000);
    }
  }

  private startPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    this.pollTimer = setInterval(() => {
      if (this.isDestroyed || !this.heartbeatActive) {
        return;
      }
      if (!this.isConnected()) {
        this.recordHeartbeatFailure();
        if (!this.isConnecting && !this.socket) {
          this.connect();
        }
        return;
      }
      if (
        this.lastProbeSentAt > this.lastDataReceivedAt &&
        Date.now() - this.lastProbeSentAt > this.config.pollInterval * 2000
      ) {
        this.recordHeartbeatFailure();
        this.handleSocketClose();
        return;
      }
      this.lastProbeSentAt = Date.now();
      this.pollStatus();
    }, this.config.pollInterval * 1000);
  }

  /**
   * Polls the projector for current power, shutter, and input/channel states.
   */
  public pollStatus(): void {
    this.sendRaw(this.config.stateCommand);
    if (this.state.power && this.powerTransitionTarget !== true && !this.deferredPowerOnPending) {
      this.queryShutter();
      this.queryInput();
      this.queryFreeze();
    }
  }

  // --- Protocol Parsing ---

  private markUnitResponding(): void {
    this.lastDataReceivedAt = Date.now();
    if (this.pendingPowerOnCommand && this.lastPowerOnWriteAt > 0 && this.lastDataReceivedAt >= this.lastPowerOnWriteAt) {
      this.pendingPowerOnCommand = null;
      this.pendingPowerOnRetries = 0;
    }
    if (this.awaitingResponse) {
      this.awaitingResponse = false;
      this.emit('connected');
    }
  }

  /**
   * Extracts both parenthesized Christie frames `(CMD!...)` and newline-delimited messages.
   * Christie projectors often send `(PWR!001)` or `(PWR!10)` without a trailing newline,
   * or multiple parenthesized tokens back-to-back.
   */
  public handleIncomingData(chunk: string): void {
    this.buffer += chunk;

    // 1. Extract all complete parenthesized messages `(...)` immediately
    let match: RegExpExecArray | null;
    const parenRegex = /\(([^()]+)\)/;
    while ((match = parenRegex.exec(this.buffer)) !== null) {
      const fullFrame = match[0];
      const innerContent = match[1].trim();
      const before = this.buffer.slice(0, match.index).trim();
      if (before) {
        this.processLine(before);
      }
      this.buffer = this.buffer.slice(match.index + fullFrame.length);
      this.processFrame(innerContent, fullFrame);
    }

    // 2. Also process any non-parenthesized newline-delimited lines
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line) {
        this.processLine(line);
      }
    }
  }

  private processLine(line: string): void {
    this.markUnitResponding();
    this.emit('lineReceived', line);
    const stripped = line.replace(/^\(/, '').replace(/\)$/, '').trim();
    if (stripped) {
      this.parseToken(stripped, line);
    }
  }

  private processFrame(inner: string, fullFrame: string): void {
    this.markUnitResponding();
    this.emit('lineReceived', fullFrame);
    this.parseToken(inner, fullFrame);
  }

  /**
   * Parses the inner content of a Christie response frame, e.g.:
   * - `PWR!001` or `PWR!001 "On"` or `PWR!10` or `PWR!000 "Standby"`
   * - `PWR+STAT!010` or `PWR+COOL!045` (CineLife / Solaria cooldown timer)
   * - `SHU!000` or `SHU!1`
   * - `SIN!001` or `SIN+MAIN!002`
   * - `CHA!101`
   * - `FRZ!001`
   * - `OSD!001`
   * - `ITP!000`
   * - `PIP!001`
   * - `LPW!085`
   * - `LPH!00420`
   * - `BRT!050`, `CON!050`, `CLR!050`, `SHP!050`, `GAM!002`
   * - `ZOM!100`, `FCS!100`, `LHO!050`, `LVO!050`
   * - `ILF!001`, `SZE!001`
   */
  private parseToken(inner: string, rawFrame: string): void {
    this.log.debug(`[Christie RX] ${rawFrame}`);

    // Match Christie reply pattern: CMD!VALUE or CMD+SUB!VALUE
    const replyMatch = inner.match(/^([A-Z]{3}(?:\+[A-Z0-9]+)?)!\s*(.*)$/i);
    if (!replyMatch) {
      return;
    }

    const commandCode = replyMatch[1].toUpperCase();
    const rawPayload = replyMatch[2].trim();

    // Extract leading token (often numeric code) and optional quoted description
    const quoteMatch = rawPayload.match(/^([^\s"]*)\s*(?:"([^"]*)")?/);
    const valueToken = quoteMatch ? quoteMatch[1].trim() : rawPayload;
    const description = quoteMatch && quoteMatch[2] ? quoteMatch[2].trim() : '';

    this.emit('commandReply', commandCode, valueToken, description, rawFrame);

    switch (commandCode) {
      case 'PWR':
      case 'PWR+STAT': {
        this.handlePowerReply(valueToken, description);
        break;
      }

      case 'PWR+COOL': {
        const remainingSec = parseInt(valueToken, 10);
        if (!isNaN(remainingSec) && remainingSec >= 0 && /^\d+$/.test(valueToken)) {
          this.cooldownQuerySupported = true;
          this.handleCooldownTimerReply(remainingSec);
        } else {
          this.cooldownQuerySupported = false;
          this.log.debug(
            `[${this.config.host}] Projector does not support (PWR+COOL?) (${rawFrame}) — using configured cooldownGraceSeconds (${this.config.cooldownGraceSeconds}s).`,
          );
        }
        break;
      }

      case 'SHU': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          const closed = num === 1;
          this.state.shutterClosed = closed;
          this.emit('shutterChange', closed);
        }
        break;
      }

      case 'SIN':
      case 'SIN+MAIN': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.currentInput = num;
          this.emit('inputChange', num);
        }
        break;
      }

      case 'CHA': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.currentChannel = num;
          if (this.config.inputCommandType === 'CHA') {
            this.state.currentInput = num;
            this.emit('inputChange', num);
          }
          this.emit('channelChange', num);
        }
        break;
      }

      case 'FRZ': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          const frozen = num === 1;
          this.state.freeze = frozen;
          this.emit('freezeChange', frozen);
        }
        break;
      }

      case 'OSD': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          const visible = num === 1;
          this.state.osd = visible;
          this.emit('osdChange', visible);
        }
        break;
      }

      case 'PIP': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          const enabled = num === 1;
          this.state.pip = enabled;
          this.emit('pipChange', enabled);
        }
        break;
      }

      case 'ITP': {
        const num = parseInt(valueToken, 10);
        const val = !isNaN(num) ? num : (description || valueToken);
        this.state.currentTestPattern = val;
        this.emit('testPatternChange', val);
        break;
      }

      case 'ILF':
      case 'LML':
      case 'ILM': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.currentLensMemory = num;
          this.emit('lensMemoryChange', num);
        }
        break;
      }

      case 'SZE': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.currentSizeMode = num;
          this.emit('sizeModeChange', num);
        }
        break;
      }

      case 'LPW': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.lightPower = Math.min(100, Math.max(0, Math.round(num)));
          this.emit('lightPowerChange', this.state.lightPower);
        }
        break;
      }

      case 'LPH': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.lampHours = num;
          this.emit('lampHoursChange', num);
        }
        break;
      }

      case 'BRT': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.brightness = num;
          this.emit('brightnessChange', num);
        }
        break;
      }

      case 'CON': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.contrast = num;
          this.emit('contrastChange', num);
        }
        break;
      }

      case 'CLR': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.colorSaturation = num;
          this.emit('colorChange', num);
        }
        break;
      }

      case 'SHP': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.sharpness = num;
          this.emit('sharpnessChange', num);
        }
        break;
      }

      case 'GAM': {
        const num = parseFloat(valueToken);
        this.state.gamma = !isNaN(num) ? num : (description || valueToken);
        this.emit('gammaChange', this.state.gamma);
        break;
      }

      case 'ZOM': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.zoom = num;
          this.emit('zoomChange', num);
        }
        break;
      }

      case 'FCS': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.focus = num;
          this.emit('focusChange', num);
        }
        break;
      }

      case 'LHO': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.lensHorizontalShift = num;
          this.emit('lensHorizontalShiftChange', num);
        }
        break;
      }

      case 'LVO': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.lensVerticalShift = num;
          this.emit('lensVerticalShiftChange', num);
        }
        break;
      }

      case 'KST': {
        const num = parseFloat(valueToken);
        if (!isNaN(num)) {
          this.state.keystone = num;
          this.emit('keystoneChange', num);
        }
        break;
      }

      case 'WRP': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.warpMap = num;
          this.emit('warpMapChange', num);
        }
        break;
      }

      case 'EDG': {
        const num = parseInt(valueToken, 10);
        if (!isNaN(num)) {
          this.state.edgeBlend = num;
          this.emit('edgeBlendChange', num);
        }
        break;
      }

      case 'UID':
      case 'PIF': {
        if (rawPayload) {
          this.state.model = description || valueToken || rawPayload;
          this.emit('projectorInfo', this.state.model);
        }
        break;
      }

      default:
        break;
    }
  }

  /**
   * Handles live remaining cooldown seconds reported by CineLife/Solaria `(PWR+COOL!<sec>)`.
   */
  private handleCooldownTimerReply(remainingSec: number): void {
    this.state.cooldownRemainingSeconds = remainingSec;
    this.emit('cooldownChange', remainingSec);

    if (remainingSec > 0) {
      const newCooldownUntil = Date.now() + remainingSec * 1000;
      this.cooldownUntil = newCooldownUntil;
      if (this.powerTransitionTarget === false) {
        this.powerTransitionUntil = Math.max(this.powerTransitionUntil, newCooldownUntil);
      }
      if (this.deferredPowerOnPending) {
        this.powerTransitionUntil = newCooldownUntil + this.config.cooldownGraceSeconds * 1000;
        this.log.info(
          `[${this.config.host}] Projector reports ${remainingSec}s remaining in cooldown (PWR+COOL!${remainingSec}) — adjusted deferred power ON wait.`,
        );
        this.scheduleDeferredPowerOn(remainingSec * 1000);
      } else {
        this.log.info(
          `[${this.config.host}] Projector reports ${remainingSec}s remaining in cooldown (PWR+COOL!${remainingSec}).`,
        );
      }
      return;
    }

    // remainingSec === 0: cooldown timer completed
    this.cooldownUntil = 0;
    this.cooldownQueryAttemptedForCycle = false;
    if (this.deferredPowerOnPending) {
      this.triggerDeferredPowerOn('Projector cooldown timer reached 0s (PWR+COOL!0)');
    }
  }

  /**
   * Interprets Christie `PWR!` status codes:
   * - `0` / `00` / `000` (and `3` on CineLife): Standby / Power Off
   * - `1` / `01` / `001`: Power On (Lamp/Laser On)
   * - `10` / `010`: Cooling Down (or Active/On outside cooldown when `treatCode10AsOn` is enabled)
   * - `11` / `011`: Warming Up
   * - `20`..`23` / `020`..`023`: AutoShutdown / Emergency Shutdown
   */
  private handlePowerReply(code: string, description: string): void {
    this.state.rawPowerCode = code;
    const numericCode = parseInt(code, 10);
    const descLower = description.toLowerCase();
    const now = Date.now();
    const prevPower = this.state.power;
    const prevStatus = this.state.powerStatus;

    let newStatus: ChristiePowerStatus = this.state.powerStatus;
    let rawPower = this.state.power;

    if (numericCode === 0 || numericCode === 3) {
      newStatus = 'OFF';
      rawPower = false;
    } else if (numericCode === 1) {
      newStatus = 'ON';
      rawPower = true;
    } else if (numericCode === 11) {
      newStatus = 'WARMING';
      rawPower = true;
    } else if (numericCode === 10) {
      const inOffOrCooldownWindow =
        this.isCooldownActive() ||
        (this.powerTransitionTarget === false && now < this.powerTransitionUntil) ||
        this.deferredPowerOnPending;

      if (descLower.includes('cool') || inOffOrCooldownWindow) {
        newStatus = 'COOLING';
        rawPower = false;
      } else if (this.config.treatCode10AsOn) {
        newStatus = 'ON';
        rawPower = true;
      } else {
        newStatus = 'COOLING';
        rawPower = false;
      }
    } else if (numericCode >= 20 && numericCode <= 22) {
      newStatus = 'AUTO_SHUTDOWN';
      rawPower = false;
    } else if (numericCode === 23) {
      newStatus = 'EMERGENCY_SHUTDOWN';
      rawPower = false;
    }

    const isStandbyOff =
      newStatus === 'OFF' ||
      newStatus === 'AUTO_SHUTDOWN' ||
      newStatus === 'EMERGENCY_SHUTDOWN';

    // 1. Cooldown & transition lifecycle updates
    if (isStandbyOff) {
      const wasCooling = prevStatus === 'COOLING' || this.isCooldownActive();
      this.cooldownUntil = 0;
      this.state.cooldownRemainingSeconds = 0;
      this.cooldownQueryAttemptedForCycle = false;
      this.cooldownLoggedForCycle = false;

      if (this.deferredPowerOnPending) {
        this.state.powerStatus = newStatus;
        if (prevStatus !== newStatus) {
          this.emit('powerStatusChange', newStatus, code);
        }
        this.triggerDeferredPowerOn(`Projector exited cooldown (PWR!${code})`);
        return;
      }

      if (this.powerTransitionTarget === false) {
        this.powerTransitionTarget = null;
        this.powerTransitionUntil = 0;
        this.clearTransitionTimer();
        if (wasCooling) {
          this.log.info(
            `[${this.config.host}] Projector cooldown complete — unit is now in standby (PWR!${code}).`,
          );
        }
        this.heartbeatLogState = 'logged-failure';
      }
    } else if (newStatus === 'COOLING') {
      // If projector entered COOLING externally (not via HomeKit powerOff), start tracking cooldown.
      if (!this.isCooldownActive() && prevStatus !== 'COOLING' && this.config.cooldownGraceSeconds > 0) {
        this.cooldownUntil = now + this.config.cooldownGraceSeconds * 1000;
        this.cooldownQueryAttemptedForCycle = false;
        this.cooldownLoggedForCycle = false;
      }
      const remainingSec = Math.ceil(this.getRemainingCooldownMs() / 1000);
      this.state.cooldownRemainingSeconds = remainingSec;

      // Never clear powerTransitionTarget or cooldownUntil while still COOLING!
      if (!this.cooldownLoggedForCycle && this.heartbeatActive && !this.deferredPowerOnPending) {
        this.cooldownLoggedForCycle = true;
        this.log.info(
          `[${this.config.host}] Projector is cooling down (PWR!${code}) — HomeKit is OFF; waiting for cooldown to finish${remainingSec > 0 ? ` (~${remainingSec}s remaining)` : ''}.`,
        );
      }

      // Probe CineLife/Solaria live cooldown timer once per cycle if connected and supported
      if (this.cooldownQuerySupported !== false && !this.cooldownQueryAttemptedForCycle && this.isConnected()) {
        this.cooldownQueryAttemptedForCycle = true;
        this.queryCooldown();
      }
    } else if (newStatus === 'ON') {
      if (this.powerTransitionTarget === true) {
        this.powerTransitionTarget = null;
        this.powerTransitionUntil = 0;
        this.cooldownUntil = 0;
        this.state.cooldownRemainingSeconds = 0;
        this.clearTransitionTimer();
      }
    }

    // 2. Respect active power transition window & deferred power-on so HomeKit never snaps back
    let computedPower = rawPower;
    const inTransitionWindow =
      this.powerTransitionTarget !== null && now < this.powerTransitionUntil;

    if (this.deferredPowerOnPending) {
      computedPower = true;
    } else if (inTransitionWindow) {
      computedPower = this.powerTransitionTarget!;
    } else if (this.powerTransitionTarget !== null && now >= this.powerTransitionUntil) {
      this.powerTransitionTarget = null;
      this.powerTransitionUntil = 0;
    }

    // 3. Heartbeat & state-change logging (never report errors or unexpected ON while cooling down)
    const inOffTransitionOrCooldown =
      (this.powerTransitionTarget === false && now < this.powerTransitionUntil) ||
      newStatus === 'COOLING';

    if (this.deferredPowerOnPending || inOffTransitionOrCooldown) {
      // Quietly track transition/cooldown without misleading heartbeat failure/unexpected-ON logs
    } else if (computedPower) {
      this.recordHeartbeatSuccess();
    } else if (isStandbyOff) {
      if (prevPower && this.expectedPowerState === 'on') {
        this.log.info(`[${this.config.host}] Projector powered off externally (PWR!${code}).`);
        this.expectedPowerState = 'off';
        this.heartbeatLogState = 'logged-failure';
      }
    } else {
      this.recordHeartbeatFailure();
    }

    this.state.power = computedPower;
    this.state.powerStatus = newStatus;

    if (prevStatus !== newStatus) {
      this.emit('powerStatusChange', newStatus, code);
    }
    if (prevPower !== computedPower) {
      this.log.debug(
        `[${this.config.host}] Christie Projector power state -> ${computedPower ? 'ON' : 'OFF'} (PWR!${code})`,
      );
      this.emit('powerChange', computedPower);
    }
  }

  // --- Commands ---

  private writeToSocket(formattedCommand: string): void {
    if (!this.socket || this.socket.destroyed) {
      return;
    }
    const formattedOn = ChristieClient.formatCommand(this.config.onCommand);
    const formattedOff = ChristieClient.formatCommand(this.config.offCommand);
    const isPowerCmd = formattedCommand === formattedOn || formattedCommand === formattedOff;

    if (formattedCommand === this.pendingPowerOnCommand) {
      this.lastPowerOnWriteAt = Date.now();
    }

    this.log.debug(`[Christie TX] ${formattedCommand}`);
    this.socket.write(`${formattedCommand}\r\n`, (err?: Error | null) => {
      if (err) {
        this.log.warn(
          `[${this.config.host}:${this.config.port}] Failed to transmit ${formattedCommand}: ${err.message}`,
        );
        if (isPowerCmd && !this.commandQueue.includes(formattedCommand)) {
          this.commandQueue.unshift(formattedCommand);
        }
        this.handleSocketClose();
        return;
      }
      if (isPowerCmd) {
        this.log.info(`[${this.config.host}:${this.config.port}] Transmitted ${formattedCommand}`);
      }
    });
  }

  /**
   * Sends a Christie command (automatically wrapped in parentheses if not already).
   * If the TCP socket is disconnected, queues the command and initiates connection immediately.
   */
  public sendRaw(rawCommand: string): void {
    const formatted = ChristieClient.formatCommand(rawCommand);
    if (!formatted) {
      return;
    }

    if (this.isConnected()) {
      this.writeToSocket(formatted);
    } else {
      if (!this.commandQueue.includes(formatted)) {
        this.commandQueue.push(formatted);
      }
      if (this.heartbeatActive) {
        this.connect();
      }
    }
  }

  private scheduleDeferredPowerOn(delayMs: number): void {
    if (this.deferredPowerOnTimer) {
      clearTimeout(this.deferredPowerOnTimer);
      this.deferredPowerOnTimer = undefined;
    }
    const safeDelayMs = Math.max(0, delayMs);
    this.deferredPowerOnTimer = setTimeout(() => {
      this.deferredPowerOnTimer = undefined;
      if (this.isDestroyed || !this.deferredPowerOnPending) {
        return;
      }
      this.triggerDeferredPowerOn('Cooldown window elapsed');
    }, safeDelayMs);
  }

  private triggerDeferredPowerOn(reason: string): void {
    if (!this.deferredPowerOnPending) {
      return;
    }
    this.deferredPowerOnPending = false;
    if (this.deferredPowerOnTimer) {
      clearTimeout(this.deferredPowerOnTimer);
      this.deferredPowerOnTimer = undefined;
    }
    this.cooldownUntil = 0;
    this.state.cooldownRemainingSeconds = 0;
    this.log.info(
      `[${this.config.host}:${this.config.port}] ${reason} — executing deferred power ON now.`,
    );
    void this.executePowerOn();
  }

  private async executePowerOn(): Promise<void> {
    if (this.isDestroyed) {
      return;
    }
    const formattedOn = ChristieClient.formatCommand(this.config.onCommand);
    const formattedOff = ChristieClient.formatCommand(this.config.offCommand);
    this.commandQueue = this.commandQueue.filter((cmd) => cmd !== formattedOff);

    this.log.info(
      `[${this.config.host}:${this.config.port}] Sending power ON command -> ${formattedOn}`,
    );
    this.cooldownUntil = 0;
    this.state.cooldownRemainingSeconds = 0;
    this.cooldownQueryAttemptedForCycle = false;
    this.cooldownLoggedForCycle = false;
    this.powerTransitionTarget = true;
    this.powerTransitionUntil = Date.now() + this.config.cooldownGraceSeconds * 1000;
    this.pendingPowerOnCommand = formattedOn;
    this.pendingPowerOnRetries = 3;
    this.lastPowerOnWriteAt = 0;

    const prevPower = this.state.power;
    this.state.power = true;
    this.state.powerStatus = 'WARMING';
    if (!prevPower) {
      this.emit('powerChange', true);
    }

    if (this.config.mac) {
      try {
        const wolResult = await this.sendWakeOnLan(this.config.mac);
        this.log.info(
          `[${this.config.host}:${this.config.port}] Wake-on-LAN magic packet burst sent to ${this.config.mac} ` +
          `(${wolResult.packetsSent} packets -> ${wolResult.targets.join(', ')} on ports ${wolResult.ports.join(', ')})`,
        );
        if (wolResult.errors.length > 0) {
          this.log.debug(
            `[${this.config.host}:${this.config.port}] Some Wake-on-LAN targets reported errors: ${wolResult.errors.join('; ')}`,
          );
        }
      } catch (err: unknown) {
        const error = err as Error;
        this.log.warn(`[${this.config.host}:${this.config.port}] Wake-on-LAN error: ${error.message}`);
      }
    }

    // If an existing socket has not received data recently (possible half-open ghost socket
    // left over from standby), reset it so the ON command is sent over a fresh TCP connection.
    const socketAgeMs = this.lastDataReceivedAt > 0 ? Date.now() - this.lastDataReceivedAt : Infinity;
    if (this.socket && (this.isConnecting || socketAgeMs > this.config.pollInterval * 1000)) {
      this.disconnect();
    }

    // Queue ON command before opening/using the connection so it is always flushed first.
    if (!this.isConnected() && !this.commandQueue.includes(formattedOn)) {
      this.commandQueue.unshift(formattedOn);
    }

    this.beginHeartbeatProbing();
    if (this.isConnected()) {
      this.sendRaw(formattedOn);
    }
    this.scheduleTransitionCheck();
  }

  /**
   * Power On: Sends `(PWR 1)` (or configured `onCommand`), plus optional Wake-on-LAN if `mac` is set.
   * If the projector is still within its cooldown window (from a recent power OFF or active `COOLING` state),
   * defers sending `(PWR 1)` until the remaining cooldown elapses or standby `(PWR!000)` / `(PWR+COOL!0)` is confirmed.
   */
  public async powerOn(): Promise<void> {
    const formattedOn = ChristieClient.formatCommand(this.config.onCommand);
    const remainingCooldownMs = this.getRemainingCooldownMs();

    if (remainingCooldownMs > 0) {
      const remainingSeconds = Math.ceil(remainingCooldownMs / 1000);
      this.state.cooldownRemainingSeconds = remainingSeconds;
      this.powerTransitionTarget = true;
      this.powerTransitionUntil =
        this.cooldownUntil + this.config.cooldownGraceSeconds * 1000;

      const prevPower = this.state.power;
      this.state.power = true;
      if (!prevPower) {
        this.emit('powerChange', true);
      }

      if (this.deferredPowerOnPending) {
        this.log.info(
          `[${this.config.host}:${this.config.port}] Power ON already queued — waiting ~${remainingSeconds}s for projector cooldown to finish.`,
        );
        return;
      }

      this.deferredPowerOnPending = true;
      const elapsedSinceOffSec =
        this.lastPowerOffAt > 0 ? Math.floor((Date.now() - this.lastPowerOffAt) / 1000) : null;
      const elapsedNote =
        elapsedSinceOffSec !== null ? ` (${elapsedSinceOffSec}s since power OFF)` : '';
      this.log.info(
        `[${this.config.host}:${this.config.port}] Projector is cooling down${elapsedNote} — waiting ${remainingSeconds}s before sending ${formattedOn} (or until standby (PWR!000) is confirmed).`,
      );

      this.scheduleDeferredPowerOn(remainingCooldownMs);

      this.heartbeatActive = true;
      if (!this.pollTimer) {
        this.startPolling();
      }
      if (this.cooldownQuerySupported === true && this.isConnected()) {
        this.queryCooldown();
      }
      this.scheduleTransitionCheck();
      return;
    }

    await this.executePowerOn();
  }

  /**
   * Power Off: Immediately updates HomeKit state to OFF and sends `(PWR 0)` (or configured `offCommand`).
   * Tracks the cooldown window so cooling-down `(PWR!10)` replies never snap HomeKit back to ON,
   * and any subsequent `powerOn()` automatically waits for the remaining cooldown.
   */
  public powerOff(): void {
    const formattedOff = ChristieClient.formatCommand(this.config.offCommand);
    const formattedOn = ChristieClient.formatCommand(this.config.onCommand);
    this.commandQueue = this.commandQueue.filter((cmd) => cmd !== formattedOn);

    const wasDeferredOn = this.deferredPowerOnPending;
    if (this.deferredPowerOnTimer) {
      clearTimeout(this.deferredPowerOnTimer);
      this.deferredPowerOnTimer = undefined;
    }
    this.deferredPowerOnPending = false;
    this.pendingPowerOnCommand = null;
    this.pendingPowerOnRetries = 0;
    this.lastPowerOnWriteAt = 0;

    this.heartbeatActive = true;
    this.expectedPowerState = 'off';
    this.heartbeatLogState = 'awaiting-expected-failure';
    if (!this.pollTimer) {
      this.startPolling();
    }

    const now = Date.now();
    // If canceling a deferred ON while still in the original cooldown, preserve the remaining cooldown
    if (!wasDeferredOn || this.cooldownUntil <= now) {
      this.lastPowerOffAt = now;
      this.cooldownUntil = now + this.config.cooldownGraceSeconds * 1000;
      this.cooldownQueryAttemptedForCycle = false;
      this.cooldownLoggedForCycle = false;
    }
    this.powerTransitionTarget = false;
    this.powerTransitionUntil = this.cooldownUntil;
    this.state.cooldownRemainingSeconds = Math.ceil(this.getRemainingCooldownMs() / 1000);

    const prevPower = this.state.power;
    this.state.power = false;
    this.state.powerStatus = this.config.cooldownGraceSeconds > 0 ? 'COOLING' : 'OFF';
    if (prevPower) {
      this.emit('powerChange', false);
    }

    if (wasDeferredOn) {
      this.log.info(
        `[${this.config.host}:${this.config.port}] Canceled deferred power ON — projector remains in cooldown (~${this.state.cooldownRemainingSeconds}s remaining).`,
      );
      this.scheduleTransitionCheck();
      return;
    }

    this.log.info(
      `[${this.config.host}:${this.config.port}] Sending power OFF command -> ${formattedOff} (cooldown window: ${this.config.cooldownGraceSeconds}s)`,
    );
    this.sendRaw(formattedOff);
    this.scheduleTransitionCheck();
  }

  private scheduleTransitionCheck(): void {
    this.clearTransitionTimer();
    let checks = 0;
    const maxChecks = Math.max(10, Math.ceil(this.config.cooldownGraceSeconds / 3) + 2);
    this.transitionTimer = setInterval(() => {
      checks++;
      if (
        this.isDestroyed ||
        checks > maxChecks ||
        (this.powerTransitionTarget === null && !this.deferredPowerOnPending)
      ) {
        this.clearTransitionTimer();
        return;
      }
      if (this.isConnected()) {
        this.queryPower();
      }
    }, 3000);
  }

  /**
   * Query Power State `(PWR?)`
   */
  public queryPower(): void {
    this.sendRaw(this.config.stateCommand);
  }

  /**
   * Query Remaining Cooldown Timer `(PWR+COOL?)` (supported on CineLife / Solaria models)
   */
  public queryCooldown(): void {
    this.sendRaw('(PWR+COOL?)');
  }

  /**
   * Set Standby Mode:
   * - `1` = Communication Mode (keeps Ethernet / RS-232 port 3002 active during standby)
   * - `0` = Low Power Eco Mode (0.5W)
   */
  public setStandbyMode(communicationMode: boolean): void {
    this.log.info(`[${this.config.host}] Setting Standby Mode -> ${communicationMode ? 'Communication (1)' : 'Eco (0)'}`);
    this.sendRaw(`(PWR+STBM ${communicationMode ? 1 : 0})`);
  }

  /**
   * Keep video electronics active in standby `(PWR+ELEC 1/0)`
   */
  public setStandbyElectronics(enabled: boolean): void {
    this.sendRaw(`(PWR+ELEC ${enabled ? 1 : 0})`);
  }

  // --- Shutter / Picture Mute (SHU) ---

  /**
   * Open `(SHU 0)` or Close `(SHU 1)` the shutter (Picture Mute / Blackout).
   */
  public setShutter(closed: boolean): void {
    this.log.info(`[${this.config.host}] Setting Shutter -> ${closed ? 'CLOSED / Blackout (SHU 1)' : 'OPEN (SHU 0)'}`);
    this.state.shutterClosed = closed;
    this.sendRaw(`(SHU ${closed ? 1 : 0})`);
    this.emit('shutterChange', closed);
  }

  public openShutter(): void {
    this.setShutter(false);
  }

  public closeShutter(): void {
    this.setShutter(true);
  }

  public queryShutter(): void {
    this.sendRaw('(SHU?)');
  }

  // --- Input Selection (SIN) & Channels (CHA) ---

  /**
   * Select Active Input Source via `(SIN <id>)`, `(SIN+MAIN <id>)`, `(SIN+PIP <id>)`, or `(CHA <id>)`.
   */
  public setInput(inputId: number | string, subcode?: 'MAIN' | 'PIP' | 'CHA'): void {
    const numId = typeof inputId === 'number' ? inputId : parseInt(String(inputId), 10);
    if (!isNaN(numId)) {
      this.state.currentInput = numId;
    }

    if (subcode === 'CHA' || (!subcode && this.config.inputCommandType === 'CHA')) {
      this.log.info(`[${this.config.host}] Selecting Channel -> (CHA ${inputId})`);
      this.sendRaw(`(CHA ${inputId})`);
      return;
    }

    if (subcode === 'PIP') {
      this.log.info(`[${this.config.host}] Selecting PIP Input -> (SIN+PIP ${inputId})`);
      this.sendRaw(`(SIN+PIP ${inputId})`);
      return;
    }

    if (subcode === 'MAIN' || this.config.inputCommandType === 'SIN+MAIN') {
      this.log.info(`[${this.config.host}] Selecting Main Input -> (SIN+MAIN ${inputId})`);
      this.sendRaw(`(SIN+MAIN ${inputId})`);
      return;
    }

    this.log.info(`[${this.config.host}] Selecting Input -> (SIN ${inputId})`);
    this.sendRaw(`(SIN ${inputId})`);
  }

  public queryInput(): void {
    if (this.config.inputCommandType === 'CHA') {
      this.sendRaw('(CHA?)');
    } else if (this.config.inputCommandType === 'SIN+MAIN') {
      this.sendRaw('(SIN+MAIN?)');
    } else {
      this.sendRaw('(SIN?)');
    }
  }

  /**
   * Select Channel / Preset Source Configuration `(CHA <channelId>)`
   */
  public setChannel(channelId: number | string): void {
    const numId = typeof channelId === 'number' ? channelId : parseInt(String(channelId), 10);
    if (!isNaN(numId)) {
      this.state.currentChannel = numId;
    }
    this.log.info(`[${this.config.host}] Selecting Channel -> (CHA ${channelId})`);
    this.sendRaw(`(CHA ${channelId})`);
  }

  public queryChannel(): void {
    this.sendRaw('(CHA?)');
  }

  // --- Image Freeze (FRZ) ---

  public setFreeze(frozen: boolean): void {
    this.log.info(`[${this.config.host}] Setting Image Freeze -> (FRZ ${frozen ? 1 : 0})`);
    this.state.freeze = frozen;
    this.sendRaw(`(FRZ ${frozen ? 1 : 0})`);
    this.emit('freezeChange', frozen);
  }

  public queryFreeze(): void {
    this.sendRaw('(FRZ?)');
  }

  // --- On-Screen Display (OSD) ---

  public setOsd(visible: boolean): void {
    this.log.info(`[${this.config.host}] Setting On-Screen Display -> (OSD ${visible ? 1 : 0})`);
    this.state.osd = visible;
    this.sendRaw(`(OSD ${visible ? 1 : 0})`);
    this.emit('osdChange', visible);
  }

  public queryOsd(): void {
    this.sendRaw('(OSD?)');
  }

  // --- Picture-in-Picture (PIP / PPS) ---

  public setPip(enabled: boolean): void {
    this.log.info(`[${this.config.host}] Setting Picture-in-Picture -> (PIP ${enabled ? 1 : 0})`);
    this.state.pip = enabled;
    this.sendRaw(`(PIP ${enabled ? 1 : 0})`);
    this.emit('pipChange', enabled);
  }

  public swapPip(): void {
    this.log.info(`[${this.config.host}] Swapping Main & PIP windows -> (PPS 1)`);
    this.sendRaw('(PPS 1)');
  }

  public queryPip(): void {
    this.sendRaw('(PIP?)');
  }

  // --- Internal Test Patterns (ITP) ---

  /**
   * Display an internal test pattern `(ITP <pattern>)` or turn off test pattern `(ITP 0)`.
   */
  public setTestPattern(pattern: number | string): void {
    this.log.info(`[${this.config.host}] Setting Internal Test Pattern -> (ITP ${pattern})`);
    this.state.currentTestPattern = pattern;
    if (typeof pattern === 'number' || /^\d+$/.test(String(pattern))) {
      this.sendRaw(`(ITP ${pattern})`);
    } else {
      const clean = String(pattern).replace(/^"|"$/g, '');
      this.sendRaw(`(ITP "${clean}")`);
    }
    this.emit('testPatternChange', pattern);
  }

  public queryTestPattern(): void {
    this.sendRaw('(ITP?)');
  }

  // --- Lens Control & Intelligent Lens Memory (ILM / ILF / LMS / LCB / ZOM / FCS / LHO / LVO) ---

  public setIntelligentLensMemory(enabled: boolean): void {
    this.log.info(`[${this.config.host}] Setting Intelligent Lens Memory -> (ILM ${enabled ? 1 : 0})`);
    this.sendRaw(`(ILM ${enabled ? 1 : 0})`);
  }

  /**
   * Recalls a saved Lens Memory / ILS file `(ILF <slot>)`.
   */
  public recallLensMemory(slot: number | string, commandCode: 'ILF' | 'LML' | 'SZE' = 'ILF'): void {
    const numSlot = typeof slot === 'number' ? slot : parseInt(String(slot), 10);
    if (!isNaN(numSlot)) {
      this.state.currentLensMemory = numSlot;
    }
    this.log.info(`[${this.config.host}] Recalling Lens Memory -> (${commandCode} ${slot})`);
    this.sendRaw(`(${commandCode} ${slot})`);
    if (!isNaN(numSlot)) {
      this.emit('lensMemoryChange', numSlot);
    }
  }

  public saveLensMemory(slot: number | string): void {
    this.log.info(`[${this.config.host}] Saving Lens Memory -> (LMS ${slot})`);
    this.sendRaw(`(LMS ${slot})`);
  }

  /**
   * Calibrate motorized lens to home reference `(LCB 1)`.
   */
  public calibrateLens(): void {
    this.log.info(`[${this.config.host}] Calibrating Lens to Home -> (LCB 1)`);
    this.sendRaw('(LCB 1)');
  }

  public setZoom(value: number): void {
    this.log.info(`[${this.config.host}] Setting Lens Zoom -> (ZOM ${value})`);
    this.state.zoom = value;
    this.sendRaw(`(ZOM ${value})`);
  }

  public queryZoom(): void {
    this.sendRaw('(ZOM?)');
  }

  public setFocus(value: number): void {
    this.log.info(`[${this.config.host}] Setting Lens Focus -> (FCS ${value})`);
    this.state.focus = value;
    this.sendRaw(`(FCS ${value})`);
  }

  public queryFocus(): void {
    this.sendRaw('(FCS?)');
  }

  public setLensHorizontalShift(value: number): void {
    this.log.info(`[${this.config.host}] Setting Lens Horizontal Shift -> (LHO ${value})`);
    this.state.lensHorizontalShift = value;
    this.sendRaw(`(LHO ${value})`);
  }

  public queryLensHorizontalShift(): void {
    this.sendRaw('(LHO?)');
  }

  public setLensVerticalShift(value: number): void {
    this.log.info(`[${this.config.host}] Setting Lens Vertical Shift -> (LVO ${value})`);
    this.state.lensVerticalShift = value;
    this.sendRaw(`(LVO ${value})`);
  }

  public queryLensVerticalShift(): void {
    this.sendRaw('(LVO?)');
  }

  // --- Image, Aspect Ratio, Geometry & Color Adjustments (BRT / CON / GAM / CLR / SHP / SZE / ASU / KST / WRP / EDG) ---

  public setBrightness(value: number): void {
    this.log.info(`[${this.config.host}] Setting Brightness -> (BRT ${value})`);
    this.state.brightness = value;
    this.sendRaw(`(BRT ${value})`);
  }

  public queryBrightness(): void {
    this.sendRaw('(BRT?)');
  }

  public setContrast(value: number): void {
    this.log.info(`[${this.config.host}] Setting Contrast -> (CON ${value})`);
    this.state.contrast = value;
    this.sendRaw(`(CON ${value})`);
  }

  public queryContrast(): void {
    this.sendRaw('(CON?)');
  }

  public setColorSaturation(value: number): void {
    this.log.info(`[${this.config.host}] Setting Color Saturation -> (CLR ${value})`);
    this.state.colorSaturation = value;
    this.sendRaw(`(CLR ${value})`);
  }

  public queryColorSaturation(): void {
    this.sendRaw('(CLR?)');
  }

  public setSharpness(value: number): void {
    this.log.info(`[${this.config.host}] Setting Sharpness -> (SHP ${value})`);
    this.state.sharpness = value;
    this.sendRaw(`(SHP ${value})`);
  }

  public querySharpness(): void {
    this.sendRaw('(SHP?)');
  }

  public setGamma(value: number | string): void {
    this.log.info(`[${this.config.host}] Setting Gamma -> (GAM ${value})`);
    this.state.gamma = value;
    this.sendRaw(`(GAM ${value})`);
  }

  public queryGamma(): void {
    this.sendRaw('(GAM?)');
  }

  public setSizeMode(mode: number | string): void {
    const numMode = typeof mode === 'number' ? mode : parseInt(String(mode), 10);
    if (!isNaN(numMode)) {
      this.state.currentSizeMode = numMode;
    }
    this.log.info(`[${this.config.host}] Setting Aspect / Size Mode -> (SZE ${mode})`);
    this.sendRaw(`(SZE ${mode})`);
  }

  public querySizeMode(): void {
    this.sendRaw('(SZE?)');
  }

  /**
   * Execute Auto Image Setup `(ASU 1)`
   */
  public triggerAutoSetup(): void {
    this.log.info(`[${this.config.host}] Executing Auto Setup -> (ASU 1)`);
    this.sendRaw('(ASU 1)');
  }

  public setKeystone(value: number): void {
    this.log.info(`[${this.config.host}] Setting Keystone -> (KST ${value})`);
    this.state.keystone = value;
    this.sendRaw(`(KST ${value})`);
  }

  public queryKeystone(): void {
    this.sendRaw('(KST?)');
  }

  public setWarpMap(slot: number): void {
    this.log.info(`[${this.config.host}] Selecting Warp Map -> (WRP ${slot})`);
    this.state.warpMap = slot;
    this.sendRaw(`(WRP ${slot})`);
  }

  public queryWarpMap(): void {
    this.sendRaw('(WRP?)');
  }

  public setEdgeBlend(slot: number): void {
    this.log.info(`[${this.config.host}] Selecting Edge Blend -> (EDG ${slot})`);
    this.state.edgeBlend = slot;
    this.sendRaw(`(EDG ${slot})`);
  }

  public queryEdgeBlend(): void {
    this.sendRaw('(EDG?)');
  }

  // --- Laser / Lamp Power & Hours (LPW / LPM / LPH) ---

  public setLightPower(percentage: number): void {
    const clamped = Math.min(100, Math.max(0, Math.round(percentage)));
    this.log.info(`[${this.config.host}] Setting Laser/Lamp Power -> (LPW ${clamped})`);
    this.state.lightPower = clamped;
    this.sendRaw(`(LPW ${clamped})`);
    this.emit('lightPowerChange', clamped);
  }

  public queryLightPower(): void {
    this.sendRaw('(LPW?)');
  }

  public setLightMode(mode: number): void {
    this.log.info(`[${this.config.host}] Setting Light Source Mode -> (LPM ${mode})`);
    this.sendRaw(`(LPM ${mode})`);
  }

  public queryLampHours(): void {
    this.sendRaw('(LPH?)');
  }

  // --- IR / Keypad Emulation (KEY) ---

  public sendKey(keyCode: number | string): void {
    this.log.debug(`[${this.config.host}] Sending Keypad Code -> (KEY ${keyCode})`);
    this.sendRaw(`(KEY ${keyCode})`);
  }

  // --- System Status & Diagnostics (SST / PIF / UID / ERR) ---

  public querySystemStatus(): void {
    this.sendRaw('(SST?)');
  }

  public queryProjectorInfo(): void {
    this.sendRaw('(PIF?)');
    this.sendRaw('(UID?)');
  }

  public queryErrors(): void {
    this.sendRaw('(ERR?)');
  }

  // --- Wake On Lan Implementation ---

  private sendMagicPacketToTarget(
    magicPacket: Buffer,
    target: WolTarget,
    ports: number[],
  ): Promise<{ sent: number; errors: string[] }> {
    return new Promise((resolve) => {
      const socket = dgram.createSocket('udp4');
      let settled = false;
      const targetLabel = target.localAddress
        ? `${target.broadcastAddress} via ${target.interfaceName ? `${target.interfaceName}/` : ''}${target.localAddress}`
        : target.broadcastAddress;

      const finish = (sent: number, errors: string[]) => {
        if (!settled) {
          settled = true;
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve({ sent, errors });
        }
      };

      socket.once('error', (err) => {
        finish(0, [`${targetLabel}: ${err.message}`]);
      });

      const onBound = () => {
        try {
          socket.setBroadcast(true);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          finish(0, [`${targetLabel} (setBroadcast): ${msg}`]);
          return;
        }

        let remaining = ports.length;
        let sent = 0;
        const errors: string[] = [];

        if (remaining === 0) {
          finish(0, []);
          return;
        }

        for (const port of ports) {
          socket.send(magicPacket, 0, magicPacket.length, port, target.broadcastAddress, (err) => {
            if (err) {
              errors.push(`${targetLabel}:${port}: ${err.message}`);
            } else {
              sent += 1;
            }
            remaining -= 1;
            if (remaining === 0) {
              finish(sent, errors);
            }
          });
        }
      };

      try {
        if (target.localAddress) {
          socket.bind(0, target.localAddress, onBound);
        } else {
          socket.bind(0, onBound);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        finish(0, [`${targetLabel} (bind): ${msg}`]);
      }
    });
  }

  public async sendWakeOnLan(
    macAddress: string,
    options: SendWakeOnLanOptions = {},
  ): Promise<SendWakeOnLanResult> {
    const cleanMac = macAddress.replace(/[^0-9a-fA-F]/g, '');
    if (cleanMac.length !== 12) {
      throw new Error(`Invalid MAC address: "${macAddress}"`);
    }

    const macBuffer = Buffer.from(cleanMac, 'hex');
    const magicPacket = Buffer.alloc(6 + 16 * 6);
    magicPacket.fill(0xff, 0, 6);
    for (let i = 0; i < 16; i++) {
      macBuffer.copy(magicPacket, 6 + i * 6);
    }

    const ports = options.ports && options.ports.length > 0 ? options.ports : [9, 7];
    const burstCount = Math.max(1, options.burstCount ?? 3);
    const burstIntervalMs = Math.max(0, options.burstIntervalMs ?? 150);
    const targets = options.targets && options.targets.length > 0
      ? options.targets
      : resolveWolTargets(this.config.host);

    let packetsSent = 0;
    const succeededTargets = new Set<string>();
    const allErrors = new Set<string>();

    for (let round = 0; round < burstCount; round++) {
      if (round > 0 && burstIntervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, burstIntervalMs));
      }

      const results = await Promise.all(
        targets.map(async (target) => {
          const res = await this.sendMagicPacketToTarget(magicPacket, target, ports);
          return { target, ...res };
        }),
      );

      for (const res of results) {
        packetsSent += res.sent;
        if (res.sent > 0) {
          const label = res.target.localAddress
            ? `${res.target.broadcastAddress} (${res.target.interfaceName ? `${res.target.interfaceName}/` : ''}${res.target.localAddress})`
            : res.target.broadcastAddress;
          succeededTargets.add(label);
        }
        for (const errMsg of res.errors) {
          allErrors.add(errMsg);
        }
      }
    }

    if (packetsSent === 0) {
      const detail = allErrors.size > 0 ? [...allErrors].join('; ') : 'no broadcast targets available';
      throw new Error(`All Wake-on-LAN broadcast attempts failed: ${detail}`);
    }

    return {
      mac: macAddress,
      targets: [...succeededTargets],
      ports,
      burstCount,
      packetsSent,
      errors: [...allErrors],
    };
  }
}
