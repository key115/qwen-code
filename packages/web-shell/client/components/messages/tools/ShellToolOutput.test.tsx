// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ACPToolCall } from '../../../adapters/types';
import { I18nProvider } from '../../../i18n';
import { TranscriptRenderModeProvider } from '../../../transcriptRenderMode';
import { ShellToolOutput } from './ShellToolOutput';

// 【補足】このファイルの役割: ShellToolOutput.tsx（シェル実行ツール run_shell_command の展開カード）の
// 表示仕様を網羅的に検証する。呼び出し元は messages/ToolGroup.tsx。
// rawOutput には次の 3 系統があり、それぞれの表示を確認している:
//   (a) 文字列（旧形式。"Command: ...\nDirectory: ...\nOutput: ..." という封筒形式の場合もある）
//   (b) 構造化された最終結果（type: 'shell_result', version: 1）。終了コード・作業ディレクトリ・
//       通知・出力ファイルなどのメタデータを持つ
//   (c) 実行中のライブ出力（ansiOutput / totalLines / totalBytes を持つオブジェクト）
// 主な観点: 「出力なし」と「出力が取得できない」の区別、終了状態（成功/失敗/キャンセル/タイムアウト）
// の表示、制御文字のエスケープとコピー時の生データ、document モード（`/export html` 等の静的出力）
// で操作ボタンを出さないこと。

// 【補足】クリップボード書き込みをモックし、実際の navigator.clipboard を使わずに
// 「何がコピーされたか」を検証できるようにする。下の await import でモック版の関数を取得している。
vi.mock('../../../utils/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));
const { writeClipboardText } = await import('../../../utils/clipboard');
// 【補足】React に「act() を使うテスト環境」であることを伝えるフラグ。globalThis の型に
// このプロパティが無いため、型アサーション（as）で一時的に型を広げてから代入している。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
// 【補足】各テスト後に描画を片付け、モックの呼び出し履歴をクリアする（前のテストのコピー記録が
// toHaveBeenLastCalledWith の検証に混ざらないようにするため）。
afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  vi.clearAllMocks();
});
// 【補足】既定のコマンド。ソース上の `\\n` は文字列中ではバックスラッシュと n の 2 文字になる。
const command = 'printf "health OK\\n"';
// 【補足】テスト用のシェルツール呼び出しを作るファクトリ。text はモデル向けの content（LLM に
// 返されたテキスト）で、既定は「完了済み・既定コマンド付き」。overrides で一部を上書きする。
function tool(text: string, overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'shell-1',
    toolName: 'run_shell_command',
    status: 'completed',
    args: { command },
    content: [{ type: 'content', content: { type: 'text', text } }],
    ...overrides,
  };
}
// 【補足】旧形式の出力文字列（封筒 envelope 形式）を組み立てる。シェルツールが LLM 向けに返していた
// "Command: / Directory: / Output: / Error: / Exit Code: / Signal: / Process Group PGID:" の並び。
// UI はこれを解析せずそのまま表示する（下の 'keeps legacy text verbatim' で検証）。
function envelope(
  output = 'health OK',
  footer = 'Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: 42',
  cmd = command,
) {
  return `Command: ${cmd}\nDirectory: (root)\nOutput: ${output}\n${footer}`;
}
// 【補足】英語 UI で描画するヘルパー。documentMode=true で静的トランスクリプト（document モード）として
// 描画し、false なら通常の対話（interactive）モードで描画する。
function render(value: ACPToolCall, documentMode = false) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider
          value={documentMode ? 'document' : 'interactive'}
        >
          <ShellToolOutput tool={value} />
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    ),
  );
  return container;
}

// 【補足】構造化されたシェル最終結果（shell_result, version 1）のテスト用データを作る。
// text は旧クライアント向けの表示用テキスト、output が実際の標準出力。outcome は終了の種別
// （completed / failed / timed_out / cancelled）で、exitCode や signal とは別に「どう終わったか」を表す。
function result(overrides: Record<string, unknown> = {}) {
  return {
    type: 'shell_result',
    version: 1,
    text: 'Legacy display text',
    output: 'health OK',
    directory: '/workspace',
    exitCode: 0,
    signal: null,
    pid: 42,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
    ...overrides,
  };
}

// 【補足】シェル結果の表示に関するテスト群。
describe('shell result presentation', () => {
  // 【補足】開始・終了時刻しか無い（出力もコマンドも無い）場合、経過時間「3s」は状態表示の横に出し、
  // 中身の無い「Execution details」（dl 要素の詳細リスト）は表示しないことを確認する。
  it('does not open an empty execution details list for elapsed-only metadata', () => {
    render(
      tool('', {
        args: undefined,
        content: undefined,
        startTime: 1000,
        endTime: 4000,
      }),
    );
    expect(container.textContent).toContain('Completed3s');
    expect(container.textContent).not.toContain('Execution details');
    expect(container.querySelector('dl')).toBeNull();
  });

  // 【補足】実行中のライブ出力に行数（totalLines）またはバイト数（totalBytes）だけがある場合でも、
  // 詳細リストにその 1 項目が表示されることを確認する（上のテストとの境界ケース）。
  // `$field` はテスト名にオブジェクトの field の値を埋め込む vitest の記法。
  it.each([
    { field: 'totalLines', label: 'Output lines', value: 3 },
    { field: 'totalBytes', label: 'Output bytes', value: 9 },
  ])(
    'shows execution details for a lone $field counter',
    ({ field, label, value }) => {
      render(
        tool('', {
          status: 'in_progress',
          args: undefined,
          content: undefined,
          rawOutput: { ansiOutput: [], [field]: value },
        }),
      );
      expect(container.querySelector('dl')?.textContent).toBe(
        `${label}${value}`,
      );
    },
  );

  // 【補足】中身を解釈できない構造化結果でも「記録はある」ので、「出力なし（No output）」と表示し、
  // 「取得できない（unavailable）」とは表示しないことを確認する。
  it('keeps an opaque recorded result distinct from missing output', () => {
    render(tool('', { content: undefined, rawOutput: { type: 'structured' } }));
    expect(container.textContent).toContain('No output');
    expect(container.textContent).not.toContain('unavailable');
  });

  // 【補足】document モードで構造化メタデータの無い旧形式テキストは、解析せず全文をそのまま表示し、
  // 折りたたみ（details）・タイムアウト既定値の表示・ボタン類を一切出さないことを確認する。
  it('uses an intact text fallback for documents without structured metadata', () => {
    const text = envelope('failed output');
    render(tool(text, { status: 'failed' }), true);
    expect(container.textContent).toContain(text);
    expect(container.querySelector('details')).toBeNull();
    expect(container.textContent).not.toContain('Use default');
    expect(container.querySelector('button')).toBeNull();
  });
  // 【補足】document モードで、封筒テキストにコマンドが含まれる場合はコマンド欄を別に出さない
  // （split(command) の結果が長さ 2 ＝ コマンドの出現が 1 回だけ）ことを確認する。
  it('does not repeat the command a second time in documents', () => {
    render(tool(envelope()), true);
    // The collapsed row header already carries the command; the card body must
    // not add a second copy next to the one inside the fallback envelope.
    // 折りたたまれた行のヘッダーが既にコマンドを表示しているので、カード本文はフォールバック用の
    // 封筒テキスト内のコマンドに加えて、もう 1 つコピーを追加してはならない。
    expect(container.textContent?.split(command)).toHaveLength(2);
  });
  // 【補足】document モードで旧形式の出力が空文字列なら「No output」と表示する。
  it('labels an empty legacy result in documents', () => {
    render(tool(''), true);
    expect(container.textContent).toContain('No output');
  });
  // 【補足】content が undefined または空配列（＝出力の記録自体が無い）場合は「出力が取得できない」
  // 文言を出し、「No output」とは区別すること、また出力コピーボタンが無効化されることを確認する。
  // `%j` はテスト名に引数を JSON 形式で埋め込む指定。
  it.each([undefined, []])(
    'distinguishes missing output from an empty result (%j)',
    (content) => {
      render(tool('', { content, args: undefined, status: 'failed' }));
      expect(container.textContent).toContain(
        'Output is unavailable for this tool call.',
      );
      expect(container.textContent).not.toContain('No output');
      expect(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Copy output"]',
        )?.disabled,
      ).toBe(true);
    },
  );
  // 【補足】document モードでも出力の記録が無ければ「取得できない」文言を出す。
  it('labels missing output in documents', () => {
    render(tool('', { content: undefined }), true);
    expect(container.textContent).toContain(
      'Output is unavailable for this tool call.',
    );
    expect(container.textContent).not.toContain('No output');
  });
  // 【補足】実行中で出力がまだ届いていない場合は「Waiting for output…」を出し、
  // 「取得できない」とは判定しない（実行中に未着なのは正常なため）。
  it('keeps waiting while output has not arrived', () => {
    render(tool('', { content: undefined, status: 'in_progress' }));
    expect(container.textContent).toContain('Waiting for output…');
    expect(container.textContent).not.toContain('Output is unavailable');
  });
  // 【補足】キャンセル・タイムアウト・シグナルで終了した失敗では、exitCode=0 が入っていても
  // それは実際の終了コードではなく形式上の値（synthetic）なので、「Exit code 0」や
  // 「Exited with code」を表示しないことを確認する（誤って成功に見えるのを防ぐ）。
  it.each([
    ['cancelled', null],
    ['timed_out', null],
    ['failed', 15],
  ])('hides synthetic exit zero for %s / signal %s', (outcome, signal) => {
    render(tool('', { rawOutput: result({ outcome, signal, exitCode: 0 }) }));
    expect(container.querySelector('dl')?.textContent).not.toContain(
      'Exit code',
    );
    expect(
      container.querySelector('[class*="shellStatus"]')?.textContent,
    ).not.toContain('Exited with code');
  });

  // 【補足】未知のバージョン（version: 2）の shell_result は、構造を解釈せずに互換用の text
  // （'Legacy display text'）を表示する。将来のサーバーが新形式を返しても古い UI が壊れないための検証。
  it('uses compatible text for unknown structured versions', () => {
    const rawOutput = result({ version: 2, notices: ['future notice'] });
    render(tool('', { rawOutput }));
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe('Legacy display text');
  });
  // 【補足】未知バージョンで text も無い場合は、情報を落とさないよう JSON 文字列化して表示する。
  it('preserves JSON when an unknown result has no text fallback', () => {
    const rawOutput = { type: 'shell_result', version: 2, data: 'future' };
    render(tool('', { rawOutput }));
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe(JSON.stringify(rawOutput, null, 2));
  });
  // 【補足】outcome が completed なら exitCode=1 でも失敗扱いにしない（例: grep が一致なしで 1 を返す）。
  // 状態は「Completed」で失敗アイコン（lucide-circle-x）も出さず、終了コード 1 は詳細リストにだけ出す。
  it('does not mark a completed no-match result as failure', () => {
    render(tool('', { rawOutput: result({ exitCode: 1 }) }));
    expect(container.textContent).toContain('Completed');
    expect(container.textContent).not.toContain('Exited with code 1');
    expect(container.querySelector('.lucide-circle-x')).toBeNull();
    expect(container.querySelector('dl')?.textContent).toContain('Exit code1');
  });
  // 【補足】実行中の経過時間（55 秒開始・現在 60 秒 → 5s）が、折りたたまれた詳細欄の外の
  // 状態表示に出ること、最後の詳細欄（実行情報）は閉じた状態であることを確認する。
  it('shows running elapsed time outside collapsed details', () => {
    // Fake timers: the elapsed string is rounded from a wall-clock gap, so a
    // live-clock fixture flips 5s to 6s on a loaded worker with no code
    // regression.
    // 偽のタイマー（fake timers）を使う: 経過時間の文字列は実時間の差を丸めて作るので、実時計に依存した
    // テストデータだと、負荷の高いワーカー上ではコードに回帰が無くても 5s が 6s に変わってしまう。
    // 【補足】vi.setSystemTime(60_000) で Date.now() を 60 秒に固定する。finally で必ず実時計に戻し、
    // 他のテストへ影響させない。
    vi.useFakeTimers();
    vi.setSystemTime(60_000);
    try {
      render(tool('', { status: 'in_progress', startTime: 55_000 }));
      expect(
        container.querySelector('[class*="shellStatus"]')?.textContent,
      ).toMatch(/Running.*5s/);
      expect(
        container
          .querySelector('[class*="shellDetails"]:last-child')
          ?.hasAttribute('open'),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  // 【補足】完了済みで endTime がある場合は、開始〜終了の差（65 秒 → "1m 5s"）を表示し続ける。
  it('keeps the elapsed time once a completed command has an endTime', () => {
    render(
      tool('', { status: 'completed', startTime: 1_000, endTime: 66_000 }),
    );
    expect(
      container.querySelector('[class*="shellStatus"]')?.textContent,
    ).toMatch(/Completed.*1m 5s/);
  });
  // 【補足】構造化結果がある場合、モデル向けテキスト（content）ではなく output を表示する。
  // ANSI エスケープ（\x1b[32m＝緑）は除去されて色付きの span として描画され、成功表示と作業
  // ディレクトリが出る。details の開閉は [コマンド=開, 出力=開, 実行詳細=閉] になる。
  it('reads structured output and metadata independently of model text', () => {
    render(
      tool('model text must not become output', {
        rawOutput: result({ output: '\x1b[32mhealthy\x1b[0m' }),
      }),
    );
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe('healthy');
    expect(
      container.querySelector('pre span')?.getAttribute('style'),
    ).toContain('color');
    expect(container.textContent).toContain('Succeeded');
    expect(container.textContent).toContain('/workspace');
    expect(container.textContent).not.toContain('model text');
    expect(
      [...container.querySelectorAll('details')].map((d) => d.open),
    ).toEqual([true, true, false]);
  });

  // 【補足】signal が 0 のとき、JSX の `{0 && ...}` が 0 をそのまま描画してしまう典型的な React の
  // 落とし穴を防げているかの検証。本体の直下にテキストノード（nodeType === 3）が無く、
  // 「Signal:」も表示されないことを確認する（ShellToolOutput.tsx は `!!result?.signal` で真偽値化している）。
  it('does not render a bare zero for signal zero', () => {
    render(tool('model text', { rawOutput: result({ signal: 0 }) }));
    const body = container.querySelector('[class*="shellBody"]');
    expect(body).not.toBeNull();
    expect(
      [...body!.childNodes]
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent)
        .join(''),
    ).toBe('');
    expect(container.textContent).not.toContain('Signal:');
  });

  // 【補足】旧形式の文字列出力（封筒形式・注記付き・普通の文字列・JSON 風の文字列）は解析せず、
  // そのまま全文を表示する。構造化結果ではないので「Succeeded」ではなく「Completed」と表示する。
  it.each([
    envelope(),
    envelope() + '\nNote: long running',
    'plain output',
    '{"ansiOutput":[],"message":"important"}',
  ])('keeps legacy text verbatim without parsing: %s', (text) => {
    render(tool(text));
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe(text);
    expect(container.textContent).toContain('Completed');
    expect(container.textContent).not.toContain('Succeeded');
    // The command appears exactly once: inside the fallback envelope when the
    // envelope already leads with it, otherwise in the Command section.
    // コマンドはちょうど 1 回だけ現れる: 封筒テキストの先頭にコマンドがあればその中に、
    // そうでなければ Command セクションに表示される。
    expect(container.textContent?.split(command)).toHaveLength(2);
  });

  // 【補足】構造化結果の outcome ごとに状態ラベル（終了コード付き失敗 / タイムアウト / キャンセル）、
  // エラー文、シグナル番号が表示されることを確認する。キャンセルはユーザー操作なので失敗アイコンを出さない。
  it.each([
    ['failed', 2, 'Exited with code 2'],
    ['timed_out', null, 'Timed out'],
    ['cancelled', null, 'Cancelled'],
  ])('uses structured %s outcome', (outcome, exitCode, label) => {
    render(
      tool('model text', {
        rawOutput: result({
          outcome,
          exitCode,
          error: 'diagnostic',
          signal: 15,
        }),
      }),
    );
    expect(container.textContent).toContain(label);
    expect(container.textContent).toContain('diagnostic');
    expect(container.textContent).toContain('Signal: 15');
    if (outcome === 'cancelled') {
      expect(container.querySelector('.lucide-circle-x')).toBeNull();
    } else {
      expect(container.querySelector('.lucide-circle-x')).not.toBeNull();
    }
  });

  // 【補足】正常終了の構造化結果では成功アイコン（lucide-circle-check）を出し、失敗アイコンは出さない。
  it('shows a success icon for a clean structured exit', () => {
    render(tool('', { rawOutput: result() }));
    expect(container.querySelector('.lucide-circle-check')).not.toBeNull();
    expect(container.querySelector('.lucide-circle-x')).toBeNull();
  });

  // 【補足】長時間実行の通知・出力切り詰めの表示・出力ファイルのパスは出力欄の外に表示し、
  // 「出力をコピー」ボタンでは標準出力（'health OK'）だけがコピーされ、コピー済みのチェック
  // アイコンが表示されることを確認する。
  it('keeps long-running notices outside output and copies stdout only', async () => {
    render(
      tool('model text', {
        rawOutput: result({
          notices: ['This foreground command ran for 90s'],
          truncated: true,
          outputFiles: ['/tmp/output.txt'],
        }),
      }),
    );
    expect(container.textContent).toContain(
      'This foreground command ran for 90s',
    );
    expect(container.textContent).toContain('Output preview truncated');
    expect(container.textContent).toContain('/tmp/output.txt');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Copy output"]')
        ?.click(),
    );
    expect(writeClipboardText).toHaveBeenLastCalledWith('health OK');
    expect(
      container.querySelector('button[aria-label="Copy output"] .lucide-check'),
    ).not.toBeNull();
  });

  // 【補足】構造化結果の output は加工せずそのまま表示・コピーする。旧形式のメタデータに見える文字列
  // （'(empty)' や 'Exit Code: 42'）でも解釈しない。空文字列なら「No output」を表示し、
  // コピーボタンは無効化される。
  it.each(['', '(empty)', 'Error: user log\nExit Code: 42'])(
    'preserves exact structured output: %s',
    async (output) => {
      render(tool('unrelated text', { rawOutput: result({ output }) }));
      expect(
        container.querySelector('[class*="shellDetails"] > pre')?.textContent,
      ).toBe(output || 'No output');
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy output"]',
      )!;
      expect(button.disabled).toBe(!output);
      if (output) {
        await act(async () => button.click());
        expect(writeClipboardText).toHaveBeenLastCalledWith(output);
      }
    },
  );

  // 【補足】rawOutput が文字列なら、モデル向けの content（ここではフッターの操作案内）より優先して表示する。
  // 例: フォアグラウンドのコマンドをバックグラウンドへ移した際の表示用メッセージ。
  it('prefers a string rawOutput display over model-facing content', () => {
    render(
      tool('Foreground command moved… press ↓ + Enter on the footer pill', {
        rawOutput: 'Promoted to background: sh_1',
      }),
    );
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe('Promoted to background: sh_1');
    expect(container.textContent).not.toContain('footer pill');
  });

  // 【補足】rawOutput が空文字列なら、それを「出力は空」という確定情報として扱い、
  // content の封筒テキストにフォールバックしないことを確認する。
  it('treats an empty string rawOutput as authoritative empty output', () => {
    // A persisted empty display string is falsy but still authoritative: the
    // card must not fall back to the model-facing envelope in `content`.
    // 永続化された空の表示用文字列は falsy（偽と評価される値）だが、それでも確定的な値である。
    // カードは `content` にあるモデル向けの封筒テキストにフォールバックしてはならない。
    render(tool(envelope(''), { rawOutput: '' }));
    expect(container.textContent).not.toContain('Directory:');
    expect(
      container.querySelector('button[aria-label="Copy command"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe('No output');
  });

  // 【補足】コマンド中の制御文字（\u202e＝右から左への書字方向を強制する RLO 文字）は、表示上は
  // "\u202e" とエスケープして見せ、コピー時は元の生の文字列を渡すことを確認する。
  // RLO は表示順を偽装してコマンドの中身を誤認させる攻撃に使えるため、画面ではそのまま描画しない。
  it('escapes control characters in the rendered command but copies it raw', async () => {
    const tricky = 'ls \u202efile';
    render(tool('', { args: { command: tricky } }));
    const commandPre = container.querySelector('[class*="shellSection"] pre');
    expect(commandPre?.textContent).toBe('ls \\u202efile');
    expect(commandPre?.textContent).not.toContain('\u202e');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Copy command"]')
        ?.click(),
    );
    expect(writeClipboardText).toHaveBeenLastCalledWith(tricky);
  });

  // 【補足】出力に含まれる制御文字も同様に、表示はエスケープ・コピーは生データ。
  it('escapes control characters in rendered output but copies it raw', async () => {
    const tricky = 'a\u202eb';
    render(tool('unrelated text', { rawOutput: result({ output: tricky }) }));
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe('a\\u202eb');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Copy output"]')
        ?.click(),
    );
    expect(writeClipboardText).toHaveBeenLastCalledWith(tricky);
  });

  // 【補足】複数行コマンドが改行を含めて正確にコピーされること、同じツールを document モードで
  // 再描画すると、すべての details が開いた状態になり、ボタンが一切出ないことを確認する。
  it('copies the exact command and renders all content without actions in documents', async () => {
    const command = 'printf "one"\nprintf "two"';
    const value = tool('model', { args: { command }, rawOutput: result() });
    render(value);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Copy command"]')
        ?.click(),
    );
    expect(writeClipboardText).toHaveBeenLastCalledWith(command);
    act(() =>
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="document">
            <ShellToolOutput tool={value} />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      ),
    );
    expect(
      [...container.querySelectorAll('details')].every((d) => d.open),
    ).toBe(true);
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】実行中のライブ出力（ansiOutput）は色付きで描画し、指定タイムアウト（30000 ms）と
  // 実行中アイコン（lucide-loader-circle）を出す。一方、rawOutput がライブ出力に見える JSON 文字列でも、
  // 文字列であれば解析せずそのまま表示する（普通の JSON 出力を誤ってライブ出力扱いしない）。
  it('renders running structured ANSI but preserves ordinary JSON stdout', () => {
    render(
      tool('', {
        status: 'in_progress',
        args: { command, timeout: 30000 },
        rawOutput: {
          ansiOutput: [[{ text: 'green', fg: '#00ff00' }]],
          totalLines: 1,
          totalBytes: 5,
        },
      }),
    );
    expect(container.textContent).toContain('green');
    expect(container.textContent).toContain('30000 ms');
    expect(container.querySelector('.lucide-loader-circle')).not.toBeNull();
    const text = '{"ansiOutput":[],"message":"important diagnostic"}';
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ShellToolOutput
            tool={tool(text, { status: 'in_progress', rawOutput: text })}
          />
        </I18nProvider>,
      ),
    );
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe(text);
  });

  // 【補足】実行中の rawOutput に未知のフィールド（message）がある場合、ライブ出力として解釈できず
  // 情報を落とさないよう、オブジェクト全体を JSON として表示する。
  it('does not drop unknown structured fields', () => {
    const rawOutput = { ansiOutput: [], message: 'diagnostic' };
    render(tool('', { status: 'in_progress', rawOutput }));
    expect(
      container.querySelector('[class*="shellDetails"] > pre')?.textContent,
    ).toBe(JSON.stringify(rawOutput, null, 2));
  });

  // 【補足】1. 実行中で出力未着なら「Waiting for output」と、timeout 未指定時の「Use default」を表示する。
  // 2. キャンセルされたバックグラウンド実行（wasCancelled）は「Cancelled」と表示し、
  //    タイムアウト行も、根拠の無い「Succeeded」も出さない。
  it('shows waiting output, default timeout and cancellation without invented success', () => {
    render(tool('', { status: 'in_progress' }));
    expect(container.textContent).toContain('Waiting for output');
    expect(container.textContent).toContain('Use default');
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ShellToolOutput
            tool={tool('model text', {
              wasCancelled: true,
              args: { command, is_background: true },
            })}
          />
        </I18nProvider>,
      ),
    );
    expect(
      container.querySelector('[class*="shellStatus"]')?.textContent,
    ).toContain('Cancelled');
    expect(container.textContent).not.toContain('Timeout');
    expect(container.textContent).not.toContain('Succeeded');
  });

  // 【補足】タイムアウトはフォアグラウンド実行にだけ意味があるため、run_in_background 引数付きでは出さない。
  it('omits the foreground timeout row for a run_in_background arg', () => {
    render(
      tool('', {
        status: 'in_progress',
        args: { command, run_in_background: true },
      }),
    );
    expect(container.textContent).not.toContain('Timeout');
  });

  // 【補足】executionMode が 'background' の場合もタイムアウト行を出さない。
  it('omits the foreground timeout row for background execution mode', () => {
    render(tool('', { status: 'in_progress', executionMode: 'background' }));
    expect(container.textContent).not.toContain('Timeout');
  });

  // 【補足】クリップボード書き込みが拒否された（mockRejectedValueOnce）場合、
  // role="status" の領域に「Failed to copy」の通知を出すことを確認する。
  it('reports clipboard failure', async () => {
    vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error('denied'));
    render(tool('plain'));
    await act(async () => container.querySelector('button')?.click());
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Failed to copy',
    );
  });
});
