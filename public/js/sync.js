// サーバーとのやりとり（表示画面・運営画面で共通）

const HIDDEN_CLOSE_MS = 10000;

// 大会の状態をリアルタイムで受け取る。onState({rev, state, epoch}) と onStatus('online' | 'offline') を呼ぶ
export function subscribe({onState, onStatus}) {
  let source = null;
  let retry = null;
  let idle = null;
  const open = () => {
    clearTimeout(retry);
    if (source) return;
    const es = new EventSource('/api/events');
    source = es;
    es.addEventListener('open', () => onStatus?.('online'));
    es.addEventListener('state', e => {
      let doc;
      try {
        doc = JSON.parse(e.data);
      } catch {
        return;
      }
      onStatus?.('online');
      onState(doc);
    });
    es.addEventListener('error', () => {
      if (source !== es) return;
      onStatus?.('offline');
      // ブラウザが再接続をあきらめて閉じたときは、こちらでつなぎ直す
      if (es.readyState === EventSource.CLOSED) {
        source = null;
        retry = setTimeout(open, 3000);
      }
    });
  };
  const close = () => {
    clearTimeout(retry);
    source?.close();
    source = null;
  };
  // 見えていない画面（裏に隠れたタブなど）は、しばらくしたら接続を切り、見えたらつなぎ直す。
  // ブラウザは同じサーバーへ同時に6本までしかつながらないので、表示画面をいくつも開いたままにすると、
  // 運営画面の保存が止まってしまうため（つなぎ直すと、すぐに最新の状態が届く）
  document.addEventListener('visibilitychange', () => {
    clearTimeout(idle);
    if (document.visibilityState === 'hidden') idle = setTimeout(close, HIDDEN_CLOSE_MS);
    else open();
  });
  open();
}

const PIN_KEY = 'chudai-cup-operator-pin';

export function getPin() {
  try {
    return localStorage.getItem(PIN_KEY) || '';
  } catch {
    return '';
  }
}

// 暗証番号は全角で入力しても同じにする（「１２３４」→「1234」）。送れない壊れた文字は取り除く
const cleanPin = pin => String(pin ?? '').normalize('NFKC').replace(/[\uD800-\uDFFF]/g, '').trim();

export function setPin(pin) {
  try {
    localStorage.setItem(PIN_KEY, cleanPin(pin));
  } catch {
    // 保存できない環境でも、そのまま続ける
  }
}

// 運営の操作をサーバーに送る。{status, data} を返す（サーバーにつながらないときは例外）
export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: {'Content-Type': 'application/json', 'X-Operator-Pin': encodeURIComponent(cleanPin(getPin()))},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // 本文なし
  }
  return {status: res.status, data};
}
