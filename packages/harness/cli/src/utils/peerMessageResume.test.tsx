/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A peer message must survive `/resume`, and must look the same afterwards.
 *
 * Two code paths build this row — the live feed from a queued command, and the
 * resume projection from a persisted message — and the bug they exist to fix was
 * exactly this shape: paths that were supposed to agree, one of them silently
 * producing nothing. The parity assertions are the guard; per-path assertions
 * cannot catch drift between them.
 */
// ピアのメッセージは `/resume` で復元され、その後も同じ内容に見える必要がある。
// この行は、キュー内のコマンドからのライブ表示と、
// 保存したメッセージからの再開表示の２経路で組み立てる。
// 本来一致するはずの経路の片方だけで何も表示されなかった過去の
// 不具合を防ぐには、経路別の検証に加えて両者の一致を
// 検証する必要がある。

import { describe, expect, it } from 'vitest';
import {
  buildCrossSessionEnvelope,
  peerHandle,
  toUdsAddress,
  wrapTextByOrigin,
  type Message,
} from '@qwen-code/core';
import { renderWithProviders } from '../test-utils/render.js';
import { buildPeerMessageHistoryItem } from '../ui/components/messages/PeerMessage.js';
import { convertMessagesToHistoryFormats } from './sessionUtils.js';
import type { HistoryItemWithoutId } from '../ui/types.js';

// 【補足】このファイルの役割: 別の Qwen Code セッション（ピア）から UDS（Unix ドメインソケット）経由で
// 届いたメッセージが、/resume（セッション再開）後も同じ見た目で履歴に表示されるかを検証する。
// 関係する 2 つの経路:
//   - ライブ表示: ui/components/messages/PeerMessage.tsx の buildPeerMessageHistoryItem()
//   - 再開表示: sessionUtils.ts の convertMessagesToHistoryFormats()（保存済みトランスクリプト → UI 履歴）
// 実際に Ink（ターミナル用 React）で描画した文字列（frame）を比較するので .tsx ファイルになっている。

// 【補足】テスト用の固定値。ピアのソケットパスからアドレス・短いハンドル・表示名を作り、
// buildCrossSessionEnvelope() で「セッション間メッセージ」の外枠（envelope、モデル向けのタグ付き文字列）を組み立てる。

const SOCKET = '/tmp/qwen-socks/4242.sock';
const ADDRESS = toUdsAddress(SOCKET);
const HANDLE = peerHandle(SOCKET);
const NAME = `peer-cli-4-${HANDLE}`;
const BODY = 'pong — session bar is up and idle';

const PEER_ORIGIN = {
  kind: 'peer' as const,
  transport: 'uds' as const,
  from: ADDRESS,
  name: NAME,
  body: BODY,
};

const ENVELOPE = buildCrossSessionEnvelope({
  from: ADDRESS,
  fromName: NAME,
  body: BODY,
});

/** What the transport enqueues, after the model-facing wrapper is applied. */
// モデル向けのラッパーを付けた後、通信層がキューに積む値。
const PERSISTED_TEXT = wrapTextByOrigin(ENVELOPE, PEER_ORIGIN);

// 【補足】ターンの合間に届き、ユーザーメッセージ（isMeta: true の内部メッセージ）として保存された形。
function persistedUserMessage(): Message {
  return {
    type: 'user',
    uuid: 'peer-1',
    isMeta: true,
    origin: PEER_ORIGIN,
    message: { role: 'user', content: PERSISTED_TEXT },
  } as unknown as Message;
}

// 【補足】ターンの途中に届き、queued_command 添付（attachment）として保存された形。
function persistedQueuedCommand(): Message {
  return {
    type: 'attachment',
    uuid: 'peer-2',
    attachment: {
      type: 'queued_command',
      prompt: ENVELOPE,
      isMeta: true,
      origin: PEER_ORIGIN,
    },
  } as unknown as Message;
}

// 【補足】履歴アイテムを実際に描画し、ターミナルに出る最終フレーム（文字列）を返すヘルパー。
// custom_content 型（独自の React 要素を持つ行）であることもここで確認する。
async function frameOf(item: HistoryItemWithoutId): Promise<string> {
  expect(item.type).toBe('custom_content');
  const content = (item as { content: React.ReactNode }).content;
  // No fold state: the row renders the same at every level, so passing one here
  // would imply a dependency the component no longer has.
  // この行は展開レベルによらず同じように描画されるため、折りたたみ状態は渡さない。
  // 渡すと既に不要になった依存があるように見えてしまう。
  const result = await renderWithProviders(<>{content}</>);
  const frame = result.lastFrame() ?? '';
  result.unmount();
  return frame;
}

describe('peer messages on resume', () => {
  it('projects a persisted user message back into a peer row', async () => {
    const { uiHistory } = convertMessagesToHistoryFormats([
      persistedUserMessage(),
    ]);

    expect(uiHistory).toHaveLength(1);
    const frame = await frameOf(uiHistory[0]);
    expect(frame).toContain(NAME);
    expect(frame).toContain(BODY);
    // Neither the envelope nor the model-facing wrapper belongs on screen.
    // 通信用の外枠もモデル向けのラッパーも画面に出さない。
    expect(frame).not.toContain('cross-session-message');
    expect(frame).not.toContain('Another Qwen Code session sent a message');
  });

  /**
   * A message that arrived mid-turn persists as a `queued_command` attachment
   * rather than as a user message, so it resumes through a different branch.
   * Before this existed it fell through to the plain-user case and redrew the
   * raw envelope as though the user had typed it.
   */
  // ターンの途中で届いたメッセージは、ユーザーメッセージの代わりに
  // `queued_command` の添付として保存されるため、再開時に別の分岐を通る。
  // この分岐がないと、通常のユーザーメッセージとして処理され、受信した外枠が
  // ユーザーの入力のように再表示されていた。
  it('projects a persisted queued command back into a peer row', async () => {
    const { uiHistory } = convertMessagesToHistoryFormats([
      persistedQueuedCommand(),
    ]);

    expect(uiHistory).toHaveLength(1);
    const frame = await frameOf(uiHistory[0]);
    expect(frame).toContain(NAME);
    expect(frame).toContain(BODY);
    expect(frame).not.toContain('cross-session-message');
  });

  /**
   * The marker rides the persisted origin. A transcript from a build that never
   * recorded registry membership has no `knownPeer`, and that must not read as
   * a sender nobody had registered — which is what every test above resumes.
   */
  // 印は保存した発生元情報に含まれる。登録状態を記録していなかった版の
  // トランスクリプトには `knownPeer` がないが、送信元が未登録だったという
  // 意味で扱ってはならない。上記のテストはいずれもその形式から再開する。
  it('keeps the unregistered marker, and only where it was recorded', async () => {
    const unregistered = { ...PEER_ORIGIN, knownPeer: false };
    const { uiHistory } = convertMessagesToHistoryFormats([
      {
        type: 'user',
        uuid: 'peer-3',
        isMeta: true,
        // No `body`, so the row has to recover the text from the stored form,
        // which now ends in the extra sentence the model was shown.
        // `body` がないため、行のテキストを保存形式から復元する。
        // 末尾にはモデルに提示した追加の一文が含まれる。
        origin: { ...unregistered, body: undefined },
        message: {
          role: 'user',
          content: wrapTextByOrigin(ENVELOPE, unregistered),
        },
      } as unknown as Message,
      persistedUserMessage(),
    ]);

    expect(uiHistory).toHaveLength(2);
    const marked = await frameOf(uiHistory[0]);
    expect(marked).toContain('(unregistered)');
    expect(marked).toContain(BODY);
    expect(marked).not.toContain('registered Qwen Code session');
    expect(await frameOf(uiHistory[1])).not.toContain('unregistered');
  });

  it('renders the live row and the resumed row identically', async () => {
    // 【補足】ファイル冒頭の説明にある「2 経路の一致」の検証そのもの。ライブ表示と再開表示の
    // 描画結果が文字列として完全一致することを確認する。
    const live = buildPeerMessageHistoryItem({
      text: ENVELOPE,
      origin: PEER_ORIGIN,
    });
    const { uiHistory } = convertMessagesToHistoryFormats([
      persistedUserMessage(),
    ]);

    expect(await frameOf(uiHistory[0])).toBe(await frameOf(live));
  });

  /**
   * The discriminator is `transport`, not `kind`: in-process teammate messages
   * carry `kind: 'peer'` too, and routing them here would break a feature that
   * works today.
   */
  // 判定に使うのは `kind` ではなく `transport`。同一プロセス内のチームメイトの
  // メッセージにも `kind: 'peer'` が付くため、それらをここに振り分けると既存の
  // 動作を壊す。
  it('leaves an in-process teammate message to its own renderer', () => {
    const teammate = {
      type: 'user',
      uuid: 'mate-1',
      isMeta: true,
      origin: { kind: 'peer', from: 'architect', name: 'architect' },
      message: {
        role: 'user',
        content: '<teammate-message teammate_id="architect">hi</teammate-message>',
      },
    } as unknown as Message;

    const { uiHistory } = convertMessagesToHistoryFormats([teammate]);

    // 【補足】ここで 0 件なのは「ピア行として描画しない」ことの確認。チームメイトのメッセージは
    // 別のレンダラーが扱うので、このピア用の変換では拾わない。
    expect(uiHistory).toHaveLength(0);
  });
});
