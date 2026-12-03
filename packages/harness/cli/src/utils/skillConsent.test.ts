/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { requestConsentInteractive } from './skillConsent.js';
import type { ConfirmationRequest } from '../ui/types.js';

// 【補足】このファイルの役割: requestConsentInteractive()（./skillConsent.ts）の単体テスト。
// この関数は対話 UI でユーザーに「続行しますか？」の確認モーダルを出し、その回答を Promise<boolean> で返す。
// ui/commands/skillsCommand.tsx（/skills link など）から、スキル導入前の同意確認に使われる。
// setConfirmationRequest は React の state 更新関数（モーダルの表示/非表示を切り替える）の代わりのスパイで、
// 渡された値を calls に記録して「表示 → 閉じる」の 2 段階を検証する。
describe('requestConsentInteractive', () => {
  // 【補足】ユーザーが「はい」を選ぶと true で解決し、最後に null を渡してモーダルを閉じることを確認する（退行防止のテスト）。
  it('clears the confirmation request after onConfirm and resolves with the user choice', async () => {
    const calls: Array<ConfirmationRequest | null> = [];
    const setConfirmationRequest = vi.fn(
      (value: ConfirmationRequest | null) => {
        calls.push(value);
      },
    );

    const pending = requestConsentInteractive(
      'proceed?',
      setConfirmationRequest,
    );

    // First call enqueues the modal.
    // 最初の呼び出しでモーダルをキューに入れる。
    expect(setConfirmationRequest).toHaveBeenCalledTimes(1);
    const enqueued = calls[0];
    expect(enqueued).not.toBeNull();
    const request = enqueued as ConfirmationRequest;
    expect(request.onConfirm).toBeTypeOf('function');
    expect(request.onCancel).toBeTypeOf('function');

    // Simulate the user picking "Yes".
    // ユーザーが "Yes" を選んだ場合を再現する。
    request.onConfirm(true);

    await expect(pending).resolves.toBe(true);
    // Second call clears the modal — this is the regression that caused
    // `/skills link` to freeze the UI.
    // ２回目の呼び出しでモーダルを閉じる。ここが退行したため、
    // 以前は `/skills link` で UI が固まった。
    expect(setConfirmationRequest).toHaveBeenCalledTimes(2);
    expect(setConfirmationRequest).toHaveBeenLastCalledWith(null);
  });

  // 【補足】キャンセル（Esc など）は「いいえ」と同じ扱いで false を返し、モーダルを閉じること。
  // onCancel は省略可能なプロパティなので `!`（非 null アサーション）を付けて呼んでいる。
  it('treats onCancel as a "No" response and clears the modal', async () => {
    const calls: Array<ConfirmationRequest | null> = [];
    const setConfirmationRequest = vi.fn(
      (value: ConfirmationRequest | null) => {
        calls.push(value);
      },
    );

    const pending = requestConsentInteractive(
      'proceed?',
      setConfirmationRequest,
    );

    const request = calls[0] as ConfirmationRequest;
    expect(request.onCancel).toBeTypeOf('function');
    request.onCancel!();

    await expect(pending).resolves.toBe(false);
    expect(setConfirmationRequest).toHaveBeenLastCalledWith(null);
  });
});
