// 【補足】このファイルの役割: Markdown 内のセッションリンク（qwen-session://<id>[?workspace=<cwd>]）
// がクリックされたとき、別セッションを開くよう window にカスタム DOM イベント 'qwen:open-session' を送る。
// 呼び出し元: ./Markdown.tsx（リンククリック）と ./ToolGroup.tsx。受信側は ../../App.tsx のリスナーで、
// セッション一覧からの遷移と同じ処理（handleOpenSessionFromOverview）を行う。
// コンポーネント間で props を受け渡さずに済むよう、ブラウザ標準のイベント機構を疎結合な通知路として使っている。
// target: "<sessionId>" または "<sessionId>?workspace=<cwd>" 形式の文字列（スキーム部分は除去済み）。
// 処理:
// 1. '?' があればクエリ部分を URLSearchParams で解析し workspace パラメータを取り出す。
// 2. workspace があれば { sessionId, workspaceCwd, source: 'session-link' } のオブジェクトを、
//    無ければ target 文字列そのものをイベントの detail にする。
//    App.tsx 側は source === 'session-link' を見て、ワークスペースが固定された画面で別ワークスペースの
//    セッションへ飛ぶのを拒否する。
export function openSessionLink(target: string): void {
  const queryStart = target.indexOf('?');
  const workspaceCwd =
    queryStart === -1
      ? undefined
      : new URLSearchParams(target.slice(queryStart + 1)).get('workspace');
  const detail = workspaceCwd
    ? {
        sessionId: target.slice(0, queryStart),
        workspaceCwd,
        source: 'session-link',
      }
    : target;
  window.dispatchEvent(new CustomEvent('qwen:open-session', { detail }));
}
