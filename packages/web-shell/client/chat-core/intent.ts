import type {
  Admission,
  ChatOperation,
  ChatPhase,
  IntentResult,
  IntentTarget,
  OperationState,
} from './contract.js';

// 【補足】このファイルの役割:
// chat-core/contract.ts で定義したインテント（ユーザー操作の要求）と操作（ChatOperation）の状態を
// 扱う純粋関数群。daemon/chat-intents.ts、daemon/chat-controller.ts、managed/chat-controller.ts などが使う。
// - resolveOutcome / resolveIntent: 受理結果と「確定の証拠」から IntentResult を作る。
// - retainOperations / acknowledgeOperation: 追跡中の操作一覧の保持・削除。
// - deriveChatPhase: 操作一覧からチャット全体の段階（送信中・実行中・キャンセル中など）を導出。

// 【補足】効果が確定したことの「証拠（witness）」: settled（成功で確定）／ failed（失敗で確定）／
// none（通信レベルで受け付けられただけで、効果の確証が無い）。
export type OutcomeWitness = 'settled' | 'failed' | 'none';

// Admission is not establishment: a transport-level acceptance (witness
// 'none') never produces 'established', and 'established'/'failed' require
// an accepted admission. An unknown admission stays unsettled until
// reconciliation upgrades it.
// 日本語: 受理（admission）は成立（establishment）ではない。通信レベルの受け付け（witness が 'none'）だけでは
// 'established' にならず、'established'/'failed' は受理済み（accepted）が前提。受理が不明（unknown）の場合は、
// 後の突き合わせ（reconciliation）で格上げされるまで unsettled のまま。
// 【補足】判定表: rejected → undefined ／ witness=none → unsettled ／ unknown → unsettled ／
// accepted+settled → established ／ accepted+failed → failed。
export function resolveOutcome(
  admission: Admission,
  witness: OutcomeWitness,
): IntentResult['outcome'] {
  if (admission === 'rejected') return undefined;
  if (witness === 'none') return 'unsettled';
  if (admission !== 'accepted') return 'unsettled';
  return witness === 'settled' ? 'established' : 'failed';
}

// 【補足】resolveOutcome の結果を target と合わせて IntentResult にまとめる。
export function resolveIntent(
  admission: Admission,
  witness: OutcomeWitness,
  target: IntentTarget,
): IntentResult {
  return { admission, outcome: resolveOutcome(admission, witness), target };
}

// 【補足】終端状態（これ以上変化しない状態）。unsettled は後で確定し得るので終端ではない。
const TERMINAL_STATES: readonly OperationState[] = ['established', 'failed'];

export function isTerminalOperation(state: OperationState): boolean {
  return TERMINAL_STATES.includes(state);
}

// 【補足】IntentTarget を Map のキーにするための文字列化。オブジェクトは参照比較になり Map のキーに
// 向かないため、値を配列にして JSON 文字列にする（省略値は null に揃えて順序を固定）。
function targetKey(target: IntentTarget): string {
  return JSON.stringify([
    target.sessionId,
    target.turnId ?? null,
    target.attemptId ?? null,
    target.requestId ?? null,
  ]);
}

// Keeps every non-terminal entry (unsettled included, so it survives a
// refresh) plus at most the latest terminal entry per kind and target.
// 日本語: 非終端のエントリはすべて残し（unsettled も含むので、リフレッシュ後も残る）、
// 終端のエントリは種類と対象ごとに最新のものを最大 1 つだけ残す。
// 【補足】Map.set は同じキーを上書きするので、配列の後ろにある（＝新しい）エントリが残る。
export function retainOperations(
  operations: readonly ChatOperation[],
): ChatOperation[] {
  const active: ChatOperation[] = [];
  const latestTerminal = new Map<string, ChatOperation>();
  for (const operation of operations) {
    if (isTerminalOperation(operation.state)) {
      latestTerminal.set(
        `${operation.kind}|${targetKey(operation.target)}`,
        operation,
      );
    } else {
      active.push(operation);
    }
  }
  return [...active, ...latestTerminal.values()];
}

// 【補足】画面側が結果を確認（acknowledge）した終端の操作を一覧から取り除く。非終端の操作は消さない。
export function acknowledgeOperation(
  operations: readonly ChatOperation[],
  operationId: string,
): ChatOperation[] {
  return operations.filter(
    (operation) =>
      operation.id !== operationId || !isTerminalOperation(operation.state),
  );
}

// 【補足】操作一覧からチャットの段階を導出する。優先順位:
// 1. 未確定のキャンセルがあれば 'cancelling'
// 2. 実行中または unsettled の送信があれば 'running'
// 3. それ以外の未確定の送信（pending）があれば 'submitting'
// 4. 何も無ければ呼び出し元が渡した確定状態（'idle' か 'failed'）
export function deriveChatPhase(
  operations: readonly ChatOperation[],
  settled: 'idle' | 'failed',
): ChatPhase {
  const active = operations.filter(
    (operation) => !isTerminalOperation(operation.state),
  );
  if (active.some((operation) => operation.kind === 'cancel')) {
    return 'cancelling';
  }
  const submits = active.filter((operation) => operation.kind === 'submit');
  if (
    submits.some(
      (operation) =>
        operation.state === 'running' || operation.state === 'unsettled',
    )
  ) {
    return 'running';
  }
  if (submits.length > 0) return 'submitting';
  return settled;
}
