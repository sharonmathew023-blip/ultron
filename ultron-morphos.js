/* ULTRON Morphos-inspired particle home scene */
(() => {
  'use strict';
  const shell = document.querySelector('.app-shell');
  const chat = document.getElementById('chatContainer');
  if (!shell || !chat || document.getElementById('ultronMorphosCanvas')) return;

  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.createElement('canvas');
  canvas.id = 'ultronMorphosCanvas';
  canvas.className = 'ultron-morphos-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  shell.insertBefore(canvas, shell.firstChild);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const colors = ['#39dce8', '#6e9dff', '#fe1b40', '#b86cff'];
  const names = ['FACE MASK', 'NEURAL BRAIN', 'FEMUR', 'SKULL'];
  const tag = document.createElement('div');
  tag.className = 'ultron-scene-tag';
  const label = document.createElement('span');
  label.className = 'ultron-scene-label';
  const controls = document.createElement('span');
  controls.className = 'ultron-scene-controls';
  const prev = document.createElement('button');
  const next = document.createElement('button');
  prev.type = next.type = 'button';
  prev.setAttribute('aria-label', 'Previous anatomy');
  next.setAttribute('aria-label', 'Next anatomy');
  prev.textContent = '‹'; next.textContent = '›';
  controls.append(prev, next); tag.append(label, controls); shell.append(tag);

  let w = 1, h = 1, dpr = 1, active = false, phaseOffset = 0;
  let mx = -9999, my = -9999, mouse = false, raf = 0, last = 0;
  const mobile = innerWidth < 600;
  const dustCount = mobile ? 4200 : 14000;
  const count = mobile ? 1250 : 2100;
  const dust = new Float32Array(dustCount * 4);
  const points = Array.from({length:4}, () => new Float32Array(count * 3));
  const sx = new Float32Array(count), sy = new Float32Array(count);
  let seed = 20260419;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  function fillShapes() {
    for (let i=0;i<count;i++) {
      const u = rand()*Math.PI*2, v = Math.acos(2*rand()-1);
      const nx = Math.sin(v)*Math.cos(u), ny = Math.cos(v), nz = Math.sin(v)*Math.sin(u);
      // Face mask
      points[0][i*3] = nx*.64;
      points[0][i*3+1] = ny*.82;
      points[0][i*3+2] = nz*.43;
      // Brain with soft folds
      const fold = 1 + Math.sin(u*8+v*3)*.055;
      points[1][i*3] = nx*.7*fold;
      points[1][i*3+1] = ny*.61*fold + Math.sin(u*5)*.025;
      points[1][i*3+2] = nz*.52*fold;
      // Long femur with expanded ends
      const t = ny;
      const bulb = .075 + Math.pow(Math.abs(t),3)*.17 + Math.exp(-Math.pow((t+.72)/.2,2))*.1;
      points[2][i*3] = .07*Math.sin(t*2.2) + nx*bulb;
      points[2][i*3+1] = t*.82;
      points[2][i*3+2] = nz*bulb;
      // Skull
      let skullX = nx*.65, skullY = ny*.8, skullZ = nz*.45;
      if (ny < -.25) { skullX *= .82; skullZ *= .72; }
      if (nz > .18 && Math.abs(nx) > .23 && Math.abs(nx) < .68 && ny > -.05 && ny < .38) skullZ *= .22;
      points[3][i*3] = skullX;
      points[3][i*3+1] = skullY;
      points[3][i*3+2] = skullZ;
    }
    for(let i=0;i<dustCount;i++){
      const z=rand()*2-1, a=rand()*Math.PI*2, r=Math.sqrt(1-z*z);
      dust[i*4]=r*Math.cos(a); dust[i*4+1]=z; dust[i*4+2]=r*Math.sin(a); dust[i*4+3]=.35+rand()*.65;
    }
  }
  function resize(){
    w=Math.max(1,innerWidth); h=Math.max(1,innerHeight);
    dpr=Math.min(devicePixelRatio||1,1.5);
    canvas.width=Math.round(w*dpr); canvas.height=Math.round(h*dpr);
    canvas.style.width=w+'px'; canvas.style.height=h+'px';
    ctx.setTransform(dpr,0,0,dpr,0,0);
  }
  function updateActive(){
    active=!!chat.querySelector('.hero-empty');
    shell.classList.toggle('ultron-scene-active',active);
    tag.hidden=!active;
    if(active && !label.textContent) label.textContent='MORPHOS / 01 FACE MASK';
  }
  function draw(time){
    ctx.clearRect(0,0,w,h);
    const phase=((time*.00006+phaseOffset)%4+4)%4;
    const chapter=Math.floor(phase), local=phase-chapter;
    const nextChapter=(chapter+1)%4;
    const t=local<.24?local/.24:1;
    const blend=t*t*(3-2*t);
    const scale=local>.78? .7+((local-.78)/.22)*1.4 : .72+Math.sin(local*Math.PI)*.14;
    const color=colors[chapter];
    label.textContent='MORPHOS / 0'+(chapter+1)+' '+names[chapter];
    const cx=w*.5, cy=h*.46, radius=Math.min(w,h)*.43;
    const rot=time*.00007;
    ctx.fillStyle=color;
    for(let i=0;i<dustCount;i++){
      const k=i*4, x=dust[k], y=dust[k+1], z=dust[k+2], tw=dust[k+3];
      const px=cx+(x*Math.cos(rot)-z*Math.sin(rot))*Math.max(w,h)*.72;
      const py=cy+(y*Math.max(w,h)*.72);
      if(px<0||px>w||py<0||py>h)continue;
      ctx.globalAlpha=.04+tw*.11; ctx.fillRect(px,py,tw>.85?1.5:1,tw>.85?1.5:1);
    }
    for(let i=0;i<count;i++){
      const k=i*3, a=points[chapter], b=points[nextChapter];
      const x=a[k]+(b[k]-a[k])*blend, y=a[k+1]+(b[k+1]-a[k+1])*blend, z=a[k+2]+(b[k+2]-a[k+2])*blend;
      const rx=x*Math.cos(rot*.55)-z*Math.sin(rot*.55), rz=x*Math.sin(rot*.55)+z*Math.cos(rot*.55);
      const perspective=1/(1.65-rz*.3);
      let px=cx+rx*radius*scale*perspective, py=cy+y*radius*scale*perspective;
      if(mouse){
        const dx=px-mx,dy=py-my,dist=Math.hypot(dx,dy);
        if(dist>1&&dist<120){const push=(1-dist/120)*24+Math.sin(dist*.08-time*.006)*3;px+=dx/dist*push;py+=dy/dist*push;}
      }
      sx[i]=px;sy[i]=py;
    }
    ctx.strokeStyle=color;ctx.globalAlpha=.13;ctx.lineWidth=.7;ctx.beginPath();
    for(let i=0;i<count-10;i+=10){ctx.moveTo(sx[i],sy[i]);ctx.lineTo(sx[i+1],sy[i+1]);ctx.lineTo(sx[i+2],sy[i+2]);}
    ctx.stroke();
    ctx.fillStyle=color;
    for(let i=0;i<count;i++){
      ctx.globalAlpha=.45+(i%7)*.055;
      ctx.beginPath();ctx.arc(sx[i],sy[i],.75+(i%4)*.16,0,Math.PI*2);ctx.fill();
    }
    if(mouse){ctx.globalAlpha=.2;ctx.strokeStyle=color;ctx.beginPath();ctx.arc(mx,my,30+Math.sin(time*.006)*5,0,Math.PI*2);ctx.stroke();}
    ctx.globalAlpha=1;
  }
  fillShapes(); resize(); updateActive();
  if(active) draw(0);
  const observer=new MutationObserver(updateActive);
  observer.observe(chat,{childList:true,subtree:true});
  addEventListener('resize',resize,{passive:true});
  addEventListener('pointermove',e=>{mx=e.clientX;my=e.clientY;mouse=true;},{passive:true});
  addEventListener('pointerleave',()=>{mouse=false;},{passive:true});
  prev.addEventListener('click',()=>{phaseOffset-=1;draw(performance.now());});
  next.addEventListener('click',()=>{phaseOffset+=1;draw(performance.now());});
  chat.addEventListener('wheel',e=>{if(active&&!e.target.closest('button,input,textarea,select,a')){phaseOffset+=Math.max(-240,Math.min(240,e.deltaY))*.002;draw(performance.now());}},{passive:true});
  if(!reduce){
    const frame=now=>{
      raf=requestAnimationFrame(frame);
      updateActive();
      if(document.hidden||!active)return;
      if(now-last<33)return;last=now;draw(now);
    };
    raf=requestAnimationFrame(frame);
  }
  addEventListener('pagehide',()=>{cancelAnimationFrame(raf);observer.disconnect();},{once:true});
})();