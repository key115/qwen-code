/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PairingStore } from '@qwen-code/channel-base';
import type { CreatePairingRequestResult } from '@qwen-code/channel-base';
import { pairingListCommand, pairingApproveCommand } from './pairing.js';

// 【補足】このファイルの役割: pairing.ts の `qwen channel pairing list` / `pairing approve` コマンドの結合テスト。
// ペアリング（pairing）とは、未登録のユーザーやグループがボットに話しかけたときに承認コードを発行し、
// 運用者が CLI でそのコードを承認して利用を許可する仕組み。実際の PairingStore（@qwen-code/channel-base）を
// 一時ディレクトリの QWEN_HOME 上で使い、--cwd で指定したワークスペースのストアだけを操作することを検証する。
// 出力関数（stdioHelpers）だけをモックにして、表示内容を呼び出し履歴から読み取る。

// 【補足】標準出力・標準エラーへの書き込み関数をモック関数に置き換える。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
}));

import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】pairingListCommand.handler の第 1 引数の型を取り出す型計算。
// `extends infer T ? T : never` は条件型で型を変数 T に束縛して取り出す書き方（ここでは実質そのまま返している）。
type ListArgs = Parameters<
  NonNullable<typeof pairingListCommand.handler>
>[0] extends infer T
  ? T
  : never;

// The CLI must address the same workspace-scoped store the channel worker
// uses (#7017): `--cwd` selects the scope, and two workspaces sharing a
// channel name never see each other's requests through the CLI.
// CLI もチャネルワーカーと同じワークスペース単位のストアを参照する（#7017）。
// --cwd で対象を決め、同じチャネル名を使う2つのワークスペースでも相手の要求を CLI から見られないようにする。
describe('channel pairing CLI (--cwd scoping)', () => {
  let qwenHome: string;
  let wsA: string;
  let wsB: string;
  const originalQwenHome = process.env['QWEN_HOME'];

  // 【補足】テストごとに一時的な QWEN_HOME（ストアの保存先）と 2 つのワークスペース A/B を作る。
  // afterEach で環境変数を元に戻し、一時ディレクトリを削除する。
  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pairing-cli-'));
    process.env['QWEN_HOME'] = qwenHome;
    wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-a-'));
    wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-b-'));
    vi.mocked(writeStdoutLine).mockClear();
    vi.mocked(writeStderrLine).mockClear();
  });

  afterEach(() => {
    if (originalQwenHome !== undefined) {
      process.env['QWEN_HOME'] = originalQwenHome;
    } else {
      delete process.env['QWEN_HOME'];
    }
    for (const dir of [qwenHome, wsA, wsB]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】createRequest の結果は「コード発行」か「拒否（rejected）」のユニオン型。
  // `'code' in result` は in 演算子による型ガード（type guard）で、真ならコード側の型に絞り込まれる。
  function codeOf(result: CreatePairingRequestResult): string {
    if ('code' in result) return result.code;
    throw new Error(
      `expected a pairing code, got rejection "${result.rejected}"`,
    );
  }

  // 【補足】writeStdoutLine モックに渡された全行を改行で連結して返す。
  const stdoutText = () =>
    vi
      .mocked(writeStdoutLine)
      .mock.calls.map((call) => String(call[0]))
      .join('\n');

  // 【補足】同じチャネル名 support-bot の要求をワークスペース A と B に作り、--cwd A では A の要求だけが表示されることを検証する。
  it('lists only the requests of the workspace given via --cwd', () => {
    // Seed through the same PairingStore call the channel worker makes.
    // チャネルワーカーが使うものと同じ PairingStore の呼び出しで初期データを用意する。
    new PairingStore('support-bot', wsA).createRequest('user-alice', 'Alice');
    new PairingStore('support-bot', wsB).createRequest('user-bob', 'Bob');

    pairingListCommand.handler!({
      name: 'support-bot',
      cwd: wsA,
      _: [],
      $0: '',
    } as unknown as ListArgs);

    const out = stdoutText();
    expect(out).toContain('Alice');
    expect(out).not.toContain('Bob');
  });

  // 【補足】他のワークスペースにだけ要求がある場合、「このワークスペースには保留中の要求がない」という
  // ワークスペースを意識した案内を表示することを検証する（別ワークスペースを見ている可能性に気付けるように）。
  it('prints the workspace-aware hint when the scoped store is empty', () => {
    new PairingStore('support-bot', wsB).createRequest('user-bob', 'Bob');

    pairingListCommand.handler!({
      name: 'support-bot',
      cwd: wsA,
      _: [],
      $0: '',
    } as unknown as ListArgs);

    expect(stdoutText()).toContain(
      'No pending pairing requests in this workspace',
    );
  });

  // 【補足】承認は --cwd のワークスペースのストアだけに反映され、もう一方のワークスペースでは未承認のままであることを検証する。
  it('approve acts on the --cwd workspace and leaves the other untouched', () => {
    const storeA = new PairingStore('support-bot', wsA);
    const code = codeOf(storeA.createRequest('user-alice', 'Alice'));
    new PairingStore('support-bot', wsB).createRequest('user-bob', 'Bob');

    pairingApproveCommand.handler!({
      name: 'support-bot',
      code,
      cwd: wsA,
      _: [],
      $0: '',
    } as unknown as Parameters<
      NonNullable<typeof pairingApproveCommand.handler>
    >[0]);

    expect(new PairingStore('support-bot', wsA).isApproved('user-alice')).toBe(
      true,
    );
    expect(new PairingStore('support-bot', wsB).isApproved('user-alice')).toBe(
      false,
    );
  });

  // 【補足】グループの利用要求は「グループ名・要求者」の形式で表示され、承認するとグループ自体が承認される
  // （要求者個人は承認されない）ことを検証する。
  it('lists and approves a group request as a group', () => {
    const store = new PairingStore('support-bot', wsA);
    const code = codeOf(
      store.createGroupRequest(
        'group-1',
        'Release Team',
        'user-alice',
        'Alice',
      ),
    );

    pairingListCommand.handler!({
      name: 'support-bot',
      cwd: wsA,
      _: [],
      $0: '',
    } as unknown as ListArgs);
    expect(stdoutText()).toContain('Group: Release Team (group-1)');
    expect(stdoutText()).toContain('Requested by: Alice (user-alice)');

    pairingApproveCommand.handler!({
      name: 'support-bot',
      code,
      cwd: wsA,
      _: [],
      $0: '',
    } as unknown as Parameters<
      NonNullable<typeof pairingApproveCommand.handler>
    >[0]);

    expect(store.isGroupApproved('group-1')).toBe(true);
    expect(store.isApproved('user-alice')).toBe(false);
    expect(stdoutText()).toContain('Approved: group Release Team (group-1)');
  });

  // 【補足】ワークスペース B で発行されたコードを --cwd A で承認しようとすると失敗（process.exit(1)）し、
  // B 側の要求も承認されないことを検証する。process.exit は実際に終了しないようモックにしている。
  it('approve with a code from another workspace fails with the scoped error', () => {
    const codeB = codeOf(
      new PairingStore('support-bot', wsB).createRequest('user-bob', 'Bob'),
    );
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);

    try {
      pairingApproveCommand.handler!({
        name: 'support-bot',
        code: codeB,
        cwd: wsA,
        _: [],
        $0: '',
      } as unknown as Parameters<
        NonNullable<typeof pairingApproveCommand.handler>
      >[0]);

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(new PairingStore('support-bot', wsB).isApproved('user-bob')).toBe(
        false,
      );
    } finally {
      exitSpy.mockRestore();
    }
  });
});
