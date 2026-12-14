// Turns passkeys (WebAuthn) off in every page the app loads.
//
// WHY. Microsoft's sign-in page starts a passkey request on its own whenever
// the account it is signing in has used one, or the browser says a platform
// authenticator is there. In this app that request goes straight to Windows,
// which puts its "Sign in with a passkey" dialog over the app, so every portal
// tab that reloads onto a sign-in page at startup raised one. The operator
// signs in with a password and Authenticator, never a passkey, so the app takes
// the passkey API away rather than answering each prompt.
//
// HOW. Electron has no switch for this on Windows (app.configureWebAuthn is
// macOS-only), and Chromium's WebAuthn Blink feature, switched off in main.js,
// only hides PublicKeyCredential: a page that calls navigator.credentials.get
// with a publicKey option still reaches Windows. So this preload, registered on
// every session in main.js, runs one function in the page's own world before
// any of the page's scripts. It removes PublicKeyCredential, which is how a
// sign-in page tells that a browser cannot do passkeys, so it offers the other
// ways to sign in, and it makes any passkey request that is made anyway fail
// at once with NotAllowedError, what a page gets when someone cancels the
// dialog. Every other credentials request (passwords, federated, OTP) goes
// through untouched.
//
// WHAT IT MUST NOT DO. Portal pages are outside-written, and the rule that they
// reach no IPC handler (see the top of wireIpc in main.js and ipc-guards.js)
// rests on them having no bridge. This file exposes nothing to the page and
// never touches ipcRenderer; keep it that way. It runs sandboxed, where require
// gives only 'electron' and a few Node built-ins, so it stays one
// self-contained file. Frame preloads run in a tab's top frame, not in its
// iframes; there the Blink switch still hides PublicKeyCredential.
'use strict';

const { contextBridge } = require('electron');

// Runs in the page's world, so it is sent as source and must use nothing from
// this file. It changes the page's own objects: a page that replaces them
// again is only undoing its own passkey prompt, so this is a nuisance filter,
// not a security boundary.
function blockPasskeys() {
  const refuse = () => Promise.reject(new DOMException('Passkeys are turned off in this app.', 'NotAllowedError'));
  const proto = typeof CredentialsContainer === 'function' ? CredentialsContainer.prototype : null;
  if (proto) {
    for (const name of ['get', 'create']) {
      const original = proto[name];
      if (typeof original !== 'function') continue;
      // A passkey request is any options object carrying publicKey, whatever
      // it holds, including conditional (autofill) requests.
      const wrapped = function (options) {
        if (options && typeof options === 'object' && 'publicKey' in options) return refuse();
        return original.apply(this, arguments);
      };
      Object.defineProperty(proto, name, { value: wrapped, configurable: true, writable: true, enumerable: true });
    }
  }
  try {
    delete globalThis.PublicKeyCredential;
  } catch { /* already gone, or the page's realm refused: the wrapper above still holds */ }
}

try {
  contextBridge.executeInMainWorld({ func: blockPasskeys });
} catch { /* a page that never got the wrapper only behaves as before: Windows asks for the passkey */ }
