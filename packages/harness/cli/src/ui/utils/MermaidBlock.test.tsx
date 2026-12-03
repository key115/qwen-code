/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/MermaidBlock.tsx のテスト（MarkdownDisplay 経由で描画して確認する）。
// モデルの回答に ```mermaid のコードブロック（フローチャートなどの図の記述言語 Mermaid）が含まれていると、
// lovely-mermaid ライブラリで端末用の罫線図（┌ ─ ▼ など）に変換して表示する。
// 変換できない・端末に収まらない・設定で無効・スクリーンリーダー使用時などは、元のソースをそのまま表示する（フォールバック）。
// lovely-mermaid は重いので動的 import で遅延読み込みされ、読み込み完了まではソースを表示する。
import { createLoadedSettings } from '../../config/settings.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { MermaidArt } from 'lovely-mermaid';
import { MarkdownDisplay } from './MarkdownDisplay.js';
import {
  MERMAID_MAX_ROWS,
  MermaidRenderContext,
  clearMermaidArtCache,
  loadMermaidRenderer,
  mermaidRoleColor,
} from './MermaidBlock.js';
import { theme } from '../semantic-colors.js';
import type { LoadedSettings} from '../../config/settings.js';
import { type Settings } from '../../config/settings.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';

// Real renderer by default; individual tests can swap in a fake result.
// 既定は実際のレンダラーで、テストごとに偽の結果に差し替えられる。
// 【補足】renderOverride.fn を設定すると、lovely-mermaid の render() の代わりにその関数が呼ばれる（例外や巨大な図の再現用）。
const renderOverride = vi.hoisted(() => ({
  fn: null as null | ((source: string) => unknown),
}));
// Holds the dynamic import open until a test releases it, so the
// not-yet-loaded frame is observable.
// ロード前のフレームを観測できるよう、テストが解除するまで動的インポートの完了を遅らせる。
// 【補足】Promise を外から resolve できるようにした「ゲート」。release() を呼ぶまで lovely-mermaid のモック読み込みが完了しない。
const loadGate = vi.hoisted(() => {
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release: () => release() };
});
// 【補足】lovely-mermaid のモック。読み込み時にゲートが開くのを待ち、render だけ差し替え可能にしている。
vi.mock('lovely-mermaid', async (importOriginal) => {
  await loadGate.opened;
  const actual = await importOriginal<typeof import('lovely-mermaid')>();
  return {
    ...actual,
    render: (source: string) =>
      renderOverride.fn ? renderOverride.fn(source) : actual.render(source),
  };
});

// 【補足】テスト用の最小フローチャートと、本文を ```mermaid ... ``` で囲むヘルパー（info は言語指定部分）。
const FLOWCHART = 'graph TD\nA[Start]-->B[Done]';
const fence = (body: string, info = 'mermaid') =>
  '```' + info + '\n' + body + '\n```';

const baseProps = {
  isPending: false,
  terminalWidth: 80,
  availableTerminalHeight: 40,
};

// 【補足】ユーザー設定の ui セクションだけを指定した LoadedSettings を作るヘルパー。
function makeSettings(ui: Settings['ui']): LoadedSettings {
  return createLoadedSettings(
    { path: '', settings: { ui }, originalSettings: { ui } },
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    true,
    [],
  );
}

// 【補足】lovely-mermaid の render() の戻り値を模した、指定行数の偽の図を作る（行数上限の検証用）。
function fakeArt(rows: number): MermaidArt {
  return {
    plain: Array.from({ length: rows }, () => '[x]'),
    styled: Array.from({ length: rows }, () => [
      { text: '[x]', role: 'border' as const },
    ]),
    width: 3,
    classDefs: {},
    warnings: [],
  };
}

// 【補足】Markdown テキストを描画して最終フレーム（画面の文字列）を返し、すぐアンマウントするヘルパー。
async function frameOf(
  text: string,
  options: Parameters<typeof renderWithProviders>[1] = {},
  props: Partial<typeof baseProps> = {},
): Promise<string> {
  const result = await renderWithProviders(
    <MarkdownDisplay {...baseProps} {...props} text={text} />,
    options,
  );
  await result.waitUntilReady();
  const frame = result.lastFrame() ?? '';
  result.unmount();
  return frame;
}

describe('<MermaidBlock /> via <MarkdownDisplay />', () => {
  // 【補足】図の変換結果はキャッシュされるので、テスト間で結果が持ち越されないよう毎回クリアする。
  beforeEach(() => {
    renderOverride.fn = null;
    clearMermaidArtCache();
  });

  // Runs first on purpose: the renderer module is loaded once per process.
  // レンダラーモジュールはプロセスごとに一度だけ読み込むため、意図的にこのテストを最初に実行する。
  it('shows the source until the renderer loads, then the diagram', async () => {
    const result = await renderWithProviders(
      <MarkdownDisplay {...baseProps} text={fence(FLOWCHART)} />,
    );
    expect(result.lastFrame()).toContain('A[Start]-->B[Done]');
    loadGate.release();
    await waitFor(() => {
      expect(result.lastFrame()).toContain('┌');
    });
    expect(result.lastFrame()).not.toContain('-->');
    result.unmount();
  });

  describe('with the renderer loaded', () => {
    beforeEach(async () => {
      loadGate.release();
      await loadMermaidRenderer();
    });

    it('draws a closed mermaid fence as a diagram', async () => {
      const frame = await frameOf(fence(FLOWCHART));
      expect(frame).toContain('┌');
      expect(frame).toContain('▼');
      expect(frame).toContain('Start');
      expect(frame).not.toContain('-->');
      expect(frame).toMatchSnapshot();
    });

    // 【補足】言語指定（info string）は大文字小文字を区別せず、後ろに属性（title="x" やタブ区切り）があっても mermaid と認識する。
    it.each(['Mermaid title="x"', 'MERMAID', 'mermaid\tfoo'])(
      'recognizes the info string %j',
      async (info) => {
        expect(await frameOf(fence(FLOWCHART, info))).toContain('┌');
      },
    );

    it('treats ~~~ fences like ``` fences', async () => {
      const frame = await frameOf('~~~mermaid\n' + FLOWCHART + '\n~~~');
      expect(frame).toContain('┌');
    });

    it('does not treat mermaid-js as mermaid', async () => {
      const frame = await frameOf(fence(FLOWCHART, 'mermaid-js'));
      expect(frame).toContain('-->');
    });

    // 【補足】閉じていないフェンス（ストリーミング途中の可能性）は図にせずソースのまま表示する。不完全な図を描くと表示が崩れるため。
    it.each([true, false])(
      'keeps an unclosed fence as source (isPending=%s)',
      async (isPending) => {
        const frame = await frameOf(
          '```mermaid\n' + FLOWCHART + '\n',
          {},
          { isPending },
        );
        expect(frame).toContain('A[Start]-->B[Done]');
        expect(frame).not.toContain('┌');
      },
    );

    it('keeps prose after an unclosed fence visible', async () => {
      const text =
        'Intro\n\n```mermaid\n' + FLOWCHART + '\n\nThat shows the flow.';
      const frame = await frameOf(text);
      expect(frame).toContain('That shows the flow.');
      expect(frame).not.toContain('┌');
    });

    // 【補足】ストリーミング中に閉じフェンスが届いた時点で、ソース表示から図の表示に切り替わること。
    it('switches to the diagram once a streaming fence closes', async () => {
      const draw = (text: string) => (
        <MarkdownDisplay {...baseProps} isPending={true} text={text} />
      );
      const result = await renderWithProviders(
        draw('Intro\n\n```mermaid\n' + FLOWCHART + '\n'),
      );
      expect(result.lastFrame()).toContain('-->');
      result.rerender(draw('Intro\n\n' + fence(FLOWCHART) + '\n\nMore'));
      await result.waitUntilReady();
      expect(result.lastFrame()).toContain('┌');
      expect(result.lastFrame()).toContain('More');
      result.unmount();
    });

    // 【補足】lovely-mermaid が対応していない図の種類（gantt）は、エラー表示を出さず renderMermaid: false と同じ表示になる。
    it('falls back silently for an unsupported diagram type', async () => {
      const gantt = fence('gantt\n  title Plan\n  section A\n  Task :a1, 2024-01-01, 3d');
      const drawn = await frameOf(gantt);
      const plain = await frameOf(gantt, {
        settings: makeSettings({ renderMermaid: false }),
      });
      expect(drawn).toBe(plain);
      expect(drawn).toContain('title Plan');
    });

    it('falls back when the library reports a warning', async () => {
      const broken = 'graph TD\nA-->B\nthis is ((( not mermaid\nC-->D';
      const frame = await frameOf(fence(broken));
      expect(frame).toContain('this is ((( not mermaid');
      expect(frame).not.toContain('┌');
    });

    it('falls back when the library throws', async () => {
      renderOverride.fn = () => {
        throw new Error('boom');
      };
      const frame = await frameOf(fence(FLOWCHART));
      expect(frame).toContain('A[Start]-->B[Done]');
    });

    it('falls back for an empty fence without calling the library', async () => {
      const spy = vi.fn(() => fakeArt(1));
      renderOverride.fn = spy;
      const frame = await frameOf('```mermaid\n   \n```\n\nafter');
      expect(frame).toContain('after');
      expect(spy).not.toHaveBeenCalled();
    });

    // 【補足】図の幅が端末幅を超えると罫線が崩れるので、ソース表示に戻す。広い端末なら図を描く。
    it('falls back when the diagram is wider than the terminal', async () => {
      const wide = 'graph LR\nA[Alpha]-->B[Bravo]-->C[Charlie]-->D[Delta]';
      const narrow = await frameOf(fence(wide), {}, { terminalWidth: 20 });
      expect(narrow).toContain('A[Alpha]');
      expect(narrow).not.toContain('┌');
      const roomy = await frameOf(fence(wide), {}, { terminalWidth: 120 });
      expect(roomy).toContain('┌');
    });

    // 【補足】図の行数が MERMAID_MAX_ROWS を超えるとソース表示に戻す（上限ちょうどなら描く）。巨大な図で画面が埋まるのを防ぐ。
    it('falls back when the diagram is taller than the row cap', async () => {
      renderOverride.fn = () => fakeArt(MERMAID_MAX_ROWS + 1);
      const tall = await frameOf(fence(FLOWCHART));
      expect(tall).not.toContain('[x]');

      clearMermaidArtCache();
      renderOverride.fn = () => fakeArt(MERMAID_MAX_ROWS);
      const fits = await frameOf(fence(FLOWCHART));
      expect(fits).toContain('[x]');
    });

    it('shows the source when ui.renderMermaid is false', async () => {
      const frame = await frameOf(fence(FLOWCHART), {
        settings: makeSettings({ renderMermaid: false }),
      });
      expect(frame).toContain('A[Start]-->B[Done]');
    });

    // 【補足】スクリーンリーダー利用時は罫線図が読み上げに向かないので、ソース（テキスト）を表示する。
    it('shows the source in screen reader mode', async () => {
      const frame = await frameOf(fence(FLOWCHART), {
        settings: makeSettings({ accessibility: { screenReader: true } }),
      });
      expect(frame).toContain('A[Start]-->B[Done]');
    });

    // 【補足】親コンポーネントが MermaidRenderContext で false を渡した場合（図を描くべきでない場所）もソース表示にする。
    it('shows the source when a parent disables diagrams', async () => {
      const result = await renderWithProviders(
        <MermaidRenderContext.Provider value={false}>
          <MarkdownDisplay {...baseProps} text={fence(FLOWCHART)} />
        </MermaidRenderContext.Provider>,
      );
      await result.waitUntilReady();
      expect(result.lastFrame()).toContain('A[Start]-->B[Done]');
      result.unmount();
    });

    it('draws edge labels', async () => {
      const frame = await frameOf(fence('graph TD\nA[Start]-->|go|B[Done]'));
      expect(frame).toContain('go');
      expect(frame).not.toContain('|go|');
    });
  });
});

// Colors cannot be asserted from rendered frames: the test terminal strips
// them (SVG snapshots of colored output are skipped repo-wide for the same
// reason), so the role mapping is checked directly.
// テスト端末が色を取り除くため、描画フレームから色は検証できない。
// 同じ理由でリポジトリ全体で色付き出力の SVG スナップショットをスキップしている。
// ここでは役割と色の対応を直接確認する。
describe('mermaidRoleColor', () => {
  // 【補足】図の各部分の役割（枠線・文字・矢印・タイトル・矢印ラベル）がテーマのどの色に対応するかを確認する。'none' は色指定なし。
  it('maps diagram roles onto theme colors', () => {
    expect(mermaidRoleColor('border')).toBe(theme.border.default);
    expect(mermaidRoleColor('text')).toBe(theme.text.primary);
    expect(mermaidRoleColor('edge')).toBe(theme.text.accent);
    expect(mermaidRoleColor('title')).toBe(theme.text.accent);
    expect(mermaidRoleColor('edgeLabel')).toBe(theme.text.secondary);
    expect(mermaidRoleColor('none')).toBeUndefined();
  });
});
