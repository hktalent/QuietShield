/* 日志页·当日噪声波形图
 * ------------------------------------------------------------------
 * 横轴：当天真实时间 00:00–24:00（按秒映射，间隔就是真实间隔，不是等距散点）
 * 纵轴：峰值 dB（自适应量程，最小 30–90，超出自动扩展）
 * 交互：鼠标移动 / 手指按住 → 就近命中一个事件，显示「年月日时分秒 + 分贝 + 标签 + 持续」
 * 数据：/api/log/series 只返回当前登录用户（管理员为全部）当天的记录
 * 画布用 devicePixelRatio 缩放，手机上不糊；宽度变化自动重绘。
 */
(function () {
  var cfg = window.__LOG_CFG__ || { date: "", early: false, tag: "" };
  var canvas = document.getElementById("dayWave");
  var tip = document.getElementById("waveTip");
  var sub = document.getElementById("waveSub");
  var wrap = document.getElementById("waveWrap");
  if (!canvas || !sub) return;

  var DAY = 86400;
  var PAD = { l: 34, r: 10, t: 12, b: 18 };
  var pts = [];       // [{sec, db, t, tag, dur}]
  var hover = -1;
  var dbMin = 30, dbMax = 90;

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }

  function secOfDay(t) {
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(t || "");
    if (!m) return null;
    // 跨零点记录（事件时间落在别的日期）：夹到当天边界，不丢点也不画到图外
    return Math.max(0, Math.min(DAY, (+m[4]) * 3600 + (+m[5]) * 60 + (+m[6])));
  }

  function cssSize() {
    var w = wrap ? wrap.clientWidth : canvas.clientWidth;
    var h = canvas.clientHeight || 180;
    return { w: Math.max(120, w), h: h };
  }

  function xOf(sec, w) { return PAD.l + (sec / DAY) * (w - PAD.l - PAD.r); }
  function yOf(db, h) {
    var r = (db - dbMin) / (dbMax - dbMin);
    r = Math.max(0, Math.min(1, r));
    return PAD.t + (1 - r) * (h - PAD.t - PAD.b);
  }

  function fmtDur(d) {
    var n = parseFloat(d);
    return isFinite(n) ? (n.toFixed(1).replace(/\.0$/, "") + " 秒") : "";
  }

  function draw() {
    var dpr = window.devicePixelRatio || 1;
    var sz = cssSize();
    var w = sz.w, h = sz.h;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // 背景
    ctx.fillStyle = "#080C10";
    ctx.fillRect(0, 0, w, h);

    // 纵向网格：每小时一格；标签按宽度决定间隔（窄屏 6 小时一次）
    var narrow = w < 520;
    var step = narrow ? 6 : 3;
    ctx.font = "9px ui-monospace,SFMono-Regular,Menlo,monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (var hh = 0; hh <= 24; hh++) {
      var x = xOf(hh * 3600, w);
      ctx.beginPath();
      ctx.strokeStyle = hh % 6 === 0 ? "#1B2A36" : "#131E27";
      ctx.lineWidth = 1;
      ctx.moveTo(x, PAD.t);
      ctx.lineTo(x, h - PAD.b);
      ctx.stroke();
      if (hh % step === 0 && hh < 24) {
        ctx.fillStyle = "#5E6E7C";
        ctx.fillText(pad2(hh), x, h - PAD.b + 3);
      }
    }
    // 24 点单独写一次，避免右边被裁
    ctx.textAlign = "right";
    ctx.fillStyle = "#5E6E7C";
    ctx.fillText("24", w - PAD.r, h - PAD.b + 3);
    ctx.textAlign = "left";

    // 横向刻度：每 10 dB 一条浅线，左侧标数值
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (var g = 40; g <= dbMax; g += 10) {
      if (g < dbMin) continue;
      var gy = yOf(g, h);
      ctx.strokeStyle = g === 50 ? "#16232D" : "#111B24";
      ctx.beginPath();
      ctx.moveTo(PAD.l, gy);
      ctx.lineTo(w - PAD.r, gy);
      ctx.stroke();
      ctx.fillStyle = "#4B5A67";
      ctx.fillText(g + "", 2, gy);
    }
    ctx.textBaseline = "top";

    // 判定线：夜间 45 / 白天 55（《噪声污染防治法》扰民参考），标注放右侧避开刻度
    [45, 55].forEach(function (db) {
      if (db < dbMin || db > dbMax) return;
      var y = yOf(db, h);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = db === 45 ? "rgba(245,166,35,.55)" : "rgba(239,68,68,.5)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD.l, y);
      ctx.lineTo(w - PAD.r, y);
      ctx.stroke();
      ctx.restore();
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillStyle = db === 45 ? "rgba(245,166,35,.9)" : "rgba(239,68,68,.9)";
      ctx.fillText(db + (db === 45 ? " dB 夜间" : " dB 白天"), w - PAD.r - 2, y - 1);
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
    });

    if (!pts.length) {
      ctx.fillStyle = "#5E6E7C";
      ctx.textAlign = "center";
      ctx.font = "12px -apple-system,PingFang SC,sans-serif";
      ctx.fillText("当日暂无噪声事件", w / 2, h / 2 - 6);
      return;
    }

    var baseY = yOf(dbMin, h);
    var pxPerSec = (w - PAD.l - PAD.r) / DAY;

    // 事件包络：每条的宽度尽量按「持续秒」给，最短 3px（否则要点得中）
    pts.forEach(function (p, i) {
      var x = xOf(p.sec, w);
      var bw = Math.max(3, Math.min(26, (p.durSec || 0) * pxPerSec));
      var y = yOf(p.db, h);
      var mine = cfg.tag && p.tag === cfg.tag;
      ctx.fillStyle = mine ? "rgba(52,211,153,.75)" : "rgba(34,211,238,.55)";
      ctx.fillRect(x - bw / 2, y, bw, Math.max(1, baseY - y));
      if (i === hover) {
        ctx.fillStyle = mine ? "#7DF3C3" : "#8DEBFA";
        ctx.fillRect(x - bw / 2, y, bw, Math.max(1, baseY - y));
      }
    });

    // 峰值连线：把相邻事件的峰值连起来，看出起伏趋势（真间隔越远线越斜）
    ctx.beginPath();
    ctx.strokeStyle = "rgba(34,211,238,.35)";
    ctx.lineWidth = 1;
    pts.forEach(function (p, i) {
      var x = xOf(p.sec, w), y = yOf(p.db, h);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // 命中十字线
    if (hover >= 0 && pts[hover]) {
      var hx = xOf(pts[hover].sec, w);
      ctx.save();
      ctx.strokeStyle = "rgba(34,211,238,.55)";
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, PAD.t);
      ctx.lineTo(hx, h - PAD.b);
      ctx.stroke();
      ctx.restore();
      ctx.beginPath();
      ctx.fillStyle = "#22D3EE";
      ctx.arc(hx, yOf(pts[hover].db, h), 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // 今天：画一条「现在」的位置线
    var today = new Date();
    var t0 = today.getFullYear() + "-" + pad2(today.getMonth() + 1) + "-" + pad2(today.getDate());
    if (cfg.date === t0) {
      var nx = xOf(today.getHours() * 3600 + today.getMinutes() * 60 + today.getSeconds(), w);
      ctx.strokeStyle = "rgba(230,237,243,.28)";
      ctx.beginPath();
      ctx.moveTo(nx, PAD.t);
      ctx.lineTo(nx, h - PAD.b);
      ctx.stroke();
    }
  }

  function nearestIdx(px) {
    var sz = cssSize();
    var best = -1, bestD = 1e9;
    for (var i = 0; i < pts.length; i++) {
      var d = Math.abs(xOf(pts[i].sec, sz.w) - px);
      if (d < bestD) { bestD = d; best = i; }
    }
    return bestD <= 14 ? best : -1;
  }

  function showTip(i) {
    if (!tip) return;
    if (i < 0 || !pts[i]) { tip.hidden = true; return; }
    var p = pts[i];
    var sz = cssSize();
    tip.innerHTML =
      '<div class="tp-t">' + p.t + "</div>" +
      '<div><span class="tp-db">' + (p.db == null ? "—" : p.db) + " dB</span>" +
      (p.tag ? " · " + p.tag : "") +
      (p.dur ? " · " + fmtDur(p.dur) : "") + "</div>";
    tip.hidden = false;
    // 贴近画布左右边界时把气泡拉回来，避免溢出卡片
    var x = xOf(p.sec, sz.w);
    var half = tip.offsetWidth / 2 || 60;
    var minX = half + 2, maxX = sz.w - half - 2;
    x = Math.max(minX, Math.min(maxX, x));
    tip.style.left = x + "px";
    tip.style.top = Math.max(26, yOf(p.db, sz.h)) + "px";
  }

  function moveTo(clientX) {
    var rect = canvas.getBoundingClientRect();
    var px = clientX - rect.left;
    var i = nearestIdx(px);
    if (i !== hover) { hover = i; draw(); }
    showTip(i);
  }

  function clear() {
    if (hover === -1 && tip && tip.hidden) return;
    hover = -1; if (tip) tip.hidden = true; draw();
  }

  function bind() {
    canvas.addEventListener("mousemove", function (e) { moveTo(e.clientX); });
    canvas.addEventListener("mouseleave", clear);
    canvas.addEventListener("touchstart", function (e) {
      if (e.touches && e.touches[0]) { moveTo(e.touches[0].clientX); }
    }, { passive: true });
    canvas.addEventListener("touchmove", function (e) {
      if (e.touches && e.touches[0]) {
        moveTo(e.touches[0].clientX);
        // 只在确实命中事件时阻止页面滚动，否则让用户正常翻滚
        if (hover >= 0 && e.cancelable) e.preventDefault();
      }
    }, { passive: false });
    canvas.addEventListener("touchend", function () { setTimeout(clear, 2200); });
    window.addEventListener("resize", function () { draw(); });
    if (window.ResizeObserver && wrap) {
      new ResizeObserver(function () { draw(); }).observe(wrap);
    }
  }

  function summarize() {
    if (!pts.length) { sub.textContent = "当日暂无噪声事件"; return; }
    var maxP = pts[0], sum = 0;
    pts.forEach(function (p) {
      sum += p.db;
      if (p.db > maxP.db) maxP = p;
    });
    sub.textContent = pts.length + " 条事件 · 峰值 " + maxP.db + " dB（" +
      maxP.t.slice(11) + "）· 均值 " + (sum / pts.length).toFixed(1) + " dB" +
      (cfg.tag ? " · 绿色为本页标签" : "");
  }

  function load() {
    var url = "/api/log/series?date=" + encodeURIComponent(cfg.date || "");
    // 不传 tag/early：图展示「当天所有噪声」，标签流量在图上用绿色标出
    fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      var arr = (d && d.points) || [];
      pts = [];
      var maxDb = 60;
      arr.forEach(function (r) {
        var sec = secOfDay(r.t);
        var db = parseFloat(r.peak);
        if (sec == null || !isFinite(db)) return;
        pts.push({ sec: sec, db: db, t: r.t || "", tag: r.tag || "",
          dur: r.dur || "", durSec: parseFloat(r.dur) || 0 });
        if (db > maxDb) maxDb = db;
      });
      pts.sort(function (a, b) { return a.sec - b.sec; });
      dbMax = Math.max(90, Math.ceil((maxDb + 4) / 10) * 10);
      dbMin = 30;
      summarize();
      draw();
    }).catch(function (e) {
      sub.textContent = "波形数据加载失败：" + e.message;
    });
  }

  bind();
  load();
  window.DayWave = { reload: load };
})();
