// Run against the installed view paths at each screenshot width.
async ({tab, uplink, speedtest, editing}) => {
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const check = (valid, message) => {
    if (!valid) throw new Error(tab + ' at ' + innerWidth + 'px: ' + message);
  };
  const box = element => element.getBoundingClientRect();
  const one = selector => {
    const element = document.querySelector(selector);
    check(element, 'Missing ' + selector);
    return element;
  };
  const link = one('#site link[rel=stylesheet]');
  check(link.sheet && /^[a-f0-9]{16}$/.test(new URL(link.href).searchParams.get('v')),
        'The packaged stylesheet must load under its own content revision');
  check(document.documentElement.scrollWidth <= innerWidth, 'Page overflows horizontally');

  if (editing) {
    for (const bar of document.querySelectorAll('.layout-toolbar')) {
      check(bar.scrollWidth <= bar.clientWidth + 1, 'Layout controls overflow');
      check(bar.getBoundingClientRect().width > 0, 'Invisible layout controls');
    }
    return;
  }
  if (tab === 'settings') {
    const cards = [...one('#nd-settings .nd-columns').children].map(box);
    check(cards.length === 2 && cards.every(card => card.width > 0), 'General and Display cards must be visible');
    check(Math.abs(cards[0].width - cards[1].width) <= 1, 'General and Display cards have unequal widths');
    check(cards[0].top === cards[1].top ? cards[1].left - cards[0].right >= 12 :
          cards[1].top - cards[0].bottom >= 12, 'General and Display cards are crowded');
    const refresh = one('#nd-setting-interfaceRefreshSeconds');
    check(refresh.labels.length === 1 && refresh.labels[0].textContent === 'Interface refresh',
          'Interface refresh needs its own label');
    check(!document.querySelector('#nd-setting-refreshSeconds'), 'Legacy dashboard refresh is visible');
    const fields = [...document.querySelectorAll('.nd-metric-days input')];
    check(fields.length === 4, 'All retention fields must be visible');
    const first = box(fields[0]);
    for (const field of fields) {
      const rect = box(field);
      const label = box(field.labels[0]);
      check(rect.top - label.bottom >= 4 && Math.abs(rect.left - label.left) <= 1,
            'Each retention label needs space above its aligned input');
      check(Math.abs(rect.width - first.width) < 1 && rect.width > 95, 'Uneven retention inputs');
    }
    check(innerWidth < 800 || box(fields[3]).top === first.top, 'Retention fields should share a row');
    return;
  }

  check(![...document.querySelectorAll('#nd [hidden]')].some(el => el.getClientRects().length),
        'A hidden dashboard section is visible');
  const rates = [...document.querySelectorAll('#nd .plot:not(.comparison):not(.port-plot) text.axis-rate')];
  if (rates.length) {
    const chart = box(rates[0].ownerSVGElement);
    check(rates.length === 5 && /^0 [bB]\/s$/.test(rates[0].textContent), 'Traffic baseline or tick count');
    check(rates.every(t => box(t).left >= chart.left - 1 && box(t).right <= chart.right + 1 &&
          /[bB]\/s$/.test(t.textContent)), 'Traffic label clipped or missing units');
    check(rates.slice(1).every((t,i) => box(t).bottom <= box(rates[i]).top), 'Overlapping traffic ticks');
  }
  if (document.querySelector('.usage-panel[open]')) {
    const usage = one('.usage-body');
    check(!/null|undefined/.test(usage.innerText), 'Unexpected placeholder in usage report');
    for (const table of usage.querySelectorAll('.usage-tables'))
      check(table.scrollWidth <= table.clientWidth + 1, 'Usage report requires horizontal scrolling');
  }
  const toggle = one('.headrow button.live-toggle');
  const dot = box(one('.headrow .live-toggle .dot'));
  const control = box(toggle);
  const header = box(one('.headrow'));
  check(control.left >= header.left && control.right <= header.right && control.height >= 36 &&
        dot.width >= 7 && dot.left > control.left && toggle.textContent.trim().length > 0,
        'Live control is clipped or lacks a status indicator');
  check(!document.querySelector('.headrow .split-refresh'), 'Legacy dashboard refresh is visible');
  const gap = box(one('.tiles')).top - box(one('.measurement-controls')).bottom;
  check(gap >= 10, 'Measurement controls touch the live tiles');
  const historyOpen = document.querySelector('.port-history:not([hidden])');
  const durations = ['1m', '5m', '10m', '15m', '30m', '1h', '6h', '12h', '24h', '3d', '7d', '30d'];
  const pickers = ['.rolling-ranges', '.performance-ranges'];
  if (historyOpen) pickers.push('.port-range');
  const names = new Set();
  for (const picker of pickers) {
    const field = one(picker + '.duration-select > select');
    const options = [...field.options];
    const expected = picker === '.port-range' ? durations.slice(0, 6) : durations;
    check(options.length === expected.length && options.every((option, i) => option.label === expected[i]),
          picker + ' must offer all time ranges in order');
    check(field.selectedIndex >= 0 && new Set(options.map(o => o.value)).size === options.length,
          picker + ' has missing or duplicate values');
    const name = field.getAttribute('aria-label');
    check(name && !names.has(name), picker + ' needs a distinct accessible name');
    names.add(name);
    const rect = box(field);
    const icon = box(one(picker + ' .iconx'));
    check(rect.left >= 0 && rect.right <= innerWidth && rect.height >= 32 &&
          icon.left - rect.left >= 44 && icon.right <= rect.right,
          picker + ' is hidden, clipped or crowded');
  }
  const label = one('.measurement-controls .rowx .caption');
  check(label.textContent === 'Rolling window' && box(one('.rolling-ranges')).left - box(label).right >= 5,
        'Rolling window label missing or touching its dropdown');
  const cards = [...document.querySelectorAll('.links .tile')];
  check(cards.length === (uplink ? 2 : 1), 'Wrong number of link cards');
  check(document.querySelectorAll('.health > .panel').length === (speedtest ? 2 : 1),
        'Unexpected number of router panels');
  for (const card of cards) {
    const rect = box(card);
    check(rect.height > 50 && rect.height <= 165, 'Link card has stretched vertically');
    check(innerWidth < 1000 || rect.width < innerWidth * 0.34, 'Oversized desktop link card');
  }
  for (const role of document.querySelectorAll('.portrole')) {
    const name = box(role.previousElementSibling);
    const badge = box(role);
    check(badge.left - name.right >= 5 || badge.top - name.bottom >= 4, 'Interface role touches its name');
  }
  for (const selector of ['.pingstrip', '.port-note']) {
    const style = getComputedStyle(one(selector));
    check(parseFloat(style.paddingLeft) >= 10 && parseFloat(style.paddingTop) >= 8,
          'Missing footer spacing in ' + selector);
  }
  check(one('.pingmarks').offsetWidth > 50, 'Recent ping markers are missing');
  check(one('.port-table tbody tr').cells.length === 10, 'Incomplete diagnostic counters');
  if (historyOpen) {
    const tabs = box(one('.inspector-controls .tabsx'));
    const range = box(one('.port-range'));
    check(tabs.height < 60, 'Interface history tabs wrap across rows');
    check(range.left - tabs.right >= 8 || range.top - tabs.bottom >= 8, 'Range touches history tabs');
    const ticks = [...document.querySelectorAll('.port-plot .axis-rate')];
    const graph = box(one('.port-plot svg'));
    check(ticks.length === 5, 'Traffic requires five labels');
    check(ticks.every(t => box(t).left >= graph.left - 1 && /\/s$/.test(t.textContent)), 'Clipped traffic label or missing units');
  }
}
