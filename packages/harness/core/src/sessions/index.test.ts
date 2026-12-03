/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessions モジュールの公開入口（index.ts）のスモークテスト。
// 外部（CLI など harness の利用側）が import する sessionManager / sessionTranscriptStore の
// シングルトンインスタンス、SessionError、設定ルート用ヘルパーが正しく公開されていることを確認する。
// 公開 API の export 漏れや名前変更による破壊的変更を早期に検出するためのテスト。
import { describe, expect, it } from 'vitest';
import {
  SessionError,
  sessionManager,
  sessionTranscriptStore,
  getConfigHomeDir,
  setConfigHomeDir,
} from './index.js';

describe('public surface smoke test', () => {
  // 【補足】sessionManager が使える状態で公開され、セッションの無いディレクトリでは空配列を返すこと。
  // resolves.toEqual は Promise が成功してその値になることを確認する vitest のマッチャー。
  it('exports the sessionManager instance', async () => {
    expect(sessionManager).toBeDefined();
    await expect(sessionManager.list('/tmp')).resolves.toEqual([]);
  });

  // 【補足】transcript ストアのシングルトンが、書き込み口の取得・flush・close を備えていること。
  it('exports the sessionTranscriptStore instance', () => {
    expect(sessionTranscriptStore).toBeDefined();
    expect(typeof sessionTranscriptStore.acquireWriter).toBe('function');
    expect(typeof sessionTranscriptStore.flushAll).toBe('function');
    expect(typeof sessionTranscriptStore.close).toBe('function');
  });

  // 【補足】SessionError がクラスとして公開され、ファクトリメソッドで生成したエラーのコードと instanceof が正しいこと。
  it('exports SessionError', () => {
    const error = SessionError.noSessionsFound();
    expect(error.code).toBe('NO_SESSIONS_FOUND');
    expect(error).toBeInstanceOf(SessionError);
  });

  // 【補足】設定ルートの取得・設定関数も公開されていること（CLI が起動時にルートを差し替えるため【推測】）。
  it('exports config root helpers', () => {
    expect(typeof getConfigHomeDir).toBe('function');
    expect(typeof setConfigHomeDir).toBe('function');
  });
});
