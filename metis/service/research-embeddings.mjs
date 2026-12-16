const responseLimit = 8 * 1024 * 1024;
const maxDimensions = 4096;

function embeddingVectors(data, count) {
  if (!Array.isArray(data) || data.length !== count) return null;
  const vectors = new Map();
  for (const {index, embedding} of data) {
    if (!Number.isInteger(index) || index < 0 || index >= count || vectors.has(index) ||
        !Array.isArray(embedding) || !embedding.length || embedding.length > maxDimensions ||
        !embedding.every(Number.isFinite)) return null;
    const norm = Math.hypot(...embedding);
    if (!norm || !Number.isFinite(norm)) return null;
    vectors.set(index, embedding.map(value => value / norm));
  }
  const query = vectors.get(0);
  const scores = [];
  for (let index = 1; index < count; index++) {
    const vector = vectors.get(index);
    if (vector.length !== query.length) return null;
    scores.push(vector.reduce((sum, value, dimension) => sum + value * query[dimension], 0));
  }
  return scores;
}

export async function embeddingSimilarity(provider, question, passages, signal) {
  const input = [question, ...passages];
  try {
    const response = await fetch(provider.url, {method: "POST", redirect: "error", headers: {"content-type": "application/json",
      ...(provider.key ? {authorization: "Bearer " + provider.key} : {})},
    body: JSON.stringify({model: provider.model, input, encoding_format: "float"}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])});
    if (!response.ok || Number(response.headers.get("content-length")) > responseLimit) {
      await response.body?.cancel();
      return null;
    }
    let received = 0;
    const buffers = [];
    for await (const buffer of response.body) {
      received += buffer.byteLength;
      if (received > responseLimit) return null;
      buffers.push(buffer);
    }
    const scores = embeddingVectors(JSON.parse(Buffer.concat(buffers, received)).data, input.length);
    return scores && {scores, model: provider.model};
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
