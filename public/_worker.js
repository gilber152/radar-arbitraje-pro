async function ensureTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS shadow_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp_detect_iso TEXT,
      timestamp_exec_iso TEXT,
      hora TEXT,
      symbol TEXT,
      direction TEXT,
      capital_usdt REAL,
      latency_ms INTEGER,
      t0_net_profit_usdt REAL,
      t400_net_profit_usdt REAL,
      latency_slippage_usdt REAL,
      ioc_would_fill TEXT,
      outcome TEXT,
      cumulative_pnl_usdt REAL
    )
  `).run();
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function computeStatsFromRows(ascRows) {
  const stats = {
    signalsDetected: ascRows.length,
    executedCount: 0,
    wins: 0,
    losses: 0,
    noLiquidity: 0,
    iocWouldReject: 0,
    cumulativePnlUsdt: 0,
    peakPnlUsdt: 0,
    maxDrawdownUsdt: 0,
  };

  for (const r of ascRows) {
    if (r.outcome === "SIN_LIQUIDEZ_EN_EJECUCION") {
      stats.noLiquidity += 1;
      continue;
    }
    stats.executedCount += 1;
    const net = Number(r.t400_net_profit_usdt) || 0;
    if (r.ioc_would_fill === "NO") stats.iocWouldReject += 1;
    if (net > 0) stats.wins += 1;
    else stats.losses += 1;

    stats.cumulativePnlUsdt = parseFloat((stats.cumulativePnlUsdt + net).toFixed(6));
    if (stats.cumulativePnlUsdt > stats.peakPnlUsdt) {
      stats.peakPnlUsdt = stats.cumulativePnlUsdt;
    }
    const dd = stats.peakPnlUsdt - stats.cumulativePnlUsdt;
    if (dd > stats.maxDrawdownUsdt) {
      stats.maxDrawdownUsdt = parseFloat(dd.toFixed(6));
    }
  }

  return stats;
}

async function handleApi(request, env, url) {
  if (!env.DB) {
    return jsonResponse(
      { ok: false, error: "Binding DB no configurado en Cloudflare Pages." },
      503
    );
  }

  try {
    await ensureTable(env.DB);

    // 1. Obtener historial y métricas reconstruidas desde D1
    if (url.pathname === "/api/trades" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM shadow_trades ORDER BY id ASC LIMIT 1000"
      ).all();

      const rows = results || [];
      const stats = computeStatsFromRows(rows);
      const recentTrades = [...rows].reverse().slice(0, 300);

      return jsonResponse({ ok: true, stats, recentTrades });
    }

    // 2. Guardar nueva ejecución simulada en D1
    if (url.pathname === "/api/trades" && request.method === "POST") {
      const body = await request.json();
      await env.DB.prepare(`
        INSERT INTO shadow_trades (
          timestamp_detect_iso, timestamp_exec_iso, hora, symbol, direction,
          capital_usdt, latency_ms, t0_net_profit_usdt, t400_net_profit_usdt,
          latency_slippage_usdt, ioc_would_fill, outcome, cumulative_pnl_usdt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .bind(
          String(body.timestamp_detect_iso ?? ""),
          String(body.timestamp_exec_iso ?? ""),
          String(body.hora ?? ""),
          String(body.symbol ?? ""),
          String(body.direction ?? ""),
          Number(body.capital_usdt ?? 0),
          Number(body.latency_ms ?? 400),
          Number(body.t0_net_profit_usdt ?? 0),
          Number(body.t400_net_profit_usdt ?? 0),
          Number(body.latency_slippage_usdt ?? 0),
          String(body.ioc_would_fill ?? "NO"),
          String(body.outcome ?? ""),
          Number(body.cumulative_pnl_usdt ?? 0)
        )
        .run();

      return jsonResponse({ ok: true });
    }

    // 3. Limpiar registros de D1 al reiniciar contadores
    if (url.pathname === "/api/trades" && request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM shadow_trades").run();
      return jsonResponse({ ok: true });
    }

    // 4. Descargar CSV completo directo desde D1
    if (url.pathname === "/api/export.csv" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT * FROM shadow_trades ORDER BY id DESC"
      ).all();

      const headers = [
        "id",
        "timestamp_detect_iso",
        "timestamp_exec_iso",
        "hora",
        "symbol",
        "direction",
        "capital_usdt",
        "latency_ms",
        "t0_net_profit_usdt",
        "t400_net_profit_usdt",
        "latency_slippage_usdt",
        "ioc_would_fill",
        "outcome",
        "cumulative_pnl_usdt",
      ];
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csvRows = (results || []).map((r) =>
        headers.map((h) => esc(r[h])).join(",")
      );
      const csv = "\uFEFF" + [headers.join(","), ...csvRows].join("\n");

      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="shadow_trades_d1.csv"',
        },
      });
    }

    return jsonResponse({ ok: false, error: "Ruta API no encontrada" }, 404);
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
    }
    return env.ASSETS.fetch(request);
  },
};
