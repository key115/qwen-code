/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカー（managed-runtime-attestation-worker.ts の
// startManagedRuntimeAttestationWorker()）を実際に起動し、ツール実行プロトコル v2 の HTTP ルート
// （/internal/managed-runtime/v2/execute・status・cancel・acknowledge）を fetch で叩く結合テスト。
// 検証の中心は次の 3 点:
//   1. contracts/managed-runtime-tool-v2.fixtures.json の共有ネガティブケース（認証・ヘッダー・ボディ不正）
//      を実ハンドラーで再生し、契約どおりのステータスを返すこと
//   2. read_file / run_shell_command がバインドされたワークスペース内でのみ実行されること
//   3. 呼び出し ID（reference）単位のジャーナル（実行記録）により、再試行・並行実行が
//      「一度だけ実行」され、同じ結果が返ること（冪等性: idempotency）
// 実ツールは managed-runtime-tool-executor.ts の ManagedToolExecutor が実行する。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ShellTool } from '@qwen-code/qwen-code-core/tools/shell.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';

// 【補足】ホスト側（Java の managed-agent-server 等）とワーカー側で共有する契約フィクスチャを読み込む。
// `import.meta.url` は ESM で現在のモジュールの URL を表す（CommonJS の __dirname 相当を得るため
// fileURLToPath + path.dirname を使う）。`as {...}` は型アサーション（Java のキャストに近いが実行時検査なし）。
const toolFixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'contracts',
      'managed-runtime-tool-v2.fixtures.json',
    ),
    'utf8',
  ),
) as {
  routes: Array<{ key: string; method: string; path: string }>;
  suites: ToolSuite[];
};

// 【補足】ワーカー起動時に渡す boot ペイロード（v1 形式）。テナント・ワークスペース・リース（lease）・
// エポック（epoch）などワーカーの身元情報と、リクエスト認証用のトークンを含む。
// workspaceCwd は各テストで一時ディレクトリに差し替える（start() 参照）。
const BOOT: ManagedRuntimeWorkerBoot = {
  type: 'boot',
  version: 1,
  capabilityDigest: `sha256:${'a'.repeat(64)}`,
  epoch: 4,
  isolationClass: 'workspace',
  leaseId: 'lease-01',
  provisionRequestId: 'provision-01',
  runtimeIncarnation: 'incarnation-01',
  runtimeInstanceId: 'runtime-01',
  tenantId: 'tenant-a',
  token: 'fixture-token',
  workspaceCwd: '/tmp',
  workspaceGeneration: '7',
  workspaceId: 'workspace-a',
};

// 【補足】正常リクエスト用の HTTP ヘッダー。Bearer トークンとリース ID/エポックが BOOT と一致する
// ことでワーカーはリクエストを受け付ける。
const HEADERS = {
  authorization: 'Bearer fixture-token',
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': 'lease-01',
  'x-qwen-managed-lease-epoch': '4',
};

/**
 * A shell command that writes the session and project directory its shell
 * sees to `file`, in any shell the Shell tool picks.
 *
 * 日本語
 * シェルから見えるセッション ID とプロジェクトディレクトリを `file` に書き出すシェルコマンドを返す。
 * Shell ツールがどのシェルを選んでも動くように作られている。
 * 【補足】シェル固有の構文（echo $VAR など）に依存しないよう、Node.js 自身（process.execPath）で
 * 環境変数を出力している。
 */
function writeShellEnvironment(file: string): string {
  const script =
    "process.stdout.write([process.env.QWEN_CODE_SESSION_ID, process.env.QWEN_CODE_PROJECT_DIR].join('|'))";
  return `"${process.execPath}" -e "${script}" > ${file}`;
}

// 【補足】フィクスチャ JSON 内の 1 スイート（1 ルート分）の型。canonicalRequest（正しいリクエスト）を
// 基準に、各 case の request で「ヘッダーを欠落/置換」「ボディ項目を置換」「パディングで肥大化」
// 「パスやメソッドを変更」などの改変を加え、expected のステータスやエラーコードを期待する。
interface ToolSuite {
  readonly route: string;
  readonly canonicalRequest: {
    readonly headers: Record<string, string>;
    readonly body: Record<string, unknown>;
  };
  readonly cases: ReadonlyArray<{
    readonly id: string;
    readonly request?: {
      readonly omitHeader?: string;
      readonly replaceHeader?: {
        readonly name: string;
        readonly value: string;
      };
      readonly replaceBody?: { readonly name: string; readonly value: unknown };
      readonly paddingBytes?: number;
      readonly rawBody?: string;
      readonly pathSuffix?: string;
      readonly pathOverride?: string;
      readonly method?: string;
    };
    readonly expected: {
      readonly status: number;
      readonly classification: string;
      readonly code?: string;
      readonly body?: Record<string, unknown>;
    };
  }>;
}

const suites = toolFixtures.suites as readonly ToolSuite[];

describe('Managed Runtime tool worker', () => {
  let workspace: string;
  let worker: ManagedRuntimeAttestationWorkerHandle | undefined;

  beforeEach(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-managed-tool-'));
    fs.writeFileSync(path.join(workspace, 'README.md'), 'file contents');
  });

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  // 【補足】一時ワークスペースを cwd にしてワーカーを起動し、待ち受け URL（origin）を返すヘルパー。
  // 起動したハンドルは afterEach で close() される。
  async function start(): Promise<string> {
    worker = await startManagedRuntimeAttestationWorker({
      ...BOOT,
      workspaceCwd: workspace,
    });
    return worker.ready.url;
  }

  // 【補足】execute ルートのリクエストボディを作るヘルパー。reference（sessionId/promptId/callId/
  // argsDigest）が呼び出しの同一性（identity）を表し、ワーカーはこれをキーに実行結果をジャーナルする。
  function executeBody(input: Record<string, unknown>) {
    return {
      protocolVersion: 2,
      reference: {
        sessionId: 'runtime-session-01',
        promptId: 'prompt-01',
        callId: 'call-01',
        argsDigest: 'digest-01',
      },
      toolName: 'read_file',
      input,
    };
  }

  // 【補足】共有フィクスチャのうち異常系（status !== 200）のケースを、実際のルートハンドラーに対して
  // 1 ケース 1 テストとして動的生成する。ホスト側と同じ契約データを使うことで、両者の認識ずれを防ぐ。
  describe('replays the shared negative fixtures against the real handlers', () => {
    for (const suite of suites) {
      for (const fixture of suite.cases) {
        if (fixture.expected.status === 200) continue;
        it(`${suite.route}/${fixture.id}`, async () => {
          const origin = await start();
          const route = toolFixtures.routes.find(
            (entry) => entry.key === suite.route,
          )!;
          const headers = { ...suite.canonicalRequest.headers };
          const body: Record<string, unknown> = {
            ...suite.canonicalRequest.body,
          };
          if (fixture.request?.omitHeader) {
            delete headers[fixture.request.omitHeader];
          }
          if (fixture.request?.replaceHeader) {
            headers[fixture.request.replaceHeader.name] =
              fixture.request.replaceHeader.value;
          }
          if (fixture.request?.replaceBody) {
            body[fixture.request.replaceBody.name] =
              fixture.request.replaceBody.value;
          }
          if (fixture.request?.paddingBytes) {
            body['padding'] = 'x'.repeat(fixture.request.paddingBytes);
          }
          const method = fixture.request?.method ?? route.method;
          const response = await fetch(
            `${origin}${fixture.request?.pathOverride ?? route.path}${fixture.request?.pathSuffix ?? ''}`,
            {
              method,
              headers,
              body:
                method === 'GET'
                  ? undefined
                  : (fixture.request?.rawBody ?? JSON.stringify(body)),
            },
          );

          expect(response.status).toBe(fixture.expected.status);
          if (fixture.expected.code) {
            expect(await response.json()).toMatchObject({
              code: fixture.expected.code,
            });
          }
          expect(response.headers.get('cache-control')).toBe('no-store');
          // A request without the token never learns the worker's
          // incarnation.
          // トークンを持たないリクエストには、ワーカーのインカネーション（起動世代の識別子）を
          // 決して知らせない。
          // 【補足】401 応答に x-qwen-managed-runtime-incarnation ヘッダーが付かないことで、
          // 未認証の相手にワーカーの内部状態を漏らさないことを確認している。
          if (fixture.expected.status === 401) {
            expect(
              response.headers.get('x-qwen-managed-runtime-incarnation'),
            ).toBeNull();
          }
        });
      }
    }
  });

  // 【補足】正常系の基本: execute で read_file が成功し settled（確定）状態の結果を返すこと、
  // 続く status 問い合わせでも同じ確定結果と 0 より大きい lastSequence（イベント通番）が返ることを検証。
  it('executes read_file in the bound workspace and reports status', async () => {
    const origin = await start();

    const executeResponse = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(
          executeBody({ file_path: path.join(workspace, 'README.md') }),
        ),
      },
    );
    expect(executeResponse.status).toBe(200);
    expect(
      executeResponse.headers.get('x-qwen-managed-runtime-incarnation'),
    ).toBe(BOOT.runtimeIncarnation);
    const settled = (await executeResponse.json()) as {
      state: string;
      result: { executionStatus: string; responseParts: unknown[] };
    };
    expect(settled.state).toBe('settled');
    expect(settled.result.executionStatus).toBe('success');
    expect(JSON.stringify(settled.result.responseParts)).toContain(
      'file contents',
    );

    const statusResponse = await fetch(
      `${origin}/internal/managed-runtime/v2/status`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: executeBody({}).reference,
          afterSequence: 0,
        }),
      },
    );
    expect(statusResponse.status).toBe(200);
    expect(
      statusResponse.headers.get('x-qwen-managed-runtime-incarnation'),
    ).toBe(BOOT.runtimeIncarnation);
    const view = (await statusResponse.json()) as {
      state: string;
      lastSequence: number;
      result?: { executionStatus: string };
    };
    expect(view.state).toBe('settled');
    expect(view.result?.executionStatus).toBe('success');
    expect(view.lastSequence).toBeGreaterThan(0);
  });

  // 【補足】異なるセッション（session-a → b → a）から別々の callId で呼んでも、毎回ファイル内容が
  // 返ること（セッション切り替えでツール状態が壊れないこと）を検証。
  it('returns file contents for separate calls across sessions', async () => {
    const origin = await start();
    for (const [index, sessionId] of [
      'session-a',
      'session-b',
      'session-a',
    ].entries()) {
      const body = executeBody({
        file_path: path.join(workspace, 'README.md'),
      });
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({
            ...body,
            reference: {
              ...body.reference,
              sessionId,
              callId: `read-${index}`,
            },
          }),
        },
      );
      expect(response.status).toBe(200);
      const settled = await response.json();
      expect(settled).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'success' },
      });
      expect(JSON.stringify(settled)).toContain('file contents');
    }
  });

  it('takes the workspace at startup, as it always has', async () => {
    // The workspace is missing at startup, so it never covers a directory
    // created later, whatever the first call finds.
    // 起動時にワークスペースが存在しないため、最初の呼び出しが何を見つけようとも、
    // 後から作られたディレクトリをワークスペースとして扱うことはない。
    // 【補足】ワークスペース境界は起動時に一度だけ確定する、という既存挙動の回帰テスト。
    // 後から作成された late/sub での shell 実行は error になり、ファイルも作られないことを確認する。
    const late = path.join(workspace, 'late');
    worker = await startManagedRuntimeAttestationWorker({
      ...BOOT,
      workspaceCwd: late,
    });
    fs.mkdirSync(path.join(late, 'sub'), { recursive: true });

    const response = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          ...executeBody({
            command: 'echo probe > probe.txt',
            directory: path.join(late, 'sub'),
          }),
          toolName: 'run_shell_command',
        }),
      },
    );

    expect(await response.json()).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'error' },
    });
    expect(fs.existsSync(path.join(late, 'sub', 'probe.txt'))).toBe(false);
  });

  // 【補足】セキュリティ境界の検証: ワークスペース外のディレクトリを directory に指定した shell
  // コマンドは承認されず error で確定し、外部にファイルが作られないこと。
  it('keeps unapproved managed shells inside their workspace', async () => {
    const outside = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-managed-outside-'),
    );
    try {
      const origin = await start();
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({
            ...executeBody({
              command: 'echo probe > probe.txt',
              directory: outside,
            }),
            toolName: 'run_shell_command',
          }),
        },
      );

      expect(response.status).toBe(200);
      const settled = await response.json();
      expect(settled).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'error' },
      });
      expect(JSON.stringify(settled)).toContain(
        'not within any of the registered workspace directories',
      );
      expect(fs.existsSync(path.join(outside, 'probe.txt'))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】shell の環境変数 QWEN_CODE_SESSION_ID がランタイムインスタンス ID、QWEN_CODE_PROJECT_DIR が
  // Storage(workspace).getProjectDir() になること（従来の CLI と同じ値）を検証する回帰テスト。
  it("gives shells the Runtime's session and project directory, as before", async () => {
    const origin = await start();

    const response = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          ...executeBody({
            command: writeShellEnvironment('env.txt'),
          }),
          toolName: 'run_shell_command',
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(workspace, 'env.txt'), 'utf8')).toBe(
      `${BOOT.runtimeInstanceId}|${new Storage(workspace).getProjectDir()}`,
    );
  });

  // 【補足】一度も execute されていない reference に対する status/cancel は、エラーではなく
  // 200 + state: 'unknown' を返すこと（ホストが「未実行」と判断できる）を検証。
  it('answers unknown for a reference the Runtime never saw', async () => {
    const origin = await start();
    const reference = {
      sessionId: 'runtime-session-01',
      promptId: 'prompt-99',
      callId: 'call-99',
      argsDigest: 'digest-99',
    };
    for (const operation of ['status', 'cancel']) {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/${operation}`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({ protocolVersion: 2, reference }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        protocolVersion: 2,
        state: 'unknown',
      });
    }
  });

  // 【補足】境界値テスト: execute ボディはちょうど 256 KiB まで受理、1 バイト超過で 413
  // （managed_runtime_attestation_too_large）になること。
  it('accepts a 256 KiB execute body and rejects one byte more', async () => {
    const origin = await start();
    const body = JSON.stringify(
      executeBody({ file_path: path.join(workspace, 'README.md') }),
    ).padEnd(256 * 1024, ' ');
    const accepted = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      { method: 'POST', headers: HEADERS, body },
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      result: { executionStatus: 'success' },
    });

    const rejected = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      { method: 'POST', headers: HEADERS, body: `${body} ` },
    );
    expect(rejected.status).toBe(413);
    expect(await rejected.json()).toEqual({
      code: 'managed_runtime_attestation_too_large',
      error: 'Managed Runtime request exceeds its body size limit.',
    });
  });

  // 【補足】サイズ制限内でも 1 万段のネストを持つ入力は、同一性比較（再帰的な正規化）で
  // スタックを溢れさせる恐れがあるため 400 で拒否されること、拒否は何度でも同じで、
  // ジャーナルに記録されない（status/cancel が unknown）ことを検証。`it.each` はパラメータ化テスト
  // （JUnit の @ParameterizedTest に相当）で、%s にツール名が入る。
  it.each(['read_file', 'run_shell_command'])(
    'rejects %s input too deeply nested for identity comparison',
    async (toolName) => {
      const origin = await start();
      const { reference } = executeBody({});
      const nested = `${'['.repeat(10_000)}0${']'.repeat(10_000)}`;
      const body = `{"protocolVersion":2,"reference":${JSON.stringify(reference)},"toolName":${JSON.stringify(toolName)},"input":{"extra":${nested}}}`;
      expect(Buffer.byteLength(body)).toBeLessThan(256 * 1024);

      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(
          `${origin}/internal/managed-runtime/v2/execute`,
          { method: 'POST', headers: HEADERS, body },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          code: 'managed_runtime_attestation_invalid',
          error: 'Managed Runtime tool request is invalid.',
        });
      }
      for (const operation of ['status', 'cancel']) {
        const response = await fetch(
          `${origin}/internal/managed-runtime/v2/${operation}`,
          {
            method: 'POST',
            headers: HEADERS,
            body: JSON.stringify({ protocolVersion: 2, reference }),
          },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          protocolVersion: 2,
          state: 'unknown',
        });
      }
    },
  );

  // 【補足】JSON エンコード時にエスケープで膨らむ（" が \" になる）大きな SVG を読ませ、結果が 1 MiB
  // 上限を超える場合、巨大な応答の代わりに固定の error 結果をジャーナルに記録することを検証。
  // execute/status/cancel/再 execute のどれでも同じ確定結果が返る（`??=` は左辺が null/undefined の
  // ときだけ代入する Null 合体代入演算子）。
  it('journals a bounded error when JSON encoding exceeds the result limit', async () => {
    const origin = await start();
    const filePath = path.join(workspace, 'large.svg');
    fs.writeFileSync(
      filePath,
      `<svg xmlns="http://www.w3.org/2000/svg"><!--${'"'.repeat(600_000)}--></svg>`,
    );
    const body = executeBody({ file_path: filePath });
    let settled: unknown;
    for (const operation of ['execute', 'status', 'cancel', 'execute']) {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/${operation}`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify(
            operation === 'execute'
              ? body
              : { protocolVersion: 2, reference: body.reference },
          ),
        },
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024 * 1024);
      const result = JSON.parse(text).result as unknown;
      expect(result).toEqual({
        executionStatus: 'error',
        responseParts: [],
        error: { message: 'Managed Runtime tool result exceeds 1 MiB.' },
      });
      settled ??= result;
      expect(result).toEqual(settled);
    }
  });

  // 【補足】冪等性の中核テスト: 同一 reference の execute を Promise.all で同時に 2 本送り、さらに
  // 確定後にもう 1 本送っても、コマンド（calls.txt への追記）は 1 回しか実行されず、3 応答とも
  // 同じ確定結果になることを検証。ネットワーク再送でツールが二重実行されるのを防ぐ仕組み。
  it('executes concurrent and settled retries only once', async () => {
    const origin = await start();
    const body = {
      protocolVersion: 2,
      reference: {
        sessionId: 'runtime-session-01',
        promptId: 'prompt-01',
        callId: 'call-join',
        argsDigest: 'digest-join',
      },
      toolName: 'run_shell_command',
      input: { command: 'echo invocation >> calls.txt' },
    };
    const [first, second] = await Promise.all([
      fetch(`${origin}/internal/managed-runtime/v2/execute`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
      }),
      fetch(`${origin}/internal/managed-runtime/v2/execute`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
      }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const settled = await first.json();
    expect(settled).toMatchObject({
      result: { executionStatus: 'success' },
    });
    expect(settled).toEqual(await second.json());
    const replay = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
      },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(settled);
    expect(
      fs.readFileSync(path.join(workspace, 'calls.txt'), 'utf8').trim(),
    ).toBe('invocation');
  });

  // 【補足】ツールがパラメータを正規化（前後空白の除去、null の除去など）した後でも、同じボディの
  // 再送は衝突（409）にならず確定結果を再生することを検証。【推測】正規化がジャーナル上の入力を
  // 書き換えてしまうと再送が「別入力」と誤判定されるため、その回帰を防ぐテスト。
  it('replays identical input after the tool normalizes its parameters', async () => {
    const origin = await start();
    const body = JSON.stringify(
      executeBody({
        file_path: ` ${path.join(workspace, 'README.md')} `,
        offset: null,
        limit: null,
        pages: null,
      }),
    );
    const first = await fetch(`${origin}/internal/managed-runtime/v2/execute`, {
      method: 'POST',
      headers: HEADERS,
      body,
    });
    expect(first.status).toBe(200);
    const settled = await first.json();
    expect(settled).toMatchObject({
      result: { executionStatus: 'success' },
    });

    const replay = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body,
      },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(settled);
  });

  // 【補足】同じ callId なのに argsDigest（引数のダイジェスト）が異なる呼び出しは、別の呼び出しを
  // 同じ ID で上書きしようとしているとみなし 409（managed_runtime_identity_conflict）で拒否することを検証。
  it('rejects a second call with the same callId but a different digest', async () => {
    const origin = await start();
    const body = executeBody({ file_path: path.join(workspace, 'README.md') });
    const first = await fetch(`${origin}/internal/managed-runtime/v2/execute`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(200);

    const conflict = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          ...body,
          reference: { ...body.reference, argsDigest: 'digest-other' },
        }),
      },
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: 'managed_runtime_identity_conflict',
      error: 'Managed Runtime invocation identity conflicts.',
    });
  });

  // 【補足】許可リスト（managed-runtime-tool-executor.ts の ADMITTED_TOOL_NAMES 等）に無いツール名は
  // 409 で拒否されることを検証。
  it('rejects a tool the Runtime does not admit', async () => {
    const origin = await start();
    const response = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          ...executeBody({}),
          toolName: 'write_file_but_not_admitted',
        }),
      },
    );
    expect(response.status).toBe(409);
  });

  // 【補足】is_background が true（または大文字小文字違いの文字列 'true'。ShellTool の正規化で真偽値
  // になる）の shell 実行は v2 では受け付けず、409 で拒否すること、コマンドは実行されず、ジャーナルにも
  // 記録されない（status/cancel が unknown）ことを検証。拒否は実行前の受付段階で行われる。
  it.each([true, 'true', 'TRUE', 'TrUe'])(
    'rejects background shell execution with is_background=%j without recording an invocation',
    async (isBackground) => {
      const origin = await start();
      const body = {
        ...executeBody({
          command: 'echo background > rejected-background.txt',
          is_background: isBackground,
        }),
        toolName: 'run_shell_command',
      };
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'managed_runtime_identity_conflict',
        error: 'Managed Runtime does not admit background shell execution.',
      });
      expect(
        fs.existsSync(path.join(workspace, 'rejected-background.txt')),
      ).toBe(false);

      for (const operation of ['status', 'cancel']) {
        const lookup = await fetch(
          `${origin}/internal/managed-runtime/v2/${operation}`,
          {
            method: 'POST',
            headers: HEADERS,
            body: JSON.stringify({
              protocolVersion: 2,
              reference: body.reference,
            }),
          },
        );
        expect(lookup.status).toBe(200);
        expect(await lookup.json()).toEqual({
          protocolVersion: 2,
          state: 'unknown',
        });
      }
    },
  );

  // 【補足】is_background が偽または未指定の場合は通常のフォアグラウンド実行として成功することを検証。
  it.each([false, undefined, 'false', 'FALSE', 'FaLsE'])(
    'executes foreground shell commands with is_background=%s',
    async (isBackground) => {
      const origin = await start();
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({
            ...executeBody({
              command: 'echo foreground',
              is_background: isBackground,
            }),
            toolName: 'run_shell_command',
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'success' },
      });
    },
  );

  // 【補足】is_background に不正な型の値を渡した場合は、409 で拒否するのではなくパラメータ検証エラー
  // として error で確定（settled）させ、コマンドは起動しないこと、再送でも同じ確定結果が返ることを検証。
  it.each([1, 'yes', null, {}, [true]])(
    'settles invalid is_background=%j without starting a command',
    async (isBackground) => {
      const origin = await start();
      const body = {
        ...executeBody({
          command: 'echo started > invalid-background.txt',
          is_background: isBackground,
        }),
        toolName: 'run_shell_command',
      };
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(200);
      const settled = await response.json();
      expect(settled).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'error' },
      });
      expect(
        fs.existsSync(path.join(workspace, 'invalid-background.txt')),
      ).toBe(false);

      const replay = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify(body),
        },
      );
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(settled);
    },
  );

  // 【補足】vi.spyOn で ShellTool.prototype.validateToolParams が例外を投げるようにモックし、
  // 検証処理自体が例外で落ちても、その例外メッセージを error 結果としてジャーナルし（status でも同じ結果）、
  // コマンドは実行しないことを検証。mockRestore() で他テストへの影響を戻す。
  it('journals parameter validation exceptions without executing a command', async () => {
    const origin = await start();
    const validation = vi
      .spyOn(ShellTool.prototype, 'validateToolParams')
      .mockImplementation(() => {
        throw new Error('Invalid shell parameters');
      });
    try {
      const body = {
        ...executeBody({ command: 'echo started > validation-started.txt' }),
        toolName: 'run_shell_command',
      };
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/execute`,
        { method: 'POST', headers: HEADERS, body: JSON.stringify(body) },
      );
      expect(response.status).toBe(200);
      const settled = await response.json();
      expect(settled).toMatchObject({
        state: 'settled',
        result: {
          executionStatus: 'error',
          error: { message: 'Invalid shell parameters' },
        },
      });
      const status = await fetch(
        `${origin}/internal/managed-runtime/v2/status`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({
            protocolVersion: 2,
            reference: body.reference,
          }),
        },
      );
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject(settled);
      expect(
        fs.existsSync(path.join(workspace, 'validation-started.txt')),
      ).toBe(false);
    } finally {
      validation.mockRestore();
    }
  });

  // 【補足】実行中キャンセルの検証:
  //   1. sleep 30 を execute（await せず Promise のまま保持）
  //   2. vi.waitFor で status が executing になるまでポーリング
  //   3. cancel を送ると cancel_requested が返る
  //   4. 元の execute 応答は settled + executionStatus 'cancelled' で完了する
  // 第 3 引数 15_000 はこのテスト個別のタイムアウト（ミリ秒）。
  it('cancels an in-flight shell execution', async () => {
    const origin = await start();
    const reference = {
      sessionId: 'runtime-session-01',
      promptId: 'prompt-01',
      callId: 'call-cancel',
      argsDigest: 'digest-cancel',
    };
    const running = fetch(`${origin}/internal/managed-runtime/v2/execute`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({
        protocolVersion: 2,
        reference,
        toolName: 'run_shell_command',
        input: {
          command:
            'sleep 30 # intentional-sleep: probe for in-flight cancellation',
        },
      }),
    });
    await vi.waitFor(async () => {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/status`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({ protocolVersion: 2, reference }),
        },
      );
      expect(await response.json()).toMatchObject({ state: 'executing' });
    });

    const cancelResponse = await fetch(
      `${origin}/internal/managed-runtime/v2/cancel`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ protocolVersion: 2, reference }),
      },
    );
    expect(cancelResponse.status).toBe(200);
    expect(
      cancelResponse.headers.get('x-qwen-managed-runtime-incarnation'),
    ).toBe(BOOT.runtimeIncarnation);
    expect(await cancelResponse.json()).toMatchObject({
      state: 'cancel_requested',
    });

    const settled = (await (await running).json()) as {
      state: string;
      result: { executionStatus: string };
    };
    expect(settled.state).toBe('settled');
    expect(settled.result.executionStatus).toBe('cancelled');
  }, 15_000);

  // 【補足】acknowledge（ホストが結果を受け取ったことの確認）の検証:
  //   - 確定済み呼び出しへの acknowledge は 'acknowledged' を返し、2 回目も同じ（冪等）
  //   - 以後 status は acknowledged で結果本体（result）を返さない（メモリ上の結果を破棄する）
  //   - 同じ reference の再 execute は 409 で拒否（二重実行防止）
  //   - 見たことのない callId への acknowledge は 'unknown'
  it('forgets a settled call on acknowledge and refuses its repeat', async () => {
    const origin = await start();
    const reference = executeBody({}).reference;
    const executeResponse = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(
          executeBody({ file_path: path.join(workspace, 'README.md') }),
        ),
      },
    );
    expect(executeResponse.status).toBe(200);
    expect(await executeResponse.json()).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });

    const acknowledge = async () => {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/acknowledge`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({ protocolVersion: 2, reference }),
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('x-qwen-managed-runtime-incarnation')).toBe(
        BOOT.runtimeIncarnation,
      );
      return response.json() as Promise<{ state: string }>;
    };
    expect(await acknowledge()).toEqual({
      protocolVersion: 2,
      state: 'acknowledged',
    });
    expect(await acknowledge()).toEqual({
      protocolVersion: 2,
      state: 'acknowledged',
    });

    const statusResponse = await fetch(
      `${origin}/internal/managed-runtime/v2/status`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ protocolVersion: 2, reference }),
      },
    );
    expect(statusResponse.status).toBe(200);
    const view = (await statusResponse.json()) as {
      state: string;
      lastSequence: number;
      result?: unknown;
    };
    expect(view.state).toBe('acknowledged');
    expect(view.result).toBeUndefined();
    expect(view.lastSequence).toBeGreaterThan(0);

    const repeat = await fetch(
      `${origin}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(
          executeBody({ file_path: path.join(workspace, 'README.md') }),
        ),
      },
    );
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toMatchObject({
      code: 'managed_runtime_identity_conflict',
    });

    const unknown = await fetch(
      `${origin}/internal/managed-runtime/v2/acknowledge`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: { ...reference, callId: 'call-never-seen' },
        }),
      },
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({
      protocolVersion: 2,
      state: 'unknown',
    });
  });

  // 【補足】実行中（executing）の呼び出しへの acknowledge は 409 で拒否され、cancel して確定した後なら
  // 200 + acknowledged になることを検証（未確定の結果を破棄させない）。
  it('refuses to acknowledge a call still in flight', async () => {
    const origin = await start();
    const reference = {
      sessionId: 'runtime-session-01',
      promptId: 'prompt-01',
      callId: 'call-ack-in-flight',
      argsDigest: 'digest-ack-in-flight',
    };
    const running = fetch(`${origin}/internal/managed-runtime/v2/execute`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({
        protocolVersion: 2,
        reference,
        toolName: 'run_shell_command',
        input: {
          command:
            'sleep 30 # intentional-sleep: probe for in-flight acknowledgement',
        },
      }),
    });
    await vi.waitFor(async () => {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/status`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({ protocolVersion: 2, reference }),
        },
      );
      expect(await response.json()).toMatchObject({ state: 'executing' });
    });

    const refused = await fetch(
      `${origin}/internal/managed-runtime/v2/acknowledge`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ protocolVersion: 2, reference }),
      },
    );
    expect(refused.status).toBe(409);

    await fetch(`${origin}/internal/managed-runtime/v2/cancel`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ protocolVersion: 2, reference }),
    });
    const settled = (await (await running).json()) as { state: string };
    expect(settled.state).toBe('settled');

    const settledAck = await fetch(
      `${origin}/internal/managed-runtime/v2/acknowledge`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ protocolVersion: 2, reference }),
      },
    );
    expect(settledAck.status).toBe(200);
    expect(await settledAck.json()).toEqual({
      protocolVersion: 2,
      state: 'acknowledged',
    });
  }, 15_000);
});
