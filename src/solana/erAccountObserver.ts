import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Connection } from "@solana/web3.js";

export type ErObservationSource = "subscription" | "readback";
export interface ErAccountObservation<T> { value: T; slot: number; source: ErObservationSource }
export interface ErAccountWatchOptions { timeoutMs?: number; signal?: AbortSignal }
export interface ErAccountObserverOptions { openSocket?: (url: string) => ErObservationSocket }
export interface ErObservationSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

type Timer = ReturnType<typeof setTimeout>;
type Watch = {
  address: PublicKey; lastSlot: number; subscription?: number; nextRead: number; reading: boolean; readAgain: boolean;
  consider: (account: AccountInfo<Buffer>, slot: number, source: ErObservationSource) => void; fail: (reason: Error) => void;
};
const MAX_WATCHES = 64;
const MAX_MESSAGE_LENGTH = 2 * 1024 * 1024;
const READ_INTERVAL_MS = 500;
const HEALTHY_READ_INTERVAL_MS = 2_000;
const SUBSCRIBE_TIMEOUT_MS = 1_000;
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const slotNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function accountInfo(value: unknown): AccountInfo<Buffer> | null | undefined {
  if (value === null) return null;
  const row = object(value);
  if (!row || typeof row.owner !== "string" || typeof row.executable !== "boolean" || !slotNumber(row.lamports) ||
    !Array.isArray(row.data) || row.data.length !== 2 || row.data[1] !== "base64" || typeof row.data[0] !== "string" ||
    row.data[0].length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(row.data[0])) return undefined;
  try {
    return { owner: new PublicKey(row.owner), executable: row.executable, lamports: row.lamports,
      data: Buffer.from(row.data[0], "base64"), rentEpoch: typeof row.rentEpoch === "number" ? row.rentEpoch : undefined };
  } catch { return undefined; }
}

/** Observes finalized ER account state, not L1 settlement or proof validity. */
export class ErAccountObserver {
  private readonly url: string;
  private readonly openSocket?: (url: string) => ErObservationSocket;
  private readonly watches = new Set<Watch>();
  private readonly pending = new Map<number, { watch: Watch; timer: Timer }>();
  private readonly subscriptions = new Map<number, Watch>();
  private socket?: ErObservationSocket;
  private opened = false;
  private closed = false;
  private nextId = 1;
  private outstandingReads = 0;
  private poll?: ReturnType<typeof setInterval>;
  private reconnect?: Timer;
  private connectDeadline?: Timer;
  private reconnectDelay = 250;

  constructor(private readonly rpc: Pick<Connection, "getAccountInfoAndContext">, url: string, options: ErAccountObserverOptions = {}) {
    const endpoint = new URL(url);
    if (endpoint.username || endpoint.password || endpoint.hash || (endpoint.protocol !== "wss:" &&
      !(endpoint.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)))) {
      throw new Error("Expected a secure ER WebSocket endpoint or local ws://");
    }
    this.url = endpoint.toString();
    const Socket = (globalThis as unknown as { WebSocket?: new (url: string) => ErObservationSocket }).WebSocket;
    this.openSocket = options.openSocket ?? (Socket && (address => new Socket(address)));
  }

  waitForAccount<T>(address: PublicKey, select: (account: AccountInfo<Buffer>, slot: number) => T | undefined,
    options: ErAccountWatchOptions = {}): Promise<ErAccountObservation<T>> {
    const timeout = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300_000) return Promise.reject(new Error("Invalid ER observation timeout"));
    if (this.closed || this.watches.size >= MAX_WATCHES) return Promise.reject(new Error("ER observer closed or at capacity"));
    if (options.signal?.aborted) return Promise.reject(new Error("ER account observation aborted"));
    return new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        if (!this.watches.delete(watch)) return;
        clearTimeout(deadline);
        options.signal?.removeEventListener("abort", abort);
        if (watch.subscription !== undefined) this.unsubscribe(watch.subscription);
        if (!this.watches.size) this.stopTimers();
        settle();
      };
      const abort = () => watch.fail(new Error("ER account observation aborted"));
      const watch: Watch = { address, lastSlot: -1, nextRead: 0, reading: false, readAgain: false,
        consider: (account, slot, source) => {
          try {
            const value = select(account, slot);
            if (value !== undefined) finish(() => resolve({ value, slot, source }));
          } catch (error) { finish(() => reject(error)); }
        },
        fail: error => finish(() => reject(error)),
      };
      const deadline = setTimeout(() => watch.fail(new Error("ER account observation timed out")), timeout);
      this.watches.add(watch);
      options.signal?.addEventListener("abort", abort, { once: true });
      if (this.poll === undefined) this.poll = setInterval(() => {
        const now = performance.now();
        for (const active of this.watches) if (now >= active.nextRead) this.read(active);
      }, READ_INTERVAL_MS);
      if (this.opened) this.subscribe(watch);
      else this.connect();
      if (!this.openSocket) this.read(watch);
    });
  }

  close(): void {
    this.closed = true;
    this.stopTimers();
    if (this.socket) this.detach(this.socket);
    for (const watch of this.watches) watch.fail(new Error("ER observer closed"));
  }

  private stopTimers() {
    if (this.poll !== undefined) clearInterval(this.poll);
    if (this.reconnect !== undefined) clearTimeout(this.reconnect);
    this.poll = this.reconnect = undefined;
  }

  private connect() {
    if (this.closed || this.socket || this.reconnect !== undefined || !this.openSocket || !this.watches.size) return;
    let socket: ErObservationSocket;
    try { socket = this.openSocket(this.url); } catch { this.scheduleReconnect(); return; }
    this.socket = socket;
    this.connectDeadline = setTimeout(() => this.detach(socket), SUBSCRIBE_TIMEOUT_MS * 2);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectDeadline);
      this.connectDeadline = undefined;
      this.opened = true;
      for (const watch of this.watches) this.subscribe(watch);
    };
    socket.onmessage = ({ data }) => { if (this.socket === socket) this.message(data); };
    socket.onclose = socket.onerror = () => this.detach(socket);
  }

  private scheduleReconnect() {
    if (this.closed || this.reconnect !== undefined || !this.watches.size) return;
    this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect(); }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 4_000);
  }

  private detach(socket: ErObservationSocket) {
    if (this.socket !== socket) return;
    this.socket = undefined;
    clearTimeout(this.connectDeadline);
    this.connectDeadline = undefined;
    this.opened = false;
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try { socket.close(); } catch { /* The transport may already be gone. */ }
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    this.subscriptions.clear();
    if (!this.closed) {
      for (const watch of this.watches) { watch.subscription = undefined; this.read(watch, true); }
      this.scheduleReconnect();
    }
  }

  private subscribe(watch: Watch) {
    const socket = this.socket;
    if (!socket || !this.opened) return;
    // Timed-out callers can leave unacknowledged IDs. Bound them and drop the stream if they persist.
    if (this.pending.size >= MAX_WATCHES) { this.detach(socket); return; }
    const id = this.nextId++;
    const timer = setTimeout(() => this.detach(socket), SUBSCRIBE_TIMEOUT_MS);
    this.pending.set(id, { watch, timer });
    this.send(socket, id, "accountSubscribe", [watch.address.toBase58(), { encoding: "base64", commitment: "finalized" }]);
  }

  private unsubscribe(subscription: number) {
    this.subscriptions.delete(subscription);
    if (this.socket && this.opened) this.send(this.socket, this.nextId++, "accountUnsubscribe", [subscription]);
  }

  private send(socket: ErObservationSocket, id: number, method: string, params: unknown[]) {
    try { socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); }
    catch { this.detach(socket); }
  }

  private message(data: unknown) {
    if (typeof data !== "string" || data.length > MAX_MESSAGE_LENGTH) return;
    let row: ReturnType<typeof object>;
    try { row = object(JSON.parse(data)); } catch { return; }
    if (row?.jsonrpc !== "2.0") return;
    if (slotNumber(row.id)) {
      const entry = this.pending.get(row.id);
      if (!entry) return;
      this.pending.delete(row.id); clearTimeout(entry.timer);
      if (!slotNumber(row.result) || this.subscriptions.has(row.result)) {
        if (this.socket) this.detach(this.socket);
      } else if (this.watches.has(entry.watch)) {
        this.reconnectDelay = 250;
        entry.watch.subscription = row.result;
        this.subscriptions.set(row.result, entry.watch);
        // Subscribe first, then read the current projection to cover updates before the acknowledgement.
        this.read(entry.watch, true);
      } else this.unsubscribe(row.result);
    } else if (row.method === "accountNotification") {
      const params = object(row.params);
      const result = object(params?.result);
      const value = accountInfo(result?.value);
      const watch = slotNumber(params?.subscription) && this.subscriptions.get(params.subscription);
      if (watch && value !== undefined) this.deliver(watch, value, object(result?.context)?.slot, "subscription");
    }
  }

  private deliver(watch: Watch, value: AccountInfo<Buffer> | null, slot: unknown, source: ErObservationSource) {
    if (!this.watches.has(watch) || !slotNumber(slot) || slot < watch.lastSlot) return;
    watch.lastSlot = slot;
    if (value !== null) watch.consider(value, slot, source);
  }

  private read(watch: Watch, again = false) {
    if (!this.watches.has(watch)) return;
    if (watch.reading) { watch.readAgain ||= again; return; }
    if (this.outstandingReads >= MAX_WATCHES) return;
    watch.nextRead = performance.now() + (watch.subscription === undefined ? READ_INTERVAL_MS : HEALTHY_READ_INTERVAL_MS);
    watch.reading = true;
    this.outstandingReads++;
    void Promise.resolve().then(() => this.rpc.getAccountInfoAndContext(watch.address, "finalized"))
      .then(({ context, value }) => this.deliver(watch, value, context?.slot, "readback"))
      .catch(() => {})
      .finally(() => {
        this.outstandingReads--;
        watch.reading = false;
        if (watch.readAgain) { watch.readAgain = false; this.read(watch); }
      });
  }
}
