// Home page banner, shown only in December: Wigilia (24 December) first, then New Year
import { timeLeft } from './time.js';

const banner = document.getElementById('newyear');
const label = banner.querySelector('span');

function message(now) {
  const pl = i18n.lang === 'pl';
  const day = now.getDate(), year = now.getFullYear();
  if (day >= 24 && day <= 26) return pl ? 'Wesołych Świąt!' : 'Merry Christmas!';
  const wigilia = day < 24;
  const left = timeLeft(now, wigilia ? new Date(year, 11, 24) : new Date(year + 1, 0, 1));
  const unit = Object.keys(left).find(name => left[name]);
  const when = new Intl.RelativeTimeFormat(i18n.lang).format(left[unit], unit);
  if (wigilia) return pl ? `Wigilia już ${when}` : `Christmas Eve is ${when}`;
  return pl ? `Nowy Rok już ${when}` : `New Year is ${when}`;
}

function update() {
  const now = new Date();
  banner.hidden = now.getMonth() !== 11;
  if (banner.hidden) return;
  // Only the New Year message links to the New Year countdown
  if (now.getDate() > 26) banner.href = './newyear/';
  else banner.removeAttribute('href');
  const text = message(now);
  if (label.textContent !== text) label.textContent = text;
}
update();
setInterval(update, 1000);
// The switch changes the language first, then the banner follows
document.querySelector('.lang').addEventListener('click', () => setTimeout(update));
