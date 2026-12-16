# Northstar SDK

TypeScript bindings for the Northstar continuity-v2 protocol. These bindings accept
only the framed session, receipt and bridge accounts used by that protocol. They do
not fall back to legacy instruction selectors or account layouts.

The native runtime must enable `checkpoint-continuity-v2`. These bindings do not
establish hosted deployment qualification or new proof acceptance.

To opt into the devnet SDK prerelease without changing the stable npm channel:

```bash
npm install @sonicsvm/northstar-sdk@devnet
```

Use the exact prerelease version in your lockfile for reproducible deployments.

## Build and test

```bash
npm ci
npm run build
npm test -- --runInBand
```

The default test command excludes funded live tests. Unit tests use deterministic
RPC fixtures; they are not evidence of a deployed validator lifecycle.

## Explicit deployment identity

Obtain all identities from the actual deployment. The SDK provides no production
checkpoint profile or implicit shared bridge deployment.

```typescript
import { NorthStarSDK, PublicKey } from "@sonicsvm/northstar-sdk";

function connect(deployment: {
  portal: PublicKey;
  tokenBridge: PublicKey;
  l1GenesisHash: string;
  checkpointProfile: Uint8Array;
  l1Rpc: string;
  erRpc: string;
}) {
  return new NorthStarSDK({
    portalProgramId: deployment.portal,
    tokenBridgeProgramId: deployment.tokenBridge,
    l1GenesisHash: deployment.l1GenesisHash,
    checkpointProfile: deployment.checkpointProfile,
    customEndpoints: {
      solana: deployment.l1Rpc,
      ephemeralRollup: deployment.erRpc,
    },
  });
}
```

The genesis hash must decode to exactly 32 nonzero bytes. The profile must also be
32 nonzero bytes. Before preparing L1 actions, the SDK verifies the RPC genesis.
Session actions additionally validate canonical address, ownership, incarnation,
profile, TTL and input counters. A stale input sequence fails on-chain; refresh the
snapshot only after resolving the previous transaction's outcome.

`getSessionSnapshot()` returns the L1 session, decoded state, context commitment
and next input sequence. `getExecutionSession()` additionally requires a healthy
ER runtime and the same session incarnation on both endpoints. Checkpoint errors,
missing session identity and malformed status fail closed.

## Supported L1 actions

- `buildOpenSession` / `openSession` bind the full network/profile identity and
  persistent session-epoch PDA. Pass the actual native validator in
  `OpenSessionConfig.validator` when it differs from the signing wallet.
- `buildDepositFee` / `depositFee` use a mutable session, context-derived receipt
  and the next authenticated input PDA.
- `buildDelegate` / `delegate` support at most two wallet accounts per transaction.
  The SDK stages System Program ownership transfer and reserves one input per
  account. Program-owned accounts require CPI from their owner program; a wallet
  signature cannot replace that authorization.
- `buildRegisterSessionBridgeInstruction` requires the session authority and
  configured bridge program. Registration is not permissionless.

Amounts accept `bigint` or safe integer numbers. Encoders reject overflow, unsafe
number precision, nonpositive amounts and out-of-range mint decimals.

Wallet methods first apply local signatures, then call `WalletSignTransaction`.
They send to L1 and confirm by bounded HTTP polling. Preflight is enabled by
default. A confirmation timeout is an uncertain outcome, not permission to sign a
replacement transaction.

```typescript
import { signVersionedTransaction } from "@sonicsvm/northstar-sdk";

await sdk.depositFee(
  user.publicKey,
  10_000_000n,
  async transaction => signVersionedTransaction(transaction, [user]),
  {},
);
```

Builder-only methods return instructions, fee payer, blockhash and last valid
block height. `buildDelegate` also returns buffer keypairs that must sign.

## Token custody and delegation

Low-level token builders do not sign, send or establish RPC readiness. Use a fresh
L1 snapshot for input creation and an execution snapshot before ER submission.
Their explicit context and sequence allow composition without hidden counters.

```typescript
const snapshot = await sdk.getSessionSnapshot();
const registry = await sdk.portal.deriveSessionBridgePDA(snapshot.context, mint);
const erTokenAccount = sdk.tokenBridge.deriveErTokenAccountPDA(registry, owner);

const deposit = sdk.buildTokenBridgeDepositInstruction({
  payer,
  owner,
  session: snapshot.address,
  sessionContext: snapshot.context,
  sequence: snapshot.nextSequence,
  sessionBridge: registry,
  vault: sdk.tokenBridge.deriveVaultPDA(registry),
  erTokenAccount,
  sourceTokenAccount,
  vaultTokenAccount,
  mint,
  tokenProgram,
  amount: 600n,
  decimals: 6,
});
```

`buildInitializeTokenVaultInstruction` and
`buildInitializeErTokenAccountInstruction` initialize custody metadata.
`buildDelegateErTokenAccountInstruction` takes the same explicit session context,
sequence and mint, plus `gridId`. Its 13-account contract includes the origin
baseline and authenticated input. The bridge signs its account PDA during CPI.
A program-owned token authority must provide its own signed CPI; `payer` remains a
separate funded signer.

Deposits use the 17-account custody/input contract. The SDK rejects mismatched
registry, owner-derived ER account, vault and session bindings. The on-chain
programs remain responsible for custody and instruction authorization.

Before the first token deposit, call `depositFee` with the session validator as
recipient to fund the runtime manager's ER SOL balance. The manager signs
authenticated token-input executions and pays their fees and cursor rent,
independently of the user transaction fee payer. L1 SOL alone does not fund it.
This SOL funding input must precede the token input in session ingress order.

## Deferred payouts

`buildErSolWithdrawalInstructions` constructs Portal `StartWithdrawal` after
checking L1/ER identity and runtime health. Submit its instructions to
`getEphemeralRpc()`, not L1. `buildErSolWithdrawal` uses the same account as source
and recipient.

For SPL, call `getExecutionSession()` and pass its context to
`buildTokenBridgeStartWithdrawalInstruction`. Include `mint`: the seven-account
contract checks mint decimals before the ER debit. Settlement pays the destination
on L1 later. An ER debit alone is not evidence of payout; inspect the finalized L1
destination balance and settlement status.

`buildTokenBridgeTransferInstruction` constructs an ER token transfer without a
payout. It does not submit transactions.

## ER transaction submission

Use `sdk.sendAndConfirmErTransaction(signedTransaction, options)` for transactions
already built and signed for `getEphemeralRpc()`. It pins the execution session,
polls ER receipts, and retries only an explicit checkpoint admission refusal.
Every broadcast uses the original signed bytes. A successful send or observed
receipt stops broadcasts, even if a later status poll returns null. Defaults are
a five-minute timeout, 500 ms polling, and at most 600 attempts. Existing L1
submission methods are unchanged.

Catch the exported `ErAdmissionError` and switch on `reason`, not `message`:

| `reason` | Meaning | `canResendUnchanged` |
| --- | --- | --- |
| `runtime-syncing` | ER sync is still in progress. | Only if this submission had no accepted send or observed receipt. |
| `settlement-pending` | The retry budget ended after a known checkpoint admission refusal, with no later uncertain send. | `true` |
| `checkpoint-error` | The runtime reported a checkpoint fault. | `false` |

When `canResendUnchanged` is true, use only the saved signed bytes after the ER is
ready, and only while they are valid in the same execution session. The property
describes this SDK call, not any other attempts to send the same transaction. The
error carries the saved `signature` when it comes from a submission helper. If a
send might have landed, reconcile that signature; a timeout, transport failure,
or missing receipt is not a reason to sign a replacement.

Current validators use a generic RPC error code for settlement refusal. The SDK
keeps the exact legacy response check inside the submission helper and does not
classify unknown responses as safe to resend.

### Show VRF request receipt before settlement

The [devnet VRF integration preview](examples/er-vrf-preview/) includes a read-only receipt lookup and a separate offline callback recording for handler tests. Neither sends a transaction.

Use the fast acknowledgement instead of the long send/confirm call when the app
needs an early status. Save the signed transaction and its request identity before
submitting it.

```ts
const receipt = await sdk.sendAndAcknowledgeErTransaction(signedVrfRequest);
switch (receipt.status) {
  case "er-confirmed":
    showStatus("Request received — randomness pending");
    break;
  case "settlement-pending":
    showStatus("Waiting for a checkpoint before the ER can accept the request");
    break;
  case "unconfirmed":
    showStatus("Request confirmation pending");
    break;
}
```

`er-confirmed` requires a successful ER receipt for the exact signature and a
matching ER session. It is not a VRF result, callback receipt, or L1 settlement.
The SDK runs the L1 and ER admission reads in parallel without caching the session.
It checks the ER session and sync status again before returning a receipt.
The SDK checks immediately after submission, then polls within a default 2.8-second
budget from the call, excluding wallet signing. `settlement-pending` reports an
observed admission refusal with no later ambiguous send; `unconfirmed` does not
mean the transaction failed. Reconcile the saved signature in the same session.
Do not create a replacement request or show a VRF result based on either status.
Settlement backpressure can still prevent an acknowledgement inside the budget.

### Observe the finalized ER output without waiting for a poll

Reuse one observer for all draws. Supply the WebSocket endpoint for the same ER
as the SDK's HTTP endpoint. Start the watch before sending the signed request.
The selector must check the expected consumer owner and identify this draw's
output, not a stale value in a reused account.

```ts
const observer = sdk.createErAccountObserver("wss://ephemeral.devnet.sonic.game/");
const cancel = new AbortController();
const output = observer.waitForAccount(consumerSlot, (account) => {
  if (!account.owner.equals(consumerProgramId)) return undefined;
  return decodeOutputForThisDraw(account.data); // undefined until this draw has an output
}, { signal: cancel.signal });

// Keep request receipt and callback observation separate.
const receipt = sdk.sendAndAcknowledgeErTransaction(signedVrfRequest);
void receipt.then(showRequestStatus, reconcileOriginalSignature);
const { value, slot, source } = await output;
// If abandoning the watch, call cancel.abort(); at app shutdown, observer.close().
```

The observer reads back after subscribing and reconnecting, and falls back to
bounded HTTP checks if the stream is unavailable. Use the runtime's WebSocket
or supply `openSocket` on clients without one. `source` distinguishes a push
notification from a readback. The result is finalized **on the ER**; it is not
L1 settlement, and the observer does not independently verify a VRF proof or
submit, resend, or replace a transaction.

For checkpoint-gated VRF, use `calculateErVrfDeadlineSlots(budget, limits)` with the
observed ER slot interval and Coordinator limits. Include checkpoint wait,
challenge/finality, queue wait, delivery, and a safety margin in milliseconds.
The validator's configured 10 ms sleep excludes bank-processing time and is not
an observed slot interval. A 24,000-slot on-chain minimum is about 14.4 minutes
at an observed 36 ms per slot; a 65,535-slot maximum is about 39.3 minutes.
The helper rounds up, applies the on-chain minimum, and rejects an insufficient
ceiling. It does not guarantee a wall-clock TTL or change on-chain configuration.
Checkpoint-gated signing and settlement-pending write retries remain required.

## Unavailable lifecycle operations

Close-session, undelegation, undelegation-request and immediate token-payout APIs
currently throw before signing. They are not implemented continuity lifecycle
bindings. No legacy instruction is emitted as a substitute.

## Funded live tests

`npm run test:integration` exercises wallet delegation, explicit SOL credit, two
payouts and a later top-up. `npm run test:spl-token-live` exercises token custody,
owner-program delegation, ER transfer and deferred SPL payout. Both require a
running matching native runtime; they do not start or restart a validator.

Set `PORTAL_PROGRAM_ID`, `TOKEN_BRIDGE_PROGRAM_ID`, `VALIDATOR_IDENTITY`,
`L1_GENESIS_HASH`, `CHECKPOINT_PROFILE` (64 hex digits), and
`TRANSFER_SOURCE_PRIVATE_KEY` (base58). Set `VALIDATOR_RPC` and
`EPHEMERAL_ROLLUP_RPC` for the actual endpoints; `NORTHSTAR_GRID_ID` defaults to 0.
Existing sessions must match the expected authority, validator, grid and profile.
They are never closed or reset automatically.

Funded tests reject mainnet. Other than the exact devnet genesis, they permit only
loopback L1 endpoints inside `NORTHSTAR_SANDBOX=1`. They use disposable development
accounts and leave active delegated state; do not use production funding keys.
A type-checked live test is not a successful live run or restart qualification.
The [local RPC report](tests/evidence/continuity-local-rpc.json) records SPL custody,
transfer and payout, retained balances after a same-ledger restart, and two SOL
payouts after that restart. It does not qualify hosted deployment or proof acceptance.

## Wire contract

`PortalProgram` parses exact-length frames: Session 378 bytes, DepositReceipt 137
bytes and SessionBridge 209 bytes. It rejects legacy frames and trailing bytes.
The stable embedded structs are part of these frames, not an alternate API.

Session commitments match native `SessionIdentityV2`: domain-separated Borsh,
full little-endian `u128` nonce and SHA-256 with the protocol field mask. Tests
include independently generated native vectors for low and high nonce bits.

Context-derived PDA seeds use `session_bridge_v2`, `deposit_receipt_v2` and
`ingress_v2`. The session context binds L1 genesis, Portal, session, nonce, grid,
validator and checkpoint profile. Never reuse an old context after reopening a
session.

## License

MIT
