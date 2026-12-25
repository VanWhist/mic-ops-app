/*
 * MIC スタッフ予定 — 画面
 *
 * データはすべて Apps Script（MIC-Staff-API）から読む。このファイルにはスタッフ名・トークンを書かない。
 * トークンは URL の # の後ろ（#t=...）で受け取る。# 以降はサーバーへ送られず、リファラにも載らない。
 *
 * 保存の約束：
 *   - タップした日は「保存待ち」として持ち、まとめて送る（1回ずつ順番に。追い越さない）
 *   - サーバーが ok:true を返した日だけ「保存済み」にする。失敗したら印を残したまま警告を出す
 */
(function () {
  'use strict';

  var CFG = window.MIC_OPS_CONFIG || {};
  var DEMO = !CFG.apiUrl;

  // 国民の祝日（Google カレンダー「日本の祝日」2026-10-02 確認）。土日と同じく赤で表示する
  // 2027-07 〜 2028-03 は v48 で追加（国民の祝日に関する法律の決まりから。春分・秋分は計算の日で、前の年の2月の官報で正式に決まる）
  var HOLIDAYS = {
    '2026-11-03': '文化の日', '2026-11-23': '勤労感謝の日',
    '2027-01-01': '元日', '2027-01-11': '成人の日', '2027-02-11': '建国記念の日',
    '2027-02-23': '天皇誕生日', '2027-03-21': '春分の日', '2027-03-22': '振替休日',
    '2027-04-29': '昭和の日', '2027-05-03': '憲法記念日', '2027-05-04': 'みどりの日', '2027-05-05': 'こどもの日',
    '2027-07-19': '海の日', '2027-08-11': '山の日', '2027-09-20': '敬老の日', '2027-09-23': '秋分の日',
    '2027-10-11': 'スポーツの日', '2027-11-03': '文化の日', '2027-11-23': '勤労感謝の日',
    '2028-01-01': '元日', '2028-01-10': '成人の日', '2028-02-11': '建国記念の日',
    '2028-02-23': '天皇誕生日', '2028-03-20': '春分の日'
  };
  var WD = ['日', '月', '火', '水', '木', '金', '土'];
  var ROLE_DEF = [
    { key: 'coaching', label: 'MICコーチング', short: 'コーチ', choices: ['積極的にやりたい', '可能', '希望しない'] },
    { key: 'lesson', label: '一般レッスン', short: 'レッスン', choices: ['積極的にやりたい', '可能', '希望しない'] },
    { key: 'escort', label: '大会引率', short: '引率', choices: ['可能', '条件付き', '難しい'] }
  ];
  var STATUS_CLASS = { '○': 's-o', '△': 's-t', '×': 's-x', '': 's-n' };
  var NOTE_MAX = 100;
  var BATCH_MAX = 200;

  var token = parseToken();
  var S = {
    me: null, staff: [], roles: {}, avail: {}, period: null,
    tab: 'mine', month: null, pen: '○', range: false, rangeStart: null,
    pending: {}, failed: {}, inflight: false, timer: null, error: null, lastSaved: null,
    noteDates: [], weekendOnly: true, selectedDay: null,
    events: {}, openEvent: null, evBusy: false, evMsg: null,
    uiReady: false, dead: false, bootAt: 0, fromCache: false, refreshing: false, stale: false,
    savedAt: {}, rolesSavedAt: 0, rolesDirty: false, deferRender: false, selKeep: {}
  };

  // ================================================================ 端末内キャッシュ（前回の内容をすぐ出す）
  //
  // 開いたらまず前回の内容を出し、裏で最新を取り直す。
  // ★ キーは「トークンのハッシュ＋版番号」。トークンそのものはキーにも値にも入れない。
  //   別の人の URL を同じ端末で開いても、前の人の内容は出ない（キーが違う）。
  // ★ 保存しておく形を変えたら CACHE_VER を上げる（古い形は読まれなくなる）。
  // ★ 保存に成功するたびに書き直す（開き直したときに、保存した日が消えて見えないように）。
  // ★ 最新を取れなかったら、前回の内容であることを必ず画面に出す。
  var CACHE_VER = 'v1';
  var cacheKey = null;

  function makeCacheKey() {
    try {
      if (!window.crypto || !window.crypto.subtle || !window.TextEncoder) return Promise.resolve(null);
      return window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)).then(function (buf) {
        var hex = Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        return 'micops_' + CACHE_VER + '_' + hex.slice(0, 32);
      }, function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }

  function loadCache() {
    if (!cacheKey) return null;
    try {
      var c = JSON.parse(localStorage.getItem(cacheKey));
      return c && c.boot && c.boot.me && Array.isArray(c.boot.staff) && c.boot.period ? c : null;
    } catch (e) { return null; }
  }

  function saveCache() {
    if (!cacheKey || !S.me || !S.bootAt || S.dead) return;
    var events = {};
    Object.keys(S.events).forEach(function (m) {
      var e = S.events[m];
      if (e && e.data && e.at) events[m] = { data: e.data, at: e.at };
    });
    var boot = S.family
      ? { me: S.meOrig, staff: [], athletes: S.athletes, myAthletes: S.myAthletes, athleteAvailability: S.avail, period: S.period }
      : { me: S.me, staff: S.staff, roles: S.roles, availability: S.avail, period: S.period, venues: S.venues, athletes: S.athletes, athleteAvailability: S.aAvail };
    var store = { savedAt: Date.now(), bootAt: S.bootAt, boot: boot, events: events };
    if (S.inEv) store.inEv = S.inEv;   // 「自分の予定」に出す合宿・大会（v13〜）
    // v34〜：家族の「練習会など」・家族のカレンダー・トークの未読も残し、開いた瞬間に前回の分を出す（裏で取り直す）
    if (S.family && S.upcoming && S.upcoming.data && S.upcoming.status === 'ok') store.upcoming = S.upcoming.data;
    if (S.family && S.calData) {
      var cal = {};
      Object.keys(S.calData).forEach(function (m) { var c = S.calData[m]; if (c && c.data && c.at) cal[m] = { data: c.data, at: c.at }; });
      store.cal = cal;
    }
    if (S.talkSum) store.talkSum = S.talkSum;
    try { localStorage.setItem(cacheKey, JSON.stringify(store)); }
    catch (e) { /* 容量不足などでも、キャッシュなしで動く */ }
  }

  function dropLocalCache() {
    if (!cacheKey) return;
    try { localStorage.removeItem(cacheKey); } catch (e) { /* なにもしない */ }
  }

  /** bootstrap の結果を画面の状態へ入れる。fetchStart 以降に保存した自分の日・役割は手元の値を残す */
  function applyBoot(r, fetchStart) {
    if (r.me && r.me.isFamily) return applyFamilyBoot(r, fetchStart);
    S.athletes = r.athletes || []; S.aAvail = r.athleteAvailability || {};
    var fresh = r.availability || {};
    var meId = r.me && r.me.staffId;
    if (fetchStart && meId && S.avail[meId]) {
      var oldMine = S.avail[meId];
      var newMine = fresh[meId] || (fresh[meId] = {});
      Object.keys(S.savedAt).forEach(function (d) {
        if (S.savedAt[d] < fetchStart) return;   // 取得より前の保存は、取得結果に入っている
        if (oldMine[d]) newMine[d] = oldMine[d]; else delete newMine[d];
      });
    }
    var roles = r.roles || {};
    if (fetchStart && meId && S.rolesSavedAt >= fetchStart && S.roles[meId]) roles[meId] = S.roles[meId];
    S.me = r.me; S.staff = r.staff; S.roles = roles; S.avail = fresh; S.period = r.period; S.venues = r.venues || [];
  }

  /**
   * 家族（v11〜）：選手を「人」として、スタッフ画面と同じ入力・一覧のしくみに載せる。
   *   S.staff ＝ 全選手（一覧の行）、S.avail ＝ 選手の○△×、S.me.staffId ＝ いま入力している選手（タブで切り替え）
   * ★ 書けるのは自分の家族の選手だけ（サーバーで判定）。保存待ちがある間は選手を切り替えない
   */
  function applyFamilyBoot(r, fetchStart) {
    var fresh = r.athleteAvailability || {};
    if (fetchStart && S.family) {
      // 取得中に保存した日は手元の値を残す（自分の家族の選手の分）
      (S.myAthletes || []).forEach(function (id) {
        var oldM = S.avail[id];
        if (!oldM) return;
        var newM = fresh[id] || (fresh[id] = {});
        Object.keys(S.savedAt).forEach(function (d) {
          if (S.savedAt[d] < fetchStart) return;
          if (oldM[d]) newM[d] = oldM[d]; else delete newM[d];
        });
      });
    }
    S.family = true;
    S.meOrig = r.me;
    S.athletes = r.athletes || [];
    S.myAthletes = (r.myAthletes || []).filter(function (id) { return S.athletes.some(function (a) { return a.athleteId === id; }); });
    if (S.myAthletes.indexOf(S.curAthlete) < 0) S.curAthlete = S.myAthletes[0] || null;
    S.staff = S.athletes.map(function (a) { return { staffId: a.athleteId, name: a.name, familyId: a.familyId }; });
    S.avail = fresh; S.roles = {}; S.venues = []; S.period = r.period;
    S.me = Object.assign({}, r.me, { staffId: S.curAthlete });
  }

  /** 家族：入力する選手を切り替える（保存待ちがあれば先に保存する） */
  function switchAthlete(id) {
    if (id === S.curAthlete) return;
    if (S.inflight || pendingCount()) {
      // 保存の送信中・保存待ちがある：終わったら切り替える（v50〜。前は送信中に押すと切り替わらなかった）
      S.wantAthlete = id;
      if (!S.inflight) flush();
      return;
    }
    S.wantAthlete = null;
    S.curAthlete = id;
    S.me.staffId = id;
    S.noteDates = [];
    S.rangeStart = null;
    renderAll();
  }

  /** 入力中（文字入力・プルダウン）は描き直さず、終わってから描く */
  function renderSafe() {
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.type !== 'checkbox' && el.type !== 'radio') { S.deferRender = true; renderAsOf(); return; }
    S.deferRender = false;
    renderAll();
  }

  function clock(ms) {
    var d = new Date(ms), now = new Date();
    var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    return d.toDateString() === now.toDateString() ? hm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }

  function renderAsOf() {
    var el = byId('asOf');
    if (!S.bootAt) { el.textContent = ''; return; }
    el.textContent = clock(S.bootAt) + '時点' + (S.refreshing ? '・最新を確認中…' : '');
    var b = byId('staleBanner');
    b.hidden = !S.stale;
    if (S.stale) byId('staleText').textContent = '最新を取得できませんでした。前回開いたときの内容です（' + clock(S.bootAt) + '時点）';
  }

  // ================================================================ 通信

  // 404・5xx・通信の途切れのときに1回だけ自動で送り直す操作（v36〜・城さん 2026-10-17）。
  // ★ 404 は Google 側の転送（サーバーの処理のあと）で出ることがあるので、送り直しても結果が同じになる操作だけ：
  //   読むだけの操作と、同じ内容で上書きする保存（○△×・役割・ピン）。トークの書き込み・Haiku君・反映などは送り直さない
  var API_RETRY = {
    bootstrap: 1, events: 1, upcoming: 1, inputEvents: 1, talkSummary: 1, talkGet: 1, calStatus: 1, calShares: 1, calShareList: 1,
    staffList: 1, familyList: 1, deaconList: 1, lodgingList: 1, aiSuggestions: 1, planRequestsList: 1,
    saveDays: 1, saveRoles: 1, talkPin: 1
  };
  var API_RETRY_MS = 800;

  function apiRaw(action, body, timeoutMs, retried) {
    var payload = Object.assign({ action: action, token: token }, body || {});
    if (DEMO) return window.MicDemo.call(payload);
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs || 30000);
    return fetch(CFG.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // プリフライトを起こさない
      body: JSON.stringify(payload),
      cache: 'no-store',
      redirect: 'follow',
      signal: ctrl.signal
    }).then(function (res) {
      if (!res.ok) {
        var err = new Error('サーバーが応答しませんでした（' + res.status + '）');
        err.retry = res.status === 404 || res.status >= 500;
        throw err;
      }
      return res.json().catch(function () { throw new Error('サーバーの応答を読めませんでした'); });
    }, function (e) {
      var err = new Error(e && e.name === 'AbortError' ? '時間内に応答がありませんでした' : '通信できませんでした。電波の状態を確認してください');
      if (e && e.name === 'AbortError') err.code = 'timeout';
      else err.retry = true;
      throw err;
    }).then(function (data) {
      if (!data || data.ok !== true) {
        var err = new Error((data && data.message) || 'うまくいきませんでした');
        err.code = data && data.error;
        throw err;
      }
      return data;
    }).finally(function () { clearTimeout(timer); }).catch(function (err) {
      if (!err.retry) throw err;
      if (!retried && API_RETRY[action]) {
        return new Promise(function (ok) { setTimeout(ok, API_RETRY_MS); }).then(function () { return apiRaw(action, body, timeoutMs, true); });
      }
      // 送り直さない保存：サーバーでは保存できている場合がある（二重にしないため自動では送らない）
      if (!API_RETRY[action] && action !== 'aiAsk') err.message += '。保存できているかもしれないので、画面を読み直して確かめてから、必要ならもう一度押してください';
      throw err;
    });
  }

  // ================================================================ ボタンの「保存中…」表示（v38〜・城さん 2026-10-21）
  //
  // ★ サーバーに書く操作（読むだけの操作と○△×の保存を除く）は、直前に押したボタンを
  //   押した直後：「保存中…」「送信中…」など動作に合った言葉にして押せなくする（二重に押せない）
  //   成功：ボタンの横に「✓ 保存しました」などを2.5秒出して元に戻す
  //   失敗：何が起きたかと次にどうするかを出し、押せる状態に戻す（v36 の「読み直して確かめて」の案内はそのまま）
  // ★ 処理のあとで画面を描き直しても、同じボタン（属性と置き場所が同じもの）を見つけて表示を保つ
  // ★ ボタンのすぐ横にもともと結果の欄（role="status"）があるものは、その欄を生かして横には出さない
  // ★ ○△×のタップは止めない（マスに小さく「…」→「✓」。上の「保存中…／保存しました」もそのまま）
  var BTN_READ = {
    bootstrap: 1, events: 1, upcoming: 1, inputEvents: 1, talkSummary: 1, talkGet: 1, calStatus: 1, calShares: 1, calShareList: 1,
    staffList: 1, familyList: 1, deaconList: 1, lodgingList: 1, aiSuggestions: 1, saveDays: 1, planRequestsList: 1
  };
  var BTN_WORDS = {
    talkPin: ['…', null], talkSummarize: ['まとめ中…', null], aiAsk: ['送信中…', null], aiSuggestionRead: ['変更中…', null],
    aiApply: ['反映中…', '反映しました'], calSync: ['反映中…', null], setAnswerOpenMany: ['受付を始めています…', '受付を始めました'],
    familyUrl: ['表示中…', null], staffUrl: ['表示中…', null],
    reissueToken: ['再発行中…', '再発行しました'], reissueAdmin: ['再発行中…', '再発行しました'], familyReissue: ['再発行中…', '再発行しました'],
    calShareAdd: ['共有中…', '共有しました'], calShareRemove: ['解除中…', '外しました'],
    setActive: ['変更中…', '変更しました'], familySetActive: ['変更中…', '変更しました'], athleteSetActive: ['変更中…', '変更しました'],
    setReplaced: ['変更中…', '変更しました'], deaconConfirm: ['確定中…', '確定しました'],
    saveAppEventsBulk: ['作成中…', '作りました'],   // まとめて登録（v41〜）
    confirmAppEvents: ['確定中…', '確定しました'],   // 下書きをまとめて確定（v43〜）
    planRequestsApply: ['処理中…', null],   // Coworkからの依頼（v44〜。結果は一覧の上に出す）
    colorCheck: ['読み込み中…', null]   // 色の確認（保存ではない。v50〜）
  };
  var BTN_OK_MS = 2500, BTN_NG_MS = 10000;
  var btnPressed = null, btnBusy = [], btnFlash = [], btnApplying = false;

  function btnWords(action, body) {
    if (action === 'importCalendarJoins') return body && body.apply ? ['取り込み中…', '取り込みました'] : ['照合中…', null];
    if (action === 'talkPost') return body && body.kind === 'haiku' ? ['載せています…', '載せました'] : ['送信中…', '送りました'];
    if (action === 'aiApply' && body && body.status) return ['作成中…', null];   // 予定の作成案（v57〜）：結果はカードに出す（一部だけ作れたときに「反映しました」と出さない）
    if (BTN_WORDS[action]) return BTN_WORDS[action];
    if (/Delete|Remove/.test(action)) return ['削除中…', '削除しました'];
    return ['保存中…', '保存しました'];
  }

  function btnFailText(e) {
    var m = String(e && e.message || 'うまくいきませんでした');
    if (/読み直して/.test(m)) return '⚠ ' + m;   // v36：二重になりうる操作の案内
    if (e && e.code === 'timeout') return '⚠ ' + m + '。保存できているかもしれないので、画面を読み直して確かめてから、必要ならもう一度押してください';
    if (e && (e.code === 'bad_request' || e.code === 'forbidden' || e.code === 'not_found')) return '⚠ ' + m;
    return '⚠ ' + m + (/[。！）)]$/.test(m) ? '' : '。') + 'もう一度押してください';
  }

  /** ボタンの見分け方：属性（data-*・id・name）と、いちばん近い置き場所（data-key か id を持つ親） */
  function btnKey(b) {
    var parts = [b.id || '', b.name || '', b.type || ''], named = !!(b.id || b.name);
    Array.prototype.forEach.call(b.attributes, function (a) { if (/^data-/.test(a.name) && !/^data-btn-/.test(a.name)) { parts.push(a.name + '=' + a.value); named = true; } });
    var host = b.parentElement && b.parentElement.closest('[data-key],[id]');
    if (host) parts.push('@' + (host.getAttribute('data-key') || '') + '#' + (host.id || ''));
    if (!named) { var o = b.getAttribute('data-btn-orig'); parts.push('t=' + (o != null ? o.replace(/<[^>]*>/g, '') : b.textContent)); }   // 属性のないボタンは（元の）文字で
    return parts.join('|');
  }
  function btnFind(key) {
    return Array.prototype.filter.call(document.querySelectorAll('button'), function (b) { return b.isConnected && btnKey(b) === key; });
  }

  /** 押している途中・結果の表示を、いまの画面のボタンに付け直す（描き直されても消えないように） */
  function btnApply() {
    if (btnApplying) return;
    btnApplying = true;
    try {
      var now = Date.now();
      btnFlash = btnFlash.filter(function (f) { return f.until > now; });
      btnBusy.forEach(function (x) {
        btnFind(x.key).forEach(function (b) {
          // ボタン本来の disabled には触らない（画面の処理が自分で切り替えるため）。押せないのは aria-disabled とクリックの止めで
          if (b.getAttribute('data-btn-orig') == null) b.setAttribute('data-btn-orig', b.innerHTML);
          if (b.textContent !== x.label) b.textContent = x.label;
          if (!b.classList.contains('btn-busy')) { b.classList.add('btn-busy'); b.setAttribute('aria-busy', 'true'); b.setAttribute('aria-disabled', 'true'); }
        });
      });
      var keep = [];
      btnFlash.forEach(function (f) {
        btnFind(f.key).forEach(function (b) {
          var at = btnFlashAnchor(b), nx = at.nextElementSibling;
          if (nx && nx.classList.contains('btn-flash') && nx.getAttribute('data-for') === f.key) {
            if (nx.textContent !== f.text) nx.textContent = f.text;
            if (!nx.classList.contains(f.kind)) nx.className = 'btn-flash ' + f.kind + (at !== b ? ' row' : '');
            keep.push(nx);
            return;
          }
          var sp = document.createElement(at !== b ? 'div' : 'span');
          sp.className = 'btn-flash ' + f.kind + (at !== b ? ' row' : '');
          sp.setAttribute('data-for', f.key);
          sp.setAttribute('role', f.kind === 'ng' ? 'alert' : 'status');
          sp.textContent = f.text;
          at.insertAdjacentElement('afterend', sp);
          keep.push(sp);
        });
      });
      document.querySelectorAll('.btn-flash').forEach(function (el) { if (keep.indexOf(el) < 0) el.remove(); });
    } finally {
      btnApplying = false;
    }
  }

  /** 結果を出す場所：ボタンが横並び（flex・grid）の行の中なら、その行のすぐ下（ボタンをつぶさないように） */
  function btnFlashAnchor(b) {
    var p = b.parentElement;
    return p && p !== document.body && /flex|grid/.test(getComputedStyle(p).display) ? p : b;
  }

  /** ボタンのすぐ横（同じ親の中）に、もともとの結果の欄があるか */
  function btnHasNearStatus(b) {
    var p = b.parentElement;
    if (!p) return false;
    return Array.prototype.some.call(p.querySelectorAll('[role="status"]:not(.btn-flash), .roles-msg'), function (el) { return el !== b && el.textContent.trim(); });
  }

  function btnDone(entry, ok, text) {
    btnBusy = btnBusy.filter(function (x) { return x !== entry; });
    var bs = btnFind(entry.key);
    bs.forEach(function (b) {
      var orig = b.getAttribute('data-btn-orig');
      if (orig != null) {
        if (b.textContent === entry.label) b.innerHTML = orig;   // 描き直されていなければ元の文字に
        b.removeAttribute('data-btn-orig');
      }
      if (b.classList.contains('btn-busy')) { b.classList.remove('btn-busy'); b.removeAttribute('aria-busy'); b.removeAttribute('aria-disabled'); }
    });
    var near = bs.some(btnHasNearStatus);
    if (text && bs.length && !near) {
      btnFlash = btnFlash.filter(function (f) { return f.key !== entry.key; });
      var f = { key: entry.key, kind: ok ? 'ok' : 'ng', text: text, until: Date.now() + (ok ? BTN_OK_MS : BTN_NG_MS) };
      btnFlash.push(f);
      setTimeout(btnApply, (ok ? BTN_OK_MS : BTN_NG_MS) + 50);
    }
    btnApply();
  }

  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!b) return;
    var k = btnKey(b);
    if (btnBusy.some(function (x) { return x.key === k; })) { e.preventDefault(); e.stopImmediatePropagation(); return; }   // 二重に押せない
    btnFlash = btnFlash.filter(function (f) { return f.key !== k; });   // 押し直したら前の結果は消す
    btnPressed = { key: k };
    setTimeout(function () { btnPressed = null; }, 0);   // 押したときの処理（確認の画面を含む）の間だけ
  }, true);
  document.addEventListener('toggle', function (e) {   // 宿泊の変更記録（v59〜・管理者）：開いたら読む
    var d = e.target;
    if (!d || !d.getAttribute || d.getAttribute('data-lglog') == null) return;
    var key = d.getAttribute('data-lglog');
    S.lgLogOpen = S.lgLogOpen || {};
    if (!!S.lgLogOpen[key] === d.open) return;   // 描き直しで同じ状態のとき
    S.lgLogOpen[key] = d.open;
    if (d.open) lgLogLoad(key);
  }, true);
  // Haiku君の丸いボタン（v58〜 レビュー対応）：下のボタン・入力欄に重ならないようにする。
  //   ふだんの位置から少しずつ上（画面の高さの半分くらいまで）へ、下に押せる物が無い位置を選ぶ。
  //   どこも重なるときは、ふだんの位置のまま（隠すと、どこから聞けばよいか分からなくなるため）
  var FAB_STEP = 70;
  function fabCovers(fab) {
    var r = fab.getBoundingClientRect(), hit = false;
    fab.style.visibility = 'hidden';   // 下にあるものを調べる間だけ
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2, rad = r.width / 2 - 1;   // 丸の中心と、丸のふち（8か所）
    var pts = [[cx, cy]];
    for (var a = 0; a < 8; a++) pts.push([cx + rad * Math.cos(a * Math.PI / 4), cy + rad * Math.sin(a * Math.PI / 4)]);
    for (var i = 0; i < pts.length && !hit; i++) {
      var el = document.elementFromPoint(pts[i][0], pts[i][1]);
      if (el && el.closest && el.closest('button, a, input, select, textarea, label, summary, [role="radio"]')) hit = true;
    }
    fab.style.visibility = '';
    return hit;
  }
  function fabTuck() {
    var fab = byId('aiFab');
    if (!fab || fab.hidden) return;
    var panel = byId('aiPanel');
    fab.style.transition = 'none';   // 動いている途中の位置で測らないように、測る間だけ動きを止める
    fab.style.bottom = '';
    var chosen = '';
    if (!(panel && !panel.hidden)) {
      var base = parseFloat(getComputedStyle(fab).bottom) || 16;
      var maxLift = Math.max(0, window.innerHeight * 0.55 - base);
      for (var k = 0; k * FAB_STEP <= maxLift; k++) {
        fab.style.bottom = k ? (base + k * FAB_STEP) + 'px' : '';
        if (!fabCovers(fab)) { chosen = fab.style.bottom; break; }
      }
      // どこも重なるときは、ふだんの位置のまま（chosen は空）
    }
    fab.style.bottom = chosen;
    void fab.offsetWidth;   // 形を確定してから動きを戻す（ちらつかない）
    fab.style.transition = '';
  }
  var fabTuckQueued = false;
  function fabTuckSoon() { if (fabTuckQueued) return; fabTuckQueued = true; (window.requestAnimationFrame || setTimeout)(function () { fabTuckQueued = false; fabTuck(); }); }
  window.addEventListener('scroll', fabTuckSoon, { passive: true });
  window.addEventListener('resize', fabTuckSoon);
  setInterval(fabTuckSoon, 1000);   // 文字や画像の読み込みで位置がずれたときも（調べるのは9点だけで軽い）
  if (window.MutationObserver) new MutationObserver(fabTuckSoon).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open'] });   // 丸いボタンを出したとき・欄を開いたときも
  document.addEventListener('click', function (e) {   // 宿泊の設定の2つの切り替え（v61〜）：計画の編集・予定と担当の［宿泊を設定］
    var b = e.target && e.target.closest ? e.target.closest('[data-lgseg]') : null;
    if (!b || b.disabled) return;
    var inPlan = !!b.closest('#tab-plan');
    var ed = inPlan ? S.plan && S.plan.ed : S.evLg;
    if (!ed) return;
    var rer = inPlan ? renderPlanEditor : renderEvents;
    // 打ちかけの仮の単価・締切（change で入る）を先に確定させる（iOS Safari ではボタンを押しても change が来ないことがある。レビュー対応）
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    var f = b.getAttribute('data-lgseg');
    lodgingEdChange(ed, { dataset: { lgp: f }, checked: b.getAttribute('data-v') === '1', type: 'checkbox', value: '' }, rer);
    if (f !== 'on') rer();   // 「宿泊の出欠を聞く」は lodgingEdChange が描き直す（二重に描かない）
  });
  document.addEventListener('click', function (e) {   // 宿泊のお知らせ（v58〜）：押すとその予定の宿泊の欄へ
    var b = e.target && e.target.closest ? e.target.closest('[data-lgjump]') : null;
    if (b) lgJump(b.getAttribute('data-lgjump'), b.getAttribute('data-jumpto'));
  });
  if (window.MutationObserver) {
    new MutationObserver(function () {
      if (btnApplying || (!btnBusy.length && !btnFlash.length)) return;
      Promise.resolve().then(btnApply);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  /** サーバーを呼ぶ。書く操作なら、押したボタンに「保存中…」→「保存しました」を出す（v38〜） */
  function api(action, body, timeoutMs) {
    var bind = btnPressed && !BTN_READ[action] ? btnPressed : null;
    var p = apiRaw(action, body, timeoutMs);
    if (!bind) return p;
    btnPressed = null;
    var words = btnWords(action, body);
    var entry = { key: bind.key, label: words[0] };
    btnBusy.push(entry);
    btnApply();
    p.then(function () { setTimeout(function () { btnDone(entry, true, words[1] ? '✓ ' + words[1] : ''); }, 0); },
      function (e) { setTimeout(function () { btnDone(entry, false, btnFailText(e)); }, 0); });
    return p;
  }

  function parseToken() {
    var m = /(?:^|[#&])t=([^&]+)/.exec(location.hash || '');
    return m ? decodeURIComponent(m[1]) : '';
  }

  // ================================================================ 日付

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
  function parts(date) { return date.split('-').map(Number); }
  function weekday(date) { var p = parts(date); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
  function isOff(date) { var w = weekday(date); return w === 0 || w === 6 || !!HOLIDAYS[date]; }
  function daysOf(ym) {
    var y = +ym.slice(0, 4), m = +ym.slice(5, 7);
    var n = new Date(Date.UTC(y, m, 0)).getUTCDate();
    var out = [];
    for (var d = 1; d <= n; d++) out.push(ymd(y, m, d));
    return out;
  }
  function monthsOf(period) {
    var out = [], y = +period.start.slice(0, 4), m = +period.start.slice(5, 7);
    for (var i = 0; i < 24; i++) {
      var ym = y + '-' + pad(m);
      if (ym > period.end) break;
      out.push(ym);
      if (++m > 12) { m = 1; y++; }
    }
    return out;
  }
  function between(a, b) {
    if (a > b) { var t = a; a = b; b = t; }
    var out = [], p = parts(a), d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    for (var i = 0; i < 200; i++) {
      var s = ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
      if (s > b) break;
      out.push(s);
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return out;
  }
  function todayJst() {
    var j = new Date(Date.now() + 9 * 3600 * 1000);
    return ymd(j.getUTCFullYear(), j.getUTCMonth() + 1, j.getUTCDate());
  }
  function md(date) { var p = parts(date); return p[1] + '/' + p[2]; }
  function longDate(date) { var p = parts(date); return p[1] + '月' + p[2] + '日（' + WD[weekday(date)] + (HOLIDAYS[date] ? '・祝' : '') + '）'; }
  /** 入力・表示できる期間か。終わりはサーバーの settings（calendar_end）から来る endDate（v23〜。古いサーバーは月だけ） */
  function inPeriod(date) { var ym = date.slice(0, 7); return ym >= S.period.start && ym <= S.period.end && (!S.period.endDate || date <= S.period.endDate); }
  function periodLastDay() { return S.period.endDate || daysOf(S.period.end).slice(-1)[0]; }

  // ================================================================ 状態

  function cleanNote(s) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, NOTE_MAX);
  }

  /** 画面に出す値：保存待ちがあればそれ、なければ保存済み */
  function valueOf(staffId, date) {
    if (staffId === S.me.staffId && S.pending.hasOwnProperty(date)) return S.pending[date];
    var m = S.avail[staffId];
    return (m && m[date]) || { s: '', n: '' };
  }

  function setPending(date, s, n) {
    S.pending[date] = { s: s, n: s === '△' ? cleanNote(n) : '' };
    S.flushLoop = 0;   // 新しい入力は待たせない（v48〜）
  }

  function pendingCount() { return Object.keys(S.pending).length; }

  // 古い応答を捨てる（v49〜）：読み込みを出したあとに、同じ場所へ保存の結果を入れたら、その読み込みの応答は古いので使わない。
  //   場所の名前：'up'（家族の練習会など）・'ev:2026-11'（予定の月）・'talk'（開いているトーク）・'talksum'（トークの一覧）
  function reqTick() { S.tickN = (S.tickN || 0) + 1; return S.tickN; }
  function markApplied(k) { S.appliedAt = S.appliedAt || {}; S.appliedAt[k] = reqTick(); }
  function staleSince(k, t0) { return ((S.appliedAt || {})[k] || 0) > t0; }
  /** 保存の結果（その月の予定）を入れる。読み込み中の古い応答に上書きされないよう印を付ける */
  function setEvents(month, r) { S.events[month] = { status: 'ok', data: r, at: Date.now() }; markApplied('ev:' + month); }
  function setUpcoming(r) { S.upcoming = { status: 'ok', data: r }; markApplied('up'); }
  /** 予定の「月」（保存の宛先）：期間内の最初の日の月。期間内の日が無い予定は最初の日の月（v49〜） */
  function evMonthOf(ev) { var d = ev.dates.filter(inPeriod)[0] || ev.dates[0] || ''; return d.slice(0, 7); }

  var FLUSH_LOOP_MAX = 6;   // ○△×の送り直し：続けて減らないときの上限（間隔は 0.5→1→2→4→8→16秒）
  function scheduleFlush(delay) {
    clearTimeout(S.timer);
    S.timer = setTimeout(flush, delay == null ? 400 : delay);
    renderSaveState();
  }

  function flush() {
    if (S.inflight || pendingCount() === 0) return Promise.resolve();
    var dates = Object.keys(S.pending).sort().slice(0, BATCH_MAX);
    var days = dates.map(function (d) { return { date: d, status: S.pending[d].s, note: S.pending[d].n }; });
    var before = pendingCount();
    S.inflight = true;
    S.error = null;
    renderSaveState();
    // 家族は選手を指定する（「兄弟にも同じ印」なら兄弟全員）。スタッフは本人の分（サーバーがトークンで決める）
    var payload = S.family ? { days: days, athleteIds: S.sibAll ? S.myAthletes.slice() : [S.me.staffId] } : { days: days };
    return api('saveDays', payload).then(function (r) {
      var ids = r.athleteIds || [S.me.staffId];
      r.saved.forEach(function (x) {
        ids.forEach(function (id) {
          var m = S.avail[id] || (S.avail[id] = {});
          if (x.status) m[x.date] = { s: x.status, n: x.note || '' }; else delete m[x.date];
        });
        S.savedAt[x.date] = Date.now();
        var p = S.pending[x.date];
        if (p && p.s === x.status && p.n === (x.note || '')) delete S.pending[x.date];   // 送信中に変えた日は残す
        delete S.failed[x.date];
      });
      S.lastSaved = new Date();
      saveCache();
      setTimeout(function () { if (!S.dead && S.uiReady) renderSafe(); }, BTN_OK_MS + 100);   // マスの「✓」を消す
    }, function (e) {
      days.forEach(function (d) { S.failed[d.date] = true; });
      S.error = e.message;
    }).then(null, function (e) {
      // 成功のあとの処理が失敗しても「保存中」のまま残さない（v48〜）
      days.forEach(function (d) { S.failed[d.date] = true; });
      S.error = (e && e.message) || '保存の結果を確かめられませんでした';
    }).then(function () {
      S.inflight = false;
      try { renderAll(); renderTabsBadge(); } catch (e2) { if (window.console) console.error(e2); }   // ○を付けた日の受付中の予定が「参加しますか？」に増える
      if (!pendingCount()) {
        S.flushLoop = 0;
        if (S.wantAthlete) { var want = S.wantAthlete; S.wantAthlete = null; switchAthlete(want); }   // 送信中に押された選手タブ（v50〜）
        return;
      }
      if (S.error) { S.wantAthlete = null; return; }
      // 送り直し：減っていれば（件数が多いときの続き）すぐ。減らないときは間隔を伸ばし、FLUSH_LOOP_MAX 回で止める（v48〜）
      if (pendingCount() < before) S.flushLoop = 0; else S.flushLoop = (S.flushLoop || 0) + 1;
      if (S.flushLoop > FLUSH_LOOP_MAX) {
        S.flushLoop = 0;
        Object.keys(S.pending).forEach(function (d) { S.failed[d] = true; });
        S.error = '保存できていない日があります。もう一度お試しください';
        try { renderAll(); } catch (e3) { if (window.console) console.error(e3); }
        return;
      }
      scheduleFlush(S.flushLoop ? Math.min(30000, 500 * Math.pow(2, S.flushLoop - 1)) : 0);
    });
  }

  // ================================================================ 起動

  // ---------------------------------------------------------------- 画面の版（v25.1〜）
  // ★ リリースのたびに APP_VERSION と version.json・index.html の ?v= をそろえて上げる。
  //   開いたとき・画面に戻ったとき（5分に1回まで）に version.json を読み、違えば「新しい版の画面があります［再読み込み］」を出す
  var APP_VERSION = '20261225a';
  var versionCheckedAt = 0;
  function checkVersion() {
    if (DEMO || Date.now() - versionCheckedAt < 300000) return;
    versionCheckedAt = Date.now();
    fetch('version.json?t=' + Date.now(), { cache: 'no-store' }).then(function (res) { return res.ok ? res.json() : null; }).then(function (v) {
      if (v && v.version && v.version !== APP_VERSION) byId('updateBanner').hidden = false;
    }, function () { /* 読めなくても何もしない */ });
  }

  function start() {
    if (DEMO) show('demoBanner');
    byId('updateReload').addEventListener('click', function () { location.reload(); });
    checkVersion();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) checkVersion(); });
    if (!token) return fatal('URLが正しくありません。管理者から届いたURLをそのまま開いてください。');
    window.addEventListener('beforeunload', function (ev) {
      if (pendingCount() || S.inflight) { ev.preventDefault(); ev.returnValue = ''; }
    });
    byId('retryBtn').addEventListener('click', function () { S.error = null; flush(); });
    byId('staleRetry').addEventListener('click', function () { refreshBoot(); if (S.tab === 'events') loadEvents(S.month, true); });
    document.addEventListener('focusout', function () {
      setTimeout(function () { if (S.deferRender) renderSafe(); }, 0);
    });

    makeCacheKey().then(function (k) {
      cacheKey = k;
      var c = loadCache();
      if (c) {
        // 前回の内容をすぐ出す（管理者は予定も前回の分を出し、bootstrap と並行で取り直す）
        applyBoot(c.boot);
        S.bootAt = c.bootAt; S.fromCache = true;
        Object.keys(c.events || {}).forEach(function (m) { S.events[m] = { status: 'cached', data: c.events[m].data, at: c.events[m].at }; });
        if (c.inEv && typeof c.inEv === 'object') S.inEv = c.inEv;
        if (S.family && c.upcoming && Array.isArray(c.upcoming.events)) S.upcoming = { status: 'cached', data: c.upcoming };
        if (S.family && c.cal && typeof c.cal === 'object') {
          S.calData = {};
          Object.keys(c.cal).forEach(function (m) { S.calData[m] = { status: 'cached', data: c.cal[m].data, at: c.cal[m].at }; });
        }
        if (c.talkSum && typeof c.talkSum === 'object') S.talkSum = c.talkSum;
        initUI();
        window.__micopsCacheShownAt = performance.now();   // 計測用
      }
      refreshBoot();
    });
  }

  /** 画面の部品を一度だけ組み立てる（キャッシュ・最新のどちらが先に来ても1回） */
  function initUI() {
    if (S.uiReady) return;
    S.uiReady = true;
    var t = todayJst().slice(0, 7);
    var months = monthsOf(S.period);
    S.month = months.indexOf(t) >= 0 ? t : months[0];
    S.tab = S.me.isAdmin ? 'events' : 'mine';
    hide('loading');
    byId('who').textContent = S.me.isAdmin ? '管理者' : S.family ? S.me.name : S.me.name + 'さん';
    if (S.family) setupFamilyUI();
    setupTabs();
    setupMine();
    setupAll();
    setupRoles();
    setupEvents();
    setupPlan();
    setupStaffAdmin();
    setupFamilyAdmin();
    setupLodgingAdmin();
    setupAi();
    setupCalSync();
    setupBulkOpen();
    setupTalk();
    setupCalTab();
    renderAll();
    loadTalkSummary();   // トークの未読（タブ・予定カードのバッジ）
    if (S.tab === 'events' || S.family) loadEvents(S.month);   // 家族は「参加しますか？」の件数をタブに出すため最初に読む
  }

  function refreshBoot() {
    var t0 = Date.now();
    S.refreshing = true;
    renderAsOf();
    return api('bootstrap').then(function (r) {
      applyBoot(r, t0);
      S.bootAt = Date.now(); S.fromCache = false; S.stale = false;
      saveCache();
      if (!S.uiReady) initUI();
      else { if (!S.rolesDirty) fillRolesForm(); renderSafe(); }
    }, function (e) {
      if (e.code === 'auth') {
        // URL が無効化・再発行された。前回の内容も消して、何も出さない
        dropLocalCache();
        S.dead = true;
        ['tabs', 'tab-mine', 'tab-all', 'tab-plan', 'tab-events', 'tab-roles', 'tab-staff', 'aiFab', 'aiPanel', 'staleBanner', 'errorBanner'].forEach(hide);
        document.body.classList.remove('has-ai');
        byId('asOf').textContent = '';
        return fatal('このURLは使えません。管理者に新しいURLをもらってください。');
      }
      if (S.uiReady) { S.stale = true; return; }
      fatal('読み込めませんでした：' + e.message + '（時間をおいて開き直してください）');
    }).then(function () {
      S.refreshing = false;
      if (!S.dead) renderAsOf();
    });
  }

  function fatal(msg) {
    hide('loading');
    S.dead = S.dead || !S.uiReady;
    var el = byId('fatal');
    el.textContent = msg;
    el.hidden = false;
    applyAppName();   // 使えないURLなら中立の名前に戻す
  }

  // ================================================================ 家族の画面（v11〜）

  function setupFamilyUI() {
    // タブ：入力・みんなの予定・練習会など（役割・スタッフ管理は出さない。AIは右下のボタン・v18〜）
    var label = { mine: '行ける日を入力', all: 'みんなの予定', events: '練習会など' };   // v54〜：「予定を入力」→「行ける日を入力」（○△×は参加の申し込みではない）
    byId('penNote').hidden = false;   // ペンの近くに「これだけでは参加の申し込みになりません」（v54〜）
    document.querySelectorAll('.tab').forEach(function (b) {
      if (label[b.dataset.tab]) b.textContent = label[b.dataset.tab];
    });
    // ペンの言葉：○△×は空き状況（参加の申し込みではない）。「行ける／未定／行けない」（城さん確定 2026-10-11）
    var penLabel = { '○': '行ける', '△': '未定', '×': '行けない' };
    document.querySelectorAll('.pen').forEach(function (b) {
      if (penLabel[b.dataset.pen]) b.innerHTML = '<b>' + b.dataset.pen + '</b>' + penLabel[b.dataset.pen];
    });
    byId('noteWarn').innerHTML = '備考は<strong>全員（ほかの家族・スタッフ）に見えます</strong>。個人的な事情は書かず、「午後のみ」「10時から」のように書いてください。';
    byId('athTabs').addEventListener('click', function (e) {
      var b = e.target.closest('[data-ath]');
      if (b) switchAthlete(b.dataset.ath);
    });
    byId('sibAll').addEventListener('change', function (e) { S.sibAll = e.target.checked; renderMine(); });
    setupCalShare();   // カレンダーの共有（v29〜）
    document.querySelector('#tab-events .hint').textContent = 'これからの練習会・合宿・大会です。参加の受付中の予定は、選手ごと・日ごとに参加の仕方を選んで［この内容で保存］を押してください。';
    document.querySelector('#tab-events .month-nav').hidden = true;   // 月ごとではなく、これからの予定をまとめて出す
    // 参加の申し込みの欄は「練習会など」（#evList）と「行ける日を入力」の上（#famAsk・v54〜）の2か所。同じ部品・同じ下書き
    ['evList', 'famAsk'].forEach(function (boxId) {
    byId(boxId).addEventListener('click', function (e) {
      var b = e.target.closest('[data-ad]');
      if (!b || b.disabled || S.ansBusy) return;
      answerClick(b);
    });
    // 日ごとの備考（v16〜）：打つたびに下書きへ。描き直さず（入力中の文字を消さないように）「まだ保存していません」だけ出し入れする
    byId(boxId).addEventListener('input', function (e) {
      var t = e.target;
      if (!t.dataset || !t.dataset.adn) return;
      var dr = draftOf(t.dataset.key, t.dataset.id);
      var v = dr[t.dataset.date] || (dr[t.dataset.date] = {});
      v.n = t.value;
      var ev = upcomingEvent(t.dataset.key);
      document.querySelectorAll('#evList .ans-ath[data-key="' + t.dataset.key + '"][data-id="' + t.dataset.id + '"], #famAsk .ans-ath[data-key="' + t.dataset.key + '"][data-id="' + t.dataset.id + '"]').forEach(function (blk) {
        var dirty = ev && draftDirty(ev, t.dataset.id);
        blk.classList.toggle('dirty', !!dirty);
        blk.querySelector('.ans-unsaved').hidden = !dirty;
        // 予定が「参加しますか？」と一覧の両方に出ているときは、もう片方の欄にも同じ文字を入れる
        blk.querySelectorAll('[data-adn][data-date="' + t.dataset.date + '"]').forEach(function (x) { if (x !== t) x.value = t.value; });
      });
    });
    byId(boxId).addEventListener('change', function (e) {
      var t = e.target;
      if (!t.dataset || !t.dataset.adt) return;
      var dr = draftOf(t.dataset.key, t.dataset.id);
      var v = dr[t.dataset.date] || (dr[t.dataset.date] = { k: '時間' });
      v[t.dataset.adt] = t.value;
      renderUpcoming();
    });
    });
    document.querySelector('#tab-all .hint').textContent = '全選手の○△×です（見るだけ）。日付をタップすると、その日の○・△の人を表示します。';
  }

  function renderAthTabs() {
    if (!S.family) return;
    var many = S.myAthletes.length > 1;
    var tabs = byId('athTabs');
    tabs.hidden = !many;
    byId('sibWrap').hidden = !many;
    tabs.innerHTML = S.myAthletes.map(function (id) {
      var a = S.staff.filter(function (x) { return x.staffId === id; })[0];
      return '<button type="button" class="ath-tab' + (id === S.curAthlete ? ' on' : '') + '" data-ath="' + esc(id) + '">' + esc(a ? a.name : id) + '</button>';
    }).join('');
  }

  // ================================================================ タブ

  // 家族：保存していない参加の回答があるまま閉じる・再読み込みするときは、ブラウザに確かめてもらう（v15〜）
  window.addEventListener('beforeunload', function (e) {
    if (S.me && S.family && hasUnsavedAnswers()) { e.preventDefault(); e.returnValue = ''; }
  });

  function setupTabs() {
    var nav = byId('tabs');
    nav.hidden = false;
    nav.addEventListener('scroll', tabsEdges, { passive: true });
    window.addEventListener('resize', tabsEdges);
    nav.querySelectorAll('.tab').forEach(function (b) {
      if (S.me.isAdmin && b.dataset.tab === 'mine') b.hidden = true;
      if (b.dataset.tab === 'staff' || b.dataset.tab === 'plan') b.hidden = !S.me.isAdmin;
      if (b.dataset.tab === 'roles' && S.family) b.hidden = true;
      b.addEventListener('click', function () {
        if (S.family && (S.tab === 'events' || S.tab === 'mine') && b.dataset.tab !== S.tab && hasUnsavedAnswers() && !window.confirm(UNSAVED_MSG)) return;   // v54〜：「行ける日を入力」の上の欄でも
        S.tab = b.dataset.tab;
        S.calBack = null;   // タブを選び直したら「カレンダーに戻る」は消す（v33〜）
        renderAll();
        if (S.tab === 'events') { if (S.family) S.ansMsg = null; loadEvents(S.month, !!S.family); }   // 家族は開くたびに最新の受付・回答を読む
        if (S.tab === 'staff') { loadStaffAdmin(); loadFamilies(); loadAiSuggestions(); loadLodgings(); }
        if (S.tab === 'plan') renderPlan();
        if (S.tab === 'talk') { S.talkOpen = null; S.talkOrder = null; S.talkMsg = null; loadTalkSummary(); renderTalk(); }   // トーク（v30〜）：開くたびに一覧を読み直す
        if (S.tab === 'cal') calOpen();   // カレンダー（v32〜）
      });
    });
    byId('calBackBtn').addEventListener('click', calBackGo);
    document.querySelectorAll('.month-nav').forEach(function (nav) {
      nav.querySelector('.prev').addEventListener('click', function () { moveMonth(-1); });
      nav.querySelector('.next').addEventListener('click', function () { moveMonth(1); });
    });
  }

  /** タブの横スクロール（v32〜）：選んだタブが見えるようにし、まだタブがある側の端をぼかす */
  function tabsScrollToActive() {
    var nav = byId('tabs'), on = nav && nav.querySelector('.tab.on');
    if (!nav || nav.hidden) return;
    if (on) {
      var l = on.offsetLeft - nav.offsetLeft, r = l + on.offsetWidth;
      if (l < nav.scrollLeft + 16) nav.scrollLeft = Math.max(0, l - 16);
      else if (r > nav.scrollLeft + nav.clientWidth - 16) nav.scrollLeft = r - nav.clientWidth + 16;
    }
    tabsEdges();
  }
  function tabsEdges() {
    var nav = byId('tabs');
    if (!nav) return;
    nav.classList.toggle('more-l', nav.scrollLeft > 2);
    nav.classList.toggle('more-r', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2);
  }

  function moveMonth(d) {
    var months = monthsOf(S.period);
    var i = months.indexOf(S.month) + d;
    if (i < 0 || i >= months.length) return;
    S.month = months[i];
    S.selectedDay = null;
    S.openEvent = null;
    renderAll();
    if (S.tab === 'events') loadEvents(S.month);
  }

  // ================================================================ 自分の予定

  function setupMine() {
    if (S.me.isAdmin) return;
    document.querySelectorAll('.pen').forEach(function (b) {
      b.addEventListener('click', function () { S.pen = b.dataset.pen; S.rangeStart = null; renderMine(); });
    });
    byId('rangeMode').addEventListener('change', function (e) { S.range = e.target.checked; S.rangeStart = null; renderMine(); });
    byId('rangeCancel').addEventListener('click', function () { S.range = false; S.rangeStart = null; byId('rangeMode').checked = false; renderMine(); });
    // 初回だけ使い方を出す。閉じたら二度と出さない（この端末で）
    var helpSeen = false;
    try { helpSeen = localStorage.getItem('micops_help_closed') === '1'; } catch (e) { helpSeen = false; }
    byId('help').hidden = helpSeen;
    byId('helpClose').addEventListener('click', function () {
      byId('help').hidden = true;
      try { localStorage.setItem('micops_help_closed', '1'); } catch (e) { /* 保存できなくても閉じる */ }
    });
    byId('cal').addEventListener('click', function (e) {
      var cell = e.target.closest('.day');
      if (cell) onDayTap(cell.dataset.date);
    });
    byId('noteSave').addEventListener('click', saveNote);
    // △の備考は、下の一覧の「備考を直す」から開く（△の日をもう一度タップすると消えるため）
    byId('mineSummary').addEventListener('click', function (e) {
      var b = e.target.closest('[data-note-date]');
      if (!b) return;
      var d = b.dataset.noteDate;
      S.noteDates = [d];
      renderMine();
      byId('noteInput').value = valueOf(S.me.staffId, d).n;
      byId('notePanel').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      byId('noteInput').focus();
    });
    byId('noteInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); saveNote(); } });
  }

  function onDayTap(date) {
    if (!inPeriod(date)) return;   // 期間の外（calendar_end より後）は入力しない
    if (S.range) {
      if (!S.rangeStart) { S.rangeStart = date; renderMine(); return; }
      var a = S.rangeStart;
      S.rangeStart = null;
      paint(between(a, date).filter(inPeriod));
    } else if (S.pen && valueOf(S.me.staffId, date).s === S.pen) {
      // 同じ印の日をもう一度タップしたら消す（未回答に戻す）
      paint([date], '');
    } else {
      paint([date]);
    }
  }

  function paint(dates, penOverride) {
    var pen = penOverride == null ? S.pen : penOverride;
    dates.forEach(function (d) {
      var cur = valueOf(S.me.staffId, d);
      setPending(d, pen, pen === '△' && cur.s === '△' ? cur.n : '');
    });
    S.noteDates = pen === '△' ? dates : [];
    renderMine();
    scheduleFlush();
    if (pen === '△') {
      var input = byId('noteInput');
      input.value = commonNote(dates);
      byId('notePanel').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function commonNote(dates) {
    var notes = dates.map(function (d) { return valueOf(S.me.staffId, d).n; });
    return notes.every(function (n) { return n === notes[0]; }) ? notes[0] : '';
  }

  function saveNote() {
    var note = byId('noteInput').value;
    S.noteDates.forEach(function (d) {
      if (valueOf(S.me.staffId, d).s === '△') setPending(d, '△', note);
    });
    renderMine();
    scheduleFlush(0);
  }

  // ---------------------------------------------------------------- 入力カレンダーに練習会・合宿・大会（v13〜、v17〜全スタッフと家族・練習会も）

  /** 予定の種類 → 帯の色（練習会＝緑、合宿＝紫、大会＝橙） */
  function inEvClass(type) { return type === '大会' ? 'ev-comp' : type === '練習' ? 'ev-prac' : 'ev-camp'; }
  // settings の events_on_input の人（既定 ALL＝全スタッフと家族。S001 にすれば城さんだけ）。タイトルと日付だけ（説明文は受け取らない）

  function loadInputEvents(month) {
    S.inEv = S.inEv || {};
    S.inEvAsked = S.inEvAsked || {};
    if (S.inEvAsked[month]) return;   // この画面を開いている間は月ごとに1回（サーバー側は10分キャッシュ）
    S.inEvAsked[month] = true;
    api('inputEvents', { month: month }).then(function (r) {
      S.inEv[month] = r.events || [];
      saveCache();
      if (S.month === month) renderMine();
    }, function () { S.inEvAsked[month] = false; /* 出せなくても入力には影響させない */ });
  }

  /** 日付 → その日の合宿・大会（合宿・大会の順。前の月から続く行事も、その月に読んだ分で出す） */
  function inputEventsByDay() {
    var out = {};
    if (!S.me.eventsOnInput || !S.inEv) return out;
    var seen = {};
    Object.keys(S.inEv).forEach(function (m) {
      (S.inEv[m] || []).forEach(function (ev) {
        if (seen[ev.key]) return;
        seen[ev.key] = true;
        ev.dates.forEach(function (d) { (out[d] = out[d] || []).push(ev); });
      });
    });
    return out;
  }

  /** マスの中は短く：先頭の（仮）などは外す（一覧には元のタイトルを出す） */
  function shortTitle(t) {
    return String(t).replace(/^[（(]仮[）)]\s*/, '').replace(/\s+/g, '');
  }

  function renderInputEventList() {
    var box = byId('inEvList');
    var list = (S.me.eventsOnInput && S.inEv && S.inEv[S.month]) || [];
    box.hidden = !list.length;
    box.innerHTML = list.length ? '<span class="lbl">この月の練習会・合宿・大会</span>' + list.map(function (ev) {
      var a = ev.dates[0], b = ev.dates[ev.dates.length - 1];
      return '<span class="item"><span class="sw ' + inEvClass(ev.type) + '">' + esc(ev.type === '練習' ? '練習会' : ev.type) + '</span>' +
        esc(md(a) + (b !== a ? '〜' + md(b) : '')) + ' ' + esc(ev.title) + '</span>';
    }).join('') : '';
  }

  function renderMine() {
    if (S.me.isAdmin) return;
    renderMonthLabels();
    renderAthTabs();
    // 参加の申し込みの回答待ち（v54〜）：○を付けた直後に、その日の受付中の予定を出す。欄の中で入力中なら描き直さない（v34・v50 と同じ考え）
    if (S.family) renderFamAsk();   // 欄の中で入力中なら renderFamAsk が描き直さない
    if (S.family && !S.curAthlete) {
      byId('cal').innerHTML = '';
      byId('mineSummary').textContent = '選手がまだ登録されていません。管理者に連絡してください。';
      return;
    }
    document.querySelectorAll('.pen').forEach(function (b) {
      var on = b.dataset.pen === S.pen;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    byId('hint').textContent = S.range
      ? (S.rangeStart ? md(S.rangeStart) + ' から。終わりの日をタップしてください' : '始まりの日をタップしてください')
      : '印を選んで日付をタップ。間違えたら、同じ印のままもう一度タップすると消えます';
    byId('rangeSteps').hidden = !S.range;
    byId('rangeSteps').querySelectorAll('.step').forEach(function (el) {
      el.classList.toggle('now', el.dataset.step === (S.rangeStart ? '2' : '1'));
      el.classList.toggle('done', el.dataset.step === '1' && !!S.rangeStart);
    });
    var PEN_NAME = S.family ? { '○': '行ける', '△': '未定', '×': '行けない' } : { '○': '行ける', '△': '条件付き', '×': '行けない' };
    var who = S.family ? esc(nameOf(S.curAthlete)) + (S.sibAll ? 'と兄弟' : '') + 'の' : '';
    byId('penNow').innerHTML = S.pen
      ? who + '<span class="mk ' + STATUS_CLASS[S.pen] + '">' + S.pen + '</span>（' + PEN_NAME[S.pen] + '）を入力中' + (S.range ? '・期間でまとめて' : '')
      : '<span class="mk s-n">消</span>消す（未入力に戻す）を入力中' + (S.range ? '・期間でまとめて' : '');

    var cal = byId('cal');
    var days = daysOf(S.month);
    var html = '';
    for (var i = 0; i < weekday(days[0]); i++) html += '<span class="blank"></span>';
    var today = todayJst();
    var evDay = inputEventsByDay();
    days.forEach(function (d) {
      var v = valueOf(S.me.staffId, d);
      var w = weekday(d);
      var cls = ['day', STATUS_CLASS[v.s]];
      if (w === 0 || HOLIDAYS[d]) cls.push('sun'); else if (w === 6) cls.push('sat');
      var svMark = '';
      if (S.pending.hasOwnProperty(d)) { cls.push('pending'); svMark = '…'; }
      else if (S.savedAt[d] && Date.now() - S.savedAt[d] < BTN_OK_MS) { cls.push('saved-now'); svMark = '✓'; }   // 保存できた日は2.5秒「✓」（v38〜）
      if (S.failed[d]) cls.push('failed');
      if (S.rangeStart === d) cls.push('range-start');
      if (d === today) cls.push('today');
      var evs = evDay[d] || [];
      if (evs.length) cls.push('has-ev');
      var label = longDate(d) + ' ' + (v.s || '未回答') + (v.n ? ' ' + v.n : '') + evs.map(function (e) { return '（' + e.type + '：' + e.title + '）'; }).join('');
      var out = !inPeriod(d);   // 期間の終わり（calendar_end）より後の日は押せない（月の途中で終わるとき）
      if (out) cls.push('out');
      html += '<button type="button" class="' + cls.join(' ') + '" data-date="' + d + '" aria-label="' + esc(label) + '"' + (out ? ' disabled' : '') + '>' +
        '<span class="dn">' + parts(d)[2] + '</span><span class="mk">' + esc(v.s) + '</span>' + (svMark ? '<span class="sv" aria-hidden="true">' + svMark + '</span>' : '') +
        (v.n ? '<span class="nd" aria-hidden="true"></span>' : '') +
        (evs.length ? '<span class="dev ' + inEvClass(evs[0].type) + '" aria-hidden="true">' + esc(shortTitle(evs[0].title)) + (evs.length > 1 ? '+' + (evs.length - 1) : '') + '</span>' : '') +
        '</button>';
    });
    cal.innerHTML = html;
    renderInputEventList();
    if (S.me.eventsOnInput) loadInputEvents(S.month);

    var np = byId('notePanel');
    var noteDates = S.noteDates.filter(function (d) { return valueOf(S.me.staffId, d).s === '△'; });
    np.hidden = noteDates.length === 0;
    if (noteDates.length) {
      byId('noteLabel').textContent = '△の備考（' + (noteDates.length === 1 ? md(noteDates[0]) : md(noteDates[0]) + '〜' + md(noteDates[noteDates.length - 1]) + ' の△' + noteDates.length + '日') + '）';
    }

    var mine = days.map(function (d) { return [d, valueOf(S.me.staffId, d)]; });
    var answered = mine.filter(function (x) { return x[1].s; }).length;
    var offMissing = mine.filter(function (x) { return !x[1].s && isOff(x[0]); }).length;
    var notes = mine.filter(function (x) { return x[1].s === '△'; }).map(function (x) {
      return '<li>' + md(x[0]) + '（' + WD[weekday(x[0])] + '）△ ' + (x[1].n ? esc(x[1].n) : '<span class="muted">備考なし</span>') +
        ' <button type="button" class="note-edit" data-note-date="' + x[0] + '">備考を直す</button></li>';
    });
    byId('mineSummary').innerHTML = '入力済み ' + answered + '日／土日祝で未回答 <strong>' + offMissing + '日</strong>' +
      (notes.length ? '<ul class="note-list">' + notes.join('') + '</ul>' : '');
  }

  // ================================================================ みんなの予定

  function setupAll() {
    byId('weekendOnly').addEventListener('change', function (e) { S.weekendOnly = e.target.checked; renderAll(); });
    // スタッフ・管理者：「選手」に切り替えると、選手の○△×を見られる（見るだけ）
    byId('allView').hidden = !!S.family;
    byId('allView').addEventListener('change', function (e) {
      if (e.target.name !== 'allView') return;
      S.allView = e.target.value;
      S.selectedDay = null;
      renderAll();
    });
    byId('grid').addEventListener('click', function (e) {
      var th = e.target.closest('[data-day]');
      if (!th) return;
      S.selectedDay = S.selectedDay === th.dataset.day ? null : th.dataset.day;
      renderAll();
      if (S.selectedDay) byId('dayDetail').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    byId('reloadBtn').addEventListener('click', reload);
  }

  function reload() {
    var btn = byId('reloadBtn');
    btn.disabled = true;
    btn.textContent = '読み込み中…';
    var t0 = Date.now();
    api('bootstrap').then(function (r) {
      applyBoot(r, t0);   // 取得中に保存した○△×・役割は手元の値を残す（v49〜。refreshBoot と同じ）
      btn.textContent = '最新にする';
    }, function (e) {
      btn.textContent = '読み込めませんでした（もう一度）';
    }).then(function () { btn.disabled = false; renderAll(); });
  }

  /** みんなの予定の行：スタッフ（家族の画面では選手）か、スタッフ・管理者が「選手」を選んだときの選手 */
  function gridAthletes() { return !S.family && S.allView === 'athletes'; }
  function gridRows() {
    return gridAthletes() ? (S.athletes || []).map(function (a) { return { staffId: a.athleteId, name: a.name }; }) : S.staff;
  }
  function gridVal(id, d) {
    if (!gridAthletes()) return valueOf(id, d);
    var m = (S.aAvail || {})[id];
    return (m && m[d]) || { s: '', n: '' };
  }

  function renderGrid() {
    var rows = gridRows();
    var today = todayJst();
    var days = daysOf(S.month).filter(function (d) { return !S.weekendOnly || isOff(d) || d === today; });
    var h = '<thead><tr><th class="corner">' + (+S.month.slice(5, 7)) + '月</th>';
    days.forEach(function (d) {
      var w = weekday(d);
      var c = (w === 0 || HOLIDAYS[d]) ? 'sun' : (w === 6 ? 'sat' : '');
      h += '<th class="dh ' + c + (S.selectedDay === d ? ' sel' : '') + (d === today ? ' today' : '') + '"><button type="button" data-day="' + d + '">' +
        parts(d)[2] + '<small>' + WD[w] + '</small></button></th>';
    });
    h += '</tr>';
    if (!S.family) {
      // 日ごとの○の人数（v14〜・表の一番上にも）
      h += '<tr class="ocount"><th class="nm">○の人数</th>' + days.map(function (d) {
        return '<td>' + rows.filter(function (st) { return gridVal(st.staffId, d).s === '○'; }).length + '</td>';
      }).join('') + '</tr>';
    }
    h += '</thead><tbody>';
    rows.forEach(function (st) {
      var self = !gridAthletes() && S.me.staffId === st.staffId;
      h += '<tr' + (self ? ' class="self"' : '') + '><th class="nm">' + esc(st.name) + '</th>';
      days.forEach(function (d) {
        var v = gridVal(st.staffId, d);
        h += '<td class="' + STATUS_CLASS[v.s] + (S.selectedDay === d ? ' sel' : '') + (d === today ? ' today' : '') + '"' + (v.n ? ' title="' + esc(v.n) + '"' : '') + '>' +
          esc(v.s) + (v.n ? '<i class="nd"></i>' : '') + '</td>';
      });
      h += '</tr>';
    });
    h += '</tbody><tfoot><tr><th class="nm">○の人数</th>';
    days.forEach(function (d) {
      var n = rows.filter(function (st) { return gridVal(st.staffId, d).s === '○'; }).length;
      h += '<td>' + n + '</td>';
    });
    h += '</tr></tfoot>';
    byId('grid').innerHTML = !rows.length ? '<tbody><tr><td>' + (gridAthletes() || S.family ? '選手がまだ登録されていません' : '') + '</td></tr></tbody>'
      : days.length ? h : '<tbody><tr><td>この月に表示する日がありません</td></tr></tbody>';
    renderDayDetail();
  }

  function renderDayDetail() {
    var el = byId('dayDetail');
    var d = S.selectedDay;
    if (!d || d.slice(0, 7) !== S.month) { el.hidden = true; return; }
    var by = { '○': [], '△': [], '×': [], '': [] };
    var rows = gridRows();
    rows.forEach(function (st) { (by[gridVal(st.staffId, d).s] || by['']).push(st); });   // 知らない値は未回答として扱う（v49〜）

    var h = '<h3>' + longDate(d) + '</h3>';
    if (S.family || gridAthletes()) {
      // 選手：○・△（備考）・×・未回答を並べるだけ（役割は無い）
      h += '<h4><span class="mk s-o">○</span> 行ける ' + by['○'].length + '人</h4>' + (by['○'].length ? '<p>' + by['○'].map(function (st) { return esc(st.name); }).join('、') + '</p>' : '');
      h += '<h4><span class="mk s-t">△</span> 未定 ' + by['△'].length + '人</h4>' + (by['△'].length ? '<ul class="plain">' + by['△'].map(function (st) {
        var n = gridVal(st.staffId, d).n;
        return '<li>' + esc(st.name) + (n ? '：' + esc(n) : '') + '</li>';
      }).join('') + '</ul>' : '');
      h += '<h4><span class="mk s-x">×</span> 行けない ' + by['×'].length + '人</h4>' + (by['×'].length ? '<p>' + by['×'].map(function (st) { return esc(st.name); }).join('、') + '</p>' : '');
      h += '<h4><span class="mk s-n"></span> 未回答 ' + by[''].length + '人</h4>' + (by[''].length ? '<p>' + by[''].map(function (st) { return esc(st.name); }).join('、') + '</p>' : '');
      el.innerHTML = h;
      el.hidden = false;
      return;
    }
    h += '<h4><span class="mk s-o">○</span> 行ける人 ' + by['○'].length + '人</h4>';
    if (by['○'].length) {
      h += '<dl class="by-role">';
      ROLE_DEF.forEach(function (rd) {
        var groups = rd.choices.slice(0, 2).map(function (c) {
          var names = by['○'].filter(function (st) { return (S.roles[st.staffId] || {})[rd.key] === c; }).map(function (st) {
            var r = S.roles[st.staffId];
            return esc(st.name) + (rd.key === 'escort' && c === '条件付き' && r.escort_note ? '<small>（' + esc(r.escort_note) + '）</small>' : '');
          });
          return names.length ? '<span class="grp"><em>' + (c === '積極的にやりたい' ? '積極的' : c) + '</em> ' + names.join('、') + '</span>' : '';
        }).join('');
        h += '<dt>' + rd.label + '</dt><dd>' + (groups || '<span class="muted">なし</span>') + '</dd>';
      });
      var noRole = by['○'].filter(function (st) { return !S.roles[st.staffId]; }).map(function (st) { return esc(st.name); });
      if (noRole.length) h += '<dt>役割の希望が未登録</dt><dd>' + noRole.join('、') + '</dd>';
      h += '</dl>';
    }
    h += '<h4><span class="mk s-t">△</span> 条件付き ' + by['△'].length + '人</h4>';
    if (by['△'].length) {
      h += '<ul class="plain">' + by['△'].map(function (st) {
        var n = valueOf(st.staffId, d).n;
        return '<li>' + esc(st.name) + (n ? '：' + esc(n) : '') + '</li>';
      }).join('') + '</ul>';
    }
    h += '<h4><span class="mk s-x">×</span> 行けない ' + by['×'].length + '人</h4>';
    if (by['×'].length) h += '<p>' + by['×'].map(function (st) { return esc(st.name); }).join('、') + '</p>';
    h += '<h4><span class="mk s-n"></span> 未回答 ' + by[''].length + '人</h4>';
    if (by[''].length) h += '<p>' + by[''].map(function (st) { return esc(st.name); }).join('、') + '</p>';
    el.innerHTML = h;
    el.hidden = false;
  }

  // ================================================================ 役割の希望

  function setupRoles() {
    var form = byId('rolesForm');
    if (S.me.isAdmin || S.family) return;
    form.hidden = false;
    fillRolesForm();
    form.addEventListener('change', function () {
      S.rolesDirty = true;
      toggleEscortNote();
      setRolesMsg('', '');
    });
    byId('escortNote').addEventListener('input', function () { S.rolesDirty = true; });
    toggleEscortNote();
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var roles = {};
      ROLE_DEF.forEach(function (rd) {
        var c = form.querySelector('input[name="' + rd.key + '"]:checked');
        roles[rd.key] = c ? c.value : '';
      });
      roles.escort_note = roles.escort === '条件付き' ? byId('escortNote').value : '';
      roles.venues = Array.prototype.map.call(form.querySelectorAll('input[name="venue"]:checked'), function (x) { return x.value; });
      var btn = byId('rolesSave');
      btn.disabled = true;
      setRolesMsg('保存中…', 'busy');
      api('saveRoles', { roles: roles }).then(function (r) {
        S.roles[S.me.staffId] = r.roles;
        S.rolesSavedAt = Date.now();
        S.rolesDirty = false;
        saveCache();
        byId('escortNote').value = r.roles.escort_note || '';
        setRolesMsg('✓ 保存しました', 'ok');
        renderRolesTable();
      }, function (err) {
        setRolesMsg('⚠ 保存できませんでした：' + err.message, 'ng');
      }).then(function () { btn.disabled = false; });
    });
  }

  /** 役割の希望の欄を、保存済みの内容で埋める（変更中は呼ばない） */
  function fillRolesForm() {
    var form = byId('rolesForm');
    if (S.me.isAdmin) return;
    var cur = S.roles[S.me.staffId] || {};
    ROLE_DEF.forEach(function (rd) {
      var box = form.querySelector('[data-role="' + rd.key + '"] .choices');
      box.innerHTML = rd.choices.map(function (c, i) {
        var id = 'r-' + rd.key + '-' + i;
        return '<input type="radio" name="' + rd.key + '" id="' + id + '" value="' + c + '"' + (cur[rd.key] === c ? ' checked' : '') + '>' +
          '<label for="' + id + '">' + c + '</label>';
      }).join('');
    });
    byId('escortNote').value = cur.escort_note || '';
    var curVenues = cur.venues || [];
    form.querySelector('[data-role="venues"]').hidden = S.venues.length === 0;   // 旧版の API では出さない
    byId('venueChoices').innerHTML = S.venues.map(function (v, i) {
      var id = 'v-' + i;
      return '<input type="checkbox" name="venue" id="' + id + '" value="' + esc(v) + '"' + (curVenues.indexOf(v) >= 0 ? ' checked' : '') + '>' +
        '<label for="' + id + '">' + esc(v) + '</label>';
    }).join('');
    toggleEscortNote();
  }

  function toggleEscortNote() {
    var c = document.querySelector('input[name="escort"]:checked');
    byId('escortNoteWrap').hidden = !(c && c.value === '条件付き');
  }

  function setRolesMsg(text, kind) {
    var el = byId('rolesMsg');
    el.textContent = text;
    el.className = 'roles-msg ' + kind;
  }

  function renderRolesTable() {
    var h = '<thead><tr><th></th>' + ROLE_DEF.map(function (rd) { return '<th>' + rd.short + '</th>'; }).join('') + '<th>会場</th></tr></thead><tbody>';
    S.staff.forEach(function (st) {
      var r = S.roles[st.staffId];
      h += '<tr' + (st.staffId === S.me.staffId ? ' class="self"' : '') + '><th class="nm">' + esc(st.name) + '</th>';
      ROLE_DEF.forEach(function (rd) {
        var v = r ? r[rd.key] : '';
        var cls = v === '積極的にやりたい' ? 'r-hi' : (v === '可能' ? 'r-ok' : (v === '条件付き' ? 'r-cond' : (v ? 'r-no' : 'r-none')));
        var label = v === '積極的にやりたい' ? '積極的' : (v || '未登録');
        h += '<td class="' + cls + '">' + esc(label) + (rd.key === 'escort' && r && r.escort_note ? '<small>' + esc(r.escort_note) + '</small>' : '') + '</td>';
      });
      var vs = r && r.venues;
      h += '<td class="venues ' + (vs && vs.length ? '' : 'r-none') + '">' + (!r ? '未登録' : (vs && vs.length ? esc(vs.join('・')) : 'なし')) + '</td>';
      h += '</tr>';
    });
    byId('rolesTable').innerHTML = h + '</tbody>';
  }

  // ================================================================ 予定と担当（③）

  var ROLE_LABEL = { coaching: 'MICコーチング', lesson: '一般レッスン', escort: '大会引率' };
  var ROLE_SHORT = { coaching: 'コーチ', lesson: 'レッスン', escort: '引率' };
  var ROLE_TOP = { coaching: ['積極的にやりたい', '可能'], lesson: ['積極的にやりたい', '可能'], escort: ['可能', '条件付き'] };
  var EVENT_TYPES = ['練習', '合宿', '大会', '一般レッスン', '不在', '未分類'];
  var VENUE_NONE = 'なし';

  // ================================================================ カレンダーへの反映・Deacon の指導日（管理者だけ）
  //
  // ★ 反映は「カレンダーに反映」ボタンだけ（担当の保存では反映しない）。担当などを変えたら「未反映の変更あり」を出す。
  // ★ サーバーは1回に40件まで直し、残りがあれば more:true を返すので、終わるまで続けて呼ぶ。

  var CAL_SYNC_TIMEOUT_MS = 300000;

  function setupCalSync() {
    if (!S.me.isAdmin) return;
    S.cal = null;
    byId('calBar').hidden = false;
    byId('deaconBox').hidden = false;
    byId('dcVenue').innerHTML = '<option value="">会場（未定）</option>' + S.venues.map(function (v) { return '<option>' + esc(v) + '</option>'; }).join('');
    var months = monthsOf(S.period);
    byId('dcDate').min = months[0] + '-01';
    byId('dcDate').max = daysOf(months[months.length - 1]).slice(-1)[0];   // その月の最後の日（v50〜。前は常に31日）
    byId('calSyncBtn').addEventListener('click', runCalSync);
    byId('joinImportBox').hidden = false;
    byId('colorCheckBox').hidden = false;   // 色の確認（v47〜）
    byId('ccLoad').addEventListener('click', loadColorCheck);
    byId('jiCheck').addEventListener('click', function () { runJoinImport(false); });
    byId('jiAuto').addEventListener('click', function (e) {   // 自動の取り込み（v63〜）
      var b = e.target && e.target.closest ? e.target.closest('[data-jiauto]') : null;
      if (!b || S.jiAutoBusy) return;
      var on = b.getAttribute('data-jiauto') === '1';
      if (on && !confirm('15分ごとに、MICスケジュールの説明欄の「参加」「不参加」を参加の回答に入れます。説明欄から消えた名前は、取り込んだまま家族が直していない回答だけ消します。自動の取り込みを始めますか？')) return;
      S.jiAutoBusy = true; S.jiAutoMsg = null;
      renderJiAuto(S.cal || {});
      api('setAutoJoinImport', { on: on }).then(function (r) {
        if (S.cal) S.cal.autoJoin = r.autoJoin;
        S.jiAutoMsg = { kind: 'ok', text: on ? '✓ 次の自動反映（15分以内）から取り込みます' : '✓ 自動の取り込みを止めました' };
      }, function (e) {
        S.jiAutoMsg = { kind: 'ng', text: '⚠ できませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
      }).then(function () { S.jiAutoBusy = false; renderJiAuto(S.cal || {}); });
    });
    byId('jiApply').addEventListener('click', function () {
      if (confirm('照合結果の「取り込む」の選手を、参加の回答に入れますか？')) runJoinImport(true);
    });
    byId('dcAdd').addEventListener('click', function () {
      deaconOp('deaconSave', { date: byId('dcDate').value, start: byId('dcStart').value, end: byId('dcEnd').value, venue: byId('dcVenue').value }, function () {
        byId('dcDate').value = ''; byId('dcStart').value = ''; byId('dcEnd').value = '';
      });
    });
    byId('deaconList').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-dc]');
      if (!b || S.dcBusy) return;
      if (b.dataset.dc === 'delete' && !confirm('この指導日を消しますか？（付けた担当も外れます）')) return;
      if (b.dataset.dc === 'delete') deaconOp('deaconDelete', { id: b.dataset.id });
      else deaconOp('deaconConfirm', { id: b.dataset.id, confirmed: b.dataset.dc === 'confirm' });
    });
  }

  function loadCalStatus() {
    if (!S.me.isAdmin) return;
    api('calStatus').then(function (r) { S.cal = r; }, function (e) {
      S.cal = { error: /不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message };
    }).then(renderCalBar);
    api('deaconList').then(function (r) { S.deacon = r.items; renderDeacon(); }, function () {});
  }

  function stampLabel(s) {
    return s ? (+s.slice(5, 7)) + '/' + (+s.slice(8, 10)) + ' ' + s.slice(11, 16) : '';
  }

  function renderCalBar() {
    if (!S.me.isAdmin) return;
    var c = S.cal || {};
    var info = byId('calInfo');
    byId('calSyncBtn').disabled = !!S.calBusy || !c.configured;
    byId('calDirty').hidden = !c.dirty || !!S.calBusy;
    renderCalAuto(c);
    renderJiAuto(c);
    if (S.calMsg) { info.textContent = S.calMsg.text; info.className = 'ev-status ' + S.calMsg.kind; return; }
    info.className = 'ev-status';
    if (c.error) { info.textContent = '⚠ ' + c.error; info.className = 'ev-status ng'; }
    else if (!S.cal) info.textContent = '';
    else if (!c.configured) info.textContent = '反映先のカレンダー「MIC 予定（アプリ）」がまだありません（エディタで setupAppCalendar を実行）';
    else info.textContent = '「' + c.calendarName + '」へ反映。' + (c.syncedAt ? '最終反映：' + stampLabel(c.syncedAt) : 'まだ反映していません');
  }

  /** 自動反映の状態（v51〜）：15分ごと・最後に自動で反映した時刻。切・未設定・失敗が続いている・動いていないときは、それが分かるように出す */
  var AUTO_CAL_STALE_MS = 45 * 60000;   // 3回分動いていなければ「動いていません」
  function renderCalAuto(c) {
    var el = byId('calAuto');
    if (!el) return;
    var a = c && c.configured && c.auto;
    if (!a) { el.hidden = true; el.textContent = ''; return; }   // 古いサーバー・カレンダーが未設定
    el.hidden = false;
    var kind = '', text;
    var last = a.syncedAt ? '最終の自動反映 ' + stampLabel(a.syncedAt) : 'まだ自動で反映したことはありません';
    var ranMs = a.runAt ? Date.parse(a.runAt.slice(0, 16).replace(' ', 'T') + ':00+09:00') : 0;
    if (!a.on) text = '自動反映：切（settings の auto_cal_sync が FALSE）。手で［カレンダーに反映］を押してください';
    else if (!a.installed) text = '自動反映：まだ入っていません（エディタで installAutoCalSync を実行すると、' + a.minutes + '分ごとに反映します）';
    else if (a.fails) { kind = ' ng'; text = '⚠ 自動反映が' + a.fails + '回続けて失敗しています（' + (a.error || '理由は不明') + '）。' + last; }
    else if (ranMs && Date.now() - ranMs > AUTO_CAL_STALE_MS) { kind = ' ng'; text = '⚠ 自動反映が動いていません（最後に動いたのは ' + stampLabel(a.runAt) + '）。' + last; }
    else text = '自動反映：' + a.minutes + '分ごと／' + last;
    // MICスケジュールの確認（v52〜）：動いているときだけ同じ行に足す（古いサーバーには fullMinutes が無い）
    if (a.on && a.installed && a.fullMinutes) {
      text += '。MICスケジュールの確認：' + (a.fullMinutes === 60 ? '1時間' : a.fullMinutes + '分') + 'ごと／' + (a.fullAt ? '最終 ' + stampLabel(a.fullAt) : 'まだ確認していません');
    }
    el.textContent = text;
    el.className = 'ev-status cal-auto' + kind;
  }

  function runCalSync() {
    if (S.calBusy) return;
    S.calBusy = true;
    var sum = { created: 0, updated: 0, deleted: 0, failed: 0, stuck: 0 };
    var progress = function () { return '作成' + sum.created + '・更新' + sum.updated + '・削除' + sum.deleted + (sum.failed ? '・失敗' + sum.failed : ''); };
    S.calMsg = { kind: 'busy', text: '反映中…' };
    var autoList = [];
    renderCalBar();
    var step = function () {
      return api('calSync', {}, CAL_SYNC_TIMEOUT_MS).then(function (r) {
        Object.keys(sum).forEach(function (k) { sum[k] += r.result[k] || 0; });
        (r.autoOpened || []).forEach(function (x) { autoList.push(x); });   // v46〜
        S.cal = Object.assign({}, S.cal, { syncedAt: r.syncedAt || (S.cal && S.cal.syncedAt), dirty: r.dirty });
        if (r.auto) S.cal.auto = r.auto;   // 自動反映の状態（v51〜）
        // 続きがあるのに1件も進まなかった（全部失敗）ときは、続けない（v50〜。前は止まらなかった）
        var moved = (r.result.created || 0) + (r.result.updated || 0) + (r.result.deleted || 0);
        if (r.more && !moved) { sum.stuck = 1; return; }
        if (r.more) { S.calMsg = { kind: 'busy', text: '反映中…（' + progress() + '）' }; renderCalBar(); return step(); }
      });
    };
    step().then(function () {
      S.calMsg = sum.failed || sum.stuck
        ? { kind: 'ng', text: '⚠ 一部反映できませんでした（' + progress() + '）。もう一度押してください' }
        : { kind: 'ok', text: '✓ 反映しました（' + progress() + '）最終反映：' + stampLabel(S.cal.syncedAt) +
          (autoList.length ? '。MICスケジュールの新しい予定' + autoList.length + '件の参加の受付も始めました（' + autoList.map(function (x) { return x.title; }).join('・') + '）' : '') };
      if (autoList.length) Object.keys(S.events).forEach(function (m) { delete S.events[m]; });
    }, function (e) {
      S.calMsg = { kind: 'ng', text: '⚠ 反映できませんでした：' + e.message };
    }).then(function () { S.calBusy = false; renderCalBar(); });
  }

  // ---------------------------------------------------------------- カレンダーの参加者の取り込み（v24〜）
  //
  // ★ 照合する＝何を取り込むかを見るだけ（書かない）。取り込む＝照合の結果を回答に入れる（サーバーでもう一度照合する）

  function jiDays(x, ev) {
    var on = x.days.filter(function (d) { return d.kind !== '不参加'; });
    if (!on.length) return '不参加';
    if (on.length === ev.dates.length) return '参加';
    return '参加（' + on.map(function (d) { return (+d.date.slice(5, 7)) + '/' + (+d.date.slice(8, 10)); }).join('・') + '）';
  }

  // 自動の取り込みの切り替え（v63〜）。サーバーが古い（autoJoin がない）ときは出さない
  function renderJiAuto(c) {
    var box = byId('jiAuto');
    if (!box) return;
    var a = c && c.autoJoin;
    if (!a) { box.innerHTML = ''; return; }
    box.innerHTML = segSwitch({ label: '自動の取り込み（15分ごと）', on: !!a.on, onText: 'する', offText: 'しない', cls: 'ji-auto', dis: !!S.jiAutoBusy,
      nowOn: '15分ごとに取り込みます' + (a.runAt ? '（最後：' + stampLabel(a.runAt) + '）' : ''), nowOff: '自動では取り込みません（下のボタンで手で取り込めます）',
      attrs: function (v) { return 'data-jiauto="' + v + '"'; } }) +
      (a.on && a.error ? '<p class="ev-status ng">⚠ 前回の自動の取り込みに失敗：' + esc(a.error) + '</p>' : '') +
      (S.jiAutoMsg ? '<p class="ev-status ' + S.jiAutoMsg.kind + '">' + esc(S.jiAutoMsg.text) + '</p>' : '');
  }

  function renderJoinImport(r) {
    var list = byId('jiList');
    var total = 0;
    (r.events || []).forEach(function (ev) { total += (ev.remove || []).length; });   // 消すものも「取り込む」で行う（v63〜）
    var evs = (r.events || []).filter(function (ev) { return ev.add.length || ev.skipped.length || ev.unknown.length || (ev.remove && ev.remove.length); });
    list.innerHTML = evs.map(function (ev) {
      total += ev.add.length;
      var d0 = ev.dates[0], d1 = ev.dates[ev.dates.length - 1];
      var when = (+d0.slice(5, 7)) + '/' + (+d0.slice(8, 10)) + (d1 !== d0 ? '〜' + (+d1.slice(5, 7)) + '/' + (+d1.slice(8, 10)) : '');
      var h = '<li><div class="ji-title">' + esc(when + ' ' + ev.title) + ' <span class="muted">' + esc(ev.type) + (ev.open ? '' : '・受付前') + '</span></div>';
      if (ev.add.length) h += '<div class="ji-row">' + (r.applied ? '✓ 取り込んだ：' : '取り込む：') + ev.add.map(function (x) { return esc(x.name + ' ' + jiDays(x, ev)); }).join('、') + '</div>';
      ev.skipped.forEach(function (x) { h += '<div class="ji-row muted">取り込まない：' + esc(x.name) + '（' + esc(x.reason) + '）</div>'; });
      if (ev.unknown.length) h += '<div class="ji-row muted">登録が見つからない名前：' + esc(ev.unknown.join('、')) + '</div>';
      if (ev.remove && ev.remove.length) h += '<div class="ji-row">' + (r.applied ? '✓ 消した（説明欄から消えた・取り込んだままの回答）：' : '消す（説明欄から消えた・取り込んだままの回答）：') + esc(ev.remove.map(function (x) { return x.name; }).join('、')) + '</div>';
      if (ev.issues && ev.issues.length) h += '<div class="ji-row muted">カレンダーの説明に出す「取り込めなかった名前」：' + esc(ev.issues.join('・')) + '</div>';
      return h + '</li>';
    }).join('');
    return total;
  }

  function runJoinImport(apply) {
    if (S.jiBusy) return;
    S.jiBusy = true;
    var msg = byId('jiMsg');
    byId('jiCheck').disabled = true; byId('jiApply').disabled = true;
    msg.textContent = apply ? '取り込み中…' : '照合中…（カレンダーを読むので少しかかります）'; msg.className = 'ev-status busy';
    api('importCalendarJoins', { apply: apply }, CAL_SYNC_TIMEOUT_MS).then(function (r) {
      var n = renderJoinImport(r);
      if (apply) {
        msg.textContent = '✓ ' + r.written + '名分を取り込みました' + (r.removed ? '・' + r.removed + '名分を消しました' : '') + '。カレンダーにも載せるときは「カレンダーに反映」を押してください';
        msg.className = 'ev-status ok';
        byId('jiApply').hidden = true;
        if (S.cal) S.cal.dirty = true;
        S.calMsg = null;
        renderCalBar();
        loadEvents(S.month, true);
      } else {
        msg.textContent = n ? '取り込めるのは ' + n + '名分です。よければ「取り込む」を押してください' : '取り込むものはありません';
        msg.className = 'ev-status';
        byId('jiApply').hidden = !n;
        byId('jiApply').textContent = '取り込む（' + n + '名分）';
      }
    }, function (e) {
      msg.textContent = '⚠ できませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message);
      msg.className = 'ev-status ng';
    }).then(function () { S.jiBusy = false; byId('jiCheck').disabled = false; byId('jiApply').disabled = false; });
  }

  function deaconOp(action, payload, done) {
    S.dcBusy = true;
    byId('dcMsg').textContent = '保存中…'; byId('dcMsg').className = 'ev-status busy';
    renderDeacon();
    api(action, payload).then(function (r) {
      S.deacon = r.items;
      byId('dcMsg').textContent = '✓ 保存しました'; byId('dcMsg').className = 'ev-status ok';
      if (done) done();
      if (S.cal) S.cal.dirty = true;
      S.calMsg = null;
      renderCalBar();
      loadEvents(S.month, true);   // 予定の一覧にも出す
    }, function (e) {
      byId('dcMsg').textContent = '⚠ できませんでした：' + e.message; byId('dcMsg').className = 'ev-status ng';
    }).then(function () { S.dcBusy = false; renderDeacon(); });
  }

  function renderDeacon() {
    if (!S.me.isAdmin) return;
    var list = S.deacon || [];
    byId('deaconCount').textContent = list.length ? '（' + list.length + '件・未確定' + list.filter(function (x) { return !x.confirmed; }).length + '）' : '';
    byId('dcAdd').disabled = !!S.dcBusy;
    byId('deaconList').innerHTML = list.length ? list.map(function (x) {
      var dis = S.dcBusy ? ' disabled' : '';
      return '<li><span class="dc-when">' + md(x.date) + '（' + WD[weekday(x.date)] + '）' + (x.start ? ' ' + esc(x.start) + '–' + esc(x.end) : ' 終日') + '</span>' +
        (x.venue ? '<span class="badge venue">' + esc(x.venue) + '</span>' : '') +
        (x.confirmed ? '<span class="badge type">確定</span>' : '<span class="badge tent">仮</span>') +
        '<span class="dc-acts">' + (x.confirmed
          ? '<button type="button" class="mini ghost" data-dc="unconfirm" data-id="' + esc(x.id) + '"' + dis + '>仮に戻す</button>'
          : '<button type="button" class="mini" data-dc="confirm" data-id="' + esc(x.id) + '"' + dis + '>確定にする</button>') +
        '<button type="button" class="mini ghost" data-dc="delete" data-id="' + esc(x.id) + '"' + dis + '>削除</button></span></li>';
    }).join('') : '<li class="muted">登録はまだありません</li>';
  }

  function setupEvents() {
    // 宿泊の回答・コピー（v21〜）：家族・スタッフ・管理者で共通
    byId('tab-events').addEventListener('click', function (e) {
      var b = e.target.closest('[data-lg]');
      if (b && !b.disabled) lgClick(b);
    });
    byId('plEditor').addEventListener('focusout', function () {   // 入力を離れたら、止めていた描き直しをする（v50〜）
      setTimeout(function () { if (S.plan && S.plan.deferRender && !planTyping()) { S.plan.deferRender = false; renderPlan(); } }, 0);
    });
    byId('evReload').addEventListener('click', function () {
      // 空き状況・役割も読み直す（担当の人が×に変えたかの警告は、これを元に出している）。
      // 管理者はカレンダーも読み直す（サーバー側の10分キャッシュを使わない）
      refreshBoot();
      loadEvents(S.month, true, true);
    });
    byId('tab-events').addEventListener('change', function (e) {
      if (S.evLg && lodgingEdChange(S.evLg, e.target, renderEvents)) return;   // 宿泊を設定（v27〜）
      if (e.target.dataset && e.target.dataset.keep) S.selKeep[e.target.dataset.keep] = e.target.value;
      if (e.target.name === 'type') syncAbsentPick(e.target);
    });
    byId('tab-events').addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b || b.disabled) return;
      var act = b.dataset.act, key = b.dataset.key;
      if (act === 'open') { S.openEvent = S.openEvent === key ? null : key; renderEvents(); return; }
      if (act === 'fold') { evFoldSet(key, !evFoldOpen(key)); renderEvents(); return; }   // カードを開く・閉じる（v58〜）
      if (act === 'fold-all') { evFoldAll(b.dataset.open === '1'); renderEvents(); return; }
      if (!S.me.isAdmin || S.evBusy) return;
      if (act === 'plan-edit') { openPlanEditorFor(key); return; }
      if (act === 'replaced') {
        var rep = b.dataset.on === '1';
        if (rep && !window.confirm('この予定を「アプリ版に置き換え済み」にします。\n計画・カレンダー反映・スタッフ・家族の画面から隠れます（元のカレンダーは変わりません）。よろしいですか？')) return;
        adminOp('setReplaced', { eventKey: key, replaced: rep });
        return;
      }
      if (act === 'lg-edit') { evLgOpen(key); return; }   // 宿泊を設定（v27〜）
      if (act === 'lg-cancel') { if (formDirty(S.evLg) && !window.confirm(DISCARD_MSG)) return; S.evLg = null; renderEvents(); return; }   // v50〜
      if (act === 'lg-save') { evLgSave(key); return; }
      if (act === 'answer-partial') { adminOp('setAnswerPartial', { eventKey: key, partial: b.dataset.on === '1' }); return; }
      if (act === 'travel-q') {   // 移動の質問（v60〜）
        var ton = b.dataset.on === '1';
        if (!window.confirm(ton ? '家族の参加の申し込みで、移動（城さんと一緒／各自）も聞きます。よろしいですか？' : '移動の質問を出さないようにします（答えた移動は消さずに残します）。よろしいですか？')) return;
        adminOp('setTravelQuestion', { eventKey: key, on: ton });
        return;
      }
      if (act === 'off-day') {   // オフ日（v56〜）
        var oev = (((S.events[S.month] || {}).data || {}).events || []).filter(function (x) { return x.key === key; })[0];
        if (!oev) return;
        var ocur = offOf(oev).slice(), dd = b.dataset.day, i0 = ocur.indexOf(dd);
        if (i0 >= 0) ocur.splice(i0, 1); else ocur.push(dd);
        if (ocur.length >= oev.dates.length) { window.alert('全部の日をオフにはできません。やめるときは予定を中止にしてください'); return; }
        if (i0 < 0 && !window.confirm(md(dd) + '（' + WD[weekday(dd)] + '）をオフ（練習なし）にします。\n家族にはこの日の参加の回答を聞かなくなります（宿泊・担当は変わりません）。よろしいですか？')) return;
        adminOp('setOffDays', { eventKey: key, days: ocur.sort() });
        return;
      }
      if (act === 'answer-open') {
        var on = b.dataset.open === '1';
        if (!on && !window.confirm('参加の受付を止めます。\n家族は回答できなくなります（それまでの回答は残ります）。よろしいですか？')) return;
        adminOp('setAnswerOpen', { eventKey: key, open: on });
        return;
      }
      if (act === 'assign-day') {
        // 来る日の付け外し（その人のこの予定の担当すべて）。1日以上は残す
        var ev0 = (((S.events[S.month] || {}).data || {}).events || []).filter(function (x) { return x.key === key; })[0];
        var a0 = ev0 && ev0.assigned.filter(function (x) { return x.staffId === b.dataset.staff; })[0];
        if (!a0) return;
        var cur = (a0.days || ev0.dates).slice(), d = b.dataset.day, i = cur.indexOf(d);
        if (i >= 0) cur.splice(i, 1); else cur.push(d);
        if (!cur.length) { S.evMsg = { kind: 'ng', text: '来る日は1日以上選んでください（外すときは［外す］）' }; renderEvents(); return; }
        adminOp('assign', { eventKey: key, staffId: b.dataset.staff, role: b.dataset.role, on: true, days: cur.sort() });
        return;
      }
      if (act === 'assign-pick') {
        // 「全員から選ぶ」：空き状況・役割の希望に関係なく、だれでも担当にできる（電話で頼んだ人など）
        var sel = b.closest('.pick').querySelector('select');
        if (!sel.value) { S.evMsg = { kind: 'ng', text: '担当にする人を選んでください' }; renderEvents(); return; }
        adminOp('assign', { eventKey: key, staffId: sel.value, role: b.dataset.role, on: true });
      } else if (act === 'assign' || act === 'unassign') {
        adminOp('assign', { eventKey: key, staffId: b.dataset.staff, role: b.dataset.role, on: act === 'assign' });
      } else if (act === 'relink') {
        // 日時が変わった予定へ付け直す：新しい予定に付けてから、古い割り当てを外す
        adminOp('assign', { eventKey: b.dataset.to, staffId: b.dataset.staff, role: b.dataset.role, on: true }, function () {
          return { action: 'assign', payload: { eventKey: key, staffId: b.dataset.staff, role: b.dataset.role, on: false } };
        });
      } else if (act === 'rename' || act === 'rename-reset') {
        // 予定名（v31〜）：アプリで直した名前はカレンダーを読み直しても残る。元に戻すは元のカレンダーの名前へ
        var nin = b.closest('.ev-meta').querySelector('input[name="evname"]');
        var nm = act === 'rename-reset' ? '' : (nin.value || '').trim();
        var ev1 = (((S.events[S.month] || {}).data || {}).events || []).filter(function (x) { return x.key === key; })[0];
        if (act === 'rename' && !nm) { S.evMsg = { kind: 'ng', text: '予定名を入れてください（元の名前に戻すときは［元の名前に戻す］）' }; renderEvents(); return; }
        if (act === 'rename' && ev1 && nm === ev1.title) { S.evMsg = { kind: 'ng', text: '予定名が変わっていません' }; renderEvents(); return; }
        if (act === 'rename-reset' && !window.confirm('予定名を元の名前「' + (ev1 && ev1.titleOrig || '') + '」に戻します。よろしいですか？')) return;
        adminOp('setEventName', { eventKey: key, name: nm });
      } else if (act === 'meta') {
        var box = b.closest('.ev-meta');
        var tsel = box.querySelector('select[name="type"]');
        var type = tsel.value;
        var people = Array.prototype.map.call(box.querySelectorAll('input[name="people"]:checked'), function (x) { return x.value; });
        if (people.length && !type && /自動（不在）/.test(tsel.options[0].textContent)) type = '不在';   // 自動で不在の予定に人を選んだ
        if (people.length && type !== '不在') { S.evMsg = { kind: 'ng', text: '不在の人を選ぶときは、種類を「不在」にしてください' }; renderEvents(); return; }
        adminOp('setEventMeta', { eventKey: key, type: type, venue: box.querySelector('select[name="venue"]').value, people: type === '不在' ? people : [] });
      }
    });
  }

  /** 種類を選ぶと、不在の人の欄を出し入れする（「自動」で自動が不在のときも出す） */
  function syncAbsentPick(sel) {
    var auto = /自動（不在）/.test(sel.options[0].textContent);
    sel.closest('.ev-meta').querySelector('.absent-pick').hidden = !(sel.value === '不在' || (!sel.value && auto));
  }

  // ---------------------------------------------------------------- 家族の「練習会など」（v12〜）

  /** これからの練習会・合宿・大会（月をまたいで）。参加の回答もここで返る */
  function loadUpcoming(force) {
    var cur = S.upcoming;
    if (cur && (cur.status === 'loading' || (cur.status === 'ok' && !force))) { renderUpcoming(); return; }
    S.upcoming = { status: 'loading', data: cur && cur.data };
    renderUpcoming();
    var t0 = reqTick();
    api('upcoming').then(function (r) {
      if (staleSince('up', t0)) return;   // 読み込みのあとに保存した → この応答は古い（v49〜）
      S.upcoming = { status: 'ok', data: r }; saveCache();
    }, function (e) {
      if (staleSince('up', t0)) return;
      S.upcoming = { status: 'error', error: /不明な操作|使えません/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message, data: cur && cur.data };
    }).then(function () {
      // 備考を打っている途中なら描き直さない（前回の分を出している間に打ち始めても、文字が消えないように。v34〜）。入力欄を離れたら描く
      var el = document.activeElement;
      if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && (byId('evList').contains(el) || byId('famAsk').contains(el))) S.deferRender = true;
      else renderUpcoming();
      renderTabsBadge();
    });
  }

  /** 受付中で、その選手が○の日を含み、まだ回答していない（日時が変わって要確認も）予定 → 「参加しますか？」 */
  function askList(events) {
    var out = [];
    events.forEach(function (ev) {
      if (!ev.answers || !ev.answers.open) return;
      var ids = S.myAthletes.filter(function (id) {
        var m = ev.answers.mine[id];
        if (m && m.a) return false;
        return ev.dates.some(function (d) { return valueOf(id, d).s === '○'; });
      });
      if (ids.length) out.push({ ev: ev, ids: ids });
    });
    return out;
  }

  /**
   * 宿泊の答え忘れ（v58〜・城さん依頼 2026-12-09）：自分の家庭の選手が参加する日（その夜の当日か翌日に、参加の回答が終日・時間）の夜で、
   * 宿泊が「未定」か、まだ答えていないもの。締切を過ぎた予定は除く（サーバーの「未回答」と同じ決まり。保存済みの回答で判定）
   * 戻り値 [{ id, night, kind: '未定'｜'まだ' }]
   */
  function lgPendingOf(ev) {
    var l = ev.lodging;
    if (!l || l.closed || !l.nights || !ev.answers) return [];
    var out = [];
    S.myAthletes.forEach(function (id) {
      var days = (ev.answers.mine[id] || {}).days || {};
      var join = Object.keys(days).filter(function (d) { return days[d] && (days[d].k === '終日' || days[d].k === '時間'); });
      var mine = (l.mine || {})[id] || {};
      l.nights.forEach(function (n) {
        if (join.indexOf(n) < 0 && join.indexOf(addDays(n, 1)) < 0) return;
        var v = mine[n];
        if (!v || !v.s) out.push({ id: id, night: n, kind: 'まだ' });
        else if (v.s === '未定') out.push({ id: id, night: n, kind: '未定' });
      });
    });
    return out;
  }
  /** 参加の申し込みがまだの選手がいるか（受付中の予定） */
  function ansPendingOf(ev) {
    if (!ev.answers || !ev.answers.open) return false;
    return S.myAthletes.some(function (id) { var m = ev.answers.mine[id]; return !(m && m.a); });
  }
  /** 一覧のいちばん上の宿泊のお知らせ（v58〜）。押すとその予定の宿泊の欄へ */
  function lgNoticeHtml(events) {
    var rows = [];
    (events || []).forEach(function (ev) {
      var p = lgPendingOf(ev);
      if (!p.length) return;
      // 同じ予定の「未入力」「未定」は1つのお知らせに（未入力を先に）。兄弟の合計は「延べ」（v58〜 レビュー対応）
      var sib = S.myAthletes.length > 1;
      var parts = ['まだ', '未定'].map(function (kind) {
        var xs = p.filter(function (x) { return x.kind === kind; });
        if (!xs.length) return '';
        var who = sib ? '（' + S.myAthletes.map(function (id) { var n = xs.filter(function (x) { return x.id === id; }).length; return n ? esc(nameOf(id)) + ' ' + n + '夜' : ''; }).filter(Boolean).join('・') + '）' : '';
        return '<span class="lg-jump-p">' + (kind === 'まだ' ? '未入力' : '「未定」') + ' ' + (sib ? '延べ' : '') + xs.length + '夜' + who + '</span>';
      }).filter(Boolean);
      var kinds = (p.some(function (x) { return x.kind === 'まだ'; }) ? ['宿泊が未入力の夜'] : []).concat(p.some(function (x) { return x.kind === '未定'; }) ? ['「未定」の夜'] : []);
      rows.push('<li><button type="button" class="lg-jump" data-lgjump="' + esc(ev.key) + '">' +
        '<span class="lg-jump-k">' + kinds.join('と') + 'があります：' + esc(ev.title) + '</span>' +
        '<span class="lg-jump-ps">' + parts.join('') + '</span><span class="lg-jump-go" aria-hidden="true">›</span></button></li>');
    });
    return rows.length ? '<section class="lg-notice" role="status"><h3>⚠ 宿泊の回答を確かめてください</h3><ul>' + rows.join('') + '</ul>' +
      '<p class="hint">参加する日の夜です。「未定」は決まったら「泊まる」か「泊まらない」に直してください。</p></section>' : '';
  }
  /** 宿泊のお知らせから、その予定の宿泊の欄へ移る（「行ける日を入力」からは「練習会など」へ） */
  function lgJump(key, to) {
    var find = function () {
      if (to === 'ans') { var card = Array.prototype.filter.call(document.querySelectorAll('#evList > .ev[data-key]'), function (x) { return x.getAttribute('data-key') === key; })[0]; return card ? card.querySelector('.ans') || card : null; }
      return Array.prototype.filter.call(document.querySelectorAll('#evList .lg[data-key]'), function (x) { return x.getAttribute('data-key') === key; })[0];
    };
    var go = function () {
      var el = find();
      if (el) { el.scrollIntoView({ block: 'start', behavior: 'smooth' }); el.classList.add('lg-flash'); setTimeout(function () { el.classList.remove('lg-flash'); }, 2000); }
    };
    // 描き終わってから移る（見つかるまで短く数回待つ。v58〜 レビュー対応）
    var tries = 0;
    var tryGo = function () {
      if (find()) { go(); return; }
      if (++tries < 30) setTimeout(tryGo, 100);
    };
    if (S.tab !== 'events') { var t = document.querySelector('.tab[data-tab="events"]'); if (t) t.click(); if (S.tab !== 'events') return; }
    setTimeout(tryGo, 0);
  }

  /**
   * 回答待ち（v54〜）：受付中で、自分の家族の選手がまだ答えていない（日時が変わって要確認も）予定。選手ごとに数える。
   * 並び：○（行ける）の日を含む予定（askList と同じもの）が先、そのほかがあと。それぞれ開始日の近い順（参加の受付には締切が無いので開始日）
   * 戻り値 { ask:[{ev, ids, ok}], other:[{ev, ids}], count }。ids はまだ答えていない選手、ok はそのうち○の日がある選手
   */
  function waitList(events) {
    var ask = [], other = [], count = 0;
    var byStart = function (a, b) { return a.ev.dates[0] < b.ev.dates[0] ? -1 : a.ev.dates[0] > b.ev.dates[0] ? 1 : 0; };
    events.forEach(function (ev) {
      if (!ev.answers || !ev.answers.open) return;
      var un = S.myAthletes.filter(function (id) { var m = ev.answers.mine[id]; return !(m && m.a); });
      if (!un.length) return;
      count += un.length;
      var ok = un.filter(function (id) { return ansDates(ev).some(function (d) { return valueOf(id, d).s === '○'; }); });
      var rest = un.filter(function (id) { return ok.indexOf(id) < 0; });
      // ○の選手が1人でもいる予定は「参加しますか？」に。答えていない選手を全員出す（［兄弟にも同じ回答］が使えるように）
      if (ok.length) ask.push({ ev: ev, ids: un, ok: ok }); else other.push({ ev: ev, ids: un });
    });
    ask.sort(byStart); other.sort(byStart);
    return { ask: ask, other: other, count: count };
  }

  /** 宿泊の答え忘れの数（v58〜）：未定かまだの夜がある「予定×選手」の数（夜の数ではない。兄弟は選手ごと） */
  function lgPendingCount(events) {
    var n = 0;
    (events || []).forEach(function (ev) { var p = lgPendingOf(ev); S.myAthletes.forEach(function (id) { if (p.some(function (x) { return x.id === id; })) n++; }); });
    return n;
  }

  /** 家族の「行ける日を入力」タブのいちばん上（v54〜）：参加の申し込みの回答待ち。中身の部品は「練習会など」と同じ（下書きも同じ） */
  function renderFamAsk() {
    var box = byId('famAsk');
    if (!box) return;
    // 欄の中で文字を入力中（備考・時間）は描き直さない。欄を離れたら描く（v34・v50 と同じ考え。focusout → renderSafe）
    var fa = document.activeElement;
    if (fa && box.contains(fa) && /^(INPUT|TEXTAREA|SELECT)$/.test(fa.tagName)) { S.deferRender = true; return; }
    var d = S.family && S.upcoming && S.upcoming.data;
    if (!d) { box.hidden = true; box.innerHTML = ''; return; }
    var w = waitList(d.events);
    var anyOpen = d.events.some(function (ev) { return ev.answers && ev.answers.open; });
    var lgN = travelNoticeHtml(d.events) + lgNoticeHtml(d.events);   // 移動（v60〜）と宿泊の答え忘れ（v58〜）を、参加の回答待ちと同じ並びのいちばん上に
    if (!w.count) {
      box.hidden = !anyOpen && !lgN;   // 受付中の予定も宿泊の答え忘れも無いときは何も出さない
      box.className = lgN ? 'fam-ask' : 'fam-ask done';   // 宿泊の答え忘れがある間は、緑の「完了」の形にしない（v58〜 レビュー対応）
      box.innerHTML = lgN + (anyOpen ? '<p class="fam-ask-ok">✓ 参加の申し込みはすべて回答済みです</p>' : '');
      return;
    }
    box.hidden = false;
    box.className = 'fam-ask';
    var who = function (ids) { return S.myAthletes.length > 1 && ids.length < S.myAthletes.length ? '<p class="ask-who">' + ids.map(function (id) { return esc(nameOf(id)); }).join('・') + 'がまだです</p>' : ''; };
    var msg = S.ansMsg && S.ansMsg.kind !== 'busy' ? '<p class="ev-status ' + S.ansMsg.kind + '" role="status">' + esc(S.ansMsg.text) + '</p>' : (S.ansBusy ? '<p class="ev-status busy" role="status">保存中…</p>' : '');
    var h = lgN + '<h3>参加の申し込み：回答待ち ' + w.count + '件</h3>' + msg;
    if (w.ask.length) {
      h += '<h4>参加しますか？</h4><p class="hint">○（行ける）を付けた日に練習会などが決まりました。参加するかを答えてください。</p>' +
        w.ask.map(function (x) { return familyCard(x.ev, x.ids, who(x.ids)); }).join('');
    }
    if (w.other.length) {
      // ○を付けていない日の予定は畳んでおく（カレンダーが下に押し出されないように）。開いた・閉じたは覚えておく
      var n = w.other.reduce(function (t, x) { return t + x.ids.length; }, 0);
      h += '<details class="fam-other"' + (S.famOtherOpen ? ' open' : '') + '><summary>' + (w.ask.length ? 'そのほかの受付中の予定' : '受付中の予定') + '（' + n + '件）</summary>' +
        '<p class="hint">○を付けていない日の予定です。参加するときも、しないときも答えてください。</p>' +
        w.other.map(function (x) { return familyCard(x.ev, x.ids, who(x.ids)); }).join('') + '</details>';
    }
    box.innerHTML = h;
    var det = box.querySelector('details.fam-other');
    if (det) det.addEventListener('toggle', function () { S.famOtherOpen = det.open; });
  }

  function renderTabsBadge() {
    if (!S.family) return;
    var d = S.upcoming && S.upcoming.data;
    var n = d ? waitList(d.events).count + lgPendingCount(d.events) + travelPendingCount(d.events) : 0;   // v60〜：移動がまだの選手も   // v54〜：回答待ち（選手ごと・○を付けていない予定も）の数。v58〜：宿泊の答え忘れ（予定×選手）も
    var b = document.querySelector('.tab[data-tab="events"]');
    if (b) b.textContent = '練習会など' + (n ? '（' + n + '）' : '');
    tabsEdges();
  }

  // ---- 参加の回答（v15〜日ごと＋時間指定）
  //   日ごとに［終日］［時間を指定］［不参加］（v16〜午前・午後はなくした。時間の指定がオフの予定は［参加］［不参加］だけ）。
  //   日ごとの備考（v16〜）は管理者（城）だけが見る。
  //   選んだ内容は下書き（S.ansDraft）に置き、［この内容で保存］で保存。［全部の日に終日で参加］［兄弟にも同じ回答］はすぐ保存。

  var KIND_FULL = [['終日', '終日'], ['時間', '時間を指定'], ['不参加', '不参加']];
  var ANSWER_NOTE_MAX = 200;
  var KIND_SIMPLE = [['終日', '参加'], ['不参加', '不参加']];

  // ---- 移動（v60〜・城さん了承 2026-12-10）：移動の質問がオンの予定だけ。参加（終日・時間）の日を選んだ選手に「城さんと一緒／各自」を1つ聞く
  var TRAVEL_OPTS = [['城と一緒', '城さんと一緒'], ['各自', '各自で移動']];
  function travelOn(ev) { return !!(ev.answers && ev.answers.travel && ev.answers.travel.on); }
  function draftJoins(ev, dr) { return ansDates(ev).some(function (d) { return dr[d] && (dr[d].k === '終日' || dr[d].k === '時間'); }); }
  /** 移動がまだの選手（参加すると保存したのに、移動を選んでいない）。受付中の予定だけ */
  function travelPendingOf(ev) {
    if (!travelOn(ev) || !ev.answers.open) return [];
    return S.myAthletes.filter(function (id) { var m = ev.answers.mine[id]; return m && m.a === '参加する' && !m.travel; });
  }
  function travelNoticeHtml(events) {
    var rows = [];
    (events || []).forEach(function (ev) {
      var ids = travelPendingOf(ev);
      if (!ids.length) return;
      rows.push('<li><button type="button" class="lg-jump" data-lgjump="' + esc(ev.key) + '" data-jumpto="ans">' +
        '<span class="lg-jump-k">移動がまだ選ばれていません：' + esc(ev.title) + '</span>' +
        '<span class="lg-jump-ps">' + (S.myAthletes.length > 1 ? esc(ids.map(nameOf).join('・')) : '「城さんと一緒」か「各自で移動」を選んでください') + '</span><span class="lg-jump-go" aria-hidden="true">›</span></button></li>');
    });
    return rows.length ? '<section class="lg-notice tv-notice" role="status"><h3>⚠ 移動の回答を確かめてください</h3><ul>' + rows.join('') + '</ul></section>' : '';
  }
  function travelPendingCount(events) { return (events || []).reduce(function (n, ev) { return n + travelPendingOf(ev).length; }, 0); }

  /** 参加の回答を聞く日（v56〜）：オフ日を除いた日。オフ日は「オフ」とだけ出し、回答は聞かない */
  function ansDates(ev) {
    var off = (ev.answers && ev.answers.offDays) || ev.offDays || [];
    return ev.dates.filter(function (d) { return off.indexOf(d) < 0; });
  }
  function offOf(ev) { return (ev.answers && ev.answers.offDays) || ev.offDays || []; }
  /** 「オフ：1/8（金）」の表示（v56〜） */
  function offLine(ev) {
    var off = offOf(ev);
    return off.length ? '<div class="ev-off-line">オフ：' + off.map(function (d) { return md(d) + '（' + WD[weekday(d)] + '）'; }).join('・') + '（練習なし）</div>' : '';
  }

  /** 下書きが保存済みの回答と違うか（選んだのに保存していない日がある） */
  function draftDirty(ev, id) {
    var dr = S.ansDraft && S.ansDraft[ev.key + '|' + id] && draftOf(ev.key, id);   // 手を付けていない古い下書きは作り直してから比べる（v48〜）
    if (!dr || !ev.answers) return false;
    var m = ev.answers.mine[id] || {};
    var saved = m.days || {};
    if (travelOn(ev) && dr._t && dr._t !== (m.travel || '')) return true;   // 移動を選び直した（v60〜）
    return ansDates(ev).some(function (d) {
      var a = dr[d], b = saved[d] || {};
      if (!a || (!a.k && !a.n)) return false;   // 何も選んで・書いていない日は「変更」ではない
      if ((a.n || '') !== (b.n || '')) return true;   // 備考を変えた（v16〜）
      if (!a.k) return false;
      if (a.k !== b.k) return true;
      return a.k === '時間' && (a.s !== (b.s || '') || a.e !== (b.e || ''));
    });
  }

  /** 受付中の予定で、保存していない回答があるか（ほかの画面へ移る・閉じるときに知らせる） */
  function hasUnsavedAnswers() {
    var d = S.family && S.upcoming && S.upcoming.data;
    if (!d) return false;
    return d.events.some(function (ev) {
      return ev.answers && ev.answers.open && S.myAthletes.some(function (id) { return draftDirty(ev, id); });
    });
  }
  var UNSAVED_MSG = 'まだ保存していない参加の回答があります。保存せずにほかの画面へ移りますか？';

  function upcomingEvent(key) {
    var d = S.upcoming && S.upcoming.data;
    return d && d.events.filter(function (x) { return x.key === key; })[0];
  }

  /** 選手の下書き（まだ無ければ保存済みの回答から作る） */
  /** 下書きの置き場（v48〜）：作ったときの形（base）を覚え、手を付けていない下書きは、新しいデータが届いたら作り直す。
   *  入力途中（base と違う）の下書きは消さない。make＝今の保存済みの内容から下書きを作る関数 */
  function draftSlot(store, k, make) {
    S.draftBase = S.draftBase || {};
    var bk = store + '|' + k, cur = S[store][k];
    if (cur && S.draftBase[bk] !== undefined && JSON.stringify(cur) === S.draftBase[bk]) {
      var fresh = make();
      if (JSON.stringify(fresh) !== S.draftBase[bk]) cur = null;   // 手を付けていない・保存済みが変わった → 作り直す
    }
    if (!cur) { cur = S[store][k] = make(); S.draftBase[bk] = JSON.stringify(cur); }
    return cur;
  }

  function draftOf(key, id) {
    S.ansDraft = S.ansDraft || {};
    return draftSlot('ansDraft', key + '|' + id, function () {
      var ev = upcomingEvent(key);
      var m = (ev && ev.answers && ev.answers.mine[id]) || {};
      var dr = {};
      Object.keys(m.days || {}).forEach(function (d) { var v = m.days[d]; dr[d] = { k: v.k, s: v.s || '', e: v.e || '', n: v.n || '' }; });
      if (m.travel) dr._t = m.travel;   // 移動（v60〜）：下書きでは _t に置く（日付と同じ所に置かない）
      return dr;
    });
  }

  function halfHours(win) {
    var out = [];
    var t = function (x) { var p = x.split(':'); return +p[0] * 60 + +p[1]; };
    for (var m = t(win.start); m <= t(win.end); m += 30) out.push(('0' + Math.floor(m / 60)).slice(-2) + ':' + ('0' + m % 60).slice(-2));
    return out;
  }

  /** 下書き → 送る形。足りない日・時間の不備があれば null と理由 */
  function draftDays(ev, dr) {
    var days = [], why = '';
    ansDates(ev).forEach(function (d) {
      var v = dr[d];
      if (!v || !v.k) { why = why || md(d) + 'を選んでください'; return; }
      if (v.k === '時間' && !(v.s && v.e && v.s < v.e)) { why = why || md(d) + 'の時間（始まり・終わり）を選んでください'; return; }
      var x = v.k === '時間' ? { date: d, kind: '時間', start: v.s, end: v.e } : { date: d, kind: v.k };
      x.note = String(v.n || '').slice(0, ANSWER_NOTE_MAX);
      days.push(x);
    });
    return why ? { why: why } : { days: days };
  }

  function answerClick(b) {
    var key = b.dataset.key, id = b.dataset.id, act = b.dataset.ad;
    var ev = upcomingEvent(key);
    if (!ev || !ev.answers) return;
    var dr = draftOf(key, id);
    if (act === 'kind') {
      var date = b.dataset.date, kind = b.dataset.kind;
      if (kind === '時間') {
        var hh = halfHours(ev.answers.window);
        var cur = dr[date] && dr[date].k === '時間' ? dr[date] : null;
        dr[date] = cur || { k: '時間', s: hh[0], e: hh[hh.length - 1], n: (dr[date] && dr[date].n) || '' };
      } else dr[date] = { k: kind, n: (dr[date] && dr[date].n) || '' };   // 備考はそのまま
      S.ansMsg = null;
      renderUpcoming();
      return;
    }
    if (act === 'travel') {   // 移動（v60〜）
      dr._t = b.dataset.v;
      S.ansMsg = null;
      renderUpcoming();
      return;
    }
    // 移動（v60〜 レビュー対応）：質問がオンで、参加の日があるのに移動を選んでいなければ保存しない（サーバーは選ばなくても受け付ける）
    var needTravel = function (joins) { return travelOn(ev) && joins && !dr._t; };
    var travelMsg = function () { S.tvNeed = key + '|' + id; S.ansMsg = { kind: 'ng', text: '⚠ ' + nameOf(id) + '：移動を選んでください（城さんと一緒／各自で移動）' }; renderUpcoming(); };
    if (act === 'allfull') {
      if (needTravel(true)) { ansDates(ev).forEach(function (d) { dr[d] = { k: '終日', n: (dr[d] && dr[d].n) || '' }; }); travelMsg(); return; }   // 全部の日を参加にして、移動を選んでもらう
      var all = {};
      if (dr._t) all._t = dr._t;   // 移動はそのまま
      ansDates(ev).forEach(function (d) { all[d] = { k: '終日', n: (dr[d] && dr[d].n) || '' }; });   // 備考はそのまま。オフ日（v56〜）は除く
      S.ansDraft[key + '|' + id] = all;
      answerEvent(key, [id], ansDates(ev).map(function (d) { return { date: d, kind: '終日', note: all[d].n }; }), all._t);
      return;
    }
    var got = draftDays(ev, dr);
    if (got.why) { S.ansMsg = { kind: 'ng', text: '⚠ ' + nameOf(id) + '：' + got.why }; renderUpcoming(); return; }
    if (needTravel(draftJoins(ev, dr))) { travelMsg(); return; }
    if (act === 'save') answerEvent(key, [id], got.days, draftJoins(ev, dr) ? dr._t : null);
    else if (act === 'sib') {
      var ids = S.myAthletes.slice();
      ids.forEach(function (x) { S.ansDraft[key + '|' + x] = JSON.parse(JSON.stringify(dr)); });
      answerEvent(key, ids, got.days, draftJoins(ev, dr) ? dr._t : null);
    }
  }

  function answerEvent(key, ids, days, travel) {
    var ev = upcomingEvent(key);
    if (!ev) return;
    var month = evMonthOf(ev);   // 期間内の日が無い予定でも止まらない（v49〜）
    S.ansBusy = true;
    S.ansMsg = { kind: 'busy', text: '保存中…' };
    renderUpcoming();
    var body = { month: month, eventKey: key, athleteIds: ids, days: days };
    if (travel && travelOn(ev)) body.travel = travel;   // 移動（v60〜）：選んだときだけ送る（送らなければ今のまま）
    api('answer', body).then(function (r) {
      setUpcoming(r);
      ids.forEach(function (x) { delete S.ansDraft[key + '|' + x]; });   // 保存した内容から作り直す
      S.ansMsg = { kind: 'ok', text: '✓ ' + ev.title + '：' + ids.map(nameOf).join('・') + 'の回答を保存しました' };
      saveCache();   // 端末に残す分も新しくする（v48〜）
    }, function (e) {
      S.ansMsg = { kind: 'ng', text: '⚠ 保存できませんでした：' + e.message };
    }).then(null, function (e) {   // 成功のあとの処理が失敗しても「保存中」を残さない（v49〜）
      S.ansMsg = { kind: 'ng', text: '⚠ 保存の結果を確かめられませんでした：' + ((e && e.message) || '') };
    }).then(function () { S.ansBusy = false; renderUpcoming(); renderTabsBadge(); });
  }

  function savedLabel(ev, m) {
    if (!m || !m.a) return '<span class="muted">未回答</span>';
    var ds = ansDates(ev);
    var n = ds.filter(function (d) { return m.days && m.days[d] && m.days[d].k !== '不参加'; }).length;
    return m.a === '参加する' ? '保存済み：参加' + (ds.length > 1 ? '（' + n + '/' + ds.length + '日）' : '') + (travelOn(ev) ? '・移動：' + (m.travel === '城と一緒' ? '城さんと一緒' : m.travel === '各自' ? '各自' : '未選択') : '') : '保存済み：参加しない';
  }

  function answerBlock(ev, id) {
    var a = ev.answers, m = a.mine[id] || {};
    var dr = draftOf(ev.key, id);
    var dis = S.ansBusy || !a.open ? ' disabled' : '';
    var kinds = a.partial ? KIND_FULL : KIND_SIMPLE;
    var hh = halfHours(a.window);
    var attrs = ' data-key="' + ev.key + '" data-id="' + esc(id) + '"';
    var dirty = a.open && draftDirty(ev, id);
    var h = '<div class="ans-ath' + (dirty ? ' dirty' : '') + '"' + attrs + '><div class="ans-head"><span class="ans-name">' + esc(nameOf(id)) + '</span><small class="ans-saved">' + savedLabel(ev, m) + '</small></div>' +
      '<p class="ans-unsaved" role="status"' + (dirty ? '' : ' hidden') + '>まだ保存していません。［この内容で保存］を押してください</p>' +
      (m.recheck ? '<p class="warn">日時が変わりました。もう一度選んでください（前回：' + esc(m.prev) + '）</p>' : '');
    var offs = offOf(ev);
    ev.dates.forEach(function (d) {
      if (offs.indexOf(d) >= 0) { h += '<div class="ans-day ans-off"><span class="ans-date">' + md(d) + '（' + WD[weekday(d)] + '）</span><span class="ans-off-tag">オフ（練習なし・回答は不要）</span></div>'; return; }   // オフ日（v56〜）
      var v = dr[d] || {};
      h += '<div class="ans-day"><span class="ans-date">' + md(d) + '（' + WD[weekday(d)] + '）</span><div class="ans-kinds">' + kinds.map(function (k) {
        var on = v.k === k[0];
        return '<button type="button" class="ans-k' + (on ? ' on' : '') + (k[0] === '不参加' ? ' no' : '') + '" data-ad="kind" data-date="' + d + '" data-kind="' + k[0] + '"' + attrs + ' aria-pressed="' + on + '"' + dis + '>' + k[1] + '</button>';
      }).join('') + '</div>';
      if (v.k === '時間') {
        var sel = function (f, val) {
          return '<select data-adt="' + f + '" data-date="' + d + '"' + attrs + dis + ' aria-label="' + md(d) + (f === 's' ? 'の始まり' : 'の終わり') + '">' +
            hh.map(function (t) { return '<option' + (t === val ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select>';
        };
        h += '<div class="ans-time">' + sel('s', v.s) + '<span>〜</span>' + sel('e', v.e) + '</div>';
      }
      h += '<input type="text" class="ans-note" data-adn="1" data-date="' + d + '"' + attrs + dis + ' maxlength="' + ANSWER_NOTE_MAX + '" value="' + esc(v.n || '') + '" placeholder="備考（任意。例：10時ごろ合流）" aria-label="' + md(d) + 'の備考">';
      h += '</div>';
    });
    if (travelOn(ev) && draftJoins(ev, dr)) {   // 移動（v60〜）：参加（終日・時間）の日を選んだときだけ聞く。予定全体で1つ
      h += '<div class="ans-travel' + (dr._t ? '' : ' tv-pend') + '"><span class="ans-date">移動' + (dr._t ? '' : '<small class="lg-pend-tag">未選択</small>') + '</span><div class="ans-kinds">' +
        TRAVEL_OPTS.map(function (o) {
          var on = dr._t === o[0];
          return '<button type="button" class="ans-k' + (on ? ' on' : '') + '" data-ad="travel" data-v="' + o[0] + '"' + attrs + ' aria-pressed="' + on + '"' + dis + '>' + o[1] + '</button>';
        }).join('') + '</div>' + (!dr._t && S.tvNeed === ev.key + '|' + id ? '<p class="ans-tv-need" role="alert">⚠ 移動を選んでください（城さんと一緒／各自で移動）。選ぶと保存できます</p>' : '') + '</div>';
    }
    h += '<p class="ans-note-hint">備考は管理者（城）だけが見ます</p>';
    h += '<div class="ans-acts"><button type="button" class="ans-save" data-ad="save"' + attrs + dis + '>この内容で保存</button>' +
      (ansDates(ev).length > 1 ? '<button type="button" class="ans-sub" data-ad="allfull"' + attrs + dis + '>全部の日に' + (a.partial ? '終日で' : '') + '参加</button>' : '') +
      (S.myAthletes.length > 1 ? '<button type="button" class="ans-sub" data-ad="sib"' + attrs + dis + '>兄弟にも同じ回答</button>' : '') + '</div></div>';
    return h;
  }

  /** カードの上の目立つ印（v58〜）：参加：まだの選手あり・宿泊：未定あり・宿泊：まだの夜あり */
  function famFlagsHtml(ev) {
    var f = [];
    if (ansPendingOf(ev)) f.push('参加：まだの選手あり');
    if (travelPendingOf(ev).length) f.push('移動：未選択あり');   // v60〜
    var p = lgPendingOf(ev);
    if (p.some(function (x) { return x.kind === 'まだ'; })) f.push('宿泊：未入力の夜あり');
    if (p.some(function (x) { return x.kind === '未定'; })) f.push('宿泊：未定あり');
    return f.length ? '<div class="fam-flags">' + f.map(function (t) { return '<span class="fam-flag">⚠ ' + t + '</span>'; }).join('') + '</div>' : '';
  }

  /**
   * 家族の予定カードの「今」の1行（v61〜・城さん 2026-12-10）：参加の受付・宿泊・移動を聞いているかを、言葉ではっきり
   *   参加の受付中：答えてください／参加の受付中（回答済み。変えることもできます）／今は参加の受付をしていません（答えられません）
   */
  function famStatusHtml(ev) {
    var a = ev.answers;
    if (!a) return '';
    var lines = [];
    if (a.open) {
      var done = S.myAthletes.length && S.myAthletes.every(function (id) { var m = a.mine[id]; return m && m.a; });
      lines.push('<span class="fs-main is-on">' + (done ? '参加の受付中（回答済み。変えることもできます）' : '参加の受付中：答えてください') + '</span>');
    } else lines.push('<span class="fs-main is-off">今は参加の受付をしていません（答えられません）</span>');   // 受付前か終わったかは分からないので、言い切らない（レビュー対応）
    var asks = [];
    if (ev.lodging) asks.push(ev.lodging.closed ? '宿泊の回答は締め切りました' : '宿泊も聞いています');   // 宿泊は参加の受付とは別（締切まで答えられる）
    if (travelOn(ev) && a.open) asks.push('移動も聞いています（城さんと一緒／各自）');   // 移動は参加と一緒に答えるので、受付中だけ
    if (asks.length) lines.push('<span class="fs-asks">' + asks.join('・') + '</span>');
    return '<div class="fam-status">' + lines.join('') + '</div>';
  }

  function familyCard(ev, asking, note) {
    var a = ev.answers;
    var h = '<article class="ev' + (asking ? ' ask' : '') + '"' + (asking ? '' : ' data-key="' + esc(ev.key) + '"') + '><div class="ev-date">' + evDateLabel(ev) + '</div>' +
      '<h3 class="ev-title">' + esc(ev.title) + '</h3>' + (ev.location ? '<div class="ev-loc">' + esc(ev.location) + '</div>' : '') + offLine(ev) +
      '<div class="badges"><span class="badge type">' + esc(ev.type === '練習' ? '練習会' : ev.type) + '</span>' + (ev.tentative ? '<span class="badge tent">仮</span>' : '') +
      (a ? '<span class="badge ' + (a.open ? 'venue' : 'novenue') + '">' + (a.open ? '参加の受付中' : '受付していない') + '</span>' : '') + '</div>' + famStatusHtml(ev) + famFlagsHtml(ev);
    if (a) {
      h += '<div class="ev-part">参加（1日以上）：' + a.yes.length + '名' + (a.yes.length ? '（' + a.yes.map(function (x) { return esc(x.name); }).join('・') + '）' : '') + '</div>';
      if (a.open) {
        var ids = asking ? asking : S.myAthletes;
        h += '<div class="ans-h">参加の申し込み</div>' + (note || '') + '<div class="ans">' + ids.map(function (id) { return answerBlock(ev, id); }).join('') + '</div>';   // 見出し（v54〜。回答欄の中の並びは変えない）
      }
    }
    if (!asking) h += lodgingHtml(ev);   // 宿泊（v21〜）。「参加しますか？」の欄には出さない（一覧のほうで答える）
    if (!asking) h += talkBtnHtml(ev, talkMonthOf(ev));   // トーク（v30〜）
    return h + '</article>';
  }

  function renderUpcoming() {
    var st = S.upcoming;
    var status = byId('evStatus');
    if (S.ansMsg) { status.textContent = S.ansMsg.text; status.className = 'ev-status ' + S.ansMsg.kind; }
    else if (!st || st.status === 'loading' || st.status === 'cached') { status.textContent = st && st.data ? '最新を確認中…' : '読み込み中…'; status.className = 'ev-status busy'; }
    else if (st.status === 'error') { status.textContent = '⚠ 読み込めませんでした：' + st.error; status.className = 'ev-status ng'; }
    else { status.textContent = ''; status.className = 'ev-status'; }
    byId('evOrphans').innerHTML = '';
    var d = st && st.data;
    if (!d) { byId('evList').innerHTML = ''; renderFamAsk(); return; }
    var ask = askList(d.events);
    var h = travelNoticeHtml(d.events) + lgNoticeHtml(d.events);   // 移動（v60〜）・宿泊の答え忘れ（v58〜）
    if (ask.length) {
      h += '<section class="ask-box"><h3>参加しますか？（' + ask.length + '件）</h3><p class="hint">○（行ける）を付けた日の練習会などです。選手ごとに選んでください。</p>' +
        ask.map(function (x) { return familyCard(x.ev, x.ids); }).join('') + '</section>';
    }
    h += '<h3 class="up-h">これからの練習会・合宿・大会</h3>';
    h += d.events.length ? d.events.map(function (ev) { return familyCard(ev, null); }).join('') : '<p class="muted">これからの練習会・合宿・大会はありません。</p>';
    byId('evList').innerHTML = h;
    renderFamAsk();   // 「行ける日を入力」の上の欄も同じ内容で（v54〜）
  }

  function loadEvents(month, force, fresh) {
    if (S.family) return loadUpcoming(force);
    if (S.me.isAdmin && (!S.cal || force)) loadCalStatus();
    var cur = S.events[month];
    if (cur && (cur.status === 'loading' || (cur.status === 'ok' && !force))) return;
    S.evMsg = null;
    S.events[month] = { status: 'loading', data: cur && cur.data, at: cur && cur.at };
    renderEvents();
    var q = fresh && S.me.isAdmin ? { month: month, fresh: true } : { month: month };
    if (S.me.isAdmin && (S.tab === 'events' || S.tab === 'plan')) q.checkImported = true;   // MICスケジュールの新しい予定の受付（v46〜）
    var t0 = reqTick();
    api('events', q).then(function (r) {
      if (staleSince('ev:' + month, t0)) return;   // 読み込みのあとに保存した → この応答は古い（v49〜）
      S.events[month] = { status: 'ok', data: r, at: Date.now() };
      if (r.autoOpened && r.autoOpened.length) autoOpenedMsg(r.autoOpened);
      saveCache();
    }, function (e) {
      if (staleSince('ev:' + month, t0)) return;
      var msg = e.code === 'bad_request' && /不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です。更新後に「最新にする」を押してください' : e.message;
      S.events[month] = { status: 'error', error: msg, data: cur && cur.data, at: cur && cur.at };
    }).then(function () { if (S.tab === 'events') renderSafe(); else renderEvents(); if (S.tab === 'plan') renderPlanLoaded(); if (S.tab === 'cal') renderCalTab(); });
  }

  /** 予定の読み込みが終わったときの計画の描き直し（v50〜）：1件編集の欄に入力中（日本語の変換中も）なら描き直さず、欄を離れたときに描く */
  function planTyping() {
    var el = document.activeElement, box = byId('plEditor');
    return !!(S.plan && S.plan.ed && !S.plan.bulk && !S.plan.conf && !S.plan.req && el && box && box.contains(el) &&
      (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|time|date|number|)$/.test(el.type || ''))));
  }
  function renderPlanLoaded() {
    if (planTyping()) { S.plan.deferRender = true; return; }
    renderPlan();
  }

  /** MICスケジュールの新しい予定の受付を自動で始めたとき（v46〜）。予定と担当・計画のどちらにも出す */
  function autoOpenedMsg(list) {
    var text = '✓ MICスケジュールの新しい予定' + list.length + '件の参加の受付を始めました（' + list.map(function (x) { return shortDays([x.date]) + ' ' + x.title; }).join('・') + '）';
    S.evMsg = { kind: 'ok', text: text };
    if (S.plan && !S.plan.ed && !S.plan.bulk && !S.plan.conf && !S.plan.req) S.plan.msg = { kind: 'ok', text: text };
  }

  /** 管理者の操作。成功したらサーバーが返した月の予定で描き直す。then は続けて行う操作 */
  // ---------------------------------------------------------------- 受付前の予定をまとめて受付開始（v26〜・管理者だけ）
  //
  // ★ 対象：表示中の月の予定のうち、練習会・合宿・大会で、終了していない受付前のもの（下書き・中止・置き換え済みは除く）
  // ★ 押すと件数と予定名の一覧を出し、［始める］で保存。サーバーでももう一度確かめる（setAnswerOpenMany）

  function bulkOpenTargets(data) {
    var today = todayJst();
    return (data.events || []).filter(function (ev) {
      return ev.answers && !ev.answers.open && !ev.cancelled && !ev.replaced && ev.appStatus !== '下書き' && ev.dates[ev.dates.length - 1] >= today;
    });
  }

  function renderBulkOpen(data) {
    var bar = byId('bulkOpenBar');
    bar.hidden = !S.me.isAdmin;
    if (bar.hidden) return;
    var list = bulkOpenTargets(data);
    var btn = byId('bulkOpenBtn');
    btn.disabled = !list.length || !!S.evBusy;
    btn.textContent = '受付前の予定をまとめて受付開始' + (list.length ? '（' + list.length + '件）' : '');
    byId('bulkOpenInfo').textContent = list.length ? '' : '対象がありません';
    var box = byId('bulkOpenConfirm');
    if (!S.bulkConfirm || !list.length) { box.hidden = true; box.innerHTML = ''; S.bulkConfirm = false; return; }
    box.hidden = false;
    box.innerHTML = '<b>次の' + list.length + '件の参加の受付を始めます</b><ul>' + list.map(function (ev) {
      return '<li>' + esc(evDateLabel(ev) + ' ' + ev.title) + '</li>';
    }).join('') + '</ul><div class="acts"><button type="button" class="primary" data-bulk="go"' + (S.evBusy ? ' disabled' : '') + '>始める</button>' +
      '<button type="button" class="link-btn" data-bulk="cancel">やめる</button></div>';
  }

  function setupBulkOpen() {
    if (!S.me.isAdmin || S.bulkReady) return;
    S.bulkReady = true;
    byId('bulkOpenBtn').addEventListener('click', function () { S.bulkConfirm = true; renderEvents(); });
    byId('bulkOpenConfirm').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-bulk]');
      if (!b) return;
      if (b.dataset.bulk === 'cancel') { S.bulkConfirm = false; renderEvents(); return; }
      var data = (S.events[S.month] || {}).data;
      if (!data || S.evBusy) return;
      var keys = bulkOpenTargets(data).map(function (ev) { return ev.key; });
      if (!keys.length) return;
      var month = S.month;
      S.bulkConfirm = false;
      S.evBusy = true;
      S.evMsg = { kind: 'busy', text: '受付を始めています…' };
      renderEvents();
      api('setAnswerOpenMany', { month: month, eventKeys: keys, open: true }).then(function (r) {
        setEvents(month, r);
        saveCache();
        var b2 = r.bulk || { changed: [], skipped: [] };
        S.evMsg = { kind: 'ok', text: '✓ ' + b2.changed.length + '件の参加の受付を始めました' + (b2.skipped.length ? '（' + b2.skipped.length + '件は変えませんでした：' + b2.skipped.map(function (x) { return (x.title || '不明') + '・' + x.reason; }).join('、') + '）' : '') };
      }, function (e2) {
        S.evMsg = { kind: 'ng', text: '⚠ 受付を始められませんでした：' + (/不明な操作/.test(e2.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e2.message) };
      }).then(function () { S.evBusy = false; renderEvents(); });
    });
  }

  function adminOp(action, payload, then) {
    var month = S.month;
    S.evBusy = true;
    S.evMsg = { kind: 'busy', text: '保存中…' };
    renderEvents();
    var others = [];   // 月をまたぐ予定：ほかの月の分も古くなる（v48〜）
    api(action, Object.assign({ month: month }, payload)).then(function (r) {
      setEvents(month, r);
      others = otherMonthsOf(payload && payload.eventKey, month, r);
      var next = then && then();
      if (next) return api(next.action, Object.assign({ month: month }, next.payload)).then(function (r2) { setEvents(month, r2); });
    }).then(function () {
      saveCache();
      // 保存した予定のプルダウンは、保存後の内容で出し直す
      Object.keys(S.selKeep).forEach(function (k) { if (k.indexOf(':' + payload.eventKey) >= 0) delete S.selKeep[k]; });
      S.evMsg = { kind: 'ok', text: '✓ 保存しました' };
      if (S.cal && S.cal.configured) { S.cal.dirty = true; S.calMsg = null; renderCalBar(); }
    }).then(null, function (e) {   // 成功のあとの処理が失敗しても、ここを通って後片付けまで行く（v49〜）
      S.evMsg = { kind: 'ng', text: '⚠ 保存できませんでした：' + ((e && e.message) || '') };
    }).then(function () {
      S.evBusy = false;
      try {
        var keep = S.evMsg;   // 読み直しで「✓ 保存しました」を消さない
        others.forEach(function (m) { loadEvents(m, true); });   // 予定がかかるほかの月を読み直す（担当・受付などを全部の月でそろえる）
        S.evMsg = keep;
      } catch (e2) { if (window.console) console.error(e2); }
      renderEvents();
    });
  }

  /** その予定がかかる、今の月のほかの月（読み込んだことのある月だけ。読んでいない月は開いたときに読む）（v48〜） */
  function otherMonthsOf(eventKey, month, r) {
    if (!eventKey) return [];
    var ev = ((r && r.events) || []).filter(function (x) { return x.key === eventKey; })[0];
    if (!ev) Object.keys(S.events).some(function (m) {
      var d = S.events[m] && S.events[m].data;
      ev = ((d && d.events) || []).filter(function (x) { return x.key === eventKey; })[0];
      return !!ev;
    });
    var out = [];
    ((ev && ev.dates) || []).forEach(function (d) {
      var m = d.slice(0, 7);
      if (m !== month && out.indexOf(m) < 0 && S.events[m]) out.push(m);
    });
    return out;
  }

  /** その予定の日付すべてでの、スタッフの空き具合 */
  function availOn(staffId, dates) {
    var c = { o: 0, t: 0, x: 0, n: 0, notes: [] };
    dates.forEach(function (d) {
      var v = valueOf(staffId, d);
      if (v.s === '○') c.o++; else if (v.s === '△') { c.t++; if (v.n) c.notes.push(md(d) + ' ' + v.n); } else if (v.s === '×') c.x++; else c.n++;
    });
    var len = dates.length;
    c.free = c.o + c.t > 0;
    c.full = c.o === len;
    if (len === 1) c.label = c.o ? '○' : c.t ? '△' : c.x ? '×' : '未回答';
    else c.label = c.full ? '全日○' : '○' + c.o + (c.t ? '・△' + c.t : '') + '／' + len + '日';
    return c;
  }

  function venueOk(staffId, ev) {
    if (!ev.venue) return true;
    var r = S.roles[staffId];
    return !!(r && r.venues && r.venues.indexOf(ev.venue) >= 0);
  }

  function nameOf(id) {
    var st = S.staff.filter(function (x) { return x.staffId === id; })[0];
    return st ? st.name : id;
  }

  function evDateLabel(ev) {
    var d = ev.dates, f = d[0], l = d[d.length - 1];
    var s = md(f) + '（' + WD[weekday(f)] + '）';
    var range = md(l) + '（' + WD[weekday(l)] + '）';
    if (d.length > 1) {
      if (ev.allDay) return s + '〜' + range + d.length + '日間';
      // 時刻のある複数日の予定（計画タブで作る予定など）は毎日同じ時間として出す（［時間を指定］で選べる範囲と同じ）
      return s + '〜' + range + d.length + '日間・各日 ' + ev.start.slice(11) + '–' + ev.end.slice(11);
    }
    return ev.allDay ? s + ' 終日' : s + ' ' + ev.start.slice(11) + '–' + ev.end.slice(11);
  }

  function renderEvents() {
    if (!S.me) return;
    if (S.family) return renderUpcoming();
    var st = S.events[S.month];
    var status = byId('evStatus');
    if (S.evMsg) { status.textContent = S.evMsg.text; status.className = 'ev-status ' + S.evMsg.kind; }
    else if (st && st.status === 'loading') { status.textContent = st.data ? clock(st.at) + '時点の内容・最新を確認中…' : '読み込み中…'; status.className = 'ev-status busy'; }
    else if (st && st.status === 'cached') { status.textContent = clock(st.at) + '時点の内容'; status.className = 'ev-status busy'; }
    else if (st && st.status === 'error') {
      status.textContent = st.data ? '⚠ 最新を取得できませんでした。前回開いたときの内容です（' + clock(st.at) + '時点）' : '⚠ 読み込めませんでした：' + st.error;
      status.className = 'ev-status ng';
    }
    else { status.textContent = ''; status.className = 'ev-status'; }
    var data = st && st.data;
    var fbar = byId('evFoldBar');
    if (fbar) fbar.hidden = true;   // 予定が無い月・読み込み前は出さない（v58〜 レビュー対応）
    if (!data || data.month !== S.month) { byId('evList').innerHTML = ''; byId('evOrphans').innerHTML = ''; return; }

    // 要確認：割り当て済みなのに予定が見つからない（削除・日時変更）
    var oh = '';
    if (data.orphans.length) {
      oh = '<div class="orphans"><h3>⚠ 要確認：カレンダーで予定が消えたか、日時が変わりました</h3><ul>' + data.orphans.map(function (o) {
        var btns = S.me.isAdmin ? (o.moved ? '<button type="button" class="mini" data-act="relink" data-key="' + o.key + '" data-to="' + o.moved.key + '" data-staff="' + esc(o.staffId) + '" data-role="' + esc(o.role) + '">新しい日時に付け直す</button>' : '') +
          '<button type="button" class="mini ghost" data-act="unassign" data-key="' + o.key + '" data-staff="' + esc(o.staffId) + '" data-role="' + esc(o.role) + '">外す</button>' : '';
        return '<li><b>' + esc(o.title) + '</b>（元の日時 ' + esc(o.start) + '）— ' + esc(nameOf(o.staffId)) + '（' + (ROLE_SHORT[o.role] || esc(o.role)) + '）' +
          (o.moved ? '<br><span class="moved">→ 新しい日時 ' + esc(o.moved.start) + '</span>' : '<br><span class="moved">→ 見つかりません（削除された可能性）</span>') + ' ' + btns + '</li>';
      }).join('') + '</ul></div>';
    }
    byId('evOrphans').innerHTML = oh;
    renderBulkOpen(data);

    var list = data.events;
    if (S.family) {   // 家族は「これから」の予定だけ
      var today = todayJst();
      list = list.filter(function (ev) { return ev.dates[ev.dates.length - 1] >= today; });
    }
    if (!list.length) { byId('evList').innerHTML = '<p class="muted">' + (S.family ? 'この月のこれからの練習会・合宿・大会はありません。' : 'この月の予定はありません。') + '</p>'; return; }
    if (fbar) fbar.hidden = !!S.family;   // v58〜：［すべて開く］［すべて閉じる］（一覧の上。家族には出さない）
    byId('evList').innerHTML = list.map(renderEventCard).join('');
    // 選んだだけでまだ保存していないプルダウンは、描き直しても選んだ値のままにする
    byId('evList').querySelectorAll('select[data-keep]').forEach(function (sel) {
      var v = S.selKeep[sel.dataset.keep];
      if (v != null && Array.prototype.some.call(sel.options, function (o) { return o.value === v; })) sel.value = v;
      if (sel.name === 'type') syncAbsentPick(sel);
    });
  }

  // ================================================================ 計画（v14〜・管理者だけ）
  //
  // 空き（スタッフ・選手の○の人数）を見たまま期間を選び、予定を作って担当を決める。
  // ★ 作った予定は app_events（アプリでだけ編集）。下書きは管理者だけに見え、カレンダーに反映しない。
  // ★ 既存のカレンダーの予定（読むだけ）とアプリの予定は帯の色で、下書きは点線で見分ける。
  // ★ 予定の説明文（選手名）はサーバーがそもそも返さない。

  var PLAN_TYPES = [['練習', '練習会'], ['合宿', '合宿'], ['大会', '大会'], ['一般レッスン', '一般レッスン'], ['不在', '不在']];
  var PARTIAL_DEFAULT = { '練習': true, '合宿': false, '大会': false };   // 時間の指定（最初の値。v15〜）
  var ROLES_BY_TYPE = { '練習': ['coaching'], '合宿': ['coaching', 'escort'], '大会': ['escort'], '一般レッスン': ['lesson'], '不在': [] };
  var CAT_LABEL = { full: '全日○', part: '一部○', maybe: '△あり', none: '未回答', ng: '×' };
  var CAT_ORDER = ['full', 'part', 'maybe', 'none', 'ng'];

  function setupPlan() {
    if (!S.me.isAdmin) return;
    S.plan = { start: null, end: null, pick: 'start', view: 'staff', ed: null, busy: false, msg: null };
    byId('plCal').addEventListener('click', function (e) {
      var b = e.target.closest('[data-date]');
      if (b) planTap(b.dataset.date);
    });
    byId('plReload').addEventListener('click', function () {
      refreshBoot();
      planMonths().forEach(function (m) { loadEvents(m, true, true); });
    });
    var tab = byId('tab-plan');
    tab.addEventListener('click', planClick);
    tab.addEventListener('change', planChange);
    tab.addEventListener('input', function (e) {
      var f = e.target.dataset && e.target.dataset.ed;
      if (f && S.plan.ed && (f === 'name' || f === 'memo' || f === 'calDesc')) S.plan.ed[f] = e.target.value;
      var fb = e.target.dataset && e.target.dataset.pb;   // まとめて登録（v41〜）：打つたびに同じ名前の印を付け直す
      if (fb && S.plan.bulk && (fb === 'name' || fb === 'memo' || fb === 'calDesc')) { S.plan.bulk[fb] = e.target.value; if (fb === 'name') renderBulkDates(); }
    });
  }

  function addDays(d, n) {
    var p = parts(d);
    var x = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
    return x.getUTCFullYear() + '-' + ('0' + (x.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + x.getUTCDate()).slice(-2);
  }
  var DATES_MAX = 62;   // 1件の予定・期間の表に出す日数の上限（サーバーの「期間は62日まで」と同じ）
  function datesBetween(a, b) {
    var out = [];
    for (var d = a; d <= b && out.length < DATES_MAX; d = addDays(d, 1)) out.push(d);
    return out;
  }
  /** 本当の日数（打ち切らない）。日付の形でなければ 0 */
  function dayCount(a, b) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a || '') || !/^\d{4}-\d{2}-\d{2}$/.test(b || '') || b < a) return 0;
    return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000) + 1;
  }
  /** 62日で打ち切ったときの知らせ（v50〜）。打ち切っていなければ空 */
  function cutNote(a, b) {
    var n = dayCount(a, b);
    return n > DATES_MAX ? '<span class="warn cut-note">期間が' + n + '日あります。出しているのは最初の' + DATES_MAX + '日（' + md(addDays(a, DATES_MAX - 1)) + 'まで）です</span>' : '';
  }
  function monthsBetween(a, b) {
    var out = [];
    monthsOf(S.period).forEach(function (m) { if (m >= a.slice(0, 7) && m <= b.slice(0, 7)) out.push(m); });
    return out;
  }
  function planMonths() {
    var ms = [S.month];
    var p = S.plan, ed = p && p.ed;
    if (p && p.start) monthsBetween(p.start, p.end || p.start).forEach(function (m) { if (ms.indexOf(m) < 0) ms.push(m); });
    if (ed && ed.startDate && ed.endDate) monthsBetween(ed.startDate, ed.endDate).forEach(function (m) { if (ms.indexOf(m) < 0) ms.push(m); });
    var bk = p && p.bulk;   // まとめて登録（v41〜）：同じ名前の予定を見るため、期間と足した日の月も読む
    if (bk) bulkAllDates(bk).concat(bk.from && bk.to ? [bk.from, bk.to] : []).forEach(function (d) { var m = d.slice(0, 7); if (ms.indexOf(m) < 0 && inPeriod(d)) ms.push(m); });
    return ms;
  }
  function inPeriodDate(d) { return /^\d{4}-\d{2}-\d{2}$/.test(d) && inPeriod(d); }

  /** 読み込んだ月の予定（同じ予定は1つ）。置き換え済みは出さない */
  function planEvents() {
    var out = [], seen = {};
    Object.keys(S.events).forEach(function (m) {
      var e = S.events[m];
      ((e && e.data && e.data.events) || []).forEach(function (ev) {
        if (seen[ev.key] || ev.replaced) return;
        seen[ev.key] = true;
        out.push(ev);
      });
    });
    out.sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : 0; });
    return out;
  }

  /** 1回目のタップで開始日、2回目で終了日（前の日を押したら入れ替える） */
  function planTap(d) {
    var p = S.plan;
    if (p.pick === 'start' || !p.start) { p.start = d; p.end = d; p.pick = 'end'; }
    else { if (d < p.start) { p.end = p.start; p.start = d; } else p.end = d; p.pick = 'start'; }
    p.msg = null;
    renderPlan();
  }

  /** 期間の○△×の分け方：全日○／一部○／△あり／未回答／× */
  function planCat(valFn, id, dates) {
    var o = 0, t = 0, x = 0, n = 0;
    dates.forEach(function (d) { var s = valFn(id, d).s; if (s === '○') o++; else if (s === '△') t++; else if (s === '×') x++; else n++; });
    var cat = o === dates.length ? 'full' : o ? 'part' : t ? 'maybe' : n === dates.length ? 'none' : 'ng';
    return { cat: cat, o: o, t: t, x: x, n: n, days: dates.length };
  }
  function athVal(id, d) { var m = (S.aAvail || {})[id]; return (m && m[d]) || { s: '', n: '' }; }
  function staffVal(id, d) { return valueOf(id, d); }
  function planBreak(dates) {
    var b = function (list, idOf, valFn) {
      var out = { full: [], part: [], maybe: [], none: [], ng: [] };
      list.forEach(function (x) { var c = planCat(valFn, idOf(x), dates); out[c.cat].push({ name: x.name, c: c }); });
      return out;
    };
    return {
      staff: b(S.staff, function (x) { return x.staffId; }, staffVal),
      ath: b(S.athletes || [], function (x) { return x.athleteId; }, athVal)
    };
  }
  function breakLine(br, short) {
    return CAT_ORDER.filter(function (k) { return !short || br[k].length; }).map(function (k) { return CAT_LABEL[k] + ' ' + br[k].length; }).join('・') || 'なし';
  }

  /** スタッフの役割順：コーチング → 一般レッスン → 大会引率（希望・可能な最初の役割）→ 未登録 */
  function staffByRole() {
    var order = ['coaching', 'lesson', 'escort'];
    return S.staff.map(function (st, i) {
      var r = S.roles[st.staffId];
      var g = 3;
      if (r) order.some(function (k, j) { if (ROLE_TOP[k].indexOf(r[k]) >= 0) { g = j; return true; } return false; });
      return { st: st, i: i, g: g };
    }).sort(function (a, b) { return a.g - b.g || a.i - b.i; });
  }

  function renderPlan() {
    if (!S.me || !S.me.isAdmin || !S.plan || S.tab !== 'plan') return;
    planMonths().forEach(function (m) { if (!S.events[m] || S.events[m].status === 'cached') loadEvents(m); });   // 前回の分（端末に残した分）は最新を読み直す（v47〜）
    var p = S.plan;
    var st = byId('plStatus');
    var cur = S.events[S.month];
    if (p.msg) { st.innerHTML = p.msg.html || esc(p.msg.text); st.className = 'ev-status ' + p.msg.kind; }
    else if (!cur || cur.status === 'loading') { st.textContent = '予定を読み込み中…'; st.className = 'ev-status busy'; }
    else if (cur.status === 'error') { st.textContent = '⚠ 予定を読み込めませんでした：' + cur.error; st.className = 'ev-status ng'; }
    else { st.textContent = ''; st.className = 'ev-status'; }
    var editing = !!p.ed || !!p.bulk || !!p.conf || !!p.req;
    byId('plMain').hidden = editing;
    byId('plEditor').hidden = !editing;
    if (p.req) { renderPlanReq(); return; }   // Coworkからの依頼（v44〜）
    if (p.conf) { renderPlanConf(); return; }   // 下書きをまとめて確定（v43〜）
    if (p.bulk) {
      // 名前・メモを打っている途中に予定の読み込みが終わったら、入力欄はそのまま（日の一覧と印だけ描き直す）
      var ae = document.activeElement;
      if (ae && ae.dataset && /^(name|memo)$/.test(ae.dataset.pb || '') && byId('pbDates') && !p.bulk.confirm) { renderBulkDates(); return; }
      renderPlanBulk(); return;
    }
    if (editing) { renderPlanEditor(); return; }
    renderPlanCal();
    renderPlanDetail();
  }

  function renderPlanCal() {
    var p = S.plan;
    var days = daysOf(S.month);
    var evs = planEvents();
    var today = todayJst();
    var nAth = (S.athletes || []).length;
    var h = '';
    for (var i = 0; i < weekday(days[0]); i++) h += '<span class="blank"></span>';
    days.forEach(function (d) {
      var so = S.staff.filter(function (x) { return valueOf(x.staffId, d).s === '○'; }).length;
      var ao = (S.athletes || []).filter(function (x) { return athVal(x.athleteId, d).s === '○'; }).length;
      var mine = evs.filter(function (ev) { return ev.dates.indexOf(d) >= 0; });
      var w = weekday(d);
      var cls = ['pl-day'];
      if (w === 0 || HOLIDAYS[d]) cls.push('sun'); else if (w === 6) cls.push('sat');
      if (p.start && d >= p.start && d <= (p.end || p.start)) cls.push('in-range');
      if (d === p.start) cls.push('r-start');
      if (d === (p.end || p.start)) cls.push('r-end');
      if (d === today) cls.push('today');
      h += '<button type="button" class="' + cls.join(' ') + '" data-date="' + d + '" aria-label="' + esc(longDate(d) + ' スタッフ○' + so + '人 選手○' + ao + '人' + mine.map(function (ev) { return '・' + ev.title; }).join('')) + '">' +
        '<span class="dn">' + parts(d)[2] + '</span>' +
        '<span class="cnt"><i>ス</i>' + so + '/' + S.staff.length + '</span>' +
        '<span class="cnt"><i>選</i>' + ao + '/' + nAth + '</span>' +
        mine.slice(0, 2).map(function (ev) {
          return '<span class="band ' + bandClass(ev) + '">' + esc(ev.title) + '</span>';
        }).join('') + (mine.length > 2 ? '<span class="band more">+' + (mine.length - 2) + '</span>' : '') +
        '</button>';
    });
    byId('plCal').innerHTML = h;
  }

  function bandClass(ev) {
    var gc = ev.color !== undefined && NO_COLOR_TYPES.indexOf(ev.type) < 0 ? ' gc-' + (ev.color || '0') : '';   // 色（v47〜）
    if (ev.cal === 'アプリ') return 'b-app' + gc + (ev.appStatus === '下書き' ? ' b-draft' : '') + (ev.cancelled ? ' b-cancel' : '');
    return 'b-cal' + gc + (ev.cancelled ? ' b-cancel' : '');
  }

  /** 色の確認（v47〜）：［カレンダーに反映］の前に、終わっていない予定の色・自動か手で変えたか・理由を一覧で見る */
  function loadColorCheck() {
    var box = byId('ccList'), msg = byId('ccMsg');
    msg.textContent = '読み込み中…'; msg.className = 'ev-status busy';
    api('colorCheck', {}).then(function (r) {
      var items = r.items || [];
      msg.textContent = items.length + '件（終わっていない予定）。Google カレンダーの色は［カレンダーに反映］を押したときに変わります。'; msg.className = 'ev-status';
      box.innerHTML = items.length ? '<ul class="cc-list">' + items.map(function (x) {
        return '<li><span class="cc-sw gc-' + (x.color || '0') + '"></span><span class="cc-main"><b>' + esc(shortDays([x.date]) + (x.end !== x.date ? '〜' + shortDays([x.end]) : '') + ' ' + x.title) + '</b>' +
          (x.draft ? ' <span class="badge draft">下書き（反映しない）</span>' : '') +
          '<small>' + esc(x.colorName) + '・' + (x.manual ? '<b class="cc-manual">手で変えた色</b>（自動なら' + esc(x.autoName) + '）' : '自動：' + esc(x.group) + '（' + esc(x.reason) + '）') +
          '・' + esc(x.cal === 'アプリ' ? 'アプリの予定' : x.cal === 'スケジュール' ? 'MICスケジュール' : x.cal === 'レッスン' ? 'MICレッスン' : x.cal) + '</small></span></li>';
      }).join('') + '</ul>' : '<p class="hint">終わっていない予定はありません。</p>';
    }, function (e) {
      msg.textContent = '⚠ 読めませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message); msg.className = 'ev-status ng';
    });
  }

  // ---------------------------------------------------------------- 予定の色（v47〜・城さん確定 2026-11-12）
  // ★ Google カレンダーの予定の色（1〜11）と同じ色。色なし（O-air・八尾・大阪Kings・そのほか）はスレート（B級のバジルと見分けるため）
  // ★ 色の決まりはサーバー（autoColorOf）と同じ。画面では新しい予定の「自動（今は◯◯）」を出すためにだけ使う
  var GC = { '1': ['ラベンダー', '#7986cb'], '2': ['セージ', '#33b679'], '3': ['ブドウ', '#8e24aa'], '4': ['フラミンゴ', '#e67c73'], '5': ['バナナ', '#f6bf26'], '6': ['ミカン', '#f4511e'],
    '7': ['ピーコック', '#039be5'], '8': ['グラファイト', '#616161'], '9': ['ブルーベリー', '#3f51b5'], '10': ['バジル', '#0b8043'], '11': ['トマト', '#d50000'] };
  var NO_COLOR_TYPES = ['不在', '一般レッスン'];
  var COLOR_GROUPS = [['3', 'A級以上の大会'], ['10', 'B級の大会'], ['9', '合宿・遠征'], ['4', 'さのさかWJ・白馬'], ['5', 'S-air'], ['', 'O-air・八尾・大阪Kings・そのほか']];
  function gcName(c) { return c === 'なし' || !c ? '色なし' : (GC[c] ? GC[c][0] : c); }
  function colorNormJs(t) { t = String(t || ''); try { t = t.normalize('NFKC'); } catch (e) {} return t; }
  function hasTok(t, ch) { return new RegExp('(^|[^A-Za-z])' + ch + '(?![A-Za-z])').test(colorNormJs(t)); }
  function autoColorJs(o) {
    if (NO_COLOR_TYPES.indexOf(o.type) >= 0) return '';
    var name = o.name || o.title || '';
    if (o.type === '大会') return hasTok(name, 'B') && !hasTok(name, 'A') ? '10' : '3';
    if (o.type === '合宿' || /遠征/.test(name)) return '9';
    var v = o.venue || '', tx = colorNormJs(name).toLowerCase();
    if (v === '白馬' || v === '佐野坂') return '4';
    if (v === 'S-air') return '5';
    if (v === 'O-air') return '';
    if (/(白馬|八方|はくば|hakuba|さのさか|佐野坂|サノサカ)/.test(tx)) return '4';
    if (/(^|[^a-z])s[\s\-・_]?air/.test(tx)) return '5';
    return '';
  }
  /** 色を選ぶ欄（自動・色なし・11色）。attr は ed（予定の編集）か pb（まとめて登録） */
  function colorPickerHtml(attr, cur, auto, name) {
    var opt = function (v, label, sw) {
      return '<label class="cp-opt"><input type="radio" name="' + name + '" data-' + attr + '="color" value="' + esc(v) + '"' + (cur === v ? ' checked' : '') + '>' +
        '<span class="cp-sw gc-' + sw + '"></span>' + esc(label) + '</label>';
    };
    return '<fieldset class="cp"><legend>色（アプリとGoogleカレンダー）</legend>' +
      opt('', '自動（今は' + gcName(auto) + '）', auto || '0') + opt('なし', '色なし', '0') +
      Object.keys(GC).map(function (k) { return opt(k, GC[k][0], k); }).join('') + '</fieldset>';
  }

  function renderPlanDetail() {
    var p = S.plan, el = byId('plDetail');
    if (!p.start) { el.innerHTML = '<p class="hint pl-pick">日付を2回タップして期間を選んでください（1回目＝開始日、2回目＝終了日。1日だけなら同じ日を2回）。</p>'; return; }
    var end = p.end || p.start;
    var dates = datesBetween(p.start, end);
    var br = planBreak(dates);
    var lim = S.period ? { min: S.period.start + '-01', max: periodLastDay() } : {};
    var h = '<div class="pl-detail">' +
      '<div class="pl-range"><label>開始日 <input type="date" data-pd="start" value="' + p.start + '" min="' + lim.min + '" max="' + lim.max + '"></label>' +
      '<label>終了日 <input type="date" data-pd="end" value="' + end + '" min="' + lim.min + '" max="' + lim.max + '"></label>' +
      '<span class="muted">' + dates.length + '日間' + (p.pick === 'end' ? '（終了日をタップ）' : '') + '</span>' + cutNote(p.start, end) + '</div>';
    h += '<div class="pl-break">' + breakBox('スタッフ', br.staff, S.staff.length) + breakBox('選手', br.ath, (S.athletes || []).length) + '</div>';
    // 日別の○△×
    h += '<div class="pl-view" role="radiogroup" aria-label="表に出す人"><label><input type="radio" name="plView" value="staff"' + (p.view === 'staff' ? ' checked' : '') + '> スタッフ（役割順）</label>' +
      '<label><input type="radio" name="plView" value="ath"' + (p.view === 'ath' ? ' checked' : '') + '> 選手</label></div>';
    h += '<div class="grid-wrap pl-grid-wrap"><table class="grid pl-grid"><thead><tr><th class="corner">' + (dates.length) + '日</th>' +
      dates.map(function (d) {
        var w = weekday(d);
        return '<th class="dh ' + ((w === 0 || HOLIDAYS[d]) ? 'sun' : w === 6 ? 'sat' : '') + '"><span>' + (+d.slice(5, 7)) + '/' + (+d.slice(8, 10)) + '<small>' + WD[w] + '</small></span></th>';
      }).join('') + '</tr></thead><tbody>';
    var rows = p.view === 'ath'
      ? (S.athletes || []).map(function (a) { return { id: a.athleteId, name: a.name, val: athVal, tag: '' }; })
      : staffByRole().map(function (x) { return { id: x.st.staffId, name: x.st.name, val: staffVal, tag: ['コーチ', 'レッスン', '引率', '—'][x.g] }; });
    rows.forEach(function (r) {
      h += '<tr><th class="nm">' + esc(r.name) + (r.tag ? '<small class="rt">' + r.tag + '</small>' : '') + '</th>' + dates.map(function (d) {
        var v = r.val(r.id, d);
        return '<td class="' + STATUS_CLASS[v.s] + '"' + (v.n ? ' title="' + esc(v.n) + '"' : '') + '>' + esc(v.s) + (v.n ? '<i class="nd"></i>' : '') + '</td>';
      }).join('') + '</tr>';
    });
    if (!rows.length) h += '<tr><td>' + (p.view === 'ath' ? '選手がまだ登録されていません' : '') + '</td></tr>';
    h += '</tbody></table></div>';
    // 期間に重なる予定
    var over = planEvents().filter(function (ev) { return ev.dates.some(function (d) { return d >= p.start && d <= end; }); });
    h += '<h3 class="pl-h">この期間の予定（' + over.length + '件）</h3>';
    h += over.length ? '<ul class="pl-evs">' + over.map(function (ev) {
      return '<li class="' + bandClass(ev) + '"><span class="pl-ev-date">' + evDateLabel(ev) + '</span> <b>' + esc(ev.title) + '</b> ' +
        '<span class="badge type">' + esc(ev.type === '練習' ? '練習会' : ev.type) + '</span>' +
        (ev.cal === 'アプリ' ? '<span class="badge app">アプリ</span>' + (ev.appStatus !== '確定' ? '<span class="badge ' + (ev.appStatus === '下書き' ? 'draft' : 'tent') + '">' + esc(ev.appStatus) + '</span>' : '') +
          ' <button type="button" class="mini" data-pa="edit" data-key="' + ev.key + '">開く</button>'
          : '<span class="badge calsrc">' + (ev.cal === 'レッスン' ? 'MICレッスン' : ev.cal === 'Deacon' ? 'Deacon' : 'MICスケジュール') + '（読むだけ）</span>') +
        '</li>';
    }).join('') + '</ul>' : '<p class="muted">重なる予定はありません。</p>';
    h += '<button type="button" class="primary pl-create" data-pa="create">この期間で予定を作る</button></div>';
    el.innerHTML = h;
  }

  function breakBox(label, br, total) {
    return '<div class="pl-bk"><b>' + label + '（' + total + '人）</b><ul>' + CAT_ORDER.map(function (k) {
      return '<li class="k-' + k + '"><span class="kl">' + CAT_LABEL[k] + '</span><span class="kn">' + br[k].length + '</span>' +
        (br[k].length ? '<small>' + br[k].map(function (x) { return esc(x.name); }).join('・') + '</small>' : '') + '</li>';
    }).join('') + '</ul></div>';
  }

  function newOpId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }

  /** 入力の中身の写し（v50〜）：開いたときと比べて、変更があるかを見る。画面の都合の値（確認中・開いている月など）は入れない */
  var SIG_SKIP = { snap: 1, opId: 1, confirm: 1, calMonth: 1, openDay: 1, ansAsk: 1, orig: 1, ansStats: 1 };
  function formSig(o) { return JSON.stringify(o, function (k, v) { return SIG_SKIP[k] ? undefined : v; }); }
  function formDirty(o) { return !!(o && o.snap !== undefined && formSig(o) !== o.snap); }
  var DISCARD_MSG = '変更した内容があります。保存せずに戻りますか？';

  function openPlanEditor(ed) {
    ed.opId = newOpId();
    // まとめて登録・まとめて確定・Coworkからの依頼を開いたままでも、編集画面を前に出す（v50〜。前は裏に隠れた）
    S.plan.bulk = null; S.plan.conf = null; S.plan.req = null;
    S.plan.ed = ed;
    S.plan.msg = null;
    S.tab = 'plan';
    renderAll();
    ed.snap = formSig(ed);   // 描いたあと（初期値が入ったあと）の形を覚える
    window.scrollTo(0, 0);
  }

  function openPlanEditorFor(key) {
    var ev = planEventsAll().filter(function (x) { return x.key === key; })[0];
    if (!ev || ev.cal !== 'アプリ') return;
    if (formDirty(S.plan.bulk) && !window.confirm('まとめて登録に入力中の内容があります。消して、この予定の編集に移りますか？')) return;   // v50〜
    var t = function (s) { return s.length > 10 ? s.slice(11, 16) : ''; };
    var assign = {};
    var assignDays = {};
    ev.assigned.forEach(function (a) { (assign[a.staffId] = assign[a.staffId] || []).push(a.role); if (a.days) assignDays[a.staffId] = a.days.slice(); });
    if (!S.plan.start) { S.plan.start = ev.dates[0]; S.plan.end = ev.dates[ev.dates.length - 1]; }
    openPlanEditor({
      id: ev.appId, status: ev.appStatus, type: ev.type, name: ev.title, venue: ev.venue || '',
      startDate: ev.dates[0], endDate: ev.dates[ev.dates.length - 1], allDay: ev.allDay,
      startTime: t(ev.start), endTime: t(ev.end), memo: ev.memo || '', calDesc: ev.calDesc || '', color: ev.colorSet || '', assign: assign, assignDays: assignDays, people: (ev.absentees || []).slice(),
      partial: ev.answers ? ev.answers.partial : undefined,
      // 参加の回答（v45〜）：開いたときの日時と、今の回答（選手の数・家庭の数）
      orig: { startDate: ev.dates[0], endDate: ev.dates[ev.dates.length - 1], allDay: ev.allDay, startTime: t(ev.start), endTime: t(ev.end) },
      ansStats: answerStatsOf(ev),
      lodging: ev.lodging ? { on: true, lodgingId: ev.lodging.id, nights: ev.lodging.nights.slice(), deadline: ev.lodging.deadline || '', newL: Object.assign({}, LG_EMPTY, { kind: '遠征先' }),
        unitPrice: ev.lodging.billing ? ev.lodging.billing.unitPrice : 3500, showFamily: !!(ev.lodging.billing && ev.lodging.billing.showFamily) } : undefined
    });
    if (!S.lodgings) loadLodgings(function () { if (S.plan.ed) renderPlanEditor(); });
  }
  /** 置き換え済みも含めて探す（予定と担当から開くとき） */
  function planEventsAll() {
    var out = [];
    Object.keys(S.events).forEach(function (m) { var e = S.events[m]; ((e && e.data && e.data.events) || []).forEach(function (ev) { out.push(ev); }); });
    return out;
  }

  function planClick(e) {
    var pq = e.target.closest('[data-pq]');
    if (pq && pq.tagName === 'BUTTON' && S.plan.req) { if (!pq.disabled) reqClick(pq); return; }   // Coworkからの依頼（v44〜）
    var pc = e.target.closest('[data-pc]');
    if (pc && pc.tagName === 'BUTTON' && S.plan.conf) { if (!pc.disabled) confClick(pc); return; }   // 下書きをまとめて確定（v43〜）
    var pb = e.target.closest('[data-pb]');
    if (pb && pb.tagName === 'BUTTON' && S.plan.bulk) { if (!pb.disabled) bulkClick(pb); return; }   // まとめて登録（v41〜）
    var b = e.target.closest('[data-pa]');
    if (!b || b.disabled) return;
    var p = S.plan, act = b.dataset.pa;
    if (act === 'create') {
      openPlanEditor({ id: null, status: '', type: '練習', name: '', venue: '', startDate: p.start, endDate: p.end || p.start, allDay: true, startTime: '', endTime: '', memo: '', assign: {}, people: [] });
    } else if (act === 'edit') {
      openPlanEditorFor(b.dataset.key);
    } else if (act === 'dup') {
      if (p.busy) return;
      planDuplicate();
    } else if (act === 'requests') {
      openPlanReq();
    } else if (act === 'confirm-drafts') {
      openPlanConf();
    } else if (act === 'bulk') {
      openPlanBulk();
    } else if (act === 'dup-bulk') {
      if (p.busy) return;
      planDupToBulk();
    } else if (act === 'back') {
      if (p.busy) return;
      if (formDirty(p.ed) && !window.confirm(DISCARD_MSG)) return;   // 変更があるときだけ確かめる（v50〜）
      p.ed = null; renderPlan();
    } else if (act === 'role') {
      var ed = p.ed, sid = b.dataset.staff, role = b.dataset.role;
      var cur = ed.assign[sid] = ed.assign[sid] || [];
      var i = cur.indexOf(role);
      ed.assignDays = ed.assignDays || {};
      if (i >= 0) cur.splice(i, 1);
      else {
        // 担当にした直後の来る日：○の日だけ（○が無ければ全日）。別の役割で担当なら同じ日のまま
        if ((!cur.length || !ed.assignDays[sid]) && edHasDates(ed)) ed.assignDays[sid] = defaultAssignDays(sid, datesBetween(ed.startDate, ed.endDate));
        cur.push(role);
      }
      renderPlanEditor();
    } else if (act === 'pday') {
      var e2 = p.ed, s2 = b.dataset.staff, ds = datesBetween(e2.startDate, e2.endDate);
      var cd = (e2.assignDays[s2] || ds).slice(), j = cd.indexOf(b.dataset.day);
      if (j >= 0) cd.splice(j, 1); else cd.push(b.dataset.day);
      if (!cd.length) { p.msg = { kind: 'ng', text: '⚠ 来る日は1日以上選んでください（外すときは役割のボタンをもう一度）' }; renderPlan(); return; }
      e2.assignDays[s2] = cd.sort();
      renderPlanEditor();
    } else if (act === 'save') {
      savePlan(b.dataset.status);
    } else if (act === 'ans-go') {   // 参加の回答の扱いを選んで保存（v45〜）
      var ask = p.ed && p.ed.ansAsk;
      if (ask) savePlan(ask.status, ask.mode);
    } else if (act === 'ans-back') {
      if (p.ed) { p.ed.ansAsk = null; renderPlanEditor(); }
    } else if (act === 'delete') {
      if (p.busy || !window.confirm('この下書きを消します。よろしいですか？（担当も消えます）')) return;
      planOp('deleteAppEvent', { id: p.ed.id }, '下書きを消しました');
    } else if (act === 'goto-events') {
      S.tab = 'events'; renderAll(); loadEvents(S.month);
    }
  }

  function planChange(e) {
    var t = e.target, p = S.plan;
    if (p.bulk) { bulkChange(t); return; }   // まとめて登録（v41〜）
    if (p.req) {
      if (t.dataset.pq === 'pick') { p.req.pick[t.value] = t.checked; renderPlanReq(); }
      else if (t.dataset.pq === 'ans') { p.req.ansModes[t.dataset.id] = t.value === 'keep' ? 'keep' : 'recheck'; }   // v45〜
      return;
    }   // Coworkからの依頼（v44〜）
    if (p.conf && t.dataset.pc === 'autoOpen') { p.conf.autoOpen = t.checked; return; }   // v46〜
    if (p.conf) { if (t.dataset.pc === 'pick') { p.conf.off[t.value] = !t.checked; renderPlanConf(); } return; }   // まとめて確定（v43〜）
    if (planLodgingChange(t)) return;   // 宿泊（v21〜）
    if (t.name === 'plView') { p.view = t.value; renderPlan(); return; }
    if (t.name === 'ansMode' && p.ed && p.ed.ansAsk) { p.ed.ansAsk.mode = t.value === 'keep' ? 'keep' : 'recheck'; return; }   // v45〜
    if (t.dataset.pd) {
      var v = t.value;
      if (!inPeriodDate(v)) { renderPlan(); return; }
      if (t.dataset.pd === 'start') { p.start = v; if (!p.end || p.end < v) p.end = v; }
      else { p.end = v; if (!p.start || p.start > v) p.start = v; }
      p.pick = 'start';
      renderPlan();
      return;
    }
    var f = t.dataset.ed;
    if (!f || !p.ed) return;
    var ed = p.ed;
    ed.ansAsk = null;   // 中身を直したら、回答の扱いは保存のときに聞き直す（v45〜）
    if (f === 'allDay') ed.allDay = t.checked;
    else if (f === 'partial') { ed.partial = t.checked; return; }
    else if (f === 'autoOpen') { ed.autoOpen = t.checked; return; }   // v46〜
    else if (f === 'color') { ed.color = t.value; return; }   // v47〜
    else if (f === 'person') {
      var i = ed.people.indexOf(t.value);
      if (t.checked && i < 0) ed.people.push(t.value); else if (!t.checked && i >= 0) ed.people.splice(i, 1);
      return;
    } else ed[f] = t.value;
    if (f === 'startDate' || f === 'endDate') {
      if (!inPeriodDate(ed[f])) ed[f] = (f === 'startDate' ? p.start : (p.end || p.start)) || '';
      if (!ed.startDate && ed.endDate) ed.startDate = ed.endDate;   // 複製（v41〜）：日付が空のところから選ぶ
      if (p.msg && p.msg.kind === 'ng' && /開始日と終了日/.test(p.msg.text || '') && edHasDates(ed)) { p.msg = null; renderPlan(); }
      if (ed.endDate < ed.startDate) { if (f === 'startDate') ed.endDate = ed.startDate; else ed.startDate = ed.endDate; }
      lgFitNights(ed);
    }
    if (f === 'type' || f === 'allDay' || f === 'startDate' || f === 'endDate' || f === 'venue') renderPlanEditor();   // venue：色の「自動（今は◯◯）」を直す（v47〜）
  }

  function renderPlanEditor() {
    var p = S.plan, ed = p.ed;
    var hasDates = edHasDates(ed);   // 複製（v41〜）は日付が空のところから
    var dates = hasDates ? datesBetween(ed.startDate, ed.endDate) : [];
    var br = planBreak(dates);
    var roles = ROLES_BY_TYPE[ed.type] || [];
    var lim = { min: S.period.start + '-01', max: periodLastDay() };
    var isNew = !ed.id;
    var badge = ed.status ? ' <span class="badge ' + (ed.status === '下書き' ? 'draft' : ed.status === '中止' ? 'tent' : 'venue') + '">' + esc(ed.status) + '</span>' : ' <span class="badge draft">' + (ed.dup ? '複製' : '新規') + '</span>';
    var h = hasDates
      ? '<div class="pl-sticky"><div><b>' + esc(ed.startDate === ed.endDate ? longDate(ed.startDate) : longDate(ed.startDate) + '〜' + longDate(ed.endDate)) + '</b> ' + dates.length + '日間' + badge + '</div>' +
        '<div class="pl-sum"><span>スタッフ：' + breakLine(br.staff, true) + '</span><span>選手：' + breakLine(br.ath, true) + '</span></div></div>'
      : '<div class="pl-sticky"><div><b>日付を選んでください</b>' + badge + '</div></div>';
    h += '<button type="button" class="link-btn" data-pa="back"' + (p.busy ? ' disabled' : '') + '>← 計画に戻る（保存しない）</button>';
    h += '<div class="pl-form">' +
      '<label>種類 <select data-ed="type">' + PLAN_TYPES.map(function (t) { return '<option value="' + t[0] + '"' + (ed.type === t[0] ? ' selected' : '') + '>' + t[1] + '</option>'; }).join('') + '</select></label>' +
      '<label>名前 <input type="text" data-ed="name" maxlength="40" value="' + esc(ed.name) + '" placeholder="例：白馬合宿"></label>' +
      '<label>会場 <select data-ed="venue"><option value="">なし（会場で絞らない）</option>' + S.venues.map(function (v) { return '<option' + (ed.venue === v ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join('') + '</select></label>' +
      '<div class="pl-dates"><label>開始日 <input type="date" data-ed="startDate" value="' + ed.startDate + '" min="' + lim.min + '" max="' + lim.max + '"></label>' +
      '<label>終了日 <input type="date" data-ed="endDate" value="' + ed.endDate + '" min="' + lim.min + '" max="' + lim.max + '"></label>' + (hasDates ? cutNote(ed.startDate, ed.endDate) : '') + '</div>' +
      '<label class="chk"><input type="checkbox" data-ed="allDay"' + (ed.allDay ? ' checked' : '') + '> 終日</label>' +
      (PARTIAL_DEFAULT.hasOwnProperty(ed.type) ? '<label class="chk"><input type="checkbox" data-ed="partial"' + (planPartial(ed) ? ' checked' : '') + '> 家族の参加の回答で、時間の指定を受け付ける</label>' : '') +
      // 確定したらすぐ受付を始める（v46〜）：新しい予定・下書きのときだけ（確定の瞬間にだけ効く）
      (PARTIAL_DEFAULT.hasOwnProperty(ed.type) && (!ed.id || ed.status === '下書き') ? '<label class="chk"><input type="checkbox" data-ed="autoOpen"' + (ed.autoOpen !== false ? ' checked' : '') + '> 確定したらすぐ参加の受付を始める</label>' : '') +
      (ed.allDay ? '' : '<div class="pl-dates"><label>開始時刻 <input type="time" step="300" data-ed="startTime" value="' + esc(ed.startTime) + '"></label>' +
        '<label>終了時刻 <input type="time" step="300" data-ed="endTime" value="' + esc(ed.endTime) + '"></label></div>') +
      '<label>スタッフ向けメモ <textarea data-ed="memo" maxlength="200" rows="2" placeholder="スタッフに見えます（家族には出ません）">' + esc(ed.memo) + '</textarea></label>' +
      calDescField('ed', ed.calDesc) +
      (NO_COLOR_TYPES.indexOf(ed.type) < 0 ? colorPickerHtml('ed', ed.color || '', autoColorJs(ed), 'edColor') : '') + '</div>';
    // 担当（または不在の人）
    var cands = staffCands(dates);
    if (ed.type === '不在') {
      h += '<h3 class="pl-h">不在の人</h3><div class="pl-people">' + S.staff.map(function (st) {
        return '<label><input type="checkbox" data-ed="person" value="' + esc(st.staffId) + '"' + (ed.people.indexOf(st.staffId) >= 0 ? ' checked' : '') + '> ' + esc(st.name) + '</label>';
      }).join('') + '</div>';
    } else {
      var chosen = [];
      S.staff.forEach(function (st) {
        var ds = (ed.assignDays || {})[st.staffId];
        var part = ds && ds.length < dates.length ? '・' + shortDays(ds.filter(function (d) { return dates.indexOf(d) >= 0; })) : '';
        (ed.assign[st.staffId] || []).forEach(function (r) { if (roles.indexOf(r) >= 0) chosen.push(esc(st.name) + '（' + ROLE_SHORT[r] + part + '）'); });
      });
      h += '<h3 class="pl-h">担当 <small class="muted">' + (chosen.length ? chosen.join('・') : '未定') + '</small></h3>' +
        '<p class="hint">全日○ → 一部○ → △ → 未回答 → × の順。役割のボタンを押すと担当になります（もう一度押すと外れます）。</p>' +
        '<ul class="pl-cands">' + cands.map(function (x) {
          var c = x.c, r = S.roles[x.st.staffId];
          return '<li class="k-' + c.cat + '"><span class="nm">' + esc(x.st.name) + '</span>' +
            '<span class="av">' + (c.days ? '○ ' + c.o + '/' + c.days + '日' + (c.t ? '・△' + c.t : '') + (c.x ? '・×' + c.x : '') : '—') + '</span>' +
            '<span class="rb">' + roles.map(function (role) {
              var on = (ed.assign[x.st.staffId] || []).indexOf(role) >= 0;
              var pref = r && r[role] ? (r[role] === '積極的にやりたい' ? '積極的' : r[role]) : '';
              return '<button type="button" class="role-btn' + (on ? ' on' : '') + '" data-pa="role" data-staff="' + esc(x.st.staffId) + '" data-role="' + role + '" aria-pressed="' + on + '">' +
                (on ? '✓' : '') + ROLE_SHORT[role] + (pref ? '<small>' + esc(pref) + '</small>' : '') + '</button>';
            }).join('') + '</span>' +
            ((ed.assign[x.st.staffId] || []).some(function (r0) { return roles.indexOf(r0) >= 0; }) && dates.length > 1
              ? '<div class="assign-days">来る日：' + dayChips(dates, (ed.assignDays && ed.assignDays[x.st.staffId]) || dates, ' data-pa="pday" data-staff="' + esc(x.st.staffId) + '"', p.busy) + '</div>' : '') + '</li>';
        }).join('') + '</ul>';
    }
    h += hasDates ? planLodgingHtml(ed) : (PARTIAL_DEFAULT.hasOwnProperty(ed.type) ? '<h3 class="pl-h">宿泊</h3><p class="hint">日付を選ぶと宿泊を設定できます。</p>' : '');   // 宿泊（v21〜）。担当の下に置く
    // ボタン
    var dis = p.busy ? ' disabled' : '';
    if (ed.ansAsk) {   // 参加の回答がある予定の日時を変える（v45〜）
      var ak = ed.ansAsk, st0 = ed.ansStats;
      h += '<div class="ans-ask" role="group" aria-label="参加の回答の扱い"><p><b>この予定には参加の回答が' + st0.athletes + '件（' + st0.families + '家庭）あります。</b><br>' +
        (ak.kind === 'dates' ? '日付が変わります。' : '時刻・終日だけが変わります（日付は同じ）。') + '回答をどうしますか？</p>' +
        '<label><input type="radio" name="ansMode" value="keep"' + (ak.mode === 'keep' ? ' checked' : '') + dis + '> 回答を残す（今の回答を新しい日時のものとして扱う。予定から外れた日の回答は外す）</label>' +
        '<label><input type="radio" name="ansMode" value="recheck"' + (ak.mode === 'recheck' ? ' checked' : '') + dis + '> 答え直してもらう（家族に「要確認」と出て、もう一度答えてもらう）</label>' +
        '<div class="pl-acts"><button type="button" class="primary" data-pa="ans-go"' + dis + '>この内容で保存</button>' +
        '<button type="button" class="secondary" data-pa="ans-back"' + dis + '>戻る</button></div></div>';
      byId('plEditor').innerHTML = h;
      return;
    }
    h += '<div class="pl-acts">';
    if (isNew || ed.status === '下書き') {
      h += '<button type="button" class="secondary" data-pa="save" data-status="下書き"' + dis + '>下書き保存</button>' +
        '<button type="button" class="primary" data-pa="save" data-status="確定"' + dis + '>確定</button>';
      if (!isNew) h += '<button type="button" class="link-btn danger-link" data-pa="delete"' + dis + '>下書きを消す</button>';
    } else if (ed.status === '確定') {
      h += '<button type="button" class="primary" data-pa="save" data-status="確定"' + dis + '>保存</button>' +
        '<button type="button" class="secondary" data-pa="save" data-status="下書き"' + dis + '>下書きに戻す</button>' +
        '<button type="button" class="link-btn danger-link" data-pa="save" data-status="中止"' + dis + '>中止にする</button>';
    } else {
      h += '<button type="button" class="primary" data-pa="save" data-status="確定"' + dis + '>確定に戻す</button>' +
        '<button type="button" class="secondary" data-pa="save" data-status="中止"' + dis + '>中止のまま保存</button>';
    }
    h += '</div>';
    if (ed.dup) h += '<div class="pl-dup"><button type="button" class="secondary" data-pa="dup-bulk"' + dis + '>まとめて登録で複製（何日分も作る）</button>' +
      '<span class="hint">この中身（種類・名前・会場・時刻・担当・メモ）で、まとめて登録の画面を開きます（宿泊と参加の受付はコピーしません）</span></div>';
    if (!isNew) h += '<div class="pl-dup"><button type="button" class="secondary" data-pa="dup"' + dis + '>この予定を複製</button>' +
      '<span class="hint">種類・名前・会場・時刻・担当・メモをコピーして、新しい予定を作ります（日付は選び直し。宿泊と参加の受付はコピーしません）</span></div>';
    h += '<p class="hint">下書きは管理者だけに見えます（カレンダーに反映せず、家族にも出ません）。確定すると「予定と担当」で参加の受付・カレンダー反映ができます。</p>';
    byId('plEditor').innerHTML = h;
  }

  /** カレンダーの説明（v45〜）：Googleカレンダー「MIC 予定（アプリ）」の説明の一番上に出る。家族にも見える。500字まで */
  var CAL_DESC_MAX = 500;
  function calDescField(attr, v) {
    return '<label>カレンダーの説明（家族にも見えます） <textarea data-' + attr + '="calDesc" maxlength="' + CAL_DESC_MAX + '" rows="3" placeholder="Googleカレンダーの説明の一番上に出ます（例：集合はゲート前／雨なら中止）">' + esc(v || '') + '</textarea>' +
      '<small class="muted">下に担当・参加の人などが自動で続きます。スタッフ向けメモはカレンダーに出ません。</small></label>';
  }

  function edHasDates(ed) { return !!(ed && inPeriodDate(ed.startDate || '') && inPeriodDate(ed.endDate || '')); }

  // ---------------------------------------------------------------- 複製とまとめて登録（v41〜・城さん決定 2026-11-09）
  // ★ 複製：種類・名前・会場・開始/終了時刻・終日・担当・スタッフ向けメモ（不在は不在の人）をコピーした新しい予定の入力画面。
  //   日付は空にして選び直す。宿泊の設定と参加の受付（時間の指定を含む）はコピーしない。保存は今までどおり（下書き保存／確定）
  // ★ まとめて登録：期間と曜日で日を出し、カレンダーで足し外し。1日ずつ別の予定として「下書き」で作る（1回50件まで）
  //   祝日・同じ名前の予定がある日は印を付ける。同じ名前の予定がある日は最初は外しておく（選べば作る）
  // ★ どちらも MICスケジュールには書かない（アプリの予定だけ）
  // ★ v42〜（城さん決定 2026-11-10）：「不在」もまとめて作れる（不在の人もまとめて）。担当（不在なら不在の人）は日ごとに変えられる
  //   （最初は共通の担当を全日に入れ、一覧の［この日を変える］でその日だけ直す）。複製の画面から［まとめて登録で複製］

  var BULK_MAX = 50;
  var BULK_TYPES = PLAN_TYPES;   // v42〜：不在（自主練など）もまとめて作れる

  function planDuplicate() {
    var src = S.plan.ed;
    if (!src || !src.id) return;
    var assign = {};
    Object.keys(src.assign || {}).forEach(function (k) { if ((src.assign[k] || []).length) assign[k] = src.assign[k].slice(); });
    openPlanEditor({
      id: null, status: '', dup: true, type: src.type, name: src.name, venue: src.venue || '', startDate: '', endDate: '',
      allDay: !!src.allDay, startTime: src.allDay ? '' : src.startTime, endTime: src.allDay ? '' : src.endTime, memo: src.memo || '', calDesc: src.calDesc || '', color: src.color || '',
      assign: assign, assignDays: {}, people: (src.people || []).slice()
    });
    S.plan.msg = { kind: 'ok', text: '「' + src.name + '」を複製しました。日付を選んで保存してください（まだ保存していません）' };
    renderPlan();
  }

  function openPlanBulk(seed) {
    var p = S.plan;
    var from = p.start && inPeriodDate(p.start) ? p.start : (S.month + '-01' >= S.period.start + '-01' ? S.month + '-01' : S.period.start + '-01');
    var to = p.end && p.end > from ? p.end : daysOf(from.slice(0, 7)).slice(-1)[0];
    if (!inPeriod(to)) to = periodLastDay();
    p.bulk = {
      opId: newOpId(), from: from, to: to, wds: [], add: [], drop: [], pick: {}, confirm: false, calMonth: from.slice(0, 7),
      type: '練習', name: '', venue: '', allDay: true, startTime: '', endTime: '', memo: '', calDesc: '', color: '', assign: {}, people: [], status: '下書き',
      dayAssign: {}, dayPeople: {}, openDay: null   // 日ごとの担当・不在の人（v42〜。無い日は共通のまま）
    };
    if (seed) Object.keys(seed).forEach(function (k) { p.bulk[k] = seed[k]; });
    p.ed = null;
    p.msg = null;
    renderPlan();
    p.bulk.snap = formSig(p.bulk);   // 開いたときの形（v50〜）
    window.scrollTo(0, 0);
  }

  /** 複製の画面から、コピーした中身でまとめて登録を開く（v42〜）。宿泊・参加の受付はコピーしない */
  function planDupToBulk() {
    var ed = S.plan.ed;
    if (!ed) return;
    var roles = ROLES_BY_TYPE[ed.type] || [], assign = {};
    Object.keys(ed.assign || {}).forEach(function (k) { var r = (ed.assign[k] || []).filter(function (x) { return roles.indexOf(x) >= 0; }); if (r.length) assign[k] = r; });
    var nm = ed.name;
    openPlanBulk({
      type: ed.type, name: ed.name || '', venue: ed.venue || '', allDay: !!ed.allDay, startTime: ed.allDay ? '' : (ed.startTime || ''), endTime: ed.allDay ? '' : (ed.endTime || ''),
      memo: ed.memo || '', calDesc: ed.calDesc || '', color: ed.color || '', assign: assign, people: ed.type === '不在' ? (ed.people || []).slice() : []
    });
    S.plan.msg = { kind: 'ok', text: '「' + nm + '」の中身でまとめて登録を開きました。日を選んでください（まだ作っていません）' };
    renderPlan();
  }

  // ---- 日ごとの担当（v42〜）
  function bulkRoles(bk) { return ROLES_BY_TYPE[bk.type] || []; }
  /** その日の担当 { staffId: [役割] }（直していない日は共通） */
  function bulkDayAssign(bk, d) { return bk.dayAssign[d] || bk.assign; }
  function bulkDayPeople(bk, d) { return bk.dayPeople[d] || bk.people; }
  function bulkDayChanged(bk, d) { return bk.type === '不在' ? !!bk.dayPeople[d] : !!bk.dayAssign[d]; }
  /** その日の担当の文字（「笠巻（コーチ）・和田（引率）」・不在なら不在の人） */
  function bulkDayText(bk, d) {
    if (bk.type === '不在') {
      var ps = bulkDayPeople(bk, d);
      return '不在：' + (ps.length ? S.staff.filter(function (st) { return ps.indexOf(st.staffId) >= 0; }).map(function (st) { return st.name; }).join('・') : 'なし');
    }
    var a = bulkDayAssign(bk, d), roles = bulkRoles(bk), out = [];
    S.staff.forEach(function (st) { (a[st.staffId] || []).forEach(function (r) { if (roles.indexOf(r) >= 0) out.push(st.name + '（' + ROLE_SHORT[r] + '）'); }); });
    return '担当：' + (out.length ? out.join('・') : '未定');
  }
  function copyAssign(a) { var o = {}; Object.keys(a).forEach(function (k) { o[k] = (a[k] || []).slice(); }); return o; }
  /** 一覧の1行の下：その日の担当と［この日を変える］。開いた日は、その日の○△×と役割のボタン（不在なら人のチェック） */
  function bulkDayHtml(bk, d, dis) {
    var changed = bulkDayChanged(bk, d), open = bk.openDay === d;
    var h = '<div class="pb-asg' + (changed ? ' changed' : '') + '"><span>' + esc(bulkDayText(bk, d)) + (changed ? ' <small class="badge draft">この日だけ</small>' : '') + '</span>' +
      '<button type="button" class="mini" data-pb="dayedit" data-day="' + d + '" aria-expanded="' + open + '"' + dis + '>' + (open ? '閉じる' : 'この日を変える') + '</button></div>';
    if (!open) return h;
    h += '<div class="pb-dayed">';
    if (bk.type === '不在') {
      var ps = bulkDayPeople(bk, d);
      h += S.staff.map(function (st) {
        return '<label><input type="checkbox" data-pb="dperson" data-day="' + d + '" value="' + esc(st.staffId) + '"' + (ps.indexOf(st.staffId) >= 0 ? ' checked' : '') + '> ' + esc(st.name) + '</label>';
      }).join('');
    } else {
      var a = bulkDayAssign(bk, d), roles = bulkRoles(bk);
      h += '<ul class="pb-day-cands">' + staffCands([d]).map(function (x) {
        var v = staffVal(x.st.staffId, d).s || '';
        return '<li><span class="nm">' + esc(x.st.name) + '</span><span class="sym ' + (STATUS_CLASS[v] || '') + '">' + (esc(v) || '未') + '</span><span class="rb">' + roles.map(function (role) {
          var on = (a[x.st.staffId] || []).indexOf(role) >= 0;
          return '<button type="button" class="role-btn' + (on ? ' on' : '') + '" data-pb="drole" data-day="' + d + '" data-staff="' + esc(x.st.staffId) + '" data-role="' + role + '" aria-pressed="' + on + '">' + (on ? '✓' : '') + ROLE_SHORT[role] + '</button>';
        }).join('') + '</span></li>';
      }).join('') + '</ul>';
    }
    if (changed) h += '<button type="button" class="link-btn" data-pb="dreset" data-day="' + d + '">共通の' + (bk.type === '不在' ? '不在の人' : '担当') + 'に戻す</button>';
    return h + '</div>';
  }

  /** 期間と曜日で出る日 → 足した日・外した日。期間の中・並べる */
  function bulkAllDates(bk) {
    var out = [];
    if (bk.from && bk.to && bk.wds.length) {
      for (var d = bk.from, i = 0; d <= bk.to && i < 400; d = addDays(d, 1), i++) if (bk.wds.indexOf(weekday(d)) >= 0) out.push(d);
    }
    bk.add.forEach(function (d) { if (out.indexOf(d) < 0) out.push(d); });
    out = out.filter(function (d) { return bk.drop.indexOf(d) < 0 && inPeriodDate(d); });
    return out.sort();
  }
  /** その日に同じ名前の予定（アプリ・カレンダーとも。中止は除く）があるか */
  function bulkSame(bk, d) {
    var nm = String(bk.name || '').trim();
    if (!nm) return null;
    return planEventsAll().filter(function (ev) { return !ev.cancelled && ev.dates.indexOf(d) >= 0 && String(ev.title).trim() === nm; })[0] || null;
  }
  /** 作るか：手で選んだらそのまま。選んでいなければ、同じ名前の予定がある日だけ外す */
  function bulkOn(bk, d) { return bk.pick.hasOwnProperty(d) ? bk.pick[d] : !bulkSame(bk, d); }
  function bulkChosen(bk) { return bulkAllDates(bk).filter(function (d) { return bulkOn(bk, d); }); }
  function bulkMonthsReady(bk) {
    return bulkAllDates(bk).every(function (d) { var e = S.events[d.slice(0, 7)]; return e && e.data; });
  }

  function renderPlanBulk() {
    var p = S.plan, bk = p.bulk;
    var lim = { min: S.period.start + '-01', max: periodLastDay() };
    var dis = p.busy ? ' disabled' : '';
    var chosen = bulkChosen(bk);
    var mkConf = bk.status === '確定';   // 確定で作る（v43〜）
    var h = '<div class="pl-sticky"><div><b>まとめて登録</b> ' + (bk.confirm && mkConf ? '<span class="badge venue">確定で作る</span>' : '<span class="badge draft">下書きで作る</span>') + '</div>' +
      '<div class="pl-sum"><span id="pbSum">' + bulkSumText(chosen.length) + '</span></div></div>';
    h += '<button type="button" class="link-btn" data-pb="back"' + dis + '>← 計画に戻る（作らない）</button>';
    if (bk.confirm) {
      h += '<div class="pb-confirm"><h3 class="pl-h">' + chosen.length + '件作ります</h3>' +
        '<p>' + esc(bk.name) + '（' + esc((BULK_TYPES.filter(function (t) { return t[0] === bk.type; })[0] || ['', ''])[1]) + (bk.venue ? '・' + esc(bk.venue) : '') + '・' +
        (bk.allDay ? '終日' : esc(bk.startTime + '–' + bk.endTime)) + '）をすべて「' + (mkConf ? '確定' : '下書き') + '」で作ります。</p>' +
        '<fieldset class="pb-status"><legend>作るときの状態</legend>' +
        '<label><input type="radio" name="pbStatus" data-pb="status" value="下書き"' + (mkConf ? '' : ' checked') + dis + '> 下書きで作る（管理者だけに見える）</label>' +
        '<label><input type="radio" name="pbStatus" data-pb="status" value="確定"' + (mkConf ? ' checked' : '') + dis + '> 確定で作る（スタッフ・家族に見える）</label>' +
        (mkConf && PARTIAL_DEFAULT.hasOwnProperty(bk.type) ? '<label class="pb-ao"><input type="checkbox" data-pb="autoOpen"' + (bk.autoOpen !== false ? ' checked' : '') + dis + '> 確定したらすぐ参加の受付を始める</label>' : '') + '</fieldset>' +
        '<ol class="pb-confirm-list">' + chosen.map(function (d) {
          return '<li>' + esc(longDate(d)) + (bulkSame(bk, d) ? ' <span class="badge tent">同じ名前の予定あり</span>' : '') +
            '<div class="pb-asg' + (bulkDayChanged(bk, d) ? ' changed' : '') + '">' + esc(bulkDayText(bk, d)) + '</div></li>';
        }).join('') + '</ol>' +
        '<div class="pl-acts"><button type="button" class="primary" data-pb="create"' + dis + '>' + chosen.length + (mkConf ? '件を確定で作る' : '件作る') + '</button>' +
        '<button type="button" class="secondary" data-pb="unconfirm"' + dis + '>戻って直す</button></div>' +
        '<p class="hint">' + (mkConf
          ? '確定で作ると、スタッフ・家族に見えます。参加の受付とカレンダー反映は、今までどおり「予定と担当」から始めてください（自動では始めません）。'
          : '下書きは、あとで1件ずつ確定するか、計画タブの［下書きをまとめて確定］で確定してください。') + 'MICスケジュールには書き込みません。</p></div>';
      byId('plEditor').innerHTML = h;
      return;
    }
    // 1. 中身（v42〜：中身 → 共通の担当 → 日の順。日の一覧に日ごとの担当を出すため）
    h += '<h3 class="pl-h">1. 予定の中身（全部の日で同じ）</h3><div class="pl-form">' +
      '<label>種類 <select data-pb="type">' + BULK_TYPES.map(function (t) { return '<option value="' + t[0] + '"' + (bk.type === t[0] ? ' selected' : '') + '>' + t[1] + '</option>'; }).join('') + '</select></label>' +
      '<label>名前 <input type="text" data-pb="name" maxlength="40" value="' + esc(bk.name) + '" placeholder="' + (bk.type === '不在' ? '例：自主練' : '例：O-air 練習会') + '"></label>' +
      '<label>会場 <select data-pb="venue"><option value="">なし（会場で絞らない）</option>' + S.venues.map(function (v) { return '<option' + (bk.venue === v ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join('') + '</select></label>' +
      '<label class="chk"><input type="checkbox" data-pb="allDay"' + (bk.allDay ? ' checked' : '') + '> 終日</label>' +
      (bk.allDay ? '' : '<div class="pl-dates"><label>開始時刻 <input type="time" step="300" data-pb="startTime" value="' + esc(bk.startTime) + '"></label>' +
        '<label>終了時刻 <input type="time" step="300" data-pb="endTime" value="' + esc(bk.endTime) + '"></label></div>') +
      '<label>スタッフ向けメモ <textarea data-pb="memo" maxlength="200" rows="2" placeholder="スタッフに見えます（家族には出ません）">' + esc(bk.memo) + '</textarea></label>' +
      calDescField('pb', bk.calDesc) +
      (NO_COLOR_TYPES.indexOf(bk.type) < 0 ? colorPickerHtml('pb', bk.color || '', autoColorJs(bk), 'pbColor') : '') + '</div>';
    // 2. 共通の担当（不在なら不在の人）
    if (bk.type === '不在') {
      h += '<h3 class="pl-h">2. 不在の人（全部の日の共通）</h3><p class="hint">日ごとに変えるときは、下の日の一覧の［この日を変える］から。</p>' +
        '<div class="pl-people">' + S.staff.map(function (st) {
          return '<label><input type="checkbox" data-pb="person" value="' + esc(st.staffId) + '"' + (bk.people.indexOf(st.staffId) >= 0 ? ' checked' : '') + '> ' + esc(st.name) + '</label>';
        }).join('') + '</div>';
    } else {
      var roles = bulkRoles(bk);
      var cands = staffCands(chosen);
      var names = [];
      S.staff.forEach(function (st) { (bk.assign[st.staffId] || []).forEach(function (r) { if (roles.indexOf(r) >= 0) names.push(esc(st.name) + '（' + ROLE_SHORT[r] + '）'); }); });
      h += '<h3 class="pl-h">2. 担当（全部の日の共通） <small class="muted">' + (names.length ? names.join('・') : '未定') + '</small></h3>' +
        '<p class="hint">ここで選んだ担当が全部の日に入ります。日ごとに変えるときは、下の日の一覧の［この日を変える］から。○の数は選んだ日の分です。</p>' +
        '<ul class="pl-cands">' + cands.map(function (x) {
          var c = x.c;
          return '<li class="k-' + c.cat + '"><span class="nm">' + esc(x.st.name) + '</span>' +
            '<span class="av">' + (c.days ? '○ ' + c.o + '/' + c.days + '日' + (c.t ? '・△' + c.t : '') + (c.x ? '・×' + c.x : '') : '—') + '</span>' +
            '<span class="rb">' + roles.map(function (role) {
              var on = (bk.assign[x.st.staffId] || []).indexOf(role) >= 0;
              return '<button type="button" class="role-btn' + (on ? ' on' : '') + '" data-pb="role" data-staff="' + esc(x.st.staffId) + '" data-role="' + role + '" aria-pressed="' + on + '">' + (on ? '✓' : '') + ROLE_SHORT[role] + '</button>';
            }).join('') + '</span></li>';
        }).join('') + '</ul>';
    }
    // 3. 日を選ぶ・日ごとの担当
    h += '<h3 class="pl-h">3. 日を選ぶ・日ごとの' + (bk.type === '不在' ? '不在の人' : '担当') + '</h3><div class="pl-dates">' +
      '<label>期間のはじめ <input type="date" data-pb="from" value="' + esc(bk.from) + '" min="' + lim.min + '" max="' + lim.max + '"></label>' +
      '<label>期間のおわり <input type="date" data-pb="to" value="' + esc(bk.to) + '" min="' + lim.min + '" max="' + lim.max + '"></label></div>' +
      '<fieldset class="pb-wds"><legend>曜日</legend>' + WD.map(function (w, i) {
        return '<label class="' + (i === 0 ? 'sun' : i === 6 ? 'sat' : '') + '"><input type="checkbox" data-pb="wd" value="' + i + '"' + (bk.wds.indexOf(i) >= 0 ? ' checked' : '') + '> ' + w + '</label>';
      }).join('') + '</fieldset>';
    h += '<div id="pbCal">' + bulkCalHtml(bk) + '</div>';
    h += '<div id="pbDates">' + bulkDatesHtml(bk) + '</div>';
    h += '<div class="pl-acts"><button type="button" class="primary" data-pb="confirm"' + dis + '>まとめて作る（' + chosen.length + '件）</button></div>' +
      '<p class="hint">作る前に日付の一覧で確かめます。作った予定は「下書き」です（管理者だけに見え、カレンダーに反映しません）。</p>';
    byId('plEditor').innerHTML = h;
  }

  /** 選んだ日のカレンダー（1か月ずつ）。押すと足す・外す */
  function bulkCalHtml(bk) {
    var m = bk.calMonth, months = monthsOf(S.period), mi = months.indexOf(m);
    var all = bulkAllDates(bk);
    var h = '<div class="pb-nav"><button type="button" data-pb="cprev" aria-label="前の月"' + (mi <= 0 ? ' disabled' : '') + '>‹</button>' +
      '<span class="pb-month">' + (+m.slice(0, 4)) + '年' + (+m.slice(5, 7)) + '月</span>' +
      '<button type="button" data-pb="cnext" aria-label="次の月"' + (mi < 0 || mi >= months.length - 1 ? ' disabled' : '') + '>›</button></div>' +
      '<div class="cal-head"><span class="sun">日</span><span>月</span><span>火</span><span>水</span><span>木</span><span>金</span><span class="sat">土</span></div><div class="pb-cal">';
    var days = daysOf(m);
    for (var i = 0; i < weekday(days[0]); i++) h += '<span class="blank"></span>';
    days.forEach(function (d) {
      var w = weekday(d), inL = all.indexOf(d) >= 0, on = inL && bulkOn(bk, d), same = inL && bulkSame(bk, d);
      var cls = ['pb-day'];
      if (w === 0 || HOLIDAYS[d]) cls.push('sun'); else if (w === 6) cls.push('sat');
      if (inL) cls.push(on ? 'on' : 'off');
      var ok = inPeriodDate(d);
      h += '<button type="button" class="' + cls.join(' ') + '" data-pb="day" data-day="' + d + '"' + (ok ? '' : ' disabled') + ' aria-pressed="' + inL + '" aria-label="' + esc(longDate(d) + (inL ? (on ? '・作る' : '・一覧にあるが作らない') : '')) + '">' +
        '<span class="dn">' + parts(d)[2] + '</span>' + (same ? '<i class="pb-same" aria-hidden="true">同</i>' : '') + '</button>';
    });
    return h + '</div><p class="hint">日を押すと一覧に足す・外す。曜日で出た日も外せます。</p>';
  }

  function bulkDatesHtml(bk) {
    var all = bulkAllDates(bk), chosen = bulkChosen(bk);
    if (!all.length) return '<p class="hint pl-pick">曜日を選ぶか、カレンダーの日を押すと、作る日が一覧に出ます。</p>';
    var h = '<p class="pb-count"><b>' + chosen.length + '件</b>作る（一覧 ' + all.length + '日）' + (chosen.length > BULK_MAX ? ' <span class="ng-text">1回' + BULK_MAX + '件までです。日を減らしてください</span>' : '') + '</p>';
    if (String(bk.name || '').trim() && !bulkMonthsReady(bk)) h += '<p class="hint">同じ名前の予定を確かめるため、予定を読み込み中…</p>';
    h += '<ul class="pb-list">' + all.map(function (d) {
      var same = bulkSame(bk, d), on = bulkOn(bk, d);
      return '<li class="' + (on ? '' : 'off') + '"><label><input type="checkbox" data-pb="pick" value="' + d + '"' + (on ? ' checked' : '') + '> ' + esc(longDate(d)) + '</label>' +
        (HOLIDAYS[d] ? ' <span class="badge hol">祝日：' + esc(HOLIDAYS[d]) + '</span>' : '') +
        (same ? ' <span class="badge tent">同じ名前の予定あり（' + esc(same.cal === 'アプリ' ? 'アプリ' + (same.appStatus ? '・' + same.appStatus : '') : same.cal === 'レッスン' ? 'MICレッスン' : 'MICスケジュール') + '）</span>' : '') +
        (on ? bulkDayHtml(bk, d, S.plan.busy ? ' disabled' : '') : '') + '</li>';
    }).join('') + '</ul>';
    return h;
  }
  /** 名前を打つたび・予定を読み込んだあとに、日の一覧とカレンダーの印だけ描き直す（入力欄のフォーカスを保つ） */
  function renderBulkDates() {
    var bk = S.plan && S.plan.bulk;
    if (!bk || bk.confirm) return;
    var a = byId('pbDates'), c = byId('pbCal');
    if (a) a.innerHTML = bulkDatesHtml(bk);
    if (c) c.innerHTML = bulkCalHtml(bk);
    var n = bulkChosen(bk).length, b = document.querySelector('[data-pb="confirm"]'), sm = byId('pbSum');
    if (sm) sm.textContent = bulkSumText(n);
    if (b && !b.classList.contains('btn-busy')) b.textContent = 'まとめて作る（' + n + '件）';
  }

  // ---------------------------------------------------------------- Coworkからの依頼（v44〜・城さん確定 2026-11-11）
  // ★ Cowork が plan_requests シートに書いた依頼（未処理）を一覧にし、チェックしたものを［取り込む］か［却下］。依頼の行だけでは何も変わらない
  // ★ 検査に通らない依頼は理由を出し、最初はチェックを外す（取り込むと「要修正」と理由がシートに戻る）。1回50件まで
  // ★ 取り込みのあとは1件ずつ保存したときと同じ。参加の受付・カレンダー反映は始めない

  var REQ_FIELDS = [['type', '種類'], ['name', '名前'], ['venue', '会場'], ['dates', '日付'], ['time', '時間'], ['who', '担当'], ['memo', 'メモ'], ['calDesc', 'カレンダーの説明'], ['color', '色'], ['lodging', '宿泊'], ['status', '状態']];
  function openPlanReq() {
    var p = S.plan;
    p.req = { status: 'loading', items: [], pick: {}, confirm: false, opId: newOpId(), results: null };
    p.msg = null;
    renderPlan();
    window.scrollTo(0, 0);
    api('planRequestsList', {}).then(function (r) { reqSetItems(r.items || []); p.req.status = 'ok'; }, function (e) {
      p.req.status = 'error';
      p.msg = { kind: 'ng', text: '⚠ 依頼を読めませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { if (S.plan.req) renderPlan(); });
  }
  function reqSetItems(items) {
    var q = S.plan.req;
    q.items = items;
    q.pick = {};
    q.ansModes = {};   // 回答の扱い（v45〜。選ばなければ初期値）
    items.forEach(function (it) { if (!it.dup) q.pick[it.id] = !!it.ok; });   // 検査に通ったものだけ最初からチェック
  }
  function staffNm(id) { var st = S.staff.filter(function (x) { return x.staffId === id; })[0]; return st ? st.name : id; }
  /** 予定の中身を項目ごとの文字に（変更前・変更後で同じ形） */
  function reqText(o) {
    if (!o) return {};
    var tp = (PLAN_TYPES.filter(function (t) { return t[0] === o.type; })[0] || [o.type, o.type])[1];
    var sd = o.startDate ? shortDays([o.startDate]) : '—', ed = o.endDate && o.endDate !== o.startDate ? '〜' + shortDays([o.endDate]) : '';
    var who = o.type === '不在'
      ? '不在：' + ((o.people || []).length ? o.people.map(staffNm).join('・') : 'なし')
      : ((o.assignments || []).length ? o.assignments.map(function (a) {
        var multi = o.startDate !== o.endDate;
        return staffNm(a.staffId) + '（' + (ROLE_SHORT[a.role] || a.role) + (multi && a.days ? '・' + shortDays(a.days) : '') + '）';
      }).join('・') : '未定');
    return { type: tp, name: o.name || '', venue: o.venue || 'なし', dates: sd + ed, time: o.allDay ? '終日' : (o.startTime + '–' + o.endTime), who: who, memo: o.memo || 'なし', calDesc: o.calDesc || 'なし', color: o.color ? gcName(o.color) : '自動', lodging: reqLodText(o.lodging), status: o.status || '' };
  }
  // 宿泊（v64〜）：宿・夜・締切・仮の単価・家族に預かり金を1行に。宿泊なしは「なし」
  function reqLodText(l) {
    if (!l) return 'なし';
    return l.name + '（' + (l.nights.length ? l.nights.map(function (n) { return (+n.slice(5, 7)) + '/' + (+n.slice(8, 10)); }).join('・') + 'の夜' : '夜なし') +
      (l.deadline ? '・締切 ' + (+l.deadline.slice(5, 7)) + '/' + (+l.deadline.slice(8, 10)) : '') + '・1泊 ' + Number(l.price).toLocaleString() + '円' + (l.showFamily ? '・家族に預かり金を出す' : '') + '）';
  }
  function reqItemHtml(it, withPick, dis) {
    var q = S.plan.req, on = !!q.pick[it.id];
    var h = '<li class="pq-item' + (it.ok ? '' : ' ng') + (withPick && !on ? ' off' : '') + '">';
    var head = '<b>' + esc(it.id || '（依頼IDなし）') + '</b> <span class="badge ' + (it.op === '変更' ? 'tent' : 'app') + '">' + esc(it.op || '?') + '</span>' +
      (it.target ? ' <span class="muted">' + esc(it.target) + '</span>' : '') + (it.at ? ' <small class="muted">' + esc(it.at.slice(0, 16)) + '</small>' : '');
    h += withPick && !it.dup ? '<label><input type="checkbox" data-pq="pick" value="' + esc(it.id) + '"' + (on ? ' checked' : '') + dis + '> ' + head + '</label>' : '<div>' + head + '</div>';
    var a = reqText(it.after), b = it.before ? reqText(it.before) : null;
    if (a.name !== undefined) {
      if (it.op === '変更' && b) {
        var lines = REQ_FIELDS.filter(function (f) { return a[f[0]] !== b[f[0]]; });
        h += '<dl class="pq-diff">' + (lines.length ? lines.map(function (f) {
          return '<dt>' + f[1] + '</dt><dd><s>' + esc(b[f[0]]) + '</s> → <b>' + esc(a[f[0]]) + '</b></dd>';
        }).join('') : '<dd class="muted">変わるところがありません</dd>') + '</dl>' +
          '<p class="pq-sub muted">' + esc(b.dates + '・' + b.name) + '</p>';
      } else {
        h += '<p class="pq-sub">' + esc(a.dates + '　' + a.name + '（' + a.type + '・' + a.time + (a.venue !== 'なし' ? '・' + a.venue : '') + '）') + '</p>' +
          '<p class="pq-sub muted">' + esc(a.who + '／' + (a.status === '確定' ? '確定で作る' + (PARTIAL_DEFAULT.hasOwnProperty(it.after.type) ? (it.after.autoOpen === false ? '（受付は始めない）' : '（受付も始める）') : '') : '下書きで作る') + (a.memo !== 'なし' ? '／メモ：' + a.memo : '')) + '</p>' +
          (a.calDesc !== 'なし' ? '<p class="pq-sub muted">カレンダーの説明：' + esc(a.calDesc) + '</p>' : '') +
          (a.color !== '自動' ? '<p class="pq-sub muted">色：' + esc(a.color) + '</p>' : '') +
          (a.lodging && a.lodging !== 'なし' ? '<p class="pq-sub muted">宿泊：' + esc(a.lodging) + '</p>' : '');
      }
    }
    if (it.answers) {   // 参加の回答がある予定の日時を変える依頼（v45〜）
      var an = it.answers, md = reqAnsMode(it);
      h += '<div class="pq-ans"><span class="badge tent">参加の回答 ' + an.athletes + '件（' + an.families + '家庭）</span> ' +
        (an.kind === 'dates' ? '日付が変わります' : '時刻・終日だけ変わります');
      h += withPick ? '：' + (md === 'keep' ? '回答を残す' : '答え直してもらう') + '（確認の画面で変えられます）'
        : '<label><input type="radio" name="pqAns-' + esc(it.id) + '" data-pq="ans" data-id="' + esc(it.id) + '" value="keep"' + (md === 'keep' ? ' checked' : '') + dis + '> 回答を残す</label>' +
          '<label><input type="radio" name="pqAns-' + esc(it.id) + '" data-pq="ans" data-id="' + esc(it.id) + '" value="recheck"' + (md === 'recheck' ? ' checked' : '') + dis + '> 答え直してもらう</label>';
      h += '</div>';
    }
    if (it.warnings && it.warnings.length) h += '<ul class="pq-warn">' + it.warnings.map(function (w) { return '<li>⚠ ' + esc(w) + '</li>'; }).join('') + '</ul>';   // 宿泊の回答がある夜を外す（v64〜）
    if (it.errors && it.errors.length) h += '<ul class="pq-err">' + it.errors.map(function (e) { return '<li>⚠ ' + esc(e) + '</li>'; }).join('') + '</ul>';
    return h + '</li>';
  }
  function reqAnsMode(it) { var q = S.plan.req; return (q.ansModes && q.ansModes[it.id]) || (it.answers ? it.answers.defaultMode : ''); }
  function reqChosen() { var q = S.plan.req; return q.items.filter(function (it) { return !it.dup && q.pick[it.id]; }); }
  function renderPlanReq() {
    var p = S.plan, q = p.req, dis = p.busy ? ' disabled' : '';
    var chosen = reqChosen();
    var h = '<div class="pl-sticky"><div><b>Coworkからの依頼</b> <small class="muted">plan_requests シートの「未処理」</small></div>' +
      '<div class="pl-sum"><span>選んだ依頼：' + chosen.length + '件</span></div></div>';
    h += '<button type="button" class="link-btn" data-pq="back"' + dis + '>← 計画に戻る</button>';
    if (q.results) {
      h += '<div class="pq-results"><h3 class="pl-h">結果</h3><ul>' + q.results.map(function (x) {
        return '<li class="' + (x.ok ? 'ok' : 'ng') + '">' + (x.ok ? '✓ ' : '⚠ ') + esc(x.id) + '：' + esc(x.memo) + '</li>';
      }).join('') + '</ul></div>';
    }
    if (q.confirm) {
      var bad = chosen.filter(function (it) { return !it.ok; }).length;
      h += '<div class="pq-confirm"><h3 class="pl-h">' + chosen.length + '件を取り込みます</h3><ol class="pq-list">' + chosen.map(function (it) { return reqItemHtml(it, false, dis); }).join('') + '</ol>' +
        (bad ? '<p class="warn">⚠ ' + bad + '件は検査に通っていません。取り込まずに「要修正」と理由をシートに書き戻します。</p>' : '') +
        '<div class="pl-acts"><button type="button" class="primary" data-pq="do"' + dis + '>' + chosen.length + '件を取り込む</button>' +
        '<button type="button" class="secondary" data-pq="unconfirm"' + dis + '>戻って選び直す</button></div>' +
        '<p class="hint">取り込むと予定を作る・直します。参加の受付とカレンダー反映は、今までどおり「予定と担当」から始めてください（自動では始めません）。</p></div>';
      byId('plEditor').innerHTML = h;
      return;
    }
    if (q.status === 'loading') h += '<p class="hint pl-pick">依頼を読み込み中…</p>';
    else if (q.status === 'ok' && !q.items.length) h += '<p class="hint pl-pick">未処理の依頼はありません。</p>';
    else if (q.items.length) {
      h += '<p class="pb-count"><b>' + chosen.length + '件</b>選択（未処理 ' + q.items.length + '件）' + (chosen.length > BULK_MAX ? ' <span class="ng-text">1回' + BULK_MAX + '件までです</span>' : '') + '</p>' +
        '<ul class="pq-list">' + q.items.map(function (it) { return reqItemHtml(it, true, dis); }).join('') + '</ul>' +
        '<div class="pl-acts"><button type="button" class="primary" data-pq="check"' + dis + '>取り込む（' + chosen.length + '件・確認へ）</button>' +
        '<button type="button" class="secondary" data-pq="reject"' + dis + '>却下（' + chosen.length + '件）</button>' +
        '<button type="button" class="link-btn" data-pq="reload"' + dis + '>読み直す</button></div>' +
        '<p class="hint">検査に通らなかった依頼は、最初はチェックを外しています。チェックして取り込むと、取り込まずに「要修正」と理由をシートに書き戻します（Cowork が直して「未処理」に戻すと、また出ます）。</p>';
    }
    byId('plEditor').innerHTML = h;
  }
  function reqClick(b) {
    var p = S.plan, q = p.req, act = b.dataset.pq;
    if (act === 'back') { if (p.busy) return; p.req = null; p.msg = null; renderPlan(); return; }
    if (act === 'reload') { openPlanReq(); return; }
    var n = reqChosen().length;
    if (act === 'check' || act === 'reject') {
      if (!n) { p.msg = { kind: 'ng', text: '⚠ 依頼を1件以上選んでください' }; renderPlan(); return; }
      if (n > BULK_MAX) { p.msg = { kind: 'ng', text: '⚠ 一度に処理できるのは' + BULK_MAX + '件までです（いまは' + n + '件）' }; renderPlan(); return; }
      if (act === 'check') { q.confirm = true; p.msg = null; renderPlan(); window.scrollTo(0, 0); return; }
      if (!window.confirm(n + '件の依頼を却下します。予定は変わりません。よろしいですか？')) return;
      reqApply('reject');
      return;
    }
    if (act === 'unconfirm') { q.confirm = false; renderPlan(); return; }
    if (act === 'do') reqApply('import');
  }
  function reqApply(mode) {
    var p = S.plan, q = p.req;
    if (p.busy) return;
    var ids = reqChosen().map(function (it) { return it.id; });
    var modes = {};
    reqChosen().forEach(function (it) { if (it.answers) modes[it.id] = reqAnsMode(it); });
    p.busy = true;
    p.msg = { kind: 'busy', text: ids.length + '件を' + (mode === 'import' ? '取り込んでいます…' : '却下しています…') };
    renderPlan();
    var reqMonth = S.month;
    api('planRequestsApply', { month: reqMonth, opId: q.opId, mode: mode, ids: ids, answerModes: modes }, 120000).then(function (r) {
      planApply(r, reqMonth);
      var res = r.results || [], okN = res.filter(function (x) { return x.ok; }).length;
      q.results = res;
      q.confirm = false;
      q.opId = newOpId();
      reqSetItems(r.requests || []);
      p.msg = { kind: okN === res.length ? 'ok' : 'busy', html: '✓ ' + (mode === 'import' ? '取り込み' : '却下') + '：' + okN + '件' + (okN < res.length ? '・できなかったもの ' + (res.length - okN) + '件（下の結果）' : '') +
        (mode === 'import' && okN ? ' <button type="button" class="mini" data-pa="goto-events">予定と担当で参加の受付・カレンダー反映へ</button>' : '') };
      saveCache();
      if (mode === 'import' && okN) loadCalStatus();
    }, function (e) {
      p.msg = { kind: 'ng', text: '⚠ 処理できませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { p.busy = false; renderPlan(); renderEvents(); window.scrollTo(0, 0); });
  }

  // ---------------------------------------------------------------- 下書きをまとめて確定（v43〜・城さん 2026-11-10）
  // ★ 選んでいる期間（なければ表示中の月）にかかるアプリの下書きを一覧にし、チェックしたものを一度に確定。最初は全部にチェック。1回50件まで
  // ★ 確定のあとは1件ずつ確定と同じ（カレンダーは「未反映」になるだけ。参加の受付・反映は始めない）

  function confScope() {
    var p = S.plan;
    if (p.start) { var e = p.end || p.start; return { from: p.start, to: e, label: p.start === e ? longDate(p.start) : longDate(p.start) + '〜' + longDate(e) + '（選んでいる期間）' }; }
    var ds = daysOf(S.month);
    return { from: ds[0], to: ds[ds.length - 1], label: (+S.month.slice(0, 4)) + '年' + (+S.month.slice(5, 7)) + '月' };
  }
  function confDrafts() {
    var sc = confScope();
    return planEvents().filter(function (ev) { return ev.cal === 'アプリ' && ev.appStatus === '下書き' && ev.dates.some(function (d) { return d >= sc.from && d <= sc.to; }); });
  }
  function confChosen(c) { return confDrafts().filter(function (ev) { return !c.off[ev.appId]; }); }
  function openPlanConf() {
    S.plan.conf = { opId: newOpId(), off: {}, confirm: false };
    S.plan.msg = null;
    renderPlan();
    window.scrollTo(0, 0);
  }
  function confWho(ev) {
    if (ev.type === '不在') {
      var ps = ev.appPeople || [];
      return '不在：' + (ps.length ? S.staff.filter(function (st) { return ps.indexOf(st.staffId) >= 0; }).map(function (st) { return st.name; }).join('・') : 'なし');
    }
    var out = [];
    (ev.assigned || []).forEach(function (a) { var st = S.staff.filter(function (x) { return x.staffId === a.staffId; })[0]; if (st) out.push(st.name + '（' + (ROLE_SHORT[a.role] || a.role) + '）'); });
    return '担当：' + (out.length ? out.join('・') : '未定');
  }
  function renderPlanConf() {
    var p = S.plan, c = p.conf, sc = confScope();
    var dis = p.busy ? ' disabled' : '';
    var all = confDrafts(), chosen = confChosen(c);
    var h = '<div class="pl-sticky"><div><b>下書きをまとめて確定</b></div><div class="pl-sum"><span>対象：' + esc(sc.label) + '・確定する予定：' + chosen.length + '件</span></div></div>';
    h += '<button type="button" class="link-btn" data-pc="back"' + dis + '>← 計画に戻る（確定しない）</button>';
    var line = function (ev) {
      return esc(evDateLabel(ev)) + ' <b>' + esc(ev.title) + '</b> <span class="badge type">' + esc(ev.type === '練習' ? '練習会' : ev.type) + '</span>' +
        '<div class="pb-asg">' + esc(confWho(ev)) + '</div>';
    };
    if (c.confirm) {
      h += '<div class="pc-confirm"><h3 class="pl-h">' + chosen.length + '件を確定します</h3><ol class="pb-confirm-list">' +
        chosen.map(function (ev) { return '<li>' + line(ev) + '</li>'; }).join('') + '</ol>' +
        (chosen.some(function (ev) { return PARTIAL_DEFAULT.hasOwnProperty(ev.type); }) ? '<label class="chk pb-ao"><input type="checkbox" data-pc="autoOpen"' + (c.autoOpen !== false ? ' checked' : '') + dis + '> 確定したらすぐ参加の受付を始める（練習会・合宿・大会）</label>' : '') +
        '<div class="pl-acts"><button type="button" class="primary" data-pc="do"' + dis + '>' + chosen.length + '件を確定</button>' +
        '<button type="button" class="secondary" data-pc="unconfirm"' + dis + '>戻って選び直す</button></div>' +
        '<p class="hint">確定すると、スタッフ・家族に見えます。参加の受付とカレンダー反映は、今までどおり「予定と担当」から始めてください（自動では始めません）。</p></div>';
      byId('plEditor').innerHTML = h;
      return;
    }
    var loading = planMonths().some(function (m) { var e = S.events[m]; return !e || !e.data; });
    if (!all.length) {
      h += '<p class="hint pl-pick">' + (loading ? '予定を読み込み中…' : esc(sc.label) + 'にかかる下書きはありません。') + '</p>';
      byId('plEditor').innerHTML = h;
      return;
    }
    h += '<p class="hint">' + esc(sc.label) + 'にかかるアプリの下書きです。確定しないものはチェックを外してください。' + (p.start ? '' : '期間を選んでから開くと、その期間の下書きになります。') + '</p>' +
      '<p class="pb-count"><b>' + chosen.length + '件</b>確定する（下書き ' + all.length + '件）' + (chosen.length > BULK_MAX ? ' <span class="ng-text">1回' + BULK_MAX + '件までです。チェックを減らしてください</span>' : '') + '</p>' +
      '<ul class="pb-list pc-list">' + all.map(function (ev) {
        var on = !c.off[ev.appId];
        return '<li class="' + (on ? '' : 'off') + '"><label><input type="checkbox" data-pc="pick" value="' + esc(ev.appId) + '"' + (on ? ' checked' : '') + dis + '> ' + esc(evDateLabel(ev)) + ' <b>' + esc(ev.title) + '</b></label>' +
          '<span class="badge type">' + esc(ev.type === '練習' ? '練習会' : ev.type) + '</span><div class="pb-asg">' + esc(confWho(ev)) + '</div></li>';
      }).join('') + '</ul>';
    h += '<div class="pl-acts"><button type="button" class="primary" data-pc="check"' + dis + '>確定する（' + chosen.length + '件・確認へ）</button></div>';
    byId('plEditor').innerHTML = h;
  }
  function confClick(b) {
    var p = S.plan, c = p.conf, act = b.dataset.pc;
    if (act === 'back') { if (p.busy) return; p.conf = null; p.msg = null; renderPlan(); return; }
    if (act === 'check') {
      var n = confChosen(c).length;
      if (!n) { p.msg = { kind: 'ng', text: '⚠ 確定する予定を1件以上選んでください' }; renderPlan(); return; }
      if (n > BULK_MAX) { p.msg = { kind: 'ng', text: '⚠ 一度に確定できるのは' + BULK_MAX + '件までです（いまは' + n + '件）' }; renderPlan(); return; }
      c.confirm = true; p.msg = null; renderPlan(); window.scrollTo(0, 0); return;
    }
    if (act === 'unconfirm') { c.confirm = false; renderPlan(); return; }
    if (act === 'do') confSave();
  }
  function confSave() {
    var p = S.plan, c = p.conf;
    if (p.busy) return;
    var evs = confChosen(c);
    if (!evs.length || evs.length > BULK_MAX) { c.confirm = false; renderPlan(); return; }
    p.busy = true;
    p.msg = { kind: 'busy', text: evs.length + '件を確定しています…' };
    renderPlan();
    var reqMonth = S.month;
    api('confirmAppEvents', { month: reqMonth, opId: c.opId, ids: evs.map(function (ev) { return ev.appId; }), autoOpen: c.autoOpen !== false }, 90000).then(function (r) {
      planApply(r, reqMonth);
      var sv = r.saved || { confirmed: [], skipped: [] };
      p.conf = null;
      p.msg = { kind: sv.skipped && sv.skipped.length ? 'busy' : 'ok', html: '✓ ' + sv.confirmed.length + '件を確定しました' + (sv.opened ? '。' + sv.opened + '件は参加の受付も始めました' : '') +
        (sv.skipped && sv.skipped.length ? '（' + sv.skipped.length + '件は確定できませんでした：' + esc(sv.skipped.map(function (x) { return x.id + ' ' + x.reason; }).join('、')) + '）' : '') +
        ' <button type="button" class="mini" data-pa="goto-events">予定と担当で参加の受付・カレンダー反映へ</button>' };
      saveCache();
      loadCalStatus();
    }, function (e) {
      p.msg = { kind: 'ng', text: '⚠ 確定できませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { p.busy = false; renderPlan(); renderEvents(); });
  }

  function bulkSumText(n) { return '作る予定：' + n + '件' + (n > BULK_MAX ? '（1回' + BULK_MAX + '件まで）' : ''); }

  function bulkClick(b) {
    var p = S.plan, bk = p.bulk, act = b.dataset.pb;
    if (act === 'back') { if (p.busy) return; if (formDirty(p.bulk) && !window.confirm(DISCARD_MSG)) return; p.bulk = null; p.msg = null; renderPlan(); return; }   // v50〜
    if (act === 'cprev' || act === 'cnext') {
      var ms = monthsOf(S.period), i = ms.indexOf(bk.calMonth) + (act === 'cprev' ? -1 : 1);
      if (i >= 0 && i < ms.length) { bk.calMonth = ms[i]; if (!S.events[bk.calMonth] || S.events[bk.calMonth].status === 'cached') loadEvents(bk.calMonth); }
      renderPlan(); return;
    }
    if (act === 'day') {
      var d = b.dataset.day, all = bulkAllDates(bk);
      if (all.indexOf(d) >= 0) { bk.add = bk.add.filter(function (x) { return x !== d; }); if (bk.drop.indexOf(d) < 0) bk.drop.push(d); }
      else { bk.drop = bk.drop.filter(function (x) { return x !== d; }); if (bk.add.indexOf(d) < 0) bk.add.push(d); bk.pick[d] = true; }
      renderPlan(); return;
    }
    if (act === 'role') {
      var cur = bk.assign[b.dataset.staff] = bk.assign[b.dataset.staff] || [], j = cur.indexOf(b.dataset.role);
      if (j >= 0) cur.splice(j, 1); else cur.push(b.dataset.role);
      renderPlan(); return;
    }
    // 日ごとの担当（v42〜）
    if (act === 'dayedit') { bk.openDay = bk.openDay === b.dataset.day ? null : b.dataset.day; renderBulkDates(); return; }
    if (act === 'drole') {
      var dd = b.dataset.day;
      if (!bk.dayAssign[dd]) bk.dayAssign[dd] = copyAssign(bk.assign);   // 直すときは共通の担当から
      var dc = bk.dayAssign[dd][b.dataset.staff] = bk.dayAssign[dd][b.dataset.staff] || [], dj = dc.indexOf(b.dataset.role);
      if (dj >= 0) dc.splice(dj, 1); else dc.push(b.dataset.role);
      renderBulkDates(); return;
    }
    if (act === 'dreset') { delete bk.dayAssign[b.dataset.day]; delete bk.dayPeople[b.dataset.day]; renderBulkDates(); return; }
    if (act === 'confirm') {
      var err = bulkCheck(bk);
      if (err) { p.msg = { kind: 'ng', text: '⚠ ' + err }; renderPlan(); return; }
      bk.confirm = true; p.msg = null; renderPlan(); window.scrollTo(0, 0); return;
    }
    if (act === 'unconfirm') { bk.confirm = false; renderPlan(); return; }
    if (act === 'create') { bulkSave(); return; }
  }

  function bulkCheck(bk) {
    var n = bulkChosen(bk).length;
    if (!n) return '作る日を1日以上選んでください';
    if (n > BULK_MAX) return '一度に作れるのは' + BULK_MAX + '件までです（いまは' + n + '件）。期間を分けてください';
    if (!String(bk.name || '').trim()) return '名前を入れてください';
    if (!bk.allDay && (!bk.startTime || !bk.endTime)) return '時刻を入れるか、「終日」にしてください';
    if (!bk.allDay && bk.endTime <= bk.startTime) return '終了の時刻は開始より後にしてください';
    return '';
  }

  function bulkChange(t) {
    var p = S.plan, bk = p.bulk, f = t.dataset.pb;
    if (!f) return;
    if (f === 'from' || f === 'to') {
      var v = t.value;
      if (!inPeriodDate(v)) { renderPlan(); return; }
      bk[f] = v;
      if (bk.to < bk.from) { if (f === 'from') bk.to = v; else bk.from = v; }
      bk.calMonth = bk.from.slice(0, 7);
    } else if (f === 'wd') {
      var w = +t.value, i = bk.wds.indexOf(w);
      if (t.checked && i < 0) bk.wds.push(w); else if (!t.checked && i >= 0) bk.wds.splice(i, 1);
    } else if (f === 'pick') { bk.pick[t.value] = t.checked; }
    else if (f === 'status') { bk.status = t.value === '確定' ? '確定' : '下書き'; renderPlan(); return; }   // 確定で作る（v43〜）
    else if (f === 'autoOpen') { bk.autoOpen = t.checked; return; }   // v46〜
    else if (f === 'color') { bk.color = t.value; return; }   // v47〜
    else if (f === 'person') {
      var pi = bk.people.indexOf(t.value);
      if (t.checked && pi < 0) bk.people.push(t.value); else if (!t.checked && pi >= 0) bk.people.splice(pi, 1);
      renderBulkDates(); return;
    } else if (f === 'dperson') {
      var dd = t.dataset.day, ps = bk.dayPeople[dd] = bk.dayPeople[dd] || bk.people.slice(), di = ps.indexOf(t.value);
      if (t.checked && di < 0) ps.push(t.value); else if (!t.checked && di >= 0) ps.splice(di, 1);
      renderBulkDates(); return;
    }
    else if (f === 'allDay') bk.allDay = t.checked;
    else if (f === 'name' || f === 'memo' || f === 'calDesc') {   // 打つたびに input で反映済み。離れたときの change では描き直さない（押したボタンが消えないように）
      if (bk[f] !== t.value) { bk[f] = t.value; renderBulkDates(); }
      return;
    }
    else if (f === 'type') {
      bk.type = t.value;
      var roles = ROLES_BY_TYPE[bk.type] || [];
      var fit = function (a) { Object.keys(a).forEach(function (k) { a[k] = a[k].filter(function (r) { return roles.indexOf(r) >= 0; }); }); };
      fit(bk.assign);
      Object.keys(bk.dayAssign).forEach(function (d) { fit(bk.dayAssign[d]); });   // 種類で使えなくなった役割は日ごとの分からも外す
    } else bk[f] = t.value;
    if (f === 'startTime' || f === 'endTime') return;
    p.msg = null;
    renderPlan();
  }

  function bulkSave() {
    var p = S.plan, bk = p.bulk;
    if (p.busy) return;
    var err = bulkCheck(bk);
    if (err) { bk.confirm = false; p.msg = { kind: 'ng', text: '⚠ ' + err }; renderPlan(); return; }
    var dates = bulkChosen(bk), roles = bulkRoles(bk);
    // 日ごとの担当・不在の人（v42〜）
    var days = dates.map(function (d) {
      var a = bulkDayAssign(bk, d), assignments = [];
      if (bk.type !== '不在') S.staff.forEach(function (st) { (a[st.staffId] || []).forEach(function (r) { if (roles.indexOf(r) >= 0) assignments.push({ staffId: st.staffId, role: r }); }); });
      return { date: d, assignments: assignments, people: bk.type === '不在' ? bulkDayPeople(bk, d).slice() : [] };
    });
    var reqMonth = S.month;
    var body = {
      month: reqMonth, opId: bk.opId, days: days, type: bk.type, name: bk.name, venue: bk.venue, allDay: !!bk.allDay,
      startTime: bk.allDay ? '' : bk.startTime, endTime: bk.allDay ? '' : bk.endTime, memo: bk.memo, calDesc: bk.calDesc || '', status: bk.status === '確定' ? '確定' : '下書き',
      autoOpen: bk.autoOpen !== false, color: bk.color || ''
    };
    p.busy = true;
    p.msg = { kind: 'busy', text: dates.length + '件作っています…' };
    renderPlan();
    api('saveAppEventsBulk', body, 90000).then(function (r) {
      planApply(r, reqMonth);
      var n = (r.saved && r.saved.count) || dates.length;
      p.bulk = null;
      p.start = dates[0]; p.end = dates[dates.length - 1]; p.pick = 'start';
      if (S.month !== dates[0].slice(0, 7) && monthsOf(S.period).indexOf(dates[0].slice(0, 7)) >= 0) S.month = dates[0].slice(0, 7);
      var range = '（' + shortDays([dates[0]]) + (dates.length > 1 ? '〜' + shortDays([dates[dates.length - 1]]) : '') + '）';
      p.msg = body.status === '確定'
        ? { kind: 'ok', html: '✓ ' + esc(bk.name + '：' + n + '件を確定で作りました' + range + (r.saved && r.saved.opened ? '。参加の受付も始めました' : '')) + ' <button type="button" class="mini" data-pa="goto-events">予定と担当で参加の受付・カレンダー反映へ</button>' }
        : { kind: 'ok', text: '✓ ' + bk.name + '：' + n + '件を下書きで作りました' + range + '。確定は1件ずつ「開く」か［下書きをまとめて確定］から' };
      if (body.status === '確定') loadCalStatus();
      saveCache();
    }, function (e) {
      p.msg = { kind: 'ng', text: '⚠ 作れませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { p.busy = false; renderPlan(); renderEvents(); });
  }

  /** 時間の指定：手で変えていなければ種類で決める（練習会はオン、合宿・大会はオフ） */
  function planPartial(ed) { return typeof ed.partial === 'boolean' ? ed.partial : !!PARTIAL_DEFAULT[ed.type]; }

  function staffCands(dates) {
    var rank = { full: 0, part: 1, maybe: 2, none: 3, ng: 4 };
    return S.staff.map(function (st, i) { return { st: st, i: i, c: planCat(staffVal, st.staffId, dates) }; })
      .sort(function (a, b) { return rank[a.c.cat] - rank[b.c.cat] || b.c.o - a.c.o || b.c.t - a.c.t || a.i - b.i; });
  }

  /** 今の参加の回答（v45〜）：今の日時の回答がある選手の数と家庭の数（答え直し待ちは数えない） */
  function answerStatsOf(ev) {
    var by = (ev.answers && ev.answers.byAthlete) || {}, ids = Object.keys(by), fam = {};
    ids.forEach(function (id) { var a = (S.athletes || []).filter(function (x) { return x.athleteId === id; })[0]; fam[(a && a.familyId) || id] = true; });
    return { athletes: ids.length, families: Object.keys(fam).length };
  }
  /** 日時の変わり方：'dates'（日付が変わる）／'time'（時刻・終日だけ）／''（変わらない） */
  function planDateChange(ed) {
    var o = ed.orig;
    if (!o) return '';
    if (o.startDate !== ed.startDate || o.endDate !== ed.endDate) return 'dates';
    if (!!o.allDay !== !!ed.allDay) return 'time';
    if (!ed.allDay && (o.startTime !== ed.startTime || o.endTime !== ed.endTime)) return 'time';
    return '';
  }

  function savePlan(status, answerMode) {
    var p = S.plan, ed = p.ed;
    if (p.busy) return;
    if (!String(ed.name || '').trim()) { p.msg = { kind: 'ng', text: '⚠ 名前を入れてください' }; renderPlan(); return; }
    if (!edHasDates(ed)) { p.msg = { kind: 'ng', text: '⚠ 開始日と終了日を選んでください' }; renderPlan(); return; }
    if (String(ed.calDesc || '').length > CAL_DESC_MAX) { p.msg = { kind: 'ng', text: '⚠ カレンダーの説明は' + CAL_DESC_MAX + '字までです' }; renderPlan(); return; }
    if (!ed.allDay && (!ed.startTime || !ed.endTime)) { p.msg = { kind: 'ng', text: '⚠ 時刻を入れるか、「終日」にしてください' }; renderPlan(); return; }
    if (dayCount(ed.startDate, ed.endDate) > DATES_MAX) { p.msg = { kind: 'ng', text: '⚠ 期間は' + DATES_MAX + '日までです（いまは' + dayCount(ed.startDate, ed.endDate) + '日）' }; renderPlan(); return; }   // v50〜：黙って打ち切らない
    // まとめて登録と同じ検査（v49〜）。サーバーでも同じ検査をしている
    if (ed.endDate < ed.startDate) { p.msg = { kind: 'ng', text: '⚠ 終了日は開始日と同じか後にしてください' }; renderPlan(); return; }
    if (!ed.allDay && ed.startDate === ed.endDate && ed.endTime <= ed.startTime) { p.msg = { kind: 'ng', text: '⚠ 終了の時刻は開始より後にしてください' }; renderPlan(); return; }
    if (status === '下書き' && ed.id && ed.status === '確定' && !window.confirm('この予定を下書きに戻します。\n家族とスタッフから見えなくなります。よろしいですか？')) return;   // v50〜
    if (status === '中止' && ed.status !== '中止' && !window.confirm('この予定を中止にします。\nカレンダーからは次の反映で消え、家族にも出なくなります。よろしいですか？')) return;
    // 参加の回答がある予定の日時を変えるとき：回答を残すか、答え直してもらうかを選んでから保存（v45〜）
    var chg = ed.id ? planDateChange(ed) : '';
    if (chg && ed.ansStats && ed.ansStats.athletes && !answerMode) {
      ed.ansAsk = { status: status, kind: chg, mode: chg === 'dates' ? 'recheck' : 'keep' };
      renderPlanEditor();
      var box = document.querySelector('#plEditor .ans-ask');
      if (box && box.scrollIntoView) box.scrollIntoView({ block: 'center' });
      return;
    }
    var roles = ROLES_BY_TYPE[ed.type] || [];
    var assignments = [];
    var dts = datesBetween(ed.startDate, ed.endDate);
    S.staff.forEach(function (st) {
      var ds = ((ed.assignDays || {})[st.staffId] || dts).filter(function (d) { return dts.indexOf(d) >= 0; });
      (ed.assign[st.staffId] || []).forEach(function (r) { if (roles.indexOf(r) >= 0) assignments.push({ staffId: st.staffId, role: r, days: ds.length ? ds : dts }); });
    });
    var body = {
      opId: ed.opId, id: ed.id || undefined, type: ed.type, name: ed.name, venue: ed.venue,
      startDate: ed.startDate, endDate: ed.endDate, allDay: !!ed.allDay, startTime: ed.allDay ? '' : ed.startTime, endTime: ed.allDay ? '' : ed.endTime,
      status: status, memo: ed.memo, calDesc: ed.calDesc || '', assignments: ed.type === '不在' ? [] : assignments, people: ed.type === '不在' ? ed.people : []
    };
    if (PARTIAL_DEFAULT.hasOwnProperty(ed.type)) body.partial = planPartial(ed);
    if (answerMode === 'keep' || answerMode === 'recheck') body.answerMode = answerMode;
    body.autoOpen = ed.autoOpen !== false;   // 確定したらすぐ受付を始める（v46〜）
    body.color = ed.color || '';   // 色（v47〜。''＝自動）
    try { var lgBody = planLodgingBody(ed); } catch (err) { p.msg = { kind: 'ng', text: '⚠ ' + err.message }; renderPlan(); return; }
    if (lgBody !== undefined) body.lodging = lgBody;
    var label = (status === '下書き' ? '下書きで保存しました' : status === '中止' ? '中止にしました' : '確定しました') +
      (body.answerMode ? '（参加の回答は' + (body.answerMode === 'keep' ? '残しました' : '答え直してもらいます') + '）' : '');
    ed.ansAsk = null;
    planOp('saveAppEvent', body, label, status === '確定');
  }

  /** 計画の保存の結果を入れる（v49〜）：結果は「送ったときの月」の予定。保存中に月を変えても、今の月には入れない。
   *  ほかの月は捨てて読み直す（今の月が別の月なら、renderPlan が読み込む） */
  function planApply(r, reqMonth) {
    var m0 = (r && r.month) || reqMonth;
    setEvents(m0, r);
    Object.keys(S.events).forEach(function (m) { if (m !== m0) delete S.events[m]; });
  }

  function planOp(action, body, label, linkEvents) {
    var p = S.plan, ed = p.ed;
    p.busy = true;
    p.msg = { kind: 'busy', text: '保存中…' };
    renderPlan();
    var reqMonth = S.month;
    api(action, Object.assign({ month: reqMonth }, body)).then(function (r) {
      planApply(r, reqMonth);   // ほかの月（期間が月をまたぐ・日付を動かした）は読み直す
      if (ed) { p.start = ed.startDate; p.end = ed.endDate; p.pick = 'start'; }
      p.ed = null;
      if (r.saved && r.saved.opened) label += '。参加の受付も始めました';   // v46〜
      p.msg = { kind: 'ok', html: '✓ ' + esc((ed && ed.name ? ed.name + '：' : '') + label) +
        (linkEvents ? ' <button type="button" class="mini" data-pa="goto-events">予定と担当で参加の受付・カレンダー反映へ</button>' : '') };
      saveCache();
      loadCalStatus();
    }, function (e) {
      p.msg = { kind: 'ng', text: '⚠ 保存できませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { p.busy = false; renderPlan(); renderEvents(); });
  }

  // ---------------------------------------------------------------- 日ごとの担当（v22〜・城さん決定 2026-10-12）
  // ★ 担当の人ごとに来る日を持つ（役割は日ごとに変えない）。担当にした直後は○の日だけ（○が無ければ全日）
  // ★ 2日以上の予定だけ日のボタンを出す。来る日は1日以上（全部外すことはできない）

  function shortDays(days) { return days.map(function (d) { return (+d.slice(5, 7)) + '/' + (+d.slice(8, 10)); }).join('・'); }

  /** 担当にした直後の来る日：その人の○の日。○が1日もなければ全日 */
  function defaultAssignDays(staffId, dates) {
    var o = dates.filter(function (d) { return valueOf(staffId, d).s === '○'; });
    return o.length ? o : dates.slice();
  }

  /** 日のボタン（押すと付け外し）。attrs は data-* を付ける文字列 */
  function dayChips(dates, on, attrs, dis) {
    return '<span class="day-chips">' + dates.map(function (d) {
      var x = on.indexOf(d) >= 0;
      return '<button type="button" class="day-chip' + (x ? ' on' : '') + '" aria-pressed="' + x + '" data-day="' + d + '"' + attrs + (dis ? ' disabled' : '') + '>' + (+d.slice(5, 7)) + '/' + (+d.slice(8, 10)) + '<small>' + WD[weekday(d)] + '</small></button>';
    }).join('') + '</span>';
  }

  /**
   * 2つの切り替え（v61〜・城さん 2026-12-10）：設定の「今」がひと目で分かるように。
   * 今の方を塗りつぶし（オン＝緑・オフ＝灰色）、もう一方は枠だけのボタン（押すと変える）。下に「今：…」の1行
   * o = { label, on: 今オンか, onText, offText, nowOn, nowOff, attrs(押す方のボタンの属性。v は '1'＝オンにする／'0'＝オフにする), dis }
   */
  function segSwitch(o) {
    var b = function (isOn) {
      var cur = isOn === !!o.on;
      return cur
        ? '<span class="seg-b cur ' + (isOn ? 'is-on' : 'is-off') + '" aria-current="true">' + esc(isOn ? o.onText : o.offText) + '</span>'
        : '<button type="button" class="seg-b" ' + o.attrs(isOn ? '1' : '0') + (o.dis ? ' disabled' : '') + '>' + esc(isOn ? o.onText : o.offText) + '</button>';
    };
    return '<div class="seg-row' + (o.cls ? ' ' + o.cls : '') + '"><span class="seg-label">' + esc(o.label) + '</span><span class="seg" role="group" aria-label="' + esc(o.label) + '">' + b(true) + b(false) + '</span>' +
      '<div class="seg-now">今：' + esc(o.on ? o.nowOn : o.nowOff) + '</div></div>';
  }

  // ---- 予定カードの折りたたみ（v58〜・城さん依頼 2026-12-09）：管理者・スタッフの「予定と担当」だけ
  //   最初はすべて閉じる（1〜2行の要約）。押すと開いて今までと同じ中身。開いた・閉じたは端末に覚える（月を移っても・読み直しても）
  //   ［すべて開く］［すべて閉じる］は「ふだんの形」を変える（1件ずつ開いた・閉じたものは忘れる）
  var EV_FOLD_KEY = 'micops_ev_fold_v1', EV_FOLD_MAX = 300;
  function evFoldState() {
    if (S.evFold) return S.evFold;
    var st = { def: 'closed', ex: {}, order: [] };
    try {
      var raw = JSON.parse(localStorage.getItem(EV_FOLD_KEY) || 'null');
      if (raw && (raw.def === 'open' || raw.def === 'closed')) {
        st.def = raw.def;
        if (raw.ex && typeof raw.ex === 'object' && !Array.isArray(raw.ex)) Object.keys(raw.ex).forEach(function (k) { if (typeof raw.ex[k] === 'boolean') st.ex[k] = raw.ex[k]; });   // 壊れた値は捨てる
        st.order = (Array.isArray(raw.order) ? raw.order : []).filter(function (k) { return typeof k === 'string' && st.ex.hasOwnProperty(k); });
        Object.keys(st.ex).forEach(function (k) { if (st.order.indexOf(k) < 0) st.order.push(k); });
      }
    } catch (e) { /* 読めなければ最初の形 */ }
    return (S.evFold = st);
  }
  function evFoldSave() { try { localStorage.setItem(EV_FOLD_KEY, JSON.stringify(S.evFold)); } catch (e) { /* 覚えられなくても動く */ } }
  function evFoldOpen(key) { var st = evFoldState(); return st.ex.hasOwnProperty(key) ? !!st.ex[key] : st.def === 'open'; }
  function evFoldSet(key, open) {
    var st = evFoldState();
    st.ex[key] = open;
    st.order = st.order.filter(function (k) { return k !== key; }).concat([key]);
    while (st.order.length > EV_FOLD_MAX) delete st.ex[st.order.shift()];   // 古いものから忘れる
    evFoldSave();
  }
  function evFoldAll(open) { var st = evFoldState(); st.def = open ? 'open' : 'closed'; st.ex = {}; st.order = []; evFoldSave(); }

  /** 閉じたカードの要約：種類・担当（未定は目立たせる）・参加人数・宿泊の泊数と未回答・中止など */
  function evFoldSummary(ev) {
    var chips = [];
    var flag = function (t) { chips.push('<span class="evs-flag">' + t + '</span>'); };
    var chip = function (t) { chips.push('<span class="evs-chip">' + t + '</span>'); };
    chips.push('<span class="badge type">' + esc(ev.type === '練習' ? '練習会' : ev.type) + '</span>');
    if (ev.appStatus === '中止' || ev.cancelled) flag('中止');
    if (ev.appStatus === '下書き') flag('下書き');
    if (ev.replaced) chip('置き換え済み');
    if (ev.type === '不在') {
      chip('不在：' + (ev.absentees && ev.absentees.length ? ev.absentees.map(function (id) { return esc(nameOf(id)); }).join('・') : '未定'));
    } else if (ev.assigned.length) {
      var names = [];
      ev.assigned.forEach(function (a) { var n = nameOf(a.staffId); if (names.indexOf(n) < 0) names.push(n); });
      var warn = ev.assigned.some(function (a) { var c = availOn(a.staffId, a.days || ev.dates); return c.x || c.n; });
      chips.push('<span class="evs-chip evs-who">担当：' + esc(names.join('・')) + (warn ? ' <span class="warn">⚠</span>' : '') + '</span>');
      // 役割が2つある予定（合宿のコーチ・引率など）で、足りない役割がある（v58〜 レビュー対応）
      var missing = (ev.roles || []).filter(function (r) { return !ev.assigned.some(function (a) { return a.role === r; }); });
      if (missing.length && !ev.cancelled && !ev.replaced) flag('担当一部未定（' + missing.map(function (r) { return ROLE_SHORT[r] || r; }).join('・') + '）');
    } else if ((ev.roles || []).length && !ev.cancelled && !ev.replaced) flag('担当未定');
    var a = ev.answers;
    if (a) chip('参加' + a.yes.length + '名' + (a.open ? '' : '・受付前'));
    if (a && a.travel && a.travel.on) {   // 移動（v60〜）
      chip('移動 城と一緒' + a.travel.together.length + '・各自' + a.travel.self.length);
      if (a.travel.unanswered.length) flag('移動未回答' + a.travel.unanswered.length + '名');
    }
    var l = ev.lodging;
    if (l) {
      chip('宿泊' + l.nights.length + '泊');
      var un = 0;
      (l.summary || []).forEach(function (x) { un = Math.max(un, x.unanswered ? x.unanswered.length : (x.unansweredCount || 0)); });
      if (un) flag('宿泊未回答 最大' + un + '名');   // 夜ごとの未回答の人数のいちばん多い夜（v58〜 レビュー対応：何の数か分かる形）
    }
    var off = offOf(ev);
    if (off.length) chip('オフ' + off.length + '日');
    return chips.join('');
  }

  function renderEventCard(ev) {
    if (!S.family) {   // 管理者・スタッフ：閉じたカード／開いたカード（v58〜）
      var unfold = evFoldOpen(ev.key);
      var head = '<button type="button" class="ev-fold" data-act="fold" data-key="' + ev.key + '" aria-expanded="' + unfold + '">' +
        '<span class="ev-fold-main"><span class="ev-date">' + evDateLabel(ev) + '</span><span class="ev-title">' + esc(ev.title) + '</span></span>' +
        '<span class="ev-fold-sum">' + evFoldSummary(ev) + '</span><span class="ev-fold-arrow" aria-hidden="true">' + (unfold ? '▴' : '▾') + '</span></button>';
      if (!unfold) return '<article class="ev folded' + (ev.appStatus === '下書き' ? ' draft' : '') + (ev.replaced || ev.cancelled ? ' dim' : '') + '" data-key="' + ev.key + '">' + head + '</article>';
      return renderEventCardFull(ev, head);
    }
    return renderEventCardFull(ev, '');
  }

  function renderEventCardFull(ev, head) {
    var open = S.openEvent === ev.key;
    var badges = '<span class="badge type">' + esc(ev.type) + (ev.typeFixed ? '✎' : '') + '</span>' +
      (ev.venue ? '<span class="badge venue">' + esc(ev.venue) + (ev.venueFixed ? '✎' : '') + '</span>' : '<span class="badge novenue">会場：' + (ev.venueFixed ? '絞らない✎' : '推定なし') + '</span>') +
      (ev.tentative ? '<span class="badge tent">仮</span>' : '') +
      (ev.cal === 'レッスン' ? '<span class="badge calsrc">MICレッスン</span>' : '') +
      (ev.cal === 'Deacon' ? '<span class="badge calsrc">アプリで登録</span>' : '') +
      (ev.cal === 'アプリ' ? '<span class="badge app">アプリの予定</span>' : '') +
      (ev.appStatus === '下書き' ? '<span class="badge draft">下書き（管理者だけに表示）</span>' : '') +
      (ev.appStatus === '中止' ? '<span class="badge tent">中止</span>' : '') +
      (ev.replaced ? '<span class="badge calsrc">アプリ版に置き換え済み（計画・反映・スタッフ・家族から隠しています）</span>' : '');
    var absent = ev.type === '不在';   // スタッフの不在期間：担当は付けず「不在：誰」を出す
    var assigned = ev.assigned.length ? ev.assigned.map(function (a) {
      var days = a.days || ev.dates;   // 来る日だけで警告する（v22〜）
      var c = availOn(a.staffId, days);
      var warn = c.x ? ' <span class="warn">⚠×の日あり</span>' : (c.n ? ' <span class="warn">⚠未回答の日あり</span>' : '');
      return '<b>' + esc(nameOf(a.staffId)) + '</b>（' + (ROLE_SHORT[a.role] || esc(a.role)) + (a.allDays === false ? '・' + shortDays(days) : '') + '）' + warn;
    }).join('、') : '<span class="muted">未定</span>';
    var h = '<article class="ev' + (open ? ' open' : '') + (head ? ' unfolded' : '') + (ev.appStatus === '下書き' ? ' draft' : '') + (ev.replaced || ev.cancelled ? ' dim' : '') + '" data-key="' + ev.key + '">' +
      (head || '<div class="ev-date">' + evDateLabel(ev) + '</div><h3 class="ev-title">' + esc(ev.title) + '</h3>') +
      (ev.titleFixed && ev.titleOrig ? '<div class="ev-orig muted">元の名前：' + esc(ev.titleOrig) + '</div>' : '') +   // 予定名を直した予定（v31〜）
      (ev.location ? '<div class="ev-loc">' + esc(ev.location) + '</div>' : '') +
      '<div class="badges">' + badges + '</div>' +
      (ev.memo && !S.family ? '<div class="ev-memo">メモ：' + esc(ev.memo) + '</div>' : '') +
      (S.family ? '' : absent
        ? '<div class="ev-assigned ev-absent">不在：' + (ev.absentees && ev.absentees.length ? ev.absentees.map(function (id) { return '<b>' + esc(nameOf(id)) + '</b>'; }).join('・') + (ev.absentFixed ? '✎' : '') : '<span class="muted">（未定）</span>') + '</div>'
        : '<div class="ev-assigned">担当：' + assigned + '</div>') +
      participantsHtml(ev) + lodgingHtml(ev) + evLgHtml(ev) + talkBtnHtml(ev, S.month);
    if (S.me.isAdmin) {
      h += '<button type="button" class="ev-open' + (open ? ' is-open' : '') + '" data-act="open" data-key="' + ev.key + '">' +
        (open ? '閉じる ▴' : absent
          ? '<span class="ev-open-icon" aria-hidden="true">✎</span>種類・不在の人を直す<span class="ev-open-arrow" aria-hidden="true">▾</span>'
          : '<span class="ev-open-icon" aria-hidden="true">＋</span>担当を決める<small>空いている人を見る</small><span class="ev-open-arrow" aria-hidden="true">▾</span>') + '</button>';
      if (open) h += renderEventDetail(ev);
    }
    return h + '</article>';
  }

  /**
   * 選手（練習会・合宿・大会）：空き状況（○△×）と、参加の回答を分けて出す
   *   行ける：○2名（A・B）・一部の日○1名・△1名／参加：確定1名（A）・不参加1名・未回答3名［受付中］
   */
  function participantsHtml(ev) {
    var p = ev.avail;
    if (!p) return '';
    var nm = function (x) { return esc(x.name); };
    var av = ['<span class="mk s-o">○</span>' + (p.days > 1 ? '全日' : '') + p.full.length + '名' + (p.full.length ? '（' + p.full.map(nm).join('・') + '）' : '')];
    if (p.partial.length) av.push('一部の日○' + p.partial.length + '名（' + p.partial.map(function (x) { return nm(x) + ' ' + x.o + '/' + p.days + '日'; }).join('・') + '）');
    av.push('<span class="mk s-t">△</span>' + p.maybe.length + '名' + (p.maybe.length ? '（' + p.maybe.map(function (x) { return nm(x) + (x.note ? '：' + esc(x.note) : ''); }).join('・') + '）' : ''));
    var h = '<div class="ev-part">行ける：' + av.join('・') + '</div>';
    var a = ev.answers;
    if (a) {
      var un = a.unanswered.length + a.recheck.length;
      h += offLine(ev);   // オフ日（v56〜）
      h += '<div class="ev-part ev-ans">参加（1日以上）<b>' + a.yes.length + '名</b>' + (a.yes.length ? '（' + a.yes.map(nm).join('・') + '）' : '') +
        '・不参加' + a.no.length + '名' + (a.no.length ? '（' + a.no.map(nm).join('・') + '）' : '') +
        '・未回答' + un + '名' + (a.recheck.length ? '（うち日時変更で要確認' + a.recheck.length + '名）' : '') +
        ' <span class="badge ' + (a.open ? 'venue' : 'novenue') + '">' + (a.open ? '受付中' : '受付していない') + '</span>' + '</div>';
      if (S.me.isAdmin) h += segSwitch({   // 参加の受付（v61〜：2つの切り替え）
        label: '参加の受付', on: a.open, onText: '受付中', offText: '止めている', cls: 'seg-open',
        nowOn: '家族が参加を答えられます', nowOff: '家族は参加を答えられません',
        attrs: function (v) { return 'data-act="answer-open" data-key="' + esc(ev.key) + '" data-open="' + v + '"'; }, dis: S.evBusy
      });
      // 移動（v60〜）：城と一緒・各自・未回答の人数と名前（管理者・スタッフ）
      var tv = a.travel && a.travel.on ? a.travel : null;
      if (tv) h += '<div class="ev-part ev-travel">移動：城と一緒<b>' + tv.together.length + '名</b>' + (tv.together.length ? '（' + tv.together.map(nm).join('・') + '）' : '') +
        '・各自<b>' + tv.self.length + '名</b>' + (tv.self.length ? '（' + tv.self.map(nm).join('・') + '）' : '') +
        '・未回答' + tv.unanswered.length + '名' + (tv.unanswered.length ? '（' + tv.unanswered.map(nm).join('・') + '）' : '') + '</div>';
      // 日ごとの内訳（v15〜）。受付前で回答もなければ出さない（長い合宿で空の行が並ばないように）
      var anyAns = a.open || a.yes.length || a.no.length || a.recheck.length;
      if (anyAns) h += '<ul class="ev-days">' + (a.days || []).map(function (d) {
        // 日ごとに、誰がどの区分か（名前）を出す。未回答は人数だけ
        var who = function (xs) { return xs.length ? '（' + xs.map(function (x) { return esc(x.name); }).join('・') + '）' : ''; };
        var parts = [];
        if (a.partial || d.time.length) {
          parts.push('終日' + d.full.length + who(d.full));
          if (d.time.length) parts.push('時間指定' + d.time.length + '（' + d.time.map(function (x) { return esc(x.name) + ' ' + esc(x.start) + '–' + esc(x.end); }).join('、') + '）');
        } else parts.push('参加' + d.full.length + who(d.full));
        parts.push('不参加' + d.no.length + who(d.no), '未回答' + d.unanswered.length);
        // 家族の備考（管理者だけ。サーバーは管理者にだけ返す）
        var notes = (d.notes || []).map(function (x) { return '<div class="ev-note">備考：' + esc(x.name) + ' ' + esc(x.note) + '</div>'; }).join('');
        if (tv) {   // 移動（v60〜）：その日に参加する人の移動の人数
          var on = d.full.concat(d.time);
          var tw = on.filter(function (x) { return tv.byId[x.id] === '城と一緒'; }).length, ts = on.filter(function (x) { return tv.byId[x.id] === '各自'; }).length;
          parts.push('移動 城と一緒' + tw + '・各自' + ts + (on.length - tw - ts ? '・未回答' + (on.length - tw - ts) : ''));
        }
        return '<li>' + md(d.date) + '：' + parts.join('・') + notes + '</li>';
      }).join('') + '</ul>';
      if (S.me.isAdmin) {
        h += segSwitch({   // 時間の指定（v61〜：2つの切り替え）
          label: '時間の指定', on: a.partial, onText: '受け付ける', offText: '受け付けない', cls: 'seg-partial',
          nowOn: '家族は時間を指定して答えられます', nowOff: '家族は「参加／不参加」だけで答えます',
          attrs: function (v) { return 'data-act="answer-partial" data-key="' + esc(ev.key) + '" data-on="' + v + '"'; }, dis: S.evBusy
        });
        h += segSwitch({   // 移動の質問（v60〜。v61〜：2つの切り替え）
          label: '移動の質問', on: !!tv, onText: '出す', offText: '出さない', cls: 'seg-travel',
          nowOn: '家族に移動（城さんと一緒／各自）を聞いています', nowOff: '家族には移動を聞いていません',
          attrs: function (v) { return 'data-act="travel-q" data-key="' + esc(ev.key) + '" data-on="' + v + '"'; }, dis: S.evBusy
        });
        if (ev.dates.length > 1) {   // オフ日（v56〜）：押した日をオフにする／戻す。オフの日は家族に回答を聞かない。宿泊・担当はそのまま
          h += '<div class="ev-offset">オフ日：' + dayChips(ev.dates, offOf(ev), ' data-act="off-day" data-key="' + ev.key + '"', S.evBusy) +
            '<small class="muted">押した日がオフ（練習なし）になります。家族には回答を聞きません。宿泊・担当は変わりません</small>' +
            '<div class="seg-now">今：' + (offOf(ev).length ? esc(offOf(ev).map(function (d) { return md(d) + '（' + WD[weekday(d)] + '）'; }).join('・')) + 'がオフ（練習なし）' : 'オフの日はありません') + '</div></div>';   // v61〜
        }
      }
    }
    return h;
  }

  function renderEventDetail(ev) {
    var h = '<div class="ev-detail">';
    ev.roles.forEach(function (role) {
      h += '<section class="role-sec"><h4>' + ROLE_LABEL[role] + '</h4>';
      var mine = ev.assigned.filter(function (a) { return a.role === role; });
      if (mine.length) {
        h += '<ul class="cand assigned">' + mine.map(function (a) {
          var days = a.days || ev.dates;
          var c = availOn(a.staffId, days);
          return '<li><span class="nm">' + esc(nameOf(a.staffId)) + '</span><span class="av">' + c.label + '</span>' +
            (c.x ? '<span class="warn">⚠×の日あり</span>' : c.n ? '<span class="warn">⚠未回答の日あり</span>' : '') +
            '<button type="button" class="mini ghost" data-act="unassign" data-key="' + ev.key + '" data-staff="' + a.staffId + '" data-role="' + role + '"' + (S.evBusy ? ' disabled' : '') + '>外す</button>' +
            (ev.dates.length > 1 ? '<div class="assign-days">来る日：' + dayChips(ev.dates, days, ' data-act="assign-day" data-key="' + ev.key + '" data-staff="' + a.staffId + '" data-role="' + role + '"', S.evBusy) + '</div>' : '') + '</li>';
        }).join('') + '</ul>';
      }
      var top = ROLE_TOP[role];
      var rows = S.staff.map(function (st, i) {
        var r = S.roles[st.staffId] || null;
        return { st: st, i: i, c: availOn(st.staffId, ev.dates), pref: r ? r[role] : '', ok: venueOk(st.staffId, ev), hasRoles: !!r };
      }).filter(function (x) { return x.c.free && !mine.some(function (a) { return a.staffId === x.st.staffId; }); });
      var main = rows.filter(function (x) { return top.indexOf(x.pref) >= 0; });
      var rest = rows.filter(function (x) { return top.indexOf(x.pref) < 0; });
      main.sort(function (a, b) {
        return (b.ok - a.ok) || (top.indexOf(a.pref) - top.indexOf(b.pref)) || (b.c.full - a.c.full) || (a.i - b.i);
      });
      if (!main.length) h += '<p class="muted">空いていて、この役割を希望・可能としている人はいません。</p>';
      else h += '<ul class="cand">' + main.map(function (x) { return candRow(ev, role, x); }).join('') + '</ul>';
      if (rest.length) {
        h += '<p class="rest">ほかに空いている人：' + rest.map(function (x) {
          return esc(x.st.name) + '<small>（' + (x.pref ? esc(x.pref) : '役割未登録') + (x.ok ? '' : '・会場外') + '）</small>';
        }).join('、') + '</p>';
      }
      h += pickRow(ev, role, mine);
      h += '</section>';
    });
    var busy = ev.type === '不在' ? [] : S.staff.filter(function (st) { return !availOn(st.staffId, ev.dates).free; }).map(function (st) {
      return esc(st.name) + '<small>（' + availOn(st.staffId, ev.dates).label + '）</small>';
    });
    if (busy.length) h += '<p class="rest">行けない・未回答：' + busy.join('、') + '</p>';

    h += evNameHtml(ev);   // 予定名（v31〜）
    if (ev.cal === 'アプリ') {
      // アプリで作った予定は「計画」で直す（種類・名前・日時・会場・メモ・担当）
      h += '<div class="ev-meta"><h4>この予定を直す</h4><button type="button" class="mini" data-act="plan-edit" data-key="' + ev.key + '">計画で直す（日時・種類・担当など）</button></div>';
      return h + '</div>';
    }
    // 既存の予定を、アプリで作り直したとき：計画・反映・スタッフ・家族から隠す（自動では判定しない）
    h += '<div class="ev-meta"><h4>アプリ版に置き換え</h4>' +
      '<p class="hint">「計画」で同じ予定を作り直したら付けてください。計画・カレンダー反映・スタッフ・家族の画面から隠します（元のカレンダーは変えません）。</p>' +
      segSwitch({   // v61〜：2つの切り替え。置き換え済み＝隠している（オン＝灰色の方が分かりやすいので、オンの色は使わない）
        label: 'アプリ版に置き換え', on: !!ev.replaced, onText: '置き換え済み（隠す）', offText: '置き換えていない', cls: 'seg-replaced seg-neutral',
        nowOn: 'この予定は計画・反映・スタッフ・家族の画面から隠れています', nowOff: 'この予定は表示されています',
        attrs: function (v) { return 'data-act="replaced" data-key="' + esc(ev.key) + '" data-on="' + v + '"'; }, dis: S.evBusy
      }) + '</div>';
    // 種類・会場の手直し（アプリ側だけに保存。カレンダーには書かない）
    h += '<div class="ev-meta"><h4>種類・会場を直す</h4>' +
      '<label>種類 <select name="type" data-keep="type:' + ev.key + '"><option value="">自動（' + esc(ev.typeAuto) + '）</option>' +
      EVENT_TYPES.map(function (t) { return '<option' + (ev.typeFixed && ev.type === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select></label>' +
      '<label>会場 <select name="venue" data-keep="venue:' + ev.key + '"><option value="">自動（' + esc(ev.venueAuto || '推定なし') + '）</option>' +
      S.venues.map(function (v) { return '<option' + (ev.venueFixed && ev.venue === v ? ' selected' : '') + '>' + esc(v) + '</option>'; }).join('') +
      '<option value="' + VENUE_NONE + '"' + (ev.venueFixed && !ev.venue ? ' selected' : '') + '>会場で絞らない</option></select></label>' +
      // 不在の人（種類が不在のときだけ使う）
      '<fieldset class="absent-pick"' + (ev.type === '不在' ? '' : ' hidden') + '><legend>不在の人（種類＝不在のとき）</legend>' +
      S.staff.map(function (st) {
        var on = (ev.absentees || []).indexOf(st.staffId) >= 0;
        return '<label><input type="checkbox" name="people" value="' + esc(st.staffId) + '"' + (on ? ' checked' : '') + '> ' + esc(st.name) + '</label>';
      }).join('') + '</fieldset>' +
      '<button type="button" class="mini" data-act="meta" data-key="' + ev.key + '"' + (S.evBusy ? ' disabled' : '') + '>直す</button></div>';
    return h + '</div>';
  }

  /** 予定名の欄（v31〜・管理者だけ）。アプリで直した名前は元のカレンダーを読み直しても残る */
  function evNameHtml(ev) {
    if (ev.cal === 'Deacon') return '';
    var dis = S.evBusy ? ' disabled' : '';
    return '<div class="ev-meta ev-name"><h4>予定名を直す</h4>' +
      '<label>予定名 <input type="text" name="evname" maxlength="80" value="' + esc(ev.title) + '" aria-label="予定名"></label>' +
      (ev.titleFixed ? '<p class="hint">元の名前：' + esc(ev.titleOrig) + '（カレンダーを読み直しても、アプリで直した名前を出します）</p>'
        : '<p class="hint">' + (ev.cal === 'アプリ' ? '計画タブで直すのと同じです。' : 'アプリの中だけの名前です（元のカレンダーは変えません）。カレンダーを読み直しても、直した名前を出します。') + '</p>') +
      '<button type="button" class="mini" data-act="rename" data-key="' + ev.key + '"' + dis + '>予定名を保存</button>' +
      (ev.titleFixed ? ' <button type="button" class="link-btn" data-act="rename-reset" data-key="' + ev.key + '"' + dis + '>元の名前に戻す</button>' : '') + '</div>';
  }

  /** 全員から選ぶ：候補にいない人（希望しない・未回答・×・会場外）も担当にできる */
  function pickRow(ev, role, mine) {
    var opts = S.staff.filter(function (st) { return !mine.some(function (a) { return a.staffId === st.staffId; }); }).map(function (st) {
      var c = availOn(st.staffId, ev.dates);
      var r = S.roles[st.staffId];
      var notes = [c.label];
      if (r && r[role]) notes.push(r[role] === '積極的にやりたい' ? '積極的' : r[role]);
      if (!venueOk(st.staffId, ev)) notes.push('会場外');
      return '<option value="' + esc(st.staffId) + '">' + esc(st.name) + '（' + esc(notes.join('・')) + '）</option>';
    });
    if (!opts.length) return '';
    return '<div class="pick"><label>全員から選ぶ <select data-keep="pick:' + ev.key + ':' + role + '" aria-label="' + ROLE_LABEL[role] + 'の担当を全員から選ぶ"><option value="">選んでください</option>' + opts.join('') + '</select></label>' +
      '<button type="button" class="mini" data-act="assign-pick" data-key="' + ev.key + '" data-role="' + role + '"' + (S.evBusy ? ' disabled' : '') + '>担当にする</button>' +
      '<small class="pick-hint">電話で頼んだ人など、アプリ未入力の人もここから選べます</small></div>';
  }

  function candRow(ev, role, x) {
    var tag = x.ok ? '' : '<span class="out">' + (x.hasRoles ? '会場外' : '会場未登録') + '</span>';
    var pref = x.pref === '積極的にやりたい' ? '<span class="pref hi">積極的</span>' : '<span class="pref">' + esc(x.pref) + '</span>';
    var note = x.c.notes.length ? '<small class="tnote">△ ' + esc(x.c.notes.join('／')) + '</small>' : '';
    var escortNote = role === 'escort' && x.pref === '条件付き' && S.roles[x.st.staffId].escort_note ? '<small class="tnote">条件：' + esc(S.roles[x.st.staffId].escort_note) + '</small>' : '';
    return '<li class="' + (x.ok ? '' : 'outside') + '"><span class="nm">' + esc(x.st.name) + '</span>' + pref +
      '<span class="av">' + x.c.label + '</span>' + tag +
      '<button type="button" class="mini" data-act="assign" data-key="' + ev.key + '" data-staff="' + x.st.staffId + '" data-role="' + role + '"' + (S.evBusy ? ' disabled' : '') + '>担当にする</button>' +
      note + escortNote + '</li>';
  }

  // ================================================================ スタッフ管理（④・管理者だけ）
  //
  // ★ トークン（URL）は、表示しているあいだ画面の入力欄にあるだけ。状態にも端末にも保存しない。

  function appUrlFor(t) { return location.origin + location.pathname + '#t=' + t; }

  function setupStaffAdmin() {
    if (!S.me.isAdmin) return;
    S.staffAdmin = null;
    byId('staffAdminList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b || b.disabled || S.stBusy) return;
      var id = b.dataset.staff, name = b.dataset.name;
      if (b.dataset.act === 'url') {
        staffOp('staffUrl', { staffId: id }, function (r) { showUrl(name + 'さんのURL（本人にだけ送ってください）', r.token); });
      } else if (b.dataset.act === 'reissue') {
        if (!window.confirm(name + 'さんのURLを再発行します。\n今のURLはすぐ使えなくなります。よろしいですか？')) return;
        staffOp('reissueToken', { staffId: id }, function (r) {
          showUrl(name + 'さんの新しいURL（古いURLはもう使えません。本人にだけ送ってください）', r.token);
          loadStaffAdmin(true);
          refreshBoot();
        });
      } else if (b.dataset.act === 'disable' || b.dataset.act === 'enable') {
        var on = b.dataset.act === 'enable';
        if (!on && !window.confirm(name + 'さんのURLを無効にします。\nすぐ使えなくなり、みんなの予定にも出なくなります（入力済みの予定は消えません）。よろしいですか？')) return;
        staffOp('setActive', { staffId: id, active: on }, function (r) { S.staffAdmin = r.staff; hideUrl(); refreshBoot(); });
      }
    });
    byId('addStaffBtn').addEventListener('click', function () {
      var name = byId('newName').value.trim();
      if (!name) { setStStatus('ng', '表示名を入れてください'); return; }
      staffOp('addStaff', { name: name }, function (r) {
        byId('newName').value = '';
        showUrl(r.name + 'さん（' + r.staffId + '）を追加しました。URL（本人にだけ送ってください）', r.token);
        loadStaffAdmin(true);
        refreshBoot();
      });
    });
    byId('reissueAdminBtn').addEventListener('click', function () {
      if (!window.confirm('管理者URLを再発行します。\n今開いているこのURLもすぐ使えなくなります。新しいURLを必ず控えてください。よろしいですか？')) return;
      staffOp('reissueAdmin', {}, function (r) {
        dropLocalCache();   // 古いURLの前回の内容は使わない
        showUrl('新しい管理者URL（必ず控えてください。今のURLはもう使えません）', r.token);
        S.newAdminUrl = appUrlFor(r.token);
        byId('openNewAdmin').hidden = false;
      });
    });
    byId('copyUrl').addEventListener('click', function () {
      var input = byId('urlText');
      var done = function () { byId('copyMsg').textContent = '✓ コピーしました'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(input.value).then(done, function () { input.select(); byId('copyMsg').textContent = '選択しました。長押しでコピーしてください'; });
      } else { input.select(); byId('copyMsg').textContent = '選択しました。長押しでコピーしてください'; }
    });
    byId('openNewAdmin').addEventListener('click', function () {
      if (!S.newAdminUrl) return;
      location.replace(S.newAdminUrl);
      location.reload();
    });
    byId('hideUrl').addEventListener('click', hideUrl);
  }

  // ---------------------------------------------------------------- 家族・選手の管理（v11〜・管理者だけ）

  function setupFamilyAdmin() {
    if (!S.me.isAdmin) return;
    byId('famList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-fam]');
      if (!b || b.disabled || S.famBusy) return;
      var act = b.dataset.fam, fid = b.dataset.id, name = b.dataset.name;
      if (act === 'url') famOp('familyUrl', { familyId: fid }, function (r) { showUrl(name + 'のURL（この家族にだけ送ってください）', r.token); });
      else if (act === 'reissue') {
        if (!window.confirm(name + 'のURLを再発行します。\n今のURLはすぐ使えなくなります。よろしいですか？')) return;
        famOp('familyReissue', { familyId: fid }, function (r) { showUrl(name + 'の新しいURL（古いURLはもう使えません。この家族にだけ送ってください）', r.token); });
      } else if (act === 'disable' || act === 'enable') {
        var on = act === 'enable';
        if (!on && !window.confirm(name + 'のURLを無効にします。\nすぐ使えなくなり、この家族の選手はみんなの予定・参加者に出なくなります（入力済みの予定は消えません）。よろしいですか？')) return;
        famOp('familySetActive', { familyId: fid, active: on }, function () { hideUrl(); });
      } else if (act === 'add-ath') {
        var input = b.closest('li').querySelector('input[name="athName"]');
        var nm = input.value.trim();
        if (!nm) { setFamStatus('ng', '選手の氏名を入れてください'); return; }
        famOp('athleteAdd', { familyId: fid, name: nm });
      } else if (act === 'rename-ath') {
        var nn = window.prompt('選手の氏名（表示用）', name);
        if (nn == null || !nn.trim() || nn.trim() === name) return;
        famOp('athleteRename', { athleteId: b.dataset.ath, name: nn.trim() });
      } else if (act === 'ath-off' || act === 'ath-on') {
        if (act === 'ath-off' && !window.confirm(name + 'さんを無効にします（入力済みの予定は消えません）。よろしいですか？')) return;
        famOp('athleteSetActive', { athleteId: b.dataset.ath, active: act === 'ath-on' });
      }
    });
    byId('addFamilyBtn').addEventListener('click', function () {
      var name = byId('newFamily').value.trim();
      if (!name) { setFamStatus('ng', '家族の表示名を入れてください（例：有賀家）'); return; }
      famOp('familyAdd', { name: name }, function (r) {
        byId('newFamily').value = '';
        showUrl(name + '（' + r.familyId + '）を追加しました。続けて選手を追加してから、URLをこの家族にだけ送ってください', r.token);
      });
    });
  }

  function setFamStatus(kind, text) {
    var el = byId('famStatus');
    el.textContent = text;
    el.className = 'ev-status ' + kind;
  }

  function loadFamilies() {
    if (!S.me.isAdmin) return;
    loadCalShareAdmin();   // カレンダーの共有の一覧（v29〜）
    api('familyList').then(function (r) { S.families = r.families; setFamStatus('', ''); }, function (e) {
      setFamStatus('ng', /不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : '⚠ 読み込めませんでした：' + e.message);
    }).then(renderFamilies);
  }

  function famOp(action, payload, done) {
    S.famBusy = true;
    setFamStatus('busy', '保存中…');
    renderFamilies();
    api(action, payload).then(function (r) {
      if (r.families) S.families = r.families;
      setFamStatus('ok', '✓ ' + (action === 'familyUrl' ? 'URLを表示しました' : '保存しました'));
      if (done) done(r);
      if (action !== 'familyUrl') refreshBoot();   // 選手の一覧・参加者にも出す
    }, function (e) {
      setFamStatus('ng', '⚠ できませんでした：' + e.message);
    }).then(function () { S.famBusy = false; renderFamilies(); });
  }

  function renderFamilies() {
    if (!S.me || !S.me.isAdmin) return;
    var list = S.families || [];
    var dis = S.famBusy ? ' disabled' : '';
    byId('addFamilyBtn').disabled = !!S.famBusy;
    byId('famList').innerHTML = list.length ? list.map(function (f) {
      var nm = esc(f.name), id = esc(f.familyId);
      var aths = f.athletes.map(function (a) {
        var an = esc(a.name);
        return '<li class="' + (a.active ? '' : 'inactive') + '"><span>' + an + '<small>' + esc(a.athleteId) + '</small></span>' +
          '<button type="button" class="mini ghost" data-fam="rename-ath" data-id="' + id + '" data-ath="' + esc(a.athleteId) + '" data-name="' + an + '"' + dis + '>名前を直す</button>' +
          (a.active ? '<button type="button" class="mini ghost" data-fam="ath-off" data-id="' + id + '" data-ath="' + esc(a.athleteId) + '" data-name="' + an + '"' + dis + '>無効</button>'
            : '<button type="button" class="mini" data-fam="ath-on" data-id="' + id + '" data-ath="' + esc(a.athleteId) + '" data-name="' + an + '"' + dis + '>有効に戻す</button>') + '</li>';
      }).join('');
      return '<li class="fam ' + (f.active ? '' : 'inactive') + '"><div class="who"><b>' + nm + '</b><small>' + id + '</small>' +
        '<span class="badge ' + (f.active ? 'venue' : 'novenue') + '">' + (f.active ? '有効' : '無効') + '</span></div>' +
        '<div class="acts">' + (f.active ? '<button type="button" class="mini" data-fam="url" data-id="' + id + '" data-name="' + nm + '"' + dis + '>URLを表示</button>' : '') +
        '<button type="button" class="mini" data-fam="reissue" data-id="' + id + '" data-name="' + nm + '"' + dis + '>再発行</button>' +
        (f.active ? '<button type="button" class="mini ghost" data-fam="disable" data-id="' + id + '" data-name="' + nm + '"' + dis + '>無効にする</button>'
          : '<button type="button" class="mini" data-fam="enable" data-id="' + id + '" data-name="' + nm + '"' + dis + '>有効に戻す</button>') + '</div>' +
        '<ul class="ath-list">' + (aths || '<li class="muted">選手がまだいません</li>') + '</ul>' +
        '<div class="note-row"><input name="athName" type="text" maxlength="20" placeholder="選手の氏名" autocomplete="off"><button type="button" data-fam="add-ath" data-id="' + id + '"' + dis + '>選手を追加</button></div></li>';
    }).join('') : '<li class="muted">家族はまだ登録されていません</li>';
  }

  function showUrl(label, t) {
    byId('urlLabel').textContent = label;
    byId('urlText').value = appUrlFor(t);
    byId('copyMsg').textContent = '';
    byId('openNewAdmin').hidden = true;
    byId('urlBox').hidden = false;
    byId('urlBox').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function hideUrl() {
    byId('urlBox').hidden = true;
    byId('urlText').value = '';   // 画面からも消す
    byId('copyMsg').textContent = '';
  }

  function setStStatus(kind, text) {
    var el = byId('stStatus');
    el.textContent = text;
    el.className = 'ev-status ' + kind;
  }

  function loadStaffAdmin(force) {
    if (!S.me.isAdmin || (S.staffAdmin && !force)) { renderStaffAdmin(); return; }
    setStStatus('busy', '読み込み中…');
    api('staffList').then(function (r) {
      S.staffAdmin = r.staff;
      setStStatus('', '');
    }, function (e) {
      setStStatus('ng', '⚠ 読み込めませんでした：' + e.message);
    }).then(renderStaffAdmin);
  }

  function staffOp(action, payload, done) {
    S.stBusy = true;
    var show = action === 'staffUrl';   // URLを表示するだけ（保存ではない。v50〜）
    setStStatus('busy', show ? '表示中…' : '保存中…');
    renderStaffAdmin();
    api(action, payload).then(function (r) {
      setStStatus('ok', show ? '✓ URLを表示しました' : '✓ 保存しました');
      done(r);
    }, function (e) {
      setStStatus('ng', '⚠ できませんでした：' + e.message);
    }).then(function () { S.stBusy = false; renderStaffAdmin(); });
  }

  function renderStaffAdmin() {
    if (!S.me || !S.me.isAdmin) return;
    var list = S.staffAdmin || [];
    byId('staffAdminList').innerHTML = list.map(function (st) {
      var dis = S.stBusy ? ' disabled' : '';
      var nm = esc(st.name), id = esc(st.staffId);
      return '<li class="' + (st.active ? '' : 'inactive') + '"><div class="who"><b>' + nm + '</b><small>' + id + '</small>' +
        '<span class="badge ' + (st.active ? 'venue' : 'novenue') + '">' + (st.active ? '有効' : '無効') + '</span></div>' +
        '<div class="acts">' +
        (st.active ? '<button type="button" class="mini" data-act="url" data-staff="' + id + '" data-name="' + nm + '"' + dis + '>URLを表示</button>' : '') +
        '<button type="button" class="mini" data-act="reissue" data-staff="' + id + '" data-name="' + nm + '"' + dis + '>再発行</button>' +
        (st.active
          ? '<button type="button" class="mini ghost" data-act="disable" data-staff="' + id + '" data-name="' + nm + '"' + dis + '>無効にする</button>'
          : '<button type="button" class="mini" data-act="enable" data-staff="' + id + '" data-name="' + nm + '"' + dis + '>有効に戻す</button>') +
        '</div></li>';
    }).join('');
    byId('addStaffBtn').disabled = !!S.stBusy;
    byId('reissueAdminBtn').disabled = !!S.stBusy;
  }

  // ================================================================ カレンダー（v32〜・城さん依頼 2026-10-17）
  //
  // ★ 管理者・スタッフ・家族の全員。Google カレンダーの埋め込みではなく、アプリのデータ（events）で描く
  // ★ 出すのは練習会・合宿・大会だけ（下書き・置き換え済み・中止は出さない）。予定名は直した名前（v31〜）
  // ★ 月：7列の表に帯（複数日は1本）。1日に多いときは「+n」で畳む。左右スワイプ・［‹ ›］で月送り、［今日］。今日を強調
  // ★ 一覧：日付順。終わった予定は畳む
  // ★ 自分の印だけ重ねる：家族＝自分の家族の参加（参加／不参加／未回答）、スタッフ＝自分の○△×と担当。ほかの人の○・参加はマス目に出さない
  // ★ 帯・予定をタップすると「予定と担当」（家族は「練習会など」）のその予定のカードへ

  var CAL_TYPES = { '練習': '練習会', '合宿': '合宿', '大会': '大会' };
  var CAL_LANES = 3;   // 1週の帯の段数。超えた分は「+n」

  function setupCalTab() {
    var tab = byId('tab-cal');
    S.calView = 'month';
    // スタッフ・管理者：カレンダーは「予定と担当」と同じ月の予定を使う（同じものを2回読まない・前回の分もすぐ出る。v34〜）
    S.calData = S.family ? (S.calData || {}) : S.events;
    tab.querySelector('.cal-prev').addEventListener('click', function () { calMove(-1); });
    tab.querySelector('.cal-next').addEventListener('click', function () { calMove(1); });
    tab.querySelector('.cal-today').addEventListener('click', function () {
      S.calMonth = calTodayMonth(); S.calDay = todayJst() <= periodLastDay() ? todayJst() : null; calOpen();
    });
    tab.querySelectorAll('.cv-btn').forEach(function (b) {
      b.addEventListener('click', function () { S.calView = b.dataset.cv; S.calDay = null; calOpen(); });
    });
    tab.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cal-ev]');
      if (b) { calGoCard(b.dataset.calEv, b.dataset.month); return; }
      var d = e.target.closest('[data-cal-day]');
      if (d) { S.calDay = S.calDay === d.dataset.calDay ? null : d.dataset.calDay; renderCalTab(); }
    });
    // 左右スワイプで月送り（縦のスクロールは邪魔しない）
    var x0 = null, y0 = null;
    byId('calBody').addEventListener('touchstart', function (e) { var t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; }, { passive: true });
    byId('calBody').addEventListener('touchend', function (e) {
      if (x0 == null || S.calView !== 'month') return;
      var t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
      x0 = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) calMove(dx < 0 ? 1 : -1);
    });
  }

  function calTodayMonth() {
    var months = monthsOf(S.period), t = todayJst().slice(0, 7);
    return months.indexOf(t) >= 0 ? t : (t < months[0] ? months[0] : months[months.length - 1]);
  }

  function calMove(d) {
    var months = monthsOf(S.period);
    var i = months.indexOf(S.calMonth || calTodayMonth()) + d;
    if (i < 0 || i >= months.length) return;
    S.calMonth = months[i];
    S.calDay = null;
    calOpen();
  }

  /** 表示に要る月を読む（月の表＝その月、一覧＝期間の全部の月） */
  function calOpen() {
    S.calMonth = S.calMonth || calTodayMonth();
    var months = S.calView === 'list' ? monthsOf(S.period) : [S.calMonth];
    months.forEach(function (m) { calLoad(m); });
    renderCalTab();
  }

  function calLoad(month, force) {
    if (!S.family) return loadEvents(month, force);
    var cur = S.calData[month];
    if (cur && (cur.status === 'loading' || (cur.status === 'ok' && !force && Date.now() - cur.at < 60000))) return;
    S.calData[month] = { status: 'loading', data: cur && cur.data };
    api('events', { month: month }).then(function (r) {
      S.calData[month] = { status: 'ok', data: r, at: Date.now() };
      saveCache();
    }, function (e) {
      S.calData[month] = { status: 'error', error: e.message, data: cur && cur.data };
    }).then(function () { if (S.tab === 'cal') renderCalTab(); });
  }

  /** カレンダーに出す予定か（練習会・合宿・大会。下書き・置き換え済み・中止は出さない） */
  function calShown(ev) {
    return !!CAL_TYPES[ev.type] && !ev.cancelled && !ev.replaced && ev.appStatus !== '下書き' && (!S.family || ev.avail);
  }

  /** 表示する月の予定（ほかの月から続く予定も、その月のデータに入っている） */
  function calEventsOf(month) {
    var st = S.calData[month];
    var d = st && st.data;
    return d && d.events ? d.events.filter(calShown).map(function (ev) { return { ev: ev, month: month }; }) : null;
  }

  /** 家族：その予定のその日の、自分の家族の参加（参／不／未）。受付がなく回答もなければ '' */
  function calFamMark(ev, date) {
    var a = ev.answers;
    if (!a || ev.dates.indexOf(date) < 0) return '';
    var any = false, allNo = true, un = false;
    S.myAthletes.forEach(function (id) {
      var m = a.mine && a.mine[id], v = m && m.days ? m.days[date] : null;
      if (v && (v.k === '終日' || v.k === '時間' || v.k === '午前' || v.k === '午後')) { any = true; allNo = false; }
      else if (v && v.k === '不参加') { /* 不参加 */ }
      else { un = true; allNo = false; }
    });
    if (any) return '参';
    if (allNo && S.myAthletes.length) return '不';
    return a.open && un ? '未' : '';
  }

  /** スタッフ：自分がその予定のその日の担当か */
  function calMine(ev, date) {
    if (!S.me.staffId) return false;
    return (ev.assigned || []).some(function (a) { return a.staffId === S.me.staffId && (!a.days || a.days.indexOf(date) >= 0); });
  }

  /** 日のマスの自分の印：スタッフ＝自分の○△×、家族＝参加（その日の予定のうち、参 > 未 > 不） */
  function calDayMark(date, items) {
    if (S.family) {
      var best = '';
      items.forEach(function (x) { var m = calFamMark(x.ev, date); if (m === '参' || (m === '未' && best !== '参') || (m === '不' && !best)) best = m; });
      return best ? '<span class="cm cm-' + ({ '参': 'yes', '不': 'no', '未': 'un' })[best] + '">' + best + '</span>' : '';
    }
    if (S.me.staffId) {
      var v = valueOf(S.me.staffId, date);
      return v.s ? '<span class="cm cm-av ' + ({ '○': 's-o', '△': 's-t', '×': 's-x' })[v.s] + '">' + v.s + '</span>' : '';
    }
    return '';
  }

  // S-air の練習会は黄色（v39〜・城さん 2026-10-21。Google カレンダー「MIC 予定（アプリ）」も同じ黄色）
  function calIsSair(ev) { return ev.type === '練習' && ev.venue === 'S-air'; }
  function calBarClass(ev) {
    if (ev.color !== undefined) return 'cb gc-' + (ev.color || '0');   // 色（v47〜。サーバーが決めた色）
    return 'cb cb-' + (calIsSair(ev) ? 'sair' : ({ '練習': 'prac', '合宿': 'camp', '大会': 'comp' })[ev.type]);
  }

  function renderCalTab() {
    var tab = byId('tab-cal');
    if (!tab || !S.me || S.tab !== 'cal') return;
    S.calMonth = S.calMonth || calTodayMonth();
    var months = monthsOf(S.period);
    tab.querySelectorAll('.cv-btn').forEach(function (b) { b.classList.toggle('on', b.dataset.cv === S.calView); b.setAttribute('aria-pressed', b.dataset.cv === S.calView); });
    tab.querySelector('.cal-nav').hidden = S.calView !== 'month';
    tab.querySelector('.cal-label').textContent = S.calMonth.slice(0, 4) + '年' + (+S.calMonth.slice(5, 7)) + '月';
    tab.querySelector('.cal-prev').disabled = months.indexOf(S.calMonth) <= 0;
    tab.querySelector('.cal-next').disabled = months.indexOf(S.calMonth) >= months.length - 1;
    byId('calLegend').innerHTML = COLOR_GROUPS.map(function (g) { return '<span class="cl"><i class="cb gc-' + (g[0] || '0') + '"></i>' + g[1] + '</span>'; }).join('') +   // v47〜
      (S.family ? '<span class="cl"><span class="cm cm-yes">参</span>参加 <span class="cm cm-no">不</span>不参加 <span class="cm cm-un">未</span>未回答（自分の家族）</span>'
        : S.me.staffId ? '<span class="cl">自分の○△×・<b>担</b>＝自分の担当</span>' : '');
    if (S.calView === 'list') return renderCalList();
    var items = calEventsOf(S.calMonth);
    var st = S.calData[S.calMonth] || {};
    var msg = byId('calStatusMsg');
    var checking = st.status === 'loading' || st.status === 'cached';   // 前回の分を出して、最新を確認中（v34〜）
    msg.textContent = st.status === 'error' ? '⚠ 読み込めませんでした：' + st.error : (!items ? '読み込み中…' : checking ? '最新を確認中…' : '');
    msg.className = 'ev-status' + (st.status === 'error' ? ' ng' : !items || checking ? ' busy' : '');
    byId('calBody').innerHTML = calMonthHtml(S.calMonth, items || []);
    renderCalDay(items || []);
  }

  /** 月の表。週ごとに CSS グリッド（1行目＝日付、2行目から帯の段、最後＝「+n」） */
  function calMonthHtml(month, items) {
    var days = daysOf(month), today = todayJst();
    var first = days[0], lead = weekday(first);
    var cells = [];
    for (var i = lead; i > 0; i--) cells.push(addDays(first, -i));
    days.forEach(function (d) { cells.push(d); });
    while (cells.length % 7) cells.push(addDays(cells[cells.length - 1], 1));
    var h = '<div class="cal-month"><div class="cal-wd">' + WD.map(function (w, i) { return '<span class="' + (i === 0 ? 'sun' : i === 6 ? 'sat' : '') + '">' + w + '</span>'; }).join('') + '</div>';
    for (var w = 0; w < cells.length; w += 7) {
      var week = cells.slice(w, w + 7);
      var ws = week[0], we = week[6];
      var evs = items.filter(function (x) { var d = x.ev.dates; return d[0] <= we && d[d.length - 1] >= ws; });
      evs.sort(function (a, b) { var la = a.ev.dates.length, lb = b.ev.dates.length; return a.ev.dates[0] < b.ev.dates[0] ? -1 : a.ev.dates[0] > b.ev.dates[0] ? 1 : lb - la; });
      var lanes = [], hidden = {};
      var bars = '';
      evs.forEach(function (x) {
        var d = x.ev.dates;
        var s = Math.max(0, week.indexOf(d[0] < ws ? ws : d[0])), e = week.indexOf(d[d.length - 1] > we ? we : d[d.length - 1]);
        if (e < 0) e = 6;
        var lane = -1;
        for (var L = 0; L < CAL_LANES; L++) { if (lanes[L] === undefined || lanes[L] < s) { lane = L; break; } }   // 0（日曜で終わる帯）を「空き」にしない（v48〜）
        if (lane < 0) { for (var c = s; c <= e; c++) hidden[c] = (hidden[c] || 0) + 1; return; }
        lanes[lane] = e;
        var mine = week.slice(s, e + 1).some(function (dd) { return calMine(x.ev, dd); });
        var cont = d[0] < week[s] ? ' cont-l' : '', more = d[d.length - 1] > week[e] ? ' cont-r' : '';
        bars += '<button type="button" class="' + calBarClass(x.ev) + cont + more + '" style="grid-column:' + (s + 1) + '/span ' + (e - s + 1) + ';grid-row:' + (lane + 2) + '" data-cal-ev="' + esc(x.ev.key) + '" data-month="' + esc(x.month) + '" title="' + esc(x.ev.title) + '">' +
          (mine ? '<b class="cb-mine">担</b>' : '') + esc(x.ev.title) + '</button>';
      });
      var heads = week.map(function (d, i) {
        var dayItems = items.filter(function (x) { return x.ev.dates.indexOf(d) >= 0; });
        var cls = 'cd' + (d.slice(0, 7) !== month ? ' out' : '') + (d === today ? ' today' : '') + (S.calDay === d ? ' sel' : '') + (i === 0 || HOLIDAYS[d] ? ' sun' : i === 6 ? ' sat' : '');
        return '<button type="button" class="' + cls + '" style="grid-column:' + (i + 1) + ';grid-row:1/-1" data-cal-day="' + d + '" aria-label="' + esc(longDate(d)) + (dayItems.length ? '・予定' + dayItems.length + '件' : '') + '">' +
          '<span class="cd-n">' + (+d.slice(8, 10)) + '</span>' + (d.slice(0, 7) === month ? calDayMark(d, dayItems) : '') + '</button>';
      }).join('');
      var mores = Object.keys(hidden).map(function (c) {
        return '<button type="button" class="cmore" style="grid-column:' + (+c + 1) + ';grid-row:' + (CAL_LANES + 2) + '" data-cal-day="' + week[c] + '">+' + hidden[c] + '</button>';
      }).join('');
      h += '<div class="cal-week" style="grid-template-rows:26px repeat(' + CAL_LANES + ',20px) 18px">' + heads + bars + mores + '</div>';
    }
    return h + '</div>';
  }

  /** 日をタップしたとき：その日の予定（＋自分の印）。予定をタップするとカードへ */
  function renderCalDay(items) {
    var box = byId('calDayBox');
    var d = S.calDay;
    if (!d || S.calView !== 'month') { box.innerHTML = ''; return; }
    var list = items.filter(function (x) { return x.ev.dates.indexOf(d) >= 0; });
    box.innerHTML = '<div class="cal-day"><h3>' + esc(longDate(d)) + 'の予定</h3>' + (list.length ? '<ul class="cal-items">' + list.map(function (x) { return calItemHtml(x, d); }).join('') + '</ul>' : '<p class="muted">練習会・合宿・大会はありません。</p>') + '</div>';
  }

  function calItemHtml(x, date) {
    var ev = x.ev, d = ev.dates;
    var range = md(d[0]) + (d.length > 1 ? '〜' + md(d[d.length - 1]) : '');
    var mark = '';
    if (S.family && date) { var fm = calFamMark(ev, date); if (fm) mark = '<span class="cm cm-' + ({ '参': 'yes', '不': 'no', '未': 'un' })[fm] + '">' + fm + '</span>'; }
    if (!S.family && date && calMine(ev, date)) mark = '<b class="cb-mine">担</b>';
    if (S.family && !date) {
      var ms = d.map(function (dd) { return calFamMark(ev, dd); });
      mark = ms.indexOf('参') >= 0 ? '<span class="cm cm-yes">参</span>' : ms.indexOf('未') >= 0 ? '<span class="cm cm-un">未</span>' : ms.indexOf('不') >= 0 ? '<span class="cm cm-no">不</span>' : '';
    }
    if (!S.family && !date && d.some(function (dd) { return calMine(ev, dd); })) mark = '<b class="cb-mine">担</b>';
    return '<li><button type="button" class="cal-item" data-cal-ev="' + esc(ev.key) + '" data-month="' + esc(x.month) + '"><i class="' + calBarClass(ev) + '"></i>' +
      '<span class="ci-date">' + esc(range) + '</span><span class="ci-title">' + esc(ev.title) + '</span>' + mark + '</button></li>';
  }

  /** 一覧：期間の全部の月をまとめて日付順。終わった予定は畳む */
  function renderCalList() {
    var months = monthsOf(S.period), seen = {}, all = [], loading = false, checking = false, err = '';
    months.forEach(function (m) {
      var st = S.calData[m] || {};
      if (st.status === 'error') err = st.error;
      if (st.status === 'loading' || st.status === 'cached') checking = true;
      var items = calEventsOf(m);
      if (!items) { loading = true; return; }
      items.forEach(function (x) { if (!seen[x.ev.key]) { seen[x.ev.key] = true; all.push(x); } });
    });
    var msg = byId('calStatusMsg');
    msg.textContent = err ? '⚠ 一部を読み込めませんでした：' + err : loading ? '読み込み中…' : checking ? '最新を確認中…' : '';
    msg.className = 'ev-status' + (err ? ' ng' : loading || checking ? ' busy' : '');
    all.sort(function (a, b) { return a.ev.dates[0] < b.ev.dates[0] ? -1 : a.ev.dates[0] > b.ev.dates[0] ? 1 : (a.ev.title < b.ev.title ? -1 : 1); });
    var today = todayJst();
    var past = all.filter(function (x) { return x.ev.dates[x.ev.dates.length - 1] < today; });
    var next = all.filter(function (x) { return x.ev.dates[x.ev.dates.length - 1] >= today; });
    var h = past.length ? '<details class="cal-past"><summary>終わった予定（' + past.length + '件）</summary><ul class="cal-items">' + past.map(function (x) { return calItemHtml(x, null); }).join('') + '</ul></details>' : '';
    h += next.length ? '<ul class="cal-items">' + next.map(function (x) { return calItemHtml(x, null); }).join('') + '</ul>' : (loading ? '' : '<p class="muted">これからの練習会・合宿・大会はありません。</p>');
    byId('calBody').innerHTML = h;
    byId('calDayBox').innerHTML = '';
  }

  /** 帯・予定をタップ：その予定のカードへ（スタッフ・管理者＝予定と担当、家族＝練習会など） */
  function calGoCard(key, month) {
    var back = { y: window.scrollY };   // 戻るときに、同じ月・表示・位置のカレンダーへ（v33〜）
    if (S.family) {
      var up = S.upcoming && S.upcoming.data && S.upcoming.data.events;
      var ev0 = null;
      Object.keys(S.calData).forEach(function (m) { var d = S.calData[m].data; (d && d.events || []).forEach(function (x) { if (x.key === key) ev0 = x; }); });
      if (ev0 && ev0.dates[ev0.dates.length - 1] < todayJst()) {
        byId('calStatusMsg').textContent = '「' + ev0.title + '」は終わった予定です（「練習会など」には出ません）';
        byId('calStatusMsg').className = 'ev-status';
        return;
      }
      S.tab = 'events';
      S.ansMsg = null;
      renderAll();
      loadEvents(S.month, !up);
    } else {
      S.tab = 'events';
      S.month = month;
      S.openEvent = null;
      renderAll();
      loadEvents(month);
    }
    S.calBack = back;
    renderCalBack();
    calFocusCard(key, 0);
  }

  /** 「カレンダーに戻る」（v33〜）：カレンダーから予定のカードへ飛んだあと、左下に出す。1タップで元のカレンダーへ */
  function renderCalBack() {
    var b = byId('calBackBtn');
    var on = !!(S.calBack && S.tab !== 'cal');
    if (b) b.hidden = !on;
    document.body.classList.toggle('has-calback', on);
  }
  function calBackGo() {
    var back = S.calBack;
    if (!back) return;
    if (S.family && hasUnsavedAnswers() && !window.confirm(UNSAVED_MSG)) return;
    S.calBack = null;
    S.tab = 'cal';
    renderAll();
    calOpen();
    window.scrollTo(0, back.y);
  }

  /** カードが描かれるのを待って、そこまでスクロールして光らせる */
  function calFocusCard(key, n) {
    var el = document.querySelector('#evList > article.ev[data-key="' + (window.CSS && CSS.escape ? CSS.escape(key) : key) + '"]');
    if (el) {
      el.scrollIntoView({ block: 'start', behavior: n ? 'smooth' : 'auto' });
      el.classList.add('cal-flash');
      setTimeout(function () { el.classList.remove('cal-flash'); }, 2000);
      return;
    }
    if (n < 40) setTimeout(function () { calFocusCard(key, n + 1); }, 150);
  }

  // ================================================================ 予定のトーク（v30〜・城さん確定 2026-10-16）
  //
  // ★ 予定ごとに1つのトーク（練習会・合宿・大会）。管理者・スタッフ全員・家族全員が見て書ける。文字だけ・500字まで
  // ★ 「トーク」タブ：自分が関わる予定のトークの一覧（未読の多い順→日付順）。1タップでその予定のトークへ。予定カードの［トーク］からも開ける
  // ★ 未読はサーバーの人ごとの最終既読で決める。トーク タブを開いている間は30秒ごとに読み直す（画面が裏のときは読まない）
  // ★ 消せるのは自分の書き込み（管理者はだれのでも）。Haiku君は関わらない。通知はしない

  var TALK_POLL_MS = 30000;

  /** 予定カードの［トーク］ボタン。未読があれば数を出す */
  function talkBtnHtml(ev, month) {
    if (!ev.talkKey || !ev.avail || ev.cancelled || ev.replaced || ev.appStatus === '下書き') return '';
    var n = S.talkSum && S.talkSum.unread ? S.talkSum.unread[ev.talkKey] || 0 : 0;
    return '<div class="talk-btn-row"><button type="button" class="mini ghost2 talk-btn" data-talk-open="' + esc(ev.key) + '" data-month="' + esc(month) + '">' +
      '💬 トーク' + (n ? ' <span class="talk-badge">' + n + '</span>' : '') + '</button></div>';
  }

  /** 家族の「練習会など」は月をまたいで並ぶので、予定の最初の日の月（対象期間の中）で開く */
  function talkMonthOf(ev) {
    var m = ev.dates[0].slice(0, 7), months = monthsOf(S.period);
    if (months.indexOf(m) >= 0) return m;
    for (var i = 0; i < ev.dates.length; i++) if (months.indexOf(ev.dates[i].slice(0, 7)) >= 0) return ev.dates[i].slice(0, 7);
    return months[0];
  }

  function setupTalk() {
    document.addEventListener('click', function (e) {
      var b = e.target.closest('[data-talk-open]');
      if (!b) return;
      if (S.family && S.tab === 'events' && hasUnsavedAnswers() && !window.confirm(UNSAVED_MSG)) return;
      openTalk(b.dataset.talkOpen, b.dataset.month);
    });
    byId('talkView').addEventListener('click', function (e) {
      var b = e.target.closest('[data-tk]');
      if (!b || b.disabled) return;
      var act = b.dataset.tk;
      if (act === 'back' && String(S.talkDraft || '').trim() && !window.confirm('書きかけの文があります。送らずに戻りますか？')) return;   // v50〜
      if (act === 'back') { S.talkOpen = null; S.talkOrder = null; S.talkMsg = null; loadTalkSummary(); renderTalk(); window.scrollTo(0, 0); }
      else if (act === 'open') openTalk(b.dataset.key, b.dataset.month);
      else if (act === 'grp') { S.talkGroup = b.dataset.g; S.talkMsg = null; renderTalk(); }
      else if (act === 'pin') talkPin(b.dataset.key, b.dataset.month, b.getAttribute('aria-pressed') !== 'true');
      else if (act === 'send') talkSend();
      else if (act === 'sum') talkSummarize();
      else if (act === 'sumPost') {
        var o2 = S.talkOpen, t2 = String(o2 && o2.sumDraft || '').trim();
        if (!t2) { S.talkMsg = { kind: 'ng', text: '⚠ まとめが空です' }; renderTalk(); return; }
        if (Array.from(t2).length > TALK_SUM_POST_MAX) { S.talkMsg = { kind: 'ng', text: '⚠ ' + TALK_SUM_POST_MAX + '字までです' }; renderTalk(); return; }
        talkOp('talkPost', { text: t2, kind: 'haiku' }, 'まとめをトークに載せました', function () { o2.sum = null; o2.sumDraft = ''; });
      }
      else if (act === 'sumClose') { S.talkOpen.sum = null; S.talkOpen.sumDraft = ''; S.talkMsg = null; renderTalk(); }
      else if (act === 'del') {
        if (!window.confirm('この書き込みを削除します。よろしいですか？')) return;
        talkOp('talkDelete', { id: b.dataset.id }, '削除しました');
      }
    });
    byId('talkView').addEventListener('input', function (e) {
      if (e.target.id === 'talkSumText' && S.talkOpen) {   // Haiku君のまとめを手で直す（v37〜）
        S.talkOpen.sumDraft = e.target.value;
        var sc = byId('talkSumCount'), sn = Array.from(e.target.value.trim()).length;
        if (sc) { sc.textContent = sn + ' / ' + TALK_SUM_POST_MAX; sc.classList.toggle('over', sn > TALK_SUM_POST_MAX); }
        return;
      }
      if (e.target.id !== 'talkText') return;
      S.talkDraft = e.target.value;
      var n = Array.from(S.talkDraft.trim()).length;
      var c = byId('talkCount');
      if (c) { c.textContent = n + ' / 500'; c.classList.toggle('over', n > 500); }
    });
    setInterval(function () {
      if (document.visibilityState !== 'visible' || S.tab !== 'talk' || S.talkBusy) return;
      if (S.talkOpen) talkReload(true); else loadTalkSummary();   // 一覧の並びは変えない（数字だけ）。並べ直すのは開き直したとき
    }, TALK_POLL_MS);
    // アプリに戻ってきたら未読を読み直す（v35〜）。一覧を見ていたら並べ直す
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !S.uiReady || S.dead || S.talkBusy) return;
      if (S.tab === 'talk' && !S.talkOpen) S.talkOrder = null;
      if (S.tab === 'talk' && S.talkOpen) talkReload(true); else loadTalkSummary();
    });
  }

  /** ピン止め・外す（v35〜）。結果の一覧で描き直し、並べ直す */
  function talkPin(key, month, on) {
    if (S.talkBusy) return;
    S.talkBusy = true;
    S.talkMsg = { kind: 'busy', text: on ? 'ピン止めしています…' : 'ピンを外しています…' };
    renderTalk();
    api('talkPin', { month: month, eventKey: key, on: on }).then(function (r) {
      S.talkSum = r; S.talkSumErr = null; S.talkOrder = null; markApplied('talksum');
      S.talkMsg = { kind: 'ok', text: on ? 'ピン止めしました（上に出ます）' : 'ピンを外しました' };
      saveCache();
    }, function (e) {
      S.talkMsg = { kind: 'ng', text: '⚠ ' + (/不明な操作|使えません/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { S.talkBusy = false; renderTalkBadges(); renderTalk(); });
  }

  /**
   * 一覧の並び（v35〜）：ピン → 未読あり → 既読 → 書き込みなし。前の3つは最後の書き込みが新しい順、書き込みなしは日付順。
   * 30秒ごとの読み直しでは並びを変えない（読んでいる途中に行が動かないように）。開き直したとき・ピンを付け外ししたときに並べ直す
   */
  function talkRank(x) { return x.pinned ? 0 : x.unread ? 1 : x.count ? 2 : 3; }
  function talkCompare(a, b) {
    var ra = talkRank(a), rb = talkRank(b);
    if (ra !== rb) return ra - rb;
    if (ra < 3 && a.lastAt !== b.lastAt) return a.lastAt < b.lastAt ? 1 : -1;
    return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
  }
  function talkSorted(items) {
    var all = items.slice().sort(talkCompare);
    if (!S.talkOrder) { S.talkOrder = all.map(function (x) { return x.talkKey; }); return all; }
    var pos = {};
    S.talkOrder.forEach(function (k, i) { pos[k] = i; });
    var known = all.filter(function (x) { return pos.hasOwnProperty(x.talkKey); }).sort(function (a, b) { return pos[a.talkKey] - pos[b.talkKey]; });
    return known.concat(all.filter(function (x) { return !pos.hasOwnProperty(x.talkKey); }));   // 新しく出てきたものは下に足す
  }

  function talkItemHtml(x) {
    var pinBtn = x.ended ? '' : '<button type="button" class="talk-pin' + (x.pinned ? ' on' : '') + '" data-tk="pin" data-key="' + esc(x.eventKey) + '" data-month="' + esc(x.month) + '"' +
      ' aria-pressed="' + (x.pinned ? 'true' : 'false') + '" aria-label="' + (x.pinned ? 'ピンを外す' : 'ピン止めする') + '" title="' + (x.pinned ? 'ピンを外す' : 'ピン止め') + '"' + (S.talkBusy ? ' disabled' : '') + '>📌</button>';
    return '<li class="talk-row' + (x.pinned ? ' pinned' : '') + '"><button type="button" class="talk-item" data-tk="open" data-key="' + esc(x.eventKey) + '" data-month="' + esc(x.month) + '">' +
      '<span class="talk-item-head"><b>' + esc(x.title) + '</b>' + (x.unread ? '<span class="talk-badge">' + x.unread + '</span>' : '') + '</span>' +
      '<span class="talk-item-sub">' + esc(talkRange(x)) + (x.ended ? '（終わった予定）' : '') + '・' + (x.count ? x.count + '件・' + esc(talkWhen(x.lastAt)) + ' 更新' : 'まだ書き込みなし') + '</span>' +
      (x.unread ? '<span class="talk-item-new">新しい書き込みがあります</span>' : '') + '</button>' + pinBtn + '</li>';
  }

  function loadTalkSummary() {
    var t0 = reqTick();
    api('talkSummary').then(function (r) {
      if (staleSince('talksum', t0)) return;   // 読み込みのあとにピンを変えた → この応答は古い（v49〜）
      S.talkSum = r; S.talkSumErr = null;
      saveCache();
    }, function (e) {
      S.talkSumErr = /不明な操作|使えません/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message;
    }).then(function () { renderTalkBadges(); if (S.tab === 'talk') renderTalk(); });
  }

  /** タブ（トーク（n））と予定カードのバッジを描き直す */
  function renderTalkBadges() {
    var b = document.querySelector('.tab[data-tab="talk"]');
    var n = S.talkSum ? (S.talkSum.unreadTalks != null ? S.talkSum.unreadTalks : S.talkSum.unreadTotal) || 0 : 0;   // v35〜 未読のあるトークの数
    if (b) b.innerHTML = 'トーク' + (n ? '<span class="talk-badge">' + n + '</span>' : '');
    tabsEdges();
    document.querySelectorAll('.talk-btn[data-talk-open]').forEach(function (x) {
      var ev = talkEventByKey(x.dataset.talkOpen);
      var c = ev && S.talkSum && S.talkSum.unread ? S.talkSum.unread[ev.talkKey] || 0 : 0;
      x.innerHTML = '💬 トーク' + (c ? ' <span class="talk-badge">' + c + '</span>' : '');
    });
  }

  function talkEventByKey(key) {
    var lists = [];
    if (S.upcoming && S.upcoming.data) lists.push(S.upcoming.data.events);
    Object.keys(S.events || {}).forEach(function (m) { var d = S.events[m] && S.events[m].data; if (d && d.events) lists.push(d.events); });
    for (var i = 0; i < lists.length; i++) for (var j = 0; j < lists[i].length; j++) if (lists[i][j].key === key) return lists[i][j];
    return null;
  }

  function openTalk(key, month) {
    S.tab = 'talk';
    S.talkOpen = { key: key, month: month, data: null };
    S.talkMsg = null;
    S.talkDraft = '';
    renderAll();
    window.scrollTo(0, 0);
    talkReload(false);
  }

  function talkReload(quiet) {
    var o = S.talkOpen;
    if (!o) return;
    if (!quiet) { S.talkMsg = { kind: 'busy', text: '読み込み中…' }; renderTalk(); }
    var t0 = reqTick();
    api('talkGet', { month: o.month, eventKey: o.key }).then(function (r) {
      if (S.talkOpen !== o) return;
      if (staleSince('talk', t0)) return;   // 読み込みのあとに書き込んだ・消した → この応答は古い（v49〜）
      var sig = function (x) { return x ? x.messages.map(function (m) { return m.id + (m.deleted ? 'x' : ''); }).join() : ''; };
      var grew = sig(o.data) !== sig(r);   // 書き込み・削除があったときだけ描き直す（入力中の文字を動かさない）
      o.data = r;
      if (!quiet) S.talkMsg = null;
      if (S.talkSum && S.talkSum.unread && S.talkSum.unread[r.talkKey]) {   // 開いたので既読
        S.talkSum.unreadTotal = Math.max(0, (S.talkSum.unreadTotal || 0) - S.talkSum.unread[r.talkKey]);
        delete S.talkSum.unread[r.talkKey];
        (S.talkSum.items || []).forEach(function (x) {   // v35〜 一覧の行・タブの数字（未読のあるトークの数）も
          if (x.talkKey !== r.talkKey || !x.unread) return;
          x.unread = 0;
          if (S.talkSum.unreadTalks) S.talkSum.unreadTalks--;
          var gk = x.group === 'other' ? 'unreadOther' : 'unreadRel';
          if (S.talkSum[gk]) S.talkSum[gk]--;
        });
        renderTalkBadges();
      }
      if (!quiet || grew) renderTalk(!quiet);
    }, function (e) {
      if (S.talkOpen !== o) return;
      S.talkMsg = { kind: 'ng', text: '⚠ 読み込めませんでした：' + (/不明な操作|使えません/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
      renderTalk();
    });
  }

  function talkSend() {
    var t = (S.talkDraft || '').trim();
    if (!t) { S.talkMsg = { kind: 'ng', text: '⚠ 書く内容を入れてください' }; renderTalk(); return; }
    if (Array.from(t).length > 500) { S.talkMsg = { kind: 'ng', text: '⚠ 500字までです' }; renderTalk(); return; }
    talkOp('talkPost', { text: t }, '送りました', function () { S.talkDraft = ''; });
  }

  // ================================================================ トークの Haiku君のまとめ（v37〜・城さん確定 2026-10-17）
  // ★ ［Haiku君にまとめてもらう］→ まず自分の画面にだけ出す（手で直せる）→［トークに載せる］で書き込み、［閉じる］で消す
  // ★ 書き込み3件未満は押せない。前回のまとめから新しい書き込みがなければ、サーバーが前回の結果を返す（回数を使わない）
  var TALK_SUM_MIN = 3, TALK_SUM_POST_MAX = 1500;

  function talkSumCount(d) {
    if (typeof d.sumCount === 'number') return d.sumCount;
    return d.messages.filter(function (m) { return !m.deleted && !m.haiku; }).length;
  }

  function talkSumHtml(o, d) {
    var dis = S.talkBusy ? ' disabled' : '';
    if (!o.sum) {
      var n = talkSumCount(d), min = d.sumMin || TALK_SUM_MIN;
      return '<div class="talk-sum"><button type="button" class="talk-sum-btn" data-tk="sum"' + (n < min || S.talkBusy ? ' disabled' : '') + '>🤖 Haiku君にまとめてもらう</button>' +
        '<span class="hint">' + (n < min ? '書き込みが' + min + '件になると使えます（いま' + n + '件）' : '決まったこと・まだのこと・誰が何をするかをまとめます') + '</span></div>';
    }
    var draft = o.sumDraft == null ? o.sum.summary : o.sumDraft;
    var len = Array.from(String(draft).trim()).length;
    return '<section class="talk-sum-box" aria-label="Haiku君のまとめ"><h4>🤖 Haiku君のまとめ <span class="muted">（まだあなたの画面だけ）</span></h4>' +
      (o.sum.cached ? '<p class="hint">前回のまとめから新しい書き込みがないので、前回のまとめを出しています（Haiku君の回数は使っていません）。</p>' : '') +
      (o.sum.cut ? '<p class="hint">書き込みが多いので、新しい方の書き込みだけでまとめました。</p>' : '') +
      '<textarea id="talkSumText" rows="10" aria-label="まとめ（直せます）"' + dis + '>' + esc(draft) + '</textarea>' +
      '<div class="talk-form-row"><span id="talkSumCount" class="muted' + (len > TALK_SUM_POST_MAX ? ' over' : '') + '">' + len + ' / ' + TALK_SUM_POST_MAX + '</span>' +
      '<span class="talk-sum-btns"><button type="button" class="ghost2" data-tk="sumClose"' + dis + '>閉じる</button>' +
      '<button type="button" class="primary" data-tk="sumPost"' + dis + '>トークに載せる</button></span></div>' +
      '<p class="hint">Haiku君は間違えることがあります。載せる前に読んで、違うところは直してください。載せるとみんなに見えます。</p></section>';
  }

  function talkSummarize() {
    var o = S.talkOpen;
    if (!o || S.talkBusy) return;
    S.talkBusy = true;
    S.talkMsg = { kind: 'busy', text: 'Haiku君がまとめています…（30秒ほどかかることがあります）' };
    renderTalk();
    api('talkSummarize', { month: o.month, eventKey: o.key }, 60000).then(function (r) {
      if (S.talkOpen !== o) return;
      o.sum = r; o.sumDraft = r.summary;
      S.talkMsg = null;
    }, function (e) {
      if (S.talkOpen !== o) return;
      S.talkMsg = { kind: 'ng', text: '⚠ まとめられませんでした：' + (/不明な操作|使えません/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () {
      S.talkBusy = false;
      if (S.talkOpen !== o) return;
      renderTalk();
      var bx = document.querySelector('.talk-sum-box');
      if (bx) bx.scrollIntoView({ block: 'start' });
    });
  }

  function talkOp(action, body, okText, done) {
    var o = S.talkOpen;
    if (!o) return;
    S.talkBusy = true;
    S.talkMsg = { kind: 'busy', text: action === 'talkPost' ? '送信中…' : '削除中…' };
    renderTalk();
    api(action, Object.assign({ month: o.month, eventKey: o.key }, body)).then(function (r) {
      o.data = r; markApplied('talk');
      S.talkMsg = { kind: 'ok', text: '✓ ' + okText };
      if (done) done();
    }, function (e) {
      S.talkMsg = { kind: 'ng', text: '⚠ できませんでした：' + e.message };
    }).then(function () { S.talkBusy = false; renderTalk(action === 'talkPost'); });
  }

  function talkWhen(at) {
    var s = String(at || '');
    return s ? (+s.slice(5, 7)) + '/' + (+s.slice(8, 10)) + ' ' + s.slice(11, 16) : '';
  }

  function talkRange(x) {
    var d = x.dates || [];
    return d.length ? md(d[0]) + (d.length > 1 ? '〜' + md(d[d.length - 1]) : '') : '';
  }

  function renderTalk(scrollEnd) {
    var box = byId('talkView');
    if (!box || !S.me) return;
    if (S.tab !== 'talk') return;
    var o = S.talkOpen;
    var msg = S.talkMsg ? '<p class="ev-status ' + S.talkMsg.kind + '" role="status">' + esc(S.talkMsg.text) + '</p>' : '';
    if (!o) {
      var sum = S.talkSum;
      var g = S.talkGroup === 'other' ? 'other' : 'rel';
      var items = sum && sum.items ? sum.items : [];
      var cnt = function (gr) { return items.filter(function (x) { return (x.group || 'rel') === gr && x.unread; }).length; };
      var h = '<div class="talk-groups" role="tablist">' + [['rel', '関係する'], ['other', 'そのほか']].map(function (t) {
        var c = cnt(t[0]);
        return '<button type="button" role="tab" class="talk-grp' + (g === t[0] ? ' on' : '') + '" aria-selected="' + (g === t[0]) + '" data-tk="grp" data-g="' + t[0] + '">' + t[1] +
          (c ? '<span class="talk-badge">' + c + '</span>' : '') + '</button>';
      }).join('') + '</div>' + msg;
      h += '<p class="hint">' + (g === 'rel'
        ? (S.me.isAdmin ? '書き込みのある予定' : S.family ? '参加する予定・回答を待っている予定' : '担当か○を付けた日の予定') + 'と、書き込んだ・ピン止めしたトークです。［📌］で上に固定できます（' + ((sum && sum.pinMax) || 5) + '件まで）。'
        : 'これからの練習会・合宿・大会のうち、「関係する」にないトークです。どれも読んで書けます。') + '</p>';
      var list = items.filter(function (x) { return (x.group || 'rel') === g; });
      if (S.talkSumErr) h += '<p class="ev-status ng">⚠ 読み込めませんでした：' + esc(S.talkSumErr) + '</p>';
      if (!sum) h += S.talkSumErr ? '' : '<p class="muted">読み込み中…</p>';
      else if (!list.length) h += '<p class="muted">' + (g === 'rel' ? '関係するトークはいまありません。「そのほか」から探せます。' : 'ほかのトークはありません。') + '</p>';
      else h += '<ul class="talk-list">' + talkSorted(items).filter(function (x) { return (x.group || 'rel') === g; }).map(talkItemHtml).join('') + '</ul>';
      box.innerHTML = h;
      return;
    }
    var d = o.data;
    var dis = S.talkBusy ? ' disabled' : '';
    var head = '<div class="talk-head"><button type="button" class="link-btn" data-tk="back">‹ トーク一覧</button>' +
      (d ? '<h3 class="talk-title">' + esc(d.title) + '</h3><div class="muted">' + esc(talkRange(d)) + '</div>' : '') + '</div>';
    var list = '';
    if (d) {
      var firstFresh = -1;
      d.messages.forEach(function (m, i) { if (firstFresh < 0 && m.fresh) firstFresh = i; });
      list = d.messages.length ? '<ul class="talk-msgs">' + d.messages.map(function (m, i) {
        var line = i === firstFresh ? '<li class="talk-new">ここから新着</li>' : '';
        if (m.deleted) return line + '<li class="talk-msg deleted"><span class="muted">（削除されました）</span></li>';
        return line + '<li class="talk-msg' + (m.mine ? ' mine' : '') + (m.haiku ? ' haiku' : '') + '"><div class="talk-meta"><b>' + (m.haiku ? '🤖 ' : '') + esc(m.name) + '</b> <span class="muted">' + esc(talkWhen(m.at)) + '</span>' +
          (m.canDelete ? ' <button type="button" class="link-btn talk-del" data-tk="del" data-id="' + esc(m.id) + '"' + dis + '>削除</button>' : '') + '</div>' +
          '<div class="talk-text">' + esc(m.text) + '</div></li>';
      }).join('') + '</ul>' : '<p class="muted">まだ書き込みはありません。交通・宿・持ち物など、この予定のことを書いてください。</p>';
    }
    var draft = S.talkDraft || '';
    var n = Array.from(draft.trim()).length;
    var form = '<div class="talk-form"><textarea id="talkText" rows="3" maxlength="1000" placeholder="この予定について書く（500字まで。みんなに見えます）" aria-label="トークに書く"' + dis + '>' + esc(draft) + '</textarea>' +
      '<div class="talk-form-row"><span id="talkCount" class="muted' + (n > 500 ? ' over' : '') + '">' + n + ' / 500</span>' +
      '<button type="button" class="primary" data-tk="send"' + dis + '>送信</button></div>' +
      '<p class="hint">管理者・スタッフ・家族のみんなが見られます。30秒ごとに新しい書き込みを読み込みます。</p></div>';
    var focusId = document.activeElement && /^(talkText|talkSumText)$/.test(document.activeElement.id) ? document.activeElement.id : '';
    box.innerHTML = head + msg + list + (d ? talkSumHtml(o, d) : '') + form;
    if (focusId && byId(focusId)) { var ta = byId(focusId); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    if (scrollEnd) { var f = box.querySelector('.talk-form'); if (f) f.scrollIntoView({ block: 'end' }); }
  }

  // ================================================================ カレンダーの共有（v29〜・城さん決定 2026-10-16）
  //
  // ★ 家族：「練習会など」の「Googleカレンダーで見る」から、Gmailを足すと「MIC 予定（アプリ）」を閲覧のみで共有（即時。城さんには通知だけ）
  // ★ 1家族2件まで。外せるのは自分がここで足したアドレスだけ（前から共有されていたものは「共有済み」で、外せない）
  // ★ 足す・外す前に確認を出す。管理者は「管理」で一覧を見るだけ

  function setupCalShare() {
    var box = byId('calShareBox');
    if (!box) return;
    box.hidden = false;
    box.addEventListener('toggle', function () { if (box.open && !S.calShare) loadCalShare(); });
    box.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cs]');
      if (!b || b.disabled || (S.calShare && S.calShare.busy)) return;
      if (b.dataset.cs === 'add') calShareAddClick();
      else if (b.dataset.cs === 'remove') calShareRemoveClick(b.dataset.email);
    });
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target.id === 'csEmail') { e.preventDefault(); calShareAddClick(); }
    });
  }

  function loadCalShare() {
    S.calShare = S.calShare || { shares: [], max: 2 };
    S.calShare.msg = { kind: 'busy', text: '読み込み中…' };
    renderCalShare();
    api('calShares').then(function (r) {
      S.calShare.shares = r.shares; S.calShare.max = r.max; S.calShare.msg = null; S.calShare.loaded = true;
    }, function (e) {
      S.calShare.msg = { kind: 'ng', text: '⚠ 読み込めませんでした：' + (/この操作は家族のURLでは使えません/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(renderCalShare);
  }

  function calShareEmailOk(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }

  function calShareAddClick() {
    var input = byId('csEmail');
    var v = (input.value || '').trim();
    if (!calShareEmailOk(v)) { S.calShare.msg = { kind: 'ng', text: '⚠ Gmailアドレスを入れてください（例：name@gmail.com）' }; renderCalShare(); return; }
    if (!window.confirm(v + ' に、カレンダー「MIC 予定（アプリ）」を共有します（閲覧のみ）。\nすぐに共有され、城さんにもお知らせが届きます。よろしいですか？')) return;
    calShareOp('calShareAdd', v, function (r) {
      input.value = '';
      return r.added && r.added.state === '共有済み' ? '✓ ' + r.added.email + ' はもう共有されていました（共有済みとして登録しました）'
        : '✓ ' + v + ' に共有しました（閲覧のみ）。Googleカレンダーからのお知らせメールを確かめてください';
    });
  }

  function calShareRemoveClick(email) {
    if (!window.confirm(email + ' への、カレンダー「MIC 予定（アプリ）」の共有を外します。\nこのアドレスではカレンダーが見られなくなります。よろしいですか？')) return;
    calShareOp('calShareRemove', email, function (r) { return '✓ ' + email + ' の共有を外しました' + (r.note && r.note !== '共有を外しました' ? '（' + r.note + '）' : ''); });
  }

  function calShareOp(action, email, okText) {
    S.calShare.busy = true;
    S.calShare.msg = { kind: 'busy', text: action === 'calShareAdd' ? '共有中…' : '解除中…' };
    renderCalShare();
    api(action, { email: email }).then(function (r) {
      S.calShare.shares = r.shares; S.calShare.max = r.max;
      S.calShare.msg = { kind: 'ok', text: okText(r) };
    }, function (e) {
      S.calShare.msg = { kind: 'ng', text: '⚠ できませんでした：' + e.message };
    }).then(function () { S.calShare.busy = false; renderCalShare(); });
  }

  function renderCalShare() {
    var el = byId('calShareBody');
    if (!el || !S.family) return;
    var c = S.calShare || { shares: [], max: 2 };
    var dis = c.busy ? ' disabled' : '';
    var full = c.shares.length >= (c.max || 2);
    var h = '<p class="hint">アプリのカレンダー「MIC 予定（アプリ）」を、ご自分のGoogleカレンダーで見られるようにします（<b>閲覧のみ</b>。予定を変えることはできません）。' +
      'Gmailアドレスを入れて［追加］を押すと、すぐに共有されます。1家族' + (c.max || 2) + '件まで。</p>';
    if (c.msg) h += '<p class="ev-status ' + c.msg.kind + '" role="status">' + esc(c.msg.text) + '</p>';
    h += '<ul class="cs-list">' + (c.shares.length ? c.shares.map(function (x) {
      return '<li><span class="cs-mail">' + esc(x.email) + '</span> <span class="badge ' + (x.state === '共有中' ? 'venue' : 'calsrc') + '">' + esc(x.state) + '</span>' +
        (x.removable ? ' <button type="button" class="mini ghost" data-cs="remove" data-email="' + esc(x.email) + '"' + dis + '>外す</button>'
          : ' <small class="muted">前から共有されていたので、ここでは外せません</small>') + '</li>';
    }).join('') : (c.loaded ? '<li class="muted">まだ登録されていません</li>' : '')) + '</ul>';
    h += full ? '<p class="hint">登録は' + (c.max || 2) + '件までです。別のアドレスにするときは、先にどれかを外してください。</p>'
      : '<div class="note-row cs-add"><input id="csEmail" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="カレンダー用のGmail（例：name@gmail.com）" aria-label="カレンダー用のGmail"' + dis + '>' +
        '<button type="button" class="primary" data-cs="add"' + dis + '>追加</button></div>';
    var keep = byId('csEmail') ? byId('csEmail').value : '';
    el.innerHTML = h;
    if (keep && byId('csEmail')) byId('csEmail').value = keep;
  }

  /** 管理者：家族へのカレンダーの共有の一覧（見るだけ） */
  function loadCalShareAdmin() {
    var box = byId('calShareAdmin');
    if (!box || !S.me.isAdmin) return;
    api('calShareList').then(function (r) { S.calShareAdmin = { shares: r.shares }; }, function (e) {
      S.calShareAdmin = { error: /不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message };
    }).then(renderCalShareAdmin);
  }

  function renderCalShareAdmin() {
    var box = byId('calShareAdmin');
    if (!box || !S.me.isAdmin) return;
    var a = S.calShareAdmin || {};
    var h = '<h3>カレンダーの共有（家族）</h3><p class="hint">家族がアプリから「MIC 予定（アプリ）」を閲覧のみで共有したアドレスです（見るだけ。追加・解除のたびに通知メールが届きます）。「共有済み」は前から共有されていたアドレスです。</p>';
    if (a.error) h += '<p class="ev-status ng">⚠ 読み込めませんでした：' + esc(a.error) + '</p>';
    else if (!a.shares) h += '<p class="muted">読み込み中…</p>';
    else h += '<ul class="cs-admin">' + (a.shares.length ? a.shares.map(function (x) {
      return '<li class="' + (x.state === '解除' ? 'inactive' : '') + '"><b>' + esc(x.familyName) + '</b> <span class="cs-mail">' + esc(x.email) + '</span>' +
        ' <span class="badge ' + (x.state === '共有中' ? 'venue' : x.state === '解除' ? 'novenue' : 'calsrc') + '">' + esc(x.state) + '</span>' +
        '<div class="muted">' + esc('経路：' + (x.via || '') + '・追加 ' + (x.addedAt || '').slice(0, 16) + (x.removedAt ? '・解除 ' + x.removedAt.slice(0, 16) : '')) + '</div></li>';
    }).join('') : '<li class="muted">まだありません</li>') + '</ul>';
    box.innerHTML = h;
  }

  // ================================================================ 宿泊の出欠（v21〜・城さん決定 2026-10-12）
  //
  // ★ 宿泊があるのはアプリの予定（計画タブ）の練習会・合宿・大会。予定カードに宿の情報と夜ごとの回答欄を出す
  // ★ 家族は自分の家族の選手の分、スタッフは自分の分を答える。管理者は夜ごとの集計（名前・食事）と「宿に伝える内容をコピー」
  // ★ ［泊まる］を選ぶと、宿に食事があれば食事を「要」にしておく（変えられる）。［宿泊の回答を保存］で保存。締切を過ぎたら見るだけ
  // ★ 集金・支払いの管理、カレンダーへの反映、Haiku君による入力の代行はしない
  // ★ v40〜（城さん確定 2026-10-29）：家族は夜ごとに「大人◯人」も答える。管理者は家庭ごとの泊数（選手・大人）と預かり金（目安）＝泊数×仮の単価、
  //   延べ泊数、スタッフの泊数（合計に入れない）、宿泊が未回答の家庭を見る。家族は「家族に表示」にした予定だけ、自分の家庭の金額（目安）を見る
  // ★ 未回答（城さん確定 2026-10-12）：管理者は夜ごとに名前、スタッフは人数だけ。宿に伝えるコピーには入れない

  var LG_STAYS = ['泊まる', '泊まらない', '未定'];

  function lgDate(d) { var p = parts(d); return p[1] + '/' + p[2] + '(' + WD[weekday(d)] + ')'; }

  /** 回答の下書き（無ければ保存済みの回答から作る）。key＝予定のキー、who＝選手ID か 'me'（スタッフ） */
  function lgDraft(ev, who) {
    S.lgDraft = S.lgDraft || {};
    return draftSlot('lgDraft', ev.key + '|' + who, function () {   // 新しいデータが届いたら作り直す（v48〜）
      var saved = who === 'me' ? ev.lodging.mine : (ev.lodging.mine || {})[who];
      var dr = {};
      Object.keys(saved || {}).forEach(function (n) { var v = saved[n]; dr[n] = { s: v.s || '', d: v.d || '', b: v.b || '' }; });
      return dr;
    });
  }

  function lgDirty(ev, who) {
    var dr = S.lgDraft && S.lgDraft[ev.key + '|' + who] && lgDraft(ev, who);
    if (!dr) return false;
    var saved = (who === 'me' ? ev.lodging.mine : (ev.lodging.mine || {})[who]) || {};
    return ev.lodging.nights.some(function (n) {
      var a = dr[n] || {}, b = saved[n] || {};
      return (a.s || '') !== (b.s || '') || (a.d || '') !== (b.d || '') || (a.b || '') !== (b.b || '');
    });
  }

  /** 予定カードの宿泊の欄。家族・スタッフ・管理者で中身が違う（サーバーが見える範囲に絞って返している） */
  function lodgingHtml(ev) {
    var l = ev.lodging;
    if (!l) return '';
    var meals = [l.dinner ? '夕食あり' : '', l.breakfast ? '朝食あり' : ''].filter(Boolean).join('・') || '食事なし';
    var h = '<section class="lg" data-key="' + esc(ev.key) + '"><h4 class="lg-h">宿泊：' + esc(l.name) + ' <small>（' + esc(l.kind) + '・' + meals + '）</small></h4>';
    if (l.address) h += '<div class="lg-info">' + esc(l.address) + '</div>';
    if (l.priceMemo) h += '<div class="lg-info">料金：' + esc(l.priceMemo) + '</div>';
    h += '<div class="lg-info">泊まる夜：' + l.nights.map(function (n) { return lgDate(n) + (ev.dates.indexOf(n) < 0 ? '（前泊）' : ''); }).join('・') + '</div>';
    if (l.deadline) h += '<div class="lg-info ' + (l.closed ? 'lg-closed' : 'lg-due') + '">' + (l.closed ? '回答の締切（' + lgDate(l.deadline) + '）を過ぎました。変えたいときは城さんに連絡してください' : '回答の締切：' + lgDate(l.deadline)) + '</div>';
    if (S.me.isAdmin) {
      if (l.memo) h += '<div class="lg-info lg-memo">宿のメモ（管理者だけ）：' + esc(l.memo) + '</div>';
      h += lgSummaryHtml(l, true) + '<button type="button" class="mini" data-lg="copy" data-key="' + esc(ev.key) + '">宿に伝える内容をコピー</button>' + lgBillingHtml(l.billing) + lgLogHtml(ev);
    } else if (S.family) {
      h += S.myAthletes.map(function (id) { return lgForm(ev, id, nameOf(id)); }).join('') + lgAdultForm(ev) + lgFamilyBillHtml(l.billing);
    } else {
      h += lgSummaryHtml(l, false) + lgForm(ev, 'me', '自分');
    }
    return h + '</section>';
  }

  /**
   * 宿泊の答えの変更記録（v59〜・管理者だけ）：開いたときに読む。新しい順に「日時・誰・夜・前→後・操作した人」
   * 開いた・閉じたは描き直しても保つ（S.lgLogOpen）
   */
  function lgLogHtml(ev) {
    S.lgLogOpen = S.lgLogOpen || {}; S.lgLog = S.lgLog || {};
    var k = ev.key, open = !!S.lgLogOpen[k], st = S.lgLog[k];
    var body = '';
    if (open) {
      if (!st || st.status === 'loading') body = '<p class="muted">読み込み中…</p>';
      else if (st.status === 'error') body = '<p class="ai-prop-msg ng">⚠ 読み込めませんでした：' + esc(st.error) + '</p>';
      else if (!st.items.length) body = '<p class="muted">まだ変更の記録はありません。</p>';
      else {
        var fmt = function (x) {
          if (!x.stay) return '（なし）';
          return esc(x.stay) + (x.count !== '' && x.count != null ? ' ' + esc(x.count) + '人' : '') + (x.dinner === '要' ? '・夕食' : '') + (x.breakfast === '要' ? '・朝食' : '');
        };
        body = '<ul class="lg-log-list">' + st.items.map(function (x) {
          return '<li><span class="lg-log-at">' + esc(String(x.at).slice(5, 16).replace('-', '/')) + '</span> <b>' + esc(x.name) + '</b> ' + lgDate(x.night) + 'の夜：' +
            '<span class="lg-log-b">' + fmt(x.before) + '</span> → <span class="lg-log-a">' + fmt(x.after) + '</span> <small class="muted">（' + esc(x.by) + '）</small></li>';
        }).join('') + '</ul>' + (st.total > st.items.length ? '<p class="hint">新しい' + st.items.length + '件を表示（全部で' + st.total + '件。全部はシート lodging_log にあります）</p>' : '');
      }
    }
    return '<details class="lg-log" data-lglog="' + esc(k) + '"' + (open ? ' open' : '') + '><summary>変更の記録（管理者だけ）</summary>' + body + '</details>';
  }
  function lgLogLoad(key) {
    S.lgLog = S.lgLog || {};
    S.lgLog[key] = { status: 'loading' };
    renderEvents();
    api('lodgingLog', { month: S.month, eventKey: key }).then(function (r) {
      S.lgLog[key] = { status: 'ok', items: r.items || [], total: r.total || 0 };
    }, function (e) {
      S.lgLog[key] = { status: 'error', error: /不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message };
    }).then(renderEvents);
  }

  /** 夜ごとの集計。管理者は食事つきの名前・未定・泊まらない、スタッフは人数と名前 */
  function lgSummaryHtml(l, admin) {
    return '<ul class="lg-sum">' + l.summary.map(function (s) {
      var line = '<b>' + lgDate(s.night) + 'の夜</b>：泊' + (s.athletes + s.staff) + '名（選手' + s.athletes + '・スタッフ' + s.staff + '）' +
        (s.adults ? '＋大人' + esc(s.adults) + '名' : '') +   // 家庭の大人（v40〜）
        (l.dinner ? '／夕食' + s.dinner : '') + (l.breakfast ? '／朝食' + s.breakfast : '');
      var names = s.stay.map(function (p) {
        var m = admin ? [p.dinner ? '夕' : '', p.breakfast ? '朝' : ''].filter(Boolean).join('') : '';
        return esc(p.name) + (m ? '<small>（' + m + '）</small>' : '');
      });
      var more = '';
      if (admin) {
        if (s.maybe.length) more += '<div class="lg-more">未定：' + s.maybe.map(function (p) { return esc(p.name); }).join('・') + '</div>';
        if (s.no.length) more += '<div class="lg-more">泊まらない：' + s.no.map(function (p) { return esc(p.name); }).join('・') + '</div>';
        // 未回答：その夜の当日か翌日に参加する（選手は参加の回答が終日・時間、スタッフは担当）のに、宿泊の回答がない人
        if (s.unanswered && s.unanswered.length) more += '<div class="lg-more lg-unans">未回答：' + s.unanswered.map(function (p) { return esc(p.name); }).join('・') + '</div>';
      } else if (s.unansweredCount) more += '<div class="lg-more lg-unans">未回答' + s.unansweredCount + '名</div>';   // スタッフは人数だけ
      return '<li>' + line + (names.length ? '<div class="lg-names">' + names.join('・') + '</div>' : '') + more + '</li>';
    }).join('') + '</ul>';
  }

  /** 1人分の回答欄（夜ごとに 泊まる／泊まらない／未定、食事の要・不要） */
  function lgForm(ev, who, label) {
    var l = ev.lodging;
    var dr = lgDraft(ev, who);
    var dis = l.closed || S.lgBusy ? ' disabled' : '';
    var attrs = ' data-key="' + esc(ev.key) + '" data-who="' + esc(who) + '"';
    var dirty = lgDirty(ev, who);
    var h = '<div class="lg-form' + (dirty ? ' dirty' : '') + '"' + attrs + '><div class="lg-who">' + esc(label) + 'の宿泊</div>';
    var pend = S.family && who !== 'me' ? lgPendingOf(ev).filter(function (x) { return x.id === who; }) : [];   // 宿泊の答え忘れ（v58〜）：保存済みの回答で
    l.nights.forEach(function (n) {
      var v = dr[n] || {};
      var pk = (pend.filter(function (x) { return x.night === n; })[0] || {}).kind;
      h += '<div class="lg-night' + (pk ? ' lg-pend lg-pend-' + (pk === '未定' ? 'maybe' : 'none') : '') + '"><span class="lg-date">' + lgDate(n) + 'の夜' +
        (pk ? '<small class="lg-pend-tag">' + (pk === '未定' ? '未定のまま' : '未入力') + '</small>' : '') + '</span><span class="lg-btns">' + LG_STAYS.map(function (st) {
        return '<button type="button" class="lg-btn' + (v.s === st ? ' on' : '') + '" data-lg="stay" data-night="' + n + '" data-v="' + st + '" aria-pressed="' + (v.s === st) + '"' + attrs + dis + '>' + st + '</button>';
      }).join('') + '</span>';
      if (v.s === '泊まる' && (l.dinner || l.breakfast)) {
        h += '<span class="lg-meals">' +
          (l.dinner ? '<button type="button" class="lg-meal' + (v.d === '要' ? ' on' : '') + '" data-lg="meal" data-m="d" data-night="' + n + '" aria-pressed="' + (v.d === '要') + '"' + attrs + dis + '>夕食 ' + (v.d === '要' ? '要' : '不要') + '</button>' : '') +
          (l.breakfast ? '<button type="button" class="lg-meal' + (v.b === '要' ? ' on' : '') + '" data-lg="meal" data-m="b" data-night="' + n + '" aria-pressed="' + (v.b === '要') + '"' + attrs + dis + '>翌朝食 ' + (v.b === '要' ? '要' : '不要') + '</button>' : '') +
          '</span>';
      }
      h += '</div>';
    });
    if (!l.closed) {
      h += '<p class="lg-unsaved" role="status"' + (dirty ? '' : ' hidden') + '>まだ保存していません。［宿泊の回答を保存］を押してください</p>' +
        '<button type="button" class="lg-save" data-lg="save"' + attrs + dis + '>宿泊の回答を保存</button>';
    }
    return h + '</div>';
  }

  function lgEvent(key) {
    var list = S.family ? ((S.upcoming && S.upcoming.data && S.upcoming.data.events) || []) : (((S.events[S.month] || {}).data || {}).events || []);
    return list.filter(function (x) { return x.key === key; })[0];
  }

  function lgRerender() { if (S.family) { renderUpcoming(); renderTabsBadge(); } else renderEvents(); }   // v58〜：宿泊の答え忘れもタブの数に入る

  function lgClick(b) {
    var act = b.dataset.lg, key = b.dataset.key;
    var ev = lgEvent(key);
    if (!ev || !ev.lodging) return;
    if (act === 'copy') { lgCopy(ev); return; }
    if (S.lgBusy || ev.lodging.closed) return;
    if (act === 'adult') {   // 家庭の大人の人数（v40〜）
      lgAdultDraft(ev)[b.dataset.night] = +b.dataset.v;
      lgRerender();
      return;
    }
    if (act === 'save' && b.dataset.who === 'adults') { lgAdultSave(ev); return; }
    var who = b.dataset.who, dr = lgDraft(ev, who), n = b.dataset.night;
    if (act === 'stay') {
      var v = dr[n] = dr[n] || {};
      v.s = b.dataset.v;
      // 泊まるなら、宿に食事があれば「要」にしておく。泊まらない・未定なら食事は空
      v.d = v.s === '泊まる' && ev.lodging.dinner ? (v.d || '要') : '';
      v.b = v.s === '泊まる' && ev.lodging.breakfast ? (v.b || '要') : '';
      lgRerender();
    } else if (act === 'meal') {
      var m = dr[n];
      if (!m || m.s !== '泊まる') return;
      m[b.dataset.m] = m[b.dataset.m] === '要' ? '不要' : '要';
      lgRerender();
    } else if (act === 'save') {
      lgSave(ev, who);
    }
  }

  function lgSave(ev, who) {
    var dr = lgDraft(ev, who);
    var nights = ev.lodging.nights.filter(function (n) { return dr[n] && dr[n].s; }).map(function (n) {
      return { night: n, stay: dr[n].s, dinner: dr[n].d || '', breakfast: dr[n].b || '' };
    });
    if (!nights.length) { lgMsg('ng', '⚠ 泊まる・泊まらない・未定を選んでください'); return; }
    // スタッフは今見ている月（カードはその月の予定から出している）、家族は予定の最初の日の月
    var month = S.family ? evMonthOf(ev) : S.month;
    var body = { month: month, eventKey: ev.key, nights: nights };
    if (who !== 'me') body.athleteIds = [who];
    S.lgBusy = true;
    lgMsg('busy', '保存中…');
    api('lodgingAnswer', body).then(function (r) {
      if (S.family) setUpcoming(r);
      else setEvents(month, r);
      delete S.lgDraft[ev.key + '|' + who];
      saveCache();   // 端末に残す分も新しくする（v48〜）
      lgMsg('ok', '✓ ' + ev.title + '：' + (who === 'me' ? '' : nameOf(who) + 'の') + '宿泊の回答を保存しました');
    }, function (e) {
      lgMsg('ng', '⚠ 保存できませんでした：' + (/不明な操作|使えません/.test(e.message) && e.code !== 'bad_request' ? 'サーバー側（Apps Script）がまだ古い版です' : e.message));
    }).then(function () { S.lgBusy = false; lgRerender(); });
  }

  // ---------------------------------------------------------------- 家庭の大人の人数と預かり金（目安）（v40〜）

  var LG_ADULTS_MAX = 4;

  function lgAdultDraft(ev) {
    S.lgDraft = S.lgDraft || {};
    return draftSlot('lgDraft', ev.key + '|adults', function () { return Object.assign({}, ev.lodging.mineAdults || {}); });
  }
  function lgAdultDirty(ev) {
    var dr = S.lgDraft && S.lgDraft[ev.key + '|adults'] && lgAdultDraft(ev);
    if (!dr) return false;
    var saved = ev.lodging.mineAdults || {};
    return ev.lodging.nights.some(function (n) { return dr[n] !== saved[n]; });
  }

  /** 家族：夜ごとに、泊まる大人（保護者など）の人数（0〜4人） */
  function lgAdultForm(ev) {
    var l = ev.lodging;
    if (!l.mineAdults) return '';   // サーバーがまだ古い版
    var dr = lgAdultDraft(ev), dirty = lgAdultDirty(ev);
    var dis = l.closed || S.lgBusy ? ' disabled' : '';
    var attrs = ' data-key="' + esc(ev.key) + '" data-who="adults"';
    var h = '<div class="lg-form lg-adults' + (dirty ? ' dirty' : '') + '"' + attrs + '><div class="lg-who">大人（保護者など）の宿泊</div>' +
      '<p class="hint">一緒に泊まる大人の人数を夜ごとに選んでください。泊まらない夜は「0」です。</p>';
    l.nights.forEach(function (n) {
      var v = dr.hasOwnProperty(n) ? dr[n] : null;
      h += '<div class="lg-night"><span class="lg-date">' + lgDate(n) + 'の夜</span><span class="lg-btns lg-cnt">';
      for (var c = 0; c <= LG_ADULTS_MAX; c++) {
        h += '<button type="button" class="lg-btn' + (v === c ? ' on' : '') + '" data-lg="adult" data-night="' + n + '" data-v="' + c + '" aria-pressed="' + (v === c) + '"' + attrs + dis + '>' + c + '人</button>';
      }
      h += '</span></div>';
    });
    if (!l.closed) {
      h += '<p class="lg-unsaved" role="status"' + (dirty ? '' : ' hidden') + '>まだ保存していません。［大人の人数を保存］を押してください</p>' +
        '<button type="button" class="lg-save" data-lg="save"' + attrs + dis + '>大人の人数を保存</button>';
    }
    return h + '</div>';
  }

  function lgAdultSave(ev) {
    var dr = lgAdultDraft(ev);
    var adults = ev.lodging.nights.filter(function (n) { return dr.hasOwnProperty(n); }).map(function (n) { return { night: n, count: dr[n] }; });
    if (!adults.length) { lgMsg('ng', '⚠ 夜ごとに大人の人数（泊まらない夜は0人）を選んでください'); return; }
    var month = ev.dates.filter(inPeriod)[0].slice(0, 7);
    S.lgBusy = true;
    lgMsg('busy', '保存中…');
    api('lodgingAnswer', { month: month, eventKey: ev.key, adults: adults }).then(function (r) {
      setUpcoming(r);
      delete S.lgDraft[ev.key + '|adults'];
      saveCache();
      lgMsg('ok', '✓ ' + ev.title + '：大人の人数を保存しました');
    }, function (e) {
      lgMsg('ng', '⚠ 保存できませんでした：' + (/不明な操作|使えません/.test(e.message) && e.code !== 'bad_request' ? 'サーバー側（Apps Script）がまだ古い版です' : e.message));
    }).then(function () { S.lgBusy = false; lgRerender(); });
  }

  function yen(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '円'; }

  /** 家族：自分の家庭の預かり金（目安）。管理者が「家族に表示」にした予定だけ */
  function lgFamilyBillHtml(b) {
    if (!b) return '';
    var parts2 = ['選手' + b.athleteNights + '泊'];
    if (b.includeAdults) parts2.push('大人' + esc(b.adultNights) + '泊');
    return '<div class="lg-bill-fam" role="note"><b>預かり金（目安）：' + yen(b.deposit) + '</b>' +
      '<div>' + parts2.join('＋') + '＝' + b.nights + '泊 × ' + yen(b.unitPrice) + (b.maybeNights ? '（未定の' + b.maybeNights + '泊は入っていません）' : '') + '</div>' +
      '<div class="hint">拠点の費用は、シーズン後に実際の延べ泊数で割って精算します。この金額は前もってお預かりする目安です。</div></div>';
  }

  /** 管理者：家庭ごとの泊数と預かり金（目安）・延べ泊数・スタッフの泊数・未回答の家庭 */
  function lgBillingHtml(b) {
    if (!b) return '';
    var h = '<div class="lg-bill"><h5>泊数と預かり金（目安）</h5>' +
      '<div class="lg-info">仮の単価 ' + yen(b.unitPrice) + '／大人の泊数を' + (b.includeAdults ? '含める' : '含めない') + '（「管理」タブで変更）／家族への表示：' + (b.showFamily ? '<b>する</b>' : 'しない（管理者だけ）') + '</div>';
    h += '<div class="lg-bill-wrap"><table class="lg-bill-t"><thead><tr><th>家庭</th><th>選手</th><th>大人</th><th>未定</th><th>泊数</th><th>預かり金</th></tr></thead><tbody>' +
      (b.families.length ? b.families.map(function (f) {
        return '<tr><td>' + esc(f.name) + '</td><td>' + f.athleteNights + '</td><td>' + f.adultNights + '</td><td>' + (f.maybeNights || '') + '</td><td><b>' + f.nights + '</b></td><td>' + yen(f.deposit) + '</td></tr>';
      }).join('') : '<tr><td colspan="6" class="muted">まだ回答がありません</td></tr>') +
      '</tbody><tfoot><tr><th>合計</th><th>' + b.totals.athleteNights + '</th><th>' + b.totals.adultNights + '</th><th>' + (b.totals.maybeNights || '') + '</th><th>' + b.totals.nights + '</th><th>' + yen(b.totals.deposit) + '</th></tr></tfoot></table></div>';
    h += '<div class="lg-info">延べ泊数：<b>' + b.totals.nights + '泊</b>（選手' + b.totals.athleteNights + (b.includeAdults ? '＋大人' + esc(b.totals.adultNights) : '・大人は含めない') + '）。未定は数えていません。</div>' +
      '<div class="lg-info">スタッフの泊数：' + b.staffNights + '泊（延べ泊数・預かり金には含めません）</div>' +
      '<div class="lg-info lg-unans">宿泊が未回答の家庭：' + (b.unanswered.length ? b.unanswered.map(function (f) { return esc(f.name); }).join('・') : 'なし') + '</div>' +
      '<p class="hint">アプリは金額を表示するだけです（集金・支払いの管理はしません）。</p></div>';
    return h;
  }

  function lgMsg(kind, text) {
    if (S.family) S.ansMsg = { kind: kind, text: text };
    else S.evMsg = { kind: kind, text: text };
    lgRerender();
  }

  /** 管理者：宿に伝える内容（夜ごとの人数・食事と名前）をコピー */
  function lgCopyText(ev) {
    var l = ev.lodging;
    var lines = ['【' + ev.title + '】' + l.name];
    l.summary.forEach(function (s) {
      lines.push(lgDate(s.night) + '泊：' + (s.athletes + s.staff) + '名（選手' + s.athletes + '・スタッフ' + s.staff + '）' +
        (s.adults ? '＋大人' + esc(s.adults) + '名（大人の食事は別に確認）' : '') +
        (l.dinner ? '　夕食' + s.dinner + '名' : '') + (l.breakfast ? '　翌朝食' + s.breakfast + '名' : ''));
      if (s.stay.length) lines.push('　' + s.stay.map(function (p) {
        var m = [l.dinner ? (p.dinner ? '夕○' : '夕×') : '', l.breakfast ? (p.breakfast ? '朝○' : '朝×') : ''].filter(Boolean).join('');
        return p.name + (m ? '（' + m + '）' : '');
      }).join('、'));
    });
    return lines.join('\n');
  }

  function lgCopy(ev) {
    var text = lgCopyText(ev);
    S.lgCopied = text;
    var done = function () { S.evMsg = { kind: 'ok', text: '✓ 宿に伝える内容をコピーしました' }; renderEvents(); };
    var fallback = function () {
      var ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) done(); else { S.evMsg = { kind: 'ng', text: 'コピーできませんでした。内容：' + text }; renderEvents(); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }

  // ---------------------------------------------------------------- 宿のマスタ（管理者・「管理」タブ）

  var LG_EMPTY = { id: '', name: '', kind: '拠点', address: '', priceMemo: '', dinner: true, breakfast: true, memo: '', active: true };

  function setupLodgingAdmin() {
    if (!S.me.isAdmin) return;
    S.lgForm = Object.assign({}, LG_EMPTY);
    byId('lgAdmin').addEventListener('click', function (e) {
      var b = e.target.closest('[data-lga]');
      if (!b || b.disabled || S.lgaBusy) return;
      var act = b.dataset.lga;
      if (act === 'edit') {
        var x = (S.lodgings || []).filter(function (l) { return l.id === b.dataset.id; })[0];
        if (x) { S.lgForm = Object.assign({}, x); renderLodgingAdmin(); byId('lgAdmin').querySelector('.lga-form').scrollIntoView({ block: 'nearest' }); }
      } else if (act === 'new') { S.lgForm = Object.assign({}, LG_EMPTY); renderLodgingAdmin(); }
      else if (act === 'save') lgAdminSave(S.lgForm);
      else if (act === 'toggle') {
        var y = (S.lodgings || []).filter(function (l) { return l.id === b.dataset.id; })[0];
        if (y) lgAdminSave(Object.assign({}, y, { active: !y.active }));
      }
    });
    byId('lgAdmin').addEventListener('input', lgAdminInput);
    byId('lgAdmin').addEventListener('change', lgAdminInput);
    byId('lgAdmin').addEventListener('change', function (e) {
      if (!e.target.dataset || e.target.dataset.lgs !== 'adults' || S.lgaBusy) return;
      var on = e.target.checked;
      S.lgaBusy = true;
      S.lgaMsg = { kind: 'busy', text: '保存中…' };
      renderLodgingAdmin();
      api('setLodgingCountAdults', { include: on }).then(function (r) {
        S.lgIncludeAdults = r.includeAdults;
        S.lgaMsg = { kind: 'ok', text: '✓ 大人の泊数を' + (r.includeAdults ? '含める' : '含めない') + 'にしました（予定と担当の集計に反映されます）' };
        Object.keys(S.events).forEach(function (m) { delete S.events[m]; });   // 集計を読み直す
      }, function (er) { S.lgaMsg = { kind: 'ng', text: '⚠ 保存できませんでした：' + er.message }; })
        .then(function () { S.lgaBusy = false; renderLodgingAdmin(); });
    });
  }

  function lgAdminInput(e) {
    var f = e.target.dataset && e.target.dataset.lgf;
    if (!f) return;
    S.lgForm[f] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  }

  function loadLodgings(then) {
    if (!S.me || !S.me.isAdmin) return;
    api('lodgingList').then(function (r) { S.lodgings = r.lodgings; S.lgIncludeAdults = r.includeAdults; S.lgaMsg = null; }, function (e) {
      S.lgaMsg = { kind: 'ng', text: '⚠ 宿を読み込めませんでした：' + (/不明な操作/.test(e.message) ? 'サーバー側（Apps Script）がまだ古い版です' : e.message) };
    }).then(function () { renderLodgingAdmin(); if (then) then(); });
  }

  function lgAdminSave(x) {
    if (!String(x.name || '').trim()) { S.lgaMsg = { kind: 'ng', text: '⚠ 宿の名前を入れてください' }; renderLodgingAdmin(); return; }
    S.lgaBusy = true;
    S.lgaMsg = { kind: 'busy', text: '保存中…' };
    renderLodgingAdmin();
    api('lodgingSave', { lodging: x }).then(function (r) {
      S.lodgings = r.lodgings;
      S.lgForm = Object.assign({}, LG_EMPTY);
      S.lgaMsg = { kind: 'ok', text: '✓ ' + x.name + 'を保存しました' };
    }, function (e) { S.lgaMsg = { kind: 'ng', text: '⚠ 保存できませんでした：' + e.message }; })
      .then(function () { S.lgaBusy = false; renderLodgingAdmin(); });
  }

  function renderLodgingAdmin() {
    var box = byId('lgAdmin');
    if (!box || !S.me || !S.me.isAdmin) return;
    var f = S.lgForm || LG_EMPTY, dis = S.lgaBusy ? ' disabled' : '';
    var h = '<h3>宿（宿泊の出欠）</h3><p class="hint">白馬の拠点などをここで登録しておくと、計画タブの予定の編集や「予定と担当」の［宿泊を設定］で選べます。大会の宿は予定の編集から新しく登録することもできます（ここにも残ります）。</p>';
    if (S.lgaMsg) h += '<p class="ev-status ' + S.lgaMsg.kind + '">' + esc(S.lgaMsg.text) + '</p>';
    if (typeof S.lgIncludeAdults === 'boolean') {   // 延べ泊数・預かり金（目安）に大人を含めるか（v40〜）
      h += '<label class="chk lga-adults"><input type="checkbox" data-lgs="adults"' + (S.lgIncludeAdults ? ' checked' : '') + dis + '> 大人（保護者など）の泊数を、延べ泊数と預かり金（目安）に含める</label>' +
        '<p class="hint">スタッフの泊数は含めません。仮の単価と家族への表示は、予定ごとに［宿泊を設定］で決めます。</p>';
    }
    h += '<ul class="staff-list lga-list">' + (S.lodgings || []).map(function (l) {
      return '<li class="' + (l.active ? '' : 'off') + '"><span class="nm">' + esc(l.name) + ' <small>（' + esc(l.kind) + (l.dinner ? '・夕食あり' : '') + (l.breakfast ? '・朝食あり' : '') + (l.active ? '' : '・無効') + '）</small></span>' +
        '<button type="button" class="mini" data-lga="edit" data-id="' + esc(l.id) + '"' + dis + '>直す</button>' +
        segSwitch({   // v61〜：2つの切り替え
          label: '使う', on: !!l.active, onText: '有効', offText: '無効', cls: 'seg-lga',
          nowOn: '予定の宿泊で選べます', nowOff: '予定の宿泊では選べません（付けてある予定はそのまま）',
          attrs: function () { return 'data-lga="toggle" data-id="' + esc(l.id) + '"'; }, dis: !!dis
        }) + '</li>';
    }).join('') + (S.lodgings && !S.lodgings.length ? '<li class="muted">まだありません</li>' : '') + '</ul>';
    h += '<div class="lga-form"><h4>' + (f.id ? esc(f.name) + 'を直す' : '宿を追加') + '</h4>' + lgFieldsHtml(f, 'lgf') +
      '<div class="url-actions"><button type="button" class="primary" data-lga="save"' + dis + '>保存</button>' +
      (f.id ? '<button type="button" class="link-btn" data-lga="new"' + dis + '>やめて新しく追加</button>' : '') + '</div></div>';
    box.innerHTML = h;
  }

  /** 宿の入力欄（マスタの管理と、予定の編集の「新しい宿」で共通）。attr は data-lgf（管理）か data-lgn（予定の編集） */
  function lgFieldsHtml(f, attr) {
    return '<div class="pl-form">' +
      '<label>宿の名前 <input type="text" data-' + attr + '="name" maxlength="40" value="' + esc(f.name) + '" placeholder="例：白馬の拠点"></label>' +
      '<label>種類 <select data-' + attr + '="kind">' + ['拠点', '遠征先'].map(function (k) { return '<option' + (f.kind === k ? ' selected' : '') + '>' + k + '</option>'; }).join('') + '</select></label>' +
      '<label>住所・URL <input type="text" data-' + attr + '="address" maxlength="200" value="' + esc(f.address) + '"></label>' +
      '<label>料金メモ <input type="text" data-' + attr + '="priceMemo" maxlength="200" value="' + esc(f.priceMemo) + '" placeholder="例：1泊2食 8,000円（家族にも見えます）"></label>' +
      '<label class="chk"><input type="checkbox" data-' + attr + '="dinner"' + (f.dinner ? ' checked' : '') + '> 夕食あり</label>' +
      '<label class="chk"><input type="checkbox" data-' + attr + '="breakfast"' + (f.breakfast ? ' checked' : '') + '> 朝食あり</label>' +
      '<label>メモ（管理者だけ） <input type="text" data-' + attr + '="memo" maxlength="200" value="' + esc(f.memo) + '"></label></div>';
  }

  // ---------------------------------------------------------------- 計画タブ：予定の宿泊

  /** 宿泊の夜を選べる範囲：開始日の前の夜（前泊）〜終了日の前の夜 */
  function lgNightRange(ed) { return datesBetween(addDays(ed.startDate, -1), addDays(ed.endDate, -1)); }
  function lgDefaultNights(ed) {
    return ed.startDate < ed.endDate ? datesBetween(ed.startDate, addDays(ed.endDate, -1)) : [addDays(ed.startDate, -1)];   // 1日の予定は前泊
  }

  /** 日付を変えたら、範囲の外の夜を外す（全部外れたら既定に戻す） */
  function lgFitNights(ed) {
    if (!ed.lodging || !ed.lodging.on) return;
    var r = lgNightRange(ed);
    ed.lodging.nights = ed.lodging.nights.filter(function (n) { return r.indexOf(n) >= 0; });
    if (!ed.lodging.nights.length) ed.lodging.nights = lgDefaultNights(ed);
  }

  function planLodgingHtml(ed) {
    if (!PARTIAL_DEFAULT.hasOwnProperty(ed.type)) return '';
    var lg = ed.lodging || { on: false };
    var h = '<h3 class="pl-h">宿泊</h3>' + segSwitch({   // v61〜：2つの切り替え（保存は［宿泊を保存］・計画の保存のとき）
      label: '宿泊の出欠を聞く', on: !!lg.on, onText: 'あり', offText: 'なし', cls: 'seg-lgon',
      nowOn: '保存すると、家族・スタッフに夜ごとの出欠を聞きます', nowOff: '保存すると、宿泊の欄は出しません',
      attrs: function (v) { return 'data-lgseg="on" data-v="' + v + '"'; }
    });
    if (!lg.on) return h;
    var opts = (S.lodgings || []).filter(function (l) { return l.active || l.id === lg.lodgingId; });
    h += '<div class="pl-form"><label>宿 <select data-lgp="lodgingId"><option value="">選んでください</option>' +
      opts.map(function (l) { return '<option value="' + esc(l.id) + '"' + (lg.lodgingId === l.id ? ' selected' : '') + '>' + esc(l.name) + '（' + esc(l.kind) + '）</option>'; }).join('') +
      '<option value="__new"' + (lg.lodgingId === '__new' ? ' selected' : '') + '>＋ 新しい宿を登録（大会の宿など）</option></select></label>' +
      (S.lodgings ? '' : '<p class="hint">宿の一覧を読み込み中…</p>') + '</div>';
    if (lg.lodgingId === '__new') h += '<div class="lg-new">' + lgFieldsHtml(lg.newL, 'lgn') + '<p class="hint">保存すると「管理」タブの宿の一覧にも残ります。</p></div>';
    var range = lgNightRange(ed);
    h += '<fieldset class="lg-nights"><legend>泊まる夜</legend>' + range.map(function (n, i) {
      return '<label><input type="checkbox" data-lgp="night" value="' + n + '"' + (lg.nights.indexOf(n) >= 0 ? ' checked' : '') + '> ' + lgDate(n) + 'の夜' + (i === 0 ? '（前泊）' : '') + '</label>';
    }).join('') + '</fieldset>' +
      '<label class="lg-dl">回答の締切 <input type="date" data-lgp="deadline" value="' + esc(lg.deadline || '') + '"></label>' +
      // 預かり金（目安）（v40〜）
      '<label class="lg-dl">仮の単価（1泊・円） <input type="number" inputmode="numeric" min="0" max="100000" step="1" data-lgp="unitPrice" value="' + esc(lg.unitPrice == null ? 3500 : lg.unitPrice) + '"></label>' +
      segSwitch({   // v61〜：2つの切り替え
        label: '家族用URLに預かり金（目安）', on: !!lg.showFamily, onText: '表示する', offText: '表示しない', cls: 'seg-showfam',
        nowOn: '保存すると、家族の画面に自分の家庭の金額（目安）を出します', nowOff: '保存すると、金額は管理者だけが見られます',
        attrs: function (v) { return 'data-lgseg="showFamily" data-v="' + v + '"'; }
      });
    return h;
  }

  function planLodgingChange(t) {
    return S.plan.ed ? lodgingEdChange(S.plan.ed, t, renderPlanEditor) : false;
  }

  /** 宿泊の欄の入力（計画タブの予定の編集と、予定と担当の［宿泊を設定］（v27〜）で共通）。rerender で描き直す */
  function lodgingEdChange(ed, t, rerender) {
    var f = t.dataset.lgp;
    if (t.dataset.lgn) { ed.lodging.newL[t.dataset.lgn] = t.type === 'checkbox' ? t.checked : t.value; return true; }
    if (!f) return false;
    var lg = ed.lodging = ed.lodging || { on: false, lodgingId: '', nights: [], deadline: '', newL: Object.assign({}, LG_EMPTY, { kind: '遠征先' }), unitPrice: 3500, showFamily: false };
    if (f === 'on') {
      lg.on = t.checked;
      if (lg.on && !lg.nights.length) lg.nights = lgDefaultNights(ed);
      if (lg.on && !S.lodgings) loadLodgings(rerender);
      rerender();
    } else if (f === 'lodgingId') { lg.lodgingId = t.value; rerender(); }
    else if (f === 'night') {
      var i = lg.nights.indexOf(t.value);
      if (t.checked && i < 0) lg.nights.push(t.value); else if (!t.checked && i >= 0) lg.nights.splice(i, 1);
      lg.nights.sort();
    } else if (f === 'deadline') lg.deadline = t.value;
    else if (f === 'unitPrice') lg.unitPrice = t.value;
    else if (f === 'showFamily') lg.showFamily = t.checked;
    return true;
  }

  /** 保存する宿泊の設定。練習会・合宿・大会以外は送らない（サーバーは今のまま残す） */
  function planLodgingBody(ed) {
    if (!PARTIAL_DEFAULT.hasOwnProperty(ed.type) || !ed.lodging) return undefined;
    var lg = ed.lodging;
    if (!lg.on) return null;
    if (!lg.lodgingId) throw new Error('宿を選んでください（無ければ「新しい宿を登録」）');
    if (!lg.nights.length) throw new Error('泊まる夜を1つ以上選んでください');
    var out = { nights: lg.nights.slice(), deadline: lg.deadline || '', unitPrice: lg.unitPrice == null || lg.unitPrice === '' ? 3500 : lg.unitPrice, showFamily: !!lg.showFamily };
    if (lg.lodgingId === '__new') {
      if (!String(lg.newL.name || '').trim()) throw new Error('新しい宿の名前を入れてください');
      out.newLodging = lg.newL;
    } else out.lodgingId = lg.lodgingId;
    return out;
  }

  // ---------------------------------------------------------------- 予定と担当：予定の宿泊（v27〜・管理者だけ）
  //
  // ★ 計画タブと同じ欄（planLodgingHtml）。カレンダーの予定（MICスケジュール）にも付けられる（サーバーの setEventLodging）
  // ★ アプリの予定は、どちらのタブで設定しても同じ（app_events の同じ行）

  function evLgAllowed(ev) {
    return PARTIAL_DEFAULT.hasOwnProperty(ev.type) && ev.cal !== 'Deacon' && ev.cal !== 'レッスン' && !ev.cancelled && !ev.replaced && ev.appStatus !== '中止';
  }

  function evLgHtml(ev) {
    if (!S.me.isAdmin || !evLgAllowed(ev)) return '';
    var dis = S.evBusy ? ' disabled' : '';
    if (!S.evLg || S.evLg.key !== ev.key) {
      return '<div class="ev-lg-btn"><button type="button" class="mini ghost2" data-act="lg-edit" data-key="' + esc(ev.key) + '"' + dis + '>' + (ev.lodging ? '宿泊を直す' : '宿泊を設定') + '</button></div>';
    }
    return '<section class="ev-lg-ed">' + planLodgingHtml(S.evLg) +
      '<div class="url-actions"><button type="button" class="primary" data-act="lg-save" data-key="' + esc(ev.key) + '"' + dis + '>宿泊を保存</button>' +
      '<button type="button" class="link-btn" data-act="lg-cancel" data-key="' + esc(ev.key) + '"' + dis + '>やめる</button></div></section>';
  }

  function evLgOpen(key) {
    var ev = (((S.events[S.month] || {}).data || {}).events || []).filter(function (x) { return x.key === key; })[0];
    if (!ev) return;
    var l = ev.lodging;
    S.evLg = { key: key, type: ev.type, startDate: ev.dates[0], endDate: ev.dates[ev.dates.length - 1] };
    S.evLg.lodging = { on: true, lodgingId: l ? l.id : '', nights: l ? l.nights.slice() : [], deadline: l ? l.deadline || '' : '', newL: Object.assign({}, LG_EMPTY, { kind: '遠征先' }),
      unitPrice: l && l.billing ? l.billing.unitPrice : 3500, showFamily: !!(l && l.billing && l.billing.showFamily) };
    if (!S.evLg.lodging.nights.length) S.evLg.lodging.nights = lgDefaultNights(S.evLg);
    if (!S.lodgings) loadLodgings(renderEvents);
    renderEvents();
    S.evLg.snap = formSig(S.evLg);   // 開いたときの形（v50〜）
  }

  function evLgSave(key) {
    var ed = S.evLg;
    if (!ed || ed.key !== key) return;
    var body;
    try { body = planLodgingBody(ed); } catch (e) { S.evMsg = { kind: 'ng', text: '⚠ ' + e.message }; renderEvents(); return; }
    if (body === null && !window.confirm('この予定の宿泊を外します。\n家族・スタッフの宿泊の欄が消えます（それまでの回答は残ります）。よろしいですか？')) return;
    adminOp('setEventLodging', { eventKey: key, lodging: body }, function () { S.evLg = null; if (body && body.newLodging) S.lodgings = null; });
  }

  // ================================================================ AI（管理者・スタッフ・家族。v18〜 右下の丸いボタンで開くチャット）
  //
  // ★ 会話はこの画面の中だけに持つ（端末に保存しない）。×で閉じても、ページを開いている間は残る。
  // ★ 続きの質問のために、直前の3往復だけを文字でサーバーへ渡す。
  // ★ 変更案は表示するだけ。［反映］で案のIDだけを送り、サーバーが置いた案を保存する。
  //   新しい案が出たら、前の未保存の案はボタンを消す（古い案を押し間違えないように）。
  // ★ 家族の案は2種類：○△×（athAvail）と参加の回答（answer）。変えられるのは自分の家族の選手だけ（サーバーで判定）。
  // ★ 大きさは2段階（v19〜）：まず小さめ（スマホは画面下の4割ほど、PCは右下の小窓）で開き、後ろの画面は暗くせずそのまま使える。
  //   ［大きくする］で画面いっぱい、［小さくする］で戻す。最後に選んだ大きさは、その端末だけに覚える（localStorage）。
  //   キーボードが出たら、見えている高さに合わせて縮め、入力欄と［送る］を隠さない。
  // ★ 音声入力（v19〜）：ブラウザの音声認識（ja-JP）で、話した言葉を入力欄に入れるだけ。送るのは［送る］を押したとき。
  //   使えないブラウザではマイクボタンを出さず、キーボードのマイクで話せることを出す。

  var AI_TIMEOUT_MS = window.MIC_AI_TIMEOUT_MS || 60000;   // MIC_AI_TIMEOUT_MS は通しテスト用（ふだんは無い）    // Claude を何回か呼ぶので、ふつうの操作より長く待つ。60秒で打ち切り「もう一度送って」と出す（v25.1〜。サーバー側も約50秒で切り上げる）
  var AI_EXAMPLES = {
    staff: ['11/7に空いている人は？', '12月に未入力の人は？', '12/13の担当は？'],
    family: ['次の練習会はいつ？', '参加の受付中の予定は？', '12月の土日を○にして']
  };

  function setupAi() {
    S.ai = [];   // { q, a, error, busy, proposal, pstate }
    var fam = !!S.family;
    var title = 'Haiku君に聞く';   // AIの表示名は「Haiku君」（城さん決定 2026-10-12）。全画面で同じ
    byId('aiTitle').textContent = title;
    byId('aiFab').setAttribute('aria-label', title);
    byId('aiHintAdmin').hidden = !S.me.isAdmin;
    byId('aiHintStaff').hidden = !!S.me.isAdmin || fam;
    byId('aiHintFamily').hidden = !fam;
    byId('aiExamples').innerHTML = AI_EXAMPLES[fam ? 'family' : 'staff'].map(function (q) {
      return '<button type="button" class="chip">' + esc(q) + '</button>';
    }).join('');
    byId('aiSugList').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-sug]');
      if (!b || S.sugBusy) return;
      S.sugBusy = true;
      renderAiSuggestions();
      api('aiSuggestionRead', { id: b.dataset.sug }).then(function (r) {
        S.aiSug = r;
        byId('aiSugStatus').textContent = '';
      }, function (e) {
        byId('aiSugStatus').textContent = '⚠ できませんでした：' + e.message;
      }).then(function () { S.sugBusy = false; renderAiSuggestions(); });
    });
    byId('aiForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      askAi(byId('aiInput').value);
    });
    byId('aiExamples').addEventListener('click', function (ev) {
      var b = ev.target.closest('.chip');
      if (b && !b.disabled) askAi(b.textContent);
    });
    byId('aiLog').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-act]');
      if (!b) return;
      var turn = S.ai[+b.dataset.i];
      if (!turn || !turn.proposal || turn.pstate !== 'pending') return;
      if (b.dataset.act === 'cancel') { turn.pstate = 'cancelled'; renderAi(); return; }
      if (turn.proposal.kind === 'create') {   // 予定の作成案（v57〜）：［下書きで作る］［確定で作る］
        var st = b.dataset.status;
        if (st !== '下書き' && st !== '確定') return;
        if (st === '確定' && !turn.createRes && !window.confirm('確定で' + turn.proposal.items.length + '件の予定を作ります。\nスタッフの画面とカレンダーに出ます' + (turn.proposal.items.some(function (x) { return x.opensAnswers; }) ? '（練習会・合宿・大会は家族にも見え、参加の受付が始まります）' : '') + '。よろしいですか？')) return;
        applyProposal(turn, { status: st });
        return;
      }
      applyProposal(turn);
    });
    byId('aiClear').addEventListener('click', function () {
      if (S.aiBusy || S.ai.some(function (t) { return t.pstate === 'saving'; })) return;
      S.ai = [];
      renderAi();
    });
    byId('aiFab').addEventListener('click', function () { openAi(true); });
    byId('aiSize').addEventListener('click', function () { setAiSize(S.aiSize === 'large' ? 'small' : 'large', true); });
    // 小さい枠では注意書きを1行に縮める。［ⓘ］で全文を出し入れする（大きくしたときは、いつも全文）
    byId('aiWarnMore').addEventListener('click', function () {
      var open = !byId('aiPanel').classList.contains('warn-open');
      byId('aiPanel').classList.toggle('warn-open', open);
      byId('aiWarnMore').setAttribute('aria-expanded', open ? 'true' : 'false');
      byId('aiWarnMore').setAttribute('aria-label', open ? '注意書きをたたむ' : '注意書きをすべて表示');
    });
    setAiSize(loadAiSize(), false);
    setupMic();
    byId('aiClose').addEventListener('click', function () { openAi(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !byId('aiPanel').hidden) openAi(false);
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitAiPanel);
      window.visualViewport.addEventListener('scroll', fitAiPanel);
    }
    window.addEventListener('resize', fitAiPanel);
    byId('aiFab').hidden = false;
    document.body.classList.add('has-ai');   // 右下のボタンが大事なボタンを隠さないよう、ページの下に余白を取る
    renderAi();
  }

  var AI_SIZE_KEY = 'mic_ai_size';   // 最後に選んだ大きさ（small／large）。会話は保存しない
  function loadAiSize() {
    try { return localStorage.getItem(AI_SIZE_KEY) === 'large' ? 'large' : 'small'; } catch (e) { return 'small'; }
  }

  function setAiSize(size, remember) {
    S.aiSize = size === 'large' ? 'large' : 'small';
    var large = S.aiSize === 'large';
    byId('aiPanel').setAttribute('data-size', S.aiSize);
    document.body.classList.toggle('ai-large', large);
    var b = byId('aiSize'), label = large ? '小さくする' : '大きくする';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.querySelector('.ai-size-ic').textContent = large ? '⤡' : '⤢';
    b.querySelector('.ai-size-tx').textContent = label;
    if (remember) { try { localStorage.setItem(AI_SIZE_KEY, S.aiSize); } catch (e) { /* 覚えられなくても動く */ } }
    fitAiPanel();
    var body = byId('aiBody');
    if (S.ai && S.ai.length && !byId('aiPanel').hidden) body.scrollTop = body.scrollHeight;
  }

  function openAi(on) {
    if (S.dead) on = false;
    var panel = byId('aiPanel'), fab = byId('aiFab');
    panel.hidden = !on;
    fab.hidden = !!on || !!S.dead;
    fab.setAttribute('aria-expanded', on ? 'true' : 'false');
    document.body.classList.toggle('ai-open', !!on);
    if (on) {
      fitAiPanel();
      renderAi();
      // スマホでは開いただけでキーボードを出さない（会話を読めるように）。PCは入力欄へ
      if (window.matchMedia && window.matchMedia('(min-width: 700px)').matches) byId('aiInput').focus();
    } else {
      stopMic();
      fab.focus();
    }
  }

  /**
   * キーボードが出たら、見えている高さ（visualViewport）に合わせて画面を縮め、入力欄と［送る］が隠れないようにする（小さい・大きいの両方）。
   * Android の Chrome は interactive-widget=resizes-content で画面ごと縮むので、ここでは何もしなくてよい
   */
  function fitAiPanel() {
    var p = byId('aiPanel');
    if (!p || p.hidden) return;
    var vv = window.visualViewport;
    var wide = window.matchMedia && window.matchMedia('(min-width: 700px)').matches;
    p.style.bottom = ''; p.style.height = ''; p.style.top = '';
    if (!vv || wide) return;
    var kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    if (kb < 60) return;   // キーボードが出ていない
    var room = Math.round(vv.height);
    p.style.top = 'auto';
    p.style.bottom = kb + 'px';
    // 大きい：見えている高さ全部。小さい：今の高さのまま、入りきらなければ見えている高さまで
    p.style.height = (S.aiSize === 'large' ? room : Math.min(p.getBoundingClientRect().height, room - 8)) + 'px';
  }

  // ---------------------------------------------------------------- 音声入力（v19〜）

  function speechApi() { return window.SpeechRecognition || window.webkitSpeechRecognition || null; }

  function setupMic() {
    var mic = byId('aiMic');
    if (!speechApi()) {
      mic.hidden = true;
      micStatus('このブラウザでは音声入力ボタンは使えません。キーボードのマイクで話して入力できます', 'note');
      return;
    }
    mic.hidden = false;
    mic.addEventListener('click', function () { if (S.mic) stopMic(); else startMic(); });
  }

  function micStatus(text, kind) {
    var el = byId('aiMicStatus');
    el.textContent = text || '';
    el.className = 'ai-mic-status' + (kind ? ' ' + kind : '');
    el.hidden = !text;
  }

  function startMic() {
    var Rec = speechApi();
    if (!Rec || S.aiBusy) return;
    var rec;
    try { rec = new Rec(); } catch (e) { micStatus('音声入力を始められませんでした', 'ng'); return; }
    var input = byId('aiInput');
    var base = input.value.trim();
    rec.lang = 'ja-JP';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    rec.onresult = function (e) {
      var text = '';
      for (var i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
      input.value = (base ? base + ' ' : '') + text.trim();   // 入力欄に入れるだけ。送らない
    };
    rec.onerror = function (e) {
      var err = e && e.error;
      S.micErr = err === 'not-allowed' || err === 'service-not-allowed'
        ? 'マイクが許可されていません。ブラウザ（iPhone は「設定」→ Safari →「マイク」）でこのページのマイクを許可してから、もう一度押してください'
        : err === 'no-speech' ? '声が聞き取れませんでした。もう一度マイクを押して話してください'
          : err === 'audio-capture' ? 'マイクが見つかりませんでした'
            : err === 'aborted' ? '' : '音声入力が使えませんでした（' + (err || '不明') + '）。キーボードのマイクでも話せます';
    };
    rec.onend = function () {
      if (S.mic !== rec) return;
      S.mic = null;
      renderMic();
      if (S.micErr) micStatus(S.micErr, 'ng');
      else micStatus(input.value.trim() ? '文字を確かめてから［送る］を押してください' : '', '');
    };
    S.micErr = '';
    S.mic = rec;
    renderMic();
    micStatus('聞いています…（もう一度押すと止まります）', 'on');
    try { rec.start(); } catch (e) { S.mic = null; renderMic(); micStatus('音声入力を始められませんでした', 'ng'); }
  }

  function stopMic() {
    var rec = S.mic;
    if (!rec) return;
    try { rec.stop(); } catch (e) { /* もう止まっている */ }
  }

  function renderMic() {
    var b = byId('aiMic');
    var on = !!S.mic;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.setAttribute('aria-label', on ? '音声入力を止める' : '音声で入力');
  }

  function askAi(text) {
    var q = String(text || '').trim();
    if (!q || S.aiBusy) return;
    stopMic();
    var history = S.ai.filter(function (t) { return t.a && !t.error; }).slice(-3).map(function (t) { return { q: t.q, a: t.a }; });
    var turn = { q: q, a: '', busy: true };
    S.ai.push(turn);
    S.aiBusy = true;
    byId('aiInput').value = '';
    renderAi();
    api('aiAsk', { question: q, history: history }, AI_TIMEOUT_MS).then(function (r) {
      turn.a = r.answer;
      S.aiUsage = r.used + ' / ' + r.limit + '回';
      if (r.suggested) loadAiSuggestions();
      if (r.proposal) {
        S.ai.forEach(function (t) { if (t.pstate === 'pending') t.pstate = 'old'; });
        turn.proposal = r.proposal;
        turn.pstate = 'pending';
      }
    }, function (e) {
      turn.error = true;
      turn.a = e.code === 'timeout' ? '時間がかかっています。もう一度送ってください（1件ずつ頼むと早くなります）'
        : e.code === 'forbidden' && S.family ? 'サーバー側（Apps Script）がまだ古い版のため、Haiku君を使えません' : e.message;
    }).then(function () {
      turn.busy = false;
      S.aiBusy = false;
      renderAi();
    });
  }

  /** 管理者：AIからの改善提案の一覧（「管理」タブを開いたとき・提案が増えたときに読み直す） */
  function loadAiSuggestions() {
    if (!S.me || !S.me.isAdmin) return;
    api('aiSuggestions').then(function (r) {
      S.aiSug = r;
      byId('aiSugStatus').textContent = '';
    }, function (e) {
      byId('aiSugStatus').textContent = '⚠ 改善提案を読み込めませんでした：' + e.message;
    }).then(renderAiSuggestions);
  }

  function renderAiSuggestions() {
    var box = byId('aiSugBox');
    box.hidden = !S.me.isAdmin;
    if (box.hidden) return;
    var r = S.aiSug || { unread: 0, items: [] };
    byId('aiSugUnread').textContent = r.unread ? '未読 ' + r.unread + '件' : '未読なし';
    byId('aiSugUnread').className = 'ai-sug-count' + (r.unread ? ' on' : '');
    byId('aiSugList').innerHTML = r.items.length ? r.items.map(function (x) {
      var unread = x.status === '未読';
      return '<li class="' + (unread ? 'unread' : 'read') + '"><div class="ai-sug-meta">' + esc(x.at.slice(5, 16)) + '　' + esc(x.name) + '　<span>' + esc(x.status) + '</span></div>' +
        '<div class="ai-sug-sum">' + esc(x.summary) + '</div>' + (x.reason ? '<div class="ai-sug-why">理由：' + esc(x.reason) + '</div>' : '') +
        (unread ? '<button type="button" class="mini" data-sug="' + esc(x.id) + '"' + (S.sugBusy ? ' disabled' : '') + '>確認済みにする</button>' : '') + '</li>';
    }).join('') : '<li class="read">まだありません</li>';
  }

  function applyProposal(turn, extra) {
    turn.pstate = 'saving';
    turn.perr = '';
    renderAi();
    api('aiApply', Object.assign({ proposalId: turn.proposal.id }, extra || {})).then(function (r) {
      turn.pstate = 'saved';
      turn.savedCount = (r.saved || []).length;
      if (r.kind === 'create') {
        // 予定の作成（v57〜・管理者）：作れた分・作れなかった分を出す。作れなかった分があれば、案は残っているので押し直せる
        turn.createRes = r;
        if (r.retry) turn.pstate = 'pending';   // 作る前に断った予定だけ残っている → ［残りを作る］（同じ状態で）
        if (S.month) loadEvents(S.month, true);
        (r.months || []).forEach(function (m) { if (m !== S.month && S.events && S.events[m]) loadEvents(m, true); });
        loadCalStatus();
      } else if (r.kind === 'rename') {
        // 予定名（v31〜・管理者）：予定の一覧と反映の状態を読み直す
        if (S.month) loadEvents(S.month, true);
        loadCalStatus();
      } else if (r.kind === 'calShare') {
        // カレンダーの共有（v29〜・家族）：結果を出し、共有の欄を描き直す
        turn.shareRes = r;
        if (S.calShare) { S.calShare.shares = r.shares || S.calShare.shares; S.calShare.msg = null; }
        renderCalShare();
      } else if (r.kind === 'answerOpen') {
        // 参加の受付（v26〜・管理者）：結果を出し、予定の一覧を読み直す
        turn.openRes = r;
        if (S.month) loadEvents(S.month, true);
      } else if (r.kind === 'assign') {
        // 担当（v25〜・管理者）：保存した予定だけカレンダーに反映済み。予定の一覧と反映の状態を読み直す
        turn.cal = r.calendar || {};
        if (S.month) loadEvents(S.month, true);
        loadCalStatus();
      } else if (r.kind === 'answer') {
        // 参加の回答：返ってきた「練習会など」で描き直す。同じ予定・選手の下書きは、保存した内容から作り直す
        setUpcoming(r.upcoming);
        (r.athleteIds || []).forEach(function (x) { if (S.ansDraft) delete S.ansDraft[r.eventKey + '|' + x]; });
        renderUpcoming();
        renderTabsBadge();
      } else {
        refreshBoot();   // 自分の画面の一覧・みんなの予定にも反映する
      }
    }, function (e) {
      // 予定の作成案（v57〜）：押したのに返事が届かなかった（通信・時間切れ・サーバーの途中のエラー）ときは、作れているかもしれない
      var sure = ['bad_request', 'forbidden', 'not_found', 'ai_expired', 'auth'].indexOf(e.code) >= 0;
      if (turn.proposal && turn.proposal.kind === 'create' && !sure) turn.createUnsure = true;
      turn.pstate = e.code === 'ai_expired' ? (turn.createUnsure ? 'unsure' : 'old') : 'pending';
      turn.perr = turn.createUnsure && e.code !== 'ai_expired'
        ? '返事が届きませんでした（' + e.message.replace(/。.*$/, '') + '）。予定が作られているかもしれないので、「計画」タブで確かめてください（もう一度押しても、作れた予定を2つにはしません）'
        : e.code === 'ai_expired' && turn.createUnsure ? '' : e.message;
    }).then(renderAi);
  }


  /**
   * 予定の作成案（v57〜・管理者）：種類・名前・会場・日付（曜日）・時刻か終日・担当（その日の○△×）・注意。
   * ボタンは［下書きで作る］［確定で作る］。確定のそばに今の動き（スタッフ・カレンダーに出る・練習会などは家族にも見え受付が始まる）を書く
   */
  function createProposalHtml(t, i) {
    var p = t.proposal;
    var body = p.items.map(function (x) {
      var dl = function (d) { return md(d.date) + '(' + d.weekday + ')'; };
      var range = dl(x.dates[0]) + (x.dates.length > 1 ? '〜' + dl(x.dates[x.dates.length - 1]) + '（' + x.dates.length + '日間）' : '');
      var asg = x.assignments.length ? x.assignments.map(function (a) {
        var days = a.availability.map(function (v) {
          var mark = v.status + (v.note ? '（' + v.note + '）' : '');
          return '<li class="' + (v.on ? 'on' : 'off') + (v.on && (v.status === '×' || v.status === '未入力') ? ' warn' : '') + '">' + esc(dl(v) + ' ' + (v.on ? '来る' : '来ない') + '　○△×：' + mark) + '</li>';
        }).join('');
        return '<div>' + esc(a.name + 'さん（' + a.roleLabel + '）') + '</div><ul class="ai-asg-days">' + days + '</ul>';
      }).join('') : '<div class="muted">担当：なし（あとで決める）</div>';
      return '<div class="ai-asg ai-create"><div class="ai-asg-head"><span class="badge type">' + esc(x.typeLabel) + '</span> <b>' + esc(x.name) + '</b>' + (x.nameGuessed ? ' <span class="muted">（仮の名前）</span>' : '') + '</div>' +
        '<div>' + esc(range) + '　' + esc(x.allDay ? '終日' : x.startTime + '〜' + x.endTime) + '</div>' +
        '<div>会場：' + (x.venue ? esc(x.venue) : '<span class="muted">なし</span>') + '</div>' + asg +
        x.warnings.map(function (w) { return '<p class="ai-prop-msg ng">⚠ ' + esc(w) + '</p>'; }).join('') + '</div>';
    }).join('');
    var opens = p.items.some(function (x) { return x.opensAnswers; });
    var res = t.createRes;
    // 作れた予定はシートの実際の状態（下書き／確定）で出す（v57〜 レビュー対応）
    var resHtml = res ? (res.created.length ? '<p class="ai-prop-msg ok">✓ 作りました（' + res.created.length + '件：' + esc(res.created.map(function (x) { return x.name + ' ' + md(x.startDate) + '・' + (x.status || '?'); }).join('、')) + '）</p>' : '') +
      res.failed.filter(function (x) { return !x.unknown; }).map(function (x) { return '<p class="ai-prop-msg ng">⚠ まだ作っていません：' + esc(x.name + ' ' + md(x.startDate) + '（' + x.error + '）') + '</p>'; }).join('') +
      res.failed.filter(function (x) { return x.unknown; }).map(function (x) { return '<p class="ai-prop-msg ng">⚠ ' + esc(x.name + ' ' + md(x.startDate) + '：' + x.error) + '</p>'; }).join('') +
      (res.failed.some(function (x) { return x.unknown; }) ? '<p class="ai-prop-msg ng">この作成案はもう使えません（二重に作らないため）。「計画」タブで確かめて、足りない予定はそこで作ってください</p>' : '') : '';
    var foot;
    if (t.pstate === 'pending' && res && res.retry) {
      foot = resHtml + '<div class="ai-prop-acts"><button type="button" class="primary" data-act="apply" data-status="' + esc(res.status) + '" data-i="' + i + '">残りを作る（' + esc(res.status) + '）</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>' +
        '<p class="hint">直してから押すと、まだ作っていない予定だけを「' + esc(res.status) + '」で作ります（作った予定は作り直しません）。</p>';
    } else if (t.pstate === 'pending') {
      foot = resHtml + '<div class="ai-prop-acts"><button type="button" class="secondary" data-act="apply" data-status="下書き" data-i="' + i + '">下書きで作る</button>' +
        '<button type="button" class="primary" data-act="apply" data-status="確定" data-i="' + i + '">確定で作る</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>' +
        '<p class="hint">下書き：管理者だけに見えます（「計画」タブで直して確定できます）。<br>確定：スタッフの画面とカレンダー（MIC 予定（アプリ）・自動反映）に出ます' + (opens ? '。練習会・合宿・大会は家族にも見え、参加の受付が始まります' : '') + '。</p>';
    } else if (t.pstate === 'saving') foot = '<p class="ai-prop-msg busy">作っています…</p>';
    else if (t.pstate === 'saved') foot = resHtml + '<p class="hint">「計画」「予定と担当」で確かめられます。</p>';
    else if (t.pstate === 'cancelled' && res) foot = resHtml + '<p class="ai-prop-msg">やめました（残りは作っていません）</p>';
    else if (t.pstate === 'unsure') foot = resHtml + '<p class="ai-prop-msg ng">⚠ この案はもう使えません。予定が作られているかもしれないので、「計画」タブで確かめてください（頼み直すと同じ予定が2つになることがあります）</p>';
    else if (t.pstate === 'cancelled') foot = '<p class="ai-prop-msg">やめました（作っていません）</p>';
    else foot = '<p class="ai-prop-msg">この案は使えません（作っていません）</p>';
    if (t.perr) foot += '<p class="ai-prop-msg ng">⚠ ' + esc(t.perr) + '</p>';
    return '<div class="ai-prop' + (t.pstate === 'pending' || t.pstate === 'saving' ? '' : ' done') + '">' +
      '<b>予定の作成案（' + p.items.length + '件）</b>' + (p.summary ? '<div class="muted">' + esc(p.summary) + '</div>' : '') + body + foot + '</div>';
  }

  /** 担当の変更案（v25〜・管理者）：予定・スタッフ・役割・来る日・その人の○△×・注意 */
  function assignProposalHtml(t, i) {
    var p = t.proposal;
    var body = p.changes.map(function (c) {
      var range = md(c.dates[0]) + (c.dates.length > 1 ? '〜' + md(c.dates[c.dates.length - 1]) : '');
      var days = c.availability.map(function (a) {
        var mark = a.status + (a.note ? '（' + a.note + '）' : '');
        return '<li class="' + (a.on ? 'on' : 'off') + (a.on && (a.status === '×' || a.status === '未入力') ? ' warn' : '') + '">' +
          esc(md(a.date) + '(' + a.weekday + ') ' + (c.op === 'remove' ? '' : a.on ? '来る' : '来ない') + '　○△×：' + mark) + '</li>';
      }).join('');
      return '<div class="ai-asg"><div class="ai-asg-head"><b>' + esc(c.title) + '</b> <span class="muted">' + esc(range + '・' + c.type) + '</span></div>' +
        '<div>' + esc(c.name + 'さん：' + c.opLabel) + '</div><ul class="ai-asg-days">' + days + '</ul>' +
        c.warnings.map(function (w) { return '<p class="ai-prop-msg ng">⚠ ' + esc(w) + '</p>'; }).join('') + '</div>';
    }).join('');
    var foot;
    if (t.pstate === 'pending') {
      foot = '<div class="ai-prop-acts"><button type="button" class="primary" data-act="apply" data-i="' + i + '">反映</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>' +
        '<p class="hint">［反映］で担当を保存し、この予定だけを「MIC 予定（アプリ）」に反映します。</p>';
    } else if (t.pstate === 'saving') foot = '<p class="ai-prop-msg busy">保存・反映中…</p>';
    else if (t.pstate === 'saved') {
      var c = t.cal || {};
      foot = '<p class="ai-prop-msg ok">✓ 担当を保存しました（' + t.savedCount + '件）</p>' +
        (c.error ? '<p class="ai-prop-msg ng">⚠ ' + esc(c.error) + '</p>'
          : '<p class="ai-prop-msg ok">✓ カレンダーに反映しました（作成' + (c.created || 0) + '・更新' + (c.updated || 0) + (c.unchanged ? '・変更なし' + c.unchanged : '') + (c.skipped ? '・反映しない種類' + c.skipped : '') + (c.failed ? '・失敗' + c.failed : '') + '）</p>');
    }
    else if (t.pstate === 'cancelled') foot = '<p class="ai-prop-msg">やめました（保存していません）</p>';
    else foot = '<p class="ai-prop-msg">この案は使えません（保存していません）</p>';
    if (t.perr) foot += '<p class="ai-prop-msg ng">⚠ ' + esc(t.perr) + '</p>';
    return '<div class="ai-prop' + (t.pstate === 'pending' || t.pstate === 'saving' ? '' : ' done') + '">' +
      '<b>担当の変更案（' + p.changes.length + '件）</b>' + (p.summary ? '<div class="muted">' + esc(p.summary) + '</div>' : '') + body + foot + '</div>';
  }

  var KNOWN_PROPOSALS = ['avail', 'athAvail', 'answer', 'assign', 'answerOpen', 'calShare', 'rename', 'create'];

  /** 予定名の変更案（v31〜・管理者）：前 → 後 */
  function renameProposalHtml(t, i) {
    var p = t.proposal;
    var d = p.dates || [];
    var foot;
    if (t.pstate === 'pending') {
      foot = '<div class="ai-prop-acts"><button type="button" class="primary" data-act="apply" data-i="' + i + '">反映</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>' +
        '<p class="hint">［反映］で予定名を保存します。カレンダーを読み直しても、アプリで直した名前を出します。</p>';
    } else if (t.pstate === 'saving') foot = '<p class="ai-prop-msg busy">保存中…</p>';
    else if (t.pstate === 'saved') foot = '<p class="ai-prop-msg ok">✓ 予定名を「' + esc(p.name) + '」にしました</p>';
    else if (t.pstate === 'cancelled') foot = '<p class="ai-prop-msg">やめました（保存していません）</p>';
    else foot = '<p class="ai-prop-msg">この案は使えません（保存していません）</p>';
    if (t.perr) foot += '<p class="ai-prop-msg ng">⚠ ' + esc(t.perr) + '</p>';
    return '<div class="ai-prop' + (t.pstate === 'pending' || t.pstate === 'saving' ? '' : ' done') + '">' +
      '<b>予定名の変更案</b>' + (p.summary ? '<div class="muted">' + esc(p.summary) + '</div>' : '') +
      '<div class="muted">' + esc((d.length ? md(d[0]) + (d.length > 1 ? '〜' + md(d[d.length - 1]) : '') + '・' : '') + (p.type || '')) + '</div>' +
      '<div>前：' + esc(p.title) + '</div><div>後：<b>' + esc(p.name) + '</b></div>' + foot + '</div>';
  }

  /** カレンダーの共有の変更案（v29〜・家族）：どのアドレスに、閲覧のみで共有する／外す */
  function calShareProposalHtml(t, i) {
    var p = t.proposal;
    var add = p.action !== 'remove';
    var foot;
    if (t.pstate === 'pending') {
      foot = '<div class="ai-prop-acts"><button type="button" class="primary" data-act="apply" data-i="' + i + '">反映</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>' +
        '<p class="hint">［反映］を押すと、すぐに' + (add ? '共有します（閲覧のみ）' : '共有を外します') + '。</p>';
    } else if (t.pstate === 'saving') foot = '<p class="ai-prop-msg busy">' + (add ? '共有中…' : '解除中…') + '</p>';
    else if (t.pstate === 'saved') {
      var r = t.shareRes || {};
      foot = '<p class="ai-prop-msg ok">✓ ' + (add ? '共有しました（閲覧のみ）。Googleカレンダーからのお知らせメールを確かめてください' : '共有を外しました') + '</p>' +
        (r.note && !/^共有を外しました$/.test(r.note) ? '<p class="ai-prop-msg">' + esc(r.note) + '</p>' : '');
    }
    else if (t.pstate === 'cancelled') foot = '<p class="ai-prop-msg">やめました（変えていません）</p>';
    else foot = '<p class="ai-prop-msg">この案は使えません（変えていません）</p>';
    if (t.perr) foot += '<p class="ai-prop-msg ng">⚠ ' + esc(t.perr) + '</p>';
    return '<div class="ai-prop' + (t.pstate === 'pending' || t.pstate === 'saving' ? '' : ' done') + '">' +
      '<b>カレンダーの共有の変更案</b>' +
      '<div>' + esc(p.calendar || 'MIC 予定（アプリ）') + ' を <b>' + esc(p.email) + '</b> ' + (add ? 'に共有する（閲覧のみ）' : 'から外す') + '</div>' + foot + '</div>';
  }

  /** 変更案の表示。知らない種類・形の違う案は、反映ボタンを出さずに「再読み込みして」とだけ出す（v25.1〜。止まらないように） */
  function proposalHtml(t, i) {
    var p = t.proposal;
    var unknown = '<div class="ai-prop done"><b>変更案</b><p class="ai-prop-msg">この案はこの画面では表示できません。画面を再読み込みして、もう一度頼んでください（保存していません）。</p></div>';
    if (!p || (p.kind && KNOWN_PROPOSALS.indexOf(p.kind) < 0)) return unknown;
    try { return proposalHtmlKnown(t, i); }
    catch (e) { return unknown; }
  }

  /** 参加の受付の変更案（v26〜・管理者）：始める／止める予定の名前と件数 */
  function answerOpenProposalHtml(t, i) {
    var p = t.proposal;
    var verb = p.open ? '受付を始める' : '受付を止める';
    var rows = p.items.map(function (x) {
      var d = x.dates;
      return '<li>' + esc(md(d[0]) + (d.length > 1 ? '〜' + md(d[d.length - 1]) : '') + ' ' + x.title) + ' <span class="muted">' + esc(x.type) + '</span></li>';
    }).join('');
    var foot;
    if (t.pstate === 'pending') {
      foot = '<div class="ai-prop-acts"><button type="button" class="primary" data-act="apply" data-i="' + i + '">反映</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>';
    } else if (t.pstate === 'saving') foot = '<p class="ai-prop-msg busy">保存中…</p>';
    else if (t.pstate === 'saved') {
      var r = t.openRes || { saved: [], skipped: [] };
      foot = '<p class="ai-prop-msg ok">✓ ' + r.saved.length + '件の' + (p.open ? '受付を始めました' : '受付を止めました') + '</p>' +
        (r.skipped && r.skipped.length ? '<p class="ai-prop-msg">変えなかった予定：' + esc(r.skipped.map(function (x) { return (x.title || '（不明）') + '（' + x.reason + '）'; }).join('、')) + '</p>' : '');
    }
    else if (t.pstate === 'cancelled') foot = '<p class="ai-prop-msg">やめました（保存していません）</p>';
    else foot = '<p class="ai-prop-msg">この案は使えません（保存していません）</p>';
    if (t.perr) foot += '<p class="ai-prop-msg ng">⚠ ' + esc(t.perr) + '</p>';
    var skip = p.skipped && p.skipped.length ? '<p class="ai-prop-msg">対象外：' + esc(p.skipped.map(function (x) { return x.title + '（' + x.reason + '）'; }).join('、')) + '</p>' : '';
    return '<div class="ai-prop' + (t.pstate === 'pending' || t.pstate === 'saving' ? '' : ' done') + '">' +
      '<b>参加の' + verb + '変更案（' + p.items.length + '件）</b>' + (p.summary ? '<div class="muted">' + esc(p.summary) + '</div>' : '') +
      '<ul class="ai-asg-days">' + rows + '</ul>' + skip + foot + '</div>';
  }

  function proposalHtmlKnown(t, i) {
    var p = t.proposal;
    if (p.kind === 'answerOpen') return answerOpenProposalHtml(t, i);
    if (p.kind === 'calShare') return calShareProposalHtml(t, i);
    if (p.kind === 'rename') return renameProposalHtml(t, i);
    if (p.kind === 'assign') return assignProposalHtml(t, i);
    if (p.kind === 'create') return createProposalHtml(t, i);
    var answer = p.kind === 'answer';
    var rows = p.days.map(function (d) {
      var md = (+d.date.slice(5, 7)) + '/' + (+d.date.slice(8, 10)) + '(' + d.weekday + ')';
      // 今の内容：スタッフの案は { status, note }、家族の案は文字（兄弟なら「太郎：○／花子：未入力」）
      var before = typeof d.before === 'string' ? d.before : d.before ? d.before.status + (d.before.note ? ' ' + d.before.note : '') : '未入力';
      return '<tr><td>' + esc(md) + '</td><td class="muted">' + esc(before) + '</td><td class="to">' + esc(d.status || '未入力に戻す') + '</td><td>' + esc(d.note) + '</td></tr>';
    }).join('');
    var foot;
    if (t.pstate === 'pending') {
      foot = '<div class="ai-prop-acts"><button type="button" class="primary" data-act="apply" data-i="' + i + '">反映</button>' +
        '<button type="button" class="link-btn" data-act="cancel" data-i="' + i + '">やめる</button></div>';
    } else if (t.pstate === 'saving') foot = '<p class="ai-prop-msg busy">保存中…</p>';
    else if (t.pstate === 'saved') foot = '<p class="ai-prop-msg ok">✓ 保存しました（' + (answer ? '参加の回答' : t.savedCount + '日') + '）</p>';
    else if (t.pstate === 'cancelled') foot = '<p class="ai-prop-msg">やめました（保存していません）</p>';
    else foot = '<p class="ai-prop-msg">この案は使えません（保存していません）</p>';
    if (t.perr) foot += '<p class="ai-prop-msg ng">⚠ ' + esc(t.perr) + '</p>';
    var head = answer ? '参加の回答の変更案：' + esc(p.title) + '（' + esc(p.name) + 'さん）'
      : '変更案：' + esc(p.name) + 'さん（' + p.days.length + '日）';
    return '<div class="ai-prop' + (t.pstate === 'pending' || t.pstate === 'saving' ? '' : ' done') + '">' +
      '<b>' + head + '</b>' + (p.summary ? '<div class="muted">' + esc(p.summary) + '</div>' : '') +
      '<table><thead><tr><th>日付</th><th>今</th><th>変更後</th><th>備考</th></tr></thead><tbody>' + rows + '</tbody></table>' + foot + '</div>';
  }

  function renderAi() {
    if (!S.me || !S.ai) return;
    byId('aiLog').innerHTML = S.ai.map(function (t, i) {
      return '<div class="ai-q">' + esc(t.q) + '</div><div class="ai-from">Haiku君</div>' +   // 返事の差出人
        (t.busy ? '<div class="ai-a busy">考え中…（10〜30秒ほどかかります）</div>'
          : '<div class="ai-a' + (t.error ? ' ng' : '') + '">' + (t.error ? '⚠ ' : '') + esc(t.a) + '</div>') +
        (t.proposal ? proposalHtml(t, i) : '');
    }).join('');
    byId('aiSend').disabled = !!S.aiBusy;
    byId('aiExamples').querySelectorAll('.chip').forEach(function (b) { b.disabled = !!S.aiBusy; });
    byId('aiExamples').hidden = S.ai.length > 0;   // 会話が始まったら例は隠す（会話を消すとまた出る）
    byId('aiClear').hidden = !S.ai.length;
    byId('aiUsage').textContent = S.aiUsage ? '今日の利用：' + S.aiUsage : '';
    var body = byId('aiBody');
    if (S.ai.length && !byId('aiPanel').hidden) body.scrollTop = body.scrollHeight;
  }

  // ================================================================ 描画まとめ

  function renderMonthLabels() {
    var months = monthsOf(S.period);
    var i = months.indexOf(S.month);
    document.querySelectorAll('.month-nav').forEach(function (nav) {
      nav.querySelector('.month-label').textContent = S.month.slice(0, 4) + '年' + (+S.month.slice(5, 7)) + '月';
      nav.querySelector('.prev').disabled = i <= 0;
      nav.querySelector('.next').disabled = i >= months.length - 1;
    });
  }

  function renderSaveState() {
    var el = byId('saveState');
    var n = pendingCount();
    var text = '', cls = 'save-state';
    if (S.inflight) { text = '保存中…'; cls += ' busy'; }
    else if (S.error && n) { text = '⚠ 保存できていない日が ' + n + '日 あります'; cls += ' ng'; }
    else if (n) { text = '保存待ち…'; cls += ' busy'; }
    else if (S.lastSaved) { text = '✓ 保存しました ' + pad(S.lastSaved.getHours()) + ':' + pad(S.lastSaved.getMinutes()); cls += ' ok'; }
    el.textContent = text;
    el.className = cls;
    var banner = byId('errorBanner');
    banner.hidden = !(S.error && n && !S.inflight);
    if (!banner.hidden) byId('errorText').textContent = '保存できませんでした：' + S.error;
  }

  /**
   * アプリの名前（v15〜）：家族URLは「MIC 予定」、スタッフ・管理者URLは「MIC スタッフ予定」。
   * URLの種類が分かるまで（読み込み中・使えないURL）は中立の「MIC 予定」のまま（index.html の初期値）
   */
  var APP_NAME_NEUTRAL = 'MIC 予定';
  function applyAppName() {
    var name = !S.me || S.dead ? APP_NAME_NEUTRAL : S.family ? 'MIC 予定' : 'MIC スタッフ予定';
    byId('appTitle').textContent = name;
    if (document.title !== name) document.title = name;
    var m = document.querySelector('meta[name="apple-mobile-web-app-title"]');
    if (m) m.setAttribute('content', name);
  }

  function renderAll() {
    applyAppName();
    if (!S.me || !S.uiReady || S.dead) return;
    document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === S.tab); });
    tabsScrollToActive();   // タブが横にはみ出すとき、選んだタブを見える位置に（v32〜）
    ['mine', 'all', 'cal', 'plan', 'events', 'talk', 'roles', 'staff'].forEach(function (t) { byId('tab-' + t).hidden = S.tab !== t; });
    renderMonthLabels();
    renderMine();
    renderGrid();
    renderEvents();
    renderPlan();
    renderRolesTable();
    renderTalk();
    renderCalTab();
    renderCalBack();
    renderSaveState();
    renderAsOf();
  }

  // ================================================================ 小物

  function byId(id) { return document.getElementById(id); }
  function show(id) { byId(id).hidden = false; }
  function hide(id) { byId(id).hidden = true; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // デモ（apiUrl が空）のときだけ demo.js を読む。本番では読み込まない
  if (DEMO && !window.MicDemo) {
    var ds = document.createElement('script');
    ds.src = 'demo.js';
    ds.onload = start;
    ds.onerror = function () { fatal('デモ用のファイルを読めませんでした'); };
    document.head.appendChild(ds);
  } else {
    start();
  }
})();
