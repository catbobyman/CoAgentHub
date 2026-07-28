/**
 * 内核对数据库的最小依赖面。
 *
 * 刻意只要求 query(sql, params) —— pg.Pool、pg.PoolClient、PGlite 都天然满足。
 * 好处有二：领域服务可以接一个事务客户端而无需改签名（04 号票 delegate_task 的
 * "失败全回滚"要靠这个），测试可以接进程内 Postgres 而不必拉 Docker。
 *
 * 后续票写数据访问代码时请依赖这个接口，不要直接 import pg。
 */
export interface Queryable {
  query<R = any>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
  /**
   * 执行多语句 DDL 脚本（无参数绑定）。仅迁移执行器使用。
   *
   * 存在的理由：带参数的 query 走扩展协议，而扩展协议一条只能一个语句。
   * pg 驱动在无参时会退化到简单协议因而能跑多语句，PGlite 则必须显式用 exec。
   * 未提供时迁移执行器回落到 query。
   */
  exec?(sql: string): Promise<void>;
}

/** 支持事务的数据库句柄。 */
export interface Transactional extends Queryable {
  /** 在单个事务内执行 fn；fn 抛错则整体回滚。 */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
}
