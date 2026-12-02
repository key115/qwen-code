/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `POST /sessions/catalog` ルートを登録する。1 回のリクエストで
// 複数ワークスペース（最大 MAX_BATCH_WORKSPACES=20 件）のセッション一覧ページをまとめて返す
// 「バッチ版セッション一覧」。ワークスペースごとに成功ページまたはエラーを個別に返し、
// 1 つのワークスペースの失敗がリクエスト全体を失敗させない設計。
// - 登録元: packages/cli/src/serve/server.ts の registerSessionCatalogRoutes(app, workspaceRegistry)
// - 主な利用元: packages/sdk-typescript/src/daemon/DaemonClient.ts の listSessionsCatalog()
//   （SDK の公開 API。【推測】マルチワークスペース UI が複数プロジェクトのセッション一覧をまとめて取るため）
// - 1 ワークスペース分の一覧取得本体: packages/cli/src/serve/server/session-list.ts の
//   listWorkspaceSessionsForResponse()
// 【補足】zod はスキーマを宣言して実行時に入力を検証するライブラリ。Java の Bean Validation に近いが、
// 検証済みの値の TypeScript 型もスキーマから自動で推論される。
import type { Application } from 'express';
import { z } from 'zod';
import { parseSessionSource } from '@qwen-code/acp-bridge';
import { SessionOrganizationError } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  addDaemonRequestAttribute,
  hashDaemonWorkspace,
  withDaemonSpan,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { SessionGroupCatalog } from '@qwen-code/qwen-code-core';
import {
  InvalidCursorError,
  listWorkspaceSessionsForResponse,
  type ListWorkspaceSessionsResult,
} from '../server/session-list.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  failedBatchMember,
  isGenerationClosedError,
  MAX_BATCH_WORKSPACES,
  MAX_MEMBER_BYTES,
  MAX_SELECTOR_CHARS,
  resolveWorkspaceEntryBySelector,
} from '../workspace-route-runtime.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';

// 【補足】同時に読み込むワークスペース数の上限（【推測】ディスク I/O を一度に集中させないため）。
const READ_CONCURRENCY = 4;

// 【補足】リクエストボディのスキーマ。
// - workspaces: 'all'（登録済み全ワークスペース）か、{workspace: セレクタ, cursor?: 続きのページ位置} の配列
//   （ワークスペースごとに独立したカーソルでページングする）
// - options: 全ワークスペース共通の一覧オプション（並び順・件数・アーカイブ状態・グループ表示・
//   親セッション・起動元（source）で絞り込み など）
// - includeGroups: セッショングループの定義一覧も同梱するか
// `.strict()` は未知のキーを許さない指定（タイプミスを黙って無視しないため）。
const catalogRequestSchema = z
  .object({
    workspaces: z.union([
      z.literal('all'),
      z
        .array(
          z
            .object({
              workspace: z.string().min(1).max(MAX_SELECTOR_CHARS),
              cursor: z.string().max(16384).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MAX_BATCH_WORKSPACES),
    ]),
    options: z
      .object({
        sortBy: z.enum(['updatedAt', 'lastUserPromptAt']).optional(),
        size: z.number().int().min(1).max(100).optional(),
        archiveState: z.enum(['active', 'archived']).optional(),
        view: z.literal('organized').optional(),
        group: z.string().min(1).max(256).optional(),
        parentSessionId: z.string().min(1).max(256).optional(),
        sourceType: z.string().optional(),
        sourceId: z.string().optional(),
      })
      .strict()
      .optional(),
    includeGroups: z.boolean().optional(),
  })
  .strict();

// 【補足】応答の各要素（メンバー）に共通する識別情報。workspace はリクエストで指定されたセレクタ文字列を
// そのまま返し、クライアントが要求と結果を対応付けられるようにする。
interface CatalogMemberIdentity {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
}

// 【補足】`A & (B | C)` は交差型とユニオン型の組み合わせ。識別情報に加えて
// 「成功時のページ（＋任意の groups）」か「error オブジェクト」のどちらかを持つ。
// Java ならサブクラス 2 つで表すところを、TypeScript では構造的な型で表現し、
// `'error' in member` のようなプロパティ存在チェックで判別する。
type CatalogMember = CatalogMemberIdentity &
  (
    | (ListWorkspaceSessionsResult & { groups?: SessionGroupCatalog })
    | { error: { code: string; message: string; status: number } }
  );

export function registerSessionCatalogRoutes(
  app: Application,
  workspaceRegistry: WorkspaceRegistry,
): void {
  // 【補足】処理の流れ:
  // 1. ボディを zod で検証し、オプションの組み合わせ（group は organized ビュー専用、
  //    parentSessionId は organized ビューと併用不可、source 指定の妥当性）を確認
  // 2. 対象ワークスペース一覧（selections）を決定
  // 3. クライアント切断を AbortController で検知できるようにする
  // 4. 最大 READ_CONCURRENCY 本のワーカーで各ワークスペースを readMember() で並行に読む
  // 5. 切断されていなければ、結果を要求順の配列 { workspaces } で返す
  app.post('/sessions/catalog', async (req, res) => {
    // 【補足】safeParse は例外を投げず、{ success, data | error } を返す。
    const parsed = catalogRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: 'invalid_session_catalog_request',
        error: 'Invalid session catalog request.',
      });
      return;
    }
    // 【補足】分割代入＋デフォルト値。options が省略されていれば {}、includeGroups なら false になる。
    const { options = {}, includeGroups = false } = parsed.data;
    const source = parseSessionSource(options.sourceType, options.sourceId);
    if (
      'error' in source ||
      (options.group !== undefined && options.view !== 'organized') ||
      (options.parentSessionId !== undefined && options.view === 'organized')
    ) {
      res.status(400).json({
        code: 'invalid_session_catalog_request',
        error:
          'error' in source
            ? source.error
            : 'Group filters require organized view; parent filters cannot use it.',
      });
      return;
    }
    // 【補足】'all' 指定時は登録済みワークスペースを列挙し、カーソル無し（先頭ページ）で読む。
    // その結果 20 件を超えることがあるため、下で件数上限を再チェックする。
    const selections =
      parsed.data.workspaces === 'all'
        ? workspaceRegistry.listEntries().map((entry) => ({
            workspace: entry.workspaceCwd,
            cursor: undefined,
          }))
        : parsed.data.workspaces;
    if (selections.length > MAX_BATCH_WORKSPACES) {
      res.status(400).json({
        code: 'too_many_workspaces',
        error: `Select at most ${MAX_BATCH_WORKSPACES} workspaces per request.`,
      });
      return;
    }

    // 【補足】クライアントが接続を切ったら残りの読み込みを中止するための中断コントローラ
    // （AbortController）。req の 'aborted'、または応答完了前の res の 'close' で abort する。
    // controller.signal は各ワークスペースの読み込みに渡され、throwIfAborted() で早期終了する。
    // リスナーは finally で必ず外す（リーク防止）。
    const controller = new AbortController();
    const abort = () => controller.abort();
    const onClose = () => {
      if (!res.writableEnded) abort();
    };
    req.once('aborted', abort);
    res.once('close', onClose);
    if (req.aborted || res.destroyed) abort();

    // 【補足】1 ワークスペース分を読み、成功ページまたはエラーメンバーを返す（例外は外に投げない）。
    // `(typeof selections)[number]` は「selections 配列の要素の型」を取り出す型演算。
    // 主なエラー:
    // - 404 workspace_not_found: セレクタに該当するワークスペースが無い
    // - 503 workspace_runtime_unavailable: ランタイムが非アクティブ、または読み込み中に世代が入れ替わった
    // - 403 untrusted_workspace: プライマリワークスペースが未信頼
    // - 413 catalog_response_too_large: 1 メンバーの JSON が 512 KiB（MAX_MEMBER_BYTES）超
    // - 400/404/500: カーソル不正・グループ未存在・ストア読み込み失敗など
    const readMember = async (
      selection: (typeof selections)[number],
    ): Promise<CatalogMember> => {
      const { workspace, cursor } = selection;
      const entry = resolveWorkspaceEntryBySelector(
        workspaceRegistry,
        workspace,
      );
      if (!entry) {
        return failedBatchMember(
          workspace,
          undefined,
          404,
          'workspace_not_found',
          'Workspace is not registered with this daemon.',
        );
      }
      const unavailable = () =>
        failedBatchMember(
          workspace,
          entry,
          503,
          'workspace_runtime_unavailable',
          'Workspace runtime is not active.',
        );
      // 【補足】読み込み開始時点のランタイム世代（generation）を捕捉する。isCurrent() は、
      // その世代がまだ現役（エントリが登録されたまま・active・同じ世代）かを後から確認する関数。
      // ワークスペースの再起動や登録解除と読み込みが競合したとき、古い世代の結果を返さないために使う。
      const { generation, isCurrent } = captureWorkspaceEntryCurrency(
        workspaceRegistry,
        entry,
      );
      if (!generation || !isCurrent()) return unavailable();
      const runtime = generation.runtime;
      // 【補足】未信頼で拒否するのはプライマリだけ。非プライマリの未信頼ワークスペースは
      // 下の read() で mergeLive / allowSidecarWrite を false にし、ディスク上の一覧だけを
      // 読み取り専用で返す（ライブセッションとのマージやサイドカー書き込みをしない）。
      if (runtime.primary && !runtime.trusted) {
        return failedBatchMember(
          workspace,
          entry,
          403,
          'untrusted_workspace',
          'Workspace is not trusted.',
        );
      }
      try {
        // 【補足】1 ワークスペースの読み込み処理。
        // - withDaemonSpan: テレメトリ（トレーシング）のスパンで囲む。属性はワークスペースパスのハッシュのみ
        //   （生のパスを送らないため）
        // - runWithWorkspaceRuntimeStorage: そのワークスペース用のストレージ設定下で実行する
        // - paginateMerged: ライブセッションとディスク上の記録をマージした後でページングする
        // - includeGroups 指定時、ページにグループが含まれていなければ組織化サービスから別途取得する
        // - 世代が入れ替わっていたら（!isCurrent()）グループ取得を省いて早期に返し、呼び出し側で 503 にする
        const read = () =>
          withDaemonSpan(
            'qwen-code.daemon.session_catalog.member',
            {
              'qwen-code.workspace.hash': hashDaemonWorkspace(
                runtime.workspaceCwd,
              ),
            },
            () =>
              runWithWorkspaceRuntimeStorage(runtime, async () => {
                const page = await listWorkspaceSessionsForResponse(
                  runtime.bridge,
                  runtime.workspaceCwd,
                  { ...options, cursor },
                  {
                    mergeLive: runtime.trusted,
                    allowSidecarWrite: runtime.trusted,
                    paginateMerged: true,
                    includeGroups,
                    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
                    worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
                    signal: controller.signal,
                  },
                );
                controller.signal.throwIfAborted();
                if (!isCurrent()) return page;
                const groups = includeGroups
                  ? (page.groups ??
                    (await createSessionOrganizationService(
                      runtime.workspaceCwd,
                    ).listGroups()))
                  : undefined;
                return { ...page, ...(groups ? { groups } : {}) };
              }),
          );
        // 【補足】未信頼ワークスペースの読み込みでは、デバッグログをセッションに紐付けない
        // （runWithoutDebugLogSession）。【推測】未信頼ワークスペースの内容が
        // 現在のセッションのデバッグログに混入しないようにするため。
        const page = await (runtime.trusted
          ? read()
          : runWithoutDebugLogSession(read));
        if (!isCurrent()) return unavailable();
        // 【補足】各セッションに workspaceCwd を付与し、クライアントがどのワークスペースの
        // セッションかを判別できるようにする。その後、メンバー単位の応答サイズ上限を確認する。
        const result: CatalogMember = {
          workspace,
          workspaceId: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          ...page,
          sessions: page.sessions.map((session) => ({
            ...session,
            workspaceCwd: runtime.workspaceCwd,
          })),
        };
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_MEMBER_BYTES) {
          return failedBatchMember(
            workspace,
            entry,
            413,
            'catalog_response_too_large',
            'Catalog page exceeds 512 KiB; reduce size or omit groups.',
          );
        }
        return result;
      } catch (error) {
        // 【補足】例外の分類:
        // - 世代が閉じた／入れ替わった → 503（一時的に利用不可）
        // - InvalidCursorError → 400 invalid_cursor
        // - SessionOrganizationError → そのエラーコード。group_not_found は 404、
        //   ストア読み込み不能（session_organization_store_unreadable）は 500、それ以外は 400
        // - 想定外の例外 → 500 session_catalog_failed（内部メッセージは返さない）
        if (isGenerationClosedError(error) || !isCurrent())
          return unavailable();
        const known =
          error instanceof InvalidCursorError ||
          error instanceof SessionOrganizationError;
        const code =
          error instanceof InvalidCursorError
            ? 'invalid_cursor'
            : error instanceof SessionOrganizationError
              ? error.code
              : 'session_catalog_failed';
        const status =
          code === 'group_not_found'
            ? 404
            : known && code !== 'session_organization_store_unreadable'
              ? 400
              : 500;
        return failedBatchMember(
          workspace,
          entry,
          status,
          code,
          known ? error.message : 'Failed to read workspace session catalog.',
        );
      }
    };

    // 【補足】同時実行数を制限したワーカープール。
    // min(READ_CONCURRENCY, 件数) 個の非同期ワーカーを作り、各ワーカーが共有カウンタ nextIndex から
    // 次の添字を取って readMember() を実行する。JavaScript はシングルスレッドのイベントループなので
    // `nextIndex++` は競合しない（await の間に他ワーカーが進むだけ）。結果は添字の位置に入れるので、
    // 完了順に関係なく要求順が保たれる。中断（abort）されたら新しい読み込みを始めない。
    const workspaces: CatalogMember[] = new Array(selections.length);
    let nextIndex = 0;
    try {
      await Promise.all(
        Array.from(
          { length: Math.min(READ_CONCURRENCY, selections.length) },
          async () => {
            while (
              !controller.signal.aborted &&
              nextIndex < selections.length
            ) {
              const index = nextIndex++;
              workspaces[index] = await readMember(selections[index]!);
            }
          },
        ),
      );
      // 【補足】切断済みなら応答を書かない。テレメトリにメンバー数と、
      // いずれかのメンバーが打ち切られた（truncated）かを記録してから 200 で返す。
      if (!controller.signal.aborted) {
        addDaemonRequestAttribute(
          'qwen-code.daemon.session_catalog.members',
          workspaces.length,
        );
        addDaemonRequestAttribute(
          'qwen-code.daemon.session_catalog.truncated',
          workspaces.some(
            (member) => 'truncated' in member && member.truncated === true,
          ),
        );
        res.status(200).json({ workspaces });
      }
    } finally {
      req.off('aborted', abort);
      res.off('close', onClose);
    }
  });
}
