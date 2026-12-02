// 【補足】このファイルの役割: `/status`（別名 `/about`）コマンドの結果として、チャット内に表示される
// 「ステータス（About）パネル」。CLI バージョン・実行環境・認証方式・モデル・セッション ID・
// サンドボックス・プロキシ・メモリ使用量を一覧表示する。
// - App.tsx の `/status` 処理がデーモンから preflight/providers/env を取得して StatusInfo を組み立て、
//   serializeStatusMessage() で「センチネル文字列 + JSON」の文字列にして読み取り専用の status メッセージとして流す。
// - 描画時は ./SystemMessage.tsx が parseStatusMessage() で文字列を判定・復元し、このコンポーネントを描く。
import { useBrandName } from '../../brandContext';
import { useI18n } from '../../i18n';
import { createSentinelSerializer } from '../../utils/sentinelMessage';
import styles from './StatusMessage.module.css';

// 【補足】パネルに表示する各項目。すべて表示用に整形済みの文字列で、空文字なら該当行は表示しない
// （sandbox/proxy だけは空なら「なし」の文言を出す）。値は App.tsx の collectSystemInfo() 等で作られる。
export interface StatusInfo {
  cliVersion: string;
  runtime: string;
  platform: string;
  auth: string;
  baseUrl: string;
  model: string;
  fastModel: string;
  sessionId: string;
  sandbox: string;
  proxy: string;
  memoryUsage: string;
}

// 【補足】'web-shell:status:v1:' という接頭辞（センチネル）+ JSON でメッセージ本文に埋め込む/取り出す
// 関数の組を作る（utils/sentinelMessage.ts）。分割代入で serialize/parse を別名に付け替えて export している。
// parse は接頭辞が無い・JSON が壊れている場合に null を返すので、通常のテキストメッセージと区別できる。
const { serialize: serializeStatusMessage, parse: parseStatusMessage } =
  createSentinelSerializer<StatusInfo>('web-shell:status:v1:');

export { serializeStatusMessage, parseStatusMessage };

// 【補足】「ラベル: 値」の 1 行。gap=true のときは上に余白を入れて項目グループを区切る（認証の行で使用）。
function Row({
  label,
  children,
  gap,
}: {
  label: string;
  children: React.ReactNode;
  gap?: boolean;
}) {
  return (
    <div className={`${styles.row}${gap ? ` ${styles.rowGap}` : ''}`}>
      <span className={styles.label}>{label}</span>
      <span className={styles.value}>{children}</span>
    </div>
  );
}

// 【補足】パネル本体。各行は `info.xxx && <Row …/>` の形で、値が空文字（falsy）なら描画しない。
// fastModel はメインモデルと同じなら重複表示を避けるため省略する。
export function StatusMessage({ info }: { info: StatusInfo }) {
  const { t } = useI18n();
  const brandName = useBrandName();

  return (
    <div className={styles.panel}>
      <div className={styles.title}>{t('about.title')}</div>
      {info.cliVersion && (
        <Row label={brandName}>
          <span className={styles.accent}>{info.cliVersion}</span>
        </Row>
      )}
      {info.runtime && <Row label={t('about.runtime')}>{info.runtime}</Row>}
      {info.platform && <Row label={t('about.platform')}>{info.platform}</Row>}
      {info.auth && (
        <Row label={t('about.auth')} gap>
          {info.auth}
        </Row>
      )}
      {info.baseUrl && <Row label={t('about.baseUrl')}>{info.baseUrl}</Row>}
      {info.model && <Row label={t('about.model')}>{info.model}</Row>}
      {info.fastModel && info.fastModel !== info.model && (
        <Row label={t('about.fastModel')}>{info.fastModel}</Row>
      )}
      {info.sessionId && (
        <Row label={t('about.sessionId')}>{info.sessionId}</Row>
      )}
      <Row label={t('about.sandbox')}>
        {info.sandbox || t('about.noSandbox')}
      </Row>
      <Row label={t('about.proxy')}>{info.proxy || t('about.noProxy')}</Row>
      {info.memoryUsage && (
        <Row label={t('about.memoryUsage')}>{info.memoryUsage}</Row>
      )}
    </div>
  );
}
