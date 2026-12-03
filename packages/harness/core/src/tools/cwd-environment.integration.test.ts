/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Bash（ShellTool）で `cd` した後の「現在の作業ディレクトリ（cwd）」が、
// 環境情報の添付（environment attachment）や Read / Edit / Write の相対パス解決と一致し続けることを、
// 実際の bash と一時ディレクトリを使って確認する統合テスト（モックではなく本物のシェルを起動する）。
// - utils/Shell.ts の resetForTest() でシェルの cwd 状態を初期化する。
// - attachments/generators/environment-generators.ts の getEnvironmentAttachments() は、
//   モデルに送る「Primary working directory: ...」等の環境情報と、前回からの変更点を作る。
// cwd が食い違うと、モデルが想定したのと違うファイルを読んだり書き換えたりしてしまうため重要。
// Windows では bash の挙動が異なるため describe.skipIf でスキップする。
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { getEnvironmentAttachments } from '../attachments/generators/environment-generators.js';
import { normalizeMessagesForAPI } from '../protocol/provider/request-converter.js';
import { getCommandQueueSnapshot } from '../services/messageQueueManager.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import { resetForTest } from '../utils/Shell.js';
import { ShellTool } from './shell.js';
import type { ShellToolExecutionData } from './shell-result.js';
import { ReadFileTool } from './read-file.js';
import { EditTool } from './edit.js';
import { ToolRegistry } from './tool-registry.js';
import { WriteFileTool } from './write-file.js';

describe.skipIf(process.platform === 'win32')(
  'Bash cwd and file tools integration',
  () => {
    let root: string;
    let child: string;
    let config: Config | undefined;

    // 【補足】一時ディレクトリ root と、空白を含む子ディレクトリ 'sub dir' を作り、
    // 両方に同名ファイル same.txt（中身は別）を置く。どちらが読まれたかで cwd の解決先を判別するため。
    // fs.realpath は macOS の /tmp → /private/tmp のようなシンボリックリンクを解決し、パス比較を安定させる。
    beforeEach(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'cwd-environment-')),
      );
      child = path.join(root, 'sub dir');
      await fs.mkdir(child);
      await fs.writeFile(path.join(root, 'same.txt'), 'root content');
      await fs.writeFile(path.join(child, 'same.txt'), 'child content');
      vi.stubEnv('SHELL', '/bin/bash');
      resetForTest(root);
    });

    afterEach(async () => {
      await config?.dispose();
      config = undefined;
      resetForTest();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    });

    // 【補足】通常モードと ACP モード（エディタ連携用プロトコル）の両方で、以下の流れを検証する:
    // 1. 最初の環境情報（cwd=root）を履歴として作る。
    // 2. Bash で `cd 'sub dir'` → 環境情報の workingDirectory が child に変わり、変更点（from: root）が記録され、
    //    モデル向けメッセージに「Primary working directory: child (was root)」が入る。
    // 3. 相対パス same.txt の Read / Edit / Write が child 側に作用し、root 側は変わらない。
    // 4. `cd ..` で root に戻ると、環境情報も Read も root 側に戻る。
    // toolRegistry ゲッターを spyOn しているのは、Edit が内部で Read ツールの存在を参照するため【推測】。
    it.each([false, true])(
      'keeps environment, Read, Edit and Write aligned after real cd (ACP=%s)',
      async (acpMode) => {
        config = makeFakeConfig({
          sessionId: randomUUID(),
          targetDir: root,
          cwd: root,
          acpMode,
        });
        const ctx = createAttachmentContext(root);
        ctx.config = config;
        const history = (await getEnvironmentAttachments(ctx)).map(
          createAttachmentMessage,
        );
        const shell = new ShellTool(config);
        const read = new ReadFileTool(config);
        const registry = new ToolRegistry(config);
        registry.registerTool(read);
        vi.spyOn(config, 'toolRegistry', 'get').mockReturnValue(registry);
        const edit = new EditTool(config);
        const write = new WriteFileTool(config);
        const signal = new AbortController().signal;

        const cd = await shell
          .build({ command: "cd 'sub dir' && pwd" })
          .execute(signal);
        expect(cd.error).toBeUndefined();
        expect(cd.llmContent).toContain(child);
        const [environment] = await getEnvironmentAttachments(ctx, history);
        expect(environment.snapshot.workingDirectory).toBe(child);
        expect(environment.changes).toContainEqual({
          field: 'workingDirectory',
          from: root,
        });
        history.push(createAttachmentMessage(environment));
        expect(JSON.stringify(normalizeMessagesForAPI(history))).toContain(
          `Primary working directory: ${child} (was ${root})`,
        );

        const readResult = await read
          .build({ file_path: 'same.txt' })
          .execute(signal);
        expect(readResult.error).toBeUndefined();
        expect(readResult.llmContent).toContain('child content');
        expect(readResult.llmContent).not.toContain('root content');
        const editResult = await edit
          .build({
            file_path: 'same.txt',
            old_string: 'child content',
            new_string: 'edited child',
          })
          .execute(signal);
        expect(editResult.error).toBeUndefined();
        expect(await fs.readFile(path.join(child, 'same.txt'), 'utf8')).toBe(
          'edited child',
        );
        expect(await fs.readFile(path.join(root, 'same.txt'), 'utf8')).toBe(
          'root content',
        );

        const writeResult = await write
          .build({ file_path: 'new.txt', content: 'new child' })
          .execute(signal);
        expect(writeResult.error).toBeUndefined();
        expect(await fs.readFile(path.join(child, 'new.txt'), 'utf8')).toBe(
          'new child',
        );
        await expect(fs.stat(path.join(root, 'new.txt'))).rejects.toMatchObject(
          {
            code: 'ENOENT',
          },
        );

        const back = await shell
          .build({ command: 'cd .. && pwd' })
          .execute(signal);
        expect(back.error).toBeUndefined();
        const [returned] = await getEnvironmentAttachments(ctx, history);
        expect(returned.snapshot.workingDirectory).toBe(root);
        const rootRead = await read
          .build({ file_path: 'same.txt' })
          .execute(signal);
        expect(rootRead.error).toBeUndefined();
        expect(rootRead.llmContent).toContain('root content');
      },
    );

    // 【補足】cwd を引き継ぐのは「成功したフォアグラウンドの cd」だけであることを確認する:
    // - `cd 'sub dir' && false` のようにコマンド全体が失敗したら cwd は変わらない
    // - サブシェル `( ... )` 内の cd は親シェルに影響しない（bash の通常の挙動と同じ）
    // - 単独の `cd 'sub dir'` が成功すれば、次のコマンドの cwd は child になる
    it('carries the working directory forward after a successful foreground cd', async () => {
      config = makeFakeConfig({
        sessionId: randomUUID(),
        targetDir: root,
        cwd: root,
      });
      const shell = new ShellTool(config);
      const signal = new AbortController().signal;

      const failedCd = await shell
        .build({ command: "cd 'sub dir' && false" })
        .execute(signal);
      expect(failedCd.isError).toBe(true);
      expect(
        (await shell.build({ command: 'pwd' }).execute(signal)).llmContent,
      ).toBe(root);

      const inSubshell = await shell
        .build({ command: "(cd 'sub dir' && pwd)" })
        .execute(signal);
      expect(inSubshell.llmContent).toBe(child);
      expect(
        (await shell.build({ command: 'pwd' }).execute(signal)).llmContent,
      ).toBe(root);

      await shell.build({ command: "cd 'sub dir'" }).execute(signal);
      expect(
        (await shell.build({ command: 'pwd' }).execute(signal)).llmContent,
      ).toBe(child);
    });

    // 【補足】先頭が長い sleep のコマンドは自動的にバックグラウンドタスクへ移される（backgroundReason: 'auto'）。
    // AbortSignal.timeout(3000) で 3 秒以内に結果が返ることを担保し、setExecutionIdCallback で受け取った pid を
    // finally で確実に kill して、テスト後にプロセスが残らないようにしている。
    it('registers a leading long sleep as a real background task', async () => {
      config = makeFakeConfig({ sessionId: randomUUID(), targetDir: root, cwd: root });
      const shell = new ShellTool(config);
      let pid: number | undefined;

      try {
        const result = await shell.build({ command: 'sleep 25' }).execute(
          AbortSignal.timeout(3000),
          undefined,
          { setExecutionIdCallback: (executionId) => { pid = executionId; } },
        );
        expect(result.toolUseResult).toMatchObject({
          kind: 'backgrounded',
          backgroundReason: 'auto',
          pid: expect.any(Number),
        });
      } finally {
        if (pid !== undefined) await ShellExecutionService.kill(pid);
      }
    });

    // 【補足】run_in_background: true で起動したコマンドが timeout（1500ms）を超えたら停止され、
    // セッションのコマンドキュー（services/messageQueueManager.ts）に失敗通知（<status>failed</status>）が
    // 1 件だけ届くことを確認する。この通知が次のターンでモデルに伝わる。
    // vi.waitFor は条件が満たされるまで（最大 10 秒）繰り返し評価する。
    // また、バックグラウンドで実行した cd は、フォアグラウンドのシェルの cwd に影響しないことも確認する。
    it('stops a detached Bash command and delivers its deadline notification', async () => {
      const sessionId = randomUUID();
      config = makeFakeConfig({ sessionId, targetDir: root, cwd: root });
      const shell = new ShellTool(config);
      const signal = new AbortController().signal;
      const started = await shell
        .build({
          command: "cd 'sub dir' && pwd && sleep 30",
          description: 'Wait in the child directory',
          run_in_background: true,
          timeout: 1500,
        })
        .execute(signal);
      const data = started.data as ShellToolExecutionData | undefined;
      expect(data).toMatchObject({ kind: 'backgrounded' });
      if (data?.kind !== 'backgrounded' || !data.outputFile) {
        throw new Error('Expected a detached Bash task with an output file.');
      }

      await vi.waitFor(
        () => {
          const notifications = getCommandQueueSnapshot().filter(
            (command) => command.sessionId === sessionId,
          );
          expect(notifications).toHaveLength(1);
          expect(notifications[0]?.prompt).toContain('<status>failed</status>');
          expect(notifications[0]?.prompt).toContain(
            'timed out after 1500 ms. The command was stopped.',
          );
        },
        { timeout: 10000 },
      );
      expect(await fs.readFile(data.outputFile, 'utf8')).toContain(child);
      const afterBackground = await shell
        .build({ command: 'pwd' })
        .execute(signal);
      expect(afterBackground.llmContent).toBe(root);
    });
  },
);
