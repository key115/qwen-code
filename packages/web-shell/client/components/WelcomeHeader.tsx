// 【補足】このファイルの役割: 会話がまだ無いときに表示する歓迎ヘッダー（「ようこそ ＋ ブランド名」と案内文）。
// - 呼び出し元: client/App.tsx、client/components/managed/ManagedSessionsPage.tsx など。
// - WelcomeHeaderProps は client/customization.tsx の WelcomeHeaderRenderer（renderWelcomeHeader）の
//   引数型としても公開されており、ホストアプリが独自のヘッダーに差し替えるときに同じ情報を受け取る。
import { useBrandName } from '../brandContext';
import { useI18n } from '../i18n';
import styles from './WelcomeHeader.module.css';

export interface WelcomeHeaderProps {
  version: string;
  /**
   * Workspace directory shown to the user. The ordinary shell fills this with
   * the daemon's absolute `connection.workspaceCwd`; managed surfaces only
   * have a workspace-relative path (`summary.workspace.cwdRelative`, `''`
   * before a session exists), so host renderers must not assume an absolute
   * value on every surface.
   *
   * 日本語
   * ユーザーに表示するワークスペースのディレクトリ。通常のシェルではデーモンの絶対パス
   * `connection.workspaceCwd` が入るが、マネージド画面ではワークスペース相対パス
   * （`summary.workspace.cwdRelative`。セッションが存在する前は `''`）しか持たない。
   * そのため、ホスト側のレンダラーはどの画面でも絶対パスが来ると仮定してはならない。
   */
  cwd: string;
  currentModel: string;
  currentMode: string;
  /** Ordinary shell only; managed surfaces never set this flag. （通常のシェルのみで使用。マネージド画面ではこのフラグを設定しない） */
  hideTips?: boolean;
}

// 【補足】既定の歓迎ヘッダー。props は受け取るが、既定実装ではブランド名と固定文言しか表示しない。
// `void props;` は「未使用の引数」として lint に指摘されないための記述（props 自体はカスタムレンダラー向けの契約）。
export function WelcomeHeader(props: WelcomeHeaderProps) {
  void props;
  const { t } = useI18n();
  const brandName = useBrandName();

  return (
    <div className={styles.header} data-welcome-header="">
      <div className={styles.titleRow}>
        <span>{t('welcome.titlePrefix')}</span>
        <span className={styles.title}>{brandName}</span>
      </div>
      <div className={styles.subtitle}>{t('welcome.prompt')}</div>
    </div>
  );
}
