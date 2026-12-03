// 【補足】このファイルの役割: 埋め込み先ホストが「Web Shell の UI からモデルの追加・削除を
// させるか」を制御するポリシーと、/auth 系スラッシュコマンドの判定ロジック。
// App.tsx・components/ChatPane.tsx・components/artifacts/SideTaskPanel.tsx から使われ、
// allowAdd=false のときにユーザーが /auth 等を入力してもデーモンへ送らずブロックするのに使う。
/** WebShell interaction controls only; daemon APIs and external provisioning remain available. （Web Shell 上の操作だけを制限する設定。デーモン API や外部からのプロビジョニングは引き続き使える） */
export interface WebShellModelManagementOptions {
  /** Allow provider/model setup, including /auth. Defaults to true. （/auth を含むプロバイダー/モデル設定を許可するか。既定は true） */
  allowAdd?: boolean;
  /** Allow model deletion. Defaults to true. （モデルの削除を許可するか。既定は true） */
  allowDelete?: boolean;
}

// 【補足】省略可能なオプションを既定値（true）で埋めた完全な設定にする。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（false はそのまま残る）。
// Required<T> は T の全プロパティを必須にした型。
export function resolveModelManagement(
  options?: WebShellModelManagementOptions,
): Required<WebShellModelManagementOptions> {
  return {
    allowAdd: options?.allowAdd ?? true,
    allowDelete: options?.allowDelete ?? true,
  };
}

// Mirrors the daemon's auth command (`authCommand.altNames`) and its
// tokenization (`query.trim().substring(1).trim().split(/\s+/)` in
// parseSlashCommand) so an alias or whitespace after the slash cannot slip
// past the host policy. Keep in sync with packages/cli authCommand.
//
// 日本語
// デーモン側の auth コマンド（`authCommand.altNames`）と、その字句分割方法
// （parseSlashCommand 内の `query.trim().substring(1).trim().split(/\s+/)`）をそのまま再現している。
// こうすることで、別名（alias）や「/ の後の空白」を使ってホストのポリシーをすり抜けられないようにする。
// packages/cli の authCommand と同期を保つこと。
const MODEL_SETUP_COMMAND_NAMES = new Set(['auth', 'connect', 'login']);

/** The command identity a session's command snapshot carries per entry. （セッションのコマンド一覧スナップショットが各エントリに持つ、コマンドの識別情報） */
export interface ModelSetupCommandInfo {
  name: string;
  source?: string;
  altNames?: readonly string[];
}

// 【補足】コマンド一覧スナップショットが「完全に読み込まれたか」を判定する。
// 組み込みコマンド（source === 'builtin-command'）が 1 件でもあれば読み込み済みとみなす。
// 未読込のうちは上書きコマンドの有無が分からないので、isModelSetupCommand は安全側に倒す。
export function isModelCommandSnapshotReady(
  commands?: readonly ModelSetupCommandInfo[],
): boolean {
  return (
    commands?.some((command) => command.source === 'builtin-command') ?? false
  );
}

// 【補足】ユーザー入力が「モデル設定用コマンド（組み込みの /auth とその別名）」かを判定する。
// true なら allowAdd=false のホストでは送信をブロックする。手順:
// 1. 前後の空白を除き、/ で始まらなければ false（通常のプロンプト）
// 2. / の直後の最初のトークン（例: "/  login foo" → "login"）を取り出す
// 3. スナップショットが読み込み済みなら、デーモンと同じ規則でコマンドを解決して判定
// 4. 未読込なら名前（auth/connect/login）だけで判定（fail closed＝安全側でブロック）
export function isModelSetupCommand(
  input: string,
  commands?: readonly ModelSetupCommandInfo[],
): boolean {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return false;
  const firstToken = trimmed.slice(1).trimStart().split(/\s+/, 1)[0];
  // With a fully loaded snapshot (a builtin entry marks it, per
  // daemon/session/actions.ts), classify by the RESOLVED command exactly as
  // the daemon does — exact name, then altNames, both case-sensitive
  // (commands.ts findCommandByName): a project/user command named `auth`,
  // `connect` or `login` replaces the builtin and must stay runnable. Until
  // the snapshot loads, fail closed on the bare names.
  //
  // 日本語
  // スナップショットが完全に読み込まれている場合（daemon/session/actions.ts によれば組み込み
  // エントリの存在がその目印）は、デーモンと全く同じ方法で「解決後の」コマンドで判定する。
  // つまり完全一致の名前→altNames の順で、どちらも大文字小文字を区別する
  // （commands.ts の findCommandByName）。プロジェクト/ユーザー定義の `auth`・`connect`・`login`
  // コマンドは組み込みを置き換えるので、それらは実行可能なままにしなければならない。
  // スナップショット読込前は、素の名前で判定して安全側（fail closed）に倒す。
  if (commands && isModelCommandSnapshotReady(commands)) {
    const resolved =
      commands.find((command) => command.name === firstToken) ??
      commands.find((command) => command.altNames?.includes(firstToken));
    // A ready snapshot with no entry for a bare setup name means the daemon
    // dropped the builtin (disabled list, SSH whitelist) and no project/user
    // command shadows it — fail closed instead of dispatching past the host.
    // （読み込み済みなのに素の設定コマンド名のエントリが無いのは、デーモンが組み込みを除外し
    // （無効化リスト・SSH ホワイトリスト等）、かつそれを覆うプロジェクト/ユーザーコマンドも無いことを
    // 意味する。ホストを素通りして送信せず、安全側でブロックする）
    if (!resolved) return MODEL_SETUP_COMMAND_NAMES.has(firstToken);
    // 【補足】解決先が組み込みの auth コマンドのときだけブロック対象。
    // 例: ユーザー定義の /login があれば resolved はそれになり false（実行可）。
    return resolved.name === 'auth' && resolved.source === 'builtin-command';
  }
  return MODEL_SETUP_COMMAND_NAMES.has(firstToken);
}
