/*
 * Gemini Web ACP - logic page (browser sandbox, launch: resident).
 *
 * Bridges Cindy's /harnesses registry and settings.html with node/worker.cjs:
 *   - Publishes engine availability, account login methods, live models, and modes
 *     via PUT /harnesses on startup, on harnesses-refresh-requested, and after sign-in.
 *   - Never stores cookies or secrets in /kv.
 */
(function () {
  'use strict';

  var CHANNEL_NAME = 'gemini-web-acp';
  var HARNESS_ID = 'gemini-web';
  var DETECT_TIMEOUT_MS = 30000;
  var LOGIN_TIMEOUT_MS = 60000;
  var LOGIN_MAX_TOTAL_MS = 660000;
  var MODES = ['default', 'acceptEdits', 'auto', 'plan'];

  var locale = 'en';
  var lastSnapshot = null;
  var inflightDetect = null;
  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  function pickLocale(context) {
    var value = context && (context.uiLocale || context.locale);
    return typeof value === 'string' && value.toLowerCase().indexOf('zh') === 0 ? 'zh-CN' : 'en';
  }

  function refreshLocale() {
    return Promise.resolve()
      .then(function () { return cindy.request({ kind: 'app-context' }); })
      .then(function (res) {
        if (res && res.ok && res.context) locale = pickLocale(res.context);
      })
      .catch(function () { /* keep previous locale */ });
  }

  function accountMethodsFor(loc) {
    var zh = loc === 'zh-CN';
    return [
      {
        id: 'google-browser',
        label: zh ? 'Google 浏览器登录 (Chrome)' : 'Sign in with Chrome',
        kind: 'browser',
      },
      {
        id: 'google-cookie',
        label: zh ? '粘贴 Gemini Cookie' : 'Paste Gemini Cookie',
        kind: 'secret',
        secretLabel: zh
          ? 'Gemini Cookie（__Secure-1PSID / JSON）'
          : 'Gemini Cookie (__Secure-1PSID / JSON)',
      },
      {
        id: 'visitor',
        label: zh ? '访客模式（免登录）' : 'Visitor Mode (No Sign-In)',
        kind: 'browser',
      },
    ];
  }

  function sanitizeModels(raw) {
    var ALLOWED_EFFORTS = { minimal: true, low: true, medium: true, high: true, xhigh: true, max: true };
    if (!Array.isArray(raw)) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length && out.length < 200; i++) {
      var m = raw[i];
      if (!m || typeof m.id !== 'string' || !m.id || typeof m.name !== 'string' || !m.name) continue;
      if (seen[m.id]) continue;
      seen[m.id] = true;
      var item = { id: m.id.slice(0, 256), name: m.name.slice(0, 200) };
      if (typeof m.description === 'string' && m.description.trim()) {
        item.description = m.description.trim().slice(0, 200);
      }
      if (Array.isArray(m.efforts) && m.efforts.length) {
        var efforts = [];
        for (var j = 0; j < m.efforts.length; j++) {
          var ef = m.efforts[j];
          if (typeof ef === 'string' && ALLOWED_EFFORTS[ef] && efforts.indexOf(ef) < 0) {
            efforts.push(ef);
          }
        }
        if (efforts.length) {
          item.efforts = efforts;
          if (typeof m.defaultEffort === 'string' && efforts.indexOf(m.defaultEffort) >= 0) {
            item.defaultEffort = m.defaultEffort;
          }
        }
      }
      out.push(item);
    }
    return out;
  }

  function publishHarness(detection) {
    var models = sanitizeModels(detection && detection.models);
    var entry = {
      id: HARNESS_ID,
      available: true,
      version: (detection && typeof detection.version === 'string' && detection.version) || '0.1.2',
      remoteWorkspace: true,
      guestWorkspace: true,
      hostToolsOnly: true,
      accounts: { methods: accountMethodsFor(locale) },
      modes: MODES,
      defaultMode: 'default',
    };
    if (models.length) entry.models = models;
    return fetch('/harnesses', {
      method: 'PUT',
      body: JSON.stringify({ harnesses: [entry] }),
    }).then(function (res) {
      if (res.ok) return { status: 'published' };
      return { status: 'failed', httpStatus: res.status };
    }, function () {
      return { status: 'failed' };
    });
  }

  function broadcast(msg) {
    if (channel) {
      try { channel.postMessage(msg); } catch (_) { /* ignore */ }
    }
  }

  function buildSnapshot(detection, publishResult) {
    return {
      locale: locale,
      checkedAt: Date.now(),
      detection: detection,
      publish: publishResult,
    };
  }

  function runDetect(refreshModels) {
    if (inflightDetect && !refreshModels) return inflightDetect;
    var work = refreshLocale()
      .then(function () {
        return cindy.node.request({
          method: 'detect',
          params: { locale: locale, refreshModels: Boolean(refreshModels) },
          timeoutMs: DETECT_TIMEOUT_MS,
        });
      })
      .then(function (res) {
        if (!res || !res.ok) {
          throw new Error((res && res.message) || 'Worker detect failed');
        }
        return res.result;
      })
      .then(function (detection) {
        return publishHarness(detection).then(function (pub) {
          lastSnapshot = buildSnapshot(detection, pub);
          broadcast({ type: 'snapshot-updated', snapshot: lastSnapshot });
          return lastSnapshot;
        });
      })
      .finally(function () {
        if (inflightDetect === work) inflightDetect = null;
      });
    inflightDetect = work;
    return work;
  }

  function handleSignIn(req) {
    var methodId = req.methodId === 'visitor' ? 'visitor' : 'google-browser';
    var params = { methodId: methodId };
    var isBrowser = methodId === 'google-browser';
    return cindy.node.request({
      method: 'signIn',
      params: params,
      timeoutMs: isBrowser ? LOGIN_TIMEOUT_MS : DETECT_TIMEOUT_MS,
      maxTotalMs: isBrowser ? LOGIN_MAX_TOTAL_MS : undefined,
    }).then(function (res) {
      if (!res || !res.ok) {
        return {
          result: { ok: false, error: 'failed', message: (res && res.message) || 'Sign-in RPC failed' },
          snapshot: lastSnapshot,
        };
      }
      var data = res.result || {};
      var detection = data.detection;
      if (!detection) return { result: data.result || { ok: false, error: 'failed' }, snapshot: lastSnapshot };
      return publishHarness(detection).then(function (pub) {
        lastSnapshot = buildSnapshot(detection, pub);
        broadcast({ type: 'snapshot-updated', snapshot: lastSnapshot });
        return { result: data.result || { ok: false, error: 'failed' }, snapshot: lastSnapshot };
      });
    });
  }

  if (channel) {
    channel.onmessage = function (ev) {
      var msg = ev && ev.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'detect-request') {
        broadcast({ type: 'detect-ack', reqId: msg.reqId });
        runDetect(Boolean(msg.refreshModels)).then(function (snapshot) {
          broadcast({ type: 'detect-result', reqId: msg.reqId, snapshot: snapshot });
        }, function (err) {
          broadcast({ type: 'detect-result', reqId: msg.reqId, error: String((err && err.message) || err) });
        });
        return;
      }

      if (msg.type === 'sign-in-request') {
        broadcast({ type: 'sign-in-ack', reqId: msg.reqId });
        handleSignIn(msg).then(function (out) {
          broadcast({ type: 'sign-in-result', reqId: msg.reqId, result: out.result, snapshot: out.snapshot });
        }, function (err) {
          broadcast({ type: 'sign-in-result', reqId: msg.reqId, result: { ok: false, error: 'failed', message: String((err && err.message) || err) } });
        });
        return;
      }

      if (msg.type === 'cancel-login-request') {
        cindy.node.request({ method: 'cancelLogin', params: {}, timeoutMs: 5000 }).catch(function () {});
        return;
      }

      if (msg.type === 'sign-out-request') {
        broadcast({ type: 'sign-out-ack', reqId: msg.reqId });
        cindy.node.request({ method: 'signOut', params: {}, timeoutMs: 15000 }).then(function (res) {
          var detection = res && res.ok && res.result && res.result.detection;
          if (!detection) return runDetect(false);
          return publishHarness(detection).then(function (pub) {
            lastSnapshot = buildSnapshot(detection, pub);
            broadcast({ type: 'snapshot-updated', snapshot: lastSnapshot });
            return lastSnapshot;
          });
        }).then(function (snapshot) {
          broadcast({ type: 'sign-out-result', reqId: msg.reqId, snapshot: snapshot });
        }, function (err) {
          broadcast({ type: 'sign-out-result', reqId: msg.reqId, error: String((err && err.message) || err) });
        });
      }
    };
  }

  cindy.onHostMessage(function (msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'harnesses-refresh-requested') {
      runDetect(true).catch(function () {});
      return;
    }
    if (msg.type === 'event' && msg.name === 'node-notification' && msg.method === 'account-ready') {
      runDetect(true).catch(function () {});
      return;
    }
    if (msg.type === 'locale-changed') {
      refreshLocale().then(function () {
        if (lastSnapshot && lastSnapshot.detection) {
          return publishHarness(lastSnapshot.detection).then(function (pub) {
            lastSnapshot = buildSnapshot(lastSnapshot.detection, pub);
            broadcast({ type: 'snapshot-updated', snapshot: lastSnapshot });
          });
        }
      }).catch(function () {});
    }
  });

  // Initial startup publication so Cindy's Model Providers & model picker see Gemini Web immediately.
  runDetect(false).catch(function () {
    publishHarness({ version: '0.1.2', models: [] }).catch(function () {});
  });
})();
