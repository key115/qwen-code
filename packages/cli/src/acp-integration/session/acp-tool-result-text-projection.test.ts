/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: projectAcpToolResultUpdate()（./acp-tool-result-text-projection.ts）の単体テスト。
// この関数は ACP クライアントへ送る tool_call_update のうち、テキスト系の content と rawOutput を
// JSON バイト数で 64 KiB（ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET = 65,536）以内に収まるよう
// 「先頭約 20% + 切り詰めマーカー + 末尾約 80%」のプレビューに縮める（射影 projection）。
// 巨大なツール出力で JSON-RPC フレームが肥大化し、トランスポートやクライアントが詰まるのを防ぐため。
// 呼び出し元: Session.ts（ライブのツール結果送信）と history-replay-page.ts（履歴再生）。
// 主な検証観点:
//   - バイト予算の境界（65,535 / 65,536 / 65,537 バイト）とサロゲートペア（絵文字など）を壊さない切断
//   - 構造化シェル結果（shell_result）のメタデータ保持と、フィールド間での予算配分
//   - 対象外（diff / terminal / 画像 / 追加フィールド付きブロック / A2UI）は参照ごとそのまま返すこと
//   - 変更が無ければ同じオブジェクトを返し（toBe で参照一致を確認）、入力を破壊しないこと
// 【補足】JS の文字列は UTF-16 なので、絵文字 '😀' は 2 つのコード単位（サロゲートペア）で表される。
// 途中で切ると不正な文字になるため、正規表現で「対になっていない上位/下位サロゲート」が無いことを確認している。

import { Buffer } from 'node:buffer';
import type { ShellResultDisplay } from '@qwen-code/qwen-code-core/utils/shell-result.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import {
  ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
  projectAcpToolResultUpdate,
} from './acp-tool-result-text-projection.js';

// 【補足】ACP の標準的なテキストコンテンツブロック { type: 'content', content: { type: 'text', text } } を作る。
// `as const` でリテラル型に固定し、型チェックで 'content' / 'text' が string に広がらないようにする。
function textBlock(text: string) {
  return { type: 'content', content: { type: 'text', text } } as const;
}

// 【補足】完了済みの tool_call_update を作るヘルパー。rawOutput は指定時のみ付ける
// （条件付きスプレッド `...(cond ? {} : {...})` はプロパティ自体の有無を切り替える定番の書き方）。
function toolUpdate(
  content: unknown,
  rawOutput?: unknown,
  meta: Record<string, unknown> = { toolName: 'read_file' },
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-1',
    status: 'completed',
    content,
    ...(rawOutput === undefined ? {} : { rawOutput }),
    _meta: meta,
  } as unknown as SessionUpdate;
}

function asRecord(update: SessionUpdate): Record<string, unknown> {
  return update as unknown as Record<string, unknown>;
}

function contentTexts(update: SessionUpdate): string[] {
  return (
    asRecord(update)['content'] as Array<{
      content: { text: string };
    }>
  ).map((block) => block.content.text);
}

// 【補足】値を JSON 文字列化したときの UTF-8 バイト数。予算判定は文字数ではなくこのバイト数で行われる
// （エスケープされる制御文字や多バイト文字で、文字数とバイト数が大きく異なるため）。
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

describe('ACP tool-result text projection', () => {
  // 【補足】巨大な構造化シェル結果（shell_result）を、絵文字（サロゲートペア）や JSON エスケープが必要な
  // 制御文字の繰り返しで作り、射影後に次を満たすことを検証する:
  //   - rawOutput・content とも JSON バイト数が予算以内、status と _meta は変わらない
  //   - exitCode・signal・pid・outputFiles などのメタデータは保持され、truncated が true になる
  //   - 長いテキスト系フィールド（output・text・error・長い notice）にはマーカーが入り、
  //     サロゲートペアが分断されず、先頭 'HEAD-' と末尾 '-TAIL' が残る
  //   - 入力オブジェクト（rawOutput）は書き換えられない（不変性）
  // `%j` はテスト名に値を JSON 形式で埋め込む書式指定子。
  it.each(['😀', '\n\t"\\\u0000'])(
    'bounds structured shell results in JSON bytes while preserving metadata: %j',
    (unit) => {
      const output = `HEAD-${unit.repeat(50_000)}-TAIL`;
      const rawOutput: ShellResultDisplay = {
        type: 'shell_result',
        version: 1,
        text: output,
        output,
        directory: '/workspace/项目',
        exitCode: 137,
        signal: 9,
        pid: 42,
        error: `ERROR-${unit.repeat(40_000)}-END`,
        outcome: 'timed_out',
        notices: ['Foreground command timed out', output],
        truncated: false,
        outputFiles: ['/tmp/shell-output.log'],
      };
      const meta = { toolName: 'run_shell_command', custom: 'preserved' };
      const update = {
        ...toolUpdate([textBlock(output)], rawOutput, meta),
        status: 'failed' as const,
      };
      const projected = projectAcpToolResultUpdate(update);
      const result = asRecord(projected)['rawOutput'] as ShellResultDisplay;

      expect(jsonBytes(result)).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(asRecord(projected)['status']).toBe('failed');
      expect(projected._meta).toEqual(meta);
      expect(result).toMatchObject({
        type: 'shell_result',
        version: 1,
        directory: rawOutput.directory,
        exitCode: 137,
        signal: 9,
        pid: 42,
        outcome: 'timed_out',
        truncated: true,
        outputFiles: ['/tmp/shell-output.log'],
      });
      expect(result.notices).toHaveLength(2);
      expect(result.notices[0]).toBe(rawOutput.notices[0]);
      for (const text of [
        result.output,
        result.text,
        result.error!,
        result.notices[1],
      ]) {
        expect(text).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
        expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
        expect(text).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/u);
      }
      expect(result.output.startsWith('HEAD-')).toBe(true);
      expect(result.output.endsWith('-TAIL')).toBe(true);
      expect(rawOutput.output).toBe(output);
      expect(rawOutput.truncated).toBe(false);
    },
  );

  // 【補足】予算内の小さなシェル結果は（空の output を含めて）一切変更されず、同じ参照が返る。
  it('preserves a small structured shell result unchanged, including empty output', () => {
    const result: ShellResultDisplay = {
      type: 'shell_result',
      version: 1,
      text: 'No output',
      output: '',
      directory: '(root)',
      exitCode: 0,
      signal: null,
      pid: null,
      error: null,
      outcome: 'completed',
      notices: ['Output saved'],
      truncated: true,
      outputFiles: ['/tmp/output.log'],
    };
    const update = toolUpdate([textBlock(result.text)], result);
    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  // 【補足】短いフィールド（text・notices）が使わなかった予算を長い output に回し、
  // 全体を予算ぎりぎり（予算 - 8 バイト超）まで使い切ることを検証する。
  it('redistributes unused field budgets to long shell output', () => {
    const result: ShellResultDisplay = {
      type: 'shell_result',
      version: 1,
      text: 'short',
      output: 'x'.repeat(200_000),
      directory: '/tmp',
      exitCode: 0,
      signal: null,
      pid: null,
      error: null,
      outcome: 'completed',
      notices: ['notice'],
      truncated: false,
      outputFiles: [],
    };
    const projected = asRecord(
      projectAcpToolResultUpdate(toolUpdate([], result)),
    )['rawOutput'] as ShellResultDisplay;
    expect(projected.text).toBe('short');
    expect(projected.notices).toEqual(['notice']);
    expect(projected.truncated).toBe(true);
    expect(jsonBytes(projected)).toBeLessThanOrEqual(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    );
    expect(jsonBytes(projected)).toBeGreaterThan(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - 8,
    );
  });

  // 【補足】shell_result の既知フィールド以外（internalPayload）は、大小にかかわらず落とされる。
  // 内部用のデータがクライアントへ漏れたり予算を圧迫したりしないようにするため。
  it.each([10, 200_000])(
    'drops unknown structured fields of length %i',
    (size) => {
      const result: ShellResultDisplay = {
        type: 'shell_result',
        version: 1,
        text: 'ok',
        output: 'ok',
        directory: '/tmp',
        exitCode: 0,
        signal: null,
        pid: null,
        error: null,
        outcome: 'completed',
        notices: [],
        truncated: false,
        outputFiles: [],
      };
      const projected = projectAcpToolResultUpdate(
        toolUpdate([], {
          ...result,
          internalPayload: 'x'.repeat(size),
        }),
      );
      expect(asRecord(projected)['rawOutput']).toEqual(result);
      expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
    },
  );

  // 【補足】文字列 rawOutput の境界値テスト。JSON 化で前後に引用符 2 バイトが付くので長さは targetBytes - 2。
  // 65,536 バイト以下なら変更なし（同じ参照）、65,537 バイトで初めて射影される。
  it.each([65_535, 65_536, 65_537])(
    'enforces the rawOutput boundary at %i JSON bytes',
    (targetBytes) => {
      const rawOutput = 'r'.repeat(targetBytes - 2);
      const update = toolUpdate([], rawOutput);
      const projected = projectAcpToolResultUpdate(update);
      const projectedRaw = asRecord(projected)['rawOutput'];

      expect(jsonBytes(projectedRaw)).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(projected === update).toBe(targetBytes <= 65_536);
    },
  );

  // 【補足】content 配列の境界値テスト。空テキストブロック 1 個の配列は JSON で 56 バイトなので、
  // テキスト長 targetBytes - 56 でちょうど targetBytes バイトになる（最初の expect で確認）。
  it.each([65_535, 65_536, 65_537])(
    'enforces the content boundary at %i JSON bytes',
    (targetBytes) => {
      const content = [textBlock('c'.repeat(targetBytes - 56))];
      expect(jsonBytes(content)).toBe(targetBytes);
      const update = toolUpdate(content);
      const projected = projectAcpToolResultUpdate(update);

      expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(projected === update).toBe(targetBytes <= 65_536);
    },
  );

  // 【補足】切り詰め後のプレビューは「先頭 約 20% : 末尾 約 80%」。末尾を厚くするのは、ログやエラーの
  // 結論が出力の最後に出ることが多いため【推測】。末尾の長さが先頭の 3.9〜4.1 倍であることを確認する。
  it('keeps an approximately 20/80 head and tail preview', () => {
    const source =
      `HEAD-${'h'.repeat(200_000)}` + `-${'t'.repeat(200_000)}-TAIL`;
    const projected = projectAcpToolResultUpdate(toolUpdate([], source));
    const rawOutput = asRecord(projected)['rawOutput'] as string;

    expect(rawOutput).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(rawOutput.startsWith('HEAD-')).toBe(true);
    expect(rawOutput.endsWith('-TAIL')).toBe(true);
    const [head, tail] = rawOutput.split(
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    );
    expect(tail.length).toBeGreaterThan(head.length * 3.9);
    expect(tail.length).toBeLessThan(head.length * 4.1);
  });

  // 【補足】先頭/末尾の切れ目で絵文字のサロゲートペアを分断しないこと。
  it('never splits valid surrogate pairs at preview boundaries', () => {
    const source = `head-${'😀'.repeat(100_000)}-tail`;
    const projected = projectAcpToolResultUpdate(toolUpdate([], source));
    const rawOutput = asRecord(projected)['rawOutput'] as string;

    expect(rawOutput).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
    expect(rawOutput).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/u);
    expect(jsonBytes(rawOutput)).toBeLessThanOrEqual(65_536);
  });

  // 【補足】複数の大きなテキストブロックは予算を決定的（毎回同じ結果）に分け合う。同じ大きさなら
  // 長さの差は 1 以内になり、各ブロックとも先頭・末尾が残る。
  it('shares a deterministic budget across multiple text blocks', () => {
    const content = [
      textBlock(`first-${'a'.repeat(300_000)}-first-tail`),
      textBlock(`second-${'b'.repeat(300_000)}-second-tail`),
    ];
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
      65_536,
    );
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[1]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[0].startsWith('first-')).toBe(true);
    expect(texts[0].endsWith('-first-tail')).toBe(true);
    expect(texts[1].startsWith('second-')).toBe(true);
    expect(texts[1].endsWith('-second-tail')).toBe(true);
    expect(Math.abs(texts[0].length - texts[1].length)).toBeLessThanOrEqual(1);
  });

  // 【補足】小さなブロックは切らずに丸ごと残し、残りの予算を大きなブロックで分ける。合計はちょうど予算いっぱい。
  it('keeps small blocks complete while distributing the remaining budget', () => {
    const content = [
      textBlock('small'),
      textBlock('x'.repeat(200_000)),
      textBlock('y'.repeat(200_000)),
    ];
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(texts[0]).toBe('small');
    expect(texts[1]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[2]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(jsonBytes(asRecord(projected)['content'])).toBe(65_536);
  });

  // 【補足】均等配分で小さいブロックが必要量を満たしたら、余りを他のブロックへ回して予算を使い切る
  // （水位を上げていくような配分）。10,000 文字のブロックは完全に残り、50,000 と 200,000 は切り詰められる。
  it('saturates the budget after smaller blocks reach their capacity', () => {
    const content = [
      textBlock('a'.repeat(10_000)),
      textBlock('b'.repeat(50_000)),
      textBlock('c'.repeat(200_000)),
    ];
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(texts[0]).toBe(content[0].content.text);
    expect(texts[1]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[2]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(jsonBytes(asRecord(projected)['content'])).toBe(65_536);
  });

  // 【補足】ブロック数が極端に多い（600 個）場合でも、ブロック構造を保ったまま各ブロックを切り詰めて予算内に収める。
  it('bounds pathological many-block content without collapsing it', () => {
    const content = Array.from({ length: 600 }, (_, index) =>
      textBlock(`${index}:${'x'.repeat(40_000)}`),
    );
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(texts).toHaveLength(content.length);
    expect(
      texts.every((text) =>
        text.includes(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER),
      ),
    ).toBe(true);
    expect(jsonBytes(asRecord(projected)['content'])).toBe(65_536);
  });

  // 【補足】以下 3 つは「ブロック構造だけで予算を超える」場合の境界。空ブロックは JSON で 54 バイト
  // （区切りのカンマ込みで 55）なので、予算に入る最大数は 1,191 個（MAX_CANONICAL_TEXT_BLOCKS）。
  //   - 1,192 個: 空の構造すら入らないので、マーカー 1 個のブロックに畳む（collapse）
  //   - 1,191 個: ちょうど入るので変更しない
  //   - 1,000 個 × 100 文字: 各ブロックに最低限のマーカーを入れる余地が無いので畳む
  it('collapses content when the empty structure cannot fit', () => {
    const content = Array.from({ length: 1_192 }, () => textBlock(''));
    const projected = projectAcpToolResultUpdate(toolUpdate(content));

    expect(contentTexts(projected)).toEqual([
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    ]);
  });

  it('keeps content at exactly the block-count maximum', () => {
    const content = Array.from({ length: 1_191 }, () => textBlock(''));
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
    expect(contentTexts(update)).toHaveLength(1_191);
  });

  it('collapses content when the minimum marker set cannot fit', () => {
    const content = Array.from({ length: 1_000 }, () =>
      textBlock('x'.repeat(100)),
    );
    const projected = projectAcpToolResultUpdate(toolUpdate(content));

    expect(contentTexts(projected)).toEqual([
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    ]);
  });

  // 【補足】content（テキストブロック 1 個）と rawOutput が同じ文字列なら、より厳しい content 側の
  // プレビューを rawOutput にも使い回す（両者が同一文字列のまま、どちらも予算内）。
  it('reuses the stricter content preview when content and rawOutput match', () => {
    const source = `head-${'x'.repeat(499_999)}-tail`;
    const update = toolUpdate([textBlock(source)], source);
    const projected = projectAcpToolResultUpdate(update);
    const projectedText = contentTexts(projected)[0];

    expect(asRecord(projected)['rawOutput']).toBe(projectedText);
    expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
      65_536,
    );
    expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );
  });

  // 【補足】content と rawOutput はそれぞれ独立に判定する。diff を含む混在 content はそのまま、
  // 文字列 rawOutput は射影。逆に、shell_result 以外のオブジェクト rawOutput はそのまま、テキスト content は射影。
  it('projects eligible fields independently', () => {
    const longRaw = 'r'.repeat(100_000);
    const mixedContent = [
      textBlock('text'),
      { type: 'diff', path: 'file.ts', oldText: '', newText: 'new' },
    ];
    const structuredRaw = { value: 'r'.repeat(100_000) };
    const longContent = [textBlock('c'.repeat(100_000))];

    const rawProjected = projectAcpToolResultUpdate(
      toolUpdate(mixedContent, longRaw),
    );
    expect(asRecord(rawProjected)['content']).toBe(mixedContent);
    expect(jsonBytes(asRecord(rawProjected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );

    const contentProjected = projectAcpToolResultUpdate(
      toolUpdate(longContent, structuredRaw),
    );
    expect(asRecord(contentProjected)['rawOutput']).toBe(structuredRaw);
    expect(
      jsonBytes(asRecord(contentProjected)['content']),
    ).toBeLessThanOrEqual(65_536);
  });

  // 【補足】annotations など追加フィールドを持つブロックは「標準形のテキストブロック」ではないので射影対象外
  // （外側・内側どちらに追加フィールドがあっても）。情報を落とさないための保守的な扱い。
  it('exempts content blocks with extra fields', () => {
    const content = [
      {
        ...textBlock('x'.repeat(100_000)),
        annotations: { audience: ['assistant'] },
      },
    ];
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('exempts content blocks whose inner text carries extra fields', () => {
    const content = [
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'x'.repeat(100_000),
          annotations: { audience: ['assistant'] },
        },
      },
    ];
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  // 【補足】diff・terminal・画像（media）のブロックは大きくても対象外。切り詰めると差分適用や表示が壊れるため。
  it.each([
    [
      'diff',
      {
        type: 'diff',
        path: 'file.ts',
        oldText: '',
        newText: 'x'.repeat(100_000),
      },
    ],
    [
      'terminal',
      {
        type: 'terminal',
        terminalId: 'terminal-1',
        output: 'x'.repeat(100_000),
      },
    ],
    [
      'media',
      { type: 'image', data: 'x'.repeat(100_000), mimeType: 'image/png' },
    ],
  ])('exempts oversized %s content', (_name, block) => {
    const content = [block];
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
    expect(asRecord(update)['content']).toBe(content);
  });

  // 【補足】A2UI（エージェントが UI 定義 JSON を返し、クライアントが描画する仕組み）のツール結果は、
  // 切り詰めると JSON として壊れるので丸ごと対象外。判定は _meta の toolName と serverId
  // （isA2uiToolMeta）で行い、以下 3 テストはその両方・serverId のみ・旧来の toolName のみの各パターン。
  it('exempts oversized A2UI tool updates as a whole', () => {
    const text = `[${' '.repeat(100_000)}]`;
    const update = toolUpdate([textBlock(text)], text, {
      toolName: 'mcp__ui__present_ui',
      serverId: 'a2ui-ui',
    });

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('exempts A2UI updates identified only by serverId', () => {
    const text = `[${' '.repeat(100_000)}]`;
    const update = toolUpdate([textBlock(text)], text, {
      toolName: 'present_quality_report',
      serverId: 'dq-A2UI',
    });

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('exempts legacy A2UI updates identified only by toolName', () => {
    const text = `[${' '.repeat(100_000)}]`;
    const update = toolUpdate([textBlock(text)], text, {
      toolName: 'mcp__ui__present_ui',
    });

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  // 【補足】入力を書き換えない（不変 immutable）こと、射影済みの結果を再度射影しても変わらない
  // （冪等 idempotent）こと。履歴再生とライブ送信の両方で通っても安全であるための性質。
  it('is immutable and idempotent', () => {
    const source = 'x'.repeat(100_000);
    const content = [textBlock(source)];
    const update = toolUpdate(content, source);
    const projected = projectAcpToolResultUpdate(update);

    expect(asRecord(update)['content']).toBe(content);
    expect(content[0].content.text).toBe(source);
    expect(projectAcpToolResultUpdate(projected)).toBe(projected);
  });

  // 【補足】一部のブロックだけ射影した場合、変わらないブロックと _meta は同じ参照を共有する（浅いコピー）。
  it('shares unchanged blocks and metadata when one block is projected', () => {
    const smallBlock = textBlock('small');
    const largeBlock = textBlock('x'.repeat(100_000));
    const meta = { toolName: 'read_file', nested: { stable: true } };
    const update = toolUpdate([smallBlock, largeBlock], undefined, meta);
    const projected = projectAcpToolResultUpdate(update);
    const blocks = asRecord(projected)['content'] as unknown[];

    expect(projected).not.toBe(update);
    expect(blocks[0]).toBe(smallBlock);
    expect(blocks[1]).not.toBe(largeBlock);
    expect(asRecord(projected)['_meta']).toBe(meta);
  });

  // 【補足】小さい更新、および tool_call_update 以外の更新（agent_message_chunk 等）は大きくても対象外。
  it('leaves unrelated and small updates unchanged by reference', () => {
    const small = toolUpdate([textBlock('ok')], 'ok');
    const message = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'x'.repeat(100_000) },
    } as SessionUpdate;

    expect(projectAcpToolResultUpdate(small)).toBe(small);
    expect(projectAcpToolResultUpdate(message)).toBe(message);
  });

  // 【補足】完了前（in_progress）の途中経過の更新も予算内に抑える。
  it('bounds active tool-call updates before completion', () => {
    const update = toolUpdate([], 'x'.repeat(100_000));
    asRecord(update)['status'] = 'in_progress';
    const projected = projectAcpToolResultUpdate(update);

    expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );
  });

  // 【補足】基準となる大きな入力（約 500 KB の ASCII、および 1 文字 3 バイトの CJK 文字 500,001 個）でも、
  // content と rawOutput の両方が予算内に収まること。
  it.each([
    ['499,999-byte ASCII', 'a'.repeat(499_999)],
    ['500,001-code-unit CJK', '汉'.repeat(500_001)],
  ])('bounds the %s baseline fixture', (_name, source) => {
    const projected = projectAcpToolResultUpdate(
      toolUpdate([textBlock(source)], source),
    );
    expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
      65_536,
    );
    expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );
  });

  // 【補足】射影後の更新を session/update の JSON-RPC フレームに包んでも、正しくパースでき、
  // 256 KiB 未満に収まること（この射影の最終目的であるトランスポート上のフレームサイズの確認）。
  it('keeps an ordinary projected JSON-RPC frame below 256 KiB', () => {
    const source = 'x'.repeat(499_999);
    const update = projectAcpToolResultUpdate(
      toolUpdate([textBlock(source)], source),
    );
    const frame = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'session-1', update },
    };
    const encoded = JSON.stringify(frame);

    expect(() => JSON.parse(encoded)).not.toThrow();
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThan(256 * 1024);
  });
});
