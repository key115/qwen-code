/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { render, Box, useApp } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import type { SessionListItem } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { getGitBranch } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { SessionPicker } from './SessionPicker.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: `qwen --resume`（引数なし、またはタイトル検索で複数一致）の
// ときに、メインの対話 UI を起動する前に単独で表示するセッション選択画面。
// packages/cli/src/llm.tsx の main 処理から動的 import（await import(...)）で読み込まれ、
// showResumeSessionPicker() が選ばれたセッション ID を Promise で返す。
// まだ Config / LoadedSettings が無い段階で動くため、プレビュー描画に必要な Context を
// スタブ（PREVIEW_CONFIG_STUB / PREVIEW_SETTINGS_STUB）で満たしている。
// 独自に Ink の render() を呼び、終了後に unmount して画面をクリアしてから呼び出し元に制御を戻す。

/**
 * `--resume` runs this picker BEFORE `loadCliConfig`, so no real Config /
 * LoadedSettings exist yet. But the preview render tree (HistoryItemDisplay
 * → ToolGroupMessage → ToolMessage) calls `useConfig()` / `useSettings()`,
 * which throw without a Provider mounted.
 *
 * These stubs satisfy the Context consumers. Every downstream access of
 * Config/Settings in the preview path is either optional-chained or gated
 * on states (Confirming / Executing) that never occur in resumed session
 * data, so the stubbed methods are only read, never invoked for real work.
 * Tool descriptions fall back to the raw function-call name (see
 * `buildResumedHistoryItems` handling when the registry returns undefined).
 *
 * 日本語
 * `--resume` はこのピッカーを `loadCliConfig` より前に実行するため、本物の Config /
 * LoadedSettings はまだ存在しない。しかしプレビューの描画ツリー（HistoryItemDisplay
 * → ToolGroupMessage → ToolMessage）は `useConfig()` / `useSettings()` を呼び、
 * Provider がマウントされていないと例外を投げる。
 *
 * これらのスタブは Context の利用側を満足させるためのもの。プレビュー経路での
 * Config/Settings へのアクセスはすべて、オプショナルチェーン（`?.`）されているか、
 * 再開データには決して現れない状態（Confirming / Executing）でガードされているため、
 * スタブのメソッドは読まれるだけで、実際の処理に使われることはない。
 * ツールの説明は生の関数呼び出し名にフォールバックする（レジストリが undefined を返した
 * 場合の `buildResumedHistoryItems` の処理を参照）。
 * 【補足】`as unknown as Config` は二段階の型アサーション。必要なメソッドだけを持つ
 * オブジェクトを Config 型として扱わせるための強制キャストで、Java のキャストと違い実行時の検査は無い。
 */
const PREVIEW_CONFIG_STUB = {
  getShouldUseNodePtyShell: () => false,
  getIdeMode: () => false,
  isTrustedFolder: () => false,
  getToolRegistry: () => ({ getTool: () => undefined }),
} as unknown as Config;

const PREVIEW_SETTINGS_STUB = {
  merged: { ui: {} },
} as unknown as LoadedSettings;

// 【補足】ピッカー本体（SessionPicker）をスタブ Context で包み、選択/キャンセル時に
// Ink アプリを終了（useApp().exit()）させる画面コンポーネント。
interface StandalonePickerScreenProps {
  sessionService: SessionService;
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  currentBranch?: string;
  initialSessions?: SessionListItem[];
}

function StandalonePickerScreen({
  sessionService,
  onSelect,
  onCancel,
  currentBranch,
  initialSessions,
}: StandalonePickerScreenProps): React.JSX.Element {
  const { exit } = useApp();
  const [isExiting, setIsExiting] = useState(false);
  const handleExit = () => {
    setIsExiting(true);
    exit();
  };

  // Return empty while exiting to prevent visual glitches
  // 終了処理中は空の要素を返し、表示の乱れを防ぐ
  if (isExiting) {
    return <Box />;
  }

  return (
    <ConfigContext.Provider value={PREVIEW_CONFIG_STUB}>
      <SettingsContext.Provider value={PREVIEW_SETTINGS_STUB}>
        <SessionPicker
          sessionService={sessionService}
          onSelect={(id) => {
            onSelect(id);
            handleExit();
          }}
          onCancel={() => {
            onCancel();
            handleExit();
          }}
          currentBranch={currentBranch}
          centerSelection={true}
          initialSessions={initialSessions}
          enablePreview
        />
      </SettingsContext.Provider>
    </ConfigContext.Provider>
  );
}

/**
 * Clears the terminal screen.
 * （端末画面をクリアする）
 */
function clearScreen(): void {
  // Move cursor to home position and clear screen
  // カーソルを左上（ホーム位置）に移動して画面を消去する（ESC[2J = 画面消去、ESC[H = カーソル移動）
  process.stdout.write('\x1b[2J\x1b[H');
}

/**
 * Shows an interactive session picker and returns the selected session ID.
 * Returns undefined if the user cancels or no sessions are available.
 *
 * 日本語
 * 対話型のセッションピッカーを表示し、選ばれたセッション ID を返す。
 * ユーザーがキャンセルした場合や、セッションが 1 つも無い場合は undefined を返す。
 * 【補足】処理の流れ:
 * 1. SessionService を作り、エージェント由来のセッション（sourceType が AGENT_HOST_SESSION_SOURCE_TYPE / AGENT_SESSION_SOURCE_TYPE のもの）を除いたセッションが
 *    1 つでもあるかを loadLastSession() で確認。無ければメッセージを出して終了
 * 2. 画面をクリアし、標準入力を raw モード（1 キーずつ受け取るモード）にする
 * 3. Ink で画面を描画し、waitUntilExit() でユーザーの選択/キャンセルを待つ
 * 4. 後片付け（unmount・画面クリア・raw モード復元）をして選択 ID で Promise を解決する
 * initialSessions: タイトル検索で複数一致した候補だけを表示したいときに渡す。
 * worktreeRoot: git worktree 利用時のセッション保存先の基準ディレクトリ。
 */
export async function showResumeSessionPicker(
  cwd: string = process.cwd(),
  initialSessions?: SessionListItem[],
  worktreeRoot?: string,
): Promise<string | undefined> {
  const sessionService = new SessionService(cwd, {
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  });
  const hasSession = await sessionService.loadLastSession({
    excludeSourceTypes: [
      AGENT_HOST_SESSION_SOURCE_TYPE,
      AGENT_SESSION_SOURCE_TYPE,
    ],
  });
  if (!hasSession) {
    writeStdoutLine('No sessions found. Start a new session with `qwen`.');
    return undefined;
  }

  // Clear the screen before showing the picker for a clean fullscreen experience
  // ピッカー表示前に画面をクリアし、すっきりした全画面表示にする
  clearScreen();

  // Enable raw mode for keyboard input if not already enabled
  // キーボード入力用の raw モードが未有効なら有効にする
  const wasRaw = process.stdin.isRaw;
  if (process.stdin.isTTY && !wasRaw) {
    process.stdin.setRawMode(true);
  }

  // 【補足】KeypressProvider は標準入力をキーイベントに変換して配る Context。
  // kitty キーボードプロトコルは使わず、Windows や Node 20 未満ではペーストの回避策を有効にする。
  // exitOnCtrlC: false にして Ctrl+C の処理を SessionPicker 側（キャンセル扱い）に任せる。
  return new Promise<string | undefined>((resolve) => {
    let selectedId: string | undefined;

    const { unmount, waitUntilExit } = render(
      <KeypressProvider
        kittyProtocolEnabled={false}
        pasteWorkaround={
          process.platform === 'win32' ||
          parseInt(process.versions.node.split('.')[0], 10) < 20
        }
      >
        <StandalonePickerScreen
          sessionService={sessionService}
          onSelect={(id) => {
            selectedId = id;
          }}
          onCancel={() => {
            selectedId = undefined;
          }}
          currentBranch={getGitBranch(cwd)}
          initialSessions={initialSessions}
        />
      </KeypressProvider>,
      {
        exitOnCtrlC: false,
      },
    );

    waitUntilExit().then(() => {
      unmount();

      // Clear the screen after the picker closes for a clean fullscreen experience
      // ピッカーを閉じた後も画面をクリアし、続くメイン画面をきれいに表示する
      clearScreen();

      // Restore raw mode state only if we changed it and user cancelled
      // (if user selected a session, main app will handle raw mode)
      // raw モードの状態は、ここで変更した場合かつユーザーがキャンセルした場合にだけ元に戻す
      // （セッションが選ばれた場合は、続いて起動するメインアプリが raw モードを扱う）
      if (process.stdin.isTTY && !wasRaw && !selectedId) {
        process.stdin.setRawMode(false);
      }

      resolve(selectedId);
    });
  });
}
