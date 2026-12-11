// Payer Portal: the insurer's website. A provider office signs in to verify eligibility and benefits, ask for an
// authorization and follow its status; the insurer's staff sign in to the review workbench (docs/PAYER.md 5.6).
// Each side sees only its own work. Members are shown by number. Insurer names are made up; rules, codes and
// prices come from the public files you loaded.
import { h, clear, initApp } from '/shared/ui.js';
import { api } from '/shared/fhir.js';
import { payerBench, PAYER_QUEUES } from '/shared/insurance.js';
import { homePage, eligibilityPage, resultsPage, memberPage, statusPage, authPage, createPage } from '/payer/portal.js';

const root = document.getElementById('app');
const PAGES = { home: 'Action required', eligibility: 'Eligibility and benefits', results: 'Member search results', member: 'Eligibility details', create: 'Create authorization', status: 'Authorization status', auth: 'Authorization' };
const shell = await initApp({ app: 'payer', crumbs: { app: 'Payer', home: 'home', names: { bench: 'Review workbench', ...PAGES, ...Object.fromEntries(PAYER_QUEUES) } } });
const isQueue = (id) => id === 'bench' || PAYER_QUEUES.some(([q]) => q === id);
async function render() {
  const [page = 'home', a, b] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent); const route = page || 'home';
  let home = { side: 'insurer', groups: [], total: 0, provider: null }; let kids;
  try {
    home = await api.get('/api/ins/portal/home');
    if (isQueue(route)) kids = home.side === 'hospital' ? [h('div', { class: 'card empty', testid: 'payer-error' }, 'The review workbench belongs to the insurer.')] : [h('div', { class: 'page-head' }, h('h1', {}, 'Review workbench')), h('p', { class: 'syn', testid: 'bench-note' }, 'You see only what the hospital sent. Patients are shown by number.'), ...(await payerBench(render, route === 'bench' ? null : route))];
    else if (route === 'eligibility') kids = await eligibilityPage(render);
    else if (route === 'results') kids = await resultsPage();
    else if (route === 'member' && a) kids = await memberPage(a, b, render);
    else if (route === 'status') kids = await statusPage(a, b, render, home.side);
    else if (route === 'auth' && a) kids = await authPage(a, b === 'sent');
    else if (route === 'create') kids = home.side === 'insurer' ? [h('div', { class: 'card empty', testid: 'payer-error' }, 'Requests are created by the provider office.')] : await createPage(home, render);
    else kids = await homePage(home);
  } catch (err) { kids = [h('div', { class: 'card empty', testid: 'payer-error' }, err.message)]; }
  const link = (id, label, count) => h('a', { href: `#/${id}`, testid: `nav-${id}`, 'aria-label': label, 'aria-current': (id === 'bench' ? isQueue(route) : id === route || (id === 'eligibility' && ['results', 'member'].includes(route)) || (id === 'status' && route === 'auth')) ? 'page' : undefined }, label, count ? h('span', { class: 'badge warn', style: 'margin-left:0.375rem' }, String(count)) : null);
  const nav = [link('home', 'Action required', home.total), link('eligibility', 'Eligibility and benefits'), home.side !== 'insurer' ? link('create', 'Create authorization') : null, link('status', 'Authorization status'), home.side !== 'hospital' ? link('bench', 'Review workbench') : null];
  clear(root).append(h('div', { class: 'topbar' }, h('span', { class: 'appname' }, 'Payer'), home.provider && home.side !== 'insurer' ? h('span', { class: 'muted small', testid: 'payer-provider', style: 'margin-left:0.75rem' }, `Provider NPI ${home.provider.npi}`) : null, h('span', { class: 'spacer' }), shell.themeToggle, shell.roleSelect),
    h('div', { class: 'pshell' }, h('nav', { class: 'wrap', 'aria-label': 'Payer portal', testid: 'payer-nav' }, nav), h('main', { class: 'content' }, ...kids)));
}
window.addEventListener('hashchange', render);
render();
