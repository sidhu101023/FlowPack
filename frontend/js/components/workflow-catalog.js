/**
 * Reusable Workflow Catalog Components
 * Shared by Workflow Library and My Workflows pages:
 * - WorkflowSearch
 * - WorkflowCategoryFilters
 * - WorkflowCard
 * - WorkflowDetailsPanel
 * - EmptyState / LoadingState
 */
import { escHtml, icons } from '../services/api.js';

export function getWorkflowIcon(kind, id = '') {
  if (id.includes('college') || kind === 'folder') return icons.graduationCap;
  if (kind === 'code') return icons.code;
  if (kind === 'file-text') return icons.fileText;
  if (kind === 'layers') return icons.layers;
  return icons.workflow;
}

export function formatWorkflowSubtitle(wf) {
  const parts = [];
  if (wf.author) parts.push(wf.author);
  if (wf.category) parts.push(wf.category);
  return parts.join(' • ') || 'Agentic Workflow';
}

export function deriveSupportedCategories(workflows = []) {
  const categories = new Set(['All']);
  const hasPopular = workflows.some((w) => w.verified || w.installedMeta?.lastRunAt);
  if (hasPopular) categories.add('Popular');
  for (const wf of workflows) {
    const cat = String(wf.category || '').trim();
    if (cat) categories.add(cat);
  }
  return [...categories];
}

export function filterWorkflowsList(workflows = [], { search = '', category = 'All' } = {}) {
  const q = search.trim().toLowerCase();
  return workflows.filter((wf) => {
    if (category && category !== 'All') {
      if (category === 'Popular') {
        if (!(wf.verified || wf.installedMeta?.lastRunAt)) return false;
      } else if (String(wf.category || '').trim() !== category) {
        return false;
      }
    }
    if (!q) return true;
    const haystack = [
      wf.name,
      wf.description,
      wf.category,
      wf.author,
      ...(Array.isArray(wf.whatItDoes) ? wf.whatItDoes : []),
      ...(Array.isArray(wf.tags) ? wf.tags : [])
    ].join(' ').toLowerCase();
    return haystack.includes(q);
  });
}

export function renderWorkflowSearch(searchValue = '') {
  return `
    <div class="catalog-search-wrap">
      <span class="catalog-search-icon" aria-hidden="true">${icons.search}</span>
      <input
        type="search"
        class="catalog-search-input"
        id="catalog-search-input"
        value="${escHtml(searchValue)}"
        placeholder="Search workflows..."
        aria-label="Search workflows"
        autocomplete="off"
      />
      ${searchValue ? `
        <button type="button" class="catalog-search-clear" data-catalog-action="clear-search" title="Clear search" aria-label="Clear search">
          ${icons.close}
        </button>
      ` : ''}
    </div>
  `;
}

export function renderWorkflowCategoryFilters(categories = [], activeCategory = 'All') {
  return `
    <div class="catalog-filters" role="tablist" aria-label="Workflow categories">
      ${categories.map((cat) => `
        <button
          type="button"
          role="tab"
          aria-selected="${activeCategory === cat}"
          class="catalog-filter-pill ${activeCategory === cat ? 'active' : ''}"
          data-catalog-action="set-category"
          data-category="${escHtml(cat)}"
        >${escHtml(cat)}</button>
      `).join('')}
    </div>
  `;
}

export function renderWorkflowCard(wf, { mode = 'library', selected = false, busyId = null } = {}) {
  const isBusy = busyId === wf.id;
  const subtitle = formatWorkflowSubtitle(wf);
  const iconSvg = getWorkflowIcon(wf.icon, wf.id);

  let actionsHtml = '';
  if (mode === 'library') {
    if (wf.isInstalled) {
      actionsHtml = `
        <button type="button" class="wf-card-btn wf-card-btn-installed" data-catalog-action="open-installed" data-workflow-id="${escHtml(wf.id)}" title="Already installed — open in My Workflows">
          ${icons.checkCircle}
          <span>Installed</span>
        </button>
      `;
    } else {
      const btnCls = selected ? 'wf-card-btn-selected-install' : 'wf-card-btn-glass';
      const label = selected ? 'Install Workflow' : 'Install';
      actionsHtml = `
        <button type="button" class="wf-card-btn ${btnCls}" data-catalog-action="install" data-workflow-id="${escHtml(wf.id)}" ${isBusy ? 'disabled' : ''}>
          ${isBusy ? '<span class="spinner"></span>' : icons.download}
          <span>${isBusy ? 'Installing…' : label}</span>
        </button>
      `;
    }
  } else {
    actionsHtml = `
      <button type="button" class="wf-card-btn wf-card-btn-glass" data-catalog-action="permission" data-workflow-id="${escHtml(wf.id)}">
        ${icons.shield}
        <span>Permission</span>
      </button>
      <button type="button" class="wf-card-btn wf-card-btn-use" data-catalog-action="use" data-workflow-id="${escHtml(wf.id)}" ${isBusy ? 'disabled' : ''}>
        ${isBusy ? '<span class="spinner"></span>' : icons.play}
        <span>Use</span>
      </button>
    `;
  }

  return `
    <article
      class="wf-catalog-card ${selected ? 'selected' : ''}"
      data-catalog-card="${escHtml(wf.id)}"
      tabindex="0"
      role="button"
      aria-pressed="${selected}"
      aria-label="${escHtml(wf.name)}"
    >
      <div class="wf-card-top">
        <span class="wf-card-icon-box" aria-hidden="true">${iconSvg}</span>
        <div class="wf-card-title-group">
          <h2 class="wf-card-title">${escHtml(wf.name)}</h2>
          <div class="wf-card-subtitle">${escHtml(subtitle)}</div>
        </div>
      </div>

      <p class="wf-card-desc">${escHtml(wf.description || 'Agentic local workflow with sandboxed permissions.')}</p>

      <div class="wf-card-actions">${actionsHtml}</div>
    </article>
  `;
}

export function renderCatalogEmptyState({ mode = 'library', hasFilter = false } = {}) {
  if (hasFilter) {
    return `
      <div class="glass-panel catalog-empty-state">
        <strong style="font-size:15px;">No workflows match your filters</strong>
        <p class="text-secondary" style="max-width:360px;">Try clearing your search query or switching back to the All category.</p>
        <button type="button" class="btn btn-outline btn-sm" data-catalog-action="reset-filters">Clear search &amp; filters</button>
      </div>
    `;
  }
  return `
    <div class="glass-panel catalog-empty-state">
      <strong style="font-size:15px;">${mode === 'my-workflows' ? 'No installed workflows yet' : 'No workflows available'}</strong>
      <p class="text-secondary" style="max-width:380px;">${mode === 'my-workflows'
        ? 'Browse the Workflow Library to review permissions and install a workflow.'
        : 'All workflows are currently unavailable or could not be loaded.'}</p>
      ${mode === 'my-workflows' ? '<a class="btn btn-solid-blue btn-sm" href="/library">Browse Workflow Library</a>' : ''}
    </div>
  `;
}

export function renderCatalogLoadingState() {
  return `
    <div class="glass-panel catalog-empty-state">
      <span class="spinner" style="width:22px;height:22px;"></span>
      <span class="text-secondary">Loading workflows from FlowPack backend…</span>
    </div>
  `;
}

function buildPermissionBullets(wf) {
  const perms = wf.installedMeta?.approvedGrants || wf.permissions || {};
  const readPaths = perms.READ || perms.readPaths || [];
  const writePaths = perms.WRITE || perms.writePaths || [];
  const deletePaths = perms.ALLOWED_DELETE_PREFIXES || perms.deletePaths || [];
  const bullets = [];

  if (readPaths.length) bullets.push(`File Read in <code>${escHtml(readPaths.join(', '))}</code>`);
  if (writePaths.length) bullets.push(`File Write in <code>${escHtml(writePaths.join(', '))}</code>`);
  if (deletePaths.length) bullets.push(`Recoverable Delete in <code>${escHtml(deletePaths.join(', '))}</code>`);
  if (perms.requireApprovalForOverwrite !== false || perms.requireApprovalForDelete !== false) {
    bullets.push('Interactive approval gate before overwrite or delete.');
  }
  if (perms.actionPermissions) {
    const allowed = Object.entries(perms.actionPermissions)
      .filter(([, ok]) => ok === true)
      .map(([k]) => k.replaceAll('_', ' '));
    if (allowed.length) bullets.push(`Actions: ${escHtml(allowed.join(', '))}`);
  }
  return bullets.length ? bullets : ['Sandboxed workspace permissions declared at install.'];
}

export function renderWorkflowDetailsPanel(wf, { mode = 'library', busyId = null } = {}) {
  if (!wf) {
    return `
      <div class="wf-details-panel-header">
        <h2 class="wf-details-panel-title">Workflow Details</h2>
      </div>
      <div class="wf-details-panel-scroll">
        <p class="text-secondary">Select a workflow card to inspect its audience, execution steps, and required permissions.</p>
      </div>
    `;
  }

  const iconSvg = getWorkflowIcon(wf.icon, wf.id);
  const subParts = [];
  if (wf.author) subParts.push(wf.author);
  if (wf.verified === true) subParts.push('Verified Workflow');
  else if (wf.category) subParts.push(wf.category);

  const howItWorks = Array.isArray(wf.whatItDoes) && wf.whatItDoes.length
    ? wf.whatItDoes
    : (Array.isArray(wf.stepsTemplate) ? wf.stepsTemplate.map((s) => `${s.title}${s.subtitle ? `: ${s.subtitle}` : ''}`) : []);

  const permBullets = buildPermissionBullets(wf);
  const hasDocs = Boolean(wf.description || howItWorks.length || wf.sourceFile);
  const isBusy = busyId === wf.id;

  let primaryBtnHtml = '';
  if (mode === 'library') {
    if (wf.isInstalled) {
      primaryBtnHtml = `
        <button type="button" class="wf-details-primary-btn" data-details-action="open-installed" data-workflow-id="${escHtml(wf.id)}">
          ${icons.checkCircle}
          <span>Installed — Open in My Workflows</span>
        </button>
      `;
    } else {
      primaryBtnHtml = `
        <button type="button" class="wf-details-primary-btn" data-details-action="install" data-workflow-id="${escHtml(wf.id)}" ${isBusy ? 'disabled' : ''}>
          ${isBusy ? '<span class="spinner"></span>' : icons.download}
          <span>${isBusy ? 'Installing…' : 'Install Workflow'}</span>
        </button>
      `;
    }
  } else {
    primaryBtnHtml = `
      <button type="button" class="wf-details-primary-btn" data-details-action="use" data-workflow-id="${escHtml(wf.id)}" ${isBusy ? 'disabled' : ''}>
        ${isBusy ? '<span class="spinner"></span>' : icons.play}
        <span>Use Workflow</span>
      </button>
    `;
  }

  return `
    <div class="wf-details-panel-header">
      <h2 class="wf-details-panel-title">Workflow Details</h2>
    </div>

    <div class="wf-details-panel-scroll">
      <div class="wf-details-identity">
        <span class="wf-details-icon-box" aria-hidden="true">${iconSvg}</span>
        <div>
          <div class="wf-details-name">${escHtml(wf.name)}</div>
          <div class="wf-details-sub">${escHtml(subParts.join(' • '))}</div>
        </div>
      </div>

      <div class="wf-details-section">
        <div class="wf-details-label">FOR WHOM IT IS USEFUL</div>
        <p class="wf-details-copy">${escHtml(wf.description || 'Designed for structured local file automation inside FlowPack.')}</p>
      </div>

      <div class="wf-details-section">
        <div class="wf-details-label">HOW IT WORKS</div>
        ${howItWorks.length
          ? `<ol class="wf-details-steps">${howItWorks.map((step) => `<li>${escHtml(step)}</li>`).join('')}</ol>`
          : '<p class="wf-details-copy">Adaptive steps are generated at runtime.</p>'}
      </div>

      <div class="wf-details-section">
        <div class="wf-details-label">PERMISSIONS REQUIRED</div>
        <ul class="wf-details-perms">
          ${permBullets.map((line) => `<li>${line}</li>`).join('')}
        </ul>
      </div>
    </div>

    <div class="wf-details-footer">
      ${primaryBtnHtml}
      <button type="button" class="wf-details-doc-link" data-details-action="docs" data-workflow-id="${escHtml(wf.id)}" ${hasDocs ? '' : 'disabled'}>
        View Documentation
      </button>
    </div>
  `;
}
