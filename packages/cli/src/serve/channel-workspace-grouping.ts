/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import { resolveChannelCwd } from '../commands/channel/channel-cwd.js';
import type { WorkspaceRuntimeProvenance } from './managed-scratch-workspace.js';
import type { ServeChannelSelection } from './types.js';

// 【補足】このファイルの役割: `qwen serve` デーモンで `--channel` 指定されたチャネル
// （DingTalk/Telegram/Feishu 等の外部チャットボット連携）を、どの登録済みワークスペースが
// 所有するかで振り分ける（グルーピングする）純粋関数を提供する。
// 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts の
// resolveChannelWorkspaceGroupsAtListen() やチャネル再起動処理。
// resolveChannelOwnerCwd() は packages/cli/src/serve/channel-link-meta.ts からも使われる。
// 結果のグループ単位でチャネルワーカープロセス（channel-worker-supervisor.ts）が起動される。
// 設定読み込みは引数 loadChannelsConfig として注入され、ファイル I/O を持たない（テスト容易性のため）。

/**
 * A registered workspace runtime, reduced to the fields channel grouping needs.
 *
 * 日本語
 * 登録済みワークスペースランタイムを、チャネルのグルーピングに必要なフィールドだけに絞ったもの。
 */
export interface ChannelWorkspaceInput {
  /** Canonical workspace cwd (as registered on the daemon). （正規化済みのワークスペース cwd。デーモンに登録されたとおりの値） */
  readonly workspaceCwd: string;
  readonly primary: boolean;
  readonly trusted: boolean;
  readonly provenance?: WorkspaceRuntimeProvenance;
}

/** A channel selection scoped to a single owning workspace. （1 つの所有ワークスペースに限定されたチャネル選択） */
export interface ChannelWorkspaceGroup {
  readonly workspaceCwd: string;
  readonly selection: ServeChannelSelection;
}

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体は単なる文字列で
// コンパイル時にのみ値の範囲がチェックされる。
export type ChannelWorkspaceGroupingErrorCode =
  | 'channel_workspace_mismatch'
  | 'ambiguous_channel_workspace'
  | 'untrusted_workspace'
  | 'no_primary_workspace';

export interface ChannelWorkspaceGroupingError {
  readonly code: ChannelWorkspaceGroupingErrorCode;
  readonly message: string;
  readonly channel?: string;
}

/**
 * A per-channel resolution failure that `tolerant` downgraded to a skip
 * instead of failing the whole selection.
 *
 * 日本語
 * チャネル単位の解決失敗のうち、`tolerant` 指定により選択全体の失敗ではなく
 * 「スキップ」に格下げされたもの。
 */
export interface ChannelWorkspaceGroupingSkip
  extends ChannelWorkspaceGroupingError {
  readonly channel: string;
}

// 【補足】`ok` フィールドで判別する判別共用体（discriminated union）。
// `if (result.ok)` で分岐すると TypeScript が型を自動で絞り込み、groups / error に安全にアクセスできる。
// Java の Result 型を sealed interface で表現するのに近い。
export type ChannelWorkspaceGroupingResult =
  | {
      readonly ok: true;
      readonly groups: readonly ChannelWorkspaceGroup[];
      /** Present only when `tolerant` actually skipped a name. （`tolerant` により実際に名前がスキップされた場合のみ存在する） */
      readonly skipped?: readonly ChannelWorkspaceGroupingSkip[];
    }
  | { readonly ok: false; readonly error: ChannelWorkspaceGroupingError };

export interface ResolveChannelWorkspaceGroupsInput {
  readonly workspaces: readonly ChannelWorkspaceInput[];
  readonly selection: ServeChannelSelection;
  /**
   * Returns a workspace's merged channel config map (`settings.merged.channels`
   * style). Injected so the resolver stays pure and unit-testable.
   *
   * 日本語
   * ワークスペースのマージ済みチャネル設定マップ（`settings.merged.channels` 形式）を返す。
   * リゾルバを純粋関数かつ単体テスト可能に保つため、関数として注入される。
   */
  readonly loadChannelsConfig: (
    workspaceCwd: string,
  ) => Record<string, unknown>;
  /**
   * Maps a selected channel name to the workspace that asked for it, used only
   * to break an otherwise ambiguous ownership tie: when several workspaces own
   * the name, the hinted one wins instead of `ambiguous_channel_workspace`.
   * The hint only selects among owners the predicate already accepted, so it
   * can never hand a channel to a workspace that does not own it, and the
   * owner's trust check still applies afterwards.
   *
   * Callers must not register a hint for a name that more than one workspace
   * claims: a map can hold only one owner per name, so a silently overwritten
   * hint would pick a claimant arbitrarily. Drop the hint instead and let the
   * ambiguity surface.
   *
   * 日本語
   * 選択されたチャネル名を「それを要求したワークスペース」に対応付けるマップ。
   * 所有者が曖昧な場合のタイブレークにのみ使う: 複数のワークスペースがその名前を所有するとき、
   * `ambiguous_channel_workspace` にせずヒントされたワークスペースを採用する。
   * ヒントは判定条件をすでに満たした所有者の中から選ぶだけなので、所有していない
   * ワークスペースにチャネルを渡すことは決してなく、その後の信頼（trust）チェックも適用される。
   *
   * 呼び出し側は、複数のワークスペースが主張する名前にはヒントを登録してはならない:
   * Map は名前ごとに 1 つの所有者しか持てないため、黙って上書きされたヒントは
   * 主張者を恣意的に選んでしまう。その場合はヒントを外し、曖昧さをエラーとして表面化させること。
   */
  readonly preferredOwners?: ReadonlyMap<string, string>;
  /**
   * Names whose resolution failure must not fail the whole selection. A
   * tolerated name that cannot be resolved is dropped and reported in
   * `skipped`, leaving every other name grouped as usual. Names outside this
   * set stay fail-fast, which is what an explicit `--channel` selection needs.
   *
   * 日本語
   * 解決に失敗しても選択全体を失敗させてはならない名前の集合。許容された（tolerated）名前が
   * 解決できなければ除外されて `skipped` に報告され、他の名前は通常どおりグルーピングされる。
   * この集合に含まれない名前は即時失敗（fail-fast）のままで、これは明示的な
   * `--channel` 指定に必要な挙動である。
   * 【補足】`?:` はオプショナルプロパティ（undefined でもよい）。ReadonlySet/ReadonlyMap は
   * 変更系メソッドを持たない読み取り専用ビュー型（Java の Collections.unmodifiableSet に近いが、型レベルのみ）。
   */
  readonly tolerant?: ReadonlySet<string>;
}

/**
 * Resolve the workspace a channel's configured cwd belongs to. Relative paths
 * resolve against the owning workspace via `resolveChannelCwd`, then use the
 * worker-side `validateChannelWorkspaces` canonicalization so the serve-layer
 * grouping and the worker's own validation always agree.
 *
 * 日本語
 * チャネルに設定された cwd が属するワークスペースを解決する。相対パスは `resolveChannelCwd` で
 * 所有ワークスペースを基準に解決し、その後ワーカー側の `validateChannelWorkspaces` と同じ正規化
 * （canonicalization）を使うことで、serve 層のグルーピングとワーカー自身の検証結果が常に一致するようにする。
 * 【補足】canonicalizeWorkspace はシンボリックリンク解決等を行うため、パスにアクセスできないと例外を投げうる。
 */
export function resolveChannelOwnerCwd(
  rawCwd: string | undefined,
  workspaceCwd: string,
): string {
  return canonicalizeWorkspace(resolveChannelCwd(rawCwd, workspaceCwd));
}

// 【補足】チャネル設定エントリ（型不明の unknown）から `cwd` を安全に取り出す。
// 非オブジェクト・非文字列・空文字列はすべて undefined（＝ワークスペース自身を cwd とみなす）。
function rawChannelCwd(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const cwd = (entry as { cwd?: unknown }).cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
}

/**
 * Group a `--channel` selection by the registered workspace that owns each
 * channel. A channel belongs to workspace `W` iff its resolved cwd
 * (`explicit || W`) canonicalizes back to `W` — i.e. it would pass the
 * worker's `validateChannelWorkspaces` under `W`. Because `loadChannelsConfig`
 * reads merged settings (system + user + workspace scopes), a user/system-scope
 * channel with no `cwd` matches every workspace and is reported as ambiguous.
 *
 * `preferredOwners` breaks that ambiguity for a caller that knows which
 * workspace asked for the name — a workspace listing it in its own
 * `serve.channels` — and `tolerant` turns a single name's failure into a
 * `skipped` entry so one workspace's bad entry cannot strand every other
 * workspace's channels.
 *
 * `--channel all` stays primary-only in v1 to avoid implicit cross-workspace
 * process fan-out.
 *
 * 日本語
 * `--channel` の選択を、各チャネルを所有する登録済みワークスペースごとにグルーピングする。
 * チャネルがワークスペース `W` に属するのは、解決後の cwd（`explicit || W`）を正規化すると
 * `W` に戻る場合、かつその場合に限る — つまり `W` の下でワーカーの `validateChannelWorkspaces`
 * を通過する場合である。`loadChannelsConfig` はマージ済み設定（system + user + workspace スコープ）
 * を読むため、`cwd` を持たない user/system スコープのチャネルはすべてのワークスペースに一致し、
 * 曖昧（ambiguous）として報告される。
 *
 * `preferredOwners` は、どのワークスペースがその名前を要求したか（自身の `serve.channels` に
 * 列挙しているワークスペース）を知っている呼び出し側のためにその曖昧さを解消する。
 * `tolerant` は単一名の失敗を `skipped` エントリに変え、あるワークスペースの不正なエントリが
 * 他のワークスペースのチャネルすべてを道連れにしないようにする。
 *
 * `--channel all` は、暗黙のワークスペース横断のプロセス展開（fan-out）を避けるため、
 * v1 ではプライマリワークスペースのみを対象とする。
 *
 * 【補足】処理手順:
 * 1. live-conversation 由来（会話用に一時登録された）ワークスペースを除外し、プライマリを探す。
 * 2. mode === 'all' ならプライマリ 1 グループのみ返す（未信頼ならエラー）。
 * 3. 各ワークスペースの設定を 1 回ずつ読み込み、名前ごとに所有者候補を集める。
 * 4. 所有者 0 件 → mismatch、複数 → preferredOwners で解決できなければ ambiguous、
 *    未信頼 → untrusted。いずれも tolerant なら skipped に積んで続行、そうでなければ即エラー返却。
 * 5. ワークスペース cwd ごとに名前をまとめて groups として返す。
 */
export function resolveChannelWorkspaceGroups(
  input: ResolveChannelWorkspaceGroupsInput,
): ChannelWorkspaceGroupingResult {
  const { selection, loadChannelsConfig } = input;
  const workspaces = input.workspaces.filter(
    (workspace) => workspace.provenance !== 'live-conversation',
  );
  const primary = workspaces.find((workspace) => workspace.primary);
  if (!primary) {
    return {
      ok: false,
      error: {
        code: 'no_primary_workspace',
        message: 'No primary workspace is registered.',
      },
    };
  }

  if (selection.mode === 'all') {
    if (!primary.trusted) {
      return {
        ok: false,
        error: {
          code: 'untrusted_workspace',
          message: `Primary workspace "${primary.workspaceCwd}" is not trusted; cannot host channels.`,
        },
      };
    }
    return {
      ok: true,
      groups: [
        { workspaceCwd: primary.workspaceCwd, selection: { mode: 'all' } },
      ],
    };
  }

  // Load each workspace's merged channel config once, rather than once per
  // selected channel name.
  // 各ワークスペースのマージ済みチャネル設定は、選択されたチャネル名ごとではなく 1 回だけ読み込む。
  const channelsConfigByWorkspace = new Map<string, Record<string, unknown>>();
  for (const workspace of workspaces) {
    channelsConfigByWorkspace.set(
      workspace.workspaceCwd,
      loadChannelsConfig(workspace.workspaceCwd),
    );
  }

  const namesByWorkspace = new Map<string, string[]>();
  const skipped: ChannelWorkspaceGroupingSkip[] = [];
  const { preferredOwners, tolerant } = input;
  // A tolerated name is dropped with its diagnostic; every other name keeps
  // failing the whole selection.
  // 許容された名前は診断情報とともに除外される。それ以外の名前は引き続き選択全体を失敗させる。
  // 【補足】戻り値が undefined なら「スキップ済みなので続行」、値があれば「その結果を即 return せよ」の意味。
  const reject = (
    name: string,
    code: ChannelWorkspaceGroupingErrorCode,
    message: string,
  ): ChannelWorkspaceGroupingResult | undefined => {
    if (!tolerant?.has(name)) {
      return { ok: false, error: { code, channel: name, message } };
    }
    skipped.push({ code, channel: name, message });
    return undefined;
  };
  for (const name of selection.names) {
    const owners: ChannelWorkspaceInput[] = [];
    for (const workspace of workspaces) {
      const entry = (channelsConfigByWorkspace.get(workspace.workspaceCwd) ??
        {})[name];
      if (!entry || typeof entry !== 'object') continue;
      let ownerCwd: string;
      try {
        ownerCwd = resolveChannelOwnerCwd(
          rawChannelCwd(entry),
          workspace.workspaceCwd,
        );
      } catch {
        // A configured cwd that cannot be canonicalized (e.g. EACCES) cannot
        // own the channel; treat this workspace as a non-owner. If no
        // workspace matches, the channel falls through to the 0-owner
        // mismatch error below.
        // 正規化できない cwd 設定（例: EACCES）はチャネルを所有できないため、このワークスペースを
        // 非所有者として扱う。どのワークスペースも一致しなければ、チャネルは下の所有者 0 件の
        // mismatch エラーに落ちる。
        continue;
      }
      if (ownerCwd === workspace.workspaceCwd) {
        owners.push(workspace);
      }
    }

    if (owners.length === 0) {
      const rejected = reject(
        name,
        'channel_workspace_mismatch',
        `Channel "${name}" is not configured in any registered workspace, or its "cwd" points outside them.`,
      );
      if (rejected) return rejected;
      continue;
    }
    // 【補足】末尾の `!` は非 null アサーション（non-null assertion）。length > 0 を確認済みなので
    // undefined でないとコンパイラに伝えている（実行時チェックはない）。
    let owner = owners[0]!;
    if (owners.length > 1) {
      const preferred = preferredOwners?.get(name);
      const hinted =
        preferred === undefined
          ? undefined
          : owners.find((candidate) => candidate.workspaceCwd === preferred);
      if (!hinted) {
        const rejected = reject(
          name,
          'ambiguous_channel_workspace',
          `Channel "${name}" is configured in multiple registered workspaces (${owners
            .map((candidate) => candidate.workspaceCwd)
            .join(
              ', ',
            )}). Define it in one workspace's settings or set an explicit "cwd".`,
        );
        if (rejected) return rejected;
        continue;
      }
      owner = hinted;
    }
    if (!owner.trusted) {
      const rejected = reject(
        name,
        'untrusted_workspace',
        `Channel "${name}" targets untrusted workspace "${owner.workspaceCwd}".`,
      );
      if (rejected) return rejected;
      continue;
    }
    const names = namesByWorkspace.get(owner.workspaceCwd) ?? [];
    names.push(name);
    namesByWorkspace.set(owner.workspaceCwd, names);
  }

  return {
    ok: true,
    groups: [...namesByWorkspace.entries()].map(([workspaceCwd, names]) => ({
      workspaceCwd,
      selection: { mode: 'names', names },
    })),
    // Omitted when nothing was skipped so a caller that never passes
    // `tolerant` keeps seeing the exact result shape it saw before.
    // 何もスキップされなかった場合は省略し、`tolerant` を渡さない呼び出し側が従来と
    // まったく同じ結果の形を見続けられるようにする。
    // 【補足】条件付きスプレッド構文: 条件が偽なら空オブジェクトを展開し、プロパティ自体を付けない。
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}
