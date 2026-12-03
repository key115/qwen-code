/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'vitest';
import {
  HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
  HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
  HOSTED_WORKSPACE_FILE_PROFILE,
  HOSTED_WORKSPACE_FILE_PROFILE_V2,
  HOSTED_WORKSPACE_FILE_PROFILE_V3,
  HOSTED_WORKSPACE_FILE_PROFILE_V4,
  HOSTED_WORKSPACE_READ_PROFILE,
  HOSTED_WORKSPACE_SHELL_PROFILE,
  HOSTED_WORKSPACE_SHELL_PROFILE_V3,
  HOSTED_WORKSPACE_SHELL_PROFILE_V4,
  HOSTED_WORKSPACE_TEAM_LEAD_PROFILE,
  HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2,
  isHostedWorkspaceGlobProfile,
  isHostedWorkspaceProfile,
  isHostedWorkspacePublicShellProfile,
  isHostedWorkspaceShellProfile,
  isHostedWorkspaceSearchProfile,
  hasHostedExternalExcludedOptions,
} from './hosted-workspace-profiles.js';

// 【補足】このファイルの役割: hosted-workspace-profiles.ts の判定関数のテスト。
// 「ツールプロファイル」は Hosted セッションがワークスペースで使えるツールの組を表す版付きの文字列
// （例: 'hosted-workspace-files/1' = ファイル操作、'hosted-workspace-shell/3' = シェル込み）。
// セッション作成時に固定され、どのツール（glob・検索・Shell・ループ起床など）を広告・許可するかを決める。
// ここでは各プロファイルが「有効か」「Shell 実行可か」「glob を事前承認するか」「検索（grep 等）を持つか」
// 「公開 Shell か」を正しく判定すること、そして外部（external）レーンが提供できないセッション作成オプションを
// 拒否することを、プロファイル版数ごとに固定している。版数の判定を誤ると、許可していないツールが使えたり、
// 廃止済みのプロファイル（shell/2）でセッションが作れたりしてしまう。

// 【補足】内部用の TeamLead（チームのリーダー役エージェント）プロファイルは有効な Shell プロファイルだが、検索ツールは持たない。
it('admits the saved internal TeamLead as Shell execution without search', () => {
  for (const profile of [
    HOSTED_WORKSPACE_TEAM_LEAD_PROFILE,
    HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2,
  ]) {
    expect(isHostedWorkspaceProfile(profile)).toBe(true);
    expect(isHostedWorkspaceShellProfile(profile)).toBe(true);
    expect(isHostedWorkspaceSearchProfile(profile)).toBe(false);
  }
});

// Native glob is pre-approved on profiles that declare it; undeclared calls
// are refused before approval and MCP tools use separate names.
// ネイティブの glob は、それを宣言しているプロファイルで事前承認される。宣言していない呼び出しは承認前に
// 拒否され、MCP のツールは別の名前を使う（衝突しない）。
// 【補足】ファイル系・Shell 系・読み取り専用プロファイルは glob 可、TeamLead と未指定（undefined）は不可。
// 読み取り専用（read）プロファイルは glob 可だが検索プロファイルではない点に注意。
it('pre-approves glob only on the search profiles and the read profile', () => {
  for (const profile of [
    HOSTED_WORKSPACE_FILE_PROFILE,
    HOSTED_WORKSPACE_FILE_PROFILE_V2,
    HOSTED_WORKSPACE_SHELL_PROFILE,
    HOSTED_WORKSPACE_FILE_PROFILE_V3,
    HOSTED_WORKSPACE_FILE_PROFILE_V4,
    HOSTED_WORKSPACE_SHELL_PROFILE_V3,
    HOSTED_WORKSPACE_SHELL_PROFILE_V4,
    HOSTED_WORKSPACE_READ_PROFILE,
  ])
    expect(isHostedWorkspaceGlobProfile(profile)).toBe(true);
  for (const profile of [
    HOSTED_WORKSPACE_TEAM_LEAD_PROFILE,
    HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2,
    undefined,
  ])
    expect(isHostedWorkspaceGlobProfile(profile)).toBe(false);
  expect(isHostedWorkspaceSearchProfile(HOSTED_WORKSPACE_FILE_PROFILE)).toBe(
    true,
  );
  expect(isHostedWorkspaceSearchProfile(HOSTED_WORKSPACE_READ_PROFILE)).toBe(
    false,
  );
});

// 【補足】外部ワークスペース向けのファイルプロファイル（external-files/1）は有効で glob 可だが、検索も Shell も持たない。
// 存在しない版（external-files/2）は無効。
it('recognizes external files without enabling search or Shell', () => {
  expect(HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE).toBe(
    'hosted-workspace-external-files/1',
  );
  expect(
    isHostedWorkspaceProfile(HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE),
  ).toBe(true);
  expect(
    isHostedWorkspaceGlobProfile(HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE),
  ).toBe(true);
  expect(
    isHostedWorkspaceSearchProfile(HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE),
  ).toBe(false);
  expect(
    isHostedWorkspaceShellProfile(HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE),
  ).toBe(false);
  expect(isHostedWorkspaceProfile('hosted-workspace-external-files/2')).toBe(
    false,
  );
});

// 【補足】廃止された shell/2 はどの判定でも false（過去に保存された値でも新たに受け付けない）。
it('rejects the removed Shell profile', () => {
  expect(isHostedWorkspaceProfile('hosted-workspace-shell/2')).toBe(false);
  expect(isHostedWorkspaceShellProfile('hosted-workspace-shell/2')).toBe(false);
  expect(isHostedWorkspaceGlobProfile('hosted-workspace-shell/2')).toBe(false);
});

// 【補足】hasHostedExternalExcludedOptions は、外部レーン（external-files / external-shell）のセッション作成時に
// 「そのレーンでは提供できないオプション」が指定されていないかを判定する（true = 拒否すべき）。
// 作成時に拒否しないと、セッションは作れても毎ターン失敗する状態になるため。
//   - エージェント定義・フック・MCP・子エージェント関連・lineage・メモリストア等は常に拒否。
//   - captureBytes（出力キャプチャ量）は files では拒否、shell では必須なので許可。
//   - sessionSkillsRef（スキル一覧）は両レーンが提供するので許可。
// expect の第 2 引数はアサーション失敗時に表示するメッセージ。
it('refuses every closed option the external lanes cannot serve', () => {
  for (const key of [
    'agentDefinition',
    'hookCatalog',
    'mcpServers',
    'initialSelection',
    'publicChildModelRoute',
    'publicChildExtensionAgent',
    'lineage',
    'captureBytes',
    'memoryStoreId',
  ]) {
    expect(
      hasHostedExternalExcludedOptions(
        { [key]: 'value' },
        HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
      ),
      `${key} must be refused at create`,
    ).toBe(true);
  }
  expect(
    hasHostedExternalExcludedOptions(
      {},
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
    ),
  ).toBe(false);
  expect(
    hasHostedExternalExcludedOptions(
      null,
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
    ),
  ).toBe(false);
  // The skill catalog is turn content both external lanes serve, so create must
  // not close it: refusing the reference here would make the lanes' own skill
  // declarations unreachable.
  // スキル一覧は両方の外部レーンが提供するターンの内容なので、作成時に閉じてはならない。ここで参照を拒否すると、
  // レーン自身のスキル宣言に到達できなくなる。
  expect(
    hasHostedExternalExcludedOptions(
      { sessionSkillsRef: { id: 'skills-1' } },
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
    ),
  ).toBe(false);
  expect(
    hasHostedExternalExcludedOptions(
      { sessionSkillsRef: { id: 'skills-1' } },
      HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
    ),
  ).toBe(false);
  // memoryStoreId is the lane the profile's own turn guard rejects as
  // `External files profile does not support optional lanes.`, so the create
  // surface must refuse it rather than admit a Session whose every turn fails.
  // memoryStoreId は、プロファイル自身のターンガードが `External files profile does not support optional lanes.`
  // として拒否するレーン。したがって作成の窓口でも拒否すべきで、毎ターン失敗するセッションを受け入れてはならない。
  expect(
    hasHostedExternalExcludedOptions(
      { memoryStoreId: 'mem-1' },
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
    ),
  ).toBe(true);
  // The Shell lane requires captureBytes instead, so only that key differs.
  // Shell レーンは代わりに captureBytes を必須とするので、違うのはそのキーだけ。
  expect(
    hasHostedExternalExcludedOptions(
      { captureBytes: 4096 },
      HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
    ),
  ).toBe(false);
  expect(
    hasHostedExternalExcludedOptions(
      { memoryStoreId: 'mem-1' },
      HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
    ),
  ).toBe(true);
});

// The self-paced /loop revision skips the retired `shell/2` and takes
// `shell/3`, a write-capable Shell profile that adds loop_wakeup and the cron
// union.
// 自己ペースの /loop の改訂は、廃止された `shell/2` を飛ばして `shell/3` を使う。これは書き込み可能な Shell
// プロファイルで、loop_wakeup（ループの起床ツール）と cron の和集合を追加する。
it('admits the loop wakeup Shell revision shell/3', () => {
  expect(isHostedWorkspaceProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V3)).toBe(
    true,
  );
  expect(isHostedWorkspaceShellProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V3)).toBe(
    true,
  );
  expect(isHostedWorkspaceGlobProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V3)).toBe(
    true,
  );
});

// The fixed-interval /loop revisions: shell/4 inherits shell/3's write-capable
// Shell lane; files/4 is a search profile like files/3; team-lead/2 stays an
// internal Shell lane without search. None reuses the retired shell/2.
// 固定間隔の /loop 向けの改訂: shell/4 は shell/3 の書き込み可能な Shell レーンを引き継ぐ。files/4 は files/3 と
// 同じく検索プロファイル。team-lead/2 は検索なしの内部 Shell レーンのまま。どれも廃止された shell/2 を再利用しない。
it('admits the loop schedule revisions files/4, shell/4 and team-lead/2', () => {
  expect(isHostedWorkspaceProfile(HOSTED_WORKSPACE_FILE_PROFILE_V4)).toBe(true);
  expect(isHostedWorkspaceSearchProfile(HOSTED_WORKSPACE_FILE_PROFILE_V4)).toBe(
    true,
  );
  expect(isHostedWorkspaceShellProfile(HOSTED_WORKSPACE_FILE_PROFILE_V4)).toBe(
    false,
  );
  expect(isHostedWorkspaceProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V4)).toBe(
    true,
  );
  expect(isHostedWorkspaceShellProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V4)).toBe(
    true,
  );
  expect(
    isHostedWorkspaceSearchProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V4),
  ).toBe(true);
  expect(isHostedWorkspaceProfile(HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2)).toBe(
    true,
  );
  expect(
    isHostedWorkspaceShellProfile(HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2),
  ).toBe(true);
  expect(
    isHostedWorkspaceSearchProfile(HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2),
  ).toBe(false);
});

// The public-Shell predicate mirrors the control plane's isPublicShell: every
// public Shell revision, but not the internal team-lead profiles that
// isHostedWorkspaceShellProfile also admits.
// 公開 Shell の判定はコントロールプレーンの isPublicShell と対応する。公開 Shell のすべての改訂を含むが、
// isHostedWorkspaceShellProfile が同じく受け入れる内部用の team-lead プロファイルは含まない。
it('isHostedWorkspacePublicShellProfile admits the public Shell revisions only', () => {
  expect(
    isHostedWorkspacePublicShellProfile(HOSTED_WORKSPACE_SHELL_PROFILE),
  ).toBe(true);
  expect(
    isHostedWorkspacePublicShellProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V3),
  ).toBe(true);
  expect(
    isHostedWorkspacePublicShellProfile(HOSTED_WORKSPACE_SHELL_PROFILE_V4),
  ).toBe(true);
  expect(
    isHostedWorkspacePublicShellProfile(HOSTED_WORKSPACE_TEAM_LEAD_PROFILE),
  ).toBe(false);
  expect(
    isHostedWorkspacePublicShellProfile(HOSTED_WORKSPACE_TEAM_LEAD_PROFILE_V2),
  ).toBe(false);
  expect(isHostedWorkspacePublicShellProfile('hosted-workspace-shell/2')).toBe(
    false,
  );
  expect(
    isHostedWorkspacePublicShellProfile(HOSTED_WORKSPACE_FILE_PROFILE),
  ).toBe(false);
  expect(isHostedWorkspacePublicShellProfile(undefined)).toBe(false);
});
