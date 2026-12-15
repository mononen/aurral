// Pocket vendors this folder (scripts/sync-automix.mjs). Import only from lib/automix/.

const CODE = /^(1[0-2]|[1-9])([AB])$/;

/** Harmonically compatible: same code, number ±1 on the wheel (12 and 1 adjoin), or same number other letter. */
export function compatible(a: string, b: string): boolean {
  const left = CODE.exec(a);
  const right = CODE.exec(b);
  if (!left || !right) return false;
  const numA = Number(left[1]);
  const numB = Number(right[1]);
  if (left[2] === right[2]) {
    const gap = Math.abs(numA - numB);
    return gap === 0 || gap === 1 || gap === 11;
  }
  return numA === numB;
}
