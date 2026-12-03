/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./service.ts の MemoryImportService（選択したセクションを LLM で
// Qwen Code ネイティブのメモリー文書に変換し、メモリールートへ書き込む実行エンジン）のユニットテスト。
// 実際の一時ディレクトリ上でタスクの永続化・ロック・2 相コミット風の公開処理を動かし、
// LLM 呼び出し（propose）だけをモックに差し替えて、次のような性質を検証する:
//   - 冪等性（同じキーの再送信は同じタスク）、重複検出、ユーザーの編集/削除を復元しないこと
//   - キャンセル・リトライ・プロセス再起動後の再開（recover）
//   - ロック喪失（lock compromise）時に他タスクを巻き込まず処理を止めること
//   - 書き込み途中のクラッシュ（rename 前後の失敗）からの回復と、メモリーインデックスの整合性
//   - LLM 呼び出し回数・予約トークンの予算管理
// テスト名の 'added' / 'duplicate' / 'conflict' / 'skipped' / 'failed' は各セクション（item）の処理結果、
// 'completed' / 'partial' / 'cancelled' はタスク全体の状態を表す。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import lockfile from 'proper-lockfile';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { scanAutoMemorySnapshot } from '@qwen-code/qwen-code-core/memory/structured-scan.js';
import { getImportedProjectMemoryRoot } from '@qwen-code/qwen-code-core/memory/import-paths.js';
import { getUserAutoMemoryRoot } from '@qwen-code/qwen-code-core/memory/paths.js';
import { MemoryImportService } from './service.js';
import { digest, previewSource } from './source.js';
import type {
  MemoryImportProposal,
  MemoryImportModelInput,
} from '@qwen-code/qwen-code-core/memory/import-model.js';
// 【補足】node:fs/promises を「本物の実装をそのまま展開したモック」に置き換える。ESM のモジュール名前空間は
// 読み取り専用で vi.spyOn できないため、このように一度モック化しておくと、各テストで
// vi.spyOn(fs, 'rename') などを使って特定のタイミングで失敗を注入できるようになる。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));
// 【補足】LLM が返す想定の「正しいネイティブメモリー文書」。YAML フロントマター（--- で囲まれたメタデータ：
// name / description / type / category / keywords / usage_scenarios）＋本文という Qwen Code の形式。
const doc =
  '---\nname: Review migrations\ndescription: Validate database migrations before rollout\ntype: project\ncategory: testing_standard\nkeywords: [database migrations, rollback checks]\nusage_scenarios: [Reviewing schema migrations]\n---\nValidate rollback paths for every schema migration.\n';
// 【補足】インポート元（Codex の MEMORY.md 相当）のテスト用データ。cwd 行があるので project スコープ候補になる。
const source = {
  version: 1,
  source: 'codex',
  files: [
    {
      path: 'MEMORY.md',
      content:
        '# Database\ncwd: /synthetic/project\nKeep rollback validation for schema migrations.',
    },
  ],
};
// 【補足】各テストごとに作る一時ディレクトリ。runtime はタスク状態の保存先、project は対象プロジェクト。
let root: string;
let runtime: string;
let project: string;
// 【補足】環境変数でメモリーの保存先を一時ディレクトリへ向け、実ユーザーのホーム配下を汚さないようにする。
// QWEN_CODE_MEMORY_LOCAL=0 はプロジェクト内ローカル保存を無効化する設定【推測】。
// vi.stubEnv で設定した環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-import-test-'));
  runtime = path.join(root, 'runtime');
  project = path.join(root, 'project');
  await fs.mkdir(project);
  vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', runtime);
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
// 【補足】Storage.runWithResolvedRuntimeBaseDir() は AsyncLocalStorage を使い、fn の中（その中の非同期処理も含む）で
// 解決されるランタイムディレクトリを runtime に固定する。各テスト本体をこの中で実行することで、
// タスク状態やユーザーメモリーが一時ディレクトリに書かれる。
function context<T>(fn: () => T): T {
  return Storage.runWithResolvedRuntimeBaseDir(runtime, fn);
}
// 【補足】テスト用の MemoryImportService を作るヘルパー。propose 引数は「1 セクション分の提案」を返すモックで、
// 既定では常に doc を 'new'（新規追加）として返す。実際の propose は複数セクションをまとめて受け取るので、
// input.sources の各 id に同じ結果を割り当てて返している。assertActive は常に成功（信頼済み扱い）。
function service(
  propose = vi.fn(
    async (): Promise<MemoryImportProposal> => ({
      decision: 'new',
      reason: 'Durable project knowledge.',
      documents: [doc],
    }),
  ),
) {
  return new MemoryImportService({
    projectRoot: project,
    assertActive: () => {},
    propose: async (input) => {
      const result = await propose();
      return { items: input.sources.map(({ id }) => ({ id, ...result })) };
    },
  });
}
// 【補足】プレビューの最初のセクションを project スコープで選択する、という標準的な選択内容。
const selection = () => [
  { id: previewSource(source).sections[0].id, scope: 'project' },
];
describe('durable memory import', () => {
  // 【補足】既存メモリー文書のフロントマター終端 `---` の後ろに空白があったり、改行が CRLF（Windows 形式）でも、
  // core のネイティブなメタデータ解析が使われ、LLM へ渡す既存メモリー一覧（existing）に
  // 正しく name / type / keywords が JSON で入ることを確認する。indexOnly: true は本文を渡さずインデックス情報だけ
  // 渡す指定（プロンプトのトークン節約）。
  it.each(['LF', 'CRLF'])(
    'uses native metadata parsing with %s closing-fence whitespace',
    (newline) =>
      context(async () => {
        const memory = getImportedProjectMemoryRoot(project);
        await fs.mkdir(memory, { recursive: true });
        let content = doc.replace('\n---\n', '\n--- \n');
        if (newline === 'CRLF') content = content.replaceAll('\n', '\r\n');
        await fs.writeFile(path.join(memory, 'existing.md'), content);
        const input = {
          ...source,
          files: [
            {
              path: 'MEMORY.md',
              content:
                '# Cloud\ncwd: /synthetic/project\nCloud widget deployment.',
            },
          ],
        };
        const propose = vi.fn(async (request: MemoryImportModelInput) => ({
          items: request.sources.map(({ id }) => ({
            id,
            decision: 'skip' as const,
            reason: 'No new facts.',
            documents: [],
          })),
        }));
        const svc = new MemoryImportService({
          projectRoot: project,
          assertActive: () => {},
          propose,
        });
        const task = await svc.submit(
          input,
          [{ id: previewSource(input).sections[0].id, scope: 'project' }],
          'native-metadata',
        );
        expect((await svc.idle(task.id)).items[0].status).toBe('skipped');
        expect(propose).toHaveBeenCalledTimes(1);
        const existing = propose.mock.calls[0][0].existing[0];
        expect(existing.indexOnly).toBe(true);
        expect(JSON.parse(existing.content)).toMatchObject({
          name: 'Review migrations',
          type: 'project',
          keywords: ['database migrations', 'rollback checks'],
        });
      }),
  );

  // 【補足】LLM がスコープ違反の提案（user スコープ指定なのに type: project の文書）を返した場合の挙動。
  //   1. 1 回目は失敗（failed）になる
  //   2. 'new': 不正な提案は proposals.json（提案のジャーナル）に保存されないことを確認
  //      'retained': 古い実装が保存してしまった不正な提案をジャーナルに書き込んでおく（後方互換のシナリオ）
  //   3. 別インスタンス（再起動相当）で retry すると、保存済みの不正提案は再利用されず LLM を再度呼んで成功する
  //   4. 使用量（modelCalls / reservedTokens）はリトライでリセットされず累積される（予算の抜け道を防ぐ）
  it.each(['new', 'retained'])(
    'retries a %s scope-invalid model proposal without resetting usage',
    (mode) =>
      context(async () => {
        const proposed = vi
          .fn()
          .mockResolvedValueOnce({
            decision: 'new',
            reason: 'Invalid user scope.',
            documents: [doc],
          })
          .mockResolvedValue({
            decision: 'new',
            reason: 'Portable knowledge.',
            documents: [doc.replace('type: project', 'type: user')],
          });
        const svc = service(proposed);
        const selected = [{ ...selection()[0], scope: 'user' }];
        const task = await svc.submit(source, selected, 'scope-retry');
        const first = await svc.idle(task.id);
        expect(first.items[0].status).toBe('failed');
        const journal = path.join(
          runtime,
          'memory-import',
          'batches',
          digest(project),
          task.id,
          'proposals.json',
        );
        if (mode === 'new')
          await expect(fs.stat(journal)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        else
          await fs.writeFile(
            journal,
            JSON.stringify([
              {
                scope: 'user',
                sections: [{ id: selected[0].id, key: selected[0].id }],
                baseline: [],
                proposal: {
                  items: [
                    {
                      id: selected[0].id,
                      decision: 'new',
                      reason: 'Legacy invalid scope.',
                      documents: [doc],
                    },
                  ],
                },
              },
            ]),
          );
        const restarted = service(proposed);
        await restarted.retry(task.id);
        const done = await restarted.idle(task.id);
        expect(done.items[0].status).toBe('added');
        expect(proposed).toHaveBeenCalledTimes(2);
        expect(done.usage.modelCalls).toBe(2);
        expect(done.usage.reservedTokens).toBeGreaterThan(
          first.usage.reservedTokens,
        );
      }),
  );

  // 【補足】存在しないタスク ID への retry は ENOENT で拒否され、ディレクトリなどの状態を一切作らないこと。
  // 任意の ID でディスクにゴミを作られないための確認。
  it('does not allocate state for unknown retry IDs', () =>
    context(async () => {
      const svc = service();
      for (const char of ['d', 'e', 'f'])
        await expect(svc.retry(char.repeat(64))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      const owner = path.join(
        runtime,
        'memory-import',
        'batches',
        digest(project),
      );
      expect(await fs.readdir(owner).catch(() => [])).toEqual([]);
    }));

  // 【補足】タスクのロック（proper-lockfile）が途中で失われた場合のフェンシング（fencing: 古い保持者の書き込みを
  // 止めること）の検証。シナリオ:
  //   1. lockfile.lock をスパイし、取得したロックごとに「解放」と「喪失通知（onCompromised）」を外から呼べるようにする
  //   2. タスク A（project）と無関係なタスク B（user）を投入し、両方の propose を gate で止めておく
  //   3. loseLock(): A のロックを解放 → 別の保持者として再取得 → task.json を別内容で上書き → 喪失を通知
  //      'model' ではモデル呼び出し中に、'state write' では A の状態書き込み直後に喪失を起こす
  //   4. 期待: A は以後 task.json を書き換えない（他者が書いた bytes のまま）、B は影響を受けず完了・追加される
  // `let entered!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  // new Promise の resolve を外へ取り出して、テスト側から任意のタイミングで解決する手法（手動ゲート）。
  it.each(['model', 'state write'])(
    'fences a lost task lock during %s without cancelling another task',
    (phase) =>
      context(async () => {
        const locks = new Map<
          string,
          {
            release: () => Promise<void>;
            compromise: () => void;
          }
        >();
        const realLock = lockfile.lock.bind(lockfile);
        vi.spyOn(lockfile, 'lock').mockImplementation(async (file, options) => {
          const release = await realLock(file, options);
          locks.set(file, {
            release,
            compromise: () =>
              options?.onCompromised?.(
                Object.assign(new Error('Synthetic lock loss'), {
                  code: 'ECOMPROMISED',
                }),
              ),
          });
          return release;
        });
        let entered!: () => void;
        const modelEntered = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let enteredUser!: () => void;
        const userEntered = new Promise<void>((resolve) => {
          enteredUser = resolve;
        });
        let proceed!: () => void;
        const gate = new Promise<void>((resolve) => {
          proceed = resolve;
        });
        const svc = new MemoryImportService({
          projectRoot: project,
          assertActive: () => {},
          propose: async (input) => {
            if (input.scope === 'project') entered();
            else enteredUser();
            await gate;
            return {
              items: input.sources.map(({ id }) => ({
                id,
                decision: 'new' as const,
                reason: 'Synthetic knowledge.',
                documents: [
                  input.scope === 'user'
                    ? doc.replace('type: project', 'type: user')
                    : doc,
                ],
              })),
            };
          },
        });
        const a = await svc.submit(source, selection(), 'lost-lock');
        await modelEntered;
        const dir = path.join(
          runtime,
          'memory-import',
          'batches',
          digest(project),
          a.id,
        );
        const file = path.join(dir, 'task.json');
        const held = locks.get(dir)!;
        const replacement = JSON.parse(await fs.readFile(file, 'utf8'));
        replacement.updatedAt = '2030-01-01T00:00:00.000Z';
        replacement.usage = { modelCalls: 17, reservedTokens: 123456 };
        const bytes = JSON.stringify(replacement);
        const realWrite = fs.writeFile;
        let replacementRelease: (() => Promise<void>) | undefined;
        const loseLock = async () => {
          await held.release();
          replacementRelease = await realLock(dir, { realpath: false });
          await realWrite(file, bytes);
          held.compromise();
        };
        if (phase === 'state write')
          vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
            await realWrite(...args);
            if (
              String(args[0]).startsWith(`${file}.`) &&
              String(args[1]).includes('"status":"added"') &&
              !replacementRelease
            )
              await loseLock();
          });
        try {
          const b = await svc.submit(
            source,
            [{ ...selection()[0], scope: 'user' }],
            'unrelated',
          );
          await userEntered;
          if (phase === 'model') await loseLock();
          proceed();
          await svc.idle(a.id);
          const doneB = await svc.idle(b.id);
          expect(replacementRelease).toBeDefined();
          expect(await fs.readFile(file, 'utf8')).toBe(bytes);
          expect(doneB.status).toBe('completed');
          expect(doneB.items[0].status).toBe('added');
        } finally {
          proceed();
          await svc.idle(a.id);
          await replacementRelease?.();
        }
      }),
  );
  // 【補足】プレビューは読み取り専用の処理で、ランタイムディレクトリを作らないことを確認する。
  it('previews without creating a runtime directory', async () => {
    previewSource(source);
    await expect(fs.stat(runtime)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  // 【補足】選択されなかったセクション（Unselected private fact）はタスクに保存されず、取得もできないこと、
  // 選択したセクションはネイティブ文書としてプロジェクトメモリーに公開されることを確認する。
  // 不要な私的情報をランタイムに残さないためのプライバシー観点のテスト。
  it('retains only selected sources and publishes native documents', () =>
    context(async () => {
      const extra = {
        ...source,
        files: [
          {
            path: 'MEMORY.md',
            content: `${source.files[0].content}\n# Other\ncwd: /synthetic/other\nUnselected private fact.`,
          },
        ],
      };
      const svc = service();
      const task = await svc.submit(extra, selection(), 'one');
      const done = await svc.idle(task.id);
      expect(done.items[0].status).toBe('added');
      const snapshot = await scanAutoMemorySnapshot(project, {
        scopes: ['project'],
        uncapped: true,
      });
      expect(snapshot.docs.map((d) => d.body.trim())).toEqual([
        'Validate rollback paths for every schema migration.',
      ]);
      const retained = await svc.source(task.id, selection()[0].id);
      expect(retained.content).not.toContain('Unselected');
      await expect(
        svc.source(task.id, previewSource(extra).sections[1].id),
      ).rejects.toThrow('not found');
    }));
  // 【補足】冪等キー（第 3 引数 'one'）の挙動:
  //   - 同じキー・同じ内容の再送信 → 同じタスク ID を返す
  //   - 別キーで同じ内容 → 新しいタスクだが、既に同じ文書があるので 'duplicate'（LLM 呼び出しも 1 回だけ）
  //   - 同じキーで選択内容が違う → 'different selection' エラー（キーの使い回しミスを検出）
  it('makes repeated submission idempotent and rejects a changed key', () =>
    context(async () => {
      const propose = vi.fn(
        async (): Promise<MemoryImportProposal> => ({
          decision: 'new',
          reason: 'new',
          documents: [doc],
        }),
      );
      const svc = service(propose);
      const task = await svc.submit(source, selection(), 'one');
      await svc.idle(task.id);
      expect((await svc.submit(source, selection(), 'one')).id).toBe(task.id);
      const second = await svc.submit(source, selection(), 'two');
      expect((await svc.idle(second.id)).items[0].status).toBe('duplicate');
      expect(propose).toHaveBeenCalledTimes(1);
      await expect(
        svc.submit(source, [{ ...selection()[0], scope: 'user' }], 'one'),
      ).rejects.toThrow('different selection');
    }));
  // 【補足】インポート済みのメモリーをユーザーが編集（edit）または削除（forget）した後に同じ内容を再インポートしても、
  // 元に戻さず 'conflict' とすることを確認する。ユーザーの意図的な変更をインポートで上書きしないため。
  it.each(['edit', 'forget'])(
    'does not restore %s of an imported record',
    (action) =>
      context(async () => {
        const svc = service();
        const task = await svc.submit(source, selection(), 'one');
        await svc.idle(task.id);
        const snapshot = await scanAutoMemorySnapshot(project, {
          scopes: ['project'],
          uncapped: true,
        });
        const file = snapshot.docs[0].filePath;
        if (action === 'edit')
          await fs.writeFile(
            file,
            doc.replace('every schema', 'only additive schema'),
          );
        else await fs.unlink(file);
        const fresh = service();
        const retry = await fresh.submit(source, selection(), 'two');
        expect((await fresh.idle(retry.id)).items[0].status).toBe('conflict');
        if (action === 'forget')
          await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
        else expect(await fs.readFile(file, 'utf8')).toContain('only additive');
      }),
  );
  // 【補足】LLM の提案に「既存と重複する文書」と「新しい文書」が混在する場合、新しい方だけが追加される
  // （newDocuments が 1、メモリー文書は合計 2 件）ことを確認する。
  it('retains novel documents in a mixed duplicate/new proposal', () =>
    context(async () => {
      const first = service();
      const task = await first.submit(source, selection(), 'first');
      await first.idle(task.id);
      const novel = doc.replace(
        'Validate rollback paths for every schema migration.',
        'Verify replica convergence after migrations.',
      );
      const nextSource = {
        ...source,
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Replication\ncwd: /synthetic/project\nValidate rollback and replica convergence.',
          },
        ],
      };
      const next = service(
        vi.fn(async () => ({
          decision: 'new',
          reason: 'mixed',
          documents: [doc, novel],
        })),
      );
      const batch = await next.submit(
        nextSource,
        [{ id: previewSource(nextSource).sections[0].id, scope: 'project' }],
        'second',
      );
      const result = await next.idle(batch.id);
      expect(result.result?.newDocuments).toBe(1);
      expect(
        (
          await scanAutoMemorySnapshot(project, {
            scopes: ['project'],
            uncapped: true,
          })
        ).docs,
      ).toHaveLength(2);
    }));
  // 【補足】LLM がフロントマターの無い不正な文書を返した場合、何も公開せずタスクは 'partial' になることを確認する。
  it('rejects invalid model documents without publishing memory', () =>
    context(async () => {
      const svc = service(
        vi.fn(async () => ({
          decision: 'new',
          reason: 'bad',
          documents: ['not native'],
        })),
      );
      const task = await svc.submit(source, selection(), 'bad');
      expect((await svc.idle(task.id)).status).toBe('partial');
      expect((await scanAutoMemorySnapshot(project)).docs).toEqual([]);
    }));
  // 【補足】LLM 呼び出し中に（別プロセスなどで）同じ内容の既存メモリーが追加された場合、書き込み直前に
  // 再確認して 'conflict' にすることを確認する。モデル実行前のスナップショットを信用しすぎない設計。
  it('rechecks changes made during model execution', () =>
    context(async () => {
      const svc = service(
        vi.fn(async () => {
          const target = getImportedProjectMemoryRoot(project);
          await fs.mkdir(target, { recursive: true });
          await fs.writeFile(path.join(target, 'existing.md'), doc);
          return { decision: 'new', reason: 'new', documents: [doc] };
        }),
      );
      const task = await svc.submit(source, selection(), 'race');
      expect((await svc.idle(task.id)).items[0].status).toBe('conflict');
    }));
  // 【補足】LLM の失敗（provider offline）がタスクに永続化され、別インスタンス（再起動相当）から retry すると
  // 成功（added）まで進められることを確認する。
  it('persists model failures for explicit retry after restart', () =>
    context(async () => {
      const first = service(
        vi.fn(async () => {
          throw new Error('provider offline');
        }),
      );
      const task = await first.submit(source, selection(), 'retry');
      expect((await first.idle(task.id)).status).toBe('partial');
      const second = service();
      await second.retry(task.id);
      expect((await second.idle(task.id)).items[0].status).toBe('added');
    }));
  // 【補足】最初のワーカーがまだ propose 内で止まっている最中に retry を呼んだ場合の競合テスト。
  it('retries failed items even while the submit worker is still registered', () =>
    context(async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const propose = vi.fn(async (): Promise<MemoryImportProposal> => {
        calls++;
        if (calls === 1) {
          await gate;
          throw new Error('model unavailable');
        }
        return { decision: 'new', reason: 'new', documents: [doc] };
      });
      const svc = service(propose);
      const task = await svc.submit(source, selection(), 'race');
      // The first worker is blocked inside propose; an explicit retry issued
      // now must wait it out, reset the failed item and run again rather
      // than returning early with the failure still pending.
      //
      // 日本語
      // 最初のワーカーは propose の中でブロックされている。この時点で明示的に発行した retry は、
      // そのワーカーの終了を待ち、失敗した項目をリセットしてから再実行しなければならない。
      // 失敗が残ったまま早々に戻ってはいけない。
      const retrying = svc.retry(task.id);
      release();
      const retried = await retrying;
      const done = await svc.idle(retried.id);
      expect(done.items[0].status).toBe('added');
      expect(propose).toHaveBeenCalledTimes(2);
    }));
  // 【補足】LLM 呼び出し中に cancel した場合、モデルの結果が返ってきても公開せず 'cancelled' になり、
  // メモリーが 1 件も書かれないことを確認する（ready で propose 開始を待ち、gate で完了を遅らせる）。
  it('cancels before publication and supports explicit retry', () =>
    context(async () => {
      let entered!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const svc = service(
        vi.fn(async () => {
          entered();
          await gate;
          return { decision: 'new', reason: 'new', documents: [doc] };
        }),
      );
      const task = await svc.submit(source, selection(), 'cancel');
      await ready;
      const cancelled = svc.cancel(task.id);
      release();
      expect((await cancelled).status).toBe('cancelled');
      expect((await scanAutoMemorySnapshot(project)).docs).toEqual([]);
    }));
  // 【補足】同じスコープを対象とする 2 つのサービス（別プロセス相当）が同時に同じ内容を投入しても、
  // ロックで直列化され、一方が 'added'、もう一方が 'duplicate' になる（二重書き込みされない）ことを確認する。
  it('serializes simultaneous batches targeting one scope', () =>
    context(async () => {
      const a = service();
      const b = service();
      const [x, y] = await Promise.all([
        a.submit(source, selection(), 'a'),
        b.submit(source, selection(), 'b'),
      ]);
      const results = await Promise.all([a.idle(x.id), b.idle(y.id)]);
      expect(results.map((t) => t.items[0].status).sort()).toEqual([
        'added',
        'duplicate',
      ]);
    }));
  // 【補足】公開処理（stage-* ディレクトリを imported/ 配下へ rename する瞬間）でクラッシュした場合の回復テスト。
  //   'before': rename 自体が失敗（未公開のまま intent が残る）
  //   'after' : rename は成功したが直後に例外（公開済みだが台帳は intent のまま）
  // どちらでも 1 回目は 'partial' で終わり、別インスタンスで retry すると LLM を呼び直さず（propose は 1 回のみ）
  // 保存済みの提案から公開を再開し、追加数（newDocuments=1）や参照（refs）が元どおり数えられることを確認する。
  // 公開済みかどうかで「重複」と誤判定しないことがポイント。
  it.each(['before', 'after'])(
    'recovers original addition counts when publication fails %s rename',
    (phase) =>
      context(async () => {
        const original = fs.rename;
        let injected = false;
        const rename = vi
          .spyOn(fs, 'rename')
          .mockImplementation(async (from, to) => {
            const publication =
              path.basename(String(from)).startsWith('stage-') &&
              path.basename(path.dirname(String(to))) === 'imported';
            if (publication && !injected) {
              injected = true;
              if (phase === 'after') await original(from, to);
              throw new Error('Synthetic publication interruption');
            }
            return original(from, to);
          });
        try {
          const propose = vi.fn(
            async (): Promise<MemoryImportProposal> => ({
              decision: 'new',
              reason: 'new',
              documents: [doc],
            }),
          );
          const first = service(propose);
          const task = await first.submit(source, selection(), 'recover');
          expect((await first.idle(task.id)).status).toBe('partial');
          const second = service(propose);
          await second.retry(task.id);
          const result = await second.idle(task.id);
          expect(result.items[0].status).toBe('added');
          expect(result.result?.newDocuments).toBe(1);
          expect(result.items[0].refs).toHaveLength(1);
          expect(propose).toHaveBeenCalledTimes(1);
          expect((await scanAutoMemorySnapshot(project)).docs).toHaveLength(1);
        } finally {
          rename.mockRestore();
        }
      }),
  );
  // 【補足】台帳（ledger.json）に intent を書いた直後、公開の直前にユーザーが同じ趣旨のメモリー（user-edit.md）を
  // 追加した、というタイミングを rename のスパイで再現する。期待:
  //   - 公開はせず 'conflict'（メモリーはユーザーの 1 件だけ）
  //   - 台帳から当該 intent が消え、stage-* ディレクトリも残らない（後片付けされる）
  //   - その後の新しいタスクでは改めて追加でき、ユーザーのファイルは変更されない
  it('rechecks native changes after staging and before publication', () =>
    context(async () => {
      const original = fs.rename;
      let injected = false;
      const target = getImportedProjectMemoryRoot(project);
      const rename = vi
        .spyOn(fs, 'rename')
        .mockImplementation(async (from, to) => {
          await original(from, to);
          if (!injected && path.basename(String(to)) === 'ledger.json') {
            injected = true;
            await fs.mkdir(target, { recursive: true });
            await fs.writeFile(
              path.join(target, 'user-edit.md'),
              doc.replace('every schema', 'only additive schema'),
            );
          }
        });
      try {
        const svc = service();
        const task = await svc.submit(source, selection(), 'late-edit');
        expect((await svc.idle(task.id)).items[0].status).toBe('conflict');
        const snapshot = await scanAutoMemorySnapshot(project);
        expect(snapshot.docs).toHaveLength(1);
        expect(snapshot.docs[0].body).toContain('only additive');
        const state = path.join(
          runtime,
          'memory-import',
          'scopes',
          digest(target),
        );
        const ledger = JSON.parse(
          await fs.readFile(path.join(state, 'ledger.json'), 'utf8'),
        );
        expect(ledger[selection()[0].id]).toBeUndefined();
        expect(
          (await fs.readdir(state)).some((entry) => entry.startsWith('stage-')),
        ).toBe(false);
        const next = await svc.submit(source, selection(), 'after-late-edit');
        expect((await svc.idle(next.id)).items[0].status).toBe('added');
        expect(
          await fs.readFile(path.join(target, 'user-edit.md'), 'utf8'),
        ).toBe(doc.replace('every schema', 'only additive schema'));
      } finally {
        rename.mockRestore();
      }
    }));
  // 【補足】公開前に中断して intent が残ったタスクの後、既存メモリーが外部で変わってから新しいタスクを投入した場合、
  // 古い提案を流用せず LLM を呼び直して（propose が 2 回）既存メモリーと突き合わせ直すことを確認する。
  // 外部で追加された external.md は変更されない。
  it('reconsolidates an unpublished interrupted intent against changed memory in a new task', () =>
    context(async () => {
      const original = fs.rename;
      const rename = vi
        .spyOn(fs, 'rename')
        .mockImplementation(async (from, to) => {
          if (path.basename(String(from)).startsWith('stage-'))
            throw new Error('Synthetic interruption before publication');
          return original(from, to);
        });
      const propose = vi.fn(
        async (): Promise<MemoryImportProposal> => ({
          decision: 'new',
          reason: 'new',
          documents: [doc],
        }),
      );
      const svc = service(propose);
      const first = await svc.submit(source, selection(), 'interrupted-intent');
      expect((await svc.idle(first.id)).items[0].status).toBe('failed');
      rename.mockRestore();
      const target = getImportedProjectMemoryRoot(project);
      const edited = doc.replace('every schema', 'only additive schema');
      await fs.writeFile(path.join(target, 'external.md'), edited);
      const next = await svc.submit(
        source,
        selection(),
        'fresh-after-interruption',
      );
      expect((await svc.idle(next.id)).items[0].status).toBe('added');
      expect(propose).toHaveBeenCalledTimes(2);
      expect(await fs.readFile(path.join(target, 'external.md'), 'utf8')).toBe(
        edited,
      );
    }));
  // 【補足】最初のソースで作った記録が次の 5 状態にあるとき、別ソースが同じ本文を提案したらどうなるかを区別する:
  //   - unpublished: intent のまま未公開（stage は残存）→ 実際には何も公開されていないので 'added'
  //   - abandoned: 未公開かつ stage ディレクトリも消えた → 同じく 'added'
  //   - published-edited: 公開済みだが台帳は intent のまま、ユーザーが追記した → 'conflict'（編集を保護）
  //   - published-forgotten: 公開済み（台帳 intent）をユーザーが削除 → 'conflict'（削除を復活させない）
  //   - committed-forgotten: 正常に committed された後ユーザーが削除 → 'conflict'
  // 「公開されたことがあるか」で判定を分け、ユーザーの編集・削除を尊重することの検証。
  it.each([
    'unpublished',
    'abandoned',
    'published-edited',
    'published-forgotten',
    'committed-forgotten',
  ])(
    'distinguishes %s records when another source proposes the same body',
    (state) =>
      context(async () => {
        const original = fs.rename;
        const rename = vi
          .spyOn(fs, 'rename')
          .mockImplementation(async (from, to) => {
            if (
              path.basename(String(from)).startsWith('stage-') &&
              state !== 'committed-forgotten'
            ) {
              if (state.startsWith('published-')) await original(from, to);
              throw new Error('Synthetic interruption at publication');
            }
            return original(from, to);
          });
        const svc = service();
        const first = await svc.submit(source, selection(), 'first-source');
        expect((await svc.idle(first.id)).items[0].status).toBe(
          state === 'committed-forgotten' ? 'added' : 'failed',
        );
        rename.mockRestore();
        const memory = getImportedProjectMemoryRoot(project);
        if (state === 'abandoned')
          await fs.rm(
            path.join(
              runtime,
              'memory-import',
              'scopes',
              digest(memory),
              `stage-${selection()[0].id}`,
            ),
            { recursive: true, force: true },
          );
        const file = path.join(memory, 'imported', selection()[0].id, '0.md');
        if (state === 'published-edited')
          await fs.appendFile(file, '\nUser edit.\n');
        if (state.endsWith('forgotten')) await fs.unlink(file);
        const nextSource = {
          ...source,
          files: [
            {
              path: 'MEMORY.md',
              content:
                '# Another source\ncwd: /synthetic/project\nRemember the migration rollback requirement.',
            },
          ],
        };
        const next = await svc.submit(
          nextSource,
          [{ id: previewSource(nextSource).sections[0].id, scope: 'project' }],
          'second-source',
        );
        expect((await svc.idle(next.id)).items[0].status).toBe(
          state === 'unpublished' || state === 'abandoned'
            ? 'added'
            : 'conflict',
        );
        if (state === 'published-edited')
          expect(await fs.readFile(file, 'utf8')).toBe(doc + '\nUser edit.\n');
        if (state.endsWith('forgotten'))
          await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      }),
  );
  // 【補足】別のサービスインスタンス（別プロセス相当）から cancel しても、実行中のワーカーが公開前にそれを検知して
  // 'cancelled' で止まり、メモリーを書かないことを確認する（キャンセルが永続化された状態経由で伝わる）。
  it('honors cancellation from another service instance before publication', () =>
    context(async () => {
      let entered!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const worker = service(
        vi.fn(async () => {
          entered();
          await gate;
          return { decision: 'new', reason: 'new', documents: [doc] };
        }),
      );
      const task = await worker.submit(source, selection(), 'cross-cancel');
      await ready;
      expect((await service().cancel(task.id)).status).toBe('cancelled');
      release();
      expect((await worker.idle(task.id)).status).toBe('cancelled');
      expect((await scanAutoMemorySnapshot(project)).docs).toEqual([]);
    }));
  // 【補足】ユーザーメモリーのルートが外部ディレクトリ（例: dotfiles 管理）へのシンボリックリンクだった場合、
  // LLM を呼ぶ前（usage が 0 のまま）に 'symlinked memory root' で失敗させ、retry でも同様であることを確認する。
  // リンク先の既存ファイルは変更されず、リンク自体もそのまま残る（勝手に置き換えない）。
  // リンク経由で想定外の場所に書き込むことを防ぐセキュリティ上の検証。
  it('rejects a symlinked user memory root before model usage, including retry', () =>
    context(async () => {
      const external = path.join(root, 'dotfiles-memories');
      await fs.mkdir(external);
      const existing = doc.replace('type: project', 'type: user');
      await fs.writeFile(path.join(external, 'existing.md'), existing);
      const memory = getUserAutoMemoryRoot();
      await fs.mkdir(path.dirname(memory), { recursive: true });
      await fs.symlink(external, memory, 'dir');
      const propose = vi.fn(
        async (): Promise<MemoryImportProposal> => ({
          decision: 'new',
          reason: 'Portable preference.',
          documents: [
            existing.replace(
              'Validate rollback paths for every schema migration.',
              'Prefer concise explanations with runnable examples.',
            ),
          ],
        }),
      );
      const svc = service(propose);
      const task = await svc.submit(
        source,
        [{ ...selection()[0], scope: 'user' }],
        'symlinked-user-root',
      );
      for (const retry of [false, true]) {
        if (retry) await svc.retry(task.id);
        const result = await svc.idle(task.id);
        expect(result.status).toBe('partial');
        expect(result.items[0]).toMatchObject({
          status: 'failed',
          reason: expect.stringContaining('symlinked memory root'),
        });
        expect(result.usage).toEqual({ modelCalls: 0, reservedTokens: 0 });
      }
      expect(propose).not.toHaveBeenCalled();
      expect(await fs.readdir(external)).toEqual(['existing.md']);
      expect(
        await fs.readFile(path.join(external, 'existing.md'), 'utf8'),
      ).toBe(existing);
      expect((await fs.lstat(memory)).isSymbolicLink()).toBe(true);
      expect(
        (await scanAutoMemorySnapshot(project, { scopes: ['user'] })).docs,
      ).toHaveLength(1);
    }));
  // 【補足】タスク状態のバッチディレクトリがシンボリックリンクに差し替えられていたら、読み取り（get）時にも拒否すること。
  it('rejects a symlinked batch directory on reads', () =>
    context(async () => {
      const svc = service();
      const task = await svc.submit(source, selection(), 'symlink');
      await svc.idle(task.id);
      const batches = path.join(runtime, 'memory-import', 'batches');
      const [owner] = await fs.readdir(batches);
      const batch = path.join(batches, owner, task.id);
      const external = path.join(root, 'outside');
      await fs.rename(batch, external);
      await fs.symlink(external, batch, 'dir');
      await expect(svc.get(task.id)).rejects.toThrow(
        'Invalid import state directory',
      );
    }));
  // 【補足】user スコープで選択したセクションはユーザーメモリーにだけ書かれ、プロジェクトメモリーには書かれないこと。
  // （type: feedback はユーザースコープで許される文書種別の 1 つ）
  it('keeps user and project selection separate', () =>
    context(async () => {
      const svc = service(
        vi.fn(async () => ({
          decision: 'new',
          reason: 'portable user preference',
          documents: [doc.replace('type: project', 'type: feedback')],
        })),
      );
      const task = await svc.submit(
        source,
        [{ ...selection()[0], scope: 'user' }],
        'user',
      );
      await svc.idle(task.id);
      expect(
        (await scanAutoMemorySnapshot(project, { scopes: ['project'] })).docs,
      ).toEqual([]);
      expect(
        (await scanAutoMemorySnapshot(project, { scopes: ['user'] })).docs,
      ).toHaveLength(1);
      expect(await fs.stat(getUserAutoMemoryRoot())).toBeDefined();
    }));
});

// 【補足】複数セクションを LLM 呼び出し単位（バッチ）にまとめる処理と、LLM に渡す既存メモリー証拠
// （evidence：重複判定用に添付する既存メモリー）の量を制限する処理のテスト群。
// コンテキストウィンドウとコストを抑えつつ、重複判定に必要な情報は落とさないことが狙い。
describe('bounded project batches', () => {
  // 【補足】count 個のトピックを持つソースを作るヘルパー。separate=true なら各トピックを別プロジェクト（cwd）にする。
  const many = (count: number, separate = false) => ({
    ...source,
    files: [
      {
        path: 'MEMORY.md',
        content: Array.from(
          { length: count },
          (_, i) =>
            `# Topic ${i}\ncwd: /synthetic/${separate ? `project-${i}` : 'project'}\nIndependent durable fact number ${i}.`,
        ).join('\n\n'),
      },
    ],
  });
  // 【補足】プレビューの全セクションを project スコープで選択する。ReturnType<typeof many> は many の戻り値型。
  const selections = (input: ReturnType<typeof many>) =>
    previewSource(input).sections.map(({ id }) => ({ id, scope: 'project' }));
  // 【補足】全ソースを 'skip'（新しい事実なし）とする LLM 応答を作るヘルパー。書き込みを伴わずバッチ分割だけを見たいときに使う。
  const skipped = (input: { sources: Array<{ id: string }> }) => ({
    items: input.sources.map(({ id }) => ({
      id,
      decision: 'skip' as const,
      reason: 'No new facts.',
      documents: [],
    })),
  });
  // 【補足】バッチ分割と見積もりの検証:
  //   1. 同じプロジェクトの 12 セクション → オフライン見積もり（LLM を呼ばないプレビュー）では最大 4 回、
  //      実際には 8 件 + 4 件の 2 回の呼び出しにまとめられる
  //   2. プレビューではランタイムディレクトリを作らない
  //   3. 別プロジェクトの 3 セクションは混ぜず、1 件ずつ 3 回の呼び出しになる
  // 見積もりは決定的（同じ入力なら同じ値）で、ユーザーが実行前にコストを把握できる。
  it('packs same-project sources, separates projects and exposes deterministic offline estimates', () =>
    context(async () => {
      const propose = vi.fn(async (input: MemoryImportModelInput) =>
        skipped(input),
      );
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const input = many(12);
      expect(previewSource(input).estimate.modelCalls).toBe(4);
      await expect(fs.stat(runtime)).rejects.toMatchObject({ code: 'ENOENT' });
      const task = await svc.submit(input, selections(input), 'packed');
      const result = await svc.idle(task.id);
      expect(result.status).toBe('completed');
      expect(propose.mock.calls.map(([input]) => input.sources.length)).toEqual(
        [8, 4],
      );
      expect(result.usage.modelCalls).toBe(2);
      const separate = many(3, true);
      expect(
        previewSource(separate).groups.map(
          (group) => group.estimate.modelCalls,
        ),
      ).toEqual([2, 2, 2]);
      const second = await svc.submit(
        separate,
        selections(separate),
        'separate',
      );
      await svc.idle(second.id);
      expect(
        propose.mock.calls.slice(2).map(([input]) => input.sources.length),
      ).toEqual([1, 1, 1]);
    }));
  // 【補足】ID 順に並べると 2 プロジェクト（alpha / beta）のセクションが交互に現れる入力を作り（前半の expect でそれを確認）、
  // それでもグループごとにまとめて処理され、LLM 呼び出しは 2 回で全 16 件が 'added' になることを確認する。
  // 1 つのグループの処理途中で別グループがベースライン（既存メモリーの状態）を変えると、
  // 「既存メモリーが変わった」と誤判定して conflict が多発してしまうため。
  it('finishes each project batch before another group can change its baseline', () =>
    context(async () => {
      const input = {
        ...source,
        files: [
          {
            path: 'MEMORY.md',
            content: Array.from(
              { length: 16 },
              (_, i) =>
                `# Source ${i}\ncwd: /synthetic/${i % 2 ? 'alpha' : 'beta'}\nIndependent durable fact ${i}.`,
            ).join('\n\n'),
          },
        ],
      };
      const sorted = [...previewSource(input).sections].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      const groups = sorted.map((item) => item.groupId);
      expect(
        groups.some(
          (group, i) =>
            i > 1 &&
            group !== groups[i - 1] &&
            groups.slice(0, i - 1).includes(group),
        ),
      ).toBe(true);
      const propose = vi.fn(async (input: MemoryImportModelInput) => ({
        items: input.sources.map(({ id }) => ({
          id,
          decision: 'new' as const,
          reason: 'Independent fact',
          documents: [
            doc.replace(
              'Validate rollback paths for every schema migration.',
              `Independent fact ${id}.`,
            ),
          ],
        })),
      }));
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const task = await svc.submit(input, selections(input), 'interleaved');
      const result = await svc.idle(task.id);
      expect(result.items.map((item) => item.status)).toEqual(
        Array(16).fill('added'),
      );
      expect(propose).toHaveBeenCalledTimes(2);
    }));
  // 【補足】タスク A の 2 件目の公開を失敗させた後、別タスク B が同じスコープへ書き込み（ベースラインが変化）、
  // それから A を retry した場合に、A のジャーナル（保存済み提案）を再利用して 2 件とも 'added' にできることを確認する。
  // 他タスクの正当な追加を理由に、A の残り作業を conflict 扱いしないための検証。
  it('reuses a journal after another batch commits to the same scope', () =>
    context(async () => {
      const input = many(2);
      const proposeFor = (tag: string) =>
        vi.fn(async (request: MemoryImportModelInput) => ({
          items: request.sources.map(({ id }) => ({
            id,
            decision: 'new' as const,
            reason: `${tag} fact`,
            documents: [
              doc.replace(
                'Validate rollback paths for every schema migration.',
                `${tag} fact ${id}.`,
              ),
            ],
          })),
        }));
      const a = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose: proposeFor('first'),
      });
      const b = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose: proposeFor('second'),
      });
      const original = fs.rename;
      let publications = 0;
      const rename = vi
        .spyOn(fs, 'rename')
        .mockImplementation(async (from, to) => {
          if (
            path.basename(String(from)).startsWith('stage-') &&
            path.basename(path.dirname(String(to))) === 'imported' &&
            ++publications === 2
          )
            throw new Error('Synthetic publication interruption');
          return original(from, to);
        });
      const task = await a.submit(input, selections(input), 'cross-batch-a');
      const first = await a.idle(task.id);
      rename.mockRestore();
      expect(first.items.map((item) => item.status).sort()).toEqual([
        'added',
        'failed',
      ]);
      const other = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content: '# Other\ncwd: /synthetic/project\nAnother durable fact.',
          },
        ],
      };
      const otherTask = await b.submit(
        other,
        selections(other),
        'cross-batch-b',
      );
      expect((await b.idle(otherTask.id)).items[0].status).toBe('added');
      await a.retry(task.id);
      const done = await a.idle(task.id);
      expect(done.items.map((item) => item.status).sort()).toEqual([
        'added',
        'added',
      ]);
    }));
  // 【補足】LLM に渡す既存メモリーの量の制御:
  //   1. 無関係な既存メモリー（色の好み）は本文（HIDDEN_FULL_BODY）を送らず、メタデータのみ（indexOnly）で送る
  //   2. 関連しそうな既存メモリー（large.md）が巨大（40KB）で証拠が 32 KiB を超える場合、LLM を呼ぶ前に
  //      その項目を失敗させ、理由に '32 KiB' を含める（propose の呼び出し回数は 1 回のまま増えない）
  // トークン消費とプロンプト肥大を防ぐための仕組み。
  it('sends metadata instead of unrelated full bodies and rejects excessive evidence before calling the model', () =>
    context(async () => {
      const memory = getUserAutoMemoryRoot();
      await fs.mkdir(memory, { recursive: true });
      const unrelated = doc
        .replaceAll('Review migrations', 'Aquamarine palette')
        .replaceAll(
          'Validate database migrations before rollout',
          'Preferred visual colors',
        )
        .replaceAll(
          'database migrations, rollback checks',
          'color palette, paint settings',
        )
        .replaceAll('Reviewing schema migrations', 'Selecting colors')
        .replace(
          'Validate rollback paths for every schema migration.',
          'HIDDEN_FULL_BODY '.repeat(100),
        );
      await fs.writeFile(
        path.join(memory, 'unrelated.md'),
        unrelated.replace('type: project', 'type: user'),
      );
      const propose = vi.fn(async (input: MemoryImportModelInput) =>
        skipped(input),
      );
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const input = many(1);
      const task = await svc.submit(
        input,
        selections(input).map((item) => ({ ...item, scope: 'user' })),
        'compact',
      );
      await svc.idle(task.id);
      expect(propose).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(propose.mock.calls[0][0])).not.toContain(
        'HIDDEN_FULL_BODY',
      );
      expect(propose.mock.calls[0][0].existing[0].indexOnly).toBe(true);
      await fs.writeFile(
        path.join(memory, 'large.md'),
        unrelated
          .replace('Aquamarine palette', 'Independent durable')
          .replace('HIDDEN_FULL_BODY '.repeat(100), 'x'.repeat(40_000)),
      );
      const second = await svc.submit(
        input,
        selections(input).map((item) => ({ ...item, scope: 'user' })),
        'too-large',
      );
      // A processed source skips the model; a different source must evaluate the context.
      // 処理済みのソースはモデル呼び出しを省略する。別のソースなら（巨大な）コンテキストの評価が必要になる。
      await svc.idle(second.id);
      const changed = many(2);
      const third = await svc.submit(
        changed,
        selections(changed).map((item) => ({ ...item, scope: 'user' })),
        'large-context',
      );
      const done = await svc.idle(third.id);
      expect(done.items.some((item) => item.reason?.includes('32 KiB'))).toBe(
        true,
      );
      expect(propose).toHaveBeenCalledTimes(1);
    }));
  // 【補足】中国語など CJK（空白で単語を区切らない言語）の文章でも、既存メモリーとの関連語マッチが働き、
  // 関連する既存メモリーが本文込み（indexOnly: false）で LLM に渡されることを確認する。
  //   'exact-body': 本文が完全一致 / 'reordered-terms': キーワードの語順を入れ替えた文
  // 空白区切りの単語分割だけだと CJK では一致を見つけられないための回帰テスト。
  it.each(['exact-body', 'reordered-terms'])(
    'includes CJK evidence for %s sources',
    (mode) =>
      context(async () => {
        const memory = getUserAutoMemoryRoot();
        await fs.mkdir(memory, { recursive: true });
        const body = '先检查蓝色图表，再确认灰色背景。';
        const content =
          '---\nname: 发布流程\ndescription: 上线检查与回滚验证\ntype: user\ncategory: testing_standard\nkeywords: [回滚验证, 上线检查]\nusage_scenarios: [上线检查]\n---\n' +
          body +
          '\n';
        await fs.writeFile(path.join(memory, 'existing.md'), content);
        const input = {
          version: 1,
          source: 'codex',
          files: [
            {
              path: 'MEMORY.md',
              content:
                '# 新偏好\n' +
                (mode === 'exact-body' ? body : '先做回滚验证再进行上线检查。'),
            },
          ],
        };
        const propose = vi.fn(async (request: MemoryImportModelInput) =>
          skipped(request),
        );
        const svc = new MemoryImportService({
          projectRoot: project,
          assertActive: () => {},
          propose,
        });
        const task = await svc.submit(
          input,
          [{ id: previewSource(input).sections[0].id, scope: 'user' }],
          'cjk',
        );
        expect((await svc.idle(task.id)).items[0].status).toBe('skipped');
        expect(propose).toHaveBeenCalledTimes(1);
        expect(propose.mock.calls[0][0].existing).toEqual([
          { ref: 'user:existing.md', content, indexOnly: false },
        ]);
      }),
  );
  // 【補足】長いセクションの途中（先頭 32 語の後）にあるキーワード（pnpm lockfile）でも関連既存メモリーとして
  // マッチすること。先頭の一部だけでトークン化していると見落とすための回帰テスト。
  it('matches tokens from the middle of a long source section', () =>
    context(async () => {
      const memory = getUserAutoMemoryRoot();
      await fs.mkdir(memory, { recursive: true });
      const existing =
        '---\nname: pnpm lockfile drift\ndescription: Keep the frozen lockfile reproducible\ntype: user\ncategory: dependency_configuration\nkeywords: [pnpm, lockfile, frozen-lockfile]\nusage_scenarios: [Updating dependencies]\n---\nUse the frozen lockfile in CI.\n';
      await fs.writeFile(path.join(memory, 'existing.md'), existing);
      const filler = (start: number, count: number) =>
        Array.from({ length: count }, (_, i) => `token${start + i}`).join(' ');
      const input = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Workflow\n' +
              `${filler(0, 32)} pnpm lockfile ${filler(32, 80)}`,
          },
        ],
      };
      const propose = vi.fn(async (request: MemoryImportModelInput) =>
        skipped(request),
      );
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const task = await svc.submit(
        input,
        [{ id: previewSource(input).sections[0].id, scope: 'user' }],
        'middle-tokens',
      );
      expect((await svc.idle(task.id)).items[0].status).toBe('skipped');
      expect(propose).toHaveBeenCalledTimes(1);
      expect(propose.mock.calls[0][0].existing).toEqual([
        { ref: 'user:existing.md', content: existing, indexOnly: false },
      ]);
    }));
  // 【補足】既存メモリーが大量にある（成熟したストア）場合に、'review' や 'project' のような一般的な語が
  // 共通しているだけで無関係な文書の本文まで展開して LLM に送らないことを確認する。
  it('does not expand unrelated mature-store bodies for generic shared words', () =>
    context(async () => {
      const memory = getUserAutoMemoryRoot();
      await fs.mkdir(memory, { recursive: true });
      for (let i = 0; i < 40; i++) {
        const content =
          `---\nname: Database migration ${i}\ndescription: Review project changes before release and verify database migrations\ntype: user\ncategory: testing_standard\nkeywords: [database migration, rollback verification]\nusage_scenarios: [Review project configuration before release]\n---\n` +
          'Check transactional constraints and restore ordering. '.repeat(24);
        await fs.writeFile(path.join(memory, `existing-${i}.md`), content);
      }
      const input = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Chart preferences\nReview project changes before release and verify forest green charts on a white background.',
          },
        ],
      };
      const propose = vi.fn(async (request: MemoryImportModelInput) =>
        skipped(request),
      );
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const task = await svc.submit(
        input,
        [{ id: previewSource(input).sections[0].id, scope: 'user' }],
        'generic-words',
      );
      expect((await svc.idle(task.id)).items[0].status).toBe('skipped');
      expect(propose).toHaveBeenCalledTimes(1);
      expect(propose.mock.calls[0][0].existing).toHaveLength(40);
      expect(
        propose.mock.calls[0][0].existing.every((item) => item.indexOnly),
      ).toBe(true);
      expect(JSON.stringify(propose.mock.calls[0][0].existing)).not.toContain(
        'transactional constraints',
      );
    }));
  // 【補足】既存メモリーが 150 件あり、メタデータ一覧だけでもコンテキスト予算を超える場合、
  // LLM に渡す一覧を 1〜149 件に絞り込み、全件メタデータのみ（indexOnly）・合計 32 KiB 以内に収めることを確認する。
  // 既存メモリーが多いユーザーでもインポート自体は失敗せず完了（completed / added）する。
  it('bounds the metadata index when a mature memory store exceeds the context budget', () =>
    context(async () => {
      const memory = getUserAutoMemoryRoot();
      await fs.mkdir(memory, { recursive: true });
      for (let i = 0; i < 150; i++)
        await fs.writeFile(
          path.join(memory, `existing-${i}.md`),
          doc.replace(
            'Validate rollback paths for every schema migration.',
            `Validate rollback paths for every schema migration ${i}.`,
          ),
        );
      const unrelated = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Visual\ncwd: /synthetic/project\nPrefer forest green charts.',
          },
        ],
      };
      const propose = vi.fn(async (input: MemoryImportModelInput) => ({
        items: input.sources.map(({ id }) => ({
          id,
          decision: 'new' as const,
          reason: 'Portable knowledge.',
          documents: [doc.replace('type: project', 'type: user')],
        })),
      }));
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const task = await svc.submit(
        unrelated,
        [{ id: previewSource(unrelated).sections[0].id, scope: 'user' }],
        'bounded-index',
      );
      const done = await svc.idle(task.id);
      expect(done.status).toBe('completed');
      expect(done.items[0].status).toBe('added');
      expect(propose).toHaveBeenCalledTimes(1);
      const existing = propose.mock.calls[0][0].existing;
      expect(existing.length).toBeGreaterThan(0);
      expect(existing.length).toBeLessThan(150);
      expect(existing.every((item) => item.indexOnly)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(existing))).toBeLessThanOrEqual(
        32_768,
      );
    }));
  // 【補足】予算（MEMORY_IMPORT_BUDGET）管理の検証。LLM が毎回失敗する状況で 40 プロジェクト分を投入すると:
  //   1. 呼び出し回数・予約トークンが上限（budget.maxCalls / maxReservedTokens）以内で止まり、
  //      残りの項目は 'budget exhausted' 理由で失敗する
  //   2. 再起動後に retry しても使用量は永続化されたまま（first.usage と同じ）で、LLM は追加で呼ばれない
  // 失敗・リトライを繰り返して課金が無制限に膨らむのを防ぐための検証。
  // 「予約（reservation）」は呼び出し前に見込みトークン数を確保して計上する方式で、失敗しても返却されない。
  it('persists reservations across failed calls, restart and retry and stops at the total limit', () =>
    context(async () => {
      const propose = vi.fn(async () => {
        throw new Error('provider unavailable');
      });
      const create = () =>
        new MemoryImportService({
          projectRoot: project,
          assertActive: () => {},
          propose,
        });
      const input = many(40, true);
      const svc = create();
      const task = await svc.submit(input, selections(input), 'budget');
      const first = await svc.idle(task.id);
      expect(first.status).toBe('partial');
      expect(first.usage.modelCalls).toBeLessThanOrEqual(first.budget.maxCalls);
      expect(first.usage.reservedTokens).toBeLessThanOrEqual(
        first.budget.maxReservedTokens,
      );
      expect(
        first.items.some((item) => item.reason?.includes('budget exhausted')),
      ).toBe(true);
      const calls = propose.mock.calls.length;
      const restarted = create();
      await restarted.retry(task.id);
      const retried = await restarted.idle(task.id);
      expect(retried.usage).toEqual(first.usage);
      expect(propose).toHaveBeenCalledTimes(calls);
    }));
  // 【補足】usage / budget を持たない古い形式の task.json（過去の使用量が不明）を retry した場合、
  // 予算を新たに補充せず 0 とみなして 'budget exhausted' にすることを確認する（LLM は追加で呼ばれない）。
  // 安全側に倒して、古いタスク経由で予算制限をすり抜けられないようにするため。
  it('does not replenish legacy tasks with unknown historical usage', () =>
    context(async () => {
      const propose = vi.fn(async () => {
        throw new Error('unavailable');
      });
      const svc = service(propose);
      const task = await svc.submit(source, selection(), 'legacy-budget');
      await svc.idle(task.id);
      const owners = await fs.readdir(
        path.join(runtime, 'memory-import', 'batches'),
      );
      const file = path.join(
        runtime,
        'memory-import',
        'batches',
        owners[0],
        task.id,
        'task.json',
      );
      const stored = JSON.parse(await fs.readFile(file, 'utf8'));
      delete stored.usage;
      delete stored.budget;
      await fs.writeFile(file, JSON.stringify(stored));
      const restarted = service(propose);
      await restarted.retry(task.id);
      const result = await restarted.idle(task.id);
      expect(propose).toHaveBeenCalledTimes(1);
      expect(result.budget).toEqual({ maxCalls: 0, maxReservedTokens: 0 });
      expect(result.usage).toEqual({ modelCalls: 0, reservedTokens: 0 });
      expect(result.items[0].reason).toContain('budget exhausted');
    }));
  // 【補足】1 回の LLM 呼び出しで得た 2 件分の提案は、公開前にまとめてジャーナル（proposals.json）に保存される。
  // 2 件目の公開で落ちても、再起動後の retry ではジャーナルから再開し、LLM を呼び直さずに（propose は 1 回）
  // 2 件とも 'added' にでき、使用量も増えないことを確認する。
  it('journals a complete batch before publication and resumes remaining sources without another model call', () =>
    context(async () => {
      const input = many(2);
      const propose = vi.fn(async (input: MemoryImportModelInput) => ({
        items: input.sources.map(({ id }: { id: string }) => ({
          id,
          decision: 'new' as const,
          reason: 'new',
          documents: [
            doc.replace(
              'Validate rollback paths for every schema migration.',
              `Distinct fact ${id}.`,
            ),
          ],
        })),
      }));
      const create = () =>
        new MemoryImportService({
          projectRoot: project,
          assertActive: () => {},
          propose,
        });
      const original = fs.rename;
      let publications = 0;
      const rename = vi
        .spyOn(fs, 'rename')
        .mockImplementation(async (from, to) => {
          if (String(from).includes('stage-') && ++publications === 2)
            throw new Error('synthetic crash before second publication');
          return original(from, to);
        });
      const svc = create();
      const task = await svc.submit(input, selections(input), 'resume-batch');
      const first = await svc.idle(task.id);
      expect(first.items.map((item) => item.status)).toEqual([
        'added',
        'failed',
      ]);
      rename.mockRestore();
      const restarted = create();
      await restarted.retry(task.id);
      const done = await restarted.idle(task.id);
      expect(done.items.map((item) => item.status)).toEqual(['added', 'added']);
      expect(propose).toHaveBeenCalledTimes(1);
      expect(done.usage).toEqual(first.usage);
    }));
  // 【補足】別プロジェクトの 2 グループのうち、片方が提案取得後・intent 記録前（stage への書き込み）で失敗し、
  // もう片方は公開された状態から retry するシナリオ。公開済みの文書に対して retry 前に加えた変更で結果が変わる:
  //   - unchanged: 何も変えない → 失敗した方は 'added'
  //   - edited / forgotten / unrelated: 公開済み文書の編集・削除、または無関係な文書の追加 → 'conflict'
  //     （ベースラインが変わったので、古い提案のまま書き込まない）
  // いずれも LLM は 2 回（グループごとに 1 回）だけで、使用量は増えず、ユーザーの変更は保持される。
  // 【推測】失敗した側のスコープの既存メモリーが変化したことを検出して conflict にしている。
  it.each(['unchanged', 'edited', 'forgotten', 'unrelated'])(
    'retries earlier groups after a later group publishes: %s',
    (change) =>
      context(async () => {
        const input = many(2, true);
        const propose = vi.fn(async (request: MemoryImportModelInput) => ({
          items: request.sources.map(({ id }) => ({
            id,
            decision: 'new' as const,
            reason: 'new',
            documents: [
              doc.replace(
                'Validate rollback paths for every schema migration.',
                `Distinct fact ${id}.`,
              ),
            ],
          })),
        }));
        const create = () =>
          new MemoryImportService({
            projectRoot: project,
            assertActive: () => {},
            propose,
          });
        const original = fs.writeFile;
        let interrupted = false;
        const write = vi
          .spyOn(fs, 'writeFile')
          .mockImplementation(async (file, ...args) => {
            if (
              !interrupted &&
              path.basename(path.dirname(String(file))).startsWith('stage-')
            ) {
              interrupted = true;
              throw new Error(
                'Synthetic failure after proposal and before intent',
              );
            }
            return original(file, ...args);
          });
        const svc = create();
        const task = await svc.submit(input, selections(input), 'cross-group');
        const first = await svc.idle(task.id);
        expect(first.items.map((item) => item.status).sort()).toEqual([
          'added',
          'failed',
        ]);
        write.mockRestore();
        const snapshot = await scanAutoMemorySnapshot(project);
        expect(snapshot.docs).toHaveLength(1);
        const file = snapshot.docs[0].filePath;
        const existing = await fs.readFile(file, 'utf8');
        if (change === 'edited')
          await fs.writeFile(file, existing + '\nUser correction.\n');
        if (change === 'forgotten') await fs.unlink(file);
        if (change === 'unrelated')
          await fs.writeFile(
            path.join(getImportedProjectMemoryRoot(project), 'unrelated.md'),
            doc,
          );
        const restarted = create();
        await restarted.retry(task.id);
        const done = await restarted.idle(task.id);
        const retried = done.items.find(
          (item) =>
            item.id ===
            first.items.find((item) => item.status === 'failed')!.id,
        )!;
        expect(retried.status).toBe(
          change === 'unchanged' ? 'added' : 'conflict',
        );
        expect(propose).toHaveBeenCalledTimes(2);
        expect(done.usage).toEqual(first.usage);
        if (change === 'forgotten')
          await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
        else
          expect(await fs.readFile(file, 'utf8')).toBe(
            existing + (change === 'edited' ? '\nUser correction.\n' : ''),
          );
      }),
  );
  // 【補足】LLM の応答に一部のソース ID しか含まれない（3 件中 1 件のみ）不完全な応答は、バッチ全体を不正として
  // 全項目を失敗にし、何も公開せず、同じ呼び出しを繰り返さないことを確認する（部分的な応答を信用しない）。
  it('rejects missing response IDs as a whole batch without repeated calls', () =>
    context(async () => {
      const input = many(3);
      const propose = vi.fn(async (input: MemoryImportModelInput) => ({
        items: [skipped(input).items[0]],
      }));
      const svc = new MemoryImportService({
        projectRoot: project,
        assertActive: () => {},
        propose,
      });
      const task = await svc.submit(input, selections(input), 'bad-ids');
      const done = await svc.idle(task.id);
      expect(done.items.every((item) => item.status === 'failed')).toBe(true);
      expect(propose).toHaveBeenCalledTimes(1);
      expect((await scanAutoMemorySnapshot(project)).docs).toEqual([]);
    }));
  // 【補足】失敗時に記録された reason が、retry 成功後に残らない（プロパティごと消える）ことを確認する。
  // 古いエラー理由が UI に表示され続けるのを防ぐため。
  it('clears the previous failure reason when an explicit retry succeeds', () =>
    context(async () => {
      let fail = true;
      const propose = vi.fn(async (): Promise<MemoryImportProposal> => {
        if (fail) throw new Error('model unavailable');
        return { decision: 'new', reason: '', documents: [doc] };
      });
      const svc = service(propose);
      const task = await svc.submit(source, selection(), 'flaky-model');
      const failed = await svc.idle(task.id);
      expect(failed.items[0].status).toBe('failed');
      expect(failed.items[0].reason).toBeTruthy();
      fail = false;
      await svc.retry(task.id);
      const done = await svc.idle(task.id);
      expect(done.items[0].status).toBe('added');
      expect(done.items[0]).not.toHaveProperty('reason');
    }));
  // 【補足】壊れた task.json（JSON でない）を持つバッチがあっても、list() は正常なタスクだけを返し、
  // recover() も例外にならないことを確認する。1 つの破損で全体が使えなくなるのを防ぐ。
  it('isolates a damaged batch directory from listing and recovery', () =>
    context(async () => {
      const svc = service();
      const task = await svc.submit(source, selection(), 'healthy');
      await svc.idle(task.id);
      const ownerState = path.join(
        runtime,
        'memory-import',
        'batches',
        digest(path.resolve(project)),
      );
      const damagedId = 'f'.repeat(64);
      await fs.mkdir(path.join(ownerState, damagedId), { recursive: true });
      await fs.writeFile(
        path.join(ownerState, damagedId, 'task.json'),
        'not json',
      );
      await expect(svc.list()).resolves.toHaveLength(1);
      await expect(svc.recover()).resolves.toBeUndefined();
      // The damaged batch itself still reports its storage failure.
      // 壊れたバッチ自体を直接取得した場合は、引き続きストレージ障害として報告される。
      await expect(svc.get(damagedId)).rejects.toThrow();
    }));
  // 【補足】ランタイムディレクトリの祖先に .git ができた（Git 管理下に入った）後は、recover() が 'Git checkout' で拒否し、
  // 新しいワーカーで LLM を呼ばないことを確認する。インポート元の私的な内容をうっかりコミットさせないための安全策。
  // vi.waitFor は条件が満たされるまで繰り返し待つユーティリティ。最後に release して最初のタスクを片付ける。
  it('refuses to recover batches once the runtime sits inside a Git checkout', () =>
    context(async () => {
      let release!: (value: MemoryImportProposal) => void;
      const parked = new Promise<MemoryImportProposal>((resolve) => {
        release = resolve;
      });
      const admitted = vi.fn(() => parked);
      const first = service(admitted);
      const task = await first.submit(source, selection(), 'git-guard');
      await vi.waitFor(() => expect(admitted).toHaveBeenCalled());
      await fs.mkdir(path.join(root, '.git'));
      const recovered = vi.fn();
      const restarted = service(recovered);
      await expect(restarted.recover()).rejects.toThrow('Git checkout');
      expect(recovered).not.toHaveBeenCalled();
      release({
        decision: 'new',
        reason: 'Durable project knowledge.',
        documents: [doc],
      });
      await first.idle(task.id);
    }));
  // 【補足】MEMORY.md と rollout_summaries/note.md に全く同じ内容のセクションがある場合、両方選択しても
  // 1 件は 'added'、もう 1 件は 'duplicate' となり、新規文書数は 1 であることを確認する（同一内容の二重追加防止）。
  it('reports an identical section from a second file as duplicate, not added', () =>
    context(async () => {
      const duplicated = {
        version: 1,
        source: 'codex',
        files: [
          {
            path: 'MEMORY.md',
            content:
              '# Shared\ncwd: /synthetic/project\nShared durable fact.\n# Pointer\ncwd: /synthetic/project\nSee rollout_summaries/note.md',
          },
          {
            path: 'rollout_summaries/note.md',
            content: '# Shared\ncwd: /synthetic/project\nShared durable fact.',
          },
        ],
      };
      const sections = previewSource(duplicated).sections.filter(
        (section) => section.title === 'Shared',
      );
      expect(sections).toHaveLength(2);
      expect(sections[0].content).toBe(sections[1].content);
      const svc = service();
      const task = await svc.submit(
        duplicated,
        sections.map((section) => ({ id: section.id, scope: 'project' })),
        'identical-text',
      );
      const done = await svc.idle(task.id);
      expect(done.items.map((item) => item.status).sort()).toEqual([
        'added',
        'duplicate',
      ]);
      expect(done.result?.newDocuments).toBe(1);
    }));
});
