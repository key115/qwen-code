/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: virtual-subagent-sessions.ts（サブエージェントの実行記録ファイル
// `agent-<id>.jsonl` / `.jsonl.stream` / `.meta.json` を、独立した「仮想セッション」としてクライアントに見せる仕組み。
// server.ts で生成され、routes/session.ts が resolve()/load()、routes/sse-events.ts が subscribe() を呼ぶ）の単体テスト。
// 主な検証内容:
// - 仮想セッション ID（`subagent.<base64url(親ID)>.<base64url(agentId)>`）の生成・解析と、不正・非正準・長すぎる ID の拒否
// - ライブのブリッジ（親セッションのタスク一覧）からのタスク解決、ディスク上のメタ情報・旧形式サイドカーからの解決
// - load() のスナップショットと subscribe() のストリーミング（正式ログと .stream 速報テキストの重複除去、
//   ファイル置き換え（巻き戻し）への追従、終了後にポーリングを止めること）
// - ワークスペースランタイムごとのキャッシュ分離、ワークフロー所有プロセスの死活に基づく状態判定
// ブリッジやランタイムは必要なプロパティだけを持つオブジェクトを `as unknown as WorkspaceRuntime` で渡し、
// トランスクリプトは一時ディレクトリに実ファイルとして書く。

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSubagentSessionDir,
  Storage,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { WorkspaceRuntime } from './workspace-registry.js';
import {
  createVirtualSubagentSessionId,
  parseVirtualSubagentSessionId,
  preferTerminalTaskStatus,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';

// 【補足】テストで作った一時ディレクトリ。下の afterEach でまとめて削除する。
const tempDirs: string[] = [];

// 【補足】親セッションのライブ状態の取得が「未ロード（session_not_found）」以外の理由で失敗した場合
// （ブリッジ切断、終了処理中 session_closing など）は、ディスク上の記録にフォールバックせずエラーをそのまま
// 伝えること。稼働中かもしれない親の状態を古いファイルで誤って上書き表示しないため。
it.each([
  new Error('bridge disconnected'),
  new SessionNotFoundError('parent', undefined, 'session_closing'),
])(
  'does not read persisted detail when the live parent fails with %s',
  async (error) => {
    const runtime = {
      bridge: {
        getSessionTasksStatus: async () => {
          throw error;
        },
      },
    } as unknown as WorkspaceRuntime;
    await expect(
      new VirtualSubagentSessions().resolve(runtime, 'parent', 'agent'),
    ).rejects.toBe(error);
  },
);

// 【補足】preferTerminalTaskStatus(): メトリクス側が running/paused（非終了状態）でも、タスク側が completed
// （終了状態）なら終了状態を優先すること。
it.each(['running', 'paused'])(
  'keeps a terminal task status over non-terminal %s metrics',
  (metricsStatus) => {
    expect(preferTerminalTaskStatus(metricsStatus, 'completed')).toBe(
      'completed',
    );
  },
);

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】ChatRecord（トランスクリプトの 1 行）を作るヘルパー。assistant なら role は 'model'。
function record(
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  text: string,
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: 'parent-session',
    timestamp: new Date().toISOString(),
    type,
    cwd: '/workspace',
    version: 'test',
    message: {
      role: type === 'assistant' ? 'model' : 'user',
      parts: [{ text }],
    },
  };
}

// 【補足】VirtualSubagentSessions の private フィールド targets（仮想セッションの実体のキャッシュ）から
// 最初のターゲットを取り出すテスト用の裏口。refreshLive() を直接呼んでポーリング（250ms 間隔のタイマー）を
// 待たずに読み込みを進めたり、購読者数（subscribers）を確認したりするのに使う。
// TypeScript の private はコンパイル時だけの制約なので、二重キャストで実行時にはアクセスできる。
function activeTarget(sessions: VirtualSubagentSessions): {
  refreshLive: () => Promise<void>;
  subscribers: number;
} {
  const targets = (
    sessions as unknown as {
      targets: Map<
        string,
        { refreshLive: () => Promise<void>; subscribers: number }
      >;
    }
  ).targets;
  const target = targets.values().next().value;
  if (!target) throw new Error('Expected an active virtual subagent target');
  return target;
}

describe('VirtualSubagentSessions', () => {
  // 【補足】ID の部品に空白・`/`・`:`・`.` を含む親 ID、空文字、500 文字超、合計 2000 文字超になるもの、
  // 不正なサロゲート（'\ud800'、UTF-8 に往復変換できない文字）は拒否されること。
  // 親 ID はパスにも使われるため厳しく制限する（パストラバーサル防止）。
  it('rejects invalid, oversized, or non-round-trippable id parts', () => {
    expect(() =>
      createVirtualSubagentSessionId('parent session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent/session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent:session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent.session', 'agent-1'),
    ).toThrow('valid id parts');
    expect(() => createVirtualSubagentSessionId('', 'agent-1')).toThrow(
      'valid id parts',
    );
    expect(() =>
      createVirtualSubagentSessionId('a'.repeat(501), 'agent-1'),
    ).toThrow('valid id parts');
    expect(() => createVirtualSubagentSessionId('parent-session', '')).toThrow(
      'valid id parts',
    );
    expect(() =>
      createVirtualSubagentSessionId('parent-session', 'a'.repeat(501)),
    ).toThrow('valid id parts');
    expect(() =>
      createVirtualSubagentSessionId('parent-session', '界'.repeat(493)),
    ).toThrow('exceeds 2000 characters');
    expect(() =>
      createVirtualSubagentSessionId('parent-session', '\ud800'),
    ).toThrow('valid id parts');
  });

  // 【補足】境界値: 500 文字の agentId（ID 全長 696）と、マルチバイト文字で全長ちょうど 2000 文字になる agentId は
  // 受理され、生成した ID を解析すると元の親 ID・agentId に戻る（往復変換できる）こと。
  it.each([
    ['a'.repeat(500), 696],
    [`${'界'.repeat(492)}aa`, 2_000],
  ])(
    'round-trips an agent id at an accepted length boundary',
    (agentId, expectedSessionIdLength) => {
      const sessionId = createVirtualSubagentSessionId(
        'parent-session',
        agentId,
      );

      expect(sessionId).toHaveLength(expectedSessionIdLength);
      expect(parseVirtualSubagentSessionId(sessionId)).toEqual({
        parentSessionId: 'parent-session',
        agentId,
      });
    },
  );

  // 【補足】base64url にパディング '=' を付けた非正準（non-canonical）な表記は、復号できても拒否すること。
  // 同じセッションに複数の ID 表記が存在すると、キャッシュのキーなどがずれる恐れがあるため。
  it.each([
    ['non-canonical parent encoding', true, false],
    ['non-canonical agent encoding', false, true],
  ])('rejects %s', (_name, padParent, padAgent) => {
    const sessionId = createVirtualSubagentSessionId(
      'parent-session',
      'agent-1',
    );
    const [parentPart, agentPart] = sessionId
      .slice('subagent.'.length)
      .split('.');
    const nonCanonicalSessionId = `subagent.${parentPart}${padParent ? '=' : ''}.${agentPart}${padAgent ? '=' : ''}`;

    expect(
      parseVirtualSubagentSessionId(nonCanonicalSessionId),
    ).toBeUndefined();
  });

  // 【補足】agent 部が base64url として正準でない文字列（'garbage'）なら、何かに復号できても拒否すること
  // （復号結果を再符号化して元と一致するかで判定する）。
  it('rejects a non-canonical agent encoding that decodes as garbage', () => {
    const sessionId = createVirtualSubagentSessionId(
      'parent-session',
      'agent-1',
    );
    const [parentPart] = sessionId.slice('subagent.'.length).split('.');

    expect(
      parseVirtualSubagentSessionId(`subagent.${parentPart}.garbage`),
    ).toBeUndefined();
  });

  // 【補足】解析側でも、親 ID 部の復号結果が許可文字集合の外（'../foo' のようなパス要素）なら拒否すること。
  // 生成関数を経由しない手作りの ID でパストラバーサルを試みる攻撃への防御。
  it('rejects a parent part outside the strict charset', () => {
    const parentPart = Buffer.from('../foo', 'utf8').toString('base64url');
    const agentPart = Buffer.from('agent-1', 'utf8').toString('base64url');

    expect(
      parseVirtualSubagentSessionId(`subagent.${parentPart}.${agentPart}`),
    ).toBeUndefined();
  });

  // 【補足】解析側でも、復号した親 ID が部品の最大長（500 文字）を超えていれば拒否すること。
  it('rejects an oversized parent part above the part length cap', () => {
    const parentPart = Buffer.from('a'.repeat(600), 'utf8').toString(
      'base64url',
    );
    const agentPart = Buffer.from('agent-1', 'utf8').toString('base64url');

    expect(
      parseVirtualSubagentSessionId(`subagent.${parentPart}.${agentPart}`),
    ).toBeUndefined();
  });

  it('rejects an oversized session id at the parse-side total length cap', () => {
    // Both decoded parts sit exactly at the part length cap, so only the
    // total length check can reject this id.
    //
    // 日本語
    // 復号後の 2 つの部品はどちらもちょうど部品の最大長にあるので、この ID を拒否できるのは全体長のチェックだけ。
    // 【補足】'界' は UTF-8 で 3 バイトなので base64url にすると長くなり、ID 全長が 2677 文字（上限 2000 超）になる。
    const parentPart = Buffer.from('a'.repeat(500), 'utf8').toString(
      'base64url',
    );
    const agentPart = Buffer.from('界'.repeat(500), 'utf8').toString(
      'base64url',
    );
    const sessionId = `subagent.${parentPart}.${agentPart}`;

    expect(sessionId).toHaveLength(2677);
    expect(parseVirtualSubagentSessionId(sessionId)).toBeUndefined();
  });

  // 【補足】既存のエージェント ID に `:` や `/` などの予約文字が含まれていても、base64url で符号化されるので
  // ID として往復変換できること（親 ID と違い、agentId 側は文字集合を制限しない）。
  it.each(['general-purpose-agent:8', 'general-purpose-agent/8'])(
    'round-trips an existing agent id containing reserved characters: %s',
    (agentId) => {
      const sessionId = createVirtualSubagentSessionId(
        'parent-session',
        agentId,
      );

      expect(parseVirtualSubagentSessionId(sessionId)).toEqual({
        parentSessionId: 'parent-session',
        agentId,
      });
    },
  );

  // 【補足】ツール呼び出し ID（toolUseId）を持たない「帯域外（out-of-band）」のバックグラウンドタスク
  // （fork 等）でも、エージェントのタスク ID そのもので解決でき、そのタスク ID を agentId とする仮想 ID が返ること。
  it.each(['fork-agent-1', 'general-purpose-agent:8'])(
    'resolves an out-of-band task by agent task id: %s',
    async (taskId) => {
      const runtime = {
        workspaceId: 'workspace-1',
        workspaceCwd: '/workspace',
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: {
          getSessionTasksStatus: async () => ({
            v: 1 as const,
            sessionId: 'parent-session',
            now: Date.now(),
            tasks: [
              {
                kind: 'agent' as const,
                id: taskId,
                label: 'Review current changes',
                description: 'Review current changes',
                status: 'running' as const,
                startTime: Date.now(),
                runtimeMs: 1,
                outputFile: `/tmp/${taskId}.jsonl`,
                isBackgrounded: true,
              },
            ],
          }),
        },
      } as unknown as WorkspaceRuntime;

      const resolved = await new VirtualSubagentSessions().resolve(
        runtime,
        'parent-session',
        taskId,
      );

      expect(resolved).toMatchObject({
        taskId,
        title: 'Review current changes',
        status: 'running',
      });
      expect(parseVirtualSubagentSessionId(resolved!.sessionId)).toEqual({
        parentSessionId: 'parent-session',
        agentId: taskId,
      });
    },
  );

  // 【補足】解決 → ロード → 購読の一連の流れを 1 本で検証する長いシナリオテスト。
  // 1. 準備: 正式ログ（.jsonl）には run-one のラウンド 1 が確定済み。速報（.stream）にはラウンド 1 の重複と
  //    ラウンド 2 の実行中テキストがある。
  // 2. resolve(): ツール呼び出し ID 'call-1' からライブタスクを見つけ、タイトル・状態・統計値・仮想 ID を返す。
  // 3. load(): スナップショットに実行中のラウンド 2 は含まれ、確定済みラウンド 1 の速報重複は含まれない。
  // 4. subscribe(): 最初に replay_complete が来た後、正式ログへの追記（入れ子のエージェント呼び出しと
  //    agent_session_ready の false → true）が順にイベント化され、再ロードにも反映される。
  // 5. .stream が削除され、別の run（run-two）の速報が新たに書かれても追従して配信される。
  // 6. 正式ログ自体が別内容に置き換わる（巻き戻し）と、置き換え後の内容が配信され、その後の
  //    旧形式（runId/round なし）の速報も、巻き戻し後の時刻基準で受理される。
  // refreshLive() を直接呼ぶことで、250ms のポーリングを待たずに決定的に読み込みを進めている。
  it('resolves, fully loads, and independently streams an agent transcript', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('one', null, 'user', 'task'))}\n${JSON.stringify(
        {
          ...record('two', 'one', 'assistant', 'first'),
          timestamp: new Date(1_000).toISOString(),
          agentRunId: 'run-one',
          agentRound: 1,
        },
      )}\n`,
    );
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-one',
        round: 1,
        text: 'completed round duplicate',
        thought: false,
        timestamp: 500,
      })}\n${JSON.stringify({
        v: 1,
        runId: 'run-one',
        round: 2,
        text: 'already streaming',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );

    const runtime = {
      workspaceId: 'workspace-1',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'general-purpose-call-1',
              label: 'agent: research',
              description: 'research',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              stats: {
                totalTokens: 321,
                toolUses: 2,
                durationMs: 4_500,
              },
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-1',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      'parent-session',
      'call-1',
    );

    expect(resolved?.title).toBe('agent: research');
    expect(resolved).toMatchObject({
      taskId: 'general-purpose-call-1',
      status: 'running',
      durationMs: 4_500,
      totalTokens: 321,
    });
    expect(parseVirtualSubagentSessionId(resolved!.sessionId)).toEqual({
      parentSessionId: 'parent-session',
      agentId: 'general-purpose-call-1',
    });

    const loaded = await sessions.load(runtime, resolved!.sessionId, 'detail');
    expect(loaded).toMatchObject({
      sessionId: resolved!.sessionId,
      attached: true,
      clientId: 'detail',
      historyHasMore: false,
    });
    expect(loaded?.compactedReplay.length).toBeGreaterThan(0);
    expect(JSON.stringify(loaded?.compactedReplay)).toContain(
      'already streaming',
    );
    expect(JSON.stringify(loaded?.compactedReplay)).not.toContain(
      'completed round duplicate',
    );

    // 【補足】load() で受け取った lastEventId から購読し、スナップショットとの重複なしに続きを受け取る。
    // 戻り値は非同期イテラブルで、Symbol.asyncIterator から取り出したイテレーターの next() で 1 件ずつ待つ。
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded?.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('replay_complete');
    const nestedCall: ChatRecord = {
      ...record('nested-call', 'two', 'assistant', ''),
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'nested', name: 'agent', args: {} } }],
      },
    };
    // 【補足】入れ子のサブエージェントのセッション準備状態を表す system レコード（agent_session_ready）を作る。
    // false（作成中）→ true（準備完了）の順に追記し、クライアントへの状態更新を確認する。
    const nestedReadiness = (ready: boolean): ChatRecord => ({
      ...record(
        ready ? 'nested-ready' : 'nested-creating',
        ready ? 'nested-creating' : 'nested-call',
        'assistant',
        '',
      ),
      type: 'system',
      message: undefined,
      subtype: 'agent_session_ready',
      systemPayload: { callId: 'nested', subagentSessionReady: ready },
    });
    await fs.appendFile(
      outputFile,
      [nestedCall, nestedReadiness(false)]
        .map((entry) => JSON.stringify(entry) + '\n')
        .join(''),
    );
    await activeTarget(sessions).refreshLive();
    expect(JSON.stringify((await iterator.next()).value)).toContain(
      '"toolCallId":"nested"',
    );
    expect(JSON.stringify((await iterator.next()).value)).toContain(
      '"subagentSessionReady":false',
    );
    await fs.appendFile(
      outputFile,
      JSON.stringify(nestedReadiness(true)) + '\n',
    );
    await activeTarget(sessions).refreshLive();
    const readyUpdate = JSON.stringify((await iterator.next()).value);
    expect(readyUpdate).toContain('"toolCallId":"nested"');
    expect(readyUpdate).toContain('"subagentSessionReady":true');
    const readyReload = await sessions.load(runtime, resolved!.sessionId);
    expect(JSON.stringify(readyReload?.compactedReplay)).toContain(
      '"subagentSessionReady":true',
    );
    // 【補足】.stream の削除（エージェントのラウンド終了時に起こる）を検知させてから、新しい run の速報を書く。
    // 512 文字の 'x' でファイルサイズを変え、別ファイルとして読み直されるようにしている【推測】。
    await fs.rm(`${outputFile}.stream`);
    await activeTarget(sessions).refreshLive();
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-two',
        round: 1,
        text: `resumed round live ${'x'.repeat(512)}`,
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    await activeTarget(sessions).refreshLive();
    const streamed = await iterator.next();
    const reloaded = await sessions.load(runtime, resolved!.sessionId);
    // 【補足】正式ログを丸ごと別内容（タイムスタンプ 100 の 1 レコード）に置き換えて「巻き戻し」を再現する。
    await fs.writeFile(
      outputFile,
      `${JSON.stringify({
        ...record('replacement', null, 'assistant', 'replacement canonical'),
        timestamp: new Date(100).toISOString(),
      })}\n`,
    );
    await activeTarget(sessions).refreshLive();
    const replaced = await iterator.next();
    // 【補足】runId/round の無い旧形式の速報。巻き戻し後の正式ログの最終時刻（100）より新しい（200）ので配信される。
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        text: 'stream after rewind',
        thought: false,
        timestamp: 200,
      })}\n`,
    );
    await activeTarget(sessions).refreshLive();
    const afterRewind = await iterator.next();
    abort.abort();
    await iterator.return?.();
    expect(streamed?.value).toMatchObject({ type: 'session_update' });
    expect(JSON.stringify(reloaded?.compactedReplay)).toContain(
      'resumed round live',
    );
    expect(JSON.stringify(replaced?.value)).toContain('replacement canonical');
    expect(JSON.stringify(afterRewind.value)).toContain('stream after rewind');
  });

  // 【補足】購読直後の初回読み込みが失敗したら、イテレーターがエラーで終わり、購読者数が 0 に戻ること。
  // 購読者数が漏れるとターゲットがキャッシュから破棄されず、ポーリングも止まらなくなるため。
  it('releases the subscriber count when the initial refresh fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    // The property under test: any non-ENOENT failure of the initial refresh
    // releases the subscriber count (readNewRecords swallows only ENOENT and
    // rethrows the rest). A NUL byte makes Node's path argument validation throw
    // a non-ENOENT error on any fs access, deterministically on every platform
    // (the EISDIR-via-directory trick is not portable to Windows).
    //
    // 日本語
    // 検証したい性質: 初回の読み込みが ENOENT 以外の理由で失敗したら、購読者数が解放される
    // （readNewRecords は ENOENT だけを握りつぶし、それ以外は再送出する）。パスに NUL バイトを含めると、
    // Node のパス引数の検証により、どのファイルアクセスでも ENOENT 以外のエラーが全プラットフォームで
    // 決定的に発生する（ディレクトリを渡して EISDIR を起こす手法は Windows に移植できない）。
    const outputFile = path.join(dir, 'invalid\0transcript');
    const runtime = {
      workspaceId: 'workspace-refresh-error',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'agent-error',
              label: 'agent',
              description: 'agent',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-error',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const sessionId = createVirtualSubagentSessionId(
      'parent-session',
      'agent-error',
    );
    const stream = await sessions.subscribe(runtime, sessionId, {
      signal: new AbortController().signal,
    });

    await expect(stream![Symbol.asyncIterator]().next()).rejects.toThrow();
    expect(activeTarget(sessions).subscribers).toBe(0);
  });

  // 【補足】同じ仮想セッション ID でも、ワークスペースランタイムが違えば別のキャッシュ（ターゲット）として扱われ、
  // 2 つ目のロードに 1 つ目のワークスペースの内容が混ざらないこと（キャッシュキーに workspaceId を含めるため）。
  // タスクは completed なので、.stream の内容（'stale stream'）もスナップショットに含まれない。
  it('isolates cached targets by workspace runtime', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const makeRuntime = async (workspaceId: string, text: string) => {
      const outputFile = path.join(dir, `${workspaceId}.jsonl`);
      await fs.writeFile(
        outputFile,
        `${JSON.stringify(record('one', null, 'user', text))}\n`,
      );
      await fs.writeFile(
        `${outputFile}.stream`,
        `${JSON.stringify({
          v: 1,
          round: 1,
          text: `${text} stale stream`,
          thought: false,
          timestamp: Date.now(),
        })}\n`,
      );
      return {
        workspaceId,
        workspaceCwd: `/workspace/${workspaceId}`,
        sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: {
          getSessionTasksStatus: async () => ({
            v: 1 as const,
            sessionId: 'parent-session',
            now: Date.now(),
            tasks: [
              {
                kind: 'agent' as const,
                id: 'agent-1',
                label: 'agent',
                description: 'agent',
                status: 'completed' as const,
                startTime: Date.now(),
                runtimeMs: 1,
                outputFile,
                isBackgrounded: false,
                toolUseId: 'call-1',
              },
            ],
          }),
        },
      } as unknown as WorkspaceRuntime;
    };
    const firstRuntime = await makeRuntime('workspace-1', 'first workspace');
    const secondRuntime = await makeRuntime('workspace-2', 'second workspace');
    // 【補足】'parent-session' と 'agent-1' をそれぞれ base64url 符号化した仮想セッション ID。
    const sessionId = 'subagent.cGFyZW50LXNlc3Npb24.YWdlbnQtMQ';
    const sessions = new VirtualSubagentSessions();

    const first = await sessions.load(firstRuntime, sessionId);
    const second = await sessions.load(secondRuntime, sessionId);

    expect(first?.workspaceCwd).toBe('/workspace/workspace-1');
    expect(second?.workspaceCwd).toBe('/workspace/workspace-2');
    expect(JSON.stringify(second?.compactedReplay)).toContain(
      'second workspace',
    );
    expect(JSON.stringify(second?.compactedReplay)).not.toContain(
      'first workspace',
    );
    expect(JSON.stringify(second?.compactedReplay)).not.toContain(
      'stale stream',
    );
  });

  // 【補足】速報で配信済みのラウンド 1 と未配信のラウンド 2 が正式ログに一度にまとめて追記された場合、
  // ラウンド 1 だけを重複として除外し、ラウンド 2（'canonical second round'）は配信されること。
  // 重複除去がバッチ全体を捨ててしまうバグの回帰テスト。ここは refreshLive() を呼ばず、実行中タスクの
  // 定期ポーリングで追記が拾われるのを待っている。
  it('keeps later canonical rounds when one streamed round is reconciled', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('one', null, 'user', 'task'))}\n`,
    );
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-batch',
        round: 1,
        text: 'streamed first round',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    const runtime = {
      workspaceId: 'workspace-batch',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'agent-batch',
              label: 'agent',
              description: 'agent',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-batch',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      'parent-session',
      'call-batch',
    );
    const loaded = await sessions.load(runtime, resolved!.sessionId);
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded!.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('replay_complete');

    await fs.appendFile(
      outputFile,
      `${JSON.stringify({
        ...record('two', 'one', 'assistant', 'streamed first round'),
        agentRunId: 'run-batch',
        agentRound: 1,
      })}\n${JSON.stringify({
        ...record('three', 'two', 'assistant', 'canonical second round'),
        agentRunId: 'run-batch',
        agentRound: 2,
      })}\n`,
    );

    const update = await iterator.next();
    abort.abort();
    await iterator.return?.();
    expect(JSON.stringify(update.value)).toContain('canonical second round');
  });

  // 【補足】2 回目の load() のスナップショットに含まれた内容（'between snapshots'）は、その lastEventId で購読した
  // ときのリプレイ（replay_complete までのイベント）で再送されないこと。同じラウンドの速報が後から書かれても、
  // 正式ログで確定済みなので重複配信しない。
  it('does not replay a second load snapshot again on subscribe', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subagent-'));
    tempDirs.push(dir);
    const outputFile = path.join(dir, 'agent.jsonl');
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('one', null, 'user', 'task'))}\n`,
    );
    const runtime = {
      workspaceId: 'workspace-reload',
      workspaceCwd: '/workspace',
      sessionRuntimeBaseDir: Storage.getRuntimeBaseDir(),
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: 'parent-session',
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'agent-reload',
              label: 'agent',
              description: 'agent',
              status: 'running' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: false,
              toolUseId: 'call-reload',
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      'parent-session',
      'call-reload',
    );
    await sessions.load(runtime, resolved!.sessionId);
    await fs.appendFile(
      outputFile,
      `${JSON.stringify({
        ...record('two', 'one', 'assistant', 'between snapshots'),
        agentRunId: 'run-reload',
        agentRound: 1,
      })}\n`,
    );

    const loaded = await sessions.load(runtime, resolved!.sessionId);
    expect(JSON.stringify(loaded!.compactedReplay)).toContain(
      'between snapshots',
    );
    await fs.writeFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        runId: 'run-reload',
        round: 1,
        text: 'between snapshots',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded!.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    // 【補足】replay_complete が来るまでのイベント（購読開始時のリプレイ分）を集める。
    const replayed: unknown[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.value?.type === 'replay_complete') break;
      replayed.push(next.value);
    }
    abort.abort();
    await iterator.return?.();
    expect(JSON.stringify(replayed)).not.toContain('between snapshots');
  });

  // 【補足】状態とメトリクスの組み合わせ方の検証:
  // - 実行中はライブタスクの統計値（totalTokens 123、durationMs 500）と running 状態を返す。
  // - タスクが completed になったら、状態はタスクのものを保ちつつ、親トランスクリプトのツール結果にある
  //   終了時メトリクス（totalTokens 999）で補う（ツール結果側の status 'running' には引きずられない）。
  // - 終了後は .stream をポーリングしない: 速報を追記しても、偽タイマーで 1 秒進めて next() が解決しないことで確認する。
  // Storage.runWithRuntimeBaseDir で一時ディレクトリを runtime 基点にし、親トランスクリプトのパスを本番と同じ規則で求めている。
  it('keeps task status while supplementing terminal metrics', async () => {
    const runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-subagent-runtime-'),
    );
    tempDirs.push(runtimeDir);
    const workspaceCwd = path.join(runtimeDir, 'workspace');
    const projectDir = Storage.runWithRuntimeBaseDir(
      runtimeDir,
      workspaceCwd,
      () => new Storage(workspaceCwd).getProjectDir(),
    );
    const parentSessionId = 'running-parent';
    const toolCallId = 'call-running';
    const outputFile = path.join(runtimeDir, 'running-agent.jsonl');
    await fs.mkdir(path.join(projectDir, 'chats'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, 'chats', `${parentSessionId}.jsonl`),
      `${JSON.stringify({
        ...record('result', null, 'user', ''),
        sessionId: parentSessionId,
        type: 'tool_result',
        toolCallResult: {
          callId: toolCallId,
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            status: 'running',
            executionSummary: { totalTokens: 999 },
          },
        },
      })}\n`,
    );
    await fs.writeFile(
      outputFile,
      `${JSON.stringify(record('child', null, 'user', 'task'))}\n`,
    );
    let taskStatus: 'running' | 'completed' = 'running';
    const runtime = {
      workspaceId: 'running-workspace',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['QWEN_RUNTIME_DIR'],
        effectiveEnv: { QWEN_RUNTIME_DIR: runtimeDir },
      },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: parentSessionId,
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'general-purpose-running',
              label: 'running agent',
              description: 'running agent',
              status: taskStatus,
              startTime: Date.now(),
              runtimeMs: 1,
              stats: { totalTokens: 123, toolUses: 1, durationMs: 500 },
              outputFile,
              isBackgrounded: false,
              toolUseId: toolCallId,
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;

    const sessions = new VirtualSubagentSessions();
    const resolved = await sessions.resolve(
      runtime,
      parentSessionId,
      toolCallId,
    );

    expect(resolved).toMatchObject({
      status: 'running',
      durationMs: 500,
      totalTokens: 123,
    });
    const loaded = await sessions.load(runtime, resolved!.sessionId);
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, resolved!.sessionId, {
      signal: abort.signal,
      lastEventId: loaded!.lastEventId,
    });
    const iterator = stream![Symbol.asyncIterator]();
    expect((await iterator.next()).value?.type).toBe('replay_complete');

    taskStatus = 'completed';
    await fs.appendFile(
      outputFile,
      `${JSON.stringify(
        record('final', 'child', 'assistant', 'final canonical output'),
      )}\n`,
    );
    expect(
      await sessions.resolve(runtime, parentSessionId, toolCallId),
    ).toMatchObject({ status: 'completed', totalTokens: 999 });
    await activeTarget(sessions).refreshLive();
    const finalUpdate = await iterator.next();
    expect(JSON.stringify(finalUpdate?.value)).toContain(
      'final canonical output',
    );

    await fs.appendFile(
      `${outputFile}.stream`,
      `${JSON.stringify({
        v: 1,
        round: 1,
        text: 'must not be polled after completion',
        thought: false,
        timestamp: Date.now(),
      })}\n`,
    );
    // 【補足】next() の Promise が解決したかをフラグで観測する（await すると解決するまで止まってしまうため）。
    // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
    const next = iterator.next();
    let settled = false;
    void next.then(() => {
      settled = true;
    });
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    vi.useRealTimers();
    abort.abort();
    await next;
    await iterator.return?.();
  });

  // 【補足】旧形式（ライブタスクに toolUseId が無い）のサブエージェントを、ツール呼び出し ID から解決するケース。
  // 親トランスクリプトの agent ツール呼び出しの prompt と、サブエージェントのログ先頭の user メッセージを突き合わせて
  // 対応するエージェント（general-purpose-random）を特定する。親のツール結果は status 'background'
  // （バックグラウンド起動しただけ）だが、サイドカー（.meta.json）の終了状態 completed を優先し、
  // 時間やトークン数は親のツール結果の executionSummary から補うこと。
  it('keeps terminal legacy sidecar status over the background launch result', async () => {
    const runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-subagent-runtime-'),
    );
    tempDirs.push(runtimeDir);
    const workspaceCwd = path.join(runtimeDir, 'workspace');
    const projectDir = Storage.runWithRuntimeBaseDir(
      runtimeDir,
      workspaceCwd,
      () => new Storage(workspaceCwd).getProjectDir(),
    );
    const parentSessionId = 'legacy-parent';
    const toolCallId = 'call-old';
    const prompt = 'legacy launch prompt';
    await fs.mkdir(path.join(projectDir, 'chats'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, 'chats', `${parentSessionId}.jsonl`),
      `${JSON.stringify({
        ...record('root', null, 'assistant', ''),
        sessionId: parentSessionId,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: toolCallId,
                name: 'agent',
                args: {
                  description: 'legacy task',
                  prompt,
                  subagent_type: 'general-purpose',
                },
              },
            },
          ],
        },
      })}\n${JSON.stringify({
        ...record('result', 'root', 'user', ''),
        sessionId: parentSessionId,
        type: 'tool_result',
        toolCallResult: {
          callId: toolCallId,
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            status: 'background',
            tokenCount: 123,
            executionSummary: {
              totalDurationMs: 88_610,
              totalTokens: 1_234,
              inputTokens: 1_000,
              outputTokens: 234,
              cachedTokens: 800,
            },
          },
        },
      })}\n`,
    );
    const sessionDir = getSubagentSessionDir(projectDir, parentSessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const outputFile = path.join(
      sessionDir,
      'agent-general-purpose-random.jsonl',
    );
    await fs.writeFile(
      outputFile,
      `${JSON.stringify({
        ...record('child', null, 'user', prompt),
        sessionId: parentSessionId,
      })}\n`,
    );
    await fs.writeFile(
      outputFile.replace(/\.jsonl$/, '.meta.json'),
      JSON.stringify({
        agentId: 'general-purpose-random',
        agentType: 'general-purpose',
        description: 'legacy task',
        parentSessionId,
        parentAgentId: null,
        createdAt: new Date().toISOString(),
        status: 'completed',
      }),
    );
    const runtime = {
      workspaceId: 'legacy-workspace',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['QWEN_RUNTIME_DIR'],
        effectiveEnv: { QWEN_RUNTIME_DIR: runtimeDir },
      },
      bridge: {
        getSessionTasksStatus: async () => ({
          v: 1 as const,
          sessionId: parentSessionId,
          now: Date.now(),
          tasks: [
            {
              kind: 'agent' as const,
              id: 'general-purpose-random',
              label: 'legacy task',
              description: 'legacy task',
              status: 'completed' as const,
              startTime: Date.now(),
              runtimeMs: 1,
              outputFile,
              isBackgrounded: true,
            },
          ],
        }),
      },
    } as unknown as WorkspaceRuntime;

    const resolved = await new VirtualSubagentSessions().resolve(
      runtime,
      parentSessionId,
      toolCallId,
    );

    expect(parseVirtualSubagentSessionId(resolved!.sessionId)?.agentId).toBe(
      'general-purpose-random',
    );
    expect(resolved).toMatchObject({
      status: 'completed',
      durationMs: 88_610,
      totalTokens: 1_234,
      inputTokens: 1_000,
      outputTokens: 234,
      cachedTokens: 800,
    });
  });
});

// 【補足】ワークフローから起動されたサブエージェント（ライブのタスク一覧に無く、.meta.json の workflowOwner に
// 所有プロセスの pid とホスト名を持つ）の解決を、親セッションの未ロード/ロード済み × 所有プロセスの生死の
// 4 通りで検証する。%j はパラメータを JSON 形式で表示する。
// - 所有者が同じホストの死んだプロセス（pid 2147483647 は存在しない想定）なら、meta が running でも failed とみなす。
// - 別ホストの所有者や所有者情報が無い場合は生死を確認できないので running のまま。
// - 生きている間は 250ms 間隔のポーリング（setInterval）を 1 つだけ開始し、所有者が死んだら停止（clearInterval）して
//   hasActivePrompt も false になる。
// - meta が completed になれば、durationMs は createdAt から lastUpdatedAt までの差（1000ms）になる。
// - 親 ID が違えば解決されない（undefined）。
it.each([
  { unloaded: false, dead: false },
  { unloaded: true, dead: false },
  { unloaded: false, dead: true },
  { unloaded: true, dead: true },
])(
  'resolves a workflow dispatch with owner state %j',
  async ({ unloaded, dead }) => {
    const runtimeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-workflow-detail-'),
    );
    tempDirs.push(runtimeDir);
    const workspaceCwd = path.join(runtimeDir, 'workspace');
    const projectDir = Storage.runWithRuntimeBaseDir(
      runtimeDir,
      workspaceCwd,
      () => new Storage(workspaceCwd).getProjectDir(),
    );
    const parentSessionId = 'workflow-parent';
    const agentId = 'workflow-agent-1234';
    const sessionDir = getSubagentSessionDir(projectDir, parentSessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const outputFile = path.join(sessionDir, `agent-${agentId}.jsonl`);
    await fs.writeFile(
      outputFile,
      `${JSON.stringify({ ...record('prompt', null, 'user', 'Inspect workflow activity'), sessionId: parentSessionId })}\n`,
    );
    const metaPath = outputFile.replace(/\.jsonl$/, '.meta.json');
    const meta = {
      agentId,
      agentType: 'reviewer',
      description: 'Inspect workflow activity',
      parentSessionId,
      parentAgentId: null,
      createdAt: new Date(1_000).toISOString(),
      status: 'running',
      isBackgrounded: false,
      workflowOwner: {
        pid: dead ? 2147483647 : process.pid,
        hostname: os.hostname(),
      },
    };
    await fs.writeFile(metaPath, JSON.stringify(meta));
    const runtime = {
      workspaceId: 'workflow-workspace',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['QWEN_RUNTIME_DIR'],
        effectiveEnv: { QWEN_RUNTIME_DIR: runtimeDir },
      },
      bridge: {
        getSessionTasksStatus: async () => {
          if (unloaded) throw new SessionNotFoundError(parentSessionId);
          return {
            v: 1,
            sessionId: parentSessionId,
            now: Date.now(),
            tasks: [],
          };
        },
      },
    } as unknown as WorkspaceRuntime;
    const sessions = new VirtualSubagentSessions();
    // 【補足】所有者が生きているケースでは、事前に「別ホストの死んだ pid」と「所有者情報なし」の meta に
    // 一時的に差し替え、どちらも failed にならず running のままであることを確認してから元に戻す。
    if (!dead) {
      await fs.writeFile(
        metaPath,
        JSON.stringify({
          ...meta,
          workflowOwner: {
            pid: 2147483647,
            hostname: `${os.hostname()}-other-host`,
          },
        }),
      );
      expect(
        await sessions.resolve(runtime, parentSessionId, agentId),
      ).toMatchObject({ status: 'running' });
      await fs.writeFile(
        metaPath,
        JSON.stringify({ ...meta, workflowOwner: undefined }),
      );
      expect(
        await sessions.resolve(runtime, parentSessionId, agentId),
      ).toMatchObject({ status: 'running' });
      await fs.writeFile(metaPath, JSON.stringify(meta));
    }
    const running = await sessions.resolve(runtime, parentSessionId, agentId);
    expect(running).toMatchObject({
      taskId: agentId,
      status: dead ? 'failed' : 'running',
    });
    expect(parseVirtualSubagentSessionId(running!.sessionId)).toEqual({
      parentSessionId,
      agentId,
    });
    expect(
      await sessions.resolve(runtime, 'another-parent', agentId),
    ).toBeUndefined();
    const loaded = await sessions.load(runtime, running!.sessionId);
    expect(JSON.stringify(loaded)).toContain('Inspect workflow activity');
    expect(loaded?.hasActivePrompt).toBe(!dead);
    // 【補足】タイマー関数をスパイし、購読開始時にポーリング用の 250ms インターバルが張られたかを数える。
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const abort = new AbortController();
    const stream = await sessions.subscribe(runtime, running!.sessionId, {
      signal: abort.signal,
      lastEventId: 0,
    });
    const iterator = stream![Symbol.asyncIterator]();
    try {
      await iterator.next();
      expect(
        intervals.mock.calls.filter((call) => call[1] === 250),
      ).toHaveLength(dead ? 0 : 1);
      if (!dead) {
        await fs.writeFile(
          metaPath,
          JSON.stringify({
            ...meta,
            workflowOwner: { ...meta.workflowOwner, pid: 2147483647 },
          }),
        );
        expect(
          await sessions.resolve(runtime, parentSessionId, agentId),
        ).toMatchObject({ status: 'failed' });
        expect(cleared).toHaveBeenCalled();
        expect(
          (await sessions.load(runtime, running!.sessionId))?.hasActivePrompt,
        ).toBe(false);
      }
    } finally {
      abort.abort();
      await iterator.return?.();
      intervals.mockRestore();
      cleared.mockRestore();
    }

    await fs.writeFile(
      metaPath,
      JSON.stringify({
        ...meta,
        status: 'completed',
        lastUpdatedAt: new Date(2_000).toISOString(),
      }),
    );
    expect(
      await sessions.resolve(runtime, parentSessionId, agentId),
    ).toMatchObject({
      taskId: agentId,
      status: 'completed',
      durationMs: 1_000,
    });
  },
);
