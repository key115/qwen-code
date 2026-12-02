/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The saved Hosted Workspace tool profiles. Creation, load and Workspace
// recovery all read this one vocabulary, so a new profile cannot be
// persisted by one and refused by another.
//
// 日本語
// 保存される Hosted Workspace のツールプロファイル。作成・ロード・Workspace リカバリーのすべてが
// この 1 つの語彙を読むため、ある経路では永続化されたプロファイルが別の経路では拒否される、
// ということが起こらない。
//
// 【補足】このファイルの役割: 「ツールプロファイル」とは、Hosted セッションがモデルに宣言する
// ツール群（ファイル操作のみ／Shell あり／読み取り専用／チームリーダー等）の版付き識別子
// （例: 'hosted-workspace-files/3'）。文字列定数と、プロファイルを分類する判定関数群をまとめている。
// 文字列は永続化されるため、既存の値の意味は変えず、機能追加時は新しい版（/2, /3 …）を足していく。
// 主な利用元: hosted-workspace-tool-turn.ts（どのツールを宣言するかの判定）、
// hosted-harness-session/session-open.ts（セッション作成・ロード時の受理判定）、
// workspace-recovery-session.ts（Workspace リカバリー時の判定）、
// hosted-harness-session/lifecycle-routes.ts・configuration-routes.ts。

export const HOSTED_WORKSPACE_FILE_PROFILE = 'hosted-workspace-files/1';
// 【補足】external 系は、登録済みの外部ストレージ上でワーカー 1 つが動くプロファイル
// （isHostedWorkspaceExternalProfile() を参照）。
export const HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE =
  'hosted-workspace-external-files/1';
// #15512 slice C: registered external storage plus foreground Shell. Its own
// profile and capability, never a reinterpretation of the files placement:
// the Shell capture must be drained before that storage can be released.
// #15512 slice C: 登録済み外部ストレージ + フォアグラウンド Shell。files 配置の再解釈ではなく、
// 独自のプロファイル・機能として扱う。そのストレージを解放する前に Shell の出力キャプチャを
// 吐き出し切る（drain）必要があるため。
export const HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE =
  'hosted-workspace-external-shell/1';
export const HOSTED_WORKSPACE_SHELL_PROFILE = 'hosted-workspace-shell/1';
export const HOSTED_WORKSPACE_FILE_PROFILE_V2 = 'hosted-workspace-files/2';
// #15076: `files/3` adds `todo_write` to its `/2` counterpart.
// #15076: `files/3` は `/2` に `todo_write` を追加したもの。
export const HOSTED_WORKSPACE_FILE_PROFILE_V3 = 'hosted-workspace-files/3';
// Self-paced /loop: `shell/3` adds `loop_wakeup` and the cron union to its
// `/1` counterpart. `shell/2` was retired by the unified Shell lifecycle
// (#15330) and is deliberately not reused, so the persisted vocabulary stays
// unambiguous.
//
// 日本語
// 自己ペースの /loop: `shell/3` は `/1` に `loop_wakeup` と cron 系のユニオンを追加したもの。
// `shell/2` は統一 Shell ライフサイクル（#15330）で廃止され、永続化される語彙が曖昧にならないよう
// 意図的に再利用しない。
export const HOSTED_WORKSPACE_SHELL_PROFILE_V3 = 'hosted-workspace-shell/3';
// Fixed-interval /loop: the cron trio (cron_create plus the union
// cron_list/cron_delete) ships on the next revisions. shell/4 inherits
// loop_wakeup from shell/3; files/4 and team-lead/2 declare the cron trio
// without loop_wakeup. shell/2 stays retired (#15330).
//
// 日本語
// 固定間隔の /loop: cron の 3 点セット（cron_create と、ユニオンの cron_list/cron_delete）は次の版で
// 提供される。shell/4 は shell/3 から loop_wakeup を引き継ぎ、files/4 と team-lead/2 は loop_wakeup なしで
// cron の 3 点セットを宣言する。shell/2 は引き続き廃止のまま（#15330）。
export const HOSTED_WORKSPACE_FILE_PROFILE_V4 = 'hosted-workspace-files/4';
export const HOSTED_WORKSPACE_SHELL_PROFILE_V4 = 'hosted-workspace-shell/4';
export const HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2 =
  'hosted-workspace-team-lead/2';
export const HOSTED_WORKSPACE_TEAM_LEAD_PROFILE =
  'hosted-workspace-team-lead/1';
// #13753 I3: a snapshot child's profile, `read_file` and `glob` only. The
// control plane gives it to a child bound to a read-only snapshot copy, so
// nothing the child declares writes.
// #13753 I3: スナップショット子セッションのプロファイルで、`read_file` と `glob` のみ。コントロール
// プレーンは読み取り専用スナップショットのコピーに紐付いた子にこれを与えるため、その子が宣言する
// ツールは何も書き込まない。
export const HOSTED_WORKSPACE_READ_PROFILE = 'hosted-workspace-read/1';

// 【補足】`typeof 定数` を `|` でつないだ文字列リテラルのユニオン型。Java の enum に近いが、
// 実体はただの文字列で、上記 12 個の値だけを許す型になる（定数が `const` なのでリテラル型に推論される）。
export type HostedWorkspaceToolProfile =
  | typeof HOSTED_WORKSPACE_FILE_PROFILE
  | typeof HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE
  | typeof HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE
  | typeof HOSTED_WORKSPACE_SHELL_PROFILE
  | typeof HOSTED_WORKSPACE_FILE_PROFILE_V2
  | typeof HOSTED_WORKSPACE_FILE_PROFILE_V3
  | typeof HOSTED_WORKSPACE_SHELL_PROFILE_V3
  | typeof HOSTED_WORKSPACE_FILE_PROFILE_V4
  | typeof HOSTED_WORKSPACE_SHELL_PROFILE_V4
  | typeof HOSTED_WORKSPACE_TEAM_LEAD_PROFILE
  | typeof HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2
  | typeof HOSTED_WORKSPACE_READ_PROFILE;

// 【補足】既知のプロファイル文字列かどうかを判定する型ガード。戻り値型 `profile is ...` により、
// true を返した分岐では TypeScript が profile を HostedWorkspaceToolProfile 型として扱う
// （Java の instanceof 後の自動キャストに近い）。永続化データやリクエストの検証に使われる。
export function isHostedWorkspaceProfile(
  profile: unknown,
): profile is HostedWorkspaceToolProfile {
  return (
    profile === HOSTED_WORKSPACE_FILE_PROFILE ||
    profile === HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE ||
    profile === HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE ||
    profile === HOSTED_WORKSPACE_FILE_PROFILE_V2 ||
    profile === HOSTED_WORKSPACE_FILE_PROFILE_V3 ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V3 ||
    profile === HOSTED_WORKSPACE_FILE_PROFILE_V4 ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V4 ||
    profile === HOSTED_WORKSPACE_TEAM_LEAD_PROFILE ||
    profile === HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2 ||
    profile === HOSTED_WORKSPACE_READ_PROFILE
  );
}

// 【補足】ローカル Shell レーン（バックグラウンドプロセスやモニターを含む Shell 実行）を使う
// プロファイルか。public Shell の各版に加え、内部用の team-lead も含む。external-shell は含まない
// （下の isHostedWorkspaceExternalShellProfile() の説明を参照）。
export function isHostedWorkspaceShellProfile(profile: unknown): boolean {
  return (
    profile === HOSTED_WORKSPACE_SHELL_PROFILE ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V3 ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V4 ||
    profile === HOSTED_WORKSPACE_TEAM_LEAD_PROFILE ||
    profile === HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2
  );
}

/**
 * The external foreground-Shell placement. Deliberately absent from
 * isHostedWorkspaceShellProfile: that predicate selects the local Shell lane
 * with its background processes and monitors, neither of which this
 * single-worker drain can prove.
 *
 * 日本語
 * 外部ストレージ上のフォアグラウンド Shell 配置。isHostedWorkspaceShellProfile からは意図的に
 * 除外している。そちらの判定はバックグラウンドプロセスとモニターを伴うローカル Shell レーンを
 * 選ぶものであり、この単一ワーカーの drain ではどちらも（完了を）保証できないため。
 */
export function isHostedWorkspaceExternalShellProfile(
  profile: unknown,
): profile is string {
  return profile === HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE;
}

/** Either external placement: registered storage, one worker per Session. （外部配置のどちらか: 登録済みストレージ上で、セッションごとにワーカー 1 つ） */
export function isHostedWorkspaceExternalProfile(profile: unknown): boolean {
  return (
    profile === HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE ||
    isHostedWorkspaceExternalShellProfile(profile)
  );
}

/**
 * The public Shell revisions, mirroring the control plane's
 * WorkspaceToolProfiles.isPublicShell: shell/1 and shell/3, but not the
 * internal team-lead profile. Routes that admit a public Shell use this so a
 * new revision is admitted in one place; the retired shell/2 stays refused.
 *
 * 日本語
 * 公開 Shell の版。コントロールプレーンの WorkspaceToolProfiles.isPublicShell を鏡写しにしたもので、
 * shell/1 と shell/3 は含むが、内部用の team-lead プロファイルは含まない。公開 Shell を受け付ける
 * ルートはこれを使うので、新しい版の受け入れは 1 箇所で済む。廃止済みの shell/2 は拒否されたまま。
 * 【注意: 実装との差異】説明には「shell/1 と shell/3」とあるが、実装は shell/4
 * （HOSTED_WORKSPACE_SHELL_PROFILE_V4）も受け付ける。shell/4 追加時にコメントが更新されなかったと思われる。
 * 【補足】WorkspaceToolProfiles は Java 側のクラス（packages/managed-agent-server/contracts/src/main/java/
 * com/alibaba/qwen/code/managedagent/contracts/workspace/WorkspaceToolProfiles.java）。
 */
export function isHostedWorkspacePublicShellProfile(
  profile: unknown,
): profile is string {
  return (
    profile === HOSTED_WORKSPACE_SHELL_PROFILE ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V3 ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V4
  );
}

/** Public Shell admission sets suppressChildAgents. Private Shell lanes omit it. （公開 Shell の受理時は suppressChildAgents を設定する。非公開の Shell レーンは設定しない） */
// 【補足】Shell レーンであり、かつ子エージェント抑止が指定されていない場合にだけ、子エージェント
// 機能をセッションに付ける。呼び出し元: hosted-harness-session/session-open.ts。
export function hostedShellLaneAttachesChildAgents(
  shellLane: boolean,
  suppressChildAgents: boolean,
): boolean {
  return shellLane && !suppressChildAgents;
}

/** Ordinary file and Shell profiles; read-only children use their own list. （通常のファイル系・Shell 系プロファイル。読み取り専用の子は独自の一覧を使う） */
// 【補足】hosted-workspace-tool-turn.ts のツール宣言構築で、true なら glob ツールをモデルに宣言する。
// team-lead と external 系は含まない。
export function isHostedWorkspaceSearchProfile(profile: unknown): boolean {
  return (
    profile === HOSTED_WORKSPACE_FILE_PROFILE ||
    profile === HOSTED_WORKSPACE_FILE_PROFILE_V2 ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V3 ||
    profile === HOSTED_WORKSPACE_SHELL_PROFILE_V4 ||
    profile === HOSTED_WORKSPACE_FILE_PROFILE_V3 ||
    profile === HOSTED_WORKSPACE_FILE_PROFILE_V4
  );
}

/**
 * The profiles that declare `glob`, so approval pre-approves it: the
 * search profiles and the read profile (#13753 I3).
 *
 * 日本語
 * `glob` を宣言するプロファイル。承認時に glob を事前承認するために使う。検索系プロファイルと
 * 読み取りプロファイル（#13753 I3）が該当する。
 * 【補足】実装上は external-files と external-shell も含まれる。
 */
export function isHostedWorkspaceGlobProfile(profile: unknown): boolean {
  return (
    isHostedWorkspaceSearchProfile(profile) ||
    profile === HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE ||
    isHostedWorkspaceExternalShellProfile(profile) ||
    profile === HOSTED_WORKSPACE_READ_PROFILE
  );
}

// 【補足】読み取り専用スナップショット子セッション用のプロファイル（read_file と glob のみ）か。
export function isHostedWorkspaceReadProfile(profile: unknown): boolean {
  return profile === HOSTED_WORKSPACE_READ_PROFILE;
}

/**
 * The options neither external lane admits. `sessionSkillsRef` is not one of
 * them: both external lanes serve the skill catalog as turn content, so the
 * worker accepts the reference while still refusing extensions, hooks, MCP,
 * agent definitions and every other lane the profiles never negotiate. All
 * three gates read this list — worker create/load, the cold-open frozen
 * definition gate and recovery genesis — so an option removed here widens
 * recovery too; recovery parses the reference on its own (it must, or it would
 * admit a definition the resident load rejects). The
 * Shell lane differs on `captureBytes` alone: the files lane refuses it, while
 * the Shell lane requires it, and that requirement is checked where the
 * reservation is made.
 *
 * 日本語
 * どちらの外部レーンも受け付けないオプション。`sessionSkillsRef` はこれに含まれない。両方の外部レーンは
 * スキルカタログをターンのコンテンツとして提供するので、ワーカーはその参照を受け付けつつ、拡張・フック・
 * MCP・エージェント定義など、プロファイルが一切取り決めていない他のレーンはすべて拒否する。
 * 3 つのゲート（ワーカーの作成/ロード、コールドオープン時の凍結済み定義ゲート、リカバリーの genesis）が
 * すべてこの一覧を読むため、ここからオプションを外すとリカバリー側も広がる。リカバリーは参照を独自に
 * 解析する（そうしないと、常駐ロードが拒否する定義を受け入れてしまうため）。Shell レーンとの違いは
 * `captureBytes` だけで、files レーンはこれを拒否し、Shell レーンは必須とする。その必須チェックは
 * 予約（reservation）を行う箇所で行われる。
 * 【補足】戻り値 true は「外部レーンでは許されないオプションが含まれている」という意味。
 * 判定内容: keys のいずれかが指定されている（external-shell 以外では captureBytes も keys に加わる）／childWorkspaces・childSnapshots が true／
 * publicChildAgentsVersion が 0 以外／planMode が true／approvalSelection.planMode が true。
 * 呼び出し元: hosted-harness-session/session-open.ts、workspace-recovery-session.ts。
 * `value?.[key]` はオプショナルチェーンで、value が null/undefined なら undefined を返す。
 */
export function hasHostedExternalExcludedOptions(
  value: Record<string, unknown> | null | undefined,
  profile: unknown,
): boolean {
  const keys = [
    'agentDefinition',
    'hookCatalog',
    'mcpServers',
    'initialSelection',
    'publicChildModelRoute',
    'publicChildExtensionAgent',
    'lineage',
    'memoryStoreId',
  ];
  if (!isHostedWorkspaceExternalShellProfile(profile))
    keys.push('captureBytes');
  return (
    keys.some((key) => value?.[key] !== undefined) ||
    value?.['childWorkspaces'] === true ||
    value?.['childSnapshots'] === true ||
    (value?.['publicChildAgentsVersion'] ?? 0) !== 0 ||
    value?.['planMode'] === true ||
    (typeof value?.['approvalSelection'] === 'object' &&
      value['approvalSelection'] !== null &&
      (value['approvalSelection'] as Record<string, unknown>)['planMode'] ===
        true)
  );
}
