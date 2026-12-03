/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PlanStateManager } from './planStateManager.js';
import {
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from '../tools/tool-names.js';
import type { Message } from '../protocol/transcript/message.js';

// 【補足】このファイルの役割: planStateManager.ts の PlanStateManager の単体テスト。
// PlanStateManager はセッション単位でプランモード（plan mode: 実装前に計画を作ってユーザー承認を得るモード）の
// 状態と、計画を保存する Markdown ファイル（plans/<スラッグ>.md）の場所を管理する。
// 主な検証対象は copyPlanForResume(): セッション再開（/resume）時に、元セッションの会話履歴から
// プランファイルの場所を復元し、新しいセッションへ内容をコピーする処理。
// 実ファイルを使うため、各テストで OS の一時ディレクトリに作業用ディレクトリを作り、終了後に削除する。

describe('PlanStateManager.copyPlanForResume', () => {
  let tempDir: string;
  let plansDir: string;
  let manager: PlanStateManager;

  const SOURCE_SESSION = 'source-session-id';
  const TARGET_SESSION = 'target-session-id';
  const ORIGINAL_SLUG = 'tender-juggling-karp';

  // 【補足】mkdtempSync で一意な一時ディレクトリを作る。realpathSync でシンボリックリンクを解決しておくのは、
  // macOS の /var → /private/var のように、実装側が返すパスと文字列比較で食い違わないようにするため【推測】。
  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'plan-state-mgr-')),
    );
    plansDir = path.join(tempDir, 'plans');
    fs.mkdirSync(plansDir, { recursive: true });
    manager = new PlanStateManager();
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /** Build a synthetic transcript for a session that entered plan mode. （プランモードに入ったセッションの、合成した会話履歴を作る） */
  // 【補足】履歴の流れ: ユーザーの依頼 → EnterPlanMode ツール呼び出し → その結果（toolUseResult.payload に
  // プランファイルのパス）→ ExitPlanMode の呼び出し（結果なし = 途中でプロセスが終了した状況）。
  // 本物の Message 型の必須項目を全部は埋めていないので `as unknown as Message[]` でキャストしている。
  function buildTranscriptWithEnterPlanModeResult(
    planFilePath: string,
  ): Message[] {
    const enterToolUseId = 'toolu_enter_01';
    return [
      {
        type: 'user',
        message: {
          role: 'user',
          content: 'implement a snake game',
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: enterToolUseId,
              name: ENTER_PLAN_MODE_TOOL_NAME,
              input: {},
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: enterToolUseId,
              is_error: false,
              content: 'Entered plan mode.',
            },
          ],
        },
        toolUseResult: {
          summary: 'Switching to Plan mode',
          payload: planFilePath,
        },
      },
      // Pending ExitPlanMode (no matching tool_result — process was killed).
      // 保留中の ExitPlanMode（対応する tool_result が無い — プロセスが強制終了された）。
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_exit_01',
              name: EXIT_PLAN_MODE_TOOL_NAME,
              input: {},
            },
          ],
        },
      },
    ] as unknown as Message[];
  }

  // 【補足】正常系: EnterPlanMode の結果に記録されたパスから元セッションのスラッグ（ファイル名）を復元し、
  // 新セッション用のパスにプラン内容がコピーされること。
  it('recovers source slug from EnterPlanMode toolUseResult payload', async () => {
    const planFilePath = path.join(plansDir, `${ORIGINAL_SLUG}.md`);
    fs.writeFileSync(planFilePath, '# Snake game plan\n\nStep 1...');

    const messages = buildTranscriptWithEnterPlanModeResult(planFilePath);

    await manager.copyPlanForResume(
      messages,
      SOURCE_SESSION,
      TARGET_SESSION,
      plansDir,
    );

    // Source slug must now resolve to the original plan path.
    // 元セッションのスラッグは、元のプランファイルのパスに解決されるようになっているはず。
    expect(manager.getPlanFilePath(plansDir, SOURCE_SESSION)).toBe(
      planFilePath,
    );

    // Target session got a copy of the recovered plan content.
    // 再開先セッションには、復元したプラン内容のコピーが作られている。
    const targetPath = manager.getPlanFilePath(plansDir, TARGET_SESSION);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toContain('Snake game plan');
  });

  it('falls back to plan_file_reference attachment when source plan file is missing', async () => {
    // EnterPlanMode references a file that no longer exists on disk.
    // EnterPlanMode が指しているファイルはもうディスク上に存在しない。
    // 【補足】その場合は、会話履歴に添付された plan_file_reference（プラン内容そのもの）から復元する。
    const ghostPath = path.join(plansDir, 'ghost-slug.md');
    const messages = [
      ...buildTranscriptWithEnterPlanModeResult(ghostPath),
      {
        type: 'attachment',
        attachment: {
          type: 'plan_file_reference',
          planContent: '# Recovered via attachment',
        },
      },
    ] as unknown as Message[];

    await manager.copyPlanForResume(
      messages,
      SOURCE_SESSION,
      TARGET_SESSION,
      plansDir,
    );

    const targetPath = manager.getPlanFilePath(plansDir, TARGET_SESSION);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toContain('via attachment');
  });

  // 【補足】セキュリティ上の検証: 履歴に plans ディレクトリ外のパスが書かれていても採用しないこと。
  // 改ざんされた履歴から任意のファイルを読み出したりコピーしたりされるのを防ぐ（パストラバーサル対策）。
  it('ignores EnterPlanMode results pointing outside the plans directory', async () => {
    const outsidePath = path.join(tempDir, 'outside.md');
    fs.writeFileSync(outsidePath, 'malicious');

    const messages = buildTranscriptWithEnterPlanModeResult(outsidePath);

    await manager.copyPlanForResume(
      messages,
      SOURCE_SESSION,
      TARGET_SESSION,
      plansDir,
    );

    // Source slug should NOT have been set to the outside path; a fresh
    // random slug is generated instead, so the resolved path stays inside
    // plansDir and never matches outsidePath.
    //
    // 日本語
    // 元セッションのスラッグは外部パスに設定されてはならない。代わりに新しいランダムなスラッグが生成されるので、
    // 解決されたパスは plansDir の中に留まり、outsidePath と一致することはない。
    const resolved = manager.getPlanFilePath(plansDir, SOURCE_SESSION);
    expect(resolved).not.toBe(outsidePath);
    expect(path.dirname(resolved)).toBe(plansDir);
  });

  // 【補足】元セッションのスラッグが既にメモリ上にキャッシュされていれば、履歴からの復元を行わず
  // キャッシュを優先すること（setPlanSlug で事前に設定している）。
  it('skips recovery when the slug is already cached', async () => {
    const cachedSlug = 'already-cached-slug';
    manager.setPlanSlug(SOURCE_SESSION, cachedSlug);

    const otherPath = path.join(plansDir, `${ORIGINAL_SLUG}.md`);
    fs.writeFileSync(otherPath, 'should not be picked up');
    const messages = buildTranscriptWithEnterPlanModeResult(otherPath);

    await manager.copyPlanForResume(
      messages,
      SOURCE_SESSION,
      TARGET_SESSION,
      plansDir,
    );

    expect(manager.getPlanFilePath(plansDir, SOURCE_SESSION)).toBe(
      path.join(plansDir, `${cachedSlug}.md`),
    );
  });

  // 【補足】EnterPlanMode が失敗した結果（is_error: true）は、プランモードに入っていないので復元に使わないこと。
  it('ignores tool_result blocks marked is_error=true', async () => {
    const planFilePath = path.join(plansDir, `${ORIGINAL_SLUG}.md`);
    fs.writeFileSync(planFilePath, '# Plan');

    const messages = [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_enter_01',
              name: ENTER_PLAN_MODE_TOOL_NAME,
              input: {},
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_enter_01',
              is_error: true,
              content: 'failed',
            },
          ],
        },
        toolUseResult: {
          summary: 'Switching to Plan mode',
          payload: planFilePath,
        },
      },
    ] as unknown as Message[];

    await manager.copyPlanForResume(
      messages,
      SOURCE_SESSION,
      TARGET_SESSION,
      plansDir,
    );

    // Recovery should NOT have used the errored result, so source slug
    // is still freshly generated and points elsewhere.
    //
    // 日本語
    // 復元処理はエラーになった結果を使ってはならない。よって元セッションのスラッグは新規生成されたままで、
    // 別の場所を指している。
    expect(manager.getPlanFilePath(plansDir, SOURCE_SESSION)).not.toBe(
      planFilePath,
    );
  });

  it('ignores toolUseResult on non-EnterPlanMode tool_result blocks', async () => {
    const planFilePath = path.join(plansDir, `${ORIGINAL_SLUG}.md`);
    fs.writeFileSync(planFilePath, '# Plan');

    // The payload is attached to an unrelated tool's result. It must NOT be
    // picked up because no EnterPlanMode tool_use exists.
    //
    // 日本語
    // payload は無関係なツール（Read）の結果に付いている。EnterPlanMode の tool_use が存在しないので、
    // これを拾ってはならない。【補足】tool_use_id で呼び出しと結果を突き合わせてツール名を確認している、という検証。
    const messages = [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_read_01',
              name: 'Read',
              input: {},
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_read_01',
              is_error: false,
              content: 'unrelated content',
            },
          ],
        },
        toolUseResult: {
          summary: 'Read OK',
          payload: planFilePath,
        },
      },
    ] as unknown as Message[];

    await manager.copyPlanForResume(
      messages,
      SOURCE_SESSION,
      TARGET_SESSION,
      plansDir,
    );

    expect(manager.getPlanFilePath(plansDir, SOURCE_SESSION)).not.toBe(
      planFilePath,
    );
  });
});

// ─── isActive lifecycle tests ─────────────────────────────────────────────────
// isActive（プランモード中かどうか）のライフサイクルのテスト
// 【補足】初期状態は false、enter() で true、exit() で false に戻ることを確認する。

describe('PlanStateManager.isActive', () => {
  let manager: PlanStateManager;

  beforeEach(() => {
    manager = new PlanStateManager();
  });

  it('should be false initially', () => {
    expect(manager.isActive).toBe(false);
  });

  it('should be true after enter()', () => {
    manager.enter();
    expect(manager.isActive).toBe(true);
  });

  it('should be false after exit()', () => {
    manager.enter();
    manager.exit();
    expect(manager.isActive).toBe(false);
  });
});
