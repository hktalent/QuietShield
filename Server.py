from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
import traceback
import ssl
import sys
import json
import sqlite3
import base64
import time
import os
import re
import glob
import math
import hashlib
import hmac
import secrets
import subprocess
import base64
import zipfile
import shutil
from http.cookies import SimpleCookie
from functools import partial
import user_agents  # 解析 User-Agent → 可读的设备/系统（如 iOS 12.0 iPhone）
import threading
from datetime import datetime
from urllib.parse import urlparse, parse_qs, unquote, quote_plus
from urllib.request import urlopen, Request
from urllib.error import URLError
import html

# CA 根证书：优先用 certifi 的 cacert.pem（macOS 自带 Python 常缺系统根证书，
# 否则 urlopen 访问 https 会报 CERTIFICATE_VERIFY_FAILED）
try:
    import certifi
    _CA_BUNDLE = certifi.where()
except Exception:
    _CA_BUNDLE = None

# 高德逆地理编码 API Key（从环境变量 QuietShield 读取，避免硬编码泄露）
AMAP_KEY = os.environ.get("QuietShield", "").strip()
# 服务端地址缓存：{ "lat,lon": {"address": ..., "ts": ...} }，减少重复 API 调用
_regeo_cache = {}
_REGO_FAIL_TTL = 60                # 高德返回但无地址时只缓存 60 秒，客户端会持续重试

# 监听地址：默认 0.0.0.0:8808；QS_PORT 可在本机另起一个测试实例（不影响在跑的生产实例）
ADDR = ('0.0.0.0', int(os.environ.get("QS_PORT") or 8808))
# 站点根目录：静态文件一律以它为界，禁止把 .git / server.key / logs.db 之类暴露出去
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = "logs"
VIDEO_DIR = "videos"
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(VIDEO_DIR, exist_ok=True)

# 请求体上限（默认值，具体接口可传更小的值）：超过直接 413，不读进内存
MAX_POST_BODY = 32 * 1024 * 1024
# 单次证据包导出的记录条数上限：一条内嵌音频的记录在 HTML 里约 300~400KB，
# 上万条会生成上百 MB 字符串并把单线程服务卡死（历史事故：单日 1830 条 → 727MB / 24 秒）
EXPORT_MAX_RECORDS = 4000
EXPORT_MAX_DAYS = 62

# 全局写锁：确保同设备并发分片落盘不交错
_io_lock = threading.Lock()
# 旧日志迁移锁：同一天可能有多个旧 HTML 分片，必须串行迁移避免写库交错
_migrate_lock = threading.Lock()

# TLS 上下文：由 __main__ 初始化；为 None 时按明文 HTTP 运行
SSL_CONTEXT = None

# ffmpeg 绝对路径（合并 MP4 用）；不存在时回退到 PATH 中的 ffmpeg
FFMPEG = "/Users/51pwn/anaconda3/bin/ffmpeg" if os.path.exists("/Users/51pwn/anaconda3/bin/ffmpeg") else "ffmpeg"
# 水印字体（支持中文）；macOS 系统字体路径
DRAWTEXT_FONT = "/System/Library/Fonts/Supplemental/Arial Unicode.ttf" if os.path.exists("/System/Library/Fonts/Supplemental/Arial Unicode.ttf") else "/System/Library/Fonts/Helvetica.ttc"

# 只允许安全字符，防路径穿越与文件名注入（\w 含中文与数字，故标签如"客厅"可保留）
_SAFE_RE = re.compile(r"[^\w\-]")


def _wgs84_to_gcj02(lng, lat):
    """WGS-84 → GCJ-02（火星坐标系）。
    浏览器 GPS 返回 WGS-84，高德使用 GCJ-02，不转换会偏移 100~700 米。
    中国境外坐标不做偏移，直接返回原值。"""
    import math
    a = 6378245.0          # 长半轴
    ee = 0.00669342162296594323  # 偏心率平方

    def _out_of_china(lng, lat):
        return not (73.66 < lng < 135.05 and 3.86 < lat < 53.55)

    if _out_of_china(lng, lat):
        return lng, lat

    def _transform_lat(x, y):
        ret = -100.0 + 2.0*x + 3.0*y + 0.2*y*y + 0.1*x*y + 0.2*math.sqrt(abs(x))
        ret += (20.0*math.sin(6.0*x*math.pi) + 20.0*math.sin(2.0*x*math.pi)) * 2.0/3.0
        ret += (20.0*math.sin(y*math.pi) + 40.0*math.sin(y/3.0*math.pi)) * 2.0/3.0
        ret += (160.0*math.sin(y/12.0*math.pi) + 320*math.sin(y*math.pi/30.0)) * 2.0/3.0
        return ret

    def _transform_lng(x, y):
        ret = 300.0 + x + 2.0*y + 0.1*x*x + 0.1*x*y + 0.1*math.sqrt(abs(x))
        ret += (20.0*math.sin(6.0*x*math.pi) + 20.0*math.sin(2.0*x*math.pi)) * 2.0/3.0
        ret += (20.0*math.sin(x*math.pi) + 40.0*math.sin(x/3.0*math.pi)) * 2.0/3.0
        ret += (150.0*math.sin(x/12.0*math.pi) + 300.0*math.sin(x/30.0*math.pi)) * 2.0/3.0
        return ret

    dlat = _transform_lat(lng - 105.0, lat - 35.0)
    dlng = _transform_lng(lng - 105.0, lat - 35.0)
    radlat = lat / 180.0 * math.pi
    magic = math.sin(radlat)
    magic = 1 - ee * magic * magic
    sqrtmagic = math.sqrt(magic)
    dlat = (dlat * 180.0) / ((a * (1 - ee)) / (magic * sqrtmagic) * math.pi)
    dlng = (dlng * 180.0) / (a / sqrtmagic * math.cos(radlat) * math.pi)
    return lng + dlng, lat + dlat


def _amap_get(url):
    """请求高德接口并返回 JSON。
    macOS 的 Python 常缺系统根证书 → 先带 certifi 根证书校验；
    若仍证书校验失败（根证书缺失/过期），降级为不校验证书重试一次
    （仅用于只读的地理编码查询，不涉及账号或敏感数据）。"""
    req = Request(url, headers={"User-Agent": "QuietShield/1.0"})
    ctx = ssl.create_default_context(cafile=_CA_BUNDLE) if _CA_BUNDLE else ssl.create_default_context()
    try:
        with urlopen(req, timeout=8, context=ctx) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except URLError as e:
        if not isinstance(getattr(e, "reason", None), ssl.SSLCertVerificationError):
            raise
    except ssl.SSLCertVerificationError:
        pass
    print("[regeo] 证书校验失败，降级为不校验重试（可安装/更新 certifi 根证书修复）")
    with urlopen(req, timeout=8, context=ssl._create_unverified_context()) as resp:
        return json.loads(resp.read().decode("utf-8"))


def reverse_geocode(lat, lon):
    """经纬度 → 结构化地址（高德逆地理编码）。失败返回空串。
    入参为 WGS-84（浏览器 GPS），内部自动转 GCJ-02 再调用高德。
    缓存顺序：内存 → SQLite（永久缓存，重启后仍生效）→ 高德 API。
    命中成功缓存时直接返回，不再请求高德。"""
    if not AMAP_KEY:
        return ""
    try:
        lat = float(lat)
        lon = float(lon)
    except (TypeError, ValueError):
        return ""
    # 缓存键：保留 3 位小数（约 100m），同一地点（含 GPS 轻微抖动）复用同一结果
    key = f"{lat:.3f},{lon:.3f}"
    now = datetime.now().timestamp()
    cached = _regeo_cache.get(key)
    if cached:
        # 成功结果永久有效；只有“无地址”的短期负缓存会过期
        if cached.get("address"):
            return cached["address"]
        if now - cached.get("ts", 0) < _REGO_FAIL_TTL:
            return ""
    # 内存未命中 → 查持久化缓存（成功结果永久有效，不做过期校验）
    row = _regeo_db_get(key)
    if row and row["address"]:
        _regeo_cache[key] = {"address": row["address"], "ts": row["at"] or now}
        return row["address"]
    # 邻近复用：GPS 抖动会让 3 位小数的桶来回跳（30.6735 / 30.6736），
    # 跨桶就变成一次新的高德请求，表现为"同一地点被反复转换"。
    # 这里在已缓存结果里找 300m 内最近的地址直接复用。
    best = None
    for k, v in _regeo_cache.items():
        if not v.get("address"):
            continue
        try:
            ka, kb = k.split(",")
            d = _rough_dist_m(lat, lon, float(ka), float(kb))
        except Exception:
            continue
        if d <= 300 and (best is None or d < best[0]):
            best = (d, v["address"])
    if best:
        _regeo_cache[key] = {"address": best[1], "ts": now}
        return best[1]
    try:
        # WGS-84 → GCJ-02，再传给高德（高德只认火星坐标系）
        gcj_lng, gcj_lat = _wgs84_to_gcj02(lon, lat)
        url = (
            f"https://restapi.amap.com/v3/geocode/regeo"
            f"?key={AMAP_KEY}&location={gcj_lng:.6f},{gcj_lat:.6f}&extensions=base"
        )
        data = _amap_get(url)
        if str(data.get("status")) == "1":
            addr = data.get("regeocode", {}).get("formatted_address", "")
            if addr:
                _regeo_cache[key] = {"address": addr, "ts": now}
                _regeo_db_put(key, addr)
                return addr
    except Exception as e:
        print(f"[regeo] 逆地理编码失败: {e}")
        return ""   # 网络/SSL 等异常不做负缓存，下次请求立即重试
    # 没拿到地址也缓存一小段时间，避免客户端轮询时反复触发外部请求
    _regeo_cache[key] = {"address": "", "ts": now}
    return ""


def _rough_dist_m(lat1, lon1, lat2, lon2):
    """两点间粗略距离（米），只用于缓存邻近判断，不追求精度。"""
    dlat = (lat2 - lat1) * 111320.0
    dlon = (lon2 - lon1) * 111320.0 * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(dlat, dlon)


def _lan_ipv4s():
    """本机所有可用 IPv4（排除回环/链路本地），按 en0 等物理口优先的顺序返回。"""
    ips = []
    try:
        out = subprocess.run(["ifconfig"], capture_output=True, text=True, timeout=3).stdout
        for m in re.finditer(r"inet (\d+\.\d+\.\d+\.\d+)", out):
            ip = m.group(1)
            if ip.startswith("127.") or ip.startswith("169.254."):
                continue
            if ip not in ips:
                ips.append(ip)
    except Exception as e:
        print("[netinfo] 读取网卡地址失败:", e)
    return ips


def safe_token(s, fallback="unknown"):
    s = str(s or "")
    s = _SAFE_RE.sub("_", s)
    s = s.strip("_") or fallback
    return s[:128]


# 凌晨时段后缀：文件名与解析共用同一常量，避免两处写法不一致
EARLY_SUFFIX = "_凌晨0100-0600"


def log_stem(date, tag="", early=False):
    """日志 HTML 名称（不含 .html）：noise_log_日期[_标签][_凌晨0100-0600]
    每个标签每天一个独立 HTML；记录仍共用同一个数据库/数据文件，
    页面按标签过滤显示与分页。"""
    name = f"noise_log_{date}"
    tag = safe_token(tag, fallback="") if tag else ""
    if tag:
        name += f"_{tag}"
    if early:
        name += EARLY_SUFFIX
    return name


def parse_log_stem(stem):
    """noise_log_日期[_标签][_凌晨0100-0600] → (日期, 标签, 是否凌晨)
    无法解析返回 None。旧文件（无标签段）标签返回空串，即不过滤。"""
    m = re.match(r"^noise_log_(\d{4}-\d{2}-\d{2})(?:_(.+))?$", str(stem or ""))
    if not m:
        return None
    date, tag = m.group(1), m.group(2) or ""
    # 旧文件无标签段时后缀是 "凌晨0100-0600"（没有前导下划线），新文件是 "_凌晨0100-0600"
    if tag == EARLY_SUFFIX.lstrip("_"):
        tag, early = "", True
    elif tag.endswith(EARLY_SUFFIX):
        tag, early = tag[:-len(EARLY_SUFFIX)], True
    else:
        early = False
    return date, tag, early


def get_daily_log_filename(tag="", date=None):
    """获取某日某标签的日志文件名 noise_log_YYYY-MM-DD[_标签].html
    date 传记录自身的日期时，跨零点上报的记录不会写错日志页。"""
    today = date or datetime.now().strftime("%Y-%m-%d")
    return os.path.join(LOG_DIR, log_stem(today, tag) + ".html")


def get_early_morning_log_filename(tag="", date=None):
    """凌晨(01:00~06:00)单独日志文件，按标签分离，文件名含时段起止(0100-0600)"""
    today = date or datetime.now().strftime("%Y-%m-%d")
    return os.path.join(LOG_DIR, log_stem(today, tag, True) + ".html")


def extract_mime_from_dataurl(dataurl):
    """从dataURL字符串提取mime类型"""
    if not dataurl or not dataurl.startswith("data:"):
        return None
    head = dataurl.split(",")[0]
    mime_part = head.split(":")[1].split(";")[0]
    return mime_part


# 位置抬头占位：没有定位信息时显示破折号，不再写“未上报（客户端无定位）”这类误导文案
LOC_PENDING = "—"

# 分页外壳标记：写在文件开头 300 字节内，用于区分「外壳」与旧版整文件日志
SHELL_MARK = 'name="qs-shell"'
# 静态资源版本号：写进日志页 URL，强制浏览器取最新 CSS/JS（避免旧脚本不带标签过滤参数）
ASSET_VER = "20261213d"
# 外壳结构版本：模板结构变了就升这个号，重启时 refresh_shell_markup 会把所有日志页重写成新外壳
SHELL_VER = "20261213d"


PAGE_SIZE = 20           # 每页最多显示条数
PRE_ROLL_CLIP_MS = 1000     # 样本落盘时事件前保留的上下文
POST_ROLL_CLIP_MS = 1000    # 事件后保留的上下文
MAX_BATCH_DELETE = 200   # 单次批量删除上限（防止一次刷几万条把删除事务拖死）

# 录音文件目录：logs/audio/YYYYMMDD_HHMMSS.webm（独立文件，日志库只存 URL）
AUDIO_DIR = os.path.join(LOG_DIR, "audio")
# 轻量数据库：日志记录存 SQLite，便于分页、按日期范围查询与导出
DB_PATH = os.path.join(LOG_DIR, "logs.db")
# 导出证据包目录（静态 HTML，内嵌音频，可离线打开）
EXPORT_DIR = os.path.join(LOG_DIR, "exports")
# 回收站：删除改为软删除——整行记录进 trash_record 表、录音文件移进 trash/audio，
# 管理员可一键恢复。取证系统里"误删＝证据消失"是不可接受的。
TRASH_DIR = os.path.join(LOG_DIR, "trash")
TRASH_AUDIO_DIR = os.path.join(TRASH_DIR, "audio")
# 审计日志：每次上报与每次删除都留一行 JSON（谁、什么时间、哪条、结果），
# 出现"记录没上传/记录不见了"时先看这里，不必再猜。
AUDIT_LOG = os.path.join(LOG_DIR, "audit.log")

# 旧版分页 JSON 文件名：{起}_{止}.json（启动时导入数据库后归档）
_PAGE_JSON_RE = re.compile(r"^\d{8}_\d{6}_\d{8}_\d{6}\.json$")

# 日志 HTML 外壳：只含表头、波形、导出栏与分页栏，记录存 SQLite，翻页时才按需加载
LOG_SHELL = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="qs-shell" content="paged-{shell_ver}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>噪声监测服务端日志 {tag_label}{early_tag} {boot_time}</title>
<link href="../css/1.css?v={asset_ver}" rel=stylesheet>
<script src="../js/player.js"></script>
</head>
<body>
<div class="authbar" id="qsAuthBar">
  <span class="ab-u" id="qsAuthUser">👤 …</span>
  <a class="ab-l" href="/index.html">监测台</a>
  <a class="ab-l" href="/admin.html" id="qsAuthAdmin" hidden>用户管理</a>
  <button type="button" class="ab-out" id="qsAuthOut">退出</button>
</div>
<h2>噪声监测日志{tag_label}{early_tag}</h2>
<p>《噪声污染防治法》扰民噪声：白天(>=6点 &lt;22点) &gt; 55 dB(A)；夜间 &gt; 45 dB(A)；录像由 /review.html 回看。日志创建时间：{boot_time}</p>
<p id="locLine" class="loc-bar">📍 位置：{loc_line}</p>

<!-- 当日噪声波形：横轴是当天真实时间（00:00–24:00，按真实间隔排布，不是等距散点），
     纵轴是峰值 dB。数据来自 /api/log/series（只含当前登录用户自己的记录）。
     鼠标/手指停在图上即显示该时刻的年月日时分秒与分贝。 -->
<section class="wave-card" id="waveCard">
  <div class="wc-h">
    <span class="nm">当日噪声波形</span>
    <label class="wc-only" for="waveOnlyOver" title="默认只画超过阀值（白天 55 dB / 夜间 45 dB）的样本，取消勾选显示全部">
      <input type="checkbox" id="waveOnlyOver" checked>只看超标
    </label>
    <span class="wc-sub" id="waveSub">加载中…</span>
  </div>
  <div class="wc-wrap" id="waveWrap">
    <canvas id="dayWave"></canvas>
    <div class="wc-tip" id="waveTip" hidden></div>
  </div>
  <div class="wc-legend">
    <span class="lg lg-pt">峰值 dB</span>
    <span class="lg lg-limit">红色虚线 = 阀值（白天 55 / 夜间 45 dB）</span>
    <span class="lg lg-tag">本页标签</span>
    <span class="lg lg-hint">默认只画超标样本 · 点柱子直接定位到下表对应记录（自动翻页）· 柱宽 = 时长（√ 压缩）· 鼠标停在图上或行上可看时刻与分贝</span>
  </div>
</section>

<div class="exp-bar">
  <label>导出范围：<input type="date" id="expStart"></label>
  <span>~</span>
  <label><input type="date" id="expEnd"></label>
  <button type="button" id="expBtn" class="exp-btn">导出离线证据 HTML</button>
  <span id="expMsg" class="exp-msg"></span>
</div>
<div class="pgbar" id="pgbar"></div>
<table class="log-tbl">  <!-- 日志页专用：客户端IP / UA 两列由 css/1.css 隐藏（数据仍在库里，导出证据包照旧带上），界面只留 时间/标签/持续秒/峰值dB/录音，手机横屏可看全 -->
<thead>
<tr>
<th>事件触发时间</th>
<th>标签</th>
<th>持续秒</th>
<th class="th-sort" data-sort="peak" title="点击按峰值排序（降序/升序切换）">峰值dB<span id="sortInd"></span></th>
<th>录音</th>
<th>客户端IP</th>
<th>UA</th>
</tr>
</thead>
<tbody id="logBody"></tbody>
</table>
<div class="pgbar" id="pgbar2"></div>
<script>window.__LOG_CFG__={cfg};</script>
<script src="../js/auth-ui.js?v={asset_ver}"></script>
<script src="../js/wave.js?v={asset_ver}"></script>
<script src="../js/logview.js?v={asset_ver}"></script>
</body>
</html>
"""


def _stamp_from_time_text(t):
    """'2026-11-03 10:10:10' → '20261103_101010'；解析失败用当前时间"""
    try:
        return datetime.strptime(str(t), "%Y-%m-%d %H:%M:%S").strftime("%Y%m%d_%H%M%S")
    except Exception:
        return datetime.now().strftime("%Y%m%d_%H%M%S")


def _to_float(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _record_hour(rec):
    try:
        return int(str(rec.get("t", "")).split(" ")[1].split(":")[0])
    except Exception:
        return -1


def _is_early(rec):
    return 1 <= _record_hour(rec) < 6


def _read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _audio_ext(mime):
    m = mime or ""
    if "ogg" in m: return "ogg"
    if "mp4" in m or "aac" in m: return "m4a"
    if "mpeg" in m: return "mp3"
    if "wav" in m: return "wav"
    return "webm"


def save_record_audio(name, data_url, mime, clip_start_ms=None, clip_end_ms=None):
    """dataURL 录音（旧客户端兼容路径）→ 解码后交给 save_record_audio_bytes """
    if not data_url or not data_url.startswith("data:"):
        return ""
    try:
        raw = base64.b64decode(data_url.split(",", 1)[1])
    except Exception:
        return ""
    return save_record_audio_bytes(name, raw, mime, clip_start_ms, clip_end_ms)


def save_record_audio_bytes(name, raw, mime, clip_start_ms=None, clip_end_ms=None):
    """裸字节录音 → logs/audio/<年月日时分秒>.<后缀> 独立文件，返回播放 URL（失败返回空串）。
    日志库只存该 URL，页面按页加载时再按需取音频。
    设置项 audioBoost5x 开启时，落盘后用放大 5 倍的版本直接覆盖原文件。"""
    if not raw:
        return ""
    os.makedirs(AUDIO_DIR, exist_ok=True)
    base = safe_token(name, fallback="rec")
    ext = _audio_ext(mime)
    fname, n = f"{base}.{ext}", 1
    with _io_lock:
        # 同一秒多条时加序号；但"同一条记录重传"（客户端重试/服务端重启后补发）必须命中同一文件，
        # 否则每重试一次就多留一个音频文件，数据库里的 URL 还会被换成新别名。
        while os.path.exists(os.path.join(AUDIO_DIR, fname)):
            _exist = os.path.join(AUDIO_DIR, fname)
            try:
                if os.path.getsize(_exist) == len(raw):
                    break                      # 大小一致，视为同一份样本，直接复用
            except OSError:
                pass
            n += 1
            fname = f"{base}_{n}.{ext}"
        path = os.path.join(AUDIO_DIR, fname)
        if not os.path.exists(path) or os.path.getsize(path) != len(raw):
            with open(path, "wb") as f:
                f.write(raw)
    # 先归一化重封装（把 WebM 时长写进文件头，Safari 才能正常播放/拖动短样本）
    if not normalize_audio_inplace(path):
        print(f"[音频] 归一化失败，保留原文件: {fname}")
    # 再按客户端给的事件偏移裁到前后各 1 秒（容器头由 ffmpeg 重写，绝不在前端丢分片）
    if clip_start_ms is not None and clip_end_ms is not None:
        if not trim_audio_inplace(path, clip_start_ms, clip_end_ms):
            pass   # 裁剪失败/不需要裁，保留完整片段（能播就行）
    # 放大音量：直接覆盖刚保存的版本（不另存副本）；失败则保留原文件
    if load_settings().get("audioBoost5x"):
        if not amplify_audio_inplace(path):
            print(f"[音频] 放大失败，保留原文件: {fname}")
    return f"/audio/{fname}"


def audio_path_from_url(url):
    """'/audio/xxx.webm' → 磁盘真实路径；越界或不存在返回 None"""
    if not url or not url.startswith("/audio/"):
        return None
    base = os.path.realpath(AUDIO_DIR)
    path = os.path.realpath(os.path.join(AUDIO_DIR, unquote(url[len("/audio/"):])))
    if os.path.commonpath([base, path]) != base or not os.path.isfile(path):
        return None
    return path


# ---------------- 运行设置（持久化到 logs/settings.json） ----------------
SETTINGS_FILE = os.path.join(LOG_DIR, "settings.json")
DEFAULT_SETTINGS = {"audioBoost5x": True}


def load_settings():
    """读取运行设置；文件缺失/损坏时返回默认值（录音保存默认放大 5 倍）"""
    data = {}
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}
    merged = dict(DEFAULT_SETTINGS)
    if isinstance(data, dict) and isinstance(data.get("audioBoost5x"), bool):
        merged["audioBoost5x"] = data["audioBoost5x"]
    return merged


def save_settings(patch):
    """保存设置（只接受已知键），返回保存后的完整设置"""
    with _io_lock:
        settings = load_settings()
        if isinstance(patch, dict):
            for key in DEFAULT_SETTINGS:
                if key in patch:
                    settings[key] = bool(patch[key])
        os.makedirs(LOG_DIR, exist_ok=True)
        tmp = SETTINGS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(settings, f, ensure_ascii=False, indent=2)
        os.replace(tmp, SETTINGS_FILE)
    return settings


# ---------------- 录音放大（ffmpeg 就地覆盖） ----------------
AUDIO_BOOST_GAIN = 5            # 放大倍数
AUDIO_BOOST_LIMIT = 0.95        # 峰值限幅，避免放大后削波失真
# 单条录音 dataURL 上限：正常 60~90 秒 opus 约 1~2MB，留足余量；
# 超过基本只可能是客户端样本缓冲失控（历史事故中出现过单条 62MB 的 webm）。
MAX_AUDIO_DATAURL = 16 * 1024 * 1024
# 二进制直传（Content-Type: audio/webm，body 就是裸字节）的上限；与 dataURL 上限保持一致
MAX_AUDIO_BYTES = 16 * 1024 * 1024
FFMPEG_BIN = shutil.which("ffmpeg") or next(
    (p for p in ("/Users/51pwn/anaconda3/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg",
                 "/usr/local/bin/ffmpeg") if os.path.isfile(p)), "")

# 后缀 → (编码器, 码率)；wav 直接重采样为 PCM，无损
_BOOST_CODECS = {
    "webm": ("libopus", "96k"),
    "ogg": ("libopus", "96k"),
    "m4a": ("aac", "128k"),
    "mp3": ("libmp3lame", "128k"),
    "wav": ("pcm_s16le", ""),
}


def probe_duration_sec(path):
    """用 ffprobe 读文件时长（秒）；读不到返回 None。"""
    ffprobe = os.path.join(os.path.dirname(FFMPEG_BIN), "ffprobe") if FFMPEG_BIN else None
    if not ffprobe or not os.path.isfile(ffprobe):
        ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        o = subprocess.run([ffprobe, "-v", "error", "-show_entries", "format=duration",
                            "-of", "default=nw=1:nk=1", path], capture_output=True, text=True, timeout=60).stdout.strip()
        return float(o) if o and o != "N/A" else None
    except Exception:
        return None


def cleanup_stale_norm_files():
    """清理被强杀打断留下的 *.norm.* 中间文件（ffmpeg 重封装时被杀就会残留，
    一个 60 秒样本残留约 0.7MB，长期会白占磁盘）。"""
    removed = 0
    try:
        for fn in os.listdir(AUDIO_DIR):
            if ".norm." not in fn:
                continue
            full = os.path.join(AUDIO_DIR, fn)
            try:
                if time.time() - os.path.getmtime(full) > 3600:
                    os.remove(full)
                    removed += 1
            except OSError:
                pass
    except OSError:
        pass
    if removed:
        print(f"[音频] 清理残留中间文件 {removed} 个")


def normalize_audio_inplace(path):
    """用 ffmpeg 重封装一遍录音，把 WebM 的时长信息写进文件头（最好努力，失败保留原文件）。
    浏览器 MediaRecorder 产出的 WebM 是流式的，头里没有 Duration（ffprobe 显示 N/A）：
    Safari 的 <audio> 拿不到总时长，短样本经常表现为"点了播放没声音 / 进度条不动"。
    这里只做重封装（保留 opus 编码，不放大音量），几十毫秒级开销。"""
    ext = str(path).rsplit(".", 1)[-1].lower()
    codec = _BOOST_CODECS.get(ext)
    if not FFMPEG_BIN or not codec or ext not in ("webm", "ogg"):
        return False
    tmp = f"{path}.norm.{ext}"
    cmd = [FFMPEG_BIN, "-y", "-hide_banner", "-loglevel", "error",
           "-i", path, "-vn", "-c:a", codec[0], "-b:a", codec[1] or "96k", tmp]
    try:
        r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
        if r.returncode != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) < 200:
            with _io_lock:
                if os.path.exists(tmp):
                    os.remove(tmp)
            return False
        with _io_lock:
            os.replace(tmp, path)
        return True
    except Exception:
        with _io_lock:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except Exception:
                pass
        return False


def trim_audio_inplace(path, start_ms, end_ms):
    """把已落盘的录音裁到 [start_ms, end_ms]（相对文件起点，毫秒），前后各留 1 秒。

    为什么放在服务端做：WebM 的 EBML 头与 OpusHead 只在流的第一片里，
    客户端按时间戳丢前片会得到"没有容器头的裸数据"（任何播放器都放不出来，实测踩过）。
    这里用 ffmpeg 重新封装输出，容器头是完整重写的。
    失败/窗口不合理时返回 False，原文件保持不动。"""
    try:
        start_ms = int(start_ms)
        end_ms = int(end_ms)
    except Exception:
        return False
    if start_ms < 0 or end_ms <= start_ms:
        return False
    ext = str(path).rsplit(".", 1)[-1].lower()
    codec = _BOOST_CODECS.get(ext)
    if not FFMPEG_BIN or not codec:
        return False
    dur = probe_duration_sec(path)
    if not dur or dur <= 0:
        return False
    keep_start = max(0.0, (start_ms - PRE_ROLL_CLIP_MS) / 1000.0)
    keep_end = min(dur, (end_ms + POST_ROLL_CLIP_MS) / 1000.0)
    if keep_end - keep_start <= 0.2:
        return False
    if (dur - (keep_end - keep_start)) < 0.5:      # 本来就没多少可裁的
        return False
    tmp = f"{path}.trim.{ext}"
    cmd = [FFMPEG_BIN, "-y", "-hide_banner", "-loglevel", "error",
           "-i", path, "-ss", f"{keep_start:.3f}", "-to", f"{keep_end:.3f}",
           "-map", "0:a", "-vn", "-c:a", codec[0], "-b:a", codec[1] or "96k", tmp]
    try:
        r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=180)
        if r.returncode != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) < 200:
            with _io_lock:
                if os.path.exists(tmp):
                    os.remove(tmp)
            return False
        nd = probe_duration_sec(tmp)
        if not nd or abs(nd - (keep_end - keep_start)) > 1.0:
            with _io_lock:
                if os.path.exists(tmp):
                    os.remove(tmp)
            return False
        # 解码自检：确保裁出来的文件真的能解，避免落一个坏文件
        chk = subprocess.run([FFMPEG_BIN, "-v", "error", "-i", tmp, "-f", "null", "-"],
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
        if chk.returncode != 0 or (chk.stderr or b"").strip():
            with _io_lock:
                if os.path.exists(tmp):
                    os.remove(tmp)
            return False
        with _io_lock:
            os.replace(tmp, path)
        return True
    except Exception:
        with _io_lock:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except Exception:
                pass
        return False


def amplify_audio_inplace(path):
    """用 ffmpeg 把录音放大 5 倍并峰值限幅后原子替换原文件。
    未安装 ffmpeg、格式不支持或转码失败时返回 False，原文件保持不变。"""
    ext = str(path).rsplit(".", 1)[-1].lower()
    codec = _BOOST_CODECS.get(ext)
    if not FFMPEG_BIN or not codec:
        return False
    tmp = f"{path}.boost.{ext}"
    cmd = [FFMPEG_BIN, "-y", "-hide_banner", "-loglevel", "error",
           "-i", path, "-vn",
           "-af", f"volume={AUDIO_BOOST_GAIN},alimiter=limit={AUDIO_BOOST_LIMIT}",
           "-c:a", codec[0]]
    if codec[1]:
        cmd += ["-b:a", codec[1]]
    cmd.append(tmp)
    try:
        r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
        if r.returncode != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) < 200:
            with _io_lock:
                if os.path.exists(tmp):
                    os.remove(tmp)
            return False
        with _io_lock:
            os.replace(tmp, path)
        return True
    except Exception as e:
        print(f"[音频] 放大异常: {e}")
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        return False


# ---------------- 日志库（SQLite） ----------------
_db_lock = threading.Lock()
_db_ready = False

_CREATE_SQL = """
CREATE TABLE IF NOT EXISTS records(
    ts TEXT PRIMARY KEY, date TEXT NOT NULL, hour INTEGER, t TEXT, stamp TEXT,
    tag TEXT, dur TEXT, peak REAL, audio TEXT, mime TEXT, ip TEXT, ua TEXT,
    ua_raw TEXT, addr TEXT, lat REAL, lon REAL, loc_title TEXT, uid INTEGER
);
CREATE INDEX IF NOT EXISTS idx_records_date ON records(date);
CREATE INDEX IF NOT EXISTS idx_records_peak ON records(date, peak);
-- 回收站：删除不再直接抹掉证据，整行 JSON 与录音文件先入库/入目录，管理员可恢复
CREATE TABLE IF NOT EXISTS trash_record(
    ts TEXT PRIMARY KEY, payload TEXT NOT NULL, del_at TEXT, del_by INTEGER
);
CREATE TABLE IF NOT EXISTS migrated_files(name TEXT PRIMARY KEY, at TEXT);
-- 逆地理编码持久缓存：相同/相近经纬度只调一次高德，服务重启后仍生效
CREATE TABLE IF NOT EXISTS regeo_cache(key TEXT PRIMARY KEY, address TEXT, at REAL);
-- 多用户：账号与登录会话（会话落库，服务重启后仍有效；过期/登出即删）
CREATE TABLE IF NOT EXISTS users(
    uid INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT,
    last_login TEXT
);
CREATE TABLE IF NOT EXISTS sessions(
    token TEXT PRIMARY KEY,
    uid INTEGER NOT NULL,
    created REAL,
    last_seen REAL,
    ip TEXT,
    ua TEXT
);
-- 多终端远程控制：同账号下每台终端登记一行（心跳刷新），指令经服务端中转
CREATE TABLE IF NOT EXISTS devices(
    uid INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    name TEXT,
    platform TEXT,
    ip TEXT,
    ua TEXT,
    first_seen REAL,
    last_seen REAL,
    state TEXT,
    PRIMARY KEY(uid, device_id)
);
CREATE TABLE IF NOT EXISTS device_cmd(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid INTEGER NOT NULL,
    target TEXT NOT NULL,
    cmd TEXT NOT NULL,
    args TEXT,
    created REAL,
    created_by TEXT,
    delivered REAL,
    acked REAL,
    ok INTEGER,
    result TEXT
);
CREATE INDEX IF NOT EXISTS idx_devcmd_target ON device_cmd(uid, target, acked);
"""


def _db_conn():
    con = sqlite3.connect(DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    return con


def init_db():
    global _db_ready
    if _db_ready:
        return
    with _db_lock:
        if _db_ready:
            return
        os.makedirs(LOG_DIR, exist_ok=True)
        con = _db_conn()
        try:
            con.executescript(_CREATE_SQL)
            # 老库补列：records.uid（录音归属用户）。SQLite 不支持 ADD COLUMN IF NOT EXISTS，
            # 用 PRAGMA 判断后再加，可重复执行。
            cols = {r[1] for r in con.execute("PRAGMA table_info(records)").fetchall()}
            if "uid" not in cols:
                con.execute("ALTER TABLE records ADD COLUMN uid INTEGER")
            con.execute("CREATE INDEX IF NOT EXISTS idx_records_uid ON records(uid)")
            con.commit()
        finally:
            con.close()
        _db_ready = True


def _regeo_db_get(key):
    """读持久化地址缓存，返回 sqlite Row（address/at）或 None"""
    try:
        init_db()
        with _db_lock:
            con = _db_conn()
            try:
                return con.execute(
                    "SELECT address, at FROM regeo_cache WHERE key=?", (key,)).fetchone()
            finally:
                con.close()
    except Exception:
        return None


def _regeo_db_put(key, address):
    """成功解析的地址写入持久化缓存（重启后无需再调高德）"""
    try:
        init_db()
        with _db_lock:
            con = _db_conn()
            try:
                con.execute(
                    "INSERT OR REPLACE INTO regeo_cache(key,address,at) VALUES(?,?,?)",
                    (key, address, datetime.now().timestamp()))
                con.commit()
            finally:
                con.close()
    except Exception as e:
        print(f"[regeo] 写缓存失败: {e}")


def is_file_migrated(name):
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            return con.execute("SELECT 1 FROM migrated_files WHERE name=?", (name,)).fetchone() is not None
        finally:
            con.close()


def mark_file_migrated(name):
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute("INSERT OR REPLACE INTO migrated_files(name, at) VALUES(?,?)",
                        (name, datetime.now().strftime("%Y-%m-%d %H:%M:%S")))
            con.commit()
        finally:
            con.close()


# ==================== 账户 / 会话 ====================
# 设计要点：
# 1) 密码只存 PBKDF2-HMAC-SHA256 派生值（每账号独立随机盐），不存明文也不可逆；
# 2) 登录态是服务端会话（sessions 表）+ HttpOnly Cookie，重启服务不掉线；
# 3) 录音记录带 uid，普通用户只见自己的数据，管理员见全部；
# 4) 首次启动自动创建管理员 xxyxx；已存在则不覆盖（避免把改过的密码重置回去）。
SESSION_COOKIE = "qs_sid"
SESSION_TTL = 30 * 24 * 3600      # 30 天滑动过期
PBKDF2_ROUNDS = 260000
ADMIN_USERNAME = "xxyxx"
ADMIN_PASSWORD = "Miracle***888"
# 登录失败限流：同一 IP 连续失败 5 次锁 60 秒，防止在线爆破
_LOGIN_FAILS = {}
_LOGIN_FAIL_LOCK = threading.Lock()
_LOGIN_MAX_FAIL = 5
_LOGIN_LOCK_SEC = 60

_USERS_SQL = """CREATE TABLE IF NOT EXISTS users(
    uid INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT,
    last_login TEXT
)"""


def hash_password(password):
    """密码 → 'pbkdf2_sha256$轮数$盐hex$摘要hex'"""
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", str(password).encode("utf-8"), salt, PBKDF2_ROUNDS)
    return f"pbkdf2_sha256${PBKDF2_ROUNDS}${salt.hex()}${dk.hex()}"


def verify_password(password, stored):
    """常数时间比较，避免时序侧信道；格式不认识一律判失败"""
    try:
        algo, rounds, salt_hex, hash_hex = str(stored).split("$")
        if algo != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", str(password).encode("utf-8"),
                                 bytes.fromhex(salt_hex), int(rounds))
        return hmac.compare_digest(dk.hex(), hash_hex)
    except Exception:
        return False


def valid_username(name):
    """账号规则：3~32 位，字母/数字/下划线/点/连字符，允许中文"""
    name = str(name or "").strip()
    if not (3 <= len(name) <= 32):
        return ""
    if re.search(r"[\s/'\"\\<>&%]", name):
        return ""
    return name


def valid_password(pw):
    pw = str(pw or "")
    return pw if len(pw) >= 6 and len(pw) <= 128 else ""


def _user_row_to_dict(row):
    if row is None:
        return None
    return {"uid": row["uid"], "username": row["username"], "role": row["role"],
            "active": int(row["active"] or 0), "created_at": row["created_at"] or "",
            "last_login": row["last_login"] or ""}


def get_user_by_name(username):
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            return _user_row_to_dict(con.execute(
                "SELECT * FROM users WHERE username=?", (str(username),)).fetchone())
        finally:
            con.close()


def get_user_by_uid(uid):
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            return _user_row_to_dict(con.execute(
                "SELECT * FROM users WHERE uid=?", (int(uid),)).fetchone())
        finally:
            con.close()


def create_user(username, password, role="user", active=1):
    """建账号；用户名重复抛 ValueError。返回 uid"""
    name = valid_username(username)
    if not name:
        raise ValueError("账号需 3~32 位，不能含空格或特殊符号")
    pw = valid_password(password)
    if not pw:
        raise ValueError("密码至少 6 位")
    role = "admin" if role == "admin" else "user"
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            cur = con.execute(
                "INSERT INTO users(username, pass_hash, role, active, created_at) VALUES(?,?,?,?,?)",
                (name, hash_password(pw), role, 1 if active else 0,
                 datetime.now().strftime("%Y-%m-%d %H:%M:%S")))
            con.commit()
            return cur.lastrowid
        except sqlite3.IntegrityError:
            raise ValueError("该账号已存在")
        finally:
            con.close()


def ensure_admin():
    """首次启动创建管理员；已存在则原样保留（不改密码）"""
    try:
        init_db()
        with _db_lock:
            con = _db_conn()
            try:
                con.execute(_USERS_SQL)
                con.commit()
                row = con.execute("SELECT uid FROM users WHERE username=?", (ADMIN_USERNAME,)).fetchone()
            finally:
                con.close()
        if row:
            return row["uid"]
        uid = create_user(ADMIN_USERNAME, ADMIN_PASSWORD, role="admin")
        print(f"[账户] 已创建管理员 {ADMIN_USERNAME}（uid={uid}）")
        return uid
    except Exception as e:
        print(f"[账户] 初始化管理员失败: {e}")
        return None


def list_users():
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute("SELECT * FROM users ORDER BY uid").fetchall()
            counts = dict(con.execute(
                "SELECT uid, COUNT(*) FROM records GROUP BY uid").fetchall())
        finally:
            con.close()
    out = []
    for r in rows:
        d = _user_row_to_dict(r)
        # 管理员看到的是全库，records 计数只对普通用户有意义，管理员单独给总数
        d["records"] = counts.get(d["uid"], 0)
        out.append(d)
    return out


def count_all_records():
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            return con.execute("SELECT COUNT(*) FROM records").fetchone()[0]
        finally:
            con.close()


def update_user(uid, password=None, active=None, role=None):
    """改密码 / 启停 / 角色。返回 True 表示有改动"""
    sets, args = [], []
    if password is not None:
        pw = valid_password(password)
        if not pw:
            raise ValueError("密码至少 6 位")
        sets.append("pass_hash=?")
        args.append(hash_password(pw))
    if active is not None:
        sets.append("active=?")
        args.append(1 if active else 0)
    if role is not None:
        sets.append("role=?")
        args.append("admin" if role == "admin" else "user")
    if not sets:
        return False
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute(f"UPDATE users SET {', '.join(sets)} WHERE uid=?", args + [int(uid)])
            con.commit()
        finally:
            con.close()
    # 改密码/停用后，把该账号已登录的会话全部作废
    if password is not None or (active is not None and not active):
        kill_user_sessions(uid)
    return True


def delete_user(uid, transfer_to=None):
    """删账号。transfer_to 给定时先把其录音记录转给该用户（默认转给管理员）"""
    init_db()
    moved = 0
    with _db_lock:
        con = _db_conn()
        try:
            if transfer_to is not None:
                cur = con.execute("UPDATE records SET uid=? WHERE uid=?", (int(transfer_to), int(uid)))
                moved = cur.rowcount or 0
            con.execute("DELETE FROM sessions WHERE uid=?", (int(uid),))
            con.execute("DELETE FROM users WHERE uid=?", (int(uid),))
            con.commit()
        finally:
            con.close()
    return moved


def reassign_records(from_uid, to_uid):
    """把 from_uid 的记录（from_uid=0 表示所有无主记录）转给 to_uid"""
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            if int(from_uid) == 0:
                cur = con.execute("UPDATE records SET uid=? WHERE uid IS NULL OR uid=0", (int(to_uid),))
            else:
                cur = con.execute("UPDATE records SET uid=? WHERE uid=?", (int(to_uid), int(from_uid)))
            con.commit()
            return cur.rowcount or 0
        finally:
            con.close()


def adopt_orphan_records(admin_uid):
    """把历史/迁移进来的「无主」录音统一归到管理员（需求：现有录音数据全部归属管理员）"""
    if not admin_uid:
        return 0
    n = reassign_records(0, admin_uid)
    if n:
        print(f"[账户] 已把 {n} 条无主录音记录归属给管理员 uid={admin_uid}")
    return n


def create_session(uid, ip="", ua=""):
    token = secrets.token_urlsafe(32)
    now = time.time()
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute("DELETE FROM sessions WHERE last_seen<?", (now - SESSION_TTL,))
            con.execute("INSERT INTO sessions(token,uid,created,last_seen,ip,ua) VALUES(?,?,?,?,?,?)",
                        (token, int(uid), now, now, str(ip or "")[:64], str(ua or "")[:300]))
            con.execute("UPDATE users SET last_login=? WHERE uid=?",
                        (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), int(uid)))
            con.commit()
        finally:
            con.close()
    return token


def get_session(token):
    if not token:
        return None
    init_db()
    now = time.time()
    with _db_lock:
        con = _db_conn()
        try:
            row = con.execute(
                "SELECT s.uid, s.last_seen, u.username, u.role, u.active FROM sessions s "
                "JOIN users u ON u.uid=s.uid WHERE s.token=?", (str(token),)).fetchone()
            if not row:
                return None
            if now - float(row["last_seen"] or 0) > SESSION_TTL:
                con.execute("DELETE FROM sessions WHERE token=?", (str(token),))
                con.commit()
                return None
            if not int(row["active"] or 0):
                return None
            # 滑动续期：10 分钟以上才写一次，避免每个请求都写库
            if now - float(row["last_seen"] or 0) > 600:
                con.execute("UPDATE sessions SET last_seen=? WHERE token=?", (now, str(token)))
                con.commit()
            return {"uid": int(row["uid"]), "username": row["username"], "role": row["role"]}
        finally:
            con.close()


def destroy_session(token):
    if not token:
        return
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute("DELETE FROM sessions WHERE token=?", (str(token),))
            con.commit()
        finally:
            con.close()


def kill_user_sessions(uid):
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute("DELETE FROM sessions WHERE uid=?", (int(uid),))
            con.commit()
        finally:
            con.close()


_REG_LOCK = threading.Lock()
_REG_HITS = {}          # ip -> [时间戳...]
REG_PER_IP_HOUR = 5     # 每个 IP 每小时最多注册 5 个账号（防刷号占库）


def _register_allowed(ip):
    """注册限速：返回 True 表示放行"""
    now = time.time()
    with _REG_LOCK:
        hits = [t for t in _REG_HITS.get(ip, []) if now - t < 3600]
        if len(hits) >= REG_PER_IP_HOUR:
            _REG_HITS[ip] = hits
            return False
        hits.append(now)
        _REG_HITS[ip] = hits
        return True


def _prune_login_fails():
    """登录失败表按时间清理，避免被随机账号名撑爆内存"""
    now = time.time()
    with _LOGIN_FAIL_LOCK:
        for k, (n, ts) in list(_LOGIN_FAILS.items()):
            if now - ts > _LOGIN_LOCK_SEC * 4:
                _LOGIN_FAILS.pop(k, None)


def _login_locked(key):
    with _LOGIN_FAIL_LOCK:
        rec = _LOGIN_FAILS.get(key)
        if not rec:
            return 0
        n, ts = rec
        if n < _LOGIN_MAX_FAIL:
            return 0
        left = int(_LOGIN_LOCK_SEC - (time.time() - ts))
        return max(0, left)


def _login_fail(key):
    with _LOGIN_FAIL_LOCK:
        n = (_LOGIN_FAILS.get(key) or (0, 0))[0]
        _LOGIN_FAILS[key] = (n + 1, time.time())


def _login_ok(key):
    with _LOGIN_FAIL_LOCK:
        _LOGIN_FAILS.pop(key, None)


def _uid_scope(user):
    """查询作用域：管理员 → None（不过滤）；普通用户 → 自己的 uid"""
    if not user:
        return -1
    if user.get("role") == "admin":
        return None
    return int(user.get("uid") or 0)


def user_has_log_scope(date, tag="", early=False, uid=None):
    """普通用户在某个日志范围（日期/标签/凌晨段）内是否有记录。
    uid=None 表示管理员视角，恒为 True。页面级归属校验与导出列表都用它。"""
    if uid is None:
        return True
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(date or "")):
        return False
    init_db()
    where, args = _log_where(date, early, tag, uid)
    with _db_lock:
        con = _db_conn()
        try:
            row = con.execute(f"SELECT 1 FROM records WHERE {where} LIMIT 1", args).fetchone()
        finally:
            con.close()
    return bool(row)


def export_owner(path):
    """导出物的归属 uid（同目录 sidecar 文件 .owner）；没有 sidecar 返回 None（视为管理员生成）"""
    try:
        with open(str(path) + ".owner", "r", encoding="utf-8") as f:
            return int((f.read() or "").strip() or 0)
    except (OSError, ValueError):
        return None


def mark_export_owner(path, uid):
    """记录导出物是谁生成的，供普通用户下载时的归属校验"""
    try:
        with open(str(path) + ".owner", "w", encoding="utf-8") as f:
            f.write(str(int(uid)))
    except OSError:
        pass


def _record_values(date, rec):
    """记录 dict → 数据库一行（顺序与 INSERT 列一致）"""
    hour = _record_hour(rec)
    uid = rec.get("uid")
    try:
        uid = int(uid) if uid not in (None, "") else None
    except (TypeError, ValueError):
        uid = None
    return (
        str(rec.get("ts") or ""), date, hour, str(rec.get("t") or ""), str(rec.get("stamp") or ""),
        str(rec.get("tag") or ""), str(rec.get("dur") or ""), _to_float(rec.get("peak")),
        str(rec.get("audio") or ""), str(rec.get("mime") or ""), str(rec.get("ip") or ""),
        str(rec.get("ua") or ""), str(rec.get("uaRaw") or ""), str(rec.get("addr") or ""),
        rec.get("lat"), rec.get("lon"), str(rec.get("locTitle") or ""), uid,
    )


_INSERT_SQL = """INSERT OR REPLACE INTO records
(ts,date,hour,t,stamp,tag,dur,peak,audio,mime,ip,ua,ua_raw,addr,lat,lon,loc_title,uid)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"""


def record_owner_by_ts(ts):
    """查某条 ts 记录的归属：返回 (uid, 是否存在)。uid 可能为 None（历史无主记录）"""
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            row = con.execute("SELECT uid FROM records WHERE ts=?", (str(ts),)).fetchone()
        finally:
            con.close()
    if not row:
        return None, False
    return (int(row["uid"]) if row["uid"] is not None else None), True


def record_audio_by_ts(ts):
    """查某条 ts 已保存的音频 URL（没有则返回空串）。
    重传幂等用：归一化/裁剪/放大都会改写文件，靠文件大小判断"是不是同一份样本"并不可靠。"""
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            row = con.execute("SELECT audio FROM records WHERE ts=?", (str(ts),)).fetchone()
        finally:
            con.close()
    return (row["audio"] or "") if row else ""


def append_log_record(date, record):
    """写入一条记录（ts 为主键，重复上报自动覆盖）"""
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute(_INSERT_SQL, _record_values(date, record))
            con.commit()
        finally:
            con.close()


def append_log_records(date, records):
    """批量写入（旧日志迁移用，减少事务次数）"""
    if not records:
        return 0
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.executemany(_INSERT_SQL, [_record_values(date, r) for r in records])
            con.commit()
        finally:
            con.close()
    return len(records)


def _row_to_record(row):
    return {
        "t": row["t"] or "", "ts": row["ts"] or "", "stamp": row["stamp"] or "",
        "tag": row["tag"] or "", "dur": row["dur"] or "", "peak": row["peak"],
        "audio": row["audio"] or "", "mime": row["mime"] or "", "ip": row["ip"] or "",
        "ua": row["ua"] or "", "uaRaw": row["ua_raw"] or "", "addr": row["addr"] or "",
        "lat": row["lat"], "lon": row["lon"], "locTitle": row["loc_title"] or "",
        "uid": row["uid"],
    }


def list_tags_for_date(date, early=False, uid=None):
    """某天出现过的标签（去重升序），供旧日志迁移后按标签建独立日志页。
    uid 为 None 表示不过滤（管理员）；否则只看该用户的记录。"""
    init_db()
    where = "date=?"
    args = [date]
    if early:
        where += " AND hour>=1 AND hour<6"
    if uid is not None:
        where += " AND uid=?"
        args.append(int(uid))
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                f"SELECT DISTINCT tag FROM records WHERE {where} ORDER BY tag", args).fetchall()
        finally:
            con.close()
    return [r["tag"] or "" for r in rows]


_SORT_SQL = {
    "time": "ts ASC",
    "time_desc": "ts DESC",
    "peak_desc": "peak DESC, ts ASC",
    "peak_asc": "peak ASC, ts ASC",
}


def _log_where(date, early=False, tag="", uid=None):
    """日志查询条件：日期 + 可选凌晨时段 + 可选标签（标签为空表示不过滤）+ 可选归属用户。
    返回 (where 子句, 参数列表)，供分页/导出/打包共用。uid=None 表示不过滤（管理员视角）。"""
    where, args = "date=?", [date]
    if early:
        where += " AND hour>=1 AND hour<6"
    tag = str(tag or "")
    if tag:
        where += " AND tag=?"
        args.append(tag)
    if uid is not None:
        where += " AND uid=?"
        args.append(int(uid))
    return where, args


def query_log_page(date, page=0, size=PAGE_SIZE, sort="time", early=False, tag="", uid=None,
                   find_ts=None):
    """按日期取一页（sort: time / time_desc / peak_desc / peak_asc）。

    find_ts 非空时额外返回该条记录在这份排序结果中的位置（locate.index / locate.page），
    供波形图点击柱子后直接跳到对应表格页，不用前端一页页试。"""
    init_db()
    where, args = _log_where(date, early, tag, uid)
    order = _SORT_SQL.get(sort, _SORT_SQL["time"])
    try:
        page = max(0, int(page))
        size = max(1, min(200, int(size or PAGE_SIZE)))
    except (TypeError, ValueError):
        page, size = 0, PAGE_SIZE
    locate = None
    with _db_lock:
        con = _db_conn()
        try:
            total = con.execute(f"SELECT COUNT(*) FROM records WHERE {where}", args).fetchone()[0]
            rows = con.execute(
                f"SELECT * FROM records WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                args + [size, page * size]).fetchall()
            if find_ts:
                key = str(find_ts)
                hit = con.execute(
                    f"SELECT ts FROM records WHERE {where} AND ts=?", args + [key]).fetchone()
                if hit:
                    if sort == "time_desc":
                        cmp, tail = "ts>?", args
                    elif sort in ("peak_desc", "peak_asc"):
                        # 按峰值排序时位置没有意义：告诉前端这条记录存在，让它切回按时间排
                        cmp, tail = None, None
                    else:
                        cmp, tail = "ts<?", args
                    if cmp:
                        idx = con.execute(
                            f"SELECT COUNT(*) FROM records WHERE {where} AND {cmp}",
                            tail + [key]).fetchone()[0]
                        locate = {"ts": key, "index": idx, "page": idx // size,
                                  "size": size, "sort": sort}
                    else:
                        locate = {"ts": key, "index": None, "page": None,
                                  "size": size, "sort": sort, "needTimeSort": True}
        finally:
            con.close()
    out = {"date": date, "tag": tag, "page": page, "size": size, "total": total,
           "rows": [_row_to_record(r) for r in rows]}
    if find_ts:
        out["locate"] = locate
    return out


def query_log_range(start, end, tag="", uid=None):
    """按日期范围（含首尾）取全部记录，供导出证据包"""
    init_db()
    where, args = "date>=? AND date<=?", [start, end]
    tag = str(tag or "")
    if tag:
        where += " AND tag=?"
        args.append(tag)
    if uid is not None:
        where += " AND uid=?"
        args.append(int(uid))
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                f"SELECT * FROM records WHERE {where} ORDER BY ts ASC", args).fetchall()
        finally:
            con.close()
    return [_row_to_record(r) for r in rows]


def query_log_all(date, early=False, tag="", uid=None):
    """取某一天（可只取凌晨时段、可只取某标签）的全部记录，按时间升序 —— 离线 ZIP 打包用"""
    init_db()
    where, args = _log_where(date, early, tag, uid)
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                f"SELECT * FROM records WHERE {where} ORDER BY ts ASC", args).fetchall()
        finally:
            con.close()
    return [_row_to_record(r) for r in rows]


def exportable_records(recs):
    """证据包只保留有录音且峰值大于 0 的记录（无录音/峰值 0 的整行剔除）"""
    out = []
    for r in recs:
        if not r.get("audio"):
            continue
        try:
            peak = float(r.get("peak") or 0)
        except (TypeError, ValueError):
            peak = 0.0
        if peak <= 0:
            continue
        out.append(r)
    return out


def query_export_count(date, early=False, tag="", uid=None):
    """某天可导出的记录数（有录音且峰值 > 0），供导出界面显示"""
    init_db()
    where, args = _log_where(date, early, tag, uid)
    where += " AND audio<>'' AND peak IS NOT NULL AND peak>0"
    with _db_lock:
        con = _db_conn()
        try:
            return con.execute(
                f"SELECT COUNT(*) FROM records WHERE {where}", args).fetchone()[0]
        finally:
            con.close()


def count_export_records(start, end, tag="", uid=None):
    """日期范围内可导出的记录数（有录音且峰值 > 0）—— 导出前的容量闸门"""
    init_db()
    where, args = "date>=? AND date<=?", [start, end]
    if tag:
        where += " AND tag=?"
        args.append(tag)
    if uid is not None:
        where += " AND uid=?"
        args.append(int(uid))
    where += " AND audio<>'' AND peak IS NOT NULL AND peak>0"
    with _db_lock:
        con = _db_conn()
        try:
            return int(con.execute(f"SELECT COUNT(*) FROM records WHERE {where}", args).fetchone()[0])
        finally:
            con.close()


_EXT_MIME = {"webm": "audio/webm", "ogg": "audio/ogg", "m4a": "audio/mp4",
             "mp3": "audio/mpeg", "wav": "audio/wav"}


def _audio_to_data_url(url, mime=""):
    """独立音频文件 → dataURL（导出离线证据包时内嵌，不再依赖服务器）"""
    path = audio_path_from_url(url)
    if not path:
        return ""
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except OSError:
        return ""
    mt = (mime or "").split(";")[0].strip() or _EXT_MIME.get(
        path.rsplit(".", 1)[-1].lower(), "audio/webm")
    return f"data:{mt};base64,{base64.b64encode(raw).decode()}"


def _player_js_source():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "js", "player.js")
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


def build_evidence_html(start, end, tag="", uid=None):
    """生成可离线打开的静态证据日志（音频内嵌 dataURL，无服务器也能播放）。
    传入标签时只导出该标签的记录（与标签日志页一致）；uid 限定导出哪个用户的数据。"""
    tag = str(tag or "")
    recs = query_log_range(start, end, tag, uid)
    peaks = [_to_float(r.get("peak")) for r in recs] or [0.0]
    audios = []
    rows = []
    for i, r in enumerate(recs):
        data_url = _audio_to_data_url(r.get("audio"), r.get("mime"))
        idx = -1
        if data_url:
            idx = len(audios)
            audios.append(data_url)
        loc = html.escape(r.get("locTitle") or "", quote=True)
        if idx >= 0:
            # 2026-12-09：录音列只保留「5倍音量播放」
            au = f'<button class="au-btn" data-i="{idx}" data-mode="boost" title="5倍音量播放">🔊</button>'
        else:
            au = '<span style="color:#888">无录音</span>'
        rows.append(
            "<tr>"
            f'<td title="📍 {loc}">{html.escape(r.get("t") or "")}</td>'
            f"<td>{html.escape(r.get('tag') or '')}</td>"
            f"<td>{html.escape(str(r.get('dur') or ''))}</td>"
            f"<td>{html.escape(str(r.get('peak') if r.get('peak') is not None else ''))}</td>"
            f"<td class='au'>{au}</td>"
            f"<td>{html.escape(r.get('ip') or '')}</td>"
            f"<td title=\"{html.escape(r.get('uaRaw') or '', quote=True)}\">{html.escape(r.get('ua') or '')}</td>"
            "</tr>")
    gen = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    audio_json = json.dumps(audios, ensure_ascii=False)
    player = _player_js_source()
    doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>噪声监测证据日志 {start} ~ {end}{(' · ' + html.escape(tag)) if tag else ''}</title>
<style>
body{{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:20px;color:#222;background:#fff}}
h1{{font-size:20px;margin:0 0 8px}}
.meta{{background:#eef;padding:8px 12px;border-radius:6px;font-size:13px;line-height:1.7;margin-bottom:12px}}
table{{width:100%;border-collapse:collapse;font-size:13px}}
th,td{{border:1px solid #d5d9e0;padding:6px 8px;text-align:left;vertical-align:middle}}
th{{background:#f4f6fa;position:sticky;top:0}}
tr:nth-child(even) td{{background:#fafbfd}}
.au{{white-space:nowrap}}
.au-btn{{font-size:14px;line-height:1;padding:5px 7px;margin-right:4px;border:1px solid #ccd;border-radius:4px;background:#fff;cursor:pointer}}
.au-btn:hover{{background:#eef4ff;border-color:#8ab}}
.note{{color:#666;font-size:12px;margin-top:10px;line-height:1.6}}
</style>
</head>
<body>
<h1>噪声监测证据日志{('（标签：' + html.escape(tag) + '）') if tag else ''}</h1>
<div class="meta">
区间：{html.escape(start)} ~ {html.escape(end)}{('　标签：' + html.escape(tag)) if tag else ''}　记录数：{len(recs)}　最高峰值：{max(peaks):.1f} dB<br>
判定参考：《噪声污染防治法》白天(≥6点 &lt;22点) &gt; 55 dB(A)；夜间 &gt; 45 dB(A)<br>
生成时间：{gen}　生成工具：QuietShield
</div>
<table>
<thead><tr>
<th>事件触发时间</th><th>标签</th><th>持续秒</th><th>峰值dB</th><th>录音</th><th>客户端IP</th><th>UA</th>
</tr></thead>
<tbody>
{''.join(rows) or '<tr><td colspan="7" style="color:#888">该区间暂无记录</td></tr>'}
</tbody>
</table>
<p class="note">本文件为独立静态证据包：录音已以 dataURL 内嵌，无需服务器即可播放与存档。点击 🔊 以 5 倍音量播放。</p>
<script>
{player}
var __AUDIOS = {audio_json};
document.querySelectorAll('button[data-i]').forEach(function (b) {{
  b.onclick = function () {{
    var src = __AUDIOS[Number(b.dataset.i)];
    if (!src) return;
    if (b.dataset.mode === 'boost') playBoostAudio(src);
    else if (b.dataset.mode === 'clear') playClearAudio(src);
    else playRawAudio(src);
  }};
}});
</script>
</body>
</html>"""
    return doc, len(recs)


def _offline_js_source():
    """离线 ZIP 内的分页/播放脚本（与在线 logview.js 相互独立，不依赖 fetch）"""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "js", "logoffline.js")
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


_OFFLINE_CSS = """
body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:20px;color:#222;background:#fff}
h1{font-size:20px;margin:0 0 10px}
.meta{background:#eef;padding:8px 12px;border-radius:6px;font-size:13px;line-height:1.8;margin-bottom:12px}
.meta b{font-weight:600}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{border:1px solid #d5d9e0;padding:6px 8px;text-align:left;vertical-align:middle}
th{background:#f4f6fa;position:sticky;top:0}
tr:nth-child(even) td{background:#fafbfd}
th.th-sort{cursor:pointer;user-select:none}
.au{white-space:nowrap}
.au audio{height:32px;max-width:240px;vertical-align:middle}
.pbtn{font-size:13px;line-height:1;padding:5px 8px;margin-right:4px;border:1px solid #ccd;border-radius:4px;background:#fff;cursor:pointer}
.pbtn:hover{background:#eef4ff;border-color:#8ab}
.pgbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:10px 0}
.pg-btn,.pg-nav{font-size:13px;padding:4px 9px;border:1px solid #ccd;border-radius:4px;background:#fff;cursor:pointer}
.pg-btn:hover,.pg-nav:hover{background:#eef4ff;border-color:#8ab}
.pg-btn.active{background:#2f6fed;border-color:#2f6fed;color:#fff}
.pg-info{color:#666;font-size:12px;margin-left:6px}
.pg-dots{color:#888}
.note{color:#666;font-size:12px;margin-top:12px;line-height:1.7}
"""


def build_offline_log_html(meta):
    """离线日志页：记录由 data/log.js 以 <script> 方式载入，
    因此 file:// 直接双击也能分页；录音用相对路径 audio/xxx 播放。"""
    date = html.escape(str(meta.get("date") or ""))
    early = bool(meta.get("early"))
    tag = str(meta.get("tag") or "")
    tag_html = html.escape(tag)
    title = (f"噪声监测日志 {date}" +
             (f"（标签：{tag}）" if tag else "") +
             ("（凌晨 01:00-06:00）" if early else ""))
    loc = html.escape(str(meta.get("location") or "—"))
    count = int(meta.get("count") or 0)
    exported = html.escape(str(meta.get("exported_at") or ""))
    tag_line = f"　<b>标签：</b>{tag_html}" if tag else ""
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{html.escape(title)}（离线证据包）</title>
<style>{_OFFLINE_CSS}</style>
</head>
<body>
<h1>{html.escape(title)}</h1>
<div class="meta">
<b>日期：</b>{date}{tag_line}　<b>记录数：</b><span id="mTotal">{count}</span>　<b>位置：</b>{loc}<br>
判定参考：《噪声污染防治法》扰民噪声：白天(≥6点 &lt;22点) &gt; 55 dB(A)；夜间 &gt; 45 dB(A)<br>
<b>导出时间：</b>{exported}
</div>
<div class="pgbar" id="pgbar"></div>
<table>
<thead>
<tr>
<th>事件触发时间</th><th>标签</th><th>持续秒</th>
<th class="th-sort" data-sort="peak" title="点击按峰值排序（降序/升序切换）">峰值dB<span id="sortInd"></span></th>
<th>录音</th><th>客户端IP</th><th>UA</th>
</tr>
</thead>
<tbody id="logBody"></tbody>
</table>
<div class="pgbar" id="pgbar2"></div>
<p class="note">本文件与同目录 js/、data/、audio/ 构成离线证据包：双击 index.html 即可分页浏览。点击 🔊 以 5 倍音量播放；该播放需通过本地服务器打开（浏览器安全策略禁止在 file:// 下读取并处理本地音频），例如在该目录执行 python3 -m http.server 8000 后访问 http://localhost:8000/ 。</p>
<script src="data/log.js"></script>
<script src="js/player.js"></script>
<script src="js/offline.js"></script>
</body>
</html>"""


def build_offline_log_zip(stem, uid=None):
    """按日志名（不含 .html）打包离线证据 ZIP：html + js + json + 音频。
    日志名形如 noise_log_日期[_标签][_凌晨0100-0600]，打包只含该标签的记录。
    返回 (zip 路径, 记录数, 音频文件数)；名称非法或日期解析失败返回 None。"""
    stem = str(stem or "").strip()
    if not re.fullmatch(r"noise_log_[^/\\]+", stem) or ".." in stem:
        return None
    parsed = parse_log_stem(stem)
    if not parsed:
        return None
    date, tag, early = parsed
    # 证据包只保留有录音且峰值 > 0 的记录（按标签过滤）
    recs = exportable_records(query_log_all(date, early, tag, uid))
    meta = {
        "name": stem,
        "date": date,
        "tag": tag,
        "early": early,
        "count": len(recs),
        "location": latest_location_line(date, tag),
        "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }
    # 只打包本日志实际引用的音频，避免把整个 audio 目录塞进证据包；
    # 音频放在 audio/ 目录，离线页通过相对路径实时 fetch 读取，不再内嵌 base64
    # （否则 data/audio.js 会重复存放整份音频，可达数百 MB，页面打开极慢）
    audio_map = {}
    for r in recs:
        p = audio_path_from_url(r.get("audio"))
        if not p:
            continue
        fname = os.path.basename(p)
        audio_map[fname] = p
        r["audio"] = "audio/" + fname   # 记录字段改为离线相对路径
    payload = {"meta": meta, "records": recs}
    # data/log.js：用 <script> 注入数据，绕开 file:// 下 fetch 被浏览器禁止的问题
    data_js = ("window.__QS_LOG__ = " +
               json.dumps(payload, ensure_ascii=False).replace("<", "\\u003c") + ";\n")
    data_json = json.dumps(payload, ensure_ascii=False, indent=1)
    os.makedirs(EXPORT_DIR, exist_ok=True)
    zip_name = f"{stem}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"
    zip_path = os.path.join(EXPORT_DIR, zip_name)
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("index.html", build_offline_log_html(meta))
        z.writestr("js/offline.js", _offline_js_source())
        z.writestr("js/player.js", _player_js_source())
        z.writestr("data/log.js", data_js)
        z.writestr("data/log.json", data_json)
        for fname, p in sorted(audio_map.items()):
            z.write(p, f"audio/{fname}", compress_type=zipfile.ZIP_STORED)
    return zip_path, len(recs), len(audio_map)


def list_log_html_stems(uid=None):
    """logs/ 下所有日志 HTML 的名称（去掉 .html），按日期倒序、标签升序。
    每个条目带 date/tag/early/count，供导出界面按日期与标签分组显示。
    uid 给定时（普通用户）只返回其名下有记录的日志，count 也只算他自己的。"""
    try:
        names = sorted(os.listdir(LOG_DIR))
    except OSError:
        return []
    items = []
    for fn in names:
        if not (fn.startswith("noise_log_") and fn.endswith(".html")):
            continue
        full = os.path.join(LOG_DIR, fn)
        if not os.path.isfile(full):
            continue
        stem = fn[:-5]
        parsed = parse_log_stem(stem)
        if not parsed:
            continue
        date, tag, early = parsed
        try:
            count = query_export_count(date, early, tag, uid)
        except Exception:
            count = 0
        if uid is not None and count <= 0:
            continue      # 普通用户看不到别人的日志页（也看不到别人有哪些天）
        items.append({"name": stem, "date": date, "tag": tag, "early": early, "count": count})
    items.sort(key=lambda x: (x["tag"], x["early"], x["name"]))
    items.sort(key=lambda x: x["date"], reverse=True)
    return items


def delete_log_record(ts, uid=None):
    """删除一条记录（软删除）：整行存入回收站、录音文件移进 logs/trash/audio，
    返回删除条数。管理员可在后台一键恢复，误删不再等于证据消失。
    uid 给定时只允许删该用户自己的记录（普通用户不能删别人的、也删不动）。"""
    init_db()
    row = None
    removed = 0
    with _db_lock:
        con = _db_conn()
        try:
            if uid is None:
                row = con.execute("SELECT * FROM records WHERE ts=?", (str(ts),)).fetchone()
            else:
                row = con.execute("SELECT * FROM records WHERE ts=? AND uid=?",
                                  (str(ts), int(uid))).fetchone()
            if not row:
                return 0
            rec = _row_to_record(row)
            rec["date"] = row["date"]
            rec["hour"] = row["hour"]
            try:
                con.execute(
                    "INSERT OR REPLACE INTO trash_record(ts,payload,del_at,del_by) VALUES(?,?,?,?)",
                    (str(ts), json.dumps(rec, ensure_ascii=False, default=str),
                     datetime.now().strftime("%Y-%m-%d %H:%M:%S"), uid))
            except Exception as e:
                print(f"[回收站] 写入失败 ts={ts}: {e}")
                return 0        # 回收站写不进去就不删：宁可删不掉，也不能让证据凭空消失
            if uid is None:
                removed = con.execute("DELETE FROM records WHERE ts=?", (str(ts),)).rowcount
            else:
                removed = con.execute("DELETE FROM records WHERE ts=? AND uid=?",
                                      (str(ts), int(uid))).rowcount
            con.commit()
        finally:
            con.close()
    _trash_audio_move(row["audio"] if row else "")
    return removed


def _trash_audio_move(audio_url):
    """录音文件移入回收站目录（保留原文件名，恢复时移回原位）"""
    if not audio_url:
        return ""
    path = audio_path_from_url(audio_url)
    if not path or not os.path.exists(path):
        return ""
    try:
        os.makedirs(TRASH_AUDIO_DIR, exist_ok=True)
        dst = os.path.join(TRASH_AUDIO_DIR, os.path.basename(path))
        if os.path.exists(dst):
            dst = dst[:-5] + "_" + str(int(time.time() * 1000) % 100000) + (os.path.splitext(dst)[1] or "")
        os.replace(path, dst)
        return os.path.basename(dst)
    except OSError:
        return ""


def list_trash(limit=200):
    """回收站列表（管理员）"""
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                "SELECT ts,payload,del_at,del_by FROM trash_record ORDER BY del_at DESC LIMIT ?",
                (int(limit),)).fetchall()
        finally:
            con.close()
    out = []
    for r in rows:
        try:
            p = json.loads(r["payload"])
        except Exception:
            p = {}
        out.append({"ts": r["ts"], "t": p.get("t", ""), "date": p.get("date", ""),
                    "tag": p.get("tag", ""), "dur": p.get("dur", ""), "peak": p.get("peak"),
                    "audio": p.get("audio", ""), "delAt": r["del_at"], "delBy": r["del_by"]})
    return out


def restore_from_trash(ts):
    """从回收站恢复一条记录（含录音文件），返回恢复条数"""
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            r = con.execute("SELECT payload FROM trash_record WHERE ts=?", (str(ts),)).fetchone()
            if not r:
                return 0
            p = json.loads(r["payload"])
            date = p.pop("date", None) or ""
            p.pop("hour", None)
            if not date:
                m = re.match(r"(\d{4}-\d{2}-\d{2})", str(p.get("t") or ""))
                date = m.group(1) if m else datetime.now().strftime("%Y-%m-%d")
            con.execute(_INSERT_SQL, _record_values(date, p))
            con.execute("DELETE FROM trash_record WHERE ts=?", (str(ts),))
            con.commit()
        finally:
            con.close()
    au = p.get("audio") or ""
    if au:
        name = os.path.basename(audio_path_from_url(au) or "")
        src = os.path.join(TRASH_AUDIO_DIR, name) if name else ""
        if src and os.path.exists(src):
            try:
                os.makedirs(AUDIO_DIR, exist_ok=True)
                os.replace(src, os.path.join(AUDIO_DIR, name))
            except OSError:
                pass
    return 1


def audit(kind, **kw):
    """审计：每次上报/删除/恢复都留一行 JSON。5MB 轮转一份历史。
    出问题时先看 logs/audit.log——"到底入库了没有、谁删的"一目了然。"""
    try:
        kw["kind"] = kind
        kw["at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        line = json.dumps(kw, ensure_ascii=False, default=str)
        os.makedirs(LOG_DIR, exist_ok=True)
        with _io_lock:
            try:
                if os.path.getsize(AUDIT_LOG) > 5 * 1024 * 1024:
                    os.replace(AUDIT_LOG, AUDIT_LOG + ".1")
            except OSError:
                pass
            with open(AUDIT_LOG, "a", encoding="utf-8") as f:
                f.write(line + "\n")
    except Exception:
        pass


# ---------------- 同账号多终端：设备登记 + 指令中转 ----------------
# 设计要点：
#   1) 指令只走服务端排队，不做 P2P——两端都在 NAT 后，P2P 需要 STUN/TURN，
#      代价远大于收益；轮询间隔 4 秒，实际体感是"点完一两秒另一台就动了"。
#   2) 指令必须"到期作废"：终端离线半小时后上线，不该突然开始录音。
#   3) 只允许同一 uid 的设备互相控制，targets 一律在服务端按 uid 校验。
DEVICE_ONLINE_SEC = 30        # 超过 30 秒没心跳即视为离线（前台 4 秒一次、后台约 15 秒一次）
DEVICE_CMD_TTL_SEC = 120      # 指令有效期：2 分钟没被取走就作废
DEVICE_CMD_KEEP_DAYS = 7      # 指令历史保留天数
DEVICE_MAX_TARGETS = 20       # 单次最多下发给 20 台
DEVICE_CMDS = ("start", "stop", "ping")


def device_gc():
    """清掉过期的历史指令，避免表无限增长"""
    try:
        init_db()
        cutoff = time.time() - DEVICE_CMD_KEEP_DAYS * 86400
        with _db_lock:
            con = _db_conn()
            try:
                con.execute("DELETE FROM device_cmd WHERE created < ?", (cutoff,))
                con.commit()
            finally:
                con.close()
    except Exception:
        pass


def device_touch(uid, device_id, name="", platform="", ip="", ua="", state=None):
    """登记/刷新一台终端的心跳。state 为前端上报的运行状态（JSON 小对象）"""
    uid = int(uid or 0)
    device_id = safe_token(str(device_id or ""), fallback="")
    if not uid or not device_id:
        return False
    st = ""
    if state is not None:
        try:
            st = json.dumps(state, ensure_ascii=False, default=str)[:2000]
        except Exception:
            st = ""
    now = time.time()
    init_db()
    with _db_lock:
        con = _db_conn()
        try:
            con.execute(
                "INSERT INTO devices(uid,device_id,name,platform,ip,ua,first_seen,last_seen,state)"
                " VALUES(?,?,?,?,?,?,?,?,?)"
                " ON CONFLICT(uid,device_id) DO UPDATE SET"
                " name=excluded.name, platform=excluded.platform, ip=excluded.ip,"
                " ua=excluded.ua, last_seen=excluded.last_seen,"
                " state=CASE WHEN excluded.state='' THEN devices.state ELSE excluded.state END",
                (uid, device_id, str(name or "")[:64], str(platform or "")[:64],
                 str(ip or "")[:64], str(ua or "")[:300], now, now, st))
            con.commit()
        finally:
            con.close()
    return True


def _device_last_cmd(con, uid, device_id):
    r = con.execute(
        "SELECT id,cmd,created,acked,ok,result FROM device_cmd"
        " WHERE uid=? AND target=? ORDER BY id DESC LIMIT 1", (uid, device_id)).fetchone()
    if not r:
        return None
    return {"id": r["id"], "cmd": r["cmd"], "at": _ts_text(r["created"]),
            "acked": bool(r["acked"]), "ok": (None if r["ok"] is None else bool(r["ok"])),
            "result": r["result"] or ""}


def _ts_text(t):
    try:
        return datetime.fromtimestamp(float(t)).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return ""


def device_list_for(uid, exclude=""):
    """同账号终端清单（附带在线状态与最近一次指令结果）"""
    uid = int(uid or 0)
    if not uid:
        return []
    init_db()
    now = time.time()
    out = []
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                "SELECT device_id,name,platform,ip,ua,first_seen,last_seen,state FROM devices"
                " WHERE uid=? ORDER BY last_seen DESC", (uid,)).fetchall()
            for r in rows:
                if exclude and r["device_id"] == exclude:
                    continue
                try:
                    st = json.loads(r["state"] or "{}")
                except Exception:
                    st = {}
                out.append({
                    "deviceId": r["device_id"],
                    "name": r["name"] or "",
                    "platform": r["platform"] or "",
                    "ip": r["ip"] or "",
                    "online": bool(r["last_seen"] and (now - float(r["last_seen"])) <= DEVICE_ONLINE_SEC),
                    "lastSeen": _ts_text(r["last_seen"]),
                    "state": st if isinstance(st, dict) else {},
                    "lastCmd": _device_last_cmd(con, uid, r["device_id"]),
                })
        finally:
            con.close()
    return out


def device_enqueue(uid, targets, cmd, args=None, by="", ip=""):
    """把指令投进目标终端的收件箱；返回实际排队的数量"""
    uid = int(uid or 0)
    cmd = str(cmd or "")
    if not uid or cmd not in DEVICE_CMDS:
        return 0
    now = time.time()
    ok_ids = []
    with _db_lock:
        con = _db_conn()
        try:
            have = {r["device_id"] for r in con.execute(
                "SELECT device_id FROM devices WHERE uid=?", (uid,)).fetchall()}
            for t in (targets or [])[:DEVICE_MAX_TARGETS]:
                t = safe_token(str(t or ""), fallback="")
                if t and t in have:
                    con.execute(
                        "INSERT INTO device_cmd(uid,target,cmd,args,created,created_by)"
                        " VALUES(?,?,?,?,?,?)",
                        (uid, t, cmd, json.dumps(args or {}, ensure_ascii=False)[:1000], now, str(by or "")[:64]))
                    ok_ids.append(t)
            con.commit()
        finally:
            con.close()
    if ok_ids:
        audit("device_cmd", uid=uid, ip=ip, cmd=cmd, targets=ok_ids, args=args or {})
    return len(ok_ids)


def device_take(uid, device_id):
    """取走发给本终端、仍有效且未确认的指令（取走时打 delivered 标记，避免重复执行）"""
    uid = int(uid or 0)
    device_id = safe_token(str(device_id or ""), fallback="")
    if not uid or not device_id:
        return []
    now = time.time()
    out = []
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                "SELECT id,cmd,args,created FROM device_cmd"
                " WHERE uid=? AND target=? AND acked IS NULL AND created>=?"
                " ORDER BY id ASC LIMIT 10", (uid, device_id, now - DEVICE_CMD_TTL_SEC)).fetchall()
            for r in rows:
                try:
                    a = json.loads(r["args"] or "{}")
                except Exception:
                    a = {}
                out.append({"id": r["id"], "cmd": r["cmd"], "args": a, "at": _ts_text(r["created"])})
                con.execute("UPDATE device_cmd SET delivered=? WHERE id=?", (now, r["id"]))
            con.commit()
        finally:
            con.close()
    return out


def device_ack(uid, device_id, items):
    """终端回报指令执行结果。只允许确认自己名下的指令"""
    uid = int(uid or 0)
    device_id = safe_token(str(device_id or ""), fallback="")
    if not uid or not device_id or not isinstance(items, list):
        return 0
    now = time.time()
    n = 0
    with _db_lock:
        con = _db_conn()
        try:
            for it in items[:20]:
                if not isinstance(it, dict):
                    continue
                try:
                    cid = int(it.get("id"))
                except (TypeError, ValueError):
                    continue
                ok = 1 if it.get("ok") else 0
                res = str(it.get("result") or "")[:300]
                cur = con.execute(
                    "UPDATE device_cmd SET acked=?, ok=?, result=?"
                    " WHERE id=? AND uid=? AND target=?", (now, ok, res, cid, uid, device_id))
                n += cur.rowcount or 0
            con.commit()
        finally:
            con.close()
    return n


def latest_location_line(date=None, tag=""):
    """最近一条带定位记录的抬头位置文案；没有则返回空串。
    日志页抬头不再固定写“未上报”，而是从数据库回填真实地址。
    传入标签时只取该标签的记录，保证每个标签日志页的位置互不串台。"""
    init_db()
    where, args = "loc_title<>''", []
    if date:
        where += " AND date=?"
        args.append(date)
    tag = str(tag or "")
    if tag:
        where += " AND tag=?"
        args.append(tag)
    try:
        with _db_lock:
            con = _db_conn()
            try:
                row = con.execute(
                    f"SELECT loc_title FROM records WHERE {where} ORDER BY ts DESC LIMIT 1",
                    args).fetchone()
            finally:
                con.close()
        return row["loc_title"] if row else ""
    except Exception:
        return ""


def set_log_location_text(log_file_path, loc_line):
    """把日志外壳抬头的位置行改成 loc_line（空白则显示 —）"""
    if not os.path.exists(log_file_path):
        return
    new_loc = html.escape(loc_line or LOC_PENDING)
    try:
        with _io_lock:
            with open(log_file_path, "r", encoding="utf-8") as f:
                content = f.read()
            content = re.sub(
                r'(<p id="locLine"[^>]*>📍 位置：).*?(</p>)',
                lambda m: m.group(1) + new_loc + m.group(2),
                content,
                count=1,
            )
            with open(log_file_path, "w", encoding="utf-8") as f:
                f.write(content)
    except Exception as e:
        print(f"[回填位置失败] {log_file_path}: {e}")


def _legacy_header_location(path):
    """旧版日志页抬头里记录过的定位地址（只读文件头部，大文件也不会慢）"""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            head = f.read(4096)
    except OSError:
        return ""
    m = re.search(r'<p id="locLine"[^>]*>.*?📍 位置：(.*?)</p>', head, re.DOTALL)
    if not m:
        return ""
    loc = html.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip()
    if loc in ("", LOC_PENDING, "未上报（客户端无定位）"):
        return ""
    return loc


def _legacy_row_location(path):
    """从旧日志行标题里取带经纬度的定位（形如“地址（30.673836, 103.962540）”）。
    只扫描文件前 4MB（第一行就在附近），命中即停，大文件也不慢。"""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            head = f.read(4 * 1024 * 1024)
    except OSError:
        return ""
    m = re.search(r'<td title="📍 ([^"]*?)">', head)
    if not m:
        return ""
    loc = html.unescape(m.group(1)).strip()
    return loc if "（" in loc else ""


def _split_location(loc):
    """把“地址（lat, lon）”拆成 (地址, 纬度, 经度)；无坐标则返回 (原文, None, None)"""
    loc = str(loc or "").strip()
    m = re.search(r"（(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)）", loc)
    if not m:
        return loc, None, None
    return loc[:m.start()].strip(), float(m.group(1)), float(m.group(2))


def backfill_locations_from_legacy():
    """旧日志迁移时没有 addr/loc_title，但旧页抬头/行标题里有历史定位：
    按日期回填进数据库（优先带经纬度的行标题），避免日志页丢失已知位置。"""
    legacy_dir = os.path.join(LOG_DIR, "_legacy")
    try:
        names = sorted(os.listdir(legacy_dir))
    except OSError:
        return
    by_date = {}
    for fn in names:
        if not (fn.startswith("noise_log_") and fn.endswith(".html")):
            continue
        m = re.search(r"noise_log_(\d{4}-\d{2}-\d{2})", fn)
        if not m or m.group(1) in by_date:
            continue
        full = os.path.join(legacy_dir, fn)
        # 行标题里的地址带经纬度，比页抬头更具体，优先使用
        loc = _legacy_row_location(full) or _legacy_header_location(full)
        if loc:
            by_date[m.group(1)] = loc
    if not by_date:
        return
    init_db()
    try:
        with _db_lock:
            con = _db_conn()
            try:
                for date, loc in by_date.items():
                    addr, lat, lon = _split_location(loc)
                    con.execute(
                        "UPDATE records SET "
                        "addr=CASE WHEN addr='' THEN ? ELSE addr END, "
                        "loc_title=CASE WHEN loc_title='' OR loc_title NOT LIKE '%（%' THEN ? ELSE loc_title END, "
                        "lat=CASE WHEN lat IS NULL THEN ? ELSE lat END, "
                        "lon=CASE WHEN lon IS NULL THEN ? ELSE lon END "
                        "WHERE date=?",
                        (addr, loc, lat, lon, date))
                con.commit()
            finally:
                con.close()
        print(f"[位置回填] 旧日志地址已写入 {len(by_date)} 天：{', '.join(sorted(by_date))}")
    except Exception as e:
        print(f"[位置回填] 失败: {e}")


def refresh_shell_locations():
    """启动时为所有现有日志外壳回填位置（数据库最近一条记录，无则 —）"""
    try:
        names = [n for n in os.listdir(LOG_DIR)
                 if n.startswith("noise_log_") and n.endswith(".html")]
    except OSError:
        return
    for fn in names:
        path = os.path.join(LOG_DIR, fn)
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                head = f.read(300)
            if SHELL_MARK not in head:
                continue
            parsed = parse_log_stem(fn[:-5])
            if not parsed:
                continue
            date, tag, _early = parsed
            set_log_location_text(path, latest_location_line(date, tag))
        except Exception as e:
            print(f"[位置回填失败] {fn}: {e}")


def write_log_shell_file(log_file_path, date, early=False, loc_line=None, tag="", boot_time=None):
    """写日志外壳（含创建时间、标签与位置抬头）。记录不写在这里，由页面按页从数据库加载"""
    boot_time = boot_time or datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    tag = str(tag or "")
    if not loc_line:
        loc_line = latest_location_line(date, tag)
    loc = html.escape(loc_line or LOC_PENDING)
    tag_label = f"（标签：{html.escape(tag)}）" if tag else ""
    cfg = json.dumps({"date": date, "early": bool(early), "tag": tag}, ensure_ascii=False)
    text = (LOG_SHELL
            .replace("{boot_time}", boot_time)
            .replace("{loc_line}", loc)
            .replace("{tag_label}", tag_label)
            .replace("{early_tag}", "（凌晨 01:00-06:00）" if early else "")
            .replace("{asset_ver}", ASSET_VER)
            .replace("{shell_ver}", SHELL_VER)
            .replace("{cfg}", cfg))
    with _io_lock:
        with open(log_file_path, "w", encoding="utf-8") as f:
            f.write(text)


_BOOT_TIME_RE = re.compile(r"日志创建时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})")
_LOC_LINE_RE = re.compile(r'<p id="locLine"[^>]*>📍 位置：(.*?)</p>', re.DOTALL)


def refresh_shell_markup():
    """把已有日志页升级到最新外壳（新增当日波形、用户条）。
    保留原“日志创建时间”与抬头位置，不因为重启改掉历史页面的元信息。
    旧页面的 HTML 不再是记录载体（记录早已在 SQLite），重写外壳不丢任何数据。"""
    try:
        names = [n for n in os.listdir(LOG_DIR)
                 if n.startswith("noise_log_") and n.endswith(".html")]
    except OSError:
        return 0
    changed = 0
    for fn in names:
        parsed = parse_log_stem(fn[:-5])
        if not parsed:
            continue
        date, tag, early = parsed
        path = os.path.join(LOG_DIR, fn)
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                text = f.read()
        except OSError:
            continue
        if SHELL_MARK not in text[:400]:
            continue          # 旧版（数据内嵌在 HTML 里）的日志：交给迁移逻辑，不覆盖
        if ('content="paged-%s"' % SHELL_VER) in text[:400]:
            continue          # 已是最新外壳（结构版本一致）
        m = _BOOT_TIME_RE.search(text)
        boot_time = m.group(1) if m else None
        lm = _LOC_LINE_RE.search(text)
        loc = html.unescape(lm.group(1)).strip() if lm else None
        if loc == LOC_PENDING:
            loc = None
        try:
            write_log_shell_file(path, date, early, loc, tag, boot_time)
            changed += 1
        except OSError:
            continue
    if changed:
        print(f"[日志页] 已升级 {changed} 个页面的外壳（新增当日波形与用户条）")
    return changed


def ensure_tag_shells(date):
    """确保某天每个标签都有独立日志页（日常 + 凌晨），已存在的不覆盖。返回新建数量"""
    created = 0
    for tag in list_tags_for_date(date):
        path = os.path.join(LOG_DIR, log_stem(date, tag) + ".html")
        if not os.path.exists(path):
            write_log_shell_file(path, date, False, None, tag)
            created += 1
    for tag in list_tags_for_date(date, early=True):
        path = os.path.join(LOG_DIR, log_stem(date, tag, True) + ".html")
        if not os.path.exists(path):
            write_log_shell_file(path, date, True, None, tag)
            created += 1
    return created


def refresh_tag_shells():
    """启动时为数据库里已有的日期补齐按标签分离的日志页（旧数据也能按标签查看/导出）"""
    init_db()
    try:
        with _db_lock:
            con = _db_conn()
            try:
                dates = [r[0] for r in con.execute(
                    "SELECT DISTINCT date FROM records ORDER BY date").fetchall()]
            finally:
                con.close()
    except Exception as e:
        print(f"[标签日志] 读取日期失败: {e}")
        return
    total = 0
    for date in dates:
        total += ensure_tag_shells(date)
    if total:
        print(f"[标签日志] 已按标签补齐 {total} 个日志页")


def refresh_shell_assets():
    """把已有日志页里的 CSS/JS 引用升级为带版本号的 URL。
    日志页数据由 logview.js 按标签请求，若浏览器沿用旧脚本（不带 tag 参数），
    标签页会错误显示其他标签的记录；版本号可强制浏览器重新加载。"""
    changed = 0
    try:
        names = [n for n in os.listdir(LOG_DIR)
                 if n.startswith("noise_log_") and n.endswith(".html")]
    except OSError:
        return
    for fn in names:
        path = os.path.join(LOG_DIR, fn)
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                text = f.read()
        except OSError:
            continue
        if SHELL_MARK not in text[:300]:
            continue
        new = re.sub(r"\.\./css/1\.css(?:\?v=[^\"'\s>]*)?",
                     f"../css/1.css?v={ASSET_VER}", text)
        new = re.sub(r"\.\./js/logview\.js(?:\?v=[^\"'\s>]*)?",
                     f"../js/logview.js?v={ASSET_VER}", new)
        for _js in ("auth-ui.js", "wave.js"):
            new = re.sub(r"\.\./js/" + re.escape(_js) + r"(?:\?v=[^\"'\s>]*)?",
                         f"../js/{_js}?v={ASSET_VER}", new)
        if new != text:
            with _io_lock:
                with open(path, "w", encoding="utf-8") as f:
                    f.write(new)
            changed += 1
    if changed:
        print(f"[日志页] 已升级 {changed} 个页面的 CSS/JS 版本号")


def _legacy_row_to_record(ts, inner, date):
    """旧版 HTML 的一行 → 记录 dict（录音同步落盘为独立文件）"""
    tds = re.findall(r"<td[^>]*>(.*?)</td>", inner, re.DOTALL)
    if len(tds) < 6:
        return None
    t = re.sub(r"<[^>]+>", "", tds[0]).strip()
    tag = re.sub(r"<[^>]+>", "", tds[1]).strip()
    dur = re.sub(r"<[^>]+>", "", tds[2]).strip()
    peak = _to_float(re.sub(r"<[^>]+>", "", tds[3]).strip())
    audio_m = re.search(r'<source src="([^"]+)"', tds[4])
    mime_m = re.search(r'type="([^"]+)"', tds[4])
    audio_src = html.unescape(audio_m.group(1)) if audio_m else ""
    mime = html.unescape(mime_m.group(1)) if mime_m else "audio/webm"
    ip = re.sub(r"<[^>]+>", "", tds[5]).strip()
    # UA 单元格的 title 属性里是原始 UA（必须按列序取第 7 个 td 的属性，
    # 否则会误取时间列上的定位 title）
    td_attrs = re.findall(r"<td([^>]*)>", inner)
    ua_attr = td_attrs[6] if len(td_attrs) > 6 else ""
    ua_m = re.search(r'title="([^"]*)"', ua_attr)
    ua_disp = re.sub(r"<[^>]+>", "", tds[6]).strip() if len(tds) > 6 else ""
    stamp = _stamp_from_time_text(t)
    if audio_src.startswith("data:"):
        audio_url = save_record_audio(stamp, audio_src, mime)
    else:
        audio_url = audio_src
    return {
        "t": t, "ts": ts, "stamp": stamp, "tag": tag, "dur": dur, "peak": peak,
        "audio": audio_url, "mime": mime, "ip": ip, "ua": ua_disp,
        "uaRaw": html.unescape(ua_m.group(1)) if ua_m else "",
        "addr": "", "lat": None, "lon": None, "locTitle": "",
    }


def migrate_legacy_log_file(path, date):
    """流式迁移旧版日志 HTML → SQLite + 独立音频文件，返回迁移条数。
    旧版一行一条 <tr>，逐行读取，上百 MB 文件也不会撑爆内存。"""
    init_db()
    existing = set()
    with _db_lock:
        con = _db_conn()
        try:
            existing = {r[0] for r in con.execute("SELECT ts FROM records WHERE date=?", (date,))}
        finally:
            con.close()
    n = 0
    pending = []
    buf, buf_size = [], 0
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            if not buf and '<tr id="log-' not in line:
                continue
            buf.append(line)
            buf_size += len(line)
            if "</tr>" not in line:
                if buf_size > 12 * 1024 * 1024:   # 异常大行，放弃该行避免内存爆掉
                    buf, buf_size = [], 0
                continue
            chunk = "".join(buf)
            buf, buf_size = [], 0
            for ts, inner in re.findall(r'<tr id="log-([^"]*)">(.*?)</tr>', chunk, re.DOTALL):
                if str(ts) in existing:
                    continue
                rec = _legacy_row_to_record(ts, inner, date)
                if not rec:
                    continue
                pending.append(rec)
                existing.add(str(ts))
                if len(pending) >= 200:
                    append_log_records(date, pending)
                    n += len(pending)
                    pending = []
    if pending:
        n += append_log_records(date, pending)
    print(f"[迁移进度] {os.path.basename(path)}：{n} 条")
    return n


def _move_to_legacy(path):
    """把旧日志移到 logs/_legacy/ 保留原件，返回新路径（失败返回 None）"""
    legacy_dir = os.path.join(LOG_DIR, "_legacy")
    try:
        os.makedirs(legacy_dir, exist_ok=True)
        dst = os.path.join(legacy_dir, os.path.basename(path))
        if os.path.exists(dst):
            dst = dst.replace(".html", f"_{int(time.time())}.html")
        os.replace(path, dst)
        return dst
    except OSError as e:
        print(f"[迁移] 移动失败 {path}: {e}")
        return None


def _migrate_one(src, date):
    """迁移单个旧日志文件，成功后记录到 migrated_files，重启不再重复解析"""
    print(f"[迁移开始] {os.path.basename(src)} → SQLite …")
    try:
        n = migrate_legacy_log_file(src, date)
        # 旧日志入库后按标签补齐独立日志页（每个标签每天一个；凌晨单独一份）
        ensure_tag_shells(date)
        mark_file_migrated(os.path.basename(src))
        print(f"[迁移完成] {os.path.basename(src)}：{n} 条")
        return True
    except Exception:
        traceback.print_exc()
        return False


def _legacy_migration_job(src, date):
    with _migrate_lock:
        _migrate_one(src, date)


def _legacy_migration_queue(jobs):
    """启动迁移队列：按文件名顺序串行迁移，避免同一天多个分片并发写乱"""
    for src, date in jobs:
        with _migrate_lock:
            _migrate_one(src, date)


def start_legacy_migration(path, date):
    """旧版日志先移到 logs/_legacy/ 保留原件，再后台迁移（不阻塞任何请求）"""
    dst = _move_to_legacy(path)
    if not dst:
        return
    threading.Thread(target=_legacy_migration_job, args=(dst, date), daemon=True).start()


def migrate_all_legacy_logs():
    """启动时扫描：旧版（行写在 HTML 里）的日志全部导入 SQLite。
    先统一移入 logs/_legacy/，再由单个后台线程按文件名顺序串行迁移；
    已在 _legacy/ 但尚未入库的原件也会补导（ts 主键去重，可重复执行）。"""
    try:
        names = sorted(os.listdir(LOG_DIR))
    except OSError:
        return
    jobs, seen = [], set()

    def add_job(src, date):
        if src not in seen:
            seen.add(src)
            jobs.append((src, date))

    for fn in names:
        if not (fn.startswith("noise_log_") and fn.endswith(".html")):
            continue
        p = os.path.join(LOG_DIR, fn)
        try:
            with open(p, "r", encoding="utf-8", errors="ignore") as f:
                head = f.read(300)
        except Exception:
            continue
        if SHELL_MARK in head:
            continue
        m = re.match(r"noise_log_(\d{4}-\d{2}-\d{2})", fn)
        if not m:
            continue
        dst = _move_to_legacy(p)
        if dst:
            add_job(dst, m.group(1))

    legacy_dir = os.path.join(LOG_DIR, "_legacy")
    if os.path.isdir(legacy_dir):
        for fn in sorted(os.listdir(legacy_dir)):
            if not (fn.startswith("noise_log_") and fn.endswith(".html")):
                continue
            m = re.match(r"noise_log_(\d{4}-\d{2}-\d{2})", fn)
            if m and not is_file_migrated(fn):
                add_job(os.path.join(legacy_dir, fn), m.group(1))

    if jobs:
        threading.Thread(target=_legacy_migration_queue, args=(jobs,), daemon=True).start()


def normalize_audio_layout():
    """把旧版 logs/audio/<日期>/<名>.<后缀> 统一拍平为 logs/audio/年月日时分秒.后缀，
    并同步更新数据库里的音频 URL（文件名冲突时加序号）"""
    init_db()
    moved = 0
    with _db_lock:
        con = _db_conn()
        try:
            rows = con.execute(
                "SELECT ts, audio, stamp, t FROM records WHERE audio LIKE '/audio/%/%'").fetchall()
            for r in rows:
                src = audio_path_from_url(r["audio"])
                if not src:
                    continue
                ext = src.rsplit(".", 1)[-1].lower()
                base = r["stamp"] or _stamp_from_time_text(r["t"])
                name, n = f"{safe_token(base, fallback='rec')}.{ext}", 1
                while True:
                    dst = os.path.join(AUDIO_DIR, name)
                    if not os.path.exists(dst) or os.path.realpath(dst) == os.path.realpath(src):
                        break
                    n += 1
                    name = f"{safe_token(base, fallback='rec')}_{n}.{ext}"
                if os.path.realpath(dst) != os.path.realpath(src):
                    try:
                        os.replace(src, dst)
                        moved += 1
                    except OSError:
                        continue
                con.execute("UPDATE records SET audio=? WHERE ts=?", ("/audio/" + name, r["ts"]))
            con.commit()
        finally:
            con.close()
    # 清理已空的日期子目录
    try:
        for fn in os.listdir(AUDIO_DIR):
            p = os.path.join(AUDIO_DIR, fn)
            if os.path.isdir(p):
                try:
                    os.rmdir(p)
                except OSError:
                    pass
    except OSError:
        pass
    if moved:
        print(f"[音频] 已拍平 {moved} 个录音文件为 年月日时分秒.后缀")
    return moved


def migrate_json_pages_to_db():
    """启动时把旧版分页 JSON 导入 SQLite，成功后归档到 logs/_legacy_json/"""
    try:
        names = [fn for fn in os.listdir(LOG_DIR) if _PAGE_JSON_RE.match(fn)]
    except OSError:
        return 0
    total = 0
    archive = os.path.join(LOG_DIR, "_legacy_json")
    os.makedirs(archive, exist_ok=True)
    for fn in sorted(names):
        page = _read_json(os.path.join(LOG_DIR, fn), None)
        recs = (page or {}).get("records") or []
        date = f"{fn[0:4]}-{fn[4:6]}-{fn[6:8]}"
        if recs:
            total += append_log_records(date, recs)
        try:
            os.replace(os.path.join(LOG_DIR, fn), os.path.join(archive, fn))
        except OSError:
            pass
    # 旧索引文件已无用，一并归档
    for fn in [n for n in os.listdir(LOG_DIR) if n.startswith("index_") and n.endswith(".json")]:
        try:
            os.replace(os.path.join(LOG_DIR, fn), os.path.join(archive, fn))
        except OSError:
            pass
    if total:
        print(f"[数据库] 已从旧分页 JSON 导入 {total} 条记录")
    return total


class MyHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        # 页面/样式/脚本每次向服务端校验，避免改了 CSS/JS 后浏览器还显示旧版本。
        # 注意：本类早期有两个 end_headers 定义，后一个会覆盖前一个，
        # 导致这段 no-cache 逻辑实际从未生效（前端只能靠 ?v=xxx 手动过期）。
        # 现已合并为唯一实现，任何版本的 HTML/CSS/JS 都会带 no-cache。
        path = urlparse(self.path).path
        if path.endswith((".html", ".css", ".js", ".json")) and not path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.send_header("Pragma", "no-cache")
        # 基础加固：不猜类型（防把 .db 当 HTML 渲染）、不许被别的站 iframe 套住
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        self._set_cors()
        super().end_headers()

    def send_response(self, *args, **kwargs):
        # 每个响应开始前重置 CORS 已发送标记（end_headers 统一补 CORS，
        # 各 handler 里既有的 self._set_cors() 调用则自动变成空操作，避免重复头发两份）
        self._cors_sent = False
        super().send_response(*args, **kwargs)

    # 只对"页面自己所在的源"放行跨源读：以前一律 `Access-Control-Allow-Origin: *`，
    # 等于告诉任何网站都可以来读我们的接口（Cookie 有 SameSite 兜着，但毫无必要）。
    def _set_cors(self):
        if getattr(self, "_cors_sent", False):
            return
        self._cors_sent = True
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return                      # 同源请求（绝大多数）根本不需要 CORS 头
        try:
            o = urlparse(origin)
            same = (o.scheme in ("https", "http")
                    and o.netloc == (self.headers.get("Host") or ""))
        except Exception:
            same = False
        if not same:
            return                      # 其它源一律不给 ACAO，浏览器会直接拦掉响应
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Credentials", "true")
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "POST,GET,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def do_OPTIONS(self):
        self.send_response(200)
        self._set_cors()
        self.end_headers()

    def _serve_file_range(self, fpath, ctype):
        """按 RFC 7233 提供文件：支持 Range（206/416），始终分块写出不整体读入内存。
        音频与视频共用，Safari 的 <audio>/<video> 拖动进度条依赖 206 分段响应。"""
        size = os.path.getsize(fpath)
        start, end = 0, size - 1
        partial = False
        rng = self.headers.get("Range") or ""
        m = re.match(r"bytes=(\d*)-(\d*)", rng)
        if m and size:
            a, b = m.group(1), m.group(2)
            if a:
                start = int(a)
                end = int(b) if b else size - 1
            elif b:   # bytes=-N：最后 N 字节
                start = max(0, size - int(b))
            else:
                start = 0
            end = min(end, size - 1)
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            partial = True
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with open(fpath, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(512 * 1024, left))
                if not chunk:
                    break
                left -= len(chunk)
                self.wfile.write(chunk)

    # ---------------- 账户 / 登录态 ----------------
    def _cookie_token(self):
        raw = self.headers.get("Cookie") or ""
        if not raw:
            return ""
        try:
            c = SimpleCookie()
            c.load(raw)
            m = c.get(SESSION_COOKIE)
            return m.value if m else ""
        except Exception:
            return ""

    def current_user(self):
        """本请求的登录用户；未登录返回 None。Cookie 优先，其次 Authorization: Bearer（便于脚本/客户端）"""
        if getattr(self, "_user_loaded", False):
            return self._user_obj
        self._user_loaded = True
        self._user_obj = None
        self._token = self._cookie_token()
        if not self._token:
            auth = self.headers.get("Authorization") or ""
            if auth.lower().startswith("bearer "):
                self._token = auth[7:].strip()
        if self._token:
            try:
                self._user_obj = get_session(self._token)
            except Exception:
                self._user_obj = None
        return self._user_obj

    def _redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _redirect_login(self):
        nxt = self.path if self.path.startswith("/") else "/index.html"
        self._redirect("/login.html?next=" + quote_plus(nxt))

    def _deny(self, msg="未登录", code=401):
        self._send_json({"ok": False, "err": msg, "needLogin": (code == 401)}, code)

    def _require_admin(self):
        u = self.current_user()
        if not u:
            self._deny()
            return None
        if u.get("role") != "admin":
            self._deny("需要管理员权限", 403)
            return None
        return u

    def _page_allowed(self, path, user):
        """页面/导出物的归属校验：普通账号只能打开自己有记录的日志页、自己生成的证据包。
        管理员全部放行；其它页面（index/回顾/登录/管理）不在这里管。"""
        if not user:
            return False
        if user.get("role") == "admin":
            return True
        uid = int(user.get("uid") or 0)
        rel = unquote(path).lstrip("/")
        base = os.path.basename(rel)
        # 导出的证据 HTML / ZIP：只认生成者本人
        if rel.startswith("logs/exports/"):
            full = os.path.join(LOG_DIR, "exports", base)
            if not os.path.isfile(full):
                return True          # 不存在就交给静态处理去回 404
            # 没有归属文件的历史导出物按管理员产物处理，普通账号一律不给
            return export_owner(full) == uid
        # 日志页 logs/noise_log_日期[_标签][_凌晨].html：按日期/标签/时段判断有没有他的记录
        if rel.startswith("logs/") and base.startswith("noise_log_") and base.endswith(".html"):
            parsed = parse_log_stem(base[:-5])
            if not parsed:
                return False
            date, tag, early = parsed
            return user_has_log_scope(date, tag, early, uid)
        return True

    def _deny_page(self, msg="该日志不属于当前账号"):
        """403 页面（HTML 请求用，避免把人跳到登录页造成误解）"""
        body = (
            "<!DOCTYPE html><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>无权访问 · QuietShield</title>"
            "<style>body{background:#0A1016;color:#E6EDF3;font:14px/1.7 -apple-system,PingFang SC,sans-serif;"
            "display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:20px}"
            "div{max-width:420px;text-align:center}b{display:block;font-size:16px;margin-bottom:6px}"
            "p{color:#8697A8;font-size:12px;margin:0 0 14px}"
            "a{color:#22D3EE;text-decoration:none;border:1px solid rgba(34,211,238,.45);"
            "padding:7px 14px;border-radius:7px;font-size:12px}</style>"
            f"<div><b>403 · 无权访问</b><p>{html.escape(msg)}</p>"
            "<a href='/index.html'>返回监测台</a></div>")
        data = body.encode("utf-8")
        self.send_response(403)
        self._set_cors()
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _audio_owner(self, url):
        """音频 URL → 归属 uid；查不到（孤儿文件）返回 None"""
        try:
            init_db()
            with _db_lock:
                con = _db_conn()
                try:
                    row = con.execute(
                        "SELECT uid FROM records WHERE audio=? LIMIT 1", (url,)).fetchone()
                finally:
                    con.close()
            return int(row["uid"]) if row and row["uid"] is not None else None
        except Exception:
            return None

    def _serve_audio(self, rel):
        base = os.path.realpath(AUDIO_DIR)
        fpath = os.path.realpath(os.path.join(AUDIO_DIR, rel))
        if not (os.path.commonpath([base, fpath]) == base and os.path.isfile(fpath)):
            self.send_error(404, "audio not found")
            return
        u = self.current_user()
        if not u:
            self._deny()
            return
        owner = self._audio_owner("/audio/" + rel)
        # 普通用户只能听自己那条记录对应的录音；无主文件只给管理员
        if u.get("role") != "admin":
            if owner is None or int(owner) != int(u["uid"]):
                self._deny("无权访问该录音", 403)
                return
        ctype = _EXT_MIME.get(fpath.rsplit(".", 1)[-1].lower(), "application/octet-stream")
        self._serve_file_range(fpath, ctype)

    def _serve_video(self, rel):
        base = os.path.realpath(VIDEO_DIR)
        fpath = os.path.realpath(os.path.join(VIDEO_DIR, rel))
        if not (os.path.commonpath([base, fpath]) == base and os.path.isfile(fpath)):
            self.send_error(404)
            return
        u = self.current_user()
        if not u:
            self._deny()
            return
        if u.get("role") != "admin":
            # 设备目录的所有者：上传时写入 .owner；没有该文件的老目录只给管理员
            dev = rel.split("/", 1)[0]
            owner = -1
            try:
                with open(os.path.join(VIDEO_DIR, dev, ".owner"), "r", encoding="utf-8") as f:
                    owner = int(f.read().strip() or "-1")
            except Exception:
                owner = -1
            if owner != int(u["uid"]):
                self._deny("无权访问该录像", 403)
                return
        ctype = "video/mp4" if fpath.endswith(".mp4") else (
            "video/webm" if fpath.endswith(".webm") else "application/octet-stream")
        self._serve_file_range(fpath, ctype)

    # ---------------- 账户接口 ----------------
    def _read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 1024 * 1024:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except Exception:
            return {}

    def _set_session_cookie(self, token):
        parts = [f"{SESSION_COOKIE}={token}", "Path=/", "HttpOnly", "SameSite=Lax",
                 f"Max-Age={SESSION_TTL}"]
        if SSL_CONTEXT is not None:
            parts.append("Secure")
        return "; ".join(parts)

    def _handle_auth_me(self):
        u = self.current_user()
        if not u:
            self._deny()
            return
        self._send_json({"ok": True, "user": u})

    def _handle_auth_login(self):
        payload = self._read_json_body()
        name = str(payload.get("username") or "").strip()
        pw = str(payload.get("password") or "")
        key = f"{self.client_address[0]}|{name.lower()}"
        _prune_login_fails()
        left = _login_locked(key)
        if left:
            self._send_json({"ok": False, "err": f"尝试次数过多，请 {left} 秒后再试"}, 429)
            return
        u = get_user_by_name(name)
        if not u or not u.get("active"):
            _login_fail(key)
            self._send_json({"ok": False, "err": "账号或密码错误"}, 401)
            return
        with _db_lock:
            con = _db_conn()
            try:
                row = con.execute("SELECT pass_hash FROM users WHERE uid=?", (u["uid"],)).fetchone()
            finally:
                con.close()
        if not row or not verify_password(pw, row["pass_hash"]):
            _login_fail(key)
            self._send_json({"ok": False, "err": "账号或密码错误"}, 401)
            return
        _login_ok(key)
        token = create_session(u["uid"], self.client_address[0], self.headers.get("User-Agent", ""))
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Set-Cookie", self._set_session_cookie(token))
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "user": {"uid": u["uid"], "username": u["username"],
                                                          "role": u["role"]}}, ensure_ascii=False).encode("utf-8"))

    def _handle_auth_register(self):
        payload = self._read_json_body()
        name = str(payload.get("username") or "").strip()
        pw = str(payload.get("password") or "")
        if not _register_allowed(self.client_address[0]):
            self._send_json({"ok": False, "err": "注册过于频繁，请稍后再试"}, 429)
            return
        try:
            uid = create_user(name, pw, role="user")
        except ValueError as e:
            self._send_json({"ok": False, "err": str(e)}, 400)
            return
        token = create_session(uid, self.client_address[0], self.headers.get("User-Agent", ""))
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Set-Cookie", self._set_session_cookie(token))
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "user": {"uid": uid, "username": name,
                                                          "role": "user"}}, ensure_ascii=False).encode("utf-8"))

    def _handle_auth_logout(self):
        tok = getattr(self, "_token", "") or self._cookie_token()
        destroy_session(tok)
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        clear = f"{SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
        if SSL_CONTEXT is not None:
            clear += "; Secure"
        self.send_header("Set-Cookie", clear)
        self.end_headers()
        self.wfile.write(b'{"ok": true}')

    # ---------------- 管理员接口 ----------------
    def _handle_admin_users(self):
        if not self._require_admin():
            return
        self._send_json({"ok": True, "users": list_users(), "total_all": count_all_records(),
                         "admin": ADMIN_USERNAME})

    def _handle_admin_user_create(self):
        if not self._require_admin():
            return
        p = self._read_json_body()
        try:
            uid = create_user(p.get("username"), p.get("password"),
                              role=p.get("role") or "user",
                              active=0 if p.get("active") is False else 1)
        except ValueError as e:
            self._send_json({"ok": False, "err": str(e)}, 400)
            return
        self._send_json({"ok": True, "uid": uid})

    def _handle_admin_user_update(self):
        if not self._require_admin():
            return
        p = self._read_json_body()
        try:
            uid = int(p.get("uid") or 0)
        except (TypeError, ValueError):
            self._send_json({"ok": False, "err": "uid 无效"}, 400)
            return
        target = get_user_by_uid(uid)
        if not target:
            self._send_json({"ok": False, "err": "用户不存在"}, 404)
            return
        me = self.current_user()
        # 不允许把自己降级/停用，避免把最后一个管理员锁死在门外
        if uid == me["uid"] and (p.get("role") not in (None, "admin") or p.get("active") is False):
            self._send_json({"ok": False, "err": "不能停用或降级当前登录的管理员账号"}, 400)
            return
        try:
            update_user(uid,
                        password=p.get("password") if p.get("password") else None,
                        active=(None if "active" not in p else bool(p.get("active"))),
                        role=p.get("role"))
        except ValueError as e:
            self._send_json({"ok": False, "err": str(e)}, 400)
            return
        self._send_json({"ok": True})

    def _handle_admin_user_delete(self):
        me = self._require_admin()
        if not me:
            return
        p = self._read_json_body()
        try:
            uid = int(p.get("uid") or 0)
        except (TypeError, ValueError):
            self._send_json({"ok": False, "err": "uid 无效"}, 400)
            return
        if uid == me["uid"]:
            self._send_json({"ok": False, "err": "不能删除当前登录的账号"}, 400)
            return
        users = list_users()
        admins = [u for u in users if u["role"] == "admin"]
        target = next((u for u in users if u["uid"] == uid), None)
        if not target:
            self._send_json({"ok": False, "err": "用户不存在"}, 404)
            return
        if target["role"] == "admin" and len(admins) <= 1:
            self._send_json({"ok": False, "err": "至少要保留一个管理员"}, 400)
            return
        # 删除用户不删数据：其录音默认转给当前管理员（可传 transfer_uid 指定接收人）
        to_uid = me["uid"]
        try:
            if p.get("transfer_uid"):
                to_uid = int(p["transfer_uid"])
        except (TypeError, ValueError):
            to_uid = me["uid"]
        moved = delete_user(uid, transfer_to=to_uid)
        self._send_json({"ok": True, "moved": moved, "to_uid": to_uid})

    def _handle_admin_transfer(self):
        if not self._require_admin():
            return
        p = self._read_json_body()
        try:
            from_uid = int(p.get("from_uid") or 0)
            to_uid = int(p.get("to_uid") or 0)
        except (TypeError, ValueError):
            self._send_json({"ok": False, "err": "参数无效"}, 400)
            return
        if not to_uid or not get_user_by_uid(to_uid):
            self._send_json({"ok": False, "err": "接收用户不存在"}, 400)
            return
        n = reassign_records(from_uid, to_uid)
        self._send_json({"ok": True, "moved": n})

    # ---------------- 波形数据 ----------------
    def _handle_log_series(self, parsed):
        """GET /api/log/series?date=&tag=&early= —— 当天全部噪声事件（波形图数据源）"""
        q = parse_qs(parsed.query)
        date = q.get("date", [""])[0]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
            self._send_json({"ok": False, "err": "date required"}, 400)
            return
        tag = q.get("tag", [""])[0]
        early = q.get("early", ["0"])[0] in ("1", "true", "yes")
        u = self.current_user()
        uid = _uid_scope(u)
        where, args = _log_where(date, early, tag, uid)
        where += " AND peak IS NOT NULL"
        init_db()
        with _db_lock:
            con = _db_conn()
            try:
                rows = con.execute(
                    f"SELECT t, ts, tag, peak, dur FROM records WHERE {where} ORDER BY ts ASC",
                    args).fetchall()
                # 当日标签全集（不受 tag 过滤影响），供图例与"本页标签"高亮
                targs = [date] + ([int(uid)] if uid is not None else [])
                twhere = "date=?" + (" AND uid=?" if uid is not None else "")
                tags = [r[0] or "" for r in con.execute(
                    f"SELECT DISTINCT tag FROM records WHERE {twhere} ORDER BY tag", targs).fetchall()]
            finally:
                con.close()
        self._send_json({"ok": True, "date": date, "tag": tag, "tags": tags,
                         "points": [{"t": r["t"], "ts": r["ts"], "tag": r["tag"],
                                     "peak": r["peak"], "dur": r["dur"]} for r in rows]})

    def _write_log_shell(self, log_file_path, date, early=False, loc_line=None, tag=""):
        write_log_shell_file(log_file_path, date, early, loc_line, tag)

    def _ensure_log_shell(self, log_file_path, date, early=False, loc_line=None, tag=""):
        """确保日志页是分页外壳：不存在则创建；旧版（行直接写在 HTML 里）的文件
        交给后台迁移，绝不在请求里做整文件转换"""
        if not os.path.exists(log_file_path):
            self._write_log_shell(log_file_path, date, early, loc_line, tag)
            return
        try:
            with open(log_file_path, "r", encoding="utf-8", errors="ignore") as f:
                head = f.read(300)
        except Exception as e:
            print(f"[读取日志失败] {log_file_path}: {e}")
            return
        if SHELL_MARK in head:
            if loc_line:
                self._update_log_location(log_file_path, loc_line)
            return
        # 旧版文件：移到 _legacy 保留原件，后台迁移入库，再写外壳
        start_legacy_migration(log_file_path, date)
        self._write_log_shell(log_file_path, date, early, loc_line, tag)

    def _update_log_location(self, log_file_path, loc_line):
        """回填日志抬头的位置行：把占位符/旧坐标替换为解析后的地址"""
        if loc_line:
            set_log_location_text(log_file_path, loc_line)

    # ---------- 视频分片实时落盘 ----------
    # 文件名规则：{标签}_{会话开始}_{本段开始}_{本段结束}_seg{序号}.webm  （时间均为 YYYYMMDD_HHMMSS）
    def _handle_video_upload(self, parsed):
        q = parse_qs(parsed.query)
        device_id = safe_token(q.get("deviceId", ["unknown"])[0])
        tag = safe_token(q.get("tag", ["未命名"])[0], fallback="未命名")
        start = safe_token(q.get("start", ["0"])[0], fallback="0")        # 会话开始（年月日时分秒）
        seg_start = safe_token(q.get("segStart", ["0"])[0], fallback="0") # 本段开始
        seg_end = safe_token(q.get("segEnd", ["0"])[0], fallback="0")     # 本段结束
        try:
            seg_index = int(q.get("segIndex", ["0"])[0])
        except Exception:
            seg_index = 0

        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except (TypeError, ValueError):
            length = 0
        if length <= 0:
            self._send_json({"ok": False, "err": "empty body"}, 400)
            return
        if length > 200 * 1024 * 1024:      # 单个分片上限 200MB，防异常客户端撑爆磁盘
            self._send_json({"ok": False, "err": "segment too large"}, 413)
            return

        dev_dir = os.path.join(VIDEO_DIR, device_id)
        session_key = f"{tag}_{start}"
        fname = f"{session_key}_{seg_start}_{seg_end}_seg{seg_index:05d}.webm"
        fpath = os.path.join(dev_dir, fname)

        me = self.current_user()
        owner_file = os.path.join(dev_dir, ".owner")
        with _io_lock:
            os.makedirs(dev_dir, exist_ok=True)
            # 设备目录归属：只在首次上传时写入，之后不再改动，
            # 避免同一台设备换账号后旧录像被别人接管（管理员始终可见全部）
            if me and not os.path.exists(owner_file):
                try:
                    with open(owner_file, "w", encoding="utf-8") as f:
                        f.write(str(me["uid"]))
                except OSError:
                    pass
            # 写权限校验：别人的设备目录不许往里塞文件（否则可以污染/塞满对方录像）
            if me and me.get("role") != "admin" and os.path.exists(owner_file):
                try:
                    with open(owner_file, "r", encoding="utf-8") as f:
                        _dev_owner = int(f.read().strip() or "-1")
                except Exception:
                    _dev_owner = None
                if _dev_owner is not None and _dev_owner != int(me["uid"]):
                    self.close_connection = True   # 未读的请求体不再收，免得连接状态错乱
                    self._send_json({"ok": False, "err": "无权写入该设备目录"}, 403)
                    return

        # 不把整个分片读进内存（一次 30 秒 720p 约 10MB，多设备并发就是内存尖峰），
        # 直接分块落盘到 .part，写完再原子改名；同时放宽本次连接的读超时。
        try:
            self.connection.settimeout(180)
        except Exception:
            pass
        tmp = fpath + ".part"
        written = 0
        try:
            with open(tmp, "wb") as f:
                left = length
                while left > 0:
                    chunk = self.rfile.read(min(1024 * 1024, left))
                    if not chunk:
                        break
                    f.write(chunk)
                    left -= len(chunk)
                    written += len(chunk)
            if written != length:
                raise ValueError(f"incomplete body {written}/{length}")
            os.replace(tmp, fpath)
        except Exception as e:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
            self._send_json({"ok": False, "err": f"upload failed: {e}"}, 400)
            return

        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        resp = json.dumps({"ok": True, "deviceId": device_id, "sessionKey": session_key,
                           "file": fname, "bytes": written})
        self.wfile.write(resp.encode("utf-8"))

    def _handle_video_finalize(self, parsed):
        body = self._read_body_capped(256 * 1024, "finalize 请求体过大")
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8"))
        except Exception:
            payload = {}
        device_id = safe_token(payload.get("deviceId", "unknown"))
        tag = safe_token(payload.get("tag", "未命名"), fallback="未命名")
        start = safe_token(payload.get("start", "0"), fallback="0")
        end = safe_token(payload.get("end", start), fallback=start)
        session_key = f"{tag}_{start}"
        meta = {
            "deviceId": device_id,
            "tag": tag,
            "sessionKey": session_key,
            "start": start,
            "end": end,
            "startTs": payload.get("startTs"),
            "endTs": payload.get("endTs"),
            "segCount": int(payload.get("segCount", 0)),
            "durationSec": payload.get("durationSec"),
            "peakDb": payload.get("peakDb"),
        }
        dev_dir = os.path.join(VIDEO_DIR, device_id)
        with _io_lock:
            os.makedirs(dev_dir, exist_ok=True)
            with open(os.path.join(dev_dir, f"{session_key}_meta.json"), "w", encoding="utf-8") as f:
                json.dump(meta, f, ensure_ascii=False)

        # 后台线程：把本会话的 webm 分片合并成 ~10 分钟一段的 MP4（不阻塞响应）
        threading.Thread(target=self._merge_session_mp4,
                         args=(device_id, session_key, end), daemon=True).start()

        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True}).encode("utf-8"))

    # ---- 合并 webm 分片 → 10 分钟 MP4 ----
    # 单次 ffmpeg 最多吃多少个输入分片：一整夜的录像有上千个 30 秒分片，
    # 旧实现把全部 -i 和全部 concat 滤镜塞进一条命令，命令行长度与滤镜图规模
    # 都会爆掉（OOM / 参数过长 / 跑几小时）。现改为分批编码 + 无损拼接。
    MAX_MERGE_INPUTS = 40

    def _seg_sort_key(self, fn):
        m = re.search(r"_seg(\d+)\.webm$", fn)
        return int(m.group(1)) if m else 0

    def _encode_seg_group(self, dev_dir, session_key, files, out_pat):
        """把一批 webm 分片编码成（可能被切成 10 分钟的）MP4 段，返回产出文件列表"""
        n = len(files)
        inputs = []
        for p in files:
            inputs += ["-i", p]
        concat = "".join(f"[{i}:v][{i}:a]" for i in range(n)) + \
                 f"concat=n={n}:v=1:a=1[v][a]"
        # 水印：标签 + 年月日 时分秒。时间基准取「本批首个分片的段开始时间」，
        # 这样分批合并时每一批的水印时间都从该批真实起点连续推进（取会话开始会让后续批次整体偏移）。
        map_v = "[v]"
        try:
            mts = re.search(r"_(\d{8})_(\d{6})_(\d{8})_(\d{6})_seg\d+\.webm$",
                            os.path.basename(files[0]))
            start_epoch = int(datetime.strptime(
                f"{mts.group(3)}_{mts.group(4)}", "%Y%m%d_%H%M%S").timestamp())
            tag_safe = re.sub(r"[\\:'\";,\[\]%{}\x00-\x1f]", "",
                              re.sub(r"_\d{8}_\d{6}$", "", session_key))
            wtext = f"{tag_safe} %{{pts\\:localtime\\:{start_epoch}}}"
            wm = (f"[v]drawtext=fontfile='{DRAWTEXT_FONT}':"
                  f"text='{wtext}':x=20:y=20:"
                  f"fontsize='max(20, w*0.04)':fontcolor=white:"
                  f"box=1:boxcolor=black@0.4:boxborderw=10[vW]")
            flt = concat + ";" + wm
            map_v = "[vW]"
        except Exception:
            flt = concat
        cmd = ([FFMPEG, "-y", "-loglevel", "error"] + inputs +
               ["-filter_complex", flt, "-map", map_v, "-map", "[a]",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "26",
                "-c:a", "aac", "-g", "150",
                "-force_key_frames", "expr:gte(t,n_forced*600)",
                "-f", "segment", "-segment_time", "600",
                "-reset_timestamps", "1", out_pat])
        subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
        return sorted(glob.glob(glob.escape(out_pat).replace("%03d", "*")))

    def _merge_session_mp4(self, device_id, session_key, end):
        try:
            dev_dir = os.path.join(VIDEO_DIR, device_id)
            pat = re.compile(r"^" + re.escape(session_key) +
                             r"_\d{8}_\d{6}_\d{8}_\d{6}_seg(\d+)\.webm$")
            segs = []
            for fn in os.listdir(dev_dir):
                if pat.match(fn) and os.path.isfile(os.path.join(dev_dir, fn)):
                    segs.append(os.path.join(dev_dir, fn))
            segs.sort(key=self._seg_sort_key)
            if not segs:
                return

            groups = [segs[i:i+self.MAX_MERGE_INPUTS]
                      for i in range(0, len(segs), self.MAX_MERGE_INPUTS)]
            out_pat = os.path.join(dev_dir, session_key + "_tmp_%03d.mp4")
            if len(groups) == 1:
                parts = self._encode_seg_group(dev_dir, session_key, groups[0], out_pat)
            else:
                # 第一步：每 40 个分片编码成一批（含 10 分钟切段），全部可播
                batch_files = []
                for gi, g in enumerate(groups):
                    bpat = os.path.join(dev_dir, f"{session_key}_g{gi:03d}_%03d.mp4")
                    batch_files.extend(self._encode_seg_group(dev_dir, session_key, g, bpat))
                if not batch_files:
                    return
                # 第二步：按顺序无损拼接（同编码参数，不再重编码），再切成 10 分钟一段
                listf = os.path.join(dev_dir, session_key + "_concat.txt")
                with open(listf, "w", encoding="utf-8") as f:
                    for p in batch_files:
                        f.write("file '" + p.replace("'", "'\\''") + "'\n")
                cmd = ([FFMPEG, "-y", "-loglevel", "error",
                        "-f", "concat", "-safe", "0", "-i", listf,
                        "-c", "copy",
                        "-f", "segment", "-segment_time", "600",
                        "-reset_timestamps", "1", out_pat])
                subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
                for p in batch_files:
                    try:
                        os.remove(p)
                    except OSError:
                        pass
                try:
                    os.remove(listf)
                except OSError:
                    pass
                parts = sorted(glob.glob(os.path.join(dev_dir, session_key + "_tmp_*.mp4")))

            # 重命名为 {标签}_{开始}_{结束}_第N段.mp4
            for idx, p in enumerate(parts):
                new = os.path.join(dev_dir, f"{session_key}_{end}_第{idx+1}段.mp4")
                os.replace(p, new)
        except Exception:
            traceback.print_exc()

    def _handle_regeo(self, parsed):
        """经纬度 → 地址（高德逆地理编码），GET /api/regeo?lat=&lon="""
        qs = parse_qs(parsed.query)
        lat = qs.get("lat", [None])[0]
        lon = qs.get("lon", [None])[0]
        addr = reverse_geocode(lat, lon)
        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": bool(addr), "address": addr}, ensure_ascii=False).encode("utf-8"))

    def _handle_netinfo(self):
        """GET /api/netinfo — 返回本机内网 IPv4 与调用方 IP。
        浏览器拿不到服务器的内网地址（WebRTC 的 host candidate 已被 mDNS 混淆成 xxx.local），
        所以由服务端自报；前端再逐个探测可达性，能直连就不绕公网。"""
        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.end_headers()
        self.wfile.write(json.dumps({
            "ok": True,
            "client": self.client_address[0],
            "lan": _lan_ipv4s(),
            "port": self.server.server_address[1],
        }, ensure_ascii=False).encode("utf-8"))

    def _handle_gps_diag(self, parsed):
        """浏览器定位诊断上报，GET /api/gpsdiag?s=&c=&m=&sec=&n=
        浏览器拿不到定位时无法从页面里读状态（Safari 不允许 AppleScript 注入），
        让它把原始错误码报到服务端落文件，排查就有据可依。"""
        try:
            qs = parse_qs(parsed.query)
            def g(k, n=60):
                return (qs.get(k, [""])[0] or "")[:n]
            line = "%s ip=%s s=%s c=%s n=%s p=%s sec=%s m=%s ua=%s" % (
                time.strftime("%Y-%m-%d %H:%M:%S"),
                self.client_address[0], g("s", 12), g("c", 6), g("n", 6),
                g("p", 10), g("sec", 3), g("m", 120), g("ua", 60))
            path = os.path.join(LOG_DIR, "gps_diag.log")
            # 限长：诊断日志只是排查用，超过 2MB 就滚一份 .1，别让它无声涨到几个 G
            try:
                if os.path.exists(path) and os.path.getsize(path) > 2 * 1024 * 1024:
                    os.replace(path, path + ".1")
            except OSError:
                pass
            with open(path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception as e:
            print("gpsdiag failed:", e)
        self._send_json({"ok": True})

    def _handle_log_list(self, parsed):
        """GET /api/log/list?date=&page=&size=&sort=&early=&ts= —— 按页取日志记录（数据库直查）
        ts= 时额外返回该条记录所在页（locate），供波形图点击定位用。"""
        q = parse_qs(parsed.query)
        date = q.get("date", [""])[0]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
            self.send_error(400, "date required")
            return
        try:
            page = int(q.get("page", ["0"])[0])
        except ValueError:
            page = 0
        try:
            size = int(q.get("size", [str(PAGE_SIZE)])[0])
        except ValueError:
            size = PAGE_SIZE
        sort = q.get("sort", ["time"])[0]
        early = q.get("early", ["0"])[0] in ("1", "true", "yes")
        tag = q.get("tag", [""])[0]
        # 普通用户只看得到自己的记录；管理员不过滤（None）
        find_ts = q.get("ts", [""])[0] or None
        data = query_log_page(date, page, size, sort, early, tag, _uid_scope(self.current_user()),
                              find_ts=find_ts)
        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps(data, ensure_ascii=False).encode("utf-8"))

    def _handle_log_export(self, parsed):
        """GET /api/log/export?start=YYYY-MM-DD&end=YYYY-MM-DD
        生成离线证据包（音频内嵌），返回可下载的静态 HTML 地址"""
        q = parse_qs(parsed.query)
        start = q.get("start", [""])[0] or q.get("date", [""])[0]
        end = q.get("end", [""])[0] or start
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", start) or not re.match(r"^\d{4}-\d{2}-\d{2}$", end):
            self.send_error(400, "start/end required")
            return
        if start > end:
            start, end = end, start
        try:
            span = (datetime.strptime(end, "%Y-%m-%d") - datetime.strptime(start, "%Y-%m-%d")).days
        except ValueError:
            self.send_error(400, "date invalid")
            return
        if span > EXPORT_MAX_DAYS:
            self._send_json({"ok": False, "err": f"一次最多导出 {EXPORT_MAX_DAYS} 天，请分段导出"}, 400)
            return
        tag = q.get("tag", [""])[0]
        scope = _uid_scope(self.current_user())
        # 先数条数：证据包要把每条录音 base64 内嵌，条数不设限会把内存和单线程服务拖死
        n_rec = count_export_records(start, end, tag, scope)
        if n_rec > EXPORT_MAX_RECORDS:
            self._send_json({"ok": False, "err":
                             f"该范围有 {n_rec} 条带录音的记录，超过单次 {EXPORT_MAX_RECORDS} 条上限，"
                             "请按天或按标签分别导出"}, 413)
            return
        doc, count = build_evidence_html(start, end, tag, scope)
        os.makedirs(EXPORT_DIR, exist_ok=True)
        tag_part = ("_" + safe_token(tag, fallback="")) if tag else ""
        fname = (f"noise_evidence_{start}_{end}{tag_part}_"
                 f"{datetime.now().strftime('%Y%m%d_%H%M%S')}.html")
        path = os.path.join(EXPORT_DIR, fname)
        with _io_lock:
            with open(path, "w", encoding="utf-8") as f:
                f.write(doc)
            me = self.current_user()
            if me:
                mark_export_owner(path, me["uid"])
        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "count": count,
                                     "url": f"/logs/exports/{fname}",
                                     "size": os.path.getsize(path)}, ensure_ascii=False).encode("utf-8"))

    def _handle_log_files(self):
        """GET /api/log/files —— logs/ 下的日志 HTML 名称（不含 .html），供导出界面列出"""
        try:
            self._send_json({"ok": True, "files": list_log_html_stems(_uid_scope(self.current_user()))})
        except Exception as e:
            self._send_json({"ok": False, "err": str(e)}, 500)

    def _handle_log_zip(self, parsed):
        """GET /api/log/zip?name=noise_log_2026-11-03
        将该日志打包为离线证据 ZIP（index.html + js + json + audio），返回下载地址"""
        q = parse_qs(parsed.query)
        name = q.get("name", [""])[0]
        scoped = _uid_scope(self.current_user())
        parsed_stem = parse_log_stem(name)
        if scoped is not None:
            # 普通账号只能打包自己有记录的日志；否则连「这个日志存不存在」都不告诉他
            if not parsed_stem or not user_has_log_scope(parsed_stem[0], parsed_stem[1], parsed_stem[2], scoped):
                self._send_json({"ok": False, "err": "该日志不属于当前账号"}, 403)
                return
        try:
            res = build_offline_log_zip(name, scoped)
            if not res:
                self._send_json({"ok": False, "err": "日志名称无效"}, 400)
                return
            path, count, n_audio = res
            me = self.current_user()
            if me:
                mark_export_owner(path, me["uid"])
            self._send_json({
                "ok": True, "count": count, "audio": n_audio,
                "url": f"/logs/exports/{os.path.basename(path)}",
                "size": os.path.getsize(path),
            })
        except Exception as e:
            traceback.print_exc()
            self._send_json({"ok": False, "err": str(e)}, 500)

    def _handle_videos_list(self):
        # 汇总：webm 分片 + 合并后的 10 分钟 MP4（{标签}_{开始}_{结束}_第N段.mp4）
        sessions = []
        if os.path.isdir(VIDEO_DIR):
            for dev in sorted(os.listdir(VIDEO_DIR)):
                dev_dir = os.path.join(VIDEO_DIR, dev)
                if not os.path.isdir(dev_dir):
                    continue
                groups = {}
                for fn in sorted(os.listdir(dev_dir)):
                    full = os.path.join(dev_dir, fn)
                    if fn.startswith(".") or not os.path.isfile(full):
                        continue
                    if fn.endswith("_meta.json"):
                        try:
                            with open(full, "r", encoding="utf-8") as f:
                                meta = json.load(f)
                        except Exception:
                            meta = {}
                        key = fn[: fn.rfind("_meta.json")]
                        groups.setdefault(key, {"segments": [], "mp4s": []})["meta"] = meta
                        continue
                    # 合并后的 MP4：{sessionKey}_{结束}_第N段.mp4
                    m2 = re.match(r"^(.+)_\d{8}_\d{6}_第(\d+)段\.mp4$", fn)
                    if m2:
                        key, part = m2.group(1), int(m2.group(2))
                        g = groups.setdefault(key, {"segments": [], "mp4s": []})
                        g["mp4s"].append({"part": part, "file": fn, "url": f"/videos/{dev}/{fn}"})
                        continue
                    # webm 分片：{sessionKey}_{segStart}_{segEnd}_segN.webm
                    m = re.match(r"^(.+)_(\d{8}_\d{6})_(\d{8}_\d{6})_seg(\d+)\.webm$", fn)
                    if not m:
                        continue
                    key, seg_start, seg_end, idx = m.group(1), m.group(2), m.group(3), int(m.group(4))
                    g = groups.setdefault(key, {"segments": [], "mp4s": []})
                    g["segments"].append({"index": idx, "segStart": seg_start, "segEnd": seg_end,
                                          "file": fn, "url": f"/videos/{dev}/{fn}"})
                for key, g in groups.items():
                    g["segments"].sort(key=lambda x: x["index"])
                    g["mp4s"].sort(key=lambda x: x["part"])
                    meta = g.get("meta") or {}
                    tag = meta.get("tag") or (key.split("_", 1)[0] if "_" in key else key)
                    start = meta.get("start") or (key.split("_", 1)[1] if "_" in key else "")
                    sessions.append({"deviceId": dev, "tag": tag, "sessionStart": start,
                                     "sessionKey": key, "segments": g["segments"],
                                     "mp4s": g["mp4s"], "meta": meta})
        # 按登录用户过滤：普通用户只看到自己上传的设备目录（设备目录带 .owner 标记）
        me = self.current_user()
        if me and me.get("role") != "admin":
            mine = []
            for dev in {x.get("deviceId") for x in sessions}:
                try:
                    with open(os.path.join(VIDEO_DIR, dev, ".owner"), "r", encoding="utf-8") as f:
                        if int(f.read().strip() or "-1") == int(me["uid"]):
                            mine.append(dev)
                except Exception:
                    continue
            sessions = [x for x in sessions if x.get("deviceId") in mine]
        # 最新的会话排在最前：旧实现按目录字典序返回，长跑之后回看页要先滚过一大堆旧会话
        sessions.sort(key=lambda s: (s.get("sessionStart") or ""), reverse=True)
        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "sessions": sessions}).encode("utf-8"))

    @staticmethod
    def _b64url_json(s):
        """URL 安全的 base64 JSON → dict（失败返回 None）"""
        try:
            pad = "=" * (-len(s) % 4)
            obj = json.loads(base64.urlsafe_b64decode(s + pad).decode("utf-8"))
            return obj if isinstance(obj, dict) else None
        except Exception:
            return None

    def _handle_noise_log(self, parsed=None):
        # 两种上报方式：
        #   A) JSON（旧客户端 / 无样本记录）：{"audioData": "data:audio/webm;base64,..."}，+33% 体积
        #   B) 二进制直传（新客户端）：POST /api/log，X-QS-Meta: <b64url(JSON)>，
        #      body 就是 webm 裸字节，不再 base64 编码，传输和浏览器缓存都省掉 1/3。
        #      元数据放头里而不是 URL：地址/经纬度不该出现在访问日志和代理日志里。
        raw_audio = b""
        mime_in = ""
        # 元数据优先用请求头 X-QS-Meta（不进 URL，避免地址/坐标被访问日志落盘）；
        # 仍兼容 ?meta= 查询参数（老版本客户端）
        meta_q = (self.headers.get("X-QS-Meta") or "").strip() or None
        if not meta_q:
            try:
                if parsed is not None:
                    meta_q = (parse_qs(parsed.query).get("meta") or [None])[0]
            except Exception:
                meta_q = None

        if meta_q:
            payload = self._b64url_json(meta_q)
            if not isinstance(payload, dict):
                self._send_json({"ok": False, "err": "meta 解析失败"}, 400)
                return
            raw_audio = self._read_body_capped(MAX_AUDIO_BYTES, "音频过大（>16MB）")
            if raw_audio is None:
                return
            payload["audioData"] = ""      # 二进制直传：不再走 dataURL
            mime_in = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if not mime_in.startswith("audio/"):
                mime_in = "audio/webm"
        else:
            # 正常一条记录：录音 dataURL ≤16MB，加 JSON 包装远小于 32MB；
            # 旧实现按 Content-Length 无上限 read，一个伪造的超大包就能吃满内存。
            body = self._read_body_capped(MAX_POST_BODY, "记录过大（疑似辅助缓冲失控）")
            if body is None:
                return
            try:
                payload = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                self._send_json({"ok": False, "err": "JSON 解析失败"}, 400)
                return
        if not isinstance(payload, dict):
            self._send_json({"ok": False, "err": "payload 必须是对象"}, 400)
            return

        remote_ip = self.client_address[0]
        ua_raw = self.headers.get("User-Agent", "")
        # UA → 友好系统描述（如「iPhone · iOS 12.4 · Mobile Safari」）；原始 UA 悬停可看
        ua_disp = ua_raw
        try:
            _up = user_agents.parse(ua_raw)
            _dev = _up.device.family or "未知设备"
            _osn = (_up.os.family or "未知系统")
            _osv = _up.os.version_string or ""
            _br = _up.browser.family or ""
            ua_disp = f"{_dev} · {_osn}{(' '+_osv) if _osv else ''}"
            if _br:
                ua_disp += f" · {_br}"
        except Exception:
            pass
        tag = safe_token(payload.get("tag", ""), fallback="--")

        audio_raw = payload.get("audioData") or ""
        mime = (mime_in if raw_audio else extract_mime_from_dataurl(audio_raw)) or "audio/webm"

        timeText = str(payload.get("timeText", "") or datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
        stamp = _stamp_from_time_text(timeText)
        ts = str(payload.get("timeTs", "") or "").strip()
        # ts 是主键：空串会让每一次"没带 timeTs"的上报都互相覆盖，
        # 还会在日志页里留下一条 1970/空时间的幽灵记录。缺失时用记录时间兜底。
        if not re.match(r"^\d{6,20}$", ts):
            try:
                ts = str(int(datetime.strptime(stamp, "%Y%m%d_%H%M%S").timestamp() * 1000))
            except Exception:
                ts = str(int(time.time() * 1000))
        # 事件归属日期按「记录自身的时间」判定，而不是上报时刻：
        # 23:59 触发、00:01 才上传的记录，旧实现会被写进第二天的日志页，
        # 导致「昨天」页面永远缺最后一条、今天页面多出一条。
        m_date = re.match(r"(\d{4}-\d{2}-\d{2})", timeText)
        date = m_date.group(1) if m_date else datetime.now().strftime("%Y-%m-%d")
        # 录音解码落盘为独立文件：logs/audio/年月日时分秒.<后缀>，数据库只存 URL
        prev_audio = record_audio_by_ts(ts) if ts else ""
        prev_path = audio_path_from_url(prev_audio) if prev_audio else None
        if prev_path:
            # 同一条记录重传（客户端重试/断网补传）：已有样本且文件还在，直接复用，
            # 不再重新落盘，也就不会留下 _2.webm 这类孤儿文件
            audio_url = prev_audio
        elif raw_audio:
            audio_url = save_record_audio_bytes(stamp, raw_audio, mime,
                                                payload.get("clipStartMs"), payload.get("clipEndMs"))
        elif len(audio_raw) > MAX_AUDIO_DATAURL:
            print(f"[音频] dataURL 超限 {len(audio_raw)/1048576:.1f}MB，拒绝落盘（疑似客户端样本缓冲失控）")
            audio_url = ""
        else:
            audio_url = save_record_audio(stamp, audio_raw, mime,
                                          payload.get("clipStartMs"), payload.get("clipEndMs"))
        lat_raw = payload.get("lat")
        lon_raw = payload.get("lon")
        # 位置直接采用客户端已转换好的地址（客户端定位后经 /api/regeo 解析并缓存），
        # 写日志时不再动态解析；仅旧版客户端未上报 address 时才兜底逆地理编码
        address = str(payload.get("address") or "").strip()
        if not address and lat_raw is not None and lon_raw is not None:
            address = reverse_geocode(lat_raw, lon_raw)
        coords = f"{lat_raw if lat_raw is not None else '--'}, {lon_raw if lon_raw is not None else '--'}"
        loc_title = f"{address}（{coords}）" if address else coords
        # 日志抬头位置：客户端上报的地址直接写入，不再留“定位中…”占位符
        loc_line = address or ("" if lat_raw is None and lon_raw is None else coords)

        me = self.current_user()
        # 越权覆盖防护：records.ts 是主键且写入用 INSERT OR REPLACE，
        # 任何人只要猜中别人的 ts（毫秒时间戳）就能把那条记录覆盖成自己的
        # （顺带把对方的录音引用洗掉）。这里发现 ts 属于别人就直接拒绝。
        if ts:
            owner_uid, exists = record_owner_by_ts(ts)
            if exists and (owner_uid is None or owner_uid != (me["uid"] if me else None)):
                print(f"[拒写] ts={ts} 已属于 uid={owner_uid}，拒绝被 uid={me['uid'] if me else None} 覆盖")
                self._send_json({"ok": False, "err": "记录冲突"}, 409)
                return
        record = {
            "uid": me["uid"] if me else None,   # 录音归属：谁登录上报就归谁（历史数据在启动时统一划给管理员）
            "t": timeText,
            "ts": ts,
            "stamp": stamp,
            "tag": tag,
            "dur": str(payload.get("durationSec", "")),
            "peak": _to_float(payload.get("peakDb")),
            "audio": audio_url,
            "mime": mime,
            "ip": remote_ip,
            "ua": ua_disp,
            "uaRaw": ua_raw,
            "addr": address,
            "lat": lat_raw,
            "lon": lon_raw,
            "locTitle": loc_title,
        }
        append_log_record(date, record)
        audit("upload", ts=ts, date=date, t=timeText, tag=tag, dur=record["dur"],
              peak=record["peak"], audio=audio_url, uid=record["uid"], ip=remote_ip,
              bytes=len(raw_audio or audio_raw or ""))
        # 文件名必须与记录日期一致，否则跨零点上报的记录会写进「今天」的页面里
        daily_path = get_daily_log_filename(tag, date)
        self._ensure_log_shell(daily_path, date, False, loc_line, tag)
        # 凌晨 01:00~06:00：额外的凌晨日志页（同样按标签分离，页面按小时+标签过滤）
        if _is_early(record):
            self._ensure_log_shell(get_early_morning_log_filename(tag, date), date, True, loc_line, tag)

        out = {"ok": True, "audio": audio_url, "logfile": os.path.basename(daily_path)}
        # 有样本却没落盘（解码失败 / 超过 16MB / 写盘失败）时明确告诉前端，
        # 否则前端只看到 audio="" 就把整条标成"上传失败"，排查时分不清是网络还是样本。
        if (raw_audio or audio_raw) and not audio_url:
            out["audioErr"] = "样本未能保存（解码失败或超过大小上限）"
        self._send_json(out)

    def _handle_log_delete(self, parsed):
        """删除日志记录，POST /api/log/del
        单个：{"timeTs": "..."}；批量：{"timeTsList": ["...", "..."]}
        批量删除同时联动删除音频文件与旧版 noise_log_*.html 里的对应行。"""
        body = self._read_body_capped(1024 * 1024, "删除请求体过大")
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            payload = {}
        if not isinstance(payload, dict):
            payload = {}

        ts_list = []
        raw_list = payload.get("timeTsList")
        if isinstance(raw_list, list):
            for x in raw_list[:MAX_BATCH_DELETE]:
                t = safe_token(str(x), fallback="")
                if t and t not in ts_list:
                    ts_list.append(t)
        if not ts_list:
            t = safe_token(str(payload.get("timeTs", "")), fallback="")
            if t:
                ts_list.append(t)

        removed = 0
        scope = _uid_scope(self.current_user())
        for ts in ts_list:
            removed += delete_log_record(ts, scope)   # 记录 + 独立音频文件（只删得掉自己的）

        # 尚未迁移的旧日志 HTML 里的行：一次读每个文件、一次清掉所有目标行
        if ts_list:
            alts = "|".join(re.escape(t) for t in ts_list[:200])
            pat = re.compile(r'<tr\s+id="log-(?:' + alts + r')"[^>]*>.*?</tr>', re.DOTALL)
            with _io_lock:
                for fn in os.listdir(LOG_DIR):
                    if not fn.startswith("noise_log_") or not fn.endswith(".html"):
                        continue
                    p = os.path.join(LOG_DIR, fn)
                    try:
                        with open(p, "r", encoding="utf-8") as f:
                            content = f.read()
                    except Exception:
                        continue
                    # 分页外壳里没有 <tr>，跳过可以省掉一次整文件写盘；
                    # 也避免普通账号顺着 ts 去改写别人的旧页行
                    if SHELL_MARK in content[:400]:
                        continue
                    newc, n = pat.subn("", content)
                    if n:
                        try:
                            with open(p, "w", encoding="utf-8") as f:
                                f.write(newc)
                        except Exception:
                            continue
                        removed += n

        self.send_response(200)
        self._set_cors()
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({
            "ok": True, "removed": removed, "count": len(ts_list)
        }, ensure_ascii=False).encode("utf-8"))
        # 审计：删了哪几条、谁删的、实际删掉几条（记录已进回收站，可恢复）
        audit("delete", uid=(self.current_user() or {}).get("uid"),
              ip=self.client_address[0], req=len(ts_list), removed=removed,
              ts=ts_list[:MAX_BATCH_DELETE])

    # ---------------- 回收站（管理员） ----------------
    def _handle_trash_list(self):
        user = self.current_user()
        if not user or user.get("role") != "admin":
            self._send_json({"ok": False, "err": "仅管理员可查看回收站"}, 403)
            return
        items = list_trash()
        self._send_json({"ok": True, "count": len(items), "items": items})

    def _handle_trash_restore(self):
        user = self.current_user()
        if not user or user.get("role") != "admin":
            self._send_json({"ok": False, "err": "仅管理员可恢复记录"}, 403)
            return
        body = self._read_body_capped(256 * 1024, "请求体过大")
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            payload = {}
        raw = payload.get("tsList") if isinstance(payload, dict) else None
        if not isinstance(raw, list):
            raw = [payload.get("ts")] if isinstance(payload, dict) and payload.get("ts") else []
        n = 0
        done = []
        for x in raw[:MAX_BATCH_DELETE]:
            t = safe_token(str(x), fallback="")
            if not t:
                continue
            n += restore_from_trash(t)
            done.append(t)
        audit("restore", uid=user.get("uid"), ip=self.client_address[0], ts=done, restored=n)
        self._send_json({"ok": True, "restored": n, "count": len(done)})

    # ---------------- 同账号多终端远程控制 ----------------
    def _device_ip(self):
        xff = (self.headers.get("X-Forwarded-For") or "").strip()
        if xff:
            return xff.split(",")[0].strip()[:64]
        return self.client_address[0]

    def _json_body(self, limit=32 * 1024):
        body = self._read_body_capped(limit, "请求体过大")
        if body is None:
            return None
        try:
            obj = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            obj = None
        if not isinstance(obj, dict):
            self._send_json({"ok": False, "err": "请求体必须是 JSON 对象"}, 400)
            return None
        return obj

    def _handle_device_beat(self):
        """终端心跳：上报自身状态 + 顺手领走待执行指令（省一次轮询）"""
        user = self.current_user()
        if not user:
            self._deny()
            return
        payload = self._json_body()
        if payload is None:
            return
        uid = int(user.get("uid") or 0)
        did = safe_token(str(payload.get("deviceId") or ""), fallback="")
        if not did:
            self._send_json({"ok": False, "err": "deviceId 无效"}, 400)
            return
        state = payload.get("state") if isinstance(payload.get("state"), dict) else {}
        # 只保留必要字段，避免被塞进任意大对象
        keep = {}
        for k in ("monitoring", "tag", "db", "peak", "uptime", "version", "audio"):
            if k in state:
                keep[k] = state.get(k)
        device_touch(uid, did, payload.get("name"), payload.get("platform"),
                     self._device_ip(), self.headers.get("User-Agent") or "", keep)
        cmds = device_take(uid, did)
        self._send_json({
            "ok": True,
            "serverTime": int(time.time() * 1000),
            "onlineSec": DEVICE_ONLINE_SEC,
            "devices": device_list_for(uid, exclude=did),
            "cmds": cmds,
        })

    def _handle_devices_list(self, parsed):
        user = self.current_user()
        if not user:
            self._deny()
            return
        uid = int(user.get("uid") or 0)
        qs = parse_qs(parsed.query or "")
        exclude = safe_token(str((qs.get("deviceId") or [""])[0]), fallback="")
        self._send_json({"ok": True, "onlineSec": DEVICE_ONLINE_SEC,
                         "devices": device_list_for(uid, exclude=exclude)})

    def _handle_device_cmd(self):
        """下发指令：只能发给同 uid 已登记的终端"""
        user = self.current_user()
        if not user:
            self._deny()
            return
        payload = self._json_body(16 * 1024)
        if payload is None:
            return
        uid = int(user.get("uid") or 0)
        cmd = str(payload.get("cmd") or "")
        if cmd not in DEVICE_CMDS:
            self._send_json({"ok": False, "err": "不支持的指令"}, 400)
            return
        targets = payload.get("targets")
        if not isinstance(targets, list) or not targets:
            self._send_json({"ok": False, "err": "请选择至少一台终端"}, 400)
            return
        if len(targets) > DEVICE_MAX_TARGETS:
            self._send_json({"ok": False, "err": f"单次最多 {DEVICE_MAX_TARGETS} 台"}, 400)
            return
        args = payload.get("args") if isinstance(payload.get("args"), dict) else {}
        n = device_enqueue(uid, targets, cmd, args,
                           by=str(payload.get("deviceId") or ""), ip=self._device_ip())
        if not n:
            self._send_json({"ok": False, "err": "目标终端不属于当前账号或已失效"}, 403)
            return
        self._send_json({"ok": True, "queued": n, "cmd": cmd})

    def _handle_device_ack(self):
        """终端回报执行结果"""
        user = self.current_user()
        if not user:
            self._deny()
            return
        payload = self._json_body()
        if payload is None:
            return
        uid = int(user.get("uid") or 0)
        did = safe_token(str(payload.get("deviceId") or ""), fallback="")
        if not did:
            self._send_json({"ok": False, "err": "deviceId 无效"}, 400)
            return
        n = device_ack(uid, did, payload.get("results"))
        self._send_json({"ok": True, "acked": n})

    def _send_json(self, obj, code=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._set_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # ---------------- 请求体读取（统一限长） ----------------
    def _read_body_capped(self, max_bytes=MAX_POST_BODY, msg="请求体过大"):
        """按 Content-Length 读请求体：缺失/非法/超限一律先回错误再断开，
        绝不把不确定大小的包读进内存（旧实现在 /api/log 上是无上限 read）。"""
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except (TypeError, ValueError):
            length = -1
        if length < 0:
            self._send_json({"ok": False, "err": "Content-Length 无效"}, 400)
            return None
        if length > max_bytes:
            self.close_connection = True
            self._send_json({"ok": False, "err": msg}, 413)
            return None
        if length == 0:
            return b""
        try:
            data = self.rfile.read(length)
        except Exception:
            return None
        if len(data) != length:
            self._send_json({"ok": False, "err": "请求体不完整"}, 400)
            return None
        return data

    def _handle_config_get(self):
        self._send_json({"ok": True, **load_settings()})

    def _handle_config_set(self):
        body = self._read_body_capped(64 * 1024, "配置请求体过大")
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            payload = {}
        settings = save_settings(payload if isinstance(payload, dict) else {})
        self._send_json({"ok": True, **settings})

    # 不需要登录的静态资源与登录页（纯样式/脚本，不含任何数据）
    PUBLIC_PREFIX = ("/css/", "/js/", "/favicon")
    PUBLIC_PATHS = ("/login.html",)
    # 根 CA 公钥（给手机装信任用）：只有公钥，没有私钥，匿名下载不泄露任何数据。
    CA_FILES = ("/ca.crt", "/ca.pem")

    # 静态文件白名单：只放行"页面/样式/脚本/图标/证据包"，其它一律 404。
    # 旧实现把整个进程工作目录当站点根丢给 SimpleHTTPRequestHandler，
    # 于是 https://host/server.key（TLS 私钥）、/logs/logs.db（全部记录+密码哈希+会话）、
    # /Server.py（源码）、/.git/config 全部无需登录即可下载。
    STATIC_EXT_OK = {".html", ".css", ".js", ".png", ".svg", ".ico", ".webmanifest",
                     ".jpg", ".jpeg", ".webp", ".gif", ".woff", ".woff2", ".ttf"}
    STATIC_DIR_OK = {"css", "js", "img", "assets", "favicon"}

    def _serve_ca(self):
        """下发 mkcert 根 CA 公钥（iOS/Android 装信任用），路径固定在项目根 ca.crt"""
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ca.crt")
        if not os.path.isfile(path):
            self.send_error(404, "ca not found")
            return
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            self.send_error(404, "ca not found")
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-x509-ca-cert")
        self.send_header("Content-Disposition", 'inline; filename="quietshield-ca.crt"')
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def _static_allowed(self, path):
        raw = unquote(path or "")
        if "\x00" in raw or "\\" in raw:
            return False
        parts = [x for x in raw.split("/") if x]
        if not parts:
            return False
        if any(x in (".", "..") or x.startswith(".") for x in parts):
            return False          # 隐藏文件 / 上级目录：.git、.owner、.env 一律不给
        ext = os.path.splitext(raw.lower())[1]
        if ext == ".zip":
            # 打包好的离线证据包只允许出现在 /logs/exports/ 下（归属由 _page_allowed 校验）
            return len(parts) >= 3 and parts[0] == "logs" and parts[1] == "exports"
        if ext not in self.STATIC_EXT_OK:
            return False          # .db/.key/.crt/.py/.sh/.json 等一律挡掉
        if len(parts) == 1:
            return True           # 根目录页面
        top = parts[0]
        if top in self.STATIC_DIR_OK:
            return True
        if top == "logs":
            # logs 下只给：日志外壳页 noise_log_*.html、证据包 /logs/exports/*（归属另行校验）
            if len(parts) >= 3 and parts[1] == "exports" and ext in (".html", ".zip"):
                return True
            return ext == ".html" and parts[-1].startswith("noise_log_")
        return False

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        # 没有图标文件，直接 204，省得每个页面都报一条 404
        if path in ("/favicon.ico", "/favicon.svg"):
            self.send_response(204)
            self.end_headers()
            return
        # 根 CA 公钥下载：手机第一次访问时 TLS 还不受信任，必须先能把 CA 装进系统。
        # 只发证书本身（不含 private key），所以不走登录。
        if path in self.CA_FILES:
            self._serve_ca()
            return
        # 样式与脚本放行：它们不含用户数据，放行也能让登录页正常渲染。
        # 注意必须先过白名单：/js/ 前缀的放行曾让 `/js/%2e%2e/%2e%2e/server.key`
        # 绕过登录直接把 TLS 私钥交出去（simple — 前缀放行 + 路径穿越）。
        if path.startswith(self.PUBLIC_PREFIX):
            if not self._static_allowed(path):
                self.send_error(404, "not found")
                return
            super().do_GET()
            return
        # 根路径统一进监测台（否则会列出目录，泄露 logs/videos 结构）
        if path == "/":
            self._redirect("/index.html")
            return
        user = self.current_user()
        # 页面（含日志页、证据导出页）必须登录；未登录跳登录页并记住原地址
        is_page = path.endswith(".html")
        is_export = path.startswith("/logs/exports/")
        # 日志页与导出物（含 .zip 离线证据包）必须登录：以前只对 .html 卡登录，
        # 结果 /logs/exports/*.zip 谁都能直接下走全部录音。
        if (is_page and path not in self.PUBLIC_PATHS) or is_export:
            if not user:
                self._redirect_login()
                return
            # 已登录还要看归属：日志页 / 导出物只给数据主人（管理员不受限）
            if not self._page_allowed(path, user):
                self._deny_page()
                return
        # 目录浏览一律不给（管理员也不给）：目录列表会泄露全部日志文件名、标签与导出物，
        # 需要列表就用 /api/log/files、/api/videos
        if path.endswith("/"):
            self._deny_page("不允许浏览目录")
            return
        # 接口与媒体：未登录直接 401（前端据此跳登录页）
        if (path.startswith("/api/") and path not in ("/api/auth/login", "/api/auth/register")) \
                or path.startswith(("/audio/", "/videos/")):
            if not user:
                self._deny()
                return
        # 噪声样本音频以正确 mime 提供（数据库里只存该 URL）
        if path.startswith("/audio/"):
            self._serve_audio(unquote(path[len("/audio/"):]))
            return
        # 视频文件以正确 mime 提供，保证 <video> 可播
        if path.startswith("/videos/"):
            self._serve_video(unquote(path[len("/videos/"):]))   # 中文文件名需先解码
            return
        if path == "/api/auth/me":
            self._handle_auth_me()
            return
        if path == "/api/log/series":
            self._handle_log_series(parsed)
            return
        if path == "/api/admin/users":
            self._handle_admin_users()
            return
        if path == "/api/trash/list":
            self._handle_trash_list()
            return
        if path == "/api/devices":
            self._handle_devices_list(parsed)
            return
        if path == "/api/videos":
            self._handle_videos_list()
            return
        if path == "/api/regeo":
            self._handle_regeo(parsed)
            return
        if path == "/api/netinfo":
            self._handle_netinfo()
            return
        if path == "/api/gpsdiag":
            self._handle_gps_diag(parsed)
            return
        if path == "/api/log/list":
            self._handle_log_list(parsed)
            return
        if path == "/api/log/export":
            self._handle_log_export(parsed)
            return
        if path == "/api/log/files":
            self._handle_log_files()
            return
        if path == "/api/log/zip":
            self._handle_log_zip(parsed)
            return
        if path == "/api/config":
            self._handle_config_get()
            return
        if not self._static_allowed(path):
            self.send_error(404, "not found")
            return
        super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            # 登录/注册是唯一免登录的写接口；其余全部要求已登录
            if path == "/api/auth/login":
                self._handle_auth_login()
                return
            if path == "/api/auth/register":
                self._handle_auth_register()
                return
            if path == "/api/auth/logout":
                self._handle_auth_logout()
                return
            if not self.current_user():
                self._deny()
                return
            if path.startswith("/api/admin/"):
                if path == "/api/admin/user/create":
                    self._handle_admin_user_create()
                    return
                if path == "/api/admin/user/update":
                    self._handle_admin_user_update()
                    return
                if path == "/api/admin/user/delete":
                    self._handle_admin_user_delete()
                    return
                if path == "/api/admin/transfer":
                    self._handle_admin_transfer()
                    return
            if path == "/api/video/upload":
                self._handle_video_upload(parsed)
                return
            if path == "/api/video/finalize":
                self._handle_video_finalize(parsed)
                return
            if path == "/api/log":
                self._handle_noise_log(parsed)
                return
            if path == "/api/log/del":
                self._handle_log_delete(parsed)
                return
            if path == "/api/trash/restore":
                self._handle_trash_restore()
                return
            if path == "/api/devices/beat":
                self._handle_device_beat()
                return
            if path == "/api/devices/command":
                self._handle_device_cmd()
                return
            if path == "/api/devices/ack":
                self._handle_device_ack()
                return
            if path == "/api/config":
                # 全局设置（录音是否放大保存）对所有设备生效，只允许管理员改
                if self.current_user().get("role") != "admin":
                    self._send_json({"ok": False, "err": "仅管理员可修改全局设置"}, 403)
                    return
                self._handle_config_set()
                return
            super().do_POST()
        except Exception as e:
            traceback.print_exc()          # 详细堆栈只进服务端日志
            try:
                self._send_json({"ok": False, "err": "服务端内部错误"}, 500)
            except Exception:
                pass

    # 连接级超时：防止卡住的客户端长期占用线程
    timeout = 60
    # TLS 握手超时：避免一个半开连接把手势全堵住（配合多线程更稳）
    handshake_timeout = 15

    def setup(self):
        """TLS 握手放在每个连接自己的线程里做（不再阻塞 accept 主循环），
        这样某个客户端卡住不会影响其它设备访问"""
        sock = self.request
        if SSL_CONTEXT is None:
            super().setup()
            return
        try:
            sock.settimeout(self.handshake_timeout)
            self.request = SSL_CONTEXT.wrap_socket(sock, server_side=True)
        except Exception:
            try:
                sock.close()
            except Exception:
                pass
            raise
        super().setup()


class QuietHTTPServer(ThreadingHTTPServer):
    """多线程 HTTP 服务：每个连接独立线程，单个慢连接不会拖死全站"""
    daemon_threads = True

    def get_request(self):
        sock, addr = self.socket.accept()
        sock.settimeout(15)
        return sock, addr

    def handle_error(self, request, client_address):
        et, ev, _ = sys.exc_info()
        if isinstance(ev, (ssl.SSLError, OSError)):
            return  # 客户端断连/握手失败属正常现象，不打印堆栈
        super().handle_error(request, client_address)


if __name__ == "__main__":
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile="server.crt", keyfile="server.key")
    SSL_CONTEXT = ctx
    httpd = QuietHTTPServer(ADDR, partial(MyHandler, directory=BASE_DIR))
    init_db()
    admin_uid = ensure_admin()  # 多用户：首次启动创建管理员 xxyxx
    migrate_json_pages_to_db()  # 旧分页 JSON → SQLite（成功后归档）
    normalize_audio_layout()    # 旧音频目录拍平为 logs/audio/年月日时分秒.后缀
    migrate_all_legacy_logs()   # 旧版日志（行写在 HTML 里）后台导入 SQLite
    backfill_locations_from_legacy()  # 旧页抬头里的历史定位地址回填数据库
    adopt_orphan_records(admin_uid)   # 需求：现有录音数据全部归属管理员
    refresh_tag_shells()        # 按标签补齐每天独立日志页（每个标签日常 + 凌晨）
    refresh_shell_assets()      # 日志页 CSS/JS 加版本号，避免浏览器用旧脚本串标签
    cleanup_stale_norm_files()  # 清理上次被杀时残留的 *.norm.* 中间文件
    device_gc()                 # 清理过期的远程控制指令（保留 7 天）
    refresh_shell_markup()      # 日志页升级为带「当日波形 + 用户条」的新外壳
    refresh_shell_locations()   # 日志页抬头位置：从数据库回填（无定位显示 —）
    print(f'HTTPS server running on https://{ADDR[0]}:{ADDR[1]}（本机可访问 / 局域网可用）')
    print(f"每日噪声日志：{LOG_DIR}/noise_log_YYYY-MM-DD_<标签>.html（凌晨：…_<标签>_凌晨0100-0600.html）；记录库：{DB_PATH}；每页 {PAGE_SIZE} 条")
    print(f"录像存储目录：{VIDEO_DIR}/<设备指纹>/（webm 分片 + 合并的 10 分钟 MP4）")
    print("录像回看页：https://127.0.0.1:8088/review.html（优先播 MP4）")
    httpd.serve_forever()
