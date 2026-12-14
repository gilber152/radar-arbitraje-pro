const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, "data");
const CSV_FILE = path.join(DATA_DIR, "shadow_trades.csv");
const JSON_FILE = path.join(DATA_DIR, "audit_report.json");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT"];

const CONFIG = {
  capitalUsdt: 500.0,
  takerFeeBinance: 0.001,
  takerFeeBybit: 0.001,
  minNetProfitUsdt: 0.35,
  minLiquidityMultiplier: 3.0,
  maxBookSkewMs: 400,
  latencyPenaltyMs: 400,
  cooldownMs: 3000,
  maxDailyLossUsdt: 15.0,
  killSwitch: false,
};

const books = {};
const fundingRates = {};
const greenTrackers = {};
const lastSignalBySymbol = {};
const pendingBySymbol = {};

for (const sym of SYMBOLS) {
  books[sym] = {
    binance: { bids: [], asks: [], ts: 0, ready: false },
    bybit: { bidsMap: new Map(), asksMap: new Map(), ts: 0, ready: false },
  };
  fundingRates[sym] = { rate: null, nextFundingTime: null, ts: 0 };
  greenTrackers[sym] = {
    startTime: null,
    lastDurationSec: null,
    durations: [],
  };
  lastSignalBySymbol[sym] = 0;
  pendingBySymbol[sym] = false;
}

const stats = {
  signalsDetected: 0,
  executedCount: 0,
  wins: 0,
  losses: 0,
  noLiquidity: 0,
  iocWouldReject: 0,
  cumulativePnlUsdt: 0,
  peakPnlUsdt: 0,
  maxDrawdownUsdt: 0,
};

const recentTrades = [];
const recentAlerts = [];

const CSV_HEADERS = [
  "timestamp_detect_iso",
  "timestamp_exec_iso",
  "symbol",
  "direction",
  "capital_usdt",
  "latency_ms",
  "book_skew_ms",
  "t0_buy_vwap",
  "t0_sell_vwap",
  "t0_gross_spread_pct",
  "t0_net_profit_usdt",
  "t400_buy_vwap",
  "t400_sell_vwap",
  "t400_net_profit_usdt",
  "latency_slippage_usdt",
  "ioc_would_fill",
  "outcome",
  "cumulative_pnl_usdt",
];

function initCsv() {
  if (!fs.existsSync(CSV_FILE)) {
    fs.writeFileSync(CSV_FILE, "\uFEFF" + CSV_HEADERS.join(",") + "\n", "utf8");
  }
}

function appendCsvRow(rowObj) {
  const escape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const line = CSV_HEADERS.map((h) => escape(rowObj[h])).join(",") + "\n";
  fs.appendFileSync(CSV_FILE, line, "utf8");
}

function saveJsonSnapshot() {
  const payload = {
    generated_at: new Date().toISOString(),
    config: CONFIG,
    stats,
    green_windows_summary: getAllGreenStats(),
    recent_trades: recentTrades.slice(0, 100),
    recent_alerts: recentAlerts.slice(0, 100),
  };
  fs.writeFileSync(JSON_FILE, JSON.stringify(payload, null, 2), "utf8");
}

function getSortedBybitBook(sym) {
  const bState = books[sym].bybit;
  const bids = Array.from(bState.bidsMap.entries())
    .sort((a, b) => b[0] - a[0])
    .slice(0, 25);
  const asks = Array.from(bState.asksMap.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(0, 25);
  return { bids, asks, ts: bState.ts, ready: bState.ready };
}

function walkBuyAsks(asks, capitalUsdt) {
  let remUsdt = capitalUsdt;
  let totalBase = 0;
  let totalDepthUsdt = 0;

  for (const [price, qty] of asks) {
    const levelUsdt = price * qty;
    totalDepthUsdt += levelUsdt;
    if (remUsdt <= 0) continue;

    if (remUsdt <= levelUsdt) {
      totalBase += remUsdt / price;
      remUsdt = 0;
    } else {
      totalBase += qty;
      remUsdt -= levelUsdt;
    }
  }

  return {
    filled: remUsdt === 0 && totalBase > 0,
    baseQty: totalBase,
    vwap: totalBase > 0 ? capitalUsdt / totalBase : 0,
    depthUsdt: totalDepthUsdt,
  };
}

function walkSellBids(bids, baseQty) {
  let remBase = baseQty;
  let totalUsdt = 0;
  let totalDepthBase = 0;

  for (const [price, qty] of bids) {
    totalDepthBase += qty;
    if (remBase <= 0) continue;

    if (remBase <= qty) {
      totalUsdt += remBase * price;
      remBase = 0;
    } else {
      totalUsdt += qty * price;
      remBase -= qty;
    }
  }

  return {
    filled: remBase === 0 && baseQty > 0,
    usdtReceived: totalUsdt,
    vwap: baseQty > 0 ? totalUsdt / baseQty : 0,
    depthBase: totalDepthBase,
  };
}

function evaluateDirection(buyExch, buyBook, buyFee, sellExch, sellBook, sellFee) {
  const buySim = walkBuyAsks(buyBook.asks, CONFIG.capitalUsdt);
  if (!buySim.filled) return null;

  const sellSim = walkSellBids(sellBook.bids, buySim.baseQty);
  if (!sellSim.filled) return null;

  const minDepthReq = CONFIG.capitalUsdt * CONFIG.minLiquidityMultiplier;
  const sellDepthUsdt = sellSim.depthBase * sellSim.vwap;
  const hasDepth = buySim.depthUsdt >= minDepthReq && sellDepthUsdt >= minDepthReq;

  const grossProfit = sellSim.usdtReceived - CONFIG.capitalUsdt;
  const grossSpreadPct = ((sellSim.vwap - buySim.vwap) / buySim.vwap) * 100;
  const feesUsdt = CONFIG.capitalUsdt * buyFee + sellSim.usdtReceived * sellFee;
  const netProfitUsdt = grossProfit - feesUsdt;

  return {
    direction: `${buyExch}->${sellExch}`,
    buyExch,
    sellExch,
    buyFee,
    sellFee,
    buyVwap: buySim.vwap,
    sellVwap: sellSim.vwap,
    buyDepthUsdt: buySim.depthUsdt,
    sellDepthUsdt,
    grossSpreadPct,
    feesUsdt,
    netProfitUsdt,
    hasDepth,
  };
}

function updateGreenTracker(sym, isGreen) {
  const tr = greenTrackers[sym];
  const now = Date.now();

  if (isGreen) {
    if (tr.startTime === null) {
      tr.startTime = now;
    }
  } else if (tr.startTime !== null) {
    const durSec = parseFloat(((now - tr.startTime) / 1000).toFixed(2));
    tr.lastDurationSec = durSec;
    tr.durations.unshift(durSec);
    if (tr.durations.length > 200) tr.durations.pop();
    tr.startTime = null;
  }
}

function getSymbolGreenStats(sym) {
  const tr = greenTrackers[sym];
  const now = Date.now();
  const activeSec = tr.startTime !== null ? parseFloat(((now - tr.startTime) / 1000).toFixed(1)) : 0;
  const count = tr.durations.length;
  const avgSec = count > 0 ? parseFloat((tr.durations.reduce((a, b) => a + b, 0) / count).toFixed(2)) : 0;
  const maxSec = count > 0 ? Math.max(...tr.durations) : 0;
  return {
    isActive: tr.startTime !== null,
    activeSec,
    lastDurationSec: tr.lastDurationSec,
    closedCount: count,
    avgSec,
    maxSec,
  };
}

function getAllGreenStats() {
  const out = {};
  for (const sym of SYMBOLS) {
    out[sym] = getSymbolGreenStats(sym);
  }
  return out;
}

function buildSymbolEvaluation(sym) {
  const bn = books[sym].binance;
  const bb = getSortedBybitBook(sym);
  const gStats = getSymbolGreenStats(sym);

  if (CONFIG.killSwitch) {
    updateGreenTracker(sym, false);
    return {
      symbol: sym,
      status: "ROJO",
      verdict: "BLOQUEADO — KILL-SWITCH ACTIVO",
      direction: "—",
      buyVwap: 0,
      sellVwap: 0,
      grossSpreadPct: 0,
      feesUsdt: 0,
      netProfitUsdt: 0,
      skewMs: 0,
      greenStats: gStats,
      why: ["Operativa detenida por Kill-Switch manual o límite de pérdida diaria simulada."],
    };
  }

  if (!bn.ready || !bb.ready || bb.bids.length === 0 || bb.asks.length === 0) {
    updateGreenTracker(sym, false);
    return {
      symbol: sym,
      status: "AMARILLO",
      verdict: "SINCRONIZANDO LIBROS L2...",
      direction: "Binance ↔ Bybit",
      buyVwap: 0,
      sellVwap: 0,
      grossSpreadPct: 0,
      feesUsdt: 0,
      netProfitUsdt: 0,
      skewMs: 0,
      greenStats: gStats,
      why: ["Esperando instantáneas completas de profundidad L2 en Binance y Bybit."],
    };
  }

  const skewMs = Math.abs(bn.ts - bb.ts);
  const d1 = evaluateDirection("Binance", bn, CONFIG.takerFeeBinance, "Bybit", bb, CONFIG.takerFeeBybit);
  const d2 = evaluateDirection("Bybit", bb, CONFIG.takerFeeBybit, "Binance", bn, CONFIG.takerFeeBinance);
  const candidates = [d1, d2].filter(Boolean).sort((a, b) => b.netProfitUsdt - a.netProfitUsdt);

  if (candidates.length === 0) {
    updateGreenTracker(sym, false);
    return {
      symbol: sym,
      status: "ROJO",
      verdict: "ROJO — LIQUIDEZ INSUFICIENTE EN LIBRO",
      direction: "Binance ↔ Bybit",
      buyVwap: 0,
      sellVwap: 0,
      grossSpreadPct: 0,
      feesUsdt: 0,
      netProfitUsdt: 0,
      skewMs,
      greenStats: gStats,
      why: [`El libro L2 no cubre el capital configurado ($${CONFIG.capitalUsdt}).`],
    };
  }

  const best = candidates[0];
  const reasonsPass = [];
  const reasonsFail = [];

  if (skewMs > CONFIG.maxBookSkewMs) {
    reasonsFail.push(`Desfase temporal entre libros alto (${skewMs} ms > ${CONFIG.maxBookSkewMs} ms).`);
  } else {
    reasonsPass.push(`Sincronía L2 válida (${skewMs} ms de diferencia entre lecturas).`);
  }

  if (!best.hasDepth) {
    reasonsFail.push(
      `Profundidad menor a ${CONFIG.minLiquidityMultiplier}x capital (Compra: $${best.buyDepthUsdt.toFixed(0)}, Venta: $${best.sellDepthUsdt.toFixed(0)}).`
    );
  } else {
    reasonsPass.push(
      `Profundidad verificada (Compra: $${best.buyDepthUsdt.toFixed(0)}, Venta: $${best.sellDepthUsdt.toFixed(0)}).`
    );
  }

  if (best.netProfitUsdt < CONFIG.minNetProfitUsdt) {
    reasonsFail.push(
      `Retorno neto ($${best.netProfitUsdt.toFixed(4)}) bajo el umbral ($${CONFIG.minNetProfitUsdt.toFixed(2)}). ` +
      `Spread bruto ${best.grossSpreadPct.toFixed(4)}% absorbido por comisiones ($${best.feesUsdt.toFixed(4)}).`
    );
  } else {
    reasonsPass.push(
      `Ventaja neta en t0: +${best.netProfitUsdt.toFixed(4)} USDT (${((best.netProfitUsdt / CONFIG.capitalUsdt) * 100).toFixed(4)}%) tras descontar $${best.feesUsdt.toFixed(4)} de comisiones.`
    );
  }

  let status = "ROJO";
  let verdict = "ROJO — NO INVERTIR";

  if (reasonsFail.length === 0) {
    status = "VERDE";
    verdict = "VERDE — VENTAJA NETA DETECTADA EN L2";
  } else if (best.grossSpreadPct > 0 && skewMs <= CONFIG.maxBookSkewMs) {
    status = "AMARILLO";
    verdict = "AMARILLO — SPREAD BRUTO NO CUBRE COSTOS";
  }

  updateGreenTracker(sym, status === "VERDE");

  return {
    symbol: sym,
    status,
    verdict,
    direction: best.direction,
    buyExch: best.buyExch,
    sellExch: best.sellExch,
    buyVwap: best.buyVwap,
    sellVwap: best.sellVwap,
    grossSpreadPct: best.grossSpreadPct,
    feesUsdt: best.feesUsdt,
    netProfitUsdt: best.netProfitUsdt,
    skewMs,
    greenStats: getSymbolGreenStats(sym),
    why: [...reasonsFail, ...reasonsPass],
  };
}

function evaluateAndSimulate(sym) {
  const evalObj = buildSymbolEvaluation(sym);

  if (evalObj.status !== "VERDE" || CONFIG.killSwitch || pendingBySymbol[sym]) {
    return;
  }

  const now = Date.now();
  if (now - lastSignalBySymbol[sym] < CONFIG.cooldownMs) {
    return;
  }

  pendingBySymbol[sym] = true;
  lastSignalBySymbol[sym] = now;
  stats.signalsDetected += 1;

  const detectIso = new Date(now).toISOString();
  const alertItem = {
    time: new Date(now).toLocaleTimeString(),
    symbol: sym,
    status: "VERDE",
    direction: evalObj.direction,
    summary: `Señal VERDE (${evalObj.direction}): +$${evalObj.netProfitUsdt.toFixed(4)} netos teóricos en t0.`,
  };
  recentAlerts.unshift(alertItem);
  if (recentAlerts.length > 100) recentAlerts.pop();

  broadcast({ type: "alert", data: alertItem });

  setTimeout(() => {
    const execIso = new Date().toISOString();
    const bnNow = books[sym].binance;
    const bbNow = getSortedBybitBook(sym);

    const buyBookNow = evalObj.buyExch === "Binance" ? bnNow : bbNow;
    const sellBookNow = evalObj.sellExch === "Binance" ? bnNow : bbNow;
    const buyFee = evalObj.buyExch === "Binance" ? CONFIG.takerFeeBinance : CONFIG.takerFeeBybit;
    const sellFee = evalObj.sellExch === "Binance" ? CONFIG.takerFeeBinance : CONFIG.takerFeeBybit;

    const execSim = evaluateDirection(
      evalObj.buyExch, buyBookNow, buyFee,
      evalObj.sellExch, sellBookNow, sellFee
    );

    let outcome = "SIN_LIQUIDEZ_EN_EJECUCION";
    let t400BuyVwap = 0;
    let t400SellVwap = 0;
    let t400Net = 0;
    let slippageImpact = 0;
    let iocWouldFill = false;

    if (execSim) {
      stats.executedCount += 1;
      t400BuyVwap = execSim.buyVwap;
      t400SellVwap = execSim.sellVwap;
      t400Net = execSim.netProfitUsdt;
      slippageImpact = t400Net - evalObj.netProfitUsdt;
      iocWouldFill = t400Net > 0;
      if (!iocWouldFill) stats.iocWouldReject += 1;

      stats.cumulativePnlUsdt = parseFloat((stats.cumulativePnlUsdt + t400Net).toFixed(6));
      if (stats.cumulativePnlUsdt > stats.peakPnlUsdt) {
        stats.peakPnlUsdt = stats.cumulativePnlUsdt;
      }
      const dd = stats.peakPnlUsdt - stats.cumulativePnlUsdt;
      if (dd > stats.maxDrawdownUsdt) {
        stats.maxDrawdownUsdt = parseFloat(dd.toFixed(6));
      }

      if (t400Net > 0) {
        stats.wins += 1;
        outcome = "GANANCIA_REAL";
      } else {
        stats.losses += 1;
        outcome = "PERDIDA_POR_LATENCIA";
      }
    } else {
      stats.noLiquidity += 1;
    }

    const tradeRecord = {
      timestamp_detect_iso: detectIso,
      timestamp_exec_iso: execIso,
      hora: new Date().toLocaleTimeString(),
      symbol: sym,
      direction: evalObj.direction,
      capital_usdt: CONFIG.capitalUsdt.toFixed(2),
      latency_ms: CONFIG.latencyPenaltyMs,
      book_skew_ms: evalObj.skewMs,
      t0_buy_vwap: evalObj.buyVwap.toFixed(6),
      t0_sell_vwap: evalObj.sellVwap.toFixed(6),
      t0_gross_spread_pct: evalObj.grossSpreadPct.toFixed(5),
      t0_net_profit_usdt: evalObj.netProfitUsdt.toFixed(4),
      t400_buy_vwap: t400BuyVwap.toFixed(6),
      t400_sell_vwap: t400SellVwap.toFixed(6),
      t400_net_profit_usdt: t400Net.toFixed(4),
      latency_slippage_usdt: slippageImpact.toFixed(4),
      ioc_would_fill: iocWouldFill ? "SI" : "NO",
      outcome,
      cumulative_pnl_usdt: stats.cumulativePnlUsdt.toFixed(4),
    };

    recentTrades.unshift(tradeRecord);
    if (recentTrades.length > 100) recentTrades.pop();

    appendCsvRow(tradeRecord);
    saveJsonSnapshot();

    if (stats.cumulativePnlUsdt <= -Math.abs(CONFIG.maxDailyLossUsdt)) {
      CONFIG.killSwitch = true;
    }

    pendingBySymbol[sym] = false;
  }, CONFIG.latencyPenaltyMs);
}

function connectBinance() {
  const streams = SYMBOLS.map((s) => `${s.toLowerCase()}@depth20@100ms`).join("/");
  const url = `wss://stream.binance.com:9443/stream?streams=${streams}`;
  const ws = new WebSocket(url);

  ws.on("open", () => console.log("[Binance] Stream L2 multi-par activo."));

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw);
      const stream = msg.stream || "";
      const sym = stream.split("@")[0].toUpperCase();
      const data = msg.data;

      if (books[sym] && data && Array.isArray(data.bids) && Array.isArray(data.asks)) {
        books[sym].binance.bids = data.bids.map(([p, q]) => [Number(p), Number(q)]);
        books[sym].binance.asks = data.asks.map(([p, q]) => [Number(p), Number(q)]);
        books[sym].binance.ts = Date.now();
        books[sym].binance.ready = true;
        evaluateAndSimulate(sym);
      }
    } catch (err) {
      console.error("[Binance] Error:", err.message);
    }
  });

  ws.on("close", () => {
    for (const sym of SYMBOLS) books[sym].binance.ready = false;
    setTimeout(connectBinance, 3000);
  });

  ws.on("error", () => ws.terminate());
}

function applyBybitLevels(map, levels) {
  for (const [pStr, qStr] of levels) {
    const price = Number(pStr);
    const qty = Number(qStr);
    if (qty === 0) map.delete(price);
    else map.set(price, qty);
  }
}

function connectBybit() {
  const url = "wss://stream.bybit.com/v5/public/spot";
  const topics = SYMBOLS.map((s) => `orderbook.50.${s}`);
  const ws = new WebSocket(url);
  let pingTimer = null;

  ws.on("open", () => {
    console.log("[Bybit] Stream L2 multi-par activo.");
    ws.send(JSON.stringify({ op: "subscribe", args: topics }));
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: "ping" }));
    }, 20000);
  });

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (!msg.topic || !msg.data) return;
      const parts = msg.topic.split(".");
      const sym = parts[2];
      if (!books[sym]) return;

      const { b = [], a = [], u } = msg.data;
      if (msg.type === "snapshot" || u === 1) {
        books[sym].bybit.bidsMap.clear();
        books[sym].bybit.asksMap.clear();
        applyBybitLevels(books[sym].bybit.bidsMap, b);
        applyBybitLevels(books[sym].bybit.asksMap, a);
        books[sym].bybit.ready = true;
      } else if (msg.type === "delta" && books[sym].bybit.ready) {
        applyBybitLevels(books[sym].bybit.bidsMap, b);
        applyBybitLevels(books[sym].bybit.asksMap, a);
      }

      books[sym].bybit.ts = Date.now();
      evaluateAndSimulate(sym);
    } catch (err) {
      console.error("[Bybit] Error:", err.message);
    }
  });

  ws.on("close", () => {
    clearInterval(pingTimer);
    for (const sym of SYMBOLS) books[sym].bybit.ready = false;
    setTimeout(connectBybit, 3000);
  });

  ws.on("error", () => ws.terminate());
}

async function pollFundingRates() {
  try {
    const res = await fetch("https://fapi.binance.com/fapi/v1/premiumIndex");
    if (!res.ok) return;
    const list = await res.json();
    const now = Date.now();
    for (const item of list) {
      if (fundingRates[item.symbol]) {
        fundingRates[item.symbol] = {
          rate: parseFloat(item.lastFundingRate),
          nextFundingTime: parseInt(item.nextFundingTime, 10),
          ts: now,
        };
      }
    }
  } catch (e) {}
}

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: "/ws" });

function broadcast(obj) {
  const payload = JSON.stringify(obj);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

function buildStateSnapshot() {
  const markets = {};
  for (const sym of SYMBOLS) {
    markets[sym] = {
      spread: buildSymbolEvaluation(sym),
      funding: fundingRates[sym],
    };
  }
  return {
    type: "state",
    timestamp: new Date().toLocaleTimeString(),
    config: CONFIG,
    stats,
    markets,
    recentTrades: recentTrades.slice(0, 30),
    recentAlerts: recentAlerts.slice(0, 30),
  };
}

wss.on("connection", (ws) => {
  ws.send(JSON.stringify(buildStateSnapshot()));

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.action === "update_config" && msg.data) {
        for (const [k, v] of Object.entries(msg.data)) {
          if (k in CONFIG) CONFIG[k] = v;
        }
        broadcast(buildStateSnapshot());
      } else if (msg.action === "reset_stats") {
        stats.signalsDetected = 0;
        stats.executedCount = 0;
        stats.wins = 0;
        stats.losses = 0;
        stats.noLiquidity = 0;
        stats.iocWouldReject = 0;
        stats.cumulativePnlUsdt = 0;
        stats.peakPnlUsdt = 0;
        stats.maxDrawdownUsdt = 0;
        CONFIG.killSwitch = false;
        recentTrades.length = 0;
        recentAlerts.length = 0;
        for (const sym of SYMBOLS) {
          greenTrackers[sym] = { startTime: null, lastDurationSec: null, durations: [] };
        }
        broadcast(buildStateSnapshot());
      }
    } catch (e) {}
  });
});

app.get("/api/export/trades.csv", (req, res) => {
  initCsv();
  res.download(CSV_FILE, "shadow_trades.csv");
});

app.get("/api/export/report.json", (req, res) => {
  saveJsonSnapshot();
  res.download(JSON_FILE, "audit_report.json");
});

initCsv();
connectBinance();
connectBybit();
pollFundingRates();
setInterval(pollFundingRates, 10000);
setInterval(() => broadcast(buildStateSnapshot()), 500);

server.listen(PORT, () => {
  console.log(`Radar Arbitraje Pro corriendo en http://localhost:${PORT}`);
});