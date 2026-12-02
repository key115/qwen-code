// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { CodeReviewArtifactDetail } from './CodeReviewArtifactDetail';

// 【補足】このファイルの役割: CodeReviewArtifactDetail.tsx（CLI の /review が保存するコードレビュー
// JSON 成果物を検証付きでパースし、判定・件数・指摘一覧を表示する右パネル用ビュー）の単体テスト。
// 呼び出し元は ArtifactPanel.tsx の ArtifactDetail()。ワークスペース API（readWorkspaceFile など）は
// テストごとにモックし、パスが .md ならレポート本文、それ以外なら JSON を返す形で再現する。
// 検証の柱: CLI が書いた「権威ある」判定・件数をそのまま表示すること（再計算しない）、フィルター、
// 証拠リンクの安全性、Markdown レポートの表示、壊れた/不正な JSON での fail closed（エラー表示）、
// 成果物切替時の古い応答の破棄とフィルターのリセット、言語切替、デスクトップ（Tauri）でのリンクの開き方。

// 【補足】React に act() 環境であることを伝えるフラグ。globalThis の型に無いプロパティなので
// 型アサーションで型を広げてから代入している。

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テスト中にマウントした React ルートを記録し、afterEach でまとめて片付ける。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】schemaVersion 1 のレビュー文書のフィクスチャ。
// - verdict / counts は CLI が確定させた値で、counts は findings の件数（3 件）と意図的に一致させていない
//   （total=14 など）。表示が findings から再計算されず、この値をそのまま使うことを検証するため。
// - R1-1: Critical。witness（実行による証拠）、fixWitness（修正の受け入れ条件）、安全な URL と
//   javascript: URL の assets、outcome（skipped とその理由）を持つ。
// - R1-2: Suggestion。heldByMeasurement（計測により Critical から格下げされた）を持つ。
// - R1-3: Nice to have。

const reviewDocument = {
  schemaVersion: 1,
  target: 'PR #123',
  effort: 'high',
  verdict: {
    event: 'REQUEST_CHANGES',
    verdictLine: 'Verdict: Request changes — C=9 S=4',
    baseEvent: 'REQUEST_CHANGES',
    cappedBy: ['coverage'],
    downgraded: false,
    downgradedFrom: null,
  },
  findings: [
    {
      id: 'R1-1',
      severity: 'Critical',
      confidence: 'high',
      source: 'test',
      summary: 'The request can overwrite another workspace.',
      shortSummary: 'Cross-workspace overwrite',
      failureScenario:
        'Open workspace B and submit a request from workspace A.',
      witness: 'BASE: overwrote workspace B / PR: refused — probe flipped',
      suggestedFix: 'Resolve the runtime before writing.',
      fixWitness:
        'src/write.test.ts "refuses a cross-workspace write" goes red without the resolve',
      category: 'security',
      locations: [{ file: 'src/write.ts', line: 42, anchor: 'writeFile()' }],
      assets: ['https://example.com/evidence.png', 'javascript:alert(1)'],
      outcome: 'skipped',
      outcomeNote: 'Outside the reviewed diff.',
    },
    {
      id: 'R1-2',
      severity: 'Suggestion',
      confidence: 'low',
      source: 'review',
      summary: 'The label is ambiguous.',
      shortSummary: 'Ambiguous label',
      failureScenario: 'A user cannot distinguish changes from review results.',
      locations: [{ file: 'src/panel.tsx' }],
      heldByMeasurement: { file: 'src/panel.test.tsx' },
    },
    {
      id: 'R1-3',
      severity: 'Nice to have',
      confidence: 'high',
      source: 'review',
      summary: 'The empty state could be shorter.',
      shortSummary: 'Shorten empty state',
      failureScenario: 'The panel uses more vertical space than necessary.',
      locations: [{ file: 'src/empty.tsx' }],
    },
  ],
  counts: {
    total: 14,
    bySeverity: { Critical: 9, Suggestion: 4, 'Nice to have': 1 },
    byConfidence: { high: 11, low: 3 },
    byOutcome: { fixed: 0, skipped: 1, no_change_needed: 0 },
    held: 2,
  },
  outcomesRecorded: false,
  markdownReportPath: '.qwen/reviews/pr-123.md',
};

// 【補足】JSON 本文 content・Markdown レポート report・表示言語を指定して描画する共通ヘルパー。
// readWorkspaceFile は .md のパスならレポート、それ以外なら content を返す。
function renderWith(
  content: string,
  report = '# Durable report',
  language: 'en' | 'zh-CN' = 'en',
) {
  const actions = {
    readWorkspaceFile: vi.fn((path: string) =>
      Promise.resolve({
        content: path.endsWith('.md') ? report : content,
        truncated: false,
      }),
    ),
  } as unknown as DaemonWorkspaceActions;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <CodeReviewArtifactDetail
          workspacePath=".qwen/reviews/pr-123.json"
          workspaceActions={actions}
        />
      </I18nProvider>,
    );
  });
  return { actions, container };
}

// 【補足】マイクロタスク（Promise の解決）を 2 段進めて、非同期の読み込み結果を画面に反映させる。
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
});

describe('CodeReviewArtifactDetail', () => {
  // 【補足】判定行・件数（14Total / 9Critical など、findings からは算出できない値）をそのまま表示し、
  // 各指摘の詳細（cappedBy の理由・source・失敗シナリオ・witness・修正案・fix witness・outcome と理由・
  // ファイル位置・計測による格下げ）がすべて画面に出ることを確認する。
  it('renders authoritative verdict, counts and finding details without recomputing them', async () => {
    const { container } = renderWith(JSON.stringify(reviewDocument));
    await flush();

    expect(container.textContent).toContain(
      'Verdict: Request changes — C=9 S=4',
    );
    expect(container.textContent).toContain('14Total');
    expect(container.textContent).toContain('9Critical');
    expect(container.textContent).toContain('1Nice to have');
    expect(container.textContent).toContain(
      'The empty state could be shorter.',
    );
    expect(container.textContent).toContain('coverage');
    expect(container.textContent).toContain('Source: test');
    expect(container.textContent).toContain('Failure scenario');
    // The executed evidence is the field the witness rule exists to deliver
    // to the author; parsing it and dropping it from display was the measured
    // gap (PR 9065 review R1-3).
    //
    // 日本語
    // 実行による証拠（witness）は、witness ルールが作者に届けるために存在するフィールドである。
    // パースはしていたのに表示から落としていたことが、計測で判明した欠落だった（PR 9065 のレビュー R1-3）。
    expect(container.textContent).toContain('Witness');
    expect(container.textContent).toContain(
      'BASE: overwrote workspace B / PR: refused — probe flipped',
    );
    expect(container.textContent).toContain('Suggested fix');
    // The acceptance criterion the CLI records beside the suggested fix. It
    // round-tripped through the parser but was dropped from display, so a
    // fixer working from this viewer never saw what the fix owes (#9679).
    //
    // 日本語
    // CLI が修正案の横に記録する受け入れ条件（fix witness）。パーサーは往復で保持していたが
    // 表示から落ちていたため、このビューアを見て修正する人は、修正が満たすべき条件を
    // 見ることができなかった（#9679）。
    expect(container.textContent).toContain('Fix witness');
    expect(container.textContent).toContain('goes red without the resolve');
    expect(container.textContent).toContain(
      'skipped — Outside the reviewed diff.',
    );
    expect(container.textContent).toContain('src/write.ts:42');
    expect(container.textContent).toContain(
      'Held back from Critical by measurement',
    );
    expect(container.textContent).toContain('src/panel.test.tsx');
  });

  // 【補足】zh-CN（簡体字中国語）表示では、見出しやボタンなどの UI 部分（chrome）は翻訳されるが、
  // 指摘の本文（CLI が書いた正規のデータ）は翻訳されず英語のまま表示されることを確認する。
  it('localizes the review chrome without translating canonical finding data', async () => {
    const { container } = renderWith(
      JSON.stringify(reviewDocument),
      '# Durable report',
      'zh-CN',
    );
    await flush();

    expect(container.textContent).toContain('权威裁决');
    expect(container.textContent).toContain('打开 Markdown 报告');
    expect(container.textContent).toContain('严重级别');
    expect(container.textContent).toContain('失败场景');
    expect(container.textContent).toContain(
      'The request can overwrite another workspace.',
    );
  });

  // 【補足】重大度（Severity）セレクトで Suggestion に絞ると Critical の指摘は消えるが、上部の件数
  // （9Critical）は変わらないこと、さらに確信度 high で絞ると該当なしのメッセージが出ることを確認する。
  // select の value を書き換えて change イベントを送り、ユーザー操作を再現している。
  it('filters findings by severity and confidence while preserving authoritative counts', async () => {
    const { container } = renderWith(JSON.stringify(reviewDocument));
    await flush();

    const severity = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Severity"]',
    );
    await act(async () => {
      if (severity) {
        severity.value = 'Suggestion';
        severity.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    expect(container.textContent).not.toContain('Cross-workspace overwrite');
    expect(container.textContent).toContain('The label is ambiguous.');
    expect(container.textContent).toContain('9Critical');

    const confidence = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Confidence"]',
    );
    await act(async () => {
      if (confidence) {
        confidence.value = 'high';
        confidence.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    expect(container.textContent).toContain('No findings match these filters.');
  });

  // 【補足】証拠（assets）のうち https の URL だけを新しいタブ（target=_blank、rel=noopener noreferrer）
  // のリンクにし、javascript: URL はリンクにせず「(not linked)」付きの文字列として表示する（XSS 防止）。
  it('allows only safe evidence links', async () => {
    const { container } = renderWith(JSON.stringify(reviewDocument));
    await flush();

    const safe = container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/evidence.png"]',
    );
    expect(safe?.target).toBe('_blank');
    expect(safe?.rel).toBe('noopener noreferrer');
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.textContent).toContain('javascript:alert(1) (not linked)');
  });

  // 【補足】「Open Markdown report」ボタンで markdownReportPath のファイルをワークスペース API 経由で
  // 読み込んで表示し、ブラウザで直接開く相対リンク（a[href]）は作らないことを確認する。
  it('opens the Markdown report through workspace actions', async () => {
    const { actions, container } = renderWith(JSON.stringify(reviewDocument));
    await flush();

    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Open Markdown report',
    );
    await act(async () => {
      button?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(actions.readWorkspaceFile).toHaveBeenCalledWith(
      '.qwen/reviews/pr-123.md',
    );
    expect(container.textContent).toContain('Durable report');
    expect(
      container.querySelector('a[href=".qwen/reviews/pr-123.md"]'),
    ).toBeNull();
  });

  // 【補足】競合状態のテスト。pr-123 でレポートを開いて読み込み待ちの間に pr-456 へ切り替え、
  // その後で古いレポートの読み込みが完了しても、その内容（Stale report）を表示しないことを確認する。
  // resolveReport に Promise の resolve 関数を保存しておき、完了のタイミングをテスト側で制御している。
  it('ignores a stale Markdown response after switching artifacts', async () => {
    let resolveReport:
      | ((value: { content: string; truncated: false }) => void)
      | undefined;
    const nextDocument = {
      ...reviewDocument,
      target: 'PR #456',
      verdict: {
        ...reviewDocument.verdict,
        verdictLine: 'Verdict: Approve — current artifact',
      },
    };
    const actions = {
      readWorkspaceFile: vi.fn((path: string) => {
        if (path === '.qwen/reviews/pr-123.json') {
          return Promise.resolve({
            content: JSON.stringify(reviewDocument),
            truncated: false,
          });
        }
        if (path === '.qwen/reviews/pr-123.md') {
          return new Promise<{ content: string; truncated: false }>(
            (resolve) => {
              resolveReport = resolve;
            },
          );
        }
        return Promise.resolve({
          content: JSON.stringify(nextDocument),
          truncated: false,
        });
      }),
    } as unknown as DaemonWorkspaceActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-123.json"
            artifactVersion="1"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();
    act(() => {
      Array.from(container.querySelectorAll('button'))
        .find((item) => item.textContent === 'Open Markdown report')
        ?.click();
    });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-456.json"
            artifactVersion="2"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();
    await act(async () => {
      resolveReport?.({ content: '# Stale report', truncated: false });
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      'Verdict: Approve — current artifact',
    );
    expect(container.textContent).not.toContain('Stale report');
  });

  // 【補足】不正な入力ごとに専用のエラーメッセージ（role="alert"）を出し、生の JSON をエディタ
  // （.cm-editor）で表示するフォールバックもしない（fail closed）ことを確認する。
  // ケース: JSON 構文エラー、未対応の schemaVersion、構造不正、レポートパスの親ディレクトリ参照（../）、
  // 絶対パス、.md 以外、.qwen/reviews/ 以外の場所。パス検証はワークスペース外のファイル読み取りを防ぐため。
  it.each([
    ['malformed JSON', '{not-json', 'Malformed code review JSON'],
    [
      'unsupported version',
      JSON.stringify({ ...reviewDocument, schemaVersion: 2 }),
      'Unsupported code review schemaVersion',
    ],
    [
      'invalid structure',
      JSON.stringify({ ...reviewDocument, counts: { total: 2 } }),
      'counts.bySeverity must be an object',
    ],
    [
      'traversing report path',
      JSON.stringify({
        ...reviewDocument,
        markdownReportPath: '../outside.md',
      }),
      'markdownReportPath must be a relative .md path',
    ],
    [
      'absolute report path',
      JSON.stringify({
        ...reviewDocument,
        markdownReportPath: '/etc/review.md',
      }),
      'markdownReportPath must be a relative .md path',
    ],
    [
      'non-Markdown report path',
      JSON.stringify({
        ...reviewDocument,
        markdownReportPath: '.qwen/reviews/report.json',
      }),
      'markdownReportPath must be a relative .md path',
    ],
    [
      'report path outside the reviews directory',
      JSON.stringify({
        ...reviewDocument,
        markdownReportPath: 'docs/report.md',
      }),
      'markdownReportPath must be a file under .qwen/reviews/',
    ],
  ])('shows a dedicated error for %s', async (_name, content, expected) => {
    const { container } = renderWith(content);
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      expected,
    );
    expect(container.querySelector('.cm-editor')).toBeNull();
  });

  // 【補足】別の成果物に切り替えると、重大度・確信度フィルターが 'all' に戻ることを確認する。
  it('resets filters when switching artifacts', async () => {
    const firstDocument = JSON.stringify(reviewDocument);
    const secondDocument = JSON.stringify({
      ...reviewDocument,
      target: 'PR #456',
    });
    const actions = {
      readWorkspaceFile: vi.fn((path: string) =>
        Promise.resolve({
          content: path.endsWith('pr-123.json')
            ? firstDocument
            : secondDocument,
          truncated: false,
        }),
      ),
    } as unknown as DaemonWorkspaceActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-123.json"
            artifactVersion="1"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const severity = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Severity"]',
    );
    await act(async () => {
      if (severity) {
        severity.value = 'Critical';
        severity.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    expect(severity?.value).toBe('Critical');

    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-456.json"
            artifactVersion="2"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // A filter left over from the previous artifact would show "no matches"
    // next to a nonzero total; the switch resets both filters instead.
    // 日本語: 前の成果物のフィルターが残ると、合計が 0 でないのに「一致なし」と表示されてしまう。
    // そのため切替時に両方のフィルターをリセットする。
    expect(container.textContent).toContain('PR #456');
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Severity"]',
      )?.value,
    ).toBe('all');
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Confidence"]',
      )?.value,
    ).toBe('all');
  });

  // 【補足】assetFiles（ワークスペース内の証拠ファイル）のうち画像は readFileBytes で読み込み、
  // Blob URL を src とする <img> で表示する。画像以外（.txt）はパスの文字列のまま表示し、読み込まない。
  it('renders local assetFiles as workspace images and bare paths', async () => {
    const createdUrls: string[] = [];
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => {
        const url = `blob:evidence-${createdUrls.length}`;
        createdUrls.push(url);
        return url;
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const assetDocument = {
      ...reviewDocument,
      findings: [
        {
          ...reviewDocument.findings[2],
          assetFiles: ['.qwen/tmp/shots/evidence.png', '.qwen/tmp/notes.txt'],
        },
      ],
    };
    const actions = {
      readWorkspaceFile: vi.fn().mockResolvedValue({
        content: JSON.stringify(assetDocument),
        truncated: false,
      }),
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: btoa('img'),
        offset: 0,
        returnedBytes: 3,
        sizeBytes: 3,
      }),
      stat: vi.fn().mockResolvedValue({ sizeBytes: 3, modifiedMs: 1 }),
    } as unknown as DaemonWorkspaceActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-123.json"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const image = container.querySelector<HTMLImageElement>(
      'img[alt=".qwen/tmp/shots/evidence.png"]',
    );
    expect(image?.src).toBe('blob:evidence-0');
    expect(actions.readFileBytes).toHaveBeenCalledWith(
      '.qwen/tmp/shots/evidence.png',
      expect.objectContaining({ offset: 0 }),
    );
    // A non-image assetFile stays a bare path and is never fetched.
    // 日本語: 画像でない assetFile はパスのまま表示し、取得もしない。
    expect(container.textContent).toContain('.qwen/tmp/notes.txt');
    expect(actions.readFileBytes).toHaveBeenCalledTimes(1);
  });

  // 【補足】JSON が壊れていてパースできない場合でも、JSON のパスから導出した .md レポート
  // （pr-123.json → pr-123.md）を開くボタンを出し、レポートは読めるようにすることを確認する。
  it('offers the derived Markdown report when the artifact is invalid', async () => {
    const { actions, container } = renderWith('{not-json');
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Malformed code review JSON',
    );
    const fallback = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Open Markdown report',
    );
    expect(fallback).not.toBeUndefined();
    await act(async () => {
      fallback?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(actions.readWorkspaceFile).toHaveBeenCalledWith(
      '.qwen/reviews/pr-123.md',
    );
    expect(container.textContent).toContain('Durable report');
  });

  // 【補足】JSON の読み込みが上限で切り詰められた（truncated）場合も、エラー表示とともに
  // 導出した Markdown レポートへの代替手段を提供する。
  it('offers the derived Markdown report when the artifact is truncated', async () => {
    const actions = {
      readWorkspaceFile: vi.fn((path: string) =>
        Promise.resolve({
          content: path.endsWith('.md') ? '# Durable report' : 'partial',
          truncated: !path.endsWith('.md'),
        }),
      ),
    } as unknown as DaemonWorkspaceActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-123.json"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'truncated',
    );
    const fallback = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Open Markdown report',
    );
    await act(async () => {
      fallback?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Durable report');
  });

  // 【補足】表示言語を en → zh-CN に切り替えても、成果物を再読込せず（readWorkspaceFile は 1 回のまま）、
  // 選択済みのフィルター（Critical）も保持されることを確認する（言語は表示だけの関心事）。
  it('does not re-read the artifact or reset filters on a language switch', async () => {
    const actions = {
      readWorkspaceFile: vi.fn().mockResolvedValue({
        content: JSON.stringify(reviewDocument),
        truncated: false,
      }),
    } as unknown as DaemonWorkspaceActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderAt = (language: 'en' | 'zh-CN') =>
      act(() => {
        root.render(
          <I18nProvider language={language}>
            <CodeReviewArtifactDetail
              workspacePath=".qwen/reviews/pr-123.json"
              workspaceActions={actions}
            />
          </I18nProvider>,
        );
      });

    renderAt('en');
    await flush();
    const severity = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Severity"]',
    );
    await act(async () => {
      if (severity) {
        severity.value = 'Critical';
        severity.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    expect(severity?.value).toBe('Critical');

    renderAt('zh-CN');
    await flush();

    expect(actions.readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('严重级别');
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="严重级别"]',
      )?.value,
    ).toBe('Critical');
  });

  // 【補足】内容が完全な JSON でも truncated フラグが立っていれば信用せず、エラーにする（fail closed）。
  it('fails closed for truncated input', async () => {
    const actions = {
      readWorkspaceFile: vi.fn().mockResolvedValue({
        content: JSON.stringify(reviewDocument),
        truncated: true,
      }),
    } as unknown as DaemonWorkspaceActions;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <CodeReviewArtifactDetail
            workspacePath=".qwen/reviews/pr-123.json"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'truncated',
    );
  });

  // 【補足】デスクトップ版（Tauri）では window.__TAURI__ が存在する。そのとき証拠リンクのクリックは
  // ブラウザの既定動作を止め（defaultPrevented）、Tauri の opener プラグイン（plugin:opener|open_url）で
  // OS の既定ブラウザに URL を開かせることを確認する。finally で __TAURI__ を消して他テストへの影響を防ぐ。
  it('routes evidence link clicks through the desktop opener', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    try {
      const { container } = renderWith(JSON.stringify(reviewDocument));
      await flush();

      const link = Array.from(container.querySelectorAll('a')).find(
        (anchor) =>
          anchor.getAttribute('href') === 'https://example.com/evidence.png',
      );
      expect(link).toBeDefined();

      const event = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      act(() => {
        link!.dispatchEvent(event);
      });

      expect(event.defaultPrevented).toBe(true);
      expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
        url: 'https://example.com/evidence.png',
      });
    } finally {
      delete (window as { __TAURI__?: unknown }).__TAURI__;
    }
  });
});
