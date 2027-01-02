// Run against the installed view paths at each screenshot width.
async ({tab, uplink, speedtest}) => {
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

  if (tab === 'settings') {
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
  const gap = box(one('.tiles')).top - box(one('.measurement-controls')).bottom;
  check(gap >= 10, 'Measurement controls touch the live tiles');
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
  if (document.querySelector(".port-history:not([hidden])")) {
    const controls = box(one(".port-range"));
    check(controls.left >= 0 && controls.right <= innerWidth, "History range overflows");
    const ticks = [...document.querySelectorAll(".port-plot .axis-rate")];
    const graph = box(one(".port-plot svg"));
    check(ticks.length === 5, "Traffic requires five labels");
    check(ticks.every(t => box(t).left >= graph.left - 1 && /\/s$/.test(t.textContent)), "Clipped traffic label or missing units");
    check(document.querySelectorAll(".port-range button").length === 6, "Missing time range");
  }
}
