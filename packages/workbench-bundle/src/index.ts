/**
 * 个人工作台 bundle 的 Host 半边。
 *
 * bundle 的行为由 `cordis.patch.yml`（插入 workbench-ui 行）与
 * `@dsh-person/workbench-ui` 的 client 入口提供；本文件只提供一个可被 dsh
 * Loader 直接载入的普通插件导出，避免包根被引用时缺失 `apply`。
 */

/** Host 侧无行为。 */
export function apply(): void {}
