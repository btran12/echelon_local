/*
 * PWA wiring: registers the service worker that makes the dashboard
 * installable and gives it an offline shell.
 *
 * Only runs in a secure context (HTTPS or localhost), which is exactly where
 * service workers are allowed. The path is relative so the same file works at
 * the site root, under /aws/, and in the local Python build.
 */
(function () {
  'use strict';

  if (!('serviceWorker' in navigator)) return;
  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !local) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((error) => {
      console.warn('Service worker not registered:', error && error.message ? error.message : error);
    });
  });
})();
