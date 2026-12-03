/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

// 【補足】このファイルの役割: Live Host（デスクトップ向け配布物）のリリース用 GitHub Actions ワークフロー
// .github/workflows/live-host-release.yml と、成果物を Aliyun OSS（Alibaba Cloud のオブジェクトストレージ。
// 中国向けのダウンロードミラー）へ同期する sync-live-host-to-oss.yml の内容を文字列として検査するメタテスト。
// 権限設定・実行条件・シークレットの渡し方・バージョンの逆戻り防止など、壊れると本番配布に影響する
// 設定が残っていることを固定する。
// 【補足】getWorkflowJob / getWorkflowStep（./workflow-helpers.js）は YAML をパースせず、
// インデントを手がかりに特定ジョブ・ステップの部分文字列を切り出すヘルパー。
const releaseWorkflow = readFileSync(
  '.github/workflows/live-host-release.yml',
  'utf8',
);
const syncWorkflow = readFileSync(
  '.github/workflows/sync-live-host-to-oss.yml',
  'utf8',
);

describe('Live Host OSS mirror workflow', () => {
  // 【補足】再利用ワークフロー（呼び出し側から uses: で呼ばれるワークフロー）に必要な最小限のトークン権限（read のみ）が付与されていることを確認する。
  it('grants the reusable mirror workflow its required token permissions', () => {
    expect(releaseWorkflow).toContain(
      "permissions:\n  actions: 'read'\n  contents: 'read'",
    );
  });

  // 【補足】OSS 同期は安定版リリース時（手動実行 workflow_dispatch で、dry_run/draft/prerelease がすべて false、
  // かつ本家リポジトリ）にのみ走ることを確認する。PR トリガーが無いこと、publish ジョブの後に実行されること、
  // `secrets: inherit`（全シークレットの一括引き渡し）を使わず必要な 2 つの OSS キーだけを明示的に渡すこと、
  // 受け側でそれらが required になっていることも検査する。
  it('runs only after a stable Live Host release or a manual re-run', () => {
    expect(syncWorkflow).not.toContain('pull_request:');
    expect(syncWorkflow).not.toContain('dry_run');

    const syncOss = getWorkflowJob(releaseWorkflow, 'sync-oss');
    expect(syncOss).toContain(
      "if: \"${{ github.event_name == 'workflow_dispatch' && inputs.dry_run == false && inputs.draft == false && inputs.prerelease == false && github.repository == 'QwenLM/qwen-code' }}\"",
    );
    expect(syncOss).toContain("- 'publish'");
    expect(syncOss).toContain("source: 'artifact'");
    expect(syncOss).not.toContain('secrets: inherit');
    expect(syncOss).toContain(
      "ALIYUN_OSS_ACCESS_KEY_ID: '${{ secrets.ALIYUN_OSS_ACCESS_KEY_ID }}'",
    );
    expect(syncOss).toContain(
      "ALIYUN_OSS_ACCESS_KEY_SECRET: '${{ secrets.ALIYUN_OSS_ACCESS_KEY_SECRET }}'",
    );
    expect(syncWorkflow).toContain(
      'ALIYUN_OSS_ACCESS_KEY_ID:\n        required: true',
    );
    expect(syncWorkflow).toContain(
      'ALIYUN_OSS_ACCESS_KEY_SECRET:\n        required: true',
    );
  });

  // 【補足】バージョン文字列に '-' を含む（例: 1.2.0-beta.1）ものはプレリリースと判定し、
  // 入力の prerelease フラグと食い違えばエラーにする。プレリリースが安定版のフィードを更新してしまう事故を防ぐ。
  it('rejects a prerelease version that could update the stable feed', () => {
    const prepare = getWorkflowJob(releaseWorkflow, 'prepare');
    const resolveVersion = getWorkflowStep(prepare, 'Resolve version');
    expect(resolveVersion).toContain('if [[ "$version" == *-* ]]');
    expect(resolveVersion).toContain(
      'if [ "$version_is_prerelease" != "${{ inputs.prerelease }}" ]',
    );
    expect(resolveVersion).toContain(
      '::error::The prerelease input must match the Live Host version.',
    );
  });

  // 【補足】concurrency グループでリリースを直列化し、さらに既存フィードのバージョンと比較して
  // （sort -V でバージョン順に並べ最大値を取る）古いバージョンで上書きしようとしたら拒否することを確認する。
  it('serializes releases and rejects stable feed downgrades', () => {
    expect(releaseWorkflow).toContain(
      "github.event_name == 'workflow_dispatch' && 'live-host-release'",
    );

    const updateFeed = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'publish'),
      'Update stable Live Host feed',
    );
    expect(updateFeed).toContain(
      'gh release download "$FEED_TAG" --pattern \'Qwen-Live-Host-manifest.json\'',
    );
    expect(updateFeed).toContain('sort -V | tail -n 1');
    expect(updateFeed).toContain(
      '::error::Refusing to replace Live Host feed v$current_version with older v$RELEASE_VERSION.',
    );
  });

  // 【補足】依存関係はコミット済みの pnpm-lock.yaml どおりに入れる（--frozen-lockfile）こと、
  // npm install（ロックファイルを無視して解決し直しうる）を使わないことを確認する。
  it('publishes qwen-live from the committed pnpm graph', () => {
    const install = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'publish'),
      'Install dependencies',
    );
    expect(install).toContain(
      'corepack pnpm install --frozen-lockfile --ignore-scripts',
    );
    expect(install).not.toContain("run: 'npm install");
  });

  // 【補足】同期ジョブは production-release 環境で動き、OSS 上の状態を追跡する仕組み（状態機械）を持たない
  // 単純な構成であることを確認する。バージョン付きのパス（live-host/v<版>）に全資産を置き、
  // latest には manifest だけを置く（巨大な zip を latest に重複アップロードしない）。
  it('uploads and verifies one release without an OSS state machine', () => {
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    expect(sync).toContain("name: 'production-release'");
    expect(sync).not.toContain('check-live-host-oss-state');
    expect(sync).not.toContain('allow-hidden-missing');

    const versionUpload = getWorkflowStep(
      sync,
      'Upload versioned assets to Aliyun OSS',
    );
    expect(versionUpload).toContain('--prefix "live-host/v${VERSION}"');

    const latestUpload = getWorkflowStep(
      sync,
      'Publish latest manifest to Aliyun OSS',
    );
    expect(latestUpload).toContain("--prefix 'live-host/latest'");
    expect(latestUpload).toContain('Qwen-Live-Host-manifest.json');
    expect(latestUpload).not.toContain('Qwen-Live-Host-arm64.zip');
  });

  // 【補足】concurrency グループ名にバージョンを含めない（含めると別バージョン同士が並行して latest を
  // 上書きし合える）ことと、OSS の latest manifest が GitHub 上の安定版フィードと一致するか cmp で比較することを確認する。
  it('serializes latest updates and checks the GitHub stable feed', () => {
    expect(syncWorkflow).toContain("group: 'sync-live-host-to-oss'");
    expect(syncWorkflow).not.toContain(
      "group: 'sync-live-host-to-oss-${{ inputs.version }}'",
    );

    const latestCheck = getWorkflowStep(
      getWorkflowJob(syncWorkflow, 'sync'),
      'Confirm latest manifest matches GitHub stable feed',
    );
    expect(latestCheck).toContain("gh release download 'live-host-latest'");
    expect(latestCheck).toContain(
      'cmp dist/live-host/Qwen-Live-Host-manifest.json',
    );
  });

  // 【補足】インストールした ossutil（OSS 用 CLI）を一度実行してみて、壊れたバイナリでないことを確かめる（スモークテスト）。
  it('smoke-tests the installed ossutil binary', () => {
    const install = getWorkflowStep(
      getWorkflowJob(syncWorkflow, 'sync'),
      'Install ossutil',
    );
    expect(install).toContain('"$HOME/.local/bin/ossutil" >/dev/null');
  });
});
