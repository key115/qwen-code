/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View で新しいバックグラウンドセッションを「作成」する処理。
// プロセスはここでは起動せず、セッション用ディレクトリに以下のファイルを書き出すだけ:
//   state（状態）/ launch（起動設定: argv・環境変数・端末サイズ）/ activity（表示用要約）/
//   worker（プロトコル版・トークンのダイジェスト）/ roster（一覧への登録、任意）
// 実際の起動は呼び出し元が launch ファイルを読んで PTY ホストを立ち上げて行う。
// 主な呼び出し元: supervisor-process.ts の dispatch()（'dispatch' RPC の処理）。
// ファイル書き込みは supervisor-store.ts の各 write 関数に委譲している。
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AGENT_VIEW_PROTOCOL_VERSION } from './protocol.js';
import {
  digestAgentViewWorkerToken,
  getAgentViewSessionPaths,
  removeAgentViewRosterEntry,
  upsertAgentViewRosterEntry,
  writeAgentViewActivity,
  writeAgentViewLaunch,
  writeAgentViewSessionState,
  writeAgentViewWorker,
} from './supervisor-store.js';
import { createAgentViewWorkerSidebandEnv } from './worker-sideband.js';
import {
  buildCurrentQwenCliArgv,
  getCurrentQwenCliEntrypoint,
} from './current-cli-argv.js';

// 【補足】オプション:
// - globalDir: 状態ファイルの保存先ルート（テストで一時ディレクトリを指定する用途）
// - sidebandEndpoint: ワーカーが状態を報告する supervisor のソケット
// - token: ワーカー認証用トークン（省略時は乱数生成）
// - publishRoster: 一覧への即時登録の有無（supervisor は false にして起動後に自分で登録する）
// - promptInArgv: プロンプトを起動引数に含めるか（false ならワーカー準備完了後に別途送る）
interface DispatchOptions {
  globalDir?: string;
  sidebandEndpoint?: string;
  token?: string;
  publishRoster?: boolean;
  promptInArgv?: boolean;
}

// activity.json is re-read on every list() poll; keep the summary a
// display-sized preview, matching the queued-prompt preview cap.
//
// 日本語
// list() のポーリングのたびに activity.json を読み直すので、
// 要約は表示に足るサイズのプレビューにとどめ、キュー投入済みプロンプトのプレビュー上限と揃える。
const MAX_ACTIVITY_SUMMARY_CHARS = 500;
// 【補足】argv に載せるプロンプトの上限（16 KiB）。OS のコマンドライン長制限
// （特に Windows は約 32K 文字）を超えて起動に失敗するのを避けるためと【推測】。
const MAX_ARGV_PROMPT_BYTES = 16 * 1024;

export async function dispatchAgentViewSession(
  prompt: string,
  cwd: string,
  options: DispatchOptions = {},
): Promise<{ sessionId: string; state: 'created' }> {
  // 【補足】セッション ID とワーカー認証トークンを生成する。トークン本体は launch の環境変数で
  // ワーカーへ渡し、worker ファイルにはハッシュ（digest）だけを保存して平文を残さない。
  const sessionId = randomUUID();
  const token = options.token ?? randomUUID();
  const now = new Date().toISOString();
  const resolvedCwd = path.resolve(cwd);
  if (
    options.promptInArgv !== false &&
    Buffer.byteLength(prompt, 'utf8') > MAX_ARGV_PROMPT_BYTES
  ) {
    throw new Error(
      `Agent View prompt is too large for argv (${MAX_ARGV_PROMPT_BYTES} UTF-8 bytes maximum).`,
    );
  }
  // 【補足】`as const` はリテラル型として固定する指定。これが無いと 'managed' は
  // ただの string 型に広がり、状態ファイルの型（特定の文字列のユニオン）に代入できない。
  const state = {
    schemaVersion: 1 as const,
    sessionId,
    ownership: 'managed' as const,
    sessionState: 'starting' as const,
    processState: 'starting' as const,
    attachState: 'detached' as const,
    projectCwd: resolvedCwd,
    originalCwd: resolvedCwd,
    activeCwd: resolvedCwd,
    createdAt: now,
    updatedAt: now,
    worktree: { mode: 'none' as const },
  };
  try {
    await writeAgentViewSessionState(state, options);
    await writeAgentViewLaunch(
      {
        schemaVersion: 1,
        sessionId,
        argv: buildNativeWorkerArgv(
          sessionId,
          options.promptInArgv === false ? undefined : prompt,
        ),
        env: createAgentViewWorkerSidebandEnv({
          sessionId,
          sidebandEndpoint: options.sidebandEndpoint ?? '',
          token,
          activeCwd: resolvedCwd,
        }),
        entrypoint: getCurrentQwenCliEntrypoint(),
        projectCwd: resolvedCwd,
        activeCwd: resolvedCwd,
        includeDirectories: [],
        terminal: {
          columns: process.stdout.columns ?? 80,
          rows: process.stdout.rows ?? 24,
        },
        initialPrompt: prompt,
      },
      options,
    );
    await writeAgentViewActivity(
      sessionId,
      {
        schemaVersion: 1,
        summary: prompt.slice(0, MAX_ACTIVITY_SUMMARY_CHARS),
        lastActivityAt: now,
        capabilities: [],
      },
      options,
    );
    await writeAgentViewWorker(
      sessionId,
      {
        schemaVersion: 1,
        protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
        platform: process.platform,
        ...(options.sidebandEndpoint
          ? { endpoint: options.sidebandEndpoint }
          : {}),
        tokenDigest: digestAgentViewWorkerToken(token),
        recentOutputBytes: 0,
      },
      options,
    );
    if (options.publishRoster ?? true) {
      await upsertAgentViewRosterEntry(
        {
          sessionId,
          projectCwd: resolvedCwd,
          activeCwd: resolvedCwd,
          createdAt: now,
          updatedAt: now,
        },
        options,
      );
    }
  } catch (error) {
    // 【補足】どれかの書き込みに失敗したら、中途半端なセッションが残らないよう後始末してから再 throw する。
    await cleanupFailedDispatchCreation(sessionId, state, options);
    throw error;
  }
  return { sessionId, state: 'created' };
}

// 【補足】作成失敗時のロールバック。各手順は独立した try/catch で、1 つ失敗しても次へ進む:
//   1. 状態を failed / exited / unmanaged に書き換える（ディレクトリ削除が失敗した場合の保険）
//   2. 一覧（roster）から削除
//   3. セッションディレクトリごと削除
async function cleanupFailedDispatchCreation(
  sessionId: string,
  state: {
    schemaVersion: 1;
    sessionId: string;
    ownership: 'managed';
    sessionState: 'starting';
    processState: 'starting';
    attachState: 'detached';
    projectCwd: string;
    originalCwd: string;
    activeCwd: string;
    createdAt: string;
    updatedAt: string;
    worktree: { mode: 'none' };
  },
  options: DispatchOptions,
): Promise<void> {
  try {
    await writeAgentViewSessionState(
      {
        ...state,
        ownership: 'unmanaged',
        sessionState: 'failed',
        processState: 'exited',
        updatedAt: new Date().toISOString(),
      },
      options,
    );
  } catch {
    // Best-effort rollback only.
    //
    // 日本語
    // 可能な範囲でロールバックする。
  }

  try {
    if (options.publishRoster ?? true) {
      await removeAgentViewRosterEntry(sessionId, options);
    }
  } catch {
    // Best-effort rollback only.
    //
    // 日本語
    // 可能な範囲でロールバックする。
  }

  try {
    await fs.rm(getAgentViewSessionPaths(sessionId, options).sessionDir, {
      recursive: true,
      force: true,
    });
  } catch {
    // Best-effort rollback only.
    //
    // 日本語
    // 可能な範囲でロールバックする。
  }
}

// 【補足】ワーカーとして起動する qwen CLI の引数を組み立てる。
// 例: [node, /path/cli.js, '--session-id', '<uuid>', '--prompt-interactive=<プロンプト>']
// --prompt-interactive は最初のプロンプトを実行した後も対話モードを続けるオプション。
function buildNativeWorkerArgv(sessionId: string, prompt?: string): string[] {
  return buildCurrentQwenCliArgv([
    '--session-id',
    sessionId,
    // Attached-value form: a bare token after the flag would be re-parsed
    // by yargs when the prompt starts with '-', turning e.g. '-y' into
    // flags instead of prompt text.
    //
    // 日本語
    // フラグと値を連結する。プロンプトが '-' で始まるときに値を別の引数で渡すと、
    // yargs がその引数を再解釈し、たとえば '-y' を
    // プロンプト本文ではなくフラグとして扱ってしまう。
    ...(prompt ? [`--prompt-interactive=${prompt}`] : []),
  ]);
}
