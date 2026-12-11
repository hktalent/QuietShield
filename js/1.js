(function(){
"use strict";

// 底噪上下限，防止漂移
const MIN_NOISE_FLOOR = 25;
const MAX_NOISE_FLOOR = 60;
const CAL = 96;   // 校准偏移：由 103 降至 93，使读数整体下移约 10dB，与手机声贝 app 接近
const DB_OFFSET = 94;

var wakeLockSentinel = null;
var $=function(id){return document.getElementById(id);};

// ================= 设备指纹（唯一标识，稳定跨刷新） =================
var deviceId = null;

function sha256Hex(str){
  if(window.crypto && crypto.subtle){
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(str))
      .then(function(buf){
        return Array.from(new Uint8Array(buf)).map(function(b){return b.toString(16).padStart(2,"0");}).join("");
      })
      .catch(function(){ return fallbackHash(str); });
  }
  return Promise.resolve(fallbackHash(str));
}
function fallbackHash(str){
  // 非 HTTPS / 无 subtle 时的兜底哈希（当前为 HTTPS，正常走 SHA-256）
  var h = 2166136261;
  for(var i=0;i<str.length;i++){ h ^= str.charCodeAt(i); h = (h*16777619) >>> 0; }
  return ("00000000"+h.toString(16)).slice(-8);
}
function collectFingerprintSignals(){
  var parts = [
    navigator.userAgent, navigator.language, navigator.platform,
    screen.width+"x"+screen.height, screen.colorDepth,
    navigator.hardwareConcurrency || "",
    new Date().getTimezoneOffset(),
    navigator.deviceMemory || ""
  ];
  try{ // Canvas 指纹
    var c=document.createElement("canvas"); c.width=220;c.height=60;
    var ctx=c.getContext("2d");
    ctx.textBaseline="top";
    ctx.font="14px Arial"; ctx.fillStyle="#f60"; ctx.fillRect(0,0,220,60);
    ctx.fillStyle="#069"; ctx.font="16px monospace"; ctx.fillText("QuietShield fp 12345",2,2);
    parts.push(c.toDataURL());
  }catch(e){}
  try{ // WebGL 渲染器指纹
    var gl=document.createElement("canvas").getContext("webgl");
    if(gl){
      var dbg=gl.getExtension("WEBGL_debug_renderer_info");
      if(dbg){
        parts.push(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL));
        parts.push(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL));
      }
    }
  }catch(e){}
  return parts.join("|");
}
function getDeviceFingerprint(){
  if(deviceId) return Promise.resolve(deviceId);
  var stored = null;
  try{ stored = localStorage.getItem("qs_device_id"); }catch(e){}
  if(stored){ deviceId=stored; return Promise.resolve(stored); }
  return sha256Hex(collectFingerprintSignals()).then(function(id){
    deviceId = id;
    try{ localStorage.setItem("qs_device_id", id); }catch(e){}
    return id;
  });
}

// ================= 合并流（一次 getUserMedia 同时拿音视频，避免冲突） =================
var combinedStream = null;
/* 媒体流是否还活着：iOS 在来电/系统中断后会把 tracks 静默变成 "ended"，
 * 此时页面照旧显示"监测中"，但麦克风早已没有数据 —— 事件自然全部漏记。
 * 必须显式检查 readyState，不能只看 combinedStream 是否存在。 */
function streamAlive(s){
  if(!s || !s.getTracks) return false;
  var ts = s.getTracks();
  if(!ts.length) return false;
  for(var i=0;i<ts.length;i++){ if(ts[i].readyState !== "live") return false; }
  return true;
}
/* 只取到麦克风（摄像头被占用/无权限）时置真：监测照常，视频录制跳过。
 * 旧实现把音视频放进同一个 getUserMedia，摄像头一失败整个 Promise reject →
 * 麦克风也拿不到 → 页面看着"监测中"其实一个样本都不采，表现就是"拍巴掌没反应"。 */
var audioOnlyMode = false;
function ensureStream(){
  if(combinedStream && streamAlive(combinedStream)) return Promise.resolve(combinedStream);
  if(combinedStream){                        // 轨道已结束：先彻底拆掉旧的分析链再重开
    try{ combinedStream.getTracks().forEach(function(t){ try{ t.stop(); }catch(e){} }); }catch(e){}
    combinedStream = null;
    resetAudioAnalysis();
    soundLive = false;
  }
  var audioC = { echoCancellation:false, noiseSuppression:false, autoGainControl:false };
  var wantVideo = !($("videoOpt") && !$("videoOpt").checked);
  var req = wantVideo
    ? navigator.mediaDevices.getUserMedia({
        video:{ facingMode:"user", width:{ideal:1280}, height:{ideal:720} }, audio: audioC })
    : navigator.mediaDevices.getUserMedia({ audio: audioC });
  return req.catch(function(err){
    if(!wantVideo) throw err;                // 用户本来就不要视频：直接报麦克风的错
    /* 音视频一起取流失败：绝大多数是摄像头不可用（被别的 App 占用 / 无权限 / 无设备）。
     * 关键是把麦克风单独再要一次——噪声取证不能因为录像失败就整体瘫痪。 */
    console.warn("[采集] 音视频一起取流失败，退回仅麦克风", err && (err.name+": "+err.message));
    return navigator.mediaDevices.getUserMedia({ audio: audioC }).then(function(s){
      audioOnlyMode = true;
      try{ toast("⚠️摄像头不可用（" + ((err && err.name) || "错误") + "），已改为仅麦克风采集，噪声监测照常"); }catch(e){}
      return s;
    });
  }).then(function(stream){
    combinedStream = stream;
    if(stream.getVideoTracks && stream.getVideoTracks().length) audioOnlyMode = false;
    initAudioAnalysis(stream);           // 同一路音频轨道 → 噪声分析
    var pv = $("preview");
    if(pv && "srcObject" in pv) pv.srcObject = stream;   // 同一路视频 → 预览
    $("dSound").className = "dot live";
    soundLive = true;
    return stream;
  });
}

// ================= 声压 / 噪声检测 =================
var audioCtx=null, analyser=null, micData=null;
var sampleSrc=null, sampleGain=null, sampleHp=null, sampleComp=null, sampleDest=null;
const SAMPLE_HP_FREQ = 120;   // 样本高通切除频点：滤掉低频"嗡嗡"背景（电源/电机低频），保留震楼器撞击瞬态
const SAMPLE_GAIN = 3;        // 样本录音放大增益（原始响度偏低，放大后直接播放可听）
var scopeBuf=[];

/* 区间峰值计：主线程的 100ms 轮询在 iOS 后台会被节流到秒级，而 analyser 每次只能
 * 看到最近 46ms（fftSize=2048）——100~300ms 的撞击脉冲会在两次轮询之间整段漏掉。
 * 这里把 RMS 峰值交给 AudioWorklet（音频线程）累计，主线程被节流也不会丢瞬态。 */
var fastPeakDb = 0;
var peakWorklet = null, peakWorkletSink = null, peakProc = null, peakMeterTried = false;

/* 5 分钟 dB 包络：定长环形缓冲（每 100ms 一点）。
 * 旧实现用数组 push + splice 丢弃头部，每 100ms 复制 3000 个对象，
 * 长时间监测下产生持续的 GC 压力；改为 Float32/Float64 定长环，零分配。 */
var ENV_CAP = 3000;                  // 5 分钟 / 100ms
var envT = new Float64Array(ENV_CAP); // 采样时间戳
var envDb = new Float32Array(ENV_CAP);// 对应 dB
var envHead = 0;                      // 下一个写入位置
var envLen = 0;                       // 有效点数（≤ENV_CAP）
function envPush(t, db){
  envT[envHead] = t; envDb[envHead] = db;
  envHead = (envHead + 1) % ENV_CAP;
  if(envLen < ENV_CAP) envLen++;
}
/* 逻辑下标（0 = 最旧）→ 环形物理下标 */
function envIdx(i){
  var k = envHead - envLen + i;
  return ((k % ENV_CAP) + ENV_CAP) % ENV_CAP;
}
var hoverX=-1;     // 波形图悬停 x（CSS像素），-1 表示未悬停
var soundLive=false;
var S={sound:0};
var DB={value:0};
var thr=60;
const MIN_RECORD_SEC = 0.2;
var logArr=[];
var running=false;

// 底噪自校准
var noiseFloorDb = 30;
// 本底自愈上爬状态：持续高于本底时缓慢抬高，避免本底被冻在低位（见 computeDb 内的说明）
var floorRiseTs = 0, floorRiseBase = 0;
// 持续噪声节流：连续被 MAX_SESSION_SEC 硬切后，一段时间内不再重复落样本（电平明显升高时才恢复）
var sustainedHoldUntilTs = 0, sustainedLevel = 0, maxCutStreak = 0;
var steadyCutSavedTs = 0;      // 上一条"稳态嗡声"被丢弃的时间
/* 重新待触发：一段噪声结束/被切掉后，必须等电平真正回到触发线以下（说明间歇到了），
 * 或者出现 +BURST_RISE_DB 的突起，才允许开下一条。否则同一片持续电平会被反复开记，
 * 产生一堆"起点在前、内容全是底噪"的长记录。 */
var needRearm = false;
var lastTrigLevel = 0, lastReleaseLevel = 0;   // 最近一次判定的触发线/结束线，供 qsState() 诊断
var noiseFloorSamples = 0;
var noiseFloorSum = 0;
var noiseFloorCalSec = 2;   // 背景噪声校准时长(秒)，启动时按小时设置：凌晨 1-6 点 10s、白天 2s
var calArr = [];                    // 校准期 dB 样本，用低分位数抗偶发噪声污染
var postSessionCooldownTs = 0;      // 事件结束时间戳，用于冷却期
const POST_SESSION_COOLDOWN_MS = 5000;  // 事件结束后 5 秒内不更新背景，防刚停的噪声拉高背景
var NOISE_FLOOR_ALPHA = 0.02;

function initAudioAnalysis(stream){
  if(audioCtx) return;
  audioCtx = new (window.AudioContext||window.webkitAudioContext)();
  var src = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.12;
  src.connect(analyser);
  micData = new Float32Array(analyser.fftSize);
  initPeakMeter(src);
  // 样本录音放大链：节点只建一次（避免分段重建反复创建节点导致累积/走样），
  // 放大样本响度，使直接播放也能听到（原始响度偏低）
  try{
    sampleSrc = audioCtx.createMediaStreamSource(stream);
    sampleHp = audioCtx.createBiquadFilter();
    sampleHp.type="highpass"; sampleHp.frequency.value=SAMPLE_HP_FREQ; sampleHp.Q.value=0.7;
    sampleGain = audioCtx.createGain(); sampleGain.gain.value = SAMPLE_GAIN;
    sampleComp = audioCtx.createDynamicsCompressor();
    // 压缩器改 limiter：只在响度到 -10dBFS 附近开始限幅防削波，不把低响度背景抬起来（避免样本播放时背景嘈杂）
    sampleComp.threshold.value=-10; sampleComp.knee.value=4; sampleComp.ratio.value=10;
    sampleComp.attack.value=0.003; sampleComp.release.value=0.25;
    sampleDest = audioCtx.createMediaStreamDestination();
    sampleSrc.connect(sampleGain); sampleGain.connect(sampleHp); sampleHp.connect(sampleComp); sampleComp.connect(sampleDest);
  }catch(e){ sampleDest = null; }
}

/* 与 computeDb 完全同一套标定公式，保证两条路径的 dB 可比 */
function rmsToDb(rms){
  return DB_OFFSET + 20*Math.log10(rms + 1e-6) + CAL - 94;
}

/* 音频线程峰值计：worklet 里按 block 求 RMS、累计区间最大值，每 ~32ms 回传一次；
 * 回传的是「这段时间里的最大 dB」，所以主线程哪怕被节流 5 秒，峰值也不会丢。
 * worklet 不可用时退回 ScriptProcessor（兼容老 Safari），再不行就只靠 100ms 轮询。 */
function initPeakMeter(src){
  if(!audioCtx || peakMeterTried) return;
  peakMeterTried = true;
  var sink = null;
  try{
    sink = audioCtx.createGain();
    sink.gain.value = 0;                 // 静音汇：只为让接进来的节点持续被音频线程拉取
    sink.connect(audioCtx.destination);
  }catch(e){ sink = null; }
  var wl = audioCtx.audioWorklet;
  if(wl && wl.addModule && window.AudioWorkletNode && window.Blob && window.URL && URL.createObjectURL){
    var code =
      'class QSPeakMeter extends AudioWorkletProcessor {' +
      ' constructor(){ super(); this.max=-Infinity; this.n=0; }' +
      ' process(inputs){' +
      '  var ch = inputs[0] && inputs[0][0];' +
      '  if(ch){ var s=0; for(var i=0;i<ch.length;i++){ s += ch[i]*ch[i]; }' +
      '   var db = ' + DB_OFFSET + ' + 20*Math.log10(Math.sqrt(s/ch.length)+1e-6) + ' + CAL + ' - 94;' +
      '   if(db > this.max) this.max = db; }' +
      '  if(++this.n >= 12){ this.port.postMessage(this.max); this.max = -Infinity; this.n = 0; }' +
      '  return true; }' +
      '}' +
      'registerProcessor("qs-peak-meter", QSPeakMeter);';
    var url = null;
    try{ url = URL.createObjectURL(new Blob([code], {type:"application/javascript"})); }catch(e){ url = null; }
    if(url){
      wl.addModule(url).then(function(){
        try{
          var node = new AudioWorkletNode(audioCtx, "qs-peak-meter");
          node.port.onmessage = function(ev){
            var v = ev && ev.data;
            if(typeof v === "number" && isFinite(v) && v > fastPeakDb) fastPeakDb = v;
          };
          src.connect(node);
          if(sink) node.connect(sink);
          peakWorklet = node; peakWorkletSink = sink;
        }catch(err){ startScriptProcessorMeter(src, sink); }
      }).catch(function(){ startScriptProcessorMeter(src, sink); });
      return;
    }
  }
  startScriptProcessorMeter(src, sink);
}

function startScriptProcessorMeter(src, sink){
  try{
    if(!audioCtx || !audioCtx.createScriptProcessor) return;
    var proc = audioCtx.createScriptProcessor(1024, 1, 1);
    proc.onaudioprocess = function(e){
      var d = e.inputBuffer.getChannelData(0), s = 0;
      for(var i=0;i<d.length;i++) s += d[i]*d[i];
      var v = rmsToDb(Math.sqrt(s/d.length));
      if(v > fastPeakDb) fastPeakDb = v;
    };
    src.connect(proc);
    if(sink) proc.connect(sink);
    peakProc = proc;
  }catch(err){ console.warn("峰值计启动失败，瞬态捕获退回轮询采样", err); }
}

function computeDb(){
  if(!analyser) return;
  analyser.getFloatTimeDomainData(micData);
  var sum=0; for(var i=0;i<micData.length;i++) sum += micData[i];
  var dc = sum / micData.length;
  var sumSq=0; for(var j=0;j<micData.length;j++){ var v=micData[j]-dc; sumSq += v*v; }
  var rms = Math.sqrt(sumSq / micData.length);
  var db = rmsToDb(rms);
  if(!isFinite(db) || db < 20) db = 20;
  if(db > 120) db = 120;
  // 取「本拍瞬时」与「上一拍以来音频线程累计峰值」中的大者做检测值：
  // 主线程被节流时，脉冲只可能出现在累计峰值里，瞬时值会整段漏掉。
  var _pend = fastPeakDb; fastPeakDb = 0;
  if(!isFinite(_pend) || _pend < 20) _pend = 20;
  if(_pend > 120) _pend = 120;
  var detectDb = _pend > db ? _pend : db;
  DB.value = db;
  DB.detect = detectDb;
  // 采集链是否真的在收声音：任何一个通道超过 25dB 就算"听得到"（房间底噪远高于 20dB 的静音值）
  if(detectDb > 25 || db > 25) _lastAudibleTs = Date.now();
  S.sound = Math.max(0, Math.min(1,(db-20)/70));

  scopeBuf = [];
  var step = Math.max(1, Math.floor(micData.length/320));
  for(var k=0;k<micData.length;k+=step) scopeBuf.push(micData[k]-dc);
  if(scopeBuf.length>400) scopeBuf = scopeBuf.slice(-400);

  // 5分钟 dB 包络：用检测值（含区间峰值），节流期间漏掉的尖峰也能画出来
  envPush(Date.now(), DB.detect);

  if(noiseFloorSamples < noiseFloorCalSec*10){
    if(!overSession.active){
      calArr.push(db); noiseFloorSamples++;
      if(noiseFloorSamples === noiseFloorCalSec*10){
        // 背景代表值：凌晨安静→用中位数(抗偶发噪声)；白天→用平均值(常态噪声，避免平时噪声贴近触发线导致不回落)
        var _ca = calArr.slice().sort(function(a,b){return a-b;});
        var _hc2 = new Date().getHours(), _early2 = (_hc2 >= 1 && _hc2 < 6);
        var _bv;
        if(_early2){ _bv = _ca[Math.floor(_ca.length/2)]; }
        else { var _sum2=0; for(var _m2=0;_m2<_ca.length;_m2++) _sum2 += _ca[_m2]; _bv = _sum2/_ca.length; }
        noiseFloorDb = Math.max(MIN_NOISE_FLOOR, Math.min(MAX_NOISE_FLOOR, _bv));
      }
    }
  } else if(db < noiseFloorDb + 3){
    // 回到本底附近：按常规 EMA 跟踪（会话进行中不更新，避免把事件本身当成背景）
    if(!overSession.active && Date.now()-postSessionCooldownTs > POST_SESSION_COOLDOWN_MS){
      noiseFloorDb = noiseFloorDb*(1-NOISE_FLOOR_ALPHA) + db*NOISE_FLOOR_ALPHA;
      noiseFloorDb = Math.max(MIN_NOISE_FLOOR, Math.min(MAX_NOISE_FLOOR, noiseFloorDb));
    }
    floorRiseTs = 0; floorRiseBase = 0;
  } else {
    /* 持续高于本底（房间一直有冰箱/风机/低频嗡声）：旧代码只在"安静且不在会话中"才更新本底，
     * 于是本底被冻在低位 → 触发线永远够不着 → 一段刚被 MAX_SESSION_SEC 切掉就立刻重新触发，
     * 变成每 60 秒一条（2026-11-20 03:16 起每分钟一条的根因）。
     * 这里允许本底在「持续超线 FLOOR_RISE_HOLD_MS」之后缓慢上爬，每轮最多抬 FLOOR_RISE_MAX_DB，
     * 且永远不超过当前电平 -3dB，避免把真实噪声事件本身算成背景。 */
    var _fnow = Date.now();
    if(!floorRiseTs){ floorRiseTs = _fnow; floorRiseBase = noiseFloorDb; }
    else if(_fnow - floorRiseTs >= FLOOR_RISE_HOLD_MS){
      var _fcap = Math.min(floorRiseBase + FLOOR_RISE_MAX_DB, db - 3, MAX_NOISE_FLOOR);
      if(_fcap > noiseFloorDb){
        var _fnew = noiseFloorDb*(1-FLOOR_RISE_ALPHA) + db*FLOOR_RISE_ALPHA;
        noiseFloorDb = Math.min(_fcap, Math.max(noiseFloorDb, _fnew));
      }
    }
  }
}

/* ===== 超标会话状态机（仅噪声，已去除磁/振快照） ===== */
var overSession = { active:false, startTs:0, peakDb:0, minDb:0, avgDb:0, baseDb:0, burstTs:0 };
/* 关键修复：这里绝不能清 sustainedHoldUntilTs / sustainedLevel / maxCutStreak。
 * 旧实现在这里把它们一起清零，而「60 秒硬切」的节流保护恰好是在 closeAndSaveSession()
 * 之前设置的 → 下一拍就被抹掉，稳态嗡声于是被无休止地切成每分钟一条
 * （2026-12-07 MacBook 实测：11:16~11:23 连出 8 条 dur≈60.9s，录音全是底噪）。 */
function resetOverSession(){ overSession.active=false; overSession.startTs=0; overSession.peakDb=0; overSession.minDb=0; overSession.avgDb=0; overSession.baseDb=0; overSession.burstTs=0; if(typeof lastTrigTs !== "undefined") lastTrigTs=0;
  floorRiseTs=0; floorRiseBase=0; }
/* 只在使用者主动重开监测 / 清空日志时解除持续噪声节流 */
function resetSustainGuard(){ sustainedHoldUntilTs=0; sustainedLevel=0; maxCutStreak=0; steadyCutSavedTs=0; needRearm=false; }

function formatFullTime(ts){
  var d=new Date(ts), p=function(n){return ("0"+n).slice(-2);};
  return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes())+":"+p(d.getSeconds());
}
// 文件名时间格式：YYYYMMDD_HHMMSS（年月日时分秒）
function formatToFile(ms){
  var d=new Date(ms), p=function(n){return ("0"+n).slice(-2);};
  return ""+d.getFullYear()+p(d.getMonth()+1)+p(d.getDate())+"_"+p(d.getHours())+p(d.getMinutes())+p(d.getSeconds());
}
// 读取界面标签（如"客厅"），清洗为文件安全字符（保留中文/字母/数字/下划线/连字符）；并自动记忆到本地，下次打开免重输
function getTag(){
  var v = ($("tagInput") && $("tagInput").value.trim()) || "未命名";
  v = v.replace(/[^\w\u4e00-\u9fff\-]/g, "_").slice(0,24);
  v = v || "未命名";
  if(deviceId) try{ localStorage.setItem("qs_video_tag_"+deviceId, v); }catch(e){}
  return v;
}

/* ---------- 存储 ----------
 * 音频不再存浏览器 IndexedDB / base64（长时间采集会导致 IndexedDB 开销过大，浏览器卡顿、卡死）。
 * 录音直接上传服务器落盘到 logs/audio/，本地 logArr 只保留服务端返回的音频 URL（小字符串），
 * 回放时由 <audio> / player.js 直接 fetch 服务器音频文件，浏览器内存不再被 base64 占满。 */

/* 旧实现按 dataURL 长度判定样本是否有效；现在样本以 Blob 传递，判定写在 saveNoiseRecord 里。 */

/* ---------- 漏记计数 ----------
 * 用来回答"到底探测到多少、存下来多少、丢在哪一环"。旧实现所有丢弃分支都是静默 return，
 * 从页面和日志上都看不出有事件被吞掉，这正是这次"大量错漏"没被及时发现的原因。
 * 计数持久化在 localStorage，可随时在控制台执行 qsDropStats() 查看。 */
var qsDrop = {short:0, lowPeak:0, noAudio:0, upErr:0, ringStall:0};
try{
  var _ds = JSON.parse(localStorage.getItem("qs_drop_stats")||"{}");
  if(_ds && typeof _ds === "object"){
    for(var _dk in qsDrop) if(typeof _ds[_dk] === "number") qsDrop[_dk] = _ds[_dk];
  }
}catch(e){}
function dropCount(k){
  qsDrop[k] = (qsDrop[k]||0) + 1;
  try{ localStorage.setItem("qs_drop_stats", JSON.stringify(qsDrop)); }catch(e){}
  console.warn("[漏记] "+k+" 累计 "+qsDrop[k]);
}
function dropSnapshot(){
  var o = {};
  for(var k in qsDrop) o[k] = qsDrop[k];
  return o;
}
window.qsDropStats = function(){ return dropSnapshot(); };
/* 现场诊断出口：dB / 本底 / 触发线 / 会话状态 / 是否在等间歇。排查"60 秒背景噪声"这类问题用。 */
window.qsState = function(){
  return {
    db: +(+DB.value).toFixed(1), floor: +(noiseFloorDb||0).toFixed(1), trig: +(+lastTrigLevel).toFixed(1), release: +(+lastReleaseLevel).toFixed(1),
    active: !!(overSession && overSession.active),
    start: overSession ? overSession.startTs : 0,
    peak: overSession ? +(+overSession.peakDb).toFixed(1) : 0,
    min: overSession ? +(+overSession.minDb).toFixed(1) : 0,
    burst: overSession ? overSession.burstTs : 0,
    rearm: needRearm, drop: dropSnapshot(), holdUntil: sustainedHoldUntilTs
  };
};
window.qsDropReset = function(){ for(var k in qsDrop) qsDrop[k]=0; try{ localStorage.removeItem("qs_drop_stats"); }catch(e){} return qsDrop; };

/* ===== 采集自检（页面上直接可看，不用开控制台）=====
 * 目的：拍一下巴掌就能判断"是没识别、还是识别了但被丢弃/被压制"。
 * 一行显示：监测状态 · 现在/峰值 dB · 背景 · 触发线 · 结束线 · 压制剩余 · 采集链 · 漏记计数
 */
var _lastAudibleTs = 0;          // 最近一次听到"有声音"的时刻（判采集链是否静音卡死）
var _silentSinceTs = 0;
function captureHealth(){
  var ctxState = audioCtx ? audioCtx.state : "无";
  var trk = "", alive = false;
  try{
    if(combinedStream && combinedStream.getAudioTracks){
      var at = combinedStream.getAudioTracks()[0];
      if(at){ trk = at.readyState; alive = at.readyState === "live"; }
    }
  }catch(e){}
  return { ctx: ctxState, track: trk || "无", alive: alive,
           audibleAgoSec: _lastAudibleTs ? Math.round((Date.now()-_lastAudibleTs)/1000) : -1 };
}
function renderDiag(){
  var el = document.getElementById("qsDiag");
  if(!el) return;
  var s = window.qsState();
  var h = captureHealth();
  var holdLeft = s.holdUntil && s.holdUntil > Date.now() ? Math.ceil((s.holdUntil - Date.now())/1000) : 0;
  var bad = running && (!h.alive || h.ctx !== "running" || (s.db <= 22 && holdLeft === 0 && h.audibleAgoSec > 30));
  var parts = [];
  parts.push(running ? "监测中" : "未监测");
  parts.push("现在 " + s.db.toFixed(0) + "dB");
  if(DB.detect != null) parts.push("峰 " + (+DB.detect).toFixed(0) + "dB");
  parts.push("背景 " + s.floor.toFixed(0));
  parts.push("触发 " + s.trig.toFixed(0));
  parts.push("结束 " + s.release.toFixed(0));
  if(holdLeft) parts.push("压制剩 " + holdLeft + "s");
  if(needRearm) parts.push("等间歇");
  parts.push("采集 " + (h.alive ? (h.ctx === "running" ? "正常" : h.ctx) : "已断开"));
  parts.push("漏记 短" + s.drop.short + "/低" + s.drop.lowPeak + "/无" + s.drop.noAudio + "/传" + s.drop.upErr);
  el.textContent = parts.join(" · ");
  el.className = "diag" + (bad ? " diag-bad" : "");
}
setInterval(renderDiag, 1000);
window.qsHealth = captureHealth;   // 控制台/自动化可直接查采集链状态

function loadLog(){
  try{ var r=JSON.parse(localStorage.getItem("sm_log")||"[]"); if(Array.isArray(r)) logArr=r; }catch(e){ logArr=[]; }
  // 迁移旧数据：旧记录可能内嵌 base64（audioData）/波形图（waveImg），占满 localStorage；
  // 现已不存浏览器，直接剥离大字段，并给缺失 audio 的旧记录补空串（稍后从服务端回填 URL）
  var dirty=false;
  for(var i=0;i<logArr.length;i++){
    var rec=logArr[i];
    if(!rec) continue;
    if(rec.audioData!==undefined){ delete rec.audioData; dirty=true; }
    if(rec.waveImg!==undefined){ delete rec.waveImg; dirty=true; }
    if(typeof rec.audio !== "string"){ rec.audio = ""; dirty=true; }
  }
  if(dirty) saveLog();
  renderLog();
  resolveAudioUrls();   // 从服务端按日期回填旧记录缺失的音频 URL
}
function saveLog(){
  try{ localStorage.setItem("sm_log", JSON.stringify(logArr)); }catch(e){ toast("⚠️本地存储已满"); }
}
loadLog();

/* ---------- 请求基址：内网可达就直连内网，避免每次 POST 都绕公网 ---------- */
var apiBase="";
function apiUrl(p){ return (apiBase||"")+p; }
var _netInfo=null,_netInfoWait=[],_netInfoStarted=false;
function startNetInfo(){
  if(_netInfoStarted) return;
  _netInfoStarted=true;
  fetch("/api/netinfo",{cache:"no-store"}).then(function(r){ return r.json(); }).then(function(d){
    _netInfo=d||{};
    probeLan(_netInfo);
    flushNetInfo();
  }).catch(function(){ _netInfo={}; flushNetInfo(); });
}
function withNetInfo(cb){
  if(_netInfo){ try{ cb(_netInfo); }catch(e){} return; }
  _netInfoWait.push(cb); startNetInfo();
}
function flushNetInfo(){
  var l=_netInfoWait; _netInfoWait=[];
  for(var i=0;i<l.length;i++){ try{ l[i](_netInfo); }catch(e){} }
}
/* 逐个探测服务端自报的内网地址：能连上（且证书受信）才切换，否则保持公网同源 */
function probeLan(d){
  if(!d||!d.ok||!d.lan||!d.lan.length) return;
  // 兜底端口 8808 与服务端实际监听端口一致（Server.py: ADDR=('0.0.0.0', 8808)）
  var port=d.port||parseInt(location.port||"8808",10);
  var cands=[];
  for(var i=0;i<d.lan.length;i++){ if(d.lan[i]!==location.hostname) cands.push(d.lan[i]); }
  (function next(i){
    if(i>=cands.length) return;
    var base="https://"+cands[i]+":"+port;
    var ctrl=window.AbortController?new AbortController():null;
    var tm=ctrl?setTimeout(function(){ ctrl.abort(); },1500):0;
    fetch(base+"/api/netinfo",{cache:"no-store",signal:ctrl?ctrl.signal:undefined})
      .then(function(r){ return r.json(); })
      .then(function(j){
        if(tm) clearTimeout(tm);
        if(j&&j.ok){ apiBase=base; console.info("API 走内网直连:",apiBase); }
        else next(i+1);
      })
      .catch(function(){ if(tm) clearTimeout(tm); next(i+1); });
  })(0);
}

// 后台噪声日志推送（含设备ID，无磁/振）；成功时返回服务端落盘后的音频 URL（如 /audio/xxx.webm），失败返回空串
const LOG_API_URL = "/api/log";
/* 底层单次上报（含可选重试），返回 {url, err, fatal}。
 * 服务端 records.ts 是主键且 INSERT OR REPLACE，同一条重发不会产生重复记录；
 * 同 ts 重传命中已落盘的样本文件时直接复用，不会生成 _2.webm 孤儿。 */
/* 元数据 → URL 安全的 base64（只放小字段，音频走 body 裸字节） */
function b64urlJson(obj){
  try{
    var s = JSON.stringify(obj);
    var bytes = new TextEncoder().encode(s);
    var bin = "";
    for(var i=0;i<bytes.length;i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
  }catch(e){ return ""; }
}
async function pushLogRecord(record, opts){
  opts = opts || {};
  record.deviceId = record.deviceId || (deviceId || "unknown");
  /* 有样本就二进制直传：body = webm 裸字节，元数据塞进 X-QS-Meta 头，省掉 base64 的 +33% 体积。
   * 没样本时仍走 JSON（本来就只有几百字节）。 */
  var blob = record.audioBlob && record.audioBlob.size ? record.audioBlob : null;
  var meta = {}, k;
  for(k in record){ if(k !== "audioBlob") meta[k] = record[k]; }
  var url = apiUrl(LOG_API_URL), init;
  if(blob){
    var q = b64urlJson(meta);
    if(q){
      /* 元数据走请求头：URL 会进服务端访问日志/代理日志，地址与经纬度不该留在那儿 */
      init = { method:"POST",
               headers:{"Content-Type": blob.type || "audio/webm", "X-QS-Meta": q},
               body: blob };
    }
  }
  if(!init){
    delete meta.audioBlob;
    init = { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(meta) };
  }
  var delays = [2000, 6000, 15000];
  var maxAttempts = Math.max(1, opts.attempts || 3);
  var lastErr = "", fatal = false;
  for(var attempt = 0; attempt < maxAttempts; attempt++){
    try{
      var ctrl = window.AbortController ? new AbortController() : null;
      var tm = ctrl ? setTimeout(function(){ try{ ctrl.abort(); }catch(e){} }, 60000) : null;
      var resp = await fetch(url,{
        method: init.method, headers: init.headers, body: init.body,
        signal: ctrl ? ctrl.signal : undefined
      });
      if(tm) clearTimeout(tm);
      if(!resp.ok){
        var e2 = new Error("HTTP status: "+resp.status);
        /* 4xx（除 408/429）是确定性错误：重发也不会变好，标永久失败，别在队列里空转 */
        if(resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) e2.permanent = true;
        throw e2;
      }
      var data = await resp.json().catch(function(){ return {}; });
      if(data && data.ok){
        /* 记录已入库但没有样本（解码失败/超限）：重发还是同样结果，标 fatal 别在队列里无限重试 */
        if(data.audioErr){ console.warn("服务端未保存样本（记录已入库）:", data.audioErr); return { url: "", err: data.audioErr, fatal: true }; }
        return { url: data.audio || "", err: "", fatal: false };
      }
      throw new Error("服务端拒绝: " + ((data && data.err) || "unknown"));
    }catch(err){
      lastErr = (err && err.message) || String(err);
      if(err && err.permanent){
        fatal = true;
        console.warn("推送日志被服务端拒绝，不再重试:", lastErr);
        break;
      }
      console.warn("推送日志失败（第"+(attempt+1)+"/"+maxAttempts+"次）", lastErr);
      if(attempt < maxAttempts - 1) await new Promise(function(r){ setTimeout(r, delays[Math.min(attempt, delays.length-1)]); });
    }
  }
  window.qsLastUploadErr = lastErr;
  return { url: "", err: lastErr, fatal: fatal };
}
async function pushLogToServer(record, opts){
  var r = await pushLogRecord(record, opts);
  return r.url;
}

/* ---- 待上传队列：IndexedDB 持久化，「先缓存、后台续传」----
 * 服务端重启、公网 502、断网、笔记本合盖休眠都会让一次上报失败。旧实现只在内存里排队，
 * 一刷新页面（或 PWA 被系统回收）样本就彻底丢了。现在：
 *   1) 上报失败 → 整条记录（含音频 base64）写进 IndexedDB，刷新/关页/断网都不丢；
 *   2) 后台按 5s→10s→20s→45s→90s→3min→5min 退避持续重试，服务器恢复即补传，
 *      不设次数上限；断网时静默等待，网络恢复立刻开跑；
 *   3) 成功回填播放地址；只有服务端 4xx 确定性拒绝才标「上传失败」并移出队列。
 * 不设条数/体积上限：能缓存多少存多少，只受浏览器为该源分配的配额约束；
 * 写盘失败（配额耗尽）时保留内存队列，并把该条标为「上传失败」提示用户。 */
var OUTBOX_DB = "qs_outbox_v1", OUTBOX_STORE = "pending";
var OUTBOX_BACKOFF = [5000, 10000, 20000, 45000, 90000, 180000, 300000];
var outboxMem = {};          // ts -> {ts, payload, tries, nextAt, createdAt, bytes}
var outboxDb = null, outboxOpenP = null, outboxTimer = null, outboxRunning = false;

function outboxOpen(){
  if(outboxOpenP) return outboxOpenP;
  outboxOpenP = new Promise(function(resolve){
    if(!window.indexedDB) return resolve(null);
    var req;
    try{ req = indexedDB.open(OUTBOX_DB, 1); }catch(e){ return resolve(null); }
    req.onupgradeneeded = function(){
      var db = req.result;
      if(!db.objectStoreNames.contains(OUTBOX_STORE)) db.createObjectStore(OUTBOX_STORE, { keyPath: "ts" });
    };
    req.onsuccess = function(){ outboxDb = req.result; resolve(outboxDb); };
    req.onerror = function(){ console.warn("IndexedDB 打不开，退回内存队列（刷新即丢）", req.error); resolve(null); };
  });
  return outboxOpenP;
}
function outboxTx(mode, fn){
  return outboxOpen().then(function(db){
    if(!db) return null;
    return new Promise(function(resolve){
      var tx, st, r;
      try{ tx = db.transaction(OUTBOX_STORE, mode); st = tx.objectStore(OUTBOX_STORE); }catch(e){ return resolve(null); }
      try{ r = fn(st); }catch(e){ return resolve(null); }
      tx.oncomplete = function(){ resolve(r); };
      tx.onerror = function(){ resolve(null); };
      tx.onabort = function(){ resolve(null); };
    });
  });
}
function outboxPut(it){ return outboxTx("readwrite", function(st){ return st.put(it); }); }
function outboxDel(ts){ return outboxTx("readwrite", function(st){ return st.delete(String(ts)); }); }
function outboxAll(){
  return outboxTx("readonly", function(st){ return st.getAll(); }).then(function(r){
    return (r && r.result) ? r.result : [];
  });
}
function outboxCount(){ var n = 0; for(var k in outboxMem) n++; return n; }
function outboxBytesTotal(){ var n = 0; for(var k in outboxMem) n += (outboxMem[k].bytes || 0); return n; }
function outboxDelay(tries){ return OUTBOX_BACKOFF[Math.min(Math.max(0, tries|0), OUTBOX_BACKOFF.length - 1)]; }

function findRecByTs(ts){
  ts = String(ts);
  for(var i=0;i<logArr.length;i++){ if(logArr[i] && String(logArr[i].timeTs) === ts) return logArr[i]; }
  return null;
}
function recFromPayload(p, url){
  return {
    timeText: p.timeText, timeTs: p.timeTs, durationSec: p.durationSec, peakDb: p.peakDb, tag: p.tag,
    lat: p.lat, lon: p.lon, address: p.address || "", audio: url || "",
    _noAudio: false, _pending: !url, _uploadErr: false
  };
}
function updateOutboxBadge(){
  var el = $("outboxBadge");
  if(!el) return;
  var n = outboxCount();
  if(!n){ el.style.display = "none"; el.textContent = ""; return; }
  el.style.display = "";
  el.textContent = "待上传 " + n + " 条（已缓存，恢复后自动补传）";
}
/* 进队列 = 「已缓存，稍后自动上传」，不是「上传失败」——不打断用户当下使用 */
function scheduleReupload(rec, payload){
  if(!payload || payload.timeTs == null) return;
  var ts = String(payload.timeTs);
  if(outboxMem[ts]) return;
  var it = { ts: ts, payload: payload, tries: 0, nextAt: Date.now() + 5000,
             createdAt: Date.now(),
             bytes: (payload.audioBlob && payload.audioBlob.size) || 0 };
  outboxMem[ts] = it;
  if(rec){ rec._pending = true; rec._uploadErr = false; }
  saveLog(); if(rec) updateLogRowAudio(rec);
  updateOutboxBadge();
  armOutbox(3000);
  /* 不设上限，改为让浏览器配额说话：写不进去（配额满/无痕模式）才降级。
   * 内存里那份仍会继续重试，只是刷新页面后会丢。 */
  outboxPut(it).then(function(ok){
    if(ok === null && outboxDb){
      delete outboxMem[ts];
      if(rec){ rec._pending = false; rec._uploadErr = true; saveLog(); updateLogRowAudio(rec); }
      updateOutboxBadge();
      console.warn("待上传队列写入失败（存储配额不足？），本条无法持久缓存 ts=", ts);
      toast("⚠️浏览器存储已满，这条录音无法缓存，请尽快恢复服务端或清理站点数据");
    }
  });
}
function outboxDrop(ts, markFail){
  ts = String(ts);
  delete outboxMem[ts];
  outboxDel(ts);
  var rec = findRecByTs(ts);
  if(rec){
    rec._pending = false;
    if(markFail) rec._uploadErr = true;
    saveLog(); updateLogRowAudio(rec);
  }
  updateOutboxBadge();
}
function armOutbox(ms){
  if(outboxTimer) clearTimeout(outboxTimer);
  outboxTimer = setTimeout(function(){ outboxTimer = null; flushOutbox(); }, Math.max(800, ms|0));
}
/* 补传一轮：逐条单次尝试（不在队列里套 23 秒的同步重试），失败的排下一次 */
async function flushOutbox(force){
  if(outboxRunning) return;
  var keys = Object.keys(outboxMem);
  if(!keys.length){ updateOutboxBadge(); return; }
  if(navigator && navigator.onLine === false){ armOutbox(15000); return; }
  outboxRunning = true;
  try{
    var now = Date.now();
    for(var i=0;i<keys.length;i++){
      var it = outboxMem[keys[i]];
      if(!it) continue;
      if(!force && it.nextAt > now) continue;
      it.tries++;
      var r = await pushLogRecord(it.payload, { attempts: 1 });
      if(r.url){
        var rec = findRecByTs(it.ts);
        if(!rec){
          rec = recFromPayload(it.payload, r.url);
          logArr.unshift(rec);
          if(logArr.length > 300) logArr.length = 300;
          prependLogRow(rec);
        }
        rec.audio = r.url; rec._pending = false; rec._uploadErr = false; rec._noAudio = false;
        delete outboxMem[it.ts];
        outboxDel(it.ts);
        saveLog(); updateLogRowAudio(rec);
        console.info("缓存记录补传成功 ts=" + it.ts + " -> " + r.url);
      }else if(r.fatal){
        console.warn("缓存记录被服务端拒绝，移出队列 ts=" + it.ts + " : " + r.err);
        outboxDrop(it.ts, true);
      }else{
        it.nextAt = Date.now() + outboxDelay(it.tries);
        outboxPut(it);
      }
      updateOutboxBadge();
      if(navigator && navigator.onLine === false) break;
    }
  }finally{
    outboxRunning = false;
  }
  /* 排下一拍：最近一条到期的时刻；无待办则停表 */
  var next = Infinity;
  for(var k in outboxMem){ if(outboxMem[k].nextAt < next) next = outboxMem[k].nextAt; }
  if(next === Infinity){ updateOutboxBadge(); return; }
  armOutbox(Math.min(300000, Math.max(1500, next - Date.now())));
}

function initOutbox(){
  var badge = $("outboxBadge");
  if(badge) badge.addEventListener("click", function(){
    if(!outboxCount()) return;
    toast("正在重试上传…");
    flushOutbox(true);
  });
  outboxAll().then(function(items){
    var n = 0;
    for(var i=0;i<items.length;i++){
      var it = items[i];
      if(it && it.ts != null){ outboxMem[it.ts] = it; n++; }
    }
    /* 对齐 UI：队列里的标「待上传」；不在队列的（上次已完成或已淘汰）清掉残留标记 */
    var changed = false;
    for(var j=0;j<logArr.length;j++){
      var rec = logArr[j];
      if(!rec || rec.timeTs == null) continue;
      var ts = String(rec.timeTs);
      if(outboxMem[ts]){
        if(!rec.audio){ rec._pending = true; rec._uploadErr = false; changed = true; }
      }else if(rec._pending){
        rec._pending = false;
        if(!rec.audio) rec._uploadErr = true;
        changed = true;
      }
    }
    if(changed){ saveLog(); renderLog(); }
    updateOutboxBadge();
    if(n){ console.info("检测到 " + n + " 条待上传记录（含音频），开始后台补传"); armOutbox(1200); }
  });
  window.addEventListener("online", function(){
    if(outboxCount()){ console.info("网络恢复，立即补传 " + outboxCount() + " 条"); armOutbox(600); }
  });
  document.addEventListener("visibilitychange", function(){
    if(document.visibilityState === "visible" && outboxCount()) armOutbox(600);
  });
  /* 兜底心跳：后台标签页的定时器可能被浏览器冻结，回前台/每分钟对齐一次 */
  setInterval(function(){
    if(outboxCount() && !outboxTimer) armOutbox(1000);
  }, 60000);
}
initOutbox();
window.qsOutbox = function(){
  var out = [];
  for(var k in outboxMem) out.push({ ts: k, tries: outboxMem[k].tries, bytes: outboxMem[k].bytes,
                                     nextInMs: outboxMem[k].nextAt - Date.now(), tag: outboxMem[k].payload && outboxMem[k].payload.tag });
  return { count: out.length, bytes: outboxBytesTotal(), items: out };
};

// 为本地 logArr 中缺失音频 URL 的记录，按日期从服务端回填（最多最近 14 天）。
// 服务端 DB 的 ts 存的是 str(timeTs)，这里用 String(rec.timeTs) 对齐匹配。
function resolveAudioUrls(){
  if(!logArr.length) return;
  var byDate = {};
  for(var i=0;i<logArr.length;i++){
    var rec=logArr[i];
    if(rec && typeof rec.audio === "string" && rec.audio) continue;   // 已有 URL，跳过
    var ts = rec && rec.timeTs;
    if(ts==null) continue;
    var d = new Date(ts);
    if(isNaN(d.getTime())) continue;
    var p=function(n){return ("0"+n).slice(-2);};
    var key = d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate());
    (byDate[key] = byDate[key] || []).push(ts);
  }
  var dates = Object.keys(byDate);
  if(!dates.length) return;
  var cutoff = Date.now() - 14*24*3600*1000;   // 只回填最近 14 天，避免启动时拉取过多历史
  dates = dates.filter(function(k){ return new Date(k).getTime() >= cutoff; });
  (function next(idx){
    if(idx >= dates.length) return;
    fetchLogAudioMap(dates[idx]).then(function(map){
      var dirty=false;
      for(var j=0;j<logArr.length;j++){
        var r=logArr[j];
        if(!r || (typeof r.audio === "string" && r.audio)) continue;
        var au = map[String(r.timeTs)];
        if(au){ r.audio = au; r._uploadErr=false; r._pending=false; dirty=true; }
      }
      if(dirty){ saveLog(); renderLog(); }
      next(idx+1);
    }).catch(function(){ next(idx+1); });
  })(0);
}

// 拉取某天全部记录（size=200 分页），构建 {ts: audio} 映射（只含已有 audio 的行）
function fetchLogAudioMap(date){
  return new Promise(function(resolve){
    var map={};
    (function page(p){
      fetch(apiUrl("/api/log/list?date="+encodeURIComponent(date)+"&page="+p+"&size=200"), {cache:"no-store"})
        .then(function(resp){ return resp.ok ? resp.json() : {rows:[]}; })
        .then(function(data){
          var rows = (data && data.rows) || [];
          for(var i=0;i<rows.length;i++){
            var row=rows[i];
            if(row && row.ts && row.audio) map[String(row.ts)] = row.audio;
          }
          var total = (data && data.total) || 0;
          var pageSize = (data && data.size) || 200;
          if(rows.length && (p+1)*pageSize < total){ page(p+1); }
          else { resolve(map); }
        })
        .catch(function(){ resolve(map); });
    })(0);
  });
}

/* ===== 噪声样本：环形常驻录音（每段带头可播） =====
 * 事故背景：旧实现「事件期间永不重建录音段」，只要噪声持续不落（震楼器整夜运转），
 * ringSeg 就会无限增长——实测出现过单条 120 秒记录对应 62MB webm（相当于把整晚的音频
 * 全拼进一个 blob）。随后 FileReader 读 62MB 做 base64、再 POST 上兆的 JSON，
 * Safari 主线程被堵死，浏览器卡死。现改为三重护栏：
 *   1) 单段硬上限 RING_MAX_MS（触发前 ≤10s + 事件 ≤60s + 余量），超限立即切段；
 *   2) 单段字节上限 RING_MAX_BYTES，超限丢新片（宁可少一段尾巴，也不拖死浏览器）；
 *   3) 空闲时每 RING_RESTART_MS 重建一次录音器（旧实现 2s 建一个实例，
 *      1 小时 1800 个 MediaRecorder，Safari 不会及时回收 → 内存持续上涨）。 */
var audioClipRecorder = null;
var ringSeg = [];              // 当前录音段的片数组（每项 {db, blob, ms}），从段头拼 → 可播
var ringBytes = 0;             // 当前段累计字节
var ringT0 = 0;                // 当前段开录时间戳
var ringTimer = null;
const RING_SLICE_MS = 1000;    // 分片/采样间隔（1 秒一片）
const RING_RESTART_MS = 10000; // 空闲时每 10 秒重建一段：触发前最多约 10 秒（比原来 2 秒更有上下文，实例数降 5 倍）
const RING_MAX_MS = 90000;     // 单段最长 90 秒，超过立即切段，杜绝无界增长
const RING_MAX_BYTES = 8*1024*1024;  // 单段字节硬上限（正常 90 秒 opus 约 1MB，远达不到）
/* 样本截取窗口：事件前后各留 1 秒上下文。
 * 环形缓冲本来会在触发前攒 ≤10 秒（每片 1 秒），短促事件（<1 秒）的录音开头全是无关静音，
 * 听感上先播 6 秒空白再出现声音，很容易被判断成"没有声音"。
 * 落盘时按真实时间戳只取 [事件开始-1s, 事件结束+1s]，时长字段仍用事件本身的长度。 */
const PRE_ROLL_MS = 1000;
const POST_ROLL_MS = 1000;

function ringStart(){
  if(!window.MediaRecorder) return;   // iOS 12 Safari 无 MediaRecorder，跳过样本录音（仅监测 dB）
  if(!combinedStream) return;
  var at = combinedStream.getAudioTracks()[0];
  if(!at) return;
  var buf = [];                // 本 recorder 独立片数组（旧段收尾不会污染新段）
  var segBytes = 0, segWarned = false;   // 字节计数按段独立，避免新旧段串账
  ringSeg = buf; ringBytes = 0; ringT0 = Date.now();
  var opts = { mimeType: "audio/webm" };
  if(!MediaRecorder.isTypeSupported(opts.mimeType)) opts = { mimeType: "" };
  try{
    // sampleDest.stream 复用同一个 MediaStreamDestination，不每段新建 MediaStream
    var recStream = (sampleDest && sampleDest.stream) ? sampleDest.stream : new MediaStream([at]);
    var rec = new MediaRecorder(recStream, opts);
    rec.ondataavailable = function(e){
      if(!e.data || e.data.size <= 0) return;
      if(segBytes + e.data.size > RING_MAX_BYTES){
        if(!segWarned){ segWarned = true; console.warn("噪声样本单段超字节上限，已丢弃后续分片"); }
        return;
      }
      buf.push({ db: DB.value, blob: e.data, ms: Date.now() });
      segBytes += e.data.size;
      if(buf === ringSeg) ringBytes = segBytes;   // 只有当前段才更新全局计数
    };
    rec.start(RING_SLICE_MS);
    audioClipRecorder = rec;
  }catch(err){ audioClipRecorder = null; console.warn("噪声样本录音启动失败", err); }
}
/* 切段：先开新段、再停旧段。
 * 旧实现「先 stop 再 start」并且把 ondataavailable 置空，等于每次切段都丢掉旧段最后
 * ≤1 秒的音频（10 秒切一次 → 一小时丢 6 分钟）；撞击正好落在窗口里时就整段没了。 */
function rebuildRing(){
  var old = audioClipRecorder;
  ringStart();
  if(old && old !== audioClipRecorder){
    try{ if(old.state === "recording") old.stop(); }catch(e){}
  }
}
function ensureRing(){
  if(!audioClipRecorder){ ringStart(); return; }
  if(audioClipRecorder.state !== "recording") return;   // 正在停止，等下一拍
  var age = Date.now() - ringT0;
  if(overSession.active){
    // 事件期间保持连续不切段；但到硬上限先把这一段落盘再切，绝不无界增长
    if(age >= RING_MAX_MS) closeAndSaveSession();
    return;
  }
  // 新段开了 3 秒还一片都没收到：录音器/音频链已经僵死（AudioContext 静默、destination 断流），
  // 重建一次尝试恢复，并计入漏记统计，避免"看起来在录、其实一直是空段"。
  if(!ringSeg.length && age >= 3000){ dropCount("ringStall"); rebuildRing(); return; }
  if(age >= RING_RESTART_MS) rebuildRing();
}
function startRingRecording(){
  if(!combinedStream) return;
  if(audioClipRecorder){ try{ audioClipRecorder.stop(); }catch(e){} audioClipRecorder = null; }
  ringStart();
  if(ringTimer) clearInterval(ringTimer);
  ringTimer = setInterval(ensureRing, 1000);
}
function stopRingRecording(){
  if(ringTimer){ clearInterval(ringTimer); ringTimer=null; }
  if(audioClipRecorder){
    try{ audioClipRecorder.ondataavailable = null; audioClipRecorder.stop(); }catch(e){}
  }
  audioClipRecorder = null;
  ringSeg = []; ringBytes = 0;
}
/* 同步截取当前段（不读文件、不做 base64，避免主线程阻塞）
 * 传入 startTs/endTs 时按时间窗只取 [startTs-PRE_ROLL_MS, endTs+POST_ROLL_MS]：
 * 每个分片约 RING_SLICE_MS，用它的结束时刻反推起点，整片都落在窗口外的直接丢掉。
 * 分片不能从中间切开（切了会破坏 webm 流），所以前摇实际是 1.0~2.0 秒，足够听见上下文。 */
function takeRingBlob(startTs, endTs){
  if(!ringSeg.length) return null;
  // 警告：不要在前端按时间窗丢掉开头分片（WebM 头在首片里）。默认不传参 = 取整段。
  var from = (startTs != null) ? (startTs - PRE_ROLL_MS) : -Infinity;
  var to   = (endTs   != null) ? (endTs   + POST_ROLL_MS) : Infinity;
  var blobs = [], total = 0, used = 0;
  for(var k = 0; k < ringSeg.length; k++){
    var seg = ringSeg[k];
    var chunkEnd = seg.ms;
    var chunkStart = chunkEnd - RING_SLICE_MS;
    if(chunkEnd < from) continue;        // 整片都在前摇之前：丢掉（这就是"开头 6 秒空白"的来源）
    if(chunkStart > to) break;           // 整片都在尾随之 后：后面的不要（数组是按时间追加的）
    blobs.push(seg.blob); total += seg.blob.size; used++;
  }
  if(!used || total < 200) return null;
  var mime = (audioClipRecorder && audioClipRecorder.mimeType) || "audio/webm";
  return new Blob(blobs, {type: mime});
}

/* 结束一段并落库。关键改动：
 *   - 进入函数立刻 resetOverSession()（同步），此后 processOverThreshold 不会再重复调用本函数
 *     （旧实现把 reset 放在 await 之后，60 秒触发时同一段会被反复 close → 反复做 base64 → 卡死）；
 *   - 先同步取 blob + 切段，再异步做 base64 / 上传，主线程不长时间被占。 */
var closingSession = false;
async function closeAndSaveSession(){
  if(!overSession.active || closingSession) return;
  closingSession = true;
  try{
    var startTs = overSession.startTs;
    // 会话是被底噪撑开、真噪声中途才起来：记录与录音都以突起时刻为起点
    if(overSession.burstTs && overSession.burstTs > startTs) startTs = overSession.burstTs;
    var peak = overSession.peakDb;
    var nowTs = Date.now();
    // 结束时间取「首次跌回结束线」的时刻（合并窗口内不再切断），超长切段时取当前时刻
    var endTs = fallTs || nowTs;
    var durSec = Math.max(0, (endTs - startTs)/1000).toFixed(1);
    resetOverSession();                        // 同步结束，防重入
    needRearm = true;                          // 等真正的间歇（或明显突起）才允许下一条
    fallTs = null;                             // 清掉本段回落时刻，避免影响下一段时长
    trigPendingTs = 0; trigPendingPeak = 0;
    postSessionCooldownTs = nowTs;             // 事件结束进入冷却期，期内不更新背景
    // 取整段，不做前端裁剪：WebM 的 EBML 头与 OpusHead 都在最初那一片里，
    // 丢掉前片会让整段变成"没有容器头的裸数据"，任何浏览器都放不出来。
    // 裁剪交给服务端用 ffmpeg 做（它重写容器头），这里只把事件在片段内的偏移一起送过去。
    var clipStart = ringSeg.length ? (ringSeg[0].ms - RING_SLICE_MS) : (startTs - RING_SLICE_MS);
    var blob = takeRingBlob();                 // 同步截取整段
    if(!blob && running){
      /* 事件正好落在新段开头的第一片还没落袋的 1 秒内（每 10 秒切段，约 10% 命中的情况），
       * 此时缓冲是空的。等一片（≤1.1 秒）再取：声音就在这一片里，不能直接判"无样本"。 */
      await new Promise(function(res){ setTimeout(res, 1100); });
      if(ringSeg.length) clipStart = ringSeg[0].ms - RING_SLICE_MS;
      blob = takeRingBlob();
    }
    var clipPreMs  = Math.max(0, Math.round(startTs - clipStart));
    var clipPostMs = Math.max(0, Math.round(endTs   - clipStart));
    // 立刻切段：下一段从新文件头开始，永不无限增长。停止监测时只清空缓冲不再新建录音器
    if(running) rebuildRing(); else { ringSeg = []; ringBytes = 0; }
    /* 这里是"错漏"最大的一处：旧实现只要样本取不到（blob 为空 / base64 无效）就整条 return，
     * 事件在日志里彻底消失，事后完全看不出"探测到了但没存下来"。
     * 现在只在时长过短、峰值过低时丢弃；样本缺失照样入库，只是 audio 为空。 */
    if(parseFloat(durSec) < MIN_RECORD_SEC){ dropCount("short"); return; }
    if(!isFinite(peak) || peak < MIN_RECORD_PEAK){ dropCount("lowPeak"); return; }
    /* 不再把样本转成 base64（+33% 体积、还要占一份内存）：有 Blob 就直接传裸字节，
     * 缓存也存 Blob。判定标准与旧 validAudio 一致：太小视为没有可用样本。 */
    var hasAudio = !!(blob && blob.size && blob.size > 400);
    if(!hasAudio){ dropCount("noAudio"); }
    var fullTimeStr = formatFullTime(startTs);
    var _lat = gpsLat!==null ? gpsLat.toFixed(6):null;
    var _lon = gpsLon!==null ? gpsLon.toFixed(6):null;
    // 记录时携带已解析的地址（后台定时器已解析，直接复用，不阻塞）
    var _addr = currentAddress || "";
    // 先以 audio=""（上传中）入列渲染，待服务端返回 URL 后回填；全程不写 IndexedDB / base64
    var rec = {
      timeText: fullTimeStr, timeTs: startTs, durationSec: durSec,
      peakDb: peak.toFixed(1), tag: getTag(),
      lat: _lat, lon: _lon, address: _addr, audio: "", _noAudio: !hasAudio
    };
    logArr.unshift(rec);
    if(logArr.length>300) logArr.length=300;
    saveLog(); prependLogRow(rec);        // 只插入新增这一行，不整表重绘
    // 异步上传：成功回填服务端音频 URL 并就地更新该行；失败标记上传失败
    var upPayload = {
      timeText: fullTimeStr, timeTs: startTs, durationSec: durSec,
      peakDb: peak.toFixed(1), tag: getTag(),
      audioBlob: hasAudio ? blob : null,     // 裸 Blob：二进制直传 + 结构化存进 IndexedDB
      audioMime: (blob && blob.type) || "audio/webm",
      audioMissing: !hasAudio,   // 样本缺失标记：服务端照常入库，前端明确显示"无样本"
      clipStartMs: clipPreMs,   // 事件起点在片段内的时间（毫秒）→ 服务端裁到它前后各 1 秒
      clipEndMs: clipPostMs,
      diag: dropSnapshot(),      // 漏记计数一起上报，便于核对"探测到多少、存下多少"
      lat: _lat, lon: _lon,
      address: _addr   // 客户端已转换好的地址，服务端直接写入日志，不再重复解析
    };
    pushLogToServer(upPayload).then(function(audioUrl){
      if(audioUrl){ rec.audio = audioUrl; rec._uploadErr = false; rec._pending = false; rec._noAudio = false; }
      else if(!hasAudio){ rec._uploadErr = false; rec._noAudio = true; }  // 本来就没样本：不算上传失败
      else {
        /* 有样本但没传上去：先落 IndexedDB 缓存，标「待上传」，后台无限期补传。
         * 用户此刻看到的只是"已缓存"，采集与播放都不受影响。 */
        rec._pending = true; rec._uploadErr = false; dropCount("upErr");
        scheduleReupload(rec, upPayload);
      }
      saveLog(); updateLogRowAudio(rec);
    });
  }catch(e){ console.warn("保存噪声记录失败", e); }
  finally { closingSession = false; }   // 必须 finally：try 内的 return 会跳过语句，守卫卡住就再也关不掉会话
}

/* ===== 超标检测 ===== */
var fallTs = null;
var lastTrigTs = 0;           // 最近一次「超过触发线」的时刻，用于兜底结束
var trigPendingTs = 0, trigPendingPeak = 0;   // 触发去抖：连续超线计时起点与期间峰值
const TRIG_OFFSET = 6;
const RELEASE_OFFSET = 3;   // 结束线 = 背景 + 3dB（低于触发线 6dB），噪声真正回落到常态附近才停
const RELEASE_HYSTERESIS = 5;   // 白天/夜间结束线比触发线低 5dB（滞回）：常态噪声在阈值附近波动也能正常结束
/* 结束线的抖动余量：本底读数本身会在 ±3dB 上下跳（麦克风增益、系统 AGC、量化），
 * 若只比本底高 3dB，房间稍安静一点（本底被 MIN_NOISE_FLOOR=25 钳住，读数 29~32dB），
 * 结束线就永远达不到 → 会话一直开着，后面每一次噪声都被并进同一条。
 * 实测事故：勾选「噪声>背景声」时本底 29dB，两拍巴掌间隔 19 秒仍被并成一条 22.5 秒记录。 */
const RELEASE_MARGIN_DB = 8;    // 结束线至少要比本底估计高 8dB
const SESSION_IDLE_CLOSE_SEC = 10;  // 兜底：连续这么久没有任何一拍超过触发线，直接结束本段
/* 合并窗口：低于结束线后必须连续安静这么久才真正结束本次噪声。
 * 旧值 0.4 秒会把一段连续噪声在每次短暂回落时切断，产生大量 <2 秒的碎片记录；
 * 3 秒内的再次超线视为同一次噪声，继续累加到当前记录（时长/峰值统一计算）。 */
const MERGE_GAP_SEC = 3;
/* 相对回落收尾：比本段峰值低 RELEASE_DROP_DB 并持续 MERGE_GAP_SEC 就结束。
 * 为什么必须有：MacBook 自带麦克风会把风扇/机身底噪抬到触发线附近，绝对结束线被
 * 钳到触发线后永远够不到 → 一次 0.3 秒的撞击被记成 60 秒，录音几乎全是底噪。
 * 相对回落与绝对结束线取"或"，谁先满足谁结束。 */
const RELEASE_DROP_DB = 12;
/* 稳态判定：整段电平起伏小于 STEADY_FLAT_DB 说明不是"事件"而是持续嗡声（风扇/空调/街道）。 */
const STEADY_FLAT_DB = 4;
/* 突起判定：比本段"基座电平"高出 BURST_RISE_DB 才算真噪声起来。
 * 会话被底噪撑开时（MacBook 风扇/空调一直压着触发线），真正的那声噪声中途才出现，
 * 记录与录音都应该以突起时刻为起点，而不是底噪开始的那一秒。 */
const BURST_RISE_DB = 8;
const STEADY_CUT_HOLD_MS = 3600000;  // 稳态嗡声（无起伏）压 1 小时，期间不再开记
const TRIG_HOLD_SEC = 0.15;   // 连续超触发线 0.15 秒（2 拍）才开记：检测值已是区间峰值，不需要 3 拍去抖
/* 单点尖峰直接开记：震楼器/撞击类噪声只有 100~300ms，靠"连续 0.3 秒超线"永远等不到
 * （100ms 轮询 + 46ms 测量窗，一次撞击最多命中 2~3 拍，实测 100% 漏记）。
 * 只要一拍就高出触发线 IMPULSE_MARGIN_DB，就当作瞬态事件立即开记。 */
const IMPULSE_MARGIN_DB = 3;
const MIN_RECORD_PEAK = 32;   // 只挡明显不是噪声的垃圾样本；旧值 39 会切掉一大批真实轻撞击
const MAX_SESSION_SEC = 60;   // 连续噪声记录上限：最多 60 秒一段，超时切段重记（配合样本段硬上限 90 秒）
const FLOOR_RISE_HOLD_MS = 10000;  // 持续超线满 10 秒才允许本底上爬（真实撞击只有 0.2~3 秒，不会误伤）
const FLOOR_RISE_ALPHA = 0.002;    // 上爬步长（每 100ms 一拍，约 0.26dB/秒）
const FLOOR_RISE_MAX_DB = 12;      // 单轮最多抬 12dB，防止把真正的强噪声当成背景
const SUSTAIN_HOLD_MS = 300000;    // 连续噪声硬切后 5 分钟内不再重复落样本
const SUSTAIN_RISE_DB = 6;         // 但电平比持续段高 6dB 以上时仍照常触发（不漏真事件）

function setThr(){
  var h = new Date().getHours();
  thr = (h>=6 && h<22) ? 55 : 45;
}
function processOverThreshold(currentDb){
  var nowTs = Date.now();
  var triggerLevel = noiseFloorDb + TRIG_OFFSET;
  var hh = new Date().getHours();
  var early = (hh >= 1 && hh < 6);   // 凌晨 01:00~06:00 前
  // 每次都读取开关状态，确保会话进行中切换也能正确判定结束线
  var gapOn = !!($("dbGapCb") && $("dbGapCb").checked);
  var gapVal = gapOn ? (parseFloat($("dbGapIn").value)||6) : 0;
  setThr();   // 每拍都刷新：跨时段（白天/夜间切换）也能立即按新阈值判定
  // 触发线显式化：固定阈值与「背景+X」取较小者（与原 OR 逻辑完全等价），
  // 后面的瞬时尖峰线和结束线都以它为基准，避免三处各算一套互相打架。
  var trigLevel = gapOn ? Math.min(thr, noiseFloorDb + gapVal)
                        : (early ? Math.min(thr, triggerLevel) : thr);
  lastTrigLevel = trigLevel;
  if(!overSession.active){
    fallTs = null;
    /* 间歇处理：上一段结束后，若电平还挂在触发线上（底噪/持续声没停），不重复开记；
     * 只有回到触发线以下（真有间歇）或出现明显突起，才算下一次噪声。 */
    if(needRearm){
      if(currentDb <= trigLevel){ needRearm = false; }
      else if(currentDb < trigLevel + BURST_RISE_DB){ return; }
      else { needRearm = false; }
    }
    // 持续噪声节流：连续多段被 60 秒硬切（说明环境一直高于触发线）时，
    // 5 分钟内不再重复落样本；只有电平比持续段高出 SUSTAIN_RISE_DB 才恢复触发，避免漏掉真事件。
    // 修正（2026-12-08）：旧写法只跟 sustainedLevel 比，一旦上一段把 sustainedLevel 抬得很高
    // （例如风扇段均值 78dB），压制期内 70dB 的拍手也会被当成"没升高"直接 return，
    // 表现就是"拍巴掌完全没反应"。这里改为与「压制电平」和「触发线」两者取小——
    // 只要明显高于当前触发线（+6dB）就算真事件，照常穿透压制。
    if(nowTs < sustainedHoldUntilTs){
      var holdLimit = Math.min(sustainedLevel + SUSTAIN_RISE_DB, trigLevel + SUSTAIN_RISE_DB);
      if(currentDb < holdLimit) return;
    }
    var impulseLevel = trigLevel + IMPULSE_MARGIN_DB;
    var pass = currentDb > trigLevel;
    var impulse = currentDb >= impulseLevel;
    // 触发去抖：连续超线 TRIG_HOLD_SEC 才开记；但单拍瞬态尖峰（≥触发线+IMPULSE_MARGIN_DB）立即开记，
    // 起点回填到首次超线时刻，峰值取去抖窗口内的最大值。
    if(pass){
      if(!trigPendingTs){ trigPendingTs = nowTs; trigPendingPeak = currentDb; }
      else if(currentDb > trigPendingPeak){ trigPendingPeak = currentDb; }
      if(impulse || (nowTs - trigPendingTs)/1000 >= TRIG_HOLD_SEC){
        overSession.active = true;
        overSession.startTs = trigPendingTs;
        overSession.peakDb = Math.max(trigPendingPeak, currentDb);
        overSession.minDb = currentDb;
        overSession.avgDb = overSession.peakDb;
        overSession.baseDb = currentDb;   // 基座=触发电平，之后只在回落时慢跟
        overSession.burstTs = 0;          // 突起时刻：会话被底噪撑开时会用它做记录起点
        lastTrigTs = nowTs;
        trigPendingTs = 0; trigPendingPeak = 0;
      }
    } else { trigPendingTs = 0; trigPendingPeak = 0; }
  } else {
    var sessionDur = (nowTs - overSession.startTs)/1000;
    if(sessionDur >= MAX_SESSION_SEC){
      /* 到硬上限还没结束，说明电平一直没回落到结束线。这里先判断它是"持续嗡声"还是"真事件"：
       * 整段起伏 < STEADY_FLAT_DB 的是风扇/空调/街道这类稳态底噪，不是可取证的一次噪声。 */
      var flat = (overSession.peakDb - overSession.minDb) < STEADY_FLAT_DB;
      maxCutStreak++;
      if(flat || maxCutStreak >= 2){
        sustainedLevel = overSession.avgDb || overSession.peakDb;
        // 稳态嗡声压 10 分钟，普通持续噪声压 5 分钟；期间只有高出 SUSTAIN_RISE_DB 才重新触发
        sustainedHoldUntilTs = nowTs + (flat ? STEADY_CUT_HOLD_MS : SUSTAIN_HOLD_MS);
      }
      /* 整段没有起伏、而且只比本底高一点 == 稳态底噪（MacBook 风扇、空调、街道嗡声），
       * 不是"一次噪声"。真正的高电平持续噪声（打钻/震楼器，高于本底 10dB 以上）照常落库。 */
      var backgroundish = flat && ((overSession.avgDb || overSession.peakDb) - noiseFloorDb) < 10;
      if(backgroundish){
        /* 底噪段一律不落库：否则会出现"一整天每 60 秒一条、点开全是背景噪声"的记录堆。
         * 压 1 小时，并且要求电平回到触发线以下（或有 +8dB 的突起）才允许下次开记。 */
        steadyCutSavedTs = nowTs;
        dropCount("steadyCut");
        resetOverSession(); fallTs = null; trigPendingTs = 0; trigPendingPeak = 0;
        needRearm = true;
        return;
      }
      closeAndSaveSession(); return;
    }
    if(currentDb > overSession.peakDb) overSession.peakDb = currentDb;
    if(currentDb < overSession.minDb) overSession.minDb = currentDb;
    /* 基座电平：只在贴近基座时慢跟（房间底噪漂移），一旦明显突起就记住第一次突起的时刻。
     * 只记第一次：同一段噪声内的短促回落不该把起点往后推，否则时长会被切成碎片。 */
    var riseDb = currentDb - overSession.baseDb;
    if(riseDb >= BURST_RISE_DB){
      if(!overSession.burstTs && overSession.startTs + 1000 < nowTs) overSession.burstTs = nowTs;
    } else if(riseDb <= 3){
      overSession.baseDb += (currentDb - overSession.baseDb) * 0.05;
    }
    overSession.avgDb = overSession.avgDb + (currentDb - overSession.avgDb)*0.02;   // 慢速均值，用于判断"持续电平" 
    if(currentDb > trigLevel) lastTrigTs = nowTs;
    // 兜底：会话开着，但已经 SESSION_IDLE_CLOSE_SEC 秒没有任何一拍真正超过触发线，
    // 说明这段噪声已经结束（只是结束线定得太低够不着）。时长收在最后一次超线处，不虚增。
    if(lastTrigTs && (nowTs - lastTrigTs)/1000 >= SESSION_IDLE_CLOSE_SEC){
      if(fallTs === null) fallTs = lastTrigTs;
      maxCutStreak = 0; sustainedHoldUntilTs = 0;   // 正常结束：解除持续噪声节流
      closeAndSaveSession();
      return;
    }
    // 结束线：勾选背景+X时=背景+3；未勾选时 凌晨=背景+3 / 其他=固定阈值-5dB滞回。
    // 关键：结束线必须不高于触发线，否则背景抬到触发线之上时会话永远结束不了（只能等 60s 硬切）。
    var baseRelease = gapOn ? (noiseFloorDb + RELEASE_OFFSET)
                            : (early ? (noiseFloorDb + RELEASE_OFFSET) : (thr - RELEASE_HYSTERESIS));
    // 再给本底抖动留余量：结束线不得低于 背景+RELEASE_MARGIN_DB，否则安静房间里永远回落不到位
    var releaseLevel = Math.max(baseRelease, noiseFloorDb + RELEASE_MARGIN_DB);
    if(releaseLevel > trigLevel) releaseLevel = trigLevel;
    lastReleaseLevel = releaseLevel;
    /* 相对回落：比本段峰值低 RELEASE_DROP_DB。房间有稳定底噪时绝对结束线够不着，
     * 只有它能把"一次撞击 + 后面的嗡嗡底噪"正确收在撞击结束处（否则拖到 60 秒）。 */
    var relDrop = (overSession.peakDb - currentDb) >= RELEASE_DROP_DB;
    var quiet = (currentDb <= releaseLevel) || relDrop;
    if(!quiet){ fallTs=null; }
    else {
      if(fallTs===null) fallTs=nowTs;
      else if((nowTs-fallTs)/1000 >= MERGE_GAP_SEC){ maxCutStreak = 0; sustainedHoldUntilTs = 0; closeAndSaveSession(); }
    }
  }
  // 录像会话内同步记录峰值
  if(recording && currentDb > sessionPeakDb) sessionPeakDb = currentDb;
}

function liveDb(){
  if(!soundLive) return;
  computeDb();
  var db=DB.value;
  var dbTxt=db.toFixed(0);
  $("liveDb").textContent=dbTxt+" dB";
  gGauge.f=S.sound; gGauge.c=(db>thr ? "#F5A623" : "#22D3EE"); gGauge.t=dbTxt;
  drawArc($("gSound"), gGauge.f, gGauge.c, gGauge.t);
  var st=$("sSound");
  if(st){
    if(!running && !recording){ st.textContent="待机"; st.className="gstate"; }
    else if(db>thr){ st.textContent="超阈值!"; st.className="gstate alarm"; }
    else if(db>thr-10){ st.textContent="接近阈值"; st.className="gstate warn"; }
    else { st.textContent="正常"; st.className="gstate"; }
  }
  drawScope();
  if(running) processOverThreshold(DB.detect != null ? DB.detect : db);   // 用含区间峰值的检测值，瞬态不漏
}
var _liveLoopRunning=false;
function liveLoop(){
  if(_liveLoopRunning) return;
  _liveLoopRunning=true;
  (function tick(){
    if(soundLive){
      /* 单个检测拍里任何异常（canvas/录音器/上传回调）都不能让整条 100ms 循环断掉：
       * 旧实现在这里没有保护，一次抛错就再也不会重新排 setTimeout，
       * 结果是"页面显示监测中、其实一个事件都不会再识别"，已发生的会话还挂在 active 上。 */
      try{ liveDb(); }catch(err){ console.warn("[检测循环] 本拍异常，已跳过", err); }
      if(running){ try{ streamWatchdog(); }catch(e){} }
      setTimeout(tick,100);
    }
    else { _liveLoopRunning=false; }
  })();
}

/* 采集链自愈：AudioContext 被系统挂起（锁屏/来电/音频中断）后 analyser 读数是死的，
 * 页面却仍显示"监测中"。这里每 5 秒检查一次状态：挂起就 resume，轨道 ended 就重开流。
 * 只在 running 时生效，且同一时刻只跑一次恢复，避免反复 getUserMedia 把设备占死。 */
var _wdLast=0, _wdBusy=false, _wdFail=0, _wdToastTs=0;
function streamWatchdog(){
  var now = Date.now();
  if(now - _wdLast < 5000) return;
  _wdLast = now;
  if(_wdBusy) return;
  if(audioCtx && audioCtx.state === "suspended"){
    try{ audioCtx.resume(); }catch(e){}
  }
  /* 静音卡死检测：轨道 live、AudioContext running，但 20 秒内一帧都没超过 25dB
   * （正常房间底噪就有 25~45dB）——说明这条链其实已经不出数据了：Safari 在系统音频中断、
   * 设备切换、长时间后台之后会出现这种"看着正常、其实全 0"的状态。
   * 旧版只看 readyState/state，正好漏掉这一种，页面显示"监测中"却一个事件都不识别。 */
  if(running && _lastAudibleTs && now - _lastAudibleTs > 20000 && DB.detect <= 22){
    if(now - _wdToastTs > 60000){
      _wdToastTs = now;
      toast("采集通道已静音 20 秒，正在重开麦克风…");
    }
    _wdLast = now + 5000;     // 静音自愈不走 5 秒节流里的重复判定
    if(!_wdBusy && _wdFail < 3){
      _wdBusy = true;
      _lastAudibleTs = now;   // 给恢复留出观察窗口，避免每 5 秒重开一次
      recoverStream().then(function(ok){ if(!ok) _wdFail++; else _wdFail = 0; })
        .catch(function(){ _wdFail++; })
        .then(function(){ _wdBusy = false; });
    }
    return;
  }
  if(streamAlive(combinedStream) && audioCtx && audioCtx.state === "running") { _wdFail = 0; return; }
  if(!running) return;
  if(_wdFail >= 3) return;     // 连续失败就停手，避免反复抢占麦克风/摄像头（等人工重开）
  _wdBusy = true;
  recoverStream().then(function(ok){
    if(ok){ _wdFail = 0; }
    else {
      _wdFail++;
      if(now - _wdToastTs > 300000 || _wdFail === 1){
        _wdToastTs = now;
        toast("⚠️麦克风/摄像头已中断，自动恢复失败（第"+_wdFail+"次），请手动重新开始监测");
      }
    }
  }).catch(function(){}).then(function(){ _wdBusy = false; });
}
async function recoverStream(){
  console.warn("[自愈] 采集链中断，重新获取媒体流");
  var wasRecording = recording;
  try{
    if(wasRecording) await stopRecording();      // 旧流已死，先把录像会话正常收尾
  }catch(e){}
  resetAudioAnalysis();
  try{
    // ensureStream 会因 combinedStream 存在而直接返回，这里先清空再拉新流
    if(combinedStream){ try{ combinedStream.getTracks().forEach(function(t){ try{ t.stop(); }catch(e){} }); }catch(e){} }
    combinedStream = null;
    var s = await ensureStream();
    if(!streamAlive(s)) return false;
    if(wasRecording){ try{ await startRecording(); }catch(e){} }
    startRingRecording();                         // 录音段从头开始攒前摇
    return true;
  }catch(err){
    console.warn("[自愈] 重新获取媒体流失败", err);
    return false;
  }
}

/* ---------- 绘制 ---------- */
var gGauge={f:0,c:"#22D3EE",t:"--"}; // 声压计当前绘制状态，用于窗口缩放时重绘（含空闲态）

/* 画布尺寸缓存：只在「像素尺寸或 DPR 变化」时才重设 backing store。
 * 旧实现每帧都执行 canvas.width = w*dpr（等于重建一张 GPU 纹理 + 重置全部状态），
 * 10Hz 刷新下 Safari 的纹理/内存反复申请释放，是长时间监测后卡死的另一主因。 */
function fitCanvas(cv){
  var dpr = window.devicePixelRatio || 1;
  var w = Math.max(1, cv.clientWidth || 1), h = Math.max(1, cv.clientHeight || 1);
  var pw = Math.round(w*dpr), ph = Math.round(h*dpr);
  if(cv._pw !== pw || cv._ph !== ph || cv._dpr !== dpr){
    cv.width = pw; cv.height = ph;
    cv._pw = pw; cv._ph = ph; cv._dpr = dpr;
  }
  var c = cv._ctx || (cv._ctx = cv.getContext("2d"));
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  return {c:c, w:w, h:h};
}

function drawArc(canvas,frac,color,dbText){
  if(!canvas) return;
  var fit = fitCanvas(canvas), c = fit.c, w = fit.w, h = fit.h;
  // 环居中偏下，完整落在画布内（顶部 cy-r、底部 cy+r≈h），数字画在环内部
  var r=Math.min(w/2 - 10, h*0.42), cx=w/2, cy=h*0.58;
  var a0=Math.PI*0.9, a1=Math.PI*2.1;
  c.clearRect(0,0,w,h); c.lineWidth=7; c.lineCap="round";
  c.strokeStyle="#1E2A35"; c.beginPath(); c.arc(cx,cy,r,a0,a1); c.stroke();
  var val=Math.max(0,Math.min(1,frac));
  var ang=a0+(a1-a0)*val;
  var g=c.createLinearGradient(0,0,w,0);
  if(frac>0.95){ g.addColorStop(0,"#F5A623"); g.addColorStop(1,"#EF4444"); }
  else { g.addColorStop(0,color); g.addColorStop(1,"#34D399"); }
  c.strokeStyle=g; c.beginPath(); c.arc(cx,cy,r,a0,ang); c.stroke();
  c.fillStyle="#7B8A99";
  [0,0.5,1].forEach(function(t){ var a=a0+(a1-a0)*t; c.beginPath(); c.arc(cx+Math.cos(a)*r, cy+Math.sin(a)*r, 1.8,0,6.283); c.fill(); });
  // 中心数值（嵌入弧线环内部，紧贴画布）
  if(dbText!=null && dbText!==""){
    var numH=Math.max(22, Math.round(r*0.55));
    c.textAlign="center"; c.textBaseline="middle";
    c.font="700 "+numH+"px monospace";
    c.fillStyle=(dbText==="--") ? "#7B8A99" : "#EAF2F7";
    c.fillText(dbText, cx, cy - r*0.55);
    c.font=Math.max(11,Math.round(r*0.18))+"px monospace";
    c.fillStyle="#7B8A99";
    c.fillText("dB", cx, cy - r*0.55 + numH*1.05);
  }
}
function drawScope(){
  var cv=$("scope");
  if(!cv) return;
  if(document.hidden) return;           // 页面在后台时不做无意义的绘制
  var fit = fitCanvas(cv), c = fit.c, w = fit.w, h = fit.h;
  c.fillStyle="#080C10"; c.fillRect(0,0,w,h);
  var DB_MIN=30, DB_MAX=90;
  // 底部留 13px 给时间刻度文字：曲线和网格都不进入这一带，否则低噪时段（≤32dB）的折线会横穿刻度字
  var padB=13, plotH=h-padB;
  // 纵向 dB 刻度线（40/60/80）
  c.strokeStyle="#14202A"; c.lineWidth=1;
  c.fillStyle="#3A4A57"; c.font=Math.max(9,Math.round(w/70))+"px monospace";
  for(var db=40; db<=80; db+=20){
    var yy=plotH - ((db-DB_MIN)/(DB_MAX-DB_MIN))*(plotH*0.95);
    c.beginPath(); c.moveTo(0,yy); c.lineTo(w,yy); c.stroke();
    c.fillText(db+"dB", 3, yy-2);
  }
  // 横向时间刻度：5 分钟窗口（-5min … 现在）
  for(var m=0;m<=5;m++){
    var xx=(m/5)*w;
    c.strokeStyle="#14202A"; c.beginPath(); c.moveTo(xx,0); c.lineTo(xx,plotH); c.stroke();
    c.fillStyle="#3A4A57";
    if(m===5){ c.textAlign="right"; c.fillText("现在", w-2, h-4); c.textAlign="left"; }  // 最右标签原来画在 w+2 被截掉
    else c.fillText("-"+(5-m)+"min", xx+2, h-4);
  }
  if(!envLen) return;
  /* 5 分钟 dB 包络：逐样本画折线（按真实时间戳投射，亚像素精度）。
   * 之前是「按像素列取最大值（峰值保持）」：一列约 6 个样本，样本跨列时该列的峰值会整体迁移到相邻列，
   * 尖峰所在的列先掉下来、右边那列接上来 —— 视觉上就是波形上下跳动（每次跨界跳一次）。
   * 现在不再按列合并，每个样本就是折线上的一个点：峰高恒等于真实 dB，横向只做连续的亚像素平移。
   * （早先 `i += step` 抽稀导致的「尖峰闪灭」也是同一个成因，一并消失。） */
  var nowT = Date.now(), WIN = 300000;
  var pxMs = w / WIN;
  c.strokeStyle="#22D3EE"; c.lineWidth=1.8; c.beginPath();
  var started=false, prevX=-1e9, n=envLen;
  for(var i=0;i<n;i++){
    var k=envIdx(i);
    var age = nowT - envT[k];
    if(age < 0 || age > WIN) continue;                 // 超出 5 分钟窗口的旧点直接忽略
    var xx = w - age * pxMs;
    if(xx < -1 || xx > w + 1) continue;
    var yv = plotH - Math.max(0,Math.min(1,(envDb[k]-DB_MIN)/(DB_MAX-DB_MIN)))*(plotH*0.95);
    if(!started || (xx - prevX) > 8){                  // 断档（暂停/丢样本）不拉直线，断开重画
      c.moveTo(xx, yv); started = true;
    } else {
      c.lineTo(xx, yv);
    }
    prevX = xx;
  }
  c.stroke();
  // 悬停参考线 + 时间/分贝提示（按时间找最近的采样点，不再假设固定 100ms 间隔）
  if(hoverX>=0 && n){
    var targetT = nowT - Math.max(0, (w-hoverX)/w * WIN);
    var bestK=-1, bestD=Infinity;
    for(var j=0;j<n;j++){
      var kj=envIdx(j), dj=Math.abs(envT[kj]-targetT);
      if(dj<bestD){ bestD=dj; bestK=kj; }
    }
    if(bestK>=0){
      var ptT=envT[bestK], ptDb=envDb[bestK];
      c.strokeStyle="rgba(245,166,35,0.85)"; c.lineWidth=1.2;
      c.beginPath(); c.moveTo(hoverX,0); c.lineTo(hoverX,plotH); c.stroke();
      var dbv2=Math.max(0,Math.min(1,((ptDb)-DB_MIN)/(DB_MAX-DB_MIN)));
      var py=plotH - dbv2*(plotH*0.95);
      c.fillStyle="#F5A623"; c.beginPath(); c.arc(hoverX,py,3.5,0,6.283); c.fill();
      var txt=formatFullTime(ptT)+"  "+ptDb.toFixed(1)+" dB";
      c.font=Math.max(10,Math.round(w/55))+"px monospace";
      var tw=c.measureText(txt).width;
      var tx=hoverX - tw - 10; if(tx<4) tx=4; if(tx+tw>w-4) tx=w-tw-4;
      c.fillStyle="rgba(8,12,16,0.88)"; c.fillRect(tx-4,4,tw+8,18);
      c.fillStyle="#F5A623"; c.fillText(txt,tx,17);
    }
  }
}

/* ---------- GPS ---------- */
var gpsLat=null, gpsLon=null, gpsWatchId=null;
/* 定位可靠性设计（依据本机 locationd 日志实测）：
 * - macOS 没有 GPS 硬件，定位靠 Wi-Fi 扫描 + Apple 位置库解算，一轮扫描要 30~40 秒；
 * - 问题根因：getCurrentPosition 是"一次性请求"，系统日志里订阅只存活 4~16 毫秒
 *   （register → unsubscribe → stopLocation_nl），扫描还没出结果就被撤掉，只能返回 code=2；
 *   偶尔成功的那次都是刚好命中了系统缓存的位置；
 * - 结论：必须用 watchPosition 挂**常驻订阅**，订阅在，系统才有时间把 Wi-Fi 扫描算出来；
 * - code=2 只是"这一轮还没算出来"，不代表定位服务关闭 → 不清订阅、不退化成单点轮询；
 * - 订阅仍需看门狗：Safari 会静默销毁订阅且 watchId 不变非空，所以按「坐标新鲜度」而不是
 *   「订阅是否存在」来判断，见下面的 gpsSupervise / gpsLastFixTs。 */
var gpsRetryTimer=0, gpsFailStreak=0, gpsState="idle", gpsLastErr=null;
var gpsWaitStartTs=0;         // 「还没有活坐标」这一轮的开始时间，用于显示已等待秒数
var GPS_WAIT_FIRST_MS=180000; // 从未拿到活坐标时的最长等待：一轮 Wi-Fi 扫描 30~40 秒，等 3 分钟再重建
var GPS_STALE_MS=660000;      // 已有活坐标但 11 分钟没有更新 → 认定订阅已被系统销毁（最小扫描间隔是 300 秒）
var GPS_RECREATE_GAP_MS=60000;// 两次重建订阅的最小间隔，随失败次数指数退避到 300 秒，避免把自己限流
var GPS_RETRY_MIN_MS=3000;    // （保留）成功后的重试基准
var GPS_DENY_RETRY_MS=300000; // 权限被拒后的重试间隔（改系统设置才会变，别频繁打扰）
var GPS_WATCH_TIMEOUT_MS=15000; // watchPosition 的单次超时：不能给 0（WebKit 会把 0 当成立即超时）

/* —— 活坐标 / 新鲜度（这是「每天只有第一次能定位」的真正病根）——
 * 实测事实：
 * 1) Safari(macOS) 的 watchPosition 订阅活不长：页面切后台、系统休眠、或首轮授权结束后，
 *    WebKit 会静默销毁订阅，而 JS 里的 watchId 仍然非 null —— 所有「订阅还在」的判断全部失效；
 * 2) 订阅被销毁后 Safari 既不上报错误也不给新位置，页面就一直停在上一次的坐标上；
 * 3) 只有 clearWatch + 重新 watchPosition（并且 maximumAge=0）才会重新触发一轮 CoreLocation 解算；
 * 4) 旧实现里看门狗写成 `if(gpsLat!==null) return`，一旦定位成功过就永久不再重建，
 *    再叠加 localStorage 里的旧坐标没有任何有效期，结果是：首轮成功 → 之后永远显示那一次的值，
 *    直到清空网站数据（localStorage）才「恢复」，所以表现为「每天第一次能定位」。
 * 因此这里记录 gpsLastFixTs（最后一次「系统真正给过坐标」的时间，不含 localStorage 垫底），
 * 由常驻的 gpsSupervise 每秒巡检，按新鲜度自动重建订阅。 */
var gpsLastFixTs=0;           // 本次会话最后一次真实系统定位的时间，0 = 目前只有垫底/没有坐标
var gpsRecreateAt=0;          // 上次重建订阅的时间（限流用）
var gpsTickTs=0;              // 上一次巡检时间，用来识别主线程被挂起（休眠/切后台）
var gpsCachedFixAt=0;         // 上次「系统只给旧缓存、被迫重新解算」的时间
var GPS_CACHED_MIN_MS=300000; // 判定"这坐标是系统旧缓存"的门槛，也正好是 macOS 的最小扫描间隔

function gpsMobile(){ return (navigator.maxTouchPoints||0) > 1; }
/* 网站级定位授权状态（granted/prompt/denied）：
 * 「系统已给权限」和「本站被授权」是两件事——Safari 的站点授权在清空网站数据后会重置，
 * 此时 WebKit 根本不会向系统定位服务发请求（locationd 里看不到 Safari 客户端），
 * 页面只会收到 code=3 超时，很容易误判成系统定位坏了。所以把这一层状态显式读出来。 */
var gpsPermState="unknown", gpsPermBound=false;
function gpsQueryPermission(){
  try{
    if(!navigator.permissions || !navigator.permissions.query) return;
    navigator.permissions.query({name:"geolocation"}).then(function(st){
      if(!st) return;
      gpsPermState = st.state || "unknown";
      if(!gpsPermBound && st.addEventListener){
        gpsPermBound = true;
        st.addEventListener("change", function(){ gpsQueryPermission(); });
      }
      gpsRenderStatus();
    }).catch(function(){});
  }catch(e){}
}
/* 定位诊断上报：浏览器里读不到状态（Safari 禁了 AppleScript 注入），
 * 所以把原始错误码报给服务端落 logs/gps_diag.log，排查有据可依。fire-and-forget，不阻塞。 */
function gpsDiag(state, err){
  try{
    if(gpsDiag.sent && state==="fix") return;   // 成功只报一次，别刷屏
    if(state==="fix") gpsDiag.sent = true;
    var q = "s=" + encodeURIComponent(state)
      + "&c=" + (err && err.code != null ? err.code : -1)
      + "&m=" + encodeURIComponent((err && err.message) || "")
      + "&n=" + gpsFailStreak
      + "&p=" + encodeURIComponent(gpsPermState)
      + "&sec=" + (window.isSecureContext === false ? 0 : 1)
      + "&ua=" + encodeURIComponent((navigator.userAgent || "").slice(-50));
    fetch(apiUrl("/api/gpsdiag?" + q), { cache: "no-store" }).catch(function(){});
  }catch(e){}
}
/* 固定坐标兜底：?lat=..&lon=.. 打开一次即写入 localStorage，
 * 浏览器定位长期不可用（系统 Wi-Fi 定位算不出结果）时，地址照样可用。 */
function applyFixedGps(){
  try{
    var sp = new URLSearchParams(location.search || "");
    var qlat = parseFloat(sp.get("lat")), qlon = parseFloat(sp.get("lon"));
    if (isFinite(qlat) && isFinite(qlon) && Math.abs(qlat) <= 90 && Math.abs(qlon) <= 180){
      localStorage.setItem("qs_fixed_gps", JSON.stringify({ lat: qlat, lon: qlon }));
      gpsLat = qlat; gpsLon = qlon; gpsFixedCoords = true;
      return true;
    }
    var s = localStorage.getItem("qs_fixed_gps");
    if (s){
      var o = JSON.parse(s);
      if (o && isFinite(o.lat) && isFinite(o.lon) && Math.abs(o.lat) <= 90 && Math.abs(o.lon) <= 180){
        gpsLat = o.lat; gpsLon = o.lon; gpsFixedCoords = true;
        return true;
      }
    }
  }catch(e){}
  return false;
}
var gpsFixedCoords = false;
function gpsStatusText(){
  if(gpsLat!==null) return null;
  // Safari/Chrome 只在「安全来源」下允许定位：用 http://<局域网IP>:8088 打开时必然拿不到坐标
  if(window.isSecureContext === false)
    return "定位不可用：当前页面是 HTTP 非安全来源（Safari 会直接禁用定位/麦克风），请改用 https:// 打开";
  var c = gpsLastErr && gpsLastErr.code;
  if(gpsPermState==="denied")
    return "本站定位权限被拒绝：点地址栏左侧的「网站设置 / AA」→ 位置改为「允许」→ 刷新页面（系统权限给了不代表本站已授权）";
  if(c===1) return "定位被拒绝：系统设置 → 隐私与安全性 → 定位服务，为浏览器打开定位后，点这里重试";
  var w = gpsWaitStartTs ? Math.round((Date.now()-gpsWaitStartTs)/1000) : 0;
  if(gpsPermState==="prompt" && w>=20)
    return "浏览器还没收到本站的定位授权（已等待 "+w+" 秒）：请点地址栏左侧的「网站设置 / AA」，把「位置」设为「允许」，然后刷新页面";
  if(gpsFailStreak>=6)
    return "已等待 "+w+" 秒仍无定位（仍在自动重试）：macOS 只能靠 Wi-Fi 定位，请确认 Wi-Fi 已连接、页面保持在前台，点这里立即重试";
  if(gpsState==="locating" && w<40)
    return "正在定位…（已等待 "+w+" 秒；macOS 走 Wi-Fi 定位，通常需要 30~40 秒）";
  return "正在重新定位…（已等待 "+w+" 秒，自动重试中，点这里立即重试）";
}
function gpsRenderStatus(){
  var el=$("logLocText"); if(!el) return;
  var t=gpsStatusText(); if(t!==null) el.textContent=t;
}
function gpsStopAll(){
  if(gpsWatchId!==null){ try{ navigator.geolocation.clearWatch(gpsWatchId); }catch(e){} gpsWatchId=null; }
}
function gpsClearRetry(){ if(gpsRetryTimer){ clearTimeout(gpsRetryTimer); gpsRetryTimer=0; } }
function gpsOnFix(pos){
  var lat=pos.coords.latitude, lon=pos.coords.longitude;
  var moved = gpsLat!==null && gpsDistanceM(lat,lon,gpsLat,gpsLon) > 20;
  gpsLat=lat; gpsLon=lon;
  var had = gpsState==="ok";
  gpsState="ok"; gpsLastErr=null; gpsFailStreak=0;
  gpsWaitStartTs=0; gpsCacheTs=0;
  /* pos.timestamp 才是「这个坐标是什么时候解算出来的」：maximumAge 允许直接吃系统缓存，
   * 冷启动秒出结果的那次坐标可能已经是几分钟前的。用它而不是 Date.now()，
   * 旧坐标会被 gpsSupervise 判成过期并主动重建，不会像以前那样一直假装是最新的。 */
  var now=Date.now(), pt=(pos && pos.timestamp) || 0;
  var fixAge = (pt>0 && pt<=now+60000) ? (now-pt) : 0;
  gpsLastFixTs = fixAge ? pt : now;
  if(fixAge > 0){
    /* 关键自愈步骤：系统经常把同一条老缓存反复交回来（Safari 里表现就是"坐标一直是那一次的"）。
     * 一旦发现拿到的是 ≥5 分钟的旧解算结果，就主动 clearWatch 重挂一次并强制 maximumAge=0，
     * 逼 CoreLocation 真正重新扫描。退避 5 分钟（等于系统的最小扫描间隔），不会触发限流。 */
    if(!gpsCachedFixAt || now-gpsCachedFixAt >= GPS_CACHED_MIN_MS){
      gpsCachedFixAt = now;
      // 先落盘/渲染这次（可能是旧的）坐标，再重建订阅，避免重建过程中抬头空一下
      saveLastFix(); renderGpsLoc(currentAddress || ""); refreshGpsAddress();
      gpsRecreateWatch("cached-fix", true, true);   // 内部会 clearWatch 再以 maximumAge=0 重挂
      gpsDiag("fix", null);
      return;
    }
  } else {
    gpsCachedFixAt = 0;                  // 拿到真正的新解算结果：清零退避
  }
  gpsRecreateAt=0;                     // 成功的这一轮把重建限流清零
  saveLastFix();
  gpsClearRetry();
  renderGpsLoc(currentAddress || "");
  refreshGpsAddress();                 // 拿到坐标立刻解析地址，不必等 1 秒轮询
  if(moved && had) lastAddrLat=null;   // 明显移动了：下次解析不走「200m 内复用」捷径
  gpsStartWatch();                     // 订阅还在就是空操作；不在了立刻补挂
  gpsDiag("fix", null);
}
/* 常驻订阅：首次定位也走 watchPosition（不等到有坐标才挂）。
 * timeout 必须给正数：WebKit（Safari / iOS Safari）把 0 解释成"立即超时"，
 * 请求发出后马上以 code=3 失败（Chrome 则把 0 当"不超时"，所以只有 Chrome 正常）。
 * 15 秒只影响错误回调时机，订阅本身不会因超时被撤销，桌面端仍能等到 Wi-Fi 解算结果。
 * fresh=true 时 maximumAge=0：重建订阅必须逼系统重新解算，
 * 否则永远读回同一条旧系统缓存，"重建"看起来发生了、坐标却一直是老的。 */
function gpsStartWatch(opts){
  opts = opts || {};
  if(gpsWatchId!==null || gpsFixedCoords || !navigator.geolocation) return;
  // 桌面（macOS 无 GPS 硬件）低精度即 Wi-Fi 定位；移动端才要高精度
  var high = gpsMobile() && gpsFailStreak===0 && gpsLat===null;
  var maxAge = opts.fresh ? 0 : 300000;
  try{
    gpsWatchId = navigator.geolocation.watchPosition(gpsOnFix, gpsOnWatchError,
      { enableHighAccuracy:high, maximumAge:maxAge, timeout:GPS_WATCH_TIMEOUT_MS });
  }catch(e){ gpsWatchId=null; }
}
/* 重建订阅（会重新触发一轮 Wi-Fi 扫描）。
 * 与旧实现的区别：不再有 `if(gpsLat!==null) return` —— 那正是「定位成功过一次之后就再也修不好」的原因。
 * 重建节流按失败次数指数退避（60s → 120s → 240s → 300s），上限就是 macOS 的最小扫描间隔，
 * 既保证订阅真死时能在 1 分钟内自愈，又不会把系统定位服务逼到限流。 */
function gpsRecreateWatch(reason, fresh, bypassGap){
  if(gpsFixedCoords || !navigator.geolocation) return;
  var now=Date.now();
  var gap=Math.min(GPS_RECREATE_GAP_MS*Math.pow(2, Math.min(gpsFailStreak,3)), 300000);
  if(!bypassGap && gpsRecreateAt && now-gpsRecreateAt < gap) return;   // 还在退避窗口里
  gpsRecreateAt=now;
  gpsStopAll();
  gpsFailStreak++;
  if(gpsLastFixTs===0) gpsState="retrying";
  if(!gpsWaitStartTs) gpsWaitStartTs=now;                // 重新计时，状态栏的「已等待 N 秒」不再永远停在 0
  gpsRenderStatus();
  gpsDiag("err", { code:3, message:"无定位结果（"+(reason||"retry")+"）" });
  gpsStartWatch({ fresh: fresh!==false });
}
/* 新鲜度巡检：每秒跑一次（挂在 updateGpsDisplay 的 1 秒定时器上）。
 * 订阅"还在"这件事从来不可信，只有「最近到底有没有新坐标」可信。 */
function gpsSupervise(){
  if(gpsFixedCoords || !navigator.geolocation) return;
  var now=Date.now();
  // 主线程被挂起过（合盖休眠 / 标签页被冻结）：WebKit 的位置订阅基本已经没了，直接重建
  var jumped = gpsTickTs>0 && (now-gpsTickTs) > 90000;
  gpsTickTs=now;
  if(gpsLastFixTs===0){                    // 还没有活坐标（可能连垫底坐标都没有）
    if(gpsWatchId===null){ gpsStartWatch(); return; }
    var waited = gpsWaitStartTs ? now-gpsWaitStartTs : 0;
    if(jumped || waited>GPS_WAIT_FIRST_MS) gpsRecreateWatch(jumped?"resume":"wait", true);
    return;
  }
  if(gpsWatchId===null){ gpsStartWatch({ fresh:true }); return; }
  var age = now-gpsLastFixTs;
  if(age>GPS_STALE_MS || (jumped && age>120000)) gpsRecreateWatch(age>GPS_STALE_MS?"stale":"resume", true);
  renderGpsLoc(currentAddress || "");      // 抬头上的「X 分钟前 / 未更新」实时跟着走
}
/* 系统层「订阅已死」的入口：切回前台、从 bfcache 恢复、网络恢复、唤醒。
 * Safari 在这几种情况下会销毁/冻结位置订阅且不报错，必须主动重挂。 */
(function(){
  function gpsWake(why){
    if(gpsFixedCoords || !navigator.geolocation) return;
    gpsTickTs=Date.now();                  // 先清掉 jumped 标记，避免刚回前台就被判休眠
    gpsRecreateWatch("wake:"+why, true);
  }
  document.addEventListener("visibilitychange", function(){
    if(document.visibilityState!=="visible") return;
    if(gpsLastFixTs===0 || Date.now()-gpsLastFixTs > 120000) gpsWake("visible");
    else gpsRenderStatus();
  });
  window.addEventListener("pageshow", function(e){ if(e && e.persisted) gpsWake("pageshow"); });
  window.addEventListener("online", function(){ if(gpsLastFixTs===0) gpsWake("online"); });
  window.addEventListener("focus", function(){
    // 从休眠唤醒时焦点会回来一次，但不算可靠信号，只做一次新鲜度检查
    if(gpsLastFixTs>0 && Date.now()-gpsLastFixTs > 120000) gpsWake("focus");
  });
})();
function gpsScheduleRetry(ms){
  if(gpsRetryTimer || gpsLastFixTs!==0) return;
  gpsRetryTimer = setTimeout(function(){ gpsRetryTimer=0; gpsRecreateWatch("retry", true); }, ms);
}
function gpsOnWatchError(err){
  gpsLastErr={ code:(err&&err.code)||2, message:err&&err.message };
  console.warn("GPS失败 code=", gpsLastErr.code, gpsLastErr.message);
  // 把站点授权状态一起带上：日志里一眼能区分"站点没授权"和"系统/WebKit 不给位置"
  gpsDiag("err", { code:gpsLastErr.code, message:(gpsLastErr.message||"") + " [perm=" + gpsPermState + "/loc=" + gpsState + "]" });
  if(gpsLastErr.code===1){
    gpsState="denied"; gpsRenderStatus();   // 不覆盖 gpsPermState：诊断日志里要保留浏览器自己报的授权状态
    gpsScheduleRetry(GPS_DENY_RETRY_MS);
    return;
  }
  /* code=2/3 只是这一轮没算出结果，订阅原样保留 —— 但也不再是"无所谓的"：
   * 订阅可能已经死了，交给 gpsSupervise 按新鲜度决定是否重建。 */
  gpsFailStreak++;
  if(gpsLastFixTs===0) gpsState="retrying";
  gpsRenderStatus();
}
function startGps(force){
  if(!navigator.geolocation){ gpsLastErr={code:2,message:"浏览器不支持定位"}; gpsState="failed"; gpsRenderStatus(); return; }
  gpsQueryPermission();
  if(force){
    gpsStopAll(); gpsClearRetry(); gpsFailStreak=0; gpsLastErr=null;
    gpsWaitStartTs=Date.now(); gpsRecreateAt=0; gpsTickTs=Date.now();
    gpsStartWatch({ fresh:true });     // 手动重试一定要活坐标，不吃系统旧缓存
    return;
  }
  // 已有坐标、但订阅掉了（切后台/休眠后常见）：直接重建订阅，别重置已有位置
  if(gpsLat!==null){ gpsStartWatch(); return; }
  gpsState="locating"; gpsRenderStatus();
  if(!gpsWaitStartTs) gpsWaitStartTs=Date.now();
  gpsStartWatch();
}
function stopGps(){ gpsStopAll(); gpsClearRetry(); }

/* ---------- 经纬度 → 地址（后端高德逆地理编码，带浏览器缓存） ---------- */
// 缓存版本号：后端坐标转换算法变更时递增此值，旧缓存自动失效
var ADDR_CACHE_VERSION="v3";
var addrCache={};          // { "lat,lon": address }
var addrCacheLoaded=false;
var currentAddress="";     // 当前解析到的地址（供日志抬头和记录使用）
var lastAddrLat=null, lastAddrLon=null; // 最近一次成功解析地址的坐标
function loadAddrCache(){
  if(addrCacheLoaded) return;
  addrCacheLoaded=true;
  try{
    var ver=localStorage.getItem("qs_addr_cache_ver");
    // 版本不匹配则丢弃旧缓存（修复坐标偏移等问题后需更新版本号）
    if(ver!==ADDR_CACHE_VERSION){
      localStorage.removeItem("qs_addr_cache");
      localStorage.setItem("qs_addr_cache_ver", ADDR_CACHE_VERSION);
      addrCache={};
      return;
    }
    var raw=localStorage.getItem("qs_addr_cache");
    if(raw) addrCache=JSON.parse(raw)||{};
  }catch(e){ addrCache={}; }
}
function saveAddrCache(){
  try{ localStorage.setItem("qs_addr_cache", JSON.stringify(addrCache)); }catch(e){}
}
/* 经纬度保留 3 位小数做缓存键（约 100m），同一地点（含 GPS 抖动）复用同一地址 */
function addrCacheKey(lat,lon){ return lat.toFixed(3)+","+lon.toFixed(3); }
async function resolveAddress(lat,lon){
  if(lat==null||lon==null) return "";
  loadAddrCache();
  var key=addrCacheKey(lat,lon);
  if(addrCache[key]) return addrCache[key];
  try{
    var resp=await fetch(apiUrl("/api/regeo?lat="+lat+"&lon="+lon));
    var data=await resp.json();
    if(data.ok && data.address){
      addrCache[key]=data.address;
      saveAddrCache();
      return data.address;
    }
  }catch(e){
    console.warn("地址解析失败，稍后自动重试",e);
  }
  return "";   // 失败不落缓存：定时器会持续重试，直到拿到地址
}

/* ---------- 指纹 + 「上次定位」缓存 ----------
 * 同一浏览器、同一网络（服务端看到的客户端 IP 相同）视为同一场景：
 * 刷新页面先用上次的坐标/地址直接显示，再后台校准覆盖，
 * 避免每次刷新都去催系统定位（macOS 的 Wi-Fi 定位扫描有 5 分钟限流）。
 */
var gpsFp="", gpsCacheTs=0;
var GPS_CACHE_MAX_AGE_MS=30*60*1000;   // 垫底坐标最长沿用 30 分钟，过期就重新定位，不再无限期复用
function gpsFpCalc(client){
  var tz="";
  try{ tz=Intl.DateTimeFormat().resolvedOptions().timeZone||""; }catch(e){}
  var raw=[navigator.userAgent||"", navigator.platform||"",
    screen.width+"x"+screen.height, screen.colorDepth, tz,
    navigator.language||"", navigator.hardwareConcurrency||0, client||""].join("|");
  var h=5381;
  for(var i=0;i<raw.length;i++){ h=((h<<5)+h+raw.charCodeAt(i))|0; }
  return (h>>>0).toString(16);
}
function saveLastFix(){
  if(gpsLat===null||gpsLon===null) return;
  try{
    localStorage.setItem("qs_last_fix", JSON.stringify({
      fp:gpsFp||"", lat:gpsLat, lon:gpsLon, addr:currentAddress||"", ts:Date.now()
    }));
  }catch(e){}
}
function restoreLastFix(){
  try{
    var o=JSON.parse(localStorage.getItem("qs_last_fix")||"null");
    if(!o || !isFinite(o.lat) || !isFinite(o.lon)) return false;
    var ts=o.ts||0;
    /* 有效期：旧实现是"永久有效"，于是只要有历史坐标，刷新后先垫上一条昨天的坐标，
     * 而更新它的后台订阅早就死了 —— 用户看到的就是"定位不对、清缓存才恢复"。
     * 超过 30 分钟就不再当"上次定位"用，宁可先显示"定位中"。 */
    if(!ts || Date.now()-ts > GPS_CACHE_MAX_AGE_MS) return false;
    if(gpsFp && o.fp && o.fp!==gpsFp) return false;   // 换了浏览器/网络：不复用，重新定位
    gpsLat=o.lat; gpsLon=o.lon; gpsCacheTs=ts; gpsState="cached";
    gpsLastFixTs=0;                                   // 明确：这不是本次会话拿到的活坐标
    if(o.addr){ currentAddress=o.addr; lastAddrLat=o.lat; lastAddrLon=o.lon; }
    return true;
  }catch(e){ return false; }
}
function ageText(ts){
  var m=Math.round((Date.now()-ts)/60000);
  return m<1 ? "刚刚" : (m+" 分钟前");
}
/* 活坐标的年龄：秒级/分钟级都用中文说清楚，抬头要能看出"这个值到底新不新" */
function gpsAgeText(ts){
  var s=Math.round((Date.now()-ts)/1000);
  if(s<60) return "刚刚";
  if(s<3600) return Math.round(s/60)+" 分钟前";
  return (s/3600).toFixed(1).replace(/\.0$/,"")+" 小时前";
}

/* 两点间距离（米）：用于判断是否还在同一地点 */
function gpsDistanceM(lat1,lon1,lat2,lon2){
  var R=6371000, rad=Math.PI/180;
  var dLat=(lat2-lat1)*rad, dLon=(lon2-lon1)*rad;
  var a=Math.sin(dLat/2)*Math.sin(dLat/2)
      +Math.cos(lat1*rad)*Math.cos(lat2*rad)*Math.sin(dLon/2)*Math.sin(dLon/2);
  return 2*R*Math.asin(Math.sqrt(a));
}
function renderGpsLoc(addr){
  var logLoc=$("logLocText");
  if(!logLoc) return;
  // 坐标可能暂时为空（定位被重置/异步解析返回时已无坐标）：只显示地址，别抛 toFixed of null
  if(gpsLat==null || gpsLon==null){ if(addr) logLoc.textContent=addr; return; }
  var tail = "";
  if(gpsFixedCoords){
    tail = "　〔固定坐标〕";
  }else if(gpsLastFixTs===0){
    // 只有 localStorage 垫底的坐标：说清楚它是旧的、正在重新定位，不假装是当前值
    tail = "　〔上次定位"+(gpsCacheTs?" "+ageText(gpsCacheTs):"（时间未知）")+"，重新定位中〕";
  }else{
    var age = Date.now()-gpsLastFixTs;
    if(age > GPS_STALE_MS)          tail = "　〔坐标已 "+gpsAgeText(gpsLastFixTs)+"未更新，正在重连定位〕";
    else if(age > 120000)           tail = "　〔"+gpsAgeText(gpsLastFixTs)+"〕";
  }
  logLoc.textContent = (addr
    ? (addr+"（"+gpsLat.toFixed(5)+", "+gpsLon.toFixed(5)+"）")
    : (gpsLat.toFixed(5)+", "+gpsLon.toFixed(5))) + tail;
}

/* ---------- GPS 地址解析：结果渲染到日志区上方的位置抬头 ---------- */
var gpsAddrTimer=null, addrFailStreak=0, addrLoading=false;
async function refreshGpsAddress(){
  if(gpsLat==null||gpsLon==null) return;
  // 同一地点（位移 <200m）且已有地址：直接复用，不做重复逆地理编码
  if(currentAddress && lastAddrLat!==null &&
     gpsDistanceM(gpsLat,gpsLon,lastAddrLat,lastAddrLon)<200){
    renderGpsLoc(currentAddress);
    return;
  }
  // 已有一轮解析在飞就不再发起：watchPosition 每次回调都会调到这里，
  // 并发发起会让同一地点被转换好几次（公网访问时尤其明显）
  if(addrLoading) return;
  addrLoading=true;
  var lat0=gpsLat, lon0=gpsLon;
  try{
  var addr=await resolveAddress(lat0,lon0);
  if(gpsLat==null||gpsLon==null) return;     // await 期间坐标被重置：直接放弃这次渲染
  if(addr){
    addrFailStreak=0;
    currentAddress=addr;
    lastAddrLat=lat0; lastAddrLon=lon0;
    renderGpsLoc(addr);
    saveLastFix();                 // 地址也一起存，下次刷新可秒显
    return;
  }
  // 解析失败：继续由定时器重试；若已离上次解析点较远，先只显示坐标，避免显示旧地址
  var far=lastAddrLat!==null && gpsDistanceM(gpsLat,gpsLon,lastAddrLat,lastAddrLon)>=200;
  renderGpsLoc(far ? "" : currentAddress);
  // 连续失败就把"有坐标、但地址没解析出来"这件事写清楚，
  // 免得和"根本没拿到坐标"混在一起（两者排查方向完全不同）
  addrFailStreak++;
  if(addrFailStreak>=3){
    var el=$("logLocText");
    if(el) el.textContent = gpsLat.toFixed(5)+", "+gpsLon.toFixed(5)
      + "（已取得坐标，地址解析失败，自动重试中）";
  }
  }finally{ addrLoading=false; }
}
function updateGpsDisplay(){
  // 先巡检：订阅"还在"不可信，只有"最近有没有新坐标"可信（见 gpsSupervise 注释）
  gpsSupervise();
  // GPS 定位成功后启动地址解析定时器（结果显示在日志区上方，失败会自动重试直到成功）
  if(gpsLat!==null && gpsLon!==null && !gpsAddrTimer){
    gpsAddrTimer=setInterval(refreshGpsAddress,10000);
    refreshGpsAddress();
  } else if(gpsLat===null){
    gpsRenderStatus();   // 还没定位：持续显示「定位中 / 被拒 / 超时」的真实状态，不假装在工作
  }
}

/* —— 常驻初始化：首次用户交互即启动 GPS（音视频等点「开始监测」才开启）—— */
var alwaysOnInited=false;
function initAlwaysOn(){
  if(alwaysOnInited) return;
  alwaysOnInited=true;
  // 仅启动 GPS（定位不属于音视频，页面加载即可定位）
  // 麦克风/摄像头不在此开启，等用户点「开始监测」后才开启
  // 固定坐标兜底优先：浏览器定位长期不可用时，地址/取证标记照样要能用
  if(!applyFixedGps()) startGps();
  else updateGpsDisplay();
  gpsQueryPermission();          // 站点级授权状态：denied/prompt 时状态栏会直接指出来
  // 内网直连探测 + 指纹：先拿上次的定位结果垫上，真实定位在后台继续跑
  startNetInfo();
  withNetInfo(function(info){
    gpsFp = gpsFpCalc(info && info.client);
    if(!gpsFixedCoords && gpsLat===null && restoreLastFix()){
      renderGpsLoc(currentAddress||"");
      if(!gpsAddrTimer) gpsAddrTimer=setInterval(refreshGpsAddress,10000);
    }
  });
  setInterval(updateGpsDisplay, 1000);
  updateGpsDisplay();
}

/* ---------- 屏幕常亮 ---------- */
var wakeLockTimer=null, _wakeLockVisBound=false;
async function acquireWakeLock(){
  if(!("wakeLock" in navigator)){
    toast("⚠️当前浏览器不支持网页常亮，请在手机系统设置把自动锁屏设为「永不」或「充电时常亮」");
    return;
  }
  try{
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    if(wakeLockTimer) clearInterval(wakeLockTimer);
    // 浏览器节能可能自动释放 Wake Lock，每 60 秒重新获取一次，保证长时间运行不掉屏
    wakeLockTimer = setInterval(function(){
      if(document.visibilityState === 'visible'){
        navigator.wakeLock.request('screen').then(function(s){
          try{ if(wakeLockSentinel && wakeLockSentinel.release) wakeLockSentinel.release(); }catch(e){}
          wakeLockSentinel = s;
        }).catch(function(){});
      }
    }, 60000);
    // visibilitychange 只绑一次；旧实现每次「开始监测」都新增一个监听器，
    // 反复启停后同一事件会触发 N 次请求，WakeLock 句柄越积越多
    if(!_wakeLockVisBound){
      _wakeLockVisBound = true;
      document.addEventListener('visibilitychange', function(){
        if(document.visibilityState === 'visible' && running){
          navigator.wakeLock.request('screen').then(function(s){
            try{ if(wakeLockSentinel && wakeLockSentinel.release) wakeLockSentinel.release(); }catch(e){}
            wakeLockSentinel = s;
          }).catch(function(){});
        }
      });
    }
  }catch(err){
    toast("⚠️无法获取屏幕常亮："+err.message+"，请在系统设置把自动锁屏设为「永不」或「充电时常亮」");
    wakeLockSentinel=null;
  }
}
function releaseWakeLock(){
  if(wakeLockTimer){ clearInterval(wakeLockTimer); wakeLockTimer=null; }
  if(wakeLockSentinel && wakeLockSentinel.release){
    try{ wakeLockSentinel.release(); }catch(e){}
  }
  wakeLockSentinel=null;
}

/* ================= 前置摄像头录像：独立可播分片 + 实时上传 ================= */
var videoRecorder=null;
var videoChunks=[];
var segTimer=null;
var sessionTag="未命名", sessionStartTs=0, sessionStartStr="";
var segIndex=0, segUploaded=0, recording=false, sessionPeakDb=0;
var SEGMENT_MS = 30000; // 每 30 秒产出一个【完整独立可播】分片，实时上传，断网最多丢一段

function pickVideoMime(){
  var c=["video/webm;codecs=vp9,opus","video/webm;codecs=vp8,opus","video/webm"];
  for(var m of c){ if(window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m; }
  return "";
}

// 开启一段独立录制：stop() 产出一段完整可播 webm；若仍在录制则续开下一段
function beginSegment(stream){
  var mime = pickVideoMime();
  videoChunks = [];
  /* 段号与真实起止时刻在「开录 / 停止」那一刻固定下来。
   * 旧实现用 sessionStartTs + i*SEGMENT_MS 推算分片时间：每段 onstop 里都要 await 上传，
   * 所以"30 秒"的分片实际是 30 秒 + 上传耗时，误差逐段累积（跑一整夜能偏出几十分钟）。
   * 结果是回看页的分片时间、以及合并 MP4 左上角的时间水印，都整体落后于真实录制时刻。 */
  var myIndex = segIndex++;
  var segStartMs = Date.now();
  videoRecorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2500000 });
  videoRecorder.ondataavailable = function(e){ if(e.data && e.data.size>0) videoChunks.push(e.data); };
  videoRecorder.onerror = function(e){ toast("录像错误："+((e.error&&e.error.message)||e.message||"")); };
  videoRecorder.onstop = async function(){
    if(videoChunks.length){
      var blob = new Blob(videoChunks, {type: videoRecorder.mimeType || mime});
      await uploadSegment(blob, myIndex, segStartMs, Date.now());   // 等待本段上传完再续/收尾，保证数据完整
    }
    if(recording){ beginSegment(stream); }
    else { await doFinalize(); }       // 停止后：最后一段上传完才写元数据
  };
  videoRecorder.start();  // 不用时间片；stop() 产出完整独立文件
}

async function uploadSegment(blob, i, startMs, endMs){
  // 用真实起止时刻；只有调用方没给（旧调用路径）时才退回"会话开始+序号×段长"的估算
  var segStartMs = startMs || (sessionStartTs + i*SEGMENT_MS);
  var segEndMs = endMs || (segStartMs + SEGMENT_MS);
  var segStartStr = formatToFile(segStartMs);
  var segEndStr = formatToFile(segEndMs);
  // 上传加超时：旧实现只有一个裸 fetch，服务端/网络一旦挂住，
  // onstop 里的 await 永不返回 → 录像链就此中断（界面仍显示"录制中"但不产新段）
  var ctrl = ("AbortController" in window) ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function(){ try{ ctrl.abort(); }catch(e){} }, 30000) : null;
  try{
    var qs = apiUrl("/api/video/upload?deviceId="+encodeURIComponent(deviceId||"unknown")
      + "&tag="+encodeURIComponent(sessionTag)
      + "&start="+encodeURIComponent(sessionStartStr)
      + "&segStart="+encodeURIComponent(segStartStr)
      + "&segEnd="+encodeURIComponent(segEndStr)
      + "&segIndex="+i);
    var resp = await fetch(qs,{ method:"POST", headers:{"Content-Type":"application/octet-stream"},
                                body:blob, signal: ctrl ? ctrl.signal : undefined });
    if(!resp.ok) throw new Error("HTTP "+resp.status);
    segUploaded++;
  }catch(err){
    console.warn("分片上传失败", err);
    toast("⚠️分片上传失败，将丢该段");
  }finally{
    if(timer) clearTimeout(timer);
  }
  updateVideoStat();
}

async function doFinalize(){
  var endMs = Date.now();
  try{ // 写会话元数据（结束时间为年月日时分秒），后端据此合并 10 分钟 MP4
    await fetch(apiUrl("/api/video/finalize"),{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({deviceId:deviceId||"unknown", tag:sessionTag,
        start:sessionStartStr, end:formatToFile(endMs),
        startTs:sessionStartTs, endTs:endMs, segCount:segIndex,
        durationSec:((endMs-sessionStartTs)/1000).toFixed(1), peakDb:sessionPeakDb.toFixed(1)})});
  }catch(e){ console.warn("finalize失败",e); }
  updateVideoStat();
  toast("已停止录像，共上传 "+segUploaded+" 段");
}

async function startRecording(){
  if(!window.MediaRecorder){ toast("此设备浏览器不支持录像/样本录音（需 Safari iOS 14.5+），仅进行噪声监测"); return; }
  if(recording) return;
  try{
    if(!deviceId) deviceId = await getDeviceFingerprint();
    var stream = await ensureStream();
    sessionTag = getTag();                  // 界面标签（客厅/卧室…）
    sessionStartTs = Date.now();
    sessionStartStr = formatToFile(sessionStartTs);
    segIndex=0; segUploaded=0; sessionPeakDb=0;
    recording = true;
    beginSegment(stream);
    segTimer = setInterval(function(){     // 到点 roll 一段（stop→上传→续开）
      if(recording && videoRecorder && videoRecorder.state === "recording"){
        videoRecorder.stop();
      }
    }, SEGMENT_MS);
    $("sessionId").textContent="会话：["+sessionTag+"] 开始 "+sessionStartStr+" · 指纹："+deviceId.slice(0,12);
    updateVideoStat();
    toast("录像已开启（标签:"+sessionTag+"），每 "+SEGMENT_MS/1000+" 秒一段独立可播分片实时上传");
  }catch(err){ toast("录像启动失败："+(err&&err.message)); }
}
async function stopRecording(){
  if(!recording || !videoRecorder) return;
  recording = false;
  if(segTimer){ clearInterval(segTimer); segTimer=null; }
  try{
    if(videoRecorder.state !== "inactive") videoRecorder.stop();
    else doFinalize();   // 极少情况下上一段刚结束、尚未开新段，直接收尾
  }catch(e){ doFinalize(); }
  updateVideoStat();
}
function updateVideoStat(){
  var d = recording ? ((Date.now()-sessionStartTs)/1000).toFixed(0) : "0";
  $("videoStat").textContent=(recording?"录制中 ":"未录制 ")+segUploaded+" 段 · "+d+"s";
}

// 拆掉整条音频分析链（只碰音频，不动媒体流）
function resetAudioAnalysis(){
  if(audioCtx){ try{ audioCtx.close(); }catch(e){} }
  audioCtx=null; analyser=null; micData=null;
  // 一并解引用样本录音链节点：否则旧 AudioContext 的节点仍被全局引用，
  // 再次启动时若建图失败，sampleDest 会指向一条已关闭的 destination
  sampleSrc=null; sampleGain=null; sampleHp=null; sampleComp=null; sampleDest=null;
  try{ if(peakWorklet && peakWorklet.disconnect) peakWorklet.disconnect(); }catch(e){}
  try{ if(peakProc && peakProc.disconnect) peakProc.disconnect(); }catch(e){}
  peakWorklet=null; peakWorkletSink=null; peakProc=null; peakMeterTried=false; fastPeakDb=0;
}

// 停止监测：释放摄像头/麦克风轨道，preview 停止出画面
function releaseStream(){
  if(combinedStream){
    combinedStream.getTracks().forEach(function(t){ try{ t.stop(); }catch(e){} });
    combinedStream = null;
  }
  var pv=$("preview");
  if(pv) pv.srcObject = null;
  soundLive = false;
  $("dSound").className = "dot";
  var st=$("sSound"); if(st){ st.textContent="已停止"; st.className="gstate"; }
  resetAudioAnalysis();
  gGauge.f=0; gGauge.c="#22D3EE"; gGauge.t="--";
  try{ drawArc($("gSound"),0,"#22D3EE","--"); }catch(e){}
}

/* ---------- 主控制：噪声监测 + 视频录制（点「开始监测」同时启动两者） ---------- */
var startPending=false, stopPending=false;
async function startMonitor(){
  if(running || startPending) return;
  startPending=true;
  autoMarkDay();    // 手动或自动，只要今天启动过就记下来：避免 11:00–13:00 的兜底检查把手动停掉的采集又拉起来
  initAlwaysOn();   // 确保 GPS 已启动（麦克风/摄像头由下方 ensureStream 在点击后开启）
  acquireWakeLock(); resetOverSession(); resetSustainGuard();
  noiseFloorDb=30; noiseFloorSamples=0; noiseFloorSum=0; calArr=[]; postSessionCooldownTs=0;
  fallTs=null; trigPendingTs=0; trigPendingPeak=0;
  var _hc=new Date().getHours(); noiseFloorCalSec = (_hc>=1 && _hc<6) ? 10 : 2;  // 凌晨 1-6 点 10s 校准，白天快速 2s
  try{
    await ensureStream();
    if(stopPending){ stopPending=false; startPending=false; toast("已取消启动"); return; }
    running=true;
    var wantVideo = !($("videoOpt") && !$("videoOpt").checked) && !audioOnlyMode;   // 默认勾选=录视频；摄像头不可用时只采集麦克风
    $("btnStart").textContent = wantVideo ? "监测+录像中 · 停止" : "监测中 · 停止";
    $("btnStart").className="btn red";
    if(audioCtx) audioCtx.resume();
    if(wantVideo) await startRecording(); // 默认录视频；去勾选则跳过视频录制
    startRingRecording();                 // 启动样本录音缓存，噪声样本含触发前一段
    liveLoop();
  }catch(err){ toast("启动失败："+((err&&err.message)||"请检查 HTTPS 与权限")); }
  startPending=false;
}
async function stopMonitor(){
  if(startPending){ stopPending=true; return; }   // 启动中：标记取消，等启动流程自行退出
  running=false;
  $("btnStart").textContent="开始监测";
  $("btnStart").className="btn primary";
  if(recording) await stopRecording();            // 录像随监测一并停止
  else if(videoRecorder && videoRecorder.state==="recording") videoRecorder.stop();
  await closeAndSaveSession();
  stopRingRecording();                             // 停止滑块缓存录音
  releaseWakeLock();                                // 释放屏幕常亮，监测停止后可正常休眠
  releaseStream();                                  // 停止监测即释放麦克风/摄像头，回到未开启音视频的状态
  // 注意：不调用 stopGps()，GPS 持续运行，经纬度在停止监测后仍持续显示
}

/* ---------- 日志渲染 ---------- */
/* 播放函数 _loadAudioBuffer/playRawAudio/playClearAudio/playBoostAudio 已抽到
 * js/player.js（顶层全局函数，index.html 先于本文件加载）。本文件的行内 onclick
 * 直接调用全局函数；exportHtmlReport 用它们的 toString() 自包含嵌入导出报告。 */

/* 表格最多渲染多少行：每条有录音的记录都会实例化一个 <audio>，
 * Safari 的媒体元素很重，300 行整表重绘会造成明显的卡顿与内存占用。 */
var LOG_MAX_RENDER = 120;
/* 批量删除的选中集合：{ "时间戳": true }。只放内存，刷新即清空——
 * 避免"上次选中没删干净、下次进来又删一批"这种误删。 */
var logSel = {};
function logSelCount(){ return Object.keys(logSel).length; }
function updateDelSelUI(){
  var n = logSelCount();
  var btn = $("btnDelSel");
  if(btn){
    btn.textContent = "删除选中 (" + n + ")";
    btn.disabled = n === 0;
  }
  var all = $("logChkAll");
  if(all){
    var b = $("logBody");
    var rows = b ? b.querySelectorAll("tr[data-ts]") : [];
    var total = rows.length, on = 0;
    for(var i=0;i<rows.length;i++){ if(rows[i].querySelector(".row-chk") && rows[i].querySelector(".row-chk").checked) on++; }
    all.checked = total > 0 && on === total;
    all.indeterminate = on > 0 && on < total;
  }
}
function setAllRowsSelected(on){
  var b = $("logBody");
  if(!b) return;
  var rows = b.querySelectorAll("tr[data-ts]");
  for(var i=0;i<rows.length;i++){
    var tr = rows[i], chk = tr.querySelector(".row-chk"), ts = tr.getAttribute("data-ts");
    if(!chk) continue;
    chk.checked = on;
    if(on) logSel[ts] = true; else delete logSel[ts];
  }
  updateDelSelUI();
}

function buildLogRow(r){
  var tr=document.createElement("tr");
  tr.className="alarm";
  if(r && r.timeTs!=null) tr.setAttribute("data-ts", String(r.timeTs));
  // 地址 + 经纬度作为悬停提示（行内不再单列经纬度）
  var locTip = r.address ? (r.address+"（"+r.lat+", "+r.lon+"）") : ((r.lat!=null?r.lat:"--")+", "+(r.lon!=null?r.lon:"--"));
  tr.innerHTML=
    '<td class="chk-cell"><input type="checkbox" class="row-chk" aria-label="选择这条日志"></td>'+
    '<td title="📍 '+locTip.replace(/"/g,'&quot;')+'">'+(r.timeText||"--")+'</td>'+
    '<td>'+(r.tag||"--")+'</td>'+
    '<td>'+(r.durationSec||"N/A")+'s</td>'+
    '<td>'+r.peakDb+'</td>'+
    '<td class="au"></td>'+
    '<td><button type="button" class="au-btn del-btn">删除</button></td>';
  // 音频直接引用服务器 audio 目录的 URL（不读 IndexedDB / base64），点按钮才 fetch 播放
  tr.querySelector(".au").innerHTML = auCellHtml(r);
  var btn = tr.querySelector(".del-btn");
  if(btn) btn.addEventListener("click", function(){ delLog(r.timeTs); });
  var chk = tr.querySelector(".row-chk");
  if(chk){
    chk.checked = !!logSel[String(r.timeTs)];
    chk.addEventListener("change", function(){
      if(chk.checked) logSel[String(r.timeTs)] = true;
      else delete logSel[String(r.timeTs)];
      updateDelSelUI();
    });
  }
  return tr;
}

function renderLog(){
  $("logCnt").textContent=logArr.length+" 条";
  var b=$("logBody");
  b.innerHTML="";
  if(!logArr.length){ b.innerHTML='<tr><td colspan="7" class="empty">尚无记录。</td></tr>'; return; }
  var frag=document.createDocumentFragment();
  var n=Math.min(logArr.length, LOG_MAX_RENDER);
  for(var i=0;i<n;i++) frag.appendChild(buildLogRow(logArr[i]));
  if(logArr.length>n){
    var foot=document.createElement("tr");
    foot.innerHTML='<td colspan="7" class="empty">仅显示最近 '+n+' 条（共 '+logArr.length+
      ' 条，导出 HTML 报告含全部记录）</td>';
    frag.appendChild(foot);
  }
  b.appendChild(frag);
  updateDelSelUI();
}

/* 新增一条：只插入首行，不整表重绘（旧实现每条都要重建 300 行 + 300 个 <audio>） */
function prependLogRow(rec){
  var b=$("logBody");
  if(!b) return;
  var first=b.firstChild;
  // 清掉"尚无记录"占位行
  if(first && first.classList && first.classList.contains("empty")) b.innerHTML="";
  b.insertBefore(buildLogRow(rec), b.firstChild);
  $("logCnt").textContent=logArr.length+" 条";
  while(b.children.length > LOG_MAX_RENDER){ b.removeChild(b.lastChild); }
}

/* 上传完成后就地更新该行的录音单元格（避免重绘整表） */
function updateLogRowAudio(rec){
  var b=$("logBody");
  if(!b || !rec || rec.timeTs==null) return;
  var tr=b.querySelector('tr[data-ts="'+String(rec.timeTs)+'"]');
  if(!tr) return;
  var cell=tr.querySelector(".au");
  if(cell) cell.innerHTML=auCellHtml(rec);
}

function removeLogRow(ts){
  var b=$("logBody");
  if(!b) return;
  var tr=b.querySelector('tr[data-ts="'+String(ts)+'"]');
  if(tr && tr.parentNode) tr.parentNode.removeChild(tr);
  $("logCnt").textContent=logArr.length+" 条";
  if(!logArr.length) renderLog();
}
// 依据记录的音频状态渲染录音列：有 URL → 只留「5倍音量播放」；否则显示上传中/失败/无
// 2026-12-09：按用户要求隐藏原生 <audio> 播放器与「原始播放 / 降噪清晰播放」，录音列只保留一个按钮
function auCellHtml(r){
  if(r && r.audio && /^(\/|https?:)/.test(r.audio)){
    var u=r.audio, js=u.replace(/\\/g,'\\\\').replace(/'/g,"\\'");
    var dur = String(r.durationSec||"").replace(/[^0-9.]/g, "");
    return '<button type="button" class="au-btn au-ico" title="5倍音量播放" onclick="playBoostAudio(\''+js+'\',\''+dur+'\')">🔊</button>';
  }
  if(r && r._uploadErr) return '<span style="color:#c00;font-size:11px">上传失败</span>';
  if(r && r._pending) return '<span class="muted" title="录音已缓存在本机，服务端恢复后自动补传，不影响继续使用">待上传（已缓存）</span>';
  if(r && r._noAudio) return '<span class="muted" title="检测到事件，但当时没有可用样本">无样本</span>';
  if(r && r.audio === "") return '<span class="muted">上传中…</span>';
  return '<span class="muted">—</span>';
}

/* 批量删除：一次请求删掉全部选中项，后端同步删记录、音频文件与旧版 HTML 里的行 */
async function delLogSelected(){
  var tsArr = Object.keys(logSel);
  if(!tsArr.length){ toast("先勾选要删除的日志"); return; }
  var n = tsArr.length;
  if(!confirm("确定删除选中的 "+n+" 条日志？\n删除后会进入后台「回收站」，管理员可以恢复；录音文件同步移出。")) return;
  var btn = $("btnDelSel");
  if(btn){ btn.disabled = true; btn.textContent = "删除中…"; }
  var okResp = false, respCount = 0;
  try{
    var r = await fetch(apiUrl("/api/log/del"), {
      method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ timeTsList: tsArr })
    });
    var j = await r.json();
    okResp = !!(j && j.ok);
    respCount = (j && j.count) || 0;
  }catch(e){
    console.warn("批量删除后端日志失败", e);
  }
  // 前端同步移除（后端失败也移除，避免界面与已删文件长期不一致；失败会有 toast 提示）
  var del = {};
  tsArr.forEach(function(t){ del[String(t)] = true; });
  logArr = logArr.filter(function(x){ return !del[String(x.timeTs)]; });
  logSel = {};
  saveLog(); renderLog(); updateDelSelUI();
  if(okResp) toast("已删除 "+n+" 条（后端清理 "+respCount+" 项）");
  else toast("已从界面移除 "+n+" 条，但后端删除请求失败，请检查服务端");
}

async function delLog(ts){
  if(ts==null) return;
  if(!confirm("确定删除这条日志？\n删除后会进入后台「回收站」，管理员可以恢复。")) return;
  try{ await fetch(apiUrl("/api/log/del"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({timeTs:String(ts)})}); }
  catch(e){ console.warn("删除后端日志失败", e); }
  logArr = logArr.filter(function(x){ return x.timeTs !== ts; });
  if(outboxMem[String(ts)]) outboxDrop(ts, false);   // 用户主动删了这条，缓存队列里也别再补传
  saveLog(); removeLogRow(ts);
  toast("已删除该条日志");
}

async function exportHtmlReport(){
  if(!logArr.length){ toast("暂无日志可导出"); return; }
  // 音频直接引用服务器 audio 目录（不内嵌 base64），报告体积小、不占浏览器内存
  var reportTitle="传感器噪声监测报告 "+new Date().toLocaleString();
  var rows="";
  for(var i=0;i<logArr.length;i++){
    var rec=logArr[i];
    var au = (rec.audio && /^(\/|https?:)/.test(rec.audio)) ? rec.audio : "";
    if(au && au.charAt(0)==="/") au = (location.origin||"") + au;   // 导出文件可能在别处打开，补全绝对地址
    var audioHtml = au
      ? `<button class="au-ico" title="5倍音量播放" onclick="playBoostAudio('${au}','${rec.durationSec||""}')">🔊</button>`
      : '<span style="color:#888">无录音片段</span>';
    var locTip = rec.address ? (rec.address+"（"+rec.lat+", "+rec.lon+"）") : ((rec.lat!=null?rec.lat:"--")+", "+(rec.lon!=null?rec.lon:"--"));
    rows += `<tr style="border-bottom:#ccc 1px solid;">
  <td style="padding:6px 8px" title="📍 ${locTip.replace(/"/g,'&quot;')}">${rec.timeText}</td>
  <td style="padding:6px 8px">${rec.tag||"--"}</td>
  <td style="padding:6px 8px">${rec.durationSec||"N/A"} s</td>
  <td style="padding:6px 8px">${rec.peakDb} dB</td>
  <td style="padding:6px 8px">${audioHtml}</td>
</tr>
`;
  }
  var htmlOut=`<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${reportTitle}</title>
<style>body{font-family:system-ui,monospace;padding:16px;background:#f8f8f8;color:#111;}
h2{margin-bottom:12px;}table{border-collapse:collapse;width:100%;font-size:12px;}
th{background:#222;color:#fff;padding:8px;text-align:left;}td{background:#fff;}img{max-width:100%;}
tbody tr:nth-child(even) td{background:#fffacd;}tbody tr:hover td{background:#ffe97a!important;}
audio{vertical-align:middle;}button{padding:3px 6px;font-size:11px;cursor:pointer;}
.au-ico{padding:1px 5px;font-size:13px;line-height:1.4;margin-right:3px;}
</style>
<script>
var _decodeAudio = ${_decodeAudio.toString()};
var _nativeFallback = ${_nativeFallback.toString()};
var _loadAudioBuffer = ${_loadAudioBuffer.toString()};
var playRawAudio = ${playRawAudio.toString()};
var playClearAudio = ${playClearAudio.toString()};
var playBoostAudio = ${playBoostAudio.toString()};
</script>
</head><body><h2>${reportTitle}</h2>
<p>当前阈值：&gt;${thr} dB；最小记录时长：${MIN_RECORD_SEC}s；录像分片见后台 /review.html</p>
<p style="background:#eef;padding:6px 10px;border-radius:4px;font-size:13px;">📍 位置：${currentAddress||"--"}（${gpsLat!=null?gpsLat.toFixed(5):"--"}, ${gpsLon!=null?gpsLon.toFixed(5):"--"}）</p>
<table><thead><tr><th>触发时间</th><th>标签</th><th>持续秒数</th><th>峰值dB</th><th>噪声录音</th></tr></thead>
<tbody>${rows}</tbody></table></body></html>`;
  var blob=new Blob([htmlOut],{type:"text/html;charset=utf-8"});
  var a=document.createElement("a");
  a.href=URL.createObjectURL(blob);
  a.download="噪声监测报告_"+new Date().toISOString().slice(0,10)+".html";
  document.body.appendChild(a); a.click(); a.remove();
  toast("已导出 HTML 报告，"+logArr.length+" 条");
}

/* ---------- 事件 ---------- */
$("btnStart").addEventListener("click", async function(){
  if(running){ await stopMonitor(); toast("监测与录像已停止"); } else await startMonitor();
});
$("btnClear").addEventListener("click", function(){
  if(logSelCount() > 0){ logSel = {}; }
  logArr=[]; resetOverSession();
  Object.keys(outboxMem).forEach(function(k){ outboxDrop(k, false); });   // 清空日志同步清空待上传缓存
  saveLog(); renderLog(); updateDelSelUI(); toast("日志已清空");
});
(function(){
  var all = $("logChkAll");
  if(all) all.addEventListener("change", function(){ setAllRowsSelected(all.checked); });
  var del = $("btnDelSel");
  if(del) del.addEventListener("click", function(){ delLogSelected(); });
  updateDelSelUI();
})();
$("btnExport").addEventListener("click", exportHtmlReport);

// 波形图 x 轴悬停：鼠标移动时显示该位置对应的年月日 时分秒 与分贝值
// 用 rAF 合并高频 mousemove，避免一次拖动触发几十次整幅重绘
(function(){
  var sc=$("scope"), rafId=0;
  function queueDraw(){
    if(rafId) return;
    rafId = requestAnimationFrame(function(){ rafId=0; drawScope(); });
  }
  if(sc){
    sc.addEventListener("mousemove", function(e){
      var r=sc.getBoundingClientRect();
      hoverX=e.clientX - r.left;
      if(hoverX<0) hoverX=-1; else if(hoverX>r.width) hoverX=r.width;
      queueDraw();
    });
    sc.addEventListener("mouseleave", function(){ hoverX=-1; queueDraw(); });
  }
})();

setInterval(function(){
  var el=$("sssb"); if(el) el.textContent="实时声波 - "+formatFullTime(new Date());
},1000);

function toast(msg){
  var t=$("toast"); t.textContent=msg; t.className="toast show";
  clearTimeout(t._h); t._h=setTimeout(function(){ t.className="toast"; },2600);
}

// “录视频”勾选状态 → 控制视频区显示。只隐藏视频画面/标题/统计，保留 .set（含“录视频”复选框）始终可操作
function syncVideoArea(){
  var wantVideo = $("videoOpt") ? $("videoOpt").checked : true;
  var z=$("videoZone"); if(!z) return;
  var secs=z.querySelectorAll(".z-h,#preview,.meta");
  for(var i=0;i<secs.length;i++) secs[i].style.display = wantVideo ? "" : "none";
}
// 录像标签/选项自动记忆：与设备指纹绑定，永久保存；指纹就绪后回填
function applyMem(){
  if(!deviceId) return;
  try{
    var _ti=$("tagInput"); if(_ti){
      var _sv=localStorage.getItem("qs_video_tag_"+deviceId);
      if(_sv){ _ti.value=_sv; }
      else { var _old=localStorage.getItem("qs_video_tag"); if(_old){ _ti.value=_old; localStorage.setItem("qs_video_tag_"+deviceId,_old); localStorage.removeItem("qs_video_tag"); } }
    }
    var _vt=$("videoOpt"); if(_vt){
      var _mv=localStorage.getItem("qs_video_"+deviceId);
      if(_mv!=null){ _vt.checked = (_mv === "1"); }
      else {
        var _old=localStorage.getItem("qs_novideo_"+deviceId);
        if(_old!=null){ _vt.checked = (_old !== "1"); localStorage.removeItem("qs_novideo_"+deviceId); }
        else { _vt.checked = true; }   // 默认录视频
      }
    }
    var _gc=$("dbGapCb"), _gi=$("dbGapIn");
    if(_gc && _gi){
      var _gv=localStorage.getItem("qs_gapcb_"+deviceId);
      if(_gv!=null) _gc.checked = (_gv === "1");
      var _gn=parseInt(localStorage.getItem("qs_gapval_"+deviceId),10);
      if(!isNaN(_gn)) _gi.value=_gn;
    }
    syncVideoArea();
  }catch(e){}
}
(function(){
  var _ti=$("tagInput");
  if(_ti) _ti.addEventListener("input", function(){
    if(deviceId) try{ localStorage.setItem("qs_video_tag_"+deviceId, _ti.value.trim()); }catch(e){}
  });
  var _vt=$("videoOpt");
  if(_vt) _vt.addEventListener("change", function(){
    if(deviceId) try{ localStorage.setItem("qs_video_"+deviceId, _vt.checked ? "1":"0"); }catch(e){}
    syncVideoArea();
  });
  var _gc2=$("dbGapCb"), _gi2=$("dbGapIn");
  if(_gc2 && _gi2){
    var saveGap=function(){
      if(deviceId) try{ localStorage.setItem("qs_gapcb_"+deviceId, _gc2.checked?"1":"0"); localStorage.setItem("qs_gapval_"+deviceId, _gi2.value||"6"); }catch(e){}
    };
    _gc2.addEventListener("change", saveGap);
    _gi2.addEventListener("input", saveGap);
  }
  if(deviceId) applyMem();
  else getDeviceFingerprint().then(applyMem);
})();

// 录音保存音量×5：服务端开关（所有设备共用），保存时直接覆盖为放大后的版本
(function(){
  var cb=$("boostCb");
  if(!cb) return;
  fetch(apiUrl("/api/config"),{cache:"no-store"})
    .then(function(r){ return r.json(); })
    .then(function(d){ if(d && d.ok && typeof d.audioBoost5x==="boolean") cb.checked=d.audioBoost5x; })
    .catch(function(){});   // 读不到就保持页面默认（开启）
  cb.addEventListener("change", function(){
    var want=cb.checked;
    cb.disabled=true;
    fetch(apiUrl("/api/config"),{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({audioBoost5x:want})
    })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if(!d || !d.ok) throw new Error((d && d.err) || "保存失败");
      cb.checked=!!d.audioBoost5x;
      toast(cb.checked ? "录音保存音量×5 已开启" : "录音保存恢复原音量");
    })
    .catch(function(e){ cb.checked=!want; toast("⚠️设置保存失败："+e.message); })
    .then(function(){ cb.disabled=false; });
  });
})();

// 初始化：计算设备指纹、绘制空表
getDeviceFingerprint().then(function(id){
  deviceId=id;
  var fpEl=$("devFp");
  if(fpEl) fpEl.textContent="设备指纹："+id.slice(0,12)+"…";
});
drawArc($("gSound"),0,"#22D3EE","--"); gGauge.f=0; gGauge.c="#22D3EE"; gGauge.t="--";
drawScope();
window.addEventListener("resize", function(){
  drawArc($("gSound"), gGauge.f, gGauge.c, gGauge.t); // 始终随窗口缩放重绘，保证 gSound 撑满并等比例放大
  if(soundLive) computeDb();
  drawScope();
});

// —— 首次用户交互即启动 GPS（定位）——
// 麦克风/摄像头不提前开启，等用户点「开始监测」后才请求权限
function _onFirstInteraction(){
  initAlwaysOn();
  document.removeEventListener("click", _onFirstInteraction);
  document.removeEventListener("touchstart", _onFirstInteraction);
  document.removeEventListener("keydown", _onFirstInteraction);
}
document.addEventListener("click", _onFirstInteraction);
document.addEventListener("touchstart", _onFirstInteraction);
document.addEventListener("keydown", _onFirstInteraction);

// 位置抬头可点击重试（定位失败时不用刷新页面）
(function(){
  var bar=$("logLocBar");
  if(!bar) return;
  bar.style.cursor="pointer";
  bar.addEventListener("click", function(){
    if(gpsFixedCoords) return;                       // 固定坐标模式：点了也没有意义
    // 只有「坐标已经过期」才需要手动重连；旧实现是只要有坐标就 return，导致旧坐标根本点不动
    var fresh = gpsLastFixTs>0 && (Date.now()-gpsLastFixTs) <= GPS_STALE_MS;
    if(fresh) return;
    gpsFailStreak=0; gpsLastErr=null; gpsState="locating";
    gpsRenderStatus();
    startGps(true);                        // startGps(force) 内部会撤掉旧订阅/重试定时器，并强制拿活坐标
  });
})();

/* ---------- 每天定时自动开始采集（时间可手工输入，默认 11:00） ----------
 * 采集用的是浏览器的 MediaRecorder，只有页面开着才会录 —— 这个定时器只在「页面已打开」时生效。
 * Safari 会把后台标签页的 setTimeout 节流到分钟级，因此除了精确闹钟，
 * 还有一个 60 秒的兜底检查：到点之后、且今天还没启动过就补启动一次；
 * 补启动窗口 = 设定时刻起 2 小时内，避免半夜打开页面突然开始录制。 */
var AUTO_KEY = "qs_auto_1100", AUTO_TIME_KEY = "qs_auto_1100_time", AUTO_LAST_KEY = "qs_auto_1100_last";
var AUTO_DEFAULT_TIME = "11:00", AUTO_CATCHUP_MIN = 120;     // 到点后 2 小时内允许补启动
var autoHH = 11, autoMM = 0, autoTimeBad = false;
var autoAlarmTimer = null, autoTickTimer = null, autoInFlight = false;

function autoPad(n){ return (n < 10 ? "0" : "") + n; }
function autoFmt(){ return autoPad(autoHH) + ":" + autoPad(autoMM); }
function autoParseTime(str){
  var m = /^(\d{1,2}):(\d{2})$/.exec(String(str == null ? "" : str).trim());
  if(!m) return null;
  var h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
  if(!(h >= 0 && h <= 23 && mi >= 0 && mi <= 59)) return null;
  return { h: h, m: mi };
}
/* 读取保存的时间；非法/缺失一律回落到默认 11:00 */
function autoLoadTime(){
  var raw = null, t = null;
  try{ raw = localStorage.getItem(AUTO_TIME_KEY); }catch(e){}
  t = autoParseTime(raw);
  if(!t){ t = autoParseTime(AUTO_DEFAULT_TIME); autoTimeBad = !!(raw && raw.trim()); }
  autoHH = t.h; autoMM = t.m;
  var el = $("autoTime");
  if(el) el.value = autoFmt();
  return t;
}
function autoSetTime(str){
  var t = autoParseTime(str);
  if(!t) return false;
  autoHH = t.h; autoMM = t.m; autoTimeBad = false;
  try{ localStorage.setItem(AUTO_TIME_KEY, autoFmt()); }catch(e){}
  return true;
}
function autoEnabled(){ try{ return localStorage.getItem(AUTO_KEY) === "1"; }catch(e){ return false; } }
function autoSetEnabled(on){ try{ localStorage.setItem(AUTO_KEY, on ? "1" : "0"); }catch(e){} }
function autoDayStr(d){ return d.getFullYear() + "-" + autoPad(d.getMonth() + 1) + "-" + autoPad(d.getDate()); }
function autoLastDay(){ try{ return localStorage.getItem(AUTO_LAST_KEY) || ""; }catch(e){ return ""; } }
function autoMarkDay(){ try{ localStorage.setItem(AUTO_LAST_KEY, autoDayStr(new Date())); }catch(e){} }
function autoNextRunAt(){
  var now = new Date();
  var t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), autoHH, autoMM, 0, 0);
  if(t.getTime() <= now.getTime()) t = new Date(t.getTime() + 86400000);
  return t;
}
function autoHint(text, cls){
  var el = $("autoHint"); if (!el) return;
  el.textContent = text || "";
  el.className = "auto-hint" + (cls ? " " + cls : "");
}
function autoRenderIdleHint(){
  if(!autoEnabled()){ autoHint(autoTimeBad ? "时间格式无效，已回落到 " + autoFmt() : ""); return; }
  if(autoTimeBad){ autoHint("时间格式无效，已回落到 " + autoFmt() + "｜页面需保持打开", "err"); return; }
  var t = autoNextRunAt(), now = new Date();
  var mins = Math.round((t - now) / 60000);
  var when = autoDayStr(t) === autoDayStr(now) ? "今天" : "明天";
  autoHint("已开启｜下次自动开始：" + when + " " + autoFmt() + "（约 " + Math.floor(mins / 60) + " 小时 " + (mins % 60) + " 分后）", "on");
}
async function autoTrigger(why){
  if(autoInFlight || running || startPending) return false;
  autoInFlight = true;
  autoMarkDay();                                  // 先记日子，避免兜底检查重复触发
  try{
    await startMonitor();
  }catch(e){
    console.warn("自动开始失败", e);
  }
  autoInFlight = false;
  if(running){
    toast(autoFmt() + " 自动开始采集已启动");
    autoHint("已自动启动｜今天 " + autoFmt() + " 已开始采集", "on");
    return true;
  }
  // 失败最常见的原因：麦克风/摄像头权限需要一次人工点击授权（Safari 尤其严格）
  autoHint("自动启动失败：需在页面点一次「开始监测」授权麦克风/摄像头，之后自动启动才会生效", "err");
  toast("自动启动失败，请手动点一次「开始监测」授权");
  return false;
}
/* 兜底检查（每分钟一次，也用于刷新提示文案） */
function autoTick(){
  if(!autoEnabled()) return;
  var now = new Date();
  if(running || startPending || autoInFlight){ autoRenderIdleHint(); return; }
  var nowMin = now.getHours() * 60 + now.getMinutes();
  var startMin = autoHH * 60 + autoMM;
  if(autoLastDay() !== autoDayStr(now) && nowMin >= startMin && nowMin < startMin + AUTO_CATCHUP_MIN){
    autoTrigger("tick");
    return;
  }
  autoRenderIdleHint();
}
function autoSchedule(){
  if(autoAlarmTimer){ clearTimeout(autoAlarmTimer); autoAlarmTimer = null; }
  if(!autoEnabled()){ autoRenderIdleHint(); return; }
  // 精确闹钟：等到下一个 设定时刻（秒级 00）。机器休眠/标签页被节流时由 autoTick 兜底。
  var wait = Math.max(1000, autoNextRunAt().getTime() - Date.now());
  autoAlarmTimer = setTimeout(function(){
    autoAlarmTimer = null;
    autoTrigger("alarm");
    autoSchedule();
  }, wait);
  autoRenderIdleHint();
}
/* 勾选后立刻申请一次麦克风权限再释放：Safari 的 getUserMedia 需要一次用户手势，
 * 提前在这个手势里把权限拿到，到点时无人值守的自动启动才不会被权限挡住。
 * 只申请音频，不点亮摄像头指示灯。 */
function primeMicPermission(){
  try{
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.resolve(false);
    return navigator.mediaDevices.getUserMedia({
      audio:{ echoCancellation:false, noiseSuppression:false, autoGainControl:false }
    }).then(function(s){
      s.getTracks().forEach(function(t){ try{ t.stop(); }catch(e){} });
      return true;
    }).catch(function(){ return false; });
  }catch(e){ return Promise.resolve(false); }
}
function initAutoStart(){
  var chk = $("optAuto1100"); if(!chk) return;
  autoLoadTime();                 // 先把时间填进输入框（默认 11:00）
  chk.checked = autoEnabled();
  chk.addEventListener("change", function(){
    autoSetEnabled(chk.checked);
    autoSchedule();
    if(chk.checked){
      autoHint("已开启｜页面需保持打开，" + autoFmt() + " 前打开即可自动开始", "on");
      primeMicPermission().then(function(ok){
        if(!autoEnabled()) return;
        if(ok) autoHint("麦克风权限已就绪｜页面保持打开，" + autoFmt() + " 会自动开始采集", "on");
        else autoHint("麦克风权限未授予：自动启动会被拦住，请先点一次「开始监测」授权", "err");
      });
      autoTick();                 // 若此刻已到点且今天未启动，1 分钟内会补启动
    }
  });
  var tin = $("autoTime");
  if(tin){
    var commit = function(){
      var before = autoFmt();
      if(autoSetTime(tin.value)){
        if(tin.value !== autoFmt()) tin.value = autoFmt();   // 统一成 HH:MM
        autoSchedule();
        if(autoEnabled()) autoTick();
      }else{
        // 输入非法（空/残缺）：回落到上一次有效值，不改变调度
        autoHint("时间格式无效（应为 HH:MM），已保持 " + before, "err");
        tin.value = before;
      }
    };
    tin.addEventListener("change", commit);
    tin.addEventListener("blur", commit);
    tin.addEventListener("keydown", function(e){ if(e.key === "Enter"){ commit(); tin.blur(); } });
  }
  if(autoEnabled()) autoSchedule();
  if(!autoTickTimer) autoTickTimer = setInterval(autoTick, 60000);
  document.addEventListener("visibilitychange", function(){
    if(document.visibilityState === "visible" && autoEnabled()) autoTick();
  });
}
initAutoStart();

/* ================= 同账号多终端远程控制 =================
 * 每台终端一个稳定 deviceId（存 localStorage），每 4 秒心跳一次：
 *   上行：本机状态（是否在监测、标签、当前 dB、峰值）
 *   下行：服务端返回"发给我的指令"（start/stop/ping）→ 执行 → ack 回报结果
 * 只走服务端中转，不做 P2P：双方多在 NAT 后，P2P 要 STUN/TURN，收益不值当。
 * 指令有 120 秒有效期，终端离线期间下的指令不会在上线后突然执行。 */
var DEV_POLL_MS = 4000;
var devTimer = null, devBusy = false, devIdCache = "";
var devLastList = [];

function qsDeviceId(){
  if(devIdCache) return devIdCache;
  var k = "qs_dev_id";
  try{
    var v = localStorage.getItem(k);
    if(!v || !/^[A-Za-z0-9_-]{8,40}$/.test(v)){
      v = "dev_" + Math.random().toString(36).slice(2,10) + Date.now().toString(36).slice(-4);
      localStorage.setItem(k, v);
    }
    devIdCache = v;
  }catch(e){ devIdCache = "dev_" + Math.random().toString(36).slice(2,12); }
  return devIdCache;
}

function devPlatformName(){
  var ua = navigator.userAgent || "";
  var os = "未知系统";
  if(/iPhone|iPod/.test(ua)) os = "iPhone";
  else if(/iPad/.test(ua)) os = "iPad";
  else if(/Android/.test(ua)) os = "Android";
  else if(/Macintosh/.test(ua)) os = "Mac";
  else if(/Windows/.test(ua)) os = "Windows";
  else if(/Linux/.test(ua)) os = "Linux";
  var br = "浏览器";
  if(/Edg\//.test(ua)) br = "Edge";
  else if(/Chrome\//.test(ua) && !/Edg\//.test(ua)) br = "Chrome";
  else if(/Safari\//.test(ua) && !/Chrome\//.test(ua)) br = "Safari";
  else if(/Firefox\//.test(ua)) br = "Firefox";
  return os + " · " + br;
}

function devStateSnapshot(){
  var st = {
    monitoring: !!running,
    tag: ($("tagInput") && $("tagInput").value) ? $("tagInput").value : "",
    uptime: (running && overSession && overSession.startTs) ? Math.round((Date.now()-overSession.startTs)/1000) : 0,
    version: "20261211a"
  };
  try{
    var live = (typeof DB !== "undefined" && DB) ? DB.value : null;   // DB.value = 当前实时 dB
    if(typeof live === "number" && isFinite(live)) st.db = Math.round(live*10)/10;
  }catch(e){}
  try{
    if(overSession && overSession.peakDb > 0) st.peak = Math.round(overSession.peakDb*10)/10;
  }catch(e){}
  return st;
}

function devSend(url, body){
  return fetch(apiUrl(url), {
    method:"POST", cache:"no-store",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify(body || {})
  }).then(function(r){
    if(r.status === 401) throw new Error("unauth");
    return r.json().catch(function(){ return {ok:false}; });
  });
}

/* 执行服务端下发的指令：start/stop/ping */
function devRunCmd(c){
  var cmd = c && c.cmd, args = (c && c.args) || {};
  function done(ok, text){
    devSend("/api/devices/ack", {deviceId: qsDeviceId(), results:[{id:c.id, ok:ok, result:text}]}).catch(function(){});
  }
  try{
    if(cmd === "start"){
      if(args && args.tag){
        var ti = $("tagInput");
        if(ti && !ti.value) ti.value = String(args.tag).slice(0,24);
      }
      if(running){ done(true, "已在监测中，无需重复启动"); return; }
      var ok = typeof startMonitor === "function";
      if(!ok){ done(false, "本机没有监测能力"); return; }
      startMonitor();
      setTimeout(function(){
        done(!!running, running ? "已开始监测" : "启动失败或被权限拦截，请在本机查看提示");
        devBeat();
      }, 2500);
    }else if(cmd === "stop"){
      if(!running){ done(true, "本来就未在监测"); return; }
      stopMonitor();
      setTimeout(function(){
        done(!running, running ? "停止命令已发出但仍在运行" : "已停止监测");
        devBeat();
      }, 2000);
    }else if(cmd === "ping"){
      done(true, "在线 · " + devPlatformName());
    }else{
      done(false, "未知指令");
    }
  }catch(err){
    done(false, "执行异常：" + ((err && err.message) || err));
  }
}

/* 单次心跳：上报自己 + 收指令 + 拿到其他终端清单 */
function devBeat(){
  if(devBusy) return Promise.resolve();
  devBusy = true; devLastBeatTs = Date.now();
  return devSend("/api/devices/beat", {
    deviceId: qsDeviceId(),
    name: devPlatformName(),
    platform: devPlatformName(),
    state: devStateSnapshot()
  }).then(function(res){
    devBusy = false;
    if(!res || !res.ok) return;
    var cmds = res.cmds || [];
    for(var i=0;i<cmds.length;i++) devRunCmd(cmds[i]);
    devRender(res.devices || [], res.onlineSec || 15);
  }).catch(function(err){
    devBusy = false;
    if(err && err.message === "unauth") devStopPolling();
  });
}

function devFmtAgo(tsText){
  if(!tsText) return "从未上线";
  var t = Date.parse(String(tsText).replace(/-/g,"/"));
  if(isNaN(t)) return tsText;
  var s = Math.max(0, Math.round((Date.now()-t)/1000));
  if(s < 60) return s + " 秒前";
  if(s < 3600) return Math.round(s/60) + " 分钟前";
  return Math.round(s/3600) + " 小时前";
}

function devCmdText(lc){
  if(!lc) return "";
  var nm = {start:"开始监测", stop:"停止监测", ping:"探活"}[lc.cmd] || lc.cmd;
  if(!lc.acked) return "⏳ " + nm + "（等待对方响应）";
  return (lc.ok ? "✅ " : "⚠️ ") + nm + "：" + (lc.result || (lc.ok ? "成功" : "失败"));
}

/* 渲染其他终端清单（多选框 + 状态 + 最近指令结果） */
function devRender(list, onlineSec){
  devLastList = list || [];
  var box = $("devList");
  if(!box) return;
  var prev = {};
  var old = box.querySelectorAll("input[data-dev]");
  for(var i=0;i<old.length;i++) prev[old[i].dataset.dev] = old[i].checked;
  box.innerHTML = "";
  if(!list || !list.length){
    box.innerHTML = '<div class="dev-empty">还没有其它终端。用同一账号在别的手机/电脑打开本页，它们会自动出现在这里。</div>';
    devUpdateBtn();
    devSetCnt(0, 0);
    devSyncEntry(0, 0);
    return;
  }
  var onlineN = 0;
  list.forEach(function(d){
    if(d.online) onlineN++;
    var row = document.createElement("label");
    row.className = "dev-row" + (d.online ? "" : " off");
    var st = d.state || {};
    var stat = st.monitoring ? "监测中" : "待机";
    var bits = [stat];
    if(st.db != null) bits.push(st.db + " dB");
    if(st.tag) bits.push(st.tag);
    var ck = document.createElement("input");
    ck.type = "checkbox"; ck.className = "dev-ck"; ck.dataset.dev = d.deviceId;
    ck.checked = !!prev[d.deviceId];
    row.appendChild(ck);
    var main = document.createElement("span");
    main.className = "dev-main";
    main.innerHTML = '<b>' + (d.ip || "未知 IP") + '</b>' +
      '<span class="dev-sub">' + (d.platform || "") + (d.name && d.name !== d.platform ? " · " + d.name : "") + '</span>' +
      '<span class="dev-st' + (d.online ? "" : " gray") + '">' + (d.online ? "● 在线" : "○ 离线 · " + devFmtAgo(d.lastSeen)) + '</span>' +
      '<span class="dev-run">' + bits.join(" · ") + '</span>' +
      (devCmdText(d.lastCmd) ? '<span class="dev-res">' + devCmdText(d.lastCmd) + '</span>' : "");
    row.appendChild(main);
    box.appendChild(row);
  });
  devSetCnt(list.length, onlineN);
  devUpdateBtn();
  devSyncEntry(list.length, onlineN);
}

/* 顶部入口与浮动图层：没有其他终端就整块藏起来（没有可操作对象时按钮毫无意义） */
var rfOpen = false;
function devSyncEntry(total, onlineN){
  var nav = $("navRemote");
  if(nav) nav.hidden = !total;
  var dot = $("remoteDot");
  if(dot) dot.className = "dot-live" + (onlineN ? " on" : "");
  var bd = $("remoteBadge");
  if(bd) bd.textContent = String(onlineN || total || 0);
  if(!total && rfOpen) rfClose();
}
function rfOpenPanel(){
  var f = $("remoteFloat"), m = $("rfMask");
  if(!f) return;
  rfOpen = true;
  f.hidden = false; if(m) m.hidden = false;
  document.body.classList.add("rf-on");
  var c = $("btnRemoteStart");
  if(c) c.focus({preventScroll:true});
}
function rfClose(){
  var f = $("remoteFloat"), m = $("rfMask");
  rfOpen = false;
  if(f) f.hidden = true;
  if(m) m.hidden = true;
  document.body.classList.remove("rf-on");
  var nav = $("navRemote");
  if(nav && !nav.hidden) nav.focus({preventScroll:true});
}

function devSetCnt(n, onlineN){
  var el = $("devCnt");
  if(el) el.textContent = n ? (onlineN + "/" + n + " 台在线") : "0 台";
}

function devSelected(){
  var box = $("devList"); if(!box) return [];
  var out = [];
  var cks = box.querySelectorAll("input[data-dev]");
  for(var i=0;i<cks.length;i++) if(cks[i].checked) out.push(cks[i].dataset.dev);
  return out;
}

function devUpdateBtn(){
  var n = devSelected().length;
  var b1 = $("btnRemoteStart"), b2 = $("btnRemoteStop"), b3 = $("btnRemotePing");
  if(b1) b1.disabled = !n;
  if(b2) b2.disabled = !n;
  if(b3) b3.disabled = !n;
}

function devSendCmd(cmd){
  var targets = devSelected();
  if(!targets.length){ toast("先勾选要控制的终端"); return; }
  var nm = {start:"开始监测", stop:"停止监测", ping:"探活"}[cmd] || cmd;
  if(cmd !== "ping" && !confirm("确认让选中的 " + targets.length + " 台终端" + nm + "？")) return;
  devSend("/api/devices/command", {deviceId: qsDeviceId(), cmd: cmd, targets: targets, args:{}})
    .then(function(r){
      if(r && r.ok){
        toast("已下发：" + nm + " · " + r.queued + " 台（对方 4 秒内响应）");
        setTimeout(devBeat, 1500);
        setTimeout(devBeat, 5000);
      }else{
        toast("下发失败：" + ((r && r.err) || "未知错误"));
      }
    })
    .catch(function(){ toast("下发失败：网络不可用"); });
}

var devLastBeatTs = 0;
function devStartPolling(){
  if(devTimer) return;
  devBeat();
  devTimer = setInterval(function(){
    // 前台 4 秒一次；后台标签页降频到约 15 秒一次（既不省掉在线状态，也别让手机白耗电）
    var gap = (document.visibilityState === "hidden") ? 15000 : DEV_POLL_MS;
    if(Date.now() - devLastBeatTs < gap - 500) return;
    devBeat();
  }, 2000);
}
function devStopPolling(){
  if(devTimer){ clearInterval(devTimer); devTimer = null; }
}

function initRemotePanel(){
  var b1 = $("btnRemoteStart"), b2 = $("btnRemoteStop"), b3 = $("btnRemotePing"), b4 = $("btnRemoteRefresh");
  if(!b1) return;
  b1.addEventListener("click", function(){ devSendCmd("start"); });
  b2.addEventListener("click", function(){ devSendCmd("stop"); });
  if(b3) b3.addEventListener("click", function(){ devSendCmd("ping"); });
  if(b4) b4.addEventListener("click", function(){
    fetch(apiUrl("/api/devices?deviceId=" + encodeURIComponent(qsDeviceId())), {cache:"no-store"})
      .then(function(r){ return r.json(); })
      .then(function(j){ if(j && j.ok) devRender(j.devices || [], j.onlineSec || 15); })
      .catch(function(){});
  });
  var nav = $("navRemote");
  if(nav) nav.addEventListener("click", function(){ rfOpen ? rfClose() : rfOpenPanel(); });
  var x = $("rfClose");
  if(x) x.addEventListener("click", rfClose);
  var mask = $("rfMask");
  if(mask) mask.addEventListener("click", rfClose);
  document.addEventListener("keydown", function(e){ if(e.key === "Escape" && rfOpen) rfClose(); });
  var box = $("devList");
  if(box) box.addEventListener("change", devUpdateBtn);
  document.addEventListener("visibilitychange", function(){
    if(document.visibilityState === "visible") devBeat();
  });
  devStartPolling();
}
initRemotePanel();

/* 供控制台/自动化调试：查看本机 deviceId、当前列表、直接勾选与下发 */
window.qsRemote = {
  deviceId: qsDeviceId,
  beat: devBeat,
  list: function(){ return devLastList; },
  select: function(ids){
    var box = $("devList"); if(!box) return 0;
    var set = {}; (ids || []).forEach(function(x){ set[String(x)] = 1; });
    var cks = box.querySelectorAll("input[data-dev]"), n = 0;
    for(var i=0;i<cks.length;i++){ cks[i].checked = !!set[cks[i].dataset.dev]; if(cks[i].checked) n++; }
    devUpdateBtn();
    return n;
  },
  send: devSendCmd,
  open: rfOpenPanel,
  close: rfClose
};

})();
