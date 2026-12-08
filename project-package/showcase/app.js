(() => {
  'use strict';

  const DATA = window.XIAOBAI_CASE;
  if (!DATA) return;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  requestAnimationFrame(() => {
    document.documentElement.classList.add('hero-settled');
  });

  // ------------------------------------------------------------------
  // Pointer Spotlight sheen (--mx, --my) on fine pointer devices
  // ------------------------------------------------------------------
  if (!reducedMotion && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
    $$('.spotlight-surface').forEach(el => {
      el.addEventListener('pointermove', e => {
        const rect = el.getBoundingClientRect();
        el.style.setProperty('--mx', `${e.clientX - rect.left}px`);
        el.style.setProperty('--my', `${e.clientY - rect.top}px`);
      }, { passive: true });
    });
  }

  // Deterministic 64-hex digest helper
  function digest64(input) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    let h3 = 0x9e3779b9;
    let h4 = 0x7f4a7c15;
    const text = String(input);
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 + c + i, 0x85ebca6b) >>> 0;
      h3 = Math.imul(h3 ^ (c << (i % 7)), 0xc2b2ae35) >>> 0;
      h4 = Math.imul(h4 + (c * 31), 0x27d4eb2f) >>> 0;
    }
    const words = [h1, h2, h3, h4, h1 ^ h3, h2 ^ h4, (h1 + h2) >>> 0, (h3 + h4) >>> 0];
    return words.map(w => w.toString(16).padStart(8, '0')).join('');
  }

  const toastEl = $('#toast-bar');
  let toastTimer = null;
  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toastEl.hidden = true; }, 2200);
  }

  async function copyText(text, btn) {
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      try { document.execCommand('copy'); } catch { /* noop */ }
      ta.remove();
    }
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = '已复制';
      window.setTimeout(() => { btn.textContent = prev; }, 1600);
    }
    showToast('已复制到剪贴板');
  }

  // ------------------------------------------------------------------
  // Header, Mobile Menu & Scroll Progress
  // ------------------------------------------------------------------
  const mobileBtn = $('#mobile-menu-btn');
  const mobileNav = $('#mobile-nav');
  if (mobileBtn && mobileNav) {
    mobileBtn.addEventListener('click', () => {
      const open = mobileNav.hidden;
      mobileNav.hidden = !open;
      mobileBtn.setAttribute('aria-expanded', String(open));
    });
    $$('a', mobileNav).forEach(a => a.addEventListener('click', () => {
      mobileNav.hidden = true;
      mobileBtn.setAttribute('aria-expanded', 'false');
    }));
  }

  const progressEl = $('.scroll-progress');
  const navLinks = $$('.nav-links a[href^="#"]');
  let scrollQueued = false;
  function onScrollFrame() {
    const y = window.scrollY;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    if (progressEl) {
      progressEl.style.transform = `scaleX(${max > 0 ? Math.min(1, y / max) : 0})`;
    }
    let current = null;
    navLinks.forEach(link => {
      const sec = document.getElementById(link.hash.slice(1));
      if (sec && sec.getBoundingClientRect().top <= window.innerHeight * 0.42) current = link;
    });
    navLinks.forEach(link => {
      if (link === current) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
    scrollQueued = false;
  }
  window.addEventListener('scroll', () => {
    if (!scrollQueued) {
      scrollQueued = true;
      requestAnimationFrame(onScrollFrame);
    }
  }, { passive: true });
  onScrollFrame();

  // ------------------------------------------------------------------
  // SECTION 1: Hero 3-Act Live Theater
  // ------------------------------------------------------------------
  const actButtons = $$('.act-pill');
  const actPanels = $$('[data-act-panel]');
  const playBtn = $('#theater-play-btn');
  let activeAct = 0;
  let theaterPlaying = !reducedMotion;
  let theaterTimer = null;

  function setAct(index) {
    activeAct = index % actButtons.length;
    actButtons.forEach((btn, i) => {
      const isSel = i === activeAct;
      btn.setAttribute('aria-selected', String(isSel));
      btn.classList.remove('is-playing');
      if (isSel && theaterPlaying) {
        void btn.offsetWidth; // restart progress fill cleanly
        btn.classList.add('is-playing');
      }
    });
    actPanels.forEach((p, i) => { p.hidden = i !== activeAct; });
  }

  function scheduleAct() {
    window.clearTimeout(theaterTimer);
    if (!theaterPlaying) return;
    theaterTimer = window.setTimeout(() => {
      setAct(activeAct + 1);
      scheduleAct();
    }, 5600);
  }

  actButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      setAct(idx);
      if (theaterPlaying) scheduleAct();
    });
  });

  if (playBtn) {
    playBtn.textContent = theaterPlaying ? '暂停' : '播放';
    playBtn.addEventListener('click', () => {
      theaterPlaying = !theaterPlaying;
      playBtn.textContent = theaterPlaying ? '暂停' : '播放';
      setAct(activeAct);
      if (theaterPlaying) scheduleAct();
      else window.clearTimeout(theaterTimer);
    });
  }
  setAct(0);
  scheduleAct();

  // ------------------------------------------------------------------
  // SECTION 2: Scroll-Lit Manifesto + Rolling Counters + Sources Drawer
  // ------------------------------------------------------------------
  const litPhrases = $$('.lit-phrase');
  const counterNums = $$('.counter-num[data-count-to]');
  let countersRolled = false;

  function rollCounters() {
    if (countersRolled) return;
    countersRolled = true;
    counterNums.forEach(el => {
      const target = Number(el.dataset.countTo || 0);
      if (reducedMotion || target <= 3) {
        el.textContent = String(target);
        return;
      }
      const start = performance.now();
      const dur = 950;
      const tick = now => {
        const t = Math.min(1, (now - start) / dur);
        const ease = 1 - Math.pow(1 - t, 3);
        el.textContent = String(Math.round(target * ease));
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  function lightManifesto() {
    litPhrases.forEach((el, idx) => {
      if (reducedMotion) el.classList.add('is-lit');
      else window.setTimeout(() => el.classList.add('is-lit'), idx * 240);
    });
  }

  if ('IntersectionObserver' in window) {
    const manObs = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          lightManifesto();
          rollCounters();
          manObs.unobserve(entry.target);
        }
      });
    }, { threshold: 0.25 });
    const manEl = $('#manifesto');
    if (manEl) manObs.observe(manEl);
  } else {
    lightManifesto();
    rollCounters();
  }

  $('#sources-drawer-btn')?.addEventListener('click', () => {
    const html = DATA.externalSources.map(s => (
      `<p><strong><a href="${s.url}" target="_blank" rel="noreferrer">${s.title}</a></strong><br>`
      + `<small>${s.authors} · ${s.date}</small><br>${s.takeaway}</p>`
    )).join('<hr>');
    openSourceDrawer('背景参考：多轮对话与上下文压缩的公开讨论', 'v4/sources.json · 4 篇公开材料', html);
  });

  // ------------------------------------------------------------------
  // Shared Module / Exhibit State
  // ------------------------------------------------------------------
  const moduleMap = new Map(DATA.modules.map(m => [m.nodeId, m]));
  const skillMap = new Map(DATA.skills.map(s => [s.skillId, s]));

  const state = {
    archEdgeMode: 'depends_on',
    selectedModule: 'K-CONTRACTS',
    archHistory: [],
    activeExhibit: 'handoff',
    showHandoffRaw: false,
    driftedDocs: new Set(),
    showSnapJson: false,
    selectedCandidateId: 'cand-b',
    reqRev: 'rev-1',
    approvalState: 'pending',
    approvedSig: null,
    deliveryState: 'idle',
    selectedSkillId: 'kernel-sync-module-design',
    selectedErrStep: 0,
    selectedLoopStation: DATA.feedbackLoop.outerLoop.stations[2].id,
    evalHasControl: false,
    evalHasCounterexample: false,
    activeCaptureIdx: 0,
  };

  // ------------------------------------------------------------------
  // SECTION 3: 24-Module Kinetic Shockwave Map
  // ------------------------------------------------------------------
  const LANE_SPECS = [
    { key: 'K-CORE', title: 'K-CORE · 内核、契约与执行编排' },
    { key: 'K-DATA', title: 'K-DATA · 存储、账本与只读查询' },
    { key: 'K-EXTENSIONS', title: 'K-EXTENSIONS · 扩展、知识与记录' },
  ];
  const archNodeEls = new Map();
  let activeEdgePaths = [];

  function triggerShockHits(nodeIds) {
    nodeIds.forEach(nid => {
      const btn = archNodeEls.get(nid);
      if (!btn) return;
      btn.classList.remove('shock-hit');
      void btn.offsetWidth;
      btn.classList.add('shock-hit');
    });
  }

  function selectModule(nodeId, pushHistory = true) {
    if (!moduleMap.has(nodeId)) return;
    if (pushHistory && state.selectedModule && state.selectedModule !== nodeId) {
      state.archHistory.push(state.selectedModule);
      if (state.archHistory.length > 20) state.archHistory.shift();
    }
    state.selectedModule = nodeId;
    $$('[data-arch-preset]').forEach(b => b.classList.toggle('active', b.dataset.archPreset === nodeId));
    renderArchCanvas();
    renderArchReadout();
    const m = moduleMap.get(nodeId);
    triggerShockHits([...m.dependsOn, ...m.dependedBy]);
  }

  function renderArchCanvas() {
    const lanesEl = $('#arch-lanes');
    const mobileEl = $('#arch-mobile-list');
    $('#arch-back-btn').disabled = state.archHistory.length === 0;
    $$('[data-edge-mode]').forEach(b => b.classList.toggle('active', b.dataset.edgeMode === state.archEdgeMode));

    const current = moduleMap.get(state.selectedModule) || DATA.modules[0];
    const upSet = new Set(state.archEdgeMode === 'depends_on' ? current.dependsOn : current.relatedTo);
    const downSet = new Set(state.archEdgeMode === 'depends_on' ? current.dependedBy : current.relatedTo);

    function clsFor(m) {
      const c = ['arch-node'];
      if (m.nodeId === current.nodeId) c.push('is-selected');
      else if (upSet.has(m.nodeId)) c.push('is-upstream');
      else if (downSet.has(m.nodeId)) c.push('is-downstream');
      else c.push('is-dimmed');
      return c.join(' ');
    }

    function mkBtn(m) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = clsFor(m);
      btn.dataset.nodeId = m.nodeId;
      const s1 = document.createElement('span');
      s1.className = 'arch-node-id';
      s1.textContent = m.nodeId;
      const s2 = document.createElement('span');
      s2.className = 'arch-node-title';
      s2.textContent = m.title;
      btn.append(s1, s2);
      btn.addEventListener('click', () => selectModule(m.nodeId, true));
      return btn;
    }

    if (lanesEl) {
      archNodeEls.clear();
      const children = [];
      const rootNode = moduleMap.get('K-ROOT');
      if (rootNode) {
        const row = document.createElement('div');
        row.className = 'arch-root-row';
        const btn = mkBtn(rootNode);
        archNodeEls.set(rootNode.nodeId, btn);
        row.append(btn);
        children.push(row);
      }
      LANE_SPECS.forEach(spec => {
        const lane = document.createElement('div');
        lane.className = 'arch-lane';
        const head = document.createElement('div');
        head.className = 'lane-title';
        head.textContent = spec.title;
        lane.append(head);
        DATA.modules
          .filter(m => m.nodeId === spec.key || m.navigationParent === spec.key)
          .forEach(m => {
            const btn = mkBtn(m);
            archNodeEls.set(m.nodeId, btn);
            lane.append(btn);
          });
        children.push(lane);
      });
      lanesEl.replaceChildren(...children);
    }

    if (mobileEl) mobileEl.replaceChildren(...DATA.modules.map(mkBtn));
    requestAnimationFrame(() => drawArchEdges());
  }

  function drawArchEdges() {
    const stage = $('#arch-stage');
    const svg = $('#arch-edges-svg');
    if (!stage || !svg || stage.offsetParent === null) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width < 10) return;

    svg.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
    const current = moduleMap.get(state.selectedModule) || DATA.modules[0];
    const field = state.archEdgeMode === 'depends_on' ? 'dependsOn' : 'relatedTo';

    const paths = [];
    const pulseSpecs = [];
    const seenPairs = new Set();

    DATA.modules.forEach(src => {
      const fromEl = archNodeEls.get(src.nodeId);
      if (!fromEl) return;
      src[field].forEach(tgtId => {
        const toEl = archNodeEls.get(tgtId);
        if (!toEl) return;
        if (state.archEdgeMode === 'related_to') {
          const pk = [src.nodeId, tgtId].sort().join('::');
          if (seenPairs.has(pk)) return;
          seenPairs.add(pk);
        }

        const r1 = fromEl.getBoundingClientRect();
        const r2 = toEl.getBoundingClientRect();
        const x1 = r1.left - rect.left + r1.width * 0.5;
        const y1 = r1.top - rect.top + r1.height * 0.5;
        const x2 = r2.left - rect.left + r2.width * 0.5;
        const y2 = r2.top - rect.top + r2.height * 0.5;
        const dx = (x2 - x1) * 0.42;
        const dy = Math.abs(x2 - x1) < 30 ? -24 : (y2 - y1) * 0.12;
        const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${(y1 + dy).toFixed(1)}, ${(x2 - dx).toFixed(1)} ${(y2 - dy).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

        const path = document.createElementNS(SVG_NS, 'path');
        let cls = 'edge-path';
        let kind = null;
        if (src.nodeId === current.nodeId) { cls += ' is-upstream'; kind = 'up'; }
        else if (tgtId === current.nodeId) { cls += ' is-downstream'; kind = 'down'; }
        else cls += ' is-dimmed';

        path.setAttribute('class', cls);
        path.setAttribute('d', d);
        paths.push(path);

        if (kind && !reducedMotion) {
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('r', '3.2');
          dot.setAttribute('class', `edge-pulse-dot ${kind}`);
          pulseSpecs.push({ path, dot, kind, phase: (pulseSpecs.length * 0.19) % 1 });
        }
      });
    });

    svg.replaceChildren(...paths, ...pulseSpecs.map(s => s.dot));
    activeEdgePaths = pulseSpecs.map(s => ({
      ...s,
      len: s.path.getTotalLength(),
    }));
  }

  function renderArchReadout() {
    const m = moduleMap.get(state.selectedModule) || DATA.modules[0];
    $('#insp-up-count').textContent = String(m.dependsOn.length);
    $('#insp-down-count').textContent = String(m.dependedBy.length);
    $('#insp-id').textContent = m.nodeId;
    $('#insp-title').textContent = m.title;
    $('#insp-summary').textContent = m.summary;
    $('#insp-version').textContent = m.documentVersion ? `v${m.documentVersion}` : '';
    $('#insp-open-doc-btn').onclick = () => {
      openSourceDrawer(`${m.nodeId} · ${m.title}`, `${m.document} · v${m.documentVersion} · sha256:${m.sha256.slice(0, 12)}…`, m.html);
    };
  }

  $$('[data-arch-preset]').forEach(btn => btn.addEventListener('click', () => selectModule(btn.dataset.archPreset, true)));
  $$('[data-edge-mode]').forEach(btn => btn.addEventListener('click', () => {
    state.archEdgeMode = btn.dataset.edgeMode;
    renderArchCanvas();
  }));
  $('#arch-back-btn')?.addEventListener('click', () => {
    const prev = state.archHistory.pop();
    if (prev) selectModule(prev, false);
  });
  if ('ResizeObserver' in window) {
    const stageEl = $('#arch-stage');
    if (stageEl) new ResizeObserver(() => drawArchEdges()).observe(stageEl);
  }

  // ------------------------------------------------------------------
  // SECTION 4: 3 Kinetic Micro-Machines
  // ------------------------------------------------------------------
  const exButtons = $$('#exhibit-tabs button[role="tab"]');
  const exIndicator = $('#exhibit-indicator');

  function updateMachineIndicator() {
    const active = exButtons.find(b => b.dataset.exhibit === state.activeExhibit);
    if (!active || !exIndicator) return;
    exIndicator.style.setProperty('--mx-pos', `${active.offsetLeft}px`);
    exIndicator.style.setProperty('--mx-scale', String(active.offsetWidth / 150));
  }

  function activateExhibit(name, focus = false) {
    state.activeExhibit = name;
    exButtons.forEach(btn => {
      const sel = btn.dataset.exhibit === name;
      btn.setAttribute('aria-selected', String(sel));
      btn.tabIndex = sel ? 0 : -1;
      const panel = document.getElementById(btn.getAttribute('aria-controls'));
      if (panel) panel.hidden = !sel;
      if (sel && focus) btn.focus();
    });
    updateMachineIndicator();
  }

  exButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => activateExhibit(btn.dataset.exhibit));
    btn.addEventListener('keydown', e => {
      const map = { ArrowRight: (idx + 1) % exButtons.length, ArrowLeft: (idx + exButtons.length - 1) % exButtons.length };
      if (!(e.key in map)) return;
      e.preventDefault();
      activateExhibit(exButtons[map[e.key]].dataset.exhibit, true);
    });
  });

  // MACHINE 01: Laser Drift Scanner
  function renderMachine01() {
    const rec = DATA.handoffLab.sampleRecord;
    const sumEl = $('#hf-drift-summary');
    const n = state.driftedDocs.size;
    sumEl.className = `drift-indicator${n > 0 ? ' has-drift' : ''}`;
    sumEl.textContent = n > 0
      ? `扫描结果：仅 ${n} 份文档摘要漂移，其余已对齐项可跳过重读`
      : '当前 0 份漂移 · 新会话 0 重读成本直接推进';

    $('#hf-tracked-docs').replaceChildren(...rec.trackedDocs.map(doc => {
      const isDrifted = state.driftedDocs.has(doc.nodeId);
      const hasAnyDrift = n > 0;
      const plate = document.createElement('div');
      plate.className = `doc-plate${isDrifted ? ' drifted' : hasAnyDrift ? ' skipped' : ''}`;

      const head = document.createElement('div');
      head.className = 'plate-head';
      const strong = document.createElement('strong');
      strong.textContent = doc.nodeId;
      const badge = document.createElement('span');
      badge.className = 'plate-badge';
      badge.textContent = isDrifted ? 'DRIFTED · 重读' : hasAnyDrift ? 'SKIP · 跳过' : 'SYNCED';
      head.append(strong, badge);

      const title = document.createElement('span');
      title.style.fontSize = '12.5px';
      title.textContent = doc.title;

      const sha = document.createElement('code');
      const hex = isDrifted ? digest64(`${doc.sha256}:edited`).slice(0, 14) : doc.sha256.slice(0, 14);
      sha.textContent = `sha256:${hex}…`;

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'quiet-dark-btn';
      toggle.textContent = isDrifted ? '恢复对齐' : '模拟编辑此文档';
      toggle.addEventListener('click', () => triggerDocScan(doc.nodeId));

      plate.append(head, title, sha, toggle);
      return plate;
    }));

    $('#handoff-raw-code').textContent = DATA.handoffLab.rawInstructions;
    $('#handoff-visual-box').replaceChildren(...DATA.handoffLab.clauses.map(cl => {
      const div = document.createElement('div');
      div.className = 'clause-mini';
      const st = document.createElement('strong');
      st.textContent = `${cl.role} · ${cl.original}`;
      const p = document.createElement('span');
      p.textContent = cl.explanation;
      div.append(st, p);
      return div;
    }));
  }

  function triggerDocScan(nodeId) {
    const stage = $('#laser-stage');
    if (state.driftedDocs.has(nodeId)) state.driftedDocs.delete(nodeId);
    else state.driftedDocs.add(nodeId);
    if (stage && !reducedMotion) {
      stage.classList.remove('is-scanning');
      void stage.offsetWidth;
      stage.classList.add('is-scanning');
    }
    renderMachine01();
  }

  $('#btn-trigger-scan')?.addEventListener('click', () => triggerDocScan('K-QUERIES'));
  $('#btn-toggle-handoff-raw')?.addEventListener('click', () => {
    state.showHandoffRaw = !state.showHandoffRaw;
    $('#handoff-raw-panel').hidden = !state.showHandoffRaw;
  });

  // MACHINE 02: Stamp Machine with Cryptographic Scramble
  function currentSnapSig() {
    return `${state.reqRev}::${state.selectedCandidateId}`;
  }

  function renderMachine02(scrambleDigest = false) {
    if (state.approvalState === 'approved' && state.approvedSig !== currentSnapSig()) {
      state.approvalState = 'superseded';
      state.deliveryState = 'idle';
    }

    const delData = DATA.replay.delivery;
    $('#gate-candidates').replaceChildren(...delData.candidates.map(cand => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mini-cand-btn${state.selectedCandidateId === cand.id ? ' active' : ''}`;
      const b = document.createElement('span');
      b.textContent = cand.shortLabel;
      const small = document.createElement('small');
      small.textContent = cand.approvable ? '独立检查通过' : '绕开入口 · 禁签';
      btn.append(b, small);
      btn.addEventListener('click', () => {
        state.selectedCandidateId = cand.id;
        renderMachine02(true);
      });
      return btn;
    }));

    const cand = delData.candidates.find(c => c.id === state.selectedCandidateId) || delData.candidates[1];
    const tpl = delData.snapshotTemplate;
    const snapBody = {
      schema_version: tpl.schemaVersion,
      canonicalization: tpl.canonicalization,
      requirement_refs: [{ object_id: 'overview', revision_id: state.reqRev }],
      selected_attempt_ref: cand.attemptRef,
      verification_refs: [cand.verificationRef],
      candidate_digest: cand.candidateDigest,
      delivery: { method: tpl.deliveryMethod, operation_key: tpl.operationKey },
    };
    const finalDigest = digest64(JSON.stringify(snapBody));

    $('#cert-rev-pill').textContent = `overview@${state.reqRev}`;
    const digestEl = $('#cert-digest');
    if (scrambleDigest && !reducedMotion) {
      let frame = 0;
      const timer = window.setInterval(() => {
        frame += 1;
        digestEl.textContent = `sha256:${digest64(String(Math.random() + frame))}`;
        if (frame >= 7) {
          window.clearInterval(timer);
          digestEl.textContent = `sha256:${finalDigest}`;
        }
      }, 55);
    } else {
      digestEl.textContent = `sha256:${finalDigest}`;
    }

    $('#snap-json-code').textContent = JSON.stringify({ ...snapBody, snapshot_digest: finalDigest }, null, 2);
    $('#snap-json-view').hidden = !state.showSnapJson;

    const certCard = $('#cert-card');
    certCard.dataset.state = state.approvalState;
    const stamp = $('#approval-stamp');
    const note = $('#approval-banner-note');

    if (!cand.approvable && state.approvalState !== 'superseded') {
      stamp.textContent = 'BLOCKED · 未过检查禁签';
      note.textContent = '候选 A 未通过独立检查，无法签发批准。';
    } else if (state.approvalState === 'pending') {
      stamp.textContent = `PENDING · 待人审 (${state.reqRev})`;
      note.textContent = '点击「① 签发批准」，再点「② 需求升至 rev-2」触发物理作废。';
    } else if (state.approvalState === 'approved') {
      stamp.textContent = `APPROVED · 已锁定 (${state.reqRev})`;
      note.textContent = '快照已锁定现行指纹。现在点击「② 需求升至 rev-2」即可见证旧批准立即作废。';
    } else {
      stamp.textContent = 'SUPERSEDED · 旧批准已失效';
      note.textContent = '上游需求或候选已变更，旧快照不再有效，必须重新核验签发。';
    }

    $('#btn-approve-snap').disabled = !cand.approvable || state.approvalState === 'approved';
    $('#btn-approve-snap').textContent = state.approvalState === 'superseded' ? '按 rev-2 重新签发' : `① 签发批准 (${state.reqRev})`;
    $('#btn-bump-rev2').textContent = state.reqRev === 'rev-1' ? '② 需求升至 rev-2' : '重置回 rev-1';
    $('#btn-deliver-timeout').disabled = state.approvalState !== 'approved' || state.deliveryState !== 'idle';
    $('#btn-deliver-reconcile').disabled = state.deliveryState !== 'timeout_unknown';

    const facts = [
      ['01 业务决定', cand.approvable ? '已选定' : '未过检', cand.approvable ? 'emerald' : 'crimson'],
      ['02 人审快照', state.approvalState.toUpperCase(), state.approvalState === 'approved' ? 'emerald' : state.approvalState === 'superseded' ? 'crimson' : 'amber'],
      ['03 执行回执', state.deliveryState === 'idle' ? '未派发' : state.deliveryState === 'timeout_unknown' ? 'TIMEOUT' : '已取回执', state.deliveryState === 'verified_applied' ? 'emerald' : state.deliveryState === 'timeout_unknown' ? 'amber' : ''],
      ['04 外部效果', state.deliveryState === 'verified_applied' ? 'VERIFIED' : state.deliveryState === 'timeout_unknown' ? 'UNKNOWN' : '未观察', state.deliveryState === 'verified_applied' ? 'emerald' : state.deliveryState === 'timeout_unknown' ? 'amber' : ''],
    ];

    $('#reconcile-track').replaceChildren(...facts.map(([k, v, tone]) => {
      const cell = document.createElement('div');
      cell.className = 'fact-cell';
      if (tone) cell.dataset.tone = tone;
      const span = document.createElement('span');
      span.textContent = k;
      const strong = document.createElement('strong');
      strong.textContent = v;
      cell.append(span, strong);
      return cell;
    }));
  }

  $('#btn-approve-snap')?.addEventListener('click', () => {
    state.approvalState = 'approved';
    state.approvedSig = currentSnapSig();
    state.deliveryState = 'idle';
    renderMachine02(true);
  });

  $('#btn-bump-rev2')?.addEventListener('click', () => {
    state.reqRev = state.reqRev === 'rev-1' ? 'rev-2' : 'rev-1';
    if (state.reqRev === 'rev-1') {
      state.approvalState = 'pending';
      state.deliveryState = 'idle';
    }
    renderMachine02(true);
  });

  $('#btn-deliver-timeout')?.addEventListener('click', () => {
    state.deliveryState = 'timeout_unknown';
    renderMachine02(false);
  });

  $('#btn-deliver-reconcile')?.addEventListener('click', () => {
    state.deliveryState = 'verified_applied';
    renderMachine02(false);
  });

  $('#btn-toggle-snap-json')?.addEventListener('click', () => {
    state.showSnapJson = !state.showSnapJson;
    $('#snap-json-view').hidden = !state.showSnapJson;
  });

  // MACHINE 03: Skill Redline Pulse Chain
  function renderMachine03() {
    const sk = skillMap.get(state.selectedSkillId) || DATA.skills[0];
    $('#skill-pills').replaceChildren(...DATA.skills.map(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `glass-pill${item.skillId === sk.skillId ? ' active' : ''}`;
      btn.textContent = `${item.shortName} · v${item.version}`;
      btn.addEventListener('click', () => {
        state.selectedSkillId = item.skillId;
        renderMachine03();
      });
      return btn;
    }));

    $('#sk-when').textContent = `${sk.tagline}（状态：${sk.status} / ${sk.validationStatus}）`;

    const inc = DATA.primaryIncident;
    $('#err-timeline').replaceChildren(...inc.provenanceChain.map((step, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pulse-node${state.selectedErrStep === idx ? ' active' : ''}`;
      const span = document.createElement('span');
      span.textContent = step.step;
      const strong = document.createElement('strong');
      strong.textContent = step.label;
      btn.append(span, strong);
      btn.addEventListener('click', () => {
        state.selectedErrStep = idx;
        renderMachine03();
      });
      return btn;
    }));

    const activeStep = inc.provenanceChain[state.selectedErrStep] || inc.provenanceChain[0];
    $('#err-step-detail').textContent = `${activeStep.step} — ${activeStep.detail}`;

    $('#sk-anatomy-view').replaceChildren(...sk.anatomy.map(block => {
      const card = document.createElement('div');
      card.className = 'redline-card';
      const sm = document.createElement('small');
      sm.textContent = block.tag;
      const st = document.createElement('strong');
      st.textContent = block.title;
      const p = document.createElement('p');
      p.textContent = block.quote;
      card.append(sm, st, p);
      return card;
    }));

    $('#sk-open-drawer-btn').onclick = () => {
      openSourceDrawer(`${sk.shortName} (${sk.skillId})`, `${sk.sourcePath} · v${sk.version}`, sk.html);
    };
    $('#err-open-doc-btn').onclick = () => {
      openSourceDrawer(inc.id, `${inc.sourcePath} · 2026-11-11`, inc.html);
    };
  }

  // ------------------------------------------------------------------
  // SECTION 5: Twin Orbital Particle Feedback Loop + Compact 4D Gate
  // ------------------------------------------------------------------
  const allLoopStations = [
    ...DATA.feedbackLoop.innerLoop.stations.map(s => ({ ...s, loop: 'inner', loopName: '内环 · 交付纠偏' })),
    ...DATA.feedbackLoop.outerLoop.stations.map(s => ({ ...s, loop: 'outer', loopName: '外环 · Skill 成长' })),
  ];
  const loopMap = new Map(allLoopStations.map(s => [s.id, s]));

  const LOOP_COORDS = {
    'in-intent':   { x: 145, y: 88 },
    'in-deps':     { x: 320, y: 54 },
    'in-verify':   { x: 468, y: 94 },
    'in-gate':     { x: 430, y: 266 },
    'in-handoff':  { x: 185, y: 266 },
    'out-error':   { x: 655, y: 94 },
    'out-attr':    { x: 825, y: 54 },
    'out-eval':    { x: 985, y: 175 },
    'out-promote': { x: 790, y: 294 },
  };

  function renderOrbitalLoop() {
    const layer = $('#loop-stations-layer');
    const mobileList = $('#loop-mobile-list');

    if (layer) {
      layer.replaceChildren(...allLoopStations.map(st => {
        const pt = LOOP_COORDS[st.id] || { x: 200, y: 175 };
        const g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', `loop-station${state.selectedLoopStation === st.id ? ' active' : ''}`);
        g.setAttribute('data-loop', st.loop);
        g.setAttribute('data-station-id', st.id);
        g.setAttribute('tabindex', '0');
        g.setAttribute('role', 'button');
        g.setAttribute('aria-label', `${st.loopName}：${st.short}`);
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', String(pt.x - 56));
        rect.setAttribute('y', String(pt.y - 16));
        rect.setAttribute('width', '112');
        rect.setAttribute('height', '32');
        rect.setAttribute('rx', '16');
        const txt = document.createElementNS(SVG_NS, 'text');
        txt.setAttribute('x', String(pt.x));
        txt.setAttribute('y', String(pt.y + 4.5));
        txt.setAttribute('text-anchor', 'middle');
        txt.textContent = st.short;
        g.append(rect, txt);
        const pick = () => {
          state.selectedLoopStation = st.id;
          renderOrbitalLoop();
        };
        g.addEventListener('click', pick);
        g.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
        });
        return g;
      }));
    }

    if (mobileList) {
      mobileList.replaceChildren(...allLoopStations.map(st => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `glass-pill${state.selectedLoopStation === st.id ? ' active' : ''}`;
        btn.textContent = `${st.loop === 'inner' ? '内环' : '外环'} · ${st.short}`;
        btn.addEventListener('click', () => {
          state.selectedLoopStation = st.id;
          renderOrbitalLoop();
        });
        return btn;
      }));
    }

    const active = loopMap.get(state.selectedLoopStation) || allLoopStations[0];
    $('#loop-kind-tag').textContent = active.loopName;
    $('#loop-station-title').textContent = active.title;
    $('#loop-station-summary').textContent = active.summary;

    // 4D Gate
    const hasControl = state.evalHasControl;
    const hasCounter = state.evalHasCounterexample;
    $('#eval-has-control').checked = hasControl;
    $('#eval-has-counterexample').checked = hasCounter;

    const badge = $('#eval-decision-badge');
    if (hasCounter) {
      badge.dataset.decision = 'review_required';
      badge.textContent = 'REVIEW REQUIRED · 暂停自动采用';
    } else if (hasControl) {
      badge.dataset.decision = 'trial';
      badge.textContent = 'trial · 仅局部对照观察';
    } else {
      badge.dataset.decision = 'trial';
      badge.textContent = 'trial · 保持 null';
    }

    const sk = skillMap.get('kernel-grow-skills') || DATA.skills[0];
    $('#eval-4-cells').replaceChildren(...sk.evaluation.map(row => {
      const cell = document.createElement('div');
      cell.className = 'eval-cell';
      let val = 'null';
      if (hasCounter && row.key === 'correctness') val = '0';
      else if (hasControl && row.key === 'reuse_benefit') val = '1';
      cell.dataset.val = val;
      const sp = document.createElement('span');
      sp.textContent = row.dimension;
      const st = document.createElement('strong');
      st.textContent = val === 'null' ? 'null (未评)' : `评分 ${val}`;
      cell.append(sp, st);
      return cell;
    }));
  }

  $('#eval-has-control')?.addEventListener('change', e => {
    state.evalHasControl = e.target.checked;
    renderOrbitalLoop();
  });
  $('#eval-has-counterexample')?.addEventListener('change', e => {
    state.evalHasCounterexample = e.target.checked;
    renderOrbitalLoop();
  });

  // Shared animation frame driving both SVG shockwave dots AND orbital particles
  const orbDots = [
    { el: $('#orb-dot-inner-1'), cx: 320, cy: 175, rx: 235, ry: 118, speed: 0.42, offset: 0 },
    { el: $('#orb-dot-inner-2'), cx: 320, cy: 175, rx: 235, ry: 118, speed: 0.42, offset: Math.PI },
    { el: $('#orb-dot-outer-1'), cx: 800, cy: 175, rx: 235, ry: 118, speed: -0.38, offset: 0.6 },
    { el: $('#orb-dot-outer-2'), cx: 800, cy: 175, rx: 235, ry: 118, speed: -0.38, offset: Math.PI + 0.6 },
  ];

  function animateKineticLoops(now) {
    const t = now * 0.001;
    // 1. Shockwave particles along curved 24-node paths
    for (let i = 0; i < activeEdgePaths.length; i += 1) {
      const item = activeEdgePaths[i];
      if (!item.len) continue;
      let frac = (t * 0.36 + item.phase) % 1;
      if (item.kind === 'down') frac = 1 - frac;
      const pt = item.path.getPointAtLength(frac * item.len);
      item.dot.setAttribute('cx', pt.x.toFixed(1));
      item.dot.setAttribute('cy', pt.y.toFixed(1));
    }

    // 2. Twin Orbital Feedback Particles
    for (let i = 0; i < orbDots.length; i += 1) {
      const o = orbDots[i];
      if (!o.el) continue;
      const angle = t * o.speed + o.offset;
      o.el.setAttribute('cx', (o.cx + o.rx * Math.cos(angle)).toFixed(1));
      o.el.setAttribute('cy', (o.cy + o.ry * Math.sin(angle)).toFixed(1));
    }
    requestAnimationFrame(animateKineticLoops);
  }

  if (!reducedMotion) {
    requestAnimationFrame(animateKineticLoops);
  }

  // ------------------------------------------------------------------
  // SECTION 6: Bright Ivory Real Desktop Interlude + Precision BBox
  // ------------------------------------------------------------------
  const CAPTURE_BBOXES = [
    { left: '4%', top: '16%', width: '58%', height: '56%', label: '项目目标直连责任模块卡' },
    { left: '8%', top: '18%', width: '64%', height: '62%', label: '模块间真实上下游连线' },
    { left: '29%', top: '14%', width: '40%', height: '74%', label: '红绿逐行 Diff · 保留人工处置' },
    { left: '16%', top: '20%', width: '68%', height: '58%', label: '并行候选并列比较与独立核验' },
    { left: '18%', top: '18%', width: '64%', height: '64%', label: '不可变审批快照与摘要锁定' },
    { left: '12%', top: '18%', width: '74%', height: '62%', label: '适用边界与四维评估实录' },
  ];

  function renderProofSection() {
    const cap = DATA.captures[state.activeCaptureIdx] || DATA.captures[0];
    const bbox = CAPTURE_BBOXES[state.activeCaptureIdx] || CAPTURE_BBOXES[0];

    const img = $('#proof-active-img');
    img.src = cap.src;
    img.alt = cap.caption;

    const pBox = $('#precision-box');
    pBox.style.left = bbox.left;
    pBox.style.top = bbox.top;
    pBox.style.width = bbox.width;
    pBox.style.height = bbox.height;
    $('#precision-label').textContent = bbox.label;
    $('#proof-zoom-btn').onclick = () => openLightbox(cap);

    $('#proof-list').replaceChildren(...DATA.captures.map((c, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ivory-row${idx === state.activeCaptureIdx ? ' active' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === state.activeCaptureIdx));
      const strong = document.createElement('strong');
      strong.textContent = `${String(idx + 1).padStart(2, '0')} · ${c.caption}`;
      btn.append(strong);
      if (idx === state.activeCaptureIdx) {
        const p = document.createElement('p');
        p.textContent = c.note;
        btn.append(p);
      }
      btn.addEventListener('click', () => {
        state.activeCaptureIdx = idx;
        renderProofSection();
      });
      return btn;
    }));
  }

  function renderClosingBounds() {
    $('#qs-matrix').replaceChildren(...DATA.replay.tracksAndBoundaries.threeStateMatrix.map(([t, body]) => {
      const div = document.createElement('div');
      div.className = 'matrix-cell';
      const st = document.createElement('strong');
      st.textContent = t;
      const span = document.createElement('span');
      span.textContent = body;
      div.append(st, span);
      return div;
    }));
  }

  $$('[data-copy-target]').forEach(btn => {
    btn.addEventListener('click', () => {
      const el = document.getElementById(btn.dataset.copyTarget);
      if (el) copyText(el.textContent.trim(), btn);
    });
  });

  // Modals
  const sourceDrawer = $('#source-drawer');
  const drawerBody = $('#drawer-body');
  function openSourceDrawer(title, meta, html) {
    $('#drawer-title').textContent = title;
    $('#drawer-meta').textContent = meta;
    drawerBody.innerHTML = html;
    $$('[data-node-jump]', drawerBody).forEach(btn => {
      btn.addEventListener('click', () => {
        const nid = btn.dataset.nodeJump;
        sourceDrawer.close();
        if (nid && moduleMap.has(nid)) {
          selectModule(nid, true);
          $('#architecture').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    });
    if (typeof sourceDrawer.showModal === 'function') sourceDrawer.showModal();
  }

  const lightboxDialog = $('#lightbox-dialog');
  function openLightbox(cap) {
    $('#lightbox-title').textContent = cap.caption;
    $('#lightbox-meta').textContent = cap.sourceCapture;
    const img = $('#lightbox-img');
    img.src = cap.src;
    img.alt = cap.caption;
    $('#lightbox-note').textContent = cap.note;
    if (typeof lightboxDialog.showModal === 'function') lightboxDialog.showModal();
  }

  $$('[data-close-dialog]').forEach(btn => {
    btn.addEventListener('click', () => {
      const dlg = document.getElementById(btn.dataset.closeDialog);
      if (dlg?.open) dlg.close();
    });
  });
  [sourceDrawer, lightboxDialog].forEach(dlg => {
    dlg?.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
  });

  // Initial Mount
  renderArchCanvas();
  renderArchReadout();
  renderMachine01();
  renderMachine02(false);
  renderMachine03();
  activateExhibit(state.activeExhibit);
  renderOrbitalLoop();
  renderProofSection();
  renderClosingBounds();

  window.addEventListener('resize', () => {
    updateMachineIndicator();
    drawArchEdges();
  });
})();
