// Shared helper for the per-game pages (display / admin / vote).
// Reads the game code from /g/:id/..., badges the header with it, and provides
// a full-screen "this game has ended" state.
(function () {
  const m = location.pathname.match(/^\/g\/([A-Za-z0-9]{6})(?:\/|$)/);
  const GAME_ID = m ? m[1].toUpperCase() : null;
  window.GAME_ID = GAME_ID;

  const css = `
    #game-ended {
      position: fixed; inset: 0; z-index: 10000;
      display: none; flex-direction: column; align-items: center; justify-content: center;
      gap: 14px; padding: 24px 16px; text-align: center;
      background: var(--bg, #080e1c); color: var(--text, #e8f4f8);
      font-family: 'Segoe UI', system-ui, sans-serif;
    }
    #game-ended .ge-icon  { font-size: 3rem; }
    #game-ended .ge-title { font-size: 1.4rem; font-weight: 800; }
    #game-ended .ge-sub   { color: var(--muted, #7a9ab5); max-width: 420px; line-height: 1.5; }
    #game-ended a {
      margin-top: 8px; padding: 10px 20px; border-radius: 10px; text-decoration: none;
      background: var(--ice, #4fc3f7); color: #04121f; font-weight: 700;
    }
    .game-code-badge {
      font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
      font-size: .8rem; font-weight: 700; letter-spacing: .12em;
      padding: 3px 9px; border-radius: 6px;
      border: 1px solid var(--slate, #1e2d45); color: var(--muted, #7a9ab5);
      white-space: nowrap;
    }`;

  function injectStyle() {
    if (document.getElementById('game-js-style')) return;
    const style = document.createElement('style');
    style.id = 'game-js-style';
    style.textContent = css;
    document.head.appendChild(style);
  }

  window.showGameEnded = function (reason) {
    injectStyle();
    let el = document.getElementById('game-ended');
    if (!el) {
      el = document.createElement('div');
      el.id = 'game-ended';
      el.innerHTML = `
        <div class="ge-icon">🥌</div>
        <div class="ge-title">This game has ended</div>
        <div class="ge-sub"></div>
        <a href="/">Back to Curling Vote</a>`;
      document.body.appendChild(el);
    }
    el.querySelector('.ge-sub').textContent = reason
      || 'The game was ended by the organizer, or it expired after a period of inactivity.';
    el.style.display = 'flex';
  };

  /** Wire the standard game-ended / game-not-found handling onto a socket. */
  window.watchGame = function (socket) {
    socket.on('game-ended', () => {
      socket.io.opts.reconnection = false;
      showGameEnded();
    });
    socket.on('connect_error', err => {
      if (err && err.message === 'Game not found') {
        socket.io.opts.reconnection = false;
        showGameEnded();
      }
    });
  };

  function badgeHeader() {
    const header = document.querySelector('header');
    if (!header || !GAME_ID || header.querySelector('.game-code-badge')) return;
    const badge = document.createElement('span');
    badge.className = 'game-code-badge';
    badge.title = 'Game code';
    badge.textContent = GAME_ID;
    const logo = header.querySelector('.logo');
    if (logo) logo.insertAdjacentElement('afterend', badge); else header.appendChild(badge);
  }

  document.addEventListener('DOMContentLoaded', () => {
    injectStyle();
    badgeHeader();
    if (!GAME_ID) showGameEnded('No game code in this link.');
  });
})();
