import { expect, it, vi } from 'vitest';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import { runIndexedDbRequest } from './indexeddb';

// 【補足】このファイルの役割: utils/indexeddb.ts の runIndexedDbRequest() のテスト。
// runIndexedDbRequest はブラウザの IndexedDB（ブラウザ内蔵のキー・バリュー型 DB）を
// 「開く → トランザクションを張る → 1 リクエスト実行 → 閉じる」を 1 回の Promise で包む共通関数で、
// hooks/composer-draft-attachments.ts（入力欄の下書き添付）や
// local-files/directory-handle-store.ts などから使われる。
// ここでは test/fake-indexeddb の偽実装（fake）を使い、実ブラウザなしで動作順序を検証する。

// 【補足】検証内容: 書き込みの Promise は「リクエスト成功（onsuccess）」ではなく
// 「トランザクションのコミット完了（oncomplete）」まで resolve してはいけない。
// IndexedDB ではリクエスト成功後でもトランザクションが失敗（abort）すればデータは残らないため、
// 早く resolve すると「保存済み」と誤認してしまう。
// 手順:
//   1. db.transaction を spy して、oncomplete に設定されたハンドラーを commit 変数に横取りする
//      （偽 DB が勝手にコミットしないようにし、テスト側で好きなタイミングで発火させるため）。
//   2. put を実行し、オブジェクトストアが作られるまで待つ。
//   3. コミット前は acknowledged=false・close 未呼び出しであることを確認。
//   4. commit!() で oncomplete を手動発火 → Promise が resolve し、接続が 1 回だけ close されることを確認。
it('acknowledges writes only after commit and closes the connection', async () => {
  const { factory, db } = createFakeIndexedDB();
  const transaction = db.transaction.bind(db);
  let commit: (() => void) | undefined;
  vi.spyOn(db, 'transaction').mockImplementation((name) => {
    const tx = transaction(name);
    Object.defineProperty(tx, 'oncomplete', {
      set(handler: () => void) {
        commit = handler;
      },
      get: () => null,
    });
    return tx;
  });
  const close = vi.spyOn(db, 'close');
  let acknowledged = false;
  const saved = runIndexedDbRequest(
    factory,
    { name: 'test', version: 1, store: 'records' },
    'readwrite',
    (store) => store.put('payload', 'key'),
  ).then(() => {
    acknowledged = true;
  });
  await vi.waitFor(() =>
    expect(db.objectStoreNames.contains('records')).toBe(true),
  );
  // The request has succeeded; the transaction deliberately has not committed.
  // リクエスト自体は成功済みだが、トランザクションは意図的にまだコミットさせていない。
  // 【補足】await Promise.resolve() でマイクロタスクを 1 周回し、もし誤って早期 resolve する
  // 実装なら .then() が走って acknowledged が true になる状況を作っている。
  await Promise.resolve();
  expect(acknowledged).toBe(false);
  expect(close).not.toHaveBeenCalled();
  commit!();
  await saved;
  expect(acknowledged).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});
