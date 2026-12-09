(function () {
  'use strict';

  var CHANNEL_NAME = 'gemini-web-acp';
  var HARNESS_ID = 'gemini-web';
  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  var STRINGS = {
    en: {
      title: 'Gemini Web',
      badgeSignedIn: 'Signed in',
      badgeVisitor: 'Visitor mode',
      badgeSignedOut: 'Not signed in',
      badgeLoading: 'Checking…',
      labelAccount: 'Default account',
      labelPlan: 'Plan',
      labelBrowser: 'Browser',
      labelModels: 'Models',
      browserMissing: 'Not found (install Chrome/Chromium or paste Cookie)',
      noAccount: 'Not signed in',
      visitorAccount: 'Visitor (No Sign-In)',
      expiredAccount: 'Session expired — sign in again',
      btnBrowserLogin: 'Sign in with Chrome',
      btnCancelLogin: 'Cancel sign-in',
      btnVisitor: 'Visitor Mode',
      btnRefresh: 'Refresh Models',
      btnSignOut: 'Sign Out',
      providersTitle: 'Manage accounts & Cookie sign-in in Cindy',
      providersText: 'Add one or more Google accounts via Chrome browser sign-in or Cindy\'s encrypted Cookie input card, and toggle models in Settings → Model Providers → Gemini Web.',
      btnOpenProviders: 'Open Model Providers',
      providersHint: 'Go to Settings → Model Providers → Gemini Web to add accounts (Chrome / Cookie / Visitor) and toggle models.',
      signingInBrowser: 'Opening Chrome… Sign in to Google and wait for gemini.google.com to load.',
      refreshing: 'Refreshing account status and live models…',
      signedInOk: 'Signed in and updated models.',
      signedOutOk: 'Signed out default account.',
      foot: 'Direct StreamGenerate bridge based on magpie-community/plugins (gemini-web). Uses native stateful multi-turn Gemini conversations (1M context window).',
    },
    'zh-CN': {
      title: 'Gemini 网页版',
      badgeSignedIn: '已登录',
      badgeVisitor: '访客模式',
      badgeSignedOut: '未登录',
      badgeLoading: '检测中…',
      labelAccount: '默认账号',
      labelPlan: '套餐',
      labelBrowser: '浏览器',
      labelModels: '已发现模型',
      browserMissing: '未检测到（请安装 Chrome/Chromium 或直接粘贴 Cookie）',
      noAccount: '未登录（点击下方按钮或在「模型供应商」中添加账号）',
      visitorAccount: '访客模式（免登录）',
      expiredAccount: '登录已过期，请重新登录',
      btnBrowserLogin: '独立 Chrome 登录',
      btnCancelLogin: '取消登录',
      btnVisitor: '访客模式',
      btnRefresh: '刷新模型列表',
      btnSignOut: '退出默认账号',
      providersTitle: '在「设置 → 模型供应商」管理多账号与粘贴 Cookie 登录',
      providersText: '前往 Cindy 的「设置 → 模型供应商 → Gemini 网页版」添加多个 Google 账号（支持独立 Chrome 登录、Cindy 加密输入卡粘贴 Cookie 或访客模式），并勾选模型选择器中展示的模型。',
      btnOpenProviders: '打开模型供应商设置',
      providersHint: '请前往「设置 → 模型供应商 → Gemini 网页版」添加账号（浏览器 / 粘贴 Cookie / 访客）并管理模型开关。',
      signingInBrowser: '正在打开独立 Chrome 窗口… 请完成 Google 登录并等待 gemini.google.com 加载完成。',
      refreshing: '正在刷新登录状态与实时模型列表…',
      signedInOk: '登录成功，模型列表已同步到 Cindy。',
      signedOutOk: '已退出默认账号。',
      foot: '基于 magpie-community/plugins (gemini-web) 直连 StreamGenerate 协议，采用 Gemini 原生多轮会话（支持 1M 上下文窗口）。',
    },
  };

  var locale = 'en';
  var busy = false;
  var pendingReqId = null;

  function $(id) { return document.getElementById(id); }
  function t(key) { return (STRINGS[locale] || STRINGS.en)[key] || STRINGS.en[key] || key; }

  function applyStaticCopy() {
    document.documentElement.lang = locale;
    $('title').textContent = t('title');
    $('label-account').textContent = t('labelAccount');
    $('label-plan').textContent = t('labelPlan');
    $('label-browser').textContent = t('labelBrowser');
    $('label-models').textContent = t('labelModels');
    $('btn-browser-login').textContent = t('btnBrowserLogin');
    $('btn-cancel-login').textContent = t('btnCancelLogin');
    $('btn-visitor').textContent = t('btnVisitor');
    $('btn-refresh').textContent = t('btnRefresh');
    $('btn-signout').textContent = t('btnSignOut');
    $('providers-title').textContent = t('providersTitle');
    $('providers-text').textContent = t('providersText');
    $('btn-open-providers').textContent = t('btnOpenProviders');
    $('providers-hint').textContent = t('providersHint');
    $('foot').textContent = t('foot');
  }

  function setNote(text, tone) {
    var el = $('status-note');
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.removeAttribute('data-tone');
      return;
    }
    el.hidden = false;
    el.textContent = text;
    if (tone) el.setAttribute('data-tone', tone);
    else el.removeAttribute('data-tone');
  }

  function setBusy(state, browserLogin) {
    busy = state;
    $('btn-browser-login').disabled = state;
    $('btn-visitor').disabled = state;
    $('btn-refresh').disabled = state;
    $('btn-signout').disabled = state;
    $('btn-cancel-login').hidden = !(state && browserLogin);
  }

  function renderSnapshot(snapshot) {
    if (!snapshot) return;
    if (snapshot.locale) {
      locale = snapshot.locale === 'zh-CN' ? 'zh-CN' : 'en';
      applyStaticCopy();
    }
    var d = snapshot.detection || {};
    var acc = d.account || { state: 'signed-out', mode: 'none' };
    var badge = $('badge');

    if (acc.state === 'signed-in' && acc.mode === 'google') {
      badge.textContent = t('badgeSignedIn');
      badge.setAttribute('data-tone', 'success');
      $('account').textContent = acc.email || 'Google Account';
      $('plan').textContent = acc.plan || 'Google';
      $('btn-signout').hidden = false;
    } else if (acc.state === 'signed-in' && acc.mode === 'visitor') {
      badge.textContent = t('badgeVisitor');
      badge.setAttribute('data-tone', 'warning');
      $('account').textContent = t('visitorAccount');
      $('plan').textContent = 'Visitor';
      $('btn-signout').hidden = false;
    } else {
      badge.textContent = t('badgeSignedOut');
      badge.setAttribute('data-tone', acc.mode === 'expired' ? 'error' : 'warning');
      $('account').textContent = acc.mode === 'expired'
        ? (acc.email ? acc.email + ' (' + t('expiredAccount') + ')' : t('expiredAccount'))
        : t('noAccount');
      $('plan').textContent = '—';
      $('btn-signout').hidden = true;
    }

    $('browser').textContent = d.browserFound ? (d.browserName || 'Chrome') : t('browserMissing');

    var container = $('models');
    container.textContent = '';
    var list = Array.isArray(d.models) ? d.models : [];
    for (var i = 0; i < list.length; i++) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = list[i].name + ' (' + list[i].id + ')';
      container.appendChild(chip);
    }
    if (!list.length) {
      var empty = document.createElement('span');
      empty.textContent = '—';
      container.appendChild(empty);
    }

    if (d.error) setNote(d.error, 'error');
  }

  function newReqId() {
    return 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  }

  function requestDetect(refreshModels) {
    if (!channel) return;
    setBusy(true, false);
    if (refreshModels) setNote(t('refreshing'));
    pendingReqId = newReqId();
    channel.postMessage({ type: 'detect-request', reqId: pendingReqId, refreshModels: Boolean(refreshModels) });
  }

  function requestSignIn(methodId) {
    if (!channel) return;
    setBusy(true, methodId === 'google-browser');
    setNote(methodId === 'google-browser' ? t('signingInBrowser') : t('refreshing'));
    pendingReqId = newReqId();
    channel.postMessage({
      type: 'sign-in-request',
      reqId: pendingReqId,
      methodId: methodId,
    });
  }

  if (channel) {
    channel.onmessage = function (ev) {
      var msg = ev && ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'snapshot-updated' && msg.snapshot) {
        renderSnapshot(msg.snapshot);
        return;
      }
      if (msg.type === 'detect-result' && msg.reqId === pendingReqId) {
        setBusy(false, false);
        if (msg.error) setNote(msg.error, 'error');
        else {
          setNote('');
          renderSnapshot(msg.snapshot);
        }
        return;
      }
      if (msg.type === 'sign-in-result' && msg.reqId === pendingReqId) {
        setBusy(false, false);
        if (msg.snapshot) renderSnapshot(msg.snapshot);
        if (msg.result && msg.result.ok) {
          setNote(t('signedInOk'), 'success');
        } else {
          setNote((msg.result && msg.result.message) || (msg.result && msg.result.error) || 'Sign-in failed', 'error');
        }
        return;
      }
      if (msg.type === 'sign-out-result' && msg.reqId === pendingReqId) {
        setBusy(false, false);
        if (msg.snapshot) renderSnapshot(msg.snapshot);
        setNote(t('signedOutOk'), 'success');
      }
    };
  }

  $('btn-browser-login').addEventListener('click', function () {
    requestSignIn('google-browser');
  });
  $('btn-cancel-login').addEventListener('click', function () {
    if (channel) channel.postMessage({ type: 'cancel-login-request' });
  });
  $('btn-visitor').addEventListener('click', function () {
    requestSignIn('visitor');
  });
  $('btn-refresh').addEventListener('click', function () {
    requestDetect(true);
  });
  $('btn-signout').addEventListener('click', function () {
    if (!channel) return;
    setBusy(true, false);
    pendingReqId = newReqId();
    channel.postMessage({ type: 'sign-out-request', reqId: pendingReqId });
  });

  // Probe /harnesses/open-settings support per plugin-harnesses.md §4.6.4.2
  fetch('/harnesses/open-settings', { method: 'GET' }).then(function (res) {
    if (res.status === 405) {
      $('btn-open-providers').hidden = false;
    } else {
      $('providers-hint').hidden = false;
    }
  }, function () {
    $('providers-hint').hidden = false;
  });

  $('btn-open-providers').addEventListener('click', function () {
    fetch('/harnesses/open-settings', {
      method: 'POST',
      body: JSON.stringify({ id: HARNESS_ID }),
    }).then(function (res) {
      if (!res.ok) $('providers-hint').hidden = false;
    }, function () {
      $('providers-hint').hidden = false;
    });
  });

  // Read host locale from /app-context before initial render.
  fetch('/app-context').then(function (res) { return res.ok ? res.json() : null; }).then(function (ctx) {
    var ui = ctx && (ctx.uiLocale || (ctx.context && ctx.context.uiLocale));
    if (typeof ui === 'string' && ui.toLowerCase().indexOf('zh') === 0) locale = 'zh-CN';
  }, function () {}).finally(function () {
    applyStaticCopy();
    $('badge').textContent = t('badgeLoading');
    requestDetect(false);
  });
})();
