/* Zero-dependency 60fps 3D Interactive Memory Starfield ("記憶星海") for AGY WebUI v0.5 */
(function () {
  const CAT_COLORS = {
    project:    { hex: "#38bdf8", rgb: "56,189,248",  label: "專案架構" },
    preference: { hex: "#c084fc", rgb: "192,132,252", label: "使用者偏好" },
    debug:      { hex: "#fbbf24", rgb: "251,191,36",  label: "除錯教訓" },
    news:       { hex: "#34d399", rgb: "52,211,153",  label: "早報資訊" },
    dream:      { hex: "#f472b6", rgb: "244,114,182", label: "夢境洞察" },
  };

  class MemoryStarfield {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.onSelect = opts.onSelect || (() => {});
      this.nodes = [];
      this.edges = [];
      this.nodeMap = new Map();
      this.selectedId = null;
      this.hoverId = null;
      this.filterCat = "all";
      this.showSuperseded = true;

      // 3D camera state
      this.yaw = 0.4;
      this.pitch = 0.22;
      this.vyaw = 0.0022;
      this.vpitch = 0;
      this.zoom = 1.0;
      this.targetZoom = 1.0;
      this.dragging = false;
      this.dragMoved = false;
      this.lastX = 0;
      this.lastY = 0;
      this.mouseX = -9999;
      this.mouseY = -9999;

      // Live animation state
      this.dreaming = false;
      this.dreamPhase = "idle";
      this.pulses = [];       // { nodeId, startedAt, duration, kind }
      this.photons = [];      // { s, t, progress, speed, rgb }
      this.shockwaves = [];   // { x, y, z, startedAt, duration, rgb }
      this.projected = [];
      this.visible = false;
      this.rafId = null;
      this.lastFrameAt = performance.now();

      // Ambient parallax stardust
      this.dust = Array.from({ length: 165 }, () => {
        const theta = Math.random() * Math.PI * 2;
        const phi = (Math.random() - 0.5) * Math.PI;
        const r = 240 + Math.random() * 260;
        return {
          x: r * Math.cos(phi) * Math.cos(theta),
          y: r * Math.sin(phi),
          z: r * Math.cos(phi) * Math.sin(theta),
          size: 0.6 + Math.random() * 1.5,
          alpha: 0.16 + Math.random() * 0.45,
          twinkle: Math.random() * Math.PI * 2,
        };
      });

      this._bindEvents();
      this.resize();
    }

    static categoryMeta(cat) {
      return CAT_COLORS[cat] || CAT_COLORS.dream;
    }

    _bindEvents() {
      const c = this.canvas;
      c.addEventListener("pointerdown", (e) => {
        this.dragging = true;
        this.dragMoved = false;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        c.setPointerCapture(e.pointerId);
      });
      c.addEventListener("pointermove", (e) => {
        const rect = c.getBoundingClientRect();
        this.mouseX = e.clientX - rect.left;
        this.mouseY = e.clientY - rect.top;
        if (!this.dragging) return;
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.dragMoved = true;
        this.yaw += dx * 0.0065;
        this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch + dy * 0.0065));
        this.vyaw = dx * 0.0012;
        this.vpitch = dy * 0.0012;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      });
      c.addEventListener("pointerup", (e) => {
        if (!this.dragging) return;
        this.dragging = false;
        try { c.releasePointerCapture(e.pointerId); } catch {}
        if (!this.dragMoved) {
          const hit = this._hitTest(this.mouseX, this.mouseY);
          this.selectedId = hit ? hit.node.id : null;
          this.onSelect(hit ? hit.node : null);
          if (hit) this.pulseNodes([hit.node.id], "select");
        }
      });
      c.addEventListener("pointerleave", () => {
        this.mouseX = -9999;
        this.mouseY = -9999;
        this.hoverId = null;
      });
      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.9 : 1.11;
        this.targetZoom = Math.max(0.45, Math.min(2.6, this.targetZoom * factor));
      }, { passive: false });

      window.addEventListener("resize", () => {
        if (this.visible) this.resize();
      });
    }

    resize() {
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.width = rect.width;
      this.height = rect.height;
      this.canvas.width = Math.round(rect.width * dpr);
      this.canvas.height = Math.round(rect.height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    setVisible(v) {
      this.visible = Boolean(v);
      if (this.visible) {
        this.resize();
        if (!this.rafId) this._startLoop();
      } else if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    }

    setFilter(cat) {
      this.filterCat = cat || "all";
    }

    setShowSuperseded(show) {
      this.showSuperseded = Boolean(show);
    }

    setDreaming(running, phase = "idle") {
      this.dreaming = Boolean(running);
      this.dreamPhase = phase || "idle";
      if (running) {
        this.shockwaves.push({
          x: 0, y: 0, z: 0,
          startedAt: performance.now(),
          duration: 1800,
          rgb: phase === "consolidate" ? "244,114,182" : "56,189,248",
        });
      }
    }

    setData(nodes = [], edges = []) {
      const prevMap = this.nodeMap;
      const nextNodes = nodes.map((n, i) => {
        const old = prevMap.get(n.id);
        const angle = (i / Math.max(1, nodes.length)) * Math.PI * 2;
        return {
          ...n,
          x: old ? old.x : (typeof n.x === "number" ? n.x : Math.cos(angle) * 140),
          y: old ? old.y : (typeof n.y === "number" ? n.y : ((i % 5) - 2) * 38),
          z: old ? old.z : (typeof n.z === "number" ? n.z : Math.sin(angle) * 140),
          vx: old ? old.vx : 0,
          vy: old ? old.vy : 0,
          vz: old ? old.vz : 0,
        };
      });
      this.nodes = nextNodes;
      this.nodeMap = new Map(nextNodes.map((n) => [n.id, n]));
      this.edges = (edges || []).filter((e) => this.nodeMap.has(e.source) && this.nodeMap.has(e.target));
      if (this.selectedId && !this.nodeMap.has(this.selectedId)) {
        this.selectedId = null;
        this.onSelect(null);
      }
    }

    pulseNodes(nodeIds = [], kind = "recall") {
      const now = performance.now();
      const idSet = new Set(nodeIds);
      for (const nid of idSet) {
        const node = this.nodeMap.get(nid);
        if (!node) continue;
        this.pulses.push({ nodeId: nid, startedAt: now, duration: kind === "dream_birth" ? 2800 : 1800, kind });
        const meta = MemoryStarfield.categoryMeta(node.category);
        this.shockwaves.push({
          x: node.x, y: node.y, z: node.z,
          startedAt: now,
          duration: kind === "dream_birth" ? 2200 : 1300,
          rgb: kind === "dream_birth" ? "244,114,182" : meta.rgb,
        });
      }
      // Spawn traveling photons along connected edges
      for (const e of this.edges) {
        if (idSet.has(e.source) || idSet.has(e.target)) {
          const from = idSet.has(e.source) ? e.source : e.target;
          const to = from === e.source ? e.target : e.source;
          const n = this.nodeMap.get(from);
          const meta = MemoryStarfield.categoryMeta(n?.category);
          this.photons.push({
            s: from,
            t: to,
            progress: 0,
            speed: 0.012 + Math.random() * 0.014,
            rgb: kind === "dream_birth" ? "244,114,182" : meta.rgb,
          });
        }
      }
    }

    resetView() {
      this.yaw = 0.4;
      this.pitch = 0.22;
      this.targetZoom = 1.0;
    }

    _project(x, y, z) {
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
      const x1 = x * cy - z * sy;
      const z1 = x * sy + z * cy;
      const y2 = y * cp - z1 * sp;
      const z2 = y * sp + z1 * cp;
      const fov = 560 * this.zoom;
      const dist = 540 + z2;
      if (dist <= 30) return null;
      const scale = fov / dist;
      return {
        sx: this.width * 0.5 + x1 * scale,
        sy: this.height * 0.5 + y2 * scale,
        scale,
        depth: z2,
      };
    }

    _stepPhysics() {
      const nodes = this.nodes;
      const nCount = nodes.length;
      if (nCount < 2) return;
      // Gentle 3D repulsion + center gravity + edge spring
      for (let i = 0; i < nCount; i++) {
        const a = nodes[i];
        // Pull softly toward spherical shell radius (core inner, active mid, superseded outer rim)
        const r = Math.hypot(a.x, a.y, a.z) || 1;
        const isSup = a.status === "superseded";
        const targetR = isSup ? 235 : (a.core ? 95 : 165);
        const radialForce = (targetR - r) * 0.0007;
        a.vx += (a.x / r) * radialForce;
        a.vy += (a.y / r) * radialForce;
        a.vz += (a.z / r) * radialForce;

        for (let j = i + 1; j < nCount; j++) {
          const b = nodes[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const dz = a.z - b.z;
          const d2 = dx * dx + dy * dy + dz * dz + 120;
          if (d2 < 24000) {
            const f = 140 / d2;
            a.vx += dx * f * 0.08;
            a.vy += dy * f * 0.08;
            a.vz += dz * f * 0.08;
            b.vx -= dx * f * 0.08;
            b.vy -= dy * f * 0.08;
            b.vz -= dz * f * 0.08;
          }
        }
      }
      for (const e of this.edges) {
        const a = this.nodeMap.get(e.source);
        const b = this.nodeMap.get(e.target);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        const d = Math.hypot(dx, dy, dz) || 1;
        const ideal = 105;
        const f = (d - ideal) * 0.00045 * (e.weight || 0.5);
        a.vx += (dx / d) * f;
        a.vy += (dy / d) * f;
        a.vz += (dz / d) * f;
        b.vx -= (dx / d) * f;
        b.vy -= (dy / d) * f;
        b.vz -= (dz / d) * f;
      }
      for (const n of nodes) {
        n.vx *= 0.88;
        n.vy *= 0.88;
        n.vz *= 0.88;
        n.x += n.vx;
        n.y += n.vy;
        n.z += n.vz;
      }
    }

    _hitTest(mx, my) {
      let best = null;
      let bestDist = Infinity;
      for (let i = this.projected.length - 1; i >= 0; i--) {
        const p = this.projected[i];
        const d = Math.hypot(mx - p.sx, my - p.sy);
        const hitR = Math.max(15, p.radius * 2.2);
        if (d <= hitR && d < bestDist) {
          best = p;
          bestDist = d;
        }
      }
      return best;
    }

    _startLoop() {
      const tick = (now) => {
        if (!this.visible) return;
        this._render(now);
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    _render(now) {
      const ctx = this.ctx;
      const w = this.width || 600;
      const h = this.height || 400;

      // Smooth camera inertia & auto-orbit
      this.zoom += (this.targetZoom - this.zoom) * 0.14;
      if (!this.dragging) {
        const baseSpin = this.dreaming ? 0.0075 : (this.hoverId || this.selectedId ? 0.0005 : 0.0022);
        this.vyaw += (baseSpin - this.vyaw) * 0.04;
        this.vpitch *= 0.92;
        this.yaw += this.vyaw;
        this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch + this.vpitch));
      }

      this._stepPhysics();

      // Ambient random synapse photons (active stars only)
      if (this.edges.length && Math.random() < (this.dreaming ? 0.25 : 0.06)) {
        const e = this.edges[Math.floor(Math.random() * this.edges.length)];
        const rev = Math.random() < 0.5;
        const s = rev ? e.target : e.source;
        const t = rev ? e.source : e.target;
        const ns = this.nodeMap.get(s);
        const nt = this.nodeMap.get(t);
        if (ns?.status !== "superseded" && nt?.status !== "superseded") {
          const meta = MemoryStarfield.categoryMeta(ns?.category);
          this.photons.push({ s, t, progress: 0, speed: 0.008 + Math.random() * 0.01, rgb: meta.rgb });
        }
      }
      if (this.dreaming && Math.random() < 0.03) {
        this.shockwaves.push({
          x: 0, y: 0, z: 0,
          startedAt: now,
          duration: 2100,
          rgb: "192,132,252",
        });
      }

      // 1. Deep cosmos backdrop
      ctx.globalCompositeOperation = "source-over";
      const bg = ctx.createRadialGradient(w * 0.5, h * 0.48, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
      bg.addColorStop(0, this.dreaming ? "#161130" : "#10172b");
      bg.addColorStop(0.55, "#090d1a");
      bg.addColorStop(1, "#05070f");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // 2. Ambient 3D stardust
      for (const d of this.dust) {
        const pr = this._project(d.x, d.y, d.z);
        if (!pr) continue;
        const tw = 0.65 + 0.35 * Math.sin(now * 0.0018 + d.twinkle);
        ctx.fillStyle = `rgba(190, 215, 255, ${(d.alpha * tw).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(pr.sx, pr.sy, Math.max(0.5, d.size * pr.scale), 0, Math.PI * 2);
        ctx.fill();
      }

      // 3. Project visible nodes
      const projMap = new Map();
      const projList = [];
      for (const node of this.nodes) {
        const isSup = node.status === "superseded";
        if (isSup && !this.showSuperseded) continue;
        if (this.filterCat !== "all" && node.category !== this.filterCat) continue;
        const pr = this._project(node.x, node.y, node.z);
        if (!pr) continue;
        const effImp = typeof node.effectiveImportance === "number" ? node.effectiveImportance : Number(node.importance || 0.65);
        const decayF = node.core ? 1.0 : (typeof node.decayFactor === "number" ? Math.max(0.01, Math.min(1.0, node.decayFactor)) : 1.0);
        // Keep old stars gently visible (min 0.62 size scale, min 0.36 glow vitality) while hot/core stars shine bright
        const sizeScale = isSup ? 0.78 : (0.62 + 0.38 * Math.pow(decayF, 0.5));
        const baseR = (4.2 + effImp * 6.8 + (node.core ? 2.6 : 0)) * sizeScale;
        const radius = Math.max(2.8, baseR * pr.scale);
        const vitality = isSup ? 0.32 : (node.core ? 1.0 : (0.36 + 0.64 * Math.pow(decayF, 0.65)));
        const item = { node, ...pr, radius, isSup, effImp, decayF, vitality };
        projMap.set(node.id, item);
        projList.push(item);
      }
      projList.sort((a, b) => b.depth - a.depth);
      this.projected = projList;

      // Hover hit-test
      const hit = this.dragging ? null : this._hitTest(this.mouseX, this.mouseY);
      this.hoverId = hit ? hit.node.id : null;
      this.canvas.style.cursor = this.dragging ? "grabbing" : (this.hoverId ? "pointer" : "grab");

      const focusId = this.hoverId || this.selectedId;
      const neighborSet = new Set();
      if (focusId) {
        neighborSet.add(focusId);
        for (const e of this.edges) {
          if (e.source === focusId) neighborSet.add(e.target);
          else if (e.target === focusId) neighborSet.add(e.source);
        }
      }

      // 4. Additive nebula glow & synaptic edges
      ctx.save();
      ctx.globalCompositeOperation = "lighter";

      for (const e of this.edges) {
        const a = projMap.get(e.source);
        const b = projMap.get(e.target);
        if (!a || !b) continue;
        const anySup = a.isSup || b.isSup;
        const highlighted = focusId && (e.source === focusId || e.target === focusId);
        const dimmed = focusId && !highlighted;
        const alpha = highlighted
          ? (anySup ? 0.34 : 0.58)
          : dimmed
          ? 0.04
          : anySup
          ? 0.075
          : 0.16 * (e.weight || 0.6) + 0.06;
        const ma = a.isSup ? { rgb: "148,163,184" } : MemoryStarfield.categoryMeta(a.node.category);
        const mb = b.isSup ? { rgb: "148,163,184" } : MemoryStarfield.categoryMeta(b.node.category);
        const grad = ctx.createLinearGradient(a.sx, a.sy, b.sx, b.sy);
        grad.addColorStop(0, `rgba(${ma.rgb},${alpha.toFixed(3)})`);
        grad.addColorStop(1, `rgba(${mb.rgb},${alpha.toFixed(3)})`);
        ctx.strokeStyle = grad;
        ctx.lineWidth = highlighted ? 1.8 : (anySup ? 0.75 : 0.9);
        ctx.setLineDash(anySup ? [4, 4] : []);
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Traveling photons
      this.photons = this.photons.filter((ph) => {
        ph.progress += ph.speed;
        if (ph.progress >= 1) return false;
        const a = projMap.get(ph.s);
        const b = projMap.get(ph.t);
        if (!a || !b) return false;
        const px = a.sx + (b.sx - a.sx) * ph.progress;
        const py = a.sy + (b.sy - a.sy) * ph.progress;
        const r = 4.2 * ((a.scale + b.scale) * 0.5);
        const g = ctx.createRadialGradient(px, py, 0, px, py, Math.max(2, r * 2.4));
        g.addColorStop(0, "rgba(255,255,255,0.95)");
        g.addColorStop(0.4, `rgba(${ph.rgb},0.75)`);
        g.addColorStop(1, `rgba(${ph.rgb},0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, Math.max(2, r * 2.4), 0, Math.PI * 2);
        ctx.fill();
        return true;
      });

      // Shockwaves (dream scan rings & supernova blooms)
      this.shockwaves = this.shockwaves.filter((sw) => {
        const t = (now - sw.startedAt) / sw.duration;
        if (t >= 1) return false;
        const pr = this._project(sw.x, sw.y, sw.z);
        if (!pr) return true;
        const r = (18 + t * (sw.x === 0 && sw.y === 0 ? 290 : 90)) * pr.scale;
        ctx.strokeStyle = `rgba(${sw.rgb}, ${((1 - t) * 0.55).toFixed(3)})`;
        ctx.lineWidth = Math.max(1, (1 - t) * 2.6);
        ctx.beginPath();
        ctx.arc(pr.sx, pr.sy, r, 0, Math.PI * 2);
        ctx.stroke();
        return true;
      });

      // Active pulse intensity per node
      const pulseBoost = new Map();
      this.pulses = this.pulses.filter((pu) => {
        const t = (now - pu.startedAt) / pu.duration;
        if (t >= 1) return false;
        const boost = Math.sin(t * Math.PI) * (pu.kind === "dream_birth" ? 1.5 : 0.9);
        pulseBoost.set(pu.nodeId, Math.max(pulseBoost.get(pu.nodeId) || 0, boost));
        return true;
      });

      // 5. Render glowing star nodes (back-to-front)
      for (const item of projList) {
        const { node, sx, sy, radius, isSup, vitality = 1.0 } = item;
        const meta = isSup ? { rgb: "148,163,184" } : MemoryStarfield.categoryMeta(node.category);
        const isFocus = node.id === focusId;
        const isNeighbor = neighborSet.has(node.id);
        const dimmed = (focusId && !isNeighbor) || isSup;
        const boost = pulseBoost.get(node.id) || 0;
        const hasMissing = !isSup && Array.isArray(node.missingRefs) && node.missingRefs.length > 0;
        const glowMul = isFocus ? 1.0 : vitality;
        const haloR = radius * (isFocus ? 4.4 : (isSup ? 2.3 : (2.4 + 1.0 * vitality)) + boost * 1.4);

        // Outer nebula glow (vitality-linked: active/hot stars glow bright, older stars softly dim)
        const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
        g.addColorStop(0, `rgba(255,255,255,${(isSup ? (isFocus ? 0.65 : 0.32) : (dimmed ? 0.35 : 0.95 * glowMul)).toFixed(3)})`);
        g.addColorStop(0.26, `rgba(${meta.rgb},${(isSup ? (isFocus ? 0.55 : 0.28) : (dimmed ? 0.22 : 0.8 * glowMul)).toFixed(3)})`);
        g.addColorStop(0.65, `rgba(${meta.rgb},${(isSup ? 0.06 : (dimmed ? 0.04 : 0.22 * glowMul)).toFixed(3)})`);
        g.addColorStop(1, `rgba(${meta.rgb},0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
        ctx.fill();

        // Superseded dashed fossil ring, missing-ref amber ring, or core/focus ring
        if (isSup) {
          ctx.save();
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = isFocus ? "rgba(226,232,240,0.85)" : "rgba(148,163,184,0.45)";
          ctx.lineWidth = isFocus ? 1.4 : 1.0;
          ctx.beginPath();
          ctx.arc(sx, sy, radius * 1.75, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        } else if (hasMissing) {
          ctx.strokeStyle = isFocus ? "rgba(254,240,138,0.95)" : "rgba(251,191,36,0.8)";
          ctx.lineWidth = isFocus ? 1.8 : 1.35;
          ctx.beginPath();
          ctx.arc(sx, sy, radius * 1.85, 0, Math.PI * 2);
          ctx.stroke();
        } else if (node.core || isFocus) {
          ctx.strokeStyle = isFocus ? "rgba(255,255,255,0.85)" : `rgba(${meta.rgb},0.65)`;
          ctx.lineWidth = isFocus ? 1.6 : 1.1;
          ctx.beginPath();
          ctx.arc(sx, sy, radius * 1.65, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.restore();

      // 6. Crisp labels overlay with 2D screen-space overlap avoidance
      ctx.font = '11.5px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = "center";
      const labelCandidates = projList
        .map((item) => {
          const { node, scale, isSup } = item;
          const isFocus = node.id === focusId;
          const isNeighbor = neighborSet.has(node.id);
          const hasMissing = !isSup && Array.isArray(node.missingRefs) && node.missingRefs.length > 0;
          const showLabel = isSup
            ? (isFocus || isNeighbor || scale > 1.12)
            : (isFocus || isNeighbor || node.core || hasMissing || scale > 1.02 || projList.length <= 18);
          if (!showLabel) return null;
          const priority = (isFocus ? 1000 : 0) + (isNeighbor ? 400 : 0) + (node.core ? 160 : 0) + (hasMissing ? 120 : 0) + (isSup ? -80 : 0) + (item.effImp || 0.5) * 60 + scale * 40;
          return { item, isFocus, isNeighbor, hasMissing, priority };
        })
        .filter(Boolean)
        .sort((a, b) => b.priority - a.priority);

      const placedBoxes = [];
      const padX = 6;
      const boxH = 17;
      const overlapsAny = (x1, y1, x2, y2) =>
        placedBoxes.some((b) => !(x2 < b.x1 || x1 > b.x2 || y2 < b.y1 || y1 > b.y2));

      for (const cand of labelCandidates) {
        const { item, isFocus, isNeighbor, hasMissing } = cand;
        const { node, sx, sy, radius, scale, isSup } = item;
        const prefix = isSup ? "🌫 " : hasMissing ? "⚠ " : (node.core ? "★ " : "");
        const txt = prefix + (node.label || node.id);
        const tw = Math.min(200, ctx.measureText(txt).width);
        const offsets = [
          [0, radius + 14],
          [0, -(radius + 8)],
          [0, radius + 30],
          [0, -(radius + 24)],
        ];
        let chosen = null;
        for (const [ox, oy] of offsets) {
          const lx = sx + ox;
          const ly = sy + oy;
          const x1 = lx - tw * 0.5 - padX;
          const x2 = lx + tw * 0.5 + padX;
          const y1 = ly - boxH + 3;
          const y2 = ly + 3;
          if (!overlapsAny(x1, y1, x2, y2)) {
            chosen = { lx, ly, x1, y1, x2, y2 };
            break;
          }
        }
        if (!chosen && isFocus) {
          const lx = sx;
          const ly = sy + radius + 14;
          chosen = { lx, ly, x1: lx - tw * 0.5 - padX, y1: ly - boxH + 3, x2: lx + tw * 0.5 + padX, y2: ly + 3 };
        }
        if (!chosen) continue;
        placedBoxes.push(chosen);

        const alpha = isFocus
          ? 0.98
          : isSup
          ? 0.48
          : (focusId && !isNeighbor ? 0.2 : Math.min(0.92, Math.max(0.42, scale * 0.78)));
        // Subtle dark halo behind text for crisp readability over edges
        ctx.fillStyle = `rgba(9, 13, 22, ${(alpha * 0.65).toFixed(2)})`;
        ctx.fillRect(chosen.x1 + 2, chosen.y1 + 1, (chosen.x2 - chosen.x1) - 4, boxH - 2);
        ctx.fillStyle = isSup
          ? `rgba(165, 180, 200, ${alpha.toFixed(2)})`
          : hasMissing
          ? `rgba(253, 224, 71, ${Math.max(alpha, 0.78).toFixed(2)})`
          : `rgba(229, 236, 250, ${alpha.toFixed(2)})`;
        ctx.fillText(txt, chosen.lx, chosen.ly);
      }

      // Empty state message
      if (projList.length === 0) {
        ctx.fillStyle = "rgba(154, 168, 194, 0.85)";
        ctx.font = '14px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = "center";
        ctx.fillText("🌌 記憶星海還是空的 — 點上方「🌙 立刻做夢」從最近對話煉出第一片星雲！", w * 0.5, h * 0.5);
      }
    }
  }

  window.MemoryStarfield = MemoryStarfield;
})();
