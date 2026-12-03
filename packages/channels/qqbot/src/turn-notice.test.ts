/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QQ チャネル（QQChannel.ts）における「ターン通知（turn notice）」の配信テスト。
// ターン通知とは、エージェントブリッジ（ChannelAgentBridge）がモデル応答とは別に出す注意書きで、
// 例えば「/skill トークンが多すぎたので先頭 5 個だけ読み込んだ」といったもの。ブリッジは
// 'turnNotice' イベントで通知を送りつつ、prompt() の戻り値にも `${通知}\n\n${本文}` の形で同じ通知を含める。
// QQChannel はストリーミングで届いた本文チャンク（'textChunk'）をバッファし、2 秒の無音（IDLE_FLUSH_MS）で
// フラッシュ送信するため、通知と本文が「二重送信」や「欠落」を起こしやすい。このテストは、
// いくつかの配信タイミング（mode）×通知の有無（overflow）の組み合わせで、通知も本文も
// ちょうど 1 回だけ QQ に送られることを検証する。共通ロジックは packages/channels/base/src/ChannelBase.ts。
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAgentBridge, Envelope } from '@qwen-code/channel-base';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock() のファクトリは
// ファイル先頭に巻き上げ（hoist）されて実行されるため、普通の const を参照すると未初期化になる。
// sendQQMessage は QQ へのメッセージ送信 API のモックで、後から送信内容を検査する。
const { sendQQMessage } = vi.hoisted(() => ({ sendQQMessage: vi.fn() }));

// 【補足】外部依存のモック:
// - ./api.js: 実際の QQ API 通信を行わず、送信は sendQQMessage に記録される。
// - ./accounts.js: 保存済み認証情報なし（ファイルに書かない）。
// - ./login.js: QR コードログインを無効化。
// - node:fs: 永続化処理が実ファイルを読み書きしないよう、存在確認・書き込み系を空実装にする。
vi.mock('./api.js', () => ({
  sendQQMessage,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: vi.fn(),
  fetchGatewayUrl: vi.fn(),
}));
vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-qq-turn-notice-creds.json',
  loadCredentials: () => null,
  saveCredentials: vi.fn(),
}));
vi.mock('./login.js', () => ({ qrCodeLogin: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
}));

// 【補足】モック登録後に QQChannel を動的 import する（トップレベル await。ESM ならではの書き方）。
// これにより QQChannel.ts が読み込む api.js 等がモック版に置き換わる。
const { QQChannel } = await import('./QQChannel.js');

// 【補足】protected な handleInbound()（受信メッセージ処理の入口）をテストから呼べるよう公開するサブクラス。
class TestChannel extends QQChannel {
  receive(envelope: Envelope): Promise<void> {
    return this.handleInbound(envelope);
  }
}

describe('QQ turn notice delivery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest に相当）。各 mode の意味:
  //   - buffered: 本文チャンクがバッファに残ったままターンが終わる（最後にまとめて送信）
  //   - flushed: ターン途中で 2 秒経過し、本文が先にフラッシュ送信済み
  //   - boundary: 'responseBoundary'（ツール呼び出し等で本文が一区切り）の後に最終応答が続く
  //   - deferred: 直前のリクエストの送信がまだ完了していない（Promise 未解決）状態で次のターンが始まる
  // overflow=true のときはブリッジがターン通知を出す（/skill トークンが 6 個で上限 5 個を超えた想定）。
  // `as const` は配列をリテラル型の読み取り専用タプルとして扱わせ、mode の型を 'buffered' | ... に絞る。
  it.each([
    ['buffered', true],
    ['flushed', true],
    ['boundary', true],
    ['deferred', true],
    ['buffered', false],
    ['flushed', false],
    ['boundary', false],
    ['deferred', false],
  ] as const)(
    'delivers text once (%s, overflow=%s)',
    async (mode, overflow) => {
      // 【補足】偽タイマーで 2 秒のアイドルフラッシュを実時間を待たずに進められるようにする。
      vi.useFakeTimers();
      sendQQMessage.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => '',
      });
      // 【補足】deferred モードでは、最初の送信だけ「手動で解決するまで終わらない Promise」を返す。
      // resolvePreviousSend() を呼ぶまで前ターンの送信が保留され、送信の重なりを再現できる。
      let resolvePreviousSend: (() => void) | undefined;
      if (mode === 'deferred') {
        sendQQMessage.mockReturnValueOnce(
          new Promise((resolve) => {
            resolvePreviousSend = () =>
              resolve({ ok: true, status: 200, text: async () => '' });
          }),
        );
      }
      const notice =
        'Only the first 5 skills were loaded. Additional /skill tokens were treated as prompt text.';
      const body = 'MODEL_RESPONSE';
      // 【補足】偽のエージェントブリッジ。EventEmitter に newSession()/prompt() を足したもの。
      // prompt() は実際のブリッジと同様に、イベント（turnNotice → textChunk → 必要なら responseBoundary）を
      // 発火してから、通知付きの最終テキストを戻り値として返す。チャネル側はイベントと戻り値の両方で
      // 同じ内容を受け取るので、重複を除いて 1 回だけ送れるかが検証の焦点。
      const bridge = Object.assign(new EventEmitter(), {
        newSession: vi.fn().mockResolvedValue('s1'),
        prompt: vi.fn(async () => {
          if (overflow) bridge.emit('turnNotice', 's1', notice);
          bridge.emit('textChunk', 's1', body);
          if (mode === 'flushed') await vi.advanceTimersByTimeAsync(2_000);
          if (mode === 'boundary' || mode === 'deferred') {
            bridge.emit('responseBoundary', 's1');
            bridge.emit('textChunk', 's1', 'FINAL_RESPONSE');
          }
          const result =
            mode === 'boundary' || mode === 'deferred'
              ? 'FINAL_RESPONSE'
              : body;
          return overflow ? `${notice}\n\n${result}` : result;
        }),
      });
      const channel = new TestChannel(
        'test-bot',
        {
          type: 'qq',
          token: '',
          senderPolicy: 'open',
          allowedUsers: [],
          sessionScope: 'user',
          cwd: '/tmp',
          groupPolicy: 'disabled',
          dmPolicy: 'open',
          groups: {},
          appID: 'test-app',
          appSecret: 'test-secret',
        },
        bridge as unknown as ChannelAgentBridge,
        { registerBridgeEvents: false },
      );
      // 【補足】registerBridgeEvents: false で、チャネルがブリッジのイベントを常時購読しないようにしている
      // （prompt 実行中だけの購読で動きを確認するため【推測】）。
      // 以下は private フィールドを直接書き換えて、アクセストークン取得と c2c（1 対 1 チャット）判定を省略する。
      // `as unknown as {...}` は型を強制変換するテスト用の抜け道（Java のリフレクションに近い用途）。
      const raw = channel as unknown as {
        accessToken: string;
        tokenExpiresAt: number;
        chatTypeMap: Map<string, string>;
      };
      raw.accessToken = 'test-token';
      raw.tokenExpiresAt = Date.now() + 3_600_000;
      raw.chatTypeMap.set('chat1', 'c2c');

      // 【補足】deferred モードの前段: 先に別のリクエスト（previous request）を 1 ターン処理させる。
      // その応答の最初の送信は上で保留させているため、本題のターンが始まる時点で前ターンの送信が未完了になる。
      if (mode === 'deferred') {
        bridge.prompt.mockImplementationOnce(async () => {
          bridge.emit('textChunk', 's1', 'PREVIOUS_RESPONSE');
          await vi.advanceTimersByTimeAsync(2_000);
          bridge.emit('textChunk', 's1', 'PREVIOUS_RESIDUAL');
          return 'PREVIOUS_RESPONSEPREVIOUS_RESIDUAL';
        });
        await channel.receive({
          channelName: 'test-bot',
          senderId: 'user1',
          senderName: 'Test user',
          chatId: 'chat1',
          messageId: 'previous-message',
          text: 'previous request',
          isGroup: false,
          isMentioned: false,
          isReplyToBot: false,
        });
      }

      // 【補足】本題のメッセージ。overflow 時は /skill トークンを 6 個並べて上限（5 個）超過の状況を作る。
      await channel.receive({
        channelName: 'test-bot',
        senderId: 'user1',
        senderName: 'Test user',
        chatId: 'chat1',
        messageId: 'message1',
        text: overflow
          ? '/one /two /three /four /five /six request'
          : '/one /two /three /four /five request',
        isGroup: false,
        isMentioned: false,
        isReplyToBot: false,
      });

      // 【補足】保留していた前ターンの送信を完了させ、残りのフラッシュも走らせる。
      if (resolvePreviousSend) {
        resolvePreviousSend();
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(bridge.prompt).toHaveBeenCalledTimes(mode === 'deferred' ? 2 : 1);
      // 【補足】sendQQMessage の第 4 引数（送信ペイロード）から本文（markdown.content または content）を集めて連結する。
      // その後 `text.split(X)` の要素数で出現回数を数える: 要素数 2 ＝ X がちょうど 1 回現れた、1 ＝ 0 回。
      // 本文・最終応答・前ターン応答は必ず 1 回、通知は overflow のときだけ 1 回（それ以外は 0 回）であることを確認する。
      const delivered = sendQQMessage.mock.calls
        .map((call) => {
          const payload = call[3] as {
            markdown?: { content: string };
            content?: string;
          };
          return payload.markdown?.content ?? payload.content ?? '';
        })
        .join('\n');
      expect(delivered.split(body)).toHaveLength(2);
      if (mode === 'boundary' || mode === 'deferred') {
        expect(delivered.split('FINAL_RESPONSE')).toHaveLength(2);
      }
      if (mode === 'deferred') {
        expect(delivered.split('PREVIOUS_RESPONSE')).toHaveLength(2);
        expect(delivered.split('PREVIOUS_RESIDUAL')).toHaveLength(2);
      }
      expect(delivered.split(notice), delivered).toHaveLength(overflow ? 2 : 1);
    },
  );
});
