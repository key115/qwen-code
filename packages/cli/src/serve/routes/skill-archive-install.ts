/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル（skill）を ZIP アーカイブからインストールする HTTP ルートの共通処理。
// - parseSkillArchiveRequest(): リクエストを検証して SkillArchiveRequest に正規化する。
//   「raw」モード（本文が ZIP バイト列そのもの、application/octet-stream）と、
//   JSON 本文でローカル ZIP ファイルのパスを指定する「zip-file」モードの 2 形態を扱う。
// - runSkillArchiveInstall(): アーカイブ取得 → ロック取得 → 展開・公開（publish）→ 後片付けを
//   タイムアウト・キャンセル付きで実行し、進捗を「受領証（receipt）」に記録する。
// - sendSkillArchiveError(): 例外を HTTP ステータスと JSON エラーに変換して返す。
// 主な呼び出し元: packages/cli/src/serve/routes/workspace-skills.ts（global スコープと
// workspace スコープの install / install-archive ルート）。
// 関連: ../skill-archive-input.ts（アーカイブ受信・検証）、../skill-install-attempts.ts（受領証ストア）、
// ../workspace-skill-management.ts（実際の展開・公開処理とエラー型）。

import type { Request, Response } from 'express';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  acquireSkillArchive,
  validateSkillZipFileSource,
  type PreparedSkillArchive,
  type SkillZipFileSource,
} from '../skill-archive-input.js';
import {
  SKILL_INSTALL_BUDGET_MS,
  validateSkillInstallAttemptId,
  type SkillInstallAttempt,
  type SkillInstallAttemptStore,
} from '../skill-install-attempts.js';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  WorkspaceSkillManagementError,
  WorkspaceSkillRecoveryError,
  validateWorkspaceSkillName,
  type WorkspaceSkillInstallOptions,
  type WorkspaceSkillInstallRequest,
  type WorkspaceSkillMutationResult,
  type WorkspaceSkillScope,
} from '../workspace-skill-management.js';

// 【補足】検証済みのインストール要求。source が undefined の場合は「raw」モードで、
// ZIP 本体は HTTP リクエスト本文（ストリーム）から読み取る。source があればローカル ZIP ファイルを使う。
// attemptId はクライアントが付与する試行 ID で、同じ試行の結果を後から照会したり重複実行を防いだりするために使う。
export interface SkillArchiveRequest {
  name: string;
  scope: WorkspaceSkillScope;
  attemptId: string;
  source?: SkillZipFileSource;
}

// 【補足】リクエストを検証して SkillArchiveRequest を組み立てる。不正なら WorkspaceSkillManagementError を投げる
// （呼び出し側 workspace-skills.ts の catch で sendSkillArchiveError() により HTTP エラー化される）。
// - raw=true: name / attemptId はクエリ文字列から読み、本文は application/octet-stream の生 ZIP。
//   圧縮転送（Content-Encoding）は拒否し、Content-Length が上限（50 MiB）を超えていれば先に 413 を返す。
// - raw=false: JSON 本文から name / attemptId / scope / source を読む。scope はルートが想定する
//   スコープ（引数 scope）と一致しなければならない。
export function parseSkillArchiveRequest(
  req: Request,
  body: Record<string, unknown>,
  scope: WorkspaceSkillScope,
  raw: boolean,
): SkillArchiveRequest {
  const name = raw ? req.query['name'] : body['name'];
  if (typeof name !== 'string') {
    throw new WorkspaceSkillManagementError(
      'invalid_skill_name',
      'Skill name is required',
    );
  }
  const attemptId = validateSkillInstallAttemptId(
    raw ? req.query['attemptId'] : body['attemptId'],
  );
  let source: SkillZipFileSource | undefined;
  if (raw) {
    if (
      !req.is('application/octet-stream') ||
      req.headers['content-encoding'] !== undefined
    ) {
      throw new WorkspaceSkillManagementError(
        'invalid_skill_archive_media_type',
        'Use application/octet-stream without Content-Encoding',
        415,
      );
    }
    const length = req.headers['content-length'];
    if (
      length !== undefined &&
      (!/^\d+$/.test(length) || Number(length) > MAX_SKILL_ARCHIVE_BYTES)
    ) {
      throw new WorkspaceSkillManagementError(
        'skill_archive_too_large',
        'ZIP archive exceeds 50 MiB',
        413,
      );
    }
  } else {
    if (body['scope'] !== scope) {
      throw new WorkspaceSkillManagementError(
        scope === 'global'
          ? 'workspace_scope_requires_qualified_workspace'
          : 'global_scope_requires_singular_owner',
        'Skill scope does not match this config route',
      );
    }
    const value = body['source'];
    // 【補足】unknown 型の値を `in` 演算子と typeof で段階的に絞り込む（TypeScript の型ガード）。
    // Java のような instanceof による DTO 変換ではなく、実行時に構造を確認して型を確定させている。
    // sha256 は省略可能だが、指定されるなら文字列でなければならない。
    if (
      !value ||
      typeof value !== 'object' ||
      !('type' in value) ||
      value.type !== 'zip-file' ||
      !('path' in value) ||
      typeof value.path !== 'string' ||
      ('sha256' in value &&
        value.sha256 !== undefined &&
        typeof value.sha256 !== 'string')
    ) {
      throw new WorkspaceSkillManagementError(
        'invalid_skill_source',
        'zip-file requires an absolute path and an optional SHA-256',
      );
    }
    // 【補足】`...(条件 ? { sha256 } : {})` はスプレッド構文で、sha256 があるときだけプロパティを追加する書き方。
    // パスが絶対パスかどうか等の詳細検証は validateSkillZipFileSource()（../skill-archive-input.ts）が行う。
    source = {
      type: 'zip-file',
      path: value.path,
      ...('sha256' in value && typeof value.sha256 === 'string'
        ? { sha256: value.sha256 }
        : {}),
    };
    validateSkillZipFileSource(source);
  }
  return { name: validateWorkspaceSkillName(name), scope, attemptId, source };
}

// 【補足】例外を HTTP エラーレスポンスに変換する。接続が既に切れている／応答済みなら何もしない。
// ステータスの決定: WorkspaceSkillManagementError なら自身の statusCode、ワークスペースの世代（generation）が
// 閉じられた場合（WorkspaceGenerationClosedError）は 409 Conflict、それ以外は 500。
// 429（同時実行数超過など）のときは Retry-After: 1 を付けてクライアントに 1 秒後の再試行を促す。
export function sendSkillArchiveError(
  res: Response,
  error: unknown,
  attemptId?: string,
): void {
  if (res.destroyed || res.writableEnded) return;
  const failure = describeError(error);
  const status =
    error instanceof WorkspaceSkillManagementError
      ? error.statusCode
      : error instanceof Error &&
          error.name === 'WorkspaceGenerationClosedError'
        ? 409
        : 500;
  if (status === 429) res.setHeader('Retry-After', '1');
  res.status(status).json({
    error: failure.message,
    code: failure.code,
    ...(failure.retainedPaths ? { retainedPaths: failure.retainedPaths } : {}),
    ...(attemptId ? { attemptId } : {}),
  });
}

// 【補足】例外を受領証（receipt）の error フィールド形式 { code, message, retainedPaths? } に変換する。
// 戻り値型の `NonNullable<SkillInstallAttempt['error']>` は「SkillInstallAttempt 型の error プロパティの型から
// null/undefined を除いたもの」という型演算（Java には無いインデックスアクセス型）。
// WorkspaceSkillRecoveryError の場合は、復旧のため手動確認が必要なパス（retainedPaths）も含める。
function describeError(
  error: unknown,
): NonNullable<SkillInstallAttempt['error']> {
  return {
    code:
      error instanceof WorkspaceSkillManagementError
        ? error.code
        : error instanceof Error &&
            error.name === 'WorkspaceGenerationClosedError'
          ? 'workspace_generation_closed'
          : 'skill_install_failed',
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof WorkspaceSkillRecoveryError
      ? { retainedPaths: error.retainedPaths }
      : {}),
  };
}

// 【補足】アーカイブからのスキルインストール本体。処理の流れ:
// 1. store.reserve() で受領証を予約（attemptId の重複や同時実行数超過はここで例外）。
// 2. 全体の時間予算 SKILL_INSTALL_BUDGET_MS（120 秒）のタイマーと、クライアント切断時のキャンセルを
//    AbortController（中断コントローラー）に結び付ける。
// 3. acquireSkillArchive() で ZIP を一時ファイルとして取得し SHA-256 を記録。
// 4. 同じスキルへの同時変更を防ぐため locks.runExclusive(lockKey) で排他ロックを取り、install() で展開。
// 5. beforePublish フックで「公開（publish）フェーズ」に入ったら publishing=true にし、以後は
//    タイムアウト・キャンセルで中断しない（公開途中で止めると不整合になるため）。
// 6. 成功したら reconcile() で実行中ランタイムへの反映を依頼し、結果を 200 で返す。
// 7. finally で一時ファイル削除・リスナー解除・受領証の確定（settle）を必ず行う。
// context は呼び出し元（workspace-skills.ts）が global/workspace スコープごとに差し替える依存関係の束。
export async function runSkillArchiveInstall(
  req: Request,
  res: Response,
  input: SkillArchiveRequest,
  context: {
    store: SkillInstallAttemptStore;
    owner: string;
    workspaceId: string;
    generationId?: number;
    locks: PathMutexRegistry;
    lockKey: string;
    assertActive(): void;
    install(
      request: WorkspaceSkillInstallRequest,
      options: WorkspaceSkillInstallOptions,
    ): Promise<WorkspaceSkillMutationResult>;
    reconcile(): 'deferred' | 'reconciling';
  },
): Promise<void> {
  const started = performance.now();
  context.assertActive();
  const receipt = context.store.reserve(context.owner, {
    attemptId: input.attemptId,
    scope: input.scope,
    skillName: input.name,
    workspaceId: context.workspaceId,
    generationId: context.generationId,
    phase: input.source ? 'copying' : 'receiving',
  });
  const controller = new AbortController();
  const { signal } = controller;
  let publishing = false;
  const timeoutError = () =>
    new WorkspaceSkillManagementError(
      'skill_install_timeout',
      'Skill installation exceeded its 120 second publication budget',
      408,
    );
  // 【補足】unref() はこのタイマーだけが残っている場合に Node.js プロセスの終了を妨げないようにする指定。
  const timer = setTimeout(() => {
    if (!publishing) controller.abort(timeoutError());
  }, SKILL_INSTALL_BUDGET_MS);
  timer.unref();
  // 【補足】クライアントが接続を切った（aborted / close）ときに処理を中断する。ステータス 499 は
  // 「クライアントがリクエストを閉じた」ことを表す慣用コード（nginx 由来）。
  // リスナー登録前に既に切断済みの場合に備えて、直後に状態を確認して即 cancel() する。
  const cancel = () => {
    if (!publishing && !res.writableFinished)
      controller.abort(
        new WorkspaceSkillManagementError(
          'skill_install_cancelled',
          'Skill installation request was cancelled',
          499,
        ),
      );
  };
  req.once('aborted', cancel);
  res.once('close', cancel);
  if (req.aborted || res.destroyed) cancel();
  let archive: PreparedSkillArchive | undefined;
  let failure: unknown;
  try {
    archive = await acquireSkillArchive(input.source ?? req, signal);
    receipt.archiveSha256 = archive.sha256;
    context.assertActive();
    receipt.phase = 'waiting';
    const source = { type: 'prepared-zip' as const, path: archive.path };
    const result = await context.locks.runExclusive(
      context.lockKey,
      async () => {
        context.assertActive();
        receipt.phase = 'extracting';
        return context.install(
          { name: input.name, scope: input.scope, source },
          {
            signal,
            beforePublish: () => {
              signal.throwIfAborted();
              if (performance.now() - started >= SKILL_INSTALL_BUDGET_MS)
                throw timeoutError();
              context.assertActive();
              publishing = true;
              receipt.phase = 'publishing';
              clearTimeout(timer);
            },
            // 【補足】ファイルシステムへの公開が確定した時点で呼ばれる。以後に例外が起きても
            // インストール自体は成功扱い（catch 側で activation: 'deferred' に落とす）。
            onCommitted: (result) => {
              receipt.state = 'committed';
              receipt.result = result;
            },
          },
        );
      },
      signal,
    );
    receipt.result = { ...result, activation: context.reconcile() };
  } catch (error) {
    // 【補足】コミット済みならエラーは「実行中セッションへの反映が遅延した」警告として扱う。
    // 未コミットなら、中断（タイムアウト/キャンセル）による失敗はその理由（signal.reason）を優先して記録する。
    if (receipt.state === 'committed' && receipt.result) {
      receipt.result = {
        ...receipt.result,
        activation: 'deferred',
        activationWarning:
          error instanceof Error ? error.message : String(error),
      };
    } else {
      failure = signal.aborted && !publishing ? signal.reason : error;
      receipt.state =
        failure instanceof WorkspaceSkillRecoveryError
          ? 'recovery_required'
          : 'not_committed';
      receipt.error = describeError(failure);
    }
  } finally {
    receipt.phase = 'cleanup';
    try {
      await archive?.dispose();
    } catch (error) {
      receipt.error ??= {
        code: 'skill_archive_cleanup_failed',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    clearTimeout(timer);
    req.removeListener('aborted', cancel);
    res.removeListener('close', cancel);
    context.store.settle(context.owner, input.attemptId);
    // 【補足】本文を最後まで読み切っていない場合は keep-alive 接続を再利用させないよう Connection: close を付け、
    // req.resume() で残りの本文を読み捨てる（ストリームが詰まって接続がハングするのを防ぐ）。
    if (!req.complete && !res.headersSent) res.setHeader('Connection', 'close');
    req.resume();
  }
  if (failure !== undefined)
    sendSkillArchiveError(res, failure, input.attemptId);
  else if (!res.destroyed && !res.writableEnded)
    res.status(200).json({
      ...receipt.result,
      attemptId: receipt.attemptId,
      archiveSha256: receipt.archiveSha256,
    });
}
