/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` — per-turn assistant feedback → telemetry wire path.
 *
 * Real daemon + real ACP child, model side backed by the local fake
 * OpenAI server (same rig as qwen-serve-streaming.test.ts). Usage
 * statistics are disabled in the spawned daemons so no test data leaves
 * for the production RUM sink; the locally observable proof is the
 * `system/ui_telemetry` chat record `logUserFeedback` appends to the
 * session JSONL.
 *
 * 日本語
 * `qwen serve` — ターンごとのアシスタント応答へのフィードバック → テレメトリ送信経路の検証。
 *
 * 本物の daemon と本物の ACP 子プロセスを使い、モデル側はローカルのフェイク OpenAI サーバーで
 * 代用する（qwen-serve-streaming.test.ts と同じ構成）。起動する daemon では利用統計
 * （usage statistics）を無効にしてあるので、テストデータが本番の RUM 送信先に出ていくことはない。
 * ローカルで観測できる証拠は、`logUserFeedback` がセッションの JSONL に追記する
 * `system/ui_telemetry` のチャット記録である。
 */
// 【補足】このファイルの役割: `POST /session/:id/feedback`（ユーザーが応答に 👍/👎 を付ける API）
// の結合テスト。
// - 評価 'up' は rating=3（GOOD）、'down' は rating=1（BAD）として user_feedback イベントになる。
// - 検証は会話履歴ファイル `<projectDir>/chats/<sessionId>.jsonl` に書かれる ui_telemetry 記録を
//   読んで行う（外部送信は無効化しているため）。
// - 不正なリクエスト本文は 400、未知のセッションは 404、設定 ui.enableUserFeedback=false では
//   recorded:false を返し何も記録しない。
// - daemon 起動は ./_daemon-harness.ts、フェイク LLM は ../fake-openai-server.ts、
//   クライアントは @qwen-code/sdk の DaemonClient を使う。
import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk';
import { isNonBlockingAccepted } from '@qwen-code/sdk/daemon';
import { Storage } from '@qwen-code/qwen-code-core';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  makeTempWorkspace,
  spawnDaemon,
  writeWorkspaceSettings,
  type SpawnedDaemon,
} from './_daemon-harness.js';

const TOKEN = 'feedback-integ-secret';

// 【補足】Windows とコンテナサンドボックス実行時はスイート全体をスキップする。
const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  );
const describePOSIX = SKIP ? describe.skip : describe;

interface FeedbackRecord {
  sessionId: string;
  uiEvent: Record<string, unknown>;
}

// 【補足】Rig はテスト用の「装置一式」。起動済み daemon、SDK クライアント、一時ディレクトリと、
// フィードバック記録の読み取り・フィードバック送信・1 ターン完了までの実行を行う関数をまとめたもの。
interface Rig {
  client: DaemonClient;
  base: string;
  workspaceDir: string;
  homeDir: string;
  spawned: SpawnedDaemon;
  feedbackRecords: (sessionId: string) => FeedbackRecord[];
  postFeedback: (
    sessionId: string,
    body: unknown,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  completeTurn: (sessionId: string) => Promise<string>;
}

let fakeServer: FakeOpenAIServer;

// 【補足】一時 HOME とワークスペースを作り、隔離した環境変数で daemon を起動して Rig を返す。
// opts.workspaceSettings を渡すと、ワークスペースの .qwen/settings.json に書き込んでから起動する。
async function startRig(opts: {
  workspaceSettings?: Record<string, unknown>;
}): Promise<Rig> {
  const homeDir = makeTempWorkspace('feedback-home');
  const workspaceDir = makeTempWorkspace('feedback-ws');
  const qwenHome = path.join(homeDir, '.qwen');
  mkdirSync(qwenHome, { recursive: true });
  if (opts.workspaceSettings) {
    writeWorkspaceSettings(workspaceDir, opts.workspaceSettings);
  }
  const spawned = await spawnDaemon({
    workspaceCwd: workspaceDir,
    // Feedback, not host-load admission, is under test here. Do not let a
    // shared runner's real load change this fixture's outcome.
    // ここで検証するのはフィードバックであり、ホスト負荷による受付制御ではない。
    // 共有 CI ランナーの実際の負荷でこのフィクスチャの結果が変わらないようにする。
    extraArgs: ['--no-load-admission'],
    token: TOKEN,
    bootTimeoutMs: 30_000,
    // Hermetic rig: host-session leakage (QWEN_RUNTIME_DIR above all)
    // would redirect the daemon's storage away from the temp HOME.
    // 外部から隔離された（hermetic）構成: ホスト側セッションの環境変数が漏れ込むと
    // （特に QWEN_RUNTIME_DIR）、daemon の保存先が一時 HOME から外れてしまう。
    // 【補足】envDrop の正規表現に一致する継承環境変数（QWEN_*, OPENAI_*, DASHSCOPE*, プロキシ設定）
    // を取り除いてから、下の env で必要なものだけを設定する。
    envDrop: [/^QWEN_/, /^OPENAI_/, /^DASHSCOPE/, /^(https?|all)_proxy$/i],
    env: {
      HOME: homeDir,
      QWEN_HOME: qwenHome,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: fakeServer.baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
      // Keep test events out of the production RUM sink; the local
      // ui_telemetry chat record is the assertion seam.
      // テストのイベントを本番の RUM 送信先に送らない。ローカルの ui_telemetry チャット記録を
      // アサーションの観測点（seam）にする。
      QWEN_USAGE_STATISTICS_ENABLED: 'false',
    },
  });
  const { client, base } = spawned;
  const headers = {
    Authorization: `Bearer ${TOKEN}`,
    'Content-Type': 'application/json',
  };

  // The daemon canonicalizes the workspace by realpath (macOS `/var` →
  // `/private/var`), so the session JSONL lands under the realpath'd project
  // hash. Mirror that here, or the polls below read a directory nothing
  // writes and never observe the record (same seam as the harness's
  // mcpApprovals keying).
  //
  // 日本語
  // daemon はワークスペースを realpath で正規化する（macOS では `/var` → `/private/var`）ため、
  // セッションの JSONL は realpath したパスのプロジェクトハッシュ配下に書かれる。ここでも同じ
  // 正規化をしないと、下のポーリングは誰も書き込まないディレクトリを読み続け、記録を観測できない
  // （ハーネスの mcpApprovals のキー付けと同じ注意点）。
  const canonicalWorkspaceDir = realpathSync(workspaceDir);
  // Match the rig's explicit HOME without letting an inherited
  // QWEN_RUNTIME_DIR redirect this observer to the host profile.
  // Rig で明示した HOME に合わせる。継承された QWEN_RUNTIME_DIR によって、この観測側が
  // ホストのプロファイルを見に行ってしまわないようにする。
  // 【補足】runWithResolvedRuntimeBaseDir はコールバック実行中だけ runtime の基準ディレクトリを
  // qwenHome に固定する core の Storage の静的メソッド。
  const projectDir = Storage.runWithResolvedRuntimeBaseDir(qwenHome, () =>
    new Storage(canonicalWorkspaceDir).getProjectDir(),
  );
  // 【補足】セッションの JSONL を 1 行ずつ JSON として読み、type='system' かつ
  // subtype='ui_telemetry' で、イベント名が 'qwen-code.user_feedback' の記録だけを抽出する。
  // ファイルがまだ無ければ空配列、壊れた行は読み飛ばす。
  const feedbackRecords = (sessionId: string): FeedbackRecord[] => {
    let raw: string;
    try {
      raw = readFileSync(
        path.join(projectDir, 'chats', `${sessionId}.jsonl`),
        'utf8',
      );
    } catch {
      return [];
    }
    const records: FeedbackRecord[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (record['type'] !== 'system' || record['subtype'] !== 'ui_telemetry')
        continue;
      const payload = record['systemPayload'] as
        | { uiEvent?: Record<string, unknown> }
        | undefined;
      const uiEvent = payload?.uiEvent;
      // logUserFeedback normalizes the class's `user_feedback` name to the
      // canonical `qwen-code.user_feedback` before the chat record is cut.
      // logUserFeedback は、チャット記録を作る前にイベントクラスの名前 `user_feedback` を
      // 正規名 `qwen-code.user_feedback` に変換する。
      if (uiEvent?.['event.name'] !== 'qwen-code.user_feedback') continue;
      records.push({ sessionId: record['sessionId'] as string, uiEvent });
    }
    return records;
  };

  // 【補足】`POST /session/:id/feedback` を送り、ステータスと JSON 本文を返す。
  // 本文が JSON でない場合（エラーページ等）は空オブジェクトにする。
  const postFeedback = async (sessionId: string, body: unknown) => {
    const res = await fetch(`${base}/session/${sessionId}/feedback`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    let parsed: Record<string, unknown> = {};
    try {
      parsed = (await res.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON error page */
      // JSON ではないエラーページ（解析失敗は無視する）。
    }
    return { status: res.status, body: parsed };
  };

  // 【補足】非ブロッキングでプロンプトを送り（受付だけして即座に promptId を返す）、
  // `GET /session/:id/turns/:promptId` を expect.poll で最大 30 秒ポーリングして、
  // ターンが completed / end_turn になるまで待つ。フィードバックは完了したターン（promptId）に
  // 対して付けるので、各テストの前提条件として使う。
  const completeTurn = async (sessionId: string): Promise<string> => {
    const accepted = await client.promptNonBlocking(sessionId, {
      prompt: [{ type: 'text', text: 'feedback e2e turn' }],
    });
    if (!isNonBlockingAccepted(accepted)) {
      throw new Error('prompt was not accepted');
    }
    const promptId = accepted.promptId;
    await expect
      .poll(
        async () => {
          const res = await fetch(
            `${base}/session/${sessionId}/turns/${promptId}`,
            { headers },
          );
          if (!res.ok) return { status: res.status };
          return (await res.json()) as Record<string, unknown>;
        },
        { timeout: 30_000 },
      )
      .toMatchObject({ state: 'completed', stopReason: 'end_turn' });
    return promptId;
  };

  return {
    client,
    base,
    workspaceDir,
    homeDir,
    spawned,
    feedbackRecords,
    postFeedback,
    completeTurn,
  };
}

async function stopRig(rig: Rig | undefined): Promise<void> {
  if (!rig) return;
  await rig.spawned.dispose();
  rmSync(rig.homeDir, { recursive: true, force: true });
  rmSync(rig.workspaceDir, { recursive: true, force: true });
}

beforeAll(async () => {
  if (SKIP) return;
  fakeServer = await startFakeOpenAIServer(() => ({
    content: 'feedback e2e answer',
  }));
}, 30_000);

afterAll(async () => {
  await fakeServer?.close();
});

// 【補足】フィードバック有効（既定）の daemon に対するテスト群。daemon はスイートで 1 つを共有し、
// 各テストは sessionScope: 'thread' で独立したセッションを作って最後に閉じる。
describePOSIX('qwen serve — assistant feedback telemetry', () => {
  let rig: Rig;

  beforeAll(async () => {
    if (SKIP) return;
    rig = await startRig({});
  }, 60_000);

  afterAll(async () => {
    await stopRig(rig);
  });

  // 【補足】`GET /capabilities` の features に 'session_turn_feedback' が含まれ、クライアントが
  // この機能の有無を判定できることを検証する。
  it('advertises the session_turn_feedback capability', async () => {
    const res = await fetch(`${rig.base}/capabilities`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { features: string[] };
    expect(body.features).toContain('session_turn_feedback');
  });

  // 【補足】rating: 'up' を送ると 200 {recorded:true} が返り、JSONL に user_feedback 記録が
  // 1 件増え、その内容（rating=3、モデル名、prompt_id、承認モードなど）が正しいことを検証する。
  it('records a satisfied mark as user_feedback with GOOD(3)', async () => {
    const session = await rig.client.createOrAttachSession({
      workspaceCwd: rig.workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const promptId = await rig.completeTurn(session.sessionId);
      const before = rig.feedbackRecords(session.sessionId).length;

      const { status, body } = await rig.postFeedback(session.sessionId, {
        promptId,
        rating: 'up',
      });

      expect(status).toBe(200);
      expect(body).toEqual({ recorded: true });
      await expect
        .poll(() => rig.feedbackRecords(session.sessionId).length, {
          timeout: 10_000,
        })
        .toBe(before + 1);
      const record = rig.feedbackRecords(session.sessionId).at(-1)!;
      expect(record.sessionId).toBe(session.sessionId);
      expect(record.uiEvent).toMatchObject({
        'event.name': 'qwen-code.user_feedback',
        session_id: session.sessionId,
        rating: 3,
        model: 'fake-model',
        prompt_id: promptId,
      });
      expect(record.uiEvent['approval_mode']).toBeTruthy();
    } finally {
      await rig.client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);

  // 【補足】rating: 'down' が rating=1（BAD）として記録されることを検証する。
  it('records a dissatisfied mark as BAD(1)', async () => {
    const session = await rig.client.createOrAttachSession({
      workspaceCwd: rig.workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const promptId = await rig.completeTurn(session.sessionId);

      const { status, body } = await rig.postFeedback(session.sessionId, {
        promptId,
        rating: 'down',
      });

      expect(status).toBe(200);
      expect(body).toEqual({ recorded: true });
      await expect
        .poll(
          () =>
            rig
              .feedbackRecords(session.sessionId)
              .filter((r) => r.uiEvent['prompt_id'] === promptId).length,
          { timeout: 10_000 },
        )
        .toBe(1);
      const record = rig
        .feedbackRecords(session.sessionId)
        .find((r) => r.uiEvent['prompt_id'] === promptId)!;
      expect(record.uiEvent['rating']).toBe(1);
    } finally {
      await rig.client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);

  // 【補足】promptId 欠落・空文字・数値、rating が未知の値・null・欠落といった不正な本文は
  // すべて 400 になり、記録が 1 件も増えないことを検証する（入力バリデーション）。
  it('rejects invalid bodies with 400 and emits nothing', async () => {
    const session = await rig.client.createOrAttachSession({
      workspaceCwd: rig.workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const promptId = await rig.completeTurn(session.sessionId);
      const before = rig.feedbackRecords(session.sessionId).length;
      const invalid = [
        { rating: 'up' },
        { promptId: '', rating: 'up' },
        { promptId: 42, rating: 'up' },
        { promptId, rating: 'fine' },
        { promptId, rating: null },
        { promptId },
      ];
      for (const body of invalid) {
        const res = await rig.postFeedback(session.sessionId, body);
        expect(res.status).toBe(400);
      }
      expect(rig.feedbackRecords(session.sessionId)).toHaveLength(before);
    } finally {
      await rig.client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);

  // 【補足】存在しないセッション ID には 404 を返し、プライマリ（既定）セッションへ
  // 黙ってフォールバックしないことを検証する（別セッションに誤記録しないため）。
  it('refuses an unknown session without a primary fallback', async () => {
    const { status } = await rig.postFeedback(
      '00000000-0000-4000-a000-011111100000',
      { promptId: 'prompt-x', rating: 'up' },
    );
    expect(status).toBe(404);
  });

  it('still records locally when usage statistics are disabled', async () => {
    // This rig runs with QWEN_USAGE_STATISTICS_ENABLED=false: the RUM sink
    // is absent (existing QwenLogger gate), but emission into the logger
    // pipeline and the local chat record must still happen.
    // この Rig は QWEN_USAGE_STATISTICS_ENABLED=false で動いている: RUM 送信先は存在しない
    // （既存の QwenLogger のゲート）が、ロガーのパイプラインへの発行とローカルのチャット記録は
    // それでも行われなければならない。
    const session = await rig.client.createOrAttachSession({
      workspaceCwd: rig.workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const promptId = await rig.completeTurn(session.sessionId);
      const { status, body } = await rig.postFeedback(session.sessionId, {
        promptId,
        rating: 'up',
      });
      expect(status).toBe(200);
      expect(body).toEqual({ recorded: true });
      await expect
        .poll(
          () =>
            rig
              .feedbackRecords(session.sessionId)
              .filter((r) => r.uiEvent['prompt_id'] === promptId).length,
          { timeout: 10_000 },
        )
        .toBe(1);
    } finally {
      await rig.client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);
});

// 【補足】ワークスペース設定 ui.enableUserFeedback=false の daemon では、フィードバック API は
// 200 {recorded:false} を返して何も記録しないことを検証する（ユーザーが収集を無効化できる）。
describePOSIX('qwen serve — feedback collection suppressed', () => {
  let rig: Rig;

  beforeAll(async () => {
    if (SKIP) return;
    rig = await startRig({
      workspaceSettings: { ui: { enableUserFeedback: false } },
    });
  }, 60_000);

  afterAll(async () => {
    await stopRig(rig);
  });

  it('returns recorded:false and emits nothing when the setting is off', async () => {
    const session = await rig.client.createOrAttachSession({
      workspaceCwd: rig.workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const promptId = await rig.completeTurn(session.sessionId);

      const { status, body } = await rig.postFeedback(session.sessionId, {
        promptId,
        rating: 'up',
      });

      expect(status).toBe(200);
      expect(body).toEqual({ recorded: false });
      // Give a stray append time to land before asserting absence.
      // 「無いこと」を検証する前に、紛れ込んだ追記があれば反映されるだけの時間（500ms）を待つ。
      await new Promise((r) => setTimeout(r, 500));
      expect(rig.feedbackRecords(session.sessionId)).toHaveLength(0);
    } finally {
      await rig.client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);
});
