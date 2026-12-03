/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Storage, type ChatRecord } from '@qwen-code/qwen-code-core';
import { describe, expect, it } from 'vitest';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { spawnDaemon, type SpawnedDaemon } from './_daemon-harness.js';

// 【補足】このファイルの役割: 「Generated UI（エージェントが生成した UI カード）」の表示状態
// （view state）を daemon 経由で保存・読み出す API `GET/PUT /session/:id/generated-ui/state/:cardId`
// の結合テスト。
// - 状態は revision（版番号）付きで保存され、PUT では baseRevision による楽観的排他制御を行う
//   （古い版を基にした更新は 409 stale）。
// - 保存内容は会話履歴 JSONL に system/generated_ui_state 記録として残り、セッションの
//   再読み込み（load）後も復元される。
// - 状態はセッション単位で分離され、履歴が欠けていて状態を確定できない場合は 503
//   state_unavailable を返す。
// daemon 起動は ./_daemon-harness.ts、フェイク LLM は ../fake-openai-server.ts を使う。

// 【補足】テストで使うカード ID（`gc_` + 22 文字の形式）。
const CARD = 'gc_aaaaaaaaaaaaaaaaaaaaaa';

describe('Generated UI view state through the daemon', () => {
  // 【補足】1 つのテストで以下を順に検証する:
  // 1. capabilities に 'generated_ui_state' があり、新規セッションの状態は revision 0 / value null
  // 2. モデルが応答中（ターン実行中）でも状態を保存できる
  // 3. 楽観的排他制御: 正しい baseRevision なら保存、古い baseRevision なら 409 stale と最新値
  // 4. セッションを閉じて再読み込みしても状態・アーティファクト・会話履歴が残る
  // 5. 別セッションには状態が漏れず、未知のセッションは 404
  // 6. 親記録が欠けた不完全な履歴を読み込んだセッションでは、GET/PUT とも 503 state_unavailable
  it('saves during a running turn, reads back after reload, and stays in its session', async ({
    skip,
  }) => {
    skip(process.platform === 'win32', 'requires the POSIX daemon harness');
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-ui-state-'));
    const workspace = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(home, { recursive: true });

    // 【補足】フェイクモデルの応答を外から「せき止める」仕組み。released は release() が
    // 呼ばれるまで解決しない Promise で、モデルは最初の応答をそれまで返さない。これで
    // 「ターン実行中」の状態を確実に作れる。`let release!:` の `!` は「必ず代入される」ことを
    // コンパイラーに伝える明確な代入アサーション（definite assignment assertion）。
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const fakeModel = await startFakeOpenAIServer(async () => {
      await released;
      return { content: 'done' };
    });
    let daemon: SpawnedDaemon | undefined;
    // 【補足】以下はテスト内の小さなヘルパー群:
    // - call: 認証付き HTTP 呼び出し（本文があれば JSON、clientId があれば X-Qwen-Client-Id を付与）
    // - json: ステータスを検証して JSON 本文を返す
    // - state: 対象セッションのカード状態ルートのパス
    // - create: sessionScope 'thread' で独立した新規セッションを作る
    const call = (
      method: string,
      route: string,
      body?: unknown,
      clientId?: string,
    ) =>
      fetch(`${daemon!.base}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${daemon!.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(clientId ? { 'X-Qwen-Client-Id': clientId } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(60_000),
      });
    const json = async (response: Response, status: number) => {
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(status);
      return body;
    };
    const state = (session: { sessionId: string; clientId: string }) =>
      `/session/${session.sessionId}/generated-ui/state/${CARD}`;
    const create = async () =>
      (await json(
        await call('POST', '/session', {
          cwd: workspace,
          sessionScope: 'thread',
        }),
        200,
      )) as { sessionId: string; clientId: string };

    try {
      daemon = await spawnDaemon({
        workspaceCwd: workspace,
        bootTimeoutMs: 60_000,
        env: {
          HOME: home,
          QWEN_HOME: path.join(home, '.qwen'),
          QWEN_SANDBOX: 'false',
          QWEN_CODE_NO_RELAUNCH: 'true',
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: fakeModel.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      });
      const capabilities = await json(await call('GET', '/capabilities'), 200);
      expect(capabilities.features).toContain('generated_ui_state');

      const session = await create();
      expect(
        await json(
          await call('GET', state(session), undefined, session.clientId),
          200,
        ),
      ).toEqual({ cardId: CARD, revision: 0, value: null });
      const promptOf = (
        target: { sessionId: string; clientId: string },
        text: string,
      ) =>
        call(
          'POST',
          `/session/${target.sessionId}/prompt`,
          { prompt: [{ type: 'text', text }] },
          target.clientId,
        );
      const waitForCompletedTurn = async (response: Response) => {
        const { promptId } = (await json(response, 202)) as {
          promptId: string;
        };
        expect(promptId).toEqual(expect.any(String));
        expect(promptId.length).toBeGreaterThan(0);
        // Admission is asynchronous; closing the session can cancel the turn.
        // 受付は非同期であり、セッションを閉じるとターンがキャンセルされうる。
        // 【補足】そのため reload（セッションを閉じる）前に、ターンが completed になるまで
        // `GET /session/:id/turns/:promptId` をポーリングして待つ。
        await expect
          .poll(
            async () =>
              json(
                await call(
                  'GET',
                  `/session/${session.sessionId}/turns/${encodeURIComponent(promptId)}`,
                  undefined,
                  session.clientId,
                ),
                200,
              ),
            { timeout: 60_000 },
          )
          .toMatchObject({
            promptId,
            state: 'completed',
            resultText: 'done',
          });
      };
      const put = (
        target: { sessionId: string; clientId: string },
        baseRevision: number,
        value: unknown,
      ) => call('PUT', state(target), { baseRevision, value }, target.clientId);

      // A card saves while the model is still answering.
      // モデルがまだ応答中の間にカードを保存する。
      // 【補足】プロンプトを await せずに送り、フェイクモデルにリクエストが届いた（＝ターン実行中）
      // ことを確認してから PUT する。保存後に release() でモデルの応答を解放してターンを完了させる。
      const firstPrompt = promptOf(session, 'first prompt');
      await expect
        .poll(() => fakeModel.requests.length, { timeout: 30_000 })
        .toBeGreaterThan(0);
      expect(
        await json(await put(session, 0, { items: ['Agenda'] }), 200),
      ).toEqual({ outcome: 'saved', cardId: CARD, revision: 1 });
      release();
      await waitForCompletedTurn(await firstPrompt);

      // An artifact registered after a save still lists after reload.
      // 保存後に登録したアーティファクトも、再読み込み後に一覧に出ること。
      // 【補足】続けて baseRevision=1 で revision 2 を保存し、同じ baseRevision=1 での 2 回目の
      // PUT は 409 stale になり、現在の revision と値が返ることを確認する（楽観的排他制御）。
      await json(
        await call(
          'POST',
          `/session/${session.sessionId}/artifacts`,
          { title: 'Notes', url: 'https://example.com/notes' },
          session.clientId,
        ),
        200,
      );
      expect(
        await json(await put(session, 1, { items: ['Agenda', 'Notes'] }), 200),
      ).toEqual({ outcome: 'saved', cardId: CARD, revision: 2 });
      expect(await json(await put(session, 1, 'late'), 409)).toEqual({
        outcome: 'stale',
        cardId: CARD,
        revision: 2,
        value: { items: ['Agenda', 'Notes'] },
      });

      // 【補足】セッションを DELETE で閉じ、`POST /session/:id/load` でディスクの履歴から
      // 読み込み直す。読み込み後は新しい clientId が発行されるので差し替える。
      const reload = async () => {
        expect(
          (
            await call(
              'DELETE',
              `/session/${session.sessionId}`,
              undefined,
              session.clientId,
            )
          ).status,
        ).toBeLessThan(300);
        const loaded = (await json(
          await call('POST', `/session/${session.sessionId}/load`, {
            cwd: workspace,
          }),
          200,
        )) as { clientId: string };
        session.clientId = loaded.clientId;
      };
      const saved = {
        cardId: CARD,
        revision: 2,
        value: { items: ['Agenda', 'Notes'] },
      };

      // The save is the last record; resume, prompt again and reload.
      // 保存が最後の記録になっている状態で再開し、もう一度プロンプトを送ってから再読み込みする。
      // 【補足】「状態保存が履歴の末尾にある場合」と「その後に通常のターンが続く場合」の両方で
      // 復元できることを確かめている。
      await reload();
      expect(
        await json(
          await call('GET', state(session), undefined, session.clientId),
          200,
        ),
      ).toEqual(saved);
      const artifacts = await json(
        await call(
          'GET',
          `/session/${session.sessionId}/artifacts`,
          undefined,
          session.clientId,
        ),
        200,
      );
      expect(JSON.stringify(artifacts)).toContain('https://example.com/notes');
      await waitForCompletedTurn(await promptOf(session, 'second prompt'));
      await reload();
      expect(
        await json(
          await call('GET', state(session), undefined, session.clientId),
          200,
        ),
      ).toEqual(saved);
      const transcript = JSON.stringify(
        await json(
          await call(
            'GET',
            `/session/${session.sessionId}/transcript`,
            undefined,
            session.clientId,
          ),
          200,
        ),
      );
      expect(transcript).toContain('first prompt');
      expect(transcript).toContain('second prompt');

      // 【補足】別セッションからは同じカード ID でも初期状態に見え（セッション分離）、
      // 存在しないセッションの状態取得は 404 になる。
      const other = await create();
      expect(
        await json(
          await call('GET', state(other), undefined, other.clientId),
          200,
        ),
      ).toEqual({ cardId: CARD, revision: 0, value: null });

      const unknown = await call(
        'GET',
        `/session/${randomUUID()}/generated-ui/state/${CARD}`,
        undefined,
        other.clientId,
      );
      expect(unknown.status).toBe(404);

      // Load can replay the readable suffix, but view state can depend on
      // records behind the missing active parent.
      // 読み込み（load）は読める末尾部分を再生できるが、表示状態は欠けたアクティブな親の
      // 向こう側にある記録に依存している可能性がある。
      // 【補足】JSONL の記録は uuid / parentUuid で連結リストのようにつながっている。ここでは
      // 'later-user' の親 'missing-answer' が存在しない履歴ファイルを直接書き込む。状態保存
      // （card-save）は欠けた部分より前にあるので、daemon は状態を確定できず、GET/PUT ともに
      // 503 state_unavailable を返すこと（誤った古い値を返したり上書きしたりしないこと）を検証する。
      const partialId = randomUUID();
      const cwd = realpathSync(workspace);
      const storage = new Storage(cwd, path.join(home, '.qwen'));
      const chatsDir = path.join(storage.getProjectDir(), 'chats');
      const common = {
        sessionId: partialId,
        cwd,
        timestamp: '2026-07-08T00:00:00Z',
        version: '1.0.0',
      };
      const records: ChatRecord[] = [
        {
          ...common,
          uuid: 'first-user',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'show a checklist' }] },
        },
        {
          ...common,
          uuid: 'card-save',
          parentUuid: 'first-user',
          type: 'system',
          subtype: 'generated_ui_state',
          systemPayload: {
            version: 1,
            cardId: CARD,
            revision: 1,
            value: { checked: true },
          },
        },
        {
          ...common,
          uuid: 'later-user',
          parentUuid: 'missing-answer',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'later prompt' }] },
        },
        {
          ...common,
          uuid: 'later-answer',
          parentUuid: 'later-user',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'later answer' }] },
        },
      ];
      mkdirSync(chatsDir, { recursive: true });
      writeFileSync(
        path.join(chatsDir, `${partialId}.jsonl`),
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      const loaded = (await json(
        await call('POST', `/session/${partialId}/load`, { cwd }),
        200,
      )) as { clientId: string };
      const partial = { sessionId: partialId, clientId: loaded.clientId };
      expect(
        await json(
          await call('GET', state(partial), undefined, partial.clientId),
          503,
        ),
      ).toMatchObject({ code: 'state_unavailable' });
      expect(
        await json(await put(partial, 0, { checked: false }), 503),
      ).toMatchObject({
        code: 'state_unavailable',
      });
    } finally {
      // 【補足】途中で失敗してもフェイクモデルの待機を解放してから daemon とサーバーを停止する。
      release();
      await daemon?.dispose();
      await fakeModel.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
