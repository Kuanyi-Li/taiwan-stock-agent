// ═══ 匯出模式 ═══════════════════════════════════════════════
// 只有網址結尾是 #export 時才會啟動，平常開網站完全不受影響。
// 用途：筆電排程打開 .../taiwan-stock-agent/#export，網站自己把台股、美股
// 所有持股和自選跑一遍，把畫面上的數字照抄成一份 JSON 下載，然後關掉分頁。
//
// 安全措施：
// 1. 全程封鎖 JSONBin 上傳（只封這個分頁，其他分頁照常同步）
// 2. 開頁後等 15 秒才開始（避開 SYNC 前 12 秒的保護期）
// 3. 結束時把市場設定、最後選的股票還原成匯出前的樣子
// 4. 開始前先從 JSONBin 下載最新持倉，結果記在 JSON 的 cloudSync 欄位
(function () {
  if (location.hash !== '#export') return;

  // ── 1. 這個分頁不准上傳雲端 ──
  SYNC.markDirty = () => {};
  SYNC._autoUpload = async () => {};
  SYNC.upload = async () => false;
  console.log('[EXPORT] 匯出模式：已封鎖雲端上傳');

  // ── 2. 記下會被切換動到的本機設定，結束後還原 ──
  const KEEP = ['stock-agent-market', 'ussa-last-stock', 'twsa-last-stock'];
  const saved = {};
  KEEP.forEach(k => { saved[k] = localStorage.getItem(k); });

  const wait = ms => new Promise(r => setTimeout(r, ms));
  // 只抄畫面上看得到的字：被隱藏（display:none）的舊提示不算，避免上一檔的殘留文字混進來
  const txt = el => {
    if (!el) return null;
    const c = el.cloneNode(true);
    c.querySelectorAll('[style*="display:none"], [style*="display: none"]').forEach(e => e.remove());
    return c.textContent.replace(/\s+/g, ' ').trim();
  };
  const byId = id => txt(document.getElementById(id));

  // 等某檔股票的分析畫面更新完成（最多等 10 秒）
  async function waitAnalysis(code) {
    for (let t = 0; t < 20; t++) {
      const busy = byId('sig-action') === '分析中...';
      if (!busy && ANALYSIS.lastSymbol === code) return true;
      await wait(500);
    }
    return false;
  }

  // 個股頁：26 項指標表（照畫面）
  function readIndicators() {
    const rows = [...document.querySelectorAll('#ind-row .ind-table-row')].map(r => ({
      name: txt(r.querySelector('.ind-table-name')),
      value: txt(r.querySelector('.ind-table-value')),
      action: txt(r.querySelector('.ind-table-sig')),
    }));
    const dials = [...document.querySelectorAll('#ind-row .dial-wrap')].map(d => ({
      title: txt(d.querySelector('.dial-title')),
      label: txt(d.querySelector('.dial-label')),
      counts: txt(d.querySelector('.dial-counts')),
    }));
    return { period: byId('analysis-period-label'), dials, rows };
  }

  // 總覽頁：這檔股票那一行（現價、今日、損益、建議、15 日預估…）
  function readDashRow(code) {
    const tr = document.querySelector(`#dashboard-content tr.lg-row[data-code="${CSS.escape(code)}"]`);
    if (!tr) return null;
    return [...tr.querySelectorAll('td')].map(td => txt(td)).filter(Boolean);
  }

  // 總覽頁：表格以外的摘要（今日損益、總市值、減碼/觀望/買進、事件…）
  function readDashSummary() {
    const dv = document.getElementById('dashboard-content');
    if (!dv) return null;
    const c = dv.cloneNode(true);
    c.querySelectorAll('table, canvas, svg, script, style').forEach(e => e.remove());
    return txt(c);
  }

  // 先從 JSONBin 下載最新持倉（等同按一次雲端「下載」），失敗就照舊用本機資料
  async function cloudDownload() {
    const { apiKey, binId } = SYNC.getConfig();
    if (!apiKey || !binId) return { ok: false, error: '未設定 API Key 或 Bin ID' };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(`${SYNC.API_BASE}/b/${binId}/latest`, {
        headers: { 'X-Master-Key': apiKey },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const data = (await res.json()).record;
      if (!data?.portfolio) return { ok: false, error: '雲端資料沒有持股' };
      SYNC._unpack(data);
      try { APP.renderAll(); } catch (e) {}
      try { if (typeof GOALS !== 'undefined') GOALS.updateDashboard(); } catch (e) {}
      return { ok: true, syncedAt: data.syncedAt || null };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  async function exportMarket(mkt) {
    APP.switchMarket(mkt);
    await APP.refreshPrices(true);
    await wait(2000);
    await Dashboard.render();
    await wait(1500);

    const result = {
      market: mkt,
      session: byId(mkt === 'US' ? 'mkt-status-us' : 'mkt-status'),
      summary: readDashSummary(),
      stocks: [],
    };

    const list = [
      ...APP.portfolio.map((s, i) => ({ s, i, src: 'portfolio' })),
      ...APP.watchlist.map((s, i) => ({ s, i, src: 'watch' })),
    ];
    for (const it of list) {
      const code = it.s.code;
      const row = { code, name: it.s.name, type: it.src === 'portfolio' ? '持股' : '自選' };
      try {
        await APP.selectStock(code, it.i, it.src);
        row.ready = await waitAnalysis(code);
        row.price = byId('chart-price');
        row.change = byId('chart-change');
        row.dashboard = readDashRow(code);
        row.indicators = readIndicators();
        row.judgement = byId('detail-aside');      // 系統判斷、15 日預估、我的持倉
        row.gauges = byId('detail-lower');         // 技術儀表、法人籌碼
        row.orderAdvice = byId('mtab-ai');         // 下單建議
        row.sellSignals = byId('sell-signals-wrap');
        row.predictAccuracy = byId('predict-accuracy');
      } catch (e) {
        row.error = String(e);
      }
      result.stocks.push(row);
      await wait(800); // 避免 API 限速
    }
    return result;
  }

  async function run() {
    document.title = '匯出中… 股票 Agent';
    const now = new Date();
    const out = { exportedAt: now.toISOString(), markets: {} };
    out.cloudSync = await cloudDownload();
    console.log('[EXPORT] 雲端下載', out.cloudSync);
    try {
      for (const mkt of ['TW', 'US']) out.markets[mkt] = await exportMarket(mkt);
      out.goal = byId('goal-panel');
      out.aiCycle = byId('intel-ai');
    } catch (e) {
      out.error = String(e);
    }

    // ── 3. 還原本機設定 ──
    KEEP.forEach(k => {
      if (saved[k] == null) localStorage.removeItem(k);
      else localStorage.setItem(k, saved[k]);
    });

    // 下載 JSON
    const p = n => String(n).padStart(2, '0');
    const name = `stock-snapshot-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.json`;
    const blob = new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    console.log('[EXPORT] 已下載', name);

    await wait(5000);
    window.close();
  }

  setTimeout(run, 15000);
})();
