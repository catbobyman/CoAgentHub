import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import net from 'node:net';

export interface FakePgServer {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 起一个说真 PostgreSQL 线路协议的进程外可连数据库（PGlite over TCP）。
 *
 * 用途：把守护进程与 CLI 的端到端流程（启动 / 幂等 / 重启后事件不丢 / 停机）
 * 从 Docker 上解耦出来验证。真 Docker PG 的路径由 ensurePostgres 负责，
 * 两者共用同一个 pg 驱动与同一套迁移，因此这里验的是同一份 SQL 行为。
 */
export async function startFakePgServer(): Promise<FakePgServer> {
  const db = await PGlite.create();
  const port = await freePort();
  const server = new PGLiteSocketServer({
    db,
    port,
    host: '127.0.0.1',
    // 默认只允许 1 条连接，而内核用的是 pg.Pool({max:10})：
    // /api/events 一次请求就会并发开两条（query + latestSeq），超出的连接被直接
    // 重置，表现为莫名的 ECONNRESET。给足余量，另外覆盖守护重启瞬间新旧进程
    // 连接短暂并存的情况。
    maxConnections: 32,
  });
  await server.start();
  return {
    port,
    url: `postgres://coagent:coagent@127.0.0.1:${port}/postgres`,
    stop: async () => {
      await server.stop();
      await db.close();
    },
  };
}
