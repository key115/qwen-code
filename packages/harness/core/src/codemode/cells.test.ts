/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CodeModeCell } from './cells.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';
import type { ScriptCallSummary } from './types.js';
import type { CodeModeChildDisplay } from '../tools/tools.js';

// 【補足】このファイルの役割: cells.ts の CodeModeCell.callReceipt() のテスト。
// CodeMode ではスクリプト実行中に CodeModeWait ツールで繰り返しポーリングし、そのたびに
// 「前回以降に変化した子ツール呼び出し」だけを返す。callReceipt() は差分を計算し、commit() を呼んだ時点で
// 「表示済み」として記録する 2 段階方式（呼び出し元は result.ts）。
// このテストは 1 本のシナリオで、差分が「出る／出ない」の切り替わりを順に確認する。

describe('CodeMode poll receipts', () => {
  // 【補足】シナリオの流れ:
  //   1. 初回: 未表示の呼び出しが 1 件返る → commit() 後に同じ入力で呼ぶと空（重複表示しない）
  //   2. 引数を編集（file_path: before → after）: 変化として再び返る
  //   3. 完了状態に更新し hostResult（ツールのネイティブ結果）が付く: displayStatus / hostResult 付きで返る
  //   4. 初回の受領情報 first の args は 'before' のまま（後の変更に引きずられないスナップショット）
  //   5. hostResult だけを差し替えた新しい子オブジェクト: 同一性（参照）の違いで変化を検知して返る
  // CodeModeCell の第 1 引数はセルが使う中断シグナル・後始末関数・アドミッションガードの集合で、
  // このテストでは使わないので空の値を渡している。第 2 引数の () => {} も何もしないダミーのコールバック。
  it('shares child deltas with persistence, including edited args and terminal updates', () => {
    const cell = new CodeModeCell(
      {
        signal: new AbortController().signal,
        cleanups: new Set(),
        admissionGuards: new Set(),
      },
      () => {},
    );
    const call: ScriptCallSummary = {
      callId: 'read',
      name: 'Read',
      args: { file_path: 'before' },
      status: 'pending',
      readOnly: true,
      settlement: 'not_started',
    };
    const child: CodeModeChildDisplay = {
      callId: 'read',
      name: 'Read',
      args: call.args!,
      status: CoreToolCallStatus.Executing,
    };
    const first = cell.callReceipt([call], [child]);
    expect(first.calls).toHaveLength(1);
    first.commit();
    expect(cell.callReceipt([call], [child])).toMatchObject({
      calls: [],
      children: [],
    });
    const edited = { ...call, args: { file_path: 'after' } };
    const editedChild = { ...child, args: edited.args };
    const second = cell.callReceipt([edited], [editedChild]);
    expect(second.calls[0].args).toEqual({ file_path: 'after' });
    expect(second.children).toEqual([editedChild]);
    second.commit();
    const done: ScriptCallSummary = {
      ...edited,
      status: 'completed',
      settlement: 'completed',
    };
    const doneChild = {
      ...editedChild,
      status: CoreToolCallStatus.Success,
      resultDisplay: 'read',
      hostResult: { content: 'native result', is_error: false, tool_use_result: { value: 1 } },
    };
    const final = cell.callReceipt([done], [doneChild]);
    expect(final.calls).toMatchObject([
      { status: 'completed', displayStatus: CoreToolCallStatus.Success, hostResult: doneChild.hostResult },
    ]);
    final.commit();
    expect(cell.callReceipt([done], [doneChild])).toMatchObject({
      calls: [],
      children: [],
    });
    expect(first.calls[0].args).toEqual({ file_path: 'before' });
    const replaced = { ...doneChild, hostResult: { ...doneChild.hostResult, content: 'updated result' } };
    const update = cell.callReceipt([done], [replaced]);
    expect(update.calls).toHaveLength(1);
    expect(update.calls[0].hostResult?.content).toBe('updated result');
    update.commit();
    expect(cell.callReceipt([done], [replaced]).calls).toEqual([]);
  });
});
