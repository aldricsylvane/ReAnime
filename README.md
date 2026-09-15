# Re:Anime & Flixcloud Stream Extractor

A high-performance, reverse-engineered stream extraction engine and demo player for **Re:Anime** (`https://reanime.to`) and its primary video hosting provider **Flixcloud** (`https://flixcloud.cc`).

Built entirely with standard Node.js built-ins (`crypto`, `http`, `https`, `url`, `dns`) — **zero external npm dependencies required**.

---

## Architecture Overview

Flixcloud employs a multi-stage obfuscation and cryptographic pipeline designed to prevent simple URL scraping. To extract and play a stream, the extractor performs dynamic field resolution, token negotiation, WebAssembly key synthesis, AES-256-CBC decryption, and real-time HLS playlist descrambling.

```mermaid
sequenceDiagram
    autonumber
    actor Client as Web Player / App
    participant Server as Extractor (server.mjs)
    participant ReAnime as Re:Anime API
    participant Flix as Flixcloud Embed
    participant TokenAPI as Flixcloud Token API

    Client->>Server: GET /api/search?q=frieren
    Server->>ReAnime: GET /api/v1/search?q=...
    ReAnime-->>Server: Anime Metadata & Slug
    Server-->>Client: Search Results

    Client->>Server: GET /api/servers/:anilistId/:ep
    Server->>ReAnime: GET /api/flix/:anilistId/:ep
    ReAnime-->>Server: Server Embed URLs (HD-1, HD-2, Sub/Dub)
    Server-->>Client: Available Servers

    Client->>Server: GET /api/resolve?embed=<url>
    Server->>Flix: GET /embed/... (Fetch HTML)
    Flix-->>Server: SvelteKit Data Payload (seed, w_payload, obf_data)

    Note over Server: SHA-256 Derivation -> Resolve Dynamic JSON Keys<br/>Extract frag1, iv, tokenField, keyFrag2
    Server->>TokenAPI: GET /api/m3u8/{token} (X-Requested-With: XMLHttpRequest)
    TokenAPI-->>Server: Ciphertext + keyFrag3 (Keyed by SHA256 hashes)

    Note over Server: Instantiate WASM (w_payload)<br/>Pass frag1, frag2, frag3 -> Run _s() & _r()<br/>Extract Derived B & 32-byte Playlist XOR Key (_c)

    Note over Server: PBKDF2(derivedB, salt=seed, 1000 iter, SHA256)<br/>XOR with Seed -> SHA256 -> AES-256-CBC Decrypt<br/>Obtain Real master.m3u8 URL!

    Server-->>Client: Stream Info + /api/m3u8 proxy URL + WebVTT Subtitles
    Client->>Server: HLS Video Request (Hls.js)
    Server->>Flix: Fetch Encrypted .m3u8
    Note over Server: XOR-descramble playlist on the fly with 32-byte pk
    Server-->>Client: Clear HLS Stream Playlist
```

---

## How Flixcloud Security Works (Reverse Engineering Breakdown)

### 1. SvelteKit SSR Payload Extraction
When requesting an embed URL (e.g. `https://flixcloud.cc/embed/v2/<id>`), Flixcloud renders an inline SvelteKit SSR data payload:
```javascript
data: [null, null, { type: "data", data: { ... } }]
```
This payload contains:
- `obfuscation_seed`: A 32-character hexadecimal seed string.
- `obfuscated_crypto_data`: A nested container containing obfuscated key material and IV.
- `w_payload`: A Base64-encoded WebAssembly (`.wasm`) binary.
- Subtitle tracks, chapter markers (`intro_chapter`, `outro_chapter`), and video metadata.

---

### 2. Dynamic Field Derivation via Multi-Round SHA-256
Flixcloud scrambles the property names in `obfuscated_crypto_data` for every single request using SHA-256 hashes derived from `obfuscation_seed`:

```javascript
let e = seed;
for (let s = 0; s < 3; s++) e = sha256Hex(e + s.toString());
let a = e;
for (let s = 0; s < 3; s++) a = sha256Hex(a + s.toString());

const fields = {
    videoField:    `vf_${e.substring(0, 8)}`,
    keyField:      `kf_${e.substring(8, 16)}`,
    ivField:       `ivf_${e.substring(16, 24)}`,
    containerName: `cd_${e.substring(24, 32)}`,
    arrayName:     `ad_${e.substring(32, 40)}`,
    objectName:    `od_${e.substring(40, 48)}`,
    tokenField:    `${e.substring(48, 64)}_${e.substring(56, 64)}`,
    keyFrag2Field: `${a.substring(0, 16)}_${a.substring(16, 24)}`,
};
```

Using these derived field names:
- **`frag1`** and **`iv`** are extracted from `obfData[containerName][arrayName][0][objectName]`.
- **`keyFrag2`** is read from `payload[keyFrag2Field]`.
- **`token`** is resolved from `payload[tokenField]`.

---

### 3. Token Exchange (`/api/m3u8/{token}`)
The extractor requests `https://flixcloud.cc/api/m3u8/${token}` with:
- `Referer: <embedUrl>`
- `X-Requested-With: XMLHttpRequest`

The server responds with a JSON object where keys are the first 10 hex characters of `SHA-256(token + salt)`:
- `vidKeyHash = SHA256(token + "vid").substring(0, 10)` -> **Encrypted Ciphertext**
- `keyKeyHash = SHA256(token + "key").substring(0, 10)` -> **`keyFrag3`**

---

### 4. WebAssembly Key Synthesis
Flixcloud compiles its key-generation logic into WebAssembly (`w_payload`). The extractor instantiates the WASM module in memory:
1. Allocates linear memory and loads `frag1Bytes`, `frag2Bytes`, and `frag3Bytes` at distinct offsets.
2. Calls `_s(seedPrefixInt)` to seed the internal cryptographic state machine.
3. Calls `_r(offset1, offset2, offset3, offsetOut, len)` to synthesize the intermediate key buffer `derivedB`.
4. Calls `_c()` to retrieve a pointer to the **32-byte Playlist XOR Key (`pk`)**.

---

### 5. PBKDF2 & AES-256-CBC Decryption
To derive the final AES-256 key:
1. **PBKDF2 Derivation**:
   - Key: `derivedB`
   - Salt: `TextEncoder.encode(seed)`
   - Iterations: `1000`
   - Hash: `SHA-256`
   - Key Length: `256 bits (32 bytes)`
2. **Seed XOR Mixing**:
   ```javascript
   for (let d = 0; d < 32; d++) {
       et[d] ^= seed.charCodeAt(d % seed.length);
   }
   ```
3. **Digest**: `finalAesKey = SHA256(et)`
4. **Decryption**: Decrypt `encCiphertext` with `AES-256-CBC` using `finalAesKey` and `ivBytes`.

The decrypted UTF-8 plaintext reveals the direct **`master.m3u8`** URL.

---

### 6. On-the-Fly XOR Playlist Descrambling
Even with the `master.m3u8` URL in hand, the video player cannot play it directly because Flixcloud scrambles all `.m3u8` playlist files using cyclic XOR against the 32-byte key `pk`:

$$\text{decryptedByte}[i] = \text{encryptedByte}[i] \oplus pk[i \pmod{32}]$$

The built-in proxy in [`server.mjs`](file:///home/hp-pc/Documents/Re:Anime/server.mjs) transparently:
1. Fetches the scrambled playlist from Flixcloud CDN.
2. Un-XORs the payload in memory using `descramblePlaylist()`.
3. Rewrites nested playlist and segment URLs so subsequent quality levels and video chunks route seamlessly through the proxy.

---

### 7. Subtitles & Chapter Skip Support
Flixcloud provides ASS/SSA and SRT subtitle tracks and chapter definitions. The server automatically:
- Converts ASS style tags (`{\pos}`, `{\b1}`, `{\k}`) to standard **WebVTT** timestamps on the fly via `/api/subtitles`.
- Returns intro (`intro_chapter`) and outro (`outro_chapter`) start/end timestamps to support "Skip Intro" buttons in video players.

---

## File Structure

```
Re:Anime/
├── extractor.mjs      # Core extraction library (WASM synthesis, AES decryption, playlist descrambler)
├── server.mjs         # Production Node.js HTTP server & HLS proxy (Zero external dependencies)
├── index.html         # Modern web application UI with hero banner, search, server switcher & video player
├── app.js             # Client-side SPA logic, Hls.js initialization, subtitle & intro skip controls
├── style.css          # Glassmorphic dark UI stylesheet with smooth animations
├── hls.js             # Bundled Hls.js library for native HLS playback across browsers
├── package.json       # Project configuration & npm scripts
├── .gitignore         # Standard git ignore rules
└── reference/
    └── flixcloud-player-bundle.js  # Original Flixcloud client runtime bundle for research & audit
```

---

## Quick Start

### Prerequisites
- Node.js `v18.0.0` or higher (uses native `fetch`, `crypto.subtle`, and `WebAssembly`).

### 1. Start the Server
```bash
npm start
```
Or:
```bash
node server.mjs
```
The server will start at **`http://localhost:8730`**.

### 2. Open the Demo Web Player
Open your browser and navigate to:
```
http://localhost:8730
```

You can search for any anime (e.g. *Frieren*, *Jujutsu Kaisen*, *Solo Leveling*), select an episode, toggle between Sub/Dub and HD servers, and watch the decrypted stream in full HD with subtitles and chapter skipping.

---

## API Endpoints Reference

| Endpoint | Method | Description | Parameters |
| :--- | :---: | :--- | :--- |
| `/api/search` | `GET` | Search anime by title | `q` (query string), `page` (optional) |
| `/api/anime/:slug` | `GET` | Get anime metadata, banner, and details | `:slug` (anime URL slug) |
| `/api/episodes/:slug` | `GET` | List all available episodes | `:slug` (anime URL slug) |
| `/api/servers/:id/:ep` | `GET` | Retrieve server embed links (HD-1, HD-2, Sub, Dub) | `:id` (AniList ID), `:ep` (Episode number) |
| `/api/resolve` | `GET` | Decrypts a Flixcloud embed URL into stream URL & keys | `embed` (full embed URL) |
| `/api/m3u8` | `GET` | Proxies and XOR-descrambles HLS playlists | `url` (m3u8 URL), `pk` (base64 playlist key) |
| `/api/subtitles` | `GET` | Converts ASS/SSA/SRT subtitles to WebVTT | `url` (raw subtitle URL) |

---

## Programmatic Usage (Integration into Tsuzuku / Nani-Me2)

You can import [`extractor.mjs`](file:///home/hp-pc/Documents/Re:Anime/extractor.mjs) directly into your own Node.js or TypeScript backend:

```javascript
import { 
    searchAnime, 
    getAnimeEpisodes, 
    getFlixServers, 
    resolveFlixEmbed 
} from './extractor.mjs';

// 1. Search for anime
const results = await searchAnime('Sousou no Frieren');
const anime = results.data[0];

// 2. Fetch episodes
const epData = await getAnimeEpisodes(anime.slug);
const firstEp = epData.data[0];

// 3. Fetch server embed
const servers = await getFlixServers(anime.anilist_id, firstEp.episode_number);
const embedUrl = servers.sub[0].url; // e.g. Flixcloud HD-1

// 4. Resolve and decrypt stream
const streamInfo = await resolveFlixEmbed(embedUrl);

console.log('Decrypted Stream:', streamInfo.streamUrl);
console.log('Playlist XOR Key:', streamInfo.playlistKey);
console.log('Subtitles:', streamInfo.subtitles);
console.log('Intro Skip:', streamInfo.intro);
```

---

## License
MIT © [Syha-01](https://github.com/Syha-01)
