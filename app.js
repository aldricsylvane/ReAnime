// Re:ANIME Streaming Provider Demo — Client Logic
let currentAnime = null;
let currentEpisodes = [];
let currentEpisode = null;
let currentServers = [];
let currentResolved = null;
let hlsInstance = null;
let introTiming = null;
let outroTiming = null;

const videoPlayer = document.getElementById('videoPlayer');
const playerLoading = document.getElementById('playerLoading');
const playerLoadingText = document.getElementById('playerLoadingText');
const skipIntroBtn = document.getElementById('skipIntroBtn');
const skipOutroBtn = document.getElementById('skipOutroBtn');

// Helper: Toast notification
function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.style.display = 'block';
    setTimeout(() => { toast.style.display = 'none'; }, 2600);
}

// Helper: Copy text
window.copyText = function(elementId) {
    const el = document.getElementById(elementId);
    if (!el) return;
    const text = el.textContent || '';
    navigator.clipboard.writeText(text).then(() => {
        showToast('Copied to clipboard!');
    }).catch(() => {});
};

// Set Loading State
function setLoading(loading, text = 'Decrypting Stream...') {
    playerLoading.style.display = loading ? 'flex' : 'none';
    playerLoadingText.textContent = text;
}

// ── Search & Quick Picks ──────────────────────────────────────────────────────────

const searchInput = document.getElementById('searchInput');
const searchResults = document.getElementById('searchResults');
const searchClearBtn = document.getElementById('searchClearBtn');
let searchDebounce = null;

searchInput.addEventListener('input', (e) => {
    const q = e.target.value.trim();
    searchClearBtn.style.display = q ? 'block' : 'none';
    clearTimeout(searchDebounce);
    if (!q) {
        searchResults.style.display = 'none';
        return;
    }
    searchDebounce = setTimeout(() => performSearch(q), 300);
});

searchClearBtn.addEventListener('click', () => {
    searchInput.value = '';
    searchClearBtn.style.display = 'none';
    searchResults.style.display = 'none';
});

async function performSearch(query) {
    try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}&limit=8`);
        const data = await res.json();
        renderSearchResults(data.results || []);
    } catch (err) {
        console.error('Search failed:', err);
    }
}

function renderSearchResults(results) {
    if (!results.length) {
        searchResults.innerHTML = '<div style="padding: 12px; color: #64748B; font-size: 13px; text-align: center;">No anime found</div>';
        searchResults.style.display = 'block';
        return;
    }

    searchResults.innerHTML = results.map(r => {
        const title = r.title?.english || r.title?.romaji || r.anime_id;
        const sub = `${r.season_year || ''} · ${r.format || 'TV'} · ${r.episodes || '?'} eps`;
        const thumb = r.cover_image?.medium || r.cover_image?.large || '';
        return `
            <div class="search-result-item" data-slug="${r.anime_id}">
                <img src="${thumb}" class="search-result-thumb" alt="${title}">
                <div class="search-result-info">
                    <div class="search-result-title">${title}</div>
                    <div class="search-result-sub">${sub}</div>
                </div>
            </div>
        `;
    }).join('');

    searchResults.style.display = 'block';

    searchResults.querySelectorAll('.search-result-item').forEach(item => {
        item.addEventListener('click', () => {
            const slug = item.getAttribute('data-slug');
            searchResults.style.display = 'none';
            searchInput.value = '';
            searchClearBtn.style.display = 'none';
            loadAnime(slug);
        });
    });
}

// Close search dropdown on click outside
document.addEventListener('click', (e) => {
    if (!searchInput.contains(e.target) && !searchResults.contains(e.target)) {
        searchResults.style.display = 'none';
    }
});

// Quick picks buttons
document.getElementById('quickPicks').addEventListener('click', async (e) => {
    const btn = e.target.closest('.tag-btn');
    if (!btn) return;
    document.querySelectorAll('.tag-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const query = btn.getAttribute('data-query');
    setLoading(true, `Searching "${query}"...`);
    try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}&limit=1`);
        const data = await res.json();
        if (data.results?.[0]) {
            loadAnime(data.results[0].anime_id);
        } else {
            showToast('Anime not found in catalogue');
            setLoading(false);
        }
    } catch (err) {
        showToast('Failed to load anime');
        setLoading(false);
    }
});

// ── Anime Details & Episodes ──────────────────────────────────────────────────────

async function loadAnime(slug) {
    setLoading(true, 'Loading anime details...');
    try {
        const [detailRes, episodesRes] = await Promise.all([
            fetch(`/api/anime/${encodeURIComponent(slug)}`),
            fetch(`/api/episodes/${encodeURIComponent(slug)}`)
        ]);

        const detailData = await detailRes.json();
        const episodesData = await episodesRes.json();

        currentAnime = detailData.data || detailData;
        currentEpisodes = episodesData.data || [];

        renderAnimeHeader(currentAnime);
        renderEpisodesList(currentEpisodes);

        // Select first episode automatically
        if (currentEpisodes.length > 0) {
            selectEpisode(currentEpisodes[0]);
        } else {
            setLoading(false);
        }
    } catch (err) {
        console.error('Failed to load anime:', err);
        showToast('Error loading anime details');
        setLoading(false);
    }
}

function renderAnimeHeader(anime) {
    const title = anime.title?.english || anime.title?.romaji || anime.anime_id;
    const native = anime.title?.native || '';
    const desc = anime.description ? anime.description.replace(/<[^>]+>/g, '').trim() : 'No description available.';
    const cover = anime.cover_image?.extra_large || anime.cover_image?.large || anime.cover_image?.medium || '';

    document.getElementById('animeTitle').textContent = title;
    document.getElementById('animeNativeTitle').textContent = native;
    document.getElementById('animeDescription').textContent = desc;
    document.getElementById('animePoster').src = cover;

    // Tags
    const tagsRow = document.getElementById('animeTagsRow');
    const tags = [];
    if (anime.season_year) tags.push(`<span class="meta-pill">${anime.season_year}</span>`);
    if (anime.format) tags.push(`<span class="meta-pill">${anime.format}</span>`);
    if (anime.status) tags.push(`<span class="meta-pill">${anime.status}</span>`);
    if (anime.average_score) tags.push(`<span class="meta-pill rating">★ ${(anime.average_score / 10).toFixed(1)}</span>`);
    if (anime.genres && Array.isArray(anime.genres)) {
        anime.genres.slice(0, 3).forEach(g => tags.push(`<span class="meta-pill">${g}</span>`));
    }
    tagsRow.innerHTML = tags.join('');

    // External IDs (Re:Anime's unique superpower: all IDs on 1 record!)
    const idsBar = document.getElementById('externalIdsBar');
    const ids = [];
    if (anime.anilist_id) ids.push(`<span class="id-badge">AniList: <b>${anime.anilist_id}</b></span>`);
    if (anime.mal_id) ids.push(`<span class="id-badge">MAL: <b>${anime.mal_id}</b></span>`);
    if (anime.kitsu_id) ids.push(`<span class="id-badge">Kitsu: <b>${anime.kitsu_id}</b></span>`);
    if (anime.anidb_id) ids.push(`<span class="id-badge">AniDB: <b>${anime.anidb_id}</b></span>`);
    idsBar.innerHTML = ids.join('') || '<span class="id-badge">No external IDs attached</span>';

    document.getElementById('episodesCount').textContent = currentEpisodes.length;
}

// ── Episodes Rendering & Filtering ────────────────────────────────────────────────

let currentFilter = 'all';
let currentSearchNum = '';

function renderEpisodesList(episodes) {
    const container = document.getElementById('episodesList');

    const filtered = episodes.filter(ep => {
        if (currentFilter === 'filler' && !ep.is_filler) return false;
        if (currentFilter === 'canon' && ep.is_filler) return false;
        if (currentSearchNum && !String(ep.episode_number).includes(currentSearchNum)) return false;
        return true;
    });

    if (!filtered.length) {
        container.innerHTML = '<div class="empty-state">No episodes match criteria.</div>';
        return;
    }

    container.innerHTML = filtered.map(ep => {
        const isCurrent = currentEpisode && currentEpisode.episode_number === ep.episode_number;
        const title = ep.title || `Episode ${ep.episode_number}`;
        const thumb = ep.thumbnail || currentAnime.cover_image?.medium || '';
        const airDate = ep.aired ? new Date(ep.aired).toLocaleDateString() : '';

        return `
            <div class="episode-card ${isCurrent ? 'active' : ''}" data-ep="${ep.episode_number}">
                <div class="ep-num">#${ep.episode_number}</div>
                <div class="ep-thumb-wrapper">
                    <img src="${thumb}" class="ep-thumb" alt="Ep ${ep.episode_number}">
                </div>
                <div class="ep-info">
                    <div class="ep-title">${title}</div>
                    <div class="ep-badges">
                        ${ep.is_filler ? '<span class="ep-badge filler">Filler</span>' : ''}
                        ${ep.is_recap ? '<span class="ep-badge recap">Recap</span>' : ''}
                        ${airDate ? `<span class="ep-badge air">${airDate}</span>` : ''}
                    </div>
                </div>
            </div>
        `;
    }).join('');

    container.querySelectorAll('.episode-card').forEach(card => {
        card.addEventListener('click', () => {
            const num = parseInt(card.getAttribute('data-ep'), 10);
            const ep = currentEpisodes.find(e => e.episode_number === num);
            if (ep) selectEpisode(ep);
        });
    });
}

// Episode filter pills
document.querySelectorAll('.filter-pills .pill-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-pills .pill-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilter = btn.getAttribute('data-filter');
        renderEpisodesList(currentEpisodes);
    });
});

document.getElementById('epSearchInput').addEventListener('input', (e) => {
    currentSearchNum = e.target.value.trim();
    renderEpisodesList(currentEpisodes);
});

// ── Episode Selection & Stream Resolution ─────────────────────────────────────────

async function selectEpisode(episode) {
    currentEpisode = episode;
    renderEpisodesList(currentEpisodes);

    const title = currentAnime?.title?.english || currentAnime?.title?.romaji || 'Anime';
    document.getElementById('currentPlayingTitle').textContent = `${title} — Episode ${episode.episode_number}`;
    document.getElementById('currentPlayingSubtitle').textContent = episode.title || `Episode ${episode.episode_number}`;

    const anilistId = currentAnime.anilist_id;
    if (!anilistId) {
        showToast('No AniList ID found for this series');
        return;
    }

    setLoading(true, `Resolving servers for Ep ${episode.episode_number}...`);

    try {
        const srvRes = await fetch(`/api/servers/${anilistId}/${episode.episode_number}`);
        const srvData = await srvRes.json();
        currentServers = srvData.servers || [];

        if (!currentServers.length) {
            setLoading(false);
            showToast('No streaming servers listed for this episode');
            return;
        }

        renderServerOptions(currentServers);

        // Pick HD-1 Sub by default, or first available
        const defaultServer = currentServers.find(s => s.dataType === 'sub') || currentServers[0];
        resolveAndPlay(defaultServer.dataLink);

    } catch (err) {
        console.error('Server resolution failed:', err);
        setLoading(false);
        showToast('Failed to resolve episode servers');
    }
}

function renderServerOptions(servers) {
    const sel = document.getElementById('serverSelect');
    sel.innerHTML = servers.map(s => `
        <option value="${s.dataLink}" ${s.dataType === 'sub' && s.serverName === 'HD-1' ? 'selected' : ''}>
            ${s.serverName} (${s.dataType.toUpperCase()})
        </option>
    `).join('');
}

document.getElementById('serverSelect').addEventListener('change', (e) => {
    const link = e.target.value;
    if (link) resolveAndPlay(link);
});

// ── Stream Resolution & Decryption Engine ─────────────────────────────────────────

async function resolveAndPlay(embedUrl) {
    setLoading(true, 'Executing WASM & decrypting stream...');
    introTiming = null;
    outroTiming = null;
    skipIntroBtn.style.display = 'none';
    skipOutroBtn.style.display = 'none';

    try {
        const res = await fetch(`/api/resolve?embed=${encodeURIComponent(embedUrl)}`);
        const data = await res.json();

        if (!data.success) {
            throw new Error(data.error || 'Decryption failed');
        }

        currentResolved = data;
        updateDecryptionInspector(data, embedUrl);

        // Save intro / outro skip markers
        if (data.intro && typeof data.intro.start === 'number') {
            introTiming = data.intro;
        }
        if (data.outro && typeof data.outro.start === 'number') {
            outroTiming = data.outro;
        }

        // Initialize HLS.js Player with de-scrambled master stream proxy
        initHlsPlayer(data.hlsProxyUrl, data.subtitles);

    } catch (err) {
        console.error('Stream resolution failed:', err);
        setLoading(false);
        showToast(`Decryption Error: ${err.message}`);
        document.getElementById('dbgLogs').textContent = `ERROR: ${err.message}\n` + (currentResolved?.debugLogs || []).join('\n');
    }
}

function updateDecryptionInspector(data, embedUrl) {
    document.getElementById('dbgEmbedUrl').textContent = embedUrl;
    document.getElementById('dbgSeed').textContent = data.debugLogs?.find(l => l.includes('Obfuscation seed'))?.split(': ')[1] || 'Captured';
    document.getElementById('dbgPk').textContent = data.playlistKey;
    document.getElementById('dbgStreamUrl').textContent = data.streamUrl;
    
    const chapters = [];
    if (data.intro) chapters.push(`OP: ${data.intro.start}s - ${data.intro.end}s`);
    if (data.outro) chapters.push(`ED: ${data.outro.start}s - ${data.outro.end}s`);
    document.getElementById('dbgChapters').textContent = chapters.join(' | ') || 'None attached';

    document.getElementById('dbgSubtitles').textContent = `${(data.subtitles || []).length} tracks (${(data.subtitles || []).map(s => s.language).join(', ')})`;
    document.getElementById('dbgLogs').textContent = (data.debugLogs || []).join('\n');
}

// ── Video Playback with HLS.js & Subtitles ─────────────────────────────────────────

function initHlsPlayer(proxyUrl, subtitles) {
    if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
    }

    // Remove existing text tracks
    while (videoPlayer.firstChild) {
        videoPlayer.removeChild(videoPlayer.firstChild);
    }

    if (Hls.isSupported()) {
        hlsInstance = new Hls({
            debug: false,
            enableWorker: true,
            lowLatencyMode: false,
        });

        hlsInstance.loadSource(proxyUrl);
        hlsInstance.attachMedia(videoPlayer);

        hlsInstance.on(Hls.Events.MANIFEST_PARSED, (event, data) => {
            setLoading(false);
            videoPlayer.play().catch(() => {});

            // Populate Quality Menu
            const qualitySelect = document.getElementById('qualitySelect');
            const levels = hlsInstance.levels || [];
            qualitySelect.innerHTML = '<option value="-1">Auto (1080p)</option>' +
                levels.map((lvl, idx) => `<option value="${idx}">${lvl.height}p (${Math.round(lvl.bitrate / 1000)}k)</option>`).join('');

            // Populate Audio Menu
            const audioSelect = document.getElementById('audioSelect');
            const audioTracks = hlsInstance.audioTracks || [];
            if (audioTracks.length > 0) {
                audioSelect.innerHTML = audioTracks.map((tr, idx) => `
                    <option value="${idx}" ${tr.default ? 'selected' : ''}>
                        ${tr.name} (${tr.lang || 'audio'})
                    </option>
                `).join('');
            } else {
                audioSelect.innerHTML = '<option value="0">Default</option>';
            }
        });

        hlsInstance.on(Hls.Events.ERROR, (event, data) => {
            if (data.fatal) {
                console.warn('Fatal HLS error encountered:', data.type);
                switch (data.type) {
                    case Hls.ErrorTypes.NETWORK_ERROR:
                        hlsInstance.startLoad();
                        break;
                    case Hls.ErrorTypes.MEDIA_ERROR:
                        hlsInstance.recoverMediaError();
                        break;
                    default:
                        hlsInstance.destroy();
                        setLoading(false);
                        showToast('Stream playback error');
                        break;
                }
            }
        });

    } else if (videoPlayer.canPlayType('application/vnd.apple.mpegurl')) {
        // Native Safari HLS
        videoPlayer.src = proxyUrl;
        videoPlayer.addEventListener('loadedmetadata', () => {
            setLoading(false);
            videoPlayer.play().catch(() => {});
        });
    }

    // Setup Subtitles
    setupSubtitles(subtitles || []);
}

function setupSubtitles(subtitles) {
    const subtitleSelect = document.getElementById('subtitleSelect');
    subtitleSelect.innerHTML = '<option value="-1">Off</option>';

    if (!subtitles || !subtitles.length) return;

    subtitles.forEach((sub, idx) => {
        const track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = sub.language || `Subtitle ${idx + 1}`;
        track.srclang = (sub.language || 'en').slice(0, 2).toLowerCase();
        // Convert to WebVTT through our server proxy
        track.src = `/api/subtitles?url=${encodeURIComponent(sub.url)}`;
        if (sub.default) {
            track.default = true;
        }
        videoPlayer.appendChild(track);

        const opt = document.createElement('option');
        opt.value = idx;
        opt.textContent = sub.language;
        if (sub.default) opt.selected = true;
        subtitleSelect.appendChild(opt);
    });

    // Sync track display mode
    updateTextTrackVisibility(subtitleSelect.value);
}

document.getElementById('subtitleSelect').addEventListener('change', (e) => {
    updateTextTrackVisibility(e.target.value);
});

function updateTextTrackVisibility(selectedIdx) {
    const tracks = videoPlayer.textTracks;
    for (let i = 0; i < tracks.length; i++) {
        tracks[i].mode = (i === parseInt(selectedIdx, 10)) ? 'showing' : 'hidden';
    }
}

// Quality & Audio switcher listeners
document.getElementById('qualitySelect').addEventListener('change', (e) => {
    if (hlsInstance) {
        hlsInstance.currentLevel = parseInt(e.target.value, 10);
    }
});

document.getElementById('audioSelect').addEventListener('change', (e) => {
    if (hlsInstance) {
        hlsInstance.audioTrack = parseInt(e.target.value, 10);
    }
});

// ── Skip Intro / Outro Timings ────────────────────────────────────────────────────

videoPlayer.addEventListener('timeupdate', () => {
    const cur = videoPlayer.currentTime;

    // Check Intro
    if (introTiming && cur >= introTiming.start && cur < introTiming.end) {
        skipIntroBtn.style.display = 'flex';
    } else {
        skipIntroBtn.style.display = 'none';
    }

    // Check Outro
    if (outroTiming && cur >= outroTiming.start && cur < outroTiming.end) {
        skipOutroBtn.style.display = 'flex';
    } else {
        skipOutroBtn.style.display = 'none';
    }
});

skipIntroBtn.addEventListener('click', () => {
    if (introTiming) {
        videoPlayer.currentTime = introTiming.end + 0.5;
        skipIntroBtn.style.display = 'none';
        showToast('Skipped Intro');
    }
});

skipOutroBtn.addEventListener('click', () => {
    if (outroTiming) {
        videoPlayer.currentTime = outroTiming.end + 0.5;
        skipOutroBtn.style.display = 'none';
        showToast('Skipped Outro');
    }
});

// ── Tabs Navigation ───────────────────────────────────────────────────────────────

document.querySelectorAll('.sidebar-tab').forEach(tabBtn => {
    tabBtn.addEventListener('click', () => {
        document.querySelectorAll('.sidebar-tab').forEach(b => b.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));

        tabBtn.classList.add('active');
        const tabKey = tabBtn.getAttribute('data-tab');
        const targetContent = document.getElementById(`${tabKey}Tab`);
        if (targetContent) targetContent.classList.add('active');
    });
});

// ── Bootstrapping ─────────────────────────────────────────────────────────────────

window.addEventListener('DOMContentLoaded', () => {
    // Default load Frieren
    loadAnime('frieren-beyond-journey-s-end-yw2a3j');
});
