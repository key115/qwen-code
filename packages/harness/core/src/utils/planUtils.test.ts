/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: planUtils.ts（プランモードで作成される計画ファイルの補助処理）の単体テスト。
// - validatePlanPath: 計画ファイルのパスが plans ディレクトリ内に実在するか（シンボリックリンクによる脱出も検出）
// - validatePlanContent: 計画ファイルが空でないか
// - autoNameSessionFromPlan: 承認された計画から LLM でセッション名を生成し、トピックと永続化タイトルに反映する
// autoNameSessionFromPlan は tools/exit-plan-mode.ts（プランモード終了ツール）から呼ばれる。
// OS の一時ディレクトリに実ファイルを作って検証し、afterEach で削除する。
//
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import * as fs from 'node:fs';
import os from 'node:os';
import type { Config } from '../config/config.js';
import {
  autoNameSessionFromPlan,
  validatePlanContent,
  validatePlanPath,
} from './planUtils.js';
import { TranscriptRepository } from '../services/transcript/repository.js';

describe('planUtils', () => {
  let tempRootDir: string;
  let plansDir: string;

  beforeEach(() => {
    // 【補足】macOS では /tmp が /private/tmp へのシンボリックリンクなので、realpathSync で実パスにそろえておく。
    // そうしないとパスの包含判定で誤って「ディレクトリ外」と判定される。
    tempRootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'planUtils-test-')),
    );
    const plansDirRaw = path.join(tempRootDir, 'plans');
    fs.mkdirSync(plansDirRaw, { recursive: true });
    plansDir = fs.realpathSync(plansDirRaw);
  });

  afterEach(() => {
    if (fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
  });

  describe('validatePlanPath', () => {
    it('should return null for a valid path within plans directory', async () => {
      const planPath = path.join('plans', 'test.md');
      const fullPath = path.join(tempRootDir, planPath);
      fs.writeFileSync(fullPath, '# My Plan');

      const result = await validatePlanPath(planPath, plansDir);
      expect(result).toBeNull();
    });

    it('should return error for non-existent file', async () => {
      const planPath = path.join('plans', 'ghost.md');
      const result = await validatePlanPath(planPath, plansDir);
      expect(result).toContain('Plan file does not exist');
    });

    // 【補足】セキュリティ上重要: plans 内のシンボリックリンクが外部ファイルを指す場合、
    // リンク先の実パスで判定して拒否（Access denied）することを検証する。
    it('should detect path traversal via symbolic links', async () => {
      const maliciousPath = path.join('plans', 'malicious.md');
      const fullMaliciousPath = path.join(tempRootDir, maliciousPath);
      const outsideFile = path.join(tempRootDir, 'outside.txt');
      fs.writeFileSync(outsideFile, 'secret content');

      fs.symlinkSync(outsideFile, fullMaliciousPath);

      const result = await validatePlanPath(maliciousPath, plansDir);
      expect(result).toContain('Access denied');
    });
  });

  describe('validatePlanContent', () => {
    it('should return null for non-empty content', async () => {
      const planPath = path.join(plansDir, 'full.md');
      fs.writeFileSync(planPath, 'some content');
      const result = await validatePlanContent(planPath);
      expect(result).toBeNull();
    });

    it('should return error for empty content', async () => {
      const planPath = path.join(plansDir, 'empty.md');
      fs.writeFileSync(planPath, '   ');
      const result = await validatePlanContent(planPath);
      expect(result).toContain('Plan file is empty');
    });

    // 【補足】存在しないファイルも、読めない＝空として同じエラーメッセージになることを検証する。
    it('should return error for unreadable file', async () => {
      const planPath = path.join(plansDir, 'ghost.md');
      const result = await validatePlanContent(planPath);
      expect(result).toContain('Plan file is empty');
    });
  });

  describe('autoNameSessionFromPlan', () => {
    const sessionId = 'session-1';

    // 【補足】セッションの記録（transcript）を JSONL（1 行 1 JSON）形式で一時ファイルに書き出すヘルパー。
    function writeTranscript(lines: Array<Record<string, unknown>>): string {
      const filePath = path.join(tempRootDir, `${sessionId}.jsonl`);
      fs.writeFileSync(
        filePath,
        lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      );
      return filePath;
    }

    // 【補足】ユーザーが /rename で付けたタイトルを表すレコードを作るヘルパー。
    function customTitle(title: string): Record<string, unknown> {
      return { type: 'custom-title', sessionId, customTitle: title };
    }

    // 【補足】autoNameSessionFromPlan が使う Config の最小限の偽物を作る。
    // - getModelProviderManager().inference: LLM 呼び出しのモック。常に 'Refactor auth pipeline' を返す。
    //   onInference を渡すと、LLM 応答待ちの間に起きる処理（並行してタイトルが書かれる等）を再現できる。
    // - topicState.setTopic / persistSessionTitle: 生成した名前の反映先。呼ばれたかどうかを検証する。
    // TranscriptRepository は本物を使い、transcript ファイルの読み取りは実際の実装で行う。
    function createConfig(
      transcriptPath: string,
      options: { onInference?: () => void } = {},
    ) {
      const persistSessionTitle = vi.fn().mockResolvedValue(undefined);
      const setTopic = vi.fn();
      const inference = vi.fn().mockImplementation(async () => {
        options.onInference?.();
        return {
          completed: Promise.resolve({
            blocks: [{ type: 'text', text: 'Refactor auth pipeline' }],
          }),
        };
      });
      const repository = new TranscriptRepository();
      const config = {
        getSessionId: () => sessionId,
        getActiveSessionTranscriptPath: () => transcriptPath,
        getTranscriptStore: () => ({ repository: () => repository }),
        getModelProviderManager: () => ({
          select: async () => ({
            model: { key: 'lite', source: 'qwen-provider', limits: {} },
            config: {},
          }),
          inference,
        }),
        topicState: {
          setTopic,
        },
        persistSessionTitle,
      } as unknown as Config;
      return { config, inference, persistSessionTitle, setTopic };
    }

    // 【補足】transcript ファイルが無い（新規セッション）場合でも、名前を生成してトピックとタイトルに反映する。
    it('persists the generated name and updates the active topic', async () => {
      const { config, inference, persistSessionTitle, setTopic } =
        createConfig(path.join(tempRootDir, 'missing.jsonl'));

      await autoNameSessionFromPlan(
        'Implement the approved auth refactor.',
        config,
      );

      expect(inference).toHaveBeenCalledTimes(1);
      expect(setTopic).toHaveBeenCalledWith(
        'Refactor auth pipeline',
        undefined,
      );
      expect(persistSessionTitle).toHaveBeenCalledWith(
        'Refactor auth pipeline',
      );
    });

    // 【補足】AI が自動で付けたタイトル（ai-title）だけなら上書きしてよい（ユーザー指定ではないため）。
    it('names a persisted session that has only an ai-title', async () => {
      const transcriptPath = writeTranscript([
        { type: 'ai-title', sessionId, aiTitle: 'Review design' },
      ]);
      const { config, persistSessionTitle } = createConfig(transcriptPath);

      await autoNameSessionFromPlan('Implement the plan.', config);

      expect(persistSessionTitle).toHaveBeenCalledWith(
        'Refactor auth pipeline',
      );
    });

    // 【補足】ユーザーが /rename で明示的に付けたタイトルは尊重し、LLM 呼び出し自体も省略する（無駄なコストを避ける）。
    it('keeps a custom title set by /rename and skips generation', async () => {
      const transcriptPath = writeTranscript([customTitle('wests')]);
      const { config, inference, persistSessionTitle, setTopic } =
        createConfig(transcriptPath);

      await autoNameSessionFromPlan('Implement the plan.', config);

      expect(inference).not.toHaveBeenCalled();
      expect(setTopic).not.toHaveBeenCalled();
      expect(persistSessionTitle).not.toHaveBeenCalled();
    });

    // 【補足】同じセッションに custom-title が複数あれば最新のものを見る（いずれにせよユーザー指定なので生成しない）。
    it('uses the latest custom title record of the session', async () => {
      const transcriptPath = writeTranscript([
        customTitle('SSO email direct authorization'),
        customTitle('wests'),
      ]);
      const { config, persistSessionTitle } = createConfig(transcriptPath);

      await autoNameSessionFromPlan('Implement the plan.', config);

      expect(persistSessionTitle).not.toHaveBeenCalled();
    });

    // 【補足】transcript に別セッションの custom-title が混ざっていても、このセッションのものとはみなさない。
    it('ignores custom titles that belong to another session', async () => {
      const transcriptPath = writeTranscript([
        { type: 'custom-title', sessionId: 'other', customTitle: 'other' },
      ]);
      const { config, persistSessionTitle } = createConfig(transcriptPath);

      await autoNameSessionFromPlan('Implement the plan.', config);

      expect(persistSessionTitle).toHaveBeenCalledWith(
        'Refactor auth pipeline',
      );
    });

    // 【補足】競合状態（race condition）の検証: LLM で名前を生成している間にユーザーが /rename した場合、
    // 生成後にもう一度 transcript を確認し、ユーザーのタイトルを上書きしないこと。
    it('does not overwrite a custom title written while the name is generated', async () => {
      const transcriptPath = writeTranscript([]);
      const { config, inference, persistSessionTitle, setTopic } =
        createConfig(transcriptPath, {
          onInference: () =>
            fs.appendFileSync(
              transcriptPath,
              JSON.stringify(customTitle('wests')) + '\n',
            ),
        });

      await autoNameSessionFromPlan('Implement the plan.', config);

      expect(inference).toHaveBeenCalledTimes(1);
      expect(setTopic).not.toHaveBeenCalled();
      expect(persistSessionTitle).not.toHaveBeenCalled();
    });
  });
});
