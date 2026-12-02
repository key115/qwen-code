/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * チームファイルの作成、読み取り、更新、削除、名前の正規化、色の割り当て、後片付けを扱います。
 * ファイル操作の対象は ~/.qwen/teams/{team-name}/config.json です。可能な関数は副作用を持たせず、副作用を伴う入出力関数は分けて定義します。
 * @fileoverview Team file CRUD, name sanitization, color management,
 * and cleanup utilities.
 *
 * All file operations target `~/.qwen/teams/{team-name}/config.json`.
 * Functions are pure where possible; side-effectful I/O functions are
 * clearly separated.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '../../config/storage.js';
import { isNodeError } from '../../utils/errors.js';
import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import { isPidAlive } from '../../utils/process-liveness.js';
import type { TeamFile, TeamMember } from './types.js';
import {
  TEAMS_DIR,
  TEAM_CONFIG_FILENAME,
  TEAMMATE_COLORS,
  INBOXES_DIR,
  TASKS_DIR,
  LEADER_NAME,
} from './types.js';

// ─── Path helpers ───────────────────────────────────────────
//
// 日本語
// パスの補助処理

/**
 * Absolute path to the teams root directory.
 * `~/.qwen/teams/`
 *
 * 日本語
 * チーム全体のルートディレクトリへの絶対パスです。~/.qwen/teams/ です。
 */
export function getTeamsRootDir(): string {
  return path.join(Storage.getGlobalQwenDir(), TEAMS_DIR);
}

/**
 * Absolute path to a specific team's directory.
 * `~/.qwen/teams/{teamName}/`
 *
 * 日本語
 * 特定のチームのディレクトリへの絶対パスです。~/.qwen/teams/{teamName}/ です。
 */
export function getTeamDir(teamName: string): string {
  return path.join(getTeamsRootDir(), teamName);
}

/**
 * Absolute path to a team's config file.
 * `~/.qwen/teams/{teamName}/config.json`
 *
 * 日本語
 * チームの設定ファイルへの絶対パスです。~/.qwen/teams/{teamName}/config.json です。
 */
export function getTeamFilePath(teamName: string): string {
  return path.join(getTeamDir(teamName), TEAM_CONFIG_FILENAME);
}

/**
 * Absolute path to a team's inboxes directory.
 * `~/.qwen/teams/{teamName}/inboxes/`
 *
 * 日本語
 * チームの受信箱ディレクトリへの絶対パスです。~/.qwen/teams/{teamName}/inboxes/ です。
 */
export function getInboxesDir(teamName: string): string {
  return path.join(getTeamDir(teamName), INBOXES_DIR);
}

/**
 * Absolute path to the tasks directory for a team.
 * `~/.qwen/tasks/{teamName}/`
 *
 * 日本語
 * チームのタスクディレクトリへの絶対パスです。~/.qwen/tasks/{teamName}/ です。
 */
export function getTasksDir(teamName: string): string {
  return path.join(Storage.getGlobalQwenDir(), TASKS_DIR, teamName);
}

// ─── Name helpers ───────────────────────────────────────────
//
// 日本語
// 名前の補助処理

/**
 * Sanitize a team or agent name for use as a directory/file name.
 * Lowercases, replaces non-alphanumeric (except hyphens) with
 * hyphens, collapses consecutive hyphens, and trims leading/
 * trailing hyphens.
 *
 * 日本語
 * チーム名またはエージェント名を、ディレクトリ名やファイル名に使えるように正規化します。小文字にし、英数字とハイフン以外はハイフンに置き換え、連続したハイフンを一つにして、両端のハイフンを除きます。
 */
export function sanitizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Format an agent ID from a name and team name.
 * Convention: "name@teamName".
 *
 * 日本語
 * 名前とチーム名からエージェント ID を組み立てます。形式は name@teamName です。
 */
export function formatAgentId(name: string, teamName: string): string {
  return `${sanitizeName(name)}@${sanitizeName(teamName)}`;
}

/**
 * Validate and return a sanitized teammate name. Throws if the
 * name is empty, reserved, or collides with an existing member —
 * the caller (Agent tool) requires `name` to be explicit, so a
 * collision is a model error worth surfacing rather than auto-
 * suffixing silently into a teammate the model didn't ask for.
 *
 * 日本語
 * チームメンバー名を正規化して検証し、返します。名前が空、予約済み、または既存メンバーと重複する場合は例外を投げます。呼び出し元の Agent ツールでは name を明示する必要があります。衝突時に自動で接尾辞を付け、モデルが求めなかった名前で登録せず、入力の誤りとして通知します。
 */
export function generateUniqueTeammateName(
  baseName: string,
  existingMembers: readonly TeamMember[],
): string {
  const sanitized = sanitizeName(baseName);

  // Empty names are unaddressable (send_message treats blank "to"
  // as missing), and "leader" is reserved for the leader inbox in
  // TeamManager.sendMessage — a teammate with that name would be
  // shadowed and unreachable.
  //
  // 日本語
  // 空の名前にはメッセージを送れません。send_message は空の to を宛先なしと扱います。
  // leader は TeamManager.sendMessage がリーダーの受信箱用に予約しています。
  // メンバーを同じ名前にすると、リーダーが優先され、
  // そのメンバーにはメッセージが届きません。
  if (!sanitized) {
    throw new Error(
      `Teammate name "${baseName}" sanitizes to an empty string. ` +
        `Choose a name with at least one alphanumeric character.`,
    );
  }
  if (sanitized === LEADER_NAME) {
    throw new Error(
      `"${LEADER_NAME}" is reserved for the team leader. ` +
        `Choose a different teammate name.`,
    );
  }

  const existingNames = new Set(existingMembers.map((m) => m.name));
  if (existingNames.has(sanitized)) {
    // Listing the existing names so the model can pick a non-
    // colliding one on the retry without another round-trip.
    //
    // 日本語
    // 次の試行でモデルがほかの問い合わせをせず、重複しない名前を選べるよう、
    // 既存の名前を一覧で示します。
    const existingList = [...existingNames].join(', ') || '<none>';
    throw new Error(
      `A teammate named "${sanitized}" already exists in this team ` +
        `(existing: ${existingList}). Choose a different name.`,
    );
  }

  return sanitized;
}

// ─── Color management ───────────────────────────────────────
//
// 日本語
// 色の管理

/**
 * Assign the next available color to a teammate.
 * Picks the first color from TEAMMATE_COLORS not already used
 * by an existing member. Wraps around if all colors are taken.
 *
 * 日本語
 * チームメンバーに、次に使える色を割り当てます。TEAMMATE_COLORS の先頭から、既存メンバーが使っていない色を選びます。全ての色が使用中なら先頭に戻ります。
 */
export function assignTeammateColor(
  existingMembers: readonly TeamMember[],
): string {
  const usedColors = new Set(
    existingMembers
      .map((m) => m.color)
      .filter((c): c is string => c !== undefined),
  );

  for (const color of TEAMMATE_COLORS) {
    if (!usedColors.has(color)) {
      return color;
    }
  }

  // All colors taken — wrap around based on member count.
  //
  // 日本語
  // 全色が使用中なので、メンバー数に応じて一巡して割り当てます。
  return TEAMMATE_COLORS[existingMembers.length % TEAMMATE_COLORS.length]!;
}

/**
 * Clear all teammate colors from a team file's members.
 * Returns a new members array (does not mutate).
 *
 * 日本語
 * チームファイルにある全メンバーの色を消去します。元の配列は変更せず、新しいメンバー配列を返します。
 */
export function clearTeammateColors(
  members: readonly TeamMember[],
): TeamMember[] {
  return members.map((m) => {
    const { color: _, ...rest } = m;
    return rest as TeamMember;
  });
}

// ─── Member helpers ─────────────────────────────────────────
//
// 日本語
// メンバーの補助処理

/**
 * Set a member's `isActive` flag.
 * Returns a new members array (does not mutate).
 *
 * 日本語
 * メンバーの isActive フラグを設定します。元の配列は変更せず、新しいメンバー配列を返します。
 */
export function setMemberActive(
  members: readonly TeamMember[],
  agentId: string,
  isActive: boolean,
): TeamMember[] {
  return members.map((m) => (m.agentId === agentId ? { ...m, isActive } : m));
}

/**
 * Find a member by agent ID.
 *
 * 日本語
 * エージェント ID でメンバーを探します。
 */
export function findMemberById(
  members: readonly TeamMember[],
  agentId: string,
): TeamMember | undefined {
  return members.find((m) => m.agentId === agentId);
}

/**
 * Find a member by name. Stored member names are already sanitized
 * (see {@link sanitizeName}), so the lookup name is sanitized too —
 * `"QA Tester"` matches the stored `"qa-tester"`.
 *
 * 日本語
 * 名前でメンバーを探します。保存したメンバー名は sanitizeName で正規化しているため、検索名も正規化します。「QA Tester」で検索しても、保存値の qa-tester に一致します。
 */
export function findMemberByName(
  members: readonly TeamMember[],
  name: string,
): TeamMember | undefined {
  const sanitized = sanitizeName(name);
  return members.find((m) => m.name === sanitized);
}

/**
 * Classify a teammate's free-text reply to a shutdown request.
 *
 * The leader asks the teammate to reply with `shutdown_approved` or
 * `shutdown_rejected: <reason>`. A compliant reply leads with the
 * token, so match only at the start (after leading whitespace) — never
 * anywhere in the body. That anchoring is what stops a teammate that
 * merely *mentions* the token mid-report (e.g. while reviewing
 * shutdown-related code) from being read as an approval and aborted,
 * while still accepting the verbose `shutdown_approved, work finished`
 * form that an exact-string match would miss.
 *
 * Returns the structured response type, or undefined when the reply is
 * not a shutdown response.
 *
 * 日本語
 * 終了要求にチームメンバーが自由文で返した応答を分類します。
 * リーダーは shutdown_approved または shutdown_rejected: <reason> で応答するよう求めます。規定の応答では先頭の空白に続いてトークンがあるため、その位置だけで照合します。これにより、終了関連のコードをレビューした報告など、本文中の言及を承認と誤認して中断する事態を防ぎます。一方、完全一致では見落とす shutdown_approved, work finished のような追記付きの応答も受理します。
 * 構造化された応答の種類を返し、終了要求への応答に当たらなければ undefined を返します。
 */
export function classifyShutdownResponse(
  message: string,
): 'shutdown_approved' | 'shutdown_rejected' | undefined {
  const trimmed = message.trimStart();
  if (/^shutdown_approved\b/i.test(trimmed)) return 'shutdown_approved';
  if (/^shutdown_rejected\b/i.test(trimmed)) return 'shutdown_rejected';
  return undefined;
}

// ─── File I/O ───────────────────────────────────────────────
//
// 日本語
// ファイル入出力

/**
 * Read a team file from disk.
 * Returns undefined if the file does not exist.
 *
 * 日本語
 * ディスクからチームファイルを読みます。ファイルがなければ undefined です。
 */
export async function readTeamFile(
  teamName: string,
): Promise<TeamFile | undefined> {
  const filePath = getTeamFilePath(teamName);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as TeamFile;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

/**
 * Write a team file to disk. Creates parent directories if needed.
 *
 * Used for updates after the team exists. For initial creation,
 * prefer `createTeamFile` which refuses to clobber an existing
 * file (cross-session safety).
 *
 * 日本語
 * チームファイルをディスクに書き込み、必要なら親ディレクトリを作ります。
 * すでに存在するチームの更新に使います。最初の作成では、他のセッションが所有する既存ファイルを上書きしない createTeamFile を使ってください。
 */
export async function writeTeamFile(
  teamName: string,
  teamFile: TeamFile,
): Promise<void> {
  const filePath = getTeamFilePath(teamName);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteJSON(filePath, teamFile);
}

/**
 * Atomically create a team file. Throws ENOENT-equivalent
 * `EEXIST` if a different qwen-code session already owns the
 * team name — `team_create`'s in-process guard only checks the
 * current Config, so without this two sessions opening the same
 * team name would silently clobber each other's state.
 *
 * 日本語
 * チームファイルをアトミックに作成します。別の qwen-code のセッションがそのチーム名をすでに所有していれば、EEXIST を投げます。team_create のプロセス内の判定が参照するのは現在の Config だけなので、この処理で別セッションの状態を上書きしないようにします。
 */
export async function createTeamFile(
  teamName: string,
  teamFile: TeamFile,
): Promise<void> {
  const filePath = getTeamFilePath(teamName);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(teamFile, null, 2) + '\n', {
    encoding: 'utf-8',
    flag: 'wx',
  });
}

/**
 * Reclaim a stale team so its name can be reused.
 *
 * Nothing deletes team dirs on normal session exit (only an explicit
 * `team_delete` does), so `team_create`'s `wx`-exclusive create would
 * otherwise wedge the name forever after a Ctrl+C, a completed
 * headless run, or a crash. A team is stale when its recorded
 * `leadPid` is no longer running — or IS this process (the caller can
 * only be creating a new team because it no longer has a manager for
 * the old one). Returns true after deleting the stale team's dirs.
 *
 * Conservative on ambiguity: an unreadable/corrupt team file or a
 * pre-`leadPid` file can't prove its owner is gone, so it is left
 * for manual recovery. Likewise when the config changes between the
 * staleness check and the delete — that change means another creator
 * already reclaimed the name and created a new live generation, which
 * a by-name delete would destroy (#10209).
 *
 * 日本語
 * 古いチームを引き取って名前を再利用できるようにします。
 * 正常なセッション終了だけではチームのディレクトリは消えず、明示的な team_delete が必要です。引き取りがなければ、Ctrl+C、ヘッドレス実行の完了、クラッシュの後に team_create の wx による排他的な作成が名前を使えないままにします。保存済みの leadPid が稼働していない場合か、現在のプロセス自身の場合は古いチームとみなします。後者では、現在のプロセスが以前のマネージャーをもう保持していないため、新規チームを作ろうとしています。古いチームのディレクトリを削除したら true を返します。
 * 判断に十分な証拠がなければ削除しません。設定が読み取り不能、破損、または leadPid 導入前の形式なら、所有プロセスの終了を確かめられないので手動復旧用に残します。検査後に設定が変わった場合も、現在のチームが検査したものと同じであると確認できないため、削除しません（#10209）。
 */
export async function tryReclaimStaleTeam(teamName: string): Promise<boolean> {
  const configPath = getTeamFilePath(teamName);
  let inspectedRaw: string;
  try {
    inspectedRaw = await fs.readFile(configPath, 'utf-8');
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      // config.json vanished between the caller's EEXIST and this read —
      // a concurrent team_delete finished the job. The dirs may still
      // hold leftovers; clear them so the retried create starts clean.
      //
      // 日本語
      // 呼び出し元で EEXIST が発生してから、この読み取りまでの間に config.json がなくなりました。
      // 同時に動いた team_delete が処理を終えたためです。
      // ディレクトリに残りがあれば片付け、再作成時に古いデータを持ち越さないようにします。
      await deleteTeamDirs(teamName);
      return true;
    }
    return false;
  }
  let existing: TeamFile;
  try {
    const parsed: unknown = JSON.parse(inspectedRaw);
    // A config containing the literal `null` (or any other non-object
    // JSON value) parses successfully but proves nothing about the
    // owner — treat it like a corrupt file and leave the dirs for
    // manual recovery.
    //
    // 日本語
    // リテラル null など、オブジェクトではない JSON 値だけを含む設定は、
    // 正常に解析できても、所有プロセスについて何も確認できません。
    // 壊れた設定と同じ扱いにし、ディレクトリは
    // 手動復旧用に残します。
    if (parsed === null || typeof parsed !== 'object') {
      return false;
    }
    existing = parsed as TeamFile;
  } catch {
    return false;
  }
  if (typeof existing.leadPid !== 'number' || existing.leadPid <= 0) {
    return false;
  }
  if (existing.leadPid !== process.pid && isPidAlive(existing.leadPid)) {
    return false;
  }
  // Generation safety (#10209): the delete below targets the team NAME,
  // not the generation inspected above. Two concurrent creators can
  // read the same stale config and both pass the liveness check; if
  // one of them reclaims the name and creates a new team before this
  // delete runs, a by-name delete would destroy that newer live
  // generation. Only proceed when the on-disk config is still
  // byte-identical to the stale generation this reclaim inspected —
  // otherwise the name now belongs to a newer generation, and the
  // caller's retried create will fail with EEXIST against it.
  //
  // 日本語
  // #10209。チーム名の再利用時に、検査したチームと削除対象が一致することを確認します。
  // ディスク上の設定が、引き取り処理による検査時の設定と
  // バイト単位で一致する場合だけ削除を進めます。
  // 変わっていれば新しいチームがその名前を使っているため、
  // 呼び出し元が作成を試し直すと EEXIST になります。
  try {
    const currentRaw = await fs.readFile(configPath, 'utf-8');
    if (currentRaw !== inspectedRaw) {
      return false;
    }
  } catch {
    // The config vanished or became unreadable after the inspection —
    // ambiguous, and a by-name delete could hit a generation this
    // reclaim never inspected.
    //
    // 日本語
    // 検査後に設定が消えたか、読み取れなくなりました。
    // 検査したチームと同じものか判断できず、
    // 未確認のチームを削除しないよう引き取りを止めます。
    return false;
  }
  await deleteTeamDirs(teamName);
  return true;
}

/**
 * Delete an entire team directory and its associated task
 * directory. Missing directories are silently ignored because
 * fs.rm is called with { force: true }.
 * Throws on real filesystem failures (EACCES, EIO, etc.).
 * When both removals fail, throws an AggregateError covering both.
 *
 * 日本語
 * チームのディレクトリ全体と、対応するタスクディレクトリを削除します。fs.rm を { force: true } で呼ぶため、存在しないディレクトリは無視します。EACCES や EIO など、実際のファイルシステムのエラーは例外として投げます。両方の削除に失敗したら、二件を含む AggregateError を投げます。
 */
export async function deleteTeamDirs(teamName: string): Promise<void> {
  const teamDir = getTeamDir(teamName);
  const tasksDir = getTasksDir(teamName);

  const results = await Promise.allSettled([
    fs.rm(teamDir, { recursive: true, force: true }),
    fs.rm(tasksDir, { recursive: true, force: true }),
  ]);

  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason);

  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    // Fold member messages into the wrapper message: serializers that
    // only read `.stack`/`.message` (e.g. debugLogger) would otherwise
    // drop the per-directory errno/path detail of `.errors`.
    //
    // 日本語
    // 各エラーのメッセージを、外側のエラーメッセージに含めます。
    // debugLogger など、.stack や .message だけを読むシリアライザーでは、
    // そうしないと .errors にあるディレクトリごとの errno とパスの情報が失われます。
    throw new AggregateError(
      errors,
      `Failed to delete team directories for "${teamName}": ${errors
        .map((e) => (e instanceof Error ? e.message : String(e)))
        .join('; ')}`,
    );
  }
}

/**
 * List all team names (directory names under ~/.qwen/teams/).
 * Returns an empty array if the teams directory doesn't exist.
 *
 * 日本語
 * ~/.qwen/teams/ の下にあるディレクトリ名を、チーム名の一覧として返します。チームのディレクトリがなければ空の配列です。
 */
export async function listTeamNames(): Promise<string[]> {
  const teamsRoot = getTeamsRootDir();
  try {
    const entries = await fs.readdir(teamsRoot, {
      withFileTypes: true,
    });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}
