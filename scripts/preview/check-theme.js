// Switch the LuCI preference in place, with the browser still in dark mode.
async tab => {
  const doc = document.documentElement;
  const settings = tab === 'settings';
  const root = document.querySelector(settings ? '#nd-settings' : '#nd');
  const card = root.querySelector(settings ? '.cbi-section' : '.tile');
  const control = root.querySelector('select');
  const label = settings ? root.querySelector('.nd-help') : root.querySelector('.caption');
  const toggle = settings ? null : root.querySelector('.live-toggle');
  const original = doc.getAttribute('data-darkmode');
  const style = element => getComputedStyle(element);
  const check = (condition, message) => {
    if (!condition) throw new Error(tab + ' theme: ' + message);
  };
  try {
    for (const dark of [false, true]) {
      doc.dataset.darkmode = String(dark);
      await new Promise(resolve => requestAnimationFrame(resolve));
      const sheet = style(card);
      const canvas = style(document.body).backgroundColor;
      check(sheet.backgroundColor === canvas, 'panel does not match LuCI');
      check(style(control).colorScheme === (dark ? 'dark' : 'light'), 'stale form color scheme');
      check(sheet.borderTopColor !== canvas && style(label).color !== canvas, 'invisible divider or text');
      check(style(root).color === style(document.body).color, 'unexpected foreground');
      const accent = root.querySelector(settings ? '.cbi-button-apply' : '.segments [aria-pressed="true"]');
      const property = settings ? 'backgroundColor' : 'borderTopColor';
      check(style(accent)[property] === style(document.querySelector('nav a[aria-current]')).color,
            'accent differs from LuCI');
      if (!settings) {
        check(toggle, 'Live control is missing');
        const dot = style(toggle.querySelector('.dot'));
        check(dot.backgroundColor === dot.color && dot.color !== style(toggle).backgroundColor,
              'Live status dot is invisible');
        check(style(toggle).borderTopColor !== style(toggle).backgroundColor, 'Live control border is invisible');
      }
    }
  } finally {
    if (original === null) doc.removeAttribute('data-darkmode');
    else doc.setAttribute('data-darkmode', original);
  }
}
