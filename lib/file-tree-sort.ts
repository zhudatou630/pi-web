const zhFileNameCollator = new Intl.Collator("zh-Hans-CN", { numeric: true });
const STARTS_WITH_HAN = /^\p{Script=Han}/u;

/**
 * Locale-independent filename order: symbols, digits and non-Han names sort
 * before Han names, and Han names sort by Chinese pinyin with natural numbers.
 */
export function compareFileNames(a: string, b: string): number {
  const aHan = STARTS_WITH_HAN.test(a) ? 1 : 0;
  const bHan = STARTS_WITH_HAN.test(b) ? 1 : 0;
  if (aHan !== bHan) return aHan - bHan;
  return zhFileNameCollator.compare(a, b);
}

export function sortFileTreeSiblings<T extends { name: string; isDir: boolean }>(entries: readonly T[], nameDescending: boolean): T[] {
  const direction = nameDescending ? -1 : 1;
  return [...entries].sort((a, b) => a.isDir === b.isDir
    ? direction * compareFileNames(a.name, b.name)
    : a.isDir ? -1 : 1);
}
