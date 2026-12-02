// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';

// 【補足】このファイルの役割: StreamingStatus.tsx（応答生成中の「処理中」インジケーター）の
// 単体テスト。スピナー・経過時間・推定トークン数・トークン速度・「esc to cancel」案内の表示と、
// デーモンが実行中プロンプトありと報告している間（hasActivePrompt）は idle でも表示が残ること
// （issue #9487 の回帰防止）を、偽タイマー（vi.useFakeTimers）で時間を進めながら検証する。

// 【補足】React の act() を使うテスト環境であることを React に知らせるグローバルフラグ。
// これが無いと act 外の更新に関する警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】daemon-react-sdk のフックの戻り値をテストから差し替えるための共有状態。
// streamingState は useStreamingState()、blocks は useTranscriptBlocks()（トークン推定の元になる
// トランスクリプトのブロック列。hooks/useStreamingLoadingMetrics.ts が読む）の値になる。
const mocks = vi.hoisted(() => ({
  streamingState: 'responding' as string,
  blocks: [] as DaemonTranscriptBlock[],
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useStreamingState: () => mocks.streamingState,
  useTranscriptBlocks: () => mocks.blocks,
}));

// 【補足】vi.mock の適用後に読み込むため、トップレベル await による動的 import を使う
// （ESM ではモジュールのトップレベルで await が使える）。
const { StreamingStatus } = await import('./StreamingStatus');

// 【補足】描画したルートを記録し、afterEach でまとめてアンマウント・DOM から除去する。
// 併せてモック状態・偽タイマー・spy を既定に戻し、テスト間の干渉を防ぐ。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  mocks.streamingState = 'responding';
  mocks.blocks = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】I18nProvider（英語）と WebShellCustomizationProvider（ホストからのカスタマイズ）で
// 包んで StreamingStatus を描画し、コンテナ要素を返すヘルパー。
function render(
  customization: WebShellCustomization = {},
  props: {
    showResponseTokensPerSecond?: boolean;
    hasActivePrompt?: boolean;
    startedAt?: number;
    backgroundLabel?: string;
    trailing?: ReactNode;
  } = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={customization}>
          <StreamingStatus {...props} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function labelText(container: HTMLElement): string | undefined {
  const status = container.firstElementChild;
  // spinner span, optional background label span, meta span — the label is the middle one.
  // （スピナーの span、任意のバックグラウンドラベルの span、メタ情報の span の順に並ぶ。ラベルは真ん中。）
  // 【補足】span が 3 つのときだけラベルがあるとみなし、その文字列を返す。無ければ undefined。
  const spans = status?.querySelectorAll('span') ?? [];
  return spans.length === 3 ? (spans[1]?.textContent ?? '') : undefined;
}

describe('StreamingStatus status line', () => {
  // 【補足】かつて存在した「15 秒ごとに切り替わる読み込みフレーズ」が無くなったことの確認。
  // 起動される setInterval が 100ms（読み込みメトリクスのポーリング）・1s（経過時間）・
  // 250ms（スピナー）の 3 つだけで、16 秒進めてもラベルが現れないことを検証する。
  it('renders spinner and metadata without any rotating loading phrase', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const container = render({});
      expect(labelText(container)).toBeUndefined();
      const spans = container.firstElementChild?.querySelectorAll('span') ?? [];
      expect(spans.length).toBe(2);
      expect(spans[0]?.textContent).not.toBe('');
      expect(container.textContent).toContain('esc to cancel');
      expect(container.textContent).toMatch(/\ds/);
      // Only the loading-metrics poll (100ms), elapsed clock (1s), and spinner
      // (250ms) intervals are armed — no 15s rotating-phrase timer.
      //
      // 日本語
      // 起動されるのは読み込みメトリクスのポーリング（100ms）、経過時間の時計（1s）、
      // スピナー（250ms）の各インターバルだけで、15 秒ごとのフレーズ切替タイマーは無い。
      expect(setIntervalSpy.mock.calls.map(([, delay]) => delay)).toEqual([
        100, 1000, 250,
      ]);
      act(() => {
        vi.advanceTimersByTime(16_000);
      });
      expect(labelText(container)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】非推奨になったホスト側カスタマイズ loadingPhrases（customization.tsx）が渡されても
  // 呼び出されず、その文言も表示されないこと（後方互換のため型は残っているが無視される）。
  it('ignores deprecated host loadingPhrases resolvers', () => {
    const resolver = vi.fn(() => ['should not appear']);
    const container = render({ loadingPhrases: resolver });
    expect(resolver).not.toHaveBeenCalled();
    expect(labelText(container)).toBeUndefined();
    expect(container.textContent).not.toContain('should not appear');
    expect(container.firstElementChild?.querySelectorAll('span').length).toBe(
      2,
    );
  });

  // 【補足】issue #9487: 無出力の長いツール実行で streamingState が idle に戻っても、
  // hasActivePrompt が true なら表示し続けること。
  it('stays visible when hasActivePrompt is true even if streamingState is idle (#9487)', () => {
    mocks.streamingState = 'idle';
    try {
      const container = render({}, { hasActivePrompt: true });
      expect(container.firstElementChild).not.toBeNull();
    } finally {
      mocks.streamingState = 'responding';
    }
  });
});

// 【補足】デーモンからの「実行中プロンプトあり」信号による表示維持（keep-alive）のテスト群。
describe('StreamingStatus daemon keep-alive (#9487)', () => {
  afterEach(() => {
    mocks.streamingState = 'responding';
  });

  it('stays visible while idle when the daemon reports an active prompt', () => {
    mocks.streamingState = 'idle';
    const container = render({}, { hasActivePrompt: true });
    expect(container.firstElementChild).not.toBeNull();
    // The hint stays honest: the cancel gates include the daemon signal.
    // （キャンセル案内は嘘にならない: Esc キャンセルの判定条件にもデーモンの信号が含まれている。）
    expect(container.textContent).toContain('esc to cancel');
  });

  // 【補足】idle かつ実行中プロンプトも無いなら、何も描画しない（通常の待機状態）。
  it('still renders nothing while idle without an active prompt', () => {
    mocks.streamingState = 'idle';
    const container = render({}, { hasActivePrompt: false });
    expect(container.firstElementChild).toBeNull();
  });

  // 【補足】無出力区間で startedAt が渡されなくなっても、経過時間が 0 に戻らずターン開始時刻
  // （10 分前）から数え続けること、デーモン側でターンが終わったら表示が消えることを確認する。
  // 同じ root に props を変えて再描画するため、ここでは render ヘルパーを使わず tree() を自作している。
  it('keeps the elapsed clock anchored across a silent gap', () => {
    vi.useFakeTimers();
    try {
      mocks.streamingState = 'responding';
      const anchor = Date.now() - 10 * 60 * 1000; // turn started 10 min ago （ターンは 10 分前に開始した）
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const tree = (props: {
        startedAt?: number;
        hasActivePrompt?: boolean;
      }) => (
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus {...props} />
          </WebShellCustomizationProvider>
        </I18nProvider>
      );

      act(() => root.render(tree({ startedAt: anchor })));
      mounted.push({ root, container });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(container.textContent).toContain('10m 1s');

      // Silent gap: streaming settles to idle but the daemon still owns the
      // prompt, and the host's startedAt memo goes undefined with it.
      //
      // 日本語
      // 無出力区間: ストリーミングは idle に落ち着くが、プロンプトはまだデーモンが保持している。
      // それに伴いホスト側でメモ化された startedAt も undefined になる。
      mocks.streamingState = 'idle';
      act(() => root.render(tree({ hasActivePrompt: true })));
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      // The clock kept counting from the turn anchor instead of resetting.
      // （時計はリセットされず、ターンの起点から数え続けている。）
      expect(container.textContent).toContain('10m 4s');
      expect(container.textContent).not.toContain('(0s');

      // Turn settles on the daemon side: the indicator clears.
      // （デーモン側でターンが終了すると、インジケーターは消える。）
      act(() => root.render(tree({ hasActivePrompt: false })));
      expect(container.firstElementChild).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】keep-alive 中（idle だが実行中プロンプトあり）もスピナーが 250ms ごとに回ること。
  // 止まったスピナーは「固まった」ように見えるため。
  it('advances the spinner frames during an idle keep-alive gap', () => {
    vi.useFakeTimers();
    try {
      mocks.streamingState = 'idle';
      const container = render({}, { hasActivePrompt: true });
      const spinner = container.firstElementChild!.querySelector('span')!;
      const firstFrame = spinner.textContent;
      expect(firstFrame).not.toBe('');
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(spinner.textContent).not.toBe(firstFrame);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】バックグラウンドターン（例: Explore サブエージェント）の結果処理中に、ホストから
// 渡された startedAt で経過時間（42s）を復元し、「Processing Explore results」ラベルを出すこと。
// Date.now を固定して経過秒をちょうど 42 にしている。
it('restores background execution time and label during a silent tool call', () => {
  mocks.streamingState = 'idle';
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const container = render(
    {},
    {
      hasActivePrompt: true,
      startedAt: now - 42_000,
      backgroundLabel: 'Explore',
    },
  );
  expect(container.textContent).toContain('Processing Explore results');
  expect(container.textContent).toContain('42s');
  mocks.streamingState = 'responding';
});

// 【補足】推定トークン数とトークン速度（t/s）表示のテスト群。
// トークン推定は「文字数 / 4」（hooks/useStreamingLoadingMetrics.ts）なので、80 文字なら 20 tokens。
describe('StreamingStatus response speed', () => {
  // 【補足】ストリーミング中のアシスタント応答ブロック 1 件だけをトランスクリプトに置く。
  function stream(text: string): void {
    mocks.blocks = [
      {
        id: 'reply',
        kind: 'assistant',
        text,
        streaming: true,
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
    ];
  }

  // 【補足】5 秒経過後に「推定トークン数 / 経過秒」を表示すること（20/5=4.0、100/5=20）。
  // 10 未満は小数 1 桁、10 以上は整数で表示する。経過 0 秒の時点では速度を出さない。
  // $rate はオブジェクト引数の it.each でプロパティ値をテスト名に埋め込む記法。
  it.each([
    { chars: 80, rate: '4.0 t/s' },
    { chars: 400, rate: '20 t/s' },
  ])(
    'shows $rate from the current token estimate over elapsed time',
    ({ chars, rate }) => {
      vi.useFakeTimers();
      stream('x'.repeat(chars));
      const container = render({}, { showResponseTokensPerSecond: true });
      expect(container.textContent).not.toContain('t/s');
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(container.textContent).toContain(`${chars / 4} tokens`);
      expect(container.textContent).toContain(rate);
    },
  );

  // 【補足】設定 showResponseTokensPerSecond が無効（既定）なら、トークン数は出すが速度は出さない。
  it('keeps the token counter without a rate when the setting is disabled', () => {
    vi.useFakeTimers();
    stream('x'.repeat(80));
    const container = render();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('20 tokens');
    expect(container.textContent).not.toContain('t/s');
  });

  // 【補足】streamingState が 'waiting'（ツール承認待ち等）の間は、トランスクリプトに
  // streaming: true のブロックが残っていても速度を出さない（意味のない値になるため）。
  it('hides the rate while waiting even if the transcript retains a streaming block', () => {
    vi.useFakeTimers();
    mocks.streamingState = 'waiting';
    stream('x'.repeat(80));
    const container = render({}, { showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('20 tokens');
    expect(container.textContent).not.toContain('t/s');
  });
});

// 【補足】trailing プロップ（例: 待ち時間用ミニゲームのボタン）がステータス行の末尾に置かれること。
describe('StreamingStatus trailing slot', () => {
  it('renders the trailing control after the status metadata', () => {
    const container = render(
      {},
      { trailing: <button type="button">game</button> },
    );
    const status = container.firstElementChild;
    expect(status?.lastElementChild?.textContent).toBe('game');
  });
});
