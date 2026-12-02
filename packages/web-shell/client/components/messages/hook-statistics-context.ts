// 【補足】このファイルの役割: フック（hooks: ツール実行前後などに走るユーザー定義処理）の
// ターン単位の統計を表示するための型と React コンテキストを定義する。
// - Provider は ../../daemon/session/DaemonSessionProvider.tsx（デーモン API でページ取得する実装を渡す）。
// - 利用側は ./HookStatistics.tsx（useContext(HookStatisticsContext)）。
// - ターンの対応表は ./hook-statistics-turns.ts の collectHookStatisticsTurns() が作る。
import { createContext } from 'react';
import type {
  HookTurnPage,
  DaemonSessionTurnHooksPageOptions,
} from '@qwen-code/sdk/daemon';
import type { DaemonTurnNavigationStore } from '../../daemon/session/turn-navigation-store.js';

// 【補足】1 ターン分の識別情報。promptId はデーモン側でターン（ユーザー入力 1 回分）を識別する ID、
// recordId はそのターンの先頭メッセージの元レコード ID（どちらも欠けることがあるため省略可能）。
export interface HookStatisticsTurn {
  sessionId: string;
  promptId?: string;
  recordId?: string;
}

// 【補足】統計データの取得元。readPage() は promptId に対応するフック実行記録を
// ページ単位（ページング）で非同期取得する（Promise を返す）。navigation はターン間移動の状態ストア。
export interface HookStatisticsSource {
  sessionId: string;
  navigation: DaemonTurnNavigationStore;
  readPage(
    promptId: string,
    options: DaemonSessionTurnHooksPageOptions,
  ): Promise<HookTurnPage>;
}

// 【補足】既定値 undefined = 統計機能なし（Provider の外、例えばエクスポート表示）。利用側は undefined を確認して表示を省く。
export const HookStatisticsContext = createContext<
  HookStatisticsSource | undefined
>(undefined);
