export function parseByteRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : undefined;
  const end = match[2] ? Number(match[2]) : undefined;
  if ((start !== undefined && !Number.isSafeInteger(start)) || (end !== undefined && !Number.isSafeInteger(end))) return null;
  if (start === undefined ? end === 0 : (end !== undefined && end < start)) return null;
  return {start, end};
}

export function resolveByteRange({start, end}, size) {
  if (size === 0 || (start !== undefined && start >= size)) return null;
  return start === undefined ? {start: Math.max(0, size - end), end: size - 1}
    : {start, end: Math.min(end ?? size, size - 1)};
}
