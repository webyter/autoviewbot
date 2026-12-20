'use strict';

for (const input of document.querySelectorAll('input[type="password"]:not(#admin-groq)')) {
  const box = document.createElement('div');
  box.className = 'password-box';
  input.before(box);
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-controls', input.id);
  const label = input.labels[0]?.textContent || 'password';
  function reveal(visible) {
    input.type = visible ? 'text' : 'password';
    button.textContent = visible ? 'Hide' : 'Show';
    button.setAttribute('aria-label', button.textContent + ' ' + label.toLowerCase());
  }
  reveal(false);
  button.addEventListener('click', () => reveal(input.type === 'password'));
  input.form?.addEventListener('reset', () => reveal(false));
  input.form?.addEventListener('submit', () => reveal(false));
  box.append(input, button);
}
