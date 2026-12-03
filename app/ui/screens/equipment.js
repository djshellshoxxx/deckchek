// Equipment: catalog CRUD for manufacturers, products, assets, setups (with
// components) and venues via catalog-store (SQLite in the app, localStorage otherwise).

import { h, esc, formatDate } from '../dom.js';
import { icon } from '../icons.js';
import { store as defaultStore, emit } from '../state.js';
import { toast, announce } from '../live.js';
import { confirmDialog } from '../shell.js';
import { equipmentLinkRow } from '../crosslinks.js';
import { pdfButton, gatherVenueReport } from '../workflows/m6-reports.js';
import { createHumRunStore } from '../../hum-tree.js';
import { createVenueIncidentStore } from '../../venue-incidents.js';
import { createIncidentMetricStore } from '../../incident-metric-evidence.js';
import { createSupportIsolationStore } from '../../support-isolation.js';
import { newId } from '../../catalog-store.js';

const CATEGORIES = [['turntable', 'Turntable'], ['cartridge', 'Cartridge'], ['stylus', 'Stylus'], ['mixer', 'Mixer'], ['audio_interface', 'Audio interface'], ['dvs_interface', 'DVS interface'], ['media_player', 'Media player'], ['controller', 'Controller'], ['preamp', 'Phono preamp'], ['dvs_media', 'DVS / timecode media'], ['software', 'Software'], ['other', 'Other']];
const ROLES = [['turntable', 'Turntable'], ['cartridge', 'Cartridge'], ['mixer', 'Mixer'], ['interface', 'Interface'], ['dvs_interface', 'DVS interface'], ['preamp', 'Preamp'], ['media_player', 'Media player'], ['other', 'Other']];

const ENTITIES = {
  asset: { title: 'Assets', one: 'asset', icon: 'equipment', name: r => r.nickname, sub: (r, ctx) => [ctx.productName(r.productId), r.serialNumber && `S/N ${r.serialNumber}`, r.condition].filter(Boolean).join(' · '),
    blurb: 'Physical units you own or test — the thing results are tracked against.',
    fields: [{ key: 'nickname', label: 'Nickname', required: true, placeholder: 'Deck 1 — SL-1200MK7' }, { key: 'productId', label: 'Product', type: 'ref', ref: 'product' }, { key: 'serialNumber', label: 'Serial number' }, { key: 'firmware', label: 'Firmware' }, { key: 'condition', label: 'Condition', type: 'select', options: [['', '—'], ['excellent', 'Excellent'], ['good', 'Good'], ['fair', 'Fair'], ['poor', 'Poor'], ['service', 'Needs service']] }, { key: 'purchaseDate', label: 'Purchased', type: 'date' }, { key: 'installedDate', label: 'Installed', type: 'date' }, { key: 'notes', label: 'Notes', type: 'textarea' }] },
  product: { title: 'Products', one: 'product', icon: 'cartridge', name: r => [r.model, r.variant].filter(Boolean).join(' '), sub: (r, ctx) => [ctx.manufacturerName(r.manufacturerId), labelOf(CATEGORIES, r.category), r.releaseYear].filter(Boolean).join(' · '),
    blurb: 'Make/model definitions shared by many assets.',
    fields: [{ key: 'model', label: 'Model', required: true }, { key: 'manufacturerId', label: 'Manufacturer', type: 'ref', ref: 'manufacturer' }, { key: 'category', label: 'Category', type: 'select', required: true, options: CATEGORIES }, { key: 'variant', label: 'Variant' }, { key: 'revision', label: 'Revision' }, { key: 'releaseYear', label: 'Release year', type: 'number' }, { key: 'region', label: 'Region' }, { key: 'description', label: 'Description', type: 'textarea' }, { key: 'sourceUrl', label: 'Source URL', type: 'url' }] },
  manufacturer: { title: 'Manufacturers', one: 'manufacturer', icon: 'plug', name: r => r.name, sub: r => r.website || '',
    blurb: 'Brands and makers.',
    fields: [{ key: 'name', label: 'Name', required: true }, { key: 'website', label: 'Website', type: 'url' }, { key: 'notes', label: 'Notes', type: 'textarea' }] },
  setup: { title: 'Setups', one: 'setup', icon: 'link', name: r => r.name, sub: (r, ctx) => [ctx.venueName(r.venueId), `${(r.components || []).length} component(s)`].filter(Boolean).join(' · '),
    blurb: 'A signal chain: which assets are connected, in which role and position.',
    fields: [{ key: 'name', label: 'Name', required: true, placeholder: 'Club booth — left deck' }, { key: 'profile', label: 'Profile', type: 'select', options: [['', '—'], ['home', 'Home'], ['club', 'Club'], ['mobile', 'Mobile'], ['studio', 'Studio']] }, { key: 'venueId', label: 'Venue', type: 'ref', ref: 'venue' }, { key: 'supportConfigurationId', label: 'Current support description', type: 'ref', ref: 'supportConfiguration' }, { key: 'notes', label: 'Notes', type: 'textarea' }, { key: 'components', label: 'Components', type: 'components' }] },
  supportConfiguration: { title: 'Support descriptions', one: 'support description', icon: 'equipment', name: r => r.name, sub: r => [r.description, r.coupledState].filter(Boolean).join(' · '), deletable: false,
    blurb: 'Operator descriptions of what supports a deck. Assign a description to a setup; it does not measure isolation performance.',
    fields: [{ key: 'name', label: 'Name', required: true, maxLength: 200 }, { key: 'description', label: 'Description', type: 'textarea', maxLength: 5000 }, { key: 'approximateMassKg', label: 'Approximate mass (kg, operator entry)', type: 'number', min: 0, step: 'any' }, { key: 'coupledState', label: 'Coupled state (operator description)', maxLength: 200, placeholder: 'Describe how the support is coupled or decoupled' }, { key: 'notes', label: 'Notes', type: 'textarea', maxLength: 5000 }] },
  venue: { title: 'Venues', one: 'venue', icon: 'vinyl', name: r => r.name, sub: r => [r.venueType, r.city, r.country].filter(Boolean).join(' · '),
    blurb: 'Places where setups live — useful for booth vibration and hum history.',
    fields: [{ key: 'name', label: 'Name', required: true }, { key: 'venueType', label: 'Type', type: 'select', options: [['', '—'], ['club', 'Club'], ['bar', 'Bar'], ['festival', 'Festival'], ['studio', 'Studio'], ['home', 'Home'], ['other', 'Other']] }, { key: 'city', label: 'City' }, { key: 'region', label: 'Region' }, { key: 'country', label: 'Country' }, { key: 'notes', label: 'Notes', type: 'textarea' }] },
};
const ORDER = ['asset', 'product', 'manufacturer', 'setup', 'venue', 'supportConfiguration'];
function labelOf(opts, v) { return opts.find(([k]) => k === v)?.[1] || v || ''; }
const referenceCollections = entity => [...new Set(ENTITIES[entity].fields.flatMap(field => field.type === 'ref' ? [field.ref] : field.type === 'components' ? ['asset'] : []))];

export function createEquipmentScreen(section, { store = defaultStore } = {}) {
  const state = { entity: 'asset', search: '', records: {}, errors: {}, editing: null };
  let active = true, generation = 0, loadGeneration = 0;
  section.innerHTML = `
    <header class="screen-head"><div class="screen-title"><span class="screen-icon">${icon('equipment', { size: 24 })}</span><div><h1 tabindex="-1">Equipment</h1>
      <p class="lede">Your decks, cartridges, mixers, interfaces, the setups they form and the venues they live in.</p></div></div></header>
    ${store.native ? '' : '<p class="field-help" id="eq-catalog-portability">Use Data &amp; backup to export or import the separate Equipment catalog file. Imported assets can appear here before they are associated with a Devices profile; existing device-library bindings stay in place.</p>'}
    <div class="tabs" role="tablist" aria-label="Catalog type"></div>
    <div id="eq-support-status" role="status"></div>
    <div class="eq-layout">
      <section class="card eq-list" role="tabpanel" id="eq-panel">
        <div class="toolbar"><search class="search"><label for="eq-search" class="sr-only">Search</label>${icon('search', { size: 18 })}<input id="eq-search" type="search" autocomplete="off"></search><button type="button" class="btn btn-primary" id="eq-add"></button></div>
        <div id="eq-rows" aria-live="polite"></div>
      </section>
      <section class="card eq-editor" id="eq-editor" aria-label="Editor"></section>
    </div>`;
  const $ = s => section.querySelector(s);
  const tabs = $('.tabs');

  const ctx = {
    productName: id => { const p = (state.records.product || []).find(x => x.id === id); return p ? ENTITIES.product.name(p) : ''; },
    manufacturerName: id => (state.records.manufacturer || []).find(x => x.id === id)?.name || '',
    venueName: id => (state.records.venue || []).find(x => x.id === id)?.name || '',
    assetName: id => (state.records.asset || []).find(x => x.id === id)?.nickname || '',
  };

  async function loadAll() {
    const request = ++loadGeneration;
    const results = await Promise.all(ORDER.map(async entity => {
      try {
        const records = await store.list(entity);
        if (!Array.isArray(records)) throw new Error('Catalog returned invalid records.');
        return { entity, records: structuredClone(records) };
      } catch (error) { return { entity, error: error?.message || String(error) }; }
    }));
    if (!active || request !== loadGeneration) return;
    for (const result of results) {
      if (result.error) {
        state.errors[result.entity] = result.error;
        if (result.entity !== 'supportConfiguration') toast(`Could not load ${ENTITIES[result.entity].title.toLowerCase()}: ${result.error}`, { type: 'error' });
      } else { state.records[result.entity] = result.records; delete state.errors[result.entity]; }
    }
    renderTabs(); renderRows();
    if (!state.editing) renderEditor(); // a pending refresh must not discard a form's unsaved text
    refreshCatalogControls();
  }

  const collectionUnavailable = entity => Boolean(state.errors[entity]) || !Array.isArray(state.records[entity]);
  const editorUnavailable = entity => collectionUnavailable(entity) || referenceCollections(entity).some(collectionUnavailable);

  function retryCollection(entity, id) {
    const tab = state.entity;
    const button = h('button', { type: 'button', id, class: 'btn btn-secondary btn-sm', text: `Retry ${ENTITIES[entity].title.toLowerCase()}`, onclick: () => {
      if (active && state.entity === tab && button.isConnected) void loadAll();
    } });
    return button;
  }

  function refreshCatalogControls() {
    const relevant = ['supportConfiguration', 'setup'].includes(state.entity), status = $('#eq-support-status');
    status.replaceChildren();
    if (relevant) {
      status.append(h('p', { class: 'muted small', text: store.native
        ? 'Support descriptions are current operator-entered catalog context, saved in the local database. They do not establish the support used for historical measurements.'
        : 'Browser preview: support descriptions and setups are saved in this browser. Export or import them with the separate Equipment catalog file in Data & backup. Workspace JSON export does not include catalog supports or setups. Venue reports provide readable current descriptions.' }));
      const error = state.errors.supportConfiguration;
      if (error) status.append(h('p', { class: 'form-error', role: 'alert', text: `Could not load support descriptions: ${error}` }),
        retryCollection('supportConfiguration', 'eq-support-retry'));
      else if (!state.records.supportConfiguration) status.append(h('p', { text: 'Loading support descriptions…' }));
    }
    for (const entity of referenceCollections(state.entity).filter(entity => entity !== 'supportConfiguration')) {
      const error = state.errors[entity];
      if (error) status.append(h('p', { class: 'form-error', role: 'alert', text: `Could not load ${ENTITIES[entity].title.toLowerCase()}: ${error} Existing associations are kept; retry before saving.` }),
        retryCollection(entity, `eq-reference-retry-${entity}`));
      else if (collectionUnavailable(entity)) status.append(h('p', { text: `Loading ${ENTITIES[entity].title.toLowerCase()} before editing associations…` }));
    }
    $('#eq-add').disabled = Boolean(state.errors[state.entity]) || (state.entity === 'supportConfiguration' && collectionUnavailable('supportConfiguration'));
    const form = $('#eq-editor').querySelector('form');
    if (!form) return;
    for (const select of form.querySelectorAll('[data-catalog-ref]')) {
      const entity = select.dataset.catalogRef, value = select.value;
      select.replaceChildren(...refOptions(entity, value).map(([v, text]) => h('option', { value: v, text: !v && select.name === 'assetId' ? '— choose asset —' : text, selected: String(value) === String(v) ? true : null })));
      select.value = value;
      select.disabled = collectionUnavailable(entity);
    }
    form.querySelector('[type="submit"]').disabled = editorUnavailable(state.entity) || form.dataset.saving === 'true';
  }

  function renderTabs() {
    tabs.replaceChildren(...ORDER.map(e => {
      const sel = e === state.entity;
      const t = h('button', { type: 'button', role: 'tab', id: `eq-tab-${e}`, 'aria-selected': String(sel), 'aria-controls': 'eq-panel', tabindex: sel ? '0' : '-1', class: 'tab', html: `${icon(ENTITIES[e].icon, { size: 18 })}<span>${ENTITIES[e].title}</span><span class="count num">${(state.records[e] || []).length}</span>` });
      t.addEventListener('click', () => select(e));
      return t;
    }));
    $('#eq-panel').setAttribute('aria-labelledby', `eq-tab-${state.entity}`);
    const d = ENTITIES[state.entity];
    $('#eq-search').placeholder = `Search ${d.title.toLowerCase()}…`;
    $('#eq-add').innerHTML = `${icon('plus', { size: 18 })}<span>Add ${d.one}</span>`;
  }
  tabs.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const i = ORDER.indexOf(state.entity);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? ORDER.length - 1 : (i + (e.key === 'ArrowLeft' ? ORDER.length - 1 : 1)) % ORDER.length;
    select(ORDER[next]);
    tabs.querySelector('[aria-selected="true"]')?.focus();
  });

  function select(entity) { generation++; state.entity = entity; state.editing = null; state.search = ''; $('#eq-search').value = ''; renderTabs(); renderRows(); renderEditor(); refreshCatalogControls(); }

  function renderRows() {
    const d = ENTITIES[state.entity], q = state.search.trim().toLowerCase();
    const rows = (state.records[state.entity] || []).filter(r => !q || `${d.name(r)} ${d.sub(r, ctx)}`.toLowerCase().includes(q));
    const host = $('#eq-rows');
    if (state.entity !== 'supportConfiguration' && state.errors[state.entity]) {
      const entity = state.entity;
      const retry = h('button', { type: 'button', class: 'btn btn-secondary', id: 'eq-load-retry', text: `Retry ${d.title.toLowerCase()}`, onclick: () => {
        if (active && state.entity === entity && host.contains(retry)) void loadAll();
      } });
      host.replaceChildren(h('div', { class: 'empty empty-sm' },
        h('h2', { text: `${d.title} could not be loaded` }),
        h('p', { class: 'form-error', role: 'alert', text: state.errors[entity] }),
        h('p', { text: 'Your saved data has not been replaced. Retry when storage is available.' }), retry));
      return;
    }
    if (state.entity === 'supportConfiguration' && collectionUnavailable('supportConfiguration')) {
      host.replaceChildren(h('p', { text: state.errors.supportConfiguration ? 'Support descriptions could not be loaded.' : 'Loading support descriptions…' }));
      return;
    }
    if (!rows.length) {
      host.innerHTML = q
        ? `<div class="empty empty-sm">${icon('search', { size: 32 })}<h2>No matches</h2><p>Nothing in ${esc(d.title.toLowerCase())} matches “${esc(state.search)}”.</p></div>`
        : `<div class="empty">${icon(d.icon, { size: 48 })}<h2>No ${esc(d.title.toLowerCase())} yet</h2><p>${esc(d.blurb)}</p><button type="button" class="btn btn-primary" data-add>${icon('plus', { size: 18 })}<span>Add ${esc(d.one)}</span></button></div>`;
      host.querySelector('[data-add]')?.addEventListener('click', () => edit(null));
      return;
    }
    const list = h('ul', { class: 'record-list', role: 'list' });
    rows.forEach(r => {
      const li = h('li', { class: `record ${state.editing?.id === r.id ? 'selected' : ''}` });
      const open = h('button', { type: 'button', class: 'record-main', 'aria-current': state.editing?.id === r.id ? 'true' : null, html: `<strong>${esc(d.name(r) || '(unnamed)')}</strong><span class="muted small">${esc(d.sub(r, ctx) || '—')}</span>` });
      open.addEventListener('click', () => edit(r));
      li.append(open);
      if (d.deletable !== false) {
        const del = h('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-danger-ghost', 'aria-label': `Delete ${d.name(r)}`, html: icon('trash', { size: 18 }) });
        del.addEventListener('click', () => remove(r)); li.append(del);
      }
      list.append(li);
    });
    host.replaceChildren(h('p', { class: 'muted small list-count', text: `${rows.length} ${rows.length === 1 ? d.one : d.title.toLowerCase()}` }), list);
  }

  function edit(record) {
    if (state.errors[state.entity] || (state.entity === 'supportConfiguration' && collectionUnavailable('supportConfiguration'))) return;
    generation++; state.editing = record ? structuredClone(record) : {}; renderRows(); renderEditor(); refreshCatalogControls(); section.querySelector('#eq-editor input, #eq-editor select')?.focus();
  }

  function refOptions(entity, selected = '') {
    let rows = state.records[entity] || [];
    if (entity === 'supportConfiguration') rows = rows.filter(r => r.deckPositionId == null || r.deckPositionId === state.editing?.deckPositionId || r.id === selected);
    const options = [['', '— none —'], ...rows.map(r => [r.id, ENTITIES[entity].name(r)])];
    if (selected && !options.some(([id]) => id === selected)) options.push([selected, `Assigned ${ENTITIES[entity].one} ${collectionUnavailable(entity) ? 'unavailable' : 'not found in this catalog'}`]);
    return options;
  }

  function fieldEl(f, value) {
    const id = `eq-f-${f.key}`;
    const wrap = h('label', { class: `field ${f.type === 'textarea' || f.type === 'components' ? 'field-wide' : ''}`, for: id }, h('span', { class: 'field-label', text: `${f.label}${f.required ? ' *' : ''}` }));
    let input;
    if (f.type === 'select' || f.type === 'ref') {
      input = h('select', { id, name: f.key, required: f.required || null, 'data-catalog-ref': f.type === 'ref' ? f.ref : null, disabled: f.type === 'ref' && collectionUnavailable(f.ref) });
      (f.type === 'ref' ? refOptions(f.ref, value) : f.options).forEach(([v, t]) => input.append(h('option', { value: v, text: t, selected: String(value ?? '') === String(v) ? true : null })));
    } else if (f.type === 'textarea') input = h('textarea', { id, name: f.key, rows: 3, maxlength: f.maxLength }, value ?? '');
    else input = h('input', { id, name: f.key, type: f.type || 'text', value: value ?? '', required: f.required || null, placeholder: f.placeholder || null, maxlength: f.maxLength, min: f.min, step: f.step });
    wrap.append(input);
    return wrap;
  }

  function componentsEditor(components) {
    const box = h('fieldset', { class: 'components field-wide' }, h('legend', { class: 'field-label', text: 'Components' }));
    const list = h('div', { class: 'component-rows' });
    const addRow = c => {
      const row = h('div', { class: 'component-row' });
      const role = h('select', { 'aria-label': 'Role', name: 'role' }); ROLES.forEach(([v, t]) => role.append(h('option', { value: v, text: t, selected: c.role === v ? true : null })));
      const asset = h('select', { 'aria-label': 'Asset', name: 'assetId', required: true, 'data-catalog-ref': 'asset', disabled: collectionUnavailable('asset') }); refOptions('asset', c.assetId).forEach(([v, t]) => asset.append(h('option', { value: v, text: v ? t : '— choose asset —', selected: c.assetId === v ? true : null })));
      const pos = h('input', { 'aria-label': 'Position', name: 'position', placeholder: 'Position (e.g. left)', value: c.position || '' });
      const del = h('button', { type: 'button', class: 'btn btn-ghost btn-icon', 'aria-label': 'Remove component', html: icon('minus', { size: 16 }), onclick: () => { row.remove(); } });
      row.dataset.id = c.id || '';
      row.append(role, asset, pos, del);
      list.append(row);
    };
    (components || []).forEach(addRow);
    if ((components || []).some(component => component.settingsSnapshotId)) box.append(h('p', { class: 'muted small', text: 'Replacing a component asset clears only its saved settings association. Existing snapshot records are retained.' }));
    const add = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', html: `${icon('plus', { size: 16 })}<span>Add component</span>` });
    add.addEventListener('click', () => { addRow({}); list.lastElementChild?.querySelector('select')?.focus(); });
    if (!collectionUnavailable('asset') && !state.records.asset.length) box.append(h('p', { class: 'muted small', text: 'Add assets first, then attach them here.' }));
    box.append(list, add);
    return box;
  }

  function renderEditor() {
    const host = $('#eq-editor'), d = ENTITIES[state.entity];
    if (!state.editing) {
      host.innerHTML = `<div class="empty empty-sm">${icon('edit', { size: 36 })}<h2>Select a record</h2><p>Choose an item to edit, or add a new ${esc(d.one)}.</p></div>`;
      return;
    }
    const entity = state.entity, r = structuredClone(state.editing), isNew = !r.id;
    let draftId = r.id;
    const form = h('form', { class: 'editor-form', novalidate: true });
    form.append(h('h2', { class: 'card-title', text: isNew ? `New ${d.one}` : `Edit ${d.name(r) || d.one}` }));
    const grid = h('div', { class: 'field-grid' });
    d.fields.forEach(f => grid.append(f.type === 'components' ? componentsEditor(r.components) : fieldEl(f, r[f.key])));
    form.append(grid);
    if (entity === 'supportConfiguration') form.append(h('p', { class: 'muted small', text: 'New descriptions are reusable and start without a deck-position binding. Existing layer structure and position bindings are preserved by descriptive edits.' }));
    if (r.updatedAt || r.createdAt) form.append(h('p', { class: 'muted small', text: `Created ${formatDate(r.createdAt)}${r.updatedAt ? ` · updated ${formatDate(r.updatedAt)}` : ''}` }));
    const err = h('p', { class: 'form-error', role: 'alert' });
    const cancel = h('button', { type: 'button', class: 'btn btn-secondary', text: 'Cancel', onclick: () => { generation++; state.editing = null; renderRows(); renderEditor(); } });
    const save = h('button', { type: 'submit', class: 'btn btn-primary', html: `${icon('check', { size: 18 })}<span>${isNew ? 'Create' : 'Save changes'}</span>` });
    if (state.entity === 'asset' && !isNew) {
      // M6 cross-links: a cartridge opens its stylus page and wear map, DVS media its wear map, an interface the latency tuner.
      const category = (state.records.product || []).find(p => p.id === r.productId)?.category;
      const links = equipmentLinkRow(r, category);
      if (links) form.append(h('div', { class: 'eq-links' }, h('span', { class: 'field-label', text: 'Related tools' }), links));
    }
    if (state.entity === 'venue' && !isNew) {
      form.append(h('div', { class: 'eq-links' }, h('span', { class: 'field-label', text: 'Venue report' }),
        pdfButton(h, { id: 'eq-venue-pdf', kind: 'venue', label: 'Venue report (PDF)', icon: icon('download', { size: 16 }), getData: () => gatherVenueReport({ catalog: store, humStore: createHumRunStore(), incidentStore: createVenueIncidentStore({ catalog: store }), metricStore: createIncidentMetricStore(), isolationStore: createSupportIsolationStore({ catalog: store }), venueId: r.id }) })));
    }
    form.append(err, h('div', { class: 'form-actions' }, cancel, save));
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (save.disabled || editorUnavailable(entity) || !active || state.entity !== entity || !host.contains(form)) return;
      const owner = generation;
      const owns = () => active && generation === owner && state.entity === entity && host.contains(form);
      // Keep booth/position/support context, legacy keys and component settings snapshots.
      const record = entity === 'setup' ? structuredClone(r) : { ...(r.id ? { id: r.id } : {}) };
      for (const f of d.fields) {
        if (f.type === 'components') continue;
        const el = form.elements[f.key]; let v = el.value.trim();
        if (f.required && !v) { err.textContent = `${f.label} is required.`; el.setAttribute('aria-invalid', 'true'); el.focus(); return; }
        el.removeAttribute('aria-invalid');
        record[f.key] = v === '' ? null : f.type === 'number' ? Number(v) : v;
      }
      if (entity === 'setup') {
        const rows = [...form.querySelectorAll('.component-row')];
        const missing = rows.find(row => !row.querySelector('[name="assetId"]').value);
        if (missing) { err.textContent = 'Each component needs an asset.'; missing.querySelector('[name="assetId"]').focus(); return; }
        record.components = rows.map(row => {
          const previous = (r.components || []).find(component => component.id === row.dataset.id);
          const component = { ...structuredClone(previous || {}), ...(row.dataset.id ? { id: row.dataset.id } : {}), role: row.querySelector('[name="role"]').value, assetId: row.querySelector('[name="assetId"]').value, position: row.querySelector('[name="position"]').value.trim() || null };
          if (previous && component.assetId !== previous.assetId && previous.settingsSnapshotId != null) component.settingsSnapshotId = null;
          return component;
        });
      }
      record.id = draftId ||= newId();
      state.editing = structuredClone(record);
      save.disabled = true; form.dataset.saving = 'true'; err.textContent = '';
      let saved = null;
      try {
        saved = await store.upsert(entity, structuredClone(record));
        emit('catalog');
        if (!owns()) return;
        if (!await reload(entity, owns)) return;
        generation++; state.editing = saved ? structuredClone(saved) : null;
        renderTabs(); renderRows(); renderEditor();
        refreshCatalogControls();
        toast(`${d.one[0].toUpperCase() + d.one.slice(1)} ${isNew ? 'created' : 'saved'}.`, { type: 'success' });
      } catch (error) {
        if (!owns()) return;
        if (saved) {
          // Persisted successfully: retain the returned id so another edit cannot create a duplicate.
          generation++; state.editing = structuredClone(saved); renderEditor(); refreshCatalogControls();
          host.querySelector('.form-error').textContent = `Saved, but the catalog list could not be refreshed: ${error?.message || error}`;
        } else { err.textContent = `Could not save: ${error?.message || error}`; form.dataset.saving = 'false'; refreshCatalogControls(); }
      }
    });
    host.replaceChildren(form);
  }

  async function reload(entity, owns) {
    const records = await store.list(entity);
    if (!owns()) return false;
    if (!Array.isArray(records)) throw new Error('Catalog returned invalid records.');
    ++loadGeneration; state.records[entity] = structuredClone(records); delete state.errors[entity];
    return true;
  }

  async function remove(r) {
    const entity = state.entity, owner = generation, d = ENTITIES[entity];
    const owns = () => active && generation === owner && state.entity === entity;
    const ok = await confirmDialog({ title: `Delete ${d.one}?`, body: `“${d.name(r)}” will be removed from your catalog. Saved results keep their measurements. This cannot be undone.` });
    if (!ok) return;
    try {
      await store.remove(entity, r.id);
      if (!await reload(entity, owns)) return;
      if (state.editing?.id === r.id) state.editing = null;
      renderTabs(); renderRows(); renderEditor();
      announce(`${d.name(r)} deleted`);
      toast(`Deleted ${d.name(r)}.`);
      emit('catalog');
    } catch (error) { if (owns()) toast(`Delete failed: ${error?.message || error}`, { type: 'error' }); }
  }

  $('#eq-search').addEventListener('input', e => { state.search = e.target.value; renderRows(); });
  $('#eq-add').addEventListener('click', () => edit(null));
  renderTabs(); renderRows(); renderEditor(); refreshCatalogControls(); loadAll();

  return {
    onShow: () => {
      active = true; generation++;
      renderEditor(); refreshCatalogControls();
      loadAll();
      document.getElementById('inspector-title').textContent = 'About equipment';
      document.getElementById('inspector-body').innerHTML = `<div class="inspect"><p>Results are tied to an <strong>asset</strong> so you can track a deck over time. Products and manufacturers describe what an asset is; setups describe how assets are wired together.</p><h3>Storage</h3><p>${store.native ? 'Saved in the local DeckChek database on this computer.' : 'Browser preview: saved in this browser only.'}</p></div>`;
    },
    onHide: () => { active = false; generation++; loadGeneration++; },
    onEscape: () => { if (state.editing) { generation++; state.editing = null; renderRows(); renderEditor(); return true; } return false; },
  };
}
