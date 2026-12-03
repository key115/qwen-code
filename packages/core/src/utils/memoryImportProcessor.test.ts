/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  processImports,
  validateImportPath,
  type ImportedFileNotification,
  type ProcessImportsOptions,
} from './memoryImportProcessor.js';

// 【補足】このファイルの役割: memoryImportProcessor.ts のテスト。
// QWEN.md / AGENTS.md などのメモリ（指示）ファイルには `@./other.md` と書いて別ファイルの内容を
// 取り込む（import する）機能がある。processImports はその `@パス` を展開してファイル内容を差し込み、
// 取り込み関係のツリー（importTree）も返す。呼び出し元はメモリファイル探索（memoryDiscovery）で、
// 展開結果は最終的にシステムプロンプトに入り LLM に渡る。
// 検証の主な観点:
//   1. 展開結果の形式（'tree' = その場に埋め込み＋開始/終了マーカー、'flat' = ファイルごとに並べる）
//   2. コードブロック／インラインコード内の `@` は展開しない
//   3. 循環 import・最大深さ（maxDepth）・同じファイルの重複取り込みの扱い
//   4. ファイルが無い場合は黙って元の文字列を残し、それ以外のエラーはコメントで残す
//   5. プロジェクトルート外や URL など、パストラバーサル（path traversal）を拒否する（validateImportPath）
//   6. 取り込みごとの通知コールバック（onFileImported）が正しい回数・親子関係で呼ばれる
// fs/promises は全面的にモックし、実ファイルは使わない。

// Platform-agnostic test paths: the first segment is kept as is (it may be a
// Windows absolute path); a later segment starting with a separator is
// appended without doubling it, others are joined.
//
// 日本語
// OS に依存しないテスト用パスを作る。先頭の要素はそのまま使い（Windows の絶対パスの場合もある）、
// 2 つ目以降で区切り文字から始まる要素は区切りを重複させずに連結し、それ以外は path.join で結合する。
function testPath(...segments: string[]): string {
  let result = segments[0];
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].startsWith('/') || segments[i].startsWith('\\')) {
      result = path.normalize(result.replace(/[\\/]+$/, '') + segments[i]);
    } else {
      result = path.join(result, segments[i]);
    }
  }
  return path.normalize(result);
}

// 【補足】fs/promises を自動モック（全関数が何もしない vi.fn になる）。vi.mocked は型付けのための
// ヘルパーで、mockedFs.readFile.mockResolvedValue(...) などをエラーなく書けるようにする。
vi.mock('fs/promises');
const mockedFs = vi.mocked(fs);

// 【補足】テスト中は console を差し替えて出力を抑え、呼ばれたかを検証する。afterEach で元に戻すため保存しておく。
const originalConsole = {
  warn: console.warn,
  error: console.error,
  debug: console.debug,
};

const BASE = testPath('test', 'path');
const ROOT = testPath('test', 'project');
const SRC = testPath(ROOT, 'src');

// 【補足】Node.js の fs エラーと同じく code プロパティ（'ENOENT' 等）を持つ Error を作る。
const fsError = (message: string, code: string) =>
  Object.assign(new Error(message), { code });

// Every file exists; a single body answers every read, several answer reads in
// order.
// すべてのファイルが存在する扱いにする。本文が 1 つならすべての読み込みにそれを返し、
// 複数なら読み込まれた順に 1 つずつ返す。
// 【補足】ファイル名ではなく「読み込み順」で本文が決まる点に注意。実装は import を後ろから処理するため、
// 期待値の中でファイル名と本文の対応が直感と異なって見える箇所がある（下の tree / flat のテスト参照）。
function serve(first: string, ...rest: string[]) {
  mockedFs.access.mockResolvedValue(undefined);
  if (!rest.length) {
    mockedFs.readFile.mockResolvedValue(first);
    return;
  }
  for (const body of [first, ...rest]) {
    mockedFs.readFile.mockResolvedValueOnce(body);
  }
}

// 【補足】プロジェクトルート ROOT 配下の SRC を基準ディレクトリとして processImports を呼ぶ短縮形。
// ROOT を渡すことで「ルート外への import 禁止」の検証が有効になる。
const inProject = (content: string, format?: 'flat' | 'tree') =>
  processImports(content, SRC, undefined, ROOT, format);

function expectContains(content: string, ...parts: string[]) {
  for (const part of parts) expect(content).toContain(part);
}

describe('memoryImportProcessor', () => {
  beforeEach(() => {
    vi.resetAllMocks(); // clears mock implementations too （モックの実装（戻り値設定）までクリアする）
    Object.assign(console, { warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
    // Default lstat (used by findProjectRoot): nothing exists.
    // lstat の既定動作（findProjectRoot が使う）: 何も存在しない扱いにする。
    // 【補足】プロジェクトルート探索で .git 等が見つからないようにし、テストごとの差異をなくす。
    mockedFs.lstat.mockRejectedValue(fsError('ENOENT', 'ENOENT'));
  });

  afterEach(() => {
    Object.assign(console, originalConsole);
  });

  describe('processImports', () => {
    const PARENT = path.resolve(BASE, 'QWEN.md');

    // Imports ./test.md into QWEN.md with an import-notification hook.
    // 通知フック（onFileImported）を付けて、QWEN.md から ./test.md を取り込む。
    // 【補足】currentFile に親ファイルを指定しているので、通知の parentFilePath が PARENT になるはず。
    const importFromParent = (
      format: 'flat' | 'tree',
      onFileImported: ProcessImportsOptions['onFileImported'],
    ) =>
      processImports(
        'Some content @./test.md more content',
        BASE,
        {
          processedFiles: new Set(),
          maxDepth: 5,
          currentDepth: 0,
          currentFile: PARENT,
        },
        undefined,
        format,
        { onFileImported },
      );

    // 【補足】onFileImported に渡された通知を配列 seen に記録するだけの簡易スパイ。
    const recorder = () => {
      const seen: ImportedFileNotification[] = [];
      const onFileImported = (event: ImportedFileNotification) => {
        seen.push(event);
      };
      return { seen, onFileImported };
    };

    // Imports one file from BASE; checks its markers, body and read path.
    // BASE から 1 ファイルを取り込み、開始/終了マーカー・本文・読み込んだパスを検証する。
    // 【補足】tree 形式では `@./x` の位置が `<!-- Imported from: ... -->` 本文 `<!-- End of import ... -->`
    // に置き換わる（HTML コメントなので Markdown として表示しても見えない）。
    async function importSingle(name: string, body: string) {
      serve(body);
      const { content } = await processImports(
        `Some content @./${name} more content`,
        BASE,
      );
      expect(content).toBe(`Some content <!-- Imported from: ./${name} -->
${body}
<!-- End of import from: ./${name} --> more content`);
      expect(mockedFs.readFile).toHaveBeenCalledWith(
        path.resolve(BASE, `./${name}`),
        'utf-8',
      );
    }

    it('should process basic md file imports', async () => {
      await importSingle('test.md', '# Imported Content\nThis is imported.');
    });

    it('notifies after importing a file', async () => {
      const { seen, onFileImported } = recorder();
      serve('# Imported Content');
      await importFromParent('tree', onFileImported);
      expect(seen).toEqual([
        { filePath: path.resolve(BASE, 'test.md'), parentFilePath: PARENT },
      ]);
    });

    // 【補足】通知コールバックは付随的な処理なので、そこで例外が出ても取り込み自体は失敗扱いにしないこと。
    it('keeps imported content when the import notification callback throws', async () => {
      serve('# Imported Content');
      const result = await importFromParent('tree', () => {
        throw new Error('hook failed');
      });
      expect(result.content).toContain('# Imported Content');
      expect(result.content).not.toContain('Import failed');
    });

    // 【補足】flat 形式で入れ子の import（test.md → nested.md）があるとき、深い方から先に通知され、
    // それぞれの parentFilePath が正しい親（nested.md の親は test.md）になることを確認。
    it('notifies after importing files in flat mode', async () => {
      const { seen, onFileImported } = recorder();
      const importedFile = path.resolve(BASE, 'test.md');
      serve('# Imported Content\n@./nested.md', '# Nested Content');
      await importFromParent('flat', onFileImported);
      expect(seen).toEqual([
        {
          filePath: path.resolve(BASE, 'nested.md'),
          parentFilePath: importedFile,
        },
        { filePath: importedFile, parentFilePath: PARENT },
      ]);
    });

    it('should import non-md files just like md files', async () => {
      await importSingle(
        'instructions.txt',
        '# Instructions\nThis is a text file with markdown.',
      );
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('should handle circular imports', async () => {
      serve('Circular @./main.md content');
      // Simulate that main.md is already being processed.
      // main.md が既に処理中である状況を再現する（currentFile に main.md を指定）。
      const result = await processImports(
        'Content @./circular.md more content',
        BASE,
        {
          processedFiles: new Set<string>(),
          maxDepth: 10,
          currentDepth: 0,
          currentFile: testPath(BASE, 'main.md'),
        },
      );
      // Detected while processing the nested import.
      // 入れ子の import（circular.md → main.md）を処理する途中で循環が検出される。
      // 【補足】検出しないと main.md ⇄ circular.md を無限に展開し続けてしまう。
      expect(result.content).toContain(
        '<!-- File already processed: ./main.md -->',
      );
    });

    it('should silently preserve content when file not found (ENOENT)', async () => {
      const content = 'Content @./nonexistent.md more content';
      mockedFs.access.mockRejectedValue(
        fsError('ENOENT: no such file or directory', 'ENOENT'),
      );
      const result = await processImports(content, BASE);
      // Kept as-is, and nothing is logged for a missing file.
      // 元の文字列のまま残し、ファイルが無いことはログにも出さない。
      // 【補足】`@user` のようなメンションや、import ではない `@` 付きの文字列が普通に書かれうるため、
      // 存在しないパスはエラー扱いにしない。
      expect(result.content).toBe(content);
      expect(console.error).not.toHaveBeenCalled();
    });

    it('should log error for non-ENOENT file access errors', async () => {
      mockedFs.access.mockRejectedValue(fsError('Permission denied', 'EACCES'));
      const result = await processImports(
        'Content @./permission-denied.md more content',
        BASE,
      );
      // Other errors leave an error comment.
      // それ以外のエラー（権限不足など）は、エラー内容を HTML コメントとして残す。
      expect(result.content).toContain(
        '<!-- Import failed: ./permission-denied.md - Permission denied -->',
      );
      expect(console.error).not.toHaveBeenCalled();
    });

    // 【補足】既に最大深さ（currentDepth === maxDepth）に達している場合は、それ以上展開せず元の文字列を返す。
    it('should respect max depth limit', async () => {
      const content = 'Content @./deep.md more content';
      serve('Deep @./deeper.md content');
      const result = await processImports(content, BASE, {
        processedFiles: new Set<string>(),
        maxDepth: 1,
        currentDepth: 1,
      });
      expect(console.warn).not.toHaveBeenCalled();
      expect(result.content).toBe(content);
    });

    // 【補足】基準ディレクトリ外の絶対パスはパストラバーサルとして拒否する。
    // 拒否しないと、メモリファイル経由で /etc 以下など任意のファイルをプロンプトに読み込めてしまう。
    it('should handle absolute paths in imports', async () => {
      serve('Absolute path content');
      const result = await processImports(
        'Content @/absolute/path/file.md more content',
        BASE,
      );
      expect(result.content).toContain(
        '<!-- Import failed: /absolute/path/file.md - Path traversal attempt -->',
      );
    });

    // Puts the middle lines between two real imports, which must be inlined.
    // 本当に展開されるべき 2 つの import の間に middle の行を挟む。
    // 【補足】前後の import は展開され、middle 部分は一切変更されないことを完全一致で検証する。
    async function importAround(...middle: string[]) {
      serve('Imported 1', 'Imported 2');
      const { content } = await inProject(
        [
          'Normal content @./should-import.md',
          ...middle,
          'More content @./should-import2.md',
        ].join('\n'),
      );
      expect(content)
        .toBe(`Normal content <!-- Imported from: ./should-import.md -->
Imported 1
<!-- End of import from: ./should-import.md -->
${middle.join('\n')}
More content <!-- Imported from: ./should-import2.md -->
Imported 2
<!-- End of import from: ./should-import2.md -->`);
    }

    it('should ignore imports inside code blocks', async () => {
      await importAround(
        '```',
        'code block with @./should-not-import.md',
        '```',
      );
    });

    it('should ignore imports inside inline code', async () => {
      await importAround('`code with import @./should-not-import.md`');
    });

    it('should handle nested tokens and non-unique content correctly', async () => {
      // Guards findCodeRegions: it walks the token tree recursively and copes
      // with the same code text appearing twice.
      // findCodeRegions の回帰防止: Markdown のトークンツリーを再帰的にたどること、
      // 同じコード文字列が 2 回現れても正しく扱えることを確認する。
      // 【補足】文字列検索で位置を求める実装だと、2 回目の出現を 1 回目と取り違えて展開してしまう。
      await importAround(
        'Paragraph with `inline code @./should-not-import.md` and more text.',
        'Another paragraph with the same `inline code @./should-not-import.md` text.',
      );
    });

    it('should not process imports in repeated inline code blocks', async () => {
      const content = '`@noimport` and `@noimport`';
      expect((await inProject(content)).content).toBe(content);
    });

    it('should not import when @ is inside an inline code block', async () => {
      const content =
        'We should not ` @import` when the symbol is inside an inline code string.';
      const result = await processImports(content, ROOT);
      expect(result.content).toBe(content);
      expect(result.importTree.imports).toBeUndefined();
    });

    it('should still import valid paths while ignoring non-existent paths', async () => {
      // ./valid.md exists, 中文路径 does not and stays as-is.
      // ./valid.md は存在し、中文路径（中国語のパス）は存在しないので元のまま残る。
      // 【補足】access の 1 回目は成功、2 回目は ENOENT を返すように順番で設定している。
      mockedFs.access
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(fsError('ENOENT', 'ENOENT'));
      mockedFs.readFile.mockResolvedValue('Valid imported content');
      const result = await processImports(
        '使用 @./valid.md 文件和 @中文路径 注解',
        BASE,
      );
      expectContains(
        result.content,
        'Valid imported content',
        '<!-- Imported from: ./valid.md -->',
        '@中文路径',
      );
    });

    it('should import Chinese file names if they exist', async () => {
      serve('这是中文文档的内容');
      const result = await inProject('导入 @./中文文档.md 文件');
      expectContains(
        result.content,
        '这是中文文档的内容',
        '<!-- Imported from: ./中文文档.md -->',
      );
    });

    // 【補足】プロジェクトルート内であれば親ディレクトリ（../）やサブディレクトリからの取り込みは許可し、
    // ルートの外（../../../etc/passwd）は拒否することを、次の 2 テストで確認する。
    it('should allow imports from parent and subdirectories within project root', async () => {
      serve('Parent file content', 'Subdir file content');
      const result = await inProject(
        'Parent import: @../parent.md Subdir import: @./components/sub.md',
      );
      expectContains(
        result.content,
        'Parent file content',
        'Subdir file content',
      );
    });

    it('should reject imports outside project root', async () => {
      const result = await inProject('Outside import: @../../../etc/passwd');
      expect(result.content).toContain(
        '<!-- Import failed: ../../../etc/passwd - Path traversal attempt -->',
      );
    });

    // 【補足】tree 形式の展開結果と importTree（取り込み関係の木構造）を検証する。
    // serve の本文は読み込み順に割り当てられ、実装は後ろの import から処理するため、
    // simple.md に 'Inner content'、inner.md に 'Simple content' が入って見える点に注意
    // （ファイル名と本文の対応はテストの本質ではない）。
    it('should build import tree structure', async () => {
      serve('Nested @./inner.md content', 'Simple content', 'Inner content');
      const result = await processImports(
        'Main content @./nested.md @./simple.md',
        SRC,
      );

      expect(result.content)
        .toBe(`Main content <!-- Imported from: ./nested.md -->
Nested <!-- Imported from: ./inner.md -->
Simple content
<!-- End of import from: ./inner.md --> content
<!-- End of import from: ./nested.md --> <!-- Imported from: ./simple.md -->
Inner content
<!-- End of import from: ./simple.md -->`);

      // No currentFile, so the root is 'unknown'. toContain on paths tolerates
      // absolute/relative differences.
      // currentFile を指定していないので木の根は 'unknown' になる。パスを toContain で比較するのは、
      // 絶対パス／相対パスの違いを許容するため。
      // 【補足】`tree.imports!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
      const tree = result.importTree;
      expect(tree.path).toBe('unknown');
      expect(tree.imports).toHaveLength(2);
      const [nested, simple] = tree.imports!;
      expect(nested.path).toContain(testPath(SRC, 'nested.md'));
      expect(nested.imports).toHaveLength(1);
      expect(nested.imports![0].path).toContain(testPath(SRC, 'inner.md'));
      expect(nested.imports![0].imports).toBeUndefined();
      expect(simple.path).toContain(testPath(SRC, 'simple.md'));
      expect(simple.imports).toBeUndefined();
    });

    // 【補足】flat 形式: 本文に埋め込まず、`--- File: <絶対パス> ---` ～ `--- End of File ---` で囲んだ
    // ファイルの塊を並べる（Claude Code の方式に合わせた形式）。各ファイルは 1 回だけ出力される。
    // 先頭の塊は元の文字列（ファイル名が無いので基準ディレクトリのパス）で、`@` は展開されずそのまま残る。
    it('should produce flat output in Claude-style with unique files in order', async () => {
      serve('Nested @./inner.md content', 'Simple content', 'Inner content');
      const { content } = await inProject(
        'Main @./nested.md content @./simple.md',
        'flat',
      );
      expect(content).toBe(`--- File: ${path.resolve(SRC)} ---
Main @./nested.md content @./simple.md
--- End of File: ${path.resolve(SRC)} ---

--- File: ${path.resolve(SRC, 'simple.md')} ---
Nested @./inner.md content
--- End of File: ${path.resolve(SRC, 'simple.md')} ---

--- File: ${path.resolve(SRC, 'inner.md')} ---
Simple content
--- End of File: ${path.resolve(SRC, 'inner.md')} ---

--- File: ${path.resolve(SRC, 'nested.md')} ---
Inner content
--- End of File: ${path.resolve(SRC, 'nested.md')} ---`);
    });

    it('should not duplicate files in flat output if imported multiple times', async () => {
      serve('Duplicated content');
      const { content } = await inProject(
        'Main @./dup.md again @./dup.md',
        'flat',
      );
      expect(mockedFs.readFile).toHaveBeenCalledTimes(1);
      // The body is present exactly once.
      // 本文がちょうど 1 回だけ含まれること（最初と最後の出現位置が同じ）。
      const firstIndex = content.indexOf('Duplicated content');
      expect(firstIndex).toBeGreaterThan(-1);
      expect(firstIndex).toBe(content.lastIndexOf('Duplicated content'));
    });

    // chain0 -> chain1 -> ..., each importing the next. Returns the indexes of
    // the CHAINn bodies that reached the output.
    // chain0 → chain1 → … と、各ファイルが次のファイルを取り込む連鎖を作る。
    // 出力に本文 CHAINn が含まれたファイルの番号 n の配列を返す。
    // 【補足】readFile はファイル名から番号を取り出して本文を返す（最後のファイルだけ次を import しない）。
    // 戻り値の配列を見れば「どの深さまで展開されたか」が分かる。
    async function chainMarkers(
      format: 'flat' | 'tree',
      maxDepth: number,
      currentDepth: number,
      length = 8,
    ) {
      mockedFs.access.mockReset();
      mockedFs.readFile.mockReset();
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockImplementation(async (file: unknown) => {
        const index = Number(
          path.basename(String(file), '.md').replace('chain', ''),
        );
        return index < length - 1
          ? `CHAIN${index} @./chain${index + 1}.md`
          : `CHAIN${index}`;
      });
      const { content } = await processImports(
        'Root @./chain0.md',
        SRC,
        { processedFiles: new Set(), maxDepth, currentDepth },
        ROOT,
        format,
      );
      return [...Array(length).keys()].filter((i) =>
        content.includes(`CHAIN${i}`),
      );
    }

    it('stops expanding a flat import chain at maxDepth', async () => {
      // The root is depth 0, so chain0..chain2 sit at depths 1..3 and chain2 is
      // the last file allowed to expand its own imports.
      // 根は深さ 0 なので chain0〜chain2 は深さ 1〜3 にあり、自分の import を展開できるのは chain2 が最後。
      expect(await chainMarkers('flat', 3, 0)).toEqual([0, 1, 2]);
    });

    it('applies the same depth limit in flat and tree formats', async () => {
      expect(await chainMarkers('flat', 3, 0)).toEqual(
        await chainMarkers('tree', 3, 0),
      );
    });

    it('spends the same budget in both formats when depth is already partly used', async () => {
      // Entering with 2 of 3 levels already spent leaves one level of budget.
      // The flat path used to start its own counter at 0 and hand out the
      // full limit again, so it expanded two levels further than tree mode.
      // 3 段階のうち 2 段階を既に消費した状態で入ると、残りの予算は 1 段階だけ。
      // 以前の flat 処理は自前のカウンタを 0 から始めて上限をもう一度丸ごと与えていたため、
      // tree 形式より 2 段階深くまで展開してしまっていた。
      const flat = await chainMarkers('flat', 3, 2);
      expect(flat).toEqual(await chainMarkers('tree', 3, 2));
      expect(flat).toEqual([0]);
    });

    it('fully expands a flat import chain that stays within maxDepth', async () => {
      // Passes both before and after the depth guard, on purpose: it pins the
      // other half of the contract so the limit can never be enforced by
      // truncating chains that were always allowed.
      // このテストは深さ制限の修正前でも修正後でも通る（意図的）。契約のもう半分を固定し、
      // 本来許されていた連鎖まで切り詰めることで制限を満たす、という誤った実装を防ぐためのもの。
      expect(await chainMarkers('flat', 5, 0, 3)).toEqual([0, 1, 2]);
    });

    // Root imports x.md directly and via deep0 -> deep1 -> x.md; x.md imports
    // y.md. deep0.md is listed last, so the reverse iteration takes the deep
    // route to x.md first and lands on it exactly at the limit, truncating it.
    // 根は x.md を直接取り込み、さらに deep0 → deep1 → x.md の経路でも取り込む。x.md は y.md を取り込む。
    // deep0.md が最後に書かれているので、後ろから処理する実装は深い経路で先に x.md に到達し、
    // ちょうど深さ上限の位置で x.md を処理するため、その import（y.md）が切り捨てられる。
    // 【補足】図示すると:
    //   Root(0) ─ x.md(1) ─ y.md(2)               ← 浅い経路（y.md まで展開できるはず）
    //        └─ deep0(1) ─ deep1(2) ─ x.md(3)      ← 深い経路（上限 3 で x.md の import は展開不可）
    function importDeepRoute(options?: ProcessImportsOptions) {
      const bodies: Record<string, string> = {
        'deep0.md': 'DEEP0 @./deep1.md',
        'deep1.md': 'DEEP1 @./x.md',
        'x.md': 'XFILE @./y.md',
        'y.md': 'YFILE',
      };
      mockedFs.access.mockReset();
      mockedFs.readFile.mockReset();
      mockedFs.access.mockResolvedValue(undefined);
      mockedFs.readFile.mockImplementation(
        async (file: unknown) => bodies[path.basename(String(file))] ?? '',
      );
      return processImports(
        'Root @./x.md @./deep0.md',
        SRC,
        { processedFiles: new Set(), maxDepth: 3, currentDepth: 0 },
        ROOT,
        'flat',
        options,
      );
    }

    it('re-expands a file first reached by a route at the depth limit', async () => {
      const { content } = await importDeepRoute();
      // x.md is also a direct import of the root at depth 1, so y.md sits well
      // inside the limit and has to survive the deep route having got there
      // first. Tracking a bare "seen" set instead of the depth dropped it.
      // x.md は根から直接（深さ 1）も取り込まれるので、y.md は上限よりかなり内側にあり、
      // 深い経路が先に到達していても残らなければならない。単純な「処理済み」集合で管理していた実装は、
      // 深さを記録しないため y.md を落としていた。
      expect(content).toContain('YFILE');
      // The shallower re-expansion must not emit x.md a second time.
      // 浅い経路で再展開しても、x.md の本文を 2 回出力してはならない。
      expect(content.match(/XFILE/g)).toHaveLength(1);
    });

    it('notifies once for a file a shallower route re-expands', async () => {
      const { seen, onFileImported } = recorder();
      await importDeepRoute({ onFileImported });
      // The notification means "this instruction file was loaded", and x.md is
      // emitted into the flat output once however many routes reach it, so it
      // must be announced once too. Nothing downstream de-duplicates:
      // onFileImported feeds notifyInstructionsLoaded in memoryDiscovery, which
      // forwards every call straight to the consumer.
      // 通知は「この指示ファイルが読み込まれた」という意味であり、x.md は何通りの経路で到達しても flat 出力には
      // 1 回しか出ないので、通知も 1 回でなければならない。後段で重複除去はしない:
      // onFileImported は memoryDiscovery の notifyInstructionsLoaded に渡され、そこは全呼び出しを
      // そのまま利用側へ転送する。
      const announced = seen.map((event) => path.basename(event.filePath));
      expect(announced.filter((name) => name === 'x.md')).toHaveLength(1);
      // Every other file is announced exactly once as well.
      // 他のファイルもそれぞれちょうど 1 回ずつ通知されること。
      expect([...announced].sort()).toEqual([
        'deep0.md',
        'deep1.md',
        'x.md',
        'y.md',
      ]);
    });
  });

  // 【補足】validateImportPath(パス, 基準ディレクトリ, 許可ディレクトリ一覧): import 先が許可ディレクトリの
  // 内側にあるかを判定するセキュリティ上の関門。URL は常に拒否し、相対パスは基準ディレクトリから解決して判定する。
  // `valid` はテストを短く書くためのラッパー（basePath の既定値は base）。
  describe('validateImportPath', () => {
    const base = path.resolve(testPath('base'));
    const allowed = path.resolve(testPath('allowed'));
    const forbidden = path.resolve(testPath('forbidden'));
    const valid = (p: string, allowedPaths: string[], basePath = base) =>
      validateImportPath(p, basePath, allowedPaths);

    it('should reject URLs', () => {
      for (const url of [
        'https://example.com/file.md',
        'http://example.com/file.md',
        'file:///path/to/file.md',
      ]) {
        expect(valid(url, [testPath('allowed')], testPath('base'))).toBe(false);
      }
    });

    it('should allow paths within allowed directories', () => {
      expect(valid('./file.md', [base])).toBe(true);
      // Parent access is fine when the parent is allowed (only testable when
      // base is not a filesystem root).
      // 親ディレクトリが許可されていれば親へのアクセスは問題ない（base がファイルシステムのルートでない
      // ときだけ検証できる）。
      const parentPath = path.dirname(base);
      if (parentPath !== base) {
        expect(valid('../file.md', [parentPath])).toBe(true);
        expect(valid('sub', [base])).toBe(true);
      }
      expect(valid(path.join(allowed, 'nested', 'file.md'), [allowed])).toBe(
        true,
      );
    });

    it('should reject paths outside allowed directories', () => {
      expect(valid(forbidden, [allowed])).toBe(false);
      const toForbidden = path.relative(base, path.join(forbidden, 'file.md'));
      expect(valid(toForbidden, [allowed])).toBe(false);
      // Escaping the base directory.
      // 基準ディレクトリからの脱出（../../ で上へ抜ける）。
      const escaping = path.join('..', '..', 'sensitive', 'file.md');
      expect(valid(escaping, [base])).toBe(false);
    });

    it('should handle multiple allowed directories', () => {
      const both = [
        path.resolve(testPath('allowed1')),
        path.resolve(testPath('allowed2')),
      ];
      const [file1, file2] = both.map((dir) =>
        path.join(dir, 'nested', 'file.md'),
      );
      expect(valid(path.resolve(testPath('other', 'file.md')), both)).toBe(
        false,
      );
      expect(valid(file1, both)).toBe(true);
      expect(valid(file2, both)).toBe(true);
      expect(valid(path.relative(base, file1), both)).toBe(true);
    });

    it('should handle relative paths correctly', () => {
      const parentPath = path.resolve(testPath('parent'));
      expect(valid('file.md', [base])).toBe(true);
      expect(valid('./file.md', [base])).toBe(true);
      // A parent file is blocked unless the parent is allowed.
      // 親ディレクトリのファイルは、親が許可されていない限り拒否される。
      const toParent = path.relative(base, path.join(parentPath, 'file.md'));
      expect(valid(toParent, [base])).toBe(false);
      expect(valid(toParent, [base, parentPath])).toBe(true);
      expect(valid(path.join('nested', 'sub', 'file.md'), [base])).toBe(true);
    });

    it('should handle absolute paths correctly', () => {
      const allowedFile = path.join(allowed, 'file.md');
      expect(valid(allowedFile, [allowed])).toBe(true);
      expect(valid(path.join(allowed, 'nested', 'file.md'), [allowed])).toBe(
        true,
      );
      expect(valid(path.join(forbidden, 'file.md'), [allowed])).toBe(false);
      expect(valid(path.relative(base, allowedFile), [allowed])).toBe(true);
      // Same file reached via different relative segments.
      // 異なる相対パスの書き方（./ や ../ を含む）で同じファイルに到達する場合。
      // 【補足】パスを正規化してから判定しているため、表記が違っても結果は同じになる。
      const dotPath = path.join('.', '..', path.basename(allowed), 'file.md');
      expect(valid(dotPath, [allowed])).toBe(true);
    });
  });
});
