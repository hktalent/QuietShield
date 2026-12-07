/* 账户条：所有页面共用。
 * 1) 启动先问 /api/auth/me：未登录（401）立刻跳登录页，并把当前地址记在 next 里；
 * 2) 已登录则渲染「👤 账号 · 角色 / 监测台 / 用户管理（仅管理员）/ 退出」；
 * 3) 顺手包一层 fetch：会话过期时任何接口返回 401 都会自动跳登录页，
 *    不会出现「页面还在、点了没反应」的假活状态。 */
(function () {
  var IS_LOGIN_PAGE = location.pathname.indexOf("login.html") >= 0;

  function curPath() {
    return location.pathname + location.search + location.hash;
  }

  function toLogin() {
    if (IS_LOGIN_PAGE) return;
    location.replace("/login.html?next=" + encodeURIComponent(curPath()));
  }

  // 会话过期的统一兜底
  var _fetch = window.fetch;
  if (_fetch && !window.__qsFetchWrapped) {
    window.__qsFetchWrapped = true;
    window.fetch = function () {
      return _fetch.apply(this, arguments).then(function (r) {
        if (r && r.status === 401 && !IS_LOGIN_PAGE) {
          // 登录/注册请求本身的 401 是「密码错」，不能跳转
          try {
            var u = (r.url || "") + "";
            if (u.indexOf("/api/auth/") < 0) toLogin();
          } catch (e) { toLogin(); }
        }
        return r;
      });
    };
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function render(u) {
    var isAdmin = u.role === "admin";
    var bar = document.getElementById("qsAuthBar");
    if (!bar) {
      // 没有预置账户条的页面（监测台/回看页）：直接插到内容最前面
      bar = document.createElement("div");
      bar.id = "qsAuthBar";
      bar.className = "authbar";
      var host = document.querySelector("#wrap") || document.body;
      host.insertBefore(bar, host.firstChild);
    }
    bar.innerHTML =
      '<span class="ab-u">👤 ' + esc(u.username) +
      (isAdmin ? '<span class="role">管理员</span>' : "") + "</span>" +
      '<a class="ab-l" href="/index.html">监测台</a>' +
      (isAdmin ? '<a class="ab-l" href="/admin.html">用户管理</a>' : "") +
      '<button type="button" class="ab-out" id="qsAuthOut">退出</button>';
    var out = document.getElementById("qsAuthOut");
    if (out) out.onclick = function () {
      out.disabled = true;
      fetch("/api/auth/logout", { method: "POST", cache: "no-store" })
        .catch(function () { })
        .then(function () { location.replace("/login.html"); });
    };
    // 日志页外壳里预置的隐藏入口也同步打开
    var adm = document.getElementById("qsAuthAdmin");
    if (adm) adm.hidden = !isAdmin;
  }

  function boot() {
    fetch("/api/auth/me", { cache: "no-store" })
      .then(function (r) {
        if (r.status === 401) { toLogin(); return null; }
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.ok || !d.user) return;
        window.QS_USER = d.user;
        render(d.user);
        try { document.dispatchEvent(new CustomEvent("qs:user", { detail: d.user })); } catch (e) { }
      })
      .catch(function () { });
  }

  window.QSAuth = { user: null, toLogin: toLogin };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
