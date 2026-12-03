/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { useEffortCommand } from './use-effort-command.js';

// 【補足】このファイルの役割: `/effort` コマンド用 React フック useEffortCommand
// （./use-effort-command.ts、呼び出し元は packages/cli/src/ui/AppContainer.tsx）の単体テスト。
// ダイアログの開閉、選んだ推論エフォート（reasoning effort）段階の Config への適用と設定ファイルへの保存、
// キャンセル時に何も変えないこと、保存失敗時のエラー表示、チャット内への結果メッセージ
// （成功・思考無効・静的な thinking 設定で上書きされる場合）を検証する。
// 【補足】renderHook は React コンポーネントを書かずにフック単体を動かすための testing-library の関数で、
// result.current に最新の戻り値が入る。state を変える呼び出しは act() で包み、再レンダリングを確定させる。
// 1 行目付近の `@vitest-environment jsdom` は、React を動かすためにブラウザ風 DOM 環境で実行する指定。

describe('useEffortCommand', () => {
  let setReasoningEffort: ReturnType<typeof vi.fn>;
  let getReasoningEffort: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let config: Config;
  let settings: LoadedSettings;

  // 【補足】毎テスト前に Config と LoadedSettings の最小限のモックを作り直す。
  // 本物の Config は巨大なので、フックが実際に呼ぶメソッドだけを持つオブジェクトを
  // `as unknown as Config` で型だけ合わせている（Java のモックと違い、構造的型付けのため
  // 必要なメンバーだけあれば実行時は動く）。setReasoningEffort / setValue は呼び出し検証用の vi.fn()。
  // getModelPreferenceKey が undefined を返すので、モデル別ではなく共通の model.reasoningEffort に保存される経路になる。
  beforeEach(() => {
    setReasoningEffort = vi.fn();
    getReasoningEffort = vi.fn();
    setValue = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      getReasoningEffort,
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
    } as unknown as LoadedSettings;
  });

  // 【補足】初期状態は閉じており、openEffortDialog() で開くことを確認する。
  it('opens and closes the dialog', () => {
    const { result } = renderHook(() => useEffortCommand(settings, config));
    expect(result.current.isEffortDialogOpen).toBe(false);

    act(() => result.current.openEffortDialog());
    expect(result.current.isEffortDialogOpen).toBe(true);
  });

  // 【補足】段階を選ぶと (1) 実行中セッションの Config に反映、(2) 設定ファイルの model.reasoningEffort に保存、
  // (3) ダイアログを閉じる、の 3 つが起きることを検証する。setValue の第 1 引数（保存先スコープ）は問わない。
  it('applies and persists the selected tier, then closes', () => {
    const { result } = renderHook(() => useEffortCommand(settings, config));
    act(() => result.current.openEffortDialog());

    act(() => result.current.handleEffortSelect('xhigh'));

    expect(setReasoningEffort).toHaveBeenCalledWith('xhigh');
    expect(setValue).toHaveBeenCalledWith(
      expect.anything(),
      'model.reasoningEffort',
      'xhigh',
    );
    expect(result.current.isEffortDialogOpen).toBe(false);
  });

  // 【補足】ダイアログのキャンセルは undefined として渡される。その場合は Config も設定も変えずに閉じるだけ。
  it('cancels without mutating config or settings on undefined', () => {
    const { result } = renderHook(() => useEffortCommand(settings, config));
    act(() => result.current.openEffortDialog());

    act(() => result.current.handleEffortSelect(undefined));

    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result.current.isEffortDialogOpen).toBe(false);
  });

  // 【補足】設定保存（setValue）が例外を投げても、アプリを落とさずエラー項目を履歴に追加し、
  // finally 節でダイアログが閉じることを検証する。
  it('reports save errors and closes the dialog', () => {
    const addItem = vi.fn();
    setValue.mockImplementation(() => {
      throw new Error('Could not write settings');
    });
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );
    act(() => result.current.openEffortDialog());
    act(() => result.current.handleEffortSelect('high'));

    expect(addItem).toHaveBeenCalledWith(
      { type: 'error', text: 'Could not write settings' },
      expect.any(Number),
    );
    expect(result.current.isEffortDialogOpen).toBe(false);
  });

  // 【補足】成功時は info メッセージを 1 件チャットに出し、同じ項目をチャット記録サービス
  // （recordSlashCommand、セッション保存/再開用）にも記録することを検証する。
  it('confirms the requested tier in-chat on success', () => {
    const addItem = vi.fn();
    const recordSlashCommand = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      getReasoningEffort: vi.fn().mockReturnValue('xhigh'),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
      getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('xhigh'));

    expect(addItem).toHaveBeenCalledTimes(1);
    const [item] = addItem.mock.calls[0];
    expect(item.type).toBe('info');
    expect(item.text).toContain('xhigh');
    expect(item.text).toContain('requested');
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/effort',
      outputHistoryItems: [item],
    });
  });

  // 【補足】設定は保存されても実際には効いていないケース。ユーザーが「変わったはず」と誤解しないよう、
  // 思考が無効である旨の警告文がメッセージに含まれることを確認する。
  it('warns in-chat when thinking is disabled (tier did not take effect)', () => {
    const addItem = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      // Thinking disabled: setReasoningEffort is a no-op, so the read-back
      // returns something other than the requested tier.
      // 思考（thinking）が無効な状態: setReasoningEffort は何もしないので、読み戻した値は
      // 要求した段階とは異なるもの（ここでは undefined）になる。
      getReasoningEffort: vi.fn().mockReturnValue(undefined),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('high'));

    expect(addItem).toHaveBeenCalledTimes(1);
    const [item] = addItem.mock.calls[0];
    expect(item.type).toBe('info');
    expect(item.text).toContain('thinking is currently disabled');
  });

  // 【補足】samplingParams.thinking_budget のような静的な thinking 設定が別途指定されていると、
  // 選んだ段階よりそちらが優先される。getReasoningEffortOverride() がその上書き元を返す場合、
  // どの設定が効き続けるかをメッセージで知らせることを検証する。
  it('warns in-chat when a static thinking knob overrides the tier', () => {
    const addItem = vi.fn();
    config = {
      setReasoningEffort,
      getModelPreferenceKey: () => undefined,
      getReasoningEffort: vi.fn().mockReturnValue('max'),
      getReasoningEffortOverride: vi.fn().mockReturnValue({
        source: 'samplingParams',
        field: 'thinking_budget',
      }),
    } as unknown as Config;
    const { result } = renderHook(() =>
      useEffortCommand(settings, config, addItem),
    );

    act(() => result.current.handleEffortSelect('max'));

    const [item] = addItem.mock.calls[0];
    expect(item.text).toContain('samplingParams.thinking_budget');
    expect(item.text).toContain('will remain effective');
  });
});
