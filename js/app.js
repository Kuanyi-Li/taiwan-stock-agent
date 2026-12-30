// ── app.js  ── Main orchestration v3
// 修正：零股、滾動、圓餅圖、直觀買賣訊號、目標追蹤現金/美金、資產曲線、短線推薦

// ── CURRENCY module ───────────────────────────────────
const CURRENCY = {
  usdRate: null,
  async fetchUSDRate() {
    try {
      const res = await DATA._fetch('https://query2.finance.yahoo.com/v8/finance/chart/USDTWD=X?interval=1d&range=5d&_=' + Date.now());
      const json = await res.json();
      const price = json?.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (price) { this.usdRate = +price.toFixed(2); this._updateDisplay(); }
      else throw new Error('no price');
    } catch(e) {
      // 備援：用固定匯率
      if (!this.usdRate) this.usdRate = 32.0;
    }
  },
  _updateDisplay() {
    const el = document.getElementById('usd-rate-display');
    if (el && this.usdRate) el.textContent = `1 USD = ${this.usdRate} TWD`;
  },
  toTWD(usd) { return usd * (this.usdRate || 32.0); },
};

// ── VIX module（台股波動恐慌指標）────────────────────
const VIX = {
  level: null,     // 數值
  label: null,     // 文字
  cls: null,       // CSS class
  score: 0,        // 對評分的影響 (-2 ~ +2)

  async fetch() {
    try {
      // 用 ^TWII 的日線計算20日歷史波動率估算恐慌指數
      const res = await DATA._fetchWithFallback('https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=3mo');
      const json = await res.json();
      const closes = json?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
      if (closes.length < 21) return;

      // 計算 20 日年化波動率
      const returns = [];
      for (let i = 1; i < closes.length; i++) {
        if (closes[i] && closes[i-1]) returns.push(Math.log(closes[i] / closes[i-1]));
      }
      const last20 = returns.slice(-20);
      const mean = last20.reduce((a, b) => a + b, 0) / last20.length;
      const variance = last20.reduce((a, r) => a + (r - mean) ** 2, 0) / last20.length;
      const vol = Math.sqrt(variance * 252) * 100; // 年化波動率 %

      this.level = +vol.toFixed(1);
      this._classify(vol);
      this._updateDisplay();
    } catch(e) {
      console.warn('[VIX] fetch failed:', e.message);
    }
  },

  _classify(vol) {
    // 台股典型波動率範圍：10-15% 正常，>25% 恐慌，>35% 極度恐慌
    if (vol >= 35) {
      this.label = '極度恐慌';  this.cls = 'vix-extreme';  this.score = +2; // 超跌 → 逆向買入機會
    } else if (vol >= 25) {
      this.label = '市場恐慌';  this.cls = 'vix-fear';     this.score = +1;
    } else if (vol >= 18) {
      this.label = '偏向謹慎';  this.cls = 'vix-caution';  this.score = 0;
    } else if (vol >= 13) {
      this.label = '市場平靜';  this.cls = 'vix-neutral';  this.score = 0;
    } else {
      this.label = '過度樂觀';  this.cls = 'vix-greed';    this.score = -1; // 過熱 → 小心回調
    }
  },

  _updateDisplay() {
    const el = document.getElementById('vix-badge');
    if (!el || !this.level) return;
    el.innerHTML = `波動率 <strong>${this.level}%</strong> <span class="${this.cls}">${this.label}</span>`;

    // 更新說明
    const tip = document.getElementById('vix-tip');
    const tips = {
      'vix-extreme': '極度恐慌，歷史上常是底部區域，逢回可逆向布局',
      'vix-fear':    '市場恐慌，短期波動大，建議分批進場',
      'vix-caution': '市場偏謹慎，控制倉位，不宜追高',
      'vix-neutral': '市場平穩，技術面訊號較可靠',
      'vix-greed':   '市場過熱，注意回調風險，逢高減碼',
    };
    if (tip) tip.textContent = tips[this.cls] || '';
  },
};


const GOALS = {
  defaults: { target: 3000000, years: 2.5, purpose: '買房頭期款', strategy: 'long', cashTWD: 0, cashUSD: 0 },

  get() { return JSON.parse(localStorage.getItem('twsa-goals') || 'null') || this.defaults; },
  save(data) {
    data._lastSyncedAt = new Date().toISOString();
    localStorage.setItem('twsa-goals', JSON.stringify(data));
    SYNC.markDirty();
  },

  // 記錄每日市值（資產曲線用）
  recordSnapshot() {
    const history = JSON.parse(localStorage.getItem('twsa-value-history') || '[]');
    const today = new Date().toISOString().split('T')[0];
    const totalVal = this._calcTotal();
    const last = history[history.length - 1];
    if (!last || last.date !== today) {
      history.push({ date: today, value: totalVal });
      if (history.length > 365) history.shift();
      localStorage.setItem('twsa-value-history', JSON.stringify(history));
    }
  },

  _calcTotal() {
    const g = this.get();
    // ★ 台股+美股合計，不管目前切到哪個市場
    const twVal = APP._twPortfolio.reduce((sum, s) => sum + (s.price ?? s.cost) * s.shares, 0);
    const usVal = APP._usPortfolio.reduce((sum, s) => sum + (s.price ?? s.cost) * s.shares, 0);
    const usValTWD = CURRENCY.toTWD(usVal);
    const cashTWD = parseFloat(g.cashTWD) || 0;
    const cashUSD = parseFloat(g.cashUSD) || 0;
    return twVal + usValTWD + cashTWD + CURRENCY.toTWD(cashUSD);
  },

  // ── 淨值走勢圖（用 recordSnapshot 累積的歷史資料）─────
  async renderNetWorthChart() {
    const history = JSON.parse(localStorage.getItem('twsa-value-history') || '[]');
    const section = document.getElementById('networth-section');
    if (!section) return;
    if (history.length < 2) { section.style.display = 'none'; return; }
    section.style.display = 'block';

    const canvas = document.getElementById('networthChart');
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const W = wrap.clientWidth || 260, H = 60;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    const values = history.map(h => h.value);
    const minV = Math.min(...values), maxV = Math.max(...values);
    const range = (maxV - minV) || 1;
    const n = values.length;
    const xOf = i => (i / (n - 1)) * W;
    const yOf = v => H - 4 - ((v - minV) / range) * (H - 8);

    const isUp = values[values.length - 1] >= values[0];
    const color = isUp ? '#E24B4A' : '#1D9E75';

    // 填色區域
    ctx.beginPath();
    ctx.moveTo(xOf(0), H);
    values.forEach((v, i) => ctx.lineTo(xOf(i), yOf(v)));
    ctx.lineTo(xOf(n-1), H);
    ctx.closePath();
    ctx.fillStyle = isUp ? 'rgba(226,75,74,0.1)' : 'rgba(29,158,117,0.1)';
    ctx.fill();

    // 折線
    ctx.beginPath();
    values.forEach((v, i) => { const x = xOf(i), y = yOf(v); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.strokeStyle = color; ctx.lineWidth = 1.5;
    ctx.stroke();

    // 大盤比較
    this._renderBenchmarkCompare(history);
  },

  // ── 報酬率（Modified Dietz）：R = (期末 − 期初 − ΣCF) ÷ (期初 + Σ w·CF) ──────
  // CF 由交易紀錄推得：買進＝投入(+)、賣出＝取出(−)，換成台幣；w = 該筆距期末的天數佔整段天數
  // 限制：現金欄位是手動輸入，其增減無從得知，不納入資金進出
  _modifiedDietz(history) {
    const first = history[0], last = history[history.length - 1];
    const bmv = first.value, emv = last.value;
    const day = d => new Date(d + 'T00:00:00').getTime();
    const T = (day(last.date) - day(first.date)) / 86400000;
    let sumCF = 0, sumW = 0;
    if (T > 0) {
      TRADES.get().forEach(t => {
        if (!t.date || t.date <= first.date || t.date > last.date) return;
        const fx = (t.market || 'TW') === 'US' ? CURRENCY.toTWD(1) : 1;
        const amt = t.shares * t.price * fx;
        const cf = t.action === 'buy' ? amt + (t.fee || 0) * fx : -(amt - (t.fee || 0) * fx);
        const w = (day(last.date) - day(t.date)) / 86400000 / T;
        sumCF += cf; sumW += cf * w;
      });
    }
    const denom = bmv + sumW;
    const pct = denom > 0 ? (emv - bmv - sumCF) / denom * 100 : (emv - bmv) / bmv * 100;
    return { pct, netFlow: sumCF };
  },

  // ── 跟加權指數比較同期報酬率 ─────────────────────────
  async _renderBenchmarkCompare(history, targetId) {
    const el = document.getElementById(targetId || 'benchmark-compare');
    if (!el || history.length < 2) return;
    try {
      // ★ 修正 Infinity% bug：用第一筆「非零」的快照當基準，避免除以0
      const validHistory = history.filter(h => h.value > 0);
      if (validHistory.length < 2) { el.textContent = ''; return; }
      const startDate = validHistory[0].date;
      const startVal = validHistory[0].value;
      const endVal = validHistory[validHistory.length - 1].value;
      // ★ Modified Dietz：扣掉期間內的資金進出（買進＝投入、賣出＝取出），不然加碼買股會被誤算成報酬
      const dz = this._modifiedDietz(validHistory);
      const portfolioPct = dz.pct;

      // 抓加權指數同期資料
      const data = await DATA.fetchHistory('^TWII', '1d');
      const startCandle = data.find(d => new Date(d.t).toISOString().slice(0,10) >= startDate) || data[0];
      const endCandle = data[data.length - 1];
      const benchPct = (endCandle.c - startCandle.c) / startCandle.c * 100;

      const diff = portfolioPct - benchPct;
      const beatMarket = diff >= 0;
      el.innerHTML = `你 <strong style="color:${portfolioPct>=0?'#E24B4A':'#1D9E75'}">${portfolioPct>=0?'+':''}${portfolioPct.toFixed(1)}%</strong> vs 加權 <strong>${benchPct>=0?'+':''}${benchPct.toFixed(1)}%</strong> <span style="color:${beatMarket?'#E24B4A':'#1D9E75'}">(${beatMarket?'贏':'輸'}${Math.abs(diff).toFixed(1)}%)</span>` +
        (dz.netFlow ? `<div class="bench-note">已扣除期間資金進出：淨${dz.netFlow > 0 ? '投入' : '取出'} NT$${Math.abs(Math.round(dz.netFlow)).toLocaleString('en-US')}（Modified Dietz）</div>` : '');
    } catch(e) { el.textContent = ''; }
  },

  // ── 產業集中度風險提示 ────────────────────────────────
  renderConcentrationWarning() {
    const el = document.getElementById('concentration-warning');
    if (!el) return;
    const portfolio = APP.portfolio;
    if (portfolio.length < 2) { el.style.display = 'none'; return; }

    const bySectorPct = calcSectorWeights('ALL'); // 已經是0~1的比例了，不用再除一次
    if (!Object.keys(bySectorPct).length) { el.style.display = 'none'; return; }

    const sorted = Object.entries(bySectorPct).map(([sector, weight]) => ({ sector, pct: weight * 100 })).sort((a,b) => b.pct - a.pct);
    const top = sorted[0];
    if (!top || top.pct < 35) { el.style.display = 'none'; return; }

    el.style.display = 'block';
    const level = top.pct >= 55 ? 'high' : 'mid';
    el.className = `concentration-warn ${level}`;
    el.textContent = `⚠️ ${top.sector}佔投資組合 ${top.pct.toFixed(0)}%，集中度偏高，建議留意產業系統性風險`;
  },

  // ── 目標追蹤（績效頁最上方）────────────────────────
  // 股票市值（台股＋美股換算台幣）
  _stockValue() {
    const tw = APP._twPortfolio.reduce((a, s) => a + (s.price ?? s.cost) * s.shares, 0);
    const us = APP._usPortfolio.reduce((a, s) => a + (s.price ?? s.cost) * s.shares, 0);
    return tw + CURRENCY.toTWD(us);
  },
  // 目標日期：新欄位 targetDate（YYYY-MM）；舊資料只有 years，換算一次
  _targetDate(g) {
    if (/^\d{4}-\d{2}$/.test(g.targetDate || '')) return g.targetDate;
    const d = new Date(g.startDate || Date.now());
    d.setMonth(d.getMonth() + Math.round((parseFloat(g.years) || 2.5) * 12));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  },
  _state() {
    const g = this.get();
    const stock = this._stockValue();
    const cashTWD = parseFloat(g.cashTWD) || 0, cashUSD = parseFloat(g.cashUSD) || 0;
    const auto = stock + cashTWD + CURRENCY.toTWD(cashUSD);
    const manual = g.assetMode === 'manual' && parseFloat(g.manualAsset) > 0;
    const total = manual ? parseFloat(g.manualAsset) : auto;
    const target = parseFloat(g.target) || 0;
    const td = this._targetDate(g), [ty, tm] = td.split('-').map(Number);
    const now = new Date();
    const months = (ty - now.getFullYear()) * 12 + (tm - (now.getMonth() + 1));
    const diff = target - total;
    return { g, stock, cashTWD, cashUSD, auto, manual, total, target, td, ty, tm, months, diff,
      pct: target > 0 ? total / target * 100 : 0,
      perMonth: diff > 0 && months > 0 ? diff / months : null,
      needAnnual: diff > 0 && months > 0 && total > 0 ? (Math.pow(target / total, 12 / months) - 1) * 100 : null };
  },
  render() {
    const el = document.getElementById('goal-panel');
    if (!el) return;
    const s = this._state();
    const n = v => Math.round(v).toLocaleString('zh-TW');
    const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const done = s.target > 0 && s.diff <= 0;
    const fill = Math.max(0, Math.min(100, s.pct));
    const left = done ? '已達成' : s.months > 0 ? `還有 ${s.months} 個月` : '已過目標日';
    let ticks = '';
    for (let i = 0; i <= 8; i++) ticks += `<i class="${i % 2 ? 's' : ''}" style="left:${i * 12.5}%"></i>`;
    const mkShift = fill > 88 ? '-100%' : fill < 12 ? '0%' : '-50%';
    el.innerHTML = `
      <div class="goal-top">
        <h3 class="serif">${esc(s.g.purpose || '我的目標')}<small>目標日 ${s.ty} 年 ${s.tm} 月 · ${left}</small></h3>
        <button type="button" class="set-btn" onclick="GOALS.openEdit()">編輯目標</button>
      </div>
      <div class="goal-main">
        <div>
          <div class="goal-now">目前資產${s.manual ? '<em>手動輸入</em>' : ''}</div>
          <div class="goal-big num">${n(s.total)}<span>／ 目標 ${n(s.target)}</span></div>
          <div class="goal-ruler${done ? ' done' : ''}">
            <div class="line"></div><div class="fill" style="width:${fill}%"></div>${ticks}
            <b style="left:0;transform:none">0</b><b style="left:25%">25%</b><b style="left:50%">50%</b><b style="left:75%">75%</b><b style="left:100%;transform:translateX(-100%)">目標</b>
            <div class="mk" style="left:${fill}%;transform:translateX(${mkShift})">${done ? '已達成' : '達成'} ${s.pct.toFixed(1)}%</div>
          </div>
        </div>
        <div class="goal-rows">
          <div class="goal-row"><span>股票市值</span><strong class="num">${n(s.stock)}<small>自動</small></strong></div>
          <div class="goal-row"><span>${done ? '超過目標' : '還差'}</span><strong class="num">${n(Math.abs(s.diff))}</strong></div>
          <button type="button" class="goal-row edit" onclick="GOALS.openEdit('goal-cash-twd')"><span>現金（台幣）</span><strong class="num">${n(s.cashTWD)}<em>可改</em></strong></button>
          <div class="goal-row"><span>每月需增加</span><strong class="num">${s.perMonth != null ? n(s.perMonth) : '—'}</strong></div>
          <button type="button" class="goal-row edit" onclick="GOALS.openEdit('goal-cash-usd')"><span>現金（美元）</span><strong class="num">US$ ${s.cashUSD.toLocaleString('en-US', { maximumFractionDigits: 2 })}<em>可改</em></strong></button>
          <div class="goal-row"><span>需要年化報酬</span><strong class="num">${s.needAnnual != null ? s.needAnnual.toFixed(1) + '%' : '—'}</strong></div>
        </div>
      </div>`;
  },
  // 舊名稱：其他地方（報價更新、匯入、同步）都還在呼叫
  updateDashboard() { this.render(); },

  openEdit(focusId) {
    const s = this._state(), g = s.g;
    const v = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    v('goal-name', g.purpose || ''); v('goal-date', s.td); v('goal-target', s.target || '');
    v('goal-cash-twd', s.cashTWD || ''); v('goal-cash-usd', s.cashUSD || '');
    v('goal-manual', parseFloat(g.manualAsset) > 0 ? g.manualAsset : Math.round(s.auto) || '');
    this._setMode(g.assetMode === 'manual' ? 'manual' : 'auto');
    document.getElementById('goal-modal')?.classList.add('show');
    if (focusId) setTimeout(() => { const el = document.getElementById(focusId); el?.focus(); el?.select(); }, 60);
  },
  _setMode(mode) {
    const m = document.getElementById('goal-modal'); if (!m) return;
    m._mode = mode;
    m.querySelectorAll('.goal-mode-btn').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === mode ? 'true' : 'false'));
    const row = document.getElementById('goal-manual-row'); if (row) row.style.display = mode === 'manual' ? '' : 'none';
  },
  saveEdit() {
    const num = id => { const x = parseFloat(document.getElementById(id)?.value); return isNaN(x) ? 0 : x; };
    const target = num('goal-target');
    if (!(target > 0)) { showToast('請輸入目標金額'); return; }
    const date = document.getElementById('goal-date')?.value || '';
    if (!/^\d{4}-\d{2}$/.test(date)) { showToast('請選擇目標日期'); return; }
    const mode = document.getElementById('goal-modal')?._mode === 'manual' ? 'manual' : 'auto';
    const manual = num('goal-manual');
    if (mode === 'manual' && !(manual > 0)) { showToast('請輸入目前資產金額'); return; }
    const g = { ...this.get() };
    g.purpose = document.getElementById('goal-name')?.value.trim() || '我的目標';
    g.target = target; g.targetDate = date;
    g.cashTWD = Math.max(0, num('goal-cash-twd')); g.cashUSD = Math.max(0, num('goal-cash-usd'));
    g.assetMode = mode; if (manual > 0) g.manualAsset = manual;
    this.save(g);
    closeModal('goal-modal');
    this.render();
    showToast('目標已更新');
  },
};

// ── TRADES module ─────────────────────────────────────
const TRADES = {
  get() { return JSON.parse(localStorage.getItem('twsa-trades') || '[]'); },
  save(trades) {
    localStorage.setItem('twsa-trades', JSON.stringify(trades));
    SYNC.markDirty();
  },
  add(trade) {
    const trades = this.get();
    trades.unshift({ ...trade, id: Date.now() });
    this.save(trades);
  },
  getById(id) { return this.get().find(t => t.id === id); },
  update(id, fields) {
    const trades = this.get();
    const idx = trades.findIndex(t => t.id === id);
    if (idx === -1) return false;
    trades[idx] = { ...trades[idx], ...fields };
    this.save(trades);
    return true;
  },
  delete(id) {
    const trades = this.get().filter(t => t.id !== id);
    this.save(trades);
  },

  // 根據所有交易紀錄重新計算持股均價和數量
  recalcPortfolio() {
    const trades = this.get();
    const isUS = APP.activeMarket === 'US';
    const storageKey = isUS ? 'ussa-portfolio' : 'twsa-portfolio';
    const portfolio = JSON.parse(localStorage.getItem(storageKey) || '[]');

    // 過濾當前市場的交易
    const mktTrades = trades.filter(t => (t.market || 'TW') === (isUS ? 'US' : 'TW'));

    // 重新建立每支股票的持倉
    const holdings = {}; // code -> {shares, totalCost, firstDate}
    // 按時間正序處理
    [...mktTrades].reverse().forEach(t => {
      if (!holdings[t.code]) holdings[t.code] = { shares: 0, totalCost: 0, firstDate: t.date };
      if (t.action === 'buy') {
        holdings[t.code].totalCost += t.price * t.shares;
        holdings[t.code].shares    += t.shares;
        if (!holdings[t.code].firstDate || t.date < holdings[t.code].firstDate) holdings[t.code].firstDate = t.date;
      } else if (t.action === 'sell') {
        holdings[t.code].shares -= t.shares;
        // 賣出時均價不變，按比例扣除成本
        if (holdings[t.code].shares > 0) {
          const avgCost = holdings[t.code].totalCost / (holdings[t.code].shares + t.shares);
          holdings[t.code].totalCost -= avgCost * t.shares;
        } else {
          holdings[t.code].totalCost = 0;
        }
      }
    });

    // 更新 portfolio
    const newPortfolio = portfolio.map(s => {
      const h = holdings[s.code];
      if (!h || h.shares <= 0) return null; // 已清倉
      return {
        ...s,
        shares: Math.max(0, Math.round(h.shares * 100) / 100),
        cost:   h.shares > 0 ? +((h.totalCost / h.shares)).toFixed(4) : s.cost,
        date:   h.firstDate || s.date,
      };
    }).filter(Boolean);

    // 保存
    const portfolio_key = isUS ? '_usPortfolio' : '_twPortfolio';
    APP[portfolio_key] = newPortfolio;
    APP.save();
  },

  // ── 交易統計分析：勝率、平均持有天數、平均賺賠比 ──────
  // 用「賣出時的損益」逐筆配對計算（賣出價 vs 當時均價），只統計已實現損益
  renderStats() {
    const el = document.getElementById('trade-stats');
    if (!el) return;
    const trades = this.get();
    const sells = trades.filter(t => t.action === 'sell' && t.realizedPnl != null);
    if (sells.length < 1) { el.innerHTML = ''; return; }

    const wins = sells.filter(t => t.realizedPnl > 0);
    const losses = sells.filter(t => t.realizedPnl <= 0);
    const winRate = wins.length / sells.length * 100;
    const avgWin = wins.length ? wins.reduce((s,t) => s + t.realizedPnl, 0) / wins.length : 0;
    const avgLoss = losses.length ? Math.abs(losses.reduce((s,t) => s + t.realizedPnl, 0) / losses.length) : 0;
    const winLossRatio = avgLoss > 0 ? avgWin / avgLoss : (avgWin > 0 ? Infinity : 0);
    const avgHoldDays = sells.filter(t => t.holdDays != null).length
      ? sells.reduce((s,t) => s + (t.holdDays || 0), 0) / sells.filter(t => t.holdDays != null).length
      : null;

    const fmtRatio = r => r === Infinity ? '∞' : r.toFixed(2);
    const total = sells.reduce((x, t) => x + t.realizedPnl, 0);
    const card = (k, v, c) => `<div class="trade-stat-card"><div class="trade-stat-label">${k}</div><div class="trade-stat-value num" ${c ? `style="color:${c}"` : ''}>${v}</div></div>`;
    el.innerHTML =
      card('累計已實現', (total >= 0 ? '+' : '−') + Math.abs(Math.round(total)).toLocaleString('en-US'), total > 0 ? 'var(--red)' : total < 0 ? 'var(--green-l)' : '') +
      card('勝率', winRate.toFixed(0) + '%', winRate >= 50 ? 'var(--red)' : 'var(--green-l)') +
      card('已實現交易數', sells.length) +
      card('平均賺賠比', fmtRatio(winLossRatio)) +
      card('平均持有天數', avgHoldDays != null ? Math.round(avgHoldDays) + ' 天' : '—');
  },

  // ── 回填舊交易的已實現損益（功能上線前的賣出紀錄沒有 realizedPnl，這裡補算）──
  // 按時間正序重播買賣，算出每次賣出當下的均價，藉此推算損益與持有天數
  backfillRealizedPnl() {
    const trades = this.get();
    const needsBackfill = trades.some(t => t.action === 'sell' && t.realizedPnl == null);
    if (!needsBackfill) return;

    const bySymbol = {}; // code -> { shares, totalCost, firstDate }
    const sorted = [...trades].sort((a, b) => {
      const d = (a.date || '').localeCompare(b.date || '');
      return d !== 0 ? d : (a.id || 0) - (b.id || 0);
    });

    sorted.forEach(t => {
      const key = `${t.market || 'TW'}_${t.code}`;
      if (!bySymbol[key]) bySymbol[key] = { shares: 0, totalCost: 0, firstDate: t.date };
      const h = bySymbol[key];
      if (t.action === 'buy') {
        h.totalCost += t.price * t.shares;
        h.shares += t.shares;
        if (!h.firstDate || t.date < h.firstDate) h.firstDate = t.date;
      } else if (t.action === 'sell') {
        const avgCost = h.shares > 0 ? h.totalCost / h.shares : t.price;
        if (t.realizedPnl == null) {
          t.realizedPnl = +((t.price - avgCost) * t.shares).toFixed(2);
          t.holdDays = h.firstDate ? Math.floor((new Date(t.date) - new Date(h.firstDate)) / 86400000) : null;
        }
        h.totalCost -= avgCost * t.shares;
        h.shares -= t.shares;
      }
    });

    this.save(trades);
  },

  render() {
    this.backfillRealizedPnl();
    this.renderStats();
    const list = document.getElementById('trade-list');
    if (!list) return;
    const trades = this.get();
    if (!trades.length) { list.innerHTML = '<div class="empty-state">暫無交易紀錄</div>'; return; }
    const isUS = APP.activeMarket === 'US';
    const rows = trades.slice(0, 50).map(t => {
      const isBuy = t.action === 'buy';
      const total = t.shares * t.price;
      const tIsUS = (t.market || 'TW') === 'US';
      const totalDisplay = tIsUS ? `US$${total.toFixed(0)}` : (total >= 10000 ? `${(total/10000).toFixed(2)}萬` : `${total.toFixed(0)}元`);
      const priceDisplay = tIsUS ? `US$${t.price}` : `${t.price}`;
      const pnl = t.realizedPnl;
      const pnlHtml = !isBuy && pnl != null ? `<span class="${pnl >= 0 ? 'up' : 'dn'}">${pnl >= 0 ? '+' : '−'}${Math.abs(Math.round(pnl)).toLocaleString('en-US')}</span>` : '<span class="tt-na">—</span>';
      return `<tr>
        <td class="num tt-date">${t.date || '—'}</td>
        <td><span class="ti-action ${isBuy ? 'buy' : 'sell'}">${isBuy ? '買進' : '賣出'}</span></td>
        <td>${t.name || ''} <span class="num tt-code">${t.code}</span>${t.note ? `<div class="tt-note">${t.note}</div>` : ''}</td>
        <td class="num r">${sharesDisp(t.shares, t.market || 'TW')}</td>
        <td class="num r">${priceDisplay}</td>
        <td class="num r">${totalDisplay}${t.fee ? `<div class="tt-note">稅費 ${t.fee}</div>` : ''}</td>
        <td class="num r">${pnlHtml}</td>
        <td class="r"><button class="tt-edit" onclick="openEditTrade(${t.id})" title="編輯">編輯</button></td>
      </tr>`;
    }).join('');
    list.innerHTML = `<div class="tt-wrap"><table class="trade-table"><thead><tr><th>日期</th><th>動作</th><th>標的</th><th class="r">數量</th><th class="r">價格</th><th class="r">金額</th><th class="r">已實現損益</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  },
};

// ── SIGNAL module（統一買賣訊號，優先用技術分析）────
const SIGNAL = {
  // 7 級訊號
  LEVELS: [
    { tier:0, label:'緊急出場', short:'🔴 出清',  cls:'signal-emergency'   },
    { tier:1, label:'強力賣出', short:'🔴 大賣',  cls:'signal-strong-sell' },
    { tier:2, label:'建議減碼', short:'🟠 小賣',  cls:'signal-sell'        },
    { tier:3, label:'持有觀望', short:'⚪ 觀望',  cls:'signal-hold'        },
    { tier:4, label:'可考慮加碼',short:'🟢 小買', cls:'signal-buy'         },
    { tier:5, label:'積極買進', short:'🟢 大買',  cls:'signal-strong-buy'  },
    { tier:6, label:'強力買進', short:'🟢 全買',  cls:'signal-max-buy'     },
  ],

  // 完整評分（有技術分析時用）
  // vixOverride: 選填，讓呼叫端明確指定要用的VIX調整值。不傳的話預設讀取「現在」的VIX（即時系統用）。
  // 回測一定要明確傳0，因為VIX.score是全域變數、只反映「現在當下」的VIX，
  // 沒有辦法查到「歷史上某一天的VIX是多少」，拿現在的VIX套用在模擬的歷史某一天身上就是偷看未來。
  // ★ 停損和買賣訊號分開：訊號（買入／賣出／持有）只看市場面，虧損不再強制改成減碼或緊急出場；
  // 停損狀態另外標在損益欄和下單建議（stopLevel）。
  // 門檻：長線 −15% 停損評估、−25% 停損；短線 −8% 停損
  STOP: { long: { review: -15, stop: -25 }, short: { stop: -8 } },
  // 停利同樣只標示、不改訊號：長線 +30% 停利評估；短線 +20% 停利
  PROFIT: { long: { review: 30 }, short: { take: 20 } },
  profitLevel(gainPct, mode = 'long') {
    if (!(gainPct > 0)) return null;
    if (mode === 'short') return gainPct >= this.PROFIT.short.take ? { level: 'take', label: '停利', threshold: this.PROFIT.short.take } : null;
    return gainPct >= this.PROFIT.long.review ? { level: 'review', label: '停利評估', threshold: this.PROFIT.long.review } : null;
  },
  // 損益欄／下單建議要顯示的標籤（停損或停利，最多一個）
  // 達停利線時再看趨勢（移動停利）：仍向上 → 續抱、跌破移動停利線 → 出場、其他 → 原標籤
  pnlTag(gainPct, mode = 'long', code = null, price = null, ind = null) {
    const s = this.stopLevel(gainPct, mode);
    if (s) return { ...s, kind: 'stop' };
    const p = this.profitLevel(gainPct, mode);
    if (!p) return null;
    const t = code || ind ? this.profitTrend(code, mode, price, ind) : null;
    const tag = { ...p, kind: 'profit', ...(t || {}) };
    if (t?.trend === 'up') tag.label = p.label + '・續抱';
    if (t?.trend === 'down') tag.label = p.label + '・出場';
    return tag;
  },
  // 移動停利線：短線 20 日均線、長線 60 日均線
  profitTrend(code, mode = 'long', price = null, indIn = null) {
    const ind = indIn || (typeof ANALYSIS !== 'undefined' ? ANALYSIS._cache[code]?.ind : null);
    if (!ind) return null;
    const trailName = mode === 'short' ? '20 日均線' : '60 日均線';
    const trail = mode === 'short' ? ind.ma20 : (ind.ma60 || ind.ma20);
    if (!(trail > 0)) return null;
    const px = price > 0 ? price : ind.last?.c;
    let score = 0;
    try { score = ANALYSIS._calcScore(ind); } catch(e) {}
    const trend = px < trail || score <= -2 ? 'down' : score >= 2 ? 'up' : 'flat';
    return { trend, trail: +(+trail).toFixed(trail >= 100 ? 1 : 2), trailName, brokeTrail: px < trail };
  },
  stopLevel(gainPct, mode = 'long') {
    if (!(gainPct < 0)) return null;
    const t = mode === 'short' ? this.STOP.short : this.STOP.long;
    if (gainPct <= t.stop) return { level: 'stop', label: '停損', threshold: t.stop };
    if (t.review != null && gainPct <= t.review) return { level: 'review', label: '停損評估', threshold: t.review };
    return null;
  },
  fromScore(score, gainPct, supportBreak, mode = 'long', vixOverride = null) {
    // gainPct 不再影響訊號：停損／停利由 pnlTag 另外標示（參數保留給呼叫端相容）
    const vixAdj = vixOverride != null ? vixOverride : (VIX.score || 0);
    const adjusted = score + vixAdj * 0.5;
    const isLong = mode === 'long';

    if (isLong) {
      // 技術面訊號（±10 範圍）
      if (adjusted < 0)    return this.LEVELS[3];
      if (adjusted < 4)    return this.LEVELS[3];  // 長線偏中性也持有
      if (adjusted < 6)    return this.LEVELS[4];
      if (adjusted < 8)    return this.LEVELS[5];
      return this.LEVELS[6];
    }

    // 短線模式（±10 範圍）
    // ★ 獲利了結改為建議性（不強制 sell，改用 buy/hold 訊號）
    if (supportBreak) return this.LEVELS[0]; // 跌破支撐（技術面）
    if (adjusted <= -5)  return this.LEVELS[1];
    if (adjusted <= -2)  return this.LEVELS[2];
    if (adjusted < 2)    return this.LEVELS[3];
    if (adjusted < 5)    return this.LEVELS[4];
    if (adjusted < 7)    return this.LEVELS[5];
    return this.LEVELS[6];
  },

  // 快速估算（沒有技術分析時，純用損益%）
  quickEstimate(stock) {
    if (!stock.price) return { ...this.LEVELS[3], label:'待更新', short:'⚫ —' };

    const mode = APP.getStockMode(stock.code);
    const isLong = mode === 'long';

    // ★ 優先用此股票自己的快取分析結果
    const cached = ANALYSIS._cache[stock.code];
    const cachedInd = cached?.ind || null;
    if (cachedInd) {
      const score = ANALYSIS._calcScore(cachedInd);
      const gainPct = (stock.price - stock.cost) / stock.cost * 100;
      const supportBreak = stock.price < (cachedInd.support || 0) * 0.98;
      return this.fromScore(score, gainPct, supportBreak, mode);
    }

    // 當前選中股票但尚未分析完
    if (APP.activeSymbol === stock.code) {
      return { ...this.LEVELS[3], label:'分析中', short:'⏳ —' };
    }

    // 無快取：損益不再決定訊號，等分析完成
    return { ...this.LEVELS[3], label:'待分析', short:'⚪ —' };
  },
};

// ── DASHBOARD module（總覽：所有持股K線+成交量+訊號卡片）──
// 三個主畫面（總覽/個股詳細/績效）互斥切換的共用函式
// ── UI：簡易動畫工具（頁面淡入、數字滾動、FLIP 位移）──────────────
const UI = {
  reduced: () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  // 區塊淡入（重新播放 CSS 動畫）
  enter(el) {
    if (!el || this.reduced()) return;
    el.classList.remove('view-enter'); void el.offsetWidth; el.classList.add('view-enter');
  },
  // 數字平滑滾動到新文字（保留前後綴與小數位數）
  setNum(el, text) {
    const re = /-?\d[\d,]*\.?\d*/;
    const prevText = el.textContent, a = prevText.match(re), b = text.match(re);
    cancelAnimationFrame(el._tw);
    if (this.reduced() || !a || !b || prevText === text || !el.isConnected || el.offsetParent === null) { el.textContent = text; return; }
    const num = x => parseFloat(x.replace(/,/g, ''));
    const from = num(a[0]), to = num(b[0]);
    if (!isFinite(from) || !isFinite(to) || from === to) { el.textContent = text; return; }
    const dec = (b[0].split('.')[1] || '').length, grouped = b[0].includes(',');
    const t0 = performance.now(), D = 550;
    const step = now => {
      const k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
      let v = (from + (to - from) * e).toFixed(dec);
      if (grouped) v = Number(v).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
      el.textContent = k < 1 ? text.replace(re, v) : text;
      if (k < 1) el._tw = requestAnimationFrame(step);
    };
    el._tw = requestAnimationFrame(step);
  },
  // FLIP：記下元素位置 → 改順序 → 滑到新位置
  snap(els) { const m = new Map(); els.forEach(e => m.set(e, e.getBoundingClientRect())); return m; },
  flip(before, ms = 380) {
    if (this.reduced()) return;
    before.forEach((r0, el) => {
      if (!el.isConnected) return;
      const r1 = el.getBoundingClientRect(), dx = r0.left - r1.left, dy = r0.top - r1.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], { duration: ms, easing: 'cubic-bezier(.2,.7,.2,1)' });
    });
  },
  syncMarket() {
    const sw = document.querySelector('.market-switch');
    if (sw) sw.dataset.active = APP.activeMarket;
  },
};
document.addEventListener('DOMContentLoaded', () => UI.syncMarket());

function showMainView(view) {
  const dv = document.getElementById('dashboard-content');
  const detail = document.getElementById('detail-content');
  const perf = document.getElementById('performance-content');
  const cal = document.getElementById('calendar-page-content');
  const bt = document.getElementById('backtest-content');
  const scr = document.getElementById('screener-page-content');
  const theater = document.getElementById('theater-content');
  const sidebar = document.querySelector('.sidebar');
  const layout = document.querySelector('.app-layout');
  const showIf = (el, name) => {
    if (!el) return;
    const was = el.style.display !== 'none';
    el.style.display = view === name ? '' : 'none';
    if (view === name && !was && view !== 'theater') UI.enter(el); // 新顯示的頁面淡入
  };
  showIf(dv, 'dashboard'); showIf(detail, 'detail'); showIf(perf, 'performance');
  showIf(cal, 'calendar'); showIf(bt, 'backtest'); showIf(scr, 'screener'); showIf(theater, 'theater');
  // 改版：側邊欄改成頁面導覽，只有劇場模式（全螢幕3D）才隱藏
  const hideSidebar = false; // 劇場模式也保留頁面導覽（與其他頁一致）
  document.querySelectorAll('#pnav .navlink').forEach(a => {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  if (sidebar) sidebar.style.display = hideSidebar ? 'none' : '';
  if (layout) layout.classList.toggle('sidebar-hidden', hideSidebar);
  if (view === 'theater' && typeof Theater !== 'undefined') Theater.onEnter();
  if (view !== 'theater' && typeof Theater !== 'undefined') Theater.onExit();
}

// ── ALLOC：總覽「產業配置」（改版步驟7）──────────────────
// 一條依產業比重切段的橫條（斜線雕刻紋），最大產業用金色；30% 處畫集中度警戒線
const ALLOC = {
  _PATTERNS: ['p-gold', 'p-a', 'p-b', 'p-c', 'p-d', 'p-e', 'p-f'],
  render() {
    const bar = document.getElementById('alloc-bar'), list = document.getElementById('alloc-list');
    if (!bar || !list) return;
    const isUS = APP.activeMarket === 'US';
    const fx = isUS ? CURRENCY.toTWD(1) : 1;
    const groups = {};
    let total = 0;
    APP.portfolio.forEach(s => {
      const v = (s.price ?? s.cost) * s.shares * fx;
      const sec = getStockSector(s.code);
      (groups[sec] = groups[sec] || { name: sec, val: 0, stocks: [] });
      groups[sec].val += v; groups[sec].stocks.push(s.name || s.code);
      total += v;
    });
    const secs = Object.values(groups).sort((a, b) => b.val - a.val);
    const note = document.getElementById('alloc-note');
    if (!total || !secs.length) {
      bar.innerHTML = ''; list.innerHTML = '<div class="sb-empty">尚無持股</div>';
      if (note) note.textContent = '';
      return;
    }
    secs.forEach((g, i) => { g.pct = g.val / total * 100; g.pat = this._PATTERNS[Math.min(i, this._PATTERNS.length - 1)]; });
    bar.innerHTML = secs.map(g =>
      `<i class="al-seg ${g.pat}" style="width:${g.pct.toFixed(2)}%" title="${g.name} ${g.pct.toFixed(1)}%：${g.stocks.join('、')}"></i>`).join('') +
      `<i class="al-limit" style="left:30%" title="單一產業 30% 集中度警戒線"></i>`;
    list.innerHTML = secs.map(g => `
      <div class="al-row ${g.pct >= 30 ? 'warn' : ''}">
        <i class="al-sw ${g.pat}"></i>
        <span class="al-name">${g.name}</span>
        <span class="al-stocks">${g.stocks.join('、')}</span>
        <span class="num al-pct">${g.pct.toFixed(1)}%</span>
      </div>`).join('');
    if (note) {
      const top = secs[0];
      note.textContent = `最大單一產業 ${top.name} ${top.pct.toFixed(0)}%` + (top.pct >= 30 ? '　超過 30% 警戒線' : '');
      note.className = 'lg-note' + (top.pct >= 30 ? ' al-warn' : '');
    }
  },
};

// ── EVTL：總覽「事件時間軸」（改版步驟7）──────────────────
// 未來 60 天的總經事件（FOMC／CPI／非農…）與持股除權息，畫在一條刻度尺上（菱形＝事件）
const EVTL = {
  SPAN: 60,
  _exdiv: [],
  async loadExDiv() {
    try {
      const codes = new Set(APP.portfolio.map(s => s.code));
      const all = await ExDividend.getUpcomingForPortfolio();
      this._exdiv = all.filter(e => codes.has(e.code));
    } catch(e) { this._exdiv = []; }
    this.render();
  },
  render() {
    const el = document.getElementById('evtl');
    if (!el) return;
    const span = this.SPAN;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const days = d => Math.round((new Date(d + 'T00:00:00') - today) / 86400000);
    const macro = MacroEvents.getUpcoming(span).map(e => ({ d: e.daysUntil, label: e.label, kind: 'macro', date: e.date }));
    const name = c => APP.portfolio.find(s => s.code === c)?.name || c;
    const ex = this._exdiv.map(e => ({ d: days(e.date), label: `${name(e.code)} 除權息${e.estimated ? '（估）' : ''}`, kind: 'exdiv', date: e.date }))
      .filter(e => e.d >= 0 && e.d <= span);
    const evs = [...macro, ...ex].sort((a, b) => a.d - b.d);
    // 上方：刻度尺＋菱形（只畫位置，名稱在下方清單；滑鼠移到菱形上也看得到）
    let ticks = '';
    for (let d = 0; d <= span; d += 5) ticks += `<i class="ev-tick ${d % 30 === 0 ? 'major' : ''}" style="left:${d / span * 100}%"></i>`;
    const mlab = [0, 30, 60].map(d => {
      const dt = new Date(today.getTime() + d * 86400000);
      return `<span class="ev-mlab num" style="left:${d / span * 100}%;transform:translateX(${d === 0 ? '0' : d === span ? '-100%' : '-50%'})">${d === 0 ? '今天' : `${dt.getMonth() + 1}/${dt.getDate()}`}</span>`;
    }).join('');
    // 同一天的事件疊高一點，不會完全蓋住
    const stack = {};
    const dias = evs.map(e => {
      const k = stack[e.d] = (stack[e.d] || 0) + 1;
      return `<i class="ev-dia ${e.kind} ${e.d <= 3 ? 'soon' : ''}" style="left:${e.d / span * 100}%;margin-top:${-(k - 1) * 11}px" title="${e.date} ${e.label}"></i>`;
    }).join('');
    // 下方：清單（跟左邊產業配置同樣的列表樣式）
    const WK = '日一二三四五六';
    const MAX = 6;
    const rows = evs.slice(0, MAX).map(e => {
      const dt = new Date(e.date + 'T00:00:00');
      return `<div class="ev-row ${e.d <= 3 ? 'soon' : ''}">
        <i class="ev-dia ${e.kind}"></i>
        <span class="num ev-date">${dt.getMonth() + 1}/${dt.getDate()}（${WK[dt.getDay()]}）</span>
        <span class="ev-name">${e.label}</span>
        <span class="num ev-left">${e.d === 0 ? '今天' : e.d + ' 天後'}</span>
      </div>`;
    }).join('');
    const more = evs.length > MAX ? `<div class="ev-more">還有 ${evs.length - MAX} 件（滑鼠移到上方菱形查看）</div>` : '';
    el.innerHTML = `<div class="ev-track"><i class="ev-axis"></i>${ticks}${dias}${mlab}</div>` +
      (evs.length ? `<div class="ev-list">${rows}${more}</div>` : '<div class="sb-empty">未來 60 天沒有重大事件</div>');
    const legend = document.getElementById('evtl-count');
    if (legend) legend.textContent = evs.length ? `未來 ${span} 天 ${evs.length} 件` : '';
    this._renderedDay = today.getTime();
  },
};

// 網站一直開著時：跨日就重畫時間軸（倒數天數、今天的位置）、每 6 小時重抓除權息
setInterval(() => {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  if (EVTL._renderedDay && EVTL._renderedDay !== t.getTime()) EVTL.loadExDiv();
}, 10 * 60 * 1000);
setInterval(() => EVTL.loadExDiv(), 6 * 3600 * 1000);

// ── SESSION：左欄「盤勢時鐘」＋底部雕刻紋飾（改版）──────────────────
// 直式刻度尺：台股 09:00–13:30；美股依美東 09:30–16:00 換算成台灣時間顯示
const SESSION = {
  // 以「分鐘」表示的交易時段（台灣當地時間軸；美股可能跨午夜 → 用連續分鐘，可 > 1440）
  _range() {
    const now = new Date();
    if (APP.activeMarket !== 'US') {
      const day = now.getDay();
      return { open: 9 * 60, close: 13 * 60 + 30, nowMin: now.getHours() * 60 + now.getMinutes(), weekday: day >= 1 && day <= 5 && !HOLIDAYS.isHolidayNow('TW'), label: '台股' };
    }
    // 美東時間與台灣時間差（分鐘）
    const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const diff = Math.round((now - et) / 60000); // 夏令 +720、冬令 +780
    const etMin = et.getHours() * 60 + et.getMinutes();
    const etDay = et.getDay();
    return { open: 570 + diff, close: 960 + diff, nowMin: etMin + diff, weekday: etDay >= 1 && etDay <= 5 && !HOLIDAYS.isHolidayNow('US'), label: '美股' };
  },
  _fmt(min) { min = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; },
  _dur(min) { const h = Math.floor(min / 60), m = min % 60; return h ? `${h} 時 ${m} 分` : `${m} 分`; },

  render() {
    const el = document.getElementById('session-clock');
    if (!el) return;
    const r = this._range();
    const len = r.close - r.open;
    const inSession = r.weekday && r.nowMin >= r.open && r.nowMin <= r.close;
    const H = 200; // 刻度尺高度（px）
    const y = m => ((m - r.open) / len * H).toFixed(1);
    let ticks = '';
    for (let m = r.open; m <= r.close; m += 15) {
      const major = (m - r.open) % 60 === 0 || m === r.close;
      ticks += `<i class="sc-tick ${major ? 'major' : ''}" style="top:${y(m)}px"></i>`;
      if (major) ticks += `<span class="sc-lab num" style="top:${y(m)}px">${this._fmt(m)}</span>`;
    }
    let state, prog = 0, pointer = '';
    if (inSession) {
      prog = (r.nowMin - r.open) / len;
      state = `<b>盤中</b>距收盤 ${this._dur(r.close - r.nowMin)}`;
      pointer = `<i class="sc-ptr" style="top:${(prog * H).toFixed(1)}px"></i><span class="sc-now num" style="top:${(prog * H).toFixed(1)}px">${this._fmt(r.nowMin)}</span>`;
    } else if (r.weekday && r.nowMin < r.open) {
      const pre = APP.activeMarket === 'US' && APP.usSession() === 'pre';
      const trial = APP.activeMarket !== 'US' && APP.isTWTrial();
      state = `<b>${pre ? '盤前' : trial ? '試撮' : '開盤前'}</b>距開盤 ${this._dur(r.open - r.nowMin)}`;
    } else if (APP.activeMarket === 'US' && APP.usSession() === 'post') {
      prog = 1;
      state = `<b>盤後</b>至 ${this._fmt(r.close + 240)} 結束`;
    } else {
      prog = r.weekday && r.nowMin > r.close ? 1 : 0;
      state = r.weekday && r.nowMin > r.close ? '<b>已收盤</b>' : '<b>休市</b>';
    }
    el.innerHTML = `
      <div class="sc-head"><span>${r.label}盤勢</span><span class="sc-state ${inSession ? 'on' : ''}">${inSession ? '●' : '○'}</span></div>
      <div class="sc-rule" style="height:${H}px">
        <i class="sc-axis"></i><i class="sc-fill" style="height:${(prog * H).toFixed(1)}px"></i>${ticks}${pointer}
      </div>
      <div class="sc-foot ${inSession ? 'on' : ''}">${state}</div>`;
  },

};
setInterval(() => SESSION.render(), 30000);
// 不等報價載入完，頁面一打開就先畫出盤勢時鐘與左欄底紋
document.addEventListener('DOMContentLoaded', () => { SESSION.render(); PORCELAIN.apply('gold'); });

// ── 左欄底紋：青花瓷（海水紋＋如意雲紋＋回紋邊），由下往上淡出 ─────────
const PORCELAIN = {
  COLORS: { blue: ['#2F5FB3', '#5B86D6'], gold: ['#C9A55C', '#E6C98A'] },
  _svg(c1, c2) {
    // 單一圖塊 120×120：下半海水紋（同心弧魚鱗）、上半如意雲紋（雙捲渦）
    const W = 120, H = 120;
    let s = '';
    // 海水紋：每列錯半格，同心弧 4 圈；後畫的列用黑底蓋住前一列下緣，形成魚鱗
    const R = 15;
    for (let row = 0; row < 5; row++) {
      const cy = 60 + row * (R * 0.5) + R * 0.5;
      const off = row % 2 ? R : 0;
      for (let cx = -R + off; cx <= W + R; cx += R * 2) {
        s += `<path d="M${cx - R} ${cy} A${R} ${R} 0 0 1 ${cx + R} ${cy} Z" fill="#000"/>`;
        for (let k = 1; k <= 4; k++) {
          const r = R * k / 4;
          s += `<path d="M${(cx - r).toFixed(1)} ${cy} A${r} ${r} 0 0 1 ${(cx + r).toFixed(1)} ${cy}" fill="none" stroke="${k === 4 ? c1 : c2}" stroke-width="${k === 4 ? 1 : 0.6}"/>`;
        }
      }
    }
    // 如意雲紋：兩個相反方向的捲渦＋連接的雲尾
    const spiral = (x0, y0, dir, scale) => {
      let d = '';
      for (let i = 0; i <= 60; i++) {
        const t = i / 60 * Math.PI * 3.2, r = (1 - i / 60) * 7 * scale + 0.6;
        const x = x0 + dir * r * Math.cos(t), y = y0 + r * Math.sin(t);
        d += (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
      }
      return d;
    };
    const cloud = (x, y, sc) => {
      const a = spiral(x - 8 * sc, y, -1, sc), b = spiral(x + 8 * sc, y, 1, sc);
      const tail = `M${(x - 15 * sc).toFixed(1)} ${(y + 1 * sc).toFixed(1)} Q${x} ${(y + 12 * sc).toFixed(1)} ${(x + 15 * sc).toFixed(1)} ${(y + 1 * sc).toFixed(1)}` +
                   ` M${(x - 4 * sc).toFixed(1)} ${(y - 6 * sc).toFixed(1)} Q${x} ${(y - 13 * sc).toFixed(1)} ${(x + 4 * sc).toFixed(1)} ${(y - 6 * sc).toFixed(1)}`;
      return `<path d="${a} ${b}" fill="none" stroke="${c2}" stroke-width="0.8"/><path d="${tail}" fill="none" stroke="${c1}" stroke-width="1"/>`;
    };
    s += cloud(30, 22, 1) + cloud(90, 44, 0.85);
    // 點綴小圈
    s += `<circle cx="75" cy="14" r="1.4" fill="${c2}"/><circle cx="12" cy="48" r="1.2" fill="${c2}"/>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${s}</svg>`;
  },
  // 回紋（雷紋）邊框條
  _meander(c1) {
    const p = 'M0 15 H4 V4 H16 V12 H8 V8 H12 M16 15 H20 V4 H32 V12 H24 V8 H28';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="18" viewBox="0 0 32 18"><path d="M0 1 H32 M0 17 H32" stroke="${c1}" stroke-width="1"/><path d="${p}" fill="none" stroke="${c1}" stroke-width="1.1"/></svg>`;
  },
  apply(variant) {
    const [c1, c2] = this.COLORS[variant] || this.COLORS.gold;
    const enc = s => `url("data:image/svg+xml;utf8,${encodeURIComponent(s)}")`;
    const img = `${enc(this._meander(c1))}, ${enc(this._svg(c1, c2))}`;
    document.querySelectorAll('#nav-porcelain, .cal-deco').forEach(el => { el.style.backgroundImage = img; });
  },
};

// ── DETAIL：個股頁右側「系統判斷」＋「我的持倉」（改版個股頁 2）──────────────
const DETAIL = {
  async renderAside() {
    const box = document.getElementById('detail-aside');
    const code = APP.activeSymbol;
    if (!box) return;
    this.renderLower();
    if (!code) { box.innerHTML = ''; return; }
    const hold = APP.portfolio.find(s => s.code === code);
    const watch = APP.watchlist.find(s => s.code === code);
    const s = hold || watch || { code };
    const q = DATA.priceStore[code];
    const price = q?.price ?? s.price;
    const isUS = DATA.isUSCode(code);
    const money = n => (n >= 0 ? '+' : '−') + (isUS ? 'US$' : '') + Math.abs(Math.round(n)).toLocaleString('en-US');

    // 系統判斷：7 級訊號＋指針（跟帳冊同一套）
    const sig = price ? SIGNAL.quickEstimate(hold ? { ...hold, price } : { code, price, cost: price }) : null;
    const tier = sig?.tier ?? 3;
    const sigCol = tier <= 2 ? 'var(--green-l)' : tier >= 4 ? 'var(--red)' : 'var(--text-2)';
    const mode = APP.getStockMode(code) === 'short' ? '短線' : '長線';

    // 15 日預估（用 2 年日線，跟帳冊同一套預測引擎；不受上方 K 線單位影響）
    let fcHtml = '<span class="num" style="color:var(--text-3)">計算中…</span>';
    let hist = DATA.histCache[`${code}_2y`]?.data;
    if (!hist) { try { hist = await DATA.fetchHistory(code, '2y'); } catch(e) { hist = null; } }
    if (APP.activeSymbol !== code) return; // 等資料時已切到別檔
    if (hist?.length > 20) {
      const d = hist.map(x => ({ ...x })); CHART._patchCandleData(d, code);
      const p = Dashboard._miniPredict(d, 15, code);
      if (p) fcHtml = `<span class="num ${p.pctChange > 0 ? 'up' : p.pctChange < 0 ? 'dn' : ''}">${p.pctChange >= 0 ? '+' : ''}${p.pctChange.toFixed(1)}%</span><span class="da-sub">${p.trend.short}</span>`;
    }

    // 我的持倉
    let posHtml;
    if (hold && price) {
      const fx = isUS ? CURRENCY.toTWD(1) : 1;
      const pnl = (price - hold.cost) * hold.shares, pnlPct = (price - hold.cost) / hold.cost * 100;
      const total = APP.portfolio.reduce((a, x) => a + (x.price ?? x.cost) * x.shares, 0) || 1;
      const weight = price * hold.shares / total * 100;
      const days = hold.date ? Math.floor((Date.now() - new Date(hold.date).getTime()) / 86400000) : null;
      const annual = days && days > 7 ? ((price / hold.cost) ** (365 / days) - 1) * 100 : null;
      const mkt = hold.market || APP.activeMarket;
      const pc = pnl > 0 ? 'up' : pnl < 0 ? 'dn' : '';
      posHtml = `
        <div class="da-row"><span>持有</span><span class="num">${sharesDisp(hold.shares, mkt)}</span></div>
        <div class="da-row"><span>均價</span><span class="num da-link" onclick="openEditCostModal('${code}','${mkt}')" title="點擊修改均價">${(+hold.cost).toFixed(2)}</span></div>
        <div class="da-row"><span>未實現損益</span><span class="num ${pc}">${money(pnl)}<small>${pnlPct >= 0 ? '+' : '−'}${Math.abs(pnlPct).toFixed(1)}%</small></span></div>
        ${isUS ? `<div class="da-row"><span>約台幣</span><span class="num ${pc}">${(pnl * fx >= 0 ? '+' : '−')}${Math.abs(Math.round(pnl * fx)).toLocaleString('en-US')}</span></div>` : ''}
        <div class="da-row"><span>佔投組</span><span class="num">${weight.toFixed(1)}%</span></div>
        ${days != null ? `<div class="da-row"><span>持有天數</span><span class="num">${days} 天${annual != null ? `<small>年化 ${annual >= 0 ? '+' : ''}${annual.toFixed(0)}%</small>` : ''}</span></div>` : ''}
        <div class="da-acts">
          <button class="lg-tool" onclick="openBuyModal('${code}', ${APP.portfolio.indexOf(hold)})">＋ 加碼</button>
          <button class="lg-tool" onclick="openSellStockModal('${code}', ${APP.portfolio.indexOf(hold)})">－ 賣出</button>
        </div>`;
    } else {
      posHtml = `<div class="da-empty">${watch ? '自選觀察中，尚未持有' : '尚未持有'}</div>
        <div class="da-acts"><button class="lg-tool gold" onclick="openAddModal()">＋ 新增持股</button></div>`;
    }

    box.innerHTML = `
      <section class="da-sec">
        <div class="da-k">系統判斷 <span class="da-mode">${mode}</span></div>
        <div class="da-sig" style="color:${sigCol}">${sig ? sig.label : '—'}</div>
        <div class="da-needle"><i style="left:${(tier / 6 * 100).toFixed(0)}%;border-top-color:${sigCol}"></i></div>
        <div class="da-scale"><span>減碼</span><span>觀望</span><span>買進</span></div>
        <div class="da-row da-fc"><span>15 日預估</span><span class="da-fcv">${fcHtml}</span></div>
      </section>
      <section class="da-sec">
        <div class="da-k">我的持倉</div>
        ${posHtml}
      </section>`;
  },
  // ── 下方三格（技術儀表／法人籌碼／已實現交易）＋同產業個股（個股頁 3）──
  renderLower() {
    const box = document.getElementById('detail-lower');
    if (!box) return;
    const code = APP.activeSymbol;
    if (!code) { box.innerHTML = ''; return; }
    const isUS = DATA.isUSCode(code);
    const ind = ANALYSIS._cache?.[code]?.ind || (ANALYSIS.lastSymbol === code ? ANALYSIS.lastInd : null);
    const f = (v, d = 1) => Number.isFinite(+v) && v != null ? (+v).toFixed(d) : '—';

    // 1) 技術儀表
    let tech = '<div class="da-empty">分析資料載入中…</div>';
    if (ind) {
      const rsi = +ind.rsi, K = +ind.K, D = +ind.D;
      const rsiTxt = rsi >= 70 ? '過熱' : rsi <= 30 ? '超賣' : '中性';
      const rsiCol = rsi >= 70 ? 'var(--red)' : rsi <= 30 ? 'var(--green-l)' : 'var(--text-2)';
      const pos = Number.isFinite(rsi) ? Math.max(0, Math.min(100, rsi)) : 50;
      const macdUp = ind.hist > 0;
      tech = `
        <div class="dl-gauge"><i class="dl-zone lo"></i><i class="dl-zone hi"></i><i class="dl-pin" style="left:${pos}%"></i></div>
        <div class="dl-gl"><span>0</span><span>30</span><span>70</span><span>100</span></div>
        <div class="da-row"><span>RSI(14)</span><span class="num" style="color:${rsiCol}">${f(rsi)}<small>${rsiTxt}</small></span></div>
        <div class="da-row"><span>KD</span><span class="num">${f(K)} / ${f(D)}<small>${ind.kdGolden ? '黃金交叉' : ind.kdDead ? '死亡交叉' : K > D ? 'K 在 D 上' : 'K 在 D 下'}</small></span></div>
        <div class="da-row"><span>MACD 柱</span><span class="num ${macdUp ? 'up' : 'dn'}">${macdUp ? '多方' : '空方'}<small>${ind.macdGolden ? '黃金交叉' : ind.macdDead ? '死亡交叉' : f(ind.hist, 2)}</small></span></div>
        <div class="da-row"><span>ADX 趨勢</span><span class="num">${f(ind.adx)}<small>${ind.adx >= 25 ? '趨勢明確' : '盤整'}</small></span></div>
        <div class="da-row"><span>均線排列</span><span class="num ${ind.maBull ? 'up' : ''}">${ind.maBull ? '多頭排列' : '未成多頭'}</span></div>
        <div class="dl-more"><a onclick="document.querySelector('.tab-btn[data-tab=tech]')?.click();document.getElementById('pane-tech')?.scrollIntoView({block:'nearest'})">完整指標 →</a></div>`;
    }

    // 2) 法人籌碼（近 5 日；台股限定）
    let inst;
    if (isUS) inst = '<div class="da-empty">美股無三大法人資料</div>';
    else {
      if (!DATA.institutionalCache && !this._instAsked) { this._instAsked = true; DATA.fetchInstitutional().then(() => { if (APP.activeSymbol === code) this.renderLower(); }).catch(() => {}); }
      const hist = DATA.getInstHistory(code).slice(-5);
      if (!hist.length) inst = '<div class="da-empty">尚無法人資料（開啟網站後逐日累積）</div>';
      else {
        const mx = Math.max(1, ...hist.map(h => Math.abs(h.total)));
        const lot = n => (n >= 0 ? '+' : '−') + Math.round(Math.abs(n) / 1000).toLocaleString('en-US') + '張';
        const last = hist[hist.length - 1];
        // 標出資料日；超過 7 天沒更新就明講是舊資料
        const lastD = new Date(last.date + 'T00:00:00'), age = (Date.now() - lastD) / 864e5;
        const dateRow = `<div class="da-row"><span>資料日</span><span class="num ${age > 7 ? 'dl-stale' : ''}">${lastD.getMonth() + 1}/${lastD.getDate()}${age > 7 ? '（舊資料）' : ''}</span></div>`;
        inst = `<div class="dl-bars">${hist.map(h => `<div class="dl-bar" title="${h.date}　合計 ${lot(h.total)}"><i class="${h.total >= 0 ? 'up' : 'dn'}" style="height:${Math.max(3, Math.abs(h.total) / mx * 30).toFixed(0)}px;${h.total >= 0 ? 'bottom:50%' : 'top:50%'}"></i><em>${h.date.slice(-5).replace('-', '/')}</em></div>`).join('')}<i class="dl-zero"></i></div>
          ${dateRow}
          <div class="da-row"><span>外資</span><span class="num ${last.foreign >= 0 ? 'up' : 'dn'}">${lot(last.foreign)}</span></div>
          <div class="da-row"><span>投信</span><span class="num ${last.trust >= 0 ? 'up' : 'dn'}">${lot(last.trust)}</span></div>
          <div class="da-row"><span>自營商</span><span class="num ${last.dealer >= 0 ? 'up' : 'dn'}">${lot(last.dealer)}</span></div>`;
      }
    }

    // 3) 已實現交易（此檔）
    const sells = TRADES.get().filter(t => t.code === code && t.action === 'sell' && t.realizedPnl != null);
    let real;
    if (!sells.length) real = '<div class="da-empty">這檔還沒有賣出紀錄</div>';
    else {
      const tot = sells.reduce((a, t) => a + t.realizedPnl, 0), wins = sells.filter(t => t.realizedPnl > 0).length;
      const m = n => (n >= 0 ? '+' : '−') + Math.abs(Math.round(n)).toLocaleString('en-US');
      real = `
        <div class="da-row"><span>累計已實現</span><span class="num ${tot >= 0 ? 'up' : 'dn'}">${m(tot)}</span></div>
        <div class="da-row"><span>賣出次數／勝率</span><span class="num">${sells.length} 次<small>${Math.round(wins / sells.length * 100)}%</small></span></div>
        ${sells.slice(0, 3).map(t => `<div class="da-row dl-tr"><span>${t.date || ''}</span><span class="num ${t.realizedPnl >= 0 ? 'up' : 'dn'}">${m(t.realizedPnl)}</span></div>`).join('')}`;
    }

    // 4) 同產業個股
    const sec = getStockSector(code);
    const nameOf = c => APP.portfolio.find(s => s.code === c)?.name || APP.watchlist.find(s => s.code === c)?.name || RECOMMEND?.CANDIDATES?.find(x => x.code === c)?.name || c;
    const own = [...APP.portfolio, ...APP.watchlist].filter(s => s.code !== code && getStockSector(s.code) === sec);
    const ownCodes = new Set(own.map(s => s.code));
    const ref = Object.keys(SECTOR_MAP).filter(c => c !== code && SECTOR_MAP[c] === sec && !ownCodes.has(c));
    const chip = (c, clickable) => {
      const q = DATA.priceStore[c]; const pct = q?.price && q.prevClose ? (q.price - q.prevClose) / q.prevClose * 100 : null;
      return `<button class="dl-peer ${clickable ? '' : 'ref'}" ${clickable ? `onclick="NAV.pickStock('${c}')"` : 'disabled title="尚未加入持股／自選"'}><b>${nameOf(c)}</b>${nameOf(c) === c ? '' : `<span class="num">${c}</span>`}${pct == null ? '' : `<em class="num ${pct > 0 ? 'up' : pct < 0 ? 'dn' : ''}">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</em>`}</button>`;
    };
    const peers = (own.length || ref.length)
      ? own.map(s => chip(s.code, true)).join('') + ref.slice(0, 8).map(c => chip(c, false)).join('')
      : '<span class="da-empty">沒有同產業資料</span>';

    box.innerHTML = `
      <div class="dl-grid">
        <section class="da-sec"><div class="da-k">技術儀表</div>${tech}</section>
        <section class="da-sec"><div class="da-k">法人籌碼 <span class="da-mode">近 5 日</span></div>${inst}</section>
        <section class="da-sec"><div class="da-k">已實現交易</div>${real}</section>
      </div>
      <section class="da-sec dl-peers-sec"><div class="da-k">同產業個股 <span class="da-mode">${sec}</span></div><div class="dl-peers">${peers}</div></section>`;
  },
};
// 技術分析跑完（或長短線切換）後，右側判斷跟著更新
(() => {
  const orig = ANALYSIS.run.bind(ANALYSIS);
  ANALYSIS.run = function(...args) {
    const r = orig(...args);
    Promise.resolve(r).then(() => { if (args[1] === APP.activeSymbol) DETAIL.renderAside(); }).catch(() => {});
    return r;
  };
})();

// ── SPIN：花紋圓盤與 logo 的旋轉（開盤慢慢加速、休市慢慢減速，不會突然停）──
const SPIN = {
  items: [
    { id: 'sky-rot-outer', dps: 6 },   // 每秒轉 6 度（約 60 秒一圈）
    { id: 'sky-rot-inner', dps: -4 },  // 反向，約 90 秒一圈
    { id: 'logo-mark', dps: 6 },
  ],
  TAU: 1.4,        // 加減速時間常數（秒）；約 3～4 秒從靜止到全速
  target: 0, v: 0, last: 0, raf: 0,
  set(on) {
    this.target = on && !UI.reduced() ? 1 : 0;
    if (!this.raf) { this.last = performance.now(); this.raf = requestAnimationFrame(t => this.tick(t)); }
  },
  tick(now) {
    const dt = Math.min(0.1, (now - this.last) / 1000); this.last = now;
    this.v += (this.target - this.v) * (1 - Math.exp(-dt / this.TAU));
    if (this.target === 0 && this.v < 0.002) this.v = 0;
    this.items.forEach(it => {
      const el = it.el || (it.el = document.getElementById(it.id));
      if (!el || !el.isConnected) { it.el = null; return; }
      it.ang = ((it.ang || 0) + it.dps * this.v * dt) % 360;
      el.style.transform = `rotate(${it.ang.toFixed(3)}deg)`;
    });
    this.raf = (this.target === 0 && this.v === 0) ? 0 : requestAnimationFrame(t => this.tick(t));
  },
};

// ── SKY：總覽「今日星位」（改版步驟5）──────────────────────
// 雕刻星盤：花瓣數＝持股檔數；盤中旋轉、休市停止；
// 顏色看今日損益正負（紅/綠/白），花瓣起伏深淺看今日漲跌幅（0%→較平、3%以上→最深）
// 漲跌分布條：每檔持股依今日漲跌幅排在 −10%～+10% 的刻度上，點的大小＝持股比重
const SKY = {
  _key: '',

  // 外擺線（epitrochoid）疊層：證券雕刻紋
  _layers(n, layers, pts, scale, amp) {
    const out = [], R = 70, r = R / n;
    for (let k = 0; k < layers; k++) {
      const d = r * (1.5 + 0.28 * k) * amp, rot = k * Math.PI / (n * layers), sc = scale / (R + r + d);
      let p = '';
      for (let i = 0; i <= pts; i++) {
        const t = i / pts * Math.PI * 2;
        const x = (R + r) * Math.cos(t) - d * Math.cos((R + r) / r * t);
        const y = (R + r) * Math.sin(t) - d * Math.sin((R + r) / r * t);
        p += (i ? 'L' : 'M') + ((x * Math.cos(rot) - y * Math.sin(rot)) * sc).toFixed(2) + ' ' + ((x * Math.sin(rot) + y * Math.cos(rot)) * sc).toFixed(2);
      }
      out.push(p);
    }
    return out;
  },

  // 由 APP.renderPortfolioSummary 呼叫：今日損益（原幣）與 %
  update(dayPnl, dayPct, show) {
    const outer = document.getElementById('sky-outer');
    if (!outer) return;
    const n = Math.max(3, Math.min(30, APP.portfolio.length || 6));
    const sign = !show ? 0 : dayPnl > 0 ? 1 : dayPnl < 0 ? -1 : 0;
    const amp = 0.75 + Math.min(1, Math.abs(show ? dayPct : 0) / 3) * 0.6;
    const tint = sign > 0 ? '#FF5A4E' : sign < 0 ? '#22C17A' : '#ECECEC';
    const key = `${n}|${amp.toFixed(2)}|${tint}`;
    if (key !== this._key) {
      this._key = key;
      const G = '#C9A55C';
      const ro = this._layers(n, 6, 1100, 126, amp);
      const st = [[G, 0.6, 0.95], [tint, 0.5, 0.7], [G, 0.55, 0.75], [tint, 0.45, 0.5], [G, 0.5, 0.55], [tint, 0.4, 0.35]];
      outer.innerHTML = ro.map((d, i) => `<path d="${d}" fill="none" stroke="${st[i][0]}" stroke-width="${st[i][1]}" opacity="${st[i][2]}"/>`).join('');
      const inn = this._layers(n * 2, 3, 1100, 100, amp);
      const st2 = [[G, 0.45, 0.9], [tint, 0.4, 0.55], [G, 0.4, 0.6]];
      if (!UI.reduced()) ['sky-outer', 'sky-inner'].forEach(id => { const g = document.getElementById(id); g.classList.remove('sky-morph'); void g.getBoundingClientRect(); g.classList.add('sky-morph'); });
      document.getElementById('sky-inner').innerHTML = inn.map((d, i) => `<path d="${d}" fill="none" stroke="${st2[i][0]}" stroke-width="${st2[i][1]}" opacity="${st2[i][2]}"/>`).join('');
      const bz = document.getElementById('sky-bezel');
      if (bz && !bz.getAttribute('d')) {
        let p = '';
        for (let i = 0; i < 120; i++) {
          const a = i / 120 * Math.PI * 2, r2 = i % 10 === 0 ? 142 : 147;
          p += `M${(Math.cos(a) * 152).toFixed(1)} ${(Math.sin(a) * 152).toFixed(1)}L${(Math.cos(a) * r2).toFixed(1)} ${(Math.sin(a) * r2).toFixed(1)}`;
        }
        bz.setAttribute('d', p);
      }
    }
    const d = new Date();
    const micro = `股票 AGENT　持股 ${APP.portfolio.length} 檔　${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}　`;
    const mt = document.getElementById('sky-micro');
    if (mt) mt.textContent = micro.repeat(4);
    this._dayPct = show ? dayPct : null;
    this.renderSwarm();
  },

  // 盤中旋轉、休市停止（由 _updateMarketStatus 呼叫）
  setSpinning(on) { SPIN.set(on); },


  _benchPct() {
    const code = APP.activeMarket === 'US' ? '^GSPC' : '^TWII';
    const q = DATA.priceStore[code];
    if (q?.price && q.prevClose) return (q.price - q.prevClose) / q.prevClose * 100;
    const h = DATA.histCache?.[`${code}_1d`]?.data;
    if (h?.length >= 2) return (h[h.length - 1].c - h[h.length - 2].c) / h[h.length - 2].c * 100;
    return null;
  },

  renderSwarm() {
    const el = document.getElementById('sky-swarm');
    if (!el) return;
    const isUS = APP.activeMarket === 'US';
    const fx = isUS ? CURRENCY.toTWD(1) : 1;
    const items = APP.portfolio.map(s => {
      const price = s.price ?? s.cost, prev = s.prevClose ?? price;
      return { name: s.name || s.code, code: s.code, pct: prev ? (price - prev) / prev * 100 : 0, val: price * s.shares * fx };
    });
    const total = items.reduce((a, x) => a + x.val, 0) || 1;
    // 自選股：沒有持股比重，固定小點；已在持股內的不重複畫
    const held = new Set(items.map(x => x.code));
    APP.watchlist.forEach(s => {
      if (held.has(s.code) || !(s.price > 0)) return;
      const prev = s.prevClose ?? s.price;
      items.push({ name: s.name || s.code, code: s.code, pct: prev ? (s.price - prev) / prev * 100 : 0, val: 0, watch: true });
    });
    const W = el.clientWidth || 600;
    // 橫軸依當天實際分布縮放（含 0 與大盤），不再固定 ±10%：全部偏漲時左半邊不會空著
    const cap = isUS ? 20 : 10; // 台股漲跌停 ±10%
    const bp0 = this._benchPct();
    const pcts = items.map(x => x.pct).concat(bp0 == null ? [] : [bp0]);
    const lo = Math.max(-cap, Math.min(-2, Math.floor(Math.min(...pcts) - 1)));
    const hi = Math.min(cap, Math.max(2, Math.ceil(Math.max(...pcts) + 1)));
    const clampP = p => Math.max(lo, Math.min(hi, p));
    const X = p => (clampP(p) - lo) / (hi - lo) * 100;
    // 依漲跌幅由小到大放進「車道」，同一車道內左右要隔開（點＋名稱約 80px）
    const lanes = [], BASE = 50, MAXLANE = 4, CAP = 9; // CAP：車道上限（字高 15px 時固定高度內放得下的數量）
    // 依實際字寬排車道（中文 12px、英數約 6.5px）；自選股只顯示代號，避免名稱互相覆蓋
    const tw = s => [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 12 : 6.5), 0);
    // 持股先排（一定有名稱），自選股後排；排不下的自選股只畫點、不顯示代號（hover 仍有提示）
    const order = [...items].sort((a, b) => (a.watch ? 1 : 0) - (b.watch ? 1 : 0) || a.pct - b.pct);
    const placed = order.map(x => {
      const p = clampP(x.pct);
      const size = x.watch ? 12 : Math.round(12 + Math.sqrt(x.val / total * 100) * 3.2);
      const label = x.watch ? x.code : x.name;
      const px = X(p) / 100 * W, lw = tw(label);
      // 靠右邊緣放不下名稱時，名稱改放在點的左側，避免被切掉
      const flip = px + size / 2 + 6 + lw > W - 2;
      const left = flip ? px - size / 2 - 6 - lw - 6 : px - size / 2, right = flip ? px + size / 2 : left + size + 6 + lw + 6;
      let lane = lanes.findIndex(lastRight => left >= lastRight);
      let hide = false;
      if (lane === -1 && lanes.length < CAP) { lanes.push(right); lane = lanes.length - 1; }
      else if (lane === -1) { // 排不下：只畫點，放進離左緣最近結束的車道
        hide = true; lane = lanes.indexOf(Math.min(...lanes));
        lanes[lane] = Math.max(lanes[lane], left + size + 4);
      } else lanes[lane] = right;
      return { x, p, lane, size, label, hide, flip };
    });
    // 高度固定為 4 車道；點太多時壓縮車道間距，不讓區塊長高
    const LANE = lanes.length > MAXLANE ? Math.max(15, 34 * MAXLANE / lanes.length) : 34;
    const dots = placed.map(({ x, p, lane, size, label, hide, flip }) => {
      const c = x.pct > 0 ? '#FF5A4E' : x.pct < 0 ? '#22C17A' : '#8E8E96';
      const pos = `left:${X(p).toFixed(2)}%;bottom:${BASE + lane * LANE}px`;
      const tip = `${x.name} ${x.pct >= 0 ? '+' : ''}${x.pct.toFixed(2)}%${x.watch ? '（自選）' : ''}`;
      if (x.watch) {
        const s = size;
        return `<button class="sky-dot watch${flip ? ' flip' : ''}" data-code="${x.code}" style="${pos};--s:${s}px" title="${tip}" onclick="NAV.pickStock('${x.code}')">
        <svg width="${s}" height="${s}" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.5" fill="none" stroke="${c}" stroke-width="1.4" stroke-dasharray="2.4 2.2" opacity="0.85"/></svg>
        ${hide ? '' : `<span>${label}</span>`}</button>`;
      }
      return `<button class="sky-dot${flip ? ' flip' : ''}" data-code="${x.code}" style="${pos};--s:${size}px" title="${tip}" onclick="NAV.pickStock('${x.code}')">
        <svg width="${size}" height="${size}" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="#000" stroke="${c}" stroke-width="1.2"/><circle cx="10" cy="10" r="5.5" fill="none" stroke="${c}" stroke-width="0.6" stroke-dasharray="1 1.4"/><circle cx="10" cy="10" r="2" fill="${c}"/></svg>
        <span>${x.name}</span></button>`;
    });
    const H = BASE + MAXLANE * 34 + 22;
    let ruler = '';
    for (let v = Math.ceil(lo); v <= hi; v++) {
      const major = v % 5 === 0;
      ruler += `<i class="sky-tick" style="left:${X(v)}%;height:${major ? 10 : 5}px;background:${major ? '#ECECEC' : '#5A5A62'}"></i>`;
    }
    // 刻度文字：0 與每 5% 一格；台股的 ±10% 標成漲停／跌停
    const lab = [];
    for (let v = Math.ceil(lo / 5) * 5; v <= hi; v += 5) {
      const t = v === 0 ? '0' : `${v > 0 ? '+' : '−'}${Math.abs(v)}%`;
      lab.push([v, !isUS && v === 10 ? '漲停 +10%' : !isUS && v === -10 ? '跌停 −10%' : t]);
    }
    const labels = lab.map(([v, t]) => {
      const pos = X(v), sh = pos > 94 ? '-100%' : pos < 6 ? '0%' : '-50%';
      return `<span class="sky-lab num ${v < 0 ? 'dn' : v > 0 ? 'up' : ''}" style="left:${pos}%;transform:translateX(${sh})">${t}</span>`;
    }).join('');
    const bp = bp0, bname = isUS ? 'S&P 500' : '加權';
    const bench = bp == null ? '' :
      `<i class="sky-bench" style="left:${X(bp).toFixed(2)}%;height:${H - 36 - 14}px"></i>
       <i class="sky-bench-tri" style="left:${X(bp).toFixed(2)}%;bottom:${H - 14}px"></i>
       <span class="sky-bench-lab" style="left:${X(bp).toFixed(2)}%;bottom:${H - 26}px">${bname} <span class="num">${bp >= 0 ? '+' : ''}${bp.toFixed(2)}%</span></span>`;
    const dotSnap = new Map();
    el.querySelectorAll('.sky-dot').forEach(d => dotSnap.set(d.dataset.code, d.getBoundingClientRect()));
    el.style.height = (H + 6) + 'px';
    el.innerHTML = `<i class="sky-axis"></i>${ruler}${labels}${bench}${dots.join('')}`;
    if (dotSnap.size && !UI.reduced()) el.querySelectorAll('.sky-dot').forEach(d => {
      const r0 = dotSnap.get(d.dataset.code); if (!r0) return;
      const r1 = d.getBoundingClientRect(), dx = r0.left - r1.left, dy = r0.top - r1.top;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) d.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], { duration: 600, easing: 'cubic-bezier(.2,.7,.2,1)' });
    });
    // 今日 vs 大盤
    const nm = document.getElementById('sky-bench-name');
    if (nm) nm.textContent = bname;
    const vs = document.getElementById('sky-vs'), note = document.getElementById('sky-vs-note');
    if (vs && note) {
      const mine = this._dayPct;
      if (mine == null || bp == null) { vs.textContent = '—'; vs.className = 'ov-v num'; note.textContent = ''; }
      else {
        vs.textContent = `${mine >= 0 ? '+' : ''}${mine.toFixed(2)}%`;
        vs.className = 'ov-v num ' + (mine > 0 ? 'up' : mine < 0 ? 'dn' : '');
        const diff = mine - bp;
        note.textContent = `${diff >= 0 ? '領先' : '落後'} ${Math.abs(diff).toFixed(2)} 點`;
        note.className = 'ov-s ' + (diff >= 0 ? 'up' : 'dn');
      }
    }
  },
};

let _skyResizeT = null;
window.addEventListener('resize', () => { clearTimeout(_skyResizeT); _skyResizeT = setTimeout(() => SKY.renderSwarm(), 200); });

// ── INTEL：總覽下方「市場情報」（AI 循環／類股漲跌／持股法人；由績效頁搬來，步驟 8）──
const INTEL = {
  _allSectors: false,
  render() {
    // 類股漲跌、三大法人只有台股資料，切到美股就隱藏
    const us = APP.activeMarket === 'US';
    ['intel-sec-panel', 'intel-inst-panel'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = us ? 'none' : ''; });
    this.renderAI();
    if (!us) { this.renderSectors(); this.renderInst(); }
  },
  async renderAI() {
    const el = document.getElementById('intel-ai');
    if (!el) return;
    try {
      const r = await AICycle.compute();
      const p = r.phase;
      const pc = v => v == null ? '<span class="num">—</span>' : `<span class="num ${v >= 0 ? 'up' : 'dn'}">${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%</span>`;
      const n = Math.min(r.infraSeries.length, r.appSeries.length);
      const a = r.infraSeries.slice(-n), b = r.appSeries.slice(-n);
      const all = [...a, ...b], lo = Math.min(...all), hi = Math.max(...all), rg = (hi - lo) || 1;
      const path = arr => arr.map((v, i) => `${i ? 'L' : 'M'}${(i / Math.max(1, n - 1) * 520).toFixed(1)} ${(110 - (v - lo) / rg * 100).toFixed(1)}`).join(' ');
      el.innerHTML = `
        <div class="in-phase"><span class="in-phase-n">${p.label}</span><span class="in-desc">${p.desc}</span></div>
        <div class="in-two">
          <div><div class="in-k">基建籃子　台積電／NVDA／ASML／AMD／費半</div><div class="da-row"><span>20 日</span>${pc(r.infraRet20)}</div><div class="da-row"><span>60 日</span>${pc(r.infraRet60)}</div></div>
          <div><div class="in-k">應用籃子　GOOGL／AAPL／MSFT／META</div><div class="da-row"><span>20 日</span>${pc(r.appRet20)}</div><div class="da-row"><span>60 日</span>${pc(r.appRet60)}</div></div>
        </div>
        <svg viewBox="0 0 520 120" width="100%" height="120" preserveAspectRatio="none" aria-hidden="true"><path d="M0 60H520" stroke="#1E1E22"/><path d="${path(b)}" stroke="#8E8E96" stroke-width="1.4" fill="none" stroke-dasharray="5 3" vector-effect="non-scaling-stroke"/><path d="${path(a)}" stroke="#C9A55C" stroke-width="1.8" fill="none" vector-effect="non-scaling-stroke"/></svg>
        <div class="in-legend"><span><i class="lg-gold"></i>基建</span><span><i class="lg-dash"></i>應用</span><span class="in-note">用股價相對強度推論的代理指標，非基本面分析，僅供留意</span></div>`;
    } catch (e) { el.innerHTML = '<div class="da-empty">計算失敗，稍後重試</div>'; }
  },
  async renderSectors() {
    const el = document.getElementById('intel-sec');
    if (!el) return;
    const list = await DATA.fetchSectorRanking();
    const btn = document.getElementById('intel-sec-toggle');
    if (!list.length) { el.innerHTML = '<div class="da-empty">暫無資料</div>'; if (btn) btn.style.display = 'none'; return; }
    const rows = this._allSectors ? list : [...list.slice(0, 5), ...list.slice(-5)].filter((x, i, arr) => arr.indexOf(x) === i);
    const mx = Math.max(...list.map(x => Math.abs(x.chgPct)), 1);
    el.innerHTML = rows.map(x => {
      const up = x.chgPct >= 0, w = Math.abs(x.chgPct) / mx * 50;
      return `<div class="in-sr"><span>${x.name}</span><div class="in-dv"><i style="${up ? 'left' : 'right'}:50%;width:${w}%;background:${up ? 'var(--red)' : 'var(--green-l)'}"></i></div><span class="num ${up ? 'up' : 'dn'}">${up ? '+' : '−'}${Math.abs(x.chgPct).toFixed(2)}%</span></div>`;
    }).join('');
    if (btn) { btn.style.display = list.length > 10 ? '' : 'none'; btn.textContent = this._allSectors ? '只看前後 5 名' : `展開全部 ${list.length} 類 →`; }
  },
  toggleSectors() { this._allSectors = !this._allSectors; this.renderSectors(); },
  async renderInst() {
    const el = document.getElementById('intel-inst');
    if (!el) return;
    const pf = APP._twPortfolio;
    const date = document.getElementById('intel-inst-date');
    if (!pf.length) { el.innerHTML = '<div class="da-empty">尚無台股持股</div>'; if (date) date.textContent = ''; return; }
    const inst = await DATA.fetchInstitutional();
    if (!inst) { el.innerHTML = '<div class="da-empty">暫無資料</div>'; return; }
    const rows = pf.map(s => inst.byCode[s.code] ? { name: s.name, code: s.code, ...inst.byCode[s.code] } : null).filter(Boolean).sort((a, b) => b.total - a.total);
    if (date) date.textContent = `資料日 ${inst.date}`;
    if (!rows.length) { el.innerHTML = '<div class="da-empty">暫無資料（可能還沒收盤公布）</div>'; return; }
    const lot = n => Math.round(n / 1000);
    const mx = Math.max(1, ...rows.flatMap(r => [r.foreign, r.trust, r.dealer].map(v => Math.abs(lot(v)))));
    const cell = (k, v, op) => { const l = lot(v), up = l >= 0; return `<div><div class="in-k">${k} <span class="num ${up ? 'up' : 'dn'}">${up ? '+' : '−'}${Math.abs(l).toLocaleString('en-US')}</span></div><div class="in-dv"><i style="${up ? 'left' : 'right'}:50%;width:${Math.abs(l) / mx * 50}%;background:${up ? 'var(--red)' : 'var(--green-l)'};opacity:${op}"></i></div></div>`; };
    el.innerHTML = rows.map(r => { const t = lot(r.total); return `<div class="in-ir"><div><b>${r.name}</b> <span class="num in-k">${r.code}</span></div>${cell('外資', r.foreign, 1)}${cell('投信', r.trust, 0.8)}${cell('自營商', r.dealer, 0.6)}<div class="num in-tot ${t >= 0 ? 'up' : 'dn'}">${t >= 0 ? '+' : '−'}${Math.abs(t).toLocaleString('en-US')} 張</div></div>`; }).join('');
  },
};

// ── NAV：左側頁面導覽（改版步驟4）──────────────────────
const NAV = {
  _visible(id) { const el = document.getElementById(id); return el && el.style.display !== 'none'; },
  go(view) {
    if (view === 'dashboard') {
      if (!this._visible('dashboard-content')) { showMainView('dashboard'); Dashboard.render(); }
    } else if (view === 'detail') {
      if (!this._visible('detail-content')) showMainView('detail');
      const list = this._stockList();
      if (!APP.activeSymbol) {
        // 打開上次看的那一檔；沒有的話打開帳冊第一檔
        const last = localStorage.getItem(this._lastKey());
        const pick = list.find(x => x.code === last) || list[0];
        if (pick) APP.selectStock(pick.code, pick.idx, pick.source);
      }
      this.refreshSwitch();
      setTimeout(() => CHART.draw(), 80);
    } else if (view === 'performance') {
      if (!this._visible('performance-content')) Performance.toggle();
    } else if (view === 'calendar') {
      if (!this._visible('calendar-page-content')) TradeCalendar.toggle();
    } else if (view === 'backtest') {
      if (!this._visible('backtest-content')) Backtest.toggle();
    } else if (view === 'screener') {
      if (!this._visible('screener-page-content')) { showMainView('screener'); Screener.openPage(); }
    } else if (view === 'theater') {
      if (!this._visible('theater-content')) Theater.toggle();
    }
  },
  _lastKey() { return APP.activeMarket === 'US' ? 'ussa-last-stock' : 'twsa-last-stock'; },
  // 個股切換清單：持股＋自選，依帳冊自訂順序
  _stockList() {
    const order = typeof Dashboard !== 'undefined' ? Dashboard.getOrder() : [];
    const rank = c => { const i = order.indexOf(c); return i === -1 ? 1e6 : i; };
    const hold = APP.portfolio.map((s, idx) => ({ code: s.code, name: s.name, idx, source: 'portfolio' }));
    const watch = APP.watchlist.map((s, idx) => ({ code: s.code, name: s.name, idx, source: 'watch' }))
      .filter(w => !APP.portfolio.some(s => s.code === w.code));
    const byRank = (a, b) => rank(a.code) - rank(b.code);
    return [...hold.sort(byRank), ...watch.sort(byRank)];
  },
  refreshSwitch() {
    const sel = document.getElementById('detail-switch-select');
    if (!sel) return;
    const list = this._stockList();
    const hold = list.filter(x => x.source === 'portfolio'), watch = list.filter(x => x.source === 'watch');
    const opt = x => `<option value="${x.code}" ${x.code === APP.activeSymbol ? 'selected' : ''}>${x.code}　${x.name}</option>`;
    sel.innerHTML = (hold.length ? `<optgroup label="持股">${hold.map(opt).join('')}</optgroup>` : '') +
                    (watch.length ? `<optgroup label="自選">${watch.map(opt).join('')}</optgroup>` : '');
  },
  pickStock(code) {
    const x = this._stockList().find(s => s.code === code);
    if (x) goToStock(x.code, x.idx, x.source);
  },
  stepStock(dir) {
    const list = this._stockList();
    if (!list.length) return;
    const i = list.findIndex(s => s.code === APP.activeSymbol);
    const x = list[(i + dir + list.length) % list.length];
    goToStock(x.code, x.idx, x.source);
  },
};

// ── HOLIDAYS：休市日（台股用證交所公布的年度休市表，含補假；美股依 NYSE 規則計算）──
const HOLIDAYS = {
  _tw: {},      // { year: { 'YYYY-MM-DD': name } }
  _twAsked: {},
  _ymd(y, m, d) { return `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`; },

  // ── 台股 ──
  _twKey: y => `twsa-twholiday-${y}`,
  _twParse(json) {
    const out = {};
    const rows = (json && json.data) || [];
    for (const r of rows) {
      const name = String(r[1] || '').trim();
      // 非休市的註記列（開始交易日、最後交易日）要排除；「市場無交易，僅辦理結算交割」是休市日
      if (/開始交易|最後交易/.test(name)) continue;
      let ds = String(r[0] || '').replace(/[年月]/g, '-').replace(/日/g, '');
      let m = ds.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (!m) { // 民國年或 YYYYMMDD
        const m2 = String(r[0]).match(/^(\d{4})(\d{2})(\d{2})$/);
        if (m2) m = m2;
      }
      if (!m) continue;
      out[this._ymd(+m[1], +m[2], +m[3])] = this._short(name);
    }
    return out;
  },
  // 證交所名稱很長，縮成日曆放得下的簡稱
  _short(name) {
    const rules = [
      [/無交易/, '休市'], [/光復/, '光復節'], [/開國|元旦/, '元旦'], [/春節|除夕/, '春節'],
      [/和平紀念/, '和平紀念日'], [/兒童節|清明/, '清明'], [/掃墓/, '清明'], [/勞動/, '勞動節'],
      [/端午/, '端午'], [/中秋/, '中秋'], [/孔子|教師/, '教師節'], [/國慶/, '國慶日'],
      [/行憲/, '行憲日'], [/調整放假|補班/, '調整放假'],
    ];
    const hit = rules.find(([re]) => re.test(name));
    if (hit) return hit[1];
    return name.replace(/[（(].*$/, '').replace(/紀念日$/, '').slice(0, 6) || '休市';
  },
  async loadTW(year) {
    if (this._tw[year]) return this._tw[year];
    try {
      const raw = localStorage.getItem(this._twKey(year));
      if (raw) {
        const c = JSON.parse(raw);
        // 當年度 7 天更新一次（補假可能臨時公告），過去年度永久
        if (year < new Date().getFullYear() || Date.now() - c.ts < 7 * 86400000) { this._tw[year] = c.map; return c.map; }
      }
    } catch (e) {}
    if (this._twAsked[year]) return {};
    this._twAsked[year] = true;
    try {
      const url = `https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?date=${year}&response=json`;
      const res = await DATA._fetch(url);
      const map = this._twParse(await res.json());
      if (Object.keys(map).length) {
        this._tw[year] = map;
        try { localStorage.setItem(this._twKey(year), JSON.stringify({ ts: Date.now(), map })); } catch (e) {}
        return map;
      }
    } catch (e) {}
    this._twAsked[year] = false;
    return {};
  },

  // ── 美股（NYSE）：固定規則計算 ──
  _nth(y, m, wd, n) { // 該月第 n 個星期 wd（0=日）
    const first = new Date(y, m - 1, 1).getDay();
    return 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
  },
  _lastMon(y, m) { const last = new Date(y, m, 0); return last.getDate() - ((last.getDay() + 6) % 7); },
  _easter(y) { // Anonymous Gregorian algorithm
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
    const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, month - 1, day);
  },
  _usCache: {},
  us(year) {
    if (this._usCache[year]) return this._usCache[year];
    const map = {};
    const add = (d, name) => { map[this._ymd(d.getFullYear(), d.getMonth() + 1, d.getDate())] = name; };
    // 固定日期：週六 → 前一個週五休；週日 → 次一個週一休（元旦遇週六不補）
    const fixed = (m, d, name, noSatShift) => {
      const dt = new Date(year, m - 1, d), wd = dt.getDay();
      if (wd === 6) { if (noSatShift) return; dt.setDate(d - 1); }
      else if (wd === 0) dt.setDate(d + 1);
      add(dt, name);
    };
    fixed(1, 1, '元旦', true);
    add(new Date(year, 0, this._nth(year, 1, 1, 3)), '馬丁路德金恩日');
    add(new Date(year, 1, this._nth(year, 2, 1, 3)), '總統日');
    const es = this._easter(year); es.setDate(es.getDate() - 2); add(es, '耶穌受難日');
    add(new Date(year, 4, this._lastMon(year, 5)), '陣亡將士紀念日');
    if (year >= 2022) fixed(6, 19, '六月節');
    fixed(7, 4, '美國獨立紀念日');
    add(new Date(year, 8, this._nth(year, 9, 1, 1)), '勞動節');
    add(new Date(year, 10, this._nth(year, 11, 4, 4)), '感恩節');
    fixed(12, 25, '聖誕節');
    return (this._usCache[year] = map);
  },

  // ── 查詢（同步；台股需先 loadTW 過才有資料）──
  name(market, dateStr) {
    const y = +dateStr.slice(0, 4);
    return market === 'US' ? (this.us(y)[dateStr] || null) : ((this._tw[y] || {})[dateStr] || null);
  },
  isClosed(market, dateStr) {
    const wd = new Date(dateStr + 'T12:00:00').getDay();
    return wd === 0 || wd === 6 || !!this.name(market, dateStr);
  },
  // 今天是否為「平日但休市」→ 供盤勢時鐘判斷（美股以美東日期為準）
  isHolidayNow(market) {
    const now = new Date();
    if (market === 'US') {
      const p = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
      return !!this.name('US', this._ymd(p.getFullYear(), p.getMonth() + 1, p.getDate()));
    }
    const t = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
    return !!this.name('TW', this._ymd(t.getFullYear(), t.getMonth() + 1, t.getDate()));
  },
};
// 啟動時預載今年與明年（明年表通常 1 月前就會公布，失敗則忽略）
HOLIDAYS.loadTW(new Date().getFullYear()).then(() => { try { SESSION.render(); } catch (e) {} });
HOLIDAYS.loadTW(new Date().getFullYear() + 1);

// ── TradeCalendar module（交易與除權息日曆，月檢視）──────
const TradeCalendar = {
  _year: new Date().getFullYear(),
  _month: new Date().getMonth(), // 0-indexed
  _divCache: null, // 該月除權息事件快取

  toggle() {
    const cal = document.getElementById('calendar-page-content');
    const isShowing = cal.style.display !== 'none';
    if (isShowing) {
      showMainView('detail');
      if (!APP.activeSymbol && APP.portfolio.length) APP.selectStock(APP.portfolio[0].code, 0, 'portfolio');
      else if (CHART.currentData.length) setTimeout(() => CHART.draw(), 50);
    } else {
      showMainView('calendar');
      this.render();
    }
  },

  prevMonth() { this._month--; if (this._month < 0) { this._month = 11; this._year--; } this.render(); },
  nextMonth() { this._month++; if (this._month > 11) { this._month = 0; this._year++; } this.render(); },
  goToday() { this._year = new Date().getFullYear(); this._month = new Date().getMonth(); this.render(); },

  async render() {
    const title = document.getElementById('cal-page-title');
    if (title) title.textContent = `${this._year} 年 ${this._month + 1} 月`;
    const mk = APP.activeMarket === 'US' ? 'US' : 'TW';
    const mkLabel = document.getElementById('cal-market-label');
    if (mkLabel) mkLabel.textContent = mk === 'US' ? '美股 NYSE' : '台股 TWSE';

    // 休市表（台股需先載入該月前後可能跨年的年度表）
    if (mk === 'TW') await Promise.all([HOLIDAYS.loadTW(this._year), HOLIDAYS.loadTW(this._year + (this._month === 11 ? 1 : 0)), HOLIDAYS.loadTW(this._year - (this._month === 0 ? 1 : 0))]);
    await this._loadDivEventsForMonth();

    const grid = document.getElementById('cal-grid');
    if (!grid) return;

    const pad = n => String(n).padStart(2, '0');
    const firstDay = new Date(this._year, this._month, 1);
    const startWeekday = firstDay.getDay();
    const daysInMonth = new Date(this._year, this._month + 1, 0).getDate();
    const daysInPrevMonth = new Date(this._year, this._month, 0).getDate();
    const nowD = new Date();
    const todayStr = `${nowD.getFullYear()}-${pad(nowD.getMonth() + 1)}-${pad(nowD.getDate())}`;

    const trades = TRADES.get();
    const macros = typeof MacroEvents !== 'undefined' ? MacroEvents._allEvents() : [];
    const cells = [];
    for (let i = startWeekday - 1; i >= 0; i--) {
      const d = daysInPrevMonth - i;
      const m = this._month === 0 ? 12 : this._month;
      const y = this._month === 0 ? this._year - 1 : this._year;
      cells.push({ day: d, dateStr: `${y}-${pad(m)}-${pad(d)}`, otherMonth: true });
    }
    for (let d = 1; d <= daysInMonth; d++) cells.push({ day: d, dateStr: `${this._year}-${pad(this._month + 1)}-${pad(d)}`, otherMonth: false });
    let nextDay = 1;
    while (cells.length % 7 !== 0) {
      const m = this._month === 11 ? 1 : this._month + 2;
      const y = this._month === 11 ? this._year + 1 : this._year;
      cells.push({ day: nextDay, dateStr: `${y}-${pad(m)}-${pad(nextDay)}`, otherMonth: true });
      nextDay++;
    }

    grid.innerHTML = cells.map((c, idx) => {
      const dayTrades = trades.filter(t => t.date === c.dateStr);
      const dayDivs = (this._divAll || []).filter(e => e.date === c.dateStr);
      const dayMacros = macros.filter(e => e.date === c.dateStr);
      const wd = idx % 7;
      const hol = HOLIDAYS.name(mk, c.dateStr);
      const closed = wd === 0 || wd === 6 || !!hol;
      const events = [
        ...dayTrades.map(t => `<div class="cal-event ${t.action}">${t.action === 'buy' ? '買進' : '賣出'} ${t.code} ${t.shares}</div>`),
        ...dayDivs.map(e => `<div class="cal-event div">除權息 ${e.code}${e.estimated ? '（估）' : ''}</div>`),
        ...dayMacros.map(e => `<div class="cal-event macro">${e.label}</div>`),
      ];
      const isToday = c.dateStr === todayStr;
      return `
        <div class="cal-day-cell ${c.otherMonth ? 'other-month' : ''} ${isToday ? 'today' : ''} ${closed ? 'closed' : ''} ${hol ? 'holiday' : ''}" onclick="TradeCalendar.onDayClick('${c.dateStr}')">
          <div class="cal-day-head"><span class="cal-day-num num">${c.day}</span>${hol ? `<span class="cal-hol-name">${hol}</span>` : ''}</div>
          <div class="cal-day-events">${events.join('')}</div>
        </div>`;
    }).join('');

    this._renderAside(mk, trades, macros, cells, todayStr);
  },

  _renderAside(mk, trades, macros, cells, todayStr) {
    const el = document.getElementById('cal-aside');
    if (!el) return;
    const pad = n => String(n).padStart(2, '0');
    const prefix = `${this._year}-${pad(this._month + 1)}`;
    const mt = trades.filter(t => t.date.startsWith(prefix));
    const buys = mt.filter(t => t.action === 'buy').length, sells = mt.length - buys;
    const monthCells = cells.filter(c => !c.otherMonth);
    const closedDays = monthCells.filter(c => { const w = new Date(c.dateStr + 'T12:00:00').getDay(); return w !== 0 && w !== 6 && HOLIDAYS.name(mk, c.dateStr); });
    const divN = (this._divAll || []).filter(e => e.date.startsWith(prefix)).length;
    const row = (k, v, cls = '') => `<div class="cal-stat"><span>${k}</span><b class="num ${cls}">${v}</b></div>`;

    // 接下來：今天起 45 天內的假日／除權息／總經
    const end = new Date(); end.setDate(end.getDate() + 45);
    const endStr = `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())}`;
    const up = [];
    for (const y of [new Date().getFullYear(), new Date().getFullYear() + 1]) {
      const map = mk === 'US' ? HOLIDAYS.us(y) : (HOLIDAYS._tw[y] || {});
      Object.entries(map).forEach(([d, n]) => up.push({ date: d, tag: '休市', name: n, cls: 'hol' }));
    }
    (this._divAll || []).forEach(e => up.push({ date: e.date, tag: '除權息', name: e.code, cls: 'div' }));
    macros.forEach(e => up.push({ date: e.date, tag: '總經', name: e.label, cls: 'macro' }));
    // 台股休市表含週末補班之類不會出現；同日同名去重
    const seen = new Set();
    const list = up.filter(e => e.date >= todayStr && e.date <= endStr)
      .filter(e => { const k = e.date + e.tag + e.name; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a.date.localeCompare(b.date)).slice(0, 8);
    const WK = ['日', '一', '二', '三', '四', '五', '六'];
    el.innerHTML = `
      <div class="cal-panel"><div class="cal-panel-title">本月</div>
        ${row('買進', buys + ' 筆', buys ? 'up' : '')}
        ${row('賣出', sells + ' 筆', sells ? 'dn' : '')}
        ${row('除權息', divN + ' 檔')}
        ${row('休市（平日）', closedDays.length + ' 天')}
      </div>
      <div class="cal-panel"><div class="cal-panel-title">接下來</div>
        ${list.length ? list.map(e => { const d = new Date(e.date + 'T12:00:00'); return `<div class="cal-up"><span class="num">${d.getMonth() + 1}/${d.getDate()}（${WK[d.getDay()]}）</span><i class="cal-tag ${e.cls}">${e.tag}</i><em>${e.name}</em></div>`; }).join('') : '<div class="cal-empty">45 天內沒有事件</div>'}
      </div>`;
  },

  async _loadDivEventsForMonth() {
    // 用既有的 ExDividend 快取（近期資料），篩選出屬於目前檢視月份的部分
    try {
      const twEvents = await ExDividend.getTWUpcoming(APP._twPortfolio.map(s=>s.code));
      const usEvents = (await Promise.all(APP._usPortfolio.map(s => ExDividend.getUSEstimate(s.code)))).filter(Boolean);
      const monthPrefix = `${this._year}-${String(this._month+1).padStart(2,'0')}`;
      this._divAll = [...twEvents, ...usEvents];
      this._divCache = this._divAll.filter(e => e.date.startsWith(monthPrefix));
    } catch(e) { this._divCache = []; this._divAll = []; }
  },

  onDayClick(dateStr) {
    openAddTradeModal();
    setTimeout(() => { document.getElementById('at-date').value = dateStr; }, 0);
  },
};

// ── AICycle module（AI循環階段：基建 vs 應用端相對強度輪動指標）──
// ⚠️ 這是用股價動能推論的代理指標，不是真正的產業基本面分析，僅供留意訊號參考
const AICycle = {
  INFRA: ['2330', 'NVDA', 'ASML', 'AMD', '^SOX'],  // 賣鏟子：晶圓代工/設備/GPU/半導體指數
  APP:   ['GOOGL', 'AAPL', 'MSFT', 'META'],        // 用鏟子：已變現的應用端龍頭

  _cacheKey() { return 'twsa-aicycle-cache'; },

  async compute() {
    const cacheRaw = localStorage.getItem(this._cacheKey());
    if (cacheRaw) {
      try {
        const cache = JSON.parse(cacheRaw);
        if (Date.now() - cache.ts < 6 * 3600000) return cache.result; // 6小時快取
      } catch(e) {}
    }

    const allSymbols = [...this.INFRA, ...this.APP];
    const histories = {};
    for (const sym of allSymbols) {
      try {
        histories[sym] = await DATA.fetchHistory(sym, '1d');
        await new Promise(r => setTimeout(r, 200)); // 節流
      } catch(e) { histories[sym] = null; }
    }

    const calcReturn = (data, days) => {
      if (!data || data.length < days + 1) return null;
      const now = data[data.length - 1].c;
      const past = data[data.length - 1 - days].c;
      return (now - past) / past * 100;
    };

    const basketReturn = (symbols, days) => {
      const rets = symbols.map(s => calcReturn(histories[s], days)).filter(r => r != null);
      return rets.length ? rets.reduce((a,b)=>a+b,0) / rets.length : null;
    };

    const infraRet20 = basketReturn(this.INFRA, 20);
    const infraRet60 = basketReturn(this.INFRA, 60);
    const appRet20 = basketReturn(this.APP, 20);
    const appRet60 = basketReturn(this.APP, 60);

    // 相對強度價差：正值=基建領先，負值=應用領先
    const spread20 = (infraRet20 != null && appRet20 != null) ? infraRet20 - appRet20 : null;
    const spread60 = (infraRet60 != null && appRet60 != null) ? infraRet60 - appRet60 : null;

    const phase = this._classifyPhase(spread20, spread60);

    // 兩籃子近90天累計報酬走勢（重基期=100），供畫圖
    const rebase = (symbols, n) => {
      const series = symbols.map(sym => {
        const data = histories[sym];
        if (!data || data.length < n) return null;
        const slice = data.slice(-n);
        const base = slice[0].c;
        return slice.map(d => d.c / base * 100);
      }).filter(Boolean);
      if (!series.length) return [];
      const len = Math.min(...series.map(s => s.length));
      const avg = [];
      for (let i = 0; i < len; i++) {
        avg.push(series.reduce((sum, s) => sum + s[i], 0) / series.length);
      }
      return avg;
    };
    const N = 90;
    const infraSeries = rebase(this.INFRA, N);
    const appSeries = rebase(this.APP, N);

    const result = { infraRet20, infraRet60, appRet20, appRet60, spread20, spread60, phase, infraSeries, appSeries, computedAt: new Date().toISOString() };
    localStorage.setItem(this._cacheKey(), JSON.stringify({ ts: Date.now(), result }));
    return result;
  },

  // 分級邏輯（見設計說明，用相對強度價差的近期vs中期趨勢判斷階段）
  _classifyPhase(spread20, spread60) {
    if (spread20 == null || spread60 == null) {
      return { level: 0, label: '資料不足', color: '#8b949e', desc: '尚無足夠歷史資料計算' };
    }
    const expectedPace = spread60 * (20/60); // 60天價差若均勻分布，20天「應該」佔的比例
    if (spread20 <= -5) {
      if (spread60 <= 0) {
        return { level: 4, label: '應用端主導', color: '#37adf0', desc: '應用端近期與中期都領先，資金可能已轉移到變現端' };
      }
      return { level: 3, label: '輪動訊號', color: '#f97316', desc: '應用端近期明顯超前，中期仍是基建領先，可能是轉折初期' };
    }
    if (spread20 > 5 && spread20 >= expectedPace * 0.8) {
      return { level: 1, label: '基建早期擴張', color: '#E24B4A', desc: '基建端持續領先且動能未減，資金仍在湧入硬體端' };
    }
    if (spread60 > 0 && spread20 < expectedPace * 0.5) {
      return { level: 2, label: '基建晚期／過熱', color: '#eab308', desc: '中期仍是基建領先，但近期動能明顯鈍化，留意轉折風險' };
    }
    return { level: 0, label: '盤整／不明確', color: '#8b949e', desc: '兩籃子相對強度不明顯，暫無清楚訊號' };
  },
};

const Performance = {
  _period: 'all', // 1m/3m/6m/1y/all

  toggle() {
    const perf = document.getElementById('performance-content');
    const isShowing = perf.style.display !== 'none';
    if (isShowing) {
      showMainView('detail');
      if (!APP.activeSymbol && APP.portfolio.length) APP.selectStock(APP.portfolio[0].code, 0, 'portfolio');
      else if (CHART.currentData.length) setTimeout(() => CHART.draw(), 50);
    } else {
      showMainView('performance');
      this.render();
    }
  },

  _filterHistory(history) {
    if (this._period === 'all') return history;
    const days = { '1m':30, '3m':90, '6m':180, '1y':365 }[this._period];
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0,10);
    return history.filter(h => h.date >= cutoff);
  },

  setPeriod(p) {
    this._period = p;
    document.querySelectorAll('.perf-period-btn').forEach(b => b.classList.toggle('active', b.dataset.period === p));
    this._drawNetWorthChart();
  },

  async render() {
    GOALS.render();
    const body = document.getElementById('perf-body');
    if (!body) return;
    body.innerHTML = `
      <div class="perf-head"><h1 class="serif-h perf-h1">績效</h1></div>
      <div class="perf-card" style="margin-bottom:14px">
        <div class="perf-card-title">市值與投入本金</div>
        <div class="perf-period-tabs">
          ${['1m','3m','6m','1y','all'].map(p => `<button class="perf-period-btn ${p===this._period?'active':''}" data-period="${p}" onclick="Performance.setPeriod('${p}')">${ {'1m':'1個月','3m':'3個月','6m':'6個月','1y':'1年','all':'全部'}[p] }</button>`).join('')}
        </div>
        <div class="perf-legend"><span><i class="lg-gold"></i>市值</span><span><i class="lg-dash"></i>累計投入本金</span><span class="k">兩者之差＝損益</span></div>
        <div class="perf-big-canvas-wrap"><canvas id="perf-networth-canvas"></canvas></div>
        <div id="perf-benchmark" style="margin-top:10px;font-size:15px;font-weight:600;color:var(--text-1)"></div>
      </div>
      <div class="perf-grid">
        <div class="perf-card">
          <div class="perf-card-title">交易統計</div>
          <div id="perf-trade-stats"></div>
        </div>
        <div class="perf-card">
          <div class="perf-card-title">單筆最佳／最差</div>
          <div id="perf-best-worst"></div>
        </div>
        <div class="perf-card">
          <div class="perf-card-title">本月/今年損益</div>
          <div id="perf-period-pnl"></div>
        </div>
      </div>
      <div class="perf-grid perf-grid-2">
        <div class="perf-card">
          <div class="perf-card-title">月度已實現損益</div>
          <div class="perf-big-canvas-wrap" style="height:200px"><canvas id="perf-monthly-canvas"></canvas></div>
        </div>
        <div class="perf-card">
          <div class="perf-card-title">個股累計損益</div>
          <div id="perf-stock-ranking"></div>
        </div>
      </div>`;


    this._drawNetWorthChart();
    this._renderTradeStats();
    this._renderBestWorst();
    this._renderPeriodPnl();
    this._drawMonthlyPnlChart();
    this._renderStockRanking();
  },

  // ── 月度已實現損益長條圖（近12個月）─────────────────
  _drawMonthlyPnlChart() {
    const canvas = document.getElementById('perf-monthly-canvas');
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const W = wrap.clientWidth || 600, H = wrap.clientHeight || 200;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    const isDark = true; // 淺色模式已移除，固定深色
    const axisColor = isDark ? '#8b949e' : '#57606a';

    const sells = TRADES.get().filter(t => t.action === 'sell' && t.realizedPnl != null);
    if (!sells.length) {
      ctx.fillStyle = axisColor; ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('尚無已實現交易資料', W/2, H/2);
      return;
    }

    // ★ 只列出「實際有交易」的月份，沒交易的月份不顯示
    const byMonth = {};
    sells.forEach(t => {
      const m = t.date?.slice(0, 7);
      if (!m) return;
      byMonth[m] = (byMonth[m] || 0) + t.realizedPnl;
    });
    const months = Object.keys(byMonth).sort();
    const values = months.map(m => byMonth[m]);

    const PAD = { l:50, r:10, t:10, b:24 };
    const chartW = W - PAD.l - PAD.r, chartH = H - PAD.t - PAD.b;
    const maxAbs = Math.max(...values.map(Math.abs), 1);
    const zeroY = PAD.t + chartH / 2;
    const barW = chartW / months.length * 0.6;
    const gap = chartW / months.length;

    ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.25)';
    ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.moveTo(PAD.l, zeroY); ctx.lineTo(W - PAD.r, zeroY); ctx.stroke();

    months.forEach((m, i) => {
      const v = values[i];
      const x = PAD.l + i * gap + (gap - barW) / 2;
      const bh = Math.abs(v) / maxAbs * (chartH / 2 - 4);
      const y = v >= 0 ? zeroY - bh : zeroY;
      ctx.fillStyle = v >= 0 ? '#FF5A4E' : (v < 0 ? '#22C17A' : 'rgba(255,255,255,0.1)');
      ctx.fillRect(x, y, barW, Math.max(1, bh));

      // 資料跨年時顯示 YY/MM，否則只顯示 MM
      const spansYears = months[0].slice(0,4) !== months[months.length-1].slice(0,4);
      const label = spansYears ? m.slice(2).replace('-','/') : m.slice(5) + '月';
      ctx.fillStyle = axisColor; ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(label, x + barW/2, H - 8);
    });
  },

  // ── 個股累計已實現損益排行（由高到低）───────────────
  _renderStockRanking() {
    const el = document.getElementById('perf-stock-ranking');
    if (!el) return;
    const sells = TRADES.get().filter(t => t.action === 'sell' && t.realizedPnl != null);
    if (!sells.length) { el.innerHTML = '<div class="empty-state" style="padding:10px 0">尚無已實現交易</div>'; return; }
    const byCode = {};
    sells.forEach(t => {
      const key = `${t.market||'TW'}_${t.code}`;
      if (!byCode[key]) byCode[key] = { code: t.code, name: t.name, pnl: 0, count: 0 };
      byCode[key].pnl += t.realizedPnl;
      byCode[key].count += 1;
    });
    const sorted = Object.values(byCode).sort((a,b) => b.pnl - a.pnl);
    const maxAbs = Math.max(...sorted.map(s => Math.abs(s.pnl)), 1);
    el.innerHTML = sorted.map(s => {
      const pct = Math.abs(s.pnl) / maxAbs * 100;
      const color = s.pnl >= 0 ? '#FF5A4E' : '#22C17A';
      return `
        <div class="perf-sector-row" style="margin-bottom:6px">
          <span class="perf-sector-name" style="width:110px">${s.code} ${s.name}</span>
          <div class="perf-sector-track"><div class="perf-sector-fill" style="width:${pct}%;background:${color}"></div></div>
          <span class="perf-sector-pct" style="width:90px;color:${color}">${s.pnl>=0?'+':''}${s.pnl.toFixed(0)}元</span>
        </div>`;
    }).join('');
  },

  // 累計投入本金：期初市值＋之後每天累積的淨投入（買進＋、賣出−，台幣）
  _capitalSeries(history) {
    const first = history[0];
    const flows = TRADES.get().filter(t => t.date && t.date > first.date).map(t => {
      const fx = (t.market || 'TW') === 'US' ? CURRENCY.toTWD(1) : 1;
      const amt = t.shares * t.price * fx, f = (t.fee || 0) * fx;
      return { date: t.date, cf: t.action === 'buy' ? amt + f : -(amt - f) };
    });
    return history.map(h => first.value + flows.filter(x => x.date <= h.date).reduce((a, x) => a + x.cf, 0));
  },

  _drawNetWorthChart() {
    const history = this._filterHistory(JSON.parse(localStorage.getItem('twsa-value-history') || '[]'));
    const canvas = document.getElementById('perf-networth-canvas');
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const W = wrap.clientWidth || 600, H = 220;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    const isDark = true; // 淺色模式已移除，固定深色
    const axisColor = isDark ? '#8b949e' : '#57606a';   // canvas fillStyle 不支援 CSS 變數，必須用實際色碼
    const gridColor = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)';
    const axisLineColor = isDark ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.25)';

    const benchEl = document.getElementById('perf-benchmark');
    if (history.length < 2) {
      ctx.fillStyle = axisColor; ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('資料累積中，明天再回來看趨勢', W/2, H/2);
      if (benchEl) benchEl.textContent = '';
      return;
    }

    const PAD = { l:52, r:12, t:10, b:26 };
    const chartW = W - PAD.l - PAD.r, chartH = H - PAD.t - PAD.b;
    const values = history.map(h => h.value);
    const cap = this._capitalSeries(history);
    const minV = Math.min(...values, ...cap), maxV = Math.max(...values, ...cap);
    const range = (maxV - minV) || 1;
    const n = values.length;
    const xOf = i => PAD.l + (i / (n-1)) * chartW;
    const yOf = v => PAD.t + chartH - ((v - minV) / range) * chartH;

    // 水平格線 + Y軸標籤（3條）
    ctx.font = '13px sans-serif'; ctx.textAlign = 'right';
    [0, 0.5, 1].forEach(f => {
      const y = PAD.t + f * chartH;
      ctx.strokeStyle = gridColor; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(PAD.l, y); ctx.lineTo(W - PAD.r, y); ctx.stroke();
      const val = maxV - f * range;
      ctx.fillStyle = axisColor;
      ctx.fillText(val >= 10000 ? (val/10000).toFixed(0)+'萬' : val.toFixed(0), PAD.l - 8, y + 4);
    });

    // 面積 + 折線
    const isUp = values[n-1] >= values[0];
    const color = '#C9A55C';
    ctx.beginPath();
    ctx.moveTo(xOf(0), PAD.t + chartH);
    values.forEach((v,i) => ctx.lineTo(xOf(i), yOf(v)));
    ctx.lineTo(xOf(n-1), PAD.t + chartH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(201,165,92,0.10)';
    ctx.fill();

    // 累計投入本金線（期初市值＋之後的淨投入，依交易紀錄推得）；與市值之間的差＝損益
    ctx.beginPath(); values.forEach((v, i) => { const x = xOf(i); i ? ctx.lineTo(x, yOf(v)) : ctx.moveTo(x, yOf(v)); });
    for (let i = n - 1; i >= 0; i--) ctx.lineTo(xOf(i), yOf(cap[i]));
    ctx.closePath(); ctx.fillStyle = values[n-1] >= cap[n-1] ? 'rgba(255,90,78,0.16)' : 'rgba(34,193,122,0.16)'; ctx.fill();
    ctx.beginPath(); cap.forEach((v, i) => { const x = xOf(i); i ? ctx.lineTo(x, yOf(v)) : ctx.moveTo(x, yOf(v)); });
    ctx.strokeStyle = '#8E8E96'; ctx.lineWidth = 1.3; ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);

    ctx.beginPath();
    values.forEach((v,i) => { const x=xOf(i), y=yOf(v); if(i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y); });
    ctx.strokeStyle = color; ctx.lineWidth = 2;
    ctx.stroke();

    // 水平座標軸（底線）+ 垂直座標軸（左線）
    ctx.strokeStyle = axisLineColor; ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.moveTo(PAD.l, PAD.t + chartH); ctx.lineTo(W - PAD.r, PAD.t + chartH); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(PAD.l, PAD.t); ctx.lineTo(PAD.l, PAD.t + chartH); ctx.stroke();

    // X軸日期刻度（依可視寬度與資料時間跨度自適應決定刻度數與格式）
    ctx.font = '13px sans-serif';
    ctx.setLineDash([2,3]);
    // 寬度每 130px 大約能容納一個刻度，且不超過資料點數
    const maxTicks = Math.max(2, Math.min(n, Math.floor(chartW / 130) + 1));
    const tickCount = Math.min(maxTicks, 6);
    const tickIdxs = [];
    for (let k = 0; k < tickCount; k++) {
      const idx = Math.round((k / (tickCount - 1)) * (n - 1));
      if (!tickIdxs.includes(idx)) tickIdxs.push(idx);
    }
    // 資料跨越不同年份時，日期格式要帶年份；同一年只顯示月-日
    const spansMultipleYears = history[0].date.slice(0,4) !== history[n-1].date.slice(0,4);
    tickIdxs.forEach((idx, k) => {
      const x = xOf(idx);
      ctx.strokeStyle = gridColor; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, PAD.t + chartH); ctx.stroke();
      ctx.fillStyle = axisColor;
      ctx.textAlign = k === 0 ? 'left' : (k === tickIdxs.length - 1 ? 'right' : 'center');
      const dateStr = history[idx].date;
      ctx.fillText(spansMultipleYears ? dateStr : dateStr.slice(5), x, H - 8);
    });
    ctx.setLineDash([]);

    GOALS._renderBenchmarkCompare(history, 'perf-benchmark');
  },

  _renderTradeStats() {
    const el = document.getElementById('perf-trade-stats');
    if (!el) return;
    const trades = TRADES.get();
    const sells = trades.filter(t => t.action === 'sell' && t.realizedPnl != null);
    if (!sells.length) { el.innerHTML = '<div class="empty-state" style="padding:10px 0">尚無已實現交易</div>'; return; }
    const wins = sells.filter(t => t.realizedPnl > 0);
    const losses = sells.filter(t => t.realizedPnl <= 0);
    const winRate = wins.length / sells.length * 100;
    const avgWin = wins.length ? wins.reduce((s,t)=>s+t.realizedPnl,0)/wins.length : 0;
    const avgLoss = losses.length ? Math.abs(losses.reduce((s,t)=>s+t.realizedPnl,0)/losses.length) : 0;
    const ratio = avgLoss > 0 ? (avgWin/avgLoss).toFixed(2) : (avgWin>0?'∞':'—');
    const totalRealized = sells.reduce((s,t)=>s+t.realizedPnl,0);
    const avgHold = sells.filter(t=>t.holdDays!=null).length
      ? Math.round(sells.reduce((s,t)=>s+(t.holdDays||0),0)/sells.filter(t=>t.holdDays!=null).length) : null;
    el.innerHTML = `
      <div class="perf-stat-row"><span class="perf-stat-name">勝率</span><span class="perf-stat-num" style="color:${winRate>=50?'#FF5A4E':'#22C17A'}">${winRate.toFixed(0)}%（${wins.length}/${sells.length}）</span></div>
      <div class="perf-stat-row"><span class="perf-stat-name">累計已實現損益</span><span class="perf-stat-num" style="color:${totalRealized>=0?'#FF5A4E':'#22C17A'}">${totalRealized>=0?'+':''}${totalRealized.toFixed(0)}元</span></div>
      <div class="perf-stat-row"><span class="perf-stat-name">平均賺賠比</span><span class="perf-stat-num">${ratio}</span></div>
      <div class="perf-stat-row"><span class="perf-stat-name">平均持有天數</span><span class="perf-stat-num">${avgHold!=null?avgHold+'天':'—'}</span></div>`;
  },

  _renderBestWorst() {
    const el = document.getElementById('perf-best-worst');
    if (!el) return;
    const sells = TRADES.get().filter(t => t.action === 'sell' && t.realizedPnl != null);
    if (!sells.length) { el.innerHTML = '<div class="empty-state" style="padding:10px 0">尚無已實現交易</div>'; return; }
    const sorted = [...sells].sort((a,b) => b.realizedPnl - a.realizedPnl);
    const best = sorted.slice(0, 3);
    const worst = sorted.slice(-3).reverse().filter(t => !best.includes(t));
    const row = (t, isBest) => `<div class="perf-trade-item"><span>${t.code} ${t.name}</span><span style="color:${isBest?'#FF5A4E':'#22C17A'};font-weight:700">${t.realizedPnl>=0?'+':''}${t.realizedPnl.toFixed(0)}元</span></div>`;
    el.innerHTML = `
      <div style="font-size:11px;color:var(--text-3);margin-bottom:4px">單筆最佳</div>
      ${best.map(t => row(t, true)).join('') || '<div class="empty-state" style="padding:4px 0">—</div>'}
      <div style="font-size:11px;color:var(--text-3);margin:10px 0 4px">單筆最差</div>
      ${worst.map(t => row(t, false)).join('') || '<div class="empty-state" style="padding:4px 0">—</div>'}`;
  },

  _renderPeriodPnl() {
    const el = document.getElementById('perf-period-pnl');
    if (!el) return;
    const sells = TRADES.get().filter(t => t.action === 'sell' && t.realizedPnl != null);
    const now = new Date();
    const thisMonth = now.toISOString().slice(0,7);
    const thisYear = now.toISOString().slice(0,4);
    const monthPnl = sells.filter(t => t.date?.startsWith(thisMonth)).reduce((s,t)=>s+t.realizedPnl,0);
    const yearPnl = sells.filter(t => t.date?.startsWith(thisYear)).reduce((s,t)=>s+t.realizedPnl,0);
    const monthCount = sells.filter(t => t.date?.startsWith(thisMonth)).length;
    const yearCount = sells.filter(t => t.date?.startsWith(thisYear)).length;
    el.innerHTML = `
      <div class="perf-stat-row"><span class="perf-stat-name">本月已實現損益（${monthCount}筆）</span><span class="perf-stat-num" style="color:${monthPnl>=0?'#FF5A4E':'#22C17A'}">${monthPnl>=0?'+':''}${monthPnl.toFixed(0)}元</span></div>
      <div class="perf-stat-row"><span class="perf-stat-name">今年已實現損益（${yearCount}筆）</span><span class="perf-stat-num" style="color:${yearPnl>=0?'#FF5A4E':'#22C17A'}">${yearPnl>=0?'+':''}${yearPnl.toFixed(0)}元</span></div>`;
  },
};

const Dashboard = {
  _rendering: false,

  toggle() {
    const dv = document.getElementById('dashboard-content');
    const isShowingDash = dv.style.display !== 'none';
    if (isShowingDash) {
      showMainView('detail');
      if (!APP.activeSymbol && APP.portfolio.length) {
        APP.selectStock(APP.portfolio[0].code, 0, 'portfolio');
      } else if (CHART.currentData.length) {
        setTimeout(() => CHART.draw(), 50); // 修正剛顯示時canvas寬度計算
      }
    } else {
      showMainView('dashboard');
      this.render();
    }
  },

  async render() {
    // ★ 畫到一半時再呼叫render不直接丟掉：記下「待重畫」，這輪畫完立刻補跑一次
    if (this._rendering) { this._rerunPending = true; return; }
    this._rendering = true;
    try { await this._renderOnce(); }
    finally { this._rendering = false; }
    if (this._rerunPending) { this._rerunPending = false; return this.render(); }
  },

  // ═══ 持股帳冊（改版步驟3）═══════════════════════════════
  // 一行一檔；點 ▸ 展開迷你K線＋今日數據；欄位標題可排序（今日/建議/損益/代號），
  // 第三次點擊回到自訂順序。排序中若報價或訊號更新，會即時重排。
  _rows: {},          // code → 這一行目前的計算結果（排序、更新用）
  _hist: {},          // code → 最近一次抓到的日線（展開K線、走勢小線用）

  // ── 展開狀態（依市場分開記住）──
  _expKey() { return APP.activeMarket === 'US' ? 'ussa-dash-expanded' : 'twsa-dash-expanded'; },
  _expanded() {
    try { return new Set(JSON.parse(localStorage.getItem(this._expKey()) || '[]')); }
    catch(e) { return new Set(); }
  },
  _saveExpanded(set) { localStorage.setItem(this._expKey(), JSON.stringify([...set])); },

  // ── 欄位排序狀態：{ key:'chg'|'sig'|'pnl'|'code', desc:true } 或 null（自訂順序）──
  _sortState() {
    try { return JSON.parse(localStorage.getItem('dash-sort-v1') || 'null'); }
    catch(e) { return null; }
  },
  sortBy(key) {
    const cur = this._sortState();
    let next;
    if (!cur || cur.key !== key) next = { key, desc: true };
    else if (cur.desc) next = { key, desc: false };
    else next = null; // 第三次：回到自訂順序
    if (next) localStorage.setItem('dash-sort-v1', JSON.stringify(next));
    else localStorage.removeItem('dash-sort-v1');
    this._applySort();
  },
  // 隨時一鍵回到自訂順序（自訂順序本身一直存在 localStorage，欄位排序不會改動它）
  resetSort() {
    localStorage.removeItem('dash-sort-v1');
    this._applySort();
  },
  _SORT_LABEL: {
    chg:  ['今日漲最多在上', '今日跌最多在上'],
    sig:  ['買進在上', '減碼在上'],
    pnl:  ['賺最多在上', '虧最多在上'],
    code: ['代號大到小', '代號小到大'],
  },

  // 依目前排序狀態，重排兩個表格的列（不重建DOM，展開的K線畫面會保留）
  _applySort() {
    const st = this._sortState();
    const txt = document.getElementById('dash-sort-text');
    if (txt) txt.textContent = st ? this._SORT_LABEL[st.key][st.desc ? 0 : 1] : '自訂順序';
    const rst = document.getElementById('dash-sort-reset');
    if (rst) rst.style.display = st ? '' : 'none';
    document.querySelectorAll('#ledger-hold th[data-sort]').forEach(th => {
      const on = st && th.dataset.sort === st.key;
      th.classList.toggle('sorted', !!on);
      th.setAttribute('aria-sort', on ? (st.desc ? 'descending' : 'ascending') : 'none');
      const ar = th.querySelector('.ar');
      if (ar) ar.textContent = on ? (st.desc ? '▼' : '▲') : '↕';
    });
    const manual = this.getOrder();
    const manualIdx = code => { const i = manual.indexOf(code); return i === -1 ? 1e6 : i; };
    ['ledger-hold', 'ledger-watch'].forEach(tid => {
      const tbody = document.querySelector(`#${tid} tbody`);
      if (!tbody) return;
      const trs = [...tbody.querySelectorAll('tr.lg-row')];
      if (!trs.length) return;
      const flipSnap = Date.now() - (this._renderedAt || 0) > 900 ? UI.snap([...tbody.children]) : null; // 排序前的位置
      const val = tr => {
        const r = this._rows[tr.dataset.code] || {};
        return { chg: r.chgPct, sig: r.tier, pnl: r.pnl, code: tr.dataset.code }[st?.key];
      };
      const useKey = st && !(st.key === 'pnl' && tid === 'ledger-watch'); // 自選沒有損益，維持自訂順序
      trs.sort((a, b) => {
        if (useKey) {
          const x = val(a), y = val(b);
          const xm = x == null || Number.isNaN(x), ym = y == null || Number.isNaN(y);
          if (xm !== ym) return xm ? 1 : -1; // 還沒有資料的排最後
          if (!xm) {
            const c = typeof x === 'string' ? x.localeCompare(y) : x - y;
            if (c) return st.desc ? -c : c;
          }
        }
        return manualIdx(a.dataset.code) - manualIdx(b.dataset.code) || (+a.dataset.i - +b.dataset.i);
      });
      trs.forEach(tr => {
        const x = document.getElementById(`lgx-${this._idOf(tr.dataset.code)}`);
        tbody.appendChild(tr);
        if (x) tbody.appendChild(x);
      });
      if (flipSnap) UI.flip(flipSnap);
    });
  },

  toggleExpandAll() {
    const codes = [...document.querySelectorAll('tr.lg-row')].map(tr => tr.dataset.code);
    const set = this._expanded();
    const allOpen = codes.length && codes.every(c => set.has(c));
    codes.forEach(c => this._setExpanded(c, !allOpen, set));
    this._saveExpanded(set);
    this._updateExpandBtn();
  },
  toggleRow(code) {
    const set = this._expanded();
    this._setExpanded(code, !set.has(code), set);
    this._saveExpanded(set);
    this._updateExpandBtn();
  },
  _setExpanded(code, open, set) {
    const id = this._idOf(code);
    const x = document.getElementById(`lgx-${id}`);
    const btn = document.querySelector(`#lg-${id} .lg-exp`);
    if (open) set.add(code); else set.delete(code);
    if (btn) { btn.textContent = open ? '▾' : '▸'; btn.setAttribute('aria-expanded', open ? 'true' : 'false'); }
    if (!x) return;
    x.style.display = open ? '' : 'none';
    if (open) requestAnimationFrame(() => this._drawExpanded(code));
  },
  _updateExpandBtn() {
    const btn = document.getElementById('dash-expand-btn');
    if (!btn) return;
    const codes = [...document.querySelectorAll('tr.lg-row')].map(tr => tr.dataset.code);
    const set = this._expanded();
    btn.textContent = codes.length && codes.every(c => set.has(c)) ? '全部收合' : '全部展開';
  },

  async _renderOnce() {
    this._renderedAt = Date.now();
    const holdBody = document.querySelector('#ledger-hold tbody');
    const watchBody = document.querySelector('#ledger-watch tbody');
    if (!holdBody || !watchBody) return;
    if (typeof CHART !== 'undefined') CHART._renderMALegend();

    const isUS = APP.activeMarket === 'US';
    const indexCodes = isUS
      ? [['^GSPC','S&P 500'], ['^IXIC','那斯達克'], ['^DJI','道瓊工業'], ['^SOX','費城半導體']]
      : [['^TWII','加權指數']];
    // ★ 台股模式不顯示費半，但背景仍抓資料維持半導體股預測連動修正
    if (!isUS) DATA.fetchHistory('^SOX', '1d').catch(() => {});
    this._renderIndexStrip(indexCodes);
    ALLOC.render();
    EVTL.loadExDiv();
    INTEL.render();

    const order = this.getOrder();
    const byOrder = list => order.length
      ? [...list].sort((a, b) => {
          const ia = order.indexOf(a.code), ib = order.indexOf(b.code);
          if (ia === -1 && ib === -1) return 0;
          if (ia === -1) return 1;
          if (ib === -1) return -1;
          return ia - ib;
        })
      : list;
    const holds = byOrder(APP.portfolio.map((s, i) => ({ code: s.code, name: s.name, i, isWatch: false })));
    const watches = byOrder(APP.watchlist
      .map((w, i) => ({ code: w.code, name: w.name, i, isWatch: true }))
      .filter(w => !APP.portfolio.some(s => s.code === w.code)));

    const hc = document.getElementById('dash-hold-count');
    if (hc) hc.textContent = `${holds.length} 檔`;
    const wc = document.getElementById('dash-watch-count');
    if (wc) wc.textContent = `${watches.length} 檔`;

    this._rows = {};
    const expanded = this._expanded();
    holdBody.innerHTML = holds.length
      ? holds.map(c => this._rowSkeleton(c, expanded.has(c.code))).join('')
      : `<tr><td colspan="11" class="lg-empty">還沒有持股，按右上角「＋ 新增持股」開始追蹤</td></tr>`;
    watchBody.innerHTML = watches.length
      ? watches.map(c => this._rowSkeleton(c, expanded.has(c.code))).join('')
      : `<tr><td colspan="11" class="lg-empty">自選清單是空的，按「＋ 新增自選」加入觀察標的</td></tr>`;
    this._applySort();
    this._updateExpandBtn();

    await Promise.all([...holds, ...watches].map(c => this._loadRow(c)));
    this._renderSummary();
    this._applySort();
    // 帳冊算好的指標已寫回全域快取，順便刷新側邊欄讓訊號同步更新
    APP.renderStockList();
    APP._renderSignalOverview();
  },

  // ── 新增持股／自選：立刻插入這一行並分析，不等整張表重畫 ──
  // 原本只靠 render() 重畫：自選完全沒觸發重畫；持股則要等「正在跑的那一輪」（所有股票的歷史資料都抓完）
  // 結束才會補畫，網路慢時看起來像要重新整理才出現
  showNew(code, isWatch) {
    const list = isWatch ? APP.watchlist : APP.portfolio;
    const i = list.findIndex(s => s.code === code);
    if (i < 0) return;
    if (isWatch && APP.portfolio.some(s => s.code === code)) return; // 已是持股，不重複列在自選
    const tr = document.getElementById(`lg-${this._idOf(code)}`);
    if (tr) { this._updateRowPrice(code); return; } // 已經在表上（例如加碼同一檔）
    const body = document.querySelector(isWatch ? '#ledger-watch tbody' : '#ledger-hold tbody');
    if (!body) return;
    body.querySelector('.lg-empty')?.closest('tr')?.remove();
    const c = { code, name: list[i].name, i, isWatch };
    body.insertAdjacentHTML('beforeend', this._rowSkeleton(c, false));
    const cnt = document.getElementById(isWatch ? 'dash-watch-count' : 'dash-hold-count');
    if (cnt) cnt.textContent = `${body.querySelectorAll('tr.lg-row').length} 檔`;
    document.getElementById(`lg-${this._idOf(code)}`)?.classList.add('lg-new');
    this._loadRow(c).then(() => {
      this._renderSummary();
      this._applySort();
      APP.renderStockList();
      if (typeof SKY !== 'undefined') SKY.renderSwarm();
    });
  },

  // ── 大盤指數列 ──
  _indexCodes: [],
  async _renderIndexStrip(list) {
    const el = document.getElementById('dash-index-strip');
    if (!el) return;
    this._indexCodes = list.map(x => x[0]);
    el.innerHTML = list.map(([code, name]) =>
      `<span class="lg-idx" id="lgi-${this._idOf(code)}"><span class="lg-idx-name">${name}</span> <span class="lg-idx-v">—</span> <span class="lg-idx-c"></span></span>`).join('');
    await Promise.all(list.map(async ([code]) => {
      try {
        const live = DATA.priceStore[code];
        if (!live?.price || live.prevClose == null) {
          const d = await DATA.fetchHistory(code, '1d');
          if (d?.length >= 2) this._setIndex(code, d[d.length - 1].c, d[d.length - 2].c);
        }
        this._updateIndex(code);
      } catch(e) { /* 指數抓不到就維持「—」 */ }
    }));
    SKY.renderSwarm(); // 大盤漲跌幅到了，更新星位的大盤標記
  },
  _setIndex(code, price, prev) {
    const el = document.getElementById(`lgi-${this._idOf(code)}`);
    if (!el || !price) return;
    const chg = price - prev, pct = prev ? chg / prev * 100 : 0;
    el.querySelector('.lg-idx-v').textContent = price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const c = el.querySelector('.lg-idx-c');
    c.className = 'lg-idx-c ' + chgColorClass(chg);
    c.textContent = `${chg > 0 ? '▲' : chg < 0 ? '▼' : ''} ${Math.abs(pct).toFixed(2)}%`;
  },
  _updateIndex(code) {
    const q = DATA.priceStore[code];
    if (q?.price && q.prevClose != null) this._setIndex(code, q.price, q.prevClose);
  },

  // 摘要：建議減碼/觀望/買進各幾檔（只算持股）
  // 訊號天平（精簡版，放在今日星位指標列右側）：只顯示依建議分類的持股比重，
  // 橫桿依減碼側／買進側比重傾斜；滑鼠移到比例上可看是哪幾檔
  _renderSummary() {
    const box = document.getElementById('sigbal');
    if (!box) return;
    const fx = APP.activeMarket === 'US' ? CURRENCY.toTWD(1) : 1;
    const items = APP.portfolio.map(s => {
      const r = this._rows[s.code] || {};
      const price = r.price ?? s.price ?? s.cost;
      return { name: s.name || s.code, tier: r.tier, val: price * s.shares * fx };
    });
    const total = items.reduce((a, x) => a + x.val, 0) || 1;
    const g = { sell: [], hold: [], buy: [] };
    let pending = 0;
    items.forEach(x => {
      if (x.tier == null) { pending++; return; }
      (x.tier <= 2 ? g.sell : x.tier >= 4 ? g.buy : g.hold).push(x);
    });
    const w = l => l.reduce((a, x) => a + x.val, 0) / total * 100;
    const sellW = w(g.sell), holdW = w(g.hold), buyW = w(g.buy);
    const d = Math.max(-14, Math.min(14, (sellW - buyW) / 2)); // 減碼側重→左邊下沉
    const beam = document.getElementById('sigbal-beam');
    if (beam) {
      beam.setAttribute('y1', (30 + d).toFixed(1)); beam.setAttribute('y2', (30 - d).toFixed(1));
      const pl = document.getElementById('sigbal-panl'), pr = document.getElementById('sigbal-panr');
      pl.setAttribute('y1', (30 + d).toFixed(1)); pl.setAttribute('y2', (40 + d).toFixed(1));
      pr.setAttribute('y1', (30 - d).toFixed(1)); pr.setAttribute('y2', (40 - d).toFixed(1));
    }
    const put = (id, label, pct, list) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = `${label} ${pct.toFixed(0)}%`;
      el.title = list.length ? `${label}（${list.length} 檔）：${list.map(x => x.name).join('、')}` : `${label}：無`;
    };
    put('sigbal-sell-r', '減碼', sellW, g.sell);
    put('sigbal-hold-r', '觀望', holdW, g.hold);
    put('sigbal-buy-r', '買進', buyW, g.buy);
    const pe = document.getElementById('sigbal-pending');
    if (pe) pe.textContent = pending ? `${pending} 檔分析中` : '';
    box.style.display = APP.portfolio.length ? '' : 'none';
  },

  _idOf(code) { return code.replace(/[^a-zA-Z0-9]/g, '_'); },

  _rowSkeleton(c, open) {
    const id = this._idOf(c.code);
    const s = c.isWatch ? null : APP.portfolio[c.i];
    const mkt = s?.market || APP.activeMarket;
    const mode = APP.getStockMode(c.code);
    const alertOn = PriceAlert.has(c.code);
    const bell = `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 8.5V5.5a3 3 0 0 1 6 0v3l1 1H2z M5 10.5h2" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>`;
    const actions = c.isWatch
      ? `<button class="lg-act ${alertOn ? 'on' : ''}" title="到價提醒" aria-label="到價提醒" onclick="PriceAlert.openModal('${c.code}','${mkt}')">${bell}</button>
         <button class="lg-act" title="移除自選" aria-label="移除自選" onclick="APP.removeWatch(${c.i});Dashboard.render()">✕</button>`
      : `<button class="lg-act" title="加碼" aria-label="加碼" onclick="openBuyModal('${c.code}', ${c.i})">＋</button>
         <button class="lg-act" title="賣出" aria-label="賣出" onclick="openSellStockModal('${c.code}', ${c.i})">－</button>
         <button class="lg-act" title="編輯名稱" aria-label="編輯名稱" onclick="editStockName('${c.code}', ${c.i})">✎</button>
         <button class="lg-act ${alertOn ? 'on' : ''}" title="到價提醒" aria-label="到價提醒" onclick="PriceAlert.openModal('${c.code}','${mkt}')">${bell}</button>
         <button class="lg-act" title="移除" aria-label="移除" onclick="APP.removeStock(${c.i})">✕</button>`;
    const holdCells = c.isWatch
      ? `<td></td><td></td>`
      : `<td><div class="num lg-shares">${sharesDisp(s.shares, mkt)}</div>
             <div class="num lg-cost" title="點擊手動修改均價" onclick="openEditCostModal('${c.code}','${mkt}')">均 ${(+s.cost).toFixed(2)}</div></td>
         <td><div class="num lg-pnl">—</div><div class="num lg-pnlpct"></div></td>`;
    return `
      <tr class="lg-row ${c.isWatch ? 'is-watch' : ''}" id="lg-${id}" data-code="${c.code}" data-i="${c.i}" data-watch="${c.isWatch ? 1 : 0}">
        <td class="lg-stick"><button class="lg-exp" aria-expanded="${open}" aria-label="展開 ${c.name}" onclick="Dashboard.toggleRow('${c.code}')">${open ? '▾' : '▸'}</button></td>
        <td class="lg-stick2 lg-l lg-open" onclick="Dashboard._onCardClick('${c.code}', '${c.isWatch ? 'watch' : 'portfolio'}')">
          <span class="num lg-code">${c.code}</span><span class="lg-name">${c.name}</span></td>
        <td class="num lg-price">—</td>
        <td class="num lg-chg"></td>
        <td class="lg-spark-cell"><svg class="lg-spark" width="100" height="30" viewBox="0 0 120 32" aria-hidden="true"></svg></td>
        <td><div class="lg-range" title="現價在近20日高低區間的位置"><i class="lg-range-pos" style="left:50%;display:none"></i></div></td>
        ${holdCells}
        <td><div class="lg-sig"><span class="lg-sig-label">載入中...</span><span class="lg-needle"><i style="left:50%"></i></span></div>
            <div class="lg-modes">
              <button class="mode-btn ${mode === 'long' ? 'active-long' : ''}" onclick="APP.setStockMode('${c.code}','long')" title="長線分析（6月日線）">長線</button>
              <button class="mode-btn ${mode === 'short' ? 'active-short' : ''}" onclick="APP.setStockMode('${c.code}','short')" title="短線分析（1月日線）">短線</button>
            </div></td>
        <td class="num lg-fc">—</td>
        <td><div class="lg-acts">${actions}</div></td>
      </tr>
      <tr class="lg-xrow" id="lgx-${id}" style="${open ? '' : 'display:none'}">
        <td colspan="11"><div class="lg-xpanel">
          <div class="lg-xchart"><canvas class="lg-canvas" id="dash-canvas-${id}"></canvas></div>
          <div class="lg-xstats"><div class="lg-xstats-title serif">今日數據</div><div id="dash-stats-${id}"></div>
            <a href="#" class="lg-xlink" onclick="event.preventDefault();Dashboard._onCardClick('${c.code}', '${c.isWatch ? 'watch' : 'portfolio'}')">開啟完整個股頁 →</a></div>
        </div></td>
      </tr>`;
  },

  async _loadRow(c) {
    const r = this._rows[c.code] = { code: c.code, isWatch: c.isWatch, i: c.i };
    // 第一階段：用已經批次抓好的報價先顯示價格
    this._updateRowPrice(c.code);
    try {
      const data = await DATA.fetchHistory(c.code, '1d');
      if (!data || data.length < 3) throw new Error('no data');
      this._hist[c.code] = data;
      // ★ 帳冊算完的指標直接寫回全域快取，訊號第一次渲染就有正確結果
      if (!ANALYSIS._cache[c.code]) {
        try { ANALYSIS._cache[c.code] = { ind: ANALYSIS._calcIndicators(data), candles: data }; }
        catch(e) { /* 靜默失敗，quickEstimate 會fallback */ }
      }
      this._updateRowPrice(c.code);
      this._updateForecast(c.code);
      if (this._expanded().has(c.code)) this._drawExpanded(c.code);
    } catch(e) {
      const tr = document.getElementById(`lg-${this._idOf(c.code)}`);
      const lab = tr?.querySelector('.lg-sig-label');
      if (lab) { lab.textContent = '資料載入失敗'; lab.style.color = 'var(--text-3)'; }
      r.failed = true;
    }
  },

  // 現價/今日/走勢/區間/損益/建議：報價一更新就重算（不重抓資料）
  _updateRowPrice(code) {
    const r = this._rows[code];
    const tr = document.getElementById(`lg-${this._idOf(code)}`);
    if (!r || !tr) return;
    const s = r.isWatch ? APP.watchlist[r.i] : APP.portfolio[r.i];
    const live = DATA.priceStore[code];
    const hist = this._hist[code];
    let price = live?.price, prev = live?.prevClose;
    if (hist?.length) {
      const last = hist[hist.length - 1];
      if (!price || live?.source === 'twse-prev') price = last.c;
      if (prev == null) prev = hist.length >= 2 ? hist[hist.length - 2].c : last.c;
    }
    if (!price) price = s?.price;
    if (!price) return;
    if (prev == null) prev = s?.prevClose ?? price;
    const chg = price - prev, chgPct = prev ? chg / prev * 100 : 0;
    r.price = price; r.chgPct = chgPct;
    const cc = chgColorClass(chg);
    const priceEl = tr.querySelector('.lg-price'), newTxt = price.toFixed(2), oldP = parseFloat(priceEl.textContent);
    priceEl.textContent = newTxt;
    if (isFinite(oldP) && oldP !== price && !UI.reduced()) {
      const cls = price > oldP ? 'flash-up' : 'flash-dn';
      priceEl.classList.remove('flash-up', 'flash-dn'); void priceEl.offsetWidth; priceEl.classList.add(cls);
    }
    // 美股盤前／盤後價：現價下方小字（現價、損益仍用正規盤收盤價）
    let extEl = priceEl.querySelector('.lg-ext');
    const ext = APP.extLabel(code);
    if (ext) {
      if (!extEl) { extEl = document.createElement('small'); priceEl.appendChild(extEl); }
      extEl.className = `lg-ext ${ext.cls}`; extEl.textContent = ext.text;
    } else extEl?.remove();
    const chgEl = tr.querySelector('.lg-chg');
    chgEl.className = 'num lg-chg ' + cc;
    chgEl.textContent = `${chg > 0 ? '▲' : chg < 0 ? '▼' : ''} ${Math.abs(chgPct).toFixed(2)}%`;
    tr.querySelector('.lg-name').className = 'lg-name ' + cc;

    // 走勢小線＋20日區間（用日線，最後一根換成即時價）
    if (hist?.length) {
      const closes = hist.slice(-20).map(d => d.c);
      closes[closes.length - 1] = price;
      const hi = Math.max(...closes), lo = Math.min(...closes), span = (hi - lo) || 1;
      const pts = closes.map((v, i) => [(i * (117.8 / (closes.length - 1))).toFixed(1), (28 - (v - lo) / span * 24).toFixed(1)]);
      const col = chg > 0 ? 'var(--red)' : chg < 0 ? 'var(--green-l)' : 'var(--text-3)';
      const fill = chg > 0 ? 'rgba(255,90,78,0.12)' : chg < 0 ? 'rgba(34,193,122,0.12)' : 'rgba(142,142,150,0.10)';
      const line = 'M' + pts.map(p => p.join(' ')).join(' L');
      const last = pts[pts.length - 1];
      tr.querySelector('.lg-spark').innerHTML =
        `<path d="M0 32 L${pts.map(p => p.join(' ')).join(' L')} L117.8 32 Z" fill="${fill}"/>` +
        `<path d="${line}" fill="none" stroke="${col}" stroke-width="1.3" stroke-linejoin="round"/>` +
        `<circle cx="${last[0]}" cy="${last[1]}" r="2.2" fill="${col}"/>`;
      const h20 = hist.slice(-20), rh = Math.max(...h20.map(d => d.h), price), rl = Math.min(...h20.map(d => d.l), price);
      const pos = rh > rl ? (price - rl) / (rh - rl) * 100 : 50;
      const pin = tr.querySelector('.lg-range-pos');
      pin.style.display = ''; pin.style.left = pos.toFixed(0) + '%';
      tr.querySelector('.lg-range').title = `近20日 低 ${rl.toFixed(2)} ／ 高 ${rh.toFixed(2)}，現價在 ${pos.toFixed(0)}% 位置`;
    }

    // 損益（持股才有）
    if (!r.isWatch && s) {
      const isUS = (s.market || APP.activeMarket) === 'US';
      const pnl = (price - s.cost) * s.shares;
      const pnlPct = s.cost ? (price - s.cost) / s.cost * 100 : 0;
      r.pnl = pnl * (isUS ? CURRENCY.toTWD(1) : 1); // 排序用台幣
      const pc = pnl > 0 ? 'up-color' : pnl < 0 ? 'dn-color' : '';
      const fmt = n => (n >= 0 ? '+' : '−') + (isUS ? 'US$' : '') + Math.abs(Math.round(n)).toLocaleString('en-US');
      const pEl = tr.querySelector('.lg-pnl'), ppEl = tr.querySelector('.lg-pnlpct');
      pEl.className = 'num lg-pnl ' + pc; pEl.textContent = fmt(pnl);
      ppEl.className = 'num lg-pnlpct ' + pc;
      ppEl.textContent = `${pnlPct >= 0 ? '+' : '−'}${Math.abs(pnlPct).toFixed(1)}%` +
        (isUS ? ` ≈${r.pnl >= 0 ? '+' : '−'}${Math.abs(Math.round(r.pnl)).toLocaleString('en-US')}元` : '');
      // 停損／停利標籤：和買賣訊號分開顯示
      const md = APP.getStockMode(s.code), st = SIGNAL.pnlTag(pnlPct, md, s.code, price);
      if (st) {
        const tag = document.createElement('span');
        tag.className = `lg-stop ${st.kind} ${st.level} ${st.trend || ''}`;
        tag.textContent = st.label;
        const sg = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(v % 1 ? 1 : 0)}%`;
        const base = st.kind === 'stop' ? st.label : (st.level === 'take' ? '停利' : '停利評估');
        tag.title = `${st.kind === 'stop' ? '虧損' : '獲利'} ${sg(pnlPct)}，已達${md === 'short' ? '短線' : '長線'}${base}線 ${sg(st.threshold)}` +
          (st.trend === 'up' ? `；趨勢仍向上，跌破 ${st.trailName} ${st.trail} 再出場` : st.trend === 'down' ? `；趨勢轉弱${st.brokeTrail ? `（已跌破 ${st.trailName} ${st.trail}）` : ''}` : st.trend === 'flat' ? '；趨勢轉平' : '');
        ppEl.appendChild(tag);
      }
      // 手機：同一個標籤也放在固定的名稱欄下方（損益欄在手機上要往右滑很遠才看得到）
      const nameCell = tr.querySelector('.lg-stick2');
      if (nameCell) {
        let mt = nameCell.querySelector('.lg-stop-m');
        if (st) {
          if (!mt) { mt = document.createElement('span'); nameCell.appendChild(mt); }
          mt.className = `lg-stop lg-stop-m ${st.kind} ${st.level} ${st.trend || ''}`;
          mt.textContent = st.label;
          mt.title = ppEl.querySelector('.lg-stop')?.title || '';
        } else mt?.remove();
      }
    }
    this._updateSignal(code);
  },

  // 建議（7級訊號）→ 文字＋指針；排序用 tier
  _updateSignal(code) {
    const r = this._rows[code];
    const tr = document.getElementById(`lg-${this._idOf(code)}`);
    if (!r || !tr || !r.price || r.failed) return;
    const s = r.isWatch ? null : APP.portfolio[r.i];
    const sig = SIGNAL.quickEstimate(s ? { ...s, price: r.price } : { code, price: r.price, cost: r.price });
    const tier = sig?.tier ?? 3;
    r.tier = tier; r.sigLabel = sig?.label;
    const col = tier <= 2 ? 'var(--green-l)' : tier >= 4 ? 'var(--red)' : 'var(--text-2)';
    const lab = tr.querySelector('.lg-sig-label');
    lab.textContent = sig.label; lab.style.color = col;
    const nd = tr.querySelector('.lg-needle i');
    nd.style.left = (tier / 6 * 100).toFixed(0) + '%';
    nd.style.borderTopColor = col;
  },

  // 15日預估（跟個股頁同一套預測引擎）
  _updateForecast(code) {
    const hist = this._hist[code];
    const tr = document.getElementById(`lg-${this._idOf(code)}`);
    if (!hist || !tr) return;
    const dataCopy = hist.map(d => ({ ...d }));
    CHART._patchCandleData(dataCopy, code);
    const p = this._miniPredict(dataCopy, 15, code);
    const el = tr.querySelector('.lg-fc');
    if (!p) { el.textContent = '—'; return; }
    el.className = 'num lg-fc ' + chgColorClass(p.pctChange);
    el.textContent = `${p.pctChange >= 0 ? '+' : ''}${p.pctChange.toFixed(1)}%`;
    el.title = `${p.trend.short}（15 日預估）`;
  },

  // 展開面板：迷你K線＋今日數據
  _drawExpanded(code) {
    const hist = this._hist[code];
    const id = this._idOf(code);
    const canvas = document.getElementById(`dash-canvas-${id}`);
    if (!hist || !canvas || canvas.offsetParent === null) return;
    // 展開面板寬度固定為可視寬度（表格可左右捲動時，面板不跟著跑出畫面）
    const wrap = canvas.closest('.lg-wrap'), panel = canvas.closest('.lg-xpanel');
    if (wrap && panel) panel.style.width = wrap.clientWidth + 'px';
    const dataCopy = hist.map(d => ({ ...d }));
    CHART._patchCandleData(dataCopy, code);
    this._drawMiniChart(canvas, dataCopy, code);
    this._renderCardStats(id, dataCopy, DATA.isUSCode(code), code);
  },

  // 長線/短線切換或背景分析完成後：重算所有列的建議，排序中就即時重排
  refreshSignals() {
    const dv = document.getElementById('dashboard-content');
    if (!dv || dv.style.display === 'none') return;
    Object.keys(this._rows).forEach(code => {
      this._updateSignal(code);
      const tr = document.getElementById(`lg-${this._idOf(code)}`);
      const mode = APP.getStockMode(code);
      tr?.querySelectorAll('.lg-modes .mode-btn').forEach((b, k) => {
        b.className = 'mode-btn ' + (k === 0 ? (mode === 'long' ? 'active-long' : '') : (mode === 'short' ? 'active-short' : ''));
      });
    });
    this._renderSummary();
    const st = this._sortState();
    if (st?.key === 'sig') this._applySort();
  },

  // 輕量預測：直接呼叫 CHART 的共用預測引擎，與個股詳細頁完全同一套邏輯與參數
  // 近期10天/中期40天回看窗口與主圖完全相同（資料不足時內部會自動用全部可用資料）
  // ★ 指標直接從完整資料同步算出（不依賴 ANALYSIS._cache 的背景分析時機，避免總覽/詳細頁不一致）
  _miniPredict(data, days, code) {
    let ind;
    try {
      ind = ANALYSIS._cache[code]?.ind ?? ANALYSIS._calcIndicators(data);
    } catch(e) { ind = null; }
    return CHART._predictEngine(data, days, code, {
      nearLookback: 10,
      midLookback: 40,
      hlLookback: 40,
      zScore: 1.3,
      ind,
    });
  },

  // 輕量K線+成交量+預測線繪製（單一canvas）
  // fullData：完整歷史（供預測計算，與詳細頁一致）；畫面只顯示最近一小段蠟燭
  _drawMiniChart(canvas, fullData, code) {
    const rect = canvas.getBoundingClientRect();
    const W = rect.width || 260;
    const H = rect.height || 90;
    if (W < 5 || H < 5) return; // 尚未完成排版，跳過
    const dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    const DISPLAY_N = 40; // 帳冊展開面板較寬，顯示最近40根蠟燭
    const data = fullData.slice(-DISPLAY_N);
    const n = data.length;
    if (!n) return;
    const volH = Math.max(10, H * 0.16), gapY = 2;
    const priceH = H - volH - gapY;

    const predictDays = 15; // 與個股詳細頁一致
    // ★ 預測用完整歷史資料計算，與個股詳細頁的 currentData 邏輯完全相同
    const prediction = this._miniPredict(fullData, predictDays, code);
    const extraBars = prediction ? predictDays : 0;
    const totalBars = n + extraBars;

    const PAD = { l:2, r:2 };
    const chartW = W - PAD.l - PAD.r;
    const gapRatio = 0.3;
    const barW = Math.max(0.8, chartW / (totalBars * (1 + gapRatio)));
    const gap = barW * gapRatio;
    const xOf = i => PAD.l + i * (barW + gap);

    // ── 均線資料（先算好，才能把數值範圍一起納入Y軸計算，避免均線被裁切）──
    const maColors = { 5:'#EF9F27', 10:'#a78bfa', 20:'#378ADD', 60:'#D4537E', 120:'#2ee88f', 240:'#f97316' };
    const maLines = [];
    if (typeof CHART !== 'undefined') {
      const allCloses = fullData.map(d => d.c);
      const offset = fullData.length - n; // data 是 fullData 最後 n 筆，算均線要對齊回原始索引
      CHART.selectedMAs.forEach(period => {
        const full = CHART._ma(allCloses, period);
        const visible = full.slice(offset, offset + n);
        maLines.push({ period, color: maColors[period] || '#888', values: visible });
      });
    }

    const highs = data.map(d => d.h), lows = data.map(d => d.l);
    let maxP = Math.max(...highs), minP = Math.min(...lows);
    if (prediction) {
      prediction.points.forEach(p => { maxP = Math.max(maxP, p.upper); minP = Math.min(minP, p.lower); });
    }
    maLines.forEach(m => m.values.forEach(v => { if (v) { maxP = Math.max(maxP, v); minP = Math.min(minP, v); } }));
    const range = (maxP - minP) || 1;
    const yOf = p => (1 - (p - minP) / range) * priceH;

    // ── 格線（水平3條 + 垂直分段），淡色不搶眼 ──
    const isDark = true; // 淺色模式已移除，固定深色
    const gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.12)';
    ctx.strokeStyle = gridColor; ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    // 水平格線：上/中/下三條
    [0, 0.5, 1].forEach(frac => {
      const y = frac * priceH;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    });
    // 垂直格線：依可視K線數平均分4段
    const vStep = Math.max(1, Math.ceil(n / 4));
    for (let i = 0; i < n; i += vStep) {
      const x = xOf(i);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, priceH); ctx.stroke();
    }
    ctx.setLineDash([]);

    data.forEach((d, i) => {
      const prevClose = i > 0 ? data[i-1].c : d.o;
      const isUp = d.c >= prevClose;
      const color = isUp ? '#FF5A4E' : '#22C17A';
      const x = xOf(i);
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1;
      // 影線
      ctx.beginPath();
      ctx.moveTo(x + barW/2, yOf(d.h));
      ctx.lineTo(x + barW/2, yOf(d.l));
      ctx.stroke();
      // 實體
      const yo = yOf(d.o), yc = yOf(d.c);
      const top = Math.min(yo, yc), bh = Math.max(1, Math.abs(yc - yo));
      ctx.fillRect(x, top, barW, bh);
    });

    // ── 均線（用勾選的週期，跟個股詳細頁同一套邏輯與資料）──────
    maLines.forEach(m => {
      ctx.beginPath();
      ctx.strokeStyle = m.color;
      ctx.lineWidth = 1;
      let started = false;
      m.values.forEach((v, i) => {
        if (!v) return;
        const x = xOf(i) + barW/2, y = yOf(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      });
      ctx.stroke();
    });

    // ── 均價水平線（若持有此股票）──────────────────────
    const heldStock = code ? APP.portfolio.find(s => s.code === code) : null;
    if (heldStock?.cost && heldStock.cost >= minP && heldStock.cost <= maxP) {
      const costY = yOf(heldStock.cost);
      ctx.beginPath();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = '#C9A55C'; ctx.lineWidth = 1;
      ctx.moveTo(0, costY); ctx.lineTo(W, costY);
      ctx.stroke();
      ctx.setLineDash([]);
      // 均價標籤（左側，金色）
      ctx.font = '11px "IBM Plex Sans", sans-serif';
      const costTxt = `均價 ${(+heldStock.cost).toFixed(2)}`;
      const ctw = ctx.measureText(costTxt).width;
      const cty = costY > 14 ? costY - 3 : costY + 12;
      ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillRect(2, cty - 10, ctw + 6, 13);
      ctx.fillStyle = '#C9A55C'; ctx.textAlign = 'left'; ctx.fillText(costTxt, 5, cty);
    }

    // 預測延伸（區間 + 中線虛線 + 偏多偏空分級標籤，紅漲綠跌配色與主圖一致）
    if (prediction) {
      const lastX = xOf(n-1) + barW/2, lastY = yOf(data[n-1].c);
      const trend = prediction.trend;
      const trendColor = CHART._trendColor(trend);
      const rgbMap = { up:[255,90,78], down:[34,193,122], flat:[156,163,175] };
      const rgb = rgbMap[trend.dir];
      ctx.beginPath();
      ctx.moveTo(lastX, lastY);
      prediction.points.forEach((p, i) => ctx.lineTo(xOf(n+i)+barW/2, yOf(p.upper)));
      for (let i = prediction.points.length-1; i>=0; i--) ctx.lineTo(xOf(n+i)+barW/2, yOf(prediction.points[i].lower));
      ctx.closePath();
      ctx.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${0.08 + trend.level * 0.04})`;
      ctx.fill();

      ctx.beginPath();
      ctx.setLineDash([2,2]);
      ctx.strokeStyle = trendColor; ctx.lineWidth = 1.5;
      ctx.moveTo(lastX, lastY);
      prediction.points.forEach((p,i) => ctx.lineTo(xOf(n+i)+barW/2, yOf(p.mid)));
      ctx.stroke();
      ctx.setLineDash([]);

      // 分級標籤（放大字體+底色背景，確保清楚可讀）
      const labelText = `${trend.short} ${prediction.pctChange>=0?'+':''}${prediction.pctChange.toFixed(1)}%`;
      ctx.font = 'bold 14px sans-serif';
      const tw = ctx.measureText(labelText).width;
      const lx = Math.max(2, xOf(n) - 2), ly = 3;
      ctx.fillStyle = 'rgba(0,0,0,0.8)';
      ctx.fillRect(lx - 2, ly, tw + 8, 17);
      ctx.fillStyle = trendColor;
      ctx.textAlign = 'left';
      ctx.fillText(labelText, lx + 2, ly + 13);
    }

    // 成交量
    const maxV = Math.max(...data.map(d => d.v)) || 1;
    const volTop = priceH + gapY;
    data.forEach((d, i) => {
      const prevClose = i > 0 ? data[i-1].c : d.o;
      const isUp = d.c >= prevClose;
      ctx.fillStyle = isUp ? 'rgba(255,90,78,0.45)' : 'rgba(34,193,122,0.45)';
      const bh = d.v > 0 ? Math.max(1, (d.v / maxV) * volH) : 0;
      ctx.fillRect(xOf(i), volTop + volH - bh, barW, bh);
    });

    return prediction;
  },

  _onCardClick(code, source) {
    showMainView('detail');
    const list = source === 'watch' ? APP.watchlist : APP.portfolio;
    const idx = list.findIndex(s => s.code === code);
    APP.selectStock(code, idx >= 0 ? idx : 0, source);
    setTimeout(() => CHART.draw(), 80);
  },

  // 輕量更新：報價刷新時更新每一行的數字（不重抓K線），排序中就即時重排
  updateLivePrices() {
    const dv = document.getElementById('dashboard-content');
    if (!dv || dv.style.display === 'none') return;
    (this._indexCodes || []).forEach(code => this._updateIndex(code));
    Object.keys(this._rows).forEach(code => this._updateRowPrice(code));
    this._renderSummary();
    if (this._sortState()) this._applySort();
  },

  // ── 定期更新：15日預估＋展開中的迷你K線（用快取資料＋最新報價，不額外發request）──
  refreshMiniCharts() {
    const dv = document.getElementById('dashboard-content');
    if (!dv || dv.style.display === 'none') return;
    const expanded = this._expanded();
    Object.keys(this._rows).forEach(code => {
      const cached = DATA.histCache[`${code}_1d`]?.data;
      if (cached && cached.length >= 3) this._hist[code] = cached;
      this._updateForecast(code);
      if (expanded.has(code)) this._drawExpanded(code);
    });
  },

  // ── 今日數據（成交量、最高、最低、勾選的均線、本益比）──────
  async _renderCardStats(id, data, isUSStock, code) {
    const el = document.getElementById(`dash-stats-${id}`);
    if (!el || !data?.length) return;
    const last = data[data.length - 1];
    const closes = data.map(d => d.c);
    const dp = isUSStock ? 2 : 1;
    const selectedMAs = (typeof CHART !== 'undefined' ? CHART.selectedMAs : null) || [5, 20, 60];
    // ★ 只有「今天」這一根可能因為交易所還沒彙總完成而是0，不代表整體沒有成交量資料
    const volDisplay = !last.v ? '彙總中' : (last.v >= 10000 ? (last.v / 10000).toFixed(1) + '萬' : last.v.toLocaleString());
    const rows = [
      ['成交量', volDisplay],
      ['最高／最低', `${last.h.toFixed(dp)} ／ ${last.l.toFixed(dp)}`],
      ...selectedMAs.filter(p => closes.length >= p).map(p => {
        const avg = closes.slice(-p).reduce((a, b) => a + b, 0) / p;
        return [`MA${p}`, avg.toFixed(dp)];
      }),
    ];
    const html = rows.map(([k, v]) => `<div class="lg-stat"><span>${k}</span><span class="num">${v}</span></div>`).join('');
    el.innerHTML = html;
    // ★ 本益比是一天更新一次的快照（只有台股上市股票有），非同步補上並標示「快照」
    if (!isUSStock && code && !code.startsWith('^')) {
      try {
        const peData = await DATA.fetchPERatios();
        const pe = peData[code];
        if (pe?.pe != null) {
          el.innerHTML = html + `<div class="lg-stat" title="本益比為今日快照資料，非即時更新，一天更新一次"><span>本益比 <em class="lg-snap">快照</em></span><span class="num">${pe.pe.toFixed(1)}</span></div>`;
        }
      } catch(e) { /* 靜默失敗，不影響其他資訊顯示 */ }
    }
  },

  // ── 卡片排序（依市場分開儲存）──────────────────────
  _orderKey() { return APP.activeMarket === 'US' ? 'ussa-dash-order' : 'twsa-dash-order'; },
  getOrder() {
    try { return JSON.parse(localStorage.getItem(this._orderKey()) || '[]'); }
    catch(e) { return []; }
  },
  saveOrder(codes) {
    localStorage.setItem(this._orderKey(), JSON.stringify(codes));
  },

  openReorderModal() {
    const stockCardsRaw = [
      ...APP.portfolio.map(s => ({ code:s.code, name:s.name, isWatch:false })),
      ...APP.watchlist
        .filter(w => !APP.portfolio.some(s => s.code === w.code))
        .map(w => ({ code:w.code, name:w.name, isWatch:true })),
    ];
    if (!stockCardsRaw.length) { showToast('尚無持股或自選股可排序'); return; }
    const order = this.getOrder();
    const sorted = order.length
      ? [...stockCardsRaw].sort((a, b) => {
          const ia = order.indexOf(a.code), ib = order.indexOf(b.code);
          if (ia === -1 && ib === -1) return 0;
          if (ia === -1) return 1;
          if (ib === -1) return -1;
          return ia - ib;
        })
      : stockCardsRaw;

    const list = document.getElementById('reorder-list');
    list.innerHTML = sorted.map(c => `
      <div class="reorder-item" draggable="true" data-code="${c.code}">
        <span class="reorder-handle">☰</span>
        <span class="reorder-code">${c.code}</span>
        <span class="reorder-name">${c.name}</span>
        <span class="reorder-tag">${c.isWatch ? '自選' : '持股'}</span>
      </div>`).join('');

    this._setupDragReorder(list);
    document.getElementById('reorder-modal').classList.add('show');
  },

  _setupDragReorder(list) {
    let dragEl = null;
    list.querySelectorAll('.reorder-item').forEach(item => {
      item.addEventListener('dragstart', () => {
        dragEl = item;
        setTimeout(() => item.classList.add('dragging'), 0);
      });
      item.addEventListener('dragend', () => {
        item.classList.remove('dragging');
        list.querySelectorAll('.reorder-item').forEach(x => x.classList.remove('drag-over'));
        dragEl = null;
      });
      item.addEventListener('dragover', e => {
        e.preventDefault();
        if (item === dragEl) return;
        item.classList.add('drag-over');
      });
      item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
      item.addEventListener('drop', e => {
        e.preventDefault();
        item.classList.remove('drag-over');
        if (!dragEl || item === dragEl) return;
        const items = [...list.querySelectorAll('.reorder-item')];
        const dragIdx = items.indexOf(dragEl);
        const dropIdx = items.indexOf(item);
        if (dragIdx < dropIdx) item.after(dragEl);
        else item.before(dragEl);
      });
    });
  },

  saveReorder() {
    const items = document.querySelectorAll('#reorder-list .reorder-item');
    const codes = Array.from(items).map(el => el.dataset.code);
    this.saveOrder(codes);
    // 剛調整完自訂順序，就切回自訂順序顯示（不然欄位排序還開著會看不出差別）
    localStorage.removeItem('dash-sort-v1');
    closeModal('reorder-modal');
    showToast('自訂順序已儲存');
    this.render();
  },
};

// ── ORDER module ──────────────────────────────────────
const ORDER = {
  suggestEntry: 0, suggestSL: 0, suggestTP: 0, score: 0,

  calcSingle() {
    const budget   = parseFloat(document.getElementById('budget')?.value) || 100000;
    const strategy = document.getElementById('strategy-select')?.value ?? 'auto';
    const price    = this.suggestEntry || APP.getActiveStock()?.price || 100;
    if (!price) return;
    let batches = 3;
    if (strategy === 'single') batches = 1;
    else if (strategy === 'batch2') batches = 2;
    else if (strategy === 'batch3') batches = 3;
    else if (strategy === 'batch4') batches = 4;
    else {
      if (budget < price * 200) batches = 1;
      else if (budget < price * 500 || this.score < 2) batches = 2;
      else if (this.score >= 3) batches = 4;
      else batches = 3;
    }
    const configs = {
      1: { ratios:[1],             offsets:[0] },
      2: { ratios:[0.6,0.4],       offsets:[0,-0.025] },
      3: { ratios:[0.4,0.35,0.25], offsets:[0,-0.025,-0.05] },
      4: { ratios:[0.3,0.25,0.25,0.2], offsets:[0,-0.02,-0.04,-0.06] },
    };
    const { ratios, offsets } = configs[batches];
    const tbody = document.getElementById('order-tbody');
    if (!tbody) return;
    tbody.innerHTML = '';
    let totalCost = 0, totalShares = 0;
    ratios.forEach((ratio, i) => {
      const batchBudget = budget * ratio;
      const batchPrice  = +(price * (1 + offsets[i])).toFixed(2);
      const shares = Math.max(1, Math.floor(batchBudget / batchPrice));
      const cost = shares * batchPrice;
      const fee  = calcFee(cost);
      totalCost += cost + fee; totalShares += shares;
      const sharesDisp = shares >= 1000 ? `${(shares/1000).toFixed(1)}張` : `${shares}股`;
      const costDisp = cost >= 10000 ? `${(cost/10000).toFixed(2)}萬` : `${cost.toFixed(0)}元`;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="td-batch">${batches>1?`第${i+1}批`:'進場'}<br><small style="color:var(--text-3);font-size:10px">預算${(budget*ratio/10000).toFixed(1)}萬</small></td>
        <td class="td-price">$${batchPrice}</td>
        <td class="td-shares">${sharesDisp}</td>
        <td class="td-amount">${costDisp}</td>
        <td class="td-fee" style="color:var(--text-3);font-size:11px">+${fee}</td>
        <td class="td-pct">${(ratio*100).toFixed(0)}%</td>`;
      tbody.appendChild(tr);
    });
    const footer = document.getElementById('order-footer');
    if (footer) {
      const remain = budget - totalCost;
      const totalDisp = totalCost >= 10000 ? `${(totalCost/10000).toFixed(2)}萬` : `${totalCost.toFixed(0)}元`;
      const remDisp = Math.abs(remain) >= 10000 ? `${(remain/10000).toFixed(2)}萬` : `${remain.toFixed(0)}元`;
      // 問題5: 掛單建議
      let orderHint = '';
      if (this.suggestEntry > 0 && totalShares > 0) {
        const isBuy = this.score >= 0.5;
        const isSell = this.score <= -0.5;
        if (isBuy || isSell) {
          const action = isBuy ? '限價買進' : '限價賣出';
          const color = isBuy ? 'var(--green-l)' : 'var(--red)';
          const entryDisp = `$${this.suggestEntry.toFixed(1)}`;
          const slDisp = `$${this.suggestSL.toFixed(1)}`;
          const tpDisp = `$${this.suggestTP.toFixed(1)}`;
          orderHint = `<div style="margin-top:8px;padding:8px 10px;background:var(--bg-3);border-radius:6px;border-left:3px solid ${color};font-size:11px;line-height:1.7">
            📋 掛單參考：<span style="color:${color};font-weight:700">${action}</span>
            <strong>${totalShares}股</strong> @ <strong>${entryDisp}</strong>
            &nbsp;｜&nbsp;停損 <span style="color:var(--red)">${slDisp}</span>
            &nbsp;｜&nbsp;停利 <span style="color:var(--green-l)">${tpDisp}</span>
          </div>`;
        }
      }
      footer.innerHTML = `<span>合計：<strong>${totalShares}股</strong>，含手續費 <strong>${totalDisp}</strong></span><span>剩餘：${remDisp}（${(remain/budget*100).toFixed(0)}%）</span>${orderHint}`;
    }
  },

  calcPortfolio() {
    const budgetEl = document.getElementById('portfolio-budget');
    if (!budgetEl) return;
    const totalBudget = parseFloat(budgetEl.value) || 0;
    if (!totalBudget || !APP.portfolio.length) return;
    const stocks = APP.portfolio.filter(s => s.price);
    if (!stocks.length) return;

    const scored = stocks.map(s => {
      let score = 0, hasAnalysis = false, reasons = [];
      const gainPct = (s.price - s.cost) / s.cost * 100;
      const mode = (typeof APP.getStockMode === 'function') ? APP.getStockMode(s.code) : 'long';

      // ★ 用此股票自己的快取，不是 lastInd
      const cached = ANALYSIS._cache[s.code];
      const cachedInd = cached?.ind || null;
      if (cachedInd) {
        const ind = cachedInd;
        score = ANALYSIS._calcScore(ind);
        hasAnalysis = true;
        if (ind.rsi < 35) reasons.push(`RSI ${ind.rsi}超賣`);
        if (ind.rsi > 68) reasons.push(`RSI ${ind.rsi}超買`);
        if (ind.macdGolden) reasons.push('MACD黃金交叉');
        if (ind.macdDead)   reasons.push('MACD死亡交叉');
        if (ind.kdGolden)   reasons.push('KD黃金交叉');
        if (ind.kdDead)     reasons.push('KD死亡交叉');
        if (ind.maBull)     reasons.push('均線多頭排列');
        if (!ind.maBull)    reasons.push('均線空頭排列');
      } else {
        if (gainPct <= -8)  { score = -3; reasons.push(`虧損${gainPct.toFixed(1)}%嚴重`); }
        else if (gainPct <= -3) { score = -1; reasons.push(`虧損${gainPct.toFixed(1)}%`); }
        else if (gainPct >= 25) { score = -1; reasons.push(`獲利${gainPct.toFixed(1)}%已高`); }
        else if (gainPct >= 15) { score = 0.5; reasons.push(`獲利${gainPct.toFixed(1)}%`); }
        else                    { score = 1;   reasons.push('損益正常範圍'); }
      }

      // ★ 修正門檻不一致的問題：先用「跟個股訊號徽章完全同一套標準」（SIGNAL.fromScore）
      // 判斷這支股票現在算不算「該買」，這樣資金分配頁跟個股頁的訊號徽章才不會互相矛盾
      // （之前是各自訂門檻，同一支股票可能兩邊顯示不一樣的建議）。
      const supportBreak = cachedInd ? cachedInd.last.c < (cachedInd.support || 0) * 0.98 : false;
      const sigLevel = SIGNAL.fromScore(score, gainPct, supportBreak, mode);
      const sigTier = sigLevel.tier;

      // VIX 調整
      const vixAdj = VIX.score || 0;
      if (vixAdj > 0) reasons.push(`VIX${VIX.label}利多`);
      if (vixAdj < 0) reasons.push(`VIX${VIX.label}偏空`);
      score += vixAdj * 0.5;

      // 持股狀況調整
      if (gainPct <= -8)   { score -= 0.5; }
      if (gainPct >= 25)   { score -= 0.3; reasons.push('建議部分了結'); }

      // ★ 加碼建議跟這支股票的歷史預測準確度掛鉤：預測方向常猜錯的股票，
      // 就算現在訊號分數高，也該打折扣，不要押太大部位；反之準確度高的可以加重一點。
      // 複用 PredictTrack.getAdjustment() 現成的邏輯（本來就是拿來修正預測線信心強度的，
      // 直接借來用在部位大小上，同一份資料、同一套判斷標準，不用另外設計）。
      // ⚠️ 樣本不足（<5筆已驗證記錄）時，getAdjustment 本身就會回傳中性值(slopeMul=1)，
      // 不會因為資料不夠就亂調整，這是安全的預設行為。
      const predAdj = (typeof PredictTrack !== 'undefined') ? PredictTrack.getAdjustment(s.code) : { slopeMul: 1, sampleCount: 0 };
      const confidenceMul = predAdj.slopeMul;
      if (predAdj.sampleCount >= 5) {
        if (confidenceMul < 0.8) reasons.push(`此股預測歷史準確度較低(${predAdj.sampleCount}筆)，已縮減建議部位`);
        else if (confidenceMul > 1.05) reasons.push(`此股預測歷史準確度高(${predAdj.sampleCount}筆)，適度加重權重`);
      }
      // ★ 這裡的加權只影響「買多少、賣多少」，不影響「算不算該買該賣」——
      // 算不算的判斷交給上面已經算好的 sigTier，維持跟個股訊號徽章一致
      score *= confidenceMul;

      return { ...s, score, sigTier, gainPct, hasAnalysis, reasons, confidenceMul, predSampleCount: predAdj.sampleCount };
    });

    const el = document.getElementById('portfolio-alloc-result');
    if (!el) return;

    // ★ 修正：改用 sigTier（跟個股訊號徽章同一套標準）決定分類，不再用另外訂的 score>1.5 門檻，
    // 疊加過準確度/損益調整的 score 只用來排序、決定金額分配比例，不影響分類本身
    const toBuy    = scored.filter(s => s.sigTier >= 4).sort((a,b) => b.score - a.score);
    const toWatch  = scored.filter(s => s.sigTier === 3);
    const toReduce = scored.filter(s => s.sigTier <= 2);
    const totalScore = toBuy.reduce((a, s) => a + Math.max(0.1, s.score), 0);

    let html = '';

    // VIX 警示列
    if (VIX.label) {
      const vixColor = VIX.score > 0 ? 'var(--green-l)' : VIX.score < 0 ? 'var(--red)' : 'var(--amber)';
      html += `<div class="alloc-vix-tip">
        <span style="color:${vixColor};font-weight:600">${VIX.label} ${VIX.level}%</span>
        <span style="color:var(--text-2)"> — ${VIX.score > 0 ? '恐慌期，逆向佈局機會' : VIX.score < 0 ? '市場過熱，謹慎追高' : '市場平穩，技術訊號較可靠'}</span>
      </div>`;
    }

    if (toBuy.length === 0) {
      html += `<div class="alloc-empty">目前無明確買進訊號<br><small>建議保留現金觀察，等待更好的進場時機</small></div>`;
    } else {
      html += `<div class="alloc-decision-header">💰 預算 ${this._fmtMoney(totalBudget)} → 分配建議</div>`;
      toBuy.forEach(s => {
        const ratio = Math.max(0.1, s.score) / totalScore;
        const budget = totalBudget * ratio;
        const shares = Math.max(0, Math.floor(budget / s.price));
        const cost = shares * s.price;
        const fee = calcFee(cost);
        const sharesDisp = shares >= 1000 ? `${(shares/1000).toFixed(1)}張` : `${shares}股`;
        const costDisp = this._fmtMoney(cost);
        const isBig = s.score >= 3;
        const action = isBig ? '積極買入' : '適量買入';
        const batchNote = isBig
          ? '建議分 <strong>2 批</strong> 進場（今 50%，低點加碼 50%）'
          : '建議 <strong>單次</strong> 進場';

        html += `<div class="alloc-decision-card buy">
          <div class="adc-header">
            <span class="adc-action buy">✅ ${action}</span>
            <span class="adc-code">${s.code} ${s.name}</span>
            <span class="adc-price">現價 $${s.price}</span>
            <span class="adc-gain ${s.gainPct>=0?'up-color':'dn-color'}">${s.gainPct>=0?'+':''}${s.gainPct.toFixed(1)}%</span>
          </div>
          <div class="adc-order">
            <div class="adc-order-main">買 <strong>${sharesDisp}</strong>，約 <strong>${costDisp}</strong>（含手續費 $${fee}）</div>
            <div class="adc-batch">${batchNote}</div>
          </div>
          <div class="adc-reasons">
            ${s.reasons.map(r => `<span class="adc-reason-tag">${r}</span>`).join('')}
            ${!s.hasAnalysis ? '<span class="adc-reason-tag warn">需技術分析</span>' : ''}
          </div>
        </div>`;
      });
    }

    if (toWatch.length > 0) {
      html += `<div class="alloc-section-title">⚪ 持有觀望</div>`;
      html += toWatch.map(s => `
        <div class="alloc-decision-card watch">
          <div class="adc-header">
            <span class="adc-action watch">⚪ 觀望</span>
            <span class="adc-code">${s.code} ${s.name}</span>
            <span class="adc-gain ${s.gainPct>=0?'up-color':'dn-color'}">${s.gainPct>=0?'+':''}${s.gainPct.toFixed(1)}%</span>
          </div>
          <div class="adc-reasons">${s.reasons.map(r => `<span class="adc-reason-tag">${r}</span>`).join('')}</div>
        </div>`).join('');
    }

    if (toReduce.length > 0) {
      html += `<div class="alloc-section-title">🟠 建議減碼</div>`;
      html += toReduce.map(s => {
        const sig = SIGNAL.quickEstimate(s);
        return `<div class="alloc-decision-card sell">
          <div class="adc-header">
            <span class="adc-action sell">${sig.short}</span>
            <span class="adc-code">${s.code} ${s.name}</span>
            <span class="adc-gain ${s.gainPct>=0?'up-color':'dn-color'}">${s.gainPct>=0?'+':''}${s.gainPct.toFixed(1)}%</span>
          </div>
          <div class="adc-reasons">${s.reasons.map(r => `<span class="adc-reason-tag warn">${r}</span>`).join('')}</div>
        </div>`;
      }).join('');
    }

    const usedBudget = toBuy.reduce((a, s) => {
      const ratio = Math.max(0.1, s.score) / (totalScore || 1);
      return a + Math.max(0, Math.floor((totalBudget * ratio) / s.price)) * s.price;
    }, 0);
    html += `<div class="alloc-footer">實際使用 ${this._fmtMoney(usedBudget)}，剩餘現金 <strong>${this._fmtMoney(totalBudget - usedBudget)}</strong></div>`;
    el.innerHTML = html;
  },

  _fmtMoney(n) {
    const abs = Math.abs(n);
    if (abs >= 1e6) return (n/1e4).toFixed(1)+'萬';
    if (abs >= 1e4) return (n/1e4).toFixed(2)+'萬';
    return n.toFixed(0)+'元';
  },
};

// ── PIE CHART ─────────────────────────────────────────
const PIE = {
  instance: null,
  miniInstance: null,

  render() {
    this._renderMain();
    this._renderMini();
  },

  _getData() {
    const stocks = APP.portfolio.filter(s => s.price && s.price > 0);
    if (!stocks.length) return null;
    const data = stocks.map(s => s.price * s.shares);
    const total = data.reduce((a, b) => a + b, 0);
    const colors = ['#E24B4A','#1D9E75','#378ADD','#EF9F27','#D4537E','#5DCAA5','#F09595','#9FE1CB','#FAC775','#B5D4F4','#A78BFA','#FB923C'];
    return { stocks, data, total, colors };
  },

  _renderMain() {
    const canvas = document.getElementById('pieChart');
    if (!canvas || !APP.portfolio.length) return;
    const d = this._getData();
    if (!d) return;
    const { stocks, data, total, colors } = d;
    const isDark = true; // 淺色模式已移除，固定深色
    const legendColor = isDark ? 'rgba(230,237,243,0.85)' : 'rgba(36,41,47,0.85)';
    if (this.instance) { this.instance.destroy(); this.instance = null; }
    this.instance = new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: stocks.map(s => `${s.code} ${s.name}`),
        datasets: [{ data, backgroundColor: colors.slice(0, stocks.length), borderWidth: 2, borderColor: 'var(--bg-1)' }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: '55%',
        layout: { padding: { right: 20 } },
        plugins: {
          legend: {
            position: 'right',
            labels: {
              color: getComputedStyle(document.body).getPropertyValue('--text-1').trim() || '#e6edf3',
              font: { size: 12 }, padding: 12, boxWidth: 12,
              generateLabels: (chart) => {
                const c = getComputedStyle(document.body).getPropertyValue('--text-1').trim() || '#e6edf3';
                return stocks.map((s, i) => ({
                  text: `${s.code}  ${(data[i]/total*100).toFixed(1)}%`,
                  fillStyle: colors[i % colors.length],
                  strokeStyle: colors[i % colors.length],
                  fontColor: c,
                  hidden: false, index: i,
                }));
              },
            },
          },
          tooltip: { callbacks: { label: ctx => {
            const val = ctx.raw;
            const valDisp = val >= 10000 ? `${(val/10000).toFixed(1)}萬` : `${val.toFixed(0)}元`;
            return ` ${ctx.label}：${valDisp} (${(val/total*100).toFixed(1)}%)`;
          }}},
        },
        onClick: (e, els) => {
          if (!els.length) return;
          const s = stocks[els[0].index];
          if (s) APP.selectStock(s.code, APP.portfolio.indexOf(s), 'portfolio');
        },
      },
    });
  },

  // 迷你版：顯示在 sidebar 投資組合下方
  _renderMini() {
    const canvas = document.getElementById('pieChartMini');
    if (!canvas || !APP.portfolio.length) return;
    const d = this._getData();
    if (!d) return;
    const { stocks, data, total, colors } = d;
    if (this.miniInstance) { this.miniInstance.destroy(); this.miniInstance = null; }
    this.miniInstance = new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: stocks.map(s => `${s.code} ${s.name}`),
        datasets: [{ data, backgroundColor: colors.slice(0, stocks.length), borderWidth: 1.5, borderColor: 'var(--bg-1)' }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: '50%',
        plugins: {
          legend: {
            position: 'right',
            labels: {
              // 每次 render 動態取顏色，解決深色/淺色模式問題
              color: getComputedStyle(document.body).getPropertyValue('--text-1').trim() || '#e6edf3',
              font: { size: 10 }, padding: 6, boxWidth: 8,
              generateLabels: (chart) => {
                const c = getComputedStyle(document.body).getPropertyValue('--text-1').trim() || '#e6edf3';
                return stocks.map((s, i) => ({
                  text: `${s.code} ${(data[i]/total*100).toFixed(0)}%`,
                  fillStyle: colors[i % colors.length],
                  strokeStyle: colors[i % colors.length],
                  fontColor: c,
                  hidden: false, index: i,
                }));
              },
            },
          },
          tooltip: { callbacks: { label: ctx => {
            const val = ctx.raw;
            const valDisp = val >= 10000 ? `${(val/10000).toFixed(1)}萬` : `${val.toFixed(0)}元`;
            return ` ${(val/total*100).toFixed(1)}%  ${valDisp}`;
          }}},
        },
        onClick: (e, els) => {
          if (!els.length) return;
          const s = stocks[els[0].index];
          if (s) APP.selectStock(s.code, APP.portfolio.indexOf(s), 'portfolio');
        },
      },
    });
  },
};

// ── SYNC module（跨裝置雲端同步 - 全自動）─────────────
const SYNC = {
  API_BASE: 'https://api.jsonbin.io/v3',
  _timer: null,
  _dirty: false,
  _initialized: false,  // ★ 開啟時不允許上傳，直到 init 完成 10 秒後

  getConfig() {
    return {
      apiKey: APP.settings.jsonbinKey || '',
      binId:  APP.settings.jsonbinBin || '',
    };
  },

  // 標記資料已變更，3秒後自動上傳（debounce）
  markDirty() {
    if (!this._initialized) return; // ★ init 完成前不允許排程上傳
    this._dirty = true;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._autoUpload(), 3000);
  },

  async _autoUpload() {
    const { apiKey } = this.getConfig();
    if (!apiKey || !this._dirty) return;
    // ★ 保護：若 portfolio 是空的但有交易記錄，疑似資料遺失，不上傳避免覆蓋雲端有效資料
    if (APP.portfolio.length === 0 && TRADES.get().length > 0) {
      console.warn('[SYNC] 上傳取消：portfolio 為空但有交易記錄，疑似資料遺失');
      this._dirty = false;
      return;
    }
    this._dirty = false;
    const ok = await this.upload(true); // silent = true
    if (ok) this._updateStatus('已同步 ' + new Date().toLocaleTimeString('zh-TW', {hour:'2-digit',minute:'2-digit'}));
  },

  _pack() {
    return {
      portfolio:   APP._twPortfolio,
      watchlist:   APP._twWatchlist,
      usPortfolio: APP._usPortfolio,
      usWatchlist:  APP._usWatchlist,
      trades: TRADES.get(),
      goals: GOALS.get(),
      history: JSON.parse(localStorage.getItem('twsa-value-history') || '[]'),
      syncedAt: new Date().toISOString(),
    };
  },

  _unpack(data) {
    // ★ 修正：直接寫入 _twPortfolio/_usPortfolio，不透過 setter（避免市場判斷干擾）
    if (data.portfolio) {
      APP._twPortfolio = data.portfolio;
      localStorage.setItem('twsa-portfolio', JSON.stringify(data.portfolio));
    }
    if (data.watchlist) {
      APP._twWatchlist = data.watchlist;
      localStorage.setItem('twsa-watchlist', JSON.stringify(data.watchlist));
    }
    if (data.usPortfolio) {
      APP._usPortfolio = data.usPortfolio;
      localStorage.setItem('ussa-portfolio', JSON.stringify(data.usPortfolio));
    }
    if (data.usWatchlist) {
      APP._usWatchlist = data.usWatchlist;
      localStorage.setItem('ussa-watchlist', JSON.stringify(data.usWatchlist));
    }
    if (data.trades) localStorage.setItem('twsa-trades', JSON.stringify(data.trades));
    if (data.goals) localStorage.setItem('twsa-goals', JSON.stringify(data.goals));
    if (data.history) localStorage.setItem('twsa-value-history', JSON.stringify(data.history));
    this._dirty = false;
    clearTimeout(this._timer);
  },

  async upload(silent = false) {
    const { apiKey, binId } = this.getConfig();
    if (!apiKey) {
      if (!silent) showToast('請先在設定中填入 JSONBin API Key');
      return false;
    }
    const data = this._pack();
    try {
      let res;
      if (binId) {
        res = await fetch(`${this.API_BASE}/b/${binId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Master-Key': apiKey },
          body: JSON.stringify(data),
        });
      } else {
        res = await fetch(`${this.API_BASE}/b`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Master-Key': apiKey, 'X-Bin-Name': 'twsa-data', 'X-Bin-Private': 'true' },
          body: JSON.stringify(data),
        });
        if (res.ok) {
          const json = await res.json();
          const newId = json.metadata?.id;
          if (newId) {
            APP.settings.jsonbinBin = newId;
            localStorage.setItem('twsa-settings', JSON.stringify(APP.settings));
            const el = document.getElementById('jsonbin-bin');
            if (el) el.value = newId;
            if (!silent) showToast(`✅ 已建立雲端備份 (Bin ID: ${newId})`);
          }
        }
        return res.ok;
      }
      if (!silent && res.ok) showToast('✅ 已同步到雲端');
      return res.ok;
    } catch(e) {
      if (!silent) showToast(`同步失敗：${e.message}`);
      return false;
    }
  },

  // 智能連接：只需 API Key，自動找到 Bin ID
  async smartConnect(apiKey) {
    if (!apiKey) return false;
    try {
      // 搜尋已有的 bins
      const res = await fetch(`${this.API_BASE}/b?sortOrder=desc`, {
        headers: { 'X-Master-Key': apiKey },
      });
      if (!res.ok) { showToast(`API Key 無效（HTTP ${res.status}）`); return false; }
      const json = await res.json();
      const bins = json;
      // 找名為 twsa-data 的 bin
      const found = Array.isArray(bins) ? bins.find(b => b.snippetMeta?.name === 'twsa-data') : null;
      if (found) {
        APP.settings.jsonbinBin = found.id;
        APP.settings.jsonbinKey = apiKey;
        localStorage.setItem('twsa-settings', JSON.stringify(APP.settings));
        const el = document.getElementById('jsonbin-bin');
        if (el) el.value = found.id;
        showToast(`✅ 已自動找到同步資料，Bin ID: ${found.id}`);
        return true;
      } else {
        showToast('未找到現有資料，請先在電腦端上傳一次');
        return false;
      }
    } catch(e) {
      showToast(`連線失敗：${e.message}`);
      return false;
    }
  },

  // 自動下載：開啟時如果雲端比本機新則自動套用
  // autoDownloadOnStart 已移除：開啟時不自動下載，避免卡住畫面
  // 改用「強制下載」按鈕手動同步，或「自動搜尋資料」按鈕
  autoDownloadOnStart() {
    // 移除自動下載，改為靜默檢查是否有未上傳資料
    setTimeout(() => {
      const { apiKey } = this.getConfig();
      if (apiKey && this._dirty) this._autoUpload();
    }, 5000); // 5秒後再檢查，不影響開啟速度
  },

  async manualDownload() {
    const { apiKey, binId } = this.getConfig();
    if (!apiKey || !binId) { showToast('請先設定 API Key 和 Bin ID'); return; }
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(`${this.API_BASE}/b/${binId}/latest`, {
        headers: { 'X-Master-Key': apiKey },
        signal: ctrl.signal,
      });
      if (!res.ok) { showToast(`下載失敗：HTTP ${res.status}`); return; }
      const json = await res.json();
      const data = json.record;
      if (data?.portfolio) {
        this._unpack(data);
        APP.renderAll(); TRADES.render(); GOALS.updateDashboard();
        showToast(`✅ 已從雲端下載資料（${new Date(data.syncedAt).toLocaleString('zh-TW')}）`);
      }
    } catch(e) { showToast(`下載失敗：${e.message}`); }
  },

  // 設定視窗的按鈕：先存設定、保持視窗開啟，狀態列即時顯示結果
  async uiUpload() {
    saveSettings(true);
    if (!document.getElementById('jsonbin-key')?.value.trim()) { showToast('請先填入 API Key'); return; }
    await this.upload();
    this.updateStatus();
  },
  async uiDownload() {
    saveSettings(true);
    const key = document.getElementById('jsonbin-key')?.value.trim();
    if (!key) { showToast('請先填入 API Key'); return; }
    if (!document.getElementById('jsonbin-bin')?.value.trim()) { if (!(await this.smartConnect(key))) return; }
    await this.manualDownload();
    this.updateStatus();
  },

  _updateStatus(msg) {
    const el = document.getElementById('sync-status');
    if (el) { el.textContent = msg; el.style.color = 'var(--green-l)'; }
  },

  updateStatus() {
    const el = document.getElementById('sync-status');
    if (!el) return;
    const { apiKey, binId } = this.getConfig();
    if (apiKey && binId) {
      el.textContent = `✅ 自動同步中 (Bin: ...${binId.slice(-6)})`;
      el.style.color = 'var(--green-l)';
    } else if (apiKey) {
      el.textContent = '⚠️ 有 Key，首次上傳後自動建立 Bin';
      el.style.color = 'var(--amber)';
    } else {
      el.textContent = '未設定（設定 API Key 後自動同步）';
      el.style.color = 'var(--text-3)';
    }
  },
};


// ── 台股細分產業分類表（比 RECOMMEND.CANDIDATES 更細，專供產業集中度分析用）──
// 涵蓋常見台股，會持續視需要擴充；找不到的股票歸類「其他」
const SECTOR_MAP = {
  // 半導體上游（設計/製造）
  '2330':'晶圓代工', '2303':'晶圓代工', '5347':'晶圓代工', '3711':'封測',
  '2454':'IC設計', '3034':'IC設計', '2379':'IC設計', '6415':'IC設計', '3443':'IC設計', '2449':'封測', '8299':'IC設計',
  '2408':'記憶體', '3529':'記憶體', '2337':'記憶體',
  '2481':'功率半導體', '2436':'功率半導體', '8028':'功率半導體',
  // 被動元件
  '2327':'被動元件', '2492':'被動元件', '2375':'被動元件', '3027':'被動元件', '2493':'被動元件',
  // PCB/載板
  '2313':'PCB', '3037':'PCB', '2383':'PCB', '6274':'PCB',
  // 連接器/電源
  '6278':'連接器', '2308':'電源供應/電子零組件', '2404':'連接器',
  // 面板/光電
  '2409':'面板', '3481':'面板', '2354':'光電',
  // 網通/通信設備
  '2345':'網通設備', '3596':'網通設備',
  // AI伺服器/組裝
  '2382':'AI伺服器', '2317':'AI伺服器', '6669':'AI伺服器', '2356':'AI伺服器',
  // 金融
  '2882':'金融保險', '2881':'金融保險', '2891':'金融保險', '2886':'金融保險', '2884':'金融保險', '2891':'金融保險',
  // 電信
  '2412':'電信', '3045':'電信', '4904':'電信',
  // ETF
  '0050':'ETF', '0056':'ETF', '00878':'ETF', '006208':'ETF', '00919':'ETF', '00929':'ETF',
  // 傳產/其他
  '1301':'塑化', '1303':'塑化', '2002':'鋼鐵', '1216':'食品',
  // 美股
  'NVDA':'半導體(美股)', 'AMD':'半導體(美股)', 'ASML':'半導體(美股)', 'TSM':'半導體(美股)',
  'AAPL':'科技(美股)', 'MSFT':'科技(美股)', 'GOOGL':'科技(美股)', 'META':'科技(美股)', 'AMZN':'電商雲端(美股)',
  'TSLA':'電動車(美股)', 'SPY':'ETF(美股)', 'QQQ':'ETF(美股)',
};

function getStockSector(code) {
  if (SECTOR_MAP[code]) return SECTOR_MAP[code];
  const fromCandidates = RECOMMEND?.CANDIDATES?.find(c => c.code === code)?.sector;
  return fromCandidates || '其他';
}

// ── 共用的產業佔比計算（單一真實來源）─────────────────
// 之前這個邏輯在側邊欄集中度警示、績效頁圖表、選股篩選器分散度評分，三個地方
// 各自獨立重複實作，數字目前雖然一致，但改一個地方容易忘記改另外兩個，
// 是潛在的矛盾風險。統一成這個函式，三個地方都改成呼叫這裡。
// market: 'TW' | 'US' | 'ALL'（預設ALL，混合台美股一起算；個別頁面需要哪種自己指定）
function calcSectorWeights(market = 'ALL') {
  const portfolio = market === 'TW' ? APP._twPortfolio
    : market === 'US' ? APP._usPortfolio
    : APP.portfolio;
  const totalVal = portfolio.reduce((sum, s) => sum + (s.price ?? s.cost) * s.shares, 0);
  if (!totalVal) return {};
  const weights = {};
  portfolio.forEach(s => {
    const sector = getStockSector(s.code);
    const val = (s.price ?? s.cost) * s.shares;
    weights[sector] = (weights[sector] || 0) + val / totalVal;
  });
  return weights;
}

// ── Screener module（全市場選股篩選器）─────────────────
// 掃描全部上市股票（不侷限於RECOMMEND.CANDIDATES這份手寫清單），
// 用當日快照資料（價格變動、本益比、殖利率、三大法人買賣超）做多條件篩選。
// ⚠️ 限制：只能用「當日快照」數據篩選，抓不到每支股票的歷史K線技術指標
// （1000+支股票逐一抓歷史資料量太大），所以RSI/均線交叉這類技術面條件做不到，
// 只能篩「今天的價格變動、估值、法人動向」這幾種批次資料涵蓋的條件。
const Screener = {
  _lastResults: [],

  // ── 評分邏輯（不用使用者設條件，程式自己判斷）─────────
  // 用三大法人買超強度、估值合理性、殖利率組成綜合分數，透明列出每項怎麼算的。
  // ⚠️ 這是用批次快照資料算的簡化評分，不是嚴謹的量化模型，僅供參考起點，不是投資建議。
  _scoreStock(code, s, pe, flow, sectorWeights) {
    // 流動性門檻：成交量太低（<100張/日）直接排除，不好買賣、風險高
    if (s.volume < 100000) return null;

    let score = 0;
    const breakdown = [];

    // 1. 三大法人買超強度（滿分40）：外資+投信合計買超股數，用當日成交量正規化
    const netInst = (flow?.foreign ?? 0) + (flow?.trust ?? 0);
    const instRatio = netInst / (s.volume || 1); // 買超占當日成交量的比例
    // ★ 調整比例：原本 *100 太容易頂到滿分上限，很多股票並列同分沒有區分度，
    // 改成 *60（法人淨買超要接近成交量的2/3才會頂滿），拉開差異
    const instScore = Math.max(0, Math.min(40, instRatio * 60));
    if (instScore > 0) breakdown.push(`法人買超 +${instScore.toFixed(0)}分`);
    score += instScore;

    // 2. 估值合理性（滿分30）：本益比落在5~20之間給滿分，越極端扣越多；虧損股(PE無效)給0分
    let valScore = 0;
    if (pe?.pe != null && pe.pe > 0) {
      if (pe.pe >= 5 && pe.pe <= 20) valScore = 30;
      else if (pe.pe < 5) valScore = 15; // 太低有可能有隱藏風險，給一半
      else valScore = Math.max(0, 30 - (pe.pe - 20) * 1); // 超過20，每高1就扣1分
    }
    if (valScore > 0) breakdown.push(`估值合理 +${valScore.toFixed(0)}分`);
    score += valScore;

    // 3. 殖利率（滿分20）：殖利率越高分數越高，上限8%給滿分
    const yieldScore = pe?.yield != null ? Math.min(20, pe.yield / 8 * 20) : 0;
    if (yieldScore > 0) breakdown.push(`殖利率 +${yieldScore.toFixed(0)}分`);
    score += yieldScore;

    // 4. 今日不要漲太多（避免推薦已經噴出去、追高風險高的）：單日漲幅>7%扣分
    let momentumPenalty = 0;
    if (s.chgPct > 7) { momentumPenalty = Math.min(15, (s.chgPct - 7) * 2); score -= momentumPenalty; breakdown.push(`今日漲幅過大 -${momentumPenalty.toFixed(0)}分`); }

    // 5. 組合層面的分散度（最高±15分）：這支股票的產業，你現在的持股裡佔比越高，
    // 加入後只會讓你更集中、不是分散風險，就算技術面分數再高也要打折扣；
    // 反之如果是你完全沒碰過的產業，加分鼓勵分散配置。
    // ⚠️ 這只反映「跟你現有持股的重疊程度」，不是這支股票本身好壞的判斷。
    let diversifyScore = 0;
    if (sectorWeights) {
      const sector = (typeof getStockSector === 'function') ? getStockSector(code) : '其他';
      const currentWeight = sectorWeights[sector] || 0; // 0~1之間
      if (currentWeight >= 0.35) { diversifyScore = -15; breakdown.push(`你已重壓${sector}(${(currentWeight*100).toFixed(0)}%) -15分`); }
      else if (currentWeight >= 0.20) { diversifyScore = -8; breakdown.push(`${sector}佔比偏高(${(currentWeight*100).toFixed(0)}%) -8分`); }
      else if (currentWeight === 0) { diversifyScore = 12; breakdown.push(`分散到新產業(${sector}) +12分`); }
      else if (currentWeight < 0.08) { diversifyScore = 6; breakdown.push(`${sector}佔比較低 +6分`); }
      score += diversifyScore;
    }

    return { score: Math.round(score), breakdown, netInst, parts: { inst: instScore, val: valScore, yld: yieldScore, div: Math.max(0, diversifyScore), pen: momentumPenalty + Math.max(0, -diversifyScore) } };
  },

  async autoRecommend() {
    const [snapshot, peData, inst] = await Promise.all([
      DATA.fetchMarketSnapshot(),
      DATA.fetchPERatios(),
      DATA.fetchInstitutional(),
    ]);
    const heldCodes = new Set(APP._twPortfolio.map(s => s.code));
    const sectorWeights = calcSectorWeights('TW'); // Screener目前只掃台股，分散度也只看台股部位

    const results = [];
    for (const code of Object.keys(snapshot)) {
      if (heldCodes.has(code)) continue; // 已經持有的不用再推薦
      const s = snapshot[code];
      const pe = peData[code];
      const flow = inst?.byCode?.[code];
      const scored = this._scoreStock(code, s, pe, flow, sectorWeights);
      if (!scored || scored.score <= 0) continue;
      results.push({
        code, name: s.name, close: s.close, chgPct: s.chgPct,
        pe: pe?.pe ?? null, yield: pe?.yield ?? null,
        foreignFlow: flow?.foreign ?? null, trustFlow: flow?.trust ?? null,
        sector: (typeof getStockSector === 'function') ? getStockSector(code) : '其他',
        score: scored.score, breakdown: scored.breakdown, netInst: scored.netInst, parts: scored.parts,
      });
    }
    results.sort((a, b) => b.score - a.score || (b.netInst ?? 0) - (a.netInst ?? 0));
    this._lastResults = results;
    return results;
  },

  async run(filters) {
    const [snapshot, peData, inst] = await Promise.all([
      DATA.fetchMarketSnapshot(),
      DATA.fetchPERatios(),
      DATA.fetchInstitutional(),
    ]);

    const codes = Object.keys(snapshot);
    const results = [];
    for (const code of codes) {
      const s = snapshot[code];
      const pe = peData[code];
      const flow = inst?.byCode?.[code];

      if (filters.minPrice != null && s.close < filters.minPrice) continue;
      if (filters.maxPrice != null && s.close > filters.maxPrice) continue;
      if (filters.minChgPct != null && s.chgPct < filters.minChgPct) continue;
      if (filters.maxChgPct != null && s.chgPct > filters.maxChgPct) continue;
      if (filters.maxPE != null && (!pe?.pe || pe.pe > filters.maxPE)) continue;
      if (filters.minPE != null && (!pe?.pe || pe.pe < filters.minPE)) continue;
      if (filters.minYield != null && (!pe?.yield || pe.yield < filters.minYield)) continue;
      if (filters.foreignBuying && (!flow || flow.foreign <= 0)) continue;
      if (filters.trustBuying && (!flow || flow.trust <= 0)) continue;
      if (filters.minVolume != null && s.volume < filters.minVolume * 1000) continue; // 輸入單位是「張」

      results.push({
        code, name: s.name, close: s.close, chgPct: s.chgPct,
        pe: pe?.pe ?? null, yield: pe?.yield ?? null,
        foreignFlow: flow?.foreign ?? null, trustFlow: flow?.trust ?? null,
        sector: (typeof getStockSector === 'function') ? getStockSector(code) : '其他',
      });
    }

    // 排序：預設依三大法人合計買超由高到低
    results.sort((a, b) => (b.foreignFlow ?? 0) + (b.trustFlow ?? 0) - ((a.foreignFlow ?? 0) + (a.trustFlow ?? 0)));
    this._lastResults = results;
    return results;
  },

  _instOnly: false,
  _setInst(on) {
    this._instOnly = !!on;
    document.getElementById('scr-inst-buy')?.setAttribute('aria-pressed', String(this._instOnly));
    document.getElementById('scr-inst-any')?.setAttribute('aria-pressed', String(!this._instOnly));
  },

  openPage() {
    const el = document.getElementById('screener-results');
    if (el && !el.innerHTML.trim()) el.innerHTML = '<div class="empty-state">按左側「自動推薦」讓系統評分，或設定條件後「依條件篩選」</div>';
  },

  // 評分印章的玫瑰線（與總覽的花紋同一套 epitrochoid）
  _sealPath() {
    if (this._seal) return this._seal;
    const n = 16, R = 70, r = R / n, d = r * 2.4, sc = 29 / (R + r + d); let p = '';
    for (let i = 0; i <= 480; i++) {
      const t = i / 480 * Math.PI * 2;
      const x = (R + r) * Math.cos(t) - d * Math.cos((R + r) / r * t), y = (R + r) * Math.sin(t) - d * Math.sin((R + r) / r * t);
      p += (i ? 'L' : 'M') + (x * sc).toFixed(1) + ' ' + (y * sc).toFixed(1);
    }
    return (this._seal = p);
  },

  _rowsHTML(list, withScore) {
    const lots = n => n == null ? '—' : `${n >= 0 ? '+' : '−'}${Math.abs(Math.round(n / 1000)).toLocaleString('en-US')} 張`;
    const recommendCodes = new Set((typeof RECOMMEND !== 'undefined' ? RECOMMEND.CANDIDATES : []).map(c => c.code));
    const head = `<div class="sp-row sp-th"><span>${withScore ? '評分' : ''}</span><span>名稱</span><span class="sp-r">現價</span><span class="sp-r">本益比</span><span class="sp-r">殖利率</span><span class="sp-r">外資</span><span>${withScore ? '評分組成' : ''}</span></div>`;
    const rows = list.map(r => {
      const up = r.chgPct >= 0, pt = r.parts;
      const w = v => `${Math.max(0, Math.min(100, Math.round(v)))}%`;
      const seal = withScore ? `<div class="sp-seal"><svg width="60" height="60" viewBox="-30 -30 60 60" aria-hidden="true"><path d="${this._sealPath()}" fill="none" stroke="#C9A55C" stroke-width="0.5" opacity="0.8"/><circle r="17" fill="#000" stroke="#C9A55C" stroke-width="0.8"/></svg><b>${r.score}</b></div>` : '<span></span>';
      const bar = withScore && pt ? `<div><div class="sp-bar"><i class="b1" style="width:${w(pt.inst)}"></i><i class="b2" style="width:${w(pt.val)}"></i><i class="b3" style="width:${w(pt.yld)}"></i><i class="b4" style="width:${w(pt.div)}"></i></div><div class="sp-parts num">法人 ${Math.round(pt.inst)}　估值 ${Math.round(pt.val)}　殖利率 ${Math.round(pt.yld)}　分散 ${Math.round(pt.div)}${pt.pen ? `　扣 ${Math.round(pt.pen)}` : ''}</div></div>` : '<span></span>';
      return `<div class="sp-row sp-hit" onclick="Screener.viewStock('${r.code}')">${seal}
        <div><div class="sp-name">${r.name}${recommendCodes.has(r.code) ? '<span class="sp-badge" title="也在長期核心觀察清單裡">核心清單</span>' : ''}</div><div class="num sp-sub">${r.code}　${r.sector}</div></div>
        <div class="sp-r"><div class="num">${r.close}</div><div class="num" style="font-size:12px;color:${up ? 'var(--red)' : 'var(--green-l)'}">${up ? '▲' : '▼'} ${Math.abs(r.chgPct).toFixed(2)}%</div></div>
        <div class="num sp-r">${r.pe ?? '—'}</div><div class="num sp-r">${r.yield != null ? r.yield + '%' : '—'}</div>
        <div class="num sp-r" style="color:${(r.foreignFlow ?? 0) >= 0 ? 'var(--red)' : 'var(--green-l)'}">${lots(r.foreignFlow)}</div>${bar}</div>`;
    }).join('');
    return `<div class="sp-scroll">${head}${rows}</div>`;
  },

  async runAutoRecommend() {
    const resultsEl = document.getElementById('screener-results');
    document.getElementById('sp-res').textContent = '推薦結果';
    resultsEl.innerHTML = '<div class="empty-state">計算全市場評分中...</div>';
    const results = await this.autoRecommend();
    if (!results.length) { resultsEl.innerHTML = '<div class="empty-state">目前沒有評分>0的推薦標的</div>'; return; }
    resultsEl.innerHTML = `<p class="sp-note">這是「今天當下」的短期戰術訊號（法人買超＋估值＋殖利率＋分散度），用批次快照算的簡化評分，不是嚴謹量化模型；與「長期核心觀察清單」是不同問題。已排除你持有的股票，顯示前 30 檔。</p>${this._rowsHTML(results.slice(0, 30), true)}`;
  },

  async runFromModal() {
    const el = id => document.getElementById(id).value.trim();
    const num = v => v === '' ? null : parseFloat(v);
    const filters = {
      minPrice: num(el('scr-min-price')), maxPrice: num(el('scr-max-price')),
      minChgPct: num(el('scr-min-chg')), maxChgPct: num(el('scr-max-chg')),
      minPE: num(el('scr-min-pe')), maxPE: num(el('scr-max-pe')),
      minYield: num(el('scr-min-yield')),
      foreignBuying: this._instOnly,
      trustBuying: document.getElementById('scr-trust-buying').checked,
      minVolume: num(el('scr-min-volume')),
    };
    const resultsEl = document.getElementById('screener-results');
    document.getElementById('sp-res').textContent = '篩選結果';
    resultsEl.innerHTML = '<div class="empty-state">掃描全市場中...</div>';
    const results = await this.run(filters);
    if (!results.length) { resultsEl.innerHTML = '<div class="empty-state">沒有符合條件的股票，試著放寬篩選條件</div>'; return; }
    resultsEl.innerHTML = `<p class="sp-note">找到 ${results.length} 檔符合條件，顯示前 50 檔（依三大法人買超排序）。</p>${this._rowsHTML(results.slice(0, 50), false)}`;
  },

  viewStock(code) {
    openWatchlistModal();
    setTimeout(() => {
      const codeInput = document.getElementById('w-code');
      if (codeInput) { codeInput.value = code; codeInput.dispatchEvent(new Event('input')); codeInput.focus(); }
    }, 50);
  },
};

// ── Backtest module（投資組合回測沙盒，台美股都支援）────
// ⚠️ 核心原則：完全重複使用 ANALYSIS._calcIndicators / _calcScore / SIGNAL.fromScore，
// 不另外寫一套邏輯——回測的是「現有系統的訊號」，不是另一個模型。
// ⚠️ 訊號在第N天收盤後才算得出來，成交一律用第N+1天開盤價，避免用到當天收盤那個
// 「訊號出現當下不可能拿到」的價格（偷看未來）。
// ⚠️ 樣本內測試限制：這是同一批用來調整訊號門檻的歷史資料，好看的回測結果不能
// 完全排除「湊巧貼合這段歷史」的可能，不是保證對未來同樣有效。
// ⚠️ VIX：無法取得逐日歷史VIX資料，回測中一律當作0（不調整），這跟即時系統會用
// 當下VIX微調不同，是已知的簡化，不是誤差。
// ── HistoricalAnalogUI（歷史相似情境比對的畫面呈現）─────
const HistoricalAnalogUI = {
  async toggle() {
    const body = document.getElementById('analog-body');
    const hint = document.getElementById('analog-toggle-hint');
    const isOpen = body.style.display !== 'none';
    if (isOpen) {
      body.style.display = 'none';
      hint.textContent = '點擊展開';
      return;
    }
    body.style.display = 'block';
    hint.textContent = '計算中...';
    body.innerHTML = '<div class="empty-state">分析歷史相似情境中...</div>';

    const symbol = APP.activeSymbol;
    if (!symbol) { body.innerHTML = '<div class="empty-state">請先選擇股票</div>'; hint.textContent='點擊展開'; return; }

    try {
      const candles = CHART.currentData?.length ? CHART.currentData : await DATA.fetchHistory(symbol, '2y');
      const result = HistoricalAnalog.find(candles);
      hint.textContent = '點擊收合';
      if (result.error) { body.innerHTML = `<div class="empty-state">${result.error}</div>`; return; }
      this._render(body, result);
    } catch(e) {
      body.innerHTML = '<div class="empty-state">計算失敗，稍後重試</div>';
      hint.textContent = '點擊展開';
    }
  },

  _render(body, r) {
    const color = r.avgReturn >= 0 ? '#E24B4A' : '#1D9E75';
    body.innerHTML = `
      <div class="form-note" style="margin-bottom:10px">⚠️ 找歷史上技術面組合（RSI/ADX/區間位置/量比/乖離）跟現在最相似的${r.sampleSize}個時間點，秀出「那之後${HistoricalAnalog.HORIZON_DAYS}個交易日實際發生了什麼」，是真實發生過的數字，不是模型推算的。樣本數少（從${r.totalCandidatesScanned ?? r.totalScanned}個候選日挑出來），歷史相似不代表未來會重演，僅供參考。</div>
      <div class="analog-summary">
        <div class="analog-summary-item"><span class="analog-summary-label">平均報酬</span><span class="analog-summary-num" style="color:${color}">${r.avgReturn>=0?'+':''}${r.avgReturn}%</span></div>
        <div class="analog-summary-item"><span class="analog-summary-label">正報酬比例</span><span class="analog-summary-num">${r.winRate}%</span></div>
        <div class="analog-summary-item"><span class="analog-summary-label">最佳情況</span><span class="analog-summary-num" style="color:#E24B4A">+${r.bestCase}%</span></div>
        <div class="analog-summary-item"><span class="analog-summary-label">最差情況</span><span class="analog-summary-num" style="color:#1D9E75">${r.worstCase}%</span></div>
      </div>
      <div class="analog-list">
        ${r.matches.map(m => `
          <div class="analog-row">
            <span class="analog-date">${m.date}</span>
            <span class="analog-dist" title="相似度距離，越小越像">相似度 ${(100 - Math.min(100, m.dist*100)).toFixed(0)}%</span>
            <span class="analog-pct" style="color:${m.pctChange>=0?'#E24B4A':'#1D9E75'}">${m.pctChange>=0?'+':''}${m.pctChange}%（${HistoricalAnalog.HORIZON_DAYS}日後）</span>
          </div>`).join('')}
      </div>
    `;
  },
};

const Backtest = {
  RANGE_OPTIONS: [
    { label: '近3個月', days: 63 },
    { label: '近6個月', days: 126 },
    { label: '近1年', days: 252 },
  ],
  LOOKBACK_BUFFER: 250, // 往前多抓的緩衝天數，讓MA240等長週期指標在回測起點就有效
  COOLDOWN_DAYS: 7, // ★ 冷卻期：某股票賣出後N個交易日內不能重新買進，減少訊號巴來巴去的頻繁進出

  // 台美股手續費/稅制差異：美股無交易手續費、無證交稅（實際上美股券商可能有其他費用，
  // 但這裡先用最單純的假設，避免引入我們不確定的規則）；台股沿用現有的費率邏輯
  _tradeCost(market, tradeValue, code) {
    if (market === 'US') return { fee: 0, tax: 0 };
    const isETF = /^00\d{2,4}$/.test(code);
    const taxRate = isETF ? 0.001 : 0.003;
    const fee = calcFee(tradeValue);
    const tax = Math.floor(tradeValue * taxRate);
    return { fee, tax };
  },

  async run(rangeDays, mode, market, useCooldown = true) {
    // mode: 'long' | 'short'　market: 'TW' | 'US'
    const portfolio = market === 'US' ? APP._usPortfolio : APP._twPortfolio;
    if (!portfolio || !portfolio.length) return null;

    const perStock = {};
    const skipped = []; // 記錄被排除的股票，之後要清楚告訴使用者
    for (const s of portfolio) {
      try {
        const data = await DATA.fetchHistory(s.code, '2y');
        // ★ 修正關鍵bug：如果抓取失敗，DATA.fetchHistory 會回傳「假資料」（只有60根K線）當保底，
        // 之前的判斷門檻(<60)沒有擋住這個，導致假資料混進來，把 minLen 拖到60，
        // 害整個回測（其他10支股票資料都是好的）被誤判成「資料不足」而失敗。
        // 改成要求至少200根K線（真實2年資料應該有~480+根，60根明顯是假資料的特徵），
        // 不夠的話直接把這支股票排除在這次回測之外，不要讓它拖累其他股票。
        if (!data || data.length < 200) { skipped.push(s.code); continue; }
        perStock[s.code] = { name: s.name, candles: data };
      } catch(e) { skipped.push(s.code); }
    }
    const codes = Object.keys(perStock);
    if (!codes.length) return null;
    if (skipped.length) console.warn(`[Backtest] 資料不足被排除的股票: ${skipped.join(', ')}`);

    const minLen = Math.min(...codes.map(c => perStock[c].candles.length));
    const startIdx = Math.max(this.LOOKBACK_BUFFER, minLen - rangeDays);
    if (startIdx >= minLen - 1) return null;

    const totalCapital = portfolio.reduce((sum, s) => sum + (s.price ?? s.cost) * s.shares, 0) || (market === 'US' ? 100000 : 1000000);
    const perStockBudget = totalCapital / codes.length;
    let cash = totalCapital;
    const positions = {};
    const trades = [];
    const equityCurve = [];
    const pendingOrders = {};
    const lastSellIdx = {}; // 記錄每支股票最近一次賣出是第幾天，供冷卻期判斷用

    codes.forEach(c => { positions[c] = { shares: 0, avgCost: 0 }; });

    for (let i = startIdx; i < minLen; i++) {
      // ★ 修正：整個模擬迴圈完全同步運算，1年份資料(250天×多支股票×2種模式)會
      // 鎖住主執行緒好幾秒甚至更久，瀏覽器會沒有回應。每處理20天就讓出一次主執行緒，
      // 讓畫面不會被鎖死、使用者還能看到「計算中」的提示持續在跳動。
      if ((i - startIdx) % 20 === 0) await new Promise(resolve => setTimeout(resolve, 0));

      const buySignalsToday = [];
      for (const code of codes) {
        const order = pendingOrders[code];
        if (!order) continue;
        const candles = perStock[code].candles;
        if (i >= candles.length) continue;
        const openPrice = candles[i].o;
        if (order === 'buy') {
          buySignalsToday.push({ code, openPrice, tier: pendingOrders[code + '_tier'] ?? 4 });
        } else if (order === 'sell') {
          const pos = positions[code];
          if (pos.shares > 0) {
            const proceeds = pos.shares * openPrice;
            const { fee, tax } = this._tradeCost(market, proceeds, code);
            const net = proceeds - fee - tax;
            cash += net;
            trades.push({ code, name: perStock[code].name, action: 'sell', date: this._fmtDate(candles[i].t), price: openPrice, shares: pos.shares, pnl: net - pos.shares * pos.avgCost });
            positions[code] = { shares: 0, avgCost: 0 };
            lastSellIdx[code] = i; // ★ 記錄賣出當天的索引，冷卻期從這天開始算
          }
        }
        delete pendingOrders[code];
        delete pendingOrders[code + '_tier'];
      }
      buySignalsToday.sort((a, b) => b.tier - a.tier);
      for (const buy of buySignalsToday) {
        const budget = Math.min(perStockBudget, cash);
        if (budget < buy.openPrice * (market === 'US' ? 1 : 10)) continue; // 台股至少湊得起零股/1股才進場的粗略門檻
        const { fee: feeEst } = this._tradeCost(market, budget, buy.code);
        // ★ 台股整張(1000股)為單位、不足1000股用零股概估；美股可買到1股
        let shares;
        if (market === 'US') {
          shares = Math.floor((budget - feeEst) / buy.openPrice);
        } else {
          const lot = Math.floor((budget - feeEst) / buy.openPrice / 1000) * 1000;
          shares = lot > 0 ? lot : Math.floor((budget - feeEst) / buy.openPrice); // 資金不夠買整張就買零股概估
        }
        if (shares <= 0) continue;
        const cost = shares * buy.openPrice;
        const { fee } = this._tradeCost(market, cost, buy.code);
        if (cost + fee > cash) continue;
        cash -= (cost + fee);
        positions[buy.code] = { shares, avgCost: buy.openPrice };
        trades.push({ code: buy.code, name: perStock[buy.code].name, action: 'buy', date: this._fmtDate(perStock[buy.code].candles[i].t), price: buy.openPrice, shares, pnl: null });
      }

      for (const code of codes) {
        const candles = perStock[code].candles;
        if (i >= candles.length) continue;
        const slice = candles.slice(0, i + 1);
        if (slice.length < 30) continue;
        let ind;
        try { ind = ANALYSIS._calcIndicators(slice); } catch(e) { continue; }
        const score = ANALYSIS._calcScore(ind);
        const pos = positions[code];
        const gainPct = pos.shares > 0 ? (ind.last.c - pos.avgCost) / pos.avgCost * 100 : 0;
        const supportBreak = ind.last.c < (ind.support || 0) * 0.98;
        // ★ 修正：明確傳0關掉VIX調整，避免用「現在」的VIX套用在模擬的歷史某一天身上（偷看未來）。
        // VIX.score是全域變數只反映當下，沒有逐日歷史VIX資料可以查，這是已知的簡化，不是誤差。
        const sig = SIGNAL.fromScore(score, gainPct, supportBreak, mode, 0);

        // ★ 冷卻期：剛賣出這支股票沒多久，就算訊號又轉強也先不要馬上買回去，
        // 避免同一支股票短期內反覆進出（先前用「市場狀態修正」測試沒有明顯改善，
        // 改成直接針對「買賣過於頻繁」這個症狀下手）
        const daysSinceSell = lastSellIdx[code] != null ? i - lastSellIdx[code] : Infinity;
        const inCooldown = useCooldown && daysSinceSell < this.COOLDOWN_DAYS;

        if (pos.shares === 0 && sig.tier >= 4 && !inCooldown) {
          pendingOrders[code] = 'buy';
          pendingOrders[code + '_tier'] = sig.tier;
        } else if (pos.shares > 0 && sig.tier <= 2) {
          pendingOrders[code] = 'sell';
        }
      }

      let portValue = cash;
      codes.forEach(code => {
        const pos = positions[code];
        if (pos.shares > 0 && i < perStock[code].candles.length) {
          portValue += pos.shares * perStock[code].candles[i].c;
        }
      });
      equityCurve.push({ date: this._fmtDate(perStock[codes[0]].candles[i].t), value: portValue });
    }

    const buyHoldCurve = [];
    let bhCash = totalCapital;
    const bhShares = {};
    codes.forEach(code => {
      const startPrice = perStock[code].candles[startIdx].o;
      const budget = totalCapital / codes.length;
      const shares = market === 'US' ? Math.floor(budget / startPrice) : Math.floor(budget / startPrice);
      bhShares[code] = shares;
      bhCash -= shares * startPrice;
    });
    for (let i = startIdx; i < minLen; i++) {
      let v = bhCash;
      codes.forEach(code => { if (i < perStock[code].candles.length) v += bhShares[code] * perStock[code].candles[i].c; });
      buyHoldCurve.push({ date: this._fmtDate(perStock[codes[0]].candles[i].t), value: v });
    }

    const finalValue = equityCurve[equityCurve.length-1]?.value ?? totalCapital;
    const totalReturn = (finalValue - totalCapital) / totalCapital * 100;
    const bhFinal = buyHoldCurve[buyHoldCurve.length-1]?.value ?? totalCapital;
    const bhReturn = (bhFinal - totalCapital) / totalCapital * 100;
    const sellTrades = trades.filter(t => t.action === 'sell');
    const winTrades = sellTrades.filter(t => t.pnl > 0);
    const winRate = sellTrades.length ? (winTrades.length / sellTrades.length * 100) : null;
    let peak = totalCapital, maxDrawdown = 0;
    equityCurve.forEach(p => { peak = Math.max(peak, p.value); maxDrawdown = Math.max(maxDrawdown, (peak - p.value) / peak * 100); });

    return {
      mode, market, startDate: equityCurve[0]?.date, endDate: equityCurve[equityCurve.length-1]?.date,
      totalReturn, bhReturn, winRate, tradeCount: sellTrades.length,
      maxDrawdown, equityCurve, buyHoldCurve, trades, totalCapital, finalValue, skipped,
    };
  },

  _fmtDate(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  },

  toggle() {
    const bt = document.getElementById('backtest-content');
    const isShowing = bt.style.display !== 'none';
    if (isShowing) {
      showMainView('detail');
      if (!APP.activeSymbol && APP.portfolio.length) APP.selectStock(APP.portfolio[0].code, 0, 'portfolio');
    } else {
      showMainView('backtest');
      document.getElementById('bt-body').innerHTML = '<div class="empty-state">選擇市場、回測期間後按「開始回測」</div>';
    }
  },

  _setRange(idx) {
    document.querySelectorAll('.bt-range-btn').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.idx === String(idx))));
  },

  async runFromUI() {
    const rangeIdx = parseInt(document.querySelector('.bt-range-btn[aria-pressed="true"]')?.dataset.idx ?? '1');
    const rangeDays = this.RANGE_OPTIONS[rangeIdx].days;
    const market = APP.activeMarket === 'US' ? 'US' : 'TW';
    const useCooldown = document.getElementById('bt-use-cooldown')?.checked ?? true;
    const body = document.getElementById('bt-body');
    body.innerHTML = '<div class="empty-state">回測計算中，需要抓取每支持股的完整歷史資料，請稍候...</div>';

    // ★ 兩個模式依序執行，不要並行——並行時對同一批股票重複抓歷史資料會互相干擾
    const longResult = await this.run(rangeDays, 'long', market, useCooldown);
    const shortResult = await this.run(rangeDays, 'short', market, useCooldown);

    if (!longResult && !shortResult) {
      body.innerHTML = `<div class="empty-state">資料不足，無法回測（可能持股歷史資料不夠長，或目前沒有${market==='US'?'美股':'台股'}持股）</div>`;
      return;
    }
    this._renderResults(longResult, shortResult, market, useCooldown);
  },

  // 權益曲線 → 累積報酬 %（以投入本金為基準）
  _pct(curve, cap) { return curve.map(p => (p.value / cap - 1) * 100); },

  _chartSVG(L, S) {
    const base = L || S;
    const cap = base.totalCapital || 1;
    const bh = this._pct(base.buyHoldCurve, cap);
    const lg = L ? this._pct(L.equityCurve, cap) : null;
    const sh = S ? this._pct(S.equityCurve, cap) : null;
    const N = bh.length, W = 836, top = 12, bot = 236;
    const all = [...bh, ...(lg || []), ...(sh || []), 0];
    let hi = Math.max(...all), lo = Math.min(...all);
    const padv = (hi - lo) * 0.08 || 5; hi += padv; lo -= padv;
    const Y = v => top + (hi - v) / (hi - lo) * (bot - top), X = i => N > 1 ? i / (N - 1) * W : 0;
    const path = a => a.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join('');
    // 長線回撤（水下圖）
    let ddArea = '', ddMin = 0;
    if (lg) {
      let peak = -Infinity;
      const dd = lg.map(v => { const eq = 1 + v / 100; peak = Math.max(peak, eq); return (eq / peak - 1) * 100; });
      ddMin = Math.min(...dd) || -1;
      const ddY = v => 252 + (v / (ddMin || -1)) * 66;
      ddArea = 'M0 252' + dd.map((v, i) => 'L' + X(i).toFixed(1) + ' ' + ddY(v).toFixed(1)).join('') + `L${W} 252Z`;
    }
    let grid = '';
    const step = (hi - lo) > 120 ? 50 : (hi - lo) > 50 ? 20 : 10;
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) grid += `<path d="M0 ${Y(v).toFixed(1)}H${W}" stroke="#1E1E23"/><text x="${W + 6}" y="${(Y(v) + 4).toFixed(1)}" fill="#5A5A62" font-size="10" font-family="IBM Plex Sans">${v}%</text>`;
    const last = a => a[a.length - 1];
    const lbl = (v, c, t) => `<text x="${W + 6}" y="${(Y(v) + 4).toFixed(1)}" fill="${c}" font-size="12" font-family="IBM Plex Sans">${t}</text>`;
    const f = v => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
    return `<svg width="100%" viewBox="0 0 900 330" aria-hidden="true" style="display:block;height:auto">
      <defs><pattern id="bt-dd" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1" height="4" fill="#22C17A" opacity="0.8"/></pattern></defs>
      ${grid}
      <path d="M0 ${Y(0).toFixed(1)}H${W}" stroke="#5A5A62" stroke-dasharray="2 3"/>
      <path d="${path(bh)}" stroke="#ECECEC" stroke-width="1.5" fill="none"/>
      ${lg ? `<path d="${path(lg)}" stroke="#C9A55C" stroke-width="1.8" fill="none"/>` : ''}
      ${sh ? `<path d="${path(sh)}" stroke="#C9A55C" stroke-width="1.4" fill="none" stroke-dasharray="5 3"/>` : ''}
      ${lg ? `<path d="M0 252H${W}" stroke="#26262B"/><path d="${ddArea}" fill="url(#bt-dd)"/><text x="4" y="266" fill="#5A5A62" font-size="10" font-family="IBM Plex Sans">長線回撤</text><text x="${W + 6}" y="326" fill="#22C17A" font-size="11" font-family="IBM Plex Sans">−${Math.abs(ddMin).toFixed(1)}%</text>` : ''}
      <path d="M${W} 0V330" stroke="#3A3A42"/>
      ${lbl(last(bh), '#ECECEC', f(last(bh)))}
      ${lg ? lbl(last(lg), '#C9A55C', f(last(lg))) : ''}
      ${sh ? lbl(last(sh), '#C9A55C', f(last(sh))) : ''}
    </svg>`;
  },

  _renderResults(longResult, shortResult, market, useCooldown) {
    const body = document.getElementById('bt-body');
    const isUS = market === 'US';
    const base = longResult || shortResult;
    const up = v => v >= 0 ? 'var(--red)' : 'var(--green-l)';
    const sg = v => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
    const card = (r, title) => {
      if (!r) return `<section class="bt-panel"><h2 class="serif">${title}</h2><div class="empty-state">資料不足</div></section>`;
      const diff = r.totalReturn - r.bhReturn;
      return `<section class="bt-panel"><h2 class="serif">${title}</h2>
        ${r.skipped?.length ? `<div class="bt-warn">${r.skipped.join('、')} 資料抓取失敗，已排除在這次回測外（沒有用假資料湊數）</div>` : ''}
        <div class="bt-big">
          <div><div class="k">策略報酬</div><div class="v" style="color:${up(r.totalReturn)}">${sg(r.totalReturn)}</div></div>
          <div><div class="k">${diff >= 0 ? '領先' : '落後'}買進持有</div><div class="v" style="color:${up(diff)}">${Math.abs(diff).toFixed(1)} 點</div></div>
        </div>
        <div class="bt-row"><span class="k">完整買賣次數</span><span class="num">${r.tradeCount}</span></div>
        <div class="bt-row"><span class="k">勝率</span><span class="num">${r.winRate != null ? r.winRate.toFixed(0) + '%' : '—（無已平倉交易）'}</span></div>
        <div class="bt-row"><span class="k">最大回撤</span><span class="num" style="color:var(--green-l)">−${r.maxDrawdown.toFixed(1)}%</span></div>
      </section>`;
    };
    body.innerHTML = `
      <section class="bt-panel bt-grid" aria-labelledby="bt-cmp">
        <span class="crop tl"></span><span class="crop br"></span>
        <div class="bt-ph"><h2 id="bt-cmp" class="serif">訊號策略 vs 買進持有</h2><span class="num sub" style="font-size:12px;color:var(--text-3)">${base.startDate} – ${base.endDate}</span></div>
        <div class="bt-leg">
          <span><i style="background:#ECECEC"></i>買進持有</span>
          ${longResult ? '<span><i style="background:#C9A55C"></i>長線訊號</span>' : ''}
          ${shortResult ? '<span><i class="dash"></i>短線訊號</span>' : ''}
          ${longResult ? '<span><i class="hatch"></i>長線回撤</span>' : ''}
        </div>
        ${this._chartSVG(longResult, shortResult)}
      </section>
      <div class="bt-cards">${card(longResult, '長線模式')}${card(shortResult, '短線模式')}</div>
      <p class="bt-note">成交一律用隔天開盤價，${isUS ? '美股假設無手續費與交易稅（簡化）' : '手續費與證交稅已計入'}。${useCooldown ? `已套用 ${Backtest.COOLDOWN_DAYS} 天冷卻期（賣出後短期內不重新買進）。` : '未套用冷卻期（原始訊號邏輯）。'}回測中 VIX 調整固定關閉（沒有逐日歷史 VIX，用現在的值會偷看未來），所以即時系統的訊號可能比回測更容易觸發買進。這批歷史資料也用來調過訊號門檻，好看的結果可能只是貼合過去，不保證對未來有效。</p>`;
  },
};

const RECOMMEND = {
  CANDIDATES: [
    // ── 台股 ──
    { code:'0050',   name:'元大台灣50',     sector:'ETF',    type:'ETF',    risk:'低',   horizon:'長線', market:'TW', reason:'追蹤台灣前50大市值，長期持有最穩健，年化約8-12%。', logic:'定期定額，適合作為核心部位（建議佔比30-50%）。', shortNote:null },
    { code:'0056',   name:'元大高股息',     sector:'ETF',    type:'ETF',    risk:'低',   horizon:'長線', market:'TW', reason:'高股息策略，每年穩定配息，適合長期存股。', logic:'股息再投入複利效果佳。', shortNote:null },
    { code:'00878',  name:'國泰永續高股息', sector:'ETF',    type:'ETF',    risk:'低',   horizon:'長線', market:'TW', reason:'ESG+高股息雙重篩選，月月配息。', logic:'適合需要穩定現金流的長期投資人。', shortNote:null },
    { code:'006208', name:'富邦台50',       sector:'ETF',    type:'ETF',    risk:'低',   horizon:'長線', market:'TW', reason:'與0050相近但管理費更低。', logic:'低費用率讓長期複利效果更好。', shortNote:null },
    { code:'2330',   name:'台積電',         sector:'半導體',  type:'權值股', risk:'中',   horizon:'長線', market:'TW', reason:'全球最先進晶圓代工，AI/HPC需求持續驅動，護城河極深。', logic:'台股不可缺少的核心持股，長期向上。', shortNote:'逢大跌（跌幅>8%）為短線好買點，反彈快。' },
    { code:'2454',   name:'聯發科',         sector:'半導體',  type:'成長股', risk:'中',   horizon:'長短', market:'TW', reason:'手機AP+AI晶片雙引擎，AI on device最大受惠者。', logic:'有回檔即為好機會，技術面修正後往往快速反彈。', shortNote:'📌 短線機會：回檔10-15%後搭配KD低檔黃金交叉為進場訊號。' },
    { code:'2303',   name:'聯電',           sector:'半導體',  type:'存股',   risk:'中',   horizon:'長線', market:'TW', reason:'成熟製程需求穩定，車用/工業用晶片長期支撐。', logic:'殖利率佳，適合長期存股兼具成長潛力。', shortNote:null },
    { code:'2382',   name:'廣達',           sector:'電子',   type:'成長股', risk:'中',   horizon:'長短', market:'TW', reason:'AI伺服器最大受惠者之一，GB200訂單強勁。', logic:'AI基礎建設需求爆發，長期成長能見度高。', shortNote:'📌 短線機會：AI題材消息面回調時為買點，波段約10-20%。' },
    { code:'2317',   name:'鴻海',           sector:'電子',   type:'權值股', risk:'中',   horizon:'長短', market:'TW', reason:'積極布局電動車和AI伺服器，本益比低。', logic:'殖利率穩定，電動車轉型為長期催化劑。', shortNote:'📌 短線機會：法說會前後常有波段，回檔至季線附近為買點。' },
    { code:'2882',   name:'國泰金',         sector:'金融',   type:'存股',   risk:'低中', horizon:'長線', market:'TW', reason:'台灣最大壽險，股息穩定，利率上升環境有利。', logic:'長期存股，每年穩定配息。', shortNote:null },
    { code:'2412',   name:'中華電',         sector:'電信',   type:'存股',   risk:'低',   horizon:'長線', market:'TW', reason:'台灣最大電信，現金流穩定，殖利率4-5%。', logic:'景氣不佳時的避風港，防禦部位。', shortNote:null },
    // ── 美股 ──
    { code:'SPY',  name:'S&P 500 ETF',    sector:'ETF',    type:'ETF',    risk:'低',   horizon:'長線', market:'US', reason:'追蹤S&P500，美股最核心的長期持有標的，年化約10%。', logic:'定期定額，適合作為美股核心部位。', shortNote:null },
    { code:'QQQ',  name:'Nasdaq 100 ETF', sector:'ETF',    type:'ETF',    risk:'低中', horizon:'長線', market:'US', reason:'追蹤那斯達克100，科技股集中，長期成長性強。', logic:'科技偏重者首選，搭配SPY做多元配置。', shortNote:'📌 短線：市場情緒回落時波動大，可短線布局。' },
    { code:'AAPL', name:'Apple',          sector:'科技',   type:'權值股', risk:'低中', horizon:'長線', market:'US', reason:'全球市值最大公司，硬體+服務雙引擎，現金流穩定。', logic:'長期持有，Apple Intelligence帶動換機潮。', shortNote:null },
    { code:'NVDA', name:'NVIDIA',         sector:'半導體',  type:'成長股', risk:'中高', horizon:'長短', market:'US', reason:'AI GPU龍頭，資料中心需求爆發，護城河深厚。', logic:'AI浪潮核心受惠者，長期持有邏輯最強。', shortNote:'📌 短線：財報前後常有大波動，可波段操作。' },
    { code:'MSFT', name:'Microsoft',      sector:'科技',   type:'權值股', risk:'低中', horizon:'長線', market:'US', reason:'雲端Azure+Copilot AI雙驅動，獲利穩定成長。', logic:'最穩健的科技成長股，適合長期核心配置。', shortNote:null },
    { code:'AMZN', name:'Amazon',         sector:'電商/雲', type:'成長股', risk:'中',   horizon:'長線', market:'US', reason:'AWS雲端霸主+電商復甦，AI基礎建設大受惠。', logic:'多元業務護城河，長期成長確定性高。', shortNote:null },
    { code:'GOOGL',name:'Alphabet',       sector:'科技',   type:'成長股', risk:'中',   horizon:'長線', market:'US', reason:'搜尋+YouTube+雲端GCP，AI整合持續深化。', logic:'廣告收入穩健+雲端成長，本益比合理。', shortNote:null },
    { code:'META', name:'Meta',           sector:'科技',   type:'成長股', risk:'中',   horizon:'長短', market:'US', reason:'廣告收入強勁，AI推薦算法驅動用戶黏著度，元宇宙長期佈局。', logic:'短期廣告景氣+長期AI紅利。', shortNote:'📌 短線：廣告旺季（Q4）前布局，財報後常有大漲。' },
    { code:'TSLA', name:'Tesla',          sector:'電動車', type:'成長股', risk:'高',   horizon:'短線', market:'US', reason:'電動車+Robotaxi+能源儲存，願景大但波動極高。', logic:'高風險高報酬，適合短線波段操作。', shortNote:'📌 純短線：技術面突破或財報驅動，嚴設停損10%。' },
    { code:'BRK-B',name:'Berkshire B',    sector:'金融',   type:'價值股', risk:'低',   horizon:'長線', market:'US', reason:'巴菲特旗下多元持股，穩健價值投資標的。', logic:'波動低，長期複利，適合保守型美股配置。', shortNote:null },
  ],

  get activeCandidates() {
    return this.CANDIDATES.filter(c => c.market === APP.activeMarket);
  },

  run() {
    const el = document.getElementById('rec-result');
    if (!el) return;
    const portfolio = APP.portfolio;
    const goals = GOALS.get();
    const ownedCodes = new Set(portfolio.map(s => s.code));
    const filter = document.getElementById('rec-filter')?.value || 'all';

    const sectorMap = {};
    portfolio.forEach(s => {
      const match = this.activeCandidates.find(c => c.code === s.code);
      if (match) sectorMap[match.sector] = (sectorMap[match.sector]||0) + 1;
    });

    const scored = this.activeCandidates
      .filter(c => !ownedCodes.has(c.code))
      .filter(c => {
        if (filter === 'long')  return c.horizon === '長線' || c.horizon === '長短';
        if (filter === 'short') return c.horizon === '短線' || c.horizon === '長短';
        return true;
      })
      .map(c => {
        let score = 0;
        if (c.type === 'ETF') score += 3;
        if (c.risk === '低') score += 2;
        else if (c.risk === '低中') score += 1;
        if (!sectorMap[c.sector]) score += 2;
        if (goals.years >= 2 && (c.type==='ETF'||c.type==='存股')) score += 1;
        if (c.shortNote && filter !== 'long') score += 1;
        return { ...c, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    if (!scored.length) {
      el.innerHTML = '<div class="rec-card"><div class="rec-body">你已持有所有推薦標的！</div></div>';
      return;
    }

    // ★ 問題8：先顯示 loading，背景抓取所有推薦股票報價
    const missingCodes = scored.filter(c => !DATA.priceStore[c.code]?.price).map(c => c.code);
    if (missingCodes.length > 0) {
      el.innerHTML = `<div style="padding:16px;color:var(--text-3);font-size:12px;text-align:center">⏳ 正在抓取推薦股票報價（${scored.length} 檔）...</div>`;
      DATA.batchUpdate(missingCodes).then(() => this._renderCards(scored, goals, el));
    } else {
      this._renderCards(scored, goals, el);
    }
  },

  _renderCards(scored, goals, el) {
    const riskColor = { '低':'#1D9E75','低中':'#5DCAA5','中':'#EF9F27','中高':'#E24B4A','高':'#E24B4A' };
    const horizonLabel = { '長線':'長期', '短線':'短線', '長短':'長短' };
    const horizonCls = { '長線':'horizon-long','短線':'horizon-short','長短':'horizon-both' };
    const budget = parseFloat(document.getElementById('rec-budget')?.value) || 0;
    const budgetPerStock = budget > 0 ? budget / scored.length : 0;
    const isUS = APP.activeMarket === 'US';

    el.innerHTML = `
      <div class="rec-meta">根據你的目標（${(goals.target/10000).toFixed(0)}萬/${goals.years}年）與持股結構推薦：</div>
      ${scored.map((c, i) => {
        // ★ 從 priceStore 取最新報價
        const q = DATA.priceStore[c.code];
        const livePrice = q?.price || null;
        const chgPct = q?.chgPct ?? null;
        const priceDisplay = livePrice
          ? `${isUS ? '$' : 'NT$'}${livePrice.toLocaleString('zh-TW', {maximumFractionDigits:2})}`
          : '—';
        const chgDisplay = chgPct != null
          ? `<span class="${chgPct>=0?'up-color':'dn-color'}" style="font-size:11px"> ${chgPct>=0?'+':''}${chgPct.toFixed(2)}%</span>`
          : '';

        let orderHtml = '';
        if (budgetPerStock > 0 && livePrice) {
          // ★ 美股：預算是台幣，livePrice 是 USD，需換算後再算股數
          const livePriceTWD = isUS ? livePrice * (CURRENCY.usdRate || 31.5) : livePrice;
          const shares = Math.max(1, Math.floor(budgetPerStock / livePriceTWD));
          const costTWD = shares * livePriceTWD;
          const costUSD = isUS ? shares * livePrice : null;
          const fee = isUS ? 0 : calcFee(costTWD);
          const sd = isUS ? `${shares}股` : (shares >= 1000 ? `${(shares/1000).toFixed(1)}張` : `${shares}股`);
          const costDisp = isUS
            ? `US$${costUSD.toFixed(0)} (≈${costTWD >= 10000 ? (costTWD/10000).toFixed(1)+'萬' : costTWD.toFixed(0)+'元'})`
            : (costTWD >= 10000 ? `${(costTWD/10000).toFixed(2)}萬` : `${costTWD.toFixed(0)}元`);
          const isBatch = c.horizon === '短線' || c.horizon === '長短';
          const feeText = fee > 0 ? `（含手續費 $${fee}）` : '';
          orderHtml = `<div class="rec-order">
            <span class="rec-order-tag">💰 下單參考</span>
            現價 ${priceDisplay} ✕ ${sd} ≈ ${costDisp}${feeText}
            ${isBatch ? '｜<strong>建議分2批</strong>進場' : '｜建議單次進場'}
          </div>`;
        } else if (budget > 0 && !livePrice) {
          orderHtml = `<div class="rec-order warn">⏳ 報價抓取中...</div>`;
        }

        // ★ 相關性標註：與現有持股同板塊 → 提示
        const ownedSectors = new Set(
          APP.portfolio.map(s => this.activeCandidates.find(x => x.code === s.code)?.sector).filter(Boolean)
        );
        const correlationWarn = ownedSectors.has(c.sector)
          ? `<div class="rec-corr-warn">⚠️ 與現有持股板塊相同（${c.sector}），相關性較高，請注意集中風險</div>`
          : '';

        return `
        <div class="rec-card">
          <div class="rec-card-header">
            <span class="rec-rank">#${i+1}</span>
            <span class="rec-code">${c.code}</span>
            <span class="rec-name">${c.name}</span>
            <span class="rec-sector">${c.sector}</span>
            <span class="rec-risk" style="color:${riskColor[c.risk]}">風險${c.risk}</span>
            <span class="rec-horizon ${horizonCls[c.horizon]}">${horizonLabel[c.horizon]}</span>
            <span style="font-weight:600;font-size:13px">${priceDisplay}${chgDisplay}</span>
          </div>
          <div class="rec-reason"><span class="rec-tag">推薦理由</span>${c.reason}</div>
          <div class="rec-logic"><span class="rec-tag">投資邏輯</span>${c.logic}</div>
          ${c.shortNote ? `<div class="rec-short-note">${c.shortNote}</div>` : ''}
          ${correlationWarn}
          ${orderHtml}
        </div>`;
      }).join('')}
      <div class="rec-disclaimer">⚠️ 以上為規則引擎參考建議，不構成投資建議，請自行判斷。</div>`;
  },
};

// ── APP module ────────────────────────────────────────
// ── Calendar module（財經行事曆：FOMC會議、台股法定財報截止日、美股個股財報日）──
// ── PriceAlert module（到價提醒：瀏覽器通知）──────────
const PriceAlert = {
  _key() { return 'stock-agent-alerts'; },
  getAll() {
    try { return JSON.parse(localStorage.getItem(this._key()) || '{}'); }
    catch(e) { return {}; }
  },
  save(alerts) { localStorage.setItem(this._key(), JSON.stringify(alerts)); },
  has(code) { const a = this.getAll(); return !!a[code]; },
  get(code) { return this.getAll()[code] || null; },

  set(code, { above, below }) {
    const alerts = this.getAll();
    if (above == null && below == null) { delete alerts[code]; }
    else { alerts[code] = { above: above ?? null, below: below ?? null, triggered: {} }; }
    this.save(alerts);
  },

  async requestPermission() {
    if (!('Notification' in window)) { showToast('此瀏覽器不支援通知功能'); return false; }
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') { showToast('通知權限已被封鎖，請至瀏覽器設定開啟'); return false; }
    const perm = await Notification.requestPermission();
    return perm === 'granted';
  },

  openModal(code, market) {
    // 持股和自選股都可以設到價提醒
    const isUS = market === 'US';
    const s = (isUS ? APP._usPortfolio : APP._twPortfolio).find(x => x.code === code)
           || (isUS ? APP._usWatchlist : APP._twWatchlist).find(x => x.code === code);
    if (!s) return;
    const modal = document.getElementById('alert-modal');
    modal._code = code; modal._market = market;
    document.getElementById('alert-stock-label').textContent = `${code} ${s.name}（現價 ${(market==='US'?'US$':'$')}${(s.price || s.cost || 0).toFixed(2)}）`;
    const existing = this.get(code);
    document.getElementById('alert-above').value = existing?.above ?? '';
    document.getElementById('alert-below').value = existing?.below ?? '';
    modal.classList.add('show');
  },

  async saveFromModal() {
    const modal = document.getElementById('alert-modal');
    const code = modal._code;
    const above = parseFloat(document.getElementById('alert-above').value) || null;
    const below = parseFloat(document.getElementById('alert-below').value) || null;
    if ((above || below) && !(await this.requestPermission())) return;
    this.set(code, { above, below });
    closeModal('alert-modal');
    APP.renderStockList();
    // 總覽帳冊的鈴鐺狀態同步（不重畫整張表）
    document.querySelectorAll(`.lg-act[onclick*="PriceAlert.openModal('${code}'"]`).forEach(b => b.classList.toggle('on', !!(above || below)));
    showToast(above || below ? `${code} 到價提醒已設定` : `${code} 到價提醒已取消`);
  },

  // 每次報價更新後檢查是否觸價（在 APP.refreshPrices 完成後呼叫）
  checkAll() {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const alerts = this.getAll();
    let changed = false;
    Object.keys(alerts).forEach(code => {
      const alert = alerts[code];
      const q = DATA.priceStore[code];
      if (!q?.price) return;
      const today = new Date().toISOString().slice(0, 10);
      if (alert.above != null && q.price >= alert.above && alert.triggered.above !== today) {
        new Notification(`📈 ${code} 已達到價提醒`, { body: `現價 ${q.price} 已突破 ${alert.above}` });
        alert.triggered.above = today; changed = true;
      }
      if (alert.below != null && q.price <= alert.below && alert.triggered.below !== today) {
        new Notification(`📉 ${code} 已達到價提醒`, { body: `現價 ${q.price} 已跌破 ${alert.below}` });
        alert.triggered.below = today; changed = true;
      }
    });
    if (changed) this.save(alerts);
  },
};

// ── ExDividend module（除權息日期：台股用TWSE官方公開資料，美股用Yahoo歷史股利估算下次）──
// ── MacroEvents module（重大總經事件：FOMC利率決策、CPI公布）──
// ⚠️ 日期是官方公告的年度時程表（Fed/BLS每年會提前公布整年度時程），直接寫死比爬蟲穩定，
// 這種資料變動很慢，一年更新一次即可（每年年底Fed/BLS會公布下一年度時程，屆時要記得更新）。
// FOMC來源：federalreserve.gov/monetarypolicy/fomccalendars.htm（決策在會議第二天公布，2pm ET）
// CPI來源：bls.gov/schedule/news_release/cpi.htm（8:30am ET公布）
const MacroEvents = {
  EVENTS_2026: [
    // FOMC 利率決策會議（2026全年8次，決策在第二天公布）
    { type: 'FOMC', date: '2026-01-28', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-03-18', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-04-29', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-06-17', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-07-29', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-09-16', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-10-28', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2026-12-09', label: 'FOMC利率決策' },
    // 美國CPI公布（每月一次）
    { type: 'CPI', date: '2026-01-13', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-02-13', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-03-11', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-04-10', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-05-12', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-06-10', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-07-14', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-08-12', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-09-11', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-10-14', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-11-10', label: '美國CPI公布' },
    { type: 'CPI', date: '2026-12-10', label: '美國CPI公布' },
    // 台灣央行理監事聯席會議（一年4次，官方於前一年12月公告，來源：cbc.gov.tw新聞稿114年12月18日發布）
    { type: 'CBC', date: '2026-03-19', label: '台灣央行理監事會議' },
    { type: 'CBC', date: '2026-06-18', label: '台灣央行理監事會議' },
    { type: 'CBC', date: '2026-09-17', label: '台灣央行理監事會議' },
    { type: 'CBC', date: '2026-12-17', label: '台灣央行理監事會議' },
    // 美國非農就業報告（NFP，每月公布，2026年因為之前政府停擺導致部分月份日期跟平常「每月第一個週五」不同，
    // 已逐一查證官方公告；9月以後的日期是依照「每月第一個週五」規律推算，還沒有BLS正式公告確認，用(推估)標記）
    { type: 'NFP', date: '2026-08-07', label: '美國非農就業報告' },
    { type: 'NFP', date: '2026-09-04', label: '美國非農就業報告' },
    { type: 'NFP', date: '2026-10-02', label: '美國非農就業報告(推估)' },
    { type: 'NFP', date: '2026-11-06', label: '美國非農就業報告(推估)' },
    { type: 'NFP', date: '2026-12-04', label: '美國非農就業報告(推估)' },
    // PCE物價指數（Fed真正參考的通膨指標，比CPI更關鍵但知名度較低；2026年同樣受政府停擺影響過部分月份日期，
    // 8月之後的日期用「每月最後一個週五」規律推算，還沒正式公告確認，用(推估)標記）
    { type: 'PCE', date: '2026-08-26', label: '美國PCE物價指數' },
    { type: 'PCE', date: '2026-09-25', label: '美國PCE物價指數(推估)' },
    { type: 'PCE', date: '2026-10-30', label: '美國PCE物價指數(推估)' },
    { type: 'PCE', date: '2026-11-27', label: '美國PCE物價指數(推估)' },
  ],
  // 2027年時程Fed/BLS通常會在2026年秋天陸續公布，屆時要記得補上
  EVENTS_2027: [
    { type: 'FOMC', date: '2027-01-27', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-03-17', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-04-28', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-06-09', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-07-28', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-09-15', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-10-27', label: 'FOMC利率決策' },
    { type: 'FOMC', date: '2027-12-08', label: 'FOMC利率決策' },
  ],

  _allEvents() { return [...this.EVENTS_2026, ...this.EVENTS_2027]; },

  // 取得未來N天內的重大事件（依日期排序）
  getUpcoming(withinDays = 14) {
    const today = new Date();
    today.setHours(0,0,0,0);
    return this._allEvents()
      .map(e => {
        const d = new Date(e.date + 'T00:00:00');
        const daysUntil = Math.round((d - today) / 86400000);
        return { ...e, daysUntil };
      })
      .filter(e => e.daysUntil >= 0 && e.daysUntil <= withinDays)
      .sort((a,b) => a.daysUntil - b.daysUntil);
  },

  // 判斷某支股票要不要標示「近期有重大事件、不確定性較高」
  // 邏輯：美股/美股ETF對FOMC+CPI都敏感；台股主要受FOMC影響（外資資金流向），CPI影響較間接但仍相關
  isRelevant(code, market) {
    return true; // 目前FOMC/CPI是全市場性事件，台美股都相關，先不做個股層級的排除邏輯
  },

  render() {
    if (typeof EVTL !== 'undefined') EVTL.render();
    const el = document.getElementById('macro-events-list');
    if (!el) return;
    const upcoming = this.getUpcoming(14);
    if (!upcoming.length) { el.innerHTML = '<div class="empty-state" style="padding:6px 0;font-size:11px">近期無重大事件</div>'; return; }
    el.innerHTML = upcoming.map(e => {
      const urgent = e.daysUntil <= 3;
      const icon = e.type === 'FOMC' ? '🏦' : e.type === 'CBC' ? '🇹🇼' : e.type === 'NFP' ? '👷' : e.type === 'PCE' ? '💵' : '📊';
      return `
        <div class="macro-event-row ${urgent?'urgent':''}">
          <span class="macro-event-icon">${icon}</span>
          <span class="macro-event-label">${e.label}</span>
          <span class="macro-event-days">${e.daysUntil === 0 ? '今天' : e.daysUntil + '天後'}</span>
        </div>`;
    }).join('');
  },
};

const ExDividend = {
  _cacheKey() { return 'twsa-exdiv-cache'; },

  // ROC(民國)日期字串轉西元 Date（例："1150814" → 2026-08-14）
  _rocToDate(rocStr) {
    if (!rocStr || rocStr.length < 6) return null;
    const roc = parseInt(rocStr.slice(0, -4));
    const md = rocStr.slice(-4);
    return `${roc + 1911}-${md.slice(0,2)}-${md.slice(2,4)}`;
  },

  async getTWUpcoming(codes) {
    if (!codes.length) return [];
    const cacheRaw = localStorage.getItem(this._cacheKey());
    if (cacheRaw) {
      try {
        const cache = JSON.parse(cacheRaw);
        if (Date.now() - cache.ts < 86400000) return cache.events.filter(e => codes.includes(e.code)); // 1天快取
      } catch(e) {}
    }
    try {
      const url = 'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL';
      const res = await DATA._fetch(url);
      const json = await res.json();
      const today = new Date().toISOString().slice(0, 10);
      const events = (Array.isArray(json) ? json : [])
        .map(r => ({ code: r.Code, name: r.Name, date: this._rocToDate(r.Date), cashDividend: r.CashDividend }))
        .filter(e => e.date && e.date >= today);
      localStorage.setItem(this._cacheKey(), JSON.stringify({ ts: Date.now(), events }));
      return events.filter(e => codes.includes(e.code));
    } catch(e) { return []; }
  },

  // 美股：用過去一年配息紀錄，估算下次除息日（僅供參考，非官方確認日期）
  async getUSEstimate(code) {
    try {
      const url = `https://query2.finance.yahoo.com/v8/finance/chart/${code}?interval=1d&range=1y&events=div`;
      const res = await DATA._fetch(url);
      const json = await res.json();
      const divs = json?.chart?.result?.[0]?.events?.dividends;
      if (!divs) return null;
      const dates = Object.values(divs).map(d => d.date * 1000).sort((a,b) => a - b);
      if (dates.length < 2) return null;
      // 用最近兩次間隔估算配息週期
      const interval = dates[dates.length-1] - dates[dates.length-2];
      const nextEst = new Date(dates[dates.length-1] + interval);
      if (nextEst < new Date()) return null;
      return { code, date: nextEst.toISOString().slice(0,10), estimated: true };
    } catch(e) { return null; }
  },

  async getUpcomingForPortfolio() {
    const twCodes = APP._twPortfolio.map(s => s.code);
    const usCodes = APP._usPortfolio.map(s => s.code);
    const [twEvents, ...usResults] = await Promise.all([
      this.getTWUpcoming(twCodes),
      ...usCodes.map(c => this.getUSEstimate(c)),
    ]);
    const usEvents = usResults.filter(Boolean);
    return [...twEvents, ...usEvents].sort((a,b) => a.date.localeCompare(b.date));
  },
};

const APP = {
  // 台股資料
  _twPortfolio: JSON.parse(localStorage.getItem('twsa-portfolio') || '[]'),
  _twWatchlist: JSON.parse(localStorage.getItem('twsa-watchlist') || '[]'),
  // 美股資料
  _usPortfolio: JSON.parse(localStorage.getItem('ussa-portfolio') || '[]'),
  _usWatchlist: JSON.parse(localStorage.getItem('ussa-watchlist') || '[]'),

  // 目前市場的 portfolio/watchlist（動態指向）
  get portfolio() { return this.activeMarket === 'US' ? this._usPortfolio : this._twPortfolio; },
  set portfolio(v) { if (this.activeMarket === 'US') this._usPortfolio = v; else this._twPortfolio = v; },
  get watchlist()  { return this.activeMarket === 'US' ? this._usWatchlist : this._twWatchlist; },
  set watchlist(v) { if (this.activeMarket === 'US') this._usWatchlist = v; else this._twWatchlist = v; },

  activeSymbol: '', activeIdx: -1, _source: 'portfolio',
  refreshTimer: null,
  settings: JSON.parse(localStorage.getItem('twsa-settings') || '{}'),

  save() {
    if (this.activeMarket === 'US') {
      localStorage.setItem('ussa-portfolio', JSON.stringify(this._usPortfolio));
      localStorage.setItem('ussa-watchlist', JSON.stringify(this._usWatchlist));
    } else {
      localStorage.setItem('twsa-portfolio', JSON.stringify(this._twPortfolio));
      localStorage.setItem('twsa-watchlist', JSON.stringify(this._twWatchlist));
    }
    SYNC.markDirty();
  },

  async init() {
    CHART.init();
    this._loadSettings();
    this._setupTabs();
    this._setupMainTabs();
    // 初始化市場切換 UI
    this._initMarketSwitch();
    this.portfolio.forEach(s => { s.price = s.price ?? s.cost; s.prevClose = s.prevClose ?? s.cost; });
    this.watchlist.forEach(s => { s.price = s.price ?? 0; s.prevClose = s.prevClose ?? 0; });
    this.renderAll();
    this.updateClock();
    this._updateMarketStatus();
    if (!this.portfolio.length) this._showEmptyPortfolio();
    if (!this.watchlist.length) this._showEmptyWatchlist();

    // Load USD rate + VIX
    await Promise.all([CURRENCY.fetchUSDRate(), VIX.fetch()]);
    // ★ 問題6修正：開網站時永遠強制更新報價（取得最新 prevClose），休市也要更新
    await this.refreshPrices(true);
    // 問題1修正：雲端同步改為非阻塞，不卡住 init 流程
    // 先顯示本機資料，背景同步雲端
    SYNC.autoDownloadOnStart(); // 不 await，背景執行
    if (this.portfolio.length > 0) this.selectStock(this.portfolio[0].code, 0, 'portfolio');
    // ★ 總覽頁為預設首頁，載入完成後渲染
    Dashboard.render();
    if (['pre', 'post'].includes(this.usSession())) setTimeout(() => this.refreshExtended(), 6000);
    if (this.isTWTrial()) setTimeout(() => this.refreshTrial(), 6000); // 開網站就補上延長盤價格
    // 背景分析所有持股
    setTimeout(() => this._backgroundAnalyzeAll(), 500);
    // ★ 事後驗證過去的預測準確度（背景執行，不卡畫面），之後每小時再檢查一次
    setTimeout(() => PredictTrack.evaluate(), 15000);
    setInterval(() => PredictTrack.evaluate(), 3600000);
    // 除權息行事曆（背景載入，有1天快取）
    setTimeout(() => this._renderExDiv(), 2000);
    // 重大總經事件提醒（FOMC/CPI，日期是固定寫死的年度時程表，不用重複抓取，開網站時算一次即可）
    setTimeout(() => MacroEvents.render(), 500);
    // 總覽頁迷你K線定期重繪（跟報價文字分開頻率，避免每8秒都重算預測線耗效能）
    setInterval(() => Dashboard.refreshMiniCharts(), 60000);
    // 三大法人買賣超（每日資料，開網站時抓一次，之後每小時檢查一次是否有新資料）
    setTimeout(() => DATA.fetchInstitutional(), 4000);
    setInterval(() => DATA.fetchInstitutional(), 3600000);
    // 產業類股排行（同時累積歷史，供未來輪動走勢圖用）
    setTimeout(() => DATA.fetchSectorRanking(), 5000);
    setInterval(() => DATA.fetchSectorRanking(), 3600000);
    // （市場狀態修正這個方向已用回測A/B測試過，沒有觀察到明顯改善，暫時不啟用，
    // REGIME模組保留在analysis.js裡但不主動呼叫，之後有需要可以再重新評估）

    // ★ 核心修正：init 完成後 12 秒才解鎖自動上傳
    // 確保 refreshPrices、renderAll 等所有初始化動作都不會觸發上傳
    // 避免「開啟時 portfolio 還是空的就上傳」覆蓋雲端資料
    setTimeout(() => {
      SYNC._initialized = true;
      console.log('[SYNC] 自動上傳已解鎖');
    }, 12000);

    // 開盤時每 8~12 秒隨機更新
    const scheduleRefresh = () => {
      const delay = (8 + Math.floor(Math.random() * 4)) * 1000; // 8~12秒
      this.refreshTimer = setTimeout(() => {
        const open = this.activeMarket === 'US' ? this.isUSMarketOpen() : this.isTWMarketOpen();
        if (open) this.refreshPrices();
        else if (this.activeMarket === 'US' && ['pre', 'post'].includes(this.usSession())) {
          // 盤前／盤後：延長盤報價較少變動，約每 30 秒抓一次
          if (Date.now() - (this._extAt || 0) > 30000) { this._extAt = Date.now(); this.refreshExtended(); this._updateMarketStatus(); }
        } else if (this.activeMarket === 'TW' && this.isTWTrial()) {
          // 試撮：證交所約每 10 秒更新，這裡每 20 秒抓一次
          if (Date.now() - (this._extAt || 0) > 20000) { this._extAt = Date.now(); this.refreshTrial(); this._updateMarketStatus(); }
        }
        scheduleRefresh();
      }, delay);
    };
    scheduleRefresh();
    setInterval(() => this.updateClock(), 1000);
    setInterval(() => this._updateMarketStatus(), 60000);
    DATA.fetchIndexes();
    setInterval(() => DATA.fetchIndexes(), 120000);
    setInterval(() => CURRENCY.fetchUSDRate(), 3600000);
    setInterval(() => VIX.fetch(), 3600000); // VIX 每小時更新

    PIE.render();
    GOALS.updateDashboard();
    GOALS.recordSnapshot();
    TRADES.render();
    this._renderSignalOverview();
    SYNC.updateStatus();
    // 載入設定欄位
    const s = this.settings;
    if (s.jsonbinKey) { const el = document.getElementById('jsonbin-key'); if(el) el.value = s.jsonbinKey; }
    { const el = document.getElementById('fee-discount'); if (el) el.value = s.feeDiscount > 0 ? s.feeDiscount : 10; }
    if (s.jsonbinBin) { const el = document.getElementById('jsonbin-bin'); if(el) el.value = s.jsonbinBin; }
  },

  _calcTotalValue() {
    return this.portfolio.reduce((sum, s) => sum + (s.price ?? s.cost) * s.shares, 0);
  },

  _showEmptyPortfolio() {
    const list = document.getElementById('stock-list');
    if (list) list.innerHTML = '<div class="empty-state">還沒有持股<br><small>點 ＋ 新增 開始追蹤</small></div>';
  },

  _showEmptyWatchlist() {
    const el = document.getElementById('watchlist');
    if (el) el.innerHTML = '<div class="empty-state">自選清單為空<br><small>點 ＋ 新增觀察標的</small></div>';
  },

  updateClock() {
    const el = document.getElementById('clock');
    if (el) el.textContent = new Date().toLocaleTimeString('zh-TW', { hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false });
  },

  // 判斷台股是否開盤中（09:00–13:30，平日）
  // 交易所當地時間判斷是否開盤（不用電腦的時區、自動處理美國夏令／冬令）
  //   台股：Asia/Taipei 週一～五 09:00–13:30
  //   美股：America/New_York 週一～五 09:30–16:00（台灣時間冬令 22:30–05:00、夏令 21:30–04:00）
  // 舊版用台灣的星期幾判斷美股，所以台灣週六凌晨（美東仍是週五盤中）會被當成週末休市
  _localClock(tz) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    const g = t => parts.find(x => x.type === t)?.value;
    return { weekday: g('weekday'), mins: (+g('hour') % 24) * 60 + +g('minute') };
  },
  _isOpenAt(tz, market, openMin, closeMin) {
    const { weekday, mins } = this._localClock(tz);
    if (weekday === 'Sat' || weekday === 'Sun') return false;
    if (HOLIDAYS.isHolidayNow(market)) return false;
    return mins >= openMin && mins <= closeMin;
  },
  isTWMarketOpen() { return this._isOpenAt('Asia/Taipei', 'TW', 9 * 60, 13 * 60 + 30); },
  isUSMarketOpen() { return this._isOpenAt('America/New_York', 'US', 9 * 60 + 30, 16 * 60); },
  // 美股時段（美東時間）：盤前 04:00–09:30、盤中 09:30–16:00、盤後 16:00–20:00，其餘（含夜盤）＝休市
  usSession() {
    const { weekday, mins } = this._localClock('America/New_York');
    if (weekday === 'Sat' || weekday === 'Sun' || HOLIDAYS.isHolidayNow('US')) return 'closed';
    if (mins >= 240 && mins < 570) return 'pre';
    if (mins >= 570 && mins <= 960) return 'regular';
    if (mins > 960 && mins < 1200) return 'post';
    return 'closed';
  },
  // 台股試撮時段：交易日 08:30–09:00
  isTWTrial() {
    const { weekday, mins } = this._localClock('Asia/Taipei');
    if (weekday === 'Sat' || weekday === 'Sun' || HOLIDAYS.isHolidayNow('TW')) return false;
    return mins >= 510 && mins < 540;
  },
  // 試撮：抓試算撮合價，只更新顯示（不改現價與損益）
  async refreshTrial() {
    const codes = [...this._twPortfolio, ...this._twWatchlist].map(s => s.code);
    if (!codes.length) return;
    await DATA.fetchTWTrial(codes);
    if (this.activeMarket === 'TW') {
      codes.forEach(c => { try { Dashboard._updateRowPrice(c); } catch(e) {} });
      this._renderDetailExt();
    }
  },
  // 盤前／盤後：抓延長盤報價，只更新顯示（不改現價與損益）
  async refreshExtended() {
    const codes = [...this._usPortfolio, ...this._usWatchlist].map(s => s.code);
    if (!codes.length) return;
    await DATA.fetchUSExtended(codes);
    if (this.activeMarket === 'US') {
      codes.forEach(c => { try { Dashboard._updateRowPrice(c); } catch(e) {} });
      this._renderDetailExt();
    }
  },
  // 非盤中時的狀態字：美股盤前／盤後時顯示「盤前」「盤後」，其他顯示「休市」
  closedWord() {
    if (this.activeMarket !== 'US') return this.isTWTrial() ? '試撮' : '休市';
    const ss = this.usSession();
    return ss === 'pre' ? '盤前' : ss === 'post' ? '盤後' : '休市';
  },
  // 延長盤顯示文字（只有美股、且不在正規盤中時）
  extLabel(code) {
    const e = DATA.extStore[code];
    if (!e) return null;
    if (e.session === 'trial') {
      // 試撮價只在 08:30–09:00 顯示，超過 5 分鐘沒更新也不顯示
      if (!this.isTWTrial() || Date.now() - e.ts > 5 * 60e3) return null;
    } else if (this.usSession() === 'regular' || Date.now() - e.ts > 20 * 3600e3) return null;
    const word = { pre: '盤前', post: '盤後', trial: '試撮' }[e.session];
    return { text: `${word} ${e.session === 'trial' ? e.price.toLocaleString('en-US', { maximumFractionDigits: 2 }) : e.price.toFixed(2)} ${e.chgPct >= 0 ? '+' : '−'}${Math.abs(e.chgPct).toFixed(2)}%`, cls: chgColorClass(e.chgPct) };
  },
  _renderDetailExt() {
    const chg = document.getElementById('chart-change');
    if (!chg) return;
    let el = document.getElementById('chart-ext');
    const lab = this.activeSymbol ? this.extLabel(this.activeSymbol) : null;
    if (!lab) { el?.remove(); return; }
    if (!el) { el = document.createElement('span'); el.id = 'chart-ext'; chg.after(el); }
    el.className = `chart-ext num ${lab.cls}`;
    el.textContent = lab.text;
  },

  // 目前顯示的市場：'TW' or 'US'
  activeMarket: localStorage.getItem('stock-agent-market') || 'TW',

  switchMarket(market) {
    this.activeMarket = market;
    localStorage.setItem('stock-agent-market', market);
    // 更新切換按鈕狀態
    document.querySelectorAll('.market-switch-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.market === market);
    });
    UI.syncMarket();
    // ★ 劇場模式下：不要跑一般模式的重置邏輯，改成攝影機動畫飛到對應的星系
    if (typeof Theater !== 'undefined' && Theater._isActive) {
      Theater._marketChangedInTheater = true; // 離開劇場時補跑完整切換
      Theater.flyToMarket(market);
      return;
    }
    // 切換 logo 文字
    const logoSpan = document.querySelector('.logo span');
    if (logoSpan) logoSpan.textContent = '股票 Agent';
    // 切換大盤指數列
    const twBar = document.getElementById('tw-market-bar');
    const usBar = document.getElementById('us-market-bar');
    if (twBar) twBar.style.display = market === 'US' ? 'none' : '';
    if (usBar) usBar.style.display = market === 'US' ? '' : 'none';
    // ★ 完全重置選中狀態和K線
    this.activeSymbol = '';
    this.activeIdx = -1;
    CHART._currentLoadId = null;
    CHART.currentData = [];
    CHART.draw();
    // 重置右側顯示
    const nameEl = document.getElementById('chart-name');
    if (nameEl) nameEl.textContent = '請選擇股票';
    const priceEl = document.getElementById('chart-price');
    if (priceEl) { priceEl.textContent = '—'; priceEl.className = 'chart-price'; }
    const changeEl = document.getElementById('chart-change');
    if (changeEl) { changeEl.textContent = ''; changeEl.className = 'chart-change'; }
    const indRow = document.getElementById('ind-row');
    if (indRow) indRow.innerHTML = '';

    this.renderAll();
    this._updateMarketStatus();
    this.refreshPrices(true);
    if (market === 'US') DATA.fetchUSIndexes();
    // 若總覽頁正顯示，切換市場後重新渲染（不同市場持股不同）
    const dv = document.getElementById('dashboard-content');
    if (dv && dv.style.display !== 'none') Dashboard.render();
    ['dashboard-content', 'detail-content', 'performance-content', 'calendar-page-content', 'backtest-content', 'screener-page-content'].forEach(id => {
      const el = document.getElementById(id); if (el && el.style.display !== 'none') UI.enter(el); // 換市場：目前頁面重新淡入
    });
  },

  _updateMarketStatus() {
    const twOpen = this.isTWMarketOpen();
    const usOpen = this.isUSMarketOpen();
    const marketOpen = this.activeMarket === 'US' ? usOpen : twOpen;
    let label = '休市';
    if (marketOpen) label = this.activeMarket === 'US' ? '美股盤中' : '開盤中';
    else if (this.activeMarket === 'US') { const ss = this.usSession(); if (ss === 'pre') label = '盤前'; else if (ss === 'post') label = '盤後'; }
    else if (this.isTWTrial()) label = '試撮';
    // 台股 badge
    const el = document.getElementById('mkt-status');
    if (el) { el.textContent = label; el.className = marketOpen ? 'badge open' : 'badge closed'; }
    // 美股 badge（同步）
    const elUS = document.getElementById('mkt-status-us');
    if (elUS) { elUS.textContent = label; elUS.className = marketOpen ? 'badge open' : 'badge closed'; }
    const dot = document.getElementById('live-dot');
    if (dot) dot.style.opacity = marketOpen ? '1' : '0.3';
    // 改版：開盤時 logo 雕刻花紋旋轉，休市停止
    SKY.setSpinning(marketOpen);
    SESSION.render();
    PORCELAIN.apply('gold');
  },

  async refreshPrices(force = false) {
    const twOpen = this.isTWMarketOpen();
    const usOpen = this.isUSMarketOpen();
    const marketOpen = this.activeMarket === 'US' ? usOpen : twOpen;

    // ★ 問題1+2: 休市時不更新（手動強制除外）
    if (!force && !marketOpen) {
      this._updateMarketStatus();
      return;
    }

    const btn = document.querySelector('.icon-btn[onclick="refreshAll()"]');
    if (btn) btn.classList.add('spinning');

    const allCodes = [
      ...this.portfolio.map(s => s.code),
      ...this.watchlist.map(s => s.code),
    ];
    await DATA.batchUpdate(allCodes);

    // 從 priceStore 同步回 stock 物件
    [...this.portfolio, ...this.watchlist].forEach(s => {
      const q = DATA.priceStore[s.code];
      if (q?.price) {
        s.price     = q.price;
        s.prevClose = q.prevClose ?? s.prevClose;
      }
    });

    if (btn) btn.classList.remove('spinning');
    this.renderPortfolioSummary();
    this.renderStockList();
    this.renderWatchlist();
    this._updateMarketStatus();
    // ★ 右側大圖價格即時更新（不用重新 selectStock）
    if (this.activeSymbol && document.getElementById('detail-content')?.style.display !== 'none') DETAIL.renderAside();
    if (this.activeSymbol) {
      const q = DATA.priceStore[this.activeSymbol];
      if (q?.price) {
        const priceEl = document.getElementById('chart-price');
        const chgForName = q.price - (q.prevClose ?? q.price);
        if (priceEl) { priceEl.textContent = q.price.toFixed(2); priceEl.className = 'chart-price ' + chgColorClass(chgForName); }
        const nameElLive = document.getElementById('chart-name');
        if (nameElLive) nameElLive.className = 'chart-stock-name ' + chgColorClass(chgForName);
        const changeEl = document.getElementById('chart-change');
        if (changeEl) {
          const chg = q.price - (q.prevClose ?? q.price);
          const chgPct = q.prevClose ? chg / q.prevClose * 100 : 0;
          const isUS = DATA.isUSCode(this.activeSymbol);
          const isOpen = isUS ? this.isUSMarketOpen() : this.isTWMarketOpen();
          const todayWeekday = new Date().getDay() >= 1 && new Date().getDay() <= 5;
          const showChg = isOpen || (!isUS && todayWeekday);
          if (!showChg) {
            changeEl.textContent = `+0.00 (${APP.closedWord()})`; changeEl.className = 'chart-change neutral';
          } else if (Math.abs(chg) < 0.01) {
            changeEl.textContent = isOpen ? '+0.00 (待成交)' : `+0.00 (${APP.closedWord()})`; changeEl.className = 'chart-change neutral';
          } else {
            changeEl.textContent = `${chg>=0?'+':''}${chg.toFixed(2)} (${chgPct>=0?'+':''}${chgPct.toFixed(2)}%)`;
            changeEl.className = 'chart-change ' + (chg >= 0 ? 'up-color' : 'dn-color');
          }
        }
        // ★ 更新最後一根K線並重繪
        CHART._patchLastCandle(this.activeSymbol);
        CHART.draw();
      }
    }
    // ★ 問題3: 報價更新後不重繪圓餅圖（只有買賣操作才更新）
    GOALS.updateDashboard();
    GOALS.recordSnapshot();
    this._renderSignalOverview();
    // 總覽頁若正在顯示，只更新價格文字（不重抓K線，避免頻繁重繪）
    Dashboard.updateLivePrices();
    PriceAlert.checkAll();
    // ★ 問題3: 移除「報價已更新」toast
  },

  renderAll() {
    this.renderPortfolioSummary();
    this.renderStockList();
    this.renderWatchlist();
    const dv = document.getElementById('dashboard-content');
    if (dv && dv.style.display !== 'none' && typeof Dashboard !== 'undefined') Dashboard.render();
    PIE.render();
    // 改版：側邊欄迷你圓餅圖已移除（持股比重之後在總覽「產業配置」呈現）
    GOALS.updateDashboard();
    this._renderSignalOverview();
  },

  async _renderExDiv() {
    const section = document.getElementById('exdiv-section');
    const list = document.getElementById('exdiv-list');
    if (!section || !list) return;
    const events = await ExDividend.getUpcomingForPortfolio();
    if (!events.length) { section.style.display = 'none'; return; }
    section.style.display = 'block';
    list.innerHTML = events.slice(0, 5).map(e => {
      const daysLeft = Math.ceil((new Date(e.date) - new Date()) / 86400000);
      return `<div class="exdiv-item">
        <span class="exdiv-code">${e.code}${e.estimated ? ' (估)' : ''}</span>
        <span class="exdiv-date">${e.date} · ${daysLeft<=0?'今天':daysLeft+'天後'}</span>
      </div>`;
    }).join('');
  },

  // ── 買賣訊號總覽（持股清單旁邊直觀顯示）─────────
  _renderSignalOverview() {
    const wrap = document.getElementById('signal-overview');
    if (!wrap || !this.portfolio.length) return;
    wrap.innerHTML = this.portfolio.map(s => {
      const sig = SIGNAL.quickEstimate(s);
      const gainPct = s.price ? (s.price - s.cost) / s.cost * 100 : 0;
      const gainDisp = gainPct >= 0 ? `+${gainPct.toFixed(1)}%` : `${gainPct.toFixed(1)}%`;
      const daysHeld = s.date ? Math.floor((Date.now() - new Date(s.date).getTime()) / 86400000) : null;
      const isUS = (s.market || APP.activeMarket) === 'US';
      const priceDisp = s.price ? (isUS ? `US$${s.price.toFixed(2)}` : s.price.toFixed(2)) : '—';
      return `
        <div class="sig-overview-item ${sig.cls}" onclick="APP.selectStock('${s.code}', ${this.portfolio.indexOf(s)}, 'portfolio')">
          <div class="soi-left">
            <div class="soi-code">${s.code}</div>
            <div class="soi-name">${s.name}</div>
          </div>
          <div class="soi-mid">
            <div class="soi-price">${priceDisp}</div>
            <div class="soi-gain ${gainPct>=0?'up-color':'dn-color'}">${gainDisp}</div>
          </div>
          <div class="soi-right">
            <div class="soi-signal-label ${sig.cls}">${sig.label}</div>
            <div class="soi-signal-short">${sig.short}</div>
            ${daysHeld !== null ? `<div class="soi-days">持有${daysHeld}天</div>` : ''}
          </div>
        </div>`;
    }).join('');
  },

  renderPortfolioSummary() {
    const isUS = this.activeMarket === 'US';
    const fx = isUS ? CURRENCY.toTWD(1) : 1;
    let totalVal = 0, totalCost = 0, dayPnl = 0, dayPnlUSD = 0;
    let hasDayData = false;
    this.portfolio.forEach(s => {
      const price = s.price ?? s.cost;
      const prev  = s.prevClose ?? s.cost;
      totalVal  += price * s.shares;   // USD or TWD（原幣）
      totalCost += s.cost  * s.shares; // 原幣
      dayPnlUSD += (price - prev) * s.shares; // 原幣
      dayPnl    += (price - prev) * s.shares * fx; // 換算台幣
      if (Math.abs(price - prev) > 0.01) hasDayData = true;
    });
    const pnlUSD = totalVal - totalCost; // 原幣損益
    const pnlTWD = pnlUSD * fx;          // 換算台幣損益
    const roi = totalCost > 0 ? pnlUSD / totalCost * 100 : 0;
    // 今日報酬率＝今日損益÷昨日收盤市值（改版：原本除以總成本，跟大盤漲跌幅不能直接比較）
    const prevVal = totalVal - dayPnlUSD;
    const dayPct = prevVal > 0 ? dayPnlUSD / prevVal * 100 : 0;

    // 格式化：原幣顯示
    const fmtOrig = n => {
      const abs = Math.abs(n);
      if (isUS) return `US$${Math.abs(n) >= 1000 ? (n/1000).toFixed(1)+'K' : n.toFixed(0)}`;
      if (abs >= 1e6) return (n/1e4).toFixed(1)+'萬';
      if (abs >= 1e4) return (n/1e4).toFixed(2)+'萬';
      return n.toFixed(0)+'元';
    };
    // 格式化：台幣換算
    const fmtTWD = n => {
      const abs = Math.abs(n);
      if (abs >= 1e6) return `≈${(n/1e4).toFixed(1)}萬`;
      if (abs >= 1e4) return `≈${(n/1e4).toFixed(2)}萬`;
      return `≈${n.toFixed(0)}元`;
    };
    const fmtV = isUS
      ? n => `${fmtOrig(n)} (${fmtTWD(n * fx)})`  // 損益：USD + 換算台幣
      : n => {
          const abs = Math.abs(n);
          if (abs >= 1e6) return (n/1e4).toFixed(1)+'萬';
          if (abs >= 1e4) return (n/1e4).toFixed(2)+'萬';
          return n.toFixed(0)+'元';
        };

    // 市值/成本顯示原幣
    setText('total-value', fmtOrig(totalVal), 'neutral');
    setText('total-cost', '成本 '+fmtOrig(totalCost), '');
    setText('total-value', fmtV(totalVal), 'neutral');
    setText('total-cost', '成本 '+fmtV(totalCost), '');
    setSignedText('total-pnl', pnlUSD, fmtV);
    setSignedText('total-pnl-pct', roi, v => v.toFixed(2)+'%', true);
    // 今天是否有開過盤（平日）
    const todayIsWeekday = new Date().getDay() >= 1 && new Date().getDay() <= 5;
    const marketOpen = this.activeMarket === 'US' ? this.isUSMarketOpen() : this.isTWMarketOpen();
    const shouldShowDayPnl = hasDayData && (marketOpen || todayIsWeekday);

    if (shouldShowDayPnl) {
      setSignedText('day-pnl', dayPnlUSD, fmtV);
      setSignedText('day-pnl-pct', dayPct, v => v.toFixed(2)+'%', true);
    } else {
      setText('day-pnl', '—', 'neutral');
      setText('day-pnl-pct', todayIsWeekday ? '待更新' : '休市', '');
    }
    setSignedText('total-roi', roi, v => v.toFixed(2)+'%', true);
    setText('stock-count', this.portfolio.length+' 檔持股', '');
    SKY.update(dayPnlUSD, dayPct, shouldShowDayPnl);
    ALLOC.render();
  },

  renderStockList() {
    const list = document.getElementById('stock-list');
    if (!list) return;
    if (!this.portfolio.length) { this._showEmptyPortfolio(); return; }
    list.innerHTML = '';
    // ★ 套用總覽頁的自訂排序（若有設定），維持左右一致
    const order = (typeof Dashboard !== 'undefined') ? Dashboard.getOrder() : [];
    const orderedPortfolio = order.length
      ? [...this.portfolio].sort((a, b) => {
          const ia = order.indexOf(a.code), ib = order.indexOf(b.code);
          if (ia === -1 && ib === -1) return 0;
          if (ia === -1) return 1;
          if (ib === -1) return -1;
          return ia - ib;
        })
      : this.portfolio;
    orderedPortfolio.forEach((s) => {
      const i = this.portfolio.indexOf(s); // 保留原始索引供 selectStock/removeStock 等函式使用
      const price = s.price ?? s.cost;
      const prev  = s.prevClose ?? s.cost;
      const chg   = price - prev;
      const chgPct = prev ? chg / prev * 100 : 0;
      const isUS   = (s.market || APP.activeMarket) === 'US';
      const fx     = isUS ? CURRENCY.toTWD(1) : 1;
      const pnlOrig = (price - s.cost) * s.shares;        // 原幣損益
      const pnlTWD  = pnlOrig * fx;                        // 換算台幣
      const pnlPct  = (price - s.cost) / s.cost * 100;
      const isUp    = chg >= 0;
      const isActive = s.code === this.activeSymbol;
      const sharesDisplay = sharesDisp(s.shares, s.market || APP.activeMarket);

      // 損益：原幣 + 換算台幣
      const fmtPnl = (n, nTWD) => {
        const origStr = isUS
          ? `${n>=0?'+':''}US$${Math.abs(n).toFixed(0)}`
          : (Math.abs(n) >= 10000 ? `${n>=0?'+':''}${(n/10000).toFixed(2)}萬` : `${n>=0?'+':''}${n.toFixed(0)}元`);
        if (isUS) {
          const twdStr = Math.abs(nTWD) >= 10000
            ? `≈${nTWD>=0?'+':''}${(nTWD/10000).toFixed(1)}萬`
            : `≈${nTWD>=0?'+':''}${nTWD.toFixed(0)}元`;
          return `${origStr} (${twdStr})`;
        }
        return origStr;
      };
      const pnlDisplay = fmtPnl(pnlOrig, pnlTWD);

      // 均價顯示
      const costDisplay = isUS ? `均價US$${s.cost}` : `均價$${s.cost}`;

      // 今日漲跌換算台幣（美股才顯示換算）
      const chgTWD = chg * s.shares * fx;
      const chgTWDStr = Math.abs(chgTWD) >= 10000
        ? `≈${chgTWD>=0?'+':''}${(chgTWD/10000).toFixed(1)}萬`
        : `≈${chgTWD>=0?'+':''}${chgTWD.toFixed(0)}元`;
      const sig = SIGNAL.quickEstimate(s);
      const mode = this.getStockMode(s.code); // 長線 or 短線
      // 持有天數
      const daysHeld = s.date ? Math.floor((Date.now() - new Date(s.date).getTime()) / 86400000) : null;
      // 年化報酬
      const annualRoi = daysHeld && daysHeld > 7
        ? ((price/s.cost) ** (365/daysHeld) - 1) * 100
        : null;

      const div = document.createElement('div');
      div.className = 'stock-item' + (isActive ? ' active' : '');
      const nameColorClass = chgColorClass(chg);
      div.innerHTML = `
        <div class="si-main" data-code="${s.code}" data-idx="${i}">
          <div class="si-row1">
            <span class="si-code ${nameColorClass}">${s.code}</span>
            <span class="si-price ${nameColorClass}">
              ${price.toFixed(2)}
              ${Math.abs(price - s.cost) < 0.01 ? '<small style="font-size:9px;color:var(--text-3);font-weight:400"> 暫</small>' : ''}
            </span>
          </div>
          <div class="si-row2">
            <span class="si-name ${nameColorClass}">${s.name}</span>
            <span class="si-shares">${sharesDisplay}</span>
          </div>
          <div class="si-row3">
            <span class="si-cost" onclick="event.stopPropagation();openEditCostModal('${s.code}','${s.market||APP.activeMarket}')" title="點擊手動修改均價">${costDisplay} ✏️</span>
            <span class="${pnlOrig>=0?'up-color':'dn-color'}">${pnlDisplay}(${pnlPct>=0?'+':''}${pnlPct.toFixed(1)}%)</span>
          </div>
          <div class="si-row4">
            ${(() => {
              const isOpen = s.market === 'US' ? APP.isUSMarketOpen() : APP.isTWMarketOpen();
              const todayWeekday = new Date().getDay() >= 1 && new Date().getDay() <= 5;
              const showChg = isOpen || (s.market !== 'US' && todayWeekday);
              if (!showChg) return `<span style="color:var(--text-3);font-size:11px">休市</span>`;
              if (Math.abs(chg) > 0.01) return `<span class="${isUp?'up-color':'dn-color'}">${isUp?'▲':'▼'}${isUS ? `US$${Math.abs(chg).toFixed(2)}` : Math.abs(chg).toFixed(2)} (${Math.abs(chgPct).toFixed(2)}%)${isUS ? ` ${chgTWDStr}` : ''}</span>`;
              return `<span style="color:var(--text-3);font-size:11px">今日 ±0</span>`;
            })()}
            ${daysHeld !== null ? `<span class="si-days">${daysHeld}天${annualRoi!==null?` ${annualRoi>=0?'+':''}${annualRoi.toFixed(0)}%/年`:''}</span>` : ''}
          </div>
          <div style="margin-top:3px;display:flex;align-items:center;gap:5px;flex-wrap:wrap">
            <span class="si-signal-badge ${sig.cls}">${sig.short} ${sig.label}</span>
            <span class="mode-toggle-wrap">
              <button class="mode-btn ${mode==='long'?'active-long':''}" onclick="APP.setStockMode('${s.code}','long')" title="長線分析（6月日線）">長線</button>
              <button class="mode-btn ${mode==='short'?'active-short':''}" onclick="APP.setStockMode('${s.code}','short')" title="短線分析（1月日線）">短線</button>
            </span>
          </div>
        </div>
        <div class="si-actions">
          <button class="si-btn buy" onclick="openBuyModal('${s.code}', ${i})" title="加碼">＋</button>
          <button class="si-btn sell" onclick="openSellStockModal('${s.code}', ${i})" title="賣出">－</button>
          <button class="si-btn edit" onclick="editStockName('${s.code}', ${i})" title="編輯名稱">✎</button>
          <button class="si-btn ${PriceAlert.has(s.code)?'alert-active':''}" onclick="PriceAlert.openModal('${s.code}','${s.market||APP.activeMarket}')" title="到價提醒">🔔</button>
          <button class="si-btn del" onclick="APP.removeStock(${i})" title="移除">✕</button>
        </div>`;
      div.querySelector('.si-main').addEventListener('click', () => goToStock(s.code, i, 'portfolio'));
      list.appendChild(div);
    });
  },

  renderWatchlist() {
    if (typeof SKY !== 'undefined') SKY.renderSwarm(); // 自選股也畫在今日星位上
    const wrap = document.getElementById('watchlist');
    if (!wrap) return;
    if (!this.watchlist.length) { this._showEmptyWatchlist(); return; }
    wrap.innerHTML = '';
    this.watchlist.forEach((s, i) => {
      const price = s.price ?? 0;
      const prev  = s.prevClose ?? price;
      const chg   = price - prev;
      const chgPct = prev ? chg / prev * 100 : 0;
      const isUp  = chg >= 0;
      const sig = price > 0 ? SIGNAL.quickEstimate(s) : null;
      const mode = this.getStockMode(s.code);
      const div = document.createElement('div');
      div.className = 'watch-item';
      div.innerHTML = `
        <div class="wi-left" onclick="goToStock('${s.code}',${i},'watch')">
          <div class="wi-code ${chgColorClass(chg)}">${s.code}</div>
          <div class="wi-name ${chgColorClass(chg)}">${s.name}</div>
          ${sig ? `<div class="wi-signal ${sig.cls}">${sig.short} ${sig.label}</div>` : ''}
        </div>
        <div class="wi-right" onclick="goToStock('${s.code}',${i},'watch')">
          <div class="wi-price ${chgColorClass(chg)}">${price>0?price.toFixed(2):'—'}</div>
          <div class="wi-change">${(() => {
            const isOpen = s.market === 'US' ? APP.isUSMarketOpen() : APP.isTWMarketOpen();
            const todayWeekday = new Date().getDay() >= 1 && new Date().getDay() <= 5;
            const showChg = isOpen || (!( (s.market||'TW')==='US') && todayWeekday);
            if (!showChg) return '<span style="color:var(--text-3);font-size:10px">休市</span>';
            if (price > 0 && Math.abs(chg) > 0.001) return `<span class="${isUp?'up-color':'dn-color'}">${isUp?'+':''}${chgPct.toFixed(2)}%</span>`;
            return '';
          })()}</div>
        </div>
        <div class="wi-modes">
          <button class="mode-btn ${mode==='long'?'active':''}" onclick="APP.setStockMode('${s.code}','long');APP.renderWatchlist();" title="長線">長</button>
          <button class="mode-btn ${mode==='short'?'active':''}" onclick="APP.setStockMode('${s.code}','short');APP.renderWatchlist();" title="短線">短</button>
        </div>
        <button class="watch-del" onclick="APP.removeWatch(${i})">✕</button>`;
      wrap.appendChild(div);
    });
  },

  async selectStock(code, idx, source) {
    this.activeSymbol = code;
    this.activeIdx = idx;
    this._source = source;
    localStorage.setItem(this.activeMarket === 'US' ? 'ussa-last-stock' : 'twsa-last-stock', code);
    if (typeof NAV !== 'undefined') NAV.refreshSwitch();

    // ★ 修正：歷史相似情境比對面板如果保持展開狀態切換股票，不會自動重新計算，
    // 會殘留上一支股票的舊數字誤導使用者。切換股票時強制收合+清空，逼使用者重新點開才會看到新資料。
    const analogBody = document.getElementById('analog-body');
    const analogHint = document.getElementById('analog-toggle-hint');
    if (analogBody) { analogBody.style.display = 'none'; analogBody.innerHTML = ''; }
    if (analogHint) analogHint.textContent = '點擊展開';

    const s = source === 'portfolio' ? this.portfolio[idx] : this.watchlist[idx];
    if (s) {
      const price = s.price ?? 0;
      const prev  = s.prevClose ?? price;
      const chg = price - prev;
      const chgPct = prev ? chg/prev*100 : 0;
      const nameEl0 = document.getElementById('chart-name');
      if (nameEl0) { nameEl0.textContent = `${s.name} ${s.code}`; nameEl0.className = 'chart-stock-name ' + chgColorClass(chg); }
      const priceEl0 = document.getElementById('chart-price');
      if (priceEl0) { priceEl0.textContent = price > 0 ? price.toFixed(2) : '—'; priceEl0.className = 'chart-price ' + (price > 0 ? chgColorClass(chg) : ''); }
      const changeEl = document.getElementById('chart-change');
      const isMarketOpen = s.market === 'US' ? APP.isUSMarketOpen() : APP.isTWMarketOpen();
      const todayWeekday = new Date().getDay() >= 1 && new Date().getDay() <= 5;
      const showChg = isMarketOpen || (s.market !== 'US' && todayWeekday);
      if (!showChg) {
        changeEl.textContent = `+0.00 (${APP.closedWord()})`;
        changeEl.className = 'chart-change neutral';
      } else if (price > 0 && Math.abs(chg) < 0.01) {
        changeEl.textContent = isMarketOpen ? '+0.00 (待成交)' : `+0.00 (${APP.closedWord()})`;
        changeEl.className = 'chart-change neutral';
      } else {
        changeEl.textContent = price > 0 ? `${chg>=0?'+':''}${chg.toFixed(2)} (${chgPct>=0?'+':''}${chgPct.toFixed(2)}%)` : '';
        changeEl.className = 'chart-change ' + (chg >= 0 ? 'up-color' : 'dn-color');
      }
      this._renderDetailExt(); // 美股盤前／盤後價
    }

    // ★ 問題1: 立刻更新 active 樣式，不重建整個清單
    document.querySelectorAll('#stock-list .stock-item').forEach(el => {
      const elCode = el.querySelector('.si-main')?.dataset.code;
      if (elCode === code) {
        el.classList.add('active');
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        el.classList.remove('active');
      }
    });

    // ★ 有快取 → 立刻更新整個分析面板（不等 K 線載入）
    const hasCached = !!ANALYSIS._cache[code];
    if (hasCached) {
      ANALYSIS.lastSymbol = code;
      ANALYSIS.lastInd = ANALYSIS._cache[code]?.ind || null;
      ANALYSIS.lastData = ANALYSIS._cache[code]?.candles || [];
      const ind = ANALYSIS.lastInd;
      const candles = ANALYSIS.lastData;
      if (ind) {
        ANALYSIS._updateIndicatorCards(ind);
        ANALYSIS._updateSignals(ind, candles);
        ANALYSIS._updatePatterns(ind, candles);
        ANALYSIS._updateSellEngine(ind);
        ANALYSIS._updateInfoGrid(ind);
        if (candles && candles.length) {
          CHART.drawMACD(candles);
          CHART.drawKD(candles);
        }
        ORDER.calcSingle();
      }
    } else {
      const sigAction = document.getElementById('sig-action');
      if (sigAction) { sigAction.textContent = '分析中...'; sigAction.style.color = 'var(--text-3)'; }
      const sigDesc = document.getElementById('sig-action-desc');
      if (sigDesc) sigDesc.innerHTML = '';
      const sellHint = document.getElementById('sig-sell-hint');
      if (sellHint) sellHint.style.display = 'none';
    }

    this.renderStockList();

    const activePeriod = document.querySelector('.period-btn.active')?.dataset.period ?? '1d';
    const requestedCode = code;
    await CHART.load(code, activePeriod);
    DETAIL.renderAside();

    if (this.activeSymbol !== requestedCode) return;

    // ★ K 線載入後，重新取最新 quote（可能已從 K 線資料更新）
    const freshQuote = DATA.priceStore[code];
    if (freshQuote?.price) {
      const s2 = this.portfolio.find(x => x.code === code) || this.watchlist.find(x => x.code === code);
      if (s2) {
        s2.price = freshQuote.price;
        s2.prevClose = freshQuote.prevClose ?? s2.prevClose;
      }
      // 更新頂部大價格顯示
      const priceEl = document.getElementById('chart-price');
      const chg = freshQuote.price - (freshQuote.prevClose ?? freshQuote.price);
      const chgPct = freshQuote.prevClose ? chg / freshQuote.prevClose * 100 : 0;
      if (priceEl) { priceEl.textContent = freshQuote.price.toFixed(2); priceEl.className = 'chart-price ' + chgColorClass(chg); }
      const nameElFresh = document.getElementById('chart-name');
      if (nameElFresh) nameElFresh.className = 'chart-stock-name ' + chgColorClass(chg);
      const changeEl = document.getElementById('chart-change');
      if (changeEl) {
        if (Math.abs(chg) < 0.01) {
          changeEl.textContent = `+0.00 (${APP.closedWord()})`;
          changeEl.className = 'chart-change neutral';
        } else {
          changeEl.textContent = `${chg>=0?'+':''}${chg.toFixed(2)} (${chgPct>=0?'+':''}${chgPct.toFixed(2)}%)`;
          changeEl.className = 'chart-change ' + (chg >= 0 ? 'up-color' : 'dn-color');
        }
      }
    }

    ORDER.calcSingle();
    this.renderStockList();
  },

  getActiveStock() {
    if (!this.activeSymbol) return null;
    return this.portfolio.find(s => s.code === this.activeSymbol) ||
           this.watchlist.find(s => s.code === this.activeSymbol) || null;
  },

  // 每股分析模式：long（長線）或 short（短線），預設長線
  _stockModes: JSON.parse(localStorage.getItem('twsa-modes') || '{}'),

  getStockMode(code) {
    return this._stockModes[code] || 'long';
  },

  setStockMode(code, mode) {
    this._stockModes[code] = mode;
    localStorage.setItem('twsa-modes', JSON.stringify(this._stockModes));
    // 清除快取，強制重新分析
    delete ANALYSIS._cache[code];
    // 重新分析
    CHART.runAnalysisForSymbol(code, mode);
    // 更新按鈕狀態
    this.renderStockList();
    this._renderSignalOverview();
    if (typeof Dashboard !== 'undefined') Dashboard.refreshSignals();
    if (code === this.activeSymbol && typeof DETAIL !== 'undefined') DETAIL.renderAside();
  },

  // 問題4: 開網頁後在背景依序分析所有持股和自選清單
  async _backgroundAnalyzeAll() {
    const all = [
      ...this.portfolio.map(s => ({ code: s.code, source: 'portfolio' })),
      ...this.watchlist.map(s => ({ code: s.code, source: 'watch' })),
    ];
    for (const item of all) {
      if (ANALYSIS._cache[item.code]) continue; // 已有快取就跳過
      const mode = this.getStockMode(item.code);
      const period = CHART.ANALYSIS_PERIODS[mode] || '6mo';
      try {
        const data = await DATA.fetchHistory(item.code, period);
        if (data.length >= 15) {
          const ind = ANALYSIS._calcIndicators(data);
          ANALYSIS._cache[item.code] = { ind, candles: data };
          // 問題2/4: 若此股票正在顯示，立刻更新下方分析面板
          if (item.code === this.activeSymbol) {
            ANALYSIS.lastSymbol = item.code;
            ANALYSIS.lastInd = ind;
            ANALYSIS.lastData = data;
            ANALYSIS._updateIndicatorCards(ind);
            ANALYSIS._updateSignals(ind, data);
            ANALYSIS._updatePatterns(ind, data);
            ANALYSIS._updateSellEngine(ind);
            ANALYSIS._updateInfoGrid(ind);
            CHART.drawMACD(data);
            CHART.drawKD(data);
          }
        }
      } catch(e) { /* 靜默失敗 */ }
      await new Promise(r => setTimeout(r, 800)); // 每支間隔 800ms 避免 API 限速
    }
    this.renderStockList();
    this._renderSignalOverview();
    showToast('所有持股分析完成');
  },

  removeStock(idx) {
    if (!confirm(`確定要移除 ${this.portfolio[idx]?.name}？`)) return;
    const s = this.portfolio.splice(idx, 1)[0];
    this.save(); this.renderAll();
    if (s.code === this.activeSymbol) { this.activeSymbol = ''; document.getElementById('chart-name').textContent = '請選擇股票'; }
    showToast(`已移除 ${s.name}`);
  },

  removeWatch(idx) {
    const s = this.watchlist.splice(idx, 1)[0];
    this.save(); this.renderWatchlist();
    showToast(`已移除 ${s.name}`);
  },

  _setupTabs() {
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        btn.closest('.tab-nav').querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const pane = btn.dataset.tab;
        btn.closest('.card')?.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
        document.getElementById(`pane-${pane}`)?.classList.add('active');
        if (pane === 'tech' && CHART.currentData.length) { CHART.drawMACD(CHART.currentData); CHART.drawKD(CHART.currentData); }
        if (pane === 'pie') { setTimeout(() => PIE.render(), 50); }
      });
    });
  },

  _setupMainTabs() {
    document.querySelectorAll('.main-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.main-tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('.main-tab-pane').forEach(p => p.classList.remove('active'));
        const target = document.getElementById(`mtab-${btn.dataset.mtab}`);
        if (target) target.classList.add('active');
        const mt = btn.dataset.mtab;
        if (mt === 'goal') GOALS.updateDashboard();
        if (mt === 'trades') TRADES.render();
        if (mt === 'signals') this._renderSignalOverview();
      });
    });
  },

  _initMarketSwitch() {
    document.querySelectorAll('.market-switch-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.market === this.activeMarket);
      btn.addEventListener('click', () => this.switchMarket(btn.dataset.market));
    });
    // 更新 logo 文字
    const logoSpan = document.querySelector('.logo span');
    if (logoSpan) logoSpan.textContent = '股票 Agent';
    // 初始化大盤列顯示
    const twBar = document.getElementById('tw-market-bar');
    const usBar = document.getElementById('us-market-bar');
    if (twBar) twBar.style.display = this.activeMarket === 'US' ? 'none' : '';
    if (usBar) usBar.style.display = this.activeMarket === 'US' ? '' : 'none';
    // 美股模式時立即抓大盤
    if (this.activeMarket === 'US') DATA.fetchUSIndexes();
  },

  _loadSettings() {
    const s = this.settings;
    // ★ 修正：之前這裡會整個蓋掉 proxies[0]（我們自己可靠的Worker），
    // 只要自訂代理存過一次壞值，就會永久蓋掉可靠的預設值，沒有任何防呆。
    // 改成把自訂代理「加進清單」當額外備援，不要取代掉可靠的預設代理。
    if (s.corsProxy && !DATA.proxies.includes(s.corsProxy)) DATA.proxies.push(s.corsProxy);
  },

  exportData() {
    const data = { portfolio:this.portfolio, watchlist:this.watchlist, trades:TRADES.get(), goals:GOALS.get(), history:JSON.parse(localStorage.getItem('twsa-value-history')||'[]'), exportedAt:new Date().toISOString() };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type:'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `twsa-backup-${new Date().toISOString().split('T')[0]}.json`;
    a.click(); URL.revokeObjectURL(url);
    showToast('資料已匯出');
  },

  importData(file) {
    const reader = new FileReader();
    reader.onload = e => {
      try {
        const data = JSON.parse(e.target.result);
        if (data.portfolio) this.portfolio = data.portfolio;
        if (data.watchlist) this.watchlist = data.watchlist;
        if (data.trades) localStorage.setItem('twsa-trades', JSON.stringify(data.trades));
        if (data.goals) GOALS.save(data.goals);
        if (data.history) localStorage.setItem('twsa-value-history', JSON.stringify(data.history));
        this.save(); this.renderAll(); TRADES.render(); GOALS.updateDashboard();
        showToast('資料已匯入');
      } catch(err) { showToast('匯入失敗，請確認檔案格式'); }
    };
    reader.readAsText(file);
  },
};

// ── Global functions ──────────────────────────────────
async function refreshAll() {
  const btn = document.querySelector('.icon-btn[onclick="refreshAll()"]');
  if (btn) btn.classList.add('spinning');
  try {
    // ★ 修正：之前只更新價格文字，K線快取（20分鐘）不會被強制清掉，
    // 總覽/績效/日曆頁面也完全沒被處理到，點了跟沒點一樣。
    // 現在強制清空相關K線快取，並依目前所在的頁面做對應的完整刷新。
    const allCodes = [...new Set([...APP.portfolio.map(s=>s.code), ...APP.watchlist.map(s=>s.code)])];
    allCodes.forEach(code => { delete DATA.histCache[`${code}_1d`]; delete DATA.histCache[`${code}_mini`]; });

    await APP.refreshPrices(true);

    const dashVisible = document.getElementById('dashboard-content')?.style.display !== 'none';
    const perfVisible  = document.getElementById('performance-content')?.style.display !== 'none';
    const calVisible   = document.getElementById('calendar-page-content')?.style.display !== 'none';

    if (dashVisible) {
      await Dashboard.render();
    } else if (perfVisible) {
      await Performance.render();
    } else if (calVisible) {
      await TradeCalendar.render();
    } else if (APP.activeSymbol) {
      delete DATA.histCache[`${APP.activeSymbol}_${CHART.currentPeriod}`];
      await CHART.load(APP.activeSymbol, CHART.currentPeriod);
    }
    showToast('已重新整理');
  } finally {
    if (btn) btn.classList.remove('spinning');
  }
}
function openSettings() {
  document.getElementById('settings-modal')?.classList.add('show');
  document.getElementById('settings-btn')?.classList.add('active');
  SYNC.updateStatus();
  { const el = document.getElementById('fee-discount'); const d = APP.settings?.feeDiscount; if (el) el.value = d > 0 ? d : 10; }
}
function runAnalysis() {
  const code = APP.activeSymbol;
  if (!code) { showToast('請先選擇股票'); return; }
  // ★ 重新分析用長短線模式對應的週期，不用 K 線顯示的資料
  // 這樣和長短線按鈕的分析完全一致
  const mode = APP.getStockMode(code);
  delete ANALYSIS._cache[code]; // 清除快取，強制重新分析
  CHART.runAnalysisForSymbol(code, mode);
  showToast(`重新分析中（${mode === 'short' ? '短線 1月' : '長線 6月'}日線）`);
}
function calcOrder() { ORDER.calcSingle(); }
function calcPortfolio() { ORDER.calcPortfolio(); }
function openAddModal() {
  const isUS = APP.activeMarket === 'US';
  // 標題
  const title = document.getElementById('add-modal-title');
  if (title) title.textContent = isUS ? '新增美股持股' : '新增持股';
  // 代號 placeholder
  const codeEl = document.getElementById('m-code');
  if (codeEl) codeEl.placeholder = isUS ? 'AAPL' : '2330';
  // 均價 label
  const costLabel = document.getElementById('m-cost-label');
  if (costLabel) costLabel.innerHTML = isUS ? '成交均價（USD/股）<span class="required">*</span>' : '成交均價（元/股）<span class="required">*</span>';
  // 說明
  const note = document.getElementById('add-modal-note');
  if (note) note.textContent = isUS
    ? '輸入美股代號（如 AAPL、NVDA），支援零股。已持有相同代號→自動加權合併均價。'
    : '股數填實際持有股數（零股支援）。已持有相同代號→自動加權合併均價。';
  document.getElementById('add-modal')?.classList.add('show');
}

function openWatchlistModal() { openWatchModal(); }

function openWatchModal() {
  const isUS = APP.activeMarket === 'US';
  const title = document.getElementById('watch-modal-title');
  if (title) title.textContent = isUS ? '新增美股自選' : '新增自選股';
  const codeEl = document.getElementById('w-code');
  if (codeEl) codeEl.placeholder = isUS ? 'TSLA' : '6505';
  document.getElementById('watch-modal')?.classList.add('show');
}
function openEditTrade(id) {
  const t = TRADES.getById(id);
  if (!t) return;
  const modal = document.getElementById('edit-trade-modal');
  modal._tradeId = id;
  document.getElementById('et-code').value   = t.code;
  document.getElementById('et-action').value = t.action === 'buy' ? '買進' : '賣出';
  document.getElementById('et-shares').value = t.shares;
  document.getElementById('et-price').value  = t.price;
  document.getElementById('et-date').value   = t.date || '';
  document.getElementById('et-fee').value    = t.fee || 0;
  const pr = document.getElementById('et-pnl-row');
  if (pr) { pr.style.display = t.action === 'sell' ? '' : 'none'; document.getElementById('et-pnl').value = t.realizedPnl != null ? Math.round(t.realizedPnl) : ''; }
  const tIsUS = (t.market || 'TW') === 'US';
  const note = document.getElementById('et-note');
  if (note) note.textContent = tIsUS
    ? '修改後將重新計算美股持股均價，請確認數字正確。'
    : '修改後將重新計算持股均價，請確認數字正確。';
  modal.classList.add('show');
}

function saveEditTrade() {
  const modal = document.getElementById('edit-trade-modal');
  const id = modal._tradeId;
  const shares = parseFloat(document.getElementById('et-shares').value);
  const price  = parseFloat(document.getElementById('et-price').value);
  const date   = document.getElementById('et-date').value;
  const fee    = parseFloat(document.getElementById('et-fee').value) || 0;
  if (!shares || !price) { showToast('請填寫股數和價格'); return; }
  const upd = { shares, price, date, fee };
  const pnlRaw = document.getElementById('et-pnl')?.value;
  if (document.getElementById('et-pnl-row')?.style.display !== 'none' && pnlRaw !== '' && !isNaN(parseFloat(pnlRaw))) { upd.realizedPnl = parseFloat(pnlRaw); const ap = Math.abs(upd.realizedPnl); upd.note = `損益${upd.realizedPnl >= 0 ? '+' : '-'}${ap >= 10000 ? (ap / 10000).toFixed(2) + '萬' : ap.toFixed(0) + '元'}`; }
  TRADES.update(id, upd);
  TRADES.recalcPortfolio();
  closeModal('edit-trade-modal');
  TRADES.render();
  APP.renderAll();
  PIE.render();
  showToast('交易紀錄已更新，持股重新計算完成');
}

function deleteTradeConfirm() {
  const modal = document.getElementById('edit-trade-modal');
  const id = modal._tradeId;
  const t = TRADES.getById(id);
  if (!t) return;
  if (!confirm(`確定刪除這筆交易？\n${t.action==='buy'?'買進':'賣出'} ${t.code} ${t.shares}股 @ $${t.price}`)) return;
  TRADES.delete(id);
  TRADES.recalcPortfolio();
  closeModal('edit-trade-modal');
  TRADES.render();
  APP.renderAll();
  PIE.render();
  showToast('交易已刪除，持股重新計算完成');
}

function openAddTradeModal() {
  const modal = document.getElementById('add-trade-modal');
  document.getElementById('at-market').value = APP.activeMarket;
  document.getElementById('at-action').value = 'buy';
  document.getElementById('at-code').value = '';
  document.getElementById('at-name').value = '';
  document.getElementById('at-shares').value = '';
  document.getElementById('at-price').value = '';
  document.getElementById('at-date').value = new Date().toISOString().slice(0,10);
  document.getElementById('at-fee').value = 0;
  modal.classList.add('show');
}

function saveAddTrade() {
  const market = document.getElementById('at-market').value;
  const action = document.getElementById('at-action').value;
  const code   = document.getElementById('at-code').value.trim().toUpperCase();
  let name     = document.getElementById('at-name').value.trim();
  const shares = parseFloat(document.getElementById('at-shares').value);
  const price  = parseFloat(document.getElementById('at-price').value);
  const date   = document.getElementById('at-date').value;
  const fee    = parseFloat(document.getElementById('at-fee').value) || 0;

  if (!code || !shares || !price || !date) { showToast('請填寫代號、股數、成交價、日期'); return; }
  if (!name) name = code;

  TRADES.add({ date, code, name, action, shares, price, fee, market });
  TRADES.recalcPortfolio();
  closeModal('add-trade-modal');
  APP.renderAll();
  PIE.render();
  TRADES.render();
  showToast(`已新增交易：${action==='buy'?'買進':'賣出'} ${code} ${shares}股 @ ${price}`);
}

function openEditCostModal(code, market) {
  const list = market === 'US' ? APP._usPortfolio : APP._twPortfolio;
  const s = list.find(x => x.code === code);
  if (!s) return;
  const modal = document.getElementById('edit-cost-modal');
  modal._code = code;
  modal._market = market;
  document.getElementById('ec-code').value = code + '（' + s.name + '）';
  document.getElementById('ec-current').value = (market === 'US' ? 'US$' : '$') + s.cost;
  document.getElementById('ec-new-cost').value = s.cost;
  modal.classList.add('show');
}

function saveEditCost() {
  const modal = document.getElementById('edit-cost-modal');
  const code = modal._code, market = modal._market;
  const newCost = parseFloat(document.getElementById('ec-new-cost').value);
  if (!newCost || newCost <= 0) { showToast('請輸入有效均價'); return; }
  const list = market === 'US' ? APP._usPortfolio : APP._twPortfolio;
  const s = list.find(x => x.code === code);
  if (!s) return;
  s.cost = newCost;
  APP.save();
  APP.renderAll();
  PIE.render();
  closeModal('edit-cost-modal');
  showToast(`${code} 均價已更新為 ${market==='US'?'US$':'$'}${newCost}`);
}

// 側邊欄點擊股票：若目前不在個股詳細畫面，先切過去再選股
// 依漲跌方向回傳顏色class：漲=紅、跌=綠、平盤=不上色（維持預設白色）
function chgColorClass(chg) {
  if (chg == null || Math.abs(chg) < 0.001) return '';
  return chg > 0 ? 'up-color' : 'dn-color';
}

function goToStock(code, idx, source) {
  const detailEl = document.getElementById('detail-content');
  if (detailEl && detailEl.style.display === 'none') {
    showMainView('detail');
  }
  APP.selectStock(code, idx, source);
  setTimeout(() => CHART.draw(), 80);
}

function closeModal(id) {
  document.getElementById(id)?.classList.remove('show');
  if (id === 'settings-modal') document.getElementById('settings-btn')?.classList.remove('active');
}
function runRecommend() { RECOMMEND.run(); }

function openBuyModal(code, idx) {
  const s = APP.portfolio[idx];
  if (!s) return;
  const isUS = APP.activeMarket === 'US';
  document.getElementById('buy-code').value = s.code;
  document.getElementById('buy-name').value = s.name;
  document.getElementById('buy-price').value = s.price?.toFixed(2) || s.cost;
  // 調整 label 和說明
  const priceLabel = document.getElementById('buy-price-label');
  if (priceLabel) priceLabel.innerHTML = isUS
    ? '成交價（USD/股）<span class="required">*</span>'
    : '成交價（元/股）<span class="required">*</span>';
  const note = document.getElementById('buy-modal-note');
  if (note) note.textContent = isUS
    ? '加碼後均價自動加權計算。美股一般無手續費，已自動記錄。'
    : '加碼後均價自動加權計算。手續費依設定的折扣自動計入紀錄（最低 $20）。';
  document.getElementById('buy-modal')?.classList.add('show');
  document.getElementById('buy-modal')._idx = idx;
}

function openSellStockModal(code, idx) {
  const s = APP.portfolio[idx];
  if (!s) return;
  const isUS = APP.activeMarket === 'US';
  document.getElementById('sell-code').value = s.code;
  document.getElementById('sell-name').value = s.name;
  document.getElementById('sell-price').value = s.price?.toFixed(2) || s.cost;
  document.getElementById('sell-max').textContent = `最多 ${s.shares} 股`;
  // 調整 label 和說明
  const priceLabel = document.getElementById('sell-price-label');
  if (priceLabel) priceLabel.innerHTML = isUS
    ? '賣出價格（USD/股）<span class="required">*</span>'
    : '賣出價格（元/股）<span class="required">*</span>';
  const note = document.getElementById('sell-modal-note');
  if (note) note.textContent = isUS
    ? '美股一般無交易稅，僅計算手續費（各券商不同，預設$0）。'
    : '手續費、交易稅、成本已自動帶入，可直接改成券商的實際數字。損益 ＝ 賣出金額 − 手續費 − 交易稅 − 買進成本。';
  const sm = document.getElementById('sell-modal');
  sm._idx = idx; sm._code = s.code; sm._isUS = isUS;
  sm._feeTouched = false; sm._taxTouched = false; sm._costTouched = false; sm._avgCost = s.cost;
  ['sell-fee', 'sell-tax'].forEach(id => { const el = document.getElementById(id); if (el) el.closest('.form-group').style.display = isUS ? 'none' : ''; });
  updateSellCost();
  sm.classList.add('show');
}
// 依股數／價格自動帶入手續費與交易稅；使用者手動改過的欄位不再被覆蓋
function updateSellCost() {
  const sm = document.getElementById('sell-modal');
  if (!sm || sm._isUS) return;
  const v = (parseFloat(document.getElementById('sell-shares')?.value) || 0) * (parseFloat(document.getElementById('sell-price')?.value) || 0);
  const f = document.getElementById('sell-fee'), t = document.getElementById('sell-tax');
  if (f && !sm._feeTouched) f.value = v > 0 ? calcFee(v) : '';
  if (t && !sm._taxTouched) t.value = v > 0 ? calcTax(v, sm._code) : '';
  const c = document.getElementById('sell-cost');
  if (c && !sm._costTouched) { const sh = parseFloat(document.getElementById('sell-shares')?.value) || 0; c.value = sh > 0 ? +(sm._avgCost * sh).toFixed(sm._isUS ? 2 : 0) : ''; }
  // 即時預估淨損益
  const box = document.getElementById('sell-pnl-preview');
  if (box) {
    const fee = sm._isUS ? 0 : (parseFloat(f?.value) || 0) + (parseFloat(t?.value) || 0);
    const cost = parseFloat(c?.value) || 0;
    if (v > 0 && cost > 0) {
      const pnl = v - fee - cost;
      box.innerHTML = `預估淨損益 <strong class="num ${pnl >= 0 ? 'up' : 'dn'}">${pnl >= 0 ? '+' : '−'}${Math.abs(pnl).toLocaleString('zh-TW', { maximumFractionDigits: sm._isUS ? 2 : 0 })}</strong>`;
    } else box.textContent = '';
  }
}

function addStock() {
  const code   = document.getElementById('m-code')?.value.trim().toUpperCase();
  let   name   = document.getElementById('m-name')?.value.trim();
  const shares = parseFloat(document.getElementById('m-shares')?.value);
  const cost   = parseFloat(document.getElementById('m-cost')?.value);
  const date   = document.getElementById('m-date')?.value || '';
  if (!code || !shares || !cost) { showToast('請填寫必填欄位（代號、股數、均價）'); return; }
  if (!name || name === code) name = code;
  const isUS = APP.activeMarket === 'US';
  const existing = APP.portfolio.find(s => s.code === code);
  if (existing) {
    const totalShares = existing.shares + shares;
    existing.cost = +((existing.cost * existing.shares + cost * shares) / totalShares).toFixed(4);
    existing.shares = +totalShares.toFixed(0);
  } else {
    APP.portfolio.push({ code, name, shares, cost, date, price: cost, prevClose: cost, market: isUS ? 'US' : 'TW' });
  }
  // 台股才計算手續費，美股預設0
  const fee = isUS ? 0 : calcFee(cost * shares);
  TRADES.add({ date: date||new Date().toISOString().split('T')[0], code, name, action:'buy', shares, price:cost, fee, market: isUS ? 'US' : 'TW' });
  APP.save(); APP.renderAll(); PIE.render(); closeModal('add-modal');
  Dashboard.showNew(code, false);
  showToast(`已新增 ${name} (${code}) × ${shares}股，分析中…`);
  ['m-code','m-name','m-shares','m-cost'].forEach(id => { const el = document.getElementById(id); if(el) el.value = ''; });
  DATA.fetchQuote(code).then(q => {
    const s = APP.portfolio.find(x => x.code === code);
    if (s && q.ok) {
      if (q.price) { s.price = q.price; s.prevClose = q.prevClose; }
      if (q.name && q.name !== code && (s.name === code || !s.name)) s.name = q.name;
      APP.save(); APP.renderAll(); PIE.render();
      Dashboard._updateRowPrice(code);
    }
  });
}

function confirmBuy() {
  const modal = document.getElementById('buy-modal');
  const idx = modal._idx;
  const s = APP.portfolio[idx];
  if (!s) return;
  const shares = parseFloat(document.getElementById('buy-shares')?.value);
  const price  = parseFloat(document.getElementById('buy-price')?.value);
  const date   = document.getElementById('buy-date')?.value || new Date().toISOString().split('T')[0];
  if (!shares || !price) { showToast('請填寫股數和價格'); return; }
  const totalShares = s.shares + shares;
  s.cost = +((s.cost * s.shares + price * shares) / totalShares).toFixed(4);
  s.shares = +totalShares.toFixed(0);
  const isUS = APP.activeMarket === 'US';
  const fee = isUS ? 0 : calcFee(price * shares);
  TRADES.add({ date, code:s.code, name:s.name, action:'buy', shares, price, fee, market: isUS ? 'US' : 'TW' });
  APP.save(); APP.renderAll(); PIE.render(); closeModal('buy-modal');
  showToast(`${s.name} 加碼 ${shares}股 @ ${isUS?'$':'NT$'}${price}，新均價 ${isUS?'$':'NT$'}${s.cost.toFixed(2)}`);
}

// 台股證交稅：ETF(00開頭代碼) 0.1%，一般股票 0.3%
// 台股手續費：0.1425% × 券商折扣（設定裡的「手續費折扣」，單位：折，預設 10 折），最低 $20
function calcFee(tradeValue) {
  const d = parseFloat(APP.settings?.feeDiscount);
  const disc = d > 0 && d <= 10 ? d / 10 : 1;
  return Math.max(20, Math.round(tradeValue * 0.001425 * disc));
}
// 台股證交稅：券商為無條件捨去
function calcTax(tradeValue, code) {
  return Math.floor(tradeValue * sellTaxRate(code));
}
function isTWETF(code) {
  return /^00\d{2,4}$/.test(code);
}
function sellTaxRate(code) {
  return isTWETF(code) ? 0.001 : 0.003;
}

function confirmSell() {
  const modal = document.getElementById('sell-modal');
  const idx = modal._idx;
  const s = APP.portfolio[idx];
  if (!s) return;
  const shares = parseFloat(document.getElementById('sell-shares')?.value);
  const price  = parseFloat(document.getElementById('sell-price')?.value);
  const date   = document.getElementById('sell-date')?.value || new Date().toISOString().split('T')[0];
  if (!shares || !price) { showToast('請填寫股數和賣出價格'); return; }
  if (shares > s.shares) { showToast(`超過持股數量（最多 ${s.shares} 股）`); return; }
  const isUS = APP.activeMarket === 'US';
  const tradeValue = price * shares;
  // 台股：手續費 0.1425% + 交易稅（ETF 0.1% / 一般股票 0.3%）；美股：無費用
  // 手續費、交易稅可在賣出視窗手動改成券商的實際數字；沒填就用自動計算
  const feeIn = document.getElementById('sell-fee')?.value, taxIn = document.getElementById('sell-tax')?.value;
  const sellTax = isUS ? 0 : (taxIn !== '' && taxIn != null && !isNaN(parseFloat(taxIn)) ? parseFloat(taxIn) : calcTax(tradeValue, s.code));
  const fee     = isUS ? 0 : (feeIn !== '' && feeIn != null && !isNaN(parseFloat(feeIn)) ? parseFloat(feeIn) : calcFee(tradeValue));
  const totalFee = fee + sellTax;
  const costIn = parseFloat(document.getElementById('sell-cost')?.value);
  const cost = !isNaN(costIn) && costIn >= 0 ? costIn : s.cost * shares;
  const pnl = +(tradeValue - totalFee - cost).toFixed(2); // 淨損益：已扣手續費與交易稅
  const currency = isUS ? 'USD' : 'NT$';
  const pnlDisplay = isUS
    ? `$${Math.abs(pnl).toFixed(2)} USD`
    : Math.abs(pnl) >= 10000 ? `${(Math.abs(pnl)/10000).toFixed(2)}萬` : `${Math.abs(pnl).toFixed(0)}元`;
  // 持有天數：用該股最早的買進紀錄日期估算（若有）
  const holdDays = s.date ? Math.floor((new Date(date) - new Date(s.date)) / 86400000) : null;
  TRADES.add({ date, code:s.code, name:s.name, action:'sell', shares, price, fee:totalFee, note:`損益${pnl>=0?'+':''}${pnlDisplay}`, market: isUS ? 'US' : 'TW', realizedPnl: pnl, holdDays });
  s.shares = +(s.shares - shares).toFixed(0);
  if (s.shares <= 0) { APP.portfolio.splice(idx, 1); if (APP.activeSymbol === s.code) APP.activeSymbol = ''; }
  APP.save(); APP.renderAll(); PIE.render(); closeModal('sell-modal'); TRADES.render();
  const feeText = totalFee > 0 ? `（稅費$${totalFee}）` : '';
  showToast(`${s.name} 賣出 ${shares}股 @ ${currency}${price}，${pnl>=0?'獲利':'虧損'}${pnlDisplay}${feeText}`);
}

function editStockName(code, idx) {
  const s = APP.portfolio[idx];
  if (!s) return;
  const newName = prompt(`編輯 ${code} 的顯示名稱：`, s.name);
  if (newName !== null && newName.trim()) {
    s.name = newName.trim();
    APP.save(); APP.renderAll();
    showToast(`已更新：${code} → ${s.name}`);
  }
}

function autoFetchStockName(code, targetId) {
  code = (code || '').trim().toUpperCase();
  const nameEl = document.getElementById(targetId);
  if (!nameEl) return;
  const isUS = APP.activeMarket === 'US';
  // 台股最少4碼才觸發，美股最少1碼
  const minLen = isUS ? 1 : 4;
  if (code.length < minLen) return;
  clearTimeout(autoFetchStockName._timer);
  autoFetchStockName._timer = setTimeout(async () => {
    nameEl.placeholder = '抓取中…';
    const manual = isUS ? '請手動輸入公司名稱' : '請手動輸入名稱';
    try {
      const r = await DATA.lookupName(code);
      // 使用者在等待期間改了代號就不要蓋掉
      const codeEl = nameEl.closest('.modal, form, body').querySelector('input[oninput*="autoFetchStockName"]');
      if (codeEl && codeEl.value.trim().toUpperCase() !== code) return;
      if (r.name) {
        nameEl.placeholder = r.name;
        // 欄位是空的、只填了代號，或是上一次自動帶入的值，才覆寫；使用者自己打的不動
        if (!nameEl.value || nameEl.value === code || nameEl.value === nameEl.dataset.auto) {
          nameEl.value = r.name; nameEl.dataset.auto = r.name;
        }
      } else nameEl.placeholder = manual;
    } catch(e) { nameEl.placeholder = manual; }
  }, 500);
}

function addWatchlist() {
  const code = document.getElementById('w-code')?.value.trim().toUpperCase();
  let name = document.getElementById('w-name')?.value.trim();
  if (!code) { showToast('請填寫股票代號'); return; }
  if (!name) name = code; // 允許空名稱，用代號暫代
  if (APP.watchlist.find(x => x.code === code)) { showToast('已存在於自選清單'); return; }
  APP.watchlist.push({ code, name, price:0, prevClose:0, market: APP.activeMarket === 'US' ? 'US' : 'TW' });
  APP.save(); APP.renderWatchlist(); closeModal('watch-modal');
  Dashboard.showNew(code, true);
  showToast(`已加入自選：${name}，分析中…`);
  document.getElementById('w-code').value = '';
  document.getElementById('w-name').value = '';
  DATA.fetchQuote(code).then(q => {
    const s = APP.watchlist.find(x => x.code === code);
    if (s && q.ok) {
      if (q.price) { s.price = q.price; s.prevClose = q.prevClose; }
      if (q.name && q.name !== code && (s.name === code || !s.name)) s.name = q.name;
      APP.save();
      APP.renderWatchlist();
      Dashboard._updateRowPrice(code);
    }
  });
}

function saveSettings(keepOpen) {
  const s = APP.settings;
  s.corsProxy   = document.getElementById('cors-proxy')?.value.trim();
  { const d = parseFloat(document.getElementById('fee-discount')?.value); s.feeDiscount = d > 0 && d <= 10 ? d : 10; }
  s.jsonbinKey  = document.getElementById('jsonbin-key')?.value.trim();
  s.jsonbinBin  = document.getElementById('jsonbin-bin')?.value.trim();
  delete s.lossStop; // 舊版開關已移除
  localStorage.setItem('twsa-settings', JSON.stringify(s));
  // ★ 同樣的修正：加進清單當備援，不要蓋掉可靠的預設代理
  if (s.corsProxy && !DATA.proxies.includes(s.corsProxy)) DATA.proxies.push(s.corsProxy);
  if (!keepOpen) { closeModal('settings-modal'); showToast('設定已儲存'); }
  GOALS.updateDashboard();
  SYNC.updateStatus();
}

function renderSellSignals(result) {
  if (!result) return;
  const { signals, urgency, plan } = result;
  const badge = document.getElementById('sell-urgency-badge');
  if (badge) {
    const labels = { none:'無賣出訊號', watch:'觀察減碼', sell:'建議出場', urgent:'緊急減碼', emergency:'⚠ 緊急離場' };
    badge.textContent = labels[urgency] ?? urgency;
    badge.className = `sell-urgency-badge ${urgency}`;
  }
  const wrap = document.getElementById('sell-signals-wrap');
  if (wrap) {
    if (!signals.length) { wrap.innerHTML = '<div class="sell-signals-empty">目前無明顯賣出訊號，持有觀察</div>'; }
    else {
      const icons = { watch:'◎', sell:'▼', urgent:'!', emergency:'⚠' };
      wrap.innerHTML = signals.map(s => `
        <div class="sell-signal-item ${s.urgency}">
          <div class="ss-icon ${s.urgency}">${icons[s.urgency]??'•'}</div>
          <div class="ss-body"><div class="ss-label ${s.urgency}">${s.label}</div><div class="ss-desc">${s.desc}</div></div>
        </div>`).join('');
    }
  }
  const planWrap = document.getElementById('sell-plan-wrap');
  if (planWrap) {
    if (!plan) { planWrap.style.display = 'none'; return; }
    planWrap.style.display = 'block';
    const titleEl = document.getElementById('sell-plan-title');
    if (titleEl) { titleEl.textContent = plan.title; titleEl.className = `sell-plan-title ${plan.color}`; }
    const rowsEl = document.getElementById('sell-plan-rows');
    if (rowsEl) rowsEl.innerHTML = plan.rows.map(r => `<div class="sell-plan-row"><span class="spr-batch">${r.batch}</span><span class="spr-action">${r.action}</span><span class="spr-desc">${r.desc}</span></div>`).join('');
    const noteEl = document.getElementById('sell-plan-note');
    if (noteEl) noteEl.textContent = plan.note ?? '';
  }
}

// ── Helpers ───────────────────────────────────────────
function setText(id, text, cls) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.classList.contains('num')) UI.setNum(el, text); else el.textContent = text;
  if (cls !== undefined) el.className = el.className.replace(/\b(up|dn|neutral)\b/g,'') + ' ' + cls;
}
function setSignedText(id, val, fmtFn) {
  const el = document.getElementById(id);
  if (!el) return;
  const isUp = val >= 0;
  const txt = (isUp ? '+' : '') + fmtFn(val);
  if (el.classList.contains('num')) UI.setNum(el, txt); else el.textContent = txt;
  el.className = el.className.replace(/\b(up|dn|neutral)\b/g,'') + (isUp ? ' up' : ' dn');
}
let toastTimer = null;
// ── 股數顯示 helper（台股有「張」，美股只有「股」）──
function sharesDisp(n, market) {
  const isUS = (market || APP.activeMarket) === 'US';
  if (isUS) return `${n}股`;
  return n >= 1000 ? `${(n/1000).toFixed(n%1000===0?0:2)}張` : `${n}股`;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

document.querySelectorAll('.modal-overlay').forEach(overlay => {
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.classList.remove('show'); });
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') document.querySelectorAll('.modal-overlay.show').forEach(m => closeModal(m.id));
});

window.addEventListener('DOMContentLoaded', () => {
  APP.init();
  const today = new Date().toISOString().split('T')[0];
  ['buy-date','sell-date'].forEach(id => { const el = document.getElementById(id); if (el) el.value = today; });
});
window.addEventListener('resize', () => { if (CHART.currentData.length) CHART.draw(); });
