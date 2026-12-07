
const MAX_REDIRECTS = 5;

export async function inspectFlixWasm(embedUrl) {
  let current;

  try {
    current = new URL(embedUrl);
  } catch {
    throw new Error('Invalid embed URL');
  }

  if (
    current.protocol !== 'https:' ||
    !['flixcloud.cc', 'www.flixcloud.cc'].includes(
      current.hostname.toLowerCase()
    )
  ) {
    throw new Error('Only FlixCloud embed URLs are allowed');
  }

  let response;

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    response = await fetch(current.toString(), {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
        Referer: 'https://reanime.to/',
      },
      redirect: 'manual',
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');

      if (!location || i === MAX_REDIRECTS) {
        throw new Error('FlixCloud redirect failed');
      }

      current = new URL(location, current);

      if (
        current.protocol !== 'https:' ||
        !['flixcloud.cc', 'www.flixcloud.cc'].includes(
          current.hostname.toLowerCase()
        )
      ) {
        throw new Error('Unexpected FlixCloud redirect host');
      }

      continue;
    }

    break;
  }

  if (!response?.ok) {
    throw new Error(
      `FlixCloud page request failed: ${response?.status || 'unknown'}`
    );
  }

  const html = await response.text();

  const matches = [
    ...html.matchAll(
      /["']?w_payload["']?\s*:\s*["']([A-Za-z0-9+/=_-]+)["']/g
    ),
  ];

  if (!matches.length) {
    throw new Error('Could not find the WASM payload');
  }

  const payload = matches[0][1]
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  const binary = Uint8Array.from(
    atob(payload),
    character => character.charCodeAt(0)
  );

  if (
    binary.length < 8 ||
    binary[0] !== 0 ||
    binary[1] !== 97 ||
    binary[2] !== 115 ||
    binary[3] !== 109
  ) {
    throw new Error('Payload is not a valid WASM binary');
  }

  const digest = await crypto.subtle.digest(
    'SHA-256',
    binary
  );

  const sha256 = Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

  return {
    success: true,
    wasmBytes: binary.length,
    sha256,
    payloadCount: matches.length,
  };
}
