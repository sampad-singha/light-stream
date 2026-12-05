/** `30000/1001` or `25` → its value in frames per second. */
export function rate(value: string): number {
  const [num, den = '1'] = value.split('/');
  return Number(num) / Number(den);
}
