/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { runLogger } from '../utils/runLogger.js';
import { isNodeError } from '../utils/errors.js';
import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';
import { getConfigHomeDir } from '../utils/paths.js';
import { HookEventName } from './types.js';

// 【補足】このファイルの役割: フックが書き出す「セッション環境スクリプト（env ファイル）」の管理。
// 仕組み（Claude Code 互換の CLAUDE_ENV_FILE 相当）:
// 1. hookRunner.ts が Setup / SessionStart / CwdChanged / FileChanged のコマンドフックを実行する際、
//    createEnvFile() で空ファイルを作り、そのパスを環境変数 `<接頭辞>ENV_FILE`（既定 QWEN_ENV_FILE）で渡す。
// 2. フックのスクリプトはそこへ `export FOO=bar` や `source venv/bin/activate` のような行を書き込む。
// 3. 以降、シェルツールがコマンドを実行するたびに utils/shell/bashProvider.ts が
//    config.getSessionEnvScript() 経由で getSessionEnvScript() を呼び、内容を先頭で source する。
// これにより venv/conda の有効化などが、別プロセスで走る各 bash コマンドにも引き継がれる。
// 保存先は <設定ホーム>/session-env/<sessionId>/<イベント名>-hook-<番号>.sh。

// 【補足】env ファイルを書き出す対象となるフックイベントの集合（hookRunner.ts が参照）。
export const ENV_FILE_EVENTS = new Set<HookEventName>([
  HookEventName.Setup,
  HookEventName.SessionStart,
  HookEventName.CwdChanged,
  HookEventName.FileChanged,
]);

// 【補足】複数の env ファイルを連結するときの順序。小さいほど先に source され、後のものが上書きできる。
const HOOK_ENV_PRIORITY: Record<string, number> = {
  setup: 0,
  sessionstart: 1,
  cwdchanged: 2,
  filechanged: 3,
};

// 【補足】env ファイル名の形式。グループ1 = イベント種別、グループ2 = フックの番号（並べ替えに使う）。
// CWD_ENV_REGEX は作業ディレクトリ依存（cwd 変更で無効になる）ファイルだけに一致する。
const HOOK_ENV_REGEX =
  /^(setup|sessionstart|cwdchanged|filechanged)-hook-(\d+)\.sh$/;
const CWD_ENV_REGEX = /^(cwdchanged|filechanged)-hook-\d+\.sh$/;

// 三态缓存，按 sessionId 键控：
//   未命中  = 尚未加载（需要读盘）
//   null    = 已读盘、没有文件（不再重复读）
//   string  = 已加载并缓存
// 单进程多会话下必须按会话分开：单槽缓存会让 A 会话的 hook 失效掉 B 会话的
// 脚本，交替调用时也会互相踩（每次都退回读盘）。
//
// 日本語（中国語コメントの訳）
// sessionId をキーとする 3 状態のキャッシュ:
//   キーなし（未ヒット） = まだ読み込んでいない（ディスクから読む必要がある）
//   null                 = ディスクを読んだがファイルが無かった（再読込しない）
//   string               = 読み込み済みでキャッシュしている
// 1 プロセスで複数セッションを扱う場合はセッションごとに分ける必要がある。キャッシュが 1 枠だけだと、
// セッション A のフックがセッション B のスクリプトを無効化してしまい、交互に呼ぶと互いに上書きし合う
// （毎回ディスク読み込みに戻ってしまう）。
const sessionEnvScriptCache = new Map<string, string | null>();

const SESSION_ENV_DIR = 'session-env';
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days （7 日。古いセッションディレクトリを掃除する基準）

export function getSessionEnvDir(sessionId: string): string {
  return path.join(getConfigHomeDir(), SESSION_ENV_DIR, sessionId);
}

export function getEnvFilePath(
  sessionId: string,
  eventName: HookEventName,
  hookIndex: number,
): string {
  const prefix = eventName.toLowerCase();
  return path.join(
    getSessionEnvDir(sessionId),
    `${prefix}-hook-${hookIndex}.sh`,
  );
}

// 【補足】フック実行前に空の env ファイルを作る。ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き可）で、
// 他ユーザーに環境変数の内容を覗かれないようにしている。既存ファイルも空で上書きされる（前回の内容をリセット）。
export function createEnvFile(
  sessionId: string,
  eventName: HookEventName,
  hookIndex: number,
): string {
  const filePath = getEnvFilePath(sessionId, eventName, hookIndex);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, '', { mode: 0o600 });
  return filePath;
}

// 【補足】env ファイルを空にする。hookRunner.ts でフックが失敗・タイムアウトした場合などに、
// 中途半端な内容が後続のシェルコマンドに読み込まれないよう呼ばれる。
export function truncateEnvFile(filePath: string): void {
  try {
    fs.writeFileSync(filePath, '');
  } catch {
    // ignore — best effort
    // 無視する（ベストエフォート）
  }
}

// 【補足】シェルコマンド実行前に source すべきスクリプト全体を返す（無ければ null）。
// 呼び出し元: config/config.ts の getSessionEnvScript() → utils/shell/bashProvider.ts。
// Windows では bash の source 機構が前提にできないため常に null。
// 結果は sessionId ごとにキャッシュし、フック実行後などに invalidateSessionEnvCache() で破棄される。
export async function getSessionEnvScript(
  sessionId: string,
): Promise<string | null> {
  if (process.platform === 'win32') {
    return null;
  }

  const cached = sessionEnvScriptCache.get(sessionId);
  if (cached !== undefined) {
    return cached;
  }

  const scripts: string[] = [];

  // Check the hook env file passed from the parent process (e.g., trajectory
  // runner or external orchestrator). This allows venv/conda activation to
  // persist across shell commands.
  // 親プロセス（例: trajectory runner や外部のオーケストレーター）から渡されたフック env ファイルを確認する。
  // これにより venv/conda の有効化がシェルコマンドをまたいで持続する。
  const parentEnvFile = process.env[`${BRAND_FIXED_ENV_PREFIX}ENV_FILE`];
  if (parentEnvFile) {
    try {
      const envScript = fs.readFileSync(parentEnvFile, 'utf-8').trim();
      if (envScript) {
        scripts.push(envScript);
        runLogger.debug(
          `Session environment loaded from parent hook env file: ${parentEnvFile}`,
        );
      }
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        runLogger.debug(`Failed to read parent hook env file: ${e}`);
      }
    }
  }

  // 【補足】このセッションのディレクトリ内の env ファイルを、イベント種別の優先度 → フック番号の順で連結する。
  // ENOENT（ファイル/ディレクトリが無い）は正常系なのでログを出さない。
  const dir = getSessionEnvDir(sessionId);
  try {
    const files = fs.readdirSync(dir);
    const hookFiles = files
      .filter((f) => HOOK_ENV_REGEX.test(f))
      .sort(sortHookEnvFiles);

    for (const file of hookFiles) {
      const filePath = path.join(dir, file);
      try {
        const content = fs.readFileSync(filePath, 'utf-8').trim();
        if (content) {
          scripts.push(content);
        }
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          runLogger.debug(`Failed to read hook env file ${filePath}: ${e}`);
        }
      }
    }

    if (hookFiles.length > 0) {
      runLogger.debug(
        `Session environment loaded from ${hookFiles.length} hook file(s)`,
      );
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      runLogger.debug(`Failed to load session environment from hooks: ${e}`);
    }
  }

  if (scripts.length === 0) {
    sessionEnvScriptCache.set(sessionId, null);
    return null;
  }

  const script = scripts.join('\n') + '\n';
  sessionEnvScriptCache.set(sessionId, script);
  return script;
}

/**
 * 让下一次 `getSessionEnvScript` 重新读盘。传入 sessionId 只失效该会话；
 * 省略时清空全部——多会话进程里调用方几乎总是知道自己属于哪个会话，
 * 不传就等于把别的会话的缓存一起丢掉。
 *
 * 日本語（中国語コメントの訳）
 * 次回の `getSessionEnvScript` でディスクから読み直させる。sessionId を渡すとそのセッションだけを無効化し、
 * 省略すると全セッション分をクリアする。複数セッションのプロセスでは呼び出し側はほぼ必ず自分の
 * セッションを知っているので、渡さないと他セッションのキャッシュまで捨ててしまうことになる。
 */
export function invalidateSessionEnvCache(sessionId?: string): void {
  if (sessionId === undefined) {
    runLogger.debug('Invalidating session environment cache for all sessions');
    sessionEnvScriptCache.clear();
    return;
  }
  runLogger.debug(`Invalidating session environment cache: ${sessionId}`);
  sessionEnvScriptCache.delete(sessionId);
}

// 【補足】作業ディレクトリ変更時（hookEventHandler.ts の fireCwdChangedEvent()）に呼ばれ、
// cwdchanged/filechanged 由来の env ファイルだけを空にする。古い cwd 向けの設定（例: 別プロジェクトの venv）が
// 新しいディレクトリでも効き続けるのを防ぐ。setup/sessionstart 由来のものは残す。
export function clearCwdEnvFiles(sessionId: string): void {
  try {
    const dir = getSessionEnvDir(sessionId);
    let files: string[];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const f of files) {
      if (CWD_ENV_REGEX.test(f)) {
        try {
          fs.writeFileSync(path.join(dir, f), '');
        } catch {
          // ignore — best effort
          // 無視する（ベストエフォート）
        }
      }
    }
    invalidateSessionEnvCache(sessionId);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      runLogger.debug(`Failed to clear cwd env files: ${e}`);
    }
  }
}

export function cleanupSessionEnvDir(sessionId: string): void {
  // 缓存条目必须随目录一起走：Map 按 sessionId 累积，长命进程（daemon）里
  // 只增不减就是内存泄漏。
  // （中国語コメントの訳）キャッシュのエントリはディレクトリと一緒に削除しなければならない。Map は sessionId ごとに
  // 増えていくので、長時間動くプロセス（daemon）で増える一方だとメモリリークになる。
  // 【補足】セッション終了時に hookEventHandler.ts から呼ばれる。
  sessionEnvScriptCache.delete(sessionId);
  try {
    const dir = getSessionEnvDir(sessionId);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore — best effort
    // 無視する（ベストエフォート）
  }
}

// 【補足】更新日時が maxAgeMs（既定 7 日）より古いセッションディレクトリを削除する掃除処理。
// 異常終了などで残ったディレクトリを回収する。パッケージの index.ts から公開され、起動時などに呼ばれる【推測】。
// 戻り値: すべて成功（またはベースディレクトリが存在しない）なら true、一部でも失敗すれば false。
export function cleanupOldSessionEnvDirs(
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
): boolean {
  let succeeded = true;
  try {
    const baseDir = path.join(getConfigHomeDir(), SESSION_ENV_DIR);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (error) {
      return isNodeError(error) && error.code === 'ENOENT';
    }

    const cutoff = Date.now() - maxAgeMs;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(baseDir, entry.name);
      try {
        const stats = fs.statSync(dirPath);
        if (stats.mtimeMs < cutoff) {
          fs.rmSync(dirPath, { recursive: true, force: true });
        }
      } catch {
        succeeded = false;
      }
    }

    // Try to remove the base dir if empty
    // ベースディレクトリが空なら削除を試みる（rmdirSync は空でないと失敗する）
    try {
      fs.rmdirSync(baseDir);
    } catch {
      // ignore — not empty or other error
      // 無視する（空でない、またはその他のエラー）
    }
    return succeeded;
  } catch {
    return false;
  }
}

// 【補足】Array.sort 用の比較関数（Java の Comparator に相当）。イベント種別の優先度 → フック番号の数値順で並べる
// （文字列比較だと hook-10 が hook-2 より前に来てしまうため parseInt で数値比較する）。
function sortHookEnvFiles(a: string, b: string): number {
  const aMatch = a.match(HOOK_ENV_REGEX);
  const bMatch = b.match(HOOK_ENV_REGEX);
  const aType = aMatch?.[1] ?? '';
  const bType = bMatch?.[1] ?? '';
  if (aType !== bType) {
    return (
      (HOOK_ENV_PRIORITY[aType] ?? 99) - (HOOK_ENV_PRIORITY[bType] ?? 99)
    );
  }
  const aIndex = parseInt(aMatch?.[2] ?? '0', 10);
  const bIndex = parseInt(bMatch?.[2] ?? '0', 10);
  return aIndex - bIndex;
}
