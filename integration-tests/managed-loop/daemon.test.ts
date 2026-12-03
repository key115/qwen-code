/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readSessionTranscriptSnapshot } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { spawnDaemon, type SpawnedDaemon } from '../cli/_daemon-harness.js';
import { HOSTED_CLI, waitUntil } from '../helpers/hosted-harness-process.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { debugLog, loopEnv, mode, saveEvidence } from './evidence.js';

// 【補足】このファイルの役割: 通常の `qwen serve` デーモン（ACP: Agent Client Protocol 経由で
// クライアントと会話する常駐プロセス）が、Managed 実行エンジン上で「モデル呼び出し → ツール実行 →
// 再度モデル呼び出し」という 1 ターンを正しく回せるかを、実プロセスを起動して確かめる統合テスト。
// 検証の観点:
//   1. セッションのトランスクリプトに executionEngine = managed / verified が記録されること
//   2. read_file ツールの結果（ファイル内容）が 2 回目のモデルリクエストに tool メッセージとして入ること
//   3. デバッグログに「shared agent loop で model round / tool batch を実行した」痕跡が出ること
// MANAGED_LOOP_MODE（evidence.ts の mode）で shared / kernel の 2 通りのループ実装を切り替えて走らせる。
// 実行設定: integration-tests/vitest.managed-loop.config.ts、CI: .github/workflows/managed-agent-loop.yml。
// 本物の LLM の代わりに fake-openai-server.ts の OpenAI 互換フェイクサーバーを使う。

// 【補足】afterEach と it の間で受け渡すためのモジュールスコープ変数。失敗時でも afterEach で
// 証跡（evidence）を保存できるよう、テスト途中で得た値をここへ逐次入れておく。
// passed は it の最後まで到達したときだけ true になり、証跡の status（pass/fail）に使われる。

let root: string;
let daemon: SpawnedDaemon | undefined;
let model: FakeOpenAIServer | undefined;
let passed = false;
let transcriptEvidence: unknown;
let ownerEvidence: unknown;

// 【補足】成否にかかわらず、(1) 証跡 JSON を保存し、(2) デーモンを停止し、(3) フェイクモデルを閉じ、
// (4) 一時ディレクトリを削除する。try/finally を入れ子にしているのは、途中の後始末が例外を
// 投げても後続の後始末を必ず実行するため（Java の try-with-resources に近い意図）。
afterEach(async () => {
  try {
    await saveEvidence('daemon-acp', {
      status: passed ? 'pass' : 'fail',
      stdout: daemon?.stdoutBuf.value,
      stderr: daemon?.stderrBuf.value,
      requests: model?.requests,
      transcript: transcriptEvidence,
      owner: ownerEvidence,
      debug: root ? await debugLog(path.join(root, 'runtime')) : '',
    });
  } finally {
    try {
      await daemon?.dispose();
    } finally {
      await model?.close();
      if (root) await rm(root, { recursive: true, force: true });
    }
  }
});

it(`ordinary daemon runs a Managed ACP tool turn (${mode})`, async () => {
  // 【補足】隔離環境の準備。一時ディレクトリ配下に home（設定置き場）と workspace（作業フォルダ）を作る。
  // realpath で macOS の /var → /private/var のようなシンボリックリンクを解決し、デーモン側が
  // 報告するパスと文字列比較で食い違わないようにしている。
  // sentinel はランダムな目印文字列で、モデルへのリクエストにこの文字列が含まれていれば
  // 「read_file が本当に probe.txt を読んで結果をモデルへ渡した」と判定できる。
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'managed-loop-')));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const runtimeDir = path.join(root, 'runtime');
  await Promise.all([home, workspace].map((dir) => mkdir(dir)));
  const sentinel = `MANAGED_LOOP_READ_${randomUUID()}`;
  const file = path.join(workspace, 'probe.txt');
  await writeFile(file, sentinel);
  await writeFile(path.join(root, 'system.json'), '{}');
  // 【補足】workspace を信頼済みフォルダ（folder trust）として登録する。未信頼だとツール実行などが
  // 制限されるため。settings.json では OpenAI 互換認証を選び、テストに無関係な機能
  // （自動メモリ、自動アップデート、フォローアップ提案、テレメトリ、next speaker 判定）を切って
  // フェイクモデルへの余計なリクエストが混ざらないようにしている。
  await writeFile(
    path.join(home, 'trustedFolders.json'),
    JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
  );
  await writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: true },
      },
      memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false },
      general: { enableAutoUpdate: false },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      model: { skipNextSpeakerCheck: true },
    }),
  );
  // 【補足】フェイクモデルの応答シナリオ:
  //   - stream=false のリクエスト（タイトル生成などの補助呼び出し）には固定文字列 'fixture' を返す
  //   - 1 回目のストリーミング要求: read_file ツール呼び出し（呼び出し ID 'managed-read'）を返す
  //   - 2 回目以降: 最終回答 'MANAGED_ACP_DONE' を返してターンを終える
  let called = false;
  model = await startFakeOpenAIServer(({ body }) => {
    if (body['stream'] !== true) return { content: 'fixture' };
    if (!called) {
      called = true;
      return {
        toolCalls: [
          fakeToolCall('read_file', { file_path: file }, 'managed-read'),
        ],
      };
    }
    return { content: 'MANAGED_ACP_DONE' };
  });
  // 【補足】バンドル済み CLI（HOSTED_CLI = dist/cli.js）でデーモンを起動する
  // （cli/_daemon-harness.ts の spawnDaemon）。env では次を行う:
  //   - loopEnv でテスト対象のループ実装を選ぶ
  //   - HOME / QWEN_HOME / 各種設定パスを一時ディレクトリに向け、開発者の実環境の設定を読まない
  //   - OPENAI_BASE_URL をフェイクサーバーに向ける
  //   - プロキシ設定を空にし、localhost への通信がプロキシ経由にならないようにする
  //   - NODE_OPTIONS を空にし、親プロセス（vitest）由来のオプションを引き継がない
  daemon = await spawnDaemon({
    cliBin: HOSTED_CLI,
    workspaceCwd: workspace,
    bootTimeoutMs: 60_000,
    extraArgs: ['--experimental-paired-engines', '--no-web'],
    env: {
      ...loopEnv,
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: runtimeDir,
      QWEN_CLI_ENTRY: HOSTED_CLI,
      QWEN_SANDBOX: 'false',
      QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'system.json'),
      QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(home, 'trustedFolders.json'),
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_MODELS_DEV_REFRESH: 'off',
      OPENAI_API_KEY: 'fixture-key',
      OPENAI_BASE_URL: model.baseUrl,
      OPENAI_MODEL: 'fixture-model',
      QWEN_MODEL: 'fixture-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      NODE_OPTIONS: '',
    },
  });
  // `spawnDaemon` resolves on the listening line, which the daemon prints
  // before the full runtime is mounted; during that window non-status runtime
  // routes answer 503 `daemon_runtime_starting`, and the protocol documents
  // that code as retryable (docs/developers/qwen-serve-protocol.md). Creating
  // the session here therefore races the mount, so wait for it instead of
  // treating the cold window as a failure. The envelope's human text does not
  // contain the code, so classify on the parsed body.
  //
  // 日本語
  // `spawnDaemon` は待ち受け開始（listening）の行が出た時点で resolve するが、デーモンはその行を
  // ランタイム全体のマウント完了より前に出力する。その間、status 以外のランタイム系ルートは
  // 503 `daemon_runtime_starting` を返し、プロトコル仕様ではこのコードは再試行可能と定義されている
  // （docs/developers/qwen-serve-protocol.md）。したがってここでセッションを作るとマウントと競合
  // （race）するので、起動直後の期間を失敗扱いせず完了を待つ。エラー応答（envelope）の人間向け
  // 文言にはコードが含まれないため、パース済みの body で判定する。
  // 【補足】手順: 最大 30 秒、100ms 間隔で createOrAttachSession を再試行する。
  // 503 + daemon_runtime_starting 以外のエラー、または期限切れなら即座に投げ直す。
  // `(async () => { ... })()` は即時実行の非同期関数で、ループの結果を const に代入するための書き方。
  // approvalMode: 'yolo' はツール実行の承認確認をすべて自動許可するモード（テストで人手承認を避けるため）。
  const session = await (async () => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        return await daemon.client.createOrAttachSession({
          workspaceCwd: workspace,
          sessionScope: 'thread',
          approvalMode: 'yolo',
        });
      } catch (error) {
        const envelope = error as {
          status?: unknown;
          body?: { code?: unknown } | null;
        } | null;
        const starting =
          envelope?.status === 503 &&
          typeof envelope.body === 'object' &&
          envelope.body !== null &&
          envelope.body.code === 'daemon_runtime_starting';
        if (!starting || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  })();
  // 【補足】ディスク上のセッショントランスクリプトを直接読み、このセッションが Managed エンジンの
  // 所有として検証済み（verified）で記録されているかを確認する。ここが崩れると、Managed ではない
  // 旧来の経路で実行されていてもテストが通ってしまう。
  const transcript = new SessionService(workspace, {
    runtimeBaseDir: runtimeDir,
  }).getSessionTranscriptPath(session.sessionId);
  const snapshot = await readSessionTranscriptSnapshot(
    transcript,
    session.sessionId,
    false,
  );
  ownerEvidence = snapshot?.executionEngine;
  expect(snapshot?.executionEngine).toMatchObject({
    status: 'verified',
    engine: 'managed',
  });
  // 【補足】ACP の prompt を送り、ターン完了まで待つ（60 秒でタイムアウト）。
  // 正常にツール呼び出し → 最終回答まで進めば stopReason は 'end_turn' になる。
  const result = await daemon.client.prompt(
    session.sessionId,
    {
      prompt: [{ type: 'text', text: 'Read probe.txt and report completion.' }],
    },
    AbortSignal.timeout(60_000),
    session.clientId,
  );
  expect(result.stopReason).toBe('end_turn');
  // 【補足】ストリーミング要求はちょうど 2 回（ツール呼び出し要求 + 最終回答）のはず。
  // 2 回目の messages に、read_file の結果（sentinel を含む）が tool_call_id 'managed-read' に
  // 紐づく tool メッセージとして入っていることを確認する = ツール結果がモデルへ正しく還流した証拠。
  const requests = model.requests.filter(({ body }) => body['stream'] === true);
  expect(requests).toHaveLength(2);
  const messages = requests[1].body['messages'] as Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
  }>;
  expect(messages).toContainEqual(
    expect.objectContaining({
      role: 'tool',
      tool_call_id: 'managed-read',
      // ACP tool results travel as structured parts, not a bare string.
      // ACP のツール結果は素の文字列ではなく、構造化されたパーツ（配列）として運ばれる。
      content: expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(sentinel) }),
      ]),
    }),
  );
  // 【補足】デーモンの API 経由でもトランスクリプトを取得し、最終回答が記録されていることを確認する。
  // 最後に、デバッグログへ shared agent loop 経由で実行した旨のログが出るまで待つ。
  // ログは非同期にファイルへ書かれるため waitUntil でポーリングしている。
  transcriptEvidence = await daemon.client.getSessionTranscriptPage(
    session.sessionId,
    { clientId: session.clientId },
  );
  expect(JSON.stringify(transcriptEvidence)).toContain('MANAGED_ACP_DONE');
  await waitUntil(async () => {
    const log = await debugLog(runtimeDir);
    return (
      log.includes('[ACP] model round on the shared agent loop') &&
      log.includes('[ACP] tool batch on the shared agent loop')
    );
  });
  passed = true;
});
