// 入口：一个端口同时提供网页和 WebSocket（/ws）。
//   npm start      构建前端后启动（局域网对战用这个）
//   npm run dev    开发模式，前端改动即时生效
// 模式：默认爆破；环境变量 MODE=elim 或参数 --mode=elim 改为团队歼灭。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DEFAULT_PORT, type GameMode } from '../shared/constants';
import { MAP, MAP_IDS, setMap } from '../shared/map';
import { setBotDifficulty } from './bots';
import { Game } from './game';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const dev = process.argv.includes('--dev');
const port = Number(process.env.PORT) || DEFAULT_PORT;
const modeArg = process.argv.find((a) => a.startsWith('--mode='))?.slice(7) ?? process.env.MODE ?? 'bomb';
const mode: GameMode = modeArg === 'elim' ? 'elim' : 'bomb';
// AI 队员（房间的默认值，第一个进入的玩家可以在启动界面改）：默认把每队补到 5 人；--bots=0（或环境变量 BOTS=0）关闭，--bots=3 改人数
const botsArg = process.argv.find((a) => a.startsWith('--bots='))?.slice(7) ?? process.env.BOTS ?? '5';
const bots = Number.isFinite(Number(botsArg)) ? Math.max(0, Math.min(8, Math.floor(Number(botsArg)))) : 5;

// AI 枪法：--difficulty=easy / normal / hard（或环境变量 DIFFICULTY），默认 normal
const difficulty = setBotDifficulty(process.argv.find((a) => a.startsWith('--difficulty='))?.slice(13) ?? process.env.DIFFICULTY ?? 'normal');
// 地图（房间的默认值，同上）：--map=depot（仓储区，默认）或 --map=desert（沙漠小镇）；也可以用环境变量 MAP
const mapArg = process.argv.find((a) => a.startsWith('--map='))?.slice(6) ?? process.env.MAP ?? 'depot';
setMap(MAP_IDS.includes(mapArg) ? mapArg : 'depot');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname === '/') pathname = '/index.html';
  const file = path.join(DIST, path.normalize(pathname));
  if (!file.startsWith(DIST + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(data);
  });
}

function lanUrls(): string[] {
  const urls: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      const fam = String(n.family);
      if ((fam === 'IPv4' || fam === '4') && !n.internal) urls.push(`http://${n.address}:${port}`);
    }
  }
  return urls;
}

async function main() {
  let handler: http.RequestListener;
  if (dev) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      server: { middlewareMode: true },
      appType: 'spa',
    });
    handler = (req, res) => vite.middlewares(req, res);
  } else {
    if (!fs.existsSync(path.join(DIST, 'index.html'))) {
      console.error('找不到 dist/index.html，请先运行 npm run build，或直接使用 npm start。');
      process.exit(1);
    }
    handler = serveStatic;
  }

  const game = new Game(mode, { bots });

  // 启动界面问服务器：当前地图、两队人数、房间里有没有人（有人时设置已锁定）
  const pages = handler;
  handler = (req, res) => {
    if (req.url === '/api/room') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(game.roomInfo()));
      return;
    }
    pages(req, res);
  };

  const server = http.createServer(handler);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') {
      if (!dev) socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => game.addConnection(ws));
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用，可以用 PORT=3001 之类的环境变量换一个端口。`);
    else console.error(err);
    process.exit(1);
  });

  server.listen(port, '0.0.0.0', () => {
    game.start();
    console.log('');
    const diffName = { easy: '简单', normal: '普通', hard: '困难' }[difficulty] ?? difficulty;
    console.log(`  方块前线 服务器已启动${dev ? '（开发模式）' : ''} · ${mode === 'bomb' ? '爆破模式' : '团队歼灭模式'} · AI 枪法：${diffName}`);
    console.log(`  默认房间：${MAP.name} · ${bots ? `每队 ${bots} 人（不够的由 AI 补齐）` : '不补 AI'}；第一个进入的玩家可以在启动界面改地图和两队人数`);
    console.log(`  本机:   http://localhost:${port}`);
    for (const u of lanUrls()) console.log(`  局域网: ${u}`);
    console.log('');
    console.log('  让同一局域网的朋友在浏览器打开上面的局域网地址即可加入。');
    console.log('  如果别人连不上，请检查 Windows 防火墙是否允许 Node.js 访问专用网络。');
    console.log('');
  });
}

main();
