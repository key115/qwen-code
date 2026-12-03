/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { TestRig, type } from '../test-helper.js';

// 【補足】このファイルの役割:
// 外部コンテキスト連携（integrations/external-context）の「自動検索（auto-recall）」機能の E2E テスト。
// auto-recall は UserPromptSubmit フック（ユーザーがプロンプトを送信した瞬間に走るフック）として動き、
// 1. ユーザーが入力した文をクエリとして外部の検索プロバイダー（ここではテスト内の HTTP サーバー）に問い合わせ、
// 2. 返ってきた検索結果を「信頼できない外部コンテキスト（untrusted_external_context）」として
//    モデルへのリクエストに追加する。
// このテストでは、偽の検索プロバイダーと偽の OpenAI 互換サーバー（../fake-openai-server.ts）を立て、
// - プロバイダーに「入力したままの文」が Bearer トークン付きで送られること（@ファイル展開後の中身は送らない）
// - 検索結果がユーザーメッセージ側に入り、システムメッセージ側には入らないこと
// を検証する。フック本体は integrations/external-context/src/auto-recall.ts（ビルド後 dist/auto-recall.js）。

// Container sandbox (QWEN_SANDBOX=docker/podman): the CLI runs inside the
// container and cannot reach the host-loopback context provider and fake
// model this test binds, nor the host-absolute Hook paths it pins. Skip under
// any container sandbox, matching the cron-interactive precedent.
//
// 日本語
// コンテナサンドボックス（QWEN_SANDBOX=docker/podman）では CLI がコンテナ内で動くため、このテストが
// ホストのループバック（127.0.0.1）で待ち受ける検索プロバイダーや偽モデルに到達できず、テストが固定する
// ホスト上の絶対パスのフックも参照できない。cron-interactive の前例にならい、コンテナサンドボックスでは
// すべてスキップする。
const SANDBOX_MODE = process.env['QWEN_SANDBOX']?.toLowerCase().trim();
const IS_SANDBOX = Boolean(
  SANDBOX_MODE && SANDBOX_MODE !== 'false' && SANDBOX_MODE !== '0',
);

// 【補足】テスト中に書き換える環境変数の一覧。beforeEach で元の値を保存し、afterEach で必ず戻す。
// 子プロセス（CLI）は process.env を引き継いで起動するので、これらで設定ファイルの場所や
// 認証トークンを差し替えている。`as const` は配列を読み取り専用のリテラル型のタプルにする指定。
const ENVIRONMENT_KEYS = [
  'QWEN_HOME',
  'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  'QWEN_EXTERNAL_CONTEXT_CONFIG',
  'CONTEXT_TOKEN',
  'NO_PROXY',
  'no_proxy',
] as const;

(IS_SANDBOX ? describe.skip : describe)('external context auto recall', () => {
  let fakeModel: FakeOpenAIServer | undefined;
  let closeContextProvider: (() => Promise<void>) | undefined;
  let rig: TestRig;
  let savedEnvironment: Map<string, string | undefined>;

  beforeEach(() => {
    rig = new TestRig();
    savedEnvironment = new Map(
      ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]),
    );
  });

  afterEach(async () => {
    await fakeModel?.close();
    fakeModel = undefined;
    await closeContextProvider?.();
    closeContextProvider = undefined;
    await rig.cleanup();
    for (const [key, value] of savedEnvironment) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  // 【補足】テストの流れ:
  // 1. 偽の検索プロバイダー（HTTP サーバー）をランダムポートで起動し、受けたリクエストを記録する。
  // 2. 一時ディレクトリに settings.json（フック登録）・system-settings.json・trustedFolders.json・
  //    external-context.json（プロバイダー設定）と、@ 参照されるファイル context.txt を作る。
  // 3. 環境変数で各設定ファイルの場所を CLI に教え、偽モデルに向けて対話モードで起動する。
  // 4. "@context.txt ..." を送信し、プロバイダーへのリクエストと偽モデルへのリクエストの中身を検査する。
  // 「カナリア（canary）」は、どこに混入したかを追跡するための目印文字列。
  it('retrieves from the submitted prompt and adds results to the model request', async () => {
    const submittedPrompt = '@context.txt Explain the repository policy.';
    const fileCanary = 'EXPANDED_FILE_CANARY_AUTO_RECALL';
    const resultCanary = 'EXTERNAL_CONTEXT_RESULT_CANARY';
    const providerRequests: Array<{
      authorization: string | undefined;
      body: unknown;
    }> = [];
    // 【補足】偽の検索プロバイダー（generic-http-search-v1 形式）。リクエスト本文をすべて読み込み
    // （`for await` でストリームのチャンクを順に受け取る）、Authorization ヘッダーと本文を記録してから、
    // 目印入りの検索結果 1 件を JSON で返す。
    const contextProvider = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      providerRequests.push({
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          items: [{ id: 'policy', content: resultCanary }],
        }),
      );
    });
    // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。listen のコールバック形式の API を
    // Promise で包み、待ち受け開始まで await できるようにしている。
    await new Promise<void>((resolve, reject) => {
      contextProvider.once('error', reject);
      contextProvider.listen(0, '127.0.0.1', resolve);
    });
    closeContextProvider = () =>
      new Promise<void>((resolve, reject) => {
        contextProvider.close((error) => (error ? reject(error) : resolve()));
      });

    await rig.setup('external-context-auto-recall', {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        security: {
          auth: {
            selectedType: 'openai',
          },
        },
      },
    });
    // 【補足】テスト専用の QWEN_HOME（通常は ~/.qwen）配下に各設定ファイルを置く。
    // hookPath はビルド済みの auto-recall フック、systemSettingsSourcePath は管理者向けの
    // システム設定サンプル（自動メモリ等を無効化し、フックを有効にした構成）を指す。
    const qwenHome = join(rig.testDir!, '.qwen-home');
    const trustedFoldersPath = join(qwenHome, 'trustedFolders.json');
    const configPath = join(qwenHome, 'external-context.json');
    const hookPath = join(
      import.meta.dirname,
      '..',
      '..',
      'integrations',
      'external-context',
      'dist',
      'auto-recall.js',
    );
    const systemSettingsSourcePath = join(
      import.meta.dirname,
      '..',
      '..',
      'integrations',
      'external-context',
      'examples',
      'managed-auto-recall-system-settings.json',
    );
    const systemSettingsPath = join(qwenHome, 'system-settings.json');
    // 【補足】フックとして実行するコマンド。現在の Node 実行ファイル（process.execPath）で auto-recall.js を
    // 起動する。パスに空白や引用符が含まれても壊れないよう、OS ごとのシェルに合わせてエスケープしている
    // （POSIX は exec で sh を Node に置き換え、Windows は PowerShell の & 演算子で実行）。timeout の単位は秒。
    const hook =
      process.platform === 'win32'
        ? {
            type: 'command',
            command: `& '${escapePowerShell(process.execPath)}' '${escapePowerShell(hookPath)}'`,
            shell: 'powershell',
            timeout: 8,
          }
        : {
            type: 'command',
            command: `exec '${escapePosix(process.execPath)}' '${escapePosix(hookPath)}'`,
            timeout: 8,
          };

    // 【補足】ユーザー設定: すべてのプロンプト送信（matcher '*'）で上のフックを実行する。
    // trustedFolders.json でテストディレクトリを信頼済みにしないと、フックは実行されない。
    rig.mkdir('.qwen-home');
    rig.createFile(
      '.qwen-home/settings.json',
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ matcher: '*', hooks: [hook] }],
        },
      }),
    );
    rig.createFile(
      '.qwen-home/system-settings.json',
      await readFile(systemSettingsSourcePath, 'utf8'),
    );
    rig.createFile(
      '.qwen-home/trustedFolders.json',
      JSON.stringify({ [rig.testDir!]: 'TRUST_FOLDER' }),
    );
    // 【補足】外部コンテキスト設定（version 2）。auto-recall はテストディレクトリ配下でだけ動き、
    // 1.5 秒で打ち切る。プロバイダーは上で起動した HTTP サーバーで、認証トークンは環境変数
    // CONTEXT_TOKEN から読む（設定ファイルに秘密を直接書かない設計）。
    const address = contextProvider.address() as AddressInfo;
    rig.createFile(
      '.qwen-home/external-context.json',
      JSON.stringify({
        version: 2,
        autoRecall: {
          repositoryRoot: rig.testDir,
          timeoutMs: 1500,
        },
        provider: {
          type: 'generic-http-search-v1',
          baseUrl: `http://127.0.0.1:${address.port}`,
          tokenEnv: 'CONTEXT_TOKEN',
        },
      }),
    );
    // 【補足】"@context.txt" で参照されるファイル。CLI はこれを展開してモデルに送るが、
    // 検索プロバイダーには展開前の入力文だけが送られるべき、という区別をこのカナリアで確かめる。
    rig.createFile('context.txt', fileCanary);

    // 【補足】CLI（子プロセス）は process.env を引き継ぐので、ここで設定ファイルの場所などを差し替える。
    // NO_PROXY はローカルの偽サーバーへの通信がプロキシを経由しないようにするため。
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemSettingsPath;
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
    process.env['QWEN_EXTERNAL_CONTEXT_CONFIG'] = configPath;
    process.env['CONTEXT_TOKEN'] = 'bound-context-token';
    process.env['NO_PROXY'] = '127.0.0.1,localhost';
    process.env['no_proxy'] = '127.0.0.1,localhost';

    fakeModel = await startFakeOpenAIServer(() => ({
      content: 'AUTO_RECALL_E2E_DONE',
    }));
    const { ptyProcess, promise } = rig.runInteractive(
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fake-key',
      '--openai-base-url',
      fakeModel.baseUrl,
      '--model',
      'fake-model',
    );

    try {
      expect(
        await rig.waitForText('Type your message', 30_000),
        'CLI did not start in interactive mode',
      ).toBe(true);

      await type(ptyProcess, submittedPrompt);
      await type(ptyProcess, '\r');

      expect(
        await rig.waitForText('AUTO_RECALL_E2E_DONE', 30_000),
        'Fake model turn did not complete',
      ).toBe(true);
      // 【補足】検証 1: プロバイダーへの問い合わせはちょうど 1 回で、Bearer トークンが付き、
      // クエリはユーザーが入力したままの文（@ 展開前）、件数上限は 5。
      // ファイルの中身（fileCanary）は外部プロバイダーに漏れていないこと。
      expect(providerRequests).toEqual([
        {
          authorization: 'Bearer bound-context-token',
          body: { query: submittedPrompt, limit: 5 },
        },
      ]);
      expect(JSON.stringify(providerRequests)).not.toContain(fileCanary);

      // 【補足】検証 2: 偽モデルが受けた最初のリクエスト（OpenAI 形式の messages 配列）を調べる。
      // - @ 展開されたファイル内容と検索結果の両方が含まれる
      // - 検索結果は untrusted_external_context の印付きで、user ロールのメッセージに入る
      // - system ロールには入らない（外部データを信頼度の高いシステム指示として扱わせないため。
      //   プロンプトインジェクション対策）
      const modelBody = fakeModel.requests[0]?.body;
      const messages = modelBody?.['messages'];
      expect(Array.isArray(messages)).toBe(true);
      const userMessages = (messages as unknown[]).filter(
        (message) => isRecord(message) && message['role'] === 'user',
      );
      const systemMessages = (messages as unknown[]).filter(
        (message) => isRecord(message) && message['role'] === 'system',
      );
      const modelRequest = JSON.stringify(modelBody);
      expect(modelRequest).toContain(fileCanary);
      expect(modelRequest).toContain(resultCanary);
      expect(modelRequest).toContain('untrusted_external_context');
      expect(JSON.stringify(userMessages)).toContain(resultCanary);
      expect(JSON.stringify(systemMessages)).not.toContain(resultCanary);
    } finally {
      // 【補足】成否に関わらず CLI を終了させ、終了を待ってから afterEach の後片付けに進む。
      ptyProcess.kill();
      await promise;
    }
  });
});

// 【補足】POSIX シェルの単一引用符内に埋め込むためのエスケープ。' を '\'' （引用を閉じ→\'→再び開く）に置換する。
function escapePosix(value: string): string {
  return value.replaceAll("'", "'\\''");
}

// 【補足】PowerShell の単一引用符文字列では ' を '' と 2 つ重ねてエスケープする。
function escapePowerShell(value: string): string {
  return value.replaceAll("'", "''");
}

// 【補足】型ガード（type guard）。戻り値型 `value is Record<...>` により、true を返した分岐では
// TypeScript が value をオブジェクト型として扱えるようになる（Java の instanceof 後のキャストに相当）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
