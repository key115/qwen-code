/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writes OSC 7501 program status reports for this session.
 *
 * Keeps the last sequence sent per record and writes only what changed, so a
 * render that does not move the state writes nothing. Records that disappear
 * are cleared by id; unmount clears everything. After SIGCONT the cache is
 * dropped and every record is sent again, since the terminal may have
 * discarded them while the process was stopped.
 */
// このセッションのプログラム状態を OSC 7501 で端末に通知する。
// 各レコードで最後に送ったシーケンスを保持し、差分だけを書き込むので、状態が変わらない描画では何も書き込まない。
// 消えたレコードは ID ごとに消去し、アンマウントではすべて消去する。
// プロセスの停止中に端末がレコードを破棄した可能性があるため、SIGCONT 後はキャッシュを捨てて全件を再送する。
// 【補足】このファイルの役割: セッションの状態（実行中・入力待ち・完了・エラー等）を、端末独自のエスケープシーケンス
// OSC 7501（Operating System Command の一種。画面には表示されず、対応端末がタブやタスクバーに状態を出すのに使う）で
// 端末へ書き出すフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。メインセッションとサブエージェントの状態を渡す。
// - 状態→シーケンスの変換は ../utils/programStatus.js、端末が対応しているかの判定は ../../ink/program-status.js が担う。
// - SIGCONT は Ctrl+Z で停止したプロセスを fg で再開したときに届く Unix シグナル。
// - useObservedTurnEnd() は、リモート／ワーカーセッションを「見ているだけ」の場合のターン終了を推定する補助フック。

import { useEffect, useReducer, useRef, useSyncExternalStore } from 'react';
import { useStdout } from 'ink';
import {
  hasReportedProgramStatus,
  isProgramStatusEnabled,
  markProgramStatusReported,
  subscribeProgramStatus,
} from '../../ink/program-status.js';
import {
  CLEAR_PROGRAM_STATUS,
  clearProgramStatusRecord,
  type ProgramStatus,
} from '../../ink/termio/programStatus.js';
import {
  encodeProgramStatusRecords,
  ROOT_RECORD_KEY,
} from '../utils/programStatus.js';
import { StreamingState } from '../types.js';
import type { TurnEnd } from './localSession.shared.js';

/**
 * Computes the bytes to write to move the terminal from `sent` to `wanted`,
 * updating `sent` in place. Returns '' when nothing changed.
 */
// 端末を sent の状態から wanted の状態に移すために書き込むバイト列を求め、sent を直接更新する。
// 変更がなければ空文字列を返す。
export function diffProgramStatusRecords(
  sent: Map<string, string>,
  wanted: ReadonlyMap<string, string>,
): string {
  // 【補足】手順: 1) 欲しい状態にあって送信済みと異なるレコードだけを書く、2) 送信済みにあるが
  // 欲しい状態から消えたレコードは消去シーケンスを書く（ルートレコードは消去しない）。
  // `[...sent.keys()]` でキー一覧を配列にコピーしてから回すのは、ループ中に sent.delete() するため。
  let out = '';
  for (const [key, seq] of wanted) {
    if (sent.get(key) === seq) continue;
    sent.set(key, seq);
    out += seq;
  }
  for (const key of [...sent.keys()]) {
    if (wanted.has(key)) continue;
    sent.delete(key);
    if (key !== ROOT_RECORD_KEY) out += clearProgramStatusRecord(key);
  }
  return out;
}

// 【補足】Map を「key<TAB>シーケンス」の改行区切り文字列に変換する（deserialize はその逆）。
// Map はレンダーごとに新しいオブジェクトになり useEffect の依存比較（参照比較）で毎回「変化あり」扱いになるため、
// 値として比較できる文字列にして依存配列に入れる。
function serialize(records: ReadonlyMap<string, string>): string {
  return [...records].map(([key, seq]) => `${key}\t${seq}`).join('\n');
}

function deserialize(serialized: string): Map<string, string> {
  return new Map(
    serialized.split('\n').map((line) => {
      const tab = line.indexOf('\t');
      return [line.slice(0, tab), line.slice(tab + 1)] as [string, string];
    }),
  );
}

// 【補足】useSyncExternalStore は React 外部の値（ここでは「端末が OSC 7501 対応か」というグローバル状態）を
// 購読して state のように扱うフック。第 3 引数はサーバー側レンダー用の値で、CLI では使われない。
// sentRef: 端末へ最後に送ったレコード群（差分計算用）。epoch: SIGCONT 時に増やして書き込み effect を強制再実行する。
export function useProgramStatus(
  main: ProgramStatus,
  subagents: ReadonlyArray<ProgramStatus & { id: string }>,
): void {
  const { stdout } = useStdout();
  const enabled = useSyncExternalStore(
    subscribeProgramStatus,
    () => isProgramStatusEnabled(),
    () => false,
  );
  const sentRef = useRef(new Map<string, string>());
  const [epoch, bumpEpoch] = useReducer((n: number) => n + 1, 0);

  // A string dependency keeps the effect quiet across renders that rebuild
  // equal status objects.
  // 文字列を依存値とし、描画時に同じ内容のステータスオブジェクトを作り直してもエフェクトが実行されないようにする。
  const wanted = serialize(encodeProgramStatusRecords(main, subagents));

  useEffect(() => {
    const onContinue = () => {
      sentRef.current.clear();
      bumpEpoch();
    };
    process.on('SIGCONT', onContinue);
    return () => {
      process.off('SIGCONT', onContinue);
    };
  }, []);

  useEffect(() => {
    // 【補足】有効なら差分だけを stdout に書き、「何か報告した」ことを記録する（終了時に消去が必要かの判定に使う）。
    if (!enabled) return;
    const out = diffProgramStatusRecords(sentRef.current, deserialize(wanted));
    if (out === '') return;
    stdout.write(out);
    markProgramStatusReported(true);
  }, [enabled, wanted, epoch, stdout]);

  useEffect(
    () => () => {
      const hadRecords = sentRef.current.size > 0;
      sentRef.current.clear();
      // Ink's exit cleanup clears synchronously before React unmounts; only
      // clear here when that has not happened (e.g. the hook unmounts alone).
      // Ink の終了処理は React のアンマウント前に同期的に消去する。
      // ここでは、フックだけがアンマウントされる場合など、その消去が行われていないときだけ消去する。
      if (!hadRecords || !hasReportedProgramStatus()) return;
      stdout.write(CLEAR_PROGRAM_STATUS);
      markProgramStatusReported(false);
    },
    [stdout],
  );
}

/**
 * Turn outcome for a session this TUI only observes (a bound remote or worker
 * session). Its error outcome is not visible here, so a turn that settles back
 * to idle counts as completed.
 */
// この TUI が監視だけを行うセッション（接続中のリモートセッションまたはワーカーセッション）のターン結果。
// ここからエラー終了かどうかは分からないため、アイドルに戻ったターンは完了と数える。
export function useObservedTurnEnd(
  streamingState: StreamingState,
  observing: boolean,
): TurnEnd {
  // 【補足】前回の streamingState を ref に覚えておき、「Idle 以外 → Idle」への遷移を検出したらターン完了とみなす。
  // useReducer を (旧, 次) => 次 という単純な置き換えで使っており、実質 useState と同じ。
  const previousRef = useRef(streamingState);
  const [turnEnd, settle] = useReducer(
    (_state: TurnEnd, next: TurnEnd) => next,
    null,
  );
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = streamingState;
    if (
      observing &&
      previous !== StreamingState.Idle &&
      streamingState === StreamingState.Idle
    ) {
      settle('completed');
    }
  }, [observing, streamingState]);
  return turnEnd;
}
