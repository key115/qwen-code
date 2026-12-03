/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { MessageType } from '../types.js';
import { useApprovalModeCommand } from './useApprovalModeCommand.js';

// 【補足】このファイルの役割: useApprovalModeCommand（useApprovalModeCommand.ts）の単体テスト。
// このフックは AppContainer.tsx から使われ、/approval-mode ダイアログで選ばれた承認モード
// （ツール実行のたびに確認を求めるかを決める権限設定。DEFAULT / PLAN / AUTO_EDIT / YOLO）を
// 設定ファイルへ保存（settings.setValue）し、実行中セッションへ適用（config.setApprovalMode）する。
// 検証ポイント:
// 1. 保存 → 適用の順序で呼ばれること
// 2. より優先度の高いスコープの値が有効な場合は、その「実効値」を適用すること
// 3. 信頼されていないフォルダでは特権モード（YOLO など）を保存も適用もせず、エラーを表示すること
// 4. キャンセル時は何も変更しないこと

// 【補足】実装が投げるエラー文言と一致させている（文言が変わるとテストが落ちる）。
const TRUST_GATE_MESSAGE =
  'Cannot enable privileged approval modes in an untrusted folder.';

describe('useApprovalModeCommand', () => {
  let setApprovalMode: ReturnType<typeof vi.fn>;
  let isTrustedFolder: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let addItem: ReturnType<typeof vi.fn>;
  let config: Config;
  let settings: LoadedSettings;

  // 【補足】Config と LoadedSettings は巨大なクラスなので、フックが使うメソッドだけを持つ
  // オブジェクトを作り `as unknown as` で型を合わせる。既定は「信頼済みフォルダ」「設定値なし」。
  beforeEach(() => {
    setApprovalMode = vi.fn();
    isTrustedFolder = vi.fn(() => true);
    setValue = vi.fn();
    addItem = vi.fn();
    config = { setApprovalMode, isTrustedFolder } as unknown as Config;
    settings = {
      setValue,
      merged: { tools: {} },
    } as unknown as LoadedSettings;
  });

  // 【補足】ダイアログでモードを選んだ操作を再現するヘルパー。スコープは常に User（ユーザー全体の設定）。
  // mode に undefined を渡すとキャンセル（Esc）扱い。
  const selectMode = (
    result: {
      current: {
        handleApprovalModeSelect: (
          m: ApprovalMode | undefined,
          s: SettingScope,
        ) => void;
      };
    },
    mode: ApprovalMode | undefined,
  ) =>
    act(() => result.current.handleApprovalModeSelect(mode, SettingScope.User));

  // 【補足】invocationCallOrder はモック呼び出しの全体通し番号。setValue の番号が小さい＝先に呼ばれた、
  // つまり「保存してから適用」の順序を確認している。実装は保存後に merged（全スコープ合成済みの設定）を
  // 読んで実効値を決めるため、この順序が逆だと古い値を適用してしまう。
  it('persists the choice before applying its effective mode', () => {
    const { result } = renderHook(() =>
      useApprovalModeCommand(settings, config, addItem),
    );
    act(() => result.current.openApprovalModeDialog());

    selectMode(result, ApprovalMode.YOLO);

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.YOLO,
    );
    expect(setApprovalMode).toHaveBeenCalledOnce();
    expect(setApprovalMode).toHaveBeenCalledWith(ApprovalMode.YOLO);
    expect(setValue.mock.invocationCallOrder[0]).toBeLessThan(
      setApprovalMode.mock.invocationCallOrder[0],
    );
    expect(result.current.isApprovalModeDialogOpen).toBe(false);
  });

  // 【補足】ワークスペース設定などの上位スコープで PLAN が設定されていると、User スコープに YOLO を
  // 書いても実際に有効なのは PLAN。その場合セッションには PLAN だけを適用する（YOLO を一瞬でも適用しない）。
  // テストでは merged.tools.approvalMode に PLAN を直接入れて「上位スコープが勝っている」状態を模擬する。
  it('applies only the effective mode when a higher scope shadows the choice', () => {
    settings.merged.tools = { approvalMode: ApprovalMode.PLAN };
    const { result } = renderHook(() =>
      useApprovalModeCommand(settings, config, addItem),
    );

    selectMode(result, ApprovalMode.YOLO);

    expect(setApprovalMode.mock.calls).toEqual([[ApprovalMode.PLAN]]);
  });

  // 【補足】未信頼フォルダ（isTrustedFolder=false）で YOLO を選んだ場合の検証。
  // 例外は内部で捕捉され（not.toThrow）、設定にも実行時にも反映されず、エラーメッセージが
  // 履歴（addItem）に表示され、ダイアログは閉じられる。
  it('does not persist a mode the trust gate refuses, and reports it', () => {
    isTrustedFolder.mockReturnValue(false);
    const { result } = renderHook(() =>
      useApprovalModeCommand(settings, config, addItem),
    );
    act(() => result.current.openApprovalModeDialog());

    expect(() => selectMode(result, ApprovalMode.YOLO)).not.toThrow();

    expect(setApprovalMode).not.toHaveBeenCalled();
    // A refused escalation must not survive on disk: at User scope it would
    // arm the privileged mode in every workspace the user has trusted.
    //
    // 日本語
    // 拒否された権限昇格はディスクに残してはならない: User スコープに保存されると、
    // ユーザーが信頼済みにしたすべてのワークスペースで特権モードが有効になってしまう。
    expect(setValue).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      { type: MessageType.ERROR, text: TRUST_GATE_MESSAGE },
      expect.any(Number),
    );
    expect(result.current.isApprovalModeDialogOpen).toBe(false);
  });

  // 【補足】キャンセル（mode=undefined）では設定・実行時状態・履歴のいずれも変えず、ダイアログだけ閉じる。
  it('leaves runtime and settings untouched when the dialog is cancelled', () => {
    const { result } = renderHook(() =>
      useApprovalModeCommand(settings, config, addItem),
    );
    act(() => result.current.openApprovalModeDialog());

    selectMode(result, undefined);

    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(addItem).not.toHaveBeenCalled();
    expect(result.current.isApprovalModeDialogOpen).toBe(false);
  });
});
