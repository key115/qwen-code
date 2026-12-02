/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ファイル読み取り系ツールの「既定の権限判定」を行う。
// 対象パスがワークスペース内、または Qwen Code 自身が管理する安全なディレクトリ
// （一時ディレクトリ、スキル、拡張機能、計画ファイル、ワークフロー、自動メモリ等）内なら
// 確認なしで 'allow'、それ以外は 'ask'（ユーザー確認）を返す。
// 主な呼び出し元: packages/core/src/tools/read-file.ts の getDefaultPermission()、
// packages/core/src/tools/zoom-image.ts、packages/core/src/tools/edit.ts（読み取り判定部分）。
// 'deny' はここでは返さない。最終判定は権限マネージャー（permissions/）側のルールと合成される。

import path from 'node:path';
import type { Config } from '../config/config.js';
import { getTurnSkillSourcePath } from '../skills/turn-skill-snapshot.js';
import { Storage } from '../config/storage.js';
import { isAnyAutoMemPath } from '../memory/paths.js';
import type { PermissionDecision } from '../permissions/types.js';
import { isSubpaths, realpathNearestExisting } from '../utils/paths.js';

// 【補足】requestedPath: モデルがツール引数で指定したパス（相対/絶対どちらもあり得る）。
// 戻り値 PermissionDecision は 'allow' | 'ask' | 'deny' 等の文字列リテラルのユニオン型
// （Java の enum に近いが、実体はただの文字列）。
export function getFileReadDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  // Every allowed root below is agent-writable, so a lexical check classifies
  // a planted `link -> ~/.aws/credentials` by where it sits and grants 'allow'
  // with no prompt. Keep the leading path.resolve: it collapses `..` before any
  // link is followed, matching how the read tools resolve before opening, so
  // the decision and the open agree on which bytes are meant.
  //
  // 日本語
  // 以下の許可ルートはすべてエージェントが書き込める場所なので、字面（lexical）だけで判定すると
  // 仕込まれた `link -> ~/.aws/credentials` のようなシンボリックリンクを「置かれている場所」で
  // 分類してしまい、確認なしで 'allow' を与えてしまう。先頭の path.resolve は残すこと:
  // リンクを辿る前に `..` を畳み込むことで、読み取りツールが開く前に行う解決と一致させ、
  // 「権限判定」と「実際に開くファイル」が同じバイト列を指すようにしている。
  const request = path.resolve(requestedPath);
  // 【補足】getTurnSkillSourcePath: 今のターンで使っているスキルのスナップショットパスなら
  // 元のスキルソースのパスに読み替える（無ければ undefined なので `??` で元のパスを使う）。
  // realpathNearestExisting: 実在する最も近い祖先までシンボリックリンクを解決した正規パスを返す
  // （まだ存在しないファイルでも判定できるようにするため）。
  const filePath = realpathNearestExisting(
    getTurnSkillSourcePath(request) ?? request,
  );
  const workspaceContext = config.getWorkspaceContext();

  // SYNC: Keep these base roots and the auto-memory check below aligned with
  // AcpAgent.buildAcpLocalReadRoots' mirrored ReadFileTool group. ACP may
  // append fallback-only roots after that group.
  //
  // Roots are canonicalized too: resolving only the candidate would cost an
  // extra prompt whenever a root sits behind a symlink (macOS /var). Safe here
  // because these roots are anchored in the user's home / runtime dir, never
  // derived from repo-tracked contents.
  //
  // 日本語
  // SYNC（同期必須）: ここの基本ルートと下の自動メモリ判定は、AcpAgent.buildAcpLocalReadRoots の
  // ReadFileTool 向けグループと揃えておくこと。ACP はそのグループの後にフォールバック専用の
  // ルートを追加することがある。
  //
  // ルート側も正規化（canonicalize）する: 判定対象だけを解決すると、ルートがシンボリックリンクの
  // 先にある場合（macOS の /var など）に余計な確認プロンプトが出てしまう。これらのルートは
  // ユーザーのホームやランタイムディレクトリに固定されており、リポジトリ管理下の内容から
  // 導出されることはないので、正規化しても安全。
  const allowedRoots = [
    config.storage.getProjectTempDir(),
    // Background subagent transcripts live under <projectDir>/subagents/ and
    // are advertised to the model as polling targets via read_file.
    // バックグラウンドのサブエージェントの会話記録（transcript）は <projectDir>/subagents/ 配下にあり、
    // read_file でポーリングする対象としてモデルに案内されている。
    path.join(config.storage.getProjectDir(), 'subagents'),
    Storage.getGlobalTempDir(),
    ...config.storage.getUserSkillsDirs(),
    Storage.getUserExtensionsDir(),
    // Approved plans are persisted here (default ~/.qwen/plans, outside
    // the workspace) and after approval nothing re-injects the plan text,
    // so the saved file is the model's only recovery route — reading it
    // back must not stall on a confirmation prompt. The dir holds only
    // session plan files, never credentials or settings.
    // 承認済みの計画（plan）はここ（既定は ~/.qwen/plans、ワークスペース外）に保存される。
    // 承認後は計画本文を再注入する仕組みがないため、保存ファイルがモデルにとって唯一の復元手段であり、
    // それを読み返すのに確認プロンプトで止まってはならない。このディレクトリにはセッションの
    // 計画ファイルしか置かれず、認証情報や設定は含まれない。
    config.getPlansDir(),
    // User-scope saved workflows are also named in resume instructions.
    // ユーザースコープの保存済みワークフローも、再開手順の中でパスが示される。
    Storage.getUserWorkflowsDir(),
    // Workflow run artifacts: the resume journal the model is told to read before
    // diagnosing a result, the terminal snapshots, and the persisted copy of
    // a script the model wrote itself. Nothing else is written there, and
    // run-artifact paths are named in workflow results and notifications.
    // ワークフロー実行の成果物: 結果を診断する前に読むよう指示される再開用ジャーナル、終了時の
    // スナップショット、モデル自身が書いたスクリプトの保存コピー。ここには他に何も書かれず、
    // 実行成果物のパスはワークフローの結果や通知の中で示される。
    config.storage.getWorkflowRunsDir(),
  ].map(realpathNearestExisting);

  // 【補足】判定順: (1) ワークスペース内 → (2) 上記の許可ルート配下 → (3) 自動メモリのパス。
  // いずれかに該当すれば 'allow'、どれにも当たらなければ 'ask' としてユーザーに確認させる。
  if (
    workspaceContext.isPathWithinWorkspace(filePath) ||
    isSubpaths(allowedRoots, filePath) ||
    // isAnyAutoMemPath narrows to the managed auto-memory roots
    // (per-project + user-level under ~/.qwen/memories/) — never the
    // broad getMemoryBaseDir() — to avoid exposing sensitive ~/.qwen
    // files such as settings.json or OAuth credentials.
    //
    // Asymmetric with allowedRoots on purpose: the candidate is canonicalized
    // but the memory roots stay lexical. In local-memory mode that root sits
    // under a repo-tracked `.qwen/`, so canonicalizing it would let a checked-in
    // `.qwen -> /outside` relocate the allowed root — see
    // getAutoMemoryTrustedAnchor. Candidate-only is fail-closed and still
    // refuses a link planted inside the root.
    //
    // 日本語
    // isAnyAutoMemPath は管理対象の自動メモリのルート（プロジェクト単位 + ~/.qwen/memories/ 配下の
    // ユーザー単位）だけに絞って判定する。広すぎる getMemoryBaseDir() は使わない。
    // settings.json や OAuth 認証情報など ~/.qwen 配下の機密ファイルを露出させないため。
    //
    // allowedRoots とは意図的に非対称: 判定対象は正規化するが、メモリのルートは字面のまま扱う。
    // ローカルメモリモードではそのルートがリポジトリ管理下の `.qwen/` の下にあるため、正規化すると
    // コミットされた `.qwen -> /outside` で許可ルートを移動させられてしまう（getAutoMemoryTrustedAnchor 参照）。
    // 判定対象のみの正規化はフェイルクローズ（fail-closed）であり、ルート内に仕込まれたリンクも拒否できる。
    isAnyAutoMemPath(
      filePath,
      config.getTargetDir(),
      // 【補足】`?.()` はオプショナル呼び出し: メソッドが未定義なら呼ばずに undefined になる。
      config.getProjectMemoryOwner?.(),
    )
  ) {
    return 'allow';
  }
  return 'ask';
}
