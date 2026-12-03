/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ManagedHookRuntime（managed-hook-runtime.ts）の単体テスト。
// フック（hook）とは、PreToolUse（ツール実行前）などのイベント時に、コマンド・HTTP 呼び出し・プロンプト・
// 関数ハンドラー（JS モジュール）を走らせる仕組み。マネージドワーカーでは管理側（ハーネス）から
// 「このフックを実行せよ」という制御要求（hook-execute / hook-status / hook-cancel / hook-catalog）が届き、
// このランタイムが権限確認・実行・結果（receipt）の保持を行う。
// テスト全体を通じて確認している重要な性質:
// - 同じ operationId の要求を再送しても副作用（コマンド実行・HTTP 送信）は 1 回だけ（再実行しない）
// - 結果が不明な送信は「不明」のまま保持し、勝手に再送しない
// - 受け入れ封鎖（sealAdmission）や close の後は新しい実行を始めない（fence）
// - 他テナント・他ワークスペース・他セッション・期限切れの要求は拒否する
// - 関数ハンドラーのモジュール読み込みが止まっても、ランタイム全体が固まらない（タイムアウトと保留の解除）
// コマンドフックの安全な隔離には Linux の cgroup が必要なため、該当テストは hasCgroup のときだけ実行する。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { HttpHookRunner } from '@qwen-code/qwen-code-core/hooks/httpHookRunner.js';
import { ManagedOperationGrantGate } from '@qwen-code/qwen-code-core/managed-runtime/managed-operation-grant-gate.js';
import type {
  ManagedHookExecute,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { MANAGED_HOOK_MAX_RUNNING } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  ManagedHookRuntime,
  parseManagedHookControl,
  type ManagedHookDefinition,
} from './managed-hook-runtime.js';

// A synchronous pathToFileURL throw must not strand the runtime hold. The
// flag wrapper survives restoreAllMocks, which would reset a vi.fn's base
// implementation for the existing tests that want the real conversion.
// 日本語
// pathToFileURL が同期的に例外を投げても、ランタイムの保留（hold）を置き去りにしてはならない。
// vi.fn ではなくフラグ付きのラッパーにしているのは、restoreAllMocks が vi.fn の基本実装をリセットしてしまい、
// 本物の変換を期待する既存テストが壊れるのを避けるため（フラグ方式なら restore の影響を受けない）。
const urlMock = vi.hoisted(() => ({ throwOnPathToFileURL: false }));
vi.mock('node:url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:url')>();
  return {
    ...actual,
    pathToFileURL: (path: string) => {
      if (urlMock.throwOnPathToFileURL)
        throw new TypeError('Missing UNC resource path');
      return actual.pathToFileURL(path);
    },
  };
});
// 【補足】key はテナント・ワークスペース・セッションの 3 つ組で、フック実行の権限範囲。
// hasCgroup: コマンドフックを cgroup で隔離できる環境（Linux かつ QWEN_MANAGED_HOOK_CGROUP_ROOT 設定あり）か。
// pin: 使用するフックカタログ（ID・版・定義ダイジェスト）を固定する値。
const key = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: 'session',
};
const hasCgroup =
  process.platform === 'linux' &&
  Boolean(process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT']);
const pin = {
  catalogId: 'hooks',
  catalogRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
// 【補足】各テストで一時ディレクトリ（ワークスペース代わり）を作り、作成したランタイムは afterEach でまとめて close する。
let directory: string;
let runtimes: ManagedHookRuntime[];
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'managed-hooks-'));
  runtimes = [];
});
afterEach(async () => {
  await Promise.all(runtimes.map((r) => r.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
// 【補足】既定のフック定義: PreToolUse で counter ファイルに 'x' を追記するコマンドフック。
// counter の文字数を数えれば「コマンドが何回実行されたか」が分かるので、再実行の有無の検証に使える。
function definition(): ManagedHookDefinition {
  return {
    hookId: 'one',
    eventName: HookEventName.PreToolUse,
    sequential: false,
    onceKey: null,
    failClosed: true,
    async: false,
    config: {
      type: HookType.Command,
      command: 'printf x >> counter',
      timeout: 5000,
    },
  };
}
// 【補足】テスト用ランタイムを作るヘルパー。第 2 引数はランタイムセッション ID からワークスペースのディレクトリを引く関数で、
// active=false や未知の ID なら undefined（＝セッションが有効でない）を返す。
function runtime(hooks = [definition()], active = true) {
  const result = new ManagedHookRuntime(
    { ...key, workspaceGeneration: '1' },
    async (id) => (active && id === 'runtime-session' ? directory : undefined),
    {
      version: 1,
      catalogs: [
        { ...pin, tenantId: key.tenantId, workspaceId: key.workspaceId, hooks },
      ],
    },
  );
  runtimes.push(result);
  return result;
}
// 【補足】hook-execute 要求を作るヘルパー。input.cwd に偽のパスを入れているのは、ワーカーが要求の cwd を信用せず
// 自分で解決したワークスペースを使うことを確認するため【推測】。grant は管理側が発行した実行許可（範囲・期限付き）。
function request(id = 'execution'): ManagedHookExecute {
  return {
    kind: 'hook-execute',
    pin,
    sessionKey: key,
    operationId: id,
    hookId: 'one',
    input: {
      session_id: key.sessionId,
      cwd: '/not-the-workspace',
      transcript_path: '',
      hook_event_name: HookEventName.PreToolUse,
      timestamp: new Date().toISOString(),
    },
    grant: {
      sessionKey: key,
      operationId: id,
      domain: 'hook_execution',
      operationRevision: 1,
      ownerId: 'harness',
      workspaceGeneration: '1',
      resourceScope: {
        recordRef: {
          resourceId: 'record',
          kind: 'managed-hook_execution',
          schemaVersion: 1,
          byteLength: 1,
          digest: 'b'.repeat(64),
        },
        phases: ['execute'],
      },
      leaseDurationMs: 300_000,
      expiresAt: Date.now() + 300_000,
    },
  };
}
// 【補足】hook-status で状態を問い合わせ、'running' でなくなる（確定する）まで最大 8 秒待つヘルパー。
async function settled(instance: ManagedHookRuntime, id = 'execution') {
  let view: ManagedHookOperationView;
  await vi.waitFor(
    async () => {
      view = await instance.control('runtime-session', {
        kind: 'hook-status',
        sessionKey: key,
        operationId: 'lookup',
        targetOperationId: id,
      });
      expect(view.state).not.toBe('running');
    },
    { timeout: 8000 },
  );
  // 【補足】`view!` の `!` は非 null アサーション（TypeScript に「ここでは必ず値がある」と伝える記法、実行時チェックはない）。
  return view!;
}
describe('ManagedHookRuntime', () => {
  // 【補足】検証内容: セッション単位でインストールしたパッケージのカタログ（installSessionManifest）は、
  // そのセッションからは見えるが、別セッション（other-session）からは 'catalog_unavailable' で見えないこと。
  it('keeps a Session package catalog out of a sibling Session', async () => {
    const instance = new ManagedHookRuntime(
      { ...key, workspaceGeneration: '1' },
      async () => directory,
      { version: 1, catalogs: [] },
    );
    runtimes.push(instance);
    instance.installSessionManifest(key.sessionId, {
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: key.tenantId,
          workspaceId: key.workspaceId,
          hooks: [definition()],
        },
      ],
    });
    const query = {
      kind: 'hook-catalog',
      sessionKey: key,
      operationId: 'catalog-lookup',
      pin,
    };
    expect(
      (await instance.control('runtime-a', query)).catalog?.hooks,
    ).toHaveLength(1);
    await expect(
      instance.control('runtime-b', {
        ...query,
        sessionKey: { ...key, sessionId: 'other-session' },
        operationId: 'other-lookup',
      }),
    ).rejects.toThrow('catalog_unavailable');
  });

  // 【補足】検証内容（it.each で 2 パターン）: ディレクトリ解決（lookup）の途中で受け入れ封鎖（sealAdmission、CSI による封印）が起きたときの挙動。
  // gateLookup=1: 最初の解決中に封鎖 → 実行開始前なので 'managed_hook_closed' で失敗
  // gateLookup=2: 実行登録後の解決中に封鎖 → 'running' として見え、同じ要求の再送は同じ状態、内容違いは conflict、
  //               最終的に 'managed_hook_closed' エラーで確定し、再送やキャンセルにも同じ receipt を返す
  // どちらの場合も実際の HTTP 送信（HttpHookRunner.execute）は呼ばれない。封鎖後に副作用を起こさないことが要点。
  // entered/release は Promise の resolve を外に取り出したもので、テスト側から lookup の再開タイミングを制御する。
  it.each([1, 2])(
    'fences native hook dispatch when CSI seals during directory lookup %s',
    async (gateLookup) => {
      let lookups = 0;
      let entered!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => (entered = resolve));
      const lookup = new Promise<void>((resolve) => (release = resolve));
      const instance = new ManagedHookRuntime(
        { ...key, workspaceGeneration: '1' },
        async () => {
          if (++lookups === gateLookup) {
            entered();
            await lookup;
          }
          return directory;
        },
        {
          version: 1,
          catalogs: [
            {
              ...pin,
              tenantId: key.tenantId,
              workspaceId: key.workspaceId,
              hooks: [
                {
                  ...definition(),
                  config: {
                    type: HookType.Http,
                    url: 'https://example.com/hook',
                  },
                },
              ],
            },
          ],
        },
      );
      runtimes.push(instance);
      const native = vi.spyOn(HttpHookRunner.prototype, 'execute');
      const call = request();
      const pending = instance.control('runtime-session', call);
      const result = pending.catch((error: unknown) => error);
      await waiting;
      expect(instance.getDrainInspection()).toMatchObject({
        hasActivity: true,
        ...(gateLookup === 1
          ? { pendingStarts: 1 }
          : { pendingInvocations: 1 }),
      });
      instance.sealAdmission();
      try {
        await expect(
          instance.control('runtime-session', request('new')),
        ).rejects.toThrow('managed_hook_closed');
        if (gateLookup === 2) {
          expect(await instance.control('runtime-session', call)).toMatchObject(
            {
              operationId: call.operationId,
              state: 'running',
            },
          );
          await expect(
            instance.control('runtime-session', {
              ...call,
              input: { ...call.input, timestamp: 'different' },
            }),
          ).rejects.toThrow('managed_hook_operation_conflict');
          expect(
            await instance.control('runtime-session', {
              kind: 'hook-status',
              sessionKey: key,
              operationId: 'status',
              targetOperationId: call.operationId,
            }),
          ).toMatchObject({ state: 'running' });
        }
      } finally {
        release();
      }
      if (gateLookup === 1) {
        expect(await result).toMatchObject({ code: 'managed_hook_closed' });
      } else {
        await result;
        const receipt = await settled(instance);
        expect(receipt).toMatchObject({
          state: 'settled',
          error: { code: 'managed_hook_closed' },
        });
        expect(await instance.control('runtime-session', call)).toEqual(
          receipt,
        );
        expect(
          await instance.control('runtime-session', {
            kind: 'hook-cancel',
            sessionKey: key,
            operationId: 'cancel',
            targetOperationId: call.operationId,
          }),
        ).toEqual(receipt);
      }
      expect(native).not.toHaveBeenCalled();
      await instance.close();
      expect(instance.getDrainInspection()).toEqual({
        hasActivity: true,
        pendingStarts: 0,
        pendingInvocations: 0,
      });
    },
  );

  // 【補足】検証内容: '_' '.' '-' ':' で始まる識別子（既存データに存在する形式）も、テナント・カタログ・フック ID として受け入れる。
  // parseManagedHookControl（要求の形式検証）とカタログ取得の両方で確認する。
  it.each(['_scope', '.scope', '-scope', ':scope'])(
    'accepts existing scope and manifest identifiers with a leading punctuation (%s)',
    async (id) => {
      const scopedKey = { tenantId: id, workspaceId: id, sessionId: id };
      const scopedPin = { ...pin, catalogId: id };
      const instance = new ManagedHookRuntime(
        { ...scopedKey, workspaceGeneration: '1' },
        async () => directory,
        {
          version: 1,
          catalogs: [
            {
              ...scopedPin,
              tenantId: id,
              workspaceId: id,
              hooks: [{ ...definition(), hookId: id }],
            },
          ],
        },
      );
      runtimes.push(instance);
      const original = request(id);
      const call = {
        ...original,
        sessionKey: scopedKey,
        pin: scopedPin,
        hookId: id,
        input: { ...original.input, session_id: id },
        grant: { ...original.grant, sessionKey: scopedKey, ownerId: id },
      };
      expect(() => parseManagedHookControl(call)).not.toThrow();
      for (const kind of ['hook-status', 'hook-cancel'] as const)
        expect(() =>
          parseManagedHookControl({
            kind,
            sessionKey: scopedKey,
            operationId: id,
            targetOperationId: id,
          }),
        ).not.toThrow();
      const view = await instance.control('runtime-session', {
        kind: 'hook-catalog',
        sessionKey: scopedKey,
        operationId: id,
        pin: scopedPin,
      });
      expect(view).toMatchObject({
        state: 'settled',
        catalog: { catalogId: id, hooks: [{ hookId: id }] },
      });
    },
  );

  // 【補足】検証内容: 空文字・'/' や空白を含む・513 文字以上の識別子は、要求でも定義（マニフェスト）でも拒否する。
  it.each(['', 'a/b', 'a b', 'a'.repeat(513)])(
    'still rejects invalid Hook identifiers (%s)',
    (id) => {
      expect(() =>
        parseManagedHookControl({ ...request(), operationId: id }),
      ).toThrow('managed_hook_invalid');
      expect(() => runtime([{ ...definition(), hookId: id }])).toThrow(
        'managed_hook_manifest_invalid',
      );
    },
  );

  // 【補足】検証内容: description / statusMessage（説明・実行中表示用のメタデータ）を、
  // コマンド・HTTP・プロンプト・関数の全フック種別で受け入れること。
  it('accepts description and statusMessage metadata across all hook types', () => {
    const hooks: ManagedHookDefinition[] = [
      {
        ...definition(),
        hookId: 'cmd',
        config: {
          type: HookType.Command,
          command: 'echo test',
          description: 'A command hook description',
          statusMessage: 'Executing command hook...',
          timeout: 5000,
        },
      },
      {
        ...definition(),
        hookId: 'http',
        config: {
          type: HookType.Http,
          url: 'http://127.0.0.1:8080/hook',
          description: 'An HTTP hook description',
          statusMessage: 'Calling HTTP endpoint...',
          timeout: 5000,
        },
      },
      {
        ...definition(),
        hookId: 'prompt',
        config: {
          type: HookType.Prompt,
          prompt: 'review this',
          description: 'A prompt hook description',
          statusMessage: 'Prompting model...',
          timeout: 5000,
        },
      },
      {
        ...definition(),
        hookId: 'fn',
        config: {
          type: HookType.Function,
          name: 'handlerFunc',
          description: 'A function hook description',
          statusMessage: 'Running function handler...',
          timeout: 5000,
        },
        handler: {
          handlerId: 'h1',
          handlerRevision: 1,
          modulePath: path.join(directory, 'handler.js'),
          exportName: 'handle',
        },
      },
    ];

    expect(() => runtime(hooks)).not.toThrow();
  });

  // 【補足】検証内容（it.each で 4 パターン）: HTTP フックの URL 内の ${変数} 展開（interpolation）が、
  // 通常の CLI（native）と同じ規則で行われること。
  // - allowed: allowedEnvVars に列挙された変数だけ展開される（/hooks/acme）
  // - unlisted: 列挙されていなければ空文字になる
  // - internal secret: QWEN_SERVER_TOKEN のような内部の秘密値は、列挙されていても展開しない（漏えい防止）
  // - one interpolation: 展開は 1 回だけで、値の中の ${HOOK_OTHER} を再帰的に展開しない（URL エンコードされて残る）
  // 実際にローカル HTTP サーバーを立て、届いたパスを paths に記録して比較する。再送しても送信は 1 回のまま。
  it.each([
    {
      name: 'allowed',
      variable: 'HOOK_TENANT',
      value: 'acme',
      allowed: true,
      path: '/hooks/acme',
    },
    {
      name: 'unlisted',
      variable: 'HOOK_TENANT',
      value: 'acme',
      allowed: false,
      path: '/hooks/',
    },
    {
      name: 'internal secret',
      variable: 'QWEN_SERVER_TOKEN',
      value: 'secret',
      allowed: true,
      path: '/hooks/',
    },
    {
      name: 'one interpolation',
      variable: 'HOOK_TENANT',
      value: '${HOOK_OTHER}',
      allowed: true,
      path: '/hooks/$%7BHOOK_OTHER%7D',
    },
  ])(
    'dispatches the native interpolated URL ($name)',
    async ({ variable, value, allowed, path: expectedPath }) => {
      vi.stubEnv(variable, value);
      vi.stubEnv('HOOK_OTHER', 'recursive');
      const paths: string[] = [];
      const server = createServer((req, res) => {
        paths.push(req.url!);
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"continue":true}');
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No port');
      const instance = runtime([
        {
          ...definition(),
          config: {
            type: HookType.Http,
            url: `http://127.0.0.1:${address.port}/hooks/\${${variable}}`,
            allowedEnvVars: allowed ? [variable, 'HOOK_OTHER'] : [],
          },
        },
      ]);
      try {
        const call = request();
        await instance.control('runtime-session', call);
        expect(await settled(instance)).toMatchObject({
          state: 'settled',
          result: { success: true, outcome: 'success' },
        });
        expect(await instance.control('runtime-session', call)).toMatchObject({
          state: 'settled',
        });
        expect(paths).toEqual([expectedPath]);
        expect(instance.hasHolds('runtime-session')).toBe(false);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  // 【補足】検証内容: 変数展開の結果、ホストが社内ネットワーク（10.x）やクラウドのメタデータサーバー（169.254.169.254、
  // 100.100.100.200）になる場合、通常の CLI と同じ SSRF（サーバーサイドリクエストフォージェリ）対策で拒否され、
  // fetch は一切呼ばれない。結果は非ブロッキングエラー（non_blocking_error）で確定する。
  it.each(['10.0.0.1', '169.254.169.254', '100.100.100.200'])(
    'retains native SSRF refusal after interpolating host %s',
    async (host) => {
      vi.stubEnv('HOOK_HOST', host);
      const fetch = vi.spyOn(globalThis, 'fetch');
      const instance = runtime([
        {
          ...definition(),
          config: {
            type: HookType.Http,
            url: 'http://${HOOK_HOST}/hook',
            allowedEnvVars: ['HOOK_HOST'],
          },
        },
      ]);
      await instance.control('runtime-session', request());
      expect(await settled(instance)).toMatchObject({
        state: 'settled',
        result: { success: false, outcome: 'non_blocking_error' },
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(instance.hasHolds('runtime-session')).toBe(false);
    },
  );

  // 【補足】検証内容（PreToolUse と PermissionRequest の 2 イベント）: 同時実行数と記録量の上限（クォータ）。
  // 1. 17 件同時に要求すると、16 件（MANAGED_HOOK_MAX_RUNNING 相当）が running、17 件目は送信せずに失敗で確定
  // 2. 4096 件目までは許可（grant）を記録しつつ拒否結果を返す（install は 4096 回）
  // 3. それを超えると grant も記録せず、fail-closed のブロック応答（continue: false / decision: 'block'、
  //    PermissionRequest では deny + interrupt）を返し、その操作は状態としては 'outcome_unknown'
  // 4. 既存の結果は追い出されず（eviction しない）、再送には元の結果を返す
  // メモリを無制限に使わないための上限と、上限超過時に安全側（ブロック）へ倒す設計の確認。
  // HttpHookRunner.execute は pending が解決するまで終わらないモックにして、実行中の状態を作っている。
  it.each([HookEventName.PreToolUse, HookEventName.PermissionRequest])(
    'retains quota refusals without dispatch or eviction and bounds grant storage (%s)',
    async (eventName) => {
      const hookRequest = (id: string) => {
        const operation = request(id);
        operation.input.hook_event_name = eventName;
        return operation;
      };
      let release!: () => void;
      const pending = new Promise<void>((resolve) => (release = resolve));
      const execute = vi
        .spyOn(HttpHookRunner.prototype, 'execute')
        .mockImplementation(async () => {
          await pending;
          return {
            hookConfig: {
              type: HookType.Http,
              url: 'https://example.com/hook',
            },
            eventName,
            success: true,
            outcome: 'success',
            httpRequestState: 'response_received',
            duration: 1,
          };
        });
      const install = vi.spyOn(ManagedOperationGrantGate.prototype, 'install');
      const instance = runtime([
        {
          ...definition(),
          eventName,
          failClosed: false,
          config: { type: HookType.Http, url: 'https://example.com/hook' },
        },
      ]);
      const calls = Array.from({ length: 17 }, (_, index) =>
        hookRequest(`call-${index}`),
      );
      try {
        const admitted = await Promise.all(
          calls.map((call) => instance.control('runtime-session', call)),
        );
        expect(
          admitted.slice(0, 16).every((view) => view.state === 'running'),
        ).toBe(true);
        const refused = admitted[16];
        expect(refused).toMatchObject({
          state: 'settled',
          result: { success: false, outcome: 'non_blocking_error' },
        });
        expect(await settled(instance, calls[16].operationId)).toEqual(refused);
        expect(execute).toHaveBeenCalledTimes(16);
        for (let index = 17; index < 4096; index++)
          expect(
            (
              await instance.control(
                'runtime-session',
                hookRequest(`call-${index}`),
              )
            ).result?.success,
          ).toBe(false);
        expect(install).toHaveBeenCalledTimes(4096);
        release();
        const original = await settled(instance, calls[0].operationId);
        expect(original.result?.success).toBe(true);
        expect(await instance.control('runtime-session', calls[0])).toEqual(
          original,
        );
        expect(await instance.control('runtime-session', calls[16])).toEqual(
          refused,
        );
        for (let index = 4096; index < 4100; index++)
          expect(
            await instance.control(
              'runtime-session',
              hookRequest(`call-${index}`),
            ),
          ).toMatchObject({
            state: 'settled',
            result: {
              success: false,
              outcome: 'blocking',
              output: {
                continue: false,
                decision: 'block',
                ...(eventName === HookEventName.PermissionRequest
                  ? {
                      hookSpecificOutput: {
                        decision: { behavior: 'deny', interrupt: true },
                      },
                    }
                  : {}),
              },
            },
          });
        expect(install).toHaveBeenCalledTimes(4096);
        expect(execute).toHaveBeenCalledTimes(16);
        expect(instance.hasHolds('runtime-session')).toBe(false);
        expect((await settled(instance, 'call-4096')).state).toBe(
          'outcome_unknown',
        );
      } finally {
        release();
      }
    },
  );

  // 【補足】検証内容（コマンド/HTTP × キャンセル/期限切れ の 4 パターン）: 実行直前の最終的な所有者確認（2 回目の lookup）の
  // 最中にキャンセルされる、または許可の期限が切れた場合、実際には送信・実行せずに確定する
  // （キャンセルなら 'cancelled'、期限切れなら 'non_blocking_error'）。counter ファイルが作られないことで「未実行」を確認する。
  it.each([
    [HookType.Command, 'cancel'],
    [HookType.Http, 'cancel'],
    [HookType.Command, 'expire'],
    [HookType.Http, 'expire'],
  ] as const)(
    'settles %s after %s during final owner lookup without dispatch',
    async (type, action) => {
      let lookups = 0;
      let release!: () => void;
      const lookup = new Promise<void>((resolve) => (release = resolve));
      const hook: ManagedHookDefinition = {
        ...definition(),
        ...(type === HookType.Http
          ? { config: { type, url: 'https://example.com/hook' } }
          : {}),
      };
      const instance = new ManagedHookRuntime(
        { ...key, workspaceGeneration: '1' },
        async () => {
          if (++lookups === 2) await lookup;
          return directory;
        },
        {
          version: 1,
          catalogs: [
            {
              ...pin,
              tenantId: key.tenantId,
              workspaceId: key.workspaceId,
              hooks: [hook],
            },
          ],
        },
      );
      runtimes.push(instance);
      const http = vi.spyOn(HttpHookRunner.prototype, 'execute');
      const call = request();
      await instance.control('runtime-session', call);
      expect(lookups).toBe(2);
      if (action === 'cancel')
        await instance.control('runtime-session', {
          kind: 'hook-cancel',
          sessionKey: key,
          operationId: 'cancel',
          targetOperationId: 'execution',
        });
      else vi.spyOn(Date, 'now').mockReturnValue(call.grant.expiresAt + 1);
      release();
      expect(await settled(instance)).toMatchObject({
        state: 'settled',
        result: {
          outcome: action === 'cancel' ? 'cancelled' : 'non_blocking_error',
        },
      });
      expect(instance.hasHolds('runtime-session')).toBe(false);
      expect(http).not.toHaveBeenCalled();
      await expect(readFile(path.join(directory, 'counter'))).rejects.toThrow();
    },
  );

  // 【補足】検証内容（cgroup 環境のみ）: 同じ要求を同時に 2 回送っても、解決済みディレクトリでコマンドは 1 回だけ実行され
  // （counter が 'x' 1 文字）、再送には元の結果（receipt）をそのまま返す。内容が違う同じ operationId は conflict で拒否。
  it.skipIf(!hasCgroup)(
    'executes once in the resolved directory and replays the original receipt',
    async () => {
      const instance = runtime();
      const call = request();
      await Promise.all([
        instance.control('runtime-session', call),
        instance.control('runtime-session', call),
      ]);
      const result = await settled(instance);
      expect(result).toMatchObject({
        state: 'settled',
        result: { success: true, outcome: 'success' },
      });
      expect(await instance.control('runtime-session', call)).toEqual(result);
      expect(await readFile(path.join(directory, 'counter'), 'utf8')).toBe('x');
      expect(instance.hasHolds('runtime-session')).toBe(false);
      await expect(
        instance.control('runtime-session', {
          ...call,
          input: { ...call.input, timestamp: 'changed' },
        }),
      ).rejects.toThrow('operation_conflict');
    },
  );
  // 【補足】検証内容（cgroup 環境のみ）: async フックで、シェル本体がすぐ終わってもバックグラウンドの子孫プロセスが
  // 終わるまでは所有（hold）を保持し続けること。cgroup で子孫まで追跡できるからこそ可能な挙動。
  it.skipIf(!hasCgroup)(
    'keeps async ownership until descendants finish after their shell exits',
    async () => {
      const instance = runtime([
        {
          ...definition(),
          async: true,
          config: {
            type: HookType.Command,
            command: '(sleep 0.2; printf x >> counter) >/dev/null 2>&1 &',
            timeout: 5000,
          },
        },
      ]);
      expect((await instance.control('runtime-session', request())).state).toBe(
        'running',
      );
      expect(instance.hasHolds('runtime-session')).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(instance.hasHolds('runtime-session')).toBe(true);
      expect((await settled(instance)).state).toBe('settled');
      expect(await readFile(path.join(directory, 'counter'), 'utf8')).toBe('x');
    },
  );
  // 【補足】検証内容: cgroup が使えない（QWEN_MANAGED_HOOK_CGROUP_ROOT が空）場合、コマンドフックは実行せず
  // 'managed_hook_command_isolation_unavailable' で確定する（隔離できないなら実行しない＝fail closed）。
  // その「未開始」の結果は再送やキャンセルに対しても同じものを返し、counter ファイルも作られない。
  it('retains a not-started receipt when command isolation is unavailable', async () => {
    vi.stubEnv('QWEN_MANAGED_HOOK_CGROUP_ROOT', '');
    const instance = runtime();
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(receipt).toEqual({
      operationId: call.operationId,
      state: 'settled',
      error: { code: 'managed_hook_command_isolation_unavailable' },
    });
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
    expect(
      await instance.control('runtime-session', {
        kind: 'hook-cancel',
        sessionKey: key,
        operationId: 'cancel',
        targetOperationId: call.operationId,
      }),
    ).toEqual(receipt);
    expect(instance.hasHolds('runtime-session')).toBe(false);
    await expect(readFile(path.join(directory, 'counter'))).rejects.toThrow();
  });
  // 【補足】検証内容: カタログ（hook-catalog）の応答には、実行用の詳細（コマンド文字列・env の秘密値）を含めず、
  // type と name だけを返す。デプロイの中身（recipe）を管理側の画面などに漏らさないため。
  it('hides deployment recipes from catalogs', async () => {
    const instance = runtime([
      {
        ...definition(),
        config: {
          type: HookType.Command,
          name: 'display',
          command: 'private-command',
          env: { SECRET: 'private-secret' },
        },
      },
    ]);
    const view = await instance.control('runtime-session', {
      kind: 'hook-catalog',
      pin,
      operationId: 'catalog',
      sessionKey: key,
    });
    expect(view.catalog?.hooks[0].config).toEqual({
      type: 'command',
      name: 'display',
    });
    expect(JSON.stringify(view)).not.toContain('private-');
  });
  // 【補足】検証内容: description / statusMessage などの表示用メタデータは受け入れてワーカー内部（resolvePinnedCatalog）には保持するが、
  // カタログ応答には出さない。例外はプロンプトフックで、prompt 本文とメタデータをカタログに含める
  // （プロンプトはモデル呼び出し側＝ハーネスで評価されるため、内容が必要【推測】）。
  // 関数フックのカタログには handler の ID と版だけを出し、モジュールパスは出さない。
  it('accepts display metadata and keeps it inside the worker except for prompt catalogs', async () => {
    const metadata = {
      description: 'Collect tool output as session artifacts',
      statusMessage: 'Collecting artifacts',
    };
    const catalog = async (instance: ManagedHookRuntime, operationId: string) =>
      instance.control('runtime-session', {
        kind: 'hook-catalog',
        pin,
        operationId,
        sessionKey: key,
      });
    const command = runtime([
      {
        ...definition(),
        config: {
          type: HookType.Command,
          name: 'artifact-adapter',
          command: 'printf x',
          ...metadata,
        },
      },
    ]);
    expect(command.resolvePinnedCatalog(pin).hooks[0]?.config).toMatchObject({
      command: 'printf x',
      ...metadata,
    });
    const commandView = await catalog(command, 'catalog-command');
    expect(commandView.catalog?.hooks[0].config).toEqual({
      type: 'command',
      name: 'artifact-adapter',
    });
    expect(JSON.stringify(commandView)).not.toContain('Collect');
    const http = runtime([
      {
        ...definition(),
        config: {
          type: HookType.Http,
          name: 'artifact-adapter',
          url: 'https://example.com/hooks/artifact',
          ...metadata,
        },
      },
    ]);
    expect(http.resolvePinnedCatalog(pin).hooks[0]?.config).toMatchObject({
      url: 'https://example.com/hooks/artifact',
      ...metadata,
    });
    const httpView = await catalog(http, 'catalog-http');
    expect(httpView.catalog?.hooks[0].config).toEqual({
      type: 'http',
      name: 'artifact-adapter',
    });
    expect(JSON.stringify(httpView)).not.toContain('Collect');
    const prompt = runtime([
      {
        ...definition(),
        config: {
          type: HookType.Prompt,
          name: 'artifact-adapter',
          prompt: 'Review the tool output.',
          ...metadata,
        },
      },
    ]);
    expect(prompt.resolvePinnedCatalog(pin).hooks[0]?.config).toMatchObject(
      metadata,
    );
    expect(
      (await catalog(prompt, 'catalog-prompt')).catalog?.hooks[0].config,
    ).toEqual({
      type: 'prompt',
      name: 'artifact-adapter',
      prompt: 'Review the tool output.',
      ...metadata,
    });
    const fn = runtime([
      {
        ...definition(),
        config: {
          type: 'function',
          name: 'artifact-adapter',
          timeout: 1000,
          ...metadata,
        },
        handler: {
          handlerId: 'context',
          handlerRevision: 1,
          modulePath: path.join(directory, 'handler.mjs'),
          exportName: 'registered',
        },
      },
    ]);
    expect(fn.resolvePinnedCatalog(pin).hooks[0]?.config).toMatchObject(
      metadata,
    );
    const fnView = await catalog(fn, 'catalog-function');
    expect(fnView.catalog?.hooks[0].config).toEqual({
      type: 'function',
      name: 'artifact-adapter',
    });
    expect(fnView.catalog?.hooks[0].handler).toEqual({
      handlerId: 'context',
      handlerRevision: 1,
    });
    expect(JSON.stringify(fnView)).not.toContain('Collect');
  });
  // 【補足】検証内容: HTTP フックの if 条件（例: 'Bash(git *)'＝git コマンドの時だけ発火）を受け入れ、ワーカー内部に保持するが
  // カタログには出さない。文字列でない if は定義エラーで拒否する。
  it('accepts an HTTP if condition and keeps it inside the worker', async () => {
    const instance = runtime([
      {
        ...definition(),
        config: {
          type: HookType.Http,
          name: 'artifact-adapter',
          url: 'https://example.com/hooks/artifact',
          if: 'Bash(git *)',
        },
      },
    ]);
    expect(instance.resolvePinnedCatalog(pin).hooks[0]?.config).toMatchObject({
      url: 'https://example.com/hooks/artifact',
      if: 'Bash(git *)',
    });
    const view = await instance.control('runtime-session', {
      kind: 'hook-catalog',
      pin,
      operationId: 'catalog-http-if',
      sessionKey: key,
    });
    expect(view.catalog?.hooks[0].config).toEqual({
      type: 'http',
      name: 'artifact-adapter',
    });
    expect(JSON.stringify(view)).not.toContain('Bash(git');
    expect(() =>
      runtime([
        {
          ...definition(),
          config: {
            type: HookType.Http,
            url: 'https://example.com/hooks/artifact',
            if: 1,
          } as unknown as ManagedHookDefinition['config'],
        },
      ]),
    ).toThrow('managed_hook_manifest_invalid');
  });
  // 【補足】検証内容: 文字列でない description / statusMessage は定義エラー、未知の設定項目（unexpected）は形式エラーで拒否する。
  // 未知の項目を黙って無視すると、利用者の意図した制限が効いていないことに気づけないため厳格にしている。
  it('rejects non-string display metadata and unknown hook config fields', () => {
    for (const field of ['description', 'statusMessage'] as const)
      expect(() =>
        runtime([
          {
            ...definition(),
            config: {
              type: HookType.Command,
              command: 'printf x',
              [field]: 1,
            },
          },
        ]),
      ).toThrow('managed_hook_manifest_invalid');
    expect(() =>
      runtime([
        {
          ...definition(),
          config: {
            type: HookType.Command,
            command: 'printf x',
            unexpected: 'no',
          } as unknown as ManagedHookDefinition['config'],
        },
      ]),
    ).toThrow('managed_hook_invalid');
  });
  // 【補足】検証内容: 次の要求はすべて拒否され、コマンドは実行されない（counter ファイルが無い）。
  // - 無効なセッション / 未知のランタイムセッション → 'session_unavailable'
  // - 別ワークスペースのキー → 'scope_conflict'
  // - 入力の session_id がキーと食い違う → 'managed_hook_invalid'
  // - 許可（grant）の種別違い・操作 ID 違い・古いワークスペース世代・期限切れ・許可段階（phases）違い → 'grant_invalid'
  it('rejects inactive, cross-workspace, cross-session, expired and wrongly scoped calls', async () => {
    const instance = runtime();
    const call = request();
    await expect(
      runtime(undefined, false).control('runtime-session', call),
    ).rejects.toThrow('session_unavailable');
    await expect(instance.control('other-runtime', call)).rejects.toThrow(
      'session_unavailable',
    );
    await expect(
      instance.control('runtime-session', {
        ...call,
        sessionKey: { ...key, workspaceId: 'other' },
      }),
    ).rejects.toThrow('scope_conflict');
    await expect(
      instance.control('runtime-session', {
        ...call,
        input: { ...call.input, session_id: 'other' },
      }),
    ).rejects.toThrow('managed_hook_invalid');
    for (const grant of [
      { ...call.grant, domain: 'mcp_operation' },
      { ...call.grant, operationId: 'other' },
      { ...call.grant, workspaceGeneration: 'old' },
      { ...call.grant, expiresAt: Date.now() - 1 },
      {
        ...call.grant,
        resourceScope: { ...call.grant.resourceScope, phases: ['discover'] },
      },
    ])
      await expect(
        instance.control('runtime-session', { ...call, grant }),
      ).rejects.toThrow('grant_invalid');
    await expect(readFile(path.join(directory, 'counter'))).rejects.toThrow();
  });
  // 【補足】検証内容: HTTP 送信の結果に httpRequestState（応答を受け取ったか）が無い＝相手に届いたか分からない場合は、
  // 状態を 'outcome_unknown' として保持し、再送要求が来ても二度と送信しない（execute は 1 回）。
  // 結果が不明な間は hold（ワークスペースを手放さない保持）を続ける。
  it('retains unknown HTTP sends and never resends the same effect', async () => {
    const execute = vi
      .spyOn(HttpHookRunner.prototype, 'execute')
      .mockResolvedValue({
        hookConfig: { type: HookType.Http, url: 'https://example.com/hook' },
        eventName: HookEventName.PreToolUse,
        success: true,
        outcome: 'non_blocking_error',
        duration: 1,
        output: { continue: true },
      });
    const instance = runtime([
      {
        ...definition(),
        config: { type: HookType.Http, url: 'https://example.com/hook' },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    expect((await settled(instance)).state).toBe('outcome_unknown');
    await instance.control('runtime-session', call);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(instance.hasHolds('runtime-session')).toBe(true);
  });
  // 【補足】検証内容: 応答を受け取った上での失敗（response_received + non_blocking_error）は「結果が分かっている」ので確定させ、
  // 失敗をどう扱うか（処理を止めるか続けるか）は論理側の fail ポリシー（failClosed）に任せる。hold も解放される。
  it('settles received HTTP failures so the logical fail policy can decide', async () => {
    vi.spyOn(HttpHookRunner.prototype, 'execute').mockResolvedValue({
      hookConfig: { type: HookType.Http, url: 'https://example.com/hook' },
      eventName: HookEventName.PreToolUse,
      success: true,
      outcome: 'non_blocking_error',
      httpRequestState: 'response_received',
      duration: 1,
      output: { continue: true },
    });
    const instance = runtime([
      {
        ...definition(),
        config: { type: HookType.Http, url: 'https://example.com/hook' },
      },
    ]);
    await instance.control('runtime-session', request());
    expect(await settled(instance)).toMatchObject({
      state: 'settled',
      result: { outcome: 'non_blocking_error' },
    });
    expect(instance.hasHolds('runtime-session')).toBe(false);
  });

  // 【補足】検証内容（4 パターン）: HTTP フックの送信後にキャンセルしても、すぐには確定せず完了の証拠を待つ。
  // - response: 応答が届けば 'settled'（成功）で確定し、hold を解放
  // - timeout / lost-reply（接続切断）/ shutdown（close）: 相手が処理したか不明なので 'outcome_unknown' として保持し、hold を続ける
  // いずれも送信は 1 回だけ（calls === 1）で、再送要求には同じ receipt を返す。
  // 「キャンセルした＝相手で何も起きていない」とは言えないため、証拠なしに確定させない設計。
  it.each(['response', 'timeout', 'lost-reply', 'shutdown'])(
    'waits for HTTP completion evidence after cancel (%s)',
    async (completion) => {
      let response!: ServerResponse;
      let calls = 0;
      let started!: () => void;
      const dispatched = new Promise<void>((resolve) => (started = resolve));
      const server = createServer((req, res) => {
        req.resume();
        response = res;
        calls++;
        started();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No port');
      const instance = runtime([
        {
          ...definition(),
          config: {
            type: HookType.Http,
            url: `http://127.0.0.1:${address.port}/hook`,
            timeout: completion === 'timeout' ? 1 : 60,
          },
        },
      ]);
      const call = request();
      try {
        await instance.control('runtime-session', call);
        await dispatched;
        expect(
          await instance.control('runtime-session', {
            kind: 'hook-cancel',
            sessionKey: key,
            operationId: 'cancel',
            targetOperationId: call.operationId,
          }),
        ).toMatchObject({ state: 'running' });
        expect(instance.hasHolds('runtime-session')).toBe(true);
        if (completion === 'response') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end('{"continue":false}');
        } else if (completion === 'lost-reply') response.destroy();
        else if (completion === 'shutdown') await instance.close();
        const receipt = await settled(instance);
        if (completion === 'response')
          expect(receipt).toMatchObject({
            state: 'settled',
            result: { outcome: 'success', output: { continue: false } },
          });
        else expect(receipt.state).toBe('outcome_unknown');
        expect(instance.hasHolds('runtime-session')).toBe(
          completion !== 'response',
        );
        expect(await instance.control('runtime-session', call)).toEqual(
          receipt,
        );
        expect(calls).toBe(1);
      } finally {
        await instance.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  // 【補足】検証内容: URL が不正で HTTP ランナーの生成自体が失敗した場合、送信していないことが明らかなので
  // 非ブロッキングエラーで確定し、再送でも同じ結果を返して実行しない。hold も残さない。
  it('settles an HTTP runner construction failure without dispatch or replay', async () => {
    const execute = vi.spyOn(HttpHookRunner.prototype, 'execute');
    const instance = runtime([
      {
        ...definition(),
        config: {
          type: HookType.Http,
          url: String.raw`https://example.com/\.[`,
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(receipt).toMatchObject({
      state: 'settled',
      result: { success: false, outcome: 'non_blocking_error' },
    });
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
    expect(execute).not.toHaveBeenCalled();
    expect(instance.hasHolds('runtime-session')).toBe(false);
  });

  // 【補足】検証内容（cgroup 環境のみ）: 実行中のコマンド（sleep 30）をキャンセルすると、cgroup 内のプロセスが
  // すべて終了した（drain した）ことを確認してから 'cancelled' で確定し、hold を解放する。
  it.skipIf(!hasCgroup)(
    'settles cancellation only after the execution cgroup has drained',
    async () => {
      const instance = runtime([
        {
          ...definition(),
          config: {
            type: HookType.Command,
            command: 'printf start > started; sleep 30',
            timeout: 60_000,
          },
        },
      ]);
      await instance.control('runtime-session', request());
      await vi.waitFor(async () =>
        expect(await readFile(path.join(directory, 'started'), 'utf8')).toBe(
          'start',
        ),
      );
      await instance.control('runtime-session', {
        kind: 'hook-cancel',
        operationId: 'cancel',
        sessionKey: key,
        targetOperationId: 'execution',
      });
      expect(await settled(instance)).toMatchObject({
        state: 'settled',
        result: { outcome: 'cancelled' },
      });
      expect(instance.hasHolds('runtime-session')).toBe(false);
    },
  );
  // 【補足】検証内容: 関数フック（type: 'function'）は、信頼されたモジュール（handler.mjs）から exportName の登録オブジェクトを読み込み、
  // handlerRevision が一致すれば callback を実行する。input.cwd には要求の値ではなく解決済みディレクトリが渡る。
  // export が存在しなければ 'managed_hook_handler_unavailable' で確定し、何も実行しない。
  it('reconstructs trusted handlers and reports missing exports without dispatch', async () => {
    const modulePath = path.join(directory, 'handler.mjs');
    await writeFile(
      modulePath,
      'export const registered = { handlerRevision: 2, callback: async input => ({continue: true, systemMessage: input.cwd}) };',
    );
    const hook: ManagedHookDefinition = {
      ...definition(),
      config: { type: 'function', timeout: 1000 },
      handler: {
        handlerId: 'registered',
        handlerRevision: 2,
        modulePath,
        exportName: 'registered',
      },
    };
    const instance = runtime([hook]);
    await instance.control('runtime-session', request());
    expect(await settled(instance)).toMatchObject({
      state: 'settled',
      result: { output: { systemMessage: directory } },
    });
    const missing = runtime([
      { ...hook, handler: { ...hook.handler!, exportName: 'missing' } },
    ]);
    await missing.control('runtime-session', request());
    expect(await settled(missing)).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_handler_unavailable' },
    });
  });
  // 【補足】検証内容（4 パターン）: 関数フックの「中断できたことの証明」は、コールバックが実際に終わったことと結び付ける。
  // テスト用ハンドラーは開始時に counter へ 'started'、終了時（finally）に 'settled' を書く。
  // - resolve-on-abort / reject-on-abort: 中断シグナル（AbortSignal）に応じて終わる → 'cancelled' で確定、hold 解放
  // - finish-after-timeout: 中断せず、タイムアウト（10ms）後に 50ms で自然終了 → 'timeout' で確定（評価失敗のエラーコードは付かない）
  // - ignore-abort: 中断を無視して終わらない → 'outcome_unknown' のまま hold を保持。
  //   テスト側からモジュールの release() を呼んで終わらせ、'settled' が書かれることを確認する
  // いずれも「コールバックが終わっていないのに中断済みと報告しない」ことが要点。
  it.each([
    'resolve-on-abort',
    'reject-on-abort',
    'ignore-abort',
    'finish-after-timeout',
  ])(
    'keeps function interruption proof tied to callback completion (%s)',
    async (behavior) => {
      const modulePath = path.join(directory, 'cancel-handler.mjs');
      await writeFile(
        modulePath,
        `
        import { appendFileSync } from 'node:fs';
        import { setTimeout as delay } from 'node:timers/promises';
        let finish;
        export const release = () => finish();
        export const registered = { handlerRevision: 1, callback: async (input, context) => {
          appendFileSync(input.cwd + '/counter', 'started\\n');
          try {
            await new Promise((resolve, reject) => {
              finish = resolve;
              if (${JSON.stringify(behavior)} === 'finish-after-timeout') setTimeout(resolve, 50);
              else if (${JSON.stringify(behavior)} !== 'ignore-abort') {
                const stop = () => ${JSON.stringify(behavior)} === 'reject-on-abort'
                  ? reject(new DOMException('cancelled', 'AbortError')) : resolve();
                context.signal.addEventListener('abort', stop, { once: true });
                if (context.signal.aborted) stop();
              }
            });
            return { continue: true };
          } finally {
            await delay(10);
            appendFileSync(input.cwd + '/counter', 'settled\\n');
          }
        }};
      `,
      );
      const instance = runtime([
        {
          ...definition(),
          config: {
            type: 'function',
            timeout: behavior === 'finish-after-timeout' ? 10 : 8000,
          },
          handler: {
            handlerId: 'cancel-handler',
            handlerRevision: 1,
            modulePath,
            exportName: 'registered',
          },
        },
      ]);
      const call = request();
      await instance.control('runtime-session', call);
      await vi.waitFor(async () => {
        const trace = await readFile(path.join(directory, 'counter'), 'utf8');
        if (behavior === 'finish-after-timeout')
          expect(trace).toContain('started\n');
        else expect(trace).toBe('started\n');
      });
      if (behavior !== 'finish-after-timeout')
        await instance.control('runtime-session', {
          kind: 'hook-cancel',
          sessionKey: key,
          operationId: 'cancel',
          targetOperationId: call.operationId,
        });
      const receipt = await settled(instance);
      if (behavior === 'ignore-abort') {
        expect(receipt.state).toBe('outcome_unknown');
        expect(instance.hasHolds('runtime-session')).toBe(true);
        expect(await instance.control('runtime-session', call)).toEqual(
          receipt,
        );
        expect(await readFile(path.join(directory, 'counter'), 'utf8')).toBe(
          'started\n',
        );
        const module = (await import(pathToFileURL(modulePath).href)) as {
          release: () => void;
        };
        module.release();
        await vi.waitFor(async () => {
          expect(await readFile(path.join(directory, 'counter'), 'utf8')).toBe(
            'started\nsettled\n',
          );
        });
      } else {
        expect(receipt).toMatchObject({
          state: 'settled',
          result: {
            success: false,
            outcome:
              behavior === 'finish-after-timeout' ? 'timeout' : 'cancelled',
          },
        });
        if (behavior === 'finish-after-timeout')
          // The callback-phase timeout is a real result, not an evaluation
          // failure receipt: pins that the import floor let evaluation finish.
          // 日本語
          // コールバック段階のタイムアウトは「評価失敗」の receipt ではなく正当な結果である。
          // これにより、import の下限時間（floor）がモジュール評価を完了させたことを固定的に確認している。
          expect(receipt.error?.code).toBeUndefined();
        expect(instance.hasHolds('runtime-session')).toBe(false);
        expect(await instance.control('runtime-session', call)).toEqual(
          receipt,
        );
        expect(await readFile(path.join(directory, 'counter'), 'utf8')).toBe(
          'started\nsettled\n',
        );
      }
    },
  );

  // 【補足】検証内容: トップレベル await で永久に終わらないモジュール（stuck-handler）は、タイムアウト後に
  // 'managed_hook_module_evaluation_timeout' で確定する。ただし評価自体はまだ生きているので hold は残る。
  it('fails a function handler whose module never settles within its timeout', async () => {
    const modulePath = path.join(directory, 'stuck-handler.mjs');
    await writeFile(
      modulePath,
      `await new Promise(() => {});
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 50 },
        handler: {
          handlerId: 'stuck',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    const startedAt = Date.now();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    // Bounds receipt latency: this case's operative budget is the 500ms floor,
    // so it only catches budgets over 2s; the manifest-timeout direction above
    // the floor is pinned by the 'manifest timeout governs' case below.
    // 日本語
    // receipt が返るまでの遅延に上限を設ける。このケースで効いている予算は 500ms の下限（floor）なので、
    // ここで検出できるのは 2 秒を超える予算だけ。下限を上回るマニフェストのタイムアウト側の挙動は、
    // 下の「manifest timeout governs」のケースで固定的に確認している。
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    // An abandoned evaluation is not a failed import and must not produce the
    // not_started_proven certification.
    // 日本語
    // 放棄された評価は「import の失敗」ではないので、not_started_proven（未開始の証明）を付けてはならない。
    expect(receipt).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_module_evaluation_timeout' },
    });
    // The evaluation is still live and never settles, so the hold stays.
    // 日本語
    // 評価はまだ生きていて決して終わらないため、hold は残り続ける。
    expect(instance.hasHolds('runtime-session')).toBe(true);
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
  });
  // 【補足】検証内容: 終わらないモジュール評価が同時実行上限（MANAGED_HOOK_MAX_RUNNING）件ぶんあっても、
  // タイムアウトで放棄された評価は実行枠（admission slot）を返すので、次の操作も受け入れられる。
  // hold は残るが、枠は空く。もし「保持中の評価」まで枠として数えると、次の操作がクォータ拒否になってしまう。
  it('keeps admitting operations after abandoned evaluations release their slots', async () => {
    const modulePath = path.join(directory, 'stuck-admission-handler.mjs');
    await writeFile(
      modulePath,
      `await new Promise(() => {});
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 10 },
        handler: {
          handlerId: 'stuck',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const stuck = Array.from({ length: MANAGED_HOOK_MAX_RUNNING }, (_, index) =>
      request(`stuck-${index}`),
    );
    await Promise.all(
      stuck.map((call) => instance.control('runtime-session', call)),
    );
    for (const call of stuck) {
      expect(await settled(instance, call.operationId)).toMatchObject({
        state: 'settled',
        error: { code: 'managed_hook_module_evaluation_timeout' },
      });
    }
    // All evaluations are abandoned but still live, so the holds are all
    // retained while the admission slots are free again.
    // 日本語
    // すべての評価は放棄されたがまだ生きているので、hold はすべて保持されたまま、受け入れ枠だけが再び空いている。
    expect(instance.hasHolds('runtime-session')).toBe(true);
    const next = request('after-fences');
    await instance.control('runtime-session', next);
    const receipt = await settled(instance, next.operationId);
    // Widening the admission filter to count held evaluations turns this into
    // the quota refusal, which answers with a result and no error code.
    // 日本語
    // もし受け入れ判定を広げて保持中の評価まで数えると、ここはクォータ拒否（結果あり・エラーコードなし）になってしまう。
    expect(receipt).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_module_evaluation_timeout' },
    });
    expect(receipt.result).toBeUndefined();
  });
  // 【補足】検証内容: モジュール読み込み自体が例外を投げる場合は、タイムアウト（60 秒）を待たずにすぐ
  // 'managed_hook_handler_unavailable' で確定し、hold も残さない（何も実行されていないことが明らかなため）。
  it('fails fast when the handler module itself rejects', async () => {
    const modulePath = path.join(directory, 'broken-handler.mjs');
    await writeFile(
      modulePath,
      `throw new Error('boom');
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 60_000 },
        handler: {
          handlerId: 'broken',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    const startedAt = Date.now();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(receipt).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_handler_unavailable' },
    });
    expect(instance.hasHolds('runtime-session')).toBe(false);
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
  });
  // 【補足】検証内容: 評価開始前に pathToFileURL が同期的に例外を投げても（Windows の UNC パス等）、
  // hold を残さずに 'managed_hook_handler_unavailable' で確定する。ファイル冒頭の urlMock フラグで例外を起こしている。
  it('settles without a hold when pathToFileURL throws before evaluation starts', async () => {
    const modulePath = path.join(directory, 'unc-handler.mjs');
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 60_000 },
        handler: {
          handlerId: 'unc',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    // Windows UNC shapes pass manifest validation and then throw here.
    // 日本語
    // Windows の UNC 形式のパスはマニフェストの検証を通過し、その後ここで例外を投げる。
    urlMock.throwOnPathToFileURL = true;
    const call = request();
    try {
      await instance.control('runtime-session', call);
      const receipt = await settled(instance);
      expect(receipt).toMatchObject({
        state: 'settled',
        error: { code: 'managed_hook_handler_unavailable' },
      });
      expect(instance.hasHolds('runtime-session')).toBe(false);
      expect(await instance.control('runtime-session', call)).toEqual(receipt);
    } finally {
      urlMock.throwOnPathToFileURL = false;
    }
  });
  // 【補足】検証内容: モジュールが Error 以外の値（プロトタイプを持たないオブジェクト）で reject しても、
  // 確定処理が漏れずに 'managed_hook_handler_unavailable' となり、未処理の Promise 拒否（unhandledRejection）も発生しない。
  it('settles a handler module that rejects with a non-Error value', async () => {
    const modulePath = path.join(directory, 'null-reject-handler.mjs');
    await writeFile(
      modulePath,
      `throw Object.create(null);
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 10 },
        handler: {
          handlerId: 'null-reject',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    // The serve path installs no process-level unhandledRejection handler, so
    // record them here: without a total settle path and a terminal handler on
    // the import's derived promise, this rejection escapes and Node exits.
    // 日本語
    // serve の実行経路はプロセス全体の unhandledRejection ハンドラーを入れていないので、ここで記録する。
    // すべての場合を網羅する確定処理と、import から派生した Promise の終端ハンドラーが無いと、
    // この拒否が漏れ出して Node プロセスが終了してしまう。
    const rejections: unknown[] = [];
    const recordRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', recordRejection);
    try {
      const call = request();
      await instance.control('runtime-session', call);
      const receipt = await settled(instance);
      expect(receipt).toMatchObject({
        state: 'settled',
        error: { code: 'managed_hook_handler_unavailable' },
      });
      expect(instance.hasHolds('runtime-session')).toBe(false);
      expect(await instance.control('runtime-session', call)).toEqual(receipt);
      expect(rejections).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', recordRejection);
    }
  });
  // 【補足】検証内容: マニフェストのタイムアウト（10ms）より長いが有限（30ms）のモジュール評価は、
  // 評価用の下限時間（floor、500ms）の内側なので完了でき、成功で確定する。
  it('lets a slow-but-finite module evaluation finish inside its floor', async () => {
    const modulePath = path.join(directory, 'slow-handler.mjs');
    await writeFile(
      modulePath,
      `await new Promise((resolve) => setTimeout(resolve, 30));
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 10 },
        handler: {
          handlerId: 'slow',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(receipt.error?.code).toBeUndefined();
    expect(receipt).toMatchObject({
      state: 'settled',
      result: { success: true },
    });
    expect(instance.hasHolds('runtime-session')).toBe(false);
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
  });
  // 【補足】検証内容: 評価に 1.5 秒かかるモジュールでも、マニフェストのタイムアウト（5 秒）が下限より大きければそちらが適用され、成功する。
  it('lets the manifest timeout govern evaluation above the floor', async () => {
    const modulePath = path.join(directory, 'cold-handler.mjs');
    await writeFile(
      modulePath,
      `await new Promise((resolve) => setTimeout(resolve, 1500));
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 5000 },
        handler: {
          handlerId: 'cold',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    // Evaluation lands between the floor and the manifest timeout, so a bare
    // floor at the budget site turns this red.
    // 日本語
    // 評価は下限とマニフェストのタイムアウトの間に収まるので、予算の計算箇所が単純に下限だけを使っているとここが失敗する。
    expect(receipt.error?.code).toBeUndefined();
    expect(receipt).toMatchObject({
      state: 'settled',
      result: { success: true },
    });
    expect(instance.hasHolds('runtime-session')).toBe(false);
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
  });
  // 【補足】検証内容: 予算超過（900ms）のモジュール評価は一旦タイムアウトで確定し hold を保持するが、
  // 評価が最終的に終わった時点で receipt を「コールバックは実行されなかった（notStarted: true）タイムアウト」に更新して公開し直し、
  // hold を解放する。コールバックは実行されない（counter に 'ran' が書かれない）。
  it('releases the hold once an over-budget evaluation finishes', async () => {
    const modulePath = path.join(directory, 'over-budget-handler.mjs');
    await writeFile(
      modulePath,
      `import { appendFileSync } from 'node:fs';
       await new Promise((resolve) => setTimeout(resolve, 900));
       export const registered = { handlerRevision: 1, callback: async (input) => {
         appendFileSync(input.cwd + '/counter', 'ran\\n');
         return { continue: true };
       } };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 10 },
        handler: {
          handlerId: 'over',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(receipt).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_module_evaluation_timeout' },
    });
    expect(instance.hasHolds('runtime-session')).toBe(true);
    // The fence is not terminal: once the evaluation definitively ends the
    // receipt republishes what is then provable — the callback never ran —
    // as a timeout outcome, so the Harness can reconcile the record instead
    // of tombstoning the Session for the worker's lifetime.
    // 日本語
    // この囲い（fence）は最終状態ではない。評価が確実に終わった時点で、その時に証明できること
    // （コールバックは一度も実行されなかった）を timeout の結果として receipt に再公開する。
    // これによりハーネスは記録を照合でき、ワーカーが生きている間ずっとセッションを墓標（tombstone）扱いにせずに済む。
    await vi.waitFor(
      async () => {
        expect(await instance.control('runtime-session', call)).toMatchObject({
          state: 'settled',
          result: {
            success: false,
            outcome: 'timeout',
            duration: 0,
            notStarted: true,
          },
        });
      },
      { timeout: 3000 },
    );
    expect(instance.hasHolds('runtime-session')).toBe(false);
    // An evaluation that finishes late never dispatches its callback into a
    // settled occurrence.
    // 日本語
    // 遅れて終わった評価が、既に確定済みの実行に対してコールバックを走らせることは決してない。
    await expect(
      readFile(path.join(directory, 'counter'), 'utf8'),
    ).rejects.toThrow();
  });
  // 【補足】検証内容: 予算超過の評価が後から例外で終わった場合、receipt は評価タイムアウトから
  // 'managed_hook_handler_unavailable'（ハンドラー利用不可）に更新され、hold が解放される。
  it('republishes an over-budget evaluation that later rejects as handler unavailable', async () => {
    const modulePath = path.join(directory, 'late-reject-handler.mjs');
    await writeFile(
      modulePath,
      `await new Promise((resolve) => setTimeout(resolve, 900));
       throw new Error('boom');
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 10 },
        handler: {
          handlerId: 'late-reject',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(receipt).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_module_evaluation_timeout' },
    });
    expect(receipt.result).toBeUndefined();
    expect(instance.hasHolds('runtime-session')).toBe(true);
    // The reject arm republishes the one thing then provable — the handler is
    // unavailable — instead of keeping the stale evaluation-timeout fence for
    // the worker's lifetime. hasHolds cannot witness this: it clears either
    // way, so the republished receipt's code is the discriminator.
    // 日本語
    // reject の経路では、その時点で証明できる唯一のこと（ハンドラーが利用できない）を再公開し、
    // 古くなった評価タイムアウトの fence をワーカーの寿命の間ずっと残すことはしない。
    // hasHolds ではこれを判別できない（どちらの場合も解除される）ので、再公開された receipt のエラーコードで見分ける。
    await vi.waitFor(
      async () => {
        expect(await instance.control('runtime-session', call)).toMatchObject({
          state: 'settled',
          error: { code: 'managed_hook_handler_unavailable' },
        });
      },
      { timeout: 3000 },
    );
    expect(instance.hasHolds('runtime-session')).toBe(false);
  });
  // 【補足】検証内容: 終わらないモジュール評価の最中にキャンセルしても、中断（abort）は「完了の証拠」にならないので、
  // 確定的な 'cancelled' にはせず 'managed_hook_module_evaluation_abandoned'（評価を放棄）として結果なしで fence する。
  // hold は残るが、close() が固まらずに終われることも確認する。
  it('fences a stuck module evaluation cancelled mid-evaluation without wedging close', async () => {
    const modulePath = path.join(directory, 'stuck-cancel-handler.mjs');
    await writeFile(
      modulePath,
      `await new Promise(() => {});
       export const registered = { handlerRevision: 1, callback: async () => ({ continue: true }) };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 60_000 },
        handler: {
          handlerId: 'stuck',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    await vi.waitFor(async () => {
      const view = await instance.control('runtime-session', {
        kind: 'hook-status',
        sessionKey: key,
        operationId: 'probe',
        targetOperationId: call.operationId,
      });
      expect(view.state).toBe('running');
    });
    await instance.control('runtime-session', {
      kind: 'hook-cancel',
      sessionKey: key,
      operationId: 'cancel',
      targetOperationId: call.operationId,
    });
    const receipt = await settled(instance);
    // The cancel abandoned a module evaluation that is still running, so the
    // abort is not completion evidence: the receipt carries no result and the
    // host fences the execution as outcome_unknown instead of committing a
    // definite cancellation.
    // 日本語
    // キャンセルはまだ実行中のモジュール評価を放棄しただけなので、中断は完了の証拠にならない。
    // receipt は結果を持たず、ホスト側はその実行を確定的なキャンセルとして記録するのではなく、outcome_unknown として囲う（fence する）。
    expect(receipt).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_module_evaluation_abandoned' },
    });
    expect(receipt.result).toBeUndefined();
    // The abandoned evaluation never finishes, so the hold stays reported
    // rather than released.
    // 日本語
    // 放棄された評価は決して終わらないので、hold は解放されずに報告され続ける。
    expect(instance.hasHolds('runtime-session')).toBe(true);
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
    await instance.close();
  });

  // 【補足】検証内容: 評価途中でキャンセルされ fence された実行も、モジュールの読み込みが終わった時点で
  // 「コールバックは実行されなかった（notStarted: true）キャンセル」として receipt を更新し、hold を解放する。
  it('clears an abandoned-evaluation fence once the module finishes loading', async () => {
    const modulePath = path.join(directory, 'cold-cancel-handler.mjs');
    await writeFile(
      modulePath,
      `import { appendFileSync } from 'node:fs';
       await new Promise((resolve) => setTimeout(resolve, 300));
       export const registered = { handlerRevision: 1, callback: async (input) => {
         appendFileSync(input.cwd + '/counter', 'ran\\n');
         return { continue: true };
       } };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 60_000 },
        handler: {
          handlerId: 'cold',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    await vi.waitFor(async () => {
      const view = await instance.control('runtime-session', {
        kind: 'hook-status',
        sessionKey: key,
        operationId: 'probe',
        targetOperationId: call.operationId,
      });
      expect(view.state).toBe('running');
    });
    await instance.control('runtime-session', {
      kind: 'hook-cancel',
      sessionKey: key,
      operationId: 'cancel',
      targetOperationId: call.operationId,
    });
    // The cancel lands while the module is still evaluating, so the receipt is
    // fenced rather than certified, and the hold stays.
    // 日本語
    // キャンセルはモジュールがまだ評価中のときに届くので、receipt は確定（certify）されずに囲われ（fence され）、hold も残る。
    const fenced = await settled(instance);
    expect(fenced).toMatchObject({
      state: 'settled',
      error: { code: 'managed_hook_module_evaluation_abandoned' },
    });
    expect(fenced.result).toBeUndefined();
    expect(instance.hasHolds('runtime-session')).toBe(true);
    // The fence is not terminal. Once the evaluation definitively ends the
    // receipt republishes what is then provable — the callback never ran — so
    // the Harness can reconcile the record instead of tombstoning the Session
    // for the worker's lifetime.
    // 日本語
    // この fence は最終状態ではない。評価が確実に終わった時点で、その時に証明できること（コールバックは一度も実行されなかった）を
    // receipt に再公開する。これによりハーネスは記録を照合でき、ワーカーが生きている間ずっとセッションを墓標扱いにせずに済む。
    await vi.waitFor(
      async () => {
        expect(await instance.control('runtime-session', call)).toMatchObject({
          state: 'settled',
          result: { outcome: 'cancelled', duration: 0, notStarted: true },
        });
      },
      { timeout: 3000 },
    );
    expect(instance.hasHolds('runtime-session')).toBe(false);
    await expect(
      readFile(path.join(directory, 'counter'), 'utf8'),
    ).rejects.toThrow();
    await instance.close();
  });

  // 【補足】検証内容: モジュール評価は終わったがコールバックをまだ呼び出していない（dispatch 前）段階でキャンセルされた場合、
  // 「実行していないことが証明できる」ので notStarted: true 付きの 'cancelled' で確定する。
  // 2 回目のディレクトリ解決（dispatch 直前の最後の await）を止めておき、その間にキャンセルを送ることでこの瞬間を再現している。
  it('marks a pre-dispatch cancel as a proven non-execution', async () => {
    const modulePath = path.join(directory, 'pre-dispatch-handler.mjs');
    await writeFile(
      modulePath,
      `import { appendFileSync } from 'node:fs';
       export const registered = { handlerRevision: 1, callback: async (input) => {
         appendFileSync(input.cwd + '/counter', 'ran\\n');
         return { continue: true };
       } };`,
    );
    // Park the execution after the module has evaluated: the second
    // sessionDirectory read is the last await before the dispatch check.
    // 日本語
    // モジュールの評価が終わった後で実行を一時停止させる。2 回目の sessionDirectory 読み取りが、dispatch 判定前の最後の await である。
    let releaseDirectory: ((value: string) => void) | undefined;
    let directories = 0;
    const instance = new ManagedHookRuntime(
      { ...key, workspaceGeneration: '1' },
      (id) => {
        directories++;
        if (directories === 2)
          return new Promise<string>((resolve) => {
            releaseDirectory = resolve;
          });
        return Promise.resolve(
          id === 'runtime-session' ? directory : undefined,
        );
      },
      {
        version: 1,
        catalogs: [
          {
            ...pin,
            tenantId: key.tenantId,
            workspaceId: key.workspaceId,
            hooks: [
              {
                ...definition(),
                config: { type: 'function', timeout: 5000 },
                handler: {
                  handlerId: 'pre-dispatch',
                  handlerRevision: 1,
                  modulePath,
                  exportName: 'registered',
                },
              },
            ],
          },
        ],
      },
    );
    runtimes.push(instance);
    const call = request();
    await instance.control('runtime-session', call);
    // Parked at the post-import directory read: the module has evaluated
    // and the callback wrapper is built, but nothing has dispatched.
    // 日本語
    // import 後のディレクトリ読み取りで停止中: モジュールは評価済みでコールバックのラッパーも作られているが、まだ何も dispatch されていない。
    await vi.waitFor(() => expect(releaseDirectory).toBeDefined());
    await instance.control('runtime-session', {
      kind: 'hook-cancel',
      sessionKey: key,
      operationId: 'cancel',
      targetOperationId: call.operationId,
    });
    releaseDirectory!(directory);
    // The callback provably never dispatched, so the receipt carries the
    // notStarted marker the Harness fence classifier requires.
    // 日本語
    // コールバックが dispatch されなかったことが証明できるので、receipt にはハーネスの fence 分類器が必要とする notStarted 印が付く。
    expect(await settled(instance)).toMatchObject({
      state: 'settled',
      result: {
        success: false,
        outcome: 'cancelled',
        duration: 0,
        notStarted: true,
      },
    });
    await expect(
      readFile(path.join(directory, 'counter'), 'utf8'),
    ).rejects.toThrow();
  });

  // 【補足】検証内容: ハンドラーの出力が大きすぎる（70 KiB）場合は、1 KiB 未満の小さな失敗 receipt に置き換えて保持し、
  // 再送でも同じ receipt を返してコールバックを再実行しない（counter は 'x' 1 回）。
  it('keeps oversized output as a bounded failure receipt without replay', async () => {
    const modulePath = path.join(directory, 'large-handler.mjs');
    await writeFile(
      modulePath,
      `import { appendFileSync } from 'node:fs';
       export const registered = { handlerRevision: 1, callback: async input => {
         appendFileSync(input.cwd + '/counter', 'x');
         return { systemMessage: 'x'.repeat(70 * 1024) };
       } };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 1000 },
        handler: {
          handlerId: 'registered',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const call = request();
    await instance.control('runtime-session', call);
    const receipt = await settled(instance);
    expect(receipt).toMatchObject({
      state: 'settled',
      result: { success: false, outcome: 'non_blocking_error' },
    });
    expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThan(1024);
    expect(await instance.control('runtime-session', call)).toEqual(receipt);
    expect(await readFile(path.join(directory, 'counter'), 'utf8')).toBe('x');
    expect(instance.hasHolds('runtime-session')).toBe(false);
  });
  // 【補足】検証内容: フックの並び順と識別を通常の CLI と同じ規則にする。
  // - 並び順は project → user → system（優先度順）、セッション由来のフックは最後
  // - 信頼されていないプロジェクトのフック（sourceTrusted: false）は除外、同一内容の重複（duplicate）は 1 つにまとめる
  // - 同じ定義内容の 3 つは同じ plannerKey（実行計画上の同一性キー）を持ち、セッションフックは plannerKey を持たない（独立扱い）
  it('uses native source ordering and identity while keeping session hooks independent', async () => {
    const base = definition();
    const instance = runtime([
      { ...base, hookId: 'system', source: HooksConfigSource.System },
      { ...base, hookId: 'user', source: HooksConfigSource.User },
      { ...base, hookId: 'project', source: HooksConfigSource.Project },
      {
        ...base,
        hookId: 'untrusted',
        source: HooksConfigSource.Project,
        sourceTrusted: false,
      },
      { ...base, hookId: 'duplicate', source: HooksConfigSource.Project },
      {
        ...base,
        hookId: 'session',
        source: HooksConfigSource.Session,
        owner: { sessionId: key.sessionId, agentId: null },
      },
    ]);
    const view = await instance.control('runtime-session', {
      kind: 'hook-catalog',
      pin,
      sessionKey: key,
      operationId: 'catalog',
    });
    expect(view.catalog!.hooks.map((hook) => hook.hookId)).toEqual([
      'project',
      'user',
      'system',
      'session',
    ]);
    expect(
      new Set(view.catalog!.hooks.slice(0, 3).map((hook) => hook.plannerKey))
        .size,
    ).toBe(1);
    expect(view.catalog!.hooks.at(-1)!.plannerKey).toBeUndefined();
  });

  // 【補足】検証内容（cgroup 環境のみ）: コマンドフックには、セッション用の環境（HOME はワークスペース）と
  // 明示的に指定した env（SCOPED）だけが渡り、ワーカープロセスの環境変数（MANAGED_HOOK_AMBIENT_SECRET）は漏れない。
  it.skipIf(!hasCgroup)(
    'passes only the Session environment view and explicitly scoped variables to commands',
    async () => {
      vi.stubEnv('MANAGED_HOOK_AMBIENT_SECRET', 'ambient-secret');
      const instance = runtime([
        {
          ...definition(),
          config: {
            type: HookType.Command,
            command:
              'printf "%s|%s|%s" "$HOME" "$SCOPED" "$MANAGED_HOOK_AMBIENT_SECRET"',
            env: { SCOPED: 'allowed' },
          },
        },
      ]);
      await instance.control('runtime-session', request());
      expect((await settled(instance)).result?.stdout).toBe(
        `${directory}|allowed|`,
      );
      vi.unstubAllEnvs();
    },
  );

  // 【補足】検証内容: 関数ハンドラーには、要求の input から復元したコンテキスト（messages、toolUseID）が渡る。
  // また、デプロイ側の成功コールバック（onHookSuccess）は、同じ要求が再送されても 1 回だけ実行される。
  it('restores handler context and runs the deployment success callback once', async () => {
    const modulePath = path.join(directory, 'context-handler.mjs');
    const counter = path.join(directory, 'success-counter');
    await writeFile(
      modulePath,
      `import {appendFileSync} from 'node:fs'; export const registered = {
      handlerRevision:1,
      callback: async (_input, context) => ({systemMessage:JSON.stringify({messages:context.messages,id:context.toolUseID})}),
      onHookSuccess: () => appendFileSync(${JSON.stringify(counter)}, 'x'),
    };`,
    );
    const instance = runtime([
      {
        ...definition(),
        config: { type: 'function', timeout: 1000 },
        handler: {
          handlerId: 'context',
          handlerRevision: 1,
          modulePath,
          exportName: 'registered',
        },
      },
    ]);
    const original = request();
    const call = {
      ...original,
      input: {
        ...original.input,
        messages: [{ role: 'user', content: 'hello' }],
        tool_use_id: 'tool',
      },
    };
    await instance.control('runtime-session', call);
    const result = await settled(instance);
    expect(JSON.parse(result.result!.output!.systemMessage!)).toEqual({
      messages: [{ role: 'user', content: 'hello' }],
      id: 'tool',
    });
    await instance.control('runtime-session', call);
    expect(await readFile(counter, 'utf8')).toBe('x');
  });

  // 【補足】検証内容: プロンプトフック（モデル呼び出しが必要）はワーカーでは実行できないので 'requires_harness' で拒否する
  // （モデル呼び出しはハーネス側の責務）。拒否された要求は登録されないので、後から状態を問い合わせても
  // 'outcome_unknown'（このワーカーは何も知らない）を返し、問い合わせを機に実行を始めることもない。
  it('refuses worker model calls and never executes on a cold lookup', async () => {
    const instance = runtime([
      {
        ...definition(),
        config: { type: HookType.Prompt, prompt: 'Should this continue?' },
      },
    ]);
    await expect(
      instance.control('runtime-session', request()),
    ).rejects.toThrow('requires_harness');
    expect(
      await instance.control('runtime-session', {
        kind: 'hook-status',
        sessionKey: key,
        operationId: 'lookup',
        targetOperationId: 'execution',
      }),
    ).toEqual({ operationId: 'execution', state: 'outcome_unknown' });
  });
});
