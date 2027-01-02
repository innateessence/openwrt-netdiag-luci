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
    const overview = one('#nd-settings .nd-settings-overview');
    const cards = [...overview.children].map(box);
    check(cards.length === 2 && cards.every(card => card.width > 0), 'General and Display cards must be visible');
    check(Math.abs(cards[0].left - cards[1].left) <= 1 && Math.abs(cards[0].right - cards[1].right) <= 1,
          'General and Display cards must align');
    const cardGap = cards[1].top - cards[0].bottom;
    check(cardGap >= 12 && cardGap <= 24, 'General and Display cards need consistent spacing');
    const display = one('#nd-settings .nd-display-grid');
    const choices = [...display.querySelectorAll('select')];
    check(choices.length === 9, 'All ordinary Display choices must be visible');
    const controls = choices.map(box);
    for (const [index, choice] of choices.entries()) {
      const label = box(choice.labels[0]), control = controls[index];
      check(control.width >= 132 && control.left - label.right >= 7 && control.right <= cards[1].right,
            'A Display control is clipped or crowded');
    }
    const half = Math.ceil(controls.length / 2);
    if (controls[half].left > controls[0].left) {
      check(controls.slice(half).every((control, index) => Math.abs(control.top - controls[index].top) <= 1),
            'Display choices must align across columns');
    } else {
      check(controls.every((control, index) => index === 0 ||
            Math.abs(control.left - controls[0].left) <= 1 && control.top > controls[index - 1].bottom),
            'Display choices must align in a single column');
    }
    const rateFields = [...one('#nd-settings .nd-rate-grid').querySelectorAll('.nd-rate-field')];
    const rateNames = ['Traffic', 'Link speed'];
    check(rateFields.length === rateNames.length, 'Traffic and Link speed controls must both be visible');
    for (const [index, group] of rateFields.entries()) {
      const name = rateNames[index];
      const selected = [...group.querySelectorAll('select')];
      check(selected.length === 2 && selected.map(select => select.getAttribute('aria-label')).join(', ') ===
            `${name} format, ${name} scale`, `${name} needs labeled Format and Scale controls`);
      const [format, scale] = selected.map(box);
      const bounds = box(group);
      check(format.width >= 128 && scale.width >= 74 && Math.abs(format.top - scale.top) <= 1 &&
            format.left >= bounds.left && scale.left - format.right >= 6 && scale.right <= bounds.right,
            `${name} controls are clipped or crowded`);
      const preview = group.querySelector('output');
      check(preview?.textContent.startsWith('Example ') && box(preview).bottom < format.top, `${name} example must be visible`);
    }
    const [traffic, link] = rateFields.map(box);
    check(link.left >= traffic.right - 1 || link.top >= traffic.bottom - 1, 'Rate controls overlap');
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
  if (document.querySelector('.usage-panel .usage-body')?.getClientRects().length) {
    const usage = one('.usage-body');
    check(!/null|undefined/.test(usage.innerText), 'Unexpected placeholder in usage report');
    for (const table of usage.querySelectorAll('.usage-table'))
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
  check(!document.querySelector('.port-history'), 'Duplicate interface inspector');
  const durations = ['1m', '5m', '10m', '15m', '30m', '1h', '6h', '12h', '24h', '3d', '7d', '30d'];
  const pickers = ['.rolling-ranges', '.performance-ranges', '.reach-range', '.dns-range'];
  const names = new Set();
  for (const picker of pickers) {
    const field = one(picker + '.duration-select > select');
    const options = [...field.options];
    const expected = durations;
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
  check(one('.measurement-controls .title').textContent === 'Health summary', 'Missing summary heading');
  const visibleTabs = [...document.querySelectorAll('.metric-bar button:not([hidden])')];
  check(visibleTabs.length >= 2 && visibleTabs.length <= 5, 'Wrong Performance group');
  check(visibleTabs.every(tab => box(tab).width && box(tab).top === box(visibleTabs[0]).top),
        'Performance tabs are clipped or wrap across rows');
  check(!one('.port-note').textContent.includes('Counters per sample'), 'Verbose table footer');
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
  {
    const style = getComputedStyle(one('.port-note'));
    check(parseFloat(style.paddingLeft) >= 10 && parseFloat(style.paddingTop) >= 8,
          'Missing footer spacing in .port-note');
  }
  for (const selector of ['.connectivity', '.usage-body', '.reach', '.resolver']) {
    const section = one(selector);
    check(section.scrollWidth <= section.clientWidth + 1, selector + ' content overflows');
  }
  const head = one('.reliability-head');
  check(getComputedStyle(head).position !== 'fixed' && box(head).top >= box(one('.connectivity')).top,
        'Connectivity header has escaped its panel');
  for (const selector of ['.reach', '.resolver']) {
    const strip = one(selector + ' .probe-track');
    check(strip.offsetWidth > 100 && strip.children.length === Math.min(30, Number(one(selector + ' select').value)), selector + ' history missing');
    const panel = box(one(selector));
    for (const cell of one(selector).querySelectorAll('.probe-row .probe-grid > span')) {
      check(box(cell).right <= panel.right && cell.scrollWidth <= cell.clientWidth + 1,
            'Clipped target reading ' + cell.textContent);
    }
  }
  check(one('.port-table tbody tr').cells.length === 10, 'Incomplete diagnostic counters');
}
