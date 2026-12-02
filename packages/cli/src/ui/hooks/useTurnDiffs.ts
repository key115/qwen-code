/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /diff ダイアログ（ui/components/DiffDialog.tsx）で使う、
// ユーザーの各ターン（プロンプト 1 回分）でどのファイルがどう変わったかの差分一覧を読み込むフック。
// 差分データ本体は core の FileHistoryService.getTurnDiff(promptId)（チェックポイント用のファイル
// スナップショット）から取得し、表示用の番号とプロンプトのプレビュー文字列を付けて返す。
import { useEffect, useState } from 'react';
import {
  createDebugLogger,
  type FileHistoryService,
  type TurnDiff,
} from '@qwen-code/qwen-code-core';
import type { HistoryItem, HistoryItemUser } from '../types.js';

// 【補足】交差型（intersection type）`A & B`: 両方の型のプロパティを併せ持つ型。ここでは「ユーザー発言の履歴項目」。
type UserTurn = HistoryItem & HistoryItemUser;
import { isRealUserTurn } from '../utils/historyMapping.js';
import { escapeAnsiCtrlCodes } from '../utils/textUtils.js';

const debugLogger = createDebugLogger('DiffDialog');

/** Cap concurrent `getTurnDiff` calls. Each call can fan out to up to
 *  `MAX_TURN_DIFF_FILES * 2 = 1000` open()s; without an outer cap a
 *  50-turn session would multiply that and trivially blow past macOS's
 *  default `ulimit -n` of 256. 4 is conservative — turns batch quickly
 *  enough that loading never feels slower in practice while bounding the
 *  worst case to ~4000 concurrent fds (well under typical 4096 ceilings).
 *
 *  日本語
 *  `getTurnDiff` の同時実行数の上限。1 回の呼び出しで最大
 *  `MAX_TURN_DIFF_FILES * 2 = 1000` 回の open() に広がり得るため、外側で上限をかけないと
 *  50 ターンのセッションではそれが掛け算になり、macOS の既定の `ulimit -n`（256）を簡単に超えてしまう。
 *  4 は控えめな値で、ターンは十分速くまとめて処理されるため実用上読み込みが遅く感じることはなく、
 *  最悪ケースでも同時ファイルディスクリプタ（fd）を約 4000 に抑えられる（一般的な上限 4096 を十分下回る）。
 */
const TURN_CONCURRENCY = 4;

export interface TurnDiffEntry {
  /** 1-based index displayed to the user (T1 = oldest). （ユーザーに表示する 1 始まりの番号。T1 が最も古い） */
  turnIndex: number;
  /** Trimmed preview of the original prompt, for the source tab label. （元のプロンプトを切り詰めたプレビュー。ソース選択タブのラベル用） */
  promptPreview: string;
  /** Full diff payload from FileHistoryService. （FileHistoryService から得た差分データ全体） */
  diff: TurnDiff;
}

/**
 * Loads per-turn diffs for every user turn that has a tracked `promptId`.
 *
 * Output is ordered **most recent first** to match how users mentally scan
 * "what just happened" — the source picker in the dialog mirrors that.
 *
 * Turns that:
 *   - have no `promptId` (slash commands, BTW prompts, pre-checkpointing
 *     legacy turns), or
 *   - have a `promptId` but no matching snapshot (e.g. compressed-out turns
 *     where the snapshot survives but the user message was rebuilt without
 *     a `promptId`), or
 *   - produced no file changes at all
 * are filtered out: showing an empty "T7" entry is just noise.
 *
 * 日本語
 * 追跡用の `promptId` を持つすべてのユーザーターンについて、ターンごとの差分を読み込む。
 *
 * 出力は **新しい順** に並べる。ユーザーが「今何が起きたか」を確認する際の考え方に合わせるためで、
 * ダイアログのソース選択もその順序に従う。
 *
 * 次のターンは除外する（空の「T7」を表示してもノイズにしかならないため）:
 *   - `promptId` を持たない（スラッシュコマンド、BTW プロンプト、チェックポイント導入前の古いターン）
 *   - `promptId` はあるが対応するスナップショットが無い（例: 圧縮で消えたターンで、スナップショットは
 *     残っているがユーザーメッセージが `promptId` 無しで再構築された場合）
 *   - ファイル変更を一切生じなかった
 *
 * 【補足】enabled は呼び出し元 DiffDialog.tsx が渡すファイルチェックポイント（fileCheckpointingEnabled）の
 * 有効フラグ。false、または fileHistoryService が無い場合は読み込みを行わず空一覧を返す。
 */
export function useTurnDiffs(
  history: HistoryItem[],
  fileHistoryService: FileHistoryService | undefined,
  enabled: boolean,
): { turns: TurnDiffEntry[]; loading: boolean } {
  const [turns, setTurns] = useState<TurnDiffEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(enabled);

  useEffect(() => {
    if (!enabled || !fileHistoryService) {
      setTurns([]);
      setLoading(false);
      return;
    }

    // 【補足】cancelled フラグ: effect のクリーンアップ（依存変更・アンマウント時）で true になり、
    // 古い非同期処理の結果で state を上書きしないようにする（競合状態の防止）。
    let cancelled = false;
    setLoading(true);

    // isRealUserTurn is a type predicate, so the filter narrows to
    // UserTurn[] without the previous `as HistoryItem[]` cast.
    // isRealUserTurn は型述語（type predicate、`item is UserTurn` 形式の戻り値型を持つ型ガード）なので、
    // 以前のような `as HistoryItem[]` キャスト無しで filter の結果が UserTurn[] に絞り込まれる。
    const userTurns = history.filter(isRealUserTurn);

    const loadOne = async (
      item: UserTurn,
      idx: number,
    ): Promise<TurnDiffEntry | null> => {
      // Early-exit so a quick close → reopen doesn't keep paying for
      // disk reads from the previous effect. The outer cancellation
      // guard alone would still suppress setState, but the I/O would
      // have already completed.
      // ダイアログをすぐ閉じて開き直した場合に、前回の effect 分のディスク読み込みを続けないよう早期終了する。
      // 外側のキャンセル判定だけでも setState は抑止できるが、I/O 自体は完了してしまう。
      if (cancelled) return null;
      const { promptId } = item;
      if (!promptId) return null;
      try {
        const diff = await fileHistoryService.getTurnDiff(promptId);
        if (cancelled) return null;
        if (!diff || diff.files.length === 0) return null;
        return {
          turnIndex: idx + 1,
          promptPreview: previewOfUserItem(item),
          diff,
        } satisfies TurnDiffEntry;
        // 【補足】`satisfies` は値が型に適合するかだけを検査し、推論された型自体は変えない（TS 4.9 以降）。
      } catch {
        // 【補足】1 ターンの読み込み失敗は全体を止めず、そのターンを除外するだけにする。
        return null;
      }
    };

    // Process turns in fixed-size batches instead of an unbounded
    // Promise.all over every turn. See TURN_CONCURRENCY for the rationale.
    // 全ターンに対して無制限に Promise.all するのではなく、固定サイズのバッチ単位で処理する。
    // 理由は TURN_CONCURRENCY のコメントを参照。
    const loadAll = async (): Promise<TurnDiffEntry[]> => {
      const out: TurnDiffEntry[] = [];
      for (let i = 0; i < userTurns.length; i += TURN_CONCURRENCY) {
        if (cancelled) return out;
        const slice = userTurns.slice(i, i + TURN_CONCURRENCY);
        const batch = await Promise.all(
          slice.map((item, j) => loadOne(item, i + j)),
        );
        for (const entry of batch) {
          if (entry) out.push(entry);
        }
      }
      return out;
    };

    loadAll()
      .then((entries) => {
        if (cancelled) return;
        // Most recent first — matches the mental model: hitting `/diff`
        // is almost always "what just changed".
        // 新しい順にする。`/diff` を叩くのはほぼ常に「今何が変わったか」を見たいときなので、その考え方に合わせる。
        entries.reverse();
        setTurns(entries);
        setLoading(false);
      })
      .catch((err) => {
        // Defense-in-depth: each inner promise already swallows its own
        // errors, but a setState during unmount or a future refactor could
        // still surface here. Log and unstick `loading` rather than letting
        // the rejection propagate to the Node default-handler (which on
        // Node 22+ terminates the process for unhandled rejections).
        // 多層防御（defense-in-depth）: 内側の各 Promise はすでに自分のエラーを握りつぶしているが、
        // アンマウント中の setState や将来のリファクタリングでここに例外が届く可能性はある。
        // その拒否（rejection）を Node の既定ハンドラーまで伝播させず（Node 22 以降は未処理の rejection で
        // プロセスが終了する）、ログを出して `loading` が立ったままにならないようにする。
        debugLogger.debug(`useTurnDiffs pipeline failed: ${err}`);
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [history, fileHistoryService, enabled]);

  return { turns, loading };
}

// 【補足】タブラベル用プレビューの最大文字数。超えたら末尾を「…」にする。
const PREVIEW_MAX = 60;

function previewOfUserItem(item: UserTurn): string {
  if (!item.text) return '';
  // Neutralize ANSI / OSC escapes so a prompt containing pasted terminal
  // output (or a hostile OSC 8 hyperlink) cannot reach the terminal raw
  // via the source-tab label. `HistoryItemDisplay` already applies the
  // same defense to the chat surface.
  // ANSI / OSC エスケープを無害化し、貼り付けた端末出力（や悪意ある OSC 8 ハイパーリンク）を含む
  // プロンプトが、ソースタブのラベル経由で生のまま端末に届かないようにする。
  // チャット画面側では `HistoryItemDisplay` が同じ防御をすでに適用している。
  const safe = escapeAnsiCtrlCodes(item.text);
  const oneLine = safe.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= PREVIEW_MAX) return oneLine;
  return `${oneLine.slice(0, PREVIEW_MAX - 1)}…`;
}
