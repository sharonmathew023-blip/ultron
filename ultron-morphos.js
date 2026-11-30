/* ULTRON Morphos home scene: lightweight perspective particle anatomy. */
(function () {
  'use strict';
  const appShell = document.querySelector('.app-shell');
  const chatContainer = document.getElementById('chatContainer');
  if (!appShell || !chatContainer || document.getElementById('ultronMorphosCanvas')) return;

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.createElement('canvas');
  canvas.id = 'ultronMorphosCanvas';
  canvas.className = 'ultron-morphos-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  appShell.insertBefore(canvas, appShell.firstChild);

  const ctx = canvas.getContext('2d', { alpha: true });
  const posterUrl = 'https://scrollhaus.ai/thumbs/morphos.webp';
  if (!ctx) {
    canvas.style.backgroundImage = 'url("' + posterUrl + '")';
    canvas.style.backgroundSize = 'cover';
    canvas.style.backgroundPosition = 'center';
    return;
  }

  const names = ['FACE MASK', 'NEURAL BRAIN', 'FEMUR', 'SKULL'];
  const colors = ['#39dce8', '#6e9dff', '#fe1b40', '#b86cff'];
  const tag = document.createElement('div');
  tag.className = 'ultron-scene-tag';
  tag.setAttribute('aria-label', 'Morphos particle scene controls');
  const label = document.createElement('span');
  label.className = 'ultron-scene-label';
  const controls = document.createElement('span');
  controls.className = 'ultron-scene-controls';
  const previous = document.createElement('button');
  previous.type = 'button';
  previous.setAttribute('aria-label', 'Previous anatomy');
  previous.title = 'Previous anatomy';
  previous.textContent = '‹';
  const next = document.createElement('button');
  next.type = 'button';
  next.setAttribute('aria-label', 'Next anatomy');
  next.title = 'Next anatomy';
  next.textContent = '›';
  controls.append(previous, next);
  tag.append(label, controls);
  appShell.appendChild(tag);

  let width = 1, height = 1, dpr = 1, active = false, cleared = false;
  let raf = 0, lastFrame = 0, manualOffset = 0, chapterShown = -1;
  let mouseX = -10000, mouseY = -10000, mouseActive = false;
  const pointCount = window.innerWidth < 600 ? 1400 : 2200;
  const cols = 50, rows = Math.ceil(pointCount / cols);
  const pointsPerShape = cols * rows;
  const shapes = [buildFace(), buildBrain(), buildBone(), buildSkull()];
  const dustCount = window.innerWidth < 600 ? 4800 : 14000;
  const dust = makeDust(dustCount);
  const screenX = new Float32Array(pointsPerShape);
  const screenY = new Float32Array(pointsPerShape);
  const screenZ = new Float32Array(pointsPerShape);

  function seededRandom(seed) {
    let value = seed >>> 0;
    return function () {
      value = (value * 1664525 + 1013904223) >>> 0;
      return value / 4294967296;
    };
  }
  const random = seededRandom(20041130);
  function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
  function smooth(value) { value = clamp(value, 0, 1); return value * value * (3 - 2 * value); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function mod(value, n) { return ((value % n) + n) % n; }
  function mixColor(a, b, t) {
    const aa = parseInt(a.slice(1), 16), bb = parseInt(b.slice(1), 16);
    const ar = (aa >> 16) & 255, ag = (aa >> 8) & 255, ab = aa & 255;
    const br = (bb >> 16) & 255, bg = (bb >> 8) & 255, bc = bb & 255;
    return 'rgb(' + Math.round(lerp(ar, br, t)) + ',' + Math.round(lerp(ag, bg, t)) + ',' + Math.round(lerp(ab, bc, t)) + ')';
  }
  function makeShape(generator) {
    const data = new Float32Array(pointsPerShape * 3);
    for (let row = 0; row < rows; row++) {
      const v = row / (rows - 1);
      for (let col = 0; col < cols; col++) {
        const u = col / (cols - 1);
        const index = (row * cols + col) * 3;
        const p = generator(u, v, row, col);
        data[index] = p[0];
        data[index + 1] = p[1];
        data[index + 2] = p[2];
      }
    }
    return data;
  }
  function buildFace() {
    return makeShape(function (u, v) {
      const a = u * Math.PI * 2, b = v * Math.PI;
      let x = Math.sin(b) * Math.cos(a) * 0.66;
      const y = Math.cos(b) * 0.84;
      let z = Math.sin(b) * Math.sin(a) * 0.48;
      if (y < -0.32) x *= 0.78;
      if (z > 0 && Math.abs(x) > 0.19 && Math.abs(x) < 0.43 && y > -0.02 && y < 0.34) z *= 0.42;
      if (z > 0 && Math.abs(x) < 0.13 && y > -0.28 && y < 0.3) z += 0.13 * (1 - Math.abs(y));
      return [x, y, z];
    });
  }
  function buildBrain() {
    return makeShape(function (u, v) {
      const a = u * Math.PI * 2, b = v * Math.PI;
      const groove = Math.sin(a * 7 + b * 3) * Math.sin(b) * 0.035;
      const lobe = Math.sign(Math.cos(a)) * 0.025 * Math.sin(b * 5);
      const x = Math.sin(b) * Math.cos(a) * (0.7 + groove) + lobe;
      const y = Math.cos(b) * 0.66 + Math.sin(a * 5) * 0.025 * Math.sin(b);
      const z = Math.sin(b) * Math.sin(a) * (0.52 + groove);
      return [x, y, z];
    });
  }
  function buildBone() {
    return makeShape(function (u, v) {
      const t = v * 2 - 1, a = u * Math.PI * 2;
      const endBulb = Math.pow(Math.abs(t), 3) * 0.18;
      const proximal = Math.exp(-Math.pow((t + 0.72) / 0.18, 2)) * 0.09;
      const radius = 0.075 + endBulb + proximal;
      const centerX = 0.08 * Math.sin(t * 2.4) - (t < -0.65 ? 0.12 : 0);
      const centerY = t * 0.76;
      return [centerX + radius * Math.cos(a), centerY + 0.035 * Math.sin(a * 2), radius * Math.sin(a)];
    });
  }
  function buildSkull() {
    return makeShape(function (u, v) {
      const a = u * Math.PI * 2, b = v * Math.PI;
      let x = Math.sin(b) * Math.cos(a) * 0.65;
      let y = Math.cos(b) * 0.82;
      let z = Math.sin(b) * Math.sin(a) * 0.47;
      if (y < -0.32) {
        x *= 0.83;
        z *= 0.72;
      }
      if (z > 0 && Math.abs(x) > 0.16 && Math.abs(x) < 0.43 && y > -0.05 && y < 0.32) z *= 0.28;
      if (z > 0 && Math.abs(x) < 0.12 && y > -0.32 && y < 0.02) z *= 0.22;
      return [x, y, z];
    });
  }
  function makeDust(count) {
    const data = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const z = random() * 2 - 1;
      const angle = random() * Math.PI * 2;
      const radius = Math.sqrt(1 - z * z);
      data[i * 4] = radius * Math.cos(angle);
      data[i * 4 + 1] = z;
      data[i * 4 + 2] = radius * Math.sin(angle);
      data[i * 4 + 3] = 0.3 + random() * 0.7;
    }
    return data;
  }

  function resize() {
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function setActive() {
    active = !!chatContainer.querySelector('.hero-empty');
    appShell.classList.toggle('ultron-scene-active', active);
    tag.hidden = !active;
    if (active && !label.textContent) label.textContent = 'MORPHOS  /  01  FACE MASK';
    if (!active && !cleared) {
      ctx.clearRect(0, 0, width, height);
      cleared = true;
    }
  }
  function pointerMove(event) {
    mouseX = event.clientX;
    mouseY = event.clientY;
    mouseActive = true;
  }
  function draw(now) {
    ctx.clearRect(0, 0, width, height);
    const phase = mod((reduceMotion ? 0 : now * 0.00009) + manualOffset, 4);
    const chapter = Math.floor(phase);
    const local = phase - chapter;
    const previousChapter = mod(chapter - 1, 4);
    const blend = local < 0.2 ? smooth(local / 0.2) : 1;
    const scale = local > 0.8 ? 0.72 + smooth((local - 0.8) / 0.2) * 1.7 : 0.68 + Math.sin(local * Math.PI) * 0.12;
    const fade = local > 0.91 ? 1 - smooth((local - 0.91) / 0.09) : 1;
    const color = mixColor(colors[previousChapter], colors[chapter], blend);
    if (chapter !== chapterShown) {
      chapterShown = chapter;
      label.textContent = 'MORPHOS  /  0' + (chapter + 1) + '  ' + names[chapter];
    }

    const cx = width * 0.5;
    const cy = height * 0.47;
    const sceneRadius = Math.min(width, height) * 0.46;
    const dustRadius = Math.max(width, height) * 0.7;
    const rotation = now * 0.000055;

    ctx.fillStyle = color;
    ctx.globalAlpha = 0.18;
    for (let i = 0; i < dustCount; i++) {
      const k = i * 4;
      const x = dust[k], y = dust[k + 1], z = dust[k + 2], twinkle = dust[k + 3];
      const rx = x * Math.cos(rotation) - z * Math.sin(rotation);
      const rz = x * Math.sin(rotation) + z * Math.cos(rotation);
      const perspective = 1 / (1.8 + rz * 0.28);
      const px = cx + rx * dustRadius * perspective;
      const py = cy + y * dustRadius * perspective;
      if (px < 0 || px > width || py < 0 || py > height) continue;
      ctx.globalAlpha = 0.06 + twinkle * 0.12;
      ctx.fillRect(px, py, twinkle > 0.82 ? 1.5 : 1, twinkle > 0.82 ? 1.5 : 1);
    }

    const from = shapes[previousChapter], to = shapes[chapter];
    const yaw = Math.sin(now * 0.00012) * 0.18;
    const cosYaw = Math.cos(yaw), sinYaw = Math.sin(yaw);
    for (let i = 0; i < pointsPerShape; i++) {
      const k = i * 3;
      const x = lerp(from[k], to[k], blend);
      const y = lerp(from[k + 1], to[k + 1], blend);
      const z = lerp(from[k + 2], to[k + 2], blend);
      const rx = x * cosYaw - z * sinYaw;
      const rz = x * sinYaw + z * cosYaw;
      const perspective = 1 / (1.75 - rz * 0.32);
      let px = cx + rx * sceneRadius * scale * perspective;
      let py = cy + y * sceneRadius * scale * perspective;
      if (mouseActive) {
        const dx = px - mouseX, dy = py - mouseY;
        const distance = Math.sqrt(dx * dx + dy * dy);
        if (distance > 0.01 && distance < 125) {
          const force = (1 - distance / 125) * 22;
          const ripple = Math.sin(distance * 0.09 - now * 0.008) * 4;
          px += (dx / distance) * (force + ripple);
          py += (dy / distance) * (force + ripple);
        }
      }
      screenX[i] = px;
      screenY[i] = py;
      screenZ[i] = rz;
    }

    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.13 * fade;
    ctx.lineWidth = 0.65;
    ctx.beginPath();
    for (let row = 0; row < rows; row += 2) {
      for (let col = 0; col < cols; col += 2) {
        const i = row * cols + col;
        if (col + 2 < cols) {
          const j = i + 2;
          ctx.moveTo(screenX[i], screenY[i]);
          ctx.lineTo(screenX[j], screenY[j]);
        }
        if (row + 2 < rows) {
          const j = i + cols * 2;
          ctx.moveTo(screenX[i], screenY[i]);
          ctx.lineTo(screenX[j], screenY[j]);
        }
      }
    }
    ctx.stroke();

    if (chapter === 3 && blend > 0.6) {
      const eyeY = cy - sceneRadius * scale * 0.02;
      const eyeX = sceneRadius * scale * 0.19;
      ctx.fillStyle = '#010001';
      ctx.globalAlpha = 0.65 * fade;
      ctx.beginPath();
      ctx.ellipse(cx - eyeX, eyeY, sceneRadius * scale * 0.105, sceneRadius * scale * 0.12, -0.12, 0, Math.PI * 2);
      ctx.ellipse(cx + eyeX, eyeY, sceneRadius * scale * 0.105, sceneRadius * scale * 0.12, 0.12, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = color;
    for (let i = 0; i < pointsPerShape; i++) {
      const depthAlpha = clamp(0.52 + screenZ[i] * 0.22, 0.22, 0.8) * fade;
      ctx.globalAlpha = depthAlpha;
      const radius = 0.8 + (i % 5) * 0.12;
      ctx.beginPath();
      ctx.arc(screenX[i], screenY[i], radius, 0, Math.PI * 2);
      ctx.fill();
    }

    if (mouseActive) {
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.arc(mouseX, mouseY, 28 + Math.sin(now * 0.006) * 5, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  resize();
  const observer = new MutationObserver(function () { setActive(); cleared = false; });
  observer.observe(chatContainer, { childList: true, subtree: true });
  window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('pointermove', pointerMove, { passive: true });
  window.addEventListener('pointerleave', function () { mouseActive = false; }, { passive: true });
  previous.addEventListener('click', function () { manualOffset -= 1; });
  next.addEventListener('click', function () { manualOffset += 1; });
  chatContainer.addEventListener('wheel', function (event) {
    if (!active || event.target.closest('button, input, textarea, select, a')) return;
    manualOffset += clamp(event.deltaY, -240, 240) * 0.0018;
  }, { passive: true });

  if (reduceMotion) {
    canvas.style.backgroundImage = 'url("' + posterUrl + '")';
    canvas.style.backgroundSize = 'cover';
    canvas.style.backgroundPosition = 'center';
    canvas.style.backgroundBlendMode = 'screen';
    canvas.style.backgroundColor = '#010001';
    canvas.style.backgroundRepeat = 'no-repeat';
  }
  setActive();
  if (active) draw(performance.now());
  function frame(now) {
    setActive();
    raf = window.requestAnimationFrame(frame);
    if (document.hidden || !active) {
      if (!cleared) { ctx.clearRect(0, 0, width, height); cleared = true; }
      return;
    }
    if (now - lastFrame < 32) return;
    lastFrame = now;
    cleared = false;
    draw(now);
  }
  raf = window.requestAnimationFrame(frame);

  window.addEventListener('pagehide', function () {
    window.cancelAnimationFrame(raf);
    observer.disconnect();
    window.removeEventListener('resize', resize);
    window.removeEventListener('pointermove', pointerMove);
  }, { once: true });
})();