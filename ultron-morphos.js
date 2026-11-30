/* ULTRON Morphos: anatomy-shaped particle study */
(() => {
  'use strict';
  const shell = document.querySelector('.app-shell');
  const chat = document.getElementById('chatContainer');
  if (!shell || !chat || document.getElementById('ultronMorphosCanvas')) return;

  const canvas = document.createElement('canvas');
  canvas.id = 'ultronMorphosCanvas';
  canvas.className = 'ultron-morphos-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  Object.assign(canvas.style, {position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none'});
  shell.insertBefore(canvas, shell.firstChild);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const palette = ['#67d9e8','#9b9cff','#e7a9ff'];
  const labels = ['FACE','BRAIN','SKULL'];
  const tag = document.createElement('div');
  tag.className = 'ultron-scene-tag';
  Object.assign(tag.style,{position:'absolute',zIndex:'3',left:'50%',bottom:'calc(100% - 150px)',transform:'translateX(-50%)',display:'flex',alignItems:'center',gap:'12px',font:'12px monospace',letterSpacing:'.14em',color:'var(--text-secondary)'});
  const label = document.createElement('span');
  const prev = document.createElement('button'), next = document.createElement('button');
  [prev,next].forEach(b=>{b.type='button';Object.assign(b.style,{background:'transparent',border:'1px solid var(--border-hairline)',color:'inherit',borderRadius:'8px',width:'28px',height:'28px',fontSize:'18px'});});
  prev.textContent='‹'; next.textContent='›';
  prev.setAttribute('aria-label','Previous anatomy');next.setAttribute('aria-label','Next anatomy');
  tag.append(label,prev,next);shell.append(tag);

  let w=1,h=1,dpr=1,active=false,phaseOffset=0,mx=-1e4,my=-1e4,mouse=false,last=0,raf=0;
  const mobile=innerWidth<600, count=mobile?1500:2600;
  const shapes=Array.from({length:3},()=>new Float32Array(count*3));
  let seed=713927;
  const rand=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296;};
  const put=(arr,i,x,y,z=0)=>{arr[i*3]=x;arr[i*3+1]=y;arr[i*3+2]=z;};
  function addCurve(arr, start, n, fn, jitter=.006){
    for(let j=0;j<n;j++){const t=j/(n-1),p=fn(t);put(arr,(start+j)%count,p[0]+(rand()-.5)*jitter,p[1]+(rand()-.5)*jitter,p[2]||0);}
  }
  function buildFace(a){
    // Head surface with a narrower jaw and visible eye, nose and mouth landmarks.
    let i=0;
    while(i<count){
      const u=rand()*Math.PI*2,v=(rand()*2-1);
      const y=v*.88, jaw=Math.max(0,(-y-.05)/.83), width=.62*(1-.27*jaw);
      const x=Math.cos(u)*width*Math.sqrt(Math.max(.02,1-y*y));
      const z=Math.sin(u)*.43*Math.sqrt(Math.max(.02,1-y*y));
      // Front-facing eye sockets and mouth are deliberately left open.
      const front=Math.sin(u)>.42;
      const eyeY=.19, eyeX=.23;
      if(front && y>.08 && y<.31 && Math.abs(Math.abs(x)-eyeX)<.105)continue;
      if(front && y<-.28 && y>-.47 && Math.abs(x)<.23)continue;
      put(a,i++,x,y,z);
    }
    addCurve(a,0,Math.floor(count*.08),t=>[-.32+t*.64,-.36+Math.sin(t*Math.PI)*.045,.39],.008);
    // Nose bridge and nostril wings
    addCurve(a,Math.floor(count*.08),Math.floor(count*.045),t=>[Math.sin(t*Math.PI)*.055,.22-t*.52,.45],.01);
    addCurve(a,Math.floor(count*.125),Math.floor(count*.055),t=>[-.13+t*.26,-.38-Math.sin(t*Math.PI)*.035,.43],.006);
    // Brows and cheek contours
    for(let side of [-1,1]){
      addCurve(a,Math.floor(count*(side<0?.18:.23)),Math.floor(count*.04),t=>[side*(.11+t*.24),.34+Math.sin(t*Math.PI)*.045,.37],.008);
    }
  }
  function buildBrain(a){
    // Two distinct lobes plus winding cortical folds. Avoid a featureless sphere.
    let i=0;
    while(i<count){
      const side=rand()<.5?-1:1, u=rand()*Math.PI*2, v=rand()*Math.PI*2;
      const lobe=.34+rand()*.03, r=.33+rand()*.05;
      const x=side*(.17+Math.cos(u)*lobe*.78);
      const y=.12+Math.sin(u)*r*.9;
      const z=Math.sin(v)*.25;
      put(a,i++,x,y,z);
    }
    let start=0;
    for(let side of [-1,1]){
      for(let fold=0;fold<13;fold++){
        const n=Math.floor(count*.025);
        addCurve(a,start,n,t=>[
          side*(.17+.29*Math.cos(t*Math.PI*2+fold*.47)),
          .12+.30*Math.sin(t*Math.PI*2+fold*.47)*Math.cos(fold*.31),
          .22*Math.sin(t*Math.PI*2+fold*.47)
        ],.018);
        start+=n;
      }
    }
    // Midline fissure
    addCurve(a,count-100,100,t=>[0,.45-t*.65,.18*Math.sin(t*Math.PI)],.005);
  }
  function buildSkull(a){
    // Cranium surface, eye sockets left empty, cheek bones, jaw and teeth.
    let i=0;
    while(i<count){
      const u=rand()*Math.PI*2,v=rand()*2-1;
      const y=v*.65+.18;
      const x=Math.cos(u)*.57*Math.sqrt(Math.max(.02,1-v*v));
      const z=Math.sin(u)*.40*Math.sqrt(Math.max(.02,1-v*v));
      const front=Math.sin(u)>.45;
      const eyeBand=y>-.03&&y<.28&&Math.abs(x)>.13&&Math.abs(x)<.43;
      const nose=y>-.27&&y<-.02&&Math.abs(x)<.12;
      if(front&&(eyeBand||nose))continue;
      put(a,i++,x,y,z);
    }
    // Eye socket rims
    for(const side of [-1,1]){
      addCurve(a,Math.floor(count*.72)+(side>0?180:0),180,t=>{
        const angle=t*Math.PI*2;
        return [side*.27+Math.cos(angle)*.16,.13+Math.sin(angle)*.115,.37];
      },.008);
      // Cheekbone and jaw contours
      addCurve(a,Math.floor(count*.84)+(side>0?100:0),100,t=>[side*(.16+t*.37),-.18-t*.34,.31-t*.06],.009);
    }
    // Nasal aperture and jaw outline
    addCurve(a,count-360,140,t=>[Math.sin(t*Math.PI)*.075,-.03-t*.34,.36],.006);
    addCurve(a,count-220,220,t=>[-.38+t*.76,-.46+Math.sin(t*Math.PI)*.12,.29],.006);
    // Teeth as short vertical bars
    for(let tooth=0;tooth<12;tooth++){
      const x=-.27+tooth*.049;
      addCurve(a,count-220+tooth*15,15,t=>[x,-.43-t*.09,.32],.004);
    }
  }
  function build(){
    buildFace(shapes[0]);buildBrain(shapes[1]);buildSkull(shapes[2]);
    // A sparse, stable ambient field.
  }
  function resize(){
    w=Math.max(1,innerWidth);h=Math.max(1,innerHeight);dpr=Math.min(devicePixelRatio||1,1.5);
    canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);
  }
  function updateActive(){
    active=!!chat.querySelector('.hero-empty');
    shell.classList.toggle('ultron-scene-active',active);tag.hidden=!active;
    if(active&&!label.textContent)label.textContent='MORPHOS / 01 FACE';
  }
  function draw(time){
    ctx.clearRect(0,0,w,h);
    const phase=((time*.000035+phaseOffset)%3+3)%3, chapter=Math.floor(phase), next=(chapter+1)%3;
    const f=phase-chapter, blend=f<.18?0:(f-.18)/.82, smooth=blend*blend*(3-2*blend);
    label.textContent='MORPHOS / 0'+(chapter+1)+' '+labels[chapter];
    const color=palette[chapter],cx=w*.5,cy=h*.47,scale=Math.min(w,h)*.39,rot=time*.00011;
    // Calm ambient dust, kept subtle so it doesn't obscure the silhouette.
    for(let i=0;i<700;i++){
      const x=((i*137.51)%w),y=((i*79.17)%h);
      ctx.globalAlpha=.035+(i%5)*.012;ctx.fillStyle=color;ctx.fillRect(x,y,1,1);
    }
    const px=new Float32Array(count),py=new Float32Array(count);
    for(let i=0;i<count;i++){
      const k=i*3,a=shapes[chapter],b=shapes[next];
      const x=a[k]+(b[k]-a[k])*smooth,y=a[k+1]+(b[k+1]-a[k+1])*smooth,z=a[k+2]+(b[k+2]-a[k+2])*smooth;
      const rx=x*Math.cos(rot)-z*Math.sin(rot),rz=x*Math.sin(rot)+z*Math.cos(rot);
      const persp=1/(1.5-rz*.25);
      let sx=cx+rx*scale*persp,sy=cy+y*scale*persp;
      if(mouse){const dx=sx-mx,dy=sy-my,d=Math.hypot(dx,dy);if(d>1&&d<90){const p=(1-d/90)*12;sx+=dx/d*p;sy+=dy/d*p;}}
      px[i]=sx;py[i]=sy;
    }
    ctx.fillStyle=color;
    for(let i=0;i<count;i++){
      ctx.globalAlpha=.55+(i%5)*.07;ctx.beginPath();ctx.arc(px[i],py[i],.75+(i%3)*.18,0,Math.PI*2);ctx.fill();
    }
    ctx.globalAlpha=1;
  }
  build();resize();updateActive();if(active)draw(0);
  const observer=new MutationObserver(updateActive);observer.observe(chat,{childList:true,subtree:true});
  addEventListener('resize',resize,{passive:true});
  addEventListener('pointermove',e=>{mx=e.clientX;my=e.clientY;mouse=true;},{passive:true});
  addEventListener('pointerleave',()=>mouse=false,{passive:true});
  prev.addEventListener('click',()=>{phaseOffset-=1;draw(performance.now());});
  next.addEventListener('click',()=>{phaseOffset+=1;draw(performance.now());});
  if(!matchMedia('(prefers-reduced-motion: reduce)').matches){
    const frame=now=>{raf=requestAnimationFrame(frame);updateActive();if(document.hidden||!active)return;if(now-last<33)return;last=now;draw(now);};
    raf=requestAnimationFrame(frame);
  }
  addEventListener('pagehide',()=>{cancelAnimationFrame(raf);observer.disconnect();},{once:true});
})();