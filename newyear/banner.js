// Home page banner, shown only in December
import { countdown } from './time.js';

const banner = document.getElementById('newyear');

function update() {
  const now = new Date();
  banner.hidden = now.getMonth() !== 11;
  if (banner.hidden) return;
  const { left } = countdown(now);
  const unit = Object.keys(left).find(name => left[name]) ?? 'second';
  const when = new Intl.RelativeTimeFormat(i18n.lang).format(left[unit], unit);
  const text = i18n.lang === 'pl' ? `Nowy Rok już ${when}` : `New Year is ${when}`;
  const label = banner.querySelector('span');
  if (label.textContent !== text) label.textContent = text;
}
update();
setInterval(update, 1000);
