import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const routes = { '/': 'index.html', '/tasks': 'tasks.html', '/tasks.js': 'tasks.js', '/style.css': 'style.css' };

createServer((req, res) => {
  const file = routes[new URL(req.url, 'http://x').pathname];
  if (!file) {
    res.writeHead(404);
    return res.end('not found');
  }
  res.writeHead(200, { 'content-type': types[file.slice(file.lastIndexOf('.'))] });
  res.end(readFileSync(join(here, 'app', file))); // read fresh each time, like a hot-reloading dev server
}).listen(Number(process.argv[2] ?? process.env.PORT ?? 4173), () => console.log('listening'));
