/** --index 显式最优先；--index-date 是 jaeger-span-<date> 的便捷写法；缺省通配跨日期查 */
export function buildIndexExpr(index?: string, indexDate?: string): string {
  if (index) return index;
  if (indexDate) return `jaeger-span-${indexDate}`;
  return "jaeger-span-*";
}
