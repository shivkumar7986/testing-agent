// End-to-end Playwright fixture tests verifying Phase 2 drawer filtering, rich-text fill, ghost recovery, and pre-submit guard.
// Run with `npx tsx --test packages/executor/src/autonomous/__tests__/phase2Fixture.test.ts`.
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import type { ChecklistItem } from '@testing-agent/shared'
import { SecretVault } from '../../index'
import {
  buildGhostOverlayFinding,
  checkPreSubmitRequiredInvariant,
  findPreviewFinalSubmitCta,
} from '../../autonomousRunner'
import { detectForm } from '../../standards/detectForm'
import { act } from '../act'
import { executeClickAction, waitForEnabledIfCta } from '../act/click'
import { DOM_HELPERS_INIT_SCRIPT } from '../domHelpers'
import { observe, serializeObservation, type Observation, type ObservedElement } from '../observe'
import { classifyView } from '../proofGate'
import { attachTelemetry } from '../telemetry'
import { collectFeedback, verifyExpectation } from '../verify'

// --- Local HTTP Fixture Server ---

interface FixtureServerHandle {
  baseUrl: string
  resetAccounts: () => void
  close: () => Promise<void>
}

/** Builds the multi-section legacy registration HTML page with hidden drawer, rich-text editor, and preview mode. */
function buildFixtureHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Business Directory Registration</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Arial, sans-serif; color: #1f2937; background: #f9fafb; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 28px; background: #111827; color: #ffffff;
    }
    .signin-btn {
      background: #facc15; color: #111827; border: none; padding: 8px 16px;
      font-weight: 700; border-radius: 4px; cursor: pointer;
    }
    .logout-btn {
      background: #374151; color: #ffffff; border: none; padding: 8px 16px;
      font-weight: 600; border-radius: 4px; cursor: pointer; display: none;
    }
    main { max-width: 720px; margin: 24px 40px 80px; background: #ffffff; padding: 24px; border: 1px solid #e5e7eb; }
    .form-section { margin-bottom: 24px; }
    .form-group { margin-bottom: 14px; }
    .form-group label { display: block; font-weight: 600; margin-bottom: 6px; }
    .form-group input[type="text"],
    .form-group input[type="email"],
    .form-group input[type="password"],
    .form-group input[type="tel"],
    .form-group select {
      width: 100%; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 4px;
    }
    .fold-spacer {
      height: 540px; margin: 20px 0; padding: 16px; background: #f3f4f6;
      border: 1px dashed #d1d5db; color: #6b7280;
    }
    .wysiwyg-toolbar {
      display: flex; gap: 6px; padding: 6px; background: #f3f4f6;
      border: 1px solid #d1d5db; border-bottom: none;
    }
    .wysiwyg-toolbar button {
      padding: 2px 8px; font-weight: 700; cursor: pointer; background: #ffffff; border: 1px solid #cbd5e1;
    }
    .richtext-box {
      min-height: 96px; padding: 10px; border: 1px solid #d1d5db; background: #ffffff; outline: none;
    }
    .word-counter { font-size: 12px; color: #6b7280; margin-top: 4px; }
    .custom-checkbox-group {
      position: relative; display: flex; align-items: center; min-height: 26px; margin-top: 12px;
    }
    .custom-checkbox-group input[type="checkbox"] {
      opacity: 0; position: absolute; left: 2px; top: 4px; width: 18px; height: 18px; margin: 0;
    }
    .custom-checkbox-group label {
      display: inline-block; padding-left: 28px; cursor: pointer; font-weight: 600; margin: 0;
    }
    .primary-btn {
      background: #2563eb; color: #ffffff; border: none; padding: 10px 20px;
      font-weight: 700; border-radius: 4px; cursor: pointer;
    }
    .secondary-btn {
      background: #e5e7eb; color: #111827; border: none; padding: 10px 18px;
      font-weight: 600; border-radius: 4px; cursor: pointer; margin-right: 12px;
    }
    /* Collapsed invisible floating Feedback side drawer */
    .feedback-drawer.invisible {
      position: fixed; right: 0; top: 140px; width: 260px; padding: 16px;
      background: #ffffff; border: 1px solid #d1d5db; opacity: 0; z-index: 40;
    }
    /* Off-screen transform-collapsed Feedback drawer */
    .feedback-drawer-slide {
      position: fixed; right: 0; top: 260px; width: 260px; padding: 16px;
      background: #ffffff; border: 1px solid #d1d5db; z-index: 40;
      transform: translateX(100%); visibility: hidden;
    }
    .star { color: #dc2626; margin-left: 2px; }
    /* Sign-in modal */
    .modal-backdrop-wrap {
      display: none; position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45);
      z-index: 1200; align-items: center; justify-content: center;
    }
    .modal-backdrop-wrap.open { display: flex; }
    .modal-card {
      width: 380px; background: #ffffff; border-radius: 6px; padding: 20px; position: relative;
    }
    .modal-close {
      position: absolute; right: 12px; top: 10px; border: none; background: transparent;
      font-size: 20px; cursor: pointer;
    }
    .error-banner {
      display: none; color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca;
      padding: 8px; margin-bottom: 10px; border-radius: 4px; font-size: 13px;
    }
    .submit-ghost-wrap { position: relative; display: inline-block; }
    .ghost-submit-layer.invisible {
      position: absolute; inset: -20px; opacity: 0; pointer-events: auto; z-index: 60;
    }
  </style>
</head>
<body>
  <header>
    <strong>LegacyBiz Portal</strong>
    <div>
      <button type="button" id="header-signin-btn" class="signin-btn">SIGN IN</button>
      <button type="button" id="header-logout-btn" class="logout-btn">Logout</button>
    </div>
  </header>

  <!-- Collapsed floating Feedback drawer (opacity: 0, .invisible) -->
  <div id="feedback-drawer" class="feedback-drawer invisible">
    <h4>Quick Feedback</h4>
    <form id="feedback-form">
      <input type="text" name="Fname" placeholder="Fname" required />
      <input type="email" name="Emailf" placeholder="Emailf" required />
      <textarea name="Feedback" placeholder="Feedback" required></textarea>
      <button type="submit" id="feedback-submit-btn">SUBMIT</button>
    </form>
  </div>

  <!-- Off-screen CSS transform + visibility:hidden Feedback drawer -->
  <div id="feedback-drawer-slide" class="feedback-drawer-slide">
    <h4>Feedback Form</h4>
    <form id="feedback-slide-form">
      <input type="text" name="Fname" placeholder="Fname" required />
      <input type="email" name="Emailf" placeholder="Emailf" required />
      <textarea name="Feedback" placeholder="Feedback" required></textarea>
      <button type="submit" id="feedback-slide-submit-btn">SUBMIT</button>
    </form>
  </div>

  <main>
    <div id="form-view">
      <h1>Register Business Account</h1>
      <form id="reg-form">
        <section class="form-section">
          <h2>Account Credentials</h2>
          <div class="form-group">
            <label for="company">Company Name *</label>
            <input id="company" name="company" type="text" required />
          </div>
          <div class="form-group">
            <label for="email">Email *</label>
            <input id="email" name="email" type="email" required />
          </div>
          <div class="form-group">
            <label for="password">Password *</label>
            <input id="password" name="password" type="password" required />
          </div>
          <div class="form-group">
            <label for="confirm_password">Confirm Password *</label>
            <input id="confirm_password" name="confirm_password" type="password" required />
          </div>
        </section>

        <div class="fold-spacer">
          Scroll down to complete Business Description, Contact Details, State/City, and Terms.
        </div>

        <section class="form-section">
          <h2>Business Profile &amp; Contact Details</h2>
          <div class="form-group">
            <label>Description *</label>
            <div class="wysiwyg-toolbar" role="toolbar">
              <button type="button" tabindex="-1">B</button>
              <button type="button" tabindex="-1">I</button>
              <button type="button" tabindex="-1">U</button>
            </div>
            <div id="description-editor" class="richtext-box" contenteditable="true" aria-required="true"></div>
            <div id="desc-word-count" class="word-counter" data-keyup-count="0">0 words</div>
          </div>

          <div class="form-group">
            <label for="phone">Phone</label><span class="star">*</span>
            <input id="phone" name="phone" type="tel" />
          </div>
          <div class="form-group">
            <label for="address">Address *</label>
            <input id="address" name="address" type="text" required />
          </div>
          <div class="form-group">
            <label for="postal_code">Postal Code *</label>
            <input id="postal_code" name="postal_code" type="text" required />
          </div>
          <div class="form-group">
            <label for="state">State *</label>
            <select id="state" name="state" required>
              <option value="">Select State</option>
              <option value="Maharashtra">Maharashtra</option>
              <option value="Karnataka">Karnataka</option>
            </select>
          </div>
          <div class="form-group">
            <label for="city">City *</label>
            <select id="city" name="city" required>
              <option value="">Select City</option>
            </select>
          </div>
          <div class="custom-checkbox-group">
            <input id="terms" name="terms" type="checkbox" required />
            <label for="terms" id="terms-label">I agree to the Terms &amp; Conditions *</label>
          </div>
        </section>

        <button type="button" id="preview-submit-btn" class="primary-btn">Preview &amp; Submit</button>
        <a href="#top" id="back-top-btn" style="margin-left: 12px;">back top</a>
      </form>
    </div>

    <div id="preview-view" style="display: none;">
      <h1>Preview Registration Details</h1>
      <p>Review your details below and click SUBMIT to activate your account.</p>
      <dl id="preview-summary">
        <dt>Company</dt><dd id="echo-company"></dd>
        <dt>Email</dt><dd id="echo-email"></dd>
        <dt>Description</dt><dd id="echo-description"></dd>
        <dt>Phone</dt><dd id="echo-phone"></dd>
        <dt>Address</dt><dd id="echo-address"></dd>
        <dt>Postal Code</dt><dd id="echo-postal"></dd>
        <dt>Location</dt><dd id="echo-location"></dd>
      </dl>
      <div style="margin-top: 24px;">
        <button type="button" id="preview-edit-btn" class="secondary-btn">Edit</button>
        <span class="submit-ghost-wrap">
          <button type="button" id="final-submit-btn" class="primary-btn">SUBMIT</button>
          <div id="ghost-submit-overlay" class="ghost-submit-layer invisible" style="display: none;"></div>
        </span>
      </div>
    </div>

    <div id="activation-view" style="display: none;">
      <h1>Account Activated</h1>
      <p role="status">Thank you! Your registration has been submitted and your account is now active.</p>
    </div>
  </main>

  <div id="signin-modal" class="modal-backdrop-wrap" role="dialog" aria-modal="true" aria-hidden="true">
    <div class="modal-card">
      <button type="button" id="signin-close-btn" class="modal-close" aria-label="Close">×</button>
      <h3>Sign In</h3>
      <div id="signin-error" class="error-banner" role="alert"></div>
      <form id="signin-form">
        <div class="form-group">
          <label for="signin-email">Email *</label>
          <input id="signin-email" name="signin_email" type="email" required />
        </div>
        <div class="form-group">
          <label for="signin-password">Password *</label>
          <input id="signin-password" name="signin_password" type="password" required />
        </div>
        <button type="submit" id="signin-submit-btn" class="primary-btn">Sign In</button>
      </form>
    </div>
  </div>

  <script>
    (function () {
      var citiesByState = {
        Maharashtra: ['Mumbai', 'Pune'],
        Karnataka: ['Bengaluru', 'Mysuru']
      };
      var stateSel = document.getElementById('state');
      var citySel = document.getElementById('city');
      stateSel.addEventListener('change', function () {
        var chosen = stateSel.value;
        citySel.innerHTML = '<option value="">Select City</option>';
        (citiesByState[chosen] || []).forEach(function (city) {
          var opt = document.createElement('option');
          opt.value = city;
          opt.textContent = city;
          citySel.appendChild(opt);
        });
      });

      var editor = document.getElementById('description-editor');
      var counter = document.getElementById('desc-word-count');
      var keyupEvents = 0;
      editor.addEventListener('keyup', function () {
        keyupEvents += 1;
        var text = (editor.innerText || editor.textContent || '').trim();
        var words = text ? text.split(/\\s+/).filter(Boolean).length : 0;
        counter.setAttribute('data-keyup-count', String(keyupEvents));
        counter.textContent = words + ' words';
      });

      var formView = document.getElementById('form-view');
      var previewView = document.getElementById('preview-view');
      var activationView = document.getElementById('activation-view');
      var ghostOverlay = document.getElementById('ghost-submit-overlay');
      var hasGhostFlag = new URLSearchParams(window.location.search).get('ghostOverlay') === '1';

      document.getElementById('preview-submit-btn').addEventListener('click', function () {
        document.getElementById('echo-company').textContent = document.getElementById('company').value;
        document.getElementById('echo-email').textContent = document.getElementById('email').value;
        document.getElementById('echo-description').textContent = (editor.innerText || editor.textContent || '').trim();
        document.getElementById('echo-phone').textContent = document.getElementById('phone').value;
        document.getElementById('echo-address').textContent = document.getElementById('address').value;
        document.getElementById('echo-postal').textContent = document.getElementById('postal_code').value;
        document.getElementById('echo-location').textContent = stateSel.value + ' / ' + citySel.value;
        formView.style.display = 'none';
        previewView.style.display = 'block';
        if (hasGhostFlag) {
          ghostOverlay.style.display = 'block';
        }
        window.scrollTo(0, 0);
      });

      document.getElementById('preview-edit-btn').addEventListener('click', function () {
        previewView.style.display = 'none';
        formView.style.display = 'block';
      });

      document.getElementById('final-submit-btn').addEventListener('click', function () {
        var email = document.getElementById('email').value;
        var password = document.getElementById('password').value;
        fetch('/api/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email, password: password })
        }).then(function (res) {
          if (res.ok) {
            ghostOverlay.style.display = 'none';
            previewView.style.display = 'none';
            activationView.style.display = 'block';
          }
        });
      });

      var modal = document.getElementById('signin-modal');
      var signinBtn = document.getElementById('header-signin-btn');
      var logoutBtn = document.getElementById('header-logout-btn');
      var signinErr = document.getElementById('signin-error');

      function syncHeaderAuth() {
        var loggedIn = document.cookie.indexOf('qa_session=') !== -1;
        signinBtn.style.display = loggedIn ? 'none' : 'inline-block';
        logoutBtn.style.display = loggedIn ? 'inline-block' : 'none';
      }
      syncHeaderAuth();

      signinBtn.addEventListener('click', function () {
        signinErr.style.display = 'none';
        signinErr.textContent = '';
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
      });

      document.getElementById('signin-close-btn').addEventListener('click', function () {
        modal.classList.remove('open');
        modal.setAttribute('aria-hidden', 'true');
      });

      document.getElementById('signin-form').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var email = document.getElementById('signin-email').value;
        var password = document.getElementById('signin-password').value;
        fetch('/api/signin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email, password: password })
        }).then(function (res) {
          return res.json().then(function (body) { return { ok: res.ok, body: body }; });
        }).then(function (outcome) {
          if (!outcome.ok) {
            signinErr.textContent = outcome.body.error || 'Account not activated';
            signinErr.style.display = 'block';
            return;
          }
          modal.classList.remove('open');
          modal.setAttribute('aria-hidden', 'true');
          syncHeaderAuth();
        });
      });

      logoutBtn.addEventListener('click', function () {
        fetch('/api/logout', { method: 'POST' }).then(function () {
          syncHeaderAuth();
        });
      });
    })();
  </script>
</body>
</html>`
}

/** Reads and parses a small JSON request body from an incoming HTTP request. */
function readJsonBody(req: http.IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, string>)
      } catch {
        resolve({})
      }
    })
  })
}

/** Starts the self-contained local fixture server on an ephemeral loopback port (`0`). */
async function startFixtureServer(): Promise<FixtureServerHandle> {
  const activatedAccounts = new Map<string, string>()
  const html = buildFixtureHtml()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/images/submit-btn.png') {
      const onePxPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64'
      )
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(onePxPng)
      return
    }
    if (req.method === 'GET' && url.pathname === '/preview-image-submit') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Preview Registration</title></head>
<body>
  <main>
    <h1>Preview Registration</h1>
    <h3>Test Corp</h3>
    <p>qa.image@example.test · 9876543210 · Mumbai</p>
    <form id="preview-confirm-form" method="post" action="/preview-image-submit">
      <button type="button" id="edit-btn">Edit</button>
      <input type="image" id="img-submit" src="/images/submit-btn.png" width="120" height="40" />
    </form>
  </main>
</body>
</html>`)
      return
    }
    if (req.method === 'GET' && url.pathname === '/preview-image-mangled') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Preview Registration</title></head>
<body>
  <main>
    <h1>Preview Registration</h1>
    <h3>Test Corp</h3>
    <p>qa.image@example.test · 9876543210 · Mumbai</p>
    <form id="preview-confirm-form" method="post" action="/preview-image-submitted">
      <button type="button" id="edit-btn">Edit</button>
      <input type="image" name="ctl00$MainContent$log" src="/images/submit-btn.png" width="120" height="40" />
    </form>
  </main>
</body>
</html>`)
      return
    }
    if (req.method === 'POST' && url.pathname === '/preview-image-submitted') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Registration Submitted</title></head>
<body>
  <main>
    <h1>Registration Submitted</h1>
    <p role="status">Thank you! Your registration has been submitted successfully.</p>
  </main>
</body>
</html>`)
      return
    }
    if (req.method === 'GET' && url.pathname === '/disabled-buttons') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Disabled Button Diagnostics</title></head>
<body>
  <main>
    <h1>Submit Controls</h1>
    <form id="disabled-test-form" onsubmit="event.preventDefault(); document.getElementById('status-msg').textContent = 'Clicked decorative button';">
      <button type="submit" id="decorative-disabled-btn" class="disabled" style="pointer-events: auto;">Submit Decorative</button>
      <button type="submit" id="native-disabled-btn" disabled>Submit Native</button>
      <button type="submit" id="aria-disabled-btn" aria-disabled="true">Submit Aria</button>
      <p id="status-msg" role="status"></p>
    </form>
  </main>
</body>
</html>`)
      return
    }
    if (req.method === 'GET' && url.pathname === '/inline-red-errors') {
      const withErrors = url.searchParams.get('errors') === '1'
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Register</title></head>
<body>
  <main>
    <h1>Register Account</h1>
    <form id="inline-err-form" method="post" action="/inline-red-errors?errors=1">
      <div class="form-group">
        <label for="pwd">Password *</label>
        <input id="pwd" name="password" type="password" />
        ${withErrors ? '<span style="color: rgb(220, 38, 38);">Must 6-50 characters long. Only hyphen and Underscore is allowed, space not allowed</span>' : ''}
      </div>
      <div class="form-group">
        <label for="postal">Postal Code *</label>
        <input id="postal" name="postal_code" type="text" />
        ${withErrors ? '<div style="color: rgb(220, 38, 38);">The Postal Code field is required.</div>' : ''}
      </div>
      <button type="submit" id="submit-btn">Submit</button>
    </form>
  </main>
</body>
</html>`)
      return
    }
    if (req.method === 'GET' && url.pathname === '/multi-input-errors') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Multi Input Validation</title></head>
<body>
  <main>
    <h1>Business Details</h1>
    <form id="multi-input-form" method="post" action="/multi-input-errors">
      <div class="form-group">
        <label for="biz_addr">Business Address *</label>
        <input id="biz_addr" name="address" type="text" />
        <span class="help-block" style="color: rgb(220, 38, 38);">The Address field is required.</span>
        <label for="biz_web">Website Url</label>
        <input id="biz_web" name="website" type="text" />
        <span class="help-block" style="color: rgb(107, 114, 128);">Optional company website</span>
      </div>
      <div class="form-group">
        <label for="mobile_num">Mobile</label>
        <input id="mobile_num" name="mobile" type="text" />
        <label for="phone_num">Phone</label>
        <input id="phone_num" name="phone" type="text" />
        <span class="help-block" style="color: rgb(220, 38, 38);">The Phone field is required.</span>
      </div>
      <button type="submit" id="multi-submit-btn">Save</button>
    </form>
  </main>
</body>
</html>`)
      return
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/register')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/activate') {
      const body = await readJsonBody(req)
      const email = (body.email || '').trim().toLowerCase()
      const password = body.password || ''
      if (!email || !password) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Email and password required' }))
        return
      }
      activatedAccounts.set(email, password)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/signin') {
      const body = await readJsonBody(req)
      const email = (body.email || '').trim().toLowerCase()
      const password = body.password || ''
      const expectedPwd = activatedAccounts.get(email)
      if (!expectedPwd || expectedPwd !== password) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Account not activated or invalid credentials' }))
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `qa_session=active_${encodeURIComponent(email)}; Path=/; SameSite=Lax`,
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'qa_session=; Max-Age=0; Path=/; SameSite=Lax',
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    resetAccounts: () => activatedAccounts.clear(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

// --- Test Helpers ---

/** Finds a required `ObservedElement` in `obs` matching a predicate, failing the test clearly if missing. */
function requireElement(
  obs: Observation,
  predicate: (el: ObservedElement) => boolean,
  desc: string
): ObservedElement {
  const found = obs.elements.find(predicate)
  assert.ok(found, `Expected observed element for ${desc}, saw: ${obs.elements.map((e) => `${e.id}:${e.role}:${e.name}`).join(', ')}`)
  return found
}

/** Creates a minimal `ChecklistItem` fixture with the given `kind`. */
function makeChecklistItem(id: string, kind: ChecklistItem['kind'], title: string): ChecklistItem {
  return {
    id,
    area: 'forms',
    kind,
    title,
    scenarios: [],
    risk: kind === 'form_validation' ? 'safe' : 'mutating',
    status: 'in_progress',
    evidenceStepIds: [],
  }
}

/** Creates a fresh isolated browser context + page at 1280x720 with `__sentinelDom` helpers attached. */
async function openFixturePage(
  browser: Browser,
  url: string,
  baseUrl: string
): Promise<{ context: BrowserContext; page: Page; telemetry: ReturnType<typeof attachTelemetry>; vault: SecretVault }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  // Guard against esbuild/tsx keepNames __name() helpers injected inside Playwright evaluate() callbacks
  await context.addInitScript('if (typeof globalThis.__name === "undefined") { globalThis.__name = function(t) { return t; }; }')
  await context.addInitScript(DOM_HELPERS_INIT_SCRIPT)
  const page = await context.newPage()
  const telemetry = attachTelemetry(page, baseUrl)
  const vault = new SecretVault()
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  return { context, page, telemetry, vault }
}

/** Fills all above-the-fold and below-the-fold required registration fields via `act()`. */
async function fillCompleteRegistrationForm(
  page: Page,
  telemetry: ReturnType<typeof attachTelemetry>,
  baseUrl: string,
  vault: SecretVault,
  creds: { email: string; password: string }
): Promise<Observation> {
  let obs = await observe(page, telemetry, vault)

  const company = requireElement(obs, (e) => e.role === 'textbox' && /company name/i.test(e.name), 'Company Name')
  const email = requireElement(obs, (e) => e.role === 'textbox' && /^email/i.test(e.name), 'Email')
  const pwd = requireElement(obs, (e) => e.widget === 'password' && /^password/i.test(e.name), 'Password')
  const confirmPwd = requireElement(obs, (e) => e.widget === 'password' && /confirm password/i.test(e.name), 'Confirm Password')
  const desc = requireElement(obs, (e) => e.widget === 'richtext' && /description/i.test(e.name), 'Description')
  const phone = requireElement(obs, (e) => e.role === 'textbox' && /phone/i.test(e.name), 'Phone')
  const address = requireElement(obs, (e) => e.role === 'textbox' && /address/i.test(e.name), 'Address')
  const postal = requireElement(obs, (e) => e.role === 'textbox' && /postal code/i.test(e.name), 'Postal Code')
  const stateSel = requireElement(obs, (e) => e.role === 'combobox' && /state/i.test(e.name), 'State')

  await act(page, { type: 'fill', agentId: company.id, value: 'Apex Industrial QA' }, obs, baseUrl, vault)
  await act(page, { type: 'fill', agentId: email.id, value: creds.email }, obs, baseUrl, vault)
  await act(page, { type: 'fill', agentId: pwd.id, value: creds.password }, obs, baseUrl, vault)
  await act(page, { type: 'fill', agentId: confirmPwd.id, value: creds.password }, obs, baseUrl, vault)
  await act(
    page,
    { type: 'fill', agentId: desc.id, value: 'Precision industrial sensors and automated testing systems.' },
    obs,
    baseUrl,
    vault
  )
  await act(page, { type: 'fill', agentId: phone.id, value: '9876543210' }, obs, baseUrl, vault)
  await act(page, { type: 'fill', agentId: address.id, value: '42 Industrial Park Road' }, obs, baseUrl, vault)
  await act(page, { type: 'fill', agentId: postal.id, value: '400001' }, obs, baseUrl, vault)
  await act(page, { type: 'select', agentId: stateSel.id, option: 'Maharashtra' }, obs, baseUrl, vault)

  // Re-observe after parent State dropdown populates dependent City options
  obs = await observe(page, telemetry, vault)
  const citySel = requireElement(obs, (e) => e.role === 'combobox' && /city/i.test(e.name), 'City')
  const termsChk = requireElement(obs, (e) => e.role === 'checkbox' && /terms/i.test(e.name), 'Terms checkbox')

  await act(page, { type: 'select', agentId: citySel.id, option: 'Mumbai' }, obs, baseUrl, vault)
  await act(page, { type: 'check', agentId: termsChk.id, checked: true }, obs, baseUrl, vault)

  return observe(page, telemetry, vault)
}

// --- Phase 2 Playwright Tests ---

describe('Phase 2 local fixture execution safeguards', () => {
  let fixture: FixtureServerHandle
  let browser: Browser

  before(async () => {
    fixture = await startFixtureServer()
    browser = await chromium.launch({ headless: true })
  })

  after(async () => {
    await browser?.close()
    await fixture?.close()
  })

  it('1. Visibility & Exemption: excludes hidden Feedback drawer controls while keeping opacity:0 Terms checkbox and below-fold manifest fields', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/register`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const serialized = serializeObservation(obs)

      // Hidden Feedback drawer inputs and hidden "SUBMIT" button must be completely excluded
      const leakedDrawerEl = obs.elements.find((e) =>
        /^(fname|emailf|feedback|submit)$/i.test(e.name.trim())
      )
      assert.equal(leakedDrawerEl, undefined, 'Hidden Feedback drawer controls must not leak into frameScan')
      assert.equal(obs.forms.length, 1, 'Hidden Feedback <form> must be excluded from observed forms')
      assert.equal(obs.forms[0].id, 'reg-form')

      // standardChecks form detector must also exclude the hidden Feedback drawer form & submit button
      const detectedStdForm = await detectForm(page)
      assert.ok(!/feedback/i.test(detectedStdForm.formName))
      assert.equal(
        detectedStdForm.fields.some((f) => /^(fname|emailf|feedback)$/i.test(f.labelName)),
        false
      )
      assert.equal(detectedStdForm.checkboxes.length, 1, 'Custom opacity:0 Terms checkbox must stay in standardChecks scope')

      // Custom opacity:0 Terms checkbox, Bootstrap <span class="star">*</span> Phone field, and all below-the-fold required fields must appear in Form Manifest
      const termsEl = requireElement(obs, (e) => e.role === 'checkbox' && /terms/i.test(e.name), 'Terms checkbox')
      assert.equal(termsEl.required, true)
      const phoneEl = requireElement(obs, (e) => e.role === 'textbox' && /phone/i.test(e.name), 'Phone')
      assert.equal(phoneEl.required, true, 'Bootstrap <span class="star">*</span> must flag Phone as required')
      assert.ok(detectedStdForm.fields.some((f) => f.required && /phone/i.test(f.labelName)))

      // Page with "back top" button and active form inputs must NEVER classify as preview_confirm
      const activeView = classifyView(obs, ['Apex QA', 'qa@example.test', '9876543210', 'Mumbai'], {
        preEditableCount: obs.elements.filter((e) => ['textbox', 'combobox', 'checkbox', 'radio', 'file'].includes(e.role)).length,
      })
      assert.equal(activeView.kind, 'form')

      const manifest = obs.forms[0].manifest ?? []
      const expectedBelowFoldLabels = [
        /description/i,
        /phone/i,
        /address/i,
        /postal code/i,
        /state/i,
        /city/i,
        /terms/i,
      ]
      for (const pattern of expectedBelowFoldLabels) {
        const entry = manifest.find((m) => pattern.test(m.label))
        assert.ok(entry, `Expected ${pattern} in Form Manifest`)
        assert.equal(entry.required, true, `Expected ${entry.label} to be marked required`)
        assert.equal(entry.filled, false, `Expected ${entry.label} to start unfilled`)
        assert.equal(entry.inViewport, false, `Expected ${entry.label} to be detected as below the fold`)
      }

      assert.match(serialized, /FORM_MANIFEST reg-form/)
      assert.match(serialized, /Unfilled required \(\d+\):.*Description.*\[below fold\].*Phone.*\[below fold\]/)
    } finally {
      await context.close()
    }
  })

  it('2. Rich-Text Fill & Readback: discovers contenteditable Description, types via real keyboard, matches readback, and fires keyup word counter', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/register`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const descEl = requireElement(
        obs,
        (e) => e.role === 'textbox' && e.widget === 'richtext' && /description/i.test(e.name),
        'Description rich-text editor'
      )

      const expectedCopy = 'Turnkey industrial automation panels and calibration services.'
      const fillRes = await act(
        page,
        { type: 'fill', agentId: descEl.id, value: expectedCopy },
        obs,
        fixture.baseUrl,
        vault
      )
      assert.equal(fillRes.error, undefined)

      const domState = await page.evaluate(() => {
        const ed = document.getElementById('description-editor') as HTMLElement
        const counter = document.getElementById('desc-word-count') as HTMLElement
        return {
          text: (ed.innerText || ed.textContent || '').trim(),
          counterText: (counter.textContent || '').trim(),
          keyupCount: Number(counter.getAttribute('data-keyup-count') || '0'),
        }
      })

      assert.equal(domState.text, expectedCopy)
      assert.ok(domState.keyupCount > 0, `Expected real keyboard keyup events > 0, got ${domState.keyupCount}`)
      assert.equal(domState.counterText, '7 words')

      const postObs = await observe(page, telemetry, vault)
      const descManifest = postObs.forms[0].manifest?.find((m) => m.agentId === descEl.id || /description/i.test(m.label))
      assert.ok(descManifest)
      assert.equal(descManifest.type, 'richtext')
      assert.equal(descManifest.filled, true)
    } finally {
      await context.close()
    }
  })

  it('3. Ghost-Overlay Recovery + Finding: recovers final SUBMIT under 4s with ?ghostOverlay=1, activates account, and returns QA defect metadata', async () => {
    fixture.resetAccounts()
    const creds = { email: 'ghost.qa@example.test', password: 'QaUserPass123!' }
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/register?ghostOverlay=1`,
      fixture.baseUrl
    )
    try {
      // Before final SUBMIT activation, Sign In modal must reject credentials
      let obs = await observe(page, telemetry, vault)
      const headerSignIn = requireElement(obs, (e) => /sign in/i.test(e.name), 'Header SIGN IN')
      await act(page, { type: 'click', agentId: headerSignIn.id }, obs, fixture.baseUrl, vault)

      obs = await observe(page, telemetry, vault)
      assert.equal(obs.dialogs.length, 1)
      const modalEmail = requireElement(obs, (e) => e.inDialog && /email/i.test(e.name), 'Sign In Email')
      const modalPwd = requireElement(obs, (e) => e.inDialog && /password/i.test(e.name), 'Sign In Password')
      const modalSubmit = requireElement(obs, (e) => e.inDialog && e.role === 'button' && /sign in/i.test(e.name), 'Modal Sign In')
      await act(page, { type: 'fill', agentId: modalEmail.id, value: creds.email }, obs, fixture.baseUrl, vault)
      await act(page, { type: 'fill', agentId: modalPwd.id, value: creds.password }, obs, fixture.baseUrl, vault)
      await act(page, { type: 'click', agentId: modalSubmit.id }, obs, fixture.baseUrl, vault)

      obs = await observe(page, telemetry, vault)
      assert.ok(
        obs.alerts.some((a) => /not activated/i.test(a)),
        `Expected unactivated account rejection alert, got: ${obs.alerts.join(' | ')}`
      )
      const closeModalBtn = requireElement(obs, (e) => e.inDialog && /close|×/i.test(e.name), 'Modal Close')
      await act(page, { type: 'click', agentId: closeModalBtn.id }, obs, fixture.baseUrl, vault)

      // Complete all required fields and enter in-page Preview on the same URL
      obs = await fillCompleteRegistrationForm(page, telemetry, fixture.baseUrl, vault, creds)
      const previewBtn = requireElement(obs, (e) => /preview\s*&\s*submit/i.test(e.name), 'Preview & Submit')
      const prePreviewUrl = page.url()
      await act(page, { type: 'click', agentId: previewBtn.id }, obs, fixture.baseUrl, vault)
      assert.equal(page.url(), prePreviewUrl, 'Preview view must stay on the same URL')

      const previewObs = await observe(page, telemetry, vault)
      assert.match(previewObs.bodyTextSample || '', /Apex Industrial QA/)
      const finalSubmit = requireElement(
        previewObs,
        (e) => e.role === 'button' && /^submit$/i.test(e.name.trim()),
        'Final SUBMIT button'
      )

      const clickStart = Date.now()
      const submitRes = await act(
        page,
        { type: 'click', agentId: finalSubmit.id },
        previewObs,
        fixture.baseUrl,
        vault
      )
      const elapsedMs = Date.now() - clickStart

      assert.equal(submitRes.error, undefined, `Expected ghost recovery to succeed, got error: ${submitRes.error}`)
      assert.ok(elapsedMs < 4_000, `Expected ghost-overlay recovery in < 4000ms, took ${elapsedMs}ms`)
      assert.ok(submitRes.ghostOverlayBypassed, 'Expected ghostOverlayBypassed metadata on click result')
      assert.match(submitRes.ghostOverlayBypassed.targetLabel, /submit/i)
      assert.match(submitRes.ghostOverlayBypassed.interceptorSelector, /ghost-submit-overlay/)

      const finding = buildGhostOverlayFinding({
        bypass: submitRes.ghostOverlayBypassed,
        url: previewObs.url,
        fingerprint: previewObs.fingerprint,
        stepId: 'step_006',
        vault,
      })
      assert.equal(finding.category, 'ui_accessibility')
      assert.equal(finding.severity, 'major')
      assert.match(finding.title, /Invisible overlay intercepts pointer clicks on "SUBMIT"/)
      assert.match(finding.detail, /bypassed the ghost overlay via a DOM click fallback/)

      // Verify account is activated: Sign In now sets session cookie, hides SIGN IN, and reveals Logout
      await page.waitForSelector('#activation-view', { state: 'visible', timeout: 3_000 })
      let postActObs = await observe(page, telemetry, vault)
      const signInAfterAct = requireElement(postActObs, (e) => /sign in/i.test(e.name), 'Header SIGN IN post-activation')
      await act(page, { type: 'click', agentId: signInAfterAct.id }, postActObs, fixture.baseUrl, vault)

      postActObs = await observe(page, telemetry, vault)
      const loginEmail = requireElement(postActObs, (e) => e.inDialog && /email/i.test(e.name), 'Login Email')
      const loginPwd = requireElement(postActObs, (e) => e.inDialog && /password/i.test(e.name), 'Login Password')
      const loginBtn = requireElement(postActObs, (e) => e.inDialog && e.role === 'button' && /sign in/i.test(e.name), 'Login Submit')
      await act(page, { type: 'fill', agentId: loginEmail.id, value: creds.email }, postActObs, fixture.baseUrl, vault)
      await act(page, { type: 'fill', agentId: loginPwd.id, value: creds.password }, postActObs, fixture.baseUrl, vault)
      await act(page, { type: 'click', agentId: loginBtn.id }, postActObs, fixture.baseUrl, vault)

      const authedObs = await observe(page, telemetry, vault)
      const cookies = await context.cookies()
      assert.ok(cookies.some((c) => c.name === 'qa_session' && c.value.includes('active_')))
      assert.equal(
        authedObs.elements.some((e) => /^sign in$/i.test(e.name.trim())),
        false,
        'SIGN IN button must be hidden after authenticated login'
      )
      assert.equal(
        authedObs.elements.some((e) => /^logout$/i.test(e.name.trim())),
        true,
        'Logout button must be visible after authenticated login'
      )
    } finally {
      await context.close()
    }
  })

  it('4. Pre-Submit Invariant & Cap: skips on form_validation, blocks completion intent up to cap of 2 per form signature, and allows once filled', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/register`,
      fixture.baseUrl
    )
    try {
      const emptyObs = await observe(page, telemetry, vault)
      const emptyPreviewBtn = requireElement(emptyObs, (e) => /preview\s*&\s*submit/i.test(e.name), 'Preview & Submit')
      const blockCounts = new Map<string, number>()
      const validationItem = makeChecklistItem('chk-val', 'form_validation', 'Validate required registration errors')
      const submitItem = makeChecklistItem('chk-sub', 'form_submit', 'Complete business registration')

      // 1) form_validation with 0-1 filled fields MUST skip the pre-submit guard for empty-form tests
      const emptyValCheck = checkPreSubmitRequiredInvariant({
        action: { type: 'click', agentId: emptyPreviewBtn.id },
        obs: emptyObs,
        activeItem: validationItem,
        blockCounts,
      })
      assert.equal(emptyValCheck.blocked, false)
      assert.equal(blockCounts.size, 0)

      // Fill ONLY 1 field first: form_validation with 1 filled field (< 2) MUST still skip
      const company = requireElement(emptyObs, (e) => e.role === 'textbox' && /company name/i.test(e.name), 'Company Name')
      await act(page, { type: 'fill', agentId: company.id, value: 'Partial Co' }, emptyObs, fixture.baseUrl, vault)
      const oneFieldObs = await observe(page, telemetry, vault)
      const oneFieldPreviewBtn = requireElement(oneFieldObs, (e) => /preview\s*&\s*submit/i.test(e.name), 'Preview & Submit')
      const oneFieldValCheck = checkPreSubmitRequiredInvariant({
        action: { type: 'click', agentId: oneFieldPreviewBtn.id },
        obs: oneFieldObs,
        activeItem: validationItem,
        blockCounts,
      })
      assert.equal(oneFieldValCheck.blocked, false)
      assert.equal(blockCounts.size, 0)

      // Fill 3 more above-the-fold fields (total 4 filled), leaving all 7 below-the-fold required fields empty
      const email = requireElement(oneFieldObs, (e) => e.role === 'textbox' && /^email/i.test(e.name), 'Email')
      const pwd = requireElement(oneFieldObs, (e) => e.widget === 'password' && /^password/i.test(e.name), 'Password')
      const confirmPwd = requireElement(oneFieldObs, (e) => e.widget === 'password' && /confirm password/i.test(e.name), 'Confirm Password')
      await act(page, { type: 'fill', agentId: email.id, value: 'partial@example.test' }, oneFieldObs, fixture.baseUrl, vault)
      await act(page, { type: 'fill', agentId: pwd.id, value: 'QaUserPass123!' }, oneFieldObs, fixture.baseUrl, vault)
      await act(page, { type: 'fill', agentId: confirmPwd.id, value: 'QaUserPass123!' }, oneFieldObs, fixture.baseUrl, vault)

      const partialObs = await observe(page, telemetry, vault)
      const previewBtn = requireElement(partialObs, (e) => /preview\s*&\s*submit/i.test(e.name), 'Preview & Submit')
      const submitClickAction = { type: 'click' as const, agentId: previewBtn.id }

      // 2) Once >= 2 fields are filled, form_validation ALSO enforces the pre-submit guard (prevents chk-1 bypass)
      const valBlockCounts = new Map<string, number>()
      const filledValCheck = checkPreSubmitRequiredInvariant({
        action: submitClickAction,
        obs: partialObs,
        activeItem: validationItem,
        blockCounts: valBlockCounts,
      })
      assert.equal(filledValCheck.blocked, true)
      if (filledValCheck.blocked) {
        assert.equal(filledValCheck.missingFields.length, 7)
        assert.match(filledValCheck.nudge, /Phone/)
        assert.match(filledValCheck.nudge, /Description/)
      }

      // 2b) role="link" Preview & Submit buttons (.btn) are also enforced once >= 2 fields are filled
      const linkBtnObs: Observation = {
        ...partialObs,
        elements: partialObs.elements.map((e) =>
          e.id === previewBtn.id
            ? { ...e, tag: 'a', role: 'link', hrefPath: '/register#preview', actionHint: 'btn primary-btn' }
            : e
        ),
      }
      const linkValCheck = checkPreSubmitRequiredInvariant({
        action: submitClickAction,
        obs: linkBtnObs,
        activeItem: validationItem,
        blockCounts: new Map<string, number>(),
      })
      assert.equal(linkValCheck.blocked, true)

      // 3) Completion intent (form_submit) blocks twice per form signature with exact missing labels & agentIds
      const firstBlock = checkPreSubmitRequiredInvariant({
        action: submitClickAction,
        obs: partialObs,
        activeItem: submitItem,
        blockCounts,
      })
      assert.equal(firstBlock.blocked, true)
      if (firstBlock.blocked) {
        assert.equal(firstBlock.attempt, 1)
        assert.equal(firstBlock.missingFields.length, 7)
        assert.match(firstBlock.nudge, /Description/)
        assert.match(firstBlock.nudge, /Phone/)
        assert.match(firstBlock.nudge, /Terms/)
      }

      const secondBlock = checkPreSubmitRequiredInvariant({
        action: submitClickAction,
        obs: partialObs,
        activeItem: submitItem,
        blockCounts,
      })
      assert.equal(secondBlock.blocked, true)
      if (secondBlock.blocked) {
        assert.equal(secondBlock.attempt, 2)
      }

      // 4) Third attempt on the same form signature hits cap of 2 and allows through cleanly
      const thirdAttempt = checkPreSubmitRequiredInvariant({
        action: submitClickAction,
        obs: partialObs,
        activeItem: submitItem,
        blockCounts,
      })
      assert.equal(thirdAttempt.blocked, false)

      // 5) Once all required fields are filled, a fresh guard check allows through immediately on attempt 1
      const completeObs = await fillCompleteRegistrationForm(page, telemetry, fixture.baseUrl, vault, {
        email: 'complete@example.test',
        password: 'QaUserPass123!',
      })
      const readyPreviewBtn = requireElement(completeObs, (e) => /preview\s*&\s*submit/i.test(e.name), 'Preview & Submit')
      const freshBlockCounts = new Map<string, number>()
      const allowedCheck = checkPreSubmitRequiredInvariant({
        action: { type: 'click', agentId: readyPreviewBtn.id },
        obs: completeObs,
        activeItem: submitItem,
        blockCounts: freshBlockCounts,
      })
      assert.equal(allowedCheck.blocked, false)
      assert.equal(freshBlockCounts.size, 0)
    } finally {
      await context.close()
    }
  })

  it('5. Image Submit Button: classifies <input type="image"> as button with src stem name, blocks fill, and detects preview_confirm', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/preview-image-submit`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const imgBtn = requireElement(
        obs,
        (e) => e.tag === 'input' && /\btype=image\b/i.test(e.actionHint || ''),
        '<input type="image"> submit button'
      )
      assert.equal(imgBtn.role, 'button')
      assert.equal(imgBtn.widget, undefined)
      assert.match(imgBtn.name, /submit/i)
      assert.equal(/test corp/i.test(imgBtn.name), false)
      assert.equal(obs.forms.length, 0, '<input type="image"> must be excluded from editable form inputs')
      assert.equal(obs.formState.length, 0)

      const fillErrRes = await act(
        page,
        { type: 'fill', agentId: imgBtn.id, value: 'ignored' },
        obs,
        fixture.baseUrl,
        vault
      )
      assert.match(fillErrRes.error || '', /use.*click.*instead/i)

      const view = classifyView(obs, ['Test Corp', 'qa.image@example.test', 'Mumbai'], {
        preEditableCount: 6,
      })
      assert.equal(view.kind, 'preview_confirm')
      assert.equal(view.editableCount, 0)
      assert.ok(view.submitCtas.some((cta) => /submit/i.test(cta)))
      assert.equal(findPreviewFinalSubmitCta(obs.elements)?.agentId, imgBtn.id)
    } finally {
      await context.close()
    }
  })

  it('6. Inline Red Validation Capture: extracts unclassed rgb(220,38,38) field errors into obs.errors and forces verifyExpectation verdict not_met', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/inline-red-errors`,
      fixture.baseUrl
    )
    try {
      const preObs = await observe(page, telemetry, vault)
      assert.deepEqual(preObs.errors ?? [], [])

      await page.goto(`${fixture.baseUrl}/inline-red-errors?errors=1`, { waitUntil: 'domcontentloaded' })
      const postObs = await observe(page, telemetry, vault)
      const errs = postObs.errors ?? []
      assert.ok(
        errs.some((e) => /Password:.*Must 6-50 characters long\. Only hyphen and Underscore is allowed, space not allowed/i.test(e)),
        `Expected Password inline red error in obs.errors, got: ${JSON.stringify(errs)}`
      )
      assert.ok(
        errs.some((e) => /Postal Code:.*The Postal Code field is required\./i.test(e)),
        `Expected Postal Code inline red error in obs.errors, got: ${JSON.stringify(errs)}`
      )

      const submitOutcome = await verifyExpectation(
        page,
        { kind: 'rows_change' },
        preObs,
        postObs,
        'step_025',
        {
          actionType: 'click',
          isSubmission: true,
          submitLabel: 'Submit',
          baseOrigin: fixture.baseUrl,
          actionSummaries: ['Clicked "Submit"'],
          windowRequests: [
            {
              method: 'POST',
              url: `${fixture.baseUrl}/inline-red-errors?errors=1`,
              resourceType: 'document',
              sameOrigin: true,
              status: 200,
              startedAt: 1,
            },
          ],
        }
      )
      assert.equal(submitOutcome.verdict, 'not_met')
      assert.match(submitOutcome.detail, /Must 6-50 characters long/i)
      assert.match(submitOutcome.detail, /The Postal Code field is required/i)

      const previewClickOutcome = await verifyExpectation(
        page,
        { kind: 'url_changes' },
        preObs,
        postObs,
        'step_026',
        {
          actionType: 'click',
          isSubmission: false,
          submitLabel: 'Preview & Submit',
          baseOrigin: fixture.baseUrl,
          actionSummaries: ['Clicked "Preview & Submit"'],
        }
      )
      assert.equal(previewClickOutcome.verdict, 'not_met')
      assert.match(previewClickOutcome.detail, /Must 6-50 characters long/i)
      assert.match(previewClickOutcome.detail, /The Postal Code field is required/i)
    } finally {
      await context.close()
    }
  })

  it('7. Mangled ASP.NET Image Submit: resolves ctl00$MainContent$log + submit-btn.png to "Submit Btn", excludes from detectForm fields, and sets isSubmission on preview click', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/preview-image-mangled`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const imgBtn = requireElement(
        obs,
        (e) => e.tag === 'input' && /\btype=image\b/i.test(e.actionHint || ''),
        'mangled <input type="image"> submit button'
      )
      assert.equal(imgBtn.name, 'Submit Btn')
      assert.equal(/ctl00|Main\s*Content|Test Corp/i.test(imgBtn.name), false)
      assert.equal(obs.forms.length, 0)

      const stdForm = await detectForm(page)
      assert.equal(stdForm.fields.length, 0, '<input type="image"> must be excluded from detectForm editable fields')
      assert.ok(stdForm.submitSelector, 'detectForm must select <input type="image"> as submitSelector')
      assert.match(stdForm.submitFallbackSelector || '', /input\[type="image"\]/)

      const previewView = classifyView(obs, ['Test Corp', 'qa.image@example.test', 'Mumbai'], {
        preEditableCount: 6,
      })
      assert.equal(previewView.kind, 'preview_confirm')
      assert.ok(previewView.submitCtas.includes('Submit Btn'))
      assert.equal(findPreviewFinalSubmitCta(obs.elements)?.agentId, imgBtn.id)

      const clickRes = await act(
        page,
        { type: 'click', agentId: imgBtn.id },
        obs,
        fixture.baseUrl,
        vault
      )
      assert.equal(clickRes.error, undefined)
      assert.equal(clickRes.isSubmission, true, 'Clicking native <input type="image"> on 0-field preview form must set isSubmission: true')
    } finally {
      await context.close()
    }
  })

  it('8. Fast Long Rich-Text Fill: fills 900+ char contenteditable description in < 4s, matches readback, and fires keyup word counter', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/register`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const descEl = requireElement(
        obs,
        (e) => e.role === 'textbox' && e.widget === 'richtext' && /description/i.test(e.name),
        'Description rich-text editor'
      )

      const words = Array.from({ length: 145 }, (_, idx) => `sensor${idx + 1}`)
      const longCopy = words.join(' ')
      assert.ok(longCopy.length >= 900, `Expected >= 900 chars, got ${longCopy.length}`)

      const startedAt = Date.now()
      const fillRes = await act(
        page,
        { type: 'fill', agentId: descEl.id, value: longCopy },
        obs,
        fixture.baseUrl,
        vault
      )
      const elapsedMs = Date.now() - startedAt
      assert.equal(fillRes.error, undefined)
      assert.ok(elapsedMs < 4_000, `Expected fast rich-text fill < 4000ms, took ${elapsedMs}ms`)

      const domState = await page.evaluate(() => {
        const ed = document.getElementById('description-editor') as HTMLElement
        const counter = document.getElementById('desc-word-count') as HTMLElement
        return {
          text: (ed.innerText || ed.textContent || '').replace(/\s+/g, ' ').trim(),
          counterText: (counter.textContent || '').trim(),
          keyupCount: Number(counter.getAttribute('data-keyup-count') || '0'),
        }
      })

      assert.equal(domState.text, longCopy)
      assert.ok(domState.keyupCount > 0, `Expected keyup events > 0, got ${domState.keyupCount}`)
      assert.equal(domState.counterText, '145 words')
    } finally {
      await context.close()
    }
  })

  it('9. Disabled Click Diagnostics: allows decorative class="disabled" on native submit while reporting exact native_disabled reason', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/disabled-buttons`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const decorativeLoc = page.locator('#decorative-disabled-btn')
      const nativeLoc = page.locator('#native-disabled-btn')
      const ariaLoc = page.locator('#aria-disabled-btn')

      const decorativeCheck = await waitForEnabledIfCta(page, decorativeLoc, true, true)
      assert.equal(decorativeCheck.disabled, false, 'Decorative class="disabled" alone must not hard-skip native submit')
      assert.equal(decorativeCheck.reason, 'css_disabled_class')

      const decorativeClick = await executeClickAction({
        page,
        loc: decorativeLoc,
        obs,
        baseUrl: fixture.baseUrl,
        label: 'Submit Decorative',
      })
      assert.equal(decorativeClick.error, undefined)
      assert.equal(
        await page.locator('#status-msg').textContent(),
        'Clicked decorative button'
      )

      const nativeCheck = await waitForEnabledIfCta(page, nativeLoc, true, true)
      assert.deepEqual(nativeCheck, { disabled: true, reason: 'native_disabled' })

      const nativeClick = await executeClickAction({
        page,
        loc: nativeLoc,
        obs,
        baseUrl: fixture.baseUrl,
        label: 'Submit Native',
      })
      assert.match(nativeClick.error || '', /native_disabled/)
      assert.equal(nativeClick.summary, 'Click "Submit Native" skipped (disabled: native_disabled)')
      assert.equal(/FORM_STATUS/i.test(nativeClick.error || ''), false)

      const ariaCheck = await waitForEnabledIfCta(page, ariaLoc, true, true)
      assert.deepEqual(ariaCheck, { disabled: true, reason: 'aria_disabled' })
    } finally {
      await context.close()
    }
  })

  it('10. Multi-Input Error Bleed & Grey Help-Block Guard: binds shared-container errors once to closest input and ignores neutral grey .help-block', async () => {
    fixture.resetAccounts()
    const { context, page, telemetry, vault } = await openFixturePage(
      browser,
      `${fixture.baseUrl}/multi-input-errors`,
      fixture.baseUrl
    )
    try {
      const obs = await observe(page, telemetry, vault)
      const addrEl = requireElement(obs, (e) => /business address/i.test(e.name), 'Business Address')
      const webEl = requireElement(obs, (e) => /website url/i.test(e.name), 'Website Url')
      const mobileEl = requireElement(obs, (e) => /mobile/i.test(e.name), 'Mobile')
      const phoneEl = requireElement(obs, (e) => /phone/i.test(e.name), 'Phone')

      assert.equal(addrEl.inlineError, 'The Address field is required.')
      assert.equal(webEl.inlineError, undefined, 'Error from Business Address must not bleed onto Website Url')
      assert.equal(mobileEl.inlineError, undefined, 'Error on Phone must not bleed onto Mobile')
      assert.equal(phoneEl.inlineError, 'The Phone field is required.')

      const errs = obs.errors ?? []
      const addrMatches = errs.filter((e) => /The Address field is required\./i.test(e))
      assert.equal(addrMatches.length, 1, `Expected single deduplicated Address error, got: ${JSON.stringify(errs)}`)
      assert.match(addrMatches[0], /^Business Address:/i)
      assert.equal(errs.some((e) => /Website Url/i.test(e)), false)

      const phoneMatches = errs.filter((e) => /The Phone field is required\./i.test(e))
      assert.equal(phoneMatches.length, 1, `Expected Phone error once, got: ${JSON.stringify(errs)}`)
      assert.match(phoneMatches[0], /^Phone:/i)
      assert.equal(errs.some((e) => /Mobile/i.test(e)), false)

      const feedback = await collectFeedback(page)
      assert.equal(errs.some((e) => /Optional company website/i.test(e)), false)
      assert.equal(obs.alerts.some((a) => /Optional company website/i.test(a)), false)
      assert.equal(feedback.errors.some((e) => /Optional company website/i.test(e)), false)
    } finally {
      await context.close()
    }
  })
})
