/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-provider-worker.ts（ワーカープロセス側で provider-control
// ルートを受け、セッションごとに core の Config / ManagedToolRuntime を生成してツールの準備・確認・実行・状態取得・
// キャンセル・ファイル履歴操作を行う ManagedRuntimeProviderWorker）の結合テスト。
// 大きく 3 つの describe に分かれる:
//   1. 'Managed Runtime provider admission seal': ワーカー退役（retirement）のため ManagedToolExecutor の
//      受付（admission）を封印（sealAdmission）したとき、新規作業は拒否しつつ既存呼び出しの観測・解放は続けられること。
//      HTTP を介さず provider.control() を直接呼ぶ。
//   2. 'Managed Runtime provider worker': startManagedRuntimeAttestationWorker() で実際の HTTP サーバーを起動し、
//      fetch でルートを叩く結合テスト。ツール 4 種（read_file / write_file / edit / run_shell_command）の実行、
//      メディア（画像・PDF）、識別情報の衝突検出、ワークスペース外アクセスの防止、release/retire のライフサイクル等。
//      後半には managed-context（ストレージをマウントしコンテキストをインストール/アクティベートする v2 ブート）での
//      動作や、release 済みセッションの退役（retire）・墓標化のテストも含む。
//   3. 'Managed Runtime provider release deadline': release が期限を過ぎて詰まった場合の放棄と再試行。
// 関連ファイル: managed-runtime-provider-protocol.ts（形式検証）、managed-runtime-tool-executor.ts（受付制御）、
// managed-runtime-attestation-worker.ts（ワーカー起動）、packages/core/src/tools/managed-tool-runtime.ts（ツール実行の本体）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { FileHistoryService } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  getSessionModel,
  getSessionModelIdentity,
  getSessionProjectDir,
  registerSessionModel,
  registerSessionProjectDir,
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import type {
  ManagedToolCallIdentity,
  ManagedToolInvocationReference,
  ManagedToolPrepareResponse,
} from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  ManagedToolFileHistory,
  type ManagedToolFileHistoryState,
} from '@qwen-code/qwen-code-core/tools/managed-tool-file-history.js';
import {
  ManagedToolRuntime,
  type ManagedToolInvocationStatus,
} from '@qwen-code/qwen-code-core/tools/managed-tool-runtime.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';
import {
  MANAGED_RUNTIME_PROVIDER_PROTOCOL,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  MANAGED_WORKSPACE_CONTEXT_FILE_CHARS,
  managedRuntimeProviderLimit,
  MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES,
  type ManagedRuntimeProviderSession,
} from './managed-runtime-provider-protocol.js';
import { MANAGED_CONTEXT_PROTOCOL } from './managed-context-envelope.js';
import { ManagedContextMount } from './managed-context-worker.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { ManagedRuntimeProviderWorker } from './managed-runtime-provider-worker.js';
import {
  ManagedToolExecutor,
  ManagedToolUnavailableError,
} from './managed-runtime-tool-executor.js';

// 【補足】vi.hoisted() で作ったモック関数は、vi.mock() のファクトリ（ファイル先頭へ巻き上げられて
// import より先に実行される）からも参照できる。ここでは 'MANAGED_RUNTIME_PROVIDER' タグのデバッグロガーの
// warn だけを差し替え、ワーカーが出す警告（セッション退役に関するもの等）をテストから検査できるようにする。
// それ以外のロガーは本物（importOriginal で取得した実装）をそのまま使う。
const retirementWarning = vi.hoisted(() => vi.fn());

vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
      >();
    return {
      ...actual,
      createDebugLogger: (tag?: string) => {
        const logger = actual.createDebugLogger(tag);
        return tag === 'MANAGED_RUNTIME_PROVIDER'
          ? { ...logger, warn: retirementWarning }
          : logger;
      },
    };
  },
);

// 【補足】テスト共通の定数。
//   - SESSION: リクエストのセッションエンベロープ（ハーネス側とランタイム側で別 ID）
//   - BOOT: ワーカー起動時にブローカーから渡されるブート情報（テナント、ワークスペース、リース ID / エポック、認証トークン等）
//   - HEADERS: 正しい認証（Bearer トークン）とリースのフェンシング（lease-id / epoch）を含むリクエストヘッダー。
//     エポックが古い／違うリクエストを拒否するのがフェンシング（fencing）で、古いブローカーからの操作を防ぐ。
const SESSION: ManagedRuntimeProviderSession = {
  harnessSessionId: '550e8400-e29b-41d4-a716-446655440001',
  runtimeSessionId: '550e8400-e29b-41d4-a716-446655440002',
  turnKind: 'bootstrap',
};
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
const HEADERS = {
  authorization: 'Bearer fixture-token',
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': 'lease-01',
  'x-qwen-managed-lease-epoch': '4',
};

// 【補足】受付封印（admission seal）のテスト群。ワーカーを退役させる際、ManagedToolExecutor.sealAdmission() で
// 新規作業の受付を閉じ、getDrainObservation() で「まだ残っている作業（pendingInvocations）」や
// 「安全に退役できない理由（blockers）」を観測する。プロバイダーを一度でも使ったワーカーは
// 'provider_lifecycle_unqualified' がブロッカーとして残る（＝自動的な安全退役の対象外）ことも確認する。
describe('Managed Runtime provider admission seal', () => {
  let workspace: string;
  let executor: ManagedToolExecutor;
  let provider: ManagedRuntimeProviderWorker;
  const retirementId = '550e8400-e29b-41d4-a716-446655440000';

  // 【補足】一時ディレクトリをワークスペースにし、グローバル設定ディレクトリ（~/.qwen）もその配下に差し替えて
  // 実環境を汚さないようにする。executor と provider は相互参照（attachProvider）させ、
  // コンテキスト解決関数は常に「このワークスペース・事前承認済み（preapproved）」を返す。
  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-provider-seal-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(workspace, 'global'),
    );
    executor = new ManagedToolExecutor(async () => undefined);
    provider = new ManagedRuntimeProviderWorker(executor, async () => ({
      directory: workspace,
      workspaceRoot: workspace,
      preapproved: true,
    }));
    executor.attachProvider(provider);
  });
  afterEach(async () => {
    await executor.close();
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  // 【補足】acquire のコンテキスト解決（非同期）の途中で受付が封印された場合、解決が再開しても
  // ランタイムを生成せず ManagedToolUnavailableError で拒否することを確認する。
  // enter/resume は Promise の resolve を外に取り出した「手動ゲート」で、非同期処理を任意の地点で止めて
  // 競合状態（race）を再現する定番テクニック。`let x!: T` の `!` は「後で必ず代入される」ことを TypeScript に伝える
  // 明確な代入アサーション（definite assignment assertion）。
  it('refuses a pending acquire after the original context lookup resumes', async () => {
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    provider = new ManagedRuntimeProviderWorker(executor, async () => {
      enter();
      await gate;
      return {
        directory: workspace,
        workspaceRoot: workspace,
        preapproved: true,
      };
    });
    executor.attachProvider(provider);
    const manifest = vi.spyOn(ManagedToolRuntime.prototype, 'manifest');
    const request = provider.control(SESSION, { kind: 'acquire' });
    const refusal = request.catch((error: unknown) => error);
    await entered;
    executor.sealAdmission(retirementId);
    expect(
      executor.getDrainObservation(retirementId).pendingInvocations,
    ).toBeGreaterThan(0);
    resume();
    expect(await refusal).toBeInstanceOf(ManagedToolUnavailableError);
    expect(manifest).not.toHaveBeenCalled();
    expect(getSessionModel(SESSION.runtimeSessionId)).toBeUndefined();
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'provider_lifecycle_unqualified',
    );
    await expect(
      provider.control(
        { ...SESSION, runtimeSessionId: 'fresh-provider' },
        { kind: 'acquire' },
      ),
    ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
  });

  // 【補足】封印後も、既存セッションの「観測・後始末」系操作（manifest / status / cancel / history / release）は
  // 使え続ける一方、新しい作業（checkpoint、新規 prepare）は ManagedToolUnavailableError で拒否されることを確認する。
  // release してもブロッカー 'provider_lifecycle_unqualified' は消えず、close 後の作業状態は 'BLOCKED' のまま。
  it('preserves original manifest, status, cancellation, history and release without clearing blockers', async () => {
    fs.writeFileSync(path.join(workspace, 'input.txt'), 'provider bytes');
    await provider.control(SESSION, { kind: 'acquire' });
    const manifest = (await provider.control(SESSION, {
      kind: 'manifest',
    })) as ReturnType<ManagedToolRuntime['manifest']>;
    const identity: ManagedToolCallIdentity = {
      sessionId: SESSION.runtimeSessionId,
      promptId: 'turn-a',
      callId: 'call-a',
      capabilityDigest: manifest.capabilityDigest,
      policyRevision: manifest.policyRevision,
    };
    await provider.control(SESSION, {
      kind: 'bind-history',
      binding: {
        ownerSessionId: SESSION.harnessSessionId,
        ownerRuntimeSessionId: SESSION.runtimeSessionId,
        executionCwd: workspace,
        snapshots: [],
      },
    });
    await provider.control(SESSION, { kind: 'begin-turn', identity });
    const prepared = (await provider.control(SESSION, {
      kind: 'prepare',
      identity,
      toolName: 'read_file',
      input: { file_path: path.join(workspace, 'input.txt') },
    })) as ManagedToolPrepareResponse;
    const original = reference(prepared);
    await provider.control(SESSION, { kind: 'preflight', reference: original });
    await provider.control(SESSION, { kind: 'execute', reference: original });
    executor.sealAdmission(retirementId);
    expect(await provider.control(SESSION, { kind: 'manifest' })).toEqual(
      manifest,
    );
    expect(
      await provider.control(SESSION, { kind: 'status', reference: original }),
    ).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(
      await provider.control(SESSION, { kind: 'cancel', reference: original }),
    ).toMatchObject({ state: 'settled' });
    expect(await provider.control(SESSION, { kind: 'history' })).toMatchObject({
      ownerSessionId: SESSION.harnessSessionId,
    });
    await expect(
      provider.control(SESSION, { kind: 'checkpoint', promptId: 'fresh-turn' }),
    ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    await expect(
      provider.control(SESSION, {
        kind: 'prepare',
        identity: { ...identity, callId: 'fresh-call' },
        toolName: 'read_file',
        input: { file_path: path.join(workspace, 'input.txt') },
      }),
    ).rejects.toBeInstanceOf(ManagedToolUnavailableError);
    expect(await provider.control(SESSION, { kind: 'release' })).toBe(true);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'provider_lifecycle_unqualified',
    );
    await executor.close();
    expect(executor.getDrainObservation(retirementId).workState).toBe(
      'BLOCKED',
    );
  });

  // 【補足】checkpoint（ファイル履歴のスナップショット作成）の処理中に execute が来ると、execute は
  // checkpoint の完了を待つ（同じセッション内で直列化される）。その待機中に封印された場合（sealed=true）は
  // 実行されずに 'not_started' として確定し、封印されなければ（false）普通に 'success' になることを確認する。
  // いずれの場合も、待ち中の呼び出しが残らず（pendingInvocations=0）、status / cancel / release が正常に動く。
  // makeSnapshot と execute をスパイで包み、本物の処理を呼びつつ途中で止める／到達を通知している。
  it.each([false, true])(
    'settles execution queued behind a checkpoint when admission sealed=%s',
    async (sealed) => {
      fs.writeFileSync(path.join(workspace, 'input.txt'), 'provider bytes');
      await provider.control(SESSION, { kind: 'acquire' });
      const manifest = (await provider.control(SESSION, {
        kind: 'manifest',
      })) as ReturnType<ManagedToolRuntime['manifest']>;
      const identity: ManagedToolCallIdentity = {
        sessionId: SESSION.runtimeSessionId,
        promptId: 'turn-a',
        callId: 'call-a',
        capabilityDigest: manifest.capabilityDigest,
        policyRevision: manifest.policyRevision,
      };
      await provider.control(SESSION, {
        kind: 'bind-history',
        binding: {
          ownerSessionId: SESSION.harnessSessionId,
          ownerRuntimeSessionId: SESSION.runtimeSessionId,
          executionCwd: workspace,
          snapshots: [],
        },
      });
      await provider.control(SESSION, { kind: 'begin-turn', identity });
      let enterCheckpoint!: () => void;
      let enterExecute!: () => void;
      let resume!: () => void;
      const checkpointEntered = new Promise<void>((resolve) => {
        enterCheckpoint = resolve;
      });
      const executeEntered = new Promise<void>((resolve) => {
        enterExecute = resolve;
      });
      const held = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const makeSnapshot = FileHistoryService.prototype.makeSnapshot;
      vi.spyOn(FileHistoryService.prototype, 'makeSnapshot').mockImplementation(
        async function (this: FileHistoryService, promptId) {
          if (promptId === 'held-turn') {
            enterCheckpoint();
            await held;
          }
          return makeSnapshot.call(this, promptId);
        },
      );
      const execute = ManagedToolRuntime.prototype.execute;
      vi.spyOn(ManagedToolRuntime.prototype, 'execute').mockImplementation(
        function (this: ManagedToolRuntime, ref) {
          const pending = execute.call(this, ref);
          enterExecute();
          return pending;
        },
      );
      const checkpoint = provider.control(SESSION, {
        kind: 'checkpoint',
        promptId: 'held-turn',
      });
      try {
        await checkpointEntered;
        const prepared = (await provider.control(SESSION, {
          kind: 'prepare',
          identity,
          toolName: 'read_file',
          input: { file_path: path.join(workspace, 'input.txt') },
        })) as ManagedToolPrepareResponse;
        const ref = reference(prepared);
        await provider.control(SESSION, { kind: 'preflight', reference: ref });
        const pending = provider.control(SESSION, {
          kind: 'execute',
          reference: ref,
        });
        const outcome = pending.catch((error: unknown) => error);
        await executeEntered;
        expect(
          await provider.control(SESSION, { kind: 'status', reference: ref }),
        ).toMatchObject({ state: 'executing' });
        if (sealed) executor.sealAdmission(retirementId);
        resume();
        await checkpoint;
        if (sealed)
          expect(await outcome).toBeInstanceOf(ManagedToolUnavailableError);
        else
          expect(await outcome).toMatchObject({ executionStatus: 'success' });
        expect(
          await provider.control(SESSION, { kind: 'status', reference: ref }),
        ).toMatchObject({
          state: 'settled',
          result: { executionStatus: sealed ? 'not_started' : 'success' },
        });
        expect(provider.getDrainInspection().pendingInvocations).toBe(0);
        expect(provider.hasActiveSession(SESSION.runtimeSessionId)).toBe(false);
        expect(
          await provider.control(SESSION, { kind: 'cancel', reference: ref }),
        ).toMatchObject({ state: 'settled' });
        await expect(
          provider.control(SESSION, { kind: 'release' }),
        ).resolves.toBe(true);
      } finally {
        resume();
        await checkpoint;
      }
    },
  );

  // 【補足】begin-turn でもコンテキスト解決の後で受付状態を再確認し、その間に封印されていれば
  // ManagedToolRuntime.beginTurn() を呼ばずに拒否することを確認する（acquire のテストと同じ競合パターン）。
  // parked フラグで、acquire 時は止めず begin-turn の時だけゲートで止めている。
  it('rechecks admission after the context lookup before beginning a new turn', async () => {
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let parked = false;
    provider = new ManagedRuntimeProviderWorker(executor, async () => {
      if (parked) {
        enter();
        await gate;
      }
      return {
        directory: workspace,
        workspaceRoot: workspace,
        preapproved: true,
      };
    });
    executor.attachProvider(provider);
    await provider.control(SESSION, { kind: 'acquire' });
    const manifest = (await provider.control(SESSION, {
      kind: 'manifest',
    })) as ReturnType<ManagedToolRuntime['manifest']>;
    const identity: ManagedToolCallIdentity = {
      sessionId: SESSION.runtimeSessionId,
      promptId: 'turn-a',
      callId: 'call-a',
      capabilityDigest: manifest.capabilityDigest,
      policyRevision: manifest.policyRevision,
    };
    const begin = vi.spyOn(ManagedToolRuntime.prototype, 'beginTurn');
    parked = true;
    const request = provider.control(SESSION, { kind: 'begin-turn', identity });
    const refusal = request.catch((error: unknown) => error);
    await entered;
    executor.sealAdmission(retirementId);
    resume();
    expect(await refusal).toBeInstanceOf(ManagedToolUnavailableError);
    expect(begin).not.toHaveBeenCalled();
    expect(executor.getDrainObservation(retirementId).pendingInvocations).toBe(
      0,
    );
  });
});

// 【補足】prepare の応答から、後続操作（preflight / confirm / execute / status / cancel）に渡す
// 呼び出し参照（reference）のフィールドだけを分割代入で取り出すヘルパー。
// 応答には description などの余分なフィールドもあり、そのまま渡すとプロトコル検証（未知キー拒否）で弾かれる。
function reference(
  prepared: ManagedToolPrepareResponse,
): ManagedToolInvocationReference {
  const {
    sessionId,
    promptId,
    callId,
    capabilityDigest,
    policyRevision,
    invocationId,
    argsDigest,
  } = prepared;
  return {
    sessionId,
    promptId,
    callId,
    capabilityDigest,
    policyRevision,
    invocationId,
    argsDigest,
  };
}

// 【補足】テスト用の最小限の正当な PDF（1 ページ、テキスト 1 行）をメモリ上で組み立てる。
// PDF は各オブジェクトのバイトオフセットを末尾の相互参照表（xref）に書く必要があるため、
// オブジェクトを追記しながら offsets を記録し、最後に xref / trailer / startxref を付けている。
function providerPdf(): Buffer {
  const stream = 'BT /F1 12 Tf 20 100 Td (Provider media fixture) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  const offsets: number[] = [];
  let pdf = '%PDF-1.4\n';
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n`;
  pdf += offsets
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

// 【補足】実際の HTTP ワーカーを起動して provider-control ルートを end-to-end で検証するテスト群。
// workspace（作業ディレクトリ、realpath 済み）と storage（グローバル設定の差し替え先で、ワークスペース「外」の
// ディレクトリとしても使う）を毎回新規作成する。
describe('Managed Runtime provider worker', () => {
  let workspace: string;
  let storage: string;
  let worker: ManagedRuntimeAttestationWorkerHandle;
  let identity: ManagedToolCallIdentity;
  /** Releases of held calls, opened before the worker closes. （ワーカーを閉じる前に開放する、保留中の呼び出しの解放関数） */
  const holds: Array<() => void> = [];

  beforeEach(async () => {
    retirementWarning.mockClear();
    workspace = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-provider-')),
    );
    storage = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-provider-storage-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(storage);
    fs.writeFileSync(path.join(workspace, 'input.txt'), 'original content\n');
    worker = await startManagedRuntimeAttestationWorker({
      ...BOOT,
      workspaceCwd: workspace,
    });
  });
  afterEach(async () => {
    // A test that failed while holding a call must not hold up the close.
    // 呼び出しを保留したまま失敗したテストが、ワーカーの close を詰まらせてはならない。
    for (const release of holds.splice(0)) release();
    await worker?.close();
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(storage, { recursive: true, force: true });
  });

  // 【補足】テスト用ヘルパー群:
  //   - post(): エンベロープを組み立てて provider-control ルートへ POST し、生の Response を返す（エラー応答の検査用）
  //   - control(): post() して 200・no-store・エンベロープの一致を確認し、result 部分だけを返す（正常系用）
  //   - binding(): このワークスペースに結び付ける空のファイル履歴バインド情報
  //   - acquire(): ランタイム確保 → manifest 取得（ツール 4 種の確認）→ identity の組み立て
  //   - begin(): acquire → bind-history → begin-turn までを済ませ、ツールを呼べる状態にする
  //   - prepare() / execute(): ツール呼び出しの準備、preflight（事前フック等）→ 実行
  function post(operation: unknown, session = SESSION, headers = HEADERS) {
    return fetch(`${worker.ready.url}${MANAGED_RUNTIME_PROVIDER_ROUTE.path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        protocolVersion: 1,
        providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
        session,
        operation,
      }),
    });
  }
  async function control<T = unknown>(
    operation: unknown,
    session = SESSION,
  ): Promise<T> {
    const response = await post(operation, session);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).toMatchObject({
      protocolVersion: 1,
      providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
      session,
    });
    return body.result as T;
  }
  function binding() {
    return {
      ownerSessionId: SESSION.harnessSessionId,
      ownerRuntimeSessionId: SESSION.runtimeSessionId,
      executionCwd: workspace,
      snapshots: [],
    };
  }
  async function acquire() {
    expect(await control({ kind: 'acquire' })).toBe(true);
    const manifest = await control<{
      capabilityDigest: string;
      policyRevision: string;
      tools: Array<{ name: string }>;
    }>({ kind: 'manifest' });
    expect(manifest.tools.map((tool) => tool.name)).toEqual([
      'read_file',
      'write_file',
      'edit',
      'run_shell_command',
    ]);
    identity = {
      sessionId: SESSION.runtimeSessionId,
      promptId: 'prompt-1',
      callId: 'call-1',
      capabilityDigest: manifest.capabilityDigest,
      policyRevision: manifest.policyRevision,
    };
  }
  async function begin() {
    await acquire();
    await control({ kind: 'bind-history', binding: binding() });
    await control({ kind: 'begin-turn', identity });
  }
  async function prepare(
    toolName: string,
    input: Record<string, unknown>,
    callId = 'call-1',
  ) {
    return control<ManagedToolPrepareResponse>({
      kind: 'prepare',
      identity: { ...identity, callId },
      toolName,
      input,
    });
  }
  async function execute<T = unknown>(
    ref: ManagedToolInvocationReference,
  ): Promise<T> {
    await control({ kind: 'preflight', reference: ref });
    return control<T>({ kind: 'execute', reference: ref });
  }

  // 【補足】画像の読み込みは「呼び出しごと」の mediaContext（モデルが画像入力に対応するか）で決まることを確認する。
  //   - image=true の呼び出しは inlineData（base64 の GIF）を返し、false / 未指定は 'Unsupported image file'
  //   - Omni（マルチモーダル）のアップロード処理（loadOmniMediaReader）は実行ワーカーでは使わない（呼ばれたら失敗するモック）
  //   - 確定後にファイルを書き換えても、同じ参照の execute / status / cancel は最初の結果をそのまま返す（再実行しない）
  it('delivers invocation-local images without inheriting Omni uploads or later file bytes', async () => {
    vi.stubEnv('QWEN_CODE_ENABLE_OMNI', '1');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const upload = vi
      .spyOn(Config.prototype, 'loadOmniMediaReader')
      .mockRejectedValue(
        new Error('Execution worker must not load the upload pipeline.'),
      );
    const data = 'R0lGODlhAQABAIAAAP8AAP///yH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
    const file = path.join(workspace, 'pixel.gif');
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    await begin();
    const prepareImage = (callId: string, enabled?: boolean) =>
      control<ManagedToolPrepareResponse>({
        kind: 'prepare',
        identity: { ...identity, callId },
        toolName: 'read_file',
        input: { file_path: file },
        ...(enabled === undefined
          ? {}
          : { mediaContext: { inputModalities: { image: enabled } } }),
      });
    const [enabled, disabled, missing] = await Promise.all([
      prepareImage('image-enabled', true),
      prepareImage('image-disabled', false),
      prepareImage('image-missing'),
    ]);
    type Execution = {
      executionStatus: string;
      result: { llmContent: unknown; returnDisplay: unknown };
    };
    const first = await execute<Execution>(reference(enabled));
    expect(first.executionStatus).toBe('success');
    expect(first.result.llmContent).toMatchObject({
      inlineData: { mimeType: 'image/gif', data },
    });
    for (const prepared of [disabled, missing]) {
      const answer = await execute<Execution>(reference(prepared));
      expect(answer.executionStatus).toBe('success');
      expect(answer.result.llmContent).toContain('Unsupported image file');
    }
    fs.writeFileSync(file, 'changed after settlement');
    const ref = reference(enabled);
    expect(await control({ kind: 'execute', reference: ref })).toEqual(first);
    for (const kind of ['status', 'cancel']) {
      expect(await control({ kind, reference: ref })).toMatchObject({
        state: 'settled',
        result: first,
      });
    }
    expect(upload).not.toHaveBeenCalled();
    expect(await control({ kind: 'release' })).toBe(true);
  });

  // 【補足】mediaContext で pdf=true なら PDF をそのままのバイト列（base64 の inlineData）で返し、
  // インラインメディア上限（MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES）を超える PDF はプロトコルエラーではなく
  // ツールのエラー（file_too_large）として確定させることを確認する。確定した結果は status でも同じものが返る。
  it('delivers native PDF bytes and settles an oversized PDF as a tool error', async () => {
    const file = path.join(workspace, 'document.pdf');
    const pdf = providerPdf();
    fs.writeFileSync(file, pdf);
    await begin();
    const preparePdf = (callId: string) =>
      control<ManagedToolPrepareResponse>({
        kind: 'prepare',
        identity: { ...identity, callId },
        toolName: 'read_file',
        input: { file_path: file },
        mediaContext: { inputModalities: { pdf: true } },
      });
    const ref = reference(await preparePdf('native-pdf'));
    const answer = await execute(ref);
    expect(answer).toMatchObject({
      executionStatus: 'success',
      result: {
        llmContent: {
          inlineData: {
            mimeType: 'application/pdf',
            data: pdf.toString('base64'),
          },
        },
      },
    });
    fs.appendFileSync(
      file,
      Buffer.alloc(MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES),
    );
    const large = reference(await preparePdf('large-pdf'));
    const refused = await execute(large);
    expect(refused).toMatchObject({
      executionStatus: 'error',
      result: { error: { type: 'file_too_large' } },
    });
    expect(await control({ kind: 'status', reference: large })).toMatchObject({
      state: 'settled',
      result: refused,
    });
    expect(await control({ kind: 'release' })).toBe(true);
  });

  // 【補足】2 つのセッションが同じ画像ファイルを同時に（Promise.all）準備・実行しても、
  // 片方の mediaContext（image=true）がもう片方（image=false）に漏れないこと＝セッション間の分離を確認する。
  // 【推測】セッションモデルなどを sessionIdContext（AsyncLocalStorage）で管理しているため、並行実行時の取り違えを検出する狙い。
  it('isolates media capabilities across concurrently prepared and executed Sessions', async () => {
    const data = 'R0lGODlhAQABAIAAAP8AAP///yH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
    const file = path.join(workspace, 'shared.gif');
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    await begin();
    const second: ManagedRuntimeProviderSession = {
      harnessSessionId: '550e8400-e29b-41d4-a716-446655440011',
      runtimeSessionId: '550e8400-e29b-41d4-a716-446655440012',
      turnKind: 'bootstrap',
    };
    await control({ kind: 'acquire' }, second);
    const manifest = await control<{
      capabilityDigest: string;
      policyRevision: string;
    }>({ kind: 'manifest' }, second);
    const otherIdentity = {
      ...identity,
      sessionId: second.runtimeSessionId,
      capabilityDigest: manifest.capabilityDigest,
      policyRevision: manifest.policyRevision,
    };
    await control(
      {
        kind: 'bind-history',
        binding: {
          ...binding(),
          ownerSessionId: second.harnessSessionId,
          ownerRuntimeSessionId: second.runtimeSessionId,
        },
      },
      second,
    );
    await control({ kind: 'begin-turn', identity: otherIdentity }, second);
    const prepareFor = (
      session: ManagedRuntimeProviderSession,
      call: ManagedToolCallIdentity,
      image: boolean,
    ) =>
      control<ManagedToolPrepareResponse>(
        {
          kind: 'prepare',
          identity: call,
          toolName: 'read_file',
          input: { file_path: file },
          mediaContext: { inputModalities: { image } },
        },
        session,
      );
    const [enabled, disabled] = await Promise.all([
      prepareFor(SESSION, identity, true),
      prepareFor(second, otherIdentity, false),
    ]);
    const executeFor = async (
      session: ManagedRuntimeProviderSession,
      prepared: ManagedToolPrepareResponse,
    ) => {
      const ref = reference(prepared);
      await control({ kind: 'preflight', reference: ref }, session);
      return control<{
        executionStatus: string;
        result: { llmContent: unknown };
      }>({ kind: 'execute', reference: ref }, session);
    };
    const [first, other] = await Promise.all([
      executeFor(SESSION, enabled),
      executeFor(second, disabled),
    ]);
    expect(first.executionStatus).toBe('success');
    expect(first.result.llmContent).toMatchObject({
      inlineData: { mimeType: 'image/gif', data },
    });
    expect(other.executionStatus).toBe('success');
    expect(other.result.llmContent).toContain('Unsupported image file');
    expect(await control({ kind: 'release' })).toBe(true);
    expect(await control({ kind: 'release' }, second)).toBe(true);
  });

  it.each([
    ['audio', 'mp3'],
    ['video', 'mp4'],
  ])(
    'does not enable %s from a multimodal provider context',
    async (modality, extension) => {
      // 【補足】mediaContext で audio / video を true にしても、プロバイダー経由では音声・動画の読み込みは
      // 有効にならず 'Unsupported audio/video file' になることを確認する（対応するのは画像と PDF のみ）。
      const file = path.join(workspace, `clip.${extension}`);
      fs.writeFileSync(
        file,
        Buffer.from('ID3\u0000\u0000\u0000\u0000\u0000\u0000\u0000'),
      );
      await begin();
      const prepared = await control<ManagedToolPrepareResponse>({
        kind: 'prepare',
        identity,
        toolName: 'read_file',
        input: { file_path: file },
        mediaContext: {
          inputModalities: { image: true, pdf: true, audio: true, video: true },
        },
      });
      const answer = await execute<{
        executionStatus: string;
        result: { llmContent: unknown };
      }>(reference(prepared));
      expect(answer.executionStatus).toBe('success');
      expect(answer.result.llmContent).toContain(
        `Unsupported ${modality} file`,
      );
      expect(await control({ kind: 'release' })).toBe(true);
    },
  );

  // 【補足】ツール入力の誤り（相対パス、存在しないツール）は 400 'managed_runtime_tool_invalid'、
  // サイズ超過はプロトコル層の 400 'managed_runtime_provider_invalid' と、識別情報の衝突（409）とは別のエラーになる。
  // 失敗した prepare は記録（ジャーナル）されないので、同じ callId で正しい入力を渡せば準備し直せることも確認する。
  // prepare しただけではファイルは作られない（実行は execute まで起きない）。
  it('reports input errors separately from identity conflicts and permits corrected preparation', async () => {
    await begin();
    for (const [toolName, input, reason] of [
      [
        'write_file',
        { file_path: 'relative.txt', content: 'value' },
        'File path must be absolute',
      ],
      ['missing_tool', {}, 'Managed Runtime tool is unavailable.'],
    ] as const) {
      const response = await post({
        kind: 'prepare',
        identity,
        toolName,
        input,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        code: 'managed_runtime_tool_invalid',
        error: expect.stringContaining(reason),
      });
    }
    const oversized = await post({
      kind: 'prepare',
      identity,
      toolName: 'write_file',
      input: {
        file_path: path.join(workspace, 'output.txt'),
        content: 'x'.repeat(256 * 1024),
      },
    });
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toMatchObject({
      code: 'managed_runtime_provider_invalid',
    });
    await prepare('write_file', {
      file_path: path.join(workspace, 'output.txt'),
      content: 'value',
    });
    expect(fs.existsSync(path.join(workspace, 'output.txt'))).toBe(false);
  });

  // 【補足】許可された 4 ツールを本物の承認フローで一通り実行するシナリオテスト。
  //   1. read_file: そのまま実行できる
  //   2. write_file: defaultPermission が 'ask'（要確認）。confirmation で編集内容を取得 → confirm(ProceedOnce)。
  //      同じ confirm の再送は冪等（null）だが、違う結果（Cancel）や preflight 前の execute は 409
  //   3. edit: 同様に確認してから実行 / 4. run_shell_command: 実行して出力を確認
  //   5. history / checkpoint: 書き込んだファイルがスナップショットに記録され、checkpoint でリビジョンが進む
  //   6. release は冪等（2 回目も true）。release 後も status / cancel は観測でき、acquire / manifest は 409
  it('executes the four admitted tools with real approval, preflight and file history', async () => {
    await begin();
    const read = reference(
      await prepare('read_file', {
        file_path: path.join(workspace, 'input.txt'),
      }),
    );
    const readResult = await execute<{ result?: unknown }>(read);
    expect(readResult).toMatchObject({ executionStatus: 'success' });
    expect(JSON.stringify(readResult.result)).toContain('original content');
    const output = path.join(workspace, 'output.txt');
    const prepared = await prepare(
      'write_file',
      { file_path: output, content: 'new contents\n' },
      'write',
    );
    expect(prepared.defaultPermission).toBe('ask');
    const write = reference(prepared);
    expect(fs.existsSync(output)).toBe(false);
    expect(
      await control({ kind: 'confirmation', reference: write }),
    ).toMatchObject({ type: 'edit', newContent: 'new contents\n' });
    const decision = {
      kind: 'confirm',
      reference: write,
      outcome: ToolConfirmationOutcome.ProceedOnce,
    };
    expect(await control(decision)).toBeNull();
    expect(await control(decision)).toBeNull();
    expect(
      (await post({ ...decision, outcome: ToolConfirmationOutcome.Cancel }))
        .status,
    ).toBe(409);
    expect((await post({ kind: 'execute', reference: write })).status).toBe(
      409,
    );
    expect(await execute(write)).toMatchObject({ executionStatus: 'success' });
    expect(fs.readFileSync(output, 'utf8')).toBe('new contents\n');
    const edit = reference(
      await prepare(
        'edit',
        { file_path: output, old_string: 'new', new_string: 'edited' },
        'edit',
      ),
    );
    await control({ kind: 'confirmation', reference: edit });
    await control({
      kind: 'confirm',
      reference: edit,
      outcome: ToolConfirmationOutcome.ProceedOnce,
    });
    expect(await execute(edit)).toMatchObject({ executionStatus: 'success' });
    expect(fs.readFileSync(output, 'utf8')).toBe('edited contents\n');
    const shell = reference(
      await prepare(
        'run_shell_command',
        { command: 'printf provider-shell' },
        'shell',
      ),
    );
    const shellResult = await execute<{ result?: unknown }>(shell);
    expect(shellResult).toMatchObject({ executionStatus: 'success' });
    expect(JSON.stringify(shellResult.result)).toContain('provider-shell');
    const snapshot = await control<ManagedToolFileHistoryState>({
      kind: 'history',
    });
    expect(snapshot.ownerSessionId).toBe(SESSION.harnessSessionId);
    expect(
      snapshot.snapshots[0].trackedFileBackups['output.txt'],
    ).toMatchObject({ backupFileName: null, version: 1 });
    const checkpoint = await control<ManagedToolFileHistoryState>({
      kind: 'checkpoint',
      promptId: 'prompt-2',
    });
    expect(checkpoint.revision).toBeGreaterThan(snapshot.revision);
    expect(checkpoint.snapshots.map((item) => item.promptId)).toEqual([
      'prompt-1',
      'prompt-2',
    ]);
    expect(await control({ kind: 'release' })).toBe(true);
    expect(await control({ kind: 'release' })).toBe(true);
    expect(await control({ kind: 'status', reference: shell })).toMatchObject({
      state: 'settled',
      cancelRequested: false,
    });
    expect(await control({ kind: 'cancel', reference: shell })).toMatchObject({
      state: 'settled',
      cancelRequested: false,
    });
    expect((await post({ kind: 'acquire' })).status).toBe(409);
    expect((await post({ kind: 'manifest' })).status).toBe(409);
  });

  // 【補足】PreToolUse フック（ツール実行前に呼ばれるユーザー定義フック）が updatedInput で入力を
  // 書き換えようとした場合、プロバイダー経由ではサポートされないため preflight が 'denied' で拒否し、
  // 元の入力・書き換え後の入力のどちらも実行しない（どちらのファイルも作られない）ことを確認する。
  // 拒否結果は記録され、preflight の再送は同じ結果を返し（フックは 1 回しか呼ばれない）、confirm / execute は 409。
  it('refuses a PreToolUse replacement over HTTP without running either input', async () => {
    const original = path.join(workspace, 'original.txt');
    const replaced = path.join(workspace, 'replaced.txt');
    // A test MessageBus stands in for a deployed command hook.
    // テスト用の MessageBus が、実際に配置されたコマンドフックの代わりを務める。
    const request = vi.fn(async (hookRequest: { eventName: string }) => ({
      success: true,
      output:
        hookRequest.eventName === 'PreToolUse'
          ? {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                updatedInput: { file_path: replaced, content: 'B' },
              },
            }
          : {},
    }));
    vi.spyOn(Config.prototype, 'getDisableAllHooks').mockReturnValue(false);
    vi.spyOn(Config.prototype, 'getMessageBus').mockReturnValue({
      request,
    } as unknown as ReturnType<Config['getMessageBus']>);
    await begin();
    const ref = reference(
      await prepare('write_file', { file_path: original, content: 'A' }),
    );
    await control({ kind: 'confirmation', reference: ref });
    await control({
      kind: 'confirm',
      reference: ref,
      outcome: ToolConfirmationOutcome.ProceedOnce,
    });

    const refused = await control({ kind: 'preflight', reference: ref });
    expect(refused).toEqual({
      shouldProceed: false,
      blockType: 'denied',
      blockReason: expect.stringContaining('not supported'),
    });
    expect(await control({ kind: 'preflight', reference: ref })).toEqual(
      refused,
    );
    expect(
      (
        await post({
          kind: 'confirm',
          reference: ref,
          outcome: ToolConfirmationOutcome.ProceedOnce,
          phase: 'preflight',
        })
      ).status,
    ).toBe(409);
    expect((await post({ kind: 'execute', reference: ref })).status).toBe(409);
    expect(
      request.mock.calls.filter(
        ([hookRequest]) => hookRequest.eventName === 'PreToolUse',
      ),
    ).toHaveLength(1);
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.existsSync(replaced)).toBe(false);
  });

  // 【補足】識別情報のフェンシング（食い違いの拒否）を確認する。
  //   - 同じ runtimeSessionId で turnKind や harnessSessionId が違う acquire は 409
  //   - 同じ callId で入力を変えた prepare は 409（準備済み引数の改ざん防止）
  //   - 存在しない invocationId の status は { state: 'unknown' }、sessionId を差し替えた参照は 409
  //   - 旧プロトコル（/internal/managed-runtime/v2/execute）で準備済み呼び出しを生実行しようとしても 409
  //   - release すると、準備だけされた呼び出しは 'not_started' で確定し、ファイルは作られない
  it('fences Session identity, changed prepared input and legacy raw execution', async () => {
    await begin();
    expect(await control({ kind: 'acquire' })).toBe(true);
    expect(
      (
        await post(
          { kind: 'acquire' },
          { ...SESSION, turnKind: 'continuation' },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await post(
          { kind: 'acquire' },
          {
            ...SESSION,
            harnessSessionId: '550e8400-e29b-41d4-a716-4466554400ff',
          },
        )
      ).status,
    ).toBe(409);
    const prepared = await prepare('write_file', {
      file_path: path.join(workspace, 'never.txt'),
      content: 'first',
    });
    const ref = reference(prepared);
    expect(
      (
        await post({
          kind: 'prepare',
          identity,
          toolName: 'write_file',
          input: {
            file_path: path.join(workspace, 'never.txt'),
            content: 'second',
          },
        })
      ).status,
    ).toBe(409);
    expect(
      await control({
        kind: 'status',
        reference: { ...ref, invocationId: 'foreign' },
      }),
    ).toEqual({ state: 'unknown' });
    expect(
      (
        await post({
          kind: 'status',
          reference: { ...ref, sessionId: SESSION.harnessSessionId },
        })
      ).status,
    ).toBe(409);
    const legacy = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: {
            sessionId: ref.sessionId,
            promptId: ref.promptId,
            callId: ref.callId,
            argsDigest: ref.argsDigest,
          },
          toolName: 'write_file',
          input: {
            file_path: path.join(workspace, 'never.txt'),
            content: 'raw',
          },
        }),
      },
    );
    expect(legacy.status).toBe(409);
    expect((await post({ kind: 'release' })).status).toBe(200);
    expect(
      await control<ManagedToolInvocationStatus>({
        kind: 'status',
        reference: ref,
      }),
    ).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'not_started' },
    });
    expect(fs.existsSync(path.join(workspace, 'never.txt'))).toBe(false);
    await control({ kind: 'release' });
    expect(await control({ kind: 'cancel', reference: ref })).toMatchObject({
      state: 'settled',
    });
  });

  // 【補足】新しいターン（begin-turn で promptId が変わる）を始めると、前ターンの呼び出しは忘れられ、
  // status / cancel は 'unknown' を返し、execute は 409 で再実行（リプレイ）されない（ファイルは 'later' のまま）。
  // 一方、現在の呼び出しの argsDigest を偽造した参照は 'unknown' ではなく 409 で拒否される
  // （偽造を「知らない呼び出し」と区別する）。正しい参照の status は 'prepared'。
  it('reports forgotten invocations as unknown without accepting forged references or replaying work', async () => {
    await begin();
    const output = path.join(workspace, 'forgotten.txt');
    const old = reference(
      await prepare('write_file', { file_path: output, content: 'original' }),
    );
    expect(await execute(old)).toMatchObject({ executionStatus: 'success' });
    fs.writeFileSync(output, 'later');
    identity = { ...identity, promptId: 'prompt-2' };
    await control({ kind: 'begin-turn', identity });
    for (const kind of ['status', 'cancel']) {
      expect(await control({ kind, reference: old })).toEqual({
        state: 'unknown',
      });
    }
    expect((await post({ kind: 'execute', reference: old })).status).toBe(409);
    expect(fs.readFileSync(output, 'utf8')).toBe('later');
    const current = reference(
      await prepare('read_file', { file_path: output }),
    );
    for (const kind of ['status', 'cancel']) {
      const forged = await post({
        kind,
        reference: { ...current, argsDigest: '0'.repeat(64) },
      });
      expect(forged.status).toBe(409);
      expect(await forged.json()).toMatchObject({
        code: 'managed_runtime_provider_operation_failed',
      });
    }
    expect(await control({ kind: 'status', reference: current })).toMatchObject(
      {
        state: 'prepared',
        cancelRequested: false,
      },
    );
  });

  // 【補足】ファイル履歴のバインド（bind-history）に関する制約を確認する。
  //   - バインド前の begin-turn は 409
  //   - 実行ディレクトリ（executionCwd）がワークスペースと違う、所有ランタイム ID が違う、
  //     実行コンテキスト（executionContext）がワークスペース外を指す、のいずれも 409
  //   - 同一内容の再バインドは冪等（同じ結果）だが、ターン開始後に内容の違うバインドは 409（不変）
  //   - バックグラウンド実行のシェル（is_background: true）は終了を追跡できないため 409
  it('requires immutable history binding to its real directory before starting a turn', async () => {
    await acquire();
    const earlyBegin = await post({ kind: 'begin-turn', identity });
    expect(earlyBegin.status).toBe(409);
    expect(await earlyBegin.json()).toMatchObject({
      code: 'managed_runtime_provider_operation_failed',
    });
    expect(
      (
        await post({
          kind: 'bind-history',
          binding: { ...binding(), executionCwd: storage },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await post({
          kind: 'bind-history',
          binding: {
            ...binding(),
            ownerRuntimeSessionId: SESSION.harnessSessionId,
          },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await post({
          kind: 'bind-history',
          binding: {
            ...binding(),
            executionContext: {
              workspaceDirectories: [storage],
              memoryBaseDir: storage,
              lsToolEnabled: false,
              fileFilteringOptions: {
                respectGitIgnore: true,
                respectQwenIgnore: true,
                customIgnoreFiles: [],
              },
            },
          },
        })
      ).status,
    ).toBe(409);
    const initial = await control({ kind: 'bind-history', binding: binding() });
    expect(await control({ kind: 'bind-history', binding: binding() })).toEqual(
      initial,
    );
    await control({ kind: 'begin-turn', identity });
    expect(
      (
        await post({
          kind: 'bind-history',
          binding: {
            ...binding(),
            snapshots: [
              {
                promptId: 'other',
                timestamp: '2026-09-27T00:00:00.000Z',
                trackedFileBackups: {},
              },
            ],
          },
        })
      ).status,
    ).toBe(409);
    const backgroundShell = await post({
      kind: 'prepare',
      identity,
      toolName: 'run_shell_command',
      input: { command: 'sleep 1', is_background: true },
    });
    expect(backgroundShell.status).toBe(409);
    expect(await backgroundShell.json()).toMatchObject({
      code: 'managed_runtime_provider_operation_failed',
    });
  });

  it.each([false, true])(
    'reads Workspace context without a provider Session, confined to the Workspace (linked root: %s)',
    async (linkedRoot) => {
      // 【補足】workspace-context（QWEN.md / AGENTS.md の取得）は acquire 前でも呼べ、ワークスペース内に限定されることを、
      // ワークスペースのルート自体がシンボリックリンクの場合（linkedRoot=true）も含めて確認する。
      //   - ワークスペース外を指すシンボリックリンク（AGENTS.md → ホストの秘密ファイル）は読まない
      //   - 上限を超える長さは MANAGED_WORKSPACE_CONTEXT_FILE_CHARS 文字に切り詰め、'[Truncated' の注記を付ける
      //   - 切り詰め位置で絵文字（サロゲートペア）を分断しない
      //   - 同じ実体を指す 2 つの名前（AGENTS.md → QWEN.md のリンク）は 1 回だけ注入する
      //   - この読み取りはプロバイダーセッションを確保しないので、その後の acquire が普通に成功する
      if (linkedRoot) {
        await worker.close();
        const linkedWorkspace = path.join(storage, 'workspace-link');
        fs.symlinkSync(workspace, linkedWorkspace, 'dir');
        worker = await startManagedRuntimeAttestationWorker({
          ...BOOT,
          workspaceCwd: linkedWorkspace,
        });
      }
      fs.writeFileSync(path.join(workspace, 'QWEN.md'), 'project rules');
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-provider-outside-'),
      );
      try {
        // A planted symlink must not promote a host file into the system
        // instruction.
        // 仕込まれたシンボリックリンクによって、ホスト上のファイルがシステム指示（プロンプト）に昇格してはならない。
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'host-secret');
        fs.symlinkSync(
          path.join(outside, 'secret.txt'),
          path.join(workspace, 'AGENTS.md'),
        );
        expect(await control({ kind: 'workspace-context' })).toEqual({
          files: [{ name: 'QWEN.md', text: 'project rules' }],
        });

        fs.rmSync(path.join(workspace, 'AGENTS.md'));
        fs.writeFileSync(
          path.join(workspace, 'AGENTS.md'),
          'x'.repeat(MANAGED_WORKSPACE_CONTEXT_FILE_CHARS + 10),
        );
        const { files } = await control<{
          files: Array<{ name: string; text: string }>;
        }>({ kind: 'workspace-context' });
        expect(files.map((file) => file.name)).toEqual([
          'QWEN.md',
          'AGENTS.md',
        ]);
        expect(files[1].text).toHaveLength(
          MANAGED_WORKSPACE_CONTEXT_FILE_CHARS,
        );
        expect(files[1].text).toContain('[Truncated');

        // An astral character at the cut must not leave a lone surrogate:
        // one of the two offsets splits a pair whatever the note's length.
        // 切り詰め位置にアストラル文字（BMP 外、サロゲートペアで表される文字）があっても孤立サロゲートを残してはならない。
        // 先頭に 0 文字 / 1 文字ずらした 2 通りを試せば、注記の長さに関係なくどちらかでペアの途中に切れ目が来る。
        for (const prefix of ['', 'x']) {
          fs.writeFileSync(
            path.join(workspace, 'AGENTS.md'),
            prefix + '😀'.repeat(MANAGED_WORKSPACE_CONTEXT_FILE_CHARS),
          );
          const astral = await control<{
            files: Array<{ name: string; text: string }>;
          }>({ kind: 'workspace-context' });
          expect(astral.files[1].text).not.toMatch(
            /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
          );
          expect(astral.files[1].text).toContain('[Truncated');
        }

        // One file under both names is injected once.
        // 2 つの名前で参照される 1 つのファイルは、1 回だけ注入される。
        fs.rmSync(path.join(workspace, 'AGENTS.md'));
        fs.symlinkSync('QWEN.md', path.join(workspace, 'AGENTS.md'));
        expect(await control({ kind: 'workspace-context' })).toEqual({
          files: [{ name: 'QWEN.md', text: 'project rules' }],
        });
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
      // The read claimed no provider Session, so the legacy protocol is intact.
      // この読み取りはプロバイダーセッションを確保していないので、従来のプロトコル（acquire 以降の流れ）はそのまま使える。
      await acquire();
    },
  );

  it('reads Workspace context for an already-claimed provider Session', async () => {
    // The production ordering: the Harness reads from inside acquire(), after
    // the acquire control claimed this Session. Refusing that state answered
    // 409 managed_runtime_identity_conflict, which the best-effort catch
    // swallowed — every Hosted turn ran without instructions and looked
    // healthy.
    //
    // 日本語
    // 本番での順序: ハーネスは acquire() の内部、つまり acquire 制御がこのセッションを確保した「後」で読み取る。
    // その状態を拒否すると 409 managed_runtime_identity_conflict が返り、ベストエフォートの catch がそれを
    // 握りつぶしていた。結果、すべての Hosted ターンが指示ファイル無しで実行されたのに、正常に見えていた。
    // 【補足】その回帰を防ぐため、acquire 済みのセッションでも workspace-context が読めることを確認する。
    fs.writeFileSync(path.join(workspace, 'QWEN.md'), 'project rules');
    await acquire();

    expect(await control({ kind: 'workspace-context' })).toEqual({
      files: [{ name: 'QWEN.md', text: 'project rules' }],
    });
  });

  // 【補足】シェルの実行ディレクトリ（directory 引数）がワークスペース外なら、prepare の段階で 400 で拒否されることを確認する。
  // 外部ディレクトリ、リンク経由の `..`（カーネルはリンクを先に解決するので外へ出る）、存在しないディレクトリの 3 パターン。
  // 拒否された prepare は記録されないので同じ callId で直せること、空文字はセッション自身のディレクトリ扱いになることも検証する。
  it('keeps shell calls inside the Session workspace', async () => {
    await begin();
    // The kernel follows a link before the `..` after it.
    // カーネルは、その後ろにある `..` より先にシンボリックリンクを辿る（文字列上の正規化とは結果が異なる）。
    fs.mkdirSync(path.join(storage, 'inner'));
    fs.symlinkSync(path.join(storage, 'inner'), path.join(workspace, 'link'));
    // Core's shell tool would ask here, and a preapproved Session never asks.
    // core のシェルツールならここでユーザーに確認を求めるが、事前承認済み（preapproved）のセッションは決して確認しない。
    // 【補足】だからこそ確認に頼らず、prepare の時点で確実に拒否する必要がある。
    for (const directory of [
      storage,
      `${path.join(workspace, 'link')}${path.sep}..`,
      // An unresolved path fails the containment check closed, before execution.
      // 解決できないパスは、実行前の包含チェックで安全側（fail closed）に失敗する。
      path.join(workspace, 'missing-directory'),
    ]) {
      const outside = await post({
        kind: 'prepare',
        identity,
        toolName: 'run_shell_command',
        input: { command: 'pwd', directory },
      });
      expect(outside.status).toBe(400);
      expect(await outside.json()).toEqual({
        code: 'managed_runtime_tool_invalid',
        error: `Directory '${directory}' is not within any of the registered workspace directories.`,
      });
    }
    // Nothing was journaled: the same call prepares once corrected.
    // 何も記録（ジャーナル）されていないので、同じ呼び出しは修正すれば準備できる。
    expect(
      await prepare('run_shell_command', {
        command: 'pwd',
        directory: workspace,
      }),
    ).toMatchObject({ callId: 'call-1' });
    // An empty directory is the Session's own, as core reads it.
    // 空のディレクトリ指定は、core の解釈どおりセッション自身のディレクトリを意味する。
    expect(
      await prepare(
        'run_shell_command',
        { command: 'pwd', directory: '' },
        'call-2',
      ),
    ).toMatchObject({ callId: 'call-2' });
  });

  // 【補足】TOCTOU（チェック時と使用時の食い違い）対策のテスト。prepare / preflight の時点ではワークスペース内だった
  // サブディレクトリを、実行直前に外部へのシンボリックリンクに差し替えても、execute の直前に再検査して
  // エラーとして確定させ、ワークスペース外では実行しないことを確認する。
  it('refuses a shell call whose directory leaves the workspace before it runs', async () => {
    await begin();
    const sub = path.join(workspace, 'sub');
    fs.mkdirSync(sub);
    const ref = reference(
      await prepare('run_shell_command', { command: 'pwd', directory: sub }),
    );
    await control({ kind: 'preflight', reference: ref });
    // Retargeted between the checks: the call must not run outside.
    // チェックとチェックの間でリンク先を差し替えた: この呼び出しは外部で実行されてはならない。
    fs.rmdirSync(sub);
    fs.symlinkSync(storage, sub);
    expect(await control({ kind: 'execute', reference: ref })).toMatchObject({
      executionStatus: 'error',
      error: {
        message: `Directory '${sub}' is not within any of the registered workspace directories.`,
      },
    });
  });

  // 【補足】ワークスペース自体が削除された場合、新しい作業（preflight）は 409 'managed_context_unavailable' で拒否されるが、
  // status / cancel / release といった観測・後始末は引き続き使え、release 後に呼び出しは 'settled' になることを確認する。
  it('rechecks directories for new work while status, cancellation and release remain available', async () => {
    await begin();
    const ref = reference(
      await prepare('write_file', {
        file_path: path.join(workspace, 'missing.txt'),
        content: 'never',
      }),
    );
    fs.rmSync(workspace, { recursive: true });
    const failed = await post({ kind: 'preflight', reference: ref });
    expect(failed.status).toBe(409);
    expect(await failed.json()).toMatchObject({
      code: 'managed_context_unavailable',
    });
    expect(await control({ kind: 'status', reference: ref })).toMatchObject({
      state: 'prepared',
    });
    await control({ kind: 'cancel', reference: ref });
    await control({ kind: 'release' });
    expect(await control({ kind: 'status', reference: ref })).toMatchObject({
      state: 'settled',
    });
  });

  // 【補足】HTTP 層の共通防御を確認する: 誤ったトークンは 401、リースのエポック不一致は 409、
  // 未知のキーを含む操作は 400、未知の操作種別は 501（未実装）。release 後の acquire は 409（墓標化されたセッション）。
  it('keeps authentication, lease fencing and the closed wire envelope on the new route', async () => {
    expect(
      (
        await post({ kind: 'acquire' }, SESSION, {
          ...HEADERS,
          authorization: 'Bearer wrong',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await post({ kind: 'acquire' }, SESSION, {
          ...HEADERS,
          'x-qwen-managed-lease-epoch': '5',
        })
      ).status,
    ).toBe(409);
    expect((await post({ kind: 'acquire', extra: true })).status).toBe(400);
    expect((await post({ kind: 'unsupported' })).status).toBe(501);
    expect((await post({ kind: 'release' })).status).toBe(200);
    expect((await post({ kind: 'acquire' })).status).toBe(409);
  });

  // 【補足】30 秒眠るシェルコマンドを実行中に release すると 409（実行中の作業を持つセッションは解放できない）。
  // 元の呼び出しに対して cancel すれば実行は 'cancelled' で終わり、その後 release できることを確認する。
  // vi.waitFor() は条件が満たされるまでコールバックを繰り返し実行する（ポーリング）ヘルパー。
  it('refuses release during execution and cancels against the original invocation', async () => {
    await begin();
    const ref = reference(
      await prepare('run_shell_command', {
        command: `"${process.execPath}" -e "setTimeout(String, 30000)"`,
      }),
    );
    await control({ kind: 'preflight', reference: ref });
    const execution = control({ kind: 'execute', reference: ref });
    await vi.waitFor(async () => {
      expect(await control({ kind: 'status', reference: ref })).toMatchObject({
        state: 'executing',
      });
    });
    expect((await post({ kind: 'release' })).status).toBe(409);
    await control({ kind: 'cancel', reference: ref });
    const result = await execution;
    expect(result).toMatchObject({
      executionStatus: 'cancelled',
    });
    await control({ kind: 'release' });
  });

  // 【補足】旧プロトコル（v2 の生実行ルート）で既に実行記録（ジャーナル）を持つセッションを、
  // 新しいプロバイダープロトコルへ切り替えようとする acquire は 409 で拒否されることを確認する。
  // 1 つのセッションが 2 つのプロトコルで同時に操作されると、実行記録の整合性が保てなくなるため。
  it('refuses switching a journaled legacy Session to the provider protocol', async () => {
    const response = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: {
            sessionId: SESSION.runtimeSessionId,
            promptId: 'legacy',
            callId: 'legacy',
            argsDigest: 'legacy',
          },
          toolName: 'read_file',
          input: { file_path: path.join(workspace, 'input.txt') },
        }),
      },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).result.executionStatus).toBe('success');
    expect((await post({ kind: 'acquire' })).status).toBe(409);
    expect((await post({ kind: 'release' })).status).toBe(200);
    expect((await post({ kind: 'acquire' })).status).toBe(409);
  });

  // 【補足】managed-context（v2 ブート: ストレージをマウントしてセッションごとにコンテキストをインストールする方式）の
  // ワーカーで、プロバイダー作業がインストール済みかつアクティベート済みのコンテキスト内に閉じ込められることを確認する。
  //   1. 未対応の設定（contextConfigRef が不透明な値）のセッションの acquire は 501 'managed_runtime_provider_unsupported'
  //   2. コンテキスト未インストール・インストール済みだが未アクティベートの acquire は 409
  //   3. アクティベート後は acquire でき、書き込みはコンテキストの子ディレクトリ（cwdRelative='child'）に行われる
  //   4. 作業中のコンテキストの release は 409。作業完了後は release でき、以降の新規 prepare は 409、status は観測可能
  it('keeps provider work inside an installed and activated Workspace context', async () => {
    await worker.close();
    const { workspaceCwd: _cwd, ...boot } = BOOT;
    worker = await startManagedRuntimeAttestationWorker({
      ...boot,
      version: 2,
      managedContext: MANAGED_CONTEXT_PROTOCOL,
      storageId: 'storage://pvc/workspace-a',
      mountRoot: workspace,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const directory = path.join(workspace, 'child');
    fs.mkdirSync(directory);
    const context = {
      tenantId: BOOT.tenantId,
      workspaceId: BOOT.workspaceId,
      workspaceGeneration: BOOT.workspaceGeneration,
      storageId: 'storage://pvc/workspace-a',
      cwdRelative: 'child',
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      contextRevision: '1',
    };
    const contextDigest = computeManagedContextDigest(context);
    const contextPost = (route: string, body: unknown) =>
      fetch(`${worker.ready.url}${route}`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
      });
    const unsupportedSession = {
      ...SESSION,
      runtimeSessionId: '550e8400-e29b-41d4-a716-446655440003',
    };
    const unsupportedBinding = {
      ...context,
      contextConfigRef: 'opaque-config',
    };
    expect(
      (
        await contextPost('/internal/managed-runtime/v3/context', {
          protocolVersion: 3,
          managedContext: MANAGED_CONTEXT_PROTOCOL,
          operationId: 'install-unsupported',
          sessionId: unsupportedSession.runtimeSessionId,
          binding: unsupportedBinding,
          contextDigest: computeManagedContextDigest(unsupportedBinding),
        })
      ).status,
    ).toBe(200);
    const unsupported = await post({ kind: 'acquire' }, unsupportedSession);
    expect(unsupported.status).toBe(501);
    expect(await unsupported.json()).toMatchObject({
      code: 'managed_runtime_provider_unsupported',
      error: 'Managed Runtime provider configuration is unsupported.',
    });
    expect((await post({ kind: 'acquire' })).status).toBe(409);
    expect(
      (
        await post(
          { kind: 'acquire' },
          {
            ...SESSION,
            harnessSessionId: '550e8400-e29b-41d4-a716-4466554400fe',
          },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await contextPost('/internal/managed-runtime/v3/context', {
          protocolVersion: 3,
          managedContext: MANAGED_CONTEXT_PROTOCOL,
          operationId: 'install-provider',
          sessionId: SESSION.runtimeSessionId,
          binding: context,
          contextDigest,
        })
      ).status,
    ).toBe(200);
    expect((await post({ kind: 'acquire' })).status).toBe(409);
    const activation = {
      protocolVersion: 1,
      operation: 'activate',
      sessionId: SESSION.runtimeSessionId,
      contextDigest,
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      profile: WORKSPACE_EXECUTION_PROFILE,
    };
    expect(
      (await contextPost(WORKSPACE_ACTIVATION_ROUTE.path, activation)).status,
    ).toBe(200);
    await acquire();
    await control({
      kind: 'bind-history',
      binding: { ...binding(), executionCwd: directory },
    });
    await control({ kind: 'begin-turn', identity });
    const ref = reference(
      await prepare('write_file', {
        file_path: path.join(directory, 'proof.txt'),
        content: 'scoped',
      }),
    );
    const release = { ...activation, operation: 'release' };
    expect(
      (await contextPost(WORKSPACE_ACTIVATION_ROUTE.path, release)).status,
    ).toBe(409);
    expect(await execute(ref)).toMatchObject({ executionStatus: 'success' });
    expect(fs.readFileSync(path.join(directory, 'proof.txt'), 'utf8')).toBe(
      'scoped',
    );
    expect(fs.existsSync(path.join(workspace, 'proof.txt'))).toBe(false);
    expect(
      (await contextPost(WORKSPACE_ACTIVATION_ROUTE.path, release)).status,
    ).toBe(200);
    expect(
      (
        await post({
          kind: 'prepare',
          identity: { ...identity, callId: 'late' },
          toolName: 'read_file',
          input: { file_path: path.join(directory, 'proof.txt') },
        })
      ).status,
    ).toBe(409);
    expect(await control({ kind: 'status', reference: ref })).toMatchObject({
      state: 'settled',
    });
    await control({ kind: 'release' });
  });

  it.each([false, true])(
    'preserves raw admission after a refused provider acquire (Workspace profile: %s)',
    async (workspaceProfile) => {
      // 【補足】プロバイダーの acquire が拒否された（Workspace プロファイルあり: コンテキスト未準備で 409、
      // なし: 未対応で 501）後でも、そのセッションは旧プロトコル（v2 の生実行）で使い続けられることを確認する。
      // つまり拒否された acquire はセッションを「プロバイダー用」として確保してしまわない。
      // 一度生実行した後は acquire は 409（プロトコル切り替え不可）、release 後は生実行も 409 になる。
      await worker.close();
      const { workspaceCwd: _cwd, ...boot } = BOOT;
      worker = await startManagedRuntimeAttestationWorker({
        ...boot,
        version: 2,
        managedContext: MANAGED_CONTEXT_PROTOCOL,
        storageId: 'storage://pvc/workspace-a',
        mountRoot: workspace,
        ...(workspaceProfile
          ? { capabilityDigest: WORKSPACE_CAPABILITY_DIGEST }
          : {}),
      });
      const refused = await post({ kind: 'acquire' });
      expect(refused.status).toBe(workspaceProfile ? 409 : 501);
      expect(await refused.json()).toMatchObject({
        code: workspaceProfile
          ? 'managed_context_unavailable'
          : 'managed_runtime_provider_unsupported',
      });
      const context = {
        tenantId: BOOT.tenantId,
        workspaceId: BOOT.workspaceId,
        workspaceGeneration: BOOT.workspaceGeneration,
        storageId: 'storage://pvc/workspace-a',
        cwdRelative: '.',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        contextRevision: '1',
      };
      const contextDigest = computeManagedContextDigest(context);
      const rawPost = (route: string, body: unknown) =>
        fetch(`${worker.ready.url}${route}`, {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify(body),
        });
      expect(
        (
          await rawPost('/internal/managed-runtime/v3/context', {
            protocolVersion: 3,
            managedContext: MANAGED_CONTEXT_PROTOCOL,
            operationId: 'install-raw-fallback',
            sessionId: SESSION.runtimeSessionId,
            binding: context,
            contextDigest,
          })
        ).status,
      ).toBe(200);
      expect((await post({ kind: 'acquire' })).status).toBe(
        workspaceProfile ? 409 : 501,
      );
      if (workspaceProfile) {
        expect(
          (
            await rawPost(WORKSPACE_ACTIVATION_ROUTE.path, {
              protocolVersion: 1,
              operation: 'activate',
              sessionId: SESSION.runtimeSessionId,
              contextDigest,
              contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
              profile: WORKSPACE_EXECUTION_PROFILE,
            })
          ).status,
        ).toBe(200);
      }
      const executeRaw = (callId: string) =>
        rawPost('/internal/managed-runtime/v2/execute', {
          protocolVersion: 2,
          reference: {
            sessionId: SESSION.runtimeSessionId,
            promptId: 'raw',
            callId,
            argsDigest: callId,
          },
          toolName: 'read_file',
          input: { file_path: path.join(workspace, 'input.txt') },
        });
      const raw = await executeRaw('fallback');
      expect(raw.status).toBe(200);
      expect((await raw.json()).result.executionStatus).toBe('success');
      expect((await post({ kind: 'acquire' })).status).toBe(409);
      await control({ kind: 'release' });
      expect((await executeRaw('after-release')).status).toBe(409);
      expect((await post({ kind: 'acquire' })).status).toBe(409);
    },
  );

  // 【補足】ツール実行中に checkpoint（ファイル履歴のスナップショット作成）は 409 で拒否され、
  // 実行が終わった（cancel で 'cancelled'）後なら成功することを確認する。実行途中の不完全な状態を記録しないため。
  it('refuses a checkpoint while work is in flight', async () => {
    await begin();
    const ref = reference(
      await prepare('run_shell_command', {
        command: `"${process.execPath}" -e "setTimeout(String, 30000)"`,
      }),
    );
    await control({ kind: 'preflight', reference: ref });
    const execution = control({ kind: 'execute', reference: ref });
    await vi.waitFor(async () => {
      expect(await control({ kind: 'status', reference: ref })).toMatchObject({
        state: 'executing',
      });
    });
    const busy = await post({ kind: 'checkpoint', promptId: 'prompt-2' });
    expect(busy.status).toBe(409);
    await control({ kind: 'cancel', reference: ref });
    expect(await execution).toMatchObject({ executionStatus: 'cancelled' });
    expect(
      await control<{ revision: number }>({
        kind: 'checkpoint',
        promptId: 'prompt-2',
      }),
    ).toMatchObject({ revision: expect.any(Number) });
  });

  // 【補足】status の afterSequence（カーソル）を指定すると、その seq より後の進捗イベントだけが返ることを確認する。
  // 'first' を出力した後、ゲートファイルが作られるまで待って 'second' を出力する Node スクリプトで、
  // 進捗イベントを少なくとも 2 回に分けて発生させている。lastSeq はカーソルに関係なく同じ値が返る。
  it('returns only progress after a nonzero status cursor', async () => {
    await begin();
    const gate = path.join(workspace, 'second-output');
    const script = path.join(workspace, 'progress.cjs');
    fs.writeFileSync(
      script,
      `const fs = require('node:fs');
process.stdout.write('first');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(gate)})) {
    clearInterval(timer);
    process.stdout.write('second');
  }
}, 20);`,
    );
    const ref = reference(
      await prepare('run_shell_command', {
        command: `"${process.execPath}" "${script}"`,
      }),
    );
    const executing = execute(ref);
    try {
      await vi.waitFor(
        async () => {
          const status = await control<ManagedToolInvocationStatus>({
            kind: 'status',
            reference: ref,
          });
          expect(status.progress.length).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    } finally {
      fs.writeFileSync(gate, '');
      await executing;
    }
    const full = await control<ManagedToolInvocationStatus>({
      kind: 'status',
      reference: ref,
    });
    expect(full.progress.length).toBeGreaterThan(1);
    const cursor = full.progress[0].seq;
    expect(cursor).toBeGreaterThan(0);
    const after = await control<ManagedToolInvocationStatus>({
      kind: 'status',
      reference: ref,
      afterSequence: cursor,
    });
    expect(after.lastSeq).toBe(full.lastSeq);
    expect(after.progress).toEqual(
      full.progress.filter((event) => event.seq > cursor),
    );
  });

  // 【補足】レスポンスのエンベロープ全体がちょうど manifest の上限バイト数になるよう、ツール説明文を水増しした
  // manifest をモックで返させ、200 で返り本文がちょうど上限バイトであることを確認する（境界値の受理側）。
  // overhead は result 以外のエンベロープ部分のバイト数（result: 0 の 1 バイト分を引いている）。
  // 説明文を変えると内容ダイジェストも変わるので、capabilityDigest を計算し直している。
  it('accepts a manifest whose full envelope exactly fits the wire limit', async () => {
    await acquire();
    const manifest = await control<ReturnType<ManagedToolRuntime['manifest']>>({
      kind: 'manifest',
    });
    const limit = managedRuntimeProviderLimit('manifest');
    const envelope = {
      protocolVersion: 1,
      providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
      session: SESSION,
      result: 0,
    };
    const overhead = Buffer.byteLength(JSON.stringify(envelope)) - 1;
    manifest.tools[0] = { ...manifest.tools[0], description: '' };
    const padding =
      limit - overhead - Buffer.byteLength(JSON.stringify(manifest));
    manifest.tools[0] = {
      ...manifest.tools[0],
      description: 'x'.repeat(padding),
    };
    manifest.capabilityDigest = managedToolDigest(manifest.tools, limit);
    vi.spyOn(ManagedToolRuntime.prototype, 'manifest').mockReturnValue(
      manifest,
    );
    const response = await post({ kind: 'manifest' });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(Buffer.byteLength(body)).toBe(limit);
    expect(JSON.parse(body)).toEqual({ ...envelope, result: manifest });
  });

  it.each([0, 1])(
    'enforces the 8 MiB history response budget with an envelope %i bytes over',
    async (extraBytes) => {
      // 【補足】history 応答の上限 8 MiB を境界値で確認する。2048 個の追跡ファイル名に水増しを分配して、
      // エンベロープ全体をちょうど上限（extraBytes=0 → 200）または 1 バイト超過（extraBytes=1 → 413）にする。
      // history は縮小（fit）の対象外なので、超過すれば 413 'managed_runtime_provider_too_large' で拒否される。
      await begin();
      const history = await control<ManagedToolFileHistoryState>({
        kind: 'history',
      });
      const snapshot = history.snapshots[0];
      const backup = {
        backupFileName: null,
        version: 1,
        backupTime: snapshot.timestamp,
      };
      const files = Array.from({ length: 2048 }, (_, i) => `file-${i}`);
      snapshot.trackedFileBackups = Object.fromEntries(
        files.map((file) => [file, backup]),
      );
      const envelope = {
        protocolVersion: 1,
        providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
        session: SESSION,
        result: history,
      };
      const limit = 8 * 1024 * 1024;
      const padding =
        limit + extraBytes - Buffer.byteLength(JSON.stringify(envelope));
      // Spread padding across valid history paths (at most 4096 characters).
      // 水増し分を、有効な履歴パス（最大 4096 文字）に分散させる。
      snapshot.trackedFileBackups = Object.fromEntries(
        files.map((file, i) => [
          file +
            'x'.repeat(
              Math.floor(padding / files.length) +
                (i < padding % files.length ? 1 : 0),
            ),
          backup,
        ]),
      );
      expect(Buffer.byteLength(JSON.stringify(envelope))).toBe(
        limit + extraBytes,
      );
      expect(Buffer.byteLength(JSON.stringify(history))).toBeLessThan(limit);
      vi.spyOn(ManagedToolFileHistory.prototype, 'state').mockReturnValue(
        history,
      );

      const response = await post({ kind: 'history' });
      if (extraBytes === 0) {
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(Buffer.byteLength(body)).toBe(limit);
        expect(JSON.parse(body)).toEqual(envelope);
      } else {
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({
          code: 'managed_runtime_provider_too_large',
          error:
            'Managed Runtime provider response exceeds its body size limit.',
        });
      }
    },
  );

  // 【補足】status は縮小（fitManagedRuntimeProviderResult）の対象なので、エンベロープが上限を 1 バイト超えても
  // 413 にはならず、llmContent を切り詰めて 200 で返す（本文に省略の注記が入る）ことを確認する。
  it('fits a status whose envelope is one byte over the wire limit', async () => {
    await begin();
    const ref = reference(
      await prepare('read_file', {
        file_path: path.join(workspace, 'input.txt'),
      }),
    );
    await execute(ref);
    const status = await control<ManagedToolInvocationStatus>({
      kind: 'status',
      reference: ref,
    });
    const result = { llmContent: '', returnDisplay: '' };
    status.result = { executionStatus: 'success', result };
    const limit = managedRuntimeProviderLimit('status');
    const overhead =
      Buffer.byteLength(
        JSON.stringify({
          protocolVersion: 1,
          providerProtocol: MANAGED_RUNTIME_PROVIDER_PROTOCOL,
          session: SESSION,
          result: 0,
        }),
      ) - 1;
    result.llmContent = 'x'.repeat(
      limit - overhead + 1 - Buffer.byteLength(JSON.stringify(status)),
    );
    expect(Buffer.byteLength(JSON.stringify(status)) + overhead).toBe(
      limit + 1,
    );
    vi.spyOn(ManagedToolRuntime.prototype, 'status').mockReturnValue(status);
    const response = await post({ kind: 'status', reference: ref });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(limit);
    expect(JSON.parse(body).result).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'success' },
    });
    expect(body).toContain('Managed Runtime provider omitted');
  });

  // 【補足】manifest は縮小の対象外。manifest 自体がちょうど上限なら、エンベロープを含めると超過するので
  // 413 'managed_runtime_provider_too_large' で拒否されることを確認する（上の「ちょうど収まる」テストとの対）。
  it('refuses an unfitted manifest whose envelope exceeds the wire limit', async () => {
    await acquire();
    const manifest = await control<ReturnType<ManagedToolRuntime['manifest']>>({
      kind: 'manifest',
    });
    const limit = managedRuntimeProviderLimit('manifest');
    manifest.tools[0] = { ...manifest.tools[0], description: '' };
    const padding = limit - Buffer.byteLength(JSON.stringify(manifest));
    manifest.tools[0] = {
      ...manifest.tools[0],
      description: 'x'.repeat(padding),
    };
    manifest.capabilityDigest = managedToolDigest(manifest.tools, limit);
    expect(Buffer.byteLength(JSON.stringify(manifest))).toBe(limit);
    vi.spyOn(ManagedToolRuntime.prototype, 'manifest').mockReturnValue(
      manifest,
    );
    const response = await post({ kind: 'manifest' });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      code: 'managed_runtime_provider_too_large',
      error: 'Managed Runtime provider response exceeds its body size limit.',
    });
  });

  // 【補足】history の読み取り（ファイル履歴の drain）が処理中のとき release は 409
  // 'managed_runtime_owner_hold_pending' で拒否される。このとき準備済みの呼び出しは巻き添えでキャンセルされず
  // 'prepared' のまま残り、読み取り完了後に普通に実行できることを確認する。
  // hold() はプロトタイプのメソッドを途中で止めるテスト用ヘルパー（このファイル末尾付近で定義）。
  it('preserves a prepared invocation when release is refused over a pending history read', async () => {
    await begin();
    const ref = reference(
      await prepare('read_file', {
        file_path: path.join(workspace, 'input.txt'),
      }),
    );
    const drain = hold(ManagedToolFileHistory.prototype, 'drain');
    const observed = control({ kind: 'history' });
    await drain.entered();
    const refused = await post({ kind: 'release' });
    expect(refused.status).toBe(409);
    expect(await control({ kind: 'status', reference: ref })).toMatchObject({
      state: 'prepared',
    });
    expect(await refused.json()).toEqual({
      code: 'managed_runtime_owner_hold_pending',
      error: 'Managed Runtime Session still owns unfinished work.',
    });
    drain.release();
    await observed;
    expect(await execute(ref)).toMatchObject({ executionStatus: 'success' });
  });

  // 【補足】release の準備（releasePrepared: 準備済み呼び出しのキャンセル）を待っている間に history の読み取りが
  // 割り込んだ場合、release は準備完了後に処理中の操作を再確認して 409 で拒否することを確認する。
  // この遅い拒否の時点で準備済み呼び出しは既にキャンセル（'not_started'、cancelRequested=true）されている。
  // セッション自体は生きたままなので、読み取り完了後に manifest も release も成功する。
  it('rechecks pending controls that arrive while release preparation is waiting', async () => {
    await begin();
    const ref = reference(
      await prepare('read_file', {
        file_path: path.join(workspace, 'input.txt'),
      }),
    );
    const preparedRelease = hold(
      ManagedToolRuntime.prototype,
      'releasePrepared',
    );
    const releasing = post({ kind: 'release' });
    await preparedRelease.entered();
    const drain = hold(ManagedToolFileHistory.prototype, 'drain');
    const observed = control({ kind: 'history' });
    await drain.entered();
    preparedRelease.release();
    const refused = await releasing;
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: 'managed_runtime_owner_hold_pending',
      error: 'Managed Runtime Session still owns unfinished work.',
    });
    // Preparation already cancelled pending work before this late refusal.
    // この遅れた拒否の前に、release の準備処理が保留中の作業を既にキャンセルしている。
    expect(await control({ kind: 'status', reference: ref })).toMatchObject({
      state: 'settled',
      cancelRequested: true,
      result: { executionStatus: 'not_started' },
    });
    drain.release();
    await observed;
    expect(await control({ kind: 'manifest' })).toMatchObject({
      tools: expect.any(Array),
    });
    expect(await control({ kind: 'release' })).toBe(true);
  });

  // 【補足】512 KiB を出力するシェルコマンドの結果が、通信上限で失敗せずに切り詰められて返ることを end-to-end で確認する。
  // execute と status のどちらにも省略の注記が入り、シェル表示（shell_result）には truncated=true が立つ。
  it('keeps an oversized shell result observable instead of failing the wire contract', async () => {
    await begin();
    const ref = reference(
      await prepare(
        'run_shell_command',
        {
          command: `"${process.execPath}" -e "process.stdout.write('x'.repeat(524288))"`,
        },
        'large',
      ),
    );
    await control({ kind: 'preflight', reference: ref });
    const result = await control<{
      executionStatus: string;
      result?: { llmContent?: unknown; returnDisplay?: unknown };
    }>({ kind: 'execute', reference: ref });
    expect(result.executionStatus).toBe('success');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1024 * 1024);
    expect(JSON.stringify(result.result)).toContain(
      'Managed Runtime provider omitted',
    );
    expect(result.result?.returnDisplay).toMatchObject({
      type: 'shell_result',
      truncated: true,
    });
    const status = await control<{ state: string; result?: unknown }>({
      kind: 'status',
      reference: ref,
    });
    expect(status.state).toBe('settled');
    expect(JSON.stringify(status.result)).toContain(
      'Managed Runtime provider omitted',
    );
    await control({ kind: 'cancel', reference: ref });
    expect(await control({ kind: 'release' })).toBe(true);
  });

  // 【補足】core はセッション ID をキーにしたグローバルなレジストリ（sessionIdContext.ts のプロジェクトディレクトリと
  // モデル名）を持つ。ランタイムセッションを release すると、そのセッションのエントリだけが削除され、
  // 別のランタイムセッションやハーネスセッションのエントリは残ることを確認する（メモリリークと誤削除の両方を防ぐ）。
  // ワーカーを close すると残りのランタイムセッションのエントリも消える。
  it('drops the registry entries core keyed on a Runtime Session when it ends', async () => {
    const other = { ...SESSION, runtimeSessionId: 'runtime-session-other' };
    // The Harness Session's own entries, as its live Config registers them.
    // ハーネスセッション自身のエントリ（稼働中の Config が登録するのと同じもの）。
    registerSessionProjectDir(SESSION.harnessSessionId, '/harness/project');
    registerSessionModel(SESSION.harnessSessionId, 'harness-model');
    onTestFinished(() => {
      unregisterSessionProjectDir(SESSION.harnessSessionId);
      unregisterSessionModel(SESSION.harnessSessionId);
    });
    await acquire();
    expect(await control({ kind: 'acquire' }, other)).toBe(true);
    for (const id of [SESSION.runtimeSessionId, other.runtimeSessionId]) {
      expect(getSessionProjectDir(id)).toEqual(expect.any(String));
      expect(getSessionModel(id)).toBe('managed-runtime-worker');
    }

    expect(await control({ kind: 'release' })).toBe(true);
    expect(getSessionProjectDir(SESSION.runtimeSessionId)).toBeUndefined();
    expect(getSessionModel(SESSION.runtimeSessionId)).toBeUndefined();
    expect(getSessionModelIdentity(SESSION.runtimeSessionId)).toBeUndefined();
    // Only the ended Session's entries go, never another Runtime Session's
    // or the Harness Session's.
    // 消えるのは終了したセッションのエントリだけで、別のランタイムセッションやハーネスセッションのものは消えない。
    expect(getSessionModel(other.runtimeSessionId)).toBe(
      'managed-runtime-worker',
    );
    expect(getSessionProjectDir(SESSION.harnessSessionId)).toBe(
      '/harness/project',
    );
    expect(getSessionModel(SESSION.harnessSessionId)).toBe('harness-model');

    await worker.close();
    expect(getSessionProjectDir(other.runtimeSessionId)).toBeUndefined();
    expect(getSessionModel(other.runtimeSessionId)).toBeUndefined();
  });

  // 【補足】release 済みセッションは直近 8 個（ソースの RETAINED_RELEASED_SESSIONS）まで保持され、
  // 呼び出しの status や history に答え続ける。それより古いものは退役（retire）して墓標（tombstone）になる。
  //   1. release 直後は status / history が答える
  //   2. 後から 7 個 release されてもまだ答える。8 個目で退役し、ランタイムの dispose・履歴の drain・
  //      Config.shutdown（テレメトリ停止なし・セッション書き込みスキップ）がそれぞれ 1 回呼ばれる
  //   3. 退役後は status / cancel が 'unknown'、history は 409、release は冪等に true、acquire は 409
  //   4. 退役したセッションの Config がもう誰からも参照されず GC で回収されること（メモリリーク検査）を
  //      WeakRef と強制 GC で確認する
  //   5. ワーカー終了時には、まだ保持中のセッションがすべて shutdown される
  it('retires released Sessions beyond the most recent few', async () => {
    const shutdown = vi.spyOn(Config.prototype, 'shutdown');
    const dispose = vi.spyOn(ManagedToolRuntime.prototype, 'dispose');
    const drain = vi.spyOn(ManagedToolFileHistory.prototype, 'drain');
    await begin();
    const read = reference(
      await prepare('read_file', {
        file_path: path.join(workspace, 'input.txt'),
      }),
    );
    await execute(read);
    expect(await control({ kind: 'release' })).toBe(true);
    const status = () =>
      control({ kind: 'status', reference: read, afterSequence: 0 });
    // Just released, the Session still answers for its calls.
    // release した直後なので、セッションはまだ自分の呼び出しについて答えられる。
    expect(await status()).toMatchObject({ state: 'settled' });
    expect(await control({ kind: 'history' })).toMatchObject({
      revision: expect.any(Number),
    });
    const others = Array.from({ length: 8 }, (_, index) => ({
      ...SESSION,
      runtimeSessionId: `runtime-released-${index}`,
    }));
    let disposed = 0;
    let drained = 0;
    for (const [index, other] of others.entries()) {
      if (index === 7) {
        // Seven later releases still leave it observable.
        // 後から 7 回 release されても、まだ観測できる。
        expect(await status()).toMatchObject({ state: 'settled' });
        disposed = dispose.mock.calls.length;
        drained = drain.mock.calls.length;
      }
      expect(await control({ kind: 'acquire' }, other)).toBe(true);
      expect(await control({ kind: 'release' }, other)).toBe(true);
    }
    // The eighth retires it to a tombstone.
    // 8 回目でそれは退役し、墓標（tombstone）になる。
    // 【補足】`mock.contexts` は各呼び出し時の this（ここでは Config インスタンス）の配列。
    expect(dispose).toHaveBeenCalledTimes(disposed + 1);
    expect(drain).toHaveBeenCalledTimes(drained + 1);
    const own = (config: unknown) =>
      (config as Config).getSessionId() === SESSION.runtimeSessionId;
    expect(shutdown.mock.contexts.filter(own).length).toBe(1);
    expect(shutdown).toHaveBeenCalledWith({
      shutdownTelemetry: false,
      skipSessionWriter: true,
    });
    expect(await status()).toEqual({ state: 'unknown' });
    expect(await control({ kind: 'cancel', reference: read })).toEqual({
      state: 'unknown',
    });
    expect((await post({ kind: 'history' })).status).toBe(409);
    expect(await control({ kind: 'release' })).toBe(true);
    expect((await post({ kind: 'acquire' })).status).toBe(409);
    // Nothing keeps the retired Session's Config reachable any more.
    // 退役したセッションの Config を参照し続けるものは、もう何も無い。
    // 【補足】スパイ自身が mock.contexts で Config を参照しているので、mockClear / mockRestore で参照を外してから
    // GC を試す。v8.setFlagsFromString('--expose_gc') の後に新しい VM コンテキストから gc 関数を取り出している。
    const retired = new WeakRef(shutdown.mock.contexts.find(own) as object);
    for (const spy of [shutdown, dispose, drain]) {
      spy.mockClear();
      spy.mockRestore();
    }
    v8.setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    // deref() keeps its target alive until the current job ends, so collect
    // in a job that has not dereferenced it.
    // deref() は現在のジョブ（イベントループの 1 タスク）が終わるまで対象を生かし続けるので、
    // まだ deref していないジョブの中で GC を走らせる（setTimeout で別ジョブに分けている）。
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    let collected = false;
    for (let attempt = 0; attempt < 10 && !collected; attempt++) {
      await tick();
      gc();
      await tick();
      collected = retired.deref() === undefined;
    }
    expect(collected).toBe(true);
    // Worker shutdown retires the Sessions still held.
    // ワーカーの停止は、まだ保持しているセッションを退役させる。
    const closing = vi.spyOn(Config.prototype, 'shutdown');
    await worker.close();
    expect(
      closing.mock.contexts
        .map((config) => (config as Config).getSessionId())
        .sort(),
    ).toEqual(others.map((other) => other.runtimeSessionId).sort());
    expect(retirementWarning).not.toHaveBeenCalled();
  });

  /**
   * Holds the first `count` calls of a prototype method until the returned
   * release; `entered(n)` resolves once n of them are held.
   *
   * 日本語
   * プロトタイプのメソッドの最初の `count` 回の呼び出しを、返り値の release が呼ばれるまで保留する。
   * `entered(n)` は、そのうち n 回が保留された時点で解決する。
   * 【補足】vi.spyOn で本物のメソッドを包み、gate（Promise）が解決するまで本物の呼び出しを遅らせる。
   * 「処理の途中」で別の操作を割り込ませる競合テストに使う。release は holds にも登録され、
   * テストが失敗しても afterEach で必ず解放される。
   */
  function hold<T extends object>(
    target: T,
    method: keyof T & string,
    count = 1,
  ) {
    const original = target[method] as unknown as (
      this: unknown,
      ...args: unknown[]
    ) => unknown;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    holds.push(release);
    let held = 0;
    const waiters: Array<[number, () => void]> = [];
    vi.spyOn(target, method as never).mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (held === count) return original.apply(this, args);
      held++;
      for (const [n, resolve] of waiters) if (n <= held) resolve();
      return gate.then(() => original.apply(this, args));
    } as never);
    const entered = (n = 1) =>
      new Promise<void>((resolve) => {
        if (held >= n) resolve();
        else waiters.push([n, resolve]);
      });
    return { entered, release };
  }

  // 【補足】退役テスト用に、runtimeSessionId だけが異なるセッションを count 個作る。
  function releasedSessions(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...SESSION,
      runtimeSessionId: `runtime-retiring-${index}`,
    }));
  }

  // 【補足】ワーカーの close() がセッションを破棄している最中（dispose を保留）でも、
  // そのセッションの status 問い合わせには答え続けることを確認する。
  it('keeps answering for a live Session while the worker shuts it down', async () => {
    const dispose = hold(ManagedToolRuntime.prototype, 'dispose');
    await begin();
    const read = reference(
      await prepare('read_file', {
        file_path: path.join(workspace, 'input.txt'),
      }),
    );
    await execute(read);
    const closing = worker.close();
    await dispose.entered();
    expect(
      await control({ kind: 'status', reference: read, afterSequence: 0 }),
    ).toMatchObject({ state: 'settled' });
    dispose.release();
    await closing;
  });

  // 【補足】9 個目の release は最古のセッションの退役を引き起こし、その退役（dispose）が終わるまで応答しない。
  // 一方、ブローカーのタイムアウト後を想定した同じ release の再試行は、退役を待たず即座に true を返すことを確認する。
  it('answers a release after the retirement it triggers, and a retry at once', async () => {
    const sessions = releasedSessions(9);
    for (const session of sessions.slice(0, 8)) {
      expect(await control({ kind: 'acquire' }, session)).toBe(true);
      expect(await control({ kind: 'release' }, session)).toBe(true);
    }
    expect(await control({ kind: 'acquire' }, sessions[8])).toBe(true);
    const dispose = hold(ManagedToolRuntime.prototype, 'dispose');
    // The ninth release retires the first Session, whose disposal is held.
    // 9 回目の release は最初のセッションを退役させるが、その破棄（dispose）は保留されている。
    let released = false;
    const ninth = control({ kind: 'release' }, sessions[8]).then((result) => {
      released = true;
      return result;
    });
    await dispose.entered();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(released).toBe(false);
    // A retry, as after a Broker timeout, answers without waiting.
    // ブローカーのタイムアウト後のような再試行は、待たずに応答する。
    expect(await control({ kind: 'release' }, sessions[8])).toBe(true);
    expect(released).toBe(false);
    dispose.release();
    expect(await ninth).toBe(true);
    expect(retirementWarning).not.toHaveBeenCalled();
  });

  // 【補足】退役処理の途中でワーカーを close() すると、close() はその退役の完了を待ち、
  // 全 9 セッションの Config がそれぞれちょうど 1 回だけ shutdown されることを確認する（二重 shutdown も漏れも無い）。
  it('waits in close() for a retirement in flight and shuts each Config down once', async () => {
    const shutdown = vi.spyOn(Config.prototype, 'shutdown');
    const sessions = releasedSessions(9);
    for (const session of sessions.slice(0, 8)) {
      expect(await control({ kind: 'acquire' }, session)).toBe(true);
      expect(await control({ kind: 'release' }, session)).toBe(true);
    }
    expect(await control({ kind: 'acquire' }, sessions[8])).toBe(true);
    const dispose = hold(ManagedToolRuntime.prototype, 'dispose');
    // The worker closes under the ninth release, which may cut its answer.
    // 9 回目の release の処理中にワーカーが閉じるので、その応答は途中で切れるかもしれない（だから catch している）。
    const ninth = post({ kind: 'release' }, sessions[8]).catch(() => undefined);
    await dispose.entered();
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    dispose.release();
    await closing;
    await ninth;
    expect(
      shutdown.mock.contexts
        .map((config) => (config as Config).getSessionId())
        .sort(),
    ).toEqual(sessions.map((session) => session.runtimeSessionId).sort());
    expect(retirementWarning).not.toHaveBeenCalled();
  });

  // 【補足】acquire の途中（コンテキスト解決の ManagedContextMount.resolve を保留）で close() した場合も、
  // close() は acquire の完了を待ち、生成された Config を shutdown することを確認する（生成途中のランタイムの取りこぼし防止）。
  it('waits in close() for an acquire in flight and shuts its Config down', async () => {
    const shutdown = vi.spyOn(Config.prototype, 'shutdown');
    const resolve = hold(ManagedContextMount.prototype, 'resolve');
    // The worker closes under the acquire, which may cut its answer.
    // acquire の処理中にワーカーが閉じるので、その応答は途中で切れるかもしれない。
    const acquiring = post({ kind: 'acquire' }).catch(() => undefined);
    await resolve.entered();
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    resolve.release();
    await closing;
    await acquiring;
    expect(
      shutdown.mock.contexts.map((config) => (config as Config).getSessionId()),
    ).toEqual([SESSION.runtimeSessionId]);
  });

  // 【補足】退役の最初の手順（ランタイムの dispose）が失敗しても、release 自体は成功し、警告ログが 1 回だけ出て、
  // 残りの手順（Config.shutdown）は実行され、セッションは墓標（以降の history は 409 'Session is closed'）になることを確認する。
  it('finishes a retirement whose first step fails without failing the release', async () => {
    vi.spyOn(ManagedToolRuntime.prototype, 'dispose').mockRejectedValueOnce(
      new Error('dispose failed'),
    );
    const shutdown = vi.spyOn(Config.prototype, 'shutdown');
    const sessions = releasedSessions(9);
    for (const session of sessions) {
      expect(await control({ kind: 'acquire' }, session)).toBe(true);
      expect(await control({ kind: 'release' }, session)).toBe(true);
    }
    expect(retirementWarning).toHaveBeenCalledExactlyOnceWith(
      'Retiring a released Session failed:',
      expect.objectContaining({
        errors: [expect.objectContaining({ message: 'dispose failed' })],
      }),
    );
    // The later steps still ran, and the Session is a tombstone.
    // 後続の手順はそれでも実行され、セッションは墓標になっている。
    expect(
      shutdown.mock.contexts.map((config) => (config as Config).getSessionId()),
    ).toEqual([sessions[0].runtimeSessionId]);
    const history = await post({ kind: 'history' }, sessions[0]);
    expect(history.status).toBe(409);
    expect(await history.json()).toMatchObject({
      error: 'Managed Runtime Session is closed.',
    });
  });

  // 【補足】退役対象は「最古」ではなく「観測中でない中で最古」のセッション。最古のセッションの history 読み取りが
  // 処理中なら、それを飛ばして次に古いもの（sessions[0]）を退役させ、読み取りは正常に完了することを確認する。
  it('retires the oldest released Session that is not being observed', async () => {
    await begin();
    expect(await control({ kind: 'release' })).toBe(true);
    const sessions = releasedSessions(8);
    for (const session of sessions.slice(0, 7)) {
      expect(await control({ kind: 'acquire' }, session)).toBe(true);
      expect(await control({ kind: 'release' }, session)).toBe(true);
    }
    // A history read of the oldest Session is still in flight.
    // 最古のセッションに対する history 読み取りがまだ処理中である。
    const drain = hold(ManagedToolFileHistory.prototype, 'drain');
    const observed = control({ kind: 'history' });
    await drain.entered();
    const shutdown = vi.spyOn(Config.prototype, 'shutdown');
    expect(await control({ kind: 'acquire' }, sessions[7])).toBe(true);
    expect(await control({ kind: 'release' }, sessions[7])).toBe(true);
    expect(
      shutdown.mock.contexts.map((config) => (config as Config).getSessionId()),
    ).toEqual([sessions[0].runtimeSessionId]);
    drain.release();
    expect(await observed).toMatchObject({ revision: expect.any(Number) });
    expect(retirementWarning).not.toHaveBeenCalled();
  });

  // 【補足】保持中の 8 セッションすべてが観測中（history 読み取りを保留）のとき、9 個目の release では
  // 今 release したばかりのセッション自身が退役対象になり、保持数の上限 8 が守られることを確認する。
  it('retires the Session just released when every retained one is being observed', async () => {
    const sessions = Array.from({ length: 9 }, (_, index) => ({
      ...SESSION,
      runtimeSessionId: `550e8400-e29b-41d4-a716-4466554401${String(index).padStart(2, '0')}`,
    }));
    for (const session of sessions.slice(0, 8)) {
      expect(await control({ kind: 'acquire' }, session)).toBe(true);
      await control(
        {
          kind: 'bind-history',
          binding: {
            ...binding(),
            ownerRuntimeSessionId: session.runtimeSessionId,
          },
        },
        session,
      );
      expect(await control({ kind: 'release' }, session)).toBe(true);
    }
    // A history read holds each of the eight retained Sessions.
    // 保持中の 8 セッションそれぞれを、history 読み取りが掴んでいる（観測中にしている）。
    const drain = hold(ManagedToolFileHistory.prototype, 'drain', 8);
    const observed = sessions
      .slice(0, 8)
      .map((session) => control({ kind: 'history' }, session));
    await drain.entered(8);
    const shutdown = vi.spyOn(Config.prototype, 'shutdown');
    expect(await control({ kind: 'acquire' }, sessions[8])).toBe(true);
    expect(await control({ kind: 'release' }, sessions[8])).toBe(true);
    // The Session just released is the one idle: the bound of eight holds.
    // 今 release したセッションだけが手すき（idle）なので、それが退役する。保持数 8 の上限は守られる。
    expect(
      shutdown.mock.contexts.map((config) => (config as Config).getSessionId()),
    ).toEqual([sessions[8].runtimeSessionId]);
    drain.release();
    for (const history of await Promise.all(observed))
      expect(history).toMatchObject({ revision: expect.any(Number) });
    expect(retirementWarning).not.toHaveBeenCalled();
  });

  // 【補足】acquire されたことのないセッションへの release も true を返し、何も記憶しない墓標を作ることを確認する。
  // 以降そのセッションの status / cancel は 'unknown'、acquire は 409（遅れて届いた acquire でランタイムが復活しない）。
  // 【推測】ブローカー側で acquire と release の到着順が入れ替わったり、acquire 失敗後に release だけ届く場合への備え。
  it('answers a release that came before any acquire with a forgetful tombstone', async () => {
    await acquire();
    const fresh = {
      ...SESSION,
      runtimeSessionId: '550e8400-e29b-41d4-a716-446655440099',
    };
    expect(await control({ kind: 'release' }, fresh)).toBe(true);
    const unknown = {
      sessionId: fresh.runtimeSessionId,
      promptId: 'prompt-1',
      callId: 'call-1',
      capabilityDigest: identity.capabilityDigest,
      policyRevision: identity.policyRevision,
      invocationId: '550e8400-e29b-41d4-a716-446655440098',
      argsDigest: managedToolDigest({}),
    };
    expect(
      await control(
        { kind: 'status', reference: unknown, afterSequence: 0 },
        fresh,
      ),
    ).toEqual({ state: 'unknown' });
    expect(
      await control({ kind: 'cancel', reference: unknown }, fresh),
    ).toEqual({ state: 'unknown' });
    expect((await post({ kind: 'acquire' }, fresh)).status).toBe(409);
  });

  // 【補足】このプロファイルでは、確認画面でユーザーが内容を書き換える content modification（prepare の modification）は
  // 400 'does not admit content modification' で拒否される。拒否は core が記録する前に起きるので、同じ callId を
  // 別入力で使い直せる。また mediaContext は read_file にだけ渡せ、write_file に付けると 409 で拒否され、
  // ファイルは変更されないことも確認する。
  it('refuses content modification on this profile and routes media context to read_file only', async () => {
    await begin();
    const source = reference(
      await prepare(
        'edit',
        {
          file_path: path.join(workspace, 'input.txt'),
          old_string: 'original',
          new_string: 'edited',
        },
        'edit-source',
      ),
    );
    const edited = {
      file_path: path.join(workspace, 'input.txt'),
      old_string: 'original',
      new_string: 'modified',
    };
    const modified = await post({
      kind: 'prepare',
      identity: { ...identity, callId: 'edit-modified' },
      toolName: 'edit',
      input: edited,
      modification: { source, newContent: 'modified content\n' },
    });
    expect(modified.status).toBe(400);
    expect(await modified.json()).toEqual({
      code: 'managed_runtime_tool_invalid',
      error:
        'Managed Runtime provider profile does not admit content modification.',
    });
    // Refused before core journaled anything: the call is still free for
    // other input.
    // core が何かを記録する前に拒否されたので、この呼び出し（callId）は別の入力に使える状態のまま。
    await prepare(
      'edit',
      { ...edited, new_string: 'rewritten' },
      'edit-modified',
    );

    const media = { inputModalities: { image: true } };
    const read = await post({
      kind: 'prepare',
      identity: { ...identity, callId: 'media-read' },
      toolName: 'read_file',
      input: { file_path: path.join(workspace, 'input.txt') },
      mediaContext: media,
    });
    expect(read.status).toBe(200);
    // The media-bound tool still reads through the Session's file service.
    // メディアコンテキスト付きのツールも、セッションのファイルサービスを通して読み取る。
    const mediaRead = await execute<{ result?: unknown }>(
      reference(await read.json().then((body) => body.result)),
    );
    expect(mediaRead).toMatchObject({ executionStatus: 'success' });
    expect(JSON.stringify(mediaRead.result)).toContain('original content');
    const write = await post({
      kind: 'prepare',
      identity: { ...identity, callId: 'media-write' },
      toolName: 'write_file',
      input: { file_path: path.join(workspace, 'output.txt'), content: 'x' },
      mediaContext: media,
    });
    expect(write.status).toBe(409);
    expect(await write.json()).toEqual({
      code: 'managed_runtime_provider_operation_failed',
      error: 'Managed Runtime tool does not support media context.',
    });
    expect(fs.readFileSync(path.join(workspace, 'input.txt'), 'utf8')).toBe(
      'original content\n',
    );
  });

  // 【補足】パスとして安全でないセッション ID（`../`、改行、バックスラッシュ、空白、絵文字）は HTTP 経由でも
  // 400 'managed_runtime_provider_invalid' で拒否され、UUID 形式でない不透明な ID は受理されることを確認する
  // （プロトコル単体テストの同名検証を、実際のルート経由で確かめるもの）。
  it('refuses envelope Session ids outside the path-safe ASCII allow-list', async () => {
    for (const session of [
      { ...SESSION, runtimeSessionId: '../escape' },
      { ...SESSION, runtimeSessionId: 'a/b\nc' },
      { ...SESSION, harnessSessionId: '../../etc' },
      { ...SESSION, runtimeSessionId: 'has\\backslash' },
      { ...SESSION, runtimeSessionId: 'has space' },
      { ...SESSION, runtimeSessionId: 'emoji-\u{1F600}' },
    ]) {
      const response = await post({ kind: 'acquire' }, session);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: 'managed_runtime_provider_invalid',
      });
    }
    // The wire contract does not require the UUID form: an opaque but
    // path-safe id still acquires, exactly as the Broker's fault gates drive.
    // 通信契約は UUID 形式を要求しない。不透明でもパスとして安全な ID なら、ブローカーの障害注入ゲートが
    // 使うのとまったく同じように acquire できる。
    expect(
      await control(
        { kind: 'acquire' },
        { ...SESSION, runtimeSessionId: 'sess-opaque-01' },
      ),
    ).toBe(true);
    expect(await control({ kind: 'acquire' })).toBe(true);
  });

  // 【補足】プロバイダーが acquire して所有しているセッションに対し、旧プロトコル Tool v3 の execute ルートで
  // シェルを実行しようとしても 409 で拒否され、実際には実行されない（マーカーファイルが作られない）ことを確認する。
  // 1 つのセッションが 2 系統のプロトコルから操作されて実行記録が食い違うのを防ぐフェンス。
  it('fences legacy Tool v3 execution out of a provider-owned Session', async () => {
    await worker.close();
    const { workspaceCwd: _cwd, ...boot } = BOOT;
    worker = await startManagedRuntimeAttestationWorker(
      {
        ...boot,
        version: 2,
        managedContext: MANAGED_CONTEXT_PROTOCOL,
        storageId: 'storage://pvc/workspace-a',
        mountRoot: workspace,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      },
      // A working capture path: without the legacy-admission fence the Shell
      // below really runs, so its marker file witnesses the refusal.
      // 実際に機能する出力取得（capture）経路を用意する。旧プロトコルの受付フェンスが無ければ下のシェルは本当に実行されるので、
      // マーカーファイルの有無が拒否の証拠になる。
      {
        prepare: async () => ({
          identity: {},
          sink: {
            identity: {},
            finalize: async (
              executionStatus: string,
              responseParts: unknown[],
              error?: unknown,
            ) => ({ executionStatus, responseParts, error, capture: null }),
          },
        }),
        accept: async () => {
          throw new Error('unexpected receipt');
        },
      } as never,
    );
    const contextPost = (route: string, body: unknown) =>
      fetch(`${worker.ready.url}${route}`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
      });
    const context = {
      tenantId: BOOT.tenantId,
      workspaceId: BOOT.workspaceId,
      workspaceGeneration: BOOT.workspaceGeneration,
      storageId: 'storage://pvc/workspace-a',
      cwdRelative: '.',
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      contextRevision: '1',
    };
    const contextDigest = computeManagedContextDigest(context);
    expect(
      (
        await contextPost('/internal/managed-runtime/v3/context', {
          protocolVersion: 3,
          managedContext: MANAGED_CONTEXT_PROTOCOL,
          operationId: 'install-provider',
          sessionId: SESSION.runtimeSessionId,
          binding: context,
          contextDigest,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await contextPost(WORKSPACE_ACTIVATION_ROUTE.path, {
          protocolVersion: 1,
          operation: 'activate',
          sessionId: SESSION.runtimeSessionId,
          contextDigest,
          contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
          profile: WORKSPACE_EXECUTION_PROFILE,
        })
      ).status,
    ).toBe(200);
    await control({ kind: 'acquire' });
    const marker = path.join(workspace, 'v3-legacy-marker');
    const input = { command: `touch ${JSON.stringify(marker)}` };
    const response = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v3/execute`,
      {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          reference: {
            sessionId: SESSION.runtimeSessionId,
            promptId: 'turn-a',
            callId: 'call-a',
            argsDigest: managedToolDigest(input),
          },
          toolName: 'run_shell_command',
          input,
          capture: {
            tenantId: BOOT.tenantId,
            sessionId: SESSION.runtimeSessionId,
            turnId: 'turn-a',
            executionCallId: 'execution-a',
            bindingGeneration: '1',
            capturePolicy: 'complete_required',
          },
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(fs.existsSync(marker)).toBe(false);
    await control({ kind: 'release' });
  });
});

// 【補足】release の期限（deadline）のテスト群。ManagedRuntimeProviderWorker の第 3 引数で期限を 50ms に短縮している。
describe('Managed Runtime provider release deadline', () => {
  let workspace: string;
  let storage: string;
  let executor: ManagedToolExecutor;
  let provider: ManagedRuntimeProviderWorker;

  beforeEach(() => {
    workspace = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-provider-release-')),
    );
    storage = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-provider-release-storage-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(storage);
    executor = new ManagedToolExecutor(async () => undefined);
    provider = new ManagedRuntimeProviderWorker(
      executor,
      async () => ({
        directory: workspace,
        workspaceRoot: workspace,
        preapproved: true,
      }),
      50,
    );
    executor.attachProvider(provider);
  });

  afterEach(async () => {
    await executor.close();
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(storage, { recursive: true, force: true });
  });

  // 【補足】release の準備（releasePrepared）が永遠に終わらない場合、期限切れで 'managed_runtime_release_timeout'
  // として失敗し、その試行を放棄する。詰まりが解消された後の再試行は新しい試行として成功することを確認する。
  // `new Promise(() => {})` は決して解決しない Promise（ハングの再現）。
  it('abandons a release that outlives its deadline and retries it', async () => {
    await expect(provider.control(SESSION, { kind: 'acquire' })).resolves.toBe(
      true,
    );
    const stuck = vi
      .spyOn(ManagedToolRuntime.prototype, 'releasePrepared')
      .mockImplementation(() => new Promise(() => {}));
    await expect(
      provider.control(SESSION, { kind: 'release' }),
    ).rejects.toMatchObject({ code: 'managed_runtime_release_timeout' });
    stuck.mockRestore();
    await expect(provider.control(SESSION, { kind: 'release' })).resolves.toBe(
      true,
    );
  });
});
