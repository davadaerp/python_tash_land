(() => {
  'use strict';

  const BOX_ID = 'nsa-trend-box';
  const DEFAULT_MONTHS = 1;
  let months = DEFAULT_MONTHS;
  let runId = 0;
  let queue = Promise.resolve();
  let lastCode = null;
  let periodNote = '';
  const VERSION = '1.5.3';
  // 네이버가 CSS 클래스 앞부분(TraderTrend_ → _8X2iFG_ 처럼 해시)을 바꿔도 되도록
  // 뒤쪽 고정 이름(trader-trend-header)만으로 찾고, 그래도 없으면 제목 글자로 찾는다.
  function getHeader() {
    const h = document.querySelector('[class*="trader-trend-header"]');
    if (h) return h;
    const t = [...document.querySelectorAll('h3')].find((e) => e.textContent.trim() === '투자자별 매매 동향');
    if (!t) return null;
    const box = t.closest('[class*="subtitle-container"]');
    return (box && box.parentElement) || t.parentElement;
  }
  const RUN_TIMEOUT = 60000;          // 조회가 이 시간(ms)을 넘기면 강제 종료하고 원인 표시
  let state = '대기';                 // 대기 / 실행중 / 완료 / 실패 / 시간초과
  let lastStep = '';
  let busyOwner = 0;
  let panelClosed = false;

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isTarget = () => /^\/domestic\/stock\/[^/]+\/tradingTrend/.test(location.pathname);
  const stockCode = () => (location.pathname.match(/\/stock\/([^/]+)/) || [])[1] || '';

  /* ---------- 진행 기록(진단용) ---------- */
  const trace = [];
  const log = (...a) => {
    const line = new Date().toTimeString().slice(0, 8) + ' ' + a.join(' ');
    trace.push(line);
    if (trace.length > 80) trace.shift();
    console.log('[NSA]', ...a);
    renderDebug();
  };

  async function waitFor(fn, timeout = 5000, interval = 80) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { const v = fn(); if (v) return v; } catch (e) {}
      await sleep(interval);
    }
    return null;
  }

  /* ---------- 테이블 읽기 ---------- */
  // 일별 시세 표(날짜·외국인·기관·개인·종가·거래량)만 선택.
  // 차트용 접근성 표 등 다른 표는 제외한다.
  function tableHeads(t) {
    return [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim());
  }
  function isDailyTable(t) {
    const heads = tableHeads(t).join(' ');
    if (heads.includes('외국인') && heads.includes('기관') && heads.includes('개인') &&
        (heads.includes('종가') || heads.includes('거래량'))) return true;
    // 헤더 인식 실패 대비: 본문 행이 5열 이상이고 첫 칸이 날짜 형식인 표
    const tr = [...t.querySelectorAll('tbody tr')].find((r) => r.querySelectorAll('td').length >= 5);
    return !!(tr && parseDate(tr.querySelector('td').textContent));
  }
  let tableCache = null;
  function getTable() {
    if (tableCache && tableCache.isConnected) return tableCache;
    const tables = [...document.querySelectorAll('table')];
    tableCache = tables.find(isDailyTable) || null;
    return tableCache;
  }

  function columnIndexes(table) {
    const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    const find = (pred, fb) => { const i = heads.findIndex(pred); return i >= 0 ? i : fb; };
    return {
      heads,
      date: find((h) => h.includes('날짜'), 0),
      f: find((h) => h.startsWith('외국인'), 1),
      i: find((h) => h.startsWith('기관'), 3),
      p: find((h) => h.startsWith('개인'), 4),
    };
  }

  function parseNum(td) {
    if (!td) return 0;
    const text = (td.textContent || '').replace(/\s/g, '');
    const m = text.match(/([+-])?([\d,]+)/);
    if (!m) return 0;
    const n = parseInt(m[2].replace(/,/g, ''), 10);
    return m[1] === '-' ? -n : n;
  }

  // "26. 10. 21." → 2026-10-21 (엄격한 검증)
  function parseDate(text) {
    const m = (text || '').match(/(\d{4}|\d{2})\.\s*(\d{1,2})\.\s*(\d{1,2})/);
    if (!m) return null;
    const y = m[1].length === 2 ? 2000 + +m[1] : +m[1], mo = +m[2], d = +m[3];
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return dt;
  }

  function readRows() {
    const table = getTable();
    if (!table) return [];
    const ix = columnIndexes(table);
    const rows = [];
    table.querySelectorAll('tbody tr').forEach((tr) => {
      const td = tr.querySelectorAll('td');
      if (td.length < 5) return;
      const date = parseDate(td[ix.date] && td[ix.date].textContent);
      if (!date) return;
      rows.push({
        date,
        key: td[ix.date].textContent.trim(),
        f: parseNum(td[ix.f]), i: parseNum(td[ix.i]), p: parseNum(td[ix.p]),
      });
    });
    return rows;
  }

  /* ---------- 페이지네이션 ---------- */
  const pageLinks = () =>
    [...document.querySelectorAll('[class*="pagination"] [class*="page-link"]')];
  const activeIdx = () => pageLinks().findIndex((b) => b.getAttribute('aria-current') === 'page');
  const sig = () => {
    const r = readRows();
    const a = pageLinks()[activeIdx()];
    return (a ? a.textContent : '') + '|' + (r[0] ? r[0].key : '') + '|' + (r.length ? r[r.length - 1].key : '');
  };

  async function settle() {
    let prev = sig();
    for (let i = 0; i < 10; i++) {
      await sleep(120);
      const cur = sig();
      if (cur === prev) return;
      prev = cur;
    }
  }

  async function clickAndWait(el) {
    const before = sig();
    el.click();
    const ok = await waitFor(() => sig() !== before, 4000, 150);
    if (ok) await settle();
    return !!ok;
  }

  async function goFirstPage() {
    for (let n = 0; n < 12; n++) {
      const links = pageLinks();
      const idx = activeIdx();
      if (idx >= 0 && links[idx].textContent.trim() === '1') return;
      const one = links.find((b) => b.textContent.trim() === '1');
      if (one) { await clickAndWait(one); continue; }
      const prev = [...document.querySelectorAll('button[class*="prev-button"]')].find((b) => !b.disabled);
      if (!prev) return;
      await clickAndWait(prev);
    }
  }

  async function goNextPage() {
    const links = pageLinks();
    const idx = activeIdx();
    if (idx >= 0 && links[idx + 1]) return clickAndWait(links[idx + 1]);
    const nexts = [...document.querySelectorAll('button[class*="next-button"]')].filter((b) => !b.disabled);
    for (const b of nexts) {
      if (await clickAndWait(b)) return true;
    }
    return false;
  }

  /* ---------- 진단 ---------- */
  function diagnose() {
    const table = getTable();
    const container = document.querySelector('[class*="trader-trend-container"]');
    const info = {
      시각: new Date().toLocaleString('ko-KR'),
      경로: location.pathname,
      선택개월: months,
      사이트기간: (periodBtn() || {}).textContent || '(기간 버튼 없음)',
      표_존재: !!table,
      표_헤더: table ? columnIndexes(table).heads : [],
      tbody_행수: table ? table.querySelectorAll('tbody tr').length : 0,
      날짜인식_행수: readRows().length,
      첫행_텍스트: table && table.querySelector('tbody tr')
        ? table.querySelector('tbody tr').textContent.trim().slice(0, 120) : '',
      페이지버튼수: pageLinks().length,
      현재페이지: (pageLinks()[activeIdx()] || {}).textContent || '(없음)',
      로딩표시: !!document.querySelector('[class*="oading"],[class*="keleton"],[class*="pinner"]'),
      영역_텍스트: container ? container.textContent.replace(/\s+/g, ' ').slice(0, 200) : '(컨테이너 없음)',
      후보_표: [...document.querySelectorAll('table')].map((t, i) => ({
        번호: i,
        선택됨: t === table,
        헤더: tableHeads(t).slice(0, 8),
        tbody_행수: t.querySelectorAll('tbody tr').length,
        첫행: (t.querySelector('tbody tr') || { textContent: '' }).textContent.trim().slice(0, 40),
      })),
      기간변경_메모: periodNote || '(없음)',
      진행기록: trace.slice(-25),
    };
    let code, message;
    if (!info.표_존재) {
      code = 'NO_TABLE';
      message = '표(table)를 찾지 못했습니다. 화면이 아직 로딩 중이거나 네이버 화면 구조가 바뀌었을 수 있습니다.';
    } else if (info.tbody_행수 === 0) {
      if (info.로딩표시) {
        code = 'LOADING';
        message = '표는 있으나 데이터 행이 0건이고 로딩 표시가 보입니다. 서버 응답이 늦는 것일 수 있습니다.';
      } else {
        code = 'NO_DATA';
        message = '표는 있으나 데이터 행이 0건입니다. 해당 기간에 데이터가 없거나 서버가 데이터를 내려주지 않은 상태입니다.';
      }
    } else if (info.날짜인식_행수 === 0) {
      code = 'PARSE_FAIL';
      message = `행 ${info.tbody_행수}건은 있으나 날짜 형식을 인식하지 못했습니다(첫 행: ${info.첫행_텍스트}).`;
    } else {
      code = 'UNKNOWN';
      message = '원인을 특정하지 못했습니다. 진단 상세를 확인하세요.';
    }
    info.원인코드 = code;
    info.원인 = message;
    console.warn('[NSA] 진단', info);
    return { code, message, info };
  }

  // 표에 데이터가 나타날 때까지 대기. 실패하면 진단 정보와 함께 예외
  async function ensureRows(stage, timeout = 10000) {
    if (await waitFor(() => readRows().length > 0, timeout)) return;
    // 한 번 더: 1페이지 버튼을 눌러 새로고침 유도
    const one = pageLinks().find((b) => b.textContent.trim() === '1');
    if (one) { log(`${stage}: 표 비어 있음 → 1페이지 재클릭`); one.click(); }
    if (await waitFor(() => readRows().length > 0, 6000)) return;
    const d = diagnose();
    const err = new Error(`[${stage}] ${d.message}`);
    err.diag = d;
    throw err;
  }

  /* ---------- 사이트 기간(1개월 등) 셀렉트 제어 ---------- */
  function periodBtn() {
    return document.querySelector('button[data-nlogs="ttr.trdsortt"]') ||
      [...document.querySelectorAll('[class*="trader-trend-toolbar"] button[aria-haspopup="listbox"]')]
        .find((b) => /(개월|년)/.test(b.textContent));
  }

  const toMonths = (t) => {
    const m = (t || '').trim().match(/^(\d+)\s*(개월|년)$/);
    return m ? +m[1] * (m[2] === '년' ? 12 : 1) : null;
  };

  async function listOptions(btn) {
    btn.click();
    await sleep(300);
    let els = [...document.querySelectorAll('[role="option"]')];
    if (!els.length) {
      els = [...document.querySelectorAll('li,button,div,span')].filter(
        (e) => !btn.contains(e) && e !== btn && e.children.length === 0 &&
               toMonths(e.textContent) !== null &&
               !e.closest('table,[class*="pagination"],[hidden],[aria-hidden="true"]')
      );
    }
    const seen = new Set();
    const opts = [];
    els.forEach((el) => {
      const label = el.textContent.trim();
      const m = toMonths(label);
      if (m !== null && !seen.has(label)) { seen.add(label); opts.push({ el, label, months: m }); }
    });
    log('기간 옵션:', opts.map((o) => o.label).join(',') || '(없음)');
    return opts;
  }

  function closeDropdown(btn) {
    if (btn && btn.getAttribute('aria-expanded') === 'true') btn.click();
  }

  async function changePeriod(pick) {
    const btn = periodBtn();
    if (!btn) { periodNote = '기간 선택 버튼을 찾지 못함'; log(periodNote); return false; }
    const cur = btn.textContent.trim();
    const opts = await listOptions(btn);
    if (!opts.length) periodNote = '기간 옵션 목록을 찾지 못함';
    const target = pick(opts);
    if (!target || target.label === cur) {
      if (!target && opts.length) periodNote = '더 긴 기간 옵션이 없음';
      closeDropdown(btn);
      return false;
    }
    log(`사이트 기간 변경: ${cur} → ${target.label}`);
    const before = sig();
    target.el.click();
    await waitFor(() => periodBtn() && periodBtn().textContent.trim() === target.label, 3000);
    await waitFor(() => sig() !== before, 3000);
    await sleep(400);
    closeDropdown(periodBtn());
    await ensureRows(`기간변경(${target.label})`);   // 새 기간의 표가 나타날 때까지 대기
    return true;
  }

  /* ---------- 수집 ---------- */
  const md = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;

  async function collectOnce(start, latest, myRun) {
    const map = new Map();
    let reached = false;
    let pageNo = 1;
    for (let guard = 0; guard < 40; guard++) {
      if (myRun !== runId) return null;
      let rows = readRows();
      if (!rows.length) {
        await ensureRows(`${pageNo}페이지 읽기`);
        rows = readRows();
      }
      const maxD = rows.reduce((a, r) => (r.date > a ? r.date : a), rows[0].date);
      const minD = rows.reduce((a, r) => (r.date < a ? r.date : a), rows[0].date);
      log(`page ${pageNo}: ${md(maxD)} ~ ${md(minD)} (시작일 ${md(start)})`);

      let added = 0;
      rows.forEach((r) => {
        if (r.date >= start && r.date <= latest) {
          if (!map.has(r.key)) added++;
          map.set(r.key, r);
        }
      });
      setStatus(`조회중… ${pageNo}페이지 (${md(maxD)}~${md(minD)})`);

      if (minD < start) { reached = true; break; }
      const moved = await goNextPage();
      if (!moved) { log(`page ${pageNo}: 다음 페이지 없음`); break; }
      pageNo++;
      const next = readRows();
      if (next.length && next.every((r) => map.has(r.key)) && added === 0) { log('같은 페이지 반복 → 중단'); break; }
    }
    return { map, reached };
  }

  async function collect(need, myRun) {
    periodNote = '';
    await ensureRows('초기 로딩', 12000);
    const btn0 = periodBtn();
    const origLabel = btn0 ? btn0.textContent.trim() : null;

    await goFirstPage();
    await ensureRows('1페이지 이동');
    const first = readRows();
    const latest = first.reduce((a, r) => (r.date > a ? r.date : a), first[0].date);
    const start = new Date(latest.getFullYear(), latest.getMonth() - (need - 1), 1);
    log(`기준일 ${md(latest)}, ${need}개월 → ${md(start)} ~ ${md(latest)} (사이트 기간 ${origLabel})`);

    let changed = false;
    try {
      let res = await collectOnce(start, latest, myRun);
      if (!res) return null;

      if (!res.reached) {
        const curM = toMonths(origLabel) || 0;
        changed = await changePeriod((opts) => {
          const bigger = opts.filter((o) => o.months > curM && o.months >= need).sort((a, b) => a.months - b.months);
          return bigger[0] || opts.filter((o) => o.months > curM).sort((a, b) => b.months - a.months)[0];
        });
        if (changed) {
          await goFirstPage();
          await ensureRows('기간변경 후 1페이지');
          res = await collectOnce(start, latest, myRun);
          if (!res) return null;
        }
      }
      return { list: [...res.map.values()], reached: res.reached, start, latest };
    } finally {
      // 정리 단계 오류가 본 결과를 가리지 않도록 보호
      try {
        await goFirstPage();
        if (changed && origLabel) {
          await changePeriod((opts) => opts.find((o) => o.label === origLabel));
        }
      } catch (e) {
        log('정리(원래 기간 복원) 중 오류:', e.message);
      }
    }
  }

  /* ---------- 집계/표시 ---------- */
  const fmt = (n) => n.toLocaleString('ko-KR');

  function summarize(list, k) {
    let buy = 0, sell = 0, sum = 0;
    list.forEach((r) => { const v = r[k]; sum += v; if (v > 0) buy++; else if (v < 0) sell++; });
    return { buy, sell, net: buy - sell, sum };
  }

  function chip(name, s) {
    const dayWord = s.net > 0 ? '순매수' : s.net < 0 ? '순매도' : '순매매';
    const cls = s.sum > 0 ? 'nsa-up' : s.sum < 0 ? 'nsa-down' : '';
    return `<span class="nsa-chip"><b>${name}</b>(매수 ${s.buy}일/매도 ${s.sell}일, ` +
      `${dayWord} <span class="${cls}">${s.net}일, ${fmt(s.sum)}주</span>)</span>`;
  }

  function setStatus(t) { lastStep = t; const e = $('nsa-status'); if (e) e.textContent = t; }
  function setStatusHtml(h) { const e = $('nsa-status'); if (e) e.innerHTML = h; }

  function showDiag(d) {
    const btn = $('nsa-diag-btn'), pre = $('nsa-diag');
    if (!btn || !pre) return;
    pre.textContent = JSON.stringify(d.info, null, 2);
    btn.hidden = false;
    pre.hidden = true;
  }
  function hideDiag() {
    const btn = $('nsa-diag-btn'), pre = $('nsa-diag');
    if (btn) btn.hidden = true;
    if (pre) pre.hidden = true;
  }

  async function doRun(myRun) {
    if (myRun !== runId) return;
    busyOwner = myRun;
    state = '실행중';
    const spin = $('nsa-spin');
    if (spin) spin.hidden = false;                 // 처리중 스피너 표시
    const sel = $('nsa-months');
    if (sel) sel.disabled = true;
    const summary = $('nsa-summary');
    if (summary) summary.innerHTML = '';
    hideDiag();
    setStatus('조회중…');
    log(`조회 시작: ${months}개월`);
    let tmr;
    try {
      const res = await Promise.race([
        collect(months, myRun),
        new Promise((_, rej) => {
          tmr = setTimeout(() => {
            runId++;                                // 진행 중인 수집 작업 중단 신호
            const d = diagnose();
            const err = new Error(`시간 초과(${RUN_TIMEOUT / 1000}초): ${d.message}`);
            err.diag = d; err.timeout = true;
            rej(err);
          }, RUN_TIMEOUT);
        }),
      ]);
      clearTimeout(tmr);
      if (res && myRun === runId) {
        const { list, reached, latest } = res;
        if (!list.length) {
          const d = diagnose();
          d.message = '조회 기간 내 일자 데이터가 0건입니다(표는 있으나 범위에 해당하는 일자가 없음).';
          setStatus('조회 결과 없음: ' + d.message);
          showDiag(d);
          state = '실패';
        } else {
          const oldest = list.reduce((a, r) => (r.date < a ? r.date : a), list[0].date);
          const s = $('nsa-summary');
          if (s) {
            s.innerHTML = chip('외국인', summarize(list, 'f')) +
                          chip('기관', summarize(list, 'i')) +
                          chip('개인', summarize(list, 'p'));
          }
          setStatusHtml(`<b class="nsa-range">${md(oldest)} ~ ${md(latest)}</b> · ${list.length}거래일` +
                        (reached ? '' : ` (사이트 제공 범위까지${periodNote ? ' · ' + periodNote : ''})`));
          state = '완료';
          log(`조회 완료: ${list.length}거래일`);
        }
      }
    } catch (e) {
      clearTimeout(tmr);
      console.error('[NSA]', e);
      if (myRun === runId || e.timeout) {
        const d = e.diag || diagnose();
        setStatus('조회 실패: ' + (e.diag ? e.message : `${e.message} / ${d.message}`));
        showDiag(d);
        state = e.timeout ? '시간초과' : '실패';
        log('조회 실패: ' + e.message);
      }
    } finally {
      if (busyOwner === myRun) {                    // 더 최신 조회가 없을 때만 스피너/선택 해제
        busyOwner = 0;
        if (state === '실행중') state = '대기';
        const sp = $('nsa-spin');
        if (sp) sp.hidden = true;
        const s2 = $('nsa-months');
        if (s2) s2.disabled = false;
      }
      renderDebug();
    }
  }

  function run() {
    const myRun = ++runId;
    queue = queue.then(() => doRun(myRun)).catch((e) => console.error('[NSA]', e));
    return queue;
  }

  /* ---------- 디버그 패널(화면 우하단) ---------- */
  function ensurePanel() {
    if (!isTarget() || panelClosed) {
      const old = $('nsa-debug');
      if (old) old.remove();
      return null;
    }
    let p = $('nsa-debug');
    if (p) return p;
    p = document.createElement('div');
    p.id = 'nsa-debug';
    p.innerHTML =
      '<div id="nsa-debug-head"><span class="nsa-spin" id="nsa-spin-d" hidden></span>' +
      '<b>투자자 동향 요약</b><span>v' + VERSION + '</span><span id="nsa-debug-state"></span>' +
      '<span class="nsa-dbg-gap"></span>' +
      '<button type="button" id="nsa-dbg-run">재실행</button>' +
      '<button type="button" id="nsa-dbg-copy">로그복사</button>' +
      '<button type="button" id="nsa-dbg-close" title="닫기(새로고침하면 다시 표시)">×</button></div>' +
      '<div id="nsa-debug-checks"></div><div id="nsa-debug-body"></div><pre id="nsa-debug-log"></pre>';
    document.body.appendChild(p);
    $('nsa-dbg-run').addEventListener('click', () => { log('수동 재실행'); run(); });
    $('nsa-dbg-copy').addEventListener('click', () => {
      const text = JSON.stringify({ 버전: VERSION, 진단: diagnose().info }, null, 2);
      navigator.clipboard.writeText(text).then(
        () => log('진단 정보를 클립보드에 복사했습니다'),
        () => log('복사 실패: F12 콘솔의 "[NSA] 진단"을 확인하세요')
      );
    });
    $('nsa-dbg-close').addEventListener('click', () => { panelClosed = true; ensurePanel(); });
    return p;
  }

  function renderDebug() {
    const p = ensurePanel();
    if (!p) return;
    const hdr = !!getHeader();
    const tb = getTable();
    const rows = tb ? readRows().length : 0;
    const st = $('nsa-debug-state');
    if (st) st.textContent = '· ' + state;
    const ck = $('nsa-debug-checks');
    if (ck) ck.textContent = `제목영역 ${hdr ? '✔' : '✘'} · 표 ${tb ? '✔' : '✘'} · 읽은 행 ${rows}` +
                              (lastStep ? ' · ' + lastStep : '');
    const lg = $('nsa-debug-log');
    if (lg) lg.textContent = trace.slice(-8).join('\n');
    const sp = $('nsa-spin-d');
    if (sp) sp.hidden = state !== '실행중';
  }

  /* ---------- UI 주입 ---------- */
  function inject() {
    if ($(BOX_ID)) return false;
    const header = getHeader();
    let host = header;
    if (!host) { ensurePanel(); host = $('nsa-debug-body'); }   // 제목영역을 못 찾으면 패널 안에 표시
    if (!host) return false;
    log('화면 구성: ' + (header ? '제목 옆에 표시' : '제목영역을 못 찾아 우하단 패널에 표시'));
    months = DEFAULT_MONTHS;
    const box = document.createElement('div');
    box.id = BOX_ID;
    box.innerHTML =
      '<select id="nsa-months" title="조회 기간">' +
      [1, 2, 3].map((m) => `<option value="${m}"${m === months ? ' selected' : ''}>${m}개월</option>`).join('') +
      '</select><span id="nsa-spin" class="nsa-spin" hidden></span><span id="nsa-status"></span><div id="nsa-summary"></div>' +
      '<button type="button" id="nsa-diag-btn" hidden>진단 상세</button>' +
      '<pre id="nsa-diag" hidden></pre>';
    host.appendChild(box);
    $('nsa-months').addEventListener('change', (e) => {
      months = parseInt(e.target.value, 10);
      run();
    });
    $('nsa-diag-btn').addEventListener('click', () => {
      const pre = $('nsa-diag');
      if (pre) pre.hidden = !pre.hidden;
    });
    return true;
  }

  function resetToDefault() {
    months = DEFAULT_MONTHS;
    const sel = $('nsa-months');
    if (sel) sel.value = String(DEFAULT_MONTHS);
  }

  function ensure() {
    if (!isTarget()) { lastCode = null; return; }
    const bx = $(BOX_ID), hd = getHeader();
    if (bx && hd && bx.parentElement !== hd) hd.appendChild(bx);
    const code = stockCode();
    if (inject()) {
      lastCode = code;
      run();
    } else if ($(BOX_ID) && lastCode !== code) {
      lastCode = code;
      resetToDefault();
      run();
    }
  }

  /* ---------- 종목 정보(종목명/현재가/증감/등락률)를 제목 옆에 표시 ---------- */
  function readStockInfo() {
    // h1(종목명)을 포함하는 stock-price-info 영역을 찾는다 (클래스 앞부분 해시가 바뀌어도 동작)
    const roots = [...document.querySelectorAll('[class*="stock-price-info"]')];
    const root = roots.find((r) => r.querySelector('h1')) || (document.querySelector('h1') ? document.body : null);
    if (!root) return null;
    const txt = (sel) => {
      const e = root.querySelector(sel);
      return e ? e.textContent.replace(/\s+/g, ' ').trim() : '';
    };
    const name = txt('h1');
    const price = txt('[class*="close-price"]');            // 예: 286,000원
    const chg = root.querySelector('[class*="price-change"]');
    if (!name || !price) return null;
    let amount = '', percent = '', dir = '';
    if (chg) {
      const am = chg.querySelector('[class*="amount"]');
      const m = am ? am.textContent.match(/[\d,]+(\.\d+)?/) : null;
      amount = m ? m[0] : '';
      const pe = chg.querySelector('[class*="module-percent"]');
      percent = pe ? pe.textContent.replace(/[()\s]/g, '') : '';
      const cls = chg.className || '';
      dir = /_fall/.test(cls) ? 'fall' : /_rise/.test(cls) ? 'rise' : '';
    }
    return { name, price, amount, percent, dir };
  }

  function updateStockInfo() {
    if (document.hidden || !isTarget()) return;
    const header = getHeader();
    if (!header) return;
    const info = readStockInfo();
    let el = document.getElementById('nsa-stock-info');
    if (!info) { if (el) el.textContent = ''; return; }
    // 위치: (i) 정보 아이콘 바로 오른쪽. 아이콘이 없으면 제목 오른쪽.
    const anchor = header.querySelector('[class*="tooltip-wrapper"]') || header.firstElementChild;
    if (!el) {
      el = document.createElement('span');
      el.id = 'nsa-stock-info';
    }
    if (anchor && el.previousElementSibling !== anchor) anchor.insertAdjacentElement('afterend', el);
    else if (!anchor && !el.parentElement) header.prepend(el);
    const arrow = info.dir === 'fall' ? '▼' : info.dir === 'rise' ? '▲' : '';
    const cls = info.dir === 'fall' ? 'nsa-down' : info.dir === 'rise' ? 'nsa-up' : '';
    const key = [info.name, info.price, info.amount, info.percent, info.dir].join('|');
    if (el.dataset.key === key) return;            // 변경 없으면 다시 그리지 않음
    el.dataset.key = key;
    el.textContent = '';
    const add = (t, c) => { const n = document.createElement(c ? 'span' : 'b'); if (c) n.className = c; n.textContent = t; el.appendChild(n); };
    el.append('(');
    add(info.name);
    el.append(`/${info.price}, `);
    const chgText = [arrow + info.amount, info.percent].filter(Boolean).join('/');
    if (chgText) add(chgText, cls);
    el.append(')');
  }
  setInterval(updateStockInfo, 1500);
  updateStockInfo();

  let timer;
  new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(ensure, 300);
  }).observe(document.body, { childList: true, subtree: true });
  setInterval(renderDebug, 1000);

  // 백업 감지: 화면 이동(탭 클릭 등)을 MutationObserver가 놓쳐도 1초마다 다시 확인
  let lastPath = location.pathname;
  setInterval(() => {
    try {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        log('화면 이동 감지: ' + lastPath);
      }
      ensure();
    } catch (e) {
      log('ensure 오류: ' + e.message);
    }
  }, 1000);
  // "투자자 동향" 탭 링크를 누르면 즉시 한 번 더 확인
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[href*="tradingTrend"]') : null;
    if (a) { log('투자자 동향 탭 클릭 감지'); setTimeout(ensure, 400); setTimeout(ensure, 1500); }
  }, true);
  log('content script 로드됨 v' + VERSION + ' · 경로 ' + location.pathname);
  ensure();
})();
