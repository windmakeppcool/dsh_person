/**
 * 个人工作台 client 插件的 Host 半边：没有任何 Host 侧行为。
 *
 * 空的 apply 让 dsh Loader 能载入本包这一行，并按 package.json 的
 * `dsh.client` 声明把浏览器半边（exports["./client"]）纳入 Web 启动图。
 */

/** Host 侧无行为。 */
export function apply(): void {}
