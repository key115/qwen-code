/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の HTTP ルート
// `GET /sessions/:id/posted-comments` を登録する。あるセッションが自分自身で GitHub に
// 投稿したコメント ID の集合を、セッションのトランスクリプト（会話ログ JSONL）と
// そのサブエージェントのトランスクリプトから抽出して返す。
// - 登録元: packages/cli/src/serve/server.ts の registerSessionPostedCommentsRoutes(app, {...})
// - 利用元: packages/cli/src/commands/channel/daemon-worker.ts（PR コメント監視チャネル）が
//   このルートを呼び、セッション自身が書いたコメントをそのセッションへ再配信しない（エコー防止）
//   ために使う。
// - 抽出ロジック本体: packages/cli/src/serve/server/posted-comment-attribution.ts の
//   postedCommentIdsForTranscript()
// 【補足】ESM では import のパスに `.js` 拡張子を書く（TS ソースでもビルド後の名前で指定する）。
// `import type` は型だけを取り込む構文で、実行時には消える（Java の import と違い値を持ち込まない）。
import type { Application } from 'express';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getSubagentSessionDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { isValidSessionId } from '../../config/session-id.js';
import { postedCommentIdsForTranscript } from '../server/posted-comment-attribution.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】ルート登録に必要な依存（DI 用の引数オブジェクト）。
// - workspaceRegistry: workspaceCwd からワークスペースのランタイムを引くレジストリ
// - sendBridgeError: 予期しない例外を共通形式の HTTP エラー応答に変換する関数
export interface SessionPostedCommentsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
}

/** Bounds how many of a session's subagent transcripts one lookup scans. （1 回の照会で走査するサブエージェントのトランスクリプト数の上限。） */
// 【補足】サブエージェントが大量にあっても 1 リクエストの I/O が際限なく増えないようにする上限。
const MAX_SUBAGENT_TRANSCRIPTS_PER_SESSION = 64;

/**
 * Process-global, read-only authorship lookup for the bound PR comment watch
 * (docs/design/2026-11-08-bound-pr-comment-watch.md): the set of GitHub
 * comment identifiers the given session has itself posted, derived from its
 * transcript. The channel uses it to withhold a comment from the session
 * that wrote it while still delivering every other author's comment —
 * including the same GitHub account used by a different session/agent.
 *
 * Fail-open: a workspace that cannot be resolved, an untrusted workspace, or
 * an absent/unreadable transcript answers an empty set so delivery is never
 * silently suppressed on missing evidence. Same ownership class as
 * `GET /sessions/pr-bindings`; authenticated like the other session routes.
 *
 * 日本語
 * PR コメント監視（bound PR comment watch。docs/design/2026-11-08-bound-pr-comment-watch.md）
 * 向けの、プロセス全体スコープ（process-global）で読み取り専用の「投稿者判定」照会。
 * 指定セッションが自分で投稿した GitHub コメント ID の集合を、そのトランスクリプトから導出して返す。
 * チャネルはこれを使い、コメントを書いたセッション自身にはそのコメントを配信しない一方、
 * 他の投稿者のコメントはすべて配信する（同じ GitHub アカウントを使う別セッション／別エージェントの
 * コメントも含む）。
 *
 * フェイルオープン（fail-open）: ワークスペースが解決できない、信頼されていない、
 * トランスクリプトが存在しない／読めない場合は空集合を返す。証拠が無いことを理由に
 * 配信が黙って抑止されることはない。`GET /sessions/pr-bindings` と同じ所有区分で、
 * 他のセッションルートと同様に認証される。
 *
 * 【補足】空集合を返す＝「このセッションが書いたコメントは無い」扱いになり、全コメントが配信される。
 * 誤ってコメントを握りつぶすより、自分のコメントが一度エコーされる方が安全という設計判断。
 */
export function registerSessionPostedCommentsRoutes(
  app: Application,
  deps: SessionPostedCommentsRouteDeps,
): void {
  app.get('/sessions/:id/posted-comments', async (req, res) => {
    const route = 'GET /sessions/:id/posted-comments';
    try {
      const sessionId = req.params.id;
      // 【補足】セッション ID の形式を検証する。パスとして使われるため、
      // `../` などによるパストラバーサルをここで防ぐ。
      if (!isValidSessionId(sessionId)) {
        res
          .status(400)
          .json({ error: 'Invalid session id', code: 'invalid_session_id' });
        return;
      }
      const workspaceCwd =
        typeof req.query['workspaceCwd'] === 'string'
          ? req.query['workspaceCwd']
          : undefined;
      // 【補足】`?.`（オプショナルチェーン）は途中が null/undefined なら undefined を返す。
      // エントリが無い、または現在のランタイムが無ければ runtime は undefined になる。
      const runtime = workspaceCwd
        ? deps.workspaceRegistry.getEntryByWorkspaceCwd(workspaceCwd)?.current
            ?.runtime
        : undefined;
      // Untrusted non-primary workspaces cannot serve bound sessions, so
      // they hold no delivery target; answer empty rather than reading them.
      // 信頼されていない非プライマリのワークスペースは紐付けセッションを提供できないため
      // 配信先を持たない。読み込まずに空で応答する。
      if (!runtime || (!runtime.trusted && !runtime.primary)) {
        res.status(200).json({ ids: [] });
        return;
      }
      const sessionService = createWorkspaceRuntimeSessionService(runtime);
      // The chats dir is keyed by the sanitized cwd, so two projects whose paths
      // sanitize identically share it. Gate the read on project membership, as
      // the sibling /sessions/pr-bindings route does, so a caller cannot scan a
      // foreign project's transcript by asserting this workspace's cwd.
      // chats ディレクトリはサニタイズ済み cwd をキーにしているため、パスのサニタイズ結果が
      // 同じになる 2 つのプロジェクトは同じディレクトリを共有してしまう。兄弟ルート
      // /sessions/pr-bindings と同様に、プロジェクトへの所属で読み込みを制限し、
      // 呼び出し側がこのワークスペースの cwd を名乗って他プロジェクトのトランスクリプトを
      // 走査できないようにする。
      if (
        !(await sessionService.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          'active',
        ))
      ) {
        res.status(200).json({ ids: [] });
        return;
      }
      // Use core's canonical accessor rather than re-deriving the transcript
      // as a sibling of the PR sidecar, so a layout change cannot silently
      // disable attribution.
      // トランスクリプトのパスを PR サイドカーの兄弟として自前で組み立てず、core の
      // 正規アクセサを使う。これにより保存レイアウトが変わっても判定が黙って無効化されない。
      // 【補足】Set を使って ID の重複を除く（サブエージェント分も同じ集合に足していく）。
      const transcriptPath = sessionService.getSessionTranscriptPath(sessionId);
      const ids = new Set(await postedCommentIdsForTranscript(transcriptPath));
      // A post delegated to a subagent is still this session's own comment:
      // the subagent's tool results land in separate transcripts under
      // <projectDir>/subagents/<sessionId>/. Attribute those too (bounded), or
      // the watch echoes the session's delegated comment back to it. Best
      // effort: the session's own transcript ids stand even if the subagent
      // tree cannot be read.
      // サブエージェントに委譲した投稿も、このセッション自身のコメントである。
      // サブエージェントのツール結果は <projectDir>/subagents/<sessionId>/ 配下の別トランスクリプトに
      // 記録されるため、それらも（上限付きで）帰属させる。さもないと監視がセッションの委譲コメントを
      // セッション自身へエコーしてしまう。ベストエフォート: サブエージェントのディレクトリが
      // 読めなくても、セッション本体のトランスクリプトから得た ID はそのまま有効。
      // 【補足】runWithWorkspaceRuntimeStorage はそのワークスペース用のストレージ設定下で
      // コールバックを実行し、正しいプロジェクトディレクトリを得るためのラッパー。
      // ファイル名が `agent-*.jsonl` のものだけを対象にし、上限 MAX_SUBAGENT_TRANSCRIPTS_PER_SESSION 件で打ち切る。
      try {
        const projectDir = runWithWorkspaceRuntimeStorage(runtime, () =>
          new Storage(runtime.workspaceCwd).getProjectDir(),
        );
        const subagentDir = getSubagentSessionDir(projectDir, sessionId);
        const names = await readdir(subagentDir).catch(() => [] as string[]);
        let scanned = 0;
        for (const name of names) {
          if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
          if (scanned >= MAX_SUBAGENT_TRANSCRIPTS_PER_SESSION) break;
          scanned += 1;
          const subIds = await postedCommentIdsForTranscript(
            join(subagentDir, name),
          );
          for (const id of subIds) ids.add(id);
        }
      } catch {
        // Fail-open: subagent attribution is additive evidence.
        // フェイルオープン: サブエージェント由来の判定は追加的な証拠にすぎない。
      }
      // 【補足】`[...ids]` はスプレッド構文で Set を配列に変換する（JSON は Set を直接表せないため）。
      res.status(200).json({ ids: [...ids] });
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });
}
