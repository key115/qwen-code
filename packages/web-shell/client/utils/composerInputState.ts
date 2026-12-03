// 【補足】このファイルの役割: 入力欄（composer）の状態判定をまとめた純粋関数群。
// 「入力を無効化するか」「プレースホルダー文言をどれにするか」「送信をブロックするか」を
// App.tsx・components/ChatPane.tsx・managed 画面などで同じ規則で判定するために切り出している。

// 【補足】デーモンとの接続状態。
type ComposerConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export type ComposerPlaceholderState = 'idle' | 'processing';

// 【補足】ツール実行の承認待ち中、またはプロンプト送信準備中（画像の取り込み等）は入力欄を無効化する。
// 引数は分割代入（destructuring）で受け取っている。Java でいえば引数オブジェクトのフィールドを
// その場でローカル変数に展開する書き方。
export function shouldDisableComposerInput({
  pendingApproval,
  isPreparingPrompt,
}: {
  pendingApproval: boolean;
  isPreparingPrompt: boolean;
}): boolean {
  return Boolean(pendingApproval || isPreparingPrompt);
}

export function getComposerPlaceholderState({
  isPreparingPrompt,
  isStreaming,
}: {
  isPreparingPrompt: boolean;
  isStreaming: boolean;
}): ComposerPlaceholderState {
  if (isPreparingPrompt || isStreaming) return 'processing';
  return 'idle';
}

// 【補足】プレースホルダーの i18n キーを返す。戻り値型を 2 つの文字列リテラルのユニオンにしているので、
// switch で全ケースを網羅していないとコンパイルエラーになる（網羅性チェック）。
export function getComposerPlaceholderKey(input: {
  isPreparingPrompt: boolean;
  isStreaming: boolean;
}): 'editor.processing' | 'editor.placeholder' {
  switch (getComposerPlaceholderState(input)) {
    case 'processing':
      return 'editor.processing';
    case 'idle':
      return 'editor.placeholder';
  }
}

// 【補足】送信を止めるか。接続エラー時は常に止める。切断中でも既存セッションがあれば
// 送信を許す（【推測】再接続後に送る/キューに積む仕組みがあるため）。セッションがない切断中は止める。
export function shouldBlockComposerSubmit({
  connectionStatus,
  hasSession,
}: {
  connectionStatus: ComposerConnectionStatus;
  hasSession: boolean;
}): boolean {
  if (connectionStatus === 'error') return true;
  return connectionStatus === 'disconnected' && !hasSession;
}
