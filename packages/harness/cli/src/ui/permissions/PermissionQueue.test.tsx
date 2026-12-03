/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { PermissionQueue } from './PermissionQueue.js';
import type { QueuedPermissionPrompt } from './permissionQueueStore.js';
import type { SerializableConfirmationDetails } from '@qwen-code/core';
import { I18nTestProvider as UiI18nProvider } from '../../test-utils/I18nTestProvider.js';

// 【補足】このファイルの役割: PermissionQueue.tsx（ツール実行の許可待ちキューの先頭を確認ダイアログとして
// 表示するコンポーネント）を検証する。主な観点は次の 2 つ。
//   1. 自動モードの安全チェック（分類器 classifier）が使えず人手の確認に回ったとき
//      （reason.denialKind === 'automode-unavailable'）に、その旨の注意文を表示すること
//   2. 同じ要求（同じ toolUseId）で理由だけが変わったときも表示内容を更新し、古い内容を残さないこと
//
// 【補足】observed は、モック化した ToolConfirmationMessage が最後に受け取った確認内容（info 型の prompt）を
// 記録する入れ物。vi.mock は巻き上げられるので、vi.hoisted で先に作っておく必要がある。
const observed = vi.hoisted(() => ({ prompt: '' }));

vi.mock('../components/messages/ToolConfirmationMessage.js', () => ({
  ToolConfirmationMessage: ({
    confirmationDetails,
  }: {
    confirmationDetails: SerializableConfirmationDetails;
  }) => {
    observed.prompt =
      confirmationDetails.type === 'info' ? confirmationDetails.prompt : '';
    return null;
  },
}));

// 【補足】「分類器が使えないため確認が必要」という理由付きのキュー項目を作るヘルパー。
// approve/reject/abort は vi.fn() のスパイで、表示しただけで勝手に承認・拒否されないことを確認できる。
function queuedPrompt(
  confirmationDetails: SerializableConfirmationDetails,
): QueuedPermissionPrompt {
  return {
    toolUseId: 'classifier-unavailable',
    toolName: 'Bash',
    input: { command: 'echo test' },
    reason: {
      message: 'Confirmation required',
      denialKind: 'automode-unavailable',
      attribution: { type: 'other', reason: 'no rule' },
    },
    confirmationDetails,
    skippable: true,
    approve: vi.fn(),
    reject: vi.fn(),
    abort: vi.fn(),
  };
}

// 【補足】シェルコマンド実行（exec）の確認内容。ワーカー側で作られて届く表示用データを想定している。
const execDetails: SerializableConfirmationDetails = {
  type: 'exec',
  title: 'echo test',
  command: 'echo test',
  rootCommand: 'echo',
  rootCommands: ['echo'],
};

// 保护不变量：同一请求只更新权限原因时，确认内容也必须更新；清空队列后不残留。
// 守るべき不変条件: 同じ要求で権限の理由だけが更新されたときも確認内容を更新すること。キューを空にした後に何も残らないこと。
describe('PermissionQueue', () => {
  // 【補足】英語・中国語それぞれで分類器フォールバックの注意文とコマンド内容が表示され、SVG スナップショット
  // （見た目の記録）とも一致することを検証。表示しただけでは approve/reject が呼ばれないことも確認する。
  it.each([
    [
      'en',
      'Automatic safety checks are temporarily unavailable. This action needs your approval.',
    ],
    ['zh-CN', '自动安全检查暂时不可用，本次操作需要你确认。'],
  ] as const)(
    'shows the classifier fallback notice in %s',
    async (locale, notice) => {
      const item = queuedPrompt(execDetails);
      const view = await renderWithProviders(
        <UiI18nProvider forcedLocale={locale}>
          <PermissionQueue items={[item]} />
        </UiI18nProvider>,
      );
      try {
        await view.waitUntilReady();
        expect(view.lastFrame()).toContain(notice);
        expect(view.lastFrame()).toContain('Command: echo test');
        await expect(view).toMatchSvgSnapshot();
        expect(item.approve).not.toHaveBeenCalled();
        expect(item.reject).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    },
  );

  it.each([
    {
      type: 'mcp',
      title: 'MCP approval',
      serverName: 'test',
      toolName: 'fetch',
      toolDisplayName: 'Fetch',
    },
    {
      type: 'edit',
      title: 'Edit approval',
      fileName: 'test.ts',
      filePath: '/repo/test.ts',
      fileDiff: '',
      originalContent: null,
      newContent: '',
    },
  // 【補足】`satisfies` は「この値が型に適合するか検査するが、推論された具体的な型はそのまま残す」演算子
  // （TypeScript 4.9+）。注意文は確認内容の種類（MCP ツール / ファイル編集）に関係なく表示されることを検証。
  // テスト名の $type はパラメータオブジェクトの type プロパティで置き換えられる。
  ] satisfies SerializableConfirmationDetails[])(
    'shows the notice independently of the $type details',
    async (details) => {
      const view = await renderWithProviders(
        <UiI18nProvider forcedLocale="en">
          <PermissionQueue items={[queuedPrompt(details)]} />
        </UiI18nProvider>,
      );
      try {
        expect(view.lastFrame()).toContain(
          'Automatic safety checks are temporarily unavailable.',
        );
      } finally {
        view.unmount();
      }
    },
  );

  // 【補足】同じ項目の理由を 通常 → 分類器不可 → 通常 と切り替えると注意文が出たり消えたりし、
  // 最後にキューを空にすると画面に何も残らないことを検証。waitFor は条件が満たされるまで再試行する。
  it('shows and removes the notice when the same prompt reason changes', async () => {
    const unavailable = queuedPrompt(execDetails);
    const ordinary = {
      ...unavailable,
      reason: {
        message: 'Confirmation required',
        attribution: { type: 'other' as const, reason: 'no rule' },
      },
    };
    const renderQueue = (item: QueuedPermissionPrompt) => (
      <UiI18nProvider forcedLocale="en">
        <PermissionQueue items={[item]} />
      </UiI18nProvider>
    );
    const view = await renderWithProviders(renderQueue(ordinary));
    try {
      expect(view.lastFrame()).not.toContain('Automatic safety checks');
      view.rerender(renderQueue(unavailable));
      await waitFor(() =>
        expect(view.lastFrame()).toContain('Automatic safety checks'),
      );
      view.rerender(renderQueue(ordinary));
      await waitFor(() =>
        expect(view.lastFrame()).not.toContain('Automatic safety checks'),
      );
      view.rerender(<PermissionQueue items={[]} />);
      await waitFor(() =>
        expect(view.lastFrame({ allowEmpty: true }).trim()).toBe(''),
      );
    } finally {
      view.unmount();
    }
  });

  // 【補足】確認内容（confirmationDetails）を持たない項目では、PermissionQueue 自身が理由から表示内容を組み立てる
  // （decisionPoint が 'mode.auto_denial_limit.keep_ask' = 自動モードの拒否回数上限に達した「ブレーカー」の場合、
  // core の breakerConfirmationDetails() が理由の文言を prompt とする info 型を作る）。
  // この組み立ては非同期なので、理由だけが変わったときに古い文言が残らず更新されることを
  // モックの ToolConfirmationMessage に渡った prompt で確認する。
  it('refreshes confirmation details when only the permission reason changes', async () => {
    const item: QueuedPermissionPrompt = {
      toolUseId: 'reason-refresh',
      toolName: 'Bash',
      input: { command: 'echo test' },
      reason: {
        message: 'Confirmation required',
        decisionPoint: 'mode.auto_denial_limit.keep_ask',
        attribution: { type: 'other', reason: 'Initial denial reason' },
      },
      skippable: false,
      approve: vi.fn(),
      reject: vi.fn(),
      abort: vi.fn(),
    };
    const view = await renderWithProviders(<PermissionQueue items={[item]} />);
    try {
      await waitFor(() =>
        expect(observed.prompt).toBe('Initial denial reason'),
      );
      view.rerender(
        <PermissionQueue
          items={[
            {
              ...item,
              reason: {
                ...item.reason,
                attribution: { type: 'other', reason: 'Updated denial reason' },
              },
            },
          ]}
        />,
      );
      await waitFor(() => {
        expect(observed.prompt).toBe('Updated denial reason');
      });
      view.rerender(<PermissionQueue items={[]} />);
      await waitFor(() =>
        expect(view.lastFrame({ allowEmpty: true }).trim()).toBe(''),
      );
    } finally {
      view.unmount();
    }
  });
});
