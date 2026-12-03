/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon-git-worktree-guard.ts の createDaemonToolGuard()（デーモンが
// シェル系ツールの実行前に「作業ディレクトリの外で実行しようとしていないか」を判定するガード）が、
// SSH ワークスペース（リモートホスト上のディレクトリで作業するセッション）を正しく扱うかを検証する。
// - SSH セッションの cwd は、ローカルの `<QWEN_HOME>/ssh-workspaces/<URL の SHA-256>/workspace` という
//   空の「アンカー（anchor）」ディレクトリで、隣の connection.json に接続先 URL が書かれている
//   （packages/cli/src/serve/ssh-workspace-store.ts の readSshWorkspace() が検証する）。
// - リモートのパス（/srv/project）はローカルの境界では検証できないので、検証済みアンカーからの呼び出し
//   に限って組み込みガードは許可する。その条件が崩れたときに許可しない（fail closed）ことが重要。
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalToolGuardPrepareRequest } from '@qwen-code/acp-bridge/bridgeOptions';
import { createDaemonToolGuard } from './daemon-git-worktree-guard.js';

describe('daemon tool guard for SSH workspaces', () => {
  // 【補足】root: QWEN_HOME として使う一時ディレクトリ。anchor: SSH セッションの cwd となるアンカー。
  // remote / url: リモート側の作業ディレクトリと、それを指す SSH 接続 URL。
  let root: string;
  let anchor: string;
  const remote = '/srv/project';
  const url = `ssh://dev-host${remote}`;

  // 【補足】本番と同じ配置でアンカーを作る準備処理:
  // 1. 一時ディレクトリを作り、realpath で実パスに正規化する（macOS の /tmp → /private/tmp のような
  //    シンボリックリンクがあるとガードの「シンボリックリンク禁止」チェックに引っかかるため）。
  // 2. vi.stubEnv で環境変数 QWEN_HOME をそこに向け、実際の ~/.qwen を使わせない。
  // 3. `ssh-workspaces/<url の SHA-256 16進>/workspace` を作り、隣に connection.json を書く。
  //    ディレクトリ名のハッシュと connection.json の URL が一致することが「信頼できるアンカー」の条件。
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ssh-guard-')));
    vi.stubEnv('QWEN_HOME', root);
    anchor = path.join(
      root,
      'ssh-workspaces',
      createHash('sha256').update(url).digest('hex'),
      'workspace',
    );
    await mkdir(anchor, { recursive: true });
    await writeFile(
      path.join(anchor, '..', 'connection.json'),
      JSON.stringify({ url }),
    );
  });

  // 【補足】差し替えた環境変数を元に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】ガードに渡すツール呼び出し要求を作るヘルパー。モデルが `directory: /srv/project`
  // （リモートのパス）で `pwd` を実行しようとしている想定。effectiveCwd はデーモンが付与する信頼できる
  // セッションの作業ディレクトリで、既定はアンカー。`as ExternalToolGuardPrepareRequest` は型アサーション
  // （コンパイラに型を伝えるだけで、Java のキャストと違い実行時の検査はしない）。
  function request(cwd = anchor): ExternalToolGuardPrepareRequest {
    return {
      sessionId: 'ssh-session',
      promptId: 'prompt',
      toolCallId: 'shell',
      toolName: 'run_shell_command',
      arguments: { command: 'pwd', directory: remote },
      effectiveCwd: cwd,
    } as ExternalToolGuardPrepareRequest;
  }

  // 【補足】アンカーからの呼び出しならリモートの directory でも許可される一方、同じ要求を普通の
  // ローカルワークスペースから出すと「セッションの作業ディレクトリの外」として拒否されることを確認する。
  // SSH 用の例外が、ローカルセッションの境界チェックを素通りさせる抜け道にならないことの検証。
  it('accepts remote command directories only for a verified SSH session anchor', async () => {
    const guard = createDaemonToolGuard();

    await expect(guard(request())).resolves.toEqual({ allowed: true });
    const local = path.join(root, 'local-workspace');
    await mkdir(local);
    await expect(guard(request(local))).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('outside the session working directory'),
    });
  });

  // 【補足】組み込みガードが SSH 呼び出しを許可しても、外部ガード（管理者が設定するポリシー。ここでは
  // vi.fn() で常に拒否を返すモック）の判定は省略されず、その拒否がそのまま返ることを確認する。
  // モックが同じ要求オブジェクトで呼ばれたことも検査している。
  it('preserves required external guard decisions for remote shell calls', async () => {
    const denial = { allowed: false, reason: 'external policy denied' };
    const externalGuard = vi.fn().mockResolvedValue(denial);
    const guard = createDaemonToolGuard(externalGuard);
    const call = request();

    await expect(guard(call)).resolves.toEqual(denial);
    expect(externalGuard).toHaveBeenCalledWith(call);
  });

  // 【補足】connection.json の URL を別ホストに書き換えると、ディレクトリ名のハッシュと一致しなくなる。
  // そのとき許可ではなく例外（'identity does not match'）になることを確認する。ファイルが改ざんされた
  // アンカーをリモート扱いして境界チェックを回避されるのを防ぐための検証。
  it('fails closed when the SSH descriptor does not match the trusted anchor', async () => {
    await writeFile(
      path.join(anchor, '..', 'connection.json'),
      JSON.stringify({ url: 'ssh://other-host/srv/project' }),
    );
    await expect(createDaemonToolGuard()(request())).rejects.toThrow(
      'identity does not match',
    );
  });
});
