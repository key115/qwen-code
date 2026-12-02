import { useEffect, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonAvailability } from '../daemon/availability-context.js';
import { createDaemonRestRequest } from '../daemon/rest-request.js';
import { useI18n } from '../i18n';
import { writeClipboardText } from '../utils/clipboard';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Switch } from './ui/switch';
import { Spinner } from './ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select';

// 【補足】このファイルの役割: デーモン状態ダイアログ（components/dialogs/DaemonStatusDialog.tsx）内の
// 「リモートアクセス」設定カード。LAN 上の別端末からデーモンへ接続するための入口（リモート用リスナー）を
// オン/オフし、接続 URL・Bearer トークン（表示/コピー/再発行）、待ち受けアドレスとポート、
// 許可オリジン（CORS の Origin）を管理する。
// 通信先はデーモンの REST ルート packages/cli/src/serve/routes/remote-access.ts:
//   GET /remote-access（状態取得）、POST /remote-access/{enable,disable,reveal,reset-token,origins}
// 管理操作はサーバー側で「同じマシンからのローカル操作」に限定されており（canManage）、
// 外部の設定で公開されている場合（externallyConfigured）は表示のみとなる。
// 状態は 5 秒ごとのポーリングとウィンドウのフォーカス時に再取得する。

// 【補足】GET/POST /remote-access が返す状態。主なフィールド:
// - active: リモート用リスナーが開いているか / canManage: この画面から管理操作できるか
// - externallyConfigured: 起動オプション等で外部から公開設定されている（UI からは変更不可）
// - interfaces: 待ち受け候補のネットワークインターフェース / url・address・port: 現在の待ち受け先
// - generation: リスナーの世代 ID（開き直すと変わる。トークンや下書きのリセット判定に使う）
// - encrypted: TLS で暗号化されているか / origins: 許可オリジン / token: reveal 時のみ含まれる接続トークン
interface RemoteAccessStatus {
  active: boolean;
  canManage: boolean;
  externallyConfigured: boolean;
  defaultPort?: number;
  interfaces?: Array<{ address: string; interfaceName: string }>;
  url?: string;
  address?: string;
  port?: number;
  generation?: string;
  encrypted?: boolean;
  origins?: string[];
  token?: string;
}

export function RemoteAccessSettingsCard() {
  const { baseUrl, token, client } = useWorkspace();
  const available = useDaemonAvailability() === 'available';
  const { t } = useI18n();
  const [status, setStatus] = useState<RemoteAccessStatus>();
  const [address, setAddress] = useState('');
  const [port, setPort] = useState('');
  const [origins, setOrigins] = useState('');
  const [secret, setSecret] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // 【補足】非同期処理の競合制御に使う ref 群:
  // - current: 直前に受け入れた状態（accept() で前回値と比較するため。state と違い即座に読める）
  // - pending: 操作（perform）実行中フラグ。実行中はポーリング結果を捨てる
  // - epoch: デーモン接続先や effect の世代。変わったら古い非同期処理の結果を反映しない
  // - revision: 操作のたびに増やす版数。操作前に始まったポーリングの結果で上書きしないため
  // - controller: 実行中リクエストの AbortController（新しいリクエストを出す前に前のものを中断）
  // - unavailable: 「利用不可」メッセージの最新訳（request 内から言語変更後の文言を参照するため）
  const current = useRef<RemoteAccessStatus | undefined>(undefined);
  const pending = useRef(false);
  const epoch = useRef(0);
  const revision = useRef(0);
  const controller = useRef<AbortController | undefined>(undefined);
  const unavailable = useRef(t('remoteAccess.unavailable'));
  unavailable.current = t('remoteAccess.unavailable');

  // 【補足】サーバーから得た新しい状態を画面の state に反映する:
  // 1. エラー表示を消す
  // 2. リスナーの世代が変わった／無効化された場合は、表示中のトークンを消して隠す
  // 3. 許可オリジンの入力欄: 世代が変わったらサーバー値で上書き。同じ世代でサーバー値だけ変わった場合は、
  //    ユーザーが編集していなければ（下書き＝旧サーバー値なら）新しい値に置き換え、編集中なら下書きを保持する
  // 4. token が含まれていれば保持する
  // 5. 待ち受けアドレスの選択: 有効中はサーバーのアドレス、それ以外は現在の選択が候補にあれば維持、
  //    候補が 1 つだけならそれを自動選択、そうでなければ未選択
  const accept = (next: RemoteAccessStatus) => {
    const previous = current.current;
    // A successful status refresh clears any stale poll/action error so the
    // alert banner does not outlive the failure that produced it.
    // 状態の取得に成功したら、古いポーリング/操作のエラーを消す。
    // そうしないと、原因となった失敗が解消した後もエラーバナーが残り続けてしまう。
    setError('');
    if (previous?.generation !== next.generation || !next.active) {
      setSecret('');
      setRevealed(false);
    }
    if (!previous || previous.generation !== next.generation) {
      setOrigins((next.origins ?? []).join('\n'));
    } else if (
      JSON.stringify(previous.origins) !== JSON.stringify(next.origins)
    ) {
      setOrigins((draft) =>
        draft === (previous.origins ?? []).join('\n')
          ? (next.origins ?? []).join('\n')
          : draft,
      );
    }
    if (next.token) setSecret(next.token);
    setAddress((selected) => {
      if (next.active && next.address) return next.address;
      const choices = next.interfaces ?? [];
      if (choices.some((entry) => entry.address === selected)) return selected;
      return choices.length === 1 ? choices[0]!.address : '';
    });
    current.current = next;
    setStatus(next);
  };

  // 【補足】REST リクエストを 1 回送る。action 無しなら GET /remote-access、あれば
  // POST /remote-access/<action>。直前のリクエストは中断し、10 秒でタイムアウト（abort）させる。
  // 404 はルートの無い古いデーモンとみなして「利用不可」エラーにし、active / canManage が
  // boolean でない応答も想定外として同様に扱う。
  const request = async (action?: string, body?: object) => {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const timer = window.setTimeout(() => abort.abort(), 10_000);
    try {
      const response = await createDaemonRestRequest(
        baseUrl,
        token,
        client,
      )(`/remote-access${action ? `/${action}` : ''}`, {
        method: action ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: abort.signal,
      });
      if (response.status === 404) throw new Error(unavailable.current);
      const result = (await response.json()) as RemoteAccessStatus & {
        error?: string;
      };
      if (!response.ok)
        throw new Error(result.error || `HTTP ${response.status}`);
      if (
        typeof result.active !== 'boolean' ||
        typeof result.canManage !== 'boolean'
      ) {
        throw new Error(unavailable.current);
      }
      return result;
    } finally {
      window.clearTimeout(timer);
    }
  };
  // 【補足】ポーリング用 effect から常に最新の request / accept を呼ぶため ref に入れておく
  // （effect の依存配列に関数を入れると毎回の再描画で effect が再実行されてしまうため）。
  const requestRef = useRef(request);
  requestRef.current = request;
  const acceptRef = useRef(accept);
  acceptRef.current = accept;

  // Reset the operator draft and fetched state only when the daemon identity
  // changes. A transient availability blip must not re-run this reset, or it
  // wipes typed origins/port and the revealed token mid-edit (R1-9).
  // 運用者が入力中の下書きと取得済みの状態は、デーモンの識別情報（接続先）が変わったときだけリセットする。
  // 一時的な可用性の揺らぎでこのリセットが再実行されてはならない。そうなると編集中に
  // 入力したオリジン/ポートや表示中のトークンが消えてしまう（R1-9）。
  // 【補足】そのため依存配列に available を含めていない。
  useEffect(() => {
    ++epoch.current;
    current.current = undefined;
    setStatus(undefined);
    setSecret('');
    setRevealed(false);
    setError('');
    setNotice('');
    setPort('');
    setAddress('');
    setBusy(false);
    pending.current = false;
  }, [baseUrl, token, client]);

  // 【補足】状態のポーリング。デーモンが利用可能な間だけ、即時 1 回 + 5 秒ごと + ウィンドウフォーカス時に
  // 状態を取得する。前回の取得中・操作実行中・タブ非表示（document.hidden）のときはスキップする。
  // 結果は「epoch が同じ（接続先・effect が変わっていない）」「操作中でない」「取得開始後に操作が
  // 走っていない（revision が同じ）」場合のみ反映する。クリーンアップで epoch を進めて
  // 実行中の結果を無効化し、リクエスト中断・タイマー解除・リスナー解除を行う。
  useEffect(() => {
    if (!available) return;
    const generation = ++epoch.current;
    let loading = false;
    const refresh = async () => {
      if (loading || pending.current || document.hidden) return;
      loading = true;
      const observedRevision = revision.current;
      try {
        const next = await requestRef.current();
        if (
          epoch.current !== generation ||
          pending.current ||
          revision.current !== observedRevision
        )
          return;
        acceptRef.current(next);
      } catch (failure) {
        if (
          epoch.current === generation &&
          !pending.current &&
          revision.current === observedRevision
        ) {
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
        }
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      epoch.current = generation + 1;
      controller.current?.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [available, baseUrl, token, client]);

  // 【補足】管理操作（enable / disable / reveal / reset-token / origins）を実行する。
  // 同時に 1 つだけ実行し（pending）、revision を進めて実行前に始まったポーリング結果を無効化する。
  // 成功時は返った状態を反映して返す。失敗時は、応答が失われただけでサーバー側では操作が
  // 成立している可能性があるため、GET で状態を取り直してからエラーを表示し undefined を返す。
  const perform = async (action: string, body?: object) => {
    if (pending.current || !available) return undefined;
    const generation = epoch.current;
    pending.current = true;
    ++revision.current;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await request(action, body);
      if (epoch.current !== generation) return undefined;
      accept(next);
      return next;
    } catch (failure) {
      if (epoch.current !== generation) return undefined;
      const message =
        failure instanceof Error ? failure.message : String(failure);
      // A lost response does not mean the server rolled the operation back.
      // 応答が失われても、サーバーが操作を取り消したとは限らない。
      try {
        const next = await request();
        if (epoch.current === generation) accept(next);
      } catch {
        /* The next status refresh can reconcile the server state. （次回の状態取得でサーバー状態と整合させられる） */
      }
      if (epoch.current === generation) setError(message);
      return undefined;
    } finally {
      if (epoch.current === generation) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  const copy = async (value: string) => {
    try {
      await writeClipboardText(value);
      setNotice(t('remoteAccess.copied'));
    } catch {
      setError(t('remoteAccess.copyFailed'));
    }
  };
  // 【補足】許可オリジンのテキストエリア（1 行 1 オリジン）を配列に変換する。空行は除く。
  const configuredOrigins = () =>
    origins
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter(Boolean);
  // 【補足】この画面から管理操作できるのは、デーモン利用可能・サーバーが管理を許可・外部設定でない場合のみ。
  const canManage =
    available && status?.canManage && !status.externallyConfigured;

  // 【補足】描画内容:
  // - タイトルとオン/オフスイッチ（待ち受けアドレス未選択のままでは有効化できない）。
  //   有効化時は address / port（空なら既定ポート）/ origins を送る
  // - 状態ラベル（利用不可 / 読み込み中 / 外部設定 / オン / オフ）、ローカル以外からは管理不可の注記
  // - 無効時: インターフェースが複数あれば選択肢、無ければ「ネットワーク無し」表示
  // - 有効時: 接続 URL（コピー可）とトークン（既定はマスク表示。表示/コピー時にトークン未取得なら
  //   reveal を呼んで取得する。無効化やトークン再発行ではリモートクライアントが切断されるが、
  //   サーバー上で実行中のタスクは継続する）、暗号化の有無
  // - 詳細設定（<details>）: 無効時のポート指定、許可オリジンの編集（有効中は「適用」で origins を送る）
  // - 通知（コピー完了等）とエラー表示
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border p-4"
      aria-labelledby="remote-access-title"
    >
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label id="remote-access-title" htmlFor="remote-access-toggle">
            {t('remoteAccess.title')}
          </Label>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('remoteAccess.description')}
          </p>
        </div>
        {busy && <Spinner />}
        {!status?.externallyConfigured && (
          <Switch
            id="remote-access-toggle"
            checked={status?.active ?? false}
            disabled={!canManage || busy || (!status?.active && !address)}
            onCheckedChange={(enabled) =>
              void perform(
                enabled ? 'enable' : 'disable',
                enabled
                  ? {
                      address,
                      port: port.trim() ? Number(port) : undefined,
                      origins: configuredOrigins(),
                    }
                  : undefined,
              )
            }
          />
        )}
      </div>
      <p className="break-all text-sm text-muted-foreground">
        {t('remoteAccess.server')}: {baseUrl}
      </p>
      <p className="text-sm" role="status">
        {!available
          ? t('daemon.connection.unavailable')
          : !status
            ? t('remoteAccess.loading')
            : status.externallyConfigured
              ? t('remoteAccess.external')
              : status.active
                ? t('remoteAccess.on')
                : t('remoteAccess.off')}
      </p>
      {status && !status.canManage && !status.externallyConfigured && (
        <p className="text-sm text-muted-foreground">
          {t('remoteAccess.localOnly')}
        </p>
      )}
      {canManage &&
        !status?.active &&
        (status?.interfaces?.length ?? 0) > 1 && (
          <Select value={address} onValueChange={setAddress} disabled={busy}>
            <SelectTrigger aria-label={t('remoteAccess.network')}>
              <SelectValue placeholder={t('remoteAccess.network')} />
            </SelectTrigger>
            <SelectContent>
              {status?.interfaces?.map((entry) => (
                <SelectItem
                  key={`${entry.interfaceName}:${entry.address}`}
                  value={entry.address}
                >
                  {entry.interfaceName} · {entry.address}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      {canManage && !status?.active && status?.interfaces?.length === 0 && (
        <p className="text-sm">{t('remoteAccess.noNetwork')}</p>
      )}
      {canManage && !status?.active && address && (
        <p className="text-sm">
          {t('remoteAccess.network')}: {address}
        </p>
      )}
      {canManage && status?.active && status.url && (
        <div className="flex flex-col gap-2">
          <Label>{t('remoteAccess.address')}</Label>
          <div className="flex gap-2">
            <Input
              readOnly
              value={status.url}
              aria-label={t('remoteAccess.address')}
            />
            <Button variant="outline" onClick={() => void copy(status.url!)}>
              {t('common.copy')}
            </Button>
          </div>
          <Label htmlFor="remote-access-token">Bearer token</Label>
          <Input
            id="remote-access-token"
            readOnly
            autoComplete="off"
            type={revealed ? 'text' : 'password'}
            value={secret || '••••••••••••'}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={async () => {
                if (revealed) {
                  setRevealed(false);
                  return;
                }
                if (secret || (await perform('reveal'))) setRevealed(true);
              }}
            >
              {t(revealed ? 'remoteAccess.hide' : 'remoteAccess.reveal')}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={async () => {
                const value = secret || (await perform('reveal'))?.token;
                if (value) await copy(value);
              }}
            >
              {t('remoteAccess.copyToken')}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setRevealed(false);
                void perform('reset-token');
              }}
            >
              {t('remoteAccess.reset')}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('remoteAccess.resetHint')}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(
              status.encrypted ? 'remoteAccess.encrypted' : 'remoteAccess.http',
            )}
          </p>
        </div>
      )}
      {canManage && (
        <details>
          <summary className="cursor-pointer text-sm">
            {t('remoteAccess.advanced')}
          </summary>
          <div className="mt-3 flex flex-col gap-2">
            {!status?.active && (
              <>
                <Label htmlFor="remote-access-port">
                  {t('remoteAccess.port')}
                </Label>
                <Input
                  id="remote-access-port"
                  inputMode="numeric"
                  type="number"
                  min={0}
                  max={65535}
                  disabled={busy}
                  placeholder={String(status?.defaultPort ?? '')}
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                />
              </>
            )}
            <Label htmlFor="remote-access-origins">
              {t('remoteAccess.origins')}
            </Label>
            <textarea
              id="remote-access-origins"
              className="min-h-20 rounded-md border border-input bg-transparent p-2 text-sm"
              disabled={busy}
              value={origins}
              onChange={(event) => setOrigins(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t('remoteAccess.originsHint')}
            </p>
            {status?.active && (
              <Button
                className="w-fit"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void perform('origins', { origins: configuredOrigins() })
                }
              >
                {t('remoteAccess.apply')}
              </Button>
            )}
          </div>
        </details>
      )}
      {notice && (
        <p className="text-sm" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
