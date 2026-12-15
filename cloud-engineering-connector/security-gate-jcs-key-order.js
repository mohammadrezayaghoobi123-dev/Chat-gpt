/**
 * RFC 8785 JCS property-name ordering: lexicographic UTF-16 code-unit order.
 * Do not replace with localeCompare; locale collation is not canonical JSON order.
 */
export function compareJcsPropertyNames(left, right) {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}
