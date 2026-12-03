/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱スキル batch-api（大量の定型処理を、料金の安い非同期の Batch API で
// 実行する /batch-api コマンド）の SKILL.md を検証するテスト。検証内容は次の 3 点:
// 1. ユーザーだけが起動できる（モデルが勝手にタスクを Batch に切り替えられない）
// 2. 自動許可されるのは読み取り系ツールだけで、計画ファイルの書き込みと課金が発生する実行は確認が残る
// 3. 手順書が「準備確認→プレビュー→承認された内容と一致する実行」「バックグラウンドで待つ、再試行しない」を指示している
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from '../../../core/permission-helpers.js';
import { PermissionManager } from '../../../permissions/permission-manager.js';
import { applySkillAllowedTools } from '../../../tools/skill-utils.js';
import { parseSkillContent } from '../../skill-load.js';

function loadBatchApiSkill() {
  const skillPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'SKILL.md',
  );
  const content = fs.readFileSync(skillPath, 'utf8');
  const config = parseSkillContent(content, skillPath);
  return { config, body: config.body };
}

// 【補足】設定由来のルールが無い PermissionManager にスキルの allowedTools だけを適用する（スキル実行中の権限を再現）。
function grantedPermissionManager(allowedTools: string[] | undefined) {
  const pm = new PermissionManager({
    getPermissionsAllow: () => undefined,
    getPermissionsAsk: () => undefined,
    getPermissionsDeny: () => undefined,
  });
  applySkillAllowedTools(pm, allowedTools);
  return pm;
}

describe('bundled batch-api skill', () => {
  it('is user-invoked only: the model can never switch a task to Batch', () => {
    const { config } = loadBatchApiSkill();

    expect(config.name).toBe('batch-api');
    expect(config.disableModelInvocation).toBe(true);
    expect(config.argumentHint).toBe('<task>');
  });

  it('pre-approves read tools only; the plan write and the paid run stay behind a prompt', async () => {
    const { config } = loadBatchApiSkill();

    expect(config.allowedTools).toEqual(['glob', 'grep_search', 'read_file']);
    const pm = grantedPermissionManager(config.allowedTools);
    // `read_file` expands to the read family in the permission rules;
    // every member of it is read-only.
    // `read_file` は権限ルール上「読み取り系ツール群」に展開される。その全メンバーが読み取り専用である。
    for (const tool of ['list_directory', 'zoom_image']) {
      await expect(
        evaluatePermissionRules(
          pm,
          'ask',
          buildPermissionCheckContext(tool, {}, ''),
        ),
      ).resolves.toMatchObject({ finalPermission: 'allow' });
    }
    // Writing the plan and `qwen batch run` (which spends money) must still
    // ask the user.
    // 計画の書き込みと `qwen batch run`（費用が発生する）は、引き続きユーザーに確認しなければならない。
    for (const tool of ['write_file', 'edit']) {
      await expect(
        evaluatePermissionRules(
          pm,
          'ask',
          buildPermissionCheckContext(tool, {}, ''),
        ),
      ).resolves.toMatchObject({ finalPermission: 'ask' });
    }
  });

  it('checks readiness first and stops instead of doing the work realtime', () => {
    const { body } = loadBatchApiSkill();

    const check = body.indexOf('## 0. Check readiness');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(
      body.indexOf('## 4. Submit through the executor'),
    );
    expect(body).toContain('"${QWEN_CODE_CLI:-qwen}" batch check');
    // An older CLI turns `batch check` into a billed prompt, so the install
    // is probed with --help first, which never calls a model.
    // 古い CLI は `batch check` を課金されるプロンプトとして扱ってしまうため、まずモデルを呼ばない --help でインストール状況を確かめる。
    const probe = body.indexOf('"${QWEN_CODE_CLI:-qwen}" batch --help');
    expect(probe).toBeGreaterThan(-1);
    expect(probe).toBeLessThan(
      body.indexOf('"${QWEN_CODE_CLI:-qwen}" batch check'),
    );
    expect(body).toContain('Never fall back to doing the transform yourself');
    // Every executor call goes through the session's own CLI first.
    // 実行系の呼び出しはすべて、まずこのセッション自身の CLI を通す。
    expect(body).toContain('"${QWEN_CODE_CLI:-qwen}" batch run');
    // The paid submission is approved against a preview it must still match.
    // 課金される送信は、プレビュー（--dry-run）に対して承認され、実行時もそのプレビューと一致しなければならない。
    // 【補足】--expect <digest> でプレビュー時のダイジェストを渡し、承認後に内容が変わっていたら実行を拒否する仕組み。
    const preview = body.indexOf('--dry-run');
    expect(preview).toBeGreaterThan(-1);
    expect(preview).toBeLessThan(body.indexOf('--expect <digest>'));
  });

  it('waits in a background shell, never polls from the model, never retries', () => {
    const { body } = loadBatchApiSkill();

    expect(body).toContain('batch collect <task-id> --wait');
    expect(body).toContain('is_background: true');
    expect(body).toContain('Do not poll or wait for the batch yourself');
    expect(body).toContain('Never retry automatically');
    expect(body).toContain('collects the task automatically');
  });
});
