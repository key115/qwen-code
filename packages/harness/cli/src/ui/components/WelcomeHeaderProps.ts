export interface CliWelcomeHeaderProps {
  /** Display name for the welcome header. */
  // ようこそヘッダーに表示する名前。
  cliDisplayName: string;
  /** Terminal columns available to the header. */
  // ヘッダーの表示に使える端末の桁数。
  terminalWidth: number;
  /** Running version, e.g. "1.1.58". */
  // 実行中のバージョン番号。
  // たとえば「1.1.58」。
  version: string;
  /** Running version label, e.g. "v1.1.58". */
  // 実行中のバージョンの表示用ラベル。
  // たとえば「v1.1.58」。
  versionLabel: string;
  /** Host-owned tips; call `markShown` once the tips are actually on screen. */
  // ホストが提供するヒント。
  // 実際に画面に表示した時点で markShown を呼ぶ。
  tips?: { title: string; lines: readonly string[]; markShown(): void };
}
