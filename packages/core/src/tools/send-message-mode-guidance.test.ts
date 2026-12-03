/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: send_message ツール（send-message.ts の SendMessageTool）が、
// 宛先に届かなかったときに返す「なぜ別セッション（ピア）へのメッセージ送信が無効なのか」の説明文を検証する。
// 説明文の組み立ては packages/core/src/ipc/peer-messaging-guidance.ts にある。
// 状況は 2 通り:
//   - セーフモード（--safe-mode / QWEN_CODE_SAFE_MODE）で起動している → そのフラグが原因だと説明する
//   - 通常モードだがこのセッションがピア用の受信箱（inbox）を公開していない → 「無効な設定がある」と
//     でっち上げず、受信箱が無いことだけを伝える
// モデルが誤った原因を信じて無駄な設定変更を試みないよう、文言の正確さをテストで固定している。
import { describe, expect, it, vi } from 'vitest';
import { SendMessageTool } from './send-message.js';
import { BackgroundTaskRegistry } from '../agents/background-tasks.js';
import { SHARED_RECORD_SLOT } from '../services/session-registry.js';
import type { Config } from '../config/config.js';

// 【補足】ピア送信は常に「無効（disabled）」を返すようモック化する。これにより、ツールは
// ピア送信を諦めてチームメイト宛て（またはチーム無し）の経路に進み、最終的に「届かない」エラーになる。
vi.mock('../ipc/peer-send.js', () => ({
  sendToPeer: vi.fn(async () => ({ kind: 'disabled' })),
}));

const settingExplanation = 'this session publishes no peer inbox address';

// 【補足】テスト用の最小 Config。mode === 'safe-mode' のとき isSafeMode() が true になる。
// hasTeam が true なら、メンバー alice だけのチームを持ち、sendMessage は「docs-cd が見つからない」で失敗する。
// false ならチームマネージャー自体が null（チーム無し）。`as unknown as Config` は、Config クラスの
// 全メソッドを実装しない偽オブジェクトを型チェックを通して渡すための二段キャスト。
function makeConfig(mode: string, hasTeam: boolean): Config {
  return {
    getTeamManager: () =>
      hasTeam
        ? {
            getTeamFile: () => ({ members: [{ name: 'alice' }] }),
            sendMessage: vi
              .fn()
              .mockRejectedValue(new Error('Teammate "docs-cd" not found.')),
          }
        : null,
    getBackgroundTaskRegistry: () => new BackgroundTaskRegistry(),
    getApprovalMode: () => 'default',
    getSessionRegistrySlot: () => SHARED_RECORD_SLOT,
    getToolRegistry: () => ({ getAllToolNames: () => [] }),
    isSafeMode: () => mode === 'safe-mode',
  } as unknown as Config;
}

// 【補足】describe.each でチーム有り/無しの両方について同じテスト群を実行する。
describe.each([false, true])(
  'disabled peer messaging with team=%s',
  (hasTeam) => {
    // 【補足】セーフモード時: エラーとなり、説明文に --safe-mode フラグ、環境変数 QWEN_CODE_SAFE_MODE、
    // 「agents.crossSessionMessaging もオフかもしれない」という補足が含まれ、通常モード用の
    // 「受信箱を公開していない」説明は含まれない。チーム経路の失敗理由（not found / No active team）も併記される。
    it.each(['safe-mode'])(
      'explains %s suppression when the target cannot be reached',
      async (mode) => {
        const result = await new SendMessageTool(makeConfig(mode, hasTeam))
          .build({ to: 'docs-cd', message: 'hello' })
          .execute(new AbortController().signal);
        expect(result.error).toBeDefined();
        expect(result.llmContent).toContain(`--${mode}`);
        expect(result.llmContent).toContain('QWEN_CODE_SAFE_MODE');
        expect(result.llmContent).toContain(
          'agents.crossSessionMessaging may also be off',
        );
        expect(result.llmContent).not.toContain(settingExplanation);
        expect(result.llmContent).toContain(
          hasTeam ? 'Teammate "docs-cd" not found.' : 'No active team',
        );
      },
    );

    // 【補足】通常モード時: 「受信箱を公開していない」とだけ説明し、
    // 実際にはオフになっていない設定やフラグ（crossSessionMessaging is off, --safe-mode, --bare など）を
    // 原因として挙げない（＝存在しない無効化設定をでっち上げない）ことを確認する。
    it('reports the absent inbox without inventing a disabled setting', async () => {
      const result = await new SendMessageTool(makeConfig('normal', hasTeam))
        .build({ to: 'docs-cd', message: 'hello' })
        .execute(new AbortController().signal);
      expect(result.error).toBeDefined();
      expect(result.llmContent).toContain(settingExplanation);
      expect(result.llmContent).not.toContain(
        'agents.crossSessionMessaging is off',
      );
      expect(result.llmContent).not.toContain('inbox did not start');
      expect(result.llmContent).not.toContain('no peer inbox is bound');
      expect(result.llmContent).not.toContain('--safe-mode');
      expect(result.llmContent).not.toContain('--bare');
    });
  },
);
