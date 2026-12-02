/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース拡張機能（extensions）の HTTP ルートが共有する
// 「コントローラー」（ExtensionsController）を生成する。ルート定義そのものは
// ./workspace-extensions.ts にあり、そこから createExtensionsController() が呼ばれる。
// 主な責務:
//   1. ExtensionManager（core の拡張管理クラス）を、信頼状態・ロケール・テレメトリ同意・
//      プロキシをワークスペースごとに正しく解決して生成する（createExtensionManager）
//   2. インストール等の変更操作を非同期のバックグラウンド「オペレーション」として受け付け
//      （202 Accepted + operationId）、準備（preparing）→ 確定（committing）→ 各セッションへの
//      反映（reconciling）の段階を追跡する（runQueuedExtensionMutation）
//   3. 拡張一覧・概要・詳細の構築と、短時間キャッシュ（buildLocalExtensionsStatus 等）
// 関連: ./extension-status.ts（応答形式への変換）、../extension-operation-scheduler.ts（FIFO キュー）、
// ./managed-package-preparation.ts（このファイルの ExtensionsController 型を参照する側）。

import * as crypto from 'node:crypto';
import {
  redactExtensionDisplaySource,
  toExtensionEntry,
  toExtensionSummary,
} from './extension-status.js';
import {
  ExtensionManager,
  withExtensionTurnDrainWait,
  parseBooleanEnvFlag,
  redactUrlCredentials,
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
  stripAnsiAndControl,
  type ClaudeMarketplaceConfig,
  type ExtensionSetting,
} from '@qwen-code/qwen-code-core';
import type { Request, Response } from 'express';
import { loadSettings, type Settings } from '../../config/settings.js';
import { getWorkspaceTrustStatus } from '../../config/trustedFolders.js';
import {
  detectSystemLanguage,
  resolveLanguageSetting,
} from '../../i18n/index.js';
import { resolveSupportedLanguage } from '../../i18n/languages.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeExtensionEntry,
  type ServeWorkspaceExtensionsStatus,
  type ServeWorkspaceExtensionSummaries,
} from '@qwen-code/acp-bridge/status';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  createFifoTaskQueue,
  type FifoTaskQueue,
} from '../extension-operation-scheduler.js';

// 【補足】同時に「未完了（キュー待ち＋実行中）」でいられる変更操作の上限。超えると 429。
const MAX_UNFINISHED_EXTENSION_OPERATIONS = 10;

// 【補足】デーモンが記録・返却するメッセージの無害化: ANSI エスケープと制御文字を除去し、
// URL 内の資格情報（https://user:token@host 等）を伏せ字にする。
const sanitizeDaemonMessage = (message: string): string =>
  redactUrlCredentials(stripAnsiAndControl(message));

// 【補足】extension-status.ts の関数を、このモジュールからも import できるよう再エクスポート（re-export）する
// （【推測】移動前の import 元との互換のため。現在 cli/src 内にこの経路で import する箇所は無い）。
export { redactExtensionDisplaySource } from './extension-status.js';

// 【補足】EXTENSION_PREPARATION_CONCURRENCY: 準備フェーズ（ダウンロード等）の同時実行数。
// EXTENSION_REFRESH_TIMEOUT_MS: 全セッションへの再読み込みのタイムアウト。
// RECONCILE_SLOW_MS: 反映がこれより遅ければ 'reconcile_slow' 警告を付ける閾値。
const EXTENSION_PREPARATION_CONCURRENCY = 2;
const EXTENSION_REFRESH_TIMEOUT_MS = 30_000;
const RECONCILE_SLOW_MS = 30_000;

// 【補足】拡張の表示言語（ロケール）を設定 `general.language` から決める。'auto' ならシステム言語を検出し、
// それ以外はサポート対象の言語コードに正規化する（未対応ならそのまま使う）。
const resolveExtensionLocale = (mergedSettings: Settings): string => {
  const configuredLanguage = mergedSettings.general?.language as
    | string
    | undefined;
  const requestedLocale = resolveLanguageSetting(configuredLanguage);
  if (requestedLocale === 'auto') {
    return detectSystemLanguage();
  }

  return resolveSupportedLanguage(requestedLocale) ?? requestedLocale;
};

/**
 * Thrown by the per-workspace install queue when it is saturated, and matched
 * by the route layer to emit a 429. Shared so the throw site and the match
 * site (a separate module) can never silently drift apart.
 *
 * 日本語
 * ワークスペースごとのインストールキューが飽和したときに投げられ、ルート層がそれを照合して
 * 429 を返すためのメッセージ。投げる側と照合する側（別モジュール）が気づかないうちに
 * 食い違うことがないよう共有している。
 *
 * 【補足】【注意: 実装との差異】現在の実装では、この定数は例外として投げられても照合されても
 * いない。同ファイルの acquireOperationSlot() が 429 応答の `error` に直接使っているだけで、
 * リポジトリ内に他の参照は無い。
 */
export const EXTENSION_QUEUE_FULL_MESSAGE = 'Extension operation queue is full';

// 【補足】拡張の変更操作の結果イベント。オペレーション結果（result）として保存されるほか、
// ブリッジ経由で各セッション（ACP 子プロセス）やクライアントに「拡張が変わった」通知として送られる。
// status は操作の種類（installed / enabled / ... / checked（更新確認）/ refreshed（再読み込み））。
// credentialPersistence は資格情報を保存したか一度きりの利用か（stored / one_time）、
// credentialStorage はその保存先（keychain / encrypted_file）。
// resourceStates はスキルの有効化状態、results は拡張ごとの有効化（activation）の変更結果。
export type ExtensionMutationEvent = {
  status:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'checked'
    | 'refreshed';
  source?: string;
  name?: string;
  version?: string;
  credentialPersistence?: 'stored' | 'one_time';
  credentialStorage?: 'keychain' | 'encrypted_file';
  updated?: boolean;
  reason?: string;
  states?: Record<string, string>;
  resourceStates?: {
    skills: Array<{
      name: string;
      defaultEnabled: boolean;
      workspaceEnabled: boolean | null;
      effectiveEnabled: boolean;
      disabledReason?: 'hard' | 'default' | 'inactive_extension';
      lockedScope?: 'system' | 'user' | 'systemDefaults';
    }>;
  };
  results?: Array<
    | {
        name: string;
        defaultActivation: 'enabled' | 'disabled';
      }
    | {
        name: string;
        workspaceActivation: 'enabled' | 'disabled' | null;
        effectiveActivation: 'enabled' | 'disabled';
      }
  >;
};

// 【補足】オペレーションがユーザー入力待ち（status: 'waiting_for_input'）のときに提示する対話内容。
// 判別可能ユニオン（discriminated union）で、`kind` の値によって形が変わる:
//   - 'marketplace_plugin': マーケットプレイスから入れるプラグインを選ばせる
//   - 'setting': 拡張が必要とする設定値（API キー等。sensitive なら秘匿入力）を入力させる
export type ExtensionPendingInteraction =
  | {
      id: string;
      kind: 'marketplace_plugin';
      marketplace: { name: string };
      plugins: Array<{
        name: string;
        description?: string;
        source: string;
        category?: string;
        tags?: string[];
      }>;
    }
  | {
      id: string;
      kind: 'setting';
      setting: {
        name: string;
        description: string;
        sensitive: boolean;
      };
    };

// 【補足】ExtensionManager がユーザー入力を必要としたときに呼ぶコールバック群。
// ./workspace-extensions.ts が、上の対話内容をオペレーションに載せてクライアントの回答を待つ実装を渡す。
// 渡されない場合は createExtensionManager 内の既定実装（即座にエラー）になる。
export interface ExtensionInteractionHandlers {
  requestSetting(setting: ExtensionSetting): Promise<string>;
  requestChoicePlugin(marketplace: ClaudeMarketplaceConfig): Promise<string>;
}

// 【補足】GET /workspace/extensions/operations/:id で返す、1 つの変更操作の状態。
// status の遷移: queued → running（phase: preparing → committing → reconciling）→
//   succeeded / succeeded_with_warnings / failed。途中で waiting_for_input になることもある。
// warnings は「変更自体は確定したが、一部のワークスペース/セッションへの反映で問題があった」ことを表す。
export type ExtensionOperationStatus = {
  v: 1;
  operationId: string;
  operation: string;
  status:
    | 'queued'
    | 'running'
    | 'waiting_for_input'
    | 'succeeded'
    | 'succeeded_with_warnings'
    | 'failed';
  phase?: 'preparing' | 'committing' | 'reconciling';
  createdAt: number;
  updatedAt: number;
  source?: string;
  name?: string;
  result?: ExtensionMutationEvent & {
    refreshed?: number;
    failed?: number;
    error?: string;
  };
  interaction?: ExtensionPendingInteraction;
  error?: string;
  code?: string;
  warnings?: Array<{
    workspaceId?: string;
    workspaceCwd: string;
    code?: string;
    error: string;
  }>;
};

// 【補足】変更操作の実装（run コールバック）に渡される 2 段階実行のためのコンテキスト。
// - prepare: 時間のかかる準備（ダウンロード・展開など）を、同時実行数 2 の準備キューで実行する。
//   渡される AbortSignal は期限（deadlineMs）超過で中断される。
// - commit: 拡張ストアへの書き込みを、同時実行数 1 の確定キューで直列に実行する。task は
//   書き込み確定時に onCommitted(generation) を呼び、確定キューを早期に解放できる。
//   戻り値の generation はストアの世代番号で、反映（reconcile）の対象世代として記録される。
// `T extends {...}` はジェネリクスの上限境界（Java の `<T extends Foo>` と同じ）。
export interface ExtensionOperationContext {
  prepare<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  commit<
    T extends {
      generation: number;
      warnings?: ReadonlyArray<{ code: string; error: string }>;
    },
  >(
    task: (onCommitted: (generation: number) => void) => Promise<T>,
  ): Promise<T>;
}

// 【補足】ランタイムへの反映（reconciliation）の実行枠を予約したもの。確定直後に予約し、
// 反映処理を run() の中で行うか、反映しないなら release() で枠を返す。
// 呼び出し側 ./workspace-extensions.ts の reserveRuntimeReconciliation() が、同時実行数 1 の
// FIFO キューに確定時点で席を取る形で実装している。これにより複数操作の反映が確定順どおりに
// 直列実行される。
export interface RuntimeReconciliationReservation {
  run<T>(task: () => Promise<T>): Promise<T>;
  release(): void;
}

export type ReserveRuntimeReconciliation =
  () => RuntimeReconciliationReservation;

// 【補足】createExtensionsController の依存。./workspace-extensions.ts の controllerDeps() で組み立てられる。
// - boundWorkspace: このコントローラーが担当するワークスペースのパス
// - bridge: そのワークスペースの ACP セッションブリッジ（セッションへの再読み込み通知に使う）
// - workspace: ワークスペースサービス（スキル状態キャッシュの無効化等）
// - maxExtensionOperationHistory: 終了済みオペレーションを保持する件数（既定 100）
// - isWorkspaceTrusted / captureGenerationAssertion: 信頼判定と世代ガード
export interface CreateExtensionsControllerDeps {
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspace: DaemonWorkspaceService;
  maxExtensionOperationHistory?: number;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  /**
   * The resolved environment of the runtime that owns `boundWorkspace` —
   * `buildRuntimeEnvironment`'s `effectiveEnv`, the same value
   * `resolveSetupGithubProxy(boundWorkspace, deps.env, ...)` receives. It is
   * never the daemon's ambient `process.env`: one daemon hosts every
   * workspace, so an ambient value is not attributable to this one.
   *
   * Scoped to `boundWorkspace`, not to every manager this controller builds:
   * `createExtensionManager` applies it only when `workspaceDir ===
   * boundWorkspace`. A manager with no attributable env — another hosted
   * workspace, or this one after its runtime left `active` — resolves proxy
   * from that directory's own settings alone, and resolves consent from those
   * settings plus an ambient *opt-out* only: `QWEN_USAGE_STATISTICS_ENABLED`
   * is not in `DEFAULT_EXCLUDED_ENV_VARS`, and `loadEnvironment` writes parsed
   * `.env` keys into `process.env` without restoring them, so an ambient
   * opt-IN can belong to some other hosted repo and must not re-open this
   * one's gate. A secondary runtime's own env is not visible here;
   * attributing it would need a `workspaceDir`-keyed resolver rather than
   * this single field.
   *
   * 日本語
   * `boundWorkspace` を所有するランタイムの解決済み環境変数。`buildRuntimeEnvironment` の
   * `effectiveEnv` であり、`resolveSetupGithubProxy(boundWorkspace, deps.env, ...)` が受け取るのと
   * 同じ値。デーモンの周囲の `process.env` であることは決してない。1 つのデーモンが全ワークスペースを
   * ホストするので、周囲の値はこのワークスペースのものだと帰属できないからだ。
   *
   * このコントローラーが作るすべてのマネージャーではなく、`boundWorkspace` にだけ適用される:
   * `createExtensionManager` は `workspaceDir === boundWorkspace` のときに限りこれを使う。
   * 帰属できる環境を持たないマネージャー（ホストされた別のワークスペース、またはランタイムが
   * `active` でなくなった後のこのワークスペース）は、プロキシをそのディレクトリ自身の設定だけから
   * 解決し、（テレメトリ送信の）同意をその設定と周囲環境の「オプトアウト」だけから解決する。
   * `QWEN_USAGE_STATISTICS_ENABLED` は `DEFAULT_EXCLUDED_ENV_VARS` に含まれておらず、
   * `loadEnvironment` はパースした `.env` のキーを `process.env` に書き込んだまま元に戻さない。
   * そのため周囲環境の「オプトイン」は別のホスト対象リポジトリ由来かもしれず、このワークスペースの
   * ゲートを再び開いてはならない。二次ランタイム自身の環境はここからは見えない。それを帰属させるには、
   * この単一フィールドではなく `workspaceDir` をキーにしたリゾルバーが必要になる。
   */
  env?: Readonly<NodeJS.ProcessEnv>;
}

/** Shared coordinator for the legacy adapter and V2 global operations. （旧アダプターと V2 のグローバル操作が共有するコーディネーター。） */
// 【補足】ルート層（./workspace-extensions.ts）が使う公開インターフェース。実装は
// createExtensionsController() が返すオブジェクト（クロージャーで内部状態を保持）。
export interface ExtensionsController {
  readonly boundWorkspace: string;
  readonly workspace: DaemonWorkspaceService;
  createExtensionManager(
    workspaceDir?: string,
    isWorkspaceTrusted?: boolean,
    interactions?: ExtensionInteractionHandlers,
  ): ExtensionManager;
  buildLocalExtensionsStatus(): Promise<ServeWorkspaceExtensionsStatus>;
  buildLocalExtensionSummaries(): Promise<ServeWorkspaceExtensionSummaries>;
  buildLocalExtensionDetails(name: string): Promise<ServeExtensionEntry | null>;
  refreshExtensionsForAllSessions(sessionIds?: readonly string[]): Promise<{
    refreshed: number;
    failed: number;
  }>;
  getOperation(operationId: string): ExtensionOperationStatus | undefined;
  getActiveOperations(): ExtensionOperationStatus[];
  updateOperation(
    operationId: string,
    patch: Partial<Omit<ExtensionOperationStatus, 'operationId' | 'createdAt'>>,
  ): void;
  preparationQueue: FifoTaskQueue;
  acquireOperationSlot(res: Response): (() => void) | undefined;
  validateExtensionMutationClient(
    req: Request,
    res: Response,
    opts?: {
      requireClientId?: boolean;
      bridges?: readonly AcpSessionBridge[];
    },
  ): boolean;
  runQueuedExtensionMutation(
    operation: string,
    failureContext: { source?: string; name?: string },
    res: Response,
    run: (
      extensionManager: ExtensionManager,
      signal?: AbortSignal,
      context?: ExtensionOperationContext,
      operationId?: string,
    ) => Promise<ExtensionMutationEvent>,
    options?: {
      manager?: ExtensionManager;
      createManager?: (operationId: string) => ExtensionManager;
      onSettled?: (operationId: string) => void;
      refreshRuntimes?:
        | readonly WorkspaceRuntime[]
        | (() => readonly WorkspaceRuntime[]);
      reserveRuntimeReconciliation?: ReserveRuntimeReconciliation;
      operationBasePath?: string;
      skipRefresh?: boolean;
      skillsOnly?: boolean;
      sessionIds?: readonly string[];
      deadlineMs?: number;
      waitForTurnDrainMs?: number;
      onRuntimeReconciled?: (
        runtime: WorkspaceRuntime,
        generation: number,
      ) => void;
      assertGenerationOpen?: () => void;
    },
  ): void;
}

// 【補足】コントローラーのファクトリー関数。クラスではなく、関数内のローカル変数（キュー・
// オペレーション表・キャッシュ）をクロージャーで閉じ込め、公開メソッドだけを持つオブジェクトを返す
// （Java でいう private フィールドを持つクラスのインスタンスに相当）。
// 呼び出し元: ./workspace-extensions.ts（プライマリ用 primaryController ほか、ワークスペースごと）。
export function createExtensionsController(
  deps: CreateExtensionsControllerDeps,
): ExtensionsController {
  const { boundWorkspace, bridge, workspace } = deps;
  const maxExtensionOperationHistory = deps.maxExtensionOperationHistory ?? 100;

  // 【補足】準備は同時 2 件、確定（ストア書き込み）は 1 件ずつ直列に実行する FIFO キュー。
  const preparationQueue = createFifoTaskQueue(
    EXTENSION_PREPARATION_CONCURRENCY,
  );
  const commitQueue = createFifoTaskQueue(1);
  let unfinishedOperationCount = 0;

  // 【補足】未完了オペレーション数の枠を 1 つ確保する。上限なら 429 を書いて undefined。
  // 返り値は「枠を返す関数」で、二重に呼ばれても 1 回しか減算しない（released フラグ）。
  const acquireOperationSlot = (res: Response): (() => void) | undefined => {
    if (unfinishedOperationCount >= MAX_UNFINISHED_EXTENSION_OPERATIONS) {
      res.status(429).json({
        error: EXTENSION_QUEUE_FULL_MESSAGE,
        code: 'extension_queue_full',
      });
      return undefined;
    }
    unfinishedOperationCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unfinishedOperationCount -= 1;
    };
  };

  // 【補足】指定ディレクトリ用の ExtensionManager を生成する。手順:
  //   1. 信頼状態を決める（引数の上書き → deps.isWorkspaceTrusted → 設定から判定）
  //   2. 設定を読み込む（process.env を汚さない・未信頼ならワークスペース設定を読まない）
  //   3. 環境変数（runtimeEnv）を、担当ワークスペースのときだけ取得する
  //   4. テレメトリ同意（consentEnv）とプロキシを、ワークスペース間で漏れないよう解決する
  //   5. 対話ハンドラーが無ければ「デーモン経由では対話不可」のエラーを投げる既定実装を使う
  const createExtensionManager = (
    workspaceDir = boundWorkspace,
    trustedOverride?: boolean,
    interactions?: ExtensionInteractionHandlers,
  ) => {
    const workspaceTrusted = trustedOverride ?? deps.isWorkspaceTrusted?.();
    // One trust-gated load per call, shared by the locale, the trust fallback
    // and the telemetry options below. `skipLoadEnvironment` keeps this
    // workspace's own `.env` / `settings.env` out of the daemon's shared
    // `process.env`: one daemon hosts every workspace, so writing there leaks
    // one repo's values into every other workspace's resolution for the
    // process lifetime. The trust options are what `resolveExtensionLocale`
    // used to resolve on its own, so both now read one consistent view of the
    // same workspace file.
    // `consumeCorruptionEnvVars: false` because this load surfaces neither the
    // corruption marker nor the recovery notice, and the pair is one-shot: the
    // default (`?? true`) would delete it here and leave the load that does
    // surface it nothing to report for the rest of the daemon's life. The
    // extensions routes already read it this way (`workspace-extensions.ts`).
    //
    // 日本語
    // 呼び出しごとに信頼状態で制御された読み込みを 1 回だけ行い、下のロケール・信頼判定の
    // フォールバック・テレメトリ設定で共有する。`skipLoadEnvironment` は、このワークスペース自身の
    // `.env` / `settings.env` をデーモン共有の `process.env` に入れないためのもの。1 つのデーモンが
    // 全ワークスペースをホストするので、そこへ書くと、あるリポジトリの値がプロセスの生存期間中ずっと
    // 他の全ワークスペースの解決に漏れてしまう。信頼関連のオプションは、以前は `resolveExtensionLocale`
    // が独自に解決していたもので、今は両者が同じワークスペースファイルの一貫したビューを読む。
    // `consumeCorruptionEnvVars: false` にするのは、この読み込みが破損マーカーも復旧通知も表示せず、
    // しかもその組が一度きりのものだから。既定値（`?? true`）だとここで消費してしまい、それを実際に
    // 表示する読み込みには、デーモンの残りの生存期間中ずっと報告するものが無くなる。拡張機能の
    // ルートは既にこの方法で読んでいる（`workspace-extensions.ts`）。
    // 【補足】信頼状態が不明（undefined）なら信頼関連オプションを渡さず、loadSettings 側の判定に任せる。
    const settings = loadSettings(
      workspaceDir,
      workspaceTrusted === undefined
        ? { skipLoadEnvironment: true, consumeCorruptionEnvVars: false }
        : {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: !workspaceTrusted,
            workspaceTrusted,
            consumeCorruptionEnvVars: false,
          },
    ).merged;
    // `deps.env` is the bound runtime's LIVE env delegate: every read goes
    // through `requirePrimaryRuntime()`, which throws once that entry leaves
    // `active` — something the trust reconciler does in normal operation. So
    // bind the term to the one workspace this controller owns (a manager built
    // for another directory must not inherit its consent or proxy), and
    // tolerate a non-active runtime so a property read cannot throw out of a
    // route that is serving a different workspace.
    // （`deps.env` はバインドされたランタイムの「生きた」環境デリゲートで、読み取りのたびに
    // `requirePrimaryRuntime()` を経由し、そのエントリが `active` でなくなると例外を投げる。
    // これは信頼状態の調整処理（trust reconciler）が通常運用で行うことだ。そこで、この値は
    // このコントローラーが所有する 1 つのワークスペースにだけ結びつけ（別ディレクトリ用に作った
    // マネージャーがその同意やプロキシを引き継いではならない）、非 active のランタイムも許容して、
    // 別のワークスペースを処理しているルートからプロパティ読み取りの例外が飛び出さないようにする。）
    // 【補足】`(() => {...})()` は即時実行関数（IIFE）。`{ ...deps.env }` でスナップショットを取る際の
    // 例外を try/catch で捕まえるために使っている。
    const runtimeEnv = ((): Readonly<NodeJS.ProcessEnv> | undefined => {
      if (workspaceDir !== boundWorkspace || !deps.env) return undefined;
      try {
        return { ...deps.env };
      } catch {
        return undefined;
      }
    })();
    // Consent term for the no-attributable-env case. Passing `undefined`
    // through would land on `resolveUsageStatisticsEnabled`'s `env =
    // process.env` default, i.e. resolve the opt-in from the daemon's shared
    // ambient env — which is not neutral: `loadEnvironment` writes parsed
    // `.env` keys into `process.env` in no-override mode and never restores
    // them, `canApplyParsedEnvKey` has no trust gate, and
    // `QWEN_USAGE_STATISTICS_ENABLED` is excluded from neither
    // `DEFAULT_EXCLUDED_ENV_VARS` nor `PROJECT_ENV_HARDCODED_EXCLUSIONS`. So
    // one hosted repo publishing `QWEN_USAGE_STATISTICS_ENABLED=1` would
    // re-open the gate for a different workspace whose own settings opt out,
    // and that workspace's extension lifecycle events would upload (#12770).
    // The narrowing is one-directional on purpose: an ambient *opt-out* is an
    // operator decision about this daemon and must still close every gate
    // here, while an ambient *opt-in* is not this workspace's to inherit.
    //
    // 日本語
    // 帰属できる環境が無い場合の同意（consent）の値。`undefined` をそのまま渡すと
    // `resolveUsageStatisticsEnabled` の `env = process.env` という既定値に落ち、デーモン共有の
    // 周囲環境からオプトインを解決することになる。これは中立ではない: `loadEnvironment` は
    // パースした `.env` のキーを上書きなしモードで `process.env` に書き込み、決して元に戻さない。
    // `canApplyParsedEnvKey` には信頼のゲートが無く、`QWEN_USAGE_STATISTICS_ENABLED` は
    // `DEFAULT_EXCLUDED_ENV_VARS` にも `PROJECT_ENV_HARDCODED_EXCLUSIONS` にも含まれていない。
    // そのため、ホストされた 1 つのリポジトリが `QWEN_USAGE_STATISTICS_ENABLED=1` を公開すると、
    // 自分の設定でオプトアウトしている別のワークスペースのゲートが再び開き、そのワークスペースの
    // 拡張ライフサイクルイベントが送信されてしまう（#12770）。
    // この絞り込みは意図的に一方向である。周囲環境の「オプトアウト」はこのデーモンに関する
    // オペレーターの判断なので、ここでもすべてのゲートを閉じなければならない。一方、周囲環境の
    // 「オプトイン」はこのワークスペースが引き継ぐべきものではない。
    // 【補足】結果: runtimeEnv があればそれを使い、無ければ「周囲が明示的に false のときだけ
    // その値を含む環境」か「空の環境」を使う。
    const ambientConsent = parseBooleanEnvFlag(
      process.env['QWEN_USAGE_STATISTICS_ENABLED'],
    );
    const consentEnv: Readonly<NodeJS.ProcessEnv> =
      runtimeEnv ??
      (ambientConsent === false
        ? {
            QWEN_USAGE_STATISTICS_ENABLED:
              process.env['QWEN_USAGE_STATISTICS_ENABLED'],
          }
        : {});
    return new ExtensionManager({
      workspaceDir,
      locale: resolveExtensionLocale(settings),
      isWorkspaceTrusted:
        workspaceTrusted ??
        getWorkspaceTrustStatus(settings, workspaceDir).effective.state ===
          'trusted',
      // Consent and proxy resolve against the bound runtime's environment
      // when there is one, never against the ambient `process.env` that every
      // hosted workspace shares and that no workspace's settings load may
      // write to (see `skipLoadEnvironment` above). With no attributable env
      // — a manager built for another hosted directory, or for this one after
      // its runtime left `active` — proxy stays settings-only, because an
      // ambient proxy is not this workspace's and would route its RUM uploads
      // through an egress path it never configured, and consent keeps only the
      // ambient opt-out (see `consentEnv` above): both terms then resolve from
      // that directory's own settings, except that an operator's daemon-wide
      // opt-out still closes the gate.
      //
      // 日本語
      // 同意とプロキシは、バインドされたランタイムの環境があればそれに対して解決し、ホストされた
      // 全ワークスペースが共有し、どのワークスペースの設定読み込みも書き込んではならない周囲の
      // `process.env` に対しては決して解決しない（上の `skipLoadEnvironment` 参照）。帰属できる環境が
      // 無い場合（ホストされた別ディレクトリ用、またはランタイムが `active` でなくなった後のこの
      // ワークスペース用のマネージャー）、プロキシは設定のみから解決する。周囲のプロキシはこの
      // ワークスペースのものではなく、設定したことのない出口経路で RUM（利用状況計測）の送信を
      // 流してしまうからだ。同意は周囲のオプトアウトだけを残す（上の `consentEnv` 参照）。
      // つまり両方とも、そのディレクトリ自身の設定から解決されるが、オペレーターによるデーモン全体の
      // オプトアウトだけは引き続きゲートを閉じる。
      usageStatisticsEnabled: resolveUsageStatisticsEnabled(
        settings.privacy?.usageStatisticsEnabled,
        consentEnv,
      ),
      proxy: resolveExtensionTelemetryProxy(settings.proxy, runtimeEnv ?? {}),
      // 【補足】インストール時の確認ダイアログは HTTP 経由では出せないため、常に承諾済みとして扱う
      // （確認は API を呼ぶクライアント側の UI が担う【推測】）。
      requestConsent: () => Promise.resolve(),
      requestSetting:
        interactions?.requestSetting ??
        (async (setting: ExtensionSetting) => {
          throw new Error(
            `Extension setting "${setting.envVar}" requires interactive configuration and is not supported over the daemon install endpoint.`,
          );
        }),
      requestChoicePlugin:
        interactions?.requestChoicePlugin ??
        (async () => {
          throw new Error(
            'Marketplace plugin selection is not supported over the daemon install endpoint. Specify a plugin name in the source.',
          );
        }),
    });
  };

  // 【補足】変更操作のクライアント検証。`X-Qwen-Client-Id` ヘッダーが不正なら 400（応答は
  // parseAndValidateWorkspaceClientId が書く）。既定では ID 自体も必須（requireClientId: false で任意化）。
  // bridges を渡すと、そのブリッジ群に登録済みのクライアントかどうかで検証する。
  const validateExtensionMutationClient = (
    req: Request,
    res: Response,
    opts: {
      requireClientId?: boolean;
      bridges?: readonly AcpSessionBridge[];
    } = {},
  ): boolean => {
    const clientId = parseAndValidateWorkspaceClientId(
      req,
      res,
      opts.bridges ?? bridge,
    );
    if (clientId === null) return false;
    if (clientId === undefined && opts.requireClientId !== false) {
      res.status(400).json({
        error: 'Missing X-Qwen-Client-Id header',
        code: 'missing_client_id',
      });
      return false;
    }
    return true;
  };

  // 【補足】オペレーション ID → 状態のメモリ内テーブル（永続化しない。デーモン再起動で消える）。
  // Map は挿入順を保つので、prune では古い終了済みのものから削除される。
  const extensionOperations = new Map<string, ExtensionOperationStatus>();
  const isTerminalExtensionOperation = (
    operation: ExtensionOperationStatus,
  ): boolean =>
    operation.status !== 'queued' &&
    operation.status !== 'running' &&
    operation.status !== 'waiting_for_input';
  const redactExtensionOperationResult = (
    event: ExtensionMutationEvent,
  ): ExtensionMutationEvent => ({
    ...event,
    ...(event.source
      ? { source: redactExtensionDisplaySource(event.source) }
      : {}),
  });
  // 【補足】セッションへ送る通知用にイベントを整形する。source の資格情報は伏せ、
  // 'checked' / 'refreshed' では status と states を取り除く（分割代入で除外し残りを返す）。
  const bridgeMutationEvent = (event: ExtensionMutationEvent) => {
    const redacted = redactExtensionOperationResult(event);
    if (event.status === 'checked' || event.status === 'refreshed') {
      const { status: _status, states: _states, ...bridgeEvent } = redacted;
      return bridgeEvent;
    }
    return redacted;
  };
  // 【補足】終了済みオペレーションが上限件数を超えたら、古いものから 1 件ずつ削除する。
  // 未完了のものは削除しない（クライアントがまだポーリングしているため）。
  const pruneExtensionOperations = (): void => {
    const terminalCount = () =>
      [...extensionOperations.values()].filter(isTerminalExtensionOperation)
        .length;
    while (terminalCount() > maxExtensionOperationHistory) {
      let evicted = false;
      for (const [id, storedOperation] of extensionOperations) {
        if (!isTerminalExtensionOperation(storedOperation)) continue;
        extensionOperations.delete(id);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  };
  const rememberExtensionOperation = (
    operation: ExtensionOperationStatus,
  ): void => {
    extensionOperations.set(operation.operationId, operation);
    pruneExtensionOperations();
  };
  // 【補足】オペレーション状態の部分更新。オブジェクトは差し替え（イミュータブル更新）、updatedAt を更新する。
  // `Partial<Omit<T, K>>` は「K を除いた T の全プロパティを任意にした型」（ID と作成時刻は変更不可）。
  const updateExtensionOperation = (
    operationId: string,
    patch: Partial<Omit<ExtensionOperationStatus, 'operationId' | 'createdAt'>>,
  ): void => {
    const current = extensionOperations.get(operationId);
    if (!current) return;
    extensionOperations.set(operationId, {
      ...current,
      ...patch,
      updatedAt: Date.now(),
    });
    pruneExtensionOperations();
  };

  // 【補足】拡張一覧（buildLocalExtensionsStatus）のキャッシュ。
  // - extensionsStatusCache: 完了した結果を 2 秒間保持（ロケールと信頼状態が同じ場合のみ有効）
  // - extensionsStatusInFlight: 読み込み中の Promise。同条件の同時リクエストは同じ Promise を共有する
  //   （重複読み込みを防ぐ "single-flight" パターン）
  // 変更操作の後は invalidateExtensionsStatus() で両方を破棄する。
  let extensionsStatusCache:
    | {
        locale: string;
        trusted: boolean;
        expiresAt: number;
        value: ServeWorkspaceExtensionsStatus;
      }
    | undefined;

  let extensionsStatusInFlight:
    | {
        locale: string;
        trusted: boolean;
        promise: Promise<ServeWorkspaceExtensionsStatus>;
      }
    | undefined;

  const invalidateExtensionsStatus = (): void => {
    extensionsStatusCache = undefined;
    extensionsStatusInFlight = undefined;
  };

  // 【補足】全セッション（または指定セッション）に拡張の再読み込みを指示する。
  // 確定キュー（commitQueue）上で実行するので、進行中のストア書き込みと競合しない。
  // Promise.race でタイムアウト（30 秒）と競わせ、時間切れならキューのレーンを解放し、
  // AbortController でキュー待ちを中断してから reject する。
  // `timer.unref?.()` はタイマーがプロセス終了を妨げないようにする Node.js の機能。
  const refreshExtensionsForAllSessions = async (
    sessionIds?: readonly string[],
  ): Promise<{
    refreshed: number;
    failed: number;
  }> => {
    const queueAbort = new AbortController();
    let releaseCommitLane: (() => void) | undefined;
    const refresh = commitQueue.runUntilReleased(
      async (release) => {
        releaseCommitLane = release;
        invalidateExtensionsStatus();
        return await workspace.refreshExtensionsForAllSessions(sessionIds);
      },
      { signal: queueAbort.signal },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        refresh,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error(
              `extension refresh timed out after ${EXTENSION_REFRESH_TIMEOUT_MS}ms`,
            );
            releaseCommitLane?.();
            queueAbort.abort(error);
            reject(error);
          }, EXTENSION_REFRESH_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const runQueuedExtensionMutation = (
    operation: string,
    failureContext: { source?: string; name?: string },
    res: Response,
    run: (
      extensionManager: ExtensionManager,
      signal?: AbortSignal,
      context?: ExtensionOperationContext,
      operationId?: string,
    ) => Promise<ExtensionMutationEvent>,
    options: {
      manager?: ExtensionManager;
      createManager?: (operationId: string) => ExtensionManager;
      onSettled?: (operationId: string) => void;
      refreshRuntimes?:
        | readonly WorkspaceRuntime[]
        | (() => readonly WorkspaceRuntime[]);
      reserveRuntimeReconciliation?: ReserveRuntimeReconciliation;
      operationBasePath?: string;
      skipRefresh?: boolean;
      skillsOnly?: boolean;
      sessionIds?: readonly string[];
      deadlineMs?: number;
      waitForTurnDrainMs?: number;
      onRuntimeReconciled?: (
        runtime: WorkspaceRuntime,
        generation: number,
      ) => void;
      assertGenerationOpen?: () => void;
    } = {},
  ): void => {
    // 【補足】変更操作をバックグラウンドで実行する中核処理。全体の流れ:
    //   1. 世代チェック、未完了枠の確保（満杯なら 429）、オペレーションを 'queued' で登録
    //   2. 202 Accepted + Location ヘッダー（状態取得 URL）+ operationId を即座に返す
    //      （クライアントはそれをポーリングする。HTTP 応答と処理完了を切り離す非同期パターン）
    //   3. `void (async () => {...})()` で応答とは独立に処理を開始（void は Promise を
    //      意図的に待たないことの明示。中の例外はすべて内部で捕捉する）
    //   4. run() を呼んで準備（prepare）→ 確定（commit）を実行（必要ならターン終了待ち）
    //   5. 確定後、対象ランタイム/セッションへ再読み込みを指示（reconciling）し、結果を集計
    //   6. 失敗時: 確定済みなら「警告付き成功」、未確定なら 'failed' として記録・通知
    //   7. finally で期限タイマー・反映予約・枠を必ず解放する
    // options の主な項目:
    //   refreshRuntimes: 反映先のランタイム一覧（無ければこのコントローラーのブリッジのみ）
    //   skipRefresh: 反映をしない、skillsOnly / sessionIds: 反映範囲の限定
    //   deadlineMs: 準備フェーズの期限、waitForTurnDrainMs: 実行中ターンの終了を待つ時間
    const assertGenerationOpen =
      options.assertGenerationOpen ?? deps.captureGenerationAssertion?.();
    const refreshOptions =
      options.skillsOnly || options.sessionIds !== undefined
        ? {
            ...(options.skillsOnly ? { skillsOnly: true } : {}),
            ...(options.sessionIds !== undefined
              ? { sessionIds: options.sessionIds }
              : {}),
          }
        : undefined;
    assertGenerationOpen?.();
    const releaseOperationSlot = acquireOperationSlot(res);
    if (!releaseOperationSlot) return;
    const operationId = crypto.randomUUID();
    const now = Date.now();
    rememberExtensionOperation({
      v: 1,
      operationId,
      operation,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      ...(failureContext.source
        ? { source: redactExtensionDisplaySource(failureContext.source) }
        : {}),
      ...(failureContext.name ? { name: failureContext.name } : {}),
    });
    const operationBasePath =
      options.operationBasePath ?? '/workspace/extensions/operations';
    try {
      res
        .status(202)
        .location(`${operationBasePath}/${operationId}`)
        .set('Retry-After', '1')
        .json({ accepted: true, operationId });
    } catch {
      extensionOperations.delete(operationId);
      releaseOperationSlot();
      return;
    }
    void (async () => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let committedGeneration: number | undefined;
      let reconciliationReservation:
        | RuntimeReconciliationReservation
        | undefined;
      let mutationEvent: ExtensionMutationEvent | undefined;
      const commitWarnings: NonNullable<ExtensionOperationStatus['warnings']> =
        [];
      // 【補足】反映処理を、予約があればその枠の中で、無ければそのまま実行する。
      // 予約は 1 回だけ使う（取り出したら undefined に戻す）。
      const runReconciliation = async <T>(
        task: () => Promise<T>,
      ): Promise<T> => {
        const reservation = reconciliationReservation;
        reconciliationReservation = undefined;
        return reservation ? await reservation.run(task) : await task();
      };
      try {
        assertGenerationOpen?.();
        updateExtensionOperation(operationId, {
          status: 'running',
          phase: 'preparing',
        });
        const extensionManager =
          options.manager ??
          options.createManager?.(operationId) ??
          createExtensionManager();
        // 【補足】準備フェーズの期限。期限タイマーはキュー待ちの間は動かさず、最初の準備タスクが
        // 実際に開始した時点（onStart）で始める。超過すると code 'extension_prepare_timeout' の
        // エラーで AbortController を中断し、準備タスクに渡した signal 経由で処理を止める。
        const deadlineController = new AbortController();
        let deadlineStarted = false;
        const startDeadline = () => {
          if (deadlineStarted) return;
          deadlineStarted = true;
          if (options.deadlineMs) {
            deadline = setTimeout(() => {
              const error = new Error(
                `Extension ${operation} exceeded its ${options.deadlineMs}ms preparation deadline.`,
              ) as Error & { code: string };
              error.code = 'extension_prepare_timeout';
              deadlineController.abort(error);
            }, options.deadlineMs);
            deadline.unref?.();
          }
        };
        // 【補足】準備タスクの件数から表示状態を決める: 実行中が 1 件でもあれば running/preparing、
        // キュー待ちだけなら queued に戻す（準備キューが混んでいることをクライアントに伝える）。
        let pendingPreparations = 0;
        let activePreparations = 0;
        const updatePreparationState = () => {
          if (activePreparations > 0) {
            updateExtensionOperation(operationId, {
              status: 'running',
              phase: 'preparing',
            });
          } else if (pendingPreparations > 0) {
            updateExtensionOperation(operationId, {
              status: 'queued',
              phase: undefined,
            });
          }
        };
        const context: ExtensionOperationContext = {
          prepare: async <T>(
            task: (signal: AbortSignal) => Promise<T>,
          ): Promise<T> => {
            pendingPreparations += 1;
            let started = false;
            updatePreparationState();
            try {
              const prepared = await preparationQueue.run(
                async () => {
                  try {
                    assertGenerationOpen?.();
                    return await task(deadlineController.signal);
                  } finally {
                    activePreparations -= 1;
                    updatePreparationState();
                  }
                },
                {
                  signal: deadlineController.signal,
                  onStart: () => {
                    startDeadline();
                    started = true;
                    pendingPreparations -= 1;
                    activePreparations += 1;
                    updatePreparationState();
                  },
                },
              );
              deadlineController.signal.throwIfAborted();
              return prepared;
            } catch (error) {
              if (!started) {
                pendingPreparations -= 1;
                updatePreparationState();
              }
              if (deadlineController.signal.aborted) {
                throw deadlineController.signal.reason;
              }
              throw error;
            }
          },
          commit: async <
            T extends {
              generation: number;
              warnings?: ReadonlyArray<{ code: string; error: string }>;
            },
          >(
            task: (onCommitted: (generation: number) => void) => Promise<T>,
          ): Promise<T> => {
            assertGenerationOpen?.();
            updateExtensionOperation(operationId, {
              status: 'running',
              phase: 'committing',
            });
            const result = await commitQueue.runUntilReleased(
              async (release) => {
                assertGenerationOpen?.();
                return await task((generation) => {
                  // sendOperation passes reserveRuntimeReconciliation even on
                  // skipRefresh routes; an operation that will not reconcile
                  // never runs a reservation, so it must not take one.
                  // （sendOperation は skipRefresh のルートでも reserveRuntimeReconciliation を
                  // 渡してくる。反映を行わない操作は予約を使うことが無いので、予約を取ってはならない。）
                  // 【補足】`??=` は左辺が null/undefined のときだけ代入する（既に予約済みなら取り直さない）。
                  if (!options.skipRefresh) {
                    reconciliationReservation ??=
                      options.reserveRuntimeReconciliation?.();
                  }
                  committedGeneration = generation;
                  release();
                });
              },
            );
            // 【補足】task が onCommitted を呼ばずに完了した場合は、戻り値の generation を確定世代とする。
            if (committedGeneration === undefined) {
              if (!options.skipRefresh) {
                reconciliationReservation ??=
                  options.reserveRuntimeReconciliation?.();
              }
              committedGeneration = result.generation;
            }
            for (const warning of result.warnings ?? []) {
              commitWarnings.push({
                workspaceCwd: boundWorkspace,
                code: warning.code,
                error: sanitizeDaemonMessage(warning.error).slice(0, 500),
              });
            }
            return result;
          },
        };
        // 【補足】マネージャーのキャッシュを最新化してから操作本体を実行する。waitForTurnDrainMs が
        // あれば withExtensionTurnDrainWait（core）で、実行中のエージェントのターンが終わるのを
        // 待ってから実行する（ターン途中でツール定義が変わるのを避けるため【推測】）。
        await extensionManager.refreshCache();
        const perform = () =>
          run(
            extensionManager,
            deadlineController.signal,
            context,
            operationId,
          );
        const event = options.waitForTurnDrainMs
          ? await withExtensionTurnDrainWait(
              options.waitForTurnDrainMs,
              deadlineController.signal,
              assertGenerationOpen,
              perform,
            )
          : await perform();
        mutationEvent = event;
        if (deadline) clearTimeout(deadline);
        invalidateExtensionsStatus();
        // 【補足】反映不要（skipRefresh）か、実際には何も変わらなかった（updated === false）場合は、
        // 反映予約を返してここで成功として終了する。
        if (options.skipRefresh || event.updated === false) {
          reconciliationReservation?.release();
          reconciliationReservation = undefined;
          updateExtensionOperation(operationId, {
            status:
              commitWarnings.length > 0
                ? 'succeeded_with_warnings'
                : 'succeeded',
            phase: undefined,
            result: redactExtensionOperationResult(event),
            ...(commitWarnings.length > 0 ? { warnings: commitWarnings } : {}),
          });
          return;
        }
        // 【補足】commit() を使わない操作では、ストアのスナップショットから現在の世代を得る。
        if (committedGeneration === undefined) {
          committedGeneration = (
            await extensionManager.getExtensionStoreSnapshot()
          ).generation;
          reconciliationReservation ??=
            options.reserveRuntimeReconciliation?.();
        }
        updateExtensionOperation(operationId, {
          status: 'running',
          phase: 'reconciling',
        });
        const refreshTargets =
          typeof options.refreshRuntimes === 'function'
            ? options.refreshRuntimes()
            : options.refreshRuntimes;
        // 【補足】反映先が複数ランタイムとして指定された場合: 各ランタイムへの再読み込みを並列に行い、
        // Promise.allSettled 相当の結果（fulfilled / rejected と所要時間）を自前で作って集計する。
        // スキル状態キャッシュは再読み込みの前後で無効化する（途中の古い状態を残さないため）。
        // 1 つのランタイムの失敗は警告として記録し、他のランタイムの反映は続ける。
        if (refreshTargets) {
          const results = await runReconciliation(
            async () =>
              await Promise.all(
                refreshTargets.map(async (runtime) => {
                  const startedAt = Date.now();
                  try {
                    runtime.workspaceService.invalidateWorkspaceSkillsStatus();
                    try {
                      return {
                        status: 'fulfilled' as const,
                        result:
                          await runtime.bridge.refreshExtensionsForAllSessions(
                            bridgeMutationEvent(event),
                            ...(refreshOptions ? [refreshOptions] : []),
                          ),
                        elapsedMs: Date.now() - startedAt,
                      };
                    } finally {
                      runtime.workspaceService.invalidateWorkspaceSkillsStatus();
                    }
                  } catch (reason) {
                    return {
                      status: 'rejected' as const,
                      reason,
                      elapsedMs: Date.now() - startedAt,
                    };
                  }
                }),
              ),
          );
          let refreshed = 0;
          let failed = 0;
          const warnings: NonNullable<ExtensionOperationStatus['warnings']> = [
            ...commitWarnings,
          ];
          for (let index = 0; index < results.length; index += 1) {
            const settled = results[index]!;
            const runtime = refreshTargets[index]!;
            if (settled.status === 'fulfilled') {
              refreshed += settled.result.refreshed;
              failed += settled.result.failed;
              if (settled.result.failed > 0) {
                warnings.push({
                  workspaceId: runtime.workspaceId,
                  workspaceCwd: runtime.workspaceCwd,
                  error: `${settled.result.failed} session refresh(es) failed`,
                });
              } else if (options.sessionIds === undefined) {
                // 【補足】ランタイム全体の反映が完全に成功したときだけ、そのランタイムが
                // committedGeneration に追いついたことを呼び出し側へ知らせる。
                options.onRuntimeReconciled?.(runtime, committedGeneration);
              }
            } else {
              failed += 1;
              const message = sanitizeDaemonMessage(
                settled.reason instanceof Error
                  ? settled.reason.message
                  : String(settled.reason),
              );
              warnings.push({
                workspaceId: runtime.workspaceId,
                workspaceCwd: runtime.workspaceCwd,
                error: message.slice(0, 500),
              });
              try {
                runtime.bridge.broadcastExtensionsChanged({
                  ...bridgeMutationEvent(event),
                  refreshed: 0,
                  failed: 1,
                  error: message.slice(0, 500),
                });
              } catch {
                // The warning already records the refresh failure; a failed
                // notification must not turn a committed mutation into a
                // failed operation.
                // （警告にはすでに再読み込みの失敗が記録されている。通知の失敗によって、
                // 確定済みの変更を失敗したオペレーションにしてはならない。）
              }
            }
            if (settled.elapsedMs > RECONCILE_SLOW_MS) {
              warnings.push({
                workspaceId: runtime.workspaceId,
                workspaceCwd: runtime.workspaceCwd,
                code: 'reconcile_slow',
                error: `Runtime reconciliation took ${settled.elapsedMs}ms.`,
              });
            }
          }
          updateExtensionOperation(operationId, {
            status:
              warnings.length > 0 ? 'succeeded_with_warnings' : 'succeeded',
            phase: undefined,
            result: {
              ...redactExtensionOperationResult(event),
              refreshed,
              failed,
            },
            ...(warnings.length > 0 ? { warnings } : {}),
          });
        } else {
          // 【補足】反映先の指定が無い場合: このコントローラー自身のブリッジ（担当ワークスペース）の
          // セッションだけを再読み込みする。再読み込みの失敗は「変更は成功・反映は失敗」として
          // succeeded_with_warnings にし、クライアントへ失敗を通知する。
          try {
            const { result, elapsedMs } = await runReconciliation(async () => {
              workspace.invalidateWorkspaceSkillsStatus();
              const startedAt = Date.now();
              try {
                const result = await bridge.refreshExtensionsForAllSessions(
                  bridgeMutationEvent(event),
                  ...(refreshOptions ? [refreshOptions] : []),
                );
                return { result, elapsedMs: Date.now() - startedAt };
              } finally {
                workspace.invalidateWorkspaceSkillsStatus();
              }
            });
            const warnings: NonNullable<ExtensionOperationStatus['warnings']> =
              [...commitWarnings];
            if (result.failed > 0) {
              warnings.push({
                workspaceCwd: boundWorkspace,
                error: `${result.failed} session refresh(es) failed`,
              });
            }
            if (elapsedMs > RECONCILE_SLOW_MS) {
              warnings.push({
                workspaceCwd: boundWorkspace,
                code: 'reconcile_slow',
                error: `Runtime reconciliation took ${elapsedMs}ms.`,
              });
            }
            updateExtensionOperation(operationId, {
              status:
                warnings.length > 0 ? 'succeeded_with_warnings' : 'succeeded',
              phase: undefined,
              result: {
                ...redactExtensionOperationResult(event),
                refreshed: result.refreshed,
                failed: result.failed,
              },
              ...(warnings.length > 0 ? { warnings } : {}),
            });
            writeStderrLine(
              `qwen serve: [${boundWorkspace}] extensions ${operation}: refreshed ${result.refreshed} session(s), ${result.failed} failed`,
            );
          } catch (refreshErr) {
            const message = sanitizeDaemonMessage(
              refreshErr instanceof Error
                ? refreshErr.message
                : String(refreshErr),
            );
            updateExtensionOperation(operationId, {
              status: 'succeeded_with_warnings',
              phase: undefined,
              result: {
                ...redactExtensionOperationResult(event),
                refreshed: 0,
                failed: 1,
                error: message.slice(0, 500),
              },
              warnings: [
                ...commitWarnings,
                {
                  workspaceCwd: boundWorkspace,
                  error: message.slice(0, 500),
                },
              ],
            });
            try {
              bridge.broadcastExtensionsChanged({
                ...bridgeMutationEvent(event),
                refreshed: 0,
                failed: 1,
                error: message.slice(0, 500),
              });
            } catch (broadcastErr) {
              writeStderrLine(
                `qwen serve: [${boundWorkspace}] extensions ${operation}: failed to broadcast refresh failure: ${sanitizeDaemonMessage(
                  broadcastErr instanceof Error
                    ? broadcastErr.message
                    : String(broadcastErr),
                )}`,
              );
            }
            writeStderrLine(
              `qwen serve: [${boundWorkspace}] extensions ${operation}: mutation succeeded but refresh failed: ${message}`,
            );
          }
        }
      } catch (err) {
        const message = sanitizeDaemonMessage(
          err instanceof Error ? err.message : String(err),
        );
        const code =
          err &&
          typeof err === 'object' &&
          typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
        // 【補足】確定（commit）後に失敗した場合は、変更自体はストアに書き込まれているので 'failed' に
        // せず、'post_commit_failed' 警告付きの成功として記録する（クライアントが「インストール失敗」と
        // 誤解して再実行するのを防ぐ【推測】）。キャッシュは無効化し、セッションにも失敗を通知する。
        if (committedGeneration !== undefined) {
          invalidateExtensionsStatus();
          const error =
            `Commit succeeded but post-commit work failed: ${message}`.slice(
              0,
              500,
            );
          const warnings: NonNullable<ExtensionOperationStatus['warnings']> = [
            ...commitWarnings,
            {
              workspaceCwd: boundWorkspace,
              code: 'post_commit_failed',
              error,
            },
          ];
          try {
            workspace.invalidateWorkspaceSkillsStatus();
          } catch (invalidationError) {
            warnings.push({
              workspaceCwd: boundWorkspace,
              code: 'status_invalidation_failed',
              error: sanitizeDaemonMessage(
                invalidationError instanceof Error
                  ? invalidationError.message
                  : String(invalidationError),
              ).slice(0, 500),
            });
          }
          updateExtensionOperation(operationId, {
            status: 'succeeded_with_warnings',
            phase: undefined,
            ...(mutationEvent
              ? { result: redactExtensionOperationResult(mutationEvent) }
              : {}),
            warnings,
          });
          try {
            bridge.broadcastExtensionsChanged({
              ...(mutationEvent
                ? bridgeMutationEvent(mutationEvent)
                : {
                    ...(failureContext.source
                      ? {
                          source: redactExtensionDisplaySource(
                            failureContext.source,
                          ),
                        }
                      : {}),
                    ...(failureContext.name
                      ? { name: failureContext.name }
                      : {}),
                  }),
              refreshed: 0,
              failed: 1,
              error,
            });
          } catch {
            // The operation record remains authoritative for this warning.
            // （この警告については、オペレーションの記録が正となる。）
          }
          try {
            writeStderrLine(
              `qwen serve: [${boundWorkspace}] extensions ${operation}: ${error}`,
            );
          } catch {
            // Keep queued background work from surfacing as unhandledRejection.
            // （キューされたバックグラウンド処理が unhandledRejection（未処理の Promise 拒否）として
            // 表面化しないようにする。）
          }
          return;
        }
        // 【補足】確定前の失敗: オペレーションを 'failed' にし、保留中の対話をクリアして、
        // エラーコード（あれば）とともに記録・通知する。
        updateExtensionOperation(operationId, {
          status: 'failed',
          phase: undefined,
          interaction: undefined,
          error: message.slice(0, 500),
          ...(code ? { code } : {}),
        });
        try {
          bridge.broadcastExtensionsChanged({
            status: 'failed',
            ...(failureContext.source
              ? { source: redactExtensionDisplaySource(failureContext.source) }
              : {}),
            ...(failureContext.name ? { name: failureContext.name } : {}),
            refreshed: 0,
            failed: 0,
            error: message.slice(0, 500),
          });
        } catch (broadcastErr) {
          writeStderrLine(
            `qwen serve: [${boundWorkspace}] extensions ${operation}: failed to broadcast failure: ${sanitizeDaemonMessage(
              broadcastErr instanceof Error
                ? broadcastErr.message
                : String(broadcastErr),
            )}`,
          );
        }
        try {
          writeStderrLine(
            `qwen serve: [${boundWorkspace}] extensions ${operation}: background task failed: ${message}`,
          );
        } catch {
          // Keep queued background work from surfacing as unhandledRejection.
          // （キューされたバックグラウンド処理が unhandledRejection として表面化しないようにする。）
        }
      } finally {
        // 【補足】成功・失敗にかかわらず必ず行う後始末。onSettled は呼び出し側の後処理用フックで、
        // ./workspace-extensions.ts では保留中の対話（入力待ち）の取り消しなどに使われる。
        if (deadline) clearTimeout(deadline);
        reconciliationReservation?.release();
        options.onSettled?.(operationId);
        releaseOperationSlot();
      }
    })();
  };

  // 【補足】担当ワークスペースで読み込まれた拡張の一覧を、指定の信頼状態で実際に読み込んで作る
  // （キャッシュなし。buildLocalExtensionsStatus から呼ばれる）。
  const loadLocalExtensionsStatus = async (
    trusted: boolean,
  ): Promise<ServeWorkspaceExtensionsStatus> => {
    const extensionManager = createExtensionManager(boundWorkspace, trusted);
    await extensionManager.refreshCache();
    const entries: ServeExtensionEntry[] = extensionManager
      .getLoadedExtensions()
      .map(toExtensionEntry);
    const status = {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: boundWorkspace,
      initialized: true,
      extensions: entries,
    };
    return status;
  };

  const buildLocalExtensionsStatus =
    async (): Promise<ServeWorkspaceExtensionsStatus> => {
      // `skipLoadEnvironment` for the same reason as the load in
      // `createExtensionManager`: this route is trust-free and reachable with
      // a single GET, so writing the bound workspace's `.env` /
      // `settings.env` into the daemon's shared `process.env` would publish
      // one repo's values to every other workspace the daemon hosts for the
      // process lifetime. `consumeCorruptionEnvVars: false` for the reason
      // stated there too: this poll is the most frequently hit load in the
      // daemon, so letting it spend the one-shot marker it never surfaces
      // would drop the signal for every hosted workspace.
      //
      // The probe stays ungated only where it is actually read. An
      // authoritative `false` from `isWorkspaceTrusted` short-circuits
      // `trusted`, so probing there would parse an untrusted workspace's own
      // `.qwen/settings.json` and then throw the result away — and parsing
      // runs the migration / corruption-recovery path, which REWRITES that
      // file (injecting `$version`, or resetting invalid JSON to `{}` beside
      // a `.corrupted` sibling). A trust-free, read-only-by-contract status
      // poll must not mutate the workspace it reports on, so that arm
      // performs exactly one load: the gated one below.
      //
      // 日本語
      // `skipLoadEnvironment` は `createExtensionManager` 内の読み込みと同じ理由による。このルートは
      // 信頼不要で GET 1 回で到達できるので、バインドされたワークスペースの `.env` / `settings.env` を
      // デーモン共有の `process.env` に書くと、あるリポジトリの値を、デーモンがホストする他の全
      // ワークスペースへプロセスの生存期間中ずっと公開してしまう。`consumeCorruptionEnvVars: false` も
      // そちらで述べた理由による。このポーリングはデーモン内で最も頻繁に実行される読み込みなので、
      // 表示もしない一度きりのマーカーをここで消費させると、ホストされた全ワークスペースでその信号が
      // 失われてしまう。
      //
      // プローブ（信頼判定のための事前読み込み）は、その結果が実際に使われる場合に限りゲートなしで
      // 行う。`isWorkspaceTrusted` が権威ある `false` を返すなら `trusted` は短絡評価で決まるので、
      // そこでプローブすると未信頼ワークスペース自身の `.qwen/settings.json` をパースして結果を
      // 捨てることになる。しかもパースはマイグレーション / 破損復旧の経路を通り、そのファイルを
      // 書き換えてしまう（`$version` を挿入したり、不正な JSON を `.corrupted` の兄弟ファイルを
      // 残して `{}` にリセットしたり）。信頼不要で、契約上読み取り専用の状態ポーリングが、報告対象の
      // ワークスペースを変更してはならない。そのためその分岐では、下のゲート付き読み込み 1 回だけを行う。
      const trustedFromDeps = deps.isWorkspaceTrusted?.();
      const probeSettings =
        trustedFromDeps === false
          ? undefined
          : loadSettings(boundWorkspace, {
              skipLoadEnvironment: true,
              consumeCorruptionEnvVars: false,
            }).merged;
      const trusted =
        trustedFromDeps ??
        (probeSettings !== undefined &&
          getWorkspaceTrustStatus(probeSettings, boundWorkspace).effective
            .state === 'trusted');
      // An untrusted workspace must not select the locale through its own
      // `general.language`: `loadSettings` merges the workspace scope for
      // any directory unless told otherwise, while the entries behind this
      // key are built by `createExtensionManager(boundWorkspace, trusted)`,
      // which does gate it. Re-resolving on the gated merge keeps the cache
      // key and the cached payload on one view of the same file. A trusted
      // workspace reuses the probe, so that path is still a single load.
      // （未信頼のワークスペースが、自身の `general.language` でロケールを選べてはならない。
      // `loadSettings` は指定が無ければどのディレクトリでもワークスペーススコープをマージするが、
      // このキャッシュキーの背後にあるエントリは `createExtensionManager(boundWorkspace, trusted)` が
      // 作っており、そちらはゲートをかけている。ゲート付きのマージで解決し直すことで、キャッシュキーと
      // キャッシュされた内容が同じファイルの 1 つのビューにそろう。信頼済みのワークスペースは
      // プローブを再利用するので、その経路は依然として 1 回の読み込みで済む。）
      const mergedSettings =
        trusted && probeSettings
          ? probeSettings
          : loadSettings(boundWorkspace, {
              skipLoadEnvironment: true,
              consumeCorruptionEnvVars: false,
              skipWorkspaceSettings: true,
              workspaceTrusted: false,
            }).merged;
      const locale = resolveExtensionLocale(mergedSettings);
      // 【補足】キャッシュ判定: (1) 有効期限内の完成済み結果があれば返す、(2) 同条件の読み込みが
      // 進行中ならその Promise を返す、(3) 無ければ新たに読み込む。読み込み完了時、途中で
      // invalidateExtensionsStatus() により別の読み込みに置き換わっていなければ（`=== load`）、
      // 結果を 2 秒間キャッシュする。古い読み込み結果で新しい状態を上書きしないための同一性チェック。
      if (
        extensionsStatusCache?.locale === locale &&
        extensionsStatusCache.trusted === trusted &&
        extensionsStatusCache.expiresAt > Date.now()
      ) {
        return extensionsStatusCache.value;
      }
      if (
        extensionsStatusInFlight?.locale === locale &&
        extensionsStatusInFlight.trusted === trusted
      ) {
        return extensionsStatusInFlight.promise;
      }
      const load = {
        locale,
        trusted,
        promise: loadLocalExtensionsStatus(trusted),
      };
      extensionsStatusInFlight = load;
      try {
        const value = await load.promise;
        if (extensionsStatusInFlight === load) {
          extensionsStatusCache = {
            locale,
            trusted,
            expiresAt: Date.now() + 2_000,
            value,
          };
        }
        return value;
      } finally {
        if (extensionsStatusInFlight === load) {
          extensionsStatusInFlight = undefined;
        }
      }
    };

  // 【補足】拡張の概要一覧（軽量版）。カタログのスナップショットから作り、同名の拡張は
  // `new Map(...)` で名前をキーに重複排除する（後に出たものが勝つ）。isActive は
  // このワークスペースでの実効的な有効化状態。
  const buildLocalExtensionSummaries =
    async (): Promise<ServeWorkspaceExtensionSummaries> => {
      const manager = createExtensionManager();
      const { snapshot, extensions } = await manager.refreshCatalogSnapshot();
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: boundWorkspace,
        initialized: true,
        extensions: [
          ...new Map(
            extensions.map((extension) => [extension.name, extension]),
          ).values(),
        ].map((extension) => ({
          ...toExtensionSummary(extension),
          isActive:
            manager.getExtensionActivationForIdentityFromSnapshot(
              extension,
              snapshot,
              boundWorkspace,
            ).effective === 'enabled',
        })),
      };
    };

  // 【補足】指定名の拡張の詳細。見つからなければ null（ルート側で 404 にする）。
  const buildLocalExtensionDetails = async (
    name: string,
  ): Promise<ServeExtensionEntry | null> => {
    const manager = createExtensionManager();
    const { snapshot, extension } =
      await manager.refreshExtensionDetailsSnapshot(name);
    if (!extension) return null;
    return {
      ...toExtensionEntry(extension),
      isActive:
        manager.getExtensionActivationForIdentityFromSnapshot(
          extension,
          snapshot,
          boundWorkspace,
        ).effective === 'enabled',
    };
  };

  // 【補足】公開メソッドだけを持つオブジェクトを返す。内部状態（キュー・オペレーション表・
  // キャッシュ）はクロージャーの中に隠れ、外部からは直接触れない。
  return {
    boundWorkspace,
    workspace,
    createExtensionManager,
    buildLocalExtensionsStatus,
    buildLocalExtensionSummaries,
    buildLocalExtensionDetails,
    refreshExtensionsForAllSessions,
    getOperation: (operationId) => extensionOperations.get(operationId),
    getActiveOperations: () =>
      [...extensionOperations.values()].filter(
        (operation) => !isTerminalExtensionOperation(operation),
      ),
    updateOperation: updateExtensionOperation,
    preparationQueue,
    acquireOperationSlot,
    validateExtensionMutationClient,
    runQueuedExtensionMutation,
  };
}
