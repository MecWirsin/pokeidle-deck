'use strict';
const tabs = document.getElementById('tabs');
const full = document.getElementById('full');
const next = document.getElementById('next');
let fullOn = false;
full.addEventListener('click', () => window.deck.send('lives:full', !fullOn));
next.addEventListener('click', () => window.deck.send('lives:next'));
window.deck.on('lives:bar', s => {
  tabs.textContent = '';
  for (const t of s.tabs) {
    const b = document.createElement('button');
    b.className = 'tab' + (t.checked ? ' on' : '');
    b.textContent = t.text;
    b.addEventListener('click', () => window.deck.send('lives:select', t.i));
    tabs.append(b);
  }
  fullOn = s.full;
  full.classList.toggle('on', s.full);
  full.style.display = s.fullVisible ? '' : 'none';
  next.style.display = s.next ? '' : 'none';
});
window.deck.send('lives:ready');
