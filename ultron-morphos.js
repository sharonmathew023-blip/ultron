/* ULTRON Morphos: quiet, non-interactive home-screen background. */
(() => {
  'use strict';
  const chat = document.getElementById('chatContainer');
  const main = document.querySelector('.main-view');
  if (!chat || !main || document.getElementById('ultronMorphosBackground')) return;

  const host = document.createElement('div');
  host.id = 'ultronMorphosBackground';
  host.setAttribute('aria-hidden', 'true');
  Object.assign(host.style, {
    position: 'absolute', inset: '0', zIndex: '0', overflow: 'hidden',
    pointerEvents: 'none', opacity: '0', transition: 'opacity 900ms ease',
    background: '#08090d'
  });

  const frame = document.createElement('iframe');
  frame.title = '';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = 'https://scrollhaus.ai/sites/morphos/';
  frame.loading = 'lazy';
  frame.referrerPolicy = 'strict-origin';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  Object.assign(frame.style, {
    position: 'absolute', width: '100%', height: '100%', inset: '0',
    border: '0', pointerEvents: 'none', opacity: '.22',
    filter: 'grayscale(1) saturate(.55) contrast(.85)',
    transform: 'scale(1.12)', transformOrigin: 'center center'
  });

  const shade = document.createElement('div');
  Object.assign(shade.style, {
    position: 'absolute', inset: '0',
    background: 'linear-gradient(180deg, rgba(8,9,13,.54), rgba(8,9,13,.76))'
  });
  host.append(frame, shade);
  main.prepend(host);

  const style = document.createElement('style');
  style.textContent = `
    .main-view{position:relative!important;isolation:isolate}
    #ultronMorphosBackground{z-index:0!important}
    .main-view>.topbar,.main-view>.chat-scroll,.main-view>.composer-wrap{position:relative;z-index:1}
    .main-view>.topbar{background:transparent!important}
    .main-view>.chat-scroll{background:transparent!important}
    #chatContainer{position:relative;z-index:1}
    #chatContainer .hero-empty{background:transparent!important}
    @media(prefers-reduced-motion:reduce){#ultronMorphosBackground{transition:none}}
  `;
  document.head.append(style);

  function sync() {
    const isHome = !!chat.querySelector('.hero-empty');
    host.style.opacity = isHome ? '1' : '0';
    host.style.visibility = isHome ? 'visible' : 'hidden';
  }
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(chat, {childList:true,subtree:true});
  window.addEventListener('pagehide', () => observer.disconnect(), {once:true});
})();
