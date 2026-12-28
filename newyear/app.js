import { countdown } from './time.js';
import { startFireworks, stopFireworks } from './fireworks.js';

const $ = id => document.getElementById(id);
const set = (element, text) => { if (element.textContent !== text) element.textContent = text; };

function tick() {
  const now = new Date();
  const { party, current, year, passed, left } = countdown(now);
  set($('label'), i18n.t(party ? 'Szczęśliwego Nowego Roku!' : 'Do Nowego Roku zostało'));
  set($('year'), String(year));
  $('year').style.setProperty('--passed', passed);
  $('timer').hidden = $('passed').hidden = party;
  set($('passed'), i18n.t(`${Math.floor(passed * 100)}% roku ${current} za nami`));
  for (const [unit, value] of Object.entries(left)) {
    // The browser knows the plural forms: 1 dzień, 2 dni, 5 godzin
    const parts = new Intl.NumberFormat(i18n.lang, { style: 'unit', unit, unitDisplay: 'long' }).formatToParts(value);
    set($(unit).firstElementChild, unit === 'day' ? String(value) : String(value).padStart(2, '0'));
    set($(unit).lastElementChild, parts.find(part => part.type === 'unit').value);
  }
  $('sky').hidden = !party;
  if (party) startFireworks($('sky')); else stopFireworks();
  setTimeout(tick, 1000 - now.getMilliseconds());
}
tick();
