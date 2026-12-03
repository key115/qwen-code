/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-bootstrap.ts（SSH 接続先ノード上で Managed Runtime ワーカーを
// 起動・観測・退役させるブートストラッププロトコル）を、本物の子プロセスを起動して検証する統合テスト。
// 制御プレーンが SSH 越しに行う「`qwen managed-runtime-bootstrap` を実行し、stdin に JSON 要求を 1 つ渡し、
// stdout から JSON 応答を 1 行受け取る」動作を、ローカルの node プロセスで再現する（bootstrap() ヘルパー）。
// 主な検証観点:
// - 同時に ensure（起動要求）が来てもワーカーは 1 回しか起動しない（launch.claim による排他）
// - 起動したプロセス（ランチャー）が終わってもワーカーは生き続け、observe で同じワーカーを再発見できる
// - stop（退役）は未確認のツール結果があると保留し、全 ACK 後にクリーンな終了証明（cleanProof）を残す
// - 強制終了されたワーカーを勝手に再起動したり「正常停止」と誤認したりしない
// - マーカー変更・バージョン不一致・不完全なファイルなど異常時は再試行不可のエラーで止める
// Linux/macOS 専用（describe.skipIf で Windows ではスキップ）。各テストは最大 60 秒。

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import { PUBLICATION_INSTALL_ROUTE } from './remote-shell-result-publication.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
} from './managed-mcp-routes.js';
import { MANAGED_HOOK_WORKER_ROUTE } from './managed-hook-routes.js';
import { MANAGED_SHELL_WORKER_ROUTE } from './managed-shell-routes.js';
import { MANAGED_MONITOR_WORKER_ROUTE } from './managed-monitor-routes.js';
import {
  MANAGED_RUNTIME_PROVIDER_PROTOCOL,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
} from './managed-runtime-provider-protocol.js';
import {
  executeSshBootstrap,
  readSshPrivateJson,
  writeSshPrivateJson,
  type SshStorageIdentity,
  type SshStorageMarker,
} from './managed-runtime-bootstrap.js';
import {
  MACHINE_ID,
  PINNED_MACHINE_ID,
  pinHostMachineId,
} from './managed-runtime-bootstrap.test-helper.js';

// 【補足】子プロセスのエントリースクリプト（entry.mjs）を生成するための材料:
// - api: tsx の ESM ローダー API の URL（子プロセスで TS ソースを直接 import できるようにする）
// - source / workerSource: ブートストラップ本体とワーカー側実装の TS ファイル URL
// - tsconfig: tsx に渡す tsconfig のパス
// createRequire は ESM から CommonJS 風の require.resolve を使うための Node API。
const api = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm/api'),
).href;
const source = new URL('./managed-runtime-bootstrap.ts', import.meta.url).href;
const workerSource = new URL('./managed-runtime-ssh-worker.ts', import.meta.url)
  .href;
const tsconfig = fileURLToPath(new URL('../../tsconfig.json', import.meta.url));
// The runtime refuses without a stable host identity; pin the host file so the
// real-process suite runs on hosts that do not provide one.
// ランタイムは安定したホスト識別子が無いと動作を拒否する。ホスト側のファイルを固定値にして、
// それを持たないホストでも実プロセスのテストスイートを実行できるようにする。
// 【補足】子プロセスでは vi.spyOn が使えないので、entry.mjs の先頭に埋め込む JS コード文字列として
// fs.promises.readFile を書き換え、/etc/machine-id のときだけ固定値を返すようにしている。
const pinMachineId =
  `import {promises as testFs} from 'node:fs';\n` +
  `const testReadFile=testFs.readFile;\n` +
  `testFs.readFile=async(file,...args)=>String(file)===${JSON.stringify(MACHINE_ID)}?${JSON.stringify(PINNED_MACHINE_ID)}:testReadFile.call(testFs,file,...args);\n`;

describe.skipIf(!['linux', 'darwin'].includes(process.platform))(
  'SSH bootstrap real processes',
  () => {
    let root: string;
    let workspace: string;
    let stateDirectory: string;
    let entry: string;
    let identity: SshStorageIdentity;
    let marker: SshStorageMarker;
    let expectedQwenVersion: string;
    // 【補足】テスト中に起動されたワーカーの PID。afterEach で SIGKILL して取り残しを防ぐ。
    const pids = new Set<number>();

    // 【補足】各テストの前準備:
    // 1. このプロセス内の machine-id 読み取りを固定（pinHostMachineId）
    // 2. 一時ディレクトリにワークスペース（workspace）と所有者専用の状態ディレクトリ（private, 0o700）を作る
    // 3. 子プロセス用の entry.mjs を書き出す。引数で「ワーカーとして起動」か「ブートストラップ本体」かを切り替える
    // 4. probe でストレージの身元（identity）と qwen のバージョンを取得し、register-storage でマーカーを登録する
    //    → 以降のテストは「ストレージ登録済みのノード」から始められる
    beforeEach(async () => {
      pinHostMachineId();
      root = await mkdtemp(path.join(tmpdir(), 'qwen-ssh-bootstrap-'));
      // macOS's temporary directory may itself be a symlink.
      // macOS の一時ディレクトリ自体がシンボリックリンクの場合があるので、実体パスに解決しておく。
      root = await (await import('node:fs/promises')).realpath(root);
      workspace = path.join(root, 'workspace');
      stateDirectory = path.join(root, 'private');
      await mkdir(workspace);
      await mkdir(stateDirectory, { mode: 0o700 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await writeFile(path.join(workspace, 'existing.txt'), 'original\n');
      entry = path.join(root, 'entry.mjs');
      await writeFile(
        entry,
        `${pinMachineId}import {register} from ${JSON.stringify(api)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nif(process.argv[2]==='managed-runtime-bootstrap-worker'){await (await import(${JSON.stringify(workerSource)})).runManagedRuntimeBootstrapWorker(process.argv[3]);}else{await (await import(${JSON.stringify(source)})).runManagedRuntimeBootstrap();}\n`,
      );
      const probed = await executeSshBootstrap({
        protocolVersion: 1,
        operation: 'probe',
        nodeId: 'node-a',
        stateDirectory,
        root: workspace,
        allowedRoots: [root],
      });
      identity = probed['identity'] as SshStorageIdentity;
      expectedQwenVersion = probed['qwenVersion'] as string;
      marker = {
        ...identity,
        version: 2,
        tenantId: 'tenant-a',
        storageId: 'storage-a',
        registrationId: randomUUID(),
      };
      await executeSshBootstrap({
        protocolVersion: 1,
        operation: 'register-storage',
        nodeId: 'node-a',
        stateDirectory,
        identity,
        marker,
      });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* Already stopped. （既に停止済み） */
        }
      }
      pids.clear();
      await rm(root, { recursive: true, force: true });
    });

    // 【補足】ensure（ワーカーの起動意図を記録し、launch: true なら起動する）要求を毎回新しい ID で作る。
    // resourceId がワーカー 1 つ分の識別子、boot はワーカーに渡す boot v2（managed-context/1）ペイロード。
    function ensureRequest() {
      return {
        protocolVersion: 1,
        operation: 'ensure',
        nodeId: 'node-a',
        stateDirectory,
        resourceId: randomUUID(),
        bindingId: 'binding-a',
        bindingGeneration: 1,
        identity,
        marker,
        workerEntry: entry,
        expectedQwenVersion,
        launch: true,
        boot: {
          type: 'boot',
          version: 2,
          managedContext: 'managed-context/1',
          runtimeInstanceId: randomUUID(),
          runtimeIncarnation: randomUUID(),
          leaseId: randomUUID(),
          provisionRequestId: randomUUID(),
          token: randomUUID(),
          epoch: 1,
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'session',
          tenantId: marker.tenantId,
          workspaceId: 'workspace-a',
          workspaceGeneration: '1',
          storageId: marker.storageId,
          mountRoot: workspace,
        },
      };
    }

    // 【補足】ブートストラップを 1 回、別プロセスで実行する（SSH 越しの 1 回の呼び出しに相当）。
    // - 環境変数 QWEN_MANAGED_SECRET_TEST をわざと渡し、それがワーカーの Shell に漏れないかを後で確認する
    // - 正常終了（コード 0）で stdout がちょうど 1 行であることを確認し、JSON として返す
    // - 応答に pid があれば後片付け用に記録する
    async function bootstrap(
      request: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const child = spawn(
        process.execPath,
        [entry, 'managed-runtime-bootstrap'],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            QWEN_MANAGED_SECRET_TEST: 'must-not-reach-worker',
          },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdin.end(JSON.stringify(request));
      const exit = await new Promise<number | null>((resolve, reject) => {
        child.on('exit', resolve);
        child.on('error', reject);
      });
      if (exit !== 0) throw new Error(`Bootstrap exited ${exit}: ${stderr}`);
      expect(stdout.trim().split('\n')).toHaveLength(1);
      const response = JSON.parse(stdout) as Record<string, unknown>;
      const result = response['result'] as Record<string, unknown> | undefined;
      if (result && typeof result['pid'] === 'number') pids.add(result['pid']);
      return response;
    }

    // 【補足】ensure を送り、状態が STARTING の間は 100ms 間隔で最大 40 回 observe して READY を待つ。
    // READY にならなければ、ワーカーの stderr.log を添えて失敗させる（原因を追いやすくするため）。
    async function ready(request: ReturnType<typeof ensureRequest>) {
      let response = await bootstrap(request);
      for (
        let attempt = 0;
        attempt < 40 &&
        (response['result'] as Record<string, unknown>)?.['state'] ===
          'STARTING';
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        response = await bootstrap({
          protocolVersion: 1,
          operation: 'observe',
          nodeId: 'node-a',
          stateDirectory,
          resourceId: request.resourceId,
        });
      }
      if (
        (response['result'] as Record<string, unknown>)?.['state'] !== 'READY'
      ) {
        const stderr = await readFile(
          path.join(
            stateDirectory,
            'resources',
            request.resourceId,
            'stderr.log',
          ),
          'utf8',
        ).catch(() => 'no worker log');
        throw new Error(`${JSON.stringify(response)}\n${stderr}`);
      }
      return response['result'] as Record<string, unknown>;
    }

    // 【補足】起動済みワーカーの URL に、正しい認証ヘッダー（Bearer トークン、リース ID/エポック）付きで
    // POST する関数を返す（カリー化: workerRequest(req, observed)(route, body) の形で使う）。
    function workerRequest(
      request: ReturnType<typeof ensureRequest>,
      observed: Record<string, unknown>,
    ) {
      const url = (observed['ready'] as { url: string }).url;
      return (route: string, body: unknown) =>
        fetch(`${url}${route}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${request.boot.token}`,
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json',
            'X-Qwen-Managed-Lease-Id': request.boot.leaseId,
            'X-Qwen-Managed-Lease-Epoch': String(request.boot.epoch),
          },
          body: JSON.stringify(body),
        });
    }

    // 【補足】ワーカーにセッションのコンテキスト（どのテナント/ワークスペース/ストレージに結び付くか）を
    // 設定する v3 context 要求を作る。contextDigest は binding のハッシュで、改ざん検出に使われる。
    function contextRequest(request: ReturnType<typeof ensureRequest>) {
      const binding = {
        tenantId: request.boot.tenantId,
        workspaceId: request.boot.workspaceId,
        workspaceGeneration: request.boot.workspaceGeneration,
        storageId: request.boot.storageId,
        cwdRelative: '.',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        contextRevision: '1',
      };
      return {
        protocolVersion: 3,
        managedContext: 'managed-context/1',
        operationId: randomUUID(),
        sessionId: 'runtime-session-a',
        contextDigest: computeManagedContextDigest(binding),
        binding,
      };
    }

    // 【補足】一連のライフサイクルを通しで検証する中心的なテスト:
    // 1. 同じ ensure を 2 つ同時に送っても、起動されるワーカー（PID）は高々 1 つ
    // 2. 起動したプロセスが終わった後でも、observe で同じワーカーを再取得（adopt）できる
    // 3. context 設定 → activation（workspace 実行プロファイルを有効化）が成功する
    // 4. このプロファイルでは MCP/Hook/Shell/Monitor 系ルートは 501（未対応）、provider の acquire も 501、
    //    workspace-context は 200
    // 5. read_file と run_shell_command（env）を実行できる。Shell の環境変数に PATH はあるが、
    //    ブートストラップに渡した秘密の環境変数やワーカーのトークンは含まれない（情報漏えい防止）
    // 6. 未 ACK の実行結果が残っている間は stop が ssh_runtime_retirement_pending で保留される
    // 7. 全結果を ACK すると stop が成功し RETIRED + cleanProof（終了証明）が返り、プロセスも消えている
    // 8. 退役後の ensure は再起動せず RETIRED を返す（退役は最終状態）
    it('launches once under concurrent requests, survives its launcher, and cleanly retires', async () => {
      const request = ensureRequest();
      const responses = await Promise.all([
        bootstrap(request),
        bootstrap(request),
      ]);
      const original = await ready(request);
      const launched = responses
        .filter((item) => item['ok'])
        .map((item) => (item['result'] as Record<string, unknown>)['pid'])
        .filter((pid) => pid !== null);
      expect(new Set(launched).size).toBeLessThanOrEqual(1);
      const adopted = await bootstrap({
        protocolVersion: 1,
        operation: 'observe',
        nodeId: 'node-a',
        stateDirectory,
        resourceId: request.resourceId,
      });
      expect(adopted['result']).toEqual(original);
      const post = workerRequest(request, original);
      const context = contextRequest(request);
      expect(
        (await post('/internal/managed-runtime/v3/context', context)).status,
      ).toBe(200);
      expect(
        (
          await post('/internal/managed-runtime/v3/activation', {
            protocolVersion: 1,
            profile: WORKSPACE_EXECUTION_PROFILE,
            operation: 'activate',
            sessionId: context.sessionId,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            contextDigest: context.contextDigest,
          })
        ).status,
      ).toBe(200);
      const input = { file_path: 'existing.txt' };
      for (const route of [
        MANAGED_MCP_WORKER_ROUTE,
        MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
        MANAGED_MCP_RECLAIM_WORKER_ROUTE,
        MANAGED_HOOK_WORKER_ROUTE,
        MANAGED_SHELL_WORKER_ROUTE,
        MANAGED_MONITOR_WORKER_ROUTE,
      ]) {
        const refused = await post(route.path, {});
        expect(refused.status).toBe(501);
        expect(await refused.json()).toEqual({
          code: 'managed_runtime_profile_unsupported',
        });
      }
      const provider = (kind: string) =>
        post(MANAGED_RUNTIME_PROVIDER_ROUTE.path, {
          protocolVersion: 1,
          providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
          session: {
            harnessSessionId: 'harness-a',
            runtimeSessionId: context.sessionId,
            turnKind: 'bootstrap',
          },
          operation: { kind },
        });
      expect((await provider('acquire')).status).toBe(501);
      expect((await provider('workspace-context')).status).toBe(200);
      const reference = {
        sessionId: context.sessionId,
        promptId: 'prompt-a',
        callId: 'read-a',
        argsDigest: `sha256:${managedToolDigest(input)}`,
      };
      const read = await post('/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference,
        toolName: 'read_file',
        input,
      });
      expect(await read.json()).toMatchObject({
        result: { executionStatus: 'success' },
      });
      const shellInput = {
        command: 'env',
        description: 'verify the Shell environment',
      };
      const shellReference = {
        ...reference,
        callId: 'environment-a',
        argsDigest: `sha256:${managedToolDigest(shellInput)}`,
      };
      const shell = await post('/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference: shellReference,
        toolName: 'run_shell_command',
        input: shellInput,
      });
      const shellResult: unknown = await shell.json();
      expect(shellResult).toMatchObject({
        result: { executionStatus: 'success' },
      });
      expect(JSON.stringify(shellResult)).toContain('PATH=');
      expect(JSON.stringify(shellResult)).not.toContain(
        'must-not-reach-worker',
      );
      expect(JSON.stringify(shellResult)).not.toContain(request.boot.token);
      expect(
        (
          await post('/internal/managed-runtime/v2/acknowledge', {
            protocolVersion: 2,
            reference: shellReference,
          })
        ).status,
      ).toBe(200);
      const retirementId = randomUUID();
      expect(
        await bootstrap({
          protocolVersion: 1,
          operation: 'stop',
          nodeId: 'node-a',
          stateDirectory,
          resourceId: request.resourceId,
          retirementId,
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'ssh_runtime_retirement_pending' },
      });
      expect(
        (
          await post('/internal/managed-runtime/v2/acknowledge', {
            protocolVersion: 2,
            reference,
          })
        ).status,
      ).toBe(200);
      const stopped = await bootstrap({
        protocolVersion: 1,
        operation: 'stop',
        nodeId: 'node-a',
        stateDirectory,
        resourceId: request.resourceId,
        retirementId,
      });
      expect(stopped).toMatchObject({
        ok: true,
        result: {
          state: 'RETIRED',
          cleanProof: {
            resourceId: request.resourceId,
            runtimeIncarnation: request.boot.runtimeIncarnation,
          },
        },
      });
      expect(() => process.kill(Number(original['pid']), 0)).toThrow();
      expect(await bootstrap(request)).toMatchObject({
        ok: true,
        result: { state: 'RETIRED' },
      });
    }, 60_000);

    // 【補足】ワーカーを外部から SIGKILL した場合:
    // - ensure しても新しいワーカーを起動し直さず BLOCKED（同じ PID）を返す（世代の勝手な置き換えをしない）
    // - stop しても、正常に止めたことを証明できないので ssh_runtime_stop_unverified（再試行不可）で拒否する
    // 異常終了を「正常停止」と記録すると、未完了の作業が完了扱いになってしまうため。
    it('never replaces a killed generation or mistakes it for a clean stop', async () => {
      const request = ensureRequest();
      const original = await ready(request);
      process.kill(Number(original['pid']), 'SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await bootstrap(request)).toMatchObject({
        ok: true,
        result: { state: 'BLOCKED', pid: original['pid'] },
      });
      expect(
        await bootstrap({
          protocolVersion: 1,
          operation: 'stop',
          nodeId: 'node-a',
          stateDirectory,
          resourceId: request.resourceId,
          retirementId: randomUUID(),
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'ssh_runtime_stop_unverified', retryable: false },
      });
    }, 60_000);

    // 【補足】v3 プロトコルで「実行されなかった（not_started）」ツール呼び出しも ACK が必要なことを検証する:
    // 1. 公開（publication）設定をインストールし、ワークスペース外のディレクトリを指定した Shell 実行を要求する
    //    → 実行は開始されず settled / not_started になる（status をポーリングして確定を待つ）
    // 2. その結果が未 ACK の間は stop が保留される
    // 3. 正しい ACK は 200、引数ダイジェストを変えた ACK は 409（別の呼び出しの ACK として拒否）、
    //    同じ ACK の再送は 200（冪等）
    // 4. 正しい ACK の後なら stop が成功して RETIRED になる
    it('requires the exact original no-start v3 ACK before clean retirement', async () => {
      const request = ensureRequest();
      const observed = await ready(request);
      const post = workerRequest(request, observed);
      const context = contextRequest(request);
      expect(
        (await post('/internal/managed-runtime/v3/context', context)).status,
      ).toBe(200);
      expect(
        (
          await post('/internal/managed-runtime/v3/activation', {
            protocolVersion: 1,
            profile: WORKSPACE_EXECUTION_PROFILE,
            operation: 'activate',
            sessionId: context.sessionId,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            contextDigest: context.contextDigest,
          })
        ).status,
      ).toBe(200);
      const fixtures = JSON.parse(
        await readFile(
          new URL(
            '../../../core/src/managed-runtime/contracts/managed-tool-publication-v1.fixtures.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as {
        cases: Array<{ id: string; value: Record<string, unknown> }>;
      };
      const input = {
        command: 'printf should-not-run',
        directory: path.join(root, 'outside'),
      };
      const reference = {
        sessionId: context.sessionId,
        promptId: 'prompt-no-start',
        callId: 'call-no-start',
        argsDigest: `sha256:${managedToolDigest(input)}`,
      };
      const binding: Record<string, unknown> = {
        ...fixtures.cases.find(
          (item) => item.id === 'distinct-model-runtime-ids',
        )!.value,
        sessionKey: {
          tenantId: request.boot.tenantId,
          workspaceId: request.boot.workspaceId,
          sessionId: 'harness-no-start',
        },
        turnId: reference.promptId,
        reference,
        runtimeBindingId: request.bindingId,
      };
      expect(
        (
          await post(PUBLICATION_INSTALL_ROUTE.path, {
            protocolVersion: 3,
            publication: 'managed-tool-publication/1',
            publicationId: binding['publicationId'],
            publicationToken: 'A'.repeat(43),
            serviceBaseUrl: 'http://127.0.0.1:1/',
            binding,
          })
        ).status,
      ).toBe(200);
      const envelope = {
        protocolVersion: 3,
        toolResult: 'managed-tool-result/1',
        reference,
      };
      let result = (await (
        await post('/internal/managed-runtime/v3/execute', {
          ...envelope,
          toolName: 'run_shell_command',
          input,
          capture: {
            tenantId: request.boot.tenantId,
            sessionId: 'harness-no-start',
            turnId: reference.promptId,
            executionCallId: binding['executionCallId'],
            bindingGeneration: '1',
            capturePolicy: 'complete_required',
          },
        })
      ).json()) as Record<string, unknown>;
      for (
        let attempt = 0;
        result['state'] !== 'settled' && attempt < 40;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        result = (await (
          await post('/internal/managed-runtime/v3/status', envelope)
        ).json()) as Record<string, unknown>;
      }
      expect(result).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started', capture: null },
      });
      const stop = {
        protocolVersion: 1,
        operation: 'stop',
        nodeId: 'node-a',
        stateDirectory,
        resourceId: request.resourceId,
        retirementId: randomUUID(),
      };
      expect(await bootstrap(stop)).toMatchObject({
        ok: false,
        error: { code: 'ssh_runtime_retirement_pending' },
      });
      const acknowledgement = {
        ...envelope,
        receipt: {
          executionCallId: binding['executionCallId'],
          manifest: null,
          deliveryStatus: 'committed',
          historyRevision: null,
        },
      };
      expect(
        (
          await post(
            '/internal/managed-runtime/v3/acknowledge',
            acknowledgement,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await post('/internal/managed-runtime/v3/acknowledge', {
            ...acknowledgement,
            reference: { ...reference, argsDigest: `sha256:${'f'.repeat(64)}` },
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await post(
            '/internal/managed-runtime/v3/acknowledge',
            acknowledgement,
          )
        ).status,
      ).toBe(200);
      expect(await bootstrap(stop)).toMatchObject({
        ok: true,
        result: { state: 'RETIRED' },
      });
    }, 60_000);

    // 【補足】同じストレージ上で独立した 2 つのワーカー（別 PID）を起動できること、そして
    // ストレージのマーカーファイル（.qwen-managed-storage.json）の registrationId が書き換えられたら
    // ワーカーへの context 要求は 409、ensure は identity_conflict、stop も失敗することを検証する。
    // 別の登録に差し替えられたストレージを、元の登録のつもりで使い続けないための防御。
    it('rejects changed markers and permits multiple independent workers', async () => {
      const first = ensureRequest();
      const second = ensureRequest();
      const a = await ready(first);
      const b = await ready(second);
      expect(a['pid']).not.toBe(b['pid']);
      await writeFile(
        path.join(workspace, '.qwen-managed-storage.json'),
        JSON.stringify({ ...marker, registrationId: randomUUID() }),
        { mode: 0o600 },
      );
      expect(
        (
          await workerRequest(first, a)(
            '/internal/managed-runtime/v3/context',
            contextRequest(first),
          )
        ).status,
      ).toBe(409);
      expect(await bootstrap(first)).toMatchObject({
        ok: false,
        error: { code: 'ssh_runtime_identity_conflict' },
      });
      expect(
        await bootstrap({
          protocolVersion: 1,
          operation: 'stop',
          nodeId: 'node-a',
          stateDirectory,
          resourceId: first.resourceId,
          retirementId: randomUUID(),
        }),
      ).toMatchObject({ ok: false });
    }, 60_000);

    // 【補足】launch: false で起動意図（INTENT）だけを記録した状態を stop すると、即座に RETIRED になり、
    // その後に遅れて届いた ensure（launch: true）も起動せず RETIRED を返す（フェンス＝以後の起動を遮断）ことを検証する。
    it('retires an unlaunched intent atomically and fences every late ensure', async () => {
      const request = ensureRequest();
      expect(await bootstrap({ ...request, launch: false })).toMatchObject({
        ok: true,
        result: { state: 'INTENT', pid: null },
      });
      expect(
        await bootstrap({
          protocolVersion: 1,
          operation: 'stop',
          nodeId: 'node-a',
          stateDirectory,
          resourceId: request.resourceId,
          retirementId: randomUUID(),
        }),
      ).toMatchObject({
        ok: true,
        result: {
          state: 'RETIRED',
          pid: null,
          cleanProof: { resourceId: request.resourceId },
        },
      });
      expect(await bootstrap(request)).toMatchObject({
        ok: true,
        result: { state: 'RETIRED', pid: null },
      });
    });

    // 【補足】ワーカーの stdout.log / stderr.log を開く段階で失敗（EMFILE＝ファイルディスクリプタ上限）した場合、
    // 起動前の失敗だと証明できるので FAILED とし、以後の ensure でも起動を再試行しないこと、
    // そして stop で RETIRED にできることを検証する。fs.open だけを一時的にモックし、
    // executeSshBootstrap をこのプロセス内で直接呼んで失敗を注入している。
    it.each(['stdout.log', 'stderr.log'])(
      'retires a proven failed %s open without retrying the launch',
      async (log) => {
        const request = ensureRequest();
        const open = fs.open;
        const failure = vi
          .spyOn(fs, 'open')
          .mockImplementation(async (...args) => {
            if (String(args[0]).endsWith(`/${log}`))
              throw Object.assign(new Error('Descriptor limit'), {
                code: 'EMFILE',
              });
            return open(...args);
          });
        try {
          expect(await executeSshBootstrap(request)).toMatchObject({
            state: 'FAILED',
            pid: null,
          });
        } finally {
          failure.mockRestore();
        }
        expect(await bootstrap(request)).toMatchObject({
          ok: true,
          result: { state: 'FAILED', pid: null },
        });
        expect(
          await bootstrap({
            ...request,
            operation: 'stop',
            retirementId: randomUUID(),
          }),
        ).toMatchObject({ ok: true, result: { state: 'RETIRED', pid: null } });
        expect(await bootstrap(request)).toMatchObject({
          ok: true,
          result: { state: 'RETIRED', pid: null },
        });
      },
    );

    // 【補足】存在しないエントリーファイルを指定して起動に失敗した場合、FAILED となり、
    // 起動権の記録（launch.claim）は stop 後も削除・変更されないことを検証する。
    // claim を消すと「まだ誰も起動していない」と誤解され、二重起動につながるため。
    it('retires a failed spawn without deleting its unique launch claim', async () => {
      const request = {
        ...ensureRequest(),
        workerEntry: path.join(root, 'missing', 'entry.mjs'),
      };
      expect(await bootstrap(request)).toMatchObject({
        ok: true,
        result: { state: 'FAILED', pid: null },
      });
      const claim = path.join(
        stateDirectory,
        'resources',
        request.resourceId,
        'launch.claim',
      );
      const original = await readFile(claim, 'utf8');
      expect(await bootstrap(request)).toMatchObject({
        ok: true,
        result: { state: 'FAILED', pid: null },
      });
      expect(
        await bootstrap({
          ...request,
          operation: 'stop',
          retirementId: randomUUID(),
        }),
      ).toMatchObject({ ok: true, result: { state: 'RETIRED', pid: null } });
      expect(await readFile(claim, 'utf8')).toBe(original);
      expect(await bootstrap(request)).toMatchObject({
        ok: true,
        result: { state: 'RETIRED', pid: null },
      });
    });

    // 【補足】ランチャーがワーカーを起動した後、pid.json の公開（fs.link による原子的な書き込み）に失敗しても、
    // 次の ensure/observe で同じワーカーを回収でき（PID が変わらない＝二重起動しない）、
    // stop でそのワーカーを確実に止められることを検証する。
    it('recovers the same worker when the launcher cannot publish its PID', async () => {
      const request = ensureRequest();
      const link = fs.link;
      const failure = vi
        .spyOn(fs, 'link')
        .mockImplementation(async (...args) => {
          if (String(args[1]).endsWith('/pid.json'))
            throw Object.assign(new Error('PID write failed'), { code: 'EIO' });
          return link(...args);
        });
      try {
        const observed = await executeSshBootstrap(request);
        if (typeof observed['pid'] === 'number') pids.add(observed['pid']);
      } finally {
        failure.mockRestore();
      }
      const original = await ready(request);
      expect((await ready(request))['pid']).toBe(original['pid']);
      expect(
        await bootstrap({
          ...request,
          operation: 'stop',
          retirementId: randomUUID(),
        }),
      ).toMatchObject({
        ok: true,
        result: { state: 'RETIRED', pid: original['pid'] },
      });
      expect(() => process.kill(Number(original['pid']), 0)).toThrow();
    }, 60_000);

    // 【補足】起動途中（STARTING）のワーカーに stop が来た場合の競合を検証する。
    // 1. entry.mjs を書き換え、ワーカーが「entered ファイルを書いた後、continue ファイルができるまで待つ」ようにする
    //    （起動途中で意図的に止めておくためのゲート）
    // 2. その間の stop は retryable: true の retirement_pending で保留され、stop.json（退役フェンス）はまだ書かれない
    // 3. ゲートを開けてワーカーを READY にした後、同じ retirementId で stop すると、同じ PID のワーカーが
    //    退役し cleanProof に retirementId が記録される
    // 起動途中のプロセスを置き去りにしたまま「退役済み」としないため。
    // expect.poll は条件が満たされるまで繰り返し評価する vitest の機能。
    it('waits for the original starting worker before writing its retirement fence', async () => {
      const request = ensureRequest();
      const entered = path.join(root, 'entered');
      const gate = path.join(root, 'continue');
      await writeFile(
        entry,
        `${pinMachineId}import {register} from ${JSON.stringify(api)};\nimport {access,writeFile} from 'node:fs/promises';\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nif(process.argv[2]==='managed-runtime-bootstrap-worker'){await writeFile(${JSON.stringify(entered)},String(process.pid));while(!(await access(${JSON.stringify(gate)}).then(()=>true,()=>false))){await new Promise(r=>setTimeout(r,10));}await (await import(${JSON.stringify(workerSource)})).runManagedRuntimeBootstrapWorker(process.argv[3]);}else{await (await import(${JSON.stringify(source)})).runManagedRuntimeBootstrap();}\n`,
      );
      const launching = bootstrap(request);
      const retirementId = randomUUID();
      try {
        await expect
          .poll(async () => readFile(entered, 'utf8'), { timeout: 10_000 })
          .toMatch(/^\d+$/);
        const pid = Number(await readFile(entered, 'utf8'));
        pids.add(pid);
        expect(
          await bootstrap({ ...request, operation: 'stop', retirementId }),
        ).toMatchObject({
          ok: false,
          error: { code: 'ssh_runtime_retirement_pending', retryable: true },
        });
        await expect(
          readFile(
            path.join(
              stateDirectory,
              'resources',
              request.resourceId,
              'stop.json',
            ),
          ),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await writeFile(gate, 'continue');
        await launching;
      }
      const original = await ready(request);
      expect(original['pid']).toBe(Number(await readFile(entered, 'utf8')));
      expect(
        await bootstrap({ ...request, operation: 'stop', retirementId }),
      ).toMatchObject({
        ok: true,
        result: {
          state: 'RETIRED',
          pid: original['pid'],
          cleanProof: { retirementId },
        },
      });
      expect(() => process.kill(Number(original['pid']), 0)).toThrow();
    }, 60_000);

    // 【補足】制御プレーンが期待する qwen のバージョンとノード上のバージョンが違う場合、
    // 起動権（launch.claim）を取る前に version_conflict（再試行不可）で拒否することを検証する。
    it('refuses a changed pinned Qwen version before claiming a launch', async () => {
      const request = ensureRequest();
      const response = await bootstrap({
        ...request,
        expectedQwenVersion: `${expectedQwenVersion}-different`,
      });
      expect(response).toMatchObject({
        ok: false,
        error: { code: 'ssh_runtime_version_conflict', retryable: false },
      });
      await expect(
        readFile(
          path.join(
            stateDirectory,
            'resources',
            request.resourceId,
            'launch.claim',
          ),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    // 【補足】既存の空ディレクトリを probe して得た身元を、そのまま（作り直したり補完したりせず）
    // register-storage で登録できることを検証する。
    it('can register an existing empty directory without synthesizing its birth identity', async () => {
      const empty = path.join(root, 'empty');
      await mkdir(empty);
      const probe = await executeSshBootstrap({
        protocolVersion: 1,
        operation: 'probe',
        nodeId: 'node-a',
        stateDirectory,
        root: empty,
        allowedRoots: [root],
      });
      const original = probe['identity'] as SshStorageIdentity;
      const registered = {
        ...original,
        version: 2,
        tenantId: 'tenant-a',
        storageId: 'empty-storage',
        registrationId: randomUUID(),
      };
      expect(
        await executeSshBootstrap({
          protocolVersion: 1,
          operation: 'register-storage',
          nodeId: 'node-a',
          stateDirectory,
          identity: original,
          marker: registered,
        }),
      ).toEqual({ identity: original, marker: registered });
    });

    // 【補足】ワークスペースのルート、または作業ディレクトリ（cwdRelative）が読み取り専用（0o500）の場合、
    // probe（ディレクトリのプレビュー）が失敗することを検証する。root ユーザーは権限を無視して書けてしまうため
    // スキップする（process.getuid?.() は Windows では未定義なのでオプショナルチェーンで呼ぶ）。
    it.skipIf(process.getuid?.() === 0).each(['root', 'cwd'])(
      'refuses a read-only %s during directory preview',
      async (selection) => {
        const target =
          selection === 'root' ? workspace : path.join(workspace, 'read-only');
        if (selection !== 'root') await mkdir(target);
        await chmod(target, 0o500);
        try {
          expect(
            await bootstrap({
              protocolVersion: 1,
              operation: 'probe',
              nodeId: 'node-a',
              stateDirectory,
              root: workspace,
              allowedRoots: [root],
              cwdRelative: selection === 'root' ? '.' : 'read-only',
            }),
          ).toMatchObject({ ok: false });
        } finally {
          await chmod(target, 0o700);
        }
      },
    );

    // 【補足】writeSshPrivateJson を 12 並列で書きつつ、書き込み完了まで readSshPrivateJson で読み続け、
    // 読めたときは常に完全な JSON であること（途中まで書かれた壊れた内容が見えない）を検証する。
    // まだファイルが無い瞬間の ENOENT だけは許容する。「一時ファイル → link」による原子的な公開の確認。
    it('publishes only complete immutable JSON records under concurrent readers and writers', async () => {
      const file = path.join(stateDirectory, 'atomic.json');
      const value = { record: 'x'.repeat(32 * 1024) };
      let completed = false;
      const writing = Promise.all(
        Array.from({ length: 12 }, () => writeSshPrivateJson(file, value)),
      ).finally(() => {
        completed = true;
      });
      try {
        while (!completed) {
          try {
            expect(await readSshPrivateJson(file)).toEqual(value);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      } finally {
        await writing;
      }
      expect(await readSshPrivateJson(file)).toEqual(value);
    });

    // 【補足】launch.claim が壊れた内容（'{'）になっている場合、起動せず再試行不可のエラーで止まることを検証する。
    // 他のランチャーが起動途中で落ちた可能性があり、勝手に起動すると二重起動の恐れがあるため。
    it('keeps an incomplete launch claim blocked without spawning', async () => {
      const request = ensureRequest();
      await bootstrap({ ...request, launch: false });
      await writeFile(
        path.join(
          stateDirectory,
          'resources',
          request.resourceId,
          'launch.claim',
        ),
        '{',
        { mode: 0o600 },
      );
      expect(await bootstrap(request)).toMatchObject({
        ok: false,
        error: { retryable: false },
      });
    });

    // 【補足】稼働中のワーカーの launch.claim が削除されても、新たに起動し直さず identity_conflict で拒否し、
    // 既存ワーカーはそのまま生きていることを検証する（process.kill(pid, 0) はシグナルを送らず生存確認だけを行う）。
    it('never relaunches when an existing worker loses its launch claim', async () => {
      const request = ensureRequest();
      const original = await ready(request);
      await rm(
        path.join(
          stateDirectory,
          'resources',
          request.resourceId,
          'launch.claim',
        ),
      );
      expect(await bootstrap(request)).toMatchObject({
        ok: false,
        error: { code: 'ssh_runtime_identity_conflict', retryable: false },
      });
      expect(() => process.kill(Number(original['pid']), 0)).not.toThrow();
    }, 60_000);
  },
);
