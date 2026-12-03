// 【補足】このファイルの役割:
// デーモン（qwen serve）がワークスペースのランタイムを停止したときに送る終端イベント
// `session_closed`（cause: 'workspace_runtime_stop'）について、
//  1. asKnownDaemonEvent（src/daemon/events.js）が正しい形だけを既知イベントとして受理するか
//  2. normalizeDaemonEvent（src/daemon/ui/normalizer.js）が UI 向けの表示イベントへ
//     正しく変換するか（永続化未確認なら回復不能エラー、確認済みなら通常のステータス）
// を検証する。UI 側（Web Shell 等）はこの正規化結果をそのまま表示するので、文言や種別の
// 退行は利用者に「セッションが保存されたか分からない」状態を見落とさせることにつながる。
import { describe, it, expect } from 'vitest';
import { asKnownDaemonEvent } from '../../src/daemon/events.js';
import { normalizeDaemonEvent } from '../../src/daemon/ui/normalizer.js';
import type { DaemonEvent } from '../../src/daemon/types.js';
// 【補足】強制停止（SIGKILL、exitCode は null）を表す終端イベントを生成するヘルパー。
// extra で一部フィールドを上書きし、不正値や欠落のケースを作る。
const terminal = (extra: Record<string, unknown> = {}): DaemonEvent => ({
  id: 1,
  v: 1,
  type: 'session_closed',
  data: {
    sessionId: 'session',
    reason: 'client_close',
    cause: 'workspace_runtime_stop',
    persistenceUnconfirmed: true,
    exitCode: null,
    signalCode: 'SIGKILL',
    ...extra,
  },
});
describe('workspace runtime stop terminal events', () => {
  it('accepts a legitimate forced-stop event with nullable exit code', () => {
    const frame = terminal();
    expect(asKnownDaemonEvent(frame)).toBe(frame);
  });
  // 【補足】exitCode が文字列、signalCode が数値など型が不正なイベントは「既知イベント」と
  // みなさず undefined を返す（=未知フレームとして扱い、誤った解釈をしない）ことを確認する。
  it.each([{ exitCode: 'none' }, { signalCode: 3 }])(
    'rejects malformed forced-stop exit fields %j',
    (extra) => {
      const frame = terminal(extra);
      expect(asKnownDaemonEvent(frame)).toBeUndefined();
    },
  );
  it('warns UI consumer when stopped session persistence is unconfirmed', () => {
    const events = normalizeDaemonEvent(terminal());
    // Pin the exact copy and severity: a loose-text match would still pass
    // after a rewording, and a regression to a status line would read as an
    // ordinary close.
    //
    // 日本語
    // 文言と重要度（severity）を厳密に固定する。緩い部分一致だと言い回しを変えても
    // 通ってしまうし、エラーからステータス行に退行すると通常のクローズと見分けがつかなくなる。
    expect(events).toEqual([
      expect.objectContaining({
        type: 'error',
        recoverable: false,
        text: 'Workspace runtime stopped; session persistence is unconfirmed.',
      }),
    ]);
  });
  // 【補足】persistenceUnconfirmed が無い（=永続化確認済み）場合は、エラーではなく
  // 通常のステータス「Workspace runtime stopped.」として表示されることを確認する。
  it('renders the graceful stop copy when persistence is confirmed', () => {
    const frame = terminal();
    delete (frame.data as Record<string, unknown>).persistenceUnconfirmed;
    expect(normalizeDaemonEvent(frame)).toEqual([
      expect.objectContaining({
        type: 'status',
        text: 'Workspace runtime stopped.',
      }),
    ]);
  });
  // 【補足】cause も無い普通のクローズでは「Session closed」と表示し、プロトコル上の内部トークン
  // （reason: 'client_close'）が UI テキストに漏れないことを確認する。
  it('renders an ordinary close without leaking the wire reason token', () => {
    const frame = terminal();
    delete (frame.data as Record<string, unknown>).persistenceUnconfirmed;
    delete (frame.data as Record<string, unknown>).cause;
    const events = normalizeDaemonEvent(frame);
    expect(events).toEqual([
      expect.objectContaining({ type: 'status', text: 'Session closed' }),
    ]);
    expect(JSON.stringify(events)).not.toContain('client_close');
  });
});
