// プロジェクター表示。サーバーから届く大会の状態を、そのまま画面にする（この画面からは操作しない）
import {derive, STEPS} from './tournament.js';
import {subscribe} from './sync.js';

const ROTATE_MS = 20000; // 予選中に「対戦表」と「順位表」を切り替える間隔
const SCREENS = ['idle', 'entries', 'schedule', 'standings', 'bracket', 'champion'];
const SLOT = {w: '勝', l: '負', d: '分', live: 'LIVE', p: ''};
const liveTag = '<span class="live-dot"></span>LIVE';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);
const stage = $('stage');

let v = null; // derive() の結果（大会データがまだなければ null）
let bracket = null; // 決勝トーナメント表の元データ

/* ---------- 共通パーツ ---------- */

// 名前は1つずつ <bdi> で区切る（アラビア文字などの右から左へ書く文字が、同じ行のほかの名前の並びを変えないように）
const name = id => `<bdi>${esc(v.nameOf(id))}</bdi>`;
const tbdText = m => (m.id === 'third' ? '準決勝の敗者' : '未定');
const emptyHTML = text => `<div class="empty">${text}</div>`;

function headerHTML() {
  const steps = STEPS.map((x, k) => `<li class="${k < v.step ? 'done' : k === v.step ? 'cur' : ''}">${x}</li>`).join('');
  const {done, total} = v.progress;
  return `<header class="hd">
    <div class="hd-title" data-fit>${v.edition ? `<small>${esc(v.edition)}</small>` : ''}${esc(v.title)}</div>
    <ol class="steps">${steps}</ol>
    <div class="hd-right">
      <div class="prog"><b class="num">${done}</b><span class="num">/ ${total}</span> 試合<i style="--p:${total ? (done / total) * 100 : 0}%"></i></div>
      <div class="clock num" data-clock></div>
    </div>
  </header>`;
}

function nowHTML() {
  const m = v.current;
  if (!m) {
    let title = '';
    let text = '';
    if (v.phase === 'setup') {
      title = '準備中';
      text = '予選の開始をお待ちください';
    } else if (v.phase === 'prelim' && v.prelim.pending.length) {
      title = 'じゃんけん';
      text = '同じ順位のロボットがいます。操縦者どうしのじゃんけんで決めます';
    } else if (v.phase === 'prelim') {
      title = '予選終了';
      text = '決勝トーナメントの組み合わせを発表します';
    } else if (v.champion) {
      title = '全試合終了';
      text = `優勝 ${name(v.champion.id)}`;
    }
    return `<section class="p-now quiet"><div class="p-head"><span class="p-tag num">INFO</span></div><p class="p-msg"><b>${title}</b>${text}</p></section>`;
  }
  const dots = wins => `<span class="pts">${[0, 1].map(k => `<i class="${k < wins ? 'on' : ''}"></i>`).join('')}</span>`;
  const fx = (id, color, wins) => `<div class="fx ${color}"><span class="fx-name" data-fit>${name(id)}</span>${m.kind === 'final' ? dots(wins) : ''}</div>`;
  return `<section class="p-now">
    <div class="p-head"><span class="p-tag num">${liveTag}</span><span class="p-meta"><b>${esc(m.label)}</b><span>${esc(m.sub)}</span></span></div>
    ${fx(m.aId, 'red', m.wa)}<div class="fx-vs num">VS</div>${fx(m.bId, 'blue', m.wb)}
  </section>`;
}

function nextHTML() {
  const nx = v.next;
  if (!nx) {
    const text = v.current ? (v.phase === 'prelim' ? '予選の試合はこれが最後です' : 'これが最後の試合です') : '';
    return text ? `<section class="p-next quiet"><div class="p-head"><span class="p-tag num">NEXT</span></div><p class="p-msg">${text}</p></section>` : '';
  }
  const nm = (id, m) => (id ? name(id) : `<span class="tbd">${tbdText(m)}</span>`);
  const later = v.later.length
    ? `<div class="later"><h3>そのあと</h3><ol>${v.later.map(m => `<li><span class="no">${esc(m.short)}</span><span class="names" data-fit>${nm(m.aId, m)}<i>vs</i>${nm(m.bId, m)}</span></li>`).join('')}</ol></div>`
    : '';
  return `<section class="p-next">
    <div class="p-head"><span class="p-tag num">NEXT</span><span class="p-meta"><b>${esc(nx.label)}</b><span>${esc(nx.kind === 'prelim' ? `${nx.block}ブロック` : '3本勝負')}</span></span></div>
    <div class="nx red" data-fit>${nm(nx.aId, nx)}</div><div class="nx blue" data-fit>${nm(nx.bId, nx)}</div>
    ${nx.ready ? '<p class="ready">出場するロボットは準備してください</p>' : ''}
    ${later}
  </section>`;
}

function frameHTML(sec, main) {
  return `${headerHTML()}
  <div class="body">
    <section class="mainsec">
      <div class="sec-head"><h2>${sec.title}${sec.sub ? `<small class="num">${sec.sub}</small>` : ''}</h2><p class="sec-note">${sec.note}</p></div>
      ${main}
    </section>
    <aside class="side">${nowHTML()}${nextHTML()}</aside>
  </div>`;
}

function prelimSec(title) {
  const matches = v.prelim.matches;
  const done = matches.filter(m => m.done).length;
  const note = v.planText ? `${esc(v.planText.format)} ／ ${esc(v.planText.advance)}<br>順位は 勝点 → 勝ち数 → 直接対決 → 操縦者のじゃんけん の順で決定` : '';
  return {title, sub: matches.length ? `${done} / ${matches.length}` : '', note};
}

/* ---------- 画面: 大会データがないとき ---------- */

function idleHTML() {
  return `<div class="idle-box"><h1>トーナメント表示</h1><p>運営画面で大会の準備をしています。<br>しばらくお待ちください。</p></div>`;
}

/* ---------- 画面: 出場ロボット ---------- */

function entriesHTML() {
  const names = v.robots.map(r => r.name);
  const n = names.length;
  const cols = n <= 10 ? 2 : n <= 24 ? 3 : 4;
  const rows = Math.max(1, Math.ceil(n / cols));
  const fs = rows <= 6 ? 40 : rows <= 8 ? 34 : 28;
  const note = v.planText ? `予選：${esc(v.planText.format)}<br>${esc(v.planText.advance)}` : '';
  const grid = n
    ? `<ol class="ent-grid" style="grid-template-columns:repeat(${cols},minmax(0,1fr));grid-template-rows:repeat(${rows},minmax(0,1fr));--efs:${fs}px">${names
        .map((x, i) => `<li><span class="num">${i + 1}</span><b data-fit>${esc(x)}</b></li>`)
        .join('')}</ol>`
    : emptyHTML('運営画面でロボットを登録すると、ここに表示します');
  return `${headerHTML()}<section class="ent"><div class="ent-head"><h2>出場ロボット${n ? `<b class="num">${n}</b>台` : ''}</h2><p class="ent-note">${note}</p></div>${grid}</section>`;
}

/* ---------- 画面: 予選 対戦表 ---------- */

function scheduleHTML() {
  const turns = v.prelim.turns;
  const maxPer = Math.max(0, ...turns.map(t => t.length));
  if (!maxPer) return emptyHTML('予選が始まると、ここに対戦表を表示します');
  const one = maxPer > 10; // 1列に11試合以上並ぶときは1試合を1行で
  const fs = maxPer <= 6 ? 28 : maxPer <= 8 ? 25 : maxPer <= 10 ? 23 : 20;
  const curTurn = v.current?.kind === 'prelim' ? v.current.turn : turns.findIndex(t => t.some(m => !m.done)) + 1;
  const card = m => {
    const st = m.done ? 'done' : m.id === v.current?.id ? 'live' : m.id === v.next?.id ? 'next' : 'pending';
    const res = side => (!m.done ? '' : m.result === 'd' ? 'd' : m.result === side ? 'w' : 'l');
    const side = (s, color) => {
      const r = res(s);
      const mark = r === 'w' ? '<em>勝</em>' : r === 'd' && !one ? '<em>分</em>' : '';
      const tag = one ? 'span' : 'div';
      return `<${tag} class="${one ? 'm-side' : 'm-name'} ${color} ${r}"><span data-fit>${name(s === 'a' ? m.aId : m.bId)}</span>${mark}</${tag}>`;
    };
    const body = one
      ? `<div class="m-line">${side('a', 'red')}<span class="m-vs">${res('a') === 'd' ? '分' : 'vs'}</span>${side('b', 'blue')}</div>`
      : `<div class="m-names">${side('a', 'red')}${side('b', 'blue')}</div>`;
    const tag = st === 'live' ? `<span class="m-tag num">${liveTag}</span>` : st === 'next' ? '<span class="m-tag num">NEXT</span>' : '';
    return `<div class="m ${st}${one ? ' one' : ''}">${tag}<div class="m-no"><b><small>第</small><span class="num">${m.no}</span><small>試合</small></b><span>${esc(m.block)}ブロック</span></div>${body}</div>`;
  };
  return `<div class="sched" style="--fs:${fs}px">${turns
    .map((t, i) => `<div class="turn" style="grid-template-rows:40px repeat(${maxPer},minmax(0,${one ? 64 : 104}px))">
      <div class="turn-h${i + 1 === curTurn ? ' cur' : ''}">${i + 1}巡目</div>${t.map(card).join('')}</div>`)
    .join('')}</div>`;
}

/* ---------- 画面: 予選 順位表 ---------- */

function standingsHTML() {
  const P = v.prelim;
  if (!P.blocks.length) return emptyHTML('予選が始まると、ここにブロックごとの順位を表示します');
  const cards = P.blocks.length + (P.wild ? 1 : 0);
  const rowsN = Math.ceil(cards / 2);
  const dens = rowsN <= 2 ? '' : rowsN === 3 ? ' d3' : ' d4';
  const row = (r, {tag = '', val = r.pts, unit = '位'} = {}) => `<div class="r${r.q ? ' q' : ''}${r.cut ? ' cut' : ''}${r.jk ? ' jk' : ''}">
    <span class="r-rank"><span class="num">${r.rank}</span><small>${unit}</small></span>
    <span class="r-name" data-fit>${tag}${r.undecided ? '<span class="tbd">ブロックのじゃんけん待ち</span>' : name(r.id)}${r.jk ? '<em class="jk-mark">じゃんけん</em>' : ''}</span>
    <span class="res">${r.undecided ? '' : r.slots.map(x => `<i class="${x}">${SLOT[x]}</i>`).join('')}</span>
    <span class="r-pts num">${val}</span></div>`;
  const blocks = P.blocks.map(b => {
    const st = b.pending.length
      ? '<span class="blk-st hot">同順位 → じゃんけんで決定</span>'
      : b.complete
        ? '<span class="blk-st">終了</span>'
        : b.live
          ? `<span class="blk-st hot num">${liveTag}</span>`
          : `<span class="blk-st"><span class="num">${b.done} / ${b.total}</span> 試合</span>`;
    return `<div class="blk${b.live ? ' live' : ''}"><div class="blk-h"><span class="blk-name"><b class="num">${esc(b.name)}</b>ブロック</span>${st}</div>
      <div class="rows" style="grid-template-rows:repeat(4,minmax(0,1fr))">${b.rows.map(r => row(r)).join('')}</div></div>`;
  });
  if (P.wild) {
    // 候補は上から4台まで（じゃんけん待ちの台はすべて）
    const lastJk = P.wild.rows.reduce((n, r, i) => (r.jk ? i + 1 : n), 0);
    const shown = P.wild.rows.slice(0, Math.max(4, lastJk));
    blocks.push(`<div class="blk"><div class="blk-h"><span class="blk-name">各ブロック${P.wild.place}位の比較</span><span class="blk-st hot">上位${P.wild.take}台が進出 ・ 1試合平均の勝点</span></div>
      <div class="rows" style="grid-template-rows:repeat(${Math.max(4, shown.length)},minmax(0,1fr))">${shown
        .map(r => row(r, {tag: `<span class="r-blk num">${esc(r.block)}</span>`, val: (r.played ? r.pts / r.played : 0).toFixed(2), unit: '番'}))
        .join('')}</div></div>`);
  }
  return `<div class="bgrid${dens}" style="grid-template-rows:repeat(${rowsN},minmax(0,1fr))">${blocks.join('')}</div>`;
}

/* ---------- 画面: 決勝トーナメント ---------- */

function bracketData() {
  if (v.final) return v.final.byId;
  const seeds = v.prelim.seeds;
  if (!seeds) return null;
  // 予選が終わって決勝トーナメントを始める前は、組み合わせだけ表示する
  const make = (id, a = null, b = null) => ({id, a, b, aId: a?.id, bId: b?.id, ready: !!(a && b), done: false, winner: null, wa: 0, wb: 0});
  return {
    qf1: make('qf1', seeds[0], seeds[1]), qf2: make('qf2', seeds[2], seeds[3]),
    qf3: make('qf3', seeds[4], seeds[5]), qf4: make('qf4', seeds[6], seeds[7]),
    sf1: make('sf1'), sf2: make('sf2'), third: make('third'), final: make('final'),
  };
}

function bracketHTML() {
  bracket = bracketData();
  if (!bracket) return emptyHTML('予選が終わると、ここに決勝トーナメントの組み合わせを表示します');
  return '<div class="bracket"><div class="bk-labels" id="bk-labels"></div><div class="bk-body" id="bk-body"></div></div>';
}

function bracketMatch(m, left, cy, w, label = '') {
  const st = m.done ? 'done' : m.id === v.current?.id ? 'live' : m.id === v.next?.id ? 'next' : 'pending';
  const cls = side => (m.done ? (m.winner === side ? 'win' : 'lose') : st === 'live' || st === 'next' ? (side === 'a' ? 'red' : 'blue') : '');
  const score = side => (m.ready && (m.done || st === 'live') ? (side === 'a' ? m.wa : m.wb) : '');
  const judged = side => (m.by === 'judge' && m.winner === side ? '判定' : '');
  const row = side => {
    const e = m[side];
    return `<div class="t ${cls(side)}${e ? '' : ' tbd'}"><span class="seed num">${esc(e?.label ?? '')}</span><span class="name">${e ? name(e.id) : tbdText(m)}</span><em class="jd">${judged(side)}</em><span class="score num">${score(side)}</span></div>`;
  };
  const tag = st === 'live' ? `<span class="bk-tag num">${liveTag}</span>` : st === 'next' ? '<span class="bk-tag num">NEXT</span>' : '';
  const no = label ? `<span class="bk-no">${label}</span>` : '';
  return `<div class="bm ${st}" style="left:${left}px;top:${cy}px;width:${w}px">${no}${tag}${row('a')}${row('b')}</div>`;
}

function renderBracket() {
  const body = $('bk-body');
  if (!body || !bracket) return;
  const W = body.clientWidth;
  const H = body.clientHeight;
  if (!W || !H) return;
  const rounds = [['qf1', 'qf2', 'qf3', 'qf4'], ['sf1', 'sf2'], ['final']];
  const GAP = 56;
  const AWARD = 190;
  const COL = (W - AWARD - GAP * rounds.length) / rounds.length;
  const row = Math.min(52, Math.floor((H / 4) * 0.26));
  const boxH = row * 2 + 1;
  body.style.setProperty('--row', `${row}px`);
  const x = r => r * (COL + GAP);
  const ys = [rounds[0].map((_, i) => (H / 4) * (i + 0.5))];
  for (let r = 1; r < rounds.length; r++) ys[r] = rounds[r].map((_, i) => (ys[r - 1][2 * i] + ys[r - 1][2 * i + 1]) / 2);

  const paths = {'': [], lit: [], live: []};
  let boxes = '';
  rounds.forEach((ids, r) => ids.forEach((id, i) => {
    const m = bracket[id];
    const y = ys[r][i];
    const x1 = x(r) + COL;
    const x2 = x1 + GAP;
    const y2 = r < rounds.length - 1 ? ys[r + 1][i >> 1] : y;
    const cls = m.done ? 'lit' : m.id === v.current?.id ? 'live' : '';
    paths[cls].push(`<path class="${cls}" d="M${x1} ${y}H${x1 + GAP / 2}V${y2}H${x2}"/>`);
    // 準々決勝・準決勝は「第1試合」…、決勝は1試合だけなので「決勝」
    boxes += bracketMatch(m, x(r), y, COL, ids.length > 1 ? `第${i + 1}試合` : '決勝');
  }));
  // 3位決定戦は決勝と同じ列の下側に置く
  const fx = x(rounds.length - 1);
  const ty = Math.min(H - boxH / 2 - 2, ys[rounds.length - 1][0] + H * 0.34);
  boxes += bracketMatch(bracket.third, fx, ty, COL, '3位決定戦');
  const tx = fx + COL + GAP;
  const awardW = W - tx;
  boxes += `<div class="award" style="left:${tx}px;top:${ys[rounds.length - 1][0]}px;width:${awardW}px">優勝${v.champion ? `<b data-fit>${name(v.champion.id)}</b>` : ''}</div>`;
  boxes += `<div class="award bronze" style="left:${tx}px;top:${ty}px;width:${awardW}px">3位${v.thirdPlace ? `<b data-fit>${name(v.thirdPlace.id)}</b>` : ''}</div>`;
  body.innerHTML = `<svg width="${W}" height="${H}">${paths[''].join('')}${paths.lit.join('')}${paths.live.join('')}</svg>${boxes}`;
  const curRound = v.current?.kind === 'final' ? rounds.findIndex(ids => ids.includes(v.current.id)) : -1;
  $('bk-labels').innerHTML = ['準々決勝', '準決勝', '決勝'].map((label, r) => `<span class="${r === curRound ? 'cur' : ''}" style="left:${x(r)}px">${label}</span>`).join('');
}

/* ---------- 画面: 優勝者発表 ---------- */

function championHTML() {
  const event = `${esc(v.edition)} ${esc(v.title)}`.trim();
  if (!v.champion) return `<div class="ch"><div class="ch-event" data-fit>${event}</div><p class="ch-wait">決勝のあとに優勝者を表示します</p></div>`;
  return `<div class="ch"><div class="ch-event" data-fit>${event}</div><div class="ch-label"><span>優勝</span></div><div class="ch-name" data-fit>${name(v.champion.id)}</div></div>`;
}

/* ---------- 組み立て・切り替え ---------- */

const cache = new WeakMap();
function setHTML(el, html) {
  if (cache.get(el) === html) return;
  cache.set(el, html);
  el.innerHTML = html;
}

function build() {
  stage.dataset.theme = v?.display.theme === 'light' ? 'light' : 'dark';
  if (!v) {
    setHTML($('screen-idle'), idleHTML());
    document.title = '表示画面';
  } else {
    document.title = `表示画面 | ${v.edition} ${v.title}`;
    setHTML($('screen-entries'), entriesHTML());
    setHTML($('screen-schedule'), frameHTML(prelimSec('予選 対戦表'), scheduleHTML()));
    setHTML($('screen-standings'), frameHTML(prelimSec('予選 順位表'), standingsHTML()));
    setHTML($('screen-bracket'), frameHTML({title: '決勝トーナメント', sub: !v.final && v.prelim.seeds ? '組み合わせ' : '', note: '予選を勝ち抜いた8台 ・ 3本勝負（2ラウンド先取）<br>3位決定戦は決勝の前に行います'}, bracketHTML()));
    setHTML($('screen-champion'), championHTML());
  }
  tickClock();
  applyScreen(true);
}

// 運営画面で選んだ画面。「自動」なら進み具合に合わせて選ぶ
function chosenScreen() {
  if (!v) return 'idle';
  const want = v.display.screen;
  if (want !== 'auto' && SCREENS.includes(want) && want !== 'idle') return want;
  if (v.phase === 'setup') return 'entries';
  if (v.phase === 'prelim') return v.display.rotate && Math.floor(Date.now() / ROTATE_MS) % 2 ? 'standings' : 'schedule';
  return v.champion ? 'champion' : 'bracket';
}

function applyScreen(force) {
  const screen = chosenScreen();
  if (!force && stage.dataset.screen === screen) return;
  stage.dataset.screen = screen;
  if (screen === 'bracket') renderBracket();
  fitText();
}

// 長い名前は、枠に収まるまで縮める。まず文字を横に細くし（72%まで。高さは変えないので読みやすい）、
// それでも入らなければ文字を小さくする（どうしても入らないときは、さらに細くして必ず全部見せる）
const SQUEEZE = 0.72;
const MIN_FONT = 12;

function fitText() {
  const screen = $(`screen-${stage.dataset.screen}`);
  if (!screen) return;
  screen.querySelectorAll('[data-fit]').forEach(el => fitOne(el));
  // トーナメント表の枠は縦に余裕があるので、1行だと小さくなりすぎる長い名前は2行にする
  screen.querySelectorAll('.bm .name').forEach(el => fitOne(el, el.parentElement.clientHeight - 4));
}

function fitOne(el, twoLineHeight = 0) {
  // 中身を1つの箱（.fit）に入れて、その箱を横に縮める
  let inner = el.firstElementChild;
  if (!inner || !inner.classList.contains('fit') || el.childNodes.length !== 1) {
    inner = document.createElement('span');
    inner.className = 'fit';
    inner.append(...el.childNodes);
    el.append(inner);
  }
  const reset = () => {
    el.style.fontSize = '';
    inner.classList.remove('two');
    inner.style.transform = '';
    inner.style.marginRight = '';
    inner.style.width = '';
  };
  reset();
  const cs = getComputedStyle(el);
  const base = parseFloat(cs.fontSize);
  const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 1;
  let width = inner.offsetWidth;
  if (room <= 0 || width <= room) return;
  const ratio = room / (width * SQUEEZE);
  const oneLine = ratio < 1 ? Math.max(MIN_FONT, Math.floor(base * ratio)) : base;
  if (twoLineHeight && oneLine < base * 0.75 && fitTwoLines(el, inner, room, twoLineHeight, base, oneLine)) return;
  if (oneLine < base) {
    el.style.fontSize = `${oneLine}px`;
    width = inner.offsetWidth;
  }
  const k = Math.min(1, room / width);
  if (k < 1) {
    inner.style.transform = `scaleX(${k})`;
    inner.style.marginRight = `${(k - 1) * width}px`; // 縮めたぶん幅も詰める（「…」で隠されないように）
  }
}

// 2行に折り返して（横も少しだけ細くして）、高さ maxHeight に収まるいちばん大きい文字にする。
// 1行のときより大きくできなければ false
const SQUEEZE_TWO = 0.85;
function fitTwoLines(el, inner, room, maxHeight, base, oneLine) {
  const wide = Math.floor(room / SQUEEZE_TWO);
  inner.classList.add('two');
  inner.style.width = `${wide}px`;
  inner.style.transform = `scaleX(${SQUEEZE_TWO})`;
  inner.style.marginRight = `${(SQUEEZE_TWO - 1) * wide}px`;
  for (let fs = base; fs > oneLine; fs--) {
    el.style.fontSize = `${fs}px`;
    if (inner.offsetHeight <= maxHeight && inner.scrollWidth <= wide + 1) return true;
  }
  el.style.fontSize = '';
  inner.classList.remove('two');
  Object.assign(inner.style, {width: '', transform: '', marginRight: ''});
  return false;
}

function tickClock() {
  const d = new Date();
  const text = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  document.querySelectorAll('[data-clock]').forEach(el => { el.textContent = text; });
}

function scale() {
  stage.style.setProperty('--s', Math.min(innerWidth / 1920, innerHeight / 1080));
  if (stage.dataset.screen === 'bracket') {
    // 作り直すと名前の縮め方が消えるので、縮め直す（全画面にしたときなど）
    renderBracket();
    fitText();
  }
}

/* ---------- 起動 ---------- */

let last = null; // いま表示している {rev, epoch}
subscribe({
  onState: doc => {
    // 古い知らせは使わない（サーバーを起動し直したときは epoch が変わるので、そのまま使う）
    if (last && doc.epoch === last.epoch && doc.rev < last.rev) return;
    last = doc;
    v = doc.state ? derive(doc.state) : null;
    build();
  },
  onStatus: status => { $('conn').hidden = status === 'online'; },
});

scale();
build();
addEventListener('resize', scale);
setInterval(() => {
  tickClock();
  applyScreen(false);
}, 1000);
// 文字の形（フォント）は、使う文字の分だけあとから届く。届いて幅が変わったら縮め直す
document.fonts?.ready.then(() => fitText());
document.fonts?.addEventListener?.('loadingdone', () => fitText());

// 全画面表示（F キー・ダブルクリック）
const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
addEventListener('keydown', e => { if (e.key === 'f' || e.key === 'F') toggleFullscreen(); });
addEventListener('dblclick', toggleFullscreen);
setTimeout(() => $('hint').classList.add('hide'), 6000);

// マウスを動かさなければカーソルを消す（開いた直後から数える）
let cursorTimer = null;
const showCursor = () => {
  document.body.classList.remove('hide-cursor');
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.add('hide-cursor'), 3000);
};
addEventListener('mousemove', showCursor);
showCursor();

// 表示中に画面が暗くならないようにする（対応しているブラウザのみ）
let wakeLock = null;
async function keepAwake() {
  try {
    if (navigator.wakeLock && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {
    // 対応していない・許可されない環境では何もしない
  }
}
document.addEventListener('visibilitychange', keepAwake);
keepAwake();
