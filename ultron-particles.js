/* ULTRON: lightweight interactive particle field. */
(() => {
  'use strict';
  const chat = document.getElementById('chatContainer');
  const main = document.querySelector('.main-view');
  if (!chat || !main || document.getElementById('ultronParticleField')) return;

  const canvas = document.createElement('canvas');
  canvas.id = 'ultronParticleField';
  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, {
    position: 'absolute', inset: '0', width: '100%', height: '100%',
    zIndex: '0', pointerEvents: 'none', opacity: '0',
    transition: 'opacity 650ms ease'
  });
  main.prepend(canvas);

  const style = document.createElement('style');
  style.textContent = `
    .main-view{position:relative!important;isolation:isolate}
    #ultronParticleField{z-index:0!important}
    .main-view>.topbar,.main-view>.chat-scroll,.main-view>.composer-wrap{position:relative;z-index:1}
    .main-view>.topbar,.main-view>.chat-scroll{background:transparent!important}
    #chatContainer{position:relative;z-index:1}
    @media(prefers-reduced-motion:reduce){#ultronParticleField{transition:none}}
  `;
  document.head.append(style);

  const ctx = canvas.getContext('2d', {alpha:true});
  if (!ctx) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let w = 0, h = 0, dpr = 1, raf = 0, active = false;
  let particles = [];
  const pointer = {x:-9999,y:-9999,down:false};
  const pulses = [];
  const rand = (a,b) => a + Math.random() * (b-a);

  function resize() {
    const rect = main.getBoundingClientRect();
    w = Math.max(1, rect.width); h = Math.max(1, rect.height);
    dpr = Math.min(window.devicePixelRatio || 1, 1.6);
    canvas.width = Math.round(w*dpr); canvas.height = Math.round(h*dpr);
    ctx.setTransform(dpr,0,0,dpr,0,0);
    const count = Math.min(105, Math.max(38, Math.round(w*h/11500)));
    particles = Array.from({length:count}, () => ({
      x:rand(0,w), y:rand(0,h), vx:rand(-.18,.18), vy:rand(-.18,.18),
      r:rand(.65,1.8), alpha:rand(.16,.48), phase:rand(0,Math.PI*2)
    }));
  }

  function move(e) {
    const rect = canvas.getBoundingClientRect();
    pointer.x = e.clientX - rect.left; pointer.y = e.clientY - rect.top;
  }
  main.addEventListener('pointermove', move, {passive:true});
  main.addEventListener('pointerleave', () => {pointer.x=-9999;pointer.y=-9999;pointer.down=false;});
  main.addEventListener('pointerdown', e => {
    move(e); pointer.down=true;
    pulses.push({x:pointer.x,y:pointer.y,r:2,alpha:.55});
    if (pulses.length>4) pulses.shift();
  });
  window.addEventListener('pointerup', () => pointer.down=false);
  window.addEventListener('resize', resize, {passive:true});

  function draw() {
    raf = 0;
    if (!active || document.hidden) return;
    ctx.clearRect(0,0,w,h);
    const linkDist = Math.min(135, w*.19);
    for (let i=0;i<particles.length;i++) {
      const p=particles[i];
      if (!reduced) {
        p.x += p.vx; p.y += p.vy;
        p.phase += .012;
        if (p.x<0) p.x=w; if (p.x>w) p.x=0;
        if (p.y<0) p.y=h; if (p.y>h) p.y=0;
      }
      const dx=p.x-pointer.x, dy=p.y-pointer.y, dist=Math.hypot(dx,dy);
      if (dist<115 && dist>0 && !reduced) {
        const force=(115-dist)/115*(pointer.down?1.25:.55);
        p.x += dx/dist*force; p.y += dy/dist*force;
      }
      const glow=p.alpha*(.8+.2*Math.sin(p.phase));
      ctx.beginPath(); ctx.arc(p.x,p.y,p.r,0,Math.PI*2);
      ctx.fillStyle='rgba(190,205,225,'+glow+')'; ctx.fill();

      for (let j=i+1;j<particles.length;j++) {
        const q=particles[j], x=p.x-q.x, y=p.y-q.y, d=Math.hypot(x,y);
        if (d<linkDist) {
          const a=(1-d/linkDist)*.075;
          ctx.strokeStyle='rgba(150,175,210,'+a+')';
          ctx.lineWidth=.65; ctx.beginPath(); ctx.moveTo(p.x,p.y); ctx.lineTo(q.x,q.y); ctx.stroke();
        }
      }
      if (dist<115) {
        ctx.strokeStyle='rgba(190,210,240,'+((1-dist/115)*.14)+')';
        ctx.lineWidth=.6; ctx.beginPath(); ctx.moveTo(p.x,p.y); ctx.lineTo(pointer.x,pointer.y); ctx.stroke();
      }
    }
    for (let i=pulses.length-1;i>=0;i--) {
      const pulse=pulses[i];
      ctx.beginPath(); ctx.arc(pulse.x,pulse.y,pulse.r,0,Math.PI*2);
      ctx.strokeStyle='rgba(190,210,240,'+pulse.alpha+')'; ctx.lineWidth=1; ctx.stroke();
      if (!reduced) {pulse.r+=2.2;pulse.alpha*=.965;}
      if (pulse.alpha<.025) pulses.splice(i,1);
    }
    if (!reduced) raf=requestAnimationFrame(draw);
  }

  function sync() {
    const home=!!chat.querySelector('.hero-empty');
    active=home;
    canvas.style.opacity=home?'1':'0';
    canvas.style.visibility=home?'visible':'hidden';
    if (home && !reduced && !raf) raf=requestAnimationFrame(draw);
    if (!home && raf) {cancelAnimationFrame(raf);raf=0;ctx.clearRect(0,0,w,h);}
    if (home && reduced) draw();
  }
  resize();
  sync();
  const observer=new MutationObserver(sync);
  observer.observe(chat,{childList:true,subtree:true});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&active&&!reduced&&!raf)raf=requestAnimationFrame(draw);});
  window.addEventListener('pagehide',()=>{observer.disconnect();if(raf)cancelAnimationFrame(raf);},{once:true});
})();
