const form = document.querySelector('form');
const input = document.querySelector('#title');
const button = document.querySelector('button');
const error = document.querySelector('#error');
const empty = document.querySelector('#empty');
const list = document.querySelector('#tasks');
let busy = false;

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (busy) return;
  const title = input.value.trim();
  if (!title) {
    error.textContent = 'Task title is required';
    return;
  }
  error.textContent = '';
  busy = true;
  button.disabled = true;
  setTimeout(() => {
    const item = document.createElement('li');
    item.dataset.testid = 'task';
    item.textContent = title;
    list.append(item);
    empty.hidden = true;
    input.value = '';
    busy = false;
    button.disabled = false;
  }, 100);
});
