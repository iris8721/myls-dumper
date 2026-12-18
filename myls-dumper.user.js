// ==UserScript==
// @name         MyLS Content Dumper
// @namespace    myls-dumper
// @version      1.2
// @description  Downloads every file in a Brightspace/D2L course's Content tree into one zip
// @match        *://*/d2l/le/content/*/Home*
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const orgMatch = location.pathname.match(/\/d2l\/le\/content\/(\d+)\//);
  if (!orgMatch) return;
  const ORG = orgMatch[1];
  const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
  const MAX_SEGMENT = 100;
  const RETRY_DELAYS_MS = [2000, 5000];
  const CONTENT_ROOT = /^\/content\/enforced\/[^/]+\//;
  const TEXT_ASSET = /\.(html?|css)$/i;

  let stopped = false;
  let running = false;
  let sessionExpired = false;
  const logLines = [];

  function log(msg) {
    console.log(`[myls-dumper] ${msg}`);
    logLines.push(msg);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function sanitize(name, fallback) {
    let s = name
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '');
    if (!s) return fallback;
    if (RESERVED_NAME.test(s)) s = `_${s}`;
    if (Array.from(s).length <= MAX_SEGMENT) return s;
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 10 ? s.slice(dot) : '';
    const stem = Array.from(ext ? s.slice(0, dot) : s);
    return stem.slice(0, MAX_SEGMENT - ext.length).join('').replace(/[\s.]+$/, '') + ext;
  }

  function decode(bytes, charset, fatal) {
    try {
      return new TextDecoder(charset || 'utf-8', { fatal }).decode(bytes);
    } catch (err) {
      return null;
    }
  }

  function filenameFromDisposition(disposition) {
    const ext = disposition.match(/filename\*\s*=\s*"?([^']*)'[^']*'([^;"\s]+)/i);
    if (ext) {
      const value = ext[2];
      if (/[^\x00-\x7f]/.test(value)) return value;
      const bytes = [];
      for (let i = 0; i < value.length; i++) {
        const hex = value.slice(i + 1, i + 3);
        if (value[i] === '%' && /^[0-9a-f]{2}$/i.test(hex)) {
          bytes.push(parseInt(hex, 16));
          i += 2;
        } else {
          bytes.push(value.charCodeAt(i));
        }
      }
      return decode(new Uint8Array(bytes), ext[1].trim()) || value;
    }
    const plain = disposition.match(/filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i);
    if (!plain) return null;
    const value = plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2].trim();
    // Headers are exposed as Latin-1; servers often send raw UTF-8 bytes here.
    if (!/[\x80-\xff]/.test(value) || /[^\x00-\xff]/.test(value)) return value;
    return decode(Uint8Array.from(value, (c) => c.charCodeAt(0)), 'utf-8', true) || value;
  }

  // Content URLs from the API are unencoded ("/content/enforced/1-x/My File #2.pdf").
  const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

  // `used` holds lower-cased paths: extraction on Windows/macOS is case-insensitive.
  function uniquePath(dir, filename, id, used) {
    let path = `${dir}/${filename}`;
    if (used.has(path.toLowerCase())) {
      const dot = filename.lastIndexOf('.');
      const stem = dot > 0 ? filename.slice(0, dot) : filename;
      const ext = dot > 0 ? filename.slice(dot) : '';
      path = `${dir}/${stem}-${id}${ext}`;
      for (let n = 2; used.has(path.toLowerCase()); n++) path = `${dir}/${stem}-${id}-${n}${ext}`;
      log(`${dir}/${filename} already in zip, renamed to ${path}`);
    }
    used.add(path.toLowerCase());
    return path;
  }

  function folderName(title, moduleId, siblings) {
    let folder = sanitize(title, moduleId);
    if (siblings.has(folder.toLowerCase())) {
      log(`module ${moduleId}: sibling already named "${folder}", using "${folder}-${moduleId}"`);
      folder = `${folder}-${moduleId}`;
    }
    siblings.add(folder.toLowerCase());
    return folder;
  }

  function triggerDownload(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  function saveLog() {
    triggerDownload(new Blob([logLines.join('\n')], { type: 'text/plain' }), `myls-dumper-log-${Date.now()}.txt`);
  }

  async function fetchWithRetry(url, options = {}) {
    for (let attempt = 0; ; attempt++) {
      let res;
      let error;
      try {
        res = await fetch(url, { credentials: 'same-origin', ...options });
      } catch (err) {
        error = err;
      }
      const retryable = error || res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= RETRY_DELAYS_MS.length || stopped) {
        if (error) throw error;
        if (res.redirected && /\/d2l\/(login|logout)/i.test(new URL(res.url).pathname)) {
          if (!stopped) log(`${url} redirected to the login page; session expired, stopping`);
          stopped = sessionExpired = true;
          throw new Error('session expired');
        }
        return res;
      }
      log(`${url}: ${error || `status ${res.status}`}, retrying in ${RETRY_DELAYS_MS[attempt] / 1000}s`);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }

  async function fetchOk(url, options) {
    const res = await fetchWithRetry(url, options);
    if (!res.ok) throw new Error(`status ${res.status}`);
    return res;
  }

  const parseD2lJson = (text) => JSON.parse(text.replace(/^while\(1\);/, ''));

  async function listModulesFromApi(stats) {
    let toc;
    try {
      const versions = await (await fetchOk('/d2l/api/versions/')).json();
      const le = versions.find((v) => v.ProductCode === 'le');
      if (!le) throw new Error('no "le" API version');
      toc = await (await fetchOk(`/d2l/api/le/${le.LatestVersion}/${ORG}/content/toc`)).json();
    } catch (err) {
      log(`content API unavailable (${err})`);
      return null;
    }
    const modules = [];
    const walk = (apiModules, parent) => {
      const siblings = new Set();
      for (const m of apiModules || []) {
        const moduleId = String(m.ModuleId);
        const path = [...parent, folderName(m.Title || '', moduleId, siblings)];
        const topics = [];
        for (const t of m.Topics || []) {
          if (t.TypeIdentifier !== 'File') stats.notFileBacked++;
          else if (t.IsBroken) stats.broken++;
          else topics.push({ topicId: String(t.TopicId), title: (t.Title || '').trim(), url: t.Url?.startsWith('/') ? t.Url : null });
        }
        modules.push({ moduleId, path, topics });
        walk(m.Modules, path);
      }
    };
    walk(toc.Modules, []);
    log(`content API: ${modules.length} modules`);
    return modules;
  }

  function collectTreeModules(ul, parent, out) {
    const siblings = new Set();
    for (const li of ul.children) {
      const id = (li.getAttribute('data-key') || '').match(/ModuleCO-(\d+)$/)?.[1];
      if (li.tagName !== 'LI' || !id) continue;
      const title = li.querySelector(`#TreeItem${id} > .d2l-textblock:not(.d2l-offscreen)`)?.textContent.trim();
      const path = [...parent, folderName(title || id, id, siblings)];
      out.push({ moduleId: id, path, topics: [] });
      const childUl = li.querySelector(':scope > ul.d2l-le-TreeAccordionGroup');
      if (childUl) collectTreeModules(childUl, path, out);
    }
  }

  async function fetchTreeTopics(moduleId, stats) {
    let doc;
    try {
      const res = await fetchOk(`/d2l/le/content/${ORG}/ModuleDetailsPartial?mId=${moduleId}&writeHistoryEntry=0`, {
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      const raw = await res.text();
      const html = raw.startsWith('while(1);') ? parseD2lJson(raw).Payload?.Html || '' : raw;
      doc = new DOMParser().parseFromString(html, 'text/html');
    } catch (err) {
      log(`module ${moduleId}: listing failed (${err}), skipping`);
      stats.failedModules++;
      return [];
    }
    if (doc.querySelector('.d2l-loadmore-pager:not(.d2l-hidden)')) {
      log(`module ${moduleId} has a "Load More" pager; some topics may be missing`);
      stats.pagedModules++;
    }
    return [...doc.querySelectorAll('a.d2l-link[href*="/viewContent/"]')]
      .map((a) => ({ topicId: a.getAttribute('href').match(/viewContent\/(\d+)\/View/)?.[1], title: a.textContent.trim(), url: null }))
      .filter((t) => t.topicId);
  }

  async function listModulesFromPage(stats) {
    const tree = document.getElementById('D2L_LE_Content_TreeBrowser');
    if (!tree) {
      log('content tree not found on this page');
      return [];
    }
    const modules = [];
    collectTreeModules(tree, [], modules);
    log(`page tree: ${modules.length} modules`);
    for (const mod of modules) {
      if (stopped) break;
      mod.topics = await fetchTreeTopics(mod.moduleId, stats);
      log(`${mod.path.join(' > ')}: ${mod.topics.length} topics`);
      await sleep(300);
    }
    return modules;
  }

  // Page/stylesheet dependencies only; following <a href> would crawl other pages.
  function assetRefs(path, text) {
    const pattern = /\.css$/i.test(path)
      ? /url\(\s*["']?([^"')]+)/gi
      : /\bsrc\s*=\s*["']([^"']+)|\bhref\s*=\s*["']([^"']+\.css)(?:[?#][^"']*)?["']/gi;
    return [...text.matchAll(pattern)]
      .map((m) => (m[1] || m[2]).trim())
      .filter((ref) => ref && !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref));
  }

  // Packageable topics (HTML pages, some videos) download as a zip of the file plus the course
  // files it references, relative to the course content root. D2L's packager misses some
  // references, so those are fetched from the content folder when the topic URL is known.
  async function addPackage(blob, dir, { topicId, url }, ctx) {
    const pkg = await JSZip.loadAsync(blob);
    const counts = { added: 0, shared: 0 };
    const seen = new Set();
    const texts = [];
    const zipDir = (parts) => [dir, ...parts.map((p) => sanitize(p, '_'))].join('/');

    const store = (relPath, data) => {
      seen.add(relPath.toLowerCase());
      const parts = relPath.split('/');
      const name = sanitize(parts.pop(), topicId);
      const entryDir = zipDir(parts);
      if (ctx.packageSizes.get(`${entryDir}/${name}`.toLowerCase()) === data.length) {
        counts.shared++;
      } else {
        const zipPath = uniquePath(entryDir, name, topicId, ctx.usedPaths);
        ctx.packageSizes.set(zipPath.toLowerCase(), data.length);
        ctx.zip.file(zipPath, data);
        counts.added++;
      }
      if (TEXT_ASSET.test(relPath)) texts.push({ relPath, text: new TextDecoder().decode(data) });
    };

    for (const entry of Object.values(pkg.files)) {
      const relPath = entry.name.split('/').filter((p) => p && p !== '.' && p !== '..').join('/');
      if (!entry.dir && relPath) store(relPath, await entry.async('uint8array'));
    }

    const root = url?.match(CONTENT_ROOT);
    if (!root) return counts;
    const rootUrl = new URL(encodePath(root[0]), location.origin);
    while (texts.length && !stopped) {
      const { relPath, text } = texts.shift();
      for (const ref of assetRefs(relPath, text)) {
        let target;
        let assetPath;
        try {
          target = new URL(ref.split(/[?#]/)[0], new URL(encodePath(relPath), rootUrl));
          assetPath = decodeURIComponent(target.pathname.slice(rootUrl.pathname.length));
        } catch (err) {
          continue;
        }
        if (target.origin !== location.origin || !target.pathname.startsWith(rootUrl.pathname) || !assetPath) continue;
        const key = assetPath.toLowerCase();
        if (seen.has(key) || ctx.packageSizes.has(zipDir(assetPath.split('/')).toLowerCase())) continue;
        if (ctx.missingAssets.has(target.pathname)) continue;
        seen.add(key);
        try {
          store(assetPath, new Uint8Array(await (await fetchOk(target.pathname)).arrayBuffer()));
        } catch (err) {
          ctx.missingAssets.add(target.pathname);
        }
      }
    }
    return counts;
  }

  async function downloadTopic(topic, path, ctx) {
    const { topicId, title, url } = topic;
    const { stats } = ctx;
    const base = `/d2l/le/content/${ORG}/topics/files/download/${topicId}`;
    const dir = path.join('/');
    try {
      const infoRes = await fetchWithRetry(`${base}/CheckFileTopicInfo`, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
      // D2L answers 404 for links, quizzes and other non-file topics.
      if (infoRes.status === 404) {
        stats.notFileBacked++;
        return;
      }
      if (!infoRes.ok) throw new Error(`CheckFileTopicInfo status ${infoRes.status}`);
      const parsed = parseD2lJson(await infoRes.text());
      const info = parsed.Payload || parsed;
      if (info.IsBroken) {
        stats.broken++;
        return;
      }

      const fileRes = await fetchOk(`${base}/DirectFileTopicDownload`);
      const disposition = fileRes.headers.get('Content-Disposition') || '';
      if (!disposition && /^text\/html/i.test(fileRes.headers.get('Content-Type') || '')) {
        throw new Error('got an HTML page instead of a file');
      }
      const blob = await fileRes.blob();

      if (info.IsPackageable) {
        const { added, shared } = await addPackage(blob, dir, topic, ctx);
        stats.packaged++;
        log(`added package: ${dir}/ ${title} (${added} files, ${shared} already present)`);
      } else {
        const name = filenameFromDisposition(disposition) || url?.split('/').pop();
        const filename = sanitize(name ? name.split(/[\\/]/).pop() : '', '') || sanitize(title, topicId);
        const zipPath = uniquePath(dir, filename, topicId, ctx.usedPaths);
        ctx.zip.file(zipPath, blob);
        log(`added: ${zipPath}`);
      }
      stats.downloaded++;
    } catch (err) {
      stats.failed++;
      log(`topic ${topicId} (${title}) failed: ${err}`);
    }
  }

  async function run() {
    if (running) return;
    running = true;
    stopped = sessionExpired = false;
    dumpBtn.disabled = true;
    stopBtn.disabled = false;
    updateProgress(0, 0);

    const stats = { downloaded: 0, failed: 0, notFileBacked: 0, broken: 0, packaged: 0, failedModules: 0, pagedModules: 0 };
    const ctx = { stats, zip: new JSZip(), usedPaths: new Set(), packageSizes: new Map(), missingAssets: new Set() };

    try {
      let modules = await listModulesFromApi(stats);
      if (!modules && !stopped) modules = await listModulesFromPage(stats);
      if (stopped) return;

      // A topic linked from several modules goes in the deepest one.
      const claimed = new Set();
      const queue = [];
      for (const mod of [...modules].sort((a, b) => b.path.length - a.path.length)) {
        for (const t of mod.topics) {
          if (claimed.has(t.topicId)) continue;
          claimed.add(t.topicId);
          queue.push({ topic: t, path: mod.path });
        }
      }

      log(`${queue.length} topics to process`);
      updateProgress(0, queue.length);
      for (let i = 0; i < queue.length && !stopped; i++) {
        await downloadTopic(queue[i].topic, queue[i].path, ctx);
        updateProgress(i + 1, queue.length);
        await sleep(300);
      }
    } finally {
      stopBtn.disabled = true;
      log(
        `${stopped ? 'stopped' : 'done'}: downloaded ${stats.downloaded} (${stats.packaged} packaged), failed ${stats.failed}, ` +
          `not file-backed ${stats.notFileBacked}, broken ${stats.broken}`
      );
      if (stats.failedModules) log(`${stats.failedModules} modules could not be listed; re-run to pick them up`);
      if (stats.pagedModules) log(`${stats.pagedModules} modules had a "Load More" pager; their topic lists may be incomplete`);
      if (sessionExpired) log('session expired; log in again and re-run to get the remaining files');
      try {
        if (stats.downloaded) {
          log('building zip...');
          triggerDownload(await ctx.zip.generateAsync({ type: 'blob' }), `myls-dump-${Date.now()}.zip`);
        }
        saveLog();
      } finally {
        running = false;
        dumpBtn.disabled = false;
      }
    }
  }

  function stop() {
    if (!running || stopped) return;
    stopped = true;
    log('stopping after current download...');
  }

  function el(tag, css, parent, props = {}) {
    const node = Object.assign(document.createElement(tag), props);
    node.style.cssText = css;
    parent.appendChild(node);
    return node;
  }

  const panel = el(
    'div',
    'position:fixed;bottom:20px;right:20px;z-index:99999;display:flex;flex-direction:column;align-items:flex-end;gap:8px;font-family:sans-serif;',
    document.body
  );
  const progressWrap = el('div', 'display:none;width:240px;height:18px;background:#ddd;border-radius:4px;overflow:hidden;position:relative;', panel);
  const progressFill = el('div', 'height:100%;width:0%;background:#4caf50;transition:width 0.2s;', progressWrap);
  const progressLabel = el('div', 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:11px;color:#000;', progressWrap);
  const buttons = el('div', 'display:flex;gap:8px;', panel);
  const button = (label, onclick, disabled = false) => el('button', 'padding:10px 16px;', buttons, { textContent: label, onclick, disabled });
  const dumpBtn = button('Dump Course Content', run);
  const stopBtn = button('Stop', stop, true);
  button('Save Log', saveLog);

  function updateProgress(current, total) {
    progressWrap.style.display = total ? 'block' : 'none';
    if (!total) return;
    const pct = Math.round((current / total) * 100);
    progressFill.style.width = `${pct}%`;
    progressLabel.textContent = `${current} / ${total} (${pct}%)`;
  }

  window.dumpMyLS = run;
  window.stopMyLSDump = stop;
  window.saveMyLSDumpLog = saveLog;
})();
