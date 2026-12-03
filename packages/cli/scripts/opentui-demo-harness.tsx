/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * Offline no-flicker harness: mounts a representative streaming transcript on
 * a real CLI renderer so a PTY capture can measure the actual emitted byte
 * stream (full-screen clears, DEC 2026 balance). Needs no model credentials,
 * so it runs on fork PRs where secrets.QWEN_API_KEY is unavailable — the
 * live-model equivalent drives `packages/cli/dist/index.js` with
 * QWEN_TUI_RENDERER=opentui (opentui-noflicker.scenario.json). Exits cleanly
 * on its own — the runner treats timed-out captures as failures.
 *
 * Lives under packages/cli (like the other opentui parity scripts) so bun
 * resolves @opentui/* from the workspace's node_modules.
 *
 * Run with: bun packages/cli/scripts/opentui-demo-harness.tsx
 *
 * 日本語
 * オフラインのちらつき無し（no-flicker）検査用ハーネス: ストリーミング中の会話を模した表示を本物の
 * CLI レンダラー上にマウントし、PTY（疑似端末）でキャプチャして実際に出力されるバイト列を測れるようにする
 * （全画面クリアの回数、DEC 2026 の開始/終了の対応）。モデルの認証情報を必要としないので、
 * secrets.QWEN_API_KEY が使えないフォーク PR でも実行できる。実モデルを使う同等の検査は、
 * QWEN_TUI_RENDERER=opentui を付けて `packages/cli/dist/index.js` を動かす（opentui-noflicker.scenario.json）。
 * 自分で正常終了する（ランナーはタイムアウトしたキャプチャを失敗扱いにするため）。
 *
 * packages/cli の下に置いているのは（他の opentui パリティスクリプトと同様）、bun が @opentui/* を
 * このワークスペースの node_modules から解決できるようにするため。
 *
 * 実行: bun packages/cli/scripts/opentui-demo-harness.tsx
 *
 * 【補足】このファイルの役割: scripts/tui-parity/fixtures/scenarios/opentui-noflicker-offline.scenario.json の
 * argv から起動され、scripts/tui-parity のランナーが出力バイト列を検査する（CI: .github/workflows/tui-parity.yml）。
 * 「DEC 2026」は端末の同期出力（synchronized output）モード。描画の開始と終了をこのシーケンスで囲むと、
 * 端末は途中状態を表示せず一括で反映するので、ちらつきが出ない。開始と終了の数が揃っている（balanced）ことと、
 * 画面全消去が 0 回であることが合格条件。
 */
import { useEffect, useState } from 'react';
import { createCliRenderer } from '@opentui/core';
import { createRoot } from '@opentui/react';

// 【補足】DEMO_RUN_MS: ハーネス全体の実行時間（20 秒後に自分で終了）。CHUNK_DELAY_MS: 1 行ずつ追加する間隔。
const DEMO_RUN_MS = 20000;
const CHUNK_DELAY_MS = 80;

// Scripted "model reply": streamed in line chunks at a chat-like cadence,
// with a fenced code block and a dim status line so the capture exercises
// more than one style of frame update.
//
// 日本語
// 台本どおりの「モデルの返答」: チャットらしい間隔で 1 行ずつストリーミング表示する。
// フェンス付きコードブロックと薄い色のステータス行を含め、キャプチャが複数種類のフレーム更新を
// 検査できるようにしている。
const SCRIPT = [
  'The OpenTUI renderer keeps a virtual scrollbox as the single',
  'viewport: ink patch mode and the <Static> escape hatch are',
  'retired on this path.',
  '',
  'Cell-level diffing means a streaming reply only repaints the',
  'cells that changed — never the whole screen:',
  '',
  '```',
  'while (incoming) {',
  '  const cells = diff(prevFrame, nextFrame);',
  '  write(coalesce(cells)); // zero erase sequences',
  '}',
  '```',
  '',
  'DEC 2026 synchronized output frames the update so the terminal',
  'never shows a half-painted screen, and the byte stream stays',
  'balanced: one begin, one end, every time.',
  '',
  'Mouse selection, wheel scrolling and caret placement are',
  'first-class: hover highlights, drag selects, copy on release.',
  '',
  'This stream is scripted; it exists so the no-flicker gate can',
  'measure the renderer without model credentials.',
];

// 【補足】React の関数コンポーネント。sent（表示済み行数）を状態に持ち、タイマーで 1 ずつ増やして
// 再描画させることで、LLM のストリーミング応答と同じ「少しずつ伸びる」画面更新を再現する。
// useEffect の戻り値はアンマウント時のクリーンアップ（タイマー解除）。依存配列 [] なので初回マウント時に 1 回だけ実行。
function DemoStream() {
  const [sent, setSent] = useState(1);
  useEffect(() => {
    const timer = setInterval(() => {
      setSent((n) => (n >= SCRIPT.length ? n : n + 1));
    }, CHUNK_DELAY_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <box flexDirection="column" padding={1}>
      {SCRIPT.slice(0, sent).map((line, index) => (
        <text key={index}>{line}</text>
      ))}
      <box marginTop={1}>
        <text fg="#808080">
          {sent >= SCRIPT.length ? 'Ready.' : 'Streaming…'}
        </text>
      </box>
    </box>
  );
}

// Same renderer construction the product entry uses (start-opentui-ui.tsx):
// no Ctrl-C exit (the harness stops itself), mouse enabled.
// 製品のエントリ（start-opentui-ui.tsx）と同じ方法でレンダラーを作る:
// Ctrl-C では終了しない（ハーネスが自分で止まる）、マウス有効。
// 【補足】トップレベル await（モジュール直下での await）は ESM で使える構文。
const renderer = await createCliRenderer({
  exitOnCtrlC: false,
  useMouse: true,
});
createRoot(renderer).render(<DemoStream />);
setTimeout(() => process.exit(0), DEMO_RUN_MS);
