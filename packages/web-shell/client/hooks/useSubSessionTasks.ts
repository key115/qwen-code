// 【補足】このファイルの役割: 現在のセッションが送り出した「サブセッションタスク」（/send や
// create_sub_session ツールで別セッションに依頼した作業）の状態一覧を daemon から取得して返すフック。
// client/App.tsx の useSubSessionTasks(...) から呼ばれ、結果は UI のタスク表示に使われる。
// 更新のきっかけ: daemon のワークスペースイベント（subSessionTaskVersions のバージョン増加）、
// 呼び出し側の refreshKey 変更、実行中タスクがある間の低頻度ポーリング。
import { useEffect, useRef, useState } from 'react';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useDaemonSessionOwnerGuard,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';

// The daemon pushes a change event; this only backs it up if one is missed.
// daemon は変更イベントをプッシュしてくる。このポーリングは、そのイベントを取りこぼした場合の保険にすぎない。
const RUNNING_POLL_INTERVAL_MS = 10_000;

/**
 * The sends this session made that the daemon reports back to it (a
 * person's `/send`, or the model's `create_sub_session` in `sent` mode).
 * Re-read when the daemon says one started or settled, when `refreshKey`
 * changes, and slowly while one is still running.
 *
 * 日本語
 * このセッションが行い、daemon がこのセッションに報告してくる「送信」の一覧
 * （人による `/send`、またはモデルが `sent` モードで呼んだ `create_sub_session`）。
 * daemon がその開始・終了を通知したとき、`refreshKey` が変わったとき、
 * そしてまだ実行中のものがある間はゆっくりした間隔で、読み直す。
 *
 * 【補足】引数: sessionId=対象セッション ID（未確定なら undefined）、enabled=取得を行うか、
 * refreshKey=呼び出し側が強制再取得したいときに増やす値（既定値 0。TypeScript の既定引数）。
 */
export function useSubSessionTasks(
  sessionId: string | undefined,
  enabled: boolean,
  refreshKey = 0,
): DaemonSessionSubSessionTaskStatus[] {
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  // 【補足】owner は「この時点のセッション所有者」のスナップショット。セッションが切り替わって
  // isCurrent() が false になったら取り直す。owner の参照が変わると下の effect が再実行され、
  // 古いセッション向けに発行した非同期取得の結果は owner.isCurrent() のチェックで捨てられる。
  const ownerRef = useRef(ownerGuard.capture());
  if (!ownerRef.current?.isCurrent()) ownerRef.current = ownerGuard.capture();
  const owner = ownerRef.current;
  const signals = useWorkspaceEventSignals();
  // 【補足】daemon がサブセッションタスクの変化を通知するたびに増えるカウンタ。依存配列に入れて再取得のきっかけにする。
  const version = sessionId
    ? (signals?.subSessionTaskVersions?.[sessionId] ?? 0)
    : 0;
  const [tasks, setTasks] = useState<DaemonSessionSubSessionTaskStatus[]>([]);
  const [tick, setTick] = useState(0);

  // 【補足】tick はポーリング用のカウンタ。値自体は使わず、増やすことで取得 effect を再実行させる。

  // 【補足】所有者またはセッションが変わったら、前のセッションのタスク一覧を即座に消す。
  useEffect(() => {
    setTasks([]);
  }, [owner, sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    // 【補足】disposed は「この effect が既に破棄（依存変化/アンマウント）されたか」のフラグ。
    // Promise はキャンセルできないため、解決後に古い結果で state を上書きしないよう判定に使う。
    // さらに snapshot.sessionId が要求時のセッションと一致するかも確認する。
    // silent: true は一時的なエラーで通知を出さず、恒久的な失敗も通知を 1 回に抑える指定
    // （client/daemon/session/actions.ts の getTasks）。エラーは catch で握りつぶし、次の契機で再取得する。
    let disposed = false;
    actions
      .getTasks({ silent: true, includeSubSessions: true })
      .then((snapshot) => {
        if (disposed || !owner.isCurrent() || snapshot.sessionId !== sessionId)
          return;
        setTasks(snapshot.subSessions ?? []);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [actions, enabled, owner, refreshKey, sessionId, tick, version]);

  // 【補足】実行中のタスクがある間だけ 10 秒ごとに tick を進めて再取得させる（イベント取りこぼしの保険）。
  const running = tasks.some((task) => task.status === 'running');
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(
      () => setTick((value) => value + 1),
      RUNNING_POLL_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [running]);

  return tasks;
}
