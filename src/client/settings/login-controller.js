/* Settings: shows "Log out" when this site has a login. */
(function () {
  'use strict';
  fetch('/api/login', { cache: 'no-store' }).then(r => r.json()).then(s => {
    document.getElementById('logoutForm').hidden = !s.on;
  }).catch(() => {});
})();
