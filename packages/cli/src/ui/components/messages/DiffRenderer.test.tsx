/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: unified diff 形式（git diff の出力形式）の文字列を受け取り、行番号・
// +/- 記号・シンタックスハイライト付きで端末に描画する DiffRenderer.tsx のテスト。
// ファイル編集ツール（edit / write_file）の確認ダイアログや結果表示で使われる。
// - 新規ファイルは全体を colorizeCode() でハイライトし、拡張子から言語を推定すること
// - 既存ファイルの差分は 1 行ずつ描画すること
// - 離れた hunk（差分のかたまり）の間に区切り線（═）を出すこと、狭い幅/低い高さでの折り返しと省略
// - 設定 ui.showLineNumbers による行番号の表示切り替えと、コピー時に行番号を含めないこと
// を検証する。OverflowProvider は表示しきれない内容があることを親に伝えるコンテキストで、
// DiffRenderer の内部（MaxSizedBox）が必要とするため全テストで包んでいる。
// describe/it/beforeEach は vitest の globals 設定で import なしに使える。
import { OverflowProvider } from '../../contexts/OverflowContext.js';
import { render } from 'ink-testing-library';
import { DiffRenderer } from './DiffRenderer.js';
import * as CodeColorizer from '../../utils/CodeColorizer.js';
import { vi } from 'vitest';
import type { LoadedSettings } from '../../../config/settings.js';
import { getScreenBuffer } from '../../selection/screen-buffer.js';
import { getSelectedText } from '../../selection/selection-text.js';

// 【補足】行番号表示を有効にした最小限の設定オブジェクト。本物の LoadedSettings（設定ファイル群を
// 読み込んだ結果）を作らず、DiffRenderer が読む merged.ui.showLineNumbers だけを与えている。
const mockSettings: LoadedSettings = {
  merged: {
    ui: {
      showLineNumbers: true,
    },
  },
} as LoadedSettings;

describe('<OverflowProvider><DiffRenderer /></OverflowProvider>', () => {
  // 【補足】vi.spyOn は本物の実装を残したまま呼び出しを記録する（Mockito の spy に相当）。
  // どの引数（コード・言語名・幅・設定）で colorizeCode が呼ばれたかを検証するために使う。
  const mockColorizeCode = vi.spyOn(CodeColorizer, 'colorizeCode');

  beforeEach(() => {
    mockColorizeCode.mockClear();
  });

  // 【補足】描画結果に 'GAP_INDICATOR' というプレースホルダーが含まれていれば幅いっぱいの '═' に
  // 置き換えるヘルパー。【推測】区切り線がプレースホルダーで描かれていた頃の名残で、現在の出力は
  // '═' を直接含むため、実質的には出力をそのまま期待値と比較している。
  const sanitizeOutput = (output: string | undefined, contentWidth: number) =>
    output?.replace(/GAP_INDICATOR/g, '═'.repeat(contentWidth));

  // 【補足】新規ファイル（--- /dev/null）の差分は「追加行だけ」なので、diff 記号を外して
  // ファイル全体をまとめてハイライトする。拡張子 .py から言語 'python' を推定できることを確認する。
  it('should call colorizeCode with correct language for new file with known extension', () => {
    const newFileDiffContent = `
diff --git a/test.py b/test.py
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/test.py
@@ -0,0 +1 @@
+print("hello world")
`;
    render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={newFileDiffContent}
          filename="test.py"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    expect(mockColorizeCode).toHaveBeenCalledWith(
      'print("hello world")',
      'python',
      undefined,
      80,
      { settings: mockSettings, tabWidth: 4 },
    );
  });

  it('should call colorizeCode with null language for new file with unknown extension', () => {
    const newFileDiffContent = `
diff --git a/test.unknown b/test.unknown
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/test.unknown
@@ -0,0 +1 @@
+some content
`;
    render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={newFileDiffContent}
          filename="test.unknown"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    expect(mockColorizeCode).toHaveBeenCalledWith(
      'some content',
      null,
      undefined,
      80,
      { settings: mockSettings, tabWidth: 4 },
    );
  });

  it('should call colorizeCode with null language for new file if no filename is provided', () => {
    const newFileDiffContent = `
diff --git a/test.txt b/test.txt
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/test.txt
@@ -0,0 +1 @@
+some text content
`;
    render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={newFileDiffContent}
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    expect(mockColorizeCode).toHaveBeenCalledWith(
      'some text content',
      null,
      undefined,
      80,
      { settings: mockSettings, tabWidth: 4 },
    );
  });

  it('should render diff content for existing file (not calling colorizeCode directly for the whole block)', () => {
    const existingFileDiffContent = `
diff --git a/test.txt b/test.txt
index 0000001..0000002 100644
--- a/test.txt
+++ b/test.txt
@@ -1 +1 @@
-old line
+new line
`;
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={existingFileDiffContent}
          filename="test.txt"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    // colorizeCode is used internally by the line-by-line rendering, not for the whole block
    // colorizeCode は 1 行ずつの描画の内部で使われるのであって、ブロック全体に対しては呼ばれない
    expect(mockColorizeCode).not.toHaveBeenCalledWith(
      expect.stringContaining('old line'),
      expect.anything(),
    );
    expect(mockColorizeCode).not.toHaveBeenCalledWith(
      expect.stringContaining('new line'),
      expect.anything(),
    );
    const output = lastFrame();
    const lines = output!.split('\n');
    expect(lines[0]).toBe('1 - old line');
    expect(lines[1]).toBe('1 + new line');
  });

  it('should handle diff with only header and no changes', () => {
    const noChangeDiff = `diff --git a/file.txt b/file.txt
index 1234567..1234567 100644
--- a/file.txt
+++ b/file.txt
`;
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={noChangeDiff}
          filename="file.txt"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    expect(lastFrame()).toContain('No changes detected');
    expect(mockColorizeCode).not.toHaveBeenCalled();
  });

  it('should handle empty diff content', () => {
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent=""
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    expect(lastFrame()).toContain('No diff content');
    expect(mockColorizeCode).not.toHaveBeenCalled();
  });

  it('should render a gap indicator for skipped lines', () => {
    const diffWithGap = `
diff --git a/file.txt b/file.txt
index 123..456 100644
--- a/file.txt
+++ b/file.txt
@@ -1,2 +1,2 @@
 context line 1
-deleted line
+added line
@@ -10,2 +10,2 @@
 context line 10
 context line 11
`;
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={diffWithGap}
          filename="file.txt"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    const output = lastFrame();
    expect(output).toContain('═'); // Check for the border character used in the gap （省略箇所の区切り線の文字を確認）

    // Verify that lines before and after the gap are rendered
    // 省略箇所の前後の行が描画されていることを確認する
    expect(output).toContain('context line 1');
    expect(output).toContain('added line');
    expect(output).toContain('context line 10');
  });

  // 【補足】hunk 間の距離が小さい（MAX_CONTEXT_LINES_WITHOUT_GAP 以下）なら、区切り線を出すと
  // かえって読みにくいので出さない。ここでは 5 行目と 11 行目の間の隙間を想定している。
  it('should not render a gap indicator for small gaps (<= MAX_CONTEXT_LINES_WITHOUT_GAP)', () => {
    const diffWithSmallGap = `
diff --git a/file.txt b/file.txt
index abc..def 100644
--- a/file.txt
+++ b/file.txt
@@ -1,5 +1,5 @@
 context line 1
 context line 2
 context line 3
 context line 4
 context line 5
@@ -11,5 +11,5 @@
 context line 11
 context line 12
 context line 13
 context line 14
 context line 15
`;
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={diffWithSmallGap}
          filename="file.txt"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    const output = lastFrame();
    expect(output).not.toContain('═'); // Ensure no separator is rendered （区切り線が描画されないことを確認）

    // Verify that lines before and after the gap are rendered
    // 隙間の前後の行が描画されていることを確認する
    expect(output).toContain('context line 5');
    expect(output).toContain('context line 11');
  });

  describe('should correctly render a diff with multiple hunks and a gap indicator', () => {
    const diffWithMultipleHunks = `
diff --git a/multi.js b/multi.js
index 123..789 100644
--- a/multi.js
+++ b/multi.js
@@ -1,3 +1,3 @@
 console.log('first hunk');
-const oldVar = 1;
+const newVar = 1;
 console.log('end of first hunk');
@@ -20,3 +20,3 @@
 console.log('second hunk');
-const anotherOld = 'test';
+const anotherNew = 'test';
 console.log('end of second hunk');
`;

    // 【補足】同じ差分を 3 通りの条件で描画し、出力全体を期待値と完全一致で比較する。
    // 1. 幅 80・高さ制限なし: 全行 + hunk 間の区切り線
    // 2. 幅 80・高さ 6: 先頭側を「... first 4 lines hidden ...」として省略し、末尾側を残す
    // 3. 幅 30・高さ 6: 長い行が折り返されて行数が増えるので、省略行数も増える（10 行）
    // 名前の $contentWidth / $height はテストケースのプロパティ値で置き換えられる。
    it.each([
      {
        contentWidth: 80,
        height: undefined,
        expected: ` 1   console.log('first hunk');
 2 - const oldVar = 1;
 2 + const newVar = 1;
 3   console.log('end of first hunk');
════════════════════════════════════════════════════════════════════════════════
20   console.log('second hunk');
21 - const anotherOld = 'test';
21 + const anotherNew = 'test';
22   console.log('end of second hunk');`,
      },
      {
        contentWidth: 80,
        height: 6,
        expected: `... first 4 lines hidden ...
════════════════════════════════════════════════════════════════════════════════
20   console.log('second hunk');
21 - const anotherOld = 'test';
21 + const anotherNew = 'test';
22   console.log('end of second hunk');`,
      },
      {
        contentWidth: 30,
        height: 6,
        expected: `... first 10 lines hidden ...
   ;
21 + const anotherNew = 'test'
   ;
22   console.log('end of
     second hunk');`,
      },
    ])(
      'with contentWidth $contentWidth and height $height',
      ({ contentWidth, height, expected }) => {
        const { lastFrame } = render(
          <OverflowProvider>
            <DiffRenderer
              diffContent={diffWithMultipleHunks}
              filename="multi.js"
              contentWidth={contentWidth}
              availableTerminalHeight={height}
              settings={mockSettings}
            />
          </OverflowProvider>,
        );
        const output = lastFrame();
        expect(sanitizeOutput(output, contentWidth)).toEqual(expected);
      },
    );
  });

  // 【補足】git 形式でなく SVN 形式（Index: 行や ==== 行を含む）のヘッダーでも、hunk を正しく解釈できるか確認する。
  // 期待値の 1 行目で行番号が ' 1' と右寄せなのは、最大行番号 20 の桁数（2 桁）に揃えるため。
  it('should correctly render a diff with a SVN diff format', () => {
    const newFileDiff = `
fileDiff Index: file.txt
===================================================================
--- a/file.txt   Current
+++ b/file.txt   Proposed
--- a/multi.js
+++ b/multi.js
@@ -1,1 +1,1 @@
-const oldVar = 1;
+const newVar = 1;
@@ -20,1 +20,1 @@
-const anotherOld = 'test';
+const anotherNew = 'test';
\\ No newline at end of file  
`;
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={newFileDiff}
          filename="TEST"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    const output = lastFrame();

    expect(output).toEqual(` 1 - const oldVar = 1;
 1 + const newVar = 1;
════════════════════════════════════════════════════════════════════════════════
20 - const anotherOld = 'test';
20 + const anotherNew = 'test';`);
  });

  // 【補足】拡張子のない Dockerfile の新規作成。新規ファイルなので +/- 記号は付かず、行番号と内容だけを出す。
  it('should correctly render a new file with no file extension correctly', () => {
    const newFileDiff = `
fileDiff Index: Dockerfile
===================================================================
--- Dockerfile   Current
+++ Dockerfile   Proposed
@@ -0,0 +1,3 @@
+FROM node:14
+RUN npm install
+RUN npm run build
\\ No newline at end of file  
`;
    const { lastFrame } = render(
      <OverflowProvider>
        <DiffRenderer
          diffContent={newFileDiff}
          filename="Dockerfile"
          contentWidth={80}
          settings={mockSettings}
        />
      </OverflowProvider>,
    );
    const output = lastFrame();
    expect(output).toEqual(`1 FROM node:14
2 RUN npm install
3 RUN npm run build`);
  });

  describe('showLineNumbers setting', () => {
    const diffContent = `
diff --git a/test.txt b/test.txt
index 0000001..0000002 100644
--- a/test.txt
+++ b/test.txt
@@ -1,2 +1,2 @@
-old line 1
+new line 1
 context line 2
`;

    it('should show line numbers by default when settings is undefined', () => {
      const { lastFrame } = render(
        <OverflowProvider>
          <DiffRenderer
            diffContent={diffContent}
            filename="test.txt"
            contentWidth={80}
          />
        </OverflowProvider>,
      );
      const output = lastFrame();
      expect(output).toContain('1 -');
      expect(output).toContain('1 +');
      expect(output).toContain('2  ');
    });

    it('should show line numbers when showLineNumbers is true', () => {
      const mockSettings = {
        merged: {
          ui: {
            showLineNumbers: true,
          },
        },
      } as unknown as LoadedSettings;

      const { lastFrame } = render(
        <OverflowProvider>
          <DiffRenderer
            diffContent={diffContent}
            filename="test.txt"
            contentWidth={80}
            settings={mockSettings}
          />
        </OverflowProvider>,
      );
      const output = lastFrame();
      expect(output).toContain('1 -');
      expect(output).toContain('1 +');
      expect(output).toContain('2  ');
    });

    // 【補足】端末上でマウス選択してコピーしたとき、行番号は貼り付け先で邪魔になるので含めず、
    // +/- 記号は差分の意味を保つために残す。getScreenBuffer で描画済み画面を取得し、
    // getSelectedText で画面全体を選択した場合のコピー文字列を取り出して検証している。
    it('excludes line numbers but keeps diff markers when copied', () => {
      const { stdout } = render(
        <OverflowProvider>
          <DiffRenderer
            diffContent={diffContent}
            filename="test.txt"
            contentWidth={80}
            settings={mockSettings}
          />
        </OverflowProvider>,
      );
      const frame = getScreenBuffer(
        stdout as unknown as NodeJS.WriteStream,
      )!.frame!;
      const copied = getSelectedText(frame, {
        sx: 0,
        sy: 0,
        ex: frame.width - 1,
        ey: frame.height - 1,
      });

      expect(copied).toContain('- old line 1');
      expect(copied).toContain('+ new line 1');
      expect(copied).not.toMatch(/^\d+ [-+]/mu);
    });

    it('should hide line numbers when showLineNumbers is false', () => {
      const mockSettings = {
        merged: {
          ui: {
            showLineNumbers: false,
          },
        },
      } as unknown as LoadedSettings;

      const { lastFrame } = render(
        <OverflowProvider>
          <DiffRenderer
            diffContent={diffContent}
            filename="test.txt"
            contentWidth={80}
            settings={mockSettings}
          />
        </OverflowProvider>,
      );
      const output = lastFrame();
      // Line numbers should not be present
      // 行番号は表示されないはず
      expect(output).not.toMatch(/^\s*\d+\s*[-+]/m);
      // But the content should still be there
      // ただし内容自体は表示されているはず
      expect(output).toContain('old line 1');
      expect(output).toContain('new line 1');
      expect(output).toContain('context line 2');
    });
  });
});
