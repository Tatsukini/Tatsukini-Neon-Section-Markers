// Tatsukini-Neon-Section-Markers — 歌曲段落标记（intro / verse / chorus / drop / outro …）
// NEON//SCOPE 插件 · apiVersion 3 · 使用 context.audio.analyze() / context.timeline / context.storage / hooks
const FONT = '"Cascadia Code", "Consolas", monospace';
const SANS = '"Bahnschrift", "Segoe UI Variable", "Microsoft YaHei UI", sans-serif';

const LABELS = {
  intro: ['前奏', 'INTRO', '#4E8CFF'],
  verse: ['主歌', 'VERSE', '#2FD4E8'],
  prechorus: ['预副歌', 'PRE-CHORUS', '#FFB454'],
  chorus: ['副歌', 'CHORUS', '#FF4F8B'],
  build: ['铺垫', 'BUILD', '#A67CFF'],
  drop: ['高潮', 'DROP', '#FF3D5E'],
  breakdown: ['间奏/低潮', 'BREAKDOWN', '#7F8A9C'],
  bridge: ['桥段', 'BRIDGE', '#3DD9A0'],
  outro: ['尾奏', 'OUTRO', '#8F7CFF'],
};
const LABEL_KEYS = Object.keys(LABELS);
const round2 = (v) => Math.round(v * 100) / 100;
const fmt = (sec) => {
  const t = Math.max(0, Number(sec) || 0);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
};

let activeContext = null;

export async function deactivate() {
  try { activeContext?.timeline?.removeGenerated?.(); } catch { /* ignore */ }
  activeContext = null;
}

export async function activate(context) {
  activeContext = context;
  const { audio, settings, hooks, toast, theme, draw, project, storage, timeline } = context;
  const { clamp, rgba } = draw;

  settings.define([
    { key: 'showStageRail', label: '舞台顶部段落轨道', type: 'toggle', default: true },
    { key: 'showBadge', label: '当前段落徽标', type: 'toggle', default: true },
    { key: 'autoDetect', label: '无标记时自动分段', type: 'toggle', default: true },
  ]);

  let analysis = null;
  let analyzing = false;
  let sections = [];
  let loadedKey = '';
  let autoTriedKey = '';
  let panelRefresh = null;

  const readCfg = () => ({
    showStageRail: settings.get('showStageRail', true) !== false,
    showBadge: settings.get('showBadge', true) !== false,
    autoDetect: settings.get('autoDetect', true) !== false,
  });

  function info() {
    try { return project.info?.() || {}; } catch { return {}; }
  }
  function duration() { return Number(audio.duration) || 0; }
  function currentKey() {
    const d = Math.round(duration() * 10) / 10;
    const title = String(info().title || info().artist || '').slice(0, 48);
    return `sections:${d}:${title}`;
  }
  function labelOf(key) { return LABELS[key] ? key : 'verse'; }

  function cleanSections(raw, dur) {
    if (!(dur > 0)) return [];
    const arr = (Array.isArray(raw) ? raw : [])
      .map((x) => ({ start: Number(x?.start) || 0, end: Number(x?.end) || 0, label: labelOf(x?.label) }))
      .filter((x) => x.end - x.start >= 0.5)
      .sort((a, b) => a.start - b.start)
      .slice(0, 32);
    if (!arr.length) return [];
    const out = [];
    for (const x of arr) {
      let s = clamp(x.start, 0, dur - 0.5);
      let e = clamp(x.end, s + 0.5, dur);
      if (out.length) s = clamp(s, out[out.length - 1].start + 0.5, dur - 0.5);
      e = Math.max(e, s + 0.5);
      if (e > dur) e = dur;
      if (e - s < 0.5) continue;
      out.push({ start: round2(s), end: round2(e), label: x.label });
    }
    if (!out.length) return [];
    out[0].start = 0;
    for (let i = 0; i < out.length; i += 1) {
      out[i].end = i < out.length - 1 ? out[i + 1].start : round2(dur);
    }
    return out.filter((s) => s.end - s.start >= 0.3);
  }

  // 自动分段：按 4/4 小节（或 4s 格）计算能量，比较前后 3 格均值找结构变化点；
  // 再按段落平均能量 / 首个 Drop 给 intro / verse / pre-chorus / chorus / drop / breakdown / outro 贴标签。
  function autoDetectSections(a) {
    const dur = Number(a?.duration) || 0;
    if (!(dur > 2)) return [];
    const fps = Number(a.fps) || 46.875;
    const energy = a.energy || [];
    const prefix = new Float64Array(energy.length + 1);
    for (let i = 0; i < energy.length; i += 1) prefix[i + 1] = prefix[i] + energy[i];
    const avg = (t0, t1) => {
      const i0 = clamp(Math.floor(t0 * fps), 0, Math.max(0, energy.length - 1));
      const i1 = clamp(Math.ceil(t1 * fps), i0 + 1, energy.length);
      if (!(i1 > i0)) return 0;
      return (prefix[i1] - prefix[i0]) / (i1 - i0);
    };
    const drops = (a.drops || []).slice().sort((x, y) => x.time - y.time);
    // 1) 以分析出的 Drop 为段落边界：强 Drop 间隔 >=9s，普通 >=16s；末尾 12s 内强 Drop 保留作 outro 前界
    const pick = [];
    for (const d of drops) {
      if (d.strength < 0.77) continue;
      const last = pick[pick.length - 1];
      const need = d.strength >= 0.88 ? 9 : 16;
      if (last && d.time - last.time < need) continue;
      if (d.time < 8 || dur - d.time < 2) continue;
      pick.push(d);
    }
    const lastPick = pick[pick.length - 1];
    if (dur - (lastPick?.time || 0) > 12) {
      const endDrop = drops.filter((d) => d.time > dur - 12 && d.strength >= 0.8).sort((x, y) => y.strength - x.strength)[0];
      if (endDrop && (!lastPick || endDrop.time - lastPick.time >= 4)) pick.push(endDrop);
    }
    const points = [0, ...pick.map((d) => d.time), dur].sort((x, y) => x - y);
    // 2) 长段（>60s）再等分，避免 1–2 分钟的单一章节
    let expanded = [points[0]];
    for (let i = 0; i < points.length - 1; i += 1) {
      const s0 = points[i], e0 = points[i + 1];
      const parts = Math.max(1, Math.ceil((e0 - s0) / 45));
      for (let k = 1; k <= parts; k += 1) expanded.push(s0 + ((e0 - s0) * k) / parts);
    }
    if (expanded.length < 3 && pick.length === 0) {
      const n = dur >= 60 ? 4 : dur >= 24 ? 3 : 2;
      expanded = [];
      for (let i = 0; i <= n; i += 1) expanded.push((dur * i) / n);
    }
    const startDropAt = (t) => pick.find((d) => Math.abs(d.time - t) < 1.3) || null;
    const labelFor = (s0, e0, isFirst, isLast) => {
      const mean = avg(s0, e0);
      if (isFirst) return mean < 0.55 ? 'intro' : 'verse';
      if (isLast) return 'outro';
      const drop = startDropAt(s0);
      if (drop) return drop.strength >= 0.82 ? 'drop' : 'chorus';
      if (mean >= 0.62) return 'prechorus';
      if (mean <= 0.42) return 'breakdown';
      return 'verse';
    };
    const secs = [];
    for (let i = 0; i < expanded.length - 1; i += 1) {
      const s0 = expanded[i], e0 = expanded[i + 1];
      if (e0 - s0 < 0.8) continue;
      secs.push({ start: s0, end: e0, label: labelFor(s0, e0, i === 0, i === expanded.length - 2) });
    }
    // 3) 在 drop 前较长的 build-up 处再切一刀，标为 build
    const out = [];
    for (const sec of secs) {
      const boundary = sec.end;
      const bu = (a.buildUps || [])
        .filter((b) => Math.abs(b.end - boundary) <= 0.8 && b.end - b.start >= 2.2)
        .sort((x, y) => Math.abs(x.end - boundary) - Math.abs(y.end - boundary))[0];
      if (bu && bu.start > sec.start + 1.6 && boundary - bu.start >= 2.2 && boundary < dur - 0.5) {
        out.push({ start: sec.start, end: bu.start, label: sec.label });
        out.push({ start: bu.start, end: boundary, label: 'build' });
      } else {
        out.push(sec);
      }
    }
    // 最多 14 段：合并最短的中间段到前一段
    const final = out;
    while (final.length > 14) {
      let idx = 1;
      let bestLen = Infinity;
      for (let i = 1; i < final.length - 1; i += 1) {
        const len = final[i].end - final[i].start;
        if (len < bestLen) { bestLen = len; idx = i; }
      }
      final[idx - 1].end = final[idx].end;
      final.splice(idx, 1);
    }
    return cleanSections(final, dur);
  }

  async function ensureAnalysis(force = false) {
    if (analyzing) return analysis;
    if (!audio.hasAudio) { if (force) toast('请先加载音频', 'error'); return null; }
    analyzing = true;
    try {
      const result = await audio.analyze({ force });
      if (result) analysis = result;
      return analysis;
    } catch (err) {
      if (force) toast(`分析失败：${err?.message || err}`, 'error');
      return null;
    } finally {
      analyzing = false;
    }
  }

  function loadForCurrent() {
    const key = currentKey();
    if (key === loadedKey) return;
    loadedKey = key;
    autoTriedKey = '';
    const dur = duration();
    let stored = null;
    try { stored = storage.get(key, null); } catch { stored = null; }
    sections = Array.isArray(stored) ? cleanSections(stored, dur) : [];
  }

  function ensureSections() {
    loadForCurrent();
    if (sections.length) return;
    if (!(audio.hasAudio) || !readCfg().autoDetect || !analysis) return;
    if (autoTriedKey === loadedKey) return;
    if (Math.abs((Number(analysis.duration) || 0) - duration()) > 0.05) return;
    autoTriedKey = loadedKey;
    const auto = autoDetectSections(analysis);
    if (auto.length) {
      sections = auto;
      persist();
    }
  }

  function persist() {
    try { storage.set(loadedKey || currentKey(), sections); } catch { /* storage optional */ }
  }

  function persistAutoFlag() {
    try { storage.set('autoTried:' + (loadedKey || currentKey()), autoTriedKey || loadedKey); } catch { /* ignore */ }
  }

  const labelName = (key) => (LABELS[key] || LABELS.verse)[0];
  const labelCode = (key) => (LABELS[key] || LABELS.verse)[1];
  const labelColor = (key) => (LABELS[key] || LABELS.verse)[2];

  function sectionIndexAt(t) {
    for (let i = 0; i < sections.length; i += 1) {
      if (t >= sections[i].start && t < sections[i].end) return i;
    }
    return Math.max(0, sections.length - 1);
  }

  // ── 舞台叠加：顶部段落轨道 + 当前段落徽标 ───────────────────────────────
  function drawStageOverlay(ctx, w, h, frame) {
    const cfg = readCfg();
    if (!sections.length || (!cfg.showStageRail && !cfg.showBadge)) return;
    const dur = duration();
    if (!(dur > 0)) return;
    const t = Number(frame.time) || 0;
    const cur = sections[sectionIndexAt(t)];
    ctx.save();
    if (cfg.showStageRail) {
      const railH = 7;
      for (const sec of sections) {
        const x0 = (sec.start / dur) * w;
        const x1 = (sec.end / dur) * w;
        const color = labelColor(sec.label);
        if (sec === cur) {
          ctx.fillStyle = rgba(color, 0.58);
          ctx.fillRect(x0, 0, Math.max(1, x1 - x0), railH);
        } else {
          ctx.fillStyle = rgba(color, 0.34);
          ctx.fillRect(x0, 0, Math.max(1, x1 - x0), railH);
        }
        ctx.fillStyle = rgba(color, sec === cur ? 0.95 : 0.65);
        ctx.fillRect(x0, railH, Math.max(1, x1 - x0), sec === cur ? 2 : 1);
        if (x1 - x0 > 94) {
          ctx.font = `600 8px ${FONT}`;
          ctx.fillStyle = 'rgba(4,2,8,.82)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(labelCode(sec.label), x0 + 6, railH / 2 + 0.5);
        }
      }
      ctx.fillStyle = 'rgba(255,255,255,.92)';
      ctx.fillRect((t / dur) * w - 1, 0, 2, railH + 2);
    }
    if (cfg.showBadge && cur) {
      const color = labelColor(cur.label);
      const text = `${labelName(cur.label)}  ${labelCode(cur.label)}  ${fmt(cur.start)}–${fmt(cur.end)}`;
      ctx.font = `600 12px ${SANS}`;
      const tw = ctx.measureText(text).width;
      const x = 22, y = 22;
      ctx.fillStyle = 'rgba(5,3,9,.68)';
      ctx.fillRect(x - 10, y - 6, tw + 20, 34);
      ctx.strokeStyle = rgba(color, 0.75);
      ctx.lineWidth = 1;
      ctx.strokeRect(x - 9.5, y - 5.5, tw + 19, 33);
      ctx.fillStyle = '#fff8fb';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x, y + 7);
      const prog = clamp((t - cur.start) / Math.max(0.01, cur.end - cur.start), 0, 1);
      ctx.fillStyle = rgba(color, 0.3);
      ctx.fillRect(x - 10, y + 20, tw + 20, 3);
      ctx.fillStyle = color;
      ctx.fillRect(x - 10, y + 20, (tw + 20) * prog, 3);
    }
    ctx.restore();
  }

  hooks.on('renderer:frame:after', ({ ctx, w, h, frame }) => drawStageOverlay(ctx, w, h, frame));

  hooks.on('renderer:frame:before', () => {
    const cached = audio.getAnalysis?.();
    if (cached && cached !== analysis) analysis = cached;
    loadForCurrent();
    if (!sections.length) ensureSections();
  });

  context.on('transport', (snap) => {
    if (snap?.playing && audio.hasAudio && !analysis) ensureAnalysis().catch(() => {});
    else if (snap?.playing) { loadForCurrent(); ensureSections(); }
  });
  context.on('analysis', () => {
    const cached = audio.getAnalysis?.();
    if (cached) analysis = cached;
    loadForCurrent();
    ensureSections();
    panelRefresh?.();
  });

  // ── 段落时间轴模块 ───────────────────────────────────────────────────────
  context.registerModule({
    id: 'section-timeline',
    name: '段落时间轴',
    code: 'SECTION MAP',
    glyph: '▬',
    about: '把整首歌的段落色块画在舞台上：当前段落高亮、播放头推进；可与顶部段落轨道 / 徽标配合或单独使用。',
    w: 1040,
    h: 150,
    category: 'STRUCTURE',
    options: [
      { key: 'showLabels', label: '显示段落名称', type: 'toggle', default: true },
      { key: 'showTimes', label: '显示起止时间', type: 'toggle', default: true },
    ],
    draw(ctx, mod, body, frame) {
      const accent = body.accent || theme?.accent || '#ff4f8b';
      const x = body.x + 10, y = body.y + 10, w = body.w - 20, h = body.h - 20;
      ctx.save();
      if (!sections.length) {
        ctx.fillStyle = 'rgba(255,255,255,.34)';
        ctx.font = `11px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('播放音频后自动分段，或在 设置 → 插件 → 段落标记 里编辑', body.x + body.w / 2, body.y + body.h / 2);
        ctx.restore();
        return;
      }
      const dur = duration();
      const t = Number(frame.time) || 0;
      const curIdx = sectionIndexAt(t);
      const showLabels = mod.options?.showLabels !== false;
      const showTimes = mod.options?.showTimes !== false;
      const barH = h - 22;
      for (let i = 0; i < sections.length; i += 1) {
        const sec = sections[i];
        const x0 = x + (sec.start / dur) * w;
        const x1 = x + (sec.end / dur) * w;
        const bw = Math.max(1, x1 - x0);
        const color = labelColor(sec.label);
        ctx.fillStyle = rgba(color, i === curIdx ? 0.34 : 0.16);
        ctx.fillRect(x0 + 1, y + 12, Math.max(1, bw - 2), barH);
        ctx.fillStyle = color;
        ctx.fillRect(x0 + 1, y + 12, Math.max(1, bw - 2), 3);
        ctx.strokeStyle = rgba(color, i === curIdx ? 0.95 : 0.5);
        ctx.lineWidth = i === curIdx ? 1.6 : 1;
        ctx.strokeRect(x0 + 1.5, y + 13.5, Math.max(1, bw - 3), barH - 3);
        if (showLabels && bw > 44) {
          ctx.fillStyle = rgba(color, 0.95);
          ctx.font = `600 10px ${FONT}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillText(labelCode(sec.label), x0 + 7, y + 28);
          ctx.fillStyle = 'rgba(255,255,255,.42)';
          ctx.font = `8px ${FONT}`;
          ctx.fillText(labelName(sec.label), x0 + 7, y + 43);
        }
        if (showTimes && bw > 86) {
          ctx.fillStyle = 'rgba(255,255,255,.32)';
          ctx.font = `8px ${FONT}`;
          ctx.textAlign = 'right';
          ctx.fillText(`${fmt(sec.start)}–${fmt(sec.end)}`, x1 - 7, y + 28);
        }
      }
      const px = x + clamp(t / dur, 0, 1) * w;
      ctx.strokeStyle = 'rgba(255,255,255,.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, y + 8);
      ctx.lineTo(px, y + 12 + barH);
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.moveTo(px - 4, y + 8);
      ctx.lineTo(px + 4, y + 8);
      ctx.lineTo(px, y + 14);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    },
  });

  // ── 设置 → 插件 面板 ─────────────────────────────────────────────────────
  function panelHtml() {
    return `
      <div style="display:flex;flex-wrap:wrap;gap:7px;align-items:center;margin-bottom:9px">
        <button class="mini-action" type="button" data-sec-act="auto">自动分段</button>
        <button class="mini-action" type="button" data-sec-act="split">在播放头处分段</button>
        <button class="mini-action" type="button" data-sec-act="animate">按段落生成动画</button>
        <button class="mini-action" type="button" data-sec-act="clear-cues">清除生成的动作</button>
        <button class="mini-action" type="button" data-sec-act="clear">清空标记</button>
        <span data-sec="status" style="font:600 11px ${FONT};color:var(--accent,#ff4f8b);margin-left:4px"></span>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin-bottom:9px;font:10px ${SANS};color:var(--muted,#a68d9a)">
        <label style="display:flex;align-items:center;gap:5px"><input type="checkbox" data-sec-opt="showStageRail" /> 舞台顶部段落轨道</label>
        <label style="display:flex;align-items:center;gap:5px"><input type="checkbox" data-sec-opt="showBadge" /> 当前段落徽标</label>
        <label style="display:flex;align-items:center;gap:5px"><input type="checkbox" data-sec-opt="autoDetect" /> 无标记时自动分段</label>
      </div>
      <div data-sec="list" style="display:flex;flex-direction:column;gap:5px;margin-bottom:7px"></div>
      <p style="margin:0;font:10px/1.7 ${SANS};color:var(--dim,#7f6875)">自动分段按 4/4 小节能量变化给出初稿（intro / verse / pre-chorus / chorus / drop / breakdown / outro），可改标签、改起点、在播放头处分段或删除。标记按「音频时长 + 曲名」单独保存在本机插件存储里（不写入 .NEON 工程）；「按段落生成动画」会在每个段落开头写入 glow / chroma-shake 动作（带插件标记，可清除；停用 / 卸载插件也会自动清理）。</p>`;
  }

  context.registerSettingsPanel({
    id: 'section-markers-controls',
    label: '段落标记',
    mount(envelope) {
      const { container } = envelope;
      container.innerHTML = panelHtml();
      const q = (sel) => container.querySelector(sel);
      const status = q('[data-sec="status"]');
      const list = q('[data-sec="list"]');

      const render = () => {
        const cfg = readCfg();
        for (const key of ['showStageRail', 'showBadge', 'autoDetect']) {
          const el = q(`[data-sec-opt="${key}"]`);
          if (el) el.checked = cfg[key];
        }
        if (status) {
          status.textContent = sections.length ? `${sections.length} 个段落 · ${fmt(sections[0].start)}–${fmt(sections[sections.length - 1].end)}` : '还没有段落标记';
        }
        if (!list) return;
        if (!sections.length) {
          list.innerHTML = '<div style="font:10px/1.8 ' + FONT + ';color:var(--dim,#7f6875)">还没有段落：点「自动分段」，或播放音频后自动生成；也可以在播放头处手动分段。</div>';
          return;
        }
        list.innerHTML = sections.map((sec, i) => {
          const color = labelColor(sec.label);
          const options = LABEL_KEYS.map((key) => `<option value="${key}" ${key === sec.label ? 'selected' : ''}>${labelName(key)} / ${labelCode(key)}</option>`).join('');
          return `<div data-sec-row="${i}" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 6px;border:1px solid rgba(255,255,255,.08);border-left:3px solid ${color};border-radius:5px;background:rgba(255,255,255,.025)">
            <span style="font:9px ${FONT};color:${color};min-width:22px">${String(i + 1).padStart(2, '0')}</span>
            <select data-sec-label="${i}" style="height:23px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);border-radius:4px;color:var(--text,#fff);font:10px ${SANS}">${options}</select>
            <input data-sec-start="${i}" type="number" step="0.1" min="0" value="${sec.start.toFixed(2)}" ${i === 0 ? 'disabled' : ''} style="width:70px;height:23px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);border-radius:4px;color:var(--text,#fff);padding:0 4px;font:10px ${FONT}" />
            <span style="font:9px ${FONT};color:var(--dim,#7f6875)">→ ${fmt(sec.end)}</span>
            <button class="mini-action" type="button" data-sec-now="${i}" title="把这一段的起点设为播放头时间">→播放头</button>
            <button class="mini-action" type="button" data-sec-go="${i}" title="跳到这一段">跳转</button>
            <button class="mini-action" type="button" data-sec-del="${i}" title="删除这段（合并到相邻段）">删除</button>
          </div>`;
        }).join('');
      };
      panelRefresh = render;

      function applySections(next) {
        sections = cleanSections(next, duration());
        persist();
        render();
      }

      container.addEventListener('click', async (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        const act = btn.dataset.secAct;
        if (act === 'auto') {
          const a = analysis || await ensureAnalysis(true);
          if (!a) return;
          sections = autoDetectSections(a);
          persist();
          render();
          toast(sections.length ? `已自动分为 ${sections.length} 段（可手动改标签/起点）` : '未能自动分段', sections.length ? 'success' : 'info');
          return;
        }
        if (act === 'split') {
          const t = Number(audio.time) || 0;
          const dur = duration();
          if (t < 1.2 || t > dur - 1.2) { toast('播放头太靠近开头或结尾，无法分段', 'info'); return; }
          const idx = sections.findIndex((s) => t > s.start + 1 && t < s.end - 1);
          if (idx < 0) { toast('当前时间不在可分割的段落内', 'info'); return; }
          const old = sections[idx];
          const nextLabel = old.label === 'intro' ? 'verse' : (old.label === 'verse' ? 'prechorus' : old.label);
          const next = sections.slice();
          next.splice(idx + 1, 0, { start: t, end: old.end, label: nextLabel });
          next[idx].end = t;
          applySections(next);
          toast(`已在 ${fmt(t)} 分段`, 'success');
          return;
        }
        if (act === 'animate') {
          if (!sections.length) { toast('还没有段落标记', 'info'); return; }
          const plan = sections.slice(1).map((sec) => {
            const strong = sec.label === 'chorus' || sec.label === 'drop' || sec.label === 'build';
            return strong
              ? { time: sec.start, duration: 0.95, effect: 'chroma-shake', amount: 56, jitter: 46, tear: 22, noise: 15, scan: 30, border: 20 }
              : { time: sec.start, duration: 0.75, effect: 'glow', amount: 34 };
          });
          timeline.removeGenerated();
          const created = plan.length ? timeline.addEffects(plan) : [];
          toast(created.length ? `已按段落生成 ${created.length} 个动画动作` : '没有可生成动作的段落边界', created.length ? 'success' : 'info');
          render();
          return;
        }
        if (act === 'clear-cues') {
          const n = timeline.removeGenerated();
          toast(n ? `已清除 ${n} 个本插件生成的动画` : '没有本插件生成的动画', n ? 'success' : 'info');
          render();
          return;
        }
        if (act === 'clear') {
          sections = [];
          persist();
          render();
          toast('已清空段落标记', 'info');
          return;
        }
        if (btn.dataset.secDel !== undefined) {
          const i = Number(btn.dataset.secDel);
          if (!Number.isInteger(i) || i < 0 || i >= sections.length) return;
          const next = sections.map((s) => ({ ...s }));
          if (next.length <= 1) { sections = []; }
          else if (i === 0) { next[1].start = 0; next.splice(0, 1); applySections(next); return; }
          else { next[i - 1].end = next[i].end; next.splice(i, 1); applySections(next); return; }
          persist(); render();
          return;
        }
        if (btn.dataset.secGo !== undefined) {
          const i = Number(btn.dataset.secGo);
          const sec = sections[i];
          if (sec) context.ui.seek(sec.start);
          return;
        }
        if (btn.dataset.secNow !== undefined) {
          const i = Number(btn.dataset.secNow);
          if (i <= 0 || i >= sections.length) { toast('第一段从 00:00 开始，不能移动', 'info'); return; }
          const t = Number(audio.time) || 0;
          const next = sections.map((s) => ({ ...s }));
          const minT = next[i - 1].start + 1;
          const maxT = next[i].end - 1;
          const realT = clamp(t, minT, maxT);
          next[i - 1].end = realT;
          next[i].start = realT;
          applySections(next);
          toast(`第 ${i + 1} 段起点 → ${fmt(realT)}`, 'success');
        }
      });

      container.addEventListener('change', (e) => {
        const el = e.target;
        if (el.dataset.secLabel !== undefined) {
          const i = Number(el.dataset.secLabel);
          if (sections[i]) { sections[i].label = labelOf(el.value); persist(); render(); }
          return;
        }
        if (el.dataset.secStart !== undefined) {
          const i = Number(el.dataset.secStart);
          if (i <= 0 || !sections[i]) { render(); return; }
          const t = Number(el.value);
          const next = sections.map((s) => ({ ...s }));
          const minT = next[i - 1].start + 1;
          const maxT = next[i].end - 1;
          if (!Number.isFinite(t)) { render(); return; }
          const realT = clamp(t, minT, maxT);
          next[i - 1].end = realT;
          next[i].start = realT;
          applySections(next);
          return;
        }
        if (el.dataset.secOpt) {
          settings.set(el.dataset.secOpt, el.checked);
          if (el.dataset.secOpt === 'autoDetect' && el.checked) ensureSections();
          render();
        }
      });

      render();
    },
  });

  analysis = audio.getAnalysis?.() || null;
  loadForCurrent();
  ensureSections();
  return undefined;
}
