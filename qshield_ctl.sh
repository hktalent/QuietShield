#!/bin/bash
# qshield_ctl.sh — QuietShield + 51pwn 服务栈的启动 / 状态 / 监测 / 恢复
#
# tmux 会话 quietshield 三个窗口：
#   server   Server.py（前台守护，退出即自动拉起）
#   stack    startAllSs.sh 周期自愈（check 失败才 start）
#   monitor  本地 + 公网健康监测，异常时自动恢复并落日志
#
# 用法:
#   qshield_ctl.sh start | stop | restart | status | check | monitor
#   qshield_ctl.sh supervise-server | supervise-stack   （tmux 窗口内部使用）
#
# 可调环境变量:
#   QS_PYTHON   python 解释器（默认 anaconda3 的 python3，缺省退回 PATH 里的 python3）
#   INTERVAL    监测间隔秒数（默认 60）
#   STACK_INTERVAL  栈自愈检查间隔秒数（默认 120）

set -u

QS_DIR="/Users/51pwn/MyWork/QuietShield"
STACK_DIR="/Users/51pwn/MyWork/goSqlite_gorm"
START_ALL="$STACK_DIR/startAllSs.sh"
SESSION="quietshield"
SELF="$QS_DIR/qshield_ctl.sh"
PORT=8808
LOCAL_URL="https://127.0.0.1:${PORT}"
PUBLIC_URL="https://zs.51pwn.com"
CF_CONTAINER="51pwn-cloudflared"
LOG_FILE="$HOME/Library/Logs/QuietShield/guard.log"
INTERVAL="${INTERVAL:-60}"
STACK_INTERVAL="${STACK_INTERVAL:-120}"
# 启动宽限：Server.py 起进程 + 加载证书 + 建表 + 刷新 100 多个日志页外壳约 5~15 秒，
# 旧版 monitor 起来第一拍就探测，必然 000000，然后立刻 kill —— 自己把自己打死。
GRACE="${GRACE:-25}"
# 栈自愈开关：startAllSs.sh 会重启整套服务（含把 8808 上的 Server.py 杀掉，日志里 code=143），
# 一次公网 502 就触发，代价是几十秒服务不可用 + 正在上传的噪声记录全丢。默认关闭。
QS_STACK_HEAL="${QS_STACK_HEAL:-0}"
# 公网连续异常多少次才重启 cloudflared 容器（只重启容器，不动 Server.py）
PUBLIC_HEAL_AFTER="${PUBLIC_HEAL_AFTER:-5}"

if [ -n "${QS_PYTHON:-}" ]; then
    PY="$QS_PYTHON"
elif [ -x /Users/51pwn/anaconda3/bin/python3 ]; then
    PY=/Users/51pwn/anaconda3/bin/python3
else
    PY="$(command -v python3 || echo python3)"
fi

# 高德 Key 存在 ~/.zshrc 的 export QuietShield="..." 里。
# startAllSs.sh / launchd / 非登录 shell 拉起本脚本时不会加载 ~/.zshrc，
# 缺了这个变量 Server.py 的逆地理编码会静默返回空（页面只显示经纬度），
# 而且没有任何报错。这里做一次兜底读取，只补缺失的变量、不覆盖已有值。
load_env() {
    [ -n "${QuietShield:-}" ] && return 0
    for _envf in "$HOME/.zshrc" "$HOME/.zprofile" "$HOME/.bash_profile"; do
        [ -f "$_envf" ] || continue
        _v=$(sed -n 's/^[[:space:]]*export[[:space:]]\{1,\}QuietShield=//p' "$_envf" | tail -1 | tr -d "\"'")
        if [ -n "$_v" ]; then
            QuietShield="$_v"
            export QuietShield
            break
        fi
    done
    unset _envf _v
    return 0
}
load_env

mkdir -p "$(dirname "$LOG_FILE")"

log() {
    echo "[qshield $(date '+%F %T')] $*" | tee -a "$LOG_FILE"
}

is_ok_code() {
    case "$1" in
        2*|3*) return 0 ;;
        *)     return 1 ;;
    esac
}

local_code()  { curl -k -s -o /dev/null -m 8  -w '%{http_code}' "$LOCAL_URL"  2>/dev/null || echo 000; }
public_code() { curl -s   -o /dev/null -m 15 -w '%{http_code}' "$PUBLIC_URL" 2>/dev/null || echo 000; }

port_pid() {
    lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t 2>/dev/null | head -1
}

cf_running() {
    [ "$(docker inspect -f '{{.State.Running}}' "$CF_CONTAINER" 2>/dev/null)" = "true" ]
}

session_exists() { tmux has-session -t "$SESSION" 2>/dev/null; }

window_exists() {
    tmux list-windows -t "$SESSION" -F '#{window_name}' 2>/dev/null | grep -qx "$1"
}

# ---------- 服务守护 ----------

local_ip() {
    ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true
}

# 证书自愈：DHCP 换了 IP（系统升级后重连 Wi-Fi 很常见）或换了主机名时，
# server.crt 的 SAN 里还是旧 IP，手机/https://新IP 会直接报证书名不匹配连不上。
# 启动前对比当前 en0 IP 与 mDNS 主机名，缺了就自动用 mkcert 重签（旧证书留 .bak）。
ensure_cert() {
    cd "$QS_DIR" || return 1
    local ip hn need=0
    ip="$(local_ip)"
    hn="$(scutil --get LocalHostName 2>/dev/null || true)"
    [ -f server.crt ] && [ -f server.key ] || need=1
    if [ "$need" = "0" ]; then
        openssl x509 -in server.crt -noout -checkip 127.0.0.1 >/dev/null 2>&1 || need=1
        if [ -n "$ip" ]; then
            openssl x509 -in server.crt -noout -checkip "$ip" >/dev/null 2>&1 || need=1
        fi
        if [ -n "$hn" ]; then
            openssl x509 -in server.crt -noout -checkhost "$hn.local" >/dev/null 2>&1 || need=1
        fi
    fi
    # 根 CA 公钥同步到项目根，手机可通过 https://<地址>/ca.crt 下载后安装信任
    if command -v mkcert >/dev/null 2>&1; then
        _caroot="$(mkcert -CAROOT 2>/dev/null || true)"
        if [ -n "$_caroot" ] && [ -f "$_caroot/rootCA.pem" ]; then
            cp -f "$_caroot/rootCA.pem" ca.crt 2>/dev/null || true
        fi
    fi
    if [ "$need" = "0" ]; then
        return 0
    fi
    if ! command -v mkcert >/dev/null 2>&1; then
        log "证书不覆盖当前地址(IP=${ip:-?} 主机=${hn:-?})，且没装 mkcert：手机访问会报证书错误"
        [ -f server.crt ] || { log "缺少 server.crt/server.key，服务起不来"; return 1; }
        return 0
    fi
    log "证书未覆盖当前地址(IP=${ip:-?} 主机=${hn:-?})，自动重签"
    cp -a server.crt "server.crt.bak.$(date +%Y%m%d%H%M%S)" 2>/dev/null
    cp -a server.key "server.key.bak.$(date +%Y%m%d%H%M%S)" 2>/dev/null
    local args=(localhost 127.0.0.1 ::1)
    [ -n "$ip" ] && args+=("$ip")
    [ -n "$hn" ] && args+=("$hn.local" "$hn")
    if mkcert -cert-file server.crt -key-file server.key "${args[@]}" >>"$LOG_FILE" 2>&1; then
        log "证书已重签：${ip:-?} / ${hn:-?}.local（有效期 3 年）"
    else
        log "证书重签失败，手机访问可能仍然报证书错误（详见 $LOG_FILE）"
    fi
}

supervise_server() {
    load_env      # tmux 会话可能由 launchd/startAllSs.sh 拉起，环境变量不保证带过来
    cd "$QS_DIR" || { log "目录不存在: $QS_DIR"; return 1; }
    ensure_cert
    while :; do
        "$PY" ./Server.py
        log "Server.py 退出(code=$?)，3s 后重启"
        sleep 3
    done
}

supervise_stack() {
    if [ "$QS_STACK_HEAL" != "1" ]; then
        log "栈自愈已关闭（QS_STACK_HEAL=1 可开启）：startAllSs.sh 重启整套服务时会杀掉 8808 上的 Server.py，导致上传中断"
        return 0
    fi
    cd "$STACK_DIR" || { log "目录不存在: $STACK_DIR"; return 1; }
    while :; do
        if ! sh "$START_ALL" check >/dev/null 2>&1; then
            log "服务栈检查失败，触发自愈: startAllSs.sh"
            sh "$START_ALL" 2>&1 | tail -n 20
            log "自愈流程结束"
        fi
        sleep "$STACK_INTERVAL"
    done
}

# ---------- 控制命令 ----------

ensure_session() {
    if ! session_exists; then
        tmux new-session -d -s "$SESSION" -n server "$SELF supervise-server"
        log "已创建 tmux 会话 $SESSION"
    fi
    window_exists server  || tmux new-window -t "$SESSION" -n server  "$SELF supervise-server"
    window_exists stack   || tmux new-window -t "$SESSION" -n stack   "$SELF supervise-stack"
    window_exists monitor || tmux new-window -t "$SESSION" -n monitor "$SELF monitor"
}

cmd_start() {
    ensure_session
    # Server.py 起进程 + 加载证书约需 3s，只探一次会把正常的启动误判成失败，
    # 进而让 startAllSs.sh 走"杀掉重建"分支，这里最多等约 15 秒。
    local code i
    i=0
    while [ "$i" -lt 30 ]; do
        sleep 0.5
        i=$((i + 1))
        code=$(local_code)
        is_ok_code "$code" && break
    done
    if is_ok_code "$code"; then
        log "启动完成：本地 ${LOCAL_URL} -> ${code}"
    else
        log "启动后本地探测仍异常(${code})，请看 tmux: tmux attach -t $SESSION"
    fi
    cloud_status
}

cmd_stop() {
    session_exists && tmux kill-session -t "$SESSION" && log "已关闭 tmux 会话 $SESSION"
    local pid
    pid=$(port_pid)
    if [ -n "$pid" ]; then
        kill "$pid" 2>/dev/null && log "已停止 Server.py (pid=$pid)"
    fi
}

cmd_restart() {
    cmd_stop
    sleep 2
    cmd_start
}

cloud_status() {
    if cf_running; then
        log "cloudflared 容器 $CF_CONTAINER 运行中"
    else
        log "cloudflared 容器 $CF_CONTAINER 未运行"
    fi
}

cmd_status() {
    echo "== quietshield 状态 =="
    if session_exists; then
        echo "tmux 会话      : 存在（$(tmux list-windows -t "$SESSION" -F '#{window_name}' | paste -sd' ' -)）"
    else
        echo "tmux 会话      : 缺失"
    fi

    local pid code pcode
    pid=$(port_pid)
    echo "Server.py      : ${pid:-未运行}（端口 ${PORT}）"
    code=$(local_code)
    echo "本地 ${LOCAL_URL}  : ${code}"
    pcode=$(public_code)
    echo "公网 ${PUBLIC_URL} : ${pcode}"

    if cf_running; then
        echo "cloudflared    : $CF_CONTAINER 运行中"
    else
        echo "cloudflared    : $CF_CONTAINER 未运行"
    fi

    echo "-- 服务栈容器 --"
    docker ps -a --format '  {{.Names}}\t{{.Status}}' \
        --filter name=51pwn-platform --filter name=51pwn-nginx \
        --filter name=51pwn-cloudflared --filter name=e2e_chat \
        --filter name=ws-scrcpy-home --filter name=strategy-web 2>/dev/null
    echo "日志           : $LOG_FILE"
}

cmd_check() {
    local fail=0 code pcode
    code=$(local_code)
    pcode=$(public_code)
    is_ok_code "$code"  || { echo "FAIL 本地 ${LOCAL_URL} -> ${code}"; fail=1; }
    is_ok_code "$pcode" || { echo "FAIL 公网 ${PUBLIC_URL} -> ${pcode}"; fail=1; }
    cf_running          || { echo "FAIL 容器 ${CF_CONTAINER} 未运行"; fail=1; }
    [ "$fail" -eq 0 ] && echo "OK 本地=${code} 公网=${pcode}"
    return "$fail"
}

cmd_monitor() {
    log "监测启动（间隔 ${INTERVAL}s，启动宽限 ${GRACE}s），日志: $LOG_FILE"
    sleep "$GRACE"          # 宽限期内一律不判定，避免把「正在启动」当「已挂掉」

    local code pcode pid pfail=0
    while :; do
        code=$(local_code)

        # 单次失败不算数：再给两次机会（各隔 3 秒）。ffmpeg 裁剪、导出证据包时会短暂变慢，
        # 旧逻辑一拍不成就 kill，正在上传的噪声记录正好被切断 → 前端报「上传失败」。
        if ! is_ok_code "$code"; then
            local i=0
            while [ "$i" -lt 2 ]; do
                sleep 3
                code=$(local_code)
                is_ok_code "$code" && break
                i=$((i + 1))
            done
        fi

        if ! is_ok_code "$code"; then
            log "本地连续异常 code=${code}，重启 Server.py"
            pid=$(port_pid)
            [ -n "$pid" ] && kill "$pid" 2>/dev/null
            sleep 3
            session_exists || ensure_session
        fi

        pcode=$(public_code)
        if ! is_ok_code "$pcode"; then
            # 公网经 cloudflared，502/503 是常态抖动。旧版直接跑 startAllSs.sh，
            # 那玩意儿会把整套服务重启（Server.py code=143），代价远大于收益。
            pfail=$((pfail + 1))
            log "公网异常 code=${pcode}（连续 ${pfail} 次；只记录，不重启本地服务）"
            if [ "$pfail" -ge "$PUBLIC_HEAL_AFTER" ] && cf_running; then
                log "公网连续异常，重启 cloudflared 容器 ${CF_CONTAINER}（不动 Server.py）"
                docker restart "$CF_CONTAINER" >/dev/null 2>&1
                pfail=0
            fi
        else
            pfail=0
            log "ok local=${code} public=${pcode}"
        fi
        sleep "$INTERVAL"
    done
}

case "${1:-}" in
    start)            cmd_start ;;
    stop)             cmd_stop ;;
    restart)          cmd_restart ;;
    status)           cmd_status ;;
    check)            cmd_check ;;
    monitor)          cmd_monitor ;;
    supervise-server) supervise_server ;;
    supervise-stack)  supervise_stack ;;
    *)
        echo "用法: $0 {start|stop|restart|status|check|monitor}" >&2
        exit 2
        ;;
esac
