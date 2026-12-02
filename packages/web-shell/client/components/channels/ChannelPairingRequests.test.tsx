/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ChannelPairingRequests.tsx（チャネルのペアリング要求の承認と、
// 承認済みユーザー/グループの取り消しを行うパネル）の単体テスト。
// - 親コンポーネントは ChannelEditorDialog.tsx。デーモン API（list/approve/listApprovals/revokeApproval）は
//   すべて vi.fn のモックで差し替え、jsdom 上で実際に描画・クリックして表示と呼び出しを検証する。
// - 主な観点: 一覧表示、承認・取り消し（確認ダイアログ付き）、承認と取り消しの同時実行防止、
//   エラー時の表示（内部の URL などを出さず「一時的に利用できません」と案内する）、
//   404（既に消えた対象）時の再読み込み、チャネル切り替え時に古い応答・古い一覧を表示しないこと、i18n。
// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が「act() 環境で動いている」と認識し、
// act() 外の state 更新に対する警告判定が正しく働く（テスト用の React のグローバルフラグ）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { ChannelPairingRequests } = await import('./ChannelPairingRequests');
const { I18nProvider } = await import('../../i18n');

// 【補足】テスト用の保留中ペアリング要求。PENDING は個人（DM）からの要求、GROUP_PENDING は
// グループ（subject.type: 'group'）からの要求で、どのメンバーが要求したかも持つ。
const PENDING: DaemonChannelPairingRequestsSnapshot = {
  requests: [
    {
      senderId: 'user-42',
      senderName: 'Ada',
      code: 'ABCD1234',
      createdAt: Date.parse('2026-07-28T00:00:00.000Z'),
    },
  ],
};

const GROUP_PENDING: DaemonChannelPairingRequestsSnapshot = {
  requests: [
    {
      senderId: 'user-42',
      senderName: 'Ada',
      subject: {
        type: 'group',
        id: 'group-7',
        name: 'Release Team',
      },
      code: 'GROUP123',
      createdAt: Date.parse('2026-07-28T00:00:00.000Z'),
    },
  ],
};

let container: HTMLDivElement;
let root: Root;

// 【補足】パネルを描画するヘルパー。引数はすべて省略可能で、分割代入のデフォルト値（`= ...`）で
// 既定のモックが入る（Java のオーバーロードの代わりにオプション引数オブジェクトを使う TypeScript の定石）。
// 同じ root に再度呼ぶと props 変更（例: チャネル切り替え）を再現できる。戻り値で使ったモックを返す。
async function renderRequests({
  channelName = 'release-bot',
  list = vi.fn().mockResolvedValue(PENDING),
  approve = vi.fn(),
  listApprovals = vi.fn().mockResolvedValue({ senderIds: ['paired-user'] }),
  revokeApproval = vi.fn(),
  staticAllowedUsers = [],
  language = 'en',
}: {
  channelName?: string;
  list?: (name: string) => Promise<DaemonChannelPairingRequestsSnapshot>;
  approve?: (
    name: string,
    code: string,
  ) => Promise<DaemonChannelPairingApprovalResult>;
  listApprovals?: (
    name: string,
  ) => Promise<DaemonChannelPairingApprovalsSnapshot>;
  revokeApproval?: (
    name: string,
    request: DaemonChannelPairingRevocationRequest,
  ) => Promise<DaemonChannelPairingRevocationResult>;
  staticAllowedUsers?: readonly string[];
  language?: 'en' | 'zh-CN';
} = {}) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelPairingRequests
          channelName={channelName}
          listRequests={list}
          approveRequest={approve}
          listApprovals={listApprovals}
          revokeApproval={revokeApproval}
          staticAllowedUsers={staticAllowedUsers}
        />
      </I18nProvider>,
    );
  });
  return { list, approve, listApprovals, revokeApproval };
}

// 【補足】現在時刻を要求作成の 5 分後に固定し、相対時刻表示（"5 min ago"）を決定的にする。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-28T00:05:00.000Z'));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('ChannelPairingRequests', () => {
  // 【補足】初回描画で選択中チャネルの要求一覧と承認一覧を読み込み、送信者名・ID・コード・相対時刻・
  // 「承認は即時反映され Save/Cancel では取り消されない」旨の注意書き、アクセシブルな aria-label を表示すること。
  it('loads and displays pending requests for the selected Channel', async () => {
    const { list, listApprovals } = await renderRequests();

    expect(list).toHaveBeenCalledWith('release-bot');
    expect(listApprovals).toHaveBeenCalledWith('release-bot');
    expect(container.textContent).toContain('Pending requests');
    expect(container.textContent).toContain('Ada');
    expect(container.textContent).toContain('user-42');
    expect(container.textContent).toContain('ABCD1234');
    expect(container.textContent).toContain('5 min ago');
    expect(container.textContent).toContain(
      'Approvals take effect immediately; Save and Cancel do not undo them.',
    );
    const approve = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    expect(approve?.getAttribute('aria-label')).toBe(
      'Approve Ada, code ABCD1234',
    );
  });

  // 【補足】グループからの要求では「Group: 名前」と要求したメンバーを表示し、承認後は保留一覧が空になり、
  // 承認一覧の再取得（2 回目の listApprovals）でグループの取り消しボタンが現れることを検証する。
  // mockResolvedValueOnce を連ねると、呼び出し 1 回目・2 回目で異なる値を返せる。
  it('identifies the group and requesting member for a group pairing request', async () => {
    const approval: DaemonChannelPairingApprovalResult = {
      approved: GROUP_PENDING.requests[0],
      requests: [],
    };
    const approve = vi.fn().mockResolvedValue(approval);
    const listApprovals = vi
      .fn()
      .mockResolvedValueOnce({ senderIds: [], groupIds: [] })
      .mockResolvedValueOnce({ senderIds: [], groupIds: ['group-7'] });
    await renderRequests({
      list: vi.fn().mockResolvedValue(GROUP_PENDING),
      approve,
      listApprovals,
    });

    expect(container.textContent).toContain('Group: Release Team');
    expect(container.textContent).toContain('group-7');
    expect(container.textContent).toContain('Requested by Ada');
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Approve Group: Release Team, code GROUP123"]',
    );

    await act(async () => {
      button?.click();
    });

    expect(approve).toHaveBeenCalledWith('release-bot', 'GROUP123');
    expect(container.textContent).toContain(
      'Group: Release Team can now use this Channel.',
    );
    expect(container.textContent).toContain('No pending requests');
    expect(container.textContent).not.toContain('GROUP123');
    expect(container.textContent).not.toContain('No pairing approvals');
    expect(
      container.querySelector('button[aria-label="Revoke Group: group-7"]'),
    ).not.toBeNull();
  });

  // 【補足】ペアリングで承認されたユーザーと、設定ファイルの固定許可リスト（staticAllowedUsers）を区別して
  // 表示し、「固定許可ユーザーは承認を取り消しても許可されたまま」と案内すること。
  it('shows pairing approvals and distinguishes configured allowlist access', async () => {
    await renderRequests({
      listApprovals: vi.fn().mockResolvedValue({
        senderIds: ['paired-user', 'second-user'],
      }),
      staticAllowedUsers: ['configured-user'],
    });

    expect(container.textContent).toContain('Pairing approvals');
    expect(container.textContent).toContain('paired-user');
    expect(container.textContent).toContain('second-user');
    expect(container.textContent).toContain(
      'Configured allowlist users remain allowed after a pairing approval is revoked.',
    );
    expect(container.textContent).toContain('configured-user');
  });

  // 【補足】承認一覧の読み込みに失敗したらエラーを表示し、「Try again」で再取得できること。
  it('retries after loading pairing approvals fails', async () => {
    const error = Object.assign(new Error('Approval list unavailable.'), {
      status: 503,
      body: { error: 'Approval list unavailable.' },
    });
    const listApprovals = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ senderIds: ['paired-user'] });
    await renderRequests({ listApprovals });

    expect(container.textContent).toContain('Approval list unavailable.');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Try again',
    );
    await act(async () => {
      retry?.click();
    });

    expect(listApprovals).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).not.toBeNull();
  });

  // 【補足】取り消しボタンでまず確認ダイアログが出て（この時点では API を呼ばない）、確定すると選んだ
  // ユーザーだけが取り消され、デーモン応答の一覧に置き換わること。ダイアログはポータル経由で
  // document.body 直下に描画されるため、container ではなく document.body から探している。
  it('confirms and revokes only the selected pairing approval', async () => {
    const revokeApproval = vi.fn().mockResolvedValue({
      revoked: 'paired-user',
      senderIds: ['second-user'],
    });
    await renderRequests({
      listApprovals: vi.fn().mockResolvedValue({
        senderIds: ['paired-user', 'second-user'],
      }),
      revokeApproval,
    });

    const revoke = Array.from(container.querySelectorAll('button')).find(
      (item) => item.getAttribute('aria-label') === 'Revoke paired-user',
    );
    await act(async () => {
      revoke?.click();
    });

    expect(document.body.textContent).toContain(
      'Revoke pairing approval for paired-user?',
    );
    expect(revokeApproval).not.toHaveBeenCalled();

    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(revokeApproval).toHaveBeenCalledWith('release-bot', {
      senderId: 'paired-user',
    });
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).toBeNull();
    expect(container.textContent).toContain('second-user');
    expect(container.textContent).toContain(
      'Pairing approval for paired-user was revoked.',
    );
  });

  // 【補足】グループの承認は groupId 指定（senderId ではない）で取り消し、他のグループ・ユーザーは残ること。
  it('lists and revokes a group pairing approval by group ID', async () => {
    const revokeApproval = vi.fn().mockResolvedValue({
      revoked: 'group-7',
      senderIds: ['paired-user'],
      groupIds: ['group-8'],
    });
    await renderRequests({
      listApprovals: vi.fn().mockResolvedValue({
        senderIds: ['paired-user'],
        groupIds: ['group-7', 'group-8'],
      }),
      revokeApproval,
    });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke Group: group-7"]',
    );
    await act(async () => {
      revoke?.click();
    });

    expect(document.body.textContent).toContain(
      'Revoke pairing approval for Group: group-7?',
    );
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(revokeApproval).toHaveBeenCalledWith('release-bot', {
      groupId: 'group-7',
    });
    expect(
      container.querySelector('button[aria-label="Revoke Group: group-7"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Revoke Group: group-8"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      'Pairing approval for Group: group-7 was revoked.',
    );
  });

  // 【補足】取り消し処理の実行中（永遠に解決しない Promise で再現）は承認ボタンが無効化され、
  // 押しても approve が呼ばれないこと（承認と取り消しの同時実行による一覧の不整合を防ぐ）。
  it('does not approve a request while a revoke is in flight', async () => {
    const revokeApproval = vi
      .fn()
      .mockReturnValue(
        new Promise<DaemonChannelPairingRevocationResult>(() => undefined),
      );
    const approve = vi.fn();
    await renderRequests({ approve, revokeApproval });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke paired-user"]',
    );
    await act(async () => {
      revoke?.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    const approveButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((item) => item.textContent?.trim() === 'Approve');
    expect(approveButton?.disabled).toBe(true);
    approveButton?.click();
    expect(approve).not.toHaveBeenCalled();
  });

  // 【補足】逆に承認処理の実行中は取り消しボタンが無効化され、確認ダイアログ（alertdialog）も開かないこと。
  it('does not revoke an approval while an approval is in flight', async () => {
    const approve = vi
      .fn()
      .mockReturnValue(
        new Promise<DaemonChannelPairingApprovalResult>(() => undefined),
      );
    const revokeApproval = vi.fn();
    await renderRequests({ approve, revokeApproval });

    const approveButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((item) => item.textContent?.trim() === 'Approve');
    await act(async () => {
      approveButton?.click();
    });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke paired-user"]',
    );
    expect(revoke?.disabled).toBe(true);
    revoke?.click();
    expect(revokeApproval).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });

  // 【補足】確認ダイアログで Cancel を押すと、取り消しは行われずダイアログが閉じ、承認が残ること。
  it('cancels the revoke confirmation without revoking the approval', async () => {
    const revokeApproval = vi.fn();
    await renderRequests({ revokeApproval });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke paired-user"]',
    );
    await act(async () => {
      revoke?.click();
    });

    const cancel = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Cancel',
    );
    await act(async () => {
      cancel?.click();
    });

    expect(revokeApproval).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).not.toBeNull();
  });

  // 【補足】取り消しが失敗（500）したらエラーを表示し、承認は一覧に残り、一覧の再取得もしないこと。
  it('keeps an approval visible when revoking it fails', async () => {
    const revokeError = Object.assign(new Error('Revocation failed.'), {
      status: 500,
      body: { error: 'Revocation failed.' },
    });
    const listApprovals = vi
      .fn()
      .mockResolvedValue({ senderIds: ['paired-user'] });
    const revokeApproval = vi.fn().mockRejectedValue(revokeError);
    await renderRequests({ listApprovals, revokeApproval });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke paired-user"]',
    );
    await act(async () => {
      revoke?.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(container.textContent).toContain('Revocation failed.');
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).not.toBeNull();
    expect(listApprovals).toHaveBeenCalledTimes(1);
  });

  // 【補足】承認すると成功メッセージを出し、保留一覧をデーモン応答（requests: []）で置き換え、
  // 承認一覧を再取得して新しく承認されたユーザーの取り消しボタンを表示すること。
  it('approves a request and replaces the list with the daemon response', async () => {
    const approval: DaemonChannelPairingApprovalResult = {
      approved: PENDING.requests[0],
      requests: [],
    };
    const approve = vi.fn().mockResolvedValue(approval);
    const listApprovals = vi
      .fn()
      .mockResolvedValueOnce({ senderIds: [] })
      .mockResolvedValueOnce({ senderIds: ['user-42'] });
    await renderRequests({ approve, listApprovals });

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    await act(async () => {
      button?.click();
    });

    expect(approve).toHaveBeenCalledWith('release-bot', 'ABCD1234');
    expect(container.textContent).toContain('Ada can now use this Channel.');
    expect(container.textContent).toContain('No pending requests');
    expect(container.textContent).not.toContain('ABCD1234');
    expect(listApprovals).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('button[aria-label="Revoke user-42"]'),
    ).not.toBeNull();
  });

  // 【補足】取り消し対象が既に存在しない（404 + channel_pairing_approval_not_found、別タブで消された等）場合は
  // エラーを出さずに承認一覧を再取得し、最新状態を表示すること。
  it('refreshes pairing approvals when a revoke target is already gone', async () => {
    const listApprovals = vi
      .fn()
      .mockResolvedValueOnce({ senderIds: ['paired-user'] })
      .mockResolvedValueOnce({ senderIds: [] });
    const revokeError = Object.assign(new Error('Approval is gone.'), {
      status: 404,
      body: {
        error: 'Pairing approval was not found.',
        code: 'channel_pairing_approval_not_found',
      },
    });
    const revokeApproval = vi.fn().mockRejectedValue(revokeError);
    await renderRequests({ listApprovals, revokeApproval });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke paired-user"]',
    );
    await act(async () => {
      revoke?.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(listApprovals).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('No pairing approvals');
    expect(container.textContent).not.toContain(
      'Pairing approval was not found.',
    );
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).toBeNull();
  });

  // 【補足】上と同じ挙動をグループ承認の取り消しでも確認する。
  it('refreshes group approvals when a group revoke target is already gone', async () => {
    const listApprovals = vi
      .fn()
      .mockResolvedValueOnce({
        senderIds: ['paired-user'],
        groupIds: ['group-7', 'group-8'],
      })
      .mockResolvedValueOnce({
        senderIds: ['paired-user'],
        groupIds: ['group-8'],
      });
    const revokeError = Object.assign(new Error('Approval is gone.'), {
      status: 404,
      body: {
        error: 'Pairing approval was not found.',
        code: 'channel_pairing_approval_not_found',
      },
    });
    const revokeApproval = vi.fn().mockRejectedValue(revokeError);
    await renderRequests({ listApprovals, revokeApproval });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke Group: group-7"]',
    );
    await act(async () => {
      revoke?.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(listApprovals).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain(
      'Pairing approval was not found.',
    );
    expect(
      container.querySelector('button[aria-label="Revoke Group: group-7"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Revoke Group: group-8"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).not.toBeNull();
  });

  // 【補足】404 後の再取得自体が失敗した場合は、その再取得エラーを表示し、古い一覧を残すこと。
  it('shows an error when refreshing after a missing approval fails', async () => {
    const refreshError = Object.assign(new Error('Refresh failed.'), {
      status: 503,
      body: { error: 'Refresh failed.' },
    });
    const listApprovals = vi
      .fn()
      .mockResolvedValueOnce({ senderIds: ['paired-user'] })
      .mockRejectedValueOnce(refreshError);
    const revokeError = Object.assign(new Error('Approval is gone.'), {
      status: 404,
      body: {
        error: 'Pairing approval was not found.',
        code: 'channel_pairing_approval_not_found',
      },
    });
    const revokeApproval = vi.fn().mockRejectedValue(revokeError);
    await renderRequests({ listApprovals, revokeApproval });

    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke paired-user"]',
    );
    await act(async () => {
      revoke?.click();
    });
    const confirm = Array.from(document.body.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Revoke approval',
    );
    await act(async () => {
      confirm?.click();
    });

    expect(listApprovals).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Refresh failed.');
    expect(
      container.querySelector('button[aria-label="Revoke paired-user"]'),
    ).not.toBeNull();
  });

  // 【補足】承認が失敗（409）したらデーモンのエラーメッセージを表示し、要求は一覧に残ること。
  it('keeps a request visible when approval fails', async () => {
    const error = Object.assign(new Error('Approval failed.'), {
      status: 409,
      body: { error: 'Approval failed.' },
    });
    const approve = vi.fn().mockRejectedValue(error);
    await renderRequests({ approve });

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    await act(async () => {
      button?.click();
    });

    expect(container.textContent).toContain('Approval failed.');
    expect(container.textContent).toContain('ABCD1234');
  });

  // 【補足】デーモンが応答しない（fetch 自体の失敗 TypeError、タイムアウトの DOMException）場合は、
  // 生のエラー文ではなく「一時的に利用できません。再試行してください」という行動可能なメッセージを出すこと。
  it.each([
    new TypeError('Failed to fetch'),
    new DOMException('timeout', 'TimeoutError'),
  ])(
    'uses an actionable message when the daemon does not respond',
    async (error) => {
      const list = vi.fn().mockRejectedValue(error);
      await renderRequests({ list });

      expect(container.textContent).toContain(
        'Pairing requests are temporarily unavailable. Try again.',
      );
      expect(container.textContent).not.toContain(error.message);
    },
  );

  // 【補足】承認時に body の無い HTTP 500（通信層の失敗）が返った場合も、同じ案内メッセージを出し要求を残すこと。
  it('uses an actionable message when approval cannot reach the daemon', async () => {
    const error = Object.assign(
      new Error(
        'POST /workspaces/:workspace/channels/:name/pairing-requests/approve: HTTP 500',
      ),
      { status: 500, body: undefined },
    );
    const approve = vi.fn().mockRejectedValue(error);
    await renderRequests({ approve });

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    await act(async () => {
      button?.click();
    });

    expect(container.textContent).toContain(
      'Pairing requests are temporarily unavailable. Try again.',
    );
    expect(container.textContent).toContain('ABCD1234');
  });

  // 【補足】body.error が文字列でない不正な形のエラーでは、内部のルート文字列（:workspace など）や
  // "[object Object]" を画面に出さず、案内メッセージに置き換えること。
  it('uses an actionable message for malformed daemon errors', async () => {
    const error = Object.assign(
      new Error(
        'POST /workspaces/:workspace/channels/:name/pairing-requests/approve: [object Object]',
      ),
      {
        status: 502,
        body: { error: { message: 'Bad gateway' } },
      },
    );
    const approve = vi.fn().mockRejectedValue(error);
    await renderRequests({ approve });

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    await act(async () => {
      button?.click();
    });

    expect(container.textContent).toContain(
      'Pairing requests are temporarily unavailable. Try again.',
    );
    expect(container.textContent).not.toContain(':workspace');
    expect(container.textContent).toContain('ABCD1234');
  });

  // 【補足】承認しようとした要求が期限切れ（404 + channel_pairing_request_not_found）なら、そのメッセージを
  // 表示しつつ保留一覧を再取得し、消えた要求を画面から除くこと。
  it('refreshes the list when an approval request has expired', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce({ requests: [] });
    const error = Object.assign(
      new Error(
        'POST /workspaces/:workspace/channels/:name/pairing-requests/approve: Pairing request was not found or has expired.',
      ),
      {
        status: 404,
        body: {
          error: 'Pairing request was not found or has expired.',
          code: 'channel_pairing_request_not_found',
        },
      },
    );
    const approve = vi.fn().mockRejectedValue(error);
    await renderRequests({ list, approve });

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    await act(async () => {
      button?.click();
    });

    expect(list).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(
      'Pairing request was not found or has expired.',
    );
    expect(container.textContent).not.toContain('ABCD1234');
  });

  // 【補足】保留一覧の読み込み失敗時にエラーを表示し、「Try again」で再取得できること。
  it('retries after loading requests fails', async () => {
    const error = Object.assign(new Error('Pairing list unavailable.'), {
      status: 503,
      body: { error: 'Pairing list unavailable.' },
    });
    const list = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(PENDING);
    await renderRequests({ list });

    expect(container.textContent).toContain('Pairing list unavailable.');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Try again',
    );
    await act(async () => {
      retry?.click();
    });

    expect(list).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('ABCD1234');
  });

  // 【補足】一覧取得で通信層の失敗（body 無しの 500）が起きた場合、内部の API パスを画面に出さないこと。
  it('uses an actionable message for transport failures', async () => {
    const error = Object.assign(
      new Error(
        'GET /workspaces/:workspace/channels/:name/pairing-requests: HTTP 500',
      ),
      { status: 500, body: undefined },
    );
    const list = vi.fn().mockRejectedValue(error);
    await renderRequests({ list });

    expect(container.textContent).toContain(
      'Pairing requests are temporarily unavailable. Try again.',
    );
    expect(container.textContent).not.toContain(
      'GET /workspaces/:workspace/channels/:name/pairing-requests',
    );
  });

  // 【補足】中国語ロケールで「承認」の訳語が「批准」に統一され、「允许」が混在しないこと（用語の一貫性）。
  it('uses consistent approval wording in Chinese', async () => {
    await renderRequests({ language: 'zh-CN' });

    expect(container.textContent).toContain(
      '批准会立即生效，保存或取消都不会撤销已批准的访问。',
    );
    expect(container.textContent).toContain('批准');
    expect(container.textContent).not.toContain('允许');
  });

  // 【補足】承認の応答が返る前にチャネルを切り替えた場合、遅れて届いた前チャネルの応答で
  // 新チャネルの一覧や成功メッセージを上書きしないこと（非同期処理の競合状態（race condition）対策）。
  // resolveApproval を外に持ち出して、応答のタイミングをテスト側で制御している。
  it('ignores an approval response after the selected Channel changes', async () => {
    let resolveApproval:
      | ((result: DaemonChannelPairingApprovalResult) => void)
      | undefined;
    const approve = vi.fn(
      () =>
        new Promise<DaemonChannelPairingApprovalResult>((resolve) => {
          resolveApproval = resolve;
        }),
    );
    const nextRequest = {
      senderId: 'user-91',
      senderName: 'Lin',
      code: 'WXYZ5678',
      createdAt: Date.now(),
    };
    const list = vi
      .fn()
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce({ requests: [nextRequest] });
    await renderRequests({ list, approve });

    const approveButton = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Approve',
    );
    await act(async () => {
      approveButton?.click();
    });
    await renderRequests({ channelName: 'other-bot', list, approve });
    expect(container.textContent).toContain('WXYZ5678');

    await act(async () => {
      resolveApproval?.({
        approved: PENDING.requests[0],
        requests: [],
      });
    });

    expect(container.textContent).toContain('WXYZ5678');
    expect(container.textContent).not.toContain(
      'Ada can now use this Channel.',
    );
  });

  // 【補足】チャネル切り替え直後、新チャネルの一覧読み込み中（解決しない Promise）に前チャネルの要求を
  // 表示し続けないこと（誤って別チャネルの要求を承認する事故を防ぐ）。
  it('does not show requests from the previous Channel while loading', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(PENDING)
      .mockReturnValueOnce(
        new Promise<DaemonChannelPairingRequestsSnapshot>(() => undefined),
      );
    await renderRequests({ list });
    expect(container.textContent).toContain('ABCD1234');

    await renderRequests({ channelName: 'other-bot', list });

    expect(container.textContent).not.toContain('ABCD1234');
  });

  // 【補足】承認一覧についても同様に、読み込み中は前チャネルのユーザー/グループを表示しないこと。
  it('does not show approvals from the previous Channel while loading', async () => {
    const listApprovals = vi
      .fn()
      .mockResolvedValueOnce({
        senderIds: ['paired-user'],
        groupIds: ['group-7'],
      })
      .mockReturnValueOnce(
        new Promise<DaemonChannelPairingApprovalsSnapshot>(() => undefined),
      );
    await renderRequests({ listApprovals });
    expect(container.textContent).toContain('paired-user');
    expect(
      container.querySelector('button[aria-label="Revoke Group: group-7"]'),
    ).not.toBeNull();

    await renderRequests({ channelName: 'other-bot', listApprovals });

    expect(container.textContent).not.toContain('paired-user');
    expect(container.textContent).not.toContain('group-7');
  });
});
