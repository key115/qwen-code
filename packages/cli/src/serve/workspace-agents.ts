/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）でワークスペースのサブエージェント
// （subagent: `.qwen/agents/*.md` などに定義される専用エージェント）を一覧・作成・取得・更新・
// 削除する HTTP ルート（CRUD）を提供する。
// - 呼び出し元: serve/server.ts（mountWorkspaceAgentsRoutes と、ワークスペース ID 付きの
//   mountWorkspaceQualifiedAgentsRoutes を並べて呼ぶ）。
// - 実際のファイル操作は packages/core の SubagentManager に委譲する。デーモンは完全な Config を
//   持たないので、CRUD に必要なメソッドだけを実装した Config スタブを作って渡す
//   （createDaemonSubagentManager 参照）。
// - リクエストボディの検証（型・サイズ上限・許可値）をこのファイル内で厳密に行い、
//   エラーは 400/403/404/409/422/500/503 の HTTP ステータスと code で返す。
// - 変更が成功すると bridge.publishWorkspaceEvent で 'agent_changed' イベントを配信し、
//   他のクライアント（Web Shell など）が一覧を更新できるようにする。
import { promises as fs } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  APPROVAL_MODES,
  BuiltinAgentRegistry,
  SubagentError,
  SubagentErrorCode,
  SubagentManager,
  type Config,
  type SubagentConfig,
  type SubagentLevel,
} from '@qwen-code/qwen-code-core';
import {
  redactMcpServersSetting,
  restoreRedactedMcpServersSetting,
} from '../config/mcp-server-secrets.js';
import { loadSettings } from '../config/settings.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { isServeDebugMode } from './debug-mode.js';
import {
  InvalidClientIdError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import { safeLogValue } from './server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from './workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';

/**
 * Pattern for the route-layer `:agentType` URL parameter. Matches the
 * `SubagentValidator.validateName` regex (`^[\p{L}\p{N}_-]+$`) so a
 * malformed path component (containing slashes, dots, control chars,
 * leading hyphen) is rejected at the boundary instead of trickling
 * through `findSubagentByNameAtLevel`'s readdir scan. Defense in
 * depth — `findSubagentByNameAtLevel` already prevents path traversal
 * via filename matching, but failing fast at the route layer keeps
 * surprising inputs out of downstream code paths.
 *
 * 日本語
 * ルート層の URL パラメーター `:agentType` 用のパターン。`SubagentValidator.validateName` の
 * 正規表現（`^[\p{L}\p{N}_-]+$`）と一致させてあるので、不正なパス要素（スラッシュ、ドット、
 * 制御文字、先頭のハイフンを含むもの）は `findSubagentByNameAtLevel` の readdir 走査まで
 * 流れ込まず、境界で拒否される。多層防御（defense in depth）であり、
 * `findSubagentByNameAtLevel` はファイル名照合ですでにパストラバーサルを防いでいるが、
 * ルート層で早期に失敗させることで想定外の入力を下流のコードパスに入れない。
 * 【補足】`\p{L}` は任意の言語の文字、`\p{N}` は数字（Unicode プロパティ。`u` フラグが必要）。
 * 【注意: 実装との差異】コメントは「先頭のハイフン」を拒否するとあるが、この正規表現自体は
 * 先頭の `-` を許容する（`-` は文字クラスに含まれる）。
 */
const AGENT_TYPE_PATTERN = /^[\p{L}\p{N}_-]+$/u;

/**
 * Cap on the route-layer name validator. SubagentValidator caps
 * payload-side names at 50 chars; the route check uses 64 to leave a
 * little headroom for legacy on-disk agents created with a longer
 * name (resolved via case-insensitive cascade) that a client tries
 * to GET / DELETE through the URL.
 *
 * 日本語
 * ルート層の名前検証で使う長さ上限。SubagentValidator はペイロード側の名前を 50 文字に
 * 制限しているが、ルートのチェックは 64 文字とし、より長い名前で作られた古いディスク上の
 * エージェント（大文字小文字を区別しない段階的探索で解決される）をクライアントが URL 経由で
 * GET / DELETE できるよう少し余裕を持たせている。
 */
const AGENT_TYPE_MAX_LENGTH = 64;

/**
 * Minimum agent-name length. Matches `SubagentValidator.validateName`
 * (which requires `trimmedName.length >= 2`). Keeping the same lower
 * bound at the route layer surfaces the constraint as a 422 instead
 * of letting core throw `VALIDATION_ERROR` (which the route also
 * 422s, but with a less specific message).
 *
 * 日本語
 * エージェント名の最小長。`SubagentValidator.validateName`（`trimmedName.length >= 2` を要求）
 * に合わせている。ルート層でも同じ下限を持つことで、core が `VALIDATION_ERROR` を投げる
 * （ルートはそれも 422 にするが、メッセージが具体的でない）のではなく、制約を 422 として示せる。
 */
const AGENT_TYPE_MIN_LENGTH = 2;

/**
 * Per-field size caps for create + update payloads. The Express body
 * parser caps the whole request at 10 MB but no per-field guard
 * existed, so a single payload could land a multi-megabyte
 * `systemPrompt` on disk and balloon every `GET /workspace/agents`
 * snapshot in memory. 256 KB is far above any realistic
 * user-authored prompt while keeping list-response cost bounded.
 *
 * 日本語
 * 作成・更新ペイロードのフィールドごとのサイズ上限。Express のボディパーサーはリクエスト全体を
 * 10 MB に制限するが、フィールド単位のガードは無かったため、1 つのペイロードで数 MB の
 * `systemPrompt` がディスクに書かれ、`GET /workspace/agents` のスナップショットがメモリ上で
 * 肥大化しえた。256 KB は人が書く現実的なプロンプトを大きく上回りつつ、一覧応答のコストを
 * 有界に保つ。
 *
 * 【補足】以下の定数の意味:
 * - MAX_TOOLS_ENTRIES / MAX_TOOL_ID_LENGTH: tools / disallowedTools 配列の要素数と各要素の長さ
 * - MAX_RECORD_ENTRIES: mcpServers / hooks などオブジェクト（レコード）型フィールドのキー数上限
 * - SUBAGENT_APPROVAL_MODES: core の承認モードに、親エージェントへ確認を委ねる 'bubble' を加えたもの【推測】
 * - SUBAGENT_PERMISSION_MODES / SUBAGENT_COLORS: permissionMode / color に許可する値
 * `as const` により各配列は読み取り専用のリテラル型タプルになり、`typeof X[number]` で
 * 許可値のユニオン型を作れる。
 */
const MAX_DESCRIPTION_BYTES = 256 * 1024;
const MAX_SYSTEM_PROMPT_BYTES = 256 * 1024;
const MAX_TOOLS_ENTRIES = 256;
const MAX_TOOL_ID_LENGTH = 256;
const MAX_RECORD_ENTRIES = 128;
const SUBAGENT_APPROVAL_MODES = [...APPROVAL_MODES, 'bubble'] as const;
const SUBAGENT_PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
] as const;
const SUBAGENT_COLORS = [
  'auto',
  'red',
  'blue',
  'green',
  'yellow',
  'purple',
  'orange',
  'pink',
  'cyan',
] as const;
import {
  STATUS_SCHEMA_VERSION,
  type ServeWorkspaceAgentDetail,
  type ServeWorkspaceAgentSummary,
  type ServeWorkspaceAgentsStatus,
} from '@qwen-code/acp-bridge/status';

/**
 * Workspace subagent CRUD routes.
 *
 * Wraps `SubagentManager` over five HTTP routes:
 *
 *   GET    /workspace/agents             — list project + user + builtin + extension
 *   POST   /workspace/agents             — create at project or user level (409 on collision)
 *   GET    /workspace/agents/:agentType  — full detail incl. systemPrompt
 *   POST   /workspace/agents/:agentType  — update existing (404 missing, 403 read-only)
 *   DELETE /workspace/agents/:agentType  — delete (idempotent for SDK callers)
 *
 * The daemon doesn't have a full `Config` instance, so we instantiate
 * `SubagentManager` against a CRUD-scoped `Config` stub that
 * implements only `getSdkMode / getProjectRoot / getActiveExtensions /
 * isSafeMode / getAgentsSettings` — the methods the manager's CRUD paths
 * actually touch. A `Proxy` makes any future use of an unimplemented method
 * throw immediately so a silent dependency creep can't ship as a 500.
 *
 * 日本語
 * ワークスペースのサブエージェント CRUD ルート。
 *
 * `SubagentManager` を 5 つの HTTP ルートでラップする:
 *
 *   GET    /workspace/agents             — project + user + builtin + extension の一覧
 *   POST   /workspace/agents             — project または user レベルに作成（衝突時は 409）
 *   GET    /workspace/agents/:agentType  — systemPrompt を含む詳細
 *   POST   /workspace/agents/:agentType  — 既存を更新（存在しなければ 404、読み取り専用なら 403）
 *   DELETE /workspace/agents/:agentType  — 削除（SDK 呼び出し元向けに冪等）
 *
 * デーモンは完全な `Config` インスタンスを持たないので、`SubagentManager` を CRUD 用に絞った
 * `Config` スタブに対して生成する。このスタブは `getSdkMode / getProjectRoot /
 * getActiveExtensions / isSafeMode / getAgentsSettings` — マネージャーの CRUD 処理が実際に
 * 触るメソッド — だけを実装する。`Proxy` により、未実装メソッドを将来使った瞬間に例外を
 * 投げさせ、気づかないうちに依存が増えて 500 として出荷されることを防ぐ。
 *
 * 【注意: 実装との差異】実際には上記 5 つに加えて `POST /workspace/agents/generate`
 * （説明文から LLM でエージェント定義を生成）も登録されている。
 * レベルの意味: project = ワークスペースの `.qwen/agents/`、user = ホームの `~/.qwen/agents/`、
 * builtin = 組み込み、extension = 拡張機能提供（builtin / extension / session は読み取り専用）。
 */

// 【補足】ルートの依存（DI）。テストではモックを渡す。
// - boundWorkspace: このルート群が対象とするワークスペースのパス
// - mutate: 書き込み系ルートに付けるミドルウェア（strict: true で厳格なチェック【推測】）
// - parseClientId: リクエストからクライアント ID を取り出す。null なら既にエラー応答済み
// - isWorkspaceTrusted: ワークスペースが信頼されているか（false なら 403）
// - captureGenerationAssertion: 「ワークスペースランタイムの世代がまだ有効か」を確認する関数を返す。
//   非同期処理の前後でランタイムが閉じられていないかを検査するために使う。
export interface WorkspaceAgentsRouteDeps {
  bridge: AcpSessionBridge;
  boundWorkspace: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

// 【補足】ワークスペース ID 付きルート（/workspaces/:workspace/agents 系【推測】）用の依存。
// 単一ワークスペースではなく、レジストリから対象ランタイムを解決する。
export interface WorkspaceQualifiedAgentsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
}

// 【補足】各ルートの冒頭で呼ぶ共通ガード:
// 1. ランタイム世代の確認関数を取得してすぐ 1 回実行。閉じていれば 503 + Retry-After: 1。
// 2. ワークスペースが未信頼なら 403。
// 3. 通過したら確認関数を返す。ルートは await の後にこれを再実行し、処理中にランタイムが
//    閉じられていたら（sendGenerationClosedError で）応答する。
// null を返したときは既に応答済みなので、呼び出し側は即 return する。
function captureTrustedGeneration(
  deps: WorkspaceAgentsRouteDeps,
  res: Response,
): (() => void) | null {
  const assertGenerationOpen =
    deps.captureGenerationAssertion?.() ?? (() => {});
  try {
    assertGenerationOpen();
  } catch {
    res.set('Retry-After', '1');
    res.status(503).json({
      error: 'Workspace runtime is not active.',
      code: 'workspace_runtime_unavailable',
    });
    return null;
  }
  if (deps.isWorkspaceTrusted?.() === false) {
    res.status(403).json({
      error: 'Workspace is not trusted.',
      code: 'untrusted_workspace',
    });
    return null;
  }
  return assertGenerationOpen;
}

// 【補足】単一ワークスペース（boundWorkspace）向けのエージェント CRUD ルートを登録する。
// SubagentManager はルート登録時に 1 回だけ生成し、全リクエストで共用する。
export function mountWorkspaceAgentsRoutes(
  app: Application,
  deps: WorkspaceAgentsRouteDeps,
): void {
  const manager = createDaemonSubagentManager(deps.boundWorkspace);

  app.get('/workspace/agents', async (_req, res) => {
    const assertGenerationOpen = captureTrustedGeneration(deps, res);
    if (!assertGenerationOpen) return;
    try {
      // `force: true` re-walks `.qwen/agents/` on every call so out-of-
      // band edits (a developer editing an agent file in their IDE
      // while the daemon is running) appear immediately. Without it
      // `SubagentManager.listSubagents()` serves a stale cache and
      // diverges from `GET /workspace/agents/:agentType`, which always
      // reads from disk (`loadSubagent → findSubagentByNameAtLevel →
      // listSubagentsAtLevel`). Bringing the LIST route to parity is
      // sub-millisecond for the typical 0-50 agents and matches the
      // detail route's "filesystem is the source of truth" contract.
      //
      // No TTL cache or `fs.watch`-based invalidation here despite the
      // 4-level walk per request. Reasoning:
      //   - 4 levels × <50 agents on local SSD = sub-ms IO, well below
      //     the per-request budget for any client UI.
      //   - A short-TTL cache would re-introduce the exact stale-list
      //     bug that was previously fixed (a recently-edited file invisible
      //     until the TTL elapses); invalidation logic adds state to
      //     the route handler that the audit / policy / mediator layer
      //     is the proper home for.
      //   - `fs.watch` is platform-fragile (recursive watch broken on
      //     some macOS Node versions, inotify limits on Linux) and the
      //     daemon's per-request semantics make watchers harder to
      //     reason about than a fresh disk read.
      //   - Burst protection lives at `--max-connections` (256) +
      //     bearer auth on non-loopback, not at the route layer.
      // Revisit if profiling shows the LIST route is on the hot path.
      //
      // 日本語
      // `force: true` で毎回 `.qwen/agents/` を走査し直すので、帯域外の編集（デーモン稼働中に
      // 開発者が IDE でエージェントファイルを編集するなど）が即座に反映される。これが無いと
      // `SubagentManager.listSubagents()` は古いキャッシュを返し、常にディスクから読む
      // `GET /workspace/agents/:agentType`（`loadSubagent → findSubagentByNameAtLevel →
      // listSubagentsAtLevel`）と食い違ってしまう。一覧ルートを同等にしても、典型的な 0〜50 個の
      // エージェントならミリ秒未満で済み、詳細ルートの「ファイルシステムが唯一の正」という
      // 約束とも一致する。
      //
      // リクエストごとに 4 レベルを走査するにもかかわらず、TTL キャッシュや `fs.watch` による
      // 無効化は入れていない。理由:
      //   - ローカル SSD 上で 4 レベル × 50 個未満 = ミリ秒未満の IO で、どのクライアント UI の
      //     リクエストあたり予算よりも十分小さい。
      //   - 短い TTL のキャッシュは、以前修正したまさにその「古い一覧」バグ（最近編集した
      //     ファイルが TTL 経過まで見えない）を再び持ち込む。無効化ロジックはルートハンドラーに
      //     状態を加えるが、それは本来 監査 / ポリシー / メディエーター層が持つべきもの。
      //   - `fs.watch` はプラットフォーム依存で壊れやすく（一部の macOS 版 Node で再帰監視が
      //     壊れている、Linux の inotify 上限）、デーモンのリクエスト単位の意味論では、
      //     ウォッチャーは新たにディスクを読むよりも挙動を把握しづらい。
      //   - 急激な負荷への防御は `--max-connections`（256）+ 非ループバック時の bearer 認証が
      //     担っており、ルート層ではない。
      // プロファイリングで一覧ルートがホットパスにあると分かったら見直す。
      const agents = await manager.listSubagents({ force: true });
      assertGenerationOpen();
      const status: ServeWorkspaceAgentsStatus = {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: deps.boundWorkspace,
        agents: agents.map(toSummary),
      };
      res.status(200).json(status);
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspace/agents failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to list workspace agents',
        code: 'agent_list_failed',
      });
    }
  });

  app.post(
    '/workspace/agents',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(deps, res);
      if (!assertGenerationOpen) return;
      const body = deps.safeBody(req);
      const clientIdResult = resolveOriginatorClientId(deps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;

      const scope = body['scope'];
      if (scope !== 'workspace' && scope !== 'global') {
        res.status(400).json({
          error: '`scope` must be "workspace" or "global"',
          code: 'invalid_scope',
        });
        return;
      }
      // 【補足】API の scope（workspace / global）を core のレベル（project / user）に対応付ける。
      const level: SubagentLevel = scope === 'workspace' ? 'project' : 'user';

      // 【補足】クライアントは秘匿値がマスクされた mcpServers を見ているため、マスクのまま
      // 送り返された値を既存の実値に戻してから検証する（restoreAgentMcpServerSecrets 参照）。
      const config = parseAgentConfig(
        restoreAgentMcpServerSecrets(body, deps.boundWorkspace, level),
        level,
        res,
      );
      if (!config) return;

      // `manager.createSubagent` only checks whether the default
      // `<name>.md` file path is occupied. If a different on-disk
      // file at the same level shares the frontmatter `name`, the
      // duplicate-name collision wouldn't surface as 409. Preflight
      // through `loadSubagent(name, level)` so a same-name shadow at
      // either level returns `agent_already_exists` deterministically.
      //
      // 日本語
      // `manager.createSubagent` は既定の `<name>.md` のパスが使われているかしか確認しない。
      // 同じレベルの別のファイルがフロントマター（frontmatter: md 冒頭の YAML）で同じ `name` を
      // 持っていると、名前の重複が 409 として現れない。`loadSubagent(name, level)` で事前確認し、
      // どちらのレベルでも同名の影（shadow）があれば確実に `agent_already_exists` を返す。
      const collision = await manager.loadSubagent(config.name, level);
      if (collision) {
        res.status(409).json({
          error: `Subagent "${config.name}" already exists at ${level} level`,
          code: 'agent_already_exists',
          name: config.name,
          level,
        });
        return;
      }

      // 【補足】assertCanCommit は、マネージャーがファイルを書き込む直前に呼ぶ確認関数。
      // ランタイムが閉じた後にディスクへ書いてしまうことを防ぐ。
      // core の SubagentError のコードを HTTP ステータスへ対応付ける:
      // ALREADY_EXISTS → 409、検証系 → 422、FILE_ERROR → 500（パス情報はデバッグ時のみ）。
      try {
        assertGenerationOpen();
        await manager.createSubagent(config, {
          level,
          assertCanCommit: assertGenerationOpen,
        });
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (err instanceof SubagentError) {
          if (err.code === SubagentErrorCode.ALREADY_EXISTS) {
            res.status(409).json({
              error: err.message,
              code: 'agent_already_exists',
              name: err.subagentName ?? config.name,
            });
            return;
          }
          if (
            err.code === SubagentErrorCode.VALIDATION_ERROR ||
            err.code === SubagentErrorCode.INVALID_CONFIG ||
            err.code === SubagentErrorCode.INVALID_NAME ||
            err.code === SubagentErrorCode.TOOL_NOT_FOUND
          ) {
            res.status(422).json({
              error: err.message,
              code: 'invalid_config',
              name: err.subagentName ?? config.name,
            });
            return;
          }
          if (err.code === SubagentErrorCode.FILE_ERROR) {
            // `SubagentError(FILE_ERROR)` wraps Node fs error
            // messages like `"ENOENT: no such file or directory, open
            // '/Users/<x>/.qwen/agents/foo.md'"` — leaking the
            // operator's absolute filesystem layout through an
            // authenticated route response. Gate the message behind
            // `QWEN_SERVE_DEBUG` so default production responses
            // carry only the generic envelope; operators triaging
            // locally enable the toggle to get the path back.
            // Mirrors the workspaceMemory route's `file_error`
            // disclosure posture.
            //
            // 日本語
            // `SubagentError(FILE_ERROR)` は `"ENOENT: no such file or directory, open
            // '/Users/<x>/.qwen/agents/foo.md'"` のような Node の fs エラーメッセージを包んでおり、
            // 認証済みルートの応答を通じて運用者の絶対パス構成を漏らしてしまう。メッセージは
            // `QWEN_SERVE_DEBUG` が有効な場合だけ返し、既定の本番応答には汎用のエンベロープのみを
            // 載せる。ローカルで調査する運用者はトグルを有効にすればパスを得られる。
            // workspaceMemory ルートの `file_error` の開示方針と同じ。
            const debug = isServeDebugMode();
            res.status(500).json({
              error: debug
                ? err.message
                : 'Failed to write workspace agent file',
              code: 'file_error',
              name: err.subagentName ?? config.name,
            });
            return;
          }
        }
        writeStderrLine(
          `qwen serve: POST /workspace/agents failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to create workspace agent',
          code: 'agent_create_failed',
        });
        return;
      }

      const created = await manager.loadSubagent(config.name, level);
      try {
        assertGenerationOpen();
      } catch (err) {
        sendGenerationClosedError(res, err);
        return;
      }
      if (!created) {
        // Race window: createSubagent already wrote the file to disk,
        // but the subsequent loadSubagent walked the cache and found
        // nothing — typically a cache-refresh ordering bug. The file
        // persists (no rollback) because deleting on a half-failed
        // create would lose work for an agent that's actually fine on
        // disk. Operators MUST be able to correlate the orphan file
        // with the failed POST, so emit a stderr breadcrumb with the
        // path; a fresh `GET /workspace/agents` will surface the
        // agent on next request. PermissionMediator can layer
        // a proper rollback policy on top once mutation auditing
        // arrives.
        //
        // 日本語
        // 競合の隙間: createSubagent はすでにファイルをディスクに書いたが、続く loadSubagent が
        // キャッシュを走査して何も見つけられなかった — 典型的にはキャッシュ更新順序のバグ。
        // ファイルは残す（ロールバックしない）。作成が半端に失敗したからといって削除すると、
        // ディスク上では問題のないエージェントの作業を失うためである。運用者は取り残された
        // ファイルと失敗した POST を必ず対応付けられなければならないので、パス付きの手がかりを
        // stderr に出す。次回の `GET /workspace/agents` でそのエージェントは表示される。
        // 変更監査が導入されたら、PermissionMediator が適切なロールバック方針を上乗せできる。
        writeStderrLine(
          `qwen serve: agent_create_reload_failed (name=${safeLogValue(config.name)} ` +
            `level=${level}) — file likely persisted on disk; check ` +
            `\`GET /workspace/agents\` for a phantom entry`,
        );
        res.status(500).json({
          error: 'Agent creation succeeded but reload failed',
          code: 'agent_create_reload_failed',
          name: config.name,
          level,
        });
        return;
      }
      // 【補足】他クライアントへ変更を通知する。originatorClientId を付けると、変更を起こした
      // クライアント自身はイベントを自分の操作と識別できる（重複更新を避けるため【推測】）。
      deps.bridge.publishWorkspaceEvent({
        type: 'agent_changed',
        data: { change: 'created', name: config.name, level },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      res.status(201).json({ ok: true, agent: toDetail(created) });
    },
  );

  // 【補足】説明文（最大 4096 バイト）から LLM でエージェント定義の下書きを生成する。
  // 生成は ACP ブリッジ経由で子プロセスに依頼し、結果をそのまま返す（ディスクには保存しない【推測】）。
  // ルート順序に注意: '/workspace/agents/:agentType' より先に登録しているので、
  // 'generate' が :agentType として解釈されることはない。
  app.post(
    '/workspace/agents/generate',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(deps, res);
      if (!assertGenerationOpen) return;
      const body = deps.safeBody(req);
      const clientIdResult = resolveOriginatorClientId(deps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;
      const description = body['description'];
      if (typeof description !== 'string' || description.trim().length === 0) {
        res.status(400).json({
          error: '`description` must be a non-empty string',
          code: 'invalid_description',
        });
        return;
      }
      if (Buffer.byteLength(description, 'utf8') > 4096) {
        res.status(400).json({
          error: '`description` exceeds the 4096-byte limit',
          code: 'invalid_description',
        });
        return;
      }
      try {
        const generated = await deps.bridge.generateWorkspaceAgent(
          description.trim(),
          originatorClientId,
        );
        assertGenerationOpen();
        res.status(200).json(generated);
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: POST /workspace/agents/generate failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to generate workspace agent',
          code: 'agent_generate_failed',
        });
      }
    },
  );

  // 【補足】1 件の詳細取得。?scope= で検索レベルを限定でき、省略時は全レベルを優先順に探す【推測】。
  app.get('/workspace/agents/:agentType', async (req, res) => {
    const assertGenerationOpen = captureTrustedGeneration(deps, res);
    if (!assertGenerationOpen) return;
    const agentType = validateAgentType(req, res);
    if (agentType === null) return;
    try {
      const scopedLevel = parseScopeQuery(req, res);
      if (scopedLevel === null) return;
      const config = await manager.loadSubagent(agentType, scopedLevel);
      assertGenerationOpen();
      if (!config) {
        res.status(404).json({
          error: `Subagent "${agentType}" not found`,
          code: 'agent_not_found',
          name: agentType,
        });
        return;
      }
      res.status(200).json(toDetail(config));
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspace/agents/${safeLogValue(agentType)} failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace agent',
        code: 'agent_read_failed',
      });
    }
  });

  // 【補足】更新ルートの流れ:
  // 1. 共通ガード → agentType 検証 → クライアント ID → ?scope= の解析。
  // 2. 既存エージェントを読み込む（無ければ 404）。読み取り専用（builtin / extension / session）なら 403（assertMutableLevel）。
  // 3. マスクされた MCP 秘匿値を復元し、更新フィールドを検証（parseAgentUpdates）。
  // 4. 空の更新は 400、実質変化なし（no-op）は 200 + changed: false で書き込みを省略。
  // 5. 更新を実行し、SubagentError を HTTP ステータスに変換。成功時は再読込して返す。
  app.post(
    '/workspace/agents/:agentType',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(deps, res);
      if (!assertGenerationOpen) return;
      const agentType = validateAgentType(req, res);
      if (agentType === null) return;
      const clientIdResult = resolveOriginatorClientId(deps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;

      const preferredLevel = parseScopeQuery(req, res);
      if (preferredLevel === null) return;

      const existing = await manager.loadSubagent(agentType, preferredLevel);
      if (!existing) {
        res.status(404).json({
          error: `Subagent "${agentType}" not found`,
          code: 'agent_not_found',
          name: agentType,
        });
        return;
      }
      if (assertMutableLevel(existing, agentType, res)) {
        return;
      }
      const body = restoreAgentMcpServerSecrets(
        deps.safeBody(req),
        deps.boundWorkspace,
        existing.level,
        existing.mcpServers,
      );
      const updates = parseAgentUpdates(body, res);
      if (!updates) return;

      // Empty / no-op update detection. An empty body or a body whose
      // recognized fields all match `existing` would otherwise rewrite
      // the file (mtime bump) AND fan out an `agent_changed` event for
      // a request that didn't change anything — the same misleading
      // signal the memory route avoids for whitespace-only appends.
      // Reject empty payloads with 400; short-circuit no-op updates
      // with 200 + `changed: false` so adapters can suppress redundant
      // toasts without re-fetching.
      //
      // 日本語
      // 空の更新 / 何も変えない更新の検出。空のボディや、認識されるフィールドがすべて
      // `existing` と一致するボディは、そうしなければファイルを書き直し（mtime が更新される）、
      // さらに何も変えていないリクエストのために `agent_changed` イベントを配信してしまう —
      // メモリールートが空白のみの追記で避けているのと同じ、誤解を招くシグナルである。
      // 空のペイロードは 400 で拒否し、何も変えない更新は 200 + `changed: false` で打ち切る。
      // これによりアダプター（クライアント）は再取得せずに冗長な通知（トースト）を抑制できる。
      if (Object.keys(updates).length === 0) {
        res.status(400).json({
          error:
            '`POST /workspace/agents/:agentType` requires at least one updatable field in the body',
          code: 'invalid_config',
          name: agentType,
        });
        return;
      }
      if (isNoOpUpdate(existing, updates)) {
        res.status(200).json({
          ok: true,
          agent: toDetail(existing),
          changed: false,
        });
        return;
      }

      try {
        assertGenerationOpen();
        await manager.updateSubagent(agentType, updates, existing.level, {
          assertCanCommit: assertGenerationOpen,
        });
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (err instanceof SubagentError) {
          if (err.code === SubagentErrorCode.NOT_FOUND) {
            res.status(404).json({
              error: err.message,
              code: 'agent_not_found',
              name: err.subagentName ?? agentType,
            });
            return;
          }
          if (err.code === SubagentErrorCode.INVALID_CONFIG) {
            res.status(403).json({
              error: err.message,
              code: 'agent_readonly',
              name: err.subagentName ?? agentType,
            });
            return;
          }
          if (
            err.code === SubagentErrorCode.VALIDATION_ERROR ||
            err.code === SubagentErrorCode.INVALID_NAME ||
            err.code === SubagentErrorCode.TOOL_NOT_FOUND
          ) {
            res.status(422).json({
              error: err.message,
              code: 'invalid_config',
              name: err.subagentName ?? agentType,
            });
            return;
          }
          if (err.code === SubagentErrorCode.FILE_ERROR) {
            // Same path-disclosure gating as the create-path
            // FILE_ERROR handler above. Default response is the
            // generic envelope; `QWEN_SERVE_DEBUG` re-enables the
            // raw `err.message` for local triage.
            // 上の作成処理の FILE_ERROR ハンドラーと同じパス開示の制限。既定の応答は汎用の
            // エンベロープで、`QWEN_SERVE_DEBUG` を有効にするとローカル調査用に生の
            // `err.message` を返す。
            const debug = isServeDebugMode();
            res.status(500).json({
              error: debug
                ? err.message
                : 'Failed to write workspace agent file',
              code: 'file_error',
              name: err.subagentName ?? agentType,
            });
            return;
          }
        }
        writeStderrLine(
          `qwen serve: POST /workspace/agents/${safeLogValue(agentType)} failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to update workspace agent',
          code: 'agent_update_failed',
        });
        return;
      }

      const updated = await manager.loadSubagent(agentType, existing.level);
      try {
        assertGenerationOpen();
      } catch (err) {
        sendGenerationClosedError(res, err);
        return;
      }
      if (!updated) {
        // Symmetric to the create-reload-failure branch above. The
        // disk write succeeded but the cache lookup raced; emit a
        // breadcrumb so operators can correlate the orphan in-flight
        // change with the failed POST. The file is in its updated
        // state on disk; subsequent reads will pick it up.
        // 上の「作成後の再読込失敗」分岐と対称。ディスクへの書き込みは成功したがキャッシュの
        // 参照が競合した。運用者が宙に浮いた変更と失敗した POST を対応付けられるよう手がかりを
        // 出す。ファイルはディスク上で更新後の状態にあり、以降の読み込みで反映される。
        writeStderrLine(
          `qwen serve: agent_update_reload_failed (name=${safeLogValue(agentType)} ` +
            `level=${existing.level}) — disk write completed; check ` +
            `\`GET /workspace/agents/${safeLogValue(agentType)}\` for the new state`,
        );
        res.status(500).json({
          error: 'Agent update succeeded but reload failed',
          code: 'agent_update_reload_failed',
          name: agentType,
          level: existing.level,
        });
        return;
      }
      // 【補足】イベントの level は 'project' | 'user' の 2 値に限定される（読み取り専用レベルは
      // assertMutableLevel で除外済みなので、project 以外は user とみなしてよい）。
      const eventLevel: 'project' | 'user' =
        existing.level === 'project' ? 'project' : 'user';
      deps.bridge.publishWorkspaceEvent({
        type: 'agent_changed',
        data: { change: 'updated', name: existing.name, level: eventLevel },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      res
        .status(200)
        .json({ ok: true, agent: toDetail(updated), changed: true });
    },
  );

  // 【補足】削除ルートの流れ:
  // 1. 削除対象となるレベル（?scope= 指定ならそのレベル、なければ project と user）の既存定義を集める。
  // 2. どれかが読み取り専用なら 403。
  // 3. 削除を実行し、各ファイルが本当に消えたかを fs.access で確認する。
  // 4. 一部が残っていれば、消えた分だけイベントを出して 500（agent_delete_partial）。
  // 5. すべて消えていれば、消えたレベルごとに 'deleted' イベントを出して 204（本文なし）。
  app.delete(
    '/workspace/agents/:agentType',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen = captureTrustedGeneration(deps, res);
      if (!assertGenerationOpen) return;
      const agentType = validateAgentType(req, res);
      if (agentType === null) return;
      const clientIdResult = resolveOriginatorClientId(deps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;

      const scopedLevel = parseScopeQuery(req, res);
      if (scopedLevel === null) return;

      // Pre-check at every level we're going to try to delete. When
      // `scopedLevel` is given we touch just that level; when omitted,
      // `SubagentManager.deleteSubagent` iterates both `project` and
      // `user`, so we need to look at both to (a) reject built-in /
      // extension shadows and (b) emit one `agent_changed` event per
      // file actually removed.
      // 削除を試みるすべてのレベルで事前確認する。`scopedLevel` が指定されていればそのレベル
      // だけを見る。省略時は `SubagentManager.deleteSubagent` が `project` と `user` の両方を
      // 順に処理するので、両方を見て (a) builtin / extension の影を拒否し、(b) 実際に削除された
      // ファイルごとに 1 つの `agent_changed` イベントを出せるようにする。
      const levelsToCheck: SubagentLevel[] = scopedLevel
        ? [scopedLevel]
        : ['project', 'user'];
      const existingAtLevels: SubagentConfig[] = [];
      for (const lvl of levelsToCheck) {
        const found = await manager.loadSubagent(agentType, lvl);
        if (found) existingAtLevels.push(found);
      }
      for (const found of existingAtLevels) {
        if (assertMutableLevel(found, agentType, res)) return;
      }

      try {
        assertGenerationOpen();
        await manager.deleteSubagent(agentType, scopedLevel, undefined, {
          assertCanCommit: assertGenerationOpen,
        });
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (err instanceof SubagentError) {
          if (err.code === SubagentErrorCode.NOT_FOUND) {
            res.status(404).json({
              error: err.message,
              code: 'agent_not_found',
              name: err.subagentName ?? agentType,
            });
            return;
          }
          if (err.code === SubagentErrorCode.INVALID_CONFIG) {
            res.status(403).json({
              error: err.message,
              code: 'agent_readonly',
              name: err.subagentName ?? agentType,
            });
            return;
          }
        }
        writeStderrLine(
          `qwen serve: DELETE /workspace/agents/${safeLogValue(agentType)} failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to delete workspace agent',
          code: 'agent_delete_failed',
        });
        return;
      }

      // `SubagentManager.deleteSubagent` swallows per-level
      // `fs.unlink()` failures and
      // returns success as long as ANY level was removed. Trusting
      // that signal would let us publish `agent_changed`/`deleted`
      // for a file still on disk (EACCES / EBUSY / EPERM) — the
      // client UI would drop a still-active definition from cache.
      // Verify each pre-checked level's file is actually gone via
      // `fs.access`; only fan out the event for confirmed removals.
      // If at least one level still has its file, return 500 with
      // the residual list so callers can act.
      //
      // 日本語
      // `SubagentManager.deleteSubagent` はレベルごとの `fs.unlink()` 失敗を握りつぶし、
      // いずれかのレベルが削除されれば成功を返す。その結果を信じると、まだディスクにある
      // ファイル（EACCES / EBUSY / EPERM）について `agent_changed`/`deleted` を配信してしまい、
      // クライアント UI がまだ有効な定義をキャッシュから外してしまう。事前確認した各レベルの
      // ファイルが本当に消えたかを `fs.access` で検証し、確認できた削除についてのみイベントを
      // 配信する。1 つでもファイルが残っているレベルがあれば、残りの一覧付きで 500 を返し、
      // 呼び出し側が対処できるようにする。
      const removed: SubagentConfig[] = [];
      const remaining: SubagentConfig[] = [];
      for (const found of existingAtLevels) {
        if (!found.filePath) {
          // Synthetic / no-file entries (impossible at project /
          // user levels, defensive guard) treat as "no verification
          // possible" → assume removed to match legacy behavior.
          // ファイルを持たない合成エントリ（project / user レベルではありえない、防御的なガード）は
          // 「検証不能」として扱い、従来の挙動に合わせて削除済みとみなす。
          removed.push(found);
          continue;
        }
        try {
          await fs.access(found.filePath);
          // Still present → unlink failed silently.
          // まだ存在する → unlink が黙って失敗した。
          remaining.push(found);
        } catch {
          // Any access error (typically ENOENT) means the file is
          // gone — count as successfully removed.
          // 何らかの access エラー（典型的には ENOENT）はファイルが消えたことを意味する —
          // 削除成功として数える。
          removed.push(found);
        }
      }

      try {
        assertGenerationOpen();
      } catch (err) {
        sendGenerationClosedError(res, err);
        return;
      }

      if (remaining.length > 0) {
        writeStderrLine(
          `qwen serve: DELETE /workspace/agents/${safeLogValue(agentType)} partial — ` +
            `removed=${removed.map((r) => r.level).join(',') || 'none'} ` +
            `remaining=${remaining
              .map((r) => `${r.level}:${r.filePath}`)
              .join(',')}`,
        );
        // Still publish events for files we DID remove so subscribers
        // get partial-success signals — but emit them BEFORE the 500
        // so a client reading the response can correlate.
        // 実際に削除できたファイルについてはイベントを出し、購読者が部分的成功を受け取れる
        // ようにする — ただし応答を読むクライアントが対応付けられるよう、500 より前に出す。
        for (const found of removed) {
          const evtLevel: 'project' | 'user' =
            found.level === 'project' ? 'project' : 'user';
          deps.bridge.publishWorkspaceEvent({
            type: 'agent_changed',
            data: {
              change: 'deleted',
              name: found.name,
              level: evtLevel,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
        res.status(500).json({
          error:
            `Failed to delete every level of subagent "${agentType}" — ` +
            `${remaining.length} level(s) still have their file on disk`,
          code: 'agent_delete_partial',
          name: agentType,
          removedLevels: removed.map((r) => r.level),
          remainingLevels: remaining.map((r) => r.level),
        });
        return;
      }

      // Emit one event per level that was deleted so subscribers using
      // event metadata for toasts/audit/echo-suppression see the
      // complete picture. Without this split, an unscoped DELETE that
      // removed both project AND user shadows would publish only one
      // event with one level — misleading the receiver about which
      // file(s) actually went away.
      // 削除されたレベルごとに 1 つイベントを出し、イベントのメタデータを通知（トースト）・
      // 監査・自分の操作のエコー抑制に使う購読者が全体像を把握できるようにする。この分割が
      // 無いと、project と user の両方の影を消したスコープ無しの DELETE が 1 レベル分の
      // イベントしか出さず、どのファイルが実際に消えたかについて受信側を誤解させてしまう。
      if (existingAtLevels.length === 0) {
        // `deleteSubagent` succeeded with no pre-checked level — could
        // happen if a file landed between the loadSubagent check and
        // the unlink. Emit a single best-effort event with the level
        // hint we know.
        // 事前確認でどのレベルにも無かったのに `deleteSubagent` が成功した — loadSubagent の
        // 確認と unlink の間にファイルが置かれた場合に起こりうる。分かっているレベルの
        // 手がかりで、ベストエフォートのイベントを 1 つ出す。
        const fallbackLevel: 'project' | 'user' =
          scopedLevel === 'user' ? 'user' : 'project';
        deps.bridge.publishWorkspaceEvent({
          type: 'agent_changed',
          data: {
            change: 'deleted',
            name: agentType,
            level: fallbackLevel,
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
      } else {
        for (const found of removed) {
          const evtLevel: 'project' | 'user' =
            found.level === 'project' ? 'project' : 'user';
          deps.bridge.publishWorkspaceEvent({
            type: 'agent_changed',
            data: {
              change: 'deleted',
              name: found.name,
              level: evtLevel,
            },
            ...(originatorClientId ? { originatorClientId } : {}),
          });
        }
      }
      res.status(204).end();
    },
  );
}

// 【補足】ワークスペース ID 付き版のエージェント CRUD ルート（`/workspaces/:workspace/agents...`）。
// serve/server.ts から mountWorkspaceAgentsRoutes と並べて登録される。
// 単一ワークスペース版との主な違い:
// - URL の :workspace からレジストリ経由でランタイムを解決し、信頼済みかを確認する。
// - 扱えるのは project レベル（ワークスペース内の `.qwen/agents/`）のみ。user レベル（ホーム配下）は
//   ワークスペース単位の API から触らせない（一覧も project のみに絞る）。
// - SubagentManager はリクエストごとに対象ワークスペースで生成する。
// - ランタイム世代の確認は runtime.generationGuard?.assertOpen() を直接使う。
// - 削除は project レベル 1 か所だけなので、部分削除の判定も単純化されている。
export function mountWorkspaceQualifiedAgentsRoutes(
  app: Application,
  deps: WorkspaceQualifiedAgentsRouteDeps,
): void {
  app.get('/workspaces/:workspace/agents', async (req, res) => {
    const runtime = resolveTrustedWorkspaceAgentRuntime(deps, req, res);
    if (!runtime) return;
    const scopedLevel = parseWorkspaceOnlyAgentScopeQuery(req, res);
    if (scopedLevel === null) return;
    const manager = createDaemonSubagentManager(runtime.workspaceCwd);
    try {
      const agents = await manager.listSubagents({ force: true });
      runtime.generationGuard?.assertOpen();
      const status: ServeWorkspaceAgentsStatus = {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: runtime.workspaceCwd,
        agents: agents
          .filter((agent) => agent.level === 'project')
          .map(toSummary),
      };
      res.status(200).json(status);
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/agents failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to list workspace agents',
        code: 'agent_list_failed',
      });
    }
  });

  app.post(
    '/workspaces/:workspace/agents',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedWorkspaceAgentRuntime(deps, req, res);
      if (!runtime) return;
      const routeDeps = workspaceAgentDepsForRuntime(runtime, deps);
      const body = deps.safeBody(req);
      const clientIdResult = resolveOriginatorClientId(routeDeps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;

      const level = parseWorkspaceOnlyAgentBodyScope(body, res);
      if (level === null) return;
      const manager = createDaemonSubagentManager(runtime.workspaceCwd);
      const config = parseAgentConfig(
        restoreAgentMcpServerSecrets(body, runtime.workspaceCwd, level),
        level,
        res,
      );
      if (!config) return;

      const collision = await manager.loadSubagent(config.name, level);
      if (collision) {
        res.status(409).json({
          error: `Subagent "${config.name}" already exists at ${level} level`,
          code: 'agent_already_exists',
          name: config.name,
          level,
        });
        return;
      }

      try {
        runtime.generationGuard?.assertOpen();
        await manager.createSubagent(config, {
          level,
          assertCanCommit: () => runtime.generationGuard?.assertOpen(),
        });
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (sendCreateAgentError(res, err, config.name)) return;
        writeStderrLine(
          `qwen serve: POST /workspaces/:workspace/agents failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to create workspace agent',
          code: 'agent_create_failed',
        });
        return;
      }

      const created = await manager.loadSubagent(config.name, level);
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        sendGenerationClosedError(res, err);
        return;
      }
      if (!created) {
        writeStderrLine(
          `qwen serve: agent_create_reload_failed (name=${safeLogValue(config.name)} ` +
            `level=${level}) — file likely persisted on disk; check ` +
            '`GET /workspaces/:workspace/agents` for a phantom entry',
        );
        res.status(500).json({
          error: 'Agent creation succeeded but reload failed',
          code: 'agent_create_reload_failed',
          name: config.name,
          level,
        });
        return;
      }
      runtime.bridge.publishWorkspaceEvent({
        type: 'agent_changed',
        data: { change: 'created', name: config.name, level: 'project' },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      res.status(201).json({ ok: true, agent: toDetail(created) });
    },
  );

  app.get('/workspaces/:workspace/agents/:agentType', async (req, res) => {
    const runtime = resolveTrustedWorkspaceAgentRuntime(deps, req, res);
    if (!runtime) return;
    const agentType = validateAgentType(req, res);
    if (agentType === null) return;
    const scopedLevel = parseWorkspaceOnlyAgentScopeQuery(req, res);
    if (scopedLevel === null) return;
    const manager = createDaemonSubagentManager(runtime.workspaceCwd);
    try {
      const config = await manager.loadSubagent(agentType, scopedLevel);
      runtime.generationGuard?.assertOpen();
      if (!config) {
        res.status(404).json({
          error: `Subagent "${agentType}" not found`,
          code: 'agent_not_found',
          name: agentType,
        });
        return;
      }
      res.status(200).json(toDetail(config));
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/agents/${safeLogValue(agentType)} failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace agent',
        code: 'agent_read_failed',
      });
    }
  });

  app.post(
    '/workspaces/:workspace/agents/:agentType',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedWorkspaceAgentRuntime(deps, req, res);
      if (!runtime) return;
      const agentType = validateAgentType(req, res);
      if (agentType === null) return;
      const scopedLevel = parseWorkspaceOnlyAgentScopeQuery(req, res);
      if (scopedLevel === null) return;
      const routeDeps = workspaceAgentDepsForRuntime(runtime, deps);
      const clientIdResult = resolveOriginatorClientId(routeDeps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;

      const manager = createDaemonSubagentManager(runtime.workspaceCwd);
      const existing = await manager.loadSubagent(agentType, scopedLevel);
      if (!existing) {
        res.status(404).json({
          error: `Subagent "${agentType}" not found`,
          code: 'agent_not_found',
          name: agentType,
        });
        return;
      }
      if (assertMutableLevel(existing, agentType, res)) return;
      const body = restoreAgentMcpServerSecrets(
        deps.safeBody(req),
        runtime.workspaceCwd,
        existing.level,
        existing.mcpServers,
      );
      const updates = parseAgentUpdates(body, res);
      if (!updates) return;

      if (Object.keys(updates).length === 0) {
        res.status(400).json({
          error:
            '`POST /workspaces/:workspace/agents/:agentType` requires at least one updatable field in the body',
          code: 'invalid_config',
          name: agentType,
        });
        return;
      }
      if (isNoOpUpdate(existing, updates)) {
        res.status(200).json({
          ok: true,
          agent: toDetail(existing),
          changed: false,
        });
        return;
      }

      try {
        runtime.generationGuard?.assertOpen();
        await manager.updateSubagent(agentType, updates, existing.level, {
          assertCanCommit: () => runtime.generationGuard?.assertOpen(),
        });
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (sendUpdateAgentError(res, err, agentType)) return;
        writeStderrLine(
          `qwen serve: POST /workspaces/:workspace/agents/${safeLogValue(agentType)} failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to update workspace agent',
          code: 'agent_update_failed',
        });
        return;
      }

      const updated = await manager.loadSubagent(agentType, existing.level);
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        sendGenerationClosedError(res, err);
        return;
      }
      if (!updated) {
        writeStderrLine(
          `qwen serve: agent_update_reload_failed (name=${safeLogValue(agentType)} ` +
            `level=${existing.level}) — disk write completed; check ` +
            `\`GET /workspaces/:workspace/agents/${safeLogValue(agentType)}\` for the new state`,
        );
        res.status(500).json({
          error: 'Agent update succeeded but reload failed',
          code: 'agent_update_reload_failed',
          name: agentType,
          level: existing.level,
        });
        return;
      }
      runtime.bridge.publishWorkspaceEvent({
        type: 'agent_changed',
        data: { change: 'updated', name: existing.name, level: 'project' },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      res
        .status(200)
        .json({ ok: true, agent: toDetail(updated), changed: true });
    },
  );

  app.delete(
    '/workspaces/:workspace/agents/:agentType',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedWorkspaceAgentRuntime(deps, req, res);
      if (!runtime) return;
      const agentType = validateAgentType(req, res);
      if (agentType === null) return;
      const scopedLevel = parseWorkspaceOnlyAgentScopeQuery(req, res);
      if (scopedLevel === null) return;
      const routeDeps = workspaceAgentDepsForRuntime(runtime, deps);
      const clientIdResult = resolveOriginatorClientId(routeDeps, req, res);
      if (clientIdResult === null) return;
      const originatorClientId = clientIdResult;
      const manager = createDaemonSubagentManager(runtime.workspaceCwd);

      const existing = await manager.loadSubagent(agentType, scopedLevel);
      if (existing && assertMutableLevel(existing, agentType, res)) return;

      try {
        runtime.generationGuard?.assertOpen();
        await manager.deleteSubagent(agentType, scopedLevel, undefined, {
          assertCanCommit: () => runtime.generationGuard?.assertOpen(),
        });
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (err instanceof SubagentError) {
          if (err.code === SubagentErrorCode.NOT_FOUND) {
            res.status(404).json({
              error: err.message,
              code: 'agent_not_found',
              name: err.subagentName ?? agentType,
            });
            return;
          }
          if (err.code === SubagentErrorCode.INVALID_CONFIG) {
            res.status(403).json({
              error: err.message,
              code: 'agent_readonly',
              name: err.subagentName ?? agentType,
            });
            return;
          }
        }
        writeStderrLine(
          `qwen serve: DELETE /workspaces/:workspace/agents/${safeLogValue(agentType)} failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to delete workspace agent',
          code: 'agent_delete_failed',
        });
        return;
      }

      if (existing?.filePath) {
        try {
          await fs.access(existing.filePath);
          writeStderrLine(
            `qwen serve: DELETE /workspaces/:workspace/agents/${safeLogValue(agentType)} partial — ` +
              `remaining=${existing.level}:${existing.filePath}`,
          );
          res.status(500).json({
            error:
              `Failed to delete subagent "${agentType}" — ` +
              `${existing.level} level still has its file on disk`,
            code: 'agent_delete_partial',
            name: agentType,
            removedLevels: [],
            remainingLevels: [existing.level],
          });
          return;
        } catch {
          // Access failure means the project-level file is gone.
          // access の失敗は project レベルのファイルが消えたことを意味する。
        }
      }

      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        sendGenerationClosedError(res, err);
        return;
      }

      runtime.bridge.publishWorkspaceEvent({
        type: 'agent_changed',
        data: {
          change: 'deleted',
          name: existing?.name ?? agentType,
          level: 'project',
        },
        ...(originatorClientId ? { originatorClientId } : {}),
      });
      res.status(204).end();
    },
  );
}

/**
 * Pull `:agentType` off the request and reject malformed values at
 * the route boundary. Returns the validated string, or `null` AFTER
 * sending its own 400 — caller must short-circuit on `null`.
 *
 * 日本語
 * リクエストから `:agentType` を取り出し、不正な値をルートの境界で拒否する。検証済みの
 * 文字列を返すか、自ら 400 を送信した後に `null` を返す — 呼び出し側は `null` なら即座に
 * 処理を打ち切らなければならない。
 * 【補足】ここでは最大長とパターンのみ確認し、最小長（AGENT_TYPE_MIN_LENGTH）は確認しない
 * （最小長はボディの name 検証 parseAgentConfig 側で使われる）。
 */
function validateAgentType(req: Request, res: Response): string | null {
  const raw = req.params['agentType'];
  if (!raw || raw.length === 0) {
    res.status(400).json({
      error: '`agentType` path parameter is required',
      code: 'invalid_agent_type',
    });
    return null;
  }
  if (raw.length > AGENT_TYPE_MAX_LENGTH || !AGENT_TYPE_PATTERN.test(raw)) {
    res.status(400).json({
      error:
        '`agentType` must contain only letters, numbers, hyphens, or underscores (max 64 chars)',
      code: 'invalid_agent_type',
      agentType: raw,
    });
    return null;
  }
  return raw;
}

/**
 * Read the `?scope=` query, fail-closed on repeated/non-string
 * values, and translate `workspace`/`global` into the
 * `SubagentLevel` the manager expects. Returns:
 *   - `undefined` when `scope` is absent (caller falls back to default
 *     resolution / both levels);
 *   - the resolved `SubagentLevel` when valid;
 *   - `null` when the query was malformed AND the response was
 *     already sent — caller must short-circuit.
 *
 * Centralizes the duplicated parser block from the POST update +
 * DELETE handlers so a future scope addition (e.g. `extension`)
 * stays in one place.
 *
 * 日本語
 * `?scope=` クエリを読み、重複指定や文字列以外の値はフェイルクローズで拒否し、
 * `workspace`/`global` をマネージャーが期待する `SubagentLevel` に変換する。戻り値:
 *   - `scope` が無い場合は `undefined`（呼び出し側は既定の解決 / 両レベルにフォールバック）
 *   - 有効な場合は解決した `SubagentLevel`
 *   - クエリが不正で、かつ応答を送信済みの場合は `null` — 呼び出し側は処理を打ち切ること
 *
 * POST の更新と DELETE のハンドラーで重複していたパーサー部分を一元化し、将来スコープを
 * 追加（例: `extension`）しても 1 か所の変更で済むようにする。
 * 【補足】undefined と null を意味の異なる値として使い分けている点に注意（Java の Optional では
 * 表しにくい 3 状態の戻り値）。
 */
function parseScopeQuery(
  req: Request,
  res: Response,
): SubagentLevel | undefined | null {
  const raw = req.query['scope'];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    res.status(400).json({
      error: '`scope` query must be a single "workspace" or "global" value',
      code: 'invalid_scope',
    });
    return null;
  }
  if (raw !== 'workspace' && raw !== 'global') {
    res.status(400).json({
      error: '`scope` query must be "workspace" or "global"',
      code: 'invalid_scope',
    });
    return null;
  }
  return raw === 'workspace' ? 'project' : 'user';
}

/**
 * Reject mutation attempts targeting a read-only agent
 * (built-in / extension / session). Returns `true` after sending
 * the 403 — caller must short-circuit on `true`. Returns `false`
 * when the entry is mutable (`project` / `user`).
 *
 * Centralizes the duplicated guard from the POST update + DELETE
 * handlers; a future PR adding a new mutation route just calls this
 * helper instead of re-implementing the predicate.
 *
 * 日本語
 * 読み取り専用のエージェント（built-in / extension / session）を対象にした変更を拒否する。
 * 403 を送信した後に `true` を返す — 呼び出し側は `true` なら処理を打ち切ること。
 * 変更可能なエントリ（`project` / `user`）なら `false` を返す。
 *
 * POST の更新と DELETE のハンドラーで重複していたガードを一元化する。将来、新しい変更系
 * ルートを追加する PR は、判定を実装し直す代わりにこのヘルパーを呼べばよい。
 */
function assertMutableLevel(
  found: SubagentConfig,
  agentType: string,
  res: Response,
): boolean {
  if (
    found.isBuiltin ||
    found.level === 'builtin' ||
    found.level === 'extension' ||
    found.level === 'session'
  ) {
    res.status(403).json({
      error: `Cannot modify ${found.level}-level subagent "${agentType}"`,
      code: 'agent_readonly',
      name: found.name,
      level: found.level,
    });
    return true;
  }
  return false;
}

// 【補足】イベントの発信元クライアント ID を決める。戻り値は 3 状態:
// - null: 既にエラー応答済み（ID の形式不正、またはこのワークスペースのブリッジに未登録）
// - undefined: ID 指定なし（イベントに originatorClientId を付けない）
// - string: 検証済みの ID
// 未登録 ID を拒否するのは、他人のクライアント ID を騙ってイベントを発行させないため【推測】。
function resolveOriginatorClientId(
  deps: WorkspaceAgentsRouteDeps,
  req: Request,
  res: Response,
): string | undefined | null {
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return null;
  if (clientId === undefined) return undefined;
  if (!deps.bridge.knownClientIds().has(clientId)) {
    res.status(400).json({
      error: `Client id "${clientId}" is not registered for this workspace`,
      code: 'invalid_client_id',
      clientId,
    });
    return null;
  }
  return clientId;
}

// 【補足】URL の :workspace からランタイムを解決し、信頼済みでなければエラー応答する
// （どちらのヘルパーも失敗時は自ら応答を送る。serve/workspace-route-runtime.ts 参照）。
function resolveTrustedWorkspaceAgentRuntime(
  deps: WorkspaceQualifiedAgentsRouteDeps,
  req: Request,
  res: Response,
): WorkspaceRuntime | undefined {
  const runtime = resolveWorkspaceRuntimeFromParam(
    deps.workspaceRegistry,
    req,
    res,
  );
  if (!runtime) return undefined;
  if (!requireTrustedWorkspaceRuntime(runtime, res)) return undefined;
  return runtime;
}

// 【補足】ワークスペース ID 付きルートでも resolveOriginatorClientId 等の共通ヘルパーを使えるよう、
// 解決したランタイムから単一ワークスペース版の依存オブジェクトを組み立てる。
function workspaceAgentDepsForRuntime(
  runtime: WorkspaceRuntime,
  deps: WorkspaceQualifiedAgentsRouteDeps,
): WorkspaceAgentsRouteDeps {
  return {
    bridge: runtime.bridge,
    boundWorkspace: runtime.workspaceCwd,
    mutate: deps.mutate,
    parseClientId: deps.parseClientId,
    safeBody: deps.safeBody,
  };
}

// 【補足】ワークスペース ID 付きルート用の scope 解析（ボディ版とクエリ版）。
// 省略・'workspace'・'project' はすべて project レベル。'global'/'user' は専用のエラーコードで、
// それ以外の値は invalid_scope で 400 にする（rejectWorkspaceQualifiedAgentScope）。
function parseWorkspaceOnlyAgentBodyScope(
  body: Record<string, unknown>,
  res: Response,
): SubagentLevel | null {
  const scope = body['scope'];
  if (scope === undefined || scope === 'workspace' || scope === 'project') {
    return 'project';
  }
  return rejectWorkspaceQualifiedAgentScope(scope, res);
}

function parseWorkspaceOnlyAgentScopeQuery(
  req: Request,
  res: Response,
): SubagentLevel | null {
  const raw = req.query['scope'];
  if (raw === undefined || raw === 'workspace' || raw === 'project') {
    return 'project';
  }
  if (typeof raw !== 'string') {
    res.status(400).json({
      error: '`scope` query must be a single workspace/project value',
      code: 'invalid_scope',
    });
    return null;
  }
  return rejectWorkspaceQualifiedAgentScope(raw, res);
}

function rejectWorkspaceQualifiedAgentScope(
  scope: unknown,
  res: Response,
): null {
  if (scope === 'global' || scope === 'user') {
    res.status(400).json({
      error:
        'Workspace-qualified agents routes only support workspace/project scope',
      code: 'global_scope_not_supported_for_workspace_route',
    });
    return null;
  }
  res.status(400).json({
    error: '`scope` must be "workspace" or "project"',
    code: 'invalid_scope',
  });
  return null;
}

// 【補足】MCP サーバー設定の秘匿値（API キーやトークン）の復元。
// GET 応答（toDetail）では秘匿値がマスクされて返るので、クライアントがそれを編集せずに
// 送り返すとマスク文字列がそのまま保存されてしまう。そこで、マスクされた値を
// 「設定ファイル上の mcpServers」と「既存エージェントの mcpServers」（後者が優先）の実値で置き換える。
// user レベルではユーザー設定のみ、それ以外はマージ済み設定を参照する
// （ワークスペース設定の秘匿値をユーザーレベルのエージェントへ持ち出さないため【推測】）。
// 詳細は packages/cli/src/config/mcp-server-secrets.ts の restoreRedactedMcpServersSetting()。
function restoreAgentMcpServerSecrets(
  body: Record<string, unknown>,
  workspace: string,
  level: SubagentLevel,
  currentAgentServers?: Record<string, unknown>,
): Record<string, unknown> {
  const incoming = body['mcpServers'];
  if (
    typeof incoming !== 'object' ||
    incoming === null ||
    Array.isArray(incoming)
  ) {
    return body;
  }
  const settings = loadSettings(workspace);
  const configuredServers =
    level === 'user'
      ? (settings.user.settings.mcpServers ?? {})
      : (settings.merged.mcpServers ?? {});
  return {
    ...body,
    mcpServers: restoreRedactedMcpServersSetting(incoming, {
      ...configuredServers,
      ...currentAgentServers,
    }),
  };
}

// 【補足】作成/更新時の SubagentError を HTTP 応答に変換する共通ヘルパー（ワークスペース ID 付き
// ルートで使用）。応答を送ったら true、対象外のエラーなら false を返し、呼び出し側が 500 にする。
// 単一ワークスペース版ルートでは同じ対応表がインラインで書かれている。
function sendCreateAgentError(
  res: Response,
  err: unknown,
  name: string,
): boolean {
  if (!(err instanceof SubagentError)) return false;
  if (err.code === SubagentErrorCode.ALREADY_EXISTS) {
    res.status(409).json({
      error: err.message,
      code: 'agent_already_exists',
      name: err.subagentName ?? name,
    });
    return true;
  }
  if (
    err.code === SubagentErrorCode.VALIDATION_ERROR ||
    err.code === SubagentErrorCode.INVALID_CONFIG ||
    err.code === SubagentErrorCode.INVALID_NAME ||
    err.code === SubagentErrorCode.TOOL_NOT_FOUND
  ) {
    res.status(422).json({
      error: err.message,
      code: 'invalid_config',
      name: err.subagentName ?? name,
    });
    return true;
  }
  if (err.code === SubagentErrorCode.FILE_ERROR) {
    const debug = isServeDebugMode();
    res.status(500).json({
      error: debug ? err.message : 'Failed to write workspace agent file',
      code: 'file_error',
      name: err.subagentName ?? name,
    });
    return true;
  }
  return false;
}

function sendUpdateAgentError(
  res: Response,
  err: unknown,
  agentType: string,
): boolean {
  if (!(err instanceof SubagentError)) return false;
  if (err.code === SubagentErrorCode.NOT_FOUND) {
    res.status(404).json({
      error: err.message,
      code: 'agent_not_found',
      name: err.subagentName ?? agentType,
    });
    return true;
  }
  if (err.code === SubagentErrorCode.INVALID_CONFIG) {
    res.status(403).json({
      error: err.message,
      code: 'agent_readonly',
      name: err.subagentName ?? agentType,
    });
    return true;
  }
  if (
    err.code === SubagentErrorCode.VALIDATION_ERROR ||
    err.code === SubagentErrorCode.INVALID_NAME ||
    err.code === SubagentErrorCode.TOOL_NOT_FOUND
  ) {
    res.status(422).json({
      error: err.message,
      code: 'invalid_config',
      name: err.subagentName ?? agentType,
    });
    return true;
  }
  if (err.code === SubagentErrorCode.FILE_ERROR) {
    const debug = isServeDebugMode();
    res.status(500).json({
      error: debug ? err.message : 'Failed to write workspace agent file',
      code: 'file_error',
      name: err.subagentName ?? agentType,
    });
    return true;
  }
  return false;
}

// 【補足】作成リクエストのボディを検証して SubagentConfig を組み立てる。不正なら 422 を送って
// undefined を返す。executionBackend はデーモンでは非対応なので明示的に拒否する。
// 必須: name / description / systemPrompt。その他（tools, model, color など）は任意で、
// それぞれ型・サイズ・許可値を確認する。
function parseAgentConfig(
  body: Record<string, unknown>,
  level: SubagentLevel,
  res: Response,
): SubagentConfig | undefined {
  if ('executionBackend' in body) {
    return sendInvalidConfig(
      res,
      'Daemon agents do not support executionBackend.',
    );
  }
  const rawName = body['name'];
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    res.status(422).json({
      error: '`name` is required and must be a non-empty string',
      code: 'invalid_config',
    });
    return undefined;
  }
  // Trim leading/trailing whitespace BEFORE storing. Without this, a
  // client posting `{ name: " tester " }` would land a file whose
  // frontmatter `name` field literally contains the spaces; the
  // resolver's case-insensitive cascade still wouldn't match `/agents/
  // tester` because the lookup name and the on-disk name differ.
  // Better to normalize at the boundary than carry untrimmed names
  // through validation + serialization.
  // 保存する前に前後の空白を取り除く。そうしないと `{ name: " tester " }` を POST した
  // クライアントは、フロントマターの `name` に文字どおり空白を含むファイルを作ってしまい、
  // 検索名とディスク上の名前が異なるため、リゾルバーの大文字小文字を区別しない段階的探索でも
  // `/agents/tester` に一致しなくなる。空白付きの名前を検証やシリアライズに持ち回るより、
  // 境界で正規化した方がよい。
  const name = rawName.trim();
  // Apply the same regex + length contract `validateAgentType` uses
  // for `:agentType` URL parameters. Without this, a client could
  // `POST /workspace/agents` with `name: "my/agent"` or
  // `name: "a".repeat(100)` — names that the route's regex would
  // reject if echoed back through GET / DELETE, plus the core's
  // `SubagentValidator` would reject with a different error shape.
  // Failing at the body-validation boundary keeps the round-trip
  // (POST → GET → DELETE) coherent under one error shape.
  // `:agentType` URL パラメーターに `validateAgentType` が使うのと同じ正規表現と長さの約束を
  // 適用する。これが無いと、クライアントは `name: "my/agent"` や `name: "a".repeat(100)` で
  // `POST /workspace/agents` できてしまう — これらは GET / DELETE でそのまま使うとルートの
  // 正規表現に拒否される名前であり、core の `SubagentValidator` も別のエラー形式で拒否する。
  // ボディ検証の境界で失敗させることで、往復（POST → GET → DELETE）を 1 つのエラー形式で
  // 一貫させる。
  if (
    name.length < AGENT_TYPE_MIN_LENGTH ||
    name.length > AGENT_TYPE_MAX_LENGTH ||
    !AGENT_TYPE_PATTERN.test(name)
  ) {
    res.status(422).json({
      error: `\`name\` must be ${AGENT_TYPE_MIN_LENGTH}-${AGENT_TYPE_MAX_LENGTH} characters of letters, numbers, hyphens, or underscores`,
      code: 'invalid_config',
      name,
    });
    return undefined;
  }
  // API-created definitions reserve builtin names even though manually authored
  // project/user definitions can shadow builtins and remain deletable.
  // API で作成する定義では組み込みエージェントの名前を予約名として使わせない。ただし手で
  // 書いた project/user の定義は組み込みを上書き（shadow）でき、削除も可能なままである。
  if (BuiltinAgentRegistry.isBuiltinAgent(name)) {
    res.status(422).json({
      error: `"${name}" shadows a built-in subagent and cannot be used as a project- or user-level agent name. Choose a different name.`,
      code: 'invalid_config',
      name,
    });
    return undefined;
  }
  const description = body['description'];
  if (typeof description !== 'string' || description.trim().length === 0) {
    res.status(422).json({
      error: '`description` is required and must be a non-empty string',
      code: 'invalid_config',
    });
    return undefined;
  }
  if (Buffer.byteLength(description, 'utf8') > MAX_DESCRIPTION_BYTES) {
    res.status(422).json({
      error: `\`description\` exceeds the ${MAX_DESCRIPTION_BYTES}-byte limit`,
      code: 'invalid_config',
    });
    return undefined;
  }
  const systemPrompt = body['systemPrompt'];
  if (typeof systemPrompt !== 'string' || systemPrompt.trim().length === 0) {
    // Reject whitespace-only systemPrompts to match the description
    // field's `trim().length === 0` rule. A pure-whitespace prompt
    // would land on disk as effectively empty (the YAML serializer
    // collapses blank lines), and the agent can't operate without
    // instructions, so a 422 at the boundary is friendlier than a
    // mysterious downstream "agent does nothing" failure.
    // 空白だけの systemPrompt は、description の `trim().length === 0` ルールに合わせて拒否する。
    // 空白だけのプロンプトはディスク上では実質的に空になり（YAML シリアライザーが空行を
    // まとめる）、エージェントは指示なしでは動けないので、下流で「エージェントが何もしない」
    // という謎の失敗になるより、境界で 422 を返す方が親切である。
    res.status(422).json({
      error:
        '`systemPrompt` is required and must be a non-empty string (whitespace only is rejected)',
      code: 'invalid_config',
    });
    return undefined;
  }
  if (Buffer.byteLength(systemPrompt, 'utf8') > MAX_SYSTEM_PROMPT_BYTES) {
    res.status(422).json({
      error: `\`systemPrompt\` exceeds the ${MAX_SYSTEM_PROMPT_BYTES}-byte limit`,
      code: 'invalid_config',
    });
    return undefined;
  }
  const tools = parseStringArray(body['tools'], 'tools', res);
  if (tools === null) return undefined;
  const disallowedTools = parseStringArray(
    body['disallowedTools'],
    'disallowedTools',
    res,
  );
  if (disallowedTools === null) return undefined;
  const config: SubagentConfig = {
    name,
    description,
    systemPrompt,
    level,
  };
  if (tools !== undefined) config.tools = tools;
  if (disallowedTools !== undefined) config.disallowedTools = disallowedTools;

  // Optional scalar fields. Present-but-wrong-type fails closed (422)
  // rather than silently dropping the field — `SubagentValidator`
  // doesn't reject these, and `serializeSubagent` only writes recognized
  // values, so without explicit validation a `model: 123` payload would
  // 201 with no `model` field on the file (masking client-serialization
  // bugs).
  // 任意のスカラーフィールド。存在するが型が違う場合は、フィールドを黙って捨てるのではなく
  // フェイルクローズ（422）にする — `SubagentValidator` はこれらを拒否せず、`serializeSubagent`
  // は認識できる値しか書かないので、明示的な検証が無いと `model: 123` のペイロードが
  // ファイルに `model` 無しで 201 になってしまう（クライアントのシリアライズのバグを隠す）。
  // 【補足】`as never` は includes() の引数型（リテラルのユニオン）に string を渡すための型キャスト。
  // 実行時の判定には影響しない。
  if (rejectIfPresentWrongType(body, 'model', 'string', res)) return undefined;
  if (typeof body['model'] === 'string') {
    if (!body['model'].trim()) {
      return sendInvalidConfig(res, '`model` must not be empty when provided');
    }
    config.model = body['model'].trim();
  }

  if (rejectIfPresentWrongType(body, 'color', 'string', res)) return undefined;
  if (typeof body['color'] === 'string') {
    if (!SUBAGENT_COLORS.includes(body['color'] as never)) {
      return sendInvalidConfig(
        res,
        `\`color\` must be one of ${JSON.stringify(SUBAGENT_COLORS)}`,
      );
    }
    config.color = body['color'];
  }

  if (rejectIfPresentWrongType(body, 'approvalMode', 'string', res)) {
    return undefined;
  }
  if (typeof body['approvalMode'] === 'string') {
    if (!SUBAGENT_APPROVAL_MODES.includes(body['approvalMode'] as never)) {
      return sendInvalidConfig(
        res,
        `\`approvalMode\` must be one of ${JSON.stringify(SUBAGENT_APPROVAL_MODES)}`,
      );
    }
    config.approvalMode = body['approvalMode'];
  }

  if (rejectIfPresentWrongType(body, 'permissionMode', 'string', res)) {
    return undefined;
  }
  if (typeof body['permissionMode'] === 'string') {
    if (!SUBAGENT_PERMISSION_MODES.includes(body['permissionMode'] as never)) {
      return sendInvalidConfig(
        res,
        `\`permissionMode\` must be one of ${JSON.stringify(SUBAGENT_PERMISSION_MODES)}`,
      );
    }
    config.permissionMode = body['permissionMode'];
  }

  if ('maxTurns' in body) {
    const maxTurns = parseMaxTurns(body['maxTurns'], res);
    if (maxTurns === null) return undefined;
    config.maxTurns = maxTurns;
  }

  if ('mcpServers' in body) {
    const mcpServers = parseRecordField(
      body['mcpServers'],
      'mcpServers',
      (value) =>
        typeof value === 'object' && value !== null && !Array.isArray(value),
      'an object of server names to server configuration objects',
      res,
    );
    if (mcpServers === null) return undefined;
    if (Object.keys(mcpServers).length > 0) config.mcpServers = mcpServers;
  }

  if ('hooks' in body) {
    const hooks = parseRecordField(
      body['hooks'],
      'hooks',
      Array.isArray,
      'an object of hook event names to matcher arrays',
      res,
    );
    if (hooks === null) return undefined;
    if (Object.keys(hooks).length > 0) config.hooks = hooks;
  }

  if (rejectIfPresentWrongType(body, 'background', 'boolean', res)) {
    return undefined;
  }
  if (typeof body['background'] === 'boolean') {
    config.background = body['background'];
  }

  const runConfig = body['runConfig'];
  if (runConfig !== undefined) {
    const sanitized = sanitizeRunConfig(runConfig, res);
    if (sanitized === null) return undefined;
    config.runConfig = sanitized;
  }
  return config;
}

// 【補足】更新リクエストのボディを検証し、変更するフィールドだけを持つ Partial<SubagentConfig>
// （全プロパティを省略可能にした型）を返す。作成時と同じ検証規則を適用するが、
// すべて任意で、ボディに含まれるフィールドだけを対象とする。
// 一部のフィールド（model, color など）は null を送ると「設定を消す」（undefined を代入）意味になる。
function parseAgentUpdates(
  body: Record<string, unknown>,
  res: Response,
): Partial<SubagentConfig> | undefined {
  if ('executionBackend' in body) {
    return sendInvalidConfig(
      res,
      'Daemon agents do not support executionBackend.',
    );
  }
  const updates: Partial<SubagentConfig> = {};
  if ('description' in body) {
    const value = body['description'];
    // Match the create-side rule: `description` is required and
    // non-empty after trim. The previous update path silently
    // accepted `"   "` and let `mergeConfigurations` write a blank
    // description to the file — divergent from create which would
    // 422 the same payload.
    // 作成側の規則に合わせる: `description` は必須で、trim 後に空でないこと。以前の更新処理は
    // `"   "` を黙って受け入れ、`mergeConfigurations` が空の説明をファイルに書いていた —
    // 同じペイロードを 422 にする作成側と食い違っていた。
    if (typeof value !== 'string' || value.trim().length === 0) {
      res.status(422).json({
        error:
          '`description` must be a non-empty string (whitespace only is rejected) when provided',
        code: 'invalid_config',
      });
      return undefined;
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_DESCRIPTION_BYTES) {
      res.status(422).json({
        error: `\`description\` exceeds the ${MAX_DESCRIPTION_BYTES}-byte limit`,
        code: 'invalid_config',
      });
      return undefined;
    }
    updates.description = value;
  }
  if ('systemPrompt' in body) {
    const value = body['systemPrompt'];
    if (typeof value !== 'string' || value.trim().length === 0) {
      // Mirror create's `systemPrompt.trim().length === 0` check.
      // A whitespace-only prompt is effectively empty after YAML
      // serialization and the agent can't operate without
      // instructions, so reject at the boundary.
      // 作成側の `systemPrompt.trim().length === 0` チェックと同じ。空白だけのプロンプトは
      // YAML シリアライズ後に実質空になり、エージェントは指示なしでは動けないので、境界で拒否する。
      res.status(422).json({
        error:
          '`systemPrompt` must be a non-empty string (whitespace only is rejected) when provided',
        code: 'invalid_config',
      });
      return undefined;
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_SYSTEM_PROMPT_BYTES) {
      res.status(422).json({
        error: `\`systemPrompt\` exceeds the ${MAX_SYSTEM_PROMPT_BYTES}-byte limit`,
        code: 'invalid_config',
      });
      return undefined;
    }
    updates.systemPrompt = value;
  }
  if ('tools' in body) {
    const tools = parseStringArray(body['tools'], 'tools', res);
    if (tools === null) return undefined;
    if (tools !== undefined) updates.tools = tools;
  }
  if ('disallowedTools' in body) {
    const disallowedTools = parseStringArray(
      body['disallowedTools'],
      'disallowedTools',
      res,
    );
    if (disallowedTools === null) return undefined;
    if (disallowedTools !== undefined) {
      updates.disallowedTools = disallowedTools;
    }
  }
  // Optional scalar fields. Match the create-side fail-closed posture
  // so a typo like `model: 123` returns 422 instead of silently
  // succeeding with no model change.
  // 任意のスカラーフィールド。作成側と同じフェイルクローズの方針にし、`model: 123` のような
  // 誤りがモデルを変えないまま黙って成功するのではなく 422 を返すようにする。
  if (body['model'] === null) {
    updates.model = undefined;
  } else if (rejectIfPresentWrongType(body, 'model', 'string', res)) {
    return undefined;
  } else if (typeof body['model'] === 'string') {
    if (!body['model'].trim()) {
      return sendInvalidConfig(res, '`model` must not be empty when provided');
    }
    updates.model = body['model'].trim();
  }

  if (body['color'] === null) {
    updates.color = undefined;
  } else if (rejectIfPresentWrongType(body, 'color', 'string', res)) {
    return undefined;
  } else if (typeof body['color'] === 'string') {
    if (!SUBAGENT_COLORS.includes(body['color'] as never)) {
      return sendInvalidConfig(
        res,
        `\`color\` must be one of ${JSON.stringify(SUBAGENT_COLORS)}`,
      );
    }
    updates.color = body['color'];
  }

  if (body['approvalMode'] === null) {
    updates.approvalMode = undefined;
  } else if (rejectIfPresentWrongType(body, 'approvalMode', 'string', res)) {
    return undefined;
  } else if (typeof body['approvalMode'] === 'string') {
    if (!SUBAGENT_APPROVAL_MODES.includes(body['approvalMode'] as never)) {
      return sendInvalidConfig(
        res,
        `\`approvalMode\` must be one of ${JSON.stringify(SUBAGENT_APPROVAL_MODES)}`,
      );
    }
    updates.approvalMode = body['approvalMode'];
  }

  if (body['permissionMode'] === null) {
    updates.permissionMode = undefined;
  } else if (rejectIfPresentWrongType(body, 'permissionMode', 'string', res)) {
    return undefined;
  } else if (typeof body['permissionMode'] === 'string') {
    if (!SUBAGENT_PERMISSION_MODES.includes(body['permissionMode'] as never)) {
      return sendInvalidConfig(
        res,
        `\`permissionMode\` must be one of ${JSON.stringify(SUBAGENT_PERMISSION_MODES)}`,
      );
    }
    updates.permissionMode = body['permissionMode'];
  }

  if ('maxTurns' in body) {
    if (body['maxTurns'] === null) {
      updates.maxTurns = undefined;
    } else {
      const maxTurns = parseMaxTurns(body['maxTurns'], res);
      if (maxTurns === null) return undefined;
      updates.maxTurns = maxTurns;
    }
  }

  if ('mcpServers' in body) {
    const mcpServers = parseRecordField(
      body['mcpServers'],
      'mcpServers',
      (value) =>
        typeof value === 'object' && value !== null && !Array.isArray(value),
      'an object of server names to server configuration objects',
      res,
    );
    if (mcpServers === null) return undefined;
    updates.mcpServers = mcpServers;
  }

  if ('hooks' in body) {
    const hooks = parseRecordField(
      body['hooks'],
      'hooks',
      Array.isArray,
      'an object of hook event names to matcher arrays',
      res,
    );
    if (hooks === null) return undefined;
    updates.hooks = hooks;
  }

  if (rejectIfPresentWrongType(body, 'background', 'boolean', res)) {
    return undefined;
  }
  if (typeof body['background'] === 'boolean') {
    updates.background = body['background'];
  }

  if ('runConfig' in body) {
    const sanitized = sanitizeRunConfig(body['runConfig'], res);
    if (sanitized === null) return undefined;
    updates.runConfig = sanitized;
  }
  return updates;
}

// 【補足】tools / disallowedTools 用の文字列配列検証。戻り値は 3 状態:
// undefined = 未指定、null = 不正（422 送信済み）、string[] = 検証済み。
function parseStringArray(
  value: unknown,
  field: string,
  res: Response,
): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    res.status(422).json({
      error: `\`${field}\` must be an array of strings when provided`,
      code: 'invalid_config',
    });
    return null;
  }
  if (value.length > MAX_TOOLS_ENTRIES) {
    res.status(422).json({
      error: `\`${field}\` exceeds the ${MAX_TOOLS_ENTRIES}-entry limit`,
      code: 'invalid_config',
    });
    return null;
  }
  if ((value as string[]).some((v) => v.length > MAX_TOOL_ID_LENGTH)) {
    res.status(422).json({
      error: `\`${field}\` entries must be at most ${MAX_TOOL_ID_LENGTH} characters`,
      code: 'invalid_config',
    });
    return null;
  }
  return value as string[];
}

function sendInvalidConfig(res: Response, error: string): undefined {
  res.status(422).json({ error, code: 'invalid_config' });
  return undefined;
}

function parseMaxTurns(value: unknown, res: Response): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    sendInvalidConfig(res, '`maxTurns` must be a positive integer');
    return null;
  }
  return value;
}

// 【補足】mcpServers / hooks のような「名前 → 値」のオブジェクトを検証し、新しいオブジェクトに
// コピーして返す。キー数上限・キー長上限・各値の形（isValidEntry）を確認する。
// '__proto__' / 'constructor' / 'prototype' のキーを拒否するのはプロトタイプ汚染
// （prototype pollution: Object.prototype を書き換えて全オブジェクトに影響させる攻撃）対策。
function parseRecordField(
  value: unknown,
  field: string,
  isValidEntry: (value: unknown) => boolean,
  expected: string,
  res: Response,
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    sendInvalidConfig(res, `\`${field}\` must be ${expected}`);
    return null;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_RECORD_ENTRIES) {
    sendInvalidConfig(
      res,
      `\`${field}\` exceeds the ${MAX_RECORD_ENTRIES}-entry limit`,
    );
    return null;
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of entries) {
    if (
      !key ||
      key.length > MAX_TOOL_ID_LENGTH ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype' ||
      !isValidEntry(entry)
    ) {
      sendInvalidConfig(res, `\`${field}\` must be ${expected}`);
      return null;
    }
    output[key] = entry;
  }
  return output;
}

/**
 * Returns `true` and sends a 422 when `body[key]` is present but the
 * wrong scalar type. The caller then returns `undefined` to short-
 * circuit the route. `false` covers both "absent" and "right type" so
 * the caller proceeds. Used to give scalar fields the same fail-closed
 * posture as `parseStringArray` / `sanitizeRunConfig`.
 *
 * 日本語
 * `body[key]` が存在するのにスカラー型が違う場合、422 を送って `true` を返す。呼び出し側は
 * その後 `undefined` を返してルートを打ち切る。`false` は「存在しない」と「型が正しい」の
 * 両方を表し、呼び出し側は処理を続ける。スカラーフィールドにも `parseStringArray` /
 * `sanitizeRunConfig` と同じフェイルクローズの方針を与えるために使う。
 */
function rejectIfPresentWrongType(
  body: Record<string, unknown>,
  key: string,
  expected: 'string' | 'boolean',
  res: Response,
): boolean {
  if (!(key in body)) return false;
  if (typeof body[key] === expected) return false;
  res.status(422).json({
    error: `\`${key}\` must be a ${expected} when provided`,
    code: 'invalid_config',
  });
  return true;
}

/**
 * Detect a no-op update — every supplied field already matches the
 * existing agent's value. Without this check an empty (or
 * value-unchanged) PATCH still rewrites the file, bumps mtime, and
 * fans out a misleading `agent_changed` event. The recognized-field
 * comparison covers what `parseAgentUpdates` produces; unknown keys
 * are dropped upstream so we don't need to handle them here.
 *
 * 日本語
 * 何も変えない更新（指定されたすべてのフィールドが既存エージェントの値と一致する）を検出する。
 * このチェックが無いと、空の（または値が変わらない）PATCH でもファイルが書き直され、mtime が
 * 更新され、誤解を招く `agent_changed` イベントが配信されてしまう。認識されるフィールドの比較は
 * `parseAgentUpdates` が生成するものを網羅しており、未知のキーは上流で捨てられるので、
 * ここで扱う必要はない。
 * 【補足】文中の PATCH は実際には `POST /workspace/agents/:agentType`（部分更新）を指す。
 * 比較方法: 文字列等は `!==`、配列は順序込みの浅い比較、mcpServers / hooks は
 * undefined 値を除いて正規化したうえで深い比較（isDeepStrictEqual）。
 * `'model' in updates` を使うのは、null 指定で undefined が代入された（＝消去要求）場合も
 * 比較対象にするため。
 */
function isNoOpUpdate(
  existing: SubagentConfig,
  updates: Partial<SubagentConfig>,
): boolean {
  if (
    updates.description !== undefined &&
    updates.description !== existing.description
  ) {
    return false;
  }
  if (
    updates.systemPrompt !== undefined &&
    updates.systemPrompt !== existing.systemPrompt
  ) {
    return false;
  }
  if (
    updates.tools !== undefined &&
    !shallowArrayEqual(updates.tools, existing.tools)
  ) {
    return false;
  }
  if (
    updates.disallowedTools !== undefined &&
    !shallowArrayEqual(updates.disallowedTools, existing.disallowedTools)
  ) {
    return false;
  }
  if ('model' in updates && updates.model !== existing.model) {
    return false;
  }
  if ('color' in updates && updates.color !== existing.color) {
    return false;
  }
  if (
    'approvalMode' in updates &&
    updates.approvalMode !== existing.approvalMode
  ) {
    return false;
  }
  if (
    'permissionMode' in updates &&
    updates.permissionMode !== existing.permissionMode
  ) {
    return false;
  }
  if ('maxTurns' in updates && updates.maxTurns !== existing.maxTurns) {
    return false;
  }
  if (
    updates.mcpServers !== undefined &&
    !isDeepStrictEqual(
      normalizedRecord(updates.mcpServers),
      normalizedRecord(existing.mcpServers),
    )
  ) {
    return false;
  }
  if (
    updates.hooks !== undefined &&
    !isDeepStrictEqual(
      normalizedRecord(updates.hooks),
      normalizedRecord(existing.hooks),
    )
  ) {
    return false;
  }
  if (
    updates.background !== undefined &&
    updates.background !== existing.background
  ) {
    return false;
  }
  if (updates.runConfig !== undefined) {
    // `SubagentManager.mergeConfigurations` MERGES `updates.runConfig`
    // with `existing.runConfig` (existing keys preserved when not in
    // updates), so the no-op check must compare only the keys the
    // caller actually intends to change. Comparing every known field
    // against `existing` would treat any partial update as non-no-op
    // because absent keys would be `undefined` while existing has a
    // value — a false positive that would re-emit `agent_changed`
    // for a request that didn't actually mutate anything.
    // `SubagentManager.mergeConfigurations` は `updates.runConfig` を `existing.runConfig` と
    // マージする（updates に無いキーは既存値が保持される）ので、何も変えない更新の判定は
    // 呼び出し側が実際に変えようとしているキーだけを比較しなければならない。既知のすべての
    // フィールドを `existing` と比較すると、指定されなかったキーが `undefined` で既存側に値が
    // あるため、部分更新はすべて「変更あり」とみなされてしまう — これは誤検知で、実際には
    // 何も変えていないリクエストに対して `agent_changed` を再び配信してしまう。
    const e = existing.runConfig ?? {};
    const u = updates.runConfig;
    if ('max_time_minutes' in u) {
      if (u['max_time_minutes'] !== e['max_time_minutes']) return false;
    }
    if ('max_turns' in u) {
      if (u['max_turns'] !== e['max_turns']) return false;
    }
  }
  return true;
}

// 【補足】比較用の正規化。空オブジェクトは undefined とみなし、値が undefined のキーを
// 再帰的に取り除く（「キーが無い」と「値が undefined」を同一視するため）。
function normalizedRecord(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!value || Object.keys(value).length === 0) return undefined;
  return normalizeRecordValue(value) as Record<string, unknown>;
}

function normalizeRecordValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeRecordValue);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, normalizeRecordValue(entry)]),
  );
}

function shallowArrayEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Sanitize `runConfig` to only the documented fields. Without this
 * filter `SubagentManager.serializeSubagent` writes whatever object the
 * client sent into the agent's frontmatter, including unknown or
 * YAML-sensitive keys that downstream parsers may choke on. Returning
 * a fresh whitelist-shaped object also makes the wire contract
 * self-documenting at the route boundary.
 *
 * - `undefined` is impossible here (caller checks `'runConfig' in body`).
 * - `null` (sent) → 422 invalid_config (the route handler converts
 *   the null sentinel to a short-circuit).
 * - Right-shape object → returns a new object with only `max_time_minutes`
 *   and `max_turns` if they validate as finite positive numbers.
 *
 * 日本語
 * `runConfig` を文書化されたフィールドだけに絞り込む。このフィルターが無いと
 * `SubagentManager.serializeSubagent` はクライアントが送った任意のオブジェクトをエージェントの
 * フロントマターに書き込んでしまい、未知のキーや YAML 上問題のあるキーで下流のパーサーが
 * 失敗しうる。許可リストどおりの形の新しいオブジェクトを返すことで、通信上の契約もルートの
 * 境界で自己文書化される。
 *
 * - `undefined` はここには来ない（呼び出し側が `'runConfig' in body` を確認する）。
 * - `null`（送信された場合）→ 422 invalid_config（ルートハンドラーは null の番兵値を
 *   打ち切りに変換する）。
 * - 正しい形のオブジェクト → `max_time_minutes` と `max_turns` が有限の正の数として
 *   検証できた場合だけ、それらを持つ新しいオブジェクトを返す。
 * 【補足】max_turns はさらに整数であることも要求する。
 */
function sanitizeRunConfig(
  raw: unknown,
  res: Response,
): SubagentConfig['runConfig'] | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    res.status(422).json({
      error: '`runConfig` must be an object when provided',
      code: 'invalid_config',
    });
    return null;
  }
  const input = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if ('max_time_minutes' in input) {
    const v = input['max_time_minutes'];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      res.status(422).json({
        error:
          '`runConfig.max_time_minutes` must be a positive finite number when provided',
        code: 'invalid_config',
      });
      return null;
    }
    out['max_time_minutes'] = v;
  }
  if ('max_turns' in input) {
    const v = input['max_turns'];
    if (
      typeof v !== 'number' ||
      !Number.isFinite(v) ||
      v <= 0 ||
      !Number.isInteger(v)
    ) {
      res.status(422).json({
        error: '`runConfig.max_turns` must be a positive integer when provided',
        code: 'invalid_config',
      });
      return null;
    }
    out['max_turns'] = v;
  }
  return out as SubagentConfig['runConfig'];
}

// 【補足】一覧用の要約（systemPrompt を含まない）に変換する。mcpServers / hooks は名前（キー）
// だけを返し、秘匿値を含みうる設定本体は一覧に出さない。配列はコピーして返す（呼び出し元に
// 内部配列の参照を渡さないため）。型は packages/acp-bridge の status 定義に従う。
export function toSummary(config: SubagentConfig): ServeWorkspaceAgentSummary {
  const summary: ServeWorkspaceAgentSummary = {
    kind: 'agent',
    name: config.name,
    description: config.description,
    level: config.level,
    isBuiltin: config.isBuiltin === true || config.level === 'builtin',
    hasTools: Array.isArray(config.tools) && config.tools.length > 0,
  };
  if (config.tools) summary.tools = [...config.tools];
  if (config.disallowedTools) {
    summary.disallowedTools = [...config.disallowedTools];
  }
  if (config.model) summary.model = config.model;
  if (config.color) summary.color = config.color;
  if (config.background !== undefined) summary.background = config.background;
  if (config.approvalMode) summary.approvalMode = config.approvalMode;
  if (config.permissionMode) summary.permissionMode = config.permissionMode;
  if (config.maxTurns !== undefined) summary.maxTurns = config.maxTurns;
  if (config.mcpServers) {
    summary.mcpServerNames = Object.keys(config.mcpServers);
  }
  if (config.hooks) summary.hookEvents = Object.keys(config.hooks);
  if (config.runConfig) {
    const runConfig: NonNullable<ServeWorkspaceAgentSummary['runConfig']> = {};
    if (typeof config.runConfig.max_time_minutes === 'number') {
      runConfig.max_time_minutes = config.runConfig.max_time_minutes;
    }
    if (typeof config.runConfig.max_turns === 'number') {
      runConfig.max_turns = config.runConfig.max_turns;
    }
    summary.runConfig = runConfig;
  }
  if (config.extensionName) summary.extensionName = config.extensionName;
  if (config.filePath) summary.filePath = config.filePath;
  return summary;
}

// 【補足】詳細用（要約 + systemPrompt + mcpServers + hooks）。mcpServers は
// redactMcpServersSetting() で秘匿値をマスクしてから返す（更新時は restoreAgentMcpServerSecrets で復元）。
export function toDetail(config: SubagentConfig): ServeWorkspaceAgentDetail {
  const detail: ServeWorkspaceAgentDetail = {
    ...toSummary(config),
    systemPrompt: config.systemPrompt,
  };
  if (config.mcpServers) {
    detail.mcpServers = redactMcpServersSetting(config.mcpServers) as Record<
      string,
      unknown
    >;
  }
  if (config.hooks) detail.hooks = config.hooks;
  return detail;
}

/**
 * Build a CRUD-scoped `SubagentManager` for the daemon. The
 * underlying manager only touches five `Config` methods on its
 * read/write paths (`getSdkMode`, `getProjectRoot`,
 * `getActiveExtensions`, `isSafeMode`, `getAgentsSettings`); a `Proxy` makes
 * any future expansion of that surface throw immediately rather than silently
 * produce incorrect data. The CRUD catalog has no session settings context,
 * so built-in agents use their registry defaults here.
 *
 * 日本語
 * デーモン用に CRUD に絞った `SubagentManager` を作る。内部のマネージャーは読み書きの処理で
 * 5 つの `Config` メソッド（`getSdkMode`、`getProjectRoot`、`getActiveExtensions`、
 * `isSafeMode`、`getAgentsSettings`）しか触らない。`Proxy` により、その範囲が将来広がった
 * 場合に誤ったデータを黙って返すのではなく、即座に例外を投げさせる。CRUD 用のカタログには
 * セッション設定の文脈が無いので、組み込みエージェントはここではレジストリの既定値を使う。
 *
 * 【補足】Proxy は JavaScript の標準機能で、プロパティ参照（get）や `in` 演算子（has）などの
 * 操作を横取り（trap）できる（Java の動的プロキシ java.lang.reflect.Proxy に近い）。
 * `as unknown as Config` は、スタブを本物の Config 型として扱わせるための二段階キャスト。
 * 拡張機能は常に空、SDK モードは常に false として扱う。
 */
export function createDaemonSubagentManager(
  boundWorkspace: string,
  safeMode = false,
): SubagentManager {
  const stub = {
    getSdkMode: () => false,
    getProjectRoot: () => boundWorkspace,
    getActiveExtensions: () => [],
    isSafeMode: () => safeMode,
    getAgentsSettings: () => ({}),
  } as unknown as Record<string | symbol, unknown>;
  const guarded = new Proxy(stub, {
    get(target, prop) {
      if (prop in target) {
        return (target as Record<string | symbol, unknown>)[prop];
      }
      // `then` is queried by Promise resolution machinery on object
      // returns; returning undefined keeps async paths happy without
      // implementing every Config method.
      // `then` は、オブジェクトが（async 関数の戻り値などで）返されたときに Promise の解決
      // 処理が問い合わせる。undefined を返せば、すべての Config メソッドを実装しなくても
      // 非同期の経路が正常に動く。
      // 【補足】`then` メソッドを持つオブジェクトは「thenable」として Promise 扱いされるため、
      // ここで例外を投げると await のたびに失敗してしまう。
      if (prop === 'then') return undefined;
      throw new Error(
        `qwen serve workspace agents: SubagentManager touched Config.` +
          `${String(prop)} which the daemon stub does not implement. ` +
          `Add it to createDaemonSubagentManager and audit safety.`,
      );
    },
    // Mirror the `get` trap. Without a `has` trap, a SubagentManager
    // path that does `if ('someMethod' in this.config)` would consult
    // `Reflect.has(target, prop)` directly and silently return false
    // for unimplemented methods — bypassing the throw the `get` trap
    // is supposed to surface. With the trap, an `in` check on an
    // unknown method throws the same way a property access would, so
    // both code paths behave consistently.
    // `get` トラップと対になる。`has` トラップが無いと、`if ('someMethod' in this.config)` を
    // 行う SubagentManager の処理は `Reflect.has(target, prop)` を直接参照し、未実装メソッドに
    // 対して黙って false を返してしまう — `get` トラップが表面化させるはずの例外を迂回する。
    // このトラップがあれば、未知のメソッドへの `in` チェックもプロパティアクセスと同様に
    // 例外を投げるので、両方の経路の挙動が一貫する。
    has(target, prop) {
      if (prop in target) return true;
      // Allow `'then' in obj` so the runtime's thenable-detection
      // continues to behave correctly.
      // `'then' in obj` は許可し、ランタイムの thenable 判定が引き続き正しく動くようにする。
      if (prop === 'then') return false;
      throw new Error(
        `qwen serve workspace agents: SubagentManager probed Config.` +
          `${String(prop)} via 'in' check; the daemon stub does not ` +
          `implement it. Add it to createDaemonSubagentManager and ` +
          `audit safety.`,
      );
    },
  }) as unknown as Config;
  return new SubagentManager(guarded);
}

// Re-export the bridge error type used by route helpers so test files
// can import it from a single module without reaching into
// acp-session-bridge directly.
// ルートヘルパーが使うブリッジのエラー型を再エクスポートし、テストファイルが
// acp-session-bridge に直接手を伸ばさず 1 つのモジュールから import できるようにする。
export { InvalidClientIdError };
