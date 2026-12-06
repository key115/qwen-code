/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  finalizeProgramStatus,
  releaseProgramStatus,
  reportProgramStatus,
  resendProgramStatus,
  resetProgramStatusForTest,
  restoreProgramStatus,
} from './program-status.js';
import {
  oscProgramStatus,
  oscProgramStatusClear,
  type ProgramStatus,
} from './osc.js';

// 【補足】このファイルの役割: program-status.ts（OSC 7501 によるプログラム状態通知）の単体テスト。
// OSC 7501 は端末エミュレーターに「作業中 / 入力待ち / 完了 / エラー」などの状態を伝える
// 独自のエスケープシーケンスで、タブのアイコン表示などに使われる。
// 状態を決めるのは packages/cli/src/ui/hooks/use-program-status.ts、外部エディター起動時に
// 一時的に取り下げるのは useLaunchEditor.ts / text-buffer.ts。
// テストでは書き込み関数 write を vi.fn() のモックで差し替え、実際の stdout に出さずに
// 「何がどの順で書かれたか」を検証する。

describe('program status reporter', () => {
  const write = vi.fn();
  let savedIsTTY: boolean | undefined;

  // 【補足】program-status.ts は TTY（端末）以外には書き込まない仕様なので、各テストの前に
  // isTTY を true に偽装し、終了後に元へ戻す。モジュール内の状態（written / released など）は
  // テスト間で持ち越さないよう resetProgramStatusForTest() で初期化する。
  beforeEach(() => {
    savedIsTTY = process.stdout.isTTY;
    process.stdout.isTTY = true;
    write.mockReset();
    resetProgramStatusForTest();
  });
  afterEach(() => {
    process.stdout.isTTY = savedIsTTY as boolean;
  });

  // 【補足】同じ状態を連続で通知しても端末へは 1 回しか書かない（重複の抑止）ことを確認する。
  it('writes a report once and skips unchanged ones', () => {
    reportProgramStatus({ state: 'working' }, write);
    reportProgramStatus({ state: 'working' }, write);
    reportProgramStatus({ state: 'done' }, write);
    expect(write.mock.calls).toEqual([
      [oscProgramStatus({ state: 'working' })],
      [oscProgramStatus({ state: 'done' })],
    ]);
  });

  // 【補足】パイプやリダイレクト先にエスケープシーケンスが混ざると出力が壊れるため、
  // 非 TTY ではどの関数も何も書かないことを確認する。
  it('writes nothing when stdout is not a TTY', () => {
    process.stdout.isTTY = false;
    reportProgramStatus({ state: 'working' }, write);
    releaseProgramStatus(write);
    restoreProgramStatus(write);
    finalizeProgramStatus(write);
    expect(write).not.toHaveBeenCalled();
  });

  // 【補足】書き込みが例外（EAGAIN など）で失敗したら「書き込み済み」とみなさず、
  // 次の同じ通知で再度書き込むことを確認する。
  it('retries after a failed write', () => {
    write.mockImplementationOnce(() => {
      throw new Error('EAGAIN');
    });
    reportProgramStatus({ state: 'working' }, write);
    reportProgramStatus({ state: 'working' }, write);
    expect(write).toHaveBeenCalledTimes(2);
  });

  // 【補足】release 中（外部エディターが端末を使用中）は状態をクリアし、その間の通知は覚えておくだけ。
  // restore で最新の状態（ここでは blocked）を書き込むことを確認する。
  it('clears on release and writes the latest record on restore', () => {
    reportProgramStatus({ state: 'working' }, write);
    releaseProgramStatus(write);
    reportProgramStatus({ state: 'blocked', kind: 'question' }, write);
    restoreProgramStatus(write);
    expect(write.mock.calls).toEqual([
      [oscProgramStatus({ state: 'working' })],
      [oscProgramStatusClear()],
      [oscProgramStatus({ state: 'blocked', kind: 'question' })],
    ]);
  });

  // 【補足】state が同じでも msg（表示メッセージ）が変われば別レコードとして書き直すこと。
  it('writes again when only the message changes', () => {
    const shell: ProgramStatus = {
      state: 'blocked',
      kind: 'permission',
      msg: 'Shell',
    };
    reportProgramStatus(shell, write);
    reportProgramStatus({ ...shell, msg: 'Edit' }, write);
    expect(write).toHaveBeenCalledTimes(2);
  });

  // 【補足】release 中に新しい通知が無くても、restore で元の状態を書き戻すこと。
  it('restores an unchanged record after release', () => {
    reportProgramStatus({ state: 'working' }, write);
    releaseProgramStatus(write);
    restoreProgramStatus(write);
    expect(write.mock.calls).toEqual([
      [oscProgramStatus({ state: 'working' })],
      [oscProgramStatusClear()],
      [oscProgramStatus({ state: 'working' })],
    ]);
  });

  // 【補足】resend は重複抑止を無視して同じレコードを強制的に再送する（端末側の表示が
  // 失われた場合の復旧用と【推測】）。
  it('resend rewrites an unchanged record', () => {
    reportProgramStatus({ state: 'working' }, write);
    resendProgramStatus(write);
    expect(write).toHaveBeenCalledTimes(2);
  });

  // 【補足】終了時（finalize）、途中状態（idle / working / blocked）は端末に残すと誤解を招くので
  // クリアする。it.each は配列の各要素でテストを繰り返す仕組みで、`%s` に値が入る。
  it.each(['idle', 'working', 'blocked'] as const)(
    'clears a %s record on exit',
    (state) => {
      reportProgramStatus({ state }, write);
      finalizeProgramStatus(write);
      expect(write).toHaveBeenLastCalledWith(oscProgramStatusClear());
    },
  );

  // 【補足】一方、完了（done）とエラー（error）は結果としてプロセス終了後も表示を残す。
  it.each(['done', 'error'] as const)('keeps a %s record on exit', (state) => {
    reportProgramStatus({ state }, write);
    finalizeProgramStatus(write);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
