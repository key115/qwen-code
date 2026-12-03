/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLogger } from '../utils/runLogger.js';
import { SessionStateStore } from './session-state-store.js';
import {
  getLegacyWorktreeState,
  projectLegacyWorktreeState,
  resolveSessionWorktreeState,
} from './legacyWorktreeSessionState.js';

// 【補足】このファイルの役割: legacyWorktreeSessionState.ts の単体テスト。
// 旧バージョンはワークツリー（git worktree）セッションの状態を SessionStateStore の
// 'worktreeSession' セグメント（本体の会話ログとは別ファイル＝サイドカー sidecar）に保存していた。
// 新バージョンは会話ログ JSONL の 'worktree-state' レコードに保存する。
// ここでは「旧サイドカーを互換のために読み取るだけ」の関数群を検証する:
//   - getLegacyWorktreeState(): サイドカーを読み、形の検証・復号失敗時の扱いを決める
//   - projectLegacyWorktreeState(): 旧形式を新しい TranscriptWorktreeSession 形式へ変換（投影）する
//   - resolveSessionWorktreeState(): JSONL に状態があればそれを優先し、無い古いセッションだけサイドカーを使う
// 呼び出し元は packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts（セッション再開）や
// packages/harness/cli/src/utils/sessionTranscriptDeletion.ts（セッション削除）など。

describe('legacyWorktreeSessionState', () => {
  let tempDir: string;
  let store: SessionStateStore;

  // 【補足】一時ディレクトリを configHomeDir にした SessionStateStore を毎回作り、
  // 実ファイルを読み書きして検証する（ユーザーのホームディレクトリは汚さない）。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-legacy-wt-'));
    store = new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-legacy',
      configHomeDir: tempDir,
    });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('returns null when the historical sidecar does not exist', async () => {
    await expect(getLegacyWorktreeState(store)).resolves.toBeNull();
  });

  // 【補足】sessionId が数値 42 など形が不正なサイドカーは、「ワークツリー無しの普通のセッション」とみなさず
  // 例外にする。誤って普通扱いすると、ワークツリーの後片付け判断などを誤るため。
  it('rejects a malformed historical sidecar instead of treating it as ordinary', async () => {
    await store.setSegment(
      'worktreeSession',
      {
        originalCwd: '/workspace/demo',
        worktreePath: '/workspace/demo/.qwen/worktrees/feature',
        worktreeName: 'feature',
        lifecycle: 'owner',
        sessionId: 42,
      },
      { encrypted: false },
    );

    await expect(getLegacyWorktreeState(store)).rejects.toThrow(
      /legacy worktree state/i,
    );
  });

  // 【補足】投影結果に worktreeCwd を勝手に作らないことを確認する。
  // worktreeCwd（ワークツリー内の作業ディレクトリ）は復元処理側で統一的に導出する設計のため。
  it('reads and projects the historical sidecar without inventing worktreeCwd', async () => {
    await store.setSegment(
      'worktreeSession',
      {
        originalCwd: '/workspace/demo/apps/desktop',
        worktreePath: '/workspace/demo/.qwen/worktrees/feature',
        worktreeName: 'feature',
        lifecycle: 'owner',
        sessionId: 'session-legacy',
      },
      { encrypted: false },
    );

    const persisted = await getLegacyWorktreeState(store);

    expect(persisted).not.toBeNull();
    expect(projectLegacyWorktreeState(persisted!)).toEqual({
      originalCwd: '/workspace/demo/apps/desktop',
      worktreePath: '/workspace/demo/.qwen/worktrees/feature',
      worktreeName: 'feature',
      sessionId: 'session-legacy',
      lifecycle: 'owner',
    });
    expect(projectLegacyWorktreeState(persisted!)).not.toHaveProperty(
      'worktreeCwd',
    );
  });

  // 【補足】プロジェクトのパスが変わる（alpha → beta）と、暗号化されたセグメント 's0' は復号できなくなる
  // 【推測】（暗号鍵がプロジェクトパス等に依存するため）。その状態でも、平文（encrypted: false）で
  // 保存されたワークツリーのサイドカーは問題なく復元できることを確認する。
  // 手順: 1) alpha 側で s0（暗号化）とサイドカー（平文）を保存 2) 状態ファイルを beta 側へコピー
  // 3) s0 の読み取りは失敗することを確認 4) 空の JSONL を用意して resolveSessionWorktreeState を呼ぶ。
  it('restores a plaintext sidecar when an unrelated encrypted segment cannot be decrypted after a project path change', async () => {
    const sourceStore = new SessionStateStore({
      projectRoot: '/workspace/alpha/demo',
      sessionId: 'session-legacy',
      configHomeDir: tempDir,
    });
    await sourceStore.setSegment('s0', { inputTokens: 42 });
    await sourceStore.setSegment(
      'worktreeSession',
      {
        originalCwd: '/workspace/demo',
        worktreePath: '/workspace/demo/.qwen/worktrees/feature',
        worktreeName: 'feature',
        lifecycle: 'owner',
        sessionId: 'session-legacy',
      },
      { encrypted: false },
    );

    const resumedStore = new SessionStateStore({
      projectRoot: '/workspace/beta/demo',
      sessionId: 'session-legacy',
      configHomeDir: tempDir,
    });
    await fs.mkdir(path.dirname(resumedStore.getSessionStatePath()), {
      recursive: true,
    });
    await fs.copyFile(
      sourceStore.getSessionStatePath(),
      resumedStore.getSessionStatePath(),
    );
    await expect(resumedStore.getSegment('s0')).rejects.toThrow(
      /failed to read session state record/i,
    );

    const sessionPath = path.join(tempDir, 'session-legacy.jsonl');
    await fs.writeFile(sessionPath, '');

    await expect(
      resolveSessionWorktreeState(
        sessionPath,
        'session-legacy',
        resumedStore,
      ),
    ).resolves.toEqual({
      originalCwd: '/workspace/demo',
      worktreePath: '/workspace/demo/.qwen/worktrees/feature',
      worktreeName: 'feature',
      sessionId: 'session-legacy',
      lifecycle: 'owner',
    });
  });

  // 【補足】サイドカー自体が暗号化されていて復号（認証タグ検証）に失敗した場合は、
  // セッション再開を止めないよう null 扱いにして警告ログだけ出すことを確認する。
  // runLogger.warn は spyOn + mockImplementation で黙らせつつ、呼ばれたかを検証している。
  // （削除処理では failOnDecryptionError オプションで逆に例外にする。ここではデフォルト動作のみ確認）
  it('ignores an optional legacy sidecar when only its ciphertext authentication fails', async () => {
    const sourceStore = new SessionStateStore({
      projectRoot: '/workspace/alpha/demo',
      sessionId: 'session-legacy',
      configHomeDir: tempDir,
    });
    await sourceStore.setSegment('worktreeSession', {
      originalCwd: '/workspace/demo',
      worktreePath: '/workspace/demo/.qwen/worktrees/feature',
      worktreeName: 'feature',
      lifecycle: 'owner',
      sessionId: 'session-legacy',
    });

    const resumedStore = new SessionStateStore({
      projectRoot: '/workspace/beta/demo',
      sessionId: 'session-legacy',
      configHomeDir: tempDir,
    });
    await fs.mkdir(path.dirname(resumedStore.getSessionStatePath()), {
      recursive: true,
    });
    await fs.copyFile(
      sourceStore.getSessionStatePath(),
      resumedStore.getSessionStatePath(),
    );
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

    try {
      await expect(getLegacyWorktreeState(resumedStore)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('failed to decrypt legacy worktree sidecar'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  // 【補足】it.each で同じテストをパラメータ違いで 2 回実行する（JUnit の @ParameterizedTest 相当）。
  // 状態ファイル内の暗号化レコードの nonce（'n'）や認証タグ（'t'）を空文字に壊した場合は、
  // 「復号失敗＝無視してよい」ではなく形式不正として例外にすることを確認する。
  // as const はタプルの各要素をリテラル型に固定し、型推論を厳密にするための指定。
  it.each([
    ['nonce', 'n'],
    ['authentication tag', 't'],
  ] as const)(
    'rejects a legacy sidecar with an unsupported encrypted %s format',
    async (_label, field) => {
      await store.setSegment('worktreeSession', {
        originalCwd: '/workspace/demo',
        worktreePath: '/workspace/demo/.qwen/worktrees/feature',
        worktreeName: 'feature',
        lifecycle: 'owner',
        sessionId: 'session-legacy',
      });
      const statePath = store.getSessionStatePath();
      const stateFile = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
        items: Record<string, Record<string, string>>;
      };
      stateFile.items['worktreeSession']![field] = '';
      await fs.writeFile(statePath, JSON.stringify(stateFile));

      await expect(getLegacyWorktreeState(store)).rejects.toThrow();
    },
  );

  // 【補足】JSONL とサイドカーの優先順位の確認。サイドカーには常に 'legacy' を保存しておき、
  // - missing: JSONL に worktree-state が無い → サイドカー（legacy / owner）を使う
  // - ordinary: JSONL に worktreeSession: null（ワークツリー無しと明示）→ null を返しサイドカーは無視
  // - worktree: JSONL にワークツリー状態あり → JSONL 側（current / attached）を使う
  it.each(['missing', 'ordinary', 'worktree'] as const)(
    'uses the sidecar only when JSONL state is absent: %s',
    async (kind) => {
      const legacy = {
        originalCwd: '/workspace/demo',
        worktreePath: '/workspace/demo/.qwen/worktrees/legacy',
        worktreeName: 'legacy',
        sessionId: 'session-legacy',
        lifecycle: 'owner' as const,
      };
      await store.setSegment('worktreeSession', legacy, { encrypted: false });
      const current = {
        ...legacy,
        worktreeName: 'current',
        lifecycle: 'attached' as const,
      };
      const sessionPath = path.join(tempDir, 'session-legacy.jsonl');
      await fs.writeFile(
        sessionPath,
        kind === 'missing'
          ? ''
          : JSON.stringify({
              type: 'worktree-state',
              sessionId: 'session-legacy',
              worktreeSession: kind === 'ordinary' ? null : current,
            }) + '\n',
      );

      const state = await resolveSessionWorktreeState(
        sessionPath,
        'session-legacy',
        store,
      );
      if (kind === 'ordinary') {
        expect(state).toBeNull();
      } else {
        expect(state).toMatchObject({
          worktreeName: kind === 'missing' ? 'legacy' : 'current',
          lifecycle: kind === 'missing' ? 'owner' : 'attached',
        });
      }
    },
  );
});
