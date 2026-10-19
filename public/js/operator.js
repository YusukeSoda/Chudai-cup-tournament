// 運営画面。ロボットの登録、試合結果の入力、プロジェクターの表示切り替えを行う
import {
  act, blockPlan, cleanText, countProblem, dealBlocks, derive, downstreamOf, emptyState, estimateMinutes, formatMinutes,
  nameProblems, normalize, parseNames, planText, shuffle, MAX_EDITION, MAX_ROBOTS, MAX_TITLE, MIN_ROBOTS,
} from './tournament.js';
import {api, getPin, setPin, subscribe} from './sync.js';

const SCREENS = [['auto', '自動'], ['entries', '出場ロボット'], ['schedule', '予選 対戦表'], ['standings', '予選 順位表'], ['bracket', '決勝トーナメント'], ['champion', '優勝者発表']];
const PHASE_TEXT = {setup: '準備中', prelim: '予選', final: '決勝トーナメント'};
const RESULT_TEXT = {a: '赤の勝ち', b: '青の勝ち', d: '引き分け'};
const ROUND_TEXT = {a: '赤が1本', b: '青が1本', d: '引き分け'};

const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);

let doc = null; // サーバーから届いた {rev, state}
let S = null; // 大会の状態
let v = null; // derive(S) の結果
let online = false;
let busy = false;
let initializing = false;
let lastPhase = null;
let info = {pinRequired: false, lan: false, addresses: [], port: Number(location.port) || 80};
// 画面の中だけで持つもの（保存する前の入力・開いている試合・じゃんけんの途中）
const ui = {draft: null, edition: null, title: null, renames: {}, open: null, picks: {}};

// 名前は1つずつ区切る（右から左へ書く文字が、同じ行のほかの名前の並びを変えないように）。
// name は画面の HTML 用、plainName はお知らせや確認の文（文字だけ）用
const name = id => `<bdi>${esc(v.nameOf(id))}</bdi>`;
const plainName = (id, view = v) => `⁨${view.nameOf(id)}⁩`;

/* ---------- サーバーとのやりとり ---------- */

function applyDoc(d) {
  if (!d || typeof d.rev !== 'number') return;
  // 保存の返事と、ほかの端末の変更の知らせは、届く順番が前後することがある。古いほうは使わない
  // （サーバーを起動し直したときは epoch が変わるので、rev が小さくてもそのまま使う）
  if (doc && d.epoch === doc.epoch && d.rev < doc.rev) return;
  doc = d;
  S = d.state ? normalize(d.state) : null;
  v = S ? derive(S) : null;
}

function askPin() {
  const pin = prompt('操作用の暗証番号を入力してください（サーバーの黒い画面に表示されています）', '');
  if (pin === null) return false;
  setPin(pin.trim());
  return true;
}

// 状態を書き換えて保存する。change は複製した状態を受け取って書き換える関数
async function update(change, {history = true, message = ''} = {}) {
  if (busy) return false;
  if (!doc) {
    toast('サーバーにつながっていません', 'error');
    return false;
  }
  let next;
  try {
    next = change(normalize(structuredClone(doc.state)));
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
  busy = true;
  render();
  try {
    let r = await api('PUT', '/api/state', {baseRev: doc.rev, state: next, history});
    if (r.status === 401 && askPin()) r = await api('PUT', '/api/state', {baseRev: doc.rev, state: next, history});
    if (r.status === 200) {
      applyDoc(r.data);
      const text = typeof message === 'function' ? message(v) : message;
      if (text) toast(text, history ? 'undo' : '');
      return true;
    }
    if (r.status === 409) {
      applyDoc(r.data);
      toast('ほかの画面で内容が変わっていたので、最新の状態を読み込みました。もう一度操作してください。', 'error');
    } else if (r.status === 401) {
      toast('暗証番号が違います', 'error');
    } else {
      toast(r.data?.error || `保存できませんでした（${r.status}）`, 'error');
    }
    return false;
  } catch {
    toast('サーバーにつながりませんでした。サーバーの黒い画面が開いたままか確認してください。', 'error');
    return false;
  } finally {
    busy = false;
    render();
  }
}

async function undo() {
  if (busy) return;
  busy = true;
  render();
  try {
    let r = await api('POST', '/api/undo');
    if (r.status === 401 && askPin()) r = await api('POST', '/api/undo');
    if (r.status === 200) {
      applyDoc(r.data);
      ui.open = null;
      toast('1つ前の状態に戻しました');
    } else {
      toast(r.data?.error || '元に戻せませんでした', 'error');
    }
  } catch {
    toast('サーバーにつながりませんでした', 'error');
  } finally {
    busy = false;
    render();
  }
}

/* ---------- お知らせ ---------- */

let toastTimer = null;
function toast(message, kind = '') {
  const el = $('#toast');
  el.className = `toast show ${kind}`;
  el.innerHTML = `<span>${esc(message)}</span>${kind === 'undo' ? '<button data-act="undo">元に戻す</button>' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, kind === 'error' ? 8000 : 5000);
}

/* ---------- 画面の組み立て ---------- */

function render() {
  document.body.classList.toggle('busy', busy);
  document.body.classList.toggle('offline', !online);
  if (!v) {
    $('#top').innerHTML = `<div class="brand">トーナメント<span class="role">運営画面</span></div><span class="conn ${online ? '' : 'off'}">${online ? '接続中' : '接続が切れています'}</span>`;
    $('#dispbar').innerHTML = '';
    $('#main').innerHTML = `<p class="loading">${online ? '読み込み中…' : 'サーバーに接続しています…'}</p>`;
    $('#settings-body').innerHTML = '';
    return;
  }
  document.title = `運営画面 | ${v.edition} ${v.title}`;
  // 準備→予選→決勝と段階が変わったら、いちばん上（いまの試合）を見せる
  if (lastPhase && lastPhase !== v.phase) scrollTo(0, 0);
  lastPhase = v.phase;
  keepFocus(() => {
    $('#top').innerHTML = topHTML();
    $('#dispbar').innerHTML = dispbarHTML();
    $('#main').innerHTML = v.phase === 'setup' ? setupHTML() : v.phase === 'prelim' ? prelimHTML() : finalHTML();
    $('#settings-body').innerHTML = settingsHTML();
  });
}

// 作り直しても、入力中の欄のカーソル位置がずれないようにする
function keepFocus(rebuild) {
  const el = document.activeElement;
  const id = el?.id;
  const sel = id && typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd, el.scrollTop] : null;
  rebuild();
  if (!id) return;
  const again = document.getElementById(id);
  if (!again || again === el) return;
  again.focus({preventScroll: true});
  if (sel) {
    try {
      again.setSelectionRange(sel[0], sel[1]);
    } catch {
      // 選択範囲を持たない欄
    }
    again.scrollTop = sel[2];
  }
}

function topHTML() {
  return `<div class="brand">${v.edition ? `<small>${esc(v.edition)}</small>` : ''}<span class="brand-title">${esc(v.title)}</span><span class="role">運営画面</span></div>
    <span class="phase">${PHASE_TEXT[v.phase]}</span>
    <span class="conn ${online ? '' : 'off'}">${online ? '接続中' : '接続が切れています'}</span>
    <span class="grow"></span>
    <button data-act="undo" title="直前の操作を取り消します">元に戻す</button>
    <a class="btn" href="display.html" target="chudai-display" data-act="openDisplay">表示画面を開く ↗</a>`;
}

function dispbarHTML() {
  const d = v.display;
  const screens = SCREENS.map(([key, label]) => `<button class="${d.screen === key ? 'on' : ''}" data-act="screen" data-screen="${key}">${label}</button>`).join('');
  return `<span class="lbl">プロジェクターの表示</span>
    <div class="seg" title="「自動」は、準備中→出場ロボット、予選中→対戦表と順位表、決勝→トーナメント、決勝のあと→優勝者 を表示します">${screens}</div>
    <label class="chk"><input type="checkbox" id="rotate" ${d.rotate ? 'checked' : ''}>予選中は対戦表と順位表を20秒ごとに切り替え</label>
    <div class="seg"><button class="${d.theme !== 'light' ? 'on' : ''}" data-act="theme" data-theme="dark">暗い会場</button><button class="${d.theme === 'light' ? 'on' : ''}" data-act="theme" data-theme="light">明るい会場</button></div>`;
}

function duelHTML(m, scores = false) {
  return `<div class="duel">
    <div class="cn"><span class="c">赤</span><b>${name(m.aId)}</b>${scores ? `<span class="score num">${m.wa}</span>` : ''}</div>
    <span class="vs">VS</span>
    <div class="cn blue"><span class="c">青</span><b>${name(m.bId)}</b>${scores ? `<span class="score num">${m.wb}</span>` : ''}</div>
  </div>`;
}

function nextCardHTML() {
  const nx = v.next;
  if (!nx) return '';
  const nm = id => (id ? name(id) : `<span class="muted">${nx.id === 'third' ? '準決勝の敗者' : '未定'}</span>`);
  return `<section class="card">
    <div class="next-line"><span class="muted">次の試合</span><b>${esc(nx.label)}</b>${nx.kind === 'prelim' ? `<span class="muted">${esc(nx.block)}ブロック</span>` : ''}</div>
    <p style="margin-top:4px;font-size:17px;font-weight:700">${nm(nx.aId)} <span class="muted">vs</span> ${nm(nx.bId)}</p>
  </section>`;
}

/* ---------- 準備（登録） ---------- */

const savedNames = () => v.robots.map(r => r.name).join('\n');
const currentDraft = () => ui.draft ?? savedNames();

function setupHTML() {
  const text = currentDraft();
  return `<div class="layout">
    <section class="card">
      <h2><span class="step">1</span>出場ロボットの登録</h2>
      <p class="hint" style="margin:6px 0 10px">1行に1台ずつ、ロボット名を入力します（${MIN_ROBOTS}〜${MAX_ROBOTS}台。おすすめは11〜25台）。上から順に A・B・C… のブロックへ1台ずつ配るので、同じチームのロボットは続けて書くと別々のブロックに分かれます。</p>
      <textarea id="names" rows="16" spellcheck="false" placeholder="ガンテツ&#10;まめでっぽう&#10;アイアンハンマー">${esc(text)}</textarea>
      <div id="names-foot">${namesFootHTML(text)}</div>
      <div class="btns">
        <button data-act="shuffle">並びをシャッフル（抽選）</button>
        <button data-act="saveNames">登録を保存（表示画面に出す）</button>
      </div>
    </section>
    <section class="card" id="preview-card">${previewHTML(text)}</section>
  </div>`;
}

function namesFootHTML(text) {
  const names = parseNames(text);
  // まだ何も入力していないときは、台数の注意を出さない
  const problems = [names.length ? countProblem(names.length) : '', ...nameProblems(names)].filter(Boolean);
  const unsaved = names.join('\n') !== savedNames();
  return `<p class="names-foot"><b class="count num">${names.length}</b>台${unsaved ? '　<span class="warn-text">まだ保存していない変更があります</span>' : ''}${problems.map(p => `<span class="err">${esc(p)}</span>`).join('')}</p>`;
}

function previewHTML(text) {
  const names = parseNames(text);
  const plan = blockPlan(names.length);
  const head = '<h2><span class="step">2</span>ブロック分けの確認</h2>';
  if (!plan) return `${head}<p class="muted" style="margin-top:10px">${MIN_ROBOTS}〜${MAX_ROBOTS}台を入力すると、ブロック分けと試合数を表示します。</p>`;
  const t = planText(plan);
  const blocks = dealBlocks(names.map((_, i) => i), plan);
  const [min, max] = estimateMinutes(plan.matches);
  const ok = !nameProblems(names).length;
  return `${head}
    <dl class="facts">
      <dt>予選</dt><dd>${esc(t.format)}</dd>
      <dt>決勝へ</dt><dd>${esc(t.advance)}</dd>
      <dt>試合数</dt><dd>予選 ${plan.matches}試合 ＋ 決勝トーナメント 8試合 ＝ 全${plan.matches + 8}試合</dd>
      <dt>時間の目安</dt><dd>${formatMinutes(min)}〜${formatMinutes(max)}</dd>
    </dl>
    <div class="preview">${blocks.map(b => `<div class="pb"><b>${b.name}ブロック（${b.robots.length}台）</b><ol>${b.robots.map(i => `<li>${esc(names[i])}</li>`).join('')}</ol></div>`).join('')}</div>
    <button class="primary big" data-act="startPrelim" ${ok ? '' : 'disabled'}>この組み合わせで予選をスタート</button>
    <p class="hint" style="margin-top:8px">スタートすると、ロボットの追加・削除はできなくなります（名前の修正は「設定」からできます）。</p>`;
}

/* ---------- 予選 ---------- */

function prelimHTML() {
  return `<div class="layout">
    <div class="col">${currentPrelimHTML()}${jankenHTML()}${v.prelim.ready ? readyHTML() : ''}${nextCardHTML()}</div>
    <div class="col">${standingsMiniHTML()}${scheduleListHTML()}</div>
  </div>`;
}

function currentPrelimHTML() {
  const m = v.current;
  if (!m) {
    const msg = v.prelim.pending.length ? '同じ順位のロボットがいます。じゃんけんの結果を入力してください' : '予選の試合はすべて記録しました';
    return `<section class="card"><p class="big-msg">${msg}</p></section>`;
  }
  return `<section class="card now">
    <div class="now-h"><span class="tag live">いまの試合</span><h2>${esc(m.label)}</h2><span class="muted">${esc(m.sub)}</span></div>
    ${duelHTML(m)}
    <p class="ask">勝敗を押してください（押すと記録され、次の試合に進みます）</p>
    <div class="res-btns">
      <button class="red" data-act="prelimResult" data-id="${esc(m.id)}" data-r="a">赤の勝ち<small>${name(m.aId)}</small></button>
      <button class="draw" data-act="prelimResult" data-id="${esc(m.id)}" data-r="d">引き分け<small>どちらも1本なし</small></button>
      <button class="blue" data-act="prelimResult" data-id="${esc(m.id)}" data-r="b">青の勝ち<small>${name(m.bId)}</small></button>
    </div>
  </section>`;
}

function jankenHTML() {
  return v.prelim.pending.map(p => {
    const picks = (ui.picks[p.key] || []).filter(id => p.ids.includes(id));
    const rest = p.ids.filter(id => !picks.includes(id));
    const what = p.scope === 'wild'
      ? `${esc(p.label)}の比較で、成績が同じロボットが${p.ids.length}台います（${p.from}〜${p.to}番目）。`
      : `${esc(p.label)}の${p.from}〜${p.to}位が同じ成績です。`;
    const how = p.need >= p.ids.length - 1
      ? '操縦者どうしでじゃんけんをして、<b>勝った順</b>にロボット名を押してください。'
      : `操縦者どうしでじゃんけんをして、<b>勝った順に${p.need}台</b>を押してください（${p.need}台決まれば終わりです）。`;
    return `<section class="card jk-card">
      <h3>じゃんけんで順番を決めてください</h3>
      <p style="margin-top:4px">${what}${how}</p>
      ${picks.length ? `<ol class="jk-order">${picks.map(id => `<li>${name(id)}</li>`).join('')}</ol>` : ''}
      <div class="btns">${rest.map(id => `<button data-act="jkPick" data-key="${esc(p.key)}" data-id="${esc(id)}">${name(id)}</button>`).join('')}</div>
      ${picks.length ? `<div class="btns"><button class="link" data-act="jkReset" data-key="${esc(p.key)}">押し直す</button></div>` : ''}
    </section>`;
  }).join('');
}

function readyHTML() {
  const seeds = v.prelim.seeds;
  const pairs = [0, 1, 2, 3].map(i => {
    const [a, b] = [seeds[2 * i], seeds[2 * i + 1]];
    return `<li><span class="lb">${i + 1}</span>${esc(a.label)} ${name(a.id)} <span class="muted">vs</span> ${esc(b.label)} ${name(b.id)}</li>`;
  }).join('');
  return `<section class="card now">
    <h2>予選がすべて終わりました</h2>
    <p class="muted" style="margin-top:4px">準々決勝の組み合わせ（A1 = Aブロック1位）</p>
    <ol class="seedlist">${pairs}</ol>
    <p class="hint">プロジェクターの表示で「決勝トーナメント」を選ぶと、始める前にこの組み合わせを発表できます。</p>
    <div class="btns"><button class="primary big" data-act="startFinal">決勝トーナメントを始める</button></div>
  </section>`;
}

function jkLabel(key) {
  const scope = key.split('|')[0];
  return scope === 'wild' ? `${v.plan ? v.plan.auto + 1 : ''}位どうしの比較` : `${scope.replace('block:', '')}ブロック`;
}

function standingsMiniHTML() {
  const P = v.prelim;
  const table = rows => `<table>${rows
    .map(r => `<tr class="${r.q ? 'q' : ''}${r.jk ? ' jk' : ''}"><td class="n">${r.rank}位</td><td class="nm">${name(r.id)}</td><td class="n">${r.w}勝${r.l}敗${r.d ? `${r.d}分` : ''}</td><td class="n num">${r.pts}点</td></tr>`)
    .join('')}</table>`;
  const blocks = P.blocks
    .map(b => `<div class="mini"><h4>${esc(b.name)}ブロック <span class="muted num">${b.done}/${b.total}</span>${b.pending.length ? ' <span class="tag warn">じゃんけん待ち</span>' : ''}</h4>${table(b.rows)}</div>`)
    .join('');
  const wild = P.wild
    ? `<div class="mini"><h4>${P.wild.place}位の比較 <span class="muted">上位${P.wild.take}台が進出</span></h4><table>${P.wild.rows
        .map(r => `<tr class="${r.q ? 'q' : ''}${r.jk ? ' jk' : ''}"><td class="n">${r.rank}番</td><td class="nm">${esc(r.block)} ${r.undecided ? '<span class="muted">ブロックのじゃんけん待ち</span>' : name(r.id)}</td><td class="n num">${(r.played ? r.pts / r.played : 0).toFixed(2)}</td></tr>`)
        .join('')}</table></div>`
    : '';
  const records = Object.entries(S.janken)
    .map(([key, order]) => `<li>${esc(jkLabel(key))}：${order.map(id => name(id)).join(' → ')} <button class="link" data-act="jkClear" data-key="${esc(key)}">取り消す</button></li>`)
    .join('');
  return `<section class="card">
    <div class="card-h"><h2>ブロックの順位</h2><span class="muted">${v.planText ? esc(v.planText.advance) : ''}</span></div>
    <div class="mini-grid">${blocks}${wild}</div>
    ${records ? `<p class="hint" style="margin-top:12px">じゃんけんの記録</p><ul class="hint" style="padding-left:18px">${records}</ul>` : ''}
  </section>`;
}

function scheduleListHTML() {
  const P = v.prelim;
  const done = P.matches.filter(m => m.done).length;
  const turns = P.turns.map((t, i) => `<h3 class="turn-h">${i + 1}巡目</h3><ol class="mlist">${t.map(prelimRow).join('')}</ol>`).join('');
  return `<section class="card">
    <div class="card-h"><h2>予選の対戦表</h2><span class="muted num">${done} / ${P.matches.length} 試合</span></div>
    <p class="hint" style="margin-bottom:8px">試合を押すと、結果の修正や「いまの試合」の変更ができます。</p>
    ${turns}
  </section>`;
}

function prelimRow(m) {
  const live = m.id === v.current?.id;
  const next = m.id === v.next?.id;
  const st = m.done ? RESULT_TEXT[m.result] : live ? 'いまの試合' : next ? '次の試合' : '';
  const cls = m.done ? 'done' : live ? 'live' : next ? 'next' : '';
  const lose = side => (m.done && m.result !== 'd' && m.result !== side ? ' lose' : '');
  const edit = ui.open === m.id
    ? `<div class="medit">
        ${!m.done && !live ? `<button data-act="setCurrent" data-id="${esc(m.id)}">いまの試合にする</button>` : ''}
        <button class="red" data-act="prelimResult" data-id="${esc(m.id)}" data-r="a">赤の勝ち</button>
        <button data-act="prelimResult" data-id="${esc(m.id)}" data-r="d">引き分け</button>
        <button class="blue" data-act="prelimResult" data-id="${esc(m.id)}" data-r="b">青の勝ち</button>
        ${m.done ? `<button data-act="prelimResult" data-id="${esc(m.id)}" data-r="">記録を消す（未実施に戻す）</button>` : ''}
      </div>`
    : '';
  return `<li><button class="mrow ${cls}" data-act="openMatch" data-id="${esc(m.id)}">
      <span class="no">第<b class="num">${m.no}</b>試合</span><span class="blk">${esc(m.block)}</span>
      <span class="nm${lose('a')}">${name(m.aId)}</span><span class="vs">vs</span><span class="nm blue${lose('b')}">${name(m.bId)}</span>
      <span class="st">${st}</span></button>${edit}</li>`;
}

/* ---------- 決勝トーナメント ---------- */

function finalHTML() {
  return `<div class="layout">
    <div class="col">${currentFinalHTML()}${resultsHTML()}${nextCardHTML()}</div>
    <div class="col">${finalListHTML()}</div>
  </div>`;
}

function currentFinalHTML() {
  const m = v.current;
  if (!m) return '';
  const sideName = side => name(side === 'a' ? m.aId : m.bId);
  const history = m.rounds.map((r, i) => `<span class="rd ${r}">${i < 3 ? `R${i + 1}` : '延長'}：${ROUND_TEXT[r]}</span>`).join('');
  const roundName = m.played < 3 ? `ラウンド${m.played + 1}` : '延長ラウンド';
  const entry = m.needJudge
    ? `<div class="judge-need"><p><b>延長ラウンドでも決まりませんでした。</b>審判の判定で勝者を決めてください。</p>
        <div class="res-btns two">
          <button class="red" data-act="judge" data-id="${esc(m.id)}" data-side="a">判定：赤の勝ち<small>${sideName('a')}</small></button>
          <button class="blue" data-act="judge" data-id="${esc(m.id)}" data-side="b">判定：青の勝ち<small>${sideName('b')}</small></button>
        </div></div>`
    : `<p class="ask">${roundName}の結果を押してください（2本先に取ったほうの勝ち）</p>
      <div class="res-btns">
        <button class="red" data-act="round" data-id="${esc(m.id)}" data-side="a">赤が1本<small>${sideName('a')}</small></button>
        <button class="draw" data-act="round" data-id="${esc(m.id)}" data-side="d">引き分け<small>どちらも1本なし</small></button>
        <button class="blue" data-act="round" data-id="${esc(m.id)}" data-side="b">青が1本<small>${sideName('b')}</small></button>
      </div>`;
  return `<section class="card now">
    <div class="now-h"><span class="tag live">いまの試合</span><h2>${esc(m.label)}</h2><span class="muted">3本勝負（2ラウンド先取）</span></div>
    ${duelHTML(m, true)}
    <div class="rounds">${history || '<span class="muted">まだラウンドの記録はありません</span>'}</div>
    ${entry}
    <div class="sub-btns">
      <button data-act="undoRound" data-id="${esc(m.id)}" ${m.rounds.length ? '' : 'disabled'}>1つ戻す</button>
      ${m.needJudge ? '' : `<span class="muted">判定・不戦勝などで決めるとき：</span>
        <button data-act="judge" data-id="${esc(m.id)}" data-side="a">赤の勝ちにする</button>
        <button data-act="judge" data-id="${esc(m.id)}" data-side="b">青の勝ちにする</button>`}
    </div>
  </section>`;
}

function resultsHTML() {
  if (!v.champion && !v.thirdPlace) return '';
  const pending = '<span class="muted">決勝のあとに決まります</span>';
  return `<section class="card${v.champion ? ' now' : ''}">
    <h2>${v.champion ? '全試合が終わりました' : '決まった順位'}</h2>
    <dl class="results">
      <dt>優勝</dt><dd>${v.champion ? name(v.champion.id) : pending}</dd>
      <dt>準優勝</dt><dd>${v.runnerUp ? name(v.runnerUp.id) : pending}</dd>
      <dt>3位</dt><dd>${v.thirdPlace ? name(v.thirdPlace.id) : '<span class="muted">3位決定戦のあとに決まります</span>'}</dd>
    </dl>
    ${v.champion ? '<button class="primary big" data-act="screen" data-screen="champion">優勝者発表をプロジェクターに出す</button>' : ''}
  </section>`;
}

function finalListHTML() {
  const rows = v.final.matches.map(m => {
    const live = m.id === v.current?.id;
    const next = m.id === v.next?.id;
    const st = m.done ? `${m.wa}-${m.wb}${m.by === 'judge' ? ' 判定' : ''}` : live ? 'いまの試合' : next ? '次の試合' : m.ready ? '' : '対戦待ち';
    const cls = m.done ? 'done' : live ? 'live' : next ? 'next' : m.ready ? '' : 'wait';
    const lose = side => (m.done && m.winner !== side ? ' lose' : '');
    const nm = id => (id ? name(id) : m.id === 'third' ? '準決勝の敗者' : '未定');
    const recorded = m.rounds.length || m.judge;
    const edit = ui.open === m.id
      ? `<div class="medit">
          ${m.ready && !m.done && !live ? `<button data-act="setCurrent" data-id="${esc(m.id)}">いまの試合にする</button>` : ''}
          ${recorded ? `<button data-act="clearFinal" data-id="${esc(m.id)}">この試合の記録を消す</button>` : ''}
          ${!m.ready ? '<span class="hint">前の試合が終わると、対戦する2台が決まります</span>' : ''}
          ${m.ready && !recorded && live ? '<span class="hint">左の「いまの試合」で結果を入力します</span>' : ''}
        </div>`
      : '';
    return `<li><button class="mrow fin ${cls}" data-act="openMatch" data-id="${esc(m.id)}">
        <span class="lb">${esc(m.label)}</span>
        <span class="nm${lose('a')}">${nm(m.aId)}</span><span class="vs">vs</span><span class="nm blue${lose('b')}">${nm(m.bId)}</span>
        <span class="st">${st}</span></button>${edit}</li>`;
  }).join('');
  const seeds = S.final.seeds.map(x => `<li><span class="lb">${esc(x.label)}</span>${name(x.id)}</li>`).join('');
  return `<section class="card">
    <div class="card-h"><h2>決勝トーナメントの試合</h2><span class="muted">3位決定戦は決勝の前</span></div>
    <p class="hint" style="margin-bottom:8px">試合を押すと、記録の取り消しや「いまの試合」の変更ができます。</p>
    <ol class="mlist">${rows}</ol>
  </section>
  <section class="card"><h2>進出した8台</h2><ol class="seedlist">${seeds}</ol></section>`;
}

/* ---------- 設定 ---------- */

function settingsHTML() {
  const rename = v.phase === 'setup'
    ? ''
    : `<section><h3>ロボット名の修正</h3><p class="hint">表記の間違いなどを直せます。</p>
        <div class="renames">${v.robots.map((r, i) => `<label><span class="num">No.${i + 1}</span><input id="rn-${esc(r.id)}" data-rename="${esc(r.id)}" value="${esc(ui.renames[r.id] ?? r.name)}"></label>`).join('')}</div>
        <button data-act="saveRenames">名前の修正を保存</button></section>`;
  const redo = v.phase === 'prelim'
    ? '<button class="danger" data-act="backToSetup">登録の画面に戻る（予選の記録を消す）</button>'
    : v.phase === 'final'
      ? '<button class="danger" data-act="backToPrelim">予選に戻る（決勝トーナメントの記録を消す）</button>'
      : '';
  const lan = info.lan
    ? `<p>同じWi-Fiにつないだスマホや別のPCから、次のアドレスで開けます。</p>
        <ul class="urls">${info.addresses.map(a => `<li>http://${esc(a)}:${info.port}/</li>`).join('') || '<li>アドレスを取得できませんでした</li>'}</ul>
        <p class="hint">操作するときは、サーバーの黒い画面に出ている暗証番号を入力します。表示画面を開くだけなら暗証番号はいりません。</p>`
    : '<p>いまは、このパソコンからだけ使えます。スマホや別のPCからも使いたいときは、サーバーの黒い画面を閉じて <b>start-lan.bat</b> で起動し直してください。</p>';
  return `<div class="set-grid">
    <section><h3>大会名</h3>
      <p class="hint">「第○回」は${MAX_EDITION}文字まで、大会名は${MAX_TITLE}文字までです。長い大会名は、表示画面では文字を細くして収めます。</p>
      <div class="row"><input class="short" id="edition" value="${esc(ui.edition ?? v.edition)}" placeholder="第3回"><input id="title" value="${esc(ui.title ?? v.title)}" placeholder="中大杯"></div>
      <div class="btns"><button data-act="saveTitle">大会名を保存</button></div></section>
    ${rename}
    <section><h3>バックアップ</h3><p class="hint">サーバーは記録のたびに data フォルダへ自動で保存しています。念のため、USBメモリなど別の場所にも保存できます。</p>
      <div class="btns"><button data-act="exportJson">ファイルに保存</button><button data-act="importJson">ファイルから読み込む</button></div></section>
    <section><h3>別の端末から使う</h3>${lan}</section>
    <section class="danger-zone"><h3>やり直し</h3><p class="hint">押し間違えたときは、まず画面上の「元に戻す」を使ってください。</p>
      <div class="btns">${redo}<button class="danger" data-act="resetAll">大会をはじめからやり直す</button></div></section>
  </div>`;
}

/* ---------- 操作 ---------- */

function exportJson() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const blob = new Blob([JSON.stringify({rev: doc.rev, state: doc.state}, null, 1)], {type: 'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `chudai-cup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importFile(input) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    toast('ファイルを読めませんでした', 'error');
    return;
  }
  const state = data && typeof data === 'object' && 'state' in data && 'rev' in data ? data.state : data;
  if (!state || typeof state !== 'object' || !Array.isArray(state.robots)) {
    toast('大会データのファイルではありません', 'error');
    return;
  }
  // 予選・決勝の記録の形がおかしいと、読み込むときに記録が捨てられてしまうので、読み込まない
  const clean = normalize(state);
  if (typeof state.phase === 'string' && clean.phase !== state.phase) {
    toast('ファイルの中の予選・決勝の記録が壊れているので、読み込みませんでした', 'error');
    return;
  }
  if (!confirm(`ファイルの内容（ロボット${clean.robots.length}台）で、いまの大会データを置き換えます。よろしいですか？`)) return;
  update(() => clean, {message: 'ファイルから読み込みました（「元に戻す」で戻せます）'});
}

// 「表示画面を開く」は、何回押しても同じウィンドウを使う（押すたびにタブが増えると、ブラウザの同時接続の上限に
// 近づく）。すでに開いていれば読み込み直さずに前に出すだけにする（プロジェクターの全画面表示が解除されないように）
function openDisplay() {
  const w = window.open('', 'chudai-display');
  if (!w) {
    toast('表示画面を開けませんでした。ブラウザのポップアップのブロックを解除するか、アドレス欄に display.html のアドレスを入力してください', 'error');
    return;
  }
  try {
    if (w.location.pathname.endsWith('/display.html')) {
      w.focus();
      return;
    }
  } catch {
    // ほかのサイトを開いているウィンドウ
  }
  w.location.href = new URL('display.html', location.href).href;
}

const handlers = {
  undo: () => undo(),
  openDisplay: () => openDisplay(),
  screen: d => update(s => act.setDisplay(s, {screen: d.screen}), {history: false}),
  theme: d => update(s => act.setDisplay(s, {theme: d.theme}), {history: false}),

  shuffle: () => {
    const names = parseNames(currentDraft());
    if (names.length < 2) return;
    ui.draft = shuffle(names).join('\n');
    render();
    toast('並びをシャッフルしました（まだ保存していません）');
  },
  saveNames: async () => {
    const names = parseNames(currentDraft());
    if (await update(s => act.setRobots(s, names), {message: `${names.length}台の登録を保存しました`})) {
      ui.draft = null;
      render();
    }
  },
  startPrelim: async () => {
    const names = parseNames(currentDraft());
    const problem = countProblem(names.length) || nameProblems(names)[0];
    if (problem) {
      toast(problem, 'error');
      return;
    }
    if (!confirm(`${names.length}台で予選を始めます。ブロック分けは画面のとおりです。よろしいですか？`)) return;
    if (await update(s => act.startPrelim(act.setRobots(s, names)), {message: '予選を始めました'})) {
      ui.draft = null;
      render();
    }
  },

  openMatch: d => {
    ui.open = ui.open === d.id ? null : d.id;
    render();
  },
  setCurrent: d => {
    ui.open = null;
    update(s => act.setCurrent(s, d.id), {history: false, message: 'いまの試合を変えました'});
  },
  prelimResult: d => {
    const result = d.r || null;
    const m = v.prelim.matches.find(x => x.id === d.id);
    ui.open = null;
    const text = result ? `${RESULT_TEXT[result]}${result === 'd' ? '' : `（${plainName(result === 'a' ? m.aId : m.bId)}）`}を記録しました` : '記録を消しました';
    update(s => act.recordPrelim(s, d.id, result), {message: `${m.label}：${text}`});
  },

  jkPick: d => {
    const p = v.prelim.pending.find(x => x.key === d.key);
    if (!p) return;
    const picks = [...(ui.picks[p.key] || []).filter(id => p.ids.includes(id)), d.id];
    const need = Math.min(p.need, p.ids.length - 1);
    if (picks.length < need) {
      ui.picks[p.key] = picks;
      render();
      return;
    }
    // 残りが1台なら、その台が最後（全員の順番が決まる）
    const rest = p.ids.filter(id => !picks.includes(id));
    const order = rest.length === 1 ? [...picks, ...rest] : picks;
    delete ui.picks[p.key];
    update(s => act.setJanken(s, p.key, order), {message: `じゃんけんの結果を記録しました（${order.map(id => plainName(id)).join(' → ')}）`});
  },
  jkReset: d => {
    delete ui.picks[d.key];
    render();
  },
  jkClear: d => {
    if (!confirm('このじゃんけんの記録を取り消しますか？')) return;
    update(s => act.clearJanken(s, d.key), {message: 'じゃんけんの記録を取り消しました'});
  },

  startFinal: () => {
    if (!confirm('決勝トーナメントを始めます。始めると予選の結果は変えられなくなります（設定から予選に戻すことはできます）。よろしいですか？')) return;
    update(s => act.startFinal(s), {message: '決勝トーナメントを始めました'});
  },
  round: d => {
    const label = v.final.byId[d.id].label;
    update(s => act.addRound(s, d.id, d.side), {
      message: nv => {
        const m = nv.final.byId[d.id];
        return `${label}：${ROUND_TEXT[d.side]}${m.done ? `　→ ${plainName(m.winner === 'a' ? m.aId : m.bId, nv)}の勝ち` : ''}`;
      },
    });
  },
  undoRound: d => update(s => act.undoRound(s, d.id), {message: '1つ戻しました'}),
  judge: d => {
    const m = v.final.byId[d.id];
    const who = plainName(d.side === 'a' ? m.aId : m.bId);
    if (!confirm(`${m.label}を、${d.side === 'a' ? '赤' : '青'}（${who}）の勝ちにします。よろしいですか？`)) return;
    update(s => act.judge(s, d.id, d.side), {message: `${m.label}：${who}の勝ち（判定）`});
  },
  clearFinal: d => {
    const m = v.final.byId[d.id];
    const later = downstreamOf(d.id).map(id => v.final.byId[id]).filter(x => x.rounds.length || x.judge);
    const extra = later.length ? `\nこの結果で決まった ${later.map(x => x.label).join('・')} の記録も消えます。` : '';
    if (!confirm(`${m.label}の記録を消しますか？${extra}`)) return;
    ui.open = null;
    update(s => act.clearFinal(s, d.id), {message: `${m.label}の記録を消しました`});
  },

  saveTitle: async () => {
    if (await update(s => act.setTitle(s, ui.edition ?? v.edition, ui.title ?? v.title), {message: '大会名を保存しました'})) {
      ui.edition = null;
      ui.title = null;
      render();
    }
  },
  saveRenames: async () => {
    const changes = Object.fromEntries(Object.entries(ui.renames).filter(([id, value]) => {
      const clean = cleanText(value).trim();
      return clean && clean !== v.nameOf(id);
    }));
    if (!Object.keys(changes).length) {
      toast('変更はありません');
      return;
    }
    if (await update(s => act.renameRobots(s, changes), {message: '名前の修正を保存しました'})) {
      ui.renames = {};
      render();
    }
  },
  backToSetup: () => {
    if (!confirm('登録の画面に戻ります。予選の記録はすべて消えます（直後なら「元に戻す」で戻せます）。よろしいですか？')) return;
    update(s => act.backToSetup(s), {message: '登録の画面に戻りました'});
  },
  backToPrelim: () => {
    if (!confirm('予選に戻ります。決勝トーナメントの記録はすべて消えます（直後なら「元に戻す」で戻せます）。よろしいですか？')) return;
    update(s => act.backToPrelim(s), {message: '予選に戻りました'});
  },
  exportJson: () => exportJson(),
  importJson: () => $('#import-file').click(),
  resetAll: () => {
    if (!confirm('大会の記録をすべて消して、はじめからやり直します。よろしいですか？')) return;
    if (!confirm('本当に消してよいですか？（直後なら「元に戻す」で戻せます）')) return;
    ui.draft = null;
    update(s => ({...emptyState(), edition: s.edition, title: s.title, display: {...s.display, screen: 'auto'}}), {message: '大会をリセットしました'});
  },
};

// 記録・取り消しのボタン。保存はすぐ終わるので、ダブルクリックの2回目が作り直した画面の
// 同じ位置のボタン（次の試合の「赤の勝ち」など）に当たって、もう1回記録してしまわないようにする
const RECORD_ACTS = new Set(['prelimResult', 'round', 'judge', 'undo', 'undoRound']);
const RECORD_GAP_MS = 600;
let lastRecordAt = -Infinity;

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const handler = handlers[el.dataset.act];
  if (!handler) return;
  e.preventDefault();
  // ダブルクリックの2回目は、どのボタンでも1回目と同じ操作とみなして無視する
  if (e.detail > 1) return;
  if (RECORD_ACTS.has(el.dataset.act)) {
    if (e.timeStamp - lastRecordAt < RECORD_GAP_MS) return;
    lastRecordAt = e.timeStamp;
  }
  handler(el.dataset);
});

document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'names') {
    ui.draft = t.value;
    $('#names-foot').innerHTML = namesFootHTML(t.value);
    $('#preview-card').innerHTML = previewHTML(t.value);
  } else if (t.id === 'edition') {
    ui.edition = t.value;
  } else if (t.id === 'title') {
    ui.title = t.value;
  } else if (t.dataset.rename) {
    ui.renames[t.dataset.rename] = t.value;
  }
});

document.addEventListener('change', e => {
  // 保存できなかったとき（ほかの保存の途中など）は、チェックの見た目を保存されている状態に戻す
  if (e.target.id === 'rotate') update(s => act.setDisplay(s, {rotate: e.target.checked}), {history: false}).then(ok => ok || render());
  if (e.target.id === 'import-file') importFile(e.target);
});

/* ---------- 起動 ---------- */

subscribe({
  onState: d => {
    applyDoc(d);
    if (doc && !doc.state && !initializing) {
      // はじめて開いたとき（大会データがまだない）は、空の大会を作る
      initializing = true;
      update(s => s, {history: false}).finally(() => { initializing = false; });
    }
    render();
  },
  onStatus: status => {
    online = status === 'online';
    render();
  },
});

api('GET', '/api/info')
  .then(r => {
    if (r.status !== 200) return;
    info = r.data;
    if (info.pinRequired && !getPin()) askPin();
    render();
  })
  .catch(() => {});
