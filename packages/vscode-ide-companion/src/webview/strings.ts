/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Copy for the VS Code-native chrome the companion draws around Web Shell —
 * the view header, the conversation history dropdown, onboarding, the account
 * dialog, and the notice bar.
 *
 * Web Shell localizes its own surface from the same `language` signal, so
 * without this the panel renders a Chinese transcript under an English header.
 *
 * 日本語
 * companion が Web Shell の周囲に描く VS Code ネイティブの外枠（chrome）用の文言集。
 * 対象はビューのヘッダー、会話履歴のドロップダウン、オンボーディング、アカウントダイアログ、通知バー。
 *
 * Web Shell は同じ `language` シグナルから自分の画面を独自にローカライズするので、
 * これが無いと「中国語の会話ログの上に英語のヘッダー」という不揃いな表示になってしまう。
 */

// 【補足】このファイルの役割: 外枠 UI の簡易 i18n（国際化）テーブル。対応言語は英語・簡体字中国語・繁体字中国語の 3 つ。
// 使い方: readLanguage() で言語を決め、createChromeStrings(language) で得た関数 t を t('session.new') のように呼ぶ。
// 主な呼び出し元: webview/EmbeddedApp.tsx。
// 【補足】日本語テーブルは無いので、日本語環境では英語（EN）が使われる。

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
// これら 3 つ以外の値を代入するとコンパイルエラーになる。
export type ChromeLanguage = 'en' | 'zh-CN' | 'zh-TW';

/** Resolve the webview language the same way Web Shell's `language` prop does. */
// webview の言語を、Web Shell の `language` prop と同じ規則で決定する。
// 【補足】判定手順:
// 1. HTML の <html lang> 属性（webview/providers/WebViewContent.ts が vscode.env.language を埋め込む）を優先し、
//    無ければブラウザの navigator.language を使う。小文字化して比較する。
// 2. 台湾・香港・マカオ・繁体字（zh-hant）なら 'zh-TW'。
// 3. それ以外の 'zh' で始まる言語は 'zh-CN'、残りはすべて 'en'。
export function readLanguage(): ChromeLanguage {
  const language = (
    document.documentElement.lang || navigator.language
  ).toLowerCase();
  if (
    language.startsWith('zh-tw') ||
    language.startsWith('zh-hk') ||
    language.startsWith('zh-mo') ||
    language.startsWith('zh-hant')
  ) {
    return 'zh-TW';
  }
  return language.startsWith('zh') ? 'zh-CN' : 'en';
}

// 【補足】英語の文言テーブル。キーは「画面領域.用途」の形式（例: 'session.rename'）。
// このオブジェクトがキー一覧の基準（ChromeStringKey）になるので、新しい文言はまずここに追加する。
// `as const` により値が readonly のリテラル型になる。
const EN = {
  'header.history': 'Past conversations',
  'header.newSession': 'New session',
  'session.new': 'New Session',
  'session.untitled': 'Untitled',
  'session.past': 'Past Conversations',
  'session.searchPlaceholder': 'Search sessions…',
  'session.searchLabel': 'Search conversations',
  'session.listLabel': 'Conversations',
  'session.closeHistory': 'Close conversation history',
  'session.rename': 'Rename',
  'session.renameLabel': 'Rename conversation',
  'session.delete': 'Delete',
  'session.deleteLabel': 'Delete conversation',
  'session.deleteConfirm': 'Delete?',
  'session.deleteConfirmLabel': 'Confirm deleting this conversation',
  'session.empty': 'No sessions available',
  'session.emptyFiltered': 'No matching sessions',
  'session.loading': 'Loading…',
  'session.loadMore': 'Load more',
  'session.historyIncomplete': 'Some conversations could not be loaded.',
  'askUser.other': 'Other...',
  'session.loadFailed': 'Failed to load sessions.',
  'session.renameFailed': 'Failed to rename session.',
  'session.deleteFailed': 'Failed to delete session.',
  'session.switching': 'Loading conversation…',
  'session.creating': 'Starting new session…',
  'session.createFailed': 'Failed to create a new session.',
  'session.loadError': 'Failed to load the Qwen Code session.',
  'session.switchTimeout': 'The conversation switch timed out. Try again.',
  'permission.voteNotApplied':
    'The approval decision could not be applied. It may have been resolved elsewhere.',
  'group.today': 'Today',
  'group.yesterday': 'Yesterday',
  'group.thisWeek': 'This Week',
  'group.older': 'Older',
  'time.now': 'now',
  'boot.starting': 'Starting Qwen Code...',
  'boot.failed': 'Qwen Code failed to start.',
  'boot.noFolder': 'Open a folder to use Qwen Code.',
  'boot.preAuthHostGate':
    'The local port you connect through must be the same port number the Qwen daemon listens on (for example ssh -L 4170:localhost:4170). The pre-auth Host gate of the daemon only accepts a Host header carrying its own bound port, and --allow-origin cannot override it. Alternatively, run the daemon on a non-loopback bind.',
  'onboarding.title': 'Qwen Code',
  'onboarding.subtitle': 'Connect a model provider to start coding with Qwen.',
  'onboarding.cta': 'Get Started',
  'onboarding.connecting': 'Connecting…',
  'auth.signedIn': 'Signed in successfully.',
  'auth.signedOut': 'Signed out of Qwen. Use /auth to sign in again.',
  'auth.failed': 'Failed to connect to Qwen Code.',
  'account.title': 'Account Information',
  'account.authType': 'Auth Method',
  'account.envKey': 'API Key Env',
  'account.baseUrl': 'Base URL',
  'account.model': 'Current Model',
  'account.unknown': 'Unknown',
  'account.error': 'Error',
  'composer.addContext': 'Add context',
  'composer.placeholder': 'Ask Qwen Code or @ a file',
  'composer.editing': 'Editing message',
  'composer.cancelEditing': 'Cancel editing',
  'composer.editUnavailable':
    'The message cannot be edited before the session is ready.',
  'composer.editExpired': 'The original message can no longer be edited.',
  'composer.editIdentityUnavailable':
    'This checkpoint has no prompt identity to rewind to.',
  'composer.editFailed': 'Failed to edit the message. Please try again.',
  'composer.editSyncFailed':
    'Could not confirm the rewind. Please send the message again.',
  'context.included': 'Included',
  'context.excluded': 'Excluded',
  'context.include': 'Include active file context',
  'context.exclude': 'Exclude active file context',
  'insight.progressDetail': 'Processing your chat history…',
  'insight.ready': 'Insight report generated:',
  'notice.open': 'Open',
  'notice.dismiss': 'Dismiss',
  'cmd.model.label': 'Switch model...',
  'cmd.model.description': 'Switch the active model',
  'cmd.auth.description': 'Configure Coding Plan or API Key',
  'cmd.logout.description': 'Sign out of your Qwen account',
  'cmd.upgrade.description': 'Open Qwen subscription plans',
  'cmd.account.label': 'Account',
  'cmd.account.description': 'Show current account and authentication info',
  'cmd.export.description': 'Export the current conversation',
  'cmd.section.model': 'Model',
  'cmd.section.account': 'Account',
  'cmd.section.session': 'Session',
  'common.close': 'Close',
} as const;

// 【補足】`keyof typeof EN` は「EN オブジェクトのキー名すべてのユニオン型」。
// これにより t('typo.key') のような存在しないキーはコンパイル時に検出できる（Java には直接の対応物が無い）。
export type ChromeStringKey = keyof typeof EN;

// 【補足】簡体字中国語のテーブル。Record<ChromeStringKey, string> 型なので、EN にあるキーを
// 1 つでも書き漏らすと型エラーになる（訳し忘れをコンパイラが検出する）。
const ZH: Record<ChromeStringKey, string> = {
  'header.history': '历史会话',
  'header.newSession': '新建会话',
  'session.new': '新会话',
  'session.untitled': '未命名',
  'session.past': '历史会话',
  'session.searchPlaceholder': '搜索会话…',
  'session.searchLabel': '搜索会话',
  'session.listLabel': '会话列表',
  'session.closeHistory': '关闭历史会话',
  'session.rename': '重命名',
  'session.renameLabel': '重命名会话',
  'session.delete': '删除',
  'session.deleteLabel': '删除会话',
  'session.deleteConfirm': '确认删除？',
  'session.deleteConfirmLabel': '确认删除该会话',
  'session.empty': '暂无会话',
  'session.emptyFiltered': '没有匹配的会话',
  'session.loading': '加载中…',
  'session.loadMore': '加载更多',
  'session.historyIncomplete': '部分会话未能加载。',
  'askUser.other': '其他...',
  'session.loadFailed': '加载会话列表失败。',
  'session.renameFailed': '重命名会话失败。',
  'session.deleteFailed': '删除会话失败。',
  'session.switching': '正在加载会话…',
  'session.creating': '正在创建新会话…',
  'session.createFailed': '创建新会话失败。',
  'session.loadError': '加载 Qwen Code 会话失败。',
  'session.switchTimeout': '会话切换超时，请重试。',
  'permission.voteNotApplied': '审批决定未能应用，请求可能已在其他地方处理。',
  'group.today': '今天',
  'group.yesterday': '昨天',
  'group.thisWeek': '本周',
  'group.older': '更早',
  'time.now': '刚刚',
  'boot.starting': '正在启动 Qwen Code…',
  'boot.failed': 'Qwen Code 启动失败。',
  'boot.noFolder': '请先打开一个文件夹以使用 Qwen Code。',
  'boot.preAuthHostGate':
    '你连接所用的本地转发端口必须与 Qwen 守护进程实际监听的端口号一致（例如 ssh -L 4170:localhost:4170）。守护进程的预鉴权 Host 检查只接受携带其自身绑定端口的 Host 头，--allow-origin 无法绕过。也可以改为让守护进程绑定到非 loopback 地址。',
  'onboarding.title': 'Qwen Code',
  'onboarding.subtitle': '连接一个模型服务商，开始使用 Qwen 编码。',
  'onboarding.cta': '开始使用',
  'onboarding.connecting': '连接中…',
  'auth.signedIn': '登录成功。',
  'auth.signedOut': '已退出 Qwen 登录。使用 /auth 重新登录。',
  'auth.failed': '连接 Qwen Code 失败。',
  'account.title': '账号信息',
  'account.authType': '认证方式',
  'account.envKey': 'API Key 环境变量',
  'account.baseUrl': 'Base URL',
  'account.model': '当前模型',
  'account.unknown': '未知',
  'account.error': '错误',
  'composer.addContext': '添加上下文',
  'composer.placeholder': '向 Qwen Code 提问，或用 @ 引用文件',
  'composer.editing': '正在编辑消息',
  'composer.cancelEditing': '取消编辑',
  'composer.editUnavailable': '会话尚未就绪，暂时无法编辑该消息。',
  'composer.editExpired': '该消息已无法再编辑。',
  'composer.editIdentityUnavailable': '该检查点没有可用于回退的 prompt 身份。',
  'composer.editFailed': '编辑消息失败，请重试。',
  'composer.editSyncFailed': '未能确认回退，请重新发送该消息。',
  'context.included': '已包含',
  'context.excluded': '已排除',
  'context.include': '包含当前文件上下文',
  'context.exclude': '排除当前文件上下文',
  'insight.progressDetail': '正在分析你的对话历史…',
  'insight.ready': '洞察报告已生成：',
  'notice.open': '打开',
  'notice.dismiss': '关闭',
  'cmd.model.label': '切换模型…',
  'cmd.model.description': '切换当前使用的模型',
  'cmd.auth.description': '配置 Coding Plan 或 API Key',
  'cmd.logout.description': '退出 Qwen 账号',
  'cmd.upgrade.description': '打开 Qwen 订阅套餐',
  'cmd.account.label': '账号',
  'cmd.account.description': '查看当前账号与认证信息',
  'cmd.export.description': '导出当前对话',
  'cmd.section.model': '模型',
  'cmd.section.account': '账号',
  'cmd.section.session': '会话',
  'common.close': '关闭',
};

// 【補足】繁体字中国語（台湾・香港など）のテーブル。ZH と同様にすべてのキーが必須。
const ZH_TW: Record<ChromeStringKey, string> = {
  'header.history': '歷史會話',
  'header.newSession': '新建會話',
  'session.new': '新會話',
  'session.untitled': '未命名',
  'session.past': '歷史會話',
  'session.searchPlaceholder': '搜尋會話…',
  'session.searchLabel': '搜尋會話',
  'session.listLabel': '會話列表',
  'session.closeHistory': '關閉歷史會話',
  'session.rename': '重新命名',
  'session.renameLabel': '重新命名會話',
  'session.delete': '刪除',
  'session.deleteLabel': '刪除會話',
  'session.deleteConfirm': '確認刪除？',
  'session.deleteConfirmLabel': '確認刪除該會話',
  'session.empty': '暫無會話',
  'session.emptyFiltered': '沒有匹配的會話',
  'session.loading': '載入中…',
  'session.loadMore': '載入更多',
  'session.historyIncomplete': '部分會話未能載入。',
  'askUser.other': '其他...',
  'session.loadFailed': '載入會話列表失敗。',
  'session.renameFailed': '重新命名會話失敗。',
  'session.deleteFailed': '刪除會話失敗。',
  'session.switching': '正在載入會話…',
  'session.creating': '正在建立新會話…',
  'session.createFailed': '建立新會話失敗。',
  'session.loadError': '載入 Qwen Code 會話失敗。',
  'session.switchTimeout': '會話切換超時，請重試。',
  'permission.voteNotApplied': '審批決定未能應用，請求可能已在其他地方處理。',
  'group.today': '今天',
  'group.yesterday': '昨天',
  'group.thisWeek': '本週',
  'group.older': '更早',
  'time.now': '剛剛',
  'boot.starting': '正在啟動 Qwen Code…',
  'boot.failed': 'Qwen Code 啟動失敗。',
  'boot.noFolder': '請先開啟一個資料夾以使用 Qwen Code。',
  'boot.preAuthHostGate':
    '你連線所用的本地轉發埠必須與 Qwen 守護程序實際監聽的埠號一致（例如 ssh -L 4170:localhost:4170）。守護程序的預鑑權 Host 檢查只接受攜帶其自身繫結埠的 Host 頭，--allow-origin 無法繞過。也可以改為讓守護程序繫結到非 loopback 地址。',
  'onboarding.title': 'Qwen Code',
  'onboarding.subtitle': '連線一個模型服務商，開始使用 Qwen 編碼。',
  'onboarding.cta': '開始使用',
  'onboarding.connecting': '連線中…',
  'auth.signedIn': '登入成功。',
  'auth.signedOut': '已退出 Qwen 登入。使用 /auth 重新登入。',
  'auth.failed': '連線 Qwen Code 失敗。',
  'account.title': '帳號資訊',
  'account.authType': '認證方式',
  'account.envKey': 'API Key 環境變數',
  'account.baseUrl': 'Base URL',
  'account.model': '當前模型',
  'account.unknown': '未知',
  'account.error': '錯誤',
  'composer.addContext': '新增上下文',
  'composer.placeholder': '向 Qwen Code 提問，或用 @ 引用檔案',
  'composer.editing': '正在編輯訊息',
  'composer.cancelEditing': '取消編輯',
  'composer.editUnavailable': '會話尚未就緒，暫時無法編輯該訊息。',
  'composer.editExpired': '該訊息已無法再編輯。',
  'composer.editIdentityUnavailable': '該檢查點沒有可用於回退的 prompt 身份。',
  'composer.editFailed': '編輯訊息失敗，請重試。',
  'composer.editSyncFailed': '未能確認回退，請重新傳送該訊息。',
  'context.included': '已包含',
  'context.excluded': '已排除',
  'context.include': '包含當前檔案上下文',
  'context.exclude': '排除當前檔案上下文',
  'insight.progressDetail': '正在分析你的對話歷史…',
  'insight.ready': '洞察報告已生成：',
  'notice.open': '開啟',
  'notice.dismiss': '關閉',
  'cmd.model.label': '切換模型…',
  'cmd.model.description': '切換當前使用的模型',
  'cmd.auth.description': '配置 Coding Plan 或 API Key',
  'cmd.logout.description': '退出 Qwen 帳號',
  'cmd.upgrade.description': '開啟 Qwen 訂閱套餐',
  'cmd.account.label': '帳號',
  'cmd.account.description': '檢視當前帳號與認證資訊',
  'cmd.export.description': '匯出當前對話',
  'cmd.section.model': '模型',
  'cmd.section.account': '帳號',
  'cmd.section.session': '會話',
  'common.close': '關閉',
};

// 【補足】文言を引く関数の型（関数型）。Java の Function<ChromeStringKey, String> に相当する。
export type ChromeStrings = (key: ChromeStringKey) => string;

/** Build the lookup for one language. Falls back to English for any gap. */
// 指定した 1 言語用の文言検索関数を作る。訳が欠けている（空文字など）場合は英語にフォールバックする。
// 【補足】`table[key] || EN[key]` の `||` は、左辺が空文字 '' などの falsy 値でも右辺の英語を使う。
export function createChromeStrings(language: ChromeLanguage): ChromeStrings {
  const table = language === 'zh-TW' ? ZH_TW : language === 'zh-CN' ? ZH : EN;
  return (key) => table[key] || EN[key];
}
