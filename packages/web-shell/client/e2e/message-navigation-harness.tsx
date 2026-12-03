import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import type { WebShellApi, WebShellMessageNavigationRequest } from '../index';
// 【補足】このファイルの役割: メッセージ間ナビゲーション（セッション概要パネル、指定メッセージへの
// ジャンプ）の E2E ハーネス。message-navigation-harness.html から読み込まれ、
// web-shell.message-navigation.spec.ts と utils/conversationSearchScenario.ts から使われる。
// `import type` は型だけを取り込む構文で、実行時の JS には残らない。
// 下の動的 import の `@vite-ignore` は Vite の動的 import 警告を抑止する指示。
const entry = '../index.tsx';
const { WebShellWithProviders } = await import(/* @vite-ignore */ entry);
const params = new URLSearchParams(window.location.search);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.classList.add(`theme-${theme}`);
document.documentElement.classList.toggle('dark', theme === 'dark');
// 【補足】チャット幅の保存値を操作する。timeline=true なら保存値を消して既定幅に、
// それ以外は 'wide' を保存して広い表示で開く（タイムライン表示の有無が幅に依存するため【推測】）。
if (params.get('timeline') === 'true')
  window.localStorage.removeItem('qwen-code-web-shell-chat-width');
else window.localStorage.setItem('qwen-code-web-shell-chat-width', 'wide');
// 【補足】shellRef で受け取った Web Shell の公開 API を保持し、テストから
// page.evaluate(() => window.navigateSyntheticMessage(...)) のように呼べるよう window に公開する。
let api: WebShellApi | null = null;
Object.assign(window, {
  openSyntheticOverview: () => api?.openSessionOverview(),
  navigateSyntheticMessage: (request: WebShellMessageNavigationRequest) =>
    api?.navigateToMessage(request),
});
// 【補足】shellRef はコールバック ref。Web Shell がマウントされると公開 API（WebShellApi）が渡され、
// 上で window に公開した関数がそれを経由して概要パネルを開いたり、指定メッセージへ移動したりする。
// sessionId の `!` は「クエリに必ずある」という前提の非 null アサーション（実行時チェックは無い）。
ReactDOM.createRoot(document.getElementById('root')!).render(
  <WebShellWithProviders
    baseUrl={window.location.origin}
    sessionId={params.get('sessionId')!}
    theme={theme}
    language={params.get('language') === 'zh-CN' ? 'zh-CN' : 'en'}
    shellRef={(value) => {
      api = value;
    }}
  />,
);
