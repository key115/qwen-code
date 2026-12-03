/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-execution-engine-selector.ts の単体テスト。
// qwen serve の「ペア Bridge」で各セッションを Legacy（従来の `qwen --acp` 子プロセス）と
// Managed のどちらの実行エンジンで動かすかを決める選択器を検証する。
// - 新規作成（spawn）: Managed があり、用途が対象内で、互換性チェックが 'compatible' のときだけ Managed。
//   それ以外（対象外の用途、deferred/unknown、チェック失敗）は Legacy に落ちる。
// - 復元（load/resume）: 実際に一時ディレクトリへ書いたトランスクリプト（JSONL 形式の会話履歴）の
//   所有者レコード（session_execution_engine）に従い、判定不能・Managed 実行不可なら Legacy に
//   フォールバックせず SessionExecutionEngineError で拒否（fail-closed）すること。
// - createPairedExecutionEngines が Bridge 用の { legacy, managed, select } を正しく組むこと。
// テスト対象は server.ts / run-qwen-serve.ts から使われ、packages/acp-bridge が select() を呼ぶ。

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BridgeExecutionSelection,
  BridgeExecutionEngine,
} from '@qwen-code/acp-bridge/bridgeOptions';
import type { BridgeSpawnRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createPairedExecutionEngines,
  createSessionExecutionEngineSelector,
  type ManagedExecutionEngine,
  type ManagedExecutionEngineCompatibility,
} from './session-execution-engine-selector.js';

const SESSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

// 【補足】各テストごとに mkdtemp で一意な一時ディレクトリを作り、その下に workspace（作業ディレクトリ）と
// runtime（トランスクリプトの保存基点 runtimeBaseDir）を置く。afterEach で丸ごと削除し、テスト間で
// ファイル状態が漏れないようにする。

let root: string;
let workspaceCwd: string;
let runtimeBaseDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-engine-selector-'));
  workspaceCwd = path.join(root, 'workspace');
  runtimeBaseDir = path.join(root, 'runtime');
  await mkdir(workspaceCwd);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// 【補足】トランスクリプトの 1 行（1 レコード）を組み立てるヘルパー。既定は通常の user メッセージで、
// fields で任意のプロパティを上書きできる（オブジェクトスプレッド `...fields` は後勝ちでマージされる）。
function record(
  sessionId: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid: crypto.randomUUID(),
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    type: 'user',
    cwd: workspaceCwd,
    message: { role: 'user', parts: [{ text: 'hello' }] },
    ...fields,
  };
}

// 【補足】所有エンジンを宣言する system レコード（subtype: session_execution_engine）を作る。
// engine/version を unknown 型で受けるのは、不正な値（'hosted' や version 2）も書き込んで
// 拒否されることをテストするため。
function owner(sessionId: string, engine: unknown, version: unknown = 1) {
  return record(sessionId, {
    type: 'system',
    subtype: 'session_execution_engine',
    systemPayload: { version, engine },
  });
}

// A record core writes through its recorder; ownership must not depend on it.
// core がレコーダー経由で書き込むレコード。所有エンジンの判定はこれに依存してはならない。
// 【補足】user_text_elements レコードが混ざっていても所有判定が変わらないことの確認に使う。
function textElements(sessionId = SESSION_ID) {
  return record(sessionId, {
    type: 'system',
    subtype: 'user_text_elements',
    systemPayload: { content: 'hello', textElements: [] },
  });
}

// 【補足】本番と同じ SessionService の規則でトランスクリプトファイルのパスを求める。
// テスト側でパス規則を複製しないことで、実装と保存場所がずれない。
function transcriptPath(fileSessionId = SESSION_ID): string {
  return new SessionService(workspaceCwd, {
    runtimeBaseDir,
  }).getSessionTranscriptPath(fileSessionId);
}

// 【補足】レコード配列を JSONL（1 行 1 JSON）としてトランスクリプトに書き出す。
// 文字列要素はそのまま書くので、壊れた行（torn record）を混ぜるテストに使える。
async function writeTranscript(
  lines: Array<Record<string, unknown> | string>,
  fileSessionId = SESSION_ID,
): Promise<void> {
  const filePath = transcriptPath(fileSessionId);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    lines
      .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
      .join('\n') + (lines.length > 0 ? '\n' : ''),
  );
}

// 【補足】Managed エンジンのテストダブルを作る。evaluate は vi.fn() のスパイで、呼ばれたか・
// 何の引数で呼ばれたかを検証できる。result に関数を渡すと、呼ばれるたびに実行されるので
// 例外送出や Promise の reject を再現できる。factory は選択器テストでは起動されない前提なので
// 呼ばれたら失敗する。`satisfies ManagedExecutionEngine` は型を広げずに適合だけを検査する
// TypeScript の構文（Java の implements に近いが、推論された具体型はそのまま保たれる）。
function managedEngine(
  result:
    | ManagedExecutionEngineCompatibility
    | (() =>
        | ManagedExecutionEngineCompatibility
        | Promise<ManagedExecutionEngineCompatibility>),
) {
  const evaluate = vi.fn((_selection: BridgeExecutionSelection) =>
    typeof result === 'function' ? result() : result,
  );
  const factory: ChannelFactory = async () => {
    throw new Error('not started in selector tests');
  };
  return { factory, evaluate } satisfies ManagedExecutionEngine;
}

// 【補足】`as const` でリテラル型 'compatible' として固定し、ユニオン型の互換性結果に代入可能にする。
const COMPATIBLE = { status: 'compatible' } as const;

// 【補足】新規作成（spawn）時の選択を呼び出すヘルパー。daemonOwnedStandalone は
// デーモン自身が所有するスタンドアロンセッションかどうか（true なら常に Legacy の想定）。

function spawn(
  managed?: ManagedExecutionEngine,
  request: Partial<BridgeSpawnRequest> = {},
  daemonOwnedStandalone = false,
): Promise<BridgeExecutionEngine> {
  return createSessionExecutionEngineSelector({ runtimeBaseDir, managed })({
    operation: 'spawn',
    request: { workspaceCwd, ...request },
    daemonOwnedStandalone,
  });
}

// 【補足】既存セッションの復元（load/resume）時の選択を呼び出すヘルパー。
function restore(
  operation: 'load' | 'resume',
  managed?: ManagedExecutionEngine,
  sessionId = SESSION_ID,
): Promise<BridgeExecutionEngine> {
  return createSessionExecutionEngineSelector({ runtimeBaseDir, managed })({
    operation,
    request: { workspaceCwd, sessionId },
    daemonOwnedStandalone: false,
  });
}

// 【補足】新規セッション作成時の選択ルールを検証するグループ。
describe('createSessionExecutionEngineSelector: new sessions', () => {
  // 【補足】Managed エンジン未登録なら、sourceType に関係なく常に Legacy になること。
  it('creates every session on Legacy while no Managed engine exists', async () => {
    await expect(spawn()).resolves.toBe('legacy');
    await expect(spawn(undefined, { sourceType: 'default' })).resolves.toBe(
      'legacy',
    );
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // %s にはテーブル各行の先頭要素が入る。ソース未指定/default ソース（ID なし）の通常セッションは
  // 互換性チェックを経て Managed が選ばれ、evaluate に spawn の選択情報が渡されることを確認する。
  it.each([
    ['no source', {}],
    ['the default source without an id', { sourceType: 'default' }],
  ])(
    'selects Managed for %s when the engine proves it compatible',
    async (_name, request) => {
      const managed = managedEngine(COMPATIBLE);
      await expect(spawn(managed, request)).resolves.toBe('managed');
      expect(managed.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'spawn',
          request: expect.objectContaining({ workspaceCwd }),
        }),
      );
    },
  );

  // 【補足】サブセッション・worktree・ブランチ・チャネル・スケジュールタスク・Live 会話・サイドタスク・
  // ゲートウェイ・未知のソースなど、第一段階で対象外の用途は互換性チェック（evaluate）すら呼ばずに
  // Legacy 固定になること。未知の sourceType も安全側（Legacy）に倒れることが重要。
  it.each([
    ['a sub-session', { parentSessionId: SESSION_ID }],
    [
      'a worktree session',
      { worktree: { slug: 's', path: '/w/s', branch: 'b' } },
    ],
    ['a Git branch session', { branch: { name: 'b', baseBranch: 'main' } }],
    ['a channel', { sourceType: 'channel', sourceId: 'feishu-main' }],
    ['a scheduled task controller', { sourceType: 'scheduled_task' }],
    [
      'a scheduled task run',
      { sourceType: 'default', sourceId: 'scheduled_task_run:t1' },
    ],
    [
      'a Live conversation',
      { sourceType: 'default', sourceId: 'realtime_voice:c1' },
    ],
    ['a side task', { sourceType: 'side_task' }],
    ['a Tool-only gateway session', { sourceType: 'managed-gateway' }],
    ['an unknown source', { sourceType: 'future_source' }],
  ])('keeps %s on Legacy without asking the engine', async (_name, request) => {
    const managed = managedEngine(COMPATIBLE);
    await expect(
      spawn(managed, request as Partial<BridgeSpawnRequest>),
    ).resolves.toBe('legacy');
    expect(managed.evaluate).not.toHaveBeenCalled();
  });

  // 【補足】デーモン所有のスタンドアロンセッションは sourceType の有無に関係なく Legacy 固定。
  it('keeps daemon-owned standalone creation on Legacy', async () => {
    const managed = managedEngine(COMPATIBLE);
    await expect(
      spawn(managed, { sourceType: 'standalone' }, true),
    ).resolves.toBe('legacy');
    await expect(spawn(managed, {}, true)).resolves.toBe('legacy');
    expect(managed.evaluate).not.toHaveBeenCalled();
  });

  // 【補足】互換性チェックが deferred（今は対象外、例: MCP サーバー設定あり）や unknown（判定不能）を
  // 返した場合、新規作成なので安全に Legacy へ落ちること。
  it.each([
    ['deferred', { status: 'deferred', reason: 'MCP servers' }],
    ['unknown', { status: 'unknown', reason: 'unreadable settings' }],
  ] as const)('creates a %s configuration on Legacy', async (_name, result) => {
    await expect(spawn(managedEngine(result))).resolves.toBe('legacy');
  });

  // 【補足】evaluate が同期的に例外を投げても、非同期に reject しても、選択処理は壊れず Legacy になること。
  it('creates on Legacy when the compatibility check fails', async () => {
    const managed = managedEngine(() => {
      throw new Error('evaluation crashed');
    });
    await expect(spawn(managed)).resolves.toBe('legacy');
  });

  it('creates on Legacy when an asynchronous compatibility check rejects', async () => {
    const managed = managedEngine(async () => {
      throw new Error('evaluation rejected');
    });
    await expect(spawn(managed)).resolves.toBe('legacy');
  });
});

// 【補足】既存セッションのコールド復元（プロセス内に状態がない状態からトランスクリプトを読んで再開）の
// 選択ルールを検証するグループ。所有者レコードが判定の唯一の根拠になる。
describe('createSessionExecutionEngineSelector: cold restore', () => {
  // 【補足】所有者レコードのない（エンジン区別導入前の）履歴は Legacy 所有とみなされ、
  // Managed が互換でも Legacy で復元されること。
  it.each(['load', 'resume'] as const)(
    'keeps a complete history without an owner record on Legacy for %s',
    async (operation) => {
      await writeTranscript([record(SESSION_ID)]);
      await expect(restore(operation)).resolves.toBe('legacy');
      await expect(restore(operation, managedEngine(COMPATIBLE))).resolves.toBe(
        'legacy',
      );
    },
  );

  // 【補足】core が書く user_text_elements レコードが含まれていても、所有判定が Legacy のまま変わらないこと。
  it.each([
    ['without an owner record', () => [record(SESSION_ID), textElements()]],
    [
      'with a Legacy owner',
      () => [owner(SESSION_ID, 'legacy'), record(SESSION_ID), textElements()],
    ],
  ])(
    'restores a Legacy history that recorded text elements %s',
    async (_name, lines) => {
      await writeTranscript(lines());
      await expect(restore('load', managedEngine(COMPATIBLE))).resolves.toBe(
        'legacy',
      );
    },
  );

  // 【補足】Legacy 所有と記録された履歴は、互換性チェック自体を呼ばずに Legacy で復元されること。
  it('restores a Legacy owner on Legacy whatever the engine says', async () => {
    await writeTranscript([
      owner(SESSION_ID, 'legacy'),
      record(SESSION_ID, { parentUuid: 'root' }),
    ]);
    const managed = managedEngine(COMPATIBLE);
    await expect(restore('load', managed)).resolves.toBe('legacy');
    expect(managed.evaluate).not.toHaveBeenCalled();
  });

  // 【補足】Managed 所有の履歴を Managed エンジンのないホストで開こうとすると、Legacy に落とさず
  // errorKind 'session_execution_engine_unavailable' のエラーで拒否し、トランスクリプトファイルも
  // 一切書き換えない（before と同じ内容のまま）ことを確認する。
  it.each(['load', 'resume'] as const)(
    'refuses to %s a Managed owner while no Managed engine exists',
    async (operation) => {
      await writeTranscript([
        owner(SESSION_ID, 'managed'),
        record(SESSION_ID, { parentUuid: 'root' }),
      ]);
      const before = await readFile(transcriptPath(), 'utf8');
      const selection = restore(operation);
      await expect(selection).rejects.toBeInstanceOf(
        SessionExecutionEngineError,
      );
      await expect(selection).rejects.toMatchObject({
        errorKind: 'session_execution_engine_unavailable',
        message: expect.stringContaining('no Managed engine is available'),
      });
      expect(await readFile(transcriptPath(), 'utf8')).toBe(before);
    },
  );

  // Restores carry the session's creation metadata, but the owner already
  // reflects its purpose, so none of it is evaluated again.
  //
  // 日本語
  // 復元要求にはセッション作成時のメタデータが付いてくるが、所有者レコードがすでにその用途を
  // 反映しているため、それらは再評価されない。
  // 【補足】テーブルの各行は [名前, リクエストに足すメタデータ, daemonOwnedStandalone]。
  // 新規作成なら Legacy 固定になる用途でも、復元時は所有者レコードだけで決まることを示す。
  const RESTORE_PURPOSES = [
    ['a parent', { parentSessionId: 'parent-session' }, false],
    ['a channel source', { sourceType: 'channel' }, false],
    [
      'a scheduled run source',
      { sourceType: 'default', sourceId: 'scheduled_task_run:task-1' },
      false,
    ],
    ['daemon-owned standalone restore', {}, true],
  ] as const;

  // 【補足】上記の用途メタデータがあっても、Managed 所有かつ互換なら Managed で復元されること。
  it.each(RESTORE_PURPOSES)(
    'restores a Managed owner with %s on Managed without re-checking its purpose',
    async (_name, metadata, daemonOwnedStandalone) => {
      await writeTranscript([owner(SESSION_ID, 'managed'), record(SESSION_ID)]);
      const managed = managedEngine(COMPATIBLE);
      await expect(
        createSessionExecutionEngineSelector({ runtimeBaseDir, managed })({
          operation: 'load',
          request: { workspaceCwd, sessionId: SESSION_ID, ...metadata },
          daemonOwnedStandalone,
        }),
      ).resolves.toBe('managed');
    },
  );

  // 【補足】同じ用途メタデータで Managed エンジンが無い場合は、Legacy に落とさず拒否されること。
  it.each(RESTORE_PURPOSES)(
    'refuses a Managed owner with %s while no Managed engine exists',
    async (_name, metadata, daemonOwnedStandalone) => {
      await writeTranscript([owner(SESSION_ID, 'managed'), record(SESSION_ID)]);
      await expect(
        createSessionExecutionEngineSelector({ runtimeBaseDir })({
          operation: 'load',
          request: { workspaceCwd, sessionId: SESSION_ID, ...metadata },
          daemonOwnedStandalone,
        }),
      ).rejects.toBeInstanceOf(SessionExecutionEngineError);
    },
  );

  // 【補足】Managed 所有の履歴は互換性チェックを経て Managed で復元され、evaluate に resume の
  // 選択情報（sessionId を含む）が渡されること。
  it('restores a Managed owner on a compatible Managed engine', async () => {
    await writeTranscript([owner(SESSION_ID, 'managed'), record(SESSION_ID)]);
    const managed = managedEngine(COMPATIBLE);
    await expect(restore('resume', managed)).resolves.toBe('managed');
    expect(managed.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'resume',
        request: expect.objectContaining({ sessionId: SESSION_ID }),
      }),
    );
  });

  it.each([
    ['deferred', () => ({ status: 'deferred', reason: 'MCP servers' })],
    ['unknown', () => ({ status: 'unknown', reason: 'unreadable settings' })],
    [
      'failing',
      () => {
        throw new Error('evaluation crashed');
      },
    ],
    [
      'rejecting',
      async () => {
        throw new Error('evaluation rejected');
      },
    ],
  ] as const)(
    // 【補足】新規作成と異なり、Managed 所有の復元では deferred/unknown/例外/reject のいずれでも
    // Legacy にフォールバックせずエラーになること（別エンジンで履歴を開くと整合性が壊れるため）。
    'refuses a Managed owner whose configuration is %s instead of using Legacy',
    async (_name, result) => {
      await writeTranscript([owner(SESSION_ID, 'managed'), record(SESSION_ID)]);
      const selection = restore(
        'load',
        managedEngine(
          result as () =>
            | ManagedExecutionEngineCompatibility
            | Promise<ManagedExecutionEngineCompatibility>,
        ),
      );
      await expect(selection).rejects.toBeInstanceOf(
        SessionExecutionEngineError,
      );
      await expect(selection).rejects.toMatchObject({
        errorKind: 'session_execution_engine_unavailable',
      });
    },
  );

  // 【補足】所有者レコードの矛盾（legacy と managed の両方）、未知のバージョン、未知のエンジン名、
  // 途中で切れた JSON 行（torn record）はいずれも推測でエンジンを選ばずにエラーにすること。
  it.each([
    [
      'conflicting owners',
      () => [owner(SESSION_ID, 'legacy'), owner(SESSION_ID, 'managed')],
    ],
    ['an unknown owner version', () => [owner(SESSION_ID, 'legacy', 2)]],
    ['an unknown engine', () => [owner(SESSION_ID, 'hosted')]],
    ['a torn record', () => [record(SESSION_ID), '{"uuid":']],
  ])('rejects %s instead of guessing an engine', async (_name, lines) => {
    await writeTranscript(lines());
    const selection = restore('resume', managedEngine(COMPATIBLE));
    await expect(selection).rejects.toBeInstanceOf(SessionExecutionEngineError);
    await expect(selection).rejects.toMatchObject({
      errorKind: 'session_execution_engine_unavailable',
    });
  });

  // 【補足】トランスクリプトが存在しない・空の場合は SessionNotFoundError（所有判定エラーではない）。
  it.each([
    ['a missing transcript', undefined],
    ['an empty transcript', []],
  ] as const)('reports %s as not found', async (_name, lines) => {
    if (lines) await writeTranscript([...lines]);
    await expect(restore('load')).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  // 【補足】セッション ID の大文字小文字が要求と保存ファイルで異なっても、ACP 子プロセスが復元する
  // のと同じ綴りのトランスクリプト（ここでは大文字版）を読んで所有エンジンを判定すること。
  it('reads the transcript spelling the ACP child restores', async () => {
    const persisted = SESSION_ID.toUpperCase();
    await writeTranscript(
      [owner(persisted, 'managed'), record(persisted)],
      persisted,
    );
    await expect(
      restore('load', managedEngine(COMPATIBLE), SESSION_ID),
    ).resolves.toBe('managed');
  });
});

// 【補足】Bridge に渡す { legacy, managed, select } の組み立てを検証するグループ。
describe('createPairedExecutionEngines', () => {
  const legacy: ChannelFactory = async () => {
    throw new Error('not started');
  };

  // 【補足】Managed 未登録時は、managed にダミーファクトリ（呼ぶと明示的に失敗）が入り、
  // select は Legacy を返すこと。Bridge が両方のファクトリを必須とするための穴埋め。
  it('pairs the Legacy factory with an unavailable Managed factory', async () => {
    const engines = createPairedExecutionEngines({ legacy, runtimeBaseDir });
    expect(engines.legacy).toBe(legacy);
    await expect(engines.managed(workspaceCwd)).rejects.toThrow(
      'No Managed execution engine is available in this host.',
    );
    await expect(
      engines.select({
        operation: 'spawn',
        request: { workspaceCwd },
        daemonOwnedStandalone: false,
      }),
    ).resolves.toBe('legacy');
  });

  // 【補足】Managed 登録時は、そのファクトリがそのまま使われ、select も Managed を選べること。
  it('uses a registered Managed engine factory and rule', async () => {
    const managed = managedEngine(COMPATIBLE);
    const engines = createPairedExecutionEngines({
      legacy,
      runtimeBaseDir,
      managed,
    });
    expect(engines.managed).toBe(managed.factory);
    await expect(
      engines.select({
        operation: 'spawn',
        request: { workspaceCwd },
        daemonOwnedStandalone: false,
      }),
    ).resolves.toBe('managed');
  });
});
