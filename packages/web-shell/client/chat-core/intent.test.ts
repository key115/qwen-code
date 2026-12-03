// 【補足】このファイルの役割: chat-core/intent.ts の純粋関数群の単体テスト。
// intent.ts は「ユーザー操作（送信・キャンセル・圧縮など）の要求が、サーバーに受理されたか（admission）」と
// 「その効果が実際に確定したか（outcome）」を区別して管理するロジックで、daemon 版・managed 版の
// チャットコントローラーが共通で使う。ここでは次の 3 点を検証する:
//   1. 受理結果 × 確定の証拠（witness）から outcome を決める判定表（truth table）
//   2. 操作一覧の保持（retention）と確認済み操作の削除（acknowledge）
//   3. 操作一覧からチャットの段階（phase: idle / submitting / running / cancelling / failed）の導出
import { describe, expect, it } from 'vitest';
import type { ChatOperation, IntentTarget } from './contract.js';
import {
  acknowledgeOperation,
  deriveChatPhase,
  isTerminalOperation,
  resolveIntent,
  resolveOutcome,
  retainOperations,
} from './intent.js';

// 【補足】テスト全体で使う既定の対象（どのセッションのどのターンに対する操作か）。
const target: IntentTarget = { sessionId: 's1', turnId: 't1' };

// 【補足】テスト用の ChatOperation を作るファクトリ。state は既定で 'pending'、target は既定値を使い、
// 引数で上書きできる。型 `Partial<ChatOperation> & Pick<ChatOperation, 'id' | 'kind'>` は
// 「全プロパティ任意（Partial）だが id と kind だけは必須（Pick）」という意味の交差型（&）。
// `{ ..., ...overrides }` のスプレッド構文で、後に書いた overrides の値が既定値を上書きする。
function operation(
  overrides: Partial<ChatOperation> & Pick<ChatOperation, 'id' | 'kind'>,
): ChatOperation {
  return { state: 'pending', target, ...overrides };
}

// 【補足】resolveOutcome / resolveIntent の判定表を検証する。核心は
// 「HTTP 送信が成功した（受理された）だけでは効果が確定したとみなさない」という原則。
// これを誤ると、実際にはエージェントが処理していないのに UI が「完了」と表示してしまう。
describe('admission/outcome truth table', () => {
  // 【補足】受理されなかった（rejected）要求には、証拠が何であっても outcome が付かない（undefined）こと。
  // `as const` は配列要素を string ではなくリテラル型（'settled' 等）として扱わせ、引数の型に合わせるため。
  it('rejected admission carries no outcome for any witness', () => {
    for (const witness of ['settled', 'failed', 'none'] as const) {
      expect(resolveOutcome('rejected', witness)).toBeUndefined();
    }
  });

  // 【補足】受理済みでも確定の証拠がない（witness='none'）なら 'unsettled'（未確定）であり、'established' にはならないこと。
  it('transport success alone never produces established', () => {
    expect(resolveOutcome('accepted', 'none')).toBe('unsettled');
    expect(resolveIntent('accepted', 'none', target).outcome).toBe('unsettled');
  });

  // 【補足】'established' になるのは「受理済み」かつ「成功の証拠あり」の場合だけ。受理が不明（unknown）なら証拠があっても未確定。
  it('established requires an accepted admission and a settled witness', () => {
    expect(resolveOutcome('accepted', 'settled')).toBe('established');
    expect(resolveOutcome('unknown', 'settled')).toBe('unsettled');
  });

  // 【補足】'failed' も同様に、受理済み＋失敗の証拠が揃ったときだけ。受理が不明なら未確定のまま。
  it('failed requires an accepted admission and a failed witness', () => {
    expect(resolveOutcome('accepted', 'failed')).toBe('failed');
    expect(resolveOutcome('unknown', 'failed')).toBe('unsettled');
  });

  // 【補足】通信エラー等で受理されたか分からない要求は、後の突き合わせ（reconciliation）までは unsettled のまま。
  it('unknown admission stays unsettled until reconciliation', () => {
    expect(resolveOutcome('unknown', 'none')).toBe('unsettled');
  });

  // 【補足】resolveIntent が target（sessionId / turnId / attemptId / requestId）を欠落させずに結果へ引き継ぐこと。
  // target は後でサーバーからのイベントと要求を対応付ける（correlation）ために使うため、欠けると突き合わせできない。
  it('resolveIntent keeps the correlation target', () => {
    const result = resolveIntent('accepted', 'settled', {
      sessionId: 's1',
      turnId: 't1',
      attemptId: 'a1',
      requestId: 'r1',
    });
    expect(result.target).toEqual({
      sessionId: 's1',
      turnId: 't1',
      attemptId: 'a1',
      requestId: 'r1',
    });
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('established');
  });
});

// 【補足】retainOperations / acknowledgeOperation の検証。追跡中の操作一覧が無制限に増えないよう
// 終端（完了・失敗）の操作は「種類 × 対象」ごとに最新 1 件だけ残し、未確定の操作は決して捨てない、という規則。
describe('operation retention', () => {
  // 【補足】'established' と 'failed' だけが終端状態で、'pending' / 'running' / 'unsettled' は非終端であること。
  it('classifies terminal states', () => {
    expect(isTerminalOperation('established')).toBe(true);
    expect(isTerminalOperation('failed')).toBe(true);
    for (const state of ['pending', 'running', 'unsettled'] as const) {
      expect(isTerminalOperation(state)).toBe(false);
    }
  });

  // 【補足】同じ種類（cancel）・同じ対象の終端操作が 2 件あれば、後の c2 だけが残る。種類の違う s1（submit）は別枠で残る。
  it('keeps at most the latest terminal entry per kind and target', () => {
    const ops = [
      operation({ id: 'c1', kind: 'cancel', state: 'established' }),
      operation({ id: 'c2', kind: 'cancel', state: 'failed' }),
      operation({ id: 's1', kind: 'submit', state: 'established' }),
    ];
    const retained = retainOperations(ops);
    expect(retained.map((op) => op.id)).toEqual(['c2', 's1']);
  });

  // 【補足】種類が同じでも対象（turnId）が異なれば別キーとして扱われ、両方残ること。
  it('keeps terminal entries for distinct targets', () => {
    const ops = [
      operation({ id: 'c1', kind: 'cancel', state: 'established' }),
      operation({
        id: 'c2',
        kind: 'cancel',
        state: 'established',
        target: { sessionId: 's1', turnId: 't2' },
      }),
    ];
    expect(retainOperations(ops).map((op) => op.id)).toEqual(['c1', 'c2']);
  });

  // 【補足】非終端の操作は種類・対象が重なっても全件残ること。特に unsettled は画面リフレッシュ後も
  // 結果の確認待ちとして残す必要がある（捨てると、確定したかどうか分からない操作を見失う）。
  it('keeps every non-terminal entry, including unsettled across refresh', () => {
    const ops = [
      operation({ id: 'u1', kind: 'submit', state: 'unsettled' }),
      operation({ id: 'u2', kind: 'cancel', state: 'unsettled' }),
      operation({ id: 'p1', kind: 'compression', state: 'running' }),
    ];
    expect(retainOperations(ops).map((op) => op.id)).toEqual([
      'u1',
      'u2',
      'p1',
    ]);
  });

  // 【補足】acknowledgeOperation は指定 ID の「終端」操作だけを削除する。非終端（u1）を指定しても削除されない。
  it('acknowledgement removes only the named terminal entry', () => {
    const ops = [
      operation({ id: 'c1', kind: 'cancel', state: 'established' }),
      operation({ id: 'u1', kind: 'submit', state: 'unsettled' }),
    ];
    expect(acknowledgeOperation(ops, 'c1').map((op) => op.id)).toEqual(['u1']);
    expect(acknowledgeOperation(ops, 'u1').map((op) => op.id)).toEqual([
      'c1',
      'u1',
    ]);
  });
});

// 【補足】deriveChatPhase が操作一覧からチャットの段階を正しく導出するかを検証する。
// この段階は UI の表示（送信ボタンの状態、スピナー、「キャンセル中」表示など）に直結する。
describe('phase derivation', () => {
  // 【補足】未確定のキャンセル操作があれば、実行中の送信があっても 'cancelling' が最優先になること。
  it('an unestablished cancel operation yields cancelling', () => {
    for (const state of ['pending', 'running', 'unsettled'] as const) {
      const ops = [
        operation({ id: 's1', kind: 'submit', state: 'running' }),
        operation({ id: 'c1', kind: 'cancel', state }),
      ];
      expect(deriveChatPhase(ops, 'idle')).toBe('cancelling');
    }
  });

  // 【補足】キャンセルが確定済み（終端）なら、もう 'cancelling' ではなく、渡した確定状態（idle）に戻ること。
  it('a settled cancel operation does not keep cancelling', () => {
    const ops = [operation({ id: 'c1', kind: 'cancel', state: 'established' })];
    expect(deriveChatPhase(ops, 'idle')).toBe('idle');
  });

  // 【補足】送信操作が pending なら 'submitting'（送信中）、running か unsettled なら 'running'（実行中）になること。
  it('submit states map to submitting and running', () => {
    expect(
      deriveChatPhase(
        [operation({ id: 's1', kind: 'submit', state: 'pending' })],
        'idle',
      ),
    ).toBe('submitting');
    for (const state of ['running', 'unsettled'] as const) {
      expect(
        deriveChatPhase(
          [operation({ id: 's1', kind: 'submit', state })],
          'idle',
        ),
      ).toBe('running');
    }
  });

  // 【補足】有効な操作がない場合は、呼び出し元が渡した確定状態（'idle' / 'failed'）をそのまま返すこと。
  it('no active operations passes the settled phase through', () => {
    expect(deriveChatPhase([], 'idle')).toBe('idle');
    expect(deriveChatPhase([], 'failed')).toBe('failed');
  });
});
