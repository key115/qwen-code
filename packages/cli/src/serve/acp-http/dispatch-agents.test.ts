/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core';
import { AcpDispatcher } from './dispatch.js';
import { RPC } from './json-rpc.js';

// 【補足】このファイルの役割: AcpDispatcher（serve/acp-http/dispatch.ts。ACP over HTTP/WS で届く JSON-RPC 要求を
// 処理する振り分け役）のうち、ワークスペースのサブエージェント定義を作成/更新する
// `_qwen/workspace/agents/create|update` が、デーモンでは未対応の executionBackend 指定を拒否することを検証する。
// 拒否はファイルシステムを書き換える前に行われなければならない（中途半端なエージェント定義ファイルを残さないため）。

describe('ACP HTTP agent backend rejection', () => {
  let directory: string;
  // 【補足】各テストで一時ディレクトリを作り、Storage のグローバル/ランタイム用ディレクトリをそこへ差し替える
  // （vi.spyOn(...).mockReturnValue で静的メソッドの戻り値を偽装）。本物のホームディレクトリを汚さないため。
  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qwen-acp-agent-backend-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      join(directory, 'global'),
    );
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(
      join(directory, 'runtime'),
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  // 【補足】AcpDispatcher を最小限の依存で組み立てる。コンストラクタ引数が多いため、
  // `ConstructorParameters<typeof AcpDispatcher>`（コンストラクタの引数型のタプル）で各引数の型を取り出し、
  // 使わない依存は空オブジェクトを型キャストして渡している。
  // trusted でワークスペースの信頼状態を切り替え、assertOpen（書き込み前の「受付中か」確認）が呼ばれた回数も検証できるようにする。
  // connection はループバック接続の偽物で、応答は sendConn モックに記録される。
  function setup(trusted = true) {
    type Dependencies = ConstructorParameters<typeof AcpDispatcher>;
    const publishWorkspaceEvent = vi.fn();
    const assertOpen = vi.fn();
    const dispatcher = new AcpDispatcher(
      { publishWorkspaceEvent } as unknown as Dependencies[0],
      directory,
      () => ({}),
      {} as Dependencies[3],
      {} as Dependencies[4],
      {} as Dependencies[5],
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      () => trusted,
      () => assertOpen,
    );
    const sendConn = vi.fn();
    const connection = {
      fromLoopback: true,
      sendConn,
    } as unknown as Parameters<AcpDispatcher['handle']>[0];
    return {
      dispatcher,
      connection,
      sendConn,
      publishWorkspaceEvent,
      assertOpen,
    };
  }

  // 【補足】executionBackend に 'container' / 'local' / null のいずれを指定しても（キーが存在するだけで）、
  // create と update の両方が INVALID_PARAMS で拒否され、既存のエージェント定義ファイルが変更されず、
  // 新しいファイルも作られず、ワークスペースイベントも発行されないことを確認する。
  // assertOpen が 2 回呼ばれている＝拒否は受付確認の後、ファイル書き込みの前に行われている。
  it.each(['container', 'local', null])(
    'rejects create and mixed update with executionBackend=%j before filesystem mutation',
    async (executionBackend) => {
      const {
        dispatcher,
        connection,
        sendConn,
        publishWorkspaceEvent,
        assertOpen,
      } = setup();
      const agentsDir = join(directory, '.qwen', 'agents');
      await fs.mkdir(agentsDir, { recursive: true });
      const file = join(agentsDir, 'existing-agent.md');
      const original =
        '---\nname: existing-agent\ndescription: Original\n---\nComplete the requested task.\n';
      await fs.writeFile(file, original);
      for (const action of ['create', 'update']) {
        await dispatcher.handle(connection, {
          jsonrpc: '2.0',
          id: action,
          method: `_qwen/workspace/agents/${action}`,
          params: {
            scope: 'workspace',
            name: 'new-agent',
            agentType: 'existing-agent',
            description: 'Changed',
            systemPrompt: 'Complete the requested task.',
            executionBackend,
          },
        });
        expect(sendConn).toHaveBeenLastCalledWith({
          jsonrpc: '2.0',
          id: action,
          error: {
            code: RPC.INVALID_PARAMS,
            message: 'Daemon agents do not support executionBackend.',
          },
        });
      }
      expect(assertOpen).toHaveBeenCalledTimes(2);
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
      expect(await fs.readdir(agentsDir)).toEqual(['existing-agent.md']);
      expect(await fs.readFile(file, 'utf8')).toBe(original);
    },
  );

  // 【補足】ワークスペースが信頼されていない場合は、executionBackend の検査より先に「信頼されていない」エラー（-32003）を返すこと。
  // 検査の順序を固定し、信頼されていないワークスペースには内容に関する情報を返さないことを保証する。
  it('keeps the workspace trust refusal before the backend declaration guard', async () => {
    const { dispatcher, connection, sendConn, publishWorkspaceEvent } =
      setup(false);
    await dispatcher.handle(connection, {
      jsonrpc: '2.0',
      id: 1,
      method: '_qwen/workspace/agents/create',
      params: { executionBackend: 'container' },
    });
    expect(sendConn).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: -32003,
          message: 'Workspace is not trusted.',
        }),
      }),
    );
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });
});
