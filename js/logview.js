/* 服务端日志分页视图：记录存 SQLite，按页向后端取数（每页 ≤20 条），点击翻页才加载。
 * 峰值列可排序（降序/升序），切换排序即重新查询第 1 页。
 * 支持选择起止日期导出离线证据 HTML（音频内嵌，无服务器也能播放）。 */
(function () {
  var cfg = window.__LOG_CFG__ || { date: "", early: false, tag: "" };
  var S = { date: cfg.date, early: !!cfg.early, tag: cfg.tag || "", page: 0, size: 20, total: 0, sort: "time", rows: [] };

  function $(id) { return document.getElementById(id); }

  function fetchJSON(url) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  function loadPage(i, after) {
    var pages = Math.max(1, Math.ceil(S.total / S.size));
    if (i < 0 || i >= (S.total ? pages : 1)) return;
    S.page = i;
    $("logBody").innerHTML = '<tr><td colspan="7" class="pg-loading">加载中…</td></tr>';
    renderPager();
    var url = "/api/log/list?date=" + encodeURIComponent(S.date) +
      "&page=" + i + "&size=" + S.size + "&sort=" + S.sort +
      (S.early ? "&early=1" : "") +
      (S.tag ? "&tag=" + encodeURIComponent(S.tag) : "");
    fetchJSON(url).then(function (data) {
      S.total = data.total || 0;
      // 双保险：即使脚本被缓存/后端忽略 tag，也只显示当前标签的记录
      S.rows = (data.rows || []).filter(function (r) {
        return !S.tag || (r.tag || "") === S.tag;
      });
      renderRows();
      renderPager();
      if (typeof after === "function") after();
    }).catch(function (e) {
      $("logBody").innerHTML = '<tr><td colspan="7" class="pg-err">本页数据加载失败：' + e.message + '</td></tr>';
    });
  }

  function mkBtn(text, title, fn) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "au-btn au-ico";
    b.title = title;
    b.textContent = text;
    b.onclick = fn;
    return b;
  }

  /* ---- 与波形图同一条阀值：白天(06:00–22:00) 55 dB、夜间 45 dB ----
   * 波形上「只看超标」默认开，表格行也一起过滤；取消勾选立即恢复。 */
  var onlyOver = true;

  function limitOfHour(hour) { return (hour >= 6 && hour < 22) ? 55 : 45; }

  function rowHour(tr) {
    var t = tr && tr.firstChild ? tr.firstChild.textContent : "";
    var m = /(\d{2}):\d{2}:\d{2}/.exec(t || "");
    return m ? parseInt(m[1], 10) : null;
  }

  function applyRowFilter() {
    var body = $("logBody");
    if (!body) return;
    var rows = body.querySelectorAll("tr.log-row");
    var hidden = 0;
    Array.prototype.forEach.call(rows, function (tr) {
      var peak = parseFloat(tr.dataset.peak);
      var hour = rowHour(tr);
      var hide = false;
      if (onlyOver && isFinite(peak) && hour != null) hide = peak < limitOfHour(hour);
      if (tr.dataset.force === "1") hide = false;   // 从波形图点进来、要定位的那一行必须露出来
      tr.hidden = hide;
      if (hide) hidden++;
    });
    var note = body.querySelector("tr.qs-filter-note");
    if (hidden && !note) {
      note = document.createElement("tr");
      note.className = "qs-filter-note";
      note.innerHTML = '<td colspan="7" class="pg-loading">本页已隐藏 ' + hidden +
        ' 条低于阀值的样本（取消波形卡片的「只看超标」可显示）</td>';
      body.insertBefore(note, body.firstChild);
    } else if (note) {
      if (hidden) {
        note.firstChild.innerHTML = '本页已隐藏 ' + hidden +
          ' 条低于阀值的样本（取消波形卡片的「只看超标」可显示）';
      } else {
        note.remove();
      }
    }
  }

  function renderRows() {
    var body = $("logBody");
    body.innerHTML = "";
    if (!S.rows.length) {
      body.innerHTML = '<tr><td colspan="7" class="pg-loading">本页暂无记录</td></tr>';
      return;
    }
    S.rows.forEach(function (r) {
      var tr = document.createElement("tr");
      tr.className = "log-row";
      tr.dataset.ts = r.ts == null ? "" : String(r.ts);   // 与波形图联动用
      tr.dataset.peak = r.peak == null ? "" : String(r.peak);  // 阀值过滤用
      var td1 = document.createElement("td");
      td1.textContent = r.t || "";
      if (r.locTitle) td1.title = "📍 " + r.locTitle;
      tr.appendChild(td1);

      var td2 = document.createElement("td");
      td2.textContent = r.tag || "";
      tr.appendChild(td2);

      var td3 = document.createElement("td");
      td3.textContent = r.dur == null ? "" : String(r.dur);
      tr.appendChild(td3);

      var td4 = document.createElement("td");
      td4.textContent = r.peak == null ? "" : String(r.peak);
      tr.appendChild(td4);

      var td5 = document.createElement("td");
      td5.className = "au";
      if (r.audio) {
        var a = r.audio;
        // 2026-12-09：只保留「5倍音量播放」；原始播放 / 降噪清晰播放 已按要求隐藏
        td5.appendChild(mkBtn("🔊", "5倍音量播放", function () { playBoostAudio(a); }));
      } else {
        td5.textContent = "无录音";
        td5.style.color = "#888";
      }
      tr.appendChild(td5);

      var td6 = document.createElement("td");
      td6.textContent = r.ip || "";
      tr.appendChild(td6);

      var td7 = document.createElement("td");
      td7.textContent = r.ua || "";
      if (r.uaRaw) td7.title = r.uaRaw;
      tr.appendChild(td7);

      body.appendChild(tr);
    });
    applyRowFilter();
  }

  /* ---------- 波形 → 表格定位 ----------
   * 点波形里的柱子：定位到这条记录所在的那一页、滚到眼前并闪烁标出，
   * 直接用行上那个 🔊 5 倍音量按钮播放。翻页/排序/超标过滤都自动绕过。 */
  function findRow(ts) {
    var body = $("logBody");
    if (!body) return null;
    var rows = body.querySelectorAll("tr.log-row");
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].dataset.ts === String(ts)) return rows[i];
    }
    return null;
  }

  function flashRow(tr, ts) {
    if (!tr) return;
    if (tr.hidden) { tr.dataset.force = "1"; applyRowFilter(); }
    try { tr.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) { tr.scrollIntoView(); }
    tr.classList.remove("row-flash");
    void tr.offsetWidth;        // 重启动画
    tr.classList.add("row-flash");
    setTimeout(function () { tr.classList.remove("row-flash"); }, 2600);
    // 复用行↔波形联动：鼠标划过这一行，波形上同步打高亮
    tr.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  }

  function locateNote(msg) {
    var body = $("logBody");
    if (!body) return;
    var el = body.querySelector("tr.qs-locate-note");
    if (!el) {
      el = document.createElement("tr");
      el.className = "qs-locate-note";
      el.innerHTML = '<td colspan="7" class="pg-loading"></td>';
      body.insertBefore(el, body.firstChild);
    }
    el.firstChild.textContent = msg;
    setTimeout(function () { if (el.parentNode) el.remove(); }, 6000);
  }

  function reveal(ts, tries) {
    ts = String(ts == null ? "" : ts);
    if (!ts) return;
    tries = tries || 0;
    var here = findRow(ts);
    if (here) { flashRow(here, ts); return; }
    if (tries > 3) { locateNote("未能定位到该样本，可能已被删除或不属于当前账号"); return; }
    // 首屏还没加载完（total 未知）时先等一下，别把定位请求丢了
    if (!S.total && tries < 3) { setTimeout(function () { reveal(ts, tries + 1); }, 250); return; }
    var url = "/api/log/list?date=" + encodeURIComponent(S.date) +
      "&page=0&size=" + S.size + "&sort=" + S.sort +
      (S.early ? "&early=1" : "") +
      (S.tag ? "&tag=" + encodeURIComponent(S.tag) : "") +
      "&ts=" + encodeURIComponent(ts);
    fetchJSON(url).then(function (d) {
      var loc = d && d.locate;
      if (!loc) { locateNote("未能定位到该样本（记录不存在或不在本页范围）"); return; }
      if (loc.needTimeSort) {          // 当前按峰值排序，先切回按时间再定位
        S.sort = "time"; S.page = 0;
        var ind = $("sortInd");
        if (ind) ind.textContent = "";      // 表头排序箭头一起复位
        loadPage(0, function () { reveal(ts, tries + 1); });
        return;
      }
      if (typeof loc.page === "number" && loc.page !== S.page) {
        loadPage(loc.page, function () { reveal(ts, tries + 1); });
      } else {
        setTimeout(function () { reveal(ts, tries + 1); }, 60);
      }
    }).catch(function (e) { locateNote("定位失败：" + e.message); });
  }

  function pageNumbers(n, cur) {
    var out = [];
    if (n <= 9) {
      for (var i = 0; i < n; i++) out.push(i);
      return out;
    }
    out.push(0);
    var lo = Math.max(1, cur - 2), hi = Math.min(n - 2, cur + 2);
    if (lo > 1) out.push(-1);
    for (var j = lo; j <= hi; j++) out.push(j);
    if (hi < n - 2) out.push(-2);
    out.push(n - 1);
    return out;
  }

  function renderPager() {
    var n = Math.max(1, Math.ceil(S.total / S.size));
    var bars = [$("pgbar"), $("pgbar2")];
    bars.forEach(function (bar) {
      if (!bar) return;
      bar.innerHTML = "";
      if (n <= 1) { bar.style.display = "none"; return; }
      bar.style.display = "";
      if (S.page > 0) bar.appendChild(navBtn("‹ 上一页", function () { loadPage(S.page - 1); }));
      pageNumbers(n, S.page).forEach(function (k) {
        if (k < 0) {
          var dots = document.createElement("span");
          dots.className = "pg-dots";
          dots.textContent = "…";
          bar.appendChild(dots);
          return;
        }
        var b = document.createElement("button");
        b.type = "button";
        b.className = "pg-btn" + (k === S.page ? " active" : "");
        b.textContent = String(k + 1);
        b.onclick = function () { loadPage(k); };
        bar.appendChild(b);
      });
      if (S.page < n - 1) bar.appendChild(navBtn("下一页 ›", function () { loadPage(S.page + 1); }));

      var info = document.createElement("span");
      info.className = "pg-info";
      info.textContent = "第 " + (S.page + 1) + "/" + n + " 页 · 共 " + S.total + " 条" +
        (S.tag ? "（标签：" + S.tag + "）" : "") +
        (S.early ? "（仅凌晨记录）" : "");
      bar.appendChild(info);
    });
  }

  function navBtn(text, fn) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "pg-nav";
    b.textContent = text;
    b.onclick = fn;
    return b;
  }

  function bindSort() {
    var th = document.querySelector('th[data-sort="peak"]');
    if (!th) return;
    th.onclick = function () {
      // 无 → 降序 → 升序 → 降序
      S.sort = (S.sort === "peak_desc") ? "peak_asc"
        : (S.sort === "peak_asc" ? "peak_desc" : "peak_desc");
      var ind = $("sortInd");
      if (ind) ind.textContent = S.sort === "peak_desc" ? " ↓" : " ↑";
      if (S.total) loadPage(0);
    };
  }

  function bindExport() {
    var btn = $("expBtn"), st = $("expStart"), en = $("expEnd"), msg = $("expMsg");
    if (!btn || !st || !en) return;
    st.value = cfg.date;
    en.value = cfg.date;
    btn.onclick = function () {
      var a = st.value, b = en.value;
      if (!a || !b) { msg.textContent = "请选择开始和结束日期"; return; }
      msg.textContent = "生成中…";
      btn.disabled = true;
      fetch("/api/log/export?start=" + encodeURIComponent(a) + "&end=" + encodeURIComponent(b) +
        (S.tag ? "&tag=" + encodeURIComponent(S.tag) : ""), { cache: "no-store" })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d.ok) throw new Error(d.err || "导出失败");
          msg.textContent = "已导出 " + d.count + " 条（" + (d.size / 1024).toFixed(1) + " KB），正在打开…";
          if (d.url) window.open(d.url, "_blank");
        })
        .catch(function (e) { msg.textContent = "导出失败：" + e.message; })
        .then(function () { btn.disabled = false; });
    };
  }

  function bindRowWaveSync() {
    var body = $("logBody");
    if (!body || body.__waveSync) return;
    body.__waveSync = true;
    var cur = null;
    function setHi(tr) {
      if (cur === tr) return;
      if (cur) cur.classList.remove("row-hi");
      cur = tr;
      if (tr) tr.classList.add("row-hi");
      var w = window.DayWave;
      if (!w) return;
      if (tr && tr.dataset.ts) w.focus(tr.dataset.ts); else w.blur();
    }
    /* 用事件委托：行是每次翻页重建的，逐个绑监听会漏，也会累积 */
    body.addEventListener("mouseover", function (ev) {
      var tr = ev.target.closest ? ev.target.closest("tr.log-row") : null;
      if (tr) setHi(tr);
    });
    body.addEventListener("mouseout", function (ev) {
      var tr = ev.target.closest ? ev.target.closest("tr.log-row") : null;
      if (!tr) return;
      // 指针在同一条行内的单元格之间移动也会触发 mouseout，用 relatedTarget 排除
      var to = ev.relatedTarget;
      if (to && tr.contains(to)) return;
      setHi(null);
    });
    /* 手机没有 hover：点一下行也能联动（再点一次取消） */
    body.addEventListener("click", function (ev) {
      if (ev.target.closest("button")) return;   // 点播放按钮不抢事件
      var tr = ev.target.closest ? ev.target.closest("tr.log-row") : null;
      if (!tr) return;
      setHi(cur === tr ? null : tr);
    });
    window.addEventListener("scroll", function () { setHi(null); }, { passive: true });
  }

  function init() {
    bindSort();
    bindExport();
    bindRowWaveSync();
    // 波形卡片的「只看超标」开关联动表格行
    window.addEventListener("qs:onlyover", function (ev) {
      onlyOver = !!(ev && ev.detail && ev.detail.on);
      applyRowFilter();
    });
    loadPage(0);
  }

  window.LogView = { init: init, reveal: reveal, findRow: findRow };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
