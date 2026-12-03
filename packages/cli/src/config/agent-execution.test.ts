/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  AGENT_EXECUTION_BACKEND_ENV,
  agentExecutionBackend,
  agentExecutionFactory,
} from './agent-execution.js';

// 【補足】このファイルの役割: agent-execution.ts の単体テスト。環境変数 QWEN_AGENT_EXECUTION_BACKEND
// （docker / podman）でエージェントのツール実行をコンテナ内に切り替える機能の、有効化条件と安全策を検証する。
// - agentExecutionBackend(env, fileSourced): 「コンテナ実行が要求されているか」（'container' / undefined）。
// - agentExecutionFactory(env, fileSourced): 実際にコンテナ実行環境を作る関数（または無効なら undefined）。
// いずれも packages/cli/src/config/config.ts の loadCliConfig() 内で Config に渡される。
// 第 2 引数 fileSourced は「その環境変数が .env 等のファイルから読み込まれたか」を返す関数で、
// テストでは `() => false`（起動環境で export された値）/ `() => true`（ファイル由来）を差し替えて両方を試す。
describe('agent execution capability', () => {
  it.each(['docker', 'podman', ' Docker '])(
    // 【補足】サンドボックス内（SANDBOX）やデーモン子プロセス（QWEN_CODE_SERVE）でファクトリーが無効になる場合でも、
    // 「コンテナ実行が要求された」という事実（backend='container'）は記録されることを確認する。
    // こうしておくと、要求されたのにローカルで黙って実行してしまう事態を後段で検知できる。大文字・空白も正規化される。
    'records the trusted operator requirement for %s independently of capability',
    (runtime) => {
      for (const handoff of [
        {},
        { SANDBOX: 'sandbox' },
        { QWEN_CODE_SERVE: '1' },
      ]) {
        expect(
          agentExecutionBackend(
            { ...handoff, [AGENT_EXECUTION_BACKEND_ENV]: runtime },
            () => false,
          ),
        ).toBe('container');
      }
    },
  );

  // 【補足】環境変数が無ければ、ファイル由来かどうかに関わらず要求なし（undefined）。
  it('does not establish a requirement from absent values', () => {
    expect(agentExecutionBackend({}, () => false)).toBeUndefined();
    expect(agentExecutionBackend({}, () => true)).toBeUndefined();
  });

  // 【補足】リポジトリ内の .env などで実行方法を変えられると危険なので、ファイル由来の値は
  // 「無視してローカル実行」ではなく明示的にエラーにすることを確認する。
  it('rejects a file-sourced requirement instead of defaulting to local execution', () => {
    expect(() =>
      agentExecutionBackend(
        { [AGENT_EXECUTION_BACKEND_ENV]: 'docker' },
        () => true,
      ),
    ).toThrow(
      `${AGENT_EXECUTION_BACKEND_ENV} cannot be loaded from an environment file`,
    );
  });

  // 【補足】docker/podman 以外の値は、デーモン経由でファクトリー自体が無効になる状況でも設定ミスとして例外にする。
  it('rejects invalid trusted policy even if a daemon handoff disables the factory', () => {
    expect(() =>
      agentExecutionBackend(
        { QWEN_CODE_SERVE: '1', [AGENT_EXECUTION_BACKEND_ENV]: 'remote' },
        () => false,
      ),
    ).toThrow('must be docker or podman');
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】ファクトリーを実際に呼び出すと、テスト実行のような TypeScript ソースからの起動ではコンテナを作る前に
    // 拒否されることを確認する（コンテナに渡せる CLI バンドルが無いため）。`!` は非 null アサーション。
    'rejects the source launch before creating a container',
    async () => {
      const factory = agentExecutionFactory(
        {
          [AGENT_EXECUTION_BACKEND_ENV]: 'docker',
          QWEN_SANDBOX_IMAGE: 'fixture-image',
        },
        () => false,
      )!;
      await expect(
        factory({} as Config, new AbortController().signal),
      ).rejects.toThrow('source and tsc launches are unsupported');
    },
  );
  // 【補足】process.platform を一時的に 'win32' に書き換えて Windows を模擬する。
  // 要求（'container'）は残しつつ、ファクトリーは作らない（Windows ではコンテナ実行に未対応）ことを確認し、
  // finally で元のプロパティ記述子に戻して他のテストへ影響させない。
  it('retains the requirement while disabling the factory on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(
        agentExecutionBackend(
          { [AGENT_EXECUTION_BACKEND_ENV]: 'docker' },
          () => false,
        ),
      ).toBe('container');
      expect(
        agentExecutionFactory(
          { [AGENT_EXECUTION_BACKEND_ENV]: 'docker' },
          () => false,
        ),
      ).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
  // 【補足】環境変数が無ければ既定ではコンテナ実行を使わない。
  it('does not opt in by default', () => {
    expect(agentExecutionFactory({}, () => false)).toBeUndefined();
  });
  it.skipIf(process.platform === 'win32')(
    // 【補足】ファクトリー側でもファイル由来の値を拒否し、起動環境で export するよう案内する。
    'rejects a file-sourced runtime',
    () => {
      expect(() =>
        agentExecutionFactory(
          { [AGENT_EXECUTION_BACKEND_ENV]: 'docker' },
          () => true,
        ),
      ).toThrow('Export it in the launch environment instead');
    },
  );
  it
    .skipIf(process.platform === 'win32')
    .each(['docker', 'podman', ' Docker '])(
    // 【補足】正しい値なら関数が返る（イメージ解決やコンテナ作成は呼ばれるまで遅延される＝lazily）。
    'accepts trusted operator runtime %s lazily',
    (runtime) => {
      expect(
        agentExecutionFactory(
          { [AGENT_EXECUTION_BACKEND_ENV]: runtime },
          () => false,
        ),
      ).toBeTypeOf('function');
    },
  );
  it.each(['sandbox-exec', 'qwen-session-container'])(
    // 【補足】セッション全体がすでにサンドボックス（macOS の sandbox-exec やセッションコンテナ）内で動いている場合、
    // その中でさらにコンテナを入れ子で作らないことを確認する。
    'does not enable a nested backend after a whole-session sandbox handoff: %s',
    (sandbox) => {
      expect(
        agentExecutionFactory(
          { SANDBOX: sandbox, [AGENT_EXECUTION_BACKEND_ENV]: 'docker' },
          () => false,
        ),
      ).toBeUndefined();
    },
  );
  it.skipIf(process.platform === 'win32')(
    // 【補足】未対応のランタイムは、ローカル実行にフォールバックせずエラーにする。
    'rejects an unsupported trusted runtime instead of falling back',
    () => {
      expect(() =>
        agentExecutionFactory(
          { [AGENT_EXECUTION_BACKEND_ENV]: 'remote' },
          () => false,
        ),
      ).toThrow('must be docker or podman');
    },
  );
  // 【補足】デーモンが起動した ACP セッションでは環境変数の由来（ファイル由来かどうか）を追跡できないため、
  // 引き継いだ設定（ファイルで仕込まれうる DOCKER_HOST を含む）を信用せずファクトリーを無効にすることを確認する。
  it('does not trust inherited backend settings in daemon ACP sessions', () => {
    expect(
      agentExecutionFactory(
        {
          QWEN_CODE_SERVE: '1',
          [AGENT_EXECUTION_BACKEND_ENV]: 'docker',
          DOCKER_HOST: 'tcp://file-controlled.invalid:2375',
        },
        () => false,
      ),
    ).toBeUndefined();
  });
});
