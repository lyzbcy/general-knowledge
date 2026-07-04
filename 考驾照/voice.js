/* ===== 后台语音磨耳模块 voice.js =====
 * 跨页复用：在 <body> 末尾引入 <script src="voice.js"></script>
 * 页面用 <div id="voiceBar"></div> 挂载点，或自动注入。
 * 朗读文本来源：所有 [data-tts] 元素的文本，按 DOM 顺序组成播放队列。
 *
 * 关键工程处理（基于调研）：
 *  1. 分句队列：把长文本切成 ≤200 字小段，前一段 onend 触发下一段，规避 Chrome 32k/15s 截断
 *  2. 15s 保活 hack：14s 周期 pause()+resume() 对抗 Chrome 静默截断
 *  3. 静音 audio 保活：循环静音 buffer 保持音频会话（对抗后台节流）
 *  4. 进度持久化：localStorage 记录段落 index，刷新续播
 *  5. 移动端降级：检测后提示
 */
(function () {
  "use strict";
  if (window.VoicePlayer) return; // 防重复加载

  // ---- 工具 ----
  function $(id) { return document.getElementById(id); }
  function isMobile() {
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || window.innerWidth < 768;
  }
  // 把长文本按句号/问号/感叹号/换行 切成 ≤maxLen 的小段
  function chunk(text, maxLen) {
    maxLen = maxLen || 200;
    var out = [];
    // 先按换行和句末标点拆
    var parts = text.replace(/\s+/g, " ").split(/(?<=[。！？!?\n])|(?<=；)|(?<=，且)/);
    var buf = "";
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p) continue;
      if ((buf + p).length <= maxLen) {
        buf += p;
      } else {
        if (buf) out.push(buf.trim());
        // 单段过长强制硬切
        while (p.length > maxLen) { out.push(p.slice(0, maxLen)); p = p.slice(maxLen); }
        buf = p;
      }
    }
    if (buf) out.push(buf.trim());
    return out.filter(Boolean);
  }

  // ---- 静音 audio 保活（Web Audio 生成，不引外部文件）----
  var keepAliveCtx = null, keepAliveSrc = null;
  function startKeepAlive() {
    try {
      if (!keepAliveCtx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        keepAliveCtx = new AC();
      }
      if (keepAliveCtx.state === "suspended") keepAliveCtx.resume();
      if (!keepAliveSrc) {
        // 生成 0.1 秒静音 buffer 循环
        var buffer = keepAliveCtx.createBuffer(1, 4410, 44100);
        keepAliveSrc = keepAliveCtx.createBufferSource();
        keepAliveSrc.buffer = buffer;
        keepAliveSrc.loop = true;
        keepAliveSrc.connect(keepAliveCtx.destination);
        keepAliveSrc.start();
      }
    } catch (e) { /* 静默失败，不影响主功能 */ }
  }
  function stopKeepAlive() {
    try {
      if (keepAliveSrc) { keepAliveSrc.stop(); keepAliveSrc = null; }
      if (keepAliveCtx) { keepAliveCtx.suspend(); }
    } catch (e) {}
  }

  // ---- 主对象 ----
  var VP = {
    chunks: [],   // 所有待播段落
    idx: 0,       // 当前段落
    state: "idle", // idle | playing | paused
    rate: 1.0,
    voiceURI: null,
    key: "",      // localStorage key（每页不同）
    keepTimer: null
  };

  // 从页面收集朗读文本
  function collectChunks() {
    var nodes = document.querySelectorAll("[data-tts]");
    var all = [];
    nodes.forEach(function (n) {
      var t = (n.getAttribute("data-tts") || n.innerText || "").trim();
      if (t && t !== "1") all.push(t); // data-tts="1" 表示"朗读自身内容"
    });
    // 如果没有 data-tts，回退：朗读所有 .tts-fallback
    if (!all.length) {
      document.querySelectorAll(".tts-source").forEach(function (n) { all.push(n.innerText.trim()); });
    }
    // 拼接后整体分句
    var full = all.join("\n");
    VP.chunks = chunk(full, 200);
    VP.idx = 0;
  }

  // 估算总时长（分钟）：按 rate 调整，中文约 200 字/分钟
  function estMinutes() {
    var chars = VP.chunks.reduce(function (s, c) { return s + c.length; }, 0);
    return Math.round(chars / (200 * VP.rate));
  }

  // ---- 播放控制 ----
  function loadVoices() {
    return speechSynthesis.getVoices().filter(function (v) {
      return /zh|cmn/i.test(v.lang);
    });
  }

  function speakChunk(i) {
    if (i >= VP.chunks.length) { stop(true); return; }
    VP.idx = i;
    saveProgress();
    updateUI();

    var u = new SpeechSynthesisUtterance(VP.chunks[i]);
    u.lang = "zh-CN";
    u.rate = VP.rate;
    var voices = loadVoices();
    if (VP.voiceURI) {
      var v = voices.filter(function (x) { return x.voiceURI === VP.voiceURI; })[0];
      if (v) u.voice = v;
    } else if (voices.length) {
      u.voice = voices[0];
    }
    u.onend = function () {
      if (VP.state === "playing") speakChunk(VP.idx + 1);
    };
    u.onerror = function () {
      if (VP.state === "playing") { setTimeout(function () { speakChunk(VP.idx + 1); }, 150); }
    };
    // Chrome 中文二次播放 bug 规避：先 cancel 再 speak
    speechSynthesis.cancel();
    setTimeout(function () { speechSynthesis.speak(u); }, 30);
  }

  function play() {
    if (!VP.chunks.length) collectChunks();
    if (!VP.chunks.length) { alert("本页没有可朗读内容。"); return; }
    if (VP.state === "paused") {
      VP.state = "playing";
      speechSynthesis.resume();
      startKeepAlive(); startKeepTimer();
      updateUI();
      return;
    }
    VP.state = "playing";
    startKeepAlive(); startKeepTimer();
    // 从记录的 idx 续播（若到末尾则从头）
    if (VP.idx >= VP.chunks.length) VP.idx = 0;
    speakChunk(VP.idx);
  }
  function pause() {
    VP.state = "paused";
    speechSynthesis.pause();
    stopKeepTimer();
    updateUI();
  }
  function stop(finished) {
    VP.state = "idle";
    speechSynthesis.cancel();
    stopKeepTimer(); stopKeepAlive();
    if (finished) { VP.idx = 0; saveProgress(); }
    updateUI();
  }

  // 15s 保活 hack
  function startKeepTimer() {
    stopKeepTimer();
    VP.keepTimer = setInterval(function () {
      if (speechSynthesis.speaking && !speechSynthesis.paused) {
        speechSynthesis.pause();
        speechSynthesis.resume();
      }
    }, 14000);
  }
  function stopKeepTimer() {
    if (VP.keepTimer) { clearInterval(VP.keepTimer); VP.keepTimer = null; }
  }

  // 进度持久化
  function saveProgress() {
    if (!VP.key) return;
    try { localStorage.setItem(VP.key, VP.idx + "/" + VP.chunks.length); } catch (e) {}
  }
  function loadProgress() {
    if (!VP.key) return 0;
    try {
      var s = localStorage.getItem(VP.key);
      if (s) { var parts = s.split("/"); return parseInt(parts[0], 10) || 0; }
    } catch (e) {}
    return 0;
  }

  // ---- UI ----
  function updateUI() {
    var total = VP.chunks.length;
    var cur = VP.idx + (VP.state === "idle" ? 0 : 1);
    var prog = $("vpProgress"), stat = $("vpStatus"), playBtn = $("vpPlay"), barFill = $("vpBarFill");
    if (prog) prog.textContent = total ? (cur + " / " + total + " 段") : "—";
    if (stat) {
      var min = estMinutes();
      var done = total ? Math.round(VP.idx / total * min) : 0;
      stat.textContent = VP.state === "playing" ? ("▶ 正在朗读 · 预估剩余 " + Math.max(0, min - done) + " 分钟")
        : VP.state === "paused" ? "⏸ 已暂停" : ("⏹ 共 " + min + " 分钟语音 · 点播放开始磨耳");
    }
    if (barFill && total) barFill.style.width = (VP.idx / total * 100) + "%";
    if (playBtn) playBtn.textContent = VP.state === "playing" ? "⏸ 暂停" : (VP.state === "paused" ? "▶ 继续" : "▶ 播放");
  }

  // 注入播放器 UI
  function injectUI() {
    if ($("voiceBar")) return;
    var bar = document.createElement("div");
    bar.id = "voiceBar";
    bar.className = "voice-bar";
    bar.innerHTML =
      '<div class="vp-head"><span class="vp-icon">🎧</span><b>语音磨耳</b>' +
        '<span class="vp-status" id="vpStatus">⏹ 就绪</span></div>' +
      '<div class="vp-progress"><div class="vp-bar"><div class="vp-bar-fill" id="vpBarFill"></div></div>' +
        '<span class="vp-prog" id="vpProgress">—</span></div>' +
      '<div class="vp-controls">' +
        '<button id="vpPlay" class="vp-btn vp-play">▶ 播放</button>' +
        '<button id="vpStop" class="vp-btn">⏹ 停止</button>' +
        '<label class="vp-speed">速度<select id="vpRate">' +
          '<option value="0.8">0.8×</option><option value="1" selected>1.0×</option><option value="1.2">1.2×</option></select></label>' +
        '<label class="vp-voice">语音<select id="vpVoice"></select></label>' +
      '</div>' +
      '<div class="vp-tip" id="vpTip"></div>';
    document.body.appendChild(bar);

    // 事件
    $("vpPlay").addEventListener("click", function () { VP.state === "playing" ? pause() : play(); });
    $("vpStop").addEventListener("click", function () { stop(false); });
    $("vpRate").addEventListener("change", function (e) {
      VP.rate = parseFloat(e.target.value);
      updateUI();
      if (VP.state === "playing") { speechSynthesis.cancel(); speakChunk(VP.idx); }
    });
    $("vpVoice").addEventListener("change", function (e) { VP.voiceURI = e.target.value; });

    // 移动端提示
    if (isMobile()) {
      $("vpTip").innerHTML = '⚠️ 手机端后台播放受限。建议<b>用电脑 Chrome/Edge</b>获得最佳磨耳体验，或保持本页面前台不锁屏。';
    }
  }

  function refreshVoiceList() {
    var sel = $("vpVoice");
    if (!sel) return;
    var voices = loadVoices();
    sel.innerHTML = voices.length
      ? voices.map(function (v) { return '<option value="' + v.voiceURI + '">' + v.name + '</option>'; }).join("")
      : '<option value="">（未找到中文语音）</option>';
  }

  // ---- 初始化 ----
  function init(opts) {
    opts = opts || {};
    VP.key = opts.key || ("tts_" + location.pathname);
    if (!('speechSynthesis' in window)) {
      // 不支持
      var nb = document.createElement("div");
      nb.className = "voice-bar voice-nosupport";
      nb.innerHTML = '<div class="vp-head">🎧 你的浏览器不支持语音朗读，请用 Chrome / Edge。</div>';
      document.body.appendChild(nb);
      return;
    }
    injectUI();
    collectChunks();
    VP.idx = loadProgress();
    if (VP.idx >= VP.chunks.length) VP.idx = 0;
    refreshVoiceList();
    speechSynthesis.onvoiceschanged = refreshVoiceList;
    updateUI();
  }

  window.VoicePlayer = { init: init, play: play, pause: pause, stop: stop };
})();
