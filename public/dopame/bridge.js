// Butler-call handlers for Gitea (public/dopame/bridge.js).
//
// Declarations live in acde.config.jsonc (`actions`); this file holds the
// handlers. This file cannot register itself: it exposes the handlers on
// window.__dopameBridge and a register() function that the loader snippet
// injected by src/server.ts (right after this script's tag) calls with
// the 1.2.3 action module (acde:actions). This file is served as a plain
// script (injected into the Gitea pages by src/server.ts); it is NOT
// bundled, and it deliberately never imports the action module itself —
// the loader does that, so `acdev check` never sees an import here.
//
// How the handlers work: Gitea's UI is server-rendered HTML (full-page
// navigation), so a handler cannot drive the UI across a page load — its
// JS context would be destroyed. Instead each handler performs the action
// with fetch: it GETs the form page, takes the CSRF token if the page
// carries one (Gitea 28.4.0 renders none, and a token-less POST works)
// and, for create_repository, the logged-in user's id out of the HTML,
// then POSTs the form. Same-origin fetch carries the login cookie, so
// the action runs as the logged-in user. Every step returns a structured
// error naming the failed step, so a Butler call never hangs and a
// failure is diagnosable.
//
// Form field names are from Gitea 28.4.0's templates (go-gitea/gitea,
// tag v28.4.0): user/auth/signup_inner.tmpl (user_name, email, password,
// retype), repo/create.tmpl (uid, repo_name, private, description,
// auto_init), repo/issue/new_form.tmpl + comment_tab.tmpl (title,
// content), org/create.tmpl (org_name, visibility). If Gitea's UI changes
// these, the handlers fail with a structured error and the walkthrough
// (not a guess) should correct them.
//
// The file is also require()-able in Node (UMD): the Node test exercises
// validateArgs() without a DOM; the handlers are browser-only.

(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.__dopameBridge = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Action metadata, mirroring acde.config.jsonc (used by validateArgs).
  var ACTIONS = {
    register_account: { required: ['username', 'email', 'password'], strings: ['username', 'email', 'password'] },
    create_repository: { required: ['name'], strings: ['name', 'description'], booleans: ['private', 'initialize'] },
    create_issue: { required: ['owner', 'repo', 'title'], strings: ['owner', 'repo', 'title', 'body'] },
    create_organization: { required: ['name'], strings: ['name'] },
  };

  function validateArgs(name, args) {
    var spec = ACTIONS[name];
    if (!spec) return { ok: false, error: { code: 'unknown_action', message: 'no such action: ' + name } };
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: { code: 'bad_args', message: 'args must be an object' } };
    }
    for (var i = 0; i < spec.required.length; i++) {
      var key = spec.required[i];
      if (typeof args[key] !== 'string' || args[key].length === 0) {
        return { ok: false, error: { code: 'bad_args', message: 'missing or empty required field: ' + key } };
      }
    }
    for (var j = 0; j < (spec.strings || []).length; j++) {
      var skey = spec.strings[j];
      if (args[skey] !== undefined && typeof args[skey] !== 'string') {
        return { ok: false, error: { code: 'bad_args', message: 'field must be a string: ' + skey } };
      }
    }
    for (var k = 0; k < (spec.booleans || []).length; k++) {
      var bkey = spec.booleans[k];
      if (args[bkey] !== undefined && typeof args[bkey] !== 'boolean') {
        return { ok: false, error: { code: 'bad_args', message: 'field must be a boolean: ' + bkey } };
      }
    }
    return { ok: true };
  }

  function err(code, message) {
    return { ok: false, error: { code: code, message: message } };
  }
  function okOut(output) {
    return { ok: true, output: output };
  }

  // --- form helpers (browser only; never called in Node) ------------------

  // Value of a hidden <input name="NAME" value="..."> in a page's HTML
  // (either attribute order). Returns null if not found.
  function extractHidden(html, name) {
    var m1 = html.match(new RegExp('name="' + name + '"[^>]*value="([^"]+)"'));
    if (m1) return m1[1];
    var m2 = html.match(new RegExp('value="([^"]+)"[^>]*name="' + name + '"'));
    if (m2) return m2[1];
    return null;
  }

  // Gitea's CSRF token: a hidden _csrf input in forms, and also a
  // <meta name="_csrf"> on every page — on older versions. Gitea 28.4.0
  // renders neither (verified: no _csrf anywhere on the signup/login
  // pages), and a token-less POST works, so this returns null and the
  // handlers omit _csrf from the POST in that case.
  function extractCsrf(html) {
    var v = extractHidden(html, '_csrf');
    if (v) return v;
    var m = html.match(/<meta[^>]*name="_csrf"[^>]*content="([^"]+)"/)
      || html.match(/<meta[^>]*content="([^"]+)"[^>]*name="_csrf"/);
    return m ? m[1] : null;
  }

  // GET a form page and return its HTML. Throws if the page cannot be
  // fetched or if Gitea sent us to the login page (not logged in).
  async function getFormPage(path) {
    var res = await fetch(path, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('GET ' + path + ' failed: HTTP ' + res.status);
    if (res.url.indexOf('/user/login') !== -1) throw new Error('not logged in (redirected to login)');
    return await res.text();
  }

  // POST a form (URL-encoded). fetch follows redirects, so res.url is the
  // final page. Returns the Response.
  async function postForm(path, fields) {
    var body = new URLSearchParams();
    for (var k in fields) {
      if (fields[k] !== undefined && fields[k] !== null) body.append(k, String(fields[k]));
    }
    return await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  // A form POST succeeded if it answered OK and left the form page (a
  // validation failure re-renders the form at the same URL). Gitea 28's
  // form-fetch-action forms are an exception: they answer HTTP 200 with
  // a JSON body {"redirect": "/..."} and the URL does not change, so a
  // JSON redirect counts as success too (verified: create_issue got
  // 200 + {"redirect": "/owner/repo/issues/3"} while the issue was
  // created). On success returns the Response, with `redirectUrl` set
  // (absolute URL) when the server sent a JSON redirect; otherwise
  // throws with a diagnostic.
  async function checkFormResult(res, formPath, what) {
    if (res.url.indexOf('/user/login') !== -1) throw new Error(what + ': not logged in (redirected to login)');
    if (!res.ok) throw new Error(what + ': HTTP ' + res.status + ' at ' + res.url);
    var ctype = '';
    try { ctype = res.headers.get('content-type') || ''; } catch (e) { /* no headers */ }
    if (ctype.indexOf('application/json') !== -1) {
      try {
        var data = await res.clone().json();
        if (data && typeof data.redirect === 'string' && data.redirect.length > 0) {
          try { res.redirectUrl = new URL(data.redirect, res.url).href; }
          catch (e2) { res.redirectUrl = data.redirect; }
          return res;
        }
      } catch (e3) { /* not usable JSON: fall through to the URL check */ }
    }
    if (res.url.indexOf(formPath) !== -1) {
      throw new Error(what + ': form rejected (still on ' + formPath + ' — validation failed?)');
    }
    return res;
  }

  // --- handlers -----------------------------------------------------------

  async function registerAccount(args) {
    var v = validateArgs('register_account', args);
    if (!v.ok) return v;
    try {
      var html = await getFormPage('/user/sign_up');
      // 28.4.0 renders no _csrf; postForm drops a null _csrf, so the
      // POST goes out token-less (verified to work).
      var csrf = extractCsrf(html);
      var res = await postForm('/user/sign_up', {
        user_name: args.username,
        email: args.email,
        password: args.password,
        retype: args.password,
        _csrf: csrf,
      });
      await checkFormResult(res, '/user/sign_up', 'register_account');
      return okOut({ username: args.username, created: true });
    } catch (e) {
      return err('ui_failed', 'register_account: ' + e.message);
    }
  }

  async function createRepository(args) {
    var v = validateArgs('create_repository', args);
    if (!v.ok) return v;
    try {
      var html = await getFormPage('/repo/create');
      var csrf = extractCsrf(html);
      var uid = extractHidden(html, 'uid');
      if (!uid) throw new Error('user id (uid) not found on the create-repository page');
      var fields = {
        uid: uid,
        repo_name: args.name,
        description: args.description || '',
        _csrf: csrf,
      };
      if (args.private) fields.private = 'on';
      if (args.initialize !== false) fields.auto_init = 'on';
      var res = await postForm('/repo/create', fields);
      await checkFormResult(res, '/repo/create', 'create_repository');
      return okOut({ name: args.name, created: true, url: res.redirectUrl || res.url });
    } catch (e) {
      return err('ui_failed', 'create_repository: ' + e.message);
    }
  }

  async function createIssue(args) {
    var v = validateArgs('create_issue', args);
    if (!v.ok) return v;
    try {
      var formPath = '/' + args.owner + '/' + args.repo + '/issues/new';
      var html2 = await getFormPage(formPath);
      var csrf2 = extractCsrf(html2);
      var res2 = await postForm(formPath, {
        title: args.title,
        content: args.body || '',
        _csrf: csrf2,
      });
      await checkFormResult(res2, '/issues/new', 'create_issue');
      return okOut({ title: args.title, created: true, url: res2.redirectUrl || res2.url });
    } catch (e) {
      return err('ui_failed', 'create_issue: ' + e.message);
    }
  }

  async function createOrganization(args) {
    var v = validateArgs('create_organization', args);
    if (!v.ok) return v;
    try {
      var html3 = await getFormPage('/org/create');
      var csrf3 = extractCsrf(html3);
      var res3 = await postForm('/org/create', {
        org_name: args.name,
        visibility: '0',
        _csrf: csrf3,
      });
      await checkFormResult(res3, '/org/create', 'create_organization');
      return okOut({ name: args.name, created: true, url: res3.url });
    } catch (e) {
      return err('ui_failed', 'create_organization: ' + e.message);
    }
  }

  var HANDLERS = {
    register_account: registerAccount,
    create_repository: createRepository,
    create_issue: createIssue,
    create_organization: createOrganization,
  };

  // Register the handlers with the Butler action system. The action
  // module is passed in by the loader snippet injected by src/server.ts
  // (right after this script's tag); this file never imports it itself,
  // so `acdev check` accepts the file. The handlers are registered with
  // the 1.2.3 action module at page load.
  function register(actionsModule) {
    var actions = actionsModule && (actionsModule.actions || actionsModule.default);
    if (!actions || typeof actions.handle !== 'function') {
      throw new Error('register() needs the action module (an object with handle())');
    }
    for (var name in HANDLERS) {
      (function (n) {
        actions.handle(n, async function (args) {
          var v = validateArgs(n, args);
          if (!v.ok) return v;
          return HANDLERS[n](args);
        });
      })(name);
    }
    // eslint-disable-next-line no-console
    console.log('[gitea] bridge: registered 4 actions');
  }

  return { version: 1, ACTIONS: ACTIONS, validateArgs: validateArgs, HANDLERS: HANDLERS, register: register };
});

// No autostart: the bridge only exposes its API. Registration happens
// through register() once the platform provides the action module.
