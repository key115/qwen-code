// 【補足】このファイルの役割: チャネル（Slack 等の外部メッセージング連携）経由で作られたセッションを、
// チャネルの種類（プラットフォーム）ごとにグループ化してサイドバーに表示するための関数を提供する。
// WebShellSidebar.tsx と WorkspaceSection.tsx から呼ばれる。
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeCatalog,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

// 【補足】グループ 1 つ分: id は React の key 兼識別子、label は見出しに表示する名前。
export interface ChannelSessionGroup {
  id: string;
  label: string;
  sessions: DaemonSessionSummary[];
}

// 【補足】チャネル種別を特定できないセッションを集める「その他のチャネル」グループの id。
const FALLBACK_GROUP_ID = 'channel-type-fallback';

// 【補足】引数:
// - sessions: グループ化対象のセッション一覧（readonly 配列。関数内で変更しないことを型で保証）
// - catalog: デーモンが返すチャネル種別の一覧（type → displayName の対応に使う）
// - instances: チャネルインスタンス id（= session.sourceId）→ スナップショットの辞書
// - otherLabel: 種別不明グループの見出し（i18n 済みの文字列を呼び出し側が渡す）
// 戻り値: 最初に出現した順のグループ配列（ただし「その他」は常に末尾）。
// Map は挿入順を保持するので、出現順がそのまま表示順になる。
export function groupSessionsByChannelType(
  sessions: readonly DaemonSessionSummary[],
  catalog: DaemonChannelTypeCatalog,
  instances: Readonly<Record<string, DaemonChannelInstanceSnapshot>>,
  otherLabel: string,
): ChannelSessionGroup[] {
  const labels = new Map(
    catalog.map((descriptor) => [descriptor.type, descriptor.displayName]),
  );
  const groups = new Map<string, ChannelSessionGroup>();

  for (const session of sessions) {
    // Object.hasOwn: a sourceId like 'constructor' resolves through
    // Object.prototype on a plain record, so a bare index read would
    // dereference `.config` on the Object function and throw.
    // Object.hasOwn を使う理由: sourceId が 'constructor' のような値だと、プレーンなオブジェクトでは
    // Object.prototype 経由で解決されてしまい、単純なインデックス参照では Object 関数の `.config` を
    // 参照しようとして例外になる。
    const instance =
      session.sourceId && Object.hasOwn(instances, session.sourceId)
        ? instances[session.sourceId]
        : undefined;
    // 【補足】インスタンス設定の type を取り出し、文字列で空白以外を含む場合だけ種別として採用する。
    const configuredType = instance?.config['type'];
    const type =
      typeof configuredType === 'string'
        ? configuredType.trim() || undefined
        : undefined;
    const id = type ? `channel-type:${type}` : FALLBACK_GROUP_ID;
    const existing = groups.get(id);
    if (existing) {
      existing.sessions.push(session);
      continue;
    }
    groups.set(id, {
      id,
      label: type ? (labels.get(type) ?? type) : otherLabel,
      sessions: [session],
    });
  }

  const ordered = [...groups.values()];
  const fallback = groups.get(FALLBACK_GROUP_ID);
  // Keep the unresolved "Other channels" section after every named platform
  // instead of letting first-seen session order wedge it between two of them.
  // 未解決の「その他のチャネル」セクションは、すべての名前付きプラットフォームの後ろに置く。
  // 最初に出現したセッションの順番次第で、2 つのプラットフォームの間に挟まらないようにするため。
  return fallback === undefined
    ? ordered
    : [...ordered.filter((group) => group !== fallback), fallback];
}
