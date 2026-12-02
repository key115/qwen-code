/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { managedExtensionEnvironment } from './managed-extension-environment.js';
import { createHash } from 'node:crypto';
import { createAbortController } from '@qwen-code/qwen-code-core/utils/abortController.js';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HookRegistry } from '@qwen-code/qwen-code-core/hooks/hookRegistry.js';
import { HookRunner } from '@qwen-code/qwen-code-core/hooks/hookRunner.js';
import { interpolateUrl } from '@qwen-code/qwen-code-core/hooks/envInterpolator.js';
import { HookCommandIsolationUnavailableError } from '@qwen-code/qwen-code-core/hooks/hook-command-cgroup.js';
import {
  HookEventName,
  HooksConfigSource,
  getHookKey,
  type HookDefinition,
  type FunctionHookConfig,
  HookType,
  type CommandHookConfig,
  type FunctionHookCallback,
  type HookConfig,
  type HookExecutionResult,
  type HttpHookConfig,
  type PromptHookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { parseOperationGrant } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { ManagedOperationGrantGate } from '@qwen-code/qwen-code-core/managed-runtime/managed-operation-grant-gate.js';
import {
  MANAGED_HOOK_MAX_RUNNING,
  type ManagedHookCatalog,
  type ManagedHookCatalogPin,
  type ManagedHookControl,
  type ManagedHookDescriptor,
  type ManagedHookExecute,
  type ManagedHookOperationView,
  type RegisteredHandlerRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { executeManagedExtensionCommandHook } from './managed-extension-hook.js';

// 【補足】このファイルの役割: マネージドワーカー上でフック（hook: ツール実行前後などのイベントで
// 走るユーザー定義処理）を実行するランタイム。管理側（Harness）から HTTP 経由で届く制御要求
// （hook-catalog / hook-execute / hook-status / hook-cancel）を受け、マニフェストに定義された
// command / http / function 型のフックを core の HookRunner で実行し、結果を「操作ビュー」として返す。
// - 実行は非同期で、hook-execute は即座に 'running' を返し、結果は hook-status で後から取得する。
// - 結果が確定できない場合（子プロセスが残った等）は 'outcome_unknown' として正直に報告する。
// - prompt 型フックは LLM 呼び出しが必要なためワーカーでは実行せず、Harness 側に任せる。
// 主な呼び出し元: packages/cli/src/serve/managed-context-worker.ts（new ManagedHookRuntime(...)、
// loadManagedHookManifest()）、managed-hook-routes.ts（control() を HTTP から呼ぶ）、
// managed-extension-manifests.ts（resolvePinnedCatalog()）。

// 【補足】マニフェスト内のフック定義 1 件。プロトコル上の記述子（ManagedHookDescriptor）から
// config/handler/plannerKey を除き（Omit<...> は Java にない「型からプロパティを除いた型」を作る構文）、
// 実行に必要な完全な設定と function 型用のモジュールパス・エクスポート名を持たせたもの。
export interface ManagedHookDefinition
  extends Omit<ManagedHookDescriptor, 'config' | 'handler' | 'plannerKey'> {
  readonly config:
    | CommandHookConfig
    | HttpHookConfig
    | PromptHookConfig
    | {
        readonly type: 'function';
        readonly name?: string;
        readonly description?: string;
        readonly statusMessage?: string;
        readonly timeout: number;
      };
  readonly handler?: RegisteredHandlerRef & {
    readonly modulePath: string;
    readonly exportName: string;
  };
}

// 【補足】フックマニフェスト全体。カタログ（catalogId + revision + digest で固定（pin）される定義の束）を
// テナント・ワークスペース単位で複数持つ。
export interface ManagedHookManifest {
  readonly version: 1;
  readonly catalogs: ReadonlyArray<
    ManagedHookCatalogPin & {
      readonly tenantId: string;
      readonly workspaceId: string;
      readonly hooks: readonly ManagedHookDefinition[];
    }
  >;
}

// 【補足】エラーコード（'managed_hook_*'）を持つ例外。managed-hook-routes.ts がこの code を
// そのまま HTTP 応答に載せる。ManagedHookImportAbortedError はモジュール読み込み待ちが中断された
// ことを内部で区別するための専用例外。
export class ManagedHookError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

class ManagedHookImportAbortedError extends Error {}

// Module evaluation runs before HookRunner enforces the abort signal, so race
// it with a budget and the operation signal: a stuck top-level await must not
// pin an admission slot or hold close() open forever. ESM evaluation itself
// cannot be cancelled, so a timeout or abort only abandons the wait — the
// evaluation keeps running, which is why a timeout reports
// 'managed_hook_module_evaluation_timeout' and an abort that lands
// mid-evaluation reports 'managed_hook_module_evaluation_abandoned' (the host
// fences both as outcome_unknown) instead of 'managed_hook_handler_unavailable'
// or a definite cancellation, which would certify an outcome for code that may
// still be running.
//
// 日本語
// モジュールの評価（ESM の import 時に走るトップレベルコード）は HookRunner が中断シグナルを強制するより前に
// 実行されるので、制限時間と操作のシグナルとで競争（race）させる。トップレベル await で固まったモジュールが
// 受け入れ枠（admission slot）を占有し続けたり、close() を永久に終わらせなくしたりしてはならない。
// ESM の評価自体はキャンセルできないため、タイムアウトや中断は「待つのをやめる」だけで評価は走り続ける。
// そのため、タイムアウト時は 'managed_hook_module_evaluation_timeout'、評価の途中で中断が来た場合は
// 'managed_hook_module_evaluation_abandoned' を報告する（ホストはどちらも outcome_unknown として囲い込む）。
// 'managed_hook_handler_unavailable' や確定したキャンセルを報告すると、まだ動いているかもしれないコードの
// 結果を確定扱いしてしまうからである。
function importHookModule(
  modulePath: string,
  timeoutMs: number,
  signal: AbortSignal,
  entry: Operation,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(
      () =>
        finish(new ManagedHookError('managed_hook_module_evaluation_timeout')),
      timeoutMs,
    );
    const onAbort = () => finish(new ManagedHookImportAbortedError());
    function finish(error?: Error, module?: Record<string, unknown>) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(module as Record<string, unknown>);
    }
    if (signal.aborted) {
      onAbort();
      return;
    }
    // Convert before arming the hold: pathToFileURL throws synchronously on
    // paths that pass manifest validation (Windows UNC shapes), and only the
    // derived promise's handlers clear moduleEvaluationPending.
    // 保持フラグ（hold）を立てる前に URL へ変換する。pathToFileURL はマニフェスト検証を通過したパスでも
    // 同期的に例外を投げることがあり（Windows の UNC 形式など）、moduleEvaluationPending を解除するのは
    // 派生 Promise のハンドラーだけだからである（先に立てると解除されずに残ってしまう）。
    let href: string;
    try {
      href = pathToFileURL(modulePath).href;
    } catch (cause) {
      finish(cause instanceof Error ? cause : new Error(String(cause)));
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    entry.moduleEvaluationPending = true;
    import(href)
      .then(
        (module) => {
          entry.moduleEvaluationPending = false;
          settleAbandoned(entry, {
            state: 'settled',
            result: {
              success: false,
              outcome:
                entry.view.error?.code ===
                'managed_hook_module_evaluation_timeout'
                  ? 'timeout'
                  : 'cancelled',
              duration: 0,
              notStarted: true,
            },
          });
          finish(undefined, module as Record<string, unknown>);
        },
        () => {
          entry.moduleEvaluationPending = false;
          settleAbandoned(entry, {
            state: 'settled',
            error: { code: 'managed_hook_handler_unavailable' },
          });
          // The caller's catch maps every import failure to the same code,
          // so the module's own rejection reason is never read; the terminal
          // .catch below covers a throw inside this handler.
          // 呼び出し側の catch はあらゆる import 失敗を同じコードに変換するので、モジュール自身の reject 理由は
          // 読まれない。このハンドラー内で例外が出た場合は、下の終端 .catch が受け止める。
          finish(new ManagedHookError('managed_hook_handler_unavailable'));
        },
      )
      // Terminal handler for the derived promise: a throw inside either
      // settle handler must settle the operation, never escape as an
      // unhandled rejection.
      // 派生 Promise の終端ハンドラー。どちらの確定ハンドラー内で例外が出ても操作を確定させ、
      // 未処理の reject（unhandled rejection）として外へ漏らさない。
      .catch(() => {
        entry.moduleEvaluationPending = false;
        settleAbandoned(entry, {
          state: 'settled',
          error: { code: 'managed_hook_handler_unavailable' },
        });
        finish(new ManagedHookError('managed_hook_handler_unavailable'));
      });
  });
}

const FENCED_EVALUATION_CODES: ReadonlySet<string> = new Set([
  'managed_hook_module_evaluation_abandoned',
  'managed_hook_module_evaluation_timeout',
]);

/**
 * Neither evaluation fence is terminal. Once the evaluation definitively
 * ends, republish the receipt so the Harness can reconcile the record: a
 * module that loaded proves the callback never ran — a cancel outcome for an
 * abandoned evaluation, a timeout outcome for an over-budget one — and a
 * module that failed is genuinely unavailable. Without this transition a
 * cancel or a merely slow cold import leaves the Session fenced for the
 * worker's lifetime. Publishing happens only after `moduleEvaluationPending`
 * clears, so no receipt is certified while top-level code is still running.
 *
 * 日本語
 * どちらの評価フェンス（abandoned / timeout）も終端状態ではない。評価が確実に終わったら受領結果を再公開し、
 * Harness が記録を照合できるようにする。モジュールが読み込めたならコールバックは一度も実行されていないことが
 * 証明される（放棄された評価ならキャンセル、予算超過ならタイムアウトの結果）。読み込みに失敗したなら本当に
 * 利用不可である。この遷移が無いと、キャンセルや単に遅いだけのコールドな import によって、セッションが
 * ワーカーの生存期間中ずっと囲い込まれたままになる。公開は `moduleEvaluationPending` が解除された後にのみ
 * 行うので、トップレベルのコードがまだ動いている間に受領結果が確定扱いされることはない。
 * 【補足】entry.view のエラーコードが上記 2 つのフェンスのときだけ view を差し替え、それ以外は何もしない。
 */
function settleAbandoned(
  entry: Operation,
  view: Omit<ManagedHookOperationView, 'operationId'>,
): void {
  if (!FENCED_EVALUATION_CODES.has(entry.view.error?.code ?? '')) return;
  entry.view = { operationId: entry.view.operationId, ...view };
}

// 【補足】定数: identifier は ID 類の許可書式、MAX_OPERATIONS は保持する操作記録の上限、
// MAX_BYTES は応答（カタログ・結果）の最大サイズ、FUNCTION_SETTLEMENT_GRACE_MS は function 型フックが
// タイムアウト/キャンセルされた後に本当に終わるのを待つ猶予。
const identifier = /^[a-zA-Z0-9:_.-]{1,512}$/u;
const MAX_OPERATIONS = 4096;
const MAX_BYTES = 60 * 1024;
const FUNCTION_SETTLEMENT_GRACE_MS = 1000;
// The manifest timeout is declared for the callback; cold-but-healthy module
// evaluation needs its own floor so it is not judged by a budget written for
// a different phase.
// マニフェストのタイムアウトはコールバック用に宣言されたもの。コールドだが正常なモジュール評価には
// 独自の下限が必要で、別のフェーズ向けに書かれた予算で判断されないようにする。
const MODULE_EVALUATION_MIN_TIMEOUT_MS = 500;
// 【補足】以下は入力検証用の小さなヘルパー群:
// object: プレーンオブジェクトか / closed: 許可外のキーが無いか / text: ID 書式の文字列か（型ガード）/
// positive: 正の安全な整数か / pin: カタログ pin の形式検証 / scope: セッションキーを 1 本の文字列に /
// fingerprint: JSON の SHA-256 / quotaExceeded: 同時実行上限超過時に返す確定ビュー。
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedHookError('managed_hook_invalid');
  return value as Record<string, unknown>;
}
function closed(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new ManagedHookError('managed_hook_invalid');
}
function text(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value);
}
function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}
function pin(value: unknown): ManagedHookCatalogPin {
  const parsed = object(value);
  closed(parsed, ['catalogId', 'catalogRevision', 'definitionDigest']);
  if (
    !text(parsed['catalogId']) ||
    !positive(parsed['catalogRevision']) ||
    typeof parsed['definitionDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(parsed['definitionDigest'])
  )
    throw new ManagedHookError('managed_hook_invalid');
  return parsed as unknown as ManagedHookCatalogPin;
}
function scope(key: ManagedSessionKey) {
  return `${key.tenantId}\0${key.workspaceId}\0${key.sessionId}`;
}
function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function quotaExceeded(operationId: string): ManagedHookOperationView {
  return {
    operationId,
    state: 'settled',
    result: {
      success: false,
      outcome: 'non_blocking_error',
      duration: 0,
      error: 'Managed hook execution quota exceeded before dispatch.',
    },
  };
}

// 【補足】制御要求を kind ごとに厳格検証する（許可外キーがあれば拒否）。
// - hook-status / hook-cancel: 対象の targetOperationId が必要。
// - hook-catalog: カタログ pin が必要。
// - hook-execute: pin・hookId・input・grant が必要。input の session_id がセッションキーと一致し、
//   cwd / transcript_path / timestamp が文字列、hook_event_name が既知のイベントであること。
//   grant（実行許可）の形式不正は 'managed_hook_grant_invalid'。
// 戻り値は structuredClone した複製（呼び出し元のオブジェクトを後から変更されても影響を受けない）。
export function parseManagedHookControl(value: unknown): ManagedHookControl {
  const control = object(value);
  const key = object(control['sessionKey']);
  closed(key, ['tenantId', 'workspaceId', 'sessionId']);
  if (
    !['tenantId', 'workspaceId', 'sessionId'].every((field) =>
      text(key[field]),
    ) ||
    !text(control['operationId'])
  )
    throw new ManagedHookError('managed_hook_invalid');
  if (control['kind'] === 'hook-status' || control['kind'] === 'hook-cancel') {
    closed(control, ['kind', 'sessionKey', 'operationId', 'targetOperationId']);
    if (!text(control['targetOperationId']))
      throw new ManagedHookError('managed_hook_invalid');
  } else if (control['kind'] === 'hook-catalog') {
    closed(control, ['kind', 'sessionKey', 'operationId', 'pin']);
    pin(control['pin']);
  } else if (control['kind'] === 'hook-execute') {
    closed(control, [
      'kind',
      'sessionKey',
      'operationId',
      'pin',
      'hookId',
      'input',
      'grant',
    ]);
    pin(control['pin']);
    const input = object(control['input']);
    if (
      !text(control['hookId']) ||
      input['session_id'] !== key['sessionId'] ||
      typeof input['cwd'] !== 'string' ||
      typeof input['transcript_path'] !== 'string' ||
      typeof input['timestamp'] !== 'string' ||
      (input['messages'] !== undefined &&
        (!Array.isArray(input['messages']) ||
          input['messages'].some(
            (value) =>
              !value || typeof value !== 'object' || Array.isArray(value),
          ))) ||
      !Object.values(HookEventName).includes(
        input['hook_event_name'] as HookEventName,
      )
    )
      throw new ManagedHookError('managed_hook_invalid');
    try {
      parseOperationGrant(control['grant']);
    } catch {
      throw new ManagedHookError('managed_hook_grant_invalid');
    }
  } else throw new ManagedHookError('managed_hook_invalid');
  return structuredClone(control) as unknown as ManagedHookControl;
}

// 【補足】マニフェストファイル（最大 1 MiB の JSON）を同期的に読み込んで検証する。パス未指定なら空。
// 呼び出し元: managed-context-worker.ts（ワーカー起動時）。
export function loadManagedHookManifest(path?: string): ManagedHookManifest {
  if (!path) return { version: 1, catalogs: [] };
  try {
    const bytes = readFileSync(path);
    if (bytes.length > 1024 * 1024) throw new Error('too large');
    return parseManifest(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new ManagedHookError('managed_hook_manifest_invalid');
  }
}

// 【補足】マニフェストの詳細検証。主なルール:
// - カタログ: (tenant, workspace, catalogId, revision) の重複禁止、フックは 128 件まで。
// - フック: hookId の重複禁止、source/owner/agentScope の整合（Session 由来は owner 必須、
//   agentScope は Session 由来かつ agentId がある場合のみ）、タイムアウトは 600 秒以下。
// - config.type ごとに許可キーを限定: command（bash/powershell）、http（http/https のみ、URL に認証情報不可）、
//   prompt、function（handler に絶対パスの modulePath と exportName、timeout 必須）。
// - handler は function 型のみ、async 実行は command 型のみ、env/headers に NUL 文字不可。
function parseManifest(value: unknown): ManagedHookManifest {
  const manifest = object(value);
  closed(manifest, ['version', 'catalogs']);
  if (manifest['version'] !== 1 || !Array.isArray(manifest['catalogs']))
    throw new ManagedHookError('managed_hook_manifest_invalid');
  const pins = new Set<string>();
  for (const raw of manifest['catalogs']) {
    const catalog = object(raw);
    closed(catalog, [
      'tenantId',
      'workspaceId',
      'catalogId',
      'catalogRevision',
      'definitionDigest',
      'hooks',
    ]);
    pin({
      catalogId: catalog['catalogId'],
      catalogRevision: catalog['catalogRevision'],
      definitionDigest: catalog['definitionDigest'],
    });
    if (
      !text(catalog['tenantId']) ||
      !text(catalog['workspaceId']) ||
      !Array.isArray(catalog['hooks']) ||
      catalog['hooks'].length > 128
    )
      throw new ManagedHookError('managed_hook_manifest_invalid');
    const identity = JSON.stringify([
      catalog['tenantId'],
      catalog['workspaceId'],
      catalog['catalogId'],
      catalog['catalogRevision'],
    ]);
    if (pins.has(identity))
      throw new ManagedHookError('managed_hook_definition_conflict');
    pins.add(identity);
    const ids = new Set<string>();
    for (const rawHook of catalog['hooks']) {
      const hook = object(rawHook);
      closed(hook, [
        'hookId',
        'eventName',
        'matcher',
        'sequential',
        'onceKey',
        'failClosed',
        'async',
        'config',
        'handler',
        'source',
        'sourceTrusted',
        'enabled',
        'agentScope',
        'owner',
      ]);
      const config = object(hook['config']);
      if (
        (hook['source'] !== undefined &&
          !Object.values(HooksConfigSource).includes(
            hook['source'] as HooksConfigSource,
          )) ||
        ['sourceTrusted', 'enabled'].some(
          (key) => hook[key] !== undefined && typeof hook[key] !== 'boolean',
        ) ||
        (hook['agentScope'] !== undefined && !text(hook['agentScope']))
      )
        throw new ManagedHookError('managed_hook_manifest_invalid');
      if (hook['owner'] !== undefined) {
        const owner = object(hook['owner']);
        closed(owner, ['sessionId', 'agentId']);
        if (
          !text(owner['sessionId']) ||
          !(owner['agentId'] === null || text(owner['agentId']))
        )
          throw new ManagedHookError('managed_hook_manifest_invalid');
      }
      if (
        (hook['source'] === HooksConfigSource.Session &&
          hook['owner'] === undefined) ||
        (hook['agentScope'] !== undefined &&
          (hook['source'] !== HooksConfigSource.Session ||
            object(hook['owner'])['agentId'] === null))
      )
        throw new ManagedHookError('managed_hook_manifest_invalid');
      if (
        !text(hook['hookId']) ||
        ids.has(hook['hookId'] as string) ||
        !Object.values(HookEventName).includes(
          hook['eventName'] as HookEventName,
        ) ||
        !['sequential', 'failClosed', 'async'].every(
          (key) => typeof hook[key] === 'boolean',
        ) ||
        !(hook['onceKey'] === null || text(hook['onceKey'])) ||
        (hook['matcher'] !== undefined &&
          typeof hook['matcher'] !== 'string') ||
        (config['name'] !== undefined && typeof config['name'] !== 'string') ||
        (config['description'] !== undefined &&
          typeof config['description'] !== 'string') ||
        (config['statusMessage'] !== undefined &&
          typeof config['statusMessage'] !== 'string') ||
        (config['timeout'] !== undefined &&
          (!positive(config['timeout']) || Number(config['timeout']) > 600_000))
      )
        throw new ManagedHookError('managed_hook_manifest_invalid');
      ids.add(hook['hookId'] as string);
      if (config['type'] === 'command') {
        closed(config, [
          'type',
          'name',
          'description',
          'statusMessage',
          'command',
          'timeout',
          'env',
          'shell',
        ]);
        if (
          typeof config['command'] !== 'string' ||
          !config['command'] ||
          config['command'].includes('\0') ||
          (config['shell'] !== undefined &&
            !['bash', 'powershell'].includes(String(config['shell'])))
        )
          throw new ManagedHookError('managed_hook_manifest_invalid');
      } else if (config['type'] === 'http') {
        closed(config, [
          'type',
          'name',
          'description',
          'statusMessage',
          'if',
          'url',
          'headers',
          'allowedEnvVars',
          'timeout',
        ]);
        const url = new URL(String(config['url']));
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          (config['if'] !== undefined && typeof config['if'] !== 'string') ||
          (config['allowedEnvVars'] !== undefined &&
            (!Array.isArray(config['allowedEnvVars']) ||
              !config['allowedEnvVars'].every(
                (item) => typeof item === 'string',
              )))
        )
          throw new ManagedHookError('managed_hook_manifest_invalid');
      } else if (config['type'] === 'prompt') {
        closed(config, [
          'type',
          'name',
          'description',
          'statusMessage',
          'prompt',
          'model',
          'timeout',
        ]);
        if (
          typeof config['prompt'] !== 'string' ||
          !config['prompt'] ||
          (config['model'] !== undefined && typeof config['model'] !== 'string')
        )
          throw new ManagedHookError('managed_hook_manifest_invalid');
      } else if (config['type'] === 'function') {
        closed(config, [
          'type',
          'name',
          'description',
          'statusMessage',
          'timeout',
        ]);
        const handler = object(hook['handler']);
        closed(handler, [
          'handlerId',
          'handlerRevision',
          'modulePath',
          'exportName',
        ]);
        if (
          !text(handler['handlerId']) ||
          !positive(handler['handlerRevision']) ||
          typeof handler['modulePath'] !== 'string' ||
          !isAbsolute(handler['modulePath']) ||
          !text(handler['exportName']) ||
          !positive(config['timeout'])
        )
          throw new ManagedHookError('managed_hook_manifest_invalid');
      } else throw new ManagedHookError('managed_hook_manifest_invalid');
      if (config['type'] !== 'function' && hook['handler'] !== undefined)
        throw new ManagedHookError('managed_hook_manifest_invalid');
      if (hook['async'] && config['type'] !== 'command')
        throw new ManagedHookError('managed_hook_manifest_invalid');
      for (const field of ['env', 'headers']) {
        if (
          config[field] !== undefined &&
          Object.entries(object(config[field])).some(
            ([key, value]) =>
              key.includes('\0') ||
              typeof value !== 'string' ||
              value.includes('\0'),
          )
        )
          throw new ManagedHookError('managed_hook_manifest_invalid');
      }
    }
  }
  return structuredClone(manifest) as unknown as ManagedHookManifest;
}

// 【補足】1 回のフック実行操作の記録。キーは `${tenant}\0${workspace}\0${session}\0${operationId}`。
// - fingerprint: 要求内容（grant を除く）のハッシュ。同じ operationId の再送が同一内容か照合する（冪等性）。
// - view: 外部に返す現在の状態（running / settled / outcome_unknown）。
// - controller: キャンセル用の AbortController。done: 実行完了を表す Promise（close() で待つ）。
interface Operation {
  runtimeSessionId: string;
  fingerprint: string;
  sessionKey: ManagedSessionKey;
  view: ManagedHookOperationView;
  controller: AbortController;
  done?: Promise<void>;
  // Stays set after the operation settles when the module's top-level code
  // outlived the abandoned wait, so hold accounting reflects the unfinished
  // effects. A never-settling evaluation keeps the hold forever: the slot and
  // close() stay freed, but workspace release remains fenced — the deliberate
  // honest-hold trade-off over restoring the availability wedge.
  //
  // 日本語
  // モジュールのトップレベルコードが放棄された待機より長く生き延びた場合、操作が確定した後もこのフラグは
  // 立ったままにし、保持（hold）の集計が未完了の副作用を反映するようにする。永遠に終わらない評価は保持を
  // 永遠に続ける。受け入れ枠と close() は解放されたままだが、ワークスペースの解放は囲い込まれ続ける。
  // これは可用性の詰まり（wedge）を復活させるより、正直な保持を選んだ意図的なトレードオフである。
  moduleEvaluationPending?: boolean;
}

// 【補足】フックランタイム本体。主な状態:
// - manifest: ワーカー起動時の基本マニフェスト。sessionManifests: 拡張機能由来のセッション別マニフェスト。
// - operations: 実行操作の記録。gates: 実行許可（grant）の期限・範囲を判定するゲート。
// - shutdown: ワーカー終了時に HTTP フックの要求を止めるための AbortController。
// - closing / admissionSealed: 終了中・新規受け入れ封印中なら新しい操作を拒否する。
// - pendingStarts: control() 処理中の件数（drain 判定に使う）。
// コンストラクター引数の sessionDirectory はランタイムセッション ID から作業ディレクトリ（cwd）を引く関数、
// extensionProcesses があれば command 型フックを拡張機能プロセス管理下で実行する。
export class ManagedHookRuntime {
  private readonly manifest: ManagedHookManifest;
  private readonly sessionManifests = new Map<string, ManagedHookManifest>();
  private readonly operations = new Map<string, Operation>();
  private readonly gates = new ManagedOperationGrantGate();
  private readonly shutdown = createAbortController();
  private closing = false;
  private admissionSealed = false;
  private lifecycleStarted = false;
  private pendingStarts = 0;

  constructor(
    private readonly workspace: {
      tenantId: string;
      workspaceId: string;
      workspaceGeneration: string;
    },
    private readonly sessionDirectory: (
      runtimeSessionId: string,
    ) => Promise<string | undefined>,
    manifest: ManagedHookManifest,
    private readonly extensionProcesses?: ManagedExtensionProcessOwners,
  ) {
    this.manifest = parseManifest(manifest);
  }

  // 【補足】pin に完全一致するカタログを基本・セッション別の全マニフェストから探して複製を返す。
  // 戻り値型 `ManagedHookManifest['catalogs'][number]` は「catalogs 配列の要素型」を取り出す型演算。
  resolvePinnedCatalog(
    pin: ManagedHookCatalogPin,
  ): ManagedHookManifest['catalogs'][number] {
    const available = [
      ...this.manifest.catalogs,
      ...[...this.sessionManifests.values()].flatMap(
        (manifest) => manifest.catalogs,
      ),
    ];
    const found = available.find(
      (entry) =>
        entry.catalogId === pin.catalogId &&
        entry.catalogRevision === pin.catalogRevision &&
        entry.definitionDigest === pin.definitionDigest,
    );
    if (!found) throw new ManagedHookError('managed_hook_catalog_unavailable');
    return structuredClone(found);
  }

  // 【補足】拡張機能の有効化時に、そのセッション専用のフックマニフェストを差し替える。
  // 実行中の操作があるセッションでは不可、テナント/ワークスペースが異なるカタログも不可。
  // 呼び出し元: managed-context-worker.ts（拡張機能の install 時）。
  installSessionManifest(
    runtimeSessionId: string,
    manifest: ManagedHookManifest,
  ): void {
    const parsed = parseManifest(manifest);
    if (this.hasExtensionHolds(runtimeSessionId))
      throw new ManagedHookError('managed_hook_session_busy');
    if (
      parsed.catalogs.some(
        (entry) =>
          entry.tenantId !== this.workspace.tenantId ||
          entry.workspaceId !== this.workspace.workspaceId,
      )
    )
      throw new ManagedHookError('managed_hook_scope_conflict');
    this.sessionManifests.set(runtimeSessionId, parsed);
  }

  // 【補足】sealAdmission: 退役時に新規操作の受け入れを止める（managed-runtime-tool-executor.ts から呼ばれる）。
  // getDrainInspection: 退役前の drain 判定用に、活動の有無と未完了件数を返す。
  sealAdmission(): void {
    this.admissionSealed = true;
  }

  getDrainInspection(): {
    hasActivity: boolean;
    pendingStarts: number;
    pendingInvocations: number;
  } {
    return {
      hasActivity: this.lifecycleStarted,
      pendingStarts: this.pendingStarts,
      pendingInvocations: [...this.operations.values()].filter(
        (entry) => entry.view.state !== 'settled',
      ).length,
    };
  }

  private requireAdmission(): void {
    if (this.closing || this.admissionSealed)
      throw new ManagedHookError('managed_hook_closed');
  }

  // 【補足】HTTP から呼ばれる入口（managed-hook-routes.ts）。処理中の件数を pendingStarts で数え、
  // 例外でも finally で必ず減らす。
  async control(
    runtimeSessionId: string,
    value: unknown,
  ): Promise<ManagedHookOperationView> {
    this.pendingStarts++;
    try {
      return await this.controlAdmitted(runtimeSessionId, value);
    } finally {
      this.pendingStarts--;
    }
  }

  private async controlAdmitted(
    runtimeSessionId: string,
    value: unknown,
  ): Promise<ManagedHookOperationView> {
    // 【補足】制御要求の処理手順:
    // 1. 検証し、テナント/ワークスペースがこのワーカーと一致するか確認。
    // 2. status/cancel: 既存操作を探し（他のランタイムセッションのものは見せない）、cancel なら abort して現状を返す。
    // 3. 対象カタログを pin で特定。同じ operationId の既存操作があれば内容一致を確認して現状を返す（冪等）。
    // 4. 受け入れ可否とセッションディレクトリを確認（await の前後で再確認: 待機中に終了が始まり得るため）。
    // 5. hook-catalog: 有効なフックの記述子一覧を返す（60 KiB 上限）。
    // 6. hook-execute: 定義の存在・イベント一致・信頼/有効・所有者を確認し、prompt 型は Harness に差し戻す。
    //    grant の範囲・ドメイン・操作 ID・ワークスペース世代を確認し、記録上限超過ならブロック結果を返す
    //    （PermissionRequest なら deny 扱い）。grant をゲートに登録して現時点で許可されるか確認し、
    //    同時実行上限なら quotaExceeded、そうでなければ execute() を非同期で開始して 'running' を返す。
    const control = parseManagedHookControl(value);
    if (
      control.sessionKey.tenantId !== this.workspace.tenantId ||
      control.sessionKey.workspaceId !== this.workspace.workspaceId
    )
      throw new ManagedHookError('managed_hook_scope_conflict');
    if (control.kind === 'hook-status' || control.kind === 'hook-cancel') {
      const existing = this.operations.get(
        `${scope(control.sessionKey)}\0${control.targetOperationId}`,
      );
      if (!existing || existing.runtimeSessionId !== runtimeSessionId)
        return {
          operationId: control.targetOperationId,
          state: 'outcome_unknown',
        };
      if (control.kind === 'hook-cancel') existing.controller.abort();
      return structuredClone(existing.view);
    }
    const { pin: expected } = control;
    const catalog = (
      this.sessionManifests.get(control.sessionKey.sessionId) ?? this.manifest
    ).catalogs.find(
      (entry) =>
        entry.tenantId === control.sessionKey.tenantId &&
        entry.workspaceId === control.sessionKey.workspaceId &&
        entry.catalogId === expected.catalogId &&
        entry.catalogRevision === expected.catalogRevision &&
        entry.definitionDigest === expected.definitionDigest,
    );
    if (!catalog)
      throw new ManagedHookError('managed_hook_catalog_unavailable');
    const key = `${scope(control.sessionKey)}\0${control.operationId}`;
    const { grant: _grant, ...effect } =
      control.kind === 'hook-execute'
        ? control
        : { ...control, grant: undefined };
    const digest = fingerprint(effect);
    const existing = this.operations.get(key);
    if (existing) {
      if (
        existing.runtimeSessionId !== runtimeSessionId ||
        existing.fingerprint !== digest
      )
        throw new ManagedHookError('managed_hook_operation_conflict');
      return structuredClone(existing.view);
    }
    this.requireAdmission();
    this.lifecycleStarted = true;
    const directory = await this.sessionDirectory(runtimeSessionId);
    this.requireAdmission();
    if (!directory)
      throw new ManagedHookError('managed_hook_session_unavailable');
    if (control.kind === 'hook-catalog') {
      const exposed: ManagedHookCatalog = {
        ...expected,
        hooks: await this.descriptors(catalog.hooks),
      };
      this.requireAdmission();
      if (Buffer.byteLength(JSON.stringify(exposed)) > MAX_BYTES)
        throw new ManagedHookError('managed_hook_catalog_limit');
      return {
        operationId: control.operationId,
        state: 'settled',
        catalog: exposed,
      };
    }
    const definition = catalog.hooks.find(
      (entry) => entry.hookId === control.hookId,
    );
    if (
      !definition ||
      definition.eventName !== control.input.hook_event_name ||
      definition.sourceTrusted === false ||
      definition.enabled === false ||
      (definition.owner &&
        (definition.owner.sessionId !== control.sessionKey.sessionId ||
          (definition.agentScope !== undefined &&
            definition.owner.agentId !== (control.input.agent_id ?? null))))
    )
      throw new ManagedHookError('managed_hook_definition_unavailable');
    if (definition.config.type === 'prompt')
      throw new ManagedHookError('managed_hook_requires_harness');
    const grant = control.grant;
    if (
      scope(grant.sessionKey) !== scope(control.sessionKey) ||
      grant.domain !== 'hook_execution' ||
      grant.operationId !== control.operationId ||
      grant.workspaceGeneration !== this.workspace.workspaceGeneration
    )
      throw new ManagedHookError('managed_hook_grant_invalid');
    if (this.operations.has(key))
      return this.control(runtimeSessionId, control);
    this.requireAdmission();
    if (this.operations.size >= MAX_OPERATIONS)
      return {
        operationId: control.operationId,
        state: 'settled',
        result: {
          success: false,
          outcome: 'blocking',
          duration: 0,
          output: {
            continue: false,
            decision: 'block',
            reason: 'Managed Hook receipt capacity is exhausted.',
            ...(definition.eventName === HookEventName.PermissionRequest
              ? {
                  hookSpecificOutput: {
                    decision: {
                      behavior: 'deny',
                      interrupt: true,
                      message: 'Managed Hook receipt capacity is exhausted.',
                    },
                  },
                }
              : {}),
          },
        },
      };
    try {
      this.gates.install(grant);
    } catch {
      throw new ManagedHookError('managed_hook_grant_invalid');
    }
    if (
      !this.gates.admits(
        control.sessionKey,
        control.operationId,
        'execute',
        Date.now(),
      )
    )
      throw new ManagedHookError('managed_hook_grant_invalid');
    const atRunningLimit =
      [...this.operations.values()].filter(
        (entry) => entry.view.state !== 'settled',
      ).length >= MANAGED_HOOK_MAX_RUNNING;
    const entry: Operation = {
      runtimeSessionId,
      fingerprint: digest,
      sessionKey: control.sessionKey,
      controller: new AbortController(),
      view: atRunningLimit
        ? quotaExceeded(control.operationId)
        : { operationId: control.operationId, state: 'running' },
    };
    this.operations.set(key, entry);
    if (!atRunningLimit)
      entry.done = this.execute(entry, definition, control, directory);
    return structuredClone(entry.view);
  }

  // 【補足】カタログ内の定義から、Harness に公開する記述子（descriptor）の一覧を作る。
  // core の HookRegistry に一旦登録して、通常 CLI と同じ順序付け・重複排除のルールで並べ直すのが狙い。
  // - 無効・非信頼の定義は除外。function 型はダミーのコールバックで登録（ここでは実行しない）。
  // - source ごと（System/User/Project/Extensions）にイベント別にまとめ、Session 由来はエージェント用と
  //   セッション用に分ける。
  // - 公開時は実行用の詳細（コマンド文字列・URL・モジュールパス等）を除き、type と name、
  //   handler の ID/リビジョンだけを出す（prompt 型は Harness が実行するため設定全体を出す）。
  //   レジストリ経由のものには重複排除用の plannerKey を付ける。
  private async descriptors(
    definitions: readonly ManagedHookDefinition[],
  ): Promise<ManagedHookDescriptor[]> {
    const native = new Map<HookConfig, ManagedHookDefinition>();
    const sources = new Map<
      HooksConfigSource,
      Partial<Record<HookEventName, HookDefinition[]>>
    >();
    const agentHooks: Array<{
      definition: ManagedHookDefinition;
      config: HookConfig;
    }> = [];
    const sessionHooks: Array<{
      definition: ManagedHookDefinition;
      config: HookConfig;
    }> = [];
    for (const definition of definitions) {
      if (definition.enabled === false || definition.sourceTrusted === false)
        continue;
      const config: HookConfig =
        definition.config.type === 'function'
          ? {
              ...definition.config,
              type: HookType.Function,
              id: definition.handler!.handlerId,
              callback: async () => undefined,
              errorMessage: 'Managed hook handler failed.',
            }
          : { ...definition.config };
      native.set(config, definition);
      const source = definition.source ?? HooksConfigSource.System;
      if (source === HooksConfigSource.Session) {
        (definition.agentScope ? agentHooks : sessionHooks).push({
          definition,
          config,
        });
        continue;
      }
      const grouped = sources.get(source) ?? {};
      (grouped[definition.eventName] ??= []).push({
        matcher: definition.matcher,
        sequential: definition.sequential,
        hooks: [config],
      });
      sources.set(source, grouped);
    }
    const registry = new HookRegistry({
      getProjectRoot: () => '',
      isTrustedFolder: () => true,
      getSystemHooks: () => sources.get(HooksConfigSource.System),
      getUserHooks: () => sources.get(HooksConfigSource.User),
      getProjectHooks: () => sources.get(HooksConfigSource.Project),
      getExtensions: () => [
        { isActive: true, hooks: sources.get(HooksConfigSource.Extensions) },
      ],
    });
    await registry.initialize();
    for (const { definition, config } of agentHooks) {
      registry.addAgentHooks(
        {
          [definition.eventName]: [
            {
              matcher: definition.matcher,
              sequential: definition.sequential,
              hooks: [config],
            },
          ],
        },
        definition.agentScope!,
        {
          owner: {
            sessionId: definition.owner!.sessionId,
            agentId: definition.owner!.agentId!,
          },
        },
      );
    }
    const expose = (
      definition: ManagedHookDefinition,
      config: HookConfig,
      deduplicate: boolean,
    ): ManagedHookDescriptor => {
      const { handler, config: _recipe, ...descriptor } = definition;
      return {
        ...descriptor,
        source: definition.source ?? HooksConfigSource.System,
        ...(deduplicate ? { plannerKey: fingerprint(getHookKey(config)) } : {}),
        config:
          config.type === HookType.Prompt
            ? (definition.config as PromptHookConfig)
            : {
                type: config.type,
                ...(config.name ? { name: config.name } : {}),
              },
        ...(handler
          ? {
              handler: {
                handlerId: handler.handlerId,
                handlerRevision: handler.handlerRevision,
              },
            }
          : {}),
      };
    };
    return [
      ...Object.values(HookEventName).flatMap((event) =>
        registry
          .getHooksForEvent(event)
          .map((entry) =>
            expose(native.get(entry.config)!, entry.config, true),
          ),
      ),
      ...sessionHooks.map(({ definition, config }) =>
        expose(definition, config, false),
      ),
    ];
  }

  // 【補足】以下 3 つは「まだ終わっていない（または評価中モジュールが残る）操作があるか」の判定。
  // 全体 / 論理セッション ID 単位 / ランタイムセッション ID 単位の違い。拡張機能の構成変更や
  // ワーカー退役の前に、フックが動いていないことを確認するために使われる。
  hasUnsettledExtensionOperations(): boolean {
    return (
      this.pendingStarts > 0 ||
      [...this.operations.values()].some(
        (entry) =>
          entry.view.state !== 'settled' ||
          entry.moduleEvaluationPending === true,
      )
    );
  }

  hasExtensionHolds(sessionId: string): boolean {
    return [...this.operations.values()].some(
      (entry) =>
        entry.sessionKey.sessionId === sessionId &&
        (entry.view.state !== 'settled' ||
          entry.moduleEvaluationPending === true),
    );
  }

  hasHolds(runtimeSessionId: string): boolean {
    return [...this.operations.values()].some(
      (entry) =>
        entry.runtimeSessionId === runtimeSessionId &&
        (entry.view.state !== 'settled' ||
          entry.moduleEvaluationPending === true),
    );
  }

  // 【補足】終了処理。新規受け入れを止め、全操作を abort し、各操作の done（実行完了）を待つ。
  async close(): Promise<void> {
    this.closing = true;
    this.shutdown.abort();
    for (const entry of this.operations.values()) entry.controller.abort();
    await Promise.all([...this.operations.values()].map((entry) => entry.done));
  }

  private async execute(
    entry: Operation,
    definition: ManagedHookDefinition,
    control: ManagedHookExecute,
    directory: string,
  ): Promise<void> {
    // 【補足】フック 1 件を実際に実行し、entry.view を最終状態に更新する（戻り値ではなく view で結果を伝える）。
    // 1. function 型: モジュールを動的 import し、エクスポートの handlerRevision と callback を確認して
    //    コールバックを包む（実行直前にも受け入れ可否を確認し、完了を functionCompletion で追跡）。
    //    command 型: async 指定を無効化して同期実行にする。
    // 2. 実行直前に、grant がまだ有効か・セッションディレクトリが変わっていないか・キャンセル済みでないかを再確認。
    // 3. dispatched = true にしてから実行（これ以降の失敗は「実行したかもしれない」ので outcome_unknown 扱い）。
    //    command 型 + 拡張機能プロセス管理あり → executeManagedExtensionCommandHook（managed-extension-hook.ts）。
    //    それ以外 → HookRunner.executeHook。command 型は最小限の環境変数（PATH, HOME=作業ディレクトリ等）と
    //    cgroup でプロセスツリーの終了まで待つ。http 型は終了用シグナルで要求を追跡する。
    // 4. 結果が確実か判定: command はプロセスツリーが残っていない、function はコールバックが猶予内に終わった、
    //    http は要求状態が確定している。不確実なら outcome_unknown、確実なら settle()。
    // 5. 例外時: 実行前の grant 期限切れ・実行前の一般エラーは非ブロッキングエラーとして確定、
    //    それ以外は dispatched かどうかで outcome_unknown / settled のエラーにする。
    let dispatched = false;
    let functionCompletion: Promise<boolean> | undefined;
    try {
      let config: HookConfig;
      if (definition.config.type === 'function') {
        const handler = definition.handler!;
        let registered: Record<string, unknown>;
        try {
          const module = await importHookModule(
            handler.modulePath,
            Math.max(
              definition.config.timeout,
              MODULE_EVALUATION_MIN_TIMEOUT_MS,
            ),
            entry.controller.signal,
            entry,
          );
          registered = object(module[handler.exportName]);
          if (
            registered['handlerRevision'] !== handler.handlerRevision ||
            typeof registered['callback'] !== 'function' ||
            (registered['onHookSuccess'] !== undefined &&
              typeof registered['onHookSuccess'] !== 'function')
          )
            throw new Error('handler revision unavailable');
        } catch (error) {
          if (error instanceof ManagedHookImportAbortedError) {
            // An abort that lands while the module's top-level code is still
            // evaluating is not completion evidence: fence it the way the
            // evaluation timeout does. The outer catch publishes an error-only
            // receipt and done still resolves, so close() does not wedge.
            // モジュールのトップレベルコードがまだ評価中に届いた中断は、完了の証拠にならない。評価タイムアウトと
            // 同じように囲い込む。外側の catch がエラーのみの受領結果を公開し、done はそれでも resolve するので、
            // close() が詰まることはない。
            if (entry.moduleEvaluationPending)
              throw new ManagedHookError(
                'managed_hook_module_evaluation_abandoned',
              );
            entry.view = {
              operationId: control.operationId,
              state: 'settled',
              result: {
                success: false,
                outcome: 'cancelled',
                duration: 0,
                notStarted: true,
              },
            };
            return;
          }
          if (
            error instanceof ManagedHookError &&
            error.code === 'managed_hook_module_evaluation_timeout'
          )
            throw error;
          throw new ManagedHookError('managed_hook_handler_unavailable');
        }
        const callback = registered['callback'] as FunctionHookCallback;
        config = {
          ...definition.config,
          type: HookType.Function,
          id: handler.handlerId,
          callback: (input, context) => {
            const pending = Promise.resolve().then(() => {
              this.requireAdmission();
              return callback(input, context);
            });
            functionCompletion = pending.then(
              () => true,
              () => true,
            );
            return pending;
          },
          errorMessage: 'Managed hook handler failed.',
          ...(registered['onHookSuccess']
            ? {
                onHookSuccess: registered[
                  'onHookSuccess'
                ] as FunctionHookConfig['onHookSuccess'],
              }
            : {}),
        };
      } else if (definition.config.type === 'command') {
        config = { ...definition.config, async: false };
      } else {
        config = definition.config;
      }
      const currentDirectory = await this.sessionDirectory(
        entry.runtimeSessionId,
      );
      this.requireAdmission();
      if (
        !this.gates.admits(
          control.sessionKey,
          control.operationId,
          'execute',
          Date.now(),
        ) ||
        currentDirectory !== directory
      )
        throw new ManagedHookError('managed_hook_grant_invalid');
      if (entry.controller.signal.aborted) {
        entry.view = {
          operationId: control.operationId,
          state: 'settled',
          result: {
            success: false,
            outcome: 'cancelled',
            duration: 0,
            notStarted: true,
          },
        };
        return;
      }
      const runner = new HookRunner(
        config.type === HookType.Http
          ? [interpolateUrl(config.url, config.allowedEnvVars ?? [])]
          : undefined,
      );
      dispatched = true;
      const result =
        config.type === HookType.Command && this.extensionProcesses
          ? await executeManagedExtensionCommandHook(
              runner,
              this.extensionProcesses,
              control.sessionKey.sessionId,
              control.pin.catalogRevision,
              config,
              {
                ...control.input,
                cwd: directory,
                session_id: control.sessionKey.sessionId,
              },
              entry.controller.signal,
              managedExtensionEnvironment(process.env, directory),
            )
          : await runner.executeHook(
              config,
              definition.eventName,
              {
                ...control.input,
                cwd: directory,
                session_id: control.sessionKey.sessionId,
              },
              {
                signal: entry.controller.signal,
                ...(Array.isArray(
                  (control.input as unknown as Record<string, unknown>)[
                    'messages'
                  ],
                )
                  ? {
                      messages: (
                        control.input as unknown as {
                          messages: Array<Record<string, unknown>>;
                        }
                      ).messages,
                    }
                  : {}),
                ...('tool_use_id' in control.input &&
                typeof control.input.tool_use_id === 'string'
                  ? { toolUseID: control.input.tool_use_id }
                  : {}),
              },
              config.type === HookType.Command
                ? {
                    waitForProcessTree: true,
                    cgroupRoot: process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'],
                    environment: {
                      PATH: process.env['PATH'] ?? '',
                      HOME: directory,
                      USERPROFILE: directory,
                      ...(process.env['SystemRoot']
                        ? { SYSTEMROOT: process.env['SystemRoot'] }
                        : {}),
                    },
                  }
                : config.type === HookType.Http
                  ? {
                      trackHttpRequest: true,
                      // Preserve the response as completion proof after user cancel.
                      // ユーザーがキャンセルした後も、応答を完了の証拠として保持する
                      // （操作の signal ではなくワーカー終了用の signal を渡すのはそのため）。
                      httpRequestSignal: this.shutdown.signal,
                    }
                  : undefined,
            );
      if (result.error instanceof HookCommandIsolationUnavailableError) {
        entry.view = {
          operationId: control.operationId,
          state: 'settled',
          error: { code: 'managed_hook_command_isolation_unavailable' },
        };
        return;
      }
      let functionSettled = true;
      if (
        config.type === HookType.Function &&
        (result.outcome === 'timeout' || result.outcome === 'cancelled') &&
        functionCompletion
      ) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        functionSettled = await Promise.race([
          functionCompletion,
          new Promise<boolean>((resolve) => {
            timer = setTimeout(
              () => resolve(false),
              FUNCTION_SETTLEMENT_GRACE_MS,
            );
          }),
        ]);
        clearTimeout(timer);
      }
      const uncertain =
        (config.type === HookType.Command &&
          result.processTreeDrained !== true &&
          !(
            this.extensionProcesses?.mode === 'developer-process-group' &&
            result.processReceipt?.scope === 'process_group' &&
            result.processReceipt.state === 'stopped'
          )) ||
        (config.type === HookType.Function && !functionSettled) ||
        (config.type === HookType.Http &&
          (!result.httpRequestState ||
            result.httpRequestState === 'outcome_unknown'));
      if (uncertain) {
        entry.view = {
          operationId: control.operationId,
          state: 'outcome_unknown',
          error: { code: 'managed_hook_outcome_unknown' },
        };
        return;
      }
      this.settle(entry, result);
    } catch (error) {
      if (
        !dispatched &&
        error instanceof ManagedHookError &&
        error.code === 'managed_hook_grant_invalid'
      ) {
        entry.view = {
          operationId: control.operationId,
          state: 'settled',
          result: {
            success: false,
            outcome: 'non_blocking_error',
            duration: 0,
            error: 'Managed hook authorization expired before dispatch.',
          },
        };
        return;
      }
      if (!dispatched && !(error instanceof ManagedHookError)) {
        entry.view = {
          operationId: control.operationId,
          state: 'settled',
          result: {
            success: false,
            outcome: 'non_blocking_error',
            duration: 0,
            error: 'Managed hook failed before dispatch.',
          },
        };
        return;
      }
      entry.view = {
        operationId: control.operationId,
        state: dispatched ? 'outcome_unknown' : 'settled',
        error: {
          code:
            error instanceof ManagedHookError
              ? error.code
              : 'managed_hook_execution_failed',
        },
      };
    }
  }

  // 【補足】HookRunner の結果を確定ビューに変換する。エラーの詳細は内部情報なので固定文言に置き換え、
  // 全体が 60 KiB を超える場合は出力を捨ててサイズ超過エラーにする。
  private settle(entry: Operation, result: HookExecutionResult) {
    const view: ManagedHookOperationView = {
      operationId: entry.view.operationId,
      state: 'settled',
      result: {
        success: result.success,
        outcome:
          result.outcome ?? (result.success ? 'success' : 'non_blocking_error'),
        duration: result.duration,
        ...(result.output ? { output: result.output } : {}),
        ...(result.stdout ? { stdout: result.stdout } : {}),
        ...(result.stderr ? { stderr: result.stderr } : {}),
        ...(result.error ? { error: 'Managed hook execution failed.' } : {}),
      },
    };
    entry.view =
      Buffer.byteLength(JSON.stringify(view)) <= MAX_BYTES
        ? view
        : {
            operationId: entry.view.operationId,
            state: 'settled',
            result: {
              success: false,
              outcome: 'non_blocking_error',
              duration: result.duration,
              error: 'Managed hook output exceeds the size limit.',
            },
          };
  }
}
