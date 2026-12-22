function ipv4Number(address: string) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

function parseRange(cidr: string) {
  const parts = cidr.split("/");
  if (parts.length !== 2 || !/^(?:[1-9]|[12]\d|3[0-2])$/.test(parts[1]!)) return null;
  const start = ipv4Number(parts[0]!);
  const size = 2 ** (32 - Number(parts[1]));
  if (start === null || start % size !== 0) return null;
  const end = start + size - 1;
  if (
    start < 0x01000000 ||
    end >= 0xe0000000 ||
    (start <= 0x7fffffff && end >= 0x7f000000) ||
    (start <= 0xa9feffff && end >= 0xa9fe0000)
  )
    return null;
  return { start, end };
}

export function parseLanCidrs(text: string): string[] | null {
  if (text.length > 4096) return null;
  if (!text.trim()) return [];
  const cidrs = [...new Set(text.split(",").map((cidr) => cidr.trim()))];
  return cidrs.every((cidr) => parseRange(cidr) !== null) ? cidrs : null;
}

export function lanCidrMatcher(cidrs: readonly string[] = []) {
  const ranges = cidrs.map(parseRange).filter((range) => range !== null);
  return (address: string) => {
    if (!ranges.length) return false;
    const value = ipv4Number(address.replace(/^::ffff:/i, ""));
    return value !== null && ranges.some(({ start, end }) => value >= start && value <= end);
  };
}
