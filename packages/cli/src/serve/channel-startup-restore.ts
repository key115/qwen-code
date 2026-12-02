/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeLogText } from '@qwen-code/channel-base';
import { normalizeServeChannelSelection } from './channel-selection.js';
import type { ServeChannelSelection } from './types.js';

// 【補足】このファイルの役割: `qwen serve` デーモン起動時に、どのチャネル（Telegram・Slack 等の
// 外部メッセージングとの接続）を自動復元するかを、登録済みの全ワークスペースの設定
// `serve.channels` から決める純粋関数（副作用なし）を提供する。
// 主な呼び出し元: run-qwen-serve.ts（起動時の復元と、起動後にワークスペースが有効化された時の
// startupChannelsForWorkspace()）。結果の ownerHints / tolerantNames は
// channel-workspace-grouping.ts の resolveChannelWorkspaceGroups() でチャネルの所有ワークスペースを
// 決める際のヒント（preferredOwners / tolerant）として使われ、claimants は復元失敗を
// 要求元ワークスペースごとに記録する（channelRestoreFailures.record）際に使われる。
// 設定の読み込み自体は引数 loadStartupChannels として外から注入（依存性注入）されるため、
// ファイル I/O なしで単体テストできる。

/** A registered workspace that may contribute a startup channel selection. （起動時のチャネル選択に寄与し得る、登録済みワークスペース） */
export interface StartupChannelWorkspace {
  readonly workspaceCwd: string;
  readonly primary: boolean;
}

// 【補足】復元時に出す診断（警告）の種類。ユニオン型の各メンバーに JSDoc を付けている。
// 診断はエラーで中断する代わりに収集され、呼び出し元（run-qwen-serve.ts）がログへ出力する。
export type StartupChannelDiagnosticCode =
  /** The workspace's settings could not be read at all. （ワークスペースの設定自体を読み込めなかった） */
  | 'settings_unreadable'
  /** `serve.channels` is present but not a usable channel list. （`serve.channels` はあるが、使えるチャネル一覧の形ではない） */
  | 'invalid_setting'
  /** One entry of an otherwise usable list is unusable. （一覧自体は使えるが、その中の 1 要素が使えない） */
  | 'invalid_entry'
  /** `all` was selected outside the primary workspace, or alongside one. （プライマリ以外のワークスペースで `all` が指定された、またはプライマリの `all` と他の指定が併存した） */
  | 'all_is_primary_only'
  /** Several workspaces list the same channel name. （複数のワークスペースが同じチャネル名を指定している） */
  | 'claimed_by_multiple_workspaces';

export interface StartupChannelDiagnostic {
  readonly code: StartupChannelDiagnosticCode;
  readonly workspaceCwd: string;
  readonly message: string;
  readonly channel?: string;
}

// 【補足】resolveStartupChannelSelection() の戻り値。selection はデーモン全体で 1 つのフラットな
// チャネル選択（undefined は「復元するものなし」）。残りのフィールドは各名前の所有者解決用の付随情報。
export interface StartupChannelSelection {
  readonly selection: ServeChannelSelection | undefined;
  /**
   * Names a non-primary workspace asked for, mapped to that workspace, for
   * `resolveChannelWorkspaceGroups`'s `preferredOwners`. A name claimed by
   * more than one workspace is deliberately absent: the claim is itself
   * ambiguous, so ownership resolution decides it or reports it.
   *
   * 日本語
   * 非プライマリのワークスペースが要求したチャネル名 → そのワークスペース、の対応表。
   * `resolveChannelWorkspaceGroups` の `preferredOwners` に渡される。複数ワークスペースが
   * 要求した名前は意図的に含めない: 要求自体が曖昧なので、所有者の解決処理に判断させるか報告させる。
   */
  readonly ownerHints: ReadonlyMap<string, string>;
  /**
   * Names contributed by a non-primary workspace. Their grouping failure must
   * not strand the channels every other workspace asked for, so they are the
   * `tolerant` set. The primary workspace's own names keep failing the whole
   * restore, which is what a single-workspace daemon does today.
   *
   * 日本語
   * 非プライマリのワークスペースが寄与した名前の集合。これらのグルーピング失敗によって、
   * 他のワークスペースが要求したチャネルまで道連れにしてはならないので、「許容（tolerant）」集合とする。
   * プライマリワークスペース自身の名前は従来どおり失敗時に復元全体を失敗させる
   * （単一ワークスペースのデーモンが現在そうしているのと同じ挙動）。
   */
  readonly tolerantNames: ReadonlySet<string>;
  /**
   * Every workspace that listed each name, in registration order. A name the
   * restore has to drop is reported against each of them, since each asked
   * for it.
   *
   * 日本語
   * 各名前を指定したすべてのワークスペース（登録順）。復元時に落とさざるを得ない名前は、
   * それを要求した各ワークスペースすべてに対して報告される。
   */
  readonly claimants: ReadonlyMap<string, readonly string[]>;
  readonly diagnostics: readonly StartupChannelDiagnostic[];
}

export interface ResolveStartupChannelSelectionInput {
  /** Registered workspaces, primary first, in registration order. （登録済みワークスペース。プライマリが先頭、以降は登録順） */
  readonly workspaces: readonly StartupChannelWorkspace[];
  /**
   * Reads one workspace's `serve.channels` as stored, or `undefined` when it
   * sets none. Injected so this stays pure; it may throw, and a throw only
   * disqualifies that one workspace.
   *
   * 日本語
   * 1 つのワークスペースの `serve.channels` を保存されたまま読み込む関数。未設定なら `undefined` を返す。
   * この関数を純粋に保つために外から注入する。例外を投げてもよく、その場合はそのワークスペースだけが対象外になる。
   */
  readonly loadStartupChannels: (workspaceCwd: string) => unknown;
}

// 【補足】あるチャネル名を「どのワークスペースが要求したか」を表す内部用の型。
interface Claim {
  readonly workspaceCwd: string;
  readonly primary: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】チャネル名として使える文字列か: 空でない、前後に空白がない、
// ログ用サニタイズ（制御文字除去など）をかけても変化しない（= 危険な文字を含まない）。
function isUsableEntry(name: string): boolean {
  return (
    Boolean(name) &&
    name === name.trim() &&
    sanitizeLogText(name, name.length) === name
  );
}

/**
 * Build the boot-time channel selection from every registered workspace's own
 * `serve.channels`, rather than the primary workspace's alone.
 *
 * The daemon hosts one flat selection and resolves each name back to its
 * owning workspace, so this returns that flat list plus the attribution the
 * resolver needs: which workspace asked for a name, and which names may be
 * dropped rather than failing the whole restore.
 *
 * `all` stays a primary-workspace concept: the flat selection cannot express
 * "every channel in A plus two in B", so a primary `all` wins outright and an
 * `all` anywhere else is reported and ignored.
 *
 * 日本語
 * プライマリワークスペースだけでなく、登録済みの全ワークスペースそれぞれの `serve.channels` から
 * 起動時のチャネル選択を組み立てる。
 *
 * デーモンは 1 つのフラットな選択を持ち、各名前を所有ワークスペースへ解決し直す。そのため、この関数は
 * フラットな一覧に加えて、解決処理が必要とする帰属情報 — どのワークスペースがその名前を要求したか、
 * どの名前は復元全体を失敗させずに落としてよいか — を返す。
 *
 * `all` はプライマリワークスペースだけの概念のままとする: フラットな選択では
 * 「A の全チャネル + B の 2 つ」を表現できないので、プライマリの `all` はそれだけで勝ち、
 * それ以外の場所の `all` は報告して無視する。
 *
 * 【補足】処理手順:
 *   1. 各ワークスペースの設定を読み、読めない・形が不正なものは診断を積んでスキップ。
 *   2. 不正な要素を除いた上で normalizeServeChannelSelection() で正規化。
 *   3. `all` ならプライマリのみ記録、非プライマリは診断。名前指定なら claimsByName に要求者を追記
 *      （names には初出順で 1 回だけ追加）。
 *   4. プライマリが `all` なら、他の名前指定は捨てて `{ mode: 'all' }` を返す。
 *   5. そうでなければ、名前ごとに重複要求の診断、tolerantNames、ownerHints を作って返す。
 */
export function resolveStartupChannelSelection(
  input: ResolveStartupChannelSelectionInput,
): StartupChannelSelection {
  const diagnostics: StartupChannelDiagnostic[] = [];
  const claimsByName = new Map<string, Claim[]>();
  const names: string[] = [];
  let primaryAllWorkspace: string | undefined;

  // 【補足】手順 1〜3: ワークスペースを順に処理する。1 つのワークスペースの失敗は `continue` で
  // そのワークスペースだけを除外し、他のワークスペースの処理は続ける。
  for (const workspace of input.workspaces) {
    const workspaceCwd = workspace.workspaceCwd;
    let raw: unknown;
    try {
      raw = input.loadStartupChannels(workspaceCwd);
    } catch (error) {
      diagnostics.push({
        code: 'settings_unreadable',
        workspaceCwd,
        message: errorMessage(error),
      });
      continue;
    }
    if (raw === undefined) continue;
    if (
      !Array.isArray(raw) ||
      !raw.every((name): name is string => typeof name === 'string')
    ) {
      diagnostics.push({
        code: 'invalid_setting',
        workspaceCwd,
        message: 'serve.channels must be a string array.',
      });
      continue;
    }
    const entries = raw.filter((name, index) => {
      if (isUsableEntry(name)) return true;
      diagnostics.push({
        code: 'invalid_entry',
        workspaceCwd,
        // Keep the operator-facing wording the single-workspace restore has
        // always logged; the workspace it came from is a log field.
        // 単一ワークスペース時代の復元が出してきた運用者向けの文言をそのまま維持する。
        // どのワークスペース由来かはログのフィールドとして別に出る。
        message: `ignored invalid workspace serve.channels entry at index ${index}`,
      });
      return false;
    });

    let selection: ServeChannelSelection | undefined;
    try {
      selection = normalizeServeChannelSelection(entries, 'serve.channels');
    } catch (error) {
      diagnostics.push({
        code: 'invalid_setting',
        workspaceCwd,
        message: errorMessage(error),
      });
      continue;
    }
    if (!selection) continue;
    if (selection.mode === 'all') {
      if (workspace.primary) {
        primaryAllWorkspace = workspaceCwd;
        continue;
      }
      diagnostics.push({
        code: 'all_is_primary_only',
        workspaceCwd,
        message: `serve.channels selection "all" is primary-workspace only; workspace "${workspaceCwd}" was not restored.`,
      });
      continue;
    }
    for (const name of selection.names) {
      const claims = claimsByName.get(name);
      if (claims) {
        claims.push({ workspaceCwd, primary: workspace.primary });
        continue;
      }
      claimsByName.set(name, [{ workspaceCwd, primary: workspace.primary }]);
      names.push(name);
    }
  }

  // 【補足】手順 4: プライマリの `all` が最優先。他ワークスペースの名前指定は復元されない旨を診断に残す。
  if (primaryAllWorkspace !== undefined) {
    if (names.length > 0) {
      diagnostics.push({
        code: 'all_is_primary_only',
        workspaceCwd: primaryAllWorkspace,
        message: `serve.channels selection "all" is primary-workspace only; channels listed by other workspaces were not restored: ${names.join(
          ', ',
        )}.`,
      });
    }
    return {
      selection: { mode: 'all' },
      ownerHints: new Map(),
      tolerantNames: new Set(),
      claimants: new Map(),
      diagnostics,
    };
  }

  const ownerHints = new Map<string, string>();
  const tolerantNames = new Set<string>();
  for (const [name, claims] of claimsByName) {
    if (claims.length > 1) {
      diagnostics.push({
        code: 'claimed_by_multiple_workspaces',
        workspaceCwd: claims[0]!.workspaceCwd,
        channel: name,
        message: `Channel "${name}" is listed in the serve.channels of several workspaces (${claims
          .map((claim) => claim.workspaceCwd)
          .join(', ')}); its owner is resolved from the channel config alone.`,
      });
    }
    // Only a name no primary claim covers is droppable. A name the primary
    // listed keeps the existing fail-fast behavior even when another workspace
    // lists it too, so copying `serve.channels` into a second workspace cannot
    // quietly turn the primary's own restore into a skip.
    // 落としてよい（droppable）のは、プライマリの要求が含まれない名前だけ。プライマリが指定した名前は、
    // 他のワークスペースも指定していても従来の即時失敗（fail-fast）の挙動を保つ。こうすれば、
    // `serve.channels` を 2 つ目のワークスペースへコピーしただけで、プライマリ自身の復元が
    // 黙ってスキップ扱いに変わってしまうことがない。
    if (claims.every((claim) => !claim.primary)) tolerantNames.add(name);
    if (claims.length === 1 && !claims[0]!.primary) {
      ownerHints.set(name, claims[0]!.workspaceCwd);
    }
  }

  // 【補足】claimants は Map<string, Claim[]> を Map<string, string[]>（ワークスペースパスのみ）に変換して返す。
  // `[...claimsByName]` は Map をスプレッド構文で [key, value] 配列の配列にしている。
  return {
    selection: names.length > 0 ? { mode: 'names', names } : undefined,
    ownerHints,
    tolerantNames,
    claimants: new Map(
      [...claimsByName].map(([name, claims]) => [
        name,
        claims.map((claim) => claim.workspaceCwd),
      ]),
    ),
    diagnostics,
  };
}
