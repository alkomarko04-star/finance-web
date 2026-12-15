// Registers the service worker (app shell cache). Kept out of app.js so the
// same app.js also runs inside Apps Script, where service workers are not available.
(function () {
  'use strict';
  if (!('serviceWorker' in navigator) || location.protocol !== 'https:') return;
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js', { scope: './' }).catch(function () { /* app still works online */ });
  });
})();
