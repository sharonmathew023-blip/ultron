/* ULTRON: responsive, interactive particle field. */
(() => {
  'use strict';
  const chat=document.getElementById('chatContainer');
  const main=document.querySelector('.main-view');
  if(!chat||!main||document.getElementById('ultronParticleField'))return;

  const canvas=document.createElement('canvas');
  canvas.id='ultronParticleField';
  canvas.setAttribute('aria-hidden','true');
  Object.assign(canvas.style,{position:'absolute',inset:'0',width:'100%',height:'100%',zIndex:'0',pointerEvents:'none',opacity:'0',transition:'opacity 650ms ease'});
  main.prepend(canvas);

  const style=document.createElement('style');
  style.textContent=`
    .main-view{position:relative!important;isolation:isolate}
    #ultronParticleField{z-index:0!important}
    .main-view>.topbar,.main-view>.chat-scroll,.main-view>.composer-wrap{position:relative;z-index:1}
    .main-view>.topbar,.main-view>.chat-scroll{background:transparent!important}
    #chatContainer{position:relative;z-index:1}
    @media(prefers-reduced-motion:reduce){#ultronParticleField{transition:none}}
  `;
  document.head.append(style);

  const ctx=canvas.getContext('2d',{alpha:true});
  if(!ctx)return;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  let w=0,h=0,dpr=1,raf=0,active=false,frame=0;
  let particles=[];
  const pointer={x:-9999,y:-9999,px:-9999,py:-9999,down:false,type:'mouse',speed:0};
  const pulses=[];
  const rand=(a,b)=>a+Math.random()*(b-a);

  function resize(){
    const rect=main.getBoundingClientRect();
    w=Math.max(1,rect.width);h=Math.max(1,rect.height);
    dpr=Math.min(window.devicePixelRatio||1,1.5);
    canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
    ctx.setTransform(dpr,0,0,dpr,0,0);
    const count=Math.min(115,Math.max(42,Math.round(w*h/10000)));
    particles=Array.from({length:count},()=>({
      x:rand(0,w),y:rand(0,h),vx:rand(-.22,.22),vy:rand(-.22,.22),
      r:rand(.7,1.65),alpha:rand(.2,.52),phase:rand(0,6.28)
    }));
  }
  function position(e){
    const rect=main.getBoundingClientRect();
    pointer.px=pointer.x;pointer.py=pointer.y;
    pointer.x=e.clientX-rect.left;pointer.y=e.clientY-rect.top;
    pointer.type=e.pointerType||'mouse';
    pointer.speed=Math.hypot(pointer.x-pointer.px,pointer.y-pointer.py);
  }
  function addPulse(x,y,burst=false){
    pulses.push({x,y,r:burst?5:2,alpha:burst?.72:.42,burst});
    if(pulses.length>12)pulses.shift();
  }
  main.addEventListener('pointermove',e=>{
    position(e);
    if(pointer.down&&pointer.speed>20)addPulse(pointer.x,pointer.y,false);
  },{passive:true});
  main.addEventListener('pointerdown',e=>{
    position(e);pointer.down=true;
    addPulse(pointer.x,pointer.y,true);
    const radius=150;
    for(const p of particles){
      const dx=p.x-pointer.x,dy=p.y-pointer.y,d=Math.hypot(dx,dy);
      if(d<radius&&d>1){
        const strength=(1-d/radius)*(pointer.type==='touch'?2.8:2.1);
        p.vx+=dx/d*strength+(-dy/d)*strength*.25;
        p.vy+=dy/d*strength+(dx/d)*strength*.25;
      }
    }
  },{passive:true});
  window.addEventListener('pointerup',()=>pointer.down=false,{passive:true});
  main.addEventListener('pointerleave',()=>{pointer.x=pointer.y=-9999;pointer.down=false;pointer.speed=0;},{passive:true});
  window.addEventListener('resize',resize,{passive:true});

  function draw(){
    raf=0;if(!active||document.hidden)return;
    frame++;ctx.clearRect(0,0,w,h);
    const linkDist=Math.min(145,w*.22);
    for(let i=0;i<particles.length;i++){
      const p=particles[i];
      if(!reduced){
        p.x+=p.vx;p.y+=p.vy;
        p.vx*=.995;p.vy*=.995;
        p.phase+=.015;
        if(p.x<0)p.x=w;if(p.x>w)p.x=0;
        if(p.y<0)p.y=h;if(p.y>h)p.y=0;
      }
      const dx=p.x-pointer.x,dy=p.y-pointer.y,dist=Math.hypot(dx,dy);
      if(dist<145&&dist>1&&!reduced){
        const falloff=1-dist/145;
        const nx=dx/dist,ny=dy/dist;
        if(pointer.down){
          // A held finger creates a gentle swirl and pushes particles outward.
          p.vx+=(-ny*.18+nx*.12)*falloff;
          p.vy+=(nx*.18+ny*.12)*falloff;
        }else{
          // Hover attracts particles slightly, then they drift away naturally.
          p.vx-=nx*.018*falloff;p.vy-=ny*.018*falloff;
        }
      }
      p.vx=Math.max(-1.15,Math.min(1.15,p.vx));
      p.vy=Math.max(-1.15,Math.min(1.15,p.vy));
      const near=dist<155?1-dist/155:0;
      const glow=p.alpha*(.78+.22*Math.sin(p.phase))+near*.22;
      ctx.beginPath();ctx.arc(p.x,p.y,p.r+near*.45,0,Math.PI*2);
      ctx.fillStyle='rgba(195,210,235,'+Math.min(.85,glow)+')';ctx.fill();

      for(let j=i+1;j<particles.length;j++){
        const q=particles[j],x=p.x-q.x,y=p.y-q.y,d=Math.hypot(x,y);
        if(d<linkDist){
          const focus=near>.1&&Math.hypot(q.x-pointer.x,q.y-pointer.y)<155;
          const alpha=(1-d/linkDist)*(focus?.19:.065);
          ctx.strokeStyle='rgba(155,185,225,'+alpha+')';
          ctx.lineWidth=focus?.9:.55;
          ctx.beginPath();ctx.moveTo(p.x,p.y);ctx.lineTo(q.x,q.y);ctx.stroke();
        }
      }
      if(dist<155){
        ctx.strokeStyle='rgba(195,215,245,'+((1-dist/155)*.23)+')';
        ctx.lineWidth=.7;ctx.beginPath();ctx.moveTo(p.x,p.y);ctx.lineTo(pointer.x,pointer.y);ctx.stroke();
      }
    }
    for(let i=pulses.length-1;i>=0;i--){
      const pulse=pulses[i];
      ctx.beginPath();ctx.arc(pulse.x,pulse.y,pulse.r,0,Math.PI*2);
      ctx.strokeStyle='rgba(190,210,240,'+pulse.alpha+')';ctx.lineWidth=pulse.burst?1.4:.8;ctx.stroke();
      if(!reduced){pulse.r+=pulse.burst?3.4:2.4;pulse.alpha*=pulse.burst?.972:.94;}
      if(pulse.alpha<.025)pulses.splice(i,1);
    }
    if(!reduced)raf=requestAnimationFrame(draw);
  }
  function sync(){
    const home=!!chat.querySelector('.hero-empty');active=home;
    canvas.style.opacity=home?'1':'0';canvas.style.visibility=home?'visible':'hidden';
    if(home&&!reduced&&!raf)raf=requestAnimationFrame(draw);
    if(!home&&raf){cancelAnimationFrame(raf);raf=0;ctx.clearRect(0,0,w,h);}
    if(home&&reduced)draw();
  }
  resize();sync();
  const observer=new MutationObserver(sync);observer.observe(chat,{childList:true,subtree:true});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&active&&!reduced&&!raf)raf=requestAnimationFrame(draw);});
  window.addEventListener('pagehide',()=>{observer.disconnect();if(raf)cancelAnimationFrame(raf);},{once:true});
})();