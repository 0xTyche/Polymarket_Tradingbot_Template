/**
 * 计算标准差（样本标准差）
 */
export function std(values: number[]): number {
  if (values.length < 2) return Number.NaN;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const varSum = values.reduce((a, b) => a + (b - mean) ** 2, 0);
  return Math.sqrt(varSum / (values.length - 1));
}

export function isFiniteNumber(x: number): boolean {
  return Number.isFinite(x);
}


