import { AccountInfo, PublicKey } from "@solana/web3.js";
import { ErAccountObserver, ErObservationSocket } from "../src/solana/erAccountObserver";

const address = new PublicKey(new Uint8Array(32).fill(7));
const owner = new PublicKey(new Uint8Array(32).fill(8));
const account = { owner, executable: false, lamports: 1, data: Buffer.from([9]) };
const select = (value: AccountInfo<Buffer>) => value.data[0] === 9 ? value.data[0] : undefined;
const flush = () => new Promise(resolve => setImmediate(resolve));

class Socket implements ErObservationSocket {
  onopen: ErObservationSocket["onopen"] = null;
  onmessage: ErObservationSocket["onmessage"] = null;
  onclose: ErObservationSocket["onclose"] = null;
  onerror: ErObservationSocket["onerror"] = null;
  sent: { id: number; method: string; params: unknown[] }[] = [];
  send(message: string) { this.sent.push(JSON.parse(message)); }
  close() { this.onclose?.(); }
  ack(id: number, subscription: number) { this.emit({ id, jsonrpc: "2.0", result: subscription }); }
  account(subscription: number, slot: number, value: number) {
    this.emit({ jsonrpc: "2.0", method: "accountNotification", params: { subscription, result: {
      context: { slot }, value: { ...account, owner: owner.toBase58(), data: [Buffer.from([value]).toString("base64"), "base64"] },
    } } });
  }
  private emit(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

function fixture() {
  const read = jest.fn().mockResolvedValue({ context: { slot: 2 }, value: null });
  const sockets: Socket[] = [];
  const observer = new ErAccountObserver({ getAccountInfoAndContext: read }, "wss://er.example.invalid", {
    openSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
  });
  return { read, sockets, observer };
}

test("uses a single stream and delivers each finalized update without waiting for polling", async () => {
  const { read, observer, sockets } = fixture();
  const first = observer.waitForAccount(address, select, { timeoutMs: 1_000 });
  void first.catch(() => {});
  try {
    expect(sockets).toHaveLength(1);
    const socket = sockets[0];
    socket.onopen?.();
    expect(socket.sent[0]).toMatchObject({ method: "accountSubscribe", params: [address.toBase58(), { encoding: "base64", commitment: "finalized" }] });
    socket.ack(socket.sent[0].id, 0);
    await flush();
    expect(read).toHaveBeenCalledWith(address, "finalized");
    socket.account(0, 9, 1);
    socket.account(0, 8, 9);
    socket.account(0, 10, 9);
    await expect(first).resolves.toEqual({ value: 9, slot: 10, source: "subscription" });
    expect(socket.sent[1]).toMatchObject({ method: "accountUnsubscribe", params: [0] });
    const second = observer.waitForAccount(address, select);
    expect(sockets).toHaveLength(1);
    socket.ack(socket.sent[2].id, 1);
    socket.account(1, 11, 9);
    await expect(second).resolves.toEqual({ value: 9, slot: 11, source: "subscription" });
  } finally { observer.close(); }
});

test("finds output missed during disconnect without accepting a stale read", async () => {
  const { read, observer, sockets } = fixture();
  const result = observer.waitForAccount(address, select, { timeoutMs: 1_500 });
  try {
    const socket = sockets[0]; socket.onopen?.(); socket.ack(socket.sent[0].id, 3);
    await flush();
    socket.account(3, 10, 1);
    read.mockResolvedValueOnce({ context: { slot: 9 }, value: account });
    socket.onclose?.();
    await flush();
    read.mockResolvedValueOnce({ context: { slot: 11 }, value: account });
    await expect(result).resolves.toEqual({ value: 9, slot: 11, source: "readback" });
  } finally { observer.close(); }
});

test("cleans up an acknowledged subscription even if the caller cancelled before the ack", async () => {
  const { observer, sockets } = fixture();
  const cancellation = new AbortController();
  const result = observer.waitForAccount(address, select, { signal: cancellation.signal });
  try {
    const socket = sockets[0]; socket.onopen?.();
    cancellation.abort();
    await expect(result).rejects.toThrow("aborted");
    socket.ack(socket.sent[0].id, 5);
    expect(socket.sent[1]).toMatchObject({ method: "accountUnsubscribe", params: [5] });
  } finally { observer.close(); }
});
