
import { fetchUrl } from './extractor.mjs';

const REANIME_SITE = 'https://reanime.to';

const TOP_PERIODS = ['day', 'week', 'month'];

async function requestJson(path) {
  const response = await fetchUrl(`${REANIME_SITE}${path}`, {
    headers: {
      Referer: `${REANIME_SITE}/`,
    },
  });

  if (response.status >= 400) {
    throw new Error(`ReAnime discovery request failed: ${response.status}`);
  }

  return response.json();
}

export async function getTopAnime(period = 'week', limit = 20) {
  if (!TOP_PERIODS.includes(period)) {
    throw new Error('Invalid top anime period');
  }

  const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));

  return requestJson(
    `/api/v1/top/anime?period=${period}&limit=${safeLimit}`
  );
}

export async function getLatestAired(limit = 20) {
  const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));

  return requestJson(
    `/api/v1/home/latest-aired?limit=${safeLimit}`
  );
}

export async function getPopularAnime(limit = 20, offset = 0) {
  const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));

  return requestJson(
    `/api/v1/search?sort=popularity_desc&limit=${safeLimit}&offset=${safeOffset}`
  );
}

// Discovery: weekly airing schedule.
export async function getScheduleAnime() {
  return requestJson('/api/schedule');
}
