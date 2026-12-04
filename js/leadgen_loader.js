/**
 * leadgen_loader.js — Easy 3D Print Dashboard v7.0 (ROI кампаній + ROMI + LTV реклами; v7.0: фільтр акаунтів
 *   EASY / Ukr3d / Meta, «маркетинг / не маркетинг», витрати Meta, деталізація рядка по днях/місяцях)
 * Вкладка «Маркетинг» → «Лідогенерація, ROI кампаній та retention».
 *
 * Замінює ручний Looker Studio-звіт тими самими показниками, але з живих даних:
 *   - crm_deals.json / crm_monthly_history.json → cohort (угоди, СТВОРЕНІ в місяці):
 *       воронка кваліфікації, UTM-кампанії (нові угоди, очікувана і фактична сума),
 *       retention (клієнти, що повернулись / повторні покупці), завислі великі угоди
 *   - ads.json → вартість/кліки по кампаніях Google Ads (акаунт EASY, скрипт Вадима)
 * Персональних даних немає — тільки агрегати.
 */
window.LeadgenLoader = (() => {
  const G = '#2A9D8F', GD = '#1e7a6e', WH = '#3D7EA6', RT = '#C98A2B', R = '#C0392B', GRID = '#f0f2ee';
  let _cur = null, _hist = null, _ads = null, _charts = {};

  const fmt = n => n == null ? '—' : Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : Math.abs(n) >= 1e3 ? (n / 1e3).toFixed(0) + 'K' : String(Math.round(n));
  const pct = (a, b) => (b ? (a / b * 100) : null);
  const p1 = v => v == null ? '—' : v.toFixed(1) + '%';
  const $ = id => document.getElementById(id);
  // v7.52: глобальний сегмент B2B / B2C (перемикач у шапці — global_period.js); 'all' — без фільтра
  const SEG = () => (window.E3D_SEG === 'b2b' || window.E3D_SEG === 'b2c') ? window.E3D_SEG : 'all';
  const SEG_LBL = { b2b: 'B2B', b2c: 'B2C' };
  const segOkRow = r => SEG() === 'all' || r.g === SEG();
  // витрати кампанії → сегмент лише за назвою: «b2b» у назві — B2B, решта — B2C (рішення Олега, 04.12.2026)
  const segOkCamp = name => SEG() === 'all' || ((SEG() === 'b2b') === /b2b/i.test(String(name || '')));
  // когорта місяця з урахуванням сегмента: воронка / кроки / retention — з cohort.bySeg
  function segCohort(c) {
    const g = SEG(); if (!c || g === 'all') return c;
    const b = c.bySeg && c.bySeg[g];
    if (!b) return Object.assign({}, c, { _segMissing: true });
    return Object.assign({}, c, { funnel: b.funnel, funnelSteps: b.funnelSteps, retention: b.retention || null, _seg: g });
  }
  // v7.52: стадії, на яких гроші вже отримані (передоплата і далі) — «оплачено», рахуються в очікувану WON-виручку
  const PAID_RX = /повна\s+оплата|передоплата|^планування$|^сплановано$|3d\s*модель\s+(готова|прийнята)|виробництво\s+завершено|запит\s+на\s+відправку|запрос\s+на\s+отправку|спаковано|упаковано|клієнт\s+забрав|клиент\s+забрал|^заказано$|у\s+посредника|получено\s+на\s+склад/i;
  const isPaid = d => !d.w && PAID_RX.test(String(d.st || '').replace(/\s+/g, ' ').trim());
  const stLbl = d => d.w ? `<span style="color:${GD};font-weight:700">WON</span>` : isPaid(d) ? `<span style="color:#B7791F;font-weight:700" title="Стадія після передоплати — гроші вже отримані">оплачено</span>` : 'в роботі';

  function chart(id, cfg) {
    const c = $(id); if (!c) return;
    if (_charts[id]) { try { _charts[id].destroy(); } catch (e) {} }
    _charts[id] = new Chart(c, cfg);
  }

  async function load() {
    const root = $('mkt-leadgen-root'); if (!root) return;
    try {
      [_cur, _hist, _ads] = await Promise.all([
        fetch('data/crm_deals.json?t=' + Date.now()).then(r => r.ok ? r.json() : null),
        fetch('data/crm_monthly_history.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/ads.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/ads_campaigns_daily.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/ga4.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/clients.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/pnl.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/meta_ads.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('data/marketing_rules.json?t=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
      ]).then(([a, b, c, d, g, cl, pl, mt, ru]) => {
        _adsDaily = d; _ga = g; _cl = cl; _pnl = pl; _meta = mt;
        if (window.MktSplit) MktSplit.setRules(ru);
        return [a, b, c];
      });
    } catch (e) { console.warn('[Leadgen]', e); }
    const months = monthsWithCohort();
    const ts = $('mkt-leadgen-updated');
    if (ts && window.E3DFresh) ts.innerHTML = E3DFresh.html([{ ts: _cur && _cur.fetched_at, label: 'Bitrix24' }, { ts: _ga && _ga.fetched_at, label: 'GA4 / Google Ads' }]);
    if (!months.length) {
      root.innerHTML = `<div class="al al-b" style="font-size:11px"><div>ℹ Блок з'явиться після наступного запуску <b>update-crm</b> (v4.6 рахує угоди, створені в місяці: воронку, UTM-кампанії, retention).
        Для історії з січня — один раз запусти <b>Backfill CRM Monthly History</b>.</div></div>`;
      return;
    }
    const sel = $('mkt-leadgen-period');
    if (sel) {
      sel.innerHTML = months.slice().reverse().map(m => `<option value="${m.month}">${m.month}${m.complete === false ? ' (триває)' : ''}</option>`).join('');
      sel.onchange = render;
    }
    // ROI-таблиця має власний період і не залежить від графіків нижче
    try { initRoi(); renderRoi(); } catch (e) { console.warn('[Leadgen ROI]', e); }
    try { window.dispatchEvent(new Event('leadgen:ready')); } catch (e) {}
    window.addEventListener('e3d:seg', () => {   // v7.52
      try { render(); } catch (e) { console.warn('[Leadgen seg render]', e); }
      try { renderRoi(); } catch (e) { console.warn('[Leadgen seg ROI]', e); }
    });
    render();
  }

  function monthsWithCohort() {
    const map = {};
    ((_hist && _hist.months) || []).forEach(m => { if (m.cohort) map[m.month] = m; });
    if (_cur && _cur.cohort) map[_cur.month] = _cur;
    return Object.values(map).sort((a, b) => a.month.localeCompare(b.month));
  }

  function render() {
    const months = monthsWithCohort();
    const sel = $('mkt-leadgen-period');
    const key = sel ? sel.value : months[months.length - 1].month;
    const idx = months.findIndex(m => m.month === key);
    const m = months[idx], prev = idx > 0 ? months[idx - 1] : null;
    const c = segCohort(m.cohort), pc = prev && segCohort(prev.cohort);
    const sw = $('mkt-leadgen-segwarn');
    if (sw) sw.innerHTML = SEG() === 'all' ? '' : `<div class="roi-ki" style="margin-bottom:8px">Сегмент <b>${SEG_LBL[SEG()]}</b>: угоди з полем «Категорія замовлення» (без поля — за воронкою: ОПТ → B2B, Товарка/Магазин → B2C). Угоди скринінгу без сегмента в цьому режимі не враховуються. Витрати на рекламу: кампанії з «b2b» у назві — B2B, решта — B2C.${c && c._segMissing ? ' <b>Для цього місяця розбивки ще немає — запусти Update data / Backfill CRM Monthly History; показано всі угоди.</b>' : ''}</div>`;
    renderFunnel(c, pc, m);
    renderRetention(c, pc, m, prev);
    renderStale(m.cohort);
    renderTrend(months.map(x => Object.assign({}, x, { cohort: segCohort(x.cohort) })));
  }

  function delta(cur, prev) {
    if (cur == null || prev == null || !prev) return '';
    const d = (cur - prev) / prev * 100;
    return `<span style="font-size:9px;color:${d >= 0 ? GD : R};margin-left:4px">${d >= 0 ? '▲' : '▼'}${Math.abs(d).toFixed(0)}%</span>`;
  }

  // ── 1. Воронка кваліфікації лідів ──
  // v7.22: під кожною плиткою — коротке пояснення: що це і які стадії Bitrix відняли на цьому кроці.
  // Розбивка по стадіях — з cohort.funnelSteps (fetch_crm_deals.py); для місяців без неї (до бекфілу) —
  // з byStage за тими самими ознаками назв стадій, що й у Python.
  const esc = t => String(t == null ? '' : t).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const DUP_M = ['дубл', 'тестов'];
  const NQ_M = ['спам', 'мусор', 'ошиб', 'некоррект', 'не берет', 'не бере', 'не отвечает', 'не відповідає', 'не завершили'];
  const shortSt = n => { const t = String(n || '?').replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim(); return t.length > 26 ? t.slice(0, 25) + '…' : t; };
  function stepsOf(c) {
    if (c.funnelSteps) return c.funnelSteps;
    const bs = c.byStage || [], top = arr => { const a = arr.slice().sort((x, y) => y.deals - x.deals); return { n: a.reduce((t, x) => t + x.deals, 0), top: a.slice(0, 4).map(x => [x.stage, x.deals]), other: a.slice(4).reduce((t, x) => t + x.deals, 0) }; };
    const has = (st, ms) => ms.some(m => String(st).toLowerCase().includes(m));
    return { clean: top(bs.filter(x => has(x.stage, DUP_M))), qualified: top(bs.filter(x => !has(x.stage, DUP_M) && has(x.stage, NQ_M))), approx: true };
  }
  const listSt = st => st && st.top && st.top.length ? st.top.map(([k, v]) => `${esc(shortSt(k))} <b>${v.toLocaleString('uk-UA')}</b>`).join(' · ') + (st.other ? ` · інші ${st.other}` : '') : '';

  // v7.25: на який момент зняті стадії когорти (для минулих місяців — щоденний перерахунок, не заморожений кінець місяця)
  function asOfTxt(c, m) {
    const t = c.asOf || m.fetched_at; if (!t) return 'оновлення щогодини';
    const d = new Date(t), s = d.toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const old = Date.now() - d > 36 * 3600e3 && m.complete !== false;
    return `стадії станом на <b${old ? ` style="color:${R}" title="Когорта не оновлювалась понад добу — після оновлення v7.25 перераховується щодня"` : ''}>${s}</b>`;
  }

  // v7.29: візуальна воронка під 5 плитками — кожна ділянка під своєю плиткою, висота ∝ кількості угод
  // (корінь, щоб WON не зникав на тлі всіх звернень), у ділянці — к-сть, % від усіх і % з попереднього кроку
  const FUN_C = ['#3F74B8', '#5C8CC6', '#86AAD6', '#F2CB5C', '#E5A93A'];   // синій → золотий
  function funnelSvg(st) {
    const all = st[0][1] || 0; if (!all) return '';
    const W = 1400, H = 112, n = st.length, sw = W / n, pad = 6;
    const h = v => Math.max(10, Math.sqrt(v / all) * (H - 2 * pad));
    const cols = FUN_C, dark = i => i >= 3;   // v7.29: тепла жовто-блакитна гама; на жовтому — темний текст
    let g = '';
    st.forEach(([lbl, v], i) => {
      const h1 = h(v), h2 = i < n - 1 ? h(st[i + 1][1]) : h1, x1 = i * sw + 2, x2 = (i + 1) * sw - 2, cy = H / 2;
      g += `<path d="M${x1},${cy - h1 / 2} L${x2},${cy - h2 / 2} L${x2},${cy + h2 / 2} L${x1},${cy + h1 / 2} Z" fill="${cols[i % cols.length]}" opacity=".9"><title>${lbl}: ${v.toLocaleString('uk-UA')}</title></path>`;
      const pAll = v / all * 100, pPrev = i ? pct(v, st[i - 1][1]) : null, tx = i * sw + sw / 2, big = h1 > 40;
      g += `<text x="${tx}" y="${big ? cy - 2 : cy - h1 / 2 - 19}" text-anchor="middle" font-size="15" font-weight="800" fill="${big && !dark(i) ? '#fff' : '#2b2a24'}">${v.toLocaleString('uk-UA')}</text>`
        + `<text x="${tx}" y="${big ? cy + 14 : cy - h1 / 2 - 6}" text-anchor="middle" font-size="11" font-weight="600" fill="${big && !dark(i) ? 'rgba(255,255,255,.92)' : '#5c5240'}">${i ? `${p1(pAll)} від усіх · ${p1(pPrev)} з попер.` : '100%'}</text>`;
    });
    return `<div style="margin-top:8px;background:#fff;border:1px solid var(--bd);border-radius:10px;padding:6px 6px 2px">
      <svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block" role="img" aria-label="Воронка кваліфікації лідів">${g}</svg></div>`;
  }

  function renderFunnel(c, pc, m) {
    const el = $('mkt-leadgen-funnel'); if (!el) return;
    const f = c.funnel, pf = pc && pc.funnel, S = stepsOf(c);
    const inWork = f.activeOrWon - f.won;
    const steps = [
      ['Усі звернення', 'all', 'усі угоди 4 воронок, створені в місяці',
        `усі угоди, створені в ${m.month} у воронках 0 / 24 / 18 / 32`],
      ['Без дублів і тестів', 'clean', c.definitions && c.definitions.clean,
        `мінус <b>${(f.all - f.clean).toLocaleString('uk-UA')}</b> на стадіях дубль / тест${S.clean && S.clean.top.length ? ': ' + listSt(S.clean) : ''}`],
      ['Кваліфіковані', 'qualified', c.definitions && c.definitions.qualified,
        `мінус <b>${(f.clean - f.qualified).toLocaleString('uk-UA')}</b> «не лідів»${S.qualified && S.qualified.top.length ? ': ' + listSt(S.qualified) : ' (спам, помилкові, недодзвон…)'}. Сюди входять і ще не оброблені`],
      ['В роботі + успішні', 'activeOrWon', 'не відмовлені',
        `мінус <b>${(f.qualified - f.activeOrWon).toLocaleString('uk-UA')}</b> бізнес-відмов${S.activeOrWon && S.activeOrWon.top.length ? ': ' + listSt(S.activeOrWon) : ' (дорого, не актуально, не можемо реалізувати…)'}`],
      ['Успішні (WON)', 'won', c.definitions && c.definitions.won,
        `стадія «успішна» у воронках 24 / 18 / 32 (WON воронки 0 — лише скринінг). Ще <b>${inWork.toLocaleString('uk-UA')}</b> у роботі${S.inWork && S.inWork.top.length ? ': ' + listSt(S.inWork) : ''}${m.complete === false || inWork > f.won ? ' — WON цього місяця ще зростатиме' : ''}`],
    ];
    el.innerHTML = `<div style="font-size:10.5px;color:var(--tl);margin:0 0 6px;line-height:1.5">ℹ️ <b>Як рахується:</b> угоди Bitrix, <b>створені в ${m.month}</b>, за їхньою <b>поточною стадією</b> — ${asOfTxt(c, m)}. Числа змінюються, коли менеджери переводять угоди: угоди кінця місяця часто закриваються вже в наступному, тому когорта минулого місяця ще ~2 місяці «дозріває» (перераховується щодня). Кожен крок = попередній мінус угоди на стадіях, вказаних під плиткою. ▲▼ — до попереднього місяця${m.complete === false ? ` — <b style="color:${R}">місяць триває: неповний місяць порівнюється з повним, тож ▼ тут очікуване</b>` : ''}.</div>` +
      `<div style="display:grid;grid-template-columns:repeat(5,1fr);gap:8px">` + steps.map(([lbl, k, tip, expl], i) => {
      const v = f[k], prevStep = i ? f[steps[i - 1][1]] : null;
      const conv = i ? pct(v, prevStep) : null;
      // v7.29: смуга = конверсія з ПОПЕРЕДНЬОГО кроку (перша — 100%)
      const w = i ? Math.max(2, Math.min(100, conv || 0)) : (f.all ? 100 : 0);
      return `<div class="krow" style="flex-direction:column;align-items:flex-start;justify-content:flex-start;gap:4px;padding:10px 12px" title="${tip || ''}">
        <div class="krow-lbl" style="white-space:normal;flex:0 0 auto">${lbl}</div>
        <div style="font-size:20px;font-weight:800;color:var(--tx)">${v.toLocaleString('uk-UA')}${delta(v, pf && pf[k])}</div>
        <div style="height:5px;width:100%;background:var(--bd);border-radius:3px"><div style="height:5px;width:${w}%;background:${FUN_C[i]};border-radius:3px"></div></div>
        <div style="font-size:10px;color:var(--tl)">${i ? 'з попер. кроку: <b>' + p1(conv) + '</b>' : m.month + (m.complete === false ? ' · триває' : '')}</div>
        <div style="font-size:9.5px;color:var(--tm);line-height:1.4;border-top:1px dashed var(--bd);padding-top:4px;width:100%">${expl}</div>
      </div>`;
    }).join('') + `</div>${funnelSvg(steps.map(x => [x[0], f[x[1]]]))}
      <div style="font-size:10px;color:var(--tl);margin-top:6px">Очікувана сума (в роботі + успішні): <b>${fmt(f.expectedSumActiveWon)} грн</b> · фактична (WON): <b>${fmt(f.wonSum)} грн</b> · наскрізна конверсія звернення→WON: <b>${p1(pct(f.won, f.all))}</b>${delta(pct(f.won, f.all), pf && pct(pf.won, pf.all))}</div>`;
  }

  // v7.42: середній термін закриття WON-угод, ЗАКРИТИХ у місяці (за датою закриття, не за когортою створення):
  // дні від створення до закриття по списках WON-угод місяця (dealLists: ОПТ + Роздріб, усі тіри)
  function closeDays(mo) {
    const seen = new Set(), d = [];
    const sg = SEG();
    Object.entries((mo && mo.dealLists) || {}).forEach(([grp, g]) => Object.values(g || {}).forEach(l => (l || []).forEach(x => {
      if (!x.created || !x.closed || seen.has(x.id)) return;
      if (sg !== 'all' && (x.g || (grp === 'wholesale' ? 'b2b' : 'b2c')) !== sg) return;   // v7.52
      seen.add(x.id); d.push(Math.max(0, Math.round((new Date(x.closed) - new Date(x.created)) / 864e5)));
    })));
    if (!d.length) return null;
    d.sort((a, b) => a - b);
    return { avg: d.reduce((a, b) => a + b, 0) / d.length, med: d[Math.floor(d.length / 2)], n: d.length, fast: d.filter(v => v <= 7).length };
  }

  // ── 2. Retention + швидкість угод — v7.45: ОДИН компактний ряд з 8 плиток ──
  // крупно — число з одиницями, під ним — дельта до попереднього місяця; деталі — у спливаючій підказці
  const fmtDays = v => v == null ? '—' : (v < 10 ? v.toFixed(1) : String(Math.round(v)));
  function kTile(lbl, val, unit, dl, tip, color) {
    return `<div class="kt" title="${String(tip || '').replace(/"/g, '&quot;')}">
      <div class="kt-l">${lbl}</div>
      <div class="kt-v" style="color:${color || 'var(--tx)'}">${val}<span class="kt-u">${val === '—' ? '' : (unit || '')}</span></div>
      <div class="kt-d">${dl || '&nbsp;'}</div></div>`;
  }
  // дельта: kind 'pct' — відносна зміна в %, 'pp' — різниця в п.п.; good: +1 = більше краще, −1 = менше краще
  function kDelta(cur, prev, kind, good, pm) {
    if (cur == null || prev == null || (kind === 'pct' && !prev)) return '';
    const d = kind === 'pp' ? cur - prev : (cur - prev) / prev * 100;
    if (Math.abs(d) < 0.05) return `<span style="color:var(--tl)">= ${pm}</span>`;
    const ok = good > 0 ? d > 0 : d < 0;
    return `<b style="color:${ok ? GD : R}">${d > 0 ? '▲' : '▼'}${Math.abs(d).toFixed(kind === 'pp' ? 1 : 0)}${kind === 'pp' ? ' п.п.' : '%'}</b> <span style="color:var(--tl)">до ${pm}</span>`;
  }
  const MSH = ['січ', 'лют', 'бер', 'кві', 'тра', 'чер', 'лип', 'сер', 'вер', 'жов', 'лис', 'гру'];
  const mShort = k => k ? MSH[+k.slice(5, 7) - 1] : '';

  function renderRetention(c, pc, mo, pmo) {
    const el = $('mkt-leadgen-retention'); if (!el) return;
    const sp = $('mkt-leadgen-speed'); if (sp) sp.style.display = 'none';
    const hdr = $('mkt-leadgen-speed-h'); if (hdr) hdr.style.display = 'none';
    // v7.52: у режимі B2B/B2C для старих місяців retention сегмента може бути відсутній — плитки показують «—»
    const NOR = { returning: { deals: 0, winRate: null }, new: { deals: 0, winRate: null }, repeatPurchase: { wonSum: 0 }, noClientLinked: null };
    const r = c.retention || NOR, pr = pc && pc.retention, pm = mShort(pmo && pmo.month), live = _cur && mo && mo.month === _cur.month;
    const retSh = pct(r.returning.deals, r.returning.deals + r.new.deals), pRetSh = pr ? pct(pr.returning.deals, pr.returning.deals + pr.new.deals) : null;
    const repSh = pct(r.repeatPurchase.wonSum, c.funnel.wonSum), pRepSh = pr ? pct(pr.repeatPurchase.wonSum, pc.funnel.wonSum) : null;
    const noRet = !c.retention;   // v7.52
    const pv = v => v == null ? '—' : v.toFixed(1);
    // швидкість угод
    const A = (_cur && _cur.dealAge && _cur.dealAge.months) || {}, sgA = x => SEG() === 'all' ? (x || {}) : ((x && x.seg && x.seg[SEG()]) || {});
    const a = sgA(mo && A[mo.month]), pa = sgA(pmo && A[pmo.month]);
    const cd = closeDays(mo), pcd = closeDays(pmo);
    const st = (x, extra) => x ? `сер. ${x.avg.toFixed(1)} дн. · медіана ${x.med} дн. · ${x.n} угод${extra || ''}` : '';
    const wait = _cur && _cur.dealAge ? 'немає угод' : 'з’явиться після наступного Update data';
    const day = (x, k) => x ? fmtDays(x[k]) : '—';
    const note = live ? ' Місяць триває.' : '';
    el.innerHTML = `<div class="kt-row">` +
      kTile('Повторні звернення', noRet ? '—' : pv(retSh), '%', kDelta(noRet ? null : retSh, pRetSh, 'pp', 1, pm),
        `${r.returning.deals} з ${r.returning.deals + r.new.deals} угод — від клієнтів, що вже купували. ${c.definitions.returning || ''}`) +
      kTile('WON-виручка повторних', noRet ? '—' : pv(repSh), '%', kDelta(noRet ? null : repSh, pRepSh, 'pp', 1, pm),
        `${fmt(r.repeatPurchase.wonSum)} з ${fmt(c.funnel.wonSum)} грн. ${c.definitions.repeatPurchase || ''}`, GD) +
      kTile('Win-rate повт. / нові', `${pv(r.returning.winRate)}<span class="kt-u">%</span> / ${pv(r.new.winRate)}`, '%',
        kDelta(r.returning.winRate, pr && pr.returning.winRate, 'pp', 1, pm),
        `WON / (WON + відмови) серед закритих угод місяця: повторні клієнти ${pv(r.returning.winRate)}%, нові ${pv(r.new.winRate)}%. Дельта — для повторних.`) +
      kTile('Угоди без клієнта', r.noClientLinked == null ? '—' : String(r.noClientLinked), 'шт', kDelta(r.noClientLinked, pr && pr.noClientLinked, 'pct', -1, pm),
        'Угоди без компанії/контакту в CRM — не рахуються в retention (не віднести ні до нових, ні до повторних).', r.noClientLinked > 50 ? RT : null) +
      kTile('Закриття WON (успіх)', day(cd, 'avg'), 'дн.', kDelta(cd && cd.avg, pcd && pcd.avg, 'pct', -1, pm),
        cd ? `Сер. днів від створення до закриття — WON-угоди, закриті в місяці (ОПТ + Роздріб): ${st(cd)}.${note}` : wait) +
      kTile('Закриття провал', day(a.closedLost, 'avg'), 'дн.', kDelta(a.closedLost && a.closedLost.avg, pa.closedLost && pa.closedLost.avg, 'pct', -1, pm),
        a.closedLost ? `Сер. днів від створення до відмови — угоди, закриті провалом у місяці (без дублів/тестів): ${st(a.closedLost)}. Для порівняння, всі закриті разом (WON + провал): ${a.closed ? a.closed.avg.toFixed(1) + ' дн., ' + a.closed.n + ' угод' : '—'}.${note}` : wait) +
      kTile('В роботі (медіана)', day(a.openEnd, 'med'), 'дн.', kDelta(a.openEnd && a.openEnd.med, pa.openEnd && pa.openEnd.med, 'pct', -1, pm),
        a.openEnd ? `«Вік» угод, відкритих ${live ? 'зараз' : 'в останній день місяця'}: ${st(a.openEnd)}. Показано медіану — середнє роздувають кілька дуже старих угод. Росте — пайплайн застоюється.` : wait) +
      kTile('Вік угод місяця', day(a.cohort, 'avg'), 'дн.', kDelta(a.cohort && a.cohort.avg, pa.cohort && pa.cohort.avg, 'pct', -1, pm),
        a.cohort ? `Угоди, СТВОРЕНІ в місяці: закриті — дні до закриття, відкриті — до сьогодні. ${st(a.cohort)}.${live ? ' Місяць триває — угоди ще «молоді», порівнюй з обережністю.' : ''}` : wait) +
      `</div>`;
  }

  // ── 3. ROI кампаній: Google Ads (вартість) × Bitrix (угоди/виручка за UTM) ──
  // v5.0: власний період (день / кілька днів / місяць / рік), колонка «Канал»
  // (google / facebook / instagram / …, після «/» — акаунт), сортування колонок,
  // підсумковий рядок і розгорнуте пояснення формул (CPL/CAC/ROAS).
  const ROI_LS = 'e3d_roi_period_v1', ROI_SORT_LS = 'e3d_roi_sort_v1', ROI_F_LS = 'e3d_roi_filter_v1';
  let _roiF = { ch: [], paid: false, q: '', acc: 'all', cls: 'all', utm: 'all' };   // v7.48: utm — усі / з UTM / без UTM
  let _roi = null, _roiSort = { k: 'wonSum', dir: -1 }, _adsDaily = null, _ga = null, _cl = null, _pnl = null, _mgn = null, _meta = null;
  const _roiOpen = new Set();   // v7.0: розгорнуті рядки (деталізація)
  const _roiDl = new Set();     // v7.34: рядки з розгорнутим списком угод (клік по назві кампанії)
  // v7.34: посилання на угоду в CRM (у зовнішньому звіті домен прибирається — тоді лише ID)
  const BX_DEAL = 'https://easy3dprint.bitrix24.eu/crm/deal/details/';
  // v6.3: маржа для ROMI — за замовчуванням валова маржа з P&L (з початку року), можна змінити в полі над таблицею
  const MGN_LS = 'e3d_roi_margin_v1';
  // v6.4: старі назви utm_campaign / кампаній → поточна назва кампанії в Google Ads (від маркетолога, 17.10.2026).
  // [нова назва, акаунт або null]. Для ukr3d акаунт окремий — щоб клієнти не змішувались із витратами EASY
  // на кампанію з тією ж назвою (вартість ukr3d у GA4 поки не приходить).
  const CAMP_ALIAS = {
    '3D_print_Kharkiv_new': ['search_3d_print_Kharkiv', null],
    '3D_print_Kyiv_General': ['search_3d_print_Kyiv', null],
    'B2B_convers': ['search_3d_print_Main', null],
    'Pmax_old_new': ['performance_max', null],
    'DSA_UA_UA_NEW': ['search_dynamic_Main', null],
    'Remarketing_b2b': ['remarketing_b2b', null],
    'Brand_UA_new': ['search_brand_Main', null],
    // v7.32: у Google Ads кампанію Ukr3d перейменовано на search_3d_print_Main_ukr (GA4 віддає нову назву за всю історію)
    'Search_new_ukr': ['search_3d_print_Main_ukr', 'ukr3d'],
    'Brand_ukr': ['search_brand_Main', 'ukr3d'],
    'Search_miltech': ['search_miltech_Main', 'ukr3d'],
  };
  // v7.1: будь-яка назва акаунта Ukr3d (ukr3dprint.com, ukr3d…) → 'ukr3d', як в аліасах кампаній
  const accNorm = a => /ukr/i.test(a || '') ? 'ukr3d' : (a || 'GA');
  // v7.18: звірка назв кампаній БЕЗ урахування регістру (Remarketing_b2b у Bitrix = remarketing_b2b у Google Ads)
  const ALIAS_LC = {}; Object.keys(CAMP_ALIAS).forEach(k => { ALIAS_LC[k.toLowerCase()] = CAMP_ALIAS[k]; });
  const aliasOf = uc => CAMP_ALIAS[uc] || (uc ? ALIAS_LC[String(uc).toLowerCase()] : null);
  const campOf = uc => { const a = aliasOf(uc); return a ? a[0] : uc; };
  // канал/акаунт/назва для рядка Bitrix (UTM): google-кампанії — з урахуванням аліасів і акаунта з GA4
  const bxKey = (c, uc, ads) => {
    const al = aliasOf(uc); let name = al ? al[0] : (uc || '');
    if (c.ch === 'google' && name && al && al[1] === 'ukr3d' && !ads.known.has(name)) {
      // v7.32: кампанію Ukr3d перейменували з/на «…_ukr» — шукаємо вартість під обома назвами, щоб ROMI не обнулявся після перейменування
      const alt = /_ukr$/i.test(name) ? name.replace(/_ukr$/i, '') : name + '_ukr';
      if (ads.known.has(alt)) name = alt;
    }
    if (c.ch === 'google' && name) {
      if (!al && !ads.known.has(name)) {   // та сама кампанія в Ads, але інший регістр / пробіли — беремо назву з Ads
        if (!ads._lc) { ads._lc = {}; ads.known.forEach(k => { if (k) ads._lc[String(k).toLowerCase().trim()] = k; }); }
        const hit = ads._lc[name.toLowerCase().trim()]; if (hit) name = hit;
      }
      if (al && al[1]) c.acc = al[1];
      else if (ads.known.has(name)) c.acc = (ads.accOf || {})[name] || 'EASY';
    }
    return name;
  };
  const defMargin = () => { const y = _pnl && _pnl.ytd && _pnl.ytd.gross_margin_pct; return y ? +y : 30; };
  const marginPct = () => { if (_mgn == null) { const v = lsGet(MGN_LS, null); _mgn = v != null && isFinite(v) && v > 0 ? +v : defMargin(); } return _mgn; };

  const iso = d => d.toISOString().slice(0, 10);
  const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return iso(d); };
  const addDays = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
  const lastDay = ym => { const [y, m] = ym.split('-').map(Number); return iso(new Date(Date.UTC(y, m, 0))); };
  const lsGet = (k, def) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

  function roiRange() {
    const r = _roi, t = today();
    let a, b;
    if (r.mode === 'day') [a, b] = [r.day, r.day];
    else if (r.mode === 'range') [a, b] = r.from <= r.to ? [r.from, r.to] : [r.to, r.from];
    else if (r.mode === 'month') [a, b] = [r.month + '-01', lastDay(r.month)];
    else [a, b] = [r.year + '-01-01', r.year + '-12-31'];
    return [a, b > t && a <= t ? t : b];   // поточний місяць/рік — до сьогодні
  }

  // Канал: utm_source → google / facebook / instagram / meta…; без UTM — поле «Джерело».
  // v7.38: зупинені рекламні кампанії (підтверджено маркетологом 24.11.2026) — угоди по них приходять пізніше за кліком,
  // тому в місяці угоди витрат немає; це не помилка зіставлення і не спотворення ROMI
  const STOPPED = new Set(['pmax_old', 'b2b_lityo', '3d_print_kyiv_ua']);
  const isStopped = nm => STOPPED.has(String(nm || '').trim().toLowerCase());
  function channelOf(us, sid, srcNames) {
    const u = (us || '').trim(), l = u.toLowerCase();
    if (u) {
      // v7.38: перехід з пошуковика (домен-реферер: www.google.com, google.com.ua, www.bing.com, search.ukr.net…, utm_campaign=(organic))
      // — це органіка (SEO), а не Google Ads. Так пише колтрекінг/скрипт сайту, коли реклами не було.
      if (/^(www\.)?(google|bing|yahoo|duckduckgo|yandex|ecosia)\.[a-z.]+$|^search\.|^tagassistant\.google\./.test(l)) return { ch: 'органіка (SEO)', acc: u.replace(/^www\./, '') };
      if (/google|adwords|gads|youtube/.test(l)) return { ch: l.includes('youtube') ? 'youtube' : 'google', acc: '' };
      if (/^(fb|facebook)$|facebook\.com|^meta$/.test(l)) return { ch: 'facebook', acc: '' };
      if (/^(ig|insta|instagram)$|instagram\.com/.test(l)) return { ch: 'instagram', acc: '' };
      if (/^\d{8,}$/.test(l)) return { ch: 'meta', acc: u };            // ID рекламного акаунта/кампанії Meta
      if (/tiktok/.test(l)) return { ch: 'tiktok', acc: '' };
      if (/telegram|^t\.me|^tg$/.test(l)) return { ch: 'telegram', acc: '' };
      if (/linkedin|lnkd/.test(l)) return { ch: 'linkedin', acc: '' };
      if (/chatgpt|openai/.test(l)) return { ch: 'chatgpt', acc: '' };
      if (/bing/.test(l)) return { ch: 'bing', acc: '' };
      if (/prom\.ua|olx|rozetka/.test(l)) return { ch: 'маркетплейс', acc: u };
      if (l === '(not set)' || l === 'test') return { ch: l, acc: '' };
      return { ch: 'реферал', acc: u };
    }
    const name = (srcNames[sid] || sid || '').trim(), n = name.toLowerCase();
    const rest = (re) => name.replace(re, '').trim();
    if (!name) return { ch: 'не вказано', acc: '' };
    if (n.includes('instagram')) return { ch: 'instagram', acc: rest(/instagram/i) };
    if (n.includes('facebook')) return { ch: 'facebook', acc: rest(/facebook/i) };
    if (/звон|call|дзвін/.test(n)) return { ch: 'дзвінок', acc: '' };
    const em = name.match(/[\w.+-]+@[\w.-]+/);
    if (/почт|e-?mail|пошт/.test(n) || em) return { ch: 'email', acc: em ? em[0] : '' };
    if (/сайт|web|site/.test(n) && !/форм/.test(n)) return { ch: 'сайт', acc: rest(/сайт|веб-сайт/ig) };
    if (/форм|webform|онлайн/.test(n)) return { ch: 'форма', acc: name };
    if (/рекоменд/.test(n)) return { ch: 'рекомендація', acc: '' };
    if (/повтор|существ|існуюч|partner/.test(n)) return { ch: 'існуючий клієнт', acc: '' };
    if (/холод/.test(n)) return { ch: 'холодний продаж', acc: '' };
    return { ch: 'інше', acc: name };
  }

  // Bitrix-частина за період: щоденні рядки (byCampaignDaily), або місячна
  // розбивка, якщо місяць повністю в періоді і щоденної ще немає (до бекфілу).
  function bitrixRows(from, to) {
    const months = monthsWithCohort(), srcNames = {}, out = [], gaps = [], deals = [];
    months.forEach(m => (m.cohort.bySource || []).forEach(s => { if (s.key && s.key !== '—') srcNames[s.key] = s.name; }));
    months.forEach(m => {
      const mFrom = m.month + '-01', mTo = lastDay(m.month);
      if (mTo < from || mFrom > to) return;
      const daily = m.cohort.byCampaignDaily;
      if (daily) {
        daily.forEach(r => { if (r.d >= from && r.d <= to && segOkRow(r)) out.push({ d: r.d, us: r.us, uc: r.uc, s: r.s, t: r.t || '', g: r.g || '', n: r.n, e: r.e, w: r.w, ws: r.ws, q: r.q, a: r.a }); });
        (m.cohort.campaignDeals || []).forEach(r => { if (r.d >= from && r.d <= to && segOkRow(r)) deals.push(r); });
      } else if (mFrom >= from && mTo <= to) {
        (m.cohort.byCampaign || []).forEach(c => {
          const [us, uc] = c.key.split(' / ');
          out.push({ d: mFrom, us: us === '—' ? '' : us, uc: uc === '—' ? '' : uc, s: '', n: c.deals, e: c.expectedSum, w: c.won, ws: c.wonSum });
        });
      } else gaps.push(m.month);
    });
    return { rows: out, srcNames, gaps, deals, dealsOk: months.filter(m => { const a = m.month + '-01', b = lastDay(m.month); return !(b < from || a > to); }).every(m => m.cohort.campaignDeals) };
  }

  // Вартість Google Ads за період → {campaign: {cost, clicks}}, + прапорці точності.
  function adsCost(from, to) {
    const all = (_ads && _ads.analytics && _ads.analytics.all) || [];
    const known = new Set(all.map(c => c.campaign));
    // 0) v5.1: Google Analytics 4 — вартість Ads по днях і кампаніях (точно, у грн)
    const gaCost = (_ga && _ga.adsCost) || [];
    if (gaCost.length) {
      const gMin = _ga.from || gaCost[0].d, gMax = (_ga.fetched_at || '').slice(0, 10) || gaCost[gaCost.length - 1].d;
      const map = {}, accOf = {};
      // v7.1: ключ — акаунт + кампанія (у EASY і Ukr3d є кампанії з однаковими назвами); accOf — для Bitrix-рядків без аліаса,
      // при збігу назв перевага акаунту EASY
      gaCost.forEach(r => { const c = campOf(r.c), a = accNorm(r.a); if (!accOf[c] || /ukr/i.test(accOf[c])) accOf[c] = a; known.add(c); });
      gaCost.filter(r => r.d >= from && r.d <= to).forEach(r => {
        const c = campOf(r.c), ac = accNorm(r.a), k = ac + '|' + c, a = map[k] || (map[k] = { cost: 0, clicks: 0, camp: c, acc: ac }); a.cost += r.cost || 0; a.clicks += r.clk || 0;
      });
      return { map, known, accOf, mode: 'ga', scale: 1, partial: from < gMin || to > gMax, dMin: gMin, dMax: gMax,
               cFrom: from < gMin ? gMin : from, cTo: to > gMax ? gMax : to };
    }
    // 1) точні щоденні дані по кампаніях (лист «campaigns» → data/ads_campaigns_daily.json)
    const daily = (_adsDaily && _adsDaily.rows) || [];
    if (daily.length) {
      const dMin = daily[0].date, dMax = daily[daily.length - 1].date;
      const inR = daily.filter(r => r.date >= from && r.date <= to);
      const clk = inR.reduce((s, r) => s + (r.clicks || 0), 0), cst = inR.reduce((s, r) => s + (r.cost_uah || 0), 0);
      const scale = (clk > 200 && cst / clk < 0.5) ? 1000 : 1;
      const map = {};
      inR.forEach(r => { const c = campOf(r.campaign), a = map[c] || (map[c] = { cost: 0, clicks: 0, camp: c, acc: 'EASY' }); a.cost += (r.cost_uah || 0) * scale; a.clicks += r.clicks || 0; known.add(c); });
      return { map, known, mode: 'daily', scale, partial: from < dMin || to > dMax, dMin, dMax, cFrom: from < dMin ? dMin : from, cTo: to > dMax ? dMax : to };
    }
    // 2) наближення: 30-денна вартість кампанії × частка кліків періоду (денна воронка)
    const fun = (_ads && _ads.funnel) || [];
    if (!all.length || !fun.length) return { map: {}, known, mode: 'none' };
    const fMin = fun[0].date, fMax = fun[fun.length - 1].date;
    if (to < fMin || from > fMax) return { map: {}, known, mode: 'out', fMin, fMax };
    const clicksAll = fun.reduce((s, d) => s + (d.clicks || 0), 0);
    const clicksR = fun.filter(d => d.date >= from && d.date <= to).reduce((s, d) => s + (d.clicks || 0), 0);
    const ratio = clicksAll ? clicksR / clicksAll : 0;
    const sum = (_ads.analytics && _ads.analytics.summary) || {};
    const tc = sum.total_clicks || all.reduce((s, c) => s + (c.clicks || 0), 0);
    const tcost = sum.total_cost_uah || all.reduce((s, c) => s + (c.cost_uah || 0), 0);
    const scale = (tc > 500 && tcost / tc < 0.5) ? 1000 : 1;
    const map = {};
    all.filter(c => (c.cost_uah || 0) > 0 || (c.clicks || 0) > 0)
      .forEach(c => { const k = campOf(c.campaign), a = map[k] || (map[k] = { cost: 0, clicks: 0, camp: k, acc: 'EASY' }); a.cost += (c.cost_uah || 0) * scale * ratio; a.clicks += Math.round((c.clicks || 0) * ratio); });
    return { map, known, mode: 'approx', scale, partial: from < fMin || to > fMax, fMin, fMax, cFrom: from < fMin ? fMin : from, cTo: to > fMax ? fMax : to };
  }

  // ── v7.0: щоденні витрати (для деталізації рядка і графіка «Витрати по акаунтах») ──
  // Google: [{d, camp, acc, cost, clk}] — з GA4 (точно) або листа «campaigns»; Meta: з data/meta_ads.json.
  function googleDaily(from, to) {
    const ga = (_ga && _ga.adsCost) || [];
    if (ga.length) return ga.filter(r => r.d >= from && r.d <= to).map(r => ({ d: r.d, camp: campOf(r.c), acc: accNorm(r.a), cost: r.cost || 0, clk: r.clk || 0 }));
    const daily = (_adsDaily && _adsDaily.rows) || [];
    if (!daily.length) return [];
    const all = daily.filter(r => r.date >= from && r.date <= to);
    const clk = all.reduce((s, r) => s + (r.clicks || 0), 0), cst = all.reduce((s, r) => s + (r.cost_uah || 0), 0);
    const scale = (clk > 200 && cst / clk < 0.5) ? 1000 : 1;
    return all.map(r => ({ d: r.date, camp: campOf(r.campaign), acc: 'EASY', cost: (r.cost_uah || 0) * scale, clk: r.clicks || 0 }));
  }
  function metaDaily(from, to) {
    return ((_meta && _meta.rows) || []).filter(r => r.d >= from && r.d <= to)
      .map(r => ({ d: r.d, camp: r.c, cid: r.cid, acc: r.a, cost: r.spend || 0, clk: r.clk || 0, lead: r.lead || 0, msg: r.msg || 0 }));
  }
  // група акаунта: EASY / Ukr3d (Google) · Meta (Facebook + Instagram) · без реклами
  const META_CH = new Set(['facebook', 'instagram', 'meta']);
  const slonAcc = (acc, k) => k ? (acc ? acc + ' · ' : '') + '«слон»' : acc;
  const accGroup = (ch, acc) => ch === 'google' ? (/ukr/i.test(acc || '') ? 'ukr3d' : 'easy') : META_CH.has(ch) ? 'meta' : 'none';
  const ACC_LBL = { all: 'Усі', easy: 'EASY', ukr3d: 'Ukr3d', meta: 'Meta (FB+IG)', none: 'Без реклами' };
  const CLS_LBL = { all: 'Усі', mkt: 'Маркетинг', non: 'Не маркетинг', unk: 'Не визначено' };
  const cls = (us, uc, sname, ch, t) => window.MktSplit ? MktSplit.classify(us, uc, sname, ch, t) : 'unk';

  function initRoi() {
    const t = today();
    _roi = Object.assign({ mode: 'month', day: addDays(t, -1), from: addDays(t, -6), to: t, month: t.slice(0, 7), year: t.slice(0, 4) }, lsGet(ROI_LS, {}));
    _roiSort = lsGet(ROI_SORT_LS, _roiSort);
    const ys = $('roi-year');
    if (ys) {
      const years = new Set([t.slice(0, 4)]);
      monthsWithCohort().forEach(m => years.add(m.month.slice(0, 4)));
      ys.innerHTML = [...years].sort().reverse().map(y => `<option>${y}</option>`).join('');
      if (![...years].includes(_roi.year)) _roi.year = t.slice(0, 4);
    }
    const set = (id, v) => { const e = $(id); if (e) { e.value = v; e.max = id === 'roi-month' ? t.slice(0, 7) : (id === 'roi-year' ? '' : t); } };
    set('roi-day', _roi.day); set('roi-from', _roi.from); set('roi-to', _roi.to); set('roi-month', _roi.month); set('roi-year', _roi.year);
    const upd = () => { lsSet(ROI_LS, _roi); syncRoiCtl(); renderRoi(); };
    document.querySelectorAll('#roi-mode button').forEach(b => b.onclick = () => { _roi.mode = b.dataset.m; upd(); });
    [['roi-day', 'day'], ['roi-from', 'from'], ['roi-to', 'to'], ['roi-month', 'month'], ['roi-year', 'year']].forEach(([id, k]) => {
      const e = $(id); if (e) e.onchange = () => { if (e.value) { _roi[k] = e.value; upd(); } };
    });
    document.querySelectorAll('.roi-in[data-for="range"] a[data-q]').forEach(a => a.onclick = ev => {
      ev.preventDefault(); _roi.to = t; _roi.from = addDays(t, -(+a.dataset.q - 1));
      $('roi-from').value = _roi.from; $('roi-to').value = _roi.to; upd();
    });
    document.querySelectorAll('.roi-tbl th[data-k]').forEach(th => th.onclick = ev => {
      if (ev.target.classList.contains('roi-i')) return;
      const k = th.dataset.k;
      _roiSort = _roiSort.k === k ? { k, dir: -_roiSort.dir } : { k, dir: (k === 'ch' || k === 'name') ? 1 : -1 };
      lsSet(ROI_SORT_LS, _roiSort); renderRoi();
    });
    // v5.2: фільтр — канали (мультивибір), «лише з витратами», пошук
    const fl = lsGet(ROI_F_LS, null);
    if (fl && typeof fl === 'object') _roiF = { ch: Array.isArray(fl.ch) ? fl.ch : [], paid: !!fl.paid, q: fl.q || '',
      acc: ACC_LBL[fl.acc] ? fl.acc : 'all', cls: CLS_LBL[fl.cls] ? fl.cls : 'all', utm: ['yes', 'no'].includes(fl.utm) ? fl.utm : 'all' };
    const fUpd = () => { lsSet(ROI_F_LS, _roiF); syncSeg(); renderRoi(); };
    // v7.0: акаунт (EASY / Ukr3d / Meta) і клас ліда (маркетинг / ні)
    const syncSeg = () => {
      document.querySelectorAll('#roi-acc button').forEach(b => b.classList.toggle('on', b.dataset.v === _roiF.acc));
      document.querySelectorAll('#roi-cls button').forEach(b => b.classList.toggle('on', b.dataset.v === _roiF.cls));
      document.querySelectorAll('#roi-utm button').forEach(b => b.classList.toggle('on', b.dataset.v === (_roiF.utm || 'all')));
    };
    document.querySelectorAll('#roi-acc button').forEach(b => b.onclick = () => { _roiF.acc = b.dataset.v; fUpd(); });
    document.querySelectorAll('#roi-cls button').forEach(b => b.onclick = () => { _roiF.cls = b.dataset.v; fUpd(); });
    document.querySelectorAll('#roi-utm button').forEach(b => b.onclick = () => { _roiF.utm = b.dataset.v; fUpd(); });   // v7.48
    syncSeg();
    // v7.0: клік по рядку — деталізація по днях / місяцях
    const tbd = $('mkt-leadgen-roi-table');
    if (tbd) tbd.onclick = ev => {
      const tr = ev.target.closest('tr[data-rk]'); if (!tr || ev.target.closest('a')) return;
      const k = tr.dataset.rk;
      if (ev.target.closest('.roi-nm')) { _roiDl.has(k) ? _roiDl.delete(k) : _roiDl.add(k); renderRoi(); return; }   // v7.34
      _roiOpen.has(k) ? _roiOpen.delete(k) : _roiOpen.add(k); renderRoi();
    };
    const pc = $('roi-paid'); if (pc) { pc.checked = _roiF.paid; pc.onchange = () => { _roiF.paid = pc.checked; fUpd(); }; }
    const q = $('roi-q');
    if (q) { q.value = _roiF.q; let t; q.oninput = () => { clearTimeout(t); t = setTimeout(() => { _roiF.q = q.value.trim(); fUpd(); }, 200); }; }
    const rs = $('roi-reset');
    if (rs) rs.onclick = ev => { ev.preventDefault(); _roiF = { ch: [], paid: false, q: '', acc: 'all', cls: 'all', utm: 'all' }; if (pc) pc.checked = false; if (q) q.value = ''; fUpd(); };
    const chips = $('roi-chips');
    if (chips) chips.onclick = ev => {
      const b = ev.target.closest('.roi-chip'); if (!b) return;
      const c = b.dataset.ch;
      if (c === '*') _roiF.ch = [];
      else if (ev.altKey || ev.metaKey || ev.ctrlKey) _roiF.ch = [c];          // Alt/Cmd/Ctrl+клік — тільки цей канал
      else _roiF.ch = _roiF.ch.includes(c) ? _roiF.ch.filter(x => x !== c) : _roiF.ch.concat(c);
      fUpd();
    };
    const ri = $('roi-roas-i');
    if (ri) ri.onclick = ev => { ev.stopPropagation(); const d = $('roi-info'); if (d) { d.open = !d.open; if (d.open) d.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } };
    syncRoiCtl();
  }

  function syncRoiCtl() {
    document.querySelectorAll('#roi-mode button').forEach(b => b.classList.toggle('on', b.dataset.m === _roi.mode));
    document.querySelectorAll('.roi-in').forEach(e => e.classList.toggle('on', e.dataset.for === _roi.mode));
  }

  // v7.27: кампанія з витратами і ≥30 сеансами, але без угод у CRM. Якщо GA4 бачить ключові події (дзвінки/форми),
  // а CRM — жодної угоди з цією utm_campaign → мітки губляться («UTM не доходить»). Якщо і GA4 — 0 подій,
  // то з мітками все гаразд: кампанія просто не дала жодної заявки (ROAS 0% — справжній).
  const noCrm = r => r.cost && !r.deals && (r.ses || 0) >= 30;
  const noUtmRow = r => noCrm(r) && !(r.ke === 0);
  const noConvRow = r => noCrm(r) && r.ke === 0;

  // v7.39: пошук угоди за ID (поле «Пошук» у ROI): картка угоди — звідки прийшла, куди віднесена на дашборді, чи в ROMI
  let _hlDeal = null;
  function findDeal(id) {
    for (const m of monthsWithCohort()) {
      const d = (m.cohort.campaignDeals || []).find(x => x.id === id);
      if (d) { const sn = {}; (m.cohort.bySource || []).forEach(s => { if (s.key && s.key !== '—') sn[s.key] = s.name; }); return { d, month: m.month, srcNames: sn }; }
    }
    return null;
  }
  function renderDealHit(id) {
    let box = $('roi-deal-hit');
    if (!box) { const n = $('mkt-leadgen-roi-note'); if (!n) return; n.insertAdjacentHTML('afterend', '<div id="roi-deal-hit"></div>'); box = $('roi-deal-hit'); }
    if (!id) { box.innerHTML = ''; _hlDeal = null; return; }
    const hit = findDeal(id), avail = monthsWithCohort().filter(m => m.cohort.campaignDeals).map(m => m.month);
    if (!hit) {
      box.innerHTML = `<div class="roi-hit"><b>Угоду #${esc(id)} не знайдено.</b> У дашборді є лише угоди «в роботі + успішні» (без закритих провалом), створені в ${avail.length ? avail[0] + ' … ' + avail[avail.length - 1] : '—'}. Закриті провалом угоди й старші місяці (до «Backfill CRM Monthly History») у списках відсутні.</div>`;
      return;
    }
    const { d, month, srcNames } = hit, c = channelOf(d.us, d.s, srcNames);
    const ads = adsCost(month + '-01', lastDay(month)), nm = bxKey(c, d.uc, ads);
    const klass = cls(d.us, d.uc, srcNames[d.s] || d.s, c.ch, d.t || '');
    const cost = c.ch === 'google' && nm ? ((ads.map || {})[c.acc + '|' + nm] || {}).cost : null;
    const romi = d.t === 'k' ? `<span style="color:${R}">ні</span> — клієнт-«слон» (WON ≥ 1 млн ₴ за 12 міс.): такі угоди виключені з таблиці ROI й ROMI, навіть з рекламною UTM`
      : !d.w ? 'ще ні — угода в роботі (у ROMI потрапляє лише WON)'
      : c.ch === 'google' ? (cost ? `<span style="color:${GD}">так</span> — кампанія мала ${fmt(cost)} ₴ витрат у ${month}` : `<span style="color:${R}">ні</span> — у ${month} для кампанії немає витрат в Ads${isStopped(nm) ? ' (кампанія зупинена)' : ''}`)
      : META_CH.has(c.ch) ? 'так, якщо кампанія є в Meta Ads API за цей місяць' : 'ні — не рекламний канал (немає вартості)';
    const link = /^https?:\/\/\S+$/.test(BX_DEAL), CL = { mkt: 'від маркетингу', non: 'не від маркетингу', unk: 'не визначено' };
    _hlDeal = d.id;
    box.innerHTML = `<div class="roi-hit">
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline">
        <b style="font-size:12px">Угода ${link ? `<a href="${BX_DEAL}${d.id}/" target="_blank" rel="noopener">#${d.id}</a>` : '#' + d.id}</b>
        ${d.t === 'k' ? '' : `<a href="#" id="roi-hit-go">показати в таблиці ROI за ${month} →</a>`}
      </div>
      <div class="roi-hit-g">
        <span>Створена</span><b>${d.d.split('-').reverse().join('.')}</b>
        ${d.cl ? `<span>Закрита</span><b>${d.cl.split('-').reverse().join('.')} · ${Math.max(0, Math.round((new Date(d.cl) - new Date(d.d)) / 864e5))} дн. від створення</b>` : ''}
        <span>Стадія</span><b>${esc(d.st || '—')} · ${stLbl(d)}</b>
        <span>Сума</span><b>${fmt(d.sum)} ₴</b>
        <span>Тип</span><b>${d.t === 'k' ? '«слон» (ключовий клієнт)' : d.t === 'r' ? 'повторна (клієнт вже купував)' : 'перша угода клієнта'}${d.nq ? ' · дубль/тест' : ''}</b>
        <span>UTM</span><b>${d.us || d.uc ? `source=${esc(d.us || '—')} · campaign=${esc(d.uc || '—')}` : 'немає'}</b>
        <span>Джерело в CRM</span><b>${esc(srcNames[d.s] || d.s || '—')}</b>
        <span>На дашборді</span><b>канал «${esc(c.ch)}»${c.acc ? ' / ' + esc(c.acc) : ''}${nm ? ' · кампанія ' + esc(nm) : ''} · ${CL[klass] || klass}</b>
        <span>У ROAS / ROMI</span><b style="font-weight:500">${romi}</b>
      </div></div>`;
    const go = $('roi-hit-go');
    if (go) go.onclick = ev => {
      ev.preventDefault();
      const [y, m] = month.split('-'), ys = $('ysel'), ms = $('msel');
      _roiDl.add(c.ch + '|' + c.acc + '|' + nm);
      if (ys && ms && window.GlobalPeriod) { ys.value = y; ms.value = String(+m - 1); if (window.setY) setY(y); if (window.setM) setM(String(+m - 1)); }
      else { const i = $('roi-month'), b = document.querySelector('#roi-mode button[data-m="month"]'); if (i) { i.value = month; i.dispatchEvent(new Event('change')); } if (b) b.click(); }
      setTimeout(() => { const el = document.querySelector('.roi-ddt tr.hl'); if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 400);
    };
  }

  function renderRoi() {
    const el = $('mkt-leadgen-roi'); if (!el || !_roi) return;
    const [from, to] = roiRange();
    const bx = bitrixRows(from, to), ads = adsCost(from, to);
    const rows = {};
    const row = (ch, acc, name) => {
      const k = ch + '|' + acc + '|' + name;
      return rows[k] || (rows[k] = { k, ch, acc, name, deals: 0, q: 0, a: 0, qMiss: 0, exp: 0, won: 0, wonSum: 0, cost: null, clicks: null, cd: 0, cw: 0, cws: 0,
        cl: { mkt: 0, non: 0, unk: 0 }, b: {} });
    };
    // v7.0: деталізація — по днях для періоду до 45 днів, інакше по місяцях
    const span = (new Date(to) - new Date(from)) / 864e5 + 1, byDay = span <= 45;
    const bk = d => byDay ? d : d.slice(0, 7);
    const B = (x, d) => x.b[bk(d)] || (x.b[bk(d)] = { n: 0, w: 0, ws: 0, cost: 0, ses: 0 });
    const accOf = ads.accOf || {};
    // v7.10: угоди клієнтів-«слонів» — окремим рядком «… · «слон»» без вартості: їхня виручка не потрапляє в ROAS/ROMI кампанії
    const keyOf = r => { const c = channelOf(r.us, r.s, bx.srcNames); const n = bxKey(c, r.uc, ads); const x = row(c.ch, slonAcc(c.acc, r.t === 'k'), n); x._c = c; return x; };
    bx.rows.forEach(r => {
      const x = keyOf(r); x.deals += r.n; x.exp += r.e; x.won += r.w; x.wonSum += r.ws;
      // v7.33: кваліфіковані / в роботі + успішні (рядки старих місяців без цих полів — після «Backfill CRM Monthly History»)
      if (r.q == null) x.qMiss += r.n; else { x.q += r.q; x.a += r.a || 0; }
      x.cl[cls(r.us, r.uc, bx.srcNames[r.s] || r.s, x.ch, r.t)] += r.n;
      if (r.d) { const b = B(x, r.d); b.n += r.n; b.w += r.w; b.ws += r.ws; }
    });
    // v7.34: ID угод «в роботі + успішні» — до того ж рядка, що й агрегати
    bx.deals.forEach(r => { const x = keyOf({ us: r.us, uc: r.uc, s: r.s, t: r.t || '' }); (x.dl || (x.dl = [])).push(r); });
    // CPL/CAC/ROAS рахуємо лише за дні, де є вартість Ads — інакше річні угоди
    // ділились би на 30-денну вартість і ROAS виходив би завищеним.
    const partial = ads.partial && ads.cFrom && ads.cFrom <= ads.cTo;
    const cbx = partial ? bitrixRows(ads.cFrom, ads.cTo) : bx;
    const cmpOk = !(partial && cbx.gaps.length);
    cbx.rows.forEach(r => { const x = keyOf(r); x.cd += r.n; x.cw += r.w; x.cws += r.ws; });
    Object.values(ads.map).forEach(a => {
      if (!(a.cost > 0 || a.clicks > 0) || !segOkCamp(a.camp)) return;   // v7.52: сегмент — за назвою кампанії
      const x = row('google', a.acc || 'EASY', a.camp);
      x.cost = (x.cost || 0) + a.cost; x.clicks = (x.clicks || 0) + a.clicks;
    });
    googleDaily(from, to).forEach(r => { const x = rows['google|' + (r.acc || 'EASY') + '|' + r.camp]; if (x) B(x, r.d).cost += r.cost; });
    // v7.0: витрати Meta (Facebook + Instagram) — до рядка Bitrix з тією ж назвою або ID кампанії в utm_campaign,
    // інакше окремий рядок «meta / акаунт»
    const md = metaDaily(from, to).filter(m => segOkCamp(m.camp)), metaOk = !!(_meta && _meta.rows);
    if (md.length) {
      const fb = Object.values(rows).filter(r => META_CH.has(r.ch) && r.name && !/«слон»/.test(r.acc));
      const byName = {}; fb.forEach(r => { const l = r.name.toLowerCase(); if (!byName[l] || r.deals > byName[l].deals) byName[l] = r; });
      md.forEach(m => {
        const x = byName[(m.camp || '').toLowerCase()] || byName[String(m.cid)] || row('meta', m.acc || 'Meta', m.camp || m.cid);
        x.cost = (x.cost || 0) + m.cost; x.clicks = (x.clicks || 0) + m.clk; x.metaLead = (x.metaLead || 0) + m.lead + m.msg;
        B(x, m.d).cost += m.cost;
      });
    }
    // v5.1: сеанси з GA4 (source → канал, utm_campaign) — для колонок «Сеанси» і «CR»
    const sesMap = {}, keMap = {}, sesB = {}, NOCAMP = new Set(['', '(not set)', '(organic)', '(direct)', '(referral)', '(none)']);
    if (_ga && _ga.traffic) _ga.traffic.forEach(t => {
      if (t.d < from || t.d > to || NOCAMP.has(t.c)) return;
      const k = channelOf(t.s, '', {}).ch + '|' + campOf(t.c); sesMap[k] = (sesMap[k] || 0) + t.ses; keMap[k] = (keMap[k] || 0) + (t.ke || 0);
      (sesB[k] || (sesB[k] = {}))[bk(t.d)] = ((sesB[k] || {})[bk(t.d)] || 0) + t.ses;
    });
    const gaOk = !!(_ga && _ga.traffic);
    // v7.1: сеанси GA4 не знають акаунта — якщо однакова назва кампанії є і в EASY, і в Ukr3d, рядку Ukr3d сеанси не приписуємо
    const easyNames = new Set(Object.values(rows).filter(r => r.ch === 'google' && !/ukr/i.test(r.acc)).map(r => r.name));
    Object.values(rows).forEach(r => {
      r.ses = gaOk && r.name && !NOCAMP.has(r.name) && !/«слон»/.test(r.acc) && !(r.ch === 'google' && /ukr/i.test(r.acc) && easyNames.has(r.name)) ? (sesMap[r.ch + '|' + r.name] || 0) : null; r.cr = r.ses ? r.deals / r.ses * 100 : null;
      r.ke = r.ses != null ? (keMap[r.ch + '|' + r.name] || 0) : null;   // v7.27: ключові події GA4 (дзвінки, форми) цієї кампанії
      if (r.ses) Object.entries(sesB[r.ch + '|' + r.name] || {}).forEach(([b, v]) => { (r.b[b] || (r.b[b] = { n: 0, w: 0, ws: 0, cost: 0, ses: 0 })).ses += v; });
      // клас рядка — за більшістю угод; рядок лише з витратами = реклама → маркетинг
      const c = r.cl; r.cls = (c.mkt + c.non + c.unk) ? Object.keys(c).sort((a, b) => c[b] - c[a])[0] : 'mkt';
      r.ag = accGroup(r.ch, r.acc);
    });
    const siteDeals = bx.rows.reduce((s, r) => { const c = channelOf(r.us, r.s, bx.srcNames).ch; return s + ((r.us || r.uc || c === 'сайт' || c === 'форма') ? r.n : 0); }, 0);
    // v7.11: угоди клієнтів-«слонів» (клієнт №1 тощо) з таблиці ROI прибрано повністю — менеджери можуть помилково
    // ставити їм рекламні UTM / джерела; у таблиці лишається тільки підсумок у примітці
    const slon = Object.values(rows).filter(r => /«слон»/.test(r.acc));
    const slonN = slon.reduce((s, r) => s + r.deals, 0), slonWs = slon.reduce((s, r) => s + r.wonSum, 0);
    const slonA = slon.reduce((s, r) => s + (r.a || 0), 0), slonW = slon.reduce((s, r) => s + r.won, 0);   // v7.49: для звірки з воронкою
    slon.forEach(r => delete rows[r.k]);
    const arr = Object.values(rows).filter(r => r.deals || r.cost).map(r => Object.assign(r, {
      cpl: cmpOk && r.cost && r.cd ? r.cost / r.cd : null,
      cac: cmpOk && r.cost && r.cw ? r.cost / r.cw : null,
      roas: cmpOk && r.cost ? r.cws / r.cost * 100 : null,
      romiR: cmpOk && r.cost ? (r.cws - r.cost) / r.cost * 100 : null,
      romiM: cmpOk && r.cost ? (r.cws * marginPct() / 100 - r.cost) / r.cost * 100 : null,
    }));
    // ── v5.2: фільтр по каналах / витратах / пошуку ──
    const allRows = arr.length;
    const chStat = {};
    arr.forEach(r => { const c = chStat[r.ch] || (chStat[r.ch] = { ch: r.ch, rows: 0, deals: 0, cost: 0 }); c.rows++; c.deals += r.deals; c.cost += r.cost || 0; });
    _roiF.ch.forEach(c => { if (!chStat[c]) chStat[c] = { ch: c, rows: 0, deals: 0, cost: 0 }; });
    const dealQ = /^\d{5,7}$/.test((_roiF.q || '').trim());   // v7.39: ID угоди — шукаємо угоду, таблицю не фільтруємо
    const sel = new Set(_roiF.ch), ql = dealQ ? '' : (_roiF.q || '').toLowerCase();
    const aF = _roiF.acc || 'all', cF = _roiF.cls || 'all', uF = _roiF.utm || 'all';
    const fArr = arr.filter(r => (!sel.size || sel.has(r.ch)) && (!_roiF.paid || r.cost) && (aF === 'all' || r.ag === aF) && (cF === 'all' || r.cls === cF)
      && (uF === 'all' || (uF === 'no' ? !r.name : !!r.name))   // v7.48: «без UTM» = угоди без utm_campaign/utm_source (рядки «без UTM»)
      && (!ql || (r.ch + ' ' + r.acc + ' ' + r.name).toLowerCase().includes(ql)));
    arr.length = 0; fArr.forEach(r => arr.push(r));
    const chipsEl = $('roi-chips');
    if (chipsEl) {
      const list = Object.values(chStat).sort((a, b) => (b.cost - a.cost) || (b.deals - a.deals) || a.ch.localeCompare(b.ch, 'uk'));
      chipsEl.innerHTML = `<button type="button" class="roi-chip all${sel.size ? '' : ' on'}" data-ch="*">Усі<span class="n">${allRows}</span></button>` +
        list.map(c => `<button type="button" class="roi-chip${sel.has(c.ch) ? ' on' : ''}" data-ch="${c.ch.replace(/"/g, '&quot;')}" title="${c.rows} рядків · ${c.deals} нових угод${c.cost ? ' · витрати ' + fmt(c.cost) + ' грн' : ''}. Клік — додати/прибрати; Alt/Cmd+клік — тільки цей канал">${c.ch}<span class="n">${c.deals}</span></button>`).join('');
    }
    const filtered = sel.size || _roiF.paid || ql || aF !== 'all' || cF !== 'all' || uF !== 'all';
    const rsEl = $('roi-reset'); if (rsEl) rsEl.style.display = filtered ? '' : 'none';

    const { k, dir } = _roiSort;
    const val = r => k === 'ch' ? (r.ch + ' ' + r.acc).toLowerCase() : k === 'name' ? (r.name || '￿').toLowerCase() : r[k];
    arr.sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va == null && vb == null) return b.wonSum - a.wonSum;
      if (va == null) return 1; if (vb == null) return -1;   // порожні — завжди внизу
      const c = typeof va === 'string' ? va.localeCompare(vb, 'uk') : va - vb;
      return c * dir || (b.wonSum - a.wonSum);
    });
    document.querySelectorAll('.roi-tbl th[data-k]').forEach(th => {
      const old = th.querySelector('.arr'); if (old) old.remove();
      if (th.dataset.k === k) th.insertAdjacentHTML('beforeend', `<span class="arr">${dir > 0 ? '▲' : '▼'}</span>`);
    });

    renderDealHit(dealQ ? _roiF.q.trim() : null);   // v7.39
    // Примітка: період + звідки вартість і наскільки точна
    const note = $('mkt-leadgen-roi-note');
    const fmtD = d => d.split('-').reverse().join('.');
    const per = from === to ? fmtD(from) : `${fmtD(from)} – ${fmtD(to)}`;
    let costNote;
    if (ads.mode === 'ga') costNote = `Вартість — Google Ads через <b>Google Analytics</b>, точно по днях (${(() => { const a = [...new Set(Object.values(ads.accOf || {}))].filter(x => x !== 'GA'); return a.length ? 'акаунт ' + a.join(', ') : 'акаунт Ads, прив\'язаний до GA'; })()})${ads.partial ? `; ⚠ є за ${fmtD(ads.dMin)} – ${fmtD(ads.dMax)}` : ''}. Сеанси — GA4.`;
    else if (ads.mode === 'daily') costNote = `Вартість — Google Ads (акаунт EASY) по днях${ads.scale !== 1 ? ' (⚠ скрипт пише в тисячах — ×1000)' : ''}${ads.partial ? `; ⚠ щоденні дані є лише за ${fmtD(ads.dMin)} – ${fmtD(ads.dMax)}` : ''}.`;
    else if (ads.mode === 'approx') costNote = `Вартість — Google Ads (акаунт EASY), <b>≈ наближено</b>: 30-денна вартість кампанії × частка кліків періоду${ads.scale !== 1 ? '; скрипт пише в тисячах — ×1000' : ''}${ads.partial ? `; ⚠ дані Ads є лише за ${fmtD(ads.fMin)} – ${fmtD(ads.fMax)}, решта періоду без вартості` : ''}. Точно по днях — коли скрипт Ads заповнюватиме лист «campaigns».`;
    else if (ads.mode === 'out') costNote = `Вартості Google Ads за цей період немає (є лише ${fmtD(ads.fMin)} – ${fmtD(ads.fMax)}) — показана тільки Bitrix-частина.`;
    else costNote = 'Вартості Google Ads немає — показана тільки Bitrix-частина.';
    if (partial) costNote += cmpOk ? ` <b>CPL / CAC / ROAS — лише за ${fmtD(ads.cFrom)} – ${fmtD(ads.cTo)}</b> (дні з вартістю), щоб угоди й витрати були за той самий період.`
      : ` CPL / CAC / ROAS не показані: за дні з вартістю ще немає розбивки угод по днях.`;
    if (note) note.innerHTML = `<b>${per}</b> · Угоди/виручка — Bitrix24, створені в періоді. ${costNote} ${metaOk ? `Витрати Facebook/Instagram — Meta Ads API${md.length ? '' : ' (за період витрат немає)'}.` : 'Витрат Facebook/Instagram поки немає (Meta API не підключено).'} Клік по рядку — деталізація ${byDay ? 'по днях' : 'по місяцях'}.` +
      (slonN ? ` <span title="Клієнти з WON ≥ 1 млн ₴ за 12 міс (у т.ч. клієнт №1) + ручний список KEY_ACCOUNT_IDS — завжди «не маркетинг», хоч би яке джерело чи UTM стояли в угоді">🐘 Угоди ключових клієнтів («слонів», у т.ч. клієнт №1) виключено з таблиці: <b>${slonN}</b> угод (з них в роботі + успішні <b>${slonA}</b>, WON <b>${slonW}</b> на <b>${fmt(slonWs)} ₴</b>) — тому підсумки таблиці менші за воронку вгорі на ці числа.</span>` : '') +
      (bx.gaps.length ? ` <span style="color:${R}">⚠ Для ${bx.gaps.join(', ')} ще немає розбивки по днях — запусти один раз «Backfill CRM Monthly History».</span>` : '');
    if (note) { let h = null; try { h = utmHealth(); } catch (e) { console.warn(e); } if (h && h.drop) note.insertAdjacentHTML('afterbegin', utmHealthHtml(h)); }

    const tb = $('mkt-leadgen-roi-table'); if (!tb) return;
    const rc = v => v == null ? 'var(--tl)' : v >= 300 ? GD : v >= 100 ? WH : R;
    const mc = v => v == null ? 'var(--tl)' : v >= 0 ? GD : R;
    const romiTxt = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(0) + '%';
    const td = (v, bold, color) => `<td class="r"${bold || color ? ` style="${bold ? 'font-weight:700;' : ''}${color ? 'color:' + color : ''}"` : ''}>${v}</td>`;
    const CLS_C = { mkt: G, non: RT, unk: '#9aa3ad' };
    // v7.33: «Кваліфіковані» і «В роботі + успішні» + частка від нових угод
    const qaTd = (r, f) => {
      if (r.qMiss >= r.deals) return `<td class="r" style="color:var(--tl)" title="Для цього періоду ще немає розбивки — запусти «Backfill CRM Monthly History»">—</td>`;
      const v = r[f], base = f === 'q' ? r.deals : r.q, p = base ? Math.round(v / base * 100) : null;
      const t = (f === 'q' ? 'Кваліфіковані: нові угоди без дублів/тестів і відмов «не лід» (спам, помилкові, недодзвон)' : 'В роботі + успішні: кваліфіковані, що не закриті як провал') +
        (p != null ? ` — ${p}% від ${f === 'q' ? 'нових угод' : 'кваліфікованих'}` : '') + (r.qMiss ? ` · ⚠ без розбивки ще ${r.qMiss} угод (старі місяці)` : '');
      return `<td class="r" title="${t}">${v}${p != null ? `<span style="color:var(--tl);font-size:9px;margin-left:3px">${p}%</span>` : ''}${r.qMiss ? '*' : ''}</td>`;
    };
    // v7.34: провал до ID угод (в роботі + успішні / WON)
    const dealList = r => {
      const L = (r.dl || []).slice().sort((a, b) => (b.w || 0) - (a.w || 0) || (+isPaid(b)) - (+isPaid(a)) || b.sum - a.sum || b.d.localeCompare(a.d));
      if (!L.length) return `<tr class="roi-dd"><td colspan="16" style="color:var(--tl)">${bx.dealsOk ? 'Угод «в роботі + успішні» за період немає' : 'Для цього періоду ще немає списку угод — запусти «Backfill CRM Monthly History»'}</td></tr>`;
      const wN = L.filter(d => d.w).length, link = /^https?:\/\/\S+$/.test(BX_DEAL);
      // v7.35: список = угоди колонки «Очік. сума» (усі, крім закритих провалом); сума списку = «Очік. сума»
      const sumAll = L.reduce((t, d) => t + (d.sum || 0), 0), sumW = L.filter(d => d.w).reduce((t, d) => t + (d.sum || 0), 0), nqN = L.filter(d => d.nq).length;
      const PL = L.filter(isPaid), sumP = PL.reduce((t, d) => t + (d.sum || 0), 0);   // v7.52: оплачені (передоплата і далі)
      return `<tr class="roi-dd"><td colspan="16"><div style="font-size:10px;color:var(--tl);margin:2px 0 4px">Угоди колонки «Очік. сума» (в роботі + успішні): <b>${L.length}</b> на <b>${fmt(sumAll)} ₴</b> · з них WON <b>${wN}</b> на <b>${fmt(sumW)} ₴</b>${PL.length ? `, оплачено <b>${PL.length}</b> на <b>${fmt(sumP)} ₴</b>` : ''}, в роботі <b>${L.length - wN - PL.length}</b> на <b>${fmt(sumAll - sumW - sumP)} ₴</b>${nqN ? ` · ${nqN} — дубль/тест без провалу (не в «Кваліфіковані»)` : ''}${bx.dealsOk ? '' : ' · ⚠ за частину періоду списку ще немає (Backfill)'}</div>
        <table class="roi-ddt"><thead><tr><th>ID угоди</th><th>Створена</th><th>Закрита</th><th class="r" title="Від створення до закриття (WON)">Днів</th><th>Стадія</th><th class="r">Сума</th><th>Статус</th></tr></thead><tbody>` +
        L.map(d => `<tr${d.id === _hlDeal ? ' class="hl"' : ''}${d.nq ? ' style="opacity:.6"' : ''}><td>${link ? `<a href="${BX_DEAL}${d.id}/" target="_blank" rel="noopener">${d.id}</a>` : d.id}</td><td>${d.d.slice(8) + '.' + d.d.slice(5, 7)}</td><td>${d.cl ? d.cl.slice(8) + '.' + d.cl.slice(5, 7) + (d.cl.slice(0, 4) !== d.d.slice(0, 4) ? '.' + d.cl.slice(2, 4) : '') : (d.w ? '<span style="color:var(--tl)" title="Дата закриття з\'явиться після оновлення даних">—</span>' : '')}</td><td class="r">${d.cl ? Math.max(0, Math.round((new Date(d.cl) - new Date(d.d)) / 864e5)) : ''}</td><td>${d.st || '—'}</td><td class="r">${fmt(d.sum)}</td>
          <td>${stLbl(d)}${d.t === 'r' ? ' <span style="color:var(--tl)">· повторна</span>' : ''}${d.nq ? ' <span style="color:var(--tl)">· дубль/тест</span>' : ''}</td></tr>`).join('') + `</tbody></table></td></tr>`;
    };
    const drill = r => {
      const ks = Object.keys(r.b).sort(); if (!ks.length) return '';
      const mx = Math.max(...ks.map(b => r.b[b].n), 1);
      return `<tr class="roi-dd"><td colspan="16"><table class="roi-ddt"><thead><tr><th>${byDay ? 'День' : 'Місяць'}</th><th class="r">Вартість</th><th class="r">Сеанси</th><th class="r">Нових угод</th><th></th><th class="r">CPL</th><th class="r">WON</th><th class="r">WON сума</th><th class="r">ROAS</th></tr></thead><tbody>` +
        ks.map(b => { const v = r.b[b]; return `<tr><td>${byDay ? b.slice(8) + '.' + b.slice(5, 7) : b}</td><td class="r">${v.cost ? fmt(v.cost) : '—'}</td><td class="r">${v.ses ? fmt(v.ses) : '—'}</td><td class="r">${v.n}</td>
          <td style="width:90px"><div style="height:6px;border-radius:3px;background:${WH};width:${Math.max(2, v.n / mx * 100)}%"></div></td>
          <td class="r">${v.cost && v.n ? fmt(v.cost / v.n) : '—'}</td><td class="r">${v.w}</td><td class="r">${fmt(v.ws)}</td><td class="r">${v.cost ? (v.ws / v.cost * 100).toFixed(0) + '%' : '—'}</td></tr>`; }).join('') +
        `</tbody></table></td></tr>`;
    };
    tb.innerHTML = arr.length ? arr.map(r => `<tr data-rk="${r.k.replace(/"/g, '&quot;')}" class="roi-row${_roiOpen.has(r.k) ? ' open' : ''}" title="Клік — деталізація ${byDay ? 'по днях' : 'по місяцях'}">
        <td><span class="roi-cls" style="background:${CLS_C[r.cls]}" title="${CLS_LBL[r.cls]} (правила data/marketing_rules.json)"></span><span class="roi-ch">${r.ch}</span>${r.acc ? `<span class="roi-acc"> / ${r.acc}</span>` : ''}</td>
        <td style="font-weight:500"><span class="roi-nm${_roiDl.has(r.k) ? ' on' : ''}" title="Клік — угоди колонки «Очік. сума»: в роботі + WON (ID у CRM)">${r.name || '<span style="color:var(--tl)">без UTM</span>'}${r.dl ? `<span class="roi-dln">${r.dl.length}</span>` : ''}</span>${r.ch === 'google' && isStopped(r.name) ? '<span style="margin-left:5px;font-size:9px;font-weight:600;color:#7b857f;background:#eef1ec;border-radius:6px;padding:0 5px" title="Кампанія зупинена (підтверджено маркетологом 24.11) — угоди приходять пізніше за кліком">зупинена</span>' : ''}${noUtmRow(r) ? ` <span class="roi-nu" title="На рекламу витрачено ${fmt(r.cost)} грн, ${fmt(r.ses)} сеансів${r.ke ? ` і ${fmt(r.ke)} ключових подій у GA4 (дзвінки / форми)` : ''}, але жодна угода в Bitrix24 не має utm_campaign=${r.name}. Найімовірніше, мітки губляться дорогою (немає Final URL suffix / коллтрекінг не передає UTM) — ROAS тут занижений до 0%, реальні угоди потрапляють у «без UTM».">⚠ UTM не доходить у CRM</span>` : ''}${noConvRow(r) ? ` <span class="roi-nu" style="background:#eef1ec;color:#5f6b66" title="${fmt(r.ses)} сеансів за ${fmt(r.cost)} грн, але 0 ключових подій і в GA4 (жодного дзвінка чи форми), і 0 угод у CRM. З UTM усе гаразд — кампанія не дала заявок, ROAS 0% справжній. Варто переглянути оголошення / посадкову сторінку / ключові слова.">○ 0 заявок (і в GA4)</span>` : ''}</td>
        ${td(r.cost != null ? fmt(r.cost) : '—')}${td(r.ses != null ? fmt(r.ses) : '—')}${td(r.deals)}${qaTd(r, 'q')}${qaTd(r, 'a')}${td(r.cr != null ? r.cr.toFixed(1) + '%' : '—')}${td(r.cpl != null ? fmt(r.cpl) : '—')}${td(fmt(r.exp))}
        ${td(r.won)}${td(fmt(r.wonSum), true)}${td(r.cac != null ? fmt(r.cac) : '—')}
        ${noUtmRow(r) ? '<td class="r" style="color:var(--tl)" title="Не рахується: угоди цієї кампанії не мають UTM у Bitrix24">н/д</td>'.repeat(3)
          : td(r.roas != null ? r.roas.toFixed(0) + '%' : '—', true, rc(r.roas)) + td(romiTxt(r.romiR), true, mc(r.romiR)) + td(romiTxt(r.romiM), true, mc(r.romiM))}</tr>${_roiDl.has(r.k) ? dealList(r) : ''}${_roiOpen.has(r.k) ? drill(r) : ''}`).join('')
      : `<tr><td colspan="16" style="color:var(--tl);font-weight:400">${filtered ? 'Немає рядків за обраним фільтром' : 'Немає угод за ' + per}</td></tr>`;

    // Разом: угоди/суми — усі рядки; CPL/CAC/ROAS — лише рядки з вартістю (платний трафік)
    const tf = $('mkt-leadgen-roi-total');
    if (tf) {
      const S = (a, f) => a.reduce((s, r) => s + (r[f] || 0), 0);
      const paid = arr.filter(r => r.cost);
      const cost = S(paid, 'cost'), pd = cmpOk ? S(paid, 'cd') : 0, pw = cmpOk ? S(paid, 'cw') : 0, pws = S(paid, 'cws');
      const roas = cmpOk && cost ? pws / cost * 100 : null;
      const romiR = cmpOk && cost ? (pws - cost) / cost * 100 : null;
      const romiM = cmpOk && cost ? (pws * marginPct() / 100 - cost) / cost * 100 : null;
      tf.innerHTML = arr.length ? `<tr><td>${filtered ? 'Разом (фільтр)' : 'Разом'}</td><td style="font-weight:500;color:var(--tl)">${filtered ? arr.length + ' з ' + allRows : arr.length} рядків</td>
        ${td(cost ? fmt(cost) : '—')}${td(gaOk ? fmt(S(arr.filter(r => r.ses), 'ses')) : '—')}${td(S(arr, 'deals'))}${qaTd({ deals: S(arr, 'deals'), q: S(arr, 'q'), a: S(arr, 'a'), qMiss: S(arr, 'qMiss') }, 'q')}${qaTd({ deals: S(arr, 'deals'), q: S(arr, 'q'), a: S(arr, 'a'), qMiss: S(arr, 'qMiss') }, 'a')}<td class="r" title="Лише рядки з сеансами GA">${(() => { const w = arr.filter(r => r.ses); const sS = S(w, 'ses'); return sS ? (S(w, 'deals') / sS * 100).toFixed(1) + '%' : '—'; })()}</td>
        <td class="r" title="Лише платні рядки (з вартістю)">${cost && pd ? fmt(cost / pd) : '—'}</td>${td(fmt(S(arr, 'exp')))}
        ${td(S(arr, 'won'))}${td(fmt(S(arr, 'wonSum')))}
        <td class="r" title="Лише платні рядки (з вартістю)">${cost && pw ? fmt(cost / pw) : '—'}</td>
        <td class="r" style="color:${rc(roas)}" title="WON сума платних рядків ÷ вартість">${roas != null ? roas.toFixed(0) + '%' : '—'}</td>
        <td class="r" style="color:${mc(romiR)}" title="(WON сума − вартість) ÷ вартість, лише платні рядки">${romiTxt(romiR)}</td>
        <td class="r" style="color:${mc(romiM)}" title="(WON сума × маржа − вартість) ÷ вартість, лише платні рядки">${romiTxt(romiM)}</td></tr>` : '';
      // v6.3: що спотворює ROMI — витрати без угод з UTM і виручка кампаній без даних про витрати
      const noUtm = paid.filter(noUtmRow), noCost = arr.filter(r => !r.cost && r.ch === 'google' && r.name && r.wonSum && !/«слон»/.test(r.acc) && !isStopped(r.name) && !/^gmb/i.test(r.name));
      // v7.52: очікувана WON-виручка = WON + угоди на стадіях «оплачено» (передоплата і далі) платних рядків
      const pPaidL = paid.flatMap(r => r.dl || []).filter(isPaid);
      renderRomiKpi({ cost, pws, roas, romiR, romiM, paidRows: paid.length, filtered, cmpOk,
        pPaid: pPaidL.reduce((t, d) => t + (d.sum || 0), 0), pPaidN: pPaidL.length, pExp: S(paid, 'exp'),
        noUtmCost: S(noUtm, 'cost'), noUtmN: noUtm.length, noCostRev: S(noCost, 'wonSum'), noCostN: noCost.length,
        slon: { n: slonN, a: slonA, w: slonW, ws: slonWs, list: bx.deals.filter(d => d.t === 'k'), dealsOk: bx.dealsOk } });   // v7.50
    }
    try { renderLtvAds(from, to, sel, ql); } catch (e) { console.warn('[LTV ads]', e); }
    if (window.GA4View) { try { GA4View.render(_ga, from, to, { siteDeals }); } catch (e) { console.warn('[GA4View]', e); } }
    if (window.MktSplit) { try { MktSplit.render(api, from, to); } catch (e) { console.warn('[MktSplit]', e); } }
  }

  // v7.50: плитка «🐘 Ключові клієнти» (угоди «слонів» виключені з таблиці й ROMI) + провал до ID угод
  let _slonOpen = false;
  function slonTileHtml(sl) {
    if (!sl || !sl.n) return '';
    const exp = sl.list.reduce((t, d) => t + (d.sum || 0), 0);
    return `<div class="roi-k roi-slon${_slonOpen ? ' on' : ''}" id="roi-slon-t" title="Угоди ключових клієнтів (WON ≥ 1 млн ₴ за 12 міс., у т.ч. клієнт №1, + ручний список KEY_ACCOUNT_IDS), створені в періоді. Вони завжди «не маркетинг» і виключені з таблиці та ROMI. Клік — ID угод">
      <div class="l">🐘 Ключові клієнти</div><div class="v">${fmt(sl.ws)} ₴</div>
      <div class="s">WON <b>${sl.w}</b> · нових угод ${sl.n} · в роботі + WON ${sl.a}${exp ? ` (очік. ${fmt(exp)} ₴)` : ''} · <span style="color:#2A6FB0">${_slonOpen ? 'сховати' : 'ID угод ▾'}</span></div></div>`;
  }
  function slonListHtml(sl) {
    if (!sl || !sl.n || !_slonOpen) return '';
    const L = sl.list.slice().sort((a, b) => (b.w || 0) - (a.w || 0) || b.sum - a.sum || b.d.localeCompare(a.d));
    const link = /^https?:\/\/\S+$/.test(BX_DEAL), dm = x => x ? x.slice(8) + '.' + x.slice(5, 7) : '';
    if (!L.length) return `<div class="roi-slon-l">${sl.dealsOk ? 'Угод «в роботі + WON» у «слонів» за період немає' : 'Для цього періоду ще немає списку угод — запусти «Backfill CRM Monthly History»'}</div>`;
    return `<div class="roi-slon-l"><table class="roi-ddt"><thead><tr><th>ID угоди</th><th>Створена</th><th>Закрита</th><th class="r">Днів</th><th>Стадія</th><th class="r">Сума</th><th>Статус</th><th>Джерело / UTM</th></tr></thead><tbody>` +
      L.map(d => `<tr><td>${link ? `<a href="${BX_DEAL}${d.id}/" target="_blank" rel="noopener">${d.id}</a>` : d.id}</td><td>${dm(d.d)}</td><td>${dm(d.cl)}</td>
        <td class="r">${d.cl ? Math.max(0, Math.round((new Date(d.cl) - new Date(d.d)) / 864e5)) : ''}</td><td>${esc(d.st || '—')}</td><td class="r">${fmt(d.sum)}</td>
        <td>${stLbl(d)}</td><td style="color:var(--tl)">${esc([d.us, d.uc].filter(Boolean).join(' / ') || 'без UTM')}</td></tr>`).join('') +
      `</tbody></table><div style="font-size:9.5px;color:var(--tl);margin-top:3px">У списку — угоди «в роботі + WON» (${L.length}); ще ${Math.max(0, sl.n - L.length)} — закриті провалом або дублі.</div></div>`;
  }

  // ── 3a. v6.3: плитки ROMI над таблицею (платні рядки поточного фільтра) ──
  function renderRomiKpi(k) {
    const el = $('mkt-roi-kpi'); if (!el) return;
    const m = marginPct(), src = _pnl && _pnl.ytd && _pnl.ytd.gross_margin_pct ? `валова маржа P&L ${_pnl.ytd.period || 'з початку року'}: ${_pnl.ytd.gross_margin_pct}%` : 'P&L недоступний';
    const c = v => v == null ? 'var(--tl)' : v >= 0 ? GD : R;
    const sg = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(0) + '%';
    const tile = (l, v, sub, col, tip) => `<div class="roi-k" title="${tip || ''}"><div class="l">${l}</div><div class="v"${col ? ` style="color:${col}"` : ''}>${v}</div><div class="s">${sub || ''}</div></div>`;
    // v7.51: як рахуються витрати й виручка (рядок над плитками, у стилі попередження про ROMI)
    const info = `<div class="roi-ki">ℹ <b>Витрати на рекламу</b> — витрати Google Ads / Meta за дні вибраного періоду. ·
      <b>WON-виручка</b> — сума угод зі статусом «успішно закрита» (WON), яка зараховується до <b>місяця створення</b> кожної угоди, незалежно від дати її закриття.
      Показник за попередні місяці може збільшуватися в міру закриття раніше створених угод.</div>`;
    el.innerHTML = info +
      tile('Витрати на рекламу', k.cost ? fmt(k.cost) + ' ₴' : '—', `${k.paidRows} платних рядків${k.filtered ? ' (фільтр)' : ''}`) +
      tile('WON-виручка з реклами', fmt(k.pws) + ' ₴', 'угоди платних рядків, створені в періоді') +
      tile('WON-виручка з реклами (очікувана)', fmt(k.pws + (k.pPaid || 0)) + ' ₴',
        `WON ${fmt(k.pws)} + оплачені ${fmt(k.pPaid || 0)} ₴ (${k.pPaidN || 0} угод)`, null,
        'WON + угоди платних рядків на стадіях після оплати: передоплата / повна оплата, планування, 3D-модель готова, виробництво завершено, запит на відправку, спаковано, клієнт забрав (Роздріб/Магазин — відправка, упаковано, забрав, замовлено). Гроші за ними вже отримані, хоча угода ще не закрита. Для довідки: усі відкриті угоди платних рядків (колонка «Очік. сума») — ' + fmt(k.pExp || 0) + ' ₴.') +
      tile('ROAS', k.roas != null ? k.roas.toFixed(0) + '%' : '—', 'виручка ÷ витрати', null, 'WON сума ÷ вартість × 100%') +
      tile('ROMI по виручці', sg(k.romiR), '(виручка − витрати) ÷ витрати', c(k.romiR), 'Скільки виручки понад вкладене дає кожна гривня реклами') +
      tile('ROMI по марже', sg(k.romiM), `(виручка × ${m}% − витрати) ÷ витрати`, c(k.romiM), 'Окупність реклами з урахуванням маржі: > 0% — реклама окупилась по валовому прибутку') +
      `<div class="roi-k roi-km"><div class="l">Маржа для ROMI</div><div class="v"><input type="number" id="roi-mgn" min="1" max="100" step="0.1" value="${m}">%</div>
        <div class="s">${src}${Math.abs(m - defMargin()) > 0.05 ? ` · <a href="#" id="roi-mgn-reset">скинути</a>` : ''}</div></div>` +
      slonTileHtml(k.slon) + slonListHtml(k.slon) +
      ((k.noUtmCost || k.noCostRev) ? `<div class="roi-kw">⚠ ROMI поки неточний:${k.noUtmCost ? ` <b>${fmt(k.noUtmCost)} ₴</b> витрат — ${k.noUtmN} кампаній без угод з UTM у Bitrix24 (виручка цих кампаній не видна, ROMI занижений);` : ''}${k.noCostRev ? ` <b>${fmt(k.noCostRev)} ₴</b> WON-виручки — ${k.noCostN} кампаній Google без даних про витрати (назва utm_campaign не збігається з кампаніями Ads — див. «Стан джерел витрат» нижче; у ROMI не враховано).` : ''}</div>` : '');
    const st = $('roi-slon-t');
    if (st) st.onclick = ev => { if (ev.target.closest('a')) return; _slonOpen = !_slonOpen; renderRoi(); };
    const inp = $('roi-mgn');
    if (inp) inp.onchange = () => { const v = parseFloat(String(inp.value).replace(',', '.')); if (v > 0 && v <= 100) { _mgn = v; lsSet(MGN_LS, v); renderRoi(); } };
    const rs = $('roi-mgn-reset');
    if (rs) rs.onclick = ev => { ev.preventDefault(); _mgn = defMargin(); try { localStorage.removeItem(MGN_LS); } catch (e) {} renderRoi(); };
  }

  // ── 3b. v6.3: LTV рекламного трафіку ──
  // Клієнт отримує канал і кампанію своєї ПЕРШОЇ угоди (fetch_clients.py → acquisition). LTV — уся його WON-виручка
  // за весь час, у т.ч. повторні угоди без UTM. Період — місяці першої угоди, що перетинаються з періодом ROI.
  function renderLtvAds(from, to, sel, ql) {
    const tb = $('mkt-ltv-ads'), note = $('mkt-ltv-ads-note'), tf = $('mkt-ltv-ads-total'); if (!tb) return;
    const acq = _cl && _cl.acquisition && _cl.acquisition.rows;
    if (!acq) {
      tb.innerHTML = `<tr><td colspan="11" style="color:var(--tl);font-weight:400">Блок з'явиться після запуску <b>update-clients</b> з v6.3 (перший дотик клієнта рахується раз на добу).</td></tr>`;
      if (tf) tf.innerHTML = ''; if (note) note.textContent = ''; return;
    }
    const mA = from.slice(0, 7), mB = to.slice(0, 7), t = today();
    const cFrom = mA + '-01', cTo = lastDay(mB) > t ? t : lastDay(mB);
    const ads = adsCost(cFrom, cTo), accOf = ads.accOf || {};
    const srcNames = {}; monthsWithCohort().forEach(m => (m.cohort.bySource || []).forEach(s => { if (s.key && s.key !== '—') srcNames[s.key] = s.name; }));
    const rows = {};
    const row = (ch, acc, name) => { const k = ch + '|' + acc + '|' + name; return rows[k] || (rows[k] = { ch, acc, name, n: 0, p: 0, rev: 0, w: 0, cost: null, cl: { mkt: 0, non: 0, unk: 0 } }); };
    // v7.52: сегмент B2B/B2C — сегмент клієнта (з його угод); рядки без сегмента (старі дані) у режимі B2B/B2C не показуються
    acq.filter(r => r.m >= mA && r.m <= mB && segOkRow(r)).forEach(r => {
      const c = channelOf(r.us, r.s, srcNames);
      const nm = bxKey(c, r.uc, ads), x = row(c.ch, slonAcc(c.acc, !!r.k), nm); x.n += r.n; x.p += r.p; x.rev += r.rev; x.w += r.w;
      const k = cls(r.us, r.uc, srcNames[r.s] || r.s, c.ch, r.k ? 'k' : ''); x.cl[k] = (x.cl[k] || 0) + r.n;   // v7.52: клас ліда — як у ROI
    });
    Object.values(ads.map || {}).forEach(a => { if (a.cost > 0 && segOkCamp(a.camp)) { const x = row('google', a.acc || 'EASY', a.camp); x.cost = (x.cost || 0) + a.cost; } });
    const m = marginPct() / 100;
    // v7.52: ті самі фільтри, що й у таблиці ROI: канал, «лише з витратами», пошук, акаунт, ліди (клас), UTM
    const aF = _roiF.acc || 'all', cF = _roiF.cls || 'all', uF = _roiF.utm || 'all';
    Object.values(rows).forEach(r => { const c = r.cl; r.cls = (c.mkt + c.non + c.unk) ? Object.keys(c).sort((a, b) => c[b] - c[a])[0] : 'mkt'; r.ag = accGroup(r.ch, r.acc); });
    let arr = Object.values(rows).filter(r => (r.n || r.cost) && !/«слон»/.test(r.acc) && (!sel.size || sel.has(r.ch)) && (!_roiF.paid || r.cost)
      && (!ql || (r.ch + ' ' + r.acc + ' ' + r.name).toLowerCase().includes(ql))
      && (aF === 'all' || r.ag === aF) && (cF === 'all' || r.cls === cF) && (uF === 'all' || (uF === 'no' ? !r.name : !!r.name)))
      .map(r => Object.assign(r, { conv: r.n ? r.p / r.n * 100 : null, ltv: r.p ? r.rev / r.p : null,
        cac: r.cost && r.p ? r.cost / r.p : null, ratio: r.cost && r.p ? (r.rev / r.p) / (r.cost / r.p) : null,
        romi: r.cost ? (r.rev * m - r.cost) / r.cost * 100 : null }));
    arr.sort((a, b) => (b.rev - a.rev) || ((b.cost || 0) - (a.cost || 0)));
    const fD = d => d.split('-').reverse().join('.');
    if (note) note.innerHTML = `${aF !== 'all' || cF !== 'all' || uF !== 'all' || sel.size || ql || _roiF.paid ? '<b>Діють фільтри таблиці ROI вище.</b> ' : ''}${SEG() !== 'all' ? `Сегмент <b>${SEG_LBL[SEG()]}</b> (клієнти без сегмента в даних не показуються). ` : ''}Клієнти, чия <b>перша угода</b> створена в ${mA === mB ? mA : mA + ' – ' + mB} (місяці, що перетинають період ROI) · канал і кампанія — з першої угоди · LTV — уся їхня WON-виручка до сьогодні, з повторними · вартість — Google Ads за ${fD(cFrom)} – ${fD(cTo)} · маржа ${marginPct()}%. Клієнт = компанія угоди або контакт.`;
    const lc = v => v == null ? 'var(--tl)' : v >= 3 ? GD : v >= 1 ? WH : R;
    const mc = v => v == null ? 'var(--tl)' : v >= 0 ? GD : R;
    const td = (v, bold, color) => `<td class="r"${bold || color ? ` style="${bold ? 'font-weight:700;' : ''}${color ? 'color:' + color : ''}"` : ''}>${v}</td>`;
    const sg = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(0) + '%';
    tb.innerHTML = arr.length ? arr.slice(0, 60).map(r => `<tr>
        <td><span class="roi-ch">${r.ch}</span>${r.acc ? `<span class="roi-acc"> / ${r.acc}</span>` : ''}</td>
        <td style="font-weight:500">${r.name || '<span style="color:var(--tl)">без UTM</span>'}</td>
        ${td(r.n)}${td(r.p)}${td(r.conv != null ? r.conv.toFixed(0) + '%' : '—')}${td(fmt(r.rev), true)}${td(r.ltv != null ? fmt(r.ltv) : '—', true)}
        ${td(r.cost != null ? fmt(r.cost) : '—')}${td(r.cac != null ? fmt(r.cac) : '—')}
        ${td(r.ratio != null ? r.ratio.toFixed(1) : '—', true, lc(r.ratio))}${td(sg(r.romi), true, mc(r.romi))}</tr>`).join('')
      : `<tr><td colspan="11" style="color:var(--tl);font-weight:400">Немає нових клієнтів за обраний період / фільтр</td></tr>`;
    if (tf) {
      const S = (a, f) => a.reduce((s, r) => s + (r[f] || 0), 0);
      const paid = arr.filter(r => r.cost), pc = S(paid, 'cost'), pp = S(paid, 'p'), pr = S(paid, 'rev');
      tf.innerHTML = arr.length ? `<tr><td>Разом</td><td style="font-weight:500;color:var(--tl)">${arr.length} рядків${arr.length > 60 ? ' (показано 60)' : ''}</td>
        ${td(S(arr, 'n'))}${td(S(arr, 'p'))}${td(S(arr, 'n') ? (S(arr, 'p') / S(arr, 'n') * 100).toFixed(0) + '%' : '—')}${td(fmt(S(arr, 'rev')))}${td(S(arr, 'p') ? fmt(S(arr, 'rev') / S(arr, 'p')) : '—')}
        ${td(pc ? fmt(pc) : '—')}<td class="r" title="Лише платні рядки">${pc && pp ? fmt(pc / pp) : '—'}</td>
        <td class="r" style="color:${lc(pc && pp ? (pr / pp) / (pc / pp) : null)}" title="Лише платні рядки">${pc && pp ? ((pr / pp) / (pc / pp)).toFixed(1) : '—'}</td>
        <td class="r" style="color:${mc(pc ? (pr * m - pc) / pc * 100 : null)}" title="Лише платні рядки">${pc ? sg((pr * m - pc) / pc * 100) : '—'}</td></tr>` : '';
    }
  }

  // ── 4. Завислі великі угоди ──
  function renderStale(c) {
    const el = $('mkt-leadgen-stale'); if (!el) return;
    const s = c.staleBigDeals || [];
    if (!s.length) { el.style.display = 'none'; return; }
    const total = s.reduce((a, d) => a + d.amount, 0);
    el.style.display = '';
    el.innerHTML = `<div>⚠ <b>Завислі великі угоди</b> (відкриті > 90 днів, сума ≥ 1M): ${s.length} на <b>${fmt(total)} грн</b> — вони роздувають «очікувану суму» пайплайну.
      ${s.slice(0, 5).map(d => `#${d.id} · ${fmt(d.amount)} грн · ${d.stage} · з ${d.created}`).join('; ')}. Варто закрити або актуалізувати в Bitrix24.</div>`;
  }

  // ── 5. Тренд: звернення / кваліфіковані / WON + частка повторних ──
  function renderTrend(months) {
    const wrap = $('mkt-leadgen-trend-wrap'); if (!wrap) return;
    if (months.length < 2) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    const labels = months.map(m => m.month + (m.complete === false ? '*' : ''));
    chart('mkt-leadgen-trend', {
      type: 'bar',
      data: { labels, datasets: [
        { label: 'Звернення', data: months.map(m => m.cohort.funnel.all), backgroundColor: 'rgba(100,116,139,.25)', borderRadius: 4, yAxisID: 'y' },
        { label: 'Кваліфіковані', data: months.map(m => m.cohort.funnel.qualified), backgroundColor: 'rgba(61,126,166,.55)', borderRadius: 4, yAxisID: 'y' },
        { label: 'WON', data: months.map(m => m.cohort.funnel.won), backgroundColor: 'rgba(42,157,143,.85)', borderRadius: 4, yAxisID: 'y' },
        { label: '% WON-виручки від повторних', type: 'line', yAxisID: 'y1', borderColor: RT, backgroundColor: RT, tension: .3, pointRadius: 3,
          data: months.map(m => { const c = m.cohort; return c.funnel.wonSum && c.retention ? +(c.retention.repeatPurchase.wonSum / c.funnel.wonSum * 100).toFixed(1) : null; }) },
      ] },
      options: { responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'top', labels: { usePointStyle: true, padding: 8, font: { size: 9 } } }, datalabels: { display: false } },
        scales: { x: { grid: { display: false } }, y: { beginAtZero: true, grid: { color: GRID } },
          y1: { position: 'right', beginAtZero: true, max: 100, grid: { drawOnChartArea: false }, ticks: { callback: v => v + '%' } } } }
    });
  }

  // v7.18: «здоров'я» UTM — яка частка нових угод Bitrix має UTM-мітки, загалом і ПО ДЖЕРЕЛАХ (дзвінки, форми сайту…).
  // Не залежить від вибраного періоду: останні 14 днів проти попередніх 56. Сигнал — коли джерело, яке раніше стабільно
  // отримувало UTM (≥30% угод), втратило їх більш ніж на 60%; дата обриву — по угодах саме цих джерел.
  function utmHealth() {
    const end = today(), from = addDays(end, -119), bx = bitrixRows(from, end), day = {}, bySrc = {};
    bx.rows.forEach(r => { if (!r.d || r.t === 'k') return; const u = (r.us || r.uc) ? r.n : 0, s = r.s || '—';
      const d = day[r.d] || (day[r.d] = { n: 0, u: 0, g: 0, s: {} }); d.n += r.n; d.u += u;
      if (u && channelOf(r.us, r.s, bx.srcNames).ch === 'google') d.g += r.n;
      const ds = d.s[s] || (d.s[s] = { n: 0, u: 0 }); ds.n += r.n; ds.u += u; bySrc[s] = 1; });
    const ks = Object.keys(day).sort(); if (ks.length < 30) return null;
    const last = ks[ks.length - 1], c14 = addDays(last, -13), c70 = addDays(last, -69), pTo = addDays(c14, -1);
    const agg = (a, b, src) => ks.filter(k => k >= a && k <= b).reduce((t, k) => { const x = src ? (day[k].s[src] || { n: 0, u: 0 }) : day[k];
      t.n += x.n; t.u += x.u; t.g += x.g || 0; return t; }, { n: 0, u: 0, g: 0 });
    const L = agg(c14, last), P = agg(c70, pTo);
    if (L.n < 30 || P.n < 100) return null;
    const pc = x => x.n ? x.u / x.n * 100 : 0, nm = s => s === 'CALL' ? 'Дзвінки' : (bx.srcNames[s] || s);
    const res = { last, cur: pc(L), base: pc(P), gCur: L.n ? L.g / L.n * 100 : 0, gBase: P.n ? P.g / P.n * 100 : 0, nCur: L.n,
      lost: [], ok: [], drop: false, since: null, calls: false };
    Object.keys(bySrc).forEach(s => {
      if (s === '—') return;
      const p = agg(c70, pTo, s), l = agg(c14, last, s), it = { s, name: nm(s), base: pc(p), cur: pc(l), n: l.n, u: l.u, pn: p.n };
      if (p.n >= 40 && it.base >= 30 && l.n >= 20 && it.cur < it.base * 0.4) res.lost.push(it);
      else if (l.n >= 10 && it.base >= 30 && it.cur >= 30) res.ok.push(it);
    });
    res.lost.sort((x, y) => y.n - x.n); res.ok.sort((x, y) => y.n - x.n);
    res.drop = res.lost.length > 0; res.calls = res.lost.some(x => x.s === 'CALL');
    if (res.drop) {      // дата обриву — точка найсильнішої зміни частки UTM у джерелах, що втратили мітки (зважено на кількість угод; ≥7 днів з кожного боку)
      const set = new Set(res.lost.map(x => x.s)), dd = ks.map(k => Object.entries(day[k].s).reduce((t, [s, x]) => set.has(s) ? (t.n += x.n, t.u += x.u, t) : t, { n: 0, u: 0 }));
      let best = -1; for (let i = 7; i <= ks.length - 7; i++) {
        const sum = arr => arr.reduce((t, x) => (t.n += x.n, t.u += x.u, t), { n: 0, u: 0 }), A = sum(dd.slice(0, i)), B = sum(dd.slice(i));
        const dlt = (A.n ? A.u / A.n : 0) - (B.n ? B.u / B.n : 0), sc = dlt > 0 ? A.n * B.n * dlt * dlt : 0;
        if (sc > best) { best = sc; res.since = ks[i]; }
      }
    }
    return res;
  }
  function utmHealthHtml(h, compact) {
    if (!h || !h.drop) return '';
    const fD = d => d.slice(8) + '.' + d.slice(5, 7), esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const lost = h.lost.map(x => `<b>${esc(x.name)}</b> — ${x.base.toFixed(0)}% → <b>${x.cur.toFixed(0)}%</b> (${x.u} з ${x.n} угод за 14 днів)`).join('; ');
    const ok = h.ok.slice(0, 3).map(x => `${esc(x.name)} ${x.cur.toFixed(0)}%`).join(', ');
    const what = h.calls
      ? `коллтрекінг / телефонію (Ringostat → Bitrix24): чи підміняються номери на сайті для рекламного трафіку і чи передаються utm_* у поля угоди. Тест: відкрий сайт з <code>?utm_source=test&amp;utm_campaign=test</code>, подзвони на показаний номер і подивись поля UTM в угоді`
      : `як ці джерела створюють угоди (форма / віджет Bitrix на сайті, інтеграція) і чи передають utm_*. Тест: відкрий сайт з <code>?utm_source=test&amp;utm_campaign=test</code>, залиш заявку й подивись поля UTM в угоді`;
    return `<div class="utm-drop" style="margin:6px 0 8px;padding:7px 10px;border-radius:8px;background:#f8d7da;color:#721c24;font-size:11.5px;line-height:1.45">` +
      `🛑 <b>UTM-мітки перестали доходити в Bitrix24${h.since ? ' приблизно з ' + fD(h.since) : ''}</b> — частка угод з UTM: ${lost}.` +
      (ok ? ` Інші джерела мітки отримують (${ok}).` : '') +
      ` Загалом UTM мають ${h.cur.toFixed(0)}% нових угод за 14 днів (раніше ${h.base.toFixed(0)}%).` +
      (compact ? '' : ` Реклама при цьому працює — угоди падають у «без UTM», кампанії отримують «⚠ UTM не доходить у CRM» і занижений ROAS.`) +
      ` Перевір ${what}.</div>`;
  }

  // v7.0: спільні функції для js/mkt_split.js (витрати по акаунтах, маркетинг / не маркетинг, Meta, повернення клієнтів)
  const api = {
    channelOf, isStopped, bitrixRows, monthsWithCohort, googleDaily, metaDaily, accGroup, campOf, lastDay, today, fmt, chart,
    get ga() { return _ga; }, get meta() { return _meta; }, get clients() { return _cl; }, get adsAccOf() { return adsCost('1900-01-01', '1900-01-01').accOf || {}; },
    rerender: () => { try { renderRoi(); } catch (e) { console.warn(e); } },
    utmHealth, utmHealthHtml,
    // v7.4: угоди / WON / виручка Bitrix по Google-кампаніях (з аліасами і акаунтом) + точна вартість GA4 за період
    crmGoogle: (from, to) => {
      const bx = bitrixRows(from, to), ads = adsCost(from, to), out = {}, byDay = {};
      const get = (acc, name) => out[acc + '|' + name] || (out[acc + '|' + name] = { acc, name, n: 0, w: 0, ws: 0, cost: 0, nk: 0 });
      // v7.10: угоди «слонів» (клієнт №1 тощо) не зараховуються рекламі — у блоці Google Ads їх немає
      bx.rows.forEach(r => { const c = channelOf(r.us, r.s, bx.srcNames); if (c.ch !== 'google') return; const nm = bxKey(c, r.uc, ads);
        if (r.t === 'k') { if (nm) get(/ukr/i.test(c.acc) ? 'ukr3d' : 'easy', nm).nk += r.n; return; }   // лише лічильник, у ліди/ROAS не йде
        const acc = /ukr/i.test(c.acc) ? 'ukr3d' : 'easy';
        if (r.d) { const d = byDay[r.d] || (byDay[r.d] = { easy: { n: 0, w: 0, ws: 0 }, ukr3d: { n: 0, w: 0, ws: 0 } }); d[acc].n += r.n; d[acc].w += r.w; d[acc].ws += r.ws; }
        if (!nm) return;
        const x = get(acc, nm); x.n += r.n; x.w += r.w; x.ws += r.ws; });
      googleDaily(from, to).forEach(r => { get(/ukr/i.test(r.acc) ? 'ukr3d' : 'easy', r.camp).cost += r.cost; });
      return { rows: out, byDay, mode: ads.mode, gaps: bx.gaps };
    },
  };
  return { load, api };
})();
