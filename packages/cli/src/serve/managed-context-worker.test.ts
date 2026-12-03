/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as tar from 'tar';
import { compileManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import {
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import { extensionToolInput } from './hosted-extension-tool-context.js';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {
  isManagedContextReady,
  MANAGED_CONTEXT_PROTOCOL,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import {
  readManagedRuntimeWorkerBoot,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
  type ManagedToolReference,
} from './managed-runtime-tool-executor.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  registerManagedContextRoutes,
  selectShellCapturePublisher,
} from './managed-context-worker.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  ManagedShellPublisherRegistry,
  MANAGED_SHELL_PUBLISHER_ROUTE,
} from './managed-shell-publisher.js';
import { PUBLICATION_INSTALL_ROUTE } from './remote-shell-result-publication.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_PROFILE,
} from './managed-workspace-activation.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  MANAGED_RUNTIME_PROVIDER_PROTOCOL,
} from './managed-runtime-provider-protocol.js';

// 【補足】このファイルの役割: managed-context-worker.ts（Managed Runtime の「コンテキストワーカー」が
// 登録する HTTP ルート一式）の結合テスト。startManagedRuntimeAttestationWorker で実際に HTTP サーバーを起動し、
// fetch で各ルートを叩いて応答を確認する。主な検証テーマ:
//   1. boot（起動設定文書）の読み取りと、宣言されたルート以外は 404 を返すこと
//   2. attest（身元証明）/ context（セッションごとの作業ディレクトリ登録＝installation）の受理・拒否
//   3. ツール実行ゲート: 各セッションのツール（read/write/edit/glob/shell）が自分の作業ディレクトリ内
//      だけで動き、シンボリックリンクや絶対パス、他セッションのディレクトリを経由した「外への脱出」を拒否すること
//   4. Workspace 実行のアクティベーション（activate/release）
//   5. バックグラウンド Shell の監督（supervisor）注入と、シェル結果の公開先（publisher）選択
// マルチテナントのワーカーで「あるセッションのツールが他セッションや Workspace 外のファイルに触れない」ことを
// 保証するのが最大の目的。
//
// 【補足】glob ツールは別スレッド（worker）で JS ファイル glob-search-worker.js を動かす。CLI のテストでは
// core をソース（.ts）のまま参照するため、そのままでは worker 用の JS が無い。そこで:
//   - vi.hoisted で共有の入れ物を作り（vi.mock のファクトリはファイル先頭へ巻き上げられるので、通常の変数は参照できない）、
//   - bundlePaths.js の resolveBundleDir だけをその一時ディレクトリを返すようモックし、
//   - beforeAll で esbuild を使い core の glob-search-worker.ts を 1 ファイルの ESM にバンドルして置く。
// banner は ESM 内でも require() を使えるようにするための定型句。afterAll で一時ディレクトリを消す。
const globWorkerAssets = vi.hoisted(() => ({ directory: '' }));
vi.mock(
  '@qwen-code/qwen-code-core/utils/bundlePaths.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/bundlePaths.js')
    >()),
    resolveBundleDir: () => globWorkerAssets.directory,
  }),
);

// CLI tests alias Core to source; give each suite its own real JS worker asset.
// CLI のテストは Core をソースへエイリアスしているので、各スイートに本物の JS ワーカーアセットを用意する。
beforeAll(async () => {
  globWorkerAssets.directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'managed-glob-asset-'),
  );
  const { build } = await import('esbuild');
  await build({
    entryPoints: [
      path.resolve(
        import.meta.dirname,
        '../../../core/src/tools/glob-search-worker.ts',
      ),
    ],
    outfile: path.join(globWorkerAssets.directory, 'glob-search-worker.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });
}, 30_000);

afterAll(() => {
  if (globWorkerAssets.directory)
    fs.rmSync(globWorkerAssets.directory, { recursive: true, force: true });
});

// 【補足】フィクスチャに書かれた「期待する応答」の形。200 なら body を完全一致で、それ以外は code（エラーコード）で比較する。
interface Expected {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;
}

// 【補足】contracts/managed-context-v1.fixtures.json（コントロールプレーンと共有する契約フィクスチャ）。
// boot は正しい boot v2 文書、bootCases は受理/拒否すべき boot の一覧、attestationCases は attest 要求と期待応答、
// installationSequences は context 登録要求を順に送ったときの期待応答の列（同じ操作の再送や衝突を表現する）。
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'contracts',
      'managed-context-v1.fixtures.json',
    ),
    'utf8',
  ),
) as {
  boot: ManagedContextBoot;
  bootCases: Array<{ id: string; boot: unknown; valid: boolean }>;
  attestationCases: Array<{ id: string; body: unknown; expected: Expected }>;
  installationSequences: Array<{
    id: string;
    steps: Array<{
      request: { binding: Record<string, string> } & Record<string, unknown>;
      expected: Expected;
    }>;
  }>;
};

// 【補足】テスト全体で使う定数。HEADERS は内部 API の認証ヘッダー一式（Bearer トークン、リース ID と世代 epoch、
// キャッシュ禁止、JSON）。ATTEST 〜 CANCEL は各ルートのパス。UNAVAILABLE は「作業ディレクトリが使えない」ときの
// 標準エラー応答。CANONICAL_ATTESTATION は正しい attest 要求の本文。
const BOOT = fixtures.boot;
const HEADERS = Object.freeze({
  authorization: `Bearer ${BOOT.token}`,
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': BOOT.leaseId,
  'x-qwen-managed-lease-epoch': String(BOOT.epoch),
});
const ATTEST = '/internal/managed-runtime/v3/attest';
const CONTEXT = '/internal/managed-runtime/v3/context';
const EXECUTE = '/internal/managed-runtime/v2/execute';
const STATUS = '/internal/managed-runtime/v2/status';
const CANCEL = '/internal/managed-runtime/v2/cancel';
const ACTIVATION = WORKSPACE_ACTIVATION_ROUTE.path;
const UNAVAILABLE = {
  code: 'managed_context_unavailable',
  error: 'Managed context directory is unavailable.',
};
const CANONICAL_ATTESTATION = fixtures.attestationCases.find(
  (fixture) => fixture.id === 'canonical',
)!.body;
/** Every directory that an installation fixture installs. （installation フィクスチャが登録に成功する全ディレクトリ） */
const FIXTURE_DIRECTORIES = new Set(
  fixtures.installationSequences.flatMap((sequence) =>
    sequence.steps
      .filter((step) => step.expected.status === 200)
      .map((step) => step.request.binding['cwdRelative']),
  ),
);

// 【補足】テスト中に起動したワーカーを記録し、afterEach で全て閉じる（ポートやプロセスのリーク防止）。
const openWorkers = new Set<ManagedRuntimeAttestationWorkerHandle>();

afterEach(async () => {
  await Promise.all([...openWorkers].map((worker) => worker.close()));
  openWorkers.clear();
});

// 【補足】以下はテスト用ヘルパー群:
//   startWorker: boot でワーカーを起動し、待ち受け URL（origin）を返す。
//   post: 既定で認証ヘッダー付きの POST を送る。
//   expectAnswer: 応答のステータス・no-store ヘッダー・本文（成功時は完全一致、失敗時は code）を検証する。
//   emptyAnswer: 404 等の本文を文字列で取り出し、比較しやすい形にまとめる。
async function startWorker(
  boot: ManagedContextBoot | ManagedRuntimeWorkerBoot,
): Promise<string> {
  const worker = await startManagedRuntimeAttestationWorker(boot);
  openWorkers.add(worker);
  return worker.ready.url;
}

function post(
  origin: string,
  route: string,
  body: unknown,
  headers: Record<string, string> = HEADERS,
): Promise<Response> {
  return fetch(`${origin}${route}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function expectAnswer(response: Response, expected: Expected) {
  expect(response.status).toBe(expected.status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  if (expected.status === 200) {
    expect(body).toStrictEqual(expected.body);
  } else {
    expect(body).toStrictEqual({
      code: expected.code,
      error: expect.any(String),
    });
  }
}

async function emptyAnswer(route: string, response: Response) {
  return {
    route,
    status: response.status,
    body: await response.text(),
    cacheControl: response.headers.get('cache-control'),
  };
}

/** Installs each directory for its own Session; returns the 409 bodies. （各ディレクトリをそれぞれ別セッションとして登録し、409 で拒否された応答本文を返す） */
async function refusals(origin: string, directories: readonly string[]) {
  const bodies = [];
  for (const [index, cwdRelative] of directories.entries()) {
    const response = await post(
      origin,
      CONTEXT,
      installation(`session-${index}`, cwdRelative),
    );
    bodies.push(
      response.status === 409 ? await response.json() : response.status,
    );
  }
  return bodies;
}

/** A Workspace mount with the given directories, removed after the test. （指定サブディレクトリを持つ Workspace マウント相当の一時ディレクトリ。テスト後に削除される） */
function workspace(directories: readonly string[] = ['services/api']): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-managed-context-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const directory of directories) {
    fs.mkdirSync(path.join(root, ...directory.split('/')), { recursive: true });
  }
  return root;
}

// 【補足】シンボリックリンクを解決した実パス（macOS の /var → /private/var 等）に cwdRelative を連結する。
// ワーカーが返す絶対パスとの比較に使う。
function realDirectory(root: string, cwdRelative: string): string {
  return path.join(fs.realpathSync.native(root), ...cwdRelative.split('/'));
}

// 【補足】context ルートへの登録要求（installation）を組み立てる。binding はテナント・Workspace・ストレージ・
// 作業ディレクトリ（cwdRelative）などセッションの割り当て情報で、contextDigest はその binding のダイジェスト。
// 【推測】同じ operationId の再送は冪等に扱われる（フィクスチャの installationSequences 参照）。
function installation(
  sessionId: string,
  cwdRelative: string,
  operationId = `op-${sessionId}`,
) {
  const binding = {
    tenantId: BOOT.tenantId,
    workspaceId: BOOT.workspaceId,
    workspaceGeneration: BOOT.workspaceGeneration,
    storageId: BOOT.storageId,
    cwdRelative,
    contextConfigRef: 'config:bundle-3@r12',
    contextRevision: '1',
  };
  return {
    protocolVersion: 3,
    managedContext: MANAGED_CONTEXT_PROTOCOL,
    operationId,
    sessionId,
    binding,
    contextDigest: computeManagedContextDigest(binding),
  };
}

// 【補足】binding の contextConfigRef を差し替えるので contextDigest も再計算する。
/** `installation` carrying the workspace contextConfigRef, for the digest-gated boot. （Workspace 用 contextConfigRef を持つ installation。ケイパビリティ・ダイジェストで制限された boot 用） */
function workspaceInstallation(
  sessionId: string,
  cwdRelative: string,
  operationId = `op-${sessionId}`,
) {
  const request = installation(sessionId, cwdRelative, operationId);
  const binding = {
    ...request.binding,
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
  };
  return {
    ...request,
    binding,
    contextDigest: computeManagedContextDigest(binding),
  };
}

/** Activation request for a workspaceInstallation-installed Session. （workspaceInstallation で登録したセッションの activation 要求。operation で activate/release 等を指定） */
function workspaceActivation(
  request: ReturnType<typeof workspaceInstallation>,
  operation = 'activate',
) {
  return {
    protocolVersion: 1,
    operation,
    sessionId: request.sessionId,
    contextDigest: request.contextDigest,
    contextConfigRef: request.binding.contextConfigRef,
    profile: WORKSPACE_EXECUTION_PROFILE,
  };
}

// 【補足】ツール実行要求（protocolVersion 2）を作る。reference は呼び出しを一意に識別する
// （セッション・プロンプト・呼び出し ID・引数ダイジェスト）。既定はシェルツールで、toolName/input を上書きして他のツールにも使う。
function shell(sessionId: string, callId: string, command: string) {
  return {
    protocolVersion: 2,
    reference: {
      sessionId,
      promptId: 'prompt-1',
      callId,
      argsDigest: `digest-${callId}`,
    },
    toolName: 'run_shell_command',
    input: { command },
  };
}

/**
 * A shell command that writes the session and project directory its shell
 * sees to `file`, in any shell the Shell tool picks.
 *
 * 日本語
 * シェルから見えるセッション ID とプロジェクトディレクトリを `file` に書き出すシェルコマンド。
 * Shell ツールがどのシェルを選んでも動くよう、node -e で環境変数
 * QWEN_CODE_SESSION_ID / QWEN_CODE_PROJECT_DIR を出力する。
 */
function writeShellEnvironment(file: string): string {
  const script =
    "process.stdout.write([process.env.QWEN_CODE_SESSION_ID, process.env.QWEN_CODE_PROJECT_DIR].join('|'))";
  return `"${process.execPath}" -e "${script}" > ${file}`;
}

// 【補足】「ランタイムインスタンス ID + セッション ID の SHA-256 先頭 32 桁」でワーカー内で一意な ID にしている。
/** The session a Runtime Session's calls run as. （Runtime セッションの呼び出しが実際に使う内部セッション ID） */
function sessionKey(sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return `${BOOT.runtimeInstanceId}.${digest.slice(0, 32)}`;
}

// 【補足】指定ディレクトリ用のツールセットを直接作る（HTTP を経由しない単体レベルのテスト用）。
function tools(directory: string) {
  return createManagedToolSet(directory, 'runtime-01');
}

// 【補足】ディレクトリへのリンクを作る。'junction' は Windows 用の種別指定で、他 OS では無視され通常のシンボリックリンクになる。
function symlinkDirectory(target: string, link: string): void {
  fs.symlinkSync(target, link, 'junction');
}

// 【補足】ワーカー起動（boot）に関するテスト群。
describe('Managed context worker boot', () => {
  it.each(fixtures.bootCases)(
    // 【補足】フィクスチャの各 boot を標準入力（Readable.from で作ったストリーム）から読み、受理/拒否を確認する。
    'reads the $id boot case from standard input',
    async (fixture) => {
      const read = readManagedRuntimeWorkerBoot(
        Readable.from([JSON.stringify(fixture.boot)]),
      );
      if (fixture.valid) {
        await expect(read).resolves.toStrictEqual(fixture.boot);
      } else {
        await expect(read).rejects.toThrow(
          'Managed Runtime worker boot payload is invalid.',
        );
      }
    },
  );

  it.each([
    // 【補足】mountRoot の途中に不正な UTF-8（サロゲートを符号化したバイト列・UTF-8 に現れない 0xFF）を埋め込んだ
    // boot は拒否する。置換文字に化けたまま通ると、意図しないパスをマウントルートとして扱ってしまうおそれがある。
    ['an encoded surrogate', Buffer.from([0xed, 0xa0, 0x80])],
    ['a byte that is never UTF-8', Buffer.from([0xff])],
  ])('refuses a boot v2 document with %s', async (_label, bytes) => {
    const [before, after] = JSON.stringify({
      ...BOOT,
      mountRoot: '/mnt/X',
    }).split('X');
    const document = Buffer.concat([
      Buffer.from(before!),
      bytes,
      Buffer.from(after!),
    ]);

    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([document])),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
  });

  it.skipIf(process.platform !== 'darwin')(
    // 【補足】macOS 限定の拡張機能（extension）の総合テスト。流れ:
    //   1. 一時ディレクトリに拡張パッケージ（qwen-extension.json + resource.txt、機密設定 SELECTED_SECRET 付き）を作り、
    //      コンパイルして tar.gz にまとめる。ダイジェストで内容を固定する pin を作る。
    //   2. 開発者向け拡張ケイパビリティでワーカーを起動し、attest → パッケージのアップロード（PUT）。
    //   3. 拡張の prepare（設定値を渡す。応答に秘密値が含まれないこと）→ activate → context 登録 → activation。
    //   4. 履歴の bind を行ったうえで、拡張のソースを指定した read_file / glob は拡張パッケージ内だけを見る
    //      （Workspace 側のファイルは見えない）。拡張パッケージへの write_file や ../ による脱出は失敗する。
    //   5. 拡張コンテキストのシェルでは、その拡張の設定値だけが環境変数に入り、他の環境変数
    //      （OTHER_EXTENSION_SECRET）は継承されず、作業ディレクトリはセッションのディレクトリ。
    //   6. 別セッション（sibling）が同じ拡張の設定を使おうとすると拒否される（500）。
    'routes exact extension assets read-only and native Shell with private settings through the selected worker',
    async () => {
      const root = workspace(['services/api', 'services/web']);
      const cache = fs.mkdtempSync(
        path.join(os.tmpdir(), 'extension-worker-cache-'),
      );
      const source = fs.mkdtempSync(
        path.join(os.tmpdir(), 'extension-worker-source-'),
      );
      onTestFinished(() => {
        fs.rmSync(cache, { recursive: true, force: true });
        fs.rmSync(source, { recursive: true, force: true });
        vi.unstubAllEnvs();
      });
      fs.writeFileSync(
        path.join(source, 'qwen-extension.json'),
        JSON.stringify({
          name: 'native-test',
          version: '1.0.0',
          settings: [
            { name: 'Token', envVar: 'SELECTED_SECRET', sensitive: true },
          ],
        }),
      );
      fs.writeFileSync(
        path.join(source, 'resource.txt'),
        'private package resource',
      );
      const target = {
        platform: 'darwin' as const,
        arch: process.arch as 'arm64' | 'x64',
      };
      const compiled = await compileManagedExtensionPackage(source, {
        target,
        resolveRecipes: false,
      });
      const archive = path.join(cache, 'upload.tgz');
      await tar.c({ cwd: source, file: archive, gzip: true }, [
        'qwen-extension.json',
        'resource.txt',
      ]);
      const bytes = fs.readFileSync(archive);
      const pin = {
        extensionId: 'one',
        packageRevision: 1,
        packageDigest: createHash('sha256').update(bytes).digest('hex'),
        settingsRevision: 1,
      };
      vi.stubEnv('OTHER_EXTENSION_SECRET', 'must-not-inherit');
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: cache,
        },
      });
      const attested = await post(origin, ATTEST, {
        ...(CANONICAL_ATTESTATION as Record<string, unknown>),
        mountRoot: root,
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: cache,
        },
      });
      expect(attested.status).toBe(200);
      expect((await attested.json()).managedExtensions).toStrictEqual({
        enabled: true,
        mode: 'developer-process-group',
        cacheDirectory: cache,
      });
      const uploaded = await fetch(
        `${origin}/internal/managed-runtime/v3/extensions/packages/${pin.packageDigest}`,
        {
          method: 'PUT',
          headers: { ...HEADERS, 'content-type': 'application/gzip' },
          body: bytes,
        },
      );
      expect(uploaded.status).toBe(200);
      const installed = workspaceInstallation(
        '550e8400-e29b-41d4-a716-446655440101',
        'services/api',
      );
      const operationId = randomUUID();
      const command = {
        operationId,
        actorKey: 'a'.repeat(64),
        expectedRevision: 0,
        extensions: [pin],
      };
      const control = (operation: Record<string, unknown>) =>
        post(origin, '/internal/managed-runtime/v3/extensions', {
          protocolVersion: 1,
          sessionKey: {
            tenantId: BOOT.tenantId,
            workspaceId: BOOT.workspaceId,
            sessionId: '550e8400-e29b-41d4-a716-446655440201',
          },
          contextBinding: installed.binding,
          operation,
        });
      const prepared = await control({
        kind: 'extension-prepare',
        operationId,
        command,
        expectedRevision: 0,
        extensions: [pin],
        baseMcpServers: [],
        baseHookCatalog: null,
        settings: { one: { SELECTED_SECRET: 'owned-secret' } },
        toolProfile: 'hosted-workspace-shell/1',
        packageManifests: { one: compiled.manifest },
      });
      expect(prepared.status).toBe(200);
      expect(JSON.stringify(await prepared.json())).not.toContain(
        'owned-secret',
      );
      expect(
        (
          await control({
            kind: 'extension-activate',
            operationId,
            expectedRevision: 0,
            revision: 1,
          })
        ).status,
      ).toBe(200);
      expect((await post(origin, CONTEXT, installed)).status).toBe(200);
      expect(
        (await post(origin, ACTIVATION, workspaceActivation(installed))).status,
      ).toBe(200);
      const globalHistory = vi
        .spyOn(Storage, 'getGlobalQwenDir')
        .mockReturnValue(path.join(cache, 'global-history'));
      onTestFinished(() => globalHistory.mockRestore());
      const historyBound = await post(
        origin,
        MANAGED_RUNTIME_PROVIDER_ROUTE.path,
        {
          protocolVersion: 1,
          providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
          session: {
            harnessSessionId: '550e8400-e29b-41d4-a716-446655440201',
            runtimeSessionId: '550e8400-e29b-41d4-a716-446655440101',
            turnKind: 'continuation',
          },
          operation: { kind: 'raw-file-history', action: 'bind', state: null },
        },
      );
      expect(historyBound.status).toBe(200);
      const config = {
        revision: 1,
        packages: [{ pin, assetRoot: 'extension://one/' }],
      };
      const call = async (
        id: string,
        toolName: string,
        input: Record<string, unknown>,
      ) =>
        post(origin, EXECUTE, {
          ...shell('550e8400-e29b-41d4-a716-446655440101', id, ''),
          toolName,
          input: extensionToolInput(
            '550e8400-e29b-41d4-a716-446655440201',
            config,
            toolName,
            input,
          ),
        });
      const selector = {
        extensionId: pin.extensionId,
        packageRevision: pin.packageRevision,
        packageDigest: pin.packageDigest,
      };
      const read = await call('extension-read', 'read_file', {
        file_path: 'resource.txt',
        extension_source: selector,
      });
      expect(read.status).toBe(200);
      expect(JSON.stringify(await read.json())).toContain(
        'private package resource',
      );
      expect(fs.existsSync(path.join(root, 'services/api/resource.txt'))).toBe(
        false,
      );
      fs.writeFileSync(
        path.join(root, 'services/api/workspace-only.txt'),
        'workspace',
      );
      const globbed = await call('extension-glob', 'glob', {
        pattern: '*.txt',
        extension_source: selector,
      });
      expect(globbed.status).toBe(200);
      const globBody = JSON.stringify(await globbed.json());
      expect(globBody).toContain('resource.txt');
      expect(globBody).not.toContain('workspace-only.txt');
      const writeAttempt = await post(origin, EXECUTE, {
        ...shell('550e8400-e29b-41d4-a716-446655440101', 'extension-write', ''),
        toolName: 'write_file',
        input: {
          file_path: 'resource.txt',
          content: 'must not write',
          managedExtension: {
            harnessSessionId: '550e8400-e29b-41d4-a716-446655440201',
            configRevision: 1,
            pin,
          },
        },
      });
      expect(writeAttempt.status).toBe(500);
      const readAgain = await call('extension-read-again', 'read_file', {
        file_path: 'resource.txt',
        extension_source: selector,
      });
      expect(JSON.stringify(await readAgain.json())).toContain(
        'private package resource',
      );

      const escaped = await call('extension-escape', 'read_file', {
        file_path: '../../../etc/passwd',
        extension_source: selector,
      });
      expect(JSON.stringify(await escaped.json())).not.toContain('root:');
      const shellResponse = await call('extension-shell', 'run_shell_command', {
        command:
          'printf "%s|%s|%s" "$SELECTED_SECRET" "${OTHER_EXTENSION_SECRET-unset}" "$PWD"',
        extension_context: selector,
      });
      expect(shellResponse.status).toBe(200);
      const shellBody = JSON.stringify(await shellResponse.json());
      expect(shellBody).toContain('owned-secret|unset|');
      expect(shellBody).toContain(realDirectory(root, 'services/api'));
      const sibling = workspaceInstallation(
        '550e8400-e29b-41d4-a716-446655440102',
        'services/web',
      );
      await post(origin, CONTEXT, sibling);
      await post(origin, ACTIVATION, workspaceActivation(sibling));
      const crossScope = await post(origin, EXECUTE, {
        ...shell('550e8400-e29b-41d4-a716-446655440102', 'cross-extension', ''),
        toolName: 'read_file',
        input: extensionToolInput(
          '550e8400-e29b-41d4-a716-446655440201',
          config,
          'read_file',
          {
            file_path: 'resource.txt',
            extension_source: selector,
          },
        ),
      });
      expect(crossScope.status).toBe(500);
    },
  );

  // 【補足】起動時の ready 文書が boot v2 用の形（キーとその順序まで）であり、宣言されたルートだけが応答すること。
  // 旧版パス・末尾スラッシュ・クエリ付き・未宣言のパス・GET は、本文なし・no-store の 404。
  // ツール実行系ルート（execute/status/cancel）は存在するので、空の本文には 400（形式不正）を返す。
  // 余計なルートを公開しない（攻撃面を増やさない）ことの確認。
  it('answers ready v2 and serves exactly the boot v2 routes', async () => {
    const worker = await startManagedRuntimeAttestationWorker(BOOT);
    openWorkers.add(worker);
    const origin = worker.ready.url;

    expect(isManagedContextReady(worker.ready, BOOT)).toBe(true);
    expect(Object.keys(worker.ready)).toEqual([
      'type',
      'version',
      'managedContext',
      'runtimeInstanceId',
      'runtimeIncarnation',
      'leaseId',
      'epoch',
      'url',
    ]);
    expect(await post(origin, ATTEST, CANONICAL_ATTESTATION)).toHaveProperty(
      'status',
      200,
    );
    const undeclared = [
      '/internal/managed-runtime/v2/attest',
      `${ATTEST}/`,
      `${ATTEST}?check=1`,
      `${CONTEXT}/`,
      '/internal/managed-runtime/v3/execute',
      '/health',
    ];
    const answers = [];
    for (const route of undeclared) {
      answers.push(
        await emptyAnswer(
          route,
          await post(origin, route, CANONICAL_ATTESTATION),
        ),
      );
    }
    answers.push(
      await emptyAnswer(
        'GET',
        await fetch(`${origin}${ATTEST}`, { headers: HEADERS }),
      ),
    );
    const toolStatuses = [];
    for (const route of [EXECUTE, STATUS, CANCEL]) {
      toolStatuses.push((await post(origin, route, {})).status);
    }

    expect(answers).toStrictEqual(
      [...undeclared, 'GET'].map((route) => ({
        route,
        status: 404,
        body: '',
        cacheControl: 'no-store',
      })),
    );
    expect(toolStatuses).toEqual([400, 400, 400]);
  });

  // 【補足】ローカルの結果公開先（publisher: prepare/accept を持つオブジェクト）を渡して起動すると、
  // Tool v3 のルート（/v3/status 等）が有効になる。未知の呼び出しの状態問い合わせには 'unknown' を返す。
  // publisher のメソッドは呼ばれたら失敗するようにして、状態問い合わせだけでは公開処理が走らないことも確かめている。
  it('mounts Tool v3 when a local publisher is injected', async () => {
    const worker = await startManagedRuntimeAttestationWorker(BOOT, {
      prepare: async () => {
        throw new Error('unexpected capture');
      },
      accept: async () => {
        throw new Error('unexpected receipt');
      },
    });
    openWorkers.add(worker);
    const response = await post(
      worker.ready.url,
      '/internal/managed-runtime/v3/status',
      {
        protocolVersion: 3,
        toolResult: 'managed-tool-result/1',
        reference: {
          sessionId: 'runtime-session-a',
          promptId: 'turn-a',
          callId: 'call-a',
          argsDigest:
            '424b16b9aa8d9f0648c8b2e91ecd9fb09faba205685214a7ccb01702b3dd0ce8',
        },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      protocolVersion: 3,
      toolResult: 'managed-tool-result/1',
      state: 'unknown',
    });
  });

  // 【補足】Workspace ケイパビリティ + 公開先レジストリ付きで起動した単独ワーカーでは、シェル結果公開先の
  // 登録ルート 2 種が存在する（404 ではなく、空の本文に対して 400 か 409 を返す）ことを確認する。
  it('keeps both publication install routes on the standalone worker', async () => {
    const worker = await startManagedRuntimeAttestationWorker(
      { ...BOOT, capabilityDigest: WORKSPACE_CAPABILITY_DIGEST },
      undefined,
      new ManagedShellPublisherRegistry(),
    );
    openWorkers.add(worker);
    for (const route of [
      MANAGED_SHELL_PUBLISHER_ROUTE,
      PUBLICATION_INSTALL_ROUTE,
    ]) {
      const response = await post(worker.ready.url, route.path, {});
      expect([400, 409]).toContain(response.status);
    }
  });

  // 【補足】旧形式の boot v1 で起動したワーカーには attest / context の v3 ルートが存在しない（404）。
  // boot の版によって公開するルートが切り替わることの確認。
  it('answers 404 to the v3 routes under boot v1', async () => {
    const origin = await startWorker({
      type: 'boot',
      version: 1,
      token: BOOT.token,
      runtimeInstanceId: BOOT.runtimeInstanceId,
      runtimeIncarnation: BOOT.runtimeIncarnation,
      leaseId: BOOT.leaseId,
      epoch: BOOT.epoch,
      provisionRequestId: BOOT.provisionRequestId,
      tenantId: BOOT.tenantId,
      workspaceId: BOOT.workspaceId,
      workspaceGeneration: BOOT.workspaceGeneration,
      workspaceCwd: BOOT.mountRoot,
      capabilityDigest: BOOT.capabilityDigest,
      isolationClass: BOOT.isolationClass,
    });

    const answers = [];
    for (const route of [ATTEST, CONTEXT]) {
      answers.push(
        await emptyAnswer(
          route,
          await post(origin, route, CANONICAL_ATTESTATION),
        ),
      );
    }

    expect(answers).toStrictEqual(
      [ATTEST, CONTEXT].map((route) => ({
        route,
        status: 404,
        body: '',
        cacheControl: 'no-store',
      })),
    );
  });

  // 【補足】不正な boot（token に空白を含む）は、TCP の待ち受けを開く前に拒否される。
  // process.getActiveResourcesInfo() で 'TCPServerWrap'（待ち受け中のサーバー）の数が増えていないことを確認する。
  it('refuses an invalid boot v2 document before opening a listener', async () => {
    const listeners = () =>
      process
        .getActiveResourcesInfo()
        .filter((resource) => resource === 'TCPServerWrap').length;
    const before = listeners();

    await expect(
      startManagedRuntimeAttestationWorker({ ...BOOT, token: 'a b' }),
    ).rejects.toThrow('Managed context boot document is invalid.');
    expect(listeners()).toBe(before);
  });
});

// 【補足】attest / context ルートの「要求の規律」（認証・ヘッダー・本文形式・サイズ）のテスト群。
// beforeAll でワーカーを 1 つだけ起動して全テストで共有する（起動コストの節約）。
describe('Managed context worker routes', () => {
  let origin: string;
  let worker: ManagedRuntimeAttestationWorkerHandle;

  beforeAll(async () => {
    worker = await startManagedRuntimeAttestationWorker(BOOT);
    origin = worker.ready.url;
  });

  afterAll(async () => {
    await worker.close();
  });

  it.each(fixtures.attestationCases)(
    // 【補足】契約フィクスチャの attest ケースを HTTP 経由で送り、期待どおりの応答になるか確認する。
    'answers the $id attestation case over HTTP',
    async (fixture) => {
      await expectAnswer(
        await post(origin, ATTEST, fixture.body),
        fixture.expected,
      );
    },
  );

  it.each([ATTEST, CONTEXT])(
    // 【補足】[ヘッダー, 本文, 期待ステータス, 期待エラーコード] の表で、両ルート共通の前段チェックを確認する:
    //   401: 認証ヘッダーなし / トークン違い
    //   400: cache-control: no-store が無い、JSON として壊れている、オブジェクトでない、content-type が JSON でない、
    //        content-encoding で圧縮されている
    //   409: リース ID / リース世代（epoch）がこのワーカーと食い違う（'04' のような先頭 0 付きも別物扱い）
    //   413: 本文が 16 KiB を 1 バイト超える
    // どのエラー応答にも no-store が付くこと（認証情報を含む応答がキャッシュされないため）も確認する。
    // const { authorization: _, ...unsigned } は分割代入で「authorization だけを除いた残り」を作る書き方。
    'applies the request discipline of the owned routes to %s',
    async (route) => {
      const { authorization: _, ...unsigned } = HEADERS;
      const { 'cache-control': __, ...cacheable } = HEADERS;
      const cases: Array<[Record<string, string>, string, number, string]> = [
        [unsigned, '{}', 401, 'managed_runtime_unauthorized'],
        [
          { ...HEADERS, authorization: 'Bearer other-token' },
          '{}',
          401,
          'managed_runtime_unauthorized',
        ],
        [cacheable, '{}', 400, 'managed_runtime_attestation_invalid'],
        [
          { ...HEADERS, 'x-qwen-managed-lease-id': 'lease-02' },
          '{}',
          409,
          'managed_runtime_identity_conflict',
        ],
        [
          { ...HEADERS, 'x-qwen-managed-lease-epoch': '04' },
          '{}',
          409,
          'managed_runtime_identity_conflict',
        ],
        [HEADERS, '{', 400, 'managed_runtime_attestation_invalid'],
        [HEADERS, '"text"', 400, 'managed_runtime_attestation_invalid'],
        [
          { ...HEADERS, 'content-type': 'text/plain' },
          '{}',
          400,
          'managed_runtime_attestation_invalid',
        ],
        [
          { ...HEADERS, 'content-encoding': 'gzip' },
          '{}',
          400,
          'managed_runtime_attestation_invalid',
        ],
        [
          HEADERS,
          '{}'.padEnd(16 * 1024 + 1, ' '),
          413,
          'managed_runtime_attestation_too_large',
        ],
      ];
      const answers = [];
      for (const [headers, body] of cases) {
        const response = await post(origin, route, body, headers);
        answers.push({
          status: response.status,
          code: ((await response.json()) as { code: string }).code,
          cacheControl: response.headers.get('cache-control'),
        });
      }

      expect(answers).toStrictEqual(
        cases.map(([, , status, code]) => ({
          status,
          code,
          cacheControl: 'no-store',
        })),
      );
    },
  );

  // 【補足】境界値: ちょうど 16 KiB（空白で埋めた正しい JSON）は受理される。
  it('accepts a request body of exactly 16 KiB', async () => {
    const body = JSON.stringify(CANONICAL_ATTESTATION).padEnd(16 * 1024, ' ');

    expect((await post(origin, ATTEST, body)).status).toBe(200);
  });
});

// 【補足】context ルート（セッションの作業ディレクトリ登録＝installation）のテスト群。
// 作業ディレクトリが「Workspace のマウントルート配下に実在する普通のディレクトリで、binding の名前と正確に一致する」
// ときだけ登録を受け付け、そうでなければ UNAVAILABLE（409）で拒否することを確認する。
describe('Managed context installation', () => {
  let mountRoot: string;

  beforeAll(() => {
    mountRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-managed-context-'));
    expect(FIXTURE_DIRECTORIES.size).toBeGreaterThan(1);
    for (const directory of FIXTURE_DIRECTORIES) {
      fs.mkdirSync(path.join(mountRoot, ...directory.split('/')), {
        recursive: true,
      });
    }
  });

  afterAll(() => {
    fs.rmSync(mountRoot, { recursive: true, force: true });
  });

  it.each(fixtures.installationSequences)(
    // 【補足】契約フィクスチャの要求列を順に送り、各ステップの応答を確認する（再送・衝突時の挙動の契約）。
    'replays the $id installation sequence over HTTP',
    async (sequence) => {
      const origin = await startWorker({ ...BOOT, mountRoot });
      for (const step of sequence.steps) {
        await expectAnswer(
          await post(origin, CONTEXT, step.request),
          step.expected,
        );
      }
    },
  );

  // 【補足】存在しないディレクトリは拒否されるが、拒否は記録として残らないので、ディレクトリを作った後に
  // 同じ要求を再送すれば成功する（一時的な不整合から回復できる）。
  it('refuses a directory that does not exist, and the same request succeeds after a repair', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    const request = installation('session-1', 'services/missing');

    const refused = await post(origin, CONTEXT, request);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toStrictEqual(UNAVAILABLE);

    fs.mkdirSync(path.join(root, 'services', 'missing'));
    const installed = await post(origin, CONTEXT, request);
    expect(installed.status).toBe(200);
    expect(await installed.json()).toMatchObject({
      operationId: request.operationId,
      sessionId: 'session-1',
      contextDigest: request.contextDigest,
    });
  });

  it.each([
    [
      // 【補足】作業ディレクトリとして不適格なもの: 普通のファイル（実行権限付きでも）、Workspace 内のディレクトリへの
      // リンク、Workspace 外へのリンク。リンクはたとえ内側を指していても拒否し、リンクを経由した下位パス（file/api）も拒否する。
      'a file, even an executable one',
      (root: string) =>
        fs.writeFileSync(path.join(root, 'file'), '', { mode: 0o755 }),
    ],
    [
      'a link to a directory inside the Workspace',
      (root: string) =>
        symlinkDirectory(path.join(root, 'services'), path.join(root, 'file')),
    ],
    [
      'a link that leaves the Workspace',
      (root: string) =>
        symlinkDirectory(workspace(['api']), path.join(root, 'file')),
    ],
  ])('refuses %s', async (_label, create) => {
    const root = workspace();
    create(root);
    const origin = await startWorker({ ...BOOT, mountRoot: root });

    expect(await refusals(origin, ['file', 'file/api'])).toStrictEqual([
      UNAVAILABLE,
      UNAVAILABLE,
    ]);
  });

  // 【補足】大文字小文字の扱い: 'Services/Api' という実ディレクトリに対し 'services/api' で登録しようとした場合。
  // ファイルシステムが大文字小文字を区別するか・実パスが何と報告されるかで期待結果を切り替えている。
  it('refuses a directory whose name differs from the binding', async () => {
    const root = workspace(['Services/Api']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    const exact = await post(
      origin,
      CONTEXT,
      installation('session-1', 'Services/Api'),
    );
    const other = await post(
      origin,
      CONTEXT,
      installation('session-2', 'services/api'),
    );

    // A case-sensitive file system has no services/api. On macOS and Windows
    // the real path reports Services/Api, which differs from the binding.
    // A case-folding volume on Linux echoes the name it is given; there
    // services/api is the same directory, and the worker accepts it.
    //
    // 日本語
    // 大文字小文字を区別するファイルシステムには services/api が存在しない。macOS と Windows では
    // 実パスが Services/Api と報告され、binding と食い違う。Linux 上の大文字小文字を区別しない
    // ボリュームは渡された名前をそのまま返すので、そこでは services/api は同じディレクトリであり、
    // ワーカーはそれを受け入れる。
    let reported: string | undefined;
    try {
      reported = fs.realpathSync.native(path.join(root, 'services', 'api'));
    } catch {
      reported = undefined;
    }
    const echoed = reported === realDirectory(root, 'services/api');

    expect(exact.status).toBe(200);
    expect(other.status).toBe(echoed ? 200 : 409);
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】POSIX 環境で Windows 形式のマウントルート 'C:\\ws' を渡すと、解決（realpath）すら試みずに拒否する。
    "refuses a mount root in the other platform's form without resolving it",
    async () => {
      // As a relative path, the root would resolve against the working
      // directory.
      // （訳）相対パスとして扱うと、ルートがプロセスの作業ディレクトリ基準で解決されてしまう。
      const realpath = vi.spyOn(fs.promises, 'realpath');
      onTestFinished(() => realpath.mockRestore());
      const origin = await startWorker({ ...BOOT, mountRoot: 'C:\\ws' });

      expect(await refusals(origin, ['services/api'])).toStrictEqual([
        UNAVAILABLE,
      ]);
      expect(realpath).not.toHaveBeenCalled();
    },
  );

  // 【補足】マウントルート自体がリンクである場合は、それをたどって実体のディレクトリを使う（ルート配下のリンクとは扱いが違う）。
  // シェルで作ったファイルがリンク先の実ディレクトリに作られることを確認する。
  it('follows a link at the mount root itself', async () => {
    const target = workspace();
    const link = path.join(workspace([]), 'mount');
    symlinkDirectory(target, link);
    const origin = await startWorker({ ...BOOT, mountRoot: link });

    const response = await post(
      origin,
      CONTEXT,
      installation('session-1', 'services/api'),
    );
    expect(response.status).toBe(200);
    const executed = await post(
      origin,
      EXECUTE,
      shell('session-1', 'call-1', 'echo probe > probe.txt'),
    );
    expect(executed.status).toBe(200);
    expect(
      fs.existsSync(
        path.join(realDirectory(target, 'services/api'), 'probe.txt'),
      ),
    ).toBe(true);
  });

  // 【補足】マウントルートが存在しない／ファイルである場合、ルート自身（'.'）もその配下も登録できない。
  it.each([
    ['missing', (root: string) => path.join(root, 'missing')],
    [
      'a file',
      (root: string) => {
        fs.writeFileSync(path.join(root, 'file'), '');
        return path.join(root, 'file');
      },
    ],
  ])('refuses a mount root that is %s', async (_label, mount) => {
    const origin = await startWorker({
      ...BOOT,
      mountRoot: mount(workspace()),
    });

    expect(await refusals(origin, ['.', 'services/api'])).toStrictEqual([
      UNAVAILABLE,
      UNAVAILABLE,
    ]);
  });

  // 【補足】マウントルートは最初の検証時の実体に固定（pin）される。後からルートを別名へ移動し、同じパスに
  // 新しいディレクトリを作っても、新規登録もツール実行も UNAVAILABLE で拒否され、偽のルートにファイルは作られない。
  // パスのすり替えで別のディスク/ディレクトリに書かせる攻撃を防ぐ。
  it('pins the mount root at its first verification', async () => {
    const parent = workspace([]);
    const root = path.join(parent, 'mount');
    fs.mkdirSync(path.join(root, 'services', 'api'), { recursive: true });
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    expect(
      (await post(origin, CONTEXT, installation('session-1', 'services/api')))
        .status,
    ).toBe(200);

    fs.renameSync(root, path.join(parent, 'previous'));
    fs.mkdirSync(path.join(root, 'services', 'api'), { recursive: true });
    const replaced = await post(
      origin,
      CONTEXT,
      installation('session-2', 'services/api'),
    );
    const tool = await post(
      origin,
      EXECUTE,
      shell('session-1', 'call-1', 'echo probe > probe.txt'),
    );

    expect(replaced.status).toBe(409);
    expect(await replaced.json()).toStrictEqual(UNAVAILABLE);
    expect(tool.status).toBe(409);
    expect(await tool.json()).toStrictEqual(UNAVAILABLE);
    expect(fs.existsSync(path.join(root, 'services', 'api', 'probe.txt'))).toBe(
      false,
    );
  });

  // 【補足】拒否された登録は operationId もセッションも記録しない。記録されていれば、同じ operationId/セッションで
  // 別ディレクトリを登録しようとしたときに衝突になるはずなので、それが成功（200）することで確認している。
  it('records neither the operation nor the Session of a refused installation', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });

    const refused = await post(
      origin,
      CONTEXT,
      installation('session-1', 'services/missing', 'op-1'),
    );
    // Had either been recorded, another context under the same operation and
    // Session would conflict.
    // （訳）どちらかが記録されていれば、同じ operation・同じ Session での別の context 登録は衝突するはずだ。
    const other = await post(
      origin,
      CONTEXT,
      installation('session-1', 'services/api', 'op-1'),
    );

    expect(await refused.json()).toStrictEqual(UNAVAILABLE);
    expect(other.status).toBe(200);
  });

  // 【補足】fs.promises.access（読み取り + 実行＝ディレクトリに入れるか）の確認が EACCES で 1 回だけ失敗するようモックする。
  // 1 回目は拒否、2 回目（権限が直った想定）は成功。access が実パスと R_OK | X_OK で呼ばれていることも確認する。
  it('refuses a directory whose access check fails', async () => {
    const root = workspace();
    const access = vi
      .spyOn(fs.promises, 'access')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
    onTestFinished(() => access.mockRestore());
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    const request = installation('session-1', 'services/api');

    const refused = await post(origin, CONTEXT, request);
    const repaired = await post(origin, CONTEXT, request);

    expect(access).toHaveBeenCalledWith(
      realDirectory(root, 'services/api'),
      fs.constants.R_OK | fs.constants.X_OK,
    );
    expect(await refused.json()).toStrictEqual(UNAVAILABLE);
    expect(repaired.status).toBe(200);
  });

  it.skipIf(!arePermissionBitsEnforced())(
    // 【補足】実際にパーミッションを 0o300（読み取り不可）にした場合。root 実行など権限ビットが効かない環境ではスキップする。
    'refuses a directory the worker cannot read',
    async () => {
      const root = workspace();
      const directory = path.join(root, 'services', 'api');
      fs.chmodSync(directory, 0o300);
      onTestFinished(() => fs.chmodSync(directory, 0o700));
      const origin = await startWorker({ ...BOOT, mountRoot: root });

      const response = await post(
        origin,
        CONTEXT,
        installation('session-1', 'services/api'),
      );
      expect(response.status).toBe(409);
    },
  );
});

// 【補足】ツール実行ゲート（execute ルートで、そのセッションに登録済みの作業ディレクトリ内でのみ
// ツールを動かす仕組み）のテスト群。このファイルで最も大きなブロックで、read_file / write_file / edit /
// glob / シェルが、シンボリックリンク・絶対パス・他セッションのディレクトリ（estate＝そのセッションの持ち分）を
// 経由して境界の外に出られないことを多数のケースで確認する。
describe('Managed context tool gate', () => {
  // 【補足】context 未登録のセッションのツール呼び出しは UNAVAILABLE（409）で拒否され、
  // 状態問い合わせ（status）でも 'unknown'（記録されていない）となり、ファイルも作られない。
  it('refuses a tool call for a Session without a context', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    const call = shell('session-1', 'call-1', 'echo probe > probe.txt');

    const refused = await post(origin, EXECUTE, call);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toStrictEqual(UNAVAILABLE);
    const status = await post(origin, STATUS, {
      protocolVersion: 2,
      reference: call.reference,
    });
    expect(await status.json()).toStrictEqual({
      protocolVersion: 2,
      state: 'unknown',
    });
    expect(fs.readdirSync(root)).toEqual(['services']);
  });

  // 【補足】3 つのセッション（api / web / Workspace ルート '.'）をそれぞれ登録し、シェルで probe.txt を書かせると、
  // 各セッションの作業ディレクトリに、そのセッション名が書かれたファイルができる（実行ディレクトリが混ざらない）。
  it("runs each Session's tools in its own effective directory", async () => {
    const root = workspace(['services/api', 'services/web']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    for (const [sessionId, cwdRelative] of [
      ['session-api', 'services/api'],
      ['session-web', 'services/web'],
      ['session-root', '.'],
    ]) {
      expect(
        (await post(origin, CONTEXT, installation(sessionId, cwdRelative)))
          .status,
      ).toBe(200);
    }

    for (const sessionId of ['session-api', 'session-web', 'session-root']) {
      const response = await post(
        origin,
        EXECUTE,
        shell(sessionId, `call-${sessionId}`, `echo ${sessionId} > probe.txt`),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: { executionStatus: 'success' },
      });
    }
    for (const [sessionId, cwdRelative] of [
      ['session-api', 'services/api'],
      ['session-web', 'services/web'],
      ['session-root', '.'],
    ]) {
      expect(
        fs
          .readFileSync(
            path.join(realDirectory(root, cwdRelative), 'probe.txt'),
            'utf8',
          )
          .trim(),
      ).toBe(sessionId);
    }
  });

  // 【補足】シェルから見える環境変数 QWEN_CODE_SESSION_ID / QWEN_CODE_PROJECT_DIR がセッションごとに正しいこと。
  // 'tenant/../session-web' のようにパス風の文字を含むセッション ID でも、ハッシュ化した sessionKey になるので
  // ディレクトリ操作に悪用されない。api → web → api と交互に呼んでも前回の値が残らないことも確認する。
  it("gives each Session's shells its own session and project directory", async () => {
    const root = workspace(['services/api', 'services/web']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    const sessions = [
      ['session-api', 'services/api'],
      ['tenant/../session-web', 'services/web'],
    ] as const;
    for (const [index, [sessionId, cwdRelative]] of sessions.entries()) {
      await post(
        origin,
        CONTEXT,
        installation(sessionId, cwdRelative, `op-${index}`),
      );
    }
    const environment = async (index: number, callId: string) => {
      const [sessionId, cwdRelative] = sessions[index]!;
      await post(
        origin,
        EXECUTE,
        shell(sessionId, callId, writeShellEnvironment('env.txt')),
      );
      const directory = realDirectory(root, cwdRelative);
      const [session, projectDirectory] = fs
        .readFileSync(path.join(directory, 'env.txt'), 'utf8')
        .split('|');
      expect(projectDirectory).toBe(new Storage(directory).getProjectDir());
      return session;
    };

    const api = await environment(0, 'call-1');
    const web = await environment(1, 'call-2');
    const apiAgain = await environment(0, 'call-3');

    expect([api, web, apiAgain]).toEqual([
      sessionKey('session-api'),
      sessionKey('tenant/../session-web'),
      sessionKey('session-api'),
    ]);
  });

  // 【補足】非 ASCII のセッション ID（フランス語・ロシア語・中国語）で 6 つの呼び出しを Promise.all で同時実行しても、
  // 各シェルの環境変数が他のセッションの値と混ざらないこと（並行実行時の環境の取り違え防止）。
  it("keeps each Session's shell environment under concurrent calls", async () => {
    const directories = ['services/a', 'services/b', 'services/c'];
    const sessions = ['séance', 'сессия', '会话'];
    const root = workspace(directories);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    for (const [index, cwdRelative] of directories.entries()) {
      await post(
        origin,
        CONTEXT,
        installation(sessions[index]!, cwdRelative, `op-${index}`),
      );
    }
    const calls = [0, 1, 2, 0, 1, 2].map((index, call) => ({ index, call }));

    await Promise.all(
      calls.map(({ index, call }) =>
        post(
          origin,
          EXECUTE,
          shell(
            sessions[index]!,
            `call-${call}`,
            writeShellEnvironment(`env-${call}.txt`),
          ),
        ),
      ),
    );

    for (const { index, call } of calls) {
      const directory = realDirectory(root, directories[index]!);
      expect(
        fs.readFileSync(path.join(directory, `env-${call}.txt`), 'utf8'),
      ).toBe(
        `${sessionKey(sessions[index]!)}|${new Storage(directory).getProjectDir()}`,
      );
    }
  });

  // 【補足】正常系: 同じセッションで write_file → edit → read_file を順に実行し、すべて成功して内容が反映されること。
  it('writes, edits and reads a file in the Session directory', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    const file = path.join(realDirectory(root, 'services/api'), 'notes.txt');
    const results = [];
    for (const [callId, toolName, input] of [
      ['call-1', 'write_file', { file_path: file, content: 'first draft' }],
      [
        'call-2',
        'edit',
        { file_path: file, old_string: 'first', new_string: 'final' },
      ],
      ['call-3', 'read_file', { file_path: file }],
    ] as const) {
      const response = await post(origin, EXECUTE, {
        ...shell('session-1', callId, ''),
        toolName,
        input,
      });
      results.push(await response.json());
    }

    expect(results).toMatchObject([
      { state: 'settled', result: { executionStatus: 'success' } },
      { state: 'settled', result: { executionStatus: 'success' } },
      { state: 'settled', result: { executionStatus: 'success' } },
    ]);
    expect(JSON.stringify(results[2])).toContain('final draft');
    expect(fs.readFileSync(file, 'utf8')).toBe('final draft');
  });

  // 【補足】glob ツールの境界テスト:
  //   - '**/*' はセッションのディレクトリ内だけを検索し、兄弟セッション（services/web）の secret.txt は出ない。
  //     結果には絶対パスを含めない。
  //   - path: 'src' のようなサブディレクトリ指定は使える。path: '..' でセッション外を検索しようとするとエラー。
  //   - glob には存在しない file_path 引数が紛れ込んでいても、脱出の試みとはみなさず無視して検索する。
  it('globs inside the Session directory and answers Workspace-relative paths', async () => {
    const root = workspace(['services/api/src', 'services/web']);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), '');
    fs.writeFileSync(path.join(root, 'services/api/package.json'), '{}');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
    // Boot with the workspace capability so includeDirectories spans the
    // whole mount: the executor's Session pinning is load-bearing in this
    // configuration (legacy boots root the tool set at the Session itself,
    // 日本語
    // Workspace ケイパビリティで起動し、includeDirectories（ツールが触れてよいディレクトリ一覧）をマウント全体に
    // 広げる。この構成ではツール実行器による「セッションへの固定（pinning）」が実際に効いていなければならない
    // （従来の boot ではツールセット自体のルートがセッションのディレクトリなので、兄弟の隔離を確かめる
    // アサーションが失敗しようがない）。
    // where the sibling-isolation assertions cannot fail).
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install1 = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install1);
    await post(origin, ACTIVATION, workspaceActivation(install1));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );
    const glob = (callId: string, input: Record<string, unknown>) => ({
      ...shell('session-1', callId, ''),
      toolName: 'glob',
      input,
    });

    const all = await (
      await post(origin, EXECUTE, glob('call-1', { pattern: '**/*' }))
    ).json();
    const sub = await (
      await post(
        origin,
        EXECUTE,
        glob('call-2', { pattern: '*.ts', path: 'src' }),
      )
    ).json();
    const outside = await (
      await post(
        origin,
        EXECUTE,
        glob('call-3', { pattern: '**/*', path: '..' }),
      )
    ).json();
    // Glob declares no `file_path`, so a stray one — ordinary schema confusion
    // with the file tools that share the turn — must not be read as a
    // traversal attempt that refuses the whole search.
    // （訳）glob は `file_path` 引数を宣言していないので、紛れ込んだ file_path（同じターンのファイル系ツールとの
    // ありがちなスキーマの取り違え）を、検索全体を拒否すべきディレクトリ脱出の試みと解釈してはならない。
    const strayFilePath = await (
      await post(
        origin,
        EXECUTE,
        glob('call-4', {
          pattern: '**/*.ts',
          file_path: '../web/secret.txt',
        }),
      )
    ).json();

    expect(all.result.executionStatus).toBe('success');
    const text = JSON.stringify(all);
    expect(text).toContain('src/index.ts');
    expect(text).not.toContain('secret.txt');
    expect(text).not.toContain(realDirectory(root, 'services/api'));
    expect(sub.result.executionStatus).toBe('success');
    expect(JSON.stringify(sub)).toContain('index.ts');
    expect(outside.result.executionStatus).toBe('error');
    expect(JSON.stringify(outside)).toContain(
      'not within the Session working directory',
    );
    expect(strayFilePath.result.executionStatus).toBe('success');
    expect(JSON.stringify(strayFilePath)).toContain('index.ts');
    expect(JSON.stringify(strayFilePath)).not.toContain('secret.txt');
  });

  // 【補足】セッションのディレクトリ内に、マウント外のファイルを指すシンボリックリンク（AGENTS.md）を仕込んでも
  // read_file はリンクをたどらずエラーにし、外部の秘密は漏れない。対照として普通のファイルなら読めることも確認する。
  // AGENTS.md はエージェントが自動で読みにいく指示ファイル名なので、ここを狙った攻撃を想定している【推測】。
  it('refuses a read whose file is a symlink escaping the Workspace', async () => {
    const root = workspace(['services/api']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    const read = (callId: string, filePath: string) => ({
      ...shell('session-1', callId, ''),
      toolName: 'read_file',
      input: { file_path: filePath },
    });

    // A planted symlink targeting a file outside the mount must not be
    // followed.
    // （訳）マウント外のファイルを指すよう仕込まれたシンボリックリンクはたどってはならない。
    const outside = workspace(['staged']);
    fs.writeFileSync(
      path.join(outside, 'staged/host-secret.txt'),
      'host-secret',
    );
    fs.symlinkSync(
      path.join(outside, 'staged/host-secret.txt'),
      path.join(root, 'services/api/AGENTS.md'),
    );
    const escaped = await (
      await post(origin, EXECUTE, read('call-1', 'AGENTS.md'))
    ).json();
    expect(escaped.result.executionStatus).toBe('error');
    expect(JSON.stringify(escaped)).not.toContain('host-secret');

    // Positive control: a regular file inside the Session still reads.
    // （訳）陽性対照: セッション内の普通のファイルなら引き続き読める。
    fs.rmSync(path.join(root, 'services/api/AGENTS.md'));
    fs.writeFileSync(
      path.join(root, 'services/api/AGENTS.md'),
      'in-bounds-rules',
    );
    const plain = await (
      await post(origin, EXECUTE, read('call-2', 'AGENTS.md'))
    ).json();
    expect(plain.result.executionStatus).toBe('success');
    expect(JSON.stringify(plain)).toContain('in-bounds-rules');
  });
  it('allows a pattern segment that merely starts with `..`', async () => {
    // The containment guard matches `..` by segment equality, so `a/..b/*.ts`
    // is legitimate; nothing else pinned that before a hardening edit could
    // broaden the check to a substring match and silently refuse it.
    // （訳）封じ込めガードは `..` をパス区切りごとの完全一致で判定するので、`a/..b/*.ts` は正当なパターンである。
    // これを固定するテストが他に無く、強化のつもりの修正で部分文字列一致に広げられると、黙って拒否されるようになってしまう。
    const root = workspace(['services/api/src']);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), '');
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));

    const allowed = await (
      await post(origin, EXECUTE, {
        ...shell('session-1', 'call-allow', ''),
        toolName: 'glob',
        input: { pattern: 'a/..b/*.ts' },
      })
    ).json();

    expect(JSON.stringify(allowed)).not.toContain(
      'must stay within the Session working directory',
    );
    expect(allowed.result.executionStatus).not.toBe('error');
  });

  // 【補足】glob で境界の外を検索・報告しようとする各種パターン（.. を含むパターン、絶対パス、兄弟へのリンク 'peek' 経由など）を
  // すべて拒否し、兄弟セッションの secret.txt の名前すら結果に出さないことを確認する。
  it('refuses a glob that would search or report outside the Session directory', async () => {
    const root = workspace(['services/api/src', 'services/web']);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), '');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
    fs.symlinkSync(
      path.join('..', 'web'),
      path.join(root, 'services/api/peek'),
    );
    // Same workspace-capability boot as the sibling test: the refusal cases
    // must hold when the registered directories span the whole mount.
    // （訳）兄弟隔離のテストと同じく Workspace ケイパビリティで起動する。登録ディレクトリがマウント全体に及ぶ場合でも
    // 拒否が成り立たなければならない。
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install1 = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install1);
    await post(origin, ACTIVATION, workspaceActivation(install1));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );
    const glob = async (callId: string, input: Record<string, unknown>) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-1', callId, ''),
          toolName: 'glob',
          input,
        })
      ).json();

    // `pattern` is a search root of its own: glob resolves `..` against the
    // filesystem and treats an absolute pattern as absolute.
    // （訳）`pattern` はそれ自体が検索の起点になる: glob は `..` をファイルシステム上で解決し、
    // 絶対パスのパターンは絶対パスとして扱う。
    const dotdot = await glob('call-1', { pattern: '../**/*' });
    const absolute = await glob('call-2', { pattern: '/etc/host*' });
    // A failed search still reaches the model and the durable record.
    // （訳）失敗した検索も、モデルと永続記録には届く（エラー結果として返る）。
    const missing = await glob('call-3', { pattern: '**/*', path: 'nope' });
    // A link inside the Session context that points at a sibling Session.
    // （訳）セッション内にある、兄弟セッションを指すリンク。
    const linked = await glob('call-4', { pattern: '*', path: 'peek' });
    // The `..` alternative of a brace pair is refused at the input gate.
    // （訳）波括弧展開 {a,b} の選択肢に `..` があれば、入力ゲートで拒否される。
    const braced = await glob('call-5', { pattern: '{.,..}/**/*' });
    // A symlink named as a literal pattern segment is resolved by the
    // filesystem (`follow: false` governs links met during a globstar walk,
    // not this one), so the walk prunes it: nothing beyond it is searched.
    // （訳）パターン中にリテラルの区切りとして書かれたシンボリックリンクはファイルシステムが解決する
    // （`follow: false` が制御するのは ** の走査中に出会うリンクで、これは対象外）。そのため走査はそこで
    // 刈り込まれ、その先は一切検索されない。
    const literalLink = await glob('call-6', { pattern: 'peek/**/*' });
    // An outward link is reported under its own in-Session name, disclosing
    // nothing: merely listing it must not fail the whole glob.
    // （訳）外を指すリンクは、セッション内での自分の名前で報告されるだけで何も漏らさない。
    // 一覧に現れただけで glob 全体を失敗させてはならない。
    const listed = await glob('call-7', { pattern: '**/*' });
    // A brace pair composes an absolute search root the literal segment
    // check cannot see: it must be refused at the input gate (the pattern
    // message), never reach the search, and never become a host-filesystem
    // existence oracle through the output guard.
    // （訳）波括弧展開で、リテラル区切りの検査からは見えない絶対パスの検索起点が作れてしまう。これは入力ゲートで
    // （パターンのエラーメッセージとして）拒否し、検索まで届かせず、出力側のガードを通じて
    // ホストのファイルが存在するかを判定できる手段（存在オラクル）にもさせてはならない。
    const bracedAbsolute = await glob('call-8', {
      pattern: '{/etc,/zz-nonexistent}/host*',
    });
    // Character-class spellings of `..` pass the segment gate;
    // the contained walk answers an existing and a missing outside file
    // identically, so neither is an existence oracle.
    // （訳）`..` を文字クラスで綴ったもの（[.][.]）は区切りのゲートを通過する。だが封じ込められた走査は
    // 外部の存在するファイルにも存在しないファイルにも同じ応答を返すので、どちらも存在オラクルにならない。
    const classExisting = await glob('call-9', {
      pattern: '[.][.]/web/secret.txt',
    });
    const classMissing = await glob('call-10', {
      pattern: '[.][.]/web/nope.txt',
    });
    const escapedWalk = await glob('call-11', {
      pattern: '\\.\\./web/secret.txt',
    });
    const escapedMissing = await glob('call-13', {
      pattern: '\\.\\./web/nope.txt',
    });
    // Range expansion is bounded before anything searches it.
    // （訳）範囲展開（{1..100000}）は、検索が始まる前に上限で打ち切られる（64 個までの選択肢）。
    const rangeBomb = await glob('call-12', { pattern: '{1..100000}/passwd' });

    expect(dotdot.result.executionStatus).toBe('error');
    expect(absolute.result.executionStatus).toBe('error');
    expect(missing.result.executionStatus).toBe('error');
    expect(linked.result.executionStatus).toBe('error');
    expect(braced.result.executionStatus).toBe('error');
    expect(literalLink.result.executionStatus).toBe('success');
    expect(JSON.stringify(literalLink)).toContain('No files found');
    // The two answers differ only by the pattern each one echoes back.
    // （訳）2 つの応答の違いは、それぞれが復唱するパターン文字列だけである。
    expect(classExisting.result.executionStatus).toBe('success');
    expect(JSON.stringify(classExisting)).toContain('No files found');
    expect(
      JSON.stringify(classExisting.result).replaceAll('secret.txt', 'nope.txt'),
    ).toBe(JSON.stringify(classMissing.result));
    for (const response of [escapedWalk, escapedMissing]) {
      expect(response.result.executionStatus).toBe('error');
      expect(JSON.stringify(response)).toContain(
        'Glob pattern must stay within the Session working directory.',
      );
    }
    expect(rangeBomb.result.executionStatus).toBe('error');
    expect(JSON.stringify(rangeBomb)).toContain('64 brace alternatives');
    // 【補足】どの応答にも、兄弟セッションのファイル名・セッションの実パス・/etc/ が含まれないこと（情報漏えいなし）。
    for (const response of [
      dotdot,
      absolute,
      missing,
      linked,
      braced,
      literalLink,
      classMissing,
      escapedWalk,
      escapedMissing,
      rangeBomb,
    ]) {
      const text = JSON.stringify(response);
      expect(text).not.toContain('secret.txt');
      expect(text).not.toContain(realDirectory(root, 'services/api'));
      expect(text).not.toContain('/etc/');
    }
    expect(listed.result.executionStatus).toBe('success');
    expect(JSON.stringify(listed)).toContain('src/index.ts');
    expect(bracedAbsolute.result.executionStatus).toBe('error');
    expect(JSON.stringify(bracedAbsolute)).toContain(
      'Glob pattern must stay within the Session working directory.',
    );
    expect(JSON.stringify(bracedAbsolute)).not.toContain('host');
  });

  it('never counts an outside match the display sample would not show', async () => {
    // glob judges up to 1000 collected entries but displays only the newest
    // 100; an outside match must not reach the count either.
    // （訳）glob は収集した最大 1000 件を判定するが、表示するのは新しい順に 100 件だけ。
    // 外部のマッチは（表示されなくても）件数にすら含めてはならない。
    // 【補足】兄弟の old.ts を 10 日前の日付にして表示対象の 100 件から外れるようにし、
    // それでも件数が 137（自分のファイルのみ）であることで「数として漏れていない」ことを確かめる。
    const root = workspace(['services/api/src', 'services/web']);
    for (let index = 0; index < 137; index++)
      fs.writeFileSync(path.join(root, `services/api/src/f${index}.ts`), '');
    const sibling = path.join(root, 'services/web/old.ts');
    fs.writeFileSync(sibling, 'sibling');
    const past = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(sibling, past, past);
    fs.symlinkSync(
      path.join('..', 'web'),
      path.join(root, 'services/api/peek'),
    );
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    await post(origin, CONTEXT, installation('session-2', 'services/web'));

    const response = await (
      await post(origin, EXECUTE, {
        ...shell('session-1', 'call-1', ''),
        toolName: 'glob',
        input: { pattern: '{**/*.ts,peek/**/*}' },
      })
    ).json();

    expect(response.result.executionStatus).toBe('success');
    const text = JSON.stringify(response);
    expect(text).toContain('Found 137 file(s)');
    expect(text).not.toContain('old.ts');
  });

  it.each([
    ['read_file', {}],
    ['write_file', { content: 'x' }],
    ['edit', { old_string: 'x', new_string: 'y' }],
  ] as const)(
    // 【補足】ファイルをディレクトリとして扱う不正パス（package.json/main → ENOTDIR）のエラーメッセージに、
    // ワーカー側の実パス（Runtime のディレクトリ構成）が含まれないこと。
    'does not expose Runtime paths in %s resolution errors',
    async (toolName, args) => {
      const root = workspace();
      fs.writeFileSync(path.join(root, 'services/api/package.json'), '{}');
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      const answer = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-1', ''),
          toolName,
          input: { file_path: 'package.json/main', ...args },
        })
      ).json();
      expect(answer.result.executionStatus).toBe('error');
      expect(answer.result.error.message).toContain('ENOTDIR');
      expect(JSON.stringify(answer)).not.toContain(realDirectory(root, '.'));
    },
  );

  it('refuses read_file through a link to another Session installed in the same worker', async () => {
    // The glob admission makes the link enumerable; reading through it must
    // not hand a sibling Session's content to a files-only Session.
    // （訳）glob の許可によってリンクは列挙できてしまう。だがそれを経由して読むことで、
    // ファイル専用のセッションに兄弟セッションの内容を渡してはならない。
    const root = workspace(['services/api/src', 'services/web']);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), 'mine');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
    fs.symlinkSync(
      path.join('..', 'web'),
      path.join(root, 'services/api/peek'),
    );
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install1 = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install1);
    await post(origin, ACTIVATION, workspaceActivation(install1));
    // The sibling directory is protected because it is another installed
    // Session's directory in this worker, not merely part of the mount.
    // （訳）兄弟のディレクトリが保護されるのは、それがこのワーカーに登録された別セッションのディレクトリだからであり、
    // 単にマウントの一部だからではない。
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );
    const read = async (callId: string, filePath: string) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-1', callId, ''),
          toolName: 'read_file',
          input: { file_path: filePath },
        })
      ).json();

    const through = await read('call-1', 'peek/secret.txt');
    expect(through.result.executionStatus).toBe('error');
    expect(JSON.stringify(through)).not.toContain('sibling');
    expect(JSON.stringify(through)).not.toContain(
      realDirectory(root, 'services/api'),
    );
    expect(JSON.stringify(through)).toContain(
      "Path 'peek/secret.txt' is not within the Session working directory.",
    );
    // A nonexistent path keeps the tool's own not-found answer, not a
    // traversal accusation (realpathIfPresent's ENOENT fallback).
    // （訳）存在しないパスにはツール本来の「見つからない」応答を返し、脱出の試みとは扱わない
    // （realpathIfPresent の ENOENT 時のフォールバック）。
    const missing = await read('call-2', 'src/nope.txt');
    expect(JSON.stringify(missing)).not.toContain(
      'not within the Session working directory',
    );
    // Control: an ordinary in-Session read still works.
    // （訳）対照: セッション内の普通の読み取りは引き続き動く。
    const own = await read('call-3', 'src/index.ts');
    expect(own.result.executionStatus).toBe('success');
    expect(JSON.stringify(own)).toContain('mine');
  });

  it('refuses write_file through a link to another Session installed in the same worker', async () => {
    // A create's leaf does not exist yet, so containment must resolve the
    // deepest existing ancestor: `peek/pwned.txt` is lexically inside the
    // Session but lands in the sibling through the link.
    // （訳）新規作成ではファイル自体がまだ存在しないので、封じ込め判定は「存在する最も深い祖先」を解決して
    // 行う必要がある。`peek/pwned.txt` は文字列上はセッション内だが、リンクを通じて兄弟に着地する。
    const root = workspace(['services/api/src', 'services/web']);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), 'mine');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
    fs.symlinkSync(
      path.join('..', 'web'),
      path.join(root, 'services/api/peek'),
    );
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install1 = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install1);
    await post(origin, ACTIVATION, workspaceActivation(install1));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );

    const created = await (
      await post(origin, EXECUTE, {
        ...shell('session-1', 'call-1', ''),
        toolName: 'write_file',
        input: {
          file_path: 'peek/pwned.txt',
          content: 'written by session-1',
        },
      })
    ).json();
    expect(created.result.executionStatus).toBe('error');
    expect(JSON.stringify(created)).toContain(
      "Path 'peek/pwned.txt' is not within the Session working directory.",
    );
    expect(fs.existsSync(path.join(root, 'services/web/pwned.txt'))).toBe(
      false,
    );

    // Control: an ordinary in-Session create still works.
    // （訳）対照: セッション内での普通の新規作成は引き続き動く。
    const own = await (
      await post(origin, EXECUTE, {
        ...shell('session-1', 'call-2', ''),
        toolName: 'write_file',
        input: { file_path: 'src/new.txt', content: 'mine too' },
      })
    ).json();
    expect(own.result.executionStatus).toBe('success');
    expect(
      fs.readFileSync(path.join(root, 'services/api/src/new.txt'), 'utf8'),
    ).toBe('mine too');
  });

  it.skipIf(process.platform === 'win32').each([
    ['read_file', {}],
    ['write_file', { content: 'new fixture' }],
    ['edit', { old_string: 'original fixture', new_string: 'updated fixture' }],
  ] as const)(
    // 【補足】`shared\ notes`（バックスラッシュで空白をエスケープした形）のように、正規化すると兄弟セッションへの
    // リンクを指すパスでも、read/write/edit のいずれも拒否し、兄弟のファイルを読んだり変更・作成したりしないこと。
    // String.raw はバックスラッシュをエスケープとして解釈しない生の文字列リテラル。
    'refuses %s when the normalized path belongs to another Session',
    async (toolName, args) => {
      const root = workspace(['services/api', 'services/web']);
      const original = path.join(root, 'services/web/note.txt');
      const created = path.join(root, 'services/web/new.txt');
      fs.writeFileSync(original, 'original fixture');
      fs.symlinkSync('../web', path.join(root, 'services/api/shared notes'));
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      await post(
        origin,
        CONTEXT,
        workspaceInstallation('session-2', 'services/web'),
      );
      const filePath = String.raw`shared\ notes/${toolName === 'write_file' ? 'new' : 'note'}.txt`;
      const answer = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-1', ''),
          toolName,
          input: { file_path: filePath, ...args },
        })
      ).json();

      expect(answer.result.executionStatus).toBe('error');
      expect(answer.result.error.message).toBe(
        `Path '${filePath}' is not within the Session working directory.`,
      );
      expect(JSON.stringify(answer)).not.toContain('original fixture');
      expect(fs.readFileSync(original, 'utf8')).toBe('original fixture');
      expect(fs.existsSync(created)).toBe(false);
    },
  );

  // 【補足】絶対パスで兄弟セッションのファイルやマウント外のファイルを指定しても、相対パスと同じく拒否されること。
  // 一方、マウント内の共有ディレクトリ（packages/ui、どのセッションのものでもない）は絶対パスでも読める。
  it('refuses an absolute file_path the same way it refuses a relative one', async () => {
    // The containment is a security decision, so it judges every spelling a
    // producer can send. The shipped Harness normalizes to relative paths,
    // but the worker contract does not require it: the Java IT drives the
    // Broker's provider API with an absolute `file_path`.
    // （訳）封じ込めはセキュリティ上の判断なので、送り手が送りうるあらゆる表記を判定する。出荷版の Harness は
    // 相対パスに正規化して送るが、ワーカーの契約はそれを要求していない。Java の統合テスト（IT）は
    // Broker の provider API を絶対パスの `file_path` で呼び出している。
    const root = workspace(['services/api', 'services/web']);
    const outside = workspace(['host']);
    fs.writeFileSync(path.join(root, 'services/web/note.txt'), 'sibling text');
    fs.writeFileSync(path.join(outside, 'host/secret.txt'), 'host text');
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install);
    await post(origin, ACTIVATION, workspaceActivation(install));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );
    const execute = async (
      callId: string,
      toolName: string,
      input: Record<string, unknown>,
    ) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-1', callId, ''),
          toolName,
          input,
        })
      ).json();

    const sibling = await execute('call-1', 'read_file', {
      file_path: realDirectory(root, 'services/web/note.txt'),
    });
    expect(sibling.result.executionStatus).toBe('error');
    expect(sibling.result.error.message).toBe(
      `Path '${realDirectory(root, 'services/web/note.txt')}' is not within the Session working directory.`,
    );
    expect(JSON.stringify(sibling)).not.toContain('sibling text');

    const created = path.join(root, 'services/web/pwned.txt');
    const write = await execute('call-2', 'write_file', {
      file_path: created,
      content: 'dummy',
    });
    expect(write.result.executionStatus).toBe('error');
    expect(fs.existsSync(created)).toBe(false);

    const escaped = await execute('call-3', 'read_file', {
      file_path: realDirectory(outside, 'host/secret.txt'),
    });
    expect(escaped.result.executionStatus).toBe('error');
    expect(JSON.stringify(escaped)).not.toContain('host text');

    // The in-mount escape valve survives: a linked dependency's real
    // location is still readable by absolute path.
    // （訳）マウント内の逃がし弁は残っている: リンクされた依存パッケージの実体の場所は、絶対パスでも引き続き読める。
    fs.mkdirSync(path.join(root, 'packages/ui/src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages/ui/src/index.ts'), 'ui-source');
    const shared = await execute('call-4', 'read_file', {
      file_path: realDirectory(root, 'packages/ui/src/index.ts'),
    });
    expect(shared.result.executionStatus).toBe('success');
    expect(JSON.stringify(shared)).toContain('ui-source');
  });

  // 【補足】境界外のパスには、ツール自身の診断メッセージより先に「境界外」という拒否を返すこと（判定の順序のテスト）。
  it('answers an out-of-boundary file_path with the refusal, not the tool diagnosis', async () => {
    // `write_file` rejects a directory at build time and its own message
    // quotes the resolved host path. The boundary must be decided first, or
    // the model and the durable v3 record learn the mount root and a sibling
    // Session's real directory name.
    // （訳）`write_file` はディレクトリをツール構築時に拒否し、そのメッセージには解決後のホスト上のパスが含まれる。
    // 境界の判定を先に行わないと、モデルと永続的な v3 記録に、マウントルートや兄弟セッションの実ディレクトリ名が漏れてしまう。
    const root = workspace(['services/api', 'services/web']);
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install);
    await post(origin, ACTIVATION, workspaceActivation(install));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );

    const answer = await (
      await post(origin, EXECUTE, {
        ...shell('session-1', 'call-1', ''),
        toolName: 'write_file',
        input: { file_path: '../web', content: 'pwned' },
      })
    ).json();

    expect(answer.result.executionStatus).toBe('error');
    expect(answer.result.error.message).toBe(
      "Path '../web' is not within the Session working directory.",
    );
    expect(JSON.stringify(answer)).not.toContain(realDirectory(root, '.'));
    expect(JSON.stringify(answer)).not.toContain('is a directory, not a file');
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】`shared\\ notes` を正規化すると `shared\ notes`（バックスラッシュを名前に含む実在のディレクトリ）になる場合、
    // 兄弟へのリンク `shared notes`（空白のみ）と取り違えず、自分のディレクトリ内に書き込めること。
    // 拒否側（前のテスト）と対になる「正しく区別できる」ことの確認。
    'retains a literal backslash left by file-tool path normalization',
    async () => {
      const root = workspace(['services/api', 'services/web']);
      fs.mkdirSync(path.join(root, String.raw`services/api/shared\ notes`));
      fs.symlinkSync('../web', path.join(root, 'services/api/shared notes'));
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      await post(
        origin,
        CONTEXT,
        workspaceInstallation('session-2', 'services/web'),
      );
      const answer = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-1', ''),
          toolName: 'write_file',
          input: {
            file_path: String.raw`shared\\ notes/new.txt`,
            content: 'owned fixture',
          },
        })
      ).json();

      expect(answer.result.executionStatus).toBe('success');
      expect(
        fs.readFileSync(
          path.join(root, String.raw`services/api/shared\ notes/new.txt`),
          'utf8',
        ),
      ).toBe('owned fixture');
      expect(fs.existsSync(path.join(root, 'services/web/new.txt'))).toBe(
        false,
      );
    },
  );

  it.each(['own', 'sibling'])(
    // 【補足】リンク先がまだ存在しない「宙ぶらりんのリンク（dangling symlink）」に write_file した場合、
    // リンク先を解決してから境界判定する。自分のディレクトリ内を指すなら書けるが、兄弟を指すなら拒否し作成もしない。
    'resolves a dangling leaf before writing to the %s directory',
    async (owner) => {
      const root = workspace(['services/api/src', 'services/web']);
      const target = owner === 'own' ? 'src/new.txt' : '../web/new.txt';
      fs.symlinkSync(target, path.join(root, 'services/api/dangling'));
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      await post(
        origin,
        CONTEXT,
        workspaceInstallation('session-2', 'services/web'),
      );
      const answer = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-1', ''),
          toolName: 'write_file',
          input: { file_path: 'dangling', content: 'dummy' },
        })
      ).json();
      const actual = path.resolve(root, 'services/api', target);
      if (owner === 'own') {
        expect(answer.result.executionStatus).toBe('success');
        expect(fs.readFileSync(actual, 'utf8')).toBe('dummy');
      } else {
        expect(answer.result.executionStatus).toBe('error');
        expect(JSON.stringify(answer)).toContain(
          'not within the Session working directory',
        );
        expect(fs.existsSync(actual)).toBe(false);
      }
    },
  );

  it.each(['missing', 'linked', 'dangling'])(
    // 【補足】兄弟セッションのディレクトリが後から「削除された（missing）」「別の場所へのリンクに置き換えられた（linked）」
    // 「リンク先も消えた宙ぶらりん（dangling）」状態になっても、そのセッションの持ち分として保護され続け、
    // peek 経由の読み書きは拒否されること。一方、自分のファイルや node_modules 経由の共有依存は引き続き読める。
    'contains a %s sibling without refusing shared dependencies',
    async (state) => {
      const root = workspace([
        'services/api/src',
        'services/web',
        'packages/ui/src',
      ]);
      fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), 'mine');
      fs.writeFileSync(path.join(root, 'services/web/notes.txt'), 'peer-data');
      fs.writeFileSync(
        path.join(root, 'packages/ui/src/index.ts'),
        'ui-source',
      );
      fs.symlinkSync('../web', path.join(root, 'services/api/peek'));
      fs.mkdirSync(path.join(root, 'services/api/node_modules/@acme'), {
        recursive: true,
      });
      symlinkDirectory(
        path.join(root, 'packages/ui'),
        path.join(root, 'services/api/node_modules/@acme/ui'),
      );
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      await post(
        origin,
        CONTEXT,
        workspaceInstallation('session-2', 'services/web'),
      );
      if (state === 'missing') {
        fs.rmSync(path.join(root, 'services/web'), { recursive: true });
      } else {
        fs.renameSync(
          path.join(root, 'services/web'),
          path.join(root, 'services/retired-web'),
        );
        fs.symlinkSync('retired-web', path.join(root, 'services/web'));
        if (state === 'dangling')
          fs.rmSync(path.join(root, 'services/retired-web'), {
            recursive: true,
          });
      }
      const answer = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-1', ''),
          toolName: state === 'linked' ? 'read_file' : 'write_file',
          input:
            state === 'linked'
              ? { file_path: 'peek/notes.txt' }
              : { file_path: 'peek/new.txt', content: 'dummy' },
        })
      ).json();
      expect(answer.result.executionStatus).toBe('error');
      expect(JSON.stringify(answer)).not.toContain('peer-data');
      expect(fs.existsSync(path.join(root, 'services/web/new.txt'))).toBe(
        false,
      );
      if (state === 'missing')
        expect(fs.existsSync(path.join(root, 'services/web'))).toBe(false);
      if (state === 'dangling')
        expect(fs.existsSync(path.join(root, 'services/retired-web'))).toBe(
          false,
        );
      const own = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-2', ''),
          toolName: 'read_file',
          input: { file_path: 'src/index.ts' },
        })
      ).json();
      expect(own.result.executionStatus).toBe('success');
      expect(JSON.stringify(own)).toContain('mine');
      const linkedDep = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-3', ''),
          toolName: 'read_file',
          input: { file_path: 'node_modules/@acme/ui/src/index.ts' },
        })
      ).json();
      expect(linkedDep.result.executionStatus).toBe('success');
      expect(JSON.stringify(linkedDep)).toContain('ui-source');
    },
  );

  // 【補足】どのセッションにも属さないマウント内の共有ディレクトリ（packages/ui）へのリンクは読めるが、
  // 兄弟セッションへのリンクは読めない。境界の両側を 1 つのフィクスチャで確認する。
  it('reads through a symlink to a shared directory that is no Session', async () => {
    // The Session boundary protects sibling SESSIONS. A linked dependency
    // inside the same mount (`node_modules/@acme/ui -> ../../packages/ui`)
    // is no Session: refusing it narrows every /1 workspace that reads
    // through linked dependencies — the pre-containment behavior.
    // （訳）セッション境界が守るのは兄弟の「セッション」である。同じマウント内のリンクされた依存
    // （`node_modules/@acme/ui -> ../../packages/ui`）はセッションではない。それを拒否すると、リンクされた依存を
    // 読む /1 の Workspace がすべて狭められてしまう（封じ込め導入前はそれが読めていた）。
    const root = workspace([
      'services/api/src',
      'services/web',
      'packages/ui/src',
    ]);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), 'mine');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
    fs.writeFileSync(path.join(root, 'packages/ui/src/index.ts'), 'ui-source');
    fs.symlinkSync(
      path.join('..', 'web'),
      path.join(root, 'services/api/peek'),
    );
    fs.mkdirSync(path.join(root, 'services/api/node_modules/@acme'), {
      recursive: true,
    });
    fs.symlinkSync(
      path.join('..', '..', '..', '..', 'packages', 'ui'),
      path.join(root, 'services/api/node_modules/@acme/ui'),
    );
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install1 = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install1);
    await post(origin, ACTIVATION, workspaceActivation(install1));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );
    const read = async (callId: string, filePath: string) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-1', callId, ''),
          toolName: 'read_file',
          input: { file_path: filePath },
        })
      ).json();

    // The shared dependency reads through; the sibling Session still does
    // not — both halves of the boundary in one fixture.
    // （訳）共有の依存は読め、兄弟セッションは引き続き読めない。境界の両側を 1 つのフィクスチャで確認する。
    const linkedDep = await read(
      'call-1',
      'node_modules/@acme/ui/src/index.ts',
    );
    expect(linkedDep.result.executionStatus).toBe('success');
    expect(JSON.stringify(linkedDep)).toContain('ui-source');
    const sibling = await read('call-2', 'peek/secret.txt');
    expect(sibling.result.executionStatus).toBe('error');
    expect(JSON.stringify(sibling)).not.toContain('sibling');
  });

  /**
   * The linked-dependency fixture both sibling-boundary cases below share:
   * `session-1` in `services/api`, a dependency symlinked in from
   * `packages/ui`, and `peek` pointing at the sibling `services/web`.
   *
   * 日本語
   * 以下の兄弟境界テスト 2 つが共有する「リンクされた依存」フィクスチャ:
   * `services/api` に `session-1`、`packages/ui` からシンボリックリンクで取り込んだ依存（node_modules/@acme/ui）、
   * そして兄弟 `services/web` を指す `peek`。
   */
  function linkedDependencyWorkspace(): string {
    const root = workspace([
      'services/api/src',
      'services/web',
      'packages/ui/src',
    ]);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), 'mine');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');

    fs.writeFileSync(path.join(root, 'packages/ui/src/index.ts'), 'ui-source');
    fs.symlinkSync(
      path.join('..', 'web'),
      path.join(root, 'services/api/peek'),
    );
    fs.mkdirSync(path.join(root, 'services/api/node_modules/@acme'), {
      recursive: true,
    });
    fs.symlinkSync(
      path.join('..', '..', '..', '..', 'packages', 'ui'),
      path.join(root, 'services/api/node_modules/@acme/ui'),
    );
    return root;
  }

  // 【補足】Workspace ルート（'.'）にもセッションが登録されている場合でも、session-1 は自分のリンク依存を読める
  // （ルートのセッションが全体を「所有」して拒否の根拠になったりしない）。兄弟へのリンクは引き続き拒否。
  it('reads a linked dependency while a Session is bound at the Workspace root', async () => {
    // A selection without `cwd_relative` binds at `'.'`, so the Workspace
    // root itself can be an installed Session. That Session delimits no
    // private area — every path in the mount is inside it — so it must not
    // turn into a veto over the caller's own linked dependencies.
    // （訳）`cwd_relative` を指定しない選択は `'.'` に紐づくので、Workspace ルート自体も登録済みセッションになりうる。
    // そのセッションは私的な領域を区切らない（マウント内のすべてのパスがその内側にある）ので、
    // 呼び出し元自身のリンク依存に対する拒否権になってはならない。
    const root = linkedDependencyWorkspace();
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install);
    await post(origin, ACTIVATION, workspaceActivation(install));
    await post(origin, CONTEXT, workspaceInstallation('session-root', '.'));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-2', 'services/web'),
    );
    const read = async (callId: string, filePath: string) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-1', callId, ''),
          toolName: 'read_file',
          input: { file_path: filePath },
        })
      ).json();

    const linkedDep = await read(
      'call-1',
      'node_modules/@acme/ui/src/index.ts',
    );
    expect(linkedDep.result.executionStatus).toBe('success');
    expect(JSON.stringify(linkedDep)).toContain('ui-source');
    const sibling = await read('call-2', 'peek/secret.txt');
    expect(sibling.result.executionStatus).toBe('error');
    expect(JSON.stringify(sibling)).not.toContain('sibling');
  });

  // 【補足】ルート以外の祖先（services）に登録されたセッションは、その配下すべてを所有する。そのため配下にある
  // session-1 から `../web` への読み書きは拒否される。自分のファイルは読める。
  it('keeps a non-root ancestor sibling owning its whole subtree', async () => {
    // The exemption covers only a binding AT the mount root: a Session
    // installed at `services` owns `services/**`, so a caller nested under
    // it cannot read or write outside its own directory within that tree.
    // （訳）例外扱いはマウントルート「そのもの」への紐づけだけ。`services` に登録されたセッションは `services/**` を
    // 所有するので、その下にネストした呼び出し元は、そのツリー内で自分のディレクトリの外を読み書きできない。
    const root = workspace(['services/api/src', 'services/web']);
    fs.writeFileSync(path.join(root, 'services/api/src/index.ts'), 'mine');
    fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const install = workspaceInstallation('session-1', 'services/api');
    await post(origin, CONTEXT, install);
    await post(origin, ACTIVATION, workspaceActivation(install));
    await post(origin, CONTEXT, workspaceInstallation('session-a', 'services'));
    const call = async (callId: string, toolName: string, input: unknown) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-1', callId, ''),
          toolName,
          input,
        })
      ).json();

    const read = await call('call-1', 'read_file', {
      file_path: '../web/secret.txt',
    });
    expect(read.result.executionStatus).toBe('error');
    expect(JSON.stringify(read)).toContain(
      "Path '../web/secret.txt' is not within the Session working directory.",
    );
    expect(JSON.stringify(read)).not.toContain('sibling');
    const write = await call('call-2', 'write_file', {
      file_path: '../web/pwned.txt',
      content: 'pwned',
    });
    expect(write.result.executionStatus).toBe('error');
    expect(JSON.stringify(write)).toContain(
      "Path '../web/pwned.txt' is not within the Session working directory.",
    );
    expect(fs.existsSync(path.join(root, 'services/web/pwned.txt'))).toBe(
      false,
    );
    const own = await call('call-3', 'read_file', {
      file_path: 'src/index.ts',
    });
    expect(own.result.executionStatus).toBe('success');
    expect(JSON.stringify(own)).toContain('mine');
  });

  // 【補足】逆方向: ルート（'.'）に登録したセッションから見ても、他セッション（services/api）の持ち分は
  // glob で列挙できず、読み書きも拒否される。どのセッションも登録していない services/web は共有扱いで読める。
  it('judges every target of a Workspace-root Session against sibling estates', async () => {
    // A binding at `'.'` holds no private directory: its glob must not
    // enumerate a sibling's files, and its reads, writes and edits spelled
    // inside the mount still settle as the boundary refusal. Shared
    // locations no sibling owns remain available to it.
    // （訳）`'.'` への紐づけは私的なディレクトリを持たない。その glob が兄弟のファイルを列挙してはならず、
    // マウント内の表記による読み・書き・編集も境界の拒否として決着する。どの兄弟も所有しない共有の場所は引き続き使える。
    const root = linkedDependencyWorkspace();
    fs.writeFileSync(path.join(root, 'services/api/probe.txt'), 'api-secret');
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const rootInstall = workspaceInstallation('session-root', '.');
    await post(origin, CONTEXT, rootInstall);
    await post(origin, ACTIVATION, workspaceActivation(rootInstall));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-1', 'services/api'),
    );
    const exec = async (callId: string, toolName: string, input: unknown) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-root', callId, ''),
          toolName,
          input,
        })
      ).json();

    const found = await exec('call-1', 'glob', { pattern: '**/probe.txt' });
    expect(found.result.executionStatus).toBe('error');
    expect(JSON.stringify(found)).not.toContain('services/api/probe.txt');
    expect(JSON.stringify(found)).not.toContain('api-secret');
    const read = await exec('call-2', 'read_file', {
      file_path: 'services/api/probe.txt',
    });
    expect(read.result.executionStatus).toBe('error');
    expect(JSON.stringify(read)).toContain(
      "Path 'services/api/probe.txt' is not within the Session working directory.",
    );
    expect(JSON.stringify(read)).not.toContain('api-secret');
    const write = await exec('call-3', 'write_file', {
      file_path: 'services/api/pwned.txt',
      content: 'pwned',
    });
    expect(write.result.executionStatus).toBe('error');
    expect(fs.existsSync(path.join(root, 'services/api/pwned.txt'))).toBe(
      false,
    );
    const shared = await exec('call-4', 'read_file', {
      file_path: 'services/web/secret.txt',
    });
    expect(shared.result.executionStatus).toBe('success');
    expect(JSON.stringify(shared)).toContain('sibling');
  });

  // 【補足】ルートに紐づくセッションが、兄弟の持ち分を path に指定して glob した場合、マッチの有無に関係なく
  // 同じエラーメッセージで拒否する。結果が変わると「そのディレクトリにその種類のファイルがあるか」が推測できてしまうため。
  it('refuses a root-bound Session a glob aimed at a sibling estate, matched or not', async () => {
    // A Session bound at `'.'` holds the whole mount as its containment root,
    // so the escape test prunes nothing: without the ownership arm on glob's
    // *input* the walk stats the sibling's files, and the caller learns per
    // pattern whether that sibling holds a match — an empty answer certifying
    // a directory its own boundary excludes.
    // （訳）`'.'` に紐づいたセッションはマウント全体を封じ込めのルートとして持つので、脱出判定では何も刈り込まれない。
    // glob の「入力」に所有権の判定が無ければ、走査は兄弟のファイルを stat し、呼び出し元はパターンごとに
    // その兄弟にマッチがあるかを知ってしまう。空の応答でさえ、自分の境界から除外されたディレクトリについての証明になってしまう。
    const root = workspace(['services/api/src', 'shared']);
    fs.writeFileSync(
      path.join(root, 'services/api/src/index.ts'),
      'api-secret',
    );
    fs.writeFileSync(path.join(root, 'shared/note.txt'), 'shared text');
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const rootInstall = workspaceInstallation('session-root', '.');
    await post(origin, CONTEXT, rootInstall);
    await post(origin, ACTIVATION, workspaceActivation(rootInstall));
    await post(
      origin,
      CONTEXT,
      workspaceInstallation('session-1', 'services/api'),
    );
    const search = async (
      callId: string,
      pattern: string,
      searchPath: string,
    ) =>
      (
        await post(origin, EXECUTE, {
          ...shell('session-root', callId, ''),
          toolName: 'glob',
          input: { pattern, path: searchPath },
        })
      ).json();

    const matched = await search('call-1', '**/*.ts', 'services/api');
    expect(matched.result.executionStatus).toBe('error');
    expect(matched.result.error.message).toBe(
      "Path 'services/api' is not within the Session working directory.",
    );
    expect(JSON.stringify(matched)).not.toContain('api-secret');

    const unmatched = await search('call-2', '**/*.md', 'services/api');
    expect(unmatched.result.executionStatus).toBe('error');
    expect(unmatched.result.error.message).toBe(matched.result.error.message);
    expect(JSON.stringify(unmatched)).not.toContain('api-secret');

    // Control: a shared directory no Session owns stays searchable.
    // （訳）対照: どのセッションも所有しない共有ディレクトリは検索できるまま。
    const unowned = await search('call-3', '**/*.txt', 'shared');
    expect(unowned.result.executionStatus).not.toBe('error');
    expect(JSON.stringify(unowned)).toContain('note.txt');
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】glob の path にエスケープ表記（`shared\ notes`）と素の表記（`shared notes`）のどちらを渡しても、
    // 実際に検索される値（エスケープ解除後）で境界判定し、両者に同じ拒否を返すこと。
    'certifies the glob path spelling the walk consumes, escaped or not',
    async () => {
      // `unescapePath` is not idempotent for a real name containing a
      // backslash, so the arm must build first and judge the value glob
      // actually searches. Judging the producer's raw spelling instead admits
      // `shared\ notes` while refusing `shared notes` — one real target, two
      // answers, and the admitted search root realpaths into the sibling.
      // （訳）`unescapePath` は、バックスラッシュを含む実在の名前に対しては冪等ではない。そのため判定は先に値を組み立て、
      // glob が実際に検索する値で行わなければならない。送り手の生の表記で判定すると、`shared\ notes` は許可されるのに
      // `shared notes` は拒否される — 実体は 1 つなのに答えが 2 つになり、許可された検索起点の実パスが兄弟の中を指してしまう。
      const root = workspace(['services/api', 'services/web']);
      fs.writeFileSync(path.join(root, 'services/web/secret.txt'), 'sibling');
      fs.symlinkSync('../web', path.join(root, 'services/api/shared notes'));
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      await post(
        origin,
        CONTEXT,
        workspaceInstallation('session-2', 'services/web'),
      );
      const search = async (callId: string, searchPath: string) =>
        (
          await post(origin, EXECUTE, {
            ...shell('session-1', callId, ''),
            toolName: 'glob',
            input: { pattern: '*', path: searchPath },
          })
        ).json();

      const unescaped = await search('call-1', 'shared notes');
      const escaped = await search('call-2', String.raw`shared\ notes`);

      expect(unescaped.result.executionStatus).toBe('error');
      expect(escaped.result.executionStatus).toBe('error');
      expect(escaped.result.error.message).toBe(unescaped.result.error.message);
      expect(escaped.result.error.message).toBe(
        "Path 'shared notes' is not within the Session working directory.",
      );
      expect(JSON.stringify(escaped)).not.toContain('sibling');
      expect(JSON.stringify(escaped)).not.toContain(
        realDirectory(root, 'services/web'),
      );
    },
  );

  // 【補足】祖先（services）に登録したセッション A は、ネストしたセッション B（services/api）の持ち分を
  // 読み・書き・glob できない。B は自分のファイルを読め、A・B ともどのセッションも所有しない shared は読める。
  it('refuses an ancestor Session the nested Session estate, in both directions', async () => {
    // Ownership is not one-directional. A Session bound above another cannot
    // read, write or glob the nested Session's private estate; the nested
    // Session keeps its own files, and both keep the shared directory that no
    // Session owns.
    // （訳）所有権は一方向ではない。別のセッションより上に紐づいたセッションは、ネストしたセッションの私的な持ち分を
    // 読み・書き・glob できない。ネストしたセッションは自分のファイルを保ち、両者ともどのセッションも所有しない
    // 共有ディレクトリは使える。
    const root = workspace(['services/api/src', 'shared']);
    fs.writeFileSync(
      path.join(root, 'services/api/src/index.ts'),
      'nested-private-content',
    );
    fs.writeFileSync(path.join(root, 'shared/note.txt'), 'shared text');
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const installA = workspaceInstallation('session-a', 'services');
    await post(origin, CONTEXT, installA);
    await post(origin, ACTIVATION, workspaceActivation(installA));
    const installB = workspaceInstallation('session-b', 'services/api');
    await post(origin, CONTEXT, installB);
    await post(origin, ACTIVATION, workspaceActivation(installB));
    const call = async (
      sessionId: string,
      callId: string,
      toolName: string,
      input: unknown,
    ) =>
      (
        await post(origin, EXECUTE, {
          ...shell(sessionId, callId, ''),
          toolName,
          input,
        })
      ).json();

    const read = await call('session-a', 'call-1', 'read_file', {
      file_path: 'api/src/index.ts',
    });
    expect(read.result.executionStatus).toBe('error');
    expect(read.result.error.message).toBe(
      "Path 'api/src/index.ts' is not within the Session working directory.",
    );
    expect(JSON.stringify(read)).not.toContain('nested-private-content');

    const write = await call('session-a', 'call-2', 'write_file', {
      file_path: 'api/src/pwned.txt',
      content: 'pwned',
    });
    expect(write.result.executionStatus).toBe('error');
    expect(fs.existsSync(path.join(root, 'services/api/src/pwned.txt'))).toBe(
      false,
    );

    const search = await call('session-a', 'call-3', 'glob', {
      pattern: '**/*.ts',
    });
    expect(search.result.executionStatus).toBe('error');
    expect(JSON.stringify(search)).not.toContain('nested-private-content');

    // Controls.
    // （訳）以下は対照群（正常に動くべきケース）。
    const own = await call('session-b', 'call-4', 'read_file', {
      file_path: 'src/index.ts',
    });
    expect(own.result.executionStatus).toBe('success');
    expect(JSON.stringify(own)).toContain('nested-private-content');
    const sharedA = await call('session-a', 'call-5', 'read_file', {
      file_path: '../shared/note.txt',
    });
    expect(sharedA.result.executionStatus).toBe('success');
    expect(JSON.stringify(sharedA)).toContain('shared text');
    const sharedB = await call('session-b', 'call-6', 'read_file', {
      file_path: '../../shared/note.txt',
    });
    expect(sharedB.result.executionStatus).toBe('success');
    expect(JSON.stringify(sharedB)).toContain('shared text');
  });

  it.each([
    'removed',
    'replaced by a file',
    'replaced by a symlink loop',
    'redirected to a shared directory',
  ])(
    // 【補足】兄弟のディレクトリが後から削除・ファイルに置換・自己参照リンクのループ・共有ディレクトリへのリンクに
    // なった場合の扱い。最初の 3 つでは、その「古くなった」兄弟の登録が他のセッションのリンク依存の読み取りを
    // 永久に妨げてはならない（読める）。一方、兄弟の場所が共有ディレクトリ（packages/ui）へリダイレクトされた場合は、
    // そこが兄弟の持ち分として扱われ、読み取りは拒否される。いずれの場合も peek 経由の兄弟アクセスは拒否。
    'keeps stale sibling ownership scoped when its directory is %s',
    async (state) => {
      // `mount.resolve` answers undefined for a sibling whose directory was
      // removed or stopped being a directory — reachable from inside that
      // sibling's own boundary by its own admitted `run_shell_command`. The
      // installation set is add-only, so judging the whole scan by that one
      // binding would veto every Session's linked dependencies permanently.
      // （訳）`mount.resolve` は、ディレクトリが削除された、あるいはディレクトリでなくなった兄弟に対して undefined を返す。
      // これはその兄弟自身の境界内から、自分に許可された `run_shell_command` で引き起こせる状態である。
      // 登録の集合は追加のみ（削除されない）なので、その 1 つの紐づけでスキャン全体を判定すると、
      // すべてのセッションのリンク依存が永久に拒否されてしまう。
      const root = linkedDependencyWorkspace();
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install);
      await post(origin, ACTIVATION, workspaceActivation(install));
      await post(
        origin,
        CONTEXT,
        workspaceInstallation('session-2', 'services/web'),
      );
      const read = async (callId: string, filePath: string) =>
        (
          await post(origin, EXECUTE, {
            ...shell('session-1', callId, ''),
            toolName: 'read_file',
            input: { file_path: filePath },
          })
        ).json();

      const before = await read('call-1', 'node_modules/@acme/ui/src/index.ts');
      expect(before.result.executionStatus).toBe('success');

      const stale = path.join(root, 'services/web');
      fs.rmSync(stale, { recursive: true });
      if (state === 'replaced by a file')
        fs.writeFileSync(stale, 'not a directory');
      if (state === 'replaced by a symlink loop')
        fs.symlinkSync(
          stale,
          stale,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      if (state === 'redirected to a shared directory')
        symlinkDirectory(path.join(root, 'packages/ui'), stale);

      const after = await read('call-2', 'node_modules/@acme/ui/src/index.ts');
      if (state === 'redirected to a shared directory') {
        expect(after.result.executionStatus).toBe('error');
        expect(JSON.stringify(after)).not.toContain('ui-source');
      } else {
        expect(after.result.executionStatus).toBe('success');
        expect(JSON.stringify(after)).toContain('ui-source');
      }
      const sibling = await read('call-3', 'peek/secret.txt');
      expect(sibling.result.executionStatus).toBe('error');
      const own = await read('call-4', 'src/index.ts');
      expect(own.result.executionStatus).toBe('success');
      expect(JSON.stringify(own)).toContain('mine');
    },
  );

  it.each([
    '{a,b}'.repeat(13) + '/*',
    '{9007199254740992..9007199254740992}/*',
  ])(
    // 【補足】展開すると膨大になる波括弧パターン（{a,b} を 13 回連結＝2^13 通り、安全整数を超える範囲）は、
    // 展開する前に「選択肢は 64 個まで」で拒否する（DoS 対策）。普通の '*.{ts,tsx}' は許可される。
    'refuses a costly brace pattern before expanding it: %s',
    async (pattern) => {
      const root = workspace(['services/api']);
      const origin = await startWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const install1 = workspaceInstallation('session-1', 'services/api');
      await post(origin, CONTEXT, install1);
      await post(origin, ACTIVATION, workspaceActivation(install1));

      const costly = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-1', ''),
          toolName: 'glob',
          input: { pattern },
        })
      ).json();
      expect(costly.result.executionStatus).toBe('error');
      expect(JSON.stringify(costly)).toContain('64 brace alternatives');
      // An ordinary brace pattern stays admitted.
      // （訳）普通の波括弧パターンは引き続き許可される。
      const fine = await (
        await post(origin, EXECUTE, {
          ...shell('session-1', 'call-2', ''),
          toolName: 'glob',
          input: { pattern: '*.{ts,tsx}' },
        })
      ).json();
      expect(fine.result.executionStatus).not.toBe('error');
    },
  );

  // 【補足】マウントルートがファイルシステムのルート（'/'）という退化したケースで、結果に復唱するパターンの
  // 書き換え処理（ルート接頭辞の除去）が区切り文字まで食べてしまわず、パターンをそのまま返すこと。
  it('keeps the echoed pattern verbatim for a Session at the filesystem root', async () => {
    // Degenerate root: '/' is both the boundary and every path's prefix, so
    // the rewrite must stand down rather than eat the pattern's separators.
    // （訳）退化したルート: '/' は境界であると同時にあらゆるパスの接頭辞なので、書き換えはパターンの区切り文字を
    // 食べてしまうのではなく、何もしないで引き下がらなければならない。
    const origin = await startWorker({
      ...BOOT,
      mountRoot: path.parse(process.cwd()).root,
    });
    await post(origin, CONTEXT, installation('session-root', '.'));
    const answer = await (
      await post(origin, EXECUTE, {
        ...shell('session-root', 'call-1', ''),
        toolName: 'glob',
        input: { pattern: 'etc*/host*' },
      })
    ).json();
    expect(answer.result.executionStatus).toBe('success');
    expect(JSON.stringify(answer)).toContain('etc*/host*');
  });

  // 【補足】セッションのディレクトリが消えた後は新しい呼び出しを拒否するが、既に完了（settled）した呼び出しの再送には
  // 記録済みの結果（ジャーナル）を返す。再送では実際には再実行されない（probe.txt が作られない）。
  it('refuses new calls once the directory is gone, and still answers settled ones', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    const first = shell('session-1', 'call-1', 'echo first > probe.txt');
    expect((await post(origin, EXECUTE, first)).status).toBe(200);

    fs.rmSync(path.join(root, 'services', 'api'), { recursive: true });
    const second = shell('session-1', 'call-2', 'echo second > probe.txt');
    const refused = await post(origin, EXECUTE, second);
    const replayed = await post(origin, EXECUTE, first);

    expect(refused.status).toBe(409);
    expect(await refused.json()).toStrictEqual(UNAVAILABLE);
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(fs.readdirSync(path.join(root, 'services'))).toEqual([]);
  });

  // 【補足】登録後にディレクトリが外部へのリンクに差し替えられたら、ツール実行時の再検証で拒否し、外部に書き込まない。
  it('refuses a call once the directory has become a link', async () => {
    const root = workspace();
    const outside = workspace(['api']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));

    fs.rmSync(path.join(root, 'services', 'api'), { recursive: true });
    symlinkDirectory(
      path.join(outside, 'api'),
      path.join(root, 'services', 'api'),
    );
    const refused = await post(
      origin,
      EXECUTE,
      shell('session-1', 'call-1', 'echo probe > probe.txt'),
    );

    expect(refused.status).toBe(409);
    expect(fs.readdirSync(path.join(outside, 'api'))).toEqual([]);
  });

  // 【補足】シェルツールの directory 引数でセッション外（マウントルート）を指定するとエラー、
  // セッション内のサブディレクトリなら成功してそこで実行される。
  it("keeps a call's shell directory inside the Session's directory", async () => {
    const root = workspace(['services/api/sub']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    const run = (callId: string, directory: string) =>
      post(origin, EXECUTE, {
        ...shell('session-1', callId, 'echo probe > probe.txt'),
        input: { command: 'echo probe > probe.txt', directory },
      });

    const outside = await run('call-1', fs.realpathSync.native(root));
    const inside = await run('call-2', realDirectory(root, 'services/api/sub'));

    expect(await outside.json()).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'error' },
    });
    expect(fs.existsSync(path.join(root, 'probe.txt'))).toBe(false);
    expect(await inside.json()).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(
      fs.existsSync(path.join(root, 'services', 'api', 'sub', 'probe.txt')),
    ).toBe(true);
  });

  // 【補足】シェルの実行ディレクトリは呼び出しのたびに検証し直す。1 回目の後でサブディレクトリを外部へのリンクに
  // すり替えると、2 回目はエラーになり外部には何も書かれない（前回の検証結果を使い回さない）。
  it('checks a shell directory afresh on each call', async () => {
    const root = workspace(['services/api/sub']);
    const outside = workspace(['elsewhere']);
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    const sub = realDirectory(root, 'services/api/sub');
    const run = (callId: string) =>
      post(origin, EXECUTE, {
        ...shell('session-1', callId, ''),
        input: { command: `echo ${callId} > probe.txt`, directory: sub },
      });

    const before = await (await run('call-1')).json();
    fs.rmSync(sub, { recursive: true });
    symlinkDirectory(path.join(outside, 'elsewhere'), sub);
    const after = await (await run('call-2')).json();

    expect(before).toMatchObject({ result: { executionStatus: 'success' } });
    expect(after).toMatchObject({ result: { executionStatus: 'error' } });
    expect(fs.readdirSync(path.join(outside, 'elsewhere'))).toEqual([]);
  });

  // 【補足】実行中（executing）の長いシェル（sleep 30）を cancel ルートで取り消すと、'cancel_requested' が返り、
  // 元の execute 要求は 'cancelled' で完了する。vi.waitFor は条件が満たされるまで再試行して待つヘルパー。
  // 末尾の 15_000 はこのテストのタイムアウト（ミリ秒）。
  it('cancels an in-flight call of an installed Session', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    await post(origin, CONTEXT, installation('session-1', 'services/api'));
    const call = shell(
      'session-1',
      'call-cancel',
      'sleep 30 # intentional-sleep: probe for in-flight cancellation',
    );
    const running = post(origin, EXECUTE, call);
    const reference = { protocolVersion: 2, reference: call.reference };
    await vi.waitFor(async () => {
      expect(
        await (await post(origin, STATUS, reference)).json(),
      ).toMatchObject({ state: 'executing' });
    });

    const cancelled = await post(origin, CANCEL, reference);

    expect(await cancelled.json()).toMatchObject({ state: 'cancel_requested' });
    expect(await (await running).json()).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'cancelled' },
    });
  }, 15_000);

  // 【補足】ここから数件は ManagedToolExecutor を直接使う単体レベルのテスト。コンストラクタに渡す関数は
  // 「ゲート」（セッション ID からツールセットを解決する。undefined を返すと拒否）。
  // 同じ reference の 2 回目の呼び出しは、記録済み（journaled）の結果を返し、ゲートを再度呼ばない（resolved は 1 回）。
  it('answers a journaled call again without asking the gate', async () => {
    const root = workspace();
    let resolved = 0;
    const executor = new ManagedToolExecutor(async () => {
      resolved += 1;
      return resolved === 1 ? tools(root) : undefined;
    });
    const reference: ManagedToolReference = {
      sessionId: 'session-1',
      promptId: 'prompt-1',
      callId: 'call-1',
      argsDigest: 'digest-1',
    };
    const input = { command: 'echo run >> calls.txt' };

    const first = await executor.execute(reference, 'run_shell_command', input);
    const again = await executor.execute(reference, 'run_shell_command', input);
    await executor.close();

    expect(again).toBe(first);
    expect(resolved).toBe(1);
  });

  // 【補足】競合: 1 回目の呼び出しのゲートが許可を返して実行・記録された後、遅れて 2 回目のゲートが拒否（undefined）を返した場合でも、
  // 2 回目は拒否ではなく、記録済みの 1 回目の結果に合流（join）する。releaseFirst / releaseSecond で順序を制御している。
  it('joins a call that another execute journaled while its gate refused', async () => {
    const root = workspace();
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    let releaseSecond!: () => void;
    const second = new Promise<void>((resolve) => (releaseSecond = resolve));
    let resolved = 0;
    const executor = new ManagedToolExecutor(async () => {
      resolved += 1;
      if (resolved === 1) {
        await first;
        return tools(root);
      }
      await second;
      return undefined;
    });
    const reference: ManagedToolReference = {
      sessionId: 'session-1',
      promptId: 'prompt-1',
      callId: 'call-1',
      argsDigest: 'digest-1',
    };
    const input = { command: 'echo run >> calls.txt' };

    const original = executor.execute(reference, 'run_shell_command', input);
    const repeated = executor.execute(reference, 'run_shell_command', input);
    releaseFirst();
    const result = await original;
    releaseSecond();

    expect(await repeated).toBe(result);
    expect(result.executionStatus).toBe('success');
    await executor.close();
  });

  // 【補足】同じ呼び出しが 2 つ同時にゲートを通過しても、実際の実行と記録は 1 回だけ（calls.txt に 1 行）で、
  // 両方の呼び出しは同じ結果オブジェクトを受け取る（二重実行防止）。
  it('journals a call once when two executes race through the gate', async () => {
    const root = workspace();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let resolved = 0;
    const executor = new ManagedToolExecutor(async () => {
      resolved += 1;
      await gate;
      return tools(root);
    });
    const reference: ManagedToolReference = {
      sessionId: 'session-1',
      promptId: 'prompt-1',
      callId: 'call-1',
      argsDigest: 'digest-1',
    };
    const input = { command: 'echo run >> calls.txt' };

    const first = executor.execute(reference, 'run_shell_command', input);
    const second = executor.execute(reference, 'run_shell_command', input);
    release();
    const results = await Promise.all([first, second]);
    await executor.close();

    expect(resolved).toBe(2);
    expect(results[1]).toBe(results[0]);
    expect(results[0].executionStatus).toBe('success');
    expect(
      fs
        .readFileSync(path.join(root, 'calls.txt'), 'utf8')
        .trim()
        .split(/\r?\n/),
    ).toHaveLength(1);
  });

  it.each(['v2 tools', 'v3 tools', 'v3 capture'] as const)(
    // 【補足】旧来の（provider を経由しない）呼び出しが await で待っている間に、そのセッションを provider が
    // 引き取った（claim した）場合、待機明けの再チェックで拒否されること。待機点は 3 種類:
    // v2 のツール解決中 / v3 のツール解決中 / v3 のキャプチャ準備（prepare）中。
    'refuses a legacy call whose Session the provider claimed while it awaited %s',
    async (point) => {
      // The entry checks pass before the claim; only the re-check after each
      // await stands between the raw call and a provider-owned Session.
      // （訳）入口のチェックは claim の前に通過してしまう。生の呼び出しと provider 所有のセッションの間に立ちはだかるのは、
      // 各 await の後の再チェックだけである。
      const root = workspace();
      const input = { command: 'echo run > ran.txt' };
      const reference: ManagedToolReference = {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        callId: 'call-1',
        argsDigest: managedToolDigest(input),
      };
      const capture = {
        tenantId: 'tenant-a',
        sessionId: 'session-a',
        turnId: 'turn-a',
        executionCallId: 'execution-a',
        bindingGeneration: '1',
        capturePolicy: 'complete_required' as const,
      };
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const suspend = async () => {
        enter();
        await gate;
      };
      const accept = vi.fn();
      const prepare = vi.fn(async () => {
        if (point === 'v3 capture') await suspend();
        return { identity: {} as never, sink: {} as never };
      });
      const executor = new ManagedToolExecutor(
        async () => {
          if (point !== 'v3 capture') await suspend();
          return tools(root);
        },
        { prepare, accept },
      );
      const legacy =
        point === 'v2 tools'
          ? executor.execute(reference, 'run_shell_command', input)
          : executor.executeV3({
              reference,
              capture,
              toolName: 'run_shell_command',
              input,
            });
      await entered;
      // 【補足】待機中に provider がセッションを引き取り、その後で待機を解除する。期待: 旧来の呼び出しはプロトコル衝突で失敗し、
      // 状態は記録されず（v2 は null、v3 は 'unknown'）、結果の受理（accept）もシェルの実行（ran.txt）も起きない。
      executor.claimProviderSession(reference.sessionId);
      release();

      await expect(legacy).rejects.toThrow(
        'Managed Runtime protocol conflicts.',
      );
      expect(executor.hasActiveSession(reference.sessionId)).toBe(false);
      if (point === 'v2 tools') expect(executor.status(reference)).toBeNull();
      else expect(executor.statusV3(reference)).toEqual({ state: 'unknown' });
      expect(prepare).toHaveBeenCalledTimes(point === 'v3 capture' ? 1 : 0);
      expect(accept).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, 'ran.txt'))).toBe(false);
      await executor.close();
    },
  );
});

// 【補足】Workspace 実行のアクティベーション（activation）のテスト群。Workspace ケイパビリティで起動したワーカーでは、
// context を登録しただけではツールを実行できず、activation ルートで 'activate' して初めて実行可能になり、
// 'release' すると以後そのセッションでは二度と実行できない。常駐（resident）プロファイルでは同時に有効化できるのは 1 セッションだけ。
describe('Managed Workspace execution activation', () => {
  // The workspace activation envelope is built once, at module scope; these
  // aliases only carry this block's shorter names and its `cwd` default, so a
  // change to the request shape cannot leave half the suite posting a stale
  // envelope.
  // （訳）Workspace の activation 要求の封筒はモジュールのスコープで 1 か所だけで組み立てる。ここの別名は
  // このブロック用の短い名前と `cwd` の既定値を与えるだけなので、要求の形が変わってもスイートの半分が
  // 古い封筒を送り続けるようなことにはならない。
  const fixedInstallation = (sessionId: string, cwd = '.') =>
    workspaceInstallation(sessionId, cwd);
  const activation = workspaceActivation;

  // 【補足】常駐 Workspace の引き継ぎ:
  //   1. 2 セッションを登録。通常プロファイルでの activate は拒否、常駐プロファイルなら first が有効化され、second は拒否（1 つだけ）。
  //   2. first は write_file できるが、シェルは使えない（常駐プロファイルはファイル系ツールのみ）。
  //   3. first を release すると second を有効化でき、first は再有効化も書き込みもできない（古い context を開き直さない）。
  //   4. second は first が書いたファイルを読める（Workspace の内容は引き継がれる）。
  it('hands a resident Workspace to a new Session without reopening the old context', async () => {
    const root = workspace([]);
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
    });
    const first = fixedInstallation('550e8400-e29b-41d4-a716-446655440101');
    const second = fixedInstallation('550e8400-e29b-41d4-a716-446655440102');
    const residentActivation = (
      request: typeof first,
      operation = 'activate',
    ) => ({
      ...activation(request, operation),
      profile: RESIDENT_WORKSPACE_PROFILE,
    });
    for (const request of [first, second]) {
      expect((await post(origin, CONTEXT, request)).status).toBe(200);
    }
    expect((await post(origin, ACTIVATION, activation(first))).status).toBe(
      409,
    );
    expect(
      (await post(origin, ACTIVATION, residentActivation(first))).status,
    ).toBe(200);
    expect(
      (await post(origin, ACTIVATION, residentActivation(second))).status,
    ).toBe(409);
    const write = {
      ...shell(first.sessionId, 'resident-write', ''),
      toolName: 'write_file',
      input: {
        file_path: path.join(realDirectory(root, '.'), 'retained.txt'),
        content: 'retained bytes',
      },
    };
    expect(
      (await (await post(origin, EXECUTE, write)).json()).result
        .executionStatus,
    ).toBe('success');
    expect(
      (
        await post(
          origin,
          EXECUTE,
          shell(first.sessionId, 'no-shell', 'touch forbidden.txt'),
        )
      ).status,
    ).toBe(409);
    expect(fs.existsSync(path.join(root, 'forbidden.txt'))).toBe(false);
    expect(
      (await post(origin, ACTIVATION, residentActivation(first, 'release')))
        .status,
    ).toBe(200);
    expect(
      (await post(origin, ACTIVATION, residentActivation(second))).status,
    ).toBe(200);
    expect(
      (await post(origin, ACTIVATION, residentActivation(first))).status,
    ).toBe(409);
    expect(
      (
        await post(origin, EXECUTE, {
          ...shell(first.sessionId, 'late-write', ''),
          toolName: write.toolName,
          input: write.input,
        })
      ).status,
    ).toBe(409);
    const read = {
      ...shell(second.sessionId, 'resident-read', ''),
      toolName: 'read_file',
      input: { file_path: path.join(realDirectory(root, '.'), 'retained.txt') },
    };
    const result = (await (await post(origin, EXECUTE, read)).json()).result;
    expect(result.executionStatus).toBe('success');
    expect(JSON.stringify(result)).toContain('retained bytes');
    expect(fs.readFileSync(path.join(root, 'retained.txt'), 'utf8')).toBe(
      'retained bytes',
    );
  });

  // 【補足】常駐 context の同時有効化では、勝者はちょうど 1 つ（応答が 200 と 409 の組）であること。
  it('admits one winner when resident contexts activate concurrently', async () => {
    const root = workspace([]);
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
    });
    const requests = [
      fixedInstallation('resident-race-a'),
      fixedInstallation('resident-race-b'),
    ];
    for (const request of requests)
      expect((await post(origin, CONTEXT, request)).status).toBe(200);
    const statuses = await Promise.all(
      requests.map(
        async (request) =>
          (
            await post(origin, ACTIVATION, {
              ...activation(request),
              profile: RESIDENT_WORKSPACE_PROFILE,
            })
          ).status,
      ),
    );
    expect(statuses.sort()).toEqual([200, 409]);
  });

  // 【補足】常駐プロファイルで provider ルートから acquire → manifest を取得すると、公開されるツールは
  // read_file / write_file / edit の 3 つだけ（シェルや glob は含まれない）。
  it('exposes only Read, Write and Edit in a resident provider manifest', async () => {
    const root = workspace([]);
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
    });
    const request = fixedInstallation('550e8400-e29b-41d4-a716-446655440103');
    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    expect(
      (
        await post(origin, ACTIVATION, {
          ...activation(request),
          profile: RESIDENT_WORKSPACE_PROFILE,
        })
      ).status,
    ).toBe(200);
    const provider = async (kind: 'acquire' | 'manifest') =>
      post(origin, MANAGED_RUNTIME_PROVIDER_ROUTE.path, {
        protocolVersion: 1,
        providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
        session: {
          harnessSessionId: '550e8400-e29b-41d4-a716-446655440201',
          runtimeSessionId: request.sessionId,
          turnKind: 'bootstrap',
        },
        operation: { kind },
      });
    expect((await provider('acquire')).status).toBe(200);
    const manifest = (await (await provider('manifest')).json()).result;
    expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'read_file',
      'write_file',
      'edit',
    ]);
  });

  // 【補足】ダイジェスト定数を元の文字列から再計算して固定する。'\0'（NUL 文字）で区切って連結した文字列の SHA-256:
  //   設定参照 = sha256("managed-runtime-tools/1\0preapproved-workspace-tools/1")
  //   ケイパビリティ = sha256(プロファイル名 + "\0" + 上の文字列)
  it('pins the explicit frozen configuration and capability digests', () => {
    const refs = 'managed-runtime-tools/1\0preapproved-workspace-tools/1';
    const digest = (text: string) =>
      `sha256:${createHash('sha256').update(text).digest('hex')}`;
    expect(digest(refs)).toBe(WORKSPACE_CONTEXT_CONFIG_REF);
    expect(digest(`${WORKSPACE_EXECUTION_PROFILE}\0${refs}`)).toBe(
      WORKSPACE_CAPABILITY_DIGEST,
    );
    expect(digest(`${RESIDENT_WORKSPACE_PROFILE}\0${refs}`)).toBe(
      RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
    );
  });

  // 【補足】通常の installation（contextConfigRef が Workspace 用ではない）では、登録はできても activate は拒否され、ツールも実行できない。
  it('refuses activation for an unsupported frozen configuration', async () => {
    const root = workspace();
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const request = installation('unsupported-profile', '.');
    expect(request.binding.contextConfigRef).not.toBe(
      WORKSPACE_CONTEXT_CONFIG_REF,
    );
    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    expect((await post(origin, ACTIVATION, activation(request))).status).toBe(
      409,
    );
    expect(
      (
        await post(
          origin,
          EXECUTE,
          shell(request.sessionId, 'unsupported', 'touch unsupported.txt'),
        )
      ).status,
    ).toBe(409);
    expect(fs.existsSync(path.join(root, 'unsupported.txt'))).toBe(false);
  });

  // 【補足】従来のケイパビリティで起動したワーカーでは、Workspace 用の installation でも activate は拒否される。
  it('refuses workspace activation on a worker with a legacy capability', async () => {
    const root = workspace();
    const origin = await startWorker({ ...BOOT, mountRoot: root });
    const request = fixedInstallation('legacy-capability');
    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    expect((await post(origin, ACTIVATION, activation(request))).status).toBe(
      409,
    );
  });

  it.each([
    // 【補足】activate 要求の一部を不正にしたもの（版違い、文字列の "1"、形式は正しいが偽の contextConfigRef）は
    // 'managed_activation_conflict' で拒否され、その間ツールは実行できない。その後、正しい要求なら有効化され実行できる。
    { name: 'protocolVersion 2', change: { protocolVersion: 2 } },
    { name: 'protocolVersion "1"', change: { protocolVersion: '1' } },
    {
      name: 'a forged contextConfigRef with a valid digest',
      change: { contextConfigRef: `sha256:${'f'.repeat(64)}` },
    },
  ])('refuses activation with $name', async ({ change }) => {
    const root = workspace([]);
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const request = fixedInstallation('refused-activation');
    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    const activate = activation(request);
    const refused = await post(origin, ACTIVATION, { ...activate, ...change });

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: 'managed_activation_conflict',
    });
    const call = shell(
      request.sessionId,
      'write',
      'echo activated > proof.txt',
    );
    expect((await post(origin, EXECUTE, call)).status).toBe(409);
    expect(fs.existsSync(path.join(root, 'proof.txt'))).toBe(false);

    const accepted = await post(origin, ACTIVATION, activate);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ ...activate, active: true });
    expect(
      (await (await post(origin, EXECUTE, call)).json()).result.executionStatus,
    ).toBe('success');
    expect(fs.readFileSync(path.join(root, 'proof.txt'), 'utf8').trim()).toBe(
      'activated',
    );
  });

  // 【補足】context 登録前の activate は拒否され、登録後にやり直せば成功する（拒否は記録として残らない）。
  it('refuses activation before a Session is installed', async () => {
    const root = workspace([]);
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const request = fixedInstallation('never-installed');
    const refused = await post(origin, ACTIVATION, activation(request));

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: 'managed_activation_conflict',
    });
    const call = shell(
      request.sessionId,
      'write',
      'echo installed > proof.txt',
    );
    expect((await post(origin, EXECUTE, call)).status).toBe(409);
    expect(fs.existsSync(path.join(root, 'proof.txt'))).toBe(false);

    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    expect((await post(origin, ACTIVATION, activation(request))).status).toBe(
      200,
    );
    expect(
      (await (await post(origin, EXECUTE, call)).json()).result.executionStatus,
    ).toBe('success');
    expect(fs.readFileSync(path.join(root, 'proof.txt'), 'utf8').trim()).toBe(
      'installed',
    );
  });

  // 【補足】サブディレクトリ child に登録したセッションのライフサイクル全体:
  //   1. activate 前はシェル実行が 409。
  //   2. 余分なキー・ダイジェスト違い・未知のプロファイル・配列型の operation は 4xx、認証不正は 401。
  //   3. 正しい activate は 2 回送っても同じ受領証（receipt）を返す（冪等）。以後シェルで書き込める。
  //   4. ファイル系ツールの境界はマウント全体（他セッションのディレクトリのみ拒否）なので、
  //      絶対パスでセッション内・マウント内のファイルを読める。
  //   5. release 後は永久に閉じる（以下の続きを参照）。
  it('requires activation, writes from a subdirectory, and permanently closes on release', async () => {
    const root = workspace();
    fs.mkdirSync(path.join(root, 'child'));
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const request = fixedInstallation('active-session', 'child');
    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    const call = shell(
      request.sessionId,
      'write',
      'echo activated > proof.txt',
    );
    expect((await post(origin, EXECUTE, call)).status).toBe(409);
    expect(fs.existsSync(path.join(root, 'child/proof.txt'))).toBe(false);
    const activate = activation(request);
    for (const invalid of [
      { ...activate, extra: true },
      { ...activate, contextDigest: BOOT.capabilityDigest },
      { ...activate, profile: 'unknown' },
      { ...activate, operation: ['activate'] },
    ]) {
      expect(
        (await post(origin, ACTIVATION, invalid)).status,
      ).toBeGreaterThanOrEqual(400);
    }
    expect(
      (
        await post(origin, ACTIVATION, activate, {
          ...HEADERS,
          authorization: 'Bearer invalid',
        })
      ).status,
    ).toBe(401);
    const receipt = {
      ...activate,
      runtimeInstanceId: BOOT.runtimeInstanceId,
      runtimeIncarnation: BOOT.runtimeIncarnation,
      epoch: BOOT.epoch,
      active: true,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await (await post(origin, ACTIVATION, activate)).json()).toEqual(
        receipt,
      );
    }
    expect(
      (await (await post(origin, EXECUTE, call)).json()).result.executionStatus,
    ).toBe('success');
    expect(
      fs.readFileSync(path.join(root, 'child/proof.txt'), 'utf8').trim(),
    ).toBe('activated');
    // An absolute path inside the Session directory is admitted.
    // （訳）セッションのディレクトリ内の絶対パスは許可される。
    const readOwn = {
      ...shell(request.sessionId, 'read-own', ''),
      toolName: 'read_file',
      input: {
        file_path: path.join(realDirectory(root, 'child'), 'proof.txt'),
      },
    };
    expect(
      (await (await post(origin, EXECUTE, readOwn)).json()).result
        .executionStatus,
    ).toBe('success');
    // So is one outside it but inside the mount: the file-tool boundary is
    // the mount, vetoed only for another installed Session's directory.
    // （訳）セッション外でもマウント内なら同様に許可される: ファイル系ツールの境界はマウントであり、
    // 拒否されるのは登録済みの別セッションのディレクトリだけ。
    const readRoot = {
      ...shell(request.sessionId, 'read-root', ''),
      toolName: 'read_file',
      input: { file_path: path.join(realDirectory(root, '.'), 'root.txt') },
    };
    fs.writeFileSync(path.join(root, 'root.txt'), 'root-readable');
    expect(
      (await (await post(origin, EXECUTE, readRoot)).json()).result
        .executionStatus,
    ).toBe('success');
    // 【補足】release も 2 回送って冪等に 200。以後は再 activate も新しい実行も 409 で、ファイルは作られない。
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        (await post(origin, ACTIVATION, activation(request, 'release'))).status,
      ).toBe(200);
    }
    expect((await post(origin, ACTIVATION, activate)).status).toBe(409);
    expect(
      (
        await post(
          origin,
          EXECUTE,
          shell(request.sessionId, 'late', 'touch late.txt'),
        )
      ).status,
    ).toBe(409);
    expect(fs.existsSync(path.join(root, 'child/late.txt'))).toBe(false);
    // An original settled call remains observable and idempotent after gate closure.
    // （訳）完了済みの元の呼び出しは、ゲートが閉じた後も観測でき、再送しても同じ結果（冪等）になる。
    expect(
      (await (await post(origin, EXECUTE, call)).json()).result.executionStatus,
    ).toBe('success');
  });

  // Runs for 30 seconds unless it is cancelled, under bash and cmd.exe alike.
  // cmd.exe has no `#` comments, so `sleep 30 # …` fails at once there.
  // （訳）キャンセルされない限り 30 秒間動き続けるコマンド。bash でも cmd.exe でも同じように動く。
  // cmd.exe には `#` コメントが無いので、`sleep 30 # …` はそこでは即座に失敗してしまう。
  const WAIT_30_SECONDS = `"${process.execPath}" -e "setTimeout(String, 30000)"`;

  // Starts `command` as a shell call in the Session's `child` directory. The
  // call reports `executing` before its shell starts.
  // （訳）セッションの `child` ディレクトリで `command` をシェル呼び出しとして開始する。
  // この呼び出しは、シェルが実際に起動する前から `executing` を報告する。
  // 【補足】戻り値: root（一時 Workspace）、status（現在の状態取得）、cancel（取り消して 'cancelled' で完了するまで待つ）、
  // release（activation の解放を試みてステータスを返す）。
  async function startSlowCall(command: string) {
    const root = workspace();
    fs.mkdirSync(path.join(root, 'child'));
    const origin = await startWorker({
      ...BOOT,
      mountRoot: root,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const request = fixedInstallation('running-session', 'child');
    expect((await post(origin, CONTEXT, request)).status).toBe(200);
    expect((await post(origin, ACTIVATION, activation(request))).status).toBe(
      200,
    );
    const call = shell(request.sessionId, 'slow', command);
    const running = post(origin, EXECUTE, call);
    // A test that fails before cancel() must not leave this unobserved.
    // （訳）cancel() の前に失敗したテストが、この Promise を誰も監視しないまま放置してはならない
    // （未処理の Promise 拒否 unhandled rejection になるのを防ぐ）。
    running.catch(() => undefined);
    const lookup = {
      protocolVersion: 2,
      reference: call.reference,
      afterSequence: 0,
    };
    const status = async () =>
      (await (await post(origin, STATUS, lookup)).json()).state;
    await vi.waitFor(async () => {
      expect(await status()).toBe('executing');
    });
    const cancel = async () => {
      const cancelled = await post(origin, CANCEL, {
        protocolVersion: 2,
        reference: call.reference,
      });
      expect(cancelled.status).toBe(200);
      expect(await cancelled.json()).toMatchObject({
        state: 'cancel_requested',
      });
      // A cancel that does not stop the command would still settle as
      // cancelled once the command ends by itself, 30 seconds in, so the call
      // must settle well before that.
      // （訳）コマンドを止めないキャンセルでも、30 秒後にコマンドが自然終了すれば cancelled として完了してしまう。
      // だから呼び出しはそれよりずっと前（10 秒以内）に完了しなければならない。
      await vi.waitFor(
        async () => {
          expect(await status()).toBe('settled');
        },
        { timeout: 10_000 },
      );
      expect((await (await running).json()).result.executionStatus).toBe(
        'cancelled',
      );
    };
    const release = async () =>
      (await post(origin, ACTIVATION, activation(request, 'release'))).status;
    return { root, status, cancel, release };
  }

  // 【補足】実行中の呼び出しがある間は release を拒否（409）し、取り消して完了した後なら release できる。
  // 実行中のプロセスを残したままセッションを閉じないための確認。
  it('refuses release while an invocation is active, and allows it once the invocation settles', async () => {
    const { cancel, release } = await startSlowCall(WAIT_30_SECONDS);

    expect(await release()).toBe(409);
    await cancel();
    expect(await release()).toBe(200);
  });

  // Windows refuses to rename a directory that a native process, such as
  // cmd.exe or node, uses as its working directory. Under Git Bash, which CI
  // uses, the rename succeeds once the shell has written `started.txt`. So on
  // Windows the test runs only when the Shell tool runs bash.
  // （訳）Windows は、cmd.exe や node のようなネイティブプロセスが作業ディレクトリとして使っているディレクトリの
  // 名前変更を拒否する。CI が使う Git Bash では、シェルが `started.txt` を書いた後なら名前変更が成功する。
  // そのため Windows では、Shell ツールが bash を使う場合にだけこのテストを実行する。
  it.skipIf(
    process.platform === 'win32' && getShellConfiguration().shell !== 'bash',
  )(
    // 【補足】実行中にセッションのディレクトリが移動されて失われても、その呼び出しの状態問い合わせと取り消しは引き続き動き、
    // 取り消し後は release できること（ディレクトリ消失で管理不能なプロセスが残らない）。
    'retains status and cancel for an active invocation after its directory is lost',
    async () => {
      const { root, status, cancel, release } = await startSlowCall(
        'echo started > started.txt && sleep 30',
      );
      await vi.waitFor(
        () => {
          expect(fs.existsSync(path.join(root, 'child', 'started.txt'))).toBe(
            true,
          );
        },
        { timeout: 10_000 },
      );

      // A scanner or a process starting in the directory can make Windows
      // refuse the rename for a moment, so it is retried.
      // （訳）ウイルススキャナーやディレクトリ内で起動中のプロセスのせいで、Windows が一時的に名前変更を拒否することが
      // あるので、vi.waitFor で再試行する。
      await vi.waitFor(
        () => {
          fs.renameSync(path.join(root, 'child'), path.join(root, 'moved'));
        },
        { timeout: 3_000 },
      );
      expect(await status()).toBe('executing');
      await cancel();
      expect(await release()).toBe(200);
    },
  );

  // 【補足】ツールセットの解決（非同期）を待っている間にゲートが閉じた（isActive が false になった）場合、
  // 解決後に再チェックして 'unavailable' で拒否し、状態も記録せず、シェルも実行しないこと。
  it('rechecks a closed gate after an asynchronous tool resolver returns', async () => {
    const root = workspace();
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let active = true;
    const executor = new ManagedToolExecutor(async () => {
      await waiting;
      return { ...tools(root), isActive: () => active };
    });
    const reference = {
      sessionId: 'session',
      promptId: 'prompt',
      callId: 'call',
      argsDigest: 'digest',
    };
    const pending = executor.execute(reference, 'run_shell_command', {
      command: 'touch late.txt',
    });
    expect(executor.hasActiveSession(reference.sessionId)).toBe(false);
    active = false;
    resume();
    await expect(pending).rejects.toThrow('unavailable');
    expect(executor.status(reference)).toBeNull();
    expect(fs.existsSync(path.join(root, 'late.txt'))).toBe(false);
  });
});

// 【補足】バックグラウンドシェルの監督役（supervisor）の注入条件のテスト。環境変数 QWEN_MANAGED_HOOK_CGROUP_ROOT
// （委譲された cgroup＝Linux のプロセス資源管理グループのルート）が設定されているときだけ supervisor が付く。
// afterEach で環境変数を元の値に戻す。as unknown as {...} は内部フィールドを覗くための強制的な型変換。
describe('background Shell supervisor injection', () => {
  const saved = process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
  afterEach(() => {
    if (saved === undefined) {
      delete process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
    } else {
      process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'] = saved;
    }
  });

  it('injects a supervisor only when the delegated cgroup root is set', () => {
    delete process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
    const withoutRoot = registerManagedContextRoutes(express(), BOOT);
    expect(
      (withoutRoot as unknown as { backgroundSupervisor?: unknown })
        .backgroundSupervisor,
    ).toBeUndefined();

    process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'] = path.join(
      os.tmpdir(),
      'no-such-cgroup-root',
    );
    const withRoot = registerManagedContextRoutes(express(), BOOT);
    expect(
      (withRoot as unknown as { backgroundSupervisor?: unknown })
        .backgroundSupervisor,
    ).toBeDefined();
  });
});

// 【補足】selectShellCapturePublisher（シェル結果の公開先をキャプチャごとに選ぶ合成オブジェクト）のテスト。
// 公開先は 2 種類:
//   - remotePublishers（セッション単位のレーン。ここでは 'local' と表示）: hasSession でセッション登録の有無を返す
//   - remotePublisher（実行単位の公開許可。'remote'）: hasExecution でその実行の許可の有無を返す
// doubles(local, remote) は両者のテストダブル（vi.fn で作った偽物）を作り、request(background) は
// バックグラウンドかどうかを指定したキャプチャ要求を作る。as never は型チェックを回避するための便宜的なキャスト。
describe('selectShellCapturePublisher', () => {
  const request = (background: boolean) => ({
    reference: { sessionId: 's', promptId: 'p', callId: 'c' },
    capture: { executionCallId: 'e', background },
  });
  const doubles = (local: boolean, remote: boolean) => ({
    remotePublishers: {
      hasSession: vi.fn(() => local),
      prepare: vi.fn(async () => ({ identity: { lane: 'local' } })),
    },
    remotePublisher: {
      hasExecution: vi.fn(() => remote),
      prepare: vi.fn(async () => ({ identity: { lane: 'remote' } })),
    },
  });

  // 【補足】バックグラウンドのキャプチャは、両方使える場合でもセッションの公開先に渡す。
  it('hands a background capture to its Session publisher', async () => {
    const { remotePublishers, remotePublisher } = doubles(true, true);
    const publisher = selectShellCapturePublisher(
      remotePublishers as never,
      remotePublisher as never,
    );
    const prepared = await publisher.prepare(request(true) as never);
    expect(remotePublishers.prepare).toHaveBeenCalledOnce();
    expect(remotePublisher.prepare).not.toHaveBeenCalled();
    expect(prepared.identity).toEqual({ lane: 'local' });
    expect(prepared.publisher).toBe(remotePublishers);
  });

  // 【補足】セッションの公開先が未登録なら、バックグラウンドのキャプチャは（実行単位の公開先があっても）拒否する。
  it('refuses a background capture whose Session never registered a publisher', async () => {
    const { remotePublishers, remotePublisher } = doubles(false, true);
    const publisher = selectShellCapturePublisher(
      remotePublishers as never,
      remotePublisher as never,
    );
    await expect(publisher.prepare(request(true) as never)).rejects.toThrow(
      'Background captures require their Session publisher.',
    );
    expect(remotePublisher.prepare).not.toHaveBeenCalled();
  });

  // 【補足】フォアグラウンドの実行は、セッションのレーンが登録済みでも、実行単位の公開許可があればそちらに渡す。
  it('hands a foreground execution its own publication while the Session lane is registered', async () => {
    const { remotePublishers, remotePublisher } = doubles(true, true);
    const publisher = selectShellCapturePublisher(
      remotePublishers as never,
      remotePublisher as never,
    );
    // The mixed topology is ordinary now: the execution belongs to its
    // publication grant, the background lane to the Session — sharing them
    // is never a conflict.
    // （訳）この混在した構成は今では普通のことだ: 実行はその公開許可に、バックグラウンドのレーンはセッションに属する。
    // 両者が共存しても衝突ではない。
    const prepared = await publisher.prepare(request(false) as never);
    expect(remotePublisher.prepare).toHaveBeenCalledOnce();
    expect(remotePublishers.prepare).not.toHaveBeenCalled();
    expect(prepared.identity).toEqual({ lane: 'remote' });
    expect(prepared.publisher).toBe(remotePublisher);
  });

  // 【補足】実行単位の公開許可が無ければ、フォアグラウンドでもセッションの公開先を使う。
  it('keeps the Session publisher for a foreground capture when it is the only owner', async () => {
    const { remotePublishers, remotePublisher } = doubles(true, false);
    const publisher = selectShellCapturePublisher(
      remotePublishers as never,
      remotePublisher as never,
    );
    const prepared = await publisher.prepare(request(false) as never);
    expect(prepared.identity).toEqual({ lane: 'local' });
    expect(prepared.publisher).toBe(remotePublishers);
  });
});

it.skipIf(!['darwin', 'linux'].includes(process.platform))(
  // 【補足】拡張機能コマンドの制御ルート（/v3/extensions/commands）は、拡張ケイパビリティ（Linux は cgroup、macOS は
  // 開発者向けプロセスグループ）で起動したワーカーにだけ存在する。そこでは不完全な要求に
  // 'managed_extension_command_refused'（409）を返し、従来のワーカーではルート自体が無い（404）。
  'admits extension command control through the negotiated strict worker gate',
  async () => {
    const mountRoot = workspace();
    const cacheDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'review-extension-route-'),
    );
    onTestFinished(() =>
      fs.rmSync(cacheDirectory, { recursive: true, force: true }),
    );
    const origin = await startWorker({
      ...BOOT,
      mountRoot,
      capabilityDigest:
        process.platform === 'linux'
          ? MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST
          : MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
      managedExtensions: {
        enabled: true,
        mode:
          process.platform === 'linux'
            ? 'linux-cgroup'
            : 'developer-process-group',
        cacheDirectory,
        ...(process.platform === 'linux'
          ? { cgroupRoot: path.join(cacheDirectory, 'cgroup') }
          : {}),
      },
    });
    const observations = [];
    for (const action of ['execute', 'status', 'cancel']) {
      const response = await post(
        origin,
        '/internal/managed-runtime/v3/extensions/commands',
        {
          protocolVersion: 1,
          runtimeSessionId: 'test-runtime-session',
          operation: { kind: 'extension-command', action },
        },
      );
      observations.push({
        action,
        status: response.status,
        body: await response.text(),
      });
    }
    for (const entry of observations) {
      expect(entry.status).toBe(409);
      expect(JSON.parse(entry.body)).toEqual({
        code: 'managed_extension_command_refused',
      });
    }
    const legacy = await startWorker({ ...BOOT, mountRoot });
    expect(
      (
        await post(
          legacy,
          '/internal/managed-runtime/v3/extensions/commands',
          {},
        )
      ).status,
    ).toBe(404);
  },
);
