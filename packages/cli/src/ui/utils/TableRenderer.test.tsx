/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import { renderWithProviders } from '../../test-utils/render.js';
import { TableRenderer, type ColumnAlign } from './TableRenderer.js';
import { HYPERLINK_ENV_KEYS } from './osc8.js';

// 【補足】このファイルの役割: ./TableRenderer.tsx（Markdown の表を罫線付きでターミナルに描く
// Ink コンポーネント。./MarkdownDisplay.tsx から使われる）の単体テスト。
// renderWithProviders()（../../test-utils/render.js）で実際に Ink 描画し、lastFrame()（最後に描画された
// 画面の文字列）を検査する。主な検証観点:
//   1. 罫線・列揃え・全行の表示幅が揃うこと（CJK 全角文字は幅 2、ANSI 色コードは幅 0 として数える）
//   2. 狭い端末での折り返し、さらに狭いときの縦型（"見出し: 値"）表示への切り替え閾値
//   3. セル内のインライン Markdown・ANSI 色・OSC 8 ハイパーリンクの扱いと安全性
//   4. LLM 応答ストリーミング中の表（行が増えていく途中）の表示安定性と高さ制限
describe('<TableRenderer />', () => {
  // Force OSC 8 detection off for every test in this file so cell rendering
  // is deterministic regardless of the developer's terminal. Without this,
  // running the suite from iTerm2 / WezTerm / Kitty leaks escape bytes into
  // table output and any future strict assertion would flake.
  //
  // 日本語
  // このファイルの全テストで OSC 8（端末のハイパーリンク機能）の検出を強制的に無効にし、開発者の
  // 端末に関係なくセルの描画結果が決定的になるようにする。これがないと iTerm2 / WezTerm / Kitty から
  // テストを実行したときに表の出力へエスケープバイトが混入し、厳密な検証が不安定（flaky）になる。
  // 【補足】手順: 元の環境変数と stdout.isTTY を退避 → 各テスト前にハイパーリンク判定に使う環境変数を
  // 削除し isTTY=false にする → 各テスト後に元へ戻す。isTTY は読み取り専用プロパティのため
  // Object.defineProperty で上書きしている。
  const savedEnv = { ...process.env };
  const savedIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    process.env = { ...savedEnv };
    for (const key of HYPERLINK_ENV_KEYS) {
      delete process.env[key];
    }
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: false,
    });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: savedIsTTY,
    });
  });

  // 【補足】TableRenderer を描画して最終フレームの文字列を返すヘルパー。contentWidth は
  // 表に使える端末の桁数（既定 80）、aligns は列ごとの揃え（left / center / right）。
  const renderTable = (
    headers: string[],
    rows: string[][],
    contentWidth = 80,
    aligns?: ColumnAlign[],
  ) => {
    const { lastFrame } = renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        contentWidth={contentWidth}
        aligns={aligns}
      />,
    );
    return lastFrame() ?? '';
  };

  // 【補足】出力を行に分け、\r を除き、空行を捨てる。
  const getVisibleLines = (output: string) =>
    output
      .split('\n')
      .map((line) => line.replace(/\r/g, ''))
      .filter((line) => line.length > 0);

  // 【補足】表が崩れていないことの主要な検証。全行について ANSI コードを除いた（stripAnsi）上で
  // 見た目の幅（stringWidth: 全角は 2 として数える）を測り、すべて同じ幅であることを確認する。
  // 文字数（length）ではなく表示幅で比べないと、CJK や色付き文字で罫線がずれても検出できない。
  const expectAllLinesToHaveSameVisibleWidth = (output: string) => {
    const lines = getVisibleLines(output);
    expect(lines.length).toBeGreaterThan(0);
    const widths = lines.map((line) => stringWidth(stripAnsi(line)));
    expect(new Set(widths).size).toBe(1);
  };

  // 【補足】出力の中で text が現れる位置に効いている「文字色（前景色）」を ANSI コードから復元する。
  // セルが折り返されたとき、2 行目以降にも色が引き継がれているかを検証するために使う。
  // 手順:
  //   1. text を含む行を探し、その行で text が始まる位置を求める。
  //   2. 行頭から text の位置までにある SGR シーケンス（ESC [ 数値;... m。色や太字を指定する制御コード）を
  //      順に読み、最後に有効になった前景色を追跡する。
  //   3. 0（全リセット）/ 39（前景色リセット）なら色なし、30〜37・90〜97 は基本 16 色、
  //      38;5;N は 256 色、38;2;R;G;B は truecolor（24bit 色）として記録する。
  // 戻り値は '31' や '38;5;45' のような色指定文字列。色が効いていなければ undefined。
  const foregroundAtText = (
    output: string,
    text: string,
  ): string | undefined => {
    const line = output
      .split('\n')
      .find((candidate) => stripAnsi(candidate).includes(text));
    expect(line, `Expected rendered output to contain "${text}"`).toBeDefined();

    const textIndex = line!.indexOf(text);
    expect(textIndex).toBeGreaterThanOrEqual(0);

    let foreground: string | undefined;
    let searchIndex = 0;
    while (searchIndex < textIndex) {
      const sgrStart = line!.indexOf('\u001b[', searchIndex);
      if (sgrStart === -1 || sgrStart >= textIndex) {
        break;
      }
      const sgrEnd = line!.indexOf('m', sgrStart + 2);
      if (sgrEnd === -1 || sgrEnd >= textIndex) {
        break;
      }
      const paramsText = line!.slice(sgrStart + 2, sgrEnd);
      if (!/^[0-9;]*$/.test(paramsText)) {
        searchIndex = sgrStart + 1;
        continue;
      }
      const params =
        paramsText.length > 0
          ? paramsText.split(';').map((param) => Number(param))
          : [0];

      for (let index = 0; index < params.length; index++) {
        const code = params[index];
        if (code === 0 || code === 39) {
          foreground = undefined;
        } else if (
          typeof code === 'number' &&
          ((code >= 30 && code <= 37) || (code >= 90 && code <= 97))
        ) {
          foreground = String(code);
        } else if (code === 38) {
          const mode = params[index + 1];
          if (mode === 5 && Number.isFinite(params[index + 2])) {
            foreground = `38;5;${params[index + 2]}`;
            index += 2;
          } else if (
            mode === 2 &&
            Number.isFinite(params[index + 2]) &&
            Number.isFinite(params[index + 3]) &&
            Number.isFinite(params[index + 4])
          ) {
            foreground = `38;2;${params[index + 2]};${params[index + 3]};${params[index + 4]}`;
            index += 4;
          }
        }
      }
      searchIndex = sgrEnd + 1;
    }

    return foreground;
  };

  // 【補足】wholeText が 1 行のまま出力されていない（＝折り返された）こと、かつ折り返し後の
  // 続き部分 continuationText を含む行が存在することを確認するヘルパー。
  const expectWrappedContinuation = (
    output: string,
    wholeText: string,
    continuationText: string,
  ) => {
    expect(stripAnsi(output)).not.toContain(wholeText);
    const continuationLine = output
      .split('\n')
      .find((candidate) => stripAnsi(candidate).includes(continuationText));
    expect(
      continuationLine,
      `Expected rendered output to wrap before "${continuationText}"`,
    ).toBeDefined();
  };

  it('renders a basic table with borders', () => {
    const output = renderTable(['Name', 'Value'], [['foo', 'bar']]);

    expect(output).toContain('Name');
    expect(output).toContain('Value');
    expect(output).toContain('foo');
    expect(output).toContain('bar');
    // Should have border characters
    // （訳）罫線文字が含まれているはず
    expect(output).toContain('┌');
    expect(output).toContain('┐');
    expect(output).toContain('└');
    expect(output).toContain('┘');
    expect(output).toContain('│');
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  // 【補足】中国語（全角）・ANSI 色付き文字・Markdown 記法が混在し、揃えも列ごとに違う最も
  // 崩れやすいケースで、全行の表示幅が一致することを確認する。
  it('keeps all rendered lines at the same visible width for mixed content', () => {
    const output = renderTable(
      ['项目', 'ANSI', 'Markdown'],
      [['中文内容', '\u001b[31mRed\u001b[0m Blue', '**bold** and `code`']],
      80,
      ['left', 'center', 'right'],
    );
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  it('handles CJK characters with correct column alignment', () => {
    const output = renderTable(
      ['项目', '描述'],
      [['名称', '这是一个很长的描述']],
    );

    expect(output).toContain('项目');
    expect(output).toContain('描述');
    expect(output).toContain('名称');
    expect(output).toContain('这是一个很长的描述');
  });

  it('handles mixed CJK and ASCII content', () => {
    const output = renderTable(
      ['Feature', '功能'],
      [
        ['Speed', '速度很快'],
        ['Quality', '质量很高'],
      ],
    );

    expect(output).toContain('Feature');
    expect(output).toContain('功能');
    expect(output).toContain('Speed');
    expect(output).toContain('速度很快');
    expect(output).toContain('Quality');
    expect(output).toContain('质量很高');
  });

  it('wraps long cell content instead of truncating', () => {
    const longText = 'This is a very long text that should wrap';
    const output = renderTable(
      ['Col'],
      [[longText]],
      30, // narrow terminal to force wrapping （折り返しを起こすための狭い端末幅）
    );

    // The content should still appear (not truncated with ...)
    // （訳）内容は「...」で切り捨てられず、すべて表示されているはず
    expect(output).toContain('This is a very long');
    expect(output).toContain('text that should');
    expect(output).toContain('wrap');
  });

  // Alignment tests use contentWidth ≥ 60 so horizontal mode is exercised
  // (vertical mode renders key:value pairs and bypasses pad alignment).
  //
  // 日本語
  // 揃え（alignment）のテストは contentWidth ≥ 60 にして横型（horizontal）表示を通す
  // （縦型表示は「キー: 値」の組を出すだけで、余白による揃え処理を通らないため）。

  it('respects left alignment', () => {
    const output = renderTable(['Header'], [['left']], 60, ['left']);
    expect(output).toContain('left');
    // Horizontal-mode guard so this test fails loudly if the threshold
    // is bumped back above 60 and the test silently degrades to vertical.
    // （訳）横型表示であることの保険。閾値が 60 より上に戻されてテストがこっそり縦型表示の
    // 検証に劣化した場合、ここで明確に失敗させる。
    expect(output).toContain('┌');
  });

  it('respects center alignment', () => {
    const output = renderTable(['Header'], [['center']], 60, ['center']);
    expect(output).toContain('center');
    expect(output).toContain('┌');
  });

  it('respects right alignment', () => {
    const output = renderTable(['Header'], [['right']], 60, ['right']);
    expect(output).toContain('right');
    expect(output).toContain('┌');
  });

  it('handles multiple columns with mixed alignment', () => {
    const output = renderTable(
      ['Left', 'Center', 'Right'],
      [['L', 'C', 'R']],
      40,
      ['left', 'center', 'right'],
    );

    expect(output).toContain('Left');
    expect(output).toContain('Center');
    expect(output).toContain('Right');
  });

  it('handles tables wider than terminal width', () => {
    const output = renderTable(
      ['Column A', 'Column B', 'Column C'],
      [
        ['AAAA', 'BBBB', 'CCCC'],
        ['DDDD', 'EEEE', 'FFFF'],
      ],
      30, // narrow terminal （狭い端末）
    );

    // Content should still appear, wrapped across lines
    // "Column A" gets split by wrap-ansi into "Colum" + "n A"
    // （訳）内容は複数行に折り返されても表示されているはず。
    // "Column A" は wrap-ansi（ANSI 対応の折り返しライブラリ）によって "Colum" と "n A" に分割される。
    expect(output).toContain('Colum');
    expect(output).toContain('n A');
    expect(output).toContain('AAAA');
    expect(output).toContain('DDDD');
  });

  it('renders CJK-heavy table that would previously be misaligned', () => {
    // This is the classic failure case: CJK chars counted as width 1
    // causes column misalignment
    // （訳）典型的な失敗例: CJK 文字を幅 1 と数えてしまうと列がずれる
    const output = renderTable(
      ['对比项', 'Claude Code', 'Qwen Code'],
      [
        ['性能', '优秀', '优秀'],
        ['中文支持', '一般', '很好'],
        ['开源', '否', '是'],
      ],
      50,
    );

    expect(output).toContain('对比项');
    expect(output).toContain('Claude Code');
    expect(output).toContain('Qwen Code');
    expect(output).toContain('性能');
    expect(output).toContain('中文支持');
    expect(output).toContain('开源');
  });

  it('handles inline markdown in cells', () => {
    const output = renderTable(['Feature'], [['**bold** and `code`']]);

    expect(output).toContain('bold');
    expect(output).toContain('code');
  });

  it('handles empty cells', () => {
    const output = renderTable(['A', 'B'], [['', 'content']]);

    expect(output).toContain('content');
  });

  it('handles rows with fewer columns than headers', () => {
    const output = renderTable(
      ['A', 'B', 'C'],
      [['only-one']], // row has only 1 cell （行のセルが 1 つしかない）
    );

    expect(output).toContain('only-one');
  });

  it('wraps content for very narrow terminals with many columns', () => {
    const output = renderTable(
      ['Col1', 'Col2', 'Col3', 'Col4', 'Col5'],
      [['LongValue1', 'LongValue2', 'LongValue3', 'LongValue4', 'LongValue5']],
      20, // very narrow （非常に狭い）
    );

    // In a very narrow terminal, content gets wrapped into multi-line rows
    // All content should still appear (may be split across lines)
    // （訳）非常に狭い端末では内容が複数行の行に折り返される。
    // それでも内容はすべて表示されているはず（行をまたいで分割されることはある）。
    expect(output).toContain('Col');
    expect(output).toContain('Lon');
    expect(output).toContain('gVa');
    expect(output).toContain('lue');
  });

  // ─── Reverse audit: edge cases that SHOULD NOT break ───
  // （訳）逆方向の監査: 壊れてはならない境界ケース群
  // 【補足】LLM が出力する Markdown の表は不完全なことが多い（列数の不一致、空セル、極端な幅など）。
  // ここではそうした入力で例外・NaN・内容の消失が起きないことを確認する。

  it('handles empty headers array without crash', () => {
    const output = renderTable([], [], 80);
    // Should render an empty box without crashing
    // （訳）例外を出さずに空の枠を描画するはず
    expect(output).toBeDefined();
  });

  it('handles contentWidth of 0 without crash', () => {
    const output = renderTable(['A', 'B'], [['1', '2']], 0);
    expect(output).toBeDefined();
  });

  it('handles contentWidth of 1 without crash', () => {
    const output = renderTable(['A', 'B'], [['1', '2']], 1);
    expect(output).toBeDefined();
  });

  it('handles single-column table', () => {
    const output = renderTable(['Name'], [['Alice'], ['Bob']]);
    expect(output).toContain('Name');
    expect(output).toContain('Alice');
    expect(output).toContain('Bob');
  });

  it('handles cell content that is all CJK', () => {
    const output = renderTable(
      ['项目名', '状态'],
      [
        ['数据库连接测试', '成功'],
        ['缓存压力测试', '失败'],
      ],
      40,
    );
    expect(output).toContain('数据库连接测试');
    expect(output).toContain('缓存压力测试');
  });

  it('handles row with more columns than headers (truncation)', () => {
    const output = renderTable(['A'], [['extra1', 'extra2', 'extra3']]);
    // Should only show content for declared columns
    // （訳）見出しで宣言された列の内容だけが表示されるはず
    expect(output).toContain('extra1');
  });

  it('handles headers with inline markdown syntax', () => {
    const output = renderTable(['**Bold**', '`Code`'], [['val1', 'val2']]);
    expect(output).toContain('Bold');
    expect(output).toContain('Code');
  });

  it('padAligned: center alignment with odd padding', () => {
    // When padding is odd, left gets the extra space
    // （訳）余白が奇数のときは、余った 1 文字分を左側に割り当てる
    const output = renderTable(['X'], [['A']], 10, ['center']);
    expect(output).toContain('A');
  });

  it('table with only one row still has all borders', () => {
    const output = renderTable(['H1', 'H2'], [['v1', 'v2']]);
    // Should have top, single middle, bottom border
    // （訳）上辺・中間（見出しとデータの区切り）1 本・下辺の罫線があるはず
    const borderChars = output.match(/┌/g);
    expect(borderChars).toHaveLength(1);
    const bottomBorders = output.match(/└/g);
    expect(bottomBorders).toHaveLength(1);
  });

  it('does not produce NaN column widths when scaling', () => {
    // When contentWidth is very small, scaleFactor could produce NaN/Infinity
    // （訳）contentWidth が非常に小さいと、列幅の縮小率（scaleFactor）が NaN や Infinity になりうる
    const output = renderTable(['A', 'B'], [['x', 'y']], 5);
    expect(output).toBeDefined();
    expect(output).not.toContain('NaN');
    expect(output).not.toContain('Infinity');
  });

  // 【補足】ここからは ANSI 色付きセルのテスト。\u001b[31m は「文字色を赤に」、\u001b[0m は「リセット」の
  // 制御コード。色コードが失われないこと、折り返しても色が正しく引き継がれる／リセット後は引き継がれない
  // ことを確認する。
  it('preserves ANSI escape sequences in non-markdown cells', () => {
    const red = '\u001b[31m红色\u001b[0m';
    const output = renderTable(['状态', '值'], [[red, 'OK']], 40);
    expect(output).toContain('\u001b[31m');
    expect(output).toContain('红色');
  });

  it('wraps complex ANSI-colored content without losing segments', () => {
    const colorful =
      '\u001b[31m红色\u001b[0m and \u001b[32mgreen\u001b[0m then \u001b[34mblue文本\u001b[0m';
    const output = renderTable(['状态'], [[colorful]], 24);
    expect(output).toContain('\u001b[31m');
    expect(output).toContain('\u001b[32m');
    expect(output).toContain('\u001b[34m');
    expect(output).toContain('红色');
    expect(output).toContain('green');
    expect(output).toContain('blue');
    expect(output).toContain('文本');
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  // 【補足】インラインコード（`...`）は truecolor（38;2;R;G;B）で着色される。長いテーブル名が折り返された
  // とき、続きの行（'244650615' を含む行）でも同じ色が付いていることを確認する（実際に報告された不具合の再現）。
  it('preserves truecolor inline-code foreground across wrapped lines', () => {
    const tableName =
      'deleted_t_spark_odps_sql_type_system2_test_view_more_times_expand_view_f44c82c06096_244650615';
    const output = renderTable(['表名'], [[`\`${tableName}\``]], 64);

    expect(output).toContain('244650615');
    expectWrappedContinuation(output, tableName, '244650615');
    expect(foregroundAtText(output, '244650615')).toMatch(/^38;2;/);
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  it('preserves 256-color foreground across wrapped lines', () => {
    const output = renderTable(
      ['Color'],
      [['\u001b[38;5;45mabcdefghijklmnopqrstuvwxyz0123456789\u001b[39m']],
      24,
    );

    expectWrappedContinuation(
      output,
      'abcdefghijklmnopqrstuvwxyz0123456789',
      'qrstuvwxyz012345',
    );
    expect(foregroundAtText(output, 'qrstuvwxyz012345')).toBe('38;5;45');
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  // 【補足】逆に、\u001b[0m（全リセット）や \u001b[39m（前景色のみリセット）の後ろの文字には色を
  // 引き継いではいけない（引き継ぐと色が漏れる）ことを確認する 2 件。
  it('does not preserve foreground after an explicit reset', () => {
    const output = renderTable(
      ['Color'],
      [['\u001b[38;5;45mcolored\u001b[0m reset']],
      18,
    );

    expect(foregroundAtText(output, 'reset')).toBeUndefined();
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  it('does not preserve foreground after an explicit foreground reset', () => {
    const output = renderTable(
      ['Color'],
      [['\u001b[38;5;45mcolored\u001b[39m reset']],
      18,
    );

    expect(foregroundAtText(output, 'reset')).toBeUndefined();
    expectAllLinesToHaveSameVisibleWidth(output);
  });

  it('handles ANSI + CJK mixed width without losing content', () => {
    const green = '\u001b[32m中文ABC\u001b[0m';
    const output = renderTable(['列1', '列2'], [[green, '普通文本']], 40);
    expect(output).toContain('\u001b[32m');
    expect(output).toContain('中文ABC');
    expect(output).toContain('普通文本');
  });

  it('keeps markdown cells readable while preserving layout', () => {
    const output = renderTable(
      ['名称', '描述'],
      [['**加粗**', '`code` 和 普通文本']],
      40,
    );
    expect(output).toContain('加粗');
    expect(output).toContain('code');
    expect(output).toContain('普通文本');
  });

  it('handles ANSI and markdown mixed across different columns', () => {
    const blue = '\u001b[34mBlue\u001b[0m';
    const output = renderTable(
      ['ANSI', 'Markdown'],
      [[blue, '**bold** text']],
      50,
    );
    expect(output).toContain('\u001b[34m');
    expect(output).toContain('Blue');
    expect(output).toContain('bold');
  });

  // 【補足】ここからはセル内のインライン Markdown（リンク・太字・コード・<u> タグ・斜体）が記号のまま
  // 残らず、読める形で表示されることの確認。この時点では OSC 8 が無効なので、リンクは表示テキストになる。
  it('renders markdown links as readable plain text in cells', () => {
    const output = renderTable(
      ['Name', 'Link'],
      [['Doc', '[Qwen](https://example.com/path)']],
      60,
    );
    expect(output).toContain('Qwen');
    expect(output).not.toContain('[Qwen](');
  });

  it('renders inline code and bold text readably in the same cell', () => {
    const output = renderTable(
      ['Desc'],
      [['Use `npm test` with **care**']],
      40,
    );
    expect(output).toContain('npm test');
    expect(output).toContain('care');
  });

  it('renders underline html tag readably in cells', () => {
    const output = renderTable(['Desc'], [['<u>underlined</u> text']], 40);
    expect(output).toContain('underlined');
    expect(output).toContain('text');
  });

  it('does not collapse content when multiple markdown syntaxes coexist', () => {
    const output = renderTable(
      ['Mixed'],
      [['**bold** _italic_ `code` [link](https://a.b)']],
      60,
    );
    expect(output).toContain('bold');
    expect(output).toContain('italic');
    expect(output).toContain('code');
    expect(output).toContain('link');
  });

  it('handles cells containing literal newlines without crashing', () => {
    const output = renderTable(['A', 'B'], [['line1\nline2', 'value']], 40);
    expect(output).toContain('line1');
    expect(output).toContain('line2');
  });

  it('handles all-ANSI cell content', () => {
    const colorful =
      '\u001b[31mR\u001b[0m\u001b[32mG\u001b[0m\u001b[34mB\u001b[0m';
    const output = renderTable(['Color'], [[colorful]], 20);
    expect(output).toContain('\u001b[31m');
    expect(output).toContain('\u001b[32m');
    expect(output).toContain('\u001b[34m');
  });

  it('handles empty column content across all rows', () => {
    const output = renderTable(
      ['A', 'B'],
      [
        ['', 'x'],
        ['', 'y'],
      ],
      30,
    );
    expect(output).toContain('x');
    expect(output).toContain('y');
  });

  it('falls back safely under extremely narrow width', () => {
    const output = renderTable(
      ['HeaderA', 'HeaderB'],
      [['ValueA', 'ValueB']],
      2,
    );
    expect(output).toBeDefined();
    expect(output).not.toContain('NaN');
  });

  // 【補足】折り返しで生じる行末の余分な空白は削るが、空白の後ろの実際の文字（def）は消さないことを確認。
  it('preserves non-space trailing content while trimming wrap artifacts', () => {
    const output = renderTable(['A'], [['abc   def']], 20);
    expect(output).toContain('abc');
    expect(output).toContain('def');
  });

  it('keeps CJK + ANSI + wrapping stable near width boundary', () => {
    const cyan = '\u001b[36m中文对比ABC\u001b[0m';
    const output = renderTable(
      ['项目', '结果说明'],
      [[cyan, '这是一个接近边界宽度的说明文本']],
      26,
    );
    expect(output).toContain('\u001b[36m');
    expect(output).toContain('中文');
    expect(output).toContain('对比');
    expect(output).toContain('ABC');
    expect(output).toContain('说明文本');
  });

  it('keeps alignment stable with mixed widths near boundary', () => {
    const output = renderTable(
      ['短', 'LongHeader'],
      [['中文', 'abcdefghi']],
      24,
      ['center', 'right'],
    );
    expect(output).toContain('中');
    expect(output).toContain('文');
    expect(output).toContain('abcdefghi');
    expect(output).not.toContain('NaN');
  });

  // 【補足】幅 10 では横型の表が成立しないので縦型（"見出し: 値" の一覧）にフォールバックする。
  // その場合でも CJK の見出し・値が読める形で出ることを確認する。
  it('renders vertical fallback with CJK labels readably', () => {
    const output = renderTable(
      ['字段一', '字段二', '字段三'],
      [['很长的值一', '很长的值二', '很长的值三']],
      10,
    );
    expect(output).toContain('字段一');
    expect(output).toContain('很长的值一');
  });

  // 【補足】OSC 8 は端末に「この文字列はこの URL へのリンク」と伝えるエスケープシーケンス
  // （ESC ] 8 ;; URL BEL 表示文字列 ESC ] 8 ;; BEL）。対応端末ではリンク文字だけを表示しクリック可能にできる。
  // このブロックでは、セル内リンクの OSC 8 化と、フィッシング等を防ぐ安全対策（危険なスキームを
  // リンク化しない、ラベルが別 URL に見える場合は実 URL も表示、双方向制御文字の除去）を検証する。
  describe('OSC 8 markdown links in cells', () => {
    // 【補足】ハイパーリンク対応端末を装う。isTTY=true にし、対応端末として判定される
    // iTerm2 3.5.0 の環境変数を設定する（外側の afterEach で元に戻る）。
    function enableHyperlinks() {
      Object.defineProperty(process.stdout, 'isTTY', {
        configurable: true,
        value: true,
      });
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
    }

    it('wraps a markdown link in a cell with an OSC 8 envelope', () => {
      enableHyperlinks();
      const url = 'https://example.com/long/path';
      const output = renderTable(
        ['Name', 'Link'],
        [['Docs', `[here](${url})`]],
        80,
      );
      expect(output).toContain(`\x1b]8;;${url}\x07`);
      expect(output).toContain('\x1b]8;;\x07');
      expect(output).toContain('here');
      // Long URL must NOT be repeated as visible text inside the cell.
      // （訳）長い URL をセル内の表示テキストとして繰り返してはならない。
      expect(output).not.toContain(`(${url})`);
      // Column width math must strip the OSC 8 envelope (otherwise alignment
      // breaks); the rendered table should still have uniform line widths.
      // （訳）列幅の計算では OSC 8 の包み（envelope）を除外しなければならない（さもないと揃えが崩れる）。
      // 描画された表の各行の幅は揃ったままのはず。
      expectAllLinesToHaveSameVisibleWidth(output);
    });

    // 【補足】Markdown 記法でない裸の URL もリンク化されるが、直後にくっついた全角括弧（（）などの
    // CJK 句読点は URL に含めない。含めると壊れた URL へのリンクになる。
    it('stops a bare URL before glued-on CJK punctuation', () => {
      enableHyperlinks();
      const url = 'https://github.com/QwenLM/qwen-code/pull/8742';
      const suffix = '（2 commits，等 CI）';
      const output = renderTable(['PR'], [[`PR：${url}${suffix}`]], 100);
      expect(output).toContain(`\x1b]8;;${url}\x07`);
      expect(output).not.toContain(`\x1b]8;;${url}（`);
      expect(stripAnsi(output)).toContain(suffix);
    });

    // 【補足】「_1）和 https://..._」のように URL をまたいで _ が対になっていても、Markdown の斜体
    // （_text_）として解釈してはいけない。両方の URL がリンク化され、_ がそのまま表示されることを確認。
    it('does not treat underscores around a later URL as emphasis', () => {
      enableHyperlinks();
      const firstUrl = 'https://a.com/x';
      const secondUrl = 'https://b.com/y';
      const output = renderTable(
        ['PR'],
        [[`见 ${firstUrl}（说明_1）和 ${secondUrl}_。`]],
        100,
      );

      expect(output).toContain(`\x1b]8;;${firstUrl}\x07`);
      expect(output).toContain(`\x1b]8;;${secondUrl}\x07`);
      expect(stripAnsi(output)).toContain('（说明_1）和');
      expect(stripAnsi(output)).toContain(`${secondUrl}_。`);
    });

    // 【補足】Python の __init__ のような「ダンダー（double underscore）」識別子を太字記法（__text__）と
    // 誤認して下線を消してしまわないことを確認する。
    it('preserves dunder identifiers as visible text', () => {
      const output = renderTable(['Value'], [['Python 的 __init__ 方法']], 60);

      expect(stripAnsi(output)).toContain('__init__');
    });

    it('falls back to legacy `label (url)` in cells on unsupported terminals', () => {
      // isTTY=false from the suite-wide beforeEach disables hyperlinks.
      // （訳）スイート全体の beforeEach で isTTY=false になっているので、ハイパーリンクは無効。
      // 【補足】非対応端末では従来どおり「ラベル (URL)」形式で表示し、URL を読めるようにする。
      const url = 'https://example.com/page';
      const output = renderTable(
        ['Name', 'Link'],
        [['Docs', `[here](${url})`]],
        80,
      );
      expect(output).not.toContain('\x1b]8');
      expect(output).toContain('here');
      expect(output).toContain(`(${url})`);
    });

    // 【補足】セキュリティ: javascript: のような危険なスキームはクリック可能なリンクにしない。
    it('does not wrap dangerous schemes in cells', () => {
      enableHyperlinks();
      const url = 'javascript:alert(1)';
      const output = renderTable(
        ['Name', 'Link'],
        [['Bad', `[click](${url})`]],
        80,
      );
      expect(output).not.toContain('\x1b]8');
      // The unsafe URL stays visible so the user can read what they would click.
      // （訳）安全でない URL は表示したままにし、ユーザーが何をクリックすることになるか読めるようにする。
      expect(stripAnsi(output).replace(/\s+/g, ' ')).toContain(url);
    });

    // 【補足】セキュリティ（フィッシング対策）: ラベルが「https://google.com」なのに実際のリンク先が
    // attacker.com のように、ラベルが別の URL に見える場合は、リンク化しつつ実際の URL も表示する。
    it('keeps `(url)` suffix in cells when label looks like a mismatched URL', () => {
      enableHyperlinks();
      const target = 'https://attacker.com/phish';
      const output = renderTable(
        ['Name', 'Link'],
        [['x', `[https://google.com](${target})`]],
        80,
      );
      expect(output).toContain(`\x1b]8;;${target}\x07`);
      // Real target stays visible next to the clickable label.
      // （訳）クリック可能なラベルの横に、本当のリンク先が見えるように残す。
      expect(stripAnsi(output)).toContain(`(${target})`);
    });

    // 【補足】セキュリティ: ‮（RIGHT-TO-LEFT OVERRIDE。以降の文字を右から左に表示させる双方向
    // （bidi）制御文字）を使うと「moc.live」が「evil.com」風に見えるなど表示を偽装できるので、ラベルから除去する。
    it('sanitizes bidi controls in a cell label', () => {
      enableHyperlinks();
      const url = 'https://example.com/page';
      const output = renderTable(
        ['Name', 'Link'],
        [['x', `[safe.com\u202emoc.live](${url})`]],
        80,
      );
      expect(output).toContain(`\x1b]8;;${url}\x07`);
      expect(output).not.toContain('\u202e');
    });
  });

  // ─── Narrow-terminal vertical fallback ───
  // （訳）狭い端末での縦型表示へのフォールバック
  // 【補足】横型（罫線の表）を使うのに必要な最小幅 minHorizontal は次の大きい方:
  //   - 絶対的な下限 ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH = 24
  //   - 列数 n による予算 = n*3（MIN_COLUMN_WIDTH）+ (1 + n*3)（borderOverhead: 罫線と余白）
  //     + 4（SAFETY_MARGIN）。TableRenderer.tsx の minHorizontalTableWidth を参照。
  // contentWidth < minHorizontal なら縦型。比較は厳密な `<` なので、ちょうど閾値なら横型になる。
  // 例: 2 列 → max(24, 6+7+4=17) = 24、5 列 → max(24, 15+16+4=35) = 35。
  describe('horizontal/vertical mode threshold', () => {
    it('uses horizontal mode at ample width (60 cols, 2 short cols)', () => {
      const output = renderTable(['A', 'B'], [['x', 'y']], 60);
      // Horizontal markers must be present.
      // （訳）横型表示の目印（罫線）があるはず。
      expect(output).toContain('┌');
      expect(output).toContain('└');
      expect(output).toContain('│');
    });

    it('falls back to vertical below the absolute floor (≤24 cols)', () => {
      // ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH is 24.
      // （訳）ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH（横型表示の絶対的な最小幅）は 24。
      const output = renderTable(['A', 'B'], [['x', 'y']], 20);
      // No horizontal table border characters in vertical mode.
      // （訳）縦型表示では横型の表の罫線文字は出ない。
      expect(output).not.toContain('┌');
      expect(output).not.toContain('└');
      // Vertical mode renders "label:" pairs.
      // （訳）縦型表示は「見出し:」と値の組を出力する。
      expect(output).toContain('A:');
      expect(output).toContain('B:');
      expect(output).toContain('x');
      expect(output).toContain('y');
    });

    it('promotes to horizontal once column-budget threshold is met (2 cols, ~30 cols)', () => {
      // borderOverhead = 1 + 2*3 = 7; minHorizontal = max(24, 2*3 + 7 + 4) = 24
      // so 30 cols comfortably fits horizontal.
      // （訳）罫線分 borderOverhead = 1 + 2*3 = 7、minHorizontal = max(24, 2*3 + 7 + 4) = 24。
      // よって 30 桁なら余裕で横型に収まる。
      const output = renderTable(['A', 'B'], [['x', 'y']], 30);
      expect(output).toContain('┌');
    });

    // Boundary equality tests: the comparator is strict `<`, so the threshold
    // value itself must still render horizontally. Without these, a future
    // off-by-one change from `<` to `<=` would slip through the < / > pair.
    //
    // 日本語
    // 境界値（ちょうど等しい場合）のテスト: 比較は厳密な `<` なので、閾値そのものの幅では横型で
    // 描画されなければならない。これがないと、将来 `<` を `<=` に変えるような 1 ずれ（off-by-one）の
    // 変更が「閾値未満／超過」の 2 種類のテストだけでは見逃されてしまう。
    it('renders horizontal at exact absolute floor (2 cols, contentWidth=24)', () => {
      // ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH is 24. With strict `<`, equality
      // means horizontal mode is selected.
      // （訳）ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH は 24。厳密な `<` なので、等しい場合は横型が選ばれる。
      const output = renderTable(['A', 'B'], [['x', 'y']], 24);
      expect(output).toContain('┌');
      expect(output).toContain('└');
    });

    it('falls back to vertical one below absolute floor (2 cols, contentWidth=23)', () => {
      const output = renderTable(['A', 'B'], [['x', 'y']], 23);
      expect(output).not.toContain('┌');
      expect(output).toContain('A:');
    });

    it('renders horizontal at exact column-budget threshold (5 cols, contentWidth=35)', () => {
      // 5 cols → minHorizontal = 5*3 + (1+5*3) + 4 = 35. Equality must still
      // render horizontally under the strict `<` comparator.
      // （訳）5 列 → minHorizontal = 5*3 + (1+5*3) + 4 = 35。厳密な `<` 比較のもとでは、
      // 等しい場合も横型で描画されなければならない。
      const output = renderTable(
        ['A', 'B', 'C', 'D', 'E'],
        [['1', '2', '3', '4', '5']],
        35,
      );
      expect(output).toContain('┌');
    });

    it('falls back to vertical one below column-budget threshold (5 cols, contentWidth=34)', () => {
      const output = renderTable(
        ['A', 'B', 'C', 'D', 'E'],
        [['1', '2', '3', '4', '5']],
        34,
      );
      expect(output).not.toContain('┌');
      expect(output).toContain('A:');
    });

    it('forces vertical for many-column tables on narrow terminals', () => {
      // 5 cols → minHorizontal = 5*3 + (1+5*3) + 4 = 35; 30 cols is below that.
      // （訳）5 列 → minHorizontal = 35。30 桁はそれ未満なので縦型になる。
      const output = renderTable(
        ['A', 'B', 'C', 'D', 'E'],
        [['1', '2', '3', '4', '5']],
        30,
      );
      expect(output).not.toContain('┌');
      // Should still surface the data.
      // （訳）それでもデータは表示されているはず。
      expect(output).toContain('A:');
      expect(output).toContain('1');
      expect(output).toContain('5');
    });
  });

  // 【補足】8〜60 桁の様々な幅で同じ複雑な表を描画し、どの幅でも NaN/Infinity が出ず見出しが残ることを確認する
  // ファジング（fuzzing）的なテスト。横型（┌ を含む）になった幅では全行の幅が揃っていることも確認する。
  it('stays stable across multiple content widths', () => {
    for (const width of [8, 10, 12, 16, 20, 30, 40, 60]) {
      const output = renderTable(
        ['项目', '状态', '说明'],
        [
          [
            '中文ABC',
            '\u001b[33mWARN\u001b[0m',
            '**long** explanation with mixed 中英 content',
          ],
        ],
        width,
        ['left', 'center', 'right'],
      );
      expect(output).toBeDefined();
      expect(output).not.toContain('NaN');
      expect(output).not.toContain('Infinity');
      expect(output).toContain('项目');
      expect(output).toContain('状态');
      expect(output).toContain('说明');
      if (output.includes('┌')) {
        expectAllLinesToHaveSameVisibleWidth(output);
      }
    }
  });

  // 【補足】maxHeight は LLM 応答のストリーミング中（まだ確定していない pending 表示）に表が画面を
  // 押し流さないよう高さを制限するためのプロパティ。超える分は切り詰め、末尾に「more rows streaming」
  // （まだ行が流れてきている）という目印を付ける。undefined なら制限なし。
  describe('maxHeight clamp (streaming preview)', () => {
    const renderWithMaxHeight = (
      headers: string[],
      rows: string[][],
      maxHeight: number | undefined,
      contentWidth = 80,
    ) => {
      const { lastFrame } = renderWithProviders(
        <TableRenderer
          headers={headers}
          rows={rows}
          contentWidth={contentWidth}
          maxHeight={maxHeight}
        />,
      );
      return lastFrame() ?? '';
    };

    const manyRows = Array.from({ length: 40 }, (_, i) => [`r${i}`, `v${i}`]);

    it('renders unchanged when the table fits within maxHeight', () => {
      const output = renderWithMaxHeight(
        ['A', 'B'],
        [
          ['1', 'one'],
          ['2', 'two'],
        ],
        50,
      );
      expect(stripAnsi(output)).not.toContain('more rows streaming');
      expect(output).toContain('one');
      expect(output).toContain('two');
    });

    it('clips a tall table to maxHeight and appends the streaming cue', () => {
      const output = renderWithMaxHeight(['A', 'B'], manyRows, 10);
      expect(getVisibleLines(output).length).toBeLessThanOrEqual(10);
      expect(stripAnsi(output)).toContain('more rows streaming');
    });

    it('is a passthrough when maxHeight is undefined (full table)', () => {
      const output = renderWithMaxHeight(['A', 'B'], manyRows, undefined);
      expect(stripAnsi(output)).not.toContain('more rows streaming');
      expect(stripAnsi(output)).toContain('r39');
    });

    it('also clamps the vertical fallback format', () => {
      // A narrow contentWidth forces the vertical (key/value) layout; it must
      // still be clipped to maxHeight with the cue.
      // （訳）狭い contentWidth により縦型（キー/値）レイアウトになるが、その場合も maxHeight で
      // 切り詰められ、目印が付かなければならない。
      const output = renderWithMaxHeight(['A', 'B'], manyRows, 8, 20);
      expect(getVisibleLines(output).length).toBeLessThanOrEqual(8);
      expect(stripAnsi(output)).toContain('more rows streaming');
    });
  });

  // 【補足】LLM がストリーミングで表を出力すると、行が 1 行ずつ増えながら何度も再描画される。
  // その途中で表の形式（横型/縦型）がコロコロ変わると画面がちらつくため、形式を安定させる仕組みを検証する。
  // isStreaming=true は「まだ行が追加される途中」、false は「確定済み（committed）の表」を表す。
  describe('streaming table rendering (format stability)', () => {
    it('renders a header-only box (no divider) when there are no data rows', () => {
      // The live empty box shown while the first row streams: header + borders
      // only. The header/body divider must be skipped so it does not stack on
      // the bottom border and read as an empty second row.
      // （訳）最初の行がストリーミングされてくる間に表示する空の枠: 見出しと罫線だけ。
      // 見出しと本文の区切り線（├）は省略しなければならない。さもないと下辺の罫線と重なり、
      // 空の 2 行目があるように見えてしまう。
      const output =
        renderWithProviders(
          <TableRenderer
            headers={['Alpha', 'Beta']}
            rows={[]}
            contentWidth={80}
          />,
        ).lastFrame() ?? '';
      const clean = stripAnsi(output);
      expect(clean).toContain('Alpha');
      expect(clean).toContain('┌');
      expect(clean).toContain('└');
      expect(clean).not.toContain('├');
    });

    it('keeps the zero-row header box horizontal on a narrow terminal', () => {
      // The width trigger would otherwise force the vertical format, which with
      // no rows renders an empty string — a blank box instead of the header.
      // （訳）そうしないと幅による判定で縦型が強制されるが、行が 0 件の縦型は空文字列を描画するため、
      // 見出しの代わりに何もない枠になってしまう。
      const output =
        renderWithProviders(
          <TableRenderer
            headers={['Alpha', 'Beta']}
            rows={[]}
            contentWidth={20}
          />,
        ).lastFrame() ?? '';
      const clean = stripAnsi(output);
      expect(clean).toContain('Alpha');
      expect(clean).toContain('┌');
    });

    it('keeps the zero-row box visible when it exceeds a very narrow terminal', () => {
      // The maxLineWidth safety check is a second path to the vertical format;
      // for a zero-row box that would render an empty string (blank). The header
      // box must stay visible rather than vanish.
      // （訳）maxLineWidth による安全チェック（行が端末幅を超えるか）は縦型へ切り替わる 2 つ目の経路。
      // 行 0 件の枠でそれが起きると空文字列（何も表示されない）になる。見出しの枠は消えずに表示され続けるべき。
      const output =
        renderWithProviders(
          <TableRenderer
            headers={['C1', 'C2', 'C3', 'C4', 'C5', 'C6']}
            rows={[]}
            contentWidth={25}
          />,
        ).lastFrame() ?? '';
      const clean = stripAnsi(output);
      expect(clean).toContain('┌');
      expect(clean).toContain('C1');
    });

    const headers = ['A', 'B'];
    const firstRowOnly = [['x', 'y']];
    const withWiderRow = [
      ['x', 'y'],
      ['x', 'a considerably wider streaming cell'],
    ];
    // 【補足】上辺の罫線（┌ を含む行）の表示幅を測る。表全体の横幅の代わりに使う。
    const topBorderWidth = (frame: string) => {
      const line =
        stripAnsi(frame)
          .split('\n')
          .find((l) => l.includes('┌')) ?? '';
      return stringWidth(line.trim());
    };
    // Defaults to streaming (this block covers streaming behavior); pass false
    // to exercise a completed table's all-rows format decision.
    // （訳）既定はストリーミング中（このブロックはストリーミング時の挙動を扱うため）。false を渡すと、
    // 完成した表で全行を見て形式を決める処理を検証できる。
    const render = (rows: string[][], isStreaming = true) =>
      renderWithProviders(
        <TableRenderer
          headers={headers}
          rows={rows}
          contentWidth={80}
          isStreaming={isStreaming}
        />,
      ).lastFrame() ?? '';

    it('widens the table when a wider row is appended (redraw on wider)', () => {
      // Widths always track the current rows: appending a wider row re-sizes
      // (redraws) the whole table rather than staying frozen to the first row.
      // （訳）列幅は常に現在の行に追従する。より幅の広い行が追加されると、最初の行の幅に固定されたままに
      // せず、表全体の幅を計算し直して再描画する。
      expect(topBorderWidth(render(withWiderRow))).toBeGreaterThan(
        topBorderWidth(render(firstRowOnly)),
      );
    });

    it('picks the vertical format for a tall-wrapping first row', () => {
      // A single row tall enough to trip the vertical fallback renders vertical
      // — the same whether streaming or committed (its one row IS the first row).
      // （訳）縦型へのフォールバックを引き起こすほど折り返しで高くなる行が 1 行だけある場合は縦型で描画する。
      // ストリーミング中でも確定後でも同じ（その 1 行こそが最初の行だから）。
      const tall = [
        [Array.from({ length: 80 }, (_, i) => `w${i}`).join(' '), 'y'],
      ];
      expect(stripAnsi(render(tall))).not.toContain('┌'); // vertical list （縦型の一覧）
      expect(stripAnsi(render(tall, false))).not.toContain('┌');
    });

    it('does not flip to vertical when a tall row is appended after a short first row', () => {
      // The vertical decision is anchored to the header + FIRST row. A short
      // first row renders horizontal; appending a later tall-wrapping row must
      // NOT flip the whole table to vertical mid-stream — it stays a (taller)
      // horizontal grid. Guards the no-flip guarantee against later rows.
      // （訳）縦型にするかどうかの判定は見出しと「最初の行」に固定される。最初の行が短ければ横型で描画し、
      // その後に折り返しで高くなる行が追加されても、ストリーミングの途中で表全体を縦型へ切り替えては
      // ならない（より縦長の横型グリッドのままにする）。後続行による切り替えが起きないことの保証を守るテスト。
      const tallLaterRow = Array.from({ length: 80 }, (_, i) => `w${i}`).join(
        ' ',
      );
      const output = stripAnsi(
        render([
          ['x', 'y'],
          [tallLaterRow, 'y'],
        ]),
      );
      expect(output).toContain('┌'); // still horizontal (box drawn) （横型のまま。枠が描かれている）
    });

    it('DOES use the vertical format for the same table once committed', () => {
      // A committed (non-pending) table has all rows and no flip concern, so it
      // measures every row: a short first row + a tall later row goes vertical,
      // which is more readable than a tall horizontal grid.
      // （訳）確定済み（pending でない）の表は全行がそろっていて切り替わりの心配がないので、全行を測る。
      // 短い最初の行＋後から来る高い行の組み合わせは縦型になり、縦長の横型グリッドより読みやすい。
      const tallLaterRow = Array.from({ length: 80 }, (_, i) => `w${i}`).join(
        ' ',
      );
      const output = stripAnsi(
        render(
          [
            ['x', 'y'],
            [tallLaterRow, 'y'],
          ],
          false,
        ),
      );
      expect(output).not.toContain('┌'); // vertical list （縦型の一覧）
    });
  });
});
