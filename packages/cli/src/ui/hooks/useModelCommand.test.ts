/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useModelCommand } from './useModelCommand.js';

// 【補足】このファイルの役割: useModelCommand フック（/model コマンドで開くモデル選択ダイアログの
// 開閉状態と「どの種類のモデルを選ぶモードか」を管理する React フック）の単体テスト。
// フック本体は ./useModelCommand.ts、利用側は packages/cli/src/ui/AppContainer.tsx。
// 検証の柱は次の 3 点:
//   1. 初期状態ではダイアログが閉じている。
//   2. openModelDialog() に渡すモード（voice / vision / image / fast）は排他的で、
//      複数指定されたときは優先順位の高い 1 つだけが有効になる（このテストで扱う範囲では
//      image > vision > voice > fast。本体には advisor / compaction モードもある）。
//   3. closeModelDialog() でダイアログが閉じ、モードのフラグもすべてリセットされる
//      （リセットしないと、次に通常の /model を開いたとき前回のモードが残ってしまう）。
// 【補足】renderHook は React コンポーネントの外でフックを動かすテスト用ヘルパー。
// result.current で最新の戻り値を参照できる。状態を変える呼び出しは act() で包み、
// React の再レンダーが終わってから検証する（包まないと状態が反映される前に expect が走る）。

describe('useModelCommand', () => {
  it('should initialize with the model dialog closed', () => {
    const { result } = renderHook(() => useModelCommand());
    expect(result.current.isModelDialogOpen).toBe(false);
  });

  it('should open the model dialog when openModelDialog is called', () => {
    const { result } = renderHook(() => useModelCommand());

    act(() => {
      result.current.openModelDialog();
    });

    expect(result.current.isModelDialogOpen).toBe(true);
  });

  it('should open the model dialog in voice model mode', () => {
    const { result } = renderHook(() => useModelCommand());

    act(() => {
      result.current.openModelDialog({ voiceModelMode: true });
    });

    expect(result.current.isModelDialogOpen).toBe(true);
    expect(result.current.isVoiceModelMode).toBe(true);
    expect(result.current.isFastModelMode).toBe(false);
  });

  it('should open the model dialog in vision model mode and suppress fast mode', () => {
    const { result } = renderHook(() => useModelCommand());

    act(() => {
      // fast is requested too, but vision must win — modes are exclusive.
      // fast も同時に要求されているが、モードは排他的なので vision が優先されなければならない。
      result.current.openModelDialog({
        visionModelMode: true,
        fastModelMode: true,
      });
    });

    expect(result.current.isModelDialogOpen).toBe(true);
    expect(result.current.isVisionModelMode).toBe(true);
    expect(result.current.isFastModelMode).toBe(false);
    expect(result.current.isVoiceModelMode).toBe(false);
  });

  // 【補足】4 つのモードをすべて true にして渡し、最優先の image モードだけが残ることを確認する。
  it('should open the model dialog in image model mode exclusively', () => {
    const { result } = renderHook(() => useModelCommand());

    act(() => {
      result.current.openModelDialog({
        imageModelMode: true,
        voiceModelMode: true,
        visionModelMode: true,
        fastModelMode: true,
      });
    });

    expect(result.current.isImageModelMode).toBe(true);
    expect(result.current.isVisionModelMode).toBe(false);
    expect(result.current.isVoiceModelMode).toBe(false);
    expect(result.current.isFastModelMode).toBe(false);
  });

  it('should close the model dialog when closeModelDialog is called', () => {
    const { result } = renderHook(() => useModelCommand());

    // Open it first
    // まず開く
    act(() => {
      result.current.openModelDialog({ voiceModelMode: true });
    });
    expect(result.current.isModelDialogOpen).toBe(true);
    expect(result.current.isVoiceModelMode).toBe(true);

    // Then close it
    // 次に閉じる（閉じたときにモードのフラグも false に戻ることを確認する）
    act(() => {
      result.current.closeModelDialog();
    });
    expect(result.current.isModelDialogOpen).toBe(false);
    expect(result.current.isVoiceModelMode).toBe(false);
  });

  it('should reset isVisionModelMode on close', () => {
    const { result } = renderHook(() => useModelCommand());

    act(() => {
      result.current.openModelDialog({ visionModelMode: true });
    });
    expect(result.current.isVisionModelMode).toBe(true);

    act(() => {
      result.current.closeModelDialog();
    });
    expect(result.current.isModelDialogOpen).toBe(false);
    expect(result.current.isVisionModelMode).toBe(false);
  });

  it('should reset isImageModelMode on close', () => {
    const { result } = renderHook(() => useModelCommand());

    act(() => {
      result.current.openModelDialog({ imageModelMode: true });
    });
    expect(result.current.isImageModelMode).toBe(true);

    act(() => {
      result.current.closeModelDialog();
    });
    expect(result.current.isImageModelMode).toBe(false);
  });
});
