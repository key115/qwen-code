// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedUserMessageQueue } from './ManagedUserMessageQueue';
import type { ManagedUserMessageSnapshot } from './use-managed-user-messages';

// 【補足】このファイルの役割: ManagedUserMessageQueue.tsx（エージェント実行中に送られ、まだ処理されて
// いないユーザーメッセージの待ち行列 UI）の DOM テスト。取り下げ（withdraw）・編集（edit）・破棄（discard）・
// 再開（resume）ボタンが、正しいコマンド（メッセージ ID と楽観的排他用の expectedRevision 付き）を
// command コールバックへ渡すこと、および状態（queued / claimed / recovery_blocked）ごとに操作可否が
// 変わることを検証する。コンポーネントの呼び出し元は ManagedSessionsPage.tsx。
// 【補足】i18n をモックし t() がキーをそのまま返すようにして、ボタンを翻訳キー文字列で特定できるようにする。
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
// 【補足】スナップショットを与えてキューを描画するヘルパー。command は既定で resolve するモック関数。
// マウントしたものは mounted に記録し、afterEach でまとめてアンマウントする。
function render(
  snapshot: ManagedUserMessageSnapshot,
  command = vi.fn().mockResolvedValue(undefined),
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <ManagedUserMessageQueue snapshot={snapshot} command={command} />,
    ),
  );
  mounted.push({ root, container });
  return { container, command };
}
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});
// 【補足】基準となるスナップショット: revision 3 の待機中（queued）メッセージ 1 件。
// 本文テキストに加え、managed-input:// URI の添付ファイル（ピン留めされた内容）を持つ。
const snapshot: ManagedUserMessageSnapshot = {
  paused: false,
  messages: [
    {
      id: 'umsg_1',
      sequence: 1,
      revision: 3,
      state: 'queued',
      input: [
        { type: 'text', text: 'original' },
        {
          type: 'resource',
          resource: {
            uri: 'managed-input:///notes.md',
            mimeType: 'text/markdown',
            text: 'pinned content',
          },
        },
      ],
    },
  ],
};
// 【補足】テキストが label と一致するボタンを探す。見つからなければ例外でテストを失敗させる。
function button(container: HTMLElement, label: string) {
  const found = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === label,
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
describe('ManagedUserMessageQueue', () => {
  // 【補足】取り下げ時に、表示中のメッセージの revision（3）を expectedRevision として送ることを検証。
  // サーバー側で並行更新を検出（楽観的ロック）するために必要。
  it('withdraws using the exact message revision', async () => {
    const { container, command } = render(snapshot);
    await act(async () => button(container, 'managed.queue.withdraw').click());
    expect(command).toHaveBeenCalledWith({
      action: 'withdraw',
      messageId: 'umsg_1',
      expectedRevision: 3,
    });
  });
  // 【補足】編集して保存したとき、テキストは input_text に、添付リソースは input_file
  // （ファイル名は URI 末尾の notes.md）に変換され、ピン留めされた内容が失われないことを検証。
  it('preserves pinned file content when saving an edit', async () => {
    const { container, command } = render(snapshot);
    act(() => button(container, 'managed.queue.edit').click());
    await act(async () => button(container, 'managed.queue.save').click());
    expect(command).toHaveBeenCalledWith({
      action: 'edit',
      messageId: 'umsg_1',
      expectedRevision: 3,
      input: [
        { type: 'input_text', text: 'original' },
        {
          type: 'input_file',
          name: 'notes.md',
          mime_type: 'text/markdown',
          text: 'pinned content',
        },
      ],
    });
  });
  // 【補足】turnId 付きの recovery_blocked（すでにターンへ渡したが配信結果が不明）のメッセージは、
  // 「配信不明」表示・編集不可・再開ボタン無効となり、「破棄」ボタンで withdraw コマンドを送れることを検証。
  it('discards unknown delivery explicitly while keeping resume blocked', async () => {
    const { container, command } = render({
      paused: true,
      messages: [
        {
          ...snapshot.messages[0],
          state: 'recovery_blocked',
          turnId: 'turn_old',
        },
      ],
    });
    expect(container.textContent).toContain('managed.queue.unknownDelivery');
    expect(container.textContent).not.toContain('managed.queue.edit');
    expect(button(container, 'managed.queue.resume').disabled).toBe(true);
    await act(async () => button(container, 'managed.queue.discard').click());
    expect(command).toHaveBeenCalledWith({
      action: 'withdraw',
      messageId: 'umsg_1',
      expectedRevision: 3,
    });
  });
  // 【補足】エージェントが取り出し済み（claimed）のメッセージにはボタンが 1 つも出ない（変更不可）ことを検証。
  it('keeps an in-flight claim immutable', () => {
    const { container } = render({
      paused: false,
      messages: [{ ...snapshot.messages[0], state: 'claimed', turnId: 'turn' }],
    });
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
  // 【補足】turnId の無い recovery_blocked（一度も送出されていないコンテキスト不一致）は、
  // 「破棄」ではなく通常の「取り下げ」ボタンで withdraw できることを検証。
  it('allows withdrawing a context mismatch that was never dispatched', async () => {
    const { container, command } = render({
      paused: true,
      messages: [{ ...snapshot.messages[0], state: 'recovery_blocked' }],
    });
    await act(async () => button(container, 'managed.queue.withdraw').click());
    expect(command).toHaveBeenCalledWith({
      action: 'withdraw',
      messageId: 'umsg_1',
      expectedRevision: 3,
    });
  });
});
