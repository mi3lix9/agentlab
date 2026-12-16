// Text quoted for a URL the way the Python services did, so links and headers keep the bytes they had.

// Python's urllib.parse.quote(text, safe): letters, digits and _.-~ stay as they are, and '/' too when it is safe.
export function urlQuote(text: string, safe: '/' | '' = '/'): string {
  const quoted = encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return safe === '/' ? quoted.replace(/%2F/g, '/') : quoted;
}
