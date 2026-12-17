/* ============================================================
  * 微信消息存档（3.7.66）
 * ------------------------------------------------------------
 * 不读网站自己的 messages 表。数据来源是用户上传到云盘（私有桶
 * cloud_drive）的「微信聊天导出 JSON」，像微信 PC 一样按会话查看。
 *
 * 支持的 JSON 结构（wxn_export_all / 常见微信导出器）：
 *   { wxid, nick_name, exported_at,
 *     chats: [{ username, name, message_count }],
 *     messages: [{ chat, sender_name, sender_id, type, type_code,
 *                  content, create_time, sort_seq }] }
 * 也兼容只有 messages 数组、没有 chats 的情况。
 *
 * 隐私：文件本身存在私有桶，读取走 drive-download 服务端签名（10 分钟），
 *      签名 URL 用反代域名替换，国内可达。全程不落第三方。
 * ============================================================ */
(function () {
  'use strict';

  var A = null;
  var ALL_FILES = [];        // 云盘全部文件（用于定位同目录的媒体包文件）
  var SOURCES = [];          // 云盘里的 .json 文件 [{name, path, size, created_at}]
  var currentPath = '';      // 当前选中的存档文件路径
  var data = null;           // 解析后的 JSON
  var chatList = [];         // [{username, name, count, last_at, last_msg}]
  var currentChat = '';
  var myWxid = '';

  /* ---------------- 媒体包（本地图片/表情） ----------------
   * 云盘里可以额外放一套「媒体包」：media_index.json（明文 JSON）
   * + media_shard_00.json.gz、media_shard_01.json.gz …（gzip 的 JSON，
   * 每个分片形如 {md5:{e:扩展名,d:base64}}）。媒体包是可选的：
   * 索引缺失或分片加载失败都退回 CDN / 占位文字，不影响聊天阅读。 */
  var MEDIA_INDEX = null;        // media_index.json 解析结果 {shards, items}
  var MEDIA_SHARDS = {};         // 已解码分片 {分片号: {md5:{e,d}}}
  var MEDIA_SHARD_PENDING = {};  // 正在加载的分片 Promise
  var MEDIA_BASE = '';           // 当前存档所在目录（object_path 前缀）

  function dirOf(p) {
    var s = String(p || '');
    var i = s.lastIndexOf('/');
    return i < 0 ? '' : s.slice(0, i + 1);
  }
  function shardFileName(idx) {
    var n = String(idx);
    while (n.length < 2) n = '0' + n;
    return 'media_shard_' + n + '.json.gz';
  }
  // 云盘清单里找同目录同名文件（服务端若给文件名加前缀也能对上）
  function findDriveFile(dir, fileName) {
    for (var i = 0; i < ALL_FILES.length; i++) {
      var f = ALL_FILES[i];
      if (String(f.file_name) === fileName && dirOf(f.object_path) === dir) return f.object_path;
    }
    return '';
  }
  function mediaIndexPath() {
    return findDriveFile(MEDIA_BASE, 'media_index.json') || (MEDIA_BASE + 'media_index.json');
  }
  function mediaShardPath(idx) {
    var fn = shardFileName(idx);
    return findDriveFile(MEDIA_BASE, fn) || (MEDIA_BASE + fn);
  }
  function mimeOfExt(ext) {
    var e = String(ext || '').toLowerCase();
    if (e === 'jpg' || e === 'jpeg') return 'image/jpeg';
    if (e === 'png') return 'image/png';
    if (e === 'gif') return 'image/gif';
    if (e === 'webp') return 'image/webp';
    if (e === 'bmp') return 'image/bmp';
    return '';                       // wxgf 等容器格式不是可直接显示的图片
  }
  function mediaEntry(md5) {
    if (!MEDIA_INDEX || !MEDIA_INDEX.items) return null;
    var it = MEDIA_INDEX.items[String(md5 || '')];
    return (it && typeof it === 'object') ? it : null;
  }
  function mediaExt(md5) {
    var e = mediaEntry(md5);
    return e ? String(e.e || '').toLowerCase() : '';
  }
  // 走和存档一样的下载通道（drive-download + 签名 URL），按魔数自动判断 gzip
  async function fetchDriveText(path) {
    var r = await act('drive-download', { paths: [path] });
    var u = r && r.urls && r.urls[path];
    if (!u) throw new Error('下载地址获取失败');
    var buf = await fetchArchiveBlob(u);
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('浏览器太旧不支持解压，请用新版 Chrome/Edge');
      var stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
      return await new Response(stream).text();
    }
    return new TextDecoder().decode(buf);
  }
  // 分片懒加载：第一次用到才下载，下载后缓存住
  function loadShard(idx) {
    var key = String(idx);
    if (MEDIA_SHARDS[key]) return Promise.resolve(MEDIA_SHARDS[key]);
    if (MEDIA_SHARD_PENDING[key]) return MEDIA_SHARD_PENDING[key];
    var p = fetchDriveText(mediaShardPath(idx)).then(function (txt) {
      var j = JSON.parse(txt);
      MEDIA_SHARDS[key] = (j && typeof j === 'object') ? j : {};
      delete MEDIA_SHARD_PENDING[key];
      return MEDIA_SHARDS[key];
    }).catch(function (e) {
      delete MEDIA_SHARD_PENDING[key];
      throw e;
    });
    MEDIA_SHARD_PENDING[key] = p;
    return p;
  }
  // 载入索引（可选，失败不影响阅读）；索引到位后重绘一次，让本地媒体生效
  async function loadMediaIndex() {
    if (!MEDIA_BASE) return;
    try {
      var j = JSON.parse(await fetchDriveText(mediaIndexPath()));
      if (!j || !j.items) throw new Error('索引格式不对');
      MEDIA_INDEX = j;
    } catch (e) {
      MEDIA_INDEX = null;
    }
    if (currentChat && data) openChat(currentChat);
  }

  function byId(id) { return document.getElementById(id); }
  function client() { if (!A && typeof supabaseClient !== 'undefined') A = supabaseClient; return A; }
  function esc(s) {
    if (typeof escapeHtml === 'function') return escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function sess() {
    try { return (typeof dmSession === 'function' ? dmSession() : '') || localStorage.getItem('chat_dm_session') || ''; } catch (e) { return ''; }
  }
  function act(action, payload) {
    if (typeof window.callServerAction !== 'function') return Promise.reject(new Error('主程序尚未加载'));
    return window.callServerAction(null, action, Object.assign({ session: sess() }, payload || {}));
  }
  function grad(name) {
    try { if (typeof hashGradient === 'function') return hashGradient(name || '?'); } catch (e) {}
    var h = 0; for (var i = 0; i < String(name).length; i++) h = (h * 31 + String(name).charCodeAt(i)) % 360;
    return 'linear-gradient(135deg, hsl(' + h + ',58%,58%), hsl(' + ((h + 40) % 360) + ',58%,48%))';
  }
  function avatar(name) {
    return '<span class="message-avatar" style="background:' + grad(name) + ';color:#fff;">' + esc(String(name || '?').slice(0, 1)) + '</span>';
  }
  function isMe(senderName, senderId) {
    // 导出 JSON 的 nick_name/wxid 是机主；群聊里 sender_name 可能与 nick_name 一致
    if (data && data.nick_name && senderName === data.nick_name) return true;
    if (data && data.wxid && String(senderId) === String(data.wxid)) return true;
    return false;
  }
  /* 统一北京时间（Asia/Shanghai）：不看设备时区，避免非 +8 设备整体偏移 */
  function bjP(sec) {
    var d = new Date(Number(sec) * 1000);
    if (isNaN(d.getTime())) return null;
    try {
      var fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
      });
      var o = {};
      fmt.formatToParts(d).forEach(function (p) { if (p.type !== 'literal') o[p.type] = p.value; });
      return { y: +o.year, mo: +o.month, da: +o.day, h: +o.hour, mi: +o.minute };
    } catch (e) { return null; }
  }
  function fmtTime(sec) {
    var p = bjP(sec);
    if (!p) return '';
    return String(p.h).padStart(2, '0') + ':' + String(p.mi).padStart(2, '0');
  }
  function fmtDay(sec) {
    var p = bjP(sec);
    if (!p) return '';
    var nowP = bjP(Date.now() / 1000);
    if (!nowP) return p.y + '-' + String(p.mo).padStart(2, '0') + '-' + String(p.da).padStart(2, '0');
    if (p.y === nowP.y && p.mo === nowP.mo && p.da === nowP.da) return '今天';
    var yP = bjP((Date.now() - 86400000) / 1000);
    if (yP && p.y === yP.y && p.mo === yP.mo && p.da === yP.da) return '昨天';
    return p.y + '-' + String(p.mo).padStart(2, '0') + '-' + String(p.da).padStart(2, '0');
  }

  /* 剥掉 content 里的 "wxid:\n" 前缀；处理系统消息模板、XML 卡片，提取可读文本 */
  function cleanContent(m) {
    var s = String(m.content || '');
    var nl = s.indexOf('\n');
    if (nl > 0 && /^[A-Za-z0-9_@-]{4,60}$/.test(s.slice(0, nl))) s = s.slice(nl + 1);
    var code = Number(m.type_code || 0);
    var type = String(m.type || '');

    // 系统消息：从 CDATA 模板里抠出第一条可读文案
    if (type === '系统消息' || code === 10000) {
      var tpl = s.match(/<!\[CDATA\[([^\]]{2,200})\]\]>/);
      if (tpl) {
        var txt = tpl[1].replace(/\$[^$]+\$/g, '某某').trim();
        if (txt && !/^[\s]*$/.test(txt)) return txt;
      }
      return '[系统消息]';
    }
    // XML 卡片（文件/链接/公告）：抠 <datadesc> 或 <title>
    if (s.indexOf('<?xml') === 0 || s.indexOf('<msg') === 0) {
      var desc = s.match(/<datadesc>([\s\S]*?)<\/datadesc>/);
      if (desc) return '[卡片] ' + desc[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim().slice(0, 300);
      var title = s.match(/<title>([\s\S]*?)<\/title>/);
      if (title) return '[链接] ' + title[1].trim().slice(0, 120);
      return '[' + (type || '卡片') + ']';
    }
    return s;
  }

  function isImage(m) { return String(m.type) === '图片' || Number(m.type_code) === 3; }
  function isVoice(m) { return String(m.type) === '语音' || Number(m.type_code) === 34; }
  function isVideo(m) { return String(m.type) === '视频' || Number(m.type_code) === 43; }
  function isSticker(m) { return String(m.type) === '动画表情' || Number(m.type_code) === 47 || Number(m.type_code) === 49; }
  function isSystem(m) { return String(m.type) === '系统消息' || Number(m.type_code) === 10000; }

  /* ---------------- 载入云盘里的 JSON 文件列表 ---------------- */
  async function refreshSources() {
    var sel = byId('arc-source-select');
    if (!sel) return;
    try {
      var r = await act('drive-list', {});
      ALL_FILES = r.files || [];
      SOURCES = ALL_FILES.filter(function (f) {
        if (isMediaPackName(f.file_name)) return false;   // 媒体包不算存档源
        return /\.(json|gz)$/i.test(f.file_name) || /json|gzip/.test(f.mime_type || '');
      }).sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
      var opts = '<option value="">— 选择存档文件 —</option>';
      SOURCES.forEach(function (f) {
        opts += '<option value="' + esc(f.object_path) + '">' + esc(f.file_name) + ' (' + (f.file_size / 1024).toFixed(0) + ' KB)</option>';
      });
      sel.innerHTML = opts;
      // 自动加载：优先记忆的上次选择，否则取最新一份，直接展现会话与消息
      var last = localStorage.getItem('arc_last_source');
      var pick = (last && SOURCES.some(function (f) { return f.object_path === last; })) ? last
        : (SOURCES.length ? SOURCES[0].object_path : '');
      if (pick) { sel.value = pick; selectSource(pick); }
    } catch (e) {
      sel.innerHTML = '<option value="">加载失败：' + esc(e && e.message || '请重试') + '</option>';
    }
  }

  window.arcSelectSource = function (path) {
    if (!path) {
      chatList = []; currentChat = ''; data = null;
      currentPath = ''; MEDIA_BASE = '';
      MEDIA_INDEX = null; MEDIA_SHARDS = {}; MEDIA_SHARD_PENDING = {};
      var list = byId('arc-room-list'); if (list) list.innerHTML = '<div class="arc-empty">先选一个存档文件</div>';
      var box = byId('arc-messages'); if (box) box.innerHTML = '<div class="arc-empty">从左侧选择会话</div>';
      var head = byId('arc-main-head'); if (head) head.innerHTML = '<span>微信消息存档</span>';
      return;
    }
    localStorage.setItem('arc_last_source', path);
    selectSource(path);
  };

  /* 双路下载：先直连官方签名 URL，失败/超时回退反代。
     实测（2026-12-06）：本机直连 supabase.co 可达；Netlify 反代对 storage
     GET 响应会中断（PUT 正常）。两种网络环境都覆盖。 */
  async function fetchArchiveBlob(signedUrl) {
    const proxyUrl = String(signedUrl).replace(/^https:\/\/[^/]+\/storage\/v1/,
      (typeof SUPABASE_URL !== 'undefined' ? SUPABASE_URL : '') + '/storage/v1');
    try {
      const ctl = new AbortController();
      const t = setTimeout(function () { ctl.abort(); }, 12000);
      const r = await fetch(signedUrl, { signal: ctl.signal });
      clearTimeout(t);
      if (r.ok) return new Uint8Array(await r.arrayBuffer());
    } catch (e) { /* 直连失败，走反代 */ }
    const r2 = await fetch(proxyUrl);
    if (!r2.ok) throw new Error('读取文件失败 (HTTP ' + r2.status + ')');
    return new Uint8Array(await r2.arrayBuffer());
  }

  async function selectSource(path) {
    currentPath = path;
    MEDIA_BASE = dirOf(path);
    MEDIA_INDEX = null; MEDIA_SHARDS = {}; MEDIA_SHARD_PENDING = {};
    var list = byId('arc-room-list');
    if (list) list.innerHTML = '<div class="arc-loading">正在读取存档…</div>';
    try {
      var r = await act('drive-download', { paths: [path] });
      var u = r && r.urls && r.urls[path];
      if (!u) throw new Error('下载地址获取失败');
      const buf = await fetchArchiveBlob(u);
      // 支持 gzip 压缩存档（.gz）：下载后按魔数手动解压
      var text;
      if (buf[0] === 0x1f && buf[1] === 0x8b) {
        if (typeof DecompressionStream === 'undefined') throw new Error('浏览器太旧不支持解压，请用新版 Chrome/Edge');
        const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
        text = await new Response(stream).text();
      } else {
        text = new TextDecoder().decode(buf);
      }
      var json = JSON.parse(text);
      data = json;
      myWxid = json.wxid || '';
      parseJson(json);
      loadMediaIndex();      // 媒体包是可选的：失败不影响阅读
    } catch (e) {
      if (list) list.innerHTML = '<div class="arc-empty">读取失败：' + esc(e && e.message || '请重试') + '</div>';
    }
  }

  function parseJson(json) {
    var msgs = Array.isArray(json.messages) ? json.messages : [];
    var nameMap = {};
    (json.chats || []).forEach(function (c) { nameMap[c.username] = c.name; });
    var byChat = {};
    msgs.forEach(function (m) {
      var c = m.chat || '(未知会话)';
      if (!byChat[c]) byChat[c] = { username: c, name: nameMap[c] || c, count: 0, last_at: m.create_time || m.sort_seq / 1000 || 0, last_msg: m };
      byChat[c].count++;
      var t = Number(m.create_time || 0);
      if (t > byChat[c].last_at) { byChat[c].last_at = t; byChat[c].last_msg = m; }
    });
    chatList = Object.keys(byChat).map(function (c) { return byChat[c]; })
      .sort(function (a, b) { return b.last_at - a.last_at; });
    renderChatList();
    if (chatList.length) openChat(currentChat && byChat[currentChat] ? currentChat : chatList[0].username);
    else {
      var box = byId('arc-messages'); if (box) box.innerHTML = '<div class="arc-empty">这个存档里没有消息</div>';
      var head = byId('arc-main-head'); if (head) head.innerHTML = '<span>微信消息存档</span>';
    }
  }

  function renderChatList() {
    var list = byId('arc-room-list');
    if (!list) return;
    if (!chatList.length) { list.innerHTML = '<div class="arc-empty">没有会话</div>'; return; }
    var html = '';
    chatList.forEach(function (c) {
      var last = c.last_msg || {};
      var preview = cleanContent(last).slice(0, 26);
      html += '<div class="arc-room-item' + (c.username === currentChat ? ' active' : '') + '" data-chat="' + esc(c.username) + '" onclick="window.arcOpenChat(\'' + esc(c.username).replace(/'/g, "\\'") + '\')">' +
        '<div class="arc-room-avatar">' + esc(String(c.name).slice(0, 1)) + '</div>' +
        '<div class="arc-room-meta"><div class="arc-room-top"><b>' + esc(c.name) + '</b><time>' + fmtTime(c.last_at) + '</time></div>' +
        '<div class="arc-room-bottom"><span>' + esc(preview) + '</span><i>' + c.count + '</i></div></div>' +
        '</div>';
    });
    list.innerHTML = html;
  }

  window.arcFilterRooms = function (v) {
    var q = String(v || '').trim().toLowerCase();
    document.querySelectorAll('#arc-room-list .arc-room-item').forEach(function (el) {
      var code = el.getAttribute('data-chat') || '';
      var c = chatList.find(function (x) { return x.username === code; });
      var hit = !q || (c && (String(c.name).toLowerCase().indexOf(q) >= 0 || code.toLowerCase().indexOf(q) >= 0));
      el.style.display = hit ? '' : 'none';
    });
  };

  window.arcOpenChat = function (code) { openChat(code); };
  window.arcReloadSource = function () { if (currentPath) selectSource(currentPath); };

  function openChat(code) {
    currentChat = code;
    var c = chatList.find(function (x) { return x.username === code; });
    var head = byId('arc-main-head');
    if (head) head.innerHTML = '<div><b>' + esc(c ? c.name : code) + '</b><small>' + (c ? c.count + ' 条消息' : '') + '</small></div>';
    var msgs = (data.messages || []).filter(function (m) { return (m.chat || '(未知会话)') === code; })
      .sort(function (a, b) { return (Number(a.create_time) || a.sort_seq / 1000) - (Number(b.create_time) || b.sort_seq / 1000); });
    renderMessages(msgs);
    renderChatList();
  }

  /* ---------------- XML 消息体渲染（表情 / 转发 / 引用 / 链接） ---------------- */
  function parseXmlSafe(s) {
    try { return new DOMParser().parseFromString(String(s), 'text/xml'); } catch (e) { return null; }
  }
  function httpsify(u) {
    u = String(u || '').trim();
    if (u.indexOf('http://') === 0) return 'https://' + u.slice(7);
    return u;
  }
  function mediaTag(icon, label) {
    return '<div class="arc-msg-media"><span class="arc-media-tag">' + icon + ' ' + label + '</span></div>';
  }
  // 图片消息：优先本地媒体包，退回 CDN，再退回占位文字
  function renderImage(m) {
    var doc = parseXmlSafe(String(m && m.content || ''));
    var img = doc && doc.querySelector('img');
    var md5 = (img && img.getAttribute('md5')) || String((m && m.md5) || '');
    var cdn = img ? httpsify(img.getAttribute('cdnmidimgurl') || img.getAttribute('cdnthumburl') || '') : '';
    if (!md5 && !cdn) return mediaTag('🖼', '图片');
    return '<div class="arc-msg-media"><span class="arc-media-tag">🖼 图片</span>' +
      '<img class="arc-media-img" alt="图片" loading="lazy" style="display:none"' +
      ' data-arc-md5="' + esc(md5) + '" data-arc-cdn="' + esc(cdn) + '"' +
      ' onload="window.arcMediaReady(this)" onerror="window.arcMediaFailed(this)"></div>';
  }
  // 图片加载成功：显示图片、藏掉占位标签；失败：保持占位
  window.arcMediaReady = function (img) {
    img.style.display = '';
    var tag = img.parentNode && img.parentNode.querySelector('.arc-media-tag');
    if (tag) tag.style.display = 'none';
  };
  window.arcMediaFailed = function (img) {
    img.style.display = 'none';
    var tag = img.parentNode && img.parentNode.querySelector('.arc-media-tag');
    if (tag) tag.style.display = '';
  };
  // 渲染后异步把本地媒体贴上去（不阻塞聊天区渲染）
  function hydrateMedia() {
    var box = byId('arc-messages');
    if (!box) return;
    var imgs = box.querySelectorAll('img.arc-media-img[data-arc-md5]');
    Array.prototype.forEach.call(imgs, function (img) {
      if (img.getAttribute('data-arc-state')) return;
      img.setAttribute('data-arc-state', 'loading');
      loadMediaInto(img);
    });
  }
  async function loadMediaInto(img) {
    var md5 = img.getAttribute('data-arc-md5') || '';
    var cdn = img.getAttribute('data-arc-cdn') || '';
    var src = '';
    var entry = mediaEntry(md5);
    if (entry) {
      var mime = mimeOfExt(entry.e);
      if (mime) {                       // wxgf 之类不是可直接显示的图片
        try {
          var shard = await loadShard(entry.p);
          var rec = shard && shard[md5];
          if (rec && rec.d) src = 'data:' + mime + ';base64,' + rec.d;
        } catch (e) { src = ''; }
      }
    }
    if (!src) src = cdn;                // 本地没有就用 CDN
    if (!src) { img.setAttribute('data-arc-state', 'none'); return; }
    img.setAttribute('data-arc-state', 'done');
    img.src = src;
  }
  // 动画表情：cdnurl 多为公开 CDN（http→https），直接显示（本地媒体包优先）
  function renderSticker(xml) {
    var doc = parseXmlSafe(xml);
    var e = doc && doc.querySelector('emoji');
    var u = e ? (e.getAttribute('cdnurl') || e.getAttribute('thumburl') || '') : '';
    var md5 = e ? (e.getAttribute('md5') || '') : '';
    var ext = mediaExt(md5);
    if (md5 && ext && mimeOfExt(ext)) {
      return '<div class="arc-msg-media"><span class="arc-media-tag">😀 表情</span>' +
        '<img class="arc-sticker arc-media-img" alt="表情" loading="lazy" style="display:none"' +
        ' data-arc-md5="' + esc(md5) + '" data-arc-cdn="' + esc(u) + '"' +
        ' onload="window.arcMediaReady(this)" onerror="window.arcMediaFailed(this)"></div>';
    }
    u = httpsify(u);
    if (!u || u.indexOf('https://') !== 0) return mediaTag('😀', '表情');
    return '<img class="arc-sticker" src="' + esc(u) + '" alt="表情" loading="lazy" ' +
      'onerror="this.outerHTML=\'<span class=&quot;arc-media-tag&quot;>😀 表情</span>\'">';
  }
  // 合并转发聊天记录：recordinfo.datalist 里带完整内容，渲染成可展开的嵌套卡片
  function renderForward(xml) {
    var doc = parseXmlSafe(xml);
    var rec = doc && (doc.querySelector('recordinfo') || doc.querySelector('recorditem > recordinfo'));
    if (!rec) return mediaTag('💬', '转发聊天记录');
    var title = '';
    var app = doc.querySelector('appmsg');
    if (app) { var t = app.querySelector('title'); if (t) title = t.textContent; }
    var items = rec.querySelectorAll('dataitem');
    var rows = '';
    items.forEach(function (it) {
      var dt = it.getAttribute('datatype') || '0';
      var name = (it.querySelector('sourcename') || {}).textContent || '';
      var time = (it.querySelector('sourcetime') || {}).textContent || '';
      var desc = (it.querySelector('datadesc') || {}).textContent || '';
      var head = httpsify((it.querySelector('sourceheadurl') || {}).textContent || '');
      var bodyHtml = '';
      if (dt === '1') bodyHtml = '<div class="arc-fw-text">' + esc(desc) + '</div>';
      else if (dt === '2') bodyHtml = '<div class="arc-fw-pic">🖼 [图片]</div>';
      else if (dt === '37' || dt === '47') bodyHtml = '<div class="arc-fw-pic">😀 [表情]</div>';
      else if (dt === '4' || dt === '43') bodyHtml = '<div class="arc-fw-pic">🎬 [视频]</div>';
      else if (desc) bodyHtml = '<div class="arc-fw-text">' + esc(desc.slice(0, 200)) + '</div>';
      else bodyHtml = '<div class="arc-fw-pic">📎 [消息]</div>';
      var av = head
        ? '<img class="arc-fw-avatar" src="' + esc(head) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'">'
        : '<span class="arc-fw-avatar" style="background:' + grad(name) + ';color:#fff;">' + esc(String(name || '?').slice(0, 1)) + '</span>';
      rows += '<div class="arc-fw-item">' + av +
        '<div class="arc-fw-body"><div class="arc-fw-head"><b>' + esc(name) + '</b><time>' + esc(time) + '</time></div>' +
        bodyHtml + '</div></div>';
    });
    var n = items.length;
    return '<details class="arc-forward"><summary>💬 ' + esc(title || ('转发的聊天记录')) + '（' + n + ' 条）</summary>' +
      '<div class="arc-fw-list">' + rows + '</div></details>';
  }
  // 引用消息：引用条 + 正文
  function renderQuote(app) {
    var ref = app.querySelector('refermsg');
    var refName = ref && ref.querySelector('displayname') ? ref.querySelector('displayname').textContent : '';
    var refType = ref && ref.querySelector('type') ? ref.querySelector('type').textContent : '';
    var refRaw = ref && ref.querySelector('content') ? ref.querySelector('content').textContent : '';
    var refDigest = '';
    if (refRaw.indexOf('<') === 0) {
      var d2 = parseXmlSafe(refRaw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
      if (refType === '1' && d2 && d2.textContent) refDigest = d2.textContent.trim().slice(0, 60);
      else refDigest = refType === '3' ? '[图片]' : refType === '34' ? '[语音]' : refType === '43' ? '[视频]' : refType === '47' ? '[表情]' : '[消息]';
    } else {
      refDigest = refRaw.replace(/\n/g, ' ').trim().slice(0, 60);
    }
    var title = app.querySelector('title') ? app.querySelector('title').textContent : '';
    return '<div class="arc-quote"><div class="arc-quote-ref">↩ ' + esc(refName || '某人') + '：' + esc(refDigest) + '</div>' +
      '<div class="arc-quote-body">' + esc(title) + '</div></div>';
  }
  // 通用 XML（文件/链接/公告/引用/转发）分派
  function renderRich(xml, fallbackLabel) {
    var doc = parseXmlSafe(xml);
    var app = doc && doc.querySelector('appmsg');
    if (!app) return mediaTag('📎', fallbackLabel || '卡片');
    var type = app.querySelector('type') ? app.querySelector('type').textContent.trim() : '';
    if (type === '19') return renderForward(new XMLSerializer().serializeToString(doc));
    if (type === '57') return renderQuote(app);
    var title = app.querySelector('title') ? app.querySelector('title').textContent.trim() : '';
    var url = app.querySelector('url') ? app.querySelector('url').textContent.trim() : '';
    var des = app.querySelector('des') ? app.querySelector('des').textContent.trim() : '';
    if (type === '6') return '<div class="arc-filecard">📄 ' + esc(title || '文件') + '</div>';
    if (type === '5' && url) return '<a class="arc-linkcard" href="' + esc(httpsify(url)) + '" target="_blank" rel="noopener">🔗 ' + esc(title || '链接') + (des ? '<small>' + esc(des.slice(0, 80)) + '</small>' : '') + '</a>';
    if (title) return '<div class="arc-filecard">📎 ' + esc(title.slice(0, 100)) + '</div>';
    return mediaTag('📎', fallbackLabel || '卡片');
  }

  function renderMessages(msgs) {
    var box = byId('arc-messages');
    if (!box) return;
    if (!msgs.length) { box.innerHTML = '<div class="arc-empty">没有消息</div>'; return; }
    var html = '', lastDay = '';
    msgs.forEach(function (m) {
      var sec = Number(m.create_time) || m.sort_seq / 1000 || 0;
      var day = fmtDay(sec);
      if (day !== lastDay) { html += '<div class="arc-day">' + esc(day) + '</div>'; lastDay = day; }
      var sender = m.sender_name || '未知';
      if (isSystem(m)) {
        html += '<div class="arc-system-msg">' + esc(cleanContent(m)) + '</div>';
        return;
      }
      var mine = isMe(sender, m.sender_id);
      var body = '';
      if (isImage(m)) body = renderImage(m);
      else if (isVoice(m)) body = mediaTag('🎙', '语音');
      else if (isVideo(m)) body = mediaTag('🎬', '视频');
      else if (isSticker(m)) body = renderSticker(String(m.content || ''));
      else if (String(m.content || '').indexOf('<') === 0 || /文件|链接|卡片/.test(String(m.type || ''))) {
        var s = String(m.content || '');
        var nl = s.indexOf('\n');
        if (nl > 0 && /^[A-Za-z0-9_@-]{4,60}$/.test(s.slice(0, nl))) s = s.slice(nl + 1);
        body = renderRich(s, '卡片');
      }
      else body = '<div class="arc-msg-text">' + esc(cleanContent(m)) + '</div>';

      html += '<div class="arc-msg-row ' + (mine ? 'mine' : 'other') + '">' +
        (mine ? '' : '<div class="arc-msg-avatar">' + avatar(sender) + '</div>') +
        '<div class="arc-msg-stack">' +
        '<div class="arc-msg-sender">' + esc(sender) + ' <time>' + fmtTime(sec) + '</time></div>' +
        '<div class="arc-msg-bubble">' + body + '</div>' +
        '</div>' +
        (mine ? '<div class="arc-msg-avatar">' + avatar(sender) + '</div>' : '') +
        '</div>';
    });
    box.innerHTML = html;
    hydrateMedia();
    box.scrollTop = box.scrollHeight;
  }

  /* ---------------- 上传微信导出 JSON ---------------- */
  window.arcUploadTrigger = function () { var el = byId('arc-file-input'); if (el) el.click(); };
  function isMediaPackName(name) {
    var n = String(name || '').toLowerCase();
    return /media_index\.json$/.test(n) || /media_shard_\d+\.json\.gz$/.test(n);
  }
  function mimeOfName(name) {
    var n = String(name || '').toLowerCase();
    if (/\.gz$/.test(n)) return 'application/gzip';
    if (/\.json$/.test(n)) return 'application/json';
    return 'application/octet-stream';
  }
  window.arcOnUpload = async function (input) {
    var files = input.files ? Array.prototype.slice.call(input.files) : [];
    input.value = '';
    if (!files.length) return;
    var tooBig = files.filter(function (x) { return x.size > 50 * 1024 * 1024; });
    if (tooBig.length) { showToast('「' + tooBig[0].name + '」超过 50MB', 'error'); return; }
    var uploadedArchive = '';
    try {
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        // 只有明文存档 JSON 才做结构校验；媒体包（索引/分片）与 .gz 存档不校验
        if (!isMediaPackName(f.name) && /\.json$/i.test(f.name)) {
          var text = await f.text();
          var parsed = JSON.parse(text);
          if (!parsed.messages || !Array.isArray(parsed.messages)) throw new Error('「' + f.name + '」不是微信导出 JSON（缺少 messages）');
        }
        // 复用 drive 的上传通道
        var safe = f.name.replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]/g, '_');
        var r = await act('drive-upload', { filename: safe, size: f.size });
        if (!r || !r.upload_url) throw new Error('上传通道不可用');
        var storage = (typeof SUPABASE_URL !== 'undefined' ? SUPABASE_URL : '') + '/storage/v1';
        var put = await fetch(storage + r.upload_url, {
          method: 'PUT',
          headers: {
            apikey: typeof SUPABASE_ANON_KEY !== 'undefined' ? SUPABASE_ANON_KEY : '',
            Authorization: 'Bearer ' + (typeof SUPABASE_ANON_KEY !== 'undefined' ? SUPABASE_ANON_KEY : ''),
            'Content-Type': mimeOfName(f.name)
          },
          body: f
        });
        if (!put.ok) throw new Error('上传失败 (HTTP ' + put.status + ')');
        await act('drive-commit', { path: r.path, file_name: f.name, file_size: f.size, mime_type: mimeOfName(f.name), shard: r.shard || 'main' });
        if (!isMediaPackName(f.name) && (/\.json$/i.test(f.name) || /\.gz$/i.test(f.name))) uploadedArchive = r.path;
      }
      showToast('上传完成，正在载入…');
      await refreshSources();
      if (uploadedArchive) { var sel = byId('arc-source-select'); if (sel) sel.value = uploadedArchive; selectSource(uploadedArchive); }
    } catch (e) {
      showToast('导入失败：' + (e && e.message ? e.message : '请重试'), 'error');
    }
  };

  /* ---------------- tab 联动 ---------------- */
  window.driveSwitchTab = function (tab) {
    var bf = byId('drive-tab-btn-files'), bc = byId('drive-tab-btn-chats');
    var pf = byId('drive-pane-files'), pc = byId('drive-pane-chats');
    if (bf) bf.classList.toggle('active', tab === 'files');
    if (bc) bc.classList.toggle('active', tab === 'chats');
    if (pf) pf.style.display = tab === 'files' ? '' : 'none';
    if (pc) pc.style.display = tab === 'chats' ? '' : 'none';
    window.__driveTab = tab;
    if (tab === 'chats') refreshSources();
    else if (typeof window.driveLoad === 'function') window.driveLoad();
  };

  window.driveRefreshCurrent = function () {
    if (window.__driveTab === 'chats') { if (currentPath) selectSource(currentPath); else refreshSources(); }
    else if (typeof window.driveLoad === 'function') window.driveLoad();
  };
})();
