/**
 * ArcLedger v2 — Interactive SVG Directed Social Graph Renderer
 * Pure zero-dependency ESM module for Tab 3 (人物与关系网).
 */

const FACTION_PALETTE = [
  '#e05a52', // crimson
  '#4b8bbe', // steel blue
  '#d9a45b', // warm amber
  '#c47952', // terracotta
  '#8b7cb8', // muted purple
  '#6ea072', // sage green
  '#c98842', // ochre
  '#c26e8a', // dusty rose
  '#8a95a5', // slate
  '#d46b4e', // coral
];

const USER_COLOR = '#eab308';

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hashIdx(str, mod) {
  let h = 2166136261;
  const text = String(str || '');
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % mod;
}

function shortLabel(str, maxChars = 7) {
  const s = String(str || '').trim();
  if (!s) return '';
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s;
}

/**
 * Builds deterministic radial-ring graph geometry & SVG markup centered on `selectedPeerId` (default 'user').
 */
export function buildRelationGraphView({
  ledger,
  selectedPeerId = 'user',
  userName = '主角',
  searchQuery = '',
  activeFactionFilter = 'ALL',
  hideTransientAndDormant = false,
  width = 860,
  height = 460,
} = {}) {
  const peersObj = ledger?.peers || {};
  const relations = Array.isArray(ledger?.relations) ? ledger.relations : [];
  const factionsArr = Array.isArray(ledger?.worldState?.factions) ? ledger.worldState.factions : [];
  const factionNameMap = new Map();
  for (const f of factionsArr) {
    if (f?.id) factionNameMap.set(f.id, f.name || f.id);
  }

  const resolvedUserName = String(userName || '').trim() || '主角';
  // Build node list: always include virtual 'user' node + all non-merged peers
  const nodeMap = new Map();
  nodeMap.set('user', {
    id: 'user',
    name: resolvedUserName,
    tier: 'user',
    status: 'active',
    factionKey: '__user__',
    factionLabel: resolvedUserName,
    color: USER_COLOR,
    aliases: [],
    summary: '',
  });

  const factionColorMap = new Map([['__user__', { key: '__user__', label: resolvedUserName, color: USER_COLOR }]]);
  let paletteCursor = 0;
  const assignGroup = (key, label) => {
    if (!factionColorMap.has(key)) {
      const color = FACTION_PALETTE[paletteCursor % FACTION_PALETTE.length];
      paletteCursor++;
      factionColorMap.set(key, { key, label, color });
    }
    return factionColorMap.get(key);
  };

  for (const p of Object.values(peersObj)) {
    if (!p || !p.id || p.status === 'merged') continue;
    if (
      hideTransientAndDormant &&
      p.id !== selectedPeerId &&
      (p.tier === 'transient' || p.status === 'dormant' || p.status === 'deceased')
    ) {
      continue;
    }
    const fid = Array.isArray(p.factionIds) && p.factionIds[0] ? p.factionIds[0] : null;
    const groupKey = fid ? `fac:${fid}` : `tier:${p.tier || 'recurring'}`;
    const tierNames = { core: '核心人物', recurring: '常驻人物', transient: '初登场人物' };
    const groupLabel = fid ? (factionNameMap.get(fid) || fid) : (tierNames[p.tier] || '人物');
    const grp = assignGroup(groupKey, groupLabel);
    nodeMap.set(p.id, {
      id: p.id,
      name: p.name || p.id,
      tier: p.tier || 'recurring',
      status: p.status || 'active',
      factionKey: grp.key,
      factionLabel: grp.label,
      color: grp.color,
      aliases: Array.isArray(p.aliases) ? p.aliases : [],
      summary: p.summary || '',
    });
  }

  // Ensure endpoints referenced in relations exist as lightweight nodes (unless hidden by tier filter)
  for (const r of relations) {
    if (hideTransientAndDormant) continue;
    for (const pid of [r.fromId, r.toId]) {
      if (pid && !nodeMap.has(pid)) {
        const grp = assignGroup('tier:transient', '初登场人物');
        nodeMap.set(pid, {
          id: pid,
          name: pid,
          tier: 'transient',
          status: 'active',
          factionKey: grp.key,
          factionLabel: grp.label,
          color: grp.color,
          aliases: [],
          summary: '',
        });
      }
    }
  }

  const centerId = nodeMap.has(selectedPeerId) ? selectedPeerId : 'user';
  const q = String(searchQuery || '').trim().toLowerCase();

  // Compute 1-hop neighbors of centerId
  const directNeighborIds = new Set();
  for (const r of relations) {
    if (r.fromId === centerId && r.toId && r.toId !== centerId) directNeighborIds.add(r.toId);
    if (r.toId === centerId && r.fromId && r.fromId !== centerId) directNeighborIds.add(r.fromId);
  }

  const allNodes = Array.from(nodeMap.values());
  const innerNodes = allNodes
    .filter(n => n.id !== centerId && directNeighborIds.has(n.id))
    .sort((a, b) => a.factionKey.localeCompare(b.factionKey) || a.name.localeCompare(b.name));
  const outerNodes = allNodes
    .filter(n => n.id !== centerId && !directNeighborIds.has(n.id))
    .sort((a, b) => a.factionKey.localeCompare(b.factionKey) || a.name.localeCompare(b.name));

  // If center has no relations yet, promote active core/recurring peers onto inner ring so graph is never barren
  const effectiveInner = innerNodes.length > 0 ? innerNodes : outerNodes.slice(0, 10);
  const effectiveOuter = innerNodes.length > 0 ? outerNodes : outerNodes.slice(10);

  const cx = width / 2;
  const cy = height / 2;
  const rInnerX = Math.min(width * 0.31, 240);
  const rInnerY = Math.min(height * 0.32, 148);
  const rOuterX = Math.min(width * 0.44, 370);
  const rOuterY = Math.min(height * 0.44, 202);

  const pos = new Map();
  pos.set(centerId, { x: cx, y: cy, ring: 0 });

  effectiveInner.forEach((n, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, effectiveInner.length);
    const jitter = (i % 2 === 0 ? 1 : 0.9);
    pos.set(n.id, {
      x: cx + Math.cos(angle) * rInnerX * jitter,
      y: cy + Math.sin(angle) * rInnerY * jitter,
      ring: 1,
    });
  });

  effectiveOuter.forEach((n, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * (i + 0.5)) / Math.max(1, effectiveOuter.length);
    pos.set(n.id, {
      x: cx + Math.cos(angle) * rOuterX,
      y: cy + Math.sin(angle) * rOuterY,
      ring: 2,
    });
  });

  // Check matching filter
  const matchesFilter = n => {
    if (activeFactionFilter && activeFactionFilter !== 'ALL' && n.factionKey !== activeFactionFilter) {
      return false;
    }
    if (!q) return true;
    const hay = `${n.name} ${n.id} ${n.factionLabel} ${n.aliases.join(' ')} ${n.summary}`.toLowerCase();
    return hay.includes(q);
  };

  // Merge bidirectional / duplicate edges between the same pair {A, B} into ONE single clean line
  const pairMap = new Map();
  for (const r of relations) {
    if (!r || !r.fromId || !r.toId || r.fromId === r.toId) continue;
    if (!pos.has(r.fromId) || !pos.has(r.toId)) continue;
    const [a, b] = r.fromId < r.toId ? [r.fromId, r.toId] : [r.toId, r.fromId];
    const key = `${a}::${b}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, { a, b, rels: [] });
    }
    pairMap.get(key).rels.push(r);
  }

  const edgeSvgs = [];
  for (const { a, b, rels } of pairMap.values()) {
    // Orient from centerId outward when directly connected to center
    const fromId = b === centerId ? b : a;
    const toId = b === centerId ? a : b;
    const p1 = pos.get(fromId);
    const p2 = pos.get(toId);
    if (!p1 || !p2) continue;

    const isDirect = fromId === centerId || toId === centerId;
    const hasOpenKnot = rels.some(r => Array.isArray(r.openKnots) && r.openKnots.some(k => (k?.status || 'open') === 'open'));
    const hasSecret = rels.some(r => Array.isArray(r.secretsWithheld) && r.secretsWithheld.length > 0);

    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;

    // Trim endpoints cleanly outside node borders
    const trimStart = fromId === centerId ? 28 : 22;
    const trimEnd = toId === centerId ? 28 : 22;
    const sx = p1.x + ux * trimStart;
    const sy = p1.y + uy * trimStart;
    const ex = p2.x - ux * trimEnd;
    const ey = p2.y - uy * trimEnd;

    // Subtle single curve (no dual-line clutter, no arrowheads)
    const nx = -uy;
    const ny = ux;
    const bend = isDirect ? 8 : 14;
    const mx = (sx + ex) / 2 + nx * bend;
    const my = (sy + ey) / 2 + ny * bend;

    const lx = 0.25 * sx + 0.5 * mx + 0.25 * ex;
    const ly = 0.25 * sy + 0.5 * my + 0.25 * ey;

    const stroke = hasOpenKnot ? '#f87171' : (hasSecret ? '#c084fc' : (isDirect ? '#cbd5e1' : '#64748b'));
    const opacity = isDirect ? 0.88 : 0.22;
    const strokeWidth = isDirect ? (hasOpenKnot ? 2.4 : 1.8) : 1.1;
    const dash = hasSecret ? 'stroke-dasharray="5 4"' : '';

    // Pick a single concise label: prefer center-outgoing or non-empty deduplicated label
    const preferredRel = rels.find(r => r.fromId === centerId && (r.label || r.surfaceAttitude))
      || rels.find(r => r.label)
      || rels[0];
    const lbl = shortLabel(preferredRel?.label || preferredRel?.surfaceAttitude || '', 8);

    const edgeTitle = rels
      .map(r => `${nodeMap.get(r.fromId)?.name || r.fromId} → ${nodeMap.get(r.toId)?.name || r.toId}: ${r.label || r.surfaceAttitude || '关系'}`)
      .join('\n');

    edgeSvgs.push(`
      <g class="arc-graph-edge ${isDirect ? 'is-direct' : 'is-bg'}" data-from="${esc(fromId)}" data-to="${esc(toId)}" opacity="${opacity}">
        <title>${esc(edgeTitle)}</title>
        <path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}"
          fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" ${dash} />
        ${lbl && isDirect ? `
          <rect x="${(lx - lbl.length * 5.6 - 5).toFixed(1)}" y="${(ly - 9).toFixed(1)}" width="${(lbl.length * 11.2 + 10).toFixed(1)}" height="18" rx="4" fill="rgba(15, 23, 42, 0.86)" stroke="rgba(148,163,184,0.22)" stroke-width="0.7"/>
          <text x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" fill="${hasOpenKnot ? '#fecaca' : '#e2e8f0'}" font-size="11">${esc(lbl)}</text>
        ` : ''}
      </g>
    `);
  }

  const nodeSvgs = [];
  for (const n of allNodes) {
    const p = pos.get(n.id);
    if (!p) continue;
    const isCenter = n.id === centerId;
    const isDirect = directNeighborIds.has(n.id);
    const matched = matchesFilter(n);
    const isDormant = n.status === 'dormant' || n.status === 'deceased';
    const opacity = !matched ? 0.22 : (isCenter ? 1 : (isDirect ? 0.98 : (p.ring === 1 ? 0.92 : 0.78)));

    let shapeHtml = '';
    const strokeCol = isCenter ? '#fef08a' : (isDormant ? '#64748b' : 'rgba(255,255,255,0.28)');
    const strokeW = isCenter ? 3 : 1.5;
    const dashAttr = isDormant ? 'stroke-dasharray="4 3"' : '';

    if (n.id === 'user') {
      shapeHtml = `<circle cx="0" cy="0" r="${isCenter ? 27 : 22}" fill="${n.color}" stroke="${strokeCol}" stroke-width="${strokeW}" ${isCenter ? 'filter="url(#arc-node-glow)"' : ''} />`;
    } else if (n.tier === 'recurring') {
      const s = isCenter ? 24 : 20;
      shapeHtml = `<polygon points="0,${-s} ${s},0 0,${s} ${-s},0" fill="${n.color}" stroke="${strokeCol}" stroke-width="${strokeW}" ${dashAttr} ${isCenter ? 'filter="url(#arc-node-glow)"' : ''} />`;
    } else if (n.tier === 'core') {
      const rw = isCenter ? 54 : 46;
      const rh = isCenter ? 34 : 28;
      shapeHtml = `<rect x="${-rw / 2}" y="${-rh / 2}" width="${rw}" height="${rh}" rx="9" fill="${n.color}" stroke="${strokeCol}" stroke-width="${strokeW}" ${dashAttr} ${isCenter ? 'filter="url(#arc-node-glow)"' : ''} />`;
    } else {
      shapeHtml = `<circle cx="0" cy="0" r="${isCenter ? 21 : 16}" fill="${n.color}" stroke="${strokeCol}" stroke-width="${strokeW}" ${dashAttr} />`;
    }

    const displayName = shortLabel(n.name, 6);
    const labelY = n.tier === 'core' || n.id === 'user' ? 4 : (n.tier === 'recurring' ? 33 : 28);
    const isInsideNode = n.id === 'user' || n.tier === 'core';
    const textFill = isInsideNode ? '#1a1410' : '#fbf7ee';
    const textHalo = isInsideNode
      ? 'pointer-events:none;'
      : 'pointer-events:none;paint-order:stroke;stroke:rgba(14,28,23,0.92);stroke-width:3px;stroke-linejoin:round;';

    nodeSvgs.push(`
      <g class="arc-graph-node ${isCenter ? 'is-center' : ''}" data-peer-id="${esc(n.id)}" transform="translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})" opacity="${opacity}" style="cursor:pointer;">
        <title>${esc(`${n.name} (${n.factionLabel} · ${n.tier}/${n.status})${n.summary ? '\n' + n.summary : ''}`)}</title>
        ${shapeHtml}
        <text x="0" y="${labelY}" text-anchor="middle" fill="${textFill}" font-size="${isCenter ? 12.5 : 11.5}" font-weight="${isCenter ? 700 : 600}" style="${textHalo}">${esc(displayName)}</text>
      </g>
    `);
  }

  const svgHtml = `
    <svg id="arc-rel-svg" class="arc-rel-svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%">
      <defs>
        <marker id="arc-arrow-norm" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
          <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#cbd5e1" />
        </marker>
        <marker id="arc-arrow-knot" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#f87171" />
        </marker>
        <marker id="arc-arrow-secret" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
          <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#c084fc" />
        </marker>
        <filter id="arc-node-glow" x="-40%" y="-40%" width="180%" height="180%">
          <feDropShadow dx="0" dy="0" stdDeviation="6" flood-color="#eab308" flood-opacity="0.65" />
        </filter>
      </defs>
      <g id="arc-rel-viewport">
        ${edgeSvgs.join('\n')}
        ${nodeSvgs.join('\n')}
      </g>
    </svg>
  `;

  return {
    svgHtml,
    centerId,
    legendItems: Array.from(factionColorMap.values()),
    nodeCount: allNodes.length,
    edgeCount: pairMap.size,
  };
}
