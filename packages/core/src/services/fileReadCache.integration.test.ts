/**
 * Integration tests for the FileReadCache short-circuit. Real
 * filesystem, real ReadFileTool, real microcompactHistory — verify
 * that the placeholder fast-path stays correct under history rewrites.
 *
 * 日本語
 * FileReadCache による読み取り省略（short-circuit）の統合テスト。実際のファイルシステム、実際の
 * ReadFileTool、実際の microcompactHistory を使い、会話履歴が書き換えられても「プレースホルダーで
 * 返す高速経路」が正しく保たれることを検証する。
 * 【補足】このファイルの役割と背景: FileReadCache は「既に読んだ未変更ファイル」を再度 Read されたとき、本文の代わりに
 * 「以前と同じ内容です（file_unchanged）」というプレースホルダーを返してトークンを節約する。
 * しかし microcompact（古いツール結果を履歴から消してコンテキストを節約する処理）で以前の本文が
 * 消えると、プレースホルダーが指す内容がモデルからもう見えなくなる。そのため履歴を書き換えたら
 * キャッシュも clear() する必要がある、という不具合を示すテスト群（【推測】一時ディレクトリ名 repro-3805 から issue #3805 の再現）。
 * 1 つ目と 3 つ目は「キャッシュをクリアしないとどうなるか（修正前の挙動）」を、2 つ目は修正
 * （cache.clear()）の効果を確認する。
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Content } from '@google/genai';

import { FileReadCache } from './fileReadCache.js';
import { ReadFileTool } from '../tools/read-file.js';
import { microcompactHistory } from './microcompaction/microcompact.js';
import { StandardFileSystemService } from './fileSystemService.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

// 【補足】ReadFileTool が必要とする Config の最小限の偽物を作る。明示したメソッド以外へのアクセスは
// Proxy で「undefined を返す関数」にフォールバックさせ、Config の全メソッドを書かずに済ませている。
// `as never` は型チェックを通すための強制キャスト（テスト専用の手抜き）。
function makeConfig(targetDir: string, cache: FileReadCache, disabled = false) {
  const explicit: Record<string, unknown> = {
    getTargetDir: () => targetDir,
    getProjectRoot: () => targetDir,
    getWorkspaceContext: () => ({
      isPathWithinWorkspace: () => true,
    }),
    storage: {
      getProjectTempDir: () => path.join(targetDir, '.tmp'),
      getProjectDir: () => path.join(targetDir, '.proj'),
      getUserSkillsDirs: () => [],
    },
    getFileReadCache: () => cache,
    getFileReadCacheDisabled: () => disabled,
    getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
    getFileFilteringOptions: () => ({}),
    getDebugMode: () => false,
    getFileSystemService: () => new StandardFileSystemService(),
    getContentGeneratorConfig: () => ({ modalities: {} }),
    getModel: () => 'test-model',
    getTruncateToolOutputLines: () => 2000,
    getTruncateToolOutputThreshold: () => 4_000_000,
    getUsageStatisticsEnabled: () => false,
  };
  return new Proxy(explicit, {
    get(target, prop) {
      if (prop in target)
        return (target as Record<string | symbol, unknown>)[prop];
      // Default: any unknown getter returns undefined-yielding fn. （既定: 未知の getter はすべて undefined を返す関数にする）
      return () => undefined;
    },
  }) as never;
}

describe('FileReadCache integration: read after history rewrite', () => {
  let tmpDir: string;
  let filePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-3805-'));
    filePath = path.join(tmpDir, 'foo.ts');
    fs.writeFileSync(
      filePath,
      'export function hello() {\n  return "world";\n}\n'.repeat(10),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】修正前の不具合の再現: microcompact で履歴から本文が消えた後に同じファイルを Read すると、
  // キャッシュが残っているためプレースホルダー（'Wasted call' を含む文言）が返り、本文が得られない。
  it('returns the file_unchanged placeholder on a follow-up Read after microcompact, exposing why the cache must be cleared on history rewrite', async () => {
    const cache = new FileReadCache();
    const config = makeConfig(tmpDir, cache);
    const tool = new ReadFileTool(config);

    // STEP 1 — first real Read populates the cache. （手順 1 ― 最初の実際の Read がキャッシュに登録する）
    const r1 = await tool.buildAndExecute(
      { file_path: filePath },
      new AbortController().signal,
    );
    expect(typeof r1.llmContent).toBe('string');
    expect(r1.llmContent as string).toContain('export function hello');
    expect(cache.size()).toBe(1);

    // STEP 2 — build a conversation history mirroring real flow:
    // 6 prior read_file functionResponses with the foo.ts content.
    // microcompact's keepRecent=1 will clear the oldest 5.
    // 手順 2 ― 実際の流れを模した会話履歴を作る: foo.ts の内容を持つ read_file の functionResponse を 6 つ。
    // microcompact は keepRecent=1 なので古い 5 つを消去する。
    const history: Content[] = [];
    for (let i = 0; i < 6; i++) {
      history.push(
        content('model', fnCall('read_file', { file_path: filePath })),
      );
      history.push(
        content(
          'user',
          fnResponse('read_file', { output: r1.llmContent as string }),
        ),
      );
    }

    // STEP 3 — microcompact fires (>60min idle). （手順 3 ― microcompact が発動する（60 分超の放置））
    const mcResult = microcompactHistory(history, Date.now() - 90 * 60_000, {
      toolResultsThresholdMinutes: 60,
      toolResultsNumToKeep: 1,
    });
    expect(mcResult.meta).toBeDefined();
    expect(mcResult.meta!.toolsCleared).toBe(5);

    // Confirm: most foo.ts content has been wiped from history. （確認: foo.ts の内容のほとんどが履歴から消されている）
    const fooContentEntries = mcResult.history.filter((c) =>
      c.parts?.some((p) => {
        const out = p.functionResponse?.response?.['output'];
        return typeof out === 'string' && out.includes('export function hello');
      }),
    );
    // Only 1 fresh entry remains; the other 5 are placeholders. （新しいエントリーが 1 つだけ残り、他の 5 つはプレースホルダー）
    expect(fooContentEntries).toHaveLength(1);

    // STEP 4 — pre-fix code path: cache is NOT cleared after microcompact.
    // User reads foo.ts again. File on disk is unchanged.
    // 手順 4 ― 修正前のコード経路: microcompact の後にキャッシュがクリアされない。
    // ユーザーが foo.ts を再び読む。ディスク上のファイルは変わっていない。
    const r2 = await tool.buildAndExecute(
      { file_path: filePath },
      new AbortController().signal,
    );

    // THE BUG: returned content is the placeholder, NOT the real file. （これが不具合: 返る内容は本物のファイルではなくプレースホルダー）
    expect(r2.llmContent as string).toContain('Wasted call');
    expect(r2.llmContent as string).not.toContain('export function hello');

    // The model now has:
    //   - history: 5 entries are [Old tool result content cleared],
    //              1 entry has real content (the most-recent kept one)
    //   - fresh tool response: a placeholder pointing at "earlier in
    //     this conversation" — which is partly true (1 entry remains)
    //     but if the LLM trusted the placeholder and discarded the
    //     last surviving entry, the bytes are unrecoverable.
    //
    // In a longer chain (e.g. 20 reads, keep 1, microcompact clears
    // 19), the surviving entry might not even be foo.ts — it would be
    // whatever was read most recently. Then the placeholder points at
    // ZERO bytes the model can find.
    //
    // 日本語
    // この時点でモデルが持っているもの:
    //   - 履歴: 5 件は [Old tool result content cleared]（古いツール結果は消去済み）、
    //           1 件だけ本物の内容がある（残された最新のもの）
    //   - 新しいツール応答: 「この会話の以前の部分」を指すプレースホルダー ― 一部は正しい（1 件残っている）が、
    //     LLM がプレースホルダーを信じて最後に残ったエントリーを捨てたら、内容は復元できない。
    //
    // もっと長い連鎖（例: 20 回読んで 1 件残し、microcompact が 19 件消す）では、残ったエントリーが
    // foo.ts ですらないかもしれない ― 最後に読んだ何かになる。そうなるとプレースホルダーは、モデルが
    // 見つけられる内容が 0 バイトの場所を指すことになる。
  });

  // 【補足】修正の確認: cache.clear() した後なら、未変更の同じファイルを再度 Read しても本物の内容が返る。
  // 本番では履歴を書き換える処理（microcompact や会話圧縮）の後にキャッシュをクリアする。
  it('after cache.clear(), a follow-up Read of the same unchanged file re-emits the real bytes', async () => {
    const cache = new FileReadCache();
    const config = makeConfig(tmpDir, cache);
    const tool = new ReadFileTool(config);

    const r1 = await tool.buildAndExecute(
      { file_path: filePath },
      new AbortController().signal,
    );
    expect(r1.llmContent as string).toContain('export function hello');

    // The fix. （これが修正）
    cache.clear();

    const r2 = await tool.buildAndExecute(
      { file_path: filePath },
      new AbortController().signal,
    );

    expect(r2.llmContent as string).toContain('export function hello');
    expect(r2.llmContent as string).not.toContain('Wasted call');
  });

  it('worst case: when microcompact removes every prior read of a file, the placeholder leaves zero recoverable bytes for the model', async () => {
    // This is the worst-case version: many reads, microcompact clears
    // everything, the surviving entry is a different file. The placeholder
    // then points the model at content that no longer exists anywhere
    // in its reachable context.
    //
    // 日本語
    // 最悪のケース: 何度も読み、microcompact がすべて消し、残ったエントリーは別のファイル。
    // するとプレースホルダーは、モデルが到達できるコンテキストのどこにも存在しない内容を指してしまう。
    const cache = new FileReadCache();
    const config = makeConfig(tmpDir, cache);
    const tool = new ReadFileTool(config);

    const otherPath = path.join(tmpDir, 'other.ts');
    fs.writeFileSync(otherPath, 'unrelated\n');

    // Read foo.ts (target file). （foo.ts（対象ファイル）を読む）
    await tool.buildAndExecute(
      { file_path: filePath },
      new AbortController().signal,
    );

    // Build history: 1 foo.ts read, then 1 other.ts read (kept). （履歴を作る: foo.ts の読み取り 1 回、続いて other.ts の読み取り 1 回（こちらが残る））
    const fooContent = fs.readFileSync(filePath, 'utf-8');
    const history: Content[] = [
      content('model', fnCall('read_file', { file_path: filePath })),
      content('user', fnResponse('read_file', { output: fooContent })),
      content('model', fnCall('read_file', { file_path: otherPath })),
      content('user', fnResponse('read_file', { output: 'unrelated\n' })),
    ];

    const mc = microcompactHistory(history, Date.now() - 90 * 60_000, {
      toolResultsThresholdMinutes: 60,
      toolResultsNumToKeep: 1,
    });
    expect(mc.meta!.toolsCleared).toBe(1);

    // foo.ts content is gone from history; only other.ts remains. （foo.ts の内容は履歴から消え、other.ts だけが残る）
    const surviving = mc.history
      .flatMap((c) => c.parts ?? [])
      .map((p) => p.functionResponse?.response?.['output'])
      .filter((o): o is string => typeof o === 'string');
    expect(surviving.some((o) => o.includes('export function hello'))).toBe(
      false,
    );

    // Now Read foo.ts again — pre-fix, cache returns placeholder. （ここで foo.ts を再び読む ― 修正前はキャッシュがプレースホルダーを返す）
    const r = await tool.buildAndExecute(
      { file_path: filePath },
      new AbortController().signal,
    );

    expect(r.llmContent as string).toContain('Wasted call');
    // Total foo.ts content reachable to the model:
    //   history → 0 bytes
    //   fresh tool result → placeholder, 0 bytes
    // The model literally cannot recover the file contents.
    //
    // 日本語
    // モデルが到達できる foo.ts の内容の合計:
    //   履歴 → 0 バイト
    //   新しいツール結果 → プレースホルダー、0 バイト
    // モデルはファイルの内容を文字どおり復元できない。
  });
});
