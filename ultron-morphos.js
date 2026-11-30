/* ULTRON Morphos: launch the supplied original Scrollhaus anatomy experience. */
(() => {
  'use strict';
  const chat = document.getElementById('chatContainer');
  if (!chat || document.getElementById('ultronMorphosLaunch')) return;

  const originalUrl = 'https://scrollhaus.ai/sites/morphos/';
  const launch = document.createElement('a');
  launch.id = 'ultronMorphosLaunch';
  launch.href = originalUrl;
  launch.textContent = 'OPEN ORIGINAL MORPHOS ↗';
  launch.setAttribute('role', 'button');
  launch.setAttribute('aria-label', 'Open the original Morphos anatomy experience');
  Object.assign(launch.style, {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    margin: '4px auto 18px', padding: '11px 18px', gap: '8px',
    border: '1px solid var(--border-hairline)', borderRadius: '999px',
    background: 'var(--bg-surface)', color: 'var(--text-primary)',
    font: '600 11px/1.2 var(--font-sans, sans-serif)',
    letterSpacing: '.12em', textDecoration: 'none', cursor: 'pointer',
    transition: 'background .18s ease, border-color .18s ease'
  });

  const overlay = document.createElement('div');
  overlay.id = 'ultronMorphosOverlay';
  overlay.hidden = true;
  Object.assign(overlay.style, {
    position: 'fixed', inset: '0', zIndex: '99999',
    background: '#010001', display: 'none'
  });

  const frame = document.createElement('iframe');
  frame.title = 'Morphos: Anatomy in Motion, original Scrollhaus experience';
  frame.src = originalUrl;
  frame.loading = 'lazy';
  frame.allow = 'fullscreen';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  Object.assign(frame.style, {
    position: 'absolute', inset: '0', width: '100%', height: '100%',
    border: '0', background: '#010001'
  });

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '← BACK TO ULTRON';
  close.setAttribute('aria-label', 'Close Morphos and return to ULTRON');
  Object.assign(close.style, {
    position: 'absolute', zIndex: '2', top: 'max(14px, env(safe-area-inset-top))',
    left: 'max(14px, env(safe-area-inset-left))', padding: '11px 15px',
    border: '1px solid rgba(255,255,255,.22)', borderRadius: '999px',
    background: 'rgba(10,10,12,.78)', color: '#fff',
    font: '600 11px/1.2 system-ui, sans-serif', letterSpacing: '.1em',
    cursor: 'pointer', backdropFilter: 'blur(12px)'
  });

  function openMorphos(event) {
    event.preventDefault();
    overlay.hidden = false;
    overlay.style.display = 'block';
    document.body.style.overflow = 'hidden';
    close.focus({preventScroll:true});
  }
  function closeMorphos() {
    overlay.hidden = true;
    overlay.style.display = 'none';
    document.body.style.overflow = '';
    launch.focus({preventScroll:true});
  }
  launch.addEventListener('click', openMorphos);
  close.addEventListener('click', closeMorphos);
  overlay.append(frame, close);
  document.body.append(overlay);

  function placeLaunch() {
    const hero = chat.querySelector('.hero-empty');
    if (!hero) {
      launch.remove();
      if (!overlay.hidden) closeMorphos();
      return;
    }
    if (!launch.isConnected) {
      const sub = hero.querySelector('.hero-sub');
      if (sub) sub.insertAdjacentElement('afterend', launch);
      else hero.append(launch);
    }
  }
  placeLaunch();
  const observer = new MutationObserver(placeLaunch);
  observer.observe(chat, {childList:true,subtree:true});
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !overlay.hidden) closeMorphos();
  });
  window.addEventListener('pagehide', () => observer.disconnect(), {once:true});
})();