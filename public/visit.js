/* Counts a visit. Sends only today's date: no cookie, no visitor ID.
   One visit = one sitting; coming back after 30 idle minutes is a new one.
   The only thing kept in the browser is the time you were last active. */
(function () {
  var KEY = 'onward_last_active', GAP = 30 * 60000, mem = 0;
  function active() {
    if (document.visibilityState === 'hidden') return;
    var now = Date.now(), last = mem;
    mem = now;
    try {
      last = Math.max(last, Number(localStorage.getItem(KEY)) || 0);
      localStorage.setItem(KEY, String(now));
    } catch (e) { /* storage blocked: count once per page load */ }
    if (now - last < GAP) return;
    var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
    var day = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    try {
      fetch('/api/visit', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ day: day })
      }).catch(function () {});
    } catch (e) { /* counting must never break the page */ }
  }
  active();
  document.addEventListener('visibilitychange', active);
  document.addEventListener('click', active, { passive: true });   // a tab left open all day
})();
