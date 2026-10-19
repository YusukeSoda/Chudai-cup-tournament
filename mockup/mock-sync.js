// 画面見本用の「サーバーの代わり」（make_mock.py が、見本の中の運営画面・表示画面に組み込む）
//
// 本物の sync.js と同じ名前の関数を用意し、サーバーの代わりに、見本のページ（親）が持っている
// 大会データ（parent.__mockStore）とやりとりする。データは文字（JSON）で受け渡しする
__mods.sync = (() => {
  'use strict';
  const store = parent.__mockStore;
  let pin = '';

  function subscribe({onState, onStatus}) {
    const push = text => {
      onStatus?.('online');
      onState(JSON.parse(text));
    };
    const stop = store.listen(push);
    addEventListener('pagehide', stop);
    setTimeout(() => push(store.snapshot()), 0);
  }

  async function api(method, url, body) {
    const res = store.request(method, url, body === undefined ? undefined : JSON.stringify(body));
    return {status: res.status, data: res.text ? JSON.parse(res.text) : null};
  }

  return {subscribe, api, getPin: () => pin, setPin: value => { pin = String(value ?? ''); }};
})();

// 運営画面の「表示画面を開く」は、新しいウィンドウではなく、見本の中の表示画面を見せる
window.open = () => ({location: {pathname: '/display.html'}, focus: () => parent.__mock.showDisplay()});
